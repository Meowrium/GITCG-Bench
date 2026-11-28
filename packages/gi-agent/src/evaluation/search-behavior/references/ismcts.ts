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
 * search-behavior/references/ismcts — ISMCTS 参照适配层（t10 冻结接口）。
 *
 * 职责边界：
 * - 只把 `ismctsSearch` 的结果规范化成 **ReferenceOutput**（含请求/实际预算、
 *   合法/可用/已求值动作键、只对已求值动作的分数、并列集合、截断与转移诊断）；
 * - **不做**研究分类、不算 agreement / 置信区间、不读 trace、不加载状态。这些属于
 *   t11（统计）与 t3（集成）；t12 的状态管线把 `stateId` / 恢复状态喂进来即可。
 *
 * 固定工作量：适配层**不接受** `timeBudgetMs`，并显式以 `timeBudgetMs: undefined`
 * 调用搜索——主运行没有墙钟停止。任何截断/部分求值都会以 `truncated`、
 * `truncatedReason`、`invalidReasons` 体现，`validForPrimary=false`。
 *
 * 选择口径（t27 修复 wheel：与搜索内部 `selectBestRoot` **完全一致**）：
 * - 选择序 = `totalVisits` 降序 → `meanQ` 降序 → `actionKey` UTF-8 升序（`selectBestRoot` 原文）；
 * - `scores` 是**选择一致分数**：`totalVisits + qFraction(meanQ)`，`qFraction` 把 meanQ
 *   严格单调映射到 [0, 1)。于是"分数越高 = 搜索越可能选它"，同分数 ⇔ 同访问量且同 meanQ；
 * - `tieActionKeys` = 同访问量且同 meanQ 的已求值动作（按 actionKey 升序），
 *   `referenceActionKey` = 其首项 = `selectBestRoot` 的胜者；
 * - 访问概率（`visitProbabilityNormalizedByActualTotal`）降为**辅助诊断**，只写在
 *   `auxiliaryScores` 里；未求值动作既不进 `scores` 也不进并列集合。
 */

import type { GameState } from "@gi-tcg/core"
import {
  DEFAULT_ISMCTS_CONFIG,
  ISMCTS_IMPLEMENTATION_NAME,
  evaluateIsmctsValidity,
  ismctsSearch,
  selectBestRoot,
  type IsmctsActionIdentityPort,
  type IsmctsActualBudget,
  type IsmctsIdentityDiagnostic,
  type IsmctsRequestedBudget,
  type IsmctsTransitionError,
  type LeafEvaluator,
} from "../../../mcts/ismcts.js"
import type { DecideActionFn } from "../../../mcts/engine-step.js"
import { hpLeaf } from "../../../mcts/heuristic-leaf.js"
import {
  actionInstanceSignature,
  buildCanonicalActionTable,
  canonicalJsonOfValue,
  canonicalTieBreak,
  compareUtf8,
  crossDeterminizationKeyOfEngineAction,
  mapRetainedRootsToDeterminization,
  selectTieSet,
  sha256Hex,
} from "../action-identity/index.js"
import type { IsmctsCanonicalActionTable } from "../../../mcts/ismcts.js"

/**
 * 显式注入给搜索的动作身份端口（t3 依赖注入）。
 *
 * 研究路径**必须**注入：`mcts/ismcts.ts` 在未注入时会惰性动态 import 同一实现
 * （为兼容历史调用方），这里注入后研究路径不发生任何动态 import，且把"键盘规则只有
 * 一份实现"这件事在类型层面钉住。
 */
export const ISMCTS_IDENTITY_PORT: IsmctsActionIdentityPort = {
  buildCanonicalActionTable: (actions, args) =>
    buildCanonicalActionTable(actions, args) as unknown as IsmctsCanonicalActionTable,
  crossDeterminizationKeyOf: (action, state) => crossDeterminizationKeyOfEngineAction(action, state),
  mapRetainedRoots: (input) => mapRetainedRootsToDeterminization(input),
  actionInstanceSignature,
  compareKeys: compareUtf8,
}

/** 参照族名（研究表里的族标签；实现名另存 `implementationName`）。 */
export const ISMCTS_REFERENCE_FAMILY = "ismcts" as const
/** 适配层版本（写入 ReferenceOutput；接口变更须递增）。 */
export const ISMCTS_REFERENCE_VERSION = "search-behavior-ismcts-reference/1.0.0" as const

/**
 * 冻结的参照配置（不含 `timeBudgetMs`：主运行禁止墙钟停止）。
 *
 * `pwAlpha: 1` ⇒ 当 `simulations >= 根宽` 时渐进保留不退化为剪枝（主比较要求各参照
 * 共用同一根集合）。需要研究根剪枝时，用独立配置名另立曲线并在产物里记录
 * `requestedBudget.rootWidth`。
 */
export interface IsmctsReferenceConfig {
  determinizations: number
  simulations: number
  roundActionBudget: number
  pwAlpha: number
  explorationConstant?: number
}

export const DEFAULT_ISMCTS_REFERENCE_CONFIG: IsmctsReferenceConfig = {
  determinizations: DEFAULT_ISMCTS_CONFIG.determinizations,
  simulations: DEFAULT_ISMCTS_CONFIG.simulations,
  roundActionBudget: DEFAULT_ISMCTS_CONFIG.roundActionBudget,
  pwAlpha: 1,
  explorationConstant: DEFAULT_ISMCTS_CONFIG.explorationConstant,
}

/** 参照输出里的预算块（与 `ismcts.ts` 同形，冻结字段名）。 */
export type ReferenceRequestedBudget = IsmctsRequestedBudget
export type ReferenceActualBudget = IsmctsActualBudget

/**
 * 统一参照输出（ISMCTS 版）。字段名与 t2 `requirements.json.referenceOutput` 对齐；
 * Random / Greedy / Beam 产出同形对象（族与实现名不同）。
 */
export interface ReferenceOutput {
  stateId: string
  referenceFamily: "ismcts"
  implementationName: string
  implementationVersion: string
  /** 冻结配置的规范哈希（含搜索种子与叶值实现标识）。 */
  configHash: string
  searchSeed: number
  requestedBudget: ReferenceRequestedBudget
  actualBudget: ReferenceActualBudget
  /** 全量合法动作键（规范序，含歧义项）。 */
  legalActionKeys: string[]
  legalActionHash: string
  /** 本次搜索实际保留的根（渐进保留后；`pwAlpha: 1` 时等于合法动作集）。 */
  eligibleActionKeys: string[]
  /** 真正求值过的动作键（规范序）。 */
  evaluatedActionKeys: string[]
  /**
   * **选择一致分数**（只含已求值动作）：`totalVisits + qFraction(meanQ)`。
   *
   * 与 `selectBestRoot` 同序：访问量优先、其次平均 Q、最后 actionKey 字节序。
   * 访问概率不是主读数（见 `auxiliaryScores.visitProbabilityNormalizedByActualTotal`）。
   */
  scores: Record<string, number>
  /** 辅助读数（不进入主指标；仅供诊断）。 */
  auxiliaryScores: {
    /** 平均 Q（只在已求值世界聚合）。 */
    qMean: Record<string, number>
    /** 原始访问求和。 */
    rawVisitSum: Record<string, number>
    /** 原始访问和 / 实际确定化数。 */
    visitMeanPerDeterminization: Record<string, number>
    /** 按实际总访问量规范化的访问概率（= `scores`）。 */
    visitProbabilityNormalizedByActualTotal: Record<string, number>
  }
  referenceActionKey: string | null
  /** 与最高分在冻结容差内并列的已求值动作（按 `actionKey` 升序）。 */
  tieActionKeys: string[]
  /** `|evaluatedActionKeys| / |eligibleActionKeys|`。 */
  scoreCoverage: number
  truncated: boolean
  truncatedReason: string | null
  transitionErrors: IsmctsTransitionError[]
  crossDeterminizationDiagnostics: IsmctsIdentityDiagnostic[]
  elapsedMs: number
  validForPrimary: boolean
  invalidReasons: string[]
}

/**
 * 与 `selectBestRoot` 完全一致的选择读数（纯函数，导出以便回归对照）。
 *
 * `meanQ` 非有限的候选（未求值 / 无效叶值）**不参与选择**，但仍以最差分数出现在
 * `scores` 里（分数键必须覆盖全部已求值动作），绝不写 NaN。
 */
export interface ChoiceCandidate {
  actionKey: string
  totalVisits: number
  meanQ: number
}

export interface ChoiceOutcome {
  /** 选择一致分数：`totalVisits + qFraction(meanQ)` ∈ `[visits, visits + 1)`。 */
  scores: Record<string, number>
  /**
   * 由 `scores` 按**冻结容差**（`1e-9 * max(1,|a|,|b|)`，`selectTieSet` 唯一实现）
   * 推导出的并列集合，按 actionKey UTF-8 升序。
   *
   * 为什么不用"访问量与 meanQ 精确相等"：metrics 侧自检会用同一份 `scores` + 同一容差
   * 重算并列集合，两种口径一旦不同（近 Q 落在容差内）就必然互相矛盾。容差口径是冻结的
   * 唯一真相，核心选择序只在 `selectBestRoot` 里做精确比较。
   */
  tieActionKeys: string[]
  /** 并列集合的 UTF-8 首项（稳定输出位，不代表唯一最优）。 */
  referenceActionKey: string | null
  /** `selectBestRoot` 在**可参与选择**的候选上的下标（-1 = 没有可参与候选）。 */
  bestIndex: number
  /**
   * `selectBestRoot` 选中的动作键（-1 时为 null）。
   *
   * 它与 `referenceActionKey` **可以不同**：核心用精确 Q 比较，容差并列集合的首项是
   * UTF-8 序的稳定输出。二者的一致性要求只是"核心胜者属于并列集合"，不是"等于首项"。
   */
  bestActionKey: string | null
}

/** meanQ → [0, 1) 的严格单调映射（用于把"访问量优先、Q 次之"编成单一分数）。 */
export function qFractionOf(meanQ: number): number {
  if (!Number.isFinite(meanQ)) return 0
  return 0.5 * (1 + (2 / Math.PI) * Math.atan(meanQ))
}

export function choiceOutcomeOfCandidates(
  candidates: readonly ChoiceCandidate[],
  compareKeys: (a: string, b: string) => number = compareUtf8,
): ChoiceOutcome {
  const scores: Record<string, number> = {}
  for (const candidate of candidates) {
    scores[candidate.actionKey] = candidate.totalVisits + qFractionOf(candidate.meanQ)
  }
  const selectable = candidates.filter((candidate) => Number.isFinite(candidate.meanQ))
  const bestIndex = selectBestRoot(selectable, compareKeys)
  if (bestIndex < 0) {
    return { scores, tieActionKeys: [], referenceActionKey: null, bestIndex, bestActionKey: null }
  }
  // 并列集合按**冻结容差**从 scores 推导（与 metrics 自检同一个 `selectTieSet`）。
  const tieEntries = Object.entries(scores).map(([actionKey, score]) => ({ actionKey, score }))
  const tieSet = selectTieSet(tieEntries)
  const tieActionKeys = tieSet.map((entry) => entry.actionKey)
  return {
    scores,
    tieActionKeys,
    referenceActionKey: canonicalTieBreak(tieSet)?.actionKey ?? null,
    bestIndex,
    bestActionKey: selectable[bestIndex]!.actionKey,
  }
}

export interface IsmctsReferenceInput {
  /** 状态行 id（t12 提供；本模块只回填，不解析）。 */
  stateId: string
  /** 恢复后的观察状态。 */
  state: GameState
  /** 被测侧（做决策的玩家）。 */
  who: 0 | 1
  /** 冻结配置（不含 timeBudgetMs）。 */
  config: IsmctsReferenceConfig
  /** 冻结搜索种子（每个状态的所有参照共用预定种子集合）。 */
  searchSeed: number
  /** 公共节点求值器；缺省 `hpLeaf`（Track A 默认公共估值）。 */
  leafValue?: LeafEvaluator
  opponentDecide?: DecideActionFn
  selfTailDecide?: DecideActionFn
}

/**
 * 跑一次 ISMCTS 参照，返回统一参照输出。
 *
 * 不抛"研究分类"相关的错误；配置错误（负预算、非整数种子）直接抛，属于 batch-fatal。
 */
export async function runIsmctsReference(
  input: IsmctsReferenceInput,
): Promise<ReferenceOutput> {
  const { stateId, state, who, config, searchSeed } = input
  if (!Number.isInteger(searchSeed)) {
    throw new Error(`ISMCTS reference requires an integer searchSeed, received ${String(searchSeed)}`)
  }
  if (
    !Number.isFinite(config.determinizations) || config.determinizations < 1 ||
    !Number.isFinite(config.simulations) || config.simulations < 1 ||
    !Number.isFinite(config.roundActionBudget) || config.roundActionBudget < 0
  ) {
    throw new Error(`invalid ISMCTS reference config: ${JSON.stringify(config)}`)
  }
  const explorationConstant = config.explorationConstant ?? DEFAULT_ISMCTS_CONFIG.explorationConstant
  const leafValue = input.leafValue ?? hpLeaf
  const leafId = input.leafValue === undefined ? "hpLeaf" : "custom"

  const configHash = sha256Hex(
    canonicalJsonOfValue({
      implementationName: ISMCTS_IMPLEMENTATION_NAME,
      implementationVersion: ISMCTS_REFERENCE_VERSION,
      config: {
        determinizations: config.determinizations,
        simulations: config.simulations,
        roundActionBudget: config.roundActionBudget,
        pwAlpha: config.pwAlpha,
        explorationConstant,
      },
      searchSeed,
      who,
      leaf: leafId,
      timeBudgetMs: null,
    }),
  )

  const result = await ismctsSearch(state, who, leafValue, {
    config: {
      determinizations: config.determinizations,
      simulations: config.simulations,
      roundActionBudget: config.roundActionBudget,
      pwAlpha: config.pwAlpha,
      explorationConstant,
      seed: searchSeed,
      // 主运行没有墙钟停止：显式覆写，避免任何上游默认值泄漏进来。
      timeBudgetMs: undefined,
    },
    opponentDecide: input.opponentDecide,
    selfTailDecide: input.selfTailDecide,
    // 显式注入身份端口：研究路径不发生动态 import（见 ISMCTS_IDENTITY_PORT 注释）。
    identity: ISMCTS_IDENTITY_PORT,
  })

  const qMean: Record<string, number> = {}
  const rawVisitSum: Record<string, number> = {}
  const visitMeanPerDeterminization: Record<string, number> = {}
  const visitProbabilityNormalizedByActualTotal: Record<string, number> = {}
  const choiceCandidates: ChoiceCandidate[] = []

  for (const originalIndex of result.evaluatedOriginalIndices) {
    const key = result.canonicalActionTable.entries.find(
      (e) => e.originalIndex === originalIndex,
    )?.actionKey
    if (key === undefined) continue
    const probability = result.visitProbabilityNormalizedByActualTotal[originalIndex] ?? 0
    const meanQ = result.scores[originalIndex] ?? Number.NaN
    const visits = result.rawVisitSum[originalIndex] ?? 0
    qMean[key] = meanQ
    rawVisitSum[key] = visits
    visitMeanPerDeterminization[key] = result.visitMeanPerDeterminization[originalIndex] ?? 0
    visitProbabilityNormalizedByActualTotal[key] = probability
    choiceCandidates.push({ actionKey: key, totalVisits: visits, meanQ })
  }

  // 选择读数与 `selectBestRoot` 同一序（访问量 → meanQ → actionKey），访问概率只作辅助。
  const choice = choiceOutcomeOfCandidates(choiceCandidates, compareUtf8)
  const scores = choice.scores
  const tieActionKeys = choice.tieActionKeys
  const referenceActionKey = choice.referenceActionKey

  const ambiguousActionKeys = result.canonicalActionTable.ambiguousActionKeys
  const eligibleActionKeys = result.rootRetainedActionKeys.filter(
    (key) => !ambiguousActionKeys.includes(key),
  )
  const evaluatedActionKeys = result.evaluatedActionKeys
  const scoreCoverage = eligibleActionKeys.length === 0
    ? 0
    : evaluatedActionKeys.length / eligibleActionKeys.length

  // 与 `selectBestRoot` 的**最终**胜者对照：映射失败或映射到别的动作都是显式无效原因，
  // 绝不"二选一"吞掉（这正是 t5 指出的口径漂移）。
  const bestKeyOfSearch = result.bestActionIndex >= 0
    ? result.canonicalActionTable.entries.find((entry) => entry.originalIndex === result.bestActionIndex)
        ?.actionKey ?? null
    : null
  // 核心胜者只需**属于**容差并列集合：它的精确 Q 可以比首项高（首项只是 UTF-8 稳定位）。
  const bestActionMismatch = bestKeyOfSearch !== null
    && !tieActionKeys.includes(bestKeyOfSearch)

  const validity = evaluateIsmctsValidity({
    truncated: result.truncated,
    transitionErrorCount: result.transitionErrors.length,
    crossDeterminizationDiagnosticCount: result.crossDeterminizationDiagnostics.length,
    determinizationsRun: result.determinizationsRun,
    requestedDeterminizations: config.determinizations,
    evaluatedCount: evaluatedActionKeys.length,
    retainedCount: eligibleActionKeys.length,
    ambiguousActionKeyCount: result.canonicalActionTable.ambiguousActionKeys.length,
    failedIdentityCount: result.canonicalActionTable.failedOriginalIndices.length,
  })
  const invalidReasons = bestActionMismatch
    ? [...validity.invalidReasons, "best-action-index-mismatch"]
    : validity.invalidReasons
  const validForPrimary = validity.validForPrimary && !bestActionMismatch

  return {
    stateId,
    referenceFamily: ISMCTS_REFERENCE_FAMILY,
    implementationName: ISMCTS_IMPLEMENTATION_NAME,
    implementationVersion: ISMCTS_REFERENCE_VERSION,
    configHash,
    searchSeed,
    requestedBudget: result.requestedBudget,
    actualBudget: result.actualBudget,
    legalActionKeys: result.legalActionKeys,
    legalActionHash: result.legalActionHash,
    eligibleActionKeys,
    evaluatedActionKeys,
    scores,
    auxiliaryScores: {
      qMean,
      rawVisitSum,
      visitMeanPerDeterminization,
      visitProbabilityNormalizedByActualTotal,
    },
    referenceActionKey,
    tieActionKeys,
    scoreCoverage,
    truncated: result.truncated,
    truncatedReason: result.truncatedReason,
    transitionErrors: result.transitionErrors,
    crossDeterminizationDiagnostics: result.crossDeterminizationDiagnostics,
    elapsedMs: result.elapsedMs,
    validForPrimary,
    invalidReasons,
  }
}
