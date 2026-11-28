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
import { evaluateP1 } from "./p1-immediate-gain.js"
import { ProbeDefinitionError } from "./types.js"
import {
  p1FailingObservations,
  p1PassingDefinition,
  p1PassingObservations,
} from "../fixtures/probe-states.js"

describe("P1 即时收益陷阱", () => {
  it("全部配置与冻结预期一致 ⇒ passed，并标注条件性证据", () => {
    const records = evaluateP1(p1PassingDefinition(), p1PassingObservations())
    expect(records).toHaveLength(2)
    expect(records.every((record) => record.status === "passed")).toBe(true)
    expect(records.every((record) => record.inconclusiveReason === null)).toBe(true)
    expect(records[0]!.evidenceClass).toBe("conditional-prediction-only")
    expect(records[0]!.familySignatureClaim).toBe(false)
    expect(records[0]!.probeId).toBe("P1")
  })

  it("任一配置偏离 ⇒ failed，原因写明哪个配置", () => {
    const records = evaluateP1(p1PassingDefinition(), p1FailingObservations())
    const failing = records.filter((record) => record.status === "failed")
    expect(failing).toHaveLength(1)
    expect(failing[0]!.referenceConfigHash).toBe("cfg-beam-d3")
    expect(failing[0]!.inconclusiveReason).toContain("expectation-mismatch")
  })

  it("缺观测 ⇒ inconclusive，不是 failed 也不是 passed", () => {
    const records = evaluateP1(p1PassingDefinition(), [
      { referenceConfigHash: "cfg-greedy-d1", observedActionKey: null },
    ])
    expect(records.every((record) => record.status === "inconclusive")).toBe(true)
    expect(records[0]!.inconclusiveReason).toContain("missing-observation")
  })

  it("引擎合法性未校验 ⇒ not-tested（不进通过率分母）", () => {
    const definition = { ...p1PassingDefinition(), engineLegalityValidated: false }
    const records = evaluateP1(definition, p1PassingObservations())
    expect(records.every((record) => record.status === "not-tested")).toBe(true)
    expect(records[0]!.inconclusiveReason).toBe("engine-legality-unverified")
  })

  it("探针未执行 ⇒ not-tested", () => {
    const records = evaluateP1({ ...p1PassingDefinition(), run: false }, [])
    expect(records.every((record) => record.status === "not-tested")).toBe(true)
    expect(records[0]!.inconclusiveReason).toBe("probe-not-run")
  })

  it("重复配置或指向非陷阱动作 ⇒ 定义违规直接报错", () => {
    const definition = p1PassingDefinition()
    expect(() =>
      evaluateP1(
        {
          ...definition,
          expectations: [
            ...definition.expectations,
            { referenceConfigHash: "cfg-greedy-d1", expectedActionKey: definition.immediateActionKey },
          ],
        },
        [],
      ),
    ).toThrow(ProbeDefinitionError)

    expect(() =>
      evaluateP1(
        {
          ...definition,
          expectations: [{ referenceConfigHash: "cfg-x", expectedActionKey: "some-other-action" }],
        },
        [],
      ),
    ).toThrow(/neither trap action/)
  })
})
