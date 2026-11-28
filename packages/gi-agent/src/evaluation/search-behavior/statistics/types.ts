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
 * statistics 层的共用类型与冻结常量。
 *
 * 词表（SplitName / EstimatorId / AgreementMode / ReferenceFamily）只有一份，
 * 定义在 `metrics/types.ts`；本文件**不再导出**它们，需要时直接从那里 import，
 * 避免 `export *` 两个 barrel 时出现同名重复导出。
 */

import type { SplitName } from "../metrics/types.js"

/**
 * 估计量的输入行：层级身份 + 固定抽样权重 + 一个值。
 *
 * 值已经过 seed 聚合（metrics 侧完成）；这里不再看 seed，
 * 层级也只有 lineage / game / state 三层，与 DECISION.md §11 的分层重采样一致。
 */
export interface HierarchyRow {
  lineageId: string
  gameId: string
  stateId: string
  /** 固定抽样权重（该层合格数 / 实际选取数），必须有限且为正。 */
  samplingWeight: number
  split: SplitName
}

/** 带值的层级行。 */
export interface ValuedRow extends HierarchyRow {
  value: number
}

/** 多参照共用的值表：所有数组与 `rows` 等长、同序。 */
export interface ValueTableInput {
  rows: readonly HierarchyRow[]
  values: Readonly<Record<string, readonly number[]>>
}

/** bootstrap 默认重采样次数（DECISION.md §11）。 */
export const DEFAULT_REPLICATES = 2000

/** 有效 replicate 下限；低于它就输出证据不足。 */
export const DEFAULT_MINIMUM_VALID_REPLICATES = 1900

/** 同时区间的族错误率（Bonferroni：每个比较用 1 - 0.05/m）。 */
export const FAMILY_WISE_ALPHA = 0.05
