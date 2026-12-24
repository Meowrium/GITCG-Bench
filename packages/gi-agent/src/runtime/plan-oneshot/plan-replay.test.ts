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
 * plan-replay 测试：fixture run 目录（1 局 trace+eval）上的静态回放矩阵、
 * 与原计划的 diff、逐 op 反事实断言、本侧文件授权边界（side1 数据不被 side0 语料读取）。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import {
  loadReplayCorpus,
  decisionPointKeyOf,
  replayPlan,
  replayChainPlan,
  replayChainPointKeys,
  replayChainIntentViews,
  replayPortfolio,
  replayWhenTrueRefs,
  replayPlanWhenTrueRefs,
  diagnoseZeroHitConjuncts,
  formatZeroHitDiagnostics,
  verifyPatchAssertions,
  verifyPortfolioPatchAssertions,
  formatPatchVerification,
  formatMatrixSummary,
  formatStaticLintLine,
  formatCorpusGapNote,
  formatOppEstimateGatedNote,
  oppEstimateGatedRuleKeysOf,
  unionOppEstimateGatedRules,
  whenFieldPathsOf,
  ruleKeyOf,
  portfolioChainInputOf,
  STATIC_LINT_LINE_CAP,
  sideFileNames,
  type ReplayCorpus,
} from "./plan-replay.js"
import { lintPlan } from "./fields-lint.js"
import { applyPlanPatch } from "./plan-patch.js"
import { collectRuleKeys, collectReplayDeclaredRuleKeys } from "./rule-key.js"
// 方案 B P1 验收⑤的实证：reflect 的零命中分桶（cli/thenmiss-split）用同一批 refs——
// 本用例只读导入该纯函数，验证"脚本键退出声明键集 ⇒ 无假死行"。
import { splitThenMiss, zeroHitBuckets } from "./cli/thenmiss-split.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import type { ResolvedPortfolio } from "./portfolio.js"
import type { GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const gameData = getData(CURRENT_VERSION)

/** 真实牌表码（hasCardP 口径测试用：known_deck 解码路径） */
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

/** 玩家视角 state 最小构造（字段与 fields.ts 求值所需对齐） */
function state(opts: { dice?: number[]; hp?: number; oppHp?: number; activeDefId?: number; round?: number }): unknown {
  const dice = opts.dice ?? [6, 6, 8, 3, 3]
  const mkChar = (defId: number, hp: number, id: number, active: boolean) => ({
    id, definitionId: defId, health: hp, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false,
    ...(active ? {} : {}),
  })
  return {
    roundNumber: opts.round ?? 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: -1,
        character: [mkChar(opts.activeDefId ?? 1605, opts.hp ?? 10, -1, true), mkChar(1309, 10, -2, false), mkChar(1602, 12, -3, false)],
        dice,
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        initiativeSkill: [],
        legendUsed: false,
        pileCard: [],
      },
      {
        activeCharacterId: -4,
        character: [mkChar(2301, opts.oppHp ?? 6, -4, true), mkChar(2302, 8, -5, false), mkChar(2303, 8, -6, false)],
        dice: [1, 1, 2],
        handCard: [{ definitionId: 330002, id: -100 }],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        initiativeSkill: [],
        legendUsed: false,
        pileCard: [],
      },
    ],
  }
}

function plan(opts?: { tuningWhen?: never[] | undefined }): GamePlanV1 {
  void opts
  return {
    version: "GamePlanV1",
    planId: "bbbbbbbbbbbb",
    parentPlanId: null,
    createdAt: "2026-08-30T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      { priority: 5, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "岩战技" },
      { priority: 20, when: [{ field: "opponent.active.hp", op: "<=", value: 4 }], then: { action_case: "useSkill", skill_type: "normal_attack", target: "opponent.active" }, reason: "收头普攻" },
      { priority: 30, then: { action_case: "elementalTuning" }, reason: "调和兜底" },
    ],
    fallback: { policy: "conservative" },
  }
}

/**
 * M1 用 fixture：early_game 仅 round<=1 活跃；层内 priority 5（恒真）压过 global 10。
 * round=1 的点上 global:10 的 when 恒真但被截胡 ⇒ hits=0 / shadowed>0 / 无 thenMiss。
 */
function phasePlanForM1(): GamePlanV1 {
  return {
    ...plan(),
    phases: [{
      phaseId: "early_game",
      when: [{ field: "round", op: "<=", value: 1 }],
      rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "仅早期生效" }],
    }],
    rules: [{ priority: 10, when: [], then: { action_case: "elementalTuning" }, reason: "全局兜底" }],
  }
}

/** trace 条目 matchedRule 的最小形状（审计 F1：执行期归因键来源） */interface FixtureEntryRule {
  scope: "phase" | "global" | "opening"
  priority: number
  reason?: string
  layer?: "general" | "single" | "intent"
  layerLabel?: string
  intentId?: string
}

function writeFixture(
  runDir: string,
  side: 0 | 1,
  points: Array<{
    seq: number
    state: unknown
    blunder?: boolean
    rule?: string | null
    entryRule?: FixtureEntryRule | null
    flagsSet?: string[]
    infoFlow?: unknown[]
    oppCardPlayedDefIds?: number[]
    method?: "action" | "rerollDice" | "chooseActive" | "switchHands"
  }>,
  routing?: "general-only" | `single:${string}`,
  oppCardPlayedExact?: true,
): void {
  const { traceName, evalName } = sideFileNames(side)
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  const entries = points.map((p) => ({
    seq: p.seq, stateLogIndex: null, round: 3, turn: 1, method: p.method ?? "action",
    phaseId: null, candidateCount: 5,
    matchedRule: p.entryRule ?? null, fallbackUsed: false,
    chosen: { actionCase: "declareEnd" }, notes: [],
    stateSignature: JSON.stringify(p.state),
    flagsSet: p.flagsSet,
    ...(p.infoFlow !== undefined ? { infoFlow: p.infoFlow } : {}),
    ...(p.oppCardPlayedDefIds !== undefined ? { oppCardPlayedDefIds: p.oppCardPlayedDefIds } : {}),
  }))
  const trace = {
    version: "PlanTraceV1", planId: "bbbbbbbbbbbb", parentPlanId: null, seed: 1,
    deckCodes: ["ABC", "ABC"], side, opponentPolicy: "baseline",
    ...(routing !== undefined ? { routing } : {}),
    ...(oppCardPlayedExact ? { oppCardPlayedExact } : {}),
    entries,
    summary: { result: "win", rounds: 5, decisionCounts: { total: points.length, ruleMatched: points.length, fallback: 0 }, coverage: 1, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {} },
  }
  writeFileSync(join(gameDir, traceName), JSON.stringify(trace))
  writeFileSync(join(gameDir, evalName), JSON.stringify({
    points: points.map((p) => ({ seq: p.seq, isBlunder: p.blunder ?? false, visitGap: p.blunder ? 4 : 0, oracleBest: "{\"actionCase\":\"switchActive\"}", matchedRule: p.rule ?? null })),
  }))
}

function makeRunDir(): string {
  return mkdtempSync(join(tmpdir(), "plan-replay-"))
}

/**
 * M10 fixture：lean 形态 trace（只有 sigHash 指针、无内嵌签名），且**不写**
 * game_state_log.json ⇒ 回填整体失败（missed = attempted）⇒ 全部 action 条目被剔出语料。
 */
function writeLeanFixture(runDir: string, side: 0 | 1, count: number): void {
  const { traceName } = sideFileNames(side)
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  const entries = Array.from({ length: count }, (_, i) => ({
    seq: i, stateLogIndex: null, round: 3, turn: 1, method: "action",
    phaseId: null, candidateCount: 5, matchedRule: null, fallbackUsed: true,
    chosen: null, notes: [], sigHash: `deadbeef0000000${i}`,
  }))
  writeFileSync(join(gameDir, traceName), JSON.stringify({
    version: "PlanTraceV1", planId: "bbbbbbbbbbbb", parentPlanId: null, seed: 1,
    deckCodes: ["ABC", "ABC"], side, opponentPolicy: "baseline",
    traceSignatures: "lean", sigHashAlgo: "sha256-16hex", entries,
    summary: { result: "win", rounds: 5, decisionCounts: { total: count, ruleMatched: 0, fallback: count }, coverage: 0, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {} },
  }))
}

describe("loadReplayCorpus", () => {
  it("只读本侧文件（授权边界）：side0 语料不含 side1 投毒数据", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [
        { seq: 0, state: state({}), blunder: true, rule: "global:20" },
        { seq: 1, state: state({ dice: [1, 1, 1, 1] }), blunder: false, rule: "global:5" },
      ])
      // side1 投毒：如果 side0 语料误读 side1 文件，点数会变多
      writeFixture(runDir, 1, [{ seq: 0, state: state({}), blunder: true, rule: "global:999" }])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.gameCount).toBe(1)
      expect(corpus.points).toHaveLength(2)
      expect(corpus.points.every((p) => p.traceRule !== "global:999")).toBe(true)
      // side1 语料独立可读（互不污染）
      const corpus1 = await loadReplayCorpus(runDir, 1)
      expect(corpus1.points).toHaveLength(1)
      expect(corpus1.points[0].traceRule).toBe("global:999")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── 任务 6：opp.cardPlayedThisGame 的 trace 精确增量（优先）与旧 trace infoFlow 回退 ──

describe("L1-10 × 任务 6：opp.cardPlayedThisGame 的 trace 精确增量优先级", () => {
  const TARGET = 312027
  /** 精确计数闸：≥2 / ≥1 / 兜底 */
  const gatePlan = (): GamePlanV1 => ({
    ...plan(),
    rules: [
      { priority: 5, when: [{ field: `opp.cardPlayedThisGame.${TARGET}`, op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "两张" },
      { priority: 10, when: [{ field: `opp.cardPlayedThisGame.${TARGET}`, op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "至少一张" },
      { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "兜底" },
    ],
  })

  it("新 trace：oppCardPlayedDefIds 优先；空数组不回退 infoFlow（被去重的同实体 remove 不复活）", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(runDir, 0, [
        { seq: 0, state: state({}), oppCardPlayedDefIds: [TARGET] },
        {
          seq: 1,
          state: state({}),
          infoFlow: [{ kind: "remove", who: 1, defId: TARGET, area: "support", reason: "target-of-support" }],
          oppCardPlayedDefIds: [],
        },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points[0].oppRevealedCardDefIds).toEqual([TARGET])
      expect(corpus.points[1].oppRevealedCardDefIds).toBeUndefined()
      const replay = replayPlan(gatePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:10", "global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("新 trace：oppCardPlayedExact: true 且条目省略空数组时，同样不回退 infoFlow", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(
        runDir,
        0,
        [
          { seq: 0, state: state({}), oppCardPlayedDefIds: [TARGET] },
          {
            seq: 1,
            state: state({}),
            infoFlow: [{ kind: "remove", who: 1, defId: TARGET, area: "support", reason: "target-of-support" }],
          },
        ],
        undefined,
        true,
      )
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points[0].oppRevealedCardDefIds).toEqual([TARGET])
      expect(corpus.points[1].oppRevealedCardDefIds).toBeUndefined()
      const replay = replayPlan(gatePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:10", "global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("旧 trace（无 oppCardPlayedDefIds）回退 infoFlow 派生：move equip / createSupport 也计入", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(runDir, 0, [
        {
          seq: 0,
          state: state({}),
          infoFlow: [
            { kind: "move", who: 1, defId: TARGET, area: "hand", reason: "equip", toArea: "character", toWho: 1 },
          ],
        },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points[0].oppRevealedCardDefIds).toEqual([TARGET])
      const replay = replayPlan(gatePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("旧 trace：非 action 条目（rerollDice）上 infoFlow 的可见揭示同样顺延并入下一条 action 点", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(runDir, 0, [
        {
          seq: 0,
          state: state({}),
          method: "rerollDice",
          infoFlow: [{ kind: "remove", who: 1, defId: TARGET, area: "hand", reason: "played" }],
        },
        { seq: 1, state: state({}) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(1)
      expect(corpus.points[0].oppRevealedCardDefIds).toEqual([TARGET])
      const replay = replayPlan(gatePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("非 action 条目（rerollDice 等）上的精确增量顺延并入下一条 action 点", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(runDir, 0, [
        { seq: 0, state: state({}), method: "rerollDice", oppCardPlayedDefIds: [TARGET] },
        { seq: 1, state: state({}), oppCardPlayedDefIds: [] },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(1)
      expect(corpus.points[0].oppRevealedCardDefIds).toEqual([TARGET])
      const replay = replayPlan(gatePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── 视角错配修复批（2026-09-21）：perRule 归因按 point.side ─────────────────
// 缺陷：alternateFirstPlayer 下同一 run 目录各局 `trace.side` 不同（回放文件按**角色**
// 命名 ⇒ 恒读 plan_trace.json），而签名是该局**执舵侧**视角；action 求值若按
// `corpus.side`（= 请求的角色侧）读，则交替局 self/opponent 全场反转。

/**
 * 交替局 fixture：文件恒为角色文件 `plan_trace.json`（= `sideFileNames(0)`），
 * 逐局写 `trace.side`（与真实 alternateFirstPlayer run 形态一致）。
 */
function writeAlternateGames(runDir: string, sides: Array<0 | 1>, stateOf: () => unknown): void {
  const { traceName, evalName } = sideFileNames(0)
  sides.forEach((traceSide, i) => {
    const gameDir = join(runDir, `game-000${i + 1}`)
    mkdirSync(gameDir, { recursive: true })
    const entries = [{
      seq: 0, stateLogIndex: null, round: 3, turn: 1, method: "action", phaseId: null,
      candidateCount: 5, matchedRule: null, fallbackUsed: false,
      chosen: { actionCase: "declareEnd" }, notes: [],
      stateSignature: JSON.stringify(stateOf()),
    }]
    writeFileSync(join(gameDir, traceName), JSON.stringify({
      version: "PlanTraceV1", planId: "bbbbbbbbbbbb", parentPlanId: null, seed: 1,
      deckCodes: ["ABC", "ABC"], side: traceSide, opponentPolicy: "baseline",
      entries,
      summary: { result: "win", rounds: 5, decisionCounts: { total: 1, ruleMatched: 1, fallback: 0 }, coverage: 1, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {} },
    }))
    writeFileSync(join(gameDir, evalName), JSON.stringify({ points: [] }))
  })
}

/**
 * 视角敏感 state：岩/万能骰全在 `player[1]`，`player[0]` 只有杂色骰。
 * ⇒ 同一份签名下，「以 player[0] 为 self」时 `dice.geo+omni >= 3` 为假，以 player[1] 为 self 时为真。
 */
function perspectiveState(): unknown {
  const mkChar = (defId: number, id: number) => ({
    id, definitionId: defId, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false,
  })
  const sideOf = (active: number, dice: number[]) => ({
    activeCharacterId: active, character: [mkChar(1605, active), mkChar(1309, active - 1), mkChar(1602, active - 2)],
    dice, handCard: [], summon: [], support: [], combatStatus: [], declaredEnd: false,
    initiativeSkill: [], legendUsed: false, pileCard: [],
  })
  return { roundNumber: 3, currentTurn: 1, player: [sideOf(-1, [1, 1, 2]), sideOf(-4, [6, 6, 8])] }
}

/** 视角敏感计划：priority 5 读岩/万能骰（`self` = `state.player[ctx.side]`），priority 30 恒真兜底 */
function perspectivePlan(): GamePlanV1 {
  return {
    ...plan(),
    rules: [
      { priority: 5, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "岩骰可用" },
      { priority: 30, then: { action_case: "declareEnd" }, reason: "兜底" },
    ],
  }
}

describe("视角修复批：perRule 归因按 point.side（alternateFirstPlayer）", () => {
  it("action 点按该局执舵侧求值：交替局不再 self/opponent 反转，总量与 fallback 率不变", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // game-0001 = seat0（执舵侧执 player[0]，无岩骰）⇒ 兜底；game-0002 = seat1（执 player[1]，有岩骰）⇒ global:5
      writeAlternateGames(runDir, [0, 1], perspectiveState)
      const corpus = await loadReplayCorpus(runDir, 0)
      // 语料侧：action 点与 opening 点同一来源（该局执舵侧）落 side
      expect(corpus.side).toBe(0)
      expect(corpus.points.map((p) => [p.game, p.side])).toEqual([["game-0001", 0], ["game-0002", 1]])
      const replay = replayPlan(perspectivePlan(), corpus, gameData)
      expect(replay.pointKeys).toEqual(["global:30", "global:5"])
      expect(replay.perRule["global:5"]).toEqual({ hits: 1, shadowed: 0 })
      expect(replay.perRule["global:30"]).toEqual({ hits: 1, shadowed: 1 })
      // 范围守门：视角只改归因、不改总量（无 fallback 点，首命中总数 = 点数）
      expect(replay.totalPoints).toBe(2)
      expect(replay.fallbackRate).toBe(0)
      expect(Object.values(replay.perRule).reduce((s, r) => s + r.hits, 0)).toBe(2)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("point.side 缺省 ⇒ 回落 corpus.side（旧读数逐字节不变）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeAlternateGames(runDir, [0, 1], perspectiveState)
      const loaded = await loadReplayCorpus(runDir, 0)
      // 手工构造的旧语料 / 旧产物：点对象无 side 键
      const legacy: ReplayCorpus = {
        ...loaded,
        points: loaded.points.map(({ side: _side, ...rest }) => rest),
      }
      expect(legacy.points.every((p) => !("side" in p))).toBe(true)
      const replay = replayPlan(perspectivePlan(), legacy, gameData)
      // 两局都按 corpus.side=0 读 player[0]（无岩骰）⇒ global:5 零命中、兜底吃满
      expect(replay.pointKeys).toEqual(["global:30", "global:30"])
      expect(replay.perRule["global:5"]).toBeUndefined()
      expect(replay.perRule["global:30"]).toEqual({ hits: 2, shadowed: 0 })
      // 总量与 fallback 率与修复后一致（视角只改归因）
      expect(replay.totalPoints).toBe(2)
      expect(replay.fallbackRate).toBe(0)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("意图状态机路径（GamePlanV2）同样按 point.side 归因", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeAlternateGames(runDir, [0, 1], perspectiveState)
      const corpus = await loadReplayCorpus(runDir, 0)
      const v2 = {
        ...(perspectivePlan() as Omit<GamePlanV1, "version">),
        version: "GamePlanV2",
        rules: [{ priority: 30, then: { action_case: "declareEnd" }, reason: "floor" }],
        intents: [{
          id: "a",
          entry_priority: 10,
          entry_when: [{ field: "round", op: "==", value: 3 }],
          rules: [{ priority: 1, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "a local" }],
        }],
      } as unknown as GamePlanV2
      const replay = replayPlan(v2, corpus, gameData)
      // seat0 局：局部规则 when 假 ⇒ 落 floor；seat1 局：局部规则 when 真 ⇒ 意图局部键
      expect(replay.pointKeys).toEqual(["global:30", "intent:a:global:1"])
      expect(replay.perRule["intent:a:global:1"]).toEqual({ hits: 1, shadowed: 0 })
      expect(replay.perRule["global:30"]).toEqual({ hits: 1, shadowed: 1 })
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe("replayPlan", () => {
  it("命中矩阵：首条命中 / fallback / 被遮蔽计数", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // seq0: geo+omni=3 → global:5；seq1: 无岩骰、对手 hp6 → global:30 调和兜底；seq2: 对手 hp2，无岩骰 → global:20 收头
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ dice: [6, 6, 8] }) },
        { seq: 1, state: state({ dice: [3, 3, 1], oppHp: 6 }) },
        { seq: 2, state: state({ dice: [3, 3, 1], oppHp: 2 }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const p = plan()
      const r = replayPlan(p, corpus, gameData)
      expect(r.totalPoints).toBe(3)
      expect(r.perRule["global:5"]).toEqual({ hits: 1, shadowed: 0 })
      expect(r.perRule["global:20"]).toEqual({ hits: 1, shadowed: 0 })
      // 调和兜底（恒真）：seq1 命中，seq0/seq2 被更早规则遮蔽
      expect(r.perRule["global:30"]).toEqual({ hits: 1, shadowed: 2 })
      expect(r.fallbackPoints).toHaveLength(0)
      expect(r.fallbackRate).toBe(0)
      expect(r.pointKeys).toEqual(["global:5", "global:30", "global:20"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("diff 与断言：revise 收紧后原 blunder 点不再命中", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // 两个 blunder 点都命中 global:5（岩骰够但 oracle 想切人）
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ dice: [6, 6, 8] }), blunder: true, rule: "global:5" },
        { seq: 1, state: state({ dice: [6, 6, 6, 8] }), blunder: true, rule: "global:5" },
        { seq: 2, state: state({ dice: [3, 3, 1] }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = plan()
      const baseReplay = replayPlan(base, corpus, gameData)
      expect(baseReplay.perRule["global:5"].hits).toBe(2)

      // patch：global:5 收紧为 geo+omni>=4 → seq0（geo2+omni1=3）不再命中，seq1（4）仍命中
      const merged = applyPlanPatch(base, {
        ops: [{ op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo+omni", op: ">=", value: 4 }], reason: "省骰" }],
      })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const nextReplay = replayPlan(merged.plan, corpus, gameData)
      const assertions = verifyPatchAssertions(merged.appliedOps, corpus, base, merged.plan, gameData)
      expect(assertions).toHaveLength(1)
      expect(assertions[0]).toMatchObject({ ruleRef: "global:5", targetPoints: 2, stillMatched: 1, status: "partial" })
      const text = formatPatchVerification({ opsCount: 1, assertions, base: baseReplay, next: nextReplay, lintFindings: lintPlan(merged.plan) })
      expect(text).toContain("fallback rate 0.0% → 0.0%")
      expect(text).toContain("global:5 2→1")
      expect(text).toContain("partially effective")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("remove 后 blunder 点转入 fallback 会在断言中标注", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ dice: [6, 6, 8] }), blunder: true, rule: "global:5" },
        { seq: 1, state: state({ dice: [3, 3, 1] }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = plan()
      // 先删调和兜底再删 global:5 → seq0 落 fallback
      const merged = applyPlanPatch(base, {
        ops: [
          { op: "remove", ruleRef: "global:5", reason: "全删" },
          { op: "remove", ruleRef: "global:30", reason: "全删" },
        ],
      })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const assertions = verifyPatchAssertions(merged.appliedOps, corpus, base, merged.plan, gameData)
      const a5 = assertions.find((a) => a.ruleRef === "global:5")!
      expect(a5.nowFallback).toBe(1)
      expect(a5.note).toContain("fallback")
      const nextReplay = replayPlan(merged.plan, corpus, gameData)
      // 两个点的对手 HP 均 >4，唯一剩余规则 global:20 不命中 → 全部落 fallback
      expect(nextReplay.fallbackRate).toBe(1)
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe("lintPlan", () => {
  it("条件包含（遮蔽）与完全重复", () => {
    const p = plan()
    p.rules = [
      { priority: 1, when: [{ field: "dice.geo", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "宽" },
      { priority: 2, when: [{ field: "dice.geo", op: ">=", value: 3 }, { field: "opponent.active.hp", op: "<=", value: 4 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "窄（被遮蔽）" },
      { priority: 3, when: [{ field: "dice.geo", op: ">=", value: 3 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "完全重复" },
    ]
    const findings = lintPlan(p)
    expect(findings.some((f) => f.path === "rules[1]" && f.message.includes("condition inclusion"))).toBe(true)
    expect(findings.some((f) => f.path === "rules[2]" && f.message.includes("identical"))).toBe(true)
  })

  it("同字段矛盾：== 互斥与空区间", () => {
    const p = plan()
    p.rules = [
      { priority: 1, when: [{ field: "self.active.element", op: "==", value: "geo" }, { field: "self.active.element", op: "==", value: "pyro" }], then: { action_case: "elementalTuning" }, reason: "互斥" },
      { priority: 2, when: [{ field: "self.active.hp", op: ">", value: 5 }, { field: "self.active.hp", op: "<", value: 5 }], then: { action_case: "elementalTuning" }, reason: "空区间" },
      { priority: 3, when: [{ field: "self.active.hp", op: ">=", value: 3 }, { field: "self.active.hp", op: "<=", value: 5 }], then: { action_case: "elementalTuning" }, reason: "合法区间不报" },
    ]
    const findings = lintPlan(p)
    expect(findings.some((f) => f.path === "rules[0].when" && f.message.includes("mutually exclusive"))).toBe(true)
    expect(findings.some((f) => f.path === "rules[1].when" && f.message.includes("empty range"))).toBe(true)
    expect(findings.some((f) => f.path === "rules[2].when")).toBe(false)
  })
})

describe("分层回放（G6，Phase 3a）", () => {
  /** general-only 层化链计划（unknown_deck；单条恒真规则） */
  function generalLayered(): GamePlanV1 {
    return {
      version: "GamePlanV1",
      planId: "ge0000000001",
      parentPlanId: null,
      createdAt: "2026-08-30T00:00:00Z",
      author: "test",
      context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 10, then: { action_case: "elementalTuning" }, reason: "general 调和兜底" }],
      fallback: { policy: "conservative" },
    }
  }

  /** single 层计划（known_deck；高 priority 恒真规则——层主序下先于 general） */
  function singleLayered(): GamePlanV1 {
    return {
      version: "GamePlanV1",
      planId: "si0000000001",
      parentPlanId: null,
      createdAt: "2026-08-30T00:00:00Z",
      author: "test",
      context: { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: DECK1 } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 500, then: { action_case: "elementalTuning" }, reason: "single 调和优先" }],
      fallback: { policy: "declare_end" },
    }
  }

  function portfolioTarget(): ResolvedPortfolio {
    const general = generalLayered()
    const single = singleLayered()
    return {
      manifest: {
        version: "PlanPortfolioV1",
        generalPlan: "general.json",
        singles: [{ opponentDeckCode: DECK1, label: "hongniu", planRef: "single.json" }],
      },
      general,
      generalId: general.planId,
      singles: [{ label: "hongniu", opponentDeckCode: DECK1, planRef: "single.json", plan: single, planId: single.planId }],
      portfolioId: "pf1234567890ab",
    }
  }

  it("组合链：single 层整体前置（priority 500 先于 general 10）；键带层前缀；general-only 层化链键带 general: 前缀", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({}) }], "single:hongniu")
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.routing).toBe("single:hongniu")
      const general = generalLayered()
      const single = singleLayered()
      // 组合链：single:500 恒真 → 首条命中（层主序，而非纯 priority）
      const combo = replayChainPlan({ general, single: { plan: single, label: "hongniu" } }, corpus, gameData)
      expect(combo.pointKeys).toEqual(["single:hongniu:global:500"])
      expect(combo.perRule["single:hongniu:global:500"]).toEqual({ hits: 1, shadowed: 0 })
      // general 规则被遮蔽
      expect(combo.perRule["general:global:10"]).toEqual({ hits: 0, shadowed: 1 })
      // general-only 层化链：键带 general: 前缀（任务 0 口径）
      const only = replayChainPlan({ general, layered: true }, corpus, gameData)
      expect(only.pointKeys).toEqual(["general:global:10"])
      expect(only.perRule["general:global:10"]).toEqual({ hits: 1, shadowed: 0 })
      // 旧单树（无层）键无前缀——零行为变化
      const legacy = replayPlan(general, corpus, gameData)
      expect(legacy.pointKeys).toEqual(["global:10"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("replayPortfolio：分层 × 分组矩阵（行=组 label，列=层化规则键）", async () => {
    const dirA = makeRunDir()
    const dirB = makeRunDir()
    try {
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      // 组 A 路由到 single（组合链），组 B general-only
      writeFixture(dirA, 0, [{ seq: 0, state: state({}) }], "single:hongniu")
      writeFixture(dirB, 0, [{ seq: 0, state: state({}) }], "general-only")
      const corpusA = await loadReplayCorpus(dirA, 0)
      const corpusB = await loadReplayCorpus(dirB, 0)
      const result = replayPortfolio(portfolioTarget(), [
        { label: "A", corpus: corpusA },
        { label: "B", corpus: corpusB },
      ], gameData)
      expect(result.groupOrder).toEqual(["A", "B"])
      expect(result.totalPoints).toBe(2)
      expect(result.perGroup.A.routing).toBe("single:hongniu")
      expect(result.perGroup.A.replay.pointKeys).toEqual(["single:hongniu:global:500"])
      expect(result.perGroup.B.routing).toBe("general-only")
      expect(result.perGroup.B.replay.pointKeys).toEqual(["general:global:10"])
    } finally {
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  })

  it("hasCardP 口径：组合链用 single 绑定 known_deck 解码（命中）；general-only 维持 general 声明（unknown_deck → undefined，不命中）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // 对手牌表中携带的第一张卡（真实分享码解码）；hasCardP 概率 > 0
      const deck = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
      const targetCard = deck.cards[0]
      const withHasCardP = (over: GamePlanV1): GamePlanV1 => ({
        ...over,
        rules: [
          { priority: 1, when: [{ field: `opp.hand.hasCardP.${targetCard}`, op: ">=", value: 0.001 }], then: { action_case: "elementalTuning" }, reason: "对手握着关键卡" },
          { priority: 10, then: { action_case: "elementalTuning" }, reason: "兜底" },
        ],
      })
      const general = withHasCardP(generalLayered())
      const single = withHasCardP(singleLayered())
      writeFixture(runDir, 0, [{ seq: 0, state: state({}) }], "single:hongniu")
      const corpus = await loadReplayCorpus(runDir, 0)
      // 组合链：hasCardP 用 single 的 known_deck 解码 → 概率 > 0 → 命中 single 层规则
      const combo = replayChainPlan({ general, single: { plan: single, label: "hongniu" } }, corpus, gameData)
      expect(combo.pointKeys[0]).toBe("single:hongniu:global:1")
      // general-only：general 声明 unknown_deck → undefined → hasCardP 条件不成立 → 落兜底规则
      const only = replayChainPlan({ general, layered: true }, corpus, gameData)
      expect(only.pointKeys[0]).toBe("general:global:10")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("verifyPortfolioPatchAssertions：跨组聚合目标点（general 规则在两组共用）", async () => {
    const dirA = makeRunDir()
    const dirB = makeRunDir()
    try {
      mkdirSync(dirA, { recursive: true })
      mkdirSync(dirB, { recursive: true })
      // 两组都有 blunder 点命中 general:global:5（岩骰够但 oracle 想切人）
      writeFixture(dirA, 0, [
        { seq: 0, state: state({ dice: [6, 6, 8] }), blunder: true, rule: "general:global:5" },
        { seq: 1, state: state({ dice: [6, 6, 6, 8] }), blunder: true, rule: "general:global:5" },
      ], "single:hongniu")
      writeFixture(dirB, 0, [
        { seq: 0, state: state({ dice: [6, 6, 8] }), blunder: true, rule: "general:global:5" },
      ], "general-only")
      const corpusA = await loadReplayCorpus(dirA, 0)
      const corpusB = await loadReplayCorpus(dirB, 0)
      const general = generalLayered()
      // single 层规则在语料点上不命中（round>=99 恒假）→ 两组 base keys 都命中 general:global:5
      const single: GamePlanV1 = {
        ...singleLayered(),
        rules: [{ priority: 500, when: [{ field: "round", op: ">=", value: 99 }], then: { action_case: "elementalTuning" }, reason: "single 永不命中" }],
      }
      // general:global:5 层内收紧为 geo+omni>=4 → seq0（geo2+omni1=3）不再命中
      general.rules = [
        { priority: 5, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "general 调" },
        { priority: 10, then: { action_case: "elementalTuning" }, reason: "兜底" },
      ]
      const base: ResolvedPortfolio = {
        ...portfolioTarget(),
        general,
        generalId: general.planId,
        singles: [{ label: "hongniu", opponentDeckCode: DECK1, planRef: "single.json", plan: single, planId: single.planId }],
      }
      const merged = applyPlanPatch(base, {
        ops: [{ op: "revise", ruleRef: "general:global:5", when: [{ field: "dice.geo+omni", op: ">=", value: 4 }], reason: "收紧" }],
      })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const assertions = verifyPortfolioPatchAssertions(merged.appliedOps, [
        { label: "A", corpus: corpusA },
        { label: "B", corpus: corpusB },
      ], base, merged.portfolio, gameData)
      expect(assertions).toHaveLength(1)
      // 3 个目标点（A 组 2 + B 组 1）：A 组 seq1（geo3+omni1=4）仍命中 → stillMatched 1
      expect(assertions[0]).toMatchObject({ ruleRef: "general:global:5", targetPoints: 3, stillMatched: 1, status: "partial" })
    } finally {
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    }
  })
})

// ── GamePlanV2 intent 层回放（与执行期同一状态机，§4.5 要点 3）─────────────

describe("replay × GamePlanV2：意图状态机与执行期同源", () => {
  const v2plan = (intents: PlanIntentV2[]): GamePlanV2 => ({
    ...(plan() as Omit<GamePlanV1, "version">),
    version: "GamePlanV2",
    rules: [{ priority: 30, then: { action_case: "declareEnd" }, reason: "floor" }],
    intents,
  })

  const mesh = (): PlanIntentV2[] => [
    {
      id: "a",
      entry_priority: 10,
      entry_when: [{ field: "round", op: "<=", value: 3 } satisfies WhenConditionV1],
      rules: [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "a local" }],
      next: [{ to: "b", priority: 1, condition: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1] }],
    },
    {
      id: "b",
      entry_priority: 5,
      entry_when: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1],
      rules: [{ priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "b local" }],
    },
  ]

  const corpus = (game: string, count: number): ReplayCorpus => ({
    side: 0,
    gameCount: 1,
    hasEval: false,
    points: Array.from({ length: count }, (_, i) => ({
      game, seq: i, round: 3, turn: 1, state: state({}) as never,
    })),
  })

  it("A/B/C 逐点推进：entry → edge → 停留；命中键 = intent:<id>:global:<p>", () => {
    const c = corpus("game-0001", 3)
    const keys = replayChainPointKeys({ general: v2plan(mesh()) }, c, gameData)
    expect(keys).toEqual(["intent:a:global:1", "intent:b:global:2", "intent:b:global:2"])
    const views = replayChainIntentViews({ general: v2plan(mesh()) }, c, gameData)
    expect(views).toEqual([
      [{ id: "a", transition: "entry", from: null, actions: 0 }],
      [{ id: "b", transition: "edge", from: "a", actions: 0 }],
      [{ id: "b", transition: null, from: null, actions: 1 }],
    ])
    // summary 的归因键也落在 intent 键面（perRule）：floor 规则 priority 30 被局部块
    // （1 / 2）前置遮蔽 3 次 ⇒ 证明回放侧同样是 local-first + 层主序
    const replay = replayChainPlan({ general: v2plan(mesh()) }, c, gameData)
    expect(Object.keys(replay.perRule).sort()).toEqual(["global:30", "intent:a:global:1", "intent:b:global:2"])
    expect(replay.perRule["intent:a:global:1"]).toEqual({ hits: 1, shadowed: 0 })
    expect(replay.perRule["intent:b:global:2"]).toEqual({ hits: 2, shadowed: 0 })
    expect(replay.perRule["global:30"]).toEqual({ hits: 0, shadowed: 3 })
  })

  it("换局重置（每局一份状态机）：第二局从 entry 重新开始", () => {
    const c: ReplayCorpus = {
      side: 0,
      gameCount: 2,
      hasEval: false,
      points: [
        ...corpus("game-0001", 2).points,
        ...corpus("game-0002", 1).points,
      ],
    }
    const views = replayChainIntentViews({ general: v2plan(mesh()) }, c, gameData)
    expect(views.map((v) => v[0].transition)).toEqual(["entry", "edge", "entry"])
  })

  it("Tier 0 在执行期与静态回放的首条归因键一致，并保留 survive_lethal 状态", async () => {
    const reflexPlan: GamePlanV2 = {
      ...v2plan([{
        id: "survive_lethal",
        entry_priority: 100,
        entry_when: [],
        rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "local" }],
      }]),
      reflexRules: [{ priority: 1, when: [], then: { action_case: "useSkill", kills: true }, reason: "Tier 0 kill" }],
    }
    const view = state({})
    const io = new PlanPlayerIO({
      side: 0,
      plan: reflexPlan,
      gameData,
      trace: { planId: reflexPlan.planId, parentPlanId: null, side: 0, opponentPolicy: "test" },
    })
    io.notify({ state: view } as never)
    const kill = {
      action: { $case: "useSkill", value: { skillDefinitionId: 16051, targetIds: [] } },
      preview: [{ mutation: { $case: "damage", value: { targetId: -4, value: 10, causeDefeated: true } } }],
      requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
    }
    const end = {
      action: { $case: "declareEnd", value: {} },
      preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
    }
    const response = await io.rpc(createRpcRequest("action", { action: [kill, end] as never }))
    expect(response.response?.$case === "action" && response.response.value.chosenActionIndex).toBe(0)
    expect(io.getTraceFile().entries[0].intent).toMatchObject({ id: "survive_lethal" })
    expect(Object.keys(io.getTraceFile().summary.perRuleHits)).toEqual(["reflex:1"])
    const c: ReplayCorpus = {
      side: 0,
      gameCount: 1,
      hasEval: false,
      points: [{ game: "game-0001", seq: 0, round: 3, turn: 1, state: view as never }],
    }
    expect(replayChainPointKeys({ general: reflexPlan }, c, gameData)).toEqual(["reflex:1"])
    expect(replayChainIntentViews({ general: reflexPlan }, c, gameData)[0][0].id).toBe("survive_lethal")
  })

  it("V1 树（无 intents）的键面不含 intent 前缀（旧行为逐字节不变）", () => {
    const c = corpus("game-0001", 2)
    const keys = replayChainPointKeys({ general: plan() }, c, gameData)
    expect(keys.every((k) => k === null || !k.startsWith("intent:"))).toBe(true)
    expect(replayChainIntentViews({ general: plan() }, c, gameData)).toEqual([[], []])
  })

  it("空 reflexRules 与省略字段的静态回放逐键相同", () => {
    const c = corpus("game-0001", 2)
    const omitted = v2plan(mesh())
    const empty = { ...omitted, reflexRules: [] }
    expect(replayChainPointKeys({ general: empty }, c, gameData)).toEqual(replayChainPointKeys({ general: omitted }, c, gameData))
  })
})

// ── 审计修复（2026-09-19 facility-ab 静态工具审计 F1/F2）────────────────
// F1：逐 op 断言的目标点集必须按**执行期归因**（trace 条目 matchedRule / eval
//     matchedRule）而非静态"首条 when 全真"——否则 thenMiss 点必然错位。
// F2：回放链必须按**逐决策点命中的 phase** 过滤，与执行期 activePhase 语义一致。

/** F1 最小复现计划：priority 5 = thenMiss 型死规则（静态回放首条命中），priority 20 = 执行期作答者 */
function f1Plan(): GamePlanV1 {
  return {
    ...plan(),
    rules: [
      { priority: 5, when: [], then: { action_case: "playCard", card_def_id: 312010 }, reason: "thenMiss 型：when 恒真但 then 打不出" },
      { priority: 20, when: [], then: { action_case: "elementalTuning" }, reason: "执行期真正作答" },
      { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "兜底" },
    ],
  }
}

describe("审计 F1：逐 op 断言按执行期归因取目标点集", () => {
  it("remove 真凶规则不得报 no-target（静态首条命中 ≠ 执行期归因）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // seq0 = blunder；执行期归因（trace 条目 matchedRule / eval matchedRule）都指向 global:20
      writeFixture(runDir, 0, [{
        seq: 0,
        state: state({ dice: [6, 6, 8] }),
        blunder: true,
        rule: "global:20",
        entryRule: { scope: "global", priority: 20, reason: "执行期真正作答" },
      }])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points[0].traceRule).toBe("global:20")
      const base = f1Plan()
      // 基线静态回放只看 when ⇒ 首条命中是 thenMiss 型的 global:5（旧实现据此取目标点）
      expect(replayPlan(base, corpus, gameData).pointKeys).toEqual(["global:5"])
      const merged = applyPlanPatch(base, { ops: [{ op: "remove", ruleRef: "global:20", reason: "删真凶" }] })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const assertions = verifyPatchAssertions(merged.appliedOps, corpus, base, merged.plan, gameData)
      expect(assertions).toHaveLength(1)
      // 旧实现：目标点集 = {i | baseKeys[i] === "global:20"} = ∅ ⇒ no-target（真凶不可见）
      expect(assertions[0]).toMatchObject({ ruleRef: "global:20", targetPoints: 1, attribution: "trace", status: "fixed" })
      expect(assertions[0].status).not.toBe("no-target")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("remove 运行时无效的规则不得报 fixed（应报 no-target）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{
        seq: 0,
        state: state({ dice: [6, 6, 8] }),
        blunder: true,
        rule: "global:20",
        entryRule: { scope: "global", priority: 20, reason: "执行期真正作答" },
      }])
      const corpus = await loadReplayCorpus(runDir, 0)
      const base = f1Plan()
      // global:5 是 when 恒真但 then 从不命中的规则：执行期它从未作答 ⇒ 删它零效果
      const merged = applyPlanPatch(base, { ops: [{ op: "remove", ruleRef: "global:5", reason: "删死规则" }] })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const assertions = verifyPatchAssertions(merged.appliedOps, corpus, base, merged.plan, gameData)
      const a = assertions[0]
      // 旧实现：目标点 = 静态首条命中点；删掉后该点改由 global:20 命中 ⇒ 假 "fixed"
      expect(a).toMatchObject({ ruleRef: "global:5", targetPoints: 0, status: "no-target", attribution: "trace" })
      expect(a.note).toContain("execution time")
      const text = formatPatchVerification({
        opsCount: 1,
        assertions,
        base: replayPlan(base, corpus, gameData),
        next: replayPlan(merged.plan, corpus, gameData),
      })
      expect(text).toContain("[attribution: trace]")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("执行期归因键不依赖 eval 文件（trace 条目 matchedRule 即可，engine-only 读取门控下同值）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{
        seq: 0,
        state: state({ dice: [6, 6, 8] }),
        blunder: true,
        rule: null,
        entryRule: { scope: "global", priority: 20, reason: "执行期真正作答" },
      }])
      const oracle = await loadReplayCorpus(runDir, 0)
      expect(oracle.points[0].traceRule).toBe("global:20")
      const engineOnly = await loadReplayCorpus(runDir, 0, { evidence: "engine-only" })
      expect(engineOnly.hasEval).toBe(false)
      // eval 读取被门控，但归因来自 trace 条目本身 ⇒ 仍是执行期归因
      expect(engineOnly.points[0].traceRule).toBe("global:20")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("无执行期归因时回落静态归因并在断言输出显式标注（宁漏不误判）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      // 条目无 matchedRule、eval 也无 blame 键 ⇒ traceRule = null ⇒ 静态回落
      writeFixture(runDir, 0, [{ seq: 0, state: state({ dice: [6, 6, 8] }), blunder: true, rule: null }])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points[0].traceRule).toBeNull()
      const base = f1Plan()
      const merged = applyPlanPatch(base, { ops: [{ op: "remove", ruleRef: "global:5", reason: "删静态首条命中规则" }] })
      expect(merged.ok).toBe(true)
      if (!merged.ok) return
      const assertions = verifyPatchAssertions(merged.appliedOps, corpus, base, merged.plan, gameData)
      const a = assertions[0]
      expect(a).toMatchObject({ ruleRef: "global:5", targetPoints: 1, attribution: "static" })
      expect(a.note).toContain("static first-match fallback")
      const next = replayPlan(merged.plan, corpus, gameData)
      const text = formatPatchVerification({ opsCount: 1, assertions, base: replayPlan(base, corpus, gameData), next })
      expect(text).toContain("[attribution: static]")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("旧产物无 attribution 键 ⇒ 文本按 static 读（向后兼容）", () => {
    const legacy = {
      opIndex: 0, op: "revise" as const, ruleRef: "global:5",
      targetPoints: 2, stillMatched: 2, nowFallback: 0,
      status: "ineffective" as const, note: "legacy artifact",
    }
    const text = formatPatchVerification({
      opsCount: 1,
      assertions: [legacy],
      base: { totalPoints: 1, perRule: {}, fallbackPoints: [], fallbackRate: 0, pointKeys: [] },
      next: { totalPoints: 1, perRule: {}, fallbackPoints: [], fallbackRate: 0, pointKeys: [] },
    })
    expect(text).toContain("[attribution: static]")
  })
})

describe("审计 F2：回放链按逐决策点命中 phase 过滤", () => {
  /** early_game 仅 round<=1 活跃；层内 priority 5（恒真）压过 global 10 */
  function phasePlan(): GamePlanV1 {
    return {
      ...plan(),
      phases: [{
        phaseId: "early_game",
        when: [{ field: "round", op: "<=", value: 1 }],
        rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "仅早期生效" }],
      }],
      rules: [{ priority: 10, when: [], then: { action_case: "elementalTuning" }, reason: "全局兜底" }],
    }
  }

  it("未命中 phase 的点只有 global 规则进链；命中 phase 的点才纳入该层规则", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ round: 3 }) },
        { seq: 1, state: state({ round: 1 }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const r = replayPlan(phasePlan(), corpus, gameData)
      // round=3：early_game 不活跃 ⇒ 该 phase 规则**不进链**（旧实现会报它幻影命中、global 被幻影遮蔽）
      // round=1：early_game 活跃 ⇒ 层内 priority 5 先于 global 10（global 记 1 次遮蔽）
      expect(r.pointKeys).toEqual(["global:10", "phase:early_game:5"])
      expect(r.perRule["global:10"]).toEqual({ hits: 1, shadowed: 1 })
      expect(r.perRule["phase:early_game:5"]).toEqual({ hits: 1, shadowed: 0 })
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("与执行期一致：同一 state 下 PlanPlayerIO 的首条命中 = 回放首条命中（early_game 不活跃）", async () => {
    const deck0 = DEFAULT_ASSETS_MANAGER.decode("ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA") as DeckConfig
    const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
    // 合成 state（round=3；不跑引擎，只走一次真实决策链）
    const synthetic = {
      roundNumber: 3,
      currentTurn: 0,
      player: [
        {
          activeCharacterId: 11,
          character: [
            { id: 11, definitionId: deck0.characters[0], defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
          ],
          dice: [8, 8, 3, 3, 3, 3, 3, 3],
          handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
        },
        {
          activeCharacterId: 21,
          character: [
            { id: 21, definitionId: deck1.characters[0], defeated: false, health: 8, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: [] },
          ],
          dice: [], handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
        },
      ],
    }
    const candidate = (c: "useSkill" | "elementalTuning") => ({
      action: c === "useSkill"
        ? { $case: "useSkill" as const, value: { skillDefinitionId: 11031, targetIds: [] as number[] } }
        : { $case: "elementalTuning" as const, value: { removedCardId: 101, targetDice: PbDiceType.OMNI } },
      preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
    })
    const io = new PlanPlayerIO({
      side: 0,
      plan: phasePlan(),
      gameData,
      trace: { planId: "testplan001", parentPlanId: null, side: 0, opponentPolicy: "baseline" },
    })
    io.notify({ state: synthetic } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: [candidate("useSkill"), candidate("elementalTuning")] }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    const entry = io.getTraceFile().entries.find((e) => e.method === "action")!
    // 执行期：early_game 未命中 ⇒ 链里只有 global:10（phase 规则绝不参与）
    expect(entry.matchedRule).toMatchObject({ scope: "global", priority: 10 })
    const corpus: ReplayCorpus = {
      side: 0,
      gameCount: 1,
      hasEval: false,
      points: [{ game: "game-0001", seq: 0, round: 3, turn: 1, state: synthetic as never }],
    }
    expect(replayChainPointKeys({ general: phasePlan() }, corpus, gameData)).toEqual(["global:10"])
  })

  it("portfolio 路径同修：general 层未命中 phase 时其 phase 规则不进分层链", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({ round: 3 }) }], "general-only")
      const corpus = await loadReplayCorpus(runDir, 0)
      const general = phasePlan()
      // single 层规则恒真（priority 500）；本组路由 general-only ⇒ 不进链
      const single: GamePlanV1 = {
        ...plan(),
        planId: "si0000000001",
        rules: [{ priority: 500, then: { action_case: "elementalTuning" }, reason: "single 调和优先" }],
      }
      const result = replayPortfolio(
        { general, singles: [{ label: "hongniu", plan: single }] },
        [{ label: "B", corpus }],
        gameData,
      )
      // 层化键：general 层只保留 global:10；single 层（priority 500 恒真）整体前置但本组未路由
      expect(result.perGroup.B.replay.pointKeys).toEqual(["general:global:10"])
      expect(result.perGroup.B.replay.perRule["general:global:10"]).toEqual({ hits: 1, shadowed: 0 })
      expect(result.perGroup.B.replay.perRule["general:phase:early_game:5"]).toBeUndefined()
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe("M1：replayWhenTrueRefs（when 曾为真的规则键集合）", () => {
  it("含被遮蔽的 when-真规则（hits=0 且 shadowed>0），与 perRule.shadowed 同一次求值", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({ round: 1 }) }])
      const corpus = await loadReplayCorpus(runDir, 0)
      // round=1 ⇒ early_game 活跃：phase:early_game:5（恒真）压过 global:10（恒真）⇒ 后者被遮蔽
      const refs = replayWhenTrueRefs({ general: phasePlanForM1() }, corpus, gameData)
      expect([...refs].sort()).toEqual(["global:10", "phase:early_game:5"])
      const replay = replayPlan(phasePlanForM1(), corpus, gameData)
      expect(replay.perRule["global:10"]).toEqual({ hits: 0, shadowed: 1 })
      expect(replay.perRule["phase:early_game:5"]).toEqual({ hits: 1, shadowed: 0 })
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("单树兼容入口 replayPlanWhenTrueRefs 与链式入口同值（无层前缀键）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({}) }])
      const corpus = await loadReplayCorpus(runDir, 0)
      const chain = replayWhenTrueRefs({ general: plan() }, corpus, gameData)
      const single = replayPlanWhenTrueRefs(plan(), corpus, gameData)
      expect([...single].sort()).toEqual([...chain].sort())
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

describe("H9：static lint 回注行（sequence 优先 / 上限 20 / 超出 kind 计数）", () => {
  const finding = (kind: string, i: number) => ({ kind, path: `rule-${i}`, message: `m${i}` })

  it("⑥ sequence 类排最前，其余保持原相对顺序", () => {
    const line = formatStaticLintLine([finding("chain", 1), finding("sequence", 2), finding("card-face", 3)])
    expect(line).toBe("static lint: rule-2 m2; rule-1 m1; rule-3 m3")
  })

  it("上限 20 条：超出部分给 `…(+N more: <kind 计数>)`，不再静默 slice(0, 6)", () => {
    const findings = [
      ...Array.from({ length: 22 }, (_, i) => finding("repetition", i)),
      finding("sequence", 100),
    ]
    const line = formatStaticLintLine(findings)
    // sequence 提到最前，占 1 个名额，其余 20 条为 repetition（23 - 20 = 3 条被省略）
    expect(line.startsWith("static lint: rule-100 m100; ")).toBe(true)
    expect(line).toContain(`…(+3 more: repetition 3)`)
    expect(line.split("; ").length).toBe(STATIC_LINT_LINE_CAP + 1) // 20 条 + 计数段
  })

  it("多类别超出时计数按条数降序、同数按名字典序", () => {
    const findings = [
      ...Array.from({ length: 20 }, (_, i) => finding("chain", i)),
      ...Array.from({ length: 3 }, (_, i) => finding("mesh", 200 + i)),
      ...Array.from({ length: 3 }, (_, i) => finding("card-face", 300 + i)),
      ...Array.from({ length: 1 }, (_, i) => finding("sequence", 400 + i)),
    ]
    // sequence 先占 1 席 ⇒ 显示 20 条（1 sequence + 19 chain），剩 1 chain + 3 mesh + 3 card-face
    const line = formatStaticLintLine(findings)
    expect(line).toContain("…(+7 more: card-face 3, mesh 3, chain 1)")
  })

  it("空输入 ⇒ 空串（formatPatchVerification 不落 lint 行）；缺 kind 的 finding 归入 unknown", () => {
    expect(formatStaticLintLine([])).toBe("")
    const many = Array.from({ length: 21 }, (_, i) => ({ path: `p${i}`, message: `m${i}` }))
    expect(formatStaticLintLine(many)).toContain("…(+1 more: unknown 1)")
  })

  it("formatPatchVerification 用同一渲染（旧调用方传 PlanLintFinding[] 不再被砍到 6 条）", () => {
    const base = { totalPoints: 1, perRule: {}, fallbackPoints: [], fallbackRate: 0, pointKeys: [] }
    const lint = Array.from({ length: 8 }, (_, i) => finding("chain", i))
    const text = formatPatchVerification({ opsCount: 1, assertions: [], base, next: base, lintFindings: lint })
    const lintLine = text.split("\n").find((l) => l.startsWith("static lint:"))!
    expect(lintLine).toContain("rule-7 m7")
    expect(lintLine).not.toContain("more:")
  })
})

describe("M10：回放语料缺口显性化（回填失败 / 无签名被剔除）", () => {
  it("lean trace + 无 state log ⇒ diagnostics 记账 + 报告与矩阵摘要都落缺口提示", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeLeanFixture(runDir, 0, 3)
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(0)
      // 波 2：diagnostics 增 opening 逐方法账（顶层 5 计数仍是 action-only 口径）
      expect(corpus.diagnostics).toEqual({
        backfillAttempted: 3, backfillRestored: 0, backfillMissed: 3, droppedNoSignature: 3, droppedUnparsable: 0,
        opening: {
          included: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          droppedNoSignature: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          droppedUnparsable: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          selectCardExcluded: 0,
        },
      })
      const replay = replayPlan(plan(), corpus, gameData)
      expect(replay.corpusDiagnostics).toEqual(corpus.diagnostics)
      const text = formatPatchVerification({ opsCount: 0, assertions: [], base: replay, next: replay })
      expect(text).toContain("corpus gap: 3 action point(s) dropped for a missing state signature")
      // 波 2：括号内的回填账是方法无关的（action + opening 一起），故文案显式标 all decision points
      expect(text).toContain("signature backfill: 3 miss(es) of 3 attempted, 0 restored — all decision points")
      expect(text).toContain("do not read a smaller corpus as an improvement")
      expect(formatMatrixSummary(replay, corpus)).toContain("corpus gap: 3 action point(s)")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("全签名齐全的语料：diagnostics 全 0、不落缺口行（旧产物形状不变）", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({}) }])
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.diagnostics).toEqual({
        backfillAttempted: 0, backfillRestored: 0, backfillMissed: 0, droppedNoSignature: 0, droppedUnparsable: 0,
        opening: {
          included: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          droppedNoSignature: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          droppedUnparsable: { chooseActive: 0, switchHands: 0, rerollDice: 0 },
          selectCardExcluded: 0,
        },
      })
      expect(formatCorpusGapNote(corpus.diagnostics)).toBe("")
      const replay = replayPlan(plan(), corpus, gameData)
      const text = formatPatchVerification({ opsCount: 0, assertions: [], base: replay, next: replay })
      const first = text.split("\n")[0]!
      expect(first).toContain("static replay verification (corpus 1 points)")
      expect(text.split("\n")[1]!).toContain("no rule hit-surface changed")
      expect(formatMatrixSummary(replay, corpus)).not.toContain("corpus gap")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("签名不可解析的条目单列 droppedUnparsable", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [{ seq: 0, state: state({}) }])
      // 手工把落盘签名改成非 JSON
      const tracePath = join(runDir, "game-0001", "plan_trace.json")
      const trace = JSON.parse(readFileSync(tracePath, "utf-8")) as { entries: Array<{ stateSignature?: string }> }
      trace.entries[0]!.stateSignature = "{not json"
      writeFileSync(tracePath, JSON.stringify(trace))
      const corpus = await loadReplayCorpus(runDir, 0)
      expect(corpus.points).toHaveLength(0)
      expect(corpus.diagnostics?.droppedUnparsable).toBe(1)
      expect(corpus.diagnostics?.droppedNoSignature).toBe(0)
      expect(formatCorpusGapNote(corpus.diagnostics)).toContain("1 with an unparsable signature")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── 方案 B P1：脚本**不评估** + 脚本键退出回放声明键集（§5.4 / 附录 B-3 / 验收⑤）──
//
// 静态回放只求值 when（then 的候选匹配需要引擎运行时动作列表）⇒ 脚本游标不可静态重推
// ⇒ 本模块的链构造**不传 scriptSteps**（脚本步不进回放链），且脚本步键必须从"声明键集"
// 里排除，否则每个脚本步都会读成 hits=0/thenMiss=0 的"死脚本"假信号（§5.4）。
describe("replay × 意图脚本：不评估 + 声明键集排除（验收⑤）", () => {
  const v2script = (steps: unknown[], localRules: unknown[] = []): GamePlanV2 => ({
    ...(plan() as Omit<GamePlanV1, "version">),
    version: "GamePlanV2",
    rules: [{ priority: 30, then: { action_case: "declareEnd" }, reason: "floor" }],
    intents: [{
      id: "line",
      entry_priority: 10,
      entry_when: [],
      rules: localRules as never,
      script: { steps: steps as never },
    }],
  })

  const step = (over: Record<string, unknown> = {}): Record<string, unknown> =>
    ({ then: { action_case: "useSkill" }, reason: "一步", ...over })

  const scriptPlan = (): GamePlanV2 => v2script(
    [step({ id: "s0" }), step({ id: "s1", then: { action_case: "declareEnd" } })],
    [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "局部接管" }],
  )

  const corpusOf = (count: number): ReplayCorpus => ({
    side: 0,
    gameCount: 1,
    hasEval: false,
    points: Array.from({ length: count }, (_, i) => ({
      game: "game-0001", seq: i, round: 3, turn: 1, state: state({}) as never,
    })),
  })

  it("脚本步**不进回放链**：命中矩阵只含局部/floor 规则键（与执行期的 local-first 口径一致）", () => {
    const c = corpusOf(2)
    const replay = replayChainPlan({ general: scriptPlan() }, c, gameData)
    // 局部规则（intent:line:global:1）命中、floor 被遮蔽；脚本步键**一个都没有**
    expect(Object.keys(replay.perRule).sort()).toEqual(["global:30", "intent:line:global:1"])
    expect(Object.keys(replay.perRule).some((k) => k.includes(":script:"))).toBe(false)
    expect(replay.pointKeys).toEqual(["intent:line:global:1", "intent:line:global:1"])
    // 意图状态机视图形状不变（脚本游标不落回放视图）
    expect(replayChainIntentViews({ general: scriptPlan() }, c, gameData)).toEqual([
      [{ id: "line", transition: "entry", from: null, actions: 0 }],
      [{ id: "line", transition: null, from: null, actions: 1 }],
    ])
  })

  it("scriptNotEvaluated 是**增量可选键**：含脚本树落 true，无脚本树键省略（旧产物逐字节不变）", () => {
    const c = corpusOf(1)
    expect(replayChainPlan({ general: scriptPlan() }, c, gameData).scriptNotEvaluated).toBe(true)
    const noScript = replayChainPlan({ general: plan() }, c, gameData)
    expect(noScript.scriptNotEvaluated).toBeUndefined()
    expect("scriptNotEvaluated" in noScript).toBe(false)
    // 无脚本树：perRule 与旧口径同值（V1 计划路径零 delta；base fixture 自带 global:5）
    expect(Object.keys(noScript.perRule).sort()).toEqual(["global:30", "global:5"])
  })

  it("formatMatrixSummary：落一行「不评估脚本」注记（与 selectCard 先例同格式；无脚本树不落）", () => {
    const c = corpusOf(1)
    const lines = formatMatrixSummary(replayChainPlan({ general: scriptPlan() }, c, gameData), c).split("\n")
    const note = lines.find((l) => l.startsWith("script: "))
    expect(note).toContain("does NOT evaluate scripts")
    expect(note).toContain("intent:<id>:script:<k>")
    expect(note).toContain("excluded from the declared rule-key set")
    // 无脚本树：文案逐字节等于改动前（该行不出现）
    const legacy = formatMatrixSummary(replayChainPlan({ general: plan() }, c, gameData), c).split("\n")
    expect(legacy.some((l) => l.startsWith("script: "))).toBe(false)
  })

  it("声明键集切分（附录 B-3）：假死行不会出现——脚本键只在「错用 collectRuleKeys」时才是假死行", () => {
    const replayKeys = [...collectReplayDeclaredRuleKeys(scriptPlan())]
    const withScriptKeys = [...collectRuleKeys(scriptPlan())]
    // 差集恰好 = 两个脚本步键
    expect(withScriptKeys.filter((k) => !replayKeys.includes(k)).sort())
      .toEqual(["intent:line:script:0", "intent:line:script:1"])
    const split = splitThenMiss(undefined, undefined)
    // ✅ 回放声明键集：零命中分桶里**没有**任何脚本键（无假死行）
    const clean = zeroHitBuckets(replayKeys, {}, split, { whenTrueRefs: new Set<string>() })
    const cleanAll = [...clean.neverMatched, ...clean.deadByConstraint.map((b) => b.ref), ...clean.benignZeroHit, ...clean.shadowedZeroHit]
    expect(cleanAll.some((k) => k.includes(":script:"))).toBe(false)
    // ❌ 若误用含脚本键的集合（改动前的口径）⇒ 两个脚本步立刻变成 neverMatched "死脚本"行
    const dirty = zeroHitBuckets(withScriptKeys, {}, split, { whenTrueRefs: new Set<string>() })
    expect(dirty.neverMatched.filter((k) => k.includes(":script:")))
      .toEqual(["intent:line:script:0", "intent:line:script:1"])
  })
})

// ── 路径 A：`opp.estimate.*` 恒假盲区**显式可见**（不得静默恒假）─────────────────
//
// 成因：`opp.estimate.*` 依赖对局内揭示跟踪状态（OpponentEstimateTracker 逐拍吃 mutation
// 流），而该状态**不在 state 签名里** ⇒ 静态回放恒 undefined ⇒ 引用它的 when 恒假。
// 契约：
// - `PlanReplayResult.corpusDiagnostics.oppEstimateGatedRules` 列出**被闸住的规则键**
//   （含 anyOf 内、`$` 动态引用、意图局部规则、opening 三节）；**无引用 ⇒ 键省略**
//   （旧产物逐字节兼容），且**不改动 corpus.diagnostics 对象本身**（浅拷贝）；
// - 回放报告在命中读数旁落一行英文说明（formatPatchVerification / formatMatrixSummary /
//   portfolio 路径共用同一 `formatOppEstimateGatedNote`）；
// - 逐 op 断言命中被闸规则时，note 显式标注"本条 status 不可度量"。
describe("路径 A：opp.estimate.* 静态回放盲区（诊断键 + 说明行）", () => {
  /** 语料 + 诊断（手工构造：免 fixture 落盘；诊断对象用于验证"不被就地污染"） */
  const diagnosedCorpus = (): ReplayCorpus => ({
    side: 0,
    gameCount: 1,
    hasEval: false,
    diagnostics: {
      backfillAttempted: 0, backfillRestored: 0, backfillMissed: 0, droppedNoSignature: 0, droppedUnparsable: 0,
    },
    points: [{ game: "game-0001", seq: 0, round: 1, turn: 1, state: state({ round: 1 }) as never }],
  })

  /**
   * estimate 规则集：global 原子 / global `$` 动态引用 / phase（**anyOf 内**）/
   * opening mulligan 各一条，另有两条**非** estimate 规则（不得误收）。
   */
  function estimatePlan(): GamePlanV1 {
    return {
      ...plan(),
      phases: [{
        phaseId: "early_game",
        when: [{ field: "round", op: "<=", value: 1 }],
        rules: [
          {
            priority: 7,
            when: [{
              anyOf: [
                { field: "opp.estimate.response.burst", op: ">=", value: 0.3 },
                { field: "self.dice.count", op: ">=", value: 99 },
              ],
            }],
            then: { action_case: "useSkill", skill_type: "elemental_skill" },
            reason: "anyOf 组内的 estimate 条件（组内含非 estimate 成员也要算）",
          },
          { priority: 9, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "非 estimate 的相位规则" },
        ],
      }],
      rules: [
        {
          priority: 3,
          when: [{ field: "opp.estimate.revealed", op: ">=", value: 1 }],
          then: { action_case: "useSkill", skill_type: "elemental_skill" },
          reason: "estimate 原子闸",
        },
        {
          priority: 4,
          // 动态引用：右侧 `$opp.estimate.holdP.332001` 同样是"when 里出现即算"的一次引用
          when: [{ field: "self.dice.count", op: ">=", value: "$opp.estimate.holdP.332001" }],
          then: { action_case: "playCard", card_def_id: 332001 },
          reason: "estimate 动态引用",
        },
        { priority: 5, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "非 estimate" },
      ],
      opening: {
        chooseActive: [],
        mulligan: [{ when: [{ field: "opp.estimate.remaining.food", op: ">=", value: 2 }], toss: { cardTag: "food" }, reason: "按 estimate 弃食物" }],
        reroll: [],
      },
    }
  }

  it("含 estimate 规则的计划 ⇒ 诊断键出现，列出正确规则键（链序：global/phase 混排 + opening）", () => {
    const corpus = diagnosedCorpus()
    const replay = replayPlan(estimatePlan(), corpus, gameData)
    // 链序 = combinedChain（层内按 priority）：global:3 → global:4 → phase:early_game:7 → opening:0
    // （非 estimate 的 global:5 / phase:early_game:9 / plan() 自带的 global:5·20·30 不收）
    expect(replay.corpusDiagnostics?.oppEstimateGatedRules)
      .toEqual(["global:3", "global:4", "phase:early_game:7", "opening:0"])
    // 语料对象本身**不被就地污染**（浅拷贝语义：同一 corpus 可被 base/next/多组共享）
    expect(corpus.diagnostics).not.toHaveProperty("oppEstimateGatedRules")
    // 既有诊断键原样保留（纯增量）
    expect(replay.corpusDiagnostics?.backfillMissed).toBe(0)
  })

  it("不含 estimate 规则的计划 ⇒ 键省略（`not.toHaveProperty`，且诊断对象与语料同一引用）", () => {
    const corpus = diagnosedCorpus()
    const replay = replayPlan(plan(), corpus, gameData)
    expect(replay.corpusDiagnostics).not.toHaveProperty("oppEstimateGatedRules")
    expect(replay.corpusDiagnostics).toBe(corpus.diagnostics)
    // M10 既有断言口径不受影响
    expect(replay.corpusDiagnostics).toEqual(corpus.diagnostics)
    // 收集器 / 并集 helper 的空输入语义（旧产物形状：不落键）
    expect(oppEstimateGatedRuleKeysOf({ general: plan() })).toEqual([])
    expect(unionOppEstimateGatedRules(undefined, undefined)).toBeUndefined()
    expect(unionOppEstimateGatedRules(replay, replay)).toBeUndefined()
  })

  it("层化（portfolio）键带层前缀；意图局部规则走 canonical intent 键", () => {
    const corpus = diagnosedCorpus()
    const layered = replayChainPlan(
      { general: estimatePlan(), single: { plan: estimatePlan(), label: "hongniu" }, layered: true },
      corpus,
      gameData,
    )
    // general 层 + single 层各一份（层主序 = chainSpecsOf：single → general）
    expect(layered.corpusDiagnostics?.oppEstimateGatedRules).toEqual([
      "single:hongniu:global:3", "single:hongniu:global:4", "single:hongniu:phase:early_game:7", "single:hongniu:opening:0",
      "general:global:3", "general:global:4", "general:phase:early_game:7", "general:opening:0",
    ])
    const v2: GamePlanV2 = {
      ...(estimatePlan() as Omit<GamePlanV1, "version">),
      version: "GamePlanV2",
      intents: [{
        id: "line",
        entry_priority: 10,
        entry_when: [],
        rules: [{ priority: 1, when: [{ field: "opp.estimate.unseen", op: ">=", value: 4 }], then: { action_case: "declareEnd" }, reason: "意图内 estimate 闸" }],
      }],
    }
    const withIntent = replayChainPlan({ general: v2 }, corpus, gameData)
    // 意图局部规则键 = `intent:<id>:global:<p>`（**不带**层前缀，与执行期 trace 同域）
    expect(withIntent.corpusDiagnostics?.oppEstimateGatedRules).toEqual([
      "global:3", "global:4", "phase:early_game:7", "intent:line:global:1", "opening:0",
    ])
  })

  it("报告落一行英文说明：不许只在某个通道可见（矩阵摘要 + patch 核验两条路径同源）", () => {
    const corpus = diagnosedCorpus()
    const replay = replayPlan(estimatePlan(), corpus, gameData)
    const note = formatOppEstimateGatedNote(replay.corpusDiagnostics?.oppEstimateGatedRules)
    expect(note).toContain("opp.estimate.* gate: rule(s) global:3, global:4, phase:early_game:7, opening:0")
    expect(note).toContain("NOT part of the archived state signature")
    expect(note).toContain("do not delete or tighten")
    expect(note.split("\n")).toHaveLength(1)
    expect(formatOppEstimateGatedNote(undefined)).toBe("")
    expect(formatOppEstimateGatedNote([])).toBe("")

    const matrix = formatMatrixSummary(replay, corpus).split("\n")
    // 说明行紧贴命中读数（rule hits 行之后）
    const hitsIdx = matrix.findIndex((l) => l.startsWith("rule hits (first match / shadowed): "))
    expect(hitsIdx).toBeGreaterThanOrEqual(0)
    expect(matrix[hitsIdx + 1]).toBe(note)
    expect(matrix[hitsIdx + 1].startsWith("opp.estimate.* gate: ")).toBe(true)
    // 无 estimate 的树：说明行不出现（旧产物文案逐字节不变）
    const legacy = formatMatrixSummary(replayPlan(plan(), corpus, gameData), corpus)
    expect(legacy).not.toContain("opp.estimate.* gate:")

    const verification = formatPatchVerification({
      opsCount: 0, assertions: [], base: replay, next: replay,
    })
    expect(verification).toContain("opp.estimate.* gate: rule(s) global:3")
    expect(verification).toContain("NOT measurable")
  })

  it("逐 op 断言：目标规则被 estimate 闸住 ⇒ note 显式标注 status 不可度量（且只对该规则生效）", () => {
    const corpus = diagnosedCorpus()
    const base = estimatePlan()
    const assertions = verifyPatchAssertions(
      [{ op: "remove", ruleRef: "global:3" }, { op: "revise", ruleRef: "global:5" }],
      corpus,
      base,
      base,
      gameData,
    )
    const gatedAssertion = assertions.find((a) => a.ruleRef === "global:3")
    expect(gatedAssertion?.note).toContain("gated on opp.estimate.*")
    expect(gatedAssertion?.note).toContain("do not delete or tighten")
    // 非 estimate 规则（ruleRef 不在被闸集里）：不追加该说明
    const plainAssertion = assertions.find((a) => a.ruleRef === "global:5")
    expect(plainAssertion?.note ?? "").not.toContain("gated on opp.estimate.*")
  })

  it("whenFieldPathsOf：anyOf 成员与 `$` 动态引用都算引用；非法形态不抛错", () => {
    expect(whenFieldPathsOf([{ field: "opp.estimate.unseen", op: ">=", value: 1 }])).toEqual(["opp.estimate.unseen"])
    expect(whenFieldPathsOf([{ anyOf: [{ field: "self.dice.count", op: ">=", value: 1 }, { field: "opp.estimate.remaining.event", op: "==", value: 0 }] }]))
      .toEqual(["self.dice.count", "opp.estimate.remaining.event"])
    expect(whenFieldPathsOf([{ field: "self.dice.count", op: ">=", value: "$opp.estimate.holdP.332001" }]))
      .toEqual(["self.dice.count", "opp.estimate.holdP.332001"])
    expect(whenFieldPathsOf(undefined)).toEqual([])
    expect(whenFieldPathsOf([null, 1, "x", { value: 3 }] as never)).toEqual([])
  })
})

/**
 * 决策点身份键（t2）：D 层 finding ↔ 回放决策点的对齐是**字符串等式**，
 * 键面 = `<run>/<game>/side<side>/<seq>`，与 `instanceId` 前缀同构。
 */
describe("decisionPointKeyOf：D 层实例身份 ↔ 回放决策点", () => {
  it("键与 instanceId 同源（run = run 目录名，side = 实际执舵侧；instanceId 多一段读数名）", () => {
    expect(decisionPointKeyOf("ds-d4", "game-0017", 0, 40)).toBe("ds-d4/game-0017/side0/40")
    // D 层实例 id = `<run>/<game>/side<side>/<readout>/<seq…>`
    const instanceId = "ds-d4/game-0017/side0/generatedButUnusedDice/40"
    expect(instanceId.startsWith("ds-d4/game-0017/side0/")).toBe(true)
    expect(instanceId.endsWith("/40")).toBe(true)
    expect(instanceId.split("/").slice(0, 3).join("/")).toBe(decisionPointKeyOf("ds-d4", "game-0017", 0, 40).split("/").slice(0, 3).join("/"))
  })

  it("side 进键：交替局里同 (run, game, seq) 的两侧是不同的决策点", () => {
    expect(decisionPointKeyOf("r", "game-0001", 0, 7)).not.toBe(decisionPointKeyOf("r", "game-0001", 1, 7))
  })
})

describe("insertBefore 与 diagnoseZeroHitConjuncts", () => {
  it("replayChainPlan 与运行时一致遵守 insertBefore 锚点，diagnoseZeroHitConjuncts 报出逐合取通透与 hasCardP 代理", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ hp: 10 }) },
        { seq: 1, state: state({ hp: 5 }) },
      ], "single:hongniu")
      const corpus = await loadReplayCorpus(runDir, 0)
      const baseFields = {
        version: "GamePlanV1" as const,
        parentPlanId: null,
        createdAt: "2026-08-30T00:00:00Z",
        author: "test",
        predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
        opening: { chooseActive: [], mulligan: [], reroll: [] },
        phases: [],
        fallback: { policy: "conservative" as const },
      }
      const general: GamePlanV1 = {
        ...baseFields,
        planId: "ge0000000001",
        context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
        rules: [
          { priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 5 }], then: { action_case: "declareEnd" }, reason: "g1" },
          { priority: 20, when: [], then: { action_case: "declareEnd" }, reason: "g20" },
        ],
      }
      const targetCard = (DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig).cards[0]
      const single: GamePlanV1 = {
        ...baseFields,
        planId: "si0000000001",
        context: { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: DECK1 } },
        rules: [
          {
            priority: 1,
            insertBefore: "global:20",
            when: [],
            then: { action_case: "elementalTuning" },
            reason: "splice before g20",
          },
          {
            priority: 2,
            when: [
              { field: "self.active.hp", op: "<=", value: 10 },
              { field: `opp.estimate.holdP.${targetCard}`, op: ">=", value: 0.001 },
              { field: "self.active.hp", op: ">=", value: 20 },
            ],
            then: { action_case: "declareEnd" },
            reason: "unreachable rule",
          },
        ],
      }
      const res = replayChainPlan({ general, single: { plan: single, label: "hongniu" } }, corpus, gameData)
      // seq 0 (hp=10): single:1 matches before general:20; seq 1 (hp=5): general:1 matches before single:1
      expect(res.pointKeys).toEqual(["single:hongniu:global:1", "general:global:1"])

      const diags = diagnoseZeroHitConjuncts(
        { general, single: { plan: single, label: "hongniu" } },
        new Set(["single:hongniu:global:2"]),
        corpus,
        gameData,
      )
      expect(diags).toHaveLength(1)
      expect(diags[0].totalPoints).toBe(2)
      expect(diags[0].conjuncts[0]).toMatchObject({ individualTrue: 2, cumulativeTrue: 2 })
      expect(diags[0].conjuncts[1]).toMatchObject({ individualTrue: 0, cumulativeTrue: 0, estimateProxyTrue: 2 })
      expect(diags[0].conjuncts[2]).toMatchObject({ individualTrue: 0, cumulativeTrue: 0 })
      expect(diags[0].maxSatisfied).toBe(2)
      const lines = formatZeroHitDiagnostics(diags)
      expect(lines[0]).toContain("single:hongniu:global:2")
      expect(lines[0]).toContain("hasCardP~2")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("diagnoseZeroHitConjuncts 支持 V2 intent 局部规则并报告 intentActivePoints", async () => {
    const runDir = makeRunDir()
    try {
      mkdirSync(runDir, { recursive: true })
      writeFixture(runDir, 0, [
        { seq: 0, state: state({ hp: 10 }) },
        { seq: 1, state: state({ hp: 5 }) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      const v2Plan = {
        version: "GamePlanV2" as const,
        planId: "v2diag000001",
        parentPlanId: null,
        createdAt: "2026-08-30T00:00:00Z",
        author: "test",
        context: { deckCode: "ABC", opponent: { kind: "unknown_deck" as const } },
        predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
        opening: { chooseActive: [], mulligan: [], reroll: [] },
        phases: [],
        rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" as const }, reason: "g10" }],
        fallback: { policy: "conservative" as const },
        intents: [{
          id: "setup_oz",
          entry_priority: 1,
          entry_when: [{ field: "self.active.hp", op: ">=", value: 8 }],
          interrupt_when: [{ field: "self.active.hp", op: "<=", value: 5 }],
          rules: [{
            priority: 1,
            when: [
              { field: "self.active.hp", op: ">=", value: 8 },
              { field: "self.active.hp", op: "<=", value: 2 },
            ],
            then: { action_case: "declareEnd" as const },
            reason: "unreachable intent local",
          }],
          edges: [],
        }],
      } as unknown as GamePlanV1
      const diags = diagnoseZeroHitConjuncts(
        { general: v2Plan },
        new Set(["intent:setup_oz:global:1"]),
        corpus,
        gameData,
      )
      expect(diags).toHaveLength(1)
      expect(diags[0].intentActivePoints).toBe(1)
      expect(diags[0].totalPoints).toBe(2)
      const lines = formatZeroHitDiagnostics(diags)
      expect(lines[0]).toContain("intent:setup_oz:global:1")
      expect(lines[0]).toContain("intentActive=1/2")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })
})

// ── WP1：V3 显式 opt-in 的回放接线（分层意图键 + 跨层防截胡）─────────────────
describe("WP1 evolutionV3：回放侧接线（ReplayChainInput / PortfolioReplayGroupInput）", () => {
  const intentPlan = (planId: string, withIntentRule: boolean) => ({
    version: "GamePlanV2",
    planId,
    parentPlanId: null,
    createdAt: "2026-12-04T00:00:00.000Z",
    author: "manual",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 50, then: { action_case: "declareEnd" }, reason: "floor" }],
    ...(withIntentRule
      ? {
        intents: [{
          id: "setup",
          entry_priority: 1,
          entry_when: [],
          rules: [{ priority: 3, when: [{ field: "opp.estimate.holdP.322012", op: ">=", value: 0.5 }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "estimate-gated intent rule" }],
          next: [],
        }],
      }
      : {}),
    fallback: { policy: "conservative" },
  })

  it("oppEstimateGatedRuleKeysOf：缺省给 canonical 无前缀意图键；V3 给分层键", () => {
    const general = intentPlan("ge0000000001", true) as never
    const legacy = oppEstimateGatedRuleKeysOf({ general, layered: true })
    expect(legacy).toEqual(["intent:setup:global:3"])
    const v3 = oppEstimateGatedRuleKeysOf({ general, layered: true, evolutionV3: true })
    expect(v3).toEqual(["general:intent:setup:global:3"])
    // single 层 ⇒ single:<label>:intent:...
    const single = intentPlan("si0000000001", true) as never
    const v3Single = oppEstimateGatedRuleKeysOf({ general: intentPlan("ge0000000001", false) as never, single: { plan: single, label: "hongniu" }, layered: true, evolutionV3: true })
    expect(v3Single).toEqual(["single:hongniu:intent:setup:global:3"])
  })

  it("ruleKeyOf：layerOverride 拼出分层意图键；缺省拼旧键（与执行期同源）", () => {
    const intentRule = { scope: "global" as const, priority: 3, then: { action_case: "declareEnd" as const }, reason: "r", layer: "intent" as const, intentId: "setup" }
    expect(ruleKeyOf(intentRule)).toBe("intent:setup:global:3")
    expect(ruleKeyOf(intentRule, { layer: "general" })).toBe("general:intent:setup:global:3")
    expect(ruleKeyOf(intentRule, { layer: "single", layerLabel: "hongniu" })).toBe("single:hongniu:intent:setup:global:3")
  })

  it("portfolioChainInputOf：group 的 evolutionV3 透传进链输入（缺省不带该键）", () => {
    const target = {
      general: intentPlan("ge0000000001", true),
      singles: [{ label: "hongniu", plan: intentPlan("si0000000001", true) }],
    } as never
    const corpus = { routing: undefined } as unknown as ReplayCorpus
    const off = portfolioChainInputOf(target, { label: "g1", corpus, singleLabel: "hongniu" })
    expect(off.evolutionV3).toBeUndefined()
    expect(off.single?.label).toBe("hongniu")
    const on = portfolioChainInputOf(target, { label: "g1", corpus, singleLabel: "hongniu", evolutionV3: true })
    expect(on.evolutionV3).toBe(true)
    // general-only 路由同样透传
    const generalOnly = portfolioChainInputOf(target, { label: "g2", corpus, evolutionV3: true })
    expect(generalOnly).toMatchObject({ layered: true, evolutionV3: true })
    expect(generalOnly.single).toBeUndefined()
  })

  it("mode='independent'：replayChainPlan 只执行独立 Single，不回落到 General", () => {
    const general = {
      ...intentPlan("ge0000000001", false),
      rules: [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "general" }],
    } as never
    const indep = {
      ...intentPlan("si0000000001", false),
      rules: [{ priority: 50, when: [], then: { action_case: "declareEnd" }, reason: "indep" }],
    } as never
    const corpus: ReplayCorpus = {
      side: 0,
      gameCount: 1,
      points: [{
        game: "game-0001",
        seq: 1,
        round: 1,
        turn: 1,
        state: state({}) as never,
      }],
      hasEval: false,
    }
    const res = replayChainPlan({ general, single: { label: "indep", plan: indep, mode: "independent" }, layered: true, evolutionV3: true }, corpus, gameData)
    expect(res.perRule["single:indep:global:50"]?.hits).toBe(1)
    expect(res.perRule["general:global:1"]).toBeUndefined()
    const chainInput = portfolioChainInputOf({
      general,
      singles: [{ label: "indep", plan: indep, mode: "independent" }],
    } as never, { label: "g1", corpus, singleLabel: "indep", evolutionV3: true })
    expect(chainInput.single?.mode).toBe("independent")
  })

  it("uses trace writes after the decision, including explicit empty writes and round resets", async () => {
    const runDir = makeRunDir()
    try {
      writeFixture(runDir, 0, [
        { seq: 1, state: state({}), flagsSet: [] },
        { seq: 2, state: state({}), flagsSet: ["game:axis_b", "turn:ramp"] },
        { seq: 3, state: state({}), flagsSet: [] },
        { seq: 4, state: state({}) },
      ])
      const corpus = await loadReplayCorpus(runDir, 0)
      corpus.points[3] = { ...corpus.points[3], round: 4 }
      const plan = {
        ...intentPlan("fl0000000002", false),
        rules: ["plan.flag.spurious", "plan.turnFlag.ramp", "plan.flag.axis_b", null].map((field, i) => ({
          priority: i + 1, when: field ? [{ field, op: "==", value: true }] : [],
          then: { action_case: "declareEnd" }, reason: "flag probe", sets: ["spurious"],
        })),
      } as never
      expect(replayChainPointKeys({ general: plan }, corpus, gameData))
        .toEqual(["global:4", "global:4", "global:2", "global:3"])
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("tracks stateful plan.flag.* (sets) across rounds and plan.turnFlag.* (setsTurn) within a round", () => {
    const plan = {
      ...intentPlan("fl0000000001", false),
      rules: [
        {
          priority: 10,
          when: [{ field: "plan.flag.setup_done", op: "==", value: true }],
          then: { action_case: "declareEnd" },
          reason: "uses persistent game flag",
        },
        {
          priority: 20,
          when: [{ field: "plan.turnFlag.used_ramp", op: "==", value: true }],
          then: { action_case: "declareEnd" },
          reason: "uses round-scoped turn flag",
        },
        {
          priority: 50,
          when: [],
          then: { action_case: "elementalTuning" },
          sets: ["setup_done"],
          setsTurn: ["used_ramp"],
          reason: "sets both flags",
        },
      ],
    } as never
    const corpus: ReplayCorpus = {
      side: 0,
      gameCount: 2,
      points: [
        { game: "g1", seq: 1, round: 1, turn: 1, state: state({}) as never },
        { game: "g1", seq: 2, round: 1, turn: 2, state: state({}) as never },
        { game: "g1", seq: 3, round: 2, turn: 1, state: state({}) as never },
        { game: "g2", seq: 1, round: 1, turn: 1, state: state({}) as never },
      ],
      hasEval: false,
    }
    const keys = replayChainPointKeys({ general: plan, layered: false }, corpus, gameData)
    // g1 r1t1: sets both -> global:50
    // g1 r1t2: setup_done is true -> global:10 (higher precedence than global:20/50)
    // g1 r2t1: setup_done persists across round -> global:10
    // g2 r1t1: new game resets flags -> global:50
    expect(keys).toEqual(["global:50", "global:10", "global:10", "global:50"])

    const turnOnlyPlan = {
      ...intentPlan("tf0000000001", false),
      rules: [
        {
          priority: 20,
          when: [{ field: "plan.turnFlag.used_ramp", op: "==", value: true }],
          then: { action_case: "declareEnd" },
          reason: "fires only in same round",
        },
        {
          priority: 50,
          when: [],
          then: { action_case: "elementalTuning" },
          setsTurn: ["used_ramp"],
          reason: "sets turn flag only",
        },
      ],
    } as never
    const turnKeys = replayChainPointKeys({ general: turnOnlyPlan, layered: false }, corpus, gameData)
    // g1 r1t1: sets used_ramp -> global:50
    // g1 r1t2: used_ramp true in same round -> global:20
    // g1 r2t1: round advanced, used_ramp cleared -> global:50
    // g2 r1t1: new game -> global:50
    expect(turnKeys).toEqual(["global:50", "global:20", "global:50", "global:50"])
  })
})

// ── 方向五：静态回放缺候选时 cand.exists.* 保持 undefined（not-evaluable）──
import { candExistsFieldRuleKeysOfPlan } from "./plan-replay.js"

describe("cand.exists.* 静态回放：缺候选不可评估，不计入负样本", () => {
  const candPlan = (): GamePlanV1 => ({
    ...plan(),
    rules: [
      { priority: 5, when: [{ field: "cand.exists.skill.11031.killsActive", op: "==", value: true }], then: { action_case: "useSkill", skill_def_id: 11031 }, reason: "斩杀" },
      { priority: 10, when: [{ field: "cand.exists.anyKills", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "无斩杀则结束" },
      { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "兜底" },
    ],
  })

  it("静态回放无 publicCandidates：引用 cand.exists.* 的规则恒不匹配，落 fallback 而非假阴性命中", () => {
    const p = candPlan()
    const corpus: ReplayCorpus = {
      side: 0, gameCount: 1,
      points: [{ game: "g1", seq: 1, round: 3, turn: 1, state: state({}) as never }],
      hasEval: false,
    }
    const r = replayPlan(p, corpus, gameData)
    // priority 5 / 10 都因候选缺失（undefined）不成立；只有兜底规则命中
    expect(r.pointKeys).toEqual(["global:30"])
    expect(r.perRule["global:5"]).toBeUndefined()
    expect(r.perRule["global:10"]).toBeUndefined()
  })

  it("candExistsFieldsNotEvaluable 列出受影响规则键（带层前缀由外补；此处单树）", () => {
    const p = candPlan()
    const corpus: ReplayCorpus = {
      side: 0, gameCount: 1,
      points: [{ game: "g1", seq: 1, round: 3, turn: 1, state: state({}) as never }],
      hasEval: false,
    }
    const r = replayPlan(p, corpus, gameData)
    expect(r.candExistsFieldsNotEvaluable).toEqual(["global:5", "global:10"])
    expect(candExistsFieldRuleKeysOfPlan(p)).toEqual(["global:5", "global:10"])
  })

  it("无 cand.exists.* 引用 ⇒ 不落 candExistsFieldsNotEvaluable 键（旧产物形状不变）", () => {
    const corpus: ReplayCorpus = {
      side: 0, gameCount: 1,
      points: [{ game: "g1", seq: 1, round: 3, turn: 1, state: state({}) as never }],
      hasEval: false,
    }
    const r = replayPlan(plan(), corpus, gameData)
    expect(r.candExistsFieldsNotEvaluable).toBeUndefined()
    expect(candExistsFieldRuleKeysOfPlan(plan())).toEqual([])
  })
})
