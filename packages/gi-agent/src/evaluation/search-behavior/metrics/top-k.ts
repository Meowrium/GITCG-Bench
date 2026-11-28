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
 * 辅助判据：被测动作是否进入参照 Top-k（DECISION.md §10 的辅助读数）。
 *
 * 口径：
 * - 只比较**已求值**动作的有效分数；未求值动作没有分数，既不算进 Top-k，
 *   也不算成"排在最后"；
 * - Top-k 是"分数秩 ≤ k"，并列会被整体保留（分数秩 = 1 + 严格高于它的已求值动作数，
 *   严格高于用冻结容差判定）。这样 Top-k 不会因为数组顺序任意决定谁进谁出；
 * - 被测动作未被参照求值时返回 `llmActionNotEvaluated`，不返回 false。
 */

import { sortByActionKey, scoresTie } from "./action-keys.js"
import {
  referenceKeyOf,
  type MetricsPointInput,
  type PredictionDiagnostics,
  type ScoredActionLike,
} from "./types.js"
import { validateReferenceOutput, type PredictionValidationOptions } from "./validity.js"

export interface TopKOptions {
  k: number
  validation?: PredictionValidationOptions
}

export interface TopKResult {
  stateId: string
  referenceKey: string
  k: number
  /** 被测动作的分数秩（1 起）；未求值或不可判定时为 null。 */
  rank: number | null
  inTopK: boolean | null
  topKActionKeys: string[]
  llmActionNotEvaluated: boolean
  status: "scored" | "excluded"
  exclusionReasons: string[]
}

/** 分数秩：1 + 严格高于（超出冻结容差）它的已求值动作数。 */
export function scoreRank(scored: readonly ScoredActionLike[], actionKey: string): number | null {
  const target = scored.find((entry) => entry.actionKey === actionKey)
  if (!target) return null
  let higher = 0
  for (const entry of scored) {
    if (!scoresTie(entry.score, target.score) && entry.score > target.score) higher += 1
  }
  return higher + 1
}

/** 按"分数秩 ≤ k"展开并列后的 Top-k 集合（按 `actionKey` 字节序排序）。 */
export function topKActionKeys(scored: readonly ScoredActionLike[], k: number): string[] {
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`topKActionKeys: k must be a positive integer, got ${String(k)}`)
  }
  const ranked = sortByActionKey(scored, (entry) => entry.actionKey)
  const kept: string[] = []
  for (const entry of ranked) {
    const rank = scoreRank(scored, entry.actionKey)
    if (rank !== null && rank <= k) kept.push(entry.actionKey)
  }
  return kept
}

/** 计算单个点的 Top-k 读数。 */
export function evaluateTopK(point: MetricsPointInput, options: TopKOptions): TopKResult {
  const diagnostics: PredictionDiagnostics = validateReferenceOutput(
    point.state,
    point.prediction,
    options.validation,
  )
  const exclusionReasons = [...diagnostics.reasons]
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
  const scored = diagnostics.scored
  if (scored === null) {
    exclusionReasons.push("no-evaluated-action")
  }

  const base = {
    stateId: point.state.stateId,
    referenceKey: referenceKeyOf(point.prediction),
    k: options.k,
    llmActionNotEvaluated,
  }

  if (exclusionReasons.length > 0 || scored === null || llmActionKey === null) {
    return {
      ...base,
      rank: null,
      inTopK: null,
      topKActionKeys: scored === null ? [] : topKActionKeys(scored, options.k),
      status: "excluded",
      exclusionReasons,
    }
  }

  const rank = scoreRank(scored, llmActionKey)
  return {
    ...base,
    rank,
    inTopK: rank !== null && rank <= options.k,
    topKActionKeys: topKActionKeys(scored, options.k),
    status: "scored",
    exclusionReasons,
  }
}

/** Top-k 汇总：分母只含已评分点。 */
export interface TopKSummary {
  k: number
  scoredPoints: number
  excludedPoints: number
  inTopKRate: number | null
  exclusionCounts: Record<string, number>
}

export function summarizeTopK(results: readonly TopKResult[]): TopKSummary {
  let scored = 0
  let hits = 0
  let excluded = 0
  const exclusionCounts: Record<string, number> = {}
  for (const result of results) {
    for (const reason of result.exclusionReasons) {
      exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1
    }
    if (result.status !== "scored" || result.inTopK === null) {
      excluded += 1
      continue
    }
    scored += 1
    if (result.inTopK) hits += 1
  }
  const k = results.length > 0 ? results[0]!.k : 0
  return {
    k,
    scoredPoints: scored,
    excludedPoints: excluded,
    inTopKRate: scored === 0 ? null : hits / scored,
    exclusionCounts,
  }
}
