// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Scripted model only. Every tree is submitted in a real HTTP response, never written to the run. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { GamePlanV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import { authorGeneralScriptOf, authorSingleScriptOf, deckFactsOf, mutateFinalReplyOf, patchReplyOf, publicDesignNoteOf, stageOfPrompt } from "../../src/runtime/plan-oneshot/evolution/v3-population-cli-fixture.js"
import { startMockLlm, type ScriptedReply } from "../../src/runtime/plan-oneshot/evolution/v3-mock-llm.js"
import { planUnitIndex, V3_CROSSOVER_RESULT_SCHEMA, V3_META_INSIGHT_SCHEMA, V3_INSIGHT_MAPPING_SCHEMA } from "../../src/runtime/plan-oneshot/evolution/v3-population-operators.js"
import { V3_SMOKE_GAME_VERSION, V3_SMOKE_KEY_CARD, V3_SMOKE_OUR_DECK, V3_SMOKE_TRAINING_DECK } from "./v3-smoke-inputs.js"

const th = publicDesignNoteOf()
const reply = (command: unknown): ScriptedReply => {
  const content = JSON.stringify(command)
  return { content, usage: { promptTokens: 1000, completionTokens: Math.ceil(content.length / 4), cachedPromptTokens: 750 } }
}
const facts = () => deckFactsOf(V3_SMOKE_OUR_DECK, V3_SMOKE_GAME_VERSION)
export const BUCKET_REASON = "smoke: keep opener element and a same-element group"

/** Genuine V4 model output: native V2 tree, no solver, executable Stage 1 fields. */
export function withStages(base: GamePlanV2): GamePlanV2 {
  const plan = structuredClone(base)
  const [setup, pivot] = plan.intents!
  const open = plan.opening.chooseActive[0]?.characterDefId ?? 1104
  const card = V3_SMOKE_KEY_CARD
  plan.opening.reroll = [{ buckets: [{ kind: "element", element: open === 1407 ? "electro" : "cryo", count: 3, priority: 1 }, { kind: "anySame", count: 2, priority: 2 }], intentIds: ["setup", "pivot", "close"], keepOmni: true, reason: BUCKET_REASON }]
  plan.onDefeatChooseActive = facts().openers.map(targetDefId => ({ targetDefId, reason: "Use the first surviving replacement in the deck order." }))
  plan.handPolicy = { protect: [{ cardDefId: card, lastRound: 1 }], latePlayMaxRound: [{ cardDefId: card, round: 2 }] }
  setup!.phaseClass = "opening"
  // Keep hand.hasCard in the tree: the production evidence loader uses it to identify a key card.
  setup!.entry_when = [{ anyOf: [{ field: `hand.hasCard.${card}`, op: "==", value: true }, { field: "round", op: "==", value: 1 }] }]
  setup!.next = [{ condition: [{ field: "round", op: ">=", value: 2 }], priority: 10, to: "pivot" }]
  pivot!.phaseClass = "convert"
  pivot!.entry_when = [{ field: "round", op: ">=", value: 2 }]
  pivot!.next = [{ condition: [{ field: "round", op: ">=", value: 3 }], to: "close", priority: 10 }]
  pivot!.handPolicy = { preferDiscard: [{ cardDefId: card, when: [{ field: "round", op: ">=", value: 2 }] }] }
  plan.intents!.push({ id: "close", phaseClass: "close", entry_priority: 3000, entry_when: [{ field: "round", op: ">=", value: 3 }], allowEarlyEndForInitiative: true, rules: [{ priority: 10, when: [{ field: "self.active.canAct", op: "==", value: true }], then: { action_case: "useSkill", skill_def_id: facts().initiativeSkills[open]![0]! }, reason: "Close with a specific skill when the active character can act." }] })
  return plan
}

export function generalScript(v4: boolean, index: number): ScriptedReply[] {
  return authorGeneralScriptOf(facts(), index, th).map(r => {
    const command = JSON.parse(r.content)
    return v4 && command.plan ? reply({ ...command, plan: withStages(command.plan) }) : r
  })
}

function mutationScript(v4: boolean): ScriptedReply[] {
  const scripts = [patchReplyOf(5), patchReplyOf(4), mutateFinalReplyOf(th)]
  if (v4) {
    const patch = JSON.parse(scripts[1]!.content)
    patch.ops.push({ op: "revise_hand_policy", layer: "general", handPolicy: { protect: [{ cardDefId: V3_SMOKE_KEY_CARD, lastRound: 2 }], latePlayMaxRound: [{ cardDefId: V3_SMOKE_KEY_CARD, round: 3 }] }, reason: "Preserve the conversion resource through round two." })
    scripts[1] = reply(patch)
    const final = JSON.parse(scripts[2]!.content)
    final.result.ruleVerdicts.push({ ruleRef: "general:intent:close:global:10", verdict: "keep", justification: "The close intent still acts after the pivot." })
    scripts[2] = reply(final)
  }
  return scripts
}

export function crossover(a: GamePlanV2, b: GamePlanV2): ScriptedReply {
  const plan = structuredClone(b)
  plan.opening = structuredClone(a.opening)
  plan.rules[0]!.when = [{ field: "dice.total", op: ">=", value: 6 }]
  const v4 = plan.handPolicy !== undefined
  const aa = planUnitIndex(a, v4), bb = planUnitIndex(b, v4)
  const units = [...planUnitIndex(plan, v4)].map(([path, value]) => ({ path, from: path === "opening" && aa.get(path) === value ? "parentA" : bb.get(path) === value ? "parentB" : aa.get(path) === value ? "parentA" : "novel" }))
  return reply({ schema: V3_CROSSOVER_RESULT_SCHEMA, plan, thoughtSummary: th, provenance: { units, improvements: [{ path: "rule:10", rationale: "Reserve enough dice to convert the opening attachment after a switch.", expectedEffect: "Earlier second-skill conversion." }] } })
}

const insight = { schema: V3_META_INSIGHT_SCHEMA, convergence: "steady-improvement", strongComponents: ["The elemental opener creates a conversion opportunity."], blindSpots: ["The global rule can spend dice before a switch."], directions: [{ id: "reserve", name: "Late conversion", rationale: "The first rule has no explicit late-round condition.", changes: ["Add a late-round conversion rule ahead of the global fallback."] }], publicSummary: "Compare two late-round conversion gates while preserving the opening and the final unconditional pass. Each variant tests a different transition from early attacks to a planned finish." }

function mapping(best: GamePlanV2): ScriptedReply {
  return reply({ schema: V3_INSIGHT_MAPPING_SCHEMA, variants: [2, 3].map(round => {
    const plan = structuredClone(best)
    plan.rules.unshift({ ...plan.rules[0]!, priority: round, when: [{ field: "round", op: ">=", value: round }], reason: `Use the late conversion rule from round ${round}.` })
    return { plan, fromInsight: ["reserve"], variantNote: `Insert a new conversion rule before the existing first rule from round ${round}.`, thoughtSummary: th }
  }) })
}

const fenced = (s: string): GamePlanV2[] => [...s.matchAll(/```json\s*\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1]!)).filter(p => p.version === "GamePlanV2")
const hash = (s: string) => createHash("sha256").update(s).digest("hex")
export async function startArmMock(v4: boolean) {
  const scripts: Record<string, ScriptedReply[]> = { mutation: mutationScript(v4), me1: [reply(insight)], single: authorSingleScriptOf({ facts: facts(), openerIndex: 0, opponentDeckCode: V3_SMOKE_TRAINING_DECK, thoughtSummary: th }), unknown: [reply({ error: "unknown smoke request" })] }
  for (let i = 0; i < 3; i++) scripts[`author-${i}`] = generalScript(v4, i)
  let author = -1
  const prompts: { stage: string; systemSha256: string; userSha256: string; v4Vocabulary: boolean }[] = []
  const mock = await startMockLlm({ replies: scripts, sessionKeyOf: ({ systemContent, messages }) => {
    const user = messages.find(m => m.role === "user")?.content ?? ""
    const first = messages.every(m => m.role !== "assistant")
    let stage: string
    if (user.includes("## parentA") && user.includes("## parentB")) {
      const parents = fenced(user)
      assert.equal(parents.length, 2)
      scripts.crossover = [crossover(parents[0]!, parents[1]!)]
      stage = "crossover"
    } else if (user.includes("## compressedHistory")) stage = "me1"
    else if (user.includes("## ownCardFaces") && user.includes("## h*")) {
      const trees = fenced(user)
      assert.equal(trees.length, 1)
      scripts.me2 = [mapping(trees[0]!)]
      stage = "me2"
    } else {
      const tag = stageOfPrompt({ systemContent, userPreview: user })
      if (tag === "author-general" && first) author++
      stage = tag === "author-general" ? `author-${author}` : tag === "reflect" ? "mutation" : tag === "author-single" ? "single" : "unknown"
    }
    prompts.push({ stage, systemSha256: hash(systemContent), userSha256: hash(user), v4Vocabulary: /phaseClass|onDefeatChooseActive/.test(systemContent) })
    return stage
  } })
  return { mock, prompts }
}
