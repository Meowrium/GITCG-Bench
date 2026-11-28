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
import { evaluateP6 } from "./p6-budget-seed.js"
import { ProbeDefinitionError } from "./types.js"
import {
  p6Definition,
  p6FlippingObservation,
  p6IncompleteObservation,
  p6PassingObservation,
} from "../fixtures/probe-states.js"

describe("P6 搜索预算与种子", () => {
  it("全部格点一致、无翻转 ⇒ passed，并记录一致率与翻转率", () => {
    const record = evaluateP6(p6Definition(), p6PassingObservation())
    expect(record.status).toBe("passed")
    expect(record.actualObservation).toMatchObject({
      agreement: 1,
      flipRate: 0,
      cellCount: 6,
      expectedCellCount: 6,
    })
    expect(record.referenceConfigHash).toBe("cfg-ismcts-s128")
  })

  it("一个 seed 翻转 ⇒ failed", () => {
    const record = evaluateP6(p6Definition(), p6FlippingObservation())
    expect(record.status).toBe("failed")
    expect(record.actualObservation["agreement"]).toBeCloseTo(5 / 6, 12)
    expect(record.actualObservation["flipRate"]).toBeCloseTo(1 / 6, 12)
  })

  it("网格不完整 ⇒ inconclusive（不是 failed）", () => {
    const record = evaluateP6(p6Definition(), p6IncompleteObservation())
    expect(record.status).toBe("inconclusive")
    expect(record.inconclusiveReason).toContain("incomplete-p6-grid")
  })

  it("visit/Q 只作参照诊断，不影响四态判定", () => {
    const withoutVisits = evaluateP6(p6Definition(), p6PassingObservation())
    const stripped = p6PassingObservation()
    for (const cell of stripped.cells) delete (cell as { visitReadout?: unknown }).visitReadout
    const withNothing = evaluateP6(p6Definition(), stripped)
    expect(withNothing.status).toBe(withoutVisits.status)
    const diagnostics = withoutVisits.actualObservation["diagnostics"] as {
      visitQRole: string
      visitReadout: unknown[]
    }
    expect(diagnostics.visitQRole).toBe("diagnostic-only")
    expect(diagnostics.visitReadout).toHaveLength(6)
  })

  it("冻结预期放宽后同一观测可通过（预期由 calibration/validation 冻结）", () => {
    const definition = {
      ...p6Definition(),
      frozen: { minAgreement: 0.8, maxFlipRate: 0.2, expectedStableActionKey: null },
    }
    expect(evaluateP6(definition, p6FlippingObservation()).status).toBe("passed")
  })

  it("PUCT 档位不足两个 ⇒ 定义违规", () => {
    expect(() =>
      evaluateP6({ ...p6Definition(), puctLevels: [64] }, p6PassingObservation()),
    ).toThrow(ProbeDefinitionError)
  })

  it("搜索 seed 不足三个 ⇒ 定义违规", () => {
    expect(() =>
      evaluateP6({ ...p6Definition(), searchSeeds: [11, 22] }, p6PassingObservation()),
    ).toThrow(/three search seeds/)
  })

  it("空根保留集合 ⇒ 定义违规", () => {
    expect(() =>
      evaluateP6({ ...p6Definition(), rootRetainedActionKeys: [] }, p6PassingObservation()),
    ).toThrow(/empty root retained set/)
  })

  it("引擎合法性未校验 ⇒ not-tested", () => {
    const record = evaluateP6({ ...p6Definition(), engineLegalityValidated: false }, p6PassingObservation())
    expect(record.status).toBe("not-tested")
    expect(record.inconclusiveReason).toBe("engine-legality-unverified")
  })
})
