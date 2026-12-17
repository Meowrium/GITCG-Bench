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
 * `PlanMetricV1`（`plan-metric/1`）：自主中间指标的 schema、静态校验、内容寻址与只读求值。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` 与
 * `docs/character-design-plan.md` §3。契约边界：
 * - 单向依赖 `expression/`、`boundary-snapshots.ts`、`fields.ts`、`opening-probe.ts` 与
 *   `@gi-tcg/core` 的 `exposeState`；零文件 IO、零网络、零时钟/随机数；
 * - 指标必须静态求值为 `number`（布尔条件用 `indicator` 显式转为 0/1）；
 * - 指标场景强制 `forbidWinner=true`，并按切片回合上界约束 `maxMechanicRound`
 *   （`round-end(r) => r`，`round-action-start(r) => r - 1`；`r=1` 的 `round-action-start`
 *   拒收一切 `mechanic` 节点）；
 * - `decision-side` 恒经 `exposeState(side, state)` + `createPlayerFieldView` 构造上下文
 *   （`perspective="player"`, `transferable=true`）；`omniscient` 仅作独立离线消融上下文
 *   （`perspective="omniscient"`, `transferable=false`）；
 * - 切片未到达、运行期状态缺失（无 sidecar 时的 `strictMissingRuntimeFields`）、签名不匹配
 *   或层缺失一律落 `status="unavailable"`，绝不用邻近回合、默认层或 0/false 顶替。
 */

import { createHash } from "node:crypto"
import { exposeState, type GameData, type GameState } from "@gi-tcg/core"
import type { OpeningEndpointKey } from "./opening-probe.js"
import type { OpeningOutcomeRow } from "./opening-outcome.js"
import { type PbViewState, type PlanFieldContext } from "./fields.js"
import {
  findBoundarySnapshot,
  reconstructFieldContextFromBoundary,
  type PlanBoundaryCheckpoint,
  type PlanBoundarySliceAt,
  type PlanBoundarySnapshotsFile,
} from "./boundary-snapshots.js"
import {
  createOmniscientFieldView,
  createPlanExprContext,
  createPlayerFieldView,
  evaluatePlanExprDetailed,
  isPlanExprLayerKey,
  normalizePlanExpr,
  planExprExpressionIdOf,
  validatePlanExpr,
  type PlanExprLayerKey,
  type PlanExprNode,
  type PlanExprPerspective,
  type PlanExprType,
  type PlanExprUnavailableReason,
  type PlanExprWeightedSumBreakdown,
  type PlanIntentExprSnapshot,
} from "./expression/index.js"

export const PLAN_METRIC_SCHEMA = "plan-metric/1" as const
export const PLAN_METRIC_SET_SCHEMA = "plan-metric-set/1" as const
export const PLAN_METRIC_ID_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/

export type PlanMetricView = "decision-side" | "omniscient"
export type PlanMetricDirection = "higher" | "lower"

export interface PlanMetricV1 {
  readonly schema: typeof PLAN_METRIC_SCHEMA
  readonly id: string
  readonly title?: string
  readonly rationale?: string
  readonly planVersion: "GamePlanV1" | "GamePlanV2"
  readonly layer: PlanExprLayerKey
  readonly checkpoint?: PlanBoundaryCheckpoint
  readonly deltaSlices?: readonly [PlanBoundaryCheckpoint, PlanBoundaryCheckpoint]
  readonly view: PlanMetricView
  readonly direction?: PlanMetricDirection
  readonly expression: PlanExprNode
}

export interface PlanMetricSetV1 {
  readonly schema: typeof PLAN_METRIC_SET_SCHEMA
  readonly metrics: readonly PlanMetricV1[]
}

export interface PlanMetricIssue {
  readonly path: string
  readonly code: string
  readonly message: string
}

export interface PlanMetricDeckContext {
  readonly characters: readonly number[]
  readonly cards: readonly number[]
  readonly gameData: GameData
}

export interface PlanMetricValidationOptions {
  readonly deckContext?: PlanMetricDeckContext
}

export interface PlanMetricValidationResult {
  readonly issues: readonly PlanMetricIssue[]
  readonly metric?: PlanMetricV1
  readonly metricId?: string
  readonly expressionId?: string
  readonly valueType?: PlanExprType
}

export interface PlanMetricSetValidationResult {
  readonly issues: readonly PlanMetricIssue[]
  readonly metricSet?: PlanMetricSetV1
  readonly metricSetId?: string
  readonly metrics?: readonly {
    readonly id: string
    readonly metricId: string
    readonly expressionId: string
  }[]
}

export type PlanMetricUnavailableReason =
  | PlanExprUnavailableReason
  | "slice-not-reached"
  | "boundary-signature-mismatch"
  | "layer-not-found"
  | "metric-invalid"
  | "non-numeric-result"

export interface EvaluatePlanMetricInput {
  readonly metric: PlanMetricV1
  readonly side: 0 | 1
  readonly entries: readonly { readonly state: GameState }[]
  readonly gameData: GameData
  readonly boundarySnapshots?: PlanBoundarySnapshotsFile
  readonly mechanicsRow?: OpeningOutcomeRow
  readonly opponentDeckCards?: ReadonlyMap<number, number>
}

export interface PlanMetricEvaluation {
  readonly id: string
  readonly metricId: string
  readonly expressionId: string
  readonly status: "measured" | "unavailable"
  readonly value: number | null
  readonly reason?: PlanMetricUnavailableReason
  readonly path?: string
  readonly checkpoint?: PlanBoundaryCheckpoint
  readonly deltaSlices?: readonly [PlanBoundaryCheckpoint, PlanBoundaryCheckpoint]
  readonly sliceLogIndex?: number | readonly [number, number]
  readonly perspective: PlanExprPerspective
  readonly transferable: boolean
  readonly weightedSums?: readonly PlanExprWeightedSumBreakdown[]
}

const METRIC_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "schema",
  "id",
  "title",
  "rationale",
  "planVersion",
  "layer",
  "checkpoint",
  "deltaSlices",
  "view",
  "direction",
  "expression",
])

const CHECKPOINT_ALLOWED_KEYS: ReadonlySet<string> = new Set(["round", "at"])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function childPath(prefix: string, suffix: string): string {
  if (prefix === "") return suffix
  if (suffix === "") return prefix
  return `${prefix}.${suffix}`
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJsonValue)
  if (value !== null && typeof value === "object") {
    const src = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(src).sort()) {
      const item = src[key]
      if (item !== undefined) out[key] = canonicalJsonValue(item)
    }
    return out
  }
  if (typeof value === "number" && value === 0) return 0
  return value
}

function validateCheckpoint(
  raw: unknown,
  path: string,
  issues: PlanMetricIssue[],
): PlanBoundaryCheckpoint | null {
  if (!isPlainRecord(raw)) {
    issues.push({ path, code: "invalid-checkpoint", message: "checkpoint must be an object { round, at }" })
    return null
  }
  let ok = true
  for (const key of Object.keys(raw)) {
    if (!CHECKPOINT_ALLOWED_KEYS.has(key)) {
      issues.push({ path: `${path}.${key}`, code: "unknown-key", message: `unknown checkpoint key: ${key}` })
      ok = false
    }
  }
  if (typeof raw.round !== "number" || !Number.isInteger(raw.round) || raw.round < 1) {
    issues.push({ path: `${path}.round`, code: "invalid-checkpoint-round", message: "checkpoint.round must be a positive integer" })
    ok = false
  }
  if (raw.at !== "round-action-start" && raw.at !== "round-end") {
    issues.push({
      path: `${path}.at`,
      code: "invalid-checkpoint-at",
      message: 'checkpoint.at must be "round-action-start" or "round-end"',
    })
    ok = false
  }
  if (!ok) return null
  return { round: raw.round as number, at: raw.at as PlanBoundarySliceAt }
}

/** 每个边界切片对机制端点可读回合上界的上限（`round=1, round-action-start` 为 0） */
function sliceMechanicRoundLimitOf(checkpoint: PlanBoundaryCheckpoint): number {
  return checkpoint.at === "round-end" ? checkpoint.round : checkpoint.round - 1
}

/** 遍历已校验规范化 AST 里的所有 `mechanic` 节点（用于 zero-round 拒收及牌组 ID 解析） */
function visitMechanicNodes(
  node: PlanExprNode,
  path: string,
  visitor: (endpoint: OpeningEndpointKey, nodePath: string) => void,
): void {
  switch (node.kind) {
    case "mechanic":
      visitor(node.endpoint, path)
      return
    case "if":
      visitMechanicNodes(node.condition, childPath(path, "condition"), visitor)
      visitMechanicNodes(node.then, childPath(path, "then"), visitor)
      visitMechanicNodes(node.else, childPath(path, "else"), visitor)
      return
    case "not":
    case "negate":
    case "reciprocal":
    case "abs":
      visitMechanicNodes(node.operand, childPath(path, "operand"), visitor)
      return
    case "indicator":
      visitMechanicNodes(node.condition, childPath(path, "condition"), visitor)
      return
    case "and":
    case "or":
    case "add":
    case "multiply":
    case "min":
    case "max":
      node.operands.forEach((op, idx) => visitMechanicNodes(op, childPath(path, `operands[${idx}]`), visitor))
      return
    case "compare":
    case "subtract":
    case "divide":
    case "mod":
      visitMechanicNodes(node.left, childPath(path, "left"), visitor)
      visitMechanicNodes(node.right, childPath(path, "right"), visitor)
      return
    case "clamp":
      visitMechanicNodes(node.value, childPath(path, "value"), visitor)
      visitMechanicNodes(node.min, childPath(path, "min"), visitor)
      visitMechanicNodes(node.max, childPath(path, "max"), visitor)
      return
    case "weighted-sum":
      node.terms.forEach((term, idx) => visitMechanicNodes(term.value, childPath(path, `terms[${idx}].value`), visitor))
      return
    case "literal":
    case "field":
    case "legacy-when":
    case "intent":
    case "intent-is":
      return
  }
}

function checkDeckMechanicEndpoint(
  endpoint: OpeningEndpointKey,
  nodePath: string,
  deckContext: PlanMetricDeckContext,
  issues: PlanMetricIssue[],
): void {
  const { characters, cards, gameData } = deckContext
  const endpointPath = childPath(nodePath, "endpoint")

  let m = /^skillUses:(\d+):(\d+):(\d+)-(\d+)$/.exec(endpoint)
  if (m !== null) {
    const charId = Number(m[1])
    const skillId = Number(m[2])
    const charDef = gameData.characters.get(charId)
    const hasSkill = charDef?.skills?.some((s) => s.id === skillId) ?? false
    if (!characters.includes(charId) || charDef === undefined || !hasSkill) {
      issues.push({
        path: endpointPath,
        code: "unresolved-mechanic-id",
        message: `skillUses endpoint "${endpoint}" references character/skill not resolved in deck (${charId}:${skillId})`,
      })
    }
    return
  }

  m = /^equipmentBefore:(\d+):(\d+):(\d+)$/.exec(endpoint)
  if (m !== null) {
    const charId = Number(m[1])
    const equipDefId = Number(m[2])
    const hasEntity = gameData.entities.has(equipDefId)
    if (!characters.includes(charId) || !cards.includes(equipDefId) || !hasEntity) {
      issues.push({
        path: endpointPath,
        code: "unresolved-mechanic-id",
        message: `equipmentBefore endpoint "${endpoint}" references character/equipment not resolved in deck (${charId}:${equipDefId})`,
      })
    }
    return
  }

  m = /^damage:(\d+):(\d+)-(\d+)$/.exec(endpoint)
  if (m !== null) {
    const charId = Number(m[1])
    if (!characters.includes(charId) || !gameData.characters.has(charId)) {
      issues.push({
        path: endpointPath,
        code: "unresolved-mechanic-id",
        message: `damage endpoint "${endpoint}" references character ${charId} not in deck`,
      })
    }
    return
  }

  m = /^combatStatus:(\d+):(\d+)$/.exec(endpoint)
  if (m !== null) {
    const statusDefId = Number(m[1])
    if (!gameData.entities.has(statusDefId)) {
      issues.push({
        path: endpointPath,
        code: "unresolved-mechanic-id",
        message: `combatStatus endpoint "${endpoint}" references unknown entity ${statusDefId}`,
      })
    }
  }
}

/**
 * 严格校验单条 `PlanMetricV1`（never-throw）。
 *
 * 强制约束：
 * - 指标输出静态类型必须是 `number`（否则 `metric-requires-number`）；
 * - `forbidWinner=true`，且按 `checkpoint`/`deltaSlices` 的最小可读回合上界校验 `mechanic`；
 * - `{ round: 1, at: "round-action-start" }` 上界为 0 时拒绝所有 `mechanic` 节点。
 */
export function validatePlanMetric(
  input: unknown,
  options: PlanMetricValidationOptions = {},
): PlanMetricValidationResult {
  const issues: PlanMetricIssue[] = []
  if (!isPlainRecord(input)) {
    return { issues: [{ path: "", code: "invalid-metric", message: "metric must be a plain object" }] }
  }
  for (const key of Object.keys(input)) {
    if (!METRIC_ALLOWED_KEYS.has(key)) {
      issues.push({ path: key, code: "unknown-key", message: `unknown metric key: ${key}` })
    }
  }
  if (input.schema !== PLAN_METRIC_SCHEMA) {
    issues.push({
      path: "schema",
      code: "unknown-schema",
      message: `metric schema must be "${PLAN_METRIC_SCHEMA}" (got ${String(input.schema)})`,
    })
  }
  if (typeof input.id !== "string" || !PLAN_METRIC_ID_RE.test(input.id)) {
    issues.push({
      path: "id",
      code: "invalid-id",
      message: `metric id must match ${PLAN_METRIC_ID_RE.source} (got ${String(input.id)})`,
    })
  }
  if (input.title !== undefined && typeof input.title !== "string") {
    issues.push({ path: "title", code: "invalid-type", message: "metric title must be a string" })
  }
  if (input.rationale !== undefined && typeof input.rationale !== "string") {
    issues.push({ path: "rationale", code: "invalid-type", message: "metric rationale must be a string" })
  }

  const planVersionValid = input.planVersion === "GamePlanV1" || input.planVersion === "GamePlanV2"
  if (!planVersionValid) {
    issues.push({
      path: "planVersion",
      code: "invalid-plan-version",
      message: `planVersion must be "GamePlanV1" or "GamePlanV2" (got ${String(input.planVersion)})`,
    })
  }

  const layerValid = isPlanExprLayerKey(input.layer)
  if (!layerValid) {
    issues.push({
      path: "layer",
      code: "invalid-layer",
      message: `layer must be "", "general", or "single:<label>" (got ${String(input.layer)})`,
    })
  }

  if (input.view !== "decision-side" && input.view !== "omniscient") {
    issues.push({
      path: "view",
      code: "invalid-view",
      message: `view must be "decision-side" or "omniscient" (got ${String(input.view)})`,
    })
  }
  if (input.direction !== undefined && input.direction !== "higher" && input.direction !== "lower") {
    issues.push({
      path: "direction",
      code: "invalid-direction",
      message: `direction must be "higher" or "lower" (got ${String(input.direction)})`,
    })
  }

  const hasCheckpoint = input.checkpoint !== undefined
  const hasDeltaSlices = input.deltaSlices !== undefined
  let parsedCheckpoint: PlanBoundaryCheckpoint | null = null
  let parsedDelta: readonly [PlanBoundaryCheckpoint, PlanBoundaryCheckpoint] | null = null

  if (!hasCheckpoint && !hasDeltaSlices) {
    issues.push({ path: "", code: "missing-slice", message: "metric requires either checkpoint or deltaSlices" })
  } else if (hasCheckpoint && hasDeltaSlices) {
    issues.push({
      path: "deltaSlices",
      code: "conflicting-slices",
      message: "checkpoint and deltaSlices are mutually exclusive",
    })
  } else if (hasCheckpoint) {
    parsedCheckpoint = validateCheckpoint(input.checkpoint, "checkpoint", issues)
  } else {
    if (!Array.isArray(input.deltaSlices) || input.deltaSlices.length !== 2) {
      issues.push({
        path: "deltaSlices",
        code: "invalid-delta-slices",
        message: "deltaSlices must be a 2-element array [fromSlice, toSlice]",
      })
    } else {
      const fromSlice = validateCheckpoint(input.deltaSlices[0], "deltaSlices[0]", issues)
      const toSlice = validateCheckpoint(input.deltaSlices[1], "deltaSlices[1]", issues)
      if (fromSlice !== null && toSlice !== null) {
        parsedDelta = [fromSlice, toSlice]
      }
    }
  }

  // 根据切片推导机制端点回合上界：round-action-start(1) 时为 0（禁止一切 mechanic 节点）
  const effectiveMaxRound = parsedCheckpoint !== null
    ? sliceMechanicRoundLimitOf(parsedCheckpoint)
    : parsedDelta !== null
      ? Math.min(sliceMechanicRoundLimitOf(parsedDelta[0]), sliceMechanicRoundLimitOf(parsedDelta[1]))
      : undefined

  const exprValidation = validatePlanExpr(input.expression, {
    forbidWinner: true,
    ...(effectiveMaxRound !== undefined && effectiveMaxRound >= 1 ? { maxMechanicRound: effectiveMaxRound } : {}),
    ...(planVersionValid ? { planVersion: input.planVersion as "GamePlanV1" | "GamePlanV2" } : {}),
    ...(layerValid ? { layer: input.layer as PlanExprLayerKey } : {}),
  })

  for (const iss of exprValidation.issues) {
    issues.push({
      path: iss.path === "" ? "expression" : `expression.${iss.path}`,
      code: iss.code,
      message: iss.message,
    })
  }

  if (exprValidation.typedExpression !== undefined) {
    if (exprValidation.typedExpression.type !== "number") {
      issues.push({
        path: "expression",
        code: "metric-requires-number",
        message: `metric expression must have static type "number" (got "${exprValidation.typedExpression.type}"; wrap boolean expressions with indicator)`,
      })
    }
    const normalizedNode = exprValidation.typedExpression.node
    if (effectiveMaxRound === 0 || options.deckContext !== undefined) {
      visitMechanicNodes(normalizedNode, "expression", (endpoint, nodePath) => {
        if (effectiveMaxRound === 0) {
          issues.push({
            path: childPath(nodePath, "endpoint"),
            code: "mechanic-round-exceeded",
            message: `mechanic endpoint "${endpoint}" is not readable at round 1 action-start (effective max round is 0)`,
          })
        }
        if (options.deckContext !== undefined) {
          checkDeckMechanicEndpoint(endpoint, nodePath, options.deckContext, issues)
        }
      })
    }
  }

  if (issues.length > 0 || exprValidation.typedExpression === undefined) {
    return { issues }
  }

  const normalizedMetric: PlanMetricV1 = {
    schema: PLAN_METRIC_SCHEMA,
    id: input.id as string,
    ...(typeof input.title === "string" ? { title: input.title } : {}),
    ...(typeof input.rationale === "string" ? { rationale: input.rationale } : {}),
    planVersion: input.planVersion as "GamePlanV1" | "GamePlanV2",
    layer: input.layer as PlanExprLayerKey,
    ...(parsedCheckpoint !== null ? { checkpoint: parsedCheckpoint } : {}),
    ...(parsedDelta !== null ? { deltaSlices: parsedDelta } : {}),
    view: input.view as PlanMetricView,
    ...(input.direction !== undefined ? { direction: input.direction as PlanMetricDirection } : {}),
    expression: exprValidation.typedExpression.node,
  }

  return {
    issues,
    metric: normalizedMetric,
    metricId: planMetricIdOf(normalizedMetric),
    expressionId: planExprExpressionIdOf(normalizedMetric.expression),
    valueType: exprValidation.typedExpression.type,
  }
}

/** 严格校验 `PlanMetricSetV1` 指标集（检查各条指标与 id 唯一性；never-throw） */
export function validatePlanMetricSet(
  input: unknown,
  options: PlanMetricValidationOptions = {},
): PlanMetricSetValidationResult {
  const issues: PlanMetricIssue[] = []
  if (!isPlainRecord(input)) {
    return { issues: [{ path: "", code: "invalid-metric-set", message: "metric set must be a plain object" }] }
  }
  for (const key of Object.keys(input)) {
    if (key !== "schema" && key !== "metrics") {
      issues.push({ path: key, code: "unknown-key", message: `unknown metric set key: ${key}` })
    }
  }
  if (input.schema !== PLAN_METRIC_SET_SCHEMA) {
    issues.push({
      path: "schema",
      code: "unknown-schema",
      message: `metric set schema must be "${PLAN_METRIC_SET_SCHEMA}" (got ${String(input.schema)})`,
    })
  }
  if (!Array.isArray(input.metrics) || input.metrics.length === 0) {
    issues.push({
      path: "metrics",
      code: "empty-metrics",
      message: "metric set requires a non-empty metrics array",
    })
    return { issues }
  }

  const seenIds = new Set<string>()
  const validatedMetrics: PlanMetricV1[] = []
  const summaries: Array<{ id: string; metricId: string; expressionId: string }> = []

  for (let i = 0; i < input.metrics.length; i++) {
    const res = validatePlanMetric(input.metrics[i], options)
    for (const iss of res.issues) {
      issues.push({
        path: iss.path === "" ? `metrics[${i}]` : `metrics[${i}].${iss.path}`,
        code: iss.code,
        message: iss.message,
      })
    }
    if (res.metric !== undefined && res.metricId !== undefined && res.expressionId !== undefined) {
      if (seenIds.has(res.metric.id)) {
        issues.push({
          path: `metrics[${i}].id`,
          code: "duplicate-metric-id",
          message: `duplicate metric id "${res.metric.id}"`,
        })
      } else {
        seenIds.add(res.metric.id)
        validatedMetrics.push(res.metric)
        summaries.push({ id: res.metric.id, metricId: res.metricId, expressionId: res.expressionId })
      }
    }
  }

  if (issues.length > 0 || validatedMetrics.length !== input.metrics.length) {
    return { issues }
  }

  const metricSet: PlanMetricSetV1 = {
    schema: PLAN_METRIC_SET_SCHEMA,
    metrics: validatedMetrics,
  }

  return {
    issues,
    metricSet,
    metricSetId: planMetricSetIdOf(metricSet.metrics),
    metrics: summaries,
  }
}

/** 指标行为内容哈希（剔除 `id`/`title`/`rationale` 非行为元数据，12 hex） */
export function planMetricIdOf(metric: PlanMetricV1): string {
  const behavioral = canonicalJsonValue({
    schema: metric.schema,
    planVersion: metric.planVersion,
    layer: metric.layer,
    ...(metric.checkpoint !== undefined ? { checkpoint: metric.checkpoint } : {}),
    ...(metric.deltaSlices !== undefined ? { deltaSlices: metric.deltaSlices } : {}),
    view: metric.view,
    ...(metric.direction !== undefined ? { direction: metric.direction } : {}),
    expression: normalizePlanExpr(metric.expression),
  })
  return createHash("sha256").update(JSON.stringify(behavioral), "utf8").digest("hex").slice(0, 12)
}

/** 指标集内容哈希（保留各指标的 `id` 与行为定义，剔除 `title`/`rationale`，12 hex） */
export function planMetricSetIdOf(metrics: readonly PlanMetricV1[]): string {
  const payload = canonicalJsonValue({
    schema: PLAN_METRIC_SET_SCHEMA,
    metrics: metrics.map((metric) => ({
      id: metric.id,
      schema: metric.schema,
      planVersion: metric.planVersion,
      layer: metric.layer,
      ...(metric.checkpoint !== undefined ? { checkpoint: metric.checkpoint } : {}),
      ...(metric.deltaSlices !== undefined ? { deltaSlices: metric.deltaSlices } : {}),
      view: metric.view,
      ...(metric.direction !== undefined ? { direction: metric.direction } : {}),
      expression: normalizePlanExpr(metric.expression),
    })),
  })
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex").slice(0, 12)
}

/** 终局结果换算到指标所属计划视角（胜=1、平=0.5、负=0） */
export function metricOutcomeOf(winner: 0 | 1 | null, planSide: 0 | 1): 0 | 0.5 | 1 {
  if (winner === null) return 0.5
  return winner === planSide ? 1 : 0
}

/**
 * 从反序列化后的 `game_state_log` 提取**精确**回合切片（禁止邻近回合或错误阶段替补）。
 * - `round-end`：指定回合的第一条 `state.phase === "end"`；
 * - `round-action-start`：指定回合的第一条 `state.phase === "action"`。
 */
export function extractGameLogSlice(
  entries: readonly { readonly state: GameState }[],
  checkpoint: PlanBoundaryCheckpoint,
): { readonly state: GameState; readonly logIndex: number } | null {
  const targetPhase = checkpoint.at === "round-end" ? "end" : "action"
  for (let i = 0; i < entries.length; i++) {
    const state = entries[i]?.state
    if (state !== undefined && state.roundNumber === checkpoint.round && state.phase === targetPhase) {
      return { state, logIndex: i }
    }
  }
  return null
}

/**
 * 构造严格全知投影视图（离线消融专用；产物 `transferable=false`）：
 * 两侧均走 `exposeState(side, state)` 各自的视口，再把 `player[0]` / `player[1]` 合并，
 * 确保对手手牌与骰面未被遮蔽而结构字段与 `PbViewState` 完全同构。
 */
export function projectOmniscientViewState(state: GameState): PbViewState {
  const v0 = exposeState(0, state)
  const v1 = exposeState(1, state)
  return {
    ...v0,
    player: [v0.player[0]!, v1.player[1]!],
  } as unknown as PbViewState
}

interface SliceEvalOk {
  readonly ok: true
  readonly value: number
  readonly logIndex: number
  readonly weightedSums: readonly PlanExprWeightedSumBreakdown[]
}

interface SliceEvalFail {
  readonly ok: false
  readonly reason: PlanMetricUnavailableReason
  readonly path?: string
  readonly logIndex?: number
}

function evaluateMetricAtSlice(input: {
  readonly metric: PlanMetricV1
  readonly slice: PlanBoundaryCheckpoint
  readonly side: 0 | 1
  readonly entries: readonly { readonly state: GameState }[]
  readonly gameData: GameData
  readonly boundarySnapshots?: PlanBoundarySnapshotsFile
  readonly mechanicsRow?: OpeningOutcomeRow
  readonly opponentDeckCards?: ReadonlyMap<number, number>
}): SliceEvalOk | SliceEvalFail {
  const { metric, slice, side, entries, gameData, boundarySnapshots, mechanicsRow, opponentDeckCards } = input
  const extracted = extractGameLogSlice(entries, slice)
  if (extracted === null) {
    return { ok: false, reason: "slice-not-reached" }
  }

  const isOmniscient = metric.view === "omniscient"
  const playerState = exposeState(side, extracted.state) as unknown as PbViewState
  const targetState = isOmniscient ? projectOmniscientViewState(extracted.state) : playerState

  let fieldContext: PlanFieldContext
  let intentSnapshot: PlanIntentExprSnapshot | undefined

  const boundaryEntry = boundarySnapshots !== undefined
    ? findBoundarySnapshot(boundarySnapshots, slice)
    : undefined

  if (boundaryEntry !== undefined) {
    const reconstructed = reconstructFieldContextFromBoundary({
      state: playerState,
      side,
      gameData,
      entry: boundaryEntry,
      layer: metric.layer,
      opponentDeckCards,
    })
    if (!reconstructed.ok) {
      return { ok: false, reason: reconstructed.reason, path: "", logIndex: extracted.logIndex }
    }
    fieldContext = isOmniscient ? { ...reconstructed.fieldContext, state: targetState } : reconstructed.fieldContext
    intentSnapshot = reconstructed.intentSnapshot
  } else {
    fieldContext = {
      state: targetState,
      side,
      phaseId: null,
      actionsTakenThisTurn: Number.NaN,
      gameData,
      ...(opponentDeckCards !== undefined ? { opponentDeckCards } : {}),
      strictMissingRuntimeFields: true,
    }
  }

  const fieldView = isOmniscient
    ? createOmniscientFieldView(fieldContext)
    : createPlayerFieldView(fieldContext)

  const exprContext = createPlanExprContext({
    fieldView,
    ...(mechanicsRow !== undefined ? { mechanicsRow } : {}),
    ...(intentSnapshot !== undefined ? { intent: intentSnapshot } : {}),
    intentLayer: metric.layer,
  })

  const detail = evaluatePlanExprDetailed(metric.expression, exprContext)
  if (detail.result.status === "unavailable") {
    return {
      ok: false,
      reason: detail.result.reason,
      path: detail.result.path,
      logIndex: extracted.logIndex,
    }
  }
  if (detail.result.type !== "number" || typeof detail.result.value !== "number" || !Number.isFinite(detail.result.value)) {
    return { ok: false, reason: "non-numeric-result", path: "", logIndex: extracted.logIndex }
  }
  return {
    ok: true,
    value: normalizeZero(detail.result.value),
    logIndex: extracted.logIndex,
    weightedSums: detail.weightedSums,
  }
}

/**
 * 对单局 `game_state_log` + 可选边界 sidecar / 机制行执行**只读** `PlanMetricV1` 求值。
 *
 * - 先校验指标合法性（非法 ⇒ `metric-invalid`）；
 * - 切分 `checkpoint` 或 `deltaSlices`（`to - from`）；
 * - 任一环节不可读 ⇒ `status="unavailable"`，透传 `perspective` 与 `transferable`。
 */
export function evaluatePlanMetric(input: EvaluatePlanMetricInput): PlanMetricEvaluation {
  const rawMetric = input.metric as Partial<PlanMetricV1> | undefined
  const perspective: PlanExprPerspective = rawMetric?.view === "omniscient" ? "omniscient" : "player"
  const transferable = perspective === "player"
  const sliceMeta = rawMetric?.checkpoint !== undefined
    ? { checkpoint: rawMetric.checkpoint }
    : rawMetric?.deltaSlices !== undefined
      ? { deltaSlices: rawMetric.deltaSlices }
      : {}

  const validation = validatePlanMetric(input.metric)
  if (validation.issues.length > 0 || validation.metric === undefined || validation.metricId === undefined || validation.expressionId === undefined) {
    return {
      id: typeof rawMetric?.id === "string" ? rawMetric.id : "",
      metricId: "",
      expressionId: "",
      status: "unavailable",
      value: null,
      reason: "metric-invalid",
      path: validation.issues[0]?.path ?? "",
      ...sliceMeta,
      perspective,
      transferable,
    }
  }

  const metric = validation.metric
  const metricId = validation.metricId
  const expressionId = validation.expressionId

  if (metric.checkpoint !== undefined) {
    const res = evaluateMetricAtSlice({
      metric,
      slice: metric.checkpoint,
      side: input.side,
      entries: input.entries,
      gameData: input.gameData,
      boundarySnapshots: input.boundarySnapshots,
      mechanicsRow: input.mechanicsRow,
      opponentDeckCards: input.opponentDeckCards,
    })
    if (!res.ok) {
      return {
        id: metric.id,
        metricId,
        expressionId,
        status: "unavailable",
        value: null,
        reason: res.reason,
        ...(res.path !== undefined ? { path: res.path } : {}),
        checkpoint: metric.checkpoint,
        ...(res.logIndex !== undefined ? { sliceLogIndex: res.logIndex } : {}),
        perspective,
        transferable,
      }
    }
    return {
      id: metric.id,
      metricId,
      expressionId,
      status: "measured",
      value: res.value,
      checkpoint: metric.checkpoint,
      sliceLogIndex: res.logIndex,
      perspective,
      transferable,
      ...(res.weightedSums.length > 0 ? { weightedSums: res.weightedSums } : {}),
    }
  }

  const [fromSlice, toSlice] = metric.deltaSlices!
  const fromRes = evaluateMetricAtSlice({
    metric,
    slice: fromSlice,
    side: input.side,
    entries: input.entries,
    gameData: input.gameData,
    boundarySnapshots: input.boundarySnapshots,
    mechanicsRow: input.mechanicsRow,
    opponentDeckCards: input.opponentDeckCards,
  })
  if (!fromRes.ok) {
    return {
      id: metric.id,
      metricId,
      expressionId,
      status: "unavailable",
      value: null,
      reason: fromRes.reason,
      ...(fromRes.path !== undefined ? { path: fromRes.path } : {}),
      deltaSlices: metric.deltaSlices,
      ...(fromRes.logIndex !== undefined ? { sliceLogIndex: [fromRes.logIndex, fromRes.logIndex] as const } : {}),
      perspective,
      transferable,
    }
  }

  const toRes = evaluateMetricAtSlice({
    metric,
    slice: toSlice,
    side: input.side,
    entries: input.entries,
    gameData: input.gameData,
    boundarySnapshots: input.boundarySnapshots,
    mechanicsRow: input.mechanicsRow,
    opponentDeckCards: input.opponentDeckCards,
  })
  if (!toRes.ok) {
    return {
      id: metric.id,
      metricId,
      expressionId,
      status: "unavailable",
      value: null,
      reason: toRes.reason,
      ...(toRes.path !== undefined ? { path: toRes.path } : {}),
      deltaSlices: metric.deltaSlices,
      ...(toRes.logIndex !== undefined ? { sliceLogIndex: [fromRes.logIndex, toRes.logIndex] as const } : {}),
      perspective,
      transferable,
    }
  }

  const delta = toRes.value - fromRes.value
  if (!Number.isFinite(delta)) {
    return {
      id: metric.id,
      metricId,
      expressionId,
      status: "unavailable",
      value: null,
      reason: "non-finite-result",
      path: "",
      deltaSlices: metric.deltaSlices,
      sliceLogIndex: [fromRes.logIndex, toRes.logIndex] as const,
      perspective,
      transferable,
    }
  }

  const combinedWeightedSums = [...fromRes.weightedSums, ...toRes.weightedSums]
  return {
    id: metric.id,
    metricId,
    expressionId,
    status: "measured",
    value: normalizeZero(delta),
    deltaSlices: metric.deltaSlices,
    sliceLogIndex: [fromRes.logIndex, toRes.logIndex] as const,
    perspective,
    transferable,
    ...(combinedWeightedSums.length > 0 ? { weightedSums: combinedWeightedSums } : {}),
  }
}
