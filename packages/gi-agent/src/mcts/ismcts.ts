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
 * V31 F6 / V30 §6.3 Step 3 — Information-Set MCTS (ISMCTS)，研究参照修订版。
 *
 * 与旧版（`actionSignature` 只到定义 id、跨确定化取首个同签名动作、未求值动作默认
 * 0.5 分、默认 500ms 墙钟截断）的关键差异——全部由 search-behavior 契约冻结：
 *
 * 1. **完整动作身份进入搜索内部**。根候选先经 `action-identity` 生成 `actionKey`
 *    （状态内完整身份）与 `crossDeterminizationKey`（公开身份，不含实例 id）。同一技能
 *    或同一卡牌的不同目标因此**不会合并**；跨确定化映射按公开键一一对应，公开键重复时
 *    只用实例签名做唯一化细化，仍不唯一即记 `cross-determinization-unmapped`，
 *    **不取首项**、也**不用确定化状态的叶值冒充动作后的叶值**。
 *
 * 2. **固定工作量由调用方显式声明**。默认配置保留历史墙钟上限（`timeBudgetMs: 500`），
 *    以免改变既有非实验调用方的延迟行为；**研究主运行必须显式传 `timeBudgetMs:
 *    undefined`**（`references/ismcts.ts` 已固定如此）。任何中途停止都会标 `truncated`
 *    + `truncatedReason`，且半程世界只对已求值动作计入 Q/访问量，结果 `validForPrimary
 *    = false`。
 *
 * 3. **未求值与真实 0 分可区分**。`scores` 只为已求值动作给数（其余 `null`）；Q 用
 *    `qSum/qCount`（只在真正求值过的世界聚合）；PUCT 只让已求值动作参与访问分配。
 *
 * 4. **所有会受引擎返回顺序影响的裁决按 `actionKey`**：渐进保留、PUCT argmax、最终根
 *    选择三处都是；打乱引擎动作顺序不改变表、哈希、访问分配与最终选择。
 *
 * 5. **预算与诊断随结果返回**：请求/实际预算、`determinizationsRun`、
 *    `engineTransitions`、保留根集合、已求值集合、截断原因、转移错误、
 *    跨确定化诊断。
 *
 * 本模块只产出参照结果，不做研究分类（分类在 t11/t3 的统计与集成层）。
 */

import type { GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../runtime/adapters/internal-types.js"
import { declareEndDecide, isValidDecisionIndex, legalActions, runEngineActions, type DecideActionFn } from "./engine-step.js"
import { randomizeUnknowns, makeLcg, type Rng } from "./determinization.js"
import { groupActions, progressiveWidth, type ActionGroupKey } from "./action-grouping.js"

/**
 * 动作身份端口（t3 集成）。
 *
 * 为什么是端口而不是 import：`evaluation/search-behavior/**` 依赖 `mcts/**`
 * （`engine-step` / `ismcts` / `heuristic-leaf`），若本文件再静态 import
 * `evaluation/search-behavior/action-identity` 就形成模块环。因此本文件只声明
 * **结构类型**并把实现以参数注入；动作键规则仍然只有一份实现（在
 * `evaluation/search-behavior/action-identity`），这里不复制任何键规则。
 *
 * 缺省解析见 {@link resolveIsmctsIdentityPort}：研究路径（`references/ismcts.ts`）
 * 显式注入；历史调用方（`plan-player-io` / `plan:eval` / mcts CLI）不传端口时，
 * 由下面的一次**惰性动态 import**取到同一实现——惰性动态 import 不产生静态模块边，
 * 不构成环。
 */
export interface IsmctsIdentityDiagnostic {
  code: string
  severity: "error" | "warning"
  module: string
  message: string
  actionKey?: string
  originalIndex?: number
  detail?: Record<string, unknown>
}

/** 规范化动作表的最小结构（与 `action-identity/table.ts` 的 `CanonicalActionTable` 同形）。 */
export interface IsmctsCanonicalActionEntry {
  actionKey: string
  readableIdentityJson: string
  crossDeterminizationKey: string
  originalIndex: number
  ambiguous: boolean
  /** 规范化身份（由身份模块产出；本文件不读其内部字段）。 */
  identity: unknown
}

export interface IsmctsCanonicalActionTable {
  schemaVersion: string
  entries: IsmctsCanonicalActionEntry[]
  actionKeys: string[]
  eligibleActionKeys: string[]
  ambiguousActionKeys: string[]
  duplicates: { actionKey: string; originalIndices: number[] }[]
  failedOriginalIndices: number[]
  legalActionHash: string
  diagnostics: IsmctsIdentityDiagnostic[]
}

export type IsmctsCrossDeterminizationKeyResult =
  | { ok: true; crossDeterminizationKey: string }
  | { ok: false; diagnostics: IsmctsIdentityDiagnostic[] }

export interface IsmctsDeterminizationMapping {
  localIndices: (number | null)[]
  mappedLocalIndices: number[]
  diagnostics: IsmctsIdentityDiagnostic[]
}

export interface IsmctsMappingInput {
  rootActionKeys: readonly string[]
  rootPublicKeys: readonly string[]
  rootInstanceSignatures: readonly string[]
  detPublicKeys: readonly string[]
  detInstanceSignatures: readonly string[]
  determinizationIndex: number
}

/** 搜索需要的全部动作身份能力（唯一实现 = `action-identity` 模块）。 */
export interface IsmctsActionIdentityPort {
  buildCanonicalActionTable(
    actions: readonly ActionInfoWithModification[],
    args: { state: GameState; who: 0 | 1 },
  ): IsmctsCanonicalActionTable
  crossDeterminizationKeyOf(
    action: ActionInfoWithModification,
    state: GameState,
  ): IsmctsCrossDeterminizationKeyResult
  mapRetainedRoots(input: IsmctsMappingInput): IsmctsDeterminizationMapping
  actionInstanceSignature(action: ActionInfoWithModification): string
  /** 规范键比较（UTF-8 字节序）。所有并列裁决都走它。 */
  compareKeys(a: string, b: string): number
}

/** 默认比较器：仅在**未注入端口**时用于 ASCII 键；注入端口时一律用 `port.compareKeys`。 */
function defaultCompareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 解析身份端口。
 *
 * - 显式注入（研究路径 / 测试）⇒ 直接使用，**不发生任何动态 import**；
 * - 未注入（历史调用方）⇒ 惰性 import 同一份实现。
 *
 * 远端 `action-identity/index.ts` 与本文件互不静态依赖（见本条文件头注释）。
 */
async function resolveIsmctsIdentityPort(
  injected: IsmctsActionIdentityPort | undefined,
): Promise<IsmctsActionIdentityPort> {
  if (injected !== undefined) return injected
  const module = await import("../evaluation/search-behavior/action-identity/index.js")
  return {
    buildCanonicalActionTable: (actions, args) =>
      module.buildCanonicalActionTable(actions, args) as unknown as IsmctsCanonicalActionTable,
    crossDeterminizationKeyOf: (action, state) =>
      module.crossDeterminizationKeyOfEngineAction(
        action,
        state,
      ) as IsmctsCrossDeterminizationKeyResult,
    mapRetainedRoots: (input) =>
      module.mapRetainedRootsToDeterminization(input) as IsmctsDeterminizationMapping,
    actionInstanceSignature: module.actionInstanceSignature,
    compareKeys: module.compareUtf8,
  }
}

/** 参照实现名（写入 ReferenceOutput 的 `implementationName`）。 */
export const ISMCTS_IMPLEMENTATION_NAME =
  "current-ismcts-short-rollout-puct-fixed-identity" as const

/**
 * Leaf value: win probability in [0, 1] for player `who` at `state`.
 * 研究参照统一使用公共节点求值器（默认 `hpLeaf`，见 `heuristic-leaf.ts`）。
 */
export type LeafEvaluator = (state: GameState, who: 0 | 1) => number

/**
 * Per-candidate prior over the legal action slate (need not be normalised).
 * Defaults to a flat prior when not supplied.
 */
export type ActionPriorFn = (
  state: GameState,
  who: 0 | 1,
  actions: ActionInfoWithModification[],
) => number[]

export interface IsmctsConfig {
  /** Number of determinizations (framework: 8–16). */
  determinizations: number
  /** PUCT bandit iterations per determinization (framework: 64–128). */
  simulations: number
  /** PUCT exploration constant. */
  explorationConstant: number
  /**
   * Max initiative actions the engine applies for the opponent's response +
   * tail before V takes over (approximates "1 full round", framework §4.1.1).
   */
  roundActionBudget: number
  /** Progressive widening exponent α (children kept ≈ ceil(visits^α)). */
  pwAlpha: number
  /**
   * Optional fixed seed for reproducible determinization. Omitted ⇒ a fresh
   * `Date.now()`-seeded LCG（显式非复现模式，不属于 seeded contract）。
   */
  seed?: number
  /**
   * 墙钟停止。默认 `500` 保持既有非实验调用方的延迟行为；**研究主运行必须显式传
   * `undefined`**（固定工作量才可复现、才可跨参照比较）。设置后一旦中途停止，结果带
   * `truncated` + `truncatedReason`，且 `validForPrimary = false`。
   */
  timeBudgetMs?: number | undefined
}

export const DEFAULT_ISMCTS_CONFIG: IsmctsConfig = {
  determinizations: 16,
  simulations: 128,
  explorationConstant: 1.4,
  roundActionBudget: 4,
  pwAlpha: 0.5,
  // 兼容既有调用方：默认仍保留 500ms 墙钟。研究主运行（references/ismcts.ts）显式传
  // `timeBudgetMs: undefined` 走固定工作量，不依赖本默认值。
  timeBudgetMs: 500,
}

/** 截断原因闭集（`null` = 未截断）。 */
export type IsmctsTruncatedReason = "time-budget-exceeded"

/** 请求预算（研究产物必须原样保存）。 */
export interface IsmctsRequestedBudget {
  simulations: number
  determinizations: number
  roundActionBudget: number
  pwAlpha: number
  /** 实际保留的根宽度（由 pwAlpha / simulations / 动作表共同决定）。 */
  rootWidth: number
  /** 搜索种子；null = 非复现模式。 */
  searchSeed: number | null
}

/** 实际预算 / 工作量读数。 */
export interface IsmctsActualBudget {
  /** 实际执行的 PUCT 迭代总数（跨确定化累加）。 */
  simulationsCompleted: number
  determinizationsRun: number
  engineTransitions: number
  elapsedMs: number
  rootWidth: number
  searchSeed: number | null
}

/** 单次求值失败（引擎转移或叶值评估；绝不静默跳过）。 */
export interface IsmctsTransitionError {
  determinizationIndex: number
  originalIndex: number
  actionKey: string
  crossDeterminizationKey: string
  /** 失败阶段：真实引擎转移 / 叶值评估。 */
  phase: "transition" | "leaf"
  message: string
}

export interface IsmctsResult {
  /** Chosen action's index in the *original* state's VALID action slate (-1 = 无可用身份). */
  bestActionIndex: number
  /** The chosen action info (from the original observed state). */
  bestAction: ActionInfoWithModification | null
  /**
   * 每个原始下标的**原始访问求和**（旧字段语义保持 = raw sum）。
   * 规范化读数见 `visitMeanPerDeterminization` / `visitProbabilityNormalizedByActualTotal`。
   */
  visitDistribution: number[]
  /** Root candidate actions (original observed state slate). */
  rootActions: ActionInfoWithModification[]
  /**
   * 每个原始下标的 Q（只在已求值世界聚合）；未求值为 `Number.NaN`
   * （旧版默认 0.5 的行为明确禁止）。结构化读数见 `scores`。
   */
  meanQ: number[]
  determinizationsRun: number
  engineTransitions: number
  elapsedMs: number

  implementationName: typeof ISMCTS_IMPLEMENTATION_NAME
  /** 规范化合法动作表（含 `legalActionHash` / 歧义键 / 身份解析失败下标）。 */
  canonicalActionTable: IsmctsCanonicalActionTable
  /** 全量合法动作键（规范序，含歧义项）。 */
  legalActionKeys: string[]
  /** 规范化动作表哈希（不含引擎下标；四类参照共用）。 */
  legalActionHash: string

  /** 渐进保留后的根（原始下标，按 actionKey 规范序）。 */
  rootRetainedOriginalIndices: number[]
  rootRetainedActionKeys: string[]
  rootRetainedCrossDeterminizationKeys: string[]
  /** 真正求值过的根（原始下标，按 actionKey 规范序）。 */
  evaluatedOriginalIndices: number[]
  evaluatedActionKeys: string[]
  /** 逐原始下标：已求值 = 平均 Q；未求值 = null（**不给默认分**）。 */
  scores: (number | null)[]
  /** |evaluated ∩ retained| / |retained|。 */
  scoreCoverage: number

  /** 原始访问求和（= `visitDistribution`，冻结字段名）。 */
  rawVisitSum: number[]
  /** 原始访问和 / 实际确定化数（未截断时 = 每确定化均值）。 */
  visitMeanPerDeterminization: number[]
  /** 原始访问和 / 实际总访问量（无访问时全 0）。 */
  visitProbabilityNormalizedByActualTotal: number[]

  requestedBudget: IsmctsRequestedBudget
  actualBudget: IsmctsActualBudget

  truncated: boolean
  truncatedReason: IsmctsTruncatedReason | null
  transitionErrors: IsmctsTransitionError[]
  crossDeterminizationDiagnostics: IsmctsIdentityDiagnostic[]

  /**
   * 早退标记（`null` = 真的跑完了搜索循环）。
   *
   * - `no-eligible-action`：没有可用身份的动作（0 合法动作 / 全部身份歧义）；
   * - `single-legal-action`：合法动作表恰好 1 个——搜索没有可选性，按历史行为直接
   *   返回该动作（`determinizationsRun = 0`）。这一条是**兼容性**：既有调用方
   *   （`plan-player-io` 的门控搜索 / `plan:eval`）在单动作决策点上一直是零开销路径。
   *   为了让"未求值"与"真实 0 分"继续可区分，此处不给任何分数：`scores = [null]`、
   *   `meanQ = [NaN]`、`evaluatedOriginalIndices = []`，且 `validForPrimary = false`。
   */
  earlyReturn: IsmctsEarlyReturn | null

  /** 该结果能否进入主指标（固定工作量 + 全覆盖 + 无错误）。 */
  validForPrimary: boolean
  primaryInvalidReasons: string[]
}

/** 早退原因闭集。 */
export type IsmctsEarlyReturn = "no-eligible-action" | "single-legal-action"

/** 内部累加器：按保留根逐项累计（键 = `actionKey`，永不按签名合并）。 */
interface RootAccumulator {
  actionKey: string
  crossDeterminizationKey: string
  instanceSignature: string
  groupKey: ActionGroupKey
  prior: number
  totalVisits: number
  qSum: number
  qCount: number
  originalIndex: number
}

/**
 * Run ISMCTS from the observed state for player `who`.
 *
 * `opponentDecide` chooses the opponent's actions inside each rollout. Pass a
 * same-evaluator greedy chooser (Step 5) for probability-weighted minimax; the
 * default declares end (conservative, fast) when omitted.
 */
export async function ismctsSearch(
  observed: GameState,
  who: 0 | 1,
  leafValue: LeafEvaluator,
  opts: {
    config?: Partial<IsmctsConfig>
    prior?: ActionPriorFn
    opponentDecide?: DecideActionFn
    /** Greedy chooser for the perspective player's *tail* actions in a rollout. */
    selfTailDecide?: DecideActionFn
    /**
     * 覆盖根动作表（供测试与"预计算表复用"）：传入时不再调用 `legalActions`。
     * 顺序不影响结果——内部一律按 `actionKey` 规范化后再搜索。
     */
    rootActions?: readonly ActionInfoWithModification[]
    /**
     * 动作身份端口（t3 依赖注入）。研究路径与测试显式注入 ⇒ 不发生动态 import；
     * 不传时按 {@link resolveIsmctsIdentityPort} 惰性取同一实现。
     */
    identity?: IsmctsActionIdentityPort
  } = {},
): Promise<IsmctsResult> {
  const cfg: IsmctsConfig = { ...DEFAULT_ISMCTS_CONFIG, ...opts.config }
  const t0 = Date.now()
  const searchSeed = cfg.seed ?? null
  const port = await resolveIsmctsIdentityPort(opts.identity)

  const rootActions = opts.rootActions
    ? [...opts.rootActions]
    : await legalActions(observed)
  const table = port.buildCanonicalActionTable(rootActions, { state: observed, who })
  const crossDeterminizationDiagnostics: IsmctsIdentityDiagnostic[] = [
    ...table.diagnostics.filter((d) => d.code === "cross-determinization-unmapped"),
  ]
  const transitionErrors: IsmctsTransitionError[] = []
  let truncated = false
  let truncatedReason: IsmctsTruncatedReason | null = null
  const budgetExceeded = (): boolean =>
    cfg.timeBudgetMs !== undefined && Date.now() - t0 > cfg.timeBudgetMs

  const finish = (fields: {
    bestActionIndex: number
    retained: RootAccumulator[]
    detRun: number
    engineTransitions: number
    simulationsCompleted: number
    earlyReturn: IsmctsEarlyReturn | null
    /** 早退时是否按"单动作"写访问分布（[1]）；仅 `single-legal-action` 为 true。 */
    singleActionVisit?: boolean
  }): IsmctsResult => {
    const { bestActionIndex, retained, detRun, engineTransitions, simulationsCompleted } = fields
    const earlyReturn = fields.earlyReturn
    const retainedIndices = retained.map((a) => a.originalIndex)
    const rawVisitSum = new Array(rootActions.length).fill(0)
    const scores: (number | null)[] = new Array(rootActions.length).fill(null)
    const meanQ = new Array(rootActions.length).fill(Number.NaN)
    const evaluatedOriginalIndices: number[] = []
    const evaluatedActionKeys: string[] = []
    for (const acc of retained) {
      rawVisitSum[acc.originalIndex] = acc.totalVisits
      if (acc.qCount > 0) {
        const mean = acc.qSum / acc.qCount
        scores[acc.originalIndex] = mean
        meanQ[acc.originalIndex] = mean
        evaluatedOriginalIndices.push(acc.originalIndex)
        evaluatedActionKeys.push(acc.actionKey)
      }
    }
    // 单动作早退：历史行为里该决策点的访问分布是 [1]（唯一可选动作）。
    // 它不是"求值读数"，因此不计入 scores/meanQ，且 validForPrimary=false。
    if (fields.singleActionVisit === true && rawVisitSum.length === 1) rawVisitSum[0] = 1
    const totalVisits = rawVisitSum.reduce((s, v) => s + v, 0)
    const visitMeanPerDeterminization = rawVisitSum.map((v) => (detRun > 0 ? v / detRun : 0))
    const visitProbabilityNormalizedByActualTotal = rawVisitSum.map((v) =>
      totalVisits > 0 ? v / totalVisits : 0,
    )
    const scoreCoverage = retained.length === 0 ? 0 : evaluatedOriginalIndices.length / retained.length

    const validity = evaluateIsmctsValidity({
      truncated,
      transitionErrorCount: transitionErrors.length,
      crossDeterminizationDiagnosticCount: crossDeterminizationDiagnostics.length,
      determinizationsRun: detRun,
      requestedDeterminizations: cfg.determinizations,
      evaluatedCount: evaluatedOriginalIndices.length,
      retainedCount: retained.length,
      ambiguousActionKeyCount: table.ambiguousActionKeys.length,
      failedIdentityCount: table.failedOriginalIndices.length,
      earlyReturn,
    })

    return {
      bestActionIndex,
      bestAction: bestActionIndex >= 0 ? rootActions[bestActionIndex] ?? null : null,
      visitDistribution: rawVisitSum,
      rootActions,
      meanQ,
      determinizationsRun: detRun,
      engineTransitions,
      elapsedMs: Date.now() - t0,
      implementationName: ISMCTS_IMPLEMENTATION_NAME,
      canonicalActionTable: table,
      legalActionKeys: table.actionKeys,
      legalActionHash: table.legalActionHash,
      rootRetainedOriginalIndices: retainedIndices,
      rootRetainedActionKeys: retained.map((a) => a.actionKey),
      rootRetainedCrossDeterminizationKeys: retained.map((a) => a.crossDeterminizationKey),
      evaluatedOriginalIndices,
      evaluatedActionKeys,
      scores,
      scoreCoverage,
      rawVisitSum,
      visitMeanPerDeterminization,
      visitProbabilityNormalizedByActualTotal,
      requestedBudget: {
        simulations: cfg.simulations,
        determinizations: cfg.determinizations,
        roundActionBudget: cfg.roundActionBudget,
        pwAlpha: cfg.pwAlpha,
        rootWidth: retained.length,
        searchSeed,
      },
      actualBudget: {
        simulationsCompleted,
        determinizationsRun: detRun,
        engineTransitions,
        elapsedMs: Date.now() - t0,
        rootWidth: retained.length,
        searchSeed,
      },
      truncated,
      truncatedReason,
      transitionErrors,
      crossDeterminizationDiagnostics,
      earlyReturn,
      validForPrimary: validity.validForPrimary,
      primaryInvalidReasons: validity.invalidReasons,
    }
  }

  const eligibleEntries = table.entries.filter((e) => !e.ambiguous)
  if (rootActions.length === 0 || eligibleEntries.length === 0) {
    return finish({
      bestActionIndex: -1,
      retained: [],
      detRun: 0,
      engineTransitions: 0,
      simulationsCompleted: 0,
      earlyReturn: "no-eligible-action",
    })
  }
  // 单动作兼容早退：没有可选性 ⇒ 不跑确定化（历史零开销路径）。读数仍是诚实的
  // （scores=null / meanQ=NaN / 不给默认分），只是不做搜索。
  if (eligibleEntries.length === 1) {
    const only = eligibleEntries[0]!
    const retained: RootAccumulator[] = [
      {
        actionKey: only.actionKey,
        crossDeterminizationKey: only.crossDeterminizationKey,
        instanceSignature: port.actionInstanceSignature(rootActions[only.originalIndex]!),
        groupKey: groupActions(rootActions)[only.originalIndex]!,
        prior: 1,
        totalVisits: 0,
        qSum: 0,
        qCount: 0,
        originalIndex: only.originalIndex,
      },
    ]
    return finish({
      bestActionIndex: only.originalIndex,
      retained,
      detRun: 0,
      engineTransitions: 0,
      simulationsCompleted: 0,
      earlyReturn: "single-legal-action",
      singleActionVisit: true,
    })
  }

  const priorRaw = opts.prior
    ? opts.prior(observed, who, rootActions)
    : new Array(rootActions.length).fill(1)
  const prior = normalise(priorRaw)

  // Progressive widening (V30 §6.3 Step 3): group by preview family, keep a
  // widened representative subset. 同分裁决按 actionKey（不依赖引擎顺序）。
  const groups = groupActions(rootActions)
  const keyByOriginalIndex: string[] = new Array(rootActions.length).fill("")
  for (const entry of eligibleEntries) keyByOriginalIndex[entry.originalIndex] = entry.actionKey
  const eligibleIdx = eligibleEntries.map((e) => e.originalIndex)
  const keptLocal = progressiveWidth(
    eligibleIdx.map((i) => groups[i]),
    eligibleIdx.map((i) => prior[i]),
    cfg.pwAlpha,
    cfg.simulations,
    eligibleIdx.map((i) => keyByOriginalIndex[i]),
    port.compareKeys,
  )
  // 保留集合本身按 actionKey 规范序（acc 顺序与引擎顺序无关）。
  const keptIndices = keptLocal
    .map((local) => eligibleIdx[local])
    .sort((a, b) => port.compareKeys(keyByOriginalIndex[a]!, keyByOriginalIndex[b]!))

  const acc: RootAccumulator[] = keptIndices.map((idx) => {
    const entry = eligibleEntries.find((e) => e.originalIndex === idx)
    if (!entry) throw new Error(`internal: retained index ${String(idx)} has no canonical entry`)
    return {
      actionKey: entry.actionKey,
      crossDeterminizationKey: entry.crossDeterminizationKey,
      instanceSignature: port.actionInstanceSignature(rootActions[idx]!),
      groupKey: groups[idx],
      prior: prior[idx] ?? 0,
      totalVisits: 0,
      qSum: 0,
      qCount: 0,
      originalIndex: idx,
    }
  })

  // 未传 seed ⇒ Date.now() 播种：明确是**非复现模式**，不属于 seeded contract。
  const rng: Rng = makeLcg(cfg.seed ?? ((Date.now() & 0x7fffffff) || 1))
  let engineTransitions = 0
  let detRun = 0
  let simulationsCompleted = 0

  // 续推政策的唯一实现 = `mcts/engine-step.ts` 的 `declareEndDecide`（t17 导出）。
  const opponentDecide: DecideActionFn = opts.opponentDecide ?? declareEndDecide
  const selfTailDecide: DecideActionFn = opts.selfTailDecide ?? declareEndDecide

  for (let k = 0; k < cfg.determinizations; k++) {
    if (budgetExceeded()) {
      truncated = true
      truncatedReason = "time-budget-exceeded"
      break
    }
    const det = randomizeUnknowns(observed, who, { rng })
    const detActions = await legalActions(det)
    const detPublicKeys: string[] = []
    const detInstanceSignatures: string[] = []
    for (let i = 0; i < detActions.length; i++) {
      const crossResult = port.crossDeterminizationKeyOf(detActions[i]!, det)
      if (!crossResult.ok) {
        // 确定化侧身份解析失败：该候选在本世界不可用（绝不拿它冒充任何保留根）。
        detPublicKeys.push(`__unresolved__|${String(k)}|${String(i)}`)
        for (const diagnostic of crossResult.diagnostics) {
          crossDeterminizationDiagnostics.push({
            ...diagnostic,
            detail: { ...diagnostic.detail, determinizationIndex: k },
          })
        }
      } else {
        detPublicKeys.push(crossResult.crossDeterminizationKey)
      }
      detInstanceSignatures.push(port.actionInstanceSignature(detActions[i]!))
    }

    const mapping = port.mapRetainedRoots({
      rootActionKeys: acc.map((a) => a.actionKey),
      rootPublicKeys: acc.map((a) => a.crossDeterminizationKey),
      rootInstanceSignatures: acc.map((a) => a.instanceSignature),
      detPublicKeys,
      detInstanceSignatures,
      determinizationIndex: k,
    })
    for (const diagnostic of mapping.diagnostics) crossDeterminizationDiagnostics.push(diagnostic)

    const leafQ: number[] = new Array(acc.length).fill(Number.NaN)
    let evaluatedThisWorld = 0
    let stopped = false
    for (let a = 0; a < acc.length; a++) {
      if (budgetExceeded()) {
        truncated = true
        truncatedReason = "time-budget-exceeded"
        stopped = true
        break
      }
      const localIdx = mapping.localIndices[a]
      if (localIdx === null) continue
      let child: Awaited<ReturnType<typeof rolloutOneRound>>
      try {
        child = await rolloutOneRound(
          det,
          who,
          localIdx,
          opponentDecide,
          selfTailDecide,
          cfg.roundActionBudget,
        )
      } catch (e) {
        transitionErrors.push({
          determinizationIndex: k,
          originalIndex: acc[a].originalIndex,
          actionKey: acc[a].actionKey,
          crossDeterminizationKey: acc[a].crossDeterminizationKey,
          phase: "transition",
          message: e instanceof Error ? e.message : String(e),
        })
        continue
      }
      engineTransitions++
      try {
        leafQ[a] = child.terminal
          ? child.winner === who
            ? 1
            : child.winner == null
              ? 0.5
              : 0
          : leafValue(child.state, who)
        evaluatedThisWorld++
      } catch (e) {
        transitionErrors.push({
          determinizationIndex: k,
          originalIndex: acc[a].originalIndex,
          actionKey: acc[a].actionKey,
          crossDeterminizationKey: acc[a].crossDeterminizationKey,
          phase: "leaf",
          message: e instanceof Error ? e.message : String(e),
        })
      }
    }
    if (evaluatedThisWorld === 0) {
      crossDeterminizationDiagnostics.push({
        code: "cross-determinization-unmapped",
        severity: "error",
        module: "action-identity",
        message: `no retained root could be evaluated in determinization ${String(k)}`,
        detail: { reason: "no-evaluated-action-in-determinization", determinizationIndex: k },
      })
      if (stopped) break
      continue
    }

    // Cheap PUCT bandit over fixed leaf Q (visit allocation = π for this world).
    // 只有已求值动作参与分配；同分裁决按 actionKey。
    const visits = puctVisits(
      leafQ,
      acc.map((x) => x.prior),
      cfg.simulations,
      cfg.explorationConstant,
      acc.map((x) => x.actionKey),
      port.compareKeys,
    )
    for (let a = 0; a < acc.length; a++) {
      acc[a].totalVisits += visits[a]
      if (Number.isFinite(leafQ[a])) {
        acc[a].qSum += leafQ[a]
        acc[a].qCount++
      }
    }
    // anytime（仅有显式 timeBudgetMs 的调用）保留 best-so-far：半程世界只对已求值
    // 动作计入 Q/访问量，且结果必带 `truncated` + `scoreCoverage < 1`，不会进入主指标。
    detRun++
    simulationsCompleted += cfg.simulations
    if (stopped) break
  }

  const bestIdx = selectBestRoot(
    acc.map((a) => ({
      actionKey: a.actionKey,
      totalVisits: a.totalVisits,
      meanQ: a.qCount > 0 ? a.qSum / a.qCount : Number.NaN,
    })),
    port.compareKeys,
  )
  const bestActionIndex = bestIdx >= 0 ? acc[bestIdx].originalIndex : -1
  return finish({
    bestActionIndex,
    retained: acc,
    detRun,
    engineTransitions,
    simulationsCompleted,
    earlyReturn: null,
  })
}

/**
 * 主指标可用性判定（纯函数，冻结规则；参照适配层与统计层共用同一实现）。
 *
 * 只有同时满足：无截断、无转移错误、无跨确定化诊断、固定工作量全部完成、
 * 保留根全部求值、动作表无歧义键、无身份缺失，才允许进入主指标。
 */
export function evaluateIsmctsValidity(input: {
  truncated: boolean
  transitionErrorCount: number
  crossDeterminizationDiagnosticCount: number
  determinizationsRun: number
  requestedDeterminizations: number
  evaluatedCount: number
  retainedCount: number
  ambiguousActionKeyCount: number
  failedIdentityCount: number
  /** 早退原因（`null`/缺省 = 跑完了搜索循环）。 */
  earlyReturn?: IsmctsEarlyReturn | null
}): { validForPrimary: boolean; invalidReasons: string[] } {
  const reasons: string[] = []
  // 早退的读数不是"跑过搜索"的读数：单动作早退不带任何分数，必须退出主指标。
  if (input.earlyReturn === "single-legal-action") reasons.push("single-legal-action")
  if (input.earlyReturn === "no-eligible-action") reasons.push("no-eligible-action")
  if (input.truncated) reasons.push("time-budget-exceeded")
  if (input.transitionErrorCount > 0) reasons.push("transition-failed")
  if (input.crossDeterminizationDiagnosticCount > 0) reasons.push("cross-determinization-unmapped")
  if (input.determinizationsRun !== input.requestedDeterminizations) reasons.push("partial-evaluation")
  if (input.evaluatedCount === 0) reasons.push("no-evaluated-action")
  if (input.retainedCount === 0 || input.evaluatedCount < input.retainedCount) {
    reasons.push("partial-evaluation")
  }
  if (input.ambiguousActionKeyCount > 0) reasons.push("ambiguous-action-identity")
  if (input.failedIdentityCount > 0) reasons.push("missing-action-identity")
  const invalidReasons = Array.from(new Set(reasons))
  return { validForPrimary: invalidReasons.length === 0, invalidReasons }
}

/**
 * 最终根选择（纯函数，供测试）：最大访问量 → 最大平均 Q → 最小 `actionKey`。
 *
 * 有已求值动作时只在已求值动作中选；全部未求值时返回 -1（调用方不得把默认分
 * 当成有效选择）。
 */
export function selectBestRoot(
  candidates: readonly { actionKey: string; totalVisits: number; meanQ: number }[],
  compareKeys: (a: string, b: string) => number = defaultCompareKeys,
): number {
  let best = -1
  for (let i = 0; i < candidates.length; i++) {
    if (!Number.isFinite(candidates[i].meanQ)) continue
    if (best < 0) {
      best = i
      continue
    }
    const current = candidates[i]
    const incumbent = candidates[best]
    if (current.totalVisits > incumbent.totalVisits) {
      best = i
      continue
    }
    if (current.totalVisits < incumbent.totalVisits) continue
    if (current.meanQ > incumbent.meanQ) {
      best = i
      continue
    }
    if (current.meanQ < incumbent.meanQ) continue
    if (compareKeys(current.actionKey, incumbent.actionKey) < 0) best = i
  }
  return best
}

/** Apply player `who`'s root action then run ~1 round, returning the leaf state. */
/**
 * 根动作下标的唯一校验点（导出以便回归测试）。
 *
 * 合法 ⇒ 原值返回；**不合法 ⇒ -1**，由 `runEngineActions` 抛
 * `InvalidDecisionIndexError`。绝不改选 `actions[0]`：那会把"映射算错"记成
 * "选了首项"的假成功，并拿首项的叶值冒充本动作的 Q。
 */
export function resolveRootDecisionIndex(myActionLocalIndex: number, legalActionCount: number): number {
  return isValidDecisionIndex(myActionLocalIndex, legalActionCount) ? myActionLocalIndex : -1
}

async function rolloutOneRound(
  det: GameState,
  who: 0 | 1,
  myActionLocalIndex: number,
  opponentDecide: DecideActionFn,
  selfTailDecide: DecideActionFn,
  roundActionBudget: number,
): Promise<{ state: GameState; terminal: boolean; winner: 0 | 1 | null }> {
  let appliedRoot = false
  const decide: DecideActionFn = (s, w, actions) => {
    if (w === who && !appliedRoot) {
      appliedRoot = true
      // 映射给出的下标必须落在本世界的合法集合内；不合法 ⇒ -1 ⇒ 引擎抛
      // `InvalidDecisionIndexError`（由本函数的调用方记为转移失败）。
      return resolveRootDecisionIndex(myActionLocalIndex, actions.length)
    }
    return w === who
      ? selfTailDecide(s, w, actions)
      : opponentDecide(s, w, actions)
  }
  const res = await runEngineActions(det, decide, {
    maxActions: 1 + Math.max(0, roundActionBudget),
  })
  return { state: res.state, terminal: res.terminated, winner: res.winner }
}

/**
 * Standard PUCT visit allocation over root children with fixed Q values.
 *
 * 只让 `q` 有限的候选参与分配（未求值 = 不参与，不是 0 分）；同分裁决按
 * `actionKeys` 的 UTF-8 升序（而不是数组下标）。
 */
function puctVisits(
  q: number[],
  prior: number[],
  simulations: number,
  c: number,
  actionKeys: readonly string[],
  compareKeys: (a: string, b: string) => number,
): number[] {
  const n = q.length
  const visits = new Array(n).fill(0)
  const value = new Array(n).fill(0)
  let totalVisits = 0
  for (let it = 0; it < simulations; it++) {
    const sqrtTotal = Math.sqrt(totalVisits + 1)
    let best = -1
    let bestScore = -Infinity
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(q[i])) continue
      const meanV = visits[i] > 0 ? value[i] / visits[i] : q[i]
      const u = c * prior[i] * sqrtTotal / (1 + visits[i])
      const score = meanV + u
      if (score > bestScore) {
        bestScore = score
        best = i
        continue
      }
      if (score === bestScore) {
        const currentKey = actionKeys[i] ?? ""
        const incumbentKey = best >= 0 ? actionKeys[best] ?? "" : ""
        if (best < 0 || compareKeys(currentKey, incumbentKey) < 0) best = i
      }
    }
    if (best < 0) break
    visits[best]++
    value[best] += q[best]
    totalVisits++
  }
  return visits
}

function normalise(xs: number[]): number[] {
  let s = 0
  for (const x of xs) s += Math.max(0, x)
  if (s <= 0) return xs.map(() => 1 / Math.max(1, xs.length))
  return xs.map((x) => Math.max(0, x) / s)
}

/**
 * @deprecated 旧版"稳定签名"：**只到定义 id**（不含目标），不能用于动作身份或跨
 * 确定化映射。保留仅为兼容旧导出；研究路径必须用 `action-identity` 的
 * `actionKey` / `crossDeterminizationKey`。
 */
export function actionSignature(a: ActionInfoWithModification): string {
  switch (a.type) {
    case "useSkill":
      return `skill:${a.skill.definition.id}`
    case "playCard":
      return `card:${a.skill.caller.definition.id}`
    case "switchActive":
      return `switch:${a.to.definition.id}`
    case "elementalTuning":
      return `tune:${a.card.definition.id}`
    case "declareEnd":
      return "end"
    default:
      return "unknown"
  }
}
