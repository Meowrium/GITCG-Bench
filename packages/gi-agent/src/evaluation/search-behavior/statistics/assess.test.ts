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
import { assessClassification, findVerdict, type AssessmentInput } from "./assess.js"
import type { PairedVerdict } from "./verdicts.js"

const RANDOM = "uniform-random|impl|cfg"
const GREEDY = "greedy-public-value|impl|cfg"
const BEAM = "controlled-beam-public-value|impl|cfg"

function verdictOf(
  referenceA: string,
  referenceB: string,
  kind: PairedVerdict["kind"],
  dominant: PairedVerdict["dominant"] = null,
): PairedVerdict {
  return {
    comparisonId: `${referenceA}|${referenceB}`,
    referenceA,
    referenceB,
    estimator: "plan-macro",
    kind,
    dominant,
    pointEstimate: 0,
    interval: kind === "dominance" ? [0.1, 0.2] : [-0.01, 0.01],
    delta: 0.02,
    reasons: [],
  }
}

function baseInput(overrides: Partial<AssessmentInput> = {}): AssessmentInput {
  return {
    estimator: "plan-macro",
    track: "A",
    delta: 0.02,
    pointEstimates: { [RANDOM]: 0.1, [GREEDY]: 0.6, [BEAM]: 0.3 },
    verdicts: [verdictOf(GREEDY, BEAM, "dominance", "a")],
    randomReferenceKey: RANDOM,
    replicatesValid: 2000,
    minimumValidReplicates: 1900,
    commonValidStates: 1500,
    minimumCommonValidStates: 1000,
    lineageCounts: { calibration: 1, validation: 1, test: 3 },
    minimumLineages: { calibration: 1, validation: 1, test: 3 },
    probeGate: { complete: true, reasons: [] },
    equivalenceGate: { unresolvedClasses: 0 },
    ...overrides,
  }
}

describe("闸门", () => {
  it("全部通过时给出候选，但明确 candidateOnly 且不出现最终标签字段", () => {
    const result = assessClassification(baseInput())
    expect(result.candidateOnly).toBe(true)
    expect(result.labelAuthority).toBe("decision-owner")
    expect(result.closestSingleFamilyCandidate).toEqual({ referenceKey: GREEDY })
    expect(result.gates.every((gate) => gate.status === "pass")).toBe(true)
    expect(Object.keys(result)).not.toContain("label")
    expect(Object.keys(result)).not.toContain("finalLabel")
    expect(result.notes.join(" ")).toMatch(/final research label/)
  })

  it("replicate 不足 ⇒ 不给候选，原因可读", () => {
    const result = assessClassification(baseInput({ replicatesValid: 1200 }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("insufficient-replicates"))).toBe(true)
  })

  it("共同有效状态不足 ⇒ 不给候选", () => {
    const result = assessClassification(baseInput({ commonValidStates: 999 }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("insufficient-common-valid-states"))).toBe(true)
  })

  it("谱系不足（test 只有 2 个）⇒ 不给候选", () => {
    const result = assessClassification(
      baseInput({ lineageCounts: { calibration: 1, validation: 1, test: 2 } }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("insufficient-lineages"))).toBe(true)
  })

  it("必要探针不一致 ⇒ 不给候选", () => {
    const result = assessClassification(
      baseInput({ probeGate: { complete: false, reasons: ["probe-failed:P2"] } }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("required-probe-inconsistent"))).toBe(
      true,
    )
  })

  it("存在未解决行为等价类 ⇒ 不给候选", () => {
    const result = assessClassification(
      baseInput({ equivalenceGate: { unresolvedClasses: 1, details: ["cfg-a,cfg-b"] } }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(
      result.blockingReasons.some((reason) => reason.includes("unresolved-behavioural-equivalence")),
    ).toBe(true)
  })

  it("冻结证明缺失或未冻结 ⇒ 不给候选", () => {
    const blocked = assessClassification(
      baseInput({ freezeAttestation: { testFrozen: false, deltaFrozenBeforeTest: true } }),
    )
    expect(blocked.closestSingleFamilyCandidate).toBeNull()
    expect(blocked.blockingReasons.some((reason) => reason.includes("freeze-attestation-missing"))).toBe(
      true,
    )

    const frozen = assessClassification(
      baseInput({ freezeAttestation: { testFrozen: true, deltaFrozenBeforeTest: true } }),
    )
    expect(frozen.closestSingleFamilyCandidate).toEqual({ referenceKey: GREEDY })
  })

  it("使用非冻结主估计量 ⇒ 不给候选", () => {
    const result = assessClassification(baseInput({ frozenPrimaryEstimator: "state-micro" }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(
      result.blockingReasons.some((reason) => reason.includes("estimator-not-frozen-primary")),
    ).toBe(true)
  })

  it("工程预试模式一律不给候选", () => {
    const result = assessClassification(baseInput({ engineeringOnly: true }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("engineering-only-run-cannot-label"))).toBe(
      true,
    )
  })
})

describe("closest-single-family 候选条件", () => {
  it("对每个非随机竞争者都优超、且相对 Random 优势大于 delta ⇒ 候选成立", () => {
    const result = assessClassification(baseInput())
    expect(result.closestSingleFamilyCandidate?.referenceKey).toBe(GREEDY)
  })

  it("有一个竞争者未被优超 ⇒ 候选不成立", () => {
    const result = assessClassification(
      baseInput({ verdicts: [verdictOf(GREEDY, BEAM, "insufficient")] }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("no-dominance-over"))).toBe(true)
  })

  it("相对 Random 的优势不超过 delta ⇒ 候选不成立", () => {
    const result = assessClassification(
      baseInput({ pointEstimates: { [RANDOM]: 0.59, [GREEDY]: 0.6, [BEAM]: 0.3 } }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(
      result.blockingReasons.some((reason) => reason.includes("random-advantage-not-above-delta")),
    ).toBe(true)
  })

  it("随机参照点估计最高 ⇒ 不给任何族标签（相对 Random 未达门槛）", () => {
    const result = assessClassification(
      baseInput({
        pointEstimates: { [RANDOM]: 0.9, [GREEDY]: 0.6, [BEAM]: 0.3 },
        verdicts: [verdictOf(GREEDY, BEAM, "dominance", "a")],
      }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(
      result.blockingReasons.some((reason) => reason.includes("random-advantage-not-above-delta")),
    ).toBe(true)
  })

  it("逐一排除谱系后排名改变 ⇒ 候选不成立", () => {
    const rows = ["lin-a", "lin-b", "lin-c"].flatMap((lineageId, lineageIndex) => [
      {
        lineageId,
        gameId: `game-${lineageIndex}`,
        stateId: `state-${lineageIndex}`,
        samplingWeight: 1,
        split: "test" as const,
      },
    ])
    const loo = {
      focalKey: GREEDY,
      estimator: "plan-macro" as const,
      delta: 0.02,
      lineageIds: ["lin-a", "lin-b", "lin-c"],
      full: { estimates: {}, leader: GREEDY, margins: {} },
      perExclusion: [],
      rankingChanged: true,
      marginBelowDelta: [],
    }
    expect(rows).toHaveLength(3)
    const result = assessClassification(baseInput({ leaveOneLineageOut: loo }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("single-lineage-dependence"))).toBe(
      true,
    )
  })
})

describe("statistical-tie 候选条件", () => {
  it("预登记并列集合内配对等效、集合外无族优超 ⇒ 并列候选成立", () => {
    const tieA = "controlled-beam-public-value|impl|cfg-w2"
    const tieB = "controlled-beam-public-value|impl|cfg-w4"
    const result = assessClassification(
      baseInput({
        pointEstimates: { [RANDOM]: 0.1, [tieA]: 0.5, [tieB]: 0.5, [GREEDY]: 0.2 },
        verdicts: [
          verdictOf(tieA, tieB, "equivalence"),
          verdictOf(tieA, GREEDY, "dominance", "a"),
          verdictOf(tieB, GREEDY, "dominance", "a"),
        ],
        tieSet: { referenceKeys: [tieA, tieB], preregistered: true },
      }),
    )
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.statisticalTieCandidate?.referenceKeys).toEqual([tieA, tieB])
  })

  it("并列集合内有配对不等效 ⇒ 不给并列候选", () => {
    const tieA = "controlled-beam-public-value|impl|cfg-w2"
    const tieB = "controlled-beam-public-value|impl|cfg-w4"
    const result = assessClassification(
      baseInput({
        pointEstimates: { [RANDOM]: 0.1, [tieA]: 0.5, [tieB]: 0.5, [GREEDY]: 0.2 },
        verdicts: [verdictOf(tieA, tieB, "insufficient"), verdictOf(tieA, GREEDY, "dominance", "a")],
        tieSet: { referenceKeys: [tieA, tieB], preregistered: true },
      }),
    )
    expect(result.statisticalTieCandidate).toBeNull()
    expect(result.blockingReasons.some((reason) => reason.includes("tie-set-not-equivalent"))).toBe(true)
  })

  it("并列集合未预登记 ⇒ 不给并列候选", () => {
    const tieA = "controlled-beam-public-value|impl|cfg-w2"
    const tieB = "controlled-beam-public-value|impl|cfg-w4"
    const result = assessClassification(
      baseInput({
        pointEstimates: { [RANDOM]: 0.1, [tieA]: 0.5, [tieB]: 0.5 },
        verdicts: [verdictOf(tieA, tieB, "equivalence")],
        tieSet: { referenceKeys: [tieA, tieB], preregistered: false },
      }),
    )
    expect(result.statisticalTieCandidate).toBeNull()
    expect(result.blockingReasons).toContain("tie-set-not-preregistered")
  })
})

describe("findVerdict", () => {
  it("反向条目翻转优超方向", () => {
    const verdicts = [verdictOf(GREEDY, BEAM, "dominance", "a")]
    expect(findVerdict(verdicts, GREEDY, BEAM)).toEqual({ kind: "dominance", dominant: "a" })
    expect(findVerdict(verdicts, BEAM, GREEDY)).toEqual({ kind: "dominance", dominant: "b" })
  })

  it("找不到时返回 null（按证据不足处理）", () => {
    expect(findVerdict([], "a", "b")).toBeNull()
  })
})

describe("t27：random-advantage 只能用 chance-mass 值", () => {
  it("randomValueKind=chance-mass ⇒ 候选照常给出", () => {
    const result = assessClassification(baseInput({ randomValueKind: "chance-mass" }))
    expect(result.closestSingleFamilyCandidate).toEqual({ referenceKey: GREEDY })
    expect(result.blockingReasons).not.toContain(
      "random-reference-value-kind-not-chance-mass (agreement)",
    )
  })

  it("randomValueKind=agreement ⇒ 直接阻断候选（不退化成 exact/tie-aware）", () => {
    const result = assessClassification(baseInput({ randomValueKind: "agreement" }))
    expect(result.closestSingleFamilyCandidate).toBeNull()
    expect(result.statisticalTieCandidate).toBeNull()
    expect(
      result.blockingReasons.some((reason) =>
        reason.startsWith("random-reference-value-kind-not-chance-mass"),
      ),
    ).toBe(true)
  })
})
