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
 * 逐拍证据的装配、校验与"过滤前后可恢复性"读数（P0-3 的核心）。
 *
 * 装配的**单一来源**在本文件；实时驱动 `packages/gi-agent/.scratch/p0-driver.mts` /
 * `shadow-live.mts` 用的是同一份字段契约的镜像实现（两个 worktree 之间不能互相 import），
 * 因此这里额外提供 {@link validateTickEvidence}：任何一份落盘证据都必须能通过这套校验，
 * 包括键齐备、null 必须带原因、身份检查无 error、脱敏无泄漏。
 *
 * 过滤两面（P0-4 依赖这条读数）：
 * - **过滤前** = `pendingRequest` 里的全部引擎候选（`candidates.raw`）；
 * - **过滤后** = plan trace 条目的 `candidateCount`（计划侧 effectless / 预算闸等过滤后
 *   实际参与规则匹配与 thenMiss 分类的候选面）。两者之差落 `droppedByPlanFilter`，
 *   口径不同（如 `switchHands` 的 candidateCount 是手牌张数）时该键为 null 而不是硬减。
 */

import type { PlanTraceEntry } from "../../../src/runtime/plan-oneshot/trace.js"
import type {
  CandidateSet,
  CandidateSummary,
  CodeVersion,
  Finding,
  MatchedRule,
  NullReason,
  OpponentRecord,
  PlanIdentity,
  StateSummary,
  TickEvidenceV1,
} from "./schema.js"
import { REQUIRED_TICK_FIELDS, TICK_EVIDENCE_SCHEMA, hasNullReason } from "./schema.js"
import { redactForEvidence } from "./redaction.js"

type AnyObj = Record<string, unknown>
const isObj = (v: unknown): v is AnyObj => typeof v === "object" && v !== null && !Array.isArray(v)
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)

/** 装配输入：一次决策点的三条来源（桥状态、玩家视角 state、plan trace 条目） */
export interface BuildTickInput {
  session: string
  game: string
  /** 局内拍序（1 起） */
  tick: number
  viewSide: 0 | 1
  /** 桥 `/status` 读数 */
  status: AnyObj
  /** 桥 `/state` 读数（玩家自己视角） */
  state: unknown
  /** 本拍 rpc 之后 plan trace 的最后一条条目；无 trace（未运行 PlanPlayerIO）= null */
  traceEntry: PlanTraceEntry | null
  plan: PlanIdentity
  opponent: OpponentRecord
  codeVersion: CodeVersion
  p0MulliganDeviated?: boolean | null
  p0MulliganDeviatedSource?: TickEvidenceV1["p0MulliganDeviatedSource"]
  /** state 的来源标签（进 `redaction.note`） */
  stateSourceLabel?: string
  /** 落盘时刻（缺省 = 现在） */
  at?: string
}

const METHOD_SEMANTICS: Record<string, CandidateSet["semantics"]> = {
  action: "engine-actions",
  switchHands: "hand-cards",
  chooseActive: "active-candidates",
  rerollDice: "dice",
  selectCard: "card-choices",
}

/** pendingRequest 的 oneof 取值（`{$case, value}`） */
function requestCase(req: unknown): { method: string | null; value: AnyObj | null } {
  if (!isObj(req)) return { method: null, value: null }
  const method = typeof req.$case === "string" ? req.$case : null
  const value = isObj(req.value) ? req.value : null
  return { method, value }
}

const costSumOf = (action: AnyObj): number | undefined => {
  const total = asArray(action.requiredCost)
    .map((c) => (isObj(c) && typeof c.count === "number" ? c.count : 0))
    .reduce((a, b) => a + b, 0)
  return total > 0 ? total : undefined
}

const previewDamageOf = (action: AnyObj): number | undefined => {
  for (const p of asArray(action.preview)) {
    if (isObj(p) && p.$case === "damage" && isObj(p.value)) {
      const d = num(p.value.damage)
      if (d !== undefined) return d
    }
  }
  return undefined
}

/** 单个候选动作 → 摘要（只取玩家视角可见的字段） */
function summarizeAction(action: unknown, index: number): CandidateSummary {
  const a = isObj(action) ? action : {}
  const oneof = isObj(a.action) ? a.action : {}
  const actionCase = typeof oneof.$case === "string" ? oneof.$case : "unknown"
  const value = isObj(oneof.value) ? oneof.value : {}
  const out: CandidateSummary = { index, actionCase }
  const skillDefId = num(value.skillDefinitionId)
  if (skillDefId !== undefined) out.skillDefId = skillDefId
  const cardDefId = num(value.cardDefinitionId)
  if (cardDefId !== undefined) out.cardDefId = cardDefId
  const targets = asArray(value.targetIds).filter((t): t is number => typeof t === "number")
  if (targets.length > 0) out.targetDefIds = targets
  const validity = num(a.validity)
  if (validity !== undefined) out.validity = validity
  if (typeof a.isFast === "boolean") out.isFast = a.isFast
  const cost = costSumOf(a)
  if (cost !== undefined) out.costSum = cost
  const dmg = previewDamageOf(a)
  if (dmg !== undefined) out.previewDamage = dmg
  return out
}

/** 过滤前候选集合（从 pendingRequest 归一化） */
export function rawCandidatesOf(
  method: string | null,
  pendingRequest: unknown,
): { raw: CandidateSummary[] | null; semantics: CandidateSet["semantics"] } {
  const { value } = requestCase(pendingRequest)
  const semantics = (method && METHOD_SEMANTICS[method]) || "unknown"
  if (!value) return { raw: null, semantics }
  if (method === "action") return { raw: asArray(value.action).map(summarizeAction), semantics }
  if (method === "chooseActive") {
    const rows: CandidateSummary[] = asArray(value.candidateIds).map((id, i) => ({
      index: i,
      actionCase: "chooseActive",
      targetDefIds: typeof id === "number" ? [id] : [],
    }))
    return { raw: rows, semantics }
  }
  if (method === "selectCard") {
    const rows: CandidateSummary[] = asArray(value.candidateDefinitionIds).map((id, i) => ({
      index: i,
      actionCase: "selectCard",
      cardDefId: typeof id === "number" ? id : undefined,
    }))
    return { raw: rows, semantics }
  }
  if (method === "switchHands") {
    const rows: CandidateSummary[] = asArray(value.handCardDefinitionIds).map((id, i) => ({
      index: i,
      actionCase: "switchHands",
      cardDefId: typeof id === "number" ? id : undefined,
    }))
    return { raw: rows, semantics }
  }
  // rerollDice 的 request 是空 message：候选面即本人骰池，数量由 state 读
  if (method === "rerollDice") return { raw: [], semantics }
  return { raw: null, semantics }
}

/** 过滤后候选面（plan trace 条目）：只有 `action` 的 candidateCount 语义与 raw 可比 */
export function candidateSetOf(
  method: string | null,
  pendingRequest: unknown,
  traceEntry: PlanTraceEntry | null,
): CandidateSet {
  const { raw, semantics } = rawCandidatesOf(method, pendingRequest)
  const used = traceEntry && typeof traceEntry.candidateCount === "number" ? traceEntry.candidateCount : null
  const comparable = semantics === "engine-actions" && raw !== null && used !== null
  return {
    method: method ?? "unknown",
    raw,
    rawCount: raw === null ? null : raw.length,
    usedCandidateCount: used,
    chosen: traceEntry ? (traceEntry.chosen ?? null) : null,
    droppedByPlanFilter: comparable ? (raw.length as number) - (used as number) : null,
    semantics,
  }
}

const matchedRuleOf = (e: PlanTraceEntry | null): MatchedRule | null => {
  if (!e || !e.matchedRule) return null
  const r = e.matchedRule
  const out: MatchedRule = { scope: r.scope, priority: r.priority, reason: r.reason }
  if (r.layer !== undefined) out.layer = String(r.layer)
  if (r.layerLabel !== undefined) out.layerLabel = r.layerLabel
  if (r.intentId !== undefined) out.intentId = r.intentId
  if (r.scriptStep !== undefined) out.scriptStep = r.scriptStep
  return out
}

/** 从 trace 的 `mulligan.matchesRequested` 判 p0 起手是否偏离计划 */
export function mulliganDeviationOf(
  entries: readonly PlanTraceEntry[],
): { value: boolean | null; source: TickEvidenceV1["p0MulliganDeviatedSource"]; reason: string | null } {
  const ws = entries.find((e) => e.method === "switchHands" && e.round === 0)
  if (!ws) {
    return {
      value: null,
      source: "legacy-not-recorded",
      reason: "trace 里没有起手 switchHands 条目，无法判断 p0 是否偏离计划留牌",
    }
  }
  const m = (ws as unknown as { mulligan?: { matchesRequested?: boolean | null } }).mulligan
  if (!m) {
    return {
      value: null,
      source: "legacy-not-recorded",
      reason: "起手 switchHands 条目没有 mulligan 回写（换牌事件未观测），无法判断是否偏离",
    }
  }
  if (m.matchesRequested === true) return { value: false, source: "trace-mulligan-matchesRequested", reason: null }
  if (m.matchesRequested === false) return { value: true, source: "trace-mulligan-matchesRequested", reason: null }
  return {
    value: null,
    source: "declared-mulligan-vs-removed",
    reason: "mulligan.matchesRequested = null（chosen 为 null），请求侧不可判，不推测",
  }
}

/**
 * 装配一条逐拍证据。缺什么就在 `nullReasons` 里写清原因，**不推测、不倒填**。
 */
export function buildTickEvidence(input: BuildTickInput): TickEvidenceV1 {
  const at = input.at ?? new Date().toISOString()
  const nullReasons: NullReason[] = []
  const { method, value } = requestCase(input.status.pendingRequest)
  const pendingMethod = method ?? (typeof input.status.pendingMethod === "string" ? input.status.pendingMethod : "unknown")
  const pendingRequest = value ? input.status.pendingRequest : null
  if (!pendingRequest) nullReasons.push({ field: "pendingRequest", reason: "桥没有给出本拍 pendingRequest" })

  const trace = input.traceEntry
  const sigHash = trace && typeof trace.sigHash === "string" ? trace.sigHash : null
  const stateSignature = trace && typeof trace.stateSignature === "string" ? trace.stateSignature : null
  if (!trace) {
    nullReasons.push({ field: "traceSeq", reason: "本拍没有 plan trace 条目（PlanPlayerIO 未运行或 rpc 失败）" })
    nullReasons.push({ field: "sigHash", reason: "同上：没有 trace 条目就没有签名指针" })
    nullReasons.push({ field: "matchedRule", reason: "同上：没有 trace 条目就没有规则命中读数" })
    nullReasons.push({ field: "thenMiss", reason: "同上：没有 trace 条目就没有 thenMiss" })
    nullReasons.push({ field: "fallbackUsed", reason: "同上：没有 trace 条目就没有兜底读数" })
  } else if (trace.fallbackUsed && !trace.matchedRule) {
    nullReasons.push({ field: "matchedRule", reason: "本拍走兜底（fallbackUsed = true），没有规则命中" })
  }
  if (trace && input.codeVersion.traceSignatures === "lean" && !sigHash) {
    nullReasons.push({ field: "sigHash", reason: "lean 模式下该 trace 条目没有 sigHash（旧条目或非 lean 写入）" })
  }

  const redacted = redactForEvidence(input.state, input.viewSide, input.stateSourceLabel)
  if (redacted.stateView === null) nullReasons.push({ field: "stateView", reason: "本拍没有取得玩家视角 state" })

  const dv = trace?.decisionView
  const decision = {
    dice: dv ? dv.dice.map(String) : null,
    diceTotal: dv ? dv.dice.length : null,
    hand: dv ? [...dv.hand] : null,
    handCount: dv ? dv.hand.length : null,
    remainingActions: dv && dv.remainingActions !== undefined ? (dv.remainingActions ?? null) : null,
  }
  if (!dv) nullReasons.push({ field: "decision", reason: "trace 条目没有 decisionView（旧格式），决策时刻骰/手牌读数不可得" })

  const mull = input.p0MulliganDeviated !== undefined
    ? {
        value: input.p0MulliganDeviated,
        source: input.p0MulliganDeviatedSource ?? ("not-applicable" as const),
        reason: null as string | null,
      }
    : { value: null, source: "legacy-not-recorded" as const, reason: "调用侧未提供 p0 起手偏离判定" }
  if (mull.value === null) {
    nullReasons.push({ field: "p0MulliganDeviated", reason: mull.reason ?? "起手偏离不可判" })
  }

  return {
    schema: TICK_EVIDENCE_SCHEMA,
    session: input.session,
    game: input.game,
    tick: input.tick,
    at,
    viewSide: input.viewSide,
    round: trace ? trace.round : num(input.status.round) ?? null,
    turn: trace ? trace.turn : null,
    phaseId: trace ? trace.phaseId : null,
    traceSeq: trace ? trace.seq : null,
    sigHash,
    stateSignature,
    pendingMethod,
    pendingRequest,
    candidates: candidateSetOf(pendingMethod, pendingRequest, trace),
    matchedRule: matchedRuleOf(trace),
    fallbackUsed: trace ? trace.fallbackUsed : null,
    fallbackPolicy: trace && typeof trace.fallbackPolicy === "string" ? trace.fallbackPolicy : null,
    thenMiss: trace ? [...(trace.thenMiss ?? [])] : null,
    thenMissAvailability: trace && trace.thenMissAvailability ? [...trace.thenMissAvailability] : null,
    chosen: trace ? (trace.chosen ?? null) : null,
    decision,
    stateView: redacted.stateView,
    stateSummary: redacted.stateSummary,
    plan: input.plan,
    opponent: input.opponent,
    p0MulliganDeviated: mull.value,
    p0MulliganDeviatedSource: mull.source,
    codeVersion: { ...input.codeVersion, recordedAt: at },
    nullReasons,
    redaction: redacted.report,
  }
}

const RULE_KEY = (r: MatchedRule): string => {
  if (r.scope === "global") return `global:${r.priority}`
  if (r.scope === "phase") return `phase:${r.priority}`
  if (r.scope === "script") return `script:${r.scriptStep ?? r.priority}`
  if (r.scope === "intent") return `intent:${r.intentId ?? "?"}:global:${r.priority}`
  return `opening:${r.priority}`
}

/**
 * 校验一条逐拍证据是否满足验收（P0-3/P2-8 的可判定部分）。
 * 返回 error 即"证据不可用"；warning 只提示需要人看。
 */
export function validateTickEvidence(ev: TickEvidenceV1): Finding[] {
  const out: Finding[] = []
  const err = (code: string, field: string, message: string) =>
    out.push({ code, severity: "error", field, message })
  const warn = (code: string, field: string, message: string) =>
    out.push({ code, severity: "warning", field, message })

  const obj = ev as unknown as AnyObj
  for (const field of REQUIRED_TICK_FIELDS) {
    if (!(field in obj)) err("missing-field", field, `逐拍证据缺必备键 ${field}`)
  }
  if (ev.schema !== TICK_EVIDENCE_SCHEMA) err("schema-mismatch", "schema", `schema = ${String(ev.schema)}，期望 ${TICK_EVIDENCE_SCHEMA}`)

  // null 必须带原因
  const nullables: [string, unknown][] = [
    ["pendingRequest", ev.pendingRequest],
    ["stateView", ev.stateView],
    ["traceSeq", ev.traceSeq],
    ["sigHash", ev.sigHash],
    ["matchedRule", ev.matchedRule],
    ["fallbackUsed", ev.fallbackUsed],
    ["thenMiss", ev.thenMiss],
    ["p0MulliganDeviated", ev.p0MulliganDeviated],
  ]
  for (const [field, value] of nullables) {
    if (field === "matchedRule" && value === null && ev.fallbackUsed === true) continue
    if (value === null && !hasNullReason(ev, field)) {
      err("null-without-reason", field, `${field} 为 null 但没有在 nullReasons 写明原因（禁止无因 null）`)
    }
  }

  // 身份
  if (ev.plan.identityFindings.length > 0) {
    err("identity-findings", "plan.identityFindings", ev.plan.identityFindings.join("; "))
  }
  if (!ev.plan.planId) err("identity-plan-id-missing", "plan.planId", "证据缺 planId")
  if (ev.plan.planId && ev.plan.armId && ev.plan.planId === ev.plan.armId && ev.plan.side === 0) {
    err("identity-arm-id-as-plan-id", "plan.planId", `side0 的 planId 等于臂名 ${ev.plan.armId}：臂名不能当作计划身份`)
  }
  if (ev.plan.side !== ev.viewSide) {
    err("identity-side-view-mismatch", "plan.side", `plan.side=${ev.plan.side} 与 viewSide=${ev.viewSide} 不一致`)
  }

  // 脱敏
  if (ev.redaction.viewSide !== ev.viewSide) {
    err("redaction-view-mismatch", "redaction.viewSide", "脱敏视角与本拍视角不一致")
  }
  if (ev.redaction.leaksDetected.length > 0) {
    warn("redaction-upstream-leak", "redaction.leaksDetected", `上游泄漏已抹掉：${ev.redaction.leaksDetected.join("; ")}`)
  }

  // 决策时刻骰/手牌读数（global:23 核对依赖这条）
  if (ev.decision.diceTotal === null || ev.decision.handCount === null) {
    if (!hasNullReason(ev, "decision")) err("decision-readout-missing", "decision", "缺骰/手牌读数且没有 null 原因")
  }
  if (ev.decision.diceTotal !== null && ev.stateSummary && ev.stateSummary.selfDiceTotal !== null) {
    if (ev.decision.diceTotal !== ev.stateSummary.selfDiceTotal) {
      warn(
        "state-vs-trace-mismatch",
        "decision.diceTotal",
        `trace decisionView 骰数 ${ev.decision.diceTotal} 与 state 读数 ${ev.stateSummary.selfDiceTotal} 不一致（state 可能已前移一拍）`,
      )
    }
  }

  // 候选两面自洽：过滤后不可能多于过滤前（多于即说明两次读数不同源）
  if (ev.candidates.droppedByPlanFilter !== null && ev.candidates.droppedByPlanFilter < 0) {
    err(
      "candidate-count-inconsistent",
      "candidates.droppedByPlanFilter",
      `过滤后候选数 ${ev.candidates.usedCandidateCount} 大于过滤前 ${ev.candidates.rawCount}：两次读数不同源，不能当作"被计划过滤"`,
    )
  }

  // 计划身份完整性（P2-8 要求"登记 plan 路径、planId、parentPlanId、armId"）
  if (!ev.plan.path) err("identity-plan-path-missing", "plan.path", "证据没有登记计划路径")
  if (!ev.plan.parentPlanId) warn("identity-parent-missing", "plan.parentPlanId", "证据没有 parentPlanId（谱系不完整）")
  if (!ev.opponent.driver || ev.opponent.driver === "unknown") {
    warn("opponent-unknown", "opponent.driver", "没有登记真实对手的驱动方式")
  }
  if (!ev.codeVersion.gitCommit) warn("code-version-no-commit", "codeVersion.gitCommit", "没有登记 git commit")
  return out
}

/** 校验失败即抛错的便捷包装（测试与 CI 用） */
export function assertTickEvidence(ev: TickEvidenceV1): void {
  const findings = validateTickEvidence(ev)
  const errors = findings.filter((f) => f.severity === "error")
  if (errors.length > 0) {
    throw new Error(`tick evidence invalid: ${errors.map((f) => `${f.code}[${f.field}] ${f.message}`).join("; ")}`)
  }
}

// ── 自声明约束核对（P0-3 的 global:23 验证面） ───────────────────────────────

/** 计划 `when` 子句（只读本检查支持的字段） */
export interface PlanCondition {
  field: string
  op: string
  value: unknown
}

export interface PlanRuleLike {
  priority?: number
  when?: PlanCondition[] | null
  then?: { action_case?: string }
  reason?: string
}

export interface ConstraintFailure {
  tick: number
  ruleKey: string
  planId: string | null
  field: string
  op: string
  expected: unknown
  actual: number | null
  message: string
}

/** 本检查支持的字段（其余字段求值交 fields.ts，不在本检查范围内——不做半套实现） */
export const CONSTRAINT_FIELDS = ["dice.total", "hand.count"] as const

const compare = (actual: number, op: string, expected: number): boolean | null => {
  switch (op) {
    case ">=": return actual >= expected
    case ">": return actual > expected
    case "<=": return actual <= expected
    case "<": return actual < expected
    case "==": return actual === expected
    case "!=": return actual !== expected
    default: return null
  }
}

/**
 * 核对"命中的规则是否满足它自声明的 `when`"。只对 {@link CONSTRAINT_FIELDS} 求值：
 * 这两个字段就是 P0-3 点名要查的 `global:23` 形态（`dice.total >= 2` 且
 * `hand.count >= 2`）。返回的每条 failure 都是一处**可复核的矛盾**。
 *
 * 语义边界：只查 trace 里 `matchedRule` 命中的规则；`fallbackUsed` 的拍不参与
 * （没有规则命中就没有自声明可违反）。字段不在支持集内的 `when` 项**跳过**并在
 * `skipped` 里点名，不当作通过。
 */
export function checkMatchedRuleConstraints(
  planJson: unknown,
  ticks: readonly TickEvidenceV1[],
): { failures: ConstraintFailure[]; skipped: string[]; checked: number } {
  const rules: PlanRuleLike[] = isObj(planJson) && Array.isArray(planJson.rules) ? (planJson.rules as PlanRuleLike[]) : []
  const planId = isObj(planJson) && typeof planJson.planId === "string" ? planJson.planId : null
  const byKey = new Map<string, PlanRuleLike>()
  rules.forEach((r, i) => {
    if (typeof r.priority === "number") byKey.set(`global:${r.priority}`, r)
    void i
  })
  const failures: ConstraintFailure[] = []
  const skipped = new Set<string>()
  let checked = 0
  for (const tick of ticks) {
    const rule = tick.matchedRule
    if (!rule || tick.fallbackUsed) continue
    const key = RULE_KEY(rule)
    const planRule = byKey.get(key)
    if (!planRule || !Array.isArray(planRule.when)) continue
    const actualOf: Record<string, number | null> = {
      "dice.total": tick.decision.diceTotal,
      "hand.count": tick.decision.handCount,
    }
    for (const cond of planRule.when) {
      if (!(CONSTRAINT_FIELDS as readonly string[]).includes(cond.field)) {
        skipped.add(`${key}.${cond.field}`)
        continue
      }
      const actual = actualOf[cond.field]
      if (actual === null || actual === undefined) {
        skipped.add(`${key}.${cond.field}(读数缺失)`)
        continue
      }
      if (typeof cond.value !== "number") {
        skipped.add(`${key}.${cond.field}(非数值比较)`)
        continue
      }
      const ok = compare(actual, cond.op, cond.value)
      if (ok === null) {
        skipped.add(`${key}.${cond.field}(未知算子 ${cond.op})`)
        continue
      }
      checked++
      if (!ok) {
        failures.push({
          tick: tick.tick,
          ruleKey: key,
          planId,
          field: cond.field,
          op: cond.op,
          expected: cond.value,
          actual,
          message: `tick ${tick.tick}: ${key} 声称需要 ${cond.field} ${cond.op} ${cond.value}，实际 ${actual}`,
        })
      }
    }
  }
  return { failures, skipped: [...skipped], checked }
}

// ── 可恢复性读数（"过滤前后证据是否可恢复"） ──────────────────────────────

export interface RecoverabilityReport {
  tick: number
  /** 过滤前：pendingRequest 与 raw 候选可恢复？ */
  beforeFilter: boolean
  /** 过滤后：计划侧实际候选面与选中项可恢复？ */
  afterFilter: boolean
  /** 脱敏前（= 玩家当时可见面）已具备？ */
  playerView: boolean
  /** 脱敏后仍可还原当前玩家视角 state？ */
  postRedactionState: boolean
  /** 本拍不可恢复的字段（含原因） */
  gaps: string[]
}

/**
 * 逐拍的"过滤前后是否可恢复"读数。
 *
 * 三层过滤，分别判：
 * 1. **引擎候选 → 计划候选**（`dropByPlanFilter`）：要求 raw 与 usedCandidateCount 两者都有；
 * 2. **玩家可见面 → 脱敏落盘**：对手私有构成按定义不可恢复（当时就不可见），
 *    本人 state 必须可完整还原；
 * 3. **旧记录 → 新证据**：`nullReasons` 里出现的字段即"旧记录无法补齐"清单位置。
 */
export function recoverabilityOf(ev: TickEvidenceV1): RecoverabilityReport {
  const gaps: string[] = []
  const beforeFilter = ev.candidates.raw !== null && ev.candidates.rawCount !== null
  if (!beforeFilter) gaps.push("过滤前候选面缺失（pendingRequest 未记录）")
  const afterFilter = ev.candidates.usedCandidateCount !== null && ev.chosen !== null
  if (!afterFilter) gaps.push("过滤后候选面或选中项缺失（无 trace 条目）")
  const playerView = ev.stateView !== null && ev.redaction.viewSide === ev.viewSide
  if (!playerView) gaps.push("玩家视角 state 缺失")
  const postRedactionState =
    ev.stateView !== null
    && ev.stateSummary !== null
    && ev.stateSummary.selfDiceTotal !== null
    && ev.stateSummary.selfHandCount !== null
  if (!postRedactionState) gaps.push("脱敏后本人骰/手牌读数不可还原")
  for (const r of ev.nullReasons) gaps.push(`${r.field}: ${r.reason}`)
  return { tick: ev.tick, beforeFilter, afterFilter, playerView, postRedactionState, gaps }
}

/** 从逐拍证据推出 session 级 state 摘要（供 summary 复用） */
export function stateSummaryOfTick(ev: TickEvidenceV1): StateSummary | null {
  return ev.stateSummary
}

// ── 轮转目录的读取（manifest 之外的唯一真源 = 文件本身） ─────────────────────

export interface ReadTicksResult {
  ticks: TickEvidenceV1[]
  /** 每个被读的文件及其贡献条数（同一条拍可能同时出现在 JSON 与 JSONL 里） */
  sources: { file: string; kind: "json" | "jsonl"; count: number; contributed: number }[]
  /** 因"同一拍已在 JSON 文件里出现"而跳过的重复条数 */
  duplicatesSkipped: number
  badLines: { file: string; line: number; error: string }[]
}

const tickKey = (ev: TickEvidenceV1): string => `${ev.session}|${ev.game}|${ev.tick}`

/**
 * 读一局的轮转证据目录（`<game>/ticks/`）。
 *
 * 落盘器每拍写**两份**：`ticks/<gen>/NNNNNN-tick.json` 与追加轮转的
 * `ticks/ticks-NNNN.jsonl`。读取侧因此必须去重，否则同一拍被数两遍——这是
 * "轮转不丢拍"的另一半：**不重复**。优先级：逐拍 JSON > JSONL 分片（JSON 是
 * 结构化真源，JSONL 只是便于流式消费的副本）。
 */
export function readTickEvidenceDir(dir: string, deps: {
  readdir: (d: string) => string[]
  readFile: (f: string) => string
  isDirectory: (p: string) => boolean
  join: (...parts: string[]) => string
}): ReadTicksResult {
  const result: ReadTicksResult = { ticks: [], sources: [], duplicatesSkipped: 0, badLines: [] }
  const seen = new Set<string>()
  const jsonFiles: string[] = []
  const jsonlFiles: string[] = []
  const walk = (d: string): void => {
    let names: string[] = []
    try {
      names = deps.readdir(d).sort()
    } catch {
      return
    }
    for (const name of names) {
      const full = deps.join(d, name)
      if (deps.isDirectory(full)) { walk(full); continue }
      if (name.endsWith("-tick.json")) jsonFiles.push(full)
      else if (name.endsWith(".jsonl")) jsonlFiles.push(full)
    }
  }
  walk(dir)

  for (const file of jsonFiles) {
    let rows: unknown[]
    try {
      const parsed: unknown = JSON.parse(deps.readFile(file))
      rows = Array.isArray(parsed) ? parsed : [parsed]
    } catch (e) {
      result.badLines.push({ file, line: 1, error: e instanceof Error ? e.message : String(e) })
      continue
    }
    let contributed = 0
    for (const row of rows) {
      const ev = row as TickEvidenceV1
      if (!ev || typeof ev.tick !== "number" || typeof ev.session !== "string") {
        result.badLines.push({ file, line: 1, error: "不是 tick evidence（缺 tick/session）" })
        continue
      }
      const key = tickKey(ev)
      if (seen.has(key)) { result.duplicatesSkipped += 1; continue }
      seen.add(key)
      result.ticks.push(ev)
      contributed += 1
    }
    result.sources.push({ file, kind: "json", count: rows.length, contributed })
  }

  for (const file of jsonlFiles) {
    let count = 0
    let contributed = 0
    deps.readFile(file).split(/\r?\n/).forEach((raw, i) => {
      const line = raw.trim()
      if (line.length === 0) return
      count += 1
      try {
        const ev = JSON.parse(line) as TickEvidenceV1
        if (!ev || typeof ev.tick !== "number" || typeof ev.session !== "string") {
          result.badLines.push({ file, line: i + 1, error: "不是 tick evidence" })
          return
        }
        const key = tickKey(ev)
        if (seen.has(key)) { result.duplicatesSkipped += 1; return }
        seen.add(key)
        result.ticks.push(ev)
        contributed += 1
      } catch (e) {
        result.badLines.push({ file, line: i + 1, error: e instanceof Error ? e.message : String(e) })
      }
    })
    result.sources.push({ file, kind: "jsonl", count, contributed })
  }

  result.ticks.sort((a, b) => a.tick - b.tick)
  return result
}
