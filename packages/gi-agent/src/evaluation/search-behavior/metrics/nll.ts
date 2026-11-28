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
 * 可选的 NLL 辅助指标（DECISION.md §10 末段、requirements.json `metrics.nll`）。
 *
 * 只有在**分数覆盖完整**时才允许计算：
 * - 未搜索动作不能补零后进入 NLL；
 * - 被测动作不在覆盖集合里时，该状态不进入 NLL，并单独报数量；
 * - 平滑规则必须在 calibration 之前冻结，本函数不做任何"自动"平滑。
 *
 * 确定性算法没有可比分数，不生成伪造的 one-hot 分布；本函数只消费参照自己
 * 输出的分布（`distribution`），不构造分布。
 */

export type NllSmoothing =
  | { kind: "none" }
  | { kind: "add-epsilon"; epsilon: number }

export interface NllArgs {
  llmActionKey: string
  distribution: Readonly<Record<string, number>>
  /** 覆盖集合大小（缺省用分布自身的键数）。 */
  eligibleActionKeys?: readonly string[]
  /** 参照自报的分数覆盖率；给定时必须为 1。 */
  scoreCoverage?: number
  smoothing?: NllSmoothing
}

export interface NllResult {
  status: "scored" | "excluded"
  nll: number | null
  probability: number | null
  exclusionReasons: string[]
  smoothingLabel: "none" | "add-epsilon"
  distributionSize: number
}

const NORMALIZATION_EPSILON = 1e-6

/** 计算单个点的 NLL；任何覆盖缺口都返回 excluded，不给替代值。 */
export function negativeLogLikelihood(args: NllArgs): NllResult {
  const smoothing = args.smoothing ?? { kind: "none" as const }
  const smoothingLabel = smoothing.kind === "none" ? "none" : "add-epsilon"
  const exclusionReasons: string[] = []
  const keys = Object.keys(args.distribution)
  const distributionSize = keys.length

  if (typeof args.scoreCoverage === "number" && Math.abs(args.scoreCoverage - 1) > NORMALIZATION_EPSILON) {
    exclusionReasons.push("incomplete-score-coverage")
  }
  if (distributionSize === 0) {
    exclusionReasons.push("empty-distribution")
  }
  let sum = 0
  let invalid = false
  for (const key of keys) {
    const value = args.distribution[key]!
    if (!Number.isFinite(value) || value < 0 || value > 1 + NORMALIZATION_EPSILON) {
      exclusionReasons.push("invalid-numeric-score")
      invalid = true
      break
    }
    sum += value
  }
  if (!invalid && distributionSize > 0 && Math.abs(sum - 1) > NORMALIZATION_EPSILON) {
    exclusionReasons.push("distribution-not-normalized")
  }

  const coverageSize = args.eligibleActionKeys?.length ?? distributionSize
  const inDistribution = Object.prototype.hasOwnProperty.call(args.distribution, args.llmActionKey)
  const baseProbability = args.distribution[args.llmActionKey] ?? 0
  let probability = baseProbability
  if (smoothing.kind === "add-epsilon") {
    if (!Number.isFinite(smoothing.epsilon) || smoothing.epsilon <= 0) {
      exclusionReasons.push("invalid-smoothing-epsilon")
    } else if (coverageSize <= 0) {
      exclusionReasons.push("empty-coverage")
    } else {
      probability = (baseProbability + smoothing.epsilon) / (1 + smoothing.epsilon * coverageSize)
    }
  } else if (!inDistribution) {
    exclusionReasons.push("llm-action-not-in-coverage")
  } else if (baseProbability <= 0) {
    exclusionReasons.push("zero-probability")
  }

  if (exclusionReasons.length > 0) {
    return {
      status: "excluded",
      nll: null,
      probability: null,
      exclusionReasons,
      smoothingLabel,
      distributionSize,
    }
  }
  return {
    status: "scored",
    nll: -Math.log(probability),
    probability,
    exclusionReasons,
    smoothingLabel,
    distributionSize,
  }
}
