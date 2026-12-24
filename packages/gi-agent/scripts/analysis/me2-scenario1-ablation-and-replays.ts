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

import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import "@gi-tcg/core/builder"
import { deriveGameSeeds, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { cardCountMapOf } from "../../src/runtime/plan-oneshot/fields.js"
import { v3OwnDeckFaces } from "../../src/runtime/plan-oneshot/cli/run-plan-author.js"
import {
  computePlanId,
  normalizePlanNumericFields,
  validateGamePlan,
  type PlanIdInput,
} from "../../src/runtime/plan-oneshot/validate.js"
import { normalizeV3PopArtifactPlan } from "../../src/runtime/plan-oneshot/evolution/v3-population-operators.js"
import type { AnyGamePlanV1V2 as Plan, GamePlanV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PlanBatchSummary } from "../../src/runtime/plan-oneshot/batch-runner.js"
import { checkSeeds, classify, first } from "./me2-first-divergence-audit.js"

const SELF = fileURLToPath(import.meta.url)
const PKG_ROOT = resolve(import.meta.dirname, "../..")
const AB_ROOT = join(PKG_ROOT, "output", "me2-guardrails-ab-20261225")
const OUT_ROOT = join(PKG_ROOT, "output", "me2-scenario1-ablation-20261225")
const VERSION = "v4.0.0"

const SCENES = [
  ["v3-phase3-ablation-20261222", "prob-ctrl", "4f82245d4c07"],
  ["v3-prob-tool-stage3-rerun-20261221", "v3-me-tool-prob", "05b27af7f891"],
] as const

const STAGES = [
  ["quick/quick-train-train", "train", 0, 8],
  ["confirm/confirm-train-train", "train", 8, 16],
  ["public-refs/public-train-pub-a", "pub-a", 0, 16],
  ["public-refs/public-train-pub-b", "pub-b", 0, 16],
] as const

export const ABLATION_A_IDS = [
  "B1-1-guarded-2-0",
  "B1-1-guarded-2-1",
  "B1-1-guarded-3-0",
  "B1-1-guarded-3-1",
] as const

export const RESCUED_IDS = [
  "B1-0-ctrl-1-0",
  "B1-0-ctrl-1-1",
  "B1-0-guarded-1-0",
  "B1-0-guarded-1-1",
  "B2-0-ctrl-1-0",
  "B2-0-ctrl-1-1",
  "B2-1-guarded-1-0",
  "B2-1-guarded-1-1",
] as const

type Side = 0 | 1
type Outcome = "W" | "L" | "D"
type Pool = (typeof STAGES)[number][1]

export interface EvalRow {
  seed: number
  seat: Side
  pool: Pool
  base: Outcome
  candidate: Outcome
  phase?: string
  baseAction?: string
  candAction?: string
  baseRule?: string
  candRule?: string
  round?: number
  seq?: number
}

export interface EvalStats {
  n: number
  delta: number
  ci: [number, number]
  p: number
  WL: number
  LW: number
  WW: number
  LL: number
  WD: number
  LD: number
  DW: number
  DL: number
  DD: number
  phases: Record<string, number>
}

interface Frame {
  seq: number
  round: number
  method: string
  action: string
  response: string
  ruleKey: string
  reason: string
  activeIntent: string | null
  active: (number | null)[]
  hp: number[][]
  energy: number[][]
  dice: string[]
  hand: number[]
}

interface RunJob {
  id: string
  scene: 0 | 1
  plan: Plan
}

interface WorkerRequest {
  jobs: readonly RunJob[]
  offset: number
  stride: number
}

const clonePlan = <T>(plan: T): T => JSON.parse(JSON.stringify(plan)) as T
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T

function recomputePlanId(plan: Plan): Plan {
  const next = { ...plan } as Plan & { planId: string }
  next.planId = computePlanId(next as unknown as PlanIdInput)
  return next
}

/** Remove ONLY unconditional `when: [] -> declareEnd` rules inside `intents[].rules[]`. */
export function stripUnconditionalIntentDeclareEnd(plan: Plan): {
  plan: Plan
  removed: Array<{ intentId: string; priority: number }>
} {
  const next = clonePlan(plan) as GamePlanV2
  const removed: Array<{ intentId: string; priority: number }> = []
  if (Array.isArray(next.intents)) {
    for (const intent of next.intents) {
      if (!intent || typeof intent !== "object" || !Array.isArray(intent.rules)) continue
      intent.rules = intent.rules.filter((rule) => {
        const isDeclareEnd = rule?.then?.action_case === "declareEnd"
        const isUnconditional = !Array.isArray(rule?.when) || rule.when.length === 0
        if (isDeclareEnd && isUnconditional) {
          removed.push({ intentId: intent.id, priority: rule.priority })
          return false
        }
        return true
      })
    }
  }
  return { plan: recomputePlanId(next), removed }
}

/** Collect unique numeric `discard.forbid_def_ids` across all `elementalTuning` rules. */
export function collectProtectedForbidIds(plan: Plan): number[] {
  const ids = new Set<number>()
  const visit = (rules: unknown): void => {
    if (!Array.isArray(rules)) return
    for (const rule of rules) {
      const thenObj = (rule as { then?: { action_case?: unknown; discard?: { forbid_def_ids?: unknown } } } | null)?.then
      if (thenObj?.action_case !== "elementalTuning") continue
      const list = thenObj.discard?.forbid_def_ids
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (typeof item === "number" && Number.isFinite(item)) ids.add(item)
      }
    }
  }
  const v2 = plan as GamePlanV2
  visit(v2.rules)
  if (Array.isArray(v2.intents)) {
    for (const intent of v2.intents) visit(intent?.rules)
  }
  return [...ids].sort((a, b) => a - b)
}

/** Restore missing protected IDs into every `elementalTuning` rule's `discard.forbid_def_ids`. */
export function restoreTuningForbidDefIds(
  plan: Plan,
  protectedIds: readonly number[],
): { plan: Plan; patchedRules: string[] } {
  const next = clonePlan(plan) as GamePlanV2
  const patchedRules: string[] = []
  const patchList = (rules: unknown, scope: string): void => {
    if (!Array.isArray(rules)) return
    for (const [idx, rule] of rules.entries()) {
      const r = rule as {
        priority?: number
        then?: { action_case?: unknown; discard?: { forbid_def_ids?: number[]; prefer?: (number | string)[] } }
      } | null
      if (r?.then?.action_case !== "elementalTuning") continue
      const discard = r.then.discard ?? {}
      const existing = Array.isArray(discard.forbid_def_ids) ? discard.forbid_def_ids : []
      const existingSet = new Set(existing)
      const missing = protectedIds.filter((id) => !existingSet.has(id))
      if (missing.length > 0) {
        r.then.discard = {
          ...discard,
          forbid_def_ids: [...existing, ...missing].sort((a, b) => a - b),
        }
        patchedRules.push(`${scope}[${idx}](p=${r.priority ?? "?"}):+${missing.length}`)
      }
    }
  }
  patchList(next.rules, "rules")
  if (Array.isArray(next.intents)) {
    for (const intent of next.intents) patchList(intent?.rules, `intent:${intent.id}`)
  }
  return { plan: recomputePlanId(next), patchedRules }
}

function mcnemarExact(a: number, b: number): number {
  const n = a + b
  if (n === 0) return 1
  const k = Math.min(a, b)
  const mode = Math.floor(n / 2)
  if (k === mode) return 1
  let total = n % 2 ? 2 : 1
  let tail = 0
  let mass = 1
  for (let i = mode; i > 0; i--) {
    mass *= i / (n - i + 1)
    total += 2 * mass
    if (i - 1 <= k) tail += 2 * mass
  }
  return tail / total
}

function clusterBootstrapCi(groups: Array<{ n: number; change: number }>): [number, number] {
  groups.sort((a, b) => a.n - b.n || a.change - b.change)
  let state = 0x9e3779b9
  const samples = new Float64Array(10000)
  for (let i = 0; i < samples.length; i++) {
    let n = 0
    let change = 0
    for (let j = 0; j < groups.length; j++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      const group = groups[Math.floor(((state >>> 0) * groups.length) / 2 ** 32)]!
      n += group.n
      change += group.change
    }
    samples[i] = (100 * change) / n
  }
  samples.sort()
  return [samples[249]!, samples[9749]!]
}

export function summarizeStats(rows: readonly EvalRow[]): EvalStats {
  if (!rows.length) throw new RangeError("Expected at least one paired outcome")
  const counts = { WL: 0, LW: 0, WW: 0, LL: 0, WD: 0, LD: 0, DW: 0, DL: 0, DD: 0 }
  const phases = new Map<string, number>()
  const groups = new Map<number, { n: number; change: number }>()
  for (const { seed, base, candidate, phase } of rows) {
    const pair = `${base}${candidate}` as keyof typeof counts
    counts[pair]++
    if (pair === "WL") {
      const key = phase ?? "unknown"
      phases.set(key, (phases.get(key) ?? 0) + 1)
    }
    const group = groups.get(seed) ?? { n: 0, change: 0 }
    group.n++
    group.change += Number(candidate === "W") - Number(base === "W")
    groups.set(seed, group)
  }
  const gains = counts.LW + counts.DW
  const losses = counts.WL + counts.WD
  return {
    n: rows.length,
    delta: (100 * (gains - losses)) / rows.length,
    ci: clusterBootstrapCi([...groups.values()]),
    p: mcnemarExact(gains, losses),
    ...counts,
    phases: Object.fromEntries(phases),
  }
}

export function parseFaceNames(facesMarkdown: string): Map<number, string> {
  const names = new Map<number, string>()
  for (const rawLine of facesMarkdown.split(/\r?\n/)) {
    const line = rawLine.trim()
    const heading = /^#{1,6}\s+([^(\[]+?)\s*[\[(](\d{4,6})[\])]/.exec(line)
    if (heading) {
      names.set(Number(heading[2]), heading[1]!.trim())
      continue
    }
    const bullet = /^[-*]\s*(?:\*\*)?([^(\[*：:]+?)(?:\*\*)?\s*[\[(](\d{4,6})[\])]/.exec(line)
    if (bullet && !names.has(Number(bullet[2]))) {
      names.set(Number(bullet[2]), bullet[1]!.trim())
    }
  }
  return names
}

function labelId(id: number | null | undefined, names: ReadonlyMap<number, string>): string {
  if (id === null || id === undefined) return "—"
  const name = names.get(id)
  return name ? `${name}(${id})` : String(id)
}

function formatActionReadable(frame: Frame, names: ReadonlyMap<number, string>): string {
  const parts = frame.action.split(":")
  const verb = parts[0] ?? frame.method
  if (verb === "elementalTuning") {
    const discarded = parts[1] ? labelId(Number(parts[1]), names) : "?"
    return `调和弃牌 ${discarded}`
  }
  if (verb === "playCard") {
    const card = parts[1] ? labelId(Number(parts[1]), names) : "?"
    const target = parts[2] ? ` → ${labelId(Number(parts[2]), names)}` : ""
    return `打出 ${card}${target}`
  }
  if (verb === "useSkill") {
    const skill = parts[1] ? labelId(Number(parts[1]), names) : "?"
    return `释放技能 ${skill}`
  }
  if (verb === "switchActive") {
    const target = parts[1] ? labelId(Number(parts[1]), names) : "?"
    return `切换出战 → ${target}`
  }
  if (verb === "declareEnd") return "宣布结束回合"
  if (verb === "switchHands") return `换牌 [${frame.response}]`
  if (verb === "rerollDice") return `重投骰 [${frame.response}]`
  return `${frame.action}`
}

function formatFrameState(frame: Frame, seat: Side, names: ReadonlyMap<number, string>): string {
  const ownActive = labelId(frame.active[seat], names)
  const oppActive = labelId(frame.active[1 - seat], names)
  const ownHp = frame.hp[seat]?.join("/") ?? "?"
  const oppHp = frame.hp[1 - seat]?.join("/") ?? "?"
  const ownEn = frame.energy[seat]?.join("/") ?? "?"
  const dice = frame.dice?.length ? frame.dice.join(",") : "无"
  return `${ownActive} vs ${oppActive} · HP ${ownHp} / ${oppHp} · 充能 ${ownEn} · 骰[${dice}]`
}

export function formatPairedReplayMarkdown(input: {
  title: string
  treeId: string
  variant: string
  pool: string
  seed: number
  seat: Side
  basePlanId: string
  candPlanId: string
  baseOutcome: Outcome
  candOutcome: Outcome
  baseFrames: readonly Frame[]
  candFrames: readonly Frame[]
  firstDiffIndex: number | null
  category: string
  names: ReadonlyMap<number, string>
  whySelected: string
  baseLogFile?: string
  candLogFile?: string
}): string {
  const {
    title, treeId, variant, pool, seed, seat, basePlanId, candPlanId,
    baseOutcome, candOutcome, baseFrames, candFrames, firstDiffIndex,
    category, names, whySelected, baseLogFile, candLogFile,
  } = input
  const lines: string[] = [
    `# ${title}`,
    "",
    `- **树 / 变体**：\`${treeId}\` / \`${variant}\`（对照冠军 \`${basePlanId}\`，候选 \`${candPlanId}\`）`,
    `- **对局**：对手 \`${pool}\` · 原始种子 \`${seed}\` · 座次 \`${seat}\` · 版本 \`${VERSION}\``,
    `- **结果**：冠军 **${baseOutcome}**（${baseFrames.length} 次己方决策） → 候选 **${candOutcome}**（${candFrames.length} 次己方决策）`,
    `- **首次分歧**：${firstDiffIndex === null ? "无分歧" : `第 ${firstDiffIndex} 步（\`${category}\`，R${baseFrames[firstDiffIndex]?.round ?? candFrames[firstDiffIndex]?.round ?? "?"}/seq${baseFrames[firstDiffIndex]?.seq ?? candFrames[firstDiffIndex]?.seq ?? "?"}）`}`,
    `- **选取理由**：${whySelected}`,
    ...(baseLogFile && candLogFile
      ? [`- **模拟器对局日志（` + "`game_state_log.json`" + `）**：冠军 [\`${baseLogFile}\`](./${baseLogFile}) · 候选 [\`${candLogFile}\`](./${candLogFile})`]
      : []),
    "",
  ]

  if (firstDiffIndex !== null) {
    const start = Math.max(0, firstDiffIndex - 2)
    const end = Math.min(Math.max(baseFrames.length, candFrames.length), firstDiffIndex + 8)
    lines.push("## 分歧窗口明细（含前 2 步与后 7 步）", "")
    lines.push("| 序号 | 回合 | 局面（仅首差前同态） | 冠军 `h*` 动作 [规则] | 候选动作 [规则] |")
    lines.push("| --- | --- | --- | --- | --- |")
    for (let i = start; i < end; i++) {
      const bf = baseFrames[i]
      const cf = candFrames[i]
      const mark = i === firstDiffIndex ? "**★**" : ""
      const round = bf?.round ?? cf?.round ?? "?"
      const state = i <= firstDiffIndex && bf
        ? formatFrameState(bf, seat, names)
        : `分叉后（冠军 ${bf ? formatFrameState(bf, seat, names) : "已终局"}）`
      const bAct = bf ? `${formatActionReadable(bf, names)} \`[${bf.ruleKey}]\`` : "（已终局）"
      const cAct = cf ? `${formatActionReadable(cf, names)} \`[${cf.ruleKey}]\`` : "（已终局）"
      lines.push(`| ${mark}${i} | R${round} | ${state} | ${bAct} | ${cAct} |`)
    }
    lines.push("")

    if (baseFrames[firstDiffIndex]) {
      const bf = baseFrames[firstDiffIndex]!
      lines.push("## 首次分歧时的手牌", "")
      lines.push(`- 己方手牌：${(bf.hand ?? []).map((id) => labelId(id, names)).join("、") || "无"}`)
      if (bf.reason) lines.push(`- 冠军命中规则原因：${bf.reason}`)
      if (candFrames[firstDiffIndex]?.reason) lines.push(`- 候选命中规则原因：${candFrames[firstDiffIndex]!.reason}`)
      lines.push("")
    }
  }

  lines.push("## 完整决策对照", "")
  lines.push("| 序号 | 回合 | 阶段 | 冠军 `h*` 动作（意图 / 规则） | 候选动作（意图 / 规则） |")
  lines.push("| --- | --- | --- | --- | --- |")
  const total = Math.max(baseFrames.length, candFrames.length)
  for (let i = 0; i < total; i++) {
    const bf = baseFrames[i]
    const cf = candFrames[i]
    const mark = i === firstDiffIndex ? "★" : ""
    const round = bf?.round ?? cf?.round ?? "?"
    const method = bf?.method ?? cf?.method ?? "?"
    const bAct = bf ? `${formatActionReadable(bf, names)}（${bf.activeIntent ?? "none"} / \`${bf.ruleKey}\`）` : "（已终局）"
    const cAct = cf ? `${formatActionReadable(cf, names)}（${cf.activeIntent ?? "none"} / \`${cf.ruleKey}\`）` : "（已终局）"
    lines.push(`| ${mark}${i} | R${round} | ${method} | ${bAct} | ${cAct} |`)
  }
  return lines.join("\n") + "\n"
}

function loadArchiveSlots(scene: 0 | 1) {
  const [batch, arm, planId] = SCENES[scene]
  const root = join(PKG_ROOT, "output", batch)
  const path = join(root, "out", arm)
  const { behaviorId } = readJson<{ behaviorId: string }>(join(path, "checkpoint-g2.json"))
  assert.match(behaviorId, /^[a-f0-9]{64}$/)
  const rawSeeds = Array.from({ length: 24 }, (_, i) => 1700400001 + i)
  checkSeeds(rawSeeds, "E3", "evidence")
  const slots = STAGES.flatMap(([stage, pool, start, count]) => {
    const dir = join(path, "g3", "candidates", behaviorId, stage)
    const s = readJson<PlanBatchSummary>(join(dir, "summary.json"))
    assert.deepEqual(s.seeds, rawSeeds.slice(start, start + count))
    assert(s.seedPool && s.seedPool.deriveVersion === 1 && s.deriveVersion === 1)
    checkSeeds([...s.seeds!], s.seedPool.poolId, s.seedPool.pool)
    assert(s.seatPairs && s.alternateFirstPlayer && s.gameVersion === VERSION)
    const champion = readJson<Plan>(join(dir, "plan.side0.json"))
    const opponent = readJson<Plan>(join(dir, "plan.side1.json"))
    assert.equal(champion.planId, planId)
    assert.equal(opponent.planId, readJson<Plan>(join(root, "refs", `${pool}.json`)).planId)
    return s.seeds!.flatMap((seed) =>
      ([0, 1] as const).map((seat) => {
        const game = s.perGame.find((g) => g.seed === seed && g.planSide === seat)
        assert(game && game.deriveVersion === 1)
        assert.deepEqual(game.derivedSeeds, deriveGameSeeds(seed))
        return { seed, seat, pool, champion, opponent, winner: game.winner }
      }),
    )
  })
  assert.equal(slots.length, 112)
  return slots
}

type ArchiveSlot = ReturnType<typeof loadArchiveSlots>[number]

async function playGame(
  plan: Plan,
  slot: ArchiveSlot,
  data: ReturnType<typeof getData>,
  captureReplay = false,
): Promise<{ winner: number | null; outcome: Outcome; frames: Frame[]; replayLogJson?: unknown }> {
  const { seed, seat, opponent } = slot
  const plans = [plan, opponent]
  const decks = plans.map((t) => DEFAULT_ASSETS_MANAGER.decode(t.context.deckCode) as DeckConfig)
  const derivation = deriveGameSeeds(seed)
  const ios = plans.map((t, i) => {
    const side = i === 0 ? seat : seat === 0 ? 1 : 0
    return new PlanPlayerIO({
      plan: t,
      side,
      layered: i === 0,
      evolutionV3: i === 0,
      gameData: data,
      opponentDeckCards: cardCountMapOf(decks[1 - i]!.cards),
      searchSeed: derivation.seeds.search,
      trace: {
        planId: t.planId,
        parentPlanId: t.parentPlanId,
        side,
        opponentPolicy: "plan",
        seed,
        gameVersion: VERSION,
        deckCodes: [plans[seat]!.context.deckCode, plans[1 - seat]!.context.deckCode],
      },
    })
  })
  const responses: string[] = []
  const rpc = ios[0]!.rpc.bind(ios[0]!)
  ios[0]!.rpc = (req) => {
    const res = rpc(req)
    const index = responses.push("") - 1
    void res.then(
      (value) => {
        responses[index] = JSON.stringify(value)
      },
      () => {},
    )
    return res
  }
  const result = await new SandboxRunner().runOne(
    [decks[seat]!, decks[1 - seat]!],
    data,
    [ios[seat]!, ios[1 - seat]!],
    { seed, seedDerivation: derivation, versionBehavior: VERSION, replayVersion: VERSION, captureReplay },
  )
  const { winner, replayLogJson } = result
  const { entries } = ios[0]!.getTraceFile()
  assert.equal(entries.length, responses.length)
  const frames: Frame[] = entries.map((e, i) => {
    const c = e.chosen
    const r = e.matchedRule
    const v = e.decisionView
    const parsedState = e.stateSignature ? (JSON.parse(e.stateSignature) as { player: Array<{ activeCharacterId: number; character: Array<{ id: number; definitionId: number; health: number; energy: number }> }> }) : null
    const players = parsedState?.player ?? []
    const ruleKey = r
      ? `${r.intentId ? `intent:${r.intentId}` : "general"}:${r.scope}:${r.priority}`
      : e.fallbackUsed
        ? "fallback"
        : "forced"
    const action = [
      c?.actionCase ?? e.method,
      c?.cardDefId ?? c?.skillDefId ?? c?.targetDefId ?? c?.discardDefId ?? c?.removedDefIds?.join(","),
      c?.targetDefIds?.join(","),
    ]
      .filter((x) => x != null)
      .join(":")
    return {
      seq: e.seq,
      round: e.round,
      method: e.method,
      action,
      response: responses[i] ?? "",
      ruleKey,
      reason: r?.reason ?? "",
      activeIntent: e.intent?.id ?? null,
      active: players.map((p) => p.character.find((x) => x.id === p.activeCharacterId)?.definitionId ?? null),
      hp: players.map((p) => p.character.map((x) => x.health)),
      energy: players.map((p) => p.character.map((x) => x.energy)),
      dice: (v?.dice ?? []).map(String),
      hand: (v?.hand ?? []).map(Number),
    }
  })
  const outcome: Outcome = winner === null ? "D" : winner === seat ? "W" : "L"
  return { winner, outcome, frames, ...(replayLogJson !== undefined ? { replayLogJson } : {}) }
}

async function runPartition({ jobs, offset, stride }: WorkerRequest): Promise<Record<string, EvalRow[]>> {
  const data = getData(VERSION)
  const rows: Record<string, EvalRow[]> = Object.fromEntries(jobs.map((j) => [j.id, []]))
  const scenes = [...new Set(jobs.map((j) => j.scene))]
  for (const scene of scenes) {
    const group = jobs.filter((j) => j.scene === scene)
    const slots = loadArchiveSlots(scene)
    for (let i = offset; i < slots.length; i += stride) {
      const slot = slots[i]!
      const base = await playGame(slot.champion, slot, data)
      assert.equal(base.winner, slot.winner, `archive mismatch ${slot.pool} ${slot.seed}/${slot.seat}`)
      for (const job of group) {
        const cand = await playGame(job.plan, slot, data)
        const at = first(base.frames, cand.frames)
        assert(at || base.outcome === cand.outcome)
        rows[job.id]!.push({
          seed: slot.seed,
          seat: slot.seat,
          pool: slot.pool,
          base: base.outcome,
          candidate: cand.outcome,
          ...(at
            ? {
                phase: classify(at.h, at.m),
                baseAction: at.h.action,
                candAction: at.m.action,
                baseRule: at.h.ruleKey,
                candRule: at.m.ruleKey,
                round: at.h.round,
                seq: at.h.seq,
              }
            : {}),
        })
      }
    }
  }
  return rows
}

async function evaluateParallel(jobs: readonly RunJob[], concurrency: number): Promise<Record<string, EvalRow[]>> {
  if (!jobs.length) return {}
  if (concurrency === 1) return runPartition({ jobs, offset: 0, stride: 1 })
  const controller = new AbortController()
  try {
    const parts = await Promise.all(
      Array.from({ length: concurrency }, (_, offset) =>
        new Promise<Record<string, EvalRow[]>>((ok, fail) => {
          const child = fork(SELF, ["--worker"], { signal: controller.signal })
          let result: Record<string, EvalRow[]> | undefined
          child.once("message", (msg: Record<string, EvalRow[]>) => {
            result = msg
          })
          child.once("error", fail)
          child.once("close", (code) => {
            if (code === 0 && result) ok(result)
            else fail(new Error(`worker ${offset} exited with ${code}`))
          })
          child.send({ jobs, offset, stride: concurrency } satisfies WorkerRequest)
        }),
      ),
    )
    return Object.fromEntries(
      jobs.map(({ id }) => [
        id,
        Array.from({ length: 112 }, (_, i) => {
          const row = parts[i % concurrency]![id]![Math.floor(i / concurrency)]
          assert(row)
          return row
        }),
      ]),
    )
  } finally {
    controller.abort()
  }
}

function fmtPp(v: number): string {
  return `${v >= 0 ? "+" : ""}${v.toFixed(3)} pp`
}

function fmtCi(ci: [number, number]): string {
  return `[${ci[0].toFixed(3)}, ${ci[1].toFixed(3)}]`
}

async function main() {
  if (process.argv[2] === "--worker" && process.send) {
    const req = await new Promise<WorkerRequest>((ok) => process.once("message", ok))
    process.send(await runPartition(req))
    process.disconnect()
    return
  }

  const startedAt = Date.now()
  const cIdx = process.argv.indexOf("--concurrency")
  const concurrency = cIdx >= 0 ? Number(process.argv[cIdx + 1]) : 4
  assert(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4)

  const statfs = statfsSync("D:/")
  const freeGiB = (statfs.bavail * statfs.bsize) / 2 ** 30
  assert(freeGiB >= 8, `D: free space too low: ${freeGiB.toFixed(2)} GiB`)

  mkdirSync(join(OUT_ROOT, "replays"), { recursive: true })
  const data = getData(VERSION)

  const runsData = readJson<{
    runs: Array<{ id: string; scene: 0 | 1; stage: string; arm: string; trees: Array<{ id: string; scene: 0 | 1; plan: Plan; errors: string[]; issues: unknown[] }> }>
  }>(join(AB_ROOT, "runs.json"))
  const evData = readJson<{
    metrics: Record<string, EvalStats>
    rows: Record<string, EvalRow[]>
    rejected: Record<string, unknown[]>
  }>(join(AB_ROOT, "evaluation.json"))

  const treeById = new Map<string, { id: string; scene: 0 | 1; plan: Plan }>()
  for (const r of runsData.runs) {
    for (const t of r.trees ?? []) treeById.set(t.id, t)
  }

  const h0 = readJson<Plan>(join(PKG_ROOT, "output", SCENES[0][0], "out", SCENES[0][1], "g0", "proposal", "candidate-2", "plans", "general.g0i2.json"))
  const h1 = readJson<Plan>(join(PKG_ROOT, "output", SCENES[1][0], "out", SCENES[1][1], "g0", "proposal", "candidate-0", "plans", "general.g0i0.json"))
  assert.equal(h0.planId, SCENES[0][2])
  assert.equal(h1.planId, SCENES[1][2])
  const h1Protected = collectProtectedForbidIds(h1)

  const buildNames = async (slotsByScene: Record<0 | 1, ArchiveSlot[]>) => {
    const names = new Map<number, string>()
    try {
      await DEFAULT_ASSETS_MANAGER.prepareForSync()
    } catch {
      // Continue with v3OwnDeckFaces fallback if offline asset sync is unavailable
    }
    const deckCodes = new Set<string>([h0.context.deckCode, h1.context.deckCode])
    for (const s of [...slotsByScene[0], ...slotsByScene[1]]) deckCodes.add(s.opponent.context.deckCode)
    for (const code of deckCodes) {
      try {
        const faces = await v3OwnDeckFaces(code, VERSION)
        for (const [k, v] of parseFaceNames(faces)) {
          if (!names.has(k)) names.set(k, v)
        }
        const deck = DEFAULT_ASSETS_MANAGER.decode(code)
        for (const id of [...deck.characters, ...deck.cards]) {
          const n = DEFAULT_ASSETS_MANAGER.getNameSync(id)
          if (n && !names.has(id)) names.set(id, n)
        }
      } catch {
        // Fallback cleanly to numeric IDs if a card face fails to load
      }
    }
    const resolveName = (id: number) => names.get(id) ?? DEFAULT_ASSETS_MANAGER.getNameSync(id) ?? undefined
    return new Proxy(names, {
      get(target, prop) {
        if (prop === "get") {
          return (id: number) => target.get(id) ?? resolveName(id)
        }
        return Reflect.get(target, prop)
      },
    })
  }

  const writeReplaysAndIndex = async (
    items: Array<{ file: string; title: string; treeId: string; variant: string; scene: 0 | 1; plan: Plan; pool: Pool; seed: number; seat: Side; why: string }>,
    slotsByScene: Record<0 | 1, ArchiveSlot[]>,
    nameView: ReadonlyMap<number, string>,
  ) => {
    const replayIndex: Array<{ file: string; baseLogFile: string; candLogFile: string; title: string; treeId: string; variant: string; pool: string; seed: number; seat: Side; result: string; firstDiff: string; why: string }> = []
    for (const item of items) {
      const slot = slotsByScene[item.scene].find((s) => s.pool === item.pool && s.seed === item.seed && s.seat === item.seat)
      assert(slot, `missing slot ${item.pool} ${item.seed}/${item.seat}`)
      const base = await playGame(slot.champion, slot, data, true)
      const cand = await playGame(item.plan, slot, data, true)
      assert(base.replayLogJson !== undefined, `missing base replayLogJson for ${item.file}`)
      assert(cand.replayLogJson !== undefined, `missing cand replayLogJson for ${item.file}`)
      const stem = item.file.replace(/\.md$/, "")
      const baseLogFile = `${stem}.base.game_state_log.json`
      const candLogFile = `${stem}.candidate.game_state_log.json`
      writeFileSync(join(OUT_ROOT, "replays", baseLogFile), `${JSON.stringify(base.replayLogJson)}\n`, "utf8")
      writeFileSync(join(OUT_ROOT, "replays", candLogFile), `${JSON.stringify(cand.replayLogJson)}\n`, "utf8")
      const at = first(base.frames, cand.frames)
      let firstDiffIndex: number | null = null
      if (at) {
        firstDiffIndex = Math.max(
          base.frames.findIndex((f) => f.seq === at.h.seq && f.method === at.h.method),
          0,
        )
      }
      const category = at ? classify(at.h, at.m) : "无"
      const md = formatPairedReplayMarkdown({
        title: item.title,
        treeId: item.treeId,
        variant: item.variant,
        pool: item.pool,
        seed: item.seed,
        seat: item.seat,
        basePlanId: slot.champion.planId,
        candPlanId: item.plan.planId,
        baseOutcome: base.outcome,
        candOutcome: cand.outcome,
        baseFrames: base.frames,
        candFrames: cand.frames,
        firstDiffIndex,
        category,
        names: nameView,
        whySelected: item.why,
        baseLogFile,
        candLogFile,
      })
      writeFileSync(join(OUT_ROOT, "replays", item.file), md, "utf8")
      replayIndex.push({
        file: item.file,
        baseLogFile,
        candLogFile,
        title: item.title,
        treeId: item.treeId,
        variant: item.variant,
        pool: item.pool,
        seed: item.seed,
        seat: item.seat,
        result: `${base.outcome}→${cand.outcome}`,
        firstDiff: firstDiffIndex === null ? "无" : `R${at!.h.round}/seq${at!.h.seq} (${category})`,
        why: item.why,
      })
    }
    const indexMd = [
      "# 配对对局复盘索引（供人类玩家审阅）",
      "",
      "| 文件 | 模拟器日志（冠军 / 候选） | 标题 | 树 / 变体 | 对局 | 结果 | 首次分歧 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...replayIndex.map((r) => `| [${r.file}](./${r.file}) | [base](./${r.baseLogFile}) / [cand](./${r.candLogFile}) | ${r.title} | \`${r.treeId}\` / \`${r.variant}\` | \`${r.pool}\` #${r.seed} 座${r.seat} | **${r.result}** | ${r.firstDiff} |`),
      "",
    ].join("\n")
    writeFileSync(join(OUT_ROOT, "replays", "INDEX.md"), indexMd, "utf8")
    return replayIndex
  }

  if (process.argv.includes("--replays-only")) {
    const existing = readJson<{
      replays: Array<{ file: string; title: string; treeId: string; variant: string; pool: Pool; seed: number; seat: Side; why: string }>
    }>(join(OUT_ROOT, "summary.json"))
    const slotsByScene = { 0: loadArchiveSlots(0), 1: loadArchiveSlots(1) } as const
    const nameView = await buildNames(slotsByScene)
    const items = existing.replays.map((r) => {
      const src = treeById.get(r.treeId)
      assert(src, `missing tree ${r.treeId}`)
      let plan = normalizePlanNumericFields(src.plan)
      if (r.variant === "patch-A") {
        plan = normalizePlanNumericFields(stripUnconditionalIntentDeclareEnd(src.plan).plan)
      } else if (r.variant === "patch-AB") {
        const pa = stripUnconditionalIntentDeclareEnd(src.plan)
        plan = normalizePlanNumericFields(restoreTuningForbidDefIds(pa.plan, h1Protected).plan)
      }
      return {
        file: r.file,
        title: r.title,
        treeId: r.treeId,
        variant: r.variant,
        scene: src.scene,
        plan,
        pool: r.pool,
        seed: r.seed,
        seat: r.seat,
        why: r.why,
      }
    })
    const replayIndex = await writeReplaysAndIndex(items, slotsByScene, nameView)
    const wallSec = (Date.now() - startedAt) / 1000
    console.log(`Replays-only done in ${wallSec.toFixed(1)}s. Wrote ${replayIndex.length} md + ${replayIndex.length * 2} game_state_log.json files.`)
    return
  }

  const jobs: RunJob[] = []
  const patchMeta: Record<string, { removed: Array<{ intentId: string; priority: number }>; patchedRules: string[]; planId: string }> = {}
  const rescuedCheck: Record<string, { ok: boolean; issues: unknown[]; planId: string }> = {}

  for (const tid of ABLATION_A_IDS) {
    const src = treeById.get(tid)
    assert(src, `missing tree ${tid}`)
    const pa = stripUnconditionalIntentDeclareEnd(src.plan)
    const paNorm = normalizePlanNumericFields(pa.plan)
    const va = validateGamePlan(paNorm, { deck: DEFAULT_ASSETS_MANAGER.decode(paNorm.context.deckCode), data })
    assert(va.ok, `patch-A failed validation for ${tid}: ${JSON.stringify(va.issues)}`)
    jobs.push({ id: `${tid}::patch-A`, scene: 1, plan: paNorm })
    patchMeta[`${tid}::patch-A`] = { removed: pa.removed, patchedRules: [], planId: paNorm.planId }

    const pab = restoreTuningForbidDefIds(pa.plan, h1Protected)
    const pabNorm = normalizePlanNumericFields(pab.plan)
    const vab = validateGamePlan(pabNorm, { deck: DEFAULT_ASSETS_MANAGER.decode(pabNorm.context.deckCode), data })
    assert(vab.ok, `patch-AB failed validation for ${tid}: ${JSON.stringify(vab.issues)}`)
    jobs.push({ id: `${tid}::patch-AB`, scene: 1, plan: pabNorm })
    patchMeta[`${tid}::patch-AB`] = { removed: pa.removed, patchedRules: pab.patchedRules, planId: pabNorm.planId }
  }

  for (const tid of RESCUED_IDS) {
    const src = treeById.get(tid)
    assert(src, `missing rescued tree ${tid}`)
    assert.equal(src.errors.length, 0, `rescued tree ${tid} had operator errors`)
    const norm = normalizePlanNumericFields(normalizeV3PopArtifactPlan(src.plan))
    const v = validateGamePlan(norm, { deck: DEFAULT_ASSETS_MANAGER.decode(norm.context.deckCode), data })
    rescuedCheck[tid] = { ok: v.ok, issues: v.issues, planId: norm.planId }
    assert(v.ok, `rescued tree ${tid} still failed validation: ${JSON.stringify(v.issues)}`)
    jobs.push({ id: `${tid}::rescued`, scene: src.scene, plan: norm })
  }

  console.log(`Validated ${jobs.length} jobs (8 ablation + 8 rescued). D: free=${freeGiB.toFixed(2)} GiB. Running concurrency=${concurrency}...`)
  const evalRows = await evaluateParallel(jobs, concurrency)

  const jobStats: Record<string, EvalStats> = {}
  for (const [id, rows] of Object.entries(evalRows)) {
    jobStats[id] = summarizeStats(rows)
  }

  // Pooled Ablation A stats (raw vs patch-A vs patch-AB)
  const rawA = ABLATION_A_IDS.flatMap((id) => evData.rows[id] ?? [])
  const patchARows = ABLATION_A_IDS.flatMap((id) => evalRows[`${id}::patch-A`]!)
  const patchABRows = ABLATION_A_IDS.flatMap((id) => evalRows[`${id}::patch-AB`]!)
  const ablationAPooled = {
    raw: summarizeStats(rawA),
    patchA: summarizeStats(patchARows),
    patchAB: summarizeStats(patchABRows),
  }

  // Recomputed balanced B1 & B2 stats (with 8 rescued trees!)
  const allRowsFor = (ids: string[]) =>
    ids.flatMap((id) => evData.rows[id] ?? evalRows[`${id}::rescued`] ?? [])

  const b1s0CtrlIds = ["B1-0-ctrl-1-0", "B1-0-ctrl-1-1", "B1-0-ctrl-3-0", "B1-0-ctrl-3-1"]
  const b1s0GuardedIds = ["B1-0-guarded-1-0", "B1-0-guarded-1-1", "B1-0-guarded-2-0", "B1-0-guarded-2-1", "B1-0-guarded-3-0", "B1-0-guarded-3-1"]
  const b1s1CtrlIds = ["B1-1-ctrl-1-0", "B1-1-ctrl-1-1", "B1-1-ctrl-2-0", "B1-1-ctrl-2-1", "B1-1-ctrl-3-0", "B1-1-ctrl-3-1"]
  const b1s1GuardedIds = [...ABLATION_A_IDS]
  const b2s0CtrlIds = ["B2-0-ctrl-1-0", "B2-0-ctrl-1-1"]
  const b2s0GuardedIds = ["B2-0-guarded-1-0", "B2-0-guarded-1-1"]
  const b2s1CtrlIds = ["B2-1-ctrl-1-1"]
  const b2s1GuardedIds = ["B2-1-guarded-1-0", "B2-1-guarded-1-1"]

  const balanced = {
    B1_s0_ctrl: summarizeStats(allRowsFor(b1s0CtrlIds)),
    B1_s0_guarded: summarizeStats(allRowsFor(b1s0GuardedIds)),
    B1_s1_ctrl: summarizeStats(allRowsFor(b1s1CtrlIds)),
    B1_s1_guarded_raw: summarizeStats(allRowsFor(b1s1GuardedIds)),
    B1_s1_guarded_patchAB: summarizeStats(patchABRows),
    B2_s0_ctrl: summarizeStats(allRowsFor(b2s0CtrlIds)),
    B2_s0_guarded: summarizeStats(allRowsFor(b2s0GuardedIds)),
    B2_s1_ctrl: summarizeStats(allRowsFor(b2s1CtrlIds)),
    B2_s1_guarded: summarizeStats(allRowsFor(b2s1GuardedIds)),
  }

  // Equal-weighted scenario averages for B1 (raw vs patch-AB)
  const b1EqCtrl = (balanced.B1_s0_ctrl.delta + balanced.B1_s1_ctrl.delta) / 2
  const b1EqGuardedRaw = (balanced.B1_s0_guarded.delta + balanced.B1_s1_guarded_raw.delta) / 2
  const b1EqGuardedPatchAB = (balanced.B1_s0_guarded.delta + balanced.B1_s1_guarded_patchAB.delta) / 2

  const slotsByScene = { 0: loadArchiveSlots(0), 1: loadArchiveSlots(1) } as const
  const nameView = await buildNames(slotsByScene)

  // Export 6 human-readable paired replay logs
  const replayPlan: Array<{
    file: string
    title: string
    treeId: string
    variant: string
    scene: 0 | 1
    plan: Plan
    row: EvalRow
    why: string
  }> = []

  const jobMap = new Map(jobs.map((j) => [j.id, j.plan]))
  const pickRow = (rows: EvalRow[], pred: (r: EvalRow) => boolean): EvalRow | undefined => rows.find(pred)

  // 1) Raw declareEnd trap W->L
  for (const tid of ABLATION_A_IDS) {
    const row = pickRow(evData.rows[tid] ?? [], (r) => r.base === "W" && r.candidate === "L")
    if (row) {
      const rawPlan = normalizePlanNumericFields(treeById.get(tid)!.plan)
      replayPlan.push({
        file: "01-raw-declareEnd-trap-WL.md",
        title: "案例 1：Scenario 1 raw 意图内无条件 declareEnd 陷阱（W→L）",
        treeId: tid,
        variant: "raw",
        scene: 1,
        plan: rawPlan,
        row: pickRow(evalRows[`${tid}::patch-A`]!, (r) => r.seed === row.seed && r.seat === row.seat && r.pool === row.pool && r.candidate === "W") ?? row,
        why: `对比 raw 与 patch-A 在同一种子/座次下的行为，展示意图内无条件 declareEnd 如何提前吞掉全局规则（raw=${row.pool} ${row.seed}/${row.seat}）。`,
      })
      break
    }
  }

  // 2) Raw tuning drop W->L (prefer a tuning divergence row)
  const tuningCandidate = ABLATION_A_IDS.map((tid) => ({
    tid,
    row: pickRow(evalRows[`${tid}::patch-A`]!, (r) => r.base === "W" && r.candidate === "L" && r.phase === "调和"),
  })).find((x) => x.row !== undefined)
  if (tuningCandidate?.row) {
    const tid = tuningCandidate.tid
    const row = tuningCandidate.row
    replayPlan.push({
      file: "02-raw-tuning-drop-WL.md",
      title: "案例 2：Scenario 1 元素调和弃掉受保护核心牌（W→L）",
      treeId: tid,
      variant: "patch-A",
      scene: 1,
      plan: jobMap.get(`${tid}::patch-A`)!,
      row,
      why: `剥离 declareEnd 陷阱后仍在调和阶段出现首次分歧（${row.baseAction} vs ${row.candAction}），展示 forbid_def_ids 缩水造成的损失。`,
    })
  }

  // 3) Scenario 1 patch-AB remaining W->L
  const s1RemLoss = ABLATION_A_IDS.map((tid) => ({
    tid,
    row: pickRow(evalRows[`${tid}::patch-AB`]!, (r) => r.base === "W" && r.candidate === "L" && r.phase === "出牌顺序或目标")
      ?? pickRow(evalRows[`${tid}::patch-AB`]!, (r) => r.base === "W" && r.candidate === "L"),
  })).find((x) => x.row !== undefined)
  if (s1RemLoss?.row) {
    replayPlan.push({
      file: "03-patchAB-s1-remaining-WL.md",
      title: "案例 3：Scenario 1 patch-AB 残余策略分歧（W→L）",
      treeId: s1RemLoss.tid,
      variant: "patch-AB",
      scene: 1,
      plan: jobMap.get(`${s1RemLoss.tid}::patch-AB`)!,
      row: s1RemLoss.row,
      why: "同时修复 declareEnd 陷阱与 forbid_def_ids 缩水后仍发生的胜转负，适合人类玩家评估战斗出牌/意图优先级的合理性。",
    })
  }

  // 4) Scenario 1 patch-AB L->W (or distinct W->L if no L->W)
  const s1Gain = ABLATION_A_IDS.map((tid) => ({
    tid,
    row: pickRow(evalRows[`${tid}::patch-AB`]!, (r) => r.base === "L" && r.candidate === "W"),
  })).find((x) => x.row !== undefined)
  if (s1Gain?.row) {
    replayPlan.push({
      file: "04-patchAB-s1-gain-LW.md",
      title: "案例 4：Scenario 1 patch-AB 负转胜策略分歧（L→W）",
      treeId: s1Gain.tid,
      variant: "patch-AB",
      scene: 1,
      plan: jobMap.get(`${s1Gain.tid}::patch-AB`)!,
      row: s1Gain.row,
      why: "patch-AB 修复两处确定性缺陷后反败为胜的对局，对比冠军与候选的关键决策差异。",
    })
  } else {
    const altLoss = ABLATION_A_IDS.slice(1).map((tid) => ({
      tid,
      row: pickRow(evalRows[`${tid}::patch-AB`]!, (r) => r.base === "W" && r.candidate === "L" && (r.seed !== s1RemLoss?.row?.seed || r.pool !== s1RemLoss?.row?.pool)),
    })).find((x) => x.row !== undefined)
    if (altLoss?.row) {
      replayPlan.push({
        file: "04-patchAB-s1-second-WL.md",
        title: "案例 4：Scenario 1 patch-AB 另一棵树残余分歧（W→L）",
        treeId: altLoss.tid,
        variant: "patch-AB",
        scene: 1,
        plan: jobMap.get(`${altLoss.tid}::patch-AB`)!,
        row: altLoss.row,
        why: "patch-AB 无或极少 L→W 时补充另一棵候选树的残余 W→L 供人工审阅。",
      })
    }
  }

  // 5) Scenario 0 B1-0-guarded L->W
  const s0GainRow = pickRow(evData.rows["B1-0-guarded-2-0"] ?? [], (r) => r.base === "L" && r.candidate === "W")
    ?? pickRow(evData.rows["B1-0-guarded-3-0"] ?? [], (r) => r.base === "L" && r.candidate === "W")
  if (s0GainRow) {
    const tid = (evData.rows["B1-0-guarded-2-0"] ?? []).includes(s0GainRow) ? "B1-0-guarded-2-0" : "B1-0-guarded-3-0"
    replayPlan.push({
      file: "05-s0-guarded-gain-LW.md",
      title: "案例 5：Scenario 0 guarded 胜过冠军的对局（L→W）",
      treeId: tid,
      variant: "raw",
      scene: 0,
      plan: normalizePlanNumericFields(treeById.get(tid)!.plan),
      row: s0GainRow,
      why: "双方均为合法且无时序违规的计划树，人类玩家可判断 guarded 的改动是否确实是更优战术。",
    })
  }

  // 6) Scenario 0 B1-0-guarded W->L
  const s0LossRow = pickRow(evData.rows["B1-0-guarded-2-0"] ?? [], (r) => r.base === "W" && r.candidate === "L")
    ?? pickRow(evData.rows["B1-0-guarded-3-0"] ?? [], (r) => r.base === "W" && r.candidate === "L")
  if (s0LossRow) {
    const tid = (evData.rows["B1-0-guarded-2-0"] ?? []).includes(s0LossRow) ? "B1-0-guarded-2-0" : "B1-0-guarded-3-0"
    replayPlan.push({
      file: "06-s0-guarded-loss-WL.md",
      title: "案例 6：Scenario 0 guarded 负于冠军的对局（W→L）",
      treeId: tid,
      variant: "raw",
      scene: 0,
      plan: normalizePlanNumericFields(treeById.get(tid)!.plan),
      row: s0LossRow,
      why: "与案例 5 同一棵树在同一批 E3 种子下的胜转负对局，便于人类玩家评估取舍是否合理。",
    })
  }

  const replayIndex = await writeReplaysAndIndex(
    replayPlan.map((item) => ({
      file: item.file,
      title: item.title,
      treeId: item.treeId,
      variant: item.variant,
      scene: item.scene,
      plan: item.plan,
      pool: item.row.pool,
      seed: item.row.seed,
      seat: item.row.seat,
      why: item.why,
    })),
    slotsByScene,
    nameView,
  )

  const wallSec = (Date.now() - startedAt) / 1000
  const summary = {
    version: VERSION,
    freeGiB,
    concurrency,
    wallSec,
    h1ProtectedCount: h1Protected.length,
    h1ProtectedIds: h1Protected,
    patchMeta,
    rescuedCheck,
    ablationAPooled,
    ablationAByTree: Object.fromEntries(
      ABLATION_A_IDS.map((tid) => [
        tid,
        {
          raw: evData.metrics[tid],
          patchA: jobStats[`${tid}::patch-A`],
          patchAB: jobStats[`${tid}::patch-AB`],
        },
      ]),
    ),
    rescuedByTree: Object.fromEntries(RESCUED_IDS.map((tid) => [tid, jobStats[`${tid}::rescued`]])),
    balanced,
    equalWeightedB1: {
      ctrl: b1EqCtrl,
      guardedRaw: b1EqGuardedRaw,
      guardedPatchAB: b1EqGuardedPatchAB,
      diffRaw: b1EqGuardedRaw - b1EqCtrl,
      diffPatchAB: b1EqGuardedPatchAB - b1EqCtrl,
    },
    replays: replayIndex,
  }
  writeFileSync(join(OUT_ROOT, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8")

  const reportLines = [
    "# Scenario 1 外科式因果消融与 `predictions` 救援评估",
    "",
    `零模型调用、零网络请求、费用 **¥0**。版本 \`${VERSION}\`，并行度 \`${concurrency}\`，D 盘可用 \`${freeGiB.toFixed(2)} GiB\`，总耗时 \`${wallSec.toFixed(1)}\` 秒。共新评估 \`${jobs.length * 112}\` 局 E3 双座次配对对局（非 H 种子，全部通过 \`seedPoolReservationErrors\`）。`,
    "",
    "## 一、Ablation A：Scenario 1 `B1-1-guarded` 4 棵树因果拆解",
    "",
    "| 版本 | 局数 | `ΔWR` | 95% CI | `W→L / L→W / WW / LL / W→D` | McNemar `p` | `W→L` 首次分歧 |",
    "| --- | ---: | ---: | --- | --- | ---: | --- |",
    ...(["raw", "patchA", "patchAB"] as const).map((k) => {
      const s = ablationAPooled[k]
      const ph = Object.entries(s.phases).sort((a, b) => b[1] - a[1]).map(([p, n]) => `${p}:${n}`).join("，")
      return `| \`${k}\` | ${s.n} | ${fmtPp(s.delta)} | ${fmtCi(s.ci)} | ${s.WL}/${s.LW}/${s.WW}/${s.LL}/${s.WD} | ${s.p.toExponential(3)} | ${ph} |`
    }),
    "",
    "### 逐树明细",
    "",
    "| 树 | `raw ΔWR` | `patch-A ΔWR` | `patch-AB ΔWR` | 剥离的 `declareEnd` | 补回的 `forbid_def_ids` 规则 |",
    "| --- | ---: | ---: | ---: | --- | --- |",
    ...ABLATION_A_IDS.map((tid) => {
      const r = evData.metrics[tid]!
      const a = jobStats[`${tid}::patch-A`]!
      const ab = jobStats[`${tid}::patch-AB`]!
      const rem = patchMeta[`${tid}::patch-A`]!.removed.map((x) => `${x.intentId}(p=${x.priority})`).join("、") || "无"
      const pat = patchMeta[`${tid}::patch-AB`]!.patchedRules.join("、") || "无"
      return `| \`${tid}\` | ${fmtPp(r.delta)} | ${fmtPp(a.delta)} | ${fmtPp(ab.delta)} | ${rem} | ${pat} |`
    }),
    "",
    "## 二、Ablation B：8 棵因缺 `predictions` 被拒候选零成本救援",
    "",
    "8/8 棵经过修复后的 `normalizeV3PopArtifactPlan` + `validateGamePlan` 均通过校验。",
    "",
    "| 树 | `ΔWR` | 95% CI | `W→L / L→W / WW / LL` | McNemar `p` |",
    "| --- | ---: | --- | --- | ---: |",
    ...RESCUED_IDS.map((tid) => {
      const s = jobStats[`${tid}::rescued`]!
      return `| \`${tid}\` | ${fmtPp(s.delta)} | ${fmtCi(s.ci)} | ${s.WL}/${s.LW}/${s.WW}/${s.LL} | ${s.p.toExponential(3)} |`
    }),
    "",
    "### 救援后场景重平衡对比",
    "",
    "| 分组 | 局数 | `ΔWR` | 95% CI |",
    "| --- | ---: | ---: | --- |",
    ...Object.entries(balanced).map(([k, s]) => `| \`${k}\` | ${s.n} | ${fmtPp(s.delta)} | ${fmtCi(s.ci)} |`),
    "",
    `- **B1 两场景等权（raw）**：\`ctrl ${fmtPp(b1EqCtrl)}\` vs \`guarded ${fmtPp(b1EqGuardedRaw)}\`（差 \`${fmtPp(b1EqGuardedRaw - b1EqCtrl)}\`）`,
    `- **B1 两场景等权（Scenario 1 用 patch-AB）**：\`ctrl ${fmtPp(b1EqCtrl)}\` vs \`guarded ${fmtPp(b1EqGuardedPatchAB)}\`（差 \`${fmtPp(b1EqGuardedPatchAB - b1EqCtrl)}\`）`,
    "",
    "## 三、人类玩家复盘对局日志",
    "",
    "详见 [`replays/INDEX.md`](./replays/INDEX.md)：",
    "",
    ...replayIndex.map((r) => `- [\`${r.file}\`](./replays/${r.file}) — ${r.title}（\`${r.pool}\` #${r.seed} 座${r.seat}，**${r.result}**，首次分歧 \`${r.firstDiff}\`）`),
    "",
  ]
  writeFileSync(join(OUT_ROOT, "REPORT.md"), reportLines.join("\n"), "utf8")
  console.log(`Done in ${wallSec.toFixed(1)}s. Wrote ${OUT_ROOT}/REPORT.md and ${replayIndex.length} replays.`)
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  void main()
}
