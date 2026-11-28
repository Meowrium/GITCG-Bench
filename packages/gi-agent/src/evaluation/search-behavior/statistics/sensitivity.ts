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
 * 逐一排除谱系的敏感性读数（DECISION.md §4 末段、requirements.json
 * `lineage.leaveOneLineageOutRequired`）。
 *
 * 用途：检查"结论是否由单一谱系独占贡献"。判定只做两件事：
 * 1. 排除任一谱系后，点估计最高的参照是否换人（`rankingChanged`）；
 * 2. 排除任一谱系后，焦点参照相对每个竞争者的优势是否仍大于 `delta`
 *    （`marginBelowDelta`，逐项列出）。
 *
 * 这两个读数都是**阻断条件**：任一成立就不能保留唯一族标签。
 * 这里不做检验、不给区间——它只回答"换个谱系还在不在"。
 */

import { AnalysisError } from "./errors.js"
import { estimatorValue } from "./estimators.js"
import type { EstimatorId } from "../metrics/types.js"
import type { HierarchyRow, ValuedRow } from "./types.js"

export interface LeaveOneLineageOutArgs {
  rows: readonly HierarchyRow[]
  values: Readonly<Record<string, readonly number[]>>
  estimator: EstimatorId
  /** 焦点参照（当前点估计最高者）。 */
  focalKey: string
  delta: number
}

export interface RankingEstimate {
  estimates: Record<string, number>
  /** 点估计严格最高者；并列最高时为 null。 */
  leader: string | null
  /** 焦点参照相对每个其他参照的差值（focal - other）。 */
  margins: Record<string, number>
}

export interface LeaveOneLineageOutResult {
  focalKey: string
  estimator: EstimatorId
  delta: number
  lineageIds: string[]
  full: RankingEstimate
  perExclusion: (RankingEstimate & { lineageId: string })[]
  /** 排除任一谱系后最高者改变（含变成并列最高）。 */
  rankingChanged: boolean
  /** 排除某谱系后，焦点相对某竞争者的优势不再大于 delta。 */
  marginBelowDelta: { lineageId: string; competitorKey: string; margin: number }[]
}

/**
 * 计算逐一排除谱系的读数。
 *
 * `values` 的每个序列必须与 `rows` 等长同序；排除谱系时按行过滤，
 * 参照值同步过滤。
 */
export function leaveOneLineageOut(args: LeaveOneLineageOutArgs): LeaveOneLineageOutResult {
  if (!Number.isFinite(args.delta) || args.delta <= 0) {
    throw new AnalysisError(
      "invalid-config",
      `leaveOneLineageOut: delta must be positive, got ${String(args.delta)}`,
    )
  }
  if (args.rows.length === 0) {
    throw new AnalysisError("empty-rows", "leaveOneLineageOut: no rows")
  }
  const referenceKeys = Object.keys(args.values)
  if (referenceKeys.length === 0) {
    throw new AnalysisError("invalid-input", "leaveOneLineageOut: no reference values")
  }
  if (!referenceKeys.includes(args.focalKey)) {
    throw new AnalysisError(
      "invalid-input",
      `leaveOneLineageOut: focalKey ${args.focalKey} not present in values`,
    )
  }
  for (const key of referenceKeys) {
    if (args.values[key]!.length !== args.rows.length) {
      throw new AnalysisError(
        "invalid-input",
        `leaveOneLineageOut: ${key} has ${args.values[key]!.length} values for ${args.rows.length} rows`,
      )
    }
  }

  const lineageIds: string[] = []
  for (const row of args.rows) {
    if (!lineageIds.includes(row.lineageId)) lineageIds.push(row.lineageId)
  }

  const compute = (rowIndices: readonly number[]): RankingEstimate => {
    if (rowIndices.length === 0) {
      throw new AnalysisError("empty-rows", "leaveOneLineageOut: exclusion leaves no rows")
    }
    const estimates: Record<string, number> = {}
    for (const key of referenceKeys) {
      const valued: ValuedRow[] = rowIndices.map((index) => ({
        ...args.rows[index]!,
        value: args.values[key]![index]!,
      }))
      estimates[key] = estimatorValue(args.estimator, valued)
    }
    let leader: string | null = null
    let leaderValue = Number.NEGATIVE_INFINITY
    let tie = false
    for (const key of referenceKeys) {
      const value = estimates[key]!
      if (value > leaderValue) {
        leaderValue = value
        leader = key
        tie = false
      } else if (Math.abs(value - leaderValue) <= 1e-12) {
        tie = true
      }
    }
    if (tie) leader = null
    const margins: Record<string, number> = {}
    for (const key of referenceKeys) {
      if (key === args.focalKey) continue
      margins[key] = estimates[args.focalKey]! - estimates[key]!
    }
    return { estimates, leader, margins }
  }

  const allIndices = args.rows.map((_, index) => index)
  const full = compute(allIndices)
  const perExclusion: (RankingEstimate & { lineageId: string })[] = []
  for (const lineageId of lineageIds) {
    const kept = args.rows
      .map((row, index) => ({ row, index }))
      .filter((entry) => entry.row.lineageId !== lineageId)
      .map((entry) => entry.index)
    perExclusion.push({ lineageId, ...compute(kept) })
  }

  const rankingChanged = perExclusion.some((entry) => entry.leader !== full.leader)
  const marginBelowDelta: { lineageId: string; competitorKey: string; margin: number }[] = []
  for (const entry of perExclusion) {
    for (const [competitorKey, margin] of Object.entries(entry.margins)) {
      if (!(margin > args.delta)) {
        marginBelowDelta.push({ lineageId: entry.lineageId, competitorKey, margin })
      }
    }
  }

  return {
    focalKey: args.focalKey,
    estimator: args.estimator,
    delta: args.delta,
    lineageIds,
    full,
    perExclusion,
    rankingChanged,
    marginBelowDelta,
  }
}
