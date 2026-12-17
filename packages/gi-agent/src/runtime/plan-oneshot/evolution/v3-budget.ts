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
 * V3 演化管线的**跨进程持久预算台账**（opt-in；缺省路径零改动）。
 *
 * 为什么需要它：V3 是「多进程 × 多轮 × 多次 LLM 调用」的实验，钱与调用额度必须由
 * **一个共享事实源**兜住，而不是每个进程各记一份内存计数。台账落在
 * `${GI_V3_BUDGET_DIR}/ledger.json`，目录由编排器创建并初始化；只有 V3 进程设置该环境
 * 变量（`cli/llm.ts` 的真实 HTTP 派发边界据此接线），非 V3 进程完全看不到本模块的开销。
 *
 * 三条必须成立的口径：
 * 1. **每次真实派发都先预留**：`input token 上界 + max output tokens + 一次 call`。
 *    重试与流式重连各自是一次派发 ⇒ 各自预留（`callsRetried` 单独计数）。
 * 2. **真实 usage 核销**：响应带回 usage 时按实际 token 结算并**退还差额**；没带 usage
 *    时**保守不退**（把预留的上界记成已花），绝不把「不知道花了多少」当成 0。
 * 3. **超限不发**：预留失败（call / token / 人民币 / games / 模型或端点不在白名单 /
 *    有人民币上限但缺单价）⇒ 拒绝，调用方必须在发请求**之前**中止。
 *
 * 并发安全 = **进程内串行队列 + 跨进程目录锁 + 原子写**：
 * - 进程内：同一 `dir` 的所有读改写排进一条 promise 队列（同一进程并发 `reserve` 不会
 *   交错）;
 * - 跨进程：`mkdir ${dir}/.lock` 是原子操作，拿不到就退避重试；持锁进程崩溃留下的僵尸
 *   锁按 mtime 超过 `staleLockMs` 回收；
 * - 落盘：写临时文件再 `rename` 覆盖（同目录 ⇒ 原子），读侧永远看到完整 JSON。
 *
 * 崩溃一致性：进程在「已预留、未结算」之间崩溃时，`open` 里会留下孤儿预留（保守占额）。
 * 编排器可用 `reapStaleReservations()` 把超龄孤儿按**保守口径**结算掉，避免额度永久漏失。
 */

import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { hostname } from "node:os"
import { dirname, join, resolve } from "node:path"

/** 台账目录环境变量（只由 V3 进程设置；未设置 ⇒ 本模块完全不介入） */
export const V3_BUDGET_DIR_ENV = "GI_V3_BUDGET_DIR"

/** 台账文件名（与目录锁 `.lock` 同级） */
export const BUDGET_LEDGER_FILENAME = "ledger.json"

/** 跨进程目录锁名（`mkdir` 原子创建） */
export const BUDGET_LOCK_DIRNAME = ".lock"

const DEFAULT_LOCK_TIMEOUT_MS = 30_000
const DEFAULT_STALE_LOCK_MS = 30_000
const DEFAULT_STALE_RESERVATION_MS = 6 * 60 * 60 * 1000
const MAX_RECENT_EVENTS = 20

/** 显式 chat framing 余量：固定开销（role 标记 / 分隔符 / 模板）+ 每条消息的开销 */
const DEFAULT_CHAT_FRAMING_TOKENS = 64
const DEFAULT_FRAMING_TOKENS_PER_MESSAGE = 16
/** 每 UTF-8 字节的 token 上界系数（≥1；1 byte ≥ 1 token 的分词器不存在，故 byte 数是保守界） */
const DEFAULT_INPUT_TOKENS_PER_BYTE = 1

/** 人民币计价（每百万 token）；只用于**授权上限**，不参与请求参数 */
export interface BudgetPricing {
  readonly inputCnyPerMillionTokens: number
  readonly outputCnyPerMillionTokens: number
  /** 可选缓存命中输入单价；缺省与 input 相同，预留始终使用未缓存单价。 */
  readonly cachedInputCnyPerMillionTokens?: number
}

/**
 * 编排器初始化参数（全部可选：不设上限 = 只记账）。
 *
 * 供「人授权的未来 ≤10 元实战」使用的最小组合：
 * `{ maxCny: 10, allowedModels: ["<官方 model>"], allowedEndpointHosts: ["api.example.com"],
 *    pricing: { "<官方 model>": { inputCnyPerMillionTokens, outputCnyPerMillionTokens } } }`
 * —— 三者齐备时，预留阶段就会拒绝非白名单模型/端点与超预算组合，**不会把请求发出去**。
 */
export interface BudgetConfigInput {
  /** 总派发次数上限（含重试与失败；拒绝也计入） */
  maxCalls?: number
  /** 总 token 上限（已结算 + 预留上界） */
  maxTokens?: number
  /** 总人民币上限（已花 + 预留上界）；设置时必须给每个允许模型的 `pricing` */
  maxCny?: number
  /** 总对局数上限（`reserveGames` 预留的局数） */
  maxGames?: number
  /** 模型白名单（大小写不敏感，精确匹配）；空/缺省 = 不限制 */
  allowedModels?: readonly string[]
  /**
   * 允许的**响应**模型名（别名/版本号与请求 model 不同时用，例如请求 `deepseek-v4.1-flash`
   * 而官方响应 `deepseek-v4.1-flash-0731`）。空/缺省 ⇒ 响应模型必须与 `allowedModels`
   * 完全一致（大小写不敏感）：**宁可明确停，也不为未授权的替代模型付费**。
   */
  allowedResponseModels?: readonly string[]
  /** 端点 host 白名单（可写 `api.example.com` 或 `https://api.example.com/v1`）；空/缺省 = 不限制 */
  allowedEndpointHosts?: readonly string[]
  /** 模型 → 单价（人民币/百万 token） */
  pricing?: Readonly<Record<string, BudgetPricing>>
  /**
   * input token 上界：每 **UTF-8 字节**的 token 数（≥1，缺省 1）。
   * 字节数是保守界（中文 1 字 = 3 字节、emoji 1 个 = 4 字节，任何 BPE 分词器都 ≥1 byte/token），
   * 因此中文/emoji 密集的提示词不会被 `string.length` 低估。
   */
  inputTokensPerByte?: number
  /** 兼容旧参数：每字符 token 数（缺省 0 = 不启用；启用后与字节上界取 max） */
  inputTokensPerChar?: number
  /** 固定 chat framing 余量（token，缺省 64） */
  chatFramingTokens?: number
  /** 每条消息的 framing 余量（token，缺省 16） */
  framingTokensPerMessage?: number
  /** input token 上界下限（缺省 8） */
  minInputTokens?: number
  /** 等锁超时（缺省 30s） */
  lockTimeoutMs?: number
  /** 僵尸锁判定阈值（缺省 30s；必须远大于一次台账读写耗时） */
  staleLockMs?: number
  /** 孤儿预留的保守结算阈值（缺省 6h） */
  staleReservationMs?: number
}

/** 规范化后的配置（写进台账，所有进程读到的是同一份） */
export interface BudgetConfig {
  readonly maxCalls: number | null
  readonly maxTokens: number | null
  readonly maxCny: number | null
  readonly maxGames: number | null
  readonly allowedModels: string[]
  readonly allowedResponseModels: string[]
  readonly allowedEndpointHosts: string[]
  readonly pricing: Record<string, BudgetPricing>
  readonly inputTokensPerByte: number
  readonly inputTokensPerChar: number
  readonly chatFramingTokens: number
  readonly framingTokensPerMessage: number
  readonly minInputTokens: number
  readonly lockTimeoutMs: number
  readonly staleLockMs: number
  readonly staleReservationMs: number
}

/** 累计计数（全部单调递增；`open` 里的预留在结算后从这里扣除） */
export interface BudgetTotals {
  /** 预留次数（含重试；成功预留即 +1） */
  callsReserved: number
  callsSettled: number
  callsFailed: number
  callsDiscarded: number
  /** 第 2 次及以后派发（`attempt > 0`）的次数 */
  callsRetried: number
  /** 响应 model 不在授权集（已派发、已计费、结果不采纳） */
  callsModelMismatch: number
  /** 有计费硬限但响应完全不提供可验证 model（已派发、已计费、结果不采纳） */
  callsModelUnverifiable: number
  /** 响应没带 usage 的结算次数 */
  usageMissing: number
  /** 真实 usage 结算出的 token */
  tokensSettled: number
  /** 缺 usage / 失败 / 丢弃时按预留上界记入的 token（保守口径） */
  tokensUpperBound: number
  /** 真实 usage 结算出的人民币 */
  cnySpent: number
  /** 缺 usage / 失败时按预留上界记入的人民币（保守口径） */
  cnyUpperBound: number
  gamesReserved: number
  gamesSettled: number
  gamesReleased: number
}

/** 一次 call 预留（open 状态） */
export interface OpenCallReservation {
  kind: "call"
  id: string
  pid: number
  at: string
  model: string
  endpointHost: string
  inputTokensUpperBound: number
  maxOutputTokens: number
  /** input 上界 + max output */
  tokens: number
  cny: number
  /** 0 = 首次派发；>0 = 重试/重连 */
  attempt: number
  retryOf?: string
}

/** 一次 games 预留（open 状态） */
export interface OpenGamesReservation {
  kind: "games"
  id: string
  pid: number
  at: string
  count: number
  reason?: string
}

export type OpenBudgetReservation = OpenCallReservation | OpenGamesReservation

/** 台账里保留的最近事件（诊断用；上限 20 条） */
export interface BudgetLedgerEvent {
  at: string
  kind: "failure" | "discard" | "stale" | "refused" | "model-mismatch"
  reason: string
  reservationId?: string
  /** 请求侧 model（授权用的那个） */
  model?: string
  /** 响应里报告的 model（可能与请求 alias 不同） */
  responseModel?: string | null
  tokens?: number
  cny?: number
}

export type CallFailureStage = "dispatch" | "http" | "stream-read" | "json-read" | "stale"

/** One terminal transport receipt, never a chat message, response body or raw exception. */
export interface BudgetCallTranscript {
  reservationId: string
  attempt: number
  retryOf?: string
  model: string
  outcome: "settled" | "failed" | "discarded"
  failureStage?: CallFailureStage
  modelAccepted?: boolean
  usage?: ReturnType<typeof transcriptUsage>
}

/** 台账状态（`ledger.json` 的根对象） */
export interface BudgetLedgerState {
  version: 1
  createdAt: string
  updatedAt: string
  config: BudgetConfig
  totals: BudgetTotals
  open: OpenBudgetReservation[]
  callTranscripts: BudgetCallTranscript[]
  recent: BudgetLedgerEvent[]
}

export interface BudgetCommitted {
  calls: number
  tokens: number
  cny: number
  games: number
}

export interface BudgetRemaining {
  calls: number | null
  tokens: number | null
  cny: number | null
  games: number | null
}

export interface BudgetSnapshot {
  dir: string
  config: BudgetConfig
  totals: BudgetTotals
  openCalls: number
  openCallTokens: number
  openCallCny: number
  openGames: number
  committed: BudgetCommitted
  remaining: BudgetRemaining
  updatedAt: string
  recent: BudgetLedgerEvent[]
}

/** 预留被拒绝的原因（调用方在**发请求前**中止） */
export type BudgetRefusalReason =
  | "invalid-request"
  | "call-limit"
  | "token-limit"
  | "cny-limit"
  | "games-limit"
  | "model-not-allowed"
  | "endpoint-not-allowed"
  | "endpoint-insecure"
  | "pricing-missing"

export interface BudgetReserveRefusal {
  ok: false
  reason: BudgetRefusalReason
  detail: string
  committed: BudgetCommitted
  requested: { calls?: number; tokens?: number; cny?: number; games?: number }
  limits: { maxCalls: number | null; maxTokens: number | null; maxCny: number | null; maxGames: number | null }
}

export interface BudgetReservation {
  ok: true
  reservationId: string
  tokens: number
  cny: number
  calls: number
  committed: BudgetCommitted
  remaining: BudgetRemaining
}

/** 一次 call 预留请求 */
export interface BudgetCallRequest {
  model: string
  /** 请求端点（base URL 或完整 URL；只取 host 做白名单判定） */
  endpoint: string
  /** 显式 input token 上界（给了就不用下面的估计） */
  inputTokensUpperBound?: number
  /** 请求正文（system + messages 的纯文本）；用于估计 input token 上界 */
  inputText?: string
  /** 按消息给出请求正文（推荐：framing 余量按消息条数计，比拼接后单串更保守） */
  inputMessages?: readonly string[]
  /** 本次请求的输出上限（与实发 `max_tokens` / `max_completion_tokens` 同值） */
  maxOutputTokens: number
  /** 0 = 首次派发；>0 = 重试/流式重连（计入 callsRetried） */
  attempt?: number
  retryOf?: string
}

export interface BudgetGamesRequest {
  count: number
  reason?: string
}

/** 响应模型不可采纳的原因 */
export type BudgetModelRejectionReason = "model-not-authorized" | "model-unverifiable"

/** 需要给编排器/日志的结算回执 */
export interface BudgetSettlement {
  reservationId: string
  outcome: "settled" | "failed" | "discarded" | "released"
  usageKnown: boolean
  chargedTokens: number
  chargedCny: number
  committed: BudgetCommitted
  remaining: BudgetRemaining
  /** 响应里报告的 model（streaming / JSON 根字段；没有则 null） */
  responseModel?: string | null
  /** false = 响应模型未授权 / 不可验证，调用方**不得采纳**这次结果 */
  modelAccepted?: boolean
  modelRejection?: { reason: BudgetModelRejectionReason; detail: string }
}

/** 从 API usage 归一化出的 token 用量 */
export interface BudgetUsage {
  inputTokens?: number
  outputTokens?: number
}

function nowIso(): string {
  return new Date().toISOString()
}

function errnoOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function positiveIntOrNull(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`[v3-budget] ${name} must be a positive integer (got ${JSON.stringify(value)})`)
  }
  return value
}

function finiteNonNegativeOrNull(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`[v3-budget] ${name} must be a finite non-negative number (got ${JSON.stringify(value)})`)
  }
  return value
}

/** 解析后的端点（`host` 已小写；`secure` 只在「协议 https + 无 userinfo + 默认端口」时成立） */
export interface ParsedBudgetEndpoint {
  readonly url: URL
  readonly host: string
  readonly secure: boolean
  /** 不安全的具体原因（`secure === false` 时给日志/拒绝文案用） */
  readonly insecureReason: string | null
}

/**
 * 解析端点并判定「是否可作为真金白银的出口」。
 *
 * 安全判据（当运行配置了端点白名单或人民币上限时**强制**，见 `reserveCall`）：
 * - 必须 `https:`（`http:` / 其它协议 ⇒ 明文或非预期通道）；
 * - 禁止 userinfo（`https://user:pass@host/...`：真实请求目标可能与白名单 host 不同）；
 * - 禁止非默认端口（`https://host:8443`：白名单只按 host 匹配，端口可把请求引到别处）。
 *
 * `secure` 独立于白名单计算：未配置白名单/金额上限时允许 http（本地网关调试），
 * 一旦配置就只放行 `secure` 端点。
 */
export function parseBudgetEndpoint(endpoint: string): ParsedBudgetEndpoint {
  const raw = endpoint.trim()
  if (raw === "") throw new Error("[v3-budget] endpoint must not be empty")
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`
  const url = new URL(withScheme)
  const host = url.host.toLowerCase()
  let insecureReason: string | null = null
  if (url.protocol !== "https:") insecureReason = `scheme ${url.protocol} is not https`
  else if (url.username !== "" || url.password !== "") insecureReason = "endpoint carries userinfo (credentials in the URL can redirect the request to another origin)"
  else if (url.port !== "") insecureReason = `non-default port ${url.port} (whitelists match host only, so a port change can point at another service)`
  return { url, host, secure: insecureReason === null, insecureReason }
}

/** 端点 host（用于白名单；未写协议时按 https 解析） */
export function endpointHostOf(endpoint: string): string {
  return parseBudgetEndpoint(endpoint).host
}

function normalizeHostEntry(entry: string): string {
  return entry
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/\/.*$/, "")
}

function resolveConfig(input: BudgetConfigInput): BudgetConfig {
  const allowedModels = (input.allowedModels ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "")
  const allowedResponseModels = (input.allowedResponseModels ?? []).map((entry) => entry.trim()).filter((entry) => entry !== "")
  const allowedEndpointHosts = (input.allowedEndpointHosts ?? []).map(normalizeHostEntry).filter((entry) => entry !== "")
  const pricing: Record<string, BudgetPricing> = {}
  for (const [model, value] of Object.entries(input.pricing ?? {})) {
    if (!isRecord(value)) throw new Error(`[v3-budget] pricing for ${JSON.stringify(model)} must be an object`)
    const inputCnyPerMillionTokens = finiteNonNegativeOrNull(value.inputCnyPerMillionTokens, `pricing[${model}].inputCnyPerMillionTokens`)
    const outputCnyPerMillionTokens = finiteNonNegativeOrNull(value.outputCnyPerMillionTokens, `pricing[${model}].outputCnyPerMillionTokens`)
    if (inputCnyPerMillionTokens === null || outputCnyPerMillionTokens === null) {
      throw new Error(`[v3-budget] pricing for ${JSON.stringify(model)} needs both inputCnyPerMillionTokens and outputCnyPerMillionTokens`)
    }
    const cachedInputCnyPerMillionTokens = value.cachedInputCnyPerMillionTokens === undefined
      ? undefined
      : finiteNonNegativeOrNull(value.cachedInputCnyPerMillionTokens, `pricing[${model}].cachedInputCnyPerMillionTokens`)
    if (cachedInputCnyPerMillionTokens === null) {
      throw new Error(`[v3-budget] pricing for ${JSON.stringify(model)} needs a finite non-negative cachedInputCnyPerMillionTokens when configured`)
    }
    if (cachedInputCnyPerMillionTokens !== undefined && cachedInputCnyPerMillionTokens > inputCnyPerMillionTokens) {
      throw new Error(`[v3-budget] pricing for ${JSON.stringify(model)} requires cachedInputCnyPerMillionTokens <= inputCnyPerMillionTokens`)
    }
    pricing[model] = {
      inputCnyPerMillionTokens,
      outputCnyPerMillionTokens,
      ...(cachedInputCnyPerMillionTokens !== undefined ? { cachedInputCnyPerMillionTokens } : {}),
    }
  }
  const inputTokensPerChar = finiteNonNegativeOrNull(input.inputTokensPerChar, "inputTokensPerChar")
  const inputTokensPerByte = finiteNonNegativeOrNull(input.inputTokensPerByte, "inputTokensPerByte")
  if (inputTokensPerByte !== null && inputTokensPerByte < 1) {
    throw new Error(`[v3-budget] inputTokensPerByte must be >= 1 (a value below 1 would under-estimate the input upper bound; got ${inputTokensPerByte})`)
  }
  const chatFramingTokens = finiteNonNegativeOrNull(input.chatFramingTokens, "chatFramingTokens")
  const framingTokensPerMessage = finiteNonNegativeOrNull(input.framingTokensPerMessage, "framingTokensPerMessage")
  const minInputTokens = positiveIntOrNull(input.minInputTokens, "minInputTokens")
  const lockTimeoutMs = positiveIntOrNull(input.lockTimeoutMs, "lockTimeoutMs")
  const staleLockMs = positiveIntOrNull(input.staleLockMs, "staleLockMs")
  const staleReservationMs = positiveIntOrNull(input.staleReservationMs, "staleReservationMs")
  return {
    maxCalls: positiveIntOrNull(input.maxCalls, "maxCalls"),
    maxTokens: positiveIntOrNull(input.maxTokens, "maxTokens"),
    maxCny: finiteNonNegativeOrNull(input.maxCny, "maxCny"),
    maxGames: positiveIntOrNull(input.maxGames, "maxGames"),
    allowedModels,
    allowedResponseModels,
    allowedEndpointHosts,
    pricing,
    inputTokensPerByte: inputTokensPerByte ?? DEFAULT_INPUT_TOKENS_PER_BYTE,
    inputTokensPerChar: inputTokensPerChar ?? 0,
    chatFramingTokens: chatFramingTokens ?? DEFAULT_CHAT_FRAMING_TOKENS,
    framingTokensPerMessage: framingTokensPerMessage ?? DEFAULT_FRAMING_TOKENS_PER_MESSAGE,
    minInputTokens: minInputTokens ?? 8,
    lockTimeoutMs: lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
    staleLockMs: staleLockMs ?? DEFAULT_STALE_LOCK_MS,
    staleReservationMs: staleReservationMs ?? DEFAULT_STALE_RESERVATION_MS,
  }
}

/** 初始化试图**放宽**授权（提高/取消上限、扩大白名单、新增或调低单价）时抛出 */
export class BudgetConfigWideningError extends Error {
  readonly violations: string[]

  constructor(violations: string[]) {
    super(`[v3-budget] re-init may only tighten the authorization, but the new config widens it: ${violations.join("; ")}`)
    this.name = "BudgetConfigWideningError"
    this.violations = violations
  }
}

/**
 * 硬上限的「只紧不松」判据（重复 `init` 复用同一目录时强制）：
 * - 四个 cap：只能调小或从「无上限」收紧为有限值；调大或取消 ⇒ 拒绝；
 * - 两个白名单：新集合必须是旧集合的**子集**（旧为空 = 不限制 = 全集）；
 * - 单价：不允许新增模型单价（会放开原先因缺单价被拒的模型），已有单价只允许**调高**
 *   （按更高价计入 = 更保守）；
 * - input 上界系数与 framing 余量：只允许调高（调低会低估预算）。
 *
 * 需要换一套新授权（例如新模型/新价格/更大预算）⇒ 用 `reset: true` 归档旧台账另起一本。
 */
function assertTighteningOnly(previous: BudgetConfig, next: BudgetConfig): void {
  const violations: string[] = []
  const cap = (name: string, before: number | null, after: number | null): void => {
    if (after === null) {
      if (before !== null) violations.push(`${name}: cannot remove the cap (${before} -> unlimited)`)
      return
    }
    if (before !== null && after > before) violations.push(`${name}: cannot raise the cap (${before} -> ${after})`)
  }
  cap("maxCalls", previous.maxCalls, next.maxCalls)
  cap("maxTokens", previous.maxTokens, next.maxTokens)
  cap("maxCny", previous.maxCny, next.maxCny)
  cap("maxGames", previous.maxGames, next.maxGames)

  const subset = (name: string, before: readonly string[], after: readonly string[]): void => {
    if (before.length === 0) return // 旧配置不限制白名单 ⇒ 收紧为任意子集都合法
    const allowed = new Set(before.map((entry) => entry.toLowerCase()))
    const widened = after.filter((entry) => !allowed.has(entry.toLowerCase()))
    if (widened.length > 0) violations.push(`${name}: cannot add ${widened.join(", ")} (only removal/shrinking is allowed)`)
  }
  subset("allowedModels", previous.allowedModels, next.allowedModels)
  subset("allowedResponseModels", previous.allowedResponseModels, next.allowedResponseModels)
  subset("allowedEndpointHosts", previous.allowedEndpointHosts, next.allowedEndpointHosts)

  for (const [model, pricing] of Object.entries(next.pricing)) {
    const before = pricingFor(previous, model)
    if (before === undefined) {
      violations.push(`pricing: cannot add pricing for ${JSON.stringify(model)} (a fresh authorization needs reset: true)`)
      continue
    }
    if (pricing.inputCnyPerMillionTokens < before.inputCnyPerMillionTokens) {
      violations.push(`pricing[${JSON.stringify(model)}].inputCnyPerMillionTokens: cannot lower the price (${before.inputCnyPerMillionTokens} -> ${pricing.inputCnyPerMillionTokens})`)
    }
    if (pricing.outputCnyPerMillionTokens < before.outputCnyPerMillionTokens) {
      violations.push(`pricing[${JSON.stringify(model)}].outputCnyPerMillionTokens: cannot lower the price (${before.outputCnyPerMillionTokens} -> ${pricing.outputCnyPerMillionTokens})`)
    }
    const beforeCached = before.cachedInputCnyPerMillionTokens ?? before.inputCnyPerMillionTokens
    const nextCached = pricing.cachedInputCnyPerMillionTokens ?? pricing.inputCnyPerMillionTokens
    if (nextCached < beforeCached) {
      violations.push(`pricing[${JSON.stringify(model)}].cachedInputCnyPerMillionTokens: cannot lower the price (${beforeCached} -> ${nextCached})`)
    }
  }

  const knob = (name: string, before: number, after: number): void => {
    if (after < before) violations.push(`${name}: cannot lower the conservative bound (${before} -> ${after})`)
  }
  knob("inputTokensPerByte", previous.inputTokensPerByte, next.inputTokensPerByte)
  knob("inputTokensPerChar", previous.inputTokensPerChar, next.inputTokensPerChar)
  knob("chatFramingTokens", previous.chatFramingTokens, next.chatFramingTokens)
  knob("framingTokensPerMessage", previous.framingTokensPerMessage, next.framingTokensPerMessage)
  knob("minInputTokens", previous.minInputTokens, next.minInputTokens)

  if (violations.length > 0) throw new BudgetConfigWideningError(violations)
}

/**
 * input token 的**预算上界**（不是精确分词）：`max(minInputTokens, UTF-8 bytes × 系数) + framing`。
 *
 * 为什么用 **UTF-8 字节数**而不是 `String.length`：`length` 是 UTF-16 code unit 数，中文 1 字
 * = 1 unit 但 3 字节、emoji 1 个 = 2 units 但 4 字节；若按 unit 计，中文/emoji 密集的提示词会
 * 被**低估**。任何 BPE 分词器的 token 数都 ≥1 byte/token，故 byte 数是硬上界。
 *
 * framing 余量显式计入（固定 64 + 每消息 16，可配）：role 标记、分隔符与模板本身也占 token。
 * 多留的额度会在结算时按真实 usage 退还。
 */
export function estimateInputTokensUpperBound(
  input: string | readonly string[],
  config: {
    inputTokensPerByte?: number
    inputTokensPerChar?: number
    chatFramingTokens?: number
    framingTokensPerMessage?: number
    minInputTokens?: number
  } = {},
): number {
  const encoder = new TextEncoder()
  const messages = typeof input === "string" ? [input] : input
  const bytes = messages.reduce((sum, message) => sum + encoder.encode(message).length, 0)
  const units = messages.reduce((sum, message) => sum + message.length, 0)
  const perByte = config.inputTokensPerByte ?? 1
  const perChar = config.inputTokensPerChar ?? 0
  const framing = (config.chatFramingTokens ?? 64) + (config.framingTokensPerMessage ?? 16) * messages.length
  const fromBytes = Math.ceil(bytes * perByte)
  const fromUnits = perChar > 0 ? Math.ceil(units * perChar) : 0
  // input 自身取 max(下限, 字节/字符上界)，framing 作为**额外**开销叠加（role/分隔符也占 token）
  return Math.max(config.minInputTokens ?? 8, Math.max(fromBytes, fromUnits)) + framing
}

function tokenCountOf(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

/** 从 OpenAI 兼容 usage（`prompt_tokens`/`completion_tokens` 或 `input_tokens`/`output_tokens`）取真实用量 */
export function usageFromApi(raw: unknown): BudgetUsage | null {
  if (!isRecord(raw)) return null
  const inputTokens = tokenCountOf(raw.prompt_tokens) ?? tokenCountOf(raw.input_tokens)
  const outputTokens = tokenCountOf(raw.completion_tokens) ?? tokenCountOf(raw.output_tokens)
  if (inputTokens === undefined && outputTokens === undefined) return null
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  }
}

function usageIsComplete(usage: BudgetUsage | null): usage is { inputTokens: number; outputTokens: number } {
  return usage !== null && usage.inputTokens !== undefined && usage.outputTokens !== undefined
}

/** Copy only observed, nonnegative integer usage counters; never copy arbitrary provider metadata. */
export function transcriptUsage(raw: unknown) {
  if (!isRecord(raw)) return undefined
  const counters = (source: Record<string, unknown>, keys: readonly string[]): Record<string, number> => {
    const result: Record<string, number> = {}
    for (const key of keys) {
      const n = source[key]
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) result[key] = n
    }
    return result
  }
  const usage: Record<string, number | Record<string, number>> = counters(raw, ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens", "total_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens", "reasoning_tokens", "cached_tokens"])
  for (const [key, field] of [["prompt_tokens_details", "cached_tokens"], ["input_tokens_details", "cached_tokens"], ["completion_tokens_details", "reasoning_tokens"], ["output_tokens_details", "reasoning_tokens"]] as const) {
    const nested = raw[key]
    if (isRecord(nested)) {
      const detail = counters(nested, [field])
      if (Object.keys(detail).length > 0) usage[key] = detail
    }
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function recordCall(state: BudgetLedgerState, entry: OpenCallReservation, outcome: BudgetCallTranscript["outcome"], details: Pick<BudgetCallTranscript, "failureStage" | "modelAccepted" | "usage"> = {}) {
  state.callTranscripts.push({ reservationId: entry.id, attempt: entry.attempt, ...(entry.retryOf === undefined ? {} : { retryOf: entry.retryOf }), model: entry.model, outcome, ...details })
}

function roundCny(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

function cnyOf(pricing: BudgetPricing | undefined, inputTokens: number, outputTokens: number): number {
  if (pricing === undefined) return 0
  return roundCny((inputTokens * pricing.inputCnyPerMillionTokens + outputTokens * pricing.outputCnyPerMillionTokens) / 1_000_000)
}

/** 仅接受明确且与总输入自洽的缓存分拆；其余情况一律按未缓存输入结算。 */
function cachedInputSplitOf(rawUsage: unknown, inputTokens: number): { cached: number; uncached: number } | null {
  if (!isRecord(rawUsage)) return null
  const hit = tokenCountOf(rawUsage.prompt_cache_hit_tokens)
  const miss = tokenCountOf(rawUsage.prompt_cache_miss_tokens)
  if (hit !== undefined && miss !== undefined && hit + miss === inputTokens) {
    return { cached: hit, uncached: miss }
  }
  const details = rawUsage.prompt_tokens_details
  if (isRecord(details)) {
    const cached = tokenCountOf(details.cached_tokens)
    if (cached !== undefined && cached <= inputTokens) return { cached, uncached: inputTokens - cached }
  }
  return null
}

/** 实际 usage 结算可以应用已核实的缓存单价；预留仍只调用上方的 cnyOf。 */
function cnyOfActualUsage(pricing: BudgetPricing | undefined, rawUsage: unknown, inputTokens: number, outputTokens: number): number {
  if (pricing?.cachedInputCnyPerMillionTokens === undefined) return cnyOf(pricing, inputTokens, outputTokens)
  const split = cachedInputSplitOf(rawUsage, inputTokens)
  if (split === null) return cnyOf(pricing, inputTokens, outputTokens)
  return roundCny((
    split.uncached * pricing.inputCnyPerMillionTokens
    + split.cached * pricing.cachedInputCnyPerMillionTokens
    + outputTokens * pricing.outputCnyPerMillionTokens
  ) / 1_000_000)
}

function pricingFor(config: BudgetConfig, model: string): BudgetPricing | undefined {
  if (config.pricing[model] !== undefined) return config.pricing[model]
  const lower = model.toLowerCase()
  for (const [key, value] of Object.entries(config.pricing)) {
    if (key.toLowerCase() === lower) return value
  }
  return undefined
}

function isModelAllowed(config: BudgetConfig, model: string): boolean {
  if (config.allowedModels.length === 0) return true
  const lower = model.toLowerCase()
  return config.allowedModels.some((entry) => entry.toLowerCase() === lower)
}

/**
 * 响应模型授权判定（**付费隔离**的唯一判据）：
 *
 * - `allowedModels` 为空 ⇒ 不限制（legacy / 无白名单，完全兼容）；
 * - 响应**带 model** ⇒ 必须命中 `allowedModels` 或 `allowedResponseModels`（大小写不敏感）；
 *   官方响应常把 alias 展开成带版本号的正式名，这层别名集合就是给人显式授权的口子；
 * - 响应**不带 model** ⇒ 只有配置了计费硬限（`maxCny`）时才拒绝（`model-unverifiable`）：
 *   钱一旦授权，就无法证明账单落在授权模型上，**宁可明确停**也不白花；
 *   没有计费硬限时保持旧行为（不为缺失的 model 报错）。
 */
function authorizeResponseModel(
  config: BudgetConfig,
  responseModel: string | null | undefined,
): { ok: true } | { ok: false; reason: BudgetModelRejectionReason; detail: string } {
  if (config.allowedModels.length === 0) return { ok: true }
  const reported = typeof responseModel === "string" ? responseModel.trim() : ""
  if (reported === "") {
    if (config.maxCny !== null) {
      return {
        ok: false,
        reason: "model-unverifiable",
        detail: `the response reports no model and a CNY cap is configured, so the billed model cannot be verified; refusing instead of retrying (a retry may silently route to another model and cost money)`,
      }
    }
    return { ok: true }
  }
  const accepted = new Set([...config.allowedModels, ...config.allowedResponseModels].map((entry) => entry.toLowerCase()))
  if (accepted.has(reported.toLowerCase())) return { ok: true }
  return {
    ok: false,
    reason: "model-not-authorized",
    detail: `response model ${JSON.stringify(reported)} is not authorized (allowedModels: ${config.allowedModels.join(", ")}${config.allowedResponseModels.length > 0 ? `; allowedResponseModels: ${config.allowedResponseModels.join(", ")}` : ""}); refusing to adopt the result`,
  }
}

function isEndpointAllowed(config: BudgetConfig, host: string): boolean {
  if (config.allowedEndpointHosts.length === 0) return true
  const hostname = host.replace(/:\d+$/, "")
  return config.allowedEndpointHosts.includes(host) || config.allowedEndpointHosts.includes(hostname)
}

function asCount(value: unknown, name: string): number {
  if (value === undefined) return 0
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`[v3-budget] ledger field ${name} is invalid (got ${JSON.stringify(value)})`)
  }
  return value
}

function emptyTotals(): BudgetTotals {
  return {
    callsReserved: 0,
    callsSettled: 0,
    callsFailed: 0,
    callsDiscarded: 0,
    callsRetried: 0,
    callsModelMismatch: 0,
    callsModelUnverifiable: 0,
    usageMissing: 0,
    tokensSettled: 0,
    tokensUpperBound: 0,
    cnySpent: 0,
    cnyUpperBound: 0,
    gamesReserved: 0,
    gamesSettled: 0,
    gamesReleased: 0,
  }
}

function openOf(state: BudgetLedgerState): { calls: number; tokens: number; cny: number; games: number } {
  let calls = 0
  let tokens = 0
  let cny = 0
  let games = 0
  for (const entry of state.open) {
    if (entry.kind === "call") {
      calls++
      tokens += entry.tokens
      cny += entry.cny
    } else {
      games += entry.count
    }
  }
  return { calls, tokens, cny: roundCny(cny), games }
}

function committedOf(state: BudgetLedgerState): BudgetCommitted {
  const open = openOf(state)
  return {
    calls: state.totals.callsSettled + state.totals.callsFailed + state.totals.callsDiscarded + open.calls,
    tokens: state.totals.tokensSettled + state.totals.tokensUpperBound + open.tokens,
    cny: roundCny(state.totals.cnySpent + state.totals.cnyUpperBound + open.cny),
    games: state.totals.gamesSettled + open.games,
  }
}

function remainingOf(config: BudgetConfig, committed: BudgetCommitted): BudgetRemaining {
  return {
    calls: config.maxCalls === null ? null : Math.max(0, config.maxCalls - committed.calls),
    tokens: config.maxTokens === null ? null : Math.max(0, config.maxTokens - committed.tokens),
    cny: config.maxCny === null ? null : roundCny(Math.max(0, config.maxCny - committed.cny)),
    games: config.maxGames === null ? null : Math.max(0, config.maxGames - committed.games),
  }
}

function limitsOf(config: BudgetConfig): BudgetReserveRefusal["limits"] {
  return { maxCalls: config.maxCalls, maxTokens: config.maxTokens, maxCny: config.maxCny, maxGames: config.maxGames }
}

function snapshotOf(dir: string, state: BudgetLedgerState): BudgetSnapshot {
  const opened = openOf(state)
  const committed = committedOf(state)
  return {
    dir,
    config: state.config,
    totals: state.totals,
    openCalls: opened.calls,
    openCallTokens: opened.tokens,
    openCallCny: opened.cny,
    openGames: opened.games,
    committed,
    remaining: remainingOf(state.config, committed),
    updatedAt: state.updatedAt,
    recent: state.recent,
  }
}

function pushEvent(state: BudgetLedgerState, event: BudgetLedgerEvent): void {
  state.recent.push(event)
  if (state.recent.length > MAX_RECENT_EVENTS) state.recent.splice(0, state.recent.length - MAX_RECENT_EVENTS)
}

function validateOpenEntry(raw: unknown): OpenBudgetReservation {
  if (!isRecord(raw)) throw new Error("[v3-budget] ledger open entry is not an object")
  const kind = raw.kind
  if (kind !== "call" && kind !== "games") throw new Error(`[v3-budget] ledger open entry has invalid kind ${JSON.stringify(kind)}`)
  const id = raw.id
  if (typeof id !== "string" || id === "") throw new Error("[v3-budget] ledger open entry has no id")
  const at = raw.at
  if (typeof at !== "string") throw new Error("[v3-budget] ledger open entry has no timestamp")
  const pid = typeof raw.pid === "number" ? raw.pid : 0
  if (kind === "call") {
    if (typeof raw.model !== "string") throw new Error("[v3-budget] ledger call reservation has no model")
    if (typeof raw.endpointHost !== "string") throw new Error("[v3-budget] ledger call reservation has no endpointHost")
    return {
      kind: "call",
      id,
      pid,
      at,
      model: raw.model,
      endpointHost: raw.endpointHost,
      inputTokensUpperBound: asCount(raw.inputTokensUpperBound, "open.inputTokensUpperBound"),
      maxOutputTokens: asCount(raw.maxOutputTokens, "open.maxOutputTokens"),
      tokens: asCount(raw.tokens, "open.tokens"),
      cny: asCount(raw.cny, "open.cny"),
      attempt: asCount(raw.attempt, "open.attempt"),
      ...(typeof raw.retryOf === "string" ? { retryOf: raw.retryOf } : {}),
    }
  }
  return {
    kind: "games",
    id,
    pid,
    at,
    count: asCount(raw.count, "open.count"),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  }
}

function validateCallTranscript(row: unknown): BudgetCallTranscript {
  if (!isRecord(row) || typeof row.reservationId !== "string" || !row.reservationId || typeof row.model !== "string" || typeof row.attempt !== "number" || !Number.isSafeInteger(row.attempt) || row.attempt < 0
    || (row.outcome !== "settled" && row.outcome !== "discarded" && row.outcome !== "failed")) throw new Error("[v3-budget] invalid call transcript")
  const stage = row.failureStage
  if (stage !== undefined && stage !== "dispatch" && stage !== "http" && stage !== "stream-read" && stage !== "json-read" && stage !== "stale") throw new Error("[v3-budget] invalid failure stage")
  return { reservationId: row.reservationId, attempt: row.attempt, model: row.model, outcome: row.outcome,
    ...(typeof row.retryOf === "string" ? { retryOf: row.retryOf } : {}), ...(stage === undefined ? {} : { failureStage: stage }),
    ...(typeof row.modelAccepted === "boolean" ? { modelAccepted: row.modelAccepted } : {}), ...(row.usage === undefined ? {} : { usage: transcriptUsage(row.usage) }),
  }
}

function validateState(raw: unknown, dir: string): BudgetLedgerState {
  if (!isRecord(raw)) throw new Error(`[v3-budget] ledger at ${dir} is not a JSON object`)
  if (raw.version !== 1) throw new Error(`[v3-budget] ledger at ${dir} has unsupported version ${JSON.stringify(raw.version)} (expected 1)`)
  if (!isRecord(raw.config)) throw new Error(`[v3-budget] ledger at ${dir} has no config`)
  if (!isRecord(raw.totals)) throw new Error(`[v3-budget] ledger at ${dir} has no totals`)
  if (!Array.isArray(raw.open)) throw new Error(`[v3-budget] ledger at ${dir} has no open array`)
  if (raw.callTranscripts !== undefined && !Array.isArray(raw.callTranscripts)) throw new Error(`[v3-budget] invalid callTranscripts at ${dir}`)
  const config = resolveConfig(raw.config as unknown as BudgetConfigInput)
  const totalsRaw = raw.totals
  const totals: BudgetTotals = {
    callsReserved: asCount(totalsRaw.callsReserved, "totals.callsReserved"),
    callsSettled: asCount(totalsRaw.callsSettled, "totals.callsSettled"),
    callsFailed: asCount(totalsRaw.callsFailed, "totals.callsFailed"),
    callsDiscarded: asCount(totalsRaw.callsDiscarded, "totals.callsDiscarded"),
    callsRetried: asCount(totalsRaw.callsRetried, "totals.callsRetried"),
    callsModelMismatch: asCount(totalsRaw.callsModelMismatch, "totals.callsModelMismatch"),
    callsModelUnverifiable: asCount(totalsRaw.callsModelUnverifiable, "totals.callsModelUnverifiable"),
    usageMissing: asCount(totalsRaw.usageMissing, "totals.usageMissing"),
    tokensSettled: asCount(totalsRaw.tokensSettled, "totals.tokensSettled"),
    tokensUpperBound: asCount(totalsRaw.tokensUpperBound, "totals.tokensUpperBound"),
    cnySpent: asCount(totalsRaw.cnySpent, "totals.cnySpent"),
    cnyUpperBound: asCount(totalsRaw.cnyUpperBound, "totals.cnyUpperBound"),
    gamesReserved: asCount(totalsRaw.gamesReserved, "totals.gamesReserved"),
    gamesSettled: asCount(totalsRaw.gamesSettled, "totals.gamesSettled"),
    gamesReleased: asCount(totalsRaw.gamesReleased, "totals.gamesReleased"),
  }
  const recent = Array.isArray(raw.recent) ? raw.recent.filter(isRecord).map((entry): BudgetLedgerEvent => ({
    at: typeof entry.at === "string" ? entry.at : nowIso(),
    kind: entry.kind === "failure" || entry.kind === "discard" || entry.kind === "stale" || entry.kind === "refused" || entry.kind === "model-mismatch" ? entry.kind : "failure",
    reason: typeof entry.reason === "string" ? entry.reason : "",
    ...(typeof entry.reservationId === "string" ? { reservationId: entry.reservationId } : {}),
    ...(typeof entry.model === "string" ? { model: entry.model } : {}),
    ...(typeof entry.responseModel === "string" ? { responseModel: entry.responseModel } : {}),
    ...(typeof entry.tokens === "number" ? { tokens: entry.tokens } : {}),
    ...(typeof entry.cny === "number" ? { cny: entry.cny } : {}),
  })) : []
  return {
    version: 1,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : nowIso(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : nowIso(),
    config,
    totals,
    open: raw.open.map(validateOpenEntry),
    // Old ledgers lack per-call evidence: never invent historical rows from totals.
    callTranscripts: (raw.callTranscripts ?? []).map(validateCallTranscript),
    recent,
  }
}

async function readState(dir: string): Promise<BudgetLedgerState | null> {
  let raw: string
  try {
    raw = await readFile(join(dir, BUDGET_LEDGER_FILENAME), "utf-8")
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return null
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (error) {
    throw new Error(`[v3-budget] ledger at ${join(dir, BUDGET_LEDGER_FILENAME)} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return validateState(parsed, dir)
}

async function readStateRequired(dir: string): Promise<BudgetLedgerState> {
  const state = await readState(dir)
  if (state === null) {
    throw new Error(`[v3-budget] ledger not initialized at ${dir}: call BudgetLedger.init({ dir, ...limits }) from the orchestrator before any V3 process spends (or unset ${V3_BUDGET_DIR_ENV})`)
  }
  return state
}

async function writeState(dir: string, state: BudgetLedgerState): Promise<void> {
  state.updatedAt = nowIso()
  const target = join(dir, BUDGET_LEDGER_FILENAME)
  const tmp = join(dir, `.ledger.${process.pid}.${randomUUID()}.tmp`)
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf-8")
  try {
    // Windows 上目标文件被短暂打开（读者/杀软）会让 replace 返回 EPERM；共享冲突有界重试。
    // **绝不「删旧再改名」**：那会让并发读者看到「台账不存在」而误判为未初始化。
    await withFsRetry(() => rename(tmp, target), { attempts: 10, baseDelayMs: 3 })
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw new Error(
      `[v3-budget] could not atomically replace ${target}: ${error instanceof Error ? error.message : String(error)} `
      + "(the previous ledger is intact; retry the operation)",
    )
  }
}

const IN_PROCESS_TAILS = new Map<string, Promise<unknown>>()

/** 同一进程内按 dir 串行（跨进程串行由目录锁负责） */
function serializeInProcess<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = IN_PROCESS_TAILS.get(key) ?? Promise.resolve()
  const next = previous.then(run, run)
  IN_PROCESS_TAILS.set(key, next.then(() => undefined, () => undefined))
  return next
}

interface LockPolicy {
  lockTimeoutMs: number
  staleLockMs: number
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function lockPolicyOf(dir: string): Promise<LockPolicy> {
  try {
    const state = await readState(dir)
    if (state === null) return { lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS, staleLockMs: DEFAULT_STALE_LOCK_MS }
    return { lockTimeoutMs: state.config.lockTimeoutMs, staleLockMs: state.config.staleLockMs }
  } catch {
    return { lockTimeoutMs: DEFAULT_LOCK_TIMEOUT_MS, staleLockMs: DEFAULT_STALE_LOCK_MS }
  }
}

/** 锁持有者元数据（写在 `${lockDir}/owner.json`；用 `wx` 直接创建，读者最多短暂看到空/半文件） */
interface BudgetLockOwner {
  pid: number
  host: string
  token: string
  startedAt: string
}

const LOCK_OWNER_FILENAME = "owner.json"

/**
 * Windows 上文件/目录被其它进程短暂占用（杀软扫描、索引器、读者刚打开句柄）会返回
 * `EPERM` / `EACCES` / `EBUSY` —— 这是**共享冲突**（可重试），不是确定性失败。
 * 其它错误语义明确（ENOENT / EEXIST / EISDIR …），立即上抛。
 */
const TRANSIENT_FS_ERROR_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"])

/** 对共享冲突做**有界**指数退避重试（绝不无限重试；耗尽后上抛最后一个错误） */
async function withFsRetry<T>(operation: () => Promise<T>, options: { attempts?: number; baseDelayMs?: number } = {}): Promise<T> {
  const attempts = options.attempts ?? 8
  const baseDelayMs = options.baseDelayMs ?? 4
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      const code = errnoOf(error)
      if (code === undefined || !TRANSIENT_FS_ERROR_CODES.has(code)) throw error
      await sleep(baseDelayMs * 2 ** attempt + Math.random() * baseDelayMs)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/**
 * 读锁的持有者。三态是安全关键：
 * - `missing`：owner 文件确实不存在（崩溃于 mkdir 与发布之间）—— 只有这种情况才允许按
 *   `staleLockMs` 判「无主」；
 * - `unreadable`：暂时读不到或半写/非 JSON —— 只能当作**未知持有者**等待，绝不据此回收；
 * - `owner`：完整元数据，按 pid/host 判活。
 */
type LockOwnerLookup =
  | { kind: "owner"; owner: BudgetLockOwner }
  | { kind: "missing" }
  | { kind: "unreadable"; detail: string }

async function readLockOwner(lockDir: string): Promise<LockOwnerLookup> {
  let raw: string
  try {
    raw = await withFsRetry(() => readFile(join(lockDir, LOCK_OWNER_FILENAME), "utf-8"), { attempts: 3, baseDelayMs: 2 })
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return { kind: "missing" }
    return { kind: "unreadable", detail: error instanceof Error ? error.message : String(error) }
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return { kind: "unreadable", detail: "owner metadata is not an object" }
    const { pid, host, token, startedAt } = parsed
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return { kind: "unreadable", detail: "owner metadata has no valid pid" }
    if (typeof host !== "string" || host === "") return { kind: "unreadable", detail: "owner metadata has no host" }
    if (typeof token !== "string" || token === "") return { kind: "unreadable", detail: "owner metadata has no token" }
    return { kind: "owner", owner: { pid, host, token, startedAt: typeof startedAt === "string" ? startedAt : "unknown" } }
  } catch {
    // 半写文件 / 非 JSON：当作「读不到」，绝不据此判定可回收
    return { kind: "unreadable", detail: "owner metadata is not valid JSON (possibly mid-write)" }
  }
}

/**
 * 同机 PID 存活探测：`signal 0` 只做权限/存在检查，不发信号。
 * `EPERM` = 进程存在但无权限 ⇒ 视为**存活**（宁可 fail closed 也不拆活锁）。
 */
function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoOf(error) === "EPERM"
  }
}

/**
 * 把目录**原子移走**到自己唯一的名字，再删那个名字。
 *
 * 为什么不能直接 `rm -rf`：校验/判定之后、删除之前，别的进程可能已经重建同名目录
 * （释放或回收的 ABA 竞态），`rm` 会删掉**别人的锁**。`rename` 原子且目标名唯一 ⇒
 * 我们移走的一定是判定过的那一份。
 */
async function moveAwayAndDelete(path: string, label: string): Promise<void> {
  const graveyard = `${path}.${label}.${process.pid}.${randomUUID()}`
  try {
    await withFsRetry(() => rename(path, graveyard))
  } catch (error) {
    if (errnoOf(error) === "ENOENT") return
    throw error
  }
  await withFsRetry(() => rm(graveyard, { recursive: true, force: true }))
}

/** 安全重获：moveAwayAndDelete（rename 原子 ⇒ 两个并发回收者只有一个能赢） */
async function reclaimLock(lockDir: string): Promise<void> {
  await moveAwayAndDelete(lockDir, "reaping")
}

/**
 * 取锁。**绝不按 mtime 强拆活锁**：
 * - 同机持有者且 PID 存活 ⇒ 只等待，超时 **fail closed**（点名持有者），不论锁多旧；
 * - 同机持有者且 PID 已死 ⇒ 安全重获（rename 移走后删除）；
 * - 异机持有者（无法探测 liveness）/ 元数据读不到或半写 ⇒ 只等待，超时 fail closed；
 * - 无 owner 元数据：正常持有者在毫秒级内发布 owner，故只有超过 `staleLockMs` 仍无 owner
 *   才判定为「mkdir 与发布 owner 之间崩溃」，做安全重获。
 *
 * owner 的发布用 `open(..., "wx")` **直接创建**（不再 rename 覆盖）：Windows 上
 * 「rename 覆盖已存在文件」会因共享冲突返回 EPERM（父实测 `.owner.*.tmp -> owner.json`）；
 * `wx` 是单次 O_CREAT|O_EXCL，没有覆盖目标，天然避开该竞态。发布失败（含重试耗尽）时
 * **绝不假装持锁**：把这把锁安全移走，再把错误上抛。
 */
async function acquireLock(lockDir: string, policy: LockPolicy): Promise<string> {
  const host = hostname()
  const deadline = Date.now() + policy.lockTimeoutMs
  for (let attempt = 0; ; attempt++) {
    let created = false
    try {
      // mkdir 原子：并发下只有一个进程成功；EPERM 只可能是杀软/索引器短暂占用 ⇒ 有界重试
      await withFsRetry(() => mkdir(lockDir), { attempts: 5 })
      created = true
    } catch (error) {
      const code = errnoOf(error)
      if (code === "ENOENT") {
        throw new Error(`[v3-budget] ledger directory ${lockDir} does not exist: the ledger must be initialized before any process spends`)
      }
      if (code !== "EEXIST") throw error
    }
    if (created) {
      const token = randomUUID()
      const owner: BudgetLockOwner = { pid: process.pid, host, token, startedAt: nowIso() }
      try {
        await withFsRetry(() => writeFile(join(lockDir, LOCK_OWNER_FILENAME), JSON.stringify(owner), { encoding: "utf-8", flag: "wx" }))
      } catch (error) {
        await moveAwayAndDelete(lockDir, "aborted").catch((cleanupError) => {
          console.warn(`[v3-budget] could not clean up lock ${lockDir} after a failed owner publish: ${String(cleanupError)}`)
        })
        throw new Error(
          `[v3-budget] acquired ${lockDir} but could not publish owner metadata (${error instanceof Error ? error.message : String(error)}); `
          + "the lock was removed and the operation was refused (never claim a lock without a published owner)",
        )
      }
      return token
    }
    // EEXIST：看持有者（三态；只有 missing 才允许按 mtime 判无主）
    const lookup = await readLockOwner(lockDir)
    let lastHolder: string
    if (lookup.kind === "owner") {
      const holder = lookup.owner
      lastHolder = `${holder.host}:${holder.pid} (held since ${holder.startedAt})`
      if (holder.host === host && !isProcessAlive(holder.pid)) {
        await reclaimLock(lockDir)
        continue
      }
      // 同机活锁 / 异机（无法探测）⇒ 只等待，超时 fail closed，绝不按 mtime 拆
    } else if (lookup.kind === "missing") {
      const info = await stat(lockDir).catch(() => null)
      if (info !== null && Date.now() - info.mtimeMs > policy.staleLockMs) {
        // 无 owner 且超龄 ⇒ 视为在 mkdir 与发布 owner 之间崩溃；安全重获
        await reclaimLock(lockDir)
        continue
      }
      lastHolder = "unknown holder (no owner metadata yet)"
    } else {
      // 暂时读不到 / 半写：当作未知持有者，只等待 —— 绝不因此判定可回收
      lastHolder = `unreadable owner metadata (${lookup.detail})`
    }
    if (Date.now() > deadline) {
      throw new Error(
        `[v3-budget] timed out after ${policy.lockTimeoutMs}ms waiting for the ledger lock at ${lockDir}; `
        + `holder ${lastHolder}. Refusing to break a possibly-live lock (fail closed).`,
      )
    }
    await sleep(Math.min(20, 2 + attempt) + Math.random() * 5)
  }
}

/**
 * 释放锁：**校验 token → 先重命名移走再删**。
 *
 * 直接 `rm -rf .lock` 有 ABA 竞态：token 校验通过之后、删除之前，其它进程可能已「重获 +
 * 重建」同名锁目录，`rm` 就会删掉**下一把锁**。`rename` 到本进程唯一名字是原子的，
 * 移走后删那个名字，绝不会碰到别人的锁。释放失败只泄漏一把锁（下次 fail closed），
 * 绝不冒险删别人的锁。
 */
async function releaseLock(lockDir: string, token: string): Promise<void> {
  const lookup = await readLockOwner(lockDir)
  if (lookup.kind !== "owner" || lookup.owner.token !== token) {
    console.warn(`[v3-budget] lock at ${lockDir} is no longer owned by this process; leaving it alone`)
    return
  }
  try {
    await moveAwayAndDelete(lockDir, "released")
  } catch (error) {
    console.warn(`[v3-budget] could not remove released lock ${lockDir}: ${String(error)}`)
  }
}

async function withCrossProcessLock<T>(dir: string, policy: LockPolicy, run: () => Promise<T>): Promise<T> {
  const lockDir = join(dir, BUDGET_LOCK_DIRNAME)
  const token = await acquireLock(lockDir, policy)
  try {
    return await run()
  } finally {
    await releaseLock(lockDir, token)
  }
}

async function withDirLock<T>(dir: string, run: () => Promise<T>): Promise<T> {
  return serializeInProcess(dir, async () => {
    const policy = await lockPolicyOf(dir)
    return withCrossProcessLock(dir, policy, run)
  })
}

function createState(config: BudgetConfig): BudgetLedgerState {
  const at = nowIso()
  return { version: 1, createdAt: at, updatedAt: at, config, totals: emptyTotals(), open: [], callTranscripts: [], recent: [] }
}

function refusalOf(state: BudgetLedgerState, reason: BudgetRefusalReason, detail: string, requested: BudgetReserveRefusal["requested"]): BudgetReserveRefusal {
  const committed = committedOf(state)
  return { ok: false, reason, detail, committed, requested, limits: limitsOf(state.config) }
}

function settlementOf(state: BudgetLedgerState, reservationId: string, outcome: BudgetSettlement["outcome"], usageKnown: boolean, chargedTokens: number, chargedCny: number): BudgetSettlement {
  const committed = committedOf(state)
  return {
    reservationId,
    outcome,
    usageKnown,
    chargedTokens,
    chargedCny,
    committed,
    remaining: remainingOf(state.config, committed),
  }
}

function takeOpen(state: BudgetLedgerState, reservationId: string, kind: OpenBudgetReservation["kind"]): OpenBudgetReservation {
  const index = state.open.findIndex((entry) => entry.id === reservationId)
  if (index < 0) throw new Error(`[v3-budget] unknown or already closed reservation ${reservationId}`)
  const entry = state.open[index]
  if (entry.kind !== kind) throw new Error(`[v3-budget] reservation ${reservationId} is a ${entry.kind} reservation, not a ${kind} reservation`)
  state.open.splice(index, 1)
  return entry
}

/**
 * 跨进程预算台账。**所有方法都是 async 且自带锁**：多个进程/多个并发调用可以安全共享同一目录。
 *
 * 典型用法（编排器）：
 * ```ts
 * const ledger = await BudgetLedger.init({ dir, maxCalls: 200, maxTokens: 5_000_000, maxGames: 400 })
 * // 子进程只拿到 GI_V3_BUDGET_DIR=dir；LLM 边界会自己 reserveCall/settleCall
 * ```
 */
export class BudgetLedger {
  readonly dir: string

  private constructor(dir: string) {
    this.dir = dir
  }

  /** 内部：绑定目录（不做 IO；初始化检查推迟到第一次操作，便于编排器先 init 再派生 worker） */
  static bind(dir: string): BudgetLedger {
    return new BudgetLedger(resolve(dir))
  }

  /**
   * 初始化（或更新）台账：目录不存在就建；已有台账**只更新 config，不重置计数**。
   * `reset: true` 时把旧台账改名归档（`ledger.<时间戳>.bak.json`）后从 0 开始。
   */
  static async init(options: { dir: string; reset?: boolean } & BudgetConfigInput): Promise<BudgetLedger> {
    const dir = resolve(options.dir)
    const config = resolveConfig(options)
    await mkdir(dir, { recursive: true })
    const ledger = BudgetLedger.bind(dir)
    await withDirLock(dir, async () => {
      const existing = await readState(dir)
      if (existing !== null && options.reset !== true) {
        // 硬上限：重复 init 只能收紧（提高/取消 cap、扩大白名单、新增或调低单价一律拒绝）
        assertTighteningOnly(existing.config, config)
        existing.config = config
        await writeState(dir, existing)
        return
      }
      if (existing !== null) {
        await rename(join(dir, BUDGET_LEDGER_FILENAME), join(dir, `ledger.${Date.now()}.bak.json`))
      }
      await writeState(dir, createState(config))
    })
    return ledger
  }

  /** 打开已初始化的台账（初始化缺失 ⇒ 明确报错，绝不静默放开额度） */
  static async open(dir: string): Promise<BudgetLedger> {
    const resolved = resolve(dir)
    await readStateRequired(resolved)
    return BudgetLedger.bind(resolved)
  }

  /** 只读快照（不加锁：原子写保证读到的是某个完整版本） */
  async snapshot(): Promise<BudgetSnapshot> {
    const state = await readStateRequired(this.dir)
    return snapshotOf(this.dir, state)
  }

  /** All closed call reservations (not games); terminal metadata is committed with settlement. */
  async readCallTranscripts(): Promise<BudgetCallTranscript[]> {
    return (await readStateRequired(this.dir)).callTranscripts
  }

  /**
   * 只读：判定响应模型是否被授权（不记账）。
   * 调用方应「先判后结算」——不可采纳的响应不能先按成功核销，也不能重试换模。
   */
  async responseModelAuthorization(
    responseModel: string | null | undefined,
  ): Promise<{ ok: true } | { ok: false; reason: BudgetModelRejectionReason; detail: string }> {
    const state = await readStateRequired(this.dir)
    return authorizeResponseModel(state.config, responseModel)
  }

  /**
   * 预留一次 call：`input 上界 + max output` 个 token、对应人民币（有单价时）与一次 call。
   * 任何上限不满足 ⇒ `{ ok: false }`，调用方必须**在发请求之前**中止。
   */
  async reserveCall(request: BudgetCallRequest): Promise<BudgetReservation | BudgetReserveRefusal> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const { config } = state
      const model = typeof request.model === "string" ? request.model.trim() : ""
      if (model === "") return refusalOf(state, "invalid-request", "model must be a non-empty string", {})
      if (typeof request.maxOutputTokens !== "number" || !Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens <= 0) {
        return refusalOf(state, "invalid-request", "maxOutputTokens must be a positive integer", {})
      }
      const explicitUpperBound = request.inputTokensUpperBound
      if (explicitUpperBound !== undefined && (typeof explicitUpperBound !== "number" || !Number.isInteger(explicitUpperBound) || explicitUpperBound <= 0)) {
        return refusalOf(state, "invalid-request", "inputTokensUpperBound must be a positive integer when given", {})
      }
      const inputMessages = request.inputMessages
      if (inputMessages !== undefined && (!Array.isArray(inputMessages) || inputMessages.some((message) => typeof message !== "string"))) {
        return refusalOf(state, "invalid-request", "inputMessages must be an array of strings when given", {})
      }
      if (explicitUpperBound === undefined && typeof request.inputText !== "string" && inputMessages === undefined) {
        return refusalOf(state, "invalid-request", "either inputTokensUpperBound, inputMessages or inputText is required", {})
      }
      let parsedEndpoint: ParsedBudgetEndpoint
      try {
        parsedEndpoint = parseBudgetEndpoint(request.endpoint)
      } catch (error) {
        return refusalOf(state, "invalid-request", `endpoint is not a parseable URL: ${error instanceof Error ? error.message : String(error)}`, {})
      }
      // 「真金白银」模式（配了端点白名单或人民币上限）强制 https / 无 userinfo / 默认端口，
      // 防止请求实际流到白名单之外的端点。
      const strictEndpoint = config.allowedEndpointHosts.length > 0 || config.maxCny !== null
      if (strictEndpoint && !parsedEndpoint.secure) {
        return refusalOf(state, "endpoint-insecure", `${parsedEndpoint.insecureReason ?? "endpoint is not a secure https origin"} (required because an endpoint allow-list or a CNY cap is configured)`, { calls: 1 })
      }
      const host = parsedEndpoint.host
      if (!isModelAllowed(config, model)) {
        return refusalOf(state, "model-not-allowed", `model ${JSON.stringify(model)} is not in allowedModels (${config.allowedModels.join(", ")})`, { calls: 1 })
      }
      if (!isEndpointAllowed(config, host)) {
        return refusalOf(state, "endpoint-not-allowed", `endpoint host ${host} is not in allowedEndpointHosts (${config.allowedEndpointHosts.join(", ")})`, { calls: 1 })
      }
      const inputTokensUpperBound = explicitUpperBound
        ?? estimateInputTokensUpperBound(inputMessages ?? request.inputText ?? "", config)
      const tokens = inputTokensUpperBound + request.maxOutputTokens
      const pricing = pricingFor(config, model)
      if (config.maxCny !== null && pricing === undefined) {
        return refusalOf(state, "pricing-missing", `maxCny is set but no pricing is configured for model ${JSON.stringify(model)}`, { calls: 1, tokens })
      }
      const cny = cnyOf(pricing, inputTokensUpperBound, request.maxOutputTokens)
      const committed = committedOf(state)
      if (config.maxCalls !== null && committed.calls + 1 > config.maxCalls) {
        return refusalOf(state, "call-limit", `call budget exhausted: ${committed.calls}/${config.maxCalls} calls committed (including retries/failures)`, { calls: 1, tokens, cny })
      }
      if (config.maxTokens !== null && committed.tokens + tokens > config.maxTokens) {
        return refusalOf(state, "token-limit", `token budget exhausted: ${committed.tokens}/${config.maxTokens} committed, request needs ${tokens} (${inputTokensUpperBound} input upper bound + ${request.maxOutputTokens} max output)`, { calls: 1, tokens, cny })
      }
      if (config.maxCny !== null && committed.cny + cny > config.maxCny) {
        return refusalOf(state, "cny-limit", `CNY budget exhausted: ${committed.cny}/${config.maxCny} committed, request reserves ${cny}`, { calls: 1, tokens, cny })
      }
      const attempt = Number.isInteger(request.attempt) && (request.attempt ?? 0) > 0 ? request.attempt as number : 0
      const entry: OpenCallReservation = {
        kind: "call",
        id: randomUUID(),
        pid: process.pid,
        at: nowIso(),
        model,
        endpointHost: host,
        inputTokensUpperBound,
        maxOutputTokens: request.maxOutputTokens,
        tokens,
        cny,
        attempt,
        ...(request.retryOf !== undefined ? { retryOf: request.retryOf } : {}),
      }
      state.open.push(entry)
      state.totals.callsReserved++
      if (attempt > 0) state.totals.callsRetried++
      await writeState(this.dir, state)
      const after = committedOf(state)
      return {
        ok: true,
        reservationId: entry.id,
        tokens,
        cny,
        calls: 1,
        committed: after,
        remaining: remainingOf(config, after),
      }
    })
  }

  /**
   * 用真实 usage 核销一次 call：**按实际 token 结算并退还预留差额**。
   *
   * usage 缺失或只有一侧 token ⇒ **保守口径**：把预留上界记成已花（`usageMissing++`），
   * 不退还任何额度 —— 「不知道花了多少」绝不能当成 0。
   */
  async settleCall(reservationId: string, rawUsage: unknown, options: { note?: string; responseModel?: string | null } = {}): Promise<BudgetSettlement> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const entry = takeOpen(state, reservationId, "call")
      if (entry.kind !== "call") throw new Error(`[v3-budget] reservation ${reservationId} is not a call reservation`)
      const usage = usageFromApi(rawUsage)
      const responseModel = typeof options.responseModel === "string" ? options.responseModel : null
      state.totals.callsSettled++
      const authorization = authorizeResponseModel(state.config, options.responseModel)
      recordCall(state, entry, "settled", { modelAccepted: authorization.ok, usage: transcriptUsage(rawUsage) })
      if (!authorization.ok) {
        // 已经派发过：按预留上界**保守计费**（未授权模型的真实单价未知，不能按本模型的
        // 单价低估账单），并单独计数；回执标 modelAccepted=false，调用方必须停止。
        if (authorization.reason === "model-not-authorized") state.totals.callsModelMismatch++
        else state.totals.callsModelUnverifiable++
        state.totals.tokensUpperBound += entry.tokens
        state.totals.cnyUpperBound = roundCny(state.totals.cnyUpperBound + entry.cny)
        pushEvent(state, {
          at: nowIso(),
          kind: "model-mismatch",
          reason: authorization.detail.slice(0, 300),
          reservationId,
          model: entry.model,
          responseModel,
          tokens: entry.tokens,
          cny: entry.cny,
        })
        await writeState(this.dir, state)
        const settlement = settlementOf(state, reservationId, "settled", false, entry.tokens, entry.cny)
        return {
          ...settlement,
          responseModel,
          modelAccepted: false,
          modelRejection: { reason: authorization.reason, detail: authorization.detail },
        }
      }
      if (usageIsComplete(usage)) {
        const pricing = pricingFor(state.config, entry.model)
        const cny = cnyOfActualUsage(pricing, rawUsage, usage.inputTokens, usage.outputTokens)
        state.totals.tokensSettled += usage.inputTokens + usage.outputTokens
        state.totals.cnySpent = roundCny(state.totals.cnySpent + cny)
        await writeState(this.dir, state)
        return { ...settlementOf(state, reservationId, "settled", true, usage.inputTokens + usage.outputTokens, cny), responseModel, modelAccepted: true }
      }
      state.totals.usageMissing++
      state.totals.tokensUpperBound += entry.tokens
      state.totals.cnyUpperBound = roundCny(state.totals.cnyUpperBound + entry.cny)
      if (options.note !== undefined) pushEvent(state, { at: nowIso(), kind: "failure", reason: `usage missing (conservative charge): ${options.note}`, reservationId, model: entry.model, tokens: entry.tokens, cny: entry.cny })
      await writeState(this.dir, state)
      return { ...settlementOf(state, reservationId, "settled", false, entry.tokens, entry.cny), responseModel, modelAccepted: true }
    })
  }

  /**
   * 派发失败（网络错误 / 5xx / 429 重试前的一次尝试 / 流式读失败 / 非法响应体）：
   * 计入 `callsFailed`，token 与人民币**按预留上界保守记入**（超时的请求可能已被计费）。
   */
  async failCall(reservationId: string, reason: string, failureStage?: CallFailureStage): Promise<BudgetSettlement> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const entry = takeOpen(state, reservationId, "call")
      if (entry.kind !== "call") throw new Error(`[v3-budget] reservation ${reservationId} is not a call reservation`)
      state.totals.callsFailed++
      state.totals.tokensUpperBound += entry.tokens
      state.totals.cnyUpperBound = roundCny(state.totals.cnyUpperBound + entry.cny)
      recordCall(state, entry, "failed", { failureStage })
      pushEvent(state, { at: nowIso(), kind: "failure", reason: reason.slice(0, 200), reservationId, model: entry.model, tokens: entry.tokens, cny: entry.cny })
      await writeState(this.dir, state)
      return settlementOf(state, reservationId, "failed", false, entry.tokens, entry.cny)
    })
  }

  /**
   * 响应被丢弃（例如流式读到空正文）：真实 usage 可得就按实际计费，否则按上界保守记入；
   * 计入 `callsDiscarded`（与 settled/failed 分开，便于诊断「花了钱但没用上」）。
   */
  async discardCall(reservationId: string, reason: string, rawUsage?: unknown): Promise<BudgetSettlement> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const entry = takeOpen(state, reservationId, "call")
      if (entry.kind !== "call") throw new Error(`[v3-budget] reservation ${reservationId} is not a call reservation`)
      const usage = usageFromApi(rawUsage)
      state.totals.callsDiscarded++
      recordCall(state, entry, "discarded", { usage: transcriptUsage(rawUsage) })
      let chargedTokens: number
      let chargedCny: number
      let usageKnown: boolean
      if (usageIsComplete(usage)) {
        chargedTokens = usage.inputTokens + usage.outputTokens
        chargedCny = cnyOfActualUsage(pricingFor(state.config, entry.model), rawUsage, usage.inputTokens, usage.outputTokens)
        state.totals.tokensSettled += chargedTokens
        state.totals.cnySpent = roundCny(state.totals.cnySpent + chargedCny)
        usageKnown = true
      } else {
        chargedTokens = entry.tokens
        chargedCny = entry.cny
        state.totals.tokensUpperBound += entry.tokens
        state.totals.cnyUpperBound = roundCny(state.totals.cnyUpperBound + entry.cny)
        usageKnown = false
      }
      pushEvent(state, { at: nowIso(), kind: "discard", reason: reason.slice(0, 200), reservationId, model: entry.model, tokens: chargedTokens, cny: chargedCny })
      await writeState(this.dir, state)
      return settlementOf(state, reservationId, "discarded", usageKnown, chargedTokens, chargedCny)
    })
  }

  /** 预留对局数（games 预算；与 LLM 调用预算共享同一个台账文件） */
  async reserveGames(request: BudgetGamesRequest): Promise<BudgetReservation | BudgetReserveRefusal> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const { config } = state
      if (!Number.isInteger(request.count) || request.count <= 0) {
        return refusalOf(state, "invalid-request", "games count must be a positive integer", {})
      }
      const committed = committedOf(state)
      if (config.maxGames !== null && committed.games + request.count > config.maxGames) {
        return refusalOf(state, "games-limit", `games budget exhausted: ${committed.games}/${config.maxGames} committed, request needs ${request.count}`, { games: request.count })
      }
      const entry: OpenGamesReservation = {
        kind: "games",
        id: randomUUID(),
        pid: process.pid,
        at: nowIso(),
        count: request.count,
        ...(request.reason !== undefined ? { reason: request.reason } : {}),
      }
      state.open.push(entry)
      state.totals.gamesReserved += request.count
      await writeState(this.dir, state)
      const after = committedOf(state)
      return {
        ok: true,
        reservationId: entry.id,
        tokens: 0,
        cny: 0,
        calls: 0,
        committed: after,
        remaining: remainingOf(config, after),
      }
    })
  }

  /** 结算已打的对局数（`played` ≤ 预留数；差额计入 released） */
  async settleGames(reservationId: string, played: number): Promise<BudgetSettlement> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const entry = takeOpen(state, reservationId, "games")
      if (entry.kind !== "games") throw new Error(`[v3-budget] reservation ${reservationId} is not a games reservation`)
      if (!Number.isInteger(played) || played < 0 || played > entry.count) {
        throw new Error(`[v3-budget] played must be an integer in 0..${entry.count} (got ${JSON.stringify(played)})`)
      }
      state.totals.gamesSettled += played
      state.totals.gamesReleased += entry.count - played
      await writeState(this.dir, state)
      return settlementOf(state, reservationId, "settled", true, 0, 0)
    })
  }

  /** 退还未打的预留局数（计划取消/提前终止） */
  async releaseGames(reservationId: string, reason = "released"): Promise<BudgetSettlement> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const entry = takeOpen(state, reservationId, "games")
      if (entry.kind !== "games") throw new Error(`[v3-budget] reservation ${reservationId} is not a games reservation`)
      state.totals.gamesReleased += entry.count
      pushEvent(state, { at: nowIso(), kind: "stale", reason: `games released: ${reason}`.slice(0, 200), reservationId })
      await writeState(this.dir, state)
      return settlementOf(state, reservationId, "released", true, 0, 0)
    })
  }

  /**
   * 回收孤儿预留（进程崩溃留下的 open 条目）：超过 `olderThanMs`（缺省用配置里的
   * `staleReservationMs`）的 call 按**保守口径**结算为失败，games 直接释放。
   * 返回回收条数。编排器在每轮开始/结束时调用即可。
   */
  async reapStaleReservations(olderThanMs?: number): Promise<{ calls: number; games: number }> {
    return withDirLock(this.dir, async () => {
      const state = await readStateRequired(this.dir)
      const threshold = olderThanMs ?? state.config.staleReservationMs
      const cutoff = Date.now() - threshold
      let calls = 0
      let games = 0
      const kept: OpenBudgetReservation[] = []
      for (const entry of state.open) {
        const atMs = Date.parse(entry.at)
        if (Number.isFinite(atMs) && atMs <= cutoff) {
          if (entry.kind === "call") {
            state.totals.callsFailed++
            state.totals.tokensUpperBound += entry.tokens
            state.totals.cnyUpperBound = roundCny(state.totals.cnyUpperBound + entry.cny)
            recordCall(state, entry, "failed", { failureStage: "stale" })
            pushEvent(state, { at: nowIso(), kind: "stale", reason: "stale reservation reaped (conservative charge)", reservationId: entry.id, model: entry.model, tokens: entry.tokens, cny: entry.cny })
            calls++
          } else {
            state.totals.gamesReleased += entry.count
            games++
          }
          continue
        }
        kept.push(entry)
      }
      state.open = kept
      if (calls > 0 || games > 0) await writeState(this.dir, state)
      return { calls, games }
    })
  }

  /** 兼容编排器生命周期的空操作（台账无长连接） */
  async close(): Promise<void> {
    return Promise.resolve()
  }
}

const ENV_LEDGERS = new Map<string, BudgetLedger>()

/**
 * 从环境变量取台账（`cli/llm.ts` 的唯一入口）：
 * - `GI_V3_BUDGET_DIR` 未设置/空串 ⇒ `null`（非 V3 进程零开销、零行为变化）；
 * - 设置了 ⇒ 返回绑定该目录的台账实例；**未初始化时会在第一次预留时报错**（绝不静默放开额度）。
 */
export function budgetLedgerFromEnv(env: NodeJS.ProcessEnv = process.env): BudgetLedger | null {
  const raw = env[V3_BUDGET_DIR_ENV]
  if (raw === undefined || raw.trim() === "") return null
  const dir = resolve(raw.trim())
  const cached = ENV_LEDGERS.get(dir)
  if (cached !== undefined) return cached
  const ledger = BudgetLedger.bind(dir)
  ENV_LEDGERS.set(dir, ledger)
  return ledger
}

/** 测试专用：清空环境变量台账缓存（不影响磁盘台账） */
export function resetBudgetLedgerCacheForTests(): void {
  ENV_LEDGERS.clear()
}

/** 台账目录（父目录）：调用方给 `out` 路径时可据此派生预算目录 */
export function budgetDirOf(outPath: string): string {
  return join(dirname(resolve(outPath)), "v3-budget")
}
