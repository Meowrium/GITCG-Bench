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
 * ISMCTS 的 chosen visit gap（DECISION.md §10 辅助判据、§7 输出契约）。
 *
 * 定义：`gap = 最高 visit 概率 - 被测动作的 visit 概率`，概率按**实际总访问量**
 * 规范化。0 表示被测动作就是访问最多的动作；越接近 1 表示参照几乎没访问它。
 *
 * 三条限制（写进结果字段，避免下游误读）：
 * - 只在被测动作**已被求值**、且 visit 读数有限、且预测未截断时才给数；
 * - 零 visit 不等于"已求值后的并列"：它只是 0 概率，不改变并列集合；
 * - visit/Q 只描述参照内部（`role: "reference-diagnostic-only"`），
 *   不能作为被测计划具有 visit/Q 的证据，也不进入分类判据。
 */

import { sortByActionKey } from "./action-keys.js"
import { referenceKeyOf, type MetricsPointInput, type VisitReadout } from "./types.js"
import { validateReferenceOutput, type PredictionValidationOptions } from "./validity.js"

export interface VisitGapOptions {
  validation?: PredictionValidationOptions
}

export interface VisitGapResult {
  stateId: string
  referenceKey: string
  role: "reference-diagnostic-only"
  status: "scored" | "excluded"
  exclusionReasons: string[]
  llmActionKey: string | null
  /** 该状态内 visit 概率最高的动作（同概率取 `actionKey` 字节序首项）。 */
  topActionKey: string | null
  llmVisitProbability: number | null
  topVisitProbability: number | null
  /** `topVisitProbability - llmVisitProbability`。 */
  gap: number | null
  visitSource: "normalized" | "rawVisitSum" | null
  /** 被测动作未被参照求值时不给数与判定。 */
  llmActionNotEvaluated: boolean
}

const SUM_EPSILON = 1e-6
const PROBABILITY_EPSILON = 1e-9

function normalizeRaw(raw: Readonly<Record<string, number>>): {
  probabilities: Record<string, number> | null
  invalidKeys: string[]
} {
  const invalidKeys: string[] = []
  let total = 0
  for (const key of Object.keys(raw)) {
    const value = raw[key]!
    if (!Number.isFinite(value) || value < 0) {
      invalidKeys.push(key)
      continue
    }
    total += value
  }
  if (invalidKeys.length > 0 || total <= 0) {
    return { probabilities: null, invalidKeys }
  }
  const probabilities: Record<string, number> = {}
  for (const key of Object.keys(raw)) {
    const value = raw[key]!
    if (value === 0) continue
    probabilities[key] = value / total
  }
  return { probabilities, invalidKeys }
}

/**
 * 计算 chosen visit gap。任何前置条件不满足都返回 `excluded` 并写原因，
 * 绝不把缺失读数当成 gap=1 或 gap=0。
 */
export function evaluateChosenVisitGap(
  point: MetricsPointInput,
  options: VisitGapOptions = {},
): VisitGapResult {
  const diagnostics = validateReferenceOutput(point.state, point.prediction, options.validation)
  const exclusionReasons: string[] = [...diagnostics.reasons]
  const visits: VisitReadout | undefined = point.prediction.visits
  const llmActionKey = point.state.llmActionKey
  const evaluated = new Set(diagnostics.evaluatedActionKeys)
  const llmActionNotEvaluated = llmActionKey === null || !evaluated.has(llmActionKey)
  if (llmActionKey === null) {
    if (!exclusionReasons.includes("missing-action-identity")) {
      exclusionReasons.push("missing-action-identity")
    }
  } else if (llmActionNotEvaluated) {
    exclusionReasons.push("llm-action-not-evaluated")
  }

  let visitSource: VisitGapResult["visitSource"] = null
  let probabilities: Record<string, number> | null = null
  if (!visits) {
    exclusionReasons.push("visit-readout-missing")
  } else if (visits.truncated === true) {
    exclusionReasons.push("truncated")
  } else if (visits.visitProbabilityNormalizedByActualTotal) {
    probabilities = {}
    let sum = 0
    for (const key of Object.keys(visits.visitProbabilityNormalizedByActualTotal)) {
      const value = visits.visitProbabilityNormalizedByActualTotal[key]!
      if (!Number.isFinite(value) || value < 0 || value > 1 + PROBABILITY_EPSILON) {
        exclusionReasons.push("invalid-visit-readout")
        probabilities = null
        break
      }
      if (value === 0) continue
      probabilities[key] = value
      sum += value
    }
    if (probabilities !== null && Math.abs(sum - 1) > SUM_EPSILON) {
      exclusionReasons.push("invalid-visit-normalization")
      probabilities = null
    }
    if (probabilities !== null) visitSource = "normalized"
  } else if (visits.rawVisitSum) {
    const normalized = normalizeRaw(visits.rawVisitSum)
    if (normalized.probabilities === null) {
      exclusionReasons.push(
        normalized.invalidKeys.length > 0 ? "invalid-visit-readout" : "empty-visit-distribution",
      )
    } else {
      probabilities = normalized.probabilities
      visitSource = "rawVisitSum"
    }
  } else {
    exclusionReasons.push("visit-readout-missing")
  }

  const base: VisitGapResult = {
    stateId: point.state.stateId,
    referenceKey: referenceKeyOf(point.prediction),
    role: "reference-diagnostic-only",
    status: "excluded",
    exclusionReasons,
    llmActionKey,
    topActionKey: null,
    llmVisitProbability: null,
    topVisitProbability: null,
    gap: null,
    visitSource,
    llmActionNotEvaluated,
  }

  if (exclusionReasons.length > 0 || probabilities === null || llmActionKey === null) {
    return base
  }

  const entries = Object.keys(probabilities).map((actionKey) => ({
    actionKey,
    probability: probabilities![actionKey]!,
  }))
  if (entries.length === 0) {
    base.exclusionReasons.push("empty-visit-distribution")
    return base
  }
  const sorted = sortByActionKey(entries, (entry) => entry.actionKey)
  let top = sorted[0]!
  for (const entry of sorted) {
    if (entry.probability > top.probability) top = entry
  }
  const llmProbability = probabilities[llmActionKey] ?? 0
  return {
    ...base,
    status: "scored",
    topActionKey: top.actionKey,
    llmVisitProbability: llmProbability,
    topVisitProbability: top.probability,
    gap: top.probability - llmProbability,
  }
}
