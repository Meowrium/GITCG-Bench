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
import { bonferroniIntervals } from "./multiple-comparisons.js"
import type { PairedDifferenceSample } from "./bootstrap.js"

function sample(
  comparisonId: string,
  differences: number[],
  pointEstimate = differences.length === 0 ? 0 : differences.reduce((a, b) => a + b, 0) / differences.length,
): PairedDifferenceSample {
  return {
    comparisonId,
    referenceA: `a-${comparisonId}`,
    referenceB: `b-${comparisonId}`,
    estimator: "plan-macro",
    pointEstimate,
    differences,
  }
}

describe("Bonferroni 同时区间", () => {
  it("默认 m = 比较数，逐比较 alpha = 0.05/m", () => {
    const result = bonferroniIntervals({
      samples: [sample("c1", new Array(100).fill(0.1)), sample("c2", new Array(100).fill(0.2))],
      minimumValidReplicates: 50,
    })
    expect(result.m).toBe(2)
    expect(result.perComparisonAlpha).toBeCloseTo(0.025, 12)
    expect(result.perComparisonConfidence).toBeCloseTo(0.975, 12)
    expect(result.intervals[0]!.confidence).toBeCloseTo(0.975, 12)
    expect(result.intervals[0]!.interval).toEqual([0.1, 0.1])
  })

  it("冻结 m 可以大于比较数（预留后续比较），alpha 相应更小", () => {
    const result = bonferroniIntervals({
      samples: [sample("c1", new Array(100).fill(0.1))],
      m: 4,
      minimumValidReplicates: 50,
    })
    expect(result.perComparisonAlpha).toBeCloseTo(0.0125, 12)
    expect(result.intervals[0]!.m).toBe(4)
  })

  it("m 小于实际比较数 ⇒ 报错（等于放宽阈值）", () => {
    expect(() =>
      bonferroniIntervals({
        samples: [sample("c1", new Array(10).fill(0)), sample("c2", new Array(10).fill(0))],
        m: 1,
        minimumValidReplicates: 5,
      }),
    ).toThrow(/smaller than/)
  })

  it("重复 comparisonId ⇒ 报错", () => {
    expect(() =>
      bonferroniIntervals({
        samples: [sample("c1", new Array(10).fill(0)), sample("c1", new Array(10).fill(1))],
        minimumValidReplicates: 5,
      }),
    ).toThrow(/duplicate comparisonId/)
  })

  it("有效 replicate 不足 ⇒ 区间为 null 并标原因", () => {
    const result = bonferroniIntervals({
      samples: [sample("c1", new Array(10).fill(0.1))],
      minimumValidReplicates: 1900,
    })
    expect(result.intervals[0]!.interval).toBeNull()
    expect(result.intervals[0]!.insufficientReasons).toContain("insufficient-replicates")
    expect(result.insufficientReasons).toContain("insufficient-replicates")
  })

  it("空 replicate ⇒ 区间 null 并标 no-replicates", () => {
    const result = bonferroniIntervals({
      samples: [sample("c1", [])],
      minimumValidReplicates: 0,
    })
    expect(result.intervals[0]!.insufficientReasons).toContain("no-replicates")
  })

  it("族错误率非法 ⇒ 报错", () => {
    expect(() =>
      bonferroniIntervals({ samples: [sample("c1", [0.1])], familyWiseAlpha: 1.5 }),
    ).toThrow(/familyWiseAlpha/)
  })
})
