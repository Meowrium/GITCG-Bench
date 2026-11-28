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
 * rule-ablation — 通用**预注册规则消融**的纯函数与类型（CLI 薄壳在
 * `cli/run-plan-rule-ablation.ts`）。
 *
 * 与 `plan:ablate` 的分工（**互补，不替换**）：
 * - `plan:ablate` 从 reflect 的 `ruleVerdicts` 出发，验证 `falsifiableClaim`；
 *   它的判据是"该规则在反思路径里的 claim 是否被引擎读数支持"。
 * - 本模块回答另一个问题：**把一条明确声明的规则从当前计划里拿掉（或换成预注册的
 *   修订形态）后，在同一批种子/座次/对手/数据版本上，主端点会怎么变。** 候选集、
 *   主端点与比较数量都在跑第一局之前冻结；不读 reflect verdicts，不按结果挑规则。
 *
 * 硬边界（读报告的人必须先读）：
 * 1. 这是**该干预下**的效果估计，不是"规则普遍因果有效"的证明。规则命中取决于局面，
 *    `perRuleHits` / `perRuleThenMiss` 是决策点计数，不是整局二元处理标签；本设施
 *    因此不做"命中局 vs 未命中局"的对比。
 * 2. 同种子配对只保证**开局段**与座次表对齐；两侧决策一旦分叉，骰流消费次数不同，
 *    整局事件不会逐点对齐。报告不得声称逐事件因果。
 * 3. 主端点（胜率或机制读数）由预注册冻结；多规则比较按预注册数量做 Bonferroni
 *    校正（分母 = 预注册规则数，不因某条 not-run 缩小）。
 * 4. `constraint-miss` / coverage / fallback / 规则命中数都是机制或过程读数；单独一个
 *    都不能推出"这条规则更强/更弱"。
 */

import type { DeckConfig, GameData } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "./game-plan-v2.js"
import { parseRuleKey, formatRuleKey } from "./rule-key.js"
import { applyPlanPatch, parsePlanPatchCommand } from "./plan-patch.js"
import {
  classifyPlanDiff,
  planContentDiffOf,
  planDiffShiftBreakdownOf,
  planDiffSummaryOf,
  type PlanDiffEntry,
} from "./plan-diff.js"
import { applyReflectLineage } from "./plan-lineage.js"
import { computePlanId, validateGamePlan } from "./validate.js"
import type { PlanBatchGameRow } from "./batch-runner.js"
import { bootstrapPercentileCiOf, signTestOf, type GateCi, type GateSignTest } from "./plan-gate.js"

// ─────────────────────────────────────────────────────────────────────────────
// 预注册 schema（跑任何一局之前冻结）
// ─────────────────────────────────────────────────────────────────────────────

export const RULE_ABLATION_PREREG_SCHEMA = "rule-ablation-prereg/1"
export const RULE_ABLATION_REPORT_SCHEMA = "rule-ablation-report/1"

/** 机制端点（只在预注册里声明；不按结果替换） */
export type RuleAblationMechanismMetric = "coverage" | "fallbackRate" | "rounds" | "ruleHits"

/**
 * 主端点。`winRate` 用 0/0.5/1 配对记分（平局半分，与 `plan:gate` 同口径）；
 * `mechanism` 是预注册的机制/过程读数，**不是强度裁决**。
 */
export type RuleAblationEndpoint =
  | { kind: "winRate" }
  | { kind: "mechanism"; metric: RuleAblationMechanismMetric; ruleRef?: string }

export interface RuleAblationPreregPlanRef {
  /** 相对当前工作目录（与现有 plan CLI 一致）或绝对路径 */
  file: string
  /** 计划文件原始字节的 sha256（64 小写 hex） */
  sha256: string
  /** 计划文件声明的 planId（必须等于 `computePlanId(loadedPlan)`） */
  planId: string
}

/**
 * 固定对手。`plan` = 冻结的对手计划文件；`baseline` / `random` = 策略对手。
 * `mirror` 被拒绝：它会随 base 计划一起变化，把"规则消融"变成"双方计划同时变"。
 */
export type RuleAblationPreregOpponent =
  | ({ type: "plan" } & RuleAblationPreregPlanRef)
  | { type: "baseline" }
  | { type: "random" }

export interface RuleAblationPreregRevise {
  when?: unknown[]
  then?: unknown
  reason?: string
}

export interface RuleAblationPreregRule {
  /** 稳定候选 id（报告/臂目录用；唯一） */
  id: string
  /** 被消融规则的 ruleRef（global / phase / intent 单树键） */
  ruleRef: string
  op: "remove" | "revise"
  /** 该候选的预注册说明（不是结果后的解释） */
  claim?: string
  /** op=revise 时的替换内容；至少要给 when 或 then */
  revise?: RuleAblationPreregRevise
}

export interface RuleAblationPrereg {
  schema: typeof RULE_ABLATION_PREREG_SCHEMA
  /** 本预注册的唯一标识（报告溯源用） */
  experimentId: string
  basePlan: RuleAblationPreregPlanRef
  opponent: RuleAblationPreregOpponent
  side: 0 | 1
  planDeckCode: string
  opponentDeckCode: string
  /** 数据版本；base/对手计划如声明了版本，必须与本值一致 */
  gameVersion: string
  seedBase: number
  /** 每臂总局数（`seatPairs=true` 时 = 2 × seed 数） */
  games: number
  alternateFirstPlayer: boolean
  /** 座次成对；缺省 false */
  seatPairs?: boolean
  endpoint: RuleAblationEndpoint
  /** 家族错误率；多规则时按 `alpha / rules.length` 校正 */
  alpha: number
  /** **冻结的候选全集**；全部都会跑，按结果删减会破坏校正分母 */
  rules: RuleAblationPreregRule[]
  /** 停止规则/预注册理由（可选，但会原样进报告） */
  stopRule?: string
}

// ─────────────────────────────────────────────────────────────────────────────
// 预注册解析（纯函数，任何 JSON 只产生错误文案、不抛）
// ─────────────────────────────────────────────────────────────────────────────

const PREREG_KEYS = new Set([
  "schema", "experimentId", "basePlan", "opponent", "side", "planDeckCode", "opponentDeckCode",
  "gameVersion", "seedBase", "games", "alternateFirstPlayer", "seatPairs", "endpoint", "alpha",
  "rules", "stopRule",
])
const PLAN_REF_KEYS = new Set(["file", "sha256", "planId"])
const OPPONENT_KEYS = new Set(["type", "file", "sha256", "planId"])
const ENDPOINT_KEYS = new Set(["kind", "metric", "ruleRef"])
const RULE_KEYS = new Set(["id", "ruleRef", "op", "claim", "revise"])
const REVISE_KEYS = new Set(["when", "then", "reason"])

const MECHANISM_METRICS: ReadonlySet<string> = new Set(["coverage", "fallbackRate", "rounds", "ruleHits"])
const SHA256_RE = /^[0-9a-f]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function unknownKeysOf(record: Record<string, unknown>, allowed: ReadonlySet<string>, where: string, errors: string[]): void {
  const extra = Object.keys(record).filter((key) => !allowed.has(key)).sort()
  if (extra.length > 0) errors.push(`${where}: 未知键 ${extra.join(", ")}（允许：${[...allowed].join(" / ")}）`)
}

function parsePlanRef(raw: unknown, where: string, errors: string[]): RuleAblationPreregPlanRef | null {
  if (!isRecord(raw)) {
    errors.push(`${where}: 必须是 {file, sha256, planId}`)
    return null
  }
  unknownKeysOf(raw, PLAN_REF_KEYS, where, errors)
  if (!isNonEmptyString(raw.file)) errors.push(`${where}.file: 必须是非空字符串`)
  if (typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256)) {
    errors.push(`${where}.sha256: 必须是 64 位小写 hex（计划文件原始字节的 sha256）`)
  }
  if (!isNonEmptyString(raw.planId)) errors.push(`${where}.planId: 必须是非空字符串`)
  if (!isNonEmptyString(raw.file) || typeof raw.sha256 !== "string" || !SHA256_RE.test(raw.sha256) || !isNonEmptyString(raw.planId)) {
    return null
  }
  return { file: raw.file, sha256: raw.sha256, planId: raw.planId }
}

function parseOpponent(raw: unknown, errors: string[]): RuleAblationPreregOpponent | null {
  if (!isRecord(raw)) {
    errors.push("opponent: 必须是对象")
    return null
  }
  const type = raw.type
  if (type === "baseline" || type === "random") {
    unknownKeysOf(raw, new Set(["type"]), "opponent", errors)
    return { type }
  }
  if (type === "mirror") {
    errors.push("opponent.type=mirror 被拒绝：镜像对手随 base 计划一起变，规则消融会同时改变双方计划（改用冻结的 plan 对手）")
    return null
  }
  if (type === "nn") {
    errors.push("opponent.type=nn 暂不支持：本设施要求对手身份可由冻结文件/策略类型稳定复现")
    return null
  }
  if (type !== "plan") {
    errors.push(`opponent.type: 只接受 plan|baseline|random，得到 ${JSON.stringify(type)}`)
    return null
  }
  unknownKeysOf(raw, OPPONENT_KEYS, "opponent", errors)
  const ref = parsePlanRef({ file: raw.file, sha256: raw.sha256, planId: raw.planId }, "opponent", errors)
  return ref === null ? null : { type: "plan", ...ref }
}

function parseEndpoint(raw: unknown, errors: string[]): RuleAblationEndpoint | null {
  if (!isRecord(raw)) {
    errors.push("endpoint: 必须是对象")
    return null
  }
  unknownKeysOf(raw, ENDPOINT_KEYS, "endpoint", errors)
  if (raw.kind === "winRate") {
    if (raw.metric !== undefined) errors.push("endpoint.metric 只能与 endpoint.kind=mechanism 一起给")
    if (raw.ruleRef !== undefined) errors.push("endpoint.ruleRef 只能与 endpoint.kind=mechanism、metric=ruleHits 一起给")
    return { kind: "winRate" }
  }
  if (raw.kind !== "mechanism") {
    errors.push(`endpoint.kind: 只接受 winRate|mechanism，得到 ${JSON.stringify(raw.kind)}`)
    return null
  }
  if (typeof raw.metric !== "string" || !MECHANISM_METRICS.has(raw.metric)) {
    errors.push(`endpoint.metric: 只接受 ${[...MECHANISM_METRICS].join("|")}，得到 ${JSON.stringify(raw.metric)}`)
    return null
  }
  const metric = raw.metric as RuleAblationMechanismMetric
  if (raw.ruleRef !== undefined) {
    if (metric !== "ruleHits") errors.push("endpoint.ruleRef 只对 metric=ruleHits 合法")
    else if (!isNonEmptyString(raw.ruleRef)) errors.push("endpoint.ruleRef: 必须是非空字符串")
  }
  return {
    kind: "mechanism",
    metric,
    ...(typeof raw.ruleRef === "string" && metric === "ruleHits" ? { ruleRef: raw.ruleRef } : {}),
  }
}

function parseRule(raw: unknown, index: number, errors: string[]): RuleAblationPreregRule | null {
  const where = `rules[${index}]`
  if (!isRecord(raw)) {
    errors.push(`${where}: 必须是对象`)
    return null
  }
  unknownKeysOf(raw, RULE_KEYS, where, errors)
  if (!isNonEmptyString(raw.id)) errors.push(`${where}.id: 必须是非空字符串`)
  if (!isNonEmptyString(raw.ruleRef)) errors.push(`${where}.ruleRef: 必须是非空字符串`)
  if (raw.op !== "remove" && raw.op !== "revise") {
    errors.push(`${where}.op: 只接受 remove|revise，得到 ${JSON.stringify(raw.op)}`)
  }
  if (raw.claim !== undefined && !isNonEmptyString(raw.claim)) {
    errors.push(`${where}.claim: 给了就必须是非空字符串`)
  }
  let revise: RuleAblationPreregRevise | undefined
  if (raw.revise !== undefined) {
    if (!isRecord(raw.revise)) {
      errors.push(`${where}.revise: 必须是对象`)
    } else {
      unknownKeysOf(raw.revise, REVISE_KEYS, `${where}.revise`, errors)
      const when = raw.revise.when
      const then = raw.revise.then
      const reason = raw.revise.reason
      if (when !== undefined && !Array.isArray(when)) errors.push(`${where}.revise.when: 必须是数组`)
      if (then !== undefined && !isRecord(then)) errors.push(`${where}.revise.then: 必须是对象`)
      if (reason !== undefined && typeof reason !== "string") errors.push(`${where}.revise.reason: 必须是字符串`)
      if (when === undefined && then === undefined) {
        errors.push(`${where}.revise: revise 至少要给 when 或 then（只改 reason 不构成行为差异，跑前会被拒）`)
      }
      if (Array.isArray(when) || isRecord(then) || typeof reason === "string") {
        revise = {
          ...(Array.isArray(when) ? { when } : {}),
          ...(isRecord(then) ? { then } : {}),
          ...(typeof reason === "string" ? { reason } : {}),
        }
      }
    }
  }
  if (raw.op === "remove" && raw.revise !== undefined) {
    errors.push(`${where}.revise: op=remove 不接受 revise 载荷`)
  }
  if (raw.op === "revise" && raw.revise === undefined) {
    errors.push(`${where}.revise: op=revise 必须给 revise 载荷`)
  }
  if (!isNonEmptyString(raw.id) || !isNonEmptyString(raw.ruleRef) || (raw.op !== "remove" && raw.op !== "revise")) {
    return null
  }
  return {
    id: raw.id,
    ruleRef: raw.ruleRef,
    op: raw.op,
    ...(typeof raw.claim === "string" ? { claim: raw.claim } : {}),
    ...(revise !== undefined ? { revise } : {}),
  }
}

/** 纯函数：解析 + 校验预注册文件形态。任何错误 ⇒ `prereg=null`。 */
export function parseRuleAblationPrereg(raw: unknown): { prereg: RuleAblationPrereg | null; errors: string[] } {
  const errors: string[] = []
  if (!isRecord(raw)) return { prereg: null, errors: ["预注册文件不是 JSON 对象"] }
  unknownKeysOf(raw, PREREG_KEYS, "prereg", errors)
  if (raw.schema !== RULE_ABLATION_PREREG_SCHEMA) {
    errors.push(`schema: 必须是 ${RULE_ABLATION_PREREG_SCHEMA}，得到 ${JSON.stringify(raw.schema)}`)
  }
  if (!isNonEmptyString(raw.experimentId)) errors.push("experimentId: 必须是非空字符串")
  const basePlan = parsePlanRef(raw.basePlan, "basePlan", errors)
  const opponent = parseOpponent(raw.opponent, errors)
  if (raw.side !== 0 && raw.side !== 1) errors.push(`side: 只接受 0|1，得到 ${JSON.stringify(raw.side)}`)
  if (!isNonEmptyString(raw.planDeckCode)) errors.push("planDeckCode: 必须是非空字符串")
  if (!isNonEmptyString(raw.opponentDeckCode)) errors.push("opponentDeckCode: 必须是非空字符串")
  if (!isNonEmptyString(raw.gameVersion)) errors.push("gameVersion: 必须是非空字符串")
  if (typeof raw.seedBase !== "number" || !Number.isInteger(raw.seedBase)) {
    errors.push(`seedBase: 必须是整数，得到 ${JSON.stringify(raw.seedBase)}`)
  }
  if (typeof raw.games !== "number" || !Number.isInteger(raw.games) || raw.games <= 0) {
    errors.push(`games: 必须是正整数，得到 ${JSON.stringify(raw.games)}`)
  }
  if (typeof raw.alternateFirstPlayer !== "boolean") errors.push("alternateFirstPlayer: 必须是布尔")
  if (raw.seatPairs !== undefined && typeof raw.seatPairs !== "boolean") errors.push("seatPairs: 给了就必须是布尔")
  const seatPairs = raw.seatPairs === true
  if (seatPairs && raw.alternateFirstPlayer === false) errors.push("seatPairs=true 需要 alternateFirstPlayer=true")
  if (seatPairs && typeof raw.games === "number" && Number.isInteger(raw.games) && raw.games % 2 !== 0) {
    errors.push("seatPairs=true 时 games 必须是偶数（每 seed 两局）")
  }
  const endpoint = parseEndpoint(raw.endpoint, errors)
  if (typeof raw.alpha !== "number" || !Number.isFinite(raw.alpha) || raw.alpha <= 0 || raw.alpha >= 1) {
    errors.push(`alpha: 必须在 (0,1)，得到 ${JSON.stringify(raw.alpha)}`)
  }
  const rules: RuleAblationPreregRule[] = []
  if (!Array.isArray(raw.rules) || raw.rules.length === 0) {
    errors.push("rules: 必须是非空数组（预注册的候选全集）")
  } else {
    raw.rules.forEach((entry, index) => {
      const parsed = parseRule(entry, index, errors)
      if (parsed !== null) rules.push(parsed)
    })
    const ids = new Set<string>()
    const refs = new Set<string>()
    for (const rule of rules) {
      if (ids.has(rule.id)) errors.push(`rules: id 重复：${rule.id}`)
      ids.add(rule.id)
      if (refs.has(rule.ruleRef)) errors.push(`rules: ruleRef 重复：${rule.ruleRef}（同一规则只能预注册一次）`)
      refs.add(rule.ruleRef)
    }
  }
  if (raw.stopRule !== undefined && !isNonEmptyString(raw.stopRule)) errors.push("stopRule: 给了就必须是非空字符串")
  if (errors.length > 0) return { prereg: null, errors }
  return {
    prereg: {
      schema: RULE_ABLATION_PREREG_SCHEMA,
      experimentId: raw.experimentId as string,
      basePlan: basePlan!,
      opponent: opponent!,
      side: raw.side as 0 | 1,
      planDeckCode: raw.planDeckCode as string,
      opponentDeckCode: raw.opponentDeckCode as string,
      gameVersion: raw.gameVersion as string,
      seedBase: raw.seedBase as number,
      games: raw.games as number,
      alternateFirstPlayer: raw.alternateFirstPlayer as boolean,
      ...(seatPairs ? { seatPairs: true } : {}),
      endpoint: endpoint!,
      alpha: raw.alpha as number,
      rules,
      ...(typeof raw.stopRule === "string" ? { stopRule: raw.stopRule } : {}),
    },
    errors,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 身份校验（跑任何一局之前）
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationIdentity {
  basePlanId: string
  baseFileSha256: string
  opponentKind: "plan" | "baseline" | "random"
  opponentPlanId: string | null
  opponentFileSha256: string | null
  side: 0 | 1
  planDeckCode: string
  opponentDeckCode: string
  gameVersion: string
  seedBase: number
  games: number
  alternateFirstPlayer: boolean
  seatPairs: boolean
}

/** 纯函数：预注册 × 实际装载身份 → 不匹配项（空数组 = 可以开跑）。 */
export function validateRuleAblationIdentity(
  prereg: RuleAblationPrereg,
  identity: RuleAblationIdentity,
): string[] {
  const errors: string[] = []
  if (identity.basePlanId !== prereg.basePlan.planId) {
    errors.push(`basePlan.planId=${identity.basePlanId} ≠ 预注册 ${prereg.basePlan.planId}（计划文件已变或声明过期）`)
  }
  if (identity.baseFileSha256 !== prereg.basePlan.sha256) {
    errors.push(`basePlan.sha256=${identity.baseFileSha256} ≠ 预注册 ${prereg.basePlan.sha256}（计划文件字节已变）`)
  }
  if (identity.opponentKind !== prereg.opponent.type) {
    errors.push(`opponent.type=${identity.opponentKind} ≠ 预注册 ${prereg.opponent.type}`)
  }
  if (prereg.opponent.type === "plan") {
    if (identity.opponentPlanId !== prereg.opponent.planId) {
      errors.push(`opponent.planId=${String(identity.opponentPlanId)} ≠ 预注册 ${prereg.opponent.planId}`)
    }
    if (identity.opponentFileSha256 !== prereg.opponent.sha256) {
      errors.push(`opponent.sha256=${String(identity.opponentFileSha256)} ≠ 预注册 ${prereg.opponent.sha256}`)
    }
  }
  if (identity.side !== prereg.side) errors.push(`side=${identity.side} ≠ 预注册 ${prereg.side}`)
  if (identity.planDeckCode !== prereg.planDeckCode) {
    errors.push(`planDeckCode=${identity.planDeckCode} ≠ 预注册 ${prereg.planDeckCode}`)
  }
  if (identity.opponentDeckCode !== prereg.opponentDeckCode) {
    errors.push(`opponentDeckCode=${identity.opponentDeckCode} ≠ 预注册 ${prereg.opponentDeckCode}`)
  }
  if (identity.gameVersion !== prereg.gameVersion) {
    errors.push(`gameVersion=${identity.gameVersion} ≠ 预注册 ${prereg.gameVersion}`)
  }
  if (identity.seedBase !== prereg.seedBase) errors.push(`seedBase=${identity.seedBase} ≠ 预注册 ${prereg.seedBase}`)
  if (identity.games !== prereg.games) errors.push(`games=${identity.games} ≠ 预注册 ${prereg.games}`)
  if (identity.alternateFirstPlayer !== prereg.alternateFirstPlayer) {
    errors.push(`alternateFirstPlayer=${identity.alternateFirstPlayer} ≠ 预注册 ${prereg.alternateFirstPlayer}`)
  }
  if (identity.seatPairs !== (prereg.seatPairs === true)) {
    errors.push(`seatPairs=${identity.seatPairs} ≠ 预注册 ${prereg.seatPairs === true}`)
  }
  return errors
}

/** 臂批跑的可得身份（用于核对 summary 与 config 没有错位） */
export interface RuleAblationArmIdentity {
  planId: string | null
  seatPairs: boolean
  opponentKind: "plan" | "baseline" | "random"
  opponentPlanId: string | null
}

/**
 * 纯函数：期望身份 × 实际批跑身份 → 不匹配项。用于 base/臂 summary 的机械核对：
 * `planId` 必须是该臂变体/基线的 planId；`seatPairs` 必须与预注册一致；对手身份必须
 * 可复现（plan 型核 planId，baseline/random 核类型）。任一不符 ⇒ 该批 run 不能当作
 * 同一配对阶梯，调用方置 not-run。
 */
export function ablationArmIdentityErrorsOf(
  expected: RuleAblationArmIdentity,
  actual: RuleAblationArmIdentity,
): string[] {
  const errors: string[] = []
  if (actual.planId !== expected.planId) {
    errors.push(`planId 期望=${String(expected.planId)} / 实际=${String(actual.planId)}`)
  }
  if (actual.seatPairs !== expected.seatPairs) {
    errors.push(`seatPairs 期望=${expected.seatPairs} / 实际=${actual.seatPairs}`)
  }
  if (actual.opponentKind !== expected.opponentKind) {
    errors.push(`opponent.kind 期望=${expected.opponentKind} / 实际=${actual.opponentKind}`)
  }
  if (expected.opponentKind === "plan" && actual.opponentPlanId !== expected.opponentPlanId) {
    errors.push(`opponent.planId 期望=${String(expected.opponentPlanId)} / 实际=${String(actual.opponentPlanId)}`)
  }
  return errors
}

// ─────────────────────────────────────────────────────────────────────────────
// ruleRef 解析（不存在 / 多义 / 不支持的形态都在跑前拒绝）
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationRuleLocation {
  scope: "global" | "phase" | "intent"
  priority: number
  phaseId?: string
  intentId?: string
}

export type RuleAblationResolveResult =
  | { ok: true; location: RuleAblationRuleLocation; rule: DecisionRuleV1; canonicalKey: string }
  | { ok: false; code: "unparseable" | "unsupported" | "missing" | "ambiguous"; message: string }

function intentRulesOf(plan: AnyGamePlanV1V2, intentId: string): DecisionRuleV1[] | null {
  const intents = (plan as unknown as { intents?: unknown }).intents
  if (!Array.isArray(intents)) return null
  const intent = intents.find((entry) => isRecord(entry) && entry.id === intentId)
  if (!isRecord(intent) || !Array.isArray(intent.rules)) return null
  return intent.rules as DecisionRuleV1[]
}

/**
 * 纯函数：把 ruleRef 解析到**恰好一条**规则。
 *
 * 只接受单树格式 `global:<p>` / `phase:<id>:<p>` / `intent:<id>:global:<p>`；
 * `add:` 前缀、opening/script 键、portfolio 层前缀一律报 `unsupported`（请改用
 * `plan:ablate` 的 portfolio 通道）。同一条链里 priority 重复 ⇒ `ambiguous`。
 */
export function resolveAblationRule(plan: AnyGamePlanV1V2, ruleRef: string): RuleAblationResolveResult {
  const parsed = parseRuleKey(ruleRef)
  if (!parsed) return { ok: false, code: "unparseable", message: `ruleRef 格式不可解析：${ruleRef}` }
  if (parsed.added === true) {
    return { ok: false, code: "unsupported", message: `add: 前缀的规则只存在于修订侧，不能作为 base 的消融候选：${ruleRef}` }
  }
  if (parsed.layer?.kind === "general" || parsed.layer?.kind === "single") {
    return { ok: false, code: "unsupported", message: `portfolio 层前缀键不在本设施范围（请用 plan:ablate 的 portfolio 模式）：${ruleRef}` }
  }
  if (parsed.scope === "opening" || parsed.scope === "script") {
    return { ok: false, code: "unsupported", message: `${parsed.scope} 键不是决策规则，不能作为 rule ablation 候选：${ruleRef}` }
  }
  if (parsed.layer?.kind === "intent") {
    if (parsed.scope !== "global") {
      return { ok: false, code: "unsupported", message: `intent 层只支持 global 局部规则：${ruleRef}` }
    }
    const rules = intentRulesOf(plan, parsed.layer.id)
    if (rules === null) return { ok: false, code: "missing", message: `意图不存在或没有 rules：${parsed.layer.id}` }
    const matches = rules.filter((rule) => rule.priority === parsed.priority)
    if (matches.length === 0) return { ok: false, code: "missing", message: `规则不存在：${ruleRef}` }
    if (matches.length > 1) {
      return { ok: false, code: "ambiguous", message: `规则不唯一（意图 ${parsed.layer.id} 内 priority=${parsed.priority} 有 ${matches.length} 条）：${ruleRef}` }
    }
    return {
      ok: true,
      location: { scope: "intent", priority: parsed.priority, intentId: parsed.layer.id },
      rule: matches[0]!,
      canonicalKey: formatRuleKey({ scope: "global", priority: parsed.priority, layer: "intent", intentId: parsed.layer.id }),
    }
  }
  if (parsed.scope === "global") {
    const matches = (plan.rules ?? []).filter((rule) => rule.priority === parsed.priority)
    if (matches.length === 0) return { ok: false, code: "missing", message: `规则不存在：${ruleRef}` }
    if (matches.length > 1) {
      return { ok: false, code: "ambiguous", message: `规则不唯一（global priority=${parsed.priority} 有 ${matches.length} 条）：${ruleRef}` }
    }
    return {
      ok: true,
      location: { scope: "global", priority: parsed.priority },
      rule: matches[0]!,
      canonicalKey: formatRuleKey({ scope: "global", priority: parsed.priority }),
    }
  }
  const phaseId = parsed.phaseId!
  const phase = (plan.phases ?? []).find((entry) => entry.phaseId === phaseId)
  if (!phase) return { ok: false, code: "missing", message: `phase 不存在：${phaseId}` }
  const matches = (phase.rules ?? []).filter((rule) => rule.priority === parsed.priority)
  if (matches.length === 0) return { ok: false, code: "missing", message: `规则不存在：${ruleRef}` }
  if (matches.length > 1) {
    return { ok: false, code: "ambiguous", message: `规则不唯一（phase ${phaseId} 内 priority=${parsed.priority} 有 ${matches.length} 条）：${ruleRef}` }
  }
  return {
    ok: true,
    location: { scope: "phase", phaseId, priority: parsed.priority },
    rule: matches[0]!,
    canonicalKey: formatRuleKey({ scope: "phase", phaseId, priority: parsed.priority }),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 消融计划构造（复用 plan-patch remove/revise + plan-lineage）
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationBuildContext {
  planDeckCode: string
  opponentDeckCode: string
  data?: GameData
}

export interface RuleAblationVariant {
  candidate: RuleAblationPreregRule
  plan: AnyGamePlanV1V2
  planId: string
  parentPlanId: string
  /** 直接沿用 plan-lineage 口径：直接子代没有中间工作树 ⇒ 省略 */
  derivedFromPlanId: string | null
  resolved: RuleAblationRuleLocation
  canonicalKey: string
  contentDiff: PlanDiffEntry[]
  diffSummary: Record<string, number>
  /**
   * **旧口径**：按下标递归的实质叶条数。
   * @deprecated 单点增删（尤其 remove 一条规则）会因下标位移把它放大成几十上百条，
   * 不可当"改了多少条语义规则"读。读侧请用 `diffBreakdown`；本字段仅为历史可比保留。
   */
  substantiveDiff: number
  /** 位移对齐后的差异分解（B10）：实质叶 / 位移伪差 / 规则增删分开记 */
  diffBreakdown: RuleAblationDiffBreakdown
}

/**
 * 一次消融的差异分解（B10 口径）。
 *
 * 背景：`planContentDiffOf` 对数组按下标递归，删掉 `rules[9]` 会让其后每条规则都与错位邻居
 * 比一次，产生大量"叶差异"。那些叶不是语义改动，而是**下标位移伪差**。消融报告必须把
 * 三者分开：干预本身（1 条规则的增删/改写）、位移伪差、窗口外的真实质叶。
 */
export interface RuleAblationDiffBreakdown {
  /** 旧口径：按下标递归的实质叶条数（含位移伪差；`substantiveDiff` 同值） */
  rawSubstantiveLeaves: number
  /** 因顶层数组单点 insert/delete 造成的下标位移伪差条数 */
  shiftArtifacts: number
  /** 位移对齐后的实质叶条数（窗口外的真叶级语义改动） */
  alignedSubstantiveLeaves: number
  /** 干预是否增删了规则/时序（`remove` 恒为 true） */
  ruleAddedOrRemoved: boolean
  /** 出现多处改动/重排的顶层数组（`complex`：无单一位移解释，叶数全部留在 aligned） */
  complexArrays: string[]
  /** 干预的最小描述（如 `remove global:9`），供报告直读而不必读叶数 */
  intervention: string
}

export type RuleAblationBuildResult = { ok: true; variant: RuleAblationVariant } | { ok: false; errors: string[] }

function patchOpOf(candidate: RuleAblationPreregRule): unknown {
  const reason = candidate.claim ?? `rule-ablation ${candidate.id}: ${candidate.op}`
  if (candidate.op === "remove") {
    return { op: "remove", ruleRef: candidate.ruleRef, reason }
  }
  const revise = candidate.revise ?? {}
  return {
    op: "revise",
    ruleRef: candidate.ruleRef,
    reason: revise.reason ?? reason,
    ...(revise.when !== undefined ? { when: revise.when } : {}),
    ...(revise.then !== undefined ? { then: revise.then } : {}),
  }
}

/**
 * 纯函数：构造一条消融计划。失败条件（全部在跑第一局之前拒绝）：
 * - ruleRef 不存在 / 不唯一 / 形态不支持；
 * - plan-patch 合并失败；
 * - 合并后的树与 base **没有实质内容差异**（只改 reason/谱系/元数据不算）；
 * - 合并结果校验失败；
 * - 谱系或内容寻址不自洽。
 *
 * 谱系口径 = `applyReflectLineage`：`parentPlanId = base.planId`；直接子代没有中间
 * 工作树，因此 `derivedFromPlanId` 被删除（不是写成 base/自己）。`planId` 由内容重算，
 * 谱系字段不进内容寻址。
 */
export function buildAblationVariant(
  base: AnyGamePlanV1V2,
  candidate: RuleAblationPreregRule,
  ctx: RuleAblationBuildContext,
): RuleAblationBuildResult {
  const resolved = resolveAblationRule(base, candidate.ruleRef)
  if (!resolved.ok) return { ok: false, errors: [resolved.message] }

  const parsed = parsePlanPatchCommand({ ops: [patchOpOf(candidate)] })
  if (!parsed.ok) return { ok: false, errors: parsed.errors.map((e) => `plan-patch: ${e}`) }
  const applied = applyPlanPatch(base as unknown as GamePlanV1, parsed.cmd)
  if (!applied.ok) return { ok: false, errors: applied.errors.map((e) => `plan-patch: ${e}`) }

  const contentDiff = planContentDiffOf(base, applied.plan)
  const classification = classifyPlanDiff(contentDiff)
  // B10：把"按下标递归的叶差"与"下标位移伪差"分开。删/插一条规则时，其后每条规则都会与
  // 错位邻居比一次——那些叶没有语义含义，不能计入"内容差异"。
  const shiftBreakdown = planDiffShiftBreakdownOf(base, applied.plan)
  const intervention = `${candidate.op} ${candidate.ruleRef}`
  const diffBreakdown: RuleAblationDiffBreakdown = {
    rawSubstantiveLeaves: classification.substantive.length,
    shiftArtifacts: shiftBreakdown.shiftArtifacts.length,
    alignedSubstantiveLeaves: shiftBreakdown.substantive.length,
    ruleAddedOrRemoved: shiftBreakdown.ruleAddedOrRemoved,
    complexArrays: shiftBreakdown.complexArrays,
    intervention,
  }
  if (classification.substantive.length === 0) {
    const ignored = classification.ignored.map((entry) => entry.path).slice(0, 5).join(", ")
    return {
      ok: false,
      errors: [
        `消融计划与 base 没有实质内容差异（只改了非实质叶：${ignored || "无差异"}）；`
        + "只改 reason/谱系/元数据不构成可估计的干预，拒绝开跑",
      ],
    }
  }
  // B10 闸：差异必须能被"干预"解释——要么真的增删了规则/时序，要么有窗口外的叶级改动，
  // 要么顶层数组被多处改动（complex）。只剩位移伪差的情况不构成可估计的干预。
  if (!diffBreakdown.ruleAddedOrRemoved
    && diffBreakdown.complexArrays.length === 0
    && diffBreakdown.alignedSubstantiveLeaves === 0) {
    return {
      ok: false,
      errors: [
        `消融计划与 base 的差异全部是下标位移伪差（${diffBreakdown.shiftArtifacts} 条），`
        + `既没有规则/时序增删、也没有窗口外实质叶（${intervention}）；不构成可估计的干预，拒绝开跑`,
      ],
    }
  }
  const beforeLineage = computePlanId(applied.plan)
  if (beforeLineage === base.planId) {
    return { ok: false, errors: [`消融计划内容寻址 planId=${beforeLineage} 与 base 相同，拒绝开跑`] }
  }

  const variant = applyReflectLineage(
    applied.plan as unknown as AnyGamePlanV1V2,
    { publishedPlan: base, workingTreePlanId: base.planId },
  )
  const recomputed = computePlanId(variant)
  if (variant.planId !== recomputed) {
    return { ok: false, errors: [`消融计划 planId=${variant.planId} 与内容寻址重算 ${recomputed} 不一致`] }
  }
  if (variant.parentPlanId !== base.planId) {
    return { ok: false, errors: [`消融计划 parentPlanId=${String(variant.parentPlanId)} ≠ base planId=${base.planId}`] }
  }
  if (variant.derivedFromPlanId !== undefined) {
    return { ok: false, errors: [`直接子代不应带 derivedFromPlanId（得到 ${String(variant.derivedFromPlanId)}）`] }
  }

  let deck: DeckConfig
  let opponentDeck: DeckConfig
  try {
    deck = DEFAULT_ASSETS_MANAGER.decode(ctx.planDeckCode) as DeckConfig
    opponentDeck = DEFAULT_ASSETS_MANAGER.decode(ctx.opponentDeckCode) as DeckConfig
  } catch (e) {
    return { ok: false, errors: [`牌表分享码不可解码：${e instanceof Error ? e.message : String(e)}`] }
  }
  const validation = validateGamePlan(variant as unknown as GamePlanV1, {
    deck,
    opponentDeck,
    ...(ctx.data !== undefined ? { data: ctx.data } : {}),
  })
  if (!validation.ok) {
    return { ok: false, errors: validation.issues.map((issue) => `合并后校验失败 ${issue.path}: ${issue.message}`) }
  }

  return {
    ok: true,
    variant: {
      candidate,
      plan: variant,
      planId: variant.planId,
      parentPlanId: base.planId,
      derivedFromPlanId: null,
      resolved: resolved.location,
      canonicalKey: resolved.canonicalKey,
      contentDiff,
      diffSummary: planDiffSummaryOf(contentDiff),
      substantiveDiff: classification.substantive.length,
      diffBreakdown,
    },
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 同种子/座次配对与端点统计
// ─────────────────────────────────────────────────────────────────────────────

export interface AblationPairedGame {
  /** `${seed}:${planSide}` */
  key: string
  seed: number
  planSide: 0 | 1
  base: PlanBatchGameRow
  arm: PlanBatchGameRow
}

export interface AblationPairing {
  pairs: AblationPairedGame[]
  skipped: number
  /** 任一侧出现重复 (seed, planSide) ⇒ 非空；调用方按 insufficient 处理 */
  duplicateKeys: string[]
}

/**
 * 纯函数：按 `(seed, planSide)` 配对 base/arm 的逐局行。座次是**实际执舵侧**
 * （perGame.planSide），因此 `alternateFirstPlayer` / `seatPairs` 下仍然同座对齐。
 * 单侧缺失的局跳过并计数；重复键不静默取一条，整组返回 duplicateKeys。
 */
export function pairAblationGames(
  baseRows: readonly PlanBatchGameRow[],
  armRows: readonly PlanBatchGameRow[],
): AblationPairing {
  const index = (rows: readonly PlanBatchGameRow[]): { map: Map<string, PlanBatchGameRow>; duplicates: string[] } => {
    const map = new Map<string, PlanBatchGameRow>()
    const duplicates: string[] = []
    for (const row of rows) {
      const key = `${row.seed}:${row.planSide}`
      if (map.has(key)) duplicates.push(key)
      else map.set(key, row)
    }
    return { map, duplicates }
  }
  const baseIndex = index(baseRows)
  const armIndex = index(armRows)
  const duplicateKeys = [...new Set([...baseIndex.duplicates, ...armIndex.duplicates])].sort()
  if (duplicateKeys.length > 0) {
    return { pairs: [], skipped: baseRows.length + armRows.length, duplicateKeys }
  }
  const pairs: AblationPairedGame[] = []
  for (const [key, base] of [...baseIndex.map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const arm = armIndex.map.get(key)
    if (!arm) continue
    pairs.push({ key, seed: base.seed, planSide: base.planSide, base, arm })
  }
  return {
    pairs,
    skipped: baseRows.length + armRows.length - pairs.length * 2,
    duplicateKeys: [],
  }
}

export type RuleAblationMetric = "winRate" | RuleAblationMechanismMetric
export type RuleAblationUnit = "probability" | "rounds" | "hits"

export interface RuleAblationEndpointReading {
  metric: RuleAblationMetric
  unit: RuleAblationUnit
  /** 只有 metric=ruleHits 有值 */
  ruleRef?: string
}

/**
 * 纯函数：预注册端点 × 本臂候选 → 实际取数。`ruleHits` 未显式给 ruleRef 时取
 * **本臂被消融的规则**（机械派生，不看结果）。
 */
export function endpointReadingOf(
  endpoint: RuleAblationEndpoint,
  candidateRuleRef: string,
): RuleAblationEndpointReading {
  if (endpoint.kind === "winRate") return { metric: "winRate", unit: "probability" }
  if (endpoint.metric === "ruleHits") {
    return { metric: "ruleHits", unit: "hits", ruleRef: endpoint.ruleRef ?? candidateRuleRef }
  }
  if (endpoint.metric === "rounds") return { metric: "rounds", unit: "rounds" }
  return { metric: endpoint.metric, unit: "probability" }
}

/** 纯函数：单局端点值（ruleHits 需要读 trace，见 CLI 的同名包装）。缺字段 ⇒ null。 */
export function metricValueOf(row: PlanBatchGameRow, metric: Exclude<RuleAblationMetric, "ruleHits">): number | null {
  if (metric === "winRate") {
    if (row.winner === null) return 0.5
    return row.winner === row.planSide ? 1 : 0
  }
  if (metric === "coverage") {
    return typeof row.coverage === "number" && Number.isFinite(row.coverage) ? row.coverage : null
  }
  if (metric === "fallbackRate") {
    return typeof row.total === "number" && row.total > 0 && typeof row.fallback === "number"
      ? row.fallback / row.total
      : null
  }
  return typeof row.rounds === "number" && Number.isFinite(row.rounds) ? row.rounds : null
}

export type RuleAblationDirection = "arm-higher" | "arm-lower" | "not-distinguishable" | "not-run"

/**
 * 重采样单位：
 * - `seed-seat-pair`：普通 `alternateFirstPlayer`（每 seed 一局）或显式非成对设计，
 *   逐 `(seed, planSide)` 配对互相独立；
 * - `seed-cluster`：`seatPairs=true` 时同 seed 的两侧不是独立样本，必须按 **seed 簇**
 *   重采样，符号检验也按 seed 聚合成簇。
 */
export type RuleAblationResamplingUnit = "seed-seat-pair" | "seed-cluster"
export type RuleAblationSignUnit = "seed-seat-pair" | "seed"

export interface RuleAblationEffectOptions {
  /** seatPairs 时按 seed 聚簇；每簇 = 同一 seed 下的配对差（通常两侧各一条） */
  clusters?: readonly (readonly number[])[]
  /** bootstrap 重抽样次数（缺省 10000；测试可调小） */
  replicates?: number
  /** bootstrap RNG 种子（确定性，缺省 20260918） */
  seed?: number
}

export interface RuleAblationEffect {
  /** 有效配对数（seatPairs 时 = 两侧条数之和） */
  n: number
  /** 参与统计的簇数（普通设计 = n；seatPairs = seed 数） */
  clusters: number
  resamplingUnit: RuleAblationResamplingUnit
  signUnit: RuleAblationSignUnit
  /** true = deriveVersion 不可比，只作描述，不得读成显著性 */
  descriptive?: boolean
  decisive: number
  ties: number
  armBetter: number
  baseBetter: number
  meanDiff: number
  sd: number | null
  ci: GateCi | null
  sign: GateSignTest
  significant: boolean
  direction: RuleAblationDirection
}

/**
 * 确定性 PRNG（mulberry32）：与 plan-gate 的 bootstrap 同族但本地实现，
 * 保证 seatPairs 的 seed-cluster bootstrap 可复跑且不依赖 plan-gate 的私有函数。
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DEFAULT_ABLATION_BOOTSTRAP_REPLICATES = 10000
const DEFAULT_ABLATION_BOOTSTRAP_SEED = 20260918

/**
 * 纯函数：**按 seed 簇**重采样的百分位 bootstrap CI（seatPairs 专用）。
 *
 * 同 seed 的两侧共享同一局种子派生（骰流/牌序），不是两个独立样本；逐配对重采样会把
 * 区间算窄。这里每次有放回抽 **簇**（seed），把簇内全部配对差一起带入统计量（均值），
 * 因此有效样本量是 seed 数而不是配对数。
 */
export function bootstrapClusterPercentileCiOf(
  clusters: readonly (readonly number[])[],
  alpha: number,
  options: { replicates?: number; seed?: number } = {},
): GateCi | null {
  const nonEmpty = clusters.filter((cluster) => cluster.length > 0)
  const total = nonEmpty.reduce((sum, cluster) => sum + cluster.length, 0)
  if (total === 0) return null
  const replicates = Math.max(1, Math.floor(options.replicates ?? DEFAULT_ABLATION_BOOTSTRAP_REPLICATES))
  const rngSeed = options.seed ?? DEFAULT_ABLATION_BOOTSTRAP_SEED
  const rand = mulberry32(rngSeed)
  const means = new Float64Array(replicates)
  for (let r = 0; r < replicates; r++) {
    let sum = 0
    let count = 0
    for (let draw = 0; draw < nonEmpty.length; draw++) {
      const cluster = nonEmpty[Math.floor(rand() * nonEmpty.length) % nonEmpty.length]!
      for (const value of cluster) {
        sum += value
        count++
      }
    }
    means[r] = count === 0 ? 0 : sum / count
  }
  means.sort()
  const quantile = (p: number): number => {
    if (replicates === 1) return means[0] as number
    const idx = p * (replicates - 1)
    const lo = Math.floor(idx)
    const hi = Math.min(replicates - 1, Math.ceil(idx))
    const w = idx - lo
    return (means[lo] as number) * (1 - w) + (means[hi] as number) * w
  }
  const lower = quantile(alpha / 2)
  const upper = quantile(1 - alpha / 2)
  return {
    lower,
    upper,
    halfWidth: (upper - lower) / 2,
    level: 1 - alpha,
    method: "percentile-bootstrap",
    replicates,
    rngSeed,
  }
}

function meanOf(xs: readonly number[]): number {
  if (xs.length === 0) return 0
  let sum = 0
  for (const x of xs) sum += x
  return sum / xs.length
}

function sdOf(xs: readonly number[]): number | null {
  if (xs.length < 2) return null
  const mean = meanOf(xs)
  let acc = 0
  for (const x of xs) acc += (x - mean) * (x - mean)
  return Math.sqrt(acc / (xs.length - 1))
}

/**
 * 纯函数：逐配对差 `arm − base` → 均值、百分位 bootstrap CI（按校正后的 alpha）
 * 与精确符号检验（双侧）。判定 = **CI 排除 0 且符号检验 p < 校正 alpha** 才给方向；
 * 否则 `not-distinguishable`。注意力：这不是"规则普遍有效"的证明。
 *
 * `options.clusters` 非空 ⇒ `seatPairs` 口径：bootstrap 按 seed 簇重采样，符号检验
 * 先把同 seed 的配对差聚成簇均值再检验；否则按 `(seed, planSide)` 独立对处理。
 */
export function summarizeAblationEffect(
  diffs: readonly number[],
  alphaAdjusted: number,
  options: RuleAblationEffectOptions = {},
): RuleAblationEffect {
  const clusters = options.clusters?.filter((cluster) => cluster.length > 0)
  const usesClusters = clusters !== undefined && clusters.length > 0
  const flatDiffs = usesClusters ? clusters!.flat() : diffs
  const n = flatDiffs.length
  const clusterCount = usesClusters ? clusters!.length : n
  const meanDiff = meanOf(flatDiffs)
  const sd = sdOf(flatDiffs)
  const ci = n === 0
    ? null
    : usesClusters
      ? bootstrapClusterPercentileCiOf(clusters!, alphaAdjusted, { replicates: options.replicates, seed: options.seed })
      : bootstrapPercentileCiOf(diffs, alphaAdjusted, { replicates: options.replicates, seed: options.seed })
  const signDiffs = usesClusters ? clusters!.map((cluster) => meanOf(cluster)) : diffs
  const sign = signTestOf(signDiffs)
  const decisive = sign.revisedBetter + sign.baseBetter
  const significant = ci !== null
    && sign.pValueTwoSided < alphaAdjusted
    && (ci.lower > 0 || ci.upper < 0)
  const direction: RuleAblationDirection = !significant
    ? "not-distinguishable"
    : meanDiff > 0 ? "arm-higher" : "arm-lower"
  return {
    n,
    clusters: clusterCount,
    resamplingUnit: usesClusters ? "seed-cluster" : "seed-seat-pair",
    signUnit: usesClusters ? "seed" : "seed-seat-pair",
    decisive,
    ties: sign.ties,
    armBetter: sign.revisedBetter,
    baseBetter: sign.baseBetter,
    meanDiff,
    sd,
    ci,
    sign,
    significant,
    direction,
  }
}

/** 纯函数：Bonferroni 分母 = 预注册规则数（不因 not-run/结果缩小）。 */
export function correctedAlphaOf(alpha: number, preRegisteredRuleCount: number): number {
  return alpha / Math.max(1, preRegisteredRuleCount)
}

// ─────────────────────────────────────────────────────────────────────────────
// 报告类型与渲染
// ─────────────────────────────────────────────────────────────────────────────

export interface RuleAblationReportArm {
  id: string
  ruleRef: string
  op: "remove" | "revise"
  claim: string | null
  status: "estimated" | "insufficient" | "not-run"
  reason: string
  variant: {
    planId: string
    parentPlanId: string
    derivedFromPlanId: string | null
    diffSummary: Record<string, number>
    /** @deprecated 旧口径（含位移伪差）；读 `diffBreakdown` */
    substantiveDiff: number
    /** B10：实质叶 / 位移伪差 / 规则增删分开记 */
    diffBreakdown: RuleAblationDiffBreakdown
  }
  endpoint: {
    kind: "winRate" | "mechanism"
    metric: RuleAblationMetric
    unit: RuleAblationUnit
    ruleRef: string | null
  }
  games: {
    base: number
    arm: number
    paired: number
    skipped: number
    duplicates: number
  }
  /** 本臂自己的 deriveVersion 可比性（与报告顶层 integrity 同源） */
  integrity: {
    deriveVersion: number | null
    comparable: boolean
  }
  effect: RuleAblationEffect | null
  decision: {
    alpha: number
    adjustedAlpha: number
    ciLevel: number | null
    significant: boolean
    direction: RuleAblationDirection
  }
  error?: string
}

export interface RuleAblationReport {
  schema: typeof RULE_ABLATION_REPORT_SCHEMA
  generatedAt: string
  dryRun: boolean
  prereg: {
    file: string
    sha256: string
    experimentId: string
    endpoint: RuleAblationEndpoint
    alpha: number
    rulesCount: number
    side: 0 | 1
    seedBase: number
    games: number
    alternateFirstPlayer: boolean
    seatPairs: boolean
    stopRule: string | null
  }
  identity: {
    basePlanId: string
    baseFileSha256: string
    opponentKind: "plan" | "baseline" | "random"
    opponentPlanId: string | null
    opponentFileSha256: string | null
    planDeckCode: string
    opponentDeckCode: string
    gameVersion: string
  }
  correction: {
    method: "bonferroni"
    denominator: number
    alpha: number
    adjustedAlpha: number
    ciLevel: number
  }
  integrity: {
    deriveVersion: number | null
    baseDeriveVersion: number | null
    armDeriveVersions: Array<number | null>
    /** base 与全部臂都记录了 deriveVersion */
    allPresent: boolean
    /** allPresent 且全部等于 base；false ⇒ 只作描述，不得给 estimated/significant */
    consistent: boolean
  }
  caveats: string[]
  arms: RuleAblationReportArm[]
  warnings: string[]
}

export const RULE_ABLATION_CAVEATS: readonly string[] = [
  "这是**该干预下**的效果估计：在冻结的种子/座次/对手/数据版本上，把指定规则拿掉或换成预注册修订形态后主端点如何变化；不是规则普遍因果有效的证明，也不授予“这棵树更强”的结论。",
  "perRuleHits / perRuleThenMiss 是决策点计数，不是整局二元处理标签；本设施不做“命中局 vs 未命中局”的对比，也不把 constraint-miss 归零单独当作因果证明。",
  "同种子配对只保证开局段与座次表对齐；两侧决策一旦分叉，骰流消费次数不同，整局事件不会逐点对齐。",
  "seatPairs=true 时同 seed 的两侧共享同一局种子派生，不是独立样本：bootstrap 按 **seed 簇** 重采样，符号检验按 seed 聚合；普通 alternateFirstPlayer 才按 (seed, planSide) 独立对处理。报告逐臂记录 resamplingUnit / signUnit / clusters。",
  "胜率、coverage、fallback 率、回合数与规则命中数是不同读数；任何单独一个都不能解释“为什么”或推出普遍强度。ruleHits 端点尤其只是机制/操作检查：删除规则后命中归零或下降是构造性结果，不是强度。",
  "多重比较按**预注册规则数**做 Bonferroni 校正；候选集在跑第一局之前冻结，不能看结果删规则、换端点或缩小分母。",
  "not-run / insufficient 是真实状态：没有对局或没有可配对读数时不给点估计；零信息/低 n 的均值不作为方向结论，也不把缺失补 0。",
]

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(2)}pp`
}

function fmtValue(value: number, unit: RuleAblationUnit): string {
  if (unit === "probability") return fmtPct(value)
  return value.toFixed(2)
}

function fmtCi(ci: GateCi | null, unit: RuleAblationUnit): string {
  if (ci === null) return "n/a"
  return `[${fmtValue(ci.lower, unit)}, ${fmtValue(ci.upper, unit)}]`
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, "\\|")
}

/** 纯函数：报告 Markdown（与 JSON 同源；头部先写“估计不是证明”的边界）。 */
export function renderRuleAblationMarkdown(report: RuleAblationReport): string {
  const lines: string[] = []
  lines.push("# 预注册规则消融报告", "")
  lines.push(`- 实验：\`${report.prereg.experimentId}\``)
  lines.push(`- 状态：${report.dryRun ? "**dry-run（未跑任何对局）**" : "已运行"}`)
  lines.push(`- 预注册：\`${report.prereg.file}\`（sha256 \`${report.prereg.sha256}\`）`)
  lines.push(`- base planId：\`${report.identity.basePlanId}\`（文件 sha256 \`${report.identity.baseFileSha256}\`）`)
  lines.push(`- 对手：${report.identity.opponentKind}${report.identity.opponentPlanId === null ? "" : ` · planId \`${report.identity.opponentPlanId}\``}`)
  lines.push(`- 数据版本：\`${report.identity.gameVersion}\`；side=${report.prereg.side}；seedBase=${report.prereg.seedBase}；games/臂=${report.prereg.games}；alternateFirstPlayer=${report.prereg.alternateFirstPlayer}；seatPairs=${report.prereg.seatPairs}`)
  lines.push(`- deriveVersion：base=${report.integrity.baseDeriveVersion ?? "n/a"}；arms=${JSON.stringify(report.integrity.armDeriveVersions)}；allPresent=${report.integrity.allPresent}；consistent=${report.integrity.consistent}`)
  lines.push(`- 主端点：${report.prereg.endpoint.kind === "winRate" ? "winRate（0/0.5/1 配对记分）" : `mechanism:${report.prereg.endpoint.metric}${report.prereg.endpoint.ruleRef === undefined ? "" : ` (${report.prereg.endpoint.ruleRef})`}`}`)
  lines.push(`- 多重比较：Bonferroni，分母 = 预注册规则数 ${report.correction.denominator}；alpha=${report.correction.alpha} → adjusted=${report.correction.adjustedAlpha}；CI 水平=${(report.correction.ciLevel * 100).toFixed(2)}%`)
  if (report.prereg.stopRule !== null) lines.push(`- 预注册停止规则：${report.prereg.stopRule}`)
  lines.push("")
  lines.push("## 逐规则读数", "")
  lines.push("| 规则 | op | 变体 planId | 配对 n / 簇 | 均值 Δ（arm−base） | 校正 CI | 符号 p | 方向 | 状态 |")
  lines.push("|---|---|---|---:|---:|---|---:|---|---|")
  for (const arm of report.arms) {
    const effect = arm.effect
    const mean = effect === null ? "n/a" : fmtValue(effect.meanDiff, arm.endpoint.unit)
    const ci = effect === null ? "n/a" : fmtCi(effect.ci, arm.endpoint.unit)
    const p = effect === null ? "n/a" : effect.sign.pValueTwoSided.toFixed(4)
    lines.push(
      `| \`${escapeCell(arm.ruleRef)}\` | ${arm.op} | \`${arm.variant.planId}\` | ${arm.games.paired} / ${effect?.clusters ?? "n/a"} | ${mean} | ${ci} | ${p} | ${effect?.direction ?? arm.decision.direction} | ${arm.status} |`,
    )
  }
  lines.push("")
  lines.push("## 边界（必须先读）", "")
  for (const caveat of report.caveats) lines.push(`- ${caveat}`)
  if (report.warnings.length > 0) {
    lines.push("")
    lines.push("## 警告", "")
    for (const warning of report.warnings) lines.push(`- ${warning}`)
  }
  lines.push("")
  lines.push("## 逐臂细节", "")
  for (const arm of report.arms) {
    lines.push(`### \`${arm.ruleRef}\`（${arm.op}）`, "")
    lines.push(`- 状态：**${arm.status}** — ${arm.reason}`)
    lines.push(`- 变体：planId \`${arm.variant.planId}\`；parentPlanId \`${arm.variant.parentPlanId}\`；derivedFromPlanId ${arm.variant.derivedFromPlanId === null ? "（省略：直接子代）" : `\`${arm.variant.derivedFromPlanId}\``}`)
    const breakdown = arm.variant.diffBreakdown
    lines.push(
      `- 干预：${breakdown.intervention}（1 条规则；增删规则/时序=${breakdown.ruleAddedOrRemoved}）`,
    )
    lines.push(
      `- 内容差异（位移对齐后）：窗口外实质叶 ${breakdown.alignedSubstantiveLeaves} 条；`
      + `位移伪差 ${breakdown.shiftArtifacts} 条；`
      + `顶层数组多处改动 ${breakdown.complexArrays.length === 0 ? "无" : breakdown.complexArrays.join(", ")}。`
      + `旧口径（按下标递归，含伪差）${breakdown.rawSubstantiveLeaves} 条实质叶`
      + `（${Object.entries(arm.variant.diffSummary).map(([key, value]) => `${key}:${value}`).join(", ") || "无"}）`,
    )
    lines.push(`- 局数：base=${arm.games.base} / arm=${arm.games.arm} / paired=${arm.games.paired} / skipped=${arm.games.skipped} / duplicates=${arm.games.duplicates}`)
    lines.push(`- deriveVersion：${arm.integrity.deriveVersion === null ? "n/a（旧产物）" : arm.integrity.deriveVersion}；可比=${arm.integrity.comparable}`)
    if (arm.effect !== null) {
      const e = arm.effect
      const descriptive = e.descriptive === true ? "；描述性（deriveVersion 不可比，不读显著性）" : ""
      lines.push(`- 配对：n=${e.n}，seed 簇=${e.clusters}，decisive=${e.decisive}（arm 更好 ${e.armBetter} / base 更好 ${e.baseBetter}），ties=${e.ties}；重采样=${e.resamplingUnit}；符号单位=${e.signUnit}${descriptive}`)
      lines.push(`- 估计：均值 Δ=${fmtValue(e.meanDiff, arm.endpoint.unit)}；sd=${e.sd === null ? "n/a" : (arm.endpoint.unit === "probability" ? fmtPct(e.sd) : e.sd.toFixed(2))}；CI=${fmtCi(e.ci, arm.endpoint.unit)}；符号检验双侧 p=${e.sign.pValueTwoSided.toFixed(4)}`)
    }
    lines.push("")
  }
  return `${lines.join("\n")}\n`
}
