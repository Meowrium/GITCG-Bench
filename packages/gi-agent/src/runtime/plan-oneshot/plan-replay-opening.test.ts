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

/**
 * opening 语料域扩展的测试（2026-09-21 波 2）：
 * ① 语料扩展（opening 点入 `openingPoints`、action 点形状逐字节不变、逐方法诊断计数、
 *    lean 无签名 ⇒ dropped、`selectCard` 排除并记数）；
 * ② `openingReplayDiff` 的逐节求值（三节各自的变与不变、keep 优先、when 闸、minKeep、
 *    候选数自检、手牌脱敏、执舵侧视角）；
 * ③ 回注文本（`formatPatchVerification` 的 `opening replay` 行：diff 样例 / no-op /
 *    不可度量三分）。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import {
  formatCorpusGapNote,
  formatMatrixSummary,
  formatOpeningReplayLine,
  formatPatchVerification,
  loadReplayCorpus,
  openingReplayDiff,
  replayPlan,
  sideFileNames,
  type ReplayCorpus,
} from "./plan-replay.js"
import type { GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"

const gameData = getData(CURRENT_VERSION)

// ── fixture ──────────────────────────────────────────────────────────────

interface CharView { id: number; definitionId: number; health: number; maxHealth: number; energy: number; maxEnergy: number; aura: number; defeated: boolean }

function charView(definitionId: number, id: number, defeated = false): CharView {
  return { id, definitionId, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated }
}

/** 玩家视角 state 最小构造：self / opp 两个座位，座位下标 = 该视角的 player[0]/[1] */
function viewState(opts: {
  self: { characters?: CharView[]; hand?: number[]; dice?: number[]; hiddenHand?: boolean }
  opp?: { characters?: CharView[]; hand?: number[]; dice?: number[] }
  round?: number
  turn?: number
  phase?: number
}): unknown {
  const handCard = (defIds: number[] | undefined, hidden: boolean, baseId: number) =>
    (defIds ?? []).map((definitionId, i) => ({ id: baseId + i, definitionId: hidden ? 0 : definitionId }))
  return {
    roundNumber: opts.round ?? 0,
    currentTurn: opts.turn ?? 0,
    phase: opts.phase ?? 0,
    player: [
      {
        activeCharacterId: -1,
        character: opts.self.characters ?? [charView(1305, -1), charView(1209, -2), charView(1111, -3)],
        dice: opts.self.dice ?? [],
        handCard: handCard(opts.self.hand, opts.self.hiddenHand ?? false, -100),
        summon: [], support: [], combatStatus: [], declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [],
      },
      {
        activeCharacterId: -10,
        character: opts.opp?.characters ?? [charView(2203, -10), charView(1507, -11), charView(1104, -12)],
        dice: opts.opp?.dice ?? [],
        handCard: handCard(opts.opp?.hand, true, -200),
        summon: [], support: [], combatStatus: [], declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [],
      },
    ],
  }
}

interface OpeningFixtureEntry {
  seq: number
  method: "action" | "chooseActive" | "switchHands" | "rerollDice" | "selectCard"
  state: unknown
  /** 省略 = lean 形态（无内嵌签名，记 sigHash） */
  signature?: boolean
  candidateCount?: number
}

/**
 * 单局 trace fixture：`traceSide` = 该局实际执舵侧（写进 trace.side）。
 * 回放文件仍按**角色**命名（`sideFileNames(0)` = plan_trace.json / plan_eval.json），
 * 与真实 run 目录的 alternateFirstPlayer 形态一致。
 */
function writeOpeningFixture(runDir: string, traceSide: 0 | 1, entries: OpeningFixtureEntry[]): void {
  const { traceName, evalName } = sideFileNames(0)
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  const traceEntries = entries.map((e) => ({
    seq: e.seq, stateLogIndex: null, round: 0, turn: 0, method: e.method,
    phaseId: null, candidateCount: e.candidateCount ?? 3,
    matchedRule: null, fallbackUsed: false, chosen: null, notes: [],
    ...(e.signature === false ? { sigHash: `deadbeef0000000${e.seq}` } : { stateSignature: JSON.stringify(e.state) }),
  }))
  writeFileSync(join(gameDir, traceName), JSON.stringify({
    version: "PlanTraceV1", planId: "bbbbbbbbbbbb", parentPlanId: null, seed: 1,
    deckCodes: ["ABC", "ABC"], side: traceSide, opponentPolicy: "baseline",
    entries: traceEntries,
    summary: { result: "win", rounds: 5, decisionCounts: { total: entries.length, ruleMatched: 0, fallback: 0 }, coverage: 1, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {} },
  }))
  writeFileSync(join(gameDir, evalName), JSON.stringify({ points: [] }))
}

function makeRunDir(): string {
  return mkdtempSync(join(tmpdir(), "plan-replay-opening-"))
}

/** PbDiceType 数值（cryo 1 / hydro 2 / pyro 3 / electro 4 / … / omni 8 / unspecified 0） */
const DICE = { pyro: 3, hydro: 2, omni: 8, unspecified: 0, cryo: 1 }

function planWithOpening(opening: Partial<GamePlanV1["opening"]>): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "bbbbbbbbbbbb",
    parentPlanId: null,
    createdAt: "2026-09-21T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [], ...opening },
    phases: [],
    rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "兜底" }],
    fallback: { policy: "conservative" },
  }
}

const diffOf = (corpus: ReplayCorpus, base: GamePlanV1, next: GamePlanV1) =>
  openingReplayDiff([{ corpus, basePlan: base, nextPlan: next }], gameData)

// ── ① 语料扩展 ───────────────────────────────────────────────────────────

describe("语料扩展：opening 决策点入语料（波 2）", () => {
  it("opening 三类入 openingPoints（带 method/side/candidateCount）；action 点不收 method/candidateCount", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "switchHands", state: viewState({ self: { hand: [330002, 332025] } }), candidateCount: 2 },
        { seq: 1, method: "chooseActive", state: viewState({ self: {} }), candidateCount: 3 },
        { seq: 2, method: "action", state: viewState({ self: {} }), candidateCount: 8 },
        { seq: 3, method: "rerollDice", state: viewState({ self: { dice: [DICE.pyro, DICE.hydro] } }), candidateCount: 2 },
        { seq: 4, method: "selectCard", state: viewState({ self: {} }), candidateCount: 5 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      // action 语料（`points`）= 命中矩阵的唯一输入：只有 action 条目
      expect(corpus.points).toHaveLength(1)
      expect(corpus.points[0]!.seq).toBe(2)
      // action 点不收 opening 专用增量键（method / candidateCount）；**落 side**
      // （视角修复批 2026-09-21：action 与 opening 同一来源 = 该局 trace.side）
      expect("method" in corpus.points[0]!).toBe(false)
      expect("candidateCount" in corpus.points[0]!).toBe(false)
      expect(corpus.points[0]!.side).toBe(0)
      // opening 语料：三类按 trace 顺序，method / side / candidateCount 齐备
      expect(corpus.openingPoints!.map((p) => [p.seq, p.method, p.side, p.candidateCount])).toEqual([
        [0, "switchHands", 0, 2],
        [1, "chooseActive", 0, 3],
        [3, "rerollDice", 0, 2],
      ])
      // selectCard 不入语料但记数（不静默）
      expect(corpus.diagnostics?.opening).toEqual({
        included: { chooseActive: 1, switchHands: 1, rerollDice: 1 },
        droppedNoSignature: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
        droppedUnparsable: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
        selectCardExcluded: 1,
      })
      // 命中矩阵读数不受影响（总点数仍只算 action）
      expect(replayPlan(planWithOpening({}), corpus, gameData).totalPoints).toBe(1)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("lean 无签名：逐方法记账（droppedNoSignature），opening 语料为空且缺口行点名方法", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "switchHands", state: viewState({ self: { hand: [330002] } }), signature: false },
        { seq: 1, method: "rerollDice", state: viewState({ self: { dice: [DICE.pyro] } }), signature: false },
        { seq: 2, method: "rerollDice", state: viewState({ self: { dice: [DICE.hydro] } }), signature: false },
        { seq: 3, method: "action", state: viewState({ self: {} }), signature: false },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(0)
      expect(corpus.openingPoints ?? []).toHaveLength(0)
      // 顶层计数仍是 action-only 口径（旧消费方语义不变），opening 账在嵌套键里
      expect(corpus.diagnostics?.droppedNoSignature).toBe(1)
      expect(corpus.diagnostics?.opening?.droppedNoSignature).toEqual({ chooseActive: 0, switchHands: 1, rerollDice: 2 })
      const gap = formatCorpusGapNote(corpus.diagnostics)
      expect(gap).toContain("corpus gap: 1 action point(s) dropped")
      expect(gap).toContain("opening corpus gap: switchHands 1, rerollDice 2")
      expect(gap).toContain("not evaluable")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("矩阵摘要：另报 opening 语料点数（不与 action 命中矩阵混分母）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "switchHands", state: viewState({ self: { hand: [330002] } }) },
        { seq: 1, method: "action", state: viewState({ self: {} }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const summary = formatMatrixSummary(replayPlan(planWithOpening({}), corpus, gameData), corpus)
      expect(summary).toContain("1 action decision points")
      expect(summary).toContain("opening decision points in corpus: 1 (chooseActive 0, switchHands 1, rerollDice 0)")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── ② opening 命中面求值 ─────────────────────────────────────────────────

describe("openingReplayDiff：逐节求值（变与不变）", () => {
  it("chooseActive：换角色 ⇒ changed；when 闸不满足时回落引擎首候选（同样读作 changed）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "chooseActive", state: viewState({ self: {}, round: 0 }), candidateCount: 3 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = planWithOpening({ chooseActive: [{ characterDefId: 1305, reason: "首发宵宫" }] })
      const next = planWithOpening({ chooseActive: [{ characterDefId: 1209, reason: "改夜兰首发" }] })
      const diff = diffOf(corpus, base, next)
      expect(diff.chooseActive).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.samples).toEqual(["game-0001:seq0 chooseActive 1305 → 1209"])
      // 同树 ⇒ changed 0（可核验的 no-op 读数，不是「无法度量」）
      expect(diffOf(corpus, base, base).chooseActive.changed).toBe(0)
      // when 闸：base 要求 round<=-1（不满足）⇒ 引擎首候选；next 恒真 ⇒ 命中 ⇒ changed
      const guarded = planWithOpening({
        chooseActive: [{ when: [{ field: "round", op: "<=", value: -1 } as WhenConditionV1], characterDefId: 1305, reason: "永不命中" }],
      })
      const ungated = planWithOpening({ chooseActive: [{ characterDefId: 1305, reason: "恒真" }] })
      const gated = diffOf(corpus, guarded, ungated)
      expect(gated.chooseActive.changed).toBe(1)
      expect(gated.samples[0]).toContain("engine-first → 1305")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("mulligan：toss 目标变化 ⇒ changed；keep 压过 toss；清空该节 ⇒ 换出空集（changed）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "switchHands", state: viewState({ self: { hand: [332025, 333008] } }), candidateCount: 2 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const tossA = planWithOpening({ mulligan: [{ toss: { cardDefId: 332025 }, reason: "换掉第一张" }] })
      const tossB = planWithOpening({ mulligan: [{ toss: { cardDefId: 333008 }, reason: "换掉第二张" }] })
      const changed = diffOf(corpus, tossA, tossB)
      expect(changed.mulligan).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(changed.samples[0]).toContain("mulligan toss [332025] → toss [333008]")
      // keep 命中即不被换出：toss 与 keep 同卡 ⇒ 换出空集
      const both = planWithOpening({ mulligan: [{ toss: { cardDefId: 332025 }, keep: { cardDefId: 332025 }, reason: "keep 优先" }] })
      expect(diffOf(corpus, both, tossA).mulligan.changed).toBe(1)
      expect(diffOf(corpus, both, both).mulligan.changed).toBe(0)
      // 清空该节（revise_opening entries: null 的合并结果）⇒ 无规则 = keep_all ⇒ 与 toss 规则不同
      const empty = planWithOpening({ mulligan: [] })
      expect(diffOf(corpus, tossA, empty).mulligan.changed).toBe(1)
      // cardTag 口径（core tag 词表）：food 命中 333008
      const byTag = planWithOpening({ mulligan: [{ toss: { cardTag: "food" }, reason: "换食物" }] })
      expect(diffOf(corpus, empty, byTag).mulligan.changed).toBe(1)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("reroll：keepElements 变化 ⇒ changed；minKeep 按骰序补足（万能与 UNSPECIFIED 恒留）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "rerollDice", state: viewState({ self: { dice: [DICE.pyro, DICE.hydro, DICE.omni, DICE.unspecified] } }), candidateCount: 4 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const keepPyro = planWithOpening({ reroll: [{ keepElements: ["pyro"], reason: "留火" }] })
      const keepHydro = planWithOpening({ reroll: [{ keepElements: ["hydro"], reason: "留水" }] })
      expect(diffOf(corpus, keepPyro, keepPyro).reroll.changed).toBe(0)
      const changed = diffOf(corpus, keepPyro, keepHydro)
      // keepPyro 换 [2(hydro)]；keepHydro 换 [3(pyro)]（omni 8 与 unspecified 0 恒留）
      expect(changed.reroll).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(changed.samples[0]).toContain("reroll [2] → reroll [3]")
      // minKeep 4 ⇒ 除 pyro/omni/UNSPECIFIED 已留 3 张外，再从待换序补留 1 张 ⇒ 待换集空
      const minKeep = planWithOpening({ reroll: [{ keepElements: ["pyro"], minKeep: 4, reason: "至少留 4" }] })
      expect(diffOf(corpus, keepPyro, minKeep).reroll.changed).toBe(1)
      expect(diffOf(corpus, keepPyro, minKeep).samples[0]).toContain("reroll [2] → reroll []")
      expect(diffOf(corpus, minKeep, minKeep).reroll.changed).toBe(0)
      const bucket = planWithOpening({ reroll: [{ buckets: [{ kind: "element", element: "hydro", count: 2 }], reason: "one hydro and one omni" }] })
      expect(diffOf(corpus, bucket, keepHydro).reroll).toEqual({ total: 1, measured: 1, changed: 0, dropped: 0 })
      // 无规则 = 引擎默认策略（保留存活角色元素 + 万能）；与命中规则不同 ⇒ changed
      expect(diffOf(corpus, planWithOpening({ reroll: [] }), keepPyro).reroll.changed).toBe(1)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("不可度量但不臆造：候选数自检不符 / 手牌被脱敏 ⇒ measured=0 + 原因", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        // candidateCount=2 但签名里 3 个存活角色（自检不符）
        { seq: 0, method: "chooseActive", state: viewState({ self: {} }), candidateCount: 2 },
        // 手牌 definitionId 全 0（对手视角 / 脱敏）
        { seq: 1, method: "switchHands", state: viewState({ self: { hand: [330002, 332025], hiddenHand: true } }), candidateCount: 2 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = planWithOpening({
        chooseActive: [{ characterDefId: 1305, reason: "a" }],
        mulligan: [{ toss: { cardDefId: 332025 }, reason: "b" }],
      })
      const next = planWithOpening({
        chooseActive: [{ characterDefId: 1209, reason: "c" }],
        mulligan: [{ toss: { cardDefId: 330002 }, reason: "d" }],
      })
      const diff = diffOf(corpus, base, next)
      expect(diff.chooseActive).toMatchObject({ total: 1, measured: 0, changed: 0 })
      expect(diff.mulligan).toMatchObject({ total: 1, measured: 0, changed: 0 })
      expect(diff.unmeasured.map((u) => u.count)).toEqual([1, 1])
      expect(diff.unmeasured.some((u) => u.reason.includes("candidate-count guard failed"))).toBe(true)
      expect(diff.unmeasured.some((u) => u.reason.includes("hand is hidden"))).toBe(true)
      // 不可度量 ≠ 无变化：文案必须明写 not measurable（不落 no-op 一句）
      const line = formatOpeningReplayLine(diff)
      expect(line).toContain("chooseActive not measurable (0/1 corpus points evaluable)")
      expect(line).not.toContain("no-op opening diff")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("执舵侧视角：trace.side=1 的局用 player[1] 的手牌求值（不是 corpus.side）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // 座位 1 是执舵侧（alternateFirstPlayer 的偶数局形态）：手牌在 player[1]
      const state = {
        roundNumber: 0, currentTurn: 0, phase: 0,
        player: [
          { activeCharacterId: -11, character: [charView(2203, -10), charView(1507, -11)], dice: [], handCard: [{ id: -200, definitionId: 0 }], summon: [], support: [], combatStatus: [], declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [] },
          { activeCharacterId: -1, character: [charView(1305, -1), charView(1209, -2)], dice: [], handCard: [{ id: -100, definitionId: 332025 }, { id: -101, definitionId: 333008 }], summon: [], support: [], combatStatus: [], declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [] },
        ],
      }
      writeOpeningFixture(runDir, 1, [{ seq: 0, method: "switchHands", state, candidateCount: 2 }])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.side).toBe(0)
      expect(corpus.openingPoints![0]!.side).toBe(1)
      const diff = diffOf(
        corpus,
        planWithOpening({ mulligan: [{ toss: { cardDefId: 332025 }, reason: "a" }] }),
        planWithOpening({ mulligan: [{ toss: { cardDefId: 333008 }, reason: "b" }] }),
      )
      // 读到 player[1] 的手牌 ⇒ 可度量且 changed（若按 corpus.side=0 读，会读到被脱敏的手牌）
      expect(diff.mulligan).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.samples[0]).toContain("toss [332025] → toss [333008]")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── ③ 回注文本 ───────────────────────────────────────────────────────────

describe("opening 回放读数回注（formatPatchVerification / formatOpeningReplayLine）", () => {
  it("有变更 ⇒ 报 changed/measured + 样例；无变更 ⇒ 落 no-op 一句", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "chooseActive", state: viewState({ self: {} }), candidateCount: 3 },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = planWithOpening({ chooseActive: [{ characterDefId: 1305, reason: "a" }] })
      const next = planWithOpening({ chooseActive: [{ characterDefId: 1209, reason: "b" }] })
      const baseReplay = replayPlan(base, corpus, gameData)
      const nextReplay = replayPlan(next, corpus, gameData)
      const text = formatPatchVerification({ opsCount: 1, assertions: [], base: baseReplay, next: nextReplay, openingDiff: diffOf(corpus, base, next) })
      expect(text).toContain("opening replay (1 opening decision point(s) in corpus): chooseActive 1/1 changed")
      expect(text).toContain("opening decision changes: game-0001:seq0 chooseActive 1305 → 1209")
      // 无变更 ⇒ no-op 一行（明确是「可核验的无变化」，不是「无法度量」）
      const noop = formatPatchVerification({ opsCount: 1, assertions: [], base: baseReplay, next: nextReplay, openingDiff: diffOf(corpus, base, base) })
      expect(noop).toContain("no-op opening diff")
      expect(noop).not.toContain("opening decision changes")
      // 2026-10-27（路线级反思批）G：no-op 的语义禁令必须与读数同处出现——
      // 只说两棵树在已归档可求值点上选择一致；不是原路线健康证明、不是强度/路线正确性结果、
      // 不得作为 route_audit 证据（keep 也不能拿它背书）。
      expect(noop).toContain("This is a same-choice readout on the archived evaluable points only")
      expect(noop).toContain("does NOT prove the current route is healthy")
      expect(noop).toContain("does NOT cover unarchived positions")
      expect(noop).toContain("is NOT a strength or route-correctness result")
      expect(noop).toContain("must not be cited as route-audit evidence")
      // 有变更时**不**落禁令句（禁令只属于 no-op 读法，不能到处出现）
      expect(text).not.toContain("same-choice readout")
      // 缺省（旧路径不传）⇒ 文案逐字节不变（不含 opening 行）
      const legacy = formatPatchVerification({ opsCount: 1, assertions: [], base: baseReplay, next: nextReplay })
      expect(legacy).not.toContain("opening replay")
      expect(formatOpeningReplayLine(undefined)).toBe("")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("reroll 不可度量（lean 无签名 ⇒ 剔除行）⇒ 明写 not measurable 与原因，不读作无效", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeOpeningFixture(runDir, 0, [
        { seq: 0, method: "rerollDice", state: viewState({ self: { dice: [DICE.pyro] } }), signature: false },
        { seq: 1, method: "rerollDice", state: viewState({ self: { dice: [DICE.hydro] } }), signature: false },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = planWithOpening({ reroll: [{ keepElements: ["pyro"], reason: "a" }] })
      const next = planWithOpening({ reroll: [{ keepElements: ["hydro"], reason: "b" }] })
      const line = formatOpeningReplayLine(diffOf(corpus, base, next))
      expect(line).toContain("no opening decision point in corpus")
      expect(line).toContain("reroll not measurable (no evaluable corpus point; 2 opening row(s) dropped without a state signature)")
      expect(line).toContain("cannot be verified mechanically here")
      expect(line).not.toContain("no-op")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("旧语料（无 opening 决策点、无剔除记录）⇒ 空串（回注文案逐字节不变）", () => {
    const empty = {
      chooseActive: { total: 0, measured: 0, changed: 0, dropped: 0 },
      mulligan: { total: 0, measured: 0, changed: 0, dropped: 0 },
      reroll: { total: 0, measured: 0, changed: 0, dropped: 0 },
      samples: [],
      unmeasured: [],
    }
    expect(formatOpeningReplayLine(empty)).toBe("")
  })
})

// ── ④ 组合链 opening 下探（与执行期 chooseActiveCharacter / chooseMulligan / chooseRerollDice 同序）─
// 口径：Single 层整体前置，Single 未命中（无规则 / when 假 / 目标不在候选面）才继续求值 General；
// 两层都未命中时 reroll 保留全部骰面（不再隐式执行引擎默认换骰），chooseActive/mulligan 落引擎
// 默认（first_candidate / keep_all）——与 plan-player-io 的决策路径逐节对齐。

/** 组合链输入：single 缺省 = general-only 层化链 */
const chainOf = (general: GamePlanV1, single: GamePlanV1 | null) => ({
  general,
  ...(single !== null ? { single: { plan: single, label: "hongniu" } } : {}),
  layered: true,
})

describe("组合链 opening 下探：Single 未命中 → General（与执行期同序）", () => {
  const generalRules = () => planWithOpening({
    chooseActive: [{ characterDefId: 1305, reason: "general 首发" }],
    mulligan: [{ toss: { cardDefId: 332025 }, reason: "general 换第一张" }],
    reroll: [{ keepElements: ["pyro"], reason: "general 留火" }],
  })
  const generalOther = () => planWithOpening({
    chooseActive: [{ characterDefId: 1209, reason: "换人" }],
    mulligan: [{ toss: { cardDefId: 333008 }, reason: "换第二张" }],
    reroll: [{ keepElements: ["hydro"], reason: "留水" }],
  })
  // single 三节全部未命中：目标 defId 不在候选、恒假 when
  const singleMiss = () => planWithOpening({
    chooseActive: [{ characterDefId: 999999, reason: "目标不在候选" }],
    mulligan: [{ toss: { cardDefId: 999999 }, reason: "手牌里没有" }],
    reroll: [{ when: [{ field: "round", op: ">=", value: 99 } as WhenConditionV1], keepElements: ["hydro"], reason: "恒假" }],
  })
  const singleHit = () => planWithOpening({
    chooseActive: [{ characterDefId: 1111, reason: "single 首发" }],
    mulligan: [{ toss: { cardDefId: 333008 }, reason: "single 换第二张" }],
    reroll: [{ keepElements: ["hydro"], reason: "single 留水" }],
  })

  async function corpusOfPoints(): Promise<{ corpus: ReplayCorpus; cleanup: () => void }> {
    const runDir = makeRunDir()
    mkdirSync(runDir, { recursive: true })
    writeOpeningFixture(runDir, 0, [
      { seq: 0, method: "chooseActive", state: viewState({ self: {}, round: 0 }), candidateCount: 3 },
      { seq: 1, method: "switchHands", state: viewState({ self: { hand: [332025, 333008] } }), candidateCount: 2 },
      { seq: 2, method: "rerollDice", state: viewState({ self: { dice: [DICE.pyro, DICE.hydro, DICE.omni] } }), candidateCount: 3 },
    ])
    return { corpus: await loadReplayCorpus(runDir, 0), cleanup: () => rmSync(runDir, { recursive: true, force: true }) }
  }

  it("Single 三节都未命中 ⇒ 三节都读 General 的决策（不是引擎默认）", async () => {
    const { corpus, cleanup } = await corpusOfPoints()
    try {
      const general = generalRules()
      const diff = openingReplayDiff([{
        corpus,
        basePlan: general,
        nextPlan: generalOther(),
        baseChain: chainOf(general, singleMiss()),
        nextChain: chainOf(generalOther(), singleMiss()),
      }], gameData)
      expect(diff.chooseActive).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.mulligan).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.reroll).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.unmeasured).toEqual([])
      // 读数取 General 的值：1305（不是 engine-first）、toss 332025、reroll [2]（留火）
      expect(diff.samples).toEqual([
        "game-0001:seq0 chooseActive 1305 → 1209",
        "game-0001:seq1 mulligan toss [332025] → toss [333008]",
        "game-0001:seq2 reroll reroll [2] → reroll [3]",
      ])
      // 同链 ⇒ 全 no-op（可核验的无变化，不是「无法度量」）
      const noop = openingReplayDiff([{
        corpus,
        basePlan: general,
        nextPlan: general,
        baseChain: chainOf(general, singleMiss()),
        nextChain: chainOf(general, singleMiss()),
      }], gameData)
      expect(noop.chooseActive.changed + noop.mulligan.changed + noop.reroll.changed).toBe(0)
      expect(noop.chooseActive.measured + noop.mulligan.measured + noop.reroll.measured).toBe(3)
    } finally {
      cleanup()
    }
  })

  it("Single 命中时压过 General（层主序：single 在前）", async () => {
    const { corpus, cleanup } = await corpusOfPoints()
    try {
      const diff = openingReplayDiff([{
        corpus,
        basePlan: generalRules(),
        nextPlan: generalRules(),
        baseChain: chainOf(generalRules(), singleMiss()),
        nextChain: chainOf(generalRules(), singleHit()),
      }], gameData)
      // 未命中的 single 层读 general；命中的 single 层覆盖 general ⇒ 逐节都 changed
      expect(diff.samples).toEqual([
        "game-0001:seq0 chooseActive 1305 → 1111",
        "game-0001:seq1 mulligan toss [332025] → toss [333008]",
        "game-0001:seq2 reroll reroll [2] → reroll [3]",
      ])
    } finally {
      cleanup()
    }
  })

  it("Single 层省略 opening：链按空节处理并落到 General；单树缺 opening 同样可度量", async () => {
    const { corpus, cleanup } = await corpusOfPoints()
    try {
      const general = generalRules()
      const singleNoOpening = singleMiss()
      delete (singleNoOpening as { opening?: unknown }).opening
      const diff = openingReplayDiff([{
        corpus,
        basePlan: general,
        nextPlan: general,
        baseChain: chainOf(general, singleNoOpening),
        nextChain: chainOf(general, singleNoOpening),
      }], gameData)
      // 三节都落到 General 且可度量（缺 opening 不当成不可度量或崩溃）
      expect(diff.chooseActive.measured + diff.mulligan.measured + diff.reroll.measured).toBe(3)
      expect(diff.unmeasured).toEqual([])
      expect(diff.samples).toEqual([])
      // 单树路径：base/next 都省略 opening ⇒ 按空树求值，不抛错
      const noOpeningBase = planWithOpening({})
      const noOpeningNext = planWithOpening({})
      delete (noOpeningBase as { opening?: unknown }).opening
      delete (noOpeningNext as { opening?: unknown }).opening
      const singleTree = openingReplayDiff([{ corpus, basePlan: noOpeningBase, nextPlan: noOpeningNext }], gameData)
      expect(singleTree.unmeasured).toEqual([])
      expect(singleTree.chooseActive.measured + singleTree.mulligan.measured + singleTree.reroll.measured).toBe(3)
    } finally {
      cleanup()
    }
  })

  it("两层 reroll 都未命中 ⇒ 保留全部骰面（不再回落到引擎默认换骰）", async () => {
    const { corpus, cleanup } = await corpusOfPoints()
    try {
      // 三节与 generalRules 相同，只有 reroll 恒假 ⇒ 唯一变化就是 reroll 决策
      const bothMiss = planWithOpening({
        chooseActive: [{ characterDefId: 1305, reason: "general 首发" }],
        mulligan: [{ toss: { cardDefId: 332025 }, reason: "general 换第一张" }],
        reroll: [{ when: [{ field: "round", op: ">=", value: 99 } as WhenConditionV1], keepElements: ["pyro"], reason: "恒假" }],
      })
      const diff = openingReplayDiff([{
        corpus,
        basePlan: bothMiss,
        nextPlan: generalRules(),
        baseChain: chainOf(bothMiss, singleMiss()),
        nextChain: chainOf(generalRules(), singleMiss()),
      }], gameData)
      expect(diff.reroll).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.samples[0]).toContain("reroll reroll [] → reroll [2]")
      // general-only 层化链（无 single）同一口径：两节恒假 ⇒ 保留全部
      const generalOnlyDiff = openingReplayDiff([{
        corpus,
        basePlan: bothMiss,
        nextPlan: generalRules(),
        baseChain: chainOf(bothMiss, null),
        nextChain: chainOf(generalRules(), null),
      }], gameData)
      expect(generalOnlyDiff.reroll.changed).toBe(1)
      expect(generalOnlyDiff.samples[0]).toContain("reroll [] → reroll [2]")
    } finally {
      cleanup()
    }
  })
})
