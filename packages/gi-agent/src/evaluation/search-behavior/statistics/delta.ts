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
 * 最小实际差异 `delta` 的冻结流程（DECISION.md §11 第 1–4 步）。
 *
 * 1. 起点 `0.02`；
 * 2. 在 calibration / validation 上把 Random 与 ISMCTS 的冻结搜索 seed 分成
 *    两个不重叠的等大小集合，对同一状态和配置分别算 plan-macro agreement，
 *    收集 `|A - B|`；
 * 3. `noise95` = 这些绝对差的 95% 分位数，
 *    `delta = max(0.02, ceil(noise95 / 0.005) * 0.005)`；
 * 4. state-micro 敏感性套用同一数值，避免事后另选阈值。
 *
 * **test 上禁止调参**：`determineDelta` 一旦看到 `split === "test"` 的行，
 * 直接抛 `test-access-violation`（整批错误，不是排除该行后继续）。
 */

import { AnalysisError } from "./errors.js"
import { planMacro } from "./estimators.js"
import { quantile } from "./quantile.js"
import type { HierarchyRow, ValuedRow } from "./types.js"

/** 冻结流程的默认常数。 */
export const DELTA_MINIMUM = 0.02
export const DELTA_STEP = 0.005
export const DELTA_NOISE_QUANTILE = 0.95

/** 只在非 test 数据上允许做参数选择。 */
export function assertNonTestRowsForTuning(
  rows: readonly HierarchyRow[],
  purpose: string,
): void {
  for (const row of rows) {
    if (row.split === "test") {
      throw new AnalysisError(
        "test-access-violation",
        `${purpose}: refusal to use test rows for parameter selection (state ${row.stateId})`,
      )
    }
  }
}

export interface DeltaDetermination {
  minimum: number
  step: number
  quantile: number
  /** 绝对差样本的 `quantile` 分位数。 */
  noise95: number
  delta: number
  formula: string
  sampleCount: number
  /** 参与计算的绝对差（排序后），供审计。 */
  samples: number[]
}

export interface DetermineDeltaArgs {
  /** 两组 seed 集合在同一状态/配置上的 plan-macro agreement 绝对差样本。 */
  noiseDifferences: readonly number[]
  minimum?: number
  step?: number
  quantile?: number
  /** 若给出，会先检查其中没有 test 行。 */
  rows?: readonly HierarchyRow[]
}

/** 把商四舍五入到 9 位再取整，避免 `0.02 / 0.005 = 4.000000000000001` 这类浮点上偏。 */
function ceilRatio(numerator: number, denominator: number): number {
  const ratio = Math.round((numerator / denominator) * 1e9) / 1e9
  return Math.ceil(ratio)
}

/** 按冻结公式确定 delta。 */
export function determineDelta(args: DetermineDeltaArgs): DeltaDetermination {
  const minimum = args.minimum ?? DELTA_MINIMUM
  const step = args.step ?? DELTA_STEP
  const quantileLevel = args.quantile ?? DELTA_NOISE_QUANTILE
  if (!Number.isFinite(minimum) || minimum <= 0) {
    throw new AnalysisError(
      "invalid-config",
      `determineDelta: minimum must be positive, got ${String(minimum)}`,
    )
  }
  if (!Number.isFinite(step) || step <= 0) {
    throw new AnalysisError("invalid-config", `determineDelta: step must be positive, got ${String(step)}`)
  }
  if (!Number.isFinite(quantileLevel) || quantileLevel <= 0 || quantileLevel >= 1) {
    throw new AnalysisError(
      "invalid-config",
      `determineDelta: quantile must be in (0, 1), got ${String(quantileLevel)}`,
    )
  }
  if (args.rows) assertNonTestRowsForTuning(args.rows, "determineDelta")
  if (args.noiseDifferences.length === 0) {
    throw new AnalysisError("invalid-input", "determineDelta: no between-seed-set differences")
  }
  const samples: number[] = []
  for (const value of args.noiseDifferences) {
    if (!Number.isFinite(value)) {
      throw new AnalysisError(
        "invalid-numeric-value",
        `determineDelta: non-finite difference ${String(value)}`,
      )
    }
    samples.push(Math.abs(value))
  }
  samples.sort((a, b) => a - b)
  const noise95 = quantile(samples, quantileLevel)
  const delta = Math.max(minimum, ceilRatio(noise95, step) * step)
  return {
    minimum,
    step,
    quantile: quantileLevel,
    noise95,
    delta,
    formula: `max(${String(minimum)}, ceil(noise95 / ${String(step)}) * ${String(step)})`,
    sampleCount: samples.length,
    samples,
  }
}

export interface SeedSetAgreementDiffArgs {
  rows: readonly HierarchyRow[]
  /** 同一批状态在 seed 集合 A 上的值（与 `rows` 等长、同序）。 */
  valuesA: readonly number[]
  /** 同一批状态在 seed 集合 B 上的值（与 `rows` 等长、同序）。 */
  valuesB: readonly number[]
}

/**
 * 两个 seed 集合的 plan-macro agreement 绝对差。
 *
 * `rows` 必须非 test；两个值序列必须与 `rows` 等长。
 */
export function planMacroDiffBetweenSeedSets(args: SeedSetAgreementDiffArgs): number {
  assertNonTestRowsForTuning(args.rows, "planMacroDiffBetweenSeedSets")
  if (args.valuesA.length !== args.rows.length || args.valuesB.length !== args.rows.length) {
    throw new AnalysisError(
      "invalid-input",
      "planMacroDiffBetweenSeedSets: value series must align with rows",
    )
  }
  const rowsA: ValuedRow[] = args.rows.map((row, index) => ({ ...row, value: args.valuesA[index]! }))
  const rowsB: ValuedRow[] = args.rows.map((row, index) => ({ ...row, value: args.valuesB[index]! }))
  return Math.abs(planMacro(rowsA) - planMacro(rowsB))
}
