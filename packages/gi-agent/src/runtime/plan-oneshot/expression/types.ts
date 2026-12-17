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
 * 封闭表达式组件的**数据层**：`PlanExprV1`（带判别字段 `kind` 的 JSON AST）、
 * 静态类型、求值结果、上下文与问题类型。
 *
 * 设计文档：`packages/gi-agent/docs/closed-expression-component-plan.md` §3 / §5 / §6
 * （实验背景见 `character-design-plan.md`）。本目录只定义表达式，不接 PlanMetric CLI、
 * 不接锦标赛、不改 `plan:reflect` 编排。
 *
 * 三条硬边界（写进类型，不只写进注释）：
 * 1. AST 是**纯数据**：只有字面量、白名单字段、封闭机制端点与封闭算子，没有变量赋值、
 *    循环、数组、自定义函数、异步调用、随机数、日期、环境变量与模块导入；
 * 2. 求值器只依赖只读读取函数 + 必填 `perspective`（见 {@link PlanExprContext}），
 *    不直接接收原始 `GameState`，也不读取文件 / 网络 / 时间 / 随机数；
 * 3. 不可读（`unavailable`）是**一等结果**：不得被 0 / false / 空串 / null 顶替。
 */

import type { PlanConditionOp, WhenConditionV1 } from "../game-plan-v1.js"
import type { PlanFieldContext } from "../fields.js"
import type { IntentSlotState } from "../intent-machine.js"
import type { OpeningEndpointKey } from "../opening-probe.js"

// ── 结构限制（提案值，写在代码与测试里，不只写在提示词里）────────────────

/** 递归深度上限（根节点计 1 层；含子节点） */
export const MAX_EXPR_DEPTH = 16
/** 单次求值的节点访问量上限（含子节点；`weighted-sum` 不展开，故不存在绕过路径） */
export const MAX_EXPR_NODES = 128
/** 加权和的项数上限 */
export const MAX_WEIGHTED_TERMS = 32
/** UTF-8 JSON 输入大小上限（字节） */
export const MAX_EXPR_JSON_BYTES = 16384

/** 独立存储 / 复用表达式时的外层 schema 标识（`PlanMetricV1.expression` 直接存节点） */
export const PLAN_EXPR_SCHEMA = "plan-expr/1"

// ── 值、静态类型与视角 ────────────────────────────────────────────────

/** 表达式的静态类型（= 运行期实际值类型的声明面） */
export type PlanExprType = "number" | "boolean" | "string"

/** 表达式值（JSON 标量；不含 null / 数组 / 对象） */
export type PlanExprValue = number | boolean | string

/**
 * 求值视角（**必填**，逐层透传到结果与诊断）。
 *
 * `player` = 玩家视角（读取层必须由 `exposeState` 生成）；`omniscient` = 全知实验视角
 * （独立产物，`transferable=false`，不得进入玩家视角计划或 `engine-only` 反思输入）。
 */
export type PlanExprPerspective = "player" | "omniscient"

/**
 * 指标所属层（portfolio 的 general / single 与旧单树空串）。
 *
 * 层标识在 AST **之外**：同一表达式不因写入位置不同而产生不同含义。V2 portfolio
 * 必须显式给层，不能默认读 general 或判定层。
 */
export type PlanExprLayerKey = "general" | `single:${string}` | ""

/** `intent` 节点可读的 V2 状态路径（`active` = 是否有活跃意图） */
export type PlanIntentExprPath = "active" | "activeId" | "actionsSinceEntry" | "scriptStepIndex" | "scriptAborted"

// ── AST ───────────────────────────────────────────────────────────────

/** 字面量（数字必须有限） */
export interface PlanExprLiteralNode {
  readonly kind: "literal"
  readonly value: PlanExprValue
}

/** 白名单字段读取（复用 `resolvePlanField`；`undefined` = 不可读） */
export interface PlanExprFieldNode {
  readonly kind: "field"
  readonly field: string
}

/** 机制端点读取（复用 `openingEndpointValueOf`；`null` = 不可读） */
export interface PlanExprMechanicNode {
  readonly kind: "mechanic"
  readonly endpoint: OpeningEndpointKey
}

/**
 * 兼容现有 GamePlan 条件的布尔节点（**不是**推荐的新写法）。
 *
 * 先检查所有引用字段（含 `anyOf` 成员与 `$field` 引用）可读，再按 `mode`（缺省 `all`）
 * 调用 `evaluateWhenAll` / `evaluateWhenAny`：保留旧条件的空数组、析取与有限类型同化
 * 行为，同时避免"字段不可读"被旧谓词吞成 false。新的逻辑组合请用 `and` / `or` / `not`。
 */
export interface PlanExprLegacyWhenNode {
  readonly kind: "legacy-when"
  readonly when?: readonly WhenConditionV1[]
  readonly mode?: "all" | "any"
}

/** V2 意图/脚本状态读取（只读快照；V1 或空 intents 的计划不可读） */
export interface PlanExprIntentNode {
  readonly kind: "intent"
  readonly path: PlanIntentExprPath
}

/**
 * 当前意图 id 判定：活跃且等于 `intentId` ⇒ true；**无活跃意图 ⇒ 合法 false**；
 * 缺少 V2 上下文或快照 ⇒ `intent-context-unavailable`。
 */
export interface PlanExprIntentIsNode {
  readonly kind: "intent-is"
  readonly intentId: string
}

/** 唯一的分支节点：`condition` 必须为 boolean，`then` / `else` 类型一致，只求值选中分支 */
export interface PlanExprIfNode {
  readonly kind: "if"
  readonly condition: PlanExprNode
  readonly then: PlanExprNode
  readonly else: PlanExprNode
}

/** 布尔取反 */
export interface PlanExprNotNode {
  readonly kind: "not"
  readonly operand: PlanExprNode
}

/** 合取 / 析取（**非空操作数**；按数组顺序求值全部操作数，不提供分支跳过） */
export interface PlanExprJunctionNode {
  readonly kind: "and" | "or"
  readonly operands: readonly PlanExprNode[]
}

/** 比较（`==` / `!=` 要求两侧静态类型相同；其余算子只接受 number） */
export interface PlanExprCompareNode {
  readonly kind: "compare"
  readonly op: PlanConditionOp
  readonly left: PlanExprNode
  readonly right: PlanExprNode
}

/** 变参数值运算（`add` / `multiply` / `min` / `max`；**非空操作数**） */
export interface PlanExprVariadicNumberNode {
  readonly kind: "add" | "multiply" | "min" | "max"
  readonly operands: readonly PlanExprNode[]
}

/** 二元数值运算（除数 / 模数为 0 ⇒ `zero-divisor`） */
export interface PlanExprBinaryNumberNode {
  readonly kind: "subtract" | "divide" | "mod"
  readonly left: PlanExprNode
  readonly right: PlanExprNode
}

/** 一元数值运算（`reciprocal` 的分母为 0 ⇒ `zero-divisor`；`abs` 取绝对值） */
export interface PlanExprUnaryNumberNode {
  readonly kind: "negate" | "reciprocal" | "abs"
  readonly operand: PlanExprNode
}

/** 闭区间截断（三者均为 number；`min > max` ⇒ `invalid-clamp-range`） */
export interface PlanExprClampNode {
  readonly kind: "clamp"
  readonly value: PlanExprNode
  readonly min: PlanExprNode
  readonly max: PlanExprNode
}

/** 布尔 → 1 / 0 */
export interface PlanExprIndicatorNode {
  readonly kind: "indicator"
  readonly condition: PlanExprNode
}

/** 加权和的单项：`weight` 必须是有限数，`value` 必须是 number */
export interface PlanExprWeightedTerm {
  readonly weight: number
  readonly value: PlanExprNode
}

/**
 * 加权和（**一等数值节点**，规范化时不展开）：`terms.length >= 1`，按数组顺序累加，
 * 逐项产出 `{weight, value, contribution}`，总分 = 各 contribution 之和。
 */
export interface PlanExprWeightedSumNode {
  readonly kind: "weighted-sum"
  readonly terms: readonly PlanExprWeightedTerm[]
}

/** 封闭表达式 AST 的全部节点 */
export type PlanExprNode =
  | PlanExprLiteralNode
  | PlanExprFieldNode
  | PlanExprMechanicNode
  | PlanExprLegacyWhenNode
  | PlanExprIntentNode
  | PlanExprIntentIsNode
  | PlanExprIfNode
  | PlanExprNotNode
  | PlanExprJunctionNode
  | PlanExprCompareNode
  | PlanExprVariadicNumberNode
  | PlanExprBinaryNumberNode
  | PlanExprUnaryNumberNode
  | PlanExprClampNode
  | PlanExprIndicatorNode
  | PlanExprWeightedSumNode

/** 节点判别值 */
export type PlanExprKind = PlanExprNode["kind"]

/** 全部合法 `kind`（校验器与测试共用；顺序 = 文档 §3.1 的列举顺序） */
export const PLAN_EXPR_KINDS: readonly PlanExprKind[] = [
  "literal",
  "field",
  "mechanic",
  "legacy-when",
  "intent",
  "intent-is",
  "if",
  "not",
  "and",
  "or",
  "compare",
  "add",
  "multiply",
  "min",
  "max",
  "subtract",
  "divide",
  "mod",
  "negate",
  "reciprocal",
  "abs",
  "clamp",
  "indicator",
  "weighted-sum",
]

/** 全部合法比较算子（= `PlanConditionOp` 的值域，运行期仍需收口） */
export const PLAN_EXPR_COMPARE_OPS: readonly PlanConditionOp[] = ["<=", ">=", "==", "!=", "<", ">"]

/** 全部合法 intent 路径 */
export const PLAN_EXPR_INTENT_PATHS: readonly PlanIntentExprPath[] = [
  "active",
  "activeId",
  "actionsSinceEntry",
  "scriptStepIndex",
  "scriptAborted",
]

/**
 * 顶层结构（独立存储 / 复用表达式时才需要）：只含表达式与其版本标识。
 *
 * 指标切片、视角、计划身份与种子信息由 `PlanMetricV1` 或调用方保存，不混入表达式。
 */
export interface PlanExprV1 {
  readonly schema: "plan-expr/1"
  readonly expression: PlanExprNode
}

// ── 校验 ──────────────────────────────────────────────────────────────

/**
 * 稳定问题码（**字面量联合**：新增码必须同时进 {@link PLAN_EXPR_ISSUE_CODES}）。
 *
 * 消费侧按码分类，文案可改、码不可随手改。含义见 expression/validate.ts 的码表。
 */
export type PlanExprIssueCode =
  | "invalid-node"
  | "unknown-kind"
  | "unknown-key"
  | "missing-key"
  | "invalid-type"
  | "non-finite-literal"
  | "empty-operands"
  | "empty-terms"
  | "too-deep"
  | "too-many-nodes"
  | "too-many-weighted-terms"
  | "json-too-large"
  | "json-unserializable"
  | "unknown-field"
  | "unknown-endpoint"
  | "forbidden-endpoint"
  | "mechanic-round-exceeded"
  | "invalid-mechanic-window"
  | "type-mismatch"
  | "compare-type-mismatch"
  | "compare-requires-number"
  | "if-branch-type-mismatch"
  | "unknown-op"
  | "unknown-intent-path"
  | "intent-requires-v2"
  | "layer-required"
  | "invalid-layer"
  | "invalid-when"
  | "invalid-when-value"
  | "unknown-schema"
  | "invalid-option"
  | "empty-expression"

/** 全部合法问题码（校验器/测试共用；顺序无业务含义） */
export const PLAN_EXPR_ISSUE_CODES: readonly PlanExprIssueCode[] = [
  "invalid-node",
  "unknown-kind",
  "unknown-key",
  "missing-key",
  "invalid-type",
  "non-finite-literal",
  "empty-operands",
  "empty-terms",
  "too-deep",
  "too-many-nodes",
  "too-many-weighted-terms",
  "json-too-large",
  "json-unserializable",
  "unknown-field",
  "unknown-endpoint",
  "forbidden-endpoint",
  "mechanic-round-exceeded",
  "invalid-mechanic-window",
  "type-mismatch",
  "compare-type-mismatch",
  "compare-requires-number",
  "if-branch-type-mismatch",
  "unknown-op",
  "unknown-intent-path",
  "intent-requires-v2",
  "layer-required",
  "invalid-layer",
  "invalid-when",
  "invalid-when-value",
  "unknown-schema",
  "invalid-option",
  "empty-expression",
]

/** 一条校验问题（**任何输入都只产生问题清单，不在校验阶段抛异常**） */
export interface PlanExprIssue {
  /** AST 路径；根节点 = 空串，子节点如 `operands[0].value` / `terms[2].value` */
  readonly path: string
  /** 稳定问题码（字面量联合；见 PLAN_EXPR_ISSUE_CODES） */
  readonly code: PlanExprIssueCode
  readonly message: string
}

/** 校验选项（`forbidWinner` **必填**：终局端点的拒绝不许依赖调用方自觉） */
export interface PlanExprValidationOptions {
  /** true = 拒绝终局端点 `winner`（指标场景必须传 true） */
  readonly forbidWinner: boolean
  /**
   * 可选回合上界：拒绝任何"读数所覆盖的最后回合"晚于该值的机制端点。
   *
   * 回合映射的单一来源是 `opening-probe.ts` 的 `openingEndpointLastRoundOf`（固定端点与
   * 通用端点共用），这里不另写一套窗口解释。必须是正整数（校验阶段收口，不抛异常）。
   */
  readonly maxMechanicRound?: number
  /** 计划版本：V1 或空 intents 的计划不接受 `intent` / `intent-is` 节点 */
  readonly planVersion?: "GamePlanV1" | "GamePlanV2"
  /** 指标所属层；含 `intent` 节点时必须显式给出，不允许默认选层 */
  readonly layer?: PlanExprLayerKey
}

/** 校验结果 */
export interface PlanExprValidation {
  readonly issues: readonly PlanExprIssue[]
  /** 无问题时给出：节点 + 推导出的静态类型 */
  readonly typedExpression?: { readonly node: PlanExprNode; readonly type: PlanExprType }
  /** 无问题时给出：规范化后的 AST（仅 `-0` 归零与对象键排序，数组顺序不变） */
  readonly normalizedExpression?: PlanExprNode
}

// ── 求值上下文与结果 ────────────────────────────────────────────────────

/**
 * 活跃意图声明的**最小只读投影**。
 *
 * 为什么不是整份 `PlanIntentV2`：快照会按决策点逐层构造，若携带整份计划就必须深拷贝
 * 才能兑现"只读"，那等于每个决策点复制一遍计划（还有不可克隆值风险）。指标只需要
 * "当前是哪个意图"与"它是否声明了脚本"，因此只投影这两个事实。
 *
 * `hasScript` 只回答**声明**问题，不推断是否跑过/是否作废——那看 `slot.scriptAborted`
 * 与 `slot.scriptStepIndex`，历史事实仍只能来自 opening-probe / sidecar 事件统计。
 */
export interface PlanIntentExprActive {
  readonly id: string
  /** 该意图是否声明了 `script`（存在且 `steps` 是数组） */
  readonly hasScript: boolean
}

/**
 * 单层 V2 只读快照（`v2-context.ts` 构造）。
 *
 * 只含**瞬时状态**：`slot` 是当前指针 / per-entry 动作数 / 脚本游标与作废标志。
 * "曾进入""曾完成""曾中断"必须来自 `opening-probe` 或边界 sidecar 的事件统计，
 * 不能由本快照反推。
 */
export interface PlanIntentExprSnapshot {
  readonly layer: PlanExprLayerKey
  readonly slot: IntentSlotState
  /** 当前活跃意图的**投影**；无活跃意图 / 层内声明缺失 ⇒ null */
  readonly activeIntent: PlanIntentExprActive | null
}

/**
 * 字段视图：**视角与字段上下文绑定在一起**，不允许调用方各传各的。
 *
 * 为什么绑定：`perspective` 不是一句声明而是**读取层的性质**——玩家视角的字段上下文必须
 * 来自 `exposeState` 的脱敏投影（对手骰面 UNSPECIFIED、对手手牌 `definitionId=0`、牌堆
 * 隐藏）。调用方同时独立传 `fieldContext` 与 `perspective` 时，两者不一致会让"标记为
 * 玩家视角"的结果实际读了隐藏信息。因此视角由视图工厂固定，上下文构造器只接受视图。
 *
 * 工厂：`createPlayerFieldView`（会校验脱敏形态，拒绝原始 `GameState` 形态）与
 * `createOmniscientFieldView`（全知实验上下文；独立产物，`transferable=false`）。
 */
export interface PlanExprFieldView {
  readonly perspective: PlanExprPerspective
  readonly context: PlanFieldContext
}

/**
 * 求值上下文：三个只读读取函数 + 必填视角。
 *
 * 求值器只依赖本接口，不直接依赖引擎、文件系统或具体产物格式。调用方负责提供玩家视角
 * state、回合内历史计数、公开牌表与卡面数据。
 */
export interface PlanExprContext {
  readonly perspective: PlanExprPerspective
  /** 字段读取（`createPlanFieldReader` 调用 `resolvePlanField`）；`undefined` = 不可读 */
  readField(field: string): PlanExprValue | undefined
  /** 机制端点读取（`createOpeningMechanicReader` 调用 `openingEndpointValueOf`）；`null` = 不可读 */
  readMechanic(endpoint: OpeningEndpointKey): number | null
  /** V2 只读快照读取（缺省 = 本上下文没有 V2 上下文） */
  readIntent?(): PlanIntentExprSnapshot | undefined
  /**
   * `legacy-when` 的旧谓词宿主（**可选**）。
   *
   * `legacy-when` 必须复用 `evaluateWhenAll` / `evaluateWhenAny`，而这两个函数只接受
   * `PlanFieldContext`；因此该节点要求上下文同时给出字段上下文。缺省 ⇒ 该节点不可读
   * （`field-unavailable`），不会伪造另一套谓词。
   */
  readonly fieldContext?: PlanFieldContext
  /**
   * 本上下文声明的层（可选；声明后与快照层不一致 ⇒ `intent-context-unavailable`）。
   *
   * 用途：portfolio 双层隔离——同一表达式不得被静默地拿到另一层的快照上求值。
   */
  readonly intentLayer?: PlanExprLayerKey
}

/** 不可读原因（`unavailable` 的一等载荷，不得被默认值顶替） */
export type PlanExprUnavailableReason =
  | "field-unavailable"
  | "mechanic-unavailable"
  | "runtime-type-mismatch"
  | "zero-divisor"
  | "non-finite-result"
  | "invalid-clamp-range"
  | "intent-context-unavailable"
  | "intent-inactive"
  | "script-undeclared"
  /**
   * 求值预算超限（深度 > `MAX_EXPR_DEPTH` 或访问节点数 > `MAX_EXPR_NODES`）。
   *
   * 只可能出现在**未校验的 AST** 上：静态校验会先拒收这些结构。求值器因此不会因深递归
   * 抛 `RangeError`，而是把超限本身报成不可读结果（fail closed）。
   */
  | "evaluation-limit-exceeded"

/**
 * 求值结果（不可读携带 AST 路径；视角与可迁移性逐层透传）。
 *
 * `transferable` 与 `perspective` 同步：玩家视角结果 `true`，全知结果 `false`。
 * 全知产物是独立实验读数，**不得**进入玩家视角计划、候选采纳或 `engine-only` 反思输入
 * （见 `playerPerspectiveResultOf` 的守卫）。
 */
export type PlanExprResult =
  | {
      readonly status: "ok"
      readonly perspective: PlanExprPerspective
      readonly transferable: boolean
      readonly type: PlanExprType
      readonly value: PlanExprValue
    }
  | {
      readonly status: "unavailable"
      readonly perspective: PlanExprPerspective
      readonly transferable: boolean
      readonly reason: PlanExprUnavailableReason
      readonly path: string
    }

// ── 诊断 ──────────────────────────────────────────────────────────────

/**
 * 单个已执行节点的诊断记录（只含表达式事实，不序列化字段上下文或原始状态）。
 *
 * `kind` 在**未校验输入**上可能是 `"unknown"`（缺 kind 或词表外 kind）：诊断不因此抛异常，
 * 但也绝不把畸形节点伪报成某个合法 kind。
 */
export interface PlanExprDiagnostic {
  readonly path: string
  readonly kind: PlanExprKind | "unknown"
  /**
   * 静态类型（`planExprStaticTypeOf`；节点可读时与 `value` 的实际类型一致）。
   *
   * 超预算节点（见 `evaluation-limit-exceeded`）**省略**该键：为它推导静态类型会要求
   * 再次递归整棵子树，那正是预算要拦的事。
   */
  readonly type?: PlanExprType
  readonly perspective: PlanExprPerspective
  readonly status: "ok" | "unavailable"
  readonly value?: PlanExprValue
  readonly reason?: PlanExprUnavailableReason
}

/** 加权和的单项分解（沿用 `TieBreakTerm` 的可核对形式） */
export interface PlanExprWeightedSumTerm {
  readonly weight: number
  readonly value: number
  readonly contribution: number
}

/** 一个 `weighted-sum` 节点的分解（按 terms 数组顺序，`total = Σ contribution`） */
export interface PlanExprWeightedSumBreakdown {
  readonly path: string
  readonly terms: readonly PlanExprWeightedSumTerm[]
  readonly total: number
}

/** 带诊断的求值结果（`perspective` / `transferable` 与 `result` 同源） */
export interface PlanExprDetailedEvaluation {
  readonly result: PlanExprResult
  readonly perspective: PlanExprPerspective
  /** 与 `result.transferable` 相同：全知上下文恒 false */
  readonly transferable: boolean
  readonly diagnostics: readonly PlanExprDiagnostic[]
  readonly weightedSums: readonly PlanExprWeightedSumBreakdown[]
}
