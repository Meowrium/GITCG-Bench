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
 * search-behavior/values — Track A 的公共估值与**公共节点求值器**（t12 冻结口径）。
 *
 * 契约（`output/search-behavior-preflight/DECISION.md` §8、`requirements.json`
 * 的 `publicComponents`）：
 * - 公共状态值类型固定为 `PublicValueFn = (state, who) => number`，默认实现 = `hpLeaf`；
 * - Greedy、受控 Beam 与（t10 的）ISMCTS 必须消费**同一个**公共节点求值器、相同的真实
 *   引擎转移与相同的续推政策、相同的叶值应用位置；
 * - **禁止**累计 `StateEvaluator.score(delta)`（那是 `BoundedSearcher` 的 Track B 口径）。
 *
 * 本模块只做三件事：
 * 1. 施加**恰好一个** initiaive 动作（`engineExactStep`，真实引擎）；
 * 2. 可选地按公共续推政策再推进固定数量的主动动作（默认 0 = 只看动作后的状态）；
 * 3. 在叶状态调用 `PublicValueFn`。
 *
 * 明确不做：根剪枝、并列裁决、预算统计、参照族命名（分别在 `references/*` 与
 * `action-identity/canonical.ts`）。这样 Greedy 与 Beam 走的是同一段求值代码，
 * depth=1 的等价性由结构保证，而不是由两处相似实现"碰巧一致"保证。
 */

import type { GameState } from "@gi-tcg/core"
import { declareEndDecide, engineExactStep, runEngineActions, type DecideActionFn } from "../../mcts/engine-step.js"
import { hpLeaf } from "../../mcts/heuristic-leaf.js"
import type { CanonicalActionTable, CanonicalActionEntry } from "./action-identity/index.js"

/**
 * Track A 公共状态值：给定（观察）状态与做决策的玩家侧，返回一个实数分数。
 *
 * 契约要求它**不读隐藏信息**；`hpLeaf` 满足该要求（只看双方存活角色的公开 HP 读
 * 数）。自定义实现必须在 manifest 里记实现标识，本模块只负责把它应用到同一位置。
 */
export type PublicValueFn = (state: GameState, who: 0 | 1) => number

/** 默认公共估值：`mcts/heuristic-leaf.ts` 的 `hpLeaf`（与 t10 的 ISMCTS 默认同源）。 */
export const defaultPublicValue: PublicValueFn = hpLeaf

/** 默认公共估值的实现标识（写入参照输出的 `configHash` 与 manifest）。 */
export const DEFAULT_PUBLIC_VALUE_IMPLEMENTATION = "hpLeaf" as const

/**
 * 公共续推政策（默认）：能结束回合就结束，否则取 VALID 表首项。
 *
 * 实现只有一个：`mcts/engine-step.ts` 的 {@link declareEndDecide}（t17 导出）。
 * 本名保留为本实验的**别名**，避免集成期出现两份口径不同的续推政策。
 */
export const declareEndContinuationPolicy: DecideActionFn = declareEndDecide

/** 一次公共转移失败的可诊断记录（禁止静默跳过）。 */
export interface PublicTransitionError {
  /** 本动作在规范化动作表里的 actionKey（能定位时填写）。 */
  actionKey: string | null
  /** 引擎 VALID 动作表下标（回填引擎选择用）。 */
  originalIndex: number
  /** 失败阶段：施加动作 / 续推 / 叶值。 */
  stage: "apply" | "continuation" | "leaf-value"
  message: string
  /** 引擎抛出时的原始消息。 */
  cause?: string
}

/** 公共节点求值配置。所有字段必须由参照显式给出（缺省只给"零续推 + hpLeaf"）。 */
export interface PublicNodeEvaluatorConfig {
  /** 公共状态值；缺省 `hpLeaf`。 */
  value?: PublicValueFn
  /**
   * 施加候选动作后**再推进**的主动动作数。0 = 直接用动作后的状态求值（单步估值，
   * Greedy 与 depth=1 Beam 都用它）。
   */
  continuationActions?: number
  /** 续推时对手侧的动作政策；缺省 {@link declareEndContinuationPolicy}。 */
  opponentDecide?: DecideActionFn
  /** 续推时被测侧后续动作的政策；缺省 {@link declareEndContinuationPolicy}。 */
  selfTailDecide?: DecideActionFn
}

/** 单次公共节点求值的结果。`value === null` 表示失败，必须进诊断，不得当作 0 分。 */
export interface PublicLeafResult {
  value: number | null
  /** 动作后（含续推）的叶状态；失败时为 null。 */
  leafState: GameState | null
  terminated: boolean
  winner: 0 | 1 | null
  /** 实际施加的主动动作数（含候选动作本身）。 */
  engineTransitions: number
  error: PublicTransitionError | null
}

/** 解析后的公共求值配置（所有字段都有确定取值）。 */
export interface ResolvedPublicNodeConfig {
  value: PublicValueFn
  continuationActions: number
  opponentDecide: DecideActionFn
  selfTailDecide: DecideActionFn
  /** 写入 configHash 的估值实现标识。 */
  valueImplementation: string
}

/** 把（可能缺省的）配置解析成确定形态。`valueImplementation` 由调用方标注。 */
export function resolvePublicNodeConfig(
  config: PublicNodeEvaluatorConfig = {},
  valueImplementation: string = DEFAULT_PUBLIC_VALUE_IMPLEMENTATION,
): ResolvedPublicNodeConfig {
  const continuationActions = config.continuationActions ?? 0
  if (!Number.isInteger(continuationActions) || continuationActions < 0) {
    throw new Error(
      `PublicNodeEvaluatorConfig.continuationActions must be a non-negative integer, received ${String(config.continuationActions)}`,
    )
  }
  return {
    value: config.value ?? defaultPublicValue,
    continuationActions,
    opponentDecide: config.opponentDecide ?? declareEndContinuationPolicy,
    selfTailDecide: config.selfTailDecide ?? declareEndContinuationPolicy,
    valueImplementation,
  }
}

/**
 * 施加一个候选动作并求叶值（公共节点求值器，唯一实现）。
 *
 * - `entry.originalIndex` 是**引擎 VALID 动作表**下标（`legalActions(state)` 的顺序），
 *   与 `engineExactStep` 的口径一致；
 * - 任何引擎异常都转成 `PublicTransitionError`，`value` 返回 null（绝不写 0 冒充）。
 */
export async function evaluatePublicLeaf(
  state: GameState,
  who: 0 | 1,
  entry: Pick<CanonicalActionEntry, "actionKey" | "originalIndex">,
  config: ResolvedPublicNodeConfig,
  /**
   * 引擎 VALID 动作表长度（建议总是传入）。
   *
   * 为什么需要它：`runEngineActions` / `engineExactStep` 对越界下标**静默钳到 0**
   * （`mcts/engine-step.ts:165`：`if (idx < 0 || idx >= actions.length) idx = 0`），
   * 于是"算错一个下标"会被当成"选了第 0 个动作"——正是契约禁止的"取首项"失败模式。
   * 传入长度后本函数在施加动作前先做边界检查，越界直接判失败并给出诊断。
   */
  slateLength?: number,
): Promise<PublicLeafResult> {
  if (slateLength !== undefined && (entry.originalIndex < 0 || entry.originalIndex >= slateLength)) {
    return {
      value: null,
      leafState: null,
      terminated: false,
      winner: null,
      engineTransitions: 0,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "apply",
        message: `action index ${String(entry.originalIndex)} is outside the VALID action slate (length ${String(slateLength)})`,
      },
    }
  }
  if (state.phase !== "action") {
    return {
      value: null,
      leafState: null,
      terminated: false,
      winner: null,
      engineTransitions: 0,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "apply",
        message: `state phase is "${state.phase}", not "action"`,
      },
    }
  }

  let stepped
  try {
    stepped = await engineExactStep(state, entry.originalIndex)
  } catch (error) {
    return {
      value: null,
      leafState: null,
      terminated: false,
      winner: null,
      engineTransitions: 0,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "apply",
        message: "engine rejected the candidate action",
        cause: error instanceof Error ? error.message : String(error),
      },
    }
  }
  if (stepped.actionsApplied !== 1) {
    return {
      value: null,
      leafState: null,
      terminated: stepped.terminated,
      winner: stepped.winner,
      engineTransitions: stepped.actionsApplied,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "apply",
        message: `engine applied ${String(stepped.actionsApplied)} actions, expected exactly 1`,
      },
    }
  }

  let leaf = stepped
  let engineTransitions = 1
  if (config.continuationActions > 0 && !leaf.terminated) {
    try {
      const continued = await runEngineActions(
        leaf.state,
        (s, w, actions) => (w === who ? config.selfTailDecide(s, w, actions) : config.opponentDecide(s, w, actions)),
        { maxActions: config.continuationActions },
      )
      engineTransitions += continued.actionsApplied
      leaf = continued
    } catch (error) {
      return {
        value: null,
        leafState: null,
        terminated: false,
        winner: null,
        engineTransitions,
        error: {
          actionKey: entry.actionKey,
          originalIndex: entry.originalIndex,
          stage: "continuation",
          message: "engine rejected the continuation policy's action",
          cause: error instanceof Error ? error.message : String(error),
        },
      }
    }
  }

  let value: number
  try {
    value = leaf.terminated
      ? (leaf.winner === who ? 1 : 0)
      : config.value(leaf.state, who)
  } catch (error) {
    return {
      value: null,
      leafState: null,
      terminated: leaf.terminated,
      winner: leaf.winner,
      engineTransitions,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "leaf-value",
        message: "public value function threw",
        cause: error instanceof Error ? error.message : String(error),
      },
    }
  }
  if (!Number.isFinite(value)) {
    return {
      value: null,
      leafState: null,
      terminated: leaf.terminated,
      winner: leaf.winner,
      engineTransitions,
      error: {
        actionKey: entry.actionKey,
        originalIndex: entry.originalIndex,
        stage: "leaf-value",
        message: `public value function returned a non-finite value: ${String(value)}`,
      },
    }
  }

  return {
    value,
    leafState: leaf.state,
    terminated: leaf.terminated,
    winner: leaf.winner,
    engineTransitions,
    error: null,
  }
}

/** 单个根候选的求值结果（含失败原因，禁止静默丢弃）。 */
export interface RootScore {
  actionKey: string
  originalIndex: number
  /** null = 未求值（转移失败 / 值非有限）；禁止写 0。 */
  value: number | null
  engineTransitions: number
  error: PublicTransitionError | null
}

export interface ScoreRootsResult {
  scores: RootScore[]
  /** 所有失败记录（按 actionKey 规范序，便于产物稳定）。 */
  errors: PublicTransitionError[]
  engineTransitions: number
}

/**
 * 对**全部**保留根候选求公共值。
 *
 * 调用方负责决定"保留根"（根剪枝是显式配置）；本函数不剪枝、不并列、不挑最优。
 * 重复 actionKey（歧义身份）不在此消解：调用方必须先把歧义键从保留集里排除。
 */
export async function scoreRootCandidates(
  state: GameState,
  who: 0 | 1,
  entries: readonly Pick<CanonicalActionEntry, "actionKey" | "originalIndex">[],
  config: ResolvedPublicNodeConfig,
  /** 引擎 VALID 动作表长度（见 `evaluatePublicLeaf`：越界下标会被引擎静默钳到 0）。 */
  slateLength?: number,
): Promise<ScoreRootsResult> {
  const scores: RootScore[] = []
  const errors: PublicTransitionError[] = []
  let engineTransitions = 0
  for (const entry of entries) {
    const result = await evaluatePublicLeaf(state, who, entry, config, slateLength)
    engineTransitions += result.engineTransitions
    if (result.error) errors.push(result.error)
    scores.push({
      actionKey: entry.actionKey,
      originalIndex: entry.originalIndex,
      value: result.value,
      engineTransitions: result.engineTransitions,
      error: result.error,
    })
  }
  return { scores, errors, engineTransitions }
}

/** 便捷：从规范化动作表取出可参与求值的条目（排除歧义身份与身份解析失败项）。 */
export function evaluableEntries(table: CanonicalActionTable): CanonicalActionEntry[] {
  return table.entries.filter((entry) => !entry.ambiguous)
}
