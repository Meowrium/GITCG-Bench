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
 * Step 5 小规模真实引擎 + `deepseek-flash` 三参照臂试行编排与诊断报告脚本
 * （`docs/character-design-plan.md` §6.1–§6.3）。
 *
 * 用法（`packages/gi-agent` 目录内，`NODE_ENV` 保持未设置）：
 *   pnpm exec gnx scripts/ops/metric-pilot-deepseek-20261201.ts prepare
 *   pnpm exec gnx scripts/ops/metric-pilot-deepseek-20261201.ts measure
 *   pnpm exec gnx scripts/ops/metric-pilot-deepseek-20261201.ts report
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION, deriveGameSeeds } from "@gi-tcg/core"
import type { PlanMetricSetV1 } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { metricOutcomeOf } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { computeClusterBootstrapCi, type PlanMetricReportV1 } from "../../src/runtime/plan-oneshot/metric-report.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { parseSeedPoolsV1, validateSeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import type { PlanMetricProposeSidecar } from "../../src/runtime/plan-oneshot/cli/run-plan-metric-propose.js"
import { resolveTournamentConfig, type TournamentMetricMode } from "./tournament-config.js"
import { enumerateSchedule } from "./tournament-schedule.js"
import { loadState, markDone, saveState } from "./tournament-state.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const PILOT_REL = "output/metric-pilot-deepseek-20261201"
const PILOT_DIR = resolve(GI_ROOT, PILOT_REL)
const SOURCE_R0_ROOT = resolve(GI_ROOT, "output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0")

const MODEL_NAME = "deepseek-flash"
const ENV_LABEL = "v4.0"
const GAME_VERSION = "v4.0.0"
const FROZEN_AT = "2026-12-01T18:00:00.000Z"
const SEED_BASE = 20261201
const GAMES_PER_CELL = 4 // 2 * 4 = 8 games per battle batch
const HELDOUT_SEEDS_PER_CELL = 16 // seatPairs: true -> 32 games per directed cell, 64 games per pair

const DECK0 = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const DECK1 = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"

const ARMS: readonly { readonly dir: string; readonly mode: TournamentMetricMode; readonly label: string }[] = [
  { dir: "arm-a-outcome", mode: "outcome", label: "Arm A (outcome)" },
  { dir: "arm-b-fixed", mode: "fixed", label: "Arm B (fixed)" },
  { dir: "arm-c-autonomous", mode: "autonomous", label: "Arm C (autonomous)" },
]

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

function makePool(id: string, role: "rating" | "evidence" | "heldout", round: number | null, rawSeeds: number[]) {
  return {
    id,
    role,
    round,
    rawSeeds,
    visibleArtifacts: [],
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
  }
}

async function copySharedR0Portfolio(armRoot: string, di: 0 | 1): Promise<void> {
  const srcPortDir = join(SOURCE_R0_ROOT, String(di))
  const dstPortDir = join(armRoot, "portfolios", MODEL_NAME, ENV_LABEL, String(di))
  const dstPlansDir = join(dstPortDir, "plans")
  await mkdir(dstPlansDir, { recursive: true })

  for (const rel of ["general.r0.json", "single.0.r0.json", "single.1.r0.json"]) {
    await copyFile(join(srcPortDir, "plans", rel), join(dstPlansDir, rel))
  }

  const manifest = {
    version: "PlanPortfolioV1" as const,
    generalPlan: "plans/general.r0.json",
    singles: [
      { opponentDeckCode: DECK0, label: "0", planRef: "plans/single.0.r0.json" },
      { opponentDeckCode: DECK1, label: "1", planRef: "plans/single.1.r0.json" },
    ],
  }
  const r0ManifestPath = join(dstPortDir, "portfolio.r0.json")
  const activeManifestPath = join(dstPortDir, "portfolio.json")
  await writeJson(r0ManifestPath, manifest)
  await writeJson(activeManifestPath, manifest)

  // Assert strict load & version match before saving
  await loadPortfolioWithValidation(r0ManifestPath)
}

async function cmdPrepare(): Promise<void> {
  await mkdir(PILOT_DIR, { recursive: true })
  const scheduleSpecs = enumerateSchedule({
    models: [MODEL_NAME],
    envs: [{ label: ENV_LABEL, deckCount: 2 }],
    rounds: 1,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
  })
  const r0Batches = scheduleSpecs.filter((s) => s.round === 0).length
  const r1Batches = scheduleSpecs.filter((s) => s.round === 1).length
  const seedsPerBatch = 2 * GAMES_PER_CELL

  const v0Seeds = range(12_000_000, r0Batches * seedsPerBatch)
  const v1Seeds = range(12_100_000, r1Batches * seedsPerBatch)
  const h1Seeds = range(12_900_000, HELDOUT_SEEDS_PER_CELL)

  const seedPools = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools: [
      makePool("V0", "rating", 0, v0Seeds),
      makePool("E1", "evidence", 1, v0Seeds),
      makePool("V1", "rating", 1, v1Seeds),
      makePool("H1", "heldout", null, h1Seeds),
    ],
    rotation: [{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }],
  }
  const parsedPools = parseSeedPoolsV1(seedPools)
  if (!parsedPools.config) {
    throw new Error(`seed-pools parse error: ${parsedPools.errors.join("; ")}`)
  }
  const validatedPools = validateSeedPoolsV1(parsedPools.config)
  if (!validatedPools.ok) {
    throw new Error(`seed-pools validation error: ${validatedPools.errors.join("; ")}`)
  }
  const seedPoolsRel = `${PILOT_REL}/seed-pools.json`
  await writeJson(resolve(GI_ROOT, seedPoolsRel), seedPools)

  const seedClusters = {
    schema: "seed-clusters/1",
    clusters: [...v0Seeds, ...v1Seeds, ...h1Seeds].map((s) => ({ id: `seed:${s}`, seeds: [s] })),
  }
  const seedClusterRel = `${PILOT_REL}/seed-clusters.json`
  await writeJson(resolve(GI_ROOT, seedClusterRel), seedClusters)

  for (const arm of ARMS) {
    const outRel = `${PILOT_REL}/${arm.dir}`
    const armRoot = resolve(GI_ROOT, outRel)
    await mkdir(armRoot, { recursive: true })
    await copySharedR0Portfolio(armRoot, 0)
    await copySharedR0Portfolio(armRoot, 1)

    const configObj = {
      models: [
        {
          name: MODEL_NAME,
          baseUrl: "https://api.deepseek.com",
          model: MODEL_NAME,
          apiKeyEnv: "DEEPSEEK_API_KEY",
          maxTokens: 65536,
          reflectMaxTokens: 65536,
          thinkingEffort: "max",
          concurrency: 2,
        },
      ],
      environments: [{ label: ENV_LABEL, gameVersion: GAME_VERSION, decks: [DECK0, DECK1] }],
      gamesPerCell: GAMES_PER_CELL,
      rounds: 1,
      evidenceScope: "own-generations",
      seedBase: SEED_BASE,
      outRoot: outRel,
      gameArchive: { stateLogSample: 1 },
      concurrency: 4,
      llmConcurrency: 2,
      reflectTurns: 6,
      strategyForm: "v1",
      optionSequences: "off",
      traceSignatures: "lean",
      metricMode: arm.mode,
      schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
      seedPoolsFile: seedPoolsRel,
      seedClusterFile: seedClusterRel,
    }
    resolveTournamentConfig(configObj)

    const cfgRel = `${outRel}/tournament.json`
    const cfgPath = resolve(GI_ROOT, cfgRel)
    await writeJson(cfgPath, configObj)

    const statePath = join(armRoot, "state.json")
    const state = await loadState(statePath, cfgRel)
    for (const di of [0, 1] as const) {
      markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|general|${di}`)
      for (const dj of [0, 1] as const) {
        markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|single|${di}-vs-${dj}`)
      }
      markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|manifest|${di}`)
    }
    await saveState(statePath, state)
  }

  console.log(
    `OK: prepared 3-arm pilot at ${PILOT_REL} (r0Batches=${r0Batches}, V0=${v0Seeds.length}, E1=${v0Seeds.length}, V1=${v1Seeds.length}, H1=${h1Seeds.length} seeds [seatPairs => ${h1Seeds.length * 2} games/cell])`,
  )
}

function runPnpmBatch(configPath: string): Promise<void> {
  return new Promise((res, rej) => {
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("@gi-tcg/config/preload"), "src/runtime/plan-oneshot/cli/run-plan-batch.ts", configPath],
      { cwd: GI_ROOT, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let stderr = ""
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    child.on("close", (code) => {
      if (code === 0) res()
      else rej(new Error(`run-plan-batch failed (code=${code}) for ${configPath}:\n${stderr.slice(-1500)}`))
    })
  })
}

function manifestOf(armDir: string, di: 0 | 1, round: 0 | 1): string {
  return resolve(PILOT_DIR, armDir, "portfolios", MODEL_NAME, ENV_LABEL, String(di), `portfolio.r${round}.json`)
}

interface HeldoutPairSpec {
  readonly id: string
  readonly aLabel: string
  readonly bLabel: string
  readonly portfolioA: (di: 0 | 1) => string
  readonly portfolioB: (dj: 0 | 1) => string
}

const HELDOUT_PAIRS: readonly HeldoutPairSpec[] = [
  {
    id: "C_r1__vs__A_r1",
    aLabel: "Arm C r1",
    bLabel: "Arm A r1",
    portfolioA: (di) => manifestOf("arm-c-autonomous", di, 1),
    portfolioB: (dj) => manifestOf("arm-a-outcome", dj, 1),
  },
  {
    id: "C_r1__vs__B_r1",
    aLabel: "Arm C r1",
    bLabel: "Arm B r1",
    portfolioA: (di) => manifestOf("arm-c-autonomous", di, 1),
    portfolioB: (dj) => manifestOf("arm-b-fixed", dj, 1),
  },
  {
    id: "B_r1__vs__A_r1",
    aLabel: "Arm B r1",
    bLabel: "Arm A r1",
    portfolioA: (di) => manifestOf("arm-b-fixed", di, 1),
    portfolioB: (dj) => manifestOf("arm-a-outcome", dj, 1),
  },
  {
    id: "A_r1__vs__r0",
    aLabel: "Arm A r1",
    bLabel: "Shared r0",
    portfolioA: (di) => manifestOf("arm-a-outcome", di, 1),
    portfolioB: (dj) => manifestOf("arm-a-outcome", dj, 0),
  },
  {
    id: "B_r1__vs__r0",
    aLabel: "Arm B r1",
    bLabel: "Shared r0",
    portfolioA: (di) => manifestOf("arm-b-fixed", di, 1),
    portfolioB: (dj) => manifestOf("arm-b-fixed", dj, 0),
  },
  {
    id: "C_r1__vs__r0",
    aLabel: "Arm C r1",
    bLabel: "Shared r0",
    portfolioA: (di) => manifestOf("arm-c-autonomous", di, 1),
    portfolioB: (dj) => manifestOf("arm-c-autonomous", dj, 0),
  },
]

async function cmdMeasure(): Promise<void> {
  const seedPools = JSON.parse(await readFile(join(PILOT_DIR, "seed-pools.json"), "utf-8")) as {
    deriveVersion: number
    frozenAt: string
    pools: Array<{ id: string; role: string; rawSeeds: number[] }>
  }
  const h1 = seedPools.pools.find((p) => p.id === "H1")
  if (!h1) throw new Error("H1 pool missing in seed-pools.json")

  const cells: readonly { readonly id: string; readonly di: 0 | 1; readonly dj: 0 | 1; readonly oppDeck: string }[] = [
    { id: "0-vs-1", di: 0, dj: 1, oppDeck: DECK1 },
    { id: "1-vs-0", di: 1, dj: 0, oppDeck: DECK0 },
  ]

  for (const pair of HELDOUT_PAIRS) {
    for (const cell of cells) {
      const cellDir = join(PILOT_DIR, "heldout-measure", pair.id, cell.id)
      const summaryPath = join(cellDir, "summary.json")
      if (existsSync(summaryPath)) {
        const existing = JSON.parse(await readFile(summaryPath, "utf-8")) as { games?: number }
        if (existing.games === h1.rawSeeds.length * 2) {
          console.log(`[measure] skip existing ${pair.id}/${cell.id}`)
          continue
        }
      }
      await mkdir(cellDir, { recursive: true })
      const cfgPath = join(cellDir, "batch.json")
      await writeJson(cfgPath, {
        portfolio: pair.portfolioA(cell.di),
        opponent: { type: "plan", portfolio: pair.portfolioB(cell.dj) },
        opponentDeckCode: cell.oppDeck,
        games: h1.rawSeeds.length * 2,
        seedBase: h1.rawSeeds[0]!,
        seeds: h1.rawSeeds,
        seedPool: {
          poolId: "H1",
          pool: "heldout",
          deriveVersion: seedPools.deriveVersion,
          frozenAt: seedPools.frozenAt,
        },
        alternateFirstPlayer: true,
        seatPairs: true,
        concurrency: 1,
        outDir: cellDir,
        gameVersion: CURRENT_VERSION === GAME_VERSION ? GAME_VERSION : GAME_VERSION,
        traceSignatures: "lean",
      })
      console.log(`[measure] running ${pair.id}/${cell.id} (${h1.rawSeeds.length * 2} games on H1)...`)
      await runPnpmBatch(cfgPath)
    }
  }
  console.log("OK: heldout H1 balanced measurement complete")
}

interface HarnessTokensLike {
  prompt?: number | null
  completion?: number | null
  reasoning?: number | null
  cached?: number | null
}

interface HarnessRootLike {
  tokens?: HarnessTokensLike
  turns?: number
  terminatedBy?: string
  counters?: { totalAttempts?: number }
  responseEvents?: { requests?: number }
  stats?: HarnessRootLike
}

async function readArmBudgetAndMetrics(armDir: string, mode: TournamentMetricMode) {
  const unitRows: Array<{
    deckIndex: number
    reflectCalls: number
    reflectPromptTokens: number
    reflectCompletionTokens: number
    reflectReasoningTokens: number
    reflectCachedTokens: number
    reflectTotalTokens: number
    reflectTurns: number
    terminatedBy: string
    proposeCalls: number
    proposeTokens: MetricProposeProposeTokens | null
    proposeMetricIds: string[]
    metricReport: PlanMetricReportV1 | null
  }> = []

  for (const di of [0, 1] as const) {
    const portDir = join(PILOT_DIR, armDir, "portfolios", MODEL_NAME, ENV_LABEL, String(di))
    const harnessPath = join(portDir, "reflect.harness.json")
    const rawHarness = existsSync(harnessPath)
      ? (JSON.parse(await readFile(harnessPath, "utf-8")) as HarnessRootLike)
      : null
    const harness = rawHarness?.stats ?? rawHarness
    const tokens = harness?.tokens ?? {}
    const promptTok = tokens.prompt ?? 0
    const completionTok = tokens.completion ?? 0
    const reasoningTok = tokens.reasoning ?? 0
    const cachedTok = tokens.cached ?? 0

    const metricDir = join(PILOT_DIR, armDir, "metrics", MODEL_NAME, ENV_LABEL, String(di), "r1")
    const proposePath = join(metricDir, "metric-set.json.propose.json")
    const propose = existsSync(proposePath)
      ? (JSON.parse(await readFile(proposePath, "utf-8")) as PlanMetricProposeSidecar)
      : null
    const reportPath = join(metricDir, "report", "metric-report.json")
    const metricReport = existsSync(reportPath)
      ? (JSON.parse(await readFile(reportPath, "utf-8")) as PlanMetricReportV1)
      : null

    unitRows.push({
      deckIndex: di,
      reflectCalls: harness?.counters?.totalAttempts ?? harness?.responseEvents?.requests ?? harness?.turns ?? 0,
      reflectPromptTokens: promptTok,
      reflectCompletionTokens: completionTok,
      reflectReasoningTokens: reasoningTok,
      reflectCachedTokens: cachedTok,
      reflectTotalTokens: promptTok + completionTok,
      reflectTurns: harness?.turns ?? 0,
      terminatedBy: harness?.terminatedBy ?? "unknown",
      proposeCalls: propose?.calls ?? 0,
      proposeTokens: propose?.usage ?? null,
      proposeMetricIds: propose?.metricIds ? [...propose.metricIds] : [],
      metricReport,
    })
  }

  // Also capture r0 battle win rates to confirm A/B/C shared identical r0 inputs
  const r0Summaries: Record<string, { games: number; wins: number; losses: number; draws: number; winRate: number }> = {}
  for (const cell of ["0-vs-1", "1-vs-0"]) {
    const p = join(PILOT_DIR, armDir, "battles", `${MODEL_NAME}@r0__vs__${MODEL_NAME}@r0`, ENV_LABEL, cell, "summary.json")
    if (existsSync(p)) {
      const s = JSON.parse(await readFile(p, "utf-8")) as { games: number; wins: number; losses: number; draws: number; winRate: number }
      r0Summaries[cell] = { games: s.games, wins: s.wins, losses: s.losses, draws: s.draws, winRate: s.winRate }
    }
  }

  return { armDir, mode, unitRows, r0Summaries }
}

type MetricProposeProposeTokens = PlanMetricProposeSidecar["usage"]

async function cmdReport(): Promise<void> {
  const armSummaries = await Promise.all(ARMS.map((a) => readArmBudgetAndMetrics(a.dir, a.mode)))

  interface SummaryPerGame {
    seed: number
    planSide: 0 | 1
    winner: 0 | 1 | null
  }

  const pairResults = []
  for (const pair of HELDOUT_PAIRS) {
    const items: Array<{ clusterKey: string; scoreA: number; diff: number }> = []
    for (const cell of ["0-vs-1", "1-vs-0"]) {
      const sPath = join(PILOT_DIR, "heldout-measure", pair.id, cell, "summary.json")
      if (!existsSync(sPath)) continue
      const summary = JSON.parse(await readFile(sPath, "utf-8")) as { perGame: SummaryPerGame[] }
      for (const g of summary.perGame) {
        const sA = metricOutcomeOf(g.winner, g.planSide)
        const sB = 1 - sA
        items.push({
          clusterKey: `${cell}:seed:${g.seed}`,
          scoreA: sA,
          diff: sA - sB,
        })
      }
    }
    const meanScoreA = items.length > 0 ? items.reduce((s, x) => s + x.scoreA, 0) / items.length : null
    const meanDiff = items.length > 0 ? items.reduce((s, x) => s + x.diff, 0) / items.length : null
    const boot = items.length > 0
      ? computeClusterBootstrapCi({
          items,
          clusterKeyOf: (x) => x.clusterKey,
          computeEstimate: (sampled) =>
            sampled.length > 0 ? sampled.reduce((s, x) => s + x.diff, 0) / sampled.length : null,
          nullValue: 0,
          alpha: 0.05,
          replicates: 1000,
          seed: SEED_BASE,
          key: `heldout:${pair.id}`,
        })
      : { ci: null, pValue: null }
    const ciWidth = boot.ci !== null ? boot.ci.upper - boot.ci.lower : null
    pairResults.push({
      pairId: pair.id,
      aLabel: pair.aLabel,
      bLabel: pair.bLabel,
      games: items.length,
      clusters: new Set(items.map((x) => x.clusterKey)).size,
      scoreRateA: meanScoreA,
      meanDiff,
      ci95: boot.ci,
      halfWidth: ciWidth !== null ? ciWidth / 2 : null,
      pValue: boot.pValue,
    })
  }

  // Estimate formal sample size for MDE = 0.10 score-diff (~5pp win-rate edge) from observed SD across paired clusters
  const halfWidths = pairResults.map((p) => p.halfWidth).filter((v): v is number => v !== null)
  const avgHalfWidth = halfWidths.length > 0 ? halfWidths.reduce((a, b) => a + b, 0) / halfWidths.length : null

  const outJson = {
    pilotRoot: PILOT_REL,
    model: MODEL_NAME,
    gameVersion: GAME_VERSION,
    arms: armSummaries,
    heldoutPairs: pairResults,
    avgHeldoutDiffHalfWidth: avgHalfWidth,
  }
  await writeJson(join(PILOT_DIR, "pilot-summary.json"), outJson)

  const lines: string[] = [
    "# 自主中间指标三参照臂试行报告（deepseek-flash, v4.0.0）",
    "",
    "## 1. 基线 r0 行为一致性（同一共享 r0，检查 captureBoundarySnapshots 零漂移）",
    "",
    "| 臂 | mode | 0-vs-1 W/L/D (winRate) | 1-vs-0 W/L/D (winRate) |",
    "| --- | --- | --- | --- |",
  ]
  for (const a of armSummaries) {
    const c01 = a.r0Summaries["0-vs-1"]
    const c10 = a.r0Summaries["1-vs-0"]
    const fmt = (c?: typeof c01) => (c ? `${c.wins}/${c.losses}/${c.draws} (${(c.winRate * 100).toFixed(1)}%)` : "missing")
    lines.push(`| ${a.armDir} | \`${a.mode}\` | ${fmt(c01)} | ${fmt(c10)} |`)
  }

  lines.push("", "## 2. r1 反思与指标提议 LLM 预算消耗（严格记账）", "")
  lines.push("| 臂 | 卡组 | metric-propose calls/tokens (reasoning) | reflect turns/calls/tokens (reasoning) | 合计 tokens | 终止态 |")
  lines.push("| --- | :---: | --- | --- | ---: | --- |")
  for (const a of armSummaries) {
    for (const u of a.unitRows) {
      const pTxt = u.proposeTokens
        ? `${u.proposeCalls}c / ${u.proposeTokens.totalTokens} (r=${u.proposeTokens.reasoningTokens})`
        : "0"
      const rTxt = `${u.reflectTurns}t / ${u.reflectCalls}c / ${u.reflectTotalTokens} (r=${u.reflectReasoningTokens})`
      const sumTok = (u.proposeTokens?.totalTokens ?? 0) + u.reflectTotalTokens
      lines.push(`| ${a.armDir} | d${u.deckIndex} | ${pTxt} | ${rTxt} | ${sumTok} | \`${u.terminatedBy}\` |`)
    }
  }

  lines.push("", "## 3. 指标覆盖率、增量信息（ΔAUC_CV）与有效秩（eRank）", "")
  lines.push("| 臂 | 卡组 | 指标 ID | 覆盖 (measured/total) | 分层 AUC (CI) | ΔAUC_CV (CI) | eRank | 警告 |")
  lines.push("| --- | :---: | --- | :---: | --- | --- | :---: | --- |")
  for (const a of armSummaries) {
    for (const u of a.unitRows) {
      if (!u.metricReport) continue
      const er = u.metricReport.effectiveRank.value === null ? "n/a" : u.metricReport.effectiveRank.value.toFixed(2)
      for (const m of u.metricReport.metrics) {
        const auc = m.auc.estimate === null ? "n/a" : `${m.auc.estimate.toFixed(3)} ${m.auc.clusterCi ? `[${m.auc.clusterCi.lower.toFixed(3)},${m.auc.clusterCi.upper.toFixed(3)}]` : "n/a"}`
        const inc = m.incrementalAuc.estimate === null ? "n/a" : `${m.incrementalAuc.estimate.toFixed(3)} ${m.incrementalAuc.clusterCi ? `[${m.incrementalAuc.clusterCi.lower.toFixed(3)},${m.incrementalAuc.clusterCi.upper.toFixed(3)}]` : "n/a"}`
        lines.push(`| ${a.armDir} | d${u.deckIndex} | \`${m.id}\` | ${m.coverage.measured}/${m.coverage.total} | ${auc} | ${inc} | ${er} | ${m.warnings.join(",") || "-"} |`)
      }
    }
  }

  const armC = armSummaries.find((a) => a.mode === "autonomous")
  if (armC) {
    lines.push("", "### 臂 C 自主提议指标摘要", "")
    for (const u of armC.unitRows) {
      const mSetPath = join(PILOT_DIR, "arm-c-autonomous", "metrics", MODEL_NAME, ENV_LABEL, String(u.deckIndex), "r1", "metric-set.json")
      if (!existsSync(mSetPath)) continue
      const mSet = JSON.parse(await readFile(mSetPath, "utf-8")) as PlanMetricSetV1
      lines.push(`- **d${u.deckIndex}**（proposed ${mSet.metrics.length} metrics, attempts/calls=${u.proposeCalls}）:`)
      for (const m of mSet.metrics) {
        const slice = m.checkpoint ? `r${m.checkpoint.round}:${m.checkpoint.at}` : m.deltaSlices ? `r${m.deltaSlices[0].round}:${m.deltaSlices[0].at}->r${m.deltaSlices[1].round}:${m.deltaSlices[1].at}` : "-"
        lines.push(`  - \`${m.id}\` (${slice}, dir=${m.direction ?? "unset"}): \`${JSON.stringify(m.expression)}\``)
      }
    }
  }

  lines.push("", "## 4. 环外留出池 H1（同 seed 双座位对称配对）结局对比与区间分辨力", "")
  lines.push("| 对位 (A vs B) | 局数 / seedClusters | A 得分率 | 平均分差 Δ(A-B) | 95% seedCluster CI | 半宽 ± | 双侧 p |")
  lines.push("| --- | :---: | :---: | :---: | --- | :---: | :---: |")
  for (const p of pairResults) {
    const rate = p.scoreRateA === null ? "n/a" : `${(p.scoreRateA * 100).toFixed(1)}%`
    const diff = p.meanDiff === null ? "n/a" : `${p.meanDiff >= 0 ? "+" : ""}${p.meanDiff.toFixed(3)}`
    const ci = p.ci95 ? `[${p.ci95.lower.toFixed(3)}, ${p.ci95.upper.toFixed(3)}]` : "n/a"
    const hw = p.halfWidth === null ? "n/a" : `±${p.halfWidth.toFixed(3)}`
    const pv = p.pValue === null ? "n/a" : p.pValue.toFixed(3)
    lines.push(`| ${p.aLabel} vs ${p.bLabel} | ${p.games} / ${p.clusters} | ${rate} | ${diff} | ${ci} | ${hw} | ${pv} |`)
  }
  lines.push(
    "",
    `- **区间分辨力诊断**：当前每配对对局为 ${HELDOUT_SEEDS_PER_CELL} raw seeds × 2 细胞 × 2 座位 = 64 局（32 个细胞内独立聚类），平均 95% 分差半宽为 ${avgHalfWidth !== null ? `±${avgHalfWidth.toFixed(3)}` : "n/a"}（折合单边胜率 ±${avgHalfWidth !== null ? ((avgHalfWidth / 2) * 100).toFixed(1) : "n/a"}pp）。若正式实验希望稳定分辨 5pp–8pp 胜率差（Δscore 0.10–0.16），按 $1/\\sqrt{N}$ 缩放建议将正式 H 规模定在每格 32–48 seeds（每臂对 128–192 局）以上。`,
  )

  const md = `${lines.join("\n")}\n`
  await writeFile(join(PILOT_DIR, "pilot-summary.md"), md, "utf-8")
  console.log(`OK: wrote ${join(PILOT_REL, "pilot-summary.md")} and pilot-summary.json`)
}

const cmd = process.argv[2]
if (cmd === "prepare") await cmdPrepare()
else if (cmd === "measure") await cmdMeasure()
else if (cmd === "report") await cmdReport()
else {
  console.error("usage: metric-pilot-deepseek-20261201.ts <prepare|measure|report>")
  process.exit(1)
}
