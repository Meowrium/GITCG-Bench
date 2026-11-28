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
import { evaluateChosenVisitGap } from "./visit-gap.js"
import type { MetricsPointInput, VisitReadout } from "./types.js"

function point(llmActionKey: string, visits: VisitReadout | undefined, truncated = false): MetricsPointInput {
  return {
    state: {
      stateId: "s1",
      lineageId: "lin-a",
      planId: "plan-a",
      gameId: "game-a1",
      split: "validation",
      samplingWeight: 1,
      llmActionKey,
      alignmentQuality: "exact",
      decisionSource: "rule-native",
      runtimeGate: "none",
      selectedForPrimary: true,
    },
    prediction: {
      stateId: "s1",
      referenceFamily: "current-ismcts-short-rollout-puct-fixed-identity",
      implementationName: "impl",
      configHash: "cfg",
      searchSeed: 7,
      legalActionKeys: ["k1", "k2", "k3"],
      eligibleActionKeys: ["k1", "k2", "k3"],
      evaluatedActionKeys: ["k1", "k2", "k3"],
      scores: { k1: 0.6, k2: 0.8, k3: 0.3 },
      truncated,
      visits,
    },
  }
}

describe("evaluateChosenVisitGap", () => {
  it("由 rawVisitSum 现算概率并给出 gap", () => {
    const result = evaluateChosenVisitGap(
      point("k1", { rawVisitSum: { k1: 20, k2: 60, k3: 20 } }),
    )
    expect(result.status).toBe("scored")
    expect(result.visitSource).toBe("rawVisitSum")
    expect(result.topActionKey).toBe("k2")
    expect(result.topVisitProbability).toBeCloseTo(0.6, 10)
    expect(result.llmVisitProbability).toBeCloseTo(0.2, 10)
    expect(result.gap).toBeCloseTo(0.4, 10)
    expect(result.role).toBe("reference-diagnostic-only")
  })

  it("优先使用规范化概率读数", () => {
    const result = evaluateChosenVisitGap(
      point("k1", {
        rawVisitSum: { k1: 1, k2: 1 },
        visitProbabilityNormalizedByActualTotal: { k1: 0.75, k2: 0.25 },
      }),
    )
    expect(result.visitSource).toBe("normalized")
    expect(result.llmVisitProbability).toBeCloseTo(0.75, 10)
    expect(result.gap).toBeCloseTo(0, 10)
  })

  it("规范化概率和不为 1 ⇒ 排除，不重算", () => {
    const result = evaluateChosenVisitGap(
      point("k1", { visitProbabilityNormalizedByActualTotal: { k1: 0.5, k2: 0.2 } }),
    )
    expect(result.status).toBe("excluded")
    expect(result.exclusionReasons).toContain("invalid-visit-normalization")
    expect(result.gap).toBeNull()
  })

  it("全零访问 ⇒ 空分布，不给 gap=1", () => {
    const result = evaluateChosenVisitGap(point("k1", { rawVisitSum: { k1: 0, k2: 0 } }))
    expect(result.status).toBe("excluded")
    expect(result.exclusionReasons).toContain("empty-visit-distribution")
  })

  it("被测动作被求值但零访问 ⇒ gap 为 1（0 概率，不是并列）", () => {
    const result = evaluateChosenVisitGap(point("k1", { rawVisitSum: { k2: 10 } }))
    expect(result.status).toBe("scored")
    expect(result.llmVisitProbability).toBe(0)
    expect(result.gap).toBe(1)
  })

  it("缺 visit 读数 ⇒ 排除", () => {
    const result = evaluateChosenVisitGap(point("k1", undefined))
    expect(result.exclusionReasons).toContain("visit-readout-missing")
  })

  it("visit 读数被截断 ⇒ 排除", () => {
    const result = evaluateChosenVisitGap(point("k1", { rawVisitSum: { k1: 5 }, truncated: true }))
    expect(result.exclusionReasons).toContain("truncated")
  })

  it("被测动作未被参照求值 ⇒ 不给 gap", () => {
    const base = point("k1", { rawVisitSum: { k1: 5, k2: 5 } })
    const result = evaluateChosenVisitGap({
      state: base.state,
      prediction: { ...base.prediction, evaluatedActionKeys: ["k2"], scores: { k2: 0.8 } },
    })
    expect(result.llmActionNotEvaluated).toBe(true)
    expect(result.gap).toBeNull()
    expect(result.exclusionReasons).toContain("llm-action-not-evaluated")
  })
})
