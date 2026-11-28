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
 * experiment-tier 单测（纯函数、零 IO、零对局）：
 *
 * 1. `--tier` 解析闭集；
 * 2. 四层成本：T0 零对局、T1 = unit×臂×2、T2 = unit×3×100、T3 = 模型臂×(T1+T2)；打印含 games/tokens；
 * 3. held-out 种子阶梯：对手之间不相交、与已用种子重叠即拒绝、对手数/局数口径固定；
 * 4. 前置闸：不得跳层（T1 未正向不得进 T2/T3、T2 未完成不得进 T3）、T0 静态层不跑对局、
 *    跨模型臂必须等单模型正向改写复现；
 * 5. 报告记录：预算 / 实测用量 / 前置 / 本层不跑的更高层。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "./seed-pools.js"
import {
  EXPERIMENT_T2_GAMES_PER_OPPONENT,
  EXPERIMENT_T2_OPPONENTS,
  EXPERIMENT_TIER_NOTES,
  EXPERIMENT_TIERS,
  allHeldoutSeedsOf,
  experimentTierBudgetLinesOf,
  experimentTierCostOf,
  experimentTierErrorsOf,
  experimentTierIndex,
  experimentTierLinesOf,
  experimentTierReportOf,
  heldoutSeedBaseOf,
  heldoutSeedErrorsOf,
  heldoutSeedLaddersOf,
  parseExperimentTierFlag,
  type ExperimentTierContext,
  type ExperimentTierCrossModelArm,
  type ExperimentTierUnitFacts,
} from "./experiment-tier.js"
import { seedLadderOf, seedOverlapOf } from "./opening-prereg.js"

const ARMS: ExperimentTierCrossModelArm[] = [
  { model: "model-a", tokensPerArm: 400_000 },
  { model: "model-b", tokensPerArm: 400_000 },
]

function fact(over: Partial<ExperimentTierUnitFacts> = {}): ExperimentTierUnitFacts {
  return {
    unitId: "A",
    t1Positive: true,
    t1Games: 16,
    t1Detail: "verdict=mechanism-shift flip=16/16 favourable=true · 16 配对",
    candidateFrozen: true,
    candidateDetail: "phase-freeze/A.json",
    t2Games: 0,
    t2Opponents: [],
    t2Detail: "未跑 held-out",
    singleModelPositiveReproduced: null,
    reproductionGames: 0,
    reproductionDetail: "没有确认期 T1 读数",
    ...over,
  }
}

function ctx(over: Partial<ExperimentTierContext> = {}): ExperimentTierContext {
  return {
    tier: "T1",
    stage: "verify",
    staticVerified: true,
    gamesPerArm: 16,
    t2: { declared: true, opponents: EXPERIMENT_T2_OPPONENTS, gamesPerOpponent: EXPERIMENT_T2_GAMES_PER_OPPONENT },
    crossModelArms: null,
    facts: [fact()],
    ...over,
  }
}

/** T2 已完成（每对手 100 局 × 3）的 unit 事实 */
function completedT2(over: Partial<ExperimentTierUnitFacts> = {}): ExperimentTierUnitFacts {
  return fact({
    t2Games: EXPERIMENT_T2_OPPONENTS * EXPERIMENT_T2_GAMES_PER_OPPONENT,
    t2Opponents: [
      { id: "O1", games: 100 },
      { id: "O2", games: 100 },
      { id: "O3", games: 100 },
    ],
    t2Detail: "逐对手 O1 100, O2 100, O3 100",
    singleModelPositiveReproduced: true,
    reproductionGames: 16,
    reproductionDetail: "确认期 T1 gate 通过 · 16 配对",
    ...over,
  })
}

describe("parseExperimentTierFlag / 层级序号", () => {
  it("接受 T0..T3，拒绝其它值", () => {
    for (const tier of EXPERIMENT_TIERS) expect(parseExperimentTierFlag(tier)).toBe(tier)
    expect(() => parseExperimentTierFlag("t1")).toThrow(/只接受 T0\|T1\|T2\|T3/)
    expect(() => parseExperimentTierFlag("T4")).toThrow(/只接受/)
  })

  it("序号顺序 = T0<T1<T2<T3", () => {
    expect(EXPERIMENT_TIERS.map(experimentTierIndex)).toEqual([0, 1, 2, 3])
  })
})

describe("四层成本（games / tokens 预算）", () => {
  it("T0 = 零对局、零 token", () => {
    const cost = experimentTierCostOf("T0", { unitCount: 2, gamesPerArm: 16 })
    expect(cost.games).toBe(0)
    expect(cost.tokens).toBe(0)
    expect(cost.source).toBe("static")
  })

  it("T1 = unit × 臂 × 2（evidence + candidate），token 未声明按 0 + undeclared", () => {
    const cost = experimentTierCostOf("T1", { unitCount: 2, gamesPerArm: 16 })
    expect(cost.games).toBe(64)
    expect(cost.tokens).toBe(0)
    expect(cost.undeclaredTokens).toBe(true)
    const declared = experimentTierCostOf("T1", { unitCount: 2, gamesPerArm: 16, declaredTokens: { T1: 120_000 } })
    expect(declared.tokens).toBe(120_000)
    expect(declared.undeclaredTokens).toBe(false)
  })

  it("T2 = unit × 3 对手 × 100 局", () => {
    const cost = experimentTierCostOf("T2", { unitCount: 2, gamesPerArm: 16 })
    expect(cost.games).toBe(2 * 3 * 100)
    expect(cost.basis).toContain("3 对手 × 100 局")
  })

  it("T3 = 每个模型臂复跑 T1+T2；跨对手复用 T2 读数；token = Σ tokensPerArm", () => {
    const cost = experimentTierCostOf("T3", { unitCount: 2, gamesPerArm: 16, crossModelArms: ARMS })
    expect(cost.games).toBe(2 * 2 * (16 * 2 + 300))
    expect(cost.tokens).toBe(800_000)
    expect(cost.basis).toContain("跨对手复用 T2 读数")
    const undeclared = experimentTierCostOf("T3", { unitCount: 2, gamesPerArm: 16, crossModelArms: [] })
    expect(undeclared.games).toBe(0)
    expect(undeclared.undeclaredTokens).toBe(true)
  })

  it("预算行打印四层的 games 与 tokens", () => {
    const lines = experimentTierBudgetLinesOf({ unitCount: 2, gamesPerArm: 16, crossModelArms: ARMS })
    expect(lines).toHaveLength(4)
    for (const tier of EXPERIMENT_TIERS) expect(lines.some((line) => line.startsWith(`[budget] ${tier}:`))).toBe(true)
    expect(lines[0]).toContain("0 games")
    expect(lines[1]).toContain("64 games")
    expect(lines[2]).toContain("600 games")
    expect(lines[3]).toContain("tokens")
  })
})

describe("held-out 种子阶梯", () => {
  const base = 972000

  it("每个对手一条 100 局阶梯，对手之间不相交", () => {
    const ladders = heldoutSeedLaddersOf({ seedBase: base, opponents: 3, gamesPerOpponent: 100 })
    expect(ladders).toHaveLength(3)
    expect(ladders[0]?.seeds[0]).toBe(base)
    expect(ladders[1]?.seedBase).toBe(heldoutSeedBaseOf(base, 1))
    expect(ladders[0]?.seeds).toHaveLength(100)
    expect(seedOverlapOf(ladders[0]?.seeds ?? [], ladders[1]?.seeds ?? [])).toEqual([])
    expect(new Set(allHeldoutSeedsOf({ seedBase: base, opponents: 3, gamesPerOpponent: 100 })).size).toBe(300)
  })

  it("与已用种子重叠即拒绝；阶梯口径非法即拒绝", () => {
    const used = seedLadderOf(970000, 16)
    expect(heldoutSeedErrorsOf({ seedBase: base, opponents: 3, gamesPerOpponent: 100, usedSeeds: used, usedLabel: "T1 阶梯" })).toEqual([])
    const overlap = heldoutSeedErrorsOf({
      seedBase: 970000,
      opponents: 3,
      gamesPerOpponent: 100,
      usedSeeds: used,
      usedLabel: "T1 阶梯",
    })
    expect(overlap.join("\n")).toContain("重叠")
    expect(overlap.join("\n")).toContain("新阶梯")
    expect(heldoutSeedErrorsOf({ seedBase: 1, opponents: 3, gamesPerOpponent: 100, usedSeeds: [], usedLabel: "x" }).join("\n")).toContain("100 的倍数")
    expect(heldoutSeedErrorsOf({ seedBase: base, opponents: 2, gamesPerOpponent: 100, usedSeeds: [], usedLabel: "x" }).join("\n")).toContain("对手数")
    expect(heldoutSeedErrorsOf({ seedBase: base, opponents: 3, gamesPerOpponent: 16, usedSeeds: [], usedLabel: "x" }).join("\n")).toContain("每对手局数")
  })
})

describe("前置闸（不得跳层）", () => {
  it("T1：静态层通过即可", () => {
    expect(experimentTierErrorsOf(ctx())).toEqual([])
  })

  it("T0 运对局即拒绝；静态层未通过拒绝所有更高层", () => {
    expect(experimentTierErrorsOf(ctx({ tier: "T0", stage: "run" })).join("\n")).toContain("T0 是单测/静态层")
    expect(experimentTierErrorsOf(ctx({ tier: "T1", staticVerified: false })).join("\n")).toContain("T0 静态层未通过")
  })

  it("T2：T1 未正向 / 候选未冻结 / held-out 未声明都拒绝（点名不得跳层）", () => {
    expect(experimentTierErrorsOf(ctx({ tier: "T2" }))).toEqual([])
    const negative = experimentTierErrorsOf(ctx({ tier: "T2", facts: [fact({ t1Positive: false })] }))
    expect(negative.join("\n")).toContain("拒绝进入 T2")
    expect(negative.join("\n")).toContain("不得跳层")
    const notRun = experimentTierErrorsOf(ctx({ tier: "T2", facts: [fact({ t1Positive: null })] }))
    expect(notRun.join("\n")).toContain("T1 正向")
    const unfrozen = experimentTierErrorsOf(ctx({ tier: "T2", facts: [fact({ candidateFrozen: false })] }))
    expect(unfrozen.join("\n")).toContain("候选已冻结")
    const undeclared = experimentTierErrorsOf(ctx({
      tier: "T2",
      t2: { declared: false, opponents: 0, gamesPerOpponent: 0 },
    }))
    expect(undeclared.join("\n")).toContain("held-out 对手集声明")
  })

  it("T3：T1 正向但 T2 未完成 → 拒绝；跨模型臂要等单模型复现", () => {
    const skipped = experimentTierErrorsOf(ctx({ tier: "T3", crossModelArms: ARMS, facts: [fact({ t2Games: 0 })] }))
    expect(skipped.join("\n")).toContain("T2 held-out 完成")
    expect(skipped.join("\n")).toContain("不得跳层")
    const reproduced = experimentTierErrorsOf(ctx({ tier: "T3", crossModelArms: ARMS, facts: [completedT2()] }))
    expect(reproduced).toEqual([])
    const notReproduced = experimentTierErrorsOf(ctx({
      tier: "T3",
      crossModelArms: ARMS,
      facts: [completedT2({ singleModelPositiveReproduced: null })],
    }))
    expect(notReproduced.join("\n")).toContain("单模型正向改写已复现")
    expect(notReproduced.join("\n")).toContain(EXPERIMENT_TIER_NOTES.crossModel)
    const noArms = experimentTierErrorsOf(ctx({ tier: "T3", crossModelArms: [], facts: [completedT2()] }))
    expect(noArms.join("\n")).toContain("跨模型臂声明")
    const badTokens = experimentTierErrorsOf(ctx({
      tier: "T3",
      crossModelArms: [{ model: "m", tokensPerArm: Number.NaN }],
      facts: [completedT2()],
    }))
    expect(badTokens.join("\n")).toContain("tokensPerArm")
  })

  it("T1 样本不足（gate 通过但只跑 8 局）→ T2/T3 拒绝，且前置文案点名样本缺口", () => {
    const eight = fact({ t1Games: 8, t1Detail: "verdict=mechanism-shift flip=8/8 favourable=true · 8 配对" })
    const t2 = experimentTierErrorsOf(ctx({ tier: "T2", facts: [eight] }))
    expect(t2.join("\n")).toContain("样本不足")
    expect(t2.join("\n")).toContain("8/16")
    expect(t2.join("\n")).toContain("拒绝进入 T2")
    const t3 = experimentTierErrorsOf(ctx({
      tier: "T3",
      crossModelArms: ARMS,
      facts: [completedT2({ t1Games: 8, t1Detail: "gate 通过 · 8 配对" })],
    }))
    expect(t3.join("\n")).toContain("拒绝进入 T3")
    expect(t3.join("\n")).toContain("样本不足")
    // 样本达标（= 预注册 16）才放行
    expect(experimentTierErrorsOf(ctx({ tier: "T2", facts: [fact()] }))).toEqual([])
  })

  it("T2 完成必须恰好 3 对手各 100 局：1×300 / 6×50 / totals-only 都拒绝", () => {
    const cases: [string, ExperimentTierUnitFacts, string][] = [
      ["1×300", completedT2({ t2Opponents: [{ id: "O1", games: 300 }] }), "恰好 3 个"],
      ["6×50", completedT2({
        t2Opponents: [
          { id: "O1", games: 50 }, { id: "O2", games: 50 }, { id: "O3", games: 50 },
          { id: "O4", games: 50 }, { id: "O5", games: 50 }, { id: "O6", games: 50 },
        ],
      }), "恰好 3 个"],
      ["3×50（合计 150）", completedT2({
        t2Games: 150,
        t2Opponents: [{ id: "O1", games: 50 }, { id: "O2", games: 50 }, { id: "O3", games: 50 }],
      }), "各 100 局"],
      ["totals-only（300 但无逐对手）", completedT2({ t2Opponents: [] }), "totals-only 不算完成"],
    ]
    for (const [label, facts, expected] of cases) {
      const errors = experimentTierErrorsOf(ctx({ tier: "T3", crossModelArms: ARMS, facts: [facts] }))
      expect(errors.join("\n"), label).toContain("T2 held-out 完成")
      expect(errors.join("\n"), label).toContain(expected)
    }
    const ok = experimentTierErrorsOf(ctx({ tier: "T3", crossModelArms: ARMS, facts: [completedT2()] }))
    expect(ok).toEqual([])
  })

  it("确认期复现同样要样本达标（gate 通过但只有 8 配对 → 拒绝跨模型）", () => {
    const errors = experimentTierErrorsOf(ctx({
      tier: "T3",
      crossModelArms: ARMS,
      facts: [completedT2({ reproductionGames: 8, reproductionDetail: "确认期 T1 gate=true · 8 配对" })],
    }))
    expect(errors.join("\n")).toContain("单模型正向改写已复现")
    expect(errors.join("\n")).toContain("8/16")
    expect(errors.join("\n")).toContain("样本不足")
    expect(experimentTierErrorsOf(ctx({
      tier: "T3",
      crossModelArms: ARMS,
      facts: [completedT2()],
    }))).toEqual([])
  })

  it("T3 但在 T1 就未正向 → 拒绝（不因目标层更高而放行）", () => {
    const errors = experimentTierErrorsOf(ctx({
      tier: "T3",      crossModelArms: ARMS,
      facts: [fact({ t1Positive: false, t2Games: 300, singleModelPositiveReproduced: true })],
    }))
    expect(errors.join("\n")).toContain("拒绝进入 T3")
    expect(errors.join("\n")).toContain("T1 正向")
  })
})

describe("报告记录：本层预算与实测用量", () => {
  it("记录预算、实测用量、前置与本层不跑的更高层", () => {
    const report = experimentTierReportOf(
      ctx({ tier: "T2", facts: [fact(), fact({ unitId: "B" })] }),
      { games: 600 },
    )
    expect(report.tier).toBe("T2")
    expect(report.budget.games).toBe(600)
    expect(report.used.games).toBe(600)
    expect(report.used.llmSessions).toBe(0)
    expect(report.used.tokensSource).toBe("measured")
    expect(report.notRunHere).toEqual(["T3"])
    expect(report.prerequisites.every((prerequisite) => prerequisite.satisfied)).toBe(true)
    expect(report.notes).toEqual([
      EXPERIMENT_TIER_NOTES.noSkip,
      EXPERIMENT_TIER_NOTES.crossModel,
      EXPERIMENT_TIER_NOTES.cost,
    ])
  })

  it("T0/T1/T3 的 notRunHere 逐个收窄", () => {
    expect(experimentTierReportOf(ctx({ tier: "T0" })).notRunHere).toEqual(["T1", "T2", "T3"])
    expect(experimentTierReportOf(ctx({ tier: "T1" })).notRunHere).toEqual(["T2", "T3"])
    expect(experimentTierReportOf(ctx({
      tier: "T3",
      crossModelArms: ARMS,
      facts: [completedT2()],
    })).notRunHere).toEqual([])
  })

  it("多行文案含 budget 与 used 两行，前置逐条 PASS/FAIL", () => {
    const lines = experimentTierLinesOf(experimentTierReportOf(ctx({ tier: "T2", facts: [fact({ t1Positive: false })] })))
    expect(lines.some((line) => line.startsWith("[budget] T2:"))).toBe(true)
    expect(lines.some((line) => line.startsWith("used: 0 games"))).toBe(true)
    expect(lines.some((line) => line.includes("prerequisite FAIL [T1]"))).toBe(true)
  })
})

describe("seed-pools 启用时的预留审计（实际调用，不是只导出）", () => {
  const HELDOUT_BASE = 880000
  const seedPools: SeedPoolsV1 = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: "2026-11-03T00:00:00.000Z",
    pools: [
      {
        id: "E1",
        role: "evidence",
        round: 1,
        rawSeeds: [HELDOUT_BASE],
        derivedSeeds: [deriveGameSeeds(HELDOUT_BASE)],
        visibleArtifacts: [],
      },
    ],
    rotation: [],
  }

  it("T2 held-out 阶梯与池 raw seed 重叠 ⇒ experimentTierErrorsOf 直接报错", () => {
    const errors = experimentTierErrorsOf(ctx({ tier: "T2", seedPools, heldoutSeedBase: HELDOUT_BASE }))
    expect(errors.join("\n")).toMatch(/预留种子冲突/)
    expect(errors.join("\n")).toMatch(/experiment-tier:T2-heldout/)
    expect(errors.join("\n")).toMatch(/E1/)
  })

  it("旧输入不传 seedPools / seedBase ⇒ 不加预留审计", () => {
    const errors = experimentTierErrorsOf(ctx({ tier: "T2" }))
    expect(errors.join("\n")).not.toMatch(/预留种子冲突/)
  })
})
