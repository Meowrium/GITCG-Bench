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
import { behaviouralEquivalenceClasses, labelConflicts } from "./equivalence.js"

const STATES = ["probe-p1", "probe-p2", "probe-p6"]

describe("behaviouralEquivalenceClasses", () => {
  it("全部状态预测相同的配置合并成一类", () => {
    const result = behaviouralEquivalenceClasses({
      requiredStateIds: STATES,
      predictions: [
        { referenceConfigHash: "cfg-a", predictedActions: { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k1" } },
        { referenceConfigHash: "cfg-b", predictedActions: { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k1" } },
        { referenceConfigHash: "cfg-c", predictedActions: { "probe-p1": "k2", "probe-p2": "k2", "probe-p6": "k1" } },
      ],
    })
    expect(result.classes).toHaveLength(2)
    expect(result.mergedClassCount).toBe(1)
    expect(result.singletonCount).toBe(1)
    const merged = result.classes.find((entry) => entry.memberConfigHashes.length === 2)!
    expect(merged.memberConfigHashes).toEqual(["cfg-a", "cfg-b"])
  })

  it("只在部分状态相同的配置不合并（必须全部状态一致）", () => {
    const result = behaviouralEquivalenceClasses({
      requiredStateIds: STATES,
      predictions: [
        { referenceConfigHash: "cfg-a", predictedActions: { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k1" } },
        { referenceConfigHash: "cfg-b", predictedActions: { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k2" } },
      ],
    })
    expect(result.classes).toHaveLength(2)
    expect(result.mergedClassCount).toBe(0)
  })

  it("缺状态的配置单列为覆盖缺口，不参与合并", () => {
    const result = behaviouralEquivalenceClasses({
      requiredStateIds: STATES,
      predictions: [
        { referenceConfigHash: "cfg-a", predictedActions: { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k1" } },
        { referenceConfigHash: "cfg-partial", predictedActions: { "probe-p1": "k1" } },
      ],
    })
    expect(result.coverageGaps).toEqual([
      { referenceConfigHash: "cfg-partial", missingStateIds: ["probe-p2", "probe-p6"] },
    ])
    expect(result.classes).toHaveLength(1)
  })

  it("类内成员按字节序排序，输出可复现", () => {
    const prediction = { "probe-p1": "k1", "probe-p2": "k2", "probe-p6": "k1" }
    const result = behaviouralEquivalenceClasses({
      requiredStateIds: STATES,
      predictions: [
        { referenceConfigHash: "cfg-z", predictedActions: prediction },
        { referenceConfigHash: "cfg-a", predictedActions: prediction },
      ],
    })
    expect(result.classes[0]!.memberConfigHashes).toEqual(["cfg-a", "cfg-z"])
  })
})

describe("labelConflicts", () => {
  it("同一等价类被分到不同族标签 ⇒ 报冲突", () => {
    const equivalence = behaviouralEquivalenceClasses({
      requiredStateIds: ["probe-p1"],
      predictions: [
        { referenceConfigHash: "cfg-a", predictedActions: { "probe-p1": "k1" } },
        { referenceConfigHash: "cfg-b", predictedActions: { "probe-p1": "k1" } },
      ],
    })
    const conflicts = labelConflicts(
      [
        { referenceConfigHash: "cfg-a", familyLabel: "greedy" },
        { referenceConfigHash: "cfg-b", familyLabel: "beam" },
      ],
      equivalence,
    )
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.conflictingLabels).toEqual(["beam", "greedy"])
  })

  it("同一等价类同一标签 ⇒ 无冲突", () => {
    const equivalence = behaviouralEquivalenceClasses({
      requiredStateIds: ["probe-p1"],
      predictions: [
        { referenceConfigHash: "cfg-a", predictedActions: { "probe-p1": "k1" } },
        { referenceConfigHash: "cfg-b", predictedActions: { "probe-p1": "k1" } },
      ],
    })
    expect(
      labelConflicts(
        [
          { referenceConfigHash: "cfg-a", familyLabel: "beam" },
          { referenceConfigHash: "cfg-b", familyLabel: "beam" },
        ],
        equivalence,
      ),
    ).toEqual([])
  })
})
