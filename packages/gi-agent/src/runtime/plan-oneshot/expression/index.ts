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
 * 封闭表达式组件（`PlanExprV1`）的公开导出。
 *
 * 设计文档：`packages/gi-agent/docs/closed-expression-component-plan.md`。
 * 首版范围 = 可导入的 JSON AST + 严格校验 + 同步解释执行 + V2 只读快照适配；
 * **不**接 PlanMetric CLI、锦标赛或 `plan:reflect` 编排（那些是后续接入点）。
 *
 * 使用顺序（调用方契约）：
 * 1. `validatePlanExpr(ast, { forbidWinner: true, maxMechanicRound, planVersion, layer })`
 *    —— 有问题就拒收（不抛异常）；无问题时用 `normalizedExpression` 求值；
 * 2. `createPlanExprContext({ fieldView, mechanicsRow, intent, intentLayer })`
 *    —— 字段读 `resolvePlanField`、端点读 `openingEndpointValueOf`、V2 读只读快照；
 * 3. `evaluatePlanExpr(node, context)` → `ok | unavailable`（不可读不得补默认值）；
 *    `evaluatePlanExprDetailed` 另外给出逐节点诊断与 `weighted-sum` 分解。
 */

// ── 数据层：AST / 类型 / 结构限制 / 上下文与结果类型 ──────────────────────
export {
  MAX_EXPR_DEPTH,
  MAX_EXPR_NODES,
  MAX_WEIGHTED_TERMS,
  MAX_EXPR_JSON_BYTES,
  PLAN_EXPR_SCHEMA,
  PLAN_EXPR_KINDS,
  PLAN_EXPR_COMPARE_OPS,
  PLAN_EXPR_INTENT_PATHS,
  PLAN_EXPR_ISSUE_CODES,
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
  type PlanExprFieldView,
  type PlanExprIssue,
  type PlanExprIssueCode,
  type PlanExprJunctionNode,
  type PlanExprKind,
  type PlanExprLayerKey,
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
  type PlanExprV1,
  type PlanExprValidation,
  type PlanExprValidationOptions,
  type PlanExprValue,
  type PlanExprVariadicNumberNode,
  type PlanExprWeightedSumBreakdown,
  type PlanExprWeightedSumNode,
  type PlanExprWeightedSumTerm,
  type PlanExprWeightedTerm,
  type PlanIntentExprActive,
  type PlanIntentExprPath,
  type PlanIntentExprSnapshot,
} from "./types.js"

// ── 校验层：形状 / 类型推导 / 规范化 / 表达式身份 ──────────────────────────
export {
  validatePlanExpr,
  planExprStaticTypeOf,
  normalizePlanExpr,
  canonicalPlanExprJsonOf,
  planExprExpressionIdOf,
} from "./validate.js"

// ── 求值层：同步解释执行 / 不可读传播 / 诊断 ──────────────────────────────
export { evaluatePlanExpr, evaluatePlanExprDetailed, playerPerspectiveResultOf } from "./evaluate.js"

// ── 读取适配层：现有只读接口 → 求值上下文 ────────────────────────────────
export {
  PlanExprContextError,
  createPlanFieldReader,
  createOpeningMechanicReader,
  createIntentReader,
  createPlanExprContext,
  createPlayerFieldView,
  createOmniscientFieldView,
  type PlanExprContextOptions,
} from "./adapters.js"

// ── V2 只读快照（不改 slot / 不推状态机 / 分层隔离）───────────────────────
export {
  isPlanExprLayerKey,
  activeIntentOf,
  createIntentExprSnapshot,
  createIntentExprSnapshots,
  type PlanIntentSnapshotInput,
} from "./v2-context.js"
