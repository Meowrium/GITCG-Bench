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
 * 两个冻结估计量（DECISION.md §10、requirements.json `metrics`）。
 *
 * - `state-micro`：按固定抽样权重对每个有效状态计权，`Σ w·x / Σ w`。
 * - `plan-macro`（主估计量）：先在每个谱系内按同一套抽样权重聚合，再对谱系**等权**。
 *
 * 两者回答不同问题：state-micro 让长对局/高抽样层占更大权重，plan-macro 让每个
 * 计划谱系各占 1/L。两者必须都报，分类只能用预先冻结的主估计量，
 * 不能在看到 test 结果后换一个更有利的。
 */

import { AnalysisError } from "./errors.js"
import type { EstimatorId } from "../metrics/types.js"
import type { ValuedRow } from "./types.js"

function assertUsableRows(rows: readonly ValuedRow[], context: string): void {
  if (rows.length === 0) {
    throw new AnalysisError("empty-rows", `${context}: no rows`)
  }
  for (const row of rows) {
    if (!Number.isFinite(row.value)) {
      throw new AnalysisError(
        "invalid-numeric-value",
        `${context}: non-finite value for state ${row.stateId}`,
      )
    }
    if (!Number.isFinite(row.samplingWeight) || row.samplingWeight <= 0) {
      throw new AnalysisError(
        "zero-weight",
        `${context}: unusable samplingWeight ${String(row.samplingWeight)} for state ${row.stateId}`,
      )
    }
  }
}

/** 一个谱系内的加权均值。 */
export interface LineageAggregate {
  lineageId: string
  value: number
  stateCount: number
  weightSum: number
}

/**
 * 谱系内加权聚合（按首次出现顺序返回，便于复现）。
 *
 * 这是 plan-macro 的第一层，也用于"逐一排除谱系"的敏感性读数。
 */
export function lineageAggregates(rows: readonly ValuedRow[]): LineageAggregate[] {
  assertUsableRows(rows, "lineageAggregates")
  const order: string[] = []
  const sums = new Map<string, { weighted: number; weight: number; count: number }>()
  for (const row of rows) {
    let entry = sums.get(row.lineageId)
    if (!entry) {
      entry = { weighted: 0, weight: 0, count: 0 }
      sums.set(row.lineageId, entry)
      order.push(row.lineageId)
    }
    entry.weighted += row.samplingWeight * row.value
    entry.weight += row.samplingWeight
    entry.count += 1
  }
  return order.map((lineageId) => {
    const entry = sums.get(lineageId)!
    return {
      lineageId,
      value: entry.weighted / entry.weight,
      stateCount: entry.count,
      weightSum: entry.weight,
    }
  })
}

/** `state-micro`：按固定抽样权重对每个有效状态计权。 */
export function stateMicro(rows: readonly ValuedRow[]): number {
  assertUsableRows(rows, "stateMicro")
  let weighted = 0
  let weight = 0
  for (const row of rows) {
    weighted += row.samplingWeight * row.value
    weight += row.samplingWeight
  }
  return weighted / weight
}

/** `plan-macro`（主估计量）：谱系内加权、谱系间等权。 */
export function planMacro(rows: readonly ValuedRow[]): number {
  const aggregates = lineageAggregates(rows)
  let sum = 0
  for (const aggregate of aggregates) sum += aggregate.value
  return sum / aggregates.length
}

/** 按估计量 id 取值。 */
export function estimatorValue(estimator: EstimatorId, rows: readonly ValuedRow[]): number {
  return estimator === "plan-macro" ? planMacro(rows) : stateMicro(rows)
}

/** 两个估计量一次算完。 */
export interface EstimatorPair {
  planMacro: number
  stateMicro: number
}

export function estimatorPair(rows: readonly ValuedRow[]): EstimatorPair {
  return { planMacro: planMacro(rows), stateMicro: stateMicro(rows) }
}
