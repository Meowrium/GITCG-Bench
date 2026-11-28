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
 * CG-L5-06 / CG-L5-07（2026-10-23，P3 采样元数据）：`sampling` 的**形状**与**出处判定**。
 *
 * 钉三件事：
 * ① 四个新键（`maxTokens` / `maxTokensSource` / `model` / `stream`）由
 *    `planSamplingMetaOf` 统一构造——author 的 `prepareCandidate` 与 reflect 的
 *    `finalizeMerged` 共用它，键集不漂移；`stream` **关也写 `false`**（缺键 = 未记录）。
 * ② author 的解析边界（`parse:args`）把三来源（`cli` / `env` / `fallback`）如实带进 args，
 *    供 `prepareCandidate` 写产物（数值链仍以 `cli/llm.ts` 的 `resolveMaxTokensDetail` 为准）。
 * ③ `sampling` 不进 `computePlanId`（H12）：只改 sampling 时 planId 逐字节不变。
 *
 * 旧产物兼容：缺键按「未知」处理（本文件不覆盖读侧，只钉写侧形状）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { planSamplingMetaOf } from "../game-plan-v1.js"
import { computePlanId } from "../validate.js"
import { parseArgs as parseAuthorArgs } from "./run-plan-author.js"

const ENV_KEYS = ["OPENAI_MAX_TOKENS", "OPENAI_MODEL", "qwen_max_completion_tokens", "mimo_max_completion_tokens", "glm_max_tokens", "deepseek_max_tokens", "minimax_max_tokens", "mimimax_max_tokens"] as const

/** 临时改 env（其余相关键清空，避免真实 .env 的既有读数混进断言） */
function withEnv<T>(over: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, fn: () => T): T {
  const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) {
    if (k in over) {
      const v = over[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    } else {
      delete process.env[k]
    }
  }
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

/** 最小计划骨架（`computePlanId` 只吃内容，不校验语义） */
function plan(over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "base-plan-id",
    parentPlanId: null,
    createdAt: "2026-10-23T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
    ...over,
  }
}

describe("CG-L5-06/L5-07：sampling 形状（planSamplingMetaOf 是键集唯一来源）", () => {
  it("四个新键齐备，且 stream=false 也写（区分「未记录」与「关」）", () => {
    const meta = planSamplingMetaOf({
      temperature: 0.2,
      seed: 7,
      anchor: true,
      thinkingEffort: "high",
      maxTokens: 65536,
      maxTokensSource: "env",
      model: "deepseek-flash",
      stream: false,
    })
    // 既有键（temperature/seed/anchor/reasoningEffort）保持不变
    expect(meta).toEqual({
      temperature: 0.2,
      seed: 7,
      anchor: true,
      reasoningEffort: "high",
      maxTokens: 65536,
      maxTokensSource: "env",
      model: "deepseek-flash",
      stream: false,
    })
    expect("stream" in meta).toBe(true)
    expect(meta.stream).toBe(false)
  })

  it("stream=true 照样写；maxTokens 为 0 也照写（不把 0 当缺省）", () => {
    const meta = planSamplingMetaOf({ temperature: 0, maxTokens: 0, maxTokensSource: "cli", model: "qwen3.8-flash", stream: true })
    expect(meta.stream).toBe(true)
    expect(meta.maxTokens).toBe(0)
    expect(meta.maxTokensSource).toBe("cli")
    expect(meta.temperature).toBe(0)
    // 未给的键不写（旧产物同形：缺键 = 未记录）
    expect("seed" in meta).toBe(false)
    expect("anchor" in meta).toBe(false)
    expect("reasoningEffort" in meta).toBe(false)
  })

  it("模型名解析不到（undefined / 空串）⇒ 不写 model 键，其余照写", () => {
    for (const model of [undefined, ""] as const) {
      const meta = planSamplingMetaOf({ temperature: 0.2, maxTokens: 32768, maxTokensSource: "fallback", model, stream: true })
      expect("model" in meta).toBe(false)
      expect(meta).toEqual({ temperature: 0.2, maxTokens: 32768, maxTokensSource: "fallback", stream: true })
    }
  })

  it("sampling 不进 computePlanId（H12）：只换 sampling 时 planId 不变", () => {
    const base = plan()
    const bare = computePlanId(base)
    const withMeta = computePlanId({
      ...base,
      sampling: planSamplingMetaOf({ temperature: 0.2, seed: 7, maxTokens: 131072, maxTokensSource: "env", model: "deepseek-flash", stream: true }),
    })
    expect(withMeta).toBe(bare)
  })
})

describe("CG-L5-06/L5-07：两个写点接线（源码级；只解析不接线 = 静默 no-op）", () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const writeExpr = "planSamplingMetaOf({ ...args, model: args.model ?? process.env.OPENAI_MODEL })"

  it("author 的 prepareCandidate 与 reflect 的 finalizeMerged 都经共享构造器写 sampling", () => {
    for (const file of ["run-plan-author.ts", "run-plan-reflect.ts"]) {
      const src = readFileSync(join(here, file), "utf-8")
      expect(src, `${file} 必须用 planSamplingMetaOf 构造 sampling`).toContain(writeExpr)
    }
  })

  it("author 的上限解析走 resolveMaxTokensDetail，且把出处带进 args", () => {
    const src = readFileSync(join(here, "run-plan-author.ts"), "utf-8")
    expect(src).toContain('resolveMaxTokensDetail(get("max-tokens"), get("model"), DEFAULT_AUTHOR_MAX_TOKENS)')
    expect(src).toContain("maxTokensSource: maxTokensDetail.source")
    // 旧的内联 sampling 字面量（只写 temperature/seed/anchor/reasoningEffort）必须已被替换
    expect(src).not.toContain("out.sampling = { temperature: args.temperature")
  })
})

describe("CG-L5-06：author 解析边界的三来源（cli / env / fallback）", () => {
  const MINIMAL = ["--deck", "DECK", "--mirror", "--out", "out.json", "--model", "gpt-4o"]

  it("--max-tokens ⇒ cli（优先于任何 env）", () => {
    withEnv({ OPENAI_MAX_TOKENS: "131072" }, () => {
      const a = parseAuthorArgs([...MINIMAL, "--max-tokens", "4096"])
      expect(a.maxTokens).toBe(4096)
      expect(a.maxTokensSource).toBe("cli")
    })
  })

  it("OPENAI_MAX_TOKENS 命中 ⇒ env", () => {
    withEnv({ OPENAI_MAX_TOKENS: "131072" }, () => {
      const a = parseAuthorArgs(MINIMAL)
      expect(a.maxTokens).toBe(131072)
      expect(a.maxTokensSource).toBe("env")
    })
  })

  it("env 无命中 ⇒ fallback（用无供应商变量的模型名，避免真实 .env 回填）", () => {
    // canonical 变量置非法值：既被 envMaxTokens 跳过，也挡住 loadDotEnvFallback 的回填
    withEnv({ OPENAI_MAX_TOKENS: "not-a-number" }, () => {
      const a = parseAuthorArgs(MINIMAL)
      expect(a.maxTokens).toBe(65536) // DEFAULT_AUTHOR_MAX_TOKENS
      expect(a.maxTokensSource).toBe("fallback")
    })
  })
})
