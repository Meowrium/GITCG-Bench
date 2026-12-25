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
 * WP3 种群起草的 **author 侧支持面**（`plan:author` 专用；本文件只被 author CLI 与其
 * 适配器/测试引用，reflect 与其它 CLI 不依赖它）。
 *
 * 三个显式旗标（都是 **V3-only**：缺 `--evolution-v3` 一律启动报错，不让旧臂静默带上）：
 *
 * | 旗标 | 作用 | 缺省 |
 * |---|---|---|
 * | `--population-exclude <file>` | 机制排除表（纯结构字符串，**不含任何读数**）进首轮 user 提示 | 不注入 ⇒ 提示词逐字节不变 |
 * | `--population-author-note <path>` | 最终稿必须自带公共设计说明（TH），校验通过后**只在被采纳的 final** 落这份旁档 | 不要求、不落盘 |
 * | `--population-th-forward <file>` | 已有**被采纳**的 TH 原样带过来（refresh 用：不重新问、不重写 General TH） | 不带 |
 *
 * 纪律（与 `v3-population-actors.ts` 同一套，这里落在 CLI 侧）：
 * 1. **TH 只来自模型**：200–300 计量词、拒收原始思维链标记、拒收 V/H 池痕迹；文本缺失或
 *    不达标 ⇒ 该 final 打回重试，**绝不**由代码代写、补写或从早期草稿捡一份；
 * 2. **只认被采纳的 final**：draft 里带的 TH 一律忽略；旁档与 `planId` 绑定，便于下游核对；
 * 3. **不复用旧产物**：目标旁档已存在 ⇒ 启动即报错（不覆盖、也不采信别处预先写好的文件）。
 *
 * 计量词口径不在这里另立一套：直接复用 `v3-population-history.ts` 的
 * `measureWordsOf` / `rawThoughtMarkerOf` / `forbiddenPoolTokenOf` 与 200–300 上下限
 * （TH 进共享历史的判据与这里**同源**，避免"历史收、起草不收"的分裂）。
 */

import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import {
  forbiddenPoolTokenOf,
  measureWordsOf,
  rawThoughtMarkerOf,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
} from "../evolution/v3-population-history.js"

/** 机制排除表 schema（纯结构字符串；改动即口径断点） */
export const V3_POPULATION_EXCLUDE_SCHEMA = "V3PopulationExcludeV1" as const

/** author 侧 TH 旁档 schema（**只**记录被采纳 final 的公共设计说明与归属） */
export const V3_POPULATION_AUTHOR_NOTE_SCHEMA = "V3PopulationAuthorNoteV1" as const

/** 旁档里允许出现的键（schema 抽查与下游校验共用一张表，避免两处漂移） */
export const V3_POPULATION_AUTHOR_NOTE_KEYS = [
  "version",
  "summary",
  "measuredWords",
  "planId",
  "model",
  "createdAt",
  "carriedForwardFrom",
] as const

const NOTE_KEYS: ReadonlySet<string> = new Set(V3_POPULATION_AUTHOR_NOTE_KEYS)

/**
 * 公共设计说明（TH）的硬约束 —— **唯一判据**（CLI 采纳闸、适配器验收、schema 抽查都走它）。
 *
 * - 计量词 ∈ [200, 300]（`measureWordsOf`：ASCII 词数 + 中文字符数 ÷ 2.65，不四舍五入）；
 * - 不得命中思维链标记（`<thinking>` / "let me think" / 思考过程 …）；
 * - 不得出现 V/H 池痕迹（`heldout` / `rating` / `V_<n>` / `H_<n>` …）。
 */
export function populationThoughtSummaryIssues(text: unknown): string[] {
  if (typeof text !== "string" || text.trim().length === 0) {
    return ["TH（公共设计说明）缺失：final 需要一段可公开复用的设计理由，不接受空串"]
  }
  const issues: string[] = []
  const words = measureWordsOf(text)
  if (words < V3_THOUGHT_SUMMARY_MIN_WORDS || words > V3_THOUGHT_SUMMARY_MAX_WORDS) {
    issues.push(
      `TH 计量词 = ${Math.round(words * 10) / 10}，必须落在 `
        + `${V3_THOUGHT_SUMMARY_MIN_WORDS}–${V3_THOUGHT_SUMMARY_MAX_WORDS} 之间`
        + "（口径 = measureWordsOf：ASCII 词数 + 中文字符数 ÷ 2.65）",
    )
  }
  const marker = rawThoughtMarkerOf(text)
  if (marker !== undefined) {
    issues.push(`TH 命中思维链标记 ${marker}：只收公共设计说明，拒收原始推理过程（CoT）`)
  }
  const forbidden = forbiddenPoolTokenOf(text)
  if (forbidden !== undefined) {
    issues.push(`TH 含 V/H 池痕迹（命中 ${forbidden}）：公共说明不得引用评级/封存读数`)
  }
  return issues
}

/** 机制排除表信封（向后兼容旧的 `{ version, mechanisms }` 形态） */
export interface V3PopulationExcludeEnvelope {
  readonly version: typeof V3_POPULATION_EXCLUDE_SCHEMA
  readonly mechanisms: string[]
  readonly stratifiedGuidance?: string
}

/** 解析机制排除表信封（保留可选 `stratifiedGuidance`，不破坏旧校验） */
export function parsePopulationExcludeEnvelope(text: string): V3PopulationExcludeEnvelope {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`不是合法 JSON（${e instanceof Error ? e.message : String(e)}）`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("顶层必须是 JSON 对象：{\"version\":\"V3PopulationExcludeV1\",\"mechanisms\":[...]}")
  }
  const record = parsed as { version?: unknown; mechanisms?: unknown; stratifiedGuidance?: unknown }
  if (record.version !== V3_POPULATION_EXCLUDE_SCHEMA) {
    throw new Error(`version 必须是 ${JSON.stringify(V3_POPULATION_EXCLUDE_SCHEMA)}（实为 ${JSON.stringify(record.version)}）`)
  }
  if (!Array.isArray(record.mechanisms)) {
    throw new Error("mechanisms 必须是字符串数组（初代无排除时用空数组）")
  }
  const mechanisms = record.mechanisms.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`mechanisms[${index}] 必须是非空字符串（排除表只收结构指纹，不收对象）`)
    }
    return entry.trim()
  })
  if (record.stratifiedGuidance !== undefined && typeof record.stratifiedGuidance !== "string") {
    throw new Error("stratifiedGuidance 给出时必须是字符串")
  }
  return record.stratifiedGuidance !== undefined
    ? { version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms, stratifiedGuidance: record.stratifiedGuidance }
    : { version: V3_POPULATION_EXCLUDE_SCHEMA, mechanisms }
}

/** 解析机制排除表文件（`{ version, mechanisms: string[] }`；空数组合法 = 初代无排除） */
export function parsePopulationExclude(text: string): string[] {
  return parsePopulationExcludeEnvelope(text).mechanisms
}

/**
 * Pure domain-agnostic `g0` stratified diversity guidance (zero deck/card hardcoding).
 * Rotates across uncovered legal openers, ensures a key-card-independent line, and asks
 * complementary slots to evaluate cross-character persistent-status producer → consumer synergy.
 */
export function buildStratifiedDiversityGuidance(input: {
  readonly slotIndex: number
  readonly totalSlots: number
  readonly characterIds: readonly number[]
  readonly previousMechanisms: readonly string[]
  readonly previousOpeners?: readonly number[]
}): string {
  const uniqueChars = [...new Set(input.characterIds)]
  const covered = new Set(input.previousOpeners ?? [])
  const uncovered = uniqueChars.filter((id) => !covered.has(id))
  const targetOpener = uncovered.length > 0
    ? uncovered[input.slotIndex % uncovered.length]
    : uniqueChars.length > 0
      ? uniqueChars[input.slotIndex % uniqueChars.length]
      : undefined
  const lines = [
    `Population slot ${input.slotIndex + 1}/${Math.max(1, input.totalSlots)} diversity objective (domain-agnostic):`,
    ...(targetOpener !== undefined
      ? [`- Prioritize exploring legal opener character #${targetOpener} as the default lead when key combo cards are absent (uncovered leads: ${uncovered.length > 0 ? uncovered.map((id) => `#${id}`).join(", ") : "all covered — rotate"}).`]
      : []),
    "- Include at least one key-card-independent baseline line (must function reliably without drawing a specific talent or single-copy card).",
    ...(input.slotIndex % 2 === 1
      ? ["- Focus this slot on a cross-character persistent-status producer → consumer synergy: explicitly compare dice cost, energy timeline, switch cost, and expected trigger count until each persistent status expires."]
      : ["- Focus this slot on tempo/energy-ramp clarity and distinct action sequencing relative to prior mechanisms."]),
    `- Previously used mechanism count: ${input.previousMechanisms.length}. Differentiate by actual behavioral opening and action/switch topology, not by renaming intents.`,
  ]
  return lines.join("\n")
}

/** Behavior-based opening/skill signature (distinguishes plans by actual leads, switches, and skill targets rather than intent names). */
export function behavioralOpeningSignatureOf(plan: GamePlanV1 | GamePlanV2): string {
  const v2 = plan as GamePlanV2
  const choose = Array.isArray(v2.opening?.chooseActive) ? v2.opening.chooseActive : []
  const leads = choose
    .map((c) => c?.characterDefId)
    .filter((id): id is number => typeof id === "number")
  const condCount = choose.filter((c) => Array.isArray(c?.when) && c.when.length > 0).length
  const switchTargets = new Set<number>()
  const skillChars = new Set<number>()
  const visit = (rules: unknown): void => {
    if (!Array.isArray(rules)) return
    for (const r of rules) {
      const thenObj = (r as { then?: { action_case?: unknown; target?: unknown; skill_def_id?: unknown } } | null)?.then
      if (!thenObj) continue
      if (thenObj.action_case === "switchActive" && typeof thenObj.target === "number") {
        switchTargets.add(thenObj.target)
      }
      if (thenObj.action_case === "useSkill" && typeof thenObj.skill_def_id === "number") {
        skillChars.add(Math.floor(thenObj.skill_def_id / 10))
      }
    }
  }
  visit(v2.rules)
  if (Array.isArray(v2.intents)) {
    for (const intent of v2.intents) visit(intent?.rules)
  }
  return `leads=${leads.join(",") || "none"}|cond=${condCount}|sw=${[...switchTargets].sort((a, b) => a - b).join(",") || "none"}|skc=${[...skillChars].sort((a, b) => a - b).join(",") || "none"}`
}

/**
 * 解析"带过来的 TH"文件（`--population-th-forward`）。
 *
 * 接受三种形态，**都只当作文本来源**、都要过 `populationThoughtSummaryIssues`：
 * ① 本 CLI 自己的旁档（`{ summary }`）；② `{ thoughtSummary }`（算子/上级的产物键）；
 * ③ 纯文本（整份文件就是 TH 正文）。不在这里"修"文本，也不补任何前缀。
 */
export function parsePopulationThForward(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) throw new Error("文件为空：带过来的 TH 必须是非空正文")
  if (!trimmed.startsWith("{") && !trimmed.startsWith("\"")) return trimmed
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // 不是 JSON ⇒ 按纯文本处理（正文里本来就可能出现花括号）
    return trimmed
  }
  if (typeof parsed === "string") return parsed.trim()
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as { summary?: unknown; thoughtSummary?: unknown }
    if (typeof record.summary === "string" && record.summary.trim().length > 0) return record.summary.trim()
    if (typeof record.thoughtSummary === "string" && record.thoughtSummary.trim().length > 0) return record.thoughtSummary.trim()
    throw new Error("对象里既没有 summary 也没有 thoughtSummary 字符串：带过来的必须是已采纳的 TH 原文")
  }
  throw new Error("既不是 JSON 对象/字符串，也不是非空文本")
}

/** 构造 author 侧 TH 旁档（**只记录**；文本一律来自模型或已采纳的旧旁档，代码不生成） */
export interface PopulationAuthorNoteInput {
  readonly summary: string
  readonly planId: string
  readonly model?: string
  /** 仅 `--population-th-forward` 路径：这份 TH 的原出处（便于下游核对谱系） */
  readonly carriedForwardFrom?: string
  readonly createdAt?: string
}

export function buildPopulationAuthorNote(input: PopulationAuthorNoteInput): Record<string, unknown> {
  const note: Record<string, unknown> = {
    version: V3_POPULATION_AUTHOR_NOTE_SCHEMA,
    summary: input.summary,
    measuredWords: Math.round(measureWordsOf(input.summary) * 10) / 10,
    planId: input.planId,
  }
  if (input.model !== undefined && input.model.trim().length > 0) note.model = input.model
  note.createdAt = input.createdAt ?? new Date().toISOString()
  if (input.carriedForwardFrom !== undefined) note.carriedForwardFrom = input.carriedForwardFrom
  return note
}

/**
 * 验收一份已落盘的 TH 旁档（适配器与 schema 抽查共用）。
 *
 * 拒绝面：非对象 / version 不对 / 未知键 / summary 不达标 / `planId` 缺失或与期望不一致。
 * `planId` 绑定是**防串档**：旁档必须属于被采纳的这棵树，不能拿别的 run 的 TH 顶替。
 */
export function populationAuthorNoteIssues(
  raw: unknown,
  expect: { readonly planId?: string } = {},
): string[] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return ["TH 旁档必须是 JSON 对象"]
  }
  const note = raw as Record<string, unknown>
  const issues: string[] = []
  if (note.version !== V3_POPULATION_AUTHOR_NOTE_SCHEMA) {
    issues.push(`version 必须是 ${JSON.stringify(V3_POPULATION_AUTHOR_NOTE_SCHEMA)}（实为 ${JSON.stringify(note.version)}）`)
  }
  const unknown = Object.keys(note).filter((key) => !NOTE_KEYS.has(key))
  if (unknown.length > 0) issues.push(`出现未知键 ${unknown.join(", ")}（schema 只收 ${V3_POPULATION_AUTHOR_NOTE_KEYS.join(" / ")}）`)
  issues.push(...populationThoughtSummaryIssues(note.summary))
  const measured = note.measuredWords
  if (typeof measured !== "number" || !Number.isFinite(measured)) {
    issues.push("measuredWords 必须是数字")
  } else if (typeof note.summary === "string" && Math.abs(measured - Math.round(measureWordsOf(note.summary) * 10) / 10) > 0.05) {
    issues.push("measuredWords 与 summary 的计量词不一致（自证读数不得与实际脱钩）")
  }
  if (typeof note.planId !== "string" || note.planId.trim().length === 0) {
    issues.push("planId 必须是非空字符串（旁档必须绑定被采纳的那棵树）")
  } else if (expect.planId !== undefined && note.planId !== expect.planId) {
    issues.push(`planId=${note.planId} 与期望的 ${expect.planId} 不一致（旁档串档）`)
  }
  if (note.carriedForwardFrom !== undefined && (typeof note.carriedForwardFrom !== "string" || note.carriedForwardFrom.trim() === "")) {
    issues.push("carriedForwardFrom 给出时必须是非空字符串")
  }
  return issues
}

// ── 提示词段（纯函数；只有旗标在场才拼，缺省路径逐字节不变）────────────────────

/**
 * 机制排除表段：**只给结构指纹**，不给参照树、不给任何读数。
 *
 * 空表也照样成段（"本代第一个个体"要有明确交代），但不改变"任何结构完整的树都合格"的
 * 语义——初代互异仍由适配器比拓扑/机制指纹。
 */
export function formatPopulationExcludeSection(mechanisms: readonly string[], stratifiedGuidance?: string): string {
  const body = mechanisms.length === 0
    ? "(the exclusion list is empty: this is the first candidate of the generation, so any structurally complete V3 tree is acceptable)"
    : mechanisms.map((mechanism) => `- ${mechanism}`).join("\n")
  const base = `# Population mechanism exclusion (structural difference required)

This candidate belongs to a population, not to a single lineage. It must differ **structurally** from every accepted mechanism fingerprint listed below. The list holds opaque fingerprints (opening order + intent topology + decision-surface axis), not plans and not scores: do not try to reconstruct them, and do not treat them as evaluations. Pick a different structural axis instead of restyling the prose of a listed structure — repeating a listed structure is rejected by the pipeline.

${body}`
  const guidance = typeof stratifiedGuidance === "string" ? stratifiedGuidance.trim() : ""
  return guidance.length > 0 ? `${base}\n\n## Stratified diversity objective\n\n${guidance}` : base
}

/**
 * TH 要求段：**只在需要落 TH 旁档时出现**（`--population-author-note`）。
 *
 * 明说三件事：只认 final、200–300 计量词、可公开复用（不是推理过程）。
 */
export function formatPopulationThoughtSummarySection(destination: string): string {
  return `# Public design note (accepted final only)

Your **final** command must carry a top-level \`"thoughtSummary"\` string next to \`"plan"\`:

\`\`\`json
{"action":"final","plan":{...},"thoughtSummary":"..."}
\`\`\`

It is a **public design note**: explain the plan to a reader who has never seen any evaluation run — what the tree does, why this opening and these intents, which trade-off it accepts, and when it loses. Keep it 200–300 measured words (ASCII words + CJK characters ÷ 2.65). It is **not** reasoning: no step-by-step thinking, no \`<thinking>\` tags, no "let me think", and no evaluation vocabulary (heldout / rating pools, \`V_<n>\` / \`H_<n>\`). Drafts do not need it; only the accepted final's note is kept, and a note that appears only in an early draft does not count. Missing, too short, too long, raw-reasoning, or evaluation-flavoured notes are rejected and the final is sent back.

The accepted note is written to: ${destination}`
}

/**
 * 带过来的 TH 段（refresh 的 Single 起草）：**明确不许重写**。
 *
 * 这一段是"不重新问 General TH"的提示词落点：Single 只做对手特化，General 的公共说明由
 * 管线原样带过来。
 */
export function formatPopulationThForwardSection(summary: string): string {
  return `# Accepted General design note (carried forward — do not rewrite)

The general layer of this portfolio already has an accepted public design note. It is carried forward verbatim by the pipeline; do **not** restate it, do not write a second general-level note, and do not put a \`thoughtSummary\` in your commands. Write only the Single specialisation for this matchup.

\`\`\`
${summary}
\`\`\``
}
