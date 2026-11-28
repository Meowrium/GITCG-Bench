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
import { aggregateSeedAgreements } from "./seed-aggregation.js"

describe("aggregateSeedAgreements", () => {
  it("全命中 ⇒ 均值 1、方差 0、翻转率 0", () => {
    const aggregate = aggregateSeedAgreements([
      { searchSeed: 1, agreement: 1 },
      { searchSeed: 2, agreement: 1 },
    ])!
    expect(aggregate.mean).toBe(1)
    expect(aggregate.variance).toBe(0)
    expect(aggregate.flipRate).toBe(0)
    expect(aggregate.seedCount).toBe(2)
  })

  it("3 对 1 ⇒ 均值 0.75、翻转率 0.25", () => {
    const aggregate = aggregateSeedAgreements([
      { searchSeed: 1, agreement: 1 },
      { searchSeed: 2, agreement: 1 },
      { searchSeed: 3, agreement: 1 },
      { searchSeed: 4, agreement: 0 },
    ])!
    expect(aggregate.mean).toBe(0.75)
    expect(aggregate.variance).toBeCloseTo(0.1875, 10)
    expect(aggregate.flipRate).toBe(0.25)
  })

  it("2 对 2 ⇒ 翻转率 0.5（最大翻转）", () => {
    const aggregate = aggregateSeedAgreements([
      { searchSeed: 1, agreement: 1 },
      { searchSeed: 2, agreement: 1 },
      { searchSeed: 3, agreement: 0 },
      { searchSeed: 4, agreement: 0 },
    ])!
    expect(aggregate.flipRate).toBe(0.5)
  })

  it("空输入返回 null，不返回 0", () => {
    expect(aggregateSeedAgreements([])).toBeNull()
  })
})
