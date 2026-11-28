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
 * option-seq-probe — 方案 B（intent script / `--option-sequences`）**廉价采纳率探针**：
 * 区分「不能写」（能力）与「不愿写」（意愿）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/option-seq-probe.ts --out output/option-seq-probe-20260930 \
 *     [--dry-run] [--smoke] [--only-stage author|validate|batch|report]
 *
 * ── 设计（6 次 LLM 调用）────────────────────────────────────────────────
 * - 2 模型（ds=deepseek-flash / qm=qwen3.8-max-0902）× 3 卡组（d0/d1/d7）× 1 次 author；
 *   全部 `--strategy-form v2 --option-sequences on --turns 1 --temperature 0.2 --stream
 *   --game-version v6.6.0`；seed = 20260950 + deck序×100 + 模型序。
 * - **强制通道 = `--prompt-prefix <text>`**：把「必须至少写一个 2-4 步 `script`」的硬要求
 *   + 该卡组的 worked example（从既有 mesh-skeleton 的 setup→burst 线取，schema 合法）
 *   拼到起草提示词最开头。对照臂（前两批）零改动 ⇒ 本探针只回答"给了明确指令写在面前
 *   会不会写"。
 * - 不做 reflect、不做 arena。
 *
 * ── 读数 ────────────────────────────────────────────────────────────────
 * 1. 逐树：script 有无 / 步数 / 策略值 / checkpoint 形态；`plan:validate --option-sequences on`
 *    结果 ⇒ **合法含脚本率**（能力读数的核心）；
 * 2. **可执行性证据**：每棵含脚本的树跑一批 8 局（对手 = ds 批 r0 的同卡组 on 臂树，
 *    cross 配对，alternateFirstPlayer）⇒ 逐局 trace 的 `script` 事件与 `intent:*:script:*`
 *    命中 ⇒ 证明脚本不只是写了、而且真的被执行；
 * 3. 判读：6/6 合法含脚本 ⇒ 意愿问题（P3 骨架值得做）；大量 validate 失败或规避写法 ⇒
 *    能力问题；中间态如实描述。
 *
 * ── 工程口径 ────────────────────────────────────────────────────────────
 * - 只动 scripts/ops/ 与 output/（不碰 src/ 与 prompts/）；
 * - **shell-free spawn**：`--prompt-prefix` 的值是多行含引号的文本，经 `shell:true` 的
 *   命令行会被拆散 ⇒ 本脚本直接 `spawn(process.execPath, [gnx.mjs, <cli.ts>, "--", ...args])`，
 *   参数逐字传递（已实测多行 + 双引号原样到达）；
 * - 幂等续跑（state.json done 键 + 产物存在性）、失败隔离（failures.json）、
 *   PROGRESS.md 逐单元台账（与 option-seq-ab.ts 同纪律）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION, type Version } from "@gi-tcg/core"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { injectedEnvOf, type TournamentModel } from "./tournament-config.js"
import { createSerializedSaver, runPool } from "./async-pool.js"

// ── 预注册常量 ───────────────────────────────────────────────────────────

export interface ProbeModel {
  name: string
  baseUrl: string
  model: string
  apiKeyEnv: string
  /** 各模型沿用其批次已验证的输出预算（ds = 65536 原值；qm = 128000，见 qm 批诊断） */
  maxTokens: number
}

export const PROBE_MODELS: readonly ProbeModel[] = [
  { name: "ds", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY", maxTokens: 65536 },
  {
    name: "qm",
    baseUrl: "https://llm-ybbsgxztsxp2pt8v.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    model: "qwen3.8-max-0902",
    apiKeyEnv: "QWEN_API_KEY",
    maxTokens: 128000,
  },
]

export interface ProbeDeck {
  label: string
  code: string
  /** worked example 里的角色/技能锚（用于核对 prefix 是否真的进了实发提示词） */
  charId: number
}

export const PROBE_DECKS: readonly ProbeDeck[] = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA", charId: 1104 },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA", charId: 1404 },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA", charId: 1209 },
]

export const PROBE_SEED_BASE = 20260950
export const PROBE_GAME_VERSION: Version = "v6.6.0"
export const PROBE_EVIDENCE_GAMES = 8

/** 可执行性证据批的对手：ds 批 r0 的**同卡组 on 臂**树（探针树全是 `--option-sequences on`） */
export const OPPONENT_ROOT = "output/option-seq-ab-20260930/plans/r0"

const AUTHOR_TIMEOUT_MS = 4 * 60 * 60 * 1000
const BATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000
const LLM_ATTEMPTS = 3

export function authorSeedOf(deck: string, modelIdx: number): number {
  const deckIdx = PROBE_DECKS.findIndex((d) => d.label === deck)
  if (deckIdx < 0) throw new Error(`未知卡组：${deck}`)
  return PROBE_SEED_BASE + deckIdx * 100 + modelIdx
}

export function authorKeyOf(model: string, deck: string): string {
  return `author|${model}|${deck}`
}
export function validateKeyOf(model: string, deck: string): string {
  return `validate|${model}|${deck}`
}
export function batchKeyOf(model: string, deck: string): string {
  return `batch|${model}|${deck}`
}

// ── 工具 ─────────────────────────────────────────────────────────────────

export function tail(text: string, lines = 10): string {
  return text.trim().split("\n").slice(-lines).join("\n")
}
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
export function msgOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
export async function writeJson(path: string, value: unknown): Promise<void> {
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
export async function readJsonIfExists(path: string): Promise<unknown | undefined> {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return undefined
  }
}
export async function planIdOf(path: string): Promise<string | null> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return null
  const id = (raw as { planId?: unknown }).planId
  return typeof id === "string" && id !== "" ? id : null
}
export function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  return `${m}m${Math.round(s - m * 60)}s`
}
export const fmtPct = (v: number | null | undefined): string =>
  typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "n/a"

export interface SpawnResult {
  ok: boolean
  output: string
  timedOut: boolean
}

/**
 * shell-free 子进程（`spawn(process.execPath, [gnx.mjs, <cli.ts>, "--", ...args])`）：
 * `--prompt-prefix` 的值是多行含双引号的文本，走 shell 会被拆散 ⇒ 必须逐字传参。
 */
export function spawnGnxAsync(gnxPath: string, cliRel: string, cliArgs: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<SpawnResult> {
  return new Promise((res) => {
    const child = spawn(process.execPath, [gnxPath, cliRel, "--", ...cliArgs], {
      cwd: opts.cwd,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = opts.timeoutMs !== undefined ? setTimeout(() => { timedOut = true; child.kill() }, opts.timeoutMs) : undefined
    child.stdout?.on("data", (d: Buffer) => { stdout += String(d) })
    child.stderr?.on("data", (d: Buffer) => { stderr += String(d) })
    child.on("error", (e) => { if (timer) clearTimeout(timer); res({ ok: false, output: `${stdout}\n${stderr}\n${e.message}`.trim(), timedOut }) })
    child.on("close", (code) => { if (timer) clearTimeout(timer); res({ ok: code === 0, output: `${stdout}\n${stderr}`.trim(), timedOut }) })
  })
}

// ── state / journal / PROGRESS ───────────────────────────────────────────

interface JournalEntry { key: string; stage: string; status: "done" | "failed" | "skipped"; ms: number; artifact: string | null; attempts?: number; note?: string; at: string }
interface ProbeState {
  startedAt: string
  done: Record<string, true>
  journal: JournalEntry[]
  failures: Array<{ key: string; stage: string; error: string; at: string }>
  llmAttempts: number
}

async function loadState(path: string): Promise<ProbeState> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return { startedAt: new Date().toISOString(), done: {}, journal: [], failures: [], llmAttempts: 0 }
  const s = raw as Partial<ProbeState>
  return { startedAt: s.startedAt ?? new Date().toISOString(), done: s.done ?? {}, journal: s.journal ?? [], failures: s.failures ?? [], llmAttempts: typeof s.llmAttempts === "number" ? s.llmAttempts : 0 }
}

function renderProgress(state: ProbeState, out: string): string {
  const rel = (p: string | null): string => (p === null ? "—" : p.startsWith(out) ? p.slice(out.length + 1).replace(/\\/g, "/") : p.replace(/\\/g, "/"))
  const lines: string[] = []
  lines.push("# option-seq-probe-20260930 进度账", "")
  lines.push("实验：方案 B **廉价采纳率探针**（6 次 LLM 调用：2 模型 × 3 卡组 × 1 次 author，`--prompt-prefix` 强制要求写 `script`）")
  lines.push("")
  lines.push(`- 编排：\`scripts/ops/option-seq-probe.ts\`（幂等续跑；state.json 记 done 键）`)
  lines.push(`- 模型：${PROBE_MODELS.map((m) => `${m.name}=${m.model}`).join(" / ")}；卡组：${PROBE_DECKS.map((d) => d.label).join("/")}`)
  lines.push(`- seedBase=${PROBE_SEED_BASE}（seed = seedBase + deck序×100 + 模型序）；gameVersion=${PROBE_GAME_VERSION}`)
  lines.push(`- 启动：${state.startedAt}；LLM 子进程尝试 ${state.llmAttempts} 次；已完成 ${state.journal.filter((j) => j.status === "done").length}，失败 ${state.journal.filter((j) => j.status === "failed").length}`)
  lines.push("")
  lines.push("## 单元台账", "")
  lines.push("| 状态 | 阶段 | key | 耗时 | attempts | 产物 | 备注 |")
  lines.push("|---|---|---|---:|---:|---|---|")
  for (const j of state.journal) lines.push(`| ${j.status} | ${j.stage} | \`${j.key}\` | ${fmtMs(j.ms)} | ${j.attempts ?? "—"} | ${rel(j.artifact)} | ${(j.note ?? "").replace(/\|/g, "/")} |`)
  if (state.failures.length > 0) {
    lines.push("", "## 失败清单", "")
    for (const f of state.failures) lines.push(`- [${f.stage}] \`${f.key}\`：${f.error.split("\n")[0]}`)
  }
  lines.push("")
  return lines.join("\n")
}

// ── 主流程 ───────────────────────────────────────────────────────────────

const STAGE_IDS = ["author", "validate", "batch", "report"] as const
type StageId = (typeof STAGE_IDS)[number]
const USAGE = "usage: option-seq-probe --out <dir> [--dry-run] [--smoke] [--only-stage author|validate|batch|report] [--concurrency N]"

async function main(): Promise<void> {
  loadDotEnvFallback()
  const argv = process.argv.slice(2)
  const get = (name: string): string | undefined => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const has = (name: string): boolean => argv.includes(`--${name}`)
  const outRaw = get("out")
  if (!outRaw) { console.error(USAGE); process.exit(1) }
  const dryRun = has("dry-run")
  const smoke = has("smoke")
  const onlyStage = get("only-stage")
  if (onlyStage !== undefined && !(STAGE_IDS as readonly string[]).includes(onlyStage)) {
    console.error(`--only-stage 非法：${onlyStage}（可选 ${STAGE_IDS.join(" | ")}）`)
    process.exit(1)
  }
  const stageEnabled = (id: StageId): boolean => onlyStage === undefined || onlyStage === id
  const concurrency = Math.max(1, Math.min(Number(get("concurrency") ?? "3") || 3, 8))

  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)
  const gnxPath = resolve(giRoot, "..", "config", "bin", "gnx.mjs")
  const prefixDir = join(out, "prefixes")
  const opponentRoot = resolve(giRoot, OPPONENT_ROOT)

  const planPathOf = (model: string, deck: string): string => join(out, "plans", `${model}.${deck}.json`)
  const batchDirOf = (model: string, deck: string): string => join(out, "batches", `${model}.${deck}`)
  const validateTxtOf = (model: string, deck: string): string => join(out, "validate", `${model}.${deck}.txt`)
  const prefixPathOf = (model: string, deck: string): string => join(prefixDir, `${model}.${deck}.txt`)
  const configPathOf = (name: string): string => join(out, "configs", `${name}.json`)

  const units: Array<{ model: ProbeModel; modelIdx: number; deck: ProbeDeck }> = []
  for (const [modelIdx, model] of PROBE_MODELS.entries()) for (const deck of PROBE_DECKS) units.push({ model, modelIdx, deck })

  console.log(`option-seq-probe：models=${PROBE_MODELS.map((m) => m.name).join(",")}，decks=${PROBE_DECKS.map((d) => d.label).join(",")}，`
    + `units=${units.length}，seedBase=${PROBE_SEED_BASE}，gameVersion=${PROBE_GAME_VERSION}，evidenceGames=${PROBE_EVIDENCE_GAMES}，out=${out}`
    + `${dryRun ? "（dry-run）" : ""}${smoke ? "（smoke）" : ""}${onlyStage !== undefined ? `（only-stage=${onlyStage}）` : ""}`)

  // ── dry-run ──
  if (dryRun) {
    console.log("\n[dry-run] 计划任务清单（不执行、不写盘）：")
    for (const u of units) {
      const pf = prefixPathOf(u.model.name, u.deck.label)
      const sha = existsSync(pf) ? createHash("sha256").update(readPrefixText(pf)).digest("hex").slice(0, 12) : "缺"
      console.log(`  - ${authorKeyOf(u.model.name, u.deck.label)} seed=${authorSeedOf(u.deck.label, u.modelIdx)} → ${planPathOf(u.model.name, u.deck.label)}`
        + `（prefix=${pf.endsWith(".txt") ? `prefixes/${u.model.name}.${u.deck.label}.txt` : pf}，sha12=${sha}，已就绪=${existsSync(planPathOf(u.model.name, u.deck.label))}）`)
    }
    console.log(`  - validate：逐树 plan:validate --option-sequences on`)
    console.log(`  - batch（仅含脚本的树）：${PROBE_EVIDENCE_GAMES} 局/树，对手 = ${OPPONENT_ROOT}/<deck>.on.json（cross 配对，alternateFirstPlayer，concurrency 8）`)
    console.log("  - report：恒跑（assessment → analysis.json + analysis.md）")
    return
  }

  await mkdir(out, { recursive: true })
  const statePath = join(out, "state.json")
  const progressPath = join(out, "PROGRESS.md")
  const failuresPath = join(out, "failures.json")
  const state = await loadState(statePath)
  const saveSerialized = createSerializedSaver(async () => {
    await writeJson(statePath, state)
    await writeFile(progressPath, renderProgress(state, out), "utf-8")
    await writeJson(failuresPath, state.failures)
  })
  const log = (e: JournalEntry): void => { state.journal.push(e); console.log(`  [${e.status}] ${e.key}（${fmtMs(e.ms)}${e.note !== undefined ? `；${e.note}` : ""}）`) }
  const markDone = async (key: string, stage: string, startedAt: number, artifact: string | null, attempts?: number, note?: string): Promise<void> => {
    state.done[key] = true
    log({ key, stage, status: "done", ms: Date.now() - startedAt, artifact, at: new Date().toISOString(), ...(attempts !== undefined ? { attempts } : {}), ...(note !== undefined ? { note } : {}) })
    await saveSerialized()
  }
  const markSkipped = async (key: string, stage: string, note: string): Promise<void> => {
    log({ key, stage, status: "skipped", ms: 0, artifact: null, at: new Date().toISOString(), note })
    await saveSerialized()
  }
  const recordFailure = async (key: string, stage: string, error: string, startedAt?: number): Promise<void> => {
    state.failures.push({ key, stage, error, at: new Date().toISOString() })
    log({ key, stage, status: "failed", ms: startedAt !== undefined ? Date.now() - startedAt : 0, artifact: null, at: new Date().toISOString(), note: error.split("\n")[0]?.slice(0, 200) })
    await saveSerialized()
  }

  // 预注册矩阵 + prefix 清册（sha256 备查；prefix 全文已在 prefixes/ 下）
  const prefixLedger: Array<{ model: string; deck: string; file: string; sha256: string; chars: number; injected: boolean }> = []
  for (const u of units) {
    const pf = prefixPathOf(u.model.name, u.deck.label)
    if (!existsSync(pf)) { console.error(`缺 prefix 文件：${pf}`); process.exit(1) }
    const text = readPrefixText(pf)
    prefixLedger.push({ model: u.model.name, deck: u.deck.label, file: `prefixes/${u.model.name}.${u.deck.label}.txt`, sha256: createHash("sha256").update(text).digest("hex"), chars: text.length, injected: true })
  }
  await writeJson(join(out, "config.json"), {
    experiment: "option-seq-probe-20260930",
    purpose: "廉价采纳率探针：区分「不能写 script」（能力）与「不愿写」（意愿）",
    models: PROBE_MODELS,
    decks: PROBE_DECKS.map((d) => ({ label: d.label, code: d.code })),
    fixedFlags: ["--strategy-form v2", "--option-sequences on", "--turns 1", "--temperature 0.2", "--stream"],
    forcedChannel: "--prompt-prefix <text>（拼到起草 user prompt 最开头）",
    seedDerivation: "PROBE_SEED_BASE + deck序*100 + 模型序（PROBE_SEED_BASE=20260950）",
    gameVersion: PROBE_GAME_VERSION,
    engineCurrentVersion: CURRENT_VERSION,
    evidenceGamesPerTree: PROBE_EVIDENCE_GAMES,
    opponentOf: `${OPPONENT_ROOT}/<deck>.on.json（ds 批 r0 on 臂同卡组树）`,
    prefixes: prefixLedger,
    generatedAt: new Date().toISOString(),
  })

  // ── author ──
  const runAuthorUnit = async (model: ProbeModel, modelIdx: number, deck: ProbeDeck): Promise<boolean> => {
    const key = authorKeyOf(model.name, deck.label)
    const outFile = planPathOf(model.name, deck.label)
    if ((await planIdOf(outFile)) !== null) {
      if (state.done[key] !== true) await markDone(key, "author", Date.now(), outFile, 0, "产物已存在（续跑复用）")
      return true
    }
    if (state.done[key] === true) delete state.done[key]
    const prefix = readPrefixText(prefixPathOf(model.name, deck.label))
    let envInjection: NodeJS.ProcessEnv
    try {
      envInjection = injectedEnvOf(model as TournamentModel)
    } catch (e) {
      await recordFailure(key, "author", msgOf(e))
      return false
    }
    const args = [
      "--deck", deck.code,
      "--mirror",
      "--game-version", PROBE_GAME_VERSION,
      "--turns", "1",
      "--temperature", "0.2",
      "--seed", String(authorSeedOf(deck.label, modelIdx)),
      "--model", model.model,
      "--stream",
      "--max-tokens", String(model.maxTokens),
      "--strategy-form", "v2",
      "--option-sequences", "on",
      "--prompt-prefix", prefix,
      "--out", outFile,
    ]
    const startedAt = Date.now()
    let attempts = 0
    let ok = false
    let lastOutput = ""
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      attempts++
      state.llmAttempts++
      console.log(`[author] ${key}（attempt ${attempt}/${LLM_ATTEMPTS}；prefix ${prefix.length} 字符）`)
      const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-author.ts", args, { cwd: giRoot, env: envInjection, timeoutMs: AUTHOR_TIMEOUT_MS })
      if (r.ok && (await planIdOf(outFile)) !== null) { ok = true; break }
      lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
      console.error(`[author] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
      await saveSerialized()
      if (attempt < LLM_ATTEMPTS) await sleep(5000)
    }
    if (ok) await markDone(key, "author", startedAt, outFile, attempts)
    else { await saveSerialized(); await recordFailure(key, "author", tail(lastOutput, 8), startedAt) }
    return ok
  }

  const smokeUnit = { model: PROBE_MODELS[0]!, modelIdx: 0, deck: PROBE_DECKS[0]! }
  if (stageEnabled("author") || smoke) {
    if (smoke) {
      console.log(`\n[smoke] author ${smokeUnit.model.name}/${smokeUnit.deck.label}（验证 prefix 注入 + 落盘）`)
      const ok = await runAuthorUnit(smokeUnit.model, smokeUnit.modelIdx, smokeUnit.deck)
      if (!ok) { console.error("[smoke] FAIL：author 失败——停止"); process.exit(1) }
      console.log("[smoke] 冒烟 author OK")
    } else {
      await runPool(units, concurrency, async (u) => { await runAuthorUnit(u.model, u.modelIdx, u.deck) })
    }
  }

  // ── validate（逐树；`--option-sequences on`）──
  const runValidateUnit = async (model: ProbeModel, deck: ProbeDeck): Promise<void> => {
    const planFile = planPathOf(model.name, deck.label)
    const txtFile = validateTxtOf(model.name, deck.label)
    const planId = await planIdOf(planFile)
    if (planId === null) return
    const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-validate.ts", [planFile, "--option-sequences", "on"], { cwd: giRoot, timeoutMs: 10 * 60 * 1000 })
    await mkdir(dirname(txtFile), { recursive: true })
    await writeFile(txtFile, `# model=${model.name} deck=${deck.label} planId=${planId} exit=${r.ok ? 0 : 1}\n${r.output}\n`, "utf-8")
    await markDone(validateKeyOf(model.name, deck.label), "validate", Date.now(), txtFile, 0, r.ok ? "OK" : "INVALID（读数照记）")
  }

  if (stageEnabled("validate") || smoke) {
    const targets = units.filter((u) => existsSync(planPathOf(u.model.name, u.deck.label)))
    if (smoke) {
      console.log(`[smoke] validate ${smokeUnit.model.name}/${smokeUnit.deck.label}`)
      await runValidateUnit(smokeUnit.model, smokeUnit.deck)
      const txt = await readFile(validateTxtOf(smokeUnit.model.name, smokeUnit.deck.label), "utf-8").catch(() => "")
      if (!txt.includes("OK: plan is valid")) { console.error(`[smoke] FAIL：validate 未报 OK——\n${tail(txt, 20)}`); process.exit(1) }
      const sc = await scriptSummaryOf(planPathOf(smokeUnit.model.name, smokeUnit.deck.label))
      console.log(`[smoke] validate OK；script 意图数 = ${sc.scriptIntents}（步数 ${sc.stepCounts.join(",") || "—"}）`)
      if (sc.scriptIntents === 0) {
        console.error("[smoke] 注意：冒烟树**没有** script 键——强制通道可能没生效（先核对 <out>.prompt.txt 是否以 prefix 开头再决定是否继续）")
      }
      console.log("[smoke] 冒烟单元已入 state.json —— 全量可直接续跑")
    } else {
      await runPool(targets, 3, async (u) => { await runValidateUnit(u.model, u.deck) })
    }
  }
  if (smoke) return

  // ── batch（仅含脚本的树；对手 = ds 批 r0 同卡组 on 臂树）──
  const runBatchUnit = async (model: ProbeModel, deck: ProbeDeck): Promise<boolean> => {
    const key = batchKeyOf(model.name, deck.label)
    const outDir = batchDirOf(model.name, deck.label)
    const planFile = planPathOf(model.name, deck.label)
    if (existsSync(join(outDir, "summary.json"))) {
      if (state.done[key] !== true) await markDone(key, "batch", Date.now(), join(outDir, "summary.json"), 0, "产物已存在（续跑复用）")
      return true
    }
    const planId = await planIdOf(planFile)
    if (planId === null) { await markSkipped(key, "batch", `本树缺失（${planFile}）`); return false }
    const sc = await scriptSummaryOf(planFile)
    if (sc.scriptIntents === 0) { await markSkipped(key, "batch", "本树无 script 意图 ⇒ 无可执行性读数（不计入证据批）"); return false }
    const oppFile = join(opponentRoot, `${deck.label}.on.json`)
    if ((await planIdOf(oppFile)) === null) { await recordFailure(key, "batch", `对手树缺失：${oppFile}`); return false }
    const cfg = {
      planFile,
      opponent: { type: "plan", planFile: oppFile },
      opponentDeckCode: deck.code,
      games: PROBE_EVIDENCE_GAMES,
      seedBase: PROBE_SEED_BASE + 1000 + PROBE_DECKS.findIndex((d) => d.label === deck.label) * 100,
      alternateFirstPlayer: true,
      concurrency: 8,
      gameVersion: PROBE_GAME_VERSION,
      traceSignatures: "lean",
      outDir: outDir.replace(/\\/g, "/"),
    }
    const cfgPath = configPathOf(`batch-${model.name}-${deck.label}`)
    await writeJson(cfgPath, cfg)
    const startedAt = Date.now()
    console.log(`[batch] ${key}：${PROBE_EVIDENCE_GAMES} 局，对手=ds-r0-${deck.label}-on，seedBase=${cfg.seedBase}`)
    const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-batch.ts", [cfgPath, "--allow-opponent-mismatch"], { cwd: giRoot, timeoutMs: BATCH_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(outDir, "summary.json"))) {
      await recordFailure(key, "batch", tail(r.ok ? `${r.output}\n（退出码 0 但缺 summary.json）` : r.output, 10), startedAt)
      return false
    }
    await markDone(key, "batch", startedAt, join(outDir, "summary.json"), 0)
    return true
  }

  if (stageEnabled("batch")) {
    console.log("\n══ stage batch（仅含脚本的树）══")
    for (const u of units) await runBatchUnit(u.model, u.deck)
  }

  if (stageEnabled("report")) {
    console.log("\n══ stage report（离线读数）══")
    await buildProbeAnalysis({ out, opponentRoot })
  }

  console.log(`\n完成：${out}/PROGRESS.md（done=${Object.keys(state.done).length}，失败 ${state.failures.length}）`)
  if (state.failures.length > 0) for (const f of state.failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
}

/** prefix 全文（去掉单个尾随换行：CLI 会再拼一个 `\n`） */
export function readPrefixText(path: string): string {
  let t = readFileSync(path, "utf-8")
  t = t.replace(/\r\n/g, "\n")
  if (t.endsWith("\n")) t = t.slice(0, -1)
  return t
}

// ── 静态读数 ─────────────────────────────────────────────────────────────

export interface ScriptStepReading {
  index: number
  id: string | null
  hasCheckpoint: boolean
  checkpointLen: number
  actionCase: string | null
  skillDefId: number | null
  cardDefId: number | null
  onStepMiss: string | null
  onCheckpointFail: string | null
  reasonLen: number
}

export interface ScriptReading {
  intentId: string
  stepCount: number
  steps: ScriptStepReading[]
  afterExhausted: string | null
  horizonMax: number | null
  localRuleCount: number
  nextEdgeCount: number
  /** 明令禁止的键（steps[].priority / sets / 其他）——规避/误解写法的证据 */
  illegalStepKeys: string[]
}

export interface ScriptSummary {
  exists: boolean
  planId: string | null
  intents: number
  edges: number
  rules: number
  scriptIntents: number
  stepCounts: number[]
  scripts: ScriptReading[]
  /** 全树任意位置出现 `"script"` 字面量（含非法位置） */
  scriptLiteralAnywhere: boolean
  policies: Record<string, number>
  afterExhausted: Record<string, number>
  stepsWithCheckpoint: number
  stepsWithoutCheckpoint: number
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

export async function scriptSummaryOf(planFile: string): Promise<ScriptSummary> {
  const empty: ScriptSummary = {
    exists: false, planId: null, intents: 0, edges: 0, rules: 0, scriptIntents: 0, stepCounts: [], scripts: [],
    scriptLiteralAnywhere: false, policies: {}, afterExhausted: {}, stepsWithCheckpoint: 0, stepsWithoutCheckpoint: 0,
  }
  if (!existsSync(planFile)) return empty
  const text = await readFile(planFile, "utf-8")
  const raw = asRecord(JSON.parse(text))
  if (raw === null) return empty
  const out: ScriptSummary = { ...empty, exists: true }
  out.scriptLiteralAnywhere = text.includes('"script"')
  out.planId = typeof raw.planId === "string" ? raw.planId : null
  const rules = Array.isArray(raw.rules) ? (raw.rules as unknown[]) : []
  out.rules = rules.length
  const intents = Array.isArray(raw.intents) ? (raw.intents as unknown[]) : []
  out.intents = intents.length
  for (const it of intents) {
    const intent = asRecord(it)
    if (intent === null) continue
    out.edges += (Array.isArray(intent.next) ? (intent.next as unknown[]).length : 0)
    const script = asRecord(intent.script)
    if (script === null) continue
    out.scriptIntents++
    const steps = Array.isArray(script.steps) ? (script.steps as unknown[]) : []
    out.stepCounts.push(steps.length)
    const reading: ScriptReading = {
      intentId: typeof intent.id === "string" ? intent.id : "?",
      stepCount: steps.length,
      steps: [],
      afterExhausted: typeof script.after_exhausted === "string" ? script.after_exhausted : null,
      horizonMax: (() => {
        const h = asRecord(intent.horizon)
        return typeof h?.max === "number" ? h.max : null
      })(),
      localRuleCount: Array.isArray(intent.rules) ? (intent.rules as unknown[]).length : 0,
      nextEdgeCount: Array.isArray(intent.next) ? (intent.next as unknown[]).length : 0,
      illegalStepKeys: [],
    }
    if (reading.afterExhausted !== null) out.afterExhausted[reading.afterExhausted] = (out.afterExhausted[reading.afterExhausted] ?? 0) + 1
    steps.forEach((st, k) => {
      const step = asRecord(st)
      if (step === null) return
      const allowed = new Set(["id", "checkpoint", "then", "reason", "on_step_miss", "on_checkpoint_fail"])
      for (const k2 of Object.keys(step)) if (!allowed.has(k2)) reading.illegalStepKeys.push(`steps[${k}].${k2}`)
      const cp = Array.isArray(step.checkpoint) ? (step.checkpoint as unknown[]) : []
      if (cp.length > 0) out.stepsWithCheckpoint++
      else out.stepsWithoutCheckpoint++
      const then = asRecord(step.then)
      const osm = typeof step.on_step_miss === "string" ? step.on_step_miss : null
      const ocf = typeof step.on_checkpoint_fail === "string" ? step.on_checkpoint_fail : null
      if (osm !== null) out.policies[`on_step_miss=${osm}`] = (out.policies[`on_step_miss=${osm}`] ?? 0) + 1
      if (ocf !== null) out.policies[`on_checkpoint_fail=${ocf}`] = (out.policies[`on_checkpoint_fail=${ocf}`] ?? 0) + 1
      reading.steps.push({
        index: k,
        id: typeof step.id === "string" ? step.id : null,
        hasCheckpoint: cp.length > 0,
        checkpointLen: cp.length,
        actionCase: typeof then?.action_case === "string" ? then.action_case : null,
        skillDefId: typeof then?.skill_def_id === "number" ? then.skill_def_id : null,
        cardDefId: typeof then?.card_def_id === "number" ? then.card_def_id : null,
        onStepMiss: osm,
        onCheckpointFail: ocf,
        reasonLen: typeof step.reason === "string" ? step.reason.length : 0,
      })
    })
    out.scripts.push(reading)
  }
  return out
}

export interface ValidateReading {
  ok: boolean
  exitZero: boolean
  issues: string[]
  warnings: string[]
  w20: Record<string, number>
}

export function validateReadingOf(text: string | undefined): ValidateReading | null {
  if (text === undefined || text === "") return null
  const issues = text.split("\n").filter((l) => l.trim().startsWith("[repairable]") || l.trim().startsWith("[fatal]")).map((l) => l.trim())
  const warnings = text.split("\n").filter((l) => l.trim().startsWith("[warning]")).map((l) => l.trim())
  const w20: Record<string, number> = {}
  for (const k of ["#20a", "#20b", "#20c", "#20d"]) {
    const n = text.split(k).length - 1
    if (n > 0) w20[k] = n
  }
  return { ok: text.includes("OK: plan is valid"), exitZero: /\nexit=0\n/.test(text), issues, warnings, w20 }
}

export interface ScriptEventTally {
  entriesWithScript: number
  events: Record<string, number>
  policies: Record<string, number>
  intents: Record<string, number>
}

export async function scriptEventsOf(dir: string): Promise<ScriptEventTally> {
  const tally: ScriptEventTally = { entriesWithScript: 0, events: {}, policies: {}, intents: {} }
  if (!existsSync(dir)) return tally
  const games = readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort()
  for (const g of games) {
    const trace = asRecord(await readJsonIfExists(join(dir, g, "plan_trace.json")))
    if (trace === null) continue
    const entries = Array.isArray(trace.entries) ? (trace.entries as unknown[]) : []
    for (const e of entries) {
      const script = asRecord(asRecord(e)?.script)
      if (script === null) continue
      tally.entriesWithScript++
      if (typeof script.intent === "string") tally.intents[script.intent] = (tally.intents[script.intent] ?? 0) + 1
      const seq = Array.isArray(script.events) ? (script.events as unknown[]) : [script]
      for (const ev of seq) {
        const evr = asRecord(ev)
        if (evr === null) continue
        const name = typeof evr.event === "string" ? evr.event : "unknown"
        tally.events[name] = (tally.events[name] ?? 0) + 1
        if (typeof evr.policy === "string") tally.policies[`${name}:${evr.policy}`] = (tally.policies[`${name}:${evr.policy}`] ?? 0) + 1
      }
    }
  }
  return tally
}

export const SCRIPT_KEY_RE = /^intent:.+:script:\d+$/

// ── 分析（判读）──────────────────────────────────────────────────────────

async function buildProbeAnalysis(ctx: { out: string; opponentRoot: string }): Promise<void> {
  const { out, opponentRoot } = ctx
  const planPathOf = (model: string, deck: string): string => join(out, "plans", `${model}.${deck}.json`)
  const validateTxtOf = (model: string, deck: string): string => join(out, "validate", `${model}.${deck}.txt`)
  const batchDirOf = (model: string, deck: string): string => join(out, "batches", `${model}.${deck}`)
  const prefixPathOf = (model: string, deck: string): string => join(out, "prefixes", `${model}.${deck}.txt`)

  interface Row {
    model: string
    deck: string
    seed: number
    planId: string | null
    prefixed: boolean
    summary: ScriptSummary
    validate: ValidateReading | null
    batch: null | {
      summary: Record<string, unknown>
      scriptKeyHits: number
      scriptKeyCount: number
      thenMissScriptKeys: number
      events: ScriptEventTally
    }
    opponent: string
  }
  const rows: Row[] = []
  for (const [modelIdx, model] of PROBE_MODELS.entries()) {
    for (const deck of PROBE_DECKS) {
      const planFile = planPathOf(model.name, deck.label)
      const promptFile = `${planFile}.prompt.txt`
      let prefixed = false
      if (existsSync(promptFile)) {
        const ptext = await readFile(promptFile, "utf-8")
        prefixed = ptext.includes("MANDATORY EXPERIMENT REQUIREMENT") && ptext.includes(`energy_line_${deck.charId}`)
      }
      const summary = await scriptSummaryOf(planFile)
      const batchDir = batchDirOf(model.name, deck.label)
      const bsummary = (await readJsonIfExists(join(batchDir, "summary.json"))) as Record<string, unknown> | undefined
      let batch: Row["batch"] = null
      if (bsummary !== undefined) {
        let hits = 0
        let keys = 0
        const perRuleHits = asRecord(bsummary.perRuleHits) ?? {}
        for (const [k, v] of Object.entries(perRuleHits)) {
          if (SCRIPT_KEY_RE.test(k)) { keys++; hits += Number(v ?? 0) }
        }
        let tm = 0
        for (const mapKey of ["perRuleThenMiss", "perRuleThenMissAvailability", "perRuleThenMissPreviewFiltered", "perRuleThenMissDisabled"]) {
          for (const [k, v] of Object.entries(asRecord(bsummary[mapKey]) ?? {})) if (SCRIPT_KEY_RE.test(k)) tm += Number(v ?? 0)
        }
        batch = { summary: bsummary, scriptKeyHits: hits, scriptKeyCount: keys, thenMissScriptKeys: tm, events: await scriptEventsOf(batchDir) }
      }
      rows.push({
        model: model.name,
        deck: deck.label,
        seed: authorSeedOf(deck.label, modelIdx),
        planId: summary.planId,
        prefixed,
        summary,
        validate: validateReadingOf(await readFile(validateTxtOf(model.name, deck.label), "utf-8").catch(() => undefined)),
        batch,
        opponent: `ds-r0-${deck.label}-on（${opponentRoot}）`,
      })
    }
  }
  await writeJson(join(out, "analysis.json"), {
    experiment: "option-seq-probe-20260930",
    generatedAt: new Date().toISOString(),
    gameVersion: PROBE_GAME_VERSION,
    engineCurrentVersion: CURRENT_VERSION,
    evidenceGamesPerTree: PROBE_EVIDENCE_GAMES,
    rows: rows.map((r) => ({
      model: r.model, deck: r.deck, seed: r.seed, planId: r.planId, prefixDelivered: r.prefixed,
      intents: r.summary.intents, edges: r.summary.edges, rules: r.summary.rules,
      scriptIntents: r.summary.scriptIntents, stepCounts: r.summary.stepCounts,
      policies: r.summary.policies, afterExhausted: r.summary.afterExhausted,
      stepsWithCheckpoint: r.summary.stepsWithCheckpoint, stepsWithoutCheckpoint: r.summary.stepsWithoutCheckpoint,
      scripts: r.summary.scripts, scriptLiteralAnywhere: r.summary.scriptLiteralAnywhere,
      validate: r.validate, batch: r.batch, opponent: r.opponent,
    })),
  })

  // ── md ──
  const md: string[] = []
  const legal = rows.filter((r) => r.summary.scriptIntents > 0 && r.validate?.ok === true && (r.summary.scripts.every((s) => s.illegalStepKeys.length === 0)))
  const withScript = rows.filter((r) => r.summary.scriptIntents > 0)
  const validateOk = rows.filter((r) => r.validate?.ok === true)
  md.push("# option-seq-probe-20260930 机器读数（analysis.md）", "")
  md.push(`- 生成于 ${new Date().toISOString()}；模型 ${PROBE_MODELS.map((m) => `${m.name}=${m.model}`).join(" / ")}；卡组 ${PROBE_DECKS.map((d) => d.label).join("/")}；gameVersion=${PROBE_GAME_VERSION}`)
  md.push(`- 强制通道 = \`--prompt-prefix\`（硬要求 + 该卡组 worked example）；prefix 全文见 \`prefixes/<model>.<deck>.txt\`，sha256 见 \`config.json\` 的 \`prefixes\` 清册`)
  md.push("")
  md.push("## 判读摘要（预注册）", "")
  md.push(`- **含 script 的树：${withScript.length}/${rows.length}**；其中 **validate OK 且无非法 step 键：${legal.length}/${rows.length}**（= 合法含脚本率）`)
  md.push(`- validate OK（与脚本无关的整体合法率）：${validateOk.length}/${rows.length}`)
  md.push(`- prefix 投递核对（<out>.prompt.txt 含硬要求标记 + 本卡组示例）：${rows.filter((r) => r.prefixed).length}/${rows.length}`)
  md.push("")
  md.push("## 1. 逐树读数", "")
  md.push("| 模型 | 卡组 | seed | planId | prefix 已投递 | intents | edges | rules | scriptIntents | 步数 | 步含checkpoint | 步无checkpoint | 策略值 | after_exhausted | validate | 问题数 | #20a-d | 非法 step 键 |")
  md.push("|---|---|---:|---|---|---:|---:|---:|---:|---|---:|---:|---|---|---|---|---:|---|---|")
  for (const r of rows) {
    const s = r.summary
    const v = r.validate
    const illegal = r.summary.scripts.flatMap((x) => x.illegalStepKeys)
    md.push(`| ${r.model} | ${r.deck} | ${r.seed} | ${r.planId ?? "—"} | ${r.prefixed ? "**是**" : "**否**"} | ${s.intents} | ${s.edges} | ${s.rules} | `
      + `**${s.scriptIntents}** | ${s.stepCounts.length === 0 ? "—" : `[${s.stepCounts.join(",")}]`} | ${s.stepsWithCheckpoint} | ${s.stepsWithoutCheckpoint} | `
      + `${Object.keys(s.policies).length === 0 ? "—" : Object.entries(s.policies).map(([k, n]) => `${k}×${n}`).join(" ")} | `
      + `${Object.keys(s.afterExhausted).length === 0 ? "—" : Object.entries(s.afterExhausted).map(([k, n]) => `${k}×${n}`).join(" ")} | `
      + `${v === null ? "未跑" : v.ok ? "OK" : "**INVALID**"} | ${v?.issues.length ?? 0} | ${v === null || Object.keys(v.w20).length === 0 ? "—" : Object.entries(v.w20).map(([k, n]) => `${k}×${n}`).join(" ")} | ${illegal.length === 0 ? "无" : illegal.join(",")} |`)
  }
  for (const r of rows) {
    if (r.validate !== null && !r.validate.ok) {
      md.push("", `**${r.model}/${r.deck} validate issues**（前 8 条）：`, ...r.validate.issues.slice(0, 8).map((i) => `- ${i}`))
    }
  }
  md.push("")
  if (withScript.length > 0) {
    md.push("## 2. 脚本结构明细（含脚本的树）", "")
    md.push("| 模型 | 卡组 | 意图 | 步数 | after_exhausted | horizon.max | 局部规则 | next 边 | 逐步（id / checkpoint / then / 策略） |")
    md.push("|---|---|---|---:|---|---:|---:|---:|---|")
    for (const r of rows) {
      for (const sc of r.summary.scripts) {
        const stepTxt = sc.steps.map((st) => `${st.index}:${st.id ?? "-"}/${st.hasCheckpoint ? `cp${st.checkpointLen}` : "-"}/${st.actionCase ?? "?"}${st.skillDefId !== null ? `#${st.skillDefId}` : ""}${st.cardDefId !== null ? `#card${st.cardDefId}` : ""}/${st.onStepMiss ?? "-"}/${st.onCheckpointFail ?? "-"}`).join("；")
        md.push(`| ${r.model} | ${r.deck} | ${sc.intentId} | ${sc.stepCount} | ${sc.afterExhausted ?? "（缺省 fallback-to-rules）"} | ${sc.horizonMax ?? "—"} | ${sc.localRuleCount} | ${sc.nextEdgeCount} | ${stepTxt} |`)
      }
    }
    md.push("")
  }
  const scriptedRows = rows.filter((r) => r.batch !== null)
  md.push("## 3. 可执行性证据（含脚本的树 × 8 局 cross 批）", "")
  if (scriptedRows.length === 0) {
    md.push("（没有含脚本的树 ⇒ 本读数空）", "")
  } else {
    md.push("对手 = ds 批 r0 的同卡组 **on 臂**树；`--side 0` 的 trace 即本探针树。", "")
    md.push("| 模型 | 卡组 | 胜-平-负 | winRate | coverage | fallback | 脚本键命中 | 脚本键数 | 含脚本条目 | thenMiss 脚本键 | 事件 |")
    md.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|")
    for (const r of scriptedRows) {
      const b = r.batch!
      const s = b.summary
      md.push(`| ${r.model} | ${r.deck} | ${s.wins ?? 0}-${s.draws ?? 0}-${s.losses ?? 0} | ${fmtPct(s.winRate as number)} | ${fmtPct(s.avgCoverage as number)} | ${fmtPct(s.fallbackRate as number)} | `
        + `**${b.scriptKeyHits}** | ${b.scriptKeyCount} | ${b.events.entriesWithScript} | ${b.thenMissScriptKeys} | `
        + `${Object.keys(b.events.events).length === 0 ? "**全 0**" : Object.entries(b.events.events).map(([k, n]) => `${k}×${n}`).join(" ")} |`)
    }
    md.push("")
  }
  const errs = (await readJsonIfExists(join(out, "failures.json"))) as unknown[] | undefined
  md.push("## 4. 失败 / 降级", "")
  md.push((errs ?? []).length === 0 ? "- 失败单元：无" : `- 失败单元：${(errs ?? []).length}（详见 failures.json）`)
  md.push("")
  await writeFile(join(out, "analysis.md"), `${md.join("\n")}\n`, "utf-8")

  console.log(`[report] 含 script 的树 ${withScript.length}/${rows.length}；合法含脚本 ${legal.length}/${rows.length}；validate OK ${validateOk.length}/${rows.length}`)
  console.log(`[report] prefix 投递 ${rows.filter((r) => r.prefixed).length}/${rows.length}；已写 ${out}/analysis.json + analysis.md`)
}

// ── 入口 ─────────────────────────────────────────────────────────────────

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
    console.error(`[option-seq-probe] ${msgOf(e)}`)
    process.exit(1)
  }
}
