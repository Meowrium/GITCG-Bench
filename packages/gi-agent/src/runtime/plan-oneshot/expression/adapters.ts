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
 * 封闭表达式组件的**读取适配层**：把现有只读接口注入求值器。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` §6。三条边界：
 * 1. 字段读取只经 `fields.ts` 的 `resolvePlanField`（**不**新增任意字符串路径，字段仍
 *    逐个注册在白名单里）；机制端点只经 `opening-probe.ts` 的 `openingEndpointValueOf`
 *    （表达式只能得到数值或不可读，拿不到 `OpeningOutcomeRow` 的其余字段）；
 * 2. 适配器**不补全**调用方的上下文：玩家视角 state 必须由 `exposeState` 生成，
 *    回合内历史计数、公开牌表、卡面数据由调用方注入——缺就不可读，不伪造默认值；
 * 3. 求值器本身不接收原始 `GameState`：本文件只接收已经投影好的 `PlanFieldContext` /
 *    `OpeningOutcomeRow` / 只读快照。
 */

import { GiTcgError } from "@gi-tcg/core"
import { resolvePlanField, type PlanFieldContext } from "../fields.js"
import { openingEndpointValueOf, type OpeningEndpointKey } from "../opening-probe.js"
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import type {
  PlanExprContext,
  PlanExprFieldView,
  PlanExprLayerKey,
  PlanExprPerspective,
  PlanExprValue,
  PlanIntentExprSnapshot,
} from "./types.js"

/**
 * 读取层配置错误（调用方代码问题，不是数据问题）。
 *
 * 表达式组件对**输入数据**一律不抛异常（校验返回 issues、求值返回 `unavailable`）；
 * 只有在上下文构造这一步才会抛：把 `omniscient` 或畸形视角交给读取层属于编程错误，
 * 交给数据通道会变成"静默按 player 处理"的隐蔽错误。
 */
export class PlanExprContextError extends GiTcgError {}

// ── 字段视图：视角与字段上下文绑定（A）────────────────────────────────
//
// 为什么要工厂而不是让调用方各传各的：`perspective` 描述的是**读取层的性质**。玩家视角的
// 字段上下文必须来自 `exposeState` 的脱敏投影；如果允许"上下文 + 视角"分别传入，任何一处
// 写错都会让玩家视角结果实际读到隐藏信息，而结果本身还标着 `perspective="player"`。
// 因此：视图工厂固定视角并（对玩家视角）校验脱敏形态；上下文构造器只接受视图。

/** 玩家视角字段视图：校验通过后由 `createPlayerFieldView` 产出 */
export function createPlayerFieldView(context: PlanFieldContext): PlanExprFieldView {
  assertPlayerVisibleState(context)
  return Object.freeze({ perspective: "player", context })
}

/**
 * 全知视角字段视图（独立实验上下文）。
 *
 * 仍只接收**已投影**的 `PlanFieldContext`（本组件的求值器从不接收原始 `GameState`）；
 * 全知调用的语义由调用方用 `exposeState` 之外的投影方式自行构造，产物必须按
 * `transferable=false` 隔离，不得进入玩家视角计划或 `engine-only` 反思输入。
 */
export function createOmniscientFieldView(context: PlanFieldContext): PlanExprFieldView {
  if (context === null || typeof context !== "object" || context.state === null || typeof context.state !== "object") {
    throw new PlanExprContextError("omniscient field view requires a PlanFieldContext carrying a projected state")
  }
  if (Array.isArray((context.state as unknown as { readonly players?: unknown }).players)) {
    throw new PlanExprContextError("omniscient field view refused a raw GameState (players[]): project it to PbViewState before constructing the expression context")
  }
  if (!Array.isArray((context.state as unknown as { readonly player?: unknown }).player)) {
    throw new PlanExprContextError("omniscient field view requires a projected state (state.player[] missing)")
  }
  if (context.side !== 0 && context.side !== 1) {
    throw new PlanExprContextError(`field context side must be 0 or 1 (got ${String(context.side)})`)
  }
  return Object.freeze({ perspective: "omniscient", context })
}

/**
 * 玩家视角脱敏形态校验。
 *
 * 判据来自 `core/src/io.ts` 的 `exposeState`：
 * - 顶层必须是 `player[]`（原始 `GameState` 是 `players[]`）⇒ 直接拒绝；
 * - 对手骰面必须是 `UNSPECIFIED`(0)：`p.dice.map(() => PbDiceType.UNSPECIFIED)`；
 * - 隐藏实体（对手手牌、双方牌堆）的 `definitionId` 必须是 0：`exposeEntity(..., hide=true)`；
 * - 原始实体带 `definition` 对象（投影只给 `definitionId`）⇒ 拒绝。
 *
 * 缺字段（旧语料 / 测试桩）按"没有可泄漏的信息"处理，不误判——真正的泄漏形态是
 * **可见值**，不是缺键。
 */
function assertPlayerVisibleState(context: PlanFieldContext): void {
  if (context === null || typeof context !== "object") {
    throw new PlanExprContextError("player field view requires a PlanFieldContext")
  }
  const state = context.state
  if (state === null || typeof state !== "object") {
    throw new PlanExprContextError("player field view requires a field context carrying a player-visible state")
  }
  const raw = state as unknown as { readonly players?: unknown }
  if (Array.isArray(raw.players)) {
    throw new PlanExprContextError(
      "player field view refused a raw GameState (players[]): call exposeState(side, state) first — the expression component never reads the unredacted state",
    )
  }
  const players = (state as unknown as { readonly player?: unknown }).player
  if (!Array.isArray(players)) {
    throw new PlanExprContextError("player field view requires a PbViewState (state.player[] missing)")
  }
  const side = context.side
  if (side !== 0 && side !== 1) throw new PlanExprContextError(`field context side must be 0 or 1 (got ${String(side)})`)
  const opponent = players[side === 0 ? 1 : 0] as { readonly dice?: unknown; readonly handCard?: unknown; readonly pileCard?: unknown } | undefined
  const self = players[side] as { readonly pileCard?: unknown } | undefined
  if (opponent !== undefined && opponent !== null) {
    // 对手骰面：所有骰都必须被置为 UNSPECIFIED(0)
    const dice = opponent.dice
    if (Array.isArray(dice)) {
      for (const die of dice) {
        if (typeof die === "number" && die !== 0) {
          throw new PlanExprContextError(
            `player field view refused an unredacted opponent dice face (${String(die)}): exposeState must mark every opponent die UNSPECIFIED`,
          )
        }
      }
    }
    assertHiddenEntities(opponent.handCard, "opponent hand")
    assertHiddenEntities(opponent.pileCard, "opponent pile")
  }
  if (self !== undefined && self !== null) assertHiddenEntities(self.pileCard, "own pile")
}

/** 隐藏实体区：只允许 `definitionId === 0`（或未给出），且不得带原始 `definition` 对象 */
function assertHiddenEntities(entities: unknown, label: string): void {
  if (entities === null || entities === undefined || !Array.isArray(entities)) return
  for (const entity of entities) {
    if (entity === null || typeof entity !== "object") continue
    const record = entity as { readonly definition?: unknown; readonly definitionId?: unknown }
    if (record.definition !== undefined) {
      throw new PlanExprContextError(`player field view refused a raw entity in ${label}: the exposed state carries definitionId, not definition`)
    }
    if (typeof record.definitionId === "number" && record.definitionId !== 0) {
      throw new PlanExprContextError(
        `player field view refused a revealed entity in ${label} (definitionId=${record.definitionId}): exposeState must hide it (definitionId=0)`,
      )
    }
  }
}

/** 字段读取器：`resolvePlanField` 的只读薄封装（`undefined` = 不可读） */
export function createPlanFieldReader(fieldContext: PlanFieldContext): (field: string) => PlanExprValue | undefined {
  return (field: string): PlanExprValue | undefined => resolvePlanField(field, fieldContext)
}

/** 机制端点读取器：`openingEndpointValueOf` 的只读薄封装（`null` = 不可读） */
export function createOpeningMechanicReader(row: OpeningOutcomeRow): (endpoint: OpeningEndpointKey) => number | null {
  return (endpoint: OpeningEndpointKey): number | null => openingEndpointValueOf(row, endpoint)
}

/**
 * V2 快照读取器：返回**同一个**只读快照（`undefined` = 本上下文没有 V2 上下文）。
 *
 * 快照由 `v2-context.ts` 构造；本函数不解析计划、不推状态机、不改 slot。
 */
export function createIntentReader(
  snapshot: PlanIntentExprSnapshot | undefined,
): () => PlanIntentExprSnapshot | undefined {
  return (): PlanIntentExprSnapshot | undefined => snapshot
}

/**
 * `createPlanExprContext` 的入参。
 *
 * 视角的来源有两条互斥通道：
 * 1. **有字段** ⇒ 传 `fieldView`（视角由视图工厂固定，上下文由视图携带）。此时可再传
 *    `perspective` 但必须与视图一致，否则抛错（不允许"声明一个视角、读另一份数据"）。
 * 2. **无字段**（纯 literal / 纯 mechanic 指标）⇒ 显式传 `perspective`。
 */
export interface PlanExprContextOptions {
  /** 字段视图（`createPlayerFieldView` / `createOmniscientFieldView`）；视角从它派生 */
  fieldView?: PlanExprFieldView
  /** 无字段视图时的显式视角（`player` / `omniscient`） */
  perspective?: PlanExprPerspective
  /** 开局机制行（缺省 ⇒ 机制端点不可读，不补 0） */
  mechanicsRow?: OpeningOutcomeRow
  /** V2 单层只读快照（缺省 ⇒ 意图节点 `intent-context-unavailable`） */
  intent?: PlanIntentExprSnapshot
  /**
   * 本上下文声明的层；**提供 `intent` 时必填**（缺省抛错）。
   *
   * 快照携带的是某一层的状态，没有声明层就无法确认读的是哪一层——不允许默认选 general
   * 或判定层。快照层与声明层不一致 ⇒ 求值落 `intent-context-unavailable`。
   */
  intentLayer?: PlanExprLayerKey
}

/**
 * 组装求值上下文。
 *
 * 每种读取器的缺省值都是"不可读"（`undefined` / `null`），**没有**任何"缺上下文就按
 * 0 / false 算"的回落：某个调用场景只支持字段而不支持机制端点时，机制节点如实不可读。
 *
 * 视角绑定（见 {@link PlanExprFieldView}）：提供 `fieldView` 时视角由视图派生；显式
 * `perspective` 与视图不一致 ⇒ 抛 {@link PlanExprContextError}。提供 `intent` 时
 * `intentLayer` 必填 ⇒ 抛 {@link PlanExprContextError}（V2 层绑定不得静默缺省）。
 */
export function createPlanExprContext(options: PlanExprContextOptions): PlanExprContext {
  if (options === null || typeof options !== "object") {
    throw new PlanExprContextError("plan expression context requires an options object")
  }
  const fieldView = options.fieldView
  let perspective: PlanExprPerspective
  if (fieldView !== undefined) {
    const view = assertFieldView(fieldView)
    if (options.perspective !== undefined && options.perspective !== view.perspective) {
      throw new PlanExprContextError(
        `perspective "${String(options.perspective)}" contradicts the field view perspective "${view.perspective}": the perspective must describe the actual reading layer`,
      )
    }
    perspective = view.perspective
  } else if (isPerspective(options.perspective)) {
    perspective = options.perspective
  } else {
    throw new PlanExprContextError(
      `plan expression context requires a fieldView or an explicit perspective "player" / "omniscient" (got ${String(options.perspective)})`,
    )
  }
  if (options.intent !== undefined && options.intentLayer === undefined) {
    throw new PlanExprContextError(
      "an intent snapshot requires an explicit intentLayer (\"\" / \"general\" / \"single:<label>\"): the layer must never be defaulted",
    )
  }
  const fieldContext = fieldView?.context
  const mechanicsRow = options.mechanicsRow
  const readField =
    fieldContext === undefined ? (): PlanExprValue | undefined => undefined : createPlanFieldReader(fieldContext)
  const readMechanic =
    mechanicsRow === undefined
      ? (): number | null => null
      : createOpeningMechanicReader(mechanicsRow)
  const context: PlanExprContext = {
    perspective,
    readField,
    readMechanic,
    readIntent: createIntentReader(options.intent),
    ...(fieldContext === undefined ? {} : { fieldContext }),
    ...(options.intentLayer === undefined ? {} : { intentLayer: options.intentLayer }),
  }
  return context
}

/** 字段视图形态校验（第三方手工构造的视图也要过这一关） */
function assertFieldView(fieldView: PlanExprFieldView): PlanExprFieldView {
  if (fieldView === null || typeof fieldView !== "object") {
    throw new PlanExprContextError("fieldView must be an object produced by createPlayerFieldView / createOmniscientFieldView")
  }
  if (!isPerspective(fieldView.perspective)) {
    throw new PlanExprContextError(`fieldView.perspective must be "player" or "omniscient" (got ${String(fieldView.perspective)})`)
  }
  const context = fieldView.context
  if (context === null || typeof context !== "object") {
    throw new PlanExprContextError("fieldView.context must be a PlanFieldContext")
  }
  // 玩家视角视图必须过脱敏校验：不能靠"构造时忘了调工厂"绕过
  if (fieldView.perspective === "player") assertPlayerVisibleState(context)
  return fieldView
}

function isPerspective(value: unknown): value is PlanExprPerspective {
  return value === "player" || value === "omniscient"
}
