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
 * 封闭表达式组件的**求值层**：同步递归解释执行 + `unavailable` 传播 + 有限数检查 +
 * 只读诊断。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` §5 / §7.2。契约要点：
 * - **纯函数**：只依赖 {@link PlanExprContext} 的三个只读读取函数与必填 `perspective`；
 *   不接收原始 `GameState`，不读文件 / 网络 / 时间 / 随机数，不缓存跨调用状态；
 * - 除 `if` 外所有操作数**先求值**，任一子节点不可读时传播**最左侧**的不可读结果
 *   （0 / false / 空串 / null 都不得顶替缺失数据）；
 * - `if` 先求 condition：condition 不可读则传播；可读则**只**求值选中分支，未选分支中的
 *   `intent-inactive` / `field-unavailable` / `zero-divisor` 不执行也不传播；
 * - 除法 / 倒数 / 取模先查零分母（`zero-divisor`），`clamp` 先查 `min <= max`
 *   （`invalid-clamp-range`），任何 NaN / Infinity ⇒ `non-finite-result`；
 * - 运行期仍核对实际值类型（旧产物、手工构造上下文或未来字段注册变化都可能绕过静态声明）；
 * - `weighted-sum` 是一等节点：按 `terms` 数组顺序累加，逐项产出
 *   `{weight, value, contribution}`，总分 = 各 contribution 之和。
 *
 * 本模块对**未校验的畸形 AST** 也不抛异常：未知 kind / 缺键 / 成员类型不符一律落
 * `runtime-type-mismatch`（静态校验才是拒收入口）；深度超过 `MAX_EXPR_DEPTH` 或访问节点
 * 数超过 `MAX_EXPR_NODES` 时落 `evaluation-limit-exceeded`，因此**深递归不会抛
 * `RangeError`**（预算在递归入口按当前深度检查，超限子树不再进入）。
 *
 * `legacy-when` 的可读性预检与旧谓词**同源**：两者都读 `PlanFieldContext` 上的
 * `resolvePlanField`（不走上下文注入的 `readField`），避免手搓上下文出现"预检说可读、
 * 旧谓词读不到"的分裂。字段视图（`PlanExprFieldView`）把视角与上下文绑死，见 adapters。
 */

import { evaluateWhenAll, evaluateWhenAny, resolvePlanField, type PlanFieldContext } from "../fields.js"
import { isAnyOfWhenCondition, type WhenConditionV1 } from "../game-plan-v1.js"
import type { OpeningEndpointKey } from "../opening-probe.js"
import { isPlanExprLayerKey } from "./v2-context.js"
import { planExprStaticTypeOf } from "./validate.js"
import {
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  PLAN_EXPR_COMPARE_OPS,
  PLAN_EXPR_INTENT_PATHS,
  PLAN_EXPR_KINDS,
  type PlanExprBinaryNumberNode,
  type PlanExprClampNode,
  type PlanExprCompareNode,
  type PlanExprContext,
  type PlanExprDetailedEvaluation,
  type PlanExprDiagnostic,
  type PlanExprFieldNode,
  type PlanExprIfNode,
  type PlanExprIndicatorNode,
  type PlanExprIntentIsNode,
  type PlanExprIntentNode,
  type PlanExprJunctionNode,
  type PlanExprKind,
  type PlanExprLegacyWhenNode,
  type PlanExprLiteralNode,
  type PlanExprMechanicNode,
  type PlanExprNode,
  type PlanExprNotNode,
  type PlanExprPerspective,
  type PlanExprResult,
  type PlanExprType,
  type PlanExprUnaryNumberNode,
  type PlanExprUnavailableReason,
  type PlanExprVariadicNumberNode,
  type PlanExprWeightedSumBreakdown,
  type PlanExprWeightedSumNode,
  type PlanExprWeightedSumTerm,
  type PlanIntentExprSnapshot,
} from "./types.js"

/** 求值过程中的可变累加器（对外不可见；不进入任何缓存） */
interface EvaluationState {
  readonly context: PlanExprContext
  readonly diagnostics: PlanExprDiagnostic[]
  readonly weightedSums: PlanExprWeightedSumBreakdown[]
  /** 当前递归深度（根 = 1；由 {@link evaluateNode} 自增/自减） */
  depth: number
  /** 已访问节点数（与静态校验同一口径：含子节点，`weighted-sum` 不展开） */
  visited: number
  /** 预算已耗尽：此后所有节点直接返回 `evaluation-limit-exceeded`（fail closed） */
  exhausted: boolean
  /** 超限诊断只记第一条（避免超大数组把诊断撑爆） */
  limitReported: boolean
}

/** 数值子节点读取结果（不可读 / 类型不符时携带要传播的结果） */
type NumberOperand = { readonly ok: true; readonly value: number } | { readonly ok: false; readonly result: PlanExprResult }

/** 布尔子节点读取结果 */
type BooleanOperand = { readonly ok: true; readonly value: boolean } | { readonly ok: false; readonly result: PlanExprResult }

function childPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`
}

function indexPath(path: string, key: string, index: number): string {
  return `${childPath(path, key)}[${index}]`
}

/** 数组下标路径（不含键名，用于 `when[i]` 一类已是数组的位置） */
function arrayIndexPath(path: string, index: number): string {
  return `${path}[${index}]`
}

const COMPARE_OP_SET: ReadonlySet<string> = new Set(PLAN_EXPR_COMPARE_OPS)
const INTENT_PATH_SET: ReadonlySet<string> = new Set(PLAN_EXPR_INTENT_PATHS)

/** 归一化 `-0`（避免负零进任何序列化 / 比较 / 哈希输入；与 action-match 同口径） */
function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

/** 结果的可迁移性：玩家视角产物可迁移，全知产物是独立实验读数 */
function transferableOf(state: EvaluationState): boolean {
  return state.context.perspective === "player"
}

function okNumber(state: EvaluationState, value: number): PlanExprResult {
  return {
    status: "ok",
    perspective: state.context.perspective,
    transferable: transferableOf(state),
    type: "number",
    value: normalizeZero(value),
  }
}

function okBoolean(state: EvaluationState, value: boolean): PlanExprResult {
  return { status: "ok", perspective: state.context.perspective, transferable: transferableOf(state), type: "boolean", value }
}

function okString(state: EvaluationState, value: string): PlanExprResult {
  return { status: "ok", perspective: state.context.perspective, transferable: transferableOf(state), type: "string", value }
}

function unavailableResult(state: EvaluationState, reason: PlanExprUnavailableReason, path: string): PlanExprResult {
  return { status: "unavailable", perspective: state.context.perspective, transferable: transferableOf(state), reason, path }
}

/** 数值结果收口：非有限数 ⇒ `non-finite-result`，否则 `-0` 归零后返回 */
function finiteNumberResult(state: EvaluationState, value: number, path: string): PlanExprResult {
  if (!Number.isFinite(value)) return unavailableResult(state, "non-finite-result", path)
  return okNumber(state, value)
}

/** 子节点 → number（不可读直接传播；类型不符 ⇒ `runtime-type-mismatch`） */
function requireNumber(state: EvaluationState, result: PlanExprResult, path: string): NumberOperand {
  if (result.status === "unavailable") return { ok: false, result }
  if (result.type !== "number" || typeof result.value !== "number") {
    return { ok: false, result: unavailableResult(state, "runtime-type-mismatch", path) }
  }
  return { ok: true, value: result.value }
}

/** 子节点 → boolean */
function requireBoolean(state: EvaluationState, result: PlanExprResult, path: string): BooleanOperand {
  if (result.status === "unavailable") return { ok: false, result }
  if (result.type !== "boolean" || typeof result.value !== "boolean") {
    return { ok: false, result: unavailableResult(state, "runtime-type-mismatch", path) }
  }
  return { ok: true, value: result.value }
}

/**
 * 求值入口（只返回值）：不可读时调用方拿到 `status="unavailable"` + `reason` + AST `path`。
 *
 * 与 {@link evaluatePlanExprDetailed} 共用同一实现；相同上下文与 AST 的重复求值结果相同。
 */
export function evaluatePlanExpr(expression: PlanExprNode, context: PlanExprContext): PlanExprResult {
  return evaluatePlanExprDetailed(expression, context).result
}

/**
 * 求值入口（值 + 只读诊断）：诊断只记录**实际执行**的节点（`if` 的未选分支不出现），
 * 每条都透传 `perspective`；`weighted-sum` 的逐项分解记录在 `weightedSums`。
 */
export function evaluatePlanExprDetailed(
  expression: PlanExprNode,
  context: PlanExprContext,
): PlanExprDetailedEvaluation {
  const diagnostics: PlanExprDiagnostic[] = []
  const weightedSums: PlanExprWeightedSumBreakdown[] = []
  const state: EvaluationState = {
    context,
    diagnostics,
    weightedSums,
    depth: 0,
    visited: 0,
    exhausted: false,
    limitReported: false,
  }
  const result = evaluateNode(expression, "", state)
  return {
    result,
    perspective: context.perspective,
    transferable: result.transferable,
    diagnostics,
    weightedSums,
  }
}

/**
 * 玩家视角读取层的守卫：`omniscient` 结果**不得**进入玩家视角计划或 `engine-only`
 * 反思输入，调用方必须经此过滤（返回 `undefined` = 拒绝）。
 *
 * 两个条件都要满足：`perspective === "player"` **且** `transferable === true`。只看视角不够——
 * `transferable` 是"能否迁移到玩家视角产物"的显式标记，二者任意一处为假都拒绝，避免
 * 手工构造的结果对象把 `perspective` 写成 player 而绕过隔离。
 */
export function playerPerspectiveResultOf<
  T extends { readonly perspective: PlanExprPerspective; readonly transferable: boolean },
>(result: T): T | undefined {
  return result.perspective === "player" && result.transferable === true ? result : undefined
}

/**
 * 求值单节点并记录诊断（诊断入栈顺序 = 后序：子节点先于父节点）。
 *
 * 预算：进入节点前自增深度与访问计数；超过 `MAX_EXPR_DEPTH` / `MAX_EXPR_NODES` 时立即
 * 返回 `evaluation-limit-exceeded`，**不进入**该节点的子树——这是"未校验深 AST 不会
 * 抛 RangeError"的实现方式。预算耗尽后所有后续节点同样直接返回该原因（sticky），
 * 以免超大数组把求值时间拉到不可控。
 */
function evaluateNode(node: PlanExprNode, path: string, state: EvaluationState): PlanExprResult {
  state.depth += 1
  state.visited += 1
  try {
    if (!state.exhausted && (state.depth > MAX_EXPR_DEPTH || state.visited > MAX_EXPR_NODES)) {
      state.exhausted = true
    }
    if (state.exhausted) {
      const result = unavailableResult(state, "evaluation-limit-exceeded", path)
      if (!state.limitReported) {
        state.limitReported = true
        // 超预算节点**不**推导静态类型：那要求再次递归整棵子树，正是预算要拦的事
        state.diagnostics.push({
          path,
          kind: nodeKindOf(node),
          perspective: state.context.perspective,
          status: "unavailable",
          reason: "evaluation-limit-exceeded",
        })
      }
      return result
    }
    const result = computeNode(node, path, state)
    state.diagnostics.push({
      path,
      kind: nodeKindOf(node),
      type: staticTypeForDiagnostic(node),
      perspective: state.context.perspective,
      status: result.status,
      ...(result.status === "ok" ? { value: result.value } : { reason: result.reason }),
    })
    return result
  } finally {
    state.depth -= 1
  }
}

/**
 * 诊断用的静态类型：`planExprStaticTypeOf` 对超限/畸形结构会抛 `RangeError`（公开契约），
 * 而求值器**任何输入都不抛异常** ⇒ 这里兜住并省略该键（诊断仍有 status / reason）。
 */
function staticTypeForDiagnostic(node: PlanExprNode): PlanExprType | undefined {
  try {
    return planExprStaticTypeOf(node)
  } catch {
    return undefined
  }
}

/** 畸形节点的 kind 读取（未校验输入也可能没有 kind ⇒ 如实记 "unknown"） */
function nodeKindOf(node: PlanExprNode): PlanExprKind | "unknown" {
  const kind = (node as { readonly kind?: unknown } | null | undefined)?.kind
  if (typeof kind !== "string") return "unknown"
  return (PLAN_EXPR_KINDS as readonly string[]).includes(kind) ? (kind as PlanExprKind) : "unknown"
}

function computeNode(node: PlanExprNode, path: string, state: EvaluationState): PlanExprResult {
  if (node === null || node === undefined || typeof node !== "object") {
    return unavailableResult(state, "runtime-type-mismatch", path)
  }
  switch (node.kind) {
    case "literal":
      return evaluateLiteral(node, path, state)
    case "field":
      return evaluateField(node, path, state)
    case "mechanic":
      return evaluateMechanic(node, path, state)
    case "legacy-when":
      return evaluateLegacyWhen(node, path, state)
    case "intent":
      return evaluateIntent(node, path, state)
    case "intent-is":
      return evaluateIntentIs(node, path, state)
    case "if":
      return evaluateIf(node, path, state)
    case "not":
      return evaluateNot(node, path, state)
    case "and":
    case "or":
      return evaluateJunction(node, path, state, node.kind)
    case "compare":
      return evaluateCompare(node, path, state)
    case "add":
    case "multiply":
    case "min":
    case "max":
      return evaluateVariadicNumber(node, path, state, node.kind)
    case "subtract":
    case "divide":
    case "mod":
      return evaluateBinaryNumber(node, path, state, node.kind)
    case "negate":
    case "reciprocal":
    case "abs":
      return evaluateUnaryNumber(node, path, state, node.kind)
    case "clamp":
      return evaluateClamp(node, path, state)
    case "indicator":
      return evaluateIndicator(node, path, state)
    case "weighted-sum":
      return evaluateWeightedSum(node, path, state)
  }
  // 词表外 kind（未校验输入）：fail closed，不抛异常
  return unavailableResult(state, "runtime-type-mismatch", path)
}

// ── 叶子节点 ──────────────────────────────────────────────────────────

function evaluateLiteral(node: PlanExprLiteralNode, path: string, state: EvaluationState): PlanExprResult {
  const value = (node as { readonly value?: unknown }).value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return unavailableResult(state, "non-finite-result", path)
    return okNumber(state, value)
  }
  if (typeof value === "boolean") return okBoolean(state, value)
  if (typeof value === "string") return okString(state, value)
  return unavailableResult(state, "runtime-type-mismatch", path)
}

function evaluateField(node: PlanExprFieldNode, path: string, state: EvaluationState): PlanExprResult {
  const field = (node as { readonly field?: unknown }).field
  if (typeof field !== "string") return unavailableResult(state, "runtime-type-mismatch", path)
  const value = state.context.readField(field)
  // `undefined` = 不可读（字段未注册 / 该视角读不到 / 缺运行期快照），不得补成 0/false
  if (value === undefined) return unavailableResult(state, "field-unavailable", path)
  const expected = planExprStaticTypeOf(node)
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return unavailableResult(state, "non-finite-result", path)
    if (expected !== "number") return unavailableResult(state, "runtime-type-mismatch", path)
    return okNumber(state, value)
  }
  if (typeof value === "boolean") {
    if (expected !== "boolean") return unavailableResult(state, "runtime-type-mismatch", path)
    return okBoolean(state, value)
  }
  if (typeof value === "string") {
    if (expected !== "string") return unavailableResult(state, "runtime-type-mismatch", path)
    return okString(state, value)
  }
  return unavailableResult(state, "runtime-type-mismatch", path)
}

function evaluateMechanic(node: PlanExprMechanicNode, path: string, state: EvaluationState): PlanExprResult {
  const endpoint = (node as { readonly endpoint?: unknown }).endpoint
  if (typeof endpoint !== "string") return unavailableResult(state, "runtime-type-mismatch", path)
  const value = state.context.readMechanic(endpoint as OpeningEndpointKey)
  // `null` = 不可读（旧产物没有通用事实 / 对局未到窗口 / 该场景不支持端点）
  if (value === null || value === undefined) return unavailableResult(state, "mechanic-unavailable", path)
  if (typeof value !== "number") return unavailableResult(state, "runtime-type-mismatch", path)
  if (!Number.isFinite(value)) return unavailableResult(state, "non-finite-result", path)
  return okNumber(state, value)
}

/**
 * `legacy-when`：先检查**全部**引用字段（含 `anyOf` 成员与 `$field` 引用）可读，再按
 * `mode` 调用旧谓词。
 *
 * 为什么必须先预检：`evaluateWhenAll` / `evaluateWhenAny` 把"字段不可读"与"条件为假"
 * 合成同一个 false（`resolvePlanField` 返回 undefined ⇒ 原子条件 false）。指标覆盖统计
 * 必须区分两者，因此不可读在**进入旧谓词之前**就以 `field-unavailable` 收口。
 */
function evaluateLegacyWhen(node: PlanExprLegacyWhenNode, path: string, state: EvaluationState): PlanExprResult {
  const fieldContext: PlanFieldContext | undefined = state.context.fieldContext
  if (fieldContext === undefined || fieldContext === null) {
    // 没有字段上下文 ⇒ 无法复用旧谓词；不伪造另一套比较语义
    return unavailableResult(state, "field-unavailable", path)
  }
  const when = (node as { readonly when?: unknown }).when
  const mode = (node as { readonly mode?: unknown }).mode === "any" ? "any" : "all"
  const whenPath = childPath(path, "when")
  if (when !== undefined && !Array.isArray(when)) {
    return unavailableResult(state, "runtime-type-mismatch", whenPath)
  }
  const conditions = (when ?? []) as readonly WhenConditionV1[]
  const readable = checkLegacyWhenReadable(conditions, whenPath, state, fieldContext)
  if (readable !== null) return readable
  return okBoolean(state, mode === "any" ? evaluateWhenAny(conditions, fieldContext) : evaluateWhenAll(conditions, fieldContext))
}

/**
 * 旧条件的可读性预检：返回 `null` = 全部可读；否则返回要传播的不可读结果。
 *
 * **同源纪律**：预检直接调 `resolvePlanField(field, fieldContext)`，与随后执行的
 * `evaluateWhenAll` / `evaluateWhenAny` 完全同一个读取函数。不经上下文的 `readField`：
 * 手搓上下文可能给出与 `fieldContext` 不一致的读取结果，那样预检说"可读"、旧谓词却读到
 * `undefined`（于是把缺失数据静默算成 false），或反之。
 *
 * 覆盖 `anyOf` 组内成员与 `value` 的 `$field` 引用（两者都可能引用读不到的字段）；
 * 形状问题按 `runtime-type-mismatch` 收口（静态校验已拒收这些形态）。
 */
function checkLegacyWhenReadable(
  conditions: readonly WhenConditionV1[],
  whenPath: string,
  state: EvaluationState,
  fieldContext: PlanFieldContext,
): PlanExprResult | null {
  for (let i = 0; i < conditions.length; i++) {
    const condition = conditions[i]
    const memberPath = arrayIndexPath(whenPath, i)
    if (condition === null || typeof condition !== "object") {
      return unavailableResult(state, "runtime-type-mismatch", memberPath)
    }
    if (isAnyOfWhenCondition(condition)) {
      const anyOf = (condition as { readonly anyOf?: unknown }).anyOf
      if (!Array.isArray(anyOf)) return unavailableResult(state, "runtime-type-mismatch", memberPath)
      for (let j = 0; j < anyOf.length; j++) {
        const atomPath = indexPath(memberPath, "anyOf", j)
        const unreadable = checkLegacyWhenAtomReadable(anyOf[j], atomPath, state, fieldContext)
        if (unreadable !== null) return unreadable
      }
      continue
    }
    const unreadable = checkLegacyWhenAtomReadable(condition, memberPath, state, fieldContext)
    if (unreadable !== null) return unreadable
  }
  return null
}

/**
 * 单条原子条件的可读性：`field` 与 `$field` 引用都用 **`resolvePlanField`** 判可读
 * （与旧谓词同一个读取函数，见 `checkLegacyWhenReadable` 的同源纪律）。
 */
function checkLegacyWhenAtomReadable(
  raw: unknown,
  path: string,
  state: EvaluationState,
  fieldContext: PlanFieldContext,
): PlanExprResult | null {
  if (raw === null || typeof raw !== "object") return unavailableResult(state, "runtime-type-mismatch", path)
  const atom = raw as { readonly field?: unknown; readonly value?: unknown }
  if (typeof atom.field !== "string") return unavailableResult(state, "runtime-type-mismatch", childPath(path, "field"))
  if (resolvePlanField(atom.field, fieldContext) === undefined) {
    return unavailableResult(state, "field-unavailable", childPath(path, "field"))
  }
  const value = atom.value
  if (typeof value === "string" && value.startsWith("$")) {
    const ref = value.slice(1)
    if (resolvePlanField(ref, fieldContext) === undefined) {
      return unavailableResult(state, "field-unavailable", childPath(path, "value"))
    }
  }
  return null
}

// ── V2 只读快照 ───────────────────────────────────────────────────────

type SnapshotOrResult =
  | { readonly snapshot: PlanIntentExprSnapshot }
  | { readonly result: PlanExprResult }

/**
 * 读取 V2 只读快照（**不改 slot、不推状态机**）。
 *
 * 不可读的三种情况分别收口：没有读取器 / 没有快照 ⇒ `intent-context-unavailable`；
 * 上下文声明的层与快照层不一致 ⇒ `intent-context-unavailable`（portfolio 双层隔离，
 * 不得静默读另一层）；快照形状不符 ⇒ `runtime-type-mismatch`。
 */
function readIntentSnapshot(path: string, state: EvaluationState): SnapshotOrResult {
  const reader = state.context.readIntent
  if (typeof reader !== "function") return { result: unavailableResult(state, "intent-context-unavailable", path) }
  // 层绑定是**硬前提**：没有声明层的上下文不知道该读哪一层的 slot，不得默认选一层。
  // 正常构造走 `createPlanExprContext({intent, intentLayer})`（缺 layer 直接抛错）；
  // 这里是手搓上下文的第二道闸。
  const declaredLayer = state.context.intentLayer
  if (declaredLayer === undefined) return { result: unavailableResult(state, "intent-context-unavailable", path) }
  const snapshot = reader()
  if (snapshot === null || snapshot === undefined || typeof snapshot !== "object") {
    return { result: unavailableResult(state, "intent-context-unavailable", path) }
  }
  // 层键必须是合法形态：非法层不能被当成"没有层约束"而静默放行
  if (!isPlanExprLayerKey(snapshot.layer)) return { result: unavailableResult(state, "runtime-type-mismatch", path) }
  if (snapshot.layer !== declaredLayer) {
    return { result: unavailableResult(state, "intent-context-unavailable", path) }
  }
  const slot = (snapshot as { readonly slot?: unknown }).slot
  if (slot === null || typeof slot !== "object") return { result: unavailableResult(state, "runtime-type-mismatch", path) }
  const currentIntentId = (slot as { readonly currentIntentId?: unknown }).currentIntentId
  if (currentIntentId !== null && typeof currentIntentId !== "string") {
    return { result: unavailableResult(state, "runtime-type-mismatch", path) }
  }
  return { snapshot }
}

function evaluateIntent(node: PlanExprIntentNode, path: string, state: EvaluationState): PlanExprResult {
  const intentPath = (node as { readonly path?: unknown }).path
  // 路径合法性**先于**快照读取：未知路径在任何上下文里都是同一个错误（runtime-type-mismatch），
  // 不应因为"恰好没有 V2 上下文"就变成 intent-context-unavailable
  if (typeof intentPath !== "string" || !INTENT_PATH_SET.has(intentPath)) {
    return unavailableResult(state, "runtime-type-mismatch", childPath(path, "path"))
  }
  const read = readIntentSnapshot(path, state)
  if ("result" in read) return read.result
  const { slot } = read.snapshot
  // `active` 是唯一允许在无活跃意图时读的路径（合法 false）
  if (intentPath === "active") return okBoolean(state, slot.currentIntentId !== null)
  if (slot.currentIntentId === null) return unavailableResult(state, "intent-inactive", path)
  if (intentPath === "activeId") return okString(state, slot.currentIntentId)
  if (intentPath === "actionsSinceEntry") {
    if (typeof slot.actionsSinceEntry !== "number" || !Number.isFinite(slot.actionsSinceEntry)) {
      return unavailableResult(state, "runtime-type-mismatch", path)
    }
    return okNumber(state, slot.actionsSinceEntry)
  }
  // scriptStepIndex / scriptAborted：要求当前意图**声明了** script（不是"曾经跑过"）。
  // 判定读快照里的最小投影 `hasScript`，不去碰计划本体。
  if (read.snapshot.activeIntent?.hasScript !== true) {
    return unavailableResult(state, "script-undeclared", path)
  }
  if (intentPath === "scriptStepIndex") {
    if (typeof slot.scriptStepIndex !== "number" || !Number.isFinite(slot.scriptStepIndex)) {
      return unavailableResult(state, "runtime-type-mismatch", path)
    }
    return okNumber(state, slot.scriptStepIndex)
  }
  if (typeof slot.scriptAborted !== "boolean") return unavailableResult(state, "runtime-type-mismatch", path)
  return okBoolean(state, slot.scriptAborted)
}

function evaluateIntentIs(node: PlanExprIntentIsNode, path: string, state: EvaluationState): PlanExprResult {
  const intentId = (node as { readonly intentId?: unknown }).intentId
  if (typeof intentId !== "string" || intentId.length === 0) {
    return unavailableResult(state, "runtime-type-mismatch", childPath(path, "intentId"))
  }
  const read = readIntentSnapshot(path, state)
  if ("result" in read) return read.result
  // 无活跃意图 ⇒ **合法 false**（这正是 intent-is 与比较 activeId 的区别）
  return okBoolean(state, read.snapshot.slot.currentIntentId === intentId)
}

// ── 分支与逻辑 ────────────────────────────────────────────────────────

function evaluateIf(node: PlanExprIfNode, path: string, state: EvaluationState): PlanExprResult {
  const conditionPath = childPath(path, "condition")
  if (!isNodeLike((node as { readonly condition?: unknown }).condition)) {
    return unavailableResult(state, "runtime-type-mismatch", conditionPath)
  }
  const condition = requireBoolean(state, evaluateNode(node.condition, conditionPath, state), conditionPath)
  if (!condition.ok) return condition.result
  // 只求值选中分支：未选分支不执行、不传播（保护性回退的关键）
  const selectedKey = condition.value ? "then" : "else"
  const selected = (node as { readonly then?: unknown; readonly else?: unknown })[selectedKey]
  const selectedPath = childPath(path, selectedKey)
  if (!isNodeLike(selected)) return unavailableResult(state, "runtime-type-mismatch", selectedPath)
  return evaluateNode(selected as PlanExprNode, selectedPath, state)
}

function evaluateNot(node: PlanExprNotNode, path: string, state: EvaluationState): PlanExprResult {
  const operandPath = childPath(path, "operand")
  if (!isNodeLike((node as { readonly operand?: unknown }).operand)) {
    return unavailableResult(state, "runtime-type-mismatch", operandPath)
  }
  const operand = requireBoolean(state, evaluateNode(node.operand, operandPath, state), operandPath)
  if (!operand.ok) return operand.result
  return okBoolean(state, !operand.value)
}

/**
 * `and` / `or`：按数组顺序求值**全部**操作数（不提供分支跳过），然后取合取 / 析取。
 *
 * 任一操作数不可读 ⇒ 传播**最左侧**的不可读结果（不用其他操作数的真值掩盖缺失数据）。
 */
function evaluateJunction(
  node: PlanExprJunctionNode,
  path: string,
  state: EvaluationState,
  kind: "and" | "or",
): PlanExprResult {
  const operands = (node as { readonly operands?: unknown }).operands
  if (!Array.isArray(operands) || operands.length === 0) {
    return unavailableResult(state, "runtime-type-mismatch", childPath(path, "operands"))
  }
  let failure: PlanExprResult | null = null
  const values: boolean[] = []
  for (let i = 0; i < operands.length; i++) {
    const operandPath = indexPath(path, "operands", i)
    const operand = requireBoolean(state, evaluateNode(operands[i] as PlanExprNode, operandPath, state), operandPath)
    if (!operand.ok) {
      failure ??= operand.result
      continue
    }
    values.push(operand.value)
  }
  if (failure !== null) return failure
  return okBoolean(state, kind === "and" ? values.every(Boolean) : values.some(Boolean))
}

function evaluateCompare(node: PlanExprCompareNode, path: string, state: EvaluationState): PlanExprResult {
  const op = (node as { readonly op?: unknown }).op
  if (typeof op !== "string" || !COMPARE_OP_SET.has(op)) {
    return unavailableResult(state, "runtime-type-mismatch", childPath(path, "op"))
  }
  const leftPath = childPath(path, "left")
  const rightPath = childPath(path, "right")
  if (!isNodeLike((node as { readonly left?: unknown }).left)) return unavailableResult(state, "runtime-type-mismatch", leftPath)
  if (!isNodeLike((node as { readonly right?: unknown }).right)) return unavailableResult(state, "runtime-type-mismatch", rightPath)
  const left = evaluateNode(node.left, leftPath, state)
  const right = evaluateNode(node.right, rightPath, state)
  if (left.status === "unavailable") return left
  if (right.status === "unavailable") return right
  // 新 AST 严格类型：不做数值字符串 / 布尔数字同化，两侧类型必须一致
  if (left.type !== right.type) return unavailableResult(state, "runtime-type-mismatch", rightPath)
  if (op === "==") return okBoolean(state, left.value === right.value)
  if (op === "!=") return okBoolean(state, left.value !== right.value)
  if (typeof left.value !== "number" || typeof right.value !== "number") {
    return unavailableResult(state, "runtime-type-mismatch", rightPath)
  }
  switch (op) {
    case "<":
      return okBoolean(state, left.value < right.value)
    case "<=":
      return okBoolean(state, left.value <= right.value)
    case ">":
      return okBoolean(state, left.value > right.value)
    case ">=":
      return okBoolean(state, left.value >= right.value)
  }
  return unavailableResult(state, "runtime-type-mismatch", childPath(path, "op"))
}

// ── 数值运算 ──────────────────────────────────────────────────────────

/** 变参数值运算（`add` / `multiply` / `min` / `max`；空操作数在运行期同样不可读） */
function evaluateVariadicNumber(
  node: PlanExprVariadicNumberNode,
  path: string,
  state: EvaluationState,
  kind: "add" | "multiply" | "min" | "max",
): PlanExprResult {
  const operands = (node as { readonly operands?: unknown }).operands
  if (!Array.isArray(operands) || operands.length === 0) {
    return unavailableResult(state, "runtime-type-mismatch", childPath(path, "operands"))
  }
  let failure: PlanExprResult | null = null
  const values: number[] = []
  for (let i = 0; i < operands.length; i++) {
    const operandPath = indexPath(path, "operands", i)
    const operand = requireNumber(state, evaluateNode(operands[i] as PlanExprNode, operandPath, state), operandPath)
    if (!operand.ok) {
      failure ??= operand.result
      continue
    }
    values.push(operand.value)
  }
  if (failure !== null) return failure
  let total = values[0] ?? 0
  for (let i = 1; i < values.length; i++) {
    const value = values[i] ?? 0
    if (kind === "add") total += value
    else if (kind === "multiply") total *= value
    else if (kind === "min") total = Math.min(total, value)
    else total = Math.max(total, value)
  }
  return finiteNumberResult(state, total, path)
}

function evaluateBinaryNumber(
  node: PlanExprBinaryNumberNode,
  path: string,
  state: EvaluationState,
  kind: "subtract" | "divide" | "mod",
): PlanExprResult {
  const leftPath = childPath(path, "left")
  const rightPath = childPath(path, "right")
  if (!isNodeLike((node as { readonly left?: unknown }).left)) return unavailableResult(state, "runtime-type-mismatch", leftPath)
  if (!isNodeLike((node as { readonly right?: unknown }).right)) return unavailableResult(state, "runtime-type-mismatch", rightPath)
  const left = requireNumber(state, evaluateNode(node.left, leftPath, state), leftPath)
  const right = requireNumber(state, evaluateNode(node.right, rightPath, state), rightPath)
  if (!left.ok) return left.result
  if (!right.ok) return right.result
  if (kind !== "subtract" && right.value === 0) return unavailableResult(state, "zero-divisor", rightPath)
  if (kind === "subtract") return finiteNumberResult(state, left.value - right.value, path)
  if (kind === "divide") return finiteNumberResult(state, left.value / right.value, path)
  return finiteNumberResult(state, left.value % right.value, path)
}

function evaluateUnaryNumber(
  node: PlanExprUnaryNumberNode,
  path: string,
  state: EvaluationState,
  kind: "negate" | "reciprocal" | "abs",
): PlanExprResult {
  const operandPath = childPath(path, "operand")
  if (!isNodeLike((node as { readonly operand?: unknown }).operand)) {
    return unavailableResult(state, "runtime-type-mismatch", operandPath)
  }
  const operand = requireNumber(state, evaluateNode(node.operand, operandPath, state), operandPath)
  if (!operand.ok) return operand.result
  if (kind === "negate") return finiteNumberResult(state, -operand.value, path)
  if (kind === "abs") return finiteNumberResult(state, Math.abs(operand.value), path)
  if (operand.value === 0) return unavailableResult(state, "zero-divisor", operandPath)
  return finiteNumberResult(state, 1 / operand.value, path)
}

/** `clamp`：先查 `min <= max`（否则 `invalid-clamp-range`），再把 value 夹到闭区间 */
function evaluateClamp(node: PlanExprClampNode, path: string, state: EvaluationState): PlanExprResult {
  const valuePath = childPath(path, "value")
  const minPath = childPath(path, "min")
  const maxPath = childPath(path, "max")
  const rawValue = (node as { readonly value?: unknown }).value
  const rawMin = (node as { readonly min?: unknown }).min
  const rawMax = (node as { readonly max?: unknown }).max
  if (!isNodeLike(rawValue)) return unavailableResult(state, "runtime-type-mismatch", valuePath)
  if (!isNodeLike(rawMin)) return unavailableResult(state, "runtime-type-mismatch", minPath)
  if (!isNodeLike(rawMax)) return unavailableResult(state, "runtime-type-mismatch", maxPath)
  const value = requireNumber(state, evaluateNode(rawValue, valuePath, state), valuePath)
  const min = requireNumber(state, evaluateNode(rawMin, minPath, state), minPath)
  const max = requireNumber(state, evaluateNode(rawMax, maxPath, state), maxPath)
  if (!value.ok) return value.result
  if (!min.ok) return min.result
  if (!max.ok) return max.result
  if (min.value > max.value) return unavailableResult(state, "invalid-clamp-range", path)
  return finiteNumberResult(state, Math.min(max.value, Math.max(min.value, value.value)), path)
}

/** `indicator`：只做 true → 1、false → 0 */
function evaluateIndicator(node: PlanExprIndicatorNode, path: string, state: EvaluationState): PlanExprResult {
  const conditionPath = childPath(path, "condition")
  if (!isNodeLike((node as { readonly condition?: unknown }).condition)) {
    return unavailableResult(state, "runtime-type-mismatch", conditionPath)
  }
  const condition = requireBoolean(state, evaluateNode(node.condition, conditionPath, state), conditionPath)
  if (!condition.ok) return condition.result
  return okNumber(state, condition.value ? 1 : 0)
}

/**
 * `weighted-sum`：一等数值节点，**不展开**。
 *
 * 按 `terms` 数组顺序求值并累加；逐项产出 `{weight, value, contribution}`（供诊断核对），
 * 总分 = 各 contribution 之和。任一项不可读 ⇒ 传播最左侧的不可读结果，且不产出分解。
 */
function evaluateWeightedSum(node: PlanExprWeightedSumNode, path: string, state: EvaluationState): PlanExprResult {
  const terms = (node as { readonly terms?: unknown }).terms
  const termsPath = childPath(path, "terms")
  if (!Array.isArray(terms) || terms.length === 0) return unavailableResult(state, "runtime-type-mismatch", termsPath)
  let failure: PlanExprResult | null = null
  const breakdown: PlanExprWeightedSumTerm[] = []
  let total = 0
  for (let i = 0; i < terms.length; i++) {
    const termPath = indexPath(path, "terms", i)
    const term = terms[i] as { readonly weight?: unknown; readonly value?: unknown } | null
    if (term === null || typeof term !== "object") {
      failure ??= unavailableResult(state, "runtime-type-mismatch", termPath)
      continue
    }
    const weight = term.weight
    if (typeof weight !== "number" || !Number.isFinite(weight)) {
      failure ??= unavailableResult(state, "runtime-type-mismatch", childPath(termPath, "weight"))
      continue
    }
    if (!isNodeLike(term.value)) {
      failure ??= unavailableResult(state, "runtime-type-mismatch", childPath(termPath, "value"))
      continue
    }
    const valuePath = childPath(termPath, "value")
    const value = requireNumber(state, evaluateNode(term.value, valuePath, state), valuePath)
    if (!value.ok) {
      failure ??= value.result
      continue
    }
    // 权重也归零：`-0` 不得进入分解读数（与 AST 规范化的 `-0` 纪律一致）
    const normalizedWeight = normalizeZero(weight)
    const contribution = normalizeZero(normalizedWeight * value.value)
    if (!Number.isFinite(contribution)) {
      failure ??= unavailableResult(state, "non-finite-result", termPath)
      continue
    }
    total += contribution
    breakdown.push({ weight: normalizedWeight, value: normalizeZero(value.value), contribution })
  }
  if (failure !== null) return failure
  if (!Number.isFinite(total)) return unavailableResult(state, "non-finite-result", path)
  const normalizedTotal = normalizeZero(total)
  state.weightedSums.push({ path, terms: breakdown, total: normalizedTotal })
  return okNumber(state, normalizedTotal)
}

/** 节点形态守卫（未校验输入的防御：缺键 / 非对象） */
function isNodeLike(value: unknown): value is PlanExprNode {
  return value !== null && typeof value === "object"
}

