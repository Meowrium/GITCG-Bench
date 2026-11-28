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
 * 分位数与百分位区间。
 *
 * 用**线性插值**（与仓库既有 `quantileSorted` 同一定义）：位置 `p*(n-1)`，
 * 在上下两个整数位置上按小数部分加权。bootstrap 区间由此得到，不带
 * "点估计 ± 半宽"的对称假设，所以区间可以不对称。
 */

/** 已排序数组的分位数；空数组抛错（空样本没有分位数）。 */
export function quantileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    throw new Error("quantileSorted: empty array")
  }
  if (sorted.length === 1) return sorted[0]!
  const clamped = Math.min(1, Math.max(0, p))
  const position = clamped * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.ceil(position)
  if (lower === upper) return sorted[lower]!
  const fraction = position - lower
  return sorted[lower]! * (1 - fraction) + sorted[upper]! * fraction
}

/** 未排序数组的分位数（内部排序副本）。 */
export function quantile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  return quantileSorted(sorted, p)
}

/**
 * 双侧百分位区间：取 `[alpha/2, 1 - alpha/2]` 两个分位数。
 *
 * 空样本返回 null（没有区间，而不是 [0, 0]）：调用方必须把 null 当成
 * "证据不足"，不能当成零宽区间。
 */
export function percentileInterval(
  values: readonly number[],
  alpha: number,
): [number, number] | null {
  if (values.length === 0) return null
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`percentileInterval: alpha must be in (0, 1), got ${String(alpha)}`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  return [quantileSorted(sorted, alpha / 2), quantileSorted(sorted, 1 - alpha / 2)]
}
