// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-population-errors — 种群调度（`v3-population-cycle.ts`）的**错误分类**。
 *
 * 纯函数、零 IO、不调端口：给定一个抛出物，判"能不能恢复"以及"该记哪个码"。
 * 判定结果只用于两件事：① 可恢复失败记 ERR 后继续（有界次数）；② 其余一律 fail closed。
 *
 * ## 判据：只有**可信的内容级信号**可恢复
 *
 * 可恢复 = 我们**能确定**"这一次产出的内容不合格"，换一稿可能好。只有三类：
 *
 * - actor `candidate-rejected`：① CLI 落盘闸的 harness 旁档（`planWritten` /
 *   `admissible` / `terminatedBy`）表明"本次产出了候选但被判内容不准入"；
 *   ② 本进程对**本次新产出**草稿做的确定性层检查（`assertDraftLayer`）；
 * - operator `invalid-json`（模型回包不是 JSON）；
 * - operator `static-check-failed`（COR 预算耗尽仍不满足静态判据 / 层集合）。
 *
 * 为什么 **不**收 `command-failed`：子进程非零退出的原因从外面看不出来——429 / 5xx /
 * `ECONNRESET` / 额度拒绝 / loader 崩溃都可能，而前端只保留 stderr 尾部 20 行。把它当
 * 内容问题重试，等于拿网络与账本故障去烧钱重跑。**未知一律 fatal。**
 *
 * 为什么不直接收普通 `invalid-artifact` / `plan-version` / `layer-mismatch` / `planid-mismatch`
 * / `missing-artifact`：同一个码既可能来自"本次产出不合格"，也可能来自**外部父代装载失败**、
 * loader 自身故障或前置 IO（ENOENT / EACCES）。只有带 `candidateScoped=true` 的算子
 * `invalid-artifact` 才按本次模型候选失败恢复；父代与前置错误不带这个标记。
 *
 * 其余一律 fatal（fail closed），按**先判**顺序分三类：
 *
 * 1. **预算**：额度/计费口径。台账未初始化、`*‑limit` 拒绝、模型/端点白名单、缺定价、
 *    计费模型不可核对……重试等于在超支后继续花钱，必须停。
 * 2. **授权**：凭据缺失、provider 未映射、能力越权（`capability-refused`）、`llm-unavailable`、
 *    401/403。重试只会重复被拒，必须停。
 * 3. **基础设施**：文件系统错误码（`ENOSPC` / `EROFS` / `EACCES` …）、`runtime-layout`、
 *    `spawn-failed`、`command-timeout`（超时可能是机器/网络卡死，不再重试第二个长调用）、
 *    `stale-output`（命名空间冲突：重跑会撞旧产物）、`V3GamesBatchFailure`（引擎批次失败，
 *    **已计费**且带部分产物）。这类失败继续跑只会把账与证据搞得不可对账。
 *
 * **未知错误默认 fatal**：不认识的失败不当作噪声。宁可停，也不能把"没见过的错"当可恢复，
 * 否则一次配置错误会被重试掩埋成"候选就是产出不了"。
 *
 * ## 嵌套 cause：只升级、不降级
 *
 * `invalid-artifact(..., { cause })` 这类包装会把**前置 IO** 藏进 `cause`（fs 错误码、
 * 预算台账、授权、引擎批次失败）。因此分类前先走一遍 `cause` 链（有界、防环）：任何一环
 * 是结构化 fatal（fs 码 / 引擎批次 / 非可恢复的 actor·operator 码），或**是 Error 实例且
 * 带预算/授权措辞**，整个错误按 fatal 处理。反向不成立：fatal 永不因 cause 降级成可恢复。
 *
 * ## 判据来源：错误码优先，消息只做兜底
 *
 * `V3ActorError` / `V3OperatorError` 自带**枚举码**，这两类**只按码判**（不嗅探消息）；
 * 其余抛出物（预算、fs、批处理）没有统一类型，才用"类名 + 消息"兜底。消息嗅探永远排在
 * 类型码判据之后，且**只用于升级为 fatal**，绝不把 fatal 降级成可恢复。
 *
 * ## 为什么不 import 这两个错误类
 *
 * 按 `name` + `code` 鸭子判定，避免把 `v3-actors.ts`（连带 CLI/子进程层）与
 * `v3-population-operators.ts`（连带 LLM/沙盒层）拖进调度侧的依赖图；码集合用**类型级**
 * `Exclude<…>` 断言与本文件的两个清单对齐——少枚举一个码，`pnpm check` 直接不过。
 */

import type { V3ActorErrorCode } from "./v3-actors.js"
import type { V3OperatorErrorCode } from "./v3-population-operators.js"
import { forbiddenPoolTokenOf } from "./v3-population-history.js"

// ══════════════════════════════════════════════════════════════════════
// 稳定错误码（ERR 事件的 `code`；可枚举、可统计，不入判据）
// ══════════════════════════════════════════════════════════════════════

/** 预算拒绝（额度/计费口径） */
export const V3_POP_ERR_BUDGET = "budget-refused" as const
/** 授权拒绝（凭据/provider/能力） */
export const V3_POP_ERR_AUTHORIZATION = "authorization-refused" as const
/** 基础设施（文件系统/子进程/运行时布局/命名空间/引擎批次） */
export const V3_POP_ERR_INFRASTRUCTURE = "infrastructure-failed" as const
/** 未知错误（默认 fail closed） */
export const V3_POP_ERR_UNCLASSIFIED = "unclassified-error" as const

// ══════════════════════════════════════════════════════════════════════
// 码清单（可恢复 / 致命）——**穷尽**是类型级要求，不是注释约定
// ══════════════════════════════════════════════════════════════════════

/**
 * 可恢复的 actor 码 —— **只有** `candidate-rejected`。
 *
 * 它的唯一语义是"本次产出的候选被内容判据拒绝"，且只由两个可信来源产生：CLI 落盘闸旁档
 * （`planWritten && !admissible`，或产出过但被判不合格后清理）与本进程的 `assertDraftLayer`。
 * 任何"原因未知"的非零退出（`command-failed`）、外部父代/loader/IO 问题都不得走这里。
 */
export const V3_POP_RECOVERABLE_ACTOR_CODES = [
  "candidate-rejected",
] as const

/**
 * 致命的 actor 码：配置/预算/授权/基础设施/**原因未知的非零退出**。
 *
 * `command-failed` 归此列是**安全要求**而非保守：stderr 里可能是 429、5xx、ECONNRESET、
 * 额度拒绝或 loader 崩溃，把它当内容问题重试会拿真金白银去重跑一个已经坏掉的链路。
 */
export const V3_POP_FATAL_ACTOR_CODES = [
  "invalid-input",
  "budget-not-initialized",
  "implicit-provider",
  "provider-not-configured",
  "missing-credential",
  "runtime-layout",
  "spawn-failed",
  "command-failed",
  "command-timeout",
  "missing-artifact",
  "stale-output",
  "invalid-artifact",
  "plan-version",
  "layer-mismatch",
  "planid-mismatch",
] as const

/**
 * 可恢复的算子码：`invalid-json`（模型回包不是 JSON）与 `static-check-failed`
 * （COR 预算耗尽仍不满足静态判据 / 层集合）。
 *
 * 普通 `invalid-artifact` 仍可能是父代或环境问题，不直接恢复；只有本次模型候选
 * 且显式带 `candidateScoped=true` 的同名错误才进入候选级恢复。
 */
export const V3_POP_RECOVERABLE_OPERATOR_CODES = [
  "invalid-json",
  "static-check-failed",
] as const

/** 致命的算子码：入参、端口、授权、命名空间、父代读数缺失、落盘后装载不过 */
export const V3_POP_FATAL_OPERATOR_CODES = [
  "invalid-input",
  "llm-unavailable",
  "capability-refused",
  "stale-output",
  "missing-readings",
  "invalid-artifact",
] as const

type CoveredActorCode = (typeof V3_POP_RECOVERABLE_ACTOR_CODES)[number] | (typeof V3_POP_FATAL_ACTOR_CODES)[number]
type MissingActorCode = Exclude<V3ActorErrorCode, CoveredActorCode>
type ActorCodeOverlap = Extract<(typeof V3_POP_RECOVERABLE_ACTOR_CODES)[number], (typeof V3_POP_FATAL_ACTOR_CODES)[number]>

type CoveredOperatorCode = (typeof V3_POP_RECOVERABLE_OPERATOR_CODES)[number] | (typeof V3_POP_FATAL_OPERATOR_CODES)[number]
type MissingOperatorCode = Exclude<V3OperatorErrorCode, CoveredOperatorCode>
type OperatorCodeOverlap = Extract<(typeof V3_POP_RECOVERABLE_OPERATOR_CODES)[number], (typeof V3_POP_FATAL_OPERATOR_CODES)[number]>

/** 每个 actor 码都必须落进"可恢复"或"致命"之一（漏一个 ⇒ 这里的类型不成立） */
export const V3_POP_ACTOR_CODES_EXHAUSTIVE: MissingActorCode extends never ? true : never = true
/** 同一码不得既是可恢复又是致命（重码 ⇒ 不可判） */
export const V3_POP_ACTOR_CODES_DISJOINT: ActorCodeOverlap extends never ? true : never = true
/** 同上，算子侧 */
export const V3_POP_OPERATOR_CODES_EXHAUSTIVE: MissingOperatorCode extends never ? true : never = true
/** 同上，算子侧 */
export const V3_POP_OPERATOR_CODES_DISJOINT: OperatorCodeOverlap extends never ? true : never = true

// ══════════════════════════════════════════════════════════════════════
// 分类结果
// ══════════════════════════════════════════════════════════════════════

/** 分类依据（审计用；不参与调度判据） */
export type V3PopErrorBasis =
  /** 调度方自判的内容级失败 */
  | "recoverable"
  /** `V3ActorError` 的枚举码 */
  | "actor"
  /** `V3OperatorError` 的枚举码 */
  | "operator"
  | "budget"
  | "authorization"
  | "infrastructure"
  /** 不认识 ⇒ 默认 fatal */
  | "unknown"

export type V3PopErrorDisposition = "recoverable" | "fatal"

export interface V3PopErrorClassification {
  disposition: V3PopErrorDisposition
  /** ERR 事件用的稳定码 */
  code: string
  /** 一句话说明（**已脱敏**：无绝对路径、无 V/H 池痕迹、单行、有长度上限） */
  message: string
  basis: V3PopErrorBasis
  /** 原始错误码（与 `code` 不同时才给；审计定位用） */
  originalCode?: string
}

// ══════════════════════════════════════════════════════════════════════
// 调度方自判的错误类型
// ══════════════════════════════════════════════════════════════════════

/**
 * 调度方判定的**内容级**可恢复失败（重试可能有救，且不构成基础设施故障）。
 *
 * 只用于调度器自己发现的情况，例如"算子返回了已在册的行为 ID"。
 * 不会被外部层抛出，因此分类器认的是 `name` 字面量。
 */
export class V3PopRecoverableError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "V3PopRecoverableError"
    this.code = code
  }
}

/**
 * g0 **全灭**：冷启动没有任何可用候选。
 *
 * 没有种群就无从演化——这不是"空种群也算跑通"，必须 fail closed（不写 checkpoint、
 * 不产出发布版），让调用方看到真实的失败，而不是一份看起来完整、实际没有候选的结果。
 */
export class V3PopEmptyPopulationError extends Error {
  readonly code = "g0-extinct" as const

  constructor(message: string) {
    super(message)
    this.name = "V3PopEmptyPopulationError"
  }
}

// ══════════════════════════════════════════════════════════════════════
// 消息脱敏（ERR 只收静态、可审计的一句话）
// ══════════════════════════════════════════════════════════════════════

/** `file://` URL */
const FILE_URL = /file:\/\/[^\s"',;)]*/g
/** Windows 绝对路径（`C:\...` / `D:/...`） */
const WINDOWS_PATH = /\b[A-Za-z]:[\\/][^\s"',;)]*/g
/** POSIX 绝对路径与 UNC（`/a/b` / `\\host\share`），只认行首/空白/引号后的起点 */
const POSIX_PATH = /(^|[\s("'`])(?:\/|\\\\)[^\s"',;)]+/g
/** V/H 池痕迹（与 `v3-population-history.ts` 的 `FORBIDDEN_POOL_TOKENS` 同形） */
const FORBIDDEN_POOL_TOKENS: readonly RegExp[] = [/\bheldout\b/gi, /\bH_\d+\b/g, /\brating\b/gi, /\bV_\d+\b/g]

/**
 * 把一段错误文本压成**可以进 ERR 事件**的一句话（纯函数）。
 *
 * 三件事必须同时做到，缺一条 `validateV3HistoryEvent` 就会拒收（拒收即 ERR 丢失）：
 * - **单行 + 长度上限**：多行堆栈不进账本；
 * - **去绝对路径**：错误原文里的 run 目录/产物路径属于宿主细节，不该进共享历史，
 *   也不该进模型可读段；
 * - **去 V/H 池痕迹**：`rating` / `heldout` / `H_<n>` / `V_<n>` 一律替换；替换后仍命中
 *   （说明模式比想象复杂）就整条丢掉，绝不放行。
 */
export function redactV3ErrDetail(text: string, maxLength = 240): string {
  const singleLine = (text.split("\n")[0] ?? "").replace(/[\u0000-\u001f]+/g, " ").trim()
  const clipped = singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}…` : singleLine
  let redacted = clipped
    .replace(FILE_URL, "<path>")
    .replace(WINDOWS_PATH, "<path>")
    .replace(POSIX_PATH, "$1<path>")
  for (const pattern of FORBIDDEN_POOL_TOKENS) redacted = redacted.replace(pattern, "<pool>")
  if (forbiddenPoolTokenOf(redacted) !== undefined) return "错误细节含评级/封存口径，已整条移除"
  return redacted
}

// ══════════════════════════════════════════════════════════════════════
// 错误形状读取（鸭子类型；不 import 那两个错误类）
// ══════════════════════════════════════════════════════════════════════

function recordOf(error: unknown): Record<string, unknown> | null {
  return typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null
}

function nameOf(error: unknown): string | undefined {
  const name = recordOf(error)?.name
  return typeof name === "string" && name.trim() !== "" ? name : undefined
}

function codeOf(error: unknown): string | undefined {
  const code = recordOf(error)?.code
  return typeof code === "string" && code.trim() !== "" ? code : undefined
}

function detailOf(error: unknown): string {
  if (typeof error === "string") return error
  const record = recordOf(error)
  if (record !== null && typeof record.message === "string") return record.message
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

// ══════════════════════════════════════════════════════════════════════
// fatal 兜底嗅探（只升级为 fatal，绝不降级为可恢复）
// ══════════════════════════════════════════════════════════════════════

/** 预算口径：类名带 Budget、台账标记、或明确的额度拒绝措辞 */
function budgetShapedOf(name: string | undefined, detail: string): boolean {
  if (name !== undefined && /budget/i.test(name)) return true
  if (/\[v3-budget\]/i.test(detail)) return true
  if (/\bbudget\b[^.\n]{0,64}\b(?:not initialized|refus|exceed|denied|limit)\b/i.test(detail)) return true
  if (/\b(?:call|token|cny|games)-limit\b/i.test(detail)) return true
  if (/\b(?:model-not-allowed|endpoint-not-allowed|endpoint-insecure|pricing-missing)\b/i.test(detail)) return true
  if (/\b(?:reserveCall|reserveGames)\b[^.\n]{0,64}\b(?:refus|fail|denied)\b/i.test(detail)) return true
  return false
}

/** 授权口径的错误码（凭据/provider/能力；`llm-unavailable` = 端口没配） */
const AUTHORIZATION_CODES: readonly string[] = [
  "missing-credential",
  "implicit-provider",
  "provider-not-configured",
  "llm-unavailable",
  "capability-refused",
]

/** 授权口径：码或明确的拒绝措辞 */
function authorizationShapedOf(code: string | undefined, detail: string): boolean {
  if (code !== undefined && AUTHORIZATION_CODES.includes(code)) return true
  if (/\b(?:unauthorized|forbidden)\b/i.test(detail)) return true
  if (/\bHTTP\s*(?:401|403)\b/i.test(detail)) return true
  if (/\b(?:status|code)\s*(?:=|:)\s*(?:401|403)\b/i.test(detail)) return true
  if (/\bapi[ _-]?key\b[^.\n]{0,64}\b(?:missing|empty|invalid|required|not set|absent)\b/i.test(detail)) return true
  if (/\bno\s+(?:api[ _-]?key|credential)s?\b/i.test(detail)) return true
  return false
}

/** 文件系统错误码（基础设施） */
const FS_ERROR_CODES: readonly string[] = [
  "EACCES", "EPERM", "ENOSPC", "EROFS", "EIO", "EMFILE", "ENFILE", "EXDEV",
  "EISDIR", "ENOTDIR", "EBUSY", "EEXIST", "ENOENT", "ENOTEMPTY", "ELOOP", "ENODEV",
]

/** 基础设施口径：错误码、引擎批次失败、明确的 fs 措辞 */
function infrastructureShapedOf(name: string | undefined, code: string | undefined, detail: string): boolean {
  if (name === "V3GamesBatchFailure") return true
  if (code !== undefined && FS_ERROR_CODES.includes(code)) return true
  if (/\b(?:ENOSPC|EROFS|EACCES|EPERM|EMFILE|ENFILE)\b/.test(detail)) return true
  return false
}

// ══════════════════════════════════════════════════════════════════════
// 嵌套 cause（前置 IO / 预算 / 授权藏在包装错误里 ⇒ 一律升级为 fatal）
// ══════════════════════════════════════════════════════════════════════

/** `cause` 链上限（防深递归 / 防环） */
const MAX_CAUSE_DEPTH = 8

/**
 * 结构化 fatal 的 cause 码（与 `V3ActorErrorCode` 的 fatal 列同源，但这里按"独立于外层
 * 错误类也能判定"的语义收：包装错误的 cause 可能来自任何层）。
 */
const FATAL_CAUSE_CODES: readonly string[] = [
  "budget-not-initialized",
  "implicit-provider",
  "provider-not-configured",
  "missing-credential",
  "runtime-layout",
  "spawn-failed",
  "command-timeout",
  "stale-output",
  "capability-refused",
  "llm-unavailable",
]

/**
 * 走一遍 `cause` 链，返回"被藏起来的 fatal 证据"（没有 ⇒ null）。
 *
 * 只做两件事，且**只升级**：
 * 1. 结构化证据：fs 错误码、`V3GamesBatchFailure`、权威 fatal 码、以及**非可恢复**的
 *    `V3ActorError` / `V3OperatorError` 码；
 * 2. 文本证据（**只对 Error 实例**）：预算 / 授权措辞。为什么要限制成 Error 实例——
 *    actor 的 `candidate-rejected` 把 stderr 尾部挂在 `cause.stderrTail`（普通对象），
 *    若对普通对象做文本嗅探，一句 stderr 里的 "budget" 就会把真实的内容拒绝翻成 fatal。
 */
function fatalCauseOf(error: unknown): { code: string; basis: V3PopErrorBasis } | null {
  const seen = new Set<unknown>()
  let current: unknown = recordOf(error)?.cause
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (current === undefined || current === null) return null
    if (typeof current === "object") {
      if (seen.has(current)) return null
      seen.add(current)
    }
    const name = nameOf(current)
    const code = codeOf(current)
    const detail = detailOf(current)
    // ① 结构化证据
    if (name === "V3GamesBatchFailure") return { code: V3_POP_ERR_INFRASTRUCTURE, basis: "infrastructure" }
    if (code !== undefined && FS_ERROR_CODES.includes(code)) return { code, basis: "infrastructure" }
    if (code !== undefined && FATAL_CAUSE_CODES.includes(code)) {
      const basis: V3PopErrorBasis = /budget/.test(code) ? "budget" : AUTHORIZATION_CODES.includes(code) ? "authorization" : "infrastructure"
      return { code: code === "budget-not-initialized" ? V3_POP_ERR_BUDGET : code, basis }
    }
    if (name === "V3ActorError" && code !== undefined && !(V3_POP_RECOVERABLE_ACTOR_CODES as readonly string[]).includes(code)) {
      return { code, basis: "actor" }
    }
    if (name === "V3OperatorError" && code !== undefined && !(V3_POP_RECOVERABLE_OPERATOR_CODES as readonly string[]).includes(code)) {
      return { code, basis: "operator" }
    }
    // ② 文本证据（仅 Error 实例；普通对象可能是 stderr 容器，不嗅探）
    if (current instanceof Error) {
      if (budgetShapedOf(name, detail)) return { code: V3_POP_ERR_BUDGET, basis: "budget" }
      if (authorizationShapedOf(code, detail)) return { code: V3_POP_ERR_AUTHORIZATION, basis: "authorization" }
      if (infrastructureShapedOf(name, code, detail)) return { code: V3_POP_ERR_INFRASTRUCTURE, basis: "infrastructure" }
    }
    current = recordOf(current)?.cause
  }
  return null
}

// ══════════════════════════════════════════════════════════════════════
// 入口
// ══════════════════════════════════════════════════════════════════════

/**
 * 分类一个抛出物（纯函数）。
 *
 * 判定顺序（**先判的赢**）：预算 → 授权 → 嵌套 cause → 调度方自判可恢复 →
 * actor/operator 码 → 基础设施 → 未知（fatal）。
 *
 * 预算与授权排在类型码之前，是为了兜住"子进程因额度/凭据失败而退出、外层只看到
 * `command-failed`"这种情况：宁可少重试一次，也不能把预算/授权故障当内容问题重试。
 */
export function classifyV3PopError(error: unknown): V3PopErrorClassification {
  const name = nameOf(error)
  const originalCode = codeOf(error)
  const detail = detailOf(error)
  const message = redactV3ErrDetail(detail)
  const fatal = (code: string, basis: V3PopErrorBasis): V3PopErrorClassification => ({
    disposition: "fatal",
    code,
    message,
    basis,
    ...(originalCode !== undefined && originalCode !== code ? { originalCode } : {}),
  })
  const recoverable = (code: string, basis: V3PopErrorBasis): V3PopErrorClassification => ({
    disposition: "recoverable",
    code,
    message,
    basis,
    ...(originalCode !== undefined && originalCode !== code ? { originalCode } : {}),
  })

  // ① 预算 / 授权：与错误类无关，先兜住（fail closed 优先）。
  //    `budget-not-initialized` 是**码本身就是预算语义**的特例（消息里不一定有台账标记），
  //    统一映射到稳定码 `budget-refused`，便于统计。
  if (budgetShapedOf(name, detail) || originalCode === "budget-not-initialized") {
    return fatal(V3_POP_ERR_BUDGET, "budget")
  }
  if (authorizationShapedOf(originalCode, detail)) return fatal(V3_POP_ERR_AUTHORIZATION, "authorization")

  // ② 嵌套 cause：前置 IO / 预算 / 授权被包装进"看起来像内容失败"的错误里 ⇒ 升级 fatal
  const causeFatal = fatalCauseOf(error)
  if (causeFatal !== null) return fatal(causeFatal.code, causeFatal.basis)

  // ③ 调度方自判的内容级失败
  if (name === "V3PopRecoverableError") {
    return recoverable(originalCode ?? "recoverable-failure", "recoverable")
  }

  // ④ actor / operator：枚举码是判据（未知码 ⇒ fatal）
  if (name === "V3ActorError") {
    if (originalCode !== undefined && (V3_POP_RECOVERABLE_ACTOR_CODES as readonly string[]).includes(originalCode)) {
      return recoverable(originalCode, "actor")
    }
    return fatal(originalCode ?? V3_POP_ERR_UNCLASSIFIED, "actor")
  }
  if (name === "V3OperatorError") {
    if (originalCode === "invalid-artifact" && recordOf(error)?.candidateScoped === true) {
      return recoverable(originalCode, "operator")
    }
    if (originalCode !== undefined && (V3_POP_RECOVERABLE_OPERATOR_CODES as readonly string[]).includes(originalCode)) {
      return recoverable(originalCode, "operator")
    }
    return fatal(originalCode ?? V3_POP_ERR_UNCLASSIFIED, "operator")
  }

  // ⑤ 基础设施：文件系统 / 引擎批次（已计费，且可能带部分产物）
  if (infrastructureShapedOf(name, originalCode, detail)) {
    return fatal(originalCode !== undefined && FS_ERROR_CODES.includes(originalCode) ? originalCode : V3_POP_ERR_INFRASTRUCTURE, "infrastructure")
  }

  // ⑥ 不认识 ⇒ fail closed
  return fatal(V3_POP_ERR_UNCLASSIFIED, "unknown")
}

/** 便捷判定：是否"可恢复"（其余情况——含未知——都是 fatal） */
export function isV3PopRecoverable(error: unknown): boolean {
  return classifyV3PopError(error).disposition === "recoverable"
}
