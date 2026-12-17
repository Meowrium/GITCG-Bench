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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * turn-solver —— 回合内**确定性短程求解器**（Stage2）。零估值模型、零全知、零 IO。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * L110-121（模块一 行动权有界的多步确定性斩杀链）、L169-174（阶段二验收口径）。
 *
 * ## 这一层做三件事
 *
 * 1. **模块一 `computeTacticalLethalDetailed`**：在 {@link PublicClone} 上有界前推
 *    （每路径 ≤3 步己方动作、≤64 节点、单节点 ≤8 个对手应对），回答「能否**确定**击倒
 *    **同一目标实例**（或整个敌方队伍）」。只有两种输出：`LethalProof`（带边界类型与逐分支
 *    实证）或 `LethalUnknown`（带闭集原因）。
 * 2. **模块二 {@link aggregateDiceProduction}**：产骰三态（`block`/`allow`/`abstain`）的
 *    **聚合器**——骰色枚举与影子求值由调用方注入，本函数只执行一条铁律：全部骰色都结束 ⇒
 *    `block`，全部都消费 ⇒ `allow`，其余（含任一不可预判）一律 `abstain`。
 * 3. **模块三 {@link decideEarlyEndForInitiative}**：抢先手提前结束，**只消费本拍
 *    `stepIntent` 的 `verdict.id`**（事后读 `slot.currentIntentId` 会读到同拍刚切入的下一个
 *    意图，提案 L143-145 点名的失败模式）。
 *
 * ## 证明的构成（为什么不是"只回传共同前缀"）
 *
 * 证明是一棵**实证树**：{@link NodeEvidence} = 一段我方步 `prefix` + （可选）跨对手行动权时的
 * 逐分支 `branches`。规则是：
 *
 * - 我方节点：逐个候选动作在克隆上真跑；**任一条不可证明就只放弃这一条**，绝不因为某条失败
 *   而停止枚举后面可能成立的强制线（"不能仅因某条失败而错过另一条强制线"）。
 * - 跨对手行动权：必须**枚举对手全部合法应对**并逐条真跑；每一条之后我方都必须还能证明
 *   **同一个目标实例**（或同一 team 目标）被击倒。任一条躲开 ⇒ 整条线 `dodge-available`。
 * - 分支是**递归**的：一条应对之后我方仍可能再跨一次对手行动权，因此
 *   {@link TacticalTraceBranch.branches} 保留下一层分支。旧实现只把 `prefix` 摊平，等于
 *   把"全覆盖"退化成"共同首步"，本文件不再允许这种形状。
 * - 锁牌 {@link LockedCard} = **全树**（含每一层分支）里链首以外要打出的己方手牌并集。
 *   只锁主干会让分支上的必需牌被调和弃掉。
 *
 * ## 顺序铁律：先判风险，再认击杀
 *
 * 每一步都必须先用 `stepPublicClone` 的三类机械读数过闸，**然后**才允许读"目标是否已经倒了"：
 * `hazards.random`（消费了引擎随机数）、`hazards.deckOrder`（动到牌堆 = 依赖隐藏牌序）、
 * `uncontrolledChoices`（弹出了由某一方做的选择）。任何一个非空都**不是**证明——否则
 * "随机致死"会被写成"确定致死"。唯一例外：本步之后目标**已经**倒下时，`chooseActive`
 * （阵亡补位）不可能让这个实例复活，故可接受；`selectCard` / `rerollDice` / `switchHands`
 * 这类会改变结算结果的选择仍然一律弃权。
 *
 * ## 明确**不支持**的子集（受限就缩小面，绝不发伪证）
 *
 * - **相位**：只在 `phase === "action"`、`winner === null` 下工作。
 * - **结束阶段**：**只在双方均已 `declaredEnd` 时才承认局面进入结束阶段**（{@link bothEnded}）。
 *   链末那一步只有在"对手已宣布结束 + 我方可 `declareEnd`"时才可能是 `declareEnd`；此时双方
 *   结束 ⇒ 引擎紧接着跑结束阶段，中间**没有**任何对手行动权（所以不是提案 L118 明确排除的
 *   `ifBothEndNow` 假设）。结算本身不复刻：由调用方注入认证的确定性投影
 *   （{@link EndPhaseProjection}）给出结论，{@link endPhaseEntryStateOf} 负责把入口状态按
 *   `core/src/game.ts` 的实际写法重建出来（已有单测与真引擎逐字段对账）。
 *   **没有投影就不证**：此时每条线都记 `end-phase-unsupported` 并弃权，`endPhase` 保持
 *   `"excluded"`。反过来，只要投影证成，trace 会带 `endPhase: "included"` 与该步的结算读数，
 *   绝不把"结束阶段会打死"含糊写成"行动相位打死"。
 * - **跨对手行动权**：只在「对手手牌张数为 0」时展开（有手牌 ⇒ `unknown-opponent-hand`）；
 *   且对手应对必须是**慢动作**（快速行动会让对手保住行动权，有界枚举不再成立 ⇒
 *   `opponent-retains-initiative`）。
 * - **隐蔽变量**：调用方若已知公开视图的认证是 `partial`（例如生产侧 `openPublicCloneFromView`
 *   恒返回 `opponentOptions: "partial"`），必须把它传进来；那样跨对手行动权的"全覆盖"证明一律
 *   拒绝（`opponent-options-partial`），因为对手的合法应对面不可知。
 * - **随机 / 隐藏牌序 / 双方选择**：任一步命中即该步不进证明（见上"顺序铁律"）。
 * - **team 目标的中间击杀**：team 方向的任一次非终局击杀都会触发**对手**的阵亡补位选择，
 *   而补位候选无法枚举 ⇒ 该线 `uncontrolled-choice`。因此 team 证明只在"最后一击在本窗口
 *   内完成"时成立（这正是"最后存活敌人 ⇒ 单人证成即团队终局"这条充分条件）。
 *
 * ## 终局方向（模块二"终局滞后投资校验"的唯一入口 {@link computeTerminalVerdict}）
 *
 * 提案 L132-134 要求模块二先拿到"本回合必分胜负"才允许拦截延后收益牌，而这句话有两个方向，
 * 量词方向相反，必须分开证：
 *
 * | 方向 | 命题 | 支持面 |
 * |---|---|---|
 * | `own-team-terminal` | ∃ 我方的强制线击倒全部剩余敌方角色 | 完整支持（= team 目标的模块一证明，可叠加结束阶段投影） |
 * | `opponent-forced-team-kill` | ∀ 我方的选择 ∃ 对手的强制线全灭我方 | **只支持"我方此刻没有动作"的子集**（见该函数文档），其余一律 `unknown` |
 */

import type { GameState, PlayerState } from "@gi-tcg/core"
import {
  allowedCandidateAction,
  effectiveActorOf,
  formatActionRef,
  slateOfActor,
  stepPublicClone,
  type PublicActionRef,
  type PublicClone,
  type PublicDiceCostEntry,
  type TacticalSide,
} from "./tactical-public-engine.js"
import {
  TURN_SOLVER_LIMITS,
  TURN_SOLVER_VERSION,
  type TurnSolverOptions,
} from "./evolution/turn-solver-config.js"

// ── 预算（单一实例，跨模块共享）──────────────────────────────────────────

/**
 * 求解器的**单一预算**。调用方建一份、传下去；斩杀 / 产骰 / 早结束共用同一份 `nodesSpent`。
 *
 * 节点口径：**每次在克隆上真正跑一次引擎（`stepPublicClone`）记 1 节点**，根节点另记 1。
 * 只枚举 slate 不计费（不跑引擎），因此计费与真实算力同向。
 */
export class TacticalBudget {
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxBranches: number
  #nodesSpent = 0
  #exhausted = false

  constructor(options: TurnSolverOptions) {
    this.maxDepth = options.maxDepth
    this.maxNodes = options.maxNodes
    this.maxBranches = options.maxBranches
  }

  get nodesSpent(): number {
    return this.#nodesSpent
  }

  get remaining(): number {
    return Math.max(0, this.maxNodes - this.#nodesSpent)
  }

  get exhausted(): boolean {
    return this.#exhausted
  }

  /** 记 1 个节点；预算已空 ⇒ 返回 `false` 并置 `exhausted`（调用方必须弃权） */
  spendNode(): boolean {
    if (this.#nodesSpent >= this.maxNodes) {
      this.#exhausted = true
      return false
    }
    this.#nodesSpent += 1
    return true
  }
}

/** 由 `evolution/turn-solver-config.ts` 的已校验配置建一份预算 */
export function tacticalBudgetOf(options: TurnSolverOptions): TacticalBudget {
  return new TacticalBudget(options)
}

// ── 归因（`plan_trace.json` 的 `tacticalSolver` 字段）──────────────────────

/** 证明里一步的归因读数 */
export interface TacticalTraceStep {
  /** 全树内的展开序号（0 = 链首） */
  readonly index: number
  /** 该步在实证树里的位置（`root`、`root/0`、`root/0/1`……；可独立复算） */
  readonly path: string
  readonly actor: TacticalSide
  /** 本步之前已用掉的己方动作数（链首 = 0） */
  readonly depth: number
  readonly type: PublicActionRef["type"]
  readonly definitionId: number
  readonly cardId: number | null
  readonly fast: boolean
  readonly targetIds: readonly number[]
  /** 紧凑文本（`formatActionRef` 同源） */
  readonly label: string
  /** 该步之后目标角色的 HP（读不到 ⇒ null） */
  readonly targetHpAfter: number | null
  /** 该步之后目标是否已阵亡 */
  readonly targetAliveAfter: boolean
  /** 该步之后仍存活的敌方角色数（team 目标的关键读数） */
  readonly opponentsAliveAfter: number
  /**
   * 本步之后仍悬着的「由某一方做的选择」。非 `none` 只可能在**本步已达成目标**时出现：
   * `chooseActive` = 引擎接下来会要阵亡补位（不影响已倒下的那个实例）。
   */
  readonly pendingChoice: "none" | "chooseActive"
  /**
   * 仅当 `type === "declareEnd"` 且该步之后由**认证的确定性结束阶段投影**完成击杀时给出。
   *
   * 出现本键时，本步的 `targetHpAfter` / `targetAliveAfter` / `opponentsAliveAfter` 是
   * **结束阶段结算之后**的读数（也就是"这一步连同它引出的结算"的结果），而不是宣布结束
   * 那一瞬间的读数。
   */
  readonly endPhaseSettlement?: EndPhaseSettlementReadout
}

/** 结束阶段结算的归因读数（只保留判定所需，不搬运整份局面） */
export interface EndPhaseSettlementReadout {
  /** 结算后**全部**已阵亡的角色实例（两侧都列；不是增量） */
  readonly deadInstanceIds: readonly number[]
  readonly winner: 0 | 1 | null
  /** 该结算是否让本次证明的目标达成 */
  readonly goalReached: boolean
}

/** 跨对手行动权时的一条**实证分支**：对手的一个合法应对 + 该分支后续的我方验证步 */
export interface TacticalTraceBranch {
  /** 分支位置（`root/0` = 根的第 0 条分支） */
  readonly path: string
  /** 对手的应对动作（在克隆上真跑过） */
  readonly response: TacticalTraceStep
  /** 该分支之后我方的验证步（可能为空 = 应对做完目标已倒） */
  readonly steps: readonly TacticalTraceStep[]
  /**
   * 该分支**再跨一次**对手行动权时的下一层分支（挂在本层 `steps` 最后一个元素之后）。
   * 旧实现的 `walkBranch` 丢掉这一层，导致"全覆盖"只剩共同前缀。
   */
  readonly branches?: readonly TacticalTraceBranch[]
}

/** 链中后续必需手牌（执行层调和时必须保护，不得弃掉） */
export interface LockedCard {
  readonly cardId: number
  readonly defId: number
  readonly reason: "lethal-chain-required"
}

/** 一条被放弃的候选（让 trace 不依赖重跑就能复核"为什么没走那条线"） */
export interface RejectedBranch {
  readonly actor: TacticalSide
  /** 动作的紧凑文本（`formatActionRef` 同源） */
  readonly label: string
  readonly reason: TacticalAbstainReason
}

/** 落 `plan_trace.json` 的 `tacticalSolver` 独立归因字段（不冒充静态规则） */
export interface TacticalSolverTrace {
  readonly schema: "tactical-solver-trace/1"
  readonly module: "lethal" | "opponent-forced-kill" | "forced-loss" | "dice-production" | "early-end"
  readonly solverVersion: number
  readonly status: "proven" | "unknown" | "block" | "allow" | "abstain" | "commit"
  readonly boundary: LethalBoundary | null
  readonly targetInstanceId: number | null
  readonly targetKind: LethalTargetKind | null
  /** 共同前缀（我方步；跨对手行动权前的那些） */
  readonly steps: readonly TacticalTraceStep[]
  /** 跨对手行动权时的逐分支实证（`forced_window` 下为空数组） */
  readonly branches: readonly TacticalTraceBranch[]
  /** 实际在克隆上跑过的对手应对分支数 */
  readonly responsesExplored: number
  readonly nodesSpent: number
  readonly maxDepth: number
  readonly maxNodes: number
  readonly maxBranches: number
  readonly budgetExhausted: boolean
  readonly lockedCards: readonly LockedCard[]
  /**
   * 本结论是否**依赖**结束阶段结算：
   * `"excluded"` = 全部伤害都发生在行动相位里；`"included"` = 链末那一步是 `declareEnd`，
   * 击杀由注入的认证确定性结束阶段投影给出（见 {@link EndPhaseProjection}）。
   */
  readonly endPhase: "excluded" | "included"
  /** 弃权/拦截原因（闭集见 {@link TacticalAbstainReason}；成功时 null） */
  readonly reason: TacticalAbstainReason | null
  /** 本次搜索里被放弃的候选（含对手应对躲开的那些；按发现顺序，最多 64 条） */
  readonly rejected: readonly RejectedBranch[]
  /** 模块二的聚合明细（`mixed-outcomes` 等）；斩杀/早结束不带此键 */
  readonly note?: string
}

export type LethalBoundary = "forced_window" | "all_responses_covered"

/** 证明目标：单个角色实例，或整个敌方队伍 */
export type LethalTargetKind = "character" | "team"

/** 弃权原因的闭集（trace 原样落盘） */
export type TacticalAbstainReason =
  /** 对手手牌张数 > 0：身份不可见，无法证明"全应对" */
  | "unknown-opponent-hand"
  /** 调用方声明的认证只到 `partial`：对手合法应对面不可知 */
  | "opponent-options-partial"
  /** 节点预算耗尽 */
  | "budget-exhausted"
  /** 展开深度耗尽（`maxDepth` 步己方动作已用完，仍不足以给出结论） */
  | "depth-exhausted"
  /** 某节点处对手合法应对数超过分支上限（拒绝而不是抽样） */
  | "branch-budget-exceeded"
  /** 某步消费了引擎随机数 */
  | "random-step"
  /** 某步动到牌堆（依赖隐藏牌序） */
  | "deck-order-step"
  /** 某步弹出会改变结算的"某一方选择"（选牌/重投等） */
  | "uncontrolled-choice"
  /** 存在合法应对可以躲开击倒 */
  | "dodge-available"
  /** 对手应对是快速行动（行动权仍在对手，无法有界枚举） */
  | "opponent-retains-initiative"
  /** 链末会落进结束阶段（只有双方均已宣布结束时才承认，且本模块不证） */
  | "end-phase-unsupported"
  /** 不在行动相位 / 已经终局 */
  | "not-action-phase"
  /** 现在不该我方行动 */
  | "not-own-turn"
  /** 已穷尽候选：没有可证明的链（也含"目标已倒、无可提交链首"） */
  | "no-chain"
  /** 目标角色实例不在观察里 */
  | "target-not-found"
  /** 引擎在展开中报错 */
  | "engine-error"
  /** 对手没握主动权：`opponent-forced-team-kill` 方向的"我方逃生集为空"前提不成立 */
  | "no-opponent-initiative"
  /**
   * `opponent-forced-team-kill` 方向无法证明：对手一拍全灭不了我方，而更长的手段会经过
   * "由我方选的阵亡补位"（不可枚举）或"我方 declareEnd 后对手连拍"（不受 ≤3 步约束）
   */
  | "opponent-forced-kill-unsupported"
  /** 对手骰色是公开面之外的信息：该动作的费用在未知骰色下无法保证付得起 */
  | "opponent-dice-unknown"
  /** 调用方没有认证"我方合法动作面完整"（无法对我方全部选择做全称量化） */
  | "own-actions-unverified"
  /** 存在一条我方线路，对手无法确定地全灭我方（也就谈不上"必输"） */
  | "opponent-wipe-unproven"
  /** 存在一条我方线路能直接赢（或结算后我方赢）⇒ 不是必输 */
  | "own-win-available"
  /** 结束阶段结算跑完，但我方没被全灭 ⇒ 不是必输 */
  | "end-result-not-loss"

/**
 * 弃权原因的**报告优先级**（越小越优先）。
 *
 * 分两类：**截断类**（"没能把该看的都看完"）排在**结论类**（"看完了，结论是不行"）之前。
 * 原因是前者更有可操作性——它告诉调用方"换配置/换路径还有可能"，而后者说的是"这条线本来
 * 就不成立"。同一类内按"越硬越前"排：预算 > 分支上限 > 隐蔽信息 > 随机 > 牌序 > 选择 >
 * 行动权 > 躲开 > 无线。
 */
const REASON_PRIORITY: readonly TacticalAbstainReason[] = [
  "budget-exhausted",
  "depth-exhausted",
  "engine-error",
  "branch-budget-exceeded",
  "unknown-opponent-hand",
  "opponent-options-partial",
  "random-step",
  "deck-order-step",
  "uncontrolled-choice",
  "opponent-retains-initiative",
  "not-own-turn",
  "own-actions-unverified",
  "end-phase-unsupported",
  "target-not-found",
  "not-action-phase",
  "no-opponent-initiative",
  "opponent-dice-unknown",
  "dodge-available",
  "own-win-available",
  "opponent-wipe-unproven",
  "end-result-not-loss",
  "no-chain",
  "opponent-forced-kill-unsupported",
]

function harderReason(
  a: TacticalAbstainReason | null,
  b: TacticalAbstainReason,
): TacticalAbstainReason {
  if (a === null) return b
  const ia = REASON_PRIORITY.indexOf(a)
  const ib = REASON_PRIORITY.indexOf(b)
  return ib < ia ? b : a
}

// ── 输入 ──────────────────────────────────────────────────────────────────

// ── 结束阶段投影（注入式：本模块**不**自己实现结算）───────────────────────

/**
 * 一次**确定性**结束阶段结算的读数。
 *
 * 这是"动作相位末、双方均已宣布结束"之后的结算结论，由调用方注入的
 * {@link EndPhaseProjection} 产出。本模块只用它回答一个问题：目标是否因此倒下。
 */
export interface EndPhaseSettlement {
  readonly status: "settled" | "unknown"
  /**
   * `status === "settled"` 时必给：结算后**全部**已阵亡的角色实例 id（双方都列，
   * **不是**增量、**不是**只列本次新倒下的）。
   */
  readonly deadInstanceIds?: readonly number[]
  /** 结算后引擎判定的胜者（`null` = 尚未终局） */
  readonly winner?: 0 | 1 | null
  /** `status === "unknown"` 时的原因码（原样落 trace 的 note，不参与判定） */
  readonly reason?: string
}

/**
 * 结束阶段投影（**调用方注入**；本模块不实现结算、不碰引擎）。
 *
 * ## 为什么是注入而不是内置
 *
 * 提案 L118 要求"紧随其后的**确定性** `endPhase` 结算击倒目标"也算有效斩杀链。结算本身属于
 * 结束阶段投影模块（`end-phase-engine.ts` / `end-phase-projection.ts`）的职责，本模块只
 * 消费它的结论：这样求解器不必知道召唤物/状态/支援的结算顺序，也就不会与那条管线各自实现
 * 一份口径。
 *
 * 生产侧接法：`end-phase-engine.projectEndPhaseOnEngine` 的 `openClone` 已经拿到
 * `PbViewState`，把它对同一份视图的投影结果映射成 {@link EndPhaseSettlement} 即可。
 *
 * ## 调用方必须保证的三件事（本模块只做"不可证就弃权"）
 *
 * 1. **确定性**：结算不得消费引擎随机数、不得依赖隐藏牌序；
 * 2. **不作选择**：结算过程中若引擎要求某一方做选择（含阵亡补位 `chooseActive`），调用方
 *    可以代答，但必须保证所报的 `deadInstanceIds` / `winner` **不随这些代答变化**；
 * 3. **完整死集**：`deadInstanceIds` 是结算后的全量死集，不是增量。
 *
 * 任何一条做不到就返回 `{ status: "unknown" }`：本模块会把该线记为
 * `end-phase-unsupported` 并放弃，绝不据此宣告必杀。
 */
export interface EndPhaseProjection {
  readonly settle: (input: {
    /** 引擎紧接着会跑 `endPhase` 的入口状态（见 {@link endPhaseEntryStateOf}） */
    readonly state: GameState
    readonly ownSide: TacticalSide
    readonly targetId: number
    readonly targetKind: LethalTargetKind
  }) => Promise<EndPhaseSettlement> | EndPhaseSettlement
}

/**
 * 由"我方即将 `declareEnd` 且对手**已经** `declaredEnd`"的状态，重建引擎紧接着会跑的
 * `endPhase` **入口状态**。
 *
 * 重写规则逐条对应 `packages/core/src/game.ts`：
 * 1. `declareEnd` 的 mutation 只有 `setPlayerFlag{declaredEnd:true}`（L913-921）；
 * 2. 因为 `declareEnd` 不是快速行动，随后执行 `switchTurn`（L928-932）⇒ `currentTurn` 翻转；
 * 3. 双方都已 `declaredEnd` 时，引擎在进入结束阶段前把**双方** flag 清回 `false`（L935-950）
 *    ——"自由的新风"一类结束阶段效果要能生效；
 * 4. 相位置 `"end"`（同处 `return "end"`）。
 *
 * `canCharged` 等 `actionPhase` 入口标志**不**在本函数重写：引擎每轮进入行动相位时按骰数
 * 奇偶重算（L716 起），结束阶段的触发器不读它。测试用真引擎暂停在 `phase === "end"` 那一刻
 * 对账过（`turn-solver.test.ts`「结束阶段入口状态与真引擎一致」）。
 *
 * 参数只有状态：`declareEnd` 的效果与"是哪一方宣布的"无关（flag 翻转 + `switchTurn`），
 * 因此不需要额外传侧别。
 */
export function endPhaseEntryStateOf(state: GameState): GameState {
  const players = [...state.players] as unknown as [PlayerState, PlayerState]
  for (const who of [0, 1] as const) {
    players[who] = { ...players[who], declaredEnd: false } as PlayerState
  }
  return {
    ...state,
    players,
    currentTurn: (state.currentTurn === 0 ? 1 : 0) as TacticalSide,
    phase: "end",
  } as GameState
}

/** 斩杀证明的公开输入（只有公开对象；`clone` 由 `tactical-public-engine` 从公开观察重建） */
export interface LethalRequest {
  readonly clone: PublicClone
  /** A live hand policy has only been evaluated at the current RPC. */
  readonly restrictFutureHandActions?: boolean
  /**
   * 调用方已枚举的根节点己方 slate（可选，省一次枚举）。传入时必须与 `clone` 同状态、
   * VALID-only 口径；求解器只按描述/身份匹配，不信任下标。
   */
  readonly actions?: readonly PublicActionRef[]
  /** 单一预算（跨模块共享；求解器不新建、不重置） */
  readonly budget: TacticalBudget
  /** 目标角色实例 id；缺省 = 对手当前出战角色。`targetKind === "team"` 时只作锚点 */
  readonly targetId?: number
  /** 证明目标（缺省 `"character"`）：`"team"` = 击倒全部剩余敌方角色 */
  readonly targetKind?: LethalTargetKind
  /**
   * 公开视图的认证读数（生产侧 `openPublicCloneFromView` 的 `certification`）。
   *
   * 缺省 = 视为 `complete`（`openPublicClone` 从完整 state 重建，flags 与技能日志都忠实）。
   * 显式传 `partial` 时，**跨对手行动权的"全覆盖"证明一律拒绝**——视图不暴露
   * `canPlunging` 等 flag，对手的合法应对面不可知，此时宣称覆盖全部应对就是伪证。
   */
  readonly certification?: { readonly opponentOptions: "complete" | "partial" }
  /**
   * 认证的确定性结束阶段投影（可选）。给了它、且**对手已宣布结束**时，`declareEnd` 才会被
   * 当成链的一步：双方结束 ⇒ 引擎紧接着跑结束阶段，由该投影给出结算读数。
   * 不给 ⇒ 依赖结束阶段的线一律 `end-phase-unsupported`（保守侧）。
   */
  readonly endPhase?: EndPhaseProjection
}

// ── 结果 ──────────────────────────────────────────────────────────────────

export interface LethalProof {
  readonly boundary: LethalBoundary
  /** 被击倒的目标实例 id（每条分支断言的都是这一个；team 目标 = 锚点实例） */
  readonly targetInstanceId: number
  readonly targetKind: LethalTargetKind
  /** 链首动作（= 执行层应当提交的动作） */
  readonly firstAction: PublicActionRef
  /** 共同前缀（我方步） */
  readonly steps: readonly TacticalTraceStep[]
  /** 跨对手行动权时的逐分支实证 */
  readonly branches: readonly TacticalTraceBranch[]
  /** 实际跑过的对手应对分支数（`all_responses_covered` 必 > 0） */
  readonly responsesExplored: number
  /** 链中后续必需手牌（含所有分支的并集；调和保护用） */
  readonly lockedCards: readonly LockedCard[]
  readonly nodesSpent: number
  readonly trace: TacticalSolverTrace
}

export interface LethalUnknown {
  readonly status: "unknown"
  readonly reason: TacticalAbstainReason
  /** 不论成败都回传：本模块实际花掉的节点数（剩余 = `maxNodes - nodesSpent`） */
  readonly nodesSpent: number
  readonly responsesExplored: number
  readonly targetInstanceId: number | null
  readonly trace: TacticalSolverTrace
}

export type LethalDetailedResult =
  | ({ readonly status: "proven" } & LethalProof)
  | LethalUnknown

// ── 内部：实证树 ──────────────────────────────────────────────────────────

interface ChainStep {
  readonly actor: TacticalSide
  readonly action: PublicActionRef
  readonly state: GameState
  /** 本步之前已用掉的己方动作数 */
  readonly depth: number
  readonly pendingChoice: TacticalTraceStep["pendingChoice"]
  /** 仅 `declareEnd` 那一步：结束阶段结算读数 */
  readonly settlement?: EndPhaseSettlementReadout
}

/** 一个节点上的实证：我方步 `prefix` + 跨对手行动权时的逐分支证据 */
interface NodeEvidence {
  readonly prefix: readonly ChainStep[]
  readonly branches: readonly BranchEvidence[]
}

interface BranchEvidence {
  /** 对手的应对（真跑过） */
  readonly response: ChainStep
  /** 该分支后续的实证（`prefix` / `branches` 可能都为空 = 应对做完目标已倒） */
  readonly evidence: NodeEvidence
}

type SearchResult =
  | { readonly ok: true; readonly evidence: NodeEvidence }
  | { readonly ok: false; readonly reason: TacticalAbstainReason }

interface SearchContext {
  readonly clone: PublicClone
  readonly ownSide: TacticalSide
  readonly oppSide: TacticalSide
  readonly targetId: number
  readonly targetKind: LethalTargetKind
  readonly budget: TacticalBudget
  readonly restrictFutureHandActions: boolean
  readonly opponentHandUnknown: boolean
  readonly opponentOptionsPartial: boolean
  readonly endPhase: EndPhaseProjection | undefined
  readonly rootActions: readonly PublicActionRef[] | undefined
  /** 已跑过的对手应对分支数（跨层累计） */
  responsesExplored: number
  /** 本次搜索观测到的最硬原因（报告用） */
  sawReason: TacticalAbstainReason | null
  /** 被放弃的候选（trace 用） */
  readonly rejected: RejectedBranch[]
}

const MAX_REJECTED = 64

function recordReject(ctx: SearchContext, step: { actor: TacticalSide; action: PublicActionRef }, reason: TacticalAbstainReason): void {
  ctx.sawReason = harderReason(ctx.sawReason, reason)
  if (ctx.rejected.length >= MAX_REJECTED) return
  ctx.rejected.push({ actor: step.actor, label: formatActionRef(step.action), reason })
}

function rejectResult(ctx: SearchContext, reason: TacticalAbstainReason): SearchResult {
  ctx.sawReason = harderReason(ctx.sawReason, reason)
  return { ok: false, reason }
}

// ── 目标与局面读数（只读公开面）───────────────────────────────────────────

function characterOf(state: GameState, side: TacticalSide, id: number) {
  return state.players[side].characters.find((c) => c.id === id)
}

function variablesOf(state: GameState, side: TacticalSide, id: number): Record<string, number> | null {
  const ch = characterOf(state, side, id)
  if (ch === undefined) return null
  return ch.variables as unknown as Record<string, number>
}

function hpOf(state: GameState, side: TacticalSide, id: number): number | null {
  const variables = variablesOf(state, side, id)
  if (variables === null) return null
  const hp = Number(variables.health)
  return Number.isFinite(hp) ? hp : null
}

/** 该实例是否已阵亡（`alive === 0`；观察里不存在的实例按已阵亡处理） */
function isDead(state: GameState, side: TacticalSide, id: number): boolean {
  const variables = variablesOf(state, side, id)
  if (variables === null) return true
  return Number(variables.alive) === 0
}

function opponentsAlive(state: GameState, side: TacticalSide): number {
  return state.players[side].characters.filter((c) => Number(c.variables.alive) !== 0).length
}

/** 目标解析：显式 id，否则对手当前出战角色（实例 id，不是 defId） */
function resolveTargetId(state: GameState, ownSide: TacticalSide, targetId?: number): number | null {
  const oppSide: TacticalSide = ownSide === 0 ? 1 : 0
  if (targetId !== undefined) {
    return characterOf(state, oppSide, targetId) === undefined ? null : targetId
  }
  const active = state.players[oppSide].activeCharacterId
  if (characterOf(state, oppSide, active) !== undefined) return active
  const firstAlive = state.players[oppSide].characters.find(
    (c) => Number(c.variables.alive) !== 0,
  )
  return firstAlive === undefined ? null : firstAlive.id
}

/**
 * **双方均已宣布结束**（引擎 `actionPhase` 入口的 `switchTurn` 已无处可去）。
 *
 * 这是本模块唯一承认"局面进入结束阶段"的条件：只看这一条，绝不因为某一方宣布结束就
 * 提前认为结束阶段会到来（另一方仍可行动时，结论必须落在行动相位里）。
 */
function bothEnded(state: GameState): boolean {
  return effectiveActorOf(state) === null && state.phase === "action"
}

/** 目标是否已达成（character = 该实例倒下；team = 敌方全灭） */
function goalReached(state: GameState, ctx: SearchContext): boolean {
  if (ctx.targetKind === "team") {
    if (state.winner === ctx.ownSide) return true
    return opponentsAlive(state, ctx.oppSide) === 0
  }
  return isDead(state, ctx.oppSide, ctx.targetId)
}

/** 会改变结算的选择（必须弃权）；`chooseActive` 单独处理（见模块文档的例外） */
function outcomeChangingChoices(choices: readonly string[]): readonly string[] {
  return choices.filter((choice) => choice !== "chooseActive")
}

/** 补偿读数：本步之后仍悬着的选择里，只有 `chooseActive` 可以带上（目标已倒时） */
function pendingChoiceOf(choices: readonly string[]): TacticalTraceStep["pendingChoice"] {
  return choices.includes("chooseActive") ? "chooseActive" : "none"
}

// ── 搜索 ──────────────────────────────────────────────────────────────────

/**
 * 我方节点的展开。
 *
 * 顺序铁律：**先查随机 / 牌序 / 选择，再认击杀**——随机致死不能写成确定致死。
 * `depth` 是**本路径已用掉的己方动作数**（跨对手行动权不增加它）。
 *
 * 每一条候选失败只放弃**这一条**（"不能仅因某条失败而错过另一条强制线"），枚举继续。
 */
async function searchOwnNode(
  state: GameState,
  depth: number,
  ctx: SearchContext,
): Promise<SearchResult> {
  if (goalReached(state, ctx)) {
    return { ok: true, evidence: { prefix: [], branches: [] } }
  }
  if (depth >= ctx.budget.maxDepth) return rejectResult(ctx, "no-chain")
  // 双方均已宣布结束 ⇒ 结论落在结束阶段；本模块不证（不是"无线"，是"不在此处证"）
  if (bothEnded(state)) return rejectResult(ctx, "end-phase-unsupported")

  const slate = await slateOfActor(state)
  if (slate.actor !== ctx.ownSide) return rejectResult(ctx, "not-own-turn")
  const useRootActions = depth === 0 && ctx.rootActions !== undefined && !slate.normalized
  const candidates = [...(useRootActions ? ctx.rootActions! : slate.actions)]
  // 保持引擎序（技能在前）但把 declareEnd 挪到最后：它永不致死，早试等于浪费节点
  candidates.sort((a, b) => {
    const rank = (ref: PublicActionRef) => (ref.type === "declareEnd" ? 1 : 0)
    return rank(a) - rank(b) || a.index - b.index
  })

  for (const action of candidates) {
    if (!allowedCandidateAction(ctx.clone, ctx.ownSide, action)) continue
    if (depth > 0 && ctx.restrictFutureHandActions && (action.type === "playCard" || action.type === "elementalTuning")) continue
    // `declareEnd` 自己不造成伤害；只有当它能让"紧随其后的确定性结束阶段"成为链的一环时才
    // 值得试（见 `evaluateEndPhaseOption`）。返回非 null 表示这条线已有结论（证明或硬弃权）。
    if (action.type === "declareEnd") {
      const decided = await evaluateEndPhaseOption(state, depth, ctx, action)
      if (decided !== null) return decided
      continue
    }
    if (!ctx.budget.spendNode()) return rejectResult(ctx, "budget-exhausted")
    const stepped = await stepPublicClone(ctx.clone, action, { state: slate.state })
    if (stepped.status !== "ok" || stepped.state === null) {
      recordReject(ctx, { actor: ctx.ownSide, action }, "engine-error")
      continue
    }
    const next = stepped.state
    // ① 风险闸**必须**在"目标是否已倒"之前：随机/隐藏牌序/会改变结算的选择一律不作数
    if (stepped.hazards.random) {
      recordReject(ctx, { actor: ctx.ownSide, action }, "random-step")
      continue
    }
    if (stepped.hazards.deckOrder) {
      recordReject(ctx, { actor: ctx.ownSide, action }, "deck-order-step")
      continue
    }
    const changing = outcomeChangingChoices(stepped.uncontrolledChoices)
    const reached = goalReached(next, ctx)
    if (changing.length > 0) {
      // 唯一的例外是"本步已达成目标"时的 `chooseActive`（它已在 `changing` 之外），
      // 其余选择即使已经打死也不认——它可能改结算
      recordReject(ctx, { actor: ctx.ownSide, action }, "uncontrolled-choice")
      continue
    }
    const step: ChainStep = {
      actor: ctx.ownSide,
      action,
      state: next,
      depth,
      pendingChoice: pendingChoiceOf(stepped.uncontrolledChoices),
    }
    // ② 风险已过：这时才允许认击杀
    if (reached) {
      return { ok: true, evidence: { prefix: [step], branches: [] } }
    }
    // ③ 目标未倒：本步之后不能有悬空选择，否则后续结算不可知
    if (stepped.uncontrolledChoices.length > 0) {
      recordReject(ctx, { actor: ctx.ownSide, action }, "uncontrolled-choice")
      continue
    }
    if (depth + 1 >= ctx.budget.maxDepth) {
      recordReject(ctx, { actor: ctx.ownSide, action }, "no-chain")
      continue
    }
    const actorAfter = effectiveActorOf(next)
    if (actorAfter === ctx.ownSide) {
      const child = await searchOwnNode(next, depth + 1, ctx)
      if (!child.ok) {
        recordReject(ctx, { actor: ctx.ownSide, action }, child.reason)
        continue
      }
      return {
        ok: true,
        evidence: {
          prefix: [step, ...child.evidence.prefix],
          branches: child.evidence.branches,
        },
      }
    }
    if (actorAfter === ctx.oppSide) {
      const crossed = await crossOpponentWindow(next, depth + 1, ctx)
      if (!crossed.ok) {
        recordReject(ctx, { actor: ctx.ownSide, action }, crossed.reason)
        continue
      }
      return { ok: true, evidence: { prefix: [step], branches: crossed.evidence.branches } }
    }
    // 双方都已宣布结束：这一步之后结论落在结束阶段，本模块不证这一条
    recordReject(ctx, { actor: ctx.ownSide, action }, "end-phase-unsupported")
  }
  return { ok: false, reason: ctx.sawReason ?? "no-chain" }
}

/**
 * 把 `declareEnd` 当成链的一步来评估：**只有对手已经宣布结束**才可能成立。
 *
 * 语义（提案 L118）：`declareEnd` 之后**双方均已宣布结束** ⇒ 引擎紧接着跑结束阶段，中间没有
 * 任何对手行动权。此时若注入的 {@link EndPhaseProjection} 在这一份入口状态上给出确定性结算
 * 并把目标打倒，这条线就是有效斩杀链。
 *
 * 反过来，只要对手**还能行动**（`declaredEnd === false`），我方 `declareEnd` 之后行动权会交给
 * 对手，紧随其后的不是结束阶段 ⇒ 一律不试（这正是提案要求排除的 `ifBothEndNow` 假设）。
 *
 * 返回 `null` = 这条线不可用（已记录原因），调用方继续扫其它候选；返回 `SearchResult` =
 * 已有结论（证明，或必须中断整次搜索的预算耗尽）。
 */
async function evaluateEndPhaseOption(
  state: GameState,
  depth: number,
  ctx: SearchContext,
  action: PublicActionRef,
): Promise<SearchResult | null> {
  // 对手仍可行动 ⇒ 我方 declareEnd 之后不是结束阶段，而是对手的一拍
  if (state.players[ctx.oppSide].declaredEnd !== true) return null
  if (ctx.endPhase === undefined) {
    recordReject(ctx, { actor: ctx.ownSide, action }, "end-phase-unsupported")
    return null
  }
  if (!ctx.budget.spendNode()) return { ok: false, reason: "budget-exhausted" }

  const entry = endPhaseEntryStateOf(state)
  let settlement: EndPhaseSettlement
  try {
    settlement = await ctx.endPhase.settle({
      state: entry,
      ownSide: ctx.ownSide,
      targetId: ctx.targetId,
      targetKind: ctx.targetKind,
    })
  } catch {
    recordReject(ctx, { actor: ctx.ownSide, action }, "engine-error")
    return null
  }
  if (settlement.status !== "settled" || settlement.deadInstanceIds === undefined) {
    // 投影自己说"不可证"⇒ 本模块一律跟着弃权，绝不用它没给出的东西凑结论
    recordReject(ctx, { actor: ctx.ownSide, action }, "end-phase-unsupported")
    return null
  }

  const dead = new Set(settlement.deadInstanceIds)
  const winner = settlement.winner ?? null
  const goalReached = settledGoalReached(entry, ctx, dead, winner)
  if (!goalReached) {
    // 结算跑完了，但目标没倒 ⇒ 这条线只是"结束阶段也没打死"
    recordReject(ctx, { actor: ctx.ownSide, action }, "no-chain")
    return null
  }
  const readout: EndPhaseSettlementReadout = {
    deadInstanceIds: [...settlement.deadInstanceIds],
    winner,
    goalReached,
  }
  return {
    ok: true,
    evidence: {
      prefix: [{ actor: ctx.ownSide, action, state: entry, depth, pendingChoice: "none", settlement: readout }],
      branches: [],
    },
  }
}

/** 结束阶段结算是否达成目标（读 `deadInstanceIds` + `winner`，不读别的） */
function settledGoalReached(
  entry: GameState,
  ctx: SearchContext,
  dead: ReadonlySet<number>,
  winner: 0 | 1 | null,
): boolean {
  if (ctx.targetKind === "team") {
    if (winner === ctx.ownSide) return true
    return entry.players[ctx.oppSide].characters.every((character) => dead.has(character.id))
  }
  return dead.has(ctx.targetId)
}

/**
 * 跨对手行动权的**全覆盖**展开：对手在该节点的全部合法应对都要在克隆上真跑一遍并保留
 * 逐分支实证。
 *
 * 判据（提案 L119）：**只有当每一条合法应对之后我方仍能证明同一个目标被击倒时**才成立。
 * 因此这里对"任一条不可判定"都**整条线弃权**——不能因为别的分支成立就把它当成
 * "对手不会这么走"。
 */
async function crossOpponentWindow(
  state: GameState,
  depth: number,
  ctx: SearchContext,
): Promise<SearchResult> {
  // 手牌身份在公开视图里不可见，一张保命/换人牌就能推翻结论
  if (ctx.opponentHandUnknown) return rejectResult(ctx, "unknown-opponent-hand")
  // 视图认证只到 partial ⇒ 对手的合法应对面不可知，不得宣称"全部应对"
  if (ctx.opponentOptionsPartial) return rejectResult(ctx, "opponent-options-partial")
  const slate = await slateOfActor(state)
  if (slate.actor !== ctx.oppSide) return rejectResult(ctx, "not-own-turn")
  const responses = slate.actions
  if (responses.length === 0) return rejectResult(ctx, "no-chain")
  // 超出分支上限 ⇒ 拒绝（**不抽样**：抽样会把"所有应对"偷换成"部分应对"）
  if (responses.length > ctx.budget.maxBranches) {
    return rejectResult(ctx, "branch-budget-exceeded")
  }
  const branches: BranchEvidence[] = []
  for (const response of responses) {
    // 快速行动会让对手保住行动权（第二拍、第三拍…），有界枚举不再成立。
    // `declareEnd` 是"让过行动权"，即便引擎把它标成快速也不构成额外一拍。
    if (response.fast && response.type !== "declareEnd") {
      return rejectResult(ctx, "opponent-retains-initiative")
    }
    if (!ctx.budget.spendNode()) return rejectResult(ctx, "budget-exhausted")
    const stepped = await stepPublicClone(ctx.clone, response, { state: slate.state })
    ctx.responsesExplored += 1
    if (stepped.status !== "ok" || stepped.state === null) {
      return rejectResult(ctx, "engine-error")
    }
    // 对手应对同样先过风险闸
    if (stepped.hazards.random) return rejectResult(ctx, "random-step")
    if (stepped.hazards.deckOrder) return rejectResult(ctx, "deck-order-step")
    const reached = goalReached(stepped.state, ctx)
    if (outcomeChangingChoices(stepped.uncontrolledChoices).length > 0) {
      return rejectResult(ctx, "uncontrolled-choice")
    }
    if (!reached && stepped.uncontrolledChoices.length > 0) {
      return rejectResult(ctx, "uncontrolled-choice")
    }
    const responseStep: ChainStep = {
      actor: ctx.oppSide,
      action: response,
      state: stepped.state,
      depth,
      pendingChoice: pendingChoiceOf(stepped.uncontrolledChoices),
    }
    if (reached) {
      branches.push({ response: responseStep, evidence: { prefix: [], branches: [] } })
      continue
    }
    const child = await searchOwnNode(stepped.state, depth, ctx)
    if (!child.ok) {
      // 这条应对躲开了击倒：截断类原因原样上报，结论类原因统一记成"可以躲开"。
      // 逐条记录**是哪一条应对躲开的**——否则调用方只知道"能躲"，不知道躲法。
      const escaping =
        child.reason === "no-chain" ||
        child.reason === "dodge-available" ||
        child.reason === "end-phase-unsupported"
      const reason = escaping ? "dodge-available" : child.reason
      recordReject(ctx, { actor: ctx.oppSide, action: response }, reason)
      return rejectResult(ctx, reason)
    }
    branches.push({ response: responseStep, evidence: child.evidence })
  }
  if (branches.length !== responses.length) return rejectResult(ctx, "engine-error")
  return { ok: true, evidence: { prefix: [], branches } }
}

// ── 实证树 → trace / 锁牌 ─────────────────────────────────────────────────

interface Flattened {
  readonly steps: TacticalTraceStep[]
  readonly branches: TacticalTraceBranch[]
  readonly lockedCards: LockedCard[]
  readonly crossed: boolean
  readonly endPhaseUsed: boolean
}

/**
 * 把实证树摊平成**完整、可独立复核**的 trace。
 *
 * 与旧实现的差别：逐层递归 `branches`（旧实现只取 `prefix`，等于把"全覆盖"降级成"共同首步"），
 * 并且锁牌取**全树**并集而不是主干。
 */
function flattenEvidence(evidence: NodeEvidence, ctx: SearchContext): Flattened {
  const steps: TacticalTraceStep[] = []
  const branches: TacticalTraceBranch[] = []
  const lockedCards: LockedCard[] = []
  const seenCards = new Set<number>()
  let counter = 0
  let firstSeen = false

  /** 结束阶段那一步的读数按**结算之后**给（其余步按"本步结算之后"给，口径一致） */
  const readoutOf = (step: ChainStep) => {
    const settlement = step.settlement
    if (settlement === undefined) {
      return {
        targetHpAfter: hpOf(step.state, ctx.oppSide, ctx.targetId),
        targetAliveAfter: !isDead(step.state, ctx.oppSide, ctx.targetId),
        opponentsAliveAfter: opponentsAlive(step.state, ctx.oppSide),
      }
    }
    const dead = new Set(settlement.deadInstanceIds)
    const targetDead = dead.has(ctx.targetId)
    const aliveOpponents = step.state.players[ctx.oppSide].characters.filter(
      (character) => !dead.has(character.id),
    ).length
    return {
      targetHpAfter: targetDead ? 0 : hpOf(step.state, ctx.oppSide, ctx.targetId),
      targetAliveAfter: !targetDead,
      opponentsAliveAfter: aliveOpponents,
    }
  }

  const stepOf = (step: ChainStep, path: string): TacticalTraceStep => {
    const readout = readoutOf(step)
    const trace: TacticalTraceStep = {
      index: counter,
      path,
      actor: step.actor,
      depth: step.depth,
      type: step.action.type,
      definitionId: step.action.definitionId,
      cardId: step.action.cardId,
      fast: step.action.fast,
      targetIds: step.action.targetIds,
      label: formatActionRef(step.action),
      targetHpAfter: readout.targetHpAfter,
      targetAliveAfter: readout.targetAliveAfter,
      opponentsAliveAfter: readout.opponentsAliveAfter,
      pendingChoice: step.pendingChoice,
      ...(step.settlement === undefined ? {} : { endPhaseSettlement: step.settlement }),
    }
    counter += 1
    return trace
  }

  /** 锁牌：链首以外、我方要打出的手牌（全树并集） */
  const collectLock = (step: ChainStep) => {
    if (!firstSeen) {
      // 链首正是执行层要提交的那一步（不打它会先花掉一张牌），不锁
      firstSeen = true
      return
    }
    if (step.actor !== ctx.ownSide) return
    if (step.action.type !== "playCard") return
    const cardId = step.action.cardId
    if (cardId === null || seenCards.has(cardId)) return
    seenCards.add(cardId)
    lockedCards.push({ cardId, defId: step.action.definitionId, reason: "lethal-chain-required" })
  }

  const walk = (node: NodeEvidence, path: string, collectLocks: boolean): {
    steps: TacticalTraceStep[]
    branches: TacticalTraceBranch[]
    crossed: boolean
    endPhaseUsed: boolean
  } => {
    const localSteps: TacticalTraceStep[] = []
    let crossed = false
    let endPhaseUsed = false
    for (let index = 0; index < node.prefix.length; index += 1) {
      const step = node.prefix[index]
      localSteps.push(stepOf(step, `${path}/${index}`))
      if (step.settlement !== undefined) endPhaseUsed = true
      if (collectLocks) collectLock(step)
    }
    const localBranches: TacticalTraceBranch[] = []
    for (let index = 0; index < node.branches.length; index += 1) {
      const branch = node.branches[index]
      const branchPath = `${path}/${index}`
      crossed = true
      // 对手的应对先发生，序号必须排在它之后的我方步之前（trace 的 `index` 是时间序）
      const response = stepOf(branch.response, `${branchPath}/response`)
      const inner = walk(branch.evidence, branchPath, collectLocks)
      if (inner.crossed) crossed = true
      if (inner.endPhaseUsed) endPhaseUsed = true
      localBranches.push({
        path: branchPath,
        response,
        steps: inner.steps,
        ...(inner.branches.length > 0 ? { branches: inner.branches } : {}),
      })
    }
    return { steps: localSteps, branches: localBranches, crossed, endPhaseUsed }
  }

  const root = walk(evidence, "root", true)
  steps.push(...root.steps)
  branches.push(...root.branches)
  return {
    steps,
    branches,
    lockedCards,
    crossed: root.crossed,
    endPhaseUsed: root.endPhaseUsed,
  }
}

// ── 模块一：对外入口 ──────────────────────────────────────────────────────

function emptyTrace(input: {
  status: TacticalSolverTrace["status"]
  budget: TacticalBudget
  reason: TacticalAbstainReason | null
  module?: TacticalSolverTrace["module"]
  targetInstanceId?: number | null
  targetKind?: LethalTargetKind | null
  rejected?: readonly RejectedBranch[]
  endPhase?: TacticalSolverTrace["endPhase"]
  note?: string
}): TacticalSolverTrace {
  return {
    schema: "tactical-solver-trace/1",
    module: input.module ?? "lethal",
    solverVersion: TURN_SOLVER_VERSION,
    status: input.status,
    boundary: null,
    targetInstanceId: input.targetInstanceId ?? null,
    targetKind: input.targetKind ?? null,
    steps: [],
    branches: [],
    responsesExplored: 0,
    nodesSpent: input.budget.nodesSpent,
    maxDepth: input.budget.maxDepth,
    maxNodes: input.budget.maxNodes,
    maxBranches: input.budget.maxBranches,
    budgetExhausted: input.budget.exhausted,
    lockedCards: [],
    endPhase: input.endPhase ?? "excluded",
    reason: input.reason,
    rejected: input.rejected ?? [],
    ...(input.note === undefined ? {} : { note: input.note }),
  }
}

/**
 * 模块一的**详细入口**：不论成功/失败都回传 `nodesSpent`（调用方据此把剩余预算分给产骰等）。
 *
 * 只在 `LethalProof` 时给 `firstAction`；`LethalUnknown` 一律附带闭集 `reason` 与已经跑过的
 * 读数，**绝不**返回"大概能杀"。
 */
export async function computeTacticalLethalDetailed(
  request: LethalRequest,
): Promise<LethalDetailedResult> {
  const { clone, budget } = request
  const ownSide = clone.observation.side
  const oppSide: TacticalSide = ownSide === 0 ? 1 : 0
  const targetKind: LethalTargetKind = request.targetKind ?? "character"
  const unknown = (
    reason: TacticalAbstainReason,
    targetInstanceId: number | null = null,
    responsesExplored = 0,
    rejected: readonly RejectedBranch[] = [],
  ): LethalUnknown => ({
    status: "unknown",
    reason,
    nodesSpent: budget.nodesSpent,
    responsesExplored,
    targetInstanceId,
    trace: emptyTrace({
      status: "unknown",
      budget,
      reason,
      targetInstanceId,
      targetKind,
      rejected,
    }),
  })

  if (clone.observation.winner !== null) return unknown("not-action-phase")
  if (clone.observation.phase !== "action") return unknown("not-action-phase")
  const root = clone.state
  if (bothEnded(root)) return unknown("end-phase-unsupported")
  const actor = effectiveActorOf(root)
  if (actor !== ownSide) return unknown("not-own-turn")
  const targetId = resolveTargetId(root, ownSide, request.targetId)
  if (targetId === null) return unknown("target-not-found")

  const ctx: SearchContext = {
    clone,
    ownSide,
    oppSide,
    targetId,
    targetKind,
    budget,
    restrictFutureHandActions: request.restrictFutureHandActions === true,
    opponentHandUnknown: clone.observation.players[oppSide].handCount > 0,
    opponentOptionsPartial: !!clone.rpcBound || !!clone.restrictedActions || request.certification?.opponentOptions === "partial",
    endPhase: clone.restrictedActions ? undefined : request.endPhase,
    rootActions: request.actions,
    responsesExplored: 0,
    sawReason: null,
    rejected: [],
  }
  if (!budget.spendNode()) return unknown("budget-exhausted", targetId)

  const outcome = await searchOwnNode(root, 0, ctx)
  if (!outcome.ok) {
    return unknown(outcome.reason, targetId, ctx.responsesExplored, ctx.rejected)
  }
  const evidence = outcome.evidence
  const first = evidence.prefix[0]
  if (first === undefined) {
    // 没有己方步就"达成目标"只可能是根节点已满足目标 ⇒ 无可提交的链首
    return unknown("no-chain", targetId, ctx.responsesExplored, ctx.rejected)
  }
  const flattened = flattenEvidence(evidence, ctx)
  const boundary: LethalBoundary = flattened.crossed ? "all_responses_covered" : "forced_window"
  if (boundary === "all_responses_covered" && ctx.responsesExplored === 0) {
    // 声称全覆盖却一条分支都没跑过：实证不足，弃权
    return unknown("dodge-available", targetId, ctx.responsesExplored, ctx.rejected)
  }
  const trace: TacticalSolverTrace = {
    schema: "tactical-solver-trace/1",
    module: "lethal",
    solverVersion: TURN_SOLVER_VERSION,
    status: "proven",
    boundary,
    targetInstanceId: targetId,
    targetKind,
    steps: flattened.steps,
    branches: flattened.branches,
    responsesExplored: ctx.responsesExplored,
    nodesSpent: budget.nodesSpent,
    maxDepth: budget.maxDepth,
    maxNodes: budget.maxNodes,
    maxBranches: budget.maxBranches,
    budgetExhausted: budget.exhausted,
    lockedCards: flattened.lockedCards,
    endPhase: flattened.endPhaseUsed ? "included" : "excluded",
    reason: null,
    rejected: ctx.rejected,
  }
  return {
    status: "proven",
    boundary,
    targetInstanceId: targetId,
    targetKind,
    firstAction: first.action,
    steps: flattened.steps,
    branches: flattened.branches,
    responsesExplored: ctx.responsesExplored,
    lockedCards: flattened.lockedCards,
    nodesSpent: budget.nodesSpent,
    trace,
  }
}

/**
 * 模块一的**最小入口**：证成 ⇒ `LethalProof`，否则 `null`（弃权，不接管动作）。
 * 需要弃权原因/节点花费时用 `computeTacticalLethalDetailed`（判定同源）。
 */
export async function computeTacticalLethal(request: LethalRequest): Promise<LethalProof | null> {
  const result = await computeTacticalLethalDetailed(request)
  return result.status === "proven" ? result : null
}

// ── 模块一的终局方向（供模块二"终局滞后投资校验"消费）──────────────────────

/**
 * 终局判定的两个方向（提案 L132-134 要求模块二**先**拿到"本回合必分胜负"才能拦截延后牌）。
 *
 * - `own-team-terminal`：**我方**本回合确定终结全部剩余敌方角色。等价于
 *   `computeTacticalLethalDetailed({ targetKind: "team" })`——注意它**不是**"击倒某一个"：
 *   单人目标证成不代表 team 终局。
 * - `opponent-forced-team-kill`：**无论如何**我方本回合都确定被对手击倒全部存活角色。
 *
 * 后者要求"己方所有可逃生选择"都被覆盖，因此与前者是**不同的量词方向**：
 * 前者是 ∃（存在我方的强制线），后者是 ∀我方的选择 ∃对手的强制线。见
 * {@link computeOpponentForcedTeamKillDetailed} 的支持面说明。
 */
export type TerminalDirection = "own-team-terminal" | "opponent-forced-team-kill"

export interface TerminalRequest {
  readonly clone: PublicClone
  readonly budget: TacticalBudget
  readonly direction: TerminalDirection
  /** `own-team-terminal` 的锚点（缺省 = 对手出战角色）；team 结论不依赖它是谁 */
  readonly targetId?: number
  readonly actions?: readonly PublicActionRef[]
  readonly certification?: { readonly opponentOptions: "complete" | "partial" }
  /** 透传给 `own-team-terminal` 方向的结束阶段投影（见 {@link EndPhaseProjection}） */
  readonly endPhase?: EndPhaseProjection
}

export interface TerminalVerdict {
  readonly status: "proven" | "unknown"
  readonly direction: TerminalDirection
  readonly reason: TacticalAbstainReason | null
  readonly nodesSpent: number
  readonly trace: TacticalSolverTrace
  /** 仅 `own-team-terminal` 证成时给：执行层应提交的链首 */
  readonly firstAction?: PublicActionRef
  /** 仅 `opponent-forced-team-kill` 证成时给：对手那一拍**
   * （它是**对手**的动作，执行层不得把它当成自己的候选） */
  readonly killingAction?: PublicActionRef
}

/** 我方队伍是否已被全灭（`alive === 0` 或引擎已判负） */
function ownTeamWiped(state: GameState, ownSide: TacticalSide, oppSide: TacticalSide): boolean {
  if (state.winner === oppSide) return true
  return opponentsAlive(state, ownSide) === 0
}

export interface OpponentForcedKillProof {
  readonly status: "proven"
  readonly killingAction: PublicActionRef
  readonly nodesSpent: number
  readonly trace: TacticalSolverTrace
}

export interface OpponentForcedKillUnknown {
  readonly status: "unknown"
  readonly reason: TacticalAbstainReason
  readonly nodesSpent: number
  readonly trace: TacticalSolverTrace
}

/**
 * `opponent-forced-team-kill` 方向：**我方此刻没有任何动作**，对手一拍就能全灭我方。
 *
 * ## 支持面（就这一点，绝不外推）
 *
 * 判据：`effectiveActorOf(root) === 对手`（**对手握着主动权**，我方连"逃生动作"都没有，
 * 所以"覆盖己方所有可逃生选择"是**空虚成立**——逃生集为空集），且对手当前 slate 里存在
 * **一拍**同时满足：① 无随机（`hazards.random`）；② 无隐藏牌序（`hazards.deckOrder`）；
 * ③ 没有推开任何"由某一方做的选择"（含 `chooseActive`）；④ 结算后我方全部存活角色均已
 * 阵亡。
 *
 * ## 明确**不**支持（返回带原因的 `unknown`，绝不猜）
 *
 * - **我方仍握着主动权**（`effectiveActorOf !== 对手`）：此时逃生集非空，必须逐个我方动作
 *   证明"之后对手仍能全灭我方"。这条链上会出现两类本模块无法枚举的节点：其一，我方角色
 *   阵亡时**由我方**选的补位（`chooseActive`，候选集是"我方还活着的角色"，但
 *   `stepPublicClone` 只取 `candidateIds[0]`，不提供枚举）；其二，我方 `declareEnd` 之后
 *   对手可**连续多拍**行动，其拍数不由"≤3 步己方动作"约束。因此该方向一律
 *   `no-opponent-initiative` 弃权——**不是**"我方结束才输"，而是"我方还有动作时不给结论"。
 * - 对手需要**两拍以上**才能全灭我方（每一拍之间我方都会经历补位选择）：
 *   `opponent-forced-kill-unsupported`。
 * - 任何一拍带随机/牌序/选择：见 {@link TacticalAbstainReason}，按各自原因弃权。
 */
export async function computeOpponentForcedTeamKillDetailed(
  request: Omit<TerminalRequest, "direction" | "targetId">,
): Promise<OpponentForcedKillProof | OpponentForcedKillUnknown> {
  const { clone, budget } = request
  const ownSide = clone.observation.side
  const oppSide: TacticalSide = ownSide === 0 ? 1 : 0
  const unknown = (reason: TacticalAbstainReason): OpponentForcedKillUnknown => ({
    status: "unknown",
    reason,
    nodesSpent: budget.nodesSpent,
    trace: emptyTrace({
      status: "unknown",
      module: "opponent-forced-kill",
      budget,
      reason,
      targetKind: "team",
    }),
  })

  if (clone.observation.winner !== null) return unknown("not-action-phase")
  if (clone.observation.phase !== "action") return unknown("not-action-phase")
  const root = clone.state
  if (ownTeamWiped(root, ownSide, oppSide)) return unknown("not-action-phase")
  if (bothEnded(root)) return unknown("end-phase-unsupported")
  // 逃生集为空是"全覆盖"能成立的前提：对手不握主动权时本方向不证
  if (effectiveActorOf(root) !== oppSide) return unknown("no-opponent-initiative")
  // 对手的合法动作面必须被认证（视图不暴露 flag / roundSkillLog，动作表可能多算少算）
  if (clone.rpcBound || request.certification?.opponentOptions !== "complete") return unknown("opponent-options-partial")
  if (!budget.spendNode()) return unknown("budget-exhausted")

  const slate = await slateOfActor(root)
  if (slate.actor !== oppSide) return unknown("not-own-turn")
  // 对手骰色在公开面之外：只有"未知骰色下也一定付得起"的动作才允许进证明
  const opponentDiceCount = clone.observation.players[oppSide].diceCount
  const candidates = [...(request.actions ?? slate.actions)]
  candidates.sort((a, b) => {
    const rank = (ref: PublicActionRef) => (ref.type === "declareEnd" ? 1 : 0)
    return rank(a) - rank(b) || a.index - b.index
  })

  let sawReason: TacticalAbstainReason | null = null
  const note = (reason: TacticalAbstainReason) => {
    sawReason = harderReason(sawReason, reason)
  }
  for (const action of candidates) {
    if (action.type === "declareEnd") continue
    if (!certainlyPayableUnderUnknownDice(action.cost, opponentDiceCount)) {
      // 克隆里的 omni 骰只是"最坏情况"的占位，不能据此认定对手真能付这笔费用
      note("opponent-dice-unknown")
      continue
    }
    if (!budget.spendNode()) return unknown("budget-exhausted")
    const stepped = await stepPublicClone(clone, action, { state: slate.state })
    if (stepped.status !== "ok" || stepped.state === null) {
      note("engine-error")
      continue
    }
    // 风险闸在"全灭"之前：带随机/隐藏牌序的一拍不能当成确定全灭
    if (stepped.hazards.random) {
      note("random-step")
      continue
    }
    if (stepped.hazards.deckOrder) {
      note("deck-order-step")
      continue
    }
    if (stepped.uncontrolledChoices.length > 0) {
      // The terminal state does not certify choices the engine requested before the wipe.
      note("uncontrolled-choice")
      continue
    }
    if (ownTeamWiped(stepped.state, ownSide, oppSide)) {
      const trace: TacticalSolverTrace = {
        schema: "tactical-solver-trace/1",
        module: "opponent-forced-kill",
        solverVersion: TURN_SOLVER_VERSION,
        status: "proven",
        boundary: null,
        targetInstanceId: null,
        targetKind: "team",
        steps: [
          {
            index: 0,
            path: "root/0",
            actor: oppSide,
            depth: 0,
            type: action.type,
            definitionId: action.definitionId,
            cardId: action.cardId,
            fast: action.fast,
            targetIds: action.targetIds,
            label: formatActionRef(action),
            targetHpAfter: hpOf(stepped.state, ownSide, root.players[ownSide].activeCharacterId),
            targetAliveAfter: !ownTeamWiped(stepped.state, ownSide, oppSide),
            opponentsAliveAfter: opponentsAlive(stepped.state, oppSide),
            pendingChoice: pendingChoiceOf(stepped.uncontrolledChoices),
          },
        ],
        branches: [],
        responsesExplored: 0,
        nodesSpent: budget.nodesSpent,
        maxDepth: budget.maxDepth,
        maxNodes: budget.maxNodes,
        maxBranches: budget.maxBranches,
        budgetExhausted: budget.exhausted,
        lockedCards: [],
        endPhase: "excluded",
        reason: null,
        rejected: [],
      }
      return { status: "proven", killingAction: action, nodesSpent: budget.nodesSpent, trace }
    }
    note("opponent-forced-kill-unsupported")
  }
  return unknown(sawReason ?? "opponent-forced-kill-unsupported")
}

/**
 * **终局方向的唯一入口**（模块二"终局滞后投资校验"应当消费它，而不是自己拍脑袋判断）。
 *
 * 只有 `status === "proven"` 才允许据此拦截延后收益牌；`unknown` 必须放行（零误杀原则）。
 */
export async function computeTerminalVerdict(
  request: TerminalRequest,
): Promise<TerminalVerdict> {
  if (request.direction === "opponent-forced-team-kill") {
    const forced = await computeOpponentForcedTeamKillDetailed(request)
    if (forced.status === "proven") {
      return {
        status: "proven",
        direction: request.direction,
        reason: null,
        nodesSpent: forced.nodesSpent,
        trace: forced.trace,
        killingAction: forced.killingAction,
      }
    }
    return {
      status: "unknown",
      direction: request.direction,
      reason: forced.reason,
      nodesSpent: forced.nodesSpent,
      trace: forced.trace,
    }
  }
  const own = await computeTacticalLethalDetailed({
    clone: request.clone,
    budget: request.budget,
    targetKind: "team",
    ...(request.targetId === undefined ? {} : { targetId: request.targetId }),
    ...(request.actions === undefined ? {} : { actions: request.actions }),
    ...(request.certification === undefined ? {} : { certification: request.certification }),
    ...(request.endPhase === undefined ? {} : { endPhase: request.endPhase }),
  })
  if (own.status === "proven") {
    return {
      status: "proven",
      direction: request.direction,
      reason: null,
      nodesSpent: own.nodesSpent,
      trace: own.trace,
      firstAction: own.firstAction,
    }
  }
  return {
    status: "unknown",
    direction: request.direction,
    reason: own.reason,
    nodesSpent: own.nodesSpent,
    trace: own.trace,
  }
}

// ── 未知骰色下的可付性（对手骰色不在公开面里）────────────────────────────

/**
 * `DiceType.Void` 的字面值（"杂色/无色"费用：任何一颗骰都能付）。
 *
 * 写数字而不是枚举成员：本模块顶层被多条管线间接引入，`@gi-tcg/typings` 的枚举在循环初始化
 * 窗口里可能尚未就绪（同类陷阱见 `tactical-public-engine.ts` 的 `TACTICAL_DICE_FACES`）。
 */
const DICE_REQUIREMENT_VOID = 0

/**
 * **未知骰色**前提下，这份费用是否**一定**付得起。
 *
 * ## 为什么需要它
 *
 * 对手骰色不在公开视图里（`PublicPlayer.dice` 对对手恒为 `null`），克隆按 `omni` 补齐——
 * 那是**对对手最有利**的一侧。对"我方 ∃ 必杀"的证明方向这没问题；但对"对手一定能杀我"
 * 这类 **∃ 对手动作**的证明，用合成 omni 就会把"他其实付不起"的动作算成付得起，从而把
 * "未必会输"写成"必输"（对模块二就是**误杀**延后牌）。所以这里只承认在**任意**骰色下都
 * 成立的费用。
 *
 * ## 判据（只留万无一失的那一档）
 *
 * 只接受**纯杂色**费用（每个条目都是 {@link DICE_REQUIREMENT_VOID}）且总数不超过骰子张数：
 * 杂色费用任何一颗骰都能付，因此与骰色无关。零费用（`cost` 为空，例如 `declareEnd`）恒为
 * `true`——这正是"对手随时能宣布结束，把我方带进结束阶段"这条最有用的确定性事实能被证明的
 * 原因。
 *
 * 刻意**不接受**的三档（都在未知骰色下失效，宁缺勿滥）：
 *
 * - **元素费**（`Cryo`…`Dendro`）：需要该色骰或万能骰，未知骰色时无法保证。实测本仓
 *   **146 个角色里没有任何一个技能的费用是纯杂色**，所以这一档拒绝之后，"对手用技能一拍
 *   全灭我方"在本仓实际不可证——这是对的方向，不是保守过头。
 * - **同色费**（`Aligned` 与 `Omni` 在本仓同为字面值 8）：`@gi-tcg/utils` 的 `checkDice`
 *   要求所选骰**全部同色**（或只多一颗万能骰）。n 颗未知颜色的骰子里，同一色的最大重数只
 *   保证 ⌈n/7⌉ 颗（鸽巢），所以只有 `count ≤ ⌈diceCount/7⌉` 才一定付得起。本函数选择整档
 *   拒绝，避免把这条不等式写进判定路径再引入边界错误。
 * - **能量费**（`Energy` = 9）：不消耗骰子，但要求充能满足。充能虽是公开读数，本函数不做
 *   能量检查，故一律拒绝。
 */
export function certainlyPayableUnderUnknownDice(
  cost: readonly PublicDiceCostEntry[],
  diceCount: number,
): boolean {
  let total = 0
  for (const entry of cost) {
    if (entry.count <= 0) continue
    if (entry.type !== DICE_REQUIREMENT_VOID) return false
    total += entry.count
  }
  return total <= diceCount
}

// ── 强制败局（在我方真实 action 请求时刻可用）─────────────────────────────

/**
 * `computeForcedLoss` 的**认证**：调用方必须显式声明下面两件事，缺一条就弃权。
 *
 * 为什么必须由调用方声明：本模块只拿得到一份**公开克隆**，它无法判断"克隆里的候选面是否
 * 等于真实 RPC 的候选面"（例如视图不暴露 `roundSkillLog` / `canPlunging`，依赖它们的技能
 * 可能被错判为可用或不可用）。而"我方**所有**动作都会输"是全称量化，少算一个动作就是伪证，
 * 所以这一条不许猜。
 */
export interface ForcedLossCertification {
  /** 我方候选面完整：手牌、费用、调和、`declareEnd`、迟效牌本身都已枚举且与真实 RPC 一致 */
  readonly ownActionsComplete: boolean
  /**
   * 对手候选面完整：视图不暴露的 flag / 技能使用记录等已知，动作表可信。
   *
   * **只在"对手还没宣布结束"时才必须是 `true`**：那时我方每条线路之后要靠"对手会怎么打"
   * 作证，动作面被报 partial 就可能多算或漏算对手的应对。对手**已经**宣布结束时，它只能让过
   * 权（我方出招后行动权直接回到我方），本模块一条分支都不消费对手动作，因此这条认证对它
   * 没有意义，可以给 `false`。
   */
  readonly opponentOptionsComplete: boolean
}

export interface ForcedLossRequest {
  readonly clone: PublicClone
  /** 单一预算（与斩杀/产骰/早结束共用；本模块不新建、不重置） */
  readonly budget: TacticalBudget
  readonly certification: ForcedLossCertification
  /**
   * 真实根 RPC 上我方**全部**合法动作（执行层已枚举；VALID-only）。缺省 = 求解器自己枚举。
   * 传入时求解器只按描述匹配，不信任下标。
   */
  readonly actions?: readonly PublicActionRef[]
  /** 认证的确定性结束阶段投影（"对手宣布结束后我方才被结算打死"那条线需要它） */
  readonly endPhase?: EndPhaseProjection
}

/** 一条"我方这个动作之后必然输"的实证 */
export interface ForcedLossBranch {
  /** 我方在根 RPC 的这个动作（在克隆上真跑过） */
  readonly action: TacticalTraceStep
  /**
   * 该动作之后"我方为什么输"：
   * - `opponent-one-step-wipe`：对手一拍（费用在未知骰色下也一定付得起）全灭我方；
   * - `end-phase-settlement`：我方这个动作（`declareEnd`，且对手已结束）让双方结束 ⇒ 由认证
   *   投影结算全灭我方；
   * - `own-team-already-wiped`：这个动作自己就把我方打到全灭（自伤类）。
   *
   * 注意：**不**存在"对手宣布结束替我结束回合"这一档——我方还能行动时，对手宣布结束只是把
   * 行动权交回给我方，不是结束阶段（见 `opponentCertainWipe` 的说明）。
   */
  readonly outcome:
    | "opponent-one-step-wipe"
    | "end-phase-settlement"
    | "own-team-already-wiped"
  /** 对手那一拍（`opponent-one-step-wipe` 时给） */
  readonly opponentAction?: TacticalTraceStep
  /** 结束阶段结算读数（`end-phase-settlement` 时给） */
  readonly settlement?: EndPhaseSettlementReadout
  /** 该分支走完后我方存活人数（恒 0） */
  readonly ownAliveAfter: number
}

export interface ForcedLossProof {
  readonly status: "proven"
  /** 我方**每一个**合法根动作各一条（长度 = 根动作数） */
  readonly branches: readonly ForcedLossBranch[]
  readonly nodesSpent: number
  /**
   * 实际展开到的最深己方动作序号（0 = 只用了根动作）。恒满足
   * `depthReached + 1 <= budget.maxDepth`——即一条路径上最多 `maxDepth` 步己方动作，
   * 与模块一的"≤3 步己方动作"同一个口径。
   */
  readonly depthReached: number
  readonly trace: TacticalSolverTrace
}

export interface ForcedLossUnknown {
  readonly status: "unknown"
  readonly reason: TacticalAbstainReason
  readonly nodesSpent: number
  readonly trace: TacticalSolverTrace
}

export type ForcedLossResult = ForcedLossProof | ForcedLossUnknown

interface ForcedLossContext {
  readonly clone: PublicClone
  readonly ownSide: TacticalSide
  readonly oppSide: TacticalSide
  readonly budget: TacticalBudget
  readonly certification: ForcedLossCertification
  readonly endPhase: EndPhaseProjection | undefined
  readonly rejected: RejectedBranch[]
  sawReason: TacticalAbstainReason | null
  /** 实际展开到的最深己方动作序号（0 = 只用了根动作；审计用） */
  depthReached: number
}

/** 我方是否已被全灭 */
function lostAlready(state: GameState, ctx: ForcedLossContext): boolean {
  return ownTeamWiped(state, ctx.ownSide, ctx.oppSide)
}

/** 我方是否已经赢下（任何一侧赢都说明"不是必输"） */
function wonAlready(state: GameState, ctx: ForcedLossContext): boolean {
  return state.winner === ctx.ownSide
}

/** 结算读数是否等于"我方全灭" */
function settlementIsOurLoss(
  entry: GameState,
  ctx: ForcedLossContext,
  settlement: EndPhaseSettlement,
): boolean {
  if (settlement.winner === ctx.oppSide) return true
  if (settlement.winner === ctx.ownSide) return false
  const dead = new Set(settlement.deadInstanceIds ?? [])
  return entry.players[ctx.ownSide].characters.every((character) => dead.has(character.id))
}

/** 在"双方均已宣布结束"的状态上跑认证投影，判定我方是否全灭 */
async function settledOurLoss(
  state: GameState,
  ctx: ForcedLossContext,
): Promise<
  | { ok: true; readout: EndPhaseSettlementReadout }
  | { ok: false; reason: TacticalAbstainReason }
> {
  if (ctx.endPhase === undefined) return { ok: false, reason: "end-phase-unsupported" }
  const entry = endPhaseEntryStateOf(state)
  let settlement: EndPhaseSettlement
  try {
    settlement = await ctx.endPhase.settle({
      state: entry,
      ownSide: ctx.ownSide,
      targetId: entry.players[ctx.oppSide].activeCharacterId,
      targetKind: "team",
    })
  } catch {
    return { ok: false, reason: "engine-error" }
  }
  if (settlement.status !== "settled" || settlement.deadInstanceIds === undefined) {
    return { ok: false, reason: "end-phase-unsupported" }
  }
  const readout: EndPhaseSettlementReadout = {
    deadInstanceIds: [...settlement.deadInstanceIds],
    winner: settlement.winner ?? null,
    goalReached: settlementIsOurLoss(entry, ctx, settlement),
  }
  if (!readout.goalReached) return { ok: false, reason: "end-result-not-loss" }
  return { ok: true, readout }
}

/**
 * 对手是否**一定能**在这个节点全灭我方（∃ 对手动作）。
 *
 * 只承认两类确定线：
 * 1. **一拍全灭**：费用在未知骰色下一定付得起（{@link certainlyPayableUnderUnknownDice}）、
 *    无随机/牌序/选择，且结算后我方存活 0；
 * 2. **宣布结束 ⇒ 双方结束 ⇒ 认证投影结算全灭我方**：`declareEnd` 零费用，永远付得起，
 *    因此这条线只要投影给出"我方全灭"就成立。
 *
 * 两条都不成立 ⇒ 弃权（`opponent-wipe-unproven` / `opponent-dice-unknown` / 其它）。
 */
async function opponentCertainWipe(
  state: GameState,
  ctx: ForcedLossContext,
): Promise<
  | {
      ok: true
      outcome: ForcedLossBranch["outcome"]
      opponentAction?: TacticalTraceStep
      settlement?: EndPhaseSettlementReadout
    }
  | { ok: false; reason: TacticalAbstainReason }
> {
  // 纵深防御：本函数把对手的合法动作当作证据。调用方已按"对手是否已结束"放过一次，
  // 这里再查一次，保证"用对手动作作证"这条路径永远伴随完整认证。
  if (!ctx.certification.opponentOptionsComplete) return { ok: false, reason: "opponent-options-partial" }
  const slate = await slateOfActor(state)
  if (slate.actor !== ctx.oppSide) return { ok: false, reason: "not-action-phase" }
  const diceCount = ctx.clone.observation.players[ctx.oppSide].diceCount
  let sawUnpayable = false

  for (const action of slate.actions) {
    if (action.type === "declareEnd") continue
    if (!certainlyPayableUnderUnknownDice(action.cost, diceCount)) {
      // 可能存在"能全灭我方"的动作，但它的费用依赖未知骰色 ⇒ 不能据此判我方必输
      sawUnpayable = true
      continue
    }
    if (!ctx.budget.spendNode()) return { ok: false, reason: "budget-exhausted" }
    const stepped = await stepPublicClone(ctx.clone, action, { state: slate.state })
    if (stepped.status !== "ok" || stepped.state === null) continue
    if (stepped.hazards.random) continue
    if (stepped.hazards.deckOrder) continue
    if (stepped.uncontrolledChoices.length > 0) continue
    if (!lostAlready(stepped.state, ctx)) continue
    return {
      ok: true,
      outcome: "opponent-one-step-wipe",
      opponentAction: forcedLossTraceStep(
        ctx.oppSide,
        action,
        stepped.state,
        ctx,
        state,
        "opponent",
        0,
      ),
    }
  }

  // 说明：**不**把"对手宣布结束 ⇒ 双方结束"当成对手的杀法。我方还能行动时，对手宣布结束只是
  // 把行动权交回给我方（实测 `effectiveActorOf` 变回我方），根本不是结束阶段；用它去跑结算是
  // 拿一个不会发生的结算当证据。结束阶段这条线只由**我方** `declareEnd`（且对手已结束）触发。
  return { ok: false, reason: sawUnpayable ? "opponent-dice-unknown" : "opponent-wipe-unproven" }
}

/** 强制败局分支里的一步归因（读我方视角的 HP/存活数） */
function forcedLossTraceStep(
  actor: TacticalSide,
  action: PublicActionRef,
  after: GameState,
  ctx: ForcedLossContext,
  before: GameState,
  path: string,
  depth: number,
): TacticalTraceStep {
  return {
    index: 0,
    path,
    actor,
    depth,
    type: action.type,
    definitionId: action.definitionId,
    cardId: action.cardId,
    fast: action.fast,
    targetIds: action.targetIds,
    label: formatActionRef(action),
    targetHpAfter: hpOf(after, ctx.ownSide, before.players[ctx.ownSide].activeCharacterId),
    targetAliveAfter: opponentsAlive(after, ctx.ownSide) > 0,
    opponentsAliveAfter: opponentsAlive(after, ctx.oppSide),
    pendingChoice: "none",
  }
}

/**
 * **强制败局**（提案 L133-134 的"无论如何均确定被对手本回合强制击倒全部存活角色"）。
 *
 * 与我旧的 `computeOpponentForcedTeamKillDetailed` 的关键差别：那个方向要求**对手此刻握着
 * 主动权**，因此在真实 RPC 时刻（我方行动）永远用不上。本函数在**我方行动时刻**工作，
 * 做的是对**我方选择的全称量化**：
 *
 * > 我方在根 RPC 的**每一个**合法动作（含迟效牌本身、免费调和、`declareEnd`）走完之后，
 * > 对手都能**确定地**一步全灭我方（一拍全灭，或宣布结束把我方带进确定结算）。
 *
 * 任一条我方线路做不到 ⇒ 整体 `unknown`（不给结论）。约束：
 *
 * - 我方动作必须**全部**可枚举且逐个真跑；任何一个动作被引擎拒绝、或带随机/牌序/选择
 *   ⇒ `unknown`（少算一个我方动作就是伪证）；
 * - 对手的杀法必须**在未知骰色下也付得起**，绝不拿合成的 omni 骰当作"他能付"；
 * - 对手用时序**长于一拍**的手段（我方阵亡补位后的连拍）不在支持面内 ⇒ `unknown`；
 * - 双方都已结束（我方 `declareEnd` 那条线）时必须由注入的认证投影给出"我方全灭"，否则
 *   `end-phase-unsupported`；
 * - 认证：`ownActionsComplete` 恒为必需；`opponentOptionsComplete` **只在对手尚未宣布结束时**
 *   必需（对手已结束时本模块不消费任何对手动作，见 {@link ForcedLossCertification}）；
 * - 深度：一条路径上最多 `maxDepth` 步己方动作；用尽仍不足以下结论时报 `depth-exhausted`，
 *  实际深度记在 {@link ForcedLossProof.depthReached}；
 * - 快速动作（调和/快牌）之后行动权仍在我方 ⇒ 对**后续我方全部动作**继续做全称量化
 *   （受 `maxDepth` 与共享预算约束），任一条后续能活就整体 `unknown`。
 *
 * 预算：每次在克隆上跑引擎记 1 节点，与斩杀/产骰**共用**同一个 {@link TacticalBudget}。
 */
export async function computeForcedLoss(request: ForcedLossRequest): Promise<ForcedLossResult> {
  const { clone, budget } = request
  const ownSide = clone.observation.side
  const oppSide: TacticalSide = ownSide === 0 ? 1 : 0
  const ctx: ForcedLossContext = {
    clone,
    ownSide,
    oppSide,
    budget,
    certification: request.certification,
    endPhase: request.endPhase,
    rejected: [],
    sawReason: null,
    depthReached: 0,
  }
  const unknown = (reason: TacticalAbstainReason): ForcedLossUnknown => ({
    status: "unknown",
    reason,
    nodesSpent: budget.nodesSpent,
    trace: emptyTrace({
      status: "unknown",
      module: "forced-loss",
      budget,
      reason,
      targetKind: "team",
      rejected: ctx.rejected,
    }),
  })

  if (clone.restrictedActions || !request.certification.ownActionsComplete) return unknown("own-actions-unverified")
  // 对手**还没**宣布结束时，"我方的某条线路之后对手会怎么做"只能落在对手的动作面上，
  // 而视图可能把那个面报成 partial ⇒ 拒。对手已宣布结束时，本模块在每条分支上**都不消费
  // 任何对手动作**（它只能让过权或不动作），因此不要求对手动作面。
  const opponentAlreadyEnded = clone.state.players[oppSide].declaredEnd
  if ((clone.rpcBound || !request.certification.opponentOptionsComplete) && !opponentAlreadyEnded) {
    return unknown("opponent-options-partial")
  }
  if (clone.observation.winner !== null) return unknown("not-action-phase")
  if (clone.observation.phase !== "action") return unknown("not-action-phase")
  const root = clone.state
  // 这一层服务的是"我方此刻要出牌"的 RPC：不是我方行动就没有意义
  if (bothEnded(root)) return unknown("end-phase-unsupported")
  if (effectiveActorOf(root) !== ownSide) return unknown("not-action-phase")
  if (lostAlready(root, ctx)) return unknown("not-action-phase")
  if (!budget.spendNode()) return unknown("budget-exhausted")

  const slate = await slateOfActor(root)
  if (slate.actor !== ownSide) return unknown("not-action-phase")
  const actions = [...(request.actions ?? slate.actions)]
  if (actions.length === 0) return unknown("own-actions-unverified")

  const branches: ForcedLossBranch[] = []
  for (const action of actions) {
    const branch = await forcedLossBranchOf(root, slate.state, action, ctx)
    if (branch === null) return unknown(ctx.sawReason ?? "opponent-wipe-unproven")
    branches.push(branch)
  }

  const trace: TacticalSolverTrace = {
    schema: "tactical-solver-trace/1",
    module: "forced-loss",
    solverVersion: TURN_SOLVER_VERSION,
    status: "proven",
    boundary: null,
    targetInstanceId: null,
    targetKind: "team",
    steps: branches.map((branch) => branch.action),
    branches: [],
    responsesExplored: 0,
    nodesSpent: budget.nodesSpent,
    maxDepth: budget.maxDepth,
    maxNodes: budget.maxNodes,
    maxBranches: budget.maxBranches,
    budgetExhausted: budget.exhausted,
    lockedCards: [],
    endPhase: branches.some((branch) => branch.settlement !== undefined) ? "included" : "excluded",
    reason: null,
    rejected: ctx.rejected,
  }
  return {
    status: "proven",
    branches,
    nodesSpent: budget.nodesSpent,
    depthReached: ctx.depthReached,
    trace,
  }
}

/** 评估"我方走这个动作之后是否必输"；`null` = 无法证明（原因已记进 ctx） */
async function forcedLossBranchOf(
  root: GameState,
  slateState: GameState,
  action: PublicActionRef,
  ctx: ForcedLossContext,
  depth = 0,
): Promise<ForcedLossBranch | null> {
  const fail = (reason: TacticalAbstainReason): null => {
    ctx.sawReason = harderReason(ctx.sawReason, reason)
    if (ctx.rejected.length < MAX_REJECTED) {
      ctx.rejected.push({ actor: ctx.ownSide, label: formatActionRef(action), reason })
    }
    return null
  }
  // `declareEnd` 不跑引擎：它的效果只有 flag 翻转 + switchTurn（`core/src/game.ts` L913-932），
  // 之后引擎会立刻跑完结束阶段**并进入下一轮掷骰**——那会消费随机数，让本步被误判成
  // `random-step`。这里按 core 的实际写法重建"结束阶段入口状态"（同一重建在
  // `endPhaseEntryStateOf` 上已与真引擎逐字段对账过）。
  if (action.type === "declareEnd") {
    if (depth > ctx.depthReached) ctx.depthReached = depth
    // 只有对手**已经**宣布结束时，我方 declareEnd 才立刻让双方结束 ⇒ 紧接着就是结束阶段。
    // 对手还能行动时，它的胜任"结束"是它自己的选择，本模块不替它假设（那就是 ifBothEndNow）。
    if (slateState.players[ctx.oppSide].declaredEnd !== true) return fail("end-phase-unsupported")
    if (!ctx.budget.spendNode()) return fail("budget-exhausted")
    const entry = endPhaseEntryStateOf(slateState)
    const settled = await settledOurLoss(entry, ctx)
    if (!settled.ok) return fail(settled.reason)
    const step = forcedLossTraceStep(ctx.ownSide, action, entry, ctx, root, "root", depth)
    return {
      action: { ...step, targetAliveAfter: false },
      outcome: "end-phase-settlement",
      settlement: settled.readout,
      ownAliveAfter: 0,
    }
  }
  if (depth > ctx.depthReached) ctx.depthReached = depth
  if (!ctx.budget.spendNode()) return fail("budget-exhausted")
  const stepped = await stepPublicClone(ctx.clone, action, { state: slateState })
  if (stepped.status !== "ok" || stepped.state === null) return fail("engine-error")
  if (stepped.hazards.random) return fail("random-step")
  if (stepped.hazards.deckOrder) return fail("deck-order-step")
  if (stepped.uncontrolledChoices.length > 0) return fail("uncontrolled-choice")
  const next = stepped.state
  const step = forcedLossTraceStep(ctx.ownSide, action, next, ctx, root, "root", depth)

  // 我方自己就赢了 ⇒ 不是必输
  if (wonAlready(next, ctx)) return fail("own-win-available")
  if (lostAlready(next, ctx)) {
    // 极端情况：我方动作本身把自己打空（自伤/反噬）⇒ 这条线确实输了
    return { action: step, outcome: "own-team-already-wiped", ownAliveAfter: 0 }
  }
  // 双方均已结束 ⇒ 直接进结束阶段（我方 declareEnd 那条线）
  if (bothEnded(next)) {
    const settled = await settledOurLoss(next, ctx)
    if (!settled.ok) return fail(settled.reason)
    return {
      action: step,
      outcome: "end-phase-settlement",
      settlement: settled.readout,
      ownAliveAfter: 0,
    }
  }
  const actorAfter = effectiveActorOf(next)
  if (actorAfter === ctx.oppSide) {
    const wipe = await opponentCertainWipe(next, ctx)
    if (!wipe.ok) return fail(wipe.reason)
    return {
      action: step,
      outcome: wipe.outcome,
      ...(wipe.opponentAction === undefined ? {} : { opponentAction: wipe.opponentAction }),
      ...(wipe.settlement === undefined ? {} : { settlement: wipe.settlement }),
      ownAliveAfter: 0,
    }
  }
  if (actorAfter === ctx.ownSide) {
    // 快速动作（调和/快牌）：行动权仍在我方 ⇒ 对后续我方选择继续做全称量化
    // 深度上限：本路径再用一步己方动作就会超过 `maxDepth` ⇒ 证不了"我方所有选择都会输"
    if (depth + 1 >= ctx.budget.maxDepth) return fail("depth-exhausted")
    const slate = await slateOfActor(next)
    if (slate.actor !== ctx.ownSide) return fail("not-action-phase")
    const inner: ForcedLossBranch[] = []
    for (const followUp of slate.actions) {
      const nested = await forcedLossBranchOf(next, slate.state, followUp, ctx, depth + 1)
      if (nested === null) return null
      inner.push(nested)
    }
    // 后续**每一个**动作都输 ⇒ 这条快速动作也输；用第一个后续的结论作代表
    const representative = inner[0]
    return {
      action: step,
      outcome: representative?.outcome ?? "opponent-wipe-unproven",
      ...(representative?.opponentAction === undefined
        ? {}
        : { opponentAction: representative.opponentAction }),
      ...(representative?.settlement === undefined
        ? {}
        : { settlement: representative.settlement }),
      ownAliveAfter: 0,
    }
  }
  return fail("opponent-wipe-unproven")
}

// ── 模块二：产骰三态聚合（枚举与影子求值由调用方注入）─────────────────────

/** 影子求值对某一骰色结果的判定（执行层提供；**禁止**在回调里再调求解器） */
export type ShadowBeatVerdict =
  /** 计划下一拍会消费这批骰子（有合法 planned 动作付得起） */
  | { readonly kind: "consume" }
  /** 计划下一拍直接结束（或无任何可消费动作） */
  | { readonly kind: "declareEnd" }
  /** 计划无法预判（缺上下文 / 影子求值弃权） */
  | { readonly kind: "unknown"; readonly reason?: string }

export interface DiceProductionAggregateInput {
  /** 每一种骰色结果（由 `enumerateDiceProductions` 枚举；最坏情况聚合在这里展开） */
  readonly outcomes: readonly { readonly key: string }[]
  /** 对某一种骰色结果做影子求值（每种结果只问一次） */
  readonly shadowOf: (outcomeIndex: number) => Promise<ShadowBeatVerdict> | ShadowBeatVerdict
  /** 单一预算（与斩杀共用；本模块不新建） */
  readonly budget: TacticalBudget
}

export interface DiceProductionAggregate {
  readonly status: "block" | "allow" | "abstain"
  readonly outcomes: number
  readonly consumed: number
  readonly ended: number
  readonly unknown: number
  readonly nodesSpent: number
  readonly reason:
    | "all-outcomes-end"
    | "all-outcomes-consume"
    | "mixed-outcomes"
    | "unknown-outcome"
    | "budget-exhausted"
  readonly trace: TacticalSolverTrace
}

/**
 * 模块二的三态聚合。
 *
 * - **block**：**每一个**可能骰色下计划下一拍都只会结束（或完全无可消费动作）；
 * - **allow**：**每一个**可能骰色下都能由 planned 动作消费；
 * - **abstain**：其余一切（含任一结果不可预判、或预算耗尽）——默认弃权，不阻断原规则。
 */
export async function aggregateDiceProduction(
  input: DiceProductionAggregateInput,
): Promise<DiceProductionAggregate> {
  const { budget } = input
  let consumed = 0
  let ended = 0
  let unknownCount = 0
  for (let index = 0; index < input.outcomes.length; index += 1) {
    if (!budget.spendNode()) {
      const status = "abstain" as const
      return {
        status,
        outcomes: input.outcomes.length,
        consumed,
        ended,
        unknown: unknownCount,
        nodesSpent: budget.nodesSpent,
        reason: "budget-exhausted",
        trace: emptyTrace({
          status,
          module: "dice-production",
          budget,
          reason: null,
          note: "budget-exhausted",
        }),
      }
    }
    const verdict = await input.shadowOf(index)
    if (verdict.kind === "consume") consumed += 1
    else if (verdict.kind === "declareEnd") ended += 1
    else unknownCount += 1
  }
  const status: DiceProductionAggregate["status"] =
    unknownCount > 0
      ? "abstain"
      : ended === input.outcomes.length
        ? "block"
        : consumed === input.outcomes.length
          ? "allow"
          : "abstain"
  const reason: DiceProductionAggregate["reason"] =
    status === "block"
      ? "all-outcomes-end"
      : status === "allow"
        ? "all-outcomes-consume"
        : unknownCount > 0
          ? "unknown-outcome"
          : "mixed-outcomes"
  const trace: TacticalSolverTrace = {
    schema: "tactical-solver-trace/1",
    module: "dice-production",
    solverVersion: TURN_SOLVER_VERSION,
    status,
    boundary: null,
    targetInstanceId: null,
    targetKind: null,
    steps: [],
    branches: [],
    responsesExplored: 0,
    nodesSpent: budget.nodesSpent,
    maxDepth: budget.maxDepth,
    maxNodes: budget.maxNodes,
    maxBranches: budget.maxBranches,
    budgetExhausted: budget.exhausted,
    lockedCards: [],
    endPhase: "excluded",
    reason: null,
    rejected: [],
    note: reason,
  }
  return {
    status,
    outcomes: input.outcomes.length,
    consumed,
    ended,
    unknown: unknownCount,
    nodesSpent: budget.nodesSpent,
    reason,
    trace,
  }
}

// ── 模块三：抢先手提前结束（只消费本拍 verdict）───────────────────────────

/**
 * `stepIntent` 的返回值子集。**早结束判定只读这里**：`verdict.id` 是刚达成目标的那条意图，
 * 而同拍的多入口恢复阶段可能已经把 `slot.currentIntentId` 切到新意图（甚至清空）。
 */
export interface IntentStepVerdictLike {
  readonly id: string
  readonly verdict: "success" | "failed" | "pending" | string
  /** 该意图来源层（General / Single / Composite…），用于按层查标志 */
  readonly layer?: string
}

export interface EarlyEndRequest {
  /** 本拍 `stepIntent` 返回值（`null` ⇒ 本拍没有意图结论，直接弃权） */
  readonly verdict: IntentStepVerdictLike | null
  /** 按「意图 id + 来源层」检索 `allowEarlyEndForInitiative`；未知 ⇒ `undefined`（弃权） */
  readonly allowEarlyEndOf: (intentId: string, layer: string | undefined) => boolean | undefined
  readonly opponentDeclaredEnd: boolean
  /** 影子求值：后续规则是否只剩低优先级填充 */
  readonly shadowNextBeat: ShadowBeatVerdict
  /** 本拍求解器的斩杀结论（有 ⇒ 绝不早结束） */
  readonly hasLethalProof: boolean
  readonly budget: TacticalBudget
}

export interface EarlyEndDecision {
  readonly status: "commit" | "abstain"
  /** 被消费的意图 id（= `verdict.id`，不是当前槽位） */
  readonly consumedIntentId: string | null
  readonly reason:
    | "intent-success-allows-early-end"
    | "no-verdict"
    | "intent-not-success"
    | "flag-absent"
    | "opponent-already-ended"
    | "lethal-available"
    | "shadow-consumes"
    | "shadow-unknown"
  readonly trace: TacticalSolverTrace
}

/**
 * 模块三：抢先手提前结束。五个条件同时成立才 `commit`：
 * ① 本拍 `verdict.verdict === "success"`（用 `verdict.id`，不看槽位）；② 该意图
 * `allowEarlyEndForInitiative === true`；③ `!opponentDeclaredEnd`；④ 影子求值判定后续只剩
 * 低优先级填充；⑤ 本拍没有斩杀证明。
 */
export function decideEarlyEndForInitiative(request: EarlyEndRequest): EarlyEndDecision {
  const { budget } = request
  const decide = (
    status: EarlyEndDecision["status"],
    consumedIntentId: string | null,
    reason: EarlyEndDecision["reason"],
  ): EarlyEndDecision => ({
    status,
    consumedIntentId,
    reason,
    trace: emptyTrace({
      status: status === "commit" ? "commit" : "abstain",
      module: "early-end",
      budget,
      reason: null,
      note: reason,
    }),
  })
  const verdict = request.verdict
  if (verdict === null) return decide("abstain", null, "no-verdict")
  if (verdict.verdict !== "success") return decide("abstain", verdict.id, "intent-not-success")
  if (request.allowEarlyEndOf(verdict.id, verdict.layer) !== true) {
    return decide("abstain", verdict.id, "flag-absent")
  }
  if (request.opponentDeclaredEnd) return decide("abstain", verdict.id, "opponent-already-ended")
  if (request.hasLethalProof) return decide("abstain", verdict.id, "lethal-available")
  if (request.shadowNextBeat.kind === "consume") return decide("abstain", verdict.id, "shadow-consumes")
  if (request.shadowNextBeat.kind === "unknown") return decide("abstain", verdict.id, "shadow-unknown")
  return decide("commit", verdict.id, "intent-success-allows-early-end")
}

// ── 自检 ──────────────────────────────────────────────────────────────────

/** 提案硬边界：≤3 步己方动作 / ≤64 节点；单节点分支 ≤8（配置面见 `TURN_SOLVER_LIMITS`） */
export const TACTICAL_SOLVER_HARD_LIMITS = {
  maxDepth: TURN_SOLVER_LIMITS.maxDepth.max,
  maxNodes: TURN_SOLVER_LIMITS.maxNodes.max,
  maxBranches: TURN_SOLVER_LIMITS.maxBranches.max,
} as const

/** 该预算是否落在提案硬边界内（整合前自检口） */
export function tacticalBudgetWithinHardLimits(budget: TacticalBudget): boolean {
  return (
    budget.maxDepth >= TURN_SOLVER_LIMITS.maxDepth.min &&
    budget.maxDepth <= TURN_SOLVER_LIMITS.maxDepth.max &&
    budget.maxNodes >= TURN_SOLVER_LIMITS.maxNodes.min &&
    budget.maxNodes <= TURN_SOLVER_LIMITS.maxNodes.max &&
    budget.maxBranches >= TURN_SOLVER_LIMITS.maxBranches.min &&
    budget.maxBranches <= TURN_SOLVER_LIMITS.maxBranches.max
  )
}
