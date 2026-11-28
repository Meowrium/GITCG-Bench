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
 * Top-1 action agreement（DECISION.md §10）。
 *
 * 两个口径：
 * - `exact-match`（主口径）：并列集合只有一项且等于被测动作才记 1；多项并列记 0，
 *   并计入并列率。并列集合本身由参照的**有效分数**按冻结容差确定。
 * - `tie-aware-match`（敏感性）：被测动作属于冻结并列集合即记 1。
 *
 * 两种口径回答的是不同问题，分类只能用 manifest 指定的一种；本模块同时支持，
 * 但调用方必须同时算出另一种作为敏感性分析。
 *
 * 队列隔离：主队列固定为 `(decisionSource=rule-native, runtimeGate=none)` 且
 * `selectedForPrimary=true`；`chance-applied` / `fallback` 各自另开队列报告，
 * 不得混入主结果（要求见 requirements.json `decisionSource`）。
 */

import {
  STATE_EXCLUSION_CODES,
  referenceKeyOf,
  type AgreementMode,
  type DecisionSource,
  type MetricsPointInput,
  type RuntimeGate,
  type StateRecordInput,
} from "./types.js"
import { validateReferenceOutput, type PredictionValidationOptions } from "./validity.js"

/** 一个报告队列的纳入条件。 */
export interface AgreementQueue {
  /** 要求 `selectedForPrimary`；主队列为 true。 */
  requirePrimarySelection: boolean
  /** 允许保留的状态级排除原因；主队列为空数组。 */
  allowedStateExclusionReasons: readonly string[]
  /** 允许的决策来源。 */
  allowedDecisionSources: readonly DecisionSource[]
  /** 允许的运行时接管。 */
  allowedRuntimeGates: readonly RuntimeGate[]
}

/** 主队列：rule-native + runtimeGate=none + 已选入主结果且无排除原因。 */
export const PRIMARY_QUEUE: AgreementQueue = {
  requirePrimarySelection: true,
  allowedStateExclusionReasons: [],
  allowedDecisionSources: ["rule-native"],
  allowedRuntimeGates: ["none"],
}

/** 决策来源分列队列（chance-applied / fallback 各自单独报告，不混入主结果）。 */
export function decisionSourceQueue(decisionSource: DecisionSource): AgreementQueue {
  return {
    requirePrimarySelection: false,
    allowedStateExclusionReasons: [
      STATE_EXCLUSION_CODES.samplingCap,
    ],
    allowedDecisionSources: [decisionSource],
    allowedRuntimeGates: ["none"],
  }
}

export interface AgreementOptions {
  mode: AgreementMode
  queue?: AgreementQueue
  validation?: PredictionValidationOptions
}

/** 一个 (state, 参照输出) 点的 agreement 结果。 */
export interface AgreementPointResult {
  stateId: string
  /** 族 + 实现名 + 配置哈希，供估计量分组。 */
  referenceKey: string
  referenceFamily: string
  implementationName: string
  configHash: string
  searchSeed: number
  mode: AgreementMode
  status: "scored" | "excluded"
  /** `status=scored` 时为 0/1；`excluded` 时为 null。 */
  agreement: 0 | 1 | null
  tieSet: string[]
  tieSetSize: number
  tieSetSource: "scores" | "tieActionKeys" | "none"
  /** 多项并列（`exact-match` 下该点必记 0）。 */
  multiwayTie: boolean
  /** 并列集合按字节序的首项；无并列集合时为 null。 */
  referenceActionKey: string | null
  llmActionKey: string | null
  exclusionReasons: string[]
}

function stateLevelReasons(state: StateRecordInput, queue: AgreementQueue): string[] {
  const reasons: string[] = []
  if (queue.requirePrimarySelection && !state.selectedForPrimary) {
    reasons.push("not-selected-for-primary")
  }
  if (state.alignmentQuality === "partial") {
    reasons.push(STATE_EXCLUSION_CODES.ambiguousActionIdentity)
  }
  if (state.llmActionKey === null) {
    reasons.push(STATE_EXCLUSION_CODES.missingActionIdentity)
  }
  for (const reason of state.exclusionReasons ?? []) {
    if (!queue.allowedStateExclusionReasons.includes(reason) && !reasons.includes(reason)) {
      reasons.push(reason)
    }
  }
  if (!queue.allowedDecisionSources.includes(state.decisionSource)) {
    reasons.push(
      state.decisionSource === "unknown"
        ? STATE_EXCLUSION_CODES.decisionSourceUnknown
        : "decision-source-not-allowed",
    )
  }
  if (!queue.allowedRuntimeGates.includes(state.runtimeGate)) {
    reasons.push(STATE_EXCLUSION_CODES.runtimeGateApplied)
  }
  return reasons
}

/**
 * 计算单个点的 agreement。
 *
 * 任何一侧不满足口径（状态被排除、参照输出不完整、动作身份不完整）时，
 * `status=excluded`、`agreement=null`，原因写进 `exclusionReasons`；
 * 绝不把缺失读数当成 0 或 1。
 */
export function evaluateAgreementPoint(
  point: MetricsPointInput,
  options: AgreementOptions,
): AgreementPointResult {
  const queue = options.queue ?? PRIMARY_QUEUE
  const { state, prediction } = point
  const diagnostics = validateReferenceOutput(state, prediction, options.validation)
  const exclusionReasons = stateLevelReasons(state, queue)
  for (const reason of diagnostics.reasons) {
    if (!exclusionReasons.includes(reason)) exclusionReasons.push(reason)
  }
  const tieSet = diagnostics.tieSet
  const referenceActionKey = tieSet[0] ?? null
  const multiwayTie = tieSet.length > 1
  const base = {
    stateId: state.stateId,
    referenceKey: referenceKeyOf(prediction),
    referenceFamily: prediction.referenceFamily,
    implementationName: prediction.implementationName,
    configHash: prediction.configHash,
    searchSeed: prediction.searchSeed,
    mode: options.mode,
    tieSet,
    tieSetSize: tieSet.length,
    tieSetSource: diagnostics.tieSetSource,
    multiwayTie,
    referenceActionKey,
    llmActionKey: state.llmActionKey,
  }

  if (exclusionReasons.length > 0 || state.llmActionKey === null || tieSet.length === 0) {
    if (tieSet.length === 0 && !exclusionReasons.includes("empty-tie-set")) {
      exclusionReasons.push("empty-tie-set")
    }
    return { ...base, status: "excluded", agreement: null, exclusionReasons }
  }

  const llm = state.llmActionKey
  if (options.mode === "exact-match") {
    const agreement: 0 | 1 = tieSet.length === 1 && tieSet[0] === llm ? 1 : 0
    return { ...base, status: "scored", agreement, exclusionReasons }
  }
  const agreement: 0 | 1 = tieSet.includes(llm) ? 1 : 0
  return { ...base, status: "scored", agreement, exclusionReasons }
}

/** 批量计算（保持输入顺序）。 */
export function evaluateAgreementPoints(
  points: readonly MetricsPointInput[],
  options: AgreementOptions,
): AgreementPointResult[] {
  return points.map((point) => evaluateAgreementPoint(point, options))
}

/** agreement 汇总读数：只统计已评分的点，排除原因按次数计数。 */
export interface AgreementSummary {
  mode: AgreementMode
  scoredPoints: number
  excludedPoints: number
  /** 已评分点中 agreement=1 的比例；无已评分点时为 null。 */
  agreement: number | null
  /** 已评分点中多项并列的比例（`exact-match` 下这些点记 0）。 */
  multiwayTieRate: number | null
  exclusionCounts: Record<string, number>
  stateCount: number
}

export function summarizeAgreement(
  results: readonly AgreementPointResult[],
  mode: AgreementMode,
): AgreementSummary {
  let scored = 0
  let hits = 0
  let multiway = 0
  let excluded = 0
  const exclusionCounts: Record<string, number> = {}
  const states = new Set<string>()
  for (const result of results) {
    states.add(result.stateId)
    for (const reason of result.exclusionReasons) {
      exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1
    }
    if (result.status !== "scored") {
      excluded += 1
      continue
    }
    scored += 1
    if (result.agreement === 1) hits += 1
    if (result.multiwayTie) multiway += 1
  }
  return {
    mode,
    scoredPoints: scored,
    excludedPoints: excluded,
    agreement: scored === 0 ? null : hits / scored,
    multiwayTieRate: scored === 0 ? null : multiway / scored,
    exclusionCounts,
    stateCount: states.size,
  }
}
