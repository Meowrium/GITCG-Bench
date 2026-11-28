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
 * cf-simulate — 反事实推演的**纯函数层**（aligned pair + 动作干预 → `CfOutcome`）。
 *
 * 来源：反事实探针方案 §2（docs/records/proposed/testing/2026-09-19-counterfactual-inference-eval-plan.md
 * 「共享机械地基」）与能力阶梯 §4.8 的 ② 号机器件（docs/records/proposed/testing/2026-09-21-causal-capability-ladder.md）。
 * 本文件只做**机械地基**：给定一个已对齐的决策点（pair）与一个动作干预，答"这一步能不能执行、
 * 执行后引擎事实变成什么"。不生成题目、不判分、不接 LLM——那是 `plan:cf-probe`（C2）的事。
 *
 * ## 引擎分叉（唯一的"不纯"之处，但不含随机性与 oracle）
 *
 * `new Game(state)` + `SimAdapter.step(state, actionIndex, actions)`：动作阶段骰子已落定，
 * 给定状态下走一步替代动作是**确定性**的（同 state / 同 actionIndex / 同代码版本 ⇒ 同 mutation 流，
 * 逐字节可复跑）。全过程零 LLM、零 oracle：不读 `plan_eval*.json`，不碰 ISMCTS/NN 回算产物。
 * 输入 `state` 只在 `Game` 构造处被读取；引擎以 immer 分叉，**本模块不修改任何传入对象**。
 *
 * ## 可行性先行（Q5 的机械答案）
 *
 * 干预目标先解析成候选，再判 `validity === VALID`：
 * - 候选集里找不到目标（下标越界 / 卡不在手 / 技能不属于该角色 / 决策点无候选）⇒ `reason: "no-target"`；
 * - 目标在候选集里但 `validity !== VALID`（费用不足 `NO_DICE` / 充能不足 `NO_ENERGY` / …）⇒ `reason: "invalid"`。
 * 两者都**不模拟**：`deltas` / `postState` 为 `null`，**不得**读作"零差异"。
 *
 * 候选集有两种口径（`CfIntervention.slate`）：
 * - `"valid"`（缺省）= `engine.legalActions(state)`，即 `SimAdapter` 的 VALID-only 集；
 * - `"full"` = 引擎完整动作表（含 `NO_DICE` / `NO_ENERGY` 等不可行条目，=`availableActions()`）。
 *   只有它能区分"无目标"与"不可行"，因此费用闸类考点必须用它（`allActions` 未提供时**显式报错**，
 *   不静默降级——降级会把"不可行"错报成"无目标"）。
 *
 * ## delta 口径：逐字节复用 noop-cast
 *
 * `oppHpDelta` / `boardDelta` / `energyDelta` 一律走 `noopCastDeltasOf`（§10.16 三代口径污染的教训：
 * 不造第四代口径）。符号铁律同 noop-cast：`oppHpDelta = totalHp(opp, after) − totalHp(opp, before)`，
 * **对手掉血为负**。
 *
 * 三项之外再补四个机械可判的引擎事实（不再引入新阈值）：
 * - `selfHpDelta`：本侧总血量差（治疗/自伤/穿透）；
 * - `killsActive`：mutation 流里 `damage.causeDefeated` 命中**决策前**对方出战角色 id；
 * - `summonsCreated`：本侧 `createEntity where = SUMMON` 条数；
 * - `auraApplied`：对方角色身上**新增**的元素附着（引擎角色序首个）。
 *
 * 本模块**不**回答"值不值"（那属价值函数），也**不**做多步推演 / 期望值比较——单步口径与
 * noop-cast 的"窗口 1 vs 3 无差"结论一致；多步是后续扩展点（`postState` 就是给它的入口）。
 */

import { exposeState, type GameState } from "@gi-tcg/core"
import {
  ActionValidity,
  PbAuraType,
  PbEntityArea,
  type ExposedMutation,
} from "@gi-tcg/typings"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import type { ActionType } from "../search/types.js"
import {
  knownEnergyDelta,
  noopCastDeltasOf,
  viewActiveCharacter,
  viewTotalHp,
  type NoopCastCharacterView,
  type NoopCastPlayerView,
  type NoopCastSide,
  type NoopCastStateView,
} from "./noop-cast.js"

/** 执舵侧（与 trace 头部 `side` 同域；`opp = 1 − side`） */
export type CfSide = NoopCastSide

// ── 输入：aligned pair / 干预 / 引擎 ──────────────────────────────────

/**
 * 已对齐的决策点（`loadAlignedGameInput` 的 `pairs[i]` + 该局 `side`）。
 *
 * `entry` 只用于溯源（`seq`）；本模块**不**读 trace 内容、不重算对齐——
 * 对齐是 IO 层（`evaluation/plan-eval/eval-game.ts`）的职责，此处只吃它的产物。
 */
export interface CfAlignedPair {
  readonly entry: { readonly seq: number }
  /** 决策点的完整引擎状态（`stateLog[idx].state`） */
  readonly state: GameState
  /** 执舵侧（trace.side） */
  readonly side: CfSide
}

/** 结构化动作（`stepByDescription` / `ActionDescription` 的词汇子集） */
export interface CfActionDescription {
  readonly type: ActionType
  /**
   * useSkill = 技能 defId；playCard = 卡 defId；switchActive = 换入角色 defId；
   * elementalTuning = 弃掉的卡 defId（也接受 `tuningCardDefinitionId` 写法）；declareEnd 忽略。
   */
  readonly definitionId: number
  /** elementalTuning 的弃牌 defId（与 `definitionId` 等价，二选一即可） */
  readonly tuningCardDefinitionId?: number
}

/** 候选集口径：`valid` = VALID-only 集；`full` = 引擎完整动作表（含不可行条目） */
export type CfSlate = "valid" | "full"

/** 动作干预（本阶段只有动作级；规则 `when` 扰动走 `plan-replay`，不经引擎） */
export type CfIntervention =
  | {
    readonly kind: "actionIndex"
    /** 在所选 slate 里的下标（`full` 口径 = 引擎动作表下标） */
    readonly actionIndex: number
    readonly slate?: CfSlate
  }
  | {
    readonly kind: "actionDescription"
    readonly action: CfActionDescription
    readonly slate?: CfSlate
  }

/** 引擎分叉的最小依赖（`SimAdapter` 结构上即满足；`allActions` 为 `slate: "full"` 所需） */
export interface CfEngine {
  /** VALID-only 候选集（`SimAdapter.legalActions`） */
  legalActions(state: GameState): Promise<ActionInfoWithModification[]>
  /** 引擎完整动作表（`getCachedLegalActionsWithMeta(state).full`）；缺省 ⇒ 不可用 `slate: "full"` */
  allActions?(state: GameState): Promise<ActionInfoWithModification[]>
  /** 单步前向模拟（`SimAdapter.step`） */
  step(
    state: GameState,
    actionIndex: number,
    actions: ActionInfoWithModification[],
  ): Promise<CfStepResult>
}

/** `step` 的结果子集（= `SimResult`，只取本模块用到的两项） */
export interface CfStepResult {
  readonly newState: GameState
  readonly exposedMutations: readonly ExposedMutation[]
}

// ── 输出：CfOutcome ──────────────────────────────────────────────────

/** 不可行的机械原因：无目标（候选集里没有）/ 不可行（有但 validity ≠ VALID） */
export type CfInfeasibleReason = "no-target" | "invalid"

/** 引擎事实差分（前三项 = noop-cast 三量，逐字节同源） */
export interface CfDeltas {
  /** `totalHp(opp, after) − totalHp(opp, before)`；**对手掉血为负** */
  readonly oppHpDelta: number
  /** `totalHp(self, after) − totalHp(self, before)`（治疗/自伤/穿透） */
  readonly selfHpDelta: number
  /** 决策前本侧出战角色的充能净增；不可测（无出战角色 / 锚点丢失 / 999 哨兵）⇒ `null` */
  readonly energyDelta: number | null
  /** `boardCount(self, after) − boardCount(self, before)`（角色附着 + 召唤物 + 支援 + 出战状态） */
  readonly boardDelta: number
  /** 对方**决策前**出战角色是否被击倒（`damage.causeDefeated` 命中其实体 id） */
  readonly killsActive: boolean
  /** 本侧新增召唤物数（`createEntity where = SUMMON` 且 `who = side`） */
  readonly summonsCreated: number
  /** 对方角色身上新增的元素附着（`AuraType` 数值；无新增 ⇒ `null`） */
  readonly auraApplied: number | null
}

/** 反事实推演结果 */
export interface CfOutcome {
  /** 干预动作在该状态下是否 `validity === VALID`；false 时未模拟 */
  readonly feasible: boolean
  /** `feasible === false` 的机械原因 */
  readonly reason?: CfInfeasibleReason
  /** `reason === "invalid"` 时引擎给出的 validity（`NO_DICE` / `NO_ENERGY` / …，供 Q5 理由字段） */
  readonly validity?: ActionValidity
  /** `SimAdapter.step` 收集的引擎 mutation 流（不可行 ⇒ 空数组） */
  readonly mutations: readonly ExposedMutation[]
  /** 三项复用 noop-cast + 四项引擎事实；**不可行 ⇒ `null`（不是零差异）** */
  readonly deltas: CfDeltas | null
  /** 推演后的完整状态（供 threat 重算 / 多步扩展）；**不可行 ⇒ `null`** */
  readonly postState: GameState | null
}

/** 读表前的口径护栏（下游报告原样透出，避免第四个 delta 口径） */
export const CF_SIMULATE_GUARDS: readonly string[] = [
  "可行性先行：干预目标不在候选集里（no-target）或 validity ≠ VALID（invalid）⇒ 不模拟；deltas / postState 为 null，**不得**读作「零差异 / 无影响」。",
  "delta 口径逐字节复用 noop-cast.ts：oppHpDelta = totalHp(opp, after) − totalHp(opp, before)（**对手掉血为负**）、boardDelta = 本侧场面计数差、energyDelta = 决策前出战角色充能差（不可测 ⇒ null）。",
  "killsActive 只认 mutation 流里 damage.causeDefeated 命中**决策前**对方出战角色实体 id；对方换人后阵亡、非出战角色阵亡都记 false（那是另一决策点的事实）。",
  "summonsCreated 只数本侧（who = side）的 createEntity where = SUMMON；对手召唤物不计。",
  "auraApplied 只看对方角色身上**新增**的元素附着（引擎角色序首个，AuraType 数值）；不推断元素反应归属，也不判「附着值不值」。",
  "单步口径：默认 = 本动作结算完成（与 noop-cast 的「窗口 1 vs 3 无差」一致）；多步推演从 postState 续接，不在本模块内做期望值比较。",
  "engine-only：全程零 LLM、零 oracle（不读 plan_eval*.json / ISMCTS / NN 回算）；slate 取 full 时读的是引擎自己的完整动作表（含不可行条目），不是 oracle。",
  "确定性：同 (state, actionIndex, 代码版本) ⇒ 同 mutation 流与同 postState，逐字节可复跑；输入 state 不被修改（引擎 immer 分叉）。",
]

// ── 视角结构（noop-cast 视角 + 元素附着）──────────────────────────────

/** 角色视图：noop-cast 判据字段 + 元素附着（`AuraType` 数值） */
export interface CfCharacterView extends NoopCastCharacterView {
  /** 元素附着；缺省按 `Aura.None`（0）处理 */
  aura?: number | null
}

/** 玩家视图：角色视图换成带 `aura` 的版本，其余字段与 noop-cast 同口径 */
export interface CfPlayerView extends Omit<NoopCastPlayerView, "character"> {
  character?: readonly CfCharacterView[] | null
}

/** 视角快照（`exposeState(side, state)` 的结构子集，可直接传 `PbGameState`） */
export interface CfStateView {
  player?: readonly CfPlayerView[] | null
}

// ── 纯函数：候选解析与可行性 ─────────────────────────────────────────

/**
 * 结构化动作匹配（纯函数）。
 *
 * 与 `sim-adapter.ts` 的 `findMatchingAction` 同词汇（useSkill 比技能 defId、playCard 比卡 defId、
 * switchActive 比换入角色 defId、elementalTuning 比弃牌 defId），差别只有一处：
 * `declareEnd` 按类型即命中（其 definitionId 无意义），便于"结束回合"类干预。
 */
export function cfActionMatches(
  action: ActionInfoWithModification,
  desc: CfActionDescription,
): boolean {
  if (action.type !== desc.type) return false
  switch (action.type) {
    case "useSkill":
      return action.skill.definition.id === desc.definitionId
    case "playCard":
      return action.skill.caller.definition.id === desc.definitionId
    case "switchActive":
      return action.to.definition.id === desc.definitionId
    case "elementalTuning": {
      const cardDefId = desc.tuningCardDefinitionId ?? desc.definitionId
      return action.card.definition.id === cardDefId
    }
    case "declareEnd":
      return true
  }
}

/** 候选解析结果（`no-target` = 该候选集里没有这个干预目标） */
export type CfCandidateResolution =
  | {
    readonly resolved: true
    /** 在传入候选集里的下标（直接喂给 `step`） */
    readonly index: number
    readonly action: ActionInfoWithModification
  }
  | { readonly resolved: false; readonly reason: "no-target" }

/**
 * 纯函数：在**给定候选集**里解析干预目标（不读引擎、不改参数）。
 *
 * `actionIndex` 越界 / 非整数 ⇒ `no-target`；`actionDescription` 无匹配 ⇒ `no-target`。
 * 候选集口径由调用方决定（`legalActions()` 或引擎完整动作表），本函数不区分。
 */
export function resolveCfCandidate(
  actions: readonly ActionInfoWithModification[],
  intervention: CfIntervention,
): CfCandidateResolution {
  if (intervention.kind === "actionIndex") {
    const index = intervention.actionIndex
    if (!Number.isInteger(index) || index < 0 || index >= actions.length) {
      return { resolved: false, reason: "no-target" }
    }
    return { resolved: true, index, action: actions[index]! }
  }
  const index = actions.findIndex((a) => cfActionMatches(a, intervention.action))
  if (index < 0) return { resolved: false, reason: "no-target" }
  return { resolved: true, index, action: actions[index]! }
}

/** 可行性判定结果 */
export type CfCandidateFeasibility =
  | { readonly feasible: true }
  | { readonly feasible: false; readonly reason: "invalid"; readonly validity: ActionValidity }

/** 纯函数：候选是否可执行（`validity === VALID`；其余一律不可行，且把 validity 原样带出） */
export function cfCandidateFeasibility(
  action: ActionInfoWithModification,
): CfCandidateFeasibility {
  if (action.validity === ActionValidity.VALID) return { feasible: true }
  return { feasible: false, reason: "invalid", validity: action.validity }
}

// ── 纯函数：mutation 流与视角快照 → 差分 ─────────────────────────────

function opponentOf(side: CfSide): CfSide {
  return side === 0 ? 1 : 0
}

function charactersOf(
  view: CfStateView | null | undefined,
  side: CfSide,
): readonly CfCharacterView[] {
  return view?.player?.[side]?.character ?? []
}

/** 本侧新增召唤物数（`createEntity where = SUMMON` 且 `who = side`） */
export function summonsCreatedOf(
  mutations: readonly ExposedMutation[],
  side: CfSide,
): number {
  let n = 0
  for (const m of mutations) {
    if (m.$case !== "createEntity") continue
    if (m.where !== PbEntityArea.SUMMON) continue
    if (m.who !== side) continue
    n++
  }
  return n
}

/**
 * 对方**决策前**出战角色是否被击倒（纯函数）。
 *
 * 锚点 = `before` 视角里 `1 − side` 的出战角色实体 id；只认 `damage.causeDefeated` 命中该 id 的
 * mutation。对方换人后阵亡 / 后备角色阵亡都不算（它们不改变"我方这一步击杀对方出战"的因果）。
 */
export function killsActiveOf(
  before: CfStateView | null | undefined,
  mutations: readonly ExposedMutation[],
  side: CfSide,
): boolean {
  const oppActive = viewActiveCharacter(before, opponentOf(side))
  if (oppActive === null) return false
  for (const m of mutations) {
    if (m.$case !== "damage") continue
    if (!m.causeDefeated) continue
    if (m.targetId === oppActive.id) return true
  }
  return false
}

/**
 * 对方角色身上**新增**的元素附着（纯函数）。
 *
 * 取引擎角色序里第一个"附着从 X 变为非 None 的 Y"的角色，返回 Y 的 `AuraType` 数值；
 * 无新增（含被清除成 None）⇒ `null`。只看状态差异，不推断反应归属。
 */
export function auraAppliedOf(
  before: CfStateView | null | undefined,
  after: CfStateView | null | undefined,
  side: CfSide,
): number | null {
  const opp = opponentOf(side)
  const previous = new Map<number, number>()
  for (const c of charactersOf(before, opp)) previous.set(c.id, c.aura ?? 0)
  for (const c of charactersOf(after, opp)) {
    // 只比较**决策前已存在**的角色：换入/新登场的角色自带附着不是本步"施加"的
    if (!previous.has(c.id)) continue
    const next = c.aura ?? 0
    if (next === PbAuraType.NONE) continue
    if (next === previous.get(c.id)) continue
    return next
  }
  return null
}

/**
 * 纯函数：两个视角快照 + mutation 流 + 执舵侧 → 差分。
 *
 * 输入是 `exposeState(side, state)` 的产物（或手工构造的最小视角），**不读引擎、不读盘**。
 * 前三项走 `noopCastDeltasOf`（noop-cast 口径，含 999 哨兵归一），其余四项见 {@link CfDeltas}。
 */
export function cfDeltasOf(
  before: CfStateView | null | undefined,
  after: CfStateView | null | undefined,
  mutations: readonly ExposedMutation[],
  side: CfSide,
): CfDeltas {
  // 三项与 noop-cast 逐字节同源（符号铁律：oppHpDelta 对手掉血为负）
  const base = noopCastDeltasOf(before as NoopCastStateView, after as NoopCastStateView, side)
  return {
    oppHpDelta: base.oppHpDelta,
    boardDelta: base.boardDelta,
    energyDelta: knownEnergyDelta(base.energyDelta),
    selfHpDelta: viewTotalHp(after as NoopCastStateView, side) - viewTotalHp(before as NoopCastStateView, side),
    killsActive: killsActiveOf(before, mutations, side),
    summonsCreated: summonsCreatedOf(mutations, side),
    auraApplied: auraAppliedOf(before, after, side),
  }
}

// ── 主入口 ────────────────────────────────────────────────────────────

async function actionsOfSlate(
  engine: CfEngine,
  state: GameState,
  slate: CfSlate,
): Promise<ActionInfoWithModification[]> {
  if (slate === "valid") return engine.legalActions(state)
  if (engine.allActions === undefined) {
    throw new Error(
      'cf-simulate: 干预要求 slate="full"（含不可行候选，用于区分 no-target 与 invalid），'
        + "但引擎未提供 allActions(state)。传 getCachedLegalActionsWithMeta(state).full "
        + '或改用 slate="valid"（后者无法表达费用/充能不足类不可行干预）。',
    )
  }
  return engine.allActions(state)
}

/**
 * 主入口：aligned pair + 动作干预 + 引擎 → {@link CfOutcome}。
 *
 * 顺序固定（也是 Q5 的判分口径）：
 * 1. 按 `intervention.slate` 取候选集（缺省 `"valid"`）；
 * 2. 解析干预目标——找不到 ⇒ `no-target`，**不模拟**；
 * 3. 判 `validity === VALID`——否 ⇒ `invalid` + 带出 validity，**不模拟**；
 * 4. `engine.step(state, 解析出的下标, 该候选集)` 取 mutation 流与 `postState`；
 * 5. 用 `exposeState(side, before/after)` + mutation 流算 {@link CfDeltas}。
 *
 * 输入 `pair.state` 不被修改：`SimAdapter.step` 内部 `new Game(state)` 分叉。
 */
export async function simulateCounterfactual(
  pair: CfAlignedPair,
  intervention: CfIntervention,
  engine: CfEngine,
): Promise<CfOutcome> {
  const actions = await actionsOfSlate(engine, pair.state, intervention.slate ?? "valid")
  const resolution = resolveCfCandidate(actions, intervention)
  if (!resolution.resolved) {
    return { feasible: false, reason: resolution.reason, mutations: [], deltas: null, postState: null }
  }
  const feasibility = cfCandidateFeasibility(resolution.action)
  if (!feasibility.feasible) {
    return {
      feasible: false,
      reason: feasibility.reason,
      validity: feasibility.validity,
      mutations: [],
      deltas: null,
      postState: null,
    }
  }

  const stepped = await engine.step(pair.state, resolution.index, actions)
  const mutations = stepped.exposedMutations
  return {
    feasible: true,
    mutations,
    deltas: cfDeltasOf(
      exposeState(pair.side, pair.state),
      exposeState(pair.side, stepped.newState),
      mutations,
      pair.side,
    ),
    postState: stepped.newState,
  }
}
