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
import { evaluateAgreementPoints } from "../metrics/agreement.js"
import { buildReferenceStateValues, toValueTable } from "../metrics/state-values.js"
import { bootstrapPairedValues, pairedDifferences } from "../statistics/bootstrap.js"
import { bonferroniIntervals } from "../statistics/multiple-comparisons.js"
import { decideVerdict } from "../statistics/verdicts.js"
import { planMacro, stateMicro } from "../statistics/estimators.js"
import { evaluateP1 } from "../probes/p1-immediate-gain.js"
import { evaluateP2 } from "../probes/p2-pruning.js"
import { evaluateP6 } from "../probes/p6-budget-seed.js"
import { summarizeProbeResults } from "../probes/summary.js"
import { END_TO_END_EXPECTED, endToEndPoints } from "./end-to-end.js"
import { BEAM_KEY, GREEDY_KEY, handComputedHierarchy } from "./hierarchy.js"
import {
  p1PassingDefinition,
  p1PassingObservations,
  p2Definition,
  p2PassingObservations,
  p6Definition,
  p6PassingObservation,
} from "./probe-states.js"

describe("手算层级夹具自洽", () => {
  it("夹具声明的期望值与 estimators 现算值一致", () => {
    const fixture = handComputedHierarchy()
    for (const key of [GREEDY_KEY, BEAM_KEY]) {
      const rows = fixture.rows.map((row, index) => ({ ...row, value: fixture.values[key]![index]! }))
      expect(planMacro(rows)).toBeCloseTo(fixture.expected.planMacro[key]!, 12)
      expect(stateMicro(rows)).toBeCloseTo(fixture.expected.stateMicro[key]!, 12)
      expect(rows.reduce((sum, row) => sum + row.samplingWeight, 0)).toBe(
        fixture.expected.totalWeight,
      )
      expect(
        rows.reduce((sum, row) => sum + row.samplingWeight * row.value, 0),
      ).toBeCloseTo(fixture.expected.weightedValueSum[key]!, 12)
    }
  })
})

describe("端到端夹具：状态 → agreement → 估计量 → 配对读数", () => {
  it("逐状态命中与手算表一致", () => {
    const results = evaluateAgreementPoints(endToEndPoints(), { mode: "exact-match" })
    expect(results.every((result) => result.status === "scored")).toBe(true)
    for (const result of results) {
      const expected = END_TO_END_EXPECTED.hits[result.referenceKey as keyof typeof END_TO_END_EXPECTED.hits]
      expect(expected, result.referenceKey).toBeDefined()
      expect(result.agreement).toBe(expected[result.stateId])
    }
  })

  it("两个估计量分别为 2/3 与 4/6、1/3 与 2/6", () => {
    const results = evaluateAgreementPoints(endToEndPoints(), { mode: "exact-match" })
    const states = endToEndPoints().map((point) => ({
      stateId: point.state.stateId,
      lineageId: point.state.lineageId,
      planId: point.state.planId,
      gameId: point.state.gameId,
      split: point.state.split,
      samplingWeight: point.state.samplingWeight,
    }))
    const unique = [...new Map(states.map((state) => [state.stateId, state])).values()]
    const built = buildReferenceStateValues({ results, states: unique })
    const table = toValueTable(built.values)
    expect(table.droppedStateIds).toEqual([])
    for (const key of [END_TO_END_EXPECTED.greedyKey, END_TO_END_EXPECTED.beamKey]) {
      const rows = table.rows.map((row, index) => ({ ...row, value: table.values[key]![index]! }))
      expect(planMacro(rows)).toBeCloseTo(END_TO_END_EXPECTED.planMacro[key]!, 12)
      expect(stateMicro(rows)).toBeCloseTo(END_TO_END_EXPECTED.stateMicro[key]!, 12)
    }
  })

  it("配对 bootstrap 的点估计差等于两个 plan-macro 之差", () => {
    const result = bootstrapPairedValues({
      ...(() => {
        const results = evaluateAgreementPoints(endToEndPoints(), { mode: "exact-match" })
        const states = [...new Map(endToEndPoints().map((point) => [point.state.stateId, point.state])).values()].map(
          (state) => ({
            stateId: state.stateId,
            lineageId: state.lineageId,
            planId: state.planId,
            gameId: state.gameId,
            split: state.split,
            samplingWeight: state.samplingWeight,
          }),
        )
        const built = buildReferenceStateValues({ results, states })
        return toValueTable(built.values)
      })(),
      options: { replicates: 500, minimumValidReplicates: 400, seedKey: "fixture-e2e" },
    })
    const sample = pairedDifferences(
      result,
      END_TO_END_EXPECTED.greedyKey,
      END_TO_END_EXPECTED.beamKey,
      "plan-macro",
    )
    expect(sample.pointEstimate).toBeCloseTo(1 / 3, 12)
    expect(result.resampleFingerprint).toMatch(/^[0-9a-f]{8}$/)
  })

  it("同时区间与判定只用配对差、并给出三种结论之一（不生成研究标签）", () => {
    const results = evaluateAgreementPoints(endToEndPoints(), { mode: "exact-match" })
    const states = [...new Map(endToEndPoints().map((point) => [point.state.stateId, point.state])).values()].map(
      (state) => ({
        stateId: state.stateId,
        lineageId: state.lineageId,
        planId: state.planId,
        gameId: state.gameId,
        split: state.split,
        samplingWeight: state.samplingWeight,
      }),
    )
    const built = buildReferenceStateValues({ results, states })
    const table = toValueTable(built.values)
    const boot = bootstrapPairedValues({
      rows: table.rows,
      values: table.values,
      options: { replicates: 500, minimumValidReplicates: 400, seedKey: "fixture-e2e" },
    })
    const sample = pairedDifferences(
      boot,
      END_TO_END_EXPECTED.greedyKey,
      END_TO_END_EXPECTED.beamKey,
      "plan-macro",
    )
    const intervals = bonferroniIntervals({
      samples: [sample],
      m: 1,
      minimumValidReplicates: 400,
    })
    const verdict = decideVerdict({
      comparisonId: sample.comparisonId,
      referenceA: sample.referenceA,
      referenceB: sample.referenceB,
      estimator: "plan-macro",
      pointEstimate: sample.pointEstimate,
      interval: intervals.intervals[0]!.interval,
      delta: 0.02,
    })
    expect(["dominance", "equivalence", "insufficient"]).toContain(verdict.kind)
    if (verdict.interval !== null) {
      const [lower] = verdict.interval
      if (verdict.kind === "dominance") expect(lower).toBeGreaterThan(0.02)
      if (verdict.kind === "equivalence") expect(verdict.interval[1]).toBeLessThanOrEqual(0.02)
    }
    expect(Object.keys(verdict)).not.toContain("label")
  })
})

describe("探针夹具汇成通过率", () => {
  it("P1 / P2 / P6 全通过 ⇒ 闸门通过", () => {
    const records = [
      ...evaluateP1(p1PassingDefinition(), p1PassingObservations()),
      ...evaluateP2(p2Definition(), p2PassingObservations()),
      evaluateP6(p6Definition(), p6PassingObservation()),
    ]
    const summary = summarizeProbeResults(records, ["P1", "P2", "P6"])
    expect(summary.requiredProbesAllPassed).toBe(true)
    expect(summary.perProbe["P1"]!.passed).toBe(2)
    expect(summary.perProbe["P1"]!.passRate).toBe(1)
    expect(summary.reasons).toEqual([])
  })

  it("存在 not-tested 记录 ⇒ 不进通过率分母，但必要探针闸门不通过", () => {
    const records = [
      ...evaluateP1(p1PassingDefinition(), p1PassingObservations()),
      ...evaluateP2(p2Definition(), p2PassingObservations()),
      evaluateP6(p6Definition(), p6PassingObservation()),
      {
        ...evaluateP1({ ...p1PassingDefinition(), run: false }, [])[0]!,
        probeStateId: "probe-p1-skipped",
      },
    ]
    const summary = summarizeProbeResults(records, ["P1", "P2", "P6"])
    expect(summary.perProbe["P1"]!.notTested).toBe(1)
    expect(summary.perProbe["P1"]!.passRate).toBe(1)
    expect(summary.requiredProbesAllPassed).toBe(false)
    expect(summary.reasons).toContain("probe-not-tested:P1")
  })
})
