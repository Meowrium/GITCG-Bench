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
 * microsearch — D3 **1-ply 布尔微搜索**：对某个候选动作做一次 `SimAdapter.step`，
 * 只回答「这一步能不能执行 / 执行后触发窗口是否真的打开」的**布尔谓词**。
 *
 * 来源：late-play 方案 §7 P3（docs/records/proposed/feature/2026-10-20-late-play-zero-value-detection.md）：
 * 「对 A 类候选做 1-ply 验证：SimAdapter.step 模拟打出，检查触发条件在本回合剩余我方行动权下的
 * 可满足性。这是**布尔谓词不是估值**，因此绕开路线 A 撞死的叶值瓶颈；不调 ISMCTS、不接叶值。」
 *
 * ## 边界（明确不做，写死在类型与文档里）
 *
 * - **不做多步**：只步进一次（1-ply）。多步/窗口推演是 cf-simulate 的 postState 扩展面，不是本模块。
 * - **不估值**：不返回分数、不比较期望、不读叶值（NN / ISMCTS / plan_eval 产物一律不碰）。
 * - **不做随机分岔**：B7a 问「随机结果之后如何分岔、哪个分支期望更高」，本模块只答「这一步现在
 *   能不能执行且是否真的产生触发」。**D3 完成 ≠ B7a 完成**（契约 §子集关系）。
 * - **不改状态**：引擎以 `new Game(state)` 分叉；输入 state 逐字节不变（有单测钉住）。
 *
 * ## 判据（两级，都是引擎事实）
 *
 * 1. **可执行**：候选在候选集里且 `validity === VALID`，且 `step` 完成不抛（排除 slate 过期 /
 *    IO 错误 / 引擎拒绝）。
 * 2. **触发可满足**：缺省判据 = **该步有可观测产出**（复用 noop-cast 的三项式：对手掉血 ∨ 场面增
 *    ∨ 充能净增，或击杀出战）——即「打出去不是白打」。调用方可传 `triggerSatisfiedBy` 覆盖成
 *    卡面专属的触发窗口判据（例如"某召唤物在场且其计数 > 0"），谓词签名见 {@link MicrosearchInput}。
 *
 * 两级都成立才返回 `true`；任何一级不成立返回 `false`（**不抛**——不可执行是正常答案，不是异常）。
 */

import type { GameState } from "@gi-tcg/core"
import type { ExposedMutation } from "@gi-tcg/typings"
import {
  cfCandidateFeasibility,
  cfDeltasOf,
  resolveCfCandidate,
  simulateCounterfactual,
  type CfActionDescription,
  type CfEngine,
  type CfIntervention,
  type CfSide,
} from "./cf-simulate.js"
import { isZeroEffectCast } from "./noop-cast.js"

/** 候选的两种指定方式（与 cf-simulate 的干预同一词汇） */
export type MicrosearchCandidate =
  | {
    readonly kind: "actionIndex"
    readonly actionIndex: number
    /**
     * 候选集口径（缺省 `"valid"`）：`"valid"` = `legalActions()` 的 VALID-only 集（A 类候选的
     * 自然集合）；`"full"` = 引擎完整动作表（含 `NO_DICE`/`NO_ENERGY` 等不可行条目，用于
     * **显式检验"这一步本来就不可执行"**这类候选）。
     */
    readonly slate?: "valid" | "full"
  }
  | { readonly kind: "actionDescription"; readonly action: CfActionDescription }

/** 触发窗口探针的入参（全部是引擎事实 + 我方视角快照） */
export interface MicrosearchProbeContext {
  /** 推演后的完整状态（调用方不得修改它） */
  postState: GameState
  /** `exposeState(side, postState)` 的快照（已脱敏对手隐藏信息） */
  view: ReturnType<typeof import("@gi-tcg/core").exposeState>
  /** 本次步进的引擎 mutation 流 */
  mutations: readonly ExposedMutation[]
  /** 本侧视角 */
  side: CfSide
}

export interface MicrosearchInput {
  state: GameState
  side: CfSide
  candidate: MicrosearchCandidate
  engine: CfEngine
  /**
   * 触发窗口判据（可选）：缺省 = noop-cast 的「有可观测产出」判据。
   * **只读**：实现方不得修改 `postState` / `view` / `mutations`。
   */
  triggerSatisfiedBy?: (context: MicrosearchProbeContext) => boolean
}

/** 一次微搜索的机械读数（供报告/单测解释布尔结论；契约面仍只有布尔） */
export interface MicrosearchReading {
  /** 契约输出：能否执行且触发可满足 */
  satisfiable: boolean
  /** 候选是否在候选集里 */
  resolved: boolean
  /** 候选是否 VALID（可执行） */
  executable: boolean
  /** 引擎给出的 validity（executable=false 且 resolved=true 时有值） */
  validity?: number
  /** 触发判据是否成立（executable=false 时恒 false） */
  triggerSatisfied: boolean
  /** 该步的 mutation 条数（只记数，不解释） */
  mutationCount: number
  /** false 时的机械原因（no-target / invalid / step-threw / no-trigger） */
  reason?: "no-target" | "invalid" | "step-threw" | "no-trigger"
  /** step 抛出的错误信息（reason === "step-threw" 时有值） */
  error?: string
}

function slateOf(candidate: MicrosearchCandidate): "valid" | "full" {
  return candidate.kind === "actionIndex" ? (candidate.slate ?? "valid") : "valid"
}

function interventionOf(candidate: MicrosearchCandidate): CfIntervention {
  return candidate.kind === "actionIndex"
    ? { kind: "actionIndex", actionIndex: candidate.actionIndex, slate: slateOf(candidate) }
    : { kind: "actionDescription", action: candidate.action, slate: "valid" }
}

// `resolveCfCandidate` 需要候选集；这里统一走 CfEngine.legalActions（VALID-only 集），
// 与 SimAdapter.step 的调用侧口径一致（见 sim-adapter 的 index-space 说明）。
async function resolveInSlate(
  engine: CfEngine,
  state: GameState,
  candidate: MicrosearchCandidate,
): Promise<{ resolved: true; index: number; actions: Awaited<ReturnType<CfEngine["legalActions"]>> }
  | { resolved: false }> {
  const slate = slateOf(candidate)
  const actions = slate === "full" && engine.allActions !== undefined
    ? await engine.allActions(state)
    : await engine.legalActions(state)
  const resolution = resolveCfCandidate(actions, interventionOf(candidate))
  return resolution.resolved ? { resolved: true, index: resolution.index, actions } : { resolved: false }
}

/**
 * 详细读数版（**与布尔版同一条判定链**；只因为测试/报告需要解释才暴露）。
 * 注意：契约面是 {@link isMicrosearchSatisfiable} 的布尔值，本函数不构成估值接口。
 */
export async function microsearchReadingOf(input: MicrosearchInput): Promise<MicrosearchReading> {
  const resolution = await resolveInSlate(input.engine, input.state, input.candidate)
  if (!resolution.resolved) {
    return { satisfiable: false, resolved: false, executable: false, triggerSatisfied: false, mutationCount: 0, reason: "no-target" }
  }
  const actions = resolution.actions
  const action = actions[resolution.index]!
  const feasibility = cfCandidateFeasibility(action)
  if (!feasibility.feasible) {
    return {
      satisfiable: false,
      resolved: true,
      executable: false,
      validity: feasibility.validity,
      triggerSatisfied: false,
      mutationCount: 0,
      reason: "invalid",
    }
  }
  let mutations: readonly ExposedMutation[]
  let postState: GameState
  try {
    const stepped = await input.engine.step(input.state, resolution.index, actions)
    mutations = stepped.exposedMutations
    postState = stepped.newState
  } catch (error) {
    // 不可执行是正常答案：slate 过期 / IO 错误一律折算成 false（不向调用方抛）
    return {
      satisfiable: false,
      resolved: true,
      executable: false,
      triggerSatisfied: false,
      mutationCount: 0,
      reason: "step-threw",
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const { exposeState } = await import("@gi-tcg/core")
  const view = exposeState(input.side, postState)
  const deltas = cfDeltasOf(exposeState(input.side, input.state), view, mutations, input.side)
  const triggerSatisfied = input.triggerSatisfiedBy === undefined
    // 缺省判据 = 有可观测产出（noop-cast 三项式 ∨ 击杀出战）
    ? (!isZeroEffectCast(deltas) || deltas.killsActive)
    : input.triggerSatisfiedBy({ postState, view, mutations, side: input.side })
  return {
    satisfiable: triggerSatisfied,
    resolved: true,
    executable: true,
    triggerSatisfied,
    mutationCount: mutations.length,
    ...(triggerSatisfied ? {} : { reason: "no-trigger" as const }),
  }
}

/**
 * **契约入口**：D3 的布尔谓词——「该候选在此决策点能否执行，且执行后触发窗口是否可满足」。
 *
 * 单步、确定性、engine-only（零 LLM、零 ISMCTS、零叶值、零期望比较）。不可执行/无触发都是
 * `false`，不抛异常、不改输入状态。
 */
export async function isMicrosearchSatisfiable(input: MicrosearchInput): Promise<boolean> {
  const reading = await microsearchReadingOf(input)
  return reading.satisfiable
}

/**
 * 批量版：对多个候选逐个求布尔（顺序执行、同一条判定链）。
 * **不做选择**——不比较、不排序、不取最优（那是估值面，本模块明确不提供）。
 */
export async function microsearchSatisfiableMask(input: Omit<MicrosearchInput, "candidate"> & {
  candidates: readonly MicrosearchCandidate[]
}): Promise<boolean[]> {
  const out: boolean[] = []
  for (const candidate of input.candidates) {
    out.push(await isMicrosearchSatisfiable({ ...input, candidate }))
  }
  return out
}

/** 口径护栏（报告/文档原样透出；防止把布尔谓词读成估值或 B7a 完成） */
export const MICROSEARCH_GUARDS: readonly string[] = [
  "D3 是**布尔谓词**：只答「能不能执行 + 触发窗口是否打开」，不返回分数、不做候选排序、不比较期望。",
  "1-ply：只步进一次；多步/窗口推演不在本模块（postState 是扩展入口，不是本模块的承诺）。",
  "engine-only：不调 ISMCTS、不接叶值（NN / plan_eval 产物）、不做 determinization 采样。",
  "不可执行是正常答案：候选不在集里 / validity≠VALID / step 抛错一律返回 false，不抛给调用方。",
  "输入 state 逐字节不变（引擎以 new Game(state) 分叉）；本模块不产生任何写盘副作用。",
  "**D3 完成 ≠ B7a 完成**：随机结果之后如何分岔、哪个分支期望更高，均未实现。",
]
