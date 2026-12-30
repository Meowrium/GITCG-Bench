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
 * plan-oneshot CLI 共用的最小 OpenAI 兼容 chat 客户端 + .env 加载。
 * 环境变量：OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL（与仓库其他 LLM 工具一致）。
 *
 * H7（2026-09-19，cf-clause-ab-20260919 审计）：**截断 JSON 抢救** + **finish_reason 透传**。
 * 审计实证：reflect d0-cf 第 4 轮输出 24938 字符、`{` 201 个 / `}` 200 个——只差最后一个
 * 右花括号，其余内容（含 revisedPlan 与 18 条 ruleVerdicts，过同口径校验 0 issue）完整，
 * 旧实现直接抛协议错误 ⇒ 整轮产物被丢弃、烧掉一个 turn、把失败误归因到模型/臂。
 * `extractJson` 现按「括号配平补齐」做保守抢救（`completeTruncatedJson`），并把 API 的
 * `finish_reason` 一路带到 agent-loop 的 transcript / harness sidecar（截断与格式错误可分）。
 *
 * F9（同日）：**数值旗标校验**。`resolveMaxTokens` 的 CLI 通道、`parsePositiveIntFlag` /
 * `parseFiniteNumberFlag` 一律对 NaN / 0 / 负数 / 非整数报错——历史上 `--max-tokens abc`
 * 会把 `max_tokens: null` 发给端点、`--turns abc` 静默退化成 one-shot。
 */

import { createHash } from "node:crypto"
import { readFileSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { budgetLedgerFromEnv, transcriptUsage, type BudgetCallRequest, type BudgetLedger, type BudgetReservation } from "../evolution/v3-budget.js"

/** 稳定 sha256（提示词 / 请求体 / 调用记录的身份口径；同一输入必须同值） */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}

/**
 * 缺省时从包目录 .env 加载（不覆盖已有环境变量）。
 *
 * 2026-10-23：进程内只读一次。此前每次取值都重读文件，调用方显式删掉某个变量后
 * 会被 `.env` 立刻回填，`resolveMaxTokens` 的「删掉即视为未配置」语义不成立
 * （测试里模拟「只配拼写错误形态」会读到 `.env` 的 canonical 值）。CLI 是短生命周期
 * 进程，缓存一次不影响运行期改配置。
 */
let dotEnvLoaded = false

export function loadDotEnvFallback(): void {
  if (dotEnvLoaded) return
  dotEnvLoaded = true
  const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..")
  const envPath = join(pkgDir, ".env")
  if (!existsSync(envPath)) return
  for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const m = /^([A-Za-z_]+)=(.*)$/.exec(line.trim())
    if (!m) continue
    const [, key, raw] = m
    if (process.env[key] !== undefined && process.env[key] !== "") continue
    process.env[key] = raw.replace(/^["']|["']$/g, "")
  }
}

/**
 * env 侧输出上限：`OPENAI_MAX_TOKENS` 优先，其次按模型名的供应商变量
 * （qwen_max_completion_tokens / mimo_max_completion_tokens / glm_max_tokens /
 * deepseek_max_tokens / minimax_max_tokens）；无则 undefined。
 * 2026-09-13 前这些 .env 变量全仓零读取（死配置），harness 只认 --max-tokens。
 * 2026-10-22：补上 minimax 分支（此前该家的 .env 变量无人读取，作者 CLI 恒用默认值）。
 * 变量名以 `minimax_max_tokens` 为准，兼容既有的拼写错误 `mimimax_max_tokens`。
 */
function envMaxTokens(model?: string): number | undefined {
  loadDotEnvFallback()
  const m = (model ?? process.env.OPENAI_MODEL ?? "").toLowerCase()
  const raws = [
    process.env.OPENAI_MAX_TOKENS,
    m.includes("qwen") ? process.env.qwen_max_completion_tokens : undefined,
    m.includes("mimo") ? process.env.mimo_max_completion_tokens : undefined,
    m.includes("glm") ? process.env.glm_max_tokens : undefined,
    m.includes("deepseek") ? process.env.deepseek_max_tokens : undefined,
    m.includes("minimax")
      ? (process.env.minimax_max_tokens ?? process.env.mimimax_max_tokens)
      : undefined,
  ]
  for (const raw of raws) {
    const n = Number(raw)
    if (raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/**
 * 输出上限的取值出处（CG-L5-06，2026-10-23）：`cli` = `--max-tokens`、
 * `env` = 供应商上限变量（见 envMaxTokens）、`fallback` = 调用方默认值。
 * 与 `game-plan-v1.ts` 的 `sampling.maxTokensSource` 同域（该键直接取这里的值）。
 */
export type MaxTokensSource = "cli" | "env" | "fallback"

/** `resolveMaxTokensDetail` 的结果：本次实际生效的上限 + 它从哪条通道来 */
export interface MaxTokensDetail {
  value: number
  source: MaxTokensSource
}

/**
 * 输出上限解析（含出处）：`--max-tokens` > env（见 envMaxTokens）> 调用方默认值。
 * CLI 解析处统一走这里，保证 .env 的供应商变量真正生效。
 *
 * 2026-10-23（CG-L5-06）：从 `resolveMaxTokens` 拆出——产物要自证「这份计划是在多大
 * 上限下写的、上限从哪来」，只回数值不够。`resolveMaxTokens` 保留为薄封装
 * （`...Detail(...).value`），既有调用点行为逐字节不变。
 *
 * F9（2026-09-19）：CLI 值必须是正整数——旧行为 `Number(cliRaw)` 会把 `NaN` 原样
 * 透传（`JSON.stringify` 落成 `max_tokens: null` 发给端点），静默把一次实验变成
 * 不可解释的 4xx。env 侧本就有 `n > 0` 闸（`envMaxTokens`），现在两侧同口径。
 */
export function resolveMaxTokensDetail(cliRaw: string | undefined, model: string | undefined, fallback: number): MaxTokensDetail {
  if (cliRaw === undefined) {
    const envValue = envMaxTokens(model)
    return envValue !== undefined ? { value: envValue, source: "env" } : { value: fallback, source: "fallback" }
  }
  const n = Number(cliRaw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`--max-tokens 必须是正整数（本次 ${JSON.stringify(cliRaw)}）`)
  return { value: n, source: "cli" }
}

/**
 * 输出上限解析（只要数值）：`--max-tokens` > env（见 envMaxTokens）> 调用方默认值。
 * 等价于 `resolveMaxTokensDetail(cliRaw, model, fallback).value`；需要出处（写
 * `sampling.maxTokensSource`）的调用点改用 `resolveMaxTokensDetail`。
 */
export function resolveMaxTokens(cliRaw: string | undefined, model: string | undefined, fallback: number): number {
  return resolveMaxTokensDetail(cliRaw, model, fallback).value
}

/**
 * F9：CLI 正整数旗标（缺省回落 fallback；非法值抛错，调用方转启动报错 + exit 1）。
 * 与 `resolveMaxTokens` 的 CLI 分支同判据（`Number.isInteger` 且 > 0）。
 */
export function parsePositiveIntFlag(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 必须是正整数（本次 ${JSON.stringify(raw)}）`)
  return n
}

/**
 * F9：CLI 有限数旗标（缺省回落 fallback；NaN / Infinity / 空串抛错）。
 * 不做区间约束（如温度 0–2）——端点各自的范围由端点自己判定，这里只杜绝
 * 「NaN 静默落成 JSON null」这一类不可解释产物。
 */
export function parseFiniteNumberFlag(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback
  const n = Number(raw)
  if (raw.trim() === "" || !Number.isFinite(n)) throw new Error(`${flag} 必须是有限数（本次 ${JSON.stringify(raw)}）`)
  return n
}

/** 多轮对话消息（harness agent 循环用；assistant 轮内容为模型原始输出） */
export interface HarnessChatMessage {
  role: "system" | "user" | "assistant"
  content: string
}

export interface LlmCallOptions {
  /** Explicit per-run credentials and ledger for in-process population operators. Never consult dotenv when bound. */
  binding?: { readonly baseUrl: string; readonly apiKey: string; readonly ledger: BudgetLedger }
  system?: string
  user?: string
  /** 多轮对话：存在时直接作为 messages 发出，system/user 被忽略 */
  messages?: HarnessChatMessage[]
  /** Do not retry, reconnect a broken stream, or follow redirects. */
  singleRequest?: boolean
  timeoutMs?: number
  /** Counts each transport dispatch, including failed requests and reconnects. */
  onRequest?: (reservationId: string | null) => void
  model?: string
  /** 推理模型结构化输出需要大 maxTokens（findings §3），默认 32768 */
  maxTokens?: number
  /** 采样温度：结构化计划生成默认 0.2（高温度对长 JSON 是格式错误的主要来源之一） */
  temperature?: number
  /** 采样种子（OpenAI 兼容 seed 参数；记录进 plan.sampling 以便复现） */
  seed?: number
  /**
   * 是否启用推理（thinking）。三态：
   * - false：发 enable_thinking:false（edgefn/MiniMax 必须，否则烧穿 maxTokens 空输出）；
   * - true：不发任何推理开关（scnet DeepSeek-V4-Flash-0731 默认推理，16K 可靠——findings §3）；
   * - undefined（默认）：发 enable_thinking:false（当前默认通道的安全行为）。
   */
  thinking?: boolean
  /**
   * 思考强度档（OpenAI 兼容 reasoning_effort，如 low/high/max；端点忽略未知参数时
   * 静默无效——实验侧需以 usage.reasoning_tokens 分布佐证生效）。thinking===false 时不发。
   */
  reasoningEffort?: string
  /**
   * SSE 流式接收。长推理 + 大 maxTokens（如 131072）的非流式请求会被网关
   * HTTP/2 300s 流超时掐断（"stream timeout after 300000"）；流式下 token 持续
   * 回流，无空闲超时。采样参数不变，仅传输层差异。
   */
  stream?: boolean
  /** Local response policy for visible-submission experiments; not a provider request option. */
  visibleContentOnly?: boolean
}

/**
 * 本次请求**实际发出**的采样参数（不是注册表缺省值、也不是计划里继承的元数据）。
 *
 * 记录口径（P2-3）：seed 只在真的发了 seed 参数时才是数字，没发就是 null——不伪造成 0；
 * `thinking` 记布尔（各家的线格式不同：enable_thinking / thinking.type / reasoning_effort）；
 * `reasoningEffort` 只在真的发了 reasoning_effort 时非 null。
 */
export interface LlmSamplingRecord {
  /** 请求侧模型名（发给端点的 model 字段） */
  model: string
  /** 输出上限用的参数名（qwen/mimo 系是 max_completion_tokens） */
  maxTokensParam: "max_tokens" | "max_completion_tokens"
  maxTokens: number
  temperature: number
  /** 未传 seed ⇒ null（并发/采样不可复现这一点必须可读） */
  seed: number | null
  /** true = 请求开启推理；false = 显式关闭（各端点线格式不同） */
  thinking: boolean
  reasoningEffort: string | null
  stream: boolean
}

/** 服务端没返回的字段 + 原因（调用方**原样落盘**，不得编造快照或请求 ID） */
export interface LlmMissingField {
  field: string
  reason: string
}

/**
 * 服务端未返回字段的成因清单：纯函数，落盘方直接写进产物。
 * 判据只认「该字段确实缺失」，不推断缺失原因之外的东西。
 */
export function missingResponseFields(input: {
  responseModel: string | null
  requestId: string | null
  systemFingerprint: string | null
  usage: Record<string, unknown> | undefined
  finishReason: string | undefined
}): LlmMissingField[] {
  const missing: LlmMissingField[] = []
  if (input.responseModel === null) {
    missing.push({ field: "response.model", reason: "服务端响应体未返回 model（端点不回模型名，不能拿请求模型冒充）" })
  }
  if (input.requestId === null) {
    missing.push({ field: "request_id", reason: "服务端响应体未返回 id，且响应头没有 x-request-id（不能自造请求 ID）" })
  }
  if (input.systemFingerprint === null) {
    missing.push({ field: "response.system_fingerprint", reason: "服务端未返回 system_fingerprint（该端点不提供模型快照标识）" })
  }
  if (input.usage === undefined) {
    missing.push({ field: "usage", reason: "服务端未返回 usage（token 计数不可得）" })
  }
  if (input.finishReason === undefined) {
    missing.push({ field: "finish_reason", reason: "服务端未返回 finish_reason（截断与否不可判定）" })
  }
  return missing
}

/**
 * 输出上限的参数名（qwen 系 DashScope/maas 兼容端点与 mimo 系只认 max_completion_tokens，
 * max_tokens 被忽略）。产物里的采样记录必须写**实际发的那个参数名**，故单独导出。
 */
export function maxTokensParamFor(model: string): "max_tokens" | "max_completion_tokens" {
  return model.toLowerCase().includes("qwen") || model.toLowerCase().includes("mimo") ? "max_completion_tokens" : "max_tokens"
}

/** 只认非空字符串（服务端给 null / "" / 非字符串都算「没返回」） */
function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null
}

/** 网关常给 x-request-id 响应头；拿不到就是 null（不自造 ID） */
function responseHeaderId(resp: Response | null): string | null {
  if (resp === null) return null
  try {
    return nonEmptyString(resp.headers?.get?.("x-request-id"))
  } catch {
    return null
  }
}

export interface LlmCallResult {
  content: string
  /** 推理模型的思考通道内容（部分模型把答案留在 reasoning_content 而 content 为空） */
  reasoningContent?: string
  model: string
  /** 服务端响应体回报的 model；未返回 ⇒ null（落盘方写 null + missingResponseFields 的原因） */
  responseModel?: string | null
  /** 服务端请求 ID：响应体 id 优先，其次 x-request-id 响应头；都没有 ⇒ null */
  requestId?: string | null
  requestIdSource?: "response.id" | "header.x-request-id" | "none"
  /** 服务端模型快照标识（OpenAI system_fingerprint）；未返回 ⇒ null */
  systemFingerprint?: string | null
  /** 本次实际发出的采样参数 */
  sampling?: LlmSamplingRecord
  /** 实际发出的请求体 sha256（prompt + 全部采样参数 ⇒ 同一输入同值、改任一参数即变） */
  requestBodySha256?: string
  /** 服务端未返回的字段与原因（调用方必须原样落盘） */
  missingFields?: LlmMissingField[]
  usage?: Record<string, unknown>
  /**
   * H7（2026-09-19）：API 的 `finish_reason`（`stop` / `length` / `tool_calls` …）。
   * 端点未给该字段时缺省。**这是「截断 vs 格式错误」的唯一区分依据**：旧实现把它
   * 丢在错误串里，审计时无法判定 d0-cf 第 4 轮是流被掐还是模型少写一个花括号。
   */
  finishReason?: string
  /**
   * 供应商的**显式拒答**标记（OpenAI 兼容端点的 `message.refusal` / SSE `delta.refusal`）。
   * 与 finish_reason 分开记录：不少端点在拒答时仍给 `finish_reason: "stop"`，甚至带一段
   * 解释性正文，只看 finish_reason / content 是否为空会把拒答误分类成空响应或格式错误。
   * 缺省（端点不给该字段）= 无拒答信号，不伪造成空串。
   */
  refusal?: string
}

/** 读取 SSE 流式响应，累积 content / reasoning_content / refusal（网关在末块给 usage 时一并捕获）。
 * P2-3：顺带捕获块级的 `id` / `model` / `system_fingerprint`（OpenAI 兼容流每个块都带），
 * 让流式与非流式有同一套响应元数据；块里没有这些键 ⇒ 保持 undefined（调用方写 null + 原因）。 */
export async function readSseStream(resp: Response, visibleContentOnly = false): Promise<{ content: string; reasoningContent: string; finishReason?: string; refusal?: string; usage?: Record<string, unknown>; id?: string; model?: string; systemFingerprint?: string }> {
  if (!resp.body) throw new Error("streaming response has no body")
  const reader = resp.body.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let content = ""
  let reasoning = ""
  let refusal = ""
  let sawDone = false
  let finishReason: string | undefined
  let usage: Record<string, unknown> | undefined
  let responseId: string | undefined
  /** 响应侧 model（SSE 块里的 model 字段；用于付费隔离：可能与请求 alias 不同） */
  let responseModel: string | undefined
  let systemFingerprint: string | undefined
  for (;;) {
    const { done, value } = await reader.read()
    if (done && buf === "") break
    // Handle a valid final data line even if the provider omits its trailing newline.
    buf += done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true })
    let idx: number
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line.startsWith("data:")) continue
      const payload = line.slice(5).trim()
      if (payload === "[DONE]") { sawDone = true; continue }
      try {
        const chunk = JSON.parse(payload) as {
          id?: unknown
          model?: unknown
          system_fingerprint?: unknown
          choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string; refusal?: string }; finish_reason?: string }>
          usage?: Record<string, unknown>
        }
        if (responseId === undefined) {
          const id = nonEmptyString(chunk.id)
          if (id !== null) responseId = id
        }
        if (responseModel === undefined) {
          const m = nonEmptyString(chunk.model)
          if (m !== null) responseModel = m
        }
        if (systemFingerprint === undefined) {
          const fp = nonEmptyString(chunk.system_fingerprint)
          if (fp !== null) systemFingerprint = fp
        }
        const ch = chunk.choices?.[0]
        if (ch?.delta?.content) content += ch.delta.content
        // 推理字段名不统一：智谱官方/edgefn 走 reasoning_content，OpenRouter 走 reasoning
        // （GLM-5.3 系列实测），两者都收，避免推理流丢失导致烧穿 maxTokens 时误判空内容
        if (!visibleContentOnly) {
          if (ch?.delta?.reasoning_content) reasoning += ch.delta.reasoning_content
          else if (ch?.delta?.reasoning) reasoning += ch.delta.reasoning
        }
        // 拒答标记独立于 content：部分端点拒答时 content 为空但 delta.refusal 带原因
        if (typeof ch?.delta?.refusal === "string") refusal += ch.delta.refusal
        // finish_reason 只认非空字符串：null / "" 一律保持未知，不落成字面上的 "null" 桶
        if (typeof ch?.finish_reason === "string" && ch.finish_reason !== "") finishReason = ch.finish_reason
        if (chunk.usage) usage = chunk.usage
      } catch {
        // 半行/心跳等非 JSON 负载，忽略
      }
    }
  }
  // A clean HTTP EOF is not a completed SSE response: proxies may end mid-generation.
  if (!sawDone && finishReason === undefined) throw new Error("stream ended without a terminal event")
  return {
    content,
    reasoningContent: reasoning,
    finishReason,
    ...(refusal !== "" ? { refusal } : {}),
    usage,
    ...(responseId !== undefined ? { id: responseId } : {}),
    ...(responseModel !== undefined ? { model: responseModel } : {}),
    ...(systemFingerprint !== undefined ? { systemFingerprint } : {}),
  }
}

/**
 * 预算拒绝（**发请求之前**抛出）：`reason` 是台账的机器可读原因（call/token/cny 上限、
 * 白名单、缺单价、非法请求），`detail` 是给日志/回注的中文-英文混排说明。
 */
export class LlmBudgetRefusedError extends Error {
  readonly reason: string

  constructor(reason: string, detail: string) {
    super(`[v3-budget] request refused before dispatch (${reason}): ${detail}`)
    this.name = "LlmBudgetRefusedError"
    this.reason = reason
  }
}

/**
 * 真实 HTTP 派发的预算包装（`GI_V3_BUDGET_DIR` 未设置时 `budget === null` ⇒ 直接派发，
 * 零额外开销、零行为变化）：
 * - 先 `reserveCall`：**超限/白名单不满足 ⇒ 抛错，fetch 根本不会被调用**；
 * - 派发抛错 ⇒ 该次预留按失败核销（保守计入），异常原样上抛（交给外层重试逻辑决定）。
 */
async function dispatchWithBudget(
  budget: BudgetLedger | null,
  request: BudgetCallRequest,
  dispatch: (reservationId: string | null) => Promise<Response>,
): Promise<{ resp: Response; reservationId: string | null }> {
  if (budget === null) return { resp: await dispatch(null), reservationId: null }
  let reserved: BudgetReservation
  try {
    const outcome = await budget.reserveCall(request)
    if (!outcome.ok) throw new LlmBudgetRefusedError(outcome.reason, outcome.detail)
    reserved = outcome
  } catch (error) {
    if (error instanceof LlmBudgetRefusedError) throw error
    // 台账不可用（未初始化 / 损坏 / 等锁超时）不是网络抖动：**不重试**，直接判预算拒绝
    throw new LlmBudgetRefusedError("ledger-error", error instanceof Error ? error.message : String(error))
  }
  try {
    return { resp: await dispatch(reserved.reservationId), reservationId: reserved.reservationId }
  } catch (error) {
    await closeBudgetReservation(() => budget.failCall(reserved.reservationId, "dispatch failed", "dispatch"))
    throw error
  }
}

/**
 * 台账记账**绝不能毁掉已经拿到的响应**：记账失败只告警（预留保持 open，仍是保守占额，
 * 编排器可用 `reapStaleReservations` 收尾），不把成功响应变成异常。
 */
async function closeBudgetReservation(action: () => Promise<unknown>): Promise<void> {
  try {
    await action()
  } catch (error) {
    console.warn(`[v3-budget] ledger bookkeeping failed (reservation left open, budget stays committed): ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * 响应模型未获授权 / 无法验证（付费隔离）：这次调用**已经派发**，账单按保守口径记入，
 * 但结果不得采纳，也**绝不重试**（重试可能被网关换到另一个模型，继续产生费用）。
 */
export class LlmModelNotAuthorizedError extends Error {
  readonly reason: string
  readonly responseModel: string | null

  constructor(reason: string, detail: string, responseModel: string | null) {
    super(`[v3-budget] response model rejected (${reason}): ${detail}`)
    this.name = "LlmModelNotAuthorizedError"
    this.reason = reason
    this.responseModel = responseModel
  }
}

/**
 * 只读预检响应模型是否被授权（不记账）。
 * 台账不可用 ⇒ 保守拒绝（无法证明账单落在授权模型上），而不是当成通过。
 */
async function responseModelAuthorization(
  budget: BudgetLedger | null,
  responseModel: string | null,
): Promise<{ ok: true } | { ok: false; reason: string; detail: string }> {
  if (budget === null) return { ok: true }
  try {
    return await budget.responseModelAuthorization(responseModel)
  } catch (error) {
    return {
      ok: false,
      reason: "model-unverifiable",
      detail: `ledger unavailable, so the billed model cannot be verified: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** 用响应里的 usage 核销；缺 usage 时台账侧走保守口径（不退还预留）。同时登记响应模型供付费审计 */
async function settleBudget(
  budget: BudgetLedger | null,
  reservationId: string | null,
  usage: unknown,
  responseModel?: string | null,
): Promise<void> {
  if (budget === null || reservationId === null) return
  await closeBudgetReservation(() => budget.settleCall(reservationId, usage, responseModel === undefined ? {} : { responseModel }))
}

async function httpResponseError(resp: Response, budgeted: boolean): Promise<Error> {
  if (!budgeted) return new Error(`LLM API ${resp.status}: ${(await resp.text()).slice(0, 300)}`)
  // Never copy an unauthenticated provider error body to a V3 transcript or retry log.
  await resp.body?.cancel().catch(() => undefined)
  return new Error(`LLM API ${resp.status}`)
}

export async function chatCompletion(opts: LlmCallOptions): Promise<LlmCallResult> {
  if (!opts.binding) loadDotEnvFallback()
  const apiKey = (opts.binding ? opts.binding.apiKey : process.env.OPENAI_API_KEY) ?? ""
  const baseUrl = ((opts.binding ? opts.binding.baseUrl : process.env.OPENAI_BASE_URL) ?? "").replace(/\/+$/, "")
  const model = opts.model ?? (opts.binding ? "" : process.env.OPENAI_MODEL) ?? ""
  if (!apiKey || !baseUrl || !model) {
    throw new Error("OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL required (environment variables or packages/gi-agent/.env)")
  }

  if (!opts.messages && (opts.system === undefined || opts.user === undefined)) {
    throw new Error("chatCompletion requires either messages or system+user")
  }
  // Xiaomi MiMo OpenAI 兼容端点（api.xiaomimimo.com/v1）：输出上限参数名为
  // max_completion_tokens（同 qwen 系），思考开关为 thinking.type=enabled/disabled
  // （2026-09-22 实测 /chat/completions 接受；enable_thinking 形态不发）
  const isMimo = model.toLowerCase().includes("mimo")
  const messages = opts.messages ?? [
    { role: "system", content: opts.system ?? "" },
    { role: "user", content: opts.user ?? "" },
  ]
  // 实发输出上限（与 body 里的 max_tokens / max_completion_tokens 同值；预算按它预留）
  const maxTokensParam = maxTokensParamFor(model)
  const maxOutputTokens = opts.maxTokens ?? (opts.binding ? undefined : envMaxTokens(model)) ?? 32768
  const temperature = opts.temperature ?? 0.2
  const reasoningEffort = opts.reasoningEffort !== undefined && opts.thinking === true && !isMimo ? opts.reasoningEffort : null
  const sampling: LlmSamplingRecord = {
    model,
    maxTokensParam,
    maxTokens: maxOutputTokens,
    temperature,
    seed: opts.seed ?? null,
    thinking: opts.thinking === true,
    reasoningEffort,
    stream: opts.stream === true,
  }
  // V3 预算台账：`GI_V3_BUDGET_DIR` 未设置 ⇒ null（非 V3 进程零开销、行为与改动前逐字节一致）
  const budget = opts.binding?.ledger ?? budgetLedgerFromEnv()
  // input token 上界估计的原文（**按消息逐条**交给台账：framing 余量按消息条数计；
  // 台账用 UTF-8 字节数 + framing 作保守界，中文/emoji 不会被 string.length 低估）
  const budgetInputMessages = messages.map((message) => message.content)
  const body = JSON.stringify({
    model,
    messages,
    // 输出上限参数名按供应商分叉：qwen 系（DashScope/Aliyun maas 兼容端点）与 mimo 系
    // （Xiaomi MiMo）只认 max_completion_tokens，max_tokens 被忽略（长推理会被平台默认值截断）；
    // GLM/DeepSeek 系认 max_tokens。数值优先级：opts.maxTokens > env（resolveMaxTokens 同链）。
    [maxTokensParam]: maxOutputTokens,
    temperature,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    // thinking=false/undefined → 显式关（MiniMax 等不关会烧穿预算）；thinking=true → 显式开
    // （Zhipu 默认开、显式 true 等价；DashScope qwen 系非流式默认关，必须显式 true 才有推理）；
    // mimo 系走 thinking.type=enabled/disabled（同义不同形）
    ...(isMimo
      ? { thinking: { type: opts.thinking === true ? "enabled" : "disabled" } }
      : opts.thinking === false || opts.thinking === undefined
        ? { enable_thinking: false }
        : { enable_thinking: true }),
    // 思考强度档：仅在推理开启时发（与 enable_thinking:false 同发语义矛盾；mimo 端点不发）
    ...(reasoningEffort !== null
      ? { reasoning_effort: reasoningEffort }
      : {}),
    ...(opts.stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  })
  const requestBodySha256 = sha256Hex(body)
  const metaOf = (input: {
    responseModel: string | null
    requestId: string | null
    requestIdSource: "response.id" | "header.x-request-id" | "none"
    systemFingerprint: string | null
    usage: Record<string, unknown> | undefined
    finishReason: string | undefined
  }) => ({
    responseModel: input.responseModel,
    requestId: input.requestId,
    requestIdSource: input.requestIdSource,
    systemFingerprint: input.systemFingerprint,
    sampling,
    requestBodySha256,
    missingFields: missingResponseFields(input),
  })

  // 推理模型 + 大 prompt 响应慢：默认 20 分钟超时（LLM_TIMEOUT_MS 可覆盖，GLM 长推理建议 3600000）；网络错误 / 429 / 5xx 退避重试
  // （502 "server is busy" 风暴实测可持续 8 分钟以上，8 次尝试 + 240s 上限 ≈ 16 分钟耐心）
  //
  // V3 预算（opt-in）：**每次真实派发**（含重试）先预留「input 上界 + max output + 一次 call」；
  // 超限 ⇒ 在 fetch 之前抛 LlmBudgetRefusedError（不重试、不发请求）。成功响应对应的预留
  // 一直带到正文读完，按 usage 核销（缺 usage ⇒ 台账保守不退）。
  let resp: Response | null = null
  let lastErr: unknown = null
  /** 当前成功响应对应的预留（没启用台账时恒 null） */
  let reservationId: string | null = null
  let dispatchCount = 0
  let previousReservation: string | null = null
  const send = () => dispatchWithBudget(budget, {
    model, endpoint: baseUrl, inputMessages: budgetInputMessages, maxOutputTokens, attempt: dispatchCount,
    ...(previousReservation === null ? {} : { retryOf: previousReservation }),
  }, (id) => {
    previousReservation = id
    dispatchCount++
    opts.onRequest?.(id)
    return fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, ...(opts.stream ? { Accept: "text/event-stream" } : {}) },
      body,
      ...(opts.singleRequest || budget !== null ? { redirect: "error" as const } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs ?? (Number(process.env.LLM_TIMEOUT_MS) || 1_200_000)),
    })
  })
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const dispatched = await send()
      resp = dispatched.resp
      reservationId = dispatched.reservationId
      if (resp.ok || (resp.status !== 429 && resp.status < 500)) break
      // Close before consuming the error body: resp.text() can itself be interrupted.
      if (budget !== null && reservationId !== null) {
        const failedReservation = reservationId
        const failedStatus = resp.status
        await closeBudgetReservation(() => budget.failCall(failedReservation, `HTTP ${failedStatus} (retryable attempt ${attempt + 1})`, "http"))
        reservationId = null
      }
      lastErr = await httpResponseError(resp, budget !== null)
      resp = null
    } catch (e) {
      // 预算拒绝不重试：重试只会再被拒一次，且模型调用额度是真实预算
      if (e instanceof LlmBudgetRefusedError) throw e
      lastErr = e
      resp = null
      reservationId = null
    }
    if (opts.singleRequest) break
    const backoffMs = Math.min(15_000 * 2 ** attempt, 240_000)
    console.warn(`LLM 调用失败（第 ${attempt + 1} 次），${backoffMs / 1000}s 后重试: ${String(lastErr).slice(0, 200)}`)
    await new Promise((r) => setTimeout(r, backoffMs))
  }
  if (!resp) {
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }
  if (!resp.ok) {
    if (budget !== null && reservationId !== null) {
      const failedReservation = reservationId
      const failedStatus = resp.status
      await closeBudgetReservation(() => budget.failCall(failedReservation, `HTTP ${failedStatus}`, "http"))
      reservationId = null
    }
    throw await httpResponseError(resp, budget !== null)
  }
  if (opts.stream && !(resp.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) {
    // 流式读取也可能中途被网关掐断（NGHTTP2_INTERNAL_ERROR）：同样退避重试。
    // 预算口径：首派已有一笔预留；**重连 = 新派发 ⇒ 新预留**，旧预留按失败/丢弃核销。
    let emptyResult: LlmCallResult | null = null
    /** 响应模型未授权：已经派发/计费，但结果不可采纳；不允许走重试（换模会产生新费用） */
    let modelRejection: { reason: string; detail: string; responseModel: string | null } | null = null
    for (let attempt = 0; attempt < 5; attempt++) {
      let emptyContent = false
      let emptyUsage: unknown
      try {
        const { content, reasoningContent, finishReason, refusal, usage, id, model: streamModel, systemFingerprint } = await readSseStream(resp, opts.visibleContentOnly)
        const streamId = nonEmptyString(id)
        const headerId = responseHeaderId(resp)
        const requestId = streamId ?? headerId
        const responseModel = nonEmptyString(streamModel)
        const result: LlmCallResult = {
          content,
          reasoningContent,
          model,
          ...metaOf({
            responseModel,
            requestId,
            requestIdSource: streamId !== null ? "response.id" : requestId !== null ? "header.x-request-id" : "none",
            systemFingerprint: nonEmptyString(systemFingerprint),
            usage,
            finishReason,
          }),
          usage: budget ? transcriptUsage(usage) : usage,
          ...(finishReason !== undefined ? { finishReason } : {}),
          ...(refusal !== undefined ? { refusal } : {}),
        }
        // 拒答也算「有响应」：只带 refusal 的流不该被当成空响应反复重连 5 次
        // 付费隔离优先于「空正文重连」：未授权模型的结果一律不采纳、不重试（先记账再停）
        const authorization = await responseModelAuthorization(budget, responseModel)
        if (!authorization.ok) {
          await settleBudget(budget, reservationId, usage, responseModel)
          reservationId = null
          modelRejection = { reason: authorization.reason, detail: authorization.detail, responseModel }
          break
        }
        if (!opts.visibleContentOnly && !content && !reasoningContent && !refusal) {
          emptyContent = true
          emptyUsage = usage
          emptyResult = result
          throw new Error(`LLM stream returned empty content (finish_reason=${finishReason ?? "unknown"}) — response completeness is unknown`)
        }
        // 正常收尾：按真实 usage 核销；缺 usage ⇒ 台账走保守口径（不退还预留）
        await settleBudget(budget, reservationId, usage, responseModel)
        reservationId = null
        return result
      } catch (e) {
        if (e instanceof LlmModelNotAuthorizedError) throw e
        lastErr = e
        // 这次派发没有可用产物：空正文 = 丢弃（有 usage 就按实际计费），其余 = 失败
        if (budget !== null && reservationId !== null) {
          const failedReservation = reservationId
          if (emptyContent) await closeBudgetReservation(() => budget.discardCall(failedReservation, "stream returned empty content", emptyUsage))
          else await closeBudgetReservation(() => budget.failCall(failedReservation, "stream read failed", "stream-read"))
          reservationId = null
        }
        if (opts.singleRequest || attempt >= 4) break
        // 重新发起同一请求（流已损坏，必须重连）
        const backoffMs = 15_000 * 2 ** attempt
        console.warn(`LLM 流式读取失败（第 ${attempt + 1} 次），${backoffMs / 1000}s 后重试: ${String(e).slice(0, 200)}`)
        await new Promise((r) => setTimeout(r, backoffMs))
        const redispatched = await send()
        resp = redispatched.resp
        reservationId = redispatched.reservationId
        if (!resp.ok) {
          if (budget !== null && reservationId !== null) {
            const failedReservation = reservationId
            const failedStatus = resp.status
            await closeBudgetReservation(() => budget.failCall(failedReservation, `HTTP ${failedStatus} (stream reconnect)`, "http"))
            reservationId = null
          }
          throw await httpResponseError(resp, budget !== null)
        }
      }
    }
    if (modelRejection !== null) {
      throw new LlmModelNotAuthorizedError(modelRejection.reason, modelRejection.detail, modelRejection.responseModel)
    }
    if (emptyResult) return emptyResult
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  }
  type NonStreamResponseData = {
    id?: unknown
    model?: unknown
    system_fingerprint?: unknown
    choices?: Array<{ message?: { content?: string; reasoning_content?: string; reasoning?: string; refusal?: string | null }; finish_reason?: string | null }>
    usage?: Record<string, unknown>
  }
  let data: NonStreamResponseData | null = null
  // 非流式正文也可能在长思考后断流（terminated / ECONNRESET / socket error）。
  // 与流式重连同口径：旧预留先核销，下一次真实派发重新预留；singleRequest 不重试。
  // 若调用方声明 stream 但离线端点仍返回 application/json，也走这条兼容路径。
  for (let attempt = 0; attempt < 5 && data === null; attempt++) {
    try {
      const decoded: unknown = await resp.json()
      if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) throw new Error("invalid JSON response envelope")
      data = decoded as NonStreamResponseData
    } catch (error) {
      lastErr = error
      if (budget !== null && reservationId !== null) {
        const failedReservation = reservationId
        await closeBudgetReservation(() => budget.failCall(failedReservation, "invalid JSON response body", "json-read"))
        reservationId = null
      }
      if (opts.singleRequest || attempt >= 4) break
      const backoffMs = 15_000 * 2 ** attempt
      console.warn(`LLM 非流式正文读取失败（第 ${attempt + 1} 次），${backoffMs / 1000}s 后重试: ${String(error).slice(0, 200)}`)
      await new Promise((r) => setTimeout(r, backoffMs))
      const redispatched = await send()
      resp = redispatched.resp
      reservationId = redispatched.reservationId
      if (!resp.ok) {
        if (budget !== null && reservationId !== null) {
          const failedReservation = reservationId
          const failedStatus = resp.status
          await closeBudgetReservation(() => budget.failCall(failedReservation, `HTTP ${failedStatus} (JSON reconnect)`, "http"))
          reservationId = null
        }
        throw await httpResponseError(resp, budget !== null)
      }
    }
  }
  if (data === null) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
  const responseData = data as NonStreamResponseData
  const choice = responseData.choices?.[0]
  const content = choice?.message?.content ?? ""
  // 同流式：reasoning_content / reasoning 字段名双兼容（OpenRouter 用 reasoning）
  const reasoningContent = opts.visibleContentOnly ? "" : (choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? "")
  // 拒答标记：只认非空字符串（端点可能给 null）
  const refusal = typeof choice?.message?.refusal === "string" && choice.message.refusal.trim() !== "" ? choice.message.refusal : undefined
  // finish_reason 只认非空字符串：null / "" 保持未知，不落成字面上的 "null" 桶
  const finishReason = typeof choice?.finish_reason === "string" && choice.finish_reason !== "" ? choice.finish_reason : undefined
  // 付费隔离：响应 model 不在授权集（或有计费硬限却完全不给 model）⇒ 结果不采纳、不重试；
  // 已派发的这次按台账保守口径计费后再抛（宁可明确停，也不为未授权的替代模型付费）。
  const responseModel = nonEmptyString(responseData.model)
  const bodyId = nonEmptyString(responseData.id)
  const headerId = responseHeaderId(resp)
  const requestId = bodyId ?? headerId
  const authorization = await responseModelAuthorization(budget, responseModel)
  if (!authorization.ok) {
    await settleBudget(budget, reservationId, responseData.usage, responseModel)
    reservationId = null
    throw new LlmModelNotAuthorizedError(authorization.reason, authorization.detail, responseModel)
  }
  // 空响应也交给 agent-loop 分类；finish_reason / usage 缺省保持未知，不伪造成 stop 或 0。
  // 预算：读到完整正文后按 usage 核销（缺 usage ⇒ 台账保守不退预留）。
  await settleBudget(budget, reservationId, responseData.usage, responseModel)
  reservationId = null
  return {
    content,
    reasoningContent,
    model,
    ...metaOf({
      responseModel,
      requestId,
      requestIdSource: bodyId !== null ? "response.id" : requestId !== null ? "header.x-request-id" : "none",
      systemFingerprint: nonEmptyString(responseData.system_fingerprint),
      usage: responseData.usage,
      finishReason,
    }),
    usage: budget ? transcriptUsage(responseData.usage) : responseData.usage,
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(refusal !== undefined ? { refusal } : {}),
  }
}

/**
 * 从 LLM 输出中提取 JSON：优先最后一个 ```json 代码块（推理通道里前面的可能是草稿），
 * 否则首尾花括号区间。两条通道的"平衡扫描"失败后都会走 H7 的**截断抢救**
 * （`completeTruncatedJson`）；抢救仍失败才抛原错误。
 *
 * `truncationRepair: "bare-final-only"`（reflect 的 --patch 命令通道）：**只**接受
 * 「完整原文 + 缺失的 `}`」这一种修复，且解析结果必须是 `{"action":"final",...}`。
 * 其它命令、尾部散文、未闭合数组/字符串、多余闭括号一律不救（抛原错误）。
 */
export interface ExtractJsonOptions {
  truncationRepair?: "generic" | "bare-final-only"
}

export function extractJson(text: string, options?: ExtractJsonOptions): unknown {
  const mode = options?.truncationRepair ?? "generic"
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)]
  if (fenced.length > 0) {
    const candidate = fenced[fenced.length - 1][1].trim()
    try {
      return JSON.parse(candidate)
    } catch {
      // 代码块内可能也带尾部杂质，落到下方平衡扫描（含截断抢救）
      return parseFirstBalancedJsonOrRepair(candidate, mode)
    }
  }
  const start = text.indexOf("{")
  if (start < 0) throw new Error("no JSON object found in the output")
  try {
    return JSON.parse(text.slice(start, text.lastIndexOf("}") + 1))
  } catch {
    // 尾部杂质（如流式末块重复字符）或对象后还有文本：取首个括号平衡的完整 JSON 值
    return parseFirstBalancedJsonOrRepair(text.slice(start), mode)
  }
}

/**
 * 平衡扫描 + **截断抢救**（H7，2026-09-19）：先按原口径取首个括号平衡对象；失败时尝试
 * 「补齐缺失的闭合符」再解析一次（`completeTruncatedJson`）。
 *
 * 抢救保持**保守**：只在闭合符缺失/字符串未闭合这类"截断"形态下补齐；结构异常
 * （多余闭括号、`{`/`[` 交错误配）直接放弃。失败时抛**原始**错误对象 ⇒ 错误文案与
 * 判据不变（`no brace-balanced JSON object found in the output` 仍是不可解析产物的结论），
 * 既有调用方（agent-loop 的 protocol error 路径 + `salvageCommand`）行为不受影响。
 */
function parseFirstBalancedJsonOrRepair(text: string, mode: ExtractJsonOptions["truncationRepair"] = "generic"): unknown {
  let balancedError: unknown
  try {
    return parseFirstBalancedJson(text)
  } catch (e) {
    balancedError = e
  }
  if (mode === "bare-final-only") {
    const repaired = repairBareFinalCommand(text)
    if (repaired !== null) return repaired
    throw balancedError
  }
  const completed = completeTruncatedJson(text)
  if (completed !== null) {
    try {
      return JSON.parse(completed)
    } catch {
      // 补齐后仍不可解析（截断点落在键名/字面量中间等）→ 走原错误
    }
  }
  throw balancedError
}

/**
 * 截断 JSON 的**括号配平补齐**（H7）：扫描 text，若在 EOF 处仍有未闭合的 `{` / `[`
 * （或未闭合的字符串字面量），返回「原样 + 缺失闭合符」的候选文本；否则返回 null。
 *
 * 判据（从严，宁不救不误救）：
 * - 闭括号多于开括号、或 `{`/`[` 与闭括号交错误配 ⇒ null（不是截断，是坏结构）；
 * - 本就平衡且不在字符串内 ⇒ null（不是截断，原平衡扫描已覆盖）；
 * - 未闭合字符串：先丢掉末尾悬挂的反斜杠（否则补的引号会被转义掉）再补 `"`；
 * - 只**追加**闭合符，不裁剪内容。两条候选：① 直接追加；② 先去掉末尾悬空逗号/空白
 *   再追加（覆盖 `{"a":1,` 与 `{"a":[1,` 这两种截断）。
 *
 * 安全性：候选必须能被 `JSON.parse` 解析才返回 ⇒ 不可能凭空造出一个"看似合理"的对象。
 * 导出仅为回归测试（llm.test.ts 用合成截断串逐形态断言）。
 */
export function completeTruncatedJson(text: string): string | null {
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if (ch === "}" || ch === "]") {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return null
      stack.pop()
    }
  }
  if (stack.length === 0 && !inString) return null
  let head = text
  if (inString) {
    if (escaped) head = head.slice(0, -1)
    head += '"'
  }
  const closers = [...stack].reverse().join("")
  const candidates = [`${head}${closers}`, `${head.replace(/[,\s]+$/, "")}${closers}`]
  for (const candidate of candidates) {
    try {
      JSON.parse(candidate)
      return candidate
    } catch {
      // 试下一条候选
    }
  }
  return null
}

/**
 * 受限的 **bare final 截断修复**（P1-7 复核）。
 *
 * 只处理「完整原文后缺少必要数量的 `}`」这一种形态：
 * - 扫描结束仍在字符串内 / 有 `[` 未闭合 / 闭括号多出或交错误配 ⇒ null；
 * - 本就平衡 ⇒ null（不是截断）；
 * - 只**追加**缺失的 `}`，不删除尾部字符、不去逗号、不补引号；
 * - 补齐后必须能 `JSON.parse`，且是普通对象且 `action === "final"`；否则 null。
 *
 * 因此非 final 对象、尾部散文、数组/字符串畸形、多余 `}` 都不会被这条修复救回。
 * 导出供回归测试与 agent-loop 的 patch 命令通道复用。
 */
export function repairBareFinalCommand(text: string): Record<string, unknown> | null {
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") stack.push("}")
    else if (ch === "[") stack.push("]")
    else if (ch === "}" || ch === "]") {
      if (stack.length === 0 || stack[stack.length - 1] !== ch) return null
      stack.pop()
    }
  }
  if (inString || stack.length === 0 || stack.some((closer) => closer !== "}")) return null
  // 复核收紧：只允许在「结构值已完整」的位置补 `}`——最后一个非空白字符必须是 `}` 或 `]`。
  // 数字/字符串/逗号/冒号处截断（如末尾 `"confidence":0`）一律不补，否则会把半截字面量
  // 补成一个"看似合法"的对象。真实形态（24 条 verdict 以 `]` 收尾、只缺外层 `}`）仍可修。
  const lastNonWhitespace = text.replace(/\s+$/, "").slice(-1)
  if (lastNonWhitespace !== "}" && lastNonWhitespace !== "]") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text + "}".repeat(stack.length))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  return record.action === "final" ? record : null
}

/** 扫描首个括号平衡的完整 JSON 对象（正确跳过字符串字面量与转义） */
function parseFirstBalancedJson(text: string): unknown {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return JSON.parse(text.slice(0, i + 1))
    }
  }
  throw new Error("no brace-balanced JSON object found in the output")
}
