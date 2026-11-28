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
import { evaluateP2 } from "./p2-pruning.js"
import { ProbeDefinitionError } from "./types.js"
import {
  p2Definition,
  p2FailingObservations,
  p2MissingRetainedObservations,
  p2PassingObservations,
} from "../fixtures/probe-states.js"

describe("P2 剪枝陷阱", () => {
  it("宽配置保留并选中最优、窄配置剪掉 ⇒ passed", () => {
    const records = evaluateP2(p2Definition(), p2PassingObservations())
    expect(records).toHaveLength(2)
    expect(records.every((record) => record.status === "passed")).toBe(true)
    expect(records[0]!.frozenExpectation).toMatchObject({
      expectedBestRetained: true,
      k: 2,
      width: 8,
    })
    expect(records[0]!.actualObservation).toMatchObject({ bestRetained: true })
  })

  it("实际根保留集合与预期不符 ⇒ failed（用保留集合判定，不靠选中动作倒推）", () => {
    const records = evaluateP2(p2Definition(), p2FailingObservations())
    const failed = records.filter((record) => record.status === "failed")
    expect(failed).toHaveLength(1)
    expect(failed[0]!.referenceConfigHash).toBe("cfg-beam-w8")
  })

  it("缺根保留集合 ⇒ inconclusive，不能断言被剪掉", () => {
    const records = evaluateP2(p2Definition(), p2MissingRetainedObservations())
    const inconclusive = records.filter((record) => record.status === "inconclusive")
    expect(inconclusive).toHaveLength(1)
    expect(inconclusive[0]!.referenceConfigHash).toBe("cfg-beam-w8")
    expect(inconclusive[0]!.inconclusiveReason).toContain("missing-observation")
  })

  it("最优动作在即时 Top-k 之内 ⇒ 定义违规（不是剪枝陷阱）", () => {
    expect(() =>
      evaluateP2({ ...p2Definition(), k: 3 }, p2PassingObservations()),
    ).toThrow(/not a pruning trap/)
  })

  it("最优动作不在即时排名里 ⇒ 定义违规", () => {
    expect(() =>
      evaluateP2(
        { ...p2Definition(), immediateRanking: ["x", "y"] },
        p2PassingObservations(),
      ),
    ).toThrow(ProbeDefinitionError)
  })

  it("构造参数保留身份剪枝标记，供报告区分通用 Beam 行为", () => {
    const records = evaluateP2(
      { ...p2Definition(), constructionParameters: { identityPruning: true } },
      p2PassingObservations(),
    )
    expect(records[0]!.constructionParameters["identityPruning"]).toBe(true)
  })
})
