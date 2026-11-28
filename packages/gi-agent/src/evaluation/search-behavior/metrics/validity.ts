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
 * 预测有效性判定：什么情况下**允许**用这一条参照输出算主指标。
 *
 * 依据 DECISION.md §8 `validForPrimaryWhen`：`truncated=false`、无转移错误、
 * 无跨确定化错误、`scoreCoverage=1`、固定工作量完成。任何一条不满足都返回
 * 排除原因，**不补默认分数、不降级成定义 ID 比较、不取首项**。
 *
 * 另外做三类 metrics 侧完整性自检（loader 不会产出、但会在拼装时发生）：
 * 分数键集合与 `evaluatedActionKeys` 不一致、给定 `tieActionKeys`/`referenceActionKey`
 * 与按冻结容差重算的结果不一致、合法动作表与 state 行不一致。
 * 自检默认开启；只有 captain 明确同意才能关闭（关闭即等于接受宽松匹配口径）。
 */

import {
  PREDICTION_INVALID_CODES,
  type PredictionDiagnostics,
  type ReferenceOutputInput,
  type ScoredActionLike,
  type StateRecordInput,
} from "./types.js"
import { sortActionKeys, sortByActionKey, deriveTieSet } from "./action-keys.js"

/** 判定选项。 */
export interface PredictionValidationOptions {
  /** 逐项完整性自检（分数键、并列集合、参考动作、合法动作表）。默认 true。 */
  strictIntegrityChecks?: boolean
}

const COVERAGE_EPSILON = 1e-9

function pushReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) reasons.push(reason)
}

function sortedUnique(values: readonly string[]): string[] {
  return sortActionKeys([...new Set(values)])
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  const left = sortedUnique(a)
  const right = sortedUnique(b)
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function scoreEntriesOf(
  scores: Readonly<Record<string, number>>,
  invalidScoreKeys: string[],
): ScoredActionLike[] {
  const entries: ScoredActionLike[] = []
  for (const actionKey of Object.keys(scores)) {
    const score = scores[actionKey]!
    if (!Number.isFinite(score)) {
      invalidScoreKeys.push(actionKey)
      continue
    }
    entries.push({ actionKey, score })
  }
  return sortByActionKey(entries, (entry) => entry.actionKey)
}

/**
 * 校验一条参照输出是否可用于主指标，并算出并列集合。
 *
 * 返回的 `tieSet` 是**唯一**被下游使用的并列集合：
 * - 有 `scores` 时由有效分数按冻结容差重算（`tieSetSource = "scores"`）；
 * - 只有 `tieActionKeys` 时直接采用（`tieSetSource = "tieActionKeys"`），供
 *   只输出并列集合的确定性参照使用；此时无法复核容差，属参照实现责任。
 */
export function validateReferenceOutput(
  state: StateRecordInput,
  prediction: ReferenceOutputInput,
  options: PredictionValidationOptions = {},
): PredictionDiagnostics {
  const strict = options.strictIntegrityChecks ?? true
  const reasons: string[] = []
  const invalidScoreKeys: string[] = []
  const truncatedReason = prediction.truncatedReason ?? null

  if (prediction.truncated) {
    pushReason(
      reasons,
      truncatedReason === "external-timeout"
        ? PREDICTION_INVALID_CODES.externalTimeout
        : PREDICTION_INVALID_CODES.timeBudgetExceeded,
    )
  }
  if ((prediction.transitionErrors?.length ?? 0) > 0) {
    pushReason(reasons, PREDICTION_INVALID_CODES.transitionFailed)
  }
  if ((prediction.crossDeterminizationErrors?.length ?? 0) > 0) {
    pushReason(reasons, PREDICTION_INVALID_CODES.crossDeterminizationUnmapped)
  }

  const evaluatedActionKeys = sortedUnique(prediction.evaluatedActionKeys)
  const eligibleActionKeys = sortedUnique(prediction.eligibleActionKeys)
  const evaluatedSet = new Set(evaluatedActionKeys)
  const eligibleSet = new Set(eligibleActionKeys)

  if (prediction.evaluatedActionKeys.length !== evaluatedActionKeys.length) {
    pushReason(reasons, PREDICTION_INVALID_CODES.scoreKeyMismatch)
  }
  for (const actionKey of evaluatedSet) {
    if (!eligibleSet.has(actionKey)) {
      pushReason(reasons, PREDICTION_INVALID_CODES.evaluatedNotSubsetOfEligible)
      break
    }
  }

  const scored: ScoredActionLike[] | null = prediction.scores
    ? scoreEntriesOf(prediction.scores, invalidScoreKeys)
    : null
  if (invalidScoreKeys.length > 0) {
    pushReason(reasons, PREDICTION_INVALID_CODES.invalidNumericScore)
  }

  if (scored !== null && scored.length > 0) {
    if (evaluatedSet.size !== scored.length) {
      pushReason(reasons, PREDICTION_INVALID_CODES.scoreKeyMismatch)
    } else {
      for (const entry of scored) {
        if (!evaluatedSet.has(entry.actionKey)) {
          pushReason(reasons, PREDICTION_INVALID_CODES.scoreKeyMismatch)
          break
        }
      }
    }
  }

  // 合法动作表一致性：所有参照必须拿到同一份规范化合法动作表。
  if (strict && state.legalActionKeys && prediction.legalActionKeys.length > 0) {
    if (!sameStringSet(state.legalActionKeys, prediction.legalActionKeys)) {
      pushReason(reasons, PREDICTION_INVALID_CODES.legalActionTableMismatch)
    }
  }
  if (prediction.legalActionKeys.length > 0 && state.llmActionKey !== null) {
    const legalSet = new Set(prediction.legalActionKeys)
    if (!legalSet.has(state.llmActionKey)) {
      pushReason(reasons, PREDICTION_INVALID_CODES.llmActionNotLegal)
    }
  }

  // 并列集合。
  let tieSet: string[] = []
  let tieSetSource: PredictionDiagnostics["tieSetSource"] = "none"
  if (scored !== null && scored.length > 0) {
    tieSet = deriveTieSet(scored)
    tieSetSource = "scores"
    if (strict && prediction.tieActionKeys) {
      if (prediction.tieActionKeys.length !== tieSet.length || !sameStringSet(prediction.tieActionKeys, tieSet)) {
        pushReason(reasons, PREDICTION_INVALID_CODES.tieActionKeysMismatch)
      }
    }
    if (strict && prediction.referenceActionKey != null) {
      if (tieSet[0] !== prediction.referenceActionKey) {
        pushReason(reasons, PREDICTION_INVALID_CODES.referenceActionKeyMismatch)
      }
    }
  } else if (prediction.tieActionKeys && prediction.tieActionKeys.length > 0) {
    tieSet = sortedUnique(prediction.tieActionKeys)
    tieSetSource = "tieActionKeys"
    if (scored !== null && scored.length === 0 && invalidScoreKeys.length === 0) {
      pushReason(reasons, PREDICTION_INVALID_CODES.noEvaluatedAction)
    }
    if (strict && evaluatedSet.size > 0) {
      for (const actionKey of tieSet) {
        if (!evaluatedSet.has(actionKey)) {
          pushReason(reasons, PREDICTION_INVALID_CODES.tieActionKeysMismatch)
          break
        }
      }
    }
  } else if (scored !== null && scored.length === 0 && invalidScoreKeys.length === 0) {
    pushReason(reasons, PREDICTION_INVALID_CODES.noEvaluatedAction)
  } else if (prediction.evaluatedActionKeys.length === 0) {
    pushReason(reasons, PREDICTION_INVALID_CODES.noEvaluatedAction)
  }

  // 分数覆盖率：以可重算值为准；参照自报值只作交叉检查。
  const computedCoverage =
    eligibleSet.size === 0 ? 0 : evaluatedSet.size / eligibleSet.size
  if (typeof prediction.scoreCoverage === "number") {
    if (Math.abs(prediction.scoreCoverage - computedCoverage) > COVERAGE_EPSILON) {
      pushReason(reasons, PREDICTION_INVALID_CODES.scoreKeyMismatch)
    }
  }
  if (Math.abs(computedCoverage - 1) > COVERAGE_EPSILON) {
    pushReason(reasons, PREDICTION_INVALID_CODES.partialEvaluation)
  }

  return {
    evaluatedActionKeys,
    eligibleActionKeys,
    scored,
    invalidScoreKeys: sortedUnique(invalidScoreKeys),
    tieSet,
    tieSetSource,
    scoreCoverage: computedCoverage,
    reasons,
    truncatedReason,
  }
}

/** 一条参照输出是否可用于主指标（无任何排除原因）。 */
export function isPredictionValidForPrimary(diagnostics: PredictionDiagnostics): boolean {
  return diagnostics.reasons.length === 0
}
