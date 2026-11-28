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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * search-behavior/references/greedy — Track A 的公共估值 Greedy。
 *
 * 口径：对**每一个**保留根候选施加恰好一个真实引擎动作，按公共节点求值器
 * （`values.ts`）取叶值，取最高者。不做多步展开、不做剪枝、不加 bonus：
 * 这正是"单步分数主导"的可观测形态，也是 `beam` depth=1 的等价基准。
 *
 * 与 Track B 的原生单步政策（`runtime/policy/baseline-policy.ts`）严格区分：后者消费
 * `PolicyTurnDigest` 并组合多项候选特征，不是公共叶值 Greedy，不得写进 `greedy` 族。
 *
 * 未求值动作（转移失败 / 非有限值）**不写分**：`scores` 只含真正求值成功的动作，
 * 失败进 `transitionErrors`，覆盖率随之下降，主指标自动不可用。
 */

import type { GameState } from "@gi-tcg/core"
import {
  resolvePublicNodeConfig,
  scoreRootCandidates,
  type PublicNodeEvaluatorConfig,
} from "../values.js"
import {
  GREEDY_REFERENCE_FAMILY,
  PUBLIC_VALUE_GREEDY_IMPLEMENTATION,
  eligibleActionKeysOf,
  eligibleEntriesOf,
  evaluateTrackAValidity,
  legalActionContextOf,
  referenceConfigHashOf,
  summariseScores,
  type LegalActionContext,
  type ReferenceOutputBase,
} from "./shared.js"

export const PUBLIC_VALUE_GREEDY_REFERENCE_VERSION = "search-behavior-greedy-reference/1.0.0" as const

/**
 * Greedy 参照配置。
 *
 * `value` 缺省 = `hpLeaf`；`continuationActions` 缺省 0（纯单步）。给非零续推就变成
 * "单步 + 固定续推"，必须在 manifest 里作为独立配置记录，不能与 depth=1 Beam 混称。
 */
export interface GreedyReferenceConfig extends PublicNodeEvaluatorConfig {
  /** 冻结搜索种子（Greedy 本身确定；保留字段是为了四族同形与可审计）。 */
  searchSeed: number
  /** 公共估值实现标识（缺省 `hpLeaf`），写入 configHash。 */
  valueImplementation?: string
}

export interface GreedyReferenceInput {
  stateId: string
  state: GameState
  who: 0 | 1
  config: GreedyReferenceConfig
  /** 复用外部已构建的动作表时传入（保证四族共享同一份 legalActionHash）。 */
  context?: LegalActionContext
}

export interface GreedyReferenceOutput extends ReferenceOutputBase {
  referenceFamily: "greedy"
  /** 逐个根候选的公共叶值（未求值动作不在此表内）。 */
  scores: Record<string, number>
}

/** 跑一次公共估值 Greedy 参照。 */
export async function runGreedyReference(
  input: GreedyReferenceInput,
): Promise<GreedyReferenceOutput> {
  const { stateId, state, who, config } = input
  if (!Number.isInteger(config.searchSeed)) {
    throw new Error(`Greedy reference requires an integer searchSeed, received ${String(config.searchSeed)}`)
  }
  const started = Date.now()
  const context = input.context ?? (await legalActionContextOf(state, who))
  const resolved = resolvePublicNodeConfig(
    {
      value: config.value,
      continuationActions: config.continuationActions,
      opponentDecide: config.opponentDecide,
      selfTailDecide: config.selfTailDecide,
    },
    config.valueImplementation,
  )

  const entries = eligibleEntriesOf(context.table)
  const eligibleActionKeys = eligibleActionKeysOf(context.table)
  const { scores: rootScores, errors, engineTransitions } = await scoreRootCandidates(
    state,
    who,
    entries,
    resolved,
    context.actions.length,
  )

  const scores: Record<string, number> = {}
  for (const rootScore of rootScores) {
    // 只落真正求值成功的动作：null 不进 scores（禁止以 0 冒充未求值）。
    if (rootScore.value === null) continue
    scores[rootScore.actionKey] = rootScore.value
  }

  const summary = summariseScores({ scoresByKey: scores, eligibleActionKeys })
  const configHash = referenceConfigHashOf({
    implementationName: PUBLIC_VALUE_GREEDY_IMPLEMENTATION,
    implementationVersion: PUBLIC_VALUE_GREEDY_REFERENCE_VERSION,
    config: {
      continuationActions: resolved.continuationActions,
      value: resolved.valueImplementation,
    },
    searchSeed: config.searchSeed,
    who,
    valueImplementation: resolved.valueImplementation,
  })
  const validity = evaluateTrackAValidity({
    truncated: false,
    transitionErrorCount: errors.length,
    scoreCoverage: summary.scoreCoverage,
    evaluatedCount: summary.evaluatedActionKeys.length,
    eligibleCount: eligibleActionKeys.length,
  })

  return {
    stateId,
    referenceFamily: GREEDY_REFERENCE_FAMILY,
    implementationName: PUBLIC_VALUE_GREEDY_IMPLEMENTATION,
    implementationVersion: PUBLIC_VALUE_GREEDY_REFERENCE_VERSION,
    configHash,
    searchSeed: config.searchSeed,
    requestedBudget: {
      kind: GREEDY_REFERENCE_FAMILY,
      continuationActions: resolved.continuationActions,
    },
    actualBudget: {
      kind: GREEDY_REFERENCE_FAMILY,
      evaluations: rootScores.length,
      engineTransitions,
      rootRetained: eligibleActionKeys.length,
      rootEvaluated: summary.evaluatedActionKeys.length,
    },
    legalActionKeys: context.table.actionKeys,
    legalActionHash: context.table.legalActionHash,
    eligibleActionKeys,
    evaluatedActionKeys: summary.evaluatedActionKeys,
    scores,
    referenceActionKey: summary.referenceActionKey,
    tieActionKeys: summary.tieActionKeys,
    scoreCoverage: summary.scoreCoverage,
    truncated: false,
    truncatedReason: null,
    transitionErrors: errors,
    elapsedMs: Date.now() - started,
    validForPrimary: validity.validForPrimary,
    invalidReasons: validity.invalidReasons,
  }
}
