// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Read-only frozen evidence analysis and next-round budget options. */

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"

function requiredArg(name: string): string {
  const index = process.argv.indexOf(name)
  const value = index < 0 ? undefined : process.argv[index + 1]
  if (value === undefined) throw new Error(`missing ${name}`)
  return value
}

async function filesBelow(root: string): Promise<string[]> {
  const out: string[] = []
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) out.push(path)
    }
  }
  await visit(root)
  return out
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8"))
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function emptyUsage(): any {
  return { requests: 0, promptTokens: 0, completionTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0 }
}

function addUsage(target: any, usage: any): void {
  const prompt = numberOrZero(usage.prompt_tokens)
  const completion = numberOrZero(usage.completion_tokens)
  const cached = usage.prompt_cache_hit_tokens !== undefined
    ? numberOrZero(usage.prompt_cache_hit_tokens)
    : numberOrZero(usage.prompt_tokens_details?.cached_tokens)
  const miss = usage.prompt_cache_miss_tokens !== undefined
    ? numberOrZero(usage.prompt_cache_miss_tokens)
    : prompt - cached
  target.requests += 1
  target.promptTokens += prompt
  target.completionTokens += completion
  target.cacheHitTokens += cached
  target.cacheMissTokens += miss
}

function cnyOf(usage: any, cached: boolean): number {
  const input = cached ? usage.cacheMissTokens * 2 + usage.cacheHitTokens * 0.04 : usage.promptTokens * 2
  return Math.round((input + usage.completionTokens * 8) / 1e6 * 1e6) / 1e6
}

function scaledUsage(usage: any, ratio: number, requestFactor = 1): any {
  return {
    requests: usage.requests * requestFactor,
    promptTokens: Math.round(usage.promptTokens * ratio * requestFactor),
    completionTokens: Math.round(usage.completionTokens * requestFactor),
    cacheHitTokens: Math.round(usage.cacheHitTokens * ratio * requestFactor),
    cacheMissTokens: Math.round(usage.cacheMissTokens * ratio * requestFactor),
  }
}

function sumUsage(usages: readonly any[]): any {
  const out = emptyUsage()
  for (const usage of usages) {
    for (const key of Object.keys(out)) out[key] += usage[key]
  }
  return out
}

function singleGames(rounds: number, per: number, training: number): number {
  return (2 + 3 * rounds) * per * (training + 2)
}

function populationGames(generations: number, per: number, training: number, confirmGames: number): number {
  const quick = 16
  const n0 = 4
  const k = 3
  const cold = n0 * quick + Math.min(n0, k) * (confirmGames - quick) + Math.min(n0, k) * 2 * per
  let evolution = 0
  for (let generation = 1; generation <= generations; generation++) {
    const children = generation % 3 === 0 ? 2 : 3
    evolution += (k + 1) * quick + children * quick + (k + 1) * (confirmGames - quick) + (k + 1) * 2 * per
  }
  return cold + evolution + (generations + 1) * per * (training + 2)
}

function costRange(point: any): any {
  const noCache = cnyOf(point, false)
  const cacheAware = cnyOf(point, true)
  return {
    pointEstimate: { noCacheCny: noCache, observedCacheRateCny: cacheAware },
    perArmIllustrativeRangeAtOneToTwoTimesObservedCalls: {
      noCacheCny: [noCache, Math.round(noCache * 2e6) / 1e6],
      observedCacheRateCny: [cacheAware, Math.round(cacheAware * 2e6) / 1e6],
    },
    fourArmIllustrativeRange: {
      noCacheCny: [Math.round(noCache * 4e6) / 1e6, Math.round(noCache * 8e6) / 1e6],
      observedCacheRateCny: [Math.round(cacheAware * 4e6) / 1e6, Math.round(cacheAware * 8e6) / 1e6],
    },
  }
}

const frozen = resolve(requiredArg("--frozen"))
const benchmarkPath = resolve(requiredArg("--benchmark"))
const outDir = resolve(requiredArg("--out"))
await mkdir(outDir)
const benchmark = await readJson(benchmarkPath)
const runDir = join(frozen, "out/v3-mental")
const byStage: Record<string, any> = { author: emptyUsage(), fast: emptyUsage(), slow: emptyUsage() }
const fastRounds: Record<string, any> = {}
for (const file of await filesBelow(runDir)) {
  if (!file.endsWith(".transcript.jsonl")) continue
  const rel = relative(runDir, file).replace(/\\/g, "/")
  const stage = rel.startsWith("author/") ? "author" : /^r[1245]\//.test(rel) ? "fast" : /^r[36]\//.test(rel) ? "slow" : null
  if (stage === null) continue
  const round = /^r(\d+)\//.exec(rel)?.[1]
  if (round !== undefined && stage === "fast") fastRounds[round] ??= emptyUsage()
  for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
    if (line.trim() === "") continue
    const usage = JSON.parse(line).usage
    addUsage(byStage[stage], usage)
    if (round !== undefined && stage === "fast") addUsage(fastRounds[round], usage)
  }
}
const totals = sumUsage(Object.values(byStage))
const observedHitRate = totals.cacheHitTokens / totals.promptTokens
const r1Ratio = benchmark.after.r1.userBytes / benchmark.before.r1.userBytes
const r3GeneralRatio = benchmark.after.r3General.userBytes / benchmark.before.r3General.userBytes
const r3SingleRatio = benchmark.after.r3Single.userBytes / benchmark.before.r3Single.userBytes
const r3Rewrite = await readFile(join(runDir, "r3/proposal/rewrite.v3.general.transcript.jsonl"), "utf8")
const r3Single = await readFile(join(runDir, "r3/proposal/rewrite.v3.single.train.transcript.jsonl"), "utf8")
async function firstPromptTokensOf(path: string): Promise<number> {
  const first = (await readFile(path, "utf8")).split(/\r?\n/).find((line) => line.trim() !== "")
  if (first === undefined) throw new Error(`empty transcript: ${path}`)
  return numberOrZero(JSON.parse(first).usage.prompt_tokens)
}
const firstPromptTokens = {
  r1: await firstPromptTokensOf(join(runDir, "r1/proposal/reflect.transcript.jsonl")),
  r3General: await firstPromptTokensOf(join(runDir, "r3/proposal/rewrite.v3.general.transcript.jsonl")),
  r3Single: await firstPromptTokensOf(join(runDir, "r3/proposal/rewrite.v3.single.train.transcript.jsonl")),
}
const r3GeneralUsage = emptyUsage()
const r3SingleUsage = emptyUsage()
for (const line of r3Rewrite.split(/\r?\n/)) if (line.trim()) addUsage(r3GeneralUsage, JSON.parse(line).usage)
for (const line of r3Single.split(/\r?\n/)) if (line.trim()) addUsage(r3SingleUsage, JSON.parse(line).usage)
const fastAfter = scaledUsage(byStage.fast, r1Ratio)
const slowR3After = sumUsage([scaledUsage(r3GeneralUsage, r3GeneralRatio), scaledUsage(r3SingleUsage, r3SingleRatio)])
const fullSingleAfter = sumUsage([
  byStage.author,
  scaledUsage(fastAfter, 1, 6 / 4),
  scaledUsage(slowR3After, 1, 2),
])
const fullSingleBeforeCompleteEstimate = sumUsage([
  byStage.author,
  scaledUsage(byStage.fast, 1, 6 / 4),
  scaledUsage(sumUsage([r3GeneralUsage, r3SingleUsage]), 1, 2),
])
const optionBAfter = sumUsage([
  byStage.author,
  scaledUsage(fastAfter, 1, 5 / 4),
  scaledUsage(slowR3After, 1, 2),
])
const gates = []
for (let round = 1; round <= 5; round++) {
  const gate = await readJson(join(runDir, `r${round}/gate.json`))
  gates.push({
    round,
    mode: gate.path.mode,
    decision: gate.gate.decision,
    guard: gate.gate.guard,
    pools: gate.gate.pools.map((pool: any) => ({
      label: pool.label,
      kind: pool.kind,
      n: pool.n,
      meanDiffPp: pool.reading?.meanDiffPp ?? null,
      mde80Pp: pool.reading?.mde80Pp ?? null,
      ci: pool.reading?.ci ?? null,
      sign: pool.reading?.sign ?? null,
    })),
  })
}
const mdes = gates.flatMap((gate) => gate.pools.filter((pool: any) => pool.kind === "evolution").map((pool: any) => pool.mde80Pp).filter((value: number | null) => value !== null))
const allMdes = gates.flatMap((gate) => gate.pools.map((pool: any) => pool.mde80Pp).filter((value: number | null) => value !== null))
const mdeRange = [Math.min(...mdes), Math.max(...mdes)]
const allMdeRange = [Math.min(...allMdes), Math.max(...allMdes)]
const hardCaps = { "v3-mental": 20, "v3-tool": 20, "v3-me-mental": 22, "v3-me-tool": 22 }
const common = {
  recommendedResourceCaps: { calls: 180, tokens: 24_000_000 },
  recommendedHardCapsCny: { perArm: hardCaps, total: 84 },
  reservationRule: "reserve all input at uncached price; observed cache rate is not an authorization assumption",
  note: "Only V3-Mental was measured. Ranges at one to two times its observed calls are planning scenarios, not measured Tool or population costs.",
}
const options = [
  {
    id: "A-current-schedule",
    classification: "configuration-only; no gate contract change",
    crnGamesPerOpponentPerRound: 16,
    singleRounds: 8,
    populationGenerations: 3,
    populationConfirmGames: 32,
    trainingOpponents: 1,
    singleGameUpperBound: singleGames(8, 16, 1),
    populationGameUpperBound: populationGames(3, 16, 1, 32),
    evolutionPairsPerOpponent: 16,
    observedMde80PpRange: mdeRange,
    costPlanning: { ...costRange(fullSingleAfter), ...common, recommendedResourceCaps: { ...common.recommendedResourceCaps, games: 1408 } },
  },
  {
    id: "B-crn32-equal-upper-2208",
    classification: "configuration-only; CRN=32 and C=48, existing strict gate unchanged",
    crnGamesPerOpponentPerRound: 32,
    singleRounds: 7,
    populationGenerations: 3,
    populationConfirmGames: 48,
    trainingOpponents: 1,
    singleGameUpperBound: singleGames(7, 32, 1),
    populationGameUpperBound: populationGames(3, 32, 1, 48),
    evolutionPairsPerOpponent: 32,
    projectedMde80Pp: mdeRange.map((value) => Math.round(value / Math.sqrt(2) * 100) / 100),
    costPlanning: { ...costRange(optionBAfter), ...common, recommendedResourceCaps: { ...common.recommendedResourceCaps, games: 2304 } },
  },
  {
    id: "C-two-training-opponents",
    classification: "configuration matrix change requiring a new frozen active training tree; no gate formula change",
    crnGamesPerOpponentPerRound: 16,
    singleRounds: 7,
    populationGenerations: 3,
    populationConfirmGames: 40,
    trainingOpponents: 2,
    singleGameUpperBound: singleGames(7, 16, 2),
    populationGameUpperBound: populationGames(3, 16, 2, 40),
    evolutionPairsMergedAcrossTwoTrainingOpponents: 32,
    publicReferencePairsRemain: 16,
    projectedMde80PpAt32MergedPairs: mdeRange.map((value) => Math.round(value / Math.sqrt(2) * 100) / 100),
    costPlanning: {
      pointEstimate: null,
      reason: "Two evidence groups were not benchmarked; use option A ranges until a zero-cost prompt benchmark is run.",
      illustrativeRangeFromOptionA: costRange(fullSingleAfter),
      ...common,
      recommendedResourceCaps: { ...common.recommendedResourceCaps, games: 1536 },
    },
  },
]
const report = {
  schema: "v3-offline-replan/1",
  remoteModelRequests: 0,
  frozenInput: frozen,
  measuredUsage: { totals, byStage, fastRounds },
  cache: {
    observedHitRate,
    officialPeakPricesPerMillion: { uncachedInput: 2, cachedInput: 0.04, output: 8 },
    noCacheCny: cnyOf(totals, false),
    cacheAwareHistoricalRecalculationCny: cnyOf(totals, true),
    notSupplierInvoice: true,
  },
  promptBenchmark: {
    before: benchmark.before,
    after: benchmark.after,
    userPayloadTargetBytes: 180000,
    userPayloadChecks: benchmark.userBudgetChecks,
    estimatedFirstRequestTokens: Object.fromEntries(["r1", "r3General", "r3Single"].map((key) => [key, {
      beforeActualPromptTokens: firstPromptTokens[key as keyof typeof firstPromptTokens],
      afterEstimatedPromptTokens: Math.round(firstPromptTokens[key as keyof typeof firstPromptTokens] * benchmark.after[key].userBytes / benchmark.before[key].userBytes),
      method: "before actual first-request prompt tokens scaled by after/before user payload bytes; not a new remote measurement",
    }])),
    fullPromptFilesIncludeUnchangedSystemText: true,
  },
  fullSingleScheduleModel: {
    callsAfter: fullSingleAfter.requests,
    beforeFixEstimatedUsageForEightRounds: fullSingleBeforeCompleteEstimate,
    afterFixEstimatedUsageForEightRounds: fullSingleAfter,
    beforeFixEstimatedNoCacheCny: cnyOf(fullSingleBeforeCompleteEstimate, false),
    afterFixEstimatedNoCacheCny: cnyOf(fullSingleAfter, false),
    afterFixEstimatedObservedCacheRateCny: cnyOf(fullSingleAfter, true),
    maxObservedFullPromptBytesAfter: Math.max(...Object.values(benchmark.after).map((row: any) => row.totalBytes)),
    perCallReservationUpperAtMaxObservedPromptCny: (Math.max(...Object.values(benchmark.after).map((row: any) => row.totalBytes)) * 2 + 65536 * 8) / 1e6,
    assumptions: [
      "Author usage is unchanged.",
      "Fast r7/r8 use the measured r1/r2/r4/r5 mean after the r1 prompt scaling.",
      "The second slow round uses the complete r3 General plus Single distribution after per-layer prompt scaling.",
      "Observed cache hit rate is reused only for an estimate; reserveCall never assumes it.",
    ],
  },
  gatePower: { gates, observedMde80PpRangeAt16Pairs: mdeRange, observedAllPoolMde80PpRangeAt16Pairs: allMdeRange, projectedMde80PpRangeAt32Pairs: mdeRange.map((value) => value / Math.sqrt(2)) },
  options,
  methodologyDecisionsRequiringHumanApproval: [
    "Changing the strict inconclusive keep-parent rule or its zero-bound comparison.",
    "Merging public references into the evolution pool or changing minimum pair requirements.",
    "Reusing the previous experiment outputs as a new run or authorizing any remote call before a new registration.",
  ],
}
await writeFile(join(outDir, "offline-replan.json"), `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" })
await writeFile(join(outDir, "prompt-benchmark.json"), `${JSON.stringify(benchmark, null, 2)}\n`, { flag: "wx" })
console.log(JSON.stringify({ out: join(outDir, "offline-replan.json"), cache: report.cache, fullSingleScheduleModel: report.fullSingleScheduleModel, gatePower: report.gatePower.observedMde80PpRangeAt16Pairs, options: options.map((option) => ({ id: option.id, single: option.singleGameUpperBound, population: option.populationGameUpperBound, cost: option.costPlanning.pointEstimate })) }, null, 2))
