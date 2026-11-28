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
 * chance-agreement —— **概率型参照**的随机机会读数（t18 / t4 发现 F2）。
 *
 * 问题：Uniform Random 的 `scores` 是**均匀概率分布**，在 `exact-match` 下（并列整体记 0）
 * 恒为 0、在 `tie-aware-match` 下（被测动作属于并列集合即记 1）恒为 1。两者都是均匀分布
 * tie 集合退化造成的口径假值，都不能表达"随机机会"（实测二者与 1/|A| 相差约 20 倍与 1 倍）。
 *
 * 冻结口径（captain 裁定，2026-11-18）：
 * **随机机会 = 该参照分配给 `llmActionKey` 的概率质量**。规范化到唯一动作上时通常等于
 * `1/|A|`；若参照给多个动作分配了相同质量，仍按"分配给被测动作的那一份质量"读数，
 * 绝不再按 tie 集合折算成 0/1。
 *
 * 纪律：
 * - 只对 `scoreKind === "probability"` 的参照生效；价值型参照（Greedy / Beam / ISMCTS）
 *   一律 `not-applicable`，**不**把价值当概率。
 * - 状态级筛选完全复用 `evaluateAgreementPoint`（主队列、对齐质量、identity 完整性），
 *   本模块不另写一套队列判定。
 * - 分布未归一到 1、或被测动作不在参照的分数覆盖集合里，都是显式读数/排除原因，
 *   绝不补默认值。
 * - 确定算法的 `exact-match` / `tie-aware-match` 口径**不因本模块改变**。
 */

import {
  evaluateAgreementPoint,
  type AgreementOptions,
  type AgreementPointResult,
} from "./agreement.js"
import type { MetricsPointInput } from "./types.js"

/** 分布归一化容差：只吸收浮点求和误差（概率质量之和应为 1）。 */
export const CHANCE_DISTRIBUTION_TOLERANCE = 1e-6

export interface ChanceAgreementPointResult {
  stateId: string
  referenceKey: string
  referenceFamily: string
  /** 参照实现名（状态值表需要，与 agreement 层同源）。 */
  implementationName: string
  /** 冻结配置哈希（状态值表需要，与 agreement 层同源）。 */
  configHash: string
  searchSeed: number
  /**
   * - `scored`：可用读数（`mass` 非空）；
   * - `excluded`：状态/身份/分布不满足口径（原因见 `exclusionReasons`）；
   * - `not-applicable`：该参照的分数不是概率分布（价值型参照）。
   */
  status: "scored" | "excluded" | "not-applicable"
  /** 参照分配给被测动作的概率质量；未评分时为 null。 */
  mass: number | null
  llmActionKey: string | null
  /** 参照分数覆盖的动作数（概率分布的分母候选）。 */
  scoreSupportSize: number
  /** 分布总和（审计用；`null` = 无分数）。 */
  distributionSum: number | null
  exclusionReasons: string[]
  /** 复用 agreement 层的主队列判定结果（单一来源，便于对账）。 */
  agreement: AgreementPointResult
}

/**
 * 计算一个 (state, 参照输出) 点的 chance-agreement。
 *
 * `options.queue` 与主结果保持一致（默认主队列）；价值型参照直接 `not-applicable`。
 */
export function evaluateChanceAgreementPoint(
  point: MetricsPointInput,
  options: AgreementOptions,
): ChanceAgreementPointResult {
  const { state, prediction } = point
  const agreement = evaluateAgreementPoint(point, options)
  const base = {
    stateId: state.stateId,
    referenceKey: agreement.referenceKey,
    referenceFamily: agreement.referenceFamily,
    implementationName: agreement.implementationName,
    configHash: agreement.configHash,
    searchSeed: agreement.searchSeed,
    llmActionKey: state.llmActionKey,
    agreement,
  }

  if (prediction.scoreKind !== "probability") {
    return {
      ...base,
      status: "not-applicable",
      mass: null,
      scoreSupportSize: 0,
      distributionSum: null,
      exclusionReasons: [],
    }
  }

  const scores = prediction.scores
  const scoreKeys = scores === undefined ? [] : Object.keys(scores)
  const distributionSum =
    scores === undefined
      ? null
      : scoreKeys.reduce((sum, key) => sum + scores[key]!, 0)

  // 状态/身份层面的排除完全沿用 agreement 层的结论（含 alignmentQuality、主队列筛选）。
  if (agreement.status === "excluded") {
    return {
      ...base,
      status: "excluded",
      mass: null,
      scoreSupportSize: scoreKeys.length,
      distributionSum,
      exclusionReasons: [...agreement.exclusionReasons],
    }
  }

  const exclusionReasons: string[] = []
  if (state.llmActionKey === null) exclusionReasons.push("missing-llm-action-key")
  if (scores === undefined) exclusionReasons.push("missing-scores")
  else if (scoreKeys.length === 0) exclusionReasons.push("empty-score-support")
  else if (distributionSum === null || Math.abs(distributionSum - 1) > CHANCE_DISTRIBUTION_TOLERANCE) {
    // 概率分布必须自证归一；未归一的分布不能当随机机会。
    exclusionReasons.push("distribution-not-normalized")
  }
  for (const key of scoreKeys) {
    if (!Number.isFinite(scores![key])) exclusionReasons.push("invalid-numeric-score")
  }
  if (exclusionReasons.length > 0) {
    return {
      ...base,
      status: "excluded",
      mass: null,
      scoreSupportSize: scoreKeys.length,
      distributionSum,
      exclusionReasons: Array.from(new Set(exclusionReasons)),
    }
  }

  const llm = state.llmActionKey!
  // 被测动作不在分数覆盖集合里 ⇒ 质量是**真实的 0**（不是缺读数），并留一条读数原因。
  const mass = scores![llm] ?? 0
  return {
    ...base,
    status: "scored",
    mass,
    scoreSupportSize: scoreKeys.length,
    distributionSum,
    exclusionReasons: scores![llm] === undefined ? ["llm-action-not-in-support"] : [],
  }
}

/** 批量（保持输入顺序）。 */
export function evaluateChanceAgreementPoints(
  points: readonly MetricsPointInput[],
  options: AgreementOptions,
): ChanceAgreementPointResult[] {
  return points.map((point) => evaluateChanceAgreementPoint(point, options))
}

/** 汇总：已评分点的概率质量均值 = 随机机会期望一致率。 */
export interface ChanceAgreementSummary {
  referenceKey: string
  /** `not-applicable` 的点数（价值型参照通常等于全部点）。 */
  notApplicablePoints: number
  scoredPoints: number
  excludedPoints: number
  /** 已评分点的概率质量均值；无已评分点时 null（**不写 0**）。 */
  meanMass: number | null
  /** 已评分点的 |A| 均值（诊断：1/|A| 是否接近均值的合理性检查）。 */
  meanSupportSize: number | null
  exclusionCounts: Record<string, number>
}

export function summarizeChanceAgreement(
  results: readonly ChanceAgreementPointResult[],
): ChanceAgreementSummary {
  let scored = 0
  let excluded = 0
  let notApplicable = 0
  let massSum = 0
  let supportSum = 0
  const exclusionCounts: Record<string, number> = {}
  let referenceKey = ""
  for (const result of results) {
    referenceKey = result.referenceKey
    for (const reason of result.exclusionReasons) {
      exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1
    }
    if (result.status === "not-applicable") {
      notApplicable += 1
      continue
    }
    if (result.status === "excluded") {
      excluded += 1
      continue
    }
    scored += 1
    massSum += result.mass ?? 0
    supportSum += result.scoreSupportSize
  }
  return {
    referenceKey,
    notApplicablePoints: notApplicable,
    scoredPoints: scored,
    excludedPoints: excluded,
    meanMass: scored === 0 ? null : massSum / scored,
    meanSupportSize: scored === 0 ? null : supportSum / scored,
    exclusionCounts,
  }
}
