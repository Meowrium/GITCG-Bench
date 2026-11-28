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
 * search-behavior/references/shared — 参照族共享的类型、口径与装配（t12）。
 *
 * 三个 Track A 参照族（Random / 公共估值 Greedy / 受控 Beam）与 t10 的 ISMCTS 参照
 * **必须产出同形输出**（`requirements.json.referenceOutput.requiredFields`），并共用：
 * 同一份规范化合法动作表（`legalActionHash`）、同一个公共节点求值器（`values.ts`）、
 * 同一套并列裁决（`action-identity/canonical.ts`）。
 *
 * 本模块**不**实现任何搜索：只提供类型、预算记录、并列与覆盖率的唯一计算点，以及
 * "取合法动作表"的装配助手。任何一族自己再写一遍并列裁决都属口径分叉。
 *
 * 范围纪律：`BoundedSearcher` 是 **Track B** 的原生实现，命名固定为
 * {@link NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION}；本目录的 Track A Beam
 * （{@link BEAM_REFERENCE_FAMILY}）与它同名会误导读者，因此两者的名字分开放：
 * Track A 用 `controlled-beam-public-value`，Track B 用 `native-bounded-searcher`。
 */

import type { GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import { legalActions } from "../../../mcts/engine-step.js"
import {
  buildCanonicalActionTable,
  canonicalTieBreak,
  canonicalJsonOfValue,
  selectTieSet,
  sha256Hex,
  type CanonicalActionEntry,
  type CanonicalActionTable,
} from "../action-identity/index.js"
import type { PublicTransitionError } from "../values.js"

/** 参照族标签（研究表里的族名，不含实现细节）。 */
export type ReferenceFamily = "random" | "greedy" | "beam" | "ismcts"

/** Track A：受控 Beam（公共估值）的实现名。 */
export const BEAM_REFERENCE_FAMILY = "beam" as const
export const CONTROLLED_BEAM_IMPLEMENTATION = "controlled-beam-public-value" as const
/** Track A：公共估值 Greedy 的实现名。 */
export const GREEDY_REFERENCE_FAMILY = "greedy" as const
export const PUBLIC_VALUE_GREEDY_IMPLEMENTATION = "greedy-public-value" as const
/** Track A：Uniform Random（随机机会参照，不领取搜索族标签）。 */
export const RANDOM_REFERENCE_FAMILY = "random" as const
export const UNIFORM_RANDOM_IMPLEMENTATION = "uniform-random-action-key" as const

/**
 * Track B：原生 `BoundedSearcher` 的实现名。
 *
 * 常量定义在 `runtime/search/types.ts`（生产侧唯一归属），这里只做再导出，避免两处
 * 各写一份字符串。任何 Track B 结果必须带这个名字，不得写进 `beam` 族。
 */
export const NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION = "native-bounded-searcher" as const
export const NATIVE_BOUNDED_SEARCHER_FAMILY = "beam-native" as const

/** 一个参照跑的请求预算（各族字段不同，共用 `kind` 判别）。 */
export interface ReferenceRequestedBudget {
  kind: ReferenceFamily | "beam-native"
  /** 施加候选动作后再推进的主动动作数（公共节点求值器的续推深度）。 */
  continuationActions: number
  /** Random：请求的抽样次数（恒 1：主口径是均匀分布本身，不是抽样估计）。 */
  samples?: number
  /** Beam：width / depth / expansionTopK / rootTopK 等全部显式记录。 */
  width?: number
  depth?: number
  expansionTopK?: number
  rootTopK?: number
  /**
   * Beam：fast 扩展 / cross-round / bonus / feasibility 的**实际生效值**。
   *
   * 契约要求这些开关"显式写入配置"：只进 `configHash` 不够——哈希不可读，审计时必须能
   * 直接从预测行读出当时到底开没开、阈值多少。缺省（不做该项）记 `null`。
   */
  fastExpansion?: { maxActions: number; topK: number } | null
  crossRound?: { enabled: boolean; maxActions: number } | null
  bonus?: { initiativeSteal: number; crossRoundFast: number; minDepth: number } | null
  feasibilityFloor?: number | null
}

/** 一个参照跑的实际预算（可核验"固定工作量是否跑满"）。 */
export interface ReferenceActualBudget {
  kind: ReferenceFamily | "beam-native"
  /** 实际做过的公共节点求值次数（含失败的重试前尝试）。 */
  evaluations: number
  /** 实际施加的引擎主动动作数。 */
  engineTransitions: number
  /** Beam：实际扩展的层数。 */
  levels?: number
  /** Beam：根保留集合大小（应用根剪枝之后）。 */
  rootRetained?: number
  /** Beam：根求值集合大小（= evaluated 的动作数）。 */
  rootEvaluated?: number
}

/**
 * 参照输出基类（Track A/ B 共用；ISMCTS 的 `ReferenceOutput` 是它的超集）。
 *
 * `scores` 只含**已求值**动作；未求值动作不得出现在 `scores` 里，也不得写 0 / 0.5。
 */
export interface ReferenceOutputBase {
  stateId: string
  referenceFamily: ReferenceFamily | "beam-native"
  implementationName: string
  implementationVersion: string
  configHash: string
  searchSeed: number
  requestedBudget: ReferenceRequestedBudget
  actualBudget: ReferenceActualBudget
  legalActionKeys: string[]
  legalActionHash: string
  eligibleActionKeys: string[]
  evaluatedActionKeys: string[]
  scores: Record<string, number>
  referenceActionKey: string | null
  tieActionKeys: string[]
  scoreCoverage: number
  truncated: boolean
  truncatedReason: string | null
  transitionErrors: PublicTransitionError[]
  elapsedMs: number
  validForPrimary: boolean
  invalidReasons: string[]
}

/** 合法动作表 + 原始 VALID 候选（同一状态下唯一真源）。 */
export interface LegalActionContext {
  actions: ActionInfoWithModification[]
  table: CanonicalActionTable
}

/**
 * 取某状态的规范化合法动作表。
 *
 * `who` 缺省 = `state.currentTurn`；调用方应显式传被测侧，避免状态与条目来自不同决策点
 * 时读错出战角色（与 `action-identity/resolve.ts` 的 `who` 口径一致）。
 */
export async function legalActionContextOf(
  state: GameState,
  who?: 0 | 1,
): Promise<LegalActionContext> {
  const actions = await legalActions(state)
  const table = buildCanonicalActionTable(actions, { state, who })
  return { actions, table }
}

/** 并列与覆盖率的唯一计算点。 */
export interface ScoreSummary {
  evaluatedActionKeys: string[]
  referenceActionKey: string | null
  tieActionKeys: string[]
  scoreCoverage: number
}

/**
 * 从"已求值分数"汇总出并列集合、代表动作与覆盖率。
 *
 * - `scoresByKey` 必须**只含已求值动作**（本函数不区分 0 与"未求值"，那由调用方保证）；
 * - `eligibleActionKeys` 是保留根里去掉歧义身份后的集合，作为覆盖率分母；
 * - 并列集合按 `actionKey` UTF-8 升序；代表动作 = 并列集合升序首项（仅用于稳定输出）。
 */
export function summariseScores(input: {
  scoresByKey: Record<string, number>
  eligibleActionKeys: readonly string[]
}): ScoreSummary {
  const entries = Object.entries(input.scoresByKey)
    .filter(([, score]) => Number.isFinite(score))
    .map(([actionKey, score]) => ({ actionKey, score }))
  const tieSet = selectTieSet(entries)
  const evaluatedActionKeys = entries
    .map((e) => e.actionKey)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const scoreCoverage = input.eligibleActionKeys.length === 0
    ? 0
    : evaluatedActionKeys.length / input.eligibleActionKeys.length
  return {
    evaluatedActionKeys,
    referenceActionKey: canonicalTieBreak(tieSet)?.actionKey ?? null,
    tieActionKeys: tieSet.map((e) => e.actionKey),
    scoreCoverage,
  }
}

/**
 * 主指标可接受性（与 `requirements.json.referenceOutput.validForPrimaryWhen` 对齐）。
 *
 * 族内特有的额外条件（ISMCTS 的跨确定化诊断、确定化数）由该族自己追加。
 */
export function evaluateTrackAValidity(input: {
  truncated: boolean
  transitionErrorCount: number
  scoreCoverage: number
  evaluatedCount: number
  eligibleCount: number
}): { validForPrimary: boolean; invalidReasons: string[] } {
  const invalidReasons: string[] = []
  if (input.truncated) invalidReasons.push("truncated")
  if (input.transitionErrorCount > 0) invalidReasons.push("transition-error")
  if (input.evaluatedCount === 0) invalidReasons.push("no-evaluated-actions")
  if (input.eligibleCount === 0) invalidReasons.push("no-eligible-actions")
  if (input.scoreCoverage !== 1) invalidReasons.push("incomplete-score-coverage")
  return { validForPrimary: invalidReasons.length === 0, invalidReasons }
}

/** 冻结配置哈希（含实现名、版本、配置、搜索种子、被测侧与估值实现标识）。 */
export function referenceConfigHashOf(input: {
  implementationName: string
  implementationVersion: string
  config: unknown
  searchSeed: number
  who: 0 | 1
  valueImplementation: string
}): string {
  return sha256Hex(
    canonicalJsonOfValue({
      implementationName: input.implementationName,
      implementationVersion: input.implementationVersion,
      config: input.config,
      searchSeed: input.searchSeed,
      who: input.who,
      valueImplementation: input.valueImplementation,
      // 主运行没有墙钟停止；字段保留是为了让哈希与 ISMCTS 的同名字段同形。
      timeBudgetMs: null,
    }),
  )
}

/**
 * 保留根（去掉歧义身份后的 `eligibleActionKeys`）。
 *
 * 歧义 `actionKey` 不能作为唯一身份使用（`ambiguous-action-identity`），因此它不是
 * "保留根"的一部分，也不进覆盖率分母。
 */
export function eligibleActionKeysOf(table: CanonicalActionTable): string[] {
  return table.entries
    .filter((entry) => !entry.ambiguous)
    .map((entry) => entry.actionKey)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

/** 保留根条目（歧义项已排除，序同 {@link eligibleActionKeysOf}）。 */
export function eligibleEntriesOf(table: CanonicalActionTable): CanonicalActionEntry[] {
  return table.entries
    .filter((entry) => !entry.ambiguous)
    .slice()
    .sort((a, b) => (a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0))
}

/** 断言：两个参照在同一状态上必须收到同一份规范化动作表哈希。 */
export function assertSameLegalActionHash(
  expected: string,
  actual: string,
  context: string,
): void {
  if (expected !== actual) {
    throw new Error(
      `${context}: legal-action table mismatch (expected ${expected}, received ${actual}); all references must share one canonical table`,
    )
  }
}
