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
 * Lightweight same-seed paired Candidate-vs-Parent acceptance gate for `evolve`.
 *
 * Prevents single-generation regressions (mirror collapse, excessive switching,
 * starved tuning, over-gated core skills) from being committed as the parent of
 * subsequent generations.
 */

import { randomUUID } from "node:crypto"
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { spawnPnpmAsync } from "./async-pool.js"

export interface TournamentAcceptanceGateConfig {
  mode: "off" | "on"
  /** Even integer >= 4; total paired mirror games (candidate vs parent on deck di). Default 16. */
  mirrorGames?: number
  /** Even integer >= 0; paired cross-deck games per opponent deck dj != di against r_{r-1}. Default 8. */
  crossGamesPerOpp?: number
  /** Reject if mirror scoreRate < minMirrorScoreRate. Default 0.35. */
  minMirrorScoreRate?: number
  /** Reject if mean paired cross delta (cand - parent) < minCrossDelta. Default -0.10. */
  minCrossDelta?: number
  /** Reject if combined score rate < minCombinedScoreRate. Default 0.42. */
  minCombinedScoreRate?: number
  /** Max reflect retries upon gate rejection before keep-parent carry-forward (0..3). Default 1. */
  maxRetries?: number
}

export interface ResolvedAcceptanceGateConfig {
  mode: "off" | "on"
  mirrorGames: number
  crossGamesPerOpp: number
  minMirrorScoreRate: number
  minCrossDelta: number
  minCombinedScoreRate: number
  maxRetries: number
}

export interface GateBatchSummary {
  games: number
  wins: number
  losses: number
  draws: number
  avgRounds?: number
  actionFallbackRate?: number
}

export interface GateCrossEntry {
  oppDeckIndex: number
  candidate: GateBatchSummary
  parent: GateBatchSummary
}

export interface GateCrossDetail {
  oppDeckIndex: number
  candidateScoreRate: number
  parentScoreRate: number
  delta: number
  candidate: GateBatchSummary
  parent: GateBatchSummary
}

export interface AcceptanceGateVerdict {
  accepted: boolean
  mirrorScoreRate: number
  meanCrossDelta: number | null
  combinedScoreRate: number
  mirrorPass: boolean
  crossPass: boolean
  combinedPass: boolean
  mirror: GateBatchSummary
  crossDetails: GateCrossDetail[]
  rejectReasons: string[]
  feedbackText: string
}

export interface GateBatchRequest {
  portfolio: string
  opponentPortfolio: string
  opponentDeckCode: string
  seeds: number[]
  games: number
  outDir: string
  gameVersion: string
  giRoot: string
}

export type AcceptanceGateBatchRunner = (req: GateBatchRequest) => Promise<GateBatchSummary>

export interface AcceptanceGateOpponent {
  deckIndex: number
  deckCode: string
  portfolioPath: string
}

export interface EvaluateAcceptanceGateInput {
  candidatePortfolio: string
  parentPortfolio: string
  ownDeckCode: string
  deckIndex: number
  round: number
  attempt: number
  envLabel: string
  gameVersion: string
  seedBase: number
  giRoot: string
  gateDir: string
  config: ResolvedAcceptanceGateConfig
  opponents: readonly AcceptanceGateOpponent[]
}

const ALLOWED_KEYS = new Set([
  "mode",
  "mirrorGames",
  "crossGamesPerOpp",
  "minMirrorScoreRate",
  "minCrossDelta",
  "minCombinedScoreRate",
  "maxRetries",
])

const ACCEPTANCE_GATE_SEED_OFFSET = 60_000_000
const ACCEPTANCE_GATE_SEED_SPAN = 1_000_000
const DEFAULT_BATCH_TIMEOUT_MS = 30 * 60 * 1000

const REFLECT_SIDECAR_SUFFIXES = [
  "reflect.reflection.json",
  "reflect.harness.json",
  "reflect.reasoning.jsonl",
  "reflect.transcript.jsonl",
  "reflect.prompt.txt",
  "reflect.replay-report.json",
] as const

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function fnv1a32(input: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`
}

function formatPpDelta(delta: number): string {
  const pp = delta * 100
  return `${pp >= 0 ? "+" : ""}${pp.toFixed(1)}pp`
}

/** Validate `acceptanceGate` block from tournament config JSON. */
export function validateAcceptanceGateConfig(raw: unknown): TournamentAcceptanceGateConfig | undefined {
  if (raw === undefined) return undefined
  if (!isPlainObject(raw)) {
    throw new Error(`acceptanceGate must be an object (got ${JSON.stringify(raw)})`)
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`acceptanceGate.${key} is not supported`)
    }
  }
  if (raw.mode !== "off" && raw.mode !== "on") {
    throw new Error(`acceptanceGate.mode must be "off" or "on" (got ${JSON.stringify(raw.mode)})`)
  }
  if (raw.mode === "off") return { mode: "off" }

  const out: TournamentAcceptanceGateConfig = { mode: "on" }
  if (raw.mirrorGames !== undefined) {
    if (!Number.isInteger(raw.mirrorGames) || (raw.mirrorGames as number) < 4 || (raw.mirrorGames as number) % 2 !== 0) {
      throw new Error(`acceptanceGate.mirrorGames must be an even integer >= 4 (got ${JSON.stringify(raw.mirrorGames)})`)
    }
    out.mirrorGames = raw.mirrorGames as number
  }
  if (raw.crossGamesPerOpp !== undefined) {
    if (!Number.isInteger(raw.crossGamesPerOpp) || (raw.crossGamesPerOpp as number) < 0 || (raw.crossGamesPerOpp as number) % 2 !== 0) {
      throw new Error(`acceptanceGate.crossGamesPerOpp must be an even integer >= 0 (got ${JSON.stringify(raw.crossGamesPerOpp)})`)
    }
    out.crossGamesPerOpp = raw.crossGamesPerOpp as number
  }
  if (raw.minMirrorScoreRate !== undefined) {
    const v = raw.minMirrorScoreRate
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`acceptanceGate.minMirrorScoreRate must be within [0, 1] (got ${JSON.stringify(v)})`)
    }
    out.minMirrorScoreRate = v
  }
  if (raw.minCrossDelta !== undefined) {
    const v = raw.minCrossDelta
    if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1) {
      throw new Error(`acceptanceGate.minCrossDelta must be within [-1, 1] (got ${JSON.stringify(v)})`)
    }
    out.minCrossDelta = v
  }
  if (raw.minCombinedScoreRate !== undefined) {
    const v = raw.minCombinedScoreRate
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`acceptanceGate.minCombinedScoreRate must be within [0, 1] (got ${JSON.stringify(v)})`)
    }
    out.minCombinedScoreRate = v
  }
  if (raw.maxRetries !== undefined) {
    if (!Number.isInteger(raw.maxRetries) || (raw.maxRetries as number) < 0 || (raw.maxRetries as number) > 3) {
      throw new Error(`acceptanceGate.maxRetries must be an integer in 0..3 (got ${JSON.stringify(raw.maxRetries)})`)
    }
    out.maxRetries = raw.maxRetries as number
  }
  return out
}

/** Resolve concrete thresholds and batch sizes from optional config. */
export function resolveAcceptanceGateConfig(cfg?: TournamentAcceptanceGateConfig): ResolvedAcceptanceGateConfig {
  return {
    mode: cfg?.mode ?? "off",
    mirrorGames: cfg?.mirrorGames ?? 16,
    crossGamesPerOpp: cfg?.crossGamesPerOpp ?? 8,
    minMirrorScoreRate: cfg?.minMirrorScoreRate ?? 0.35,
    minCrossDelta: cfg?.minCrossDelta ?? -0.10,
    minCombinedScoreRate: cfg?.minCombinedScoreRate ?? 0.42,
    maxRetries: cfg?.maxRetries ?? 1,
  }
}

/** Half-point draw score rate in `[0, 1]`. */
export function scoreRateOf(stats: Pick<GateBatchSummary, "games" | "wins" | "draws">): number {
  return stats.games > 0 ? (stats.wins + 0.5 * stats.draws) / stats.games : 0.5
}

/** Derive deterministic gate seeds in a namespace disjoint from `20_000_000..29_999_999`. */
export function deriveAcceptanceGateSeeds(input: { seedBase: number; tag: string; count: number }): number[] {
  if (!Number.isInteger(input.count) || input.count < 0) {
    throw new Error(`deriveAcceptanceGateSeeds requires integer count >= 0 (got ${JSON.stringify(input.count)})`)
  }
  const start = input.seedBase + ACCEPTANCE_GATE_SEED_OFFSET + (fnv1a32(input.tag) % ACCEPTANCE_GATE_SEED_SPAN)
  return Array.from({ length: input.count }, (_, i) => start + i)
}

/** Judge candidate vs parent strength using mirror + optional cross-deck paired deltas. */
export function judgeAcceptanceGate(input: {
  mirror: GateBatchSummary
  cross?: readonly GateCrossEntry[]
  thresholds: ResolvedAcceptanceGateConfig
}): AcceptanceGateVerdict {
  const { mirror, thresholds } = input
  const mirrorScoreRate = scoreRateOf(mirror)
  const mirrorPass = mirrorScoreRate >= thresholds.minMirrorScoreRate

  const crossDetails: GateCrossDetail[] = (input.cross ?? []).map((entry) => {
    const candidateScoreRate = scoreRateOf(entry.candidate)
    const parentScoreRate = scoreRateOf(entry.parent)
    return {
      oppDeckIndex: entry.oppDeckIndex,
      candidateScoreRate,
      parentScoreRate,
      delta: candidateScoreRate - parentScoreRate,
      candidate: entry.candidate,
      parent: entry.parent,
    }
  })

  let meanCrossDelta: number | null = null
  let crossPass = true
  let combinedScoreRate = mirrorScoreRate

  if (crossDetails.length > 0) {
    meanCrossDelta = crossDetails.reduce((sum, d) => sum + d.delta, 0) / crossDetails.length
    crossPass = meanCrossDelta >= thresholds.minCrossDelta
    const clampedCrossRate = Math.max(0, Math.min(1, 0.5 + meanCrossDelta))
    combinedScoreRate = 0.5 * mirrorScoreRate + 0.5 * clampedCrossRate
  }

  const combinedPass = combinedScoreRate >= thresholds.minCombinedScoreRate
  const accepted = mirrorPass && crossPass && combinedPass

  const rejectReasons: string[] = []
  if (!mirrorPass) {
    rejectReasons.push(`mirror scoreRate ${formatPct(mirrorScoreRate)} < ${formatPct(thresholds.minMirrorScoreRate)}`)
  }
  if (!crossPass && meanCrossDelta !== null) {
    rejectReasons.push(`mean cross delta ${formatPpDelta(meanCrossDelta)} < ${formatPpDelta(thresholds.minCrossDelta)}`)
  }
  if (!combinedPass) {
    rejectReasons.push(`combined scoreRate ${formatPct(combinedScoreRate)} < ${formatPct(thresholds.minCombinedScoreRate)}`)
  }

  const lines: string[] = [
    "Candidate-vs-Parent acceptance gate result:",
    `- Verdict: ${accepted ? "ACCEPTED" : "REJECTED"} (${rejectReasons.length > 0 ? rejectReasons.join("; ") : "all checks passed"})`,
    `- Mirror (candidate vs parent, ${mirror.games}g): ${formatPct(mirrorScoreRate)} (${mirror.wins}W/${mirror.losses}L/${mirror.draws}D${mirror.avgRounds !== undefined ? `, avgRounds=${mirror.avgRounds.toFixed(2)}` : ""}), required >= ${formatPct(thresholds.minMirrorScoreRate)}`,
  ]
  if (crossDetails.length > 0 && meanCrossDelta !== null) {
    lines.push(
      `- Cross-deck vs same-generation opponents (mean Δ=${formatPpDelta(meanCrossDelta)}, required >= ${formatPpDelta(thresholds.minCrossDelta)}):`,
    )
    for (const d of crossDetails) {
      lines.push(
        `  - opp d${d.oppDeckIndex}: candidate ${formatPct(d.candidateScoreRate)} (${d.candidate.wins}W/${d.candidate.losses}L/${d.candidate.draws}D) vs parent ${formatPct(d.parentScoreRate)} (${d.parent.wins}W/${d.parent.losses}L/${d.parent.draws}D), Δ=${formatPpDelta(d.delta)}`,
      )
    }
  }
  lines.push(`- Combined scoreRate: ${formatPct(combinedScoreRate)} (required >= ${formatPct(thresholds.minCombinedScoreRate)})`)
  if (!accepted) {
    lines.push(
      "- Retry guidance: avoid tempo-losing regressions such as excessive `switchActive` rotations on low dice, over-gating core skills or tuning with `opp.threat.lethal == false`, or over-restricting elemental tuning discard selectors until tuning stalls.",
    )
  }

  return {
    accepted,
    mirrorScoreRate,
    meanCrossDelta,
    combinedScoreRate,
    mirrorPass,
    crossPass,
    combinedPass,
    mirror,
    crossDetails,
    rejectReasons,
    feedbackText: lines.join("\n"),
  }
}

async function runBatchSubprocess(req: GateBatchRequest): Promise<GateBatchSummary> {
  await mkdir(req.outDir, { recursive: true })
  const cfgPath = join(req.outDir, "batch.json")
  const summaryPath = join(req.outDir, "summary.json")
  await writeFile(
    cfgPath,
    `${JSON.stringify(
      {
        portfolio: req.portfolio,
        opponent: { type: "plan", portfolio: req.opponentPortfolio },
        opponentDeckCode: req.opponentDeckCode,
        games: req.games,
        seedBase: req.seeds[0]!,
        seeds: req.seeds,
        alternateFirstPlayer: true,
        seatPairs: true,
        concurrency: 1,
        outDir: req.outDir,
        gameVersion: req.gameVersion,
        traceSignatures: "lean",
      },
      null,
      2,
    )}\n`,
    "utf-8",
  )
  const res = await spawnPnpmAsync(["run", "plan:batch", "--", cfgPath], {
    cwd: req.giRoot,
    timeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
  })
  if (!res.ok) {
    throw new Error(`acceptance gate batch failed (${req.outDir}): ${res.output.slice(-800)}`)
  }
  return JSON.parse(await readFile(summaryPath, "utf-8")) as GateBatchSummary
}

async function readCachedSummaryIfMatching(summaryPath: string, expectedGames: number): Promise<GateBatchSummary | null> {
  try {
    const parsed = JSON.parse(await readFile(summaryPath, "utf-8")) as GateBatchSummary
    if (parsed.games === expectedGames) return parsed
    return null
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null
    throw e
  }
}

/**
 * Evaluate candidate vs parent using mirror batch first (fail-early) and
 * cached per-opponent cross-deck batches when configured.
 */
export async function evaluateAcceptanceGate(
  input: EvaluateAcceptanceGateInput,
  deps: { runBatch?: AcceptanceGateBatchRunner } = {},
): Promise<AcceptanceGateVerdict> {
  const runBatch = deps.runBatch ?? runBatchSubprocess
  const { config } = input
  const attemptDir = join(input.gateDir, `attempt-${input.attempt}`)

  const mirrorSeedCount = config.mirrorGames / 2
  const mirrorSeeds = deriveAcceptanceGateSeeds({
    seedBase: input.seedBase,
    tag: `accept-mirror|${input.envLabel}|d${input.deckIndex}|r${input.round}|a${input.attempt}`,
    count: mirrorSeedCount,
  })
  const mirror = await runBatch({
    portfolio: input.candidatePortfolio,
    opponentPortfolio: input.parentPortfolio,
    opponentDeckCode: input.ownDeckCode,
    seeds: mirrorSeeds,
    games: config.mirrorGames,
    outDir: join(attemptDir, "mirror"),
    gameVersion: input.gameVersion,
    giRoot: input.giRoot,
  })

  if (scoreRateOf(mirror) < config.minMirrorScoreRate) {
    return judgeAcceptanceGate({ mirror, thresholds: config })
  }

  const cross: GateCrossEntry[] = []
  if (config.crossGamesPerOpp > 0 && input.opponents.length > 0) {
    const crossSeedCount = config.crossGamesPerOpp / 2
    for (const opp of input.opponents) {
      const crossSeeds = deriveAcceptanceGateSeeds({
        seedBase: input.seedBase,
        tag: `accept-cross|${input.envLabel}|d${input.deckIndex}|opp${opp.deckIndex}|r${input.round}`,
        count: crossSeedCount,
      })

      const parentDir = join(input.gateDir, "parent-cross", `opp-${opp.deckIndex}`)
      const parentSummaryPath = join(parentDir, "summary.json")
      let parentSummary = await readCachedSummaryIfMatching(parentSummaryPath, config.crossGamesPerOpp)
      if (parentSummary === null) {
        parentSummary = await runBatch({
          portfolio: input.parentPortfolio,
          opponentPortfolio: opp.portfolioPath,
          opponentDeckCode: opp.deckCode,
          seeds: crossSeeds,
          games: config.crossGamesPerOpp,
          outDir: parentDir,
          gameVersion: input.gameVersion,
          giRoot: input.giRoot,
        })
        if ((await readCachedSummaryIfMatching(parentSummaryPath, config.crossGamesPerOpp)) === null) {
          await mkdir(parentDir, { recursive: true })
          await writeFile(parentSummaryPath, `${JSON.stringify(parentSummary, null, 2)}\n`, "utf-8")
        }
      }

      const candidateSummary = await runBatch({
        portfolio: input.candidatePortfolio,
        opponentPortfolio: opp.portfolioPath,
        opponentDeckCode: opp.deckCode,
        seeds: crossSeeds,
        games: config.crossGamesPerOpp,
        outDir: join(attemptDir, `cross-opp-${opp.deckIndex}`),
        gameVersion: input.gameVersion,
        giRoot: input.giRoot,
      })
      cross.push({ oppDeckIndex: opp.deckIndex, candidate: candidateSummary, parent: parentSummary })
    }
  }

  return judgeAcceptanceGate({ mirror, cross, thresholds: config })
}

async function copyIfExists(src: string, dst: string): Promise<void> {
  try {
    await copyFile(src, dst)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
  }
}

async function copyReflectSidecars(srcDir: string, dstDir: string, round: number): Promise<void> {
  for (const name of [...REFLECT_SIDECAR_SUFFIXES, `reflect.harness.r${round}.json`]) {
    await copyIfExists(join(srcDir, name), join(dstDir, name))
  }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
  await rename(tmp, path)
}

/** Publish a gate-accepted staged reflect output directory into `portfolioDir`. */
export async function publishStagedPortfolio(input: {
  stageDir: string
  portfolioDir: string
  round: number
}): Promise<void> {
  const { stageDir, portfolioDir, round } = input
  const manifestName = `portfolio.r${round}.json`
  const stageManifestPath = join(stageDir, manifestName)
  await loadPortfolioWithValidation(stageManifestPath)

  const manifestRaw = await readFile(stageManifestPath, "utf-8")
  const manifest = JSON.parse(manifestRaw) as {
    generalPlan: string
    singles: Array<{ planRef: string }>
  }

  const relFiles = [manifest.generalPlan, ...manifest.singles.map((s) => s.planRef)]
  for (const rel of relFiles) {
    const src = join(stageDir, rel)
    const dst = join(portfolioDir, rel)
    await mkdir(dirname(dst), { recursive: true })
    await copyFile(src, dst)
  }

  const targetManifestPath = join(portfolioDir, manifestName)
  await mkdir(portfolioDir, { recursive: true })
  await writeFile(targetManifestPath, manifestRaw, "utf-8")
  await atomicWriteJson(join(portfolioDir, "portfolio.json"), manifest)
  await copyReflectSidecars(stageDir, portfolioDir, round)
  await loadPortfolioWithValidation(targetManifestPath)
}

/** Carry parent plans forward unchanged to `portfolio.r<round>.json` when gate rejects all candidates. */
export async function carryForwardParentPortfolio(input: {
  portfolioDir: string
  parentManifestPath: string
  round: number
  latestStageDir?: string
}): Promise<void> {
  const { portfolioDir, parentManifestPath, round, latestStageDir } = input
  await loadPortfolioWithValidation(parentManifestPath)

  const parentDir = dirname(parentManifestPath)
  const parent = JSON.parse(await readFile(parentManifestPath, "utf-8")) as {
    version: string
    generalPlan: string
    singles: Array<{ label: string; opponentDeckCode: string; planRef: string }>
    [k: string]: unknown
  }

  const rewriteRef = (rel: string): string =>
    /\.r\d+\.json$/.test(rel) ? rel.replace(/\.r\d+\.json$/, `.r${round}.json`) : `${rel}.r${round}.json`

  const nextGeneral = rewriteRef(parent.generalPlan)
  await mkdir(dirname(join(portfolioDir, nextGeneral)), { recursive: true })
  await copyFile(join(parentDir, parent.generalPlan), join(portfolioDir, nextGeneral))

  const nextSingles = await Promise.all(
    parent.singles.map(async (s) => {
      const nextRef = rewriteRef(s.planRef)
      await mkdir(dirname(join(portfolioDir, nextRef)), { recursive: true })
      await copyFile(join(parentDir, s.planRef), join(portfolioDir, nextRef))
      return { ...s, planRef: nextRef }
    }),
  )

  const nextManifest = {
    ...parent,
    generalPlan: nextGeneral,
    singles: nextSingles,
  }
  const targetManifestPath = join(portfolioDir, `portfolio.r${round}.json`)
  await mkdir(portfolioDir, { recursive: true })
  await writeFile(targetManifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf-8")
  await atomicWriteJson(join(portfolioDir, "portfolio.json"), nextManifest)

  if (latestStageDir !== undefined) {
    await copyReflectSidecars(latestStageDir, portfolioDir, round)
  }
  await loadPortfolioWithValidation(targetManifestPath)
}
