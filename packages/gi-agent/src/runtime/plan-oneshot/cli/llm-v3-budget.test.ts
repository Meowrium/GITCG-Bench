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
 * `cli/llm.ts` 在**真实 HTTP 派发边界**接入 V3 预算台账的测试（仅本机：mock fetch 与 127.0.0.1 断连；
 * 不请求远端，台账只写临时目录）。
 *
 * 口径：
 * - 缺省（`GI_V3_BUDGET_DIR` 未设置）⇒ 行为与改动前一致，无台账副作用；
 * - 设置 ⇒ **每次派发先预留**（input 上界 + max output + 一次 call）；超限/白名单不满足
 *   **不调用 fetch**；
 * - 真实 usage 核销并退还差额；缺 usage 保守不退；
 * - 失败 / 重试 / 丢弃分别计数；台账不可用（未初始化/损坏）⇒ 明确报错且不重试。
 */

import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BudgetLedger, resetBudgetLedgerCacheForTests, type BudgetConfigInput } from "../evolution/v3-budget.js"
import { LlmBudgetRefusedError, LlmModelNotAuthorizedError, chatCompletion } from "./llm.js"

const ENV_KEYS = [
  "GI_V3_BUDGET_DIR",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
  "OPENAI_MAX_TOKENS",
  "qwen_max_completion_tokens",
  "mimo_max_completion_tokens",
  "glm_max_tokens",
  "deepseek_max_tokens",
  "minimax_max_tokens",
  "mimimax_max_tokens",
  "LLM_TIMEOUT_MS",
] as const

const savedEnv = new Map<string, string | undefined>()
const createdDirs: string[] = []

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
  process.env.OPENAI_API_KEY = "test-key"
  process.env.OPENAI_BASE_URL = "https://api.test.example/v1"
  process.env.OPENAI_MODEL = "test-model"
  resetBudgetLedgerCacheForTests()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  resetBudgetLedgerCacheForTests()
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-llm-budget-"))
  createdDirs.push(dir)
  return dir
}

/** 建一个临时台账并把 `GI_V3_BUDGET_DIR` 指向它（等价于编排器初始化 + 子进程环境） */
async function useLedger(config: BudgetConfigInput = {}): Promise<{ dir: string; ledger: BudgetLedger }> {
  const dir = await tempDir()
  const ledger = await BudgetLedger.init({ dir, ...config })
  process.env.GI_V3_BUDGET_DIR = dir
  resetBudgetLedgerCacheForTests()
  return { dir, ledger }
}

function okResponse(body: Record<string, unknown>): Response {
  return Response.json(body)
}

function usageResponse(usage: Record<string, number>): Response {
  return okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage })
}

function stubFetch(handler: (url: unknown, init: unknown) => Promise<Response>): ReturnType<typeof vi.fn> {
  const stub = vi.fn(handler)
  vi.stubGlobal("fetch", stub)
  return stub
}

/** 把 llm.ts 内部的退避 sleep 变成「下一个宏任务」，避免测试真的等 15s（不 mock 其它计时器） */
function stubImmediateRetryDelay(): void {
  const immediate = ((callback: (...args: unknown[]) => void) => {
    queueMicrotask(() => callback())
    return 0
  }) as unknown as typeof setTimeout
  vi.stubGlobal("setTimeout", immediate)
}

const oneMessage = [{ role: "user" as const, content: "hello" }]

describe("缺省路径（GI_V3_BUDGET_DIR 未设置）", () => {
  it("请求照常发出，不写台账、不需要初始化", { timeout: 60_000 }, async () => {
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16 })
    expect(result.content).toBe("{}")
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect(process.env.GI_V3_BUDGET_DIR).toBeUndefined()
  })
})

describe("预留 → 真实 usage 核销", () => {
  it("成功响应按实际 token 结算（预留差额自动退回）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5, maxTokens: 10_000 })
    stubFetch(async () => usageResponse({ prompt_tokens: 3, completion_tokens: 4 }))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16 })
    expect(result.content).toBe("{}")
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(1)
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(7)
    expect(snapshot.totals.usageMissing).toBe(0)
    expect(snapshot.openCalls).toBe(0)
    // 预留 8（input 上界 ≥ minInputTokens）+ 16（max output）= 24，核销后只占 7
    expect(snapshot.committed.tokens).toBe(7)
  })

  it("流式响应同样在读完正文后核销（SSE usage）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubFetch(async () => new Response('data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":5}}\n\n'))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16, stream: true })
    expect(result.content).toBe("{}")
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(7)
    expect(snapshot.openCalls).toBe(0)
  })

  it("缺 usage ⇒ 保守不退（按预留上界计入，usageMissing 计数）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubFetch(async () => okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }))
    await chatCompletion({ messages: oneMessage, maxTokens: 16 })
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.usageMissing).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(0)
    expect(snapshot.totals.tokensUpperBound).toBeGreaterThanOrEqual(8 + 16)
    expect(snapshot.openCalls).toBe(0)
    expect(snapshot.committed.tokens).toBe(snapshot.totals.tokensUpperBound)
  })
})

describe("超限 / 白名单：在 fetch 之前拒绝", () => {
  it("call 上限用尽 ⇒ 第二次调用抛 LlmBudgetRefusedError，fetch 只发过一次", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 1 })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    const refusal = chatCompletion({ messages: oneMessage, maxTokens: 8 })
    await expect(refusal).rejects.toBeInstanceOf(LlmBudgetRefusedError)
    await expect(refusal).rejects.toThrow(/call-limit/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    expect((await ledger.snapshot()).totals.callsSettled).toBe(1)
  })

  it("token 上限不足 ⇒ 拒绝，fetch 从不调用", { timeout: 60_000 }, async () => {
    await useLedger({ maxTokens: 10 })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 32 })).rejects.toThrow(/token-limit/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("模型白名单不满足 ⇒ 拒绝，fetch 从不调用", { timeout: 60_000 }, async () => {
    await useLedger({ allowedModels: ["official-model"] })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/model-not-allowed/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("端点 host 白名单不满足 ⇒ 拒绝，fetch 从不调用", { timeout: 60_000 }, async () => {
    await useLedger({ allowedEndpointHosts: ["api.official.example"] })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/endpoint-not-allowed/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("人民币上限 + 单价 ⇒ 超预算不发；缺单价直接拒绝", { timeout: 60_000 }, async () => {
    await useLedger({ maxCny: 0.000001, pricing: { "test-model": { inputCnyPerMillionTokens: 100, outputCnyPerMillionTokens: 100 } } })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/cny-limit/)
    expect(fetchStub).not.toHaveBeenCalled()

    await useLedger({ maxCny: 10 })
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/pricing-missing/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("预算拒绝不触发 onRequest（不是一次真实派发），也不重试", { timeout: 60_000 }, async () => {
    await useLedger({ maxCalls: 1 })
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    const onRequest = vi.fn()
    await chatCompletion({ messages: oneMessage, maxTokens: 8, onRequest })
    expect(onRequest).toHaveBeenCalledTimes(1)
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8, onRequest })).rejects.toThrow(/call-limit/)
    expect(onRequest).toHaveBeenCalledTimes(1)
    expect(fetchStub).toHaveBeenCalledTimes(1)
  })
})

describe("失败 / 重试 / 丢弃计入", () => {
  it("派发抛错 ⇒ 记一次失败（上界保守占用），不再重试（singleRequest）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    const fetchStub = stubFetch(async () => { throw new Error("socket hang up") })
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 16, singleRequest: true })).rejects.toThrow(/socket hang up/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.totals.callsSettled).toBe(0)
    expect(snapshot.totals.tokensUpperBound).toBeGreaterThanOrEqual(8 + 16)
    expect(snapshot.openCalls).toBe(0)
  })

  it("5xx 重试：每次派发各记一笔（首次失败 + 第二次成功），callsRetried 计数", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubImmediateRetryDelay()
    let calls = 0
    const fetchStub = stubFetch(async () => {
      calls++
      return calls === 1 ? new Response("server is busy", { status: 503 }) : usageResponse({ prompt_tokens: 2, completion_tokens: 3 })
    })
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16 })
    expect(result.content).toBe("{}")
    expect(fetchStub).toHaveBeenCalledTimes(2)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(2)
    expect(snapshot.totals.callsRetried).toBe(1)
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(5)
    expect(snapshot.openCalls).toBe(0)
  })

  it("非流式 resp.json 首次 terminated：旧预留核销后重试，第二次成功结算", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubImmediateRetryDelay()
    let calls = 0
    const fetchStub = stubFetch(async () => {
      calls++
      if (calls === 1) {
        const response = Response.json({ choices: [{ message: { content: "unreachable" } }] })
        Object.defineProperty(response, "json", { value: async () => { throw new TypeError("terminated") } })
        return response
      }
      return usageResponse({ prompt_tokens: 2, completion_tokens: 3 })
    })
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16 })
    expect(result.content).toBe("{}")
    expect(fetchStub).toHaveBeenCalledTimes(2)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsReserved).toBe(2)
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.totals.callsRetried).toBe(1)
    expect(snapshot.totals.callsSettled).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(5)
    expect(snapshot.openCalls).toBe(0)
  })

  it("流式空正文 ⇒ 计入丢弃（有 usage 时按实际计费），不重发", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    const fetchStub = stubFetch(async () => new Response('data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":2,"completion_tokens":0}}\n\ndata: [DONE]\n\n'))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 16, stream: true, singleRequest: true })
    expect(result.content).toBe("")
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsDiscarded).toBe(1)
    expect(snapshot.totals.tokensSettled).toBe(2)
    expect(snapshot.openCalls).toBe(0)
  })

  it("非法 JSON 响应体 ⇒ 记失败，异常原样上抛", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubFetch(async () => new Response("not json", { status: 200 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 16, singleRequest: true })).rejects.toThrow()
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsFailed).toBe(1)
    expect(snapshot.openCalls).toBe(0)
  })
})

describe("逐 reservation 的持久 transport transcript", () => {
  it("回环连续模拟无响应、流中断和成功：覆盖每次预留，而不是只数成功轮", { timeout: 30_000 }, async () => {
    const { dir, ledger } = await useLedger({ maxCalls: 3 })
    const key = "synthetic-credential-only"
    const privateText = "synthetic-private-channel"
    const partial = "incomplete-visible-draft"
    const requestText = "synthetic-user-message"
    let received = 0
    const server = createServer((_req, res) => {
      if (++received === 1) return res.destroy() // did not receive even the headers
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`
      if (received === 2) {
        res.write(chunk({ choices: [{ delta: { content: partial, reasoning: privateText } }], usage: { prompt_tokens: 888 } }))
        // Leave enough time for fetch to resolve headers before the socket is reset.
        setTimeout(() => res.destroy(), 100)
      } else {
        res.end(chunk({ choices: [{ delta: { content: "ok", reasoning_content: privateText }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0, raw: privateText }, unrecognized: key } }) + "data: [DONE]\n\n")
      }
    })
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
    try {
      const address = server.address()
      if (!address || typeof address === "string") throw new Error("missing loopback port")
      const ids: Array<string | null> = []
      // Keep native timers for HTTP, shorten only the production retry delays.
      const nativeTimeout = globalThis.setTimeout
      vi.stubGlobal("setTimeout", (fn: (...args: unknown[]) => void, delay: number, ...args: unknown[]) => nativeTimeout(fn, delay === 15_000 ? 1 : delay, ...args))
      const opts = { binding: { apiKey: key, baseUrl: `http://127.0.0.1:${address.port}`, ledger }, system: "local", user: requestText,
        model: "fixture", maxTokens: 32, stream: true, visibleContentOnly: true, onRequest: (id: string | null) => ids.push(id) }
      const reply = await chatCompletion(opts)
      expect(reply).toMatchObject({ content: "ok", reasoningContent: "" })
      for (const secret of [key, privateText, partial]) expect(JSON.stringify(reply)).not.toContain(secret)
      await expect(chatCompletion(opts)).rejects.toThrow(/call-limit/) // no extra row or dispatch
      const rows = await (await BudgetLedger.open(dir)).readCallTranscripts()
      expect(received).toBe(3)
      expect(ids).not.toContain(null)
      expect(new Set(ids).size).toBe(3)
      expect(rows.map(r => r.reservationId)).toEqual(ids)
      expect(rows).toMatchObject([
        { attempt: 0, outcome: "failed", failureStage: "dispatch" },
        { attempt: 1, outcome: "failed", failureStage: "stream-read", retryOf: ids[0] },
        { attempt: 2, outcome: "settled", retryOf: ids[1], modelAccepted: true },
      ])
      expect(rows[0]).not.toHaveProperty("usage")
      expect(rows[1]).not.toHaveProperty("usage") // neither fake zeros, partial counters, nor reservation upper bounds
      expect(rows[2].usage).toEqual({ prompt_tokens: 4, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 0 } })
      const persisted = await readFile(join(dir, "ledger.json"), "utf8")
      for (const secret of [key, privateText, partial, requestText]) expect(persisted).not.toContain(secret)
      expect(await ledger.snapshot()).toMatchObject({ openCalls: 0, totals: { callsReserved: rows.length, callsSettled: 1, callsFailed: 2, callsRetried: 2, tokensSettled: 7 } })
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it("绑定凭证为空不会借用已有环境密钥、预留或派发", async () => {
    const { ledger } = await useLedger()
    const dispatch = stubFetch(async () => { throw Error("unexpected dispatch") })
    await expect(chatCompletion({ binding: { apiKey: "", baseUrl: "http://127.0.0.1", ledger }, model: "fixture", messages: oneMessage })).rejects.toThrow(/OPENAI_API_KEY/)
    expect(dispatch).not.toHaveBeenCalled()
    expect(await ledger.readCallTranscripts()).toEqual([])
    expect(await ledger.snapshot()).toMatchObject({ openCalls: 0, totals: { callsReserved: 0 } })
  })

  it.each([
    ["http", () => new Response(new ReadableStream({ start(c) { c.error(Error("synthetic-secret")) } }), { status: 503 })],
    ["stream-read", () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')],
    ["json-read", () => Response.json(null)],
  ] as const)("singleRequest/%s: one failed receipt with no usage, no reconnect or open call", async (stage, response) => {
    const { ledger } = await useLedger()
    const dispatch = stubFetch(async () => response())
    const ids: Array<string | null> = []
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8, stream: true, singleRequest: true, onRequest: id => ids.push(id) })).rejects.toThrow()
    const rows = await ledger.readCallTranscripts()
    expect(dispatch).toHaveBeenCalledTimes(1)
    expect(rows.map(r => r.reservationId)).toEqual(ids)
    expect(rows).toMatchObject([{ attempt: 0, outcome: "failed", failureStage: stage }])
    expect(rows[0]).not.toHaveProperty("usage")
    expect(await ledger.snapshot()).toMatchObject({ openCalls: 0, totals: { callsReserved: 1, callsFailed: 1, callsRetried: 0, tokensSettled: 0 } })
  })
})

describe("重定向硬化（有台账时每个 fetch 都 redirect:error）", () => {
  it("重试路径的每次 fetch 都带 redirect:error（防 3xx 把请求带出白名单）", { timeout: 60_000 }, async () => {
    await useLedger({ maxCalls: 5 })
    stubImmediateRetryDelay()
    const inits: Array<Record<string, unknown>> = []
    let calls = 0
    stubFetch(async (_url, init) => {
      inits.push(init as Record<string, unknown>)
      calls++
      return calls === 1 ? new Response("busy", { status: 503 }) : usageResponse({ prompt_tokens: 1, completion_tokens: 1 })
    })
    await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    expect(inits.map((init) => init.redirect)).toEqual(["error", "error"])
  })

  it("流式重连的 fetch 同样带 redirect:error", { timeout: 60_000 }, async () => {
    await useLedger({ maxCalls: 5 })
    stubImmediateRetryDelay()
    const inits: Array<Record<string, unknown>> = []
    let calls = 0
    stubFetch(async (_url, init) => {
      inits.push(init as Record<string, unknown>)
      calls++
      // 第一次：没有 body 的「流」⇒ readSseStream 抛错 ⇒ 触发重连
      if (calls === 1) return new Response(null, { status: 200 })
      return new Response('data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n')
    })
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 8, stream: true })
    expect(result.content).toBe("{}")
    expect(inits.length).toBe(2)
    expect(inits.map((init) => init.redirect)).toEqual(["error", "error"])
  })

  it("缺省路径（无台账）不改变 redirect 行为", { timeout: 60_000 }, async () => {
    const inits: Array<Record<string, unknown>> = []
    stubFetch(async (_url, init) => {
      inits.push(init as Record<string, unknown>)
      return usageResponse({ prompt_tokens: 1, completion_tokens: 1 })
    })
    await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    expect(inits[0].redirect).toBeUndefined()
  })
})

describe("多字节与不安全端点的硬上限", () => {
  it("中文提示词按 UTF-8 字节 + framing 预留（不被 string.length 低估）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    const content = "中文".repeat(150) // 300 字 / 900 字节
    stubFetch(async () => okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }))
    await chatCompletion({ messages: [{ role: "user", content }], maxTokens: 32 })
    const snapshot = await ledger.snapshot()
    // 上界 = max(8, 900) + 64 + 16 = 980；+ maxOut 32 = 1012（缺 usage ⇒ 保守按上界计入）
    expect(snapshot.totals.tokensUpperBound).toBe(900 + 64 + 16 + 32)
  })

  it("配置了端点白名单时 http 端点 ⇒ 拒绝且 fetch 零调用", { timeout: 60_000 }, async () => {
    await useLedger({ allowedEndpointHosts: ["api.test.example"] })
    process.env.OPENAI_BASE_URL = "http://api.test.example/v1"
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/endpoint-insecure/)
    expect(fetchStub).not.toHaveBeenCalled()
  })

  it("活锁（同机 pid 存活）⇒ fail closed，fetch 零调用、不重试", { timeout: 60_000 }, async () => {
    const { dir } = await useLedger({ lockTimeoutMs: 100, staleLockMs: 1 })
    const lockDir = join(dir, ".lock")
    await mkdir(lockDir)
    await writeFile(join(lockDir, "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "live", startedAt: new Date().toISOString() }), "utf-8")
    const old = new Date(Date.now() - 10 * 60_000)
    await utimes(lockDir, old, old)
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/ledger-error/)
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/fail closed/i)
    expect(fetchStub).not.toHaveBeenCalled()
  })
})

describe("付费隔离：响应 model 与授权不符（loopback mock payload）", () => {
  function modelResponse(responseModel: string | undefined, usage: Record<string, number>): Response {
    return Response.json({
      ...(responseModel !== undefined ? { model: responseModel } : {}),
      choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
      usage,
    })
  }

  it("非流式响应 model 不在授权集 ⇒ 拒绝、不采纳、不重试（fetch 只发一次），并按上界计费", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5, allowedModels: ["test-model"] })
    const fetchStub = stubFetch(async () => modelResponse("substitute-model", { prompt_tokens: 3, completion_tokens: 4 }))
    const call = chatCompletion({ messages: oneMessage, maxTokens: 8 })
    await expect(call).rejects.toBeInstanceOf(LlmModelNotAuthorizedError)
    await expect(call).rejects.toThrow(/model-not-authorized/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelMismatch).toBe(1)
    expect(snapshot.totals.callsRetried).toBe(0)
    // 未授权模型的真实账单未知 ⇒ 按预留上界保守计费（不是 3+4）
    expect(snapshot.totals.tokensSettled).toBe(0)
    expect(snapshot.totals.tokensUpperBound).toBeGreaterThan(0)
    expect(snapshot.openCalls).toBe(0)
  })

  it("allowedResponseModels 显式授权官方别名后放行", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5, allowedModels: ["test-model"], allowedResponseModels: ["test-model-20260101"] })
    stubFetch(async () => modelResponse("test-model-20260101", { prompt_tokens: 2, completion_tokens: 3 }))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    expect(result.content).toBe("{}")
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.tokensSettled).toBe(5)
    expect(snapshot.totals.callsModelMismatch).toBe(0)
  })

  it("流式响应 model 不在授权集 ⇒ 拒绝且不重连（fetch 只发一次）", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5, allowedModels: ["test-model"] })
    const fetchStub = stubFetch(async () => new Response('data: {"model":"substitute-model","choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8, stream: true })).rejects.toThrow(/model-not-authorized/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelMismatch).toBe(1)
    expect(snapshot.openCalls).toBe(0)
  })

  it("有计费硬限但响应完全不给 model ⇒ 拒绝（算已派发、保守计费），不免费重试", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({
      maxCalls: 5,
      maxCny: 10,
      allowedModels: ["test-model"],
      pricing: { "test-model": { inputCnyPerMillionTokens: 1, outputCnyPerMillionTokens: 1 } },
    })
    const fetchStub = stubFetch(async () => modelResponse(undefined, { prompt_tokens: 2, completion_tokens: 2 }))
    await expect(chatCompletion({ messages: oneMessage, maxTokens: 8 })).rejects.toThrow(/model-unverifiable/)
    expect(fetchStub).toHaveBeenCalledTimes(1)
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelUnverifiable).toBe(1)
    expect(snapshot.totals.callsReserved).toBe(1)
    expect(snapshot.openCalls).toBe(0)
  })

  it("legacy：无 allowedModels（仅限额）时任意/缺失响应 model 都放行", { timeout: 60_000 }, async () => {
    const { ledger } = await useLedger({ maxCalls: 5 })
    stubFetch(async () => modelResponse("whatever-model", { prompt_tokens: 2, completion_tokens: 2 }))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    expect(result.content).toBe("{}")
    const snapshot = await ledger.snapshot()
    expect(snapshot.totals.callsModelMismatch).toBe(0)
    expect(snapshot.totals.tokensSettled).toBe(4)
  })

  it("无台账（缺省路径）时同样不因响应 model 报错", { timeout: 60_000 }, async () => {
    stubFetch(async () => modelResponse("completely-different", { prompt_tokens: 1, completion_tokens: 1 }))
    const result = await chatCompletion({ messages: oneMessage, maxTokens: 8 })
    expect(result.content).toBe("{}")
  })
})

describe("台账不可用 ⇒ 明确报错且不重试（绝不静默放开额度）", () => {
  it("目录未初始化 ⇒ 拒绝且 fetch 零调用", { timeout: 60_000 }, async () => {
    const dir = await tempDir()
    process.env.GI_V3_BUDGET_DIR = dir
    resetBudgetLedgerCacheForTests()
    const fetchStub = stubFetch(async () => usageResponse({ prompt_tokens: 1, completion_tokens: 1 }))
    const pending = chatCompletion({ messages: oneMessage, maxTokens: 8 })
    await expect(pending).rejects.toBeInstanceOf(LlmBudgetRefusedError)
    await expect(pending).rejects.toThrow(/ledger-error/)
    expect(fetchStub).not.toHaveBeenCalled()
  })
})
