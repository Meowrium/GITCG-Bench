// Copyright (C) 2024-2025 Guyutongxue
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import type { GameState } from "@gi-tcg/core";
import type {
  ExposedMutation,
  Reaction,
} from "@gi-tcg/typings";
import type { ActionInfoWithModification } from "../adapters/internal-types.js";

export interface SimResult {
  readonly newState: GameState;
  readonly exposedMutations: readonly ExposedMutation[];
  readonly stopped: boolean;
}

export type ActionType =
  | "useSkill"
  | "playCard"
  | "switchActive"
  | "elementalTuning"
  | "declareEnd";

export interface ActionDescription {
  readonly type: ActionType;
  readonly definitionId: number;
  readonly targetDefinitionIds?: readonly number[];
  readonly isFast: boolean;
  readonly tuningCardDefinitionId?: number;
}

export interface StateDelta {
  damageDealt: number;
  reactions: Reaction[];
  defeatedCount: number;
  diceSpent: number;
  diceGained: number;
  cardsDrawn: number;
  energyDelta: number;
  entitiesCreated: number;
  entitiesRemoved: number;
  turnsConsumed: number;
  opponentWindowsGiven: number;
  myActiveChanged: boolean;
  oppActiveForced: boolean;
  healingDone: number;
  myHealthLost: number;
  diceFeasibility: number;
  handDependencyTurns: number;
}

export interface DiceFeasibility {
  sampleCount: number;
  feasibleCount: number;
  feasibilityRate: number;
  avgDiceDeficit: number;
}

export interface HandDependency {
  requiredCardDefIds: readonly number[];
  inHandNow: readonly number[];
  notInHand: readonly number[];
  remainingInPile: number;
  expectedTurnToComplete: number;
  isGuaranteedThisTurn: boolean;
}

export interface SearchConfig {
  maxDepth: number;
  beamWidth: number;
  perspective: 0 | 1;
  enableMinimax: boolean;
  minimaxDepth: number;
  maxFastActionDepth?: number;
  expansionPolicy?: "uniform" | "policy_guided";
  expansionTopK?: number;
  feasibilityFloor?: number;
  valueFunction?: (state: GameState) => number;
  /** Simulate opponent actions for this many steps (default 2). Enables cross-round search. */
  maxOpponentDepth?: number;
  /** Continue search across round boundaries to find fast-action followups */
  crossRoundSearch?: boolean;
  /**
   * Optional ML-based scorer for action expansion ordering.
   * Receives the action and its index within the legal action list.
   * When provided, replaces the built-in heuristic scorer.
   */
  expansionScorer?: (action: ActionInfoWithModification, actionIdx: number) => number;
  /**
   * 身份剪枝开关（默认 `true` = 历史行为）。
   *
   * 历史行为在**根与每一层**都把同一技能的其他目标候选剪掉，并且全部调和动作只留一个
   * （`pruneActions`）。这会改变根动作集合，因此搜索行为识别实验把它作为**具体 Beam 配置
   * 的根剪枝规则**记录：需要完整根动作空间时必须显式设 `identityPruning: false`。
   */
  identityPruning?: boolean;
  /**
   * 先手夺取 bonus（默认 2.0 = 历史行为）：`declareEnd` 且我方存在 `fastSwitch` 能力时加分。
   * 显式设 0 关闭（公共组件对照要求无额外 bonus）。
   */
  initiativeStealBonus?: number;
  /**
   * 跨轮快速动作 bonus（默认 1.5 = 历史行为）：快速动作出现在
   * `crossRoundFastBonusMinDepth` 之后时加分。显式设 0 关闭。
   */
  crossRoundFastBonus?: number;
  /** 上面那条 bonus 的最小总层深（默认 3 = 历史行为）。 */
  crossRoundFastBonusMinDepth?: number;
  /** fast 动作扩展开关（默认 `true` = 历史行为）。 */
  fastActionExtension?: boolean;
  /** fast 动作扩展每步保留的前 K 个快速候选（默认 2 = 历史行为）。 */
  fastActionTopK?: number;
  /**
   * 跨轮先手展开开关。
   * 缺省 = `crossRoundSearch`（历史行为：crossRound 时必做）。
   * 显式 `false` 可关掉"declareEnd 后深推对手整轮"的展开。
   */
  crossRoundInitiativeExpansion?: boolean;
}

/**
 * 一次搜索的诊断读数（可诊断"内部跳过了什么"）。
 *
 * 搜索行为识别实验要求"转移失败和参照内部跳过动作均可诊断"：历史实现里转移失败的
 * `catch` 会静默丢弃候选、`pruneActions` 会静默剪枝，两者都会让"预算跑满但根集合变小"
 * 看起来像一次正常运行。这里把它们显式记下来（新键；旧消费者按可选处理）。
 */
export interface SearchDiagnostics {
  /** 被身份剪枝丢弃的引擎动作下标（每层累计）。 */
  prunedOriginalIndices: number[];
  /** 转移失败记录（动作下标 + 阶段 + 错误消息）。 */
  transitionErrors: { actionIdx: number; stage: string; message: string }[];
  /** 实际应用过先手夺取 bonus 的次数。 */
  initiativeStealBonusCount: number;
  /** 实际应用过跨轮快速 bonus 的次数。 */
  crossRoundFastBonusCount: number;
  /** 实际施加的 fast 扩展动作数。 */
  fastActionsApplied: number;
  /** 实际展开的层数。 */
  levelsExpanded: number;
}

/**
 * Track B 原生实现的固定命名。
 *
 * 搜索行为识别实验的族标签里，`beam` 只属于 Track A 的受控 Beam（公共估值、
 * `evaluation/search-behavior/references/beam.ts`）。本类逐步累计
 * `StateEvaluator.score(delta)`，属**独立命名的 Track B 实现**，报告里不得写成 `beam`。
 */
export const NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION = "native-bounded-searcher" as const;
export const NATIVE_BOUNDED_SEARCHER_FAMILY = "beam-native" as const;

export interface SearchResult {
  path: ActionDescription[];
  stateAfter: GameState;
  score: number;
  deltas: StateDelta[];
  feasibility: number;
  /** 本次搜索的诊断读数（新键；旧消费者按可选处理）。 */
  diagnostics?: SearchDiagnostics;
}
