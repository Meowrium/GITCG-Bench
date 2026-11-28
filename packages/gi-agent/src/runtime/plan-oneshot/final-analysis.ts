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
 * final-analysis —— **封存池 H 的一次性预注册最终分析记录**（schema `final-analysis/1`）。
 *
 * H 不是秘密：池成员、派生算法、区间方法与报告口径都公开，任何人都能复算。H 的隔离是
 * **访问协议**——它只用于一次预注册的最终分析；一旦看过 H 的结果并据此改计划、选模型、
 * 调参或决定继续实验，这条记录就 `consumed`，同一 H 不能再承担第二次最终分析，必须换新 H。
 *
 * 记录只追加，不覆盖：
 * - `accesses` 逐条记录实际读了哪些 H 产物、什么时点；
 * - 基于 H 的决定写一条 `kind=consumption` 事件，置 `consumed=true` 与
 *   `requiredNewHeldout=true`；
 * - 消费之后再访问 H 直接报错（一次性），代码路径与报告都不得继续把它当 heldout 使用。
 *
 * 本模块还提供 registry 级校验：同一个 `heldoutPoolId` 最多一条记录；已消费的 H 不能
 * 被新记录复用（错误文案直接指向“需要新 H”）。
 */

import { RANDOM_SEED_DERIVE_VERSION } from "@gi-tcg/core"
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { SeedPoolsV1 } from "./seed-pools.js"

/** 记录 schema（改动即口径断点） */
export const FINAL_ANALYSIS_SCHEMA = "final-analysis/1" as const

/** 允许的“基于 H 的改动”类别：改计划 / 选模型 / 调参 / 决定继续实验 */
export const FINAL_ANALYSIS_CHANGE_KINDS = ["plan", "model", "params", "decision-to-continue"] as const
export type FinalAnalysisChangeKind = (typeof FINAL_ANALYSIS_CHANGE_KINDS)[number]

/**
 * 公开性声明（写进每条记录并参与校验）。
 *
 * H 的“谁也看不见”只是访问约定，不是不可计算的秘密：算法与池成员公开，记录里不得把
 * 公开算法写成秘密材料。
 */
export const FINAL_ANALYSIS_DISCLOSURE = {
  poolMembershipPublic: true,
  algorithmPublic: true,
  intervalMethodPublic: true,
  secrecy: "access-control-only",
  note:
    "H 的隔离是预注册 + 一次性的访问协议，不是密码学秘密；池成员、派生算法、区间方法公开，"
    + "任何读者都能复算同一算法。禁止把公开算法写成秘密材料。",
} as const

/** 记录使用口径（报告与错误文案共用） */
export const FINAL_ANALYSIS_NOTE = {
  preregistered:
    "H 只用于预注册最终分析：分析对象、判据与可见产物必须在看结果前写进记录。",
  consumed:
    "任何根据 H 结果改计划 / 选模型 / 调参 / 决定继续实验都记一条 consumption；此后同一 H 不得再用于最终分析，必须换新 H。",
  appendOnly: "accesses 只追加不覆盖；消费后不得再追加访问。",
  notSecret: "公开算法与池成员不当秘密；记录里只声明访问约定。",
} as const

/** 一次访问/消费事件（只追加） */
export interface FinalAnalysisEvent {
  kind: "access" | "consumption"
  /** ISO 8601 时点 */
  at: string
  /** 本次实际读取的 H 产物（必须是预注册 visibleArtifacts 的子集） */
  artifacts: readonly string[]
  /** consumption：基于 H 做出的改动类别（至少一项） */
  changes?: readonly FinalAnalysisChangeKind[]
  /** consumption：改动理由（一句话可核对） */
  reason?: string
}

/** 预注册的最终分析计划（看结果前冻结） */
export interface FinalAnalysisPreregistration {
  question: string
  /** 参与最终分析的 plan id（冻结身份；可为空仅当 models 非空） */
  planIds: readonly string[]
  /** 参与最终分析的模型（可为空仅当 planIds 非空） */
  models: readonly string[]
  /** 分析方法（如 frozen-plan-rerun / 区间口径） */
  analysis: string
  /** 预注册判据（读到什么算什么，不事后改） */
  decisionRule: string
}

/** `final-analysis/1` 记录 */
export interface FinalAnalysisRecordV1 {
  schema: typeof FINAL_ANALYSIS_SCHEMA
  analysisId: string
  /** H 池 id（必须对应 seed-pools 配置里的 heldout 池） */
  heldoutPoolId: string
  deriveVersion: number
  /** H 池冻结时点（与 seed-pools 配置一致） */
  heldoutFrozenAt: string
  /** 预注册时点（任何访问不得早于它） */
  preregisteredAt: string
  preregistered: FinalAnalysisPreregistration
  /** 预注册允许最终分析读取的 H 产物 */
  visibleArtifacts: readonly string[]
  /** 只追加的事件 */
  accesses: readonly FinalAnalysisEvent[]
  consumed: boolean
  consumedAt?: string
  consumedReason?: string
  /** 消费后必须换新 H */
  requiredNewHeldout?: boolean
  /** 公开性声明 */
  disclosure: typeof FINAL_ANALYSIS_DISCLOSURE
}

/** 解析结果：`record=null` 表示结构不合法 */
export interface FinalAnalysisParseResult {
  record: FinalAnalysisRecordV1 | null
  errors: string[]
}

/** 一次性记录的访问/消费错误 */
export class FinalAnalysisConsumedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FinalAnalysisConsumedError"
  }
}

// ── 基础工具 ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function stringArrayOf(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) return null
  return [...value]
}

function isChangeKind(value: unknown): value is FinalAnalysisChangeKind {
  return typeof value === "string" && (FINAL_ANALYSIS_CHANGE_KINDS as readonly string[]).includes(value)
}

function parseEvent(value: unknown, at: string, errors: string[]): FinalAnalysisEvent | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  if (value.kind !== "access" && value.kind !== "consumption") {
    errors.push(`${at}.kind 只接受 access|consumption（实为 ${JSON.stringify(value.kind)}）`)
    return null
  }
  if (!isIsoTimestamp(value.at)) {
    errors.push(`${at}.at 必须是 ISO 8601 时点（实为 ${JSON.stringify(value.at)}）`)
    return null
  }
  const artifacts = stringArrayOf(value.artifacts)
  if (!artifacts || artifacts.length === 0) {
    errors.push(`${at}.artifacts 必须是非空字符串数组（实际读了哪些 H 产物）`)
  }
  let changes: FinalAnalysisChangeKind[] | undefined
  if (value.changes !== undefined) {
    if (!Array.isArray(value.changes) || !value.changes.every(isChangeKind)) {
      errors.push(`${at}.changes 只接受 ${FINAL_ANALYSIS_CHANGE_KINDS.join("|")} 的非空数组`)
    } else {
      changes = [...new Set(value.changes as FinalAnalysisChangeKind[])]
    }
  }
  let reason: string | undefined
  if (value.reason !== undefined) {
    if (!isNonEmptyString(value.reason)) errors.push(`${at}.reason 必须是非空字符串`)
    else reason = value.reason
  }
  if (value.kind === "consumption") {
    if (!changes || changes.length === 0) {
      errors.push(`${at}.changes 在 consumption 事件必须 ≥1 项（改计划/选模型/调参/决定继续）`)
    }
    if (!reason) errors.push(`${at}.reason 在 consumption 事件必填`)
  } else {
    if (changes !== undefined) errors.push(`${at}.changes 只允许出现在 consumption 事件`)
    if (reason !== undefined) errors.push(`${at}.reason 只允许出现在 consumption 事件`)
  }
  if (!artifacts) return null
  return {
    kind: value.kind,
    at: value.at,
    artifacts,
    ...(changes !== undefined ? { changes } : {}),
    ...(reason !== undefined ? { reason } : {}),
  }
}

/** 解析记录结构；语义校验见 `validateFinalAnalysisRecord` */
export function parseFinalAnalysisRecord(value: unknown): FinalAnalysisParseResult {
  const errors: string[] = []
  if (!isPlainObject(value)) {
    return { record: null, errors: ["final-analysis 记录必须是 JSON 对象"] }
  }
  if (value.schema !== FINAL_ANALYSIS_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(FINAL_ANALYSIS_SCHEMA)}（实为 ${JSON.stringify(value.schema)}）`)
  }
  if (!isNonEmptyString(value.analysisId)) errors.push("analysisId 必须是非空字符串")
  if (!isNonEmptyString(value.heldoutPoolId)) errors.push("heldoutPoolId 必须是非空字符串")
  if (!Number.isInteger(value.deriveVersion) || (value.deriveVersion as number) < 1) {
    errors.push(`deriveVersion 必须是正整数（实为 ${JSON.stringify(value.deriveVersion)}）`)
  }
  if (!isIsoTimestamp(value.heldoutFrozenAt)) {
    errors.push(`heldoutFrozenAt 必须是 ISO 8601 时点（实为 ${JSON.stringify(value.heldoutFrozenAt)}）`)
  }
  if (!isIsoTimestamp(value.preregisteredAt)) {
    errors.push(`preregisteredAt 必须是 ISO 8601 时点（实为 ${JSON.stringify(value.preregisteredAt)}）`)
  }
  let preregistered: FinalAnalysisPreregistration | null = null
  if (!isPlainObject(value.preregistered)) {
    errors.push("preregistered 必须是对象")
  } else {
    const p = value.preregistered
    const planIds = stringArrayOf(p.planIds)
    const models = stringArrayOf(p.models)
    if (!isNonEmptyString(p.question)) errors.push("preregistered.question 必须是非空字符串")
    if (!planIds) errors.push("preregistered.planIds 必须是非空字符串数组（可为空数组）")
    if (!models) errors.push("preregistered.models 必须是非空字符串数组（可为空数组）")
    if (!isNonEmptyString(p.analysis)) errors.push("preregistered.analysis 必须是非空字符串")
    if (!isNonEmptyString(p.decisionRule)) errors.push("preregistered.decisionRule 必须是非空字符串")
    if (planIds && models && planIds.length === 0 && models.length === 0) {
      errors.push("preregistered 必须至少声明一个 planIds 或 models（分析对象不能为空）")
    }
    if (planIds && models) {
      preregistered = {
        question: p.question as string,
        planIds,
        models,
        analysis: p.analysis as string,
        decisionRule: p.decisionRule as string,
      }
    }
  }
  const visibleArtifacts = stringArrayOf(value.visibleArtifacts)
  if (!visibleArtifacts) errors.push("visibleArtifacts 必须是非空字符串数组（可为空数组）")
  const accesses: FinalAnalysisEvent[] = []
  if (!Array.isArray(value.accesses)) {
    errors.push("accesses 必须是数组（可为空）")
  } else {
    value.accesses.forEach((item, index) => {
      const parsed = parseEvent(item, `accesses[${index}]`, errors)
      if (parsed) accesses.push(parsed)
    })
  }
  if (typeof value.consumed !== "boolean") errors.push("consumed 必须是布尔")
  if (value.consumedAt !== undefined && !isIsoTimestamp(value.consumedAt)) {
    errors.push(`consumedAt 必须是 ISO 8601 时点（实为 ${JSON.stringify(value.consumedAt)}）`)
  }
  if (value.consumedReason !== undefined && !isNonEmptyString(value.consumedReason)) {
    errors.push("consumedReason 必须是非空字符串")
  }
  if (value.requiredNewHeldout !== undefined && typeof value.requiredNewHeldout !== "boolean") {
    errors.push("requiredNewHeldout 必须是布尔")
  }
  if (
    !isPlainObject(value.disclosure)
    || value.disclosure.poolMembershipPublic !== true
    || value.disclosure.algorithmPublic !== true
    || value.disclosure.intervalMethodPublic !== true
    || value.disclosure.secrecy !== "access-control-only"
  ) {
    errors.push(
      "disclosure 必须公开声明池成员/算法/区间方法公开，secrecy=access-control-only（不得把公开算法当秘密）",
    )
  }
  if (errors.length > 0) return { record: null, errors }
  return {
    record: {
      schema: FINAL_ANALYSIS_SCHEMA,
      analysisId: value.analysisId as string,
      heldoutPoolId: value.heldoutPoolId as string,
      deriveVersion: value.deriveVersion as number,
      heldoutFrozenAt: value.heldoutFrozenAt as string,
      preregisteredAt: value.preregisteredAt as string,
      preregistered: preregistered!,
      visibleArtifacts: visibleArtifacts!,
      accesses,
      consumed: value.consumed as boolean,
      ...(value.consumedAt !== undefined ? { consumedAt: value.consumedAt as string } : {}),
      ...(value.consumedReason !== undefined ? { consumedReason: value.consumedReason as string } : {}),
      ...(value.requiredNewHeldout !== undefined ? { requiredNewHeldout: value.requiredNewHeldout as boolean } : {}),
      disclosure: FINAL_ANALYSIS_DISCLOSURE,
    },
    errors: [],
  }
}

// ── 校验 ─────────────────────────────────────────────────────────────────

/** 记录级语义校验：一次性、时间顺序、可见产物、消费字段一致 */
export function validateFinalAnalysisRecord(record: FinalAnalysisRecordV1): string[] {
  const errors: string[] = []
  if (record.schema !== FINAL_ANALYSIS_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(FINAL_ANALYSIS_SCHEMA)}（实为 ${JSON.stringify(record.schema)}）`)
  }
  if (record.deriveVersion !== RANDOM_SEED_DERIVE_VERSION) {
    errors.push(
      `deriveVersion 必须是当前派生实现 ${RANDOM_SEED_DERIVE_VERSION}（实为 ${record.deriveVersion}）`,
    )
  }
  if (!isIsoTimestamp(record.heldoutFrozenAt)) errors.push("heldoutFrozenAt 必须是 ISO 8601 时点")
  if (!isIsoTimestamp(record.preregisteredAt)) errors.push("preregisteredAt 必须是 ISO 8601 时点")
  if (isIsoTimestamp(record.heldoutFrozenAt) && isIsoTimestamp(record.preregisteredAt)) {
    if (Date.parse(record.preregisteredAt) < Date.parse(record.heldoutFrozenAt)) {
      errors.push("preregisteredAt 不能早于 heldoutFrozenAt（H 尚未冻结就不能预注册它）")
    }
  }
  if (record.visibleArtifacts.length === 0) {
    errors.push("visibleArtifacts 不能为空（最终分析实际要读的 H 产物必须预先列明）")
  }
  const visible = new Set(record.visibleArtifacts)
  let lastAt = record.preregisteredAt
  let consumptionCount = 0
  for (const [index, event] of record.accesses.entries()) {
    const at = `accesses[${index}]`
    if (!isIsoTimestamp(event.at)) {
      errors.push(`${at}.at 必须是 ISO 8601 时点`)
      continue
    }
    if (Date.parse(event.at) < Date.parse(record.preregisteredAt)) {
      errors.push(`${at}.at=${event.at} 早于预注册时点 ${record.preregisteredAt}（未预注册不得读 H）`)
    }
    if (Date.parse(event.at) < Date.parse(lastAt)) {
      errors.push(`${at}.at=${event.at} 早于上一事件 ${lastAt}（accesses 必须按时间追加）`)
    }
    lastAt = event.at
    if (event.artifacts.length === 0) {
      errors.push(`${at}.artifacts 不能为空`)
    }
    for (const artifact of event.artifacts) {
      if (!visible.has(artifact)) {
        errors.push(`${at}.artifacts 含未预注册的产物 ${artifact}（只允许读 visibleArtifacts 中列出的 H 产物）`)
      }
    }
    if (event.kind === "consumption") {
      consumptionCount += 1
      if (!event.changes || event.changes.length === 0) {
        errors.push(`${at}.changes 在 consumption 事件必须 ≥1 项`)
      }
      if (!event.reason) errors.push(`${at}.reason 在 consumption 事件必填`)
      if (index !== record.accesses.length - 1) {
        errors.push(`${at} 消费事件之后不得再追加访问（一次性记录）`)
      }
    } else if (consumptionCount > 0) {
      errors.push(`${at} 出现在消费之后（一次性记录不允许消费后再访问）`)
    }
  }
  const consumption = record.accesses.find((event) => event.kind === "consumption")
  if (record.consumed) {
    if (!consumption) errors.push("consumed=true 但 accesses 里没有 consumption 事件")
    if (!record.consumedAt) errors.push("consumed=true 必须记录 consumedAt")
    if (!record.consumedReason) errors.push("consumed=true 必须记录 consumedReason")
    if (record.requiredNewHeldout !== true) errors.push("consumed=true 必须置 requiredNewHeldout=true（需要新 H）")
    if (consumption) {
      if (record.consumedAt !== consumption.at) errors.push("consumedAt 必须等于 consumption 事件的 at")
      if (record.consumedReason !== consumption.reason) errors.push("consumedReason 必须等于 consumption 事件的 reason")
    }
  } else {
    if (consumption) errors.push("存在 consumption 事件但 consumed=false（必须置 consumed=true）")
    if (record.consumedAt !== undefined) errors.push("未消费的记录不得有 consumedAt")
    if (record.consumedReason !== undefined) errors.push("未消费的记录不得有 consumedReason")
    if (record.requiredNewHeldout !== undefined) errors.push("未消费的记录不得有 requiredNewHeldout")
  }
  if (record.disclosure.secrecy !== "access-control-only") {
    errors.push("disclosure.secrecy 必须是 access-control-only（H 不是秘密）")
  }
  return errors
}

/** 创建记录：预注册时点、空 accesses、未消费；随后应跑 validate */
export function createFinalAnalysisRecord(input: {
  analysisId: string
  heldoutPoolId: string
  deriveVersion: number
  heldoutFrozenAt: string
  preregisteredAt: string
  preregistered: FinalAnalysisPreregistration
  visibleArtifacts: readonly string[]
}): FinalAnalysisRecordV1 {
  return {
    schema: FINAL_ANALYSIS_SCHEMA,
    analysisId: input.analysisId,
    heldoutPoolId: input.heldoutPoolId,
    deriveVersion: input.deriveVersion,
    heldoutFrozenAt: input.heldoutFrozenAt,
    preregisteredAt: input.preregisteredAt,
    preregistered: {
      question: input.preregistered.question,
      planIds: [...input.preregistered.planIds],
      models: [...input.preregistered.models],
      analysis: input.preregistered.analysis,
      decisionRule: input.preregistered.decisionRule,
    },
    visibleArtifacts: [...input.visibleArtifacts],
    accesses: [],
    consumed: false,
    disclosure: FINAL_ANALYSIS_DISCLOSURE,
  }
}

/** 一次性入口：已消费即拒绝任何继续使用 */
export function assertFinalAnalysisOneShot(record: FinalAnalysisRecordV1): void {
  if (record.consumed) {
    throw new FinalAnalysisConsumedError(
      `H 池 ${record.heldoutPoolId} 的最终分析 ${record.analysisId} 已消费（${record.consumedAt ?? "?"}：${record.consumedReason ?? "?"}）；`
        + "同一 H 不得再做最终分析，需要新 H",
    )
  }
}

/**
 * 追加一次访问记录（不消费）。只允许读预注册的产物，且不得早于预注册时点。
 */
export function recordFinalAnalysisAccess(
  record: FinalAnalysisRecordV1,
  event: { at: string; artifacts: readonly string[]; note?: string },
): FinalAnalysisRecordV1 {
  assertFinalAnalysisOneShot(record)
  if (!isIsoTimestamp(event.at)) throw new Error(`访问时点必须是 ISO 8601（实为 ${JSON.stringify(event.at)}）`)
  if (Date.parse(event.at) < Date.parse(record.preregisteredAt)) {
    throw new FinalAnalysisConsumedError(`访问时点 ${event.at} 早于预注册时点 ${record.preregisteredAt}；未预注册不得读 H`)
  }
  if (event.artifacts.length === 0) throw new Error("访问必须列出实际读取的 H 产物")
  const visible = new Set(record.visibleArtifacts)
  for (const artifact of event.artifacts) {
    if (!visible.has(artifact)) {
      throw new FinalAnalysisConsumedError(`产物 ${artifact} 未在预注册 visibleArtifacts 中列出；不得临时扩大 H 的读取范围`)
    }
  }
  return {
    ...record,
    accesses: [
      ...record.accesses,
      {
        kind: "access",
        at: event.at,
        artifacts: [...event.artifacts],
      },
    ],
  }
}

/**
 * 记录一次**基于 H 的决定**：改计划 / 选模型 / 调参 / 决定继续实验。
 * 必须已经有过 H 访问；记录变为 consumed，同一 H 之后不得再访问（需要新 H）。
 */
export function recordHeldoutBasedDecision(
  record: FinalAnalysisRecordV1,
  decision: { at: string; changes: readonly FinalAnalysisChangeKind[]; reason: string },
): FinalAnalysisRecordV1 {
  assertFinalAnalysisOneShot(record)
  if (record.accesses.length === 0) {
    throw new FinalAnalysisConsumedError("尚未读取任何 H 产物，不能记录“基于 H 的改动”（必须先有 access 事件）")
  }
  if (!isIsoTimestamp(decision.at)) throw new Error(`决定时点必须是 ISO 8601（实为 ${JSON.stringify(decision.at)}）`)
  if (decision.changes.length === 0) {
    throw new Error("基于 H 的改动必须至少列出一种 changes（plan/model/params/decision-to-continue）")
  }
  const uniqueChanges = [...new Set(decision.changes)]
  if (!decision.reason.trim()) throw new Error("基于 H 的改动必须写明 reason")
  const lastAccessAt = record.accesses[record.accesses.length - 1]!.at
  if (Date.parse(decision.at) < Date.parse(lastAccessAt)) {
    throw new FinalAnalysisConsumedError(`决定时点 ${decision.at} 早于最后一次 H 访问 ${lastAccessAt}`)
  }
  const artifacts = [...new Set(record.accesses.flatMap((event) => [...event.artifacts]))]
  return {
    ...record,
    accesses: [
      ...record.accesses,
      {
        kind: "consumption",
        at: decision.at,
        artifacts,
        changes: uniqueChanges,
        reason: decision.reason,
      },
    ],
    consumed: true,
    consumedAt: decision.at,
    consumedReason: decision.reason,
    requiredNewHeldout: true,
  }
}

/**
 * 与 seed-pools 配置对账：H 池必须存在且角色为 heldout，deriveVersion 与冻结时点一致。
 * 这是“最终分析只读 H”的配置侧证据。
 */
export function validateFinalAnalysisAgainstSeedPools(
  record: FinalAnalysisRecordV1,
  config: SeedPoolsV1,
): string[] {
  const errors: string[] = []
  const pool = config.pools.find((item) => item.id === record.heldoutPoolId)
  if (!pool) {
    errors.push(`heldoutPoolId=${record.heldoutPoolId} 不在 seed-pools 配置中`)
    return errors
  }
  if (pool.role !== "heldout") {
    errors.push(`final-analysis 只能引用 heldout 池；${pool.id} 的角色是 ${pool.role}`)
  }
  if (record.deriveVersion !== config.deriveVersion) {
    errors.push(`记录 deriveVersion=${record.deriveVersion} 与池配置 ${config.deriveVersion} 不一致`)
  }
  if (record.heldoutFrozenAt !== config.frozenAt) {
    errors.push(`记录 heldoutFrozenAt=${record.heldoutFrozenAt} 与池冻结时点 ${config.frozenAt} 不一致`)
  }
  return errors
}

/**
 * 最终分析 registry：同一个 H 最多一条记录；已消费的 H 不能被新记录复用（需要新 H）。
 * 返回聚合错误。
 */
export function validateFinalAnalysisRegistry(records: readonly FinalAnalysisRecordV1[]): string[] {
  const errors: string[] = []
  const byAnalysisId = new Map<string, number>()
  const byHeldout = new Map<string, FinalAnalysisRecordV1>()
  for (const [index, record] of records.entries()) {
    const at = `records[${index}](${record.analysisId})`
    const previousIndex = byAnalysisId.get(record.analysisId)
    if (previousIndex !== undefined) errors.push(`${at}.analysisId 与 records[${previousIndex}] 重复`)
    else byAnalysisId.set(record.analysisId, index)
    const previous = byHeldout.get(record.heldoutPoolId)
    if (previous) {
      if (previous.consumed) {
        errors.push(
          `${at} 复用了已消费的 H 池 ${record.heldoutPoolId}（${previous.analysisId} 已 consumed）；`
            + "需要新 H——同一 H 只承担一次预注册最终分析",
        )
      } else {
        errors.push(
          `${at} 与 ${previous.analysisId} 同时引用同一 H 池 ${record.heldoutPoolId}；`
            + "同一 H 只允许一条预注册最终分析记录",
        )
      }
    } else {
      byHeldout.set(record.heldoutPoolId, record)
    }
    for (const error of validateFinalAnalysisRecord(record)) {
      errors.push(`${at}：${error}`)
    }
  }
  return errors
}

/** 原子写记录（`--dry-run` 只返回计划路径，不写盘） */
export function writeFinalAnalysisRecord(
  path: string,
  record: FinalAnalysisRecordV1,
  options?: { dryRun?: boolean },
): { written: boolean; path: string } {
  const errors = validateFinalAnalysisRecord(record)
  if (errors.length > 0) {
    throw new FinalAnalysisConsumedError(`final-analysis 记录校验失败：\n${errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  if (options?.dryRun === true) return { written: false, path }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf-8")
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
  return { written: true, path }
}
