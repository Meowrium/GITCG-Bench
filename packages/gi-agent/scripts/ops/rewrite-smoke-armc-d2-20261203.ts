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
 * Arm C d2 (重云/雷电将军/申鹤) 端到端全量重写 + 3 轮 P0B+P1 迭代冒烟验证：
 *   Arm C d2 r4 (base) -> battle(base) -> plan:rewrite (rw0, 接受闸仅观测)
 *   -> r1..r3 (battle + plan:reflect + P1 接受闸) -> 留出集 H_main + H_mirror 评测 -> report
 *
 * 用法（`packages/gi-agent` 目录内，`NODE_ENV` 保持未设置）：
 *   pnpm exec gnx scripts/ops/rewrite-smoke-armc-d2-20261203.ts <prepare|run|measure|report>
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { metricOutcomeOf } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { computeClusterBootstrapCi } from "../../src/runtime/plan-oneshot/metric-report.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import {
  carryForwardParentPortfolio,
  evaluateAcceptanceGate,
  publishStagedPortfolio,
  resolveAcceptanceGateConfig,
  type AcceptanceGateOpponent,
  type AcceptanceGateVerdict,
} from "./tournament-acceptance-gate.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT_REL = "output/rewrite-smoke-armc-d2-20261203"
const OUT_DIR = resolve(GI_ROOT, OUT_REL)
const PORTFOLIO_DIR = join(OUT_DIR, "portfolios", "d2")

const SOURCE_VERIFY_ROOT = resolve(GI_ROOT, "output/metric-p0bp1-verify-deepseek-r4-20261202")
const ARMC_PORTFOLIO_ROOT = join(SOURCE_VERIFY_ROOT, "arm-c-autonomous", "portfolios", "deepseek-flash", "v4.0")
const ARMB_D2_MANIFEST = join(SOURCE_VERIFY_ROOT, "arm-b-fixed", "portfolios", "deepseek-flash", "v4.0", "2", "portfolio.r4.json")

const GAME_VERSION = "v4.0.0"
const MODEL_NAME = "deepseek-flash"
const SEED_BASE = 20261203
const EVOLVE_ROUNDS = 3
const TRAIN_SEEDS_PER_OPP = 8 // 8 seeds * seatPairs = 16 games per opp (48g/round)
const GATE_CFG = resolveAcceptanceGateConfig({
  mode: "on",
  mirrorGames: 16,
  crossGamesPerOpp: 8,
  minMirrorScoreRate: 0.35,
  minCrossDelta: -0.1,
  minCombinedScoreRate: 0.42,
  maxRetries: 1,
})

const H_MAIN_SEED_START = 29_000_000
const H_MAIN_SEED_COUNT = 32 // 64 games / cell
const H_MIRROR_SEED_START = 29_200_000
const H_MIRROR_SEED_COUNT = 64 // 128 games / cell

const DECKS: readonly { readonly index: 0 | 1 | 2; readonly label: string; readonly code: string }[] = [
  {
    index: 0,
    label: "纯水/菲谢尔/火债",
    code: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
  },
  {
    index: 1,
    label: "荒泷一斗/芭芭拉/诺艾尔",
    code: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA",
  },
  {
    index: 2,
    label: "重云/雷电将军/申鹤",
    code: "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA",
  },
]

const CHECKPOINTS = [
  { id: "base", label: "Arm C d2 r4 (base)", tag: "base" },
  { id: "rw0", label: "Full Rewrite (rw0)", tag: "r0" },
  { id: "rw1", label: "Post-Rewrite r1", tag: "r1" },
  { id: "rw2", label: "Post-Rewrite r2", tag: "r2" },
  { id: "rw3", label: "Post-Rewrite r3", tag: "r3" },
] as const

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

function loadDeepSeekEnv(): Record<string, string> {
  let key = process.env.DEEPSEEK_API_KEY
  if (!key) {
    const envPath = join(GI_ROOT, ".env")
    if (existsSync(envPath)) {
      for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
        const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim())
        if (m && m[1] === "DEEPSEEK_API_KEY" && m[2]) {
          key = m[2].replace(/^["']|["']$/g, "")
          break
        }
      }
    }
  }
  if (!key) {
    throw new Error("DEEPSEEK_API_KEY missing in process.env and packages/gi-agent/.env")
  }
  return {
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: "https://api.deepseek.com",
    OPENAI_MODEL: MODEL_NAME,
  }
}

function spawnTsCli(
  scriptRelPath: string,
  args: readonly string[],
  opts: { env?: Record<string, string>; streamOutput?: boolean; timeoutMs?: number } = {},
): Promise<{ code: number; output: string }> {
  return new Promise((res, rej) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(opts.env ?? {}) }
    delete childEnv.NODE_ENV
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("@gi-tcg/config/preload"), scriptRelPath, ...args],
      { cwd: GI_ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let combined = ""
    let timer: ReturnType<typeof setTimeout> | undefined
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        child.kill("SIGKILL")
        rej(new Error(`${scriptRelPath} timed out after ${opts.timeoutMs}ms\n${combined.slice(-2000)}`))
      }, opts.timeoutMs)
    }
    child.stdout.on("data", (chunk) => {
      const s = String(chunk)
      combined += s
      if (opts.streamOutput) process.stdout.write(s)
    })
    child.stderr.on("data", (chunk) => {
      const s = String(chunk)
      combined += s
      if (opts.streamOutput) process.stderr.write(s)
    })
    child.on("close", (code) => {
      if (timer) clearTimeout(timer)
      res({ code: code ?? 1, output: combined })
    })
  })
}

async function runBatchConfig(input: {
  portfolio: string
  opponentPortfolio: string
  opponentDeckCode: string
  seeds: readonly number[]
  outDir: string
}): Promise<{ games: number; wins: number; losses: number; draws: number; avgRounds?: number }> {
  const expectedGames = input.seeds.length * 2
  const summaryPath = join(input.outDir, "summary.json")
  if (existsSync(summaryPath)) {
    const existing = JSON.parse(await readFile(summaryPath, "utf-8")) as {
      games?: number
      wins?: number
      losses?: number
      draws?: number
      avgRounds?: number
    }
    if (existing.games === expectedGames) {
      return {
        games: existing.games,
        wins: existing.wins ?? 0,
        losses: existing.losses ?? 0,
        draws: existing.draws ?? 0,
        ...(typeof existing.avgRounds === "number" ? { avgRounds: existing.avgRounds } : {}),
      }
    }
  }
  await mkdir(input.outDir, { recursive: true })
  const cfgPath = join(input.outDir, "batch.json")
  await writeJson(cfgPath, {
    portfolio: input.portfolio,
    opponent: { type: "plan", portfolio: input.opponentPortfolio },
    opponentDeckCode: input.opponentDeckCode,
    games: expectedGames,
    seedBase: input.seeds[0]!,
    seeds: input.seeds,
    alternateFirstPlayer: true,
    seatPairs: true,
    concurrency: 1,
    outDir: input.outDir,
    gameVersion: GAME_VERSION,
    traceSignatures: "lean",
  })
  const res = await spawnTsCli("src/runtime/plan-oneshot/cli/run-plan-batch.ts", [cfgPath], {
    timeoutMs: 20 * 60_000,
  })
  if (res.code !== 0) {
    throw new Error(`run-plan-batch failed (code=${res.code}) for ${input.outDir}:\n${res.output.slice(-1500)}`)
  }
  const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as {
    games: number
    wins: number
    losses: number
    draws: number
    avgRounds?: number
  }
  return summary
}

function manifestOf(tag: string): string {
  return join(PORTFOLIO_DIR, `portfolio.${tag}.json`)
}

function armCManifestOf(di: 0 | 1 | 2, round: number): string {
  return join(ARMC_PORTFOLIO_ROOT, String(di), `portfolio.r${round}.json`)
}

async function cmdPrepare(): Promise<void> {
  await mkdir(join(PORTFOLIO_DIR, "plans"), { recursive: true })
  const srcDir = join(ARMC_PORTFOLIO_ROOT, "2")
  const srcManifestPath = join(srcDir, "portfolio.r4.json")
  await loadPortfolioWithValidation(srcManifestPath)

  const planPairs: Array<[string, string]> = [
    ["plans/general.r4.json", "plans/general.base.json"],
    ["plans/single.0.r4.json", "plans/single.0.base.json"],
    ["plans/single.1.r4.json", "plans/single.1.base.json"],
    ["plans/single.2.r4.json", "plans/single.2.base.json"],
  ]
  for (const [srcRel, dstRel] of planPairs) {
    await copyFile(join(srcDir, srcRel), join(PORTFOLIO_DIR, dstRel))
  }

  const srcManifest = JSON.parse(await readFile(srcManifestPath, "utf-8")) as {
    version: "PlanPortfolioV1"
    singles: Array<{ opponentDeckCode: string; label?: string }>
    lineage?: unknown
  }
  const baseManifest = {
    version: "PlanPortfolioV1" as const,
    generalPlan: "plans/general.base.json",
    singles: srcManifest.singles.map((s) => ({
      opponentDeckCode: s.opponentDeckCode,
      label: s.label ?? "0",
      planRef: `plans/single.${s.label ?? "0"}.base.json`,
    })),
    ...(srcManifest.lineage !== undefined ? { lineage: srcManifest.lineage } : {}),
  }
  await writeJson(manifestOf("base"), baseManifest)
  await writeJson(join(PORTFOLIO_DIR, "portfolio.json"), baseManifest)
  const validated = await loadPortfolioWithValidation(manifestOf("base"))
  console.log(`OK: prepared ${manifestOf("base")} (portfolioId=${validated.portfolio.portfolioId}, general=${validated.portfolio.generalId})`)
}

async function runBattleStageForTag(tag: string, seedOffset: number): Promise<string[]> {
  const portPath = manifestOf(tag)
  const opponents = [
    { id: "2-vs-0", oppDeckCode: DECKS[0]!.code, oppPortfolio: armCManifestOf(0, 4) },
    { id: "2-vs-1", oppDeckCode: DECKS[1]!.code, oppPortfolio: armCManifestOf(1, 4) },
    { id: "2-vs-2", oppDeckCode: DECKS[2]!.code, oppPortfolio: portPath },
  ]
  const dirs: string[] = []
  for (const [idx, opp] of opponents.entries()) {
    const dir = join(OUT_DIR, "battles", tag, opp.id)
    const seeds = range(seedOffset + idx * 10, TRAIN_SEEDS_PER_OPP)
    console.log(`[battle:${tag}] running ${opp.id} (${seeds.length * 2}g, seeds=${seeds[0]}..${seeds[seeds.length - 1]})`)
    const summary = await runBatchConfig({
      portfolio: portPath,
      opponentPortfolio: opp.oppPortfolio,
      opponentDeckCode: opp.oppDeckCode,
      seeds,
      outDir: dir,
    })
    console.log(`[battle:${tag}] ${opp.id} done: ${summary.wins}W/${summary.losses}L/${summary.draws}D`)
    dirs.push(dir)
  }
  return dirs
}

async function snapshotReflectSidecars(round: number): Promise<void> {
  const pairs: Array<[string, string]> = [
    ["reflect.reasoning.jsonl", `reflect.reasoning.r${round}.jsonl`],
    ["reflect.transcript.jsonl", `reflect.transcript.r${round}.jsonl`],
    ["reflect.prompt.txt", `reflect.prompt.r${round}.txt`],
    ["reflect.reflection.json", `reflect.reflection.r${round}.json`],
    ["reflect.harness.json", `reflect.harness.r${round}.json`],
  ]
  for (const [srcName, dstName] of pairs) {
    const src = join(PORTFOLIO_DIR, srcName)
    const dst = join(PORTFOLIO_DIR, dstName)
    if (existsSync(src)) {
      await copyFile(src, dst)
    }
  }
}

async function cmdRun(): Promise<void> {
  if (!existsSync(manifestOf("base"))) {
    await cmdPrepare()
  }
  const apiEnv = loadDeepSeekEnv()

  // Stage 0: battle base (d2 Arm C r4) vs Arm C d0 r4, Arm C d1 r4, and self mirror
  const baseBattleDirs = await runBattleStageForTag("base", 30_000_000)

  // Stage 1: Clean-sheet Full Rewrite -> rw0 (portfolio.r0.json)
  const rw0ManifestPath = manifestOf("r0")
  const rw0GatePath = join(PORTFOLIO_DIR, "gate-report.rw0.json")
  if (!existsSync(rw0ManifestPath) || !existsSync(rw0GatePath)) {
    if (!existsSync(rw0ManifestPath)) {
      let rewriteOk = false
      for (let attempt = 1; attempt <= 2; attempt++) {
        // Clean partial r0 files on retry
        await rm(rw0ManifestPath, { force: true })
        for (const f of ["general.r0.json", "single.0.r0.json", "single.1.r0.json", "single.2.r0.json"]) {
          await rm(join(PORTFOLIO_DIR, "plans", f), { force: true })
        }
        console.log(`[rewrite:rw0] starting plan:rewrite (attempt ${attempt}/2)...`)
        const res = await spawnTsCli(
          "src/runtime/plan-oneshot/cli/run-plan-rewrite.ts",
          [
            "--portfolio", manifestOf("base"),
            "--run-dir", baseBattleDirs.join(","),
            "--out", PORTFOLIO_DIR,
            "--tag", "r0",
            "--turns", "6",
            "--module-budget", "12",
            "--per-turn-modules", "4",
            "--single-concurrency", "3",
            "--model", MODEL_NAME,
            "--max-tokens", "65536",
            "--thinking-effort", "max",
            "--stream",
            "--seed", String(SEED_BASE + (attempt - 1) * 1009),
            "--game-version", GAME_VERSION,
          ],
          { env: apiEnv, streamOutput: true, timeoutMs: 60 * 60_000 },
        )
        if (res.code === 0 && existsSync(rw0ManifestPath)) {
          await loadPortfolioWithValidation(rw0ManifestPath)
          rewriteOk = true
          break
        }
        console.warn(`[rewrite:rw0] attempt ${attempt} failed (code=${res.code})`)
      }
      if (!rewriteOk) {
        throw new Error("Stage 1 plan:rewrite (rw0) failed after 2 attempts")
      }
    }

    // Observation-only P1 Acceptance Gate check for rw0 vs base (never rejects or rolls back rw0)
    const opponents: AcceptanceGateOpponent[] = [
      { deckIndex: 0, deckCode: DECKS[0]!.code, portfolioPath: armCManifestOf(0, 4) },
      { deckIndex: 1, deckCode: DECKS[1]!.code, portfolioPath: armCManifestOf(1, 4) },
    ]
    const gateDir = join(PORTFOLIO_DIR, "acceptance-gate", "rw0")
    await mkdir(gateDir, { recursive: true })
    const verdict = await evaluateAcceptanceGate({
      candidatePortfolio: rw0ManifestPath,
      parentPortfolio: manifestOf("base"),
      ownDeckCode: DECKS[2]!.code,
      deckIndex: 2,
      round: 0,
      attempt: 1,
      envLabel: "v4.0",
      gameVersion: GAME_VERSION,
      seedBase: 30_100_000,
      giRoot: GI_ROOT,
      gateDir,
      config: GATE_CFG,
      opponents,
    })
    await writeJson(rw0GatePath, {
      mode: "observation-only",
      round: 0,
      decision: "forced-accept",
      wouldHaveAccepted: verdict.accepted,
      verdict,
    })
    console.log(
      `[gate:rw0 observation-only] wouldAccept=${verdict.accepted} `
      + `mirror=${(verdict.mirrorScoreRate * 100).toFixed(1)}% `
      + `crossΔ=${verdict.meanCrossDelta === null ? "n/a" : `${(verdict.meanCrossDelta * 100).toFixed(1)}pp`} `
      + `combined=${(verdict.combinedScoreRate * 100).toFixed(1)}%`,
    )
  } else {
    console.log("[rewrite:rw0] already complete, skipping")
  }

  // Stage 2: 3 rounds of normal P0B + P1 patch iteration (r1, r2, r3)
  const opponents: AcceptanceGateOpponent[] = [
    { deckIndex: 0, deckCode: DECKS[0]!.code, portfolioPath: armCManifestOf(0, 4) },
    { deckIndex: 1, deckCode: DECKS[1]!.code, portfolioPath: armCManifestOf(1, 4) },
  ]

  for (let round = 1; round <= EVOLVE_ROUNDS; round++) {
    const prevTag = `r${round - 1}`
    const prevManifestPath = manifestOf(prevTag)
    const nextManifestPath = manifestOf(`r${round}`)
    const gateReportPath = join(PORTFOLIO_DIR, `gate-report.r${round}.json`)

    const battleDirs = await runBattleStageForTag(prevTag, 30_000_000 + round * 100_000)

    if (existsSync(nextManifestPath) && existsSync(gateReportPath)) {
      console.log(`[evolve:r${round}] already complete, skipping`)
      continue
    }

    const gateDir = join(PORTFOLIO_DIR, "acceptance-gate", `r${round}`)
    await mkdir(gateDir, { recursive: true })
    const attemptRecords: Array<{
      gateAttempt: number
      stageDir: string
      status: "accepted" | "rejected" | "error"
      error?: string
      verdict?: AcceptanceGateVerdict
    }> = []

    let feedbackPath: string | null = null
    let accepted = false
    let latestStageDir: string | undefined

    for (let gateAttempt = 1; gateAttempt <= 1 + GATE_CFG.maxRetries; gateAttempt++) {
      const stageDir = join(gateDir, `attempt-${gateAttempt}`)
      const reflectSeed = SEED_BASE + round * 10_000 + gateAttempt * 100
      let ready = false
      let lastErr = ""

      for (let llmTry = 1; llmTry <= 2; llmTry++) {
        await rm(stageDir, { recursive: true, force: true })
        await mkdir(stageDir, { recursive: true })
        console.log(`[evolve:r${round}] plan:reflect (gate ${gateAttempt}/${1 + GATE_CFG.maxRetries}, llmTry ${llmTry}/2)`)
        const reflectArgs = [
          "--run-dir", battleDirs.join(","),
          "--side", "0",
          "--portfolio", prevManifestPath,
          "--out", stageDir,
          "--round", String(round),
          "--evidence", "engine-only",
          "--turns", "10",
          "--module-budget", "12",
          "--per-turn-modules", "4",
          "--patch",
          "--compression-prompt", "off",
          "--sequence-fields", "on",
          "--option-sequences", "off",
          "--model", MODEL_NAME,
          "--max-tokens", "65536",
          "--thinking-effort", "max",
          "--temperature", "0.2",
          "--seed", String(reflectSeed + (llmTry - 1) * 1009),
          "--stream",
          ...(feedbackPath !== null ? ["--note-file", feedbackPath] : []),
        ]
        const res = await spawnTsCli("src/runtime/plan-oneshot/cli/run-plan-reflect.ts", reflectArgs, {
          env: apiEnv,
          streamOutput: true,
          timeoutMs: 35 * 60_000,
        })
        const stagedManifest = join(stageDir, `portfolio.r${round}.json`)
        if (res.code === 0 && existsSync(stagedManifest)) {
          try {
            await loadPortfolioWithValidation(stagedManifest)
            ready = true
            break
          } catch (e) {
            lastErr = e instanceof Error ? e.message : String(e)
          }
        } else {
          lastErr = res.output.slice(-800)
        }
      }

      if (!ready) {
        attemptRecords.push({ gateAttempt, stageDir, status: "error", error: lastErr })
        continue
      }

      latestStageDir = stageDir
      const verdict = await evaluateAcceptanceGate({
        candidatePortfolio: join(stageDir, `portfolio.r${round}.json`),
        parentPortfolio: prevManifestPath,
        ownDeckCode: DECKS[2]!.code,
        deckIndex: 2,
        round,
        attempt: gateAttempt,
        envLabel: "v4.0",
        gameVersion: GAME_VERSION,
        seedBase: 30_200_000,
        giRoot: GI_ROOT,
        gateDir,
        config: GATE_CFG,
        opponents,
      })

      console.log(
        `[gate:r${round}] attempt ${gateAttempt}: ${verdict.accepted ? "ACCEPT" : "REJECT"} `
        + `(mirror=${(verdict.mirrorScoreRate * 100).toFixed(1)}%, `
        + `crossΔ=${verdict.meanCrossDelta === null ? "n/a" : `${(verdict.meanCrossDelta * 100).toFixed(1)}pp`}, `
        + `combined=${(verdict.combinedScoreRate * 100).toFixed(1)}%)`,
      )
      attemptRecords.push({
        gateAttempt,
        stageDir,
        status: verdict.accepted ? "accepted" : "rejected",
        verdict,
      })

      if (verdict.accepted) {
        await publishStagedPortfolio({ stageDir, portfolioDir: PORTFOLIO_DIR, round })
        await snapshotReflectSidecars(round)
        await writeJson(gateReportPath, {
          round,
          decision: "accepted",
          acceptedAttempt: gateAttempt,
          attempts: attemptRecords,
        })
        accepted = true
        break
      }

      if (gateAttempt <= GATE_CFG.maxRetries) {
        feedbackPath = join(gateDir, `feedback-attempt-${gateAttempt}.md`)
        await writeFile(feedbackPath, verdict.feedbackText, "utf-8")
      }
    }

    if (!accepted) {
      if (latestStageDir === undefined) {
        throw new Error(`evolve r${round} failed without any valid candidate`)
      }
      await carryForwardParentPortfolio({
        portfolioDir: PORTFOLIO_DIR,
        parentManifestPath: prevManifestPath,
        round,
        latestStageDir,
      })
      await snapshotReflectSidecars(round)
      await writeJson(gateReportPath, {
        round,
        decision: "keep-parent",
        acceptedAttempt: null,
        attempts: attemptRecords,
      })
      console.log(`[gate:r${round}] all attempts rejected -> keep-parent carried forward to r${round}`)
    }
  }
  console.log("OK: rewrite-smoke run stage complete (base -> rw0 -> rw1..rw3)")
}

async function runPoolConcurrent<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
}

interface MeasureCellTask {
  checkpointId: string
  cellId: string
  oppDeckCode: string
  seeds: readonly number[]
  portfolioA: string
  portfolioB: string
  outDir: string
}

async function cmdMeasure(): Promise<void> {
  for (const cp of CHECKPOINTS) {
    const p = manifestOf(cp.tag)
    if (!existsSync(p)) throw new Error(`missing checkpoint manifest: ${p}`)
  }

  const hMainSeeds = range(H_MAIN_SEED_START, H_MAIN_SEED_COUNT)
  const hMirrorSeeds = range(H_MIRROR_SEED_START, H_MIRROR_SEED_COUNT)

  const tasks: MeasureCellTask[] = []
  for (const cp of CHECKPOINTS) {
    const pA = manifestOf(cp.tag)
    tasks.push(
      {
        checkpointId: cp.id,
        cellId: "vs_armc_d0",
        oppDeckCode: DECKS[0]!.code,
        seeds: hMainSeeds,
        portfolioA: pA,
        portfolioB: armCManifestOf(0, 4),
        outDir: join(OUT_DIR, "heldout", cp.id, "vs_armc_d0"),
      },
      {
        checkpointId: cp.id,
        cellId: "vs_armc_d1",
        oppDeckCode: DECKS[1]!.code,
        seeds: hMainSeeds,
        portfolioA: pA,
        portfolioB: armCManifestOf(1, 4),
        outDir: join(OUT_DIR, "heldout", cp.id, "vs_armc_d1"),
      },
      {
        checkpointId: cp.id,
        cellId: "vs_r0_d0",
        oppDeckCode: DECKS[0]!.code,
        seeds: hMainSeeds,
        portfolioA: pA,
        portfolioB: armCManifestOf(0, 0),
        outDir: join(OUT_DIR, "heldout", cp.id, "vs_r0_d0"),
      },
      {
        checkpointId: cp.id,
        cellId: "vs_r0_d1",
        oppDeckCode: DECKS[1]!.code,
        seeds: hMainSeeds,
        portfolioA: pA,
        portfolioB: armCManifestOf(1, 0),
        outDir: join(OUT_DIR, "heldout", cp.id, "vs_r0_d1"),
      },
      {
        checkpointId: cp.id,
        cellId: "mirror_vs_r0",
        oppDeckCode: DECKS[2]!.code,
        seeds: hMirrorSeeds,
        portfolioA: pA,
        portfolioB: armCManifestOf(2, 0),
        outDir: join(OUT_DIR, "heldout", cp.id, "mirror_vs_r0"),
      },
      {
        checkpointId: cp.id,
        cellId: "mirror_vs_armb",
        oppDeckCode: DECKS[2]!.code,
        seeds: hMirrorSeeds,
        portfolioA: pA,
        portfolioB: ARMB_D2_MANIFEST,
        outDir: join(OUT_DIR, "heldout", cp.id, "mirror_vs_armb"),
      },
    )
    if (cp.id !== "base") {
      tasks.push({
        checkpointId: cp.id,
        cellId: "mirror_vs_base",
        oppDeckCode: DECKS[2]!.code,
        seeds: hMirrorSeeds,
        portfolioA: pA,
        portfolioB: manifestOf("base"),
        outDir: join(OUT_DIR, "heldout", cp.id, "mirror_vs_base"),
      })
    }
  }

  let completed = 0
  await runPoolConcurrent(tasks, 4, async (task) => {
    await runBatchConfig({
      portfolio: task.portfolioA,
      opponentPortfolio: task.portfolioB,
      opponentDeckCode: task.oppDeckCode,
      seeds: task.seeds,
      outDir: task.outDir,
    })
    completed++
    if (completed % 6 === 0 || completed === tasks.length) {
      console.log(`[measure] progress ${completed}/${tasks.length} cells`)
    }
  })
  console.log(`OK: heldout measurement complete (${tasks.length} cells)`)
}

interface SummaryFileLike {
  games: number
  wins: number
  losses: number
  draws: number
  avgRounds?: number
  avgCoverage?: number
  fallbackRate?: number
  perGame: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null }>
}

function bootstrapEval(cells: ReadonlyArray<{ cellId: string; summary: SummaryFileLike }>, seedKey: string) {
  const items: Array<{ clusterKey: string; scoreA: number; diff: number }> = []
  let wins = 0
  let losses = 0
  let draws = 0
  let weightedRounds = 0
  let roundGames = 0
  for (const c of cells) {
    wins += c.summary.wins
    losses += c.summary.losses
    draws += c.summary.draws
    if (typeof c.summary.avgRounds === "number") {
      weightedRounds += c.summary.avgRounds * c.summary.games
      roundGames += c.summary.games
    }
    for (const g of c.summary.perGame) {
      const sA = metricOutcomeOf(g.winner, g.planSide)
      items.push({
        clusterKey: `${c.cellId}:seed:${g.seed}`,
        scoreA: sA,
        diff: sA - (1 - sA),
      })
    }
  }
  const scoreRateA = items.length > 0 ? items.reduce((s, x) => s + x.scoreA, 0) / items.length : null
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
        key: seedKey,
      })
    : { ci: null, pValue: null }
  return {
    games: items.length,
    clusters: new Set(items.map((x) => x.clusterKey)).size,
    wins,
    losses,
    draws,
    avgRounds: roundGames > 0 ? weightedRounds / roundGames : null,
    scoreRateA,
    meanDiff,
    ci95: boot.ci,
    pValue: boot.pValue,
  }
}

function inspectPlanStructure(plan: GamePlanV1) {
  let whenPreds = 0
  const refCardIds = new Set<number>()
  const walkWhen = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walkWhen(item)
      return
    }
    const rec = node as Record<string, unknown>
    if (Array.isArray(rec.anyOf)) return walkWhen(rec.anyOf)
    if (Array.isArray(rec.any)) return walkWhen(rec.any)
    if (Array.isArray(rec.all)) return walkWhen(rec.all)
    if (rec.not && typeof rec.not === "object") return walkWhen(rec.not)
    whenPreds++
  }
  const collectRule = (r: { when?: unknown[]; then?: { card_def_id?: number; target?: unknown } }) => {
    walkWhen(r.when)
    if (typeof r.then?.card_def_id === "number") refCardIds.add(r.then.card_def_id)
  }
  for (const r of plan.rules ?? []) collectRule(r)
  for (const p of plan.phases ?? []) {
    walkWhen(p.when)
    for (const r of p.rules) collectRule(r)
  }
  for (const m of plan.opening?.mulligan ?? []) {
    if (typeof m.keep?.cardDefId === "number") refCardIds.add(m.keep.cardDefId)
  }
  return {
    planId: plan.planId,
    rules: (plan.rules?.length ?? 0) + (plan.phases ?? []).reduce((s, p) => s + p.rules.length, 0),
    phases: plan.phases?.length ?? 0,
    whenPreds,
    chooseActive: plan.opening?.chooseActive?.map((x) => x.characterDefId) ?? [],
    mulliganCount: plan.opening?.mulligan?.length ?? 0,
    rerollCount: plan.opening?.reroll?.length ?? 0,
    refCardIds: [...refCardIds].sort((a, b) => a - b),
  }
}

async function cmdReport(): Promise<void> {
  const cellNames = ["vs_armc_d0", "vs_armc_d1", "vs_r0_d0", "vs_r0_d1", "mirror_vs_base", "mirror_vs_r0", "mirror_vs_armb"] as const

  const trajectory = []
  for (const cp of CHECKPOINTS) {
    const cells: Record<string, ReturnType<typeof bootstrapEval> | null> = {}
    const crossArmc: Array<{ cellId: string; summary: SummaryFileLike }> = []
    const vsR0All: Array<{ cellId: string; summary: SummaryFileLike }> = []

    for (const cid of cellNames) {
      const sPath = join(OUT_DIR, "heldout", cp.id, cid, "summary.json")
      if (!existsSync(sPath)) {
        cells[cid] = null
        continue
      }
      const summary = JSON.parse(await readFile(sPath, "utf-8")) as SummaryFileLike
      cells[cid] = bootstrapEval([{ cellId: cid, summary }], `${cp.id}:${cid}`)
      if (cid === "vs_armc_d0" || cid === "vs_armc_d1") crossArmc.push({ cellId: cid, summary })
      if (cid === "vs_r0_d0" || cid === "vs_r0_d1" || cid === "mirror_vs_r0") vsR0All.push({ cellId: cid, summary })
    }

    const pooledVsArmc = crossArmc.length > 0 ? bootstrapEval(crossArmc, `${cp.id}:vs_armc_cross`) : null
    const pooledVsR0 = vsR0All.length > 0 ? bootstrapEval(vsR0All, `${cp.id}:vs_r0_all`) : null
    const { portfolio } = await loadPortfolioWithValidation(manifestOf(cp.tag))
    const structure = {
      portfolioId: portfolio.portfolioId,
      general: inspectPlanStructure(portfolio.general),
      singles: portfolio.singles.map((s) => ({ label: s.label, ...inspectPlanStructure(s.plan) })),
    }

    trajectory.push({
      id: cp.id,
      label: cp.label,
      tag: cp.tag,
      cells,
      pooledVsArmc,
      pooledVsR0,
      structure,
    })
  }

  const rwSummaryPath = join(PORTFOLIO_DIR, "rewrite.summary.json")
  const rwSummary = existsSync(rwSummaryPath) ? JSON.parse(await readFile(rwSummaryPath, "utf-8")) : null

  const gateLogs: Record<string, unknown> = {}
  const rw0GatePath = join(PORTFOLIO_DIR, "gate-report.rw0.json")
  if (existsSync(rw0GatePath)) gateLogs.rw0 = JSON.parse(await readFile(rw0GatePath, "utf-8"))
  for (let r = 1; r <= EVOLVE_ROUNDS; r++) {
    const gp = join(PORTFOLIO_DIR, `gate-report.r${r}.json`)
    if (existsSync(gp)) gateLogs[`r${r}`] = JSON.parse(await readFile(gp, "utf-8"))
  }

  const fmtCell = (c: ReturnType<typeof bootstrapEval> | null | undefined) =>
    !c ? "—" : `${((c.scoreRateA ?? 0) * 100).toFixed(1)}% (${c.wins}W/${c.losses}L/${c.draws}D, p=${(c.pValue ?? 1).toFixed(3)})`

  const md: string[] = [
    "# Arm C `d2` 全量重写 + 3 轮迭代冒烟验证报告",
    "",
    `- **起点**：\`Arm C d2 r4\`（重云/雷电将军/申鹤；\`base\`）`,
    `- **流程**：\`base -> plan:rewrite (rw0, 接受闸仅观测) -> 3 轮 P0B+P1 patch 迭代 (rw1..rw3)\``,
    "",
    "## 1. 留出集战力演化轨迹（`H_main` 64g/格 · `H_mirror` 128g/格）",
    "",
    "| 检查点 | vs Arm C d0 (64g) | vs Arm C d1 (64g) | 镜像 vs Base (128g) | 镜像 vs Arm B d2 (128g) | 镜像 vs r0 (128g) | 综合 vs r0 (256g) |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...trajectory.map((t) =>
      `| **${t.label}** | ${fmtCell(t.cells.vs_armc_d0)} | ${fmtCell(t.cells.vs_armc_d1)} | ${fmtCell(t.cells.mirror_vs_base)} | ${fmtCell(t.cells.mirror_vs_armb)} | ${fmtCell(t.cells.mirror_vs_r0)} | ${fmtCell(t.pooledVsR0)} |`,
    ),
    "",
    "## 2. 结构变化与新启用卡牌（`base -> rw0 -> rw3`）",
    "",
    "| 检查点 | portfolioId | general (rules/phases/preds/lead) | single:0 rules/lead | single:1 rules/lead | single:2 rules/lead |",
    "| --- | :---: | :---: | :---: | :---: | :---: |",
    ...trajectory.map((t) => {
      const g = t.structure.general
      const s0 = t.structure.singles.find((x) => x.label === "0")
      const s1 = t.structure.singles.find((x) => x.label === "1")
      const s2 = t.structure.singles.find((x) => x.label === "2")
      const fmtS = (s: typeof s0) => (s ? `${s.rules}r / ${s.phases}p / [${s.chooseActive.join(",")}]` : "-")
      return `| **${t.id}** | \`${t.structure.portfolioId}\` | ${g.rules}r / ${g.phases}p / ${g.whenPreds}w / [${g.chooseActive.join(",")}] | ${fmtS(s0)} | ${fmtS(s1)} | ${fmtS(s2)} |`
    }),
    "",
    "## 3. P1 接受闸日志",
    "",
    ...Object.entries(gateLogs).map(([k, v]) => `- **${k}**: \`${JSON.stringify(v).slice(0, 320)}\``),
  ]

  await writeJson(join(OUT_DIR, "rewrite-smoke-summary.json"), {
    generatedAt: new Date().toISOString(),
    trajectory,
    rewriteSummary: rwSummary,
    gateLogs,
  })
  await writeFile(join(OUT_DIR, "rewrite-smoke-summary.md"), `${md.join("\n")}\n`, "utf-8")
  console.log(`OK: wrote ${join(OUT_REL, "rewrite-smoke-summary.md")} and rewrite-smoke-summary.json`)
}

const cmd = process.argv[2]
if (cmd === "prepare") await cmdPrepare()
else if (cmd === "run") await cmdRun()
else if (cmd === "measure") await cmdMeasure()
else if (cmd === "report") await cmdReport()
else {
  console.error("usage: rewrite-smoke-armc-d2-20261203.ts <prepare|run|measure|report>")
  process.exit(1)
}
