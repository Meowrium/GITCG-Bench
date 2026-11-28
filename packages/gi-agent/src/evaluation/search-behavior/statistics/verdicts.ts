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
 * 优超 / 等效 / 证据不足三种配对结论（DECISION.md §11）。
 *
 * 判据只用**配对同时区间**与冻结的 `delta`：
 * - 优超：区间下界**严格**大于 `delta`（A 优于 B）；反向同理。
 * - 等效：整个区间落进 `[-delta, +delta]`。
 * - 证据不足：其余全部情况。
 *
 * 三条禁令（都写成显式原因码，便于复核）：
 * - 不显著（区间含 0）不等于等效；
 * - 两条独立区间重叠不等于等效，也不决定配对结论；
 * - 点估计差小于 `delta` 不等于等效。
 */

import { AnalysisError } from "./errors.js"
import type { EstimatorId } from "../metrics/types.js"

export type VerdictKind = "dominance" | "equivalence" | "insufficient"

/** 优超方向：`a` 表示 A 优于 B，`b` 反之。 */
export type VerdictDirection = "a" | "b" | null

export interface PairedVerdict {
  comparisonId: string
  referenceA: string
  referenceB: string
  estimator: EstimatorId
  kind: VerdictKind
  dominant: VerdictDirection
  /** 点估计差 `A - B`。 */
  pointEstimate: number
  interval: [number, number] | null
  delta: number
  /** `kind=insufficient` 时列出全部阻断原因；其余情况为空数组。 */
  reasons: string[]
}

export interface VerdictArgs {
  comparisonId: string
  referenceA: string
  referenceB: string
  estimator: EstimatorId
  pointEstimate: number
  interval: [number, number] | null
  delta: number
}

/** 证据不足的原因码。 */
export const INSUFFICIENT_REASONS = {
  noInterval: "no-interval",
  insufficientReplicates: "insufficient-replicates",
  includesZero: "interval-includes-zero",
  nonsignificantIsNotEquivalence: "nonsignificant-is-not-equivalence",
  lowerNotAboveDelta: "lower-bound-not-above-delta",
  upperNotBelowMinusDelta: "upper-bound-not-below-minus-delta",
  outsideDeltaBand: "interval-not-inside-delta-band",
  widerThanBand: "interval-wider-than-equivalence-band",
} as const

export function decideVerdict(args: VerdictArgs): PairedVerdict {
  if (!Number.isFinite(args.delta) || args.delta <= 0) {
    throw new AnalysisError(
      "invalid-config",
      `decideVerdict: delta must be a positive finite number, got ${String(args.delta)}`,
    )
  }
  if (!Number.isFinite(args.pointEstimate)) {
    throw new AnalysisError(
      "invalid-numeric-value",
      `decideVerdict: non-finite point estimate for ${args.comparisonId}`,
    )
  }
  const base = {
    comparisonId: args.comparisonId,
    referenceA: args.referenceA,
    referenceB: args.referenceB,
    estimator: args.estimator,
    pointEstimate: args.pointEstimate,
    interval: args.interval,
    delta: args.delta,
  }
  const interval = args.interval
  if (interval === null) {
    return {
      ...base,
      kind: "insufficient",
      dominant: null,
      reasons: [INSUFFICIENT_REASONS.noInterval],
    }
  }
  const [lower, upper] = interval
  if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower > upper) {
    throw new AnalysisError(
      "invalid-input",
      `decideVerdict: invalid interval [${String(lower)}, ${String(upper)}] for ${args.comparisonId}`,
    )
  }
  if (lower > args.delta) {
    return { ...base, kind: "dominance", dominant: "a", reasons: [] }
  }
  if (upper < -args.delta) {
    return { ...base, kind: "dominance", dominant: "b", reasons: [] }
  }
  if (lower >= -args.delta && upper <= args.delta) {
    return { ...base, kind: "equivalence", dominant: null, reasons: [] }
  }

  const reasons: string[] = []
  const includesZero = lower <= 0 && upper >= 0
  if (includesZero) reasons.push(INSUFFICIENT_REASONS.includesZero)
  if (lower <= args.delta) reasons.push(INSUFFICIENT_REASONS.lowerNotAboveDelta)
  if (upper >= -args.delta) reasons.push(INSUFFICIENT_REASONS.upperNotBelowMinusDelta)
  if (!(lower >= -args.delta && upper <= args.delta)) {
    reasons.push(INSUFFICIENT_REASONS.outsideDeltaBand)
  }
  if (upper - lower > 2 * args.delta) {
    reasons.push(INSUFFICIENT_REASONS.widerThanBand)
  }
  if (includesZero) reasons.push(INSUFFICIENT_REASONS.nonsignificantIsNotEquivalence)
  return { ...base, kind: "insufficient", dominant: null, reasons }
}
