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

import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Deck } from "@gi-tcg/core"
import {
  DeckBuildError,
  type CatalogCardEntry,
  type CatalogCharacterEntry,
  type DeckBuildTask,
  type DeckOutputJson,
  type LlmClient,
  type LlmMessage,
  type LlmResponse,
  type VersionCardPool,
} from "./types"

export interface OpenAiClientOptions {
  apiBase?: string
  apiKey?: string
  model?: string
  maxTokens?: number
  timeoutMs?: number
}

const DEFAULT_API_BASE = "https://api.openai.com/v1"
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_RETRIES = 3

/**
 * 从 packages/gi-agent/.env 只读加载缺省环境变量（不修改 process.env）。
 */
function readGiAgentDotEnv(): Record<string, string> {
  const result: Record<string, string> = {}
  const here = dirname(fileURLToPath(import.meta.url))
  const envPath = join(here, "..", "..", "..", "gi-agent", ".env")
  if (!existsSync(envPath)) return result
  const content = readFileSync(envPath, "utf8")
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]!
    const value = match[2]!.trim().replace(/^["']|["']$/g, "")
    result[key] = value
  }
  return result
}

function getEnvValue(
  key: string,
  dotEnvFallback: Record<string, string>,
): string | undefined {
  const fromProcess = process.env[key]
  if (fromProcess !== undefined && fromProcess !== "") return fromProcess
  const fromDotEnv = dotEnvFallback[key]
  if (fromDotEnv !== undefined && fromDotEnv !== "") return fromDotEnv
  return undefined
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined
  const num = Number(raw)
  if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) {
    return undefined
  }
  return num
}

function normalizeChatCompletionsUrl(apiBase: string): string {
  const trimmed = apiBase.trim().replace(/\/+$/, "")
  if (trimmed.endsWith("/chat/completions")) return trimmed
  return `${trimmed}/chat/completions`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 扫描文本中括号配平的顶层 JSON 对象片段，正确跳过字符串字面量与转义符。
 */
function findBalancedJsonObjects(text: string): string[] {
  const candidates: string[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === "\\") {
        escaped = true
      } else if (ch === "\"") {
        inString = false
      }
      continue
    }
    if (ch === "\"") {
      inString = true
      continue
    }
    if (ch === "{") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "}") {
      if (depth > 0) {
        depth--
        if (depth === 0 && start >= 0) {
          candidates.push(text.slice(start, i + 1))
          start = -1
        }
      }
    }
  }
  return candidates
}

/**
 * 从 LLM 输出文本中提取 JSON。
 * 支持：纯 JSON、Markdown 代码块（```json ... ```）、推理模型前置/后置说明文字或 `<think>...</think>`。
 */
export function extractJsonFromText(text: string): unknown {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()
  if (!stripped) {
    throw new DeckBuildError("LLM response is empty; cannot extract JSON")
  }

  // 1) 直接尝试整体解析
  try {
    return JSON.parse(stripped)
  } catch {
    // 继续尝试代码块与平衡片段提取
  }

  // 2) 优先提取 Markdown 代码块
  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g
  const fencedBlocks: string[] = []
  let fenceMatch: RegExpExecArray | null
  while ((fenceMatch = fenceRegex.exec(stripped)) !== null) {
    const body = fenceMatch[1]!.trim()
    if (body) fencedBlocks.push(body)
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i--) {
    const block = fencedBlocks[i]!
    try {
      return JSON.parse(block)
    } catch {
      for (const candidate of findBalancedJsonObjects(block).reverse()) {
        try {
          return JSON.parse(candidate)
        } catch {
          // 尝试下一个片段
        }
      }
    }
  }

  // 3) 提取文本中平衡的 {...} 对象（从后往前优先，适配推理模型先分析再给最终 JSON）
  const balanced = findBalancedJsonObjects(stripped)
  for (let i = balanced.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(balanced[i]!)
    } catch {
      // 尝试下一个候选
    }
  }

  // 4) 回退：首个 '{' 到末个 '}'
  const firstBrace = stripped.indexOf("{")
  const lastBrace = stripped.lastIndexOf("}")
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(stripped.slice(firstBrace, lastBrace + 1))
    } catch {
      // 落入下方统一报错
    }
  }

  throw new DeckBuildError(
    `Failed to extract valid JSON from LLM response (length=${stripped.length})`,
  )
}

function extractMessageContent(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    throw new DeckBuildError("Invalid LLM API response: expected object")
  }
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new DeckBuildError("Invalid LLM API response: missing choices[0]")
  }
  const message = (choices[0] as { message?: unknown })?.message
  if (typeof message !== "object" || message === null) {
    throw new DeckBuildError("Invalid LLM API response: missing choices[0].message")
  }
  const content = (message as { content?: unknown }).content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    const textParts = content
      .map((part) => {
        if (typeof part === "string") return part
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text
        }
        return ""
      })
      .filter(Boolean)
    if (textParts.length > 0) return textParts.join("\n")
  }
  throw new DeckBuildError("Invalid LLM API response: empty or non-text message content")
}

function extractUsage(payload: unknown): LlmResponse["usage"] | undefined {
  if (typeof payload !== "object" || payload === null) return undefined
  const usage = (payload as { usage?: unknown }).usage
  if (typeof usage !== "object" || usage === null) return undefined
  const u = usage as Record<string, unknown>
  const promptTokens = typeof u.prompt_tokens === "number" ? u.prompt_tokens : undefined
  const completionTokens = typeof u.completion_tokens === "number" ? u.completion_tokens : undefined
  const totalTokens = typeof u.total_tokens === "number" ? u.total_tokens : undefined
  if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) {
    return undefined
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
}

/**
 * 创建 OpenAI 兼容 HTTP 客户端（标准 fetch + 超时 + 429/5xx 指数退避重试）。
 * 环境变量读取顺序：显式 opts > process.env > packages/gi-agent/.env（只读）。
 */
export function createOpenAiClient(opts?: OpenAiClientOptions): LlmClient {
  const dotEnv = readGiAgentDotEnv()
  const apiBase =
    opts?.apiBase ??
    getEnvValue("OPENAI_BASE_URL", dotEnv) ??
    getEnvValue("OPENAI_API_BASE", dotEnv) ??
    DEFAULT_API_BASE
  const apiKey = opts?.apiKey ?? getEnvValue("OPENAI_API_KEY", dotEnv)
  const model = opts?.model ?? getEnvValue("OPENAI_MODEL", dotEnv)
  const defaultMaxTokens =
    opts?.maxTokens ?? parsePositiveInt(getEnvValue("OPENAI_MAX_TOKENS", dotEnv))
  const timeoutMs =
    opts?.timeoutMs ??
    parsePositiveInt(getEnvValue("LLM_TIMEOUT_MS", dotEnv)) ??
    DEFAULT_TIMEOUT_MS

  if (!apiKey) {
    throw new DeckBuildError(
      "Missing OpenAI API key. Set OPENAI_API_KEY (or pass apiKey) or configure packages/gi-agent/.env.",
    )
  }
  if (!model) {
    throw new DeckBuildError(
      "Missing OpenAI model name. Set OPENAI_MODEL (or pass model) or configure packages/gi-agent/.env.",
    )
  }

  const endpoint = normalizeChatCompletionsUrl(apiBase)

  return {
    model,
    async complete(messages: LlmMessage[], callOpts?: { temperature?: number; maxTokens?: number }): Promise<LlmResponse> {
      const body: Record<string, unknown> = {
        model,
        messages: messages.map((m) => ({ role: m.role, content: m.content })),
      }
      if (callOpts?.temperature !== undefined) {
        body.temperature = callOpts.temperature
      }
      const maxTokens = callOpts?.maxTokens ?? defaultMaxTokens
      if (maxTokens !== undefined) {
        body.max_tokens = maxTokens
      }

      let lastError: unknown = null
      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          })

          if (response.ok) {
            const payload: unknown = await response.json()
            const content = extractMessageContent(payload)
            const usage = extractUsage(payload)
            const responseModel =
              typeof payload === "object" &&
              payload !== null &&
              typeof (payload as { model?: unknown }).model === "string"
                ? (payload as { model: string }).model
                : model
            return {
              content,
              model: responseModel,
              ...(usage ? { usage } : {}),
            }
          }

          const errorText = await response.text().catch(() => "")
          const retryable = response.status === 429 || response.status >= 500
          if (!retryable || attempt === MAX_RETRIES) {
            throw new DeckBuildError(
              `LLM request failed with HTTP ${response.status}: ${errorText.slice(0, 400)}`,
            )
          }

          const retryAfterRaw = response.headers.get("retry-after")
          const retryAfterSec = retryAfterRaw ? Number(retryAfterRaw) : NaN
          const delayMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? Math.min(retryAfterSec * 1000, 30_000)
              : Math.min(1000 * 2 ** attempt + Math.floor(Math.random() * 250), 15_000)
          await sleep(delayMs)
        } catch (err) {
          if (err instanceof DeckBuildError) throw err
          lastError = err
          if (attempt === MAX_RETRIES) {
            const detail = err instanceof Error ? err.message : String(err)
            throw new DeckBuildError(`LLM request failed after ${MAX_RETRIES + 1} attempts: ${detail}`, {
              cause: err,
            })
          }
          await sleep(Math.min(1000 * 2 ** attempt, 10_000))
        } finally {
          clearTimeout(timer)
        }
      }

      throw new DeckBuildError(
        `LLM request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
      )
    },
  }
}

/**
 * 创建测试/调试用 Mock LLM 客户端。
 */
export function createMockLlmClient(
  handler: (messages: LlmMessage[], callIndex: number) => string | Promise<string>,
  model = "mock-llm",
): LlmClient {
  let callIndex = 0
  return {
    model,
    async complete(messages: LlmMessage[]): Promise<LlmResponse> {
      const content = await handler(messages, callIndex++)
      return { content, model }
    },
  }
}

function normalizeElementTag(raw: string): string {
  const upper = raw.trim().toUpperCase()
  if (upper.startsWith("GCG_TAG_ELEMENT_")) return upper
  return `GCG_TAG_ELEMENT_${upper}`
}

function characterMatchesElement(ch: CatalogCharacterEntry, elementTag: string): boolean {
  if (ch.tags.includes(elementTag)) return true
  if (ch.element) {
    return normalizeElementTag(ch.element) === elementTag
  }
  return false
}

function maxCopiesForCard(card: CatalogCardEntry): 1 | 2 {
  if (card.tags.includes("GCG_TAG_LEGEND") || card.tags.includes("GCG_TAG_CARD_BLESSING")) {
    return 1
  }
  return 2
}

function isCardLegalForCharacters(
  card: CatalogCardEntry,
  charIds: ReadonlySet<number>,
  tagCounts: ReadonlyMap<string, number>,
): boolean {
  if (card.relatedCharacterId !== null && !charIds.has(card.relatedCharacterId)) {
    return false
  }
  if (card.relatedCharacterTag !== null && (tagCounts.get(card.relatedCharacterTag) ?? 0) < 2) {
    return false
  }
  return true
}

function buildTagCounts(chars: readonly CatalogCharacterEntry[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const ch of chars) {
    for (const tag of ch.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return counts
}

function chooseDryRunCharacters(
  task: DeckBuildTask,
  pool: VersionCardPool,
  seedDeck?: Deck,
): number[] {
  const bannedChars = new Set(task.bannedCharacters ?? [])
  const chosen: number[] = []
  const chosenSet = new Set<number>()

  const addIfValid = (id: number): boolean => {
    if (chosen.length >= 3) return false
    if (chosenSet.has(id) || bannedChars.has(id)) return false
    if (!pool.characters.has(id)) return false
    chosen.push(id)
    chosenSet.add(id)
    return true
  }

  if (task.kind === "optimize") {
    if (!seedDeck) {
      throw new DeckBuildError(`Dry-run optimize task "${task.id}" requires seedDeck`)
    }
    const lockChars = task.lockCharacters ?? true
    if (lockChars) {
      return [...seedDeck.characters]
    }
    for (const id of seedDeck.characters) {
      addIfValid(id)
    }
  } else {
    for (const id of task.requiredCharacters ?? []) {
      addIfValid(id)
    }
    const sortedChars = [...pool.characters.values()].sort((a, b) => a.id - b.id)
    for (const rawElement of task.requiredElements ?? []) {
      const elementTag = normalizeElementTag(rawElement)
      const alreadyPresent = chosen.some((id) => {
        const entry = pool.characters.get(id)
        return entry ? characterMatchesElement(entry, elementTag) : false
      })
      if (alreadyPresent) continue
      const match = sortedChars.find(
        (ch) => !chosenSet.has(ch.id) && !bannedChars.has(ch.id) && characterMatchesElement(ch, elementTag),
      )
      if (!match) {
        throw new DeckBuildError(
          `Dry-run cannot satisfy requiredElement "${rawElement}" for task "${task.id}"`,
        )
      }
      addIfValid(match.id)
    }
  }

  if (chosen.length < 3) {
    const sortedChars = [...pool.characters.values()].sort((a, b) => a.id - b.id)
    for (const ch of sortedChars) {
      if (chosen.length >= 3) break
      addIfValid(ch.id)
    }
  }

  if (chosen.length !== 3) {
    throw new DeckBuildError(`Dry-run could not pick 3 legal characters for task "${task.id}"`)
  }
  return chosen
}

function chooseDryRunCards(
  task: DeckBuildTask,
  pool: VersionCardPool,
  charIds: readonly number[],
  seedDeck?: Deck,
): { id: number; count: number }[] {
  const bannedCards = new Set(task.bannedCards ?? [])
  const charIdSet = new Set(charIds)
  const chars = charIds
    .map((id) => pool.characters.get(id))
    .filter((c): c is CatalogCharacterEntry => c !== undefined)
  const tagCounts = buildTagCounts(chars)

  const counts = new Map<number, number>()
  let total = 0

  const addCopy = (cardId: number): boolean => {
    if (total >= 30 || bannedCards.has(cardId)) return false
    const entry = pool.cards.get(cardId)
    if (!entry) return false
    if (!isCardLegalForCharacters(entry, charIdSet, tagCounts)) return false
    const current = counts.get(cardId) ?? 0
    if (current >= maxCopiesForCard(entry)) return false
    counts.set(cardId, current + 1)
    total++
    return true
  }

  // optimize 任务：尽量保留种子卡组中仍合法的牌，以严格满足 maxCardChanges 预算
  if (task.kind === "optimize" && seedDeck) {
    for (const cardId of seedDeck.cards) {
      addCopy(cardId)
    }
  }

  // 按稳定 ID 顺序补齐至 30 张；优先选择通用非受限卡，保证合法且稳定
  if (total < 30) {
    const sortedCards = [...pool.cards.values()]
      .filter((c) => !bannedCards.has(c.id) && isCardLegalForCharacters(c, charIdSet, tagCounts))
      .sort((a, b) => {
        const aUnrestricted = a.relatedCharacterId === null && a.relatedCharacterTag === null ? 0 : 1
        const bUnrestricted = b.relatedCharacterId === null && b.relatedCharacterTag === null ? 0 : 1
        if (aUnrestricted !== bUnrestricted) return aUnrestricted - bUnrestricted
        return a.id - b.id
      })

    for (const card of sortedCards) {
      if (total >= 30) break
      const cap = maxCopiesForCard(card)
      while (total < 30 && (counts.get(card.id) ?? 0) < cap) {
        if (!addCopy(card.id)) break
      }
    }
  }

  if (total !== 30) {
    throw new DeckBuildError(
      `Dry-run could not assemble 30 legal cards for task "${task.id}" (assembled=${total})`,
    )
  }

  return [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, count]) => ({ id, count }))
}

/**
 * 创建离线确定性 dry-run 客户端，生成保证合法且满足任务约束的 JSON 卡组响应。
 */
export function createDryRunLlmClient(
  task: DeckBuildTask,
  pool: VersionCardPool,
  seedDeck?: Deck,
): LlmClient {
  return {
    model: "dry-run",
    async complete(): Promise<LlmResponse> {
      const characters = chooseDryRunCharacters(task, pool, seedDeck)
      const cards = chooseDryRunCards(task, pool, characters, seedDeck)
      const output: DeckOutputJson = {
        characters,
        cards,
        rationale: `Deterministic dry-run legal deck for ${task.id} (${pool.version}).`,
      }
      return {
        content: JSON.stringify(output, null, 2),
        model: "dry-run",
      }
    },
  }
}
