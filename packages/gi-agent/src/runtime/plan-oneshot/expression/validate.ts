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
 * 封闭表达式组件的**校验层**：JSON 形状、结构限制、字段与端点检查、类型推导、规范化与
 * 表达式身份。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` §4 / §7.1。契约要点：
 * - **任何输入都只返回问题清单，不在校验阶段抛异常**（畸形 JSON、深层嵌套、超大对象、
 *   未知 kind / 键、非有限常量、类型错误一律走 `issues`）；
 * - 校验分两步：形状（未知键 / 成员类型 / 常量）与类型推导（算子约束、分支一致性）；
 * - 字段名用 `isKnownPlanField`，字段静态类型用 `fields.ts` 的 `strictFieldType`
 *   （**单一来源**，旧校验器与这里共用）；端点名用 `isOpeningEndpointKey`，回合上界用
 *   `opening-probe.ts` 的 `openingEndpointLastRoundOf`（固定端点与通用端点共用）；
 * - 规范化只做两件不改变行为的事：`-0` 归零与对象键排序；数组顺序不变，
 *   `weighted-sum` 不展开（因此不存在展开后绕过节点限制的路径）；
 * - `expressionId` = `sha256(canonicalJson({schema, expression})).slice(0, 12)`。
 */

import { createHash } from "node:crypto"
import type { PlanConditionOp, SimpleWhenConditionV1, WhenConditionV1 } from "../game-plan-v1.js"
import { isAnyOfWhenCondition } from "../game-plan-v1.js"
import { isKnownPlanField, strictFieldType } from "../fields.js"
import { isOpeningEndpointKey, openingEndpointLastRoundOf } from "../opening-probe.js"
// 层键判据的**单一来源**（与 V2 快照构造共用；本模块不再保留私有副本）
import { isPlanExprLayerKey } from "./v2-context.js"
import {
  MAX_EXPR_DEPTH,
  MAX_EXPR_JSON_BYTES,
  MAX_EXPR_NODES,
  MAX_WEIGHTED_TERMS,
  PLAN_EXPR_COMPARE_OPS,
  PLAN_EXPR_INTENT_PATHS,
  PLAN_EXPR_KINDS,
  PLAN_EXPR_SCHEMA,
  type PlanExprIssue,
  type PlanExprIssueCode,
  type PlanExprKind,
  type PlanExprNode,
  type PlanExprType,
  type PlanExprV1,
  type PlanExprValidation,
  type PlanExprValidationOptions,
  type PlanExprWeightedTerm,
  type PlanIntentExprPath,
} from "./types.js"

/**
 * 问题码表（**稳定契约**：测试与消费侧按码分类，文案可改、码不可随手改）。
 *
 * | code | 含义 |
 * |---|---|
 * | `invalid-node` | 节点不是普通对象，或缺 `kind` |
 * | `unknown-kind` | `kind` 不在封闭词表内 |
 * | `unknown-key` | 节点带未声明的键 |
 * | `missing-key` | 缺必填键 |
 * | `invalid-type` | 键的 JSON 类型不符 |
 * | `non-finite-literal` | 字面量数字 / 权重不是有限数 |
 * | `empty-operands` | 新 AST 的空操作数（`and`/`or`/`add`/`multiply`/`min`/`max`） |
 * | `empty-terms` | `weighted-sum` 的 `terms` 为空 |
 * | `too-deep` / `too-many-nodes` / `too-many-weighted-terms` / `json-too-large` | 结构限制 |
 * | `json-unserializable` | 输入无法序列化（循环引用 / BigInt / 原生函数等） |
 * | `unknown-field` | 字段不在白名单内 |
 * | `unknown-endpoint` | 端点不在封闭集合内 |
 * | `forbidden-endpoint` | `forbidWinner=true` 时的终局端点 |
 * | `invalid-mechanic-window` | `equipmentBefore` 的 `beforeRound <= 1` 无可读窗口 |
 * | `mechanic-round-exceeded` | 端点回合上界晚于 `maxMechanicRound`（或无回合上界） |
 * | `type-mismatch` | 子节点静态类型不符（如 `and` 的操作数不是 boolean） |
 * | `compare-type-mismatch` | 比较两侧静态类型不同 |
 * | `compare-requires-number` | 大小比较的操作数不是 number |
 * | `if-branch-type-mismatch` | `if` 的 then / else 类型不一致 |
 * | `unknown-op` / `unknown-intent-path` | 算子 / intent 路径不在词表内 |
 * | `intent-requires-v2` | V1 计划出现 `intent` / `intent-is` 节点 |
 * | `layer-required` / `invalid-layer` | 层标识缺失 / 非法 |
 * | `invalid-when` / `invalid-when-value` | `legacy-when` 的条件形状 / 字面量类型 |
 * | `unknown-schema` | `PlanExprV1` 外层 `schema` 不是 `plan-expr/1` |
 * | `invalid-option` | 校验选项本身非法（`forbidWinner` 缺失、`maxMechanicRound` 非正整数等） |
 * | `empty-expression` | 缺 `expression` 键或 `PlanExprV1.expression` 缺失 |
 *
 * `invalid-option` 是唯一的"调用方代码问题"码：它同样以 issue 形式返回（fail closed），
 * 不抛异常。
 */

/** 校验递归状态（可变累加器；对外不可见） */
interface ValidationState {
  readonly options: PlanExprValidationOptions
  readonly issues: PlanExprIssue[]
  nodes: number
  /** 结构限制的 issue 每个 code 只报一次（避免一百条同义噪声） */
  readonly reported: Set<string>
}

const COMPARE_OPS: ReadonlySet<string> = new Set(PLAN_EXPR_COMPARE_OPS)
const EXPR_KINDS: ReadonlySet<string> = new Set(PLAN_EXPR_KINDS)
const INTENT_PATHS: ReadonlySet<string> = new Set(PLAN_EXPR_INTENT_PATHS)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isPlanExprValue(value: unknown): value is number | string | boolean {
  return typeof value === "number" || typeof value === "string" || typeof value === "boolean"
}

function typeLabelOf(value: unknown): string {
  if (value === null) return "null"
  if (Array.isArray(value)) return "array"
  return typeof value
}

function issue(state: ValidationState, path: string, code: PlanExprIssueCode, message: string): void {
  state.issues.push({ path, code, message })
}

/** 结构限制类 issue：同一 code 只报一次（节点预算超限后不再为每个节点报） */
function limitIssue(state: ValidationState, path: string, code: PlanExprIssueCode, message: string): void {
  if (state.reported.has(code)) return
  state.reported.add(code)
  issue(state, path, code, message)
}

/** 节点键检查（未声明的键一律拒收） */
function checkKeys(state: ValidationState, raw: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const key of Object.keys(raw)) {
    if (!keys.includes(key)) {
      issue(state, path === "" ? key : `${path}.${key}`, "unknown-key", `unknown key: ${key}`)
    }
  }
}

/** 子路径拼接（根节点空串；对象键用 `.`，数组下标用 `[i]`） */
function childPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`
}

function indexPath(path: string, key: string, index: number): string {
  return `${childPath(path, key)}[${index}]`
}

/** 校验产物：规范化节点 + 静态类型；形状/类型有问题时为 null（父节点不再级联报错） */
interface TypedNode {
  readonly node: PlanExprNode
  readonly type: PlanExprType
}

/**
 * 校验任意 JSON 输入（`PlanExprNode` 或带 `schema` 的 `PlanExprV1` 外层）。
 *
 * 非对象 / 缺 `kind` / 未知 `kind` / 未知键 / 非有限常量 / 类型错误 / 结构超限
 * 一律返回 `issues`，**不抛异常**。
 */
export function validatePlanExpr(input: unknown, options: PlanExprValidationOptions): PlanExprValidation {
  const state: ValidationState = { options, issues: [], nodes: 0, reported: new Set() }

  validateOptions(state)
  // 选项不是对象（undefined / null / 数组 / 标量）⇒ 就此收口：后续节点校验会读
  // `options.forbidWinner` / `planVersion` / `layer`，继续走下去只会在数据通道抛 TypeError。
  // fail closed：只返回 options 层面的 issue（契约是"任何输入不抛异常"）。
  if (!isPlainObject(options)) return { issues: state.issues }
  // 不是 JSON（循环引用 / BigInt / undefined）⇒ 就此收口：继续解析只会产生派生噪声
  if (!checkJsonBudget(state, input)) return { issues: state.issues }
  const unwrapped = unwrapExpression(state, input)
  if (!unwrapped.ok) return { issues: state.issues }

  const typed = validateNode(state, unwrapped.value, "", 1)
  if (state.issues.length > 0 || typed === null) return { issues: state.issues }
  // **真正**规范化（不是把校验期构造的节点原样吐出）：`-0` 归零 + 对象键排序，
  // 数组顺序与 `weighted-sum` 节点结构不变。`typedExpression.node` 与
  // `normalizedExpression` 指向同一份规范化结果，避免调用方拿到未规范化的等价副本。
  // 校验器已逐节点重建 AST，输入中的共享引用不会留到规范化阶段。
  const normalized = normalizePlanExpr(typed.node)
  return {
    issues: state.issues,
    typedExpression: { node: normalized, type: typed.type },
    normalizedExpression: normalized,
  }
}

/** 校验选项（`forbidWinner` 必填、`maxMechanicRound` 正整数、`planVersion` / `layer` 词表） */
function validateOptions(state: ValidationState): void {
  const { options } = state
  if (!isPlainObject(options)) {
    issue(state, "", "invalid-option", "validation options must be an object with an explicit forbidWinner boolean")
    return
  }
  if (typeof options.forbidWinner !== "boolean") {
    issue(state, "", "invalid-option", "forbidWinner must be an explicit boolean (the terminal endpoint policy must never be implicit)")
  }
  const maxRound = options.maxMechanicRound
  if (maxRound !== undefined && (typeof maxRound !== "number" || !Number.isInteger(maxRound) || maxRound <= 0)) {
    issue(state, "", "invalid-option", `maxMechanicRound must be a positive integer (got ${String(maxRound)})`)
  }
  const version = options.planVersion
  if (version !== undefined && version !== "GamePlanV1" && version !== "GamePlanV2") {
    issue(state, "", "invalid-option", `planVersion must be "GamePlanV1" or "GamePlanV2" (got ${String(version)})`)
  }
  if (options.layer !== undefined && !isPlanExprLayerKey(options.layer)) {
    issue(state, "", "invalid-layer", `layer must be "" / "general" / "single:<label>" (got ${String(options.layer)})`)
  }
}

/**
 * JSON 体积上限（UTF-8 字节）。返回 false = 输入根本不是 JSON（调用方就此收口）。
 *
 * 序列化失败（循环引用 / BigInt 等）⇒ `json-unserializable`：这类输入**不是** JSON，
 * 必须拒收而不是猜。序列化成功但超限 ⇒ `json-too-large`（仍继续做结构校验，使问题
 * 清单同时反映形状错误）。
 */
function checkJsonBudget(state: ValidationState, input: unknown): boolean {
  let json: string | undefined
  try {
    json = JSON.stringify(input)
  } catch (error) {
    issue(state, "", "json-unserializable", `input is not serializable JSON: ${(error as Error).message}`)
    return false
  }
  if (json === undefined) {
    issue(state, "", "json-unserializable", `input has no JSON representation (got ${typeLabelOf(input)})`)
    return false
  }
  const bytes = Buffer.byteLength(json, "utf8")
  if (bytes > MAX_EXPR_JSON_BYTES) {
    limitIssue(state, "", "json-too-large", `expression JSON is ${bytes} bytes, exceeding MAX_EXPR_JSON_BYTES=${MAX_EXPR_JSON_BYTES}`)
  }
  return true
}

/** `unwrapExpression` 的结果：`ok: false` = 没有可校验的表达式（已报 issue） */
type UnwrappedExpression = { readonly ok: true; readonly value: unknown } | { readonly ok: false }

/**
 * 取出表达式节点：`{schema, expression}` 外层（`PlanExprV1`）或裸节点。
 *
 * 判别规则 = 是否为带 `schema` 键的普通对象；带 `schema` 时**必须**给出合法
 * `plan-expr/1` 与 `expression`，不接受"schema 写错就当裸节点"的猜测。
 */
function unwrapExpression(state: ValidationState, input: unknown): UnwrappedExpression {
  if (isPlainObject(input) && "schema" in input) {
    checkKeys(state, input, "", ["schema", "expression"])
    if (input.schema !== PLAN_EXPR_SCHEMA) {
      issue(state, "schema", "unknown-schema", `unknown schema: ${String(input.schema)} (expected "${PLAN_EXPR_SCHEMA}")`)
    }
    if (!("expression" in input)) {
      issue(state, "expression", "empty-expression", "PlanExprV1 requires an expression node")
      return { ok: false }
    }
    return { ok: true, value: input.expression }
  }
  if (input === undefined) {
    issue(state, "", "empty-expression", "expression is required")
    return { ok: false }
  }
  // 裸节点：`null` 也走节点通道（由 validateNode 报 invalid-node，而不是当成"缺失"）
  return { ok: true, value: input }
}

/**
 * 递归校验 + 类型推导，返回规范化节点。
 *
 * 深度 / 节点预算超限后**停止递归**（返回 null）：既避免为恶意深层输入付出栈深，也保证
 * 报出的问题数量可控。
 */
function validateNode(state: ValidationState, raw: unknown, path: string, depth: number): TypedNode | null {
  state.nodes += 1
  if (state.nodes > MAX_EXPR_NODES) {
    limitIssue(state, path, "too-many-nodes", `expression has more than MAX_EXPR_NODES=${MAX_EXPR_NODES} nodes`)
    return null
  }
  if (depth > MAX_EXPR_DEPTH) {
    limitIssue(state, path, "too-deep", `expression nesting exceeds MAX_EXPR_DEPTH=${MAX_EXPR_DEPTH}`)
    return null
  }
  if (!isPlainObject(raw)) {
    issue(state, path, "invalid-node", `expression node must be an object with a kind (got ${typeLabelOf(raw)})`)
    return null
  }
  if (!("kind" in raw)) {
    issue(state, path, "invalid-node", "expression node requires a kind")
    return null
  }
  const kind = raw.kind
  if (typeof kind !== "string" || !EXPR_KINDS.has(kind)) {
    issue(state, childPath(path, "kind"), "unknown-kind", `unknown expression kind: ${String(kind)}`)
    return null
  }
  switch (kind as PlanExprKind) {
    case "literal":
      return validateLiteralNode(state, raw, path)
    case "field":
      return validateFieldNode(state, raw, path)
    case "mechanic":
      return validateMechanicNode(state, raw, path)
    case "legacy-when":
      return validateLegacyWhenNode(state, raw, path)
    case "intent":
      return validateIntentNode(state, raw, path)
    case "intent-is":
      return validateIntentIsNode(state, raw, path)
    case "if":
      return validateIfNode(state, raw, path, depth)
    case "not":
      return validateNotNode(state, raw, path, depth)
    case "and":
    case "or":
      return validateJunctionNode(state, raw, path, depth, kind as "and" | "or")
    case "compare":
      return validateCompareNode(state, raw, path, depth)
    case "add":
    case "multiply":
    case "min":
    case "max":
      return validateVariadicNumberNode(state, raw, path, depth, kind)
    case "subtract":
    case "divide":
    case "mod":
      return validateBinaryNumberNode(state, raw, path, depth, kind)
    case "negate":
    case "reciprocal":
    case "abs":
      return validateUnaryNumberNode(state, raw, path, depth, kind)
    case "clamp":
      return validateClampNode(state, raw, path, depth)
    case "indicator":
      return validateIndicatorNode(state, raw, path, depth)
    case "weighted-sum":
      return validateWeightedSumNode(state, raw, path, depth)
  }
  // 词表外 kind 已在上面返回；这里只是穷尽性兜底（不抛异常）。
  return null
}

// ── 各节点 ────────────────────────────────────────────────────────────

function validateLiteralNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "value"])
  if (!("value" in raw)) {
    issue(state, childPath(path, "value"), "missing-key", "literal requires a value")
    return null
  }
  const value = raw.value
  if (!isPlanExprValue(value)) {
    issue(state, childPath(path, "value"), "invalid-type", `literal value must be a number, boolean or string (got ${typeLabelOf(value)})`)
    return null
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    issue(state, childPath(path, "value"), "non-finite-literal", `literal number must be finite (got ${String(value)})`)
    return null
  }
  return { node: { kind: "literal", value }, type: typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string" }
}

function validateFieldNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "field"])
  if (typeof raw.field !== "string") {
    if (!("field" in raw)) issue(state, childPath(path, "field"), "missing-key", "field node requires a field name")
    else issue(state, childPath(path, "field"), "invalid-type", `field must be a string (got ${typeLabelOf(raw.field)})`)
    return null
  }
  const field = raw.field
  const fieldPath = childPath(path, "field")
  if (!isKnownPlanField(field)) {
    issue(state, fieldPath, "unknown-field", `unknown field: ${field}`)
    return null
  }
  return { node: { kind: "field", field }, type: strictFieldType(field) }
}

function validateMechanicNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "endpoint"])
  const endpoint = raw.endpoint
  if (typeof endpoint !== "string") {
    if (!("endpoint" in raw)) issue(state, childPath(path, "endpoint"), "missing-key", "mechanic node requires an endpoint")
    else issue(state, childPath(path, "endpoint"), "invalid-type", `endpoint must be a string (got ${typeLabelOf(endpoint)})`)
    return null
  }
  const endpointPath = childPath(path, "endpoint")
  if (!isOpeningEndpointKey(endpoint)) {
    issue(state, endpointPath, "unknown-endpoint", `unknown mechanic endpoint: ${endpoint}`)
    return null
  }
  // `equipmentBefore:<…>:<beforeRound>` 的 **beforeRound <= 1 恒不可读**：
  // `opening-outcome.ts` 的 `equipmentAttachedBeforeRoundOf` 对 `beforeRound <= 1` 直接返回
  // null（"R1 之前"没有可观测快照）⇒ 这种端点永远不可能给出读数，属静态可判的死端点。
  const equipmentWindow = /^equipmentBefore:(-?\d+):(-?\d+):(-?\d+)$/.exec(endpoint)
  const beforeRound = equipmentWindow === null ? null : Number(equipmentWindow[3])
  if (beforeRound !== null && beforeRound <= 1) {
    issue(
      state,
      endpointPath,
      "invalid-mechanic-window",
      `mechanic endpoint "${endpoint}" can never be readable: equipmentBefore requires beforeRound >= 2 ("before round 1" has no observable snapshot, opening-outcome returns null)`,
    )
    return null
  }
  if (state.options.forbidWinner === true && endpoint === "winner") {
    issue(state, endpointPath, "forbidden-endpoint", 'mechanic endpoint "winner" is a terminal outcome and is forbidden here (forbidWinner)')
    return null
  }
  const maxRound = state.options.maxMechanicRound
  if (maxRound !== undefined) {
    const lastRound = openingEndpointLastRoundOf(endpoint)
    if (lastRound === null || lastRound > maxRound) {
      issue(
        state,
        endpointPath,
        "mechanic-round-exceeded",
        lastRound === null
          ? `mechanic endpoint "${endpoint}" has no round bound (terminal outcome) but maxMechanicRound=${maxRound} was declared`
          : `mechanic endpoint "${endpoint}" reads through round ${lastRound}, later than maxMechanicRound=${maxRound}`,
      )
      return null
    }
  }
  return { node: { kind: "mechanic", endpoint }, type: "number" }
}

function validateLegacyWhenNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "when", "mode"])
  if ("mode" in raw && raw.mode !== "all" && raw.mode !== "any") {
    issue(state, childPath(path, "mode"), "invalid-type", `legacy-when mode must be "all" or "any" (got ${String(raw.mode)})`)
  }
  // 缺省 = all（与 GamePlan 的入口 / 出边 / 局部规则 / checkpoint 同义）；判定类用 any
  const mode: "all" | "any" = raw.mode === "any" ? "any" : "all"
  const when = raw.when
  if (when === undefined) return { node: { kind: "legacy-when", mode }, type: "boolean" }
  if (!Array.isArray(when)) {
    issue(state, childPath(path, "when"), "invalid-type", `legacy-when when must be an array (got ${typeLabelOf(when)})`)
    return null
  }
  let ok = true
  const conditions: WhenConditionV1[] = []
  for (let i = 0; i < when.length; i++) {
    const memberPath = indexPath(path, "when", i)
    const member = when[i]
    if (!isPlainObject(member)) {
      issue(state, memberPath, "invalid-when", `legacy-when condition must be an object (got ${typeLabelOf(member)})`)
      ok = false
      continue
    }
    if (isAnyOfWhenCondition(member)) {
      checkKeys(state, member, memberPath, ["anyOf"])
      const anyOf = member.anyOf
      if (!Array.isArray(anyOf)) {
        issue(state, childPath(memberPath, "anyOf"), "invalid-when", `anyOf must be an array of atomic conditions (got ${typeLabelOf(anyOf)})`)
        ok = false
        continue
      }
      const atoms: SimpleWhenConditionV1[] = []
      for (let j = 0; j < anyOf.length; j++) {
        const atomPath = indexPath(memberPath, "anyOf", j)
        const atom = anyOf[j]
        if (!isPlainObject(atom) || isAnyOfWhenCondition(atom)) {
          // 旧 `when` 语法**不允许嵌套 anyOf**（v1 限制，旧校验器同样拒收）
          issue(state, atomPath, "invalid-when", "anyOf members must be atomic {field, op, value} conditions (nesting is not allowed)")
          ok = false
          continue
        }
        const typedAtom = validateLegacyWhenAtom(state, atom, atomPath)
        if (typedAtom === null) {
          ok = false
          continue
        }
        atoms.push(typedAtom)
      }
      conditions.push({ anyOf: atoms })
      continue
    }
    const typedMember = validateLegacyWhenAtom(state, member, memberPath)
    if (typedMember === null) {
      ok = false
      continue
    }
    conditions.push(typedMember)
  }
  if (!ok) return null
  return { node: { kind: "legacy-when", when: conditions, mode }, type: "boolean" }
}

/**
 * 单条原子旧条件：键面 / 字段白名单 / 算子 / 字面量 JSON 类型。
 *
 * 刻意**不做** defId / tag / 技能归属一类存在性检查：那属于现有计划校验器（需要牌表与
 * 版本数据），AST 校验器不自行猜测；也不做旧 `compare` 的数值字符串 / 布偶同化——
 * `legacy-when` 的运行时行为由旧谓词原样保留。
 */
function validateLegacyWhenAtom(
  state: ValidationState,
  atom: Record<string, unknown>,
  path: string,
): SimpleWhenConditionV1 | null {
  checkKeys(state, atom, path, ["field", "op", "value"])
  let ok = true
  if (typeof atom.field !== "string") {
    issue(state, childPath(path, "field"), "invalid-when", `legacy-when field must be a string (got ${typeLabelOf(atom.field)})`)
    ok = false
  } else if (!isKnownPlanField(atom.field)) {
    issue(state, childPath(path, "field"), "unknown-field", `unknown field: ${atom.field}`)
    ok = false
  }
  if (typeof atom.op !== "string" || !COMPARE_OPS.has(atom.op)) {
    issue(state, childPath(path, "op"), "unknown-op", `unknown op: ${String(atom.op)}`)
    ok = false
  }
  const value = atom.value
  if (typeof value === "string") {
    if (value.startsWith("$")) {
      const ref = value.slice(1)
      if (!isKnownPlanField(ref)) {
        issue(state, childPath(path, "value"), "unknown-field", `unknown $field reference: ${ref}`)
        ok = false
      }
    }
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      issue(state, childPath(path, "value"), "non-finite-literal", `legacy-when value must be finite (got ${String(value)})`)
      ok = false
    }
  } else if (typeof value !== "boolean") {
    issue(state, childPath(path, "value"), "invalid-when-value", `legacy-when value must be a number, boolean or string (got ${typeLabelOf(value)})`)
    ok = false
  }
  if (!ok) return null
  return {
    field: atom.field as string,
    op: atom.op as PlanConditionOp,
    value: atom.value as number | string | boolean,
  }
}

function validateIntentNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "path"])
  const intentPathValue = raw.path
  if (typeof intentPathValue !== "string") {
    if (!("path" in raw)) issue(state, childPath(path, "path"), "missing-key", "intent node requires a path")
    else issue(state, childPath(path, "path"), "invalid-type", `intent path must be a string (got ${typeLabelOf(intentPathValue)})`)
    return null
  }
  const pathPath = childPath(path, "path")
  if (!INTENT_PATHS.has(intentPathValue)) {
    issue(state, pathPath, "unknown-intent-path", `unknown intent path: ${intentPathValue}`)
    return null
  }
  if (!checkIntentReadable(state, path)) return null
  const intentPath = intentPathValue as PlanIntentExprPath
  return { node: { kind: "intent", path: intentPath }, type: staticTypeOfIntentPath(intentPath) }
}

function validateIntentIsNode(state: ValidationState, raw: Record<string, unknown>, path: string): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "intentId"])
  const intentId = raw.intentId
  if (typeof intentId !== "string") {
    if (!("intentId" in raw)) issue(state, childPath(path, "intentId"), "missing-key", "intent-is requires an intentId")
    else issue(state, childPath(path, "intentId"), "invalid-type", `intentId must be a string (got ${typeLabelOf(intentId)})`)
    return null
  }
  if (intentId.length === 0) {
    issue(state, childPath(path, "intentId"), "invalid-type", "intentId must be a non-empty string")
    return null
  }
  if (!checkIntentReadable(state, path)) return null
  return { node: { kind: "intent-is", intentId }, type: "boolean" }
}

/**
 * `intent` / `intent-is` 的静态可用性：V1 计划不接受意图节点；含意图节点时必须显式
 * 声明层（portfolio 的 general / single:<label> / 旧单树空串，不默认选另一层）。
 */
function checkIntentReadable(state: ValidationState, path: string): boolean {
  if (state.options.planVersion === "GamePlanV1") {
    issue(state, path, "intent-requires-v2", "intent nodes read GamePlanV2 state and are not available for a GamePlanV1 plan")
    return false
  }
  if (state.options.layer === undefined) {
    issue(
      state,
      path,
      "layer-required",
      'intent nodes require an explicit layer ("" / "general" / "single:<label>"): the layer must never be defaulted',
    )
    return false
  }
  return true
}

function validateIfNode(state: ValidationState, raw: Record<string, unknown>, path: string, depth: number): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "condition", "then", "else"])
  const condition = validateChild(state, raw, "condition", path, depth)
  const thenNode = validateChild(state, raw, "then", path, depth)
  const elseNode = validateChild(state, raw, "else", path, depth)
  if (condition === null || thenNode === null || elseNode === null) return null
  if (condition.type !== "boolean") {
    issue(state, childPath(path, "condition"), "type-mismatch", `if condition must be boolean (got ${condition.type})`)
    return null
  }
  if (thenNode.type !== elseNode.type) {
    issue(
      state,
      childPath(path, "else"),
      "if-branch-type-mismatch",
      `if branches must have the same type (then is ${thenNode.type}, else is ${elseNode.type})`,
    )
    return null
  }
  return {
    node: { kind: "if", condition: condition.node, then: thenNode.node, else: elseNode.node },
    type: thenNode.type,
  }
}

function validateNotNode(state: ValidationState, raw: Record<string, unknown>, path: string, depth: number): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "operand"])
  const operand = validateChild(state, raw, "operand", path, depth)
  if (operand === null) return null
  if (operand.type !== "boolean") {
    issue(state, childPath(path, "operand"), "type-mismatch", `not operand must be boolean (got ${operand.type})`)
    return null
  }
  return { node: { kind: "not", operand: operand.node }, type: "boolean" }
}

function validateJunctionNode(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
  kind: "and" | "or",
): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "operands"])
  const operands = validateOperands(state, raw, path, depth)
  if (operands === null) return null
  if (operands.length === 0) {
    // 新 AST **强制非空**：空数组的兼容语义只留在 legacy-when（all=true / any=false）
    issue(state, childPath(path, "operands"), "empty-operands", `${kind} requires at least one boolean operand (empty ${kind} is only expressible as legacy-when)`)
    return null
  }
  for (let i = 0; i < operands.length; i++) {
    const operand = operands[i]
    if (operand === undefined) return null
    if (operand.type !== "boolean") {
      issue(state, indexPath(path, "operands", i), "type-mismatch", `${kind} operands must be boolean (got ${operand.type})`)
      return null
    }
  }
  return { node: { kind, operands: operands.map((operand) => operand.node) }, type: "boolean" }
}

function validateCompareNode(state: ValidationState, raw: Record<string, unknown>, path: string, depth: number): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "op", "left", "right"])
  let ok = true
  if (typeof raw.op !== "string" || !COMPARE_OPS.has(raw.op)) {
    issue(state, childPath(path, "op"), "unknown-op", `unknown op: ${String(raw.op)}`)
    ok = false
  }
  const left = validateChild(state, raw, "left", path, depth)
  const right = validateChild(state, raw, "right", path, depth)
  if (left === null || right === null || !ok) return null
  const op = raw.op as PlanConditionOp
  if (left.type !== right.type) {
    issue(
      state,
      childPath(path, "right"),
      "compare-type-mismatch",
      `compare operands must have the same type (left is ${left.type}, right is ${right.type}); the new AST has no implicit type assimilation`,
    )
    return null
  }
  if (op !== "==" && op !== "!=" && left.type !== "number") {
    issue(state, childPath(path, "left"), "compare-requires-number", `${op} requires number operands (got ${left.type})`)
    return null
  }
  return { node: { kind: "compare", op, left: left.node, right: right.node }, type: "boolean" }
}

function validateVariadicNumberNode(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
  kind: string,
): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "operands"])
  const operands = validateOperands(state, raw, path, depth)
  if (operands === null) return null
  if (operands.length === 0) {
    issue(
      state,
      childPath(path, "operands"),
      "empty-operands",
      `${kind} requires at least one number operand (an empty ${kind} would depend on an identity element / produce a non-finite value)`,
    )
    return null
  }
  for (let i = 0; i < operands.length; i++) {
    const operand = operands[i]
    if (operand === undefined) return null
    if (operand.type !== "number") {
      issue(state, indexPath(path, "operands", i), "type-mismatch", `${kind} operands must be number (got ${operand.type})`)
      return null
    }
  }
  return {
    node: { kind: kind as "add" | "multiply" | "min" | "max", operands: operands.map((operand) => operand.node) },
    type: "number",
  }
}

function validateBinaryNumberNode(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
  kind: string,
): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "left", "right"])
  const left = validateChild(state, raw, "left", path, depth)
  const right = validateChild(state, raw, "right", path, depth)
  if (left === null || right === null) return null
  if (left.type !== "number") {
    issue(state, childPath(path, "left"), "type-mismatch", `${kind} left operand must be number (got ${left.type})`)
    return null
  }
  if (right.type !== "number") {
    issue(state, childPath(path, "right"), "type-mismatch", `${kind} right operand must be number (got ${right.type})`)
    return null
  }
  return { node: { kind: kind as "subtract" | "divide" | "mod", left: left.node, right: right.node }, type: "number" }
}

function validateUnaryNumberNode(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
  kind: string,
): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "operand"])
  const operand = validateChild(state, raw, "operand", path, depth)
  if (operand === null) return null
  if (operand.type !== "number") {
    issue(state, childPath(path, "operand"), "type-mismatch", `${kind} operand must be number (got ${operand.type})`)
    return null
  }
  return { node: { kind: kind as "negate" | "reciprocal" | "abs", operand: operand.node }, type: "number" }
}

function validateClampNode(state: ValidationState, raw: Record<string, unknown>, path: string, depth: number): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "value", "min", "max"])
  const value = validateChild(state, raw, "value", path, depth)
  const min = validateChild(state, raw, "min", path, depth)
  const max = validateChild(state, raw, "max", path, depth)
  if (value === null || min === null || max === null) return null
  for (const [key, typed] of [["value", value], ["min", min], ["max", max]] as const) {
    if (typed.type !== "number") {
      issue(state, childPath(path, key), "type-mismatch", `clamp ${key} must be number (got ${typed.type})`)
      return null
    }
  }
  return { node: { kind: "clamp", value: value.node, min: min.node, max: max.node }, type: "number" }
}

function validateIndicatorNode(state: ValidationState, raw: Record<string, unknown>, path: string, depth: number): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "condition"])
  const condition = validateChild(state, raw, "condition", path, depth)
  if (condition === null) return null
  if (condition.type !== "boolean") {
    issue(state, childPath(path, "condition"), "type-mismatch", `indicator condition must be boolean (got ${condition.type})`)
    return null
  }
  return { node: { kind: "indicator", condition: condition.node }, type: "number" }
}

function validateWeightedSumNode(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
): TypedNode | null {
  checkKeys(state, raw, path, ["kind", "terms"])
  const rawTerms = raw.terms
  if (!Array.isArray(rawTerms)) {
    if (!("terms" in raw)) issue(state, childPath(path, "terms"), "missing-key", "weighted-sum requires terms")
    else issue(state, childPath(path, "terms"), "invalid-type", `weighted-sum terms must be an array (got ${typeLabelOf(rawTerms)})`)
    return null
  }
  if (rawTerms.length > MAX_WEIGHTED_TERMS) {
    issue(
      state,
      childPath(path, "terms"),
      "too-many-weighted-terms",
      `weighted-sum has ${rawTerms.length} terms, exceeding MAX_WEIGHTED_TERMS=${MAX_WEIGHTED_TERMS}`,
    )
    return null
  }
  if (rawTerms.length === 0) {
    issue(state, childPath(path, "terms"), "empty-terms", "weighted-sum requires at least one term")
    return null
  }
  const terms: PlanExprWeightedTerm[] = []
  let ok = true
  for (let i = 0; i < rawTerms.length; i++) {
    const termPath = indexPath(path, "terms", i)
    const rawTerm = rawTerms[i]
    if (!isPlainObject(rawTerm)) {
      issue(state, termPath, "invalid-type", `weighted-sum term must be an object (got ${typeLabelOf(rawTerm)})`)
      ok = false
      continue
    }
    checkKeys(state, rawTerm, termPath, ["weight", "value"])
    const weight = rawTerm.weight
    if (typeof weight !== "number" || !Number.isFinite(weight)) {
      if (!("weight" in rawTerm)) issue(state, childPath(termPath, "weight"), "missing-key", "weighted-sum term requires a weight")
      else if (typeof weight !== "number") issue(state, childPath(termPath, "weight"), "invalid-type", `weight must be a number (got ${typeLabelOf(weight)})`)
      else issue(state, childPath(termPath, "weight"), "non-finite-literal", `weight must be finite (got ${String(weight)})`)
      ok = false
    }
    const value = validateChild(state, rawTerm, "value", termPath, depth)
    if (value === null) {
      ok = false
      continue
    }
    if (value.type !== "number") {
      issue(state, childPath(termPath, "value"), "type-mismatch", `weighted-sum term value must be number (got ${value.type})`)
      ok = false
      continue
    }
    terms.push({ weight: weight as number, value: value.node })
  }
  if (!ok || terms.length !== rawTerms.length) return null
  return { node: { kind: "weighted-sum", terms }, type: "number" }
}

/** 读取并校验一个必填子节点（缺键 / 非对象各报一条，不级联） */
function validateChild(
  state: ValidationState,
  raw: Record<string, unknown>,
  key: string,
  path: string,
  depth: number,
): TypedNode | null {
  if (!(key in raw)) {
    issue(state, childPath(path, key), "missing-key", `missing required key: ${key}`)
    return null
  }
  return validateNode(state, raw[key], childPath(path, key), depth + 1)
}

/** `operands` 数组的形状校验（成员逐个递归；缺失 / 非数组 / 任一成员非法 ⇒ null） */
function validateOperands(
  state: ValidationState,
  raw: Record<string, unknown>,
  path: string,
  depth: number,
): TypedNode[] | null {
  const rawOperands = raw.operands
  if (!Array.isArray(rawOperands)) {
    if (!("operands" in raw)) issue(state, childPath(path, "operands"), "missing-key", "missing required key: operands")
    else issue(state, childPath(path, "operands"), "invalid-type", `operands must be an array (got ${typeLabelOf(rawOperands)})`)
    return null
  }
  const operands: TypedNode[] = []
  let ok = true
  for (let i = 0; i < rawOperands.length; i++) {
    const operand = validateNode(state, rawOperands[i], indexPath(path, "operands", i), depth + 1)
    if (operand === null) {
      ok = false
      continue
    }
    operands.push(operand)
  }
  if (!ok || operands.length !== rawOperands.length) return null
  return operands
}

/** `intent.path` → 静态类型 */
function staticTypeOfIntentPath(path: PlanIntentExprPath): PlanExprType {
  switch (path) {
    case "active":
    case "scriptAborted":
      return "boolean"
    case "activeId":
      return "string"
    case "actionsSinceEntry":
    case "scriptStepIndex":
      return "number"
  }
  // 词表外路径（未校验输入）：按 number 兜底，不抛异常
  return "number"
}

// ── 有界结构预检（公开递归入口的前置条件）──────────────────────────────
//
// 为什么需要：`normalizePlanExpr` / `canonicalPlanExprJsonOf` / `planExprStaticTypeOf` 都是
// **公开的递归入口**，直接对未校验的深 AST 调用会一路递归到 `RangeError: Maximum call
// stack size exceeded`——那是个偶然的引擎限制，既不是稳定契约，也说不清是哪条限制被踩。
// 因此这三个入口先跑一次**迭代**预检：深度 / 节点数超限、出现非有限数、或出现环/共享引用
// （JSON 树不该有）时**明确抛 `RangeError`**，消息点名操作与具体限制。
//
// 契约（已写进各函数文档）：这三个函数的入参**必须是合法 AST**（通常来自
// `validatePlanExpr` 的 `normalizedExpression`）；超限输入抛 `RangeError`，不静默降级。
// 求值器另有一套"不抛异常"的预算防护（`evaluation-limit-exceeded`），二者分工明确。

/**
 * 迭代预检：AST 深度、节点数、有限数与树形。
 *
 * 深度口径与校验器一致（根 = 1）：只有带字符串 `kind` 的对象算一层节点，数组与
 * `terms[i]` / `when[i]` 这类容器不额外加深。
 */
function assertBoundedPlanExpr(expression: unknown, operation: string): void {
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: expression, depth: 0 }]
  const seen = new Set<object>()
  let nodes = 0
  while (stack.length > 0) {
    const frame = stack.pop() as { readonly value: unknown; readonly depth: number }
    const item = frame.value
    if (item === null || typeof item !== "object") continue
    if (seen.has(item)) {
      throw new RangeError(`${operation}: expression contains a cyclic or shared reference (the input must be a JSON tree)`)
    }
    seen.add(item)
    if (Array.isArray(item)) {
      for (const child of item) stack.push({ value: child, depth: frame.depth })
      continue
    }
    const isNode = typeof (item as { readonly kind?: unknown }).kind === "string"
    const childDepth = isNode ? frame.depth + 1 : frame.depth
    if (isNode) {
      nodes += 1
      if (childDepth > MAX_EXPR_DEPTH) {
        throw new RangeError(`${operation}: expression nesting exceeds MAX_EXPR_DEPTH=${MAX_EXPR_DEPTH}`)
      }
      if (nodes > MAX_EXPR_NODES) {
        throw new RangeError(`${operation}: expression has more than MAX_EXPR_NODES=${MAX_EXPR_NODES} nodes`)
      }
    }
    for (const key of Object.keys(item as Record<string, unknown>)) {
      const child = (item as Record<string, unknown>)[key]
      if (typeof child === "number" && !Number.isFinite(child)) {
        throw new RangeError(`${operation}: expression contains a non-finite number at "${key}" (${String(child)})`)
      }
      if (child !== null && typeof child === "object") stack.push({ value: child, depth: childDepth })
    }
  }
}

/**
 * 节点 → 静态类型（**不做校验**，只按结构映射）。
 *
 * 用途：诊断记录（§7.2 的"静态类型"列）与求值器的运行期类型核对。
 *
 * 契约：入参应为合法 AST（通常来自 `validatePlanExpr` 的 `normalizedExpression`）。
 * 深度超过 `MAX_EXPR_DEPTH`、节点数超过 `MAX_EXPR_NODES` 或含非有限数时**抛
 * `RangeError`**（递归前先跑迭代预检，不靠引擎栈深）；`null` / `undefined` 返回兜底类型。
 * 求值器调用本函数时会自行兜住该异常（求值对任何输入都不抛异常）。
 */
export function planExprStaticTypeOf(node: PlanExprNode | null | undefined): PlanExprType {
  // 未校验输入可能缺键（求值器的诊断列会在畸形 AST 上问类型）⇒ 不抛异常
  if (node === null || node === undefined || typeof node !== "object") return "number"
  assertBoundedPlanExpr(node, "planExprStaticTypeOf")
  switch (node.kind) {
    case "literal":
      return typeof node.value === "string" ? "string" : typeof node.value === "boolean" ? "boolean" : "number"
    case "field":
      return strictFieldType(node.field)
    case "mechanic":
    case "add":
    case "multiply":
    case "min":
    case "max":
    case "subtract":
    case "divide":
    case "mod":
    case "negate":
    case "reciprocal":
    case "abs":
    case "clamp":
    case "indicator":
    case "weighted-sum":
      return "number"
    case "legacy-when":
    case "intent-is":
    case "not":
    case "and":
    case "or":
    case "compare":
      return "boolean"
    case "intent":
      return staticTypeOfIntentPath(node.path)
    case "if":
      // 畸形输入可能缺 then：返回兜底类型而不是抛 TypeError
      return planExprStaticTypeOf(node.then)
  }
  return "number"
}

// ── 规范化与表达式身份 ──────────────────────────────────────────────────

/**
 * 规范化：**只**做 `-0` 归零与对象键排序。
 *
 * 数组顺序保持不变（错误定位、逐项分解与浮点求值顺序都依赖它），`weighted-sum` 保持原
 * 节点不展开，`undefined` 键丢弃（与 JSON 语义一致）。
 *
 * 契约：入参须为**合法 AST**（通常直接传 `validatePlanExpr().normalizedExpression`）。
 * 深度超过 `MAX_EXPR_DEPTH`、节点数超过 `MAX_EXPR_NODES`、含非有限数或环/共享引用时
 * **抛 `RangeError`**（递归前先跑迭代预检）——不静默产出半份结果。
 */
export function normalizePlanExpr(expression: PlanExprNode | PlanExprV1): PlanExprNode {
  const document = toDocument(expression)
  assertBoundedPlanExpr(document.expression, "normalizePlanExpr")
  return canonicalValueOf(document.expression) as PlanExprNode
}

/**
 * 表达式 → 规范化 JSON 文本（键排序 + `-0` 归零 + 数组顺序不变）。
 *
 * 契约同 {@link normalizePlanExpr}：合法 AST 输入；超限 / 非有限数 / 环 ⇒ `RangeError`。
 */
export function canonicalPlanExprJsonOf(expression: PlanExprNode | PlanExprV1): string {
  const document = toDocument(expression)
  assertBoundedPlanExpr(document.expression, "canonicalPlanExprJsonOf")
  return JSON.stringify(canonicalValueOf(document))
}

/**
 * 表达式身份：`sha256(canonicalJson({schema, expression})).slice(0, 12)`。
 *
 * 与 `planId` 的"内容寻址"同思路但**不是同一标识**：`id` / 标题 / 理由 / 作者等非行为
 * 元数据不进入哈希，schema 版本与规范化 AST 进入哈希。同一表达式跨进程结果稳定。
 *
 * 契约：合法 AST 输入；超限 / 非有限数 / 环 ⇒ `RangeError`（经
 * `canonicalPlanExprJsonOf` 的预检）。
 */
export function planExprExpressionIdOf(expression: PlanExprNode | PlanExprV1): string {
  return createHash("sha256").update(canonicalPlanExprJsonOf(expression), "utf8").digest("hex").slice(0, 12)
}

/** 统一成带 schema 的文档形态（裸节点补 `plan-expr/1`） */
function toDocument(expression: PlanExprNode | PlanExprV1): PlanExprV1 {
  if (isPlainObject(expression) && (expression as { schema?: unknown }).schema === PLAN_EXPR_SCHEMA && "expression" in expression) {
    return { schema: PLAN_EXPR_SCHEMA, expression: (expression as PlanExprV1).expression }
  }
  return { schema: PLAN_EXPR_SCHEMA, expression: expression as PlanExprNode }
}

/** 递归规范化（对象键排序、`-0` 归零、数组顺序不变） */
function canonicalValueOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValueOf)
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) {
      const item = source[key]
      if (item === undefined) continue
      out[key] = canonicalValueOf(item)
    }
    return out
  }
  // `-0` 与 `0` 在 JSON 里不可区分，但对象比较与哈希输入必须统一到 `0`
  if (typeof value === "number" && value === 0) return 0
  return value
}
