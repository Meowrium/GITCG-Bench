// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest"
import type { GamePlanV2 } from "../game-plan-v2.js"
import type { PatchPlanTarget } from "../plan-patch.js"
import { applyPlanPatch, parsePlanPatchCommand } from "../plan-patch.js"
import { behaviorIdOf, behaviorIdVersionOfLayers, parseV4RunConfig, V4_RUN_CONFIG_SCHEMA } from "../evolution/v4-behavior-id.js"
import { computePlanId } from "../validate.js"
import { stage1PatchFlagIssue } from "./plan-v4-flags.js"
import { runAgentLoop } from "./agent-loop.js"
import { compactReflectPatchSystem, consumeCompactReflectPatch, frozenPatchEnvelopeIssue, STAGE1_PATCH_FEATURES } from "./compact-reflect-patch.js"

function base(): PatchPlanTarget {
  const general: GamePlanV2 = {
    version: "GamePlanV2", planId: "old", parentPlanId: null, createdAt: "2026-11-01", author: "test",
    context: { deckCode: "deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [],
    rules: [{ priority: 5, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
    intents: [{ id: "burst", entry_priority: 1, entry_when: [{ field: "round", op: "==", value: 1 }],
      rules: [{ priority: 5, when: [], then: { action_case: "elementalTuning" }, reason: "fix dice" }] }],
    fallback: { policy: "conservative" },
  }
  general.planId = computePlanId(general)
  const single = structuredClone(general)
  single.intents = []
  single.planId = computePlanId(single)
  return { general, singles: [{ label: "train", plan: single }] } as unknown as PatchPlanTarget
}
const ctx = { deck: { characters: [1101, 1201], cards: [322001, 322002] } }
const patch = (...ops: object[]) => ({ action: "patch", ops: ops.map(op => ({ reason: "test evidence", ...op })) })
const reroll = (entry?: object) => ({ op: "revise_opening", section: "reroll", layer: "general", entries: entry ? [{ ...entry, reason: "dice" }] : null })
const defeat = (targetDefId?: number) => ({ op: "revise_on_defeat_choose_active", layer: "general", entries: targetDefId ? [{ targetDefId, reason: "pivot" }] : null })
const hand = (intent: boolean, handPolicy: object | null) => intent
  ? { op: "revise_intent", intentRef: "burst", layer: "general", handPolicy }
  : { op: "revise_hand_policy", layer: "general", handPolicy }
const local = (when: unknown[]) => ({ op: "revise", ruleRef: "general:intent:burst:global:5", when })
const layer = (b: PatchPlanTarget) => [{ route: "general", plan: b.general }]
const mesh = (b: PatchPlanTarget) => (b.general as unknown as GamePlanV2).intents!.map(({ rules, handPolicy, ...frozen }) => frozen)

describe("frozen incremental reflect patch", () => {
  it("adds, replaces and clears all new writable sections with no full-cycle mesh", () => {
    const initial = base()
    const config = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: STAGE1_PATCH_FEATURES }).config!
    expect(config).toBeTruthy()
    const accept = (b: PatchPlanTarget, cmd: ReturnType<typeof patch>) => {
      const r = consumeCompactReflectPatch(b, cmd, ctx, true)
      if (!r.ok) throw new Error(r.issues.join("; "))
      expect(r.touchedLayers).toEqual(["general"])
      expect(mesh(r.portfolio)).toEqual(mesh(initial))
      expect(r.portfolio.singles).toEqual(initial.singles)
      expect(r.portfolio.general.planId).toBe(computePlanId(r.portfolio.general))
      return r.portfolio
    }
    const bucket = { buckets: [{ kind: "element", element: "hydro", count: 3 }], keepOmni: true, intentIds: ["burst"] }
    const a = accept(initial, patch(reroll(bucket), defeat(1201), hand(false, { protect: [{ cardDefId: 322001 }] }), hand(true, { preferDiscard: [{ cardDefId: 322002, lastRound: 3 }] })))
    expect(a.general.onDefeatChooseActive?.[0]?.targetDefId).toBe(1201)
    expect(a.general.opening.reroll[0]?.intentIds).toEqual(["burst"])
    expect(behaviorIdVersionOfLayers(layer(initial))).toBe(3)
    expect(behaviorIdVersionOfLayers(layer(a))).toBe(4)
    const a2 = accept(a, patch(defeat(1201)))
    expect(behaviorIdOf(layer(a2), config)).toBe(behaviorIdOf(layer(a), config))
    const a3 = accept(a, patch(defeat(1101)))
    expect(behaviorIdOf(layer(a3), config)).not.toBe(behaviorIdOf(layer(a), config))
    const b = accept(a, patch(reroll({ buckets: [{ kind: "anySame", count: 2 }] }), hand(false, { latePlayMaxRound: [{ cardDefId: 322001, round: 2 }] })))
    expect(b.general.handPolicy?.protect).toBeUndefined()
    expect(b.general.opening.reroll[0]?.intentIds).toBeUndefined()
    const c = accept(b, patch(reroll(), defeat(), hand(false, null), hand(true, null)))
    expect(c.general).toEqual(initial.general)
    expect(behaviorIdOf(layer(c))).toBe(behaviorIdOf(layer(initial)))
    expect(behaviorIdOf(layer(c), config)).not.toBe(behaviorIdOf(layer(initial)))
  })

  it("shares the V3 rule protocol; only Stage 1 accepts tactical guard fields (including RHS)", () => {
    const src = base()
    const v3 = patch(local([{ field: "round", op: ">", value: 1 }]))
    const a = consumeCompactReflectPatch(src, v3, ctx, false)
    expect(a.ok).toBe(true)
    expect(consumeCompactReflectPatch(src, v3, ctx, true)).toEqual(a)
    for (const [field, value] of [["opponent.nextActive.hp", 2], ["self.active.canAct", false], ["opponent.characters.withAura.cryo.count", 1], ["endPhase.ifBothEndNow.opponent.active.projectedHp", 0], ["round", "$opponent.nextActive.hp"]]) {
      const cmd = patch(local([{ anyOf: [{ field, op: "==", value }] }]))
      const b = consumeCompactReflectPatch(src, cmd, ctx, true)
      expect(b, String(field)).toMatchObject({ ok: true })
      expect(consumeCompactReflectPatch(src, cmd, ctx, false)).toMatchObject({ ok: false, issues: [expect.stringContaining("tacticalPredicates")] })
    }
  })

  it("rejects non-Stage1 features, graph edits and invalid mixed batches without mutating input", () => {
    const src = base()
    const saved = structuredClone(src)
    for (const op of [
      { op: "add_intent", intent: { id: "new", phaseClass: "close" } }, { op: "remove_intent" },
      { op: "revise_script" }, { op: "revise_edge" },
      ...["phaseClass", "allowEarlyEndForInitiative", "entry_when", "next"].map(k => ({ ...hand(true, null), [k]: null })),
      reroll({ buckets: [{ kind: "anySame", count: "2" }] }), reroll({ buckets: [{ kind: "anySame", count: 3 }], intentIds: ["absent"] }),
      hand(true, { protect: [{ cardDefId: 123456 }] }), hand(false, { protect: [{ cardDefId: 322001, phaseClass: "close" }] }),
      defeat(4444), { ...defeat(1101), turnSolver: { enabled: true } },
    ]) expect(consumeCompactReflectPatch(src, patch(defeat(1201), op), ctx, true), JSON.stringify(op)).toMatchObject({ ok: false })
    expect(src).toEqual(saved)
    expect(consumeCompactReflectPatch(src, patch(defeat(1201)), ctx, false).ok).toBe(false)
    expect(consumeCompactReflectPatch(src, patch(reroll({ keepElements: ["cryo"], keepOmni: true })), ctx, false).ok).toBe(false)
    const corrupt = base()
    Reflect.deleteProperty(corrupt.singles[0]!.plan, "phases")
    expect(consumeCompactReflectPatch(corrupt, patch(defeat(1201)), ctx, true)).toMatchObject({ ok: false, issues: [expect.stringContaining("train.phases")] })
    const foreign = base()
    Object.assign(foreign.singles[0]!.plan, { turnSolver: { enabled: true } })
    expect(consumeCompactReflectPatch(foreign, patch(defeat(1201)), ctx, true)).toMatchObject({ ok: false, issues: [expect.stringContaining("top:turnSolver")] })
    expect(consumeCompactReflectPatch(src, patch(defeat(1101), defeat(1201)), ctx, true, 1)).toMatchObject({ ok: false })
  })

  it("rejects reauthoring before projection or salvage in the real native agent loop", async () => {
    const src = base(), input = patch(defeat(1201))
    const responses = [{ result: { revisedPlan: src.general } }, { action: "draft", result: {} },
      input, { action: "final", result: { revisedPlan: src.general }, overwritePatches: true },
      { action: "final", result: { ruleVerdicts: [] } }]
    let portfolio = src, checks = 0, patches = 0
    const result = await runAgentLoop<PatchPlanTarget>({
      label: "reflect", system: compactReflectPatchSystem(true), initialUser: "test", maxTurns: responses.length,
      moduleBudget: 0, perTurnModuleLimit: 0, resolveModules: async () => [],
      llm: { thinking: false, stream: false, temperature: 0, maxTokens: 500 },
      responder: async () => ({ content: JSON.stringify(responses.shift()) }),
      commandEnvelopeIssue: raw => frozenPatchEnvelopeIssue(raw, true),
      applyPatch: async cmd => {
        const r = consumeCompactReflectPatch(portfolio, { action: "patch", ops: cmd.ops }, ctx, true)
        if (!r.ok) return { ok: false, issues: r.issues }
        patches++
        portfolio = r.portfolio
        return { ok: true, issues: [] }
      },
      check: (action, raw) => {
        checks++
        expect(action).toBe("final")
        expect(raw).toEqual({ ruleVerdicts: [] })
        return { ok: true, result: portfolio, issues: [] }
      },
    })
    expect(result.status).toBe("final")
    expect([checks, patches, result.stats.protocolErrors, result.stats.salvaged]).toEqual([1, 1, 3, 0])
    expect(result.result?.general.onDefeatChooseActive?.[0]?.targetDefId).toBe(1201)
  })

  it("keeps the CLI envelope patch-only, and existing V3/full V4 protocols independent", () => {
    const v3 = compactReflectPatchSystem(false), s1 = compactReflectPatchSystem(true)
    expect(s1.startsWith(v3 + "\n\n")).toBe(true)
    expect(s1.length).toBeLessThan(3400)
    expect(s1).not.toMatch(/phaseClass|allowEarlyEndForInitiative|full-cycle/)
    expect(v3).not.toMatch(/handPolicy|buckets|onDefeatChooseActive|projectedHp/)
    for (const raw of [{ action: "draft", result: {} }, { action: "final", plan: {} }, { action: "final", result: null }, { action: "switch_route" }, { action: "patch", ops: [], atomicSet: {} }]) {
      expect(frozenPatchEnvelopeIssue(raw, true)).not.toBeNull()
    }
    expect(frozenPatchEnvelopeIssue({ action: "final" }, false)).not.toBeNull()
    expect(frozenPatchEnvelopeIssue({ action: "final" }, true)).toBeNull()
    const flag = "--v4-stage1-patch", normal = ["--patch", "--evolution-v3"]
    expect(stage1PatchFlagIssue([...normal, flag])).toBeNull()
    for (const flags of [[flag], [flag, "--patch"], [flag, ...normal, "--evolution-v4"], [flag, ...normal, "--v3-sandbox"]]) expect(stage1PatchFlagIssue(flags)).not.toBeNull()
    const payload = { ops: [{ op: "revise_intent", intentRef: "burst", phaseClass: "close", reason: "tag" }] }
    expect(parsePlanPatchCommand(payload, { evolutionV3: true }).ok).toBe(false)
    const full = parsePlanPatchCommand(payload, { evolutionV3: true, evolutionV4: true })
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(applyPlanPatch(base().general, full.cmd, { evolutionV4: true }).ok).toBe(true)
      expect(applyPlanPatch(base().general, full.cmd, { frozenPatchMode: "stage1" }).ok).toBe(false)
    }
  })
})
