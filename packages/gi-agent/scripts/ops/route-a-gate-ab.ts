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
 * route-a-gate-ab — **路线 A（门控搜索 / gated search）P0 的零 LLM 验证实验**。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/route-a-gate-ab.ts --out output/route-a-gate-ab-20260930 \
 *     [--dry-run] [--smoke] [--only-stage gated|control|report] [--games N]
 *
 * ── 设计（全程不调 LLM，复用既有决策树）──────────────────────────────────
 * - 被测树 = ds 批 r2 的 off 臂成熟树三棵（`plans/r2/<deck>.off.json`；缺失则按 r1→r0→on 臂
 *   回退并注明）；每卡组一个对照单元：
 *   `planFile` = 该树 + **`searchGate` 开**（P0 口径：lethal_line/under_threat/tree_fallback 开、
 *   end_decision 关；ISMCTS K=8 / N=64 / 250ms；seed 20260990）；
 *   `opponent` = **同一棵树的镜像**（`{"type":"mirror"}` + opponentDeckCode）——门控**只装主计划
 *   侧**（`batch-runner.ts` 只把 `searchGate` 传进主计划侧的 `PlanPlayerIO`）⇒ 对手侧恒为纯树，
 *   天然对照。`games 16`（alternateFirstPlayer ⇒ 双向 32 局/卡组）、`concurrency 4`、
 *   `--allow-opponent-mismatch`。
 * - **对照臂**：同 config 去掉 `searchGate`（核心侧已证两臂 trace 除 `search` 键外逐字节一致）
 *   ⇒ 只需 games=2 的 **mini 对照**做"零漂移"实证（同 seed ⇒ 前两局与门控臂逐条目可比）。
 *
 * ── 读数（预注册）────────────────────────────────────────────────────────
 * 1. **强度**：门控侧（side 0）vs 纯树镜像（side 1）——按卡组与池化报 ΔWR + Wilson CI；
 *    **噪声声明**：16 局/方向 ≪ MDE80=14.6pp 所需的 176 局/方向，只报方向与量级；
 * 2. **门控行为**：触发率（逐触发器）、`agreedWithTree` 分歧率、`elapsedMs` 分布与搜索墙钟开销、
 *    `dets` 截断率（dets<8 = 时间预算触顶，破坏确定性）；附 `topQ` / `visits` 分布（叶值质量）；
 * 3. **零漂移实证**：门控臂 vs mini 对照臂的前缀逐条目比对（剥掉 `search` 键后应逐字节相同，
 *    直到第一个搜索接管的决策点）；
 * 4. **质量抽查**：抽 5 个 `agreedWithTree:false` 的决策点，落局面摘要供人读。
 *
 * ── 纪律 ────────────────────────────────────────────────────────────────
 * 只动 scripts/ops/ 与 output/（**不碰 src/ 与 prompts/**）；冒烟先行；REPORT.md 增量写；
 * PROGRESS.md / failures.json 照旧；子进程走 shell-free spawn（沿用同族脚本通道）。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { createSerializedSaver, runPool } from "./async-pool.js"
import { asRecord, fmtMs, fmtPct, planIdOf, readJsonIfExists, spawnGnxAsync, tail, writeJson } from "./option-seq-probe.js"

// ── 预注册常量 ───────────────────────────────────────────────────────────

interface DeckSpec {
  label: string
  code: string
}

const DECKS: readonly DeckSpec[] = [
  { label: "d0", code: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA" },
  { label: "d1", code: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA" },
  { label: "d7", code: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA" },
]

/** 被测树候选（按优先级；第一个存在的胜出，回退情况记入 config.json 与报告） */
const TREE_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  d0: ["output/option-seq-ab-20260930/plans/r2/d0.off.json", "output/option-seq-ab-20260930/plans/r1/d0.off.json", "output/option-seq-ab-20260930/plans/r0/d0.off.json", "output/option-seq-ab-20260930/plans/r2/d0.on.json"],
  d1: ["output/option-seq-ab-20260930/plans/r2/d1.off.json", "output/option-seq-ab-20260930/plans/r1/d1.off.json", "output/option-seq-ab-20260930/plans/r0/d1.off.json", "output/option-seq-ab-20260930/plans/r2/d1.on.json"],
  d7: ["output/option-seq-ab-20260930/plans/r2/d7.off.json", "output/option-seq-ab-20260930/plans/r1/d7.off.json", "output/option-seq-ab-20260930/plans/r0/d7.off.json", "output/option-seq-ab-20260930/plans/r2/d7.on.json"],
}

const GAME_VERSION = "v6.6.0"
/** P0 口径的门控配置（设计文档 §9；逐字照预注册）——CLI 可覆盖预算/触发面/seed（P1 复跑用） */
const DEFAULT_TRIGGERS: Readonly<Record<string, boolean>> = { lethal_line: true, under_threat: true, tree_fallback: true, end_decision: false }
const ALL_TRIGGERS = ["lethal_line", "under_threat", "tree_fallback", "end_decision"] as const
/** 运行期生效的门控配置（main 里按 CLI 覆盖后写入 config.json / 批 config） */
let SEARCH_GATE: {
  enabled: boolean
  triggers: Record<string, boolean>
  ismcts: { determinizations: number; simulations: number; timeBudgetMs: number }
  seed: number
} = {
  enabled: true,
  triggers: { ...DEFAULT_TRIGGERS },
  ismcts: { determinizations: 8, simulations: 64, timeBudgetMs: 250 },
  seed: 20260990,
}

const GATED_GAMES = 16
const SMOKE_GAMES = 2
const CONTROL_GAMES = 2
/** 证据批 seedBase（两臂同值 ⇒ 前 N 局逐局同种子，可做零漂移比对） */
const BATCH_SEED_BASE = 20261990

const BATCH_TIMEOUT_MS = 3 * 60 * 60 * 1000

// ── state / journal ──────────────────────────────────────────────────────

interface JournalEntry { key: string; stage: string; status: "done" | "failed" | "skipped"; ms: number; artifact: string | null; note?: string; at: string }
interface RaState {
  startedAt: string
  done: Record<string, true>
  journal: JournalEntry[]
  failures: Array<{ key: string; stage: string; error: string; at: string }>
}

async function loadState(path: string): Promise<RaState> {
  const raw = await readJsonIfExists(path)
  if (typeof raw !== "object" || raw === null) return { startedAt: new Date().toISOString(), done: {}, journal: [], failures: [] }
  const s = raw as Partial<RaState>
  return { startedAt: s.startedAt ?? new Date().toISOString(), done: s.done ?? {}, journal: s.journal ?? [], failures: s.failures ?? [] }
}

function renderProgress(state: RaState, out: string, experiment: string): string {
  const rel = (p: string | null): string => (p === null ? "—" : p.startsWith(out) ? p.slice(out.length + 1).replace(/\\/g, "/") : p.replace(/\\/g, "/"))
  const lines: string[] = []
  lines.push(`# ${experiment} 进度账`, "")
  lines.push("实验：**路线 A（门控搜索）P0 零 LLM 验证**——`searchGate` 开的主计划侧 vs 同一棵树的纯树镜像")
  lines.push("")
  lines.push(`- 编排：\`scripts/ops/route-a-gate-ab.ts\`（幂等续跑；shell-free spawn；**不调 LLM**）`)
  lines.push(`- 门控：enabled=${SEARCH_GATE.enabled} triggers=${JSON.stringify(SEARCH_GATE.triggers)} ismcts=${JSON.stringify(SEARCH_GATE.ismcts)} seed=${SEARCH_GATE.seed}`)
  lines.push(`- 局数：门控臂 ${GATED_GAMES} 局/卡组 · mini 对照 ${CONTROL_GAMES} 局/卡组（--control-games 可覆盖） · seedBase=${BATCH_SEED_BASE}`)
  lines.push(`- 启动 ${state.startedAt}；done ${state.journal.filter((j) => j.status === "done").length}，failed ${state.journal.filter((j) => j.status === "failed").length}`)
  lines.push("")
  lines.push("## 单元台账", "")
  lines.push("| 状态 | 阶段 | key | 耗时 | 产物 | 备注 |")
  lines.push("|---|---|---|---:|---|---|")
  for (const j of state.journal) lines.push(`| ${j.status} | ${j.stage} | \`${j.key}\` | ${fmtMs(j.ms)} | ${rel(j.artifact)} | ${(j.note ?? "").replace(/\|/g, "/")} |`)
  if (state.failures.length > 0) {
    lines.push("", "## 失败清单", "")
    for (const f of state.failures) lines.push(`- [${f.stage}] \`${f.key}\`：${f.error.split("\n")[0]}`)
  }
  lines.push("")
  return lines.join("\n")
}

// ── 主流程 ───────────────────────────────────────────────────────────────

const STAGE_IDS = ["gated", "control", "report"] as const
type StageId = (typeof STAGE_IDS)[number]
const USAGE = "usage: route-a-gate-ab --out <dir> [--experiment <name>] [--time-budget <ms>] [--triggers a,b,c] [--seed N] [--games N] [--control-games N] [--dry-run] [--smoke] [--only-stage gated|control|report]"

async function main(): Promise<void> {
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
  const gatedGames = Math.max(1, Number(get("games") ?? String(GATED_GAMES)) || GATED_GAMES)
  const experiment = get("experiment") ?? "route-a-gate-ab-20260930"
  // ── P1 复跑的三处 config 级覆盖（默认 = P0 口径）──
  const timeBudgetMs = Math.max(1, Number(get("time-budget") ?? String(SEARCH_GATE.ismcts.timeBudgetMs)) || SEARCH_GATE.ismcts.timeBudgetMs)
  const seed = Number(get("seed") ?? String(SEARCH_GATE.seed)) || SEARCH_GATE.seed
  const triggerArg = get("triggers")
  const triggers: Record<string, boolean> = triggerArg === undefined
    ? { ...DEFAULT_TRIGGERS }
    : Object.fromEntries(ALL_TRIGGERS.map((k) => [k, triggerArg.split(",").map((x) => x.trim()).includes(k)]))
  if (triggerArg !== undefined) {
    const bad = triggerArg.split(",").map((x) => x.trim()).filter((x) => x !== "" && !(ALL_TRIGGERS as readonly string[]).includes(x))
    if (bad.length > 0) { console.error(`--triggers 含未知触发器：${bad.join(", ")}（可选 ${ALL_TRIGGERS.join(",")}）`); process.exit(1) }
  }
  SEARCH_GATE = { enabled: true, triggers, ismcts: { determinizations: 8, simulations: 64, timeBudgetMs }, seed }
  /** 门控臂目录名（预算档位用不同 arm 名并列，如 gate3s / gate5s） */
  const armName = get("arm") ?? "gate"
  /** 主口径臂（强度/门控行为表以它为准） */
  const primaryArm = get("primary-arm") ?? armName
  /** mini 对照臂局数（缺省 2；补跑 16 局正式对照用 `--control-games 16`） */
  const controlGames = Math.max(1, Number(get("control-games") ?? String(CONTROL_GAMES)) || CONTROL_GAMES)

  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const out = resolve(giRoot, outRaw)
  const gnxPath = resolve(giRoot, "..", "config", "bin", "gnx.mjs")

  // 被测树解析（按优先级回退；记录实际选中项）
  const treeOf: Record<string, { path: string; rel: string; fellBack: boolean }> = {}
  for (const d of DECKS) {
    const cands = TREE_CANDIDATES[d.label] ?? []
    const hit = cands.find((c) => existsSync(resolve(giRoot, c)))
    if (hit === undefined) { console.error(`卡组 ${d.label} 无可用被测树（候选：${cands.join(", ")}）`); process.exit(1) }
    treeOf[d.label] = { path: resolve(giRoot, hit), rel: hit, fellBack: hit !== cands[0] }
  }

  const batchDirOf = (arm: string, deck: string): string => join(out, "batches", arm, deck)
  const configPathOf = (name: string): string => join(out, "configs", `${name}.json`)

  console.log(`route-a-gate-ab[${experiment}]：decks=${DECKS.map((d) => d.label).join(",")}，门控臂 ${gatedGames} 局/卡组（镜像对手），mini 对照 ${controlGames} 局/卡组，`
    + `searchGate=${JSON.stringify(SEARCH_GATE)}，out=${out}${dryRun ? "（dry-run）" : ""}${smoke ? "（smoke）" : ""}${onlyStage !== undefined ? `（only-stage=${onlyStage}）` : ""}`)
  for (const d of DECKS) console.log(`  树 ${d.label}：${treeOf[d.label]!.rel}${treeOf[d.label]!.fellBack ? "（**回退**：首选 r2/off 不存在）" : ""}`)

  if (dryRun) {
    console.log("\n[dry-run] 计划任务清单（不执行、不写盘）：")
    for (const d of DECKS) {
      console.log(`  - gate|${d.label}：${gatedGames} 局（对手=mirror，opponentDeckCode=${d.label}）→ ${batchDirOf("gate", d.label)}/summary.json`)
      console.log(`  - control|${d.label}：${controlGames} 局（无 searchGate；零漂移比对用）→ ${batchDirOf("control", d.label)}/summary.json`)
    }
    console.log("  - report：恒跑（强度 / 门控行为 / 零漂移 / 质量抽查 → analysis.json + analysis.md）")
    return
  }

  await mkdir(out, { recursive: true })
  const statePath = join(out, "state.json")
  const progressPath = join(out, "PROGRESS.md")
  const failuresPath = join(out, "failures.json")
  const state = await loadState(statePath)
  const saveSerialized = createSerializedSaver(async () => {
    await writeJson(statePath, state)
    await writeFile(progressPath, renderProgress(state, out, experiment), "utf-8")
    await writeJson(failuresPath, state.failures)
  })
  const log = (e: JournalEntry): void => { state.journal.push(e); console.log(`  [${e.status}] ${e.key}（${fmtMs(e.ms)}${e.note !== undefined ? `；${e.note}` : ""}）`) }
  const markDone = async (key: string, stage: string, startedAt: number, artifact: string | null, note?: string): Promise<void> => {
    state.done[key] = true
    log({ key, stage, status: "done", ms: Date.now() - startedAt, artifact, at: new Date().toISOString(), ...(note !== undefined ? { note } : {}) })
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

  await writeJson(join(out, "config.json"), {
    experiment,
    purpose: "路线 A（门控搜索 / gated search）P0 零 LLM 验证：searchGate 开的主计划侧 vs 同一棵树的纯树镜像",
    zeroLlm: true,
    gameVersion: GAME_VERSION,
    engineCurrentVersion: CURRENT_VERSION,
    trees: Object.fromEntries(DECKS.map((d) => [d.label, { file: treeOf[d.label]!.rel, fellBack: treeOf[d.label]!.fellBack }])),
    searchGate: SEARCH_GATE,
    controlArm: "同 config 去掉 searchGate（核心侧已证两臂 trace 除 search 键外逐字节一致）",
    gatedGamesPerDeck: gatedGames,
    controlGamesPerDeck: controlGames,
    batchSeedBase: BATCH_SEED_BASE,
    opponent: "mirror（同一棵树）+ opponentDeckCode = 该卡组码；门控只装主计划侧 ⇒ 对手侧恒为纯树",
    allowOpponentMismatch: true,
    generatedAt: new Date().toISOString(),
  })

  /** 跑一个批（arm = gate | control | smoke） */
  const runBatchUnit = async (arm: string, deck: DeckSpec, games: number, withGate: boolean): Promise<boolean> => {
    const key = `${arm}|${deck.label}`
    const outDir = batchDirOf(arm, deck.label)
    if (existsSync(join(outDir, "summary.json"))) {
      if (state.done[key] !== true) await markDone(key, arm, Date.now(), join(outDir, "summary.json"), "产物已存在（续跑复用）")
      return true
    }
    const tree = treeOf[deck.label]!
    const cfg: Record<string, unknown> = {
      planFile: tree.path,
      opponent: { type: "mirror" },
      opponentDeckCode: deck.code,
      games,
      seedBase: BATCH_SEED_BASE,
      alternateFirstPlayer: true,
      concurrency: 4,
      gameVersion: GAME_VERSION,
      traceSignatures: "lean",
      outDir: outDir.replace(/\\/g, "/"),
      ...(withGate ? { searchGate: SEARCH_GATE } : {}),
    }
    const cfgPath = configPathOf(`${arm}-${deck.label}`)
    await writeJson(cfgPath, cfg)
    const startedAt = Date.now()
    console.log(`[${arm}] ${key}：${games} 局，对手=mirror(${deck.label})，searchGate=${withGate ? "开" : "关"}，seedBase=${BATCH_SEED_BASE}`)
    const r = await spawnGnxAsync(gnxPath, "src/runtime/plan-oneshot/cli/run-plan-batch.ts", [cfgPath, "--allow-opponent-mismatch"], { cwd: giRoot, timeoutMs: BATCH_TIMEOUT_MS })
    if (!r.ok || !existsSync(join(outDir, "summary.json"))) {
      await recordFailure(key, arm, tail(r.ok ? `${r.output}\n（退出码 0 但缺 summary.json）` : r.output, 12), startedAt)
      return false
    }
    await markDone(key, arm, startedAt, join(outDir, "summary.json"), `${games} 局`)
    return true
  }

  const smokeDeck = DECKS[0]!
  if (smoke) {
    console.log(`\n[smoke] 门控臂 ${smokeDeck.label}，${SMOKE_GAMES} 局（确认 search 键出现 + summary 正常）`)
    const ok = await runBatchUnit("smoke", smokeDeck, SMOKE_GAMES, true)
    if (!ok) { console.error("[smoke] FAIL：批失败——停止"); process.exit(1) }
    const dir = batchDirOf("smoke", smokeDeck.label)
    const games = readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort()
    let searchPoints = 0
    let entries = 0
    const gates: Record<string, number> = {}
    for (const g of games) {
      const trace = asRecord(JSON.parse(readFileSync(join(dir, g, "plan_trace.json"), "utf-8")))
      for (const e of (Array.isArray(trace?.entries) ? trace!.entries : []) as unknown[]) {
        entries++
        const s = asRecord(asRecord(e)?.search)
        if (s === null) continue
        searchPoints++
        for (const gname of (Array.isArray(s.gate) ? s.gate : []) as unknown[]) gates[String(gname)] = (gates[String(gname)] ?? 0) + 1
      }
    }
    console.log(`[smoke] 决策点 ${entries} 个，其中 search 接管 ${searchPoints} 个；触发器分布 ${JSON.stringify(gates)}`)
    if (searchPoints === 0) { console.error("[smoke] FAIL：trace 里没有 search 键 ⇒ 门控未生效（或本局未触发）——停止，先查接线"); process.exit(1) }
    console.log("[smoke] PASS：search 键已出现")
    return
  }

  if (stageEnabled("gated")) {
    console.log("\n══ stage gated（门控臂，镜像对手）══")
    for (const d of DECKS) await runBatchUnit(armName, d, gatedGames, true)
  }
  if (stageEnabled("control")) {
    console.log("\n══ stage control（mini 对照臂：无 searchGate）══")
    for (const d of DECKS) await runBatchUnit("control", d, controlGames, false)
  }
  if (stageEnabled("report")) {
    console.log("\n══ stage report（离线读数）══")
    await buildAnalysis({ out, giRoot, experiment, primaryArm })
  }

  console.log(`\n完成：${out}/PROGRESS.md（done=${Object.keys(state.done).length}，失败 ${state.failures.length}）`)
  if (state.failures.length > 0) for (const f of state.failures) console.error(`  - [${f.stage}] ${f.key}：${f.error.split("\n")[0]}`)
}

// ── 分析（零 LLM）────────────────────────────────────────────────────────

interface SearchPoint {
  game: string
  seq: number
  round: number
  turn: number
  method: string
  candidateCount: number | null
  gate: string[]
  agreedWithTree: boolean
  dets: number
  elapsedMs: number
  topQ: number
  visits: number[]
  chosen: unknown
  matchedRule: unknown
  stateLogIndex: number | null
}

function wilson95(k: number, n: number): { low: number; high: number } | null {
  if (!Number.isFinite(k) || !Number.isFinite(n) || n <= 0) return null
  const z = 1.959963984540054
  const phat = k / n
  const denom = 1 + (z * z) / n
  const center = (phat + (z * z) / (2 * n)) / denom
  const half = (z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n))) / denom
  return { low: Math.max(0, center - half), high: Math.min(1, center + half) }
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))
  return sorted[idx]!
}

/** 读一个批：summary + 主计划侧 trace 的全部 search 决策点 */
function readBatch(dir: string): { summary: Record<string, unknown> | null; points: SearchPoint[]; entries: number; games: number; traceFiles: string[] } {
  const summary = existsSync(join(dir, "summary.json")) ? (JSON.parse(readFileSync(join(dir, "summary.json"), "utf-8")) as Record<string, unknown>) : null
  const points: SearchPoint[] = []
  let entries = 0
  const games = existsSync(dir) ? readdirSync(dir).filter((n) => /^game-\d+$/.test(n)).sort() : []
  const traceFiles: string[] = []
  for (const g of games) {
    const tf = join(dir, g, "plan_trace.json")
    if (!existsSync(tf)) continue
    traceFiles.push(tf)
    const trace = asRecord(JSON.parse(readFileSync(tf, "utf-8")))
    for (const e of (Array.isArray(trace?.entries) ? trace!.entries : []) as unknown[]) {
      entries++
      const rec = asRecord(e)
      const s = asRecord(rec?.search)
      if (s === null) continue
      points.push({
        game: g,
        seq: Number(rec?.seq ?? -1),
        round: Number(rec?.round ?? -1),
        turn: Number(rec?.turn ?? -1),
        method: String(rec?.method ?? "?"),
        candidateCount: typeof rec?.candidateCount === "number" ? rec.candidateCount : null,
        gate: (Array.isArray(s.gate) ? s.gate : []).map(String),
        agreedWithTree: s.agreedWithTree === true,
        dets: Number(s.dets ?? -1),
        elapsedMs: Number(s.elapsedMs ?? -1),
        topQ: Number(s.topQ ?? -1),
        visits: (Array.isArray(s.visits) ? s.visits : []).map(Number),
        chosen: rec?.chosen,
        matchedRule: rec?.matchedRule ?? null,
        stateLogIndex: typeof rec?.stateLogIndex === "number" ? rec.stateLogIndex : null,
      })
    }
  }
  return { summary, points, entries, games: games.length, traceFiles }
}

/** 剥掉 `search` 键后的条目 JSON（零漂移比对用） */
function entryWithoutSearch(entry: unknown): string {
  const rec = asRecord(entry) ?? {}
  const { search: _search, ...rest } = rec
  return JSON.stringify(rest)
}

async function buildAnalysis(ctx: { out: string; giRoot: string; experiment: string; primaryArm: string }): Promise<void> {
  const { out, giRoot, primaryArm } = ctx
  const batchDirOf = (arm: string, deck: string): string => join(out, "batches", arm, deck)
  const gate = new Map<string, ReturnType<typeof readBatch>>()
  const control = new Map<string, ReturnType<typeof readBatch>>()
  for (const d of DECKS) {
    if (existsSync(batchDirOf(primaryArm, d.label))) gate.set(d.label, readBatch(batchDirOf(primaryArm, d.label)))
    if (existsSync(batchDirOf("control", d.label))) control.set(d.label, readBatch(batchDirOf("control", d.label)))
  }

  // ── 预算档位（同一批里并列的多个门控臂目录，如 gate3s / gate5s）──
  const armDirs = existsSync(join(out, "batches")) ? readdirSync(join(out, "batches")).filter((n) => n !== "control" && n !== "smoke").sort() : []
  const budgetTiers = armDirs.map((arm) => {
    const perDeck = DECKS.map((d) => readBatch(batchDirOf(arm, d.label))).filter((b) => b.summary !== null || b.points.length > 0)
    const pts = perDeck.flatMap((b) => b.points)
    const multi = pts.filter((p) => (p.candidateCount ?? 0) >= 2)
    const detsAll = pts.map((p) => p.dets)
    const detsMulti = multi.map((p) => p.dets)
    const el = pts.map((p) => p.elapsedMs).sort((a, b) => a - b)
    const tq = pts.map((p) => p.topQ)
    const wins = perDeck.reduce((a, b) => a + Number(b.summary?.wins ?? 0), 0)
    const losses = perDeck.reduce((a, b) => a + Number(b.summary?.losses ?? 0), 0)
    const draws = perDeck.reduce((a, b) => a + Number(b.summary?.draws ?? 0), 0)
    const entries = perDeck.reduce((a, b) => a + b.entries, 0)
    return {
      arm,
      games: wins + losses + draws,
      wins, losses, draws,
      deltaWR: wins + losses > 0 ? (wins - losses) / (wins + losses) : null,
      triggerRate: entries > 0 ? pts.length / entries : null,
      searchPoints: pts.length,
      singleCandidatePoints: pts.length - multi.length,
      multiCandidatePoints: multi.length,
      detsAllMean: detsAll.length > 0 ? detsAll.reduce((a, b) => a + b, 0) / detsAll.length : null,
      detsMultiMean: detsMulti.length > 0 ? detsMulti.reduce((a, b) => a + b, 0) / detsMulti.length : null,
      truncationAll: detsAll.filter((x) => x < 8).length,
      truncationMulti: detsMulti.filter((x) => x < 8).length,
      elapsedMeanMs: el.length > 0 ? el.reduce((a, b) => a + b, 0) / el.length : null,
      topQMean: tq.length > 0 ? tq.reduce((a, b) => a + b, 0) / tq.length : null,
    }
  })

  // ── 读数 1：强度 ──
  interface Strength { deck: string; games: number; wins: number; losses: number; draws: number; decisive: number; winRate: number | null; deltaWR: number | null; ci: { lowPp: number; highPp: number } | null }
  const strengths: Strength[] = []
  for (const d of DECKS) {
    const b = gate.get(d.label)
    if (b === undefined || b.summary === null) { strengths.push({ deck: d.label, games: 0, wins: 0, losses: 0, draws: 0, decisive: 0, winRate: null, deltaWR: null, ci: null }); continue }
    const wins = Number(b.summary.wins ?? 0)
    const losses = Number(b.summary.losses ?? 0)
    const draws = Number(b.summary.draws ?? 0)
    const decisive = wins + losses
    const ci = wilson95(wins, decisive)
    strengths.push({
      deck: d.label, games: Number(b.summary.games ?? wins + losses + draws), wins, losses, draws, decisive,
      winRate: Number(b.summary.winRate ?? (wins + 0.5 * draws) / Math.max(1, wins + losses + draws)),
      deltaWR: decisive > 0 ? (wins - losses) / decisive : null,
      ci: ci === null ? null : { lowPp: (2 * ci.low - 1) * 100, highPp: (2 * ci.high - 1) * 100 },
    })
  }
  const pooled = strengths.reduce((a, s) => ({ wins: a.wins + s.wins, losses: a.losses + s.losses, draws: a.draws + s.draws, games: a.games + s.games }), { wins: 0, losses: 0, draws: 0, games: 0 })
  const pooledDecisive = pooled.wins + pooled.losses
  const pooledCi = wilson95(pooled.wins, pooledDecisive)
  const pooledStrength = {
    ...pooled,
    winRate: (pooled.wins + 0.5 * pooled.draws) / Math.max(1, pooled.games),
    deltaWR: pooledDecisive > 0 ? (pooled.wins - pooled.losses) / pooledDecisive : null,
    ci: pooledCi === null ? null : { lowPp: (2 * pooledCi.low - 1) * 100, highPp: (2 * pooledCi.high - 1) * 100 },
  }

  // ── 读数 2：门控行为 ──
  const allPoints: SearchPoint[] = []
  const deckOfPoint = new Map<SearchPoint, string>()
  for (const d of DECKS) for (const p of gate.get(d.label)?.points ?? []) { allPoints.push(p); deckOfPoint.set(p, d.label) }
  const planOfDeck = new Map<string, Record<string, unknown> | null>()
  for (const d of DECKS) planOfDeck.set(d.label, asRecord(await readJsonIfExists(resolve(giRoot, (TREE_CANDIDATES[d.label] ?? [])[0]!))))
  const triggerCount: Record<string, number> = {}
  for (const p of allPoints) for (const gname of p.gate) triggerCount[gname] = (triggerCount[gname] ?? 0) + 1
  const agree = allPoints.filter((p) => p.agreedWithTree).length
  const dis = allPoints.length - agree
  const elapsed = allPoints.map((p) => p.elapsedMs).filter((x) => x >= 0).sort((a, b) => a - b)
  const dets = allPoints.map((p) => p.dets).filter((x) => x >= 0)
  const truncated = dets.filter((x) => x < 8).length
  const topQs = allPoints.map((p) => p.topQ).filter((x) => x >= 0).sort((a, b) => a - b)
  const totalEntries = DECKS.reduce((a, d) => a + (gate.get(d.label)?.entries ?? 0), 0)
  /** visits 均匀度：最大访问占比（越接近 1/K 越均匀） */
  const maxVisitShare = allPoints.map((p) => {
    const sum = p.visits.reduce((a, b) => a + b, 0)
    return sum > 0 ? Math.max(...p.visits) / sum : null
  }).filter((x): x is number => x !== null)
  const multiPoints = allPoints.filter((p) => (p.candidateCount ?? 0) >= 2)
  const gateBehavior = {
    searchPoints: allPoints.length,
    singleCandidatePoints: allPoints.length - multiPoints.length,
    multiCandidatePoints: multiPoints.length,
    detsMulti: {
      n: multiPoints.length,
      mean: multiPoints.length > 0 ? multiPoints.reduce((a, p) => a + p.dets, 0) / multiPoints.length : null,
      truncatedBelow8: multiPoints.filter((p) => p.dets < 8).length,
      truncationRate: multiPoints.length > 0 ? multiPoints.filter((p) => p.dets < 8).length / multiPoints.length : null,
    },
    totalDecisionPoints: totalEntries,
    triggerRate: totalEntries > 0 ? allPoints.length / totalEntries : null,
    triggerCount,
    agreedWithTree: agree,
    disagreedWithTree: dis,
    disagreeRate: allPoints.length > 0 ? dis / allPoints.length : null,
    elapsedMs: {
      n: elapsed.length,
      mean: elapsed.length > 0 ? elapsed.reduce((a, b) => a + b, 0) / elapsed.length : null,
      p50: quantile(elapsed, 0.5),
      p90: quantile(elapsed, 0.9),
      max: elapsed.length > 0 ? elapsed[elapsed.length - 1] : null,
      totalMs: elapsed.reduce((a, b) => a + b, 0),
    },
    dets: {
      n: dets.length,
      mean: dets.length > 0 ? dets.reduce((a, b) => a + b, 0) / dets.length : null,
      truncatedBelow8: truncated,
      truncationRate: dets.length > 0 ? truncated / dets.length : null,
    },
    topQ: { n: topQs.length, mean: topQs.length > 0 ? topQs.reduce((a, b) => a + b, 0) / topQs.length : null, p50: quantile(topQs, 0.5), min: topQs[0] ?? null, max: topQs.length > 0 ? topQs[topQs.length - 1] : null },
    maxVisitShare: { n: maxVisitShare.length, mean: maxVisitShare.length > 0 ? maxVisitShare.reduce((a, b) => a + b, 0) / maxVisitShare.length : null, p50: quantile([...maxVisitShare].sort((a, b) => a - b), 0.5) },
  }

  // ── 读数 3：零漂移实证（门控臂 vs mini 对照臂的前缀比对）──
  interface DriftCheck { deck: string; gamesCompared: number; prefixEntries: number; prefixIdentical: boolean; firstDivergence: string | null }
  const driftChecks: DriftCheck[] = []
  for (const d of DECKS) {
    const g = gate.get(d.label)
    const c = control.get(d.label)
    if (g === undefined || c === undefined) continue
    let compared = 0
    let prefixEntries = 0
    let identical = true
    let firstDivergence: string | null = null
    for (let i = 0; i < Math.min(g.games, c.games); i++) {
      const gt = asRecord(JSON.parse(readFileSync(g.traceFiles[i]!, "utf-8")))
      const ct = asRecord(JSON.parse(readFileSync(c.traceFiles[i]!, "utf-8")))
      const ge = (Array.isArray(gt?.entries) ? gt!.entries : []) as unknown[]
      const ce = (Array.isArray(ct?.entries) ? ct!.entries : []) as unknown[]
      compared++
      const n = Math.min(ge.length, ce.length)
      for (let k = 0; k < n; k++) {
        const gs = asRecord(asRecord(ge[k])?.search)
        if (gs !== null) break // 搜索接管点之后不再比对（动作已分叉）
        if (entryWithoutSearch(ge[k]) !== entryWithoutSearch(ce[k])) {
          identical = false
          if (firstDivergence === null) firstDivergence = `${d.label}/${i + 1}/seq${String(asRecord(ge[k])?.seq ?? k)}`
          break
        }
        prefixEntries++
      }
    }
    driftChecks.push({ deck: d.label, gamesCompared: compared, prefixEntries, prefixIdentical: identical, firstDivergence })
  }

  // ── 读数 4：质量抽查（5 个分歧点）──
  const disagreements = allPoints.filter((p) => !p.agreedWithTree)
  const sampleIdx = [0, Math.floor(disagreements.length * 0.25), Math.floor(disagreements.length * 0.5), Math.floor(disagreements.length * 0.75), disagreements.length - 1]
  const sample = [...new Set(sampleIdx.filter((i) => i >= 0 && i < disagreements.length))].slice(0, 5).map((i) => {
    const p = disagreements[i]!
    const visitsSum = p.visits.reduce((a, b) => a + b, 0)
    return {
      ...p,
      visitsShare: visitsSum > 0 ? p.visits.map((v) => Number((v / visitsSum).toFixed(3))) : [],
      // 局面摘要：从同局 state log 取该决策点前后的公开读数（active / hp / 骰子 / 手牌数）
      context: stateSummaryOf(batchDirOf(primaryArm, deckOfPoint.get(p) ?? "d0"), p),
      treeIntent: treeIntentOf(planOfDeck.get(deckOfPoint.get(p) ?? "d0") ?? null, p.matchedRule),
    }
  })

  await writeJson(join(out, "analysis.json"), {
    experiment: ctx.experiment,
    generatedAt: new Date().toISOString(),
    gameVersion: GAME_VERSION,
    searchGate: SEARCH_GATE,
    strengths, pooledStrength, gateBehavior, budgetTiers, driftChecks, sample,
    noiseDisclaimer: `门控臂每卡组 ${GATED_GAMES} 局（双向 ${GATED_GAMES * 2} 局），远低于 output/protocol-v3-calibration-20260918/REPORT.md 的 MDE80=14.6pp（ΔWR）所需 176 局/方向 ⇒ 只报方向与量级，不报显著性。`,
  })

  // ── md ──
  const md: string[] = []
  md.push(`# ${ctx.experiment} 机器读数（analysis.md）`, "")
  md.push(`- 生成于 ${new Date().toISOString()}；**零 LLM**（复用 ds 批 r2/off 三棵成熟树）`)
  md.push(`- 门控：enabled=${SEARCH_GATE.enabled}，triggers=${JSON.stringify(SEARCH_GATE.triggers)}，ismcts=${JSON.stringify(SEARCH_GATE.ismcts)}，seed=${SEARCH_GATE.seed}`)
  md.push(`- 对手 = 同一棵树的镜像（门控只装主计划侧 ⇒ 对手恒纯树）；每卡组 ${GATED_GAMES} 局、alternateFirstPlayer`)
  md.push(`- **噪声声明**：${(await readJsonIfExists(join(out, "analysis.json")) as { noiseDisclaimer?: string })?.noiseDisclaimer ?? ""}`)
  md.push("")
  md.push("## 1. 强度（门控侧 vs 纯树镜像；平局 0.5 记分）", "")
  md.push("| 卡组 | 局 | 胜 | 负 | 平 | 决胜槽位 | winRate | ΔWR | Wilson 95% |")
  md.push("|---|---:|---:|---:|---:|---:|---:|---|---|")
  for (const s of strengths) {
    md.push(`| ${s.deck} | ${s.games} | ${s.wins} | ${s.losses} | ${s.draws} | ${s.decisive} | ${fmtPct(s.winRate)} | ${s.deltaWR === null ? "n/a" : `${(s.deltaWR * 100).toFixed(1)}pp`} | ${s.ci === null ? "n/a" : `[${s.ci.lowPp.toFixed(1)}, ${s.ci.highPp.toFixed(1)}]`} |`)
  }
  md.push(`| **池化** | ${pooledStrength.games} | ${pooledStrength.wins} | ${pooledStrength.losses} | ${pooledStrength.draws} | ${pooledDecisive} | ${fmtPct(pooledStrength.winRate)} | **${pooledStrength.deltaWR === null ? "n/a" : `${(pooledStrength.deltaWR * 100).toFixed(1)}pp`}** | ${pooledStrength.ci === null ? "n/a" : `[${pooledStrength.ci.lowPp.toFixed(1)}, ${pooledStrength.ci.highPp.toFixed(1)}]`} |`)
  md.push("")
  md.push("## 2. 门控行为", "")
  md.push(`- 触发点数 **${gateBehavior.searchPoints}/${gateBehavior.totalDecisionPoints}**（触发率 ${fmtPct(gateBehavior.triggerRate)}）`)
  md.push(`- 触发器分布：${Object.entries(gateBehavior.triggerCount).map(([k, v]) => `${k}×${v}`).join(" · ") || "—"}`)
  md.push(`- 与树分歧：**${gateBehavior.disagreedWithTree}/${gateBehavior.searchPoints}**（分歧率 ${fmtPct(gateBehavior.disagreeRate)}）`)
  md.push(`- 搜索耗时/点：mean ${gateBehavior.elapsedMs.mean === null ? "n/a" : `${gateBehavior.elapsedMs.mean.toFixed(1)}ms`} · p50 ${gateBehavior.elapsedMs.p50 ?? "n/a"}ms · p90 ${gateBehavior.elapsedMs.p90 ?? "n/a"}ms · max ${gateBehavior.elapsedMs.max ?? "n/a"}ms · 合计 ${(gateBehavior.elapsedMs.totalMs / 1000).toFixed(1)}s`)
  md.push(`- 确定化截断（dets<8，全量口径）：**${gateBehavior.dets.truncatedBelow8}/${gateBehavior.dets.n}**（${fmtPct(gateBehavior.dets.truncationRate)}），dets 均值 ${gateBehavior.dets.mean === null ? "n/a" : gateBehavior.dets.mean.toFixed(2)}`)
  md.push(`- 触发点按候选数拆分：**单候选 ${gateBehavior.singleCandidatePoints}**（平凡短路，dets=0）/ **多候选 ${gateBehavior.multiCandidatePoints}**`)
  md.push(`- **多候选点的 dets（预算验收口径）**：均值 **${gateBehavior.detsMulti.mean === null ? "n/a" : gateBehavior.detsMulti.mean.toFixed(2)}**（配置 K=8），截断 **${gateBehavior.detsMulti.truncatedBelow8}/${gateBehavior.detsMulti.n}**（${fmtPct(gateBehavior.detsMulti.truncationRate)}）`)
  md.push(`- 叶值 topQ：mean ${gateBehavior.topQ.mean === null ? "n/a" : gateBehavior.topQ.mean.toFixed(3)} · p50 ${gateBehavior.topQ.p50 === null ? "n/a" : gateBehavior.topQ.p50.toFixed(3)} · 区间 [${gateBehavior.topQ.min?.toFixed(3) ?? "n/a"}, ${gateBehavior.topQ.max?.toFixed(3) ?? "n/a"}]`)
  md.push(`- visits 均匀度（最大访问占比，越接近 1/K 越均匀）：mean ${gateBehavior.maxVisitShare.mean === null ? "n/a" : gateBehavior.maxVisitShare.mean.toFixed(3)} · p50 ${gateBehavior.maxVisitShare.p50 === null ? "n/a" : gateBehavior.maxVisitShare.p50.toFixed(3)}`)
  md.push("")
  md.push("## 2b. 预算档位对照（同批并列的门控臂）", "")
  md.push("| 臂 | 局 | ΔWR | 触发率 | 触发点 | 其中单候选/多候选 | dets 均值(全/多候选) | 截断<8(全/多候选) | 耗时均值 | topQ 均值 |")
  md.push("|---|---:|---|---:|---:|---|---|---|---:|---:|")
  for (const t of budgetTiers) {
    md.push(`| ${t.arm} | ${t.games} | ${t.deltaWR === null ? "n/a" : `${(t.deltaWR * 100).toFixed(1)}pp`} | ${fmtPct(t.triggerRate)} | ${t.searchPoints} | ${t.singleCandidatePoints}/${t.multiCandidatePoints} | `
      + `${t.detsAllMean === null ? "n/a" : t.detsAllMean.toFixed(2)} / ${t.detsMultiMean === null ? "n/a" : t.detsMultiMean.toFixed(2)} | `
      + `${t.truncationAll}/${t.searchPoints} · ${t.truncationMulti}/${t.multiCandidatePoints} | ${t.elapsedMeanMs === null ? "n/a" : `${t.elapsedMeanMs.toFixed(0)}ms`} | ${t.topQMean === null ? "n/a" : t.topQMean.toFixed(3)} |`)
  }
  md.push("")
  md.push("> **dets 口径澄清（本批新增）**：`candidateCount == 1` 的触发点是**平凡点**——只有一个合法候选，搜索短路返回（`dets: 0`、耗时 5–16ms、`agreedWithTree: true`），**这不是截断**。判「预算够不够」必须看**多候选点**的 dets。故本表同时给全量与多候选两列。")
  md.push("")
  md.push("## 3. 零漂移实证（门控臂 vs mini 对照臂，同 seed 前 N 局前缀比对）", "")
  md.push("| 卡组 | 比对局数 | 前缀条目数 | 前缀逐字节相同（剥 search 键） | 首个分歧点 |")
  md.push("|---|---:|---:|---|---|")
  for (const c of driftChecks) md.push(`| ${c.deck} | ${c.gamesCompared} | ${c.prefixEntries} | ${c.prefixIdentical ? "**是**" : "否"} | ${c.firstDivergence ?? "—"} |`)
  md.push("")
  md.push("## 4. 质量抽查（`agreedWithTree:false` 抽样）", "")
  for (const s of sample) {
    md.push(`### ${s.game} seq${s.seq}（round ${s.round} turn ${s.turn}，${s.method}，候选 ${s.candidateCount ?? "?"}）`, "")
    md.push(`- gate=${s.gate.join(",")} · dets=${s.dets} · elapsed=${s.elapsedMs}ms · topQ=${s.topQ.toFixed(3)}`)
    md.push(`- visits 占比=[${s.visitsShare.join(", ")}]`)
    md.push(`- **树原生意图**：${s.treeIntent}`)
    md.push(`- 搜索选定：\`${JSON.stringify(s.chosen)}\``)
    md.push(`- 局面摘要：${s.context}`)
    md.push("")
  }
  const errs = (await readJsonIfExists(join(out, "failures.json"))) as unknown[] | undefined
  md.push("## 5. 失败 / 降级", "")
  md.push((errs ?? []).length === 0 ? "- 失败单元：无" : `- 失败单元：${(errs ?? []).length}（详见 failures.json）`)
  md.push("")
  await writeFile(join(out, "analysis.md"), `${md.join("\n")}\n`, "utf-8")

  console.log(`[report] 触发点 ${gateBehavior.searchPoints}/${gateBehavior.totalDecisionPoints}（分歧 ${gateBehavior.disagreedWithTree}），池化 ΔWR ${pooledStrength.deltaWR === null ? "n/a" : `${(pooledStrength.deltaWR * 100).toFixed(1)}pp`}`)
  console.log(`[report] dets<8 截断 ${gateBehavior.dets.truncatedBelow8}/${gateBehavior.dets.n}；搜索墙钟合计 ${(gateBehavior.elapsedMs.totalMs / 1000).toFixed(1)}s`)
  console.log(`[report] 零漂移：${driftChecks.map((c) => `${c.deck}=${c.prefixIdentical ? "同" : "异"}`).join(" ")}；已写 ${out}/analysis.json + analysis.md`)
}

/**
 * 局面摘要（读同局 `game_state_log.json`）：该文件是**扁平引用式**序列化
 * （每个对象/数组 = `{$: store 下标}`），故先 deref 再摘要；快照按 trace 条目的
 * round/turn 从后往前匹配（取该 round/turn 的最后一条快照）。
 */
function makeDeref(store: unknown[]): (v: unknown, depth?: number) => unknown {
  const deref = (v: unknown, depth = 0): unknown => {
    if (depth > 14) return v
    if (Array.isArray(v)) return v.map((x) => deref(x, depth + 1))
    const r = asRecord(v)
    if (r !== null) {
      if (typeof r.$ === "number" && Object.keys(r).length === 1) return deref(store[r.$], depth + 1)
      return Object.fromEntries(Object.entries(r).map(([k, x]) => [k, deref(x, depth + 1)]))
    }
    return v
  }
  return deref
}

function defIdOf(character: unknown): string {
  const c = asRecord(character)
  const def = asRecord(c?.definition)
  return String(def?.definitionId ?? def?.id ?? c?.id ?? "?")
}

function sideLine(player: unknown): string {
  const pl = asRecord(player)
  if (pl === null) return "?"
  const chars = (Array.isArray(pl.characters) ? pl.characters : []).map((c) => {
    const cc = asRecord(c)
    const v = asRecord(cc?.variables) ?? {}
    return `${defIdOf(c)} hp${String(v.health ?? "?")}/en${String(v.energy ?? "?")}${v.alive === 0 ? "(dead)" : ""}`
  }).join(" ")
  return `[${chars}] active=${String(pl.activeCharacterId ?? "?")} 骰${(Array.isArray(pl.dice) ? pl.dice : []).length} 手${(Array.isArray(pl.hands) ? pl.hands : []).length}`
}

function stateSummaryOf(dir: string, p: SearchPoint): string {
  try {
    const logPath = join(dir, p.game, "game_state_log.json")
    if (!existsSync(logPath)) return "（无 game_state_log.json）"
    const raw = asRecord(JSON.parse(readFileSync(logPath, "utf-8")))
    const store = Array.isArray(raw?.store) ? (raw!.store as unknown[]) : []
    const log = Array.isArray(raw?.log) ? (raw!.log as unknown[]) : []
    if (store.length === 0 || log.length === 0) return "（state log 空）"
    const deref = makeDeref(store)
    const states = log.map((e) => asRecord(deref(asRecord(e)?.s)))
    let pick = p.stateLogIndex !== null ? Math.min(states.length - 1, Math.max(0, p.stateLogIndex)) : -1
    if (pick < 0 || asRecord(states[pick]) === null) {
      for (let i = states.length - 1; i >= 0; i--) {
        const st = states[i]
        if (st !== null && Number(st.roundNumber) === p.round && Number(st.currentTurn) === p.turn) { pick = i; break }
      }
    }
    const st = pick >= 0 ? states[pick] : null
    if (st === null) return `（未找到 round ${p.round}/turn ${p.turn} 的快照）`
    const players = Array.isArray(st.players) ? (st.players as unknown[]) : []
    return `log#${pick} round=${String(st.roundNumber)} turn=${String(st.currentTurn)} phase=${String(st.phase)} winner=${String(st.winner)} | side0 ${sideLine(players[0])} | side1 ${sideLine(players[1])}`
  } catch (e) {
    return `（局面摘要读取失败：${e instanceof Error ? e.message : String(e)}）`
  }
}

/** 树的原生意图：按 trace 的 `matchedRule`（scope+priority）在计划里回查该规则的 `then` */
function treeIntentOf(plan: Record<string, unknown> | null, matchedRule: unknown): string {
  const mr = asRecord(matchedRule)
  if (plan === null || mr === null) return "（无 matchedRule / 计划不可读）"
  const scope = String(mr.scope ?? "?")
  const priority = mr.priority
  const thenOf = (rules: unknown): string | null => {
    for (const r of (Array.isArray(rules) ? rules : []) as unknown[]) {
      const rule = asRecord(r)
      if (rule === null || Number(rule.priority) !== Number(priority)) continue
      return JSON.stringify(rule.then ?? null)
    }
    return null
  }
  if (scope === "global") {
    const hit = thenOf(plan.rules)
    if (hit !== null) return `global:${String(priority)} then=${hit}`
  }
  if (scope === "phase") {
    for (const ph of (Array.isArray(plan.phases) ? plan.phases : []) as unknown[]) {
      const hit = thenOf(asRecord(ph)?.rules)
      if (hit !== null) return `phase:${String(priority)} then=${hit}`
    }
  }
  if (scope === "opening") return `opening:${String(priority)}（开局链，无 then）`
  return `${scope}:${String(priority)}（未在计划里定位到 then；脚本步/意图级见 trace 的 script/intent 键）`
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
    console.error(`[route-a-gate-ab] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
