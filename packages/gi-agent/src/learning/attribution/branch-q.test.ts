// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { describe, expect, it } from "vitest"
import {
  buildBranchQReport,
  chooseEvaluatedIndices,
  regretCi95,
  verdictOf,
} from "./branch-q.js"
import type { BranchQCandidateV1, PotentialEstimateV1 } from "./types.js"

function fakePhi(winRate: number, ciHalf = 0.05): PotentialEstimateV1 {
  return {
    schema_version: "potential.v1",
    state_ref: "g#0#c0",
    perspective: 0,
    ref_policy: "baseline-policy",
    rollouts: 32,
    paired_seed_set: "t",
    win_rate: winRate,
    ci95: [winRate - ciHalf, winRate + ciHalf],
    wins: Math.round(winRate * 32),
    losses: Math.round((1 - winRate) * 32),
    draws: 0,
  }
}

function fakeCandidate(index: number, phi: number, marks: Partial<BranchQCandidateV1> = {}): BranchQCandidateV1 {
  return {
    action_index: index,
    action_type: "useSkill",
    skill_definition_id: 10000 + index,
    card_definition_id: null,
    character_definition_id: null,
    phi: fakePhi(phi),
    is_actual: false,
    is_policy_choice: false,
    policy_rank: index + 1,
    ...marks,
  }
}

describe("chooseEvaluatedIndices", () => {
  it("候选数 ≤ 上限 ⇒ 全评", () => {
    expect(chooseEvaluatedIndices({
      legalActionCount: 5, rankedOrder: [2, 0, 1, 3, 4], actualActionIndex: 3, maxCandidates: 16,
    })).toEqual([0, 1, 2, 3, 4])
  })
  it("截断按策略排名取 top，实际行动必含（挤掉末位）", () => {
    const picked = chooseEvaluatedIndices({
      legalActionCount: 10, rankedOrder: [5, 3, 8, 1, 0, 2, 4, 6, 7, 9], actualActionIndex: 9, maxCandidates: 4,
    })
    expect(picked).toContain(9)
    expect(picked).toHaveLength(4)
    expect(picked.slice(0, 3)).toEqual([3, 5, 8])
  })
  it("实际已在 top 内不重复占位", () => {
    const picked = chooseEvaluatedIndices({
      legalActionCount: 10, rankedOrder: [5, 3, 8, 1], actualActionIndex: 3, maxCandidates: 4,
    })
    expect(picked).toEqual([1, 3, 5, 8])
  })
})

describe("regretCi95 / verdictOf", () => {
  it("regret = best − actual，CI 为 root-sum-square", () => {
    const ci = regretCi95(fakePhi(0.7, 0.04), fakePhi(0.5, 0.03))
    const half = Math.sqrt(0.04 ** 2 + 0.03 ** 2)
    expect(ci[0]).toBeCloseTo(0.2 - half, 6)
    expect(ci[1]).toBeCloseTo(0.2 + half, 6)
  })
  it("verdict：实际最优 / 噪声内 / 显著失误", () => {
    expect(verdictOf(0, [0, 0])).toBe("best")
    expect(verdictOf(0.1, [-0.05, 0.25])).toBe("ok")
    expect(verdictOf(0.2, [0.05, 0.35])).toBe("blunder")
    expect(verdictOf(null, null)).toBe("unknown")
  })
})

describe("buildBranchQReport", () => {
  it("实际行动最优 ⇒ verdict=best, regret=0", () => {
    const report = buildBranchQReport({
      gameId: "g", entryIndex: 22, round: 1, actor: 0,
      refPolicy: "baseline-policy", pairedSeedSet: "s", rolloutsPerCandidate: 32,
      legalActionCount: 3, actualActionIndex: 1,
      candidates: [fakeCandidate(0, 0.5), fakeCandidate(1, 0.7, { is_actual: true }), fakeCandidate(2, 0.6)],
      warnings: [],
    })
    expect(report.verdict).toBe("best")
    expect(report.regret).toBe(0)
  })
  it("实际劣于最优且 CI 下界 > 0 ⇒ blunder", () => {
    const report = buildBranchQReport({
      gameId: "g", entryIndex: 22, round: 1, actor: 0,
      refPolicy: "baseline-policy", pairedSeedSet: "s", rolloutsPerCandidate: 32,
      legalActionCount: 2, actualActionIndex: 0,
      candidates: [
        fakeCandidate(0, 0.4, { is_actual: true }),
        fakeCandidate(1, 0.9),
      ],
      warnings: [],
    })
    expect(report.verdict).toBe("blunder")
    expect(report.regret).toBeCloseTo(0.5, 6)
  })
  it("实际行动未评估 ⇒ unknown + warning", () => {
    const report = buildBranchQReport({
      gameId: "g", entryIndex: 22, round: 1, actor: 0,
      refPolicy: "baseline-policy", pairedSeedSet: "s", rolloutsPerCandidate: 32,
      legalActionCount: 20, actualActionIndex: 15,
      candidates: [fakeCandidate(0, 0.4), fakeCandidate(1, 0.9)],
      warnings: [],
    })
    expect(report.verdict).toBe("unknown")
    expect(report.warnings.some((w) => w.includes("不在已评估候选内"))).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// W1.3 配对差分 CI
// ─────────────────────────────────────────────────────────────────────────────

import {
  canUsePairedCi,
  pairedDiffCi95,
  regretCiMethodOf,
  shouldDeepen,
} from "./branch-q.js"
import { mulberry32 } from "./potential.js"

/** 由逐种子得分造一个「Φ 估计 + 逐种子序列」的候选。 */
function fakeCandidateWithSeeds(
  index: number,
  scores: number[],
  marks: Partial<BranchQCandidateV1> = {},
): BranchQCandidateV1 {
  const winRate = scores.reduce((a, b) => a + b, 0) / scores.length
  return {
    action_index: index,
    action_type: "useSkill",
    skill_definition_id: 10000 + index,
    card_definition_id: null,
    character_definition_id: null,
    phi: fakePhi(winRate, 0.2),
    phi_per_seed: scores,
    is_actual: false,
    is_policy_choice: false,
    policy_rank: index + 1,
    ...marks,
  }
}

describe("pairedDiffCi95", () => {
  it("空序列 ⇒ [0,0]；单元素 ⇒ 退化区间", () => {
    expect(pairedDiffCi95([])).toEqual([0, 0])
    expect(pairedDiffCi95([0.25])).toEqual([0.25, 0.25])
  })

  it("区间中心 = 差分均值（不强制对称）", () => {
    const diffs = [1, 1, 0, 0, 1, 0, 0, 1]
    const ci = pairedDiffCi95(diffs, { seedKey: "s" })
    const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length
    expect((ci[0] + ci[1]) / 2).toBeCloseTo(mean, 6)
    expect(ci[0]).toBeLessThanOrEqual(mean)
    expect(ci[1]).toBeGreaterThanOrEqual(mean)
  })

  it("确定性：同 seedKey 两次一致", () => {
    const diffs = [1, 0, 0.5, 1, 0, 0.5, 1, 1]
    expect(pairedDiffCi95(diffs, { seedKey: "k" })).toEqual(
      pairedDiffCi95(diffs, { seedKey: "k" }),
    )
  })

  it("iterations 非法时抛错", () => {
    expect(() => pairedDiffCi95([1, 0], { iterations: 0 })).toThrow()
  })
})

describe("regretCi95 配对路径", () => {
  it("配对 CI 宽度 < root-sum-square 宽度（同种子差分消公共方差）", () => {
    // 构造：两侧共享同一「公共分量」c_i（占方差大头），真实差很小
    const K = 64
    const rand = mulberry32(20260926)
    const common = Array.from({ length: K }, () => (rand() < 0.5 ? 1 : 0))
    const bestScores = common.map((c) => c)
    const actualScores = common.map((c, i) => (i % 8 === 0 ? 1 - c : c))
    const best = fakePhi(0.5, 0.25)
    const actual = fakePhi(0.5, 0.25)
    const paired = regretCi95(best, actual, {
      paired: { bestScores, actualScores },
      bootstrap: { seedKey: "w" },
    })
    const rss = regretCi95(best, actual)
    const widthPaired = paired[1] - paired[0]
    const widthRss = rss[1] - rss[0]
    expect(widthPaired).toBeLessThan(widthRss)
    // 配对差 = 只有 i%8===0 的种子翻转 ⇒ 均值 = (#翻转)/K，小量
    expect(Math.abs(paired[0])).toBeLessThan(Math.abs(rss[0]))
  })

  it("无配对输入 / 长度不等 ⇒ 回落 root-sum-square", () => {
    const best = fakePhi(0.7, 0.04)
    const actual = fakePhi(0.5, 0.03)
    const half = Math.sqrt(0.04 ** 2 + 0.03 ** 2)
    expect(regretCi95(best, actual)[0]).toBeCloseTo(0.2 - half, 6)
    expect(
      regretCi95(best, actual, {
        paired: { bestScores: [1, 0, 1], actualScores: [0, 0] },
      })[0],
    ).toBeCloseTo(0.2 - half, 6)
    expect(canUsePairedCi({ bestScores: [], actualScores: [] })).toBe(false)
    expect(canUsePairedCi(undefined)).toBe(false)
    expect(canUsePairedCi({ bestScores: [1], actualScores: [1] })).toBe(true)
  })

  it("覆盖率：已知差分布下 95% CI 的覆盖 ≥ 0.85（R=200 次重复）", () => {
    // 数据生成：每个种子有公共分量 c（Bernoulli 0.5）；真实差只来自噪声通道
    //   best_i = c_i ? 1 : Bern(0.35)
    //   actual_i = c_i ? 1 : Bern(0.35 − δ)      ⇒ E[best − actual] = δ·P(c=0) = δ/2
    const delta = 0.3
    const trueDiff = delta / 2
    const K = 32
    const R = 200
    const rand = mulberry32(4242)
    let covered = 0
    let pairedWidthSum = 0
    let rssWidthSum = 0
    for (let rep = 0; rep < R; rep++) {
      const bestScores: number[] = []
      const actualScores: number[] = []
      for (let i = 0; i < K; i++) {
        const c = rand() < 0.5
        bestScores.push(c ? 1 : rand() < 0.35 ? 1 : 0)
        actualScores.push(c ? 1 : rand() < 0.35 - delta ? 1 : 0)
      }
      const bestRate = bestScores.reduce((a, b) => a + b, 0) / K
      const actualRate = actualScores.reduce((a, b) => a + b, 0) / K
      const best = fakePhi(bestRate, 0.25)
      const actual = fakePhi(actualRate, 0.25)
      const ci = regretCi95(best, actual, {
        paired: { bestScores, actualScores },
        bootstrap: { seedKey: `cov-${rep}`, iterations: 1000 },
      })
      if (ci[0] <= trueDiff && trueDiff <= ci[1]) covered++
      pairedWidthSum += ci[1] - ci[0]
      const rss = regretCi95(best, actual)
      rssWidthSum += rss[1] - rss[0]
    }
    const coverage = covered / R
    expect(coverage).toBeGreaterThanOrEqual(0.85)
    expect(pairedWidthSum / R).toBeLessThan(rssWidthSum / R)
  })

  it("regretCiMethodOf：两侧有等长逐种子序列 ⇒ paired-bootstrap", () => {
    const best = fakeCandidateWithSeeds(1, [1, 0, 1, 0])
    const actual = fakeCandidateWithSeeds(2, [0, 0, 1, 0])
    expect(regretCiMethodOf(best, actual)).toBe("paired-bootstrap")
    expect(regretCiMethodOf(fakeCandidate(1, 0.5), fakeCandidate(2, 0.3))).toBe(
      "root-sum-square",
    )
    expect(regretCiMethodOf(null, actual)).toBe("root-sum-square")
  })
})

describe("buildBranchQReport 接入配对 CI", () => {
  it("候选带 phi_per_seed ⇒ 报告标 paired-bootstrap，CI 比 root-sum-square 窄", () => {
    // 两侧共享同一公共分量（方差大头），真实差只落在 8/64 个种子上
    const K = 64
    const common = Array.from({ length: K }, (_, i) => (Math.floor(i / 8) % 2 === 0 ? 1 : 0))
    const bestScores = common.slice()
    // 第 0..7 个种子（公共分量 = 1）上实际行动掉到 0 ⇒ 差分 = [1]*8 + [0]*56
    const actualScores = common.map((c, i) => (i < 8 ? 0 : c))
    const report = buildBranchQReport({
      gameId: "g",
      entryIndex: 48,
      round: 2,
      actor: 0,
      refPolicy: "baseline-policy",
      pairedSeedSet: "s",
      rolloutsPerCandidate: K,
      legalActionCount: 2,
      actualActionIndex: 1,
      candidates: [
        fakeCandidateWithSeeds(0, bestScores),
        fakeCandidateWithSeeds(1, actualScores, { is_actual: true }),
      ],
      warnings: [],
    })
    expect(report.regret_ci95_method).toBe("paired-bootstrap")
    expect(report.regret).toBeCloseTo(8 / K, 12)
    const pairedWidth = report.regret_ci95![1] - report.regret_ci95![0]
    // root-sum-square 上界（两侧 ci95 半宽 0.2 ⇒ RSS 半宽 = 0.2·√2）
    const rssWidth = 2 * Math.sqrt(0.2 ** 2 + 0.2 ** 2)
    expect(pairedWidth).toBeLessThan(rssWidth)
    expect(report.regret_ci95![0]).toBeGreaterThan(0)
    expect(report.regret_ci95![1]).toBeLessThan(0.35)
    expect(report.verdict).toBe("blunder")
  })

  it("无 phi_per_seed ⇒ 报告标 root-sum-square（向后兼容）", () => {
    const report = buildBranchQReport({
      gameId: "g",
      entryIndex: 1,
      round: 1,
      actor: 0,
      refPolicy: "baseline-policy",
      pairedSeedSet: "s",
      rolloutsPerCandidate: 32,
      legalActionCount: 2,
      actualActionIndex: 0,
      candidates: [
        fakeCandidate(0, 0.4, { is_actual: true }),
        fakeCandidate(1, 0.9),
      ],
      warnings: [],
    })
    expect(report.regret_ci95_method).toBe("root-sum-square")
    expect(report.verdict).toBe("blunder")
  })
})

describe("shouldDeepen（逐点自适应 K 判据）", () => {
  it("半宽 > τ 加深；≤ τ 停止；CI 不可得不加深", () => {
    expect(shouldDeepen([-0.1, 0.12], 0.05)).toBe(true)
    expect(shouldDeepen([-0.01, 0.03], 0.05)).toBe(false)
    expect(shouldDeepen([0, 0], 0.05)).toBe(false)
    expect(shouldDeepen(null, 0.05)).toBe(false)
  })
})
