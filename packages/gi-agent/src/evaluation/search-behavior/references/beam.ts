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
 * search-behavior/references/beam — Track A 的**受控** Beam（公共估值）。
 *
 * 与 `runtime/search/bounded-searcher.ts`（Track B 原生实现，逐步累计
 * `StateEvaluator.score(delta)`）严格分开：本实现的节点分数 = 公共节点求值器给出的
 * **叶值**，不累计任何 delta；族名 `beam`，实现名 `controlled-beam-public-value`。
 *
 * 所有会影响输出的开关**必须显式配置**（`requirements.json.publicComponents
 * .beamConfigMustExplicitlyRecord`）：width、depth、expansionTopK、fast 扩展、
 * cross-round、bonus、feasibility、根剪枝。缺省值是"与 Greedy 等价"的那一组：
 * depth=1、expansionTopK=0（全部）、无根剪枝、无 fast 扩展、无 cross-round、无 bonus、
 * 无 feasibility 门槛。`beam.test.ts` 钉住了这条等价性。
 *
 * 层语义：
 * - 一层 = 被测侧（`who`）的**一个决策点**；
 * - 层的推进 = 施加一个真实引擎动作（`engineExactStep`），可选地施加 fast 后续动作，
 *   可选地按 cross-round 把对手回应推进到下一次 `who` 决策点（`runEngineActions`
 *   的 `stopBeforeWho`）；
 * - 层内排序与截断按（节点分数降序，`actionKey` 升序）；并列裁决从不依赖引擎下标序。
 *
 * 根级读数：每个**根动作**（层 1 的首个动作）的最终分数 = 它所有存活路径里的最高分；
 * 被 `width` 截掉的根不进 `scores`（覆盖率随之下降，主指标自动不可用）。
 */

import type { GameState } from "@gi-tcg/core"
import { engineExactStep, runEngineActions } from "../../../mcts/engine-step.js"
import type { CanonicalActionEntry } from "../action-identity/index.js"
import {
  evaluatePublicLeaf,
  resolvePublicNodeConfig,
  scoreRootCandidates,
  type PublicNodeEvaluatorConfig,
  type PublicTransitionError,
} from "../values.js"
import {
  BEAM_REFERENCE_FAMILY,
  CONTROLLED_BEAM_IMPLEMENTATION,
  eligibleActionKeysOf,
  eligibleEntriesOf,
  evaluateTrackAValidity,
  legalActionContextOf,
  referenceConfigHashOf,
  summariseScores,
  type LegalActionContext,
  type ReferenceOutputBase,
} from "./shared.js"

export const CONTROLLED_BEAM_REFERENCE_VERSION = "search-behavior-beam-reference/1.0.0" as const

/** 根剪枝（显式开启才生效；主比较要求完整根集合）。 */
export interface BeamRootPruningConfig {
  /** 保留公共即时值最高的前 K 个根（K >= 1）。 */
  topK: number
}

/** fast 动作扩展（**不**读取 `BoundedSearcher` 的 `maxFastActionDepth` 语义）。 */
export interface BeamFastExpansionConfig {
  /** 我们行动后最多再施加多少个快速动作。 */
  maxActions: number
  /** 每步从快速候选里按公共值取前 K。 */
  topK: number
}

/** cross-round：把对手回应推进到下一次 `who` 的决策点。 */
export interface BeamCrossRoundConfig {
  enabled: boolean
  /** 推进时最多施加多少个主动动作（超出即停，属显式预算）。 */
  maxActions: number
}

/**
 * 额外 bonus（缺省全 0 = 关闭）。
 *
 * 与 `BoundedSearcher` 的硬编码 bonus（先手夺取 2.0 / 跨轮快速 1.5）**不共享口径**：
 * 那些是 Track B 的启发式；这里只在显式开启时按配置值加，并在产物里记录次数。
 */
export interface BeamBonusConfig {
  /** `declareEnd` 且存在 fastSwitch 能力时的加分。 */
  initiativeSteal?: number
  /** 快速动作出现在 `minDepth` 之后的加分。 */
  crossRoundFast?: number
  /** 上面那条 bonus 的最小总层深（缺省 3）。 */
  minDepth?: number
}

/**
 * feasibility 门槛（缺省关闭）。
 *
 * 本函数**不**内置引擎可行性复算（那是 Track B 的 `diceFeasibility` delta 口径）：
 * 开启时必须显式给出公开打分函数，低于 `floor` 的子节点被丢弃并计入诊断。
 */
export interface BeamFeasibilityConfig {
  floor: number
  scoreOf: (entry: CanonicalActionEntry) => number
}

export interface BeamReferenceConfig extends PublicNodeEvaluatorConfig {
  /** 冻结搜索种子（Beam 本身确定；保留字段是为了四族同形与可审计）。 */
  searchSeed: number
  /** 公共估值实现标识（缺省 `hpLeaf`），写入 configHash。 */
  valueImplementation?: string
  /** 每层保留的节点数。 */
  width: number
  /** 展开被测侧决策层数；1 = 与 Greedy 等价。 */
  depth: number
  /** 每个节点最多展开的候选数；0 = 全部。 */
  expansionTopK: number
  rootPruning?: BeamRootPruningConfig
  fastExpansion?: BeamFastExpansionConfig
  crossRound?: BeamCrossRoundConfig
  bonus?: BeamBonusConfig
  feasibility?: BeamFeasibilityConfig
}

export interface BeamReferenceInput {
  stateId: string
  state: GameState
  who: 0 | 1
  config: BeamReferenceConfig
  /** 复用外部已构建的动作表时传入（保证四族共享同一份 legalActionHash）。 */
  context?: LegalActionContext
}

/** Beam 的一层展开诊断（可审计"内部跳过 / 剪掉了什么"）。 */
export interface BeamExpansionDiagnostic {
  level: number
  /** 本层进入展开的节点数。 */
  nodesExpanded: number
  /** 本层产生的候选子节点数（截断前）。 */
  candidates: number
  /** 因 `expansionTopK` 被丢弃的候选数。 */
  droppedByExpansionTopK: number
  /** 因 feasibility 门槛被丢弃的候选数。 */
  droppedByFeasibility: number
  /** 因 `width` 在本层排序后被丢弃的节点数。 */
  droppedByWidth: number
  /** 本层实际施加的引擎主动动作数。 */
  engineTransitions: number
}

export interface BeamReferenceOutput extends ReferenceOutputBase {
  referenceFamily: "beam"
  /** `scores` 的语义：公共叶值（不是概率）。 */
  scoreKind: "value"
  /** 逐层展开诊断。 */
  expansionDiagnostics: BeamExpansionDiagnostic[]
  /** 根剪枝前的完整保留根（= 规范化动作表的非歧义键）。 */
  rootKeysBeforePruning: string[]
  /** 实际被展开的根动作键（根剪枝之后）。 */
  rootKeysAfterPruning: string[]
}

interface BeamNode {
  state: GameState
  /** 本路径的首个动作键（根读数归属）。 */
  rootActionKey: string
  /** 本路径的动作键序列（诊断用）。 */
  path: string[]
  score: number
  engineTransitions: number
  /** 本路径累计的 bonus（已含在 score 里，单独记便于审计）。 */
  bonus: number
  fastActionsApplied: number
}

function compareScoreThenKey(
  a: { score: number; rootActionKey: string },
  b: { score: number; rootActionKey: string },
): number {
  if (a.score !== b.score) return b.score - a.score
  return a.rootActionKey < b.rootActionKey ? -1 : a.rootActionKey > b.rootActionKey ? 1 : 0
}

/** 跑一次受控 Beam 参照。 */
export async function runBeamReference(
  input: BeamReferenceInput,
): Promise<BeamReferenceOutput> {
  const { stateId, state, who, config } = input
  if (!Number.isInteger(config.searchSeed)) {
    throw new Error(`Beam reference requires an integer searchSeed, received ${String(config.searchSeed)}`)
  }
  if (!Number.isInteger(config.width) || config.width < 1) {
    throw new Error(`Beam reference config.width must be an integer >= 1, received ${String(config.width)}`)
  }
  if (!Number.isInteger(config.depth) || config.depth < 1) {
    throw new Error(`Beam reference config.depth must be an integer >= 1, received ${String(config.depth)}`)
  }
  if (!Number.isInteger(config.expansionTopK) || config.expansionTopK < 0) {
    throw new Error(
      `Beam reference config.expansionTopK must be an integer >= 0, received ${String(config.expansionTopK)}`,
    )
  }
  if (config.rootPruning && (!Number.isInteger(config.rootPruning.topK) || config.rootPruning.topK < 1)) {
    throw new Error(
      `Beam reference config.rootPruning.topK must be an integer >= 1, received ${String(config.rootPruning.topK)}`,
    )
  }

  const started = Date.now()
  const resolved = resolvePublicNodeConfig(
    {
      value: config.value,
      continuationActions: config.continuationActions,
      opponentDecide: config.opponentDecide,
      selfTailDecide: config.selfTailDecide,
    },
    config.valueImplementation,
  )
  const context = input.context ?? (await legalActionContextOf(state, who))
  const rootKeysBeforePruning = eligibleActionKeysOf(context.table)
  const rootEntries = eligibleEntriesOf(context.table)

  const transitionErrors: PublicTransitionError[] = []
  const expansionDiagnostics: BeamExpansionDiagnostic[] = []
  let totalEngineTransitions = 0
  let totalEvaluations = 0
  let totalBonus = 0

  // ── 层 1：depth=1 时**结构上**复用 Greedy 的同一段求值代码 ──
  // 这样"depth=1 + 完整根集合 + 无内部剪枝 + 无 bonus ⇒ 与 Greedy 同选择"不是靠两处
  // 相似实现碰巧一致，而是同一次调用。
  const rootScores = await scoreRootCandidates(state, who, rootEntries, resolved, context.actions.length)
  totalEvaluations += rootScores.scores.length
  totalEngineTransitions += rootScores.engineTransitions
  transitionErrors.push(...rootScores.errors)

  /** 根键 → 该根的即时（叶）分数。 */
  const rootValueByKey = new Map<string, number>()
  for (const score of rootScores.scores) {
    if (score.value === null) continue
    rootValueByKey.set(score.actionKey, score.value)
  }

  const retainedEntryByKey = new Map(rootEntries.map((entry) => [entry.actionKey, entry]))

  // ── 根剪枝（显式开启才生效） ──
  const rankRoots = (keys: readonly string[]): string[] =>
    keys
      .map((actionKey) => ({ actionKey, score: rootValueByKey.get(actionKey) ?? Number.NEGATIVE_INFINITY }))
      .sort((a, b) =>
        a.score !== b.score
          ? b.score - a.score
          : a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0,
      )
      .map((e) => e.actionKey)
      .sort()
  let retainedRootKeys = [...rootKeysBeforePruning]
  let rootDroppedByFeasibility = 0
  let rootDroppedByWidth = 0
  if (config.feasibility) {
    const floor = config.feasibility.floor
    const scoreOf = config.feasibility.scoreOf
    const before = retainedRootKeys.length
    retainedRootKeys = retainedRootKeys.filter((key) => {
      const entry = retainedEntryByKey.get(key)
      return entry !== undefined && scoreOf(entry) >= floor
    })
    rootDroppedByFeasibility = before - retainedRootKeys.length
  }
  if (config.rootPruning) {
    retainedRootKeys = rankRoots(retainedRootKeys).slice(0, config.rootPruning.topK)
  }
  // `width` 在根层同样是硬上限（否则 `width: 3` 只是诊断里的数字，根集合并不变）。
  if (config.width < retainedRootKeys.length) {
    const before = retainedRootKeys.length
    retainedRootKeys = rankRoots(retainedRootKeys).slice(0, config.width)
    rootDroppedByWidth = before - retainedRootKeys.length
  }

  // ── depth=1：根即时值就是最终读数 ──
  if (config.depth === 1) {
    const scores: Record<string, number> = {}
    for (const key of retainedRootKeys) {
      const value = rootValueByKey.get(key)
      if (value === undefined) continue
      scores[key] = value
    }
    expansionDiagnostics.push({
      level: 1,
      nodesExpanded: rootEntries.length,
      candidates: rootEntries.length,
      droppedByExpansionTopK: 0,
      droppedByFeasibility: rootDroppedByFeasibility,
      droppedByWidth: rootDroppedByWidth,
      engineTransitions: rootScores.engineTransitions,
    })
    return finaliseBeamOutput({
      stateId,
      who,
      config,
      resolved,
      context,
      retainedRootKeys,
      rootKeysBeforePruning,
      scores,
      transitionErrors,
      expansionDiagnostics,
      elapsedMs: Date.now() - started,
      evaluations: totalEvaluations,
      engineTransitions: totalEngineTransitions,
      levels: 1,
      bonusCount: totalBonus,
    })
  }

  // ── depth >= 2：逐层展开被测侧决策 ──
  // 根层同样留一条诊断：根剪枝/宽度截断发生在根层，缺少这一条会让"根集合变小"无法归因。
  expansionDiagnostics.push({
    level: 1,
    nodesExpanded: rootEntries.length,
    candidates: rootEntries.length,
    droppedByExpansionTopK: 0,
    droppedByFeasibility: rootDroppedByFeasibility,
    droppedByWidth: rootDroppedByWidth,
    engineTransitions: rootScores.engineTransitions,
  })
  let frontier: BeamNode[] = []
  for (const key of retainedRootKeys) {
    const entry = retainedEntryByKey.get(key)
    if (!entry) continue
    const node = await advanceAfterRootAction({
      state,
      who,
      entry,
      rootActionKey: key,
      path: [key],
      resolved,
      config,
      errors: transitionErrors,
    })
    if (node) frontier.push(node)
  }
  if (frontier.length > 0) {
    frontier = frontier
      .sort(compareScoreThenKey)
      .slice(0, config.width)
  }

  let level = 2
  let previousLevelTransitions = totalEngineTransitions
  while (level <= config.depth && frontier.length > 0) {
    const candidates: BeamNode[] = []
    let levelTransitions = 0
    let droppedByExpansionTopK = 0
    let droppedByFeasibility = 0
    const last = level === config.depth

    for (const node of frontier) {
      if (node.state.phase !== "action") {
        // 已经到终局或非行动相位：该路径不再展开，保留原分数（不丢弃）。
        candidates.push(node)
        continue
      }
      const nodeContext = await legalActionContextOf(node.state, who)
      let entries = eligibleEntriesOf(nodeContext.table)
      if (config.feasibility) {
        const floor = config.feasibility.floor
        const before = entries.length
        entries = entries.filter((entry) => config.feasibility!.scoreOf(entry) >= floor)
        droppedByFeasibility += before - entries.length
      }
      if (config.expansionTopK > 0 && entries.length > config.expansionTopK) {
        const ranked = await rankEntriesByPublicValue(node.state, who, entries, resolved, nodeContext.actions.length)
        droppedByExpansionTopK += Math.max(0, entries.length - config.expansionTopK)
        entries = ranked.slice(0, config.expansionTopK)
      }
      if (entries.length === 0) {
        candidates.push(node)
        continue
      }

      for (const entry of entries) {
        if (last) {
          const leaf = await evaluatePublicLeaf(node.state, who, entry, resolved, nodeContext.actions.length)
          if (leaf.engineTransitions > 0) levelTransitions += leaf.engineTransitions
          if (leaf.error) {
            transitionErrors.push({ ...leaf.error, actionKey: entry.actionKey })
            continue
          }
          if (leaf.value === null) continue
          const bonus = bonusOf({
            config,
            actionType: entry.identity.actionKind,
            totalDepth: level,
            childState: leaf.leafState,
            who,
            isFast: entry.identity.isFast === true,
          })
          totalBonus += bonus > 0 ? 1 : 0
          candidates.push({
            state: leaf.leafState as GameState,
            rootActionKey: node.rootActionKey,
            path: [...node.path, entry.actionKey],
            score: leaf.value + bonus,
            engineTransitions: node.engineTransitions + leaf.engineTransitions,
            bonus: node.bonus + bonus,
            fastActionsApplied: node.fastActionsApplied,
          })
          continue
        }
        const advanced = await advanceOneLevel({
          node,
          entry,
          who,
          resolved,
          config,
          level,
          errors: transitionErrors,
        })
        if (!advanced) continue
        levelTransitions += advanced.engineTransitions - node.engineTransitions
        candidates.push(advanced)
      }
    }

    totalEngineTransitions += Math.max(0, levelTransitions)
    const sorted = candidates.sort(compareScoreThenKey)
    const kept = sorted.slice(0, config.width)
    expansionDiagnostics.push({
      level,
      nodesExpanded: frontier.length,
      candidates: candidates.length,
      droppedByExpansionTopK,
      droppedByFeasibility,
      droppedByWidth: Math.max(0, candidates.length - kept.length),
      engineTransitions: Math.max(0, levelTransitions),
    })
    frontier = kept
    level++
  }
  void previousLevelTransitions

  // ── 根读数：每个根键取其存活路径里的最高分 ──
  const scores: Record<string, number> = {}
  for (const node of frontier) {
    const current = scores[node.rootActionKey]
    if (current === undefined || node.score > current) scores[node.rootActionKey] = node.score
  }
  // depth >= 2 时，未进入 frontier 的根没有有效分数 ⇒ 不进 scores（覆盖率下降）。

  return finaliseBeamOutput({
    stateId,
    who,
    config,
    resolved,
    context,
    retainedRootKeys,
    rootKeysBeforePruning,
    scores,
    transitionErrors,
    expansionDiagnostics,
    elapsedMs: Date.now() - started,
    evaluations: totalEvaluations,
    engineTransitions: totalEngineTransitions,
    levels: config.depth,
    bonusCount: totalBonus,
  })
}

async function rankEntriesByPublicValue(
  state: GameState,
  who: 0 | 1,
  entries: readonly CanonicalActionEntry[],
  resolved: ReturnType<typeof resolvePublicNodeConfig>,
  slateLength: number,
): Promise<CanonicalActionEntry[]> {
  const scored = await scoreRootCandidates(state, who, entries, resolved, slateLength)
  const valueByKey = new Map<string, number>()
  for (const score of scored.scores) {
    if (score.value === null) continue
    valueByKey.set(score.actionKey, score.value)
  }
  return entries
    .slice()
    .sort((a, b) => {
      const va = valueByKey.get(a.actionKey)
      const vb = valueByKey.get(b.actionKey)
      const sa = va ?? -Infinity
      const sb = vb ?? -Infinity
      if (sa !== sb) return sb - sa
      return a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0
    })
}

/** 层 1 之后的第一次推进：施加根动作（+ fast / cross-round），得到 depth=2 的节点。 */
async function advanceAfterRootAction(args: {
  state: GameState
  who: 0 | 1
  entry: CanonicalActionEntry
  rootActionKey: string
  path: string[]
  resolved: ReturnType<typeof resolvePublicNodeConfig>
  config: BeamReferenceConfig
  errors: PublicTransitionError[]
}): Promise<BeamNode | null> {
  const { state, who, entry, rootActionKey, path, resolved, config, errors } = args
  let stepped
  try {
    stepped = await engineExactStep(state, entry.originalIndex)
  } catch (error) {
    errors.push({
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
      stage: "apply",
      message: "engine rejected the root action",
      cause: error instanceof Error ? error.message : String(error),
    })
    return null
  }
  if (stepped.actionsApplied !== 1) {
    errors.push({
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
      stage: "apply",
      message: `engine applied ${String(stepped.actionsApplied)} actions, expected exactly 1`,
    })
    return null
  }
  let engineTransitions = 1
  let current = stepped.state
  let terminated = stepped.terminated
  let winner = stepped.winner
  let fastApplied = 0

  if (!terminated && config.fastExpansion && entry.identity.isFast === true) {
    const fast = await applyFastActions({
      state: current,
      who,
      maxActions: config.fastExpansion.maxActions,
      topK: config.fastExpansion.topK,
      resolved,
      errors,
    })
    engineTransitions += fast.applied
    current = fast.state
    terminated = fast.terminated
    winner = fast.winner
    fastApplied = fast.applied
  }

  let score: number
  if (terminated) {
    score = winner === who ? 1 : 0
  } else if (config.crossRound?.enabled) {
    const advanced = await advanceToNextOwnDecision({
      state: current,
      who,
      maxActions: config.crossRound.maxActions,
      resolved,
      config,
      errors,
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
    })
    engineTransitions += advanced.applied
    current = advanced.state
    terminated = advanced.terminated
    winner = advanced.winner
    score = terminated ? (winner === who ? 1 : 0) : resolved.value(current, who)
  } else {
    score = resolved.value(current, who)
  }

  const bonus = bonusOf({
    config,
    actionType: entry.identity.actionKind,
    totalDepth: 1,
    childState: current,
    who,
    isFast: entry.identity.isFast === true,
  })
  return {
    state: current,
    rootActionKey,
    path,
    score: score + bonus,
    engineTransitions,
    bonus,
    fastActionsApplied: fastApplied,
  }
}

/** 中间层的推进：施加一个动作（+ fast / cross-round），返回新节点。 */
async function advanceOneLevel(args: {
  node: BeamNode
  entry: CanonicalActionEntry
  who: 0 | 1
  resolved: ReturnType<typeof resolvePublicNodeConfig>
  config: BeamReferenceConfig
  level: number
  errors: PublicTransitionError[]
}): Promise<BeamNode | null> {
  const { node, entry, who, resolved, config, level, errors } = args
  let stepped
  try {
    stepped = await engineExactStep(node.state, entry.originalIndex)
  } catch (error) {
    errors.push({
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
      stage: "apply",
      message: "engine rejected the candidate action",
      cause: error instanceof Error ? error.message : String(error),
    })
    return null
  }
  if (stepped.actionsApplied !== 1) {
    errors.push({
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
      stage: "apply",
      message: `engine applied ${String(stepped.actionsApplied)} actions, expected exactly 1`,
    })
    return null
  }
  let engineTransitions = node.engineTransitions + 1
  let current = stepped.state
  let terminated = stepped.terminated
  let winner = stepped.winner
  let fastApplied = node.fastActionsApplied

  if (!terminated && config.fastExpansion && entry.identity.isFast === true) {
    const fast = await applyFastActions({
      state: current,
      who,
      maxActions: config.fastExpansion.maxActions,
      topK: config.fastExpansion.topK,
      resolved,
      errors,
    })
    engineTransitions += fast.applied
    current = fast.state
    terminated = fast.terminated
    winner = fast.winner
    fastApplied = node.fastActionsApplied + fast.applied
  }

  let score: number
  if (terminated) {
    score = winner === who ? 1 : 0
  } else if (config.crossRound?.enabled) {
    const advanced = await advanceToNextOwnDecision({
      state: current,
      who,
      maxActions: config.crossRound.maxActions,
      resolved,
      config,
      errors,
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
    })
    engineTransitions += advanced.applied
    current = advanced.state
    terminated = advanced.terminated
    winner = advanced.winner
    score = terminated ? (winner === who ? 1 : 0) : resolved.value(current, who)
  } else {
    score = resolved.value(current, who)
  }

  const bonus = bonusOf({
    config,
    actionType: entry.identity.actionKind,
    totalDepth: level,
    childState: current,
    who,
    isFast: entry.identity.isFast === true,
  })
  return {
    state: current,
    rootActionKey: node.rootActionKey,
    path: [...node.path, entry.actionKey],
    score: score + bonus,
    engineTransitions,
    bonus: node.bonus + bonus,
    fastActionsApplied: fastApplied,
  }
}

/** 施加快速动作（按公共值取前 `topK`，逐个最多 `maxActions` 个）。 */
async function applyFastActions(args: {
  state: GameState
  who: 0 | 1
  maxActions: number
  topK: number
  resolved: ReturnType<typeof resolvePublicNodeConfig>
  errors: PublicTransitionError[]
}): Promise<{ state: GameState; applied: number; terminated: boolean; winner: 0 | 1 | null }> {
  const { who, maxActions, topK, resolved, errors } = args
  let state = args.state
  let applied = 0
  while (applied < maxActions) {
    if (state.phase !== "action" || state.currentTurn !== who) break
    const context = await legalActionContextOf(state, who)
    const fastEntries = eligibleEntriesOf(context.table).filter(
      (entry) => entry.identity.isFast === true,
    )
    if (fastEntries.length === 0) break
    let ranked = fastEntries
    if (topK > 0 && fastEntries.length > topK) {
      ranked = (await rankEntriesByPublicValue(state, who, fastEntries, resolved, context.actions.length)).slice(0, topK)
    }
    if (ranked.length === 0) break
    const chosen = ranked[0]
    let stepped
    try {
      stepped = await engineExactStep(state, chosen.originalIndex)
    } catch (error) {
      errors.push({
        actionKey: chosen.actionKey,
        originalIndex: chosen.originalIndex,
        stage: "continuation",
        message: "engine rejected a fast-expansion action",
        cause: error instanceof Error ? error.message : String(error),
      })
      break
    }
    if (stepped.actionsApplied !== 1) break
    applied++
    state = stepped.state
    if (stepped.terminated) {
      return { state, applied, terminated: true, winner: stepped.winner }
    }
  }
  return { state, applied, terminated: state.phase === "gameEnd", winner: state.phase === "gameEnd" ? state.winner : null }
}

/** 把对手回应推进到下一次 `who` 的决策点（`stopBeforeWho` 语义）。 */
async function advanceToNextOwnDecision(args: {
  state: GameState
  who: 0 | 1
  maxActions: number
  resolved: ReturnType<typeof resolvePublicNodeConfig>
  config: BeamReferenceConfig
  errors: PublicTransitionError[]
  actionKey: string
  originalIndex: number
}): Promise<{ state: GameState; applied: number; terminated: boolean; winner: 0 | 1 | null }> {
  const { state, who, maxActions, resolved, errors, actionKey, originalIndex } = args
  if (maxActions <= 0) {
    return { state, applied: 0, terminated: state.phase === "gameEnd", winner: state.phase === "gameEnd" ? state.winner : null }
  }
  try {
    const advanced = await runEngineActions(
      state,
      (s, w, actions) => (w === who ? resolved.selfTailDecide(s, w, actions) : resolved.opponentDecide(s, w, actions)),
      { maxActions, stopBeforeWho: who },
    )
    return {
      state: advanced.state,
      applied: advanced.actionsApplied,
      terminated: advanced.terminated,
      winner: advanced.winner,
    }
  } catch (error) {
    errors.push({
      actionKey,
      originalIndex,
      stage: "continuation",
      message: "engine rejected the cross-round continuation",
      cause: error instanceof Error ? error.message : String(error),
    })
    return { state, applied: 0, terminated: false, winner: null }
  }
}

/** 显式配置的 bonus（缺省 0）。 */
function bonusOf(args: {
  config: BeamReferenceConfig
  actionType: CanonicalActionEntry["identity"]["actionKind"]
  totalDepth: number
  childState: GameState | null
  who: 0 | 1
  isFast: boolean
}): number {
  const bonusConfig = args.config.bonus
  if (!bonusConfig) return 0
  let bonus = 0
  const initiative = bonusConfig.initiativeSteal ?? 0
  if (initiative !== 0 && args.actionType === "declareEnd" && hasFastSwitch(args.childState, args.who)) {
    bonus += initiative
  }
  const crossRoundFast = bonusConfig.crossRoundFast ?? 0
  const minDepth = bonusConfig.minDepth ?? 3
  if (crossRoundFast !== 0 && args.isFast && args.totalDepth >= minDepth) {
    bonus += crossRoundFast
  }
  return bonus
}

function hasFastSwitch(state: GameState | null, who: 0 | 1): boolean {
  if (!state) return false
  const player = state.players[who]
  if (!player) return false
  return player.characters.some((character) =>
    character.entities.some((entity) =>
      (entity.definition.tags ?? []).some((tag) => String(tag) === "fastSwitch"),
    ),
  )
}

function finaliseBeamOutput(args: {
  stateId: string
  who: 0 | 1
  config: BeamReferenceConfig
  resolved: ReturnType<typeof resolvePublicNodeConfig>
  context: LegalActionContext
  retainedRootKeys: string[]
  rootKeysBeforePruning: string[]
  scores: Record<string, number>
  transitionErrors: PublicTransitionError[]
  expansionDiagnostics: BeamExpansionDiagnostic[]
  elapsedMs: number
  evaluations: number
  engineTransitions: number
  levels: number
  bonusCount: number
}): BeamReferenceOutput {
  const {
    config, context, retainedRootKeys, rootKeysBeforePruning, scores,
    transitionErrors, expansionDiagnostics, resolved,
  } = args
  const summary = summariseScores({ scoresByKey: scores, eligibleActionKeys: retainedRootKeys })
  const configHash = referenceConfigHashOf({
    implementationName: CONTROLLED_BEAM_IMPLEMENTATION,
    implementationVersion: CONTROLLED_BEAM_REFERENCE_VERSION,
    config: {
      width: config.width,
      depth: config.depth,
      expansionTopK: config.expansionTopK,
      continuationActions: resolved.continuationActions,
      value: resolved.valueImplementation,
      rootPruning: config.rootPruning ?? null,
      fastExpansion: config.fastExpansion ?? null,
      crossRound: config.crossRound ?? null,
      bonus: config.bonus ?? null,
      feasibility: config.feasibility ? { floor: config.feasibility.floor } : null,
    },
    searchSeed: config.searchSeed,
    who: args.who,
    valueImplementation: resolved.valueImplementation,
  })
  const validity = evaluateTrackAValidity({
    truncated: false,
    transitionErrorCount: transitionErrors.length,
    scoreCoverage: summary.scoreCoverage,
    evaluatedCount: summary.evaluatedActionKeys.length,
    eligibleCount: retainedRootKeys.length,
  })

  return {
    stateId: args.stateId,
    referenceFamily: BEAM_REFERENCE_FAMILY,
    implementationName: CONTROLLED_BEAM_IMPLEMENTATION,
    implementationVersion: CONTROLLED_BEAM_REFERENCE_VERSION,
    configHash,
    searchSeed: config.searchSeed,
    requestedBudget: {
      kind: BEAM_REFERENCE_FAMILY,
      continuationActions: resolved.continuationActions,
      width: config.width,
      depth: config.depth,
      expansionTopK: config.expansionTopK,
      rootTopK: config.rootPruning?.topK ?? 0,
      // 四个"必须显式配置"的开关：实际生效值直接进产物（哈希不可读，不能只放哈希里）。
      fastExpansion: config.fastExpansion
        ? { maxActions: config.fastExpansion.maxActions, topK: config.fastExpansion.topK }
        : null,
      crossRound: config.crossRound
        ? { enabled: config.crossRound.enabled, maxActions: config.crossRound.maxActions }
        : null,
      bonus: config.bonus
        ? {
          initiativeSteal: config.bonus.initiativeSteal ?? 0,
          crossRoundFast: config.bonus.crossRoundFast ?? 0,
          minDepth: config.bonus.minDepth ?? 3,
        }
        : null,
      feasibilityFloor: config.feasibility ? config.feasibility.floor : null,
    },
    actualBudget: {
      kind: BEAM_REFERENCE_FAMILY,
      evaluations: args.evaluations,
      engineTransitions: args.engineTransitions,
      levels: args.levels,
      rootRetained: retainedRootKeys.length,
      rootEvaluated: summary.evaluatedActionKeys.length,
    },
    legalActionKeys: context.table.actionKeys,
    legalActionHash: context.table.legalActionHash,
    eligibleActionKeys: retainedRootKeys,
    evaluatedActionKeys: summary.evaluatedActionKeys,
    scores,
    referenceActionKey: summary.referenceActionKey,
    tieActionKeys: summary.tieActionKeys,
    scoreCoverage: summary.scoreCoverage,
    truncated: false,
    truncatedReason: null,
    transitionErrors,
    elapsedMs: args.elapsedMs,
    validForPrimary: validity.validForPrimary,
    invalidReasons: validity.invalidReasons,
    scoreKind: "value",
    expansionDiagnostics,
    rootKeysBeforePruning,
    rootKeysAfterPruning: retainedRootKeys,
  }
}
