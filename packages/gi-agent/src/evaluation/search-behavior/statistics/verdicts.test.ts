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

import { describe, expect, it } from "vitest"
import { INSUFFICIENT_REASONS, decideVerdict } from "./verdicts.js"
import type { PairedVerdict } from "./verdicts.js"
import { bootstrapPairedValues } from "./bootstrap.js"
import { percentileInterval } from "./quantile.js"
import type { HierarchyRow } from "./types.js"

const DELTA = 0.02

function verdict(interval: [number, number] | null, pointEstimate = 0): PairedVerdict {
  return decideVerdict({
    comparisonId: "cmp",
    referenceA: "A",
    referenceB: "B",
    estimator: "plan-macro",
    pointEstimate,
    interval,
    delta: DELTA,
  })
}

describe("优超判定", () => {
  it("区间下界严格大于 delta ⇒ A 优超", () => {
    const result = verdict([0.03, 0.08], 0.05)
    expect(result.kind).toBe("dominance")
    expect(result.dominant).toBe("a")
    expect(result.reasons).toEqual([])
  })

  it("区间上界严格小于 -delta ⇒ B 优超", () => {
    const result = verdict([-0.08, -0.03], -0.05)
    expect(result.kind).toBe("dominance")
    expect(result.dominant).toBe("b")
  })

  it("下界恰好等于 delta ⇒ 不算优超（严格不等号）", () => {
    const result = verdict([0.02, 0.08], 0.05)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.lowerNotAboveDelta)
  })

  it("上界恰好等于 -delta ⇒ 不算优超", () => {
    const result = verdict([-0.08, -0.02], -0.05)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.upperNotBelowMinusDelta)
  })
})

describe("等效判定", () => {
  it("区间完整落入 [-delta, delta] ⇒ 等效", () => {
    const result = verdict([-0.01, 0.01], 0.005)
    expect(result.kind).toBe("equivalence")
    expect(result.dominant).toBeNull()
  })

  it("区间恰好等于 [-delta, delta] ⇒ 等效（闭区间口径）", () => {
    expect(verdict([-DELTA, DELTA], 0).kind).toBe("equivalence")
  })

  it("点估计差小于 delta 但区间很宽 ⇒ 证据不足，不是等效", () => {
    const result = verdict([-0.3, 0.31], 0.005)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.outsideDeltaBand)
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.widerThanBand)
  })

  it("区间含 0 ⇒ 明确标注「不显著不等于等效」", () => {
    const result = verdict([-0.05, 0.04], 0)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.includesZero)
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.nonsignificantIsNotEquivalence)
  })

  it("区间跨 delta 边界 ⇒ 证据不足（既不能优超也不能等效）", () => {
    const result = verdict([0.01, 0.03], 0.02)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.outsideDeltaBand)
  })

  it("无区间（replicate 不足）⇒ 证据不足", () => {
    const result = verdict(null, 0)
    expect(result.kind).toBe("insufficient")
    expect(result.reasons).toContain(INSUFFICIENT_REASONS.noInterval)
  })
})

describe("输入校验", () => {
  it("delta 非正 ⇒ 报错", () => {
    expect(() =>
      decideVerdict({
        comparisonId: "c",
        referenceA: "A",
        referenceB: "B",
        estimator: "plan-macro",
        pointEstimate: 0,
        interval: [0, 0],
        delta: 0,
      }),
    ).toThrow(/delta/)
  })

  it("区间下界大于上界 ⇒ 报错", () => {
    expect(() => verdict([0.5, 0.1])).toThrow(/invalid interval/)
  })
})

describe("配对结论不受独立区间重叠影响", () => {
  it("两条独立区间重叠，但配对差区间整体大于 delta ⇒ 仍判优超", () => {
    const rows: HierarchyRow[] = [0, 0.1, 0.2, 0.3].map((value, index) => ({
      lineageId: `lin-${index}`,
      gameId: `game-${index}`,
      stateId: `state-${index}`,
      samplingWeight: 1,
      split: "test",
    }))
    const result = bootstrapPairedValues({
      rows,
      values: {
        A: [0.1, 0.2, 0.3, 0.4],
        B: [0, 0.1, 0.2, 0.3],
      },
      options: { replicates: 400, minimumValidReplicates: 300, seedKey: "overlap-demo" },
    })
    const marginalA = percentileInterval(result.replicates["A"]!.planMacro, 0.05)!
    const marginalB = percentileInterval(result.replicates["B"]!.planMacro, 0.05)!
    const overlaps = marginalA[0] <= marginalB[1] && marginalB[0] <= marginalA[1]
    expect(overlaps).toBe(true)

    const differences = result.replicates["A"]!.planMacro.map(
      (value, index) => value - result.replicates["B"]!.planMacro[index]!,
    )
    const pairedInterval = percentileInterval(differences, 0.05)!
    const paired = decideVerdict({
      comparisonId: "A-vs-B",
      referenceA: "A",
      referenceB: "B",
      estimator: "plan-macro",
      pointEstimate: 0.1,
      interval: pairedInterval,
      delta: DELTA,
    })
    expect(paired.kind).toBe("dominance")
    expect(paired.dominant).toBe("a")
  })
})
