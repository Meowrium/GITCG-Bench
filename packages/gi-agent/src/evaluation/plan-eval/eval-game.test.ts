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
 * plan-eval 的「计划动作是否等于引擎候选」判据测试（2026-10-22 / 2026-10-23）。
 *
 * 覆盖 `playCard` 的目标角色比对：同一张牌喂出战角色与喂非出战角色必须判为不同动作，
 * 否则 `chosenInRoot` / blunder 统计会把「换了个目标」记成与 oracle 一致。同时钉住
 * 退化行为：任一侧没有目标读数（旧对局、无逐目标候选的牌、支援区满时的顶替目标）
 * 只比卡牌编号。
 *
 * 2026-10-23 P0 读数链路批追加：`useSkill` 比主伤害目标 / 自选目标集合（旧 trace 只剩
 * 负值实体编号的 `targetDefId`，退化为只比技能），`elementalTuning` 比弃牌 defId
 * （旧 trace 缺键退化为只比动作类型）。
 */

import { describe, expect, it } from "vitest"
import {
  assessOracleSearch,
  chosenEqualsEngine,
  chosenRankOf,
  classifyDecisionPoint,
  createDecisionPointTally,
  ruleKeyOf,
  tallyDecisionPoint,
  visitGapOf,
  type EngineActionSummary,
  type OracleSearchResultView,
} from "./eval-game.js"
import type { PlanTraceEntry } from "../../runtime/plan-oneshot/trace.js"

type Chosen = NonNullable<PlanTraceEntry["chosen"]>

const playCard = (cardDefId: number, targetDefIds?: number[]): Chosen => ({
  actionCase: "playCard",
  cardDefId,
  ...(targetDefIds !== undefined ? { targetDefIds } : {}),
})

describe("chosenEqualsEngine：playCard 的目标角色", () => {
  it("同卡同目标判为一致", () => {
    expect(chosenEqualsEngine(playCard(333003, [1309]), {
      actionCase: "playCard",
      cardDefId: 333003,
      targetDefIds: [1309],
    })).toBe(true)
  })

  it("同卡不同目标判为不一致（喂出战与喂非出战角色是两件事）", () => {
    expect(chosenEqualsEngine(playCard(333003, [1309]), {
      actionCase: "playCard",
      cardDefId: 333003,
      targetDefIds: [1404],
    })).toBe(false)
  })

  it("同卡不同卡也判为不一致", () => {
    expect(chosenEqualsEngine(playCard(333003, [1309]), {
      actionCase: "playCard",
      cardDefId: 333012,
      targetDefIds: [1309],
    })).toBe(false)
  })

  it("多目标按集合比较，顺序不影响结果", () => {
    expect(chosenEqualsEngine(playCard(333012, [1309, 1404, 1313]), {
      actionCase: "playCard",
      cardDefId: 333012,
      targetDefIds: [1313, 1309, 1404],
    })).toBe(true)
    expect(chosenEqualsEngine(playCard(333012, [1309, 1404]), {
      actionCase: "playCard",
      cardDefId: 333012,
      targetDefIds: [1309, 1404, 1313],
    })).toBe(false)
  })

  it("旧 trace（无目标读数）退化为只比卡牌编号", () => {
    expect(chosenEqualsEngine(playCard(333003), {
      actionCase: "playCard",
      cardDefId: 333003,
      targetDefIds: [1404],
    })).toBe(true)
  })

  it("引擎侧无目标读数（无逐目标候选的牌）退化为只比卡牌编号", () => {
    expect(chosenEqualsEngine(playCard(333011, [1313]), {
      actionCase: "playCard",
      cardDefId: 333011,
    })).toBe(true)
  })

  it("空目标列表按「无读数」处理", () => {
    expect(chosenEqualsEngine(playCard(333003, []), {
      actionCase: "playCard",
      cardDefId: 333003,
      targetDefIds: [],
    })).toBe(true)
  })
})

describe("chosenEqualsEngine：useSkill 的技能目标（2026-10-23 P0 读数链路）", () => {
  const skill = (skillDefId: number, extra: Partial<Chosen> = {}): Chosen => ({
    actionCase: "useSkill",
    skillDefId,
    ...extra,
  })

  it("同技能不同主目标判为不一致", () => {
    expect(chosenEqualsEngine(skill(14042, { mainTargetDefId: 1404 }), {
      actionCase: "useSkill",
      skillDefId: 14042,
      mainTargetDefId: 1309,
    })).toBe(false)
  })

  it("同技能同主目标判为一致", () => {
    expect(chosenEqualsEngine(skill(14042, { mainTargetDefId: 1404 }), {
      actionCase: "useSkill",
      skillDefId: 14042,
      mainTargetDefId: 1404,
    })).toBe(true)
  })

  it("同技能不同自选目标集合判为不一致；集合相同时一致（顺序无关）", () => {
    expect(chosenEqualsEngine(skill(14041, { targetDefIds: [1309] }), {
      actionCase: "useSkill",
      skillDefId: 14041,
      targetDefIds: [1404],
    })).toBe(false)
    expect(chosenEqualsEngine(skill(14041, { targetDefIds: [1309, 1404] }), {
      actionCase: "useSkill",
      skillDefId: 14041,
      targetDefIds: [1404, 1309],
    })).toBe(true)
  })

  it("旧 trace 缺新键（只剩负值实体编号 targetDefId）退化为只比技能", () => {
    // 旧产物 useSkill 的 targetDefId = 实体编号（负值），新键一律缺
    const old: Chosen = { actionCase: "useSkill", skillDefId: 14042, targetDefId: -500033 }
    expect(chosenEqualsEngine(old, {
      actionCase: "useSkill",
      skillDefId: 14042,
      mainTargetDefId: 1404,
    })).toBe(true)
    expect(chosenEqualsEngine(old, {
      actionCase: "useSkill",
      skillDefId: 14042,
      targetDefIds: [1404],
    })).toBe(true)
    // 技能编号仍参与比对
    expect(chosenEqualsEngine(old, { actionCase: "useSkill", skillDefId: 14041 })).toBe(false)
  })

  it("引擎侧缺读数时退化为只比技能（如技能无主伤害目标）", () => {
    expect(chosenEqualsEngine(skill(14042, { mainTargetDefId: 1404 }), {
      actionCase: "useSkill",
      skillDefId: 14042,
    })).toBe(true)
  })
})

describe("chosenEqualsEngine：调和弃牌（2026-10-23 P0 读数链路）", () => {
  const tuning = (discardDefId?: number): Chosen => ({
    actionCase: "elementalTuning",
    ...(discardDefId !== undefined ? { discardDefId } : {}),
  })

  it("弃第一张与弃第二张判为不一致（引擎对每张手牌各出一个调和候选）", () => {
    expect(chosenEqualsEngine(tuning(330002), { actionCase: "elementalTuning", discardDefId: 332004 })).toBe(false)
  })

  it("弃同一张牌判为一致", () => {
    expect(chosenEqualsEngine(tuning(332004), { actionCase: "elementalTuning", discardDefId: 332004 })).toBe(true)
  })

  it("旧 trace 缺 discardDefId 退化为只比动作类型", () => {
    expect(chosenEqualsEngine(tuning(), { actionCase: "elementalTuning", discardDefId: 332004 })).toBe(true)
    expect(chosenEqualsEngine(tuning(330002), { actionCase: "elementalTuning" })).toBe(true)
  })
})

describe("chosenEqualsEngine：其它动作类型不受影响", () => {
  it("useSkill 技能编号不同仍判为不一致", () => {
    const chosen: Chosen = { actionCase: "useSkill", skillDefId: 14042, targetDefId: -500033 }
    expect(chosenEqualsEngine(chosen, { actionCase: "useSkill", skillDefId: 14042 })).toBe(true)
    expect(chosenEqualsEngine(chosen, { actionCase: "useSkill", skillDefId: 14041 })).toBe(false)
  })

  it("switchActive 比较换入角色", () => {
    const chosen: Chosen = { actionCase: "switchActive", targetDefId: 1404 }
    expect(chosenEqualsEngine(chosen, { actionCase: "switchActive", targetDefId: 1404 })).toBe(true)
    expect(chosenEqualsEngine(chosen, { actionCase: "switchActive", targetDefId: 1309 })).toBe(false)
  })

  it("动作种类不同直接判为不一致", () => {
    expect(chosenEqualsEngine(playCard(333003, [1309]), { actionCase: "declareEnd" })).toBe(false)
  })

  it("无计划选择时判为不一致", () => {
    expect(chosenEqualsEngine(null, { actionCase: "playCard", cardDefId: 333003 })).toBe(false)
  })
})

/* ------------------------------------------------------------------------- *
 * oracle 读数保护（2026-11-18）：截断 / 部分求值 / 无最佳动作 / 非有限读数
 *
 * 背景：旧实现在 `bestActionIndex = -1` 时取 `visitDistribution[-1] === undefined`，
 * 相减得 `NaN`（`visitGap: NaN`），且截断搜索的最佳动作仍被当作正常 oracle 判 blunder。
 * 这里钉住：读数不可用 ⇒ 显式标记并排除出 comparablePoints / divergence / blunder，
 * `visitGap` 一律 `number | null`（绝不 NaN）；完整有效读数的分支与算式保持不变。
 * ------------------------------------------------------------------------- */

const SWITCH: Chosen = { actionCase: "switchActive", targetDefId: 1309 }
const END: Chosen = { actionCase: "declareEnd" }

const ROOT_SUMMARIES: EngineActionSummary[] = [
  { actionCase: "switchActive", targetDefId: 1309 },
  { actionCase: "declareEnd" },
]

/** 一份「完整有效」的 2 根搜索结果（visits 60/40，best = 0，全保留根已求值）。 */
const oracleView = (over: Partial<OracleSearchResultView> = {}): OracleSearchResultView => ({
  bestActionIndex: 0,
  rootActions: [{}, {}],
  visitDistribution: [60, 40],
  meanQ: [0.6, 0.4],
  truncated: false,
  determinizationsRun: 4,
  requestedBudget: { determinizations: 4 },
  rootRetainedOriginalIndices: [0, 1],
  evaluatedOriginalIndices: [0, 1],
  transitionErrors: [],
  crossDeterminizationDiagnostics: [],
  validForPrimary: true,
  primaryInvalidReasons: [],
  ...over,
})

describe("assessOracleSearch：读数可用性判定", () => {
  it("完整有效读数可用，且不产生任何原因", () => {
    const a = assessOracleSearch(oracleView())
    expect(a.usable).toBe(true)
    expect(a.reasons).toEqual([])
    expect(a.totalVisits).toBe(100)
  })

  it("bestActionIndex = -1（无可选最佳动作）判为不可用，原因 no-best-action", () => {
    const a = assessOracleSearch(oracleView({ bestActionIndex: -1 }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("no-best-action")
  })

  it("空根集合判为不可用，且不抛错", () => {
    const a = assessOracleSearch(oracleView({
      bestActionIndex: -1,
      rootActions: [],
      visitDistribution: [],
      meanQ: [],
      rootRetainedOriginalIndices: [],
      evaluatedOriginalIndices: [],
    }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("no-root-actions")
    expect(a.reasons).toContain("no-best-action")
    expect(a.reasons).toContain("no-evaluated-action")
    expect(a.totalVisits).toBeNull()
  })

  it("截断搜索判为不可用，原因 truncated", () => {
    const a = assessOracleSearch(oracleView({ truncated: true }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("truncated")
  })

  it("部分求值（确定化数不足 / 保留根未全部求值）判为不可用", () => {
    const partialDet = assessOracleSearch(oracleView({ determinizationsRun: 2 }))
    expect(partialDet.usable).toBe(false)
    expect(partialDet.reasons).toContain("partial-determinizations")

    const partialEval = assessOracleSearch(oracleView({ evaluatedOriginalIndices: [0] }))
    expect(partialEval.usable).toBe(false)
    expect(partialEval.reasons).toContain("partial-evaluation")
  })

  it("非有限 visit（NaN / Infinity）判为不可用，原因 non-finite-visits", () => {
    expect(assessOracleSearch(oracleView({ visitDistribution: [Number.NaN, 40] })).reasons)
      .toContain("non-finite-visits")
    expect(assessOracleSearch(oracleView({ visitDistribution: [Number.POSITIVE_INFINITY, 40] })).reasons)
      .toContain("non-finite-visits")
    expect(assessOracleSearch(oracleView({ visitDistribution: [60, -1] })).usable).toBe(false)
  })

  it("最佳动作的 meanQ 非有限判为不可用，原因 non-finite-best-q", () => {
    const a = assessOracleSearch(oracleView({ meanQ: [Number.NaN, 0.4] }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("non-finite-best-q")
  })

  it("visit 全零（无访问分配）判为不可用，原因 zero-total-visits", () => {
    const a = assessOracleSearch(oracleView({ visitDistribution: [0, 0], meanQ: [0, 0] }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("zero-total-visits")
  })

  it("visit 数组与根集合长度不一致判为不可用", () => {
    const a = assessOracleSearch(oracleView({ visitDistribution: [100] }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("visit-distribution-shape-mismatch")
  })

  it("validForPrimary = false 时透传其不可用原因", () => {
    const a = assessOracleSearch(oracleView({
      validForPrimary: false,
      primaryInvalidReasons: ["ambiguous-action-identity"],
    }))
    expect(a.usable).toBe(false)
    expect(a.reasons).toContain("search-invalid-for-primary")
    expect(a.reasons).toContain("primary:ambiguous-action-identity")
  })

  it("转移错误 / 跨确定化诊断判为不可用", () => {
    expect(assessOracleSearch(oracleView({ transitionErrors: [{}] })).reasons).toContain("transition-errors")
    expect(assessOracleSearch(oracleView({ crossDeterminizationDiagnostics: [{}] })).reasons)
      .toContain("cross-determinization-diagnostics")
  })
})

describe("visitGapOf：永不返回 NaN", () => {
  it("完整有效读数与旧算式逐位相同", () => {
    expect(visitGapOf([60, 40], 0, 1)).toBeCloseTo(0.2, 12)
    expect(visitGapOf([60, 40], 0, 0)).toBe(0)
  })

  it("bestActionIndex = -1 / 下标越界返回 null（不产生 NaN）", () => {
    expect(visitGapOf([60, 40], -1, 1)).toBeNull()
    expect(visitGapOf([60, 40], 0, -1)).toBeNull()
    expect(visitGapOf([60, 40], 5, 1)).toBeNull()
    expect(visitGapOf([], 0, 0)).toBeNull()
  })

  it("空数组 / 非有限 visit / 非正总访问量返回 null", () => {
    expect(visitGapOf([Number.NaN, 40], 0, 1)).toBeNull()
    expect(visitGapOf([Number.POSITIVE_INFINITY, 40], 0, 1)).toBeNull()
    expect(visitGapOf([0, 0], 0, 1)).toBeNull()
    for (const gap of [visitGapOf([Number.NaN, 40], 0, 1), visitGapOf([0, 0], 0, 1)]) {
      expect(Number.isNaN(gap as number)).toBe(false)
    }
  })
})

describe("classifyDecisionPoint：完整有效读数保持旧行为", () => {
  it("计划动作 = 最佳动作：不算分歧，visitGap = 0，进入可比点", () => {
    const o = classifyDecisionPoint({ chosen: SWITCH, rootSummaries: ROOT_SUMMARIES, oracle: oracleView(), tau: 0.1 })
    expect(o).toMatchObject({
      chosenIndex: 0,
      alignmentMiss: false,
      isDivergence: false,
      isBlunder: false,
      visitGap: 0,
      comparable: true,
      searchValid: true,
      searchInvalidReasons: [],
      exclusionReason: null,
    })
  })

  it("计划动作偏离最佳动作：分歧且 visitGap > tau 记 blunder（与旧口径一致）", () => {
    const o = classifyDecisionPoint({ chosen: END, rootSummaries: ROOT_SUMMARIES, oracle: oracleView(), tau: 0.1 })
    expect(o.chosenIndex).toBe(1)
    expect(o.visitGap).toBeCloseTo(0.2, 12)
    expect(o.isDivergence).toBe(true)
    expect(o.isBlunder).toBe(true)
    expect(o.comparable).toBe(true)
    expect(o.exclusionReason).toBeNull()
  })

  it("visitGap 等于 tau 时不计 blunder（严格大于，旧口径）", () => {
    const o = classifyDecisionPoint({ chosen: END, rootSummaries: ROOT_SUMMARIES, oracle: oracleView(), tau: 0.2 })
    expect(o.visitGap).toBeCloseTo(0.2, 12)
    expect(o.isDivergence).toBe(true)
    expect(o.isBlunder).toBe(false)
  })
})

describe("classifyDecisionPoint：不可用读数被排除（不计 divergence/blunder）", () => {
  /** 若读数可用，这份结果足以判出 0.2 的 visitGap 与 blunder；不可用时必须全部为 false/null。 */
  const divergent = (over: Partial<OracleSearchResultView>) =>
    classifyDecisionPoint({ chosen: END, rootSummaries: ROOT_SUMMARIES, oracle: oracleView(over), tau: 0.1 })

  it("截断搜索：blunder / divergence 均为 false，visitGap = null，显式标记", () => {
    const o = divergent({ truncated: true })
    expect(o.isBlunder).toBe(false)
    expect(o.isDivergence).toBe(false)
    expect(o.visitGap).toBeNull()
    expect(o.comparable).toBe(false)
    expect(o.searchValid).toBe(false)
    expect(o.searchInvalidReasons).toContain("truncated")
    expect(o.exclusionReason).toBe("oracle-search-invalid")
  })

  it("bestActionIndex = -1：不产生 NaN visitGap，显式标记", () => {
    const o = divergent({ bestActionIndex: -1 })
    expect(o.visitGap).toBeNull()
    expect(o.comparable).toBe(false)
    expect(o.isBlunder).toBe(false)
    expect(o.isDivergence).toBe(false)
    expect(o.searchInvalidReasons).toContain("no-best-action")
    expect(Number.isNaN(o.visitGap as number)).toBe(false)
  })

  it("部分求值：排除出 divergence/blunder", () => {
    const o = divergent({ determinizationsRun: 1 })
    expect(o.comparable).toBe(false)
    expect(o.isBlunder).toBe(false)
    expect(o.isDivergence).toBe(false)
    expect(o.searchInvalidReasons).toContain("partial-determinizations")
  })

  it("非有限 visit：不产生 NaN visitGap，排除出 blunder", () => {
    const o = divergent({ visitDistribution: [Number.NaN, 40] })
    expect(o.visitGap).toBeNull()
    expect(o.isBlunder).toBe(false)
    expect(o.comparable).toBe(false)
    expect(o.searchInvalidReasons).toContain("non-finite-visits")
  })

  it("空根集合：按对不齐处理（chosenIndex = -1），不产生 NaN", () => {
    const o = classifyDecisionPoint({
      chosen: END,
      rootSummaries: [],
      oracle: oracleView({
        bestActionIndex: -1,
        rootActions: [],
        visitDistribution: [],
        meanQ: [],
        rootRetainedOriginalIndices: [],
        evaluatedOriginalIndices: [],
      }),
      tau: 0.1,
    })
    expect(o.chosenIndex).toBe(-1)
    expect(o.alignmentMiss).toBe(true)
    expect(o.visitGap).toBeNull()
    expect(o.comparable).toBe(false)
    expect(o.searchValid).toBe(false)
    expect(o.exclusionReason).toBe("alignment-miss")
  })

  it("无计划选择时按对不齐处理（与旧口径一致）", () => {
    const o = classifyDecisionPoint({ chosen: null, rootSummaries: ROOT_SUMMARIES, oracle: oracleView(), tau: 0.1 })
    expect(o.alignmentMiss).toBe(true)
    expect(o.comparable).toBe(false)
    expect(o.exclusionReason).toBe("alignment-miss")
  })
})

describe("tallyDecisionPoint：无效读数不进 comparable / divergence / blunder", () => {
  it("截断读数只进 oracleInvalidPoints，不影响 blunderRate 分母", () => {
    const tally = createDecisionPointTally()
    const outcome = classifyDecisionPoint({
      chosen: END,
      rootSummaries: ROOT_SUMMARIES,
      oracle: oracleView({ truncated: true }),
      tau: 0.1,
    })
    tallyDecisionPoint(tally, outcome)
    expect(tally).toMatchObject({
      chosenInRoot: 1,
      alignmentMisses: 0,
      oracleInvalidPoints: 1,
      visitGapUnavailable: 0,
      comparablePoints: 0,
      divergences: 0,
      blunders: 0,
    })
  })

  it("对不齐只进 alignmentMisses", () => {
    const tally = createDecisionPointTally()
    tallyDecisionPoint(tally, classifyDecisionPoint({
      chosen: null,
      rootSummaries: ROOT_SUMMARIES,
      oracle: oracleView(),
      tau: 0.1,
    }))
    expect(tally).toMatchObject({
      chosenInRoot: 0,
      alignmentMisses: 1,
      oracleInvalidPoints: 0,
      comparablePoints: 0,
      divergences: 0,
      blunders: 0,
    })
  })

  it("完整有效且真失误的点才进 comparablePoints / divergences / blunders", () => {
    const tally = createDecisionPointTally()
    tallyDecisionPoint(tally, classifyDecisionPoint({
      chosen: END,
      rootSummaries: ROOT_SUMMARIES,
      oracle: oracleView(),
      tau: 0.1,
    }))
    expect(tally).toMatchObject({
      chosenInRoot: 1,
      comparablePoints: 1,
      divergences: 1,
      blunders: 1,
      alignmentMisses: 0,
      oracleInvalidPoints: 0,
    })
  })

  it("完整有效且与最佳一致的点进分母但不进失误", () => {
    const tally = createDecisionPointTally()
    tallyDecisionPoint(tally, classifyDecisionPoint({
      chosen: SWITCH,
      rootSummaries: ROOT_SUMMARIES,
      oracle: oracleView(),
      tau: 0.1,
    }))
    expect(tally).toMatchObject({ comparablePoints: 1, divergences: 0, blunders: 0 })
  })
})

describe("P1-3：ruleKeyOf 透传 intentId 与 chosenRankOf 按访问量降序排名", () => {
  it("ruleKeyOf 对 intent 规则包含 intentId", () => {
    const entry = {
      matchedRule: { scope: "global", priority: 10, layer: "intent", intentId: "burst_phase" },
      phaseId: null,
    } as unknown as PlanTraceEntry
    expect(ruleKeyOf(entry)).toBe("intent:burst_phase:global:10")
  })

  it("chosenRankOf 返回按访问量降序（并列按 meanQ 降序）的真实名次", () => {
    const oracle = {
      visitDistribution: [10, 50, 10, 30],
      meanQ: [0.2, 0.8, 0.6, 0.5],
    }
    // Order: idx 1 (50) -> rank 0; idx 3 (30) -> rank 1; idx 2 (10, Q=0.6) -> rank 2; idx 0 (10, Q=0.2) -> rank 3
    expect(chosenRankOf(oracle, 1)).toBe(0)
    expect(chosenRankOf(oracle, 3)).toBe(1)
    expect(chosenRankOf(oracle, 2)).toBe(2)
    expect(chosenRankOf(oracle, 0)).toBe(3)
    expect(chosenRankOf(oracle, -1)).toBeNull()
  })
})
