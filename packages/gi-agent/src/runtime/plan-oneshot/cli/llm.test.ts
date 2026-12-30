import { describe, expect, it, vi } from "vitest"

import {
  chatCompletion,
  completeTruncatedJson,
  extractJson,
  maxTokensParamFor,
  missingResponseFields,
  parseFiniteNumberFlag,
  parsePositiveIntFlag,
  readSseStream,
  resolveMaxTokens,
  resolveMaxTokensDetail,
  sha256Hex,
} from "./llm.js"
import { buildPromptRecord, promptSha256 } from "./plan-prompts.js"

describe("resolveMaxTokens（--max-tokens > env > 默认值）", () => {
  const ENV_KEYS = ["OPENAI_MAX_TOKENS", "OPENAI_MODEL", "qwen_max_completion_tokens", "mimo_max_completion_tokens", "glm_max_tokens", "deepseek_max_tokens", "minimax_max_tokens", "mimimax_max_tokens"] as const

  function withCleanEnv<T>(fn: () => T): T {
    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))
    for (const k of ENV_KEYS) delete process.env[k]
    try {
      return fn()
    } finally {
      for (const k of ENV_KEYS) {
        const v = saved.get(k)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  it("CLI 旗标优先于一切 env", () => {
    withCleanEnv(() => {
      process.env.OPENAI_MAX_TOKENS = "99999"
      expect(resolveMaxTokens("12345", "deepseek-flash", 32768)).toBe(12345)
    })
  })

  it("OPENAI_MAX_TOKENS 为 canonical env（与模型无关）", () => {
    withCleanEnv(() => {
      process.env.OPENAI_MAX_TOKENS = "131072"
      expect(resolveMaxTokens(undefined, "deepseek-flash", 32768)).toBe(131072)
    })
  })

  it("按模型名匹配供应商变量（deepseek / qwen / mimo / glm）", () => {
    withCleanEnv(() => {
      process.env.deepseek_max_tokens = "384000"
      process.env.qwen_max_completion_tokens = "128000"
      process.env.mimo_max_completion_tokens = "128000"
      process.env.glm_max_tokens = "96000"
      expect(resolveMaxTokens(undefined, "deepseek-flash", 32768)).toBe(384000)
      expect(resolveMaxTokens(undefined, "qwen3.8-flash", 32768)).toBe(128000)
      expect(resolveMaxTokens(undefined, "mimo-v2.6-flash", 32768)).toBe(128000)
      expect(resolveMaxTokens(undefined, "mimo-v2.6-pro", 32768)).toBe(128000)
      expect(resolveMaxTokens(undefined, "glm-5.3", 32768)).toBe(96000)
      // OPENAI_MODEL 作 model 缺省来源
      process.env.OPENAI_MODEL = "deepseek-flash"
      expect(resolveMaxTokens(undefined, undefined, 32768)).toBe(384000)
    })
  })

  // 2026-10-22：此前 minimax 的 .env 变量无人读取（作者 CLI 恒用默认值，实测把思考截断在 32k）
  it("minimax 读 minimax_max_tokens，并兼容既有拼写 mimimax_max_tokens", () => {
    withCleanEnv(() => {
      process.env.minimax_max_tokens = "204800"
      expect(resolveMaxTokens(undefined, "minimax-m3.1-flash", 32768)).toBe(204800)
      // 两种拼法同时存在时以正确拼法为准
      process.env.mimimax_max_tokens = "4096"
      expect(resolveMaxTokens(undefined, "minimax-m3.1-flash", 32768)).toBe(204800)
      // 只有历史拼法时仍然生效（线上 .env 就是这一种）
      delete process.env.minimax_max_tokens
      expect(resolveMaxTokens(undefined, "minimax-m3.1-flash", 32768)).toBe(4096)
      // 不含 minimax 的模型走自己的分支/默认值（用无供应商变量的模型名，避免真实 .env 回填）
      expect(resolveMaxTokens(undefined, "gpt-4o", 32768)).toBe(32768)
    })
  })

  it("env 非法/非正数时回落调用方默认值（真实 .env 存在时全缺失形态不可测——loadDotEnvFallback 会回填）", () => {
    withCleanEnv(() => {
      process.env.OPENAI_MAX_TOKENS = "not-a-number"
      process.env.deepseek_max_tokens = "-100"
      expect(resolveMaxTokens(undefined, "deepseek-flash", 65536)).toBe(65536)
      process.env.deepseek_max_tokens = "0"
      expect(resolveMaxTokens(undefined, "deepseek-flash", 65536)).toBe(65536)
    })
  })

  // F9（2026-09-19）：CLI 值必须是正整数——旧行为把 NaN 原样透传（JSON 落成 max_tokens: null）
  it("F9：CLI 值非正整数直接抛错（NaN / 0 / 负数 / 小数），不再静默透传", () => {
    withCleanEnv(() => {
      for (const bad of ["abc", "", "0", "-5", "1.5", "  ", "Infinity"]) {
        expect(() => resolveMaxTokens(bad, "deepseek-flash", 65536), `expect throw for ${JSON.stringify(bad)}`).toThrow(/--max-tokens 必须是正整数/)
      }
      // 合法值照旧（含前导空白与指数写法——Number 的常规语义）
      expect(resolveMaxTokens("12345", "deepseek-flash", 65536)).toBe(12345)
      expect(resolveMaxTokens(" 4096 ", "deepseek-flash", 65536)).toBe(4096)
    })
  })
})

/**
 * CG-L5-06（2026-10-23）：上限的**取值出处**要能自证（写 `sampling.maxTokensSource`）。
 * 三来源的判定与 `resolveMaxTokens` 的数值链同一判据（后者改成了薄封装）。
 */
describe("resolveMaxTokensDetail（cli / env / fallback 三来源）", () => {
  const ENV_KEYS = ["OPENAI_MAX_TOKENS", "OPENAI_MODEL", "qwen_max_completion_tokens", "mimo_max_completion_tokens", "glm_max_tokens", "deepseek_max_tokens", "minimax_max_tokens", "mimimax_max_tokens"] as const

  function withCleanEnv<T>(fn: () => T): T {
    const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))
    for (const k of ENV_KEYS) delete process.env[k]
    try {
      return fn()
    } finally {
      for (const k of ENV_KEYS) {
        const v = saved.get(k)
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }

  it("CLI 优先：给 --max-tokens 时 source=cli，且不被任何 env 影响", () => {
    withCleanEnv(() => {
      process.env.OPENAI_MAX_TOKENS = "99999"
      process.env.deepseek_max_tokens = "384000"
      expect(resolveMaxTokensDetail("12345", "deepseek-flash", 32768)).toEqual({ value: 12345, source: "cli" })
    })
  })

  it("env 命中供应商变量：source=env（OPENAI_MAX_TOKENS 也是 env 通道）", () => {
    withCleanEnv(() => {
      // 无效的 canonical 值（被 envMaxTokens 跳过）同时挡住真实 .env 的回填
      process.env.OPENAI_MAX_TOKENS = "not-a-number"
      process.env.deepseek_max_tokens = "384000"
      expect(resolveMaxTokensDetail(undefined, "deepseek-flash", 32768)).toEqual({ value: 384000, source: "env" })
      process.env.OPENAI_MAX_TOKENS = "131072"
      expect(resolveMaxTokensDetail(undefined, "deepseek-flash", 32768)).toEqual({ value: 131072, source: "env" })
    })
  })

  it("env 无命中：source=fallback，value 即调用方默认值", () => {
    withCleanEnv(() => {
      // 用无供应商变量的模型名，避免真实 .env 回填（同既有 resolveMaxTokens 用例的做法）
      expect(resolveMaxTokensDetail(undefined, "gpt-4o", 65536)).toEqual({ value: 65536, source: "fallback" })
    })
  })

  it("非法 CLI 值仍抛错（与 resolveMaxTokens 同一判据，不因拆函数而放宽）", () => {
    withCleanEnv(() => {
      for (const bad of ["abc", "0", "-5", "1.5"]) {
        expect(() => resolveMaxTokensDetail(bad, "deepseek-flash", 65536), `expect throw for ${JSON.stringify(bad)}`).toThrow(/--max-tokens 必须是正整数/)
      }
    })
  })

  it("resolveMaxTokens 与 detail 的 value 逐例一致（薄封装不改行为）", () => {
    withCleanEnv(() => {
      process.env.deepseek_max_tokens = "384000"
      for (const [cli, model, fallback] of [
        ["12345", "deepseek-flash", 32768],
        [undefined, "deepseek-flash", 32768],
        [undefined, "gpt-4o", 65536],
      ] as const) {
        expect(resolveMaxTokens(cli, model, fallback)).toBe(resolveMaxTokensDetail(cli, model, fallback).value)
      }
    })
  })
})

describe("F9：数值旗标解析（--turns / --temperature）", () => {
  it("parsePositiveIntFlag：缺省回落，非正整数抛错", () => {
    expect(parsePositiveIntFlag("--turns", undefined, 1)).toBe(1)
    expect(parsePositiveIntFlag("--turns", "4", 1)).toBe(4)
    for (const bad of ["abc", "", "0", "-2", "2.5"]) {
      expect(() => parsePositiveIntFlag("--turns", bad, 1), `expect throw for ${JSON.stringify(bad)}`).toThrow(/--turns 必须是正整数/)
    }
  })

  it("parseFiniteNumberFlag：缺省回落，NaN/Infinity/空串抛错，0 与负数合法", () => {
    expect(parseFiniteNumberFlag("--temperature", undefined, 0.2)).toBe(0.2)
    expect(parseFiniteNumberFlag("--temperature", "0", 0.2)).toBe(0)
    expect(parseFiniteNumberFlag("--temperature", "1.35", 0.2)).toBe(1.35)
    for (const bad of ["abc", "", "  ", "NaN", "Infinity"]) {
      expect(() => parseFiniteNumberFlag("--temperature", bad, 0.2), `expect throw for ${JSON.stringify(bad)}`).toThrow(/--temperature 必须是有限数/)
    }
  })
})

describe("extractJson", () => {
  it("解析裸 JSON", () => {
    expect(extractJson('{"a": 1}')).toEqual({ a: 1 })
  })

  it("容忍尾部多余右括号（流式末块重复伪影）", () => {
    expect(extractJson('{"action":"draft","plan":{"rules":[]}}}')).toEqual({
      action: "draft",
      plan: { rules: [] },
    })
  })

  it("容忍对象后跟随的散文", () => {
    expect(extractJson('{"a": 1} 以上就是计划。')).toEqual({ a: 1 })
  })

  it("取首个括号平衡对象，字符串内的花括号不干扰计数", () => {
    const text = '{"a": "包含 } 与 { 的字符串", "b": {"c": 2}} 尾部垃圾'
    expect(extractJson(text)).toEqual({ a: "包含 } 与 { 的字符串", b: { c: 2 } })
  })

  it("优先取最后一个 ```json 代码块", () => {
    const text = '草稿 {"x":0}\n```json\n{"y": 1}\n```\n说明'
    expect(extractJson(text)).toEqual({ y: 1 })
  })

  it("代码块内带尾部杂质时仍可解析", () => {
    const text = '```json\n{"z": [1, 2]}}\n```'
    expect(extractJson(text)).toEqual({ z: [1, 2] })
  })

  it("无 JSON 时报错", () => {
    expect(() => extractJson("完全没有对象")).toThrow()
  })
})

/**
 * H7（2026-09-19）：截断 JSON 抢救。
 * 审计实证：reflect d0-cf 第 4 轮 = 24938 字符的 `{"action":"final","result":{…` 只差
 * 最后一个 `}`，旧实现整轮丢弃 ⇒ 协议错误 + 烧掉一个 turn。
 */
describe("H7：completeTruncatedJson（括号配平补齐）", () => {
  it("缺一个 } → 补齐后可解析", () => {
    const raw = '{"action":"final","result":{"a":1}'
    const completed = completeTruncatedJson(raw)
    expect(completed).toBe(`${raw}}`)
    expect(JSON.parse(completed!)).toEqual({ action: "final", result: { a: 1 } })
  })

  it("缺多个闭合符（对象 + 数组嵌套）→ 按栈序补齐", () => {
    const raw = '{"rules":[{"priority":1,"when":[{"field":"dice.omni"'
    expect(JSON.parse(completeTruncatedJson(raw)!)).toEqual({
      rules: [{ priority: 1, when: [{ field: "dice.omni" }] }],
    })
  })

  it("截断在字符串中间 → 先补引号再补括号", () => {
    expect(JSON.parse(completeTruncatedJson('{"reason":"the latch is intend')!)).toEqual({ reason: "the latch is intend" })
    // 末尾悬挂反斜杠（未完成的转义）：丢掉它再补引号，否则补上的引号会被它转义掉
    expect(JSON.parse(completeTruncatedJson('{"a":"x\\')!)).toEqual({ a: "x" })
  })

  it("末尾悬空逗号 → 去掉逗号再补（`{\"a\":1,` / `{\"a\":[1,`）", () => {
    expect(JSON.parse(completeTruncatedJson('{"a":1,')!)).toEqual({ a: 1 })
    expect(JSON.parse(completeTruncatedJson('{"a":[1,')!)).toEqual({ a: [1] })
  })

  it("本就平衡 / 多余闭括号 / 交错误配 / 截断在键名中间 → null（不救）", () => {
    expect(completeTruncatedJson('{"a":1}')).toBeNull()
    expect(completeTruncatedJson('{"a":1}}')).toBeNull()
    expect(completeTruncatedJson('{"a":[1}')).toBeNull()
    expect(completeTruncatedJson('{"a":')).toBeNull()
    expect(completeTruncatedJson("no json at all")).toBeNull()
  })
})

describe("H7：extractJson 的截断抢救", () => {
  /** 合成「大 final 命令」（含字符串内的花括号/引号），并去掉最后一个 } 模拟实测形态 */
  function truncatedFinalCommand(): { raw: string; intact: unknown } {
    const rules = Array.from({ length: 40 }, (_, i) => ({
      priority: i + 1,
      when: [{ field: "dice.omni", op: ">=", value: (i % 4) + 1 }],
      then: { action_case: "useSkill", skill_def_id: 11000 + i },
      reason: `rule ${i}: 换人吃 1 骰，含 } 与 { 与 " 引号 —— keep the budget`,
    }))
    const plan = { version: "GamePlanV1", planId: "abc123def456", rules, phases: [], fallback: { policy: "conservative" } }
    const intact = JSON.stringify({
      action: "final",
      result: {
        version: "ReflectPlanResultV1",
        basePlanId: "cd74b221d392",
        predictionPostmortem: "predictions vs evidence: 3W-13L",
        ruleVerdicts: rules.map((r) => ({ ruleRef: `global:${r.priority}`, verdict: "keep" })),
        revisedPlan: plan,
      },
    })
    return { raw: intact.slice(0, -1), intact: JSON.parse(intact) }
  }

  it("缺一个 } 的大 final 命令可救回（逐字段等于完整输出）", () => {
    const { raw, intact } = truncatedFinalCommand()
    expect(raw.length).toBeGreaterThan(5000)
    expect((completeTruncatedJson(raw) ?? "").length).toBe(raw.length + 1)
    const extracted = extractJson(raw) as { action?: string; result?: { revisedPlan?: { rules?: unknown[] } } }
    expect(extracted).toEqual(intact)
    expect(extracted.action).toBe("final")
    expect(extracted.result?.revisedPlan?.rules).toHaveLength(40)
  })

  it("截断的 ```json 代码块同样可救回", () => {
    const { raw, intact } = truncatedFinalCommand()
    expect(extractJson(`\`\`\`json\n${raw}\n\`\`\``)).toEqual(intact)
  })

  it("真正不可解析的产物仍抛原错误（判据不变）", () => {
    // 截断点在键名/字面量中间 → 补齐不可解析 → 原样抛「无平衡对象」
    expect(() => extractJson('{"a":')).toThrow(/no brace-balanced JSON object found in the output/)
    // 交错误配（缺 `]`）不是截断 → 不补；沿用平衡扫描自身的 JSON 解析错误（与改动前逐字一致）
    expect(() => extractJson('{"a":[1}')).toThrow(/Expected ',' or '\]' after array element/)
    // 平衡对象存在时优先取它（抢救不改变既有语义）
    expect(extractJson('{"a":1} 以下是散文 {')).toEqual({ a: 1 })
  })
})

describe("readSseStream", () => {
  function sse(chunks: string[]): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c))
        controller.close()
      },
    })
    return { body: stream } as unknown as Response
  }

  it("OpenRouter 口径：reasoning 字段被累积（GLM-5.3 实测字段名）", async () => {
    const r = await readSseStream(sse([
      'data: {"choices":[{"delta":{"reasoning":"思考"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]))
    expect(r.content).toBe("答案")
    expect(r.reasoningContent).toBe("思考")
    expect(r.finishReason).toBe("stop")
  })

  it("智谱官方口径：reasoning_content 仍被累积（旧字段名兼容）", async () => {
    const r = await readSseStream(sse([
      'data: {"choices":[{"delta":{"reasoning_content":"思考A"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"思考B","content":"答案"}}]}\n\n',
      "data: [DONE]\n\n",
    ]))
    expect(r.content).toBe("答案")
    expect(r.reasoningContent).toBe("思考A思考B")
  })

  it("两类字段并存时 reasoning_content 优先（不重复累积）", async () => {
    const r = await readSseStream(sse([
      'data: {"choices":[{"delta":{"reasoning":"旧","reasoning_content":"新"}}]}\n\n',
      "data: [DONE]\n\n",
    ]))
    expect(r.reasoningContent).toBe("新")
  })

  it("delta.refusal 被累积为拒答标记，content 仍可为空", async () => {
    const r = await readSseStream(sse([
      'data: {"choices":[{"delta":{"refusal":"blocked by policy"}}]}\n\n',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]))
    expect(r.content).toBe("")
    expect(r.refusal).toBe("blocked by policy")
    expect(r.finishReason).toBe("stop")
  })

  it("finish_reason 为 null / 空串时保持未知，不落成字面桶", async () => {
    const r = await readSseStream(sse([
      'data: {"choices":[{"delta":{"content":"x"},"finish_reason":null}]}\n\n',
      "data: [DONE]\n\n",
    ]))
    expect(r.finishReason).toBeUndefined()
  })
})

describe("chatCompletion 响应元数据", () => {
  const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"] as const

  function withEnv<T>(fn: () => T): T {
    const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
    process.env.OPENAI_API_KEY = "offline-test"
    process.env.OPENAI_BASE_URL = "http://127.0.0.1/offline"
    process.env.OPENAI_MODEL = "offline-model"
    try {
      return fn()
    } finally {
      for (const key of ENV_KEYS) {
        const value = saved.get(key)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  it("stream 请求显式 include_usage", async () => {
    await withEnv(async () => {
      let requestBody: Record<string, unknown> | undefined
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: { body: string }) => {
        requestBody = JSON.parse(init.body) as Record<string, unknown>
        return new Response('data: {"choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n')
      }))
      try {
        await chatCompletion({ messages: [{ role: "user", content: "test" }], model: "glm-offline", stream: true, thinking: false })
        expect(requestBody).toMatchObject({ stream: true, stream_options: { include_usage: true } })
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it.each([false, true])("只读正文时不保留其他文本字段，已读完的空正文不重发（stream=%s）", async (stream) => {
    await withEnv(async () => {
      let sentBody = ""
      const fetchStub = vi.fn(async (_url: unknown, init: { body: string }) => {
        sentBody = init.body
        const message = { content: "", reasoning_content: "SYNTHETIC_A", reasoning: "SYNTHETIC_B" }
        const usage = { prompt_tokens: 7, completion_tokens: 2 }
        return stream
          ? new Response(`data: ${JSON.stringify({ choices: [{ delta: message, finish_reason: "length" }], usage })}\n\ndata: [DONE]\n\n`)
          : Response.json({ choices: [{ message, finish_reason: "length" }], usage })
      })
      vi.stubGlobal("fetch", fetchStub)
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "test" }], stream, visibleContentOnly: true })
        expect(result).toMatchObject({ content: "", finishReason: "length", usage: { prompt_tokens: 7, completion_tokens: 2 } })
        expect(result.reasoningContent).toBeFalsy()
        expect(JSON.parse(sentBody)).not.toHaveProperty("visibleContentOnly")
        expect(fetchStub).toHaveBeenCalledTimes(1)
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("非流式空响应保留空 content 与未知元数据，不伪造成 stop", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }))))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "test" }], model: "glm-offline", thinking: false })
        expect(result.content).toBe("")
        expect(result.finishReason).toBeUndefined()
        expect(result.usage).toBeUndefined()
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("message.refusal 保留为拒答标记；finish_reason 为 null 时仍是未知", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: "", refusal: "blocked by policy" }, finish_reason: null }],
      }))))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "test" }], model: "glm-offline", thinking: false })
        expect(result.content).toBe("")
        expect(result.refusal).toBe("blocked by policy")
        expect(result.finishReason).toBeUndefined()
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("refusal 为空串/null 时不伪造拒答标记", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: "{}", refusal: "" }, finish_reason: "stop" }],
      }))))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "test" }], model: "glm-offline", thinking: false })
        expect(result.refusal).toBeUndefined()
        expect(result.finishReason).toBe("stop")
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })
})

describe("P2-3：响应元数据、采样记录与 prompt 记录（本地伪造响应）", () => {
  const ENV_KEYS = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"] as const

  async function withEnv<T>(fn: () => Promise<T>): Promise<T> {
    const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
    process.env.OPENAI_API_KEY = "offline-test"
    process.env.OPENAI_BASE_URL = "http://127.0.0.1/offline"
    process.env.OPENAI_MODEL = "offline-model"
    try {
      return await fn()
    } finally {
      for (const key of ENV_KEYS) {
        const value = saved.get(key)
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  it("响应体带 id / model / system_fingerprint ⇒ 原样记录；requestBodySha256 等于实际发出的请求体哈希", async () => {
    await withEnv(async () => {
      let posted = ""
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: { body: string }) => {
        posted = init.body
        return new Response(
          JSON.stringify({
            id: "cmpl-abc123",
            model: "deepseek-flash-2026-11",
            system_fingerprint: "fp_9f2c",
            choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          }),
          { headers: { "x-request-id": "hdr-ignored" } },
        )
      }))
      try {
        const result = await chatCompletion({
          messages: [{ role: "user", content: "hi" }],
          model: "deepseek-flash",
          maxTokens: 1234,
          temperature: 0.3,
          seed: 7,
          thinking: true,
          stream: false,
        })
        expect(result.responseModel).toBe("deepseek-flash-2026-11")
        expect(result.requestId).toBe("cmpl-abc123")
        expect(result.requestIdSource).toBe("response.id")
        expect(result.systemFingerprint).toBe("fp_9f2c")
        expect(result.sampling).toEqual({
          model: "deepseek-flash",
          maxTokensParam: "max_tokens",
          maxTokens: 1234,
          temperature: 0.3,
          seed: 7,
          thinking: true,
          reasoningEffort: null,
          stream: false,
        })
        expect(result.requestBodySha256).toBe(sha256Hex(posted))
        expect(result.requestBodySha256).toMatch(/^[0-9a-f]{64}$/)
        expect(result.missingFields).toEqual([])
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("响应体无 id 但有 x-request-id 响应头 ⇒ requestIdSource=header.x-request-id", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        JSON.stringify({
          choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1 },
        }),
        { headers: { "x-request-id": "hdr-req-42" } },
      )))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "hi" }], model: "glm-offline", thinking: false })
        expect(result.requestId).toBe("hdr-req-42")
        expect(result.requestIdSource).toBe("header.x-request-id")
        expect(result.responseModel).toBeNull()
        expect(result.systemFingerprint).toBeNull()
        expect(result.missingFields?.map((item) => item.field)).toEqual(["response.model", "response.system_fingerprint"])
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("服务端缺 model / id / 快照 / usage / finish_reason ⇒ null + 逐项原因（不自造）", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }))))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "hi" }], model: "glm-offline", thinking: false })
        expect(result.responseModel).toBeNull()
        expect(result.requestId).toBeNull()
        expect(result.requestIdSource).toBe("none")
        expect(result.systemFingerprint).toBeNull()
        expect(result.missingFields?.map((item) => item.field)).toEqual([
          "response.model",
          "request_id",
          "response.system_fingerprint",
          "usage",
          "finish_reason",
        ])
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("SSE 流式同样捕获 id / model / system_fingerprint", async () => {
    await withEnv(async () => {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(
        [
          'data: {"id":"cmpl-stream-1","model":"m-stream","system_fingerprint":"fp_s","choices":[{"delta":{"content":"{}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2}}',
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
      )))
      try {
        const result = await chatCompletion({ messages: [{ role: "user", content: "hi" }], model: "glm-offline", stream: true, thinking: false })
        expect(result.content).toBe("{}")
        expect(result.responseModel).toBe("m-stream")
        expect(result.requestId).toBe("cmpl-stream-1")
        expect(result.requestIdSource).toBe("response.id")
        expect(result.systemFingerprint).toBe("fp_s")
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("同输入 → 请求体哈希完全相同；seed 或 prompt 变化即变；未传 seed ⇒ sampling.seed = null", async () => {
    await withEnv(async () => {
      let lastPosted: Record<string, unknown> = {}
      vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: { body: string }) => {
        lastPosted = JSON.parse(init.body) as Record<string, unknown>
        return new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: {} }))
      }))
      try {
        const call = (seed?: number, user = "USER") => chatCompletion({
          system: "SYS",
          user,
          model: "glm-offline",
          maxTokens: 999,
          temperature: 0.2,
          ...(seed !== undefined ? { seed } : {}),
          thinking: false,
          stream: false,
        })
        const a = await call(11)
        const b = await call(11)
        const c = await call(12)
        const d = await call(11, "USER2")
        expect(a.requestBodySha256).toBe(b.requestBodySha256)
        expect(a.requestBodySha256).not.toBe(c.requestBodySha256)
        expect(a.requestBodySha256).not.toBe(d.requestBodySha256)
        const noSeed = await call(undefined)
        expect(noSeed.sampling?.seed).toBeNull()
        expect("seed" in lastPosted).toBe(false)
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  it("maxTokensParam 按模型名分叉，missingResponseFields 是纯函数", () => {
    expect(maxTokensParamFor("deepseek-flash")).toBe("max_tokens")
    expect(maxTokensParamFor("glm-5.3")).toBe("max_tokens")
    expect(maxTokensParamFor("qwen3.8-flash")).toBe("max_completion_tokens")
    expect(maxTokensParamFor("mimo-v2.6-pro")).toBe("max_completion_tokens")
    const missing = missingResponseFields({
      responseModel: null,
      requestId: "req-1",
      systemFingerprint: null,
      usage: { prompt_tokens: 1 },
      finishReason: "stop",
    })
    expect(missing.map((item) => item.field)).toEqual(["response.model", "response.system_fingerprint"])
    expect(missingResponseFields({ responseModel: "m", requestId: "r", systemFingerprint: "f", usage: {}, finishReason: "stop" })).toEqual([])
  })

  it("promptSha256 与 buildPromptRecord：跨调用稳定且对分隔/改字敏感", () => {
    const recA = buildPromptRecord("SYS", "USER", "v1")
    const recB = buildPromptRecord("SYS", "USER", "v1")
    const recC = buildPromptRecord("SYS", "USER2", "v1")
    expect(recA).toEqual(recB)
    expect(recA.sha256).toBe(promptSha256("SYS", "USER"))
    expect(recA.sha256).toBe(sha256Hex("SYS\n---\nUSER"))
    expect(recA.sha256).not.toBe(recC.sha256)
    expect(recA.systemChars).toBe(3)
    expect(recA.userChars).toBe(4)
  })
})
