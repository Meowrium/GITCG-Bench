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
import { bootstrapPairedValues, pairedDifferences } from "./bootstrap.js"
import type { HierarchyRow } from "./types.js"
import { handComputedHierarchy, GREEDY_KEY, BEAM_KEY } from "../fixtures/hierarchy.js"

const REPLICATES = 200
const MINIMUM = 190

function baseInput(seedKey = "unit-test") {
  const fixture = handComputedHierarchy()
  return {
    rows: fixture.rows,
    values: {
      [GREEDY_KEY]: fixture.values[GREEDY_KEY]!,
      [BEAM_KEY]: fixture.values[BEAM_KEY]!,
    },
    options: { replicates: REPLICATES, minimumValidReplicates: MINIMUM, seedKey },
  }
}

describe("分层配对 bootstrap", () => {
  it("同 seedKey 逐字节可复现（点估计、replicate、指纹）", () => {
    const first = bootstrapPairedValues(baseInput("repro"))
    const second = bootstrapPairedValues(baseInput("repro"))
    expect(second.resampleFingerprint).toBe(first.resampleFingerprint)
    expect(second.pointEstimates).toEqual(first.pointEstimates)
    expect(second.replicates).toEqual(first.replicates)
    expect(second.replicatesValid).toBe(first.replicatesValid)
  })

  it("抽签索引与参照值无关（同一 seedKey 不同值表 ⇒ 同一指纹）", () => {
    const input = baseInput("shared-indices")
    const withOtherValues = {
      ...input,
      values: {
        [GREEDY_KEY]: input.values[GREEDY_KEY]!.map((value) => 1 - value),
        [BEAM_KEY]: input.values[BEAM_KEY]!,
      },
    }
    const first = bootstrapPairedValues(input)
    const second = bootstrapPairedValues(withOtherValues)
    expect(second.resampleFingerprint).toBe(first.resampleFingerprint)
    expect(second.replicatesValid).toBe(first.replicatesValid)
  })

  it("点估计与 estimators 的冻结定义一致（4/9、3/7、5/9、4/7）", () => {
    const result = bootstrapPairedValues(baseInput())
    expect(result.pointEstimates[GREEDY_KEY]!.planMacro).toBeCloseTo(4 / 9, 12)
    expect(result.pointEstimates[GREEDY_KEY]!.stateMicro).toBeCloseTo(3 / 7, 12)
    expect(result.pointEstimates[BEAM_KEY]!.planMacro).toBeCloseTo(5 / 9, 12)
    expect(result.pointEstimates[BEAM_KEY]!.stateMicro).toBeCloseTo(4 / 7, 12)
  })

  it("配对差逐 replicate 用同一批状态：自减恒为 0", () => {
    const result = bootstrapPairedValues(baseInput("pairing"))
    const sample = pairedDifferences(result, GREEDY_KEY, GREEDY_KEY, "plan-macro", "self")
    expect(sample.differences).toHaveLength(result.replicatesValid)
    expect(sample.differences.every((value) => value === 0)).toBe(true)
    expect(sample.pointEstimate).toBe(0)
  })

  it("逐状态常数偏移 ⇒ 每个 replicate 的配对差都等于该偏移", () => {
    const input = baseInput("constant-offset")
    const result = bootstrapPairedValues({
      rows: input.rows,
      values: {
        a: input.rows.map(() => 0.75),
        b: input.rows.map(() => 0.5),
      },
      options: input.options,
    })
    const sample = pairedDifferences(result, "a", "b", "plan-macro")
    expect(sample.pointEstimate).toBeCloseTo(0.25, 12)
    for (const difference of sample.differences) {
      expect(difference).toBeCloseTo(0.25, 12)
    }
    const micro = pairedDifferences(result, "a", "b", "state-micro")
    for (const difference of micro.differences) {
      expect(difference).toBeCloseTo(0.25, 12)
    }
  })

  it("有效 replicate 不足 ⇒ 显式 insufficient，不给区间假象", () => {
    const input = baseInput("few")
    const result = bootstrapPairedValues({
      ...input,
      options: { replicates: 50, minimumValidReplicates: 1900, seedKey: "few" },
    })
    expect(result.replicatesRequested).toBe(50)
    expect(result.replicatesValid).toBe(50)
    expect(result.insufficientReasons).toContain("insufficient-replicates")
  })
})

describe("输入校验与错误", () => {
  it("replicates 非法 ⇒ invalid-config", () => {
    const input = baseInput()
    expect(() =>
      bootstrapPairedValues({ ...input, options: { replicates: 0, seedKey: "x" } }),
    ).toThrow(/invalid-config/)
  })

  it("请求次数低于有效 replicate 门槛 ⇒ 返回 insufficient，不抛错也不给区间假象", () => {
    const input = baseInput()
    const result = bootstrapPairedValues({
      ...input,
      options: { replicates: 10, minimumValidReplicates: 1900, seedKey: "below-threshold" },
    })
    expect(result.replicatesValid).toBe(10)
    expect(result.insufficientReasons).toContain("insufficient-replicates")
  })

  it("空 seedKey ⇒ invalid-config", () => {
    const input = baseInput()
    expect(() =>
      bootstrapPairedValues({ ...input, options: { replicates: 10, seedKey: "" } }),
    ).toThrow(/invalid-config/)
  })

  it("值序列长度不匹配 ⇒ invalid-input", () => {
    const input = baseInput()
    expect(() =>
      bootstrapPairedValues({
        rows: input.rows,
        values: { ok: input.values[GREEDY_KEY]!, short: [1, 2] },
        options: input.options,
      }),
    ).toThrow(/invalid-input/)
  })

  it("重复 stateId ⇒ duplicate-state-id", () => {
    const rows: HierarchyRow[] = [
      { lineageId: "l", gameId: "g", stateId: "s", samplingWeight: 1, split: "test" },
      { lineageId: "l", gameId: "g", stateId: "s", samplingWeight: 1, split: "test" },
    ]
    expect(() =>
      bootstrapPairedValues({
        rows,
        values: { a: [1, 0] },
        options: { replicates: 10, minimumValidReplicates: 5, seedKey: "dup" },
      }),
    ).toThrow(/duplicate-state-id/)
  })

  it("未知参照键 ⇒ invalid-input", () => {
    const result = bootstrapPairedValues(baseInput())
    expect(() => pairedDifferences(result, GREEDY_KEY, "missing", "plan-macro")).toThrow(
      /unknown reference/,
    )
  })
})
