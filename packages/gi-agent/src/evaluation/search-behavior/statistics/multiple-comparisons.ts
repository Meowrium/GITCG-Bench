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
 * 多重比较：Bonferroni 同时（percentile）区间（DECISION.md §11）。
 *
 * 冻结口径：validation 在 test 之前冻结全部确认性比较及其数量 `m`，
 * 每个比较取 `1 - 0.05/m` 的双侧配对 percentile 区间。`m` 可以大于实际比较数
 * （例如把后续可能加入的比较预先计入），但不允许小于它 —— 后者等于放宽阈值。
 *
 * 区间只由**配对差**的 replicate 分布算出；两条独立区间的重叠关系与这里无关。
 */

import { AnalysisError } from "./errors.js"
import { percentileInterval } from "./quantile.js"
import type { EstimatorId } from "../metrics/types.js"
import { FAMILY_WISE_ALPHA } from "./types.js"
import type { PairedDifferenceSample } from "./bootstrap.js"

export interface SimultaneousInterval {
  comparisonId: string
  referenceA: string
  referenceB: string
  estimator: EstimatorId
  /** 点估计差 `A - B`。 */
  pointEstimate: number
  /** 同时区间；证据不足（replicate 不够）时为 null。 */
  interval: [number, number] | null
  /** 该比较实际使用的置信水平 `1 - alpha`。 */
  confidence: number
  alpha: number
  m: number
  validReplicates: number
  insufficientReasons: string[]
}

export interface MultipleComparisonResult {
  method: "bonferroni-simultaneous-percentile-intervals"
  m: number
  familyWiseAlpha: number
  perComparisonAlpha: number
  perComparisonConfidence: number
  intervals: SimultaneousInterval[]
  /** 有任一比较区间为 null 时的汇总原因。 */
  insufficientReasons: string[]
}

export interface MultipleComparisonArgs {
  samples: readonly PairedDifferenceSample[]
  /** 冻结的比较数量 m；缺省取 `samples.length`。必须 ≥ 实际比较数。 */
  m?: number
  /** 族错误率；默认 0.05。 */
  familyWiseAlpha?: number
  /** 单个比较的有效 replicate 下限；默认 1900。 */
  minimumValidReplicates?: number
}

/**
 * 计算同时区间。`samples` 里每个比较必须唯一（同一 id 出现两次直接报错，
 * 因为"同一个比较取更有利的那份"是典型的偷看后的选择）。
 */
export function bonferroniIntervals(args: MultipleComparisonArgs): MultipleComparisonResult {
  const familyWiseAlpha = args.familyWiseAlpha ?? FAMILY_WISE_ALPHA
  const minimumValid = args.minimumValidReplicates ?? 1900
  if (!Number.isFinite(familyWiseAlpha) || familyWiseAlpha <= 0 || familyWiseAlpha >= 1) {
    throw new AnalysisError(
      "invalid-config",
      `bonferroniIntervals: familyWiseAlpha must be in (0, 1), got ${String(familyWiseAlpha)}`,
    )
  }
  const m = args.m ?? args.samples.length
  if (!Number.isInteger(m) || m < 1) {
    throw new AnalysisError(
      "invalid-config",
      `bonferroniIntervals: m must be a positive integer, got ${String(m)}`,
    )
  }
  if (m < args.samples.length) {
    throw new AnalysisError(
      "invalid-config",
      `bonferroniIntervals: frozen m=${m} is smaller than the ${args.samples.length} comparisons supplied`,
    )
  }
  const seen = new Set<string>()
  for (const sample of args.samples) {
    if (seen.has(sample.comparisonId)) {
      throw new AnalysisError(
        "invalid-config",
        `bonferroniIntervals: duplicate comparisonId ${sample.comparisonId}`,
      )
    }
    seen.add(sample.comparisonId)
  }

  const perComparisonAlpha = familyWiseAlpha / m
  const perComparisonConfidence = 1 - perComparisonAlpha
  const intervals: SimultaneousInterval[] = []
  const overallInsufficient: string[] = []

  for (const sample of args.samples) {
    const validReplicates = sample.differences.length
    const insufficientReasons: string[] = []
    let interval: [number, number] | null = null
    if (validReplicates < minimumValid) {
      insufficientReasons.push("insufficient-replicates")
      if (!overallInsufficient.includes("insufficient-replicates")) {
        overallInsufficient.push("insufficient-replicates")
      }
    } else {
      interval = percentileInterval(sample.differences, perComparisonAlpha)
      if (interval === null) {
        insufficientReasons.push("no-replicates")
        if (!overallInsufficient.includes("no-replicates")) {
          overallInsufficient.push("no-replicates")
        }
      }
    }
    intervals.push({
      comparisonId: sample.comparisonId,
      referenceA: sample.referenceA,
      referenceB: sample.referenceB,
      estimator: sample.estimator,
      pointEstimate: sample.pointEstimate,
      interval,
      confidence: perComparisonConfidence,
      alpha: perComparisonAlpha,
      m,
      validReplicates,
      insufficientReasons,
    })
  }

  return {
    method: "bonferroni-simultaneous-percentile-intervals",
    m,
    familyWiseAlpha,
    perComparisonAlpha,
    perComparisonConfidence,
    intervals,
    insufficientReasons: overallInsufficient,
  }
}
