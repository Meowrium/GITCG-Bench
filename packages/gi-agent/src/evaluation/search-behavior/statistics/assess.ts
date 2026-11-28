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

/**
 * 分类**前置闸门**与候选结论复算（`candidateOnly`）。
 *
 * 本模块的产物不是研究标签：它只按冻结规则复算"如果全部闸门通过，冻结规则会把
 * 结论指向哪里"，并用 `candidateOnly: true` / `labelAuthority: "decision-owner"`
 * 标明最终标签由决策角色（t7）签发。三个理由：
 *
 * 1. `stratified-mixture` 需要预先登记的分层、validation/test 方向一致性和
 *    分层样本量闸门，这些输入不在 metrics/statistics 的职责内；
 * 2. "查看 test 后不得修改规则"是流程约束，不是函数能自证的属性；
 * 3. 报告限定 Track A/B 的措辞与探针解释属于决策文本，不属于数值计算。
 *
 * 闸门失败时**不输出**任何候选（返回两个 null），并把每个阻断原因写进
 * `blockingReasons`。这保证"样本不足 / replicate 不足 / 谱系不足 / 探针不一致"
 * 这些情况只能落到 `unidentified`，不会被误读成并列或优超。
 */

import { AnalysisError } from "./errors.js"
import type { EstimatorId } from "../metrics/types.js"
import type { LeaveOneLineageOutResult } from "./sensitivity.js"
import type { PairedVerdict, VerdictDirection, VerdictKind } from "./verdicts.js"

export interface LineageCounts {
  calibration: number
  validation: number
  test: number
}

export interface ProbeGateInput {
  /** 预先指定的必要探针是否全部通过（含"没有未解决的行为等价类"）。 */
  complete: boolean
  reasons: readonly string[]
}

export interface EquivalenceGateInput {
  /** 未解决的行为等价类数量（>0 时不能给唯一族标签）。 */
  unresolvedClasses: number
  details?: readonly string[]
}

export interface AssessmentInput {
  estimator: EstimatorId
  track: "A" | "B"
  delta: number
  pointEstimates: Readonly<Record<string, number>>
  verdicts: readonly PairedVerdict[]
  /** 随机机会参照的键；随机参照不领取族标签。 */
  randomReferenceKey: string
  /**
   * 随机参照点估计的**值语义**（默认 `chance-mass`）。
   *
   * 冻结口径：random-advantage 必须用随机机会质量（`chanceMass`）的层级估计，
   * 不得用 Uniform Random 的 exact / tie-aware（均匀分布 tie 集合退化 ⇒ 恒 0/1）。
   * 传入其它值 ⇒ 直接阻断候选（`random-reference-value-kind-not-chance-mass`）。
   */
  randomValueKind?: "chance-mass" | "agreement"
  replicatesValid: number
  minimumValidReplicates: number
  commonValidStates: number
  minimumCommonValidStates: number
  lineageCounts: LineageCounts
  minimumLineages: LineageCounts
  probeGate: ProbeGateInput
  equivalenceGate: EquivalenceGateInput
  leaveOneLineageOut?: LeaveOneLineageOutResult
  /** 预先登记的并列集合（validation 上登记）。 */
  tieSet?: { referenceKeys: readonly string[]; preregistered: boolean }
  /** 工程预试模式：一律不给候选。 */
  engineeringOnly?: boolean
  /**
   * 冻结证明。给出时作为硬闸门：`testFrozen=false` 或
   * `deltaFrozenBeforeTest=false` 一律不给候选。
   * 不给出时结果 notes 会注明"冻结证明缺失"，由决策角色自行核对。
   */
  freezeAttestation?: { testFrozen: boolean; deltaFrozenBeforeTest: boolean }
  /** 预先冻结的主估计量；给出时必须与本次计算使用的估计量一致。 */
  frozenPrimaryEstimator?: EstimatorId
}

export interface AssessmentGate {
  id: string
  status: "pass" | "fail"
  reason: string | null
}

export interface AssessmentResult {
  candidateOnly: true
  labelAuthority: "decision-owner"
  estimator: EstimatorId
  track: "A" | "B"
  delta: number
  gates: AssessmentGate[]
  blockingReasons: string[]
  closestSingleFamilyCandidate: { referenceKey: string } | null
  statisticalTieCandidate: { referenceKeys: string[] } | null
  notes: string[]
}

interface DirectionalVerdict {
  kind: VerdictKind
  dominant: VerdictDirection
}

/** 在 verdict 列表里按 (a, b) 找结论；反向条目自动翻转优超方向。 */
export function findVerdict(
  verdicts: readonly PairedVerdict[],
  referenceA: string,
  referenceB: string,
): DirectionalVerdict | null {
  for (const verdict of verdicts) {
    if (verdict.referenceA === referenceA && verdict.referenceB === referenceB) {
      return { kind: verdict.kind, dominant: verdict.dominant }
    }
    if (verdict.referenceA === referenceB && verdict.referenceB === referenceA) {
      const flipped: VerdictDirection =
        verdict.dominant === null ? null : verdict.dominant === "a" ? "b" : "a"
      return { kind: verdict.kind, dominant: flipped }
    }
  }
  return null
}

function gate(id: string, passed: boolean, reason: string | null): AssessmentGate {
  return { id, status: passed ? "pass" : "fail", reason: passed ? null : reason }
}

function topByPointEstimate(
  pointEstimates: Readonly<Record<string, number>>,
  excludedKey: string,
): { key: string | null; value: number | null; tied: string[] } {
  const entries = Object.entries(pointEstimates).filter(([key]) => key !== excludedKey)
  if (entries.length === 0) return { key: null, value: null, tied: [] }
  let best = Number.NEGATIVE_INFINITY
  for (const [, value] of entries) best = Math.max(best, value)
  const tied = entries.filter(([, value]) => value === best).map(([key]) => key)
  return {
    key: tied.length === 1 ? tied[0]! : null,
    value: best,
    tied,
  }
}

/**
 * 复算候选结论。
 *
 * 只使用冻结的主估计量、冻结 `delta`、预登记比较集合与必要探针闸门；
 * 不读 test 结果做选择（本函数不知道也不区分 split）。
 */
export function assessClassification(input: AssessmentInput): AssessmentResult {
  if (!Number.isFinite(input.delta) || input.delta <= 0) {
    throw new AnalysisError(
      "invalid-config",
      `assessClassification: delta must be positive, got ${String(input.delta)}`,
    )
  }
  const gates: AssessmentGate[] = []
  const blockingReasons: string[] = []

  gates.push(
    gate(
      "replicates",
      input.replicatesValid >= input.minimumValidReplicates,
      `insufficient-replicates: ${input.replicatesValid} < ${input.minimumValidReplicates}`,
    ),
  )
  gates.push(
    gate(
      "common-valid-states",
      input.commonValidStates >= input.minimumCommonValidStates,
      `insufficient-common-valid-states: ${input.commonValidStates} < ${input.minimumCommonValidStates}`,
    ),
  )
  const lineageShortfall: string[] = []
  for (const split of ["calibration", "validation", "test"] as const) {
    if (input.lineageCounts[split] < input.minimumLineages[split]) {
      lineageShortfall.push(
        `${split}: ${input.lineageCounts[split]} < ${input.minimumLineages[split]}`,
      )
    }
  }
  gates.push(
    gate(
      "lineages",
      lineageShortfall.length === 0,
      `insufficient-lineages (${lineageShortfall.join(", ")})`,
    ),
  )
  gates.push(
    gate(
      "probes",
      input.probeGate.complete,
      `required-probe-inconsistent (${input.probeGate.reasons.join(", ") || "unspecified"})`,
    ),
  )
  gates.push(
    gate(
      "behavioural-equivalence",
      input.equivalenceGate.unresolvedClasses === 0,
      `unresolved-behavioural-equivalence (${input.equivalenceGate.unresolvedClasses} class(es)${
        input.equivalenceGate.details?.length ? `: ${input.equivalenceGate.details.join(", ")}` : ""
      })`,
    ),
  )
  if (input.leaveOneLineageOut) {
    const loo = input.leaveOneLineageOut
    const passed = !loo.rankingChanged && loo.marginBelowDelta.length === 0
    gates.push(
      gate(
        "leave-one-lineage-out",
        passed,
        `single-lineage-dependence (${loo.rankingChanged ? "ranking changed" : "margin ≤ delta"})`,
      ),
    )
  }
  if (input.engineeringOnly === true) {
    gates.push(gate("formal-splits", false, "engineering-only-run-cannot-label"))
  }
  if (input.freezeAttestation) {
    const frozen =
      input.freezeAttestation.testFrozen && input.freezeAttestation.deltaFrozenBeforeTest
    gates.push(
      gate(
        "freeze-attestation",
        frozen,
        `freeze-attestation-missing (testFrozen=${String(input.freezeAttestation.testFrozen)}, deltaFrozenBeforeTest=${String(input.freezeAttestation.deltaFrozenBeforeTest)})`,
      ),
    )
  }
  if (input.frozenPrimaryEstimator && input.frozenPrimaryEstimator !== input.estimator) {
    gates.push(
      gate(
        "frozen-primary-estimator",
        false,
        `estimator-not-frozen-primary (${input.estimator} vs ${input.frozenPrimaryEstimator})`,
      ),
    )
  }

  for (const entry of gates) {
    if (entry.status === "fail" && entry.reason) blockingReasons.push(entry.reason)
  }

  const notes: string[] = [
    "candidateOnly: final research label belongs to the decision owner (stratified-mixture, track scoping, report wording).",
  ]
  const allGatesPassed = gates.every((entry) => entry.status === "pass")

  const referenceKeys = Object.keys(input.pointEstimates)
  const randomKey = input.randomReferenceKey
  if (!referenceKeys.includes(randomKey)) {
    throw new AnalysisError(
      "invalid-input",
      `assessClassification: randomReferenceKey ${randomKey} not present in pointEstimates`,
    )
  }

  let closestSingleFamilyCandidate: { referenceKey: string } | null = null
  let statisticalTieCandidate: { referenceKeys: string[] } | null = null

  // 随机参照的值语义闸门：不是 chance-mass 就不允许算 random-advantage / 给候选。
  const randomValueKindOk =
    input.randomValueKind === undefined || input.randomValueKind === "chance-mass"
  if (!randomValueKindOk) {
    blockingReasons.push(
      `random-reference-value-kind-not-chance-mass (${input.randomValueKind})`,
    )
  }

  if (allGatesPassed) {
    const top = topByPointEstimate(input.pointEstimates, randomKey)
    if (top.tied.length > 1) {
      blockingReasons.push("top-point-estimate-tied")
    } else if (top.key !== null) {
      const focal = top.key
      const dominanceFailures: string[] = []
      for (const competitor of referenceKeys) {
        if (competitor === focal || competitor === randomKey) continue
        const verdict = findVerdict(input.verdicts, focal, competitor)
        if (!verdict || verdict.kind !== "dominance" || verdict.dominant !== "a") {
          dominanceFailures.push(competitor)
        }
      }
      const randomAdvantage = input.pointEstimates[focal]! - input.pointEstimates[randomKey]!
      if (dominanceFailures.length > 0) {
        blockingReasons.push(`no-dominance-over (${dominanceFailures.join(", ")})`)
      }
      if (!(randomAdvantage > input.delta)) {
        blockingReasons.push(`random-advantage-not-above-delta (${randomAdvantage})`)
      }
      if (dominanceFailures.length === 0 && randomAdvantage > input.delta && randomValueKindOk) {
        closestSingleFamilyCandidate = { referenceKey: focal }
      }
    }
  }

  if (allGatesPassed && !closestSingleFamilyCandidate && input.tieSet) {
    if (!input.tieSet.preregistered) {
      blockingReasons.push("tie-set-not-preregistered")
    } else if (input.tieSet.referenceKeys.length < 2) {
      blockingReasons.push("tie-set-too-small")
    } else {
      const members = input.tieSet.referenceKeys
      const insideEquivalence: string[] = []
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const verdict = findVerdict(input.verdicts, members[i]!, members[j]!)
          if (!verdict || verdict.kind !== "equivalence") {
            insideEquivalence.push(`${members[i]}#${members[j]}`)
          }
        }
      }
      const outsideDominance: string[] = []
      for (const outside of referenceKeys) {
        if (members.includes(outside)) continue
        for (const member of members) {
          const verdict = findVerdict(input.verdicts, member, outside)
          if (verdict && verdict.kind === "dominance" && verdict.dominant === "b") {
            outsideDominance.push(`${outside}>${member}`)
          }
        }
      }
      if (insideEquivalence.length > 0) {
        blockingReasons.push(`tie-set-not-equivalent (${insideEquivalence.join(", ")})`)
      }
      if (outsideDominance.length > 0) {
        blockingReasons.push(`outside-family-dominates-tie-set (${outsideDominance.join(", ")})`)
      }
      if (insideEquivalence.length === 0 && outsideDominance.length === 0) {
        statisticalTieCandidate = { referenceKeys: [...members] }
      }
    }
  } else if (allGatesPassed && !closestSingleFamilyCandidate && !input.tieSet) {
    blockingReasons.push("no-preregistered-tie-set")
  }

  notes.push(
    "stratified-mixture is not derived here: it requires preregistered strata with validation/test direction agreement and the same multiple-comparison family.",
  )
  if (!input.freezeAttestation) {
    notes.push("freeze attestation absent: caller must prove test was frozen before this assessment.")
  }
  if (input.engineeringOnly === true) {
    notes.push("engineering-only mode: no candidate is emitted even if gates were relaxed.")
  }

  return {
    candidateOnly: true,
    labelAuthority: "decision-owner",
    estimator: input.estimator,
    track: input.track,
    delta: input.delta,
    gates,
    blockingReasons,
    closestSingleFamilyCandidate,
    statisticalTieCandidate,
    notes,
  }
}
