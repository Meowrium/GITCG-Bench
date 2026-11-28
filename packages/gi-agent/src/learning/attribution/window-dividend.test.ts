// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L1 窗口层纯函数单测：Möbius 二阶红利 / 配对差分 CI / n-a 判定 /
 * 联盟规划与行动对选取 / 报告汇总。
 *
 * 不碰引擎（全部合成样本），与 `window-slices.test.ts` 的切片器分开。
 */

import { describe, expect, it } from "vitest"

import {
  adjacentPairs,
  buildWindowDividendReport,
  ciCrossesZero,
  coalitionKey,
  pairedBootstrapCi95,
  planCoalitions,
  secondOrderDividend,
  selectPairs,
  signTestP,
  singleReading,
  type CoalitionSample,
} from "./window-dividend.js"
import type { PotentialEstimateV1 } from "./types.js"

function phi(winRate: number, ci: [number, number] = [winRate - 0.1, winRate + 0.1]): PotentialEstimateV1 {
  return {
    schema_version: "potential.v1",
    state_ref: "test#0",
    perspective: 0,
    ref_policy: "baseline-policy",
    rollouts: 16,
    paired_seed_set: "unit",
    win_rate: winRate,
    ci95: ci,
    wins: Math.round(winRate * 16),
    losses: 16 - Math.round(winRate * 16),
    draws: 0,
  }
}

function sample(steps: number[], winRate: number, perSeed?: number[]): CoalitionSample {
  return {
    steps,
    phi: phi(winRate),
    perSeed,
    forcing: { applied: 0, total: 0, misses: {} },
  }
}

describe("coalitionKey / planCoalitions", () => {
  it("联盟键按升序且空联盟为 ∅", () => {
    expect(coalitionKey([])).toBe("∅")
    expect(coalitionKey([2, 0])).toBe("0,2")
  })

  it("默认规划 = ∅ + 全部单点 + 全部对", () => {
    const coalitions = planCoalitions([0, 1, 2])
    expect(coalitions).toEqual([[], [0], [1], [2], [0, 1], [0, 2], [1, 2]])
  })

  it("pairSelector 可裁剪行动对", () => {
    const coalitions = planCoalitions([0, 1, 2, 3], () => adjacentPairs([0, 1, 2, 3]))
    expect(coalitions).toEqual([
      [],
      [0],
      [1],
      [2],
      [3],
      [0, 1],
      [1, 2],
      [2, 3],
    ])
  })
})

describe("selectPairs（机械选取，不看读数）", () => {
  it("distance 模式按 (步距, 起点) 升序，maxPairs 截断", () => {
    const picked = selectPairs([0, 1, 2, 3], "distance", 4)
    expect(picked).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
      [0, 2],
    ])
  })

  it("adjacent 模式只留步距 1", () => {
    expect(selectPairs([0, 1, 2, 3], "adjacent", 0)).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ])
  })

  it("maxPairs=0 表示不截断", () => {
    expect(selectPairs([0, 1, 2], "distance", 0)).toHaveLength(3)
  })
})

describe("pairedBootstrapCi95 / ciCrossesZero", () => {
  it("常数序列的 CI 收敛到该常数", () => {
    const ci = pairedBootstrapCi95([0.2, 0.2, 0.2, 0.2], { iterations: 200, seedKey: "t" })
    expect(ci[0]).toBeCloseTo(0.2, 10)
    expect(ci[1]).toBeCloseTo(0.2, 10)
  })

  it("CI 跨 0 判 n/a", () => {
    expect(ciCrossesZero([-0.1, 0.1])).toBe(true)
    expect(ciCrossesZero([0.05, 0.2])).toBe(false)
    expect(ciCrossesZero([-0.2, -0.05])).toBe(false)
  })

  it("空样本返回 [0,0]", () => {
    expect(pairedBootstrapCi95([])).toEqual([0, 0])
  })
})

describe("signTestP（符号一致性精确检验）", () => {
  it("K=16 的临界值：≥12 同向显著，11 不显著", () => {
    expect(signTestP(12, 16)).toBeLessThan(0.05)
    expect(signTestP(11, 16)).toBeGreaterThan(0.05)
    expect(signTestP(16, 16)).toBeCloseTo(1 / 65536, 10)
    expect(signTestP(0, 0)).toBe(1)
  })

  it("K=8 需要 7/8 同向（保守）", () => {
    expect(signTestP(7, 8)).toBeLessThan(0.05)
    expect(signTestP(6, 8)).toBeGreaterThan(0.05)
  })
})

describe("secondOrderDividend", () => {
  const perSeedOf = (base: number, jitter: number[]): number[] =>
    jitter.map((j) => Math.min(1, Math.max(0, base + j)))

  it("逐种子配对差分 = v(ij) − v(i) − v(j) + v(∅)", () => {
    // 构造：i 单独无影响，j 单独无影响，但两者一起 +1 每种子
    const empty = sample([], 0.5, [0, 1, 0, 1])
    const iValue = sample([0], 0.5, [0, 1, 0, 1])
    const jValue = sample([1], 0.5, [0, 1, 0, 1])
    const pairValue = sample([0, 1], 0.5, [1, 1, 1, 1])
    const reading = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: empty,
      iValue,
      jValue,
      pairValue,
      bootstrapIterations: 300,
    })
    // 逐种子 dividend = [1,0,1,0] ⇒ 均值 0.5（样本量小 ⇒ CI 可能跨 0）
    expect(reading.dividend).toBeCloseTo(0.5, 10)
    expect(reading.steps).toEqual([0, 1])
    expect(reading.coalitions).toHaveLength(4)
    expect(reading.forcing_complete).toBe(true)
  })

  it("正显著 ⇒ synergy；负显著 ⇒ interference", () => {
    const n = 16
    const zeros = new Array(n).fill(0)
    const empty = sample([], 0.5, zeros)
    const iValue = sample([0], 0.5, zeros)
    const jValue = sample([1], 0.5, zeros)
    const positive = sample([0, 1], 0.5, new Array(n).fill(1))
    const synergy = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: empty,
      iValue,
      jValue,
      pairValue: positive,
      bootstrapIterations: 200,
    })
    expect(synergy.dividend).toBeCloseTo(1, 10)
    expect(synergy.is_na).toBe(false)
    expect(synergy.verdict).toBe("synergy")

    const negative = sample([0, 1], 0.5, zeros)
    const emptyWins = sample([], 0.5, new Array(n).fill(1))
    const interference = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: emptyWins,
      iValue: sample([0], 0.5, new Array(n).fill(1)),
      jValue: sample([1], 0.5, new Array(n).fill(1)),
      pairValue: negative,
      bootstrapIterations: 200,
    })
    expect(interference.dividend).toBeCloseTo(-1, 10)
    expect(interference.verdict).toBe("interference")
  })

  it("无逐种子序列 ⇒ 回落 win_rate 差 + RSS CI（并照常判 n/a）", () => {
    const reading = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: sample([], 0.5),
      iValue: sample([0], 0.6),
      jValue: sample([1], 0.6),
      pairValue: sample([0, 1], 0.8),
    })
    expect(reading.dividend).toBeCloseTo(0.1, 10)
    expect(reading.is_na).toBe(true)
    expect(reading.verdict).toBe("n/a")
  })

  it("样本退化（全体种子同向）时 CI 零宽，但符号闸给出稳健判读", () => {
    const n = 16
    const zeros = new Array(n).fill(0)
    const reading = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: sample([], 0.5, zeros),
      iValue: sample([0], 0.5, zeros),
      jValue: sample([1], 0.5, zeros),
      pairValue: sample([0, 1], 0.5, new Array(n).fill(1)),
      bootstrapIterations: 200,
    })
    expect(reading.dividend_ci95[0]).toBeCloseTo(reading.dividend_ci95[1], 10)
    expect(reading.sign_gate).not.toBeNull()
    expect(reading.sign_gate!.agree).toBe(16)
    expect(reading.sign_gate!.nonzero).toBe(16)
    expect(reading.sign_gate!.pass).toBe(true)
    expect(reading.verdict_strict).toBe(reading.verdict)
    expect(reading.na_reason).toBeNull()
  })

  it("CI 排除 0 但方向不一致（符号闸失败）⇒ 严格判 n/a", () => {
    // 逐种子差分 = 9×(+1) + 3×(−0.5) + 4×0：均值 +0.47（bootstrap CI 不跨 0），
    // 但非零样本 12 个里只有 9 个同向 ⇒ 精确符号检验 p≈0.073 > 0.05 ⇒ 严格判 n/a
    const perSeed = [
      1, 1, 1, 1, 1, 1, 1, 1, 1, -0.5, -0.5, -0.5, 0, 0, 0, 0,
    ]
    const reading = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: sample([], 0.5, new Array(16).fill(0)),
      iValue: sample([0], 0.5, new Array(16).fill(0)),
      jValue: sample([1], 0.5, new Array(16).fill(0)),
      pairValue: sample([0, 1], 0.5, perSeed),
      bootstrapIterations: 500,
    })
    expect(reading.dividend).toBeGreaterThan(0)
    expect(reading.is_na).toBe(false)
    expect(reading.sign_gate!.agree).toBe(9)
    expect(reading.sign_gate!.nonzero).toBe(12)
    expect(reading.sign_gate!.pass).toBe(false)
    expect(reading.verdict_strict).toBe("n/a")
    expect(reading.na_reason).toBe("sign_gate")
  })

  it("强制未全中 ⇒ forcing_complete=false", () => {
    const withMiss: CoalitionSample = {
      steps: [0, 1],
      phi: phi(0.5),
      perSeed: [1, 0],
      forcing: { applied: 1, total: 2, misses: { not_in_candidates: 1 } },
    }
    const reading = secondOrderDividend({
      i: 0,
      j: 1,
      emptyValue: sample([], 0.5, [0, 0]),
      iValue: sample([0], 0.5, [0, 0]),
      jValue: sample([1], 0.5, [0, 0]),
      pairValue: withMiss,
      bootstrapIterations: 100,
    })
    expect(reading.forcing_complete).toBe(false)
  })
})

describe("singleReading", () => {
  it("逐种子差分 = v({i}) − v(∅)", () => {
    const reading = singleReading({
      stepIndex: 3,
      identity: "playCard#332004",
      emptyValue: sample([], 0.5, [0, 0, 1, 1]),
      value: sample([3], 0.5, [1, 1, 1, 1]),
      bootstrapIterations: 200,
    })
    expect(reading.step_index).toBe(3)
    expect(reading.delta_phi).toBeCloseTo(0.5, 10)
    expect(reading.identity).toBe("playCard#332004")
    expect(typeof reading.is_na).toBe("boolean")
  })
})

describe("buildWindowDividendReport", () => {
  it("汇总计数 / n/a 比例 / 强制命中率", () => {
    const report = buildWindowDividendReport({
      gameId: "game-9999",
      refPolicy: "baseline-policy",
      pairedSeedSet: "unit",
      rolloutsPerValue: 16,
      seedBatchSize: 4,
      bootstrapIterations: 1000,
      timeoutMs: 45000,
      elapsedMs: 1234,
      windows: [
        {
          window_id: "game-9999:r1:s0",
          round: 1,
          side: 0,
          step_count: 2,
          included_steps: [0, 1],
          step_identities: ["declareEnd", "declareEnd"],
          baseline_phi: phi(0.5),
          singles: [
            {
              step_index: 0,
              identity: "declareEnd",
              delta_phi: 0.1,
              delta_phi_ci95: [0.05, 0.15],
              is_na: false,
            },
          ],
          pairs: [
            {
              steps: [0, 1],
              dividend: 0.2,
              dividend_ci95: [0.1, 0.3],
              is_na: false,
              verdict: "synergy",
              coalitions: [
                { steps: [], phi: phi(0.5), forcing: { applied: 0, total: 0, misses: {} } },
                { steps: [0], phi: phi(0.6), forcing: { applied: 16, total: 16, misses: {} } },
                { steps: [1], phi: phi(0.6), forcing: { applied: 16, total: 16, misses: {} } },
                {
                  steps: [0, 1],
                  phi: phi(0.9),
                  forcing: { applied: 30, total: 32, misses: { not_in_candidates: 2 } },
                },
              ],
              forcing_complete: false,
            },
          ],
          notes: [],
        },
      ],
      warnings: [],
    })
    expect(report.schema_version).toBe("window_dividend.v1")
    expect(report.totals.windows).toBe(1)
    expect(report.totals.pairs_evaluated).toBe(1)
    expect(report.totals.pairs_na).toBe(0)
    expect(report.totals.synergy_count).toBe(1)
    // 联盟值 = ∅ ∪ 单点 ∪ 已选对（低阶联盟被各对共享，只估一次）
    expect(report.totals.coalition_values).toBe(1 + 1 + 1)
    expect(report.totals.forcing_applied).toBe(16 + 16 + 30)
    expect(report.totals.forcing_total).toBe(16 + 16 + 32)
    expect(report.guardrails.forcing_hit_rate).toBeCloseTo(62 / 64, 10)
    expect(report.order).toBe(2)
  })
})
