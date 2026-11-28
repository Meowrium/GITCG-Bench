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
import {
  assertNonTestRowsForTuning,
  determineDelta,
  planMacroDiffBetweenSeedSets,
} from "./delta.js"
import type { HierarchyRow } from "./types.js"

function rows(split: HierarchyRow["split"]): HierarchyRow[] {
  return [
    { lineageId: "lin-a", gameId: "game-a", stateId: "a1", samplingWeight: 1, split },
    { lineageId: "lin-b", gameId: "game-b", stateId: "b1", samplingWeight: 1, split },
  ]
}

describe("determineDelta", () => {
  it("noise95 小于下限 ⇒ 取 0.02", () => {
    const result = determineDelta({ noiseDifferences: [0.001, 0.002, 0.003] })
    expect(result.noise95).toBeCloseTo(0.0029, 10)
    expect(result.delta).toBe(0.02)
  })

  it("noise95 向上取整到 0.005 的整数倍", () => {
    const result = determineDelta({ noiseDifferences: [0.021, 0.022] })
    expect(result.delta).toBeCloseTo(0.025, 12)
    const higher = determineDelta({ noiseDifferences: [0.041] })
    expect(higher.delta).toBeCloseTo(0.045, 12)
  })

  it("noise95 恰好落在档位上不额外进位（浮点安全）", () => {
    expect(determineDelta({ noiseDifferences: [0.02] }).delta).toBeCloseTo(0.02, 12)
    expect(determineDelta({ noiseDifferences: [0.03] }).delta).toBeCloseTo(0.03, 12)
  })

  it("取差值的绝对值（传入顺序无关）", () => {
    expect(determineDelta({ noiseDifferences: [-0.021] }).delta).toBeCloseTo(0.025, 12)
  })

  it("空样本 ⇒ 报错（不能用空集定阈值）", () => {
    expect(() => determineDelta({ noiseDifferences: [] })).toThrow(/no between-seed-set differences/)
  })

  it("非有限样本 ⇒ 报错", () => {
    expect(() => determineDelta({ noiseDifferences: [Number.NaN] })).toThrow(/non-finite/)
  })
})

describe("test 数据禁止用于调参", () => {
  it("determineDelta 看到 test 行 ⇒ test-access-violation", () => {
    expect(() =>
      determineDelta({ noiseDifferences: [0.03], rows: rows("test") }),
    ).toThrow(/test-access-violation/)
  })

  it("calibration / validation 行允许", () => {
    expect(() => determineDelta({ noiseDifferences: [0.03], rows: rows("validation") })).not.toThrow()
  })

  it("assertNonTestRowsForTuning 直接检查", () => {
    expect(() => assertNonTestRowsForTuning(rows("calibration"), "delta")).not.toThrow()
    expect(() => assertNonTestRowsForTuning(rows("test"), "delta")).toThrow(/test-access-violation/)
  })
})

describe("planMacroDiffBetweenSeedSets", () => {
  it("两组 seed 集合的 plan-macro 差取绝对值", () => {
    const diff = planMacroDiffBetweenSeedSets({
      rows: rows("validation"),
      valuesA: [1, 0],
      valuesB: [0, 1],
    })
    expect(diff).toBeCloseTo(0, 12)
    const shifted = planMacroDiffBetweenSeedSets({
      rows: rows("validation"),
      valuesA: [1, 1],
      valuesB: [1, 0],
    })
    expect(shifted).toBeCloseTo(0.5, 12)
  })

  it("值序列长度不匹配 ⇒ 报错", () => {
    expect(() =>
      planMacroDiffBetweenSeedSets({ rows: rows("validation"), valuesA: [1], valuesB: [0, 1] }),
    ).toThrow(/align with rows/)
  })

  it("test 行 ⇒ 报错", () => {
    expect(() =>
      planMacroDiffBetweenSeedSets({ rows: rows("test"), valuesA: [1, 1], valuesB: [1, 0] }),
    ).toThrow(/test-access-violation/)
  })
})
