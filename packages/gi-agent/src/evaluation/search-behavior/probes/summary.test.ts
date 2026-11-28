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
import { summarizeProbeResults } from "./summary.js"
import type { ProbeId, ProbeResultRecord, ProbeStatus } from "./types.js"

function record(
  probeId: ProbeId,
  status: ProbeStatus,
  referenceConfigHash = "cfg-a",
): ProbeResultRecord {
  return {
    probeId,
    probeStateId: `probe-${probeId}`,
    constructionParameters: {},
    referenceConfigHash,
    frozenExpectation: {},
    actualObservation: {},
    status,
    inconclusiveReason: status === "passed" ? null : status,
    evidenceClass: "conditional-prediction-only",
    familySignatureClaim: false,
  }
}

describe("summarizeProbeResults", () => {
  it("not-tested 不进通过率分母", () => {
    const summary = summarizeProbeResults([
      record("P1", "passed"),
      record("P1", "failed"),
      record("P1", "not-tested"),
    ])
    const counts = summary.perProbe["P1"]!
    expect(counts.notTested).toBe(1)
    expect(counts.passRate).toBe(0.5)
  })

  it("全部 not-tested ⇒ 通过率为 null（没有分母）", () => {
    const summary = summarizeProbeResults([record("P2", "not-tested")])
    expect(summary.perProbe["P2"]!.passRate).toBeNull()
  })

  it("必要探针缺记录 ⇒ 不一致并给原因", () => {
    const summary = summarizeProbeResults([record("P1", "passed")], ["P1", "P2", "P6"])
    expect(summary.requiredProbesAllPassed).toBe(false)
    expect(summary.reasons).toContain("probe-missing:P2")
    expect(summary.reasons).toContain("probe-missing:P6")
  })

  it("任一必要探针 failed / inconclusive / not-tested ⇒ 不一致", () => {
    const summary = summarizeProbeResults(
      [record("P1", "passed"), record("P2", "failed"), record("P6", "inconclusive")],
      ["P1", "P2", "P6"],
    )
    expect(summary.requiredProbesAllPassed).toBe(false)
    expect(summary.reasons).toContain("probe-failed:P2")
    expect(summary.reasons).toContain("probe-inconclusive:P6")

    const withNotTested = summarizeProbeResults(
      [record("P1", "passed"), record("P2", "passed"), record("P6", "not-tested")],
      ["P1", "P2", "P6"],
    )
    expect(withNotTested.requiredProbesAllPassed).toBe(false)
    expect(withNotTested.reasons).toContain("probe-not-tested:P6")
  })

  it("三个必要探针全部 passed ⇒ 闸门通过", () => {
    const summary = summarizeProbeResults(
      [record("P1", "passed"), record("P2", "passed"), record("P6", "passed")],
      ["P1", "P2", "P6"],
    )
    expect(summary.requiredProbesAllPassed).toBe(true)
    expect(summary.reasons).toEqual([])
    expect(summary.recordCount).toBe(3)
  })

  it("空记录 ⇒ 全部必要探针缺失", () => {
    const summary = summarizeProbeResults([], ["P1", "P2", "P6"])
    expect(summary.requiredProbesAllPassed).toBe(false)
    expect(summary.reasons).toEqual(["probe-missing:P1", "probe-missing:P2", "probe-missing:P6"])
  })
})
