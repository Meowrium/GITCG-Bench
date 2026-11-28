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
 * option-seq-ab — 方案 B（intent script / `--option-sequences`）的小范围 A/B 实验编排。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/option-seq-ab.ts --out output/option-seq-ab-20260930 \
 *     [--dry-run] [--smoke] [--only-stage author|validate|batch0|reflect1|batch1|reflect2|batch2|arena|report]
 *
 * ── 实验矩阵（预注册，不得中途改）────────────────────────────────────────
 * - 模型：唯一 ds = { baseUrl https://api.deepseek.com, model deepseek-flash,
 *   apiKeyEnv DEEPSEEK_API_KEY, maxTokens 65536 }。
 * - 卡组：d0 / d1 / d7（复用 skillboost-ab-20260924 的牌码）。
 * - 两臂：off（控制）/ on（处理），**唯一自变量** = `--option-sequences off|on`；
 *   两臂都必须显式 `--strategy-form v2`（嵌套门控：v1 下脚本片段不出现）。
 * - 三代：r0 = plan:author（one-shot --turns 1，**不加 --anchor**）；r1/r2 = plan:reflect
 *   （--evidence engine-only --patch --turns 4 --option-sequences <臂>）。
 * - 证据批：每树每代一批 8 局，对手 = **对臂同卡组同代树**（cross-arm pairing），
 *   `alternateFirstPlayer` + 同 (deck,gen) seedBase（CRN 配对：同对两方向互为换位复本），
 *   concurrency 8 + `--allow-opponent-mismatch`。对手树缺失 ⇒ 退化镜像（自己打自己）
 *   并记 degraded。
 * - 强度：每卡组一个终局 arena（6 树全配对，`--games 16`），三口径 BT。
 *
 * ── 工程口径（与 skillboost-iterate.ts 同族）────────────────────────────
 * - 幂等续跑：state.json 的 done 键 + 产物存在性检查（planId / summary.json /
 *   arena-report.json），崩溃后重跑只补缺；
 * - 失败隔离：单元失败记 failures[]（key/stage/输出尾），继续跑其余单元；
 * - 版本钉扎 fail-fast：gameVersion 由 --game-version 覆盖，缺省 = 引擎 CURRENT_VERSION
 *   （脚本启动时打印与 skillboost 参考版本 v4.8.0 的差异）；arena 前逐候选核对
 *   plan.context.gameVersion，错配即 exit 1；
 * - 凭据只进子进程 env（injectedEnvOf），任何文件/日志不落 key 值；
 * - 并发池：author ≤2 / reflect ≤3 / batch 串行（批内引擎并发 8）/ arena 串行（池内 8）。
 *
 * ── 产物布局（--out 下）──────────────────────────────────────────────────
 *   config.json              预注册矩阵（含 gameVersion / seed 派生表）
 *   state.json               done 键 + journal + failures + startedAt
 *   PROGRESS.md              每单元一行（状态/耗时/产物路径）
 *   failures.json            失败单元（key/stage/输出尾）
 *   plans/<gen>/<deck>.<arm>.json     18 棵树（+ reflect 的 .harness.json/.transcript.jsonl）
 *   batches/<gen>/<deck>.<arm>/       18 个证据批（summary.json + game-* 逐局 trace）
 *   validate/<gen>.<deck>.<arm>.txt   逐树 plan:validate 原文（#20a-d 计数来源）
 *   configs/batch-*.json | arena-*.json   每次批/arena 的调用参数（复现用）
 *   arena/<deck>/arena-report.json    逐卡组终局 arena（ΔWR/CI + BT 三口径）
 *   analysis.json / analysis.md       四类读数的机器读数（零 LLM、离线）
 */

import { existsSync, readdirSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION, type Version } from "@gi-tcg/core"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { injectedEnvOf, type TournamentModel } from "./tournament-config.js"
import { createSerializedSaver, runPool, spawnPnpmAsync } from "./async-pool.js"
import { arenaArgsOf } from "./plan-iterate.js"

// ── 预注册常量 ───────────────────────────────────────────────────────────

export const ARMS = ["off", "on"] as const
export type Arm = (typeof ARMS)[number]

export interface DeckSpec {
  label: string
  code: string
}

/** 卡组（复用 skillboost-ab-20260924 牌码；顺序 = deck序，进 seed 派生） */
export const DECKS: readonly DeckSpec[] = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA" },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA" },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA" },
]

export const GENS = ["r0", "r1", "r2"] as const
export type Gen = (typeof GENS)[number]

/** 唯一模型（deepseek-flash；maxTokens 65536 为预注册值，author/reflect 两侧同值） */
export const MODEL_DS: TournamentModel = {
  name: "ds",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  maxTokens: 65536,
  reflectMaxTokens: 65536,
}

export const SEED_BASE = 20260930
/** skillboost-ab-20260924 钉的版本——只用于报告里说明「口径迁移」 */
export const REFERENCE_GAME_VERSION = "v4.8.0"

/**
 * ── 批次配置（`--config <json>`）─────────────────────────────────────────
 *
 * 把「模型 / 代际排程 / arena 候选集 / 局数」从模块常量里解耦，使同一编排脚本能跑多个
 * 模型批次（ds 批 → qm 批……）而**不改代码**：新批次 = 新 config + 新 --out（新 state）。
 * 不传 `--config` 时取 `DEFAULT_BATCH_CONFIG` = ds 批的原始矩阵（首跑行为逐字节保持）。
 *
 * 跨批次可比性由**不改动的量**保证：seed 派生公式、卡组码、gameVersion、
 * temperature / turns / stream、证据批的 cross-arm 配对与 concurrency。
 */
export interface AbBatchConfig {
  /** 实验标识（进 config.json / PROGRESS.md / analysis） */
  experiment: string
  model: TournamentModel
  /** 卡组（缺省 = 规范的 3 个；标签必须是规范标签的子集——seed 派生按标签索引） */
  decks?: readonly DeckSpec[]
  /** 需要 reflect 的代（**不含 r0**；r0 恒为 author 代） */
  reflectGens: readonly Gen[]
  /** 每个 reflect 代做哪些臂（收窄规模用；如只做 on 臂 = ["on"]） */
  reflectArms: readonly Arm[]
  /**
   * 需要跑证据批的代（缺省 = r0 + 全部 reflect 代）。
   *
   * 为什么需要这个旋钮：证据批的对手 = **对臂同代树**，而如果某一代只做了 on 臂
   * （reflectArms = ["on"]），该代的 off 树不存在 ⇒ 该代批只能退化成镜像（自己打
   * 自己），既非 cross-arm 读数、又不被任何后续 reflect 需要（下一代的 reflect 未跑）
   * ⇒ 纯属烧引擎时间。把批限制在「被下一代 reflect 真正消费的代」上。
   * 约束：reflectGens 里每一代的**前一代**必须在 batchGens 中（否则 reflect 无证据）。
   */
  batchGens?: readonly Gen[]
  /** 证据批局数（每树每代） */
  evidenceGames: number
  /** 终局 arena 每对每方向局数 */
  arenaGames: number
  /** arena 候选标签集合（`<arm>-<gen>`，按给定顺序）；缺树 ⇒ 降级注明并跳过 */
  arenaCandidates: readonly string[]
  /** 版本钉扎（缺省 = 引擎 CURRENT_VERSION） */
  gameVersion?: string
}

/** 缺省 = ds 批原始矩阵（与 2026-09-30 首跑逐字一致） */
export const DEFAULT_BATCH_CONFIG: AbBatchConfig = {
  experiment: "option-seq-ab-20260930",
  model: MODEL_DS,
  decks: DECKS,
  reflectGens: ["r1", "r2"],
  reflectArms: ["off", "on"],
  batchGens: ["r0", "r1", "r2"],
  evidenceGames: 8,
  arenaGames: 16,
  arenaCandidates: ["off-r0", "off-r1", "off-r2", "on-r0", "on-r1", "on-r2"],
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

/** 批次配置解析 + fail-fast 校验（纯；错误一次性列全） */
export function resolveBatchConfig(raw: unknown, fallback: AbBatchConfig = DEFAULT_BATCH_CONFIG): AbBatchConfig {
  const errors: string[] = []
  if (!isPlainObject(raw)) throw new Error("批次 config 必须是 JSON 对象")
  const fail = (m: string): void => {
    errors.push(m)
  }
  const experiment = typeof raw.experiment === "string" && raw.experiment !== "" ? raw.experiment : fallback.experiment
  if (experiment === "") fail("experiment 必填")

  let model = fallback.model
  if (raw.model !== undefined) {
    if (!isPlainObject(raw.model)) fail("model 必须是对象")
    else {
      const name = typeof raw.model.name === "string" ? raw.model.name : ""
      if (!/^[A-Za-z0-9._-]+$/.test(name)) fail(`model.name 非法：${JSON.stringify(name)}`)
      const baseUrl = typeof raw.model.baseUrl === "string" ? raw.model.baseUrl : ""
      if (!/^https?:\/\//.test(baseUrl)) fail(`model.baseUrl 非法：${JSON.stringify(baseUrl)}`)
      const modelId = typeof raw.model.model === "string" ? raw.model.model : ""
      if (modelId === "") fail("model.model 必填（API 侧模型名）")
      const apiKeyEnv = typeof raw.model.apiKeyEnv === "string" ? raw.model.apiKeyEnv : ""
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) fail(`model.apiKeyEnv 非法：${JSON.stringify(apiKeyEnv)}`)
      const maxTokens = typeof raw.model.maxTokens === "number" && Number.isInteger(raw.model.maxTokens) && raw.model.maxTokens >= 1 ? raw.model.maxTokens : undefined
      const reflectMaxTokens = typeof raw.model.reflectMaxTokens === "number" && Number.isInteger(raw.model.reflectMaxTokens) && raw.model.reflectMaxTokens >= 1 ? raw.model.reflectMaxTokens : undefined
      model = { name, baseUrl, model: modelId, apiKeyEnv, ...(maxTokens !== undefined ? { maxTokens } : {}), ...(reflectMaxTokens !== undefined ? { reflectMaxTokens } : {}) }
    }
  }

  let decks: readonly DeckSpec[] = fallback.decks ?? DECKS
  if (raw.decks !== undefined) {
    if (!Array.isArray(raw.decks) || raw.decks.length < 1) fail("decks 必须是非空数组")
    else {
      const labels = raw.decks.map((d) => (isPlainObject(d) ? String(d.label ?? "") : ""))
      for (const l of labels) {
        if (deckIdxOf(l, DECKS) < 0) fail(`decks[].label 必须是规范卡组标签之一（${DECKS.map((d) => d.label).join("/")}），收到 ${JSON.stringify(l)}——seed 派生按标签索引，不接受新标签`)
      }
      decks = raw.decks.map((d) => (isPlainObject(d) ? { label: String(d.label), code: String(d.code ?? "") } : { label: "", code: "" }))
    }
  }

  const gensRaw = raw.reflectGens ?? fallback.reflectGens
  if (!Array.isArray(gensRaw) || gensRaw.some((g) => g !== "r1" && g !== "r2")) fail("reflectGens 只能是 [\"r1\",\"r2\"] 的子集")
  const reflectGens = (Array.isArray(gensRaw) ? gensRaw : []).filter((g): g is "r1" | "r2" => g === "r1" || g === "r2")

  const batchGensRaw = raw.batchGens ?? fallback.batchGens ?? ["r0", ...reflectGens]
  if (!Array.isArray(batchGensRaw) || batchGensRaw.some((g) => g !== "r0" && g !== "r1" && g !== "r2")) {
    fail("batchGens 只能是 [\"r0\",\"r1\",\"r2\"] 的子集")
  }
  const batchGens = (Array.isArray(batchGensRaw) ? batchGensRaw : []).filter((g): g is Gen => g === "r0" || g === "r1" || g === "r2")
  if (!batchGens.includes("r0")) fail("batchGens 必须含 r0（r0 证据批是 r1 reflect 的唯一证据来源）")
  for (const g of reflectGens) {
    const prev: Gen = g === "r1" ? "r0" : "r1"
    if (!batchGens.includes(prev)) fail(`reflectGens 含 ${g}，但其证据代 ${prev} 不在 batchGens 中 ⇒ reflect 无证据可用`)
  }

  const armsRaw = raw.reflectArms ?? fallback.reflectArms
  if (!Array.isArray(armsRaw) || armsRaw.some((a) => a !== "off" && a !== "on")) fail("reflectArms 只能是 [\"off\",\"on\"] 的子集")
  const reflectArms = (Array.isArray(armsRaw) ? armsRaw : []).filter((a): a is Arm => a === "off" || a === "on")

  const intField = (key: string, def: number): number => {
    const v = raw[key]
    if (v === undefined) return def
    if (!Number.isInteger(v) || (v as number) < 1) {
      fail(`${key} 必须是 ≥1 的整数（实为 ${JSON.stringify(v)}）`)
      return def
    }
    return v as number
  }
  const evidenceGames = intField("evidenceGames", fallback.evidenceGames)
  const arenaGames = intField("arenaGames", fallback.arenaGames)

  const labelsRaw = raw.arenaCandidates ?? fallback.arenaCandidates
  if (!Array.isArray(labelsRaw) || labelsRaw.length < 2) fail("arenaCandidates 至少 2 个标签")
  const arenaCandidates: string[] = []
  for (const l of Array.isArray(labelsRaw) ? labelsRaw : []) {
    const label = String(l)
    const i = label.indexOf("-")
    const arm = i > 0 ? label.slice(0, i) : ""
    const gen = i > 0 ? label.slice(i + 1) : ""
    if ((arm !== "off" && arm !== "on") || (gen !== "r0" && gen !== "r1" && gen !== "r2")) {
      fail(`arenaCandidates 标签非法：${JSON.stringify(label)}（形态 = "<off|on>-<r0|r1|r2>"）`)
      continue
    }
    arenaCandidates.push(label)
  }

  let gameVersion: string | undefined
  if (raw.gameVersion !== undefined) {
    try {
      const v = parseGameVersion(typeof raw.gameVersion === "string" ? raw.gameVersion : undefined)
      if (v === undefined) fail("gameVersion 不能为空")
      else gameVersion = v
    } catch (e) {
      fail(`gameVersion：${msgOf(e)}`)
    }
  }

  if (errors.length > 0) {
    const lines = errors.map((e) => `  - ${e}`).join(String.fromCharCode(10))
    throw new Error(`批次 config 校验失败（${errors.length} 项）：` + String.fromCharCode(10) + lines)
  }
  return { experiment, model, decks, reflectGens, reflectArms, batchGens, evidenceGames, arenaGames, arenaCandidates, ...(gameVersion !== undefined ? { gameVersion } : {}) }
}

/** 证据批局数 / 每方向（预注册） */
export const EVIDENCE_GAMES = 8
/** 终局 arena 每对每方向局数（预注册；噪声声明见 analysis.md） */
export const ARENA_GAMES = 16

const AUTHOR_TIMEOUT_MS = 4 * 60 * 60 * 1000
const REFLECT_TIMEOUT_MS = 4 * 60 * 60 * 1000
const BATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000
const ARENA_TIMEOUT_MS = 6 * 60 * 60 * 1000
const LLM_ATTEMPTS = 3

// ── 命名 / seed 派生（纯）────────────────────────────────────────────────

export function deckIdxOf(label: string, decks: readonly DeckSpec[] = DECKS): number {
  const i = decks.findIndex((d) => d.label === label)
  if (i < 0) throw new Error(`未知卡组标签：${label}`)
  return i
}

export function armIdxOf(arm: Arm): number {
  return arm === "off" ? 0 : 1
}

/** r0 起草 seed（预注册公式：seedBase + deck序×100 + arm序） */
export function authorSeedOf(deck: string, arm: Arm): number {
  return SEED_BASE + deckIdxOf(deck) * 100 + armIdxOf(arm)
}

/** reflect seed（r1/r2；同系衍生：+3000 段，deck×1000 + arm×100 + gen×10） */
export function reflectSeedOf(deck: string, arm: Arm, gen: Gen): number {
  return SEED_BASE + 3000 + deckIdxOf(deck) * 1000 + armIdxOf(arm) * 100 + (gen === "r1" ? 1 : 2) * 10
}

/** 证据批 seedBase（**(deck,gen) 内两臂同值** —— CRN 配对：同对两方向互为换位复本） */
export function batchSeedOf(deck: string, gen: Gen): number {
  return SEED_BASE + 6000 + deckIdxOf(deck) * 1000 + (gen === "r0" ? 0 : gen === "r1" ? 1 : 2) * 100
}

/** 终局 arena seedBase（预注册公式：seedBase+9000+deck序） */
export function arenaSeedOf(deck: string): number {
  return SEED_BASE + 9000 + deckIdxOf(deck)
}

export function authorKeyOf(deck: string, arm: Arm): string {
  return `author|${deck}|${arm}`
}

export function validateKeyOf(gen: Gen, deck: string, arm: Arm): string {
  return `validate|${gen}|${deck}|${arm}`
}

export function batchKeyOf(gen: Gen, deck: string, arm: Arm): string {
  return `batch|${gen}|${deck}|${arm}`
}

export function reflectKeyOf(gen: Gen, deck: string, arm: Arm): string {
  return `reflect|${gen}|${deck}|${arm}`
}

export function arenaKeyOf(deck: string): string {
  return `arena|${deck}`
}

/** arena 节点标签：`<arm>-<gen>`（同一卡组池内唯一） */
export function arenaLabelOf(arm: Arm, gen: Gen): string {
  return `${arm}-${gen}`
}

export function otherArm(arm: Arm): Arm {
  return arm === "off" ? "on" : "off"
}

// ── 工具 ─────────────────────────────────────────────────────────────────

function tail(text: string, lines = 10): string {
  return text.trim().split("\n").slice(-lines).join("\n")
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${path}.tmp`
  await writeFile(tmp, text, "utf-8")
  try {
    await rename(tmp, path)
  } catch {
    await writeFile(path, text, "utf-8")
  }
}

async function readJsonIfExists(path: string): Promise<unknown | undefined> {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return undefined
  }
}

/** 计划文件的 planId（读不出/缺字段 ⇒ null；幂等判据共用） */
async function planIdOf(path: string): Promise<string | null> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return null
  const id = (raw as { planId?: unknown }).planId
  return typeof id === "string" && id !== "" ? id : null
}

async function planGameVersionOf(path: string): Promise<string | undefined> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return undefined
  const v = (raw as { context?: { gameVersion?: unknown } }).context?.gameVersion
  return typeof v === "string" ? v : undefined
}

/** 毫秒 → `1m23s` / `12.3s` */
function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}m${Math.round(s - m * 60)}s`
}

const fmtPct = (v: number | null | undefined): string =>
  typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "n/a"

const fmtNum = (v: number | null | undefined, digits = 3): string =>
  typeof v === "number" && Number.isFinite(v) ? v.toFixed(digits) : "n/a"

/**
 * Wilson 95% 区间（纯）：k 成功 / n 试验。用于**直接配对读数** ΔWR 的区间——
 * ΔWR = (W−L)/(W+L) = 2p − 1（平局不进分母），故 CI = [2·lo − 1, 2·hi − 1]。
 * 注意：这与 `bt.*.contrasts[].ci95`（BT 模型拟合对比的区间）**不是同一个量**，
 * 两者必须分列，不可混读。
 */
export function wilson95(k: number, n: number): { low: number; high: number } | null {
  if (!Number.isFinite(k) || !Number.isFinite(n) || n <= 0) return null
  const z = 1.959963984540054
  const phat = k / n
  const denom = 1 + (z * z) / n
  const center = (phat + (z * z) / (2 * n)) / denom
  const half = (z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n))) / denom
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) }
}

/** 直接配对 ΔWR 的 Wilson 95% 区间（百分点；n = 决胜槽位） */
function directDeltaCiPp(aWins: number, bWins: number): { lowPp: number; highPp: number } | null {
  const n = aWins + bWins
  const ci = wilson95(aWins, n)
  if (ci === null) return null
  return { lowPp: (2 * ci.low - 1) * 100, highPp: (2 * ci.high - 1) * 100 }
}

// ── state / journal ──────────────────────────────────────────────────────

interface JournalEntry {
  key: string
  stage: string
  status: "done" | "failed" | "skipped" | "degraded"
  ms: number
  artifact: string | null
  attempts?: number
  note?: string
  at: string
}

interface FailureRecord {
  key: string
  stage: string
  error: string
  at: string
}

interface AbState {
  startedAt: string
  done: Record<string, true>
  journal: JournalEntry[]
  failures: FailureRecord[]
  /** LLM 子进程实际尝试次数（author + reflect；报告里的调用计数） */
  llmAttempts: number
  /** 降级记录（镜像退化 / 缺树降级） */
  degraded: Array<{ key: string; note: string; at: string }>
}

async function loadState(path: string): Promise<AbState> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) {
    return { startedAt: new Date().toISOString(), done: {}, journal: [], failures: [], llmAttempts: 0, degraded: [] }
  }
  const s = raw as Partial<AbState>
  return {
    startedAt: s.startedAt ?? new Date().toISOString(),
    done: s.done ?? {},
    journal: s.journal ?? [],
    failures: s.failures ?? [],
    llmAttempts: typeof s.llmAttempts === "number" ? s.llmAttempts : 0,
    degraded: s.degraded ?? [],
  }
}

function renderProgress(state: AbState, out: string, gameVersion: string, cfg: AbBatchConfig): string {
  const lines: string[] = []
  const done = state.journal.filter((j) => j.status === "done").length
  const failed = state.journal.filter((j) => j.status === "failed").length
  const decks = cfg.decks ?? DECKS
  const gens: Gen[] = ["r0", ...cfg.reflectGens]
  lines.push(`# ${cfg.experiment} 进度账`, "")
  lines.push(`实验：方案 B（intent script / \`--option-sequences\`）小范围 A/B —— off（控制）× on（处理）双臂，`
    + `${decks.length} 卡组；代际 = ${gens.join("/")}；r0 = author 全矩阵，reflect 代/臂 = ${cfg.reflectGens.join(",") || "（无）"}/${cfg.reflectArms.join(",") || "（无）"}`)
  lines.push("")
  lines.push(`- 编排：\`scripts/ops/option-seq-ab.ts\`（幂等续跑；state.json 记 done 键；批次由 --config 驱动）`)
  lines.push(`- 模型：${cfg.model.name}=${cfg.model.model}（唯一）；gameVersion=${gameVersion}；seedBase=${SEED_BASE}；证据批 ${cfg.evidenceGames} 局/树；arena ${cfg.arenaGames} 局/对/方向`)
  lines.push(`- 启动：${state.startedAt}；本文件生成于 ${new Date().toISOString()}`)
  lines.push(`- 已完成单元 ${done}，失败单元 ${failed}，降级记录 ${state.degraded.length}，LLM 子进程尝试 ${state.llmAttempts} 次`)
  lines.push("")
  lines.push("## 单元台账（每单元一行）", "")
  lines.push("| 状态 | 阶段 | key | 耗时 | attempts | 产物 | 备注 |")
  lines.push("|---|---|---|---:|---:|---|---|")
  const rel = (p: string | null): string => (p === null ? "—" : p.startsWith(out) ? p.slice(out.length + 1).replace(/\\/g, "/") : p.replace(/\\/g, "/"))
  for (const j of state.journal) {
    lines.push(`| ${j.status} | ${j.stage} | \`${j.key}\` | ${fmtMs(j.ms)} | ${j.attempts ?? "—"} | ${rel(j.artifact)} | ${(j.note ?? "").replace(/\|/g, "/")} |`)
  }
  if (state.degraded.length > 0) {
    lines.push("", "## 降级记录", "")
    for (const d of state.degraded) lines.push(`- \`${d.key}\`：${d.note}`)
  }
  if (state.failures.length > 0) {
    lines.push("", "## 失败清单", "")
    for (const f of state.failures) lines.push(`- [${f.stage}] \`${f.key}\`：${f.error.split("\n")[0]}`)
  }
  lines.push("")
  return lines.join("\n")
}

// ── 主流程 ───────────────────────────────────────────────────────────────

const STAGE_IDS = ["author", "validate", "batch0", "reflect1", "batch1", "reflect2", "batch2", "arena", "report"] as const
type StageId = (typeof STAGE_IDS)[number]

const USAGE = "usage: option-seq-ab --out <dir> [--config <json>] [--compare <other-analysis.json>] [--dry-run] [--smoke] [--only-stage author|validate|batch0|reflect1|batch1|reflect2|batch2|arena|report] [--game-version <v>] [--author-concurrency N] [--reflect-concurrency N] [--arena-games N]"

async function main(): Promise<void> {
  loadDotEnvFallback()
  const argv = process.argv.slice(2)
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const has = (name: string): boolean => argv.includes(`--${name}`)
  const outRaw = get("out")
  const dryRun = has("dry-run")
  const smoke = has("smoke")
  const onlyStage = get("only-stage")
  if (!outRaw) {
    console.error(USAGE)
    process.exit(1)
  }
  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)

  // 批次配置（--config）：缺省 = ds 批原始矩阵（首跑行为不变）
  const configRaw = get("config")
  /** 跨批次对照：另一批 analysis.json 的路径（相对 out 或绝对） */
  const comparePath = get("compare")
  let cfg: AbBatchConfig = DEFAULT_BATCH_CONFIG
  if (configRaw !== undefined) {
    try {
      cfg = resolveBatchConfig(JSON.parse(await readFile(resolve(giRoot, configRaw), "utf-8")), DEFAULT_BATCH_CONFIG)
    } catch (e) {
      console.error(`--config 载入失败：${msgOf(e)}`)
      process.exit(1)
    }
  }
  const decks = cfg.decks ?? DECKS
  const model = cfg.model
  const reflectGens = cfg.reflectGens
  const reflectArms = cfg.reflectArms
  const allGens: Gen[] = ["r0", ...reflectGens]
  /** 要跑证据批的代（缺省 = allGens；收窄后 arena 仍可直接读树，不依赖批） */
  const batchGens: readonly Gen[] = cfg.batchGens ?? allGens
  /** 某代应存在的臂集合：r0 = author 全矩阵；reflect 代 = config.reflectArms */
  const batchArmsOf = (gen: Gen): readonly Arm[] => (gen === "r0" ? ARMS : reflectArms)
  const evidenceGames = cfg.evidenceGames

  // 版本钉扎：--game-version > config.gameVersion > 引擎 CURRENT_VERSION（预注册要求
  // 「与引擎一致」；skillboost 钉的 v4.8.0 已过期 ⇒ 统一改用新值，报告注明）
  let gameVersion: Version
  try {
    const parsed = parseGameVersion(get("game-version") ?? cfg.gameVersion ?? CURRENT_VERSION)
    if (parsed === undefined) throw new Error("空版本串")
    gameVersion = parsed
  } catch (e) {
    console.error(`--game-version 非法：${msgOf(e)}`)
    process.exit(1)
  }
  const authorConcurrency = Math.max(1, Number(get("author-concurrency") ?? "2") || 2)
  const reflectConcurrency = Math.max(1, Number(get("reflect-concurrency") ?? "3") || 3)
  const arenaGames = Math.max(1, Number(get("arena-games") ?? String(cfg.arenaGames)) || cfg.arenaGames)

  if (onlyStage !== undefined && !(STAGE_IDS as readonly string[]).includes(onlyStage)) {
    console.error(`--only-stage 非法：${onlyStage}（可选 ${STAGE_IDS.join(" | ")}）`)
    process.exit(1)
  }
  const stageEnabled = (id: StageId): boolean => onlyStage === undefined || onlyStage === id

  console.log(
    `option-seq-ab[${cfg.experiment}]：model=${model.name}/${model.model}，decks=${decks.map((d) => d.label).join(",")}，`
    + `gens=${allGens.join(",")}（reflect 代/臂 = ${reflectGens.join(",") || "无"}/${reflectArms.join(",") || "无"}；证据批代 = ${batchGens.join(",")}），`
    + `gameVersion=${gameVersion}（引擎 CURRENT_VERSION=${CURRENT_VERSION}；skillboost 参考版本=${REFERENCE_GAME_VERSION}`
    + `${gameVersion !== REFERENCE_GAME_VERSION ? " ⇒ 已按新值统一钉扎" : ""}），`
    + `seedBase=${SEED_BASE}，evidenceGames=${evidenceGames}，arenaGames=${arenaGames}，out=${out}`
    + `${dryRun ? "（dry-run）" : ""}${smoke ? "（smoke）" : ""}${onlyStage !== undefined ? `（only-stage=${onlyStage}）` : ""}`,
  )

  // ── 产物路径 ──
  const planPathOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "plans", gen, `${deck}.${arm}.json`)
  const batchDirOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "batches", gen, `${deck}.${arm}`)
  const arenaDirOf = (deck: string): string => join(out, "arena", deck)
  const validateTxtOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "validate", `${gen}.${deck}.${arm}.txt`)
  const configPathOf = (name: string): string => join(out, "configs", `${name.replace(/[^A-Za-z0-9._-]/g, "__")}.json`)

  const unitOf = (deck: DeckSpec, arm: Arm) => ({ deck, arm })

  const allTreeUnits: Array<{ deck: DeckSpec; arm: Arm; gen: Gen }> = []
  for (const gen of allGens) for (const deck of decks) for (const arm of batchArmsOf(gen)) allTreeUnits.push({ deck, arm, gen })

  // ── dry-run：只列计划，不写盘不 spawn ──
  if (dryRun) {
    console.log("\n[dry-run] 计划任务清单（不执行、不写盘）：")
    const planExists = (p: string): boolean => existsSync(p)
    if (stageEnabled("author")) {
      const rows = decks.flatMap((d) => ARMS.map((a) => ({ d, a })))
      const ready = rows.filter((r) => planExists(planPathOf("r0", r.d.label, r.a)))
      console.log(`  阶段 author：${rows.length} 单元（并发 ${authorConcurrency}），已就绪 ${ready.length}，待起草 ${rows.length - ready.length}`)
      for (const r of rows) console.log(`    - ${authorKeyOf(r.d.label, r.a)} seed=${authorSeedOf(r.d.label, r.a)} → ${planPathOf("r0", r.d.label, r.a)}`)
    }
    if (stageEnabled("validate")) {
      console.log(`  阶段 validate：现有树逐棵 plan:validate（--option-sequences <臂>），落 validate/*.txt`)
    }
    for (const [gi, gen] of allGens.entries()) {
      const bid = (["batch0", "batch1", "batch2"] as const)[gi]!
      const rid = gi === 0 ? null : ((["reflect1", "reflect2"] as const)[gi - 1]!)
      if (rid !== null && stageEnabled(rid)) {
        const rows = decks.flatMap((d) => reflectArms.map((a) => ({ d, a })))
        console.log(`  阶段 ${rid}：${rows.length} 单元（并发 ${reflectConcurrency}），证据 = batches/prev/<deck>.<arm>/`)
        for (const r of rows) {
          console.log(`    - ${reflectKeyOf(gen, r.d.label, r.a)} seed=${reflectSeedOf(r.d.label, r.a, gen)} → ${planPathOf(gen, r.d.label, r.a)}`)
        }
      }
      if (stageEnabled(bid) && !batchGens.includes(gen)) {
        console.log(`  阶段 ${bid}：跳过（batchGens 不含 ${gen}——该代无 cross-arm 对手，批只会退化成镜像）`)
      }
      if (stageEnabled(bid) && batchGens.includes(gen)) {
        const rows = decks.flatMap((d) => batchArmsOf(gen).map((a) => ({ d, a })))
        console.log(`  阶段 ${bid}：${rows.length} 单元（批内 concurrency 8，串行），每批 ${evidenceGames} 局，seedBase(batch)=batchSeedOf(deck,gen)`)
        for (const r of rows) {
          console.log(`    - ${batchKeyOf(gen, r.d.label, r.a)} 对手=${r.d.label}.${otherArm(r.a)} → ${batchDirOf(gen, r.d.label, r.a)}`)
        }
      }
    }
    if (stageEnabled("arena")) {
      for (const d of decks) {
        console.log(`  阶段 arena：卡组 ${d.label}，候选 ${cfg.arenaCandidates.join(",")}（缺树降级），每对每方向 ${arenaGames} 局，seedBase=${arenaSeedOf(d.label)} → ${arenaDirOf(d.label)}/arena-report.json`)
      }
    }
    if (stageEnabled("report")) console.log("  阶段 report：恒跑（读 plans/batches/arena → analysis.json + analysis.md）")
    return
  }

  await mkdir(out, { recursive: true })
  const statePath = join(out, "state.json")
  const progressPath = join(out, "PROGRESS.md")
  const failuresPath = join(out, "failures.json")
  const state = await loadState(statePath)
  /** validate 幂等索引（planId 未变 + txt 存在 ⇒ 跳过重跑；单进程内存真值 + 串行落盘） */
  const validateIndex: Record<string, string> = (await readJsonIfExists(join(out, "validate", "index.json")) as Record<string, string> | undefined) ?? {}

  const saveSerialized = createSerializedSaver(async () => {
    await writeJson(statePath, state)
    await writeFile(progressPath, renderProgress(state, out, gameVersion, cfg), "utf-8")
    await writeJson(failuresPath, state.failures)
    await writeJson(join(out, "validate", "index.json"), validateIndex)
  })

  const log = (entry: JournalEntry): void => {
    state.journal.push(entry)
    console.log(`  [${entry.status}] ${entry.key}（${fmtMs(entry.ms)}${entry.note !== undefined ? `；${entry.note}` : ""}）`)
  }

  const markDone = async (key: string, stage: string, startedAt: number, artifact: string | null, attempts?: number, note?: string): Promise<void> => {
    state.done[key] = true
    log({ key, stage, status: "done", ms: Date.now() - startedAt, artifact, at: new Date().toISOString(), ...(attempts !== undefined ? { attempts } : {}), ...(note !== undefined ? { note } : {}) })
    await saveSerialized()
  }
  const markSkipped = async (key: string, stage: string, note: string): Promise<void> => {
    log({ key, stage, status: "skipped", ms: 0, artifact: null, at: new Date().toISOString(), note })
    await saveSerialized()
  }
  const markDegraded = async (key: string, note: string): Promise<void> => {
    if (state.degraded.some((d) => d.key === key && d.note === note)) return
    state.degraded.push({ key, note, at: new Date().toISOString() })
    log({ key, stage: "degraded", status: "degraded", ms: 0, artifact: null, at: new Date().toISOString(), note })
    await saveSerialized()
  }
  const recordFailure = async (key: string, stage: string, error: string, startedAt?: number): Promise<void> => {
    state.failures.push({ key, stage, error, at: new Date().toISOString() })
    log({ key, stage, status: "failed", ms: startedAt !== undefined ? Date.now() - startedAt : 0, artifact: null, at: new Date().toISOString(), note: error.split("\n")[0]?.slice(0, 200) })
    await saveSerialized()
  }

  // ── 预注册 config.json（幂等覆盖：矩阵是常量，不需要保留旧值）──
  await writeJson(join(out, "config.json"), {
    experiment: cfg.experiment,
    batchConfig: {
      experiment: cfg.experiment,
      model: { ...cfg.model, apiKeyEnv: cfg.model.apiKeyEnv },
      decks: (cfg.decks ?? DECKS).map((d) => d.label),
      reflectGens: cfg.reflectGens,
      reflectArms: cfg.reflectArms,
      batchGens: cfg.batchGens ?? ["r0", ...cfg.reflectGens],
      evidenceGames: cfg.evidenceGames,
      arenaGames: cfg.arenaGames,
      arenaCandidates: cfg.arenaCandidates,
      ...(cfg.gameVersion !== undefined ? { gameVersion: cfg.gameVersion } : {}),
      ...(configRaw !== undefined ? { configPath: configRaw } : {}),
    },
    preregistered: {
      model: model.name,
      modelId: model.model,
      generations: allGens,
      reflectGens,
      reflectArms,
      baseUrl: model.baseUrl,
      maxTokens: model.maxTokens,
      decks: decks.map((d) => ({ label: d.label, code: d.code })),
      arms: ARMS,
      independentVariable: "--option-sequences off|on",
      fixedFlags: ["--strategy-form v2"],
      r0: { cli: "plan:author", turns: 1, anchor: false, temperature: 0.2, stream: true },
      r12: { cli: "plan:reflect", evidence: "engine-only", patch: true, turns: 4, temperature: 0.2, stream: true, side: 0 },
      evidenceBatch: {
        games: cfg.evidenceGames,
        opponent: "对臂同卡组同代树（cross-arm pairing）；缺失则退化镜像",
        alternateFirstPlayer: true,
        concurrency: 8,
        allowOpponentMismatch: true,
        seedBase: "batchSeedOf(deck,gen)（同 (deck,gen) 两臂同值 = CRN 配对）",
      },
      arena: { games: arenaGames, candidates: cfg.arenaCandidates, seedBase: "seedBase+9000+deck序" },
    },
    gameVersion,
    engineCurrentVersion: CURRENT_VERSION,
    referenceGameVersion: REFERENCE_GAME_VERSION,
    seedBase: SEED_BASE,
    seedDerivation: {
      author: "SEED_BASE + deck序*100 + arm序",
      reflect: "SEED_BASE + 3000 + deck序*1000 + arm序*100 + gen序*10",
      batch: "SEED_BASE + 6000 + deck序*1000 + gen序*100",
      arena: "SEED_BASE + 9000 + deck序",
    },
    concurrency: { author: authorConcurrency, reflect: reflectConcurrency, batchInternal: 8, arenaInternal: 8 },
    generatedAt: new Date().toISOString(),
  })

  // ── stage author：r0 树 ──
  const runAuthorUnit = async (deck: DeckSpec, arm: Arm): Promise<boolean> => {
    const key = authorKeyOf(deck.label, arm)
    const outFile = planPathOf("r0", deck.label, arm)
    if ((await planIdOf(outFile)) !== null) {
      if (state.done[key] !== true) await markDone(key, "author", Date.now(), outFile, 0, "产物已存在（续跑复用）")
      return true
    }
    if (state.done[key] === true) {
      // done 但产物缺失（被删）⇒ 重跑
      delete state.done[key]
    }
    let envInjection: NodeJS.ProcessEnv
    try {
      envInjection = injectedEnvOf(model)
    } catch (e) {
      await recordFailure(key, "author", msgOf(e))
      return false
    }
    const args = [      "--deck", deck.code,
      "--mirror",
      "--game-version", gameVersion,
      "--turns", "1",
      "--temperature", "0.2",
      "--seed", String(authorSeedOf(deck.label, arm)),
      "--model", model.model,
      "--stream",
      "--max-tokens", String(model.maxTokens ?? 65536),
      "--strategy-form", "v2",
      "--option-sequences", arm,
      "--out", outFile,
    ]
    const startedAt = Date.now()
    let attempts = 0
    let ok = false
    let lastOutput = ""
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      attempts++
      state.llmAttempts++
      console.log(`[author] ${key}（attempt ${attempt}/${LLM_ATTEMPTS}）`)
      const r = await spawnPnpmAsync(["run", "plan:author", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: AUTHOR_TIMEOUT_MS })
      if (r.ok && (await planIdOf(outFile)) !== null) {
        ok = true
        break
      }
      lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
      console.error(`[author] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
      await saveSerialized()
      if (attempt < LLM_ATTEMPTS) await sleep(5000)
    }
    if (ok) await markDone(key, "author", startedAt, outFile, attempts)
    else {
      await saveSerialized()
      await recordFailure(key, "author", tail(lastOutput, 8), startedAt)
    }
    return ok
  }

  /**
   * 冒烟目标单元：**d0 的两臂**。
   *
   * 为什么是两臂而不是单跑 d0/off：① 证据批的对手 = 对臂同代树 ⇒ 只起草 off 会让冒烟批
   * 退化成镜像，跑不出真实的 cross-arm 批结构；② `--option-sequences on` 的起草路径
   * （脚本片段的提示词装配 + 校验放行）恰恰是本实验的处理臂，必须一起冒烟；③ 这两个
   * author 单元本来就是预注册 6 个 r0 树的一部分，不额外烧 quota。
   */
  const smokeUnits: Array<{ deck: DeckSpec; arm: Arm }> = smoke
    ? [{ deck: decks[0]!, arm: "off" }, { deck: decks[0]!, arm: "on" }]
    : decks.flatMap((d) => ARMS.map((a) => unitOf(d, a)))

  if (stageEnabled("author") || smoke) {
    if (smoke) {
      let allOk = true
      for (const [i, u] of smokeUnits.entries()) {
        console.log(`\n[smoke] 冒烟 ${i + 1}/4：author r0/${u.deck.label}/${u.arm}`)
        const ok = await runAuthorUnit(u.deck, u.arm)
        if (!ok) {
          console.error(`[smoke] FAIL：author r0/${u.deck.label}/${u.arm} 失败——停止（不烧更多 quota）`)
          allOk = false
        }
      }
      if (!allOk) process.exit(1)
    } else {
      await runPool(smokeUnits, authorConcurrency, async (u) => {
        await runAuthorUnit(u.deck, u.arm)
      })
    }
  }

  // ── stage validate：逐树 plan:validate（#20a-d 计数来源）──
  const runValidateUnit = async (gen: Gen, deck: DeckSpec, arm: Arm): Promise<void> => {
    const planFile = planPathOf(gen, deck.label, arm)
    const txtFile = validateTxtOf(gen, deck.label, arm)
    const planId = await planIdOf(planFile)
    if (planId === null) return
    // 幂等：index 记录已校验的 planId + 文本存在 ⇒ 跳过
    const idxKey = `${gen}|${deck.label}|${arm}`
    if (existsSync(txtFile) && validateIndex[idxKey] === planId && state.done[validateKeyOf(gen, deck.label, arm)] === true) return
    const r = await spawnPnpmAsync(
      ["run", "plan:validate", "--", planFile, "--option-sequences", arm],
      { cwd: giRoot, timeoutMs: 10 * 60 * 1000 },
    )
    const text = `# key=${idxKey} planId=${planId} exit=${r.ok ? 0 : 1}\n${r.output}\n`
    await mkdir(dirname(txtFile), { recursive: true })
    await writeFile(txtFile, text, "utf-8")
    validateIndex[idxKey] = planId
    await markDone(validateKeyOf(gen, deck.label, arm), "validate", Date.now(), txtFile, 0, r.ok ? "OK" : "INVALID/异常（读数照记）")
  }

  if (stageEnabled("validate") || smoke) {
    const targets = allTreeUnits.filter((u) => existsSync(planPathOf(u.gen, u.deck.label, u.arm)))
    if (smoke) {
      console.log("\n[smoke] 冒烟 3/4：validate r0/d0（两臂）")
      for (const u of smokeUnits) {
        await runValidateUnit("r0", u.deck, u.arm)
        const txt = await readFile(validateTxtOf("r0", u.deck.label, u.arm), "utf-8").catch(() => "")
        if (!txt.includes("OK: plan is valid")) {
          console.error(`[smoke] FAIL：plan:validate（${u.deck.label}/${u.arm}）未报 OK——\n${tail(txt, 20)}`)
          process.exit(1)
        }
        console.log(`[smoke] plan:validate OK（r0/${u.deck.label}/${u.arm}）`)
      }
    } else {
      await runPool(targets, 3, async (u) => {
        await runValidateUnit(u.gen, u.deck, u.arm)
      })
    }
  }

  // ── 证据批（plan:batch）──
  const runBatchUnit = async (gen: Gen, deck: DeckSpec, arm: Arm): Promise<boolean> => {
    const key = batchKeyOf(gen, deck.label, arm)
    const outDir = batchDirOf(gen, deck.label, arm)
    const planFile = planPathOf(gen, deck.label, arm)
    if (existsSync(join(outDir, "summary.json"))) {
      if (state.done[key] !== true) await markDone(key, `batch-${gen}`, Date.now(), join(outDir, "summary.json"), 0, "产物已存在（续跑复用）")
      return true
    }
    const planId = await planIdOf(planFile)
    if (planId === null) {
      await markSkipped(key, `batch-${gen}`, `本树缺失（${planFile}）——跳过本批（留待续跑）`)
      return false
    }
    const planVersion = await planGameVersionOf(planFile)
    if (planVersion !== gameVersion) {
      await recordFailure(key, `batch-${gen}`, `版本错配：plan ${planVersion} vs 环境 ${gameVersion}（fail-fast，不烧引擎时间）`)
      return false
    }
    // 对手 = 对臂同卡组同代树；缺失 ⇒ 退化镜像
    const oppArm = otherArm(arm)
    const oppFile = planPathOf(gen, deck.label, oppArm)
    const oppId = await planIdOf(oppFile)
    const degraded = oppId === null
    if (degraded) {
      await markDegraded(key, `对臂树 ${gen}/${deck.label}.${oppArm} 缺失 ⇒ 退化镜像（自己打自己）；本批不作为跨臂读数`)
    }
    const seedBase = batchSeedOf(deck.label, gen)
    const cfg = {
      planFile,
      opponent: degraded ? { type: "mirror" } : { type: "plan", planFile: oppFile },
      opponentDeckCode: deck.code,
      games: evidenceGames,
      seedBase,
      alternateFirstPlayer: true,
      concurrency: 8,
      gameVersion,
      traceSignatures: "lean",
      outDir: outDir.replace(/\\/g, "/"),
    }
    const cfgPath = configPathOf(`batch-${gen}-${deck.label}-${arm}`)
    await writeJson(cfgPath, cfg)
    const startedAt = Date.now()
    console.log(`[batch] ${key}：${evidenceGames} 局，对手=${degraded ? "mirror(降级)" : `${deck.label}.${oppArm}`}，seedBase=${seedBase}`)
    // 同卡组对臂 ⇒ 牌表一致，无 opponent 错配；仍带放行旗标（预注册口径）
    const r = await spawnPnpmAsync(["run", "plan:batch", "--", cfgPath, "--allow-opponent-mismatch"], { cwd: giRoot, timeoutMs: BATCH_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(outDir, "summary.json"))) {
      await recordFailure(key, `batch-${gen}`, tail(r.ok ? `${r.output}\n（退出码 0 但缺 summary.json）` : r.output, 10), startedAt)
      return false
    }
    await markDone(key, `batch-${gen}`, startedAt, join(outDir, "summary.json"), 0, degraded ? "降级镜像批" : undefined)
    return true
  }

  // ── reflect（r1/r2）──
  const runReflectUnit = async (gen: Gen, deck: DeckSpec, arm: Arm): Promise<boolean> => {
    const key = reflectKeyOf(gen, deck.label, arm)
    const outFile = planPathOf(gen, deck.label, arm)
    if ((await planIdOf(outFile)) !== null) {
      if (state.done[key] !== true) await markDone(key, `reflect-${gen}`, Date.now(), outFile, 0, "产物已存在（续跑复用）")
      return true
    }
    if (state.done[key] === true) delete state.done[key]
    const prevGen: Gen = gen === "r1" ? "r0" : "r1"
    const parentFile = planPathOf(prevGen, deck.label, arm)
    const parentId = await planIdOf(parentFile)
    if (parentId === null) {
      await markSkipped(key, `reflect-${gen}`, `上一代树缺失（${parentFile}）——跳过本单元（留待续跑）`)
      return false
    }
    // 证据 = 本树执舵的那批（planFile 恒为本树 ⇒ --side 0 读的是本树 trace）
    const evidenceDir = batchDirOf(prevGen, deck.label, arm)
    if (!existsSync(join(evidenceDir, "summary.json"))) {
      await markSkipped(key, `reflect-${gen}`, `证据批未就绪（${evidenceDir} 缺 summary.json）——跳过本单元（留待续跑）`)
      return false
    }
    let envInjection: NodeJS.ProcessEnv
    try {
      envInjection = injectedEnvOf(model)
    } catch (e) {
      await recordFailure(key, `reflect-${gen}`, msgOf(e))
      return false
    }
    const args = [
      "--run-dir", evidenceDir.replace(/\\/g, "/"),
      "--side", "0",
      "--out", outFile,
      "--evidence", "engine-only",
      "--patch",
      "--turns", "4",
      "--temperature", "0.2",
      "--model", model.model,
      "--stream",
      "--max-tokens", String(model.reflectMaxTokens ?? model.maxTokens ?? 65536),
      "--seed", String(reflectSeedOf(deck.label, arm, gen)),
      "--option-sequences", arm,
    ]
    const startedAt = Date.now()
    let attempts = 0
    let ok = false
    let lastOutput = ""
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      attempts++
      state.llmAttempts++
      console.log(`[reflect] ${key}（attempt ${attempt}/${LLM_ATTEMPTS}；证据 ${evidenceDir}）`)
      const r = await spawnPnpmAsync(["run", "plan:reflect", "--", ...args], { cwd: giRoot, env: envInjection, timeoutMs: REFLECT_TIMEOUT_MS })
      if (r.ok && (await planIdOf(outFile)) !== null) {
        ok = true
        break
      }
      lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
      console.error(`[reflect] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
      await saveSerialized()
      if (attempt < LLM_ATTEMPTS) await sleep(5000)
    }
    if (ok) await markDone(key, `reflect-${gen}`, startedAt, outFile, attempts, (await planIdOf(outFile)) === parentId ? "no-op（patch 零修订，planId 同亲本）" : undefined)
    else {
      await saveSerialized()
      await recordFailure(key, `reflect-${gen}`, tail(lastOutput, 8), startedAt)
    }
    return ok
  }

  // ── 全量执行顺序（fail fast 的冒烟分支已在上方提前退出）──
  if (smoke) {
    console.log("\n[smoke] 冒烟 4/4：证据批 r0/d0/off（对手 = 对臂 r0/d0/on，cross-arm 真配对）")
    const okBatch = await runBatchUnit("r0", smokeUnits[0]!.deck, "off")
    if (!okBatch) {
      console.error("[smoke] FAIL：证据批失败——停止")
      process.exit(1)
    }
    const dir = batchDirOf("r0", "d0", "off")
    const games = readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort()
    const sample = games[0]
    const traceOk = sample !== undefined && existsSync(join(dir, sample, "plan_trace.json"))
    const summaryOk = existsSync(join(dir, "summary.json"))
    const cfgOk = existsSync(join(out, "configs", "batch-r0-d0-off.json"))
    if (!summaryOk || !traceOk || games.length !== evidenceGames) {
      console.error(`[smoke] FAIL：批目录结构不完整（summary.json=${summaryOk}，局数=${games.length}/${evidenceGames}，plan_trace.json=${traceOk}）`)
      process.exit(1)
    }
    console.log(`[smoke] PASS：author（两臂）+ validate + 证据批全通；批目录 ${dir}`)
    console.log(`[smoke]   局数=${games.length}，summary.json=有，${sample}/plan_trace.json=有，configs/batch-r0-d0-off.json=${cfgOk ? "有" : "缺"}`)
    console.log("[smoke] 冒烟单元已入 state.json —— 全量运行可直接续跑（复用本次 author/batch）")
    return
  }

  const validateGen = async (gen: Gen): Promise<void> => {
    console.log(`══ stage validate（${gen} 树）══`)
    const targets = allTreeUnits.filter((u) => u.gen === gen && existsSync(planPathOf(u.gen, u.deck.label, u.arm)))
    await runPool(targets, 3, async (u) => {
      await runValidateUnit(u.gen, u.deck, u.arm)
    })
  }
  const batchGen = async (gen: Gen): Promise<void> => {
    const arms = batchArmsOf(gen)
    console.log(`══ stage batch-${gen}（${decks.length * arms.length} 单元串行，批内 concurrency 8）══`)
    for (const deck of decks) {
      for (const arm of arms) await runBatchUnit(gen, deck, arm)
    }
  }

  if (stageEnabled("author")) {
    console.log(`
══ stage author（${decks.length * ARMS.length} 单元，并发 ${authorConcurrency}）══`)
    await runPool(decks.flatMap((d) => ARMS.map((a) => unitOf(d, a))), authorConcurrency, async (u) => {
      await runAuthorUnit(u.deck, u.arm)
    })
  }

  if (stageEnabled("validate")) await validateGen("r0")
  if (stageEnabled("batch0") && batchGens.includes("r0")) await batchGen("r0")

  for (const [gi, gen] of reflectGens.entries()) {
    const rid = gi === 0 ? "reflect1" : "reflect2"
    const bid = gi === 0 ? "batch1" : "batch2"
    if (stageEnabled(rid as StageId)) {
      console.log(`
══ stage ${rid}（${gen}：${decks.length * reflectArms.length} 单元，并发 ${reflectConcurrency}）══`)
      await runPool(decks.flatMap((d) => reflectArms.map((a) => unitOf(d, a))), reflectConcurrency, async (u) => {
        await runReflectUnit(gen, u.deck, u.arm)
      })
      await validateGen(gen)
    }
    if (stageEnabled(bid as StageId) && batchGens.includes(gen)) await batchGen(gen)
  }

  // ── stage arena：每卡组一个终局 arena（K ≤ 6）──
  const runArenaUnit = async (deck: DeckSpec): Promise<void> => {
    const key = arenaKeyOf(deck.label)
    const arenaOut = arenaDirOf(deck.label)
    if (existsSync(join(arenaOut, "arena-report.json"))) {
      if (state.done[key] !== true) await markDone(key, "arena", Date.now(), join(arenaOut, "arena-report.json"), 0, "产物已存在（续跑复用）")
      return
    }
    const candidates: Array<{ label: string; planFile: string }> = []
    for (const label of cfg.arenaCandidates) {
      const i = label.indexOf("-")
      const arm = label.slice(0, i) as Arm
      const gen = label.slice(i + 1) as Gen
      const p = planPathOf(gen, deck.label, arm)
      if ((await planIdOf(p)) !== null) candidates.push({ label, planFile: p })
      else await markDegraded(`${key}|${arm}|${gen}`, `${label} 树缺失 ⇒ 不进 ${deck.label} 池（降级为可用集合）`)
    }
    if (candidates.length < 2) {
      await recordFailure(key, "arena", `可用候选 < 2（${candidates.length}）——无法 round-robin 全配对`)
      return
    }
    // 版本钉扎 fail-fast（skillboost 同口径）
    for (const c of candidates) {
      const v = await planGameVersionOf(c.planFile)
      if (v !== gameVersion) {
        console.error(`[arena] plan（${c.planFile}）版本 ${String(v)} ≠ 环境 ${String(gameVersion)}——版本错配 fail-fast`)
        process.exit(1)
      }
    }
    const seedBase = arenaSeedOf(deck.label)
    await writeJson(configPathOf(`arena-${deck.label}`), {
      candidates, games: arenaGames, seedBase, outDir: arenaOut.replace(/\\/g, "/"),
      concurrency: 8, gameVersion, traceSignatures: "lean", allowOpponentMismatch: true,
    })
    const args = arenaArgsOf({ candidates, games: arenaGames, seedBase, outDir: arenaOut, concurrency: 8, gameVersion })
    const startedAt = Date.now()
    console.log(`[arena] ${key}：K=${candidates.length}（${candidates.map((c) => c.label).join(",")}），每对每方向 ${arenaGames} 局，seedBase=${seedBase}`)
    const r = await spawnPnpmAsync(["run", "plan:arena", "--", ...args], { cwd: giRoot, timeoutMs: ARENA_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(arenaOut, "arena-report.json"))) {
      await recordFailure(key, "arena", tail(r.ok ? `${r.output}\n（退出码 0 但缺 arena-report.json）` : r.output, 10), startedAt)
      return
    }
    await markDone(key, "arena", startedAt, join(arenaOut, "arena-report.json"), 0, `K=${candidates.length}`)
  }

  if (stageEnabled("arena")) {
    console.log("\n══ stage arena（3 卡组串行，池内 concurrency 8）══")
    for (const deck of decks) await runArenaUnit(deck)
  }

  // ── stage report：四类读数（零 LLM、纯离线）──
  if (stageEnabled("report")) {
    console.log("\n══ stage report（离线读数）══")
    await buildAnalysis({ out, gameVersion, arenaGames, model, cfg, ...(comparePath !== undefined ? { comparePath } : {}) })
  }

  console.log(`\n完成：${out}/PROGRESS.md（done=${Object.keys(state.done).length}，失败 ${state.failures.length}，降级 ${state.degraded.length}）`)
  if (state.failures.length > 0) {
    for (const f of state.failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
  }
}

// ── 分析（四类读数；全部离线）─────────────────────────────────────────────

interface TreeStatic {
  exists: boolean
  planId: string | null
  gameVersion: string | null
  intents: number
  edges: number
  /** 声明了 script 的意图数 */
  scriptIntents: number
  /** 逐脚本意图的步数 */
  scriptStepCounts: number[]
  /** 步内 id 有写的步数 / checkpoint 非空的步数（表达力使用面） */
  stepsWithId: number
  stepsWithCheckpoint: number
  /** on_step_miss / on_checkpoint_fail / after_exhausted 的实际取值直方图 */
  onStepMiss: Record<string, number>
  onCheckpointFail: Record<string, number>
  afterExhausted: Record<string, number>
  /** 脚本步的 then 用到的动作面（actionCase 直方图） */
  stepActionCases: Record<string, number>
  /** off 臂树里出现 script 键 ⇒ 校验面漏（须报告） */
  scriptKeyPresent: boolean
}

interface ValidateReading {
  ok: boolean
  exitZero: boolean
  w20a: number
  w20b: number
  w20c: number
  w20d: number
  issues: number
  salvage: boolean
  tailLine: string
}

interface HarnessLite {
  turns?: number
  terminatedBy?: string
  patches?: number
  overwrittenAppliedOps?: number
  finalSource?: string
  wallMs?: number
  issueHistogram?: Record<string, number>
  counters?: Record<string, unknown>
  moduleRequests?: { total?: number; perKind?: Record<string, number> }
  tokens?: unknown
  planWritten?: boolean
  salvage?: boolean
}

interface BatchSummaryLite {
  planId?: string
  games?: number
  wins?: number
  losses?: number
  draws?: number
  winRate?: number
  avgRounds?: number
  avgCoverage?: number
  fallbackRate?: number
  perRuleHits?: Record<string, number>
  perRuleThenMiss?: Record<string, number>
  perRuleThenMissAvailability?: Record<string, number>
  perRuleThenMissPreviewFiltered?: Record<string, number>
  perRuleThenMissDisabled?: Record<string, number>
  perGame?: Array<{ planSide: 0 | 1; winner: 0 | 1 | null }>
}

const SCRIPT_KEY_RE = /^intent:.+:script:\d+$/

function countScriptKeys(map: Record<string, number> | undefined): { keys: number; hits: number } {
  let keys = 0
  let hits = 0
  for (const [k, v] of Object.entries(map ?? {})) {
    if (SCRIPT_KEY_RE.test(k)) {
      keys++
      hits += v
    }
  }
  return { keys, hits }
}

function scriptKeySubset(map: Record<string, number> | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(map ?? {})) if (SCRIPT_KEY_RE.test(k)) out[k] = v
  return out
}

function bump(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

async function treeStaticOf(planFile: string): Promise<TreeStatic> {
  const raw = await readJsonIfExists(planFile)
  const empty: TreeStatic = {
    exists: false, planId: null, gameVersion: null, intents: 0, edges: 0, scriptIntents: 0,
    scriptStepCounts: [], stepsWithId: 0, stepsWithCheckpoint: 0, onStepMiss: {}, onCheckpointFail: {},
    afterExhausted: {}, stepActionCases: {}, scriptKeyPresent: false,
  }
  const plan = asRecord(raw)
  if (plan === null) return empty
  const out: TreeStatic = { ...empty, exists: true }
  out.planId = typeof plan.planId === "string" ? plan.planId : null
  const ctx = asRecord(plan.context)
  out.gameVersion = typeof ctx?.gameVersion === "string" ? (ctx.gameVersion as string) : null
  const intents = Array.isArray(plan.intents) ? (plan.intents as unknown[]) : []
  out.intents = intents.length
  for (const it of intents) {
    const intent = asRecord(it)
    if (intent === null) continue
    const next = Array.isArray(intent.next) ? (intent.next as unknown[]) : []
    out.edges += next.length
    const script = asRecord(intent.script)
    if (script === null) continue
    out.scriptKeyPresent = true
    out.scriptIntents++
    const steps = Array.isArray(script.steps) ? (script.steps as unknown[]) : []
    out.scriptStepCounts.push(steps.length)
    for (const st of steps) {
      const step = asRecord(st)
      if (step === null) continue
      if (typeof step.id === "string" && step.id !== "") out.stepsWithId++
      const cp = Array.isArray(step.checkpoint) ? (step.checkpoint as unknown[]) : []
      if (cp.length > 0) out.stepsWithCheckpoint++
      bump(out.onStepMiss, typeof step.on_step_miss === "string" ? step.on_step_miss : "abort(default)")
      bump(out.onCheckpointFail, typeof step.on_checkpoint_fail === "string" ? step.on_checkpoint_fail : "abort(default)")
      const then = asRecord(step.then)
      const actionCase = typeof then?.actionCase === "string" ? (then.actionCase as string) : "unknown"
      bump(out.stepActionCases, actionCase)
    }
    bump(out.afterExhausted, typeof script.after_exhausted === "string" ? script.after_exhausted : "fallback-to-rules(default)")
  }
  return out
}

function validateReadingOf(text: string | undefined): ValidateReading | null {
  if (text === undefined || text === "") return null
  const count = (needle: string): number => text.split(needle).length - 1
  const exitZero = /\nexit=0\n/.test(text)
  return {
    ok: text.includes("OK: plan is valid"),
    exitZero,
    w20a: count("#20a"),
    w20b: count("#20b"),
    w20c: count("#20c"),
    w20d: count("#20d"),
    issues: count("[fatal]") + count("[repairable]"),
    salvage: text.includes("sampling.salvage=true"),
    tailLine: text.trim().split("\n").slice(-1)[0] ?? "",
  }
}

interface ScriptEventTally {
  events: Record<string, number>
  policies: Record<string, number>
  entriesWithScript: number
  multiEventEntries: number
  intents: Record<string, number>
}

async function scriptEventsOf(dir: string): Promise<ScriptEventTally> {
  const tally: ScriptEventTally = { events: {}, policies: {}, entriesWithScript: 0, multiEventEntries: 0, intents: {} }
  if (!existsSync(dir)) return tally
  const games = readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort()
  for (const g of games) {
    const trace = asRecord(await readJsonIfExists(join(dir, g, "plan_trace.json")))
    if (trace === null) continue
    const entries = Array.isArray(trace.entries) ? (trace.entries as unknown[]) : []
    for (const e of entries) {
      const entry = asRecord(e)
      const script = asRecord(entry?.script)
      if (script === null) continue
      tally.entriesWithScript++
      if (typeof script.intent === "string") bump(tally.intents, script.intent)
      const seq = Array.isArray(script.events) ? (script.events as unknown[]) : [script]
      if (seq.length > 1) tally.multiEventEntries++
      for (const ev of seq) {
        const evr = asRecord(ev)
        if (evr === null) continue
        const name = typeof evr.event === "string" ? evr.event : "unknown"
        bump(tally.events, name)
        if (typeof evr.policy === "string") bump(tally.policies, `${name}:${evr.policy}`)
      }
    }
  }
  return tally
}

/**
 * 处理臂投递核对（manipulation delivery）：读 `<planFile>.prompt.txt` 侧档，检查
 * 脚本相关片段是否真的进了**实发提示词**（与 `--option-sequences` 的门控口径对齐）：
 * - author 侧标记 = `# Intent scripts (\`script\`)` 小节标题（`mesh-v2-spec` 内嵌片段）；
 * - reflect 侧标记 = `revise_script`（reflect 的脚本读数片段独有锚点）。
 * 这是"表达力没被使用"与"表达力没被投递"的区分证据——两者结论完全不同。
 */
async function promptDeliveryOf(planFile: string): Promise<{
  exists: boolean
  bytes: number
  authorScriptSection: boolean
  reflectScriptFragment: boolean
  scriptKeySyntax: number
}> {
  const file = `${planFile}.prompt.txt`
  if (!existsSync(file)) return { exists: false, bytes: 0, authorScriptSection: false, reflectScriptFragment: false, scriptKeySyntax: 0 }
  const text = await readFile(file, "utf-8")
  return {
    exists: true,
    bytes: Buffer.byteLength(text, "utf-8"),
    authorScriptSection: text.includes("# Intent scripts (`script`)"),
    reflectScriptFragment: text.includes("revise_script"),
    scriptKeySyntax: text.split("intent:<id>:script:<k>").length - 1,
  }
}

/** reflect 产物的 op 直方图（transcript.jsonl 的 raw 文本里抓 `"op"` 值） */async function opsOf(planFile: string): Promise<{ ops: Record<string, number>; reviseScript: number; rawHits: number }> {
  const file = `${planFile}.transcript.jsonl`
  const ops: Record<string, number> = {}
  if (!existsSync(file)) return { ops, reviseScript: 0, rawHits: 0 }
  const text = await readFile(file, "utf-8")
  let rawHits = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue
    let raw = line
    try {
      const parsed = JSON.parse(line) as { raw?: unknown }
      if (typeof parsed.raw === "string") raw = parsed.raw
    } catch {
      // 非 JSON 行：按原文扫
    }
    if (raw.includes("revise_script")) rawHits++
    const re = /"op"\s*:\s*"([A-Za-z_][A-Za-z0-9_]*)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(raw)) !== null) bump(ops, m[1]!)
  }
  return { ops, reviseScript: rawHits, rawHits }
}

// ── 分析主函数 ───────────────────────────────────────────────────────────

async function buildAnalysis(ctx: { out: string; gameVersion: Version; arenaGames: number; model: TournamentModel; cfg: AbBatchConfig; comparePath?: string }): Promise<void> {
  const { out, gameVersion, arenaGames, model, cfg, comparePath } = ctx
  const decks = cfg.decks ?? DECKS
  const gens: Gen[] = ["r0", ...cfg.reflectGens]
  const reflectArms = cfg.reflectArms
  const batchArmsOf = (gen: Gen): readonly Arm[] => (gen === "r0" ? ARMS : reflectArms)
  const evidenceGames = cfg.evidenceGames
  const planPathOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "plans", gen, `${deck}.${arm}.json`)
  const batchDirOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "batches", gen, `${deck}.${arm}`)
  const arenaDirOf = (deck: string): string => join(out, "arena", deck)
  const validateTxtOf = (gen: Gen, deck: string, arm: Arm): string => join(out, "validate", `${gen}.${deck}.${arm}.txt`)

  // ── 读数 1：采纳率（静态）──
  interface TreeRow {
    gen: Gen
    deck: string
    arm: Arm
    static: TreeStatic
    validate: ValidateReading | null
    harness: HarnessLite | null
    ops: { ops: Record<string, number>; reviseScript: number }
    delivery: { exists: boolean; bytes: number; authorScriptSection: boolean; reflectScriptFragment: boolean; scriptKeySyntax: number }
  }
  const treeRows: TreeRow[] = []
  for (const gen of gens) {
    for (const deck of decks) {
      for (const arm of batchArmsOf(gen)) {
        const planFile = planPathOf(gen, deck.label, arm)
        treeRows.push({
          gen,
          deck: deck.label,
          arm,
          static: await treeStaticOf(planFile),
          validate: validateReadingOf(await readFile(validateTxtOf(gen, deck.label, arm), "utf-8").catch(() => undefined)),
          harness: ((await readJsonIfExists(`${planFile}.harness.json`)) as HarnessLite | undefined) ?? null,
          ops: await opsOf(planFile),
          delivery: await promptDeliveryOf(planFile),
        })
      }
    }
  }

  // ── 读数 2：执行读数（证据批 summary + 逐局 trace）──
  interface BatchRow {
    gen: Gen
    deck: string
    arm: Arm
    summary: BatchSummaryLite | null
    opponent: string
    degradedMirror: boolean
    scriptKeyHits: number
    scriptKeyCount: number
    scriptKeyInThenMiss: { total: number; availability: number; previewFiltered: number; disabled: number }
    events: ScriptEventTally
  }
  const batchRows: BatchRow[] = []
  const degradedKeys = new Set<string>()
  {
    const raw = await readJsonIfExists(join(out, "state.json"))
    const st = asRecord(raw)
    const deg = Array.isArray(st?.degraded) ? (st!.degraded as unknown[]) : []
    for (const d of deg) {
      const dr = asRecord(d)
      if (typeof dr?.key === "string") degradedKeys.add(dr.key)
    }
  }
  const gensWithBatches: readonly Gen[] = cfg.batchGens ?? gens
  for (const gen of gensWithBatches) {
    for (const deck of decks) {
      for (const arm of batchArmsOf(gen)) {
        const dir = batchDirOf(gen, deck.label, arm)
        const summary = (await readJsonIfExists(join(dir, "summary.json"))) as BatchSummaryLite | undefined ?? null
        const hits = countScriptKeys(summary?.perRuleHits)
        const tm = scriptKeySubset(summary?.perRuleThenMiss)
        const sum = (m: Record<string, number>): number => Object.values(m).reduce((a, b) => a + b, 0)
        batchRows.push({
          gen,
          deck: deck.label,
          arm,
          summary,
          opponent: degradedKeys.has(batchKeyOf(gen, deck.label, arm)) ? "mirror(降级)" : `${deck.label}.${otherArm(arm)}`,
          degradedMirror: degradedKeys.has(batchKeyOf(gen, deck.label, arm)),
          scriptKeyHits: hits.hits,
          scriptKeyCount: hits.keys,
          scriptKeyInThenMiss: {
            total: sum(tm),
            availability: sum(scriptKeySubset(summary?.perRuleThenMissAvailability)),
            previewFiltered: sum(scriptKeySubset(summary?.perRuleThenMissPreviewFiltered)),
            disabled: sum(scriptKeySubset(summary?.perRuleThenMissDisabled)),
          },
          events: await scriptEventsOf(dir),
        })
      }
    }
  }

  // ── 读数 3：强度（arena）──
  interface ArenaPair {
    a: string
    b: string
    aWins: number
    bWins: number
    draws: number
    slots: number
    deltaWR: number | null
    drawRate: number | null
    missing: boolean
    aWinRate: number | null
    aWinRateDecisive: number | null
    stall: boolean
  }
  interface BtFlavor { ratings: Record<string, number>; elo: Record<string, number>; unrateable: string[]; disconnected: string[] }
  interface ArenaRow {
    deck: string
    exists: boolean
    gamesPerPairPerDirection: number
    seedBase: number
    nodes: string[]
    pairs: ArenaPair[]
    nodeReadings: Array<{ id: string; winRate: number | null; games: number; wins: number; losses: number; draws: number; decisiveShare: number | null; stallShare: number | null }>
    bt: { primary: BtFlavor | null; decisive: BtFlavor | null; stallExcluded: BtFlavor | null }
    contrasts: Array<{ a: string; b: string; deltaWRpp: number; ci95: { lowPp: number; highPp: number } | null; mde80Pp: number | null; seLogit: number | null }>
    warnings: string[]
  }
  const arenaRows: ArenaRow[] = []
  for (const deck of decks) {
    const file = join(arenaDirOf(deck.label), "arena-report.json")
    const raw = asRecord(await readJsonIfExists(file))
    if (raw === null) {
      arenaRows.push({ deck: deck.label, exists: false, gamesPerPairPerDirection: arenaGames, seedBase: arenaSeedOf(deck.label), nodes: [], pairs: [], nodeReadings: [], bt: { primary: null, decisive: null, stallExcluded: null }, contrasts: [], warnings: [] })
      continue
    }
    const params = asRecord(raw.params) ?? {}
    const nodes = (Array.isArray(raw.nodes) ? (raw.nodes as unknown[]) : []).map((n) => String(asRecord(n)?.id ?? "?"))
    const pairsRaw = Array.isArray(raw.pairs) ? (raw.pairs as unknown[]) : []
    const pairs: ArenaPair[] = pairsRaw.map((p) => {
      const pr = asRecord(p) ?? {}
      const ci = asRecord(pr.stall)
      return {
        a: String(pr.a ?? "?"),
        b: String(pr.b ?? "?"),
        aWins: Number(pr.aWins ?? 0),
        bWins: Number(pr.bWins ?? 0),
        draws: Number(pr.draws ?? 0),
        slots: Number(pr.slots ?? 0),
        deltaWR: typeof pr.deltaWR === "number" ? pr.deltaWR : null,
        drawRate: typeof pr.drawRate === "number" ? pr.drawRate : null,
        missing: pr.missing === true,
        aWinRate: typeof pr.aWinRate === "number" ? pr.aWinRate : null,
        aWinRateDecisive: typeof pr.aWinRateDecisive === "number" ? pr.aWinRateDecisive : null,
        stall: ci?.stall === true,
      }
    })
    const nrRaw = Array.isArray(raw.nodeReadings) ? (raw.nodeReadings as unknown[]) : []
    const nodeReadings = nrRaw.map((n) => {
      const r = asRecord(n) ?? {}
      return {
        id: String(r.id ?? "?"),
        winRate: typeof r.winRate === "number" ? r.winRate : null,
        games: Number(r.games ?? 0),
        wins: Number(r.wins ?? 0),
        losses: Number(r.losses ?? 0),
        draws: Number(r.draws ?? 0),
        decisiveShare: typeof r.decisiveShare === "number" ? r.decisiveShare : null,
        stallShare: typeof r.stallShare === "number" ? r.stallShare : null,
      }
    })
    const btRaw = asRecord(raw.bt) ?? {}
    const flavorOf = (key: string): BtFlavor | null => {
      const f = asRecord(btRaw[key])
      if (f === null) return null
      const ratings = asRecord(f.ratings) ?? {}
      const elo = asRecord(f.ratingsElo) ?? {}
      return {
        ratings: Object.fromEntries(Object.entries(ratings).filter(([, v]) => typeof v === "number")) as Record<string, number>,
        elo: Object.fromEntries(Object.entries(elo).filter(([, v]) => typeof v === "number")) as Record<string, number>,
        unrateable: Array.isArray(f.unrateableIds) ? (f.unrateableIds as unknown[]).map(String) : [],
        disconnected: Array.isArray(f.disconnectedIds) ? (f.disconnectedIds as unknown[]).map(String) : [],
      }
    }
    const primary = flavorOf("primary")
    const contrastsRaw = (asRecord(btRaw.primary)?.contrasts ?? []) as unknown
    const contrasts = (Array.isArray(contrastsRaw) ? contrastsRaw : []).map((c) => {
      const cr = asRecord(c) ?? {}
      const ci = asRecord(cr.ci95)
      const res = asRecord(cr.resolvability)
      return {
        a: String(cr.a ?? "?"),
        b: String(cr.b ?? "?"),
        deltaWRpp: typeof cr.deltaWRpp === "number" ? cr.deltaWRpp : 0,
        ci95: ci !== null && typeof ci.lowPp === "number" && typeof ci.highPp === "number" ? { lowPp: ci.lowPp, highPp: ci.highPp } : null,
        mde80Pp: typeof res?.mde80Pp === "number" ? res.mde80Pp : null,
        seLogit: typeof cr.seLogit === "number" ? cr.seLogit : null,
      }
    })
    arenaRows.push({
      deck: deck.label,
      exists: true,
      gamesPerPairPerDirection: Number(params.gamesPerPairPerDirection ?? arenaGames),
      seedBase: Number(params.seedBase ?? arenaSeedOf(deck.label)),
      nodes,
      pairs,
      nodeReadings,
      bt: { primary, decisive: flavorOf("decisive"), stallExcluded: flavorOf("stallExcluded") },
      contrasts,
      warnings: Array.isArray(raw.warnings) ? (raw.warnings as unknown[]).map(String) : [],
    })
  }

  const pairOf = (row: ArenaRow, x: string, y: string): ArenaPair | undefined =>
    row.pairs.find((p) => (p.a === x && p.b === y) || (p.a === y && p.b === x))
  const contrastOf = (row: ArenaRow, x: string, y: string) =>
    row.contrasts.find((c) => (c.a === x && c.b === y) || (c.a === y && c.b === x))
  /** x 视角的 ΔWR（x 为 a 或 b 时换向取负） */
  const deltaWRvs = (row: ArenaRow, p: ArenaPair | undefined, x: string): number | null => {
    if (p === undefined || p.missing || p.deltaWR === null) return null
    return p.a === x ? p.deltaWR : -p.deltaWR
  }

  // ── 组装 analysis.json ──
  const analysis = {
    generatedAt: new Date().toISOString(),
    experiment: cfg.experiment,
    gameVersion,
    engineCurrentVersion: CURRENT_VERSION,
    referenceGameVersion: REFERENCE_GAME_VERSION,
    model: { name: model.name, modelId: model.model, maxTokens: model.maxTokens },
    evidenceGamesPerTree: evidenceGames,
    arenaGamesPerPairPerDirection: arenaGames,
    noiseDisclaimer:
      `每对每方向仅 ${arenaGames} 局（证据批 ${evidenceGames} 局/树）：远低于 output/protocol-v3-calibration-20260918/REPORT.md 给出的 `
      + "MDE80=14.6pp（ΔWR）所需的 176 局/方向。结论只报方向性与量级，不报显著性；CI 跨 0 一律读作不可分辨。",
    trees: treeRows.map((r) => ({
      exists: r.static.exists,
      gen: r.gen, deck: r.deck, arm: r.arm,
      planId: r.static.planId, gameVersion: r.static.gameVersion,
      intents: r.static.intents, edges: r.static.edges,
      scriptIntents: r.static.scriptIntents, scriptStepCounts: r.static.scriptStepCounts,
      stepsWithId: r.static.stepsWithId, stepsWithCheckpoint: r.static.stepsWithCheckpoint,
      onStepMiss: r.static.onStepMiss, onCheckpointFail: r.static.onCheckpointFail,
      afterExhausted: r.static.afterExhausted, stepActionCases: r.static.stepActionCases,
      scriptKeyPresent: r.static.scriptKeyPresent,
      validate: r.validate,
      harness: r.harness === null ? null : {
        turns: r.harness.turns, terminatedBy: r.harness.terminatedBy, patches: r.harness.patches,
        overwrittenAppliedOps: r.harness.overwrittenAppliedOps, finalSource: r.harness.finalSource,
        wallMs: r.harness.wallMs, issueHistogram: r.harness.issueHistogram, counters: r.harness.counters,
        moduleRequests: r.harness.moduleRequests, planWritten: r.harness.planWritten, salvage: r.harness.salvage,
      },
      ops: r.ops,
      promptDelivery: r.delivery,
    })),
    offArmScriptLeaks: treeRows.filter((r) => r.arm === "off" && r.static.scriptKeyPresent).map((r) => `${r.gen}|${r.deck}|${r.arm}`),
    batches: batchRows,
    arena: arenaRows,
  }
  await writeJson(join(out, "analysis.json"), analysis)

  // ── 组装 analysis.md ──
  const md: string[] = []
  md.push(`# ${cfg.experiment} 机器读数（analysis.md）`, "")
  md.push(`- 生成于 ${analysis.generatedAt}；模型 ${model.name}=${model.model}；gameVersion=${gameVersion}（引擎 CURRENT_VERSION=${CURRENT_VERSION}；参考口径 ${REFERENCE_GAME_VERSION}）`)
  md.push(`- 批次：${cfg.experiment}；reflect 代/臂 = ${cfg.reflectGens.join(",") || "无"}/${reflectArms.join(",") || "无"}；证据批代 = ${gensWithBatches.join(",")}；证据批 ${evidenceGames} 局/树；终局 arena 每对每方向 ${arenaGames} 局（候选 ${cfg.arenaCandidates.join(",")}）`)
  md.push(`- **噪声声明**：${analysis.noiseDisclaimer}`, "")

  // 0. 处理臂投递核对
  md.push("## 0. 处理臂投递核对（manipulation delivery）", "")
  md.push("读 `<out>.prompt.txt` 侧档（**实发提示词**的逐字副本）：`author 脚本小节` = author 提示词含 `# Intent scripts`；`reflect 脚本片段` = reflect 提示词含 `revise_script` 锚点；`键语法` = 归因键写法 `intent:<id>:script:<k>` 出现次数。", "")
  md.push("| 代 | 卡组 | 臂 | 提示词字节 | author 脚本小节 | reflect 脚本片段 | 键语法 |")
  md.push("|---|---|---|---:|---|---|---:|")
  for (const r of treeRows) {
    md.push(`| ${r.gen} | ${r.deck} | ${r.arm} | ${r.delivery.exists ? r.delivery.bytes : "—"} | ${r.delivery.authorScriptSection ? "**有**" : "无"} | ${r.delivery.reflectScriptFragment ? "**有**" : "无"} | ${r.delivery.scriptKeySyntax} |`)
  }
  md.push("")

  // 1. 采纳率（静态）
  md.push("## 1. 采纳率 / 表达力使用（静态树读数）", "")
  md.push("`scriptIntents` = 声明了 `intent.script` 的意图数；`steps` = 各脚本步数（数组）；`after_exhausted` / 策略列只统计**显式声明**非缺省值的步/意图。", "")
  md.push("| 代 | 卡组 | 臂 | planId | intents | edges | scriptIntents | steps | 步含id | 步含checkpoint | after_exhausted | on_step_miss | on_checkpoint_fail | validate | #20a | #20b | #20c | #20d |")
  md.push("|---|---|---|---|---|---:|---:|---:|---|---:|---:|---|---|---|---:|---:|---:|---:|")
  const missingTrees = treeRows.filter((r) => !r.static.exists).map((r) => `${r.gen}/${r.deck}/${r.arm}`)
  for (const r of treeRows) {
    const s = r.static
    const v = r.validate
    if (!s.exists) continue
    md.push(
      `| ${r.gen} | ${r.deck} | ${r.arm} | ${s.planId ?? "—"} | ${s.intents} | ${s.edges} | ${s.scriptIntents} | `
      + `${s.scriptStepCounts.length === 0 ? "—" : `[${s.scriptStepCounts.join(",")}]`} | ${s.stepsWithId} | ${s.stepsWithCheckpoint} | `
      + `${Object.keys(s.afterExhausted).length === 0 ? "—" : Object.entries(s.afterExhausted).map(([k, n]) => `${k}×${n}`).join(" ")} | `
      + `${Object.keys(s.onStepMiss).length === 0 ? "—" : Object.entries(s.onStepMiss).map(([k, n]) => `${k}×${n}`).join(" ")} | `
      + `${Object.keys(s.onCheckpointFail).length === 0 ? "—" : Object.entries(s.onCheckpointFail).map(([k, n]) => `${k}×${n}`).join(" ")} | `
      + `${v === null ? "未跑" : v.ok ? "OK" : "INVALID"} | ${v?.w20a ?? 0} | ${v?.w20b ?? 0} | ${v?.w20c ?? 0} | ${v?.w20d ?? 0} |`,
    )
  }
  md.push("")
  if (missingTrees.length > 0) md.push(`**缺树**（未起草 / reflect 失败）：${missingTrees.join("、")}`, "")
  md.push(`**off 臂 script 键泄漏检查**：${analysis.offArmScriptLeaks.length === 0 ? "无（off 臂树零 `script` 键，与 `--option-sequences off` 的拒收口径一致）" : `⚠️ **发现 ${analysis.offArmScriptLeaks.length} 例**：${analysis.offArmScriptLeaks.join("、")}——校验面漏，须报告`}`, "")

  md.push("### 1b. 脚本步的动作面（steps[].then.actionCase）", "")
  md.push("| 代 | 卡组 | 臂 | 动作面直方图 |")
  md.push("|---|---|---|---|")
  for (const r of treeRows) {
    if (!r.static.exists || r.static.scriptIntents === 0) continue
    md.push(`| ${r.gen} | ${r.deck} | ${r.arm} | ${Object.entries(r.static.stepActionCases).map(([k, n]) => `${k}×${n}`).join(" ")} |`)
  }
  md.push("")

  // 1c. harness counters
  md.push("### 1c. author / reflect 侧的 harness counters", "")
  md.push("r0 是 one-shot（`--turns 1`）⇒ **无 `<out>.harness.json`**（one-shot 的 evidence 落在 stdout/`.prompt.txt`）；", "此处对 r0 用同一判据的**静态等价读数**（意图数 / 边数 / zeroIntent / attemptedMesh = intents≥1 且 edges≥1）。", "")
  md.push("| 代 | 卡组 | 臂 | 来源 | turns | terminatedBy | intents | intentEdges | zeroIntentPlans | authorAttemptedMesh | patches | overwrittenAppliedOps | finalSource | wallMs |")
  md.push("|---|---|---|---|---|---|---|---:|---:|---:|---|---:|---:|---|---|")
  for (const r of treeRows) {
    const h = r.harness
    const c = h?.counters ?? {}
    const fromHarness = h !== null && h.counters !== undefined
    const intents = fromHarness ? Number(c.intents ?? 0) : r.static.intents
    const edges = fromHarness ? Number(c.intentEdges ?? 0) : r.static.edges
    const zero = fromHarness ? Number(c.zeroIntentPlans ?? 0) : (r.static.intents === 0 ? 1 : 0)
    const mesh = fromHarness ? String(c.authorAttemptedMesh ?? "?") : String(r.static.intents >= 1 && r.static.edges >= 1)
    if (!r.static.exists) continue
    md.push(
      `| ${r.gen} | ${r.deck} | ${r.arm} | ${fromHarness ? "harness" : "static"} | ${h?.turns ?? "—"} | ${h?.terminatedBy ?? "—"} | `
      + `${intents} | ${edges} | ${zero} | ${mesh} | ${h?.patches ?? "—"} | ${h?.overwrittenAppliedOps ?? "—"} | ${h?.finalSource ?? "—"} | ${h?.wallMs ?? "—"} |`,
    )
  }
  md.push("")

  // 2. 执行读数
  md.push("## 2. 执行读数（证据批 summary.json + 逐局 plan_trace）", "")
  md.push("每行 = 一棵树执舵的那批（`planFile` = 本树，`--side 0` 的 trace 即本树）。`winRate` = 对臂同代树对抗中的胜率（平局 0.5 记分）。", "")
  md.push("| 代 | 卡组 | 臂 | 对手 | 局 | 胜 | 平 | 负 | winRate | avgCoverage | fallbackRate | 脚本键命中 | 脚本键数 |")
  md.push("|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const b of batchRows) {
    const s = b.summary
    md.push(
      `| ${b.gen} | ${b.deck} | ${b.arm} | ${b.opponent} | ${s?.games ?? 0} | ${s?.wins ?? 0} | ${s?.draws ?? 0} | ${s?.losses ?? 0} | `
      + `${fmtPct(s?.winRate)} | ${fmtPct(s?.avgCoverage)} | ${fmtPct(s?.fallbackRate)} | ${b.scriptKeyHits} | ${b.scriptKeyCount} |`,
    )
  }
  md.push("")
  md.push("### 2b. script 事件计数（逐局 trace 的 `script` 键聚合；含 `events[]` 多事件条目）", "")
  md.push("| 代 | 卡组 | 臂 | 含脚本条目 | 多事件条目 | advance | step_miss | checkpoint_fail | abort | exhausted | restart | 策略分布 |")
  md.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|")
  const EV_ORDER = ["advance", "step_miss", "checkpoint_fail", "abort", "exhausted", "restart"]
  for (const b of batchRows) {
    const e = b.events
    const g = (k: string): number => e.events[k] ?? 0
    const policies = Object.entries(e.policies).map(([k, n]) => `${k}×${n}`).join(" ")
    md.push(`| ${b.gen} | ${b.deck} | ${b.arm} | ${e.entriesWithScript} | ${e.multiEventEntries} | ${EV_ORDER.map(g).join(" | ")} | ${policies === "" ? "—" : policies} |`)
  }
  md.push("")
  md.push("### 2c. thenMiss 三分中的脚本键分布", "")
  md.push("`thenMiss`（脚本步 then 零命中，照常进三分类）/ `Availability`（可达性缺口）/ `PreviewFiltered`（预览过滤）/ `Disabled`（规则禁用）。", "")
  md.push("| 代 | 卡组 | 臂 | thenMiss | Availability | PreviewFiltered | Disabled |")
  md.push("|---|---|---|---:|---:|---:|---:|")
  for (const b of batchRows) {
    const t = b.scriptKeyInThenMiss
    md.push(`| ${b.gen} | ${b.deck} | ${b.arm} | ${t.total} | ${t.availability} | ${t.previewFiltered} | ${t.disabled} |`)
  }
  md.push("")

  // 3. 强度
  md.push("## 3. 强度读数（终局 arena，零 LLM）", "")
  md.push("**主读数 = 同代头对头（off-rN × on-rN）**；ΔWR（平局不进分母）与 0.5-记分 winRate 同读。", "")
  // 跨卡组池化（同代头对头）：3 卡组 × 32 槽位 = 96 槽位/代
  {
    md.push("**跨卡组池化（同代头对头，3 卡组合并）**", "")
    md.push("| 代 | off 胜 | on 胜 | 平 | 槽位 | 直接 ΔWR(off−on) | 直接 Wilson 95% |")
    md.push("|---|---:|---:|---:|---:|---|---|")
    for (const gen of gens) {
      const x = arenaLabelOf("off", gen)
      const y = arenaLabelOf("on", gen)
      let ow = 0
      let nw = 0
      let dr = 0
      let covered = 0
      for (const row of arenaRows) {
        if (!row.exists || !row.nodes.includes(x) || !row.nodes.includes(y)) continue
        const p2 = pairOf(row, x, y)
        if (p2 === undefined || p2.missing) continue
        covered++
        ow += p2.a === x ? p2.aWins : p2.bWins
        nw += p2.a === x ? p2.bWins : p2.aWins
        dr += p2.draws
      }
      if (covered === 0) continue
      const n = ow + nw
      const dwr = n > 0 ? (ow - nw) / n : null
      const ci = n > 0 ? directDeltaCiPp(ow, nw) : null
      md.push(
        `| off-${gen} × on-${gen}（${covered} 池） | ${ow} | ${nw} | ${dr} | ${ow + nw + dr} | `
        + `${dwr === null ? "n/a" : `${(dwr * 100).toFixed(1)}pp`} | `
        + `${ci === null ? "n/a" : `[${ci.lowPp.toFixed(1)}, ${ci.highPp.toFixed(1)}]`} |`,
      )
    }
    md.push("")
  }
  for (const row of arenaRows) {
    md.push(`### 卡组 ${row.deck}（${row.exists ? `K=${row.nodes.length}，每对每方向 ${row.gamesPerPairPerDirection} 局，seedBase=${row.seedBase}` : "**arena 未产出**"}）`, "")
    if (!row.exists) {
      md.push("（`arena-report.json` 缺失 ⇒ 该卡组无强度读数）", "")
      continue
    }
    md.push("**逐节点池化读数**（0.5 记分）", "")
    md.push("| 节点 | 局 | 胜 | 平 | 负 | winRate | 决胜率 | stallShare |")
    md.push("|---|---:|---:|---:|---:|---:|---:|---:|")
    for (const n of row.nodeReadings) {
      md.push(`| ${n.id} | ${n.games} | ${n.wins} | ${n.draws} | ${n.losses} | ${fmtPct(n.winRate)} | ${fmtPct(n.decisiveShare)} | ${fmtPct(n.stallShare)} |`)
    }
    md.push("")
    md.push("**同代头对头（主读数；x = off-rN，正 ΔWR = off 更强）**", "")
    md.push("`直接 ΔWR` = 该对的直接配对读数 (W−L)/(W+L)（平局不进分母），CI = 其 Wilson 95%（决胜槽位）。")
    md.push("`BT 对比` = Bradley-Terry 全池拟合的对比 Δθ 反变换（**不是**直接配对量；两者分列，不可混读——同一配对在证据稀疏时两者可以异号）。", "")
    md.push("| 配对 | off 胜 | on 胜 | 平 | 槽位 | winRate(off) | 直接 ΔWR | 直接 Wilson 95% | BT 对比 ΔWR | BT CI95 (pp) | 平局率 |")
    md.push("|---|---:|---:|---:|---:|---:|---|---|---|---|---:|")
    for (const gen of gens) {
      const x = arenaLabelOf("off", gen)
      const y = arenaLabelOf("on", gen)
      if (!row.nodes.includes(x) || !row.nodes.includes(y)) continue
      const p = pairOf(row, x, y)
      const c = contrastOf(row, x, y)
      const offWins = p === undefined ? 0 : p.a === x ? p.aWins : p.bWins
      const onWins = p === undefined ? 0 : p.a === x ? p.bWins : p.aWins
      const wrOff = p === undefined || p.aWinRate === null ? null : p.a === x ? p.aWinRate : 1 - p.aWinRate
      const dwr = p === undefined ? null : p.deltaWR === null ? null : p.a === x ? p.deltaWR : -p.deltaWR
      const dci = directDeltaCiPp(offWins, onWins)
      const btDwr = c === undefined ? null : c.a === x ? c.deltaWRpp : -c.deltaWRpp
      md.push(
        `| off-${gen} × on-${gen} | ${offWins} | ${onWins} | ${p?.draws ?? 0} | ${p?.slots ?? 0} | ${fmtPct(wrOff)} | `
        + `${dwr === null ? "n/a" : `${(dwr * 100).toFixed(1)}pp`} | `
        + `${dci === null ? "n/a" : `[${dci.lowPp.toFixed(1)}, ${dci.highPp.toFixed(1)}]`} | `
        + `${btDwr === null ? "n/a" : `${btDwr.toFixed(1)}pp`} | `
        + `${c?.ci95 === null || c?.ci95 === undefined ? "n/a" : `[${c.ci95.lowPp.toFixed(1)}, ${c.ci95.highPp.toFixed(1)}]`} | ${fmtPct(p?.drawRate)} |`,
      )
    }
    md.push("")
    md.push("**代际轨迹（同臂 rN × rN+1；x = rN，正 ΔWR = 新一代更强）**", "")
    md.push("| 配对 | 直接 ΔWR | 直接 Wilson 95% | BT 对比 ΔWR | 平局率 | stall |")
    md.push("|---|---|---|---|---|---|")
    for (const arm of ARMS) {
      for (const [i, gen] of gens.entries()) {
        if (i === gens.length - 1) continue
        const nxt = gens[i + 1]!
        const x = arenaLabelOf(arm, gen)
        const y = arenaLabelOf(arm, nxt)
        if (!row.nodes.includes(x) || !row.nodes.includes(y)) continue
        const p = pairOf(row, x, y)
        const c = contrastOf(row, x, y)
        const dwr = deltaWRvs(row, p, x)
        const xw = p === undefined ? 0 : p.a === x ? p.aWins : p.bWins
        const yw = p === undefined ? 0 : p.a === x ? p.bWins : p.aWins
        const dci = directDeltaCiPp(xw, yw)
        const btDwr = c === undefined ? null : c.a === x ? c.deltaWRpp : -c.deltaWRpp
        md.push(
          `| ${x} × ${y} | ${dwr === null ? "n/a" : `${(dwr * 100).toFixed(1)}pp`} | `
          + `${dci === null ? "n/a" : `[${dci.lowPp.toFixed(1)}, ${dci.highPp.toFixed(1)}]`} | `
          + `${btDwr === null ? "n/a" : `${btDwr.toFixed(1)}pp`} | `
          + `${fmtPct(p?.drawRate)} | ${p?.stall === true ? "**stall**" : "—"} |`,
        )
      }
    }
    md.push("")
    md.push("**BT 评级（三口径；`n/a` = 不可识别，不得读作 0）**", "")
    md.push("`stallExcluded` 在本批全为 `null`（本批 arena 没有任何配对命中 stall 判据：drawRate 全 0 ⇒ 该敏感性口径无输入）——这是**空口径**，不是「评级 0」。", "")
    md.push("| 节点 | primary θ | primary Elo | decisive θ | stallExcluded θ | 不可识别 |")
    md.push("|---|---:|---:|---:|---:|---|")
    for (const id of row.nodes) {
      const unrateable = (row.bt.primary?.unrateable ?? []).includes(id) || (row.bt.primary?.disconnected ?? []).includes(id)
      md.push(
        `| ${id} | ${unrateable ? "n/a" : fmtNum(row.bt.primary?.ratings[id])} | ${unrateable ? "n/a" : fmtNum(row.bt.primary?.elo[id], 1)} | `
        + `${fmtNum(row.bt.decisive?.ratings[id])} | ${fmtNum(row.bt.stallExcluded?.ratings[id])} | ${unrateable ? "是" : "否"} |`,
      )
    }
    if (row.warnings.length > 0) {
      md.push("", "arena warnings：", ...row.warnings.map((w) => `- ${w}`))
    }
    md.push("")
  }

  // 4. 迭代动态
  md.push("## 4. 迭代动态（reflect 侧）", "")
  md.push("| 代 | 卡组 | 臂 | turns | terminatedBy | patches | overwrittenAppliedOps | finalSource | issueHistogram | 采纳 op 直方图 | revise_script 行命中 |")
  md.push("|---|---|---|---|---|---:|---:|---|---|---|---:|")
  for (const r of treeRows) {
    if (r.gen === "r0" || !r.static.exists) continue
    const h = r.harness
    const opsEntries = Object.entries(r.ops.ops).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k}×${n}`).join(" ")
    md.push(
      `| ${r.gen} | ${r.deck} | ${r.arm} | ${h?.turns ?? "—"} | ${h?.terminatedBy ?? "—"} | ${h?.patches ?? "—"} | ${h?.overwrittenAppliedOps ?? "—"} | `
      + `${h?.finalSource ?? "—"} | ${h?.issueHistogram === undefined ? "—" : Object.entries(h.issueHistogram).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(" ") || "全 0"} | `
      + `${opsEntries === "" ? "—" : opsEntries} | ${r.ops.reviseScript} |`,
    )
  }
  md.push("")
  md.push("### 4b. 逐代覆盖/回退轨迹（证据批，逐臂逐卡组）", "")
  md.push("| 卡组 | 臂 | r0 coverage | r1 coverage | r2 coverage | r0 fallback | r1 fallback | r2 fallback | r0 winRate | r1 winRate | r2 winRate |")
  md.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const deck of decks) {
    for (const arm of ARMS) {
      const get = (gen: Gen) => batchRows.find((b) => b.gen === gen && b.deck === deck.label && b.arm === arm)?.summary ?? null
      const c = gens.map((g) => fmtPct(get(g)?.avgCoverage))
      const f = gens.map((g) => fmtPct(get(g)?.fallbackRate))
      const w = gens.map((g) => fmtPct(get(g)?.winRate))
      md.push(`| ${deck.label} | ${arm} | ${c.join(" | ")} | ${f.join(" | ")} | ${w.join(" | ")} |`)
    }
  }
  md.push("")
  const errLines = (await readJsonIfExists(join(out, "failures.json"))) as FailureRecord[] | undefined
  md.push("## 5. 失败 / 降级", "")
  if ((errLines ?? []).length === 0) md.push("- 失败单元：无", "")
  else {
    for (const f of errLines ?? []) md.push(`- [${f.stage}] \`${f.key}\`：${f.error.split("\n")[0]}`)
    md.push("")
  }
  // ── 6. 跨批次对照（--compare <other analysis.json>）──
  if (comparePath !== undefined) {
    const otherRaw = await readJsonIfExists(resolve(out, comparePath))
    const other = asRecord(otherRaw)
    if (other === null) {
      md.push("## 6. 跨批次对照", "", `（\`--compare ${comparePath}\` 读不到/解析失败 ⇒ 本节省略）`, "")
    } else {
      const oTrees = Array.isArray(other.trees) ? (other.trees as Array<Record<string, unknown>>) : []
      const oBatches = Array.isArray(other.batches) ? (other.batches as Array<Record<string, unknown>>) : []
      const oArena = Array.isArray(other.arena) ? (other.arena as Array<Record<string, unknown>>) : []
      const oModel = asRecord(other.model) ?? {}
      md.push("## 6. 跨批次对照（本批 vs `" + String(other.experiment ?? "?") + "`）", "")
      md.push("两批的**协议相同**（同 seed 派生、同卡组码、同 gameVersion、同 temperature/turns/stream、同 cross-arm 8 局证据批、"
        + "同 arena seedBase），差别只有模型、代际排程与 arena 候选集 ⇒ 逐项对照只读**协议等价量**；"
        + "BT 的 θ **不可跨批比较**（池不同、尺度不同）。", "")
      md.push("| 项 | 本批（" + cfg.experiment + " / " + model.name + "） | 对照批（" + String(other.experiment ?? "?") + " / " + String(oModel.name ?? "?") + "） |", "|---|---|---|")

      const countScripts = (rows: Array<Record<string, unknown>>): { trees: number; withScript: number; scriptIntents: number; reviseScript: number } => {
        let trees = 0
        let withScript = 0
        let scriptIntents = 0
        let reviseScript = 0
        for (const t of rows) {
          if (t.exists === false) continue
          trees++
          const si = Number(t.scriptIntents ?? 0)
          scriptIntents += si
          if (si > 0) withScript++
          const ops = asRecord(t.ops)
          reviseScript += Number(ops?.reviseScript ?? 0)
        }
        return { trees, withScript, scriptIntents, reviseScript }
      }
      const mine = countScripts(treeRows.map((r) => ({
        exists: r.static.exists, scriptIntents: r.static.scriptIntents, ops: r.ops,
      })))
      const theirs = countScripts(oTrees)
      md.push(`| 树数（已产出） | ${mine.trees} | ${theirs.trees} |`)
      md.push(`| 含 \`script\` 的树 | **${mine.withScript}/${mine.trees}** | **${theirs.withScript}/${theirs.trees}** |`)
      md.push(`| 脚本意图合计 | **${mine.scriptIntents}** | **${theirs.scriptIntents}** |`)
      md.push(`| reflect 侧 \`revise_script\` 行命中合计 | **${mine.reviseScript}** | **${theirs.reviseScript}** |`)

      // script 执行读数（证据批聚合）
      const execOf = (rows: Array<Record<string, unknown>>): { scriptKeyHits: number; scriptEvents: number; games: number } => {
        let hits = 0
        let ev = 0
        let games = 0
        for (const b of rows) {
          const sum = asRecord(b.summary)
          if (sum === null) continue
          games += Number(sum.games ?? 0)
          hits += Number(b.scriptKeyHits ?? 0)
          const e = asRecord(b.events)
          if (e !== null) for (const v of Object.values(asRecord(e.events) ?? {})) ev += Number(v ?? 0)
        }
        return { scriptKeyHits: hits, scriptEvents: ev, games }
      }
      const mineExec = execOf(batchRows as unknown as Array<Record<string, unknown>>)
      const theirsExec = execOf(oBatches)
      md.push(`| 证据批局数 | ${mineExec.games} | ${theirsExec.games} |`)
      md.push(`| 脚本归因键命中 | **${mineExec.scriptKeyHits}** | **${theirsExec.scriptKeyHits}** |`)
      md.push(`| 脚本事件计数 | **${mineExec.scriptEvents}** | **${theirsExec.scriptEvents}** |`)

      // r0 同代头对头（直接配对，跨卡组池化）
      const r0HeadToHead = (arenaRowsIn: Array<Record<string, unknown>>, gensList: readonly Gen[]): string => {
        const gen = gensList[0] ?? "r0"
        const x = arenaLabelOf("off", gen)
        const y = arenaLabelOf("on", gen)
        let ow = 0
        let nw = 0
        let dr = 0
        let pools = 0
        for (const row of arenaRowsIn) {
          if (row.exists === false) continue
          const nodes = Array.isArray(row.nodes) ? (row.nodes as unknown[]).map(String) : []
          if (!nodes.includes(x) || !nodes.includes(y)) continue
          const pairs = Array.isArray(row.pairs) ? (row.pairs as Array<Record<string, unknown>>) : []
          const p = pairs.find((q) => (q.a === x && q.b === y) || (q.a === y && q.b === x))
          if (p === undefined || p.missing === true) continue
          pools++
          ow += p.a === x ? Number(p.aWins ?? 0) : Number(p.bWins ?? 0)
          nw += p.a === x ? Number(p.bWins ?? 0) : Number(p.aWins ?? 0)
          dr += Number(p.draws ?? 0)
        }
        if (pools === 0 || ow + nw === 0) return "n/a"
        const ci = directDeltaCiPp(ow, nw)
        return `${ow}-${nw}-${dr} → ΔWR ${(((ow - nw) / (ow + nw)) * 100).toFixed(1)}pp`
          + `${ci === null ? "" : `（Wilson [${ci.lowPp.toFixed(1)}, ${ci.highPp.toFixed(1)}]）`}（${pools} 池）`
      }
      md.push(`| arena 同代头对头 off-r0 × on-r0 | ${r0HeadToHead(arenaRows as unknown as Array<Record<string, unknown>>, gens)} | `
        + `${r0HeadToHead(oArena, ["r0"])} |`)

      // r0 证据批 coverage/fallback（逐臂池化）
      const armLevels = (rows: Array<Record<string, unknown>>, gen: Gen, arm: string): string => {
        const picked = rows.filter((b) => b.gen === gen && b.arm === arm && asRecord(b.summary) !== null)
        if (picked.length === 0) return "n/a"
        const cov = picked.reduce((acc, b) => acc + Number(asRecord(b.summary)?.avgCoverage ?? 0), 0) / picked.length
        const fb = picked.reduce((acc, b) => acc + Number(asRecord(b.summary)?.fallbackRate ?? 0), 0) / picked.length
        return `coverage ${(cov * 100).toFixed(1)}% / fallback ${(fb * 100).toFixed(1)}%（${picked.length} 批）`
      }
      const g0: Gen = gens[0] ?? "r0"
      md.push(`| r0 证据批 off 臂 | ${armLevels(batchRows as unknown as Array<Record<string, unknown>>, g0, "off")} | ${armLevels(oBatches, "r0", "off")} |`)
      md.push(`| r0 证据批 on 臂 | ${armLevels(batchRows as unknown as Array<Record<string, unknown>>, g0, "on")} | ${armLevels(oBatches, "r0", "on")} |`)
      md.push("")
    }
  }

  await writeFile(join(out, "analysis.md"), `${md.join("\n")}\n`, "utf-8")

  console.log(`[report] 已写 ${out}/analysis.json + ${out}/analysis.md`)
  console.log(`[report] off 臂 script 键泄漏：${analysis.offArmScriptLeaks.length === 0 ? "无" : analysis.offArmScriptLeaks.join("、")}`)
  console.log(`[report] 静态脚本意图合计 on 臂 = ${treeRows.filter((r) => r.arm === "on").reduce((a, r) => a + r.static.scriptIntents, 0)}，off 臂 = ${treeRows.filter((r) => r.arm === "off").reduce((a, r) => a + r.static.scriptIntents, 0)}`)
  console.log(`[report] 脚本步事件合计 = ${batchRows.reduce((a, b) => a + Object.values(b.events.events).reduce((x, y) => x + y, 0), 0)}`)
  console.log(`[report] 脚本键命中合计 = ${batchRows.reduce((a, b) => a + b.scriptKeyHits, 0)}`)
}

// ── 入口（被单测 import 时不执行 CLI；形态同 skillboost-iterate.ts）──────

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
        try {
          const argv1 = process.argv[1]
          if (!argv1) return false
          const here = new URL(import.meta.url).pathname
          const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm(here) === norm(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[option-seq-ab] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
