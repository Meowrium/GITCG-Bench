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
import { negativeLogLikelihood } from "./nll.js"

describe("negativeLogLikelihood", () => {
  it("满覆盖且被测动作在分布里 ⇒ 给出 -ln p", () => {
    const result = negativeLogLikelihood({
      llmActionKey: "k1",
      distribution: { k1: 0.5, k2: 0.5 },
      scoreCoverage: 1,
    })
    expect(result.status).toBe("scored")
    expect(result.nll).toBeCloseTo(Math.LN2, 10)
  })

  it("覆盖不足 ⇒ 拒绝计算，不补零", () => {
    const result = negativeLogLikelihood({
      llmActionKey: "k1",
      distribution: { k1: 0.5, k2: 0.5 },
      scoreCoverage: 0.5,
    })
    expect(result.status).toBe("excluded")
    expect(result.nll).toBeNull()
    expect(result.exclusionReasons).toContain("incomplete-score-coverage")
  })

  it("被测动作不在覆盖集合 ⇒ 排除并说明", () => {
    const result = negativeLogLikelihood({
      llmActionKey: "k9",
      distribution: { k1: 0.5, k2: 0.5 },
      scoreCoverage: 1,
    })
    expect(result.exclusionReasons).toContain("llm-action-not-in-coverage")
  })

  it("冻结的 add-epsilon 平滑可以把未覆盖动作纳入", () => {
    const result = negativeLogLikelihood({
      llmActionKey: "k9",
      distribution: { k1: 0.5, k2: 0.5 },
      eligibleActionKeys: ["k1", "k2", "k9"],
      smoothing: { kind: "add-epsilon", epsilon: 0.01 },
    })
    expect(result.status).toBe("scored")
    expect(result.smoothingLabel).toBe("add-epsilon")
    expect(result.nll).toBeGreaterThan(0)
  })

  it("分布未归一化 ⇒ 排除", () => {
    const result = negativeLogLikelihood({
      llmActionKey: "k1",
      distribution: { k1: 0.2, k2: 0.2 },
    })
    expect(result.exclusionReasons).toContain("distribution-not-normalized")
  })

  it("空分布 ⇒ 排除", () => {
    expect(negativeLogLikelihood({ llmActionKey: "k1", distribution: {} }).exclusionReasons).toContain(
      "empty-distribution",
    )
  })
})
