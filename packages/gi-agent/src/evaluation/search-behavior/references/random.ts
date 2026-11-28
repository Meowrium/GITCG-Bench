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
 * search-behavior/references/random — Uniform Random 参照（Track A 的随机机会参照）。
 *
 * 口径（`DECISION.md` §8、修订稿"参照算法族"表）：
 * - 分布**只**定义在规范化动作身份（`actionKey`）上，均匀等概率；不领取搜索族标签；
 * - 它**不是**其他算法一致率的数学下界，报告里必须写成"随机机会参照"；
 * - 均匀分布没有唯一 argmax，因此 Top-1 预测 = 用冻结搜索种子从该分布抽一次的结果
 *   （可复现），`tieActionKeys` = 该单一动作。抽样不是"给随机参照补一个排名"，
 *   而是让 exact-match 口径对随机基线下也有定义；`scores` 仍是真正的均匀概率，
 *   供分布类指标使用。
 *
 * 不做：任何状态推进（随机参照不消费估值、不施加动作）。因此 `transitionErrors`
 * 恒为空、`scoreCoverage` 恒 1（分布覆盖全部保留根）。
 */

import { mulberry32 } from "../statistics/prng.js"
import {
  RANDOM_REFERENCE_FAMILY,
  UNIFORM_RANDOM_IMPLEMENTATION,
  eligibleActionKeysOf,
  evaluateTrackAValidity,
  legalActionContextOf,
  referenceConfigHashOf,
  summariseScores,
  type LegalActionContext,
  type ReferenceOutputBase,
} from "./shared.js"
import type { GameState } from "@gi-tcg/core"

export const UNIFORM_RANDOM_REFERENCE_VERSION = "search-behavior-random-reference/1.0.0" as const

/** Random 参照配置：只有一个已经冻结的搜索种子（不消费估值与续推）。 */
export interface RandomReferenceConfig {
  /** 冻结搜索种子；同一状态的所有参照共用预定种子集合。 */
  searchSeed: number
}

export interface RandomReferenceInput {
  stateId: string
  state: GameState
  who: 0 | 1
  config: RandomReferenceConfig
  /** 复用外部已构建的动作表时传入（保证四族共享同一份 legalActionHash）。 */
  context?: LegalActionContext
}

export interface RandomReferenceOutput extends ReferenceOutputBase {
  referenceFamily: "random"
  /** `scores` 的语义：均匀概率（不是"求值分数"）。 */
  scoreKind: "probability"
  /** 冻结种子抽样得到的 Top-1 预测（均匀分布没有唯一 argmax）。 */
  drawnActionKey: string | null
  /** 抽样在保留根规范序里的下标；空集合时为 null。 */
  drawnIndex: number | null
}

/**
 * 跑一次 Uniform Random 参照。
 *
 * `searchSeed` 必须是整数（非整数直接抛，属 batch-fatal 配置错误）。
 */
export async function runRandomReference(
  input: RandomReferenceInput,
): Promise<RandomReferenceOutput> {
  const { stateId, state, who, config } = input
  if (!Number.isInteger(config.searchSeed)) {
    throw new Error(`Random reference requires an integer searchSeed, received ${String(config.searchSeed)}`)
  }
  const started = Date.now()
  const context = input.context ?? (await legalActionContextOf(state, who))
  const eligibleActionKeys = eligibleActionKeysOf(context.table)

  const probability = eligibleActionKeys.length === 0 ? 0 : 1 / eligibleActionKeys.length
  const scores: Record<string, number> = {}
  for (const key of eligibleActionKeys) scores[key] = probability

  // 均匀分布的"预测"用冻结种子抽一次：契约不允许从多个并列里事后挑一个，也不允许
  // 用引擎下标顺序代替裁决。抽样对同一 (seed, 保留根集合) 是确定性的。
  let drawnIndex: number | null = null
  let drawnActionKey: string | null = null
  if (eligibleActionKeys.length > 0) {
    const rng = mulberry32(config.searchSeed)
    drawnIndex = Math.min(
      eligibleActionKeys.length - 1,
      Math.floor(rng() * eligibleActionKeys.length),
    )
    drawnActionKey = eligibleActionKeys[drawnIndex]
  }

  const summary = summariseScores({ scoresByKey: scores, eligibleActionKeys })
  const configHash = referenceConfigHashOf({
    implementationName: UNIFORM_RANDOM_IMPLEMENTATION,
    implementationVersion: UNIFORM_RANDOM_REFERENCE_VERSION,
    config: { searchSeed: config.searchSeed },
    searchSeed: config.searchSeed,
    who,
    valueImplementation: "none",
  })
  const validity = evaluateTrackAValidity({
    truncated: false,
    transitionErrorCount: 0,
    scoreCoverage: summary.scoreCoverage,
    evaluatedCount: summary.evaluatedActionKeys.length,
    eligibleCount: eligibleActionKeys.length,
  })

  return {
    stateId,
    referenceFamily: RANDOM_REFERENCE_FAMILY,
    implementationName: UNIFORM_RANDOM_IMPLEMENTATION,
    implementationVersion: UNIFORM_RANDOM_REFERENCE_VERSION,
    configHash,
    searchSeed: config.searchSeed,
    requestedBudget: {
      kind: RANDOM_REFERENCE_FAMILY,
      continuationActions: 0,
      samples: 1,
    },
    actualBudget: {
      kind: RANDOM_REFERENCE_FAMILY,
      evaluations: 0,
      engineTransitions: 0,
      rootRetained: eligibleActionKeys.length,
      rootEvaluated: eligibleActionKeys.length,
    },
    legalActionKeys: context.table.actionKeys,
    legalActionHash: context.table.legalActionHash,
    eligibleActionKeys,
    evaluatedActionKeys: summary.evaluatedActionKeys,
    scores,
    // 代表动作与并列集合走**分数口径**（与其它三族同一条规则）：均匀分布下全部
    // 候选分数相同 ⇒ 并列集合 = 全部规则可用的动作，代表 = 其中 actionKey 最小者。
    // 抽样结果 `drawnActionKey` 只作诊断读数保留，**不得**当作唯一预测——
    // 那是"从多个并列里事后挑一个"，metrics 的自检会（正确地）判为口径不一致。
    referenceActionKey: summary.referenceActionKey,
    tieActionKeys: summary.tieActionKeys,
    scoreCoverage: summary.scoreCoverage,
    truncated: false,
    truncatedReason: null,
    transitionErrors: [],
    elapsedMs: Date.now() - started,
    validForPrimary: validity.validForPrimary,
    invalidReasons: validity.invalidReasons,
    scoreKind: "probability",
    drawnActionKey,
    drawnIndex,
  }
}
