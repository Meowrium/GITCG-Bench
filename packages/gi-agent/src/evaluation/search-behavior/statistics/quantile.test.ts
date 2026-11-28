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
import { percentileInterval, quantile, quantileSorted } from "./quantile.js"

describe("quantileSorted", () => {
  it("单元素数组任意分位数都是该元素", () => {
    expect(quantileSorted([5], 0.1)).toBe(5)
    expect(quantileSorted([5], 0.9)).toBe(5)
  })

  it("线性插值：4 个点的中位数是两个中间值的平均", () => {
    expect(quantileSorted([1, 2, 3, 4], 0.5)).toBe(2.5)
  })

  it("边界分位数等于端点", () => {
    expect(quantileSorted([1, 2, 3], 0)).toBe(1)
    expect(quantileSorted([1, 2, 3], 1)).toBe(3)
  })

  it("空数组报错（空样本没有分位数）", () => {
    expect(() => quantileSorted([], 0.5)).toThrow(/empty array/)
  })

  it("quantile 会先排序副本，不改变入参", () => {
    const values = [3, 1, 2]
    expect(quantile(values, 0.5)).toBe(2)
    expect(values).toEqual([3, 1, 2])
  })
})

describe("percentileInterval", () => {
  it("空样本返回 null（证据不足，不是零宽区间）", () => {
    expect(percentileInterval([], 0.05)).toBeNull()
  })

  it("常数样本得到零宽区间", () => {
    expect(percentileInterval([0.25, 0.25, 0.25], 0.05)).toEqual([0.25, 0.25])
  })

  it("双侧区间按 alpha/2 与 1-alpha/2 取分位", () => {
    const values = Array.from({ length: 101 }, (_, index) => index / 100)
    const interval = percentileInterval(values, 0.1)!
    expect(interval[0]).toBeCloseTo(0.05, 10)
    expect(interval[1]).toBeCloseTo(0.95, 10)
  })

  it("alpha 越界报错", () => {
    expect(() => percentileInterval([1], 0)).toThrow(/alpha/)
    expect(() => percentileInterval([1], 1)).toThrow(/alpha/)
  })
})
