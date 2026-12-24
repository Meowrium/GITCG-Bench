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
 * intent-machine — GamePlanV2 intent 层状态机的**唯一构造点**。
 *
 * 设计文档：docs/plans/2026-09-15-strategy-mesh-unification.md
 * §4.1（状态）、§4.2 A–C（判定 / 边 / 多入口恢复）、§4.3（horizon）、§4.5 要点 3。
 *
 * 为什么单独成模块：`plan-player-io.ts`（执行期）与 `plan-replay.ts`（静态回放）
 * **必须**共用同一个状态面——否则 patch 断言与 `plan:eval` 归因会被静默架空
 * （设计 §9.1 风险 3，r8 教训）。这与 `rule-chain.ts` 的 `combinedChain` 是
 * 同一手法：排序/转移语义只在这里写一次。本模块**纯函数、无 IO、无引擎依赖**：
 * 条件求值由调用方以 `evalAll` / `evalAny` 回调注入（执行期 = `evaluateWhenAll` /
 * `evaluateWhenAny` 配该层的 `PlanFieldContext`；回放侧同源回调）。
 *
 * 语义逐条对齐显式网参考实现（`packages/mcp/src/scoring/FragmentResolver.ts:306-371`，
 * 冻结的对照物）：
 * - A) 顺序：max_actions_reached → interrupt → success → fail；interrupt **不受**
 *   `horizon.min` 闸；success 先于 fail（胜平票给 success）；exit ⇒ 指针置 null。
 *   `horizon.min` **缺省（未声明）= 不闸**：success/fail 在进入后的第一个决策点即可触发
 *   （`game-plan-v2.ts` 的 `PlanIntentV2.horizon` 注记「缺省 = 无闸」；参考实现
 *   `FragmentResolver.ts:332` 的 `actions_taken >= min_actions` 在 min 缺省时等价于 0）。
 *   §4.2 伪码里「horizon.min 已声明」只是闸打开条件的写法，**不**表示未声明即永闭——
 *   按永闭读会让 `success_when` 在没写 horizon 的计划里变成死键（author 首轮最常犯的
 *   形态：意图只有判定没有 horizon）。`max` / `interrupt` / 边顺序不受本项影响。
 * - B) 出边：`priority` 降序（稳定排序，平票保声明顺序），首个 condition 全真者胜出；
 *   无命中 = 停留原意图（**不报 stuck、不退出**）。
 * - C) 多入口恢复：`entry_priority` 降序（校验 #5 保证全序），首个 `entry_when` 全真者
 *   进入；无匹配 = 保持无意图（**等价 V1 行为**：全部决策落全局链）。
 * - 判定类（success/fail/interrupt）是 **any-hold**（`.some`，空数组 = false）；
 *   入口/边条件是**合取**（`.every`，空数组 = 恒真）。二者不可混用。
 *
 * 作用域（§4.1）：`IntentSlotState` 是**对局作用域**——跨回合持续，**不**随
 * `roundNumber:currentTurn` 键变化复位（回合键只清回合作用域的东西）。每个树/层
 * （portfolio 的 general / single:<label>）各持自己的 slot，互不串扰（§4.6）。
 *
 * 每意图动作计数语义（§4.1 定稿 = per-entry）：进入（entry/edge）时
 * `actionsSinceEntry = 0`；每次**实际消费**一个动作 +1（`noteActionConsumed`，
 * 与 `actionsTakenThisTurn` 同址提交；`no_valid_action` 早退**不**计数）。
 * `horizon.min/max` 都按 per-entry 计数读。累计模式（跨 entry 累加）不采用。
 */

import type { WhenConditionV1 } from "./game-plan-v1.js"
import type {
  AfterExhaustedV2,
  IntentEdgeV2,
  IntentTransitionReasonV2,
  IntentVerdictV2,
  PlanIntentV2,
  PlanScriptV2,
  ScriptEventV2,
  ScriptPolicyV2,
  ScriptStepV2,
} from "./game-plan-v2.js"

/**
 * 单层（单树）的意图运行时状态（§4.1）。
 *
 * 生命周期 = 对局作用域：`currentIntentId` / `actionsSinceEntry` 只在
 * entry/edge/verdict 处变化，回合边界不动它们。静态回放侧按同一接口自建
 * 一份（每局一份，见 plan-replay），因此这里是**结构**而非行为容器。
 */
export interface IntentSlotState {
  /** 当前意图指针；null = 无活跃意图（决策落全局链 ⇒ 等价 V1） */
  currentIntentId: string | null
  /** 当前意图内的动作数（进入时清零） */
  actionsSinceEntry: number
  /**
   * 方案 B P1（§4.1）新增：意图内脚本的**游标**（`steps` 数组下标，0 = 尚未消费任何
   * 一步；`steps.length` = 已耗尽）。作用域与 `actionsSinceEntry` **完全相同**
   * （对局作用域、每层一份），只在进入/转移/判定/陈旧自愈处归零。
   *
   * 归因键 / trace 的步序 = 本游标值（`intent:<id>:script:<k>`，见 rule-key.ts 的
   * `script` 形态注记）；P1 只有主循环会推进它（D 步的尾部 skip-step 属 P2）。
   */
  scriptStepIndex: number
  /**
   * 方案 B P1（§4.1）新增：本次激活内脚本是否已作废（`abort` 后不再尝试）。
   * 进入/边/判定重新进入该意图时复位（`clearScriptProgress`）。
   */
  scriptAborted: boolean
}

export function emptyIntentSlot(): IntentSlotState {
  return { currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false }
}

/**
 * 脚本进度的归零（`scriptStepIndex` / `scriptAborted`）。
 *
 * **调用点 = `actionsSinceEntry` 的每一个归零点**（§4.1：脚本状态的作用域与 per-entry
 * 计数完全相同）：陈旧指针自愈 / A) 判定退出 / B) 边转移 / C) 入口进入 / resetIntentSlot。
 * 单一来源在此，避免四处散落 `= 0` 造成口径漂移。
 */
function clearScriptProgress(slot: IntentSlotState): void {
  slot.scriptStepIndex = 0
  slot.scriptAborted = false
}

/**
 * 意图索引：id → 意图（O(1) 指针解析）+ entry 仲裁序。
 * 计划在一次对局内不变，索引可造一次复用（执行期每层一个）。
 */
export interface IntentIndex {
  byId: ReadonlyMap<string, PlanIntentV2>
  /** `entry_priority` 降序（稳定：平票保声明顺序；校验 #5 保证全序） */
  entryOrder: readonly PlanIntentV2[]
}

/**
 * 意图执行策略（`PlanPlayerIOOptions.intentExecutionPolicy` 的同一字面集）。
 *
 * - `default`：现行原链（逐字节不变）；
 * - `entry-reeval/1`：停留在当前意图时，进入规则链前按 `entryOrder` 重评入口；
 * - `pre-fallback/1`：仅在即将回落到 phase / global / fallback 层时，在独立副本上
 *   试选同层其他就绪意图的可执行局部动作（借用一拍）。
 */
export type IntentExecutionPolicy = "default" | "entry-reeval/1" | "pre-fallback/1"

/** 按 `entryOrder` 列出全部 `entry_when` 成立的就绪意图（纯只读，无副作用） */
export function readyEntryIntents(
  index: IntentIndex,
  evalAll: (when: readonly WhenConditionV1[] | undefined) => boolean,
): PlanIntentV2[] {
  return index.entryOrder.filter((intent) => evalAll(intent.entry_when))
}

/** 空/缺省 intents ⇒ null（退化情形：整条意图通路 no-op，行为与 V1 等价） */
export function buildIntentIndex(intents: readonly PlanIntentV2[] | undefined): IntentIndex | null {
  if (!intents || intents.length === 0) return null
  const byId = new Map<string, PlanIntentV2>()
  for (const intent of intents) {
    if (!byId.has(intent.id)) byId.set(intent.id, intent)
  }
  const entryOrder = intents
    .map((intent, order) => ({ intent, order }))
    .sort((a, b) => b.intent.entry_priority - a.intent.entry_priority || a.order - b.order)
    .map((x) => x.intent)
  return { byId, entryOrder }
}

/** 出边按 `priority` 降序（稳定排序；校验 #3 保证同源唯一） */
export function sortedIntentEdges(intent: PlanIntentV2): IntentEdgeV2[] {
  return (intent.next ?? [])
    .map((edge, order) => ({ edge, order }))
    .sort((a, b) => b.edge.priority - a.edge.priority || a.order - b.order)
    .map((x) => x.edge)
}

/** 本决策点的意图步进结果（trace §4.4 的直接输入） */
export interface IntentStepResult {
  /** 本决策点生效的意图（局部规则来源）；null = 全局链决策 */
  activeIntentId: string | null
  /** 上一动作引发的转移/判定原因；null = 无变化（停留） */
  transition: IntentTransitionReasonV2 | null
  /** 转移来源意图（entry 时为 null；edge/verdict 时为被离开的意图 id） */
  from: string | null
  /** 判定触发记录（同一决策点至多一条；exit 才有） */
  verdict: { id: string; verdict: IntentVerdictV2 } | null
  /** 进入时点的 entry_priority（仅 transition === "entry" 时给出；溯源用） */
  entryPriority?: number
  /** Arm 1：本决策点发生入口重评切换时的来源/目标（仅 `entry-reeval/1`） */
  reeval?: { from: string; to: string; entryPriority: number }
}

export interface IntentStepOptions {
  /** 本层的意图索引；null = 无意图层（no-op） */
  index: IntentIndex | null
  /** 本层的状态槽（**原地更新**） */
  slot: IntentSlotState
  /** 合取求值器（entry_when / edge.condition；省略 = 恒真） */
  evalAll: (when: readonly WhenConditionV1[] | undefined) => boolean
  /** 析取求值器（success/fail/interrupt；省略/空 = false） */
  evalAny: (when: readonly WhenConditionV1[] | undefined) => boolean
  /** 执行策略（缺省 `default`）；`entry-reeval/1` 时启用入口重评 */
  executionPolicy?: IntentExecutionPolicy
}

/**
 * 推进一个决策点的 A–C 步（§4.2）。就地更新 `slot`，返回本决策点的意图视图。
 * 无意图层（index === null）时为恒等 no-op（V1 路径零行为 delta）。
 */
export function stepIntent(opts: IntentStepOptions): IntentStepResult {
  const { index, slot, evalAll, evalAny, executionPolicy = "default" } = opts
  if (index === null) {
    return { activeIntentId: slot.currentIntentId, transition: null, from: null, verdict: null }
  }

  let transition: IntentTransitionReasonV2 | null = null
  let from: string | null = null
  let verdict: IntentStepResult["verdict"] = null
  let entryPriority: number | undefined
  let reeval: IntentStepResult["reeval"]

  // 陈旧指针自愈（计划被替换 / id 不存在）：视为无意图，交给 C) 重新仲裁
  if (slot.currentIntentId !== null && !index.byId.has(slot.currentIntentId)) {
    slot.currentIntentId = null
    slot.actionsSinceEntry = 0
    clearScriptProgress(slot)
  }

  // ── A) 判定（顺序逐字照抄 FragmentResolver.ts:306-347）────────────────
  const current = slot.currentIntentId === null ? null : index.byId.get(slot.currentIntentId) ?? null
  if (current !== null) {
    const max = current.horizon?.max
    const min = current.horizon?.min
    // `horizon.min` **缺省 = 不闸**（§3.2 类型注记「缺省 = 无闸」；参考实现在 min 缺省时
    // 等价 `actions_taken >= 0`）：success/fail 在进入后的第一个决策点即可触发。
    // 声明了 min 才延迟；`max` / `interrupt` 都不看 min（顺序与闸口本项之外不变）。
    const minGateOpen = min === undefined || slot.actionsSinceEntry >= min
    if (max !== undefined && slot.actionsSinceEntry >= max) {
      verdict = { id: current.id, verdict: "max_actions_reached" }
      transition = "max_actions_reached"
    } else if (evalAny(current.interrupt_when)) {
      // interrupt 不受 min 闸约束（:318-328）
      verdict = { id: current.id, verdict: "interrupt" }
      transition = "interrupt_condition"
    } else if (minGateOpen && evalAny(current.success_when)) {
      // success 先于 fail（胜平票给 success，:330-347）
      verdict = { id: current.id, verdict: "success" }
      transition = "success_condition"
    } else if (minGateOpen && evalAny(current.fail_when)) {
      verdict = { id: current.id, verdict: "fail" }
      transition = "fail_condition"
    }
    if (verdict !== null) {
      from = current.id
      slot.currentIntentId = null
      slot.actionsSinceEntry = 0
      clearScriptProgress(slot)
    }
  }

  // ── B) 声明边（仅当 A) 未退出；FragmentResolver.ts:386-396）──────────
  if (current !== null && slot.currentIntentId !== null) {
    const edge = sortedIntentEdges(current).find((e) => evalAll(e.condition))
    if (edge !== undefined) {
      transition = "edge"
      from = current.id
      slot.currentIntentId = edge.to
      slot.actionsSinceEntry = 0
      clearScriptProgress(slot)
    }
    // 无命中 ⇒ 停留原意图（不报 stuck、不退出，§4.2 B 的明确语义）
    // Arm 1（entry-reeval/1）：仅在"仍停留在原意图（无判定/无显式边）"时重评入口。
    // 目标意图若只是当前意图本身 ⇒ 保留原计数与脚本游标；切换新意图 ⇒ 重置二者。
    // `horizon.min` 闸：min 缺省 = 不闸；max / interrupt 已在 A) 处理，不受影响。
    if (executionPolicy === "entry-reeval/1" && transition === null) {
      const min = current.horizon?.min
      const minGateOpen = min === undefined || slot.actionsSinceEntry >= min
      const topReady = minGateOpen
        ? index.entryOrder.find((intent) => evalAll(intent.entry_when))
        : undefined
      if (topReady !== undefined && topReady.id !== current.id) {
        slot.currentIntentId = topReady.id
        slot.actionsSinceEntry = 0
        clearScriptProgress(slot)
        transition = "entry"
        from = current.id
        entryPriority = topReady.entry_priority
        reeval = { from: current.id, to: topReady.id, entryPriority: topReady.entry_priority }
      }
    }
  }

  // ── C) 多入口恢复（A)/B) 之后仍无活跃意图时）────────────────────────
  if (slot.currentIntentId === null) {
    for (const intent of index.entryOrder) {
      if (!evalAll(intent.entry_when)) continue
      slot.currentIntentId = intent.id
      slot.actionsSinceEntry = 0
      clearScriptProgress(slot)
      transition = "entry"
      from = null
      entryPriority = intent.entry_priority
      break
      // 无匹配 ⇒ 保持无意图（等价 V1：全部决策落全局链）
    }
  }

  const result: IntentStepResult = { activeIntentId: slot.currentIntentId, transition, from, verdict }
  if (entryPriority !== undefined) result.entryPriority = entryPriority
  if (reeval !== undefined) result.reeval = reeval
  return result
}

/**
 * E) 动作后簿记（§4.2）：本次决策**实际消费**了一个动作（调用点与
 * `actionsTakenThisTurn = actionsSoFar` 的提交点同址；`no_valid_action` 早退
 * 不调用本函数）。无活跃意图的层不计数（该层没有"当前意图"可言）。
 */
export function noteActionConsumed(slot: IntentSlotState): void {
  if (slot.currentIntentId !== null) slot.actionsSinceEntry += 1
}

/** 全部 slot 指针置 null（异常自愈路径用：任何 A–C 异常 ⇒ currentIntentId := null，§4.3） */
export function resetIntentSlot(slot: IntentSlotState): void {
  slot.currentIntentId = null
  slot.actionsSinceEntry = 0
  clearScriptProgress(slot)
}

// ── 方案 B P1：意图脚本（宏动作序列）的解析（§4.2 D 步）──────────────────

/**
 * 条目级 trace 键 `script` 的事件载荷（trace.ts 的 `PlanTraceEntry.script`，
 * 去掉 `intent` 的本层部分；`intent` 由调用方从视图补上）。
 */
export interface ScriptEventBody {
  /**
   * 事件对应的步序（= `steps` 数组下标；`exhausted` / `restart` 恒 `steps.length`）。
   * `abort`（已作废时的复报）用当时的游标值（恒为合法的当前步下标）。
   */
  step: number
  event: ScriptEventV2
  /**
   * 仅策略类事件（`checkpoint_fail` / `step_miss`）落该键：
   * `checkpoint_fail` ∈ {abort, skip-step, fallback-to-rules}、`step_miss` ∈ {abort, next-step,
   * fallback-to-rules}（实际生效值——未知声明值 fail closed 成 `abort`）。
   * `abort` / `advance` / `exhausted` / `restart` 无 policy（事件本身即策略结果）。
   */
  policy?: ScriptPolicyV2
}

/**
 * 压入链头的一个脚本步（`rule-chain.ts` 的 `ChainLayerSpec.scriptSteps` 元素）。
 *
 * `index` = `steps` 数组下标，**同时**是该步的归因键尾号（`intent:<id>:script:<k>`）、
 * trace 的 `matchedRule.scriptStep`、以及 `ChainScopedRule.priority`（scope = "script"
 * 下 priority 的语义 = 步序，**不是** first-match 优先级，见 rule-key.ts 注记）。
 *
 * 口径说明（与规格书 §5.1 的一处措辞差异，已按 §4.2 的伪码校准）：§5.1 的表格写作
 * "1-based 步序"，但 §4.2 的伪码在**每一处**推进/判耗尽的算术里都用 0-based 游标
 * （`scriptStepIndex = rule.scriptStep + 1`、`exhausted` 的 `step = steps.length`）
 * ⇒ 本实现统一取 **0-based 游标值**（数组下标），否则游标算术与 exhausted 判据都错位。
 */
export interface ScriptStepRef {
  index: number
  step: ScriptStepV2
}

export interface ResolveScriptStepsOptions {
  /** 该层当前活跃意图（null = 无活跃意图 ⇒ 不解析） */
  intent: PlanIntentV2 | null
  /** 该层的状态槽（**原地更新**：checkpoint_fail 会置 scriptAborted） */
  slot: IntentSlotState
  /** checkpoint 求值器 = 与 `rule.when` / `entry_when` / `edge.condition` 同一个 `evaluateWhenAll` */
  evalAll: (when: readonly WhenConditionV1[] | undefined) => boolean
}

export interface ScriptResolution {
  /** 本决策点压入链头的脚本步；null = 本决策点没有可用的脚本步（交回局部规则链） */
  step: ScriptStepRef | null
  /**
   * 本决策点（该层）的**事件序列**（P2 起可能多个：连续 `skip-step` 的 checkpoint_fail
   * 之后若尾部走完即再落一个 `exhausted` / `restart`）。空数组 = 无事件（不该落 trace 的
   * `script` 键）。trace 的条目级 `script` 键取**序列末项**（终局事件）+ 完整序列
   * （trait `events`，仅 ≥2 项时落键 ⇒ P1 计划的 trace 形状逐字节不变）。
   */
  events: ScriptEventBody[]
}

/** `after_exhausted` 的生效值（缺省 = "fallback-to-rules" = P1 行为） */
function afterExhaustedOf(script: PlanScriptV2): AfterExhaustedV2 {
  return script.after_exhausted === "restart" ? "restart" : "fallback-to-rules"
}

/**
 * **耗尽落点**（§4.4，P2 的三个落点共用本函数：主循环 advance / 主循环 next-step
 * 推过末步 / D 步尾部 skip-step）：
 * - `after_exhausted = "fallback-to-rules"`（缺省）⇒ 游标固定到 `steps.length` 并落
 *   **一次** `exhausted`（此后 D 步见游标已到末步不再给步 ⇒ 不会重复）；
 * - `after_exhausted = "restart"` ⇒ 游标**归零**并落**一次** `restart`
 *   （与 `exhausted` **合一**：同一拍只落 `restart`，`exhausted` 不再重复——本批裁定，
 *   见 game-plan-v2.ts 的 AfterExhaustedV2 注记）。归零后脚本可再次完整跑一轮，
 *   故 `restart` 在整局里可出现多次（每次耗尽恰好一次）。
 *
 * `step` = 该事件的步序（= 耗尽那一刻的游标值 = `steps.length`；与 §4.2 伪码一致）。
 */
export function noteScriptExhausted(slot: IntentSlotState, script: PlanScriptV2): ScriptEventBody {
  if (afterExhaustedOf(script) === "restart") {
    slot.scriptStepIndex = 0
    return { step: script.steps.length, event: "restart" }
  }
  slot.scriptStepIndex = script.steps.length
  return { step: script.steps.length, event: "exhausted" }
}

/** `after_exhausted` 的对外读法（trace/mesh 读数与执行期同一判据） */
export function afterExhaustedModeOf(script: PlanScriptV2 | undefined): AfterExhaustedV2 {
  return script === undefined ? "fallback-to-rules" : afterExhaustedOf(script)
}

/**
 * D) 脚本解析（§4.2，**纯函数**、无 IO、无引擎依赖；`plan-player-io` 与将来的离线
 * 消费侧共用同一构造点）。
 *
 * 语义（P2 全开，务必逐条对齐 §3.3 的策略值定义表 + §4.2 伪码）：
 * - **游标当前步优先**：从 `steps[scriptStepIndex]` 起考察；`checkpoint` 通过**即停**
 *   （评审修订：不预扫"尚不该轮到"的后续步——它们的 checkpoint 必须在"轮到它、上一步
 *   已落地"的新 state 上求值）；
 * - checkpoint **先于** then 匹配；不全真 ⇒ 按 `on_checkpoint_fail`：
 *   - `abort`（缺省）⇒ `scriptAborted = true`，事件 `checkpoint_fail(policy=abort)`，交回局部链；
 *   - `fallback-to-rules` ⇒ 事件 `checkpoint_fail(policy=fallback-to-rules)`，**游标不动**，
 *     下个决策点再从这里试；
 *   - `skip-step` ⇒ 事件 `checkpoint_fail(policy=skip-step)`，**游标前进 1**（§3.3 表格首列：
 *     "跳过当前步，在同一决策点继续考察下一步"），在本决策点内继续考察下一步；
 *   - 任何**未知值** fail closed 同 `abort`（validate #18 硬拒收，运行期 never-throw 不抛）；
 * - 已作废（`scriptAborted`）⇒ 本决策点报一次 `abort` 事件、交回局部规则链；
 * - **尾部落点**：若 skip-step 把游标一路推到 `steps.length`（尾部全是 skip-step）⇒
 *   落 `exhausted` / `restart`（`noteScriptExhausted`），且**不在同一决策点重跑**
 *   （restart 只归零游标：同一拍再循环会在"checkpoint 恒假 + skip-step + restart"下
 *   无限自旋）；
 * - 游标已在 `steps.length`（已耗尽且非 restart）⇒ 无事件（**不重复报**：越过末步那一刻
 *   已恰好报过一次）；
 * - 任何形态畸形（steps 非数组/空、步非对象）一律当"无脚本"处理（静默 no-op）——
 *   这些形态由 validate 硬拒收（#13/#14），运行期不得抛。
 *
 * **skip-step 的游标持久化（与本批伪码的一处偏差，已按 §3.3 表格校准）**：§4.2 的伪码
 * 在 skip-step 分支只 `k += 1` 而**不**写回 `slot.scriptStepIndex`，只在尾部 exhausted
 * 时写回——那样被跳过的步会在**每个**后续决策点被重新考察（"跳过"退化为"每次重判"，
 * 且 trace 会重复落同一批 skip-step 事件）。§3.3 的表格明写 skip-step 的游标"前进 1"
 * ⇒ 本实现在 checkpoint 通过、把某个（跳过后轮到的）步压入链头时，**一并把跳过的游标
 * 写回**（`slot.scriptStepIndex = k`）；abort / fallback-to-rules 仍严格不动游标。
 */
export function resolveScriptSteps(opts: ResolveScriptStepsOptions): ScriptResolution {
  const { intent, slot, evalAll } = opts
  const script = intent?.script
  if (script === undefined || !Array.isArray(script.steps) || script.steps.length === 0) {
    return { step: null, events: [] }
  }
  const steps = script.steps
  // 本次激活内已作废：本决策点（及本激活剩余决策点）交给局部规则链
  if (slot.scriptAborted) {
    return { step: null, events: [{ step: slot.scriptStepIndex, event: "abort" }] }
  }
  let k = slot.scriptStepIndex
  const events: ScriptEventBody[] = []
  // 已耗尽（且非 restart）：游标停在 steps.length ⇒ 不重复报事件
  if (!Number.isInteger(k) || k < 0 || k > steps.length) return { step: null, events: [] }
  while (k < steps.length) {
    const step = steps[k]
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      // 畸形步：当"无脚本"（validate #14 硬拒收；此处静默 no-op，不抛）
      return { step: null, events }
    }
    if (!evalAll(step.checkpoint)) {
      const declared = step.on_checkpoint_fail
      const policy: ScriptPolicyV2 = declared === "skip-step" || declared === "fallback-to-rules" ? declared : "abort"
      if (policy === "skip-step") {
        // 跳过本步：游标前进 1，在**同一决策点**继续考察下一步（§3.3）
        events.push({ step: k, event: "checkpoint_fail", policy: "skip-step" })
        k += 1
        continue
      }
      if (policy === "fallback-to-rules") {
        // 本决策点交给局部链；游标**不动**（下个决策点再从这里试）
        events.push({ step: k, event: "checkpoint_fail", policy: "fallback-to-rules" })
        return { step: null, events }
      }
      slot.scriptAborted = true
      events.push({ step: k, event: "checkpoint_fail", policy: "abort" })
      return { step: null, events }
    }
    // checkpoint 通过：提交本次跳过的步（§3.3 表格：skip-step 的游标前进 1）——通过即停，不预扫后续步
    if (k !== slot.scriptStepIndex) slot.scriptStepIndex = k
    return { step: { index: k, step }, events }
  }
  // 走到这里 = 尾部全部 skip-step（k === steps.length）且此前未耗尽 ⇒ 耗尽落点③
  if (slot.scriptStepIndex < steps.length) events.push(noteScriptExhausted(slot, script))
  return { step: null, events }
}
