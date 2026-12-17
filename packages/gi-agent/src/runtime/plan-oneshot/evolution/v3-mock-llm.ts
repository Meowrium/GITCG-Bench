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
 * `v3-mock-llm` — 只绑 **loopback** 的 OpenAI 兼容假端点（离线集成测试专用）。
 *
 * ## 为什么是 HTTP 假端点而不是"注入假产物"
 *
 * V3 的 `author` / `reflect` / `rewrite` 都是**真实 CLI 子进程**（`v3-actors.ts` 的
 * `spawnV3Command` 拼 `node <gnx> <cli> -- …`）。要让真实模型回路跑起来又不花钱，唯一
 * 正确的切面是**传输层**：子进程仍走真实的 `chatCompletion`
 * （`cli/llm.ts:333` 读 `OPENAI_BASE_URL`），只是 base URL 指向本模块起的本地服务器。
 * 因此被测链路里"解析模型输出 → 校验 → 落盘 → 批跑 → 读数 → 闸"全部是生产代码；
 * 只有 `messages` 的**返回内容**是脚本化的。**不存在**"直接把最终产物塞进输出目录"的旁路。
 *
 * ## 三条硬保证（每条都有对应断言）
 *
 * 1. **只绑 127.0.0.1 / ::1**：`listen({ host: "127.0.0.1", port: 0 })`，端口由内核分配；
 *    `url` 恒为 `http://127.0.0.1:<port>`，测试把它写进子进程 env 的 `OPENAI_BASE_URL`。
 * 2. **拒绝一切非 `/chat/completions` 路径**：其余请求 404 并**计数**，测试断言为 0。
 * 3. **记录每次派发**：请求体（model/messages/max_tokens/temperature）与响应摘要都留档，
 *    测试据此断言"调用次数 = 脚本长度"以及"请求里没有生产密钥"。
 *
 * ## 响应形状
 *
 * 非流式 OpenAI 兼容响应：
 * `{ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: {…} }`。
 * `usage` 必须给（`v3-budget.ts` 的 `settleCall` 缺 usage 时按预留上界**保守**记账，
 * 会把 token 预算一次性吃光——那不是我们想测的东西）。
 *
 * ## 与预算台账的关系
 *
 * 子进程里 `GI_V3_BUDGET_DIR` 由 `buildV3ChildEnv` 注入，所以每次派发都会先 `reserveCall`。
 * 本模块因此**不碰**台账，只负责按脚本回包；台账的拒绝（`LlmBudgetRefusedError`）会真实地
 * 让 CLI 失败——那是被测行为的一部分，不在这里绕过。
 */

import { createHash } from "node:crypto"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

/** 一次脚本化的助手回复（`content` 即模型输出正文，字符串里放 JSON） */
export interface ScriptedReply {
  /** 模型输出正文（author/reflect/rewrite 的 JSON 命令） */
  readonly content: string
  /** 可选：模拟推理通道内容（部分路径会记录 reasoning） */
  readonly reasoningContent?: string
  /** 可选：finish_reason（缺省 `stop`；用 `length` 可模拟被截断） */
  readonly finishReason?: string
  /** 可选：显式拒答标记 */
  readonly refusal?: string
  /** 可选：覆盖 usage（缺省按正文长度给一个确定值） */
  readonly usage?: { readonly promptTokens: number; readonly completionTokens: number; readonly cachedPromptTokens?: number }
}

/** 一次已记录派发的摘要（断言用） */
export interface MockRequestRecord {
  readonly index: number
  readonly method: string
  readonly path: string
  readonly model: string | null
  readonly messageCount: number
  /** 请求里的 system 正文长度（用于断言"提示词确实来自生产代码"） */
  readonly systemChars: number
  /** 最后一条 user 正文的前若干字符（诊断用，截断保存） */
  readonly userPreview: string
  readonly maxTokens: number | null
  /** 本次命中的会话键（阶段分流用；诊断与断言都看它） */
  readonly sessionKey: string
  /** 该会话内的第几轮（0-based） */
  readonly turnInSession: number
  readonly selectedReplyIndex: number
}

export interface MockLlmOptions {
  /**
   * 按"会话"分组的脚本化回复序列。
   *
   * **为什么需要分组**：V3 的一次 run 里 `author-general`、`author-single`、`reflect`、`rewrite`
   * 都是独立 CLI 子进程，但它们共用同一个 `OPENAI_BASE_URL`。每个子进程都从**自己的第 1 轮**
   * 开始（例如 author 的三轮固定是 `route_compare → draft → final`），若全局用一个游标，
   * 后一个阶段就会从上一个阶段中断处继续读脚本，表现为 `status=out-of-order`（首轮不是对照）。
   *
   * 因此按"会话键"分流：缺省会话键 = 请求里 **system 正文的 sha256**（每个阶段的 system
   * 提示词都不同，因此天然一阶段一序列）；也可以用 `sessionKeyOf` 自定义更细的键
   * （例如把 Single 的对手标签也纳入）。
   */
  readonly replies: readonly ScriptedReply[] | Readonly<Record<string, readonly ScriptedReply[]>>
  /**
   * 自定义会话键（入参是本次请求的解析结果）。
   *
   * 缺省实现 = `sha256(system 正文)`；返回 `null` 表示"不要分流，用 `"default"` 这一个键"。
   */
  readonly sessionKeyOf?: (request: { readonly systemContent: string; readonly messages: readonly { role: string; content: string }[] }) => string | null
  /** 每条回复的 usage 缺省值（缺省 1000/500） */
  readonly defaultUsage?: { readonly promptTokens: number; readonly completionTokens: number }
  /** 单次请求体上限（字节；缺省 32 MiB，防止病态输入把内存吃光） */
  readonly maxBodyBytes?: number
}

export interface MockLlm {
  /** `http://127.0.0.1:<port>`（写进子进程 `OPENAI_BASE_URL`） */
  readonly url: string
  /** 每次派发的记录（按到达顺序） */
  readonly requests: readonly MockRequestRecord[]
  /** 非 `/chat/completions` 的请求计数（必须为 0） */
  readonly rejectedPathCount: number
  /** 非 POST 的请求计数（必须为 0） */
  readonly rejectedMethodCount: number
  /** 收到但无法解析的请求体计数 */
  readonly malformedBodyCount: number
  /** 期望的派发次数（= 脚本长度；测试据此断言调用没多也没少） */
  readonly expectedCalls: number
  close(): Promise<void>
}

const CHAT_PATH = "/chat/completions"

/** 从 OpenAI 兼容请求体里取消息数组（只做形状防御，不做业务校验） */
function messagesOf(body: unknown): { role: string; content: string }[] {
  if (typeof body !== "object" || body === null) return []
  const raw = (body as { messages?: unknown }).messages
  if (!Array.isArray(raw)) return []
  const out: { role: string; content: string }[] = []
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const role = typeof (item as { role?: unknown }).role === "string" ? (item as { role: string }).role : "user"
    const content = typeof (item as { content?: unknown }).content === "string" ? (item as { content: string }).content : ""
    out.push({ role, content })
  }
  return out
}

/** 读取请求体（带上限；超限直接销毁连接，避免把测试进程拖死） */
function readBody(request: IncomingMessage, limitBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > limitBytes) {
        rejectBody(new Error(`request body exceeds ${limitBytes} bytes`))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf-8")))
    request.on("error", rejectBody)
  })
}

/**
 * 起一个只在 loopback 上监听的 OpenAI 兼容假端点。
 *
 * 失败即抛（端口绑定失败、脚本为空都不静默降级）——"测试没起来却看起来通过"是最坏的结果。
 */
export async function startMockLlm(options: MockLlmOptions): Promise<MockLlm> {
  const scripts: Record<string, readonly ScriptedReply[]> = Array.isArray(options.replies)
    ? { default: options.replies as readonly ScriptedReply[] }
    : (options.replies as Record<string, readonly ScriptedReply[]>)
  const scriptEntries = Object.entries(scripts)
  if (scriptEntries.length === 0) throw new Error("MockLlm 需要至少一条脚本化回复（否则真实 CLI 会立刻协议失败）")
  for (const [key, script] of scriptEntries) {
    if (script.length === 0) throw new Error(`MockLlm 的脚本 ${JSON.stringify(key)} 为空（该阶段的真实 CLI 会立刻协议失败）`)
  }
  const defaultScript = scripts["default"] ?? scriptEntries[0]![1]
  const maxBodyBytes = options.maxBodyBytes ?? 32 * 1024 * 1024
  const defaultUsage = options.defaultUsage ?? { promptTokens: 1000, completionTokens: 500 }
  const requests: MockRequestRecord[] = []
  /** 每个会话（阶段）自己的轮次游标：这是"一阶段一序列"的落点 */
  const cursors = new Map<string, number>()
  let rejectedPathCount = 0
  let rejectedMethodCount = 0
  let malformedBodyCount = 0

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const path = (request.url ?? "").split("?")[0] ?? ""
      if (path !== CHAT_PATH) {
        rejectedPathCount++
        response.writeHead(404, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: `mock endpoint only serves ${CHAT_PATH} (got ${path})` } }))
        return
      }
      if (request.method !== "POST") {
        rejectedMethodCount++
        response.writeHead(405, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: `mock endpoint requires POST (got ${request.method})` } }))
        return
      }
      let raw: string
      try {
        raw = await readBody(request, maxBodyBytes)
      } catch (error) {
        malformedBodyCount++
        response.writeHead(413, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
        return
      }
      let body: unknown = null
      try {
        body = JSON.parse(raw) as unknown
      } catch {
        malformedBodyCount++
        response.writeHead(400, { "Content-Type": "application/json" })
        response.end(JSON.stringify({ error: { message: "request body is not JSON" } }))
        return
      }

      const index = requests.length
      const messages = messagesOf(body)
      const system = messages.find((message) => message.role === "system")
      const lastUser = [...messages].reverse().find((message) => message.role === "user")
      // 会话键：缺省按 **system + 首条 user** 的指纹分流。
      // 只取 system 不够：author 的 General 与 Single 两阶段共用同一份 system 提示词，区别在
      // user 段（Single 会附加 `# Opponent deck (known, …)`）。用 system+user 才能一阶段一序列，
      // 否则 Single 会接着 General 的游标往下读，首轮就变成 draft（表现 `status=out-of-order`）。
      const firstUser = messages.find((message) => message.role === "user")
      const customKey = options.sessionKeyOf?.({ systemContent: system?.content ?? "", messages })
      const sessionKey = customKey === null
        ? "default"
        : customKey ?? createHash("sha256")
          .update(`${system?.content ?? ""}\u0000${firstUser?.content ?? ""}`)
          .digest("hex")
          .slice(0, 16)
      const turnInSession = cursors.get(sessionKey) ?? 0
      cursors.set(sessionKey, turnInSession + 1)
      const script = scripts[sessionKey] ?? defaultScript
      // 脚本用尽后重复最后一条：这样"多调了一次"不会变成 500，而是被 requests 长度暴露出来
      const replyIndex = Math.min(turnInSession, script.length - 1)
      const reply = script[replyIndex]!
      const usage = reply.usage ?? {
        promptTokens: defaultUsage.promptTokens,
        completionTokens: reply.content.length > 0 ? Math.max(1, Math.ceil(reply.content.length / 4)) : defaultUsage.completionTokens,
      }
      requests.push({
        index,
        method: request.method ?? "",
        path,
        model: typeof (body as { model?: unknown }).model === "string" ? (body as { model: string }).model : null,
        messageCount: messages.length,
        systemChars: system?.content.length ?? 0,
        userPreview: (lastUser?.content ?? "").slice(0, 200),
        maxTokens: typeof (body as { max_tokens?: unknown }).max_tokens === "number"
          ? (body as { max_tokens: number }).max_tokens
          : typeof (body as { max_completion_tokens?: unknown }).max_completion_tokens === "number"
            ? (body as { max_completion_tokens: number }).max_completion_tokens
            : null,
        sessionKey,
        turnInSession,
        selectedReplyIndex: replyIndex,
      })

      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({
        id: `mock-${index}`,
        object: "chat.completion",
        model: typeof (body as { model?: unknown }).model === "string" ? (body as { model: string }).model : "mock",
        choices: [{
          index: 0,
          message: {
            role: "assistant",
            content: reply.content,
            ...(reply.reasoningContent !== undefined ? { reasoning_content: reply.reasoningContent } : {}),
            ...(reply.refusal !== undefined ? { refusal: reply.refusal } : {}),
          },
          finish_reason: reply.finishReason ?? "stop",
        }],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.promptTokens + usage.completionTokens,
          prompt_cache_hit_tokens: reply.usage?.cachedPromptTokens ?? 0,
          prompt_cache_miss_tokens: usage.promptTokens - (reply.usage?.cachedPromptTokens ?? 0),
        },
      }))
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }))
    })
  })

  await new Promise<void>((resolveListening, rejectListening) => {
    server.once("error", rejectListening)
    // 只绑 loopback：不监听 0.0.0.0 / ::，因此本机之外无法连上（"只接触 loopback"的机械保证）
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      server.removeListener("error", rejectListening)
      resolveListening()
    })
  })
  const address = server.address() as AddressInfo | null
  if (address === null || typeof address === "string") {
    await new Promise<void>((done) => server.close(() => done()))
    throw new Error("MockLlm 无法取得监听端口（listen 成功但 address() 为空）")
  }
  const url = `http://127.0.0.1:${address.port}`

  return {
    url,
    get requests() { return requests },
    get rejectedPathCount() { return rejectedPathCount },
    get rejectedMethodCount() { return rejectedMethodCount },
    get malformedBodyCount() { return malformedBodyCount },
    // 期望派发次数 = 所有会话脚本长度之和（测试据此断言调用没多也没少）
    expectedCalls: scriptEntries.reduce((sum, [, script]) => sum + script.length, 0),
    close: () => new Promise<void>((done, fail) => {
      server.close((error) => (error ? fail(error) : done()))
    }),
  }
}
