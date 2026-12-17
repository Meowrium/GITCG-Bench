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

/** Offline metadata-only report for the formal multigen four-arm experiment. */

import { createHash } from "node:crypto"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { pairedReadingOf, seedPairOf, type GateSeedPairReading, type GateSideGame } from "../../src/runtime/plan-oneshot/plan-gate.js"
import { auditV3SandboxRepairs, type V3SandboxCallRecord } from "../../src/runtime/plan-oneshot/cli/v3-sandbox-correction.js"

const ARMS = ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"] as const
const OPPONENTS = ["train", "pub-a", "pub-b"] as const
const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")
const isPopulation = (arm: string): boolean => arm.startsWith("v3-me-")

async function readJson<T = any>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T
}

async function optionalJson<T = any>(path: string): Promise<T | null> {
  try {
    return await readJson<T>(path)
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null
    throw error
  }
}

async function filesBelow(root: string): Promise<string[]> {
  const output: string[] = []
  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) await visit(path)
      else if (entry.isFile()) output.push(path)
    }
  }
  await visit(root)
  return output
}

function winRateOf(row: { wins: number; losses: number }): number | null {
  return row.wins + row.losses > 0 ? row.wins / (row.wins + row.losses) : null
}

function summarizeGames(games: readonly { winner: 0 | 1 | null; planSide: 0 | 1 }[]): {
  games: number; wins: number; losses: number; draws: number; winRate: number | null; scoreRate: number | null
} {
  const wins = games.filter((game) => game.winner === game.planSide).length
  const draws = games.filter((game) => game.winner === null).length
  const losses = games.length - wins - draws
  return {
    games: games.length,
    wins,
    losses,
    draws,
    winRate: winRateOf({ wins, losses }),
    scoreRate: games.length > 0 ? (wins + draws * 0.5) / games.length : null,
  }
}

async function ratingOf(runDir: string, arm: string, round: number): Promise<unknown> {
  const ratingDir = join(runDir, `${isPopulation(arm) ? "g" : "r"}${round}`, "rating")
  const ledger = await optionalJson<any>(join(ratingDir, "rating-ledger.json"))
  if (ledger !== null) {
    const byOpponent: Record<string, unknown> = {}
    for (const opponent of OPPONENTS) {
      const rows = (ledger.rows as any[]).filter((row) => row.opponentId === opponent)
      const wins = rows.reduce((sum, row) => sum + row.candidateWins, 0)
      const losses = rows.reduce((sum, row) => sum + row.candidateLosses, 0)
      const draws = rows.reduce((sum, row) => sum + row.draws, 0)
      byOpponent[opponent] = { games: wins + losses + draws, wins, losses, draws, winRate: winRateOf({ wins, losses }), seeds: rows.map((row) => row.seed) }
    }
    return { round, pool: ledger.poolId, matches: ledger.matches, byOpponent }
  }
  const byOpponent: Record<string, unknown> = {}
  const entries = await readdir(ratingDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const opponent = OPPONENTS.find((id) => entry.name.endsWith(`-${id}`))
    if (opponent === undefined) continue
    const summary = await optionalJson<any>(join(ratingDir, entry.name, "summary.json"))
    if (summary === null) continue
    byOpponent[opponent] = {
      games: summary.games,
      wins: summary.wins,
      losses: summary.losses,
      draws: summary.draws,
      winRate: winRateOf(summary),
      seeds: summary.seeds,
    }
  }
  return { round, pool: Object.values(byOpponent)[0] !== undefined ? `V${round}` : null, byOpponent }
}

export async function singleEvolutionOf(runDir: string, rounds: number): Promise<unknown> {
  const fast = { triggers: 0, childrenProduced: 0, adopted: 0, rounds: [] as unknown[] }
  const slow = { triggers: 0, childrenProduced: 0, adopted: 0, rounds: [] as unknown[] }
  for (let round = 1; round <= rounds; round++) {
    const gate = await optionalJson<any>(join(runDir, `r${round}`, "gate.json"))
    if (gate !== null) {
      const bucket = gate.path.mode === "slow" ? slow : fast
      bucket.triggers += 1
      bucket.childrenProduced += gate.child?.produced === false || gate.child?.behaviorId == null ? 0 : 1
      if (gate.gate.decision === "adopt") bucket.adopted += 1
      bucket.rounds.push({ round, decision: gate.gate.decision, guard: gate.gate.guard, childBehaviorId: gate.child.behaviorId })
      continue
    }
    // A budget stop can happen after the scheduler selected a path but before a child/gate exists.
    // Count that trigger without inventing a child or an adoption result.
    const slowHarness = await optionalJson(join(runDir, `r${round}`, "proposal", "rewrite.v3.general.harness.json"))
    const fastHarness = await optionalJson(join(runDir, `r${round}`, "proposal", "reflect.harness.json"))
    if (slowHarness === null && fastHarness === null) continue
    const bucket = slowHarness !== null ? slow : fast
    bucket.triggers += 1
    bucket.rounds.push({ round, decision: "not-produced", guard: "execution-incomplete", childBehaviorId: null })
  }
  return { fast, slow }
}

export async function populationEvidenceOf(runDir: string, summary: any): Promise<unknown> {
  const files = await filesBelow(join(runDir, "history"))
  const events = [] as any[]
  for (const file of files.filter((path) => /event-\d+\.json$/.test(path)).sort()) events.push(await readJson(file))
  const lineage = events.filter((event) => event.kind === "lineage")
  const origins = ["author", "crossover", "mutate", "metaInject"] as const
  const childrenByOrigin = Object.fromEntries(origins.map((origin) => [origin, new Set(lineage.filter((event) => event.origin === origin).map((event) => event.candidateId)).size]))
  const championIds = new Set(events.filter((event) => event.kind === "champion").map((event) => event.candidateId))
  const adoptedChildrenByOrigin = Object.fromEntries(origins.map((origin) => [origin, new Set(lineage.filter((event) => event.origin === origin && championIds.has(event.candidateId)).map((event) => event.candidateId)).size]))
  const errorEvents = events.filter((event) => event.kind === "error")
  const errByStage: Record<string, number> = {}
  const errByCode: Record<string, number> = {}
  for (const event of errorEvents) {
    errByStage[event.stage] = (errByStage[event.stage] ?? 0) + 1
    errByCode[event.code] = (errByCode[event.code] ?? 0) + 1
  }
  const generations = (summary.generations ?? []).map((row: any) => ({
    generation: row.generation,
    stage: row.stage,
    children: row.children,
    parentPool: Array.isArray(row.parentPool) ? row.parentPool : null,
    championAdopted: row.adopted,
    guard: row.guard,
    spent: row.spent,
  }))
  const originByCandidate = new Map(lineage.map((event) => [event.candidateId, event.origin as string]))
  const parentPoolSelectionsByOrigin = Object.fromEntries(origins.map((origin) => [origin, 0]))
  const parentPoolUniqueIds = new Map<string, Set<string>>(origins.map((origin) => [origin, new Set<string>()]))
  for (const generation of generations) {
    for (const candidateId of generation.parentPool ?? []) {
      const origin = originByCandidate.get(candidateId)
      if (origin === undefined || !(origin in parentPoolSelectionsByOrigin)) continue
      parentPoolSelectionsByOrigin[origin] += 1
      parentPoolUniqueIds.get(origin)!.add(candidateId)
    }
  }
  const parentPoolUniqueCandidatesByOrigin = Object.fromEntries(origins.map((origin) => [origin, parentPoolUniqueIds.get(origin)!.size]))
  const parentPool = {
    persisted: generations.every((generation: { parentPool: readonly string[] | null }) => Array.isArray(generation.parentPool)),
    selectionsByOrigin: parentPoolSelectionsByOrigin,
    uniqueCandidatesByOrigin: parentPoolUniqueCandidatesByOrigin,
    note: "selectionsByOrigin counts generation-candidate entries; championAdopted is a separate gate outcome",
  }
  const me = {
    insightTriggered: generations.some((row: any) => row.stage === "me") ? 1 : 0,
    metaInjectChildren: childrenByOrigin.metaInject,
    metaInjectAdopted: adoptedChildrenByOrigin.metaInject,
  }
  return {
    generations,
    parentPool,
    childrenByOrigin,
    adoptedChildrenByOrigin,
    championAdoptions: events.filter((event) => event.kind === "champion").length,
    sharedHistoryErr: errorEvents.length,
    errByStage,
    errByCode,
    me,
  }
}

function sandboxRecordIdentity(record: V3SandboxCallRecord): string {
  // 同一调用可能同时写入 harness 与 sandbox-audit。诊断时长和脱敏说明不是调用身份。
  return JSON.stringify({
    seq: record.seq,
    turn: record.turn,
    tool: record.tool,
    scenario: record.scenario,
    steps: record.steps,
    accepted: record.accepted,
    code: record.code,
    requestedSteps: record.requestedSteps,
    reportedSteps: record.reportedSteps,
    firstFailureIndex: record.firstFailureIndex,
    draftDigest: record.draftDigest,
  })
}

export async function sandboxOf(runDir: string): Promise<any> {
  const files = await filesBelow(runDir)
  // 只在同一阶段/算子目录内合并 harness 与旁档；跨轮次同载荷仍是不同探测。
  const stageScopeOf = (file: string): string => relative(runDir, dirname(file)).replace(/\\/g, "/")
  const byIdentity = new Map<string, V3SandboxCallRecord>()
  const duplicateCopies: string[] = []
  let declaredCorGranted = 0
  for (const file of files) {
    if (file.endsWith(".harness.json")) {
      const harness = await readJson<any>(file)
      const sandbox = harness.sandbox
      if (sandbox === undefined) continue
      declaredCorGranted += sandbox.corGranted ?? 0
      for (const record of Array.isArray(sandbox.records) ? sandbox.records as V3SandboxCallRecord[] : []) {
        const identity = `${stageScopeOf(file)}\u0000${sandboxRecordIdentity(record)}`
        if (byIdentity.has(identity)) duplicateCopies.push(relative(runDir, file))
        else byIdentity.set(identity, record)
      }
    } else if (file.endsWith("sandbox-audit.json")) {
      const audit = await readJson<any>(file)
      if (!Array.isArray(audit.records)) continue
      for (const record of audit.records as V3SandboxCallRecord[]) {
        const identity = `${stageScopeOf(file)}\u0000${sandboxRecordIdentity(record)}`
        if (byIdentity.has(identity)) duplicateCopies.push(relative(runDir, file))
        else byIdentity.set(identity, record)
      }
    }
  }
  const unique = [...byIdentity.values()]
  const accepted = unique.filter((record) => record.accepted).length
  const rejected = unique.filter((record) => !record.accepted).length
  const corGranted = accepted
  const repairEvidence = auditV3SandboxRepairs(unique)
  return {
    accepted,
    rejected,
    corGranted,
    declaredCorGranted,
    records: unique.length,
    duplicateCopiesRemoved: duplicateCopies.length,
    failedSteps: unique.reduce((sum, record) => sum + record.steps.filter((step) => !step.ok).length, 0),
    recordsWithFailure: unique.filter((record) => record.steps.some((step) => !step.ok)).length,
    repairEvidence,
  }
}

function usageCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null
}

function cachedTokensOfUsage(usage: Record<string, unknown>, prompt: number): number | null {
  const hit = usageCount(usage.prompt_cache_hit_tokens)
  const miss = usageCount(usage.prompt_cache_miss_tokens)
  if (hit !== null && miss !== null && hit + miss === prompt) return hit
  const details = usage.prompt_tokens_details
  if (typeof details === "object" && details !== null && !Array.isArray(details)) {
    const cached = usageCount((details as Record<string, unknown>).cached_tokens)
    if (cached !== null && cached <= prompt) return cached
  }
  return null
}

/** Transcript usage is read for metadata only; no model response text enters the report. */
export async function costReadoutOf(runDir: string, ledger: any): Promise<any> {
  const transcripts = (await filesBelow(runDir)).filter((file) => file.endsWith(".transcript.jsonl"))
  let requests = 0
  let usageComplete = true
  let cacheBreakdownComplete = true
  let promptTokens = 0
  let completionTokens = 0
  let promptCacheHitTokens = 0
  let promptCacheMissTokens = 0
  for (const file of transcripts) {
    for (const line of (await readFile(file, "utf8")).split(/\r?\n/)) {
      if (line.trim() === "") continue
      requests += 1
      let record: any
      try {
        record = JSON.parse(line)
      } catch {
        usageComplete = false
        cacheBreakdownComplete = false
        continue
      }
      const usage = record.usage
      if (typeof usage !== "object" || usage === null || Array.isArray(usage)) {
        usageComplete = false
        cacheBreakdownComplete = false
        continue
      }
      const prompt = usageCount(usage.prompt_tokens)
      const completion = usageCount(usage.completion_tokens)
      if (prompt === null || completion === null) {
        usageComplete = false
        cacheBreakdownComplete = false
        continue
      }
      promptTokens += prompt
      completionTokens += completion
      const cached = cachedTokensOfUsage(usage, prompt)
      if (cached === null) {
        cacheBreakdownComplete = false
      } else {
        promptCacheHitTokens += cached
        promptCacheMissTokens += prompt - cached
      }
    }
  }
  const model = ledger.config.allowedModels[0] as string | undefined
  const pricing = model === undefined ? undefined : ledger.config.pricing[model]
  const unresolvedCny = ledger.totals.cnyUpperBound + (ledger.open as any[]).filter((entry) => entry.kind === "call").reduce((sum, entry) => sum + entry.cny, 0)
  const ledgerSettledCalls = ledger.totals.callsSettled as number
  const requestCoverageComplete = requests === ledgerSettledCalls
  const noCacheCny = usageComplete && requestCoverageComplete && ledger.totals.callsModelMismatch === 0 && ledger.totals.callsModelUnverifiable === 0 && pricing !== undefined
    ? Math.round(((promptTokens * pricing.inputCnyPerMillionTokens + completionTokens * pricing.outputCnyPerMillionTokens) / 1e6 + unresolvedCny) * 1e6) / 1e6
    : null
  const cacheAwareCny = noCacheCny !== null && requestCoverageComplete && cacheBreakdownComplete && pricing?.cachedInputCnyPerMillionTokens !== undefined
    ? Math.round(((promptCacheMissTokens * pricing.inputCnyPerMillionTokens + promptCacheHitTokens * pricing.cachedInputCnyPerMillionTokens + completionTokens * pricing.outputCnyPerMillionTokens) / 1e6 + unresolvedCny) * 1e6) / 1e6
    : null
  return {
    transcriptFiles: transcripts.length,
    requests,
    ledgerSettledCalls,
    requestCoverageComplete,
    usageComplete,
    cacheBreakdownComplete,
    promptTokens,
    completionTokens,
    promptCacheHitTokens,
    promptCacheMissTokens,
    cacheHitRate: requestCoverageComplete && promptTokens > 0 && cacheBreakdownComplete ? promptCacheHitTokens / promptTokens : null,
    transcriptCacheHitRate: promptTokens > 0 && cacheBreakdownComplete ? promptCacheHitTokens / promptTokens : null,
    cnySettledActual: ledger.totals.cnySpent,
    cnyNoCacheEstimate: noCacheCny,
    cnyCacheAwareEstimate: cacheAwareCny,
  }
}

function comparisonPairs(base: readonly GateSideGame[], revised: readonly GateSideGame[]): GateSeedPairReading[] {
  const key = (game: GateSideGame): string => `${game.seed}:${game.planSide}`
  const left = new Map(base.map((game) => [key(game), game]))
  const right = new Map(revised.map((game) => [key(game), game]))
  const keys = [...left.keys()].filter((item) => right.has(item)).sort()
  if (keys.length !== base.length || keys.length !== revised.length || left.size !== base.length || right.size !== revised.length) {
    throw new Error(`H pairing mismatch: base=${base.length} revised=${revised.length} shared=${keys.length}`)
  }
  return keys.map((item) => seedPairOf(left.get(item)!, right.get(item)!))
}

async function heldoutDetails(expDir: string, trajectory: any): Promise<any> {
  const finalRows = ARMS.map((arm) => {
    const rows = trajectory.rows.filter((row: any) => row.arm === arm)
    return rows.sort((a: any, b: any) => a.round - b.round).at(-1) ?? null
  })
  const gamesByArm = new Map<string, Map<string, GateSideGame[]>>()
  const arms: Record<string, unknown> = {}
  for (const row of finalRows) {
    if (row === null) continue
    const behavior = row.behaviorId as string
    const byOpponent: Record<string, unknown> = {}
    const opponentGames = new Map<string, GateSideGame[]>()
    for (const opponent of OPPONENTS) {
      const path = join(expDir, "analysis", "heldout", behavior, "runs", `${behavior.slice(0, 16)}-${opponent}`, "summary.json")
      const summary = await readJson<any>(path)
      const games = (summary.perGame as GateSideGame[]).map((game) => ({ seed: game.seed, planSide: game.planSide, winner: game.winner, rounds: game.rounds, ...(game.gameDir === undefined ? {} : { gameDir: game.gameDir }) }))
      opponentGames.set(opponent, games)
      byOpponent[opponent] = { ...summarizeGames(games), seeds: summary.seeds }
    }
    gamesByArm.set(row.arm, opponentGames)
    const allGames = [...opponentGames.values()].flat()
    arms[row.arm] = { behaviorId: behavior, ...summarizeGames(allGames), byOpponent }
  }
  const comparisons = []
  for (let leftIndex = 0; leftIndex < ARMS.length; leftIndex++) {
    for (let rightIndex = leftIndex + 1; rightIndex < ARMS.length; rightIndex++) {
      const baseArm = ARMS[leftIndex]!
      const revisedArm = ARMS[rightIndex]!
      const base = gamesByArm.get(baseArm)
      const revised = gamesByArm.get(revisedArm)
      if (base === undefined || revised === undefined) continue
      const perOpponent: Record<string, unknown> = {}
      const allPairs: GateSeedPairReading[] = []
      for (const opponent of OPPONENTS) {
        const left = base.get(opponent) ?? []
        const right = revised.get(opponent) ?? []
        const pairs = comparisonPairs(left, right)
        perOpponent[opponent] = pairedReadingOf(pairs)
        allPairs.push(...pairs)
      }
      const overall = pairedReadingOf(allPairs)
      comparisons.push({
        baseArm,
        revisedArm,
        direction: "revised minus base; wins=1, draws=0.5, losses=0",
        overall,
        perOpponent,
        conclusion: overall.ci === null ? "unavailable" : overall.ci.lower > 0 ? "interval-above-zero" : overall.ci.upper < 0 ? "interval-below-zero" : "interval-includes-zero",
      })
    }
  }
  return { arms, comparisons }
}

async function auditBudgetAndRegistration(expDir: string, arm: string, config: any, preflight: any, ledger: any, checkpoints: readonly any[], completedSchedule: boolean): Promise<any> {
  const runDir = join(expDir, "out", arm)
  const authorization = await readJson<any>(join(expDir, "authorization.json"))
  const manifestBytes = await readFile(join(runDir, "inputs", "manifest.json"))
  const comparison = await readJson<any>(join(runDir, "inputs", "comparison.json"))
  const lastCheckpoint = checkpoints.at(-1) ?? null
  const checks = [
    { id: "manifest-sha256", ok: sha256(manifestBytes) === preflight.manifestSha256 },
    { id: "comparison-sha256", ok: comparison.sha256 === preflight.comparisonSha256 },
    { id: "comparison-registration-sha256", ok: comparison.registrationSha256 === sha256(await readFile(join(expDir, "comparison.json"))) },
    { id: "games-cap", ok: ledger.totals.gamesReserved <= config.caps.games },
    { id: "calls-cap", ok: ledger.totals.callsReserved <= config.caps.calls },
    { id: "tokens-cap", ok: ledger.totals.tokensSettled + ledger.totals.tokensUpperBound <= config.caps.tokens },
    { id: "cny-cap", ok: ledger.totals.cnySpent + ledger.totals.cnyUpperBound <= ledger.config.maxCny + 1e-9 },
    { id: "model-allowlist", ok: JSON.stringify(ledger.config.allowedModels) === JSON.stringify(["deepseek-flash"]) },
    { id: "endpoint-allowlist", ok: JSON.stringify(ledger.config.allowedEndpointHosts) === JSON.stringify(["api.deepseek.com"]) },
    { id: "price-authorization", ok: ledger.config.pricing["deepseek-flash"]?.inputCnyPerMillionTokens === authorization.pricing.inputCnyPerMillionTokens
      && ledger.config.pricing["deepseek-flash"]?.outputCnyPerMillionTokens === authorization.pricing.outputCnyPerMillionTokens
      && ledger.config.pricing["deepseek-flash"]?.cachedInputCnyPerMillionTokens === authorization.pricing.cachedInputCnyPerMillionTokens },
    { id: "cached-price-order", ok: authorization.pricing.cachedInputCnyPerMillionTokens === undefined
      || authorization.pricing.cachedInputCnyPerMillionTokens <= authorization.pricing.inputCnyPerMillionTokens },
  ]
  if (lastCheckpoint !== null) {
    // Completed runs end on a checkpoint and must match exactly. A failed run can have legitimate
    // post-checkpoint work (here r6 parent evidence and General/Single drafting), so only monotonicity applies.
    checks.push(
      { id: "checkpoint-calls-ledger", ok: completedSchedule ? lastCheckpoint.spent.calls === ledger.totals.callsReserved : lastCheckpoint.spent.calls <= ledger.totals.callsReserved },
      { id: "checkpoint-tokens-ledger", ok: completedSchedule ? lastCheckpoint.spent.tokens === ledger.totals.tokensSettled + ledger.totals.tokensUpperBound : lastCheckpoint.spent.tokens <= ledger.totals.tokensSettled + ledger.totals.tokensUpperBound },
      { id: "checkpoint-games-ledger", ok: completedSchedule ? lastCheckpoint.spent.games === ledger.totals.gamesReserved : lastCheckpoint.spent.games <= ledger.totals.gamesReserved },
      { id: "checkpoint-cny-ledger", ok: completedSchedule ? Math.abs(lastCheckpoint.spent.cny - ledger.totals.cnySpent - ledger.totals.cnyUpperBound) < 1e-6 : lastCheckpoint.spent.cny <= ledger.totals.cnySpent + ledger.totals.cnyUpperBound + 1e-9 },
    )
  }
  return { arm, ok: checks.every((check) => check.ok), checks }
}

async function buildReport(expDirInput: string): Promise<any> {
  const expDir = resolve(expDirInput)
  const authorization = await readJson<any>(join(expDir, "authorization.json"))
  const comparison = await readFile(join(expDir, "comparison.json"))
  const registrationSha256 = sha256(comparison)
  const arms: Array<Record<string, any>> = []
  const budgetRegistrationAudits = []
  let comparisonSha256: string | null = null
  for (const arm of ARMS) {
    const config = await readJson<any>(join(expDir, "manifests", `${arm}.json`))
    const preflight = await readJson<any>(join(expDir, `preflight.${arm}.json`))
    comparisonSha256 ??= preflight.preflight.comparisonSha256
    const execution = await optionalJson<any>(join(expDir, `execution.${arm}.json`))
    const runDir = join(expDir, "out", arm)
    const summary = await optionalJson<any>(join(runDir, "training-summary.json"))
    const ledger = await optionalJson<any>(join(runDir, "budget", "ledger.json"))
    const checkpoints = []
    for (let round = 0; round <= config.rounds; round++) {
      const file = join(runDir, `checkpoint-${isPopulation(arm) ? "g" : "r"}${round}.json`)
      const checkpoint = await optionalJson<any>(file)
      if (checkpoint !== null) checkpoints.push(checkpoint)
    }
    const ratings = []
    for (let round = 0; round <= config.rounds; round++) ratings.push(await ratingOf(runDir, arm, round))
    const evolution = isPopulation(arm)
      ? summary === null ? null : await populationEvidenceOf(runDir, summary)
      : await singleEvolutionOf(runDir, config.rounds)
    const sandbox = await sandboxOf(runDir)
    const published = isPopulation(arm)
      ? summary?.published != null && checkpoints.length === config.rounds + 1
      : summary?.selected != null && checkpoints.length === config.rounds + 1
    const completedSchedule = checkpoints.length === config.rounds + 1
    const costReadout = ledger === null ? null : await costReadoutOf(runDir, ledger)
    const budget = ledger === null ? null : {
      callsReserved: ledger.totals.callsReserved,
      callsSettled: ledger.totals.callsSettled,
      callsFailed: ledger.totals.callsFailed,
      callsRetried: ledger.totals.callsRetried,
      gamesReserved: ledger.totals.gamesReserved,
      gamesSettled: ledger.totals.gamesSettled,
      games: ledger.totals.gamesSettled,
      tokensSettled: ledger.totals.tokensSettled,
      tokensUpperBound: ledger.totals.tokensUpperBound,
      cnySpent: ledger.totals.cnySpent,
      cnyUpperBound: ledger.totals.cnyUpperBound,
      cnyCommittedUpper: ledger.totals.cnySpent + ledger.totals.cnyUpperBound,
      ...(costReadout ?? {}),
    }
    if (ledger !== null) budgetRegistrationAudits.push(await auditBudgetAndRegistration(expDir, arm, config, preflight.preflight, ledger, checkpoints, completedSchedule))
    const evolutionChildrenProduced = isPopulation(arm)
      ? (summary?.generations ?? []).filter((row: any) => row.generation > 0).reduce((sum: number, row: any) => sum + row.children, 0)
      : (evolution as any).fast.childrenProduced + (evolution as any).slow.childrenProduced
    const evolutionChildrenAdopted = isPopulation(arm)
      ? evolution === null ? 0 : Object.entries((evolution as any).adoptedChildrenByOrigin).filter(([origin]) => origin !== "author").reduce((sum, [, count]) => sum + (count as number), 0)
      : (evolution as any).fast.adopted + (evolution as any).slow.adopted
    arms.push({
      arm,
      runId: config.runId,
      rounds: config.rounds,
      gamesPerOpponentPerRound: config.crn.gamesPerOpponentPerRound,
      execution,
      exitCode: execution?.exitCode ?? null,
      completedSchedule,
      published,
      evolutionChildrenProduced,
      evolutionChildrenAdopted,
      checkpoints: checkpoints.map((row: any) => ({ round: row.round ?? row.generation, behaviorId: row.behaviorId, ratedHash: row.ratedHash, ratedPhase: row.ratedPhase, spent: row.spent })),
      conservativeGameCostUpperBound: preflight.preflight.gameCostUpperBound.total,
      evolution,
      sharedHistoryErr: (evolution as any)?.sharedHistoryErr ?? 0,
      sandbox,
      budget,
      ratings,
      finalV: ratings.filter((rating) => Object.keys((rating as any).byOpponent).length > 0).at(-1) ?? null,
    })
  }
  const allPublished = arms.every((arm) => arm.published)
  const failedArm = arms.find((arm) => typeof arm.exitCode === "number" && arm.exitCode !== 0)
  const firstIncomplete = failedArm ?? arms.find((arm) => !arm.published)
  const stopAnalysis = allPublished || firstIncomplete === undefined ? null : await (async () => {
    const log = firstIncomplete.execution === null || firstIncomplete.execution === undefined
      ? ""
      : await readFile(join(expDir, firstIncomplete.execution.stdoutStderrLog), "utf8").catch(() => "")
    const lines = log.split(/\r?\n/).filter((line) => line.trim().length > 0)
    const detail = lines.at(-1) ?? "execution did not start"
    return {
      arm: firstIncomplete.arm,
      stoppedAfterCheckpoint: firstIncomplete.checkpoints.at(-1)?.round ?? null,
      nextRound: (firstIncomplete.checkpoints.at(-1)?.round ?? -1) + 1,
      rootCause: detail.includes("(cny-limit)") ? "cny-limit-pre-dispatch" : firstIncomplete.exitCode === null ? "not-started" : "execution-failed",
      detail,
      remainingArmsSkipped: ARMS.filter((arm) => arm !== firstIncomplete.arm && arms.find((row) => row.arm === arm)?.execution == null),
      heldoutSkipped: true,
    }
  })()
  const trajectory = await optionalJson<any>(join(expDir, "analysis", "postfreeze-trajectory.json"))
  const heldout = trajectory === null ? { executed: false, reason: allPublished ? "not-run" : "not-all-arms-published" } : {
    executed: true,
    scheduleGames: trajectory.uniqueHeldoutObservations.reduce((sum: number, row: any) => sum + row.games, 0),
    completedGames: trajectory.uniqueHeldoutObservations.reduce((sum: number, row: any) => sum + row.games, 0),
    modelCalls: trajectory.uniqueHeldoutObservations.reduce((sum: number, row: any) => sum + row.calls, 0),
    modelTokens: trajectory.uniqueHeldoutObservations.reduce((sum: number, row: any) => sum + row.tokens, 0),
    freezeHash: trajectory.freezeHash,
    rows: trajectory.rows,
    uniqueHeldoutObservations: trajectory.uniqueHeldoutObservations,
    reusedBehaviorObservations: trajectory.rows.filter((row: any) => row.reusedHeldoutObservation).length,
    details: await heldoutDetails(expDir, trajectory),
  }
  const settledBudgets = arms.map((arm) => arm.budget).filter((budget) => budget !== null)
  const sumEstimate = (key: "cnyNoCacheEstimate" | "cnyCacheAwareEstimate"): number | null => settledBudgets.every((budget) => typeof budget[key] === "number")
    ? settledBudgets.reduce((sum, budget) => sum + budget[key], 0)
    : null
  const total = {
    games: arms.reduce((sum, arm) => sum + (arm.budget?.games ?? 0), 0),
    gamesReserved: arms.reduce((sum, arm) => sum + (arm.budget?.gamesReserved ?? 0), 0),
    callsReserved: arms.reduce((sum, arm) => sum + (arm.budget?.callsReserved ?? 0), 0),
    callsSettled: arms.reduce((sum, arm) => sum + (arm.budget?.callsSettled ?? 0), 0),
    callsFailed: arms.reduce((sum, arm) => sum + (arm.budget?.callsFailed ?? 0), 0),
    callsRetried: arms.reduce((sum, arm) => sum + (arm.budget?.callsRetried ?? 0), 0),
    tokensSettled: arms.reduce((sum, arm) => sum + (arm.budget?.tokensSettled ?? 0), 0),
    tokensUpperBound: arms.reduce((sum, arm) => sum + (arm.budget?.tokensUpperBound ?? 0), 0),
    cnySpent: arms.reduce((sum, arm) => sum + (arm.budget?.cnySpent ?? 0), 0),
    cnyUpperBound: arms.reduce((sum, arm) => sum + (arm.budget?.cnyUpperBound ?? 0), 0),
    cnyCommittedUpper: arms.reduce((sum, arm) => sum + (arm.budget?.cnyCommittedUpper ?? 0), 0),
    cnySettledActual: arms.reduce((sum, arm) => sum + (arm.budget?.cnySettledActual ?? 0), 0),
    cnyNoCacheEstimate: sumEstimate("cnyNoCacheEstimate"),
    cnyCacheAwareEstimate: sumEstimate("cnyCacheAwareEstimate"),
    promptTokens: arms.reduce((sum, arm) => sum + (arm.budget?.promptTokens ?? 0), 0),
    completionTokens: arms.reduce((sum, arm) => sum + (arm.budget?.completionTokens ?? 0), 0),
    promptCacheHitTokens: arms.reduce((sum, arm) => sum + (arm.budget?.promptCacheHitTokens ?? 0), 0),
    promptCacheMissTokens: arms.reduce((sum, arm) => sum + (arm.budget?.promptCacheMissTokens ?? 0), 0),
    sharedHistoryErr: arms.reduce((sum, arm) => sum + arm.sharedHistoryErr, 0),
  }
  return {
    schema: "v3-active-live-result/4",
    model: "deepseek-flash",
    gameVersion: "v4.0.0",
    comparisonGroup: arms[0]?.runId.replace(/-v3-(?:me-)?(?:mental|tool)$/, ""),
    comparisonSha256,
    registrationSha256,
    productionDefaults: { authorTurns: 9, fastTurns: 8, rewriteTurns: 9, maxTokens: 65536, gamesPerOpponentPerRound: arms[0]?.gamesPerOpponentPerRound ?? 16 },
    costAuthorization: authorization,
    arms,
    total,
    totalCnyCapRespected: total.cnyCommittedUpper <= authorization.totalMaxCny + 1e-9,
    allPublished,
    stopAnalysis,
    heldout,
    budgetRegistrationAudits,
    notes: [
      "Population children counts come from lineage events; adoption means becoming champion, not merely entering the parent pool.",
      "cnyCommittedUpper = cnySpent + cnyUpperBound and includes failed-call conservative reservations.",
      "H paired intervals use per-opponent, raw-seed and seat aligned games with 0.5 draw scoring; H winRate excludes draws as in the production trajectory.",
    ],
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length !== 2 || args[0] !== "--experiment") throw new Error("usage: v3-multigen-report --experiment <dir>")
  const expDir = resolve(args[1]!)
  const report = await buildReport(expDir)
  await writeFile(join(expDir, "result-summary.json"), json(report), "utf8")
  const auditPath = join(expDir, "artifact-audit.json")
  const audit = await optionalJson<any>(auditPath)
  if (audit !== null) {
    audit.budgetRegistrationAudits = report.budgetRegistrationAudits
    audit.allBudgetRegistrationChecksOk = report.budgetRegistrationAudits.every((item: any) => item.ok)
    audit.armCoverage = report.arms.map((arm: any) => ({ arm: arm.arm, execution: arm.execution === null ? "not-started" : arm.exitCode === 0 ? "completed" : "failed", checkpoints: arm.checkpoints.length, published: arm.published }))
    audit.stopAnalysis = report.stopAnalysis
    await writeFile(auditPath, json(audit), "utf8")
  }
  console.log(json({ resultSummary: join(expDir, "result-summary.json"), artifactAudit: audit === null ? null : auditPath, allPublished: report.allPublished, heldoutExecuted: report.heldout.executed, total: report.total, totalCnyCapRespected: report.totalCnyCapRespected }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  }
}
