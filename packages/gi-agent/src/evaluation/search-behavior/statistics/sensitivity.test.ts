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
import { leaveOneLineageOut } from "./sensitivity.js"
import type { HierarchyRow } from "./types.js"

function rowsOf(spec: Record<string, number>): HierarchyRow[] {
  const rows: HierarchyRow[] = []
  for (const [lineageId, stateCount] of Object.entries(spec)) {
    for (let index = 0; index < stateCount; index++) {
      rows.push({
        lineageId,
        gameId: `${lineageId}-g${index % 2}`,
        stateId: `${lineageId}-s${index}`,
        samplingWeight: 1,
        split: "test",
      })
    }
  }
  return rows
}

describe("逐一排除谱系", () => {
  it("两个参照在总体打平、各由不同谱系支撑 ⇒ 排除一个谱系后排名改变", () => {
    const rows = rowsOf({ "lin-big": 6, "lin-small": 1 })
    const result = leaveOneLineageOut({
      rows,
      values: {
        "ref-x": rows.map((row) => (row.lineageId === "lin-big" ? 1 : 0)),
        "ref-y": rows.map((row) => (row.lineageId === "lin-big" ? 0 : 1)),
      },
      estimator: "plan-macro",
      focalKey: "ref-x",
      delta: 0.02,
    })
    expect(result.full.leader).toBeNull()
    expect(result.rankingChanged).toBe(true)
    expect(result.marginBelowDelta.length).toBeGreaterThan(0)
    const excludedBig = result.perExclusion.find((entry) => entry.lineageId === "lin-big")!
    expect(excludedBig.leader).toBe("ref-y")
    expect(excludedBig.estimates["ref-x"]).toBe(0)
  })

  it("优势在所有谱系上都稳定 ⇒ 不改变排名、margin 都超过 delta", () => {
    const rows = rowsOf({ "lin-a": 2, "lin-b": 2, "lin-c": 2 })
    const result = leaveOneLineageOut({
      rows,
      values: {
        "ref-best": rows.map(() => 0.9),
        "ref-worse": rows.map(() => 0.3),
      },
      estimator: "plan-macro",
      focalKey: "ref-best",
      delta: 0.02,
    })
    expect(result.full.leader).toBe("ref-best")
    expect(result.rankingChanged).toBe(false)
    expect(result.marginBelowDelta).toEqual([])
    expect(result.perExclusion).toHaveLength(3)
  })

  it("只用目标估计量计算（state-micro 与 plan-macro 分别可查）", () => {
    const rows = rowsOf({ "lin-a": 1, "lin-b": 5 })
    const values = {
      "ref-x": [1, 0, 0, 0, 0, 0],
      "ref-y": [0, 0, 0, 0, 0, 1],
    }
    const macro = leaveOneLineageOut({ rows, values, estimator: "plan-macro", focalKey: "ref-x", delta: 0.02 })
    const micro = leaveOneLineageOut({ rows, values, estimator: "state-micro", focalKey: "ref-x", delta: 0.02 })
    expect(macro.estimator).toBe("plan-macro")
    expect(micro.estimator).toBe("state-micro")
    expect(macro.full.estimates["ref-x"]).not.toBeCloseTo(micro.full.estimates["ref-x"]!, 6)
  })
})

describe("输入校验", () => {
  const rows = rowsOf({ "lin-a": 2, "lin-b": 2 })

  it("焦点参照不存在 ⇒ 报错", () => {
    expect(() =>
      leaveOneLineageOut({
        rows,
        values: { "ref-x": [1, 0, 1, 0] },
        estimator: "plan-macro",
        focalKey: "missing",
        delta: 0.02,
      }),
    ).toThrow(/focalKey/)
  })

  it("delta 非正 ⇒ 报错", () => {
    expect(() =>
      leaveOneLineageOut({
        rows,
        values: { "ref-x": [1, 0, 1, 0] },
        estimator: "plan-macro",
        focalKey: "ref-x",
        delta: 0,
      }),
    ).toThrow(/delta/)
  })

  it("值序列长度不匹配 ⇒ 报错", () => {
    expect(() =>
      leaveOneLineageOut({
        rows,
        values: { "ref-x": [1, 0] },
        estimator: "plan-macro",
        focalKey: "ref-x",
        delta: 0.02,
      }),
    ).toThrow(/values for/)
  })

  it("只有单一谱系 ⇒ 排除后无行，显式报错", () => {
    expect(() =>
      leaveOneLineageOut({
        rows: rowsOf({ "lin-only": 2 }),
        values: { "ref-x": [1, 0] },
        estimator: "plan-macro",
        focalKey: "ref-x",
        delta: 0.02,
      }),
    ).toThrow(/empty-rows/)
  })
})
