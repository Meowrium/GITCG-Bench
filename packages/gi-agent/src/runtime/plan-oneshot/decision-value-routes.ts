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
 * decision-value-routes — **同状态多步反事实**（提案 B 层）。
 *
 * 设计合同 = `output/decision-value-counterfactual-20261110/EXPERIMENT-PROTOCOL.md` §5。
 * 本模块是 `cf-simulate.ts` **之上**的续接层：单步分叉仍走 `simulateCounterfactual` 的同一
 * 引擎接缝（`CfEngine` = `SimAdapter`），多步从 `postState` 继续，每步重新取引擎 valid 候选集。
 *
 * 硬约束（逐条对应协议条文）：
 *
 * 1. **每步由引擎判**（§5.1）：候选来自 `engine.legalActions(state)`（VALID-only 集），
 *    步进走 `engine.step`，收益分项来自引擎 mutation 流 + `exposeState` 前后差分。
 *    本模块不写纸面伤害，也不把 `cf-probe` / `microsearch` 的单步可行性当路线估值。
 * 2. **行动权真实记账**（§5.3）：每步消耗 1 点，`routeLengthMax = 3`（不计 `declareEnd`）；
 *    模板需要超出可用行动权 ⇒ `infeasible/action-right-exceeded`，不凭空多给一拍。
 * 3. **对手桩**（§5.4）：分叉后对手不再行动（`settlement.opponentStub = "declareEnd"`）。
 *    因此路线的**绝对**收益不是预测值，只有同假设下的路线间比较可用。
 * 4. **随机分支**（§5.5）：不同路线消耗的随机抽取次数不同 ⇒ `rngDivergent: true`，
 *    只报单分支结果，**不做期望值比较**。
 * 5. **信息可见性**（§5.6）：路线证据只用决策点状态的决策侧投影（`exposeState(side, state)`）；
 *    本模块从不读赛后日志、不读对手手牌内容、不读对手计划文件。
 * 6. **不写「最优路线」**（§5.8）：只输出结算分项与方向（占优/劣势/不可比/无候选）。
 */

import { exposeState, type GameState } from "@gi-tcg/core"
import { PbAuraType } from "@gi-tcg/typings"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import { ROUTE_READOUT_ONLY_USAGE } from "./decision-value.js"
import {
  cfActionMatches,
  cfCandidateFeasibility,
  cfDeltasOf,
  type CfActionDescription,
  type CfAlignedPair,
  type CfDeltas,
  type CfEngine,
  type CfSide,
} from "./cf-simulate.js"

/** 路线 id（协议 §5.2；`R-declared` 只在产物里确有声明时使用） */
export type RouteId = "R-actual" | "R-switch-skill" | "R-end" | "R-declared"

/** 结算状态（协议 §5.7） */
export type RouteSettlementStatus = "complete" | "truncated" | "infeasible"

/** 路线理由码（闭集；`ok` 恒与 `complete` 配对） */
export type RouteReasonCode =
  | "ok"
  | "no-target"
  | "invalid"
  | "action-right-exceeded"
  | "empty-candidate-set"
  | "non-action-request"
  | "route-length-max"
  | "actual-not-reconstructable"
  | "engine-error"

/** 路线长度上限（协议 §5.2：不计 `declareEnd` 的最大步数） */
export const ROUTE_LENGTH_MAX = 3

/**
 * 对手桩声明（协议 §5.4）：分叉后对手不再行动。
 * 报告必须原样透出这个字段，避免把路线的绝对收益当预测值读。
 */
export const ROUTE_SETTLEMENT_SEMANTICS = {
  opponentStub: "declareEnd",
  note: "分叉后对手不再行动；只有同假设下的路线间比较可用，绝对收益不是预测值",
} as const

/**
 * 信息边界声明（协议 §5.6）。注入 reflect 的路线证据必须由决策侧投影重算；
 * 本模块的 `witness` 只允许出现这里列出的两面。
 */
export const ROUTE_INFORMATION_BOUNDARY = {
  source: "decision-side-projection",
  allowed: ["exposeState(side, decisionState)", "engine legal candidate set at the decision state", "card-face static facts"],
  forbidden: ["post-decision log facts", "opponent hand contents (hidden entities)", "opponent plan files", "game outcome"],
} as const

/** 单步收益分项（协议 §4.5 的分项；本层从引擎结算取） */
export interface RouteComponents {
  /** 打给对方角色（含穿透）的总伤害 = Σ −oppHpDelta（引擎结算，非纸面） */
  damageToOpponent: number
  /** 反应伤害单独分项；`null` = 引擎未给出反应信息（不得当 0） */
  reactionDamage: number | null
  /** 新施加的元素附着（`AuraType` 数值；无 ⇒ null） */
  auraApplied: number | null
  summonsCreated: number
  healSelf: number
  /** 决策前出战角色充能净增；不可测 ⇒ null */
  energyDelta: number | null
  boardDelta: number
  /** 本侧骰子净消耗（正 = 花掉） */
  diceSpent: number
  energySpent: number | null
  actionsUsed: number
}

/** 单步记录（每一步都能复核：动作、候选数、可行性、结算差分） */
export interface RouteStepRecord {
  index: number
  action: { type: string; definitionId?: number; tuningCardDefinitionId?: number }
  /** 在 VALID-only 候选集里的下标（`-1` = 未解析到，出现即 `infeasible`） */
  actionIndex: number
  /** 该步执行前引擎给出的 VALID 候选数（行动空间读数） */
  candidates: number
  deltas: CfDeltas | null
  /** 该步执行前/后的本侧骰子数（决策侧投影；不可读 ⇒ null） */
  diceBefore: number | null
  diceAfter: number | null
  /** 执行后引擎阶段（`action` = 仍可继续；其他 = 已离开行动请求） */
  nextPhase: string | null
}

export interface RouteResult {
  routeId: RouteId
  status: RouteSettlementStatus
  reasonCode: RouteReasonCode
  steps: RouteStepRecord[]
  components: RouteComponents
  /** 路线消耗的行动权 ≈ `steps.length`（`declareEnd` 也占 1 拍，协议 §5.3） */
  actionRightsUsed: number
  actionRightsBudget: number
  /**
   * **本路线**消耗的随机事件总数（`rerollDone` + `switchHandsDone` + `selectCardDone`）。
   *
   * 口径（t3 finding）：这是单臂计数，**不是**「已判定分歧」。是否分歧只在
   * `compareRoutes` 里按**路线间计数比较**判定（`randomEventCount` 不等 ⇒
   * `undecidable/rng-divergent-unresolved`，只报单分支、不做期望值）。
   */
  randomEventCount: number
  /** 随机分支证据（引擎 mutation 流里随机事件计数；数字可复核） */
  rngEvidence: { rerollDone: number; switchHandsDone: number; selectCardDone: number }
  informationBoundary: typeof ROUTE_INFORMATION_BOUNDARY
  settlement: typeof ROUTE_SETTLEMENT_SEMANTICS
  note?: string
}

function emptyComponents(actionsUsed: number): RouteComponents {
  return {
    damageToOpponent: 0,
    reactionDamage: null,
    auraApplied: null,
    summonsCreated: 0,
    healSelf: 0,
    energyDelta: null,
    boardDelta: 0,
    diceSpent: 0,
    energySpent: null,
    actionsUsed,
  }
}

/** 骰子数（决策侧投影；读不到 ⇒ null，不补 0） */
function diceCountOf(state: GameState, side: CfSide): number | null {
  const view = exposeState(side, state) as { player?: Array<{ dice?: readonly unknown[] } | null> | null }
  const dice = view.player?.[side]?.dice
  return Array.isArray(dice) ? dice.length : null
}

/** 对手角色实体 id（用于把 reactionDamage 归到「打给对方角色」的伤害上） */
function opponentCharacterIdsOf(state: GameState, side: CfSide): Set<number> {
  const view = exposeState(side, state) as {
    player?: Array<{ character?: ReadonlyArray<{ id: number }> } | null> | null
  }
  const opp = view.player?.[side === 0 ? 1 : 0]?.character ?? []
  return new Set(opp.map((c) => c.id))
}

function actionDefinitionIdOf(action: ActionInfoWithModification): number | undefined {
  switch (action.type) {
    case "useSkill":
      return action.skill.definition.id
    case "playCard":
      return action.skill.caller.definition.id
    case "switchActive":
      return action.to.definition.id
    case "elementalTuning":
      return action.card.definition.id
    default:
      return undefined
  }
}

/** 候选费用之和（`requiredCost` 的 count 和；`cost` 为 Map/数组两种形态都接受） */
export function actionCostSumOf(action: ActionInfoWithModification): number {
  const cost = (action as unknown as { cost?: unknown }).cost
  if (cost === undefined || cost === null) return 0
  if (cost instanceof Map) {
    let sum = 0
    for (const value of cost.values()) if (typeof value === "number") sum += value
    return sum
  }
  if (Array.isArray(cost)) {
    let sum = 0
    for (const item of cost) {
      const count = (item as { count?: unknown }).count
      if (typeof count === "number") sum += count
    }
    return sum
  }
  if (typeof cost === "object") {
    let sum = 0
    for (const value of Object.values(cost as Record<string, unknown>)) {
      if (typeof value === "number") sum += value
    }
    return sum
  }
  return 0
}

/** 声明侧动作（`chosen`）→ 结构化动作描述；不可重建 ⇒ null（不得当「无差」） */
export function actualActionOf(
  chosen: {
    actionCase: string
    skillDefId?: number
    cardDefId?: number
    targetDefId?: number
    discardDefId?: number
  } | null,
): CfActionDescription | null {
  if (chosen === null) return null
  switch (chosen.actionCase) {
    case "useSkill":
      return chosen.skillDefId === undefined ? null : { type: "useSkill", definitionId: chosen.skillDefId }
    case "playCard":
      return chosen.cardDefId === undefined ? null : { type: "playCard", definitionId: chosen.cardDefId }
    case "switchActive":
      return chosen.targetDefId === undefined ? null : { type: "switchActive", definitionId: chosen.targetDefId }
    case "elementalTuning":
      return chosen.discardDefId === undefined ? null : { type: "elementalTuning", definitionId: chosen.discardDefId }
    case "declareEnd":
      return { type: "declareEnd", definitionId: 0 }
    default:
      return null
  }
}

/** 模板下一步的解析上下文（由当前引擎状态给出，不看任何赛后事实） */
export interface RouteTemplateContext {
  readonly side: CfSide
  readonly state: GameState
  /** 当前状态的 VALID 候选集（引擎给的，非纸面） */
  readonly actions: readonly ActionInfoWithModification[]
  /** 已执行步数（含 declareEnd） */
  readonly stepIndex: number
  /** 本路线已选定的换入角色 defId（`R-switch-skill` 第 0 步之后） */
  readonly switchedTo: number | null
  /** 本路线已选定的技能 defId（`R-switch-skill` 第 1 步之后） */
  readonly skillDefId: number | null
}

/** 一条路线的模板：`next` 返回 null = 路线正常结束 */
export interface RouteTemplate {
  readonly routeId: RouteId
  /** 声明式说明（进报告，供审查者核对模板与协议条文一致） */
  readonly description: string
  next(ctx: RouteTemplateContext): CfActionDescription | null
}

/**
 * `R-actual`：模型在该决策点实际选择的动作（对照臂）。
 * 只做一步——不替模型补后续动作（补了就是另一条路线，协议 §5.2 不含）。
 */
export function actualRouteTemplate(
  chosen: Parameters<typeof actualActionOf>[0],
  opts: { continueWithCheapestSkill?: boolean } = {},
): RouteTemplate {
  const action = actualActionOf(chosen)
  const continueMechanically = opts.continueWithCheapestSkill !== false
  return {
    routeId: "R-actual",
    description: continueMechanically
      ? "the action the model actually chose at this decision point, continued mechanically with the "
        + "current active character's cheapest payable skill (decision-side projection, VALID candidates only)"
      : "the action the model actually chose at this decision point (one step, no continuation)",
    next: (ctx) => {
      if (ctx.stepIndex === 0) return action
      if (!continueMechanically) return null
      // 行动权对齐：候选模板最多走 ROUTE_LENGTH_MAX 拍；到这里就正常结束（不触发截断判定）
      if (ctx.stepIndex >= ROUTE_LENGTH_MAX) return null
      // 队长裁决（t7 F4）：后续续接**只用**决策侧投影 + 引擎 VALID 候选集，
      // 取当前出战角色的最便宜可付技能；没有可付技能就结束回合（保留资源）。
      const active = activeCharacterDefIdOf(ctx.state, ctx.side)
      if (active === null) return { type: "declareEnd", definitionId: 0 }
      const skill = cheapestSkillOf(ctx.actions, active)
      if (skill === null) return { type: "declareEnd", definitionId: 0 }
      return { type: "useSkill", definitionId: skill.defId }
    },
  }
}

/** `R-end`：`declareEnd`，保留手牌与骰子 */
export function endRouteTemplate(): RouteTemplate {
  return {
    routeId: "R-end",
    description: "declareEnd: keep hand and dice, end this round",
    next: (ctx) => (ctx.stepIndex === 0 ? { type: "declareEnd", definitionId: 0 } : null),
  }
}

/** 当前出战角色的 defId（决策侧投影；读不到 ⇒ null，不猜） */
function activeCharacterDefIdOf(state: GameState, side: CfSide): number | null {
  const player = (state as unknown as {
    players?: ReadonlyArray<{
      activeCharacterId?: number
      characters?: ReadonlyArray<{ id: number; definition?: { id: number } }>
    } | null>
  })?.players?.[side]
  if (player === null || player === undefined) return null
  const activeId = player.activeCharacterId
  if (activeId === undefined) return null
  const character = player.characters?.find((c) => c.id === activeId)
  const defId = character?.definition?.id
  return typeof defId === "number" ? defId : null
}

/** 机械择一：换入角色取 `defId` 最小的 VALID `switchActive` 候选（不引入偏好函数） */
function cheapestSwitchTarget(actions: readonly ActionInfoWithModification[]): number | null {
  const candidates = actions
    .filter((a) => a.type === "switchActive" && a.validity === 0)
    .map((a) => (a as Extract<ActionInfoWithModification, { type: "switchActive" }>).to.definition.id)
    .sort((a, b) => a - b)
  return candidates.length === 0 ? null : candidates[0]!
}

/** 机械择一：该角色最便宜的可付技能（同价取 `defId` 最小） */
function cheapestSkillOf(
  actions: readonly ActionInfoWithModification[],
  characterDefId: number,
): { defId: number; cost: number } | null {
  const candidates = actions
    .filter((a) => a.type === "useSkill" && (a as Extract<ActionInfoWithModification, { type: "useSkill" }>).skill.caller.definition.id === characterDefId)
    .map((a) => {
      const skill = (a as Extract<ActionInfoWithModification, { type: "useSkill" }>).skill
      return { defId: skill.definition.id, cost: actionCostSumOf(a) }
    })
    .sort((a, b) => (a.cost !== b.cost ? a.cost - b.cost : a.defId - b.defId))
  return candidates.length === 0 ? null : candidates[0]!
}

/**
 * `R-switch-skill`：`switchActive(最便宜换入)` → 换入角色的最便宜可付技能 →
 * 若仍可付再取一次该技能，否则 `declareEnd`（协议 §5.2）。
 *
 * 任何一步在 VALID 候选集里找不到目标 ⇒ 该路线 `infeasible`（不猜、不补）。
 */
export function switchSkillRouteTemplate(): RouteTemplate {
  return {
    routeId: "R-switch-skill",
    description:
      "switchActive(cheapest VALID target by defId) → cheapest payable skill of the switched-in character → "
      + "same skill again if still payable, else declareEnd",
    next: (ctx) => {
      if (ctx.stepIndex === 0) {
        const target = cheapestSwitchTarget(ctx.actions)
        return target === null ? null : { type: "switchActive", definitionId: target }
      }
      if (ctx.switchedTo === null) return null
      if (ctx.stepIndex === 1) {
        const skill = cheapestSkillOf(ctx.actions, ctx.switchedTo)
        if (skill === null) return { type: "declareEnd", definitionId: 0 }
        return { type: "useSkill", definitionId: skill.defId }
      }
      // 第 2 步：同一个技能仍可付则再打一次，否则结束回合
      const skill = ctx.skillDefId === null ? null : cheapestSkillOf(ctx.actions, ctx.switchedTo)
      if (skill !== null && ctx.skillDefId !== null && skill.defId === ctx.skillDefId) {
        return { type: "useSkill", definitionId: ctx.skillDefId }
      }
      return { type: "declareEnd", definitionId: 0 }
    },
  }
}

/** `R-declared`：调用方给出的显式候选序列（协议 §5.2；portfolio 模式没有 alternates 时不列） */
export function declaredRouteTemplate(steps: readonly CfActionDescription[]): RouteTemplate {
  return {
    routeId: "R-declared",
    description: "explicit candidate route declared by the plan (intents[].script / alternates)",
    next: (ctx) => (ctx.stepIndex < steps.length ? steps[ctx.stepIndex]! : null),
  }
}

function countRngEvents(mutations: readonly { $case: string }[]): RouteResult["rngEvidence"] {
  const counts = { rerollDone: 0, switchHandsDone: 0, selectCardDone: 0 }
  for (const m of mutations) {
    if (m.$case === "rerollDone") counts.rerollDone++
    else if (m.$case === "switchHandsDone") counts.switchHandsDone++
    else if (m.$case === "selectCardDone") counts.selectCardDone++
  }
  return counts
}

/**
 * 把一步的引擎结算并入路线分项（导出供单测直接验证分项口径：反应伤害取 `DamageEM.value`、
 * 每条 mutation 只计一次、不进主读数 `damageToOpponent`）。
 */
export function applyStepToComponents(
  components: RouteComponents,
  deltas: CfDeltas,
  mutations: readonly {
    $case: string
    reactionType?: number
    targetId?: number
    sourceId?: number
    value?: number
    damageType?: number
    oldHealth?: number
    newHealth?: number
  }[],
  oppCharacterIds: Set<number>,
): void {
  const totalDamage = -deltas.oppHpDelta
  components.damageToOpponent += totalDamage
  // t3/t8 findings：反应伤害必须是**引擎结算数值**且**同一事件只计一次**。
  // 1) 事件身份去重：sourceId+targetId+oldHealth+newHealth+value+damageType+reactionType
  //    （EM 同一事件可能在同一批里出现多次，逐条相加会重复计数）；
  // 2) 上界校验：反应伤害不可能超过本步对对手角色的总伤害（= oldHealth-newHealth 之和）。
  //    超出即说明口径不可分离 ⇒ reactionDamage 保持 null（不当 0，也不裁剪成伪精确值）。
  const seen = new Set<string>()
  let reaction = 0
  let reactionEvents = 0
  let seenAny = false
  let unmeasurable = false
  for (const m of mutations) {
    if (m.$case !== "damage") continue
    if (m.targetId === undefined || !oppCharacterIds.has(m.targetId)) continue
    if (m.reactionType === undefined || m.reactionType === 0) continue
    seenAny = true
    if (typeof m.value !== "number") {
      unmeasurable = true
      continue
    }
    // 身份不足（缺 sourceId / oldHealth / newHealth / damageType 任一）⇒ 无法可靠去重，
    // 不得靠 "?" 占位符把不同事件合并（t9 N1：无法确认身份时 reactionDamage = null）。
    if (m.sourceId === undefined || m.oldHealth === undefined || m.newHealth === undefined || m.damageType === undefined) {
      unmeasurable = true
      continue
    }
    const identity = [m.sourceId, m.targetId, m.oldHealth, m.newHealth, m.value, m.damageType, m.reactionType].join("|")
    if (seen.has(identity)) continue
    seen.add(identity)
    reaction += m.value
    reactionEvents++
  }
  if (unmeasurable) {
    components.reactionDamage = null
  } else if (seenAny && reactionEvents > 0) {
    // 上界校验：反应伤害不得超过本步总伤害
    components.reactionDamage = reaction > totalDamage ? null : (components.reactionDamage ?? 0) + reaction
  } else if (seenAny) {
    components.reactionDamage = null
  }
  if (deltas.auraApplied !== null && deltas.auraApplied !== PbAuraType.NONE) {
    components.auraApplied = deltas.auraApplied
  }
  components.summonsCreated += deltas.summonsCreated
  components.healSelf += Math.max(0, deltas.selfHpDelta)
  if (deltas.energyDelta !== null) {
    components.energyDelta = (components.energyDelta ?? 0) + deltas.energyDelta
    components.energySpent = (components.energySpent ?? 0) + Math.max(0, -deltas.energyDelta)
  }
  components.boardDelta += deltas.boardDelta
}

/**
 * 主入口：在**一个决策点状态**上执行一条多步路线（引擎逐步结算）。
 *
 * 顺序固定：
 * 1. 取当前状态的 VALID 候选集（`engine.legalActions`）；
 * 2. 模板给出下一步动作描述；`null` ⇒ 路线正常结束（`complete`）；
 * 3. 描述在候选集里找不到 ⇒ `infeasible/no-target`（**不模拟、不猜**）；
 * 4. `validity !== VALID` ⇒ `infeasible/invalid`（候选集本来就只有 VALID，双保险）；
 * 5. `engine.step` 推进，累计分项与行动权；离开行动请求 ⇒ `truncated/non-action-request`；
 * 6. 计划步数超过行动权预算 ⇒ `infeasible/action-right-exceeded`。
 *
 * 输入 `pair.state` 不被修改（引擎 immer 分叉）。
 */
export async function simulateRoute(
  pair: CfAlignedPair,
  template: RouteTemplate,
  engine: CfEngine,
  opts: { actionRightsBudget?: number } = {},
): Promise<RouteResult> {
  const budget = opts.actionRightsBudget ?? ROUTE_LENGTH_MAX
  const steps: RouteStepRecord[] = []
  const components = emptyComponents(0)
  const rng = { rerollDone: 0, switchHandsDone: 0, selectCardDone: 0 }
  let state = pair.state
  let status: RouteSettlementStatus = "complete"
  let reasonCode: RouteReasonCode = "ok"
  let note: string | undefined
  let switchedTo: number | null = null
  let skillDefId: number | null = null

  for (let stepIndex = 0; ; stepIndex++) {
    let actions: ActionInfoWithModification[]
    try {
      actions = await engine.legalActions(state)
    } catch (error) {
      status = "infeasible"
      reasonCode = "engine-error"
      note = `legalActions threw: ${(error as Error).message}`
      break
    }
    const desc = template.next({ side: pair.side, state, actions, stepIndex, switchedTo, skillDefId })
    if (desc === null) {
      // t3 finding：此前 `desc === null` 一律静默记 `complete`，把「路线正常结束」与
      // 「第一拍就没有可执行动作」混成一种状态。现在第 0 步为 null 是**不可行**：
      // - `R-actual` 的 chosen 无法重建成动作描述 ⇒ `actual-not-reconstructable`；
      // - 其它模板第 0 步解析不到动作（没有换人候选 / 没有声明候选）⇒ `no-target`。
      if (stepIndex === 0) {
        status = "infeasible"
        reasonCode = template.routeId === "R-actual" ? "actual-not-reconstructable" : "no-target"
        note = template.routeId === "R-actual"
          ? "the actual action could not be reconstructed from the trace entry"
          : "the template produced no executable first step at this decision point"
      }
      break
    }
    if (actions.length === 0) {
      status = "truncated"
      reasonCode = "empty-candidate-set"
      break
    }
    // t3 finding：长度上限判定必须在预算判定之前。默认预算 = `ROUTE_LENGTH_MAX`，两条判据
    // 撞在一起时按**长度上限（truncated）**记，而不是记成「预算不足（infeasible）」——
    // 后者会让默认配置下超长模板看起来像配置错误，前者才是引擎侧的真实结论。
    if (stepIndex >= ROUTE_LENGTH_MAX) {
      status = "truncated"
      reasonCode = "route-length-max"
      note = `route needs more than ROUTE_LENGTH_MAX=${ROUTE_LENGTH_MAX} action steps`
      break
    }
    if (stepIndex >= budget) {
      status = "infeasible"
      reasonCode = "action-right-exceeded"
      note = `template needs more than ${budget} action rights`
      break
    }
    const index = actions.findIndex((a) => cfActionMatches(a, desc))
    if (index < 0) {
      status = "infeasible"
      reasonCode = "no-target"
      note = `${desc.type}:${desc.definitionId} is not in the VALID candidate set`
      break
    }
    const action = actions[index]!
    const feasibility = cfCandidateFeasibility(action)
    if (!feasibility.feasible) {
      status = "infeasible"
      reasonCode = "invalid"
      note = `validity=${feasibility.validity}`
      break
    }
    const oppIds = opponentCharacterIdsOf(state, pair.side)
    const diceBefore = diceCountOf(state, pair.side)
    let stepped: { newState: GameState; exposedMutations: readonly never[] }
    try {
      stepped = (await engine.step(state, index, actions)) as typeof stepped
    } catch (error) {
      status = "infeasible"
      reasonCode = "engine-error"
      note = `step threw: ${(error as Error).message}`
      break
    }
    const mutations = stepped.exposedMutations as unknown as Array<{ $case: string; reactionType?: number; targetId?: number }>
    const deltas = cfDeltasOf(
      exposeState(pair.side, state),
      exposeState(pair.side, stepped.newState),
      stepped.exposedMutations,
      pair.side,
    )
    applyStepToComponents(components, deltas, mutations, oppIds)
    const rngEvents = countRngEvents(mutations)
    rng.rerollDone += rngEvents.rerollDone
    rng.switchHandsDone += rngEvents.switchHandsDone
    rng.selectCardDone += rngEvents.selectCardDone
    const diceAfter = diceCountOf(stepped.newState, pair.side)
    if (diceBefore !== null && diceAfter !== null) components.diceSpent += diceBefore - diceAfter
    steps.push({
      index: stepIndex,
      action: {
        type: desc.type,
        ...(actionDefinitionIdOf(action) !== undefined ? { definitionId: actionDefinitionIdOf(action)! } : {}),
      },
      actionIndex: index,
      candidates: actions.length,
      deltas,
      diceBefore,
      diceAfter,
      nextPhase: (stepped.newState as unknown as { phase?: string }).phase ?? null,
    })
    if (desc.type === "switchActive") switchedTo = desc.definitionId
    if (desc.type === "useSkill" && skillDefId === null) skillDefId = desc.definitionId
    components.actionsUsed = steps.length
    const lastPhase: string | null = (stepped.newState as unknown as { phase?: string }).phase ?? null
    state = stepped.newState
    if (desc.type === "declareEnd") {
      status = "complete"
      break
    }
    if (lastPhase !== "action") {
      status = "truncated"
      reasonCode = "non-action-request"
      note = `engine left the action request (phase=${lastPhase ?? "?"}); opponent stub stops here`
      break
    }
    if (stepIndex + 1 > ROUTE_LENGTH_MAX) {
      status = "truncated"
      reasonCode = "route-length-max"
      break
    }
  }

  // t3 finding：字段名 `rngDivergent` 会误导成「已判定随机分支分歧」，但它只是**本路线**
  // 随机事件计数。改名 `randomEventCount`（本路线随机事件总数）并把「分歧」判定挪到
  // `compareRoutes`（路线间计数比较），那里才配 `rng-divergent-unresolved`。
  const randomEventCount = rng.rerollDone + rng.switchHandsDone + rng.selectCardDone
  const result: RouteResult = {
    routeId: template.routeId,
    status,
    reasonCode,
    steps,
    components: { ...components, actionsUsed: steps.length },
    actionRightsUsed: steps.length,
    actionRightsBudget: budget,
    randomEventCount,
    rngEvidence: rng,
    informationBoundary: ROUTE_INFORMATION_BOUNDARY,
    settlement: ROUTE_SETTLEMENT_SEMANTICS,
    ...(note !== undefined ? { note } : {}),
  }
  assertDecisionSideOnly(result)
  return result
}

/**
 * 信息边界自检（协议 §5.6）：路线 witness 里不得出现对手手牌内容或赛后事实键。
 *
 * 本模块的产物形状是封闭的（`RouteResult`），所以自检只需扫「禁止键名」——
 * 一旦有人把日志事实塞进 `note`/`components`，这里会先炸掉，而不是悄悄进 prompt。
 */
export function assertDecisionSideOnly(result: RouteResult): void {
  const text = JSON.stringify(result)
  for (const banned of ["handCard", "hidden", "postGame", "winner", "opponentPlan", "deckCode"]) {
    if (text.includes(`"${banned}"`)) {
      throw new Error(`decision-value-routes: information boundary violated (banned key "${banned}")`)
    }
  }
}

// ── 路线比较（协议 §5.7）────────────────────────────────────────────────

export type RouteVerdict = "advantage" | "disadvantage" | "incomparable" | "no-alternative" | "undecidable"

export interface RouteComparison {
  run: string
  game: string
  side: 0 | 1
  /** 决策点 `seq` */
  seq: number
  actual: RouteResult
  candidates: RouteResult[]
  verdict: RouteVerdict
  /** 主读数：实际路线与候选路线的 `damageToOpponent` 差；不可算 ⇒ null（**不是 0**） */
  damageDelta: number | null
  reason?: string
  /** 计数（报告 §9.1：占优/劣势/不可比/无候选） */
  counts: { completed: number; truncated: number; infeasible: number }
  settlement: typeof ROUTE_SETTLEMENT_SEMANTICS
  /**
   * 用途边界：本比较**不能**用于「路线优劣」结论（t3 finding）。`R-actual` 只取实际动作
   * 一拍，候选模板可走 2–3 拍 ⇒ 行动权不同即 `incomparable`；即使 verdict 为
   * `advantage`/`disadvantage`，也只能当并列读数，最终报告不得据此声称路线收益。
   */
  usage: typeof ROUTE_COMPARISON_USAGE
}

/**
 * `RouteComparison.usage` 的唯一取值。**单一来源** = `decision-value.ts` 的
 * `ROUTE_READOUT_ONLY_USAGE`（t9 F3：此前两处各自写一个字符串，最终报告与 prompt 的
 * 机检会对不上）。这里只是再导出，值必须逐字节相同。
 */
export const ROUTE_COMPARISON_USAGE = ROUTE_READOUT_ONLY_USAGE

/**
 * 主读数（协议 §4.6）：只取 `damageToOpponent`。
 *
 * t3 finding：此前把 `reactionDamage` 加进来，而该分项现在是**引擎结算数值**、且已经包含在
 * 对手总血量下降里（`damageToOpponent = −ΔoppHp`）——两份相加就是重复计数。反应伤害只作
 * **并列分项**展示，不参与主读数合成（协议 §4.6 明确不做加权标量）。
 */
function damageTotalOf(route: RouteResult): number | null {
  return route.components.damageToOpponent
}

/**
 * 比较实际路线与候选路线（纯函数，不跑引擎）。
 *
 * 规则（协议 §5.7）：
 * - 实际路线不是 `complete` ⇒ `undecidable`（截断/不可行都不是「零差」）；
 * - 没有 `complete` 候选：全部 infeasible ⇒ `no-alternative`；有截断 ⇒ `undecidable/truncated`；
 * - 行动权不同 ⇒ `incomparable`，reason = `incomparable-actionright`；
 * - **路线间随机事件计数不同** ⇒ `undecidable/rng-divergent-unresolved`（只报单分支，不做期望值）；
 * - 否则按 damage 差：候选 > 实际 ⇒ `advantage`；候选 < 实际 ⇒ `disadvantage`；相等 ⇒ `incomparable/equal-damage`。
 */
export function compareRoutes(input: {
  run: string
  game: string
  side: 0 | 1
  seq: number
  actual: RouteResult
  candidates: readonly RouteResult[]
}): RouteComparison {
  const counts = {
    completed: input.candidates.filter((c) => c.status === "complete").length,
    truncated: input.candidates.filter((c) => c.status === "truncated").length,
    infeasible: input.candidates.filter((c) => c.status === "infeasible").length,
  }
  const base = {
    run: input.run,
    game: input.game,
    side: input.side,
    seq: input.seq,
    actual: input.actual,
    candidates: [...input.candidates],
    counts,
    settlement: ROUTE_SETTLEMENT_SEMANTICS,
    usage: ROUTE_COMPARISON_USAGE,
  }
  if (input.actual.status !== "complete") {
    return {
      ...base,
      verdict: "undecidable",
      damageDelta: null,
      reason: input.actual.status === "truncated" ? "truncated" : "continuation-unresolved",
    }
  }
  const completed = input.candidates.filter((c) => c.status === "complete")
  if (completed.length === 0) {
    if (input.candidates.length > 0 && counts.truncated === 0) {
      return { ...base, verdict: "no-alternative", damageDelta: null, reason: "no-alternative" }
    }
    return { ...base, verdict: "undecidable", damageDelta: null, reason: "truncated" }
  }
  const comparable = completed.filter((c) => c.actionRightsUsed === input.actual.actionRightsUsed)
  if (comparable.length === 0) {
    return { ...base, verdict: "incomparable", damageDelta: null, reason: "incomparable-actionright" }
  }
  // t3 finding：分歧判定改为**路线间随机事件计数比较**（同假设下才可比）。
  const randomDiverged = comparable.some((c) => c.randomEventCount !== input.actual.randomEventCount)
  if (randomDiverged) {
    return { ...base, verdict: "undecidable", damageDelta: null, reason: "rng-divergent-unresolved" }
  }
  const actualDamage = damageTotalOf(input.actual)
  if (actualDamage === null) {
    return { ...base, verdict: "undecidable", damageDelta: null, reason: "info-hidden" }
  }
  let best: number | null = null
  for (const candidate of comparable) {
    const candidateDamage = damageTotalOf(candidate)
    if (candidateDamage === null) continue
    const delta = candidateDamage - actualDamage
    if (best === null || delta > best) best = delta
  }
  if (best === null) {
    return { ...base, verdict: "undecidable", damageDelta: null, reason: "info-hidden" }
  }
  if (best > 0) return { ...base, verdict: "advantage", damageDelta: best }
  if (best < 0) return { ...base, verdict: "disadvantage", damageDelta: best }
  return { ...base, verdict: "incomparable", damageDelta: 0, reason: "equal-damage" }
}

/**
 * 采样规则（协议 §5.7，冻结、不看结果）：每局按 `seq` 升序取满足任一条件的决策点，
 * 上限 12 个。
 *
 * 条件：`chosen` 为 `switchActive`；命中计划内带 `scoreWeights` 的规则；
 * `chosen` 为 `playCard` 且卡面 `modifierOnly` 或 `creates` 非空。
 * 只看决策点类别，不看胜负、不看伤害大小。
 */
export const ROUTE_SAMPLE_LIMIT = 12

export interface SampleCandidatePoint {
  seq: number
  chosen: { actionCase: string } | null
  ruleKey: string | null
  cardFaceModifierOnly: boolean
  cardFaceCreates: number
}

export function sampleRoutePoints(
  points: readonly SampleCandidatePoint[],
  opts: { scoreWeightRuleKeys?: ReadonlySet<string>; limit?: number } = {},
): SampleCandidatePoint[] {
  const limit = opts.limit ?? ROUTE_SAMPLE_LIMIT
  const weights = opts.scoreWeightRuleKeys ?? new Set<string>()
  const picked: SampleCandidatePoint[] = []
  for (const point of [...points].sort((a, b) => a.seq - b.seq)) {
    if (picked.length >= limit) break
    const chosen = point.chosen
    if (chosen === null) continue
    const bySwitch = chosen.actionCase === "switchActive"
    const byWeights = point.ruleKey !== null && weights.has(point.ruleKey)
    const byCard = chosen.actionCase === "playCard" && (point.cardFaceModifierOnly || point.cardFaceCreates > 0)
    if (bySwitch || byWeights || byCard) picked.push(point)
  }
  return picked
}

// ── 路线比较的渲染（C 段与离线报告同源）────────────────────────────────

/** 一行路线（人读；离线报告与 reflect 段落共用同一格式函数，防两处措辞漂移） */
export function formatRouteLine(route: RouteResult): string {
  const c = route.components
  const parts = [
    route.routeId,
    route.status,
    route.reasonCode,
    `actions=${route.actionRightsUsed}/${route.actionRightsBudget}`,
    `dmg=${c.damageToOpponent}`,
    `reaction=${c.reactionDamage === null ? "n/a" : c.reactionDamage}`,
    `aura=${c.auraApplied === null ? "n/a" : c.auraApplied}`,
    `summons=${c.summonsCreated}`,
    `heal=${c.healSelf}`,
    `energy=${c.energyDelta === null ? "n/a" : c.energyDelta}`,
    `dice=${c.diceSpent}`,
    `randomEvents=${route.randomEventCount}`,
    `stub=${route.settlement.opponentStub}`,
  ]
  if (route.note !== undefined) parts.push(`note=${route.note}`)
  return parts.join(" | ")
}
