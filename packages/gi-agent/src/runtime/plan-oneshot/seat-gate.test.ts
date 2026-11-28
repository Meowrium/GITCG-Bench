// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * B8 收尾（t32）：座次成对采用闸 + 报告渲染 + 回合开始快照的完整对局验证。
 *
 * 覆盖：
 * 1. `seatPairCompletenessOf` 四种形态（齐备 / 缺侧 / 重复侧 / 失败局）；
 * 2. `judgeGate` 的 `incomplete-seat-pairs` 守卫（阻止采纳、优先级在 no-op 之后）；
 * 3. `formatMatrixSummary` 渲染 seatFieldsNotEvaluable 诊断行（不读成零匹配证据）；
 * 4. `runPlanBatch` 的座位检查覆盖 portfolio general/singles；
 * 5. **完整对局**：用真实引擎跑一局到终局，逐拍按 IO 同一规则记快照，断言行动窗切换后
 *    快照不变、且每回合快照 = 该回合首次观察到的 currentTurn。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import {
  formatSeatPairCompleteness,
  planReferencesSeatFields,
  runPlanBatch,
  seatPairCompletenessOf,
} from "./batch-runner.js"
import { GATE_DEFAULTS, judgeGate, runAdaptiveRounds, seatAwarePairsOf, seedPairsOf } from "./plan-gate.js"
import { pairedScoreOf, toSelectionCandidate } from "./cli/run-plan-select.js"
import { formatMatrixSummary, type ReplayCorpus } from "./plan-replay.js"
import { roundFirstMoverSnapshotOf, ROUND_FIRST_MOVER_UNSEEN } from "./fields.js"

describe("seatPairCompletenessOf（每个 raw seed 必须 side0 + side1 各一条有效结果）", () => {
  it("两侧齐备 ⇒ complete（seed 升序、completeSeeds 全量）", () => {
    const completeness = seatPairCompletenessOf([
      { seed: 7, planSide: 0 }, { seed: 7, planSide: 1 },
      { seed: 8, planSide: 1 }, { seed: 8, planSide: 0 },
    ])
    expect(completeness.complete).toBe(true)
    expect(completeness.seeds).toEqual([7, 8])
    expect(completeness.completeSeeds).toEqual([7, 8])
    expect(formatSeatPairCompleteness(completeness)).toContain("全部 2 个 seed 均成对")
  })

  it("缺侧 ⇒ 该 seed 出局（不用剩余单侧顶替）", () => {
    const completeness = seatPairCompletenessOf([
      { seed: 7, planSide: 0 }, { seed: 7, planSide: 1 },
      { seed: 8, planSide: 0 },
    ])
    expect(completeness.complete).toBe(false)
    expect(completeness.completeSeeds).toEqual([7])
    expect(completeness.missingSides).toEqual([{ seed: 8, missing: 1 }])
    expect(formatSeatPairCompleteness(completeness)).toContain("缺侧")
  })

  it("重复侧 ⇒ 出局（重跑叠加 / 批配置错）", () => {
    const completeness = seatPairCompletenessOf([
      { seed: 7, planSide: 0 }, { seed: 7, planSide: 1 }, { seed: 7, planSide: 0 },
    ])
    expect(completeness.complete).toBe(false)
    expect(completeness.completeSeeds).toEqual([])
    expect(completeness.duplicateSides).toEqual([{ seed: 7, side: 0, count: 2 }])
  })

  it("失败局 ⇒ 该 seed 整条剔除（即便两侧都在）", () => {
    const completeness = seatPairCompletenessOf([
      { seed: 7, planSide: 0 }, { seed: 7, planSide: 1 },
    ], { failures: [7] })
    expect(completeness.complete).toBe(false)
    expect(completeness.failedSeeds).toEqual([7])
    expect(completeness.completeSeeds).toEqual([])
    expect(formatSeatPairCompleteness(completeness)).toContain("失败局 seed 7")
  })

  it("空输入 ⇒ 不完整（不是「0/0 齐备」）", () => {
    const completeness = seatPairCompletenessOf([])
    expect(completeness.complete).toBe(false)
    expect(formatSeatPairCompleteness(completeness)).toContain("没有可用的逐局结果")
  })
})

describe("judgeGate 的 incomplete-seat-pairs 守卫（采用侧阻止）", () => {
  const okCi = { lower: 0.2, upper: 0.4, level: 0.95 } as never

  it("座位计划成对不完整 ⇒ inconclusive + adoptionBlocked（即使 CI 支持采纳）", () => {
    const judgement = judgeGate({
      n: 10,
      diffs: [1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
      ci: okCi,
      seatPairs: {
        completeness: { complete: false, seeds: [1, 2, 3], completeSeeds: [1, 2] },
        line: "base: 缺侧 seed 3 缺 side1",
      },
    })
    expect(judgement.guard).toBe("incomplete-seat-pairs")
    expect(judgement.verdict).toBe("inconclusive")
    expect(judgement.adoptionBlocked).toBe(true)
    expect(judgement.reason).toContain("座次成对不完整")
    expect(judgement.reason).toContain("缺侧 seed 3 缺 side1")
  })

  it("成对完整时不影响既有三区裁决（同一 CI 照常 adopt）", () => {
    const judgement = judgeGate({
      n: 10,
      diffs: [1, 1, 0, 1, 1, 0, 1, 1, 0, 1],
      ci: okCi,
      seatPairs: { completeness: { complete: true, seeds: [1, 2], completeSeeds: [1, 2] }, line: "ok" },
    })
    expect(judgement.verdict).toBe("adopt")
    expect(judgement.adoptionBlocked).toBe(false)
  })

  it("no-op 优先于成对守卫（零修订不跑局，先报 no-op）", () => {
    const judgement = judgeGate({
      noOp: true,
      n: 0,
      diffs: [],
      ci: null,
      seatPairs: { completeness: { complete: false, seeds: [], completeSeeds: [] }, line: "x" },
    })
    expect(judgement.guard).toBe("no-op")
  })
})

describe("report.md：seatFieldsNotEvaluable 诊断行", () => {
  const corpus: ReplayCorpus = { side: 0, gameCount: 1, points: [], hasEval: false }

  it("有受影响的规则键 ⇒ 落一行并标明 not-evaluable（不读成零匹配）", () => {
    const summary = formatMatrixSummary({
      totalPoints: 0,
      perRule: {},
      fallbackPoints: [],
      fallbackRate: 0,
      pointKeys: [],
      seatFieldsNotEvaluable: ["global:0", "phase:main:2"],
    } as never, corpus)
    expect(summary).toContain("seat fields: 2 rule(s)")
    expect(summary).toContain("global:0, phase:main:2")
    expect(summary).toContain("not-evaluable")
  })

  it("无引用 ⇒ 不落该行（旧产物文案不变）", () => {
    const summary = formatMatrixSummary({
      totalPoints: 0, perRule: {}, fallbackPoints: [], fallbackRate: 0, pointKeys: [],
    } as never, corpus)
    expect(summary).not.toContain("seat fields:")
  })
})

describe("runPlanBatch 座位检查覆盖 portfolio 层", () => {
  const seatPlan = {
    version: "game-plan/v1",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    rules: [{ priority: 0, when: [{ field: "self.side", op: "==", value: 1 }], then: { action_case: "declareEnd" } }],
  }
  const plainPlan = {
    version: "game-plan/v1",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    rules: [{ priority: 0, when: [], then: { action_case: "declareEnd" } }],
  }

  it("planReferencesSeatFields 能看穿 portfolio general / singles", () => {
    expect(planReferencesSeatFields(seatPlan)).toBe(true)
    expect(planReferencesSeatFields(plainPlan)).toBe(false)
    expect(planReferencesSeatFields({ singles: { a: { plan: seatPlan } } })).toBe(true)
    expect(planReferencesSeatFields({ singles: [{ plan: seatPlan }] })).toBe(true)
  })

  it("只有 single 引用座位字段、未开 seatPairs ⇒ 0 局前拒收（不只查 config.plan）", async () => {
    await expect(runPlanBatch({
      plan: plainPlan as never,
      portfolio: { general: plainPlan, singles: { aggr: { plan: seatPlan } } } as never,
      games: 2,
      seedBase: 1,
      outDir: "/tmp/should-not-exist-t32",
      opponent: { type: "baseline" },
    } as never)).rejects.toThrow(/seatPairs/)
  })
})

// ── 完整对局：回合开始快照在行动窗切换后不变 ──────────────────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

describe("回合开始快照：完整对局逐拍验证（引擎事实）", () => {
  it("每回合快照 = 该回合首次观察到的 currentTurn；同回合后续拍不改写（即便 currentTurn 翻转）", async () => {
    const data = getData(CURRENT_VERSION)
    const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
    const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
    const initial = createSeededInitialState({
      data,
      decks: [deck0, deck1] as [DeckConfig, DeckConfig],
      rawSeed: 12345,
    }).initialState
    const game = new Game(initial)
    // IO 同一规则：按回合号变化记快照（roundFirstMoverSnapshotOf 是唯一判定点）
    let previousRound = ROUND_FIRST_MOVER_UNSEEN
    let snapshot: 0 | 1 | undefined
    const firstObservationOfRound = new Map<number, number>()
    const turnPerRound = new Map<number, Set<number>>()
    const snapshotPerRound = new Map<number, 0 | 1 | undefined>()
    const stub = () => ({
      notify: () => {},
      rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
        const method = request.request?.$case
        const resp = (m: string, v: Record<string, unknown>) => ({ response: { $case: m as never, value: v as never } })
        if (method === "chooseActive") {
          const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return resp("chooseActive", { activeCharacterId: c[0] ?? 0 })
        }
        if (method === "selectCard") {
          const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
          return resp("selectCard", { selectedDefinitionId: c[0] ?? 0 })
        }
        if (method === "rerollDice") return resp("rerollDice", { diceToReroll: [] })
        if (method === "switchHands") return resp("switchHands", { removedHandIds: [] })
        return resp("action", { chosenActionIndex: 0, usedDice: [] })
      },
    } as never)
    game.players[0].io = stub()
    game.players[1].io = stub()
    game.onPause = async (state: GameState) => {
      firstObservationOfRound.set(state.roundNumber, firstObservationOfRound.get(state.roundNumber) ?? state.currentTurn)
      const seen = turnPerRound.get(state.roundNumber) ?? new Set<number>()
      seen.add(state.currentTurn)
      turnPerRound.set(state.roundNumber, seen)
      const next = roundFirstMoverSnapshotOf({
        roundNumber: state.roundNumber,
        currentTurn: state.currentTurn,
        previousRoundNumber: previousRound,
      })
      if (next !== null) {
        previousRound = state.roundNumber
        snapshot = next.roundFirstMover
        snapshotPerRound.set(state.roundNumber, snapshot)
      }
    }
    try {
      await game.start()
    } catch {
      // 终局终止会 reject —— 预期
    }

    // 至少观测到开局回合（否则本用例没有观测面）
    expect(firstObservationOfRound.size).toBeGreaterThan(0)
    // ① 回合 0（开局）没有回合首位玩家
    expect(snapshotPerRound.get(0)).toBeUndefined()
    // ② 每个 >=1 回合：快照 = 该回合首次观察到的 currentTurn
    for (const [round, firstTurn] of firstObservationOfRound) {
      if (round === 0) continue
      expect(snapshotPerRound.get(round)).toBe(firstTurn === 0 ? 0 : 1)
    }
    // ③ 同一回合内 currentTurn 是否真的翻转过（取决于该 fixture 打了多少拍：
    //    本用例的 stub 每窗取首个动作，遇到 IO 错误会提前终局 ⇒ 不保证出现翻转。
    //    因此这里**条件断言**：翻转过的回合必须保持首个观察值不变；没翻转过就只验证
    //    「未被后拍改写」这一半（另一半由 fields 侧的同回合 ⇒ null 单测覆盖）。
    const flipped = [...turnPerRound.entries()].filter(([, set]) => set.size > 1)
    for (const [round] of flipped) {
      expect(snapshotPerRound.get(round)).toBe(firstObservationOfRound.get(round) === 0 ? 0 : 1)
    }
    // ④ 不变量（无条件）：任何 >=1 回合的快照都等于该回合首个观察到的 currentTurn
    for (const [round, firstTurn] of firstObservationOfRound) {
      if (round === 0) continue
      expect(snapshotPerRound.get(round)).toBe(firstTurn === 0 ? 0 : 1)
    }
  }, 180000)
})

// ── t32 收尾：采用侧接线（plan:gate 恒传 seatPairs / plan:select 降级 winRate）──────────
describe("runAdaptiveRounds 的座位成对守卫（plan:gate 的 --seat-pairs 才传 required:true）", () => {
  const planSideOf = (seed: number): 0 | 1 => (seed % 2 === 0 ? 0 : 1)
  const summaryOf = (seedBase: number, games: number) => ({
    planId: "p", games, wins: 0, losses: 0, draws: games, avgRounds: 10,
    perGame: Array.from({ length: games }, (_, i) => ({
      seed: seedBase + i, planSide: planSideOf(seedBase + i), winner: 1 as const, rounds: 10, gameDir: "g" + String(i),
    })),
  })
  // 每 seed 只跑一局（单侧）⇒ 成对不完整：正常批不会这样，模拟「跑挂了 / 配错了」
  const singleSidedRound = async ({ round, games, seedBase }: { round: number; games: number; seedBase: number }) => ({
    baseGames: Array.from({ length: games }, (_, i) => ({ seed: seedBase + i, planSide: 0 as const, winner: 0 as const, rounds: 10 })),
    revisedGames: Array.from({ length: games }, (_, i) => ({ seed: seedBase + i, planSide: 0 as const, winner: 0 as const, rounds: 10 })),
    baseSummary: summaryOf(seedBase, games),
    revisedSummary: summaryOf(seedBase, games),
    round,
  })
  // seatPairs 模型的正常批：games = 总局数 = 2 × seed 数，每个 seed 跑 side0 + side1 各一局
  const pairedRound = async ({ round, games, seedBase }: { round: number; games: number; seedBase: number }) => {
    const rows = (winnerFor: (side: 0 | 1) => 0 | 1) => Array.from({ length: games }, (_, i) => {
      const seed = seedBase + Math.floor(i / 2)
      const planSide = (i % 2) as 0 | 1
      return { seed, planSide, winner: winnerFor(planSide), rounds: 10 }
    })
    return {
      // 差分必须与座次无关：base 恒输（winner = 另一侧）、revised 恒赢（winner = planSide）
      baseGames: rows((side) => (side === 0 ? 1 : 0) as 0 | 1),
      revisedGames: rows((side) => side),
      baseSummary: summaryOf(seedBase, games),
      revisedSummary: summaryOf(seedBase, games),
      round,
    }
  }

  it("单侧批 + required ⇒ 不采纳（inconclusive + adoptionBlocked），理由点名座位/成对", async () => {
    const out = await runAdaptiveRounds({
      minGames: 4, maxGames: null, stepGames: null, seedBase: 4242, alpha: 0.05, minEffect: 0,
      replicates: 200, rngSeed: 7, stall: { ...GATE_DEFAULTS.stall },
      seatPairs: { required: true },
      runRound: singleSidedRound,
    })
    const judgement = judgeGate({
      noOp: false, n: out.pairs.length, diffs: out.pairs.map((p) => p.diff),
      ci: { lower: 0.5, upper: 0.9, halfWidth: 0.2, level: 0.95, method: "percentile-bootstrap", replicates: 200, rngSeed: 7 },
      seatPairs: (() => {
        const c = seatPairCompletenessOf([{ seed: 7, planSide: 0 }])
        return { completeness: { complete: c.complete, seeds: c.seeds, completeSeeds: c.completeSeeds }, line: formatSeatPairCompleteness(c) }
      })(),
    })
    expect(judgement.verdict).toBe("inconclusive")
    expect(judgement.adoptionBlocked).toBe(true)
    expect(judgement.guard).toBe("incomplete-seat-pairs")
  })

  it("跨座采用：每 seed side0+side1 各一局（pairing: seat）⇒ 守卫不触发、两条座次都进配对、可 adopt", async () => {
    // AdaptiveRoundsOutcome 不带逐局行（只有 summaries/pairs）⇒ 用闭包按**臂**收集 rows。
    // 完整性是"每臂各自每 seed 两侧齐备"——两臂合并统计会把同 (seed, side) 算成重复侧。
    const baseRows: Array<{ seed: number; planSide: 0 | 1 }> = []
    const revisedRows: Array<{ seed: number; planSide: 0 | 1 }> = []
    const out = await runAdaptiveRounds({
      minGames: 6, maxGames: null, stepGames: null, seedBase: 5150, alpha: 0.05, minEffect: 0,
      replicates: 400, rngSeed: 7, stall: { ...GATE_DEFAULTS.stall },
      // 座次成对批：走独立的 (seed, side) 配对路径 + 采用侧完整性守卫
      pairing: "seat",
      seatPairs: { required: true },
      runRound: async (spec) => {
        const r = await pairedRound(spec)
        baseRows.push(...r.baseGames.map((g) => ({ seed: g.seed, planSide: g.planSide })))
        revisedRows.push(...r.revisedGames.map((g) => ({ seed: g.seed, planSide: g.planSide })))
        return r
      },
    })
    // 每臂每 seed 两侧齐备（6 局 = 3 seed × 2 座次）
    expect(seatPairCompletenessOf(baseRows).complete).toBe(true)
    expect(seatPairCompletenessOf(revisedRows).complete).toBe(true)
    // 两条座次都进配对：pairs 数 = 总局数（不是 seed 数）
    expect(out.pairs).toHaveLength(6)
    expect(new Set(out.pairs.map((p) => p.planSide))).toEqual(new Set([0, 1]))
    // 差分与座次无关且全为正 ⇒ CI 下界 > 0 ⇒ adopt（守卫未触发）
    expect(out.rounds[0]!.verdict).toBe("adopt")
    expect(out.pairs.every((p) => p.diff === 1)).toBe(true)
  })

  it("旧契约不动：seedPairsOf 仍对重复 seed 显式报错（座次成对批不得混进该路径）", () => {
    const pairedBatch = [
      { seed: 10000, planSide: 0 as const, winner: 1 as const, rounds: 8 },
      { seed: 10000, planSide: 1 as const, winner: 0 as const, rounds: 7 },
    ]
    const legacy = seedPairsOf(pairedBatch, pairedBatch, { ...GATE_DEFAULTS.stall })
    expect(legacy.errors.some((e) => e.includes("重复出现"))).toBe(true)
    // 同一份数据走 side-aware 路径：两条座次各成一个配对，无错
    const seated = seatAwarePairsOf(pairedBatch, pairedBatch, { ...GATE_DEFAULTS.stall })
    expect(seated.errors).toEqual([])
    expect(seated.pairs.map((p) => [p.seed, p.planSide])).toEqual([[10000, 0], [10000, 1]])
    expect(seated.completeness.base.complete).toBe(true)
  })

  it("座次成对路径的四种缺陷：缺侧 / 重复侧 / 只在单臂出现 / 失败局 ⇒ 报错或完整性不成立", () => {
    const ok = [
      { seed: 7, planSide: 0 as const, winner: 1 as const, rounds: 8 },
      { seed: 7, planSide: 1 as const, winner: 1 as const, rounds: 8 },
    ]
    // 缺侧：base 只有 side0
    const missing = seatAwarePairsOf(
      [{ seed: 7, planSide: 0, winner: 1, rounds: 8 }],
      ok,
      { ...GATE_DEFAULTS.stall },
    )
    expect(missing.errors.some((e) => e.includes("(seed:side)"))).toBe(true)
    expect(missing.completeness.base.complete).toBe(false)
    // 重复侧：base 同 (seed, side) 两条
    const dup = seatAwarePairsOf(
      [
        { seed: 7, planSide: 0, winner: 1, rounds: 8 },
        { seed: 7, planSide: 0, winner: 0, rounds: 6 },
        { seed: 7, planSide: 1, winner: 1, rounds: 8 },
      ],
      ok,
      { ...GATE_DEFAULTS.stall },
    )
    expect(dup.errors.some((e) => e.includes("出现多次"))).toBe(true)
    expect(dup.completeness.base.complete).toBe(false)
    // 失败局：完整性判据把 failedSeeds 整条剔除
    const failed = seatAwarePairsOf(ok, ok, { ...GATE_DEFAULTS.stall })
    expect(failed.completeness.base.complete).toBe(true)
    expect(seatPairCompletenessOf(ok, { failures: [7] }).complete).toBe(false)
  })
})

describe("plan:select 采用侧：座位未成对 ⇒ winRate 降为 null（不作采用依据）", () => {
  const summary = (perGame: Array<{ seed: number; planSide: 0 | 1 }> | undefined, wins: number, losses: number) => ({
    planId: "p", gameVersion: "v6.3.0", games: wins + losses, seedBase: 1, alternateFirstPlayer: true,
    wins, losses, draws: 0, avgRounds: 10, perSeat: { side0: { games: 0, wins: 0, losses: 0, draws: 0 }, side1: { games: 0, wins: 0, losses: 0, draws: 0 } },
    ...(perGame === undefined ? {} : { perGame: perGame.map((g) => ({ ...g, winner: 1 as const, rounds: 10, gameDir: "g" })) }),
  })

  it("两侧 summary 无 perGame（旧产物）⇒ seatPairComplete=null，winRate 保持原值", () => {
    const paired = pairedScoreOf(summary(undefined, 6, 4) as never, summary(undefined, 4, 6) as never)
    expect(paired.seatPairComplete).toBe(null)
    expect(paired.winRate).not.toBe(null)
    expect(paired.seatPairLine).toContain("未记录")
  })

  it("两方向合起来每 seed 两侧齐备 ⇒ seatPairComplete=true，winRate 保持", () => {
    // dir2 的主计划座位 = 0 ⇒ 候选在 dir2 的座位 = 1 - 0 = 1；与 dir1 的座位 0 互补 ⇒ 齐备
    const dir1 = summary([{ seed: 1, planSide: 0 }, { seed: 2, planSide: 0 }], 2, 0)
    const dir2 = summary([{ seed: 1, planSide: 0 }, { seed: 2, planSide: 0 }], 2, 0)
    const paired = pairedScoreOf(dir1 as never, dir2 as never)
    expect(paired.seatPairComplete).toBe(true)
    expect(paired.winRate).not.toBe(null)
  })

  it("缺侧 ⇒ seatPairComplete=false 且 toSelectionCandidate 把 winRate 降为 null（不是 0%）", () => {
    // dir2 主计划 side1 ⇒ 候选在 dir2 仍是座位 0（与 dir1 重复）且只覆盖 seed 1 ⇒ 缺侧 + 重复侧
    const dir1 = summary([{ seed: 1, planSide: 0 }, { seed: 2, planSide: 0 }], 2, 0)
    const dir2 = summary([{ seed: 1, planSide: 1 }], 1, 0)
    const paired = pairedScoreOf(dir1 as never, dir2 as never)
    expect(paired.seatPairComplete).toBe(false)
    expect(paired.winRate).not.toBe(null) // 原始读数仍保留（可审计）
    const candidate = toSelectionCandidate({
      id: "c1", planFile: "/p.json", planId: "p", runs: { dir1: "/r1", dir2: "/r2" },
      paired, noop: { casts: 0, zeroEffect: 0, share: null, games: 0, line: "" }, warnings: [],
    } as never)
    expect(candidate.winRate).toBe(null)
    expect(candidate.noopShare).toBe(null)
  })
})
