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
 * option-seq-skeleton — 方案 B P3「`# Script skeleton` 机械骨架推送」的**采纳率对照实验**。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/option-seq-skeleton.ts --out output/option-seq-skeleton-20260930 \
 *     [--dry-run] [--smoke] [--only-stage author|validate|batch|report]
 *
 * ── 三方对照（本批回答"骨架臂落在哪一侧"）────────────────────────────────
 * | 臂 | 处理 | 采纳率（已有/本批） |
 * |---|---|---|
 * | 裸 on（ds 批 r0） | `--option-sequences on`，无骨架、无强制 | **0/3**（已有，零成本） |
 * | **骨架臂（本批）** | 同上 + P3 `# Script skeleton` 机械段（**无 `--prompt-prefix`**） | **?/3** |
 * | 强制臂（探针批） | 同裸 on + `--prompt-prefix` 硬要求 + 手写 worked example | **6/6**（已有） |
 *
 * ── 单元（3 次 LLM 调用）─────────────────────────────────────────────────
 * ds（deepseek-flash）× 3 卡组 × 1 次 author；旗标与 ds 批 r0 **逐字一致**
 * （`--strategy-form v2 --option-sequences on --turns 1 --temperature 0.2 --stream
 * --game-version v6.6.0 --mirror`），**不带 `--prompt-prefix`、不带 `--anchor`**；
 * seed = `20260960 + deck序×100`。
 *
 * ── 读数 ────────────────────────────────────────────────────────────────
 * 1. **采纳率**：script 有无；**是否骨架候选**（与 `<out>.script-skeleton.json` 的
 *    `candidates[]` 逐字段比对：步数 / 每步 `then` 与 `checkpoint` 逐字 / 策略值 ⇒
 *    逐字采纳 / 改写自骨架 / 自创）；合法率（`plan:validate --option-sequences on` +
 *    `#20a–d` + 作者侧 lint ⑩(e)/(f) —— 入口自锁 / checkpoint 空转）；
 * 2. **可达性**：脚本意图的 trace 进入次数（>0 比例）、`advance` 与 `checkpoint_fail`
 *    之比（**空转率** = checkpoint_fail /(checkpoint_fail + advance)）—— 直接对照探针批
 *    的 qm/d0（入口自锁，进入 0 次）与 ds/d7（空转 113/117）；
 * 3. **三方对照表**（0/3 vs ?/3 vs 6/6）；
 * 4. 判读预案：骨架臂 ≥2/3 且可达性正常 ⇒ P3 破局成立；0/3 ⇒ 机械推送不够；
 *    中间态如实描述。
 *
 * ── 纪律 ────────────────────────────────────────────────────────────────
 * 只动 scripts/ops/ 与 output/；冒烟先行（**先核实 author 日志出现 `[script-skeleton]`
 * 行且 `<out>.prompt.txt` 含 `# Script skeleton` 段，缺失即停**）；REPORT.md 增量写；
 * PROGRESS.md / failures.json 照旧；子进程走 shell-free spawn（沿用探针批通道）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { spawn } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { injectedEnvOf, type TournamentModel } from "./tournament-config.js"
import { createSerializedSaver, runPool } from "./async-pool.js"
import {
  SCRIPT_KEY_RE,
  asRecord,
  fmtMs,
  fmtPct,
  planIdOf,
  readJsonIfExists,
  readPrefixText,
  scriptEventsOf,
  scriptSummaryOf,
  spawnGnxAsync,
  tail,
  validateReadingOf,
  writeJson,
  type ScriptSummary,
  type ValidateReading,
} from "./option-seq-probe.js"

// ── 预注册常量 ───────────────────────────────────────────────────────────

const MODEL_DS: TournamentModel = {
  name: "ds",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-flash",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  maxTokens: 65536,
  reflectMaxTokens: 65536,
}

interface DeckSpec {
  label: string
  code: string
}

const DECKS: readonly DeckSpec[] = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA" },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA" },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA" },
]

const SEED_BASE = 20260960
const GAME_VERSION = "v6.6.0"
const EVIDENCE_GAMES = 8
/** 可执行性证据批的对手（与探针批同对手同 seed 系）：ds 批 r0 同卡组 **on 臂**树 */
const OPPONENT_ROOT = "output/option-seq-ab-20260930/plans/r0"
/** 三方对照的两个既有读数（零成本复用） */
const BARE_ON_ANALYSIS = "output/option-seq-ab-20260930/analysis.json"
const FORCED_ANALYSIS = "output/option-seq-probe-20260930/analysis.json"

const AUTHOR_TIMEOUT_MS = 4 * 60 * 60 * 1000
const BATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000
const LLM_ATTEMPTS = 3

function deckIdxOf(label: string): number {
  const i = DECKS.findIndex((d) => d.label === label)
  if (i < 0) throw new Error(`未知卡组：${label}`)
  return i
}
export function authorSeedOf(deck: string, seedBase: number = SEED_BASE): number {
  return seedBase + deckIdxOf(deck) * 100
}

// ── state / journal ──────────────────────────────────────────────────────

interface JournalEntry { key: string; stage: string; status: "done" | "failed" | "skipped"; ms: number; artifact: string | null; attempts?: number; note?: string; at: string }
interface SkState {
  startedAt: string
  done: Record<string, true>
  journal: JournalEntry[]
  failures: Array<{ key: string; stage: string; error: string; at: string }>
  llmAttempts: number
}

async function loadState(path: string): Promise<SkState> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return { startedAt: new Date().toISOString(), done: {}, journal: [], failures: [], llmAttempts: 0 }
  const s = raw as Partial<SkState>
  return { startedAt: s.startedAt ?? new Date().toISOString(), done: s.done ?? {}, journal: s.journal ?? [], failures: s.failures ?? [], llmAttempts: typeof s.llmAttempts === "number" ? s.llmAttempts : 0 }
}

function renderProgress(state: SkState, out: string, experiment: string, prefixFrom: string | undefined, seedBase: number): string {
  const rel = (p: string | null): string => (p === null ? "—" : p.startsWith(out) ? p.slice(out.length + 1).replace(/\\/g, "/") : p.replace(/\\/g, "/"))
  const lines: string[] = []
  lines.push(`# ${experiment} 进度账`, "")
  lines.push(`实验：方案 B P3 **\`# Script skeleton\` 机械骨架**${prefixFrom === undefined ? "推送（纯骨架臂）" : " + \`--prompt-prefix\` 硬要求（**叠加臂**，prefix 取自 " + prefixFrom + "）"}（ds × 3 卡组 × 1 次 author = 3 次 LLM 调用）`)
  lines.push("")
  lines.push(`- 编排：\`scripts/ops/option-seq-skeleton.ts\`（幂等续跑；shell-free spawn）`)
  lines.push(`- 旗标：\`--strategy-form v2 --option-sequences on --turns 1 --temperature 0.2 --stream --game-version ${GAME_VERSION} --mirror\`；${prefixFrom === undefined ? "**无 --prompt-prefix**" : "--prompt-prefix 取自 " + prefixFrom}；无 --anchor`)
  lines.push(`- seedBase=${seedBase}；启动 ${state.startedAt}；LLM 尝试 ${state.llmAttempts} 次；done ${state.journal.filter((j) => j.status === "done").length}，failed ${state.journal.filter((j) => j.status === "failed").length}`)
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

// ── 骨架采纳比对（纯）─────────────────────────────────────────────────────

interface SkeletonCandidate {
  id: string
  basedOnRule: string
  entry_when: unknown[]
  steps: Array<{ id?: string; checkpoint?: unknown[]; then?: unknown; reason?: string; on_step_miss?: string; on_checkpoint_fail?: string }>
  after_exhausted?: string
  rationale?: string
}

/** 规范化比较用（缺键与 null 同形） */
const norm = (v: unknown): string => JSON.stringify(v ?? null)

/**
 * 动作身份键（**采纳比对的核心**）：`action_case` + 动作身份字段。
 *
 * 为什么不能直接比 `then` 的逐字相等：候选里带 `damage_min` / `prefer_reaction` 这类
 * **附属断言**，author 抄走时常常只留动作本身（如 `{action_case:useSkill, skill_def_id:11042}`
 * 丢掉 `damage_min:3`）——那是**轻度改写**而不是"没采纳"。故身份键只取
 * `action_case` +（`skill_def_id` | `card_def_id` | `skill_type` | `target`）。
 */
function actionKey(then: unknown): string {
  const t = asRecord(then) ?? {}
  const id = t.skill_def_id ?? t.card_def_id ?? t.skill_type ?? t.target ?? ""
  return `${String(t.action_case ?? "?")}:${String(id)}`
}

/** 条件键（field+op+value；用于 checkpoint / entry_when 的集合比较） */
function condKey(c: unknown): string {
  const r = asRecord(c) ?? {}
  const field = r.field ?? Object.keys(r)[0] ?? "?"
  return `${String(field)}|${String(r.op ?? "?")}|${norm(r.value)}`
}

/** checkpoint 集合键（**集合**语义：顺序不计） */
function condSetKey(list: unknown): string {
  if (!Array.isArray(list)) return ""
  return list.map(condKey).sort().join(" & ")
}

/**
 * 动作族键（只有 `action_case`）：用于识别**泛化型改写**——树把候选的**具体 `skill_def_id`**
 * 抽象成 `skill_type`（elemental_skill / burst），从而一份脚本覆盖多个角色
 * （本批 ds/d7 的 `ramp_skill_burst` 即此形态：entry 用 anyOf 覆盖 1209/1111，
 * 步用 `skill_type` 取代候选的具体 id）。这种**结构照搬 + 动作身份抽象**是采纳，
 * 不是自创，故单列一档。
 */
function actionFamilyKey(then: unknown): string {
  return String((asRecord(then) ?? {}).action_case ?? "?")
}

/** 身份字段种类（`skill_def_id` / `card_def_id` / `skill_type` / `target` / 无） */
function identityKind(then: unknown): string {
  const t = asRecord(then) ?? {}
  if (t.skill_def_id !== undefined) return "skill_def_id"
  if (t.card_def_id !== undefined) return "card_def_id"
  if (t.skill_type !== undefined) return "skill_type"
  if (t.target !== undefined) return "target"
  return "none"
}

/** 单步贡献的附属键（只用于报告"轻度改写在哪儿"） */
function extraKeysOf(then: unknown): string[] {
  const t = asRecord(then) ?? {}
  return ["damage_min", "kills", "prefer_reaction"].filter((k) => t[k] !== undefined)
}

// ── 主流程 ───────────────────────────────────────────────────────────────

const STAGE_IDS = ["author", "validate", "batch", "report"] as const
type StageId = (typeof STAGE_IDS)[number]
const USAGE = "usage: option-seq-skeleton --out <dir> [--dry-run] [--smoke] [--only-stage author|validate|batch|report] [--concurrency N]"

async function main(): Promise<void> {
  loadDotEnvFallback()
  const argv = process.argv.slice(2)
  const get = (n: string): string | undefined => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined }
  const has = (n: string): boolean => argv.includes(`--${n}`)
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
  const experiment = get("experiment") ?? "option-seq-skeleton-20260930"
  /** 叠加臂：`--prefix-from <dir>` ⇒ 逐树读 `<dir>/ds.<deck>.txt` 作 `--prompt-prefix`（逐字复用探针批 prefix） */
  const prefixFrom = get("prefix-from")
  /** seedBase（缺省 = 骨架批 20260960；叠加臂 20260970） */
  const seedBase = Number(get("seed-base") ?? String(SEED_BASE)) || SEED_BASE

  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)
  const gnxPath = resolve(giRoot, "..", "config", "bin", "gnx.mjs")
  const opponentRoot = resolve(giRoot, OPPONENT_ROOT)

  const planPathOf = (deck: string): string => join(out, "plans", `${deck}.json`)
  const batchDirOf = (deck: string): string => join(out, "batches", deck)
  const validateTxtOf = (deck: string): string => join(out, "validate", `${deck}.txt`)
  const authorLogOf = (deck: string): string => join(out, "logs", `${deck}.author.log`)
  const configPathOf = (name: string): string => join(out, "configs", `${name}.json`)

  console.log(`option-seq-skeleton[${experiment}]：model=${MODEL_DS.name}/${MODEL_DS.model}，decks=${DECKS.map((d) => d.label).join(",")}，units=${DECKS.length}，`
    + `seedBase=${seedBase}，gameVersion=${GAME_VERSION}，evidenceGames=${EVIDENCE_GAMES}，out=${out}`
    + `${prefixFrom !== undefined ? "，prefixFrom=" + prefixFrom : "（无 prefix）"}${dryRun ? "（dry-run）" : ""}${smoke ? "（smoke）" : ""}${onlyStage !== undefined ? `（only-stage=${onlyStage}）` : ""}`)

  if (dryRun) {
    console.log("\n[dry-run] 计划任务清单（不执行、不写盘）：")
    for (const d of DECKS) {
      console.log(`  - author|${d.label} seed=${authorSeedOf(d.label, seedBase)} → ${planPathOf(d.label)}（已就绪=${existsSync(planPathOf(d.label))}）`)
    }
    console.log("  - validate：逐树 plan:validate --option-sequences on")
    console.log(`  - batch（仅含脚本的树）：${EVIDENCE_GAMES} 局/树，对手 = ${OPPONENT_ROOT}/<deck>.on.json（同探针批同 seed 系）`)
    console.log("  - report：恒跑（采纳率 / 可达性 / 三方对照 → analysis.json + analysis.md）")
    return
  }

  await mkdir(out, { recursive: true })
  const statePath = join(out, "state.json")
  const progressPath = join(out, "PROGRESS.md")
  const failuresPath = join(out, "failures.json")
  const state = await loadState(statePath)
  const saveSerialized = createSerializedSaver(async () => {
    await writeJson(statePath, state)
    await writeFile(progressPath, renderProgress(state, out, experiment, prefixFrom, seedBase), "utf-8")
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

  const prefixLedger: Array<{ deck: string; file: string; sha256: string; chars: number }> = []
  if (prefixFrom !== undefined) {
    for (const d of DECKS) {
      const f = resolve(giRoot, prefixFrom, `ds.${d.label}.txt`)
      if (!existsSync(f)) { console.error(`缺 prefix 文件：${f}`); process.exit(1) }
      const t = readPrefixText(f)
      prefixLedger.push({ deck: d.label, file: prefixFrom + "/ds." + d.label + ".txt", sha256: createHash("sha256").update(t).digest("hex"), chars: t.length })
    }
  }
  await writeJson(join(out, "config.json"), {
    experiment,
    purpose: "方案 B P3「# Script skeleton 机械骨架推送」采纳率对照：无强制 prefix、纯骨架推送能否把采纳率从 0/3 救起来",
    model: MODEL_DS,
    decks: DECKS.map((d) => ({ label: d.label, code: d.code })),
    fixedFlags: ["--strategy-form v2", "--option-sequences on", "--turns 1", "--temperature 0.2", "--stream", "--game-version v6.6.0", "--mirror"],
    absentFlags: prefixFrom === undefined ? ["--prompt-prefix", "--anchor"] : ["--anchor"],
    ...(prefixFrom !== undefined ? { prefixFrom, prefixLedger } : {}),
    seedDerivation: `SEED_BASE + deck序*100（SEED_BASE=${SEED_BASE}）`,
    gameVersion: GAME_VERSION,
    engineCurrentVersion: CURRENT_VERSION,
    evidenceGamesPerTree: EVIDENCE_GAMES,
    opponentOf: `${OPPONENT_ROOT}/<deck>.on.json（ds 批 r0 on 臂同卡组树；与探针批同对手同 seed 系）`,
    baselines: { bareOn: BARE_ON_ANALYSIS, forced: FORCED_ANALYSIS },
    generatedAt: new Date().toISOString(),
  })

  // ── author ──
  const runAuthorUnit = async (deck: DeckSpec): Promise<boolean> => {
    const key = `author|${deck.label}`
    const outFile = planPathOf(deck.label)
    if ((await planIdOf(outFile)) !== null) {
      if (state.done[key] !== true) await markDone(key, "author", Date.now(), outFile, 0, "产物已存在（续跑复用）")
      return true
    }
    if (state.done[key] === true) delete state.done[key]
    let envInjection: NodeJS.ProcessEnv
    try {
      envInjection = injectedEnvOf(MODEL_DS)
    } catch (e) {
      await recordFailure(key, "author", e instanceof Error ? e.message : String(e))
      return false
    }
    const prefix = prefixFrom !== undefined ? readPrefixText(resolve(giRoot, prefixFrom, `ds.${deck.label}.txt`)) : undefined
    const args = [
      "--deck", deck.code,
      "--mirror",
      "--game-version", GAME_VERSION,
      "--turns", "1",
      "--temperature", "0.2",
      "--seed", String(authorSeedOf(deck.label, seedBase)),
      "--model", MODEL_DS.model,
      "--stream",
      "--max-tokens", String(MODEL_DS.maxTokens ?? 65536),
      "--strategy-form", "v2",
      "--option-sequences", "on",
      ...(prefix !== undefined ? ["--prompt-prefix", prefix] : []),
      "--out", outFile,
    ]
    const startedAt = Date.now()
    let attempts = 0
    let ok = false
    let lastOutput = ""
    let skeletonLine = ""
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      attempts++
      state.llmAttempts++
      console.log(`[author] ${key}（attempt ${attempt}/${LLM_ATTEMPTS}${prefix !== undefined ? `；prefix ${prefix.length} 字符` : ""}）`)
      const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-author.ts", args, { cwd: giRoot, env: envInjection, timeoutMs: AUTHOR_TIMEOUT_MS })
      const line = r.output.split("\n").find((l) => l.includes("[script-skeleton]")) ?? ""
      if (line !== "") skeletonLine = line.trim()
      await mkdir(dirname(authorLogOf(deck.label)), { recursive: true })
      await writeFile(authorLogOf(deck.label), r.output, "utf-8")
      if (r.ok && (await planIdOf(outFile)) !== null) { ok = true; break }
      lastOutput = r.ok ? `${r.output}\n（退出码 0 但产物缺 planId）` : r.output
      console.error(`[author] ${key} attempt ${attempt} 失败：\n${tail(r.output)}`)
      await saveSerialized()
    }
    if (ok) {
      const sidecar = existsSync(`${outFile}.script-skeleton.json`)
      const promptText = existsSync(`${outFile}.prompt.txt`) ? readFileSync(`${outFile}.prompt.txt`, "utf-8") : ""
      const promptHasSection = promptText.includes("# Script skeleton")
      const promptHasPrefix = promptText.includes("MANDATORY EXPERIMENT REQUIREMENT")
      await markDone(key, "author", startedAt, outFile, attempts,
        `[script-skeleton] ${skeletonLine === "" ? "**日志缺该行**" : "有"}；sidecar=${sidecar ? "有" : "无"}；prompt 骨架段=${promptHasSection ? "有" : "**无**"}`
        + (prefix !== undefined ? `；prompt prefix 标记=${promptHasPrefix ? "有" : "**无**"}` : ""))
    } else {
      await saveSerialized()
      await recordFailure(key, "author", tail(lastOutput, 8), startedAt)
    }
    return ok
  }

  const smokeDeck = DECKS[0]!
  if (stageEnabled("author") || smoke) {
    if (smoke) {
      console.log(`\n[smoke] author ${smokeDeck.label}（核实骨架段投递）`)
      const ok = await runAuthorUnit(smokeDeck)
      if (!ok) { console.error("[smoke] FAIL：author 失败——停止"); process.exit(1) }
      // 骨架段投递的**硬闸**：日志行 + prompt 段 + 旁档
      const logText = existsSync(authorLogOf(smokeDeck.label)) ? readFileSync(authorLogOf(smokeDeck.label), "utf-8") : ""
      const promptText = existsSync(`${planPathOf(smokeDeck.label)}.prompt.txt`) ? readFileSync(`${planPathOf(smokeDeck.label)}.prompt.txt`, "utf-8") : ""
      const line = logText.split("\n").find((l) => l.includes("[script-skeleton]")) ?? ""
      const sidecar = existsSync(`${planPathOf(smokeDeck.label)}.script-skeleton.json`)
      const prefixMarkerOk = prefixFrom === undefined || promptText.includes("MANDATORY EXPERIMENT REQUIREMENT")
      console.log(`[smoke] [script-skeleton] 日志行：${line.trim() === "" ? "**缺失**" : line.trim()}`)
      console.log(`[smoke] prompt 含 "# Script skeleton"：${promptText.includes("# Script skeleton") ? "是" : "**否**"}；旁档 script-skeleton.json：${sidecar ? "有" : "无"}`)
      if (prefixFrom !== undefined) console.log(`[smoke] prompt 含 prefix 标记：${prefixMarkerOk ? "是" : "**否**"}`)
      if (line.trim() === "" || !promptText.includes("# Script skeleton") || !prefixMarkerOk) {
        console.error("[smoke] FAIL：投递硬闸未过（[script-skeleton] 行 / 骨架 prompt 段 / prefix 标记）——停止")
        process.exit(1)
      }
      const sc = await scriptSummaryOf(planPathOf(smokeDeck.label))
      console.log(`[smoke] PASS；script 意图数 = ${sc.scriptIntents}（步数 ${sc.stepCounts.join(",") || "—"}）`)
      return
    }
    await runPool(DECKS.map((d) => ({ d })), concurrency, async (u) => { await runAuthorUnit(u.d) })
  }

  // ── validate ──
  const runValidateUnit = async (deck: DeckSpec): Promise<void> => {
    const planFile = planPathOf(deck.label)
    const planId = await planIdOf(planFile)
    if (planId === null) return
    const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-validate.ts", [planFile, "--option-sequences", "on"], { cwd: giRoot, timeoutMs: 10 * 60 * 1000 })
    const txtFile = validateTxtOf(deck.label)
    await mkdir(dirname(txtFile), { recursive: true })
    await writeFile(txtFile, `# deck=${deck.label} planId=${planId} exit=${r.ok ? 0 : 1}\n${r.output}\n`, "utf-8")
    await markDone(`validate|${deck.label}`, "validate", Date.now(), txtFile, 0, r.ok ? "OK" : "INVALID（读数照记）")
  }
  if (stageEnabled("validate")) {
    console.log("\n══ stage validate ══")
    await runPool(DECKS.map((d) => ({ d })), 3, async (u) => { await runValidateUnit(u.d) })
  }

  // ── batch（仅含脚本的树）──
  const runBatchUnit = async (deck: DeckSpec): Promise<boolean> => {
    const key = `batch|${deck.label}`
    const outDir = batchDirOf(deck.label)
    const planFile = planPathOf(deck.label)
    if (existsSync(join(outDir, "summary.json"))) {
      if (state.done[key] !== true) await markDone(key, "batch", Date.now(), join(outDir, "summary.json"), 0, "产物已存在（续跑复用）")
      return true
    }
    if ((await planIdOf(planFile)) === null) { await markSkipped(key, "batch", `本树缺失（${planFile}）`); return false }
    const sc = await scriptSummaryOf(planFile)
    if (sc.scriptIntents === 0) { await markSkipped(key, "batch", "本树无 script 意图 ⇒ 无可执行性读数"); return false }
    const oppFile = join(opponentRoot, `${deck.label}.on.json`)
    if ((await planIdOf(oppFile)) === null) { await recordFailure(key, "batch", `对手树缺失：${oppFile}`); return false }
    const cfg = {
      planFile,
      opponent: { type: "plan", planFile: oppFile },
      opponentDeckCode: deck.code,
      games: EVIDENCE_GAMES,
      seedBase: 20261950 + deckIdxOf(deck.label) * 100,
      alternateFirstPlayer: true,
      concurrency: 8,
      gameVersion: GAME_VERSION,
      traceSignatures: "lean",
      outDir: outDir.replace(/\\/g, "/"),
    }
    const cfgPath = configPathOf(`batch-${deck.label}`)
    await writeJson(cfgPath, cfg)
    const startedAt = Date.now()
    console.log(`[batch] ${key}：${EVIDENCE_GAMES} 局，对手=ds-r0-${deck.label}-on，seedBase=${cfg.seedBase}`)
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
    for (const d of DECKS) await runBatchUnit(d)
  }

  if (stageEnabled("report")) {
    console.log("\n══ stage report（离线读数）══")
    await buildSkeletonAnalysis({ out, giRoot, experiment, seedBase, ...(prefixFrom !== undefined ? { prefixFrom } : {}) })
  }

  console.log(`\n完成：${out}/PROGRESS.md（done=${Object.keys(state.done).length}，失败 ${state.failures.length}）`)
  if (state.failures.length > 0) for (const f of state.failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
}

// ── 分析 ─────────────────────────────────────────────────────────────────

/** 读作者侧 drafts.jsonl 的 lintFindings，抽 (e) 入口自锁 / (f) checkpoint 空转 */
function skeletonLintOf(draftsPath: string): { lastValidAttempt: number | null; entryLock: string[]; checkpointIdle: string[]; all: number } {
  const out = { lastValidAttempt: null as number | null, entryLock: [] as string[], checkpointIdle: [] as string[], all: 0 }
  if (!existsSync(draftsPath)) return out
  const rows: Array<{ attempt: number; valid: boolean; lint: string[] }> = []
  for (const line of readFileSync(draftsPath, "utf-8").split(/\r?\n/)) {
    if (line.trim() === "") continue
    try {
      const d = JSON.parse(line) as { attempt?: number; validateIssues?: unknown[]; lintFindings?: string[] }
      rows.push({ attempt: Number(d.attempt ?? -1), valid: (d.validateIssues ?? []).length === 0, lint: d.lintFindings ?? [] })
    } catch {
      // 忽略坏行
    }
  }
  const lastValid = [...rows].reverse().find((r) => r.valid)
  if (lastValid === undefined) return out
  out.lastValidAttempt = lastValid.attempt
  out.all = lastValid.lint.length
  for (const l of lastValid.lint) {
    if (l.includes("entry_when repeats the script's scarce payoff conditions")) out.entryLock.push(l)
    if (l.includes("checkpoint stacks")) out.checkpointIdle.push(l)
  }
  return out
}

/** 逐树脚本意图的 trace 进入次数与事件分布（可达性） */
function reachabilityOf(dir: string, scriptIntentIds: readonly string[]): { totalEntries: number; intentEntries: Record<string, number>; events: Record<string, number> } {
  const acc = { totalEntries: 0, intentEntries: {} as Record<string, number>, events: {} as Record<string, number> }
  if (!existsSync(dir)) return acc
  for (const g of readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort()) {
    const trace = JSON.parse(readFileSync(join(dir, g, "plan_trace.json"), "utf-8")) as { entries?: unknown[] }
    for (const e of trace.entries ?? []) {
      acc.totalEntries++
      const rec = asRecord(e)
      const it = asRecord(rec?.intent)
      const iid = typeof it?.id === "string" ? it.id : null
      if (iid !== null && scriptIntentIds.includes(iid)) acc.intentEntries[iid] = (acc.intentEntries[iid] ?? 0) + 1
      const sc = asRecord(rec?.script)
      if (sc !== null) {
        for (const ev of (Array.isArray(sc.events) ? sc.events : [sc]) as unknown[]) {
          const name = typeof asRecord(ev)?.event === "string" ? String(asRecord(ev)!.event) : "unknown"
          acc.events[name] = (acc.events[name] ?? 0) + 1
        }
      }
    }
  }
  return acc
}

async function buildSkeletonAnalysis(ctx: { out: string; giRoot: string; experiment: string; prefixFrom?: string; seedBase: number }): Promise<void> {
  const { out, giRoot, seedBase } = ctx
  interface Row {
    deck: string
    seed: number
    planId: string | null
    skeletonLog: string
    promptHasSection: boolean
    sidecarExists: boolean
    candidates: SkeletonCandidate[]
    summary: ScriptSummary
    /** 逐脚本意图的原始 steps（用于与候选逐字段比对） */
    rawScripts: Array<{ intentId: string; entry_when: unknown[]; steps: SkeletonCandidate["steps"]; after_exhausted: string | null }>
    validate: ValidateReading | null
    lint: ReturnType<typeof skeletonLintOf>
    batch: null | { summary: Record<string, unknown>; scriptKeyHits: number; events: Record<string, number>; reach: ReturnType<typeof reachabilityOf> }
  }
  const rows: Row[] = []
  for (const deck of DECKS) {
    const planFile = join(out, "plans", `${deck.label}.json`)
    const planRaw = asRecord(await readJsonIfExists(planFile))
    const sidecar = asRecord(await readJsonIfExists(`${planFile}.script-skeleton.json`))
    const candidates = (Array.isArray(sidecar?.candidates) ? sidecar!.candidates : []) as SkeletonCandidate[]
    const promptHasSection = existsSync(`${planFile}.prompt.txt`) && readFileSync(`${planFile}.prompt.txt`, "utf-8").includes("# Script skeleton")
    const logText = existsSync(join(out, "logs", `${deck.label}.author.log`)) ? readFileSync(join(out, "logs", `${deck.label}.author.log`), "utf-8") : ""
    const skeletonLog = (logText.split("\n").find((l) => l.includes("[script-skeleton]")) ?? "").trim()
    // 逐脚本意图的原始 steps
    const rawScripts: Row["rawScripts"] = []
    for (const it of (Array.isArray(planRaw?.intents) ? planRaw!.intents : []) as unknown[]) {
      const intent = asRecord(it)
      const sc = asRecord(intent?.script)
      if (sc === null) continue
      rawScripts.push({
        intentId: typeof intent?.id === "string" ? intent.id : "?",
        entry_when: Array.isArray(intent?.entry_when) ? (intent!.entry_when as unknown[]) : [],
        steps: (Array.isArray(sc.steps) ? sc.steps : []) as SkeletonCandidate["steps"],
        after_exhausted: typeof sc.after_exhausted === "string" ? sc.after_exhausted : null,
      })
    }
    const batchDir = join(out, "batches", deck.label)
    const bsum = (await readJsonIfExists(join(batchDir, "summary.json"))) as Record<string, unknown> | undefined
    let batch: Row["batch"] = null
    if (bsum !== undefined) {
      let hits = 0
      for (const [k, v] of Object.entries(asRecord(bsum.perRuleHits) ?? {})) if (SCRIPT_KEY_RE.test(k)) hits += Number(v ?? 0)
      batch = {
        summary: bsum,
        scriptKeyHits: hits,
        events: await scriptEventsOf(batchDir).then((e) => e.events),
        reach: reachabilityOf(batchDir, rawScripts.map((r) => r.intentId)),
      }
    }
    rows.push({
      deck: deck.label,
      seed: authorSeedOf(deck.label, seedBase),
      planId: typeof planRaw?.planId === "string" ? planRaw.planId : null,
      skeletonLog,
      promptHasSection,
      sidecarExists: existsSync(`${planFile}.script-skeleton.json`),
      candidates,
      summary: await scriptSummaryOf(planFile),
      rawScripts,
      validate: validateReadingOf(await readFile(join(out, "validate", `${deck.label}.txt`), "utf-8").catch(() => undefined)),
      lint: skeletonLintOf(`${planFile}.drafts.jsonl`),
      batch,
    })
  }

  // ── 基础读数（三方对照的另一侧从既有 analysis.json 读）──
  const readBaseline = async (rel: string): Promise<{ exists: boolean; scriptTrees: number; trees: number; note: string }> => {
    const raw = asRecord(await readJsonIfExists(resolve(giRoot, rel)))
    if (raw === null) return { exists: false, scriptTrees: 0, trees: 0, note: "（基线 analysis.json 缺失）" }
    // 两种 analysis.json 形态：A/B 批 = `trees[]`（带 gen/arm）；探针批 = `rows[]`（model×deck）
    const trees = (Array.isArray(raw.trees) ? raw.trees : []) as Array<Record<string, unknown>>
    const probes = (Array.isArray(raw.rows) ? raw.rows : []) as Array<Record<string, unknown>>
    if (trees.length > 0) {
      // bare-on：ds 批的 on 臂 r0 三棵树
      if (rel.includes("option-seq-ab-20260930") && !rel.includes("qm")) {
        const on = trees.filter((t) => t.gen === "r0" && t.arm === "on" && t.exists !== false)
        return { exists: true, scriptTrees: on.filter((t) => Number(t.scriptIntents ?? 0) > 0).length, trees: on.length, note: "" }
      }
      const withScript = trees.filter((t) => t.exists !== false && Number(t.scriptIntents ?? 0) > 0)
      return { exists: true, scriptTrees: withScript.length, trees: trees.filter((t) => t.exists !== false).length, note: "" }
    }
    if (probes.length > 0) {
      return { exists: true, scriptTrees: probes.filter((t) => Number(t.scriptIntents ?? 0) > 0).length, trees: probes.length, note: "" }
    }
    return { exists: false, scriptTrees: 0, trees: 0, note: "（基线 analysis.json 无可识别结构）" }
  }
  const bareOn = await readBaseline(BARE_ON_ANALYSIS)
  const forced = await readBaseline(FORCED_ANALYSIS)

  // ── 采纳比对（逐字段）──
  const adoption = rows.map((r) => {
    const verdicts: Array<{ intentId: string; verdict: string; candidateId: string | null; basedOnRule: string | null; stepCountEqual: boolean; matchedSteps: number; entryIdentical: boolean; checkpointIdentical: boolean; policiesIdentical: boolean; droppedExtras: string[]; generalized: number }> = []
    for (const script of r.rawScripts) {
      let best = { id: null as string | null, rule: null as string | null, actionMatched: 0, countEq: false, entrySame: false, cpSame: false, policySame: false, ratio: 0, droppedExtras: [] as string[], generalized: 0 }
      for (const cand of r.candidates) {
        const countEq = cand.steps.length === script.steps.length
        let actionMatched = 0
        let cpAll = true
        let policyAll = true
        const dropped: string[] = []
        let generalized = 0
        script.steps.forEach((st, i) => {
          const cs = cand.steps[i]
          if (cs === undefined) return
          if (actionKey(st.then) === actionKey(cs.then)) {
            actionMatched++
            const extras = extraKeysOf(cs.then).filter((k) => (asRecord(st.then) ?? {})[k] === undefined)
            for (const x of extras) dropped.push(`step${i}.${x}`)
          } else if (actionFamilyKey(st.then) === actionFamilyKey(cs.then)
            && (identityKind(st.then) === "skill_type") !== (identityKind(cs.then) === "skill_type")) {
            // 泛化型改写：动作族相同，一侧具体 id 一侧 skill_type
            actionMatched++
            generalized++
            dropped.push(`step${i}.identity(${identityKind(cs.then)}→${identityKind(st.then)})`)
          }
          if (condSetKey(st.checkpoint) !== condSetKey(cs.checkpoint)) cpAll = false
          if ((st.on_step_miss ?? null) !== (cs.on_step_miss ?? null) || (st.on_checkpoint_fail ?? null) !== (cs.on_checkpoint_fail ?? null)) policyAll = false
        })
        const ratio = actionMatched / Math.max(script.steps.length, cand.steps.length, 1)
        if (ratio > best.ratio || (ratio === best.ratio && countEq && !best.countEq)) {
          best = {
            id: cand.id, rule: cand.basedOnRule, actionMatched, countEq,
            entrySame: condSetKey(cand.entry_when) === condSetKey(script.entry_when),
            cpSame: cpAll, policySame: policyAll, ratio, droppedExtras: dropped, generalized,
          }
        }
      }
      const isVerbatim = best.countEq && best.entrySame && best.cpSame && best.policySame && best.ratio >= 0.999 && best.generalized === 0
      const verdict = isVerbatim
        ? "verbatim"
        : best.ratio >= 0.5
          ? (best.generalized > 0 ? "derived-generalized" : "derived")
          : "self-authored"
      verdicts.push({
        intentId: script.intentId, verdict, candidateId: best.id, basedOnRule: best.rule,
        stepCountEqual: best.countEq, matchedSteps: best.actionMatched, entryIdentical: best.entrySame,
        checkpointIdentical: best.cpSame, policiesIdentical: best.policySame, droppedExtras: best.droppedExtras, generalized: best.generalized,
      })
    }
    return { deck: r.deck, verdicts }
  })

  await writeJson(join(out, "analysis.json"), {
    experiment: ctx.experiment,
    generatedAt: new Date().toISOString(),
    gameVersion: GAME_VERSION,
    engineCurrentVersion: CURRENT_VERSION,
    rows: rows.map((r) => ({
      deck: r.deck, seed: r.seed, planId: r.planId,
      skeletonDelivery: { logLine: r.skeletonLog, promptHasSection: r.promptHasSection, sidecarExists: r.sidecarExists, candidateCount: r.candidates.length },
      candidates: r.candidates.map((c) => ({ id: c.id, basedOnRule: c.basedOnRule, steps: c.steps.length, entry_when: c.entry_when })),
      intents: r.summary.intents, rules: r.summary.rules, scriptIntents: r.summary.scriptIntents, stepCounts: r.summary.stepCounts,
      policies: r.summary.policies, scripts: r.summary.scripts,
      validate: r.validate, lint: r.lint, batch: r.batch,
    })),
    adoption,
    baselines: { bareOn, forced },
  })

  // ── md ──
  const md: string[] = []
  const withScript = rows.filter((r) => r.summary.scriptIntents > 0)
  const legal = rows.filter((r) => r.summary.scriptIntents > 0 && r.validate?.ok === true)
  md.push(`# ${ctx.experiment} 机器读数（analysis.md）`, "")
  md.push(`- 生成于 ${new Date().toISOString()}；模型 ${MODEL_DS.name}=${MODEL_DS.model}；卡组 ${DECKS.map((d) => d.label).join("/")}；gameVersion=${GAME_VERSION}`)
  md.push(`- 处理 = P3 \`# Script skeleton\` 机械骨架段（\`--strategy-form v2\` + \`--option-sequences on\` 门控）${ctx.prefixFrom === undefined ? "；**无 \`--prompt-prefix\`、无 \`--anchor\`**" : " **+ \`--prompt-prefix\`（逐字复用 " + ctx.prefixFrom + "）**；无 \`--anchor\`"} `)
  md.push("")
  md.push("## 0. 骨架段投递核对（硬闸）", "")
  md.push("| 卡组 | `[script-skeleton]` 日志行 | prompt 含 `# Script skeleton` | 旁档 script-skeleton.json | 候选数 |")
  md.push("|---|---|---|---|---:|")
  for (const r of rows) {
    md.push(`| ${r.deck} | ${r.skeletonLog === "" ? "**缺失**" : r.skeletonLog} | ${r.promptHasSection ? "**有**" : "**无**"} | ${r.sidecarExists ? "有" : "无"} | ${r.candidates.length} |`)
  }
  md.push("")
  md.push("## 1. 采纳率（本批）", "")
  md.push(`- **含 script 的树：${withScript.length}/${rows.length}**；其中 validate OK：**${legal.length}/${rows.length}**`)
  md.push("")
  md.push("| 卡组 | planId | intents | rules | scriptIntents | 步数 | validate | #20a–d | lint ⑩(e) 入口自锁 | lint ⑩(f) checkpoint 空转 | 采纳比对 |")
  md.push("|---|---|---:|---:|---:|---|---|---|---:|---:|---|")
  const advOf = (deck: string): { verdicts: Array<{ intentId: string; verdict: string; candidateId: string | null; basedOnRule: string | null; stepCountEqual: boolean; matchedSteps: number; entryIdentical: boolean; checkpointIdentical: boolean; policiesIdentical: boolean; droppedExtras: string[]; generalized: number }> } | undefined => adoption.find((a) => a.deck === deck)
  for (const r of rows) {
    const a = advOf(r.deck)
    const v = r.validate
    const adoptTxt = a === undefined || a.verdicts.length === 0 ? "—"
      : a.verdicts.map((x) => `${x.intentId} → **${x.verdict}**${x.candidateId === null ? "" : `（候选 ${x.candidateId}/${x.basedOnRule}；动作身份命中 ${x.matchedSteps}/${x.stepCountEqual ? "全" : "?"}；entry 同=${x.entryIdentical}；checkpoint 集合同=${x.checkpointIdentical}；策略同=${x.policiesIdentical}${x.generalized > 0 ? `；泛化步 ${x.generalized}` : ""}${x.droppedExtras.length > 0 ? `；差异键 ${x.droppedExtras.join(",")}` : ""}）`}`).join("；")
    md.push(`| ${r.deck} | ${r.planId ?? "—"} | ${r.summary.intents} | ${r.summary.rules} | **${r.summary.scriptIntents}** | ${r.summary.stepCounts.length === 0 ? "—" : `[${r.summary.stepCounts.join(",")}]`} | ${v === null ? "未跑" : v.ok ? "OK" : "**INVALID**"} | ${v === null || Object.keys(v.w20).length === 0 ? "—" : Object.entries(v.w20).map(([k, n]) => `${k}×${n}`).join(" ")} | ${r.lint.entryLock.length} | ${r.lint.checkpointIdle.length} | ${adoptTxt} |`)
  }
  md.push("")
  md.push(`> lint ⑩(e)/(f) 取自作者侧 \`<out>.drafts.jsonl\` 中**最后一次通过校验的稿**（= 落盘稿）的 \`lintFindings\`，判据与 \`script-skeleton.ts\` 同源。`)
  md.push("")
  md.push("## 2. 可达性（含脚本的树 × 8 局批）", "")
  const scriptedRows = rows.filter((r) => r.batch !== null)
  if (scriptedRows.length === 0) {
    md.push("（没有含脚本的树 ⇒ 本读数空）", "")
  } else {
    md.push("对手 = ds 批 r0 同卡组 on 臂树（与探针批同对手同 seed 系）。`entries` = 该脚本意图在 trace 里被进入的决策点数；空转率 = checkpoint_fail /(checkpoint_fail + advance)。", "")
    md.push("| 卡组 | 胜-平-负 | coverage | fallback | 脚本键命中 | 脚本意图 entries（>0?） | advance | checkpoint_fail | step_miss | abort | exhausted | **空转率** |")
    md.push("|---|---|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|")
    for (const r of scriptedRows) {
      const b = r.batch!
      const ents = Object.entries(b.reach.intentEntries)
      const entTxt = ents.length === 0 ? "0（**从未进入**）" : ents.map(([k, v]) => `${k}=${v}`).join(" ")
      const adv = b.events.advance ?? 0
      const cpf = b.events.checkpoint_fail ?? 0
      const rate = adv + cpf === 0 ? "n/a" : `${((cpf / (adv + cpf)) * 100).toFixed(1)}%`
      md.push(`| ${r.deck} | ${b.summary.wins ?? 0}-${b.summary.draws ?? 0}-${b.summary.losses ?? 0} | ${fmtPct(b.summary.avgCoverage as number)} | ${fmtPct(b.summary.fallbackRate as number)} | ${b.scriptKeyHits} | ${entTxt} | ${adv} | ${cpf} | ${b.events.step_miss ?? 0} | ${b.events.abort ?? 0} | ${b.events.exhausted ?? 0} | ${rate} |`)
    }
    md.push("")
  }
  md.push("## 3. 三方对照", "")
  md.push("| 臂 | 处理 | 含 script 的树 | 来源 |")
  md.push("|---|---|---|---|")
  md.push(`| 裸 on | \`--option-sequences on\`，无骨架、无强制 | **${bareOn.scriptTrees}/${bareOn.trees}** | [\`../option-seq-ab-20260930/analysis.json\`](../option-seq-ab-20260930/analysis.json)（ds 批 r0 on 臂） |`)
  md.push(`| **${ctx.prefixFrom === undefined ? "骨架臂" : "叠加臂"}（本批）** | ${ctx.prefixFrom === undefined ? "裸 on + P3 \`# Script skeleton\` 段" : "裸 on + P3 \`# Script skeleton\` 段 **+ \`--prompt-prefix\` 硬要求**"} | **${withScript.length}/${rows.length}** | 本目录 |`)
  md.push(`| 强制臂 | 裸 on + \`--prompt-prefix\` 硬要求 + 手写 worked example | **${forced.scriptTrees}/${forced.trees}** | [\`../option-seq-probe-20260930/analysis.json\`](../option-seq-probe-20260930/analysis.json) |`)
  md.push("")
  const errs = (await readJsonIfExists(join(out, "failures.json"))) as unknown[] | undefined
  md.push("## 4. 失败 / 降级", "")
  md.push((errs ?? []).length === 0 ? "- 失败单元：无" : `- 失败单元：${(errs ?? []).length}（详见 failures.json）`)
  md.push("")
  await writeFile(join(out, "analysis.md"), `${md.join("\n")}\n`, "utf-8")

  console.log(`[report] 骨架段投递：日志行 ${rows.filter((r) => r.skeletonLog !== "").length}/${rows.length}，prompt 段 ${rows.filter((r) => r.promptHasSection).length}/${rows.length}，旁档 ${rows.filter((r) => r.sidecarExists).length}/${rows.length}`)
  const allValid = rows.filter((r) => r.validate?.ok === true).length
  console.log(`[report] 含 script 的树 ${withScript.length}/${rows.length}（其中 validate OK ${legal.length}）；validate OK 全体 ${allValid}/${rows.length}；三方对照 裸on=${bareOn.scriptTrees}/${bareOn.trees} · 骨架=${withScript.length}/${rows.length} · 强制=${forced.scriptTrees}/${forced.trees}`)
  console.log(`[report] 已写 ${out}/analysis.json + analysis.md`)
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
          const norm2 = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm2(here) === norm2(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[option-seq-skeleton] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
