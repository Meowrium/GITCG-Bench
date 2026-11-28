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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * P1-4（2026-09-20）批跑聚合口径纯函数测试（`aggregateTraceSummaries` = runBatchImpl 的
 * 同一聚合路径，无 IO / 无引擎）：
 * ① fallbackRate 分母同步剔除 selectCard（旧产物数值逐字节兼容）；
 * ② selectCardDecisions / perMethod / perGame.selectCard 增量键（无代选点时不落键）；
 * ③ 「全 selectCard 局」分母为 0 的兜底；
 * ④ P1-5：perRuleThenMissDisabled 与 availability 同路径聚合，且不进 constraint 减除式。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, deriveGameSeeds } from "@gi-tcg/core"
import { PLAN_BATCH_CONFIG_KEYS, aggregateTraceSummaries } from "./batch-runner.js"
import { formatReflectPerMethodLine } from "./cli/modules.js"
import type { PlanTraceSummary } from "./trace.js"
import type { PlanTraceFile } from "./trace.js"

type Counts = PlanTraceSummary["decisionCounts"]

/** 合成 trace：entries 为空（聚合只读 summary），summary 由参数给出 */
function traceOf(decisionCounts: Counts, over: Partial<PlanTraceSummary> = {}): PlanTraceFile {
  const total = decisionCounts.total
  const ruleMatched = decisionCounts.ruleMatched
  const selectCard = decisionCounts.selectCard ?? 0
  const evaluable = total - selectCard
  return {
    version: "PlanTraceV1",
    planId: "p1",
    parentPlanId: null,
    seed: 1,
    deckCodes: null,
    side: 0,
    opponentPolicy: "baseline",
    entries: [],
    summary: {
      result: "win",
      rounds: 3,
      decisionCounts,
      coverage: evaluable > 0 ? ruleMatched / evaluable : 0,
      ...(selectCard > 0 ? { coverageAllDecisions: total > 0 ? ruleMatched / total : 0 } : {}),
      perMethod: {
        action: { total: total - selectCard, ruleMatched, fallback: decisionCounts.fallback },
        ...(selectCard > 0 ? { selectCard: { total: selectCard, ruleMatched: 0, fallback: selectCard } } : {}),
      },
      perRuleHits: {},
      perRuleThenMiss: {},
      perRuleThenMissAvailability: {},
      perRuleThenMissPreviewFiltered: {},
      perRuleThenMissDisabled: {},
      ...over,
    },
  }
}

const agg = (traces: PlanTraceFile[]) => aggregateTraceSummaries(traces, {
  planId: "p1", games: traces.length, seedBase: 9000, gameVersion: CURRENT_VERSION,
})

describe("aggregateTraceSummaries × P1-4 读数口径", () => {
  it("新产物：fallbackRate 分母剔除 selectCard，增量键齐全", () => {
    // 局 1：total 10（action 8：命中 5 / 兜底 3）+ selectCard 2；局 2：total 6（action 5：命中 4 / 兜底 1）+ selectCard 1
    const s = agg([
      traceOf({ total: 10, ruleMatched: 5, fallback: 3, selectCard: 2 }),
      traceOf({ total: 6, ruleMatched: 4, fallback: 1, selectCard: 1 }),
    ])
    expect(s.games).toBe(2)
    // 分子 = 3+1；分母 = (10+6) − (2+1) = 13 ⇒ 4/13（旧公式 4/16 会被恒兜底的代选点稀释）
    expect(s.fallbackRate).toBeCloseTo(4 / 13)
    expect(s.selectCardDecisions).toBe(3)
    expect(s.perMethod).toEqual({
      action: { total: 13, ruleMatched: 9, fallback: 4 },
      selectCard: { total: 3, ruleMatched: 0, fallback: 3 },
    })
    expect(s.perGame[0].selectCard).toBe(2)
    expect(s.perGame[1].selectCard).toBe(1)
    // 逐局 coverage 直接搬运（trace 侧已是新分母口径）
    expect(s.avgCoverage).toBeCloseTo((5 / 8 + 4 / 5) / 2)
  })

  it("旧产物（summary 无新键）：数值与旧公式逐字节一致，且不落任何 P1-4 新键", () => {
    const legacy = traceOf({ total: 10, ruleMatched: 5, fallback: 5 })
    // 模拟旧产物：decisionCounts 无 selectCard、summary 无 coverageAllDecisions
    delete legacy.summary.perMethod.selectCard
    const second = traceOf({ total: 6, ruleMatched: 2, fallback: 4 })
    delete second.summary.perMethod.selectCard
    const s = agg([legacy, second])

    expect(s.fallbackRate).toBeCloseTo(9 / 16) // 旧公式 fallback / total
    expect("selectCardDecisions" in s).toBe(false)
    expect(s.perGame.every((g) => !("selectCard" in g))).toBe(true)
    // perMethod 仍然聚合（旧 trace 也有 perMethod；形状不变）
    expect(s.perMethod).toEqual({ action: { total: 16, ruleMatched: 7, fallback: 9 } })
    expect(Object.keys(s.perGame[0])).toEqual(["gameDir", "seed", "planSide", "winner", "rounds", "coverage", "ruleMatched", "fallback", "total"])
  })

  it("边界「全 selectCard 局」：分母 0 ⇒ fallbackRate=0（不除零）", () => {
    const s = agg([traceOf({ total: 3, ruleMatched: 0, fallback: 0, selectCard: 3 })])
    expect(s.fallbackRate).toBe(0)
    expect(s.selectCardDecisions).toBe(3)
    expect(s.avgCoverage).toBe(0)
  })

  it("perMethod 为空（旧到没有该键的产物）：不落 perMethod 键，其余读数不变", () => {
    const t = traceOf({ total: 4, ruleMatched: 1, fallback: 3 })
    t.summary.perMethod = {}
    const s = agg([t])
    expect("perMethod" in s).toBe(false)
    expect(s.fallbackRate).toBeCloseTo(0.75)
  })

  it("批跑 summary → 反思 per-method 行（P1-4 链路连通：trace 口径 → 聚合键 → prompt 文本）", () => {
    const s = agg([
      traceOf({ total: 10, ruleMatched: 5, fallback: 3, selectCard: 2 }),
      traceOf({ total: 6, ruleMatched: 4, fallback: 1, selectCard: 1 }),
    ])
    const line = formatReflectPerMethodLine({ perMethod: s.perMethod, selectCardDecisions: s.selectCardDecisions })
    expect(line).toContain("Per-method breakdown (decisions/fallback): action:13/4 selectCard:3/3")
    expect(line).toContain("16 − 3 = 13 rule-evaluable decision points")
    expect(line).toContain("does not sum to the coverage/fallback figures above")
  })
})

/**
 * P1-5（2026-09-20）消费侧聚合：`perRuleThenMissDisabled` 与 availability 走同一聚合路径
 * （逐局求和、恒落键），且**只作细分展示**——派生 constraint 减除式仍只用 availability /
 * preview-filtered，删掉 disabled 键所得读数必须逐字节同值（双重扣减是错误）。
 */
describe("aggregateTraceSummaries × P1-5 perRuleThenMissDisabled", () => {
  it("与 availability 同路径聚合（逐局求和、恒落键）；旧产物缺键 → 空映射不伪造计数", () => {
    const s = agg([
      traceOf({ total: 4, ruleMatched: 1, fallback: 3 }, {
        perRuleThenMiss: { "global:1": 2, "global:2": 1 },
        perRuleThenMissAvailability: { "global:1": 2, "global:2": 1 },
        perRuleThenMissDisabled: { "global:1": 1 },
      }),
      traceOf({ total: 2, ruleMatched: 1, fallback: 1 }, {
        perRuleThenMiss: { "global:1": 1 },
        perRuleThenMissAvailability: { "global:1": 1 },
        perRuleThenMissDisabled: { "global:1": 1 },
      }),
    ])
    expect(s.perRuleThenMissDisabled).toEqual({ "global:1": 2 })
    // 落键纪律与两个既有子集同形：永远有键（此处非空）
    expect(Object.keys(s)).toContain("perRuleThenMissDisabled")

    // 旧产物（2026-09-20 之前落盘）：summary 无该键 ⇒ 聚合为 {}，不推断成 availability 计数
    const legacy = traceOf({ total: 2, ruleMatched: 1, fallback: 1 }, {
      perRuleThenMiss: { "global:5": 1 },
      perRuleThenMissAvailability: { "global:5": 1 },
    })
    delete legacy.summary.perRuleThenMissDisabled
    const s2 = agg([legacy])
    expect(s2.perRuleThenMissDisabled).toEqual({})
    expect(s2.perRuleThenMissAvailability).toEqual({ "global:5": 1 })
  })

  it("constraint 不变量：删掉 disabled 键不改聚合侧减除式读数（逐字节同值）", () => {
    const withDisabled = traceOf({ total: 3, ruleMatched: 0, fallback: 3 }, {
      perRuleThenMiss: { "global:1": 1, "global:2": 1 },
      perRuleThenMissAvailability: { "global:1": 1, "global:2": 1 },
      perRuleThenMissDisabled: { "global:1": 1 },
    })
    const withoutDisabled = traceOf({ total: 3, ruleMatched: 0, fallback: 3 }, {
      perRuleThenMiss: { "global:1": 1, "global:2": 1 },
      perRuleThenMissAvailability: { "global:1": 1, "global:2": 1 },
    })
    delete withoutDisabled.summary.perRuleThenMissDisabled
    const a = agg([withDisabled])
    const b = agg([withoutDisabled])
    /** 既有减除式（only availability / previewFiltered）——disabled 不进这里 */
    const constraintOf = (s: typeof a): Record<string, number> => Object.fromEntries(
      Object.entries(s.perRuleThenMiss).map(([k, v]) => [
        k,
        Math.max(0, v - (s.perRuleThenMissAvailability[k] ?? 0) - (s.perRuleThenMissPreviewFiltered[k] ?? 0)),
      ]),
    )
    expect(a.perRuleThenMissDisabled).toEqual({ "global:1": 1 })
    expect(b.perRuleThenMissDisabled).toEqual({})
    expect(a.perRuleThenMiss).toEqual(b.perRuleThenMiss)
    expect(a.perRuleThenMissAvailability).toEqual(b.perRuleThenMissAvailability)
    expect(constraintOf(a)).toEqual(constraintOf(b))
    expect(constraintOf(a)).toEqual({ "global:1": 0, "global:2": 0 })
  })
})

describe("aggregateTraceSummaries × perRuleThenMissBudget", () => {
  it("沿 trace→batch 路径求和，非空才落键且不改变 constraint 输入", () => {
    const withBudget = traceOf({ total: 3, ruleMatched: 0, fallback: 3 }, {
      perRuleThenMiss: { "global:1": 2 },
      perRuleThenMissAvailability: { "global:1": 2 },
      perRuleThenMissBudget: { "global:1": 1 },
    })
    const second = traceOf({ total: 2, ruleMatched: 0, fallback: 2 }, {
      perRuleThenMissBudget: { "global:1": 2 },
    })
    const summary = agg([withBudget, second])
    expect(summary.perRuleThenMissBudget).toEqual({ "global:1": 3 })
    expect(summary.perRuleThenMiss).toEqual({ "global:1": 2 })
    expect(summary.perRuleThenMissAvailability).toEqual({ "global:1": 2 })

    const withoutBudget = agg([traceOf({ total: 1, ruleMatched: 0, fallback: 1 })])
    expect("perRuleThenMissBudget" in withoutBudget).toBe(false)
  })
})

/**
 * 2026-10-26 双口径批：`avgChoiceCoverage` / `choiceCoverageGames` / `noDecisionSpaceDecisions` /
 * `perGame.choiceCoverage` 的聚合口径（旧产物缺键 ⇒ 不落键、不推断）。
 */
describe("aggregateTraceSummaries × 双口径 choiceCoverage", () => {
  it("新产物：均值分母 = 贡献局数（null 不贡献）；noDecisionSpace 求和；perGame 搬运", () => {
    const s = agg([
      traceOf({ total: 10, ruleMatched: 5, fallback: 3, selectCard: 1, noDecisionSpace: 1 }, { choiceCoverage: 0.75 }),
      traceOf({ total: 6, ruleMatched: 4, fallback: 1 }, { choiceCoverage: 1 }),
      // 分母 0 的局：choiceCoverage = null ⇒ 不进均值，但 perGame 保留 null（可解释）
      traceOf({ total: 4, ruleMatched: 0, fallback: 0, selectCard: 4 }, { choiceCoverage: null }),
    ])
    expect(s.avgChoiceCoverage).toBeCloseTo((0.75 + 1) / 2)
    expect(s.choiceCoverageGames).toBe(2)
    expect(s.noDecisionSpaceDecisions).toBe(1)
    expect(s.perGame[0].choiceCoverage).toBe(0.75)
    expect(s.perGame[1].choiceCoverage).toBe(1)
    expect(s.perGame[2].choiceCoverage).toBeNull()
    expect(s.perGame[0].noDecisionSpace).toBe(1)
    expect("noDecisionSpace" in s.perGame[1]).toBe(false)
    // 历史口径不受影响（avgCoverage 仍按局均值）
    expect(s.avgCoverage).toBeCloseTo((5 / 9 + 4 / 6 + 0) / 3)
  })

  it("纯旧产物（无 choiceCoverage 键）：不落任何新键，数值与旧口径逐字节一致", () => {
    const legacy = traceOf({ total: 10, ruleMatched: 5, fallback: 5 })
    delete legacy.summary.perMethod.selectCard
    const s = agg([legacy])
    expect("avgChoiceCoverage" in s).toBe(false)
    expect("choiceCoverageGames" in s).toBe(false)
    expect("noDecisionSpaceDecisions" in s).toBe(false)
    expect("choiceCoverage" in s.perGame[0]).toBe(false)
    expect(s.avgCoverage).toBe(0.5)
    expect(s.fallbackRate).toBe(0.5)
  })

  it("新旧混合：均值只覆盖有真值的局（贡献局数显式给出），不拿旧局顶替", () => {
    const legacy = traceOf({ total: 10, ruleMatched: 5, fallback: 5 })
    delete legacy.summary.perMethod.selectCard
    const fresh = traceOf({ total: 4, ruleMatched: 3, fallback: 1 }, { choiceCoverage: 1 })
    const s = agg([legacy, fresh])
    expect(s.avgChoiceCoverage).toBe(1)
    expect(s.choiceCoverageGames).toBe(1)
    expect("choiceCoverage" in s.perGame[0]).toBe(false)
    expect(s.perGame[1].choiceCoverage).toBe(1)
  })
})

describe("aggregateTraceSummaries × 种子派生清单（deriveVersion / derivedSeeds）", () => {
  it("新 trace 透传到 summary 与 perGame；旧 trace 两键都不落", () => {
    const d1 = deriveGameSeeds(100)
    const d2 = deriveGameSeeds(101)
    const fresh = [
      { ...traceOf({ total: 2, ruleMatched: 1, fallback: 1 }), deriveVersion: d1.deriveVersion, derivedSeeds: d1 },
      { ...traceOf({ total: 2, ruleMatched: 0, fallback: 2 }), deriveVersion: d2.deriveVersion, derivedSeeds: d2 },
    ]
    const s = agg(fresh)
    expect(s.deriveVersion).toBe(d1.deriveVersion)
    expect(s.perGame[0].deriveVersion).toBe(d1.deriveVersion)
    expect(s.perGame[0].derivedSeeds).toEqual(d1)
    expect(s.perGame[1].derivedSeeds).toEqual(d2)
    // 旧产物（无新键）⇒ summary / perGame 都不落键（JSON 形状逐字节不变）
    const legacy = agg([traceOf({ total: 2, ruleMatched: 1, fallback: 1 })])
    expect(legacy).not.toHaveProperty("deriveVersion")
    expect(legacy.perGame[0]).not.toHaveProperty("deriveVersion")
    expect(legacy.perGame[0]).not.toHaveProperty("derivedSeeds")
  })
})

describe("F1 日志方案 E：config 键闭集", () => {
  it("captureActionRpcStates 是已知顶层键（不再走未知键 warning 通道）", () => {
    expect([...PLAN_BATCH_CONFIG_KEYS]).toContain("captureActionRpcStates")
    // 关闭 = 缺省：config 里没有该键时不得凭空打开
    expect([...PLAN_BATCH_CONFIG_KEYS].filter((key) => key === "captureActionRpcStates")).toHaveLength(1)
  })
})
