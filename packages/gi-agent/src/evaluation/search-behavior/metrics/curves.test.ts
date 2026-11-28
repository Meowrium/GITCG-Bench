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
import { buildBudgetCurve, type CurveObservation } from "./curves.js"

const REFERENCE = "current-ismcts-short-rollout-puct-fixed-identity|impl|cfg"

function observation(overrides: Partial<CurveObservation> & Pick<CurveObservation, "stateId" | "level" | "value">): CurveObservation {
  return {
    referenceKey: REFERENCE,
    lineageId: "lin-a",
    gameId: "game-a1",
    samplingWeight: 1,
    split: "validation",
    ...overrides,
  }
}

describe("buildBudgetCurve", () => {
  it("纯 PUCT 预算曲线：根集合与确定化数都不变", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      observations: [
        observation({ stateId: "s1", level: 32, value: 0, rootRetainedActionKeys: ["k1", "k2"], determinizationCount: 4 }),
        observation({ stateId: "s2", level: 32, value: 1, rootRetainedActionKeys: ["k1", "k2"], determinizationCount: 4 }),
        observation({ stateId: "s1", level: 128, value: 1, rootRetainedActionKeys: ["k1", "k2"], determinizationCount: 4 }),
        observation({ stateId: "s2", level: 128, value: 1, rootRetainedActionKeys: ["k1", "k2"], determinizationCount: 4 }),
      ],
    })
    expect(curve.interpretation).toBe("pure-puct-budget")
    expect(curve.changesRootPruning).toBe(false)
    expect(curve.points.map((point) => point.level)).toEqual([32, 128])
    expect(curve.points[0]!.planMacro).toBeCloseTo(0.5, 10)
    expect(curve.points[1]!.planMacro).toBeCloseTo(1, 10)
    expect(curve.insufficientReasons).toEqual([])
  })

  it("根保留集合跨档位变化 ⇒ joint-simulations-and-root-width", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      observations: [
        observation({ stateId: "s1", level: 32, value: 0, rootRetainedActionKeys: ["k1"], determinizationCount: 4 }),
        observation({ stateId: "s1", level: 128, value: 1, rootRetainedActionKeys: ["k1", "k2"], determinizationCount: 4 }),
      ],
    })
    expect(curve.interpretation).toBe("joint-simulations-and-root-width")
    expect(curve.changesRootPruning).toBe(true)
    expect(curve.warnings).toContain("root-retained-set-varies-across-levels")
  })

  it("缺根保留集合又未声明 ⇒ 拒绝标成纯 PUCT 预算", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      observations: [
        observation({ stateId: "s1", level: 32, value: 0 }),
        observation({ stateId: "s1", level: 128, value: 1 }),
      ],
    })
    expect(curve.interpretation).toBe("other-budget-axis")
    expect(curve.insufficientReasons).toContain("retained-root-set-unverified")
    expect(curve.warnings).toContain("retained-root-set-missing")
  })

  it("缺根保留集合但显式声明未变 ⇒ 允许纯 PUCT 预算并保留 warning", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      declaredChangesRootPruning: false,
      observations: [
        observation({ stateId: "s1", level: 32, value: 0 }),
        observation({ stateId: "s1", level: 128, value: 1 }),
      ],
    })
    expect(curve.interpretation).toBe("pure-puct-budget")
    expect(curve.warnings).toContain("retained-root-set-missing")
  })

  it("只在共同状态上比较，避免分母漂移", () => {
    const curve = buildBudgetCurve({
      axis: "width",
      referenceKey: REFERENCE,
      observations: [
        observation({ stateId: "s1", level: 1, value: 1 }),
        observation({ stateId: "s2", level: 1, value: 0 }),
        observation({ stateId: "s2", level: 4, value: 1 }),
        observation({ stateId: "s3", level: 4, value: 1 }),
      ],
    })
    expect(curve.points.every((point) => point.commonStateCount === 1)).toBe(true)
    expect(curve.points[0]!.planMacro).toBe(0)
    expect(curve.points[1]!.planMacro).toBe(1)
  })

  it("单一档位 ⇒ 证据不足，不给点", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      observations: [observation({ stateId: "s1", level: 32, value: 1 })],
    })
    expect(curve.insufficientReasons).toContain("need-at-least-two-levels")
    expect(curve.points).toEqual([])
  })

  it("无共同状态 ⇒ 证据不足", () => {
    const curve = buildBudgetCurve({
      axis: "simulations",
      referenceKey: REFERENCE,
      observations: [
        observation({ stateId: "s1", level: 32, value: 1 }),
        observation({ stateId: "s2", level: 128, value: 1 }),
      ],
    })
    expect(curve.insufficientReasons).toContain("no-common-states")
  })

  it("参照不存在 ⇒ 报错而不是返回空曲线", () => {
    expect(() =>
      buildBudgetCurve({ axis: "simulations", referenceKey: "missing", observations: [] }),
    ).toThrow(/no observations/)
  })
})
