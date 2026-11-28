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
 * 行为等价类（修订稿探针节末段）。
 *
 * 规则：若两个配置在自然状态与全部探针上给出**完全相同**的动作预测，必须合并成
 * 一个行为等价类，只能输出并列或不可识别，不能分别领取不同族标签。
 *
 * 因此这里做两件事：
 * 1. 按"全部必需状态上的动作向量"分组，得到等价类；覆盖不全的配置单列，
 *    不参与合并（不能因为缺一个状态就当作"相同"）；
 * 2. 检查配置到族标签的分配：同一等价类里出现不同标签就是冲突，
 *    下游必须先把冲突消掉才能继续分类。
 */

import { compareActionKeys, sortActionKeys } from "../metrics/action-keys.js"

export interface BehaviourPrediction {
  referenceConfigHash: string
  /** `probeStateId → 该配置在该状态选的动作`。 */
  predictedActions: Readonly<Record<string, string>>
}

export interface BehaviouralEquivalenceClass {
  memberConfigHashes: string[]
  /** 该类的行为签名（每个必需状态的动作）。 */
  predictedActions: Record<string, string>
}

export interface BehaviourCoverageGap {
  referenceConfigHash: string
  missingStateIds: string[]
}

export interface BehaviouralEquivalenceResult {
  classes: BehaviouralEquivalenceClass[]
  coverageGaps: BehaviourCoverageGap[]
  /** 只有 1 个成员的类：它们没有等价伙伴，不构成"无法区分"。 */
  singletonCount: number
  /** 成员数 ≥ 2 的类数量。 */
  mergedClassCount: number
}

export interface BuildEquivalenceArgs {
  predictions: readonly BehaviourPrediction[]
  /** 参与比较的全部状态（自然状态 + 探针状态）。 */
  requiredStateIds: readonly string[]
}

function signatureOf(
  prediction: BehaviourPrediction,
  requiredStateIds: readonly string[],
): string | null {
  const parts: string[] = []
  for (const stateId of requiredStateIds) {
    const actionKey = prediction.predictedActions[stateId]
    if (actionKey === undefined) return null
    parts.push(`${stateId}=${actionKey}`)
  }
  return parts.join("\u0001")
}

/** 按完整行为向量分组。 */
export function behaviouralEquivalenceClasses(
  args: BuildEquivalenceArgs,
): BehaviouralEquivalenceResult {
  const required = sortActionKeys(args.requiredStateIds)
  const groups = new Map<string, BehaviourPrediction[]>()
  const coverageGaps: BehaviourCoverageGap[] = []

  for (const prediction of args.predictions) {
    const missing = required.filter(
      (stateId) => prediction.predictedActions[stateId] === undefined,
    )
    if (missing.length > 0) {
      coverageGaps.push({ referenceConfigHash: prediction.referenceConfigHash, missingStateIds: missing })
      continue
    }
    const signature = signatureOf(prediction, required)!
    const group = groups.get(signature)
    if (group) group.push(prediction)
    else groups.set(signature, [prediction])
  }

  const classes: BehaviouralEquivalenceClass[] = []
  for (const group of groups.values()) {
    const memberConfigHashes = group
      .map((prediction) => prediction.referenceConfigHash)
      .sort(compareActionKeys)
    const predictedActions: Record<string, string> = {}
    for (const stateId of required) predictedActions[stateId] = group[0]!.predictedActions[stateId]!
    classes.push({ memberConfigHashes, predictedActions })
  }
  classes.sort((a, b) => compareActionKeys(a.memberConfigHashes[0]!, b.memberConfigHashes[0]!))
  const merged = classes.filter((entry) => entry.memberConfigHashes.length >= 2)
  return {
    classes,
    coverageGaps,
    singletonCount: classes.length - merged.length,
    mergedClassCount: merged.length,
  }
}

export interface ConfigFamilyLabel {
  referenceConfigHash: string
  familyLabel: string
}

export interface LabelConflict {
  memberConfigHashes: string[]
  conflictingLabels: string[]
}

/**
 * 检查"同一等价类里被分到不同族标签"的冲突。
 *
 * 冲突存在时，下游不得给出 `closest-single-family`；要么合并标签为并列，
 * 要么补做能区分它们的探针/分层。
 */
export function labelConflicts(
  assignments: readonly ConfigFamilyLabel[],
  equivalence: BehaviouralEquivalenceResult,
): LabelConflict[] {
  const labelByConfig = new Map<string, string>()
  for (const assignment of assignments) {
    labelByConfig.set(assignment.referenceConfigHash, assignment.familyLabel)
  }
  const conflicts: LabelConflict[] = []
  for (const entry of equivalence.classes) {
    const labels = new Set<string>()
    for (const configHash of entry.memberConfigHashes) {
      const label = labelByConfig.get(configHash)
      if (label !== undefined) labels.add(label)
    }
    if (labels.size > 1) {
      conflicts.push({
        memberConfigHashes: [...entry.memberConfigHashes],
        conflictingLabels: [...labels].sort(compareActionKeys),
      })
    }
  }
  return conflicts
}
