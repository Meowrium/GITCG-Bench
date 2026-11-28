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
 * 预算曲线：agreement-depth / width / simulations 等（DECISION.md §7、§10）。
 *
 * 三条硬口径：
 * 1. 曲线按**共同状态集**比较：只在所有档位都出现的状态上取值，否则曲线差异会
 *    混进"分母变了"的影响（与"所有确认性族在同一批共同有效状态上比较"同源）。
 * 2. 必须是**实际读数**驱动：`rootRetainedActionKeys` 缺失时只说"缺失"，
 *    不假设根集合没变；`changesRootPruning` 为真就不能把曲线解释成纯 PUCT 预算。
 * 3. 曲线不给"最佳档位"：档位选择是 calibration 的事，看到 test 再选等于调参。
 */

import { AnalysisError } from "../statistics/errors.js"
import { planMacro, stateMicro } from "../statistics/estimators.js"
import { sortActionKeys } from "./action-keys.js"
import type { HierarchyRow, ValuedRow } from "../statistics/types.js"

export type BudgetAxis = "depth" | "width" | "simulations" | "determinizations" | "expansionTopK"

/** 曲线上的一个观测（同一参照配置、同一档位、同一状态）。 */
export interface CurveObservation extends HierarchyRow {
  referenceKey: string
  /** 该档位的数值（depth / width / simulations / determinizations 的值）。 */
  level: number
  value: number
  /** 该预测实际保留的根动作集合；缺失即视为未记录。 */
  rootRetainedActionKeys?: readonly string[] | null
  /** 该档位实际使用的确定化数；缺失即视为未记录。 */
  determinizationCount?: number | null
}

export interface BudgetCurvePoint {
  level: number
  commonStateCount: number
  planMacro: number | null
  stateMicro: number | null
}

export type BudgetCurveInterpretation =
  | "pure-puct-budget"
  | "joint-simulations-and-root-width"
  | "changes-pruning"
  | "other-budget-axis"

export interface BudgetCurve {
  axis: BudgetAxis
  referenceKey: string
  /** 曲线解释标签，直接用于报告措辞。 */
  interpretation: BudgetCurveInterpretation
  /** 是否有实测证据表明根保留集合跨档位变化。 */
  changesRootPruning: boolean
  /** 是否有实测证据表明确定化集合跨档位变化。 */
  changesDeterminizations: boolean
  points: BudgetCurvePoint[]
  /** 非空表示曲线本身不可用（档位不足 / 无共同状态）。 */
  insufficientReasons: string[]
  warnings: string[]
}

export interface BuildBudgetCurveArgs {
  axis: BudgetAxis
  referenceKey: string
  observations: readonly CurveObservation[]
  /** 调用方声明的根剪枝变化；只用于把"缺失读数"降级为显式声明，不替代实测。 */
  declaredChangesRootPruning?: boolean
}

function normalizedSet(keys: readonly string[] | null | undefined): string | null {
  if (!keys || keys.length === 0) return null
  return sortActionKeys([...new Set(keys)]).join("\u0000")
}

/** 构建一条预算曲线。 */
export function buildBudgetCurve(args: BuildBudgetCurveArgs): BudgetCurve {
  const observations = args.observations.filter(
    (observation) => observation.referenceKey === args.referenceKey,
  )
  if (observations.length === 0) {
    throw new AnalysisError(
      "invalid-input",
      `buildBudgetCurve: no observations for reference ${args.referenceKey}`,
    )
  }
  const warnings: string[] = []
  const byLevel = new Map<number, Map<string, CurveObservation>>()
  for (const observation of observations) {
    if (!Number.isFinite(observation.level)) {
      throw new AnalysisError(
        "invalid-numeric-value",
        `buildBudgetCurve: non-finite level for state ${observation.stateId}`,
      )
    }
    let states = byLevel.get(observation.level)
    if (!states) {
      states = new Map<string, CurveObservation>()
      byLevel.set(observation.level, states)
    }
    if (states.has(observation.stateId)) {
      throw new AnalysisError(
        "invalid-input",
        `buildBudgetCurve: duplicate observation for state ${observation.stateId} at level ${observation.level}`,
      )
    }
    states.set(observation.stateId, observation)
  }
  const levels = [...byLevel.keys()].sort((a, b) => a - b)
  if (levels.length < 2) {
    return {
      axis: args.axis,
      referenceKey: args.referenceKey,
      interpretation: "other-budget-axis",
      changesRootPruning: args.declaredChangesRootPruning ?? false,
      changesDeterminizations: false,
      points: [],
      insufficientReasons: ["need-at-least-two-levels"],
      warnings,
    }
  }

  let commonStates: string[] | null = null
  for (const level of levels) {
    const states = [...byLevel.get(level)!.keys()]
    if (commonStates === null) commonStates = states
    else {
      const current = new Set(states)
      commonStates = commonStates.filter((stateId) => current.has(stateId))
    }
  }
  if (!commonStates || commonStates.length === 0) {
    return {
      axis: args.axis,
      referenceKey: args.referenceKey,
      interpretation: "other-budget-axis",
      changesRootPruning: args.declaredChangesRootPruning ?? false,
      changesDeterminizations: false,
      points: [],
      insufficientReasons: ["no-common-states"],
      warnings,
    }
  }
  const commonSorted = sortActionKeys(commonStates)

  let rootSetChanged = false
  let determinizationChanged = false
  let rootSetMissing = false
  let determinizationMissing = false
  for (const stateId of commonSorted) {
    let baselineRoot: string | null | undefined
    let baselineDet: number | null | undefined
    for (const level of levels) {
      const observation = byLevel.get(level)!.get(stateId)!
      const rootKey = normalizedSet(observation.rootRetainedActionKeys)
      if (rootKey === null) rootSetMissing = true
      if (baselineRoot === undefined) baselineRoot = rootKey
      else if (rootKey !== baselineRoot) rootSetChanged = true
      const det = observation.determinizationCount ?? null
      if (det === null) determinizationMissing = true
      if (baselineDet === undefined) baselineDet = det
      else if (det !== baselineDet) determinizationChanged = true
    }
  }
  if (rootSetMissing) warnings.push("retained-root-set-missing")
  if (determinizationMissing) warnings.push("determinization-count-missing")
  if (rootSetChanged) warnings.push("root-retained-set-varies-across-levels")
  if (determinizationChanged) warnings.push("determinization-count-varies-across-levels")

  const changesRootPruning = rootSetChanged || (args.declaredChangesRootPruning ?? false)
  const insufficientReasons: string[] = []
  if (
    args.axis === "simulations" &&
    rootSetMissing &&
    args.declaredChangesRootPruning === undefined
  ) {
    // 根保留集合没记录，又没有显式声明"未变"：不能声称这是纯 PUCT 预算曲线。
    insufficientReasons.push("retained-root-set-unverified")
  }
  let interpretation: BudgetCurveInterpretation
  if (insufficientReasons.length > 0) {
    interpretation = "other-budget-axis"
  } else if (args.axis === "simulations") {
    interpretation =
      rootSetChanged || determinizationChanged || args.declaredChangesRootPruning === true
        ? "joint-simulations-and-root-width"
        : "pure-puct-budget"
  } else if (changesRootPruning || determinizationChanged) {
    interpretation = "changes-pruning"
  } else {
    interpretation = "other-budget-axis"
  }

  const points: BudgetCurvePoint[] = levels.map((level) => {
    const states = byLevel.get(level)!
    const rows: ValuedRow[] = commonSorted.map((stateId) => {
      const observation = states.get(stateId)!
      return {
        lineageId: observation.lineageId,
        gameId: observation.gameId,
        stateId: observation.stateId,
        samplingWeight: observation.samplingWeight,
        split: observation.split,
        value: observation.value,
      }
    })
    return {
      level,
      commonStateCount: commonSorted.length,
      planMacro: rows.length === 0 ? null : planMacro(rows),
      stateMicro: rows.length === 0 ? null : stateMicro(rows),
    }
  })

  return {
    axis: args.axis,
    referenceKey: args.referenceKey,
    interpretation,
    changesRootPruning,
    changesDeterminizations: determinizationChanged,
    points,
    insufficientReasons,
    warnings,
  }
}
