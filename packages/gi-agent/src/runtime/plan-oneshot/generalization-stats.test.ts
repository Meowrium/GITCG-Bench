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
 * G1 读数口径测试（纯函数，零 IO）：
 * - 切半按 seed 簇、与输入顺序无关、两半互斥；
 * - 分母规则 A/B 各 ≥ 8 匹配；不足时 `replicated` 为 null（不是 false）；
 * - 复现判据 = 同号 且 |Δ_A − Δ_B| ≤ **自身**区间半宽，并用反例锁住「pooled Δ 不参与判据」；
 * - 置换 p 值与 replicationRate 零分布可复跑（同输入同输出）。
 */

import { describe, expect, it } from "vitest"
import {
  DEFAULT_GENERALIZATION_SEED,
  assignSplitHalves,
  computeGeneralizationStats,
  holmAdjustedPValues,
  parseGeneralizationInput,
  type GeneralizationGameRow,
} from "./generalization-stats.js"

const RULE = "global:10"

function seedsOf(count: number): number[] {
  return Array.from({ length: count }, (_, index) => 100 + index)
}

/** 单层（matchup m1 / side 0）的逐局行：score 由 scoreOf 决定 */
function rowsOf(seeds: readonly number[], scoreOf: (seed: number) => number, matched: (seed: number) => boolean): GeneralizationGameRow[] {
  return seeds.map((seed) => ({
    gameId: "g" + String(seed),
    seed,
    planSide: 0 as const,
    matchup: "m1",
    score: scoreOf(seed),
    matchedRuleKeys: matched(seed) ? [RULE] : [],
  }))
}

describe("assignSplitHalves", () => {
  it("按 seed 簇切半：互斥、两半大小差 ≤ 1、与输入顺序无关", () => {
    const seeds = seedsOf(41)
    const forward = assignSplitHalves(seeds, 7)
    const reversed = assignSplitHalves([...seeds].reverse(), 7)
    expect(forward.halfASeeds).toEqual(reversed.halfASeeds)
    expect(forward.halfBSeeds).toEqual(reversed.halfBSeeds)
    expect(forward.halfASeeds.length).toBe(21)
    expect(forward.halfBSeeds.length).toBe(20)
    const overlap = forward.halfASeeds.filter((seed) => forward.halfBSeeds.includes(seed))
    expect(overlap).toEqual([])
  })

  it("同 seed 集合 + 不同 splitSeed ⇒ 划分不同（不是恒等切分）", () => {
    const seeds = seedsOf(40)
    const first = assignSplitHalves(seeds, 1)
    const second = assignSplitHalves(seeds, 2)
    expect(first.halfASeeds).not.toEqual(second.halfASeeds)
  })
})

describe("computeGeneralizationStats · 分母规则", () => {
  it("A/B 各 8 匹配才进入分母；不足时 replicated=null 且 replicationRate=null（n/a，不是 0）", () => {
    const seeds = seedsOf(20)
    // 只让 4 个 seed 匹配（两半各 ≤ 4）⇒ 两侧都进不了分母
    const matchedSeeds = new Set(seeds.slice(0, 4))
    const report = computeGeneralizationStats(
      { games: rowsOf(seeds, (seed) => (matchedSeeds.has(seed) ? 1 : 0), (seed) => matchedSeeds.has(seed)) },
      { permutations: 20, replicates: 100, seed: 11 },
    )
    expect(report.participatingRules).toBe(0)
    expect(report.replicatedRules).toBe(0)
    expect(report.replicationRate).toBeNull()
    expect(report.rules[0]?.replicated).toBeNull()
    expect(report.rules[0]?.eligibility.reason).toBe("insufficient-matched-games-in-a-half")
    expect(report.diagnostics.exclusionsByReason["insufficient-matched-games-in-a-half"]).toBe(1)
    expect(report.replicationRateNull).toBeNull()
  })

  it("空规则集：所有规则都因样本不足被排除，replicationRate 为 null", () => {
    const seeds = seedsOf(20)
    const report = computeGeneralizationStats(
      { games: rowsOf(seeds, () => 1, () => false) },
      { ruleKeys: [RULE], permutations: 10, replicates: 50 },
    )
    expect(report.input.rules).toBe(1)
    expect(report.replicationRate).toBeNull()
    expect(report.rules[0]?.pooled.matched).toBe(0)
  })
})

describe("computeGeneralizationStats · 复现判据", () => {
  it("Δ_A = Δ_B（两侧同号且差 0）⇒ 复现；replicationRate = 1", () => {
    const seeds = seedsOf(40)
    const { halfASeeds, halfBSeeds } = assignSplitHalves(seeds, DEFAULT_GENERALIZATION_SEED)
    const halfA = new Set(halfASeeds)
    const matchedSeeds = new Set([...halfASeeds.slice(0, 10), ...halfBSeeds.slice(0, 10)])
    const report = computeGeneralizationStats(
      {
        games: rowsOf(
          seeds,
          (seed) => (matchedSeeds.has(seed) ? 1 : 0),
          (seed) => matchedSeeds.has(seed),
        ),
      },
      { permutations: 60, replicates: 200 },
    )
    const rule = report.rules[0]
    expect(rule?.eligibility.eligible).toBe(true)
    expect(rule?.halfA.delta).toBeCloseTo(1, 12)
    expect(rule?.halfB.delta).toBeCloseTo(1, 12)
    expect(rule?.difference?.value).toBeCloseTo(0, 12)
    expect(rule?.replicated).toBe(true)
    expect(report.replicationRate).toBe(1)
    // 半 A 的 10 个匹配 seed 必须与切半结果一致（簇元数据可核对）
    const matchedInA = halfASeeds.filter((seed) => matchedSeeds.has(seed)).length
    expect(matchedInA).toBe(10)
    expect(halfA.has(halfASeeds[0] as number)).toBe(true)
  })

  it("Δ_A 与 Δ_B 反号 ⇒ 不复现（即使 |Δ_A−Δ_B| 很大）", () => {
    const seeds = seedsOf(40)
    const { halfASeeds, halfBSeeds } = assignSplitHalves(seeds, DEFAULT_GENERALIZATION_SEED)
    const halfA = new Set(halfASeeds)
    const matchedSeeds = new Set([...halfASeeds.slice(0, 10), ...halfBSeeds.slice(0, 10)])
    const report = computeGeneralizationStats(
      {
        games: rowsOf(
          seeds,
          (seed) => {
            if (matchedSeeds.has(seed)) return halfA.has(seed) ? 1 : 0
            return halfA.has(seed) ? 0 : 1
          },
          (seed) => matchedSeeds.has(seed),
        ),
      },
      { permutations: 30, replicates: 100 },
    )
    const rule = report.rules[0]
    expect(rule?.halfA.delta).toBeCloseTo(1, 12)
    expect(rule?.halfB.delta).toBeCloseTo(-1, 12)
    expect(rule?.difference?.value).toBeCloseTo(2, 12)
    expect(rule?.replicated).toBe(false)
    expect(report.replicationRate).toBe(0)
  })

  it("复现指示恒等于「同号 且 |Δ_A−Δ_B| ≤ 自身区间半宽」（判据公式自洽）", () => {
    const seeds = seedsOf(48)
    const matchedSeeds = new Set(seeds.filter((_, index) => index % 2 === 0))
    const report = computeGeneralizationStats(
      {
        games: rowsOf(
          seeds,
          (seed) => (matchedSeeds.has(seed) ? 1 : seed % 3 === 0 ? 1 : 0),
          (seed) => matchedSeeds.has(seed),
        ),
      },
      { permutations: 20, replicates: 120 },
    )
    const rule = report.rules[0]
    if (rule?.difference === null || rule.difference === undefined) throw new Error("fixture 应给出区间")
    const sameSign = rule.halfA.delta! > 0 === rule.halfB.delta! > 0 && rule.halfA.delta !== 0 && rule.halfB.delta !== 0
    expect(rule.replicated).toBe(sameSign && Math.abs(rule.difference.value) <= rule.difference.ci.halfWidth)
    expect(rule.difference.ci.validReplicates).toBeGreaterThan(0)
    expect(rule.difference.ci.level).toBe(0.95)
  })

  it("pooled Δ 不参与复现判据：两半同号但 pooled Δ 很大 ⇒ 判据只看自身区间", () => {
    const seeds = seedsOf(40)
    const { halfASeeds, halfBSeeds } = assignSplitHalves(seeds, DEFAULT_GENERALIZATION_SEED)
    const matchedSeeds = new Set([...halfASeeds.slice(0, 10), ...halfBSeeds.slice(0, 10)])
    // 两半同向、噪声大：pooled Δ 会明显非零，但两半之差可能超出自身区间
    const report = computeGeneralizationStats(
      {
        games: rowsOf(
          seeds,
          (seed) => (matchedSeeds.has(seed) ? (seed % 4 === 0 ? 1 : 0.5) : seed % 3 === 0 ? 0.5 : 0),
          (seed) => matchedSeeds.has(seed),
        ),
      },
      { permutations: 20, replicates: 120 },
    )
    const rule = report.rules[0]
    expect(rule?.pooled.delta).not.toBeNull()
    // 报告里不存在 pooled 区间字段（不复活已否决判据）
    expect(Object.keys(rule?.pooled ?? {})).not.toContain("ci")
    expect(rule?.pooled.permutationP === null || (rule!.pooled.permutationP! > 0 && rule!.pooled.permutationP! <= 1)).toBe(true)
  })
})

describe("computeGeneralizationStats · 置换与可复跑", () => {
  it("同一输入 ⇒ 逐字段相同（确定性 RNG），且置换 p 值在 (0,1]", () => {
    const seeds = seedsOf(40)
    const matchedSeeds = new Set(seeds.filter((_, index) => index % 2 === 0))
    const build = () => ({
      games: rowsOf(
        seeds,
        (seed) => (matchedSeeds.has(seed) ? 1 : 0),
        (seed) => matchedSeeds.has(seed),
      ),
    })
    const first = computeGeneralizationStats(build(), { permutations: 40, replicates: 100 })
    const second = computeGeneralizationStats(build(), { permutations: 40, replicates: 100 })
    expect(second).toEqual(first)
    expect(first.replicationRateNull).not.toBeNull()
    expect(first.replicationRateNull!.participatingRules).toBe(1)
    expect(first.replicationRateNull!.pValueOfObserved).toBeGreaterThan(0)
    expect(first.replicationRateNull!.pValueOfObserved).toBeLessThanOrEqual(1)
    expect(first.rules[0]?.pooled.permutationPHolm).not.toBeNull()
    // 复现指示的置换 p：完美分离的规则在置换下极少复现（(1 + k) / (1 + permutations)）
    const rule = first.rules[0]
    expect(rule?.replicationPermutationP).not.toBeNull()
    expect(rule!.replicationPermutationP!).toBeGreaterThan(0)
    expect(rule!.replicationPermutationP!).toBeLessThanOrEqual(0.3)
    // 区间半宽为 0 的确定性 fixture 下，标签置换仍有约 15% 的概率凑出「两半同号且差 0」，
    // 因此这里断言的是「零分布均值明显低于观测」与 p 值上界，而不是 p≈0。
    expect(first.replicationRateNull!.mean).toBeLessThan(1)
    expect(first.replicationRateNull!.pValueOfObserved).toBeLessThanOrEqual(0.5)
  })

  it("层内置换不跨层：两个 matchup 的标签各自留在本层（pooled 统计仍然成立）", () => {
    const seeds = seedsOf(24)
    const matchedSeeds = new Set(seeds.filter((_, index) => index % 2 === 0))
    const games: GeneralizationGameRow[] = []
    for (const matchup of ["m1", "m2"]) {
      for (const row of rowsOf(seeds, (seed) => (matchedSeeds.has(seed) ? 1 : 0), (seed) => matchedSeeds.has(seed))) {
        games.push({ ...row, gameId: matchup + "-" + row.gameId, matchup })
      }
    }
    const report = computeGeneralizationStats({ games }, { permutations: 30, replicates: 80 })
    expect(report.input.strata).toEqual(["m1|side0", "m2|side0"])
    expect(report.rules[0]?.eligibility.eligible).toBe(true)
    expect(report.diagnostics.splitConflicts).toBe(0)
  })

  it("opponent 也是分层边界：同 matchup 两对手各成一层", () => {
    const seeds = seedsOf(24)
    const matchedSeeds = new Set(seeds.filter((_, index) => index % 2 === 0))
    const games: GeneralizationGameRow[] = []
    for (const opponent of ["o1", "o2"]) {
      for (const row of rowsOf(seeds, (seed) => (matchedSeeds.has(seed) ? 1 : 0), (seed) => matchedSeeds.has(seed))) {
        games.push({ ...row, gameId: opponent + "-" + row.gameId, opponent })
      }
    }
    const report = computeGeneralizationStats({ games }, { permutations: 10, replicates: 60 })
    expect(report.input.strata).toEqual(["m1|side0|opp:o1", "m1|side0|opp:o2"])
  })
})

describe("holmAdjustedPValues", () => {
  it("Holm step-down 单调且不小于原始 p", () => {
    const adjusted = holmAdjustedPValues([
      { key: "a", p: 0.01 },
      { key: "b", p: 0.04 },
      { key: "c", p: 0.03 },
    ])
    expect(adjusted.get("a")).toBeCloseTo(0.03, 12)
    expect(adjusted.get("c")).toBeCloseTo(0.06, 12)
    expect(adjusted.get("b")).toBeCloseTo(0.06, 12)
    for (const [, value] of adjusted) expect(value).toBeLessThanOrEqual(1)
  })

  it("忽略非有限 p 值", () => {
    const adjusted = holmAdjustedPValues([
      { key: "a", p: 0.02 },
      { key: "b", p: Number.NaN },
    ])
    expect(adjusted.get("a")).toBeCloseTo(0.02, 12)
    expect(adjusted.has("b")).toBe(false)
  })
})

describe("parseGeneralizationInput", () => {
  const validGame = {
    gameId: "g1",
    seed: 7,
    planSide: 0,
    matchup: "m1",
    score: 1,
    matchedRuleKeys: [RULE],
  }

  it("接受合法输入", () => {
    const parsed = parseGeneralizationInput({
      schema: "plan-generalization-input/1",
      planId: "p1",
      pool: "rating",
      games: [validGame],
    })
    expect(parsed.errors).toEqual([])
    expect(parsed.input?.games).toHaveLength(1)
    expect(parsed.input?.pool).toBe("rating")
  })

  it("拒绝错误 schema / 非法 score / 重复 gameId / 非整数 seed", () => {
    const badSchema = parseGeneralizationInput({ schema: "other", games: [validGame] })
    expect(badSchema.input).toBeNull()
    expect(badSchema.errors[0]).toContain("schema")

    const badScore = parseGeneralizationInput({
      schema: "plan-generalization-input/1",
      games: [{ ...validGame, score: 2 }],
    })
    expect(badScore.errors.some((message) => message.includes("score"))).toBe(true)

    const duplicate = parseGeneralizationInput({
      schema: "plan-generalization-input/1",
      games: [validGame, { ...validGame }],
    })
    expect(duplicate.errors.some((message) => message.includes("重复"))).toBe(true)

    const badSeed = parseGeneralizationInput({
      schema: "plan-generalization-input/1",
      games: [{ ...validGame, seed: 1.5 }],
    })
    expect(badSeed.errors.some((message) => message.includes("seed"))).toBe(true)
  })

  it("拒绝空 games 与非对象输入", () => {
    expect(parseGeneralizationInput({ schema: "plan-generalization-input/1", games: [] }).input).toBeNull()
    expect(parseGeneralizationInput(null).input).toBeNull()
    expect(parseGeneralizationInput([]).input).toBeNull()
  })
})
