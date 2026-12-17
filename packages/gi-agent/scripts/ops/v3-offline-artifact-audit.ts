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
 * `v3-offline-artifact-audit` —— 对**已落盘**的 V3 运行目录做离线核查（只读、零网络）。
 *
 * ## 只回答三种问题
 *
 * 1. **历史 transcript 的实际结束与用量**：每次模型请求的 `finishReason` 与
 *    `usage.{prompt,completion,total,reasoning}_tokens`（聚合 + 缺失/算术核查）。
 * 2. **生产缺省与实际配置**：`authorTurns`（缺省 9）、`maxTokens`（缺省 65536）等
 *    在本运行里实际生效什么、是否偏离缺省。
 * 3. **臂类型与比较预注册**：`arm` 的两轴分解、`comparisonGroup` 是否登记了
 *    `inputs/comparison.json`、`prereg.json` 的 `comparison`/`heldout`/`attempts`/`caps`
 *    是否与配置一致。
 *
 * ## 不打印推理（硬约束）
 *
 * transcript 每行都带 `raw` / `feedback` / `responseEvents`（模型正文与思维链）。本模块
 * **只取** `finishReason` 与 `usage` 两类字段，其余键在解析后立刻丢弃；报告结构与
 * 文本输出里没有任何承载推理正文的字段。测试用一段哨兵文本钉住"它不会出现在输出里"。
 *
 * ## 用法
 *
 * ```bash
 * cd packages/gi-agent
 * pnpm exec gnx scripts/ops/v3-offline-artifact-audit.ts \
 *   --run output/v3-me-mental-live-20261205041557-29f25e \
 *   --run output/v3-smoke-20261205-022254-1a7e/out \
 *   [--json] [--out <report.json>]
 * ```
 *
 * 退出码：0 = 所有检查通过（"未登记比较"是合法状态，不算失败）；1 = 有检查失败或用法错误。
 */

import { readFile, readdir, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  parseV3Config,
  V3_ARMS,
  v3ArmPartsOf,
  v3EffectiveModelBudgetsOf,
  type V3Arm,
  type V3EffectiveModelBudget,
} from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import {
  V3_AUTHOR_TURNS_DEFAULT,
  V3_REWRITE_TURNS_DEFAULT,
  V3_MODEL_DEFAULT_MAX_TOKENS,
  v3EffectiveAuthorTurnsOf,
  v3EffectiveFastTurnsOf,
  v3EffectiveRewriteTurnsOf,
} from "../../src/runtime/plan-oneshot/evolution/v3-budget-defaults.js"
import { V3_FAST_TURNS } from "../../src/runtime/plan-oneshot/evolution/v3-actors.js"

/** 一条 transcript 记录的**元数据**（故意不含 raw/reasoning/feedback） */
export interface V3AuditedTranscriptRecord {
  readonly index: number
  readonly finishReason: string | null
  readonly promptTokens: number | null
  readonly completionTokens: number | null
  readonly totalTokens: number | null
  readonly reasoningTokens: number | null
}

/** 一个 transcript 文件的聚合 */
export interface V3AuditedTranscript {
  readonly file: string
  readonly records: readonly V3AuditedTranscriptRecord[]
  readonly requests: number
  readonly finishReasons: Readonly<Record<string, number>>
  readonly usage: Readonly<{
    promptTokens: number
    completionTokens: number
    totalTokens: number
    reasoningTokens: number
    maxCompletionTokens: number
  }>
  readonly missingFinishReason: number
  readonly missingUsage: number
  readonly usageArithmeticMismatches: number
}

/** 一个 harness sidecar 的关键读数 */
export interface V3AuditedHarness {
  readonly file: string
  readonly turns: number | null
  readonly terminatedBy: string | null
  readonly model: string | null
  readonly drafts: number | null
  readonly protocolErrors: number | null
}

/** 配置里与本次核查相关的字段（未知/缺失一律 null，不猜） */
export interface V3AuditedConfig {
  readonly file: string
  readonly schema: string | null
  readonly arm: string | null
  readonly armParts: { line: string; tool: string; population: boolean } | null
  readonly rounds: number | null
  readonly caps: Readonly<Record<string, number>> | null
  readonly authorTurns: number | null
  readonly authorTurnsEffective: number
  readonly fastTurns: number | null
  readonly fastTurnsEffective: number
  readonly rewriteTurns: number | null
  readonly rewriteTurnsEffective: number
  readonly authorMaxTokens: number | null
  readonly authorMaxTokensEffective: number
  /** 角色 → 实际生效预算（配置能被生产 parser 接受时用同一解析器落定；否则 null） */
  readonly modelBudgets: readonly V3EffectiveModelBudget[] | null
  readonly comparisonGroup: string | null
}

/** 预注册文件的关键字段（只取判定口径，不含任何提示词/正文） */
export interface V3AuditedPrereg {
  readonly file: string
  readonly comparison: boolean | null
  readonly heldout: boolean | null
  readonly attempts: readonly number[] | null
  readonly caps: Readonly<Record<string, number>> | null
}

/** 冻结回执（`inputs/preflight.json`）里与预算相关的字段 */
export interface V3AuditedReceipt {
  readonly file: string
  readonly authorTurns: number | null
  readonly fastTurns: number | null
  readonly rewriteTurns: number | null
  readonly modelBudgets: ReadonlyArray<{ role: string; maxTokens: number }> | null
}

/** 一条检查（`ok:false` = 需要人来解释，不是免责声明） */
export interface V3AuditCheck {
  readonly id: string
  readonly ok: boolean
  readonly detail: string
}

/** 单个 run 目录的完整核查报告 */
export interface V3RunAudit {
  readonly runDir: string
  readonly runId: string
  readonly config: V3AuditedConfig | null
  readonly prereg: V3AuditedPrereg | null
  readonly receipt: V3AuditedReceipt | null
  readonly harnesses: readonly V3AuditedHarness[]
  readonly transcripts: readonly V3AuditedTranscript[]
  readonly checks: readonly V3AuditCheck[]
}

/** 生产缺省（报告里必须与代码常量同源，不手抄数字） */
export const V3_AUDIT_PRODUCTION_DEFAULTS = {
  authorTurns: V3_AUTHOR_TURNS_DEFAULT,
  authorMaxTokens: V3_MODEL_DEFAULT_MAX_TOKENS,
  fastTurns: V3_FAST_TURNS,
  rewriteTurns: V3_REWRITE_TURNS_DEFAULT,
} as const

// ── 文件发现 ──────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".cache"])

/** 递归列出 `root` 下的普通文件（相对路径；跳过依赖/缓存目录，深度上限 10） */
async function listFiles(root: string, depth = 0): Promise<string[]> {
  if (depth > 10) return []
  const out: string[] = []
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".") continue
    const abs = join(root, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      out.push(...await listFiles(abs, depth + 1))
    } else if (entry.isFile()) {
      out.push(abs)
    }
  }
  return out
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

// ── transcript ────────────────────────────────────────────────────────────

/**
 * 解析一行 transcript。**只**读 `finishReason` 与 `usage`；`raw` / `feedback` /
 * `responseEvents` / `reasoning` 等承载正文的键在读完后即被丢弃。
 */
export function parseTranscriptRecord(line: string, index: number): V3AuditedTranscriptRecord | null {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const usage = typeof record.usage === "object" && record.usage !== null && !Array.isArray(record.usage)
    ? record.usage as Record<string, unknown>
    : {}
  const details = typeof usage.completion_tokens_details === "object" && usage.completion_tokens_details !== null
    ? usage.completion_tokens_details as Record<string, unknown>
    : {}
  const finishReason = typeof record.finishReason === "string" && record.finishReason.trim().length > 0
    ? record.finishReason.trim()
    : null
  return {
    index,
    finishReason,
    promptTokens: finiteNumber(usage.prompt_tokens),
    completionTokens: finiteNumber(usage.completion_tokens),
    totalTokens: finiteNumber(usage.total_tokens),
    reasoningTokens: finiteNumber(details.reasoning_tokens),
  }
}

/** 聚合一个 transcript 文件（纯函数） */
export function aggregateTranscript(file: string, lines: readonly string[]): V3AuditedTranscript {
  const records: V3AuditedTranscriptRecord[] = []
  let missingFinishReason = 0
  let missingUsage = 0
  let usageArithmeticMismatches = 0
  const finishReasons: Record<string, number> = {}
  let promptTokens = 0
  let completionTokens = 0
  let totalTokens = 0
  let reasoningTokens = 0
  let maxCompletionTokens = 0
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    const record = parseTranscriptRecord(trimmed, index)
    if (record === null) {
      missingUsage += 1
      return
    }
    records.push(record)
    if (record.finishReason === null) missingFinishReason += 1
    else finishReasons[record.finishReason] = (finishReasons[record.finishReason] ?? 0) + 1
    if (record.promptTokens === null || record.completionTokens === null) missingUsage += 1
    else {
      promptTokens += record.promptTokens
      completionTokens += record.completionTokens
      maxCompletionTokens = Math.max(maxCompletionTokens, record.completionTokens)
      if (record.totalTokens === null) missingUsage += 1
      else {
        totalTokens += record.totalTokens
        if (record.totalTokens !== record.promptTokens + record.completionTokens) usageArithmeticMismatches += 1
      }
    }
    if (record.reasoningTokens !== null) reasoningTokens += record.reasoningTokens
  })
  return {
    file,
    records,
    requests: records.length,
    finishReasons,
    usage: { promptTokens, completionTokens, totalTokens, reasoningTokens, maxCompletionTokens },
    missingFinishReason,
    missingUsage,
    usageArithmeticMismatches,
  }
}

// ── 配置 / 预注册 / harness ────────────────────────────────────────────────

function readJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** 配置读取（`candidate-config.json` 优先，其次 `inputs/manifest.json`） */
export async function auditConfig(runDir: string): Promise<V3AuditedConfig | null> {
  const candidates = [join(runDir, "candidate-config.json"), join(runDir, "inputs", "manifest.json")]
  for (const file of candidates) {
    let text: string
    try {
      text = await readFile(file, "utf-8")
    } catch {
      continue
    }
    const raw = readJsonObject(text)
    if (raw === null) continue
    const arm = typeof raw.arm === "string" && (V3_ARMS as readonly string[]).includes(raw.arm) ? raw.arm as V3Arm : null
    const models = typeof raw.models === "object" && raw.models !== null ? raw.models as Record<string, unknown> : {}
    const author = typeof models.author === "object" && models.author !== null ? models.author as Record<string, unknown> : {}
    const authorTurns = finiteNumber(raw.authorTurns)
    const fastTurns = finiteNumber(raw.fastTurns)
    const rewriteTurns = finiteNumber(raw.rewriteTurns)
    const authorMaxTokens = finiteNumber(author.maxTokens)
    // 能用生产 parser 解出配置时，用**同一份**生效预算解析器落定缺省值（不另写一套推导）；
    // 历史/手工配置解不出时退回"显式值或生产缺省"，并在 modelBudgets=null 上如实标记。
    let modelBudgets: readonly V3EffectiveModelBudget[] | null = null
    let authorTurnsEffective = authorTurns ?? V3_AUTHOR_TURNS_DEFAULT
    let fastTurnsEffective = fastTurns ?? V3_FAST_TURNS
    let rewriteTurnsEffective = rewriteTurns ?? V3_REWRITE_TURNS_DEFAULT
    let authorMaxTokensEffective = authorMaxTokens ?? V3_MODEL_DEFAULT_MAX_TOKENS
    const parsed = parseV3Config(raw)
    if (parsed.config !== null) {
      try {
        modelBudgets = v3EffectiveModelBudgetsOf(parsed.config)
        authorTurnsEffective = v3EffectiveAuthorTurnsOf(parsed.config)
        fastTurnsEffective = v3EffectiveFastTurnsOf(parsed.config)
        rewriteTurnsEffective = v3EffectiveRewriteTurnsOf(parsed.config)
        authorMaxTokensEffective = modelBudgets.find((budget) => budget.role === "author")?.maxTokens ?? authorMaxTokensEffective
      } catch {
        modelBudgets = null
      }
    }
    const capsRaw = typeof raw.caps === "object" && raw.caps !== null && !Array.isArray(raw.caps) ? raw.caps as Record<string, unknown> : null
    const caps: Record<string, number> = {}
    if (capsRaw !== null) {
      for (const key of ["games", "calls", "tokens"] as const) {
        const value = finiteNumber(capsRaw[key])
        if (value !== null) caps[key] = value
      }
    }
    return {
      file: relative(runDir, file).split("\\").join("/"),
      schema: typeof raw.schema === "string" ? raw.schema : null,
      arm,
      armParts: arm === null ? null : (() => {
        const parts = v3ArmPartsOf(arm)
        return { line: parts.line, tool: parts.tool, population: parts.population }
      })(),
      rounds: finiteNumber(raw.rounds),
      caps: Object.keys(caps).length > 0 ? caps : null,
      authorTurns,
      authorTurnsEffective,
      fastTurns,
      fastTurnsEffective,
      rewriteTurns,
      rewriteTurnsEffective,
      authorMaxTokens,
      authorMaxTokensEffective,
      modelBudgets,
      comparisonGroup: typeof raw.comparisonGroup === "string" ? raw.comparisonGroup : null,
    }
  }
  return null
}

/** 预注册读取（只取判定口径字段） */
export async function auditPrereg(runDir: string): Promise<V3AuditedPrereg | null> {
  const file = join(runDir, "prereg.json")
  let text: string
  try {
    text = await readFile(file, "utf-8")
  } catch {
    return null
  }
  const raw = readJsonObject(text)
  if (raw === null) return null
  const capsRaw = typeof raw.caps === "object" && raw.caps !== null && !Array.isArray(raw.caps) ? raw.caps as Record<string, unknown> : null
  const caps: Record<string, number> = {}
  if (capsRaw !== null) {
    for (const key of ["games", "calls", "tokens"] as const) {
      const value = finiteNumber(capsRaw[key])
      if (value !== null) caps[key] = value
    }
  }
  const attempts = Array.isArray(raw.attempts)
    ? raw.attempts.filter((item): item is number => typeof item === "number" && Number.isInteger(item))
    : null
  return {
    file: relative(runDir, file).split("\\").join("/"),
    comparison: typeof raw.comparison === "boolean" ? raw.comparison : null,
    heldout: typeof raw.heldout === "boolean" ? raw.heldout : null,
    attempts,
    caps: Object.keys(caps).length > 0 ? caps : null,
  }
}

/** 冻结回执读取：只取 `authorTurns` 与 `modelBudgets`（两者都必须写进回执） */
export async function auditReceipt(runDir: string): Promise<V3AuditedReceipt | null> {
  const file = join(runDir, "inputs", "preflight.json")
  let text: string
  try {
    text = await readFile(file, "utf-8")
  } catch {
    return null
  }
  const raw = readJsonObject(text)
  if (raw === null) return null
  const budgetsRaw = Array.isArray(raw.modelBudgets) ? raw.modelBudgets : null
  const modelBudgets = budgetsRaw === null
    ? null
    : budgetsRaw.flatMap((item) => {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return []
      const record = item as Record<string, unknown>
      const role = typeof record.role === "string" ? record.role : null
      const maxTokens = finiteNumber(record.maxTokens)
      return role !== null && maxTokens !== null ? [{ role, maxTokens }] : []
    })
  return {
    file: relative(runDir, file).split("\\").join("/"),
    authorTurns: finiteNumber(raw.authorTurns),
    fastTurns: finiteNumber(raw.fastTurns),
    rewriteTurns: finiteNumber(raw.rewriteTurns),
    modelBudgets,
  }
}

/** harness sidecar 读取（只取轮次/终止/模型/计数） */
export function parseHarness(file: string, text: string): V3AuditedHarness | null {
  const raw = readJsonObject(text)
  if (raw === null) return null
  return {
    file,
    turns: finiteNumber(raw.turns),
    terminatedBy: typeof raw.terminatedBy === "string" ? raw.terminatedBy : null,
    model: typeof raw.model === "string" ? raw.model : null,
    drafts: finiteNumber(raw.drafts),
    protocolErrors: finiteNumber(raw.protocolErrors),
  }
}

// ── 检查 ──────────────────────────────────────────────────────────────────

function capsEqual(left: Readonly<Record<string, number>> | null, right: Readonly<Record<string, number>> | null): boolean {
  if (left === null || right === null) return false
  return left.games === right.games && left.calls === right.calls && left.tokens === right.tokens
}

/** 由已读取的事实生成检查清单（纯函数；每条都要能指向具体文件/数字） */
export function auditChecks(input: {
  readonly config: V3AuditedConfig | null
  readonly prereg: V3AuditedPrereg | null
  readonly receipt: V3AuditedReceipt | null
  readonly harnesses: readonly V3AuditedHarness[]
  readonly transcripts: readonly V3AuditedTranscript[]
  readonly comparisonFileExists: boolean
  readonly preflightFileExists: boolean
}): V3AuditCheck[] {
  const checks: V3AuditCheck[] = []
  const { config, prereg, harnesses, transcripts } = input

  // ① transcript 元数据完整（finishReason + usage 都在；缺了就不能说"实际 finish/usage"）
  const missing = transcripts.reduce((n, item) => n + item.missingFinishReason + item.missingUsage, 0)
  checks.push({
    id: "transcript-metadata-complete",
    ok: transcripts.length > 0 && missing === 0,
    detail: transcripts.length === 0
      ? "没有找到 *.transcript.jsonl：无法核查实际 finish/usage"
      : `${transcripts.length} 个 transcript、${transcripts.reduce((n, item) => n + item.requests, 0)} 条请求；`
        + `缺 finishReason ${transcripts.reduce((n, item) => n + item.missingFinishReason, 0)} 条、`
        + `缺 usage ${transcripts.reduce((n, item) => n + item.missingUsage, 0)} 条`,
  })

  // ② 用量算术：total = prompt + completion（逐条）
  const mismatches = transcripts.reduce((n, item) => n + item.usageArithmeticMismatches, 0)
  checks.push({
    id: "transcript-usage-arithmetic",
    ok: mismatches === 0,
    detail: mismatches === 0 ? "每条请求的 total_tokens == prompt_tokens + completion_tokens" : `${mismatches} 条请求的 total != prompt + completion`,
  })

  // ③ harness 终止方式可读（terminatedBy 决定"是否真的交出 final"）
  const badHarness = harnesses.filter((item) => item.turns === null || item.terminatedBy === null)
  checks.push({
    id: "harness-termination-recorded",
    ok: harnesses.length > 0 && badHarness.length === 0,
    detail: harnesses.length === 0
      ? "没有找到 *.harness.json"
      : badHarness.length === 0
        ? harnesses.map((item) => `${item.file}: turns=${item.turns} terminatedBy=${item.terminatedBy}`).join("；")
        : `${badHarness.length} 个 harness 缺 turns/terminatedBy`,
  })

  // ④ 臂与类型可读（arm 必须是四臂之一）
  checks.push({
    id: "arm-type-declared",
    ok: config?.arm !== null && config?.arm !== undefined,
    detail: config === null
      ? "没有 candidate-config.json / inputs/manifest.json"
      : config.arm === null
        ? `arm 不在 ${V3_ARMS.join(" / ")} 内`
        : `${config.arm}（line=${config.armParts?.line} tool=${config.armParts?.tool} population=${config.armParts?.population}）`,
  })

  // ⑤ 比较预注册：登记了 comparisonGroup 就必须有 inputs/comparison.json；没有就是"未登记比较"
  const comparisonGroup = config?.comparisonGroup ?? null
  if (comparisonGroup === null) {
    checks.push({
      id: "comparison-registration",
      ok: true,
      detail: "未声明 comparisonGroup：这是单臂运行，不能当作已登记的四臂等预算对照",
    })
  } else {
    checks.push({
      id: "comparison-registration",
      ok: input.comparisonFileExists,
      detail: input.comparisonFileExists
        ? `comparisonGroup=${comparisonGroup} 已登记 inputs/comparison.json`
        : `comparisonGroup=${comparisonGroup} 但没有 inputs/comparison.json：冻结登记缺失`,
    })
  }

  // ⑥ 预注册与配置一致（caps / attempts / comparison 字段类型）
  if (prereg === null) {
    // 生产 CLI（`plan:evolve-v3 --execute`）把预注册事实冻在 `inputs/preflight.json` +
    // `inputs/manifest.json`，没有独立 `prereg.json`；两者任一存在都不算缺失。
    checks.push({
      id: "prereg-alignment",
      ok: input.preflightFileExists || config !== null,
      detail: input.preflightFileExists
        ? "无独立 prereg.json；预注册以 inputs/preflight.json + inputs/manifest.json 冻结"
        : config === null
          ? "没有 prereg.json，也没有配置：无法核对预注册"
          : "没有 prereg.json：这不是一份带预注册的运行目录（草图/预检目录可以接受）",
    })
  } else {
    const problems: string[] = []
    if (prereg.comparison === true && comparisonGroup === null) problems.push("prereg.comparison=true 但配置没有 comparisonGroup")
    if (prereg.attempts === null || prereg.attempts.length === 0) problems.push("prereg.attempts 缺失或为空")
    else if (prereg.attempts.some((turns) => turns < 3)) problems.push(`prereg.attempts 含 <3 的轮次（${prereg.attempts.join(",")}）：不足以完成三阶段协议`)
    if (prereg.caps !== null && config !== null && !capsEqual(prereg.caps, config.caps)) {
      problems.push(`prereg.caps=${JSON.stringify(prereg.caps)} 与配置 caps=${JSON.stringify(config.caps)} 不一致`)
    }
    checks.push({
      id: "prereg-alignment",
      ok: problems.length === 0,
      detail: problems.length === 0
        ? `comparison=${String(prereg.comparison)} heldout=${String(prereg.heldout)} attempts=[${(prereg.attempts ?? []).join(",")}]`
        : problems.join("；"),
    })
  }

  // ⑦ 生产缺省偏离（不是失败：只把"这次用的是什么"写清楚）
  if (config !== null) {
    const deviations: string[] = []
    if (config.authorTurnsEffective !== V3_AUDIT_PRODUCTION_DEFAULTS.authorTurns) {
      deviations.push(`authorTurns=${config.authorTurnsEffective}（缺省 ${V3_AUDIT_PRODUCTION_DEFAULTS.authorTurns}）`)
    }
    if (config.fastTurnsEffective !== V3_AUDIT_PRODUCTION_DEFAULTS.fastTurns) {
      deviations.push(`fastTurns=${config.fastTurnsEffective}（缺省 ${V3_AUDIT_PRODUCTION_DEFAULTS.fastTurns}）`)
    }
    if (config.rewriteTurnsEffective !== V3_AUDIT_PRODUCTION_DEFAULTS.rewriteTurns) {
      deviations.push(`rewriteTurns=${config.rewriteTurnsEffective}（缺省 ${V3_AUDIT_PRODUCTION_DEFAULTS.rewriteTurns}）`)
    }
    if (config.authorMaxTokensEffective !== V3_AUDIT_PRODUCTION_DEFAULTS.authorMaxTokens) {
      deviations.push(`author.maxTokens=${config.authorMaxTokensEffective}（缺省 ${V3_AUDIT_PRODUCTION_DEFAULTS.authorMaxTokens}）`)
    }
    checks.push({
      id: "production-defaults",
      ok: true,
      detail: deviations.length === 0
        ? "authorTurns / fastTurns / rewriteTurns / author.maxTokens 均取生产缺省"
        : `偏离生产缺省：${deviations.join("；")}（对照实验里各臂必须一致）`,
    })
  }

  // ⑧ 冻结回执写明生效预算：新执行必须能从 `inputs/preflight.json` 直接读出实际轮数与
  // 各角色 token 上限；历史 receipt（早于本口径）在这里如实显形为缺口，不回溯改写。
  if (input.receipt === null) {
    checks.push({
      id: "receipt-effective-budgets",
      ok: true,
      detail: input.preflightFileExists
        ? "inputs/preflight.json 存在但读不出 JSON 对象（已单独报）"
        : "没有 inputs/preflight.json（非生产入口/草图目录）：无回执可核",
    })
  } else {
    const receipt = input.receipt
    const problems: string[] = []
    if (receipt.authorTurns === null) problems.push("回执缺 authorTurns（无法确认实际起草轮数）")
    else if (config !== null && receipt.authorTurns !== config.authorTurnsEffective) {
      problems.push(`回执 authorTurns=${receipt.authorTurns} 与配置生效值 ${config.authorTurnsEffective} 不一致`)
    }
    if (receipt.fastTurns === null) problems.push("回执缺 fastTurns（无法确认实际快环轮数）")
    else if (config !== null && receipt.fastTurns !== config.fastTurnsEffective) {
      problems.push(`回执 fastTurns=${receipt.fastTurns} 与配置生效值 ${config.fastTurnsEffective} 不一致`)
    }
    if (receipt.rewriteTurns === null) problems.push("回执缺 rewriteTurns（无法确认实际慢环轮数）")
    else if (config !== null && receipt.rewriteTurns !== config.rewriteTurnsEffective) {
      problems.push(`回执 rewriteTurns=${receipt.rewriteTurns} 与配置生效值 ${config.rewriteTurnsEffective} 不一致`)
    }
    if (receipt.modelBudgets === null || receipt.modelBudgets.length === 0) {
      problems.push("回执缺 modelBudgets（无法确认各角色实际 token 上限）")
    } else if (config?.modelBudgets != null) {
      const recorded = new Map(receipt.modelBudgets.map((budget) => [budget.role, budget.maxTokens]))
      for (const budget of config.modelBudgets) {
        const value = recorded.get(budget.role)
        if (value !== budget.maxTokens) problems.push(`角色 ${budget.role} 回执 ${value ?? "缺"} != 配置 ${budget.maxTokens}`)
      }
    }
    checks.push({
      id: "receipt-effective-budgets",
      ok: problems.length === 0,
      detail: problems.length === 0
        ? `authorTurns=${receipt.authorTurns}；fastTurns=${receipt.fastTurns}；rewriteTurns=${receipt.rewriteTurns}；modelBudgets 覆盖 ${receipt.modelBudgets?.length ?? 0} 个角色`
        : problems.join("；") + "（历史 receipt 早于生效预算落档；新执行必须写入）",
    })
  }

  return checks
}

// ── 编排 ──────────────────────────────────────────────────────────────────

/** 核查一个 run 目录（只读；不写任何文件） */
export async function auditV3RunDir(runDirInput: string): Promise<V3RunAudit> {
  const runDir = resolve(runDirInput)
  const files = await listFiles(runDir)
  const config = await auditConfig(runDir)
  const prereg = await auditPrereg(runDir)
  const receipt = await auditReceipt(runDir)
  const harnesses: V3AuditedHarness[] = []
  const transcripts: V3AuditedTranscript[] = []
  for (const file of files.sort()) {
    if (file.endsWith(".harness.json")) {
      const text = await readFile(file, "utf-8")
      const harness = parseHarness(relative(runDir, file).split("\\").join("/"), text)
      if (harness !== null) harnesses.push(harness)
    } else if (file.endsWith(".transcript.jsonl")) {
      const text = await readFile(file, "utf-8")
      transcripts.push(aggregateTranscript(relative(runDir, file).split("\\").join("/"), text.split(/\r?\n/)))
    }
  }
  const comparisonFileExists = files.some((file) => relative(runDir, file).split("\\").join("/") === "inputs/comparison.json")
  const preflightFileExists = files.some((file) => relative(runDir, file).split("\\").join("/") === "inputs/preflight.json")
  const checks = auditChecks({ config, prereg, receipt, harnesses, transcripts, comparisonFileExists, preflightFileExists })
  return { runDir, runId: runDir.split(/[\\/]/).pop() ?? runDir, config, prereg, receipt, harnesses, transcripts, checks }
}

/** 文本报告（只含元数据；不含任何模型正文/推理） */
export function formatV3RunAudit(audit: V3RunAudit): string {
  const lines: string[] = []
  lines.push(`# ${audit.runId}`)
  lines.push(`run: ${audit.runDir}`)
  if (audit.config !== null) {
    const config = audit.config
    lines.push(
      `config: ${config.file} schema=${config.schema ?? "?"} arm=${config.arm ?? "?"}`
        + `${config.armParts ? `（${config.armParts.line}×${config.armParts.tool}）` : ""} rounds=${config.rounds ?? "?"}`
        + ` authorTurns=${config.authorTurnsEffective}${config.authorTurns === null ? "（缺省）" : ""}`
        + ` rewriteTurns=${config.rewriteTurnsEffective}${config.rewriteTurns === null ? "（缺省）" : ""}`
        + ` author.maxTokens=${config.authorMaxTokensEffective}${config.authorMaxTokens === null ? "（缺省）" : ""}`
        + ` comparisonGroup=${config.comparisonGroup ?? "（无）"}`,
    )
  } else {
    lines.push("config: （未找到 candidate-config.json / inputs/manifest.json）")
  }
  if (audit.prereg !== null) {
    lines.push(
      `prereg: ${audit.prereg.file} comparison=${String(audit.prereg.comparison)} heldout=${String(audit.prereg.heldout)}`
        + ` attempts=[${(audit.prereg.attempts ?? []).join(",")}] caps=${JSON.stringify(audit.prereg.caps)}`,
    )
  }
  if (audit.receipt !== null) {
    lines.push(
      `receipt: ${audit.receipt.file} authorTurns=${audit.receipt.authorTurns ?? "?"} rewriteTurns=${audit.receipt.rewriteTurns ?? "?"}`
        + ` modelBudgets=${audit.receipt.modelBudgets === null ? "?" : audit.receipt.modelBudgets.map((budget) => `${budget.role}:${budget.maxTokens}`).join(",")}`,
    )
  }
  lines.push(`production defaults: authorTurns=${V3_AUDIT_PRODUCTION_DEFAULTS.authorTurns}`
    + ` author.maxTokens=${V3_AUDIT_PRODUCTION_DEFAULTS.authorMaxTokens}`
    + ` fastTurns=${V3_AUDIT_PRODUCTION_DEFAULTS.fastTurns}`
    + ` rewriteTurns=${V3_AUDIT_PRODUCTION_DEFAULTS.rewriteTurns}`)
  for (const harness of audit.harnesses) {
    lines.push(`harness: ${harness.file} turns=${harness.turns ?? "?"} terminatedBy=${harness.terminatedBy ?? "?"}`
      + ` model=${harness.model ?? "?"} drafts=${harness.drafts ?? "?"} protocolErrors=${harness.protocolErrors ?? "?"}`)
  }
  for (const transcript of audit.transcripts) {
    const finish = Object.entries(transcript.finishReasons).map(([key, value]) => `${key}:${value}`).join(",")
    lines.push(`transcript: ${transcript.file} requests=${transcript.requests} finish={${finish}}`
      + ` prompt=${transcript.usage.promptTokens} completion=${transcript.usage.completionTokens}`
      + ` total=${transcript.usage.totalTokens} reasoning=${transcript.usage.reasoningTokens}`
      + ` maxCompletion=${transcript.usage.maxCompletionTokens}`)
  }
  for (const check of audit.checks) lines.push(`[${check.ok ? "ok" : "FAIL"}] ${check.id}: ${check.detail}`)
  return lines.join("\n")
}

// ── CLI ───────────────────────────────────────────────────────────────────

export const V3_OFFLINE_AUDIT_USAGE = [
  "usage: v3-offline-artifact-audit --run <dir> [--run <dir>]... [--json] [--out <file>]",
  "",
  "  --run <dir>   已落盘的 V3 run 目录（可重复；只读，不写该目录）",
  "  --json        以 JSON 输出（默认文本）",
  "  --out <file>  额外写入一份报告文件（JSON 形态）",
].join("\n")

export interface V3OfflineAuditArgs {
  readonly runs: readonly string[]
  readonly json: boolean
  readonly out?: string
}

/** 严格解析 argv（未知旗标 / 缺值一律拒） */
export function parseV3OfflineAuditArgs(argv: readonly string[]): V3OfflineAuditArgs {
  const runs: string[] = []
  let json = false
  let out: string | undefined
  const args = argv.filter((item) => item !== "--")
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!
    if (arg === "--help" || arg === "-h") throw new Error(V3_OFFLINE_AUDIT_USAGE)
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg !== "--run" && arg !== "--out") throw new Error(`unknown flag: ${arg}\n${V3_OFFLINE_AUDIT_USAGE}`)
    const value = args[index + 1]
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} 缺少取值\n${V3_OFFLINE_AUDIT_USAGE}`)
    index += 1
    if (arg === "--run") runs.push(resolve(value))
    else out = resolve(value)
  }
  if (runs.length === 0) throw new Error(`至少给一个 --run\n${V3_OFFLINE_AUDIT_USAGE}`)
  return { runs, json, ...(out !== undefined ? { out } : {}) }
}

/** CLI 主函数：返回退出码（1 = 有检查失败） */
export async function runV3OfflineArtifactAudit(argv: readonly string[]): Promise<number> {
  const options = parseV3OfflineAuditArgs(argv)
  const audits: V3RunAudit[] = []
  for (const run of options.runs) audits.push(await auditV3RunDir(run))
  const report = JSON.stringify({ defaults: V3_AUDIT_PRODUCTION_DEFAULTS, runs: audits }, null, 2) + "\n"
  if (options.out !== undefined) await writeFile(options.out, report, { flag: "wx" })
  if (options.json) process.stdout.write(report)
  else for (const audit of audits) process.stdout.write(`${formatV3RunAudit(audit)}\n\n`)
  return audits.every((audit) => audit.checks.every((check) => check.ok)) ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await runV3OfflineArtifactAudit(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
