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
 * GamePlanV2 — GamePlanV1 + intent 层（网状策略的 schema）。
 *
 * 设计文档：docs/plans/2026-09-15-strategy-mesh-unification.md §3.1（类型）、
 * §3.2（逐字段语义）、§2.2（术语映射：本层用词是 **intent**，刻意避开 "window"）。
 * 校验规则 #1–#11 在 validate.ts（V1 路径逐字节不变）。
 *
 * 形态要点（新设计）：
 * - 意图网与全局规则链**共同**构成唯一决策面（D-6）；V1 是它的退化情形
 *   （`intents` 省略/为 `[]` ⇒ 全部决策落到全局链，语义与 V1 逐步等价）。
 * - 顺序无语义：一切顺序由 `entry_priority` / `IntentEdgeV2.priority` 决定，
 *   `intents[]` 数组顺序不得偷偷变成优先级（对齐显式网 `nodes` 数组的口径）。
 * - `kind` / `evidence` 是纯元数据，不进入执行分支也不进入打分。
 */

import type { ActionSpecV1, DecisionRuleV1, GamePlanV1, HandPolicyV1, WhenConditionV1 } from "./game-plan-v1.js"
import { formatRuleKey } from "./rule-key.js"

/**
 * 新设计：intent 层的 kind 词表。与显式网 `node.kind` 同值
 * （`packages/tactic-mcp/schemas/decision-shard-v1.schema.json:239-242`），
 * 但 **v2.0 无执行效果**（不产生 `plan-search.ts` 那种 kind → 打分权重耦合）。
 */
export type IntentKindV2 = "setup" | "pivot" | "convert" | "burst" | "survive" | "exit"

/** 意图转移原因（trace 的 `intent.transition`；逐字继承显式网 + `edge`/`plan_end`） */
export type IntentTransitionReasonV2 =
  /** 多入口仲裁进入 */
  | "entry"
  /** 声明边转移 */
  | "edge"
  | "success_condition"
  | "fail_condition"
  | "interrupt_condition"
  | "max_actions_reached"
  /** 对局结束（notify 的 finished 分支） */
  | "plan_end"

/** 窗口判定（success/fail/interrupt）的胜负值（trace `intentVerdict.verdict`） */
export type IntentVerdictV2 = "success" | "fail" | "interrupt" | "max_actions_reached"

/**
 * 意图的**阶段类别**（V4；提案 §全周期状态机结构约束）。
 *
 * 闭集 `opening`（开局分叉）/ `convert`（中盘爆发或阵亡变轴）/ `close`（残局斩杀或控制锁定）。
 * 本键是**纯标注**：v4.0 不参与执行与打分，只供「通用层意图必须覆盖三类阶段」的静态检查
 * 读取（该检查属阶段三的提示词与结构校验，本阶段只提供字段与取值域校验）。
 */
export type IntentPhaseClassV4 = "opening" | "convert" | "close"

/** 声明边：condition 复用 when 求值器（空数组 = 恒真，同 fields.ts 的 `evaluateWhenAll` 语义） */
export interface IntentEdgeV2 {
  /** 与 DecisionRuleV1.when / GamePlanPhaseV1.when 同形：外层数组 = 合取 */
  condition: WhenConditionV1[]
  /** 目标意图 id；必须存在于本计划的 intents 中（校验期边闭合性，规则 #2） */
  to: string
  /** 数值越大越先求值；同源边内唯一（不是全局唯一，规则 #3） */
  priority: number
}

/**
 * 脚本步的策略值（`on_step_miss` / `on_checkpoint_fail`，§3.3 的"三个策略值"）。
 *
 * - `abort`：脚本在本次激活内作废（`scriptAborted = true`），本决策点（及本激活剩余
 *   决策点）交给该意图的局部规则链；游标冻结，进入/边/判定重新进入时复位；
 * - `next-step`（仅 `on_step_miss`）：跳过当前步、在**同一决策点**继续考察下一步；
 * - `skip-step`（仅 `on_checkpoint_fail`）：同上（checkpoint 版）；
 * - `fallback-to-rules`（两者皆可）：本决策点交给局部规则链，**游标不动**，
 *   下个决策点再从这里试。
 *
 * **值域是逐键封闭的**（P2 起全开，validate #18）：
 * `on_step_miss ∈ {abort, next-step, fallback-to-rules}`、
 * `on_checkpoint_fail ∈ {abort, skip-step, fallback-to-rules}`（两个集合**不对称**：
 * next-step 对 checkpoint 无意义、skip-step 对 then 零命中无意义）。缺省 = `abort`
 * （安全默认：除"冻结并交回局部链"外无任何副作用）。
 */
export type ScriptPolicyV2 = "abort" | "next-step" | "skip-step" | "fallback-to-rules"

/**
 * 脚本耗尽（游标越过末步）后的行为（`PlanScriptV2.after_exhausted`，§3.3）：
 * - `fallback-to-rules`（**缺省**）：交回该意图的局部规则链（= P1 行为，逐字节等价）；
 * - `restart`（P2 新增）：**游标归零重跑**（可重复的 combo 循环：burst → 充能 → burst）。
 *   trace 事件 = `restart`（与 `exhausted` 同一拍**合一**：只落 `restart` 一个事件，
 *   见 `intent-machine.ts` / `plan-player-io.ts` 的注记）。**有无限循环风险**：
 *   `horizon.max` 是唯一的动作数硬顶，故 restart 且意图无 `horizon.max` 时 validate
 *   给一条非阻断 warning（#20d）。
 */
export type AfterExhaustedV2 = "fallback-to-rules" | "restart"

/**
 * trace 的脚本事件词表（§5.1 的 P1 词表 + P2 增 `restart`，条目级 `script.event`）：
 * - `advance`：本决策点消费了一个脚本步（游标推进，未越过末步）；
 * - `step_miss`：`checkpoint` 全真但 `then` 零命中（照常记 `thenMiss`）；
 * - `checkpoint_fail`：轮到此步时 `checkpoint` 不全真（**不**记 `thenMiss`）；
 * - `abort`：本次激活的脚本已作废（`scriptAborted`），本决策点直接交回局部规则链；
 * - `exhausted`：游标越过末步且 `after_exhausted = "fallback-to-rules"` ⇒ 交回局部链；
 * - `restart`（P2）：游标越过末步且 `after_exhausted = "restart"` ⇒ 游标归零重跑。
 *   `exhausted` 与 `restart` **互斥**（同一拍只落一个；"游标越过末步恰好一次"不变量
 *   对两者分别成立，三个落点见 `intent-machine.ts`）。
 */
export type ScriptEventV2 = "advance" | "step_miss" | "checkpoint_fail" | "abort" | "exhausted" | "restart"

/**
 * 脚本步（§3.3 的 `ScriptStepV2`）。
 *
 * **数组序破例声明**（§3.3 口径级）：`script.steps[]` 是 V2 里**唯一**数组序有语义的
 * 位置——步**没有** `priority` 字段（校验 #14 直接拒收该键）。`intents[]` / `next[]`
 * 的"顺序无语义"纪律不变。
 */
export interface ScriptStepV2 {
  /** 人读 + trace 标识；charset 同 intent id（禁 `:`，脚本内唯一，校验 #15）。**不参与归因键** */
  id?: string
  /** 本步门槛（本轮到此步的那一刻求值，先于 `then` 匹配）；省略/[] = 恒真 */
  checkpoint?: WhenConditionV1[]
  /** 逐字复用 `DecisionRuleV1.then` 的封闭集（校验 #16 走同一实现） */
  then: ActionSpecV1
  /** 人类可读理由（非空；进执行日志与赛后归因，与 `DecisionRuleV1.reason` 同纪律） */
  reason: string
  /** `checkpoint` 全真但 `then` 零命中时的行为；缺省 `abort`（值域见 ScriptPolicyV2） */
  on_step_miss?: ScriptPolicyV2
  /** `checkpoint` 不全真时的行为；缺省 `abort`（值域见 ScriptPolicyV2） */
  on_checkpoint_fail?: ScriptPolicyV2
}

/**
 * 意图内的宏动作序列（`PlanIntentV2.script`，§3.2/§3.3）。
 *
 * 键面（P2）= `{ steps, after_exhausted? }`（P1 只有 `steps`；`after_exhausted` 是
 * P2 的"只增可选键"，**省略 = `fallback-to-rules` = P1 逐字节行为**）。语义上脚本整体
 * 前置到该意图局部规则链**之前**（脚本 > 局部规则 > 相位/全局规则，`rule-chain.ts` 的局部块头）。
 */
export interface PlanScriptV2 {
  /** 数组序 = 执行序；非空（校验 #14） */
  steps: ScriptStepV2[]
  /** 全部步骤走完后的行为；缺省 `fallback-to-rules`（= P1 行为） */
  after_exhausted?: AfterExhaustedV2
}

export interface PlanIntentV2 {
  /** 全局唯一；charset 同 PHASE_ID_RE = /^[A-Za-z0-9_-]+$/（validate.ts 的 PHASE_ID_RE，禁 `:`） */
  id: string
  /** 可选语义标注；v2.0 不进入执行/打分 */
  kind?: IntentKindV2
  /** 人读标签，进 trace/prompt */
  label?: string
  /** 多入口激活条件；省略或 [] = 恒真（低优先级恒真入口会被遮蔽，校验规则 #4） */
  entry_when?: WhenConditionV1[]
  /** 入口仲裁优先级（数值大者先）；同计划内唯一（校验规则 #5） */
  entry_priority: number
  /** 局部规则链：与全局 rules 完全同一 schema（含 sets/setsTurn） */
  rules: DecisionRuleV1[]
  /**
   * 宏动作序列（option sequences，2026-09-30 方案 B P1）：**增量可选键**，与 `rules`
   * 平级。不含该键的计划 = 改动前行为**逐字节等价**。
   *
   * 执行语义（§4.2 D 步 + 主循环脚本分支）：脚本步作为该意图局部块的头（在校验
   * `rules` 之前）；每一步的 `checkpoint` 在"轮到此步"的决策点求值，首个全真步成为
   * 本决策点的候选；`then` 零命中按 `on_step_miss`、`checkpoint` 不全真按
   * `on_checkpoint_fail`（P1 只有 `abort`）。脚本**不得**越权退出意图：A–C
   * （判定/边/多入口）在每个决策点先于脚本，`fail_when` / `interrupt_when` /
   * `horizon.max` / `next` 边永远优先（§4.3 的结构性安全性质）。
   *
   * 覆盖面（§4.6）：只参与 `choosePlanAction`（`method=action`）；chooseActive /
   * switchHands / rerollDice / selectCard 四类决策逐字节不变。
   */
  script?: PlanScriptV2
  /** 声明出边；省略 = 无出边（不是错误） */
  next?: IntentEdgeV2[]
  /** 窗口判定（any-hold 语义）；success 先于 fail 求值 */
  success_when?: WhenConditionV1[]
  fail_when?: WhenConditionV1[]
  interrupt_when?: WhenConditionV1[]
  /** 动作数闸：min 闸住 success/fail，max 强制退出；缺省 = 无闸（校验规则 #6） */
  horizon?: { min?: number; max?: number }
  /**
   * 来源溯源（v26 `RuntimeWindowLine.evidence.source` 的收敛子集）。
   * v2.0 只产 `author` / `skeleton`；`self_play_cluster` / `combat_window` 为 schema
   * 预留值（D-8 明确超出 scope，但作为**合法值**被接受，见下）。
   *
   * 勘误（F12，2026-09-20）：本键**会被校验**——validate.ts 的规则 **#12**
   * （validateIntents:964-980 / intentStructuralIssues）校 `source` 闭词表与
   * `confidence ∈ [0,1]`。旧注释写"#1–#11 不校验本键"与实现矛盾（#12 是后加的增量规则）。
   */
  evidence?: {
    source: "author" | "skeleton" | "self_play_cluster" | "combat_window"
    confidence?: number
  }
  /**
   * 阶段类别标注（V4；**增量可选键**）。取值域见 `IntentPhaseClassV4`
   * （opening / convert / close）。纯标注：不参与执行与打分，供阶段三的「通用层意图必须
   * 覆盖 opening / convert / close 三类阶段」静态检查读取。省略 ⇒ 旧计划零影响。
   */
  phaseClass?: IntentPhaseClassV4
  /**
   * 是否允许**为抢下回合先手提前结束回合**（V4；**增量可选键**，提案 L140 的
   * `allowEarlyEndForInitiative`）。`turn-solver.ts` 模块三消费：仅当本拍 `stepIntent`
   * 返回的 `verdict` 判本意图 `success` 且本键为 `true`、且 `!opponent.declaredEnd` 时，
   * 才允许提交提前 `declareEnd`。省略 = `false`（旧行为，绝不提前结束）。
   */
  allowEarlyEndForInitiative?: boolean
  /**
   * 意图级手牌策略（V4；**增量可选键**，与顶层 `GamePlanV1.handPolicy` 同形）。覆盖顺序见
   * `HandPolicyV1`（意图 > 顶层）。省略 ⇒ 旧计划逐字节不变。进 `computePlanId` 与
   * `v4BehaviorId`。
   */
  handPolicy?: HandPolicyV1
}

/** 新设计：GamePlanV2 = GamePlanV1 + intents + 可选全局反射层（version 是唯一判别键） */
export interface GamePlanV2 extends Omit<GamePlanV1, "version"> {
  version: "GamePlanV2"
  /** 意图网；省略或 [] ⇒ 与 GamePlanV1 语义等价（退化单默认意图） */
  intents?: PlanIntentV2[]
  /**
   * Tier 0 全局反射规则：跨模式必杀与紧急保命不变量。
   *
   * 在执行期与静态回放中都排在活跃脚本步、意图局部规则、phase 与全局默认规则之前。
   * 省略或 [] 不增加任何链条目；旧计划的执行、归因键与 planId 因此保持原样。
   */
  reflexRules?: DecisionRuleV1[]
}

/** 任一版本的 GamePlan（校验器/装载侧接受两版；判别键 = `version`） */
export type AnyGamePlanV1V2 = GamePlanV1 | GamePlanV2

/**
 * 意图内局部规则的归因键形态（§4.4 / §7.2）：`intent:<id>:global:<priority>`。
 *
 * 单一来源：本函数是 `rule-key.ts` 的 `formatRuleKey` 的薄委托（P1 起 intent 作用域
 * 已并入 rule-key 的层前缀/解析面），运行时 / 回放 / mesh-stats / 消费侧一律经此或
 * 直接 `formatRuleKey({ layer: "intent", intentId, scope: "global", priority })`
 * 拼键，不得再散落模板字符串（与 rule-key.ts 文件头的收敛纪律一致）。
 */
export function intentRuleRefOf(intentId: string, priority: number): string {
  return formatRuleKey({ scope: "global", priority, layer: "intent", intentId })
}

/**
 * 意图内**脚本步**的归因键形态（方案 B P1/P2，§5.1）：`intent:<id>:script:<k>`。
 *
 * `stepIndex` = `script.steps` 的数组下标（0-based；该 scope 下 `priority` 字段承载步序）。
 * 单一来源：与 `intentRuleRefOf` 同法——运行时（plan-player-io 的 ruleKeyOf）、
 * mesh-stats、fields-lint 一律经此或直接 `formatRuleKey({scope:"script", …})` 拼键。
 */
export function intentScriptRuleRefOf(intentId: string, stepIndex: number): string {
  return formatRuleKey({ scope: "script", priority: stepIndex, layer: "intent", intentId })
}

/** 恒真 when/condition：省略或空数组（`evaluateWhenAll([])` = true） */
export function isTautologicalWhen(when: readonly WhenConditionV1[] | undefined): boolean {
  return when === undefined || when.length === 0
}
