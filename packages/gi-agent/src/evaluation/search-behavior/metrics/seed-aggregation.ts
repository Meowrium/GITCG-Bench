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
 * 搜索种子聚合（DECISION.md §10 末段、requirements.json
 * `metrics.randomAndIsmctsSeedAggregation`）。
 *
 * 随机参照与 ISMCTS 先在**每个状态内**对冻结搜索 seed 的 agreement 取均值，
 * 再进入 lineage / game / state 的上层重采样。这样种子方差不会伪装成状态间方差，
 * 同时也把"种子方差"和"动作翻转率"保留为独立读数。
 *
 * 翻转率定义（写进产物，避免二义）：`1 - 多数类占比`，即最少要改掉多少比例的
 * 观测才能让全部种子给出同一答案。它是 `[0, 0.5]` 上的数，与"两条曲线是否同向"无关。
 */

export interface SeedAgreementEntry {
  searchSeed: number
  agreement: 0 | 1
}

export interface SeedAggregate {
  seedCount: number
  mean: number
  /** 总体方差（除以 n，不是 n-1）：这里描述这批固定种子的离散程度。 */
  variance: number
  /** `1 - max(#1, #0)/n`。 */
  flipRate: number
  agreements: number[]
}

/**
 * 聚合一个状态内同一参照配置的多种子 agreement。
 *
 * 空输入返回 null（调用方按"该状态该参照无有效观测"处理），不返回 0。
 */
export function aggregateSeedAgreements(
  entries: readonly SeedAgreementEntry[],
): SeedAggregate | null {
  if (entries.length === 0) return null
  const agreements = entries.map((entry) => entry.agreement)
  let sum = 0
  let ones = 0
  for (const value of agreements) {
    sum += value
    if (value === 1) ones += 1
  }
  const n = agreements.length
  const mean = sum / n
  let variance = 0
  for (const value of agreements) {
    const diff = value - mean
    variance += diff * diff
  }
  variance /= n
  const majority = Math.max(ones, n - ones)
  return {
    seedCount: n,
    mean,
    variance,
    flipRate: 1 - majority / n,
    agreements,
  }
}
