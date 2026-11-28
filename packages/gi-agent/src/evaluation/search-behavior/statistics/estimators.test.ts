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
  estimatorPair,
  estimatorValue,
  lineageAggregates,
  planMacro,
  stateMicro,
} from "./estimators.js"
import type { ValuedRow } from "./types.js"
import { BEAM_KEY, GREEDY_KEY, handComputedHierarchy } from "../fixtures/hierarchy.js"

function valuedRows(referenceKey: string): ValuedRow[] {
  const fixture = handComputedHierarchy()
  const series = fixture.values[referenceKey]!
  return fixture.rows.map((row, index) => ({ ...row, value: series[index]! }))
}

describe("手算层级数据：两个估计量的权重口径", () => {
  it("state-micro 按抽样权重加权（3/7 与 4/7）", () => {
    expect(stateMicro(valuedRows(GREEDY_KEY))).toBeCloseTo(3 / 7, 12)
    expect(stateMicro(valuedRows(BEAM_KEY))).toBeCloseTo(4 / 7, 12)
  })

  it("plan-macro 先谱系内加权、再谱系等权（4/9 与 5/9）", () => {
    expect(planMacro(valuedRows(GREEDY_KEY))).toBeCloseTo(4 / 9, 12)
    expect(planMacro(valuedRows(BEAM_KEY))).toBeCloseTo(5 / 9, 12)
  })

  it("两个估计量给出不同数值（不是同一个公式的两份拷贝）", () => {
    const pair = estimatorPair(valuedRows(GREEDY_KEY))
    expect(pair.planMacro).not.toBeCloseTo(pair.stateMicro, 6)
    expect(pair.planMacro).toBeCloseTo(4 / 9, 12)
    expect(pair.stateMicro).toBeCloseTo(3 / 7, 12)
  })

  it("谱系内加权值可逐个复核", () => {
    const aggregates = lineageAggregates(valuedRows(GREEDY_KEY))
    expect(aggregates.map((entry) => entry.lineageId)).toEqual(["lin-a", "lin-b", "lin-c"])
    expect(aggregates[0]!.value).toBeCloseTo(0.5, 12)
    expect(aggregates[1]!.value).toBeCloseTo(0.5, 12)
    expect(aggregates[2]!.value).toBeCloseTo(1 / 3, 12)
    expect(aggregates[0]!.weightSum).toBe(6)
    expect(aggregates[2]!.weightSum).toBe(6)
  })

  it("谱系等权：把 lin-c 的状态复制一份不会改变 plan-macro 的谱系权重", () => {
    const rows = valuedRows(GREEDY_KEY)
    const doubled: ValuedRow[] = [
      ...rows,
      ...rows
        .filter((row) => row.lineageId === "lin-c")
        .map((row) => ({ ...row, stateId: `${row.stateId}-dup` })),
    ]
    // lin-c 内部加权值不变 ⇒ plan-macro 不变；state-micro 会向 lin-c 偏。
    expect(planMacro(doubled)).toBeCloseTo(4 / 9, 12)
    expect(stateMicro(doubled)).not.toBeCloseTo(3 / 7, 6)
  })

  it("estimatorValue 按 id 分派", () => {
    expect(estimatorValue("plan-macro", valuedRows(GREEDY_KEY))).toBeCloseTo(4 / 9, 12)
    expect(estimatorValue("state-micro", valuedRows(GREEDY_KEY))).toBeCloseTo(3 / 7, 12)
  })
})

describe("输入校验", () => {
  it("空表 ⇒ empty-rows", () => {
    expect(() => stateMicro([])).toThrow(/empty-rows/)
    expect(() => planMacro([])).toThrow(/empty-rows/)
  })

  it("零权重 ⇒ zero-weight", () => {
    const rows: ValuedRow[] = [
      { lineageId: "l", gameId: "g", stateId: "s", samplingWeight: 0, split: "test", value: 1 },
    ]
    expect(() => stateMicro(rows)).toThrow(/zero-weight/)
  })

  it("非有限值 ⇒ invalid-numeric-value", () => {
    const rows: ValuedRow[] = [
      { lineageId: "l", gameId: "g", stateId: "s", samplingWeight: 1, split: "test", value: Number.NaN },
    ]
    expect(() => planMacro(rows)).toThrow(/invalid-numeric-value/)
  })
})
