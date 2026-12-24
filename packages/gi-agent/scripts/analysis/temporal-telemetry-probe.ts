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
 * Read-only Stage 2 / Stage 3 archive probe for temporal telemetry.
 * No model request, network request, new game, or archived-output write is made.
 */

import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import type { DeckConfig, GameData, Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { evaluateWhenAll, evaluateWhenAny, type PbViewState, type PlanFieldContext } from "../../src/runtime/plan-oneshot/fields.js"
import type { DecisionRuleV1, WhenConditionV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2, PlanIntentV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import { buildIntentIndex, emptyIntentSlot, noteActionConsumed, resetIntentSlot, stepIntent } from "../../src/runtime/plan-oneshot/intent-machine.js"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import {
  loadReplayCorpus,
  replayChainPlan,
  ruleKeyOf,
  type ReplayChainInput,
  type ReplayCorpus,
  type ReplayIntentView,
  type ReplayPoint,
} from "../../src/runtime/plan-oneshot/plan-replay.js"
import { attributionOfOrdered, combinedChain, type ChainLayerSpec, type ChainOrderedRule } from "../../src/runtime/plan-oneshot/rule-chain.js"
import { tacticalFacts } from "../../src/runtime/plan-oneshot/tactical-field-context.js"
import { formatRuleKey } from "../../src/runtime/plan-oneshot/rule-key.js"
import type { PlanTraceEntry, PlanTraceFile } from "../../src/runtime/plan-oneshot/trace.js"
import {
  TemporalTelemetryAccumulator,
  formatTemporalTelemetrySummary,
  type TemporalMatchedBranch,
  type TemporalOutcome,
  type TemporalTelemetryGame,
  type TemporalTelemetryStep,
  type TemporalTelemetryReport,
} from "../../src/runtime/plan-oneshot/temporal-telemetry.js"

const PKG_DIR = resolve(import.meta.dirname, "..", "..")
const DEFAULT_RUNS = [
  join(PKG_DIR, "output", "v3-prob-tool-stage2", "run-20261220-094947"),
  join(PKG_DIR, "output", "v3-prob-tool-stage3", "out"),
]
const OUT_DIR = join(PKG_DIR, "output", "temporal-telemetry-probe")
const MAX_DISCOVERY_DEPTH = 14
const EXAMPLE_COUNT = 5

interface Options {
  roots: string[]
  maxRuns: number | null
  help: boolean
}

interface RunSummary {
  planId?: string
  gameVersion?: string
  perGame?: Array<{ gameDir: string; planSide: 0 | 1; winner: 0 | 1 | null }>
}

interface PortfolioSidecar {
  routing?: string
}

interface Discovery {
  scannedDirectories: number
  maxDepthSkipped: number
  missingRoots: string[]
}

interface Counters {
  cardPlayedThisGame: Map<number, number>
  tuningsThisGame: number
  oppCardPlayedThisGame: Map<number, number>
  diceSpentThisTurn: number
}

interface PointView {
  ordered: ChainOrderedRule[]
  ctxs: PlanFieldContext[]
  intents: ReplayIntentView[]
}

interface ProbeDiagnostics {
  discoveredRuns: number
  processedRuns: number
  skippedRuns: Record<string, number>
  skippedGames: Record<string, number>
  replayedActionPoints: number
  traceActionPoints: number
  staticReplayPointKeyMismatches: number
  missingCandidateArrays: number
  missingOutcomeGames: number
  seedPools: Record<string, number>
  lean: {
    backfillAttempted: number
    backfillRestored: number
    backfillMissed: number
    droppedNoSignature: number
    droppedUnparsable: number
  }
}

function parseArgs(argv: readonly string[]): Options {
  const args = argv.filter((arg) => arg !== "--")
  let roots: string[] = []
  let maxRuns: number | null = null
  let help = false
  const addRuns = (value: string | undefined): void => {
    if (!value) throw new Error("--runs requires a comma-separated value")
    roots.push(...value.split(",").map((part) => part.trim()).filter(Boolean).map((part) => resolve(PKG_DIR, part)))
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--runs") addRuns(args[++index])
    else if (arg.startsWith("--runs=")) addRuns(arg.slice("--runs=".length))
    else if (arg === "--max-runs") maxRuns = Number(args[++index])
    else if (arg.startsWith("--max-runs=")) maxRuns = Number(arg.slice("--max-runs=".length))
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (maxRuns !== null && (!Number.isSafeInteger(maxRuns) || maxRuns <= 0)) throw new Error("--max-runs must be a positive integer")
  if (maxRuns !== null && roots.length === 0) throw new Error("--max-runs requires explicit --runs")
  return { roots: roots.length > 0 ? roots : DEFAULT_RUNS, maxRuns, help }
}

function printHelp(): void {
  console.log(`Usage from packages/gi-agent:
  pnpm exec gnx scripts/analysis/temporal-telemetry-probe.ts
  pnpm exec gnx scripts/analysis/temporal-telemetry-probe.ts -- --runs <archiveRoot[,more...]> [--max-runs N]

Defaults read the pinned Stage 2 and Stage 3 roots. The only writes are
output/temporal-telemetry-probe/summary.json and REPORT.md.`)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch {
    return undefined
  }
}

function displayPath(path: string): string {
  return relative(PKG_DIR, path).split("\\").join("/")
}

function bump(record: Record<string, number>, key: string, amount = 1): void {
  record[key] = (record[key] ?? 0) + amount
}

async function isRunDir(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir, { withFileTypes: true })).some((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
  } catch {
    return false
  }
}

async function discoverUnder(root: string, found: Set<string>, discovery: Discovery, depth = 0): Promise<void> {
  discovery.scannedDirectories++
  if (!await exists(root)) {
    discovery.missingRoots.push(displayPath(root))
    return
  }
  if (await isRunDir(root)) {
    found.add(resolve(root))
    return
  }
  if (depth >= MAX_DISCOVERY_DEPTH) {
    discovery.maxDepthSkipped++
    return
  }
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    bump(discovery as unknown as Record<string, number>, "unreadableDirectories")
    return
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    if (["node_modules", ".git", "temporal-telemetry-probe"].includes(entry.name)) continue
    await discoverUnder(join(root, entry.name), found, discovery, depth + 1)
  }
}

function emptyCounters(): Counters {
  return { cardPlayedThisGame: new Map(), tuningsThisGame: 0, oppCardPlayedThisGame: new Map(), diceSpentThisTurn: 0 }
}

function bumpId(map: Map<number, number>, id: number): void {
  map.set(id, (map.get(id) ?? 0) + 1)
}

function counterSnapshots(corpus: ReplayCorpus): Counters[] {
  const result: Counters[] = []
  let game: string | null = null
  let turn: string | null = null
  let counters = emptyCounters()
  for (const point of corpus.points) {
    if (point.game !== game) {
      game = point.game
      turn = null
      counters = emptyCounters()
    }
    const nextTurn = `${point.round}:${point.turn}`
    if (nextTurn !== turn || point.chosenAction?.diceSpentReset === true) {
      turn = nextTurn
      counters.diceSpentThisTurn = 0
    }
    for (const id of point.oppRevealedCardDefIds ?? []) bumpId(counters.oppCardPlayedThisGame, id)
    result.push({
      cardPlayedThisGame: new Map(counters.cardPlayedThisGame),
      tuningsThisGame: counters.tuningsThisGame,
      oppCardPlayedThisGame: new Map(counters.oppCardPlayedThisGame),
      diceSpentThisTurn: counters.diceSpentThisTurn,
    })
    const chosen = point.chosenAction
    if (chosen?.actionCase === "playCard" && chosen.cardDefId !== undefined) bumpId(counters.cardPlayedThisGame, chosen.cardDefId)
    if (chosen?.actionCase === "elementalTuning") counters.tuningsThisGame++
    if (typeof chosen?.diceSpent === "number" && Number.isFinite(chosen.diceSpent)) counters.diceSpentThisTurn += chosen.diceSpent
  }
  return result
}

function opponentDeckOf(plan: AnyGamePlanV1V2): ReadonlyMap<number, number> | undefined {
  const opponent = plan.context.opponent
  const code = opponent.kind === "mirror" ? plan.context.deckCode : opponent.kind === "known_deck" ? opponent.deckCode : undefined
  if (!code) return undefined
  try {
    const deck = DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
    const result = new Map<number, number>()
    for (const id of deck.cards) bumpId(result, id)
    return result
  } catch {
    return undefined
  }
}

function layerContexts(
  point: ReplayPoint,
  side: 0 | 1,
  specs: readonly ChainLayerSpec[],
  data: GameData,
  opponentDeck: ReadonlyMap<number, number> | undefined,
  counters: Counters,
  flags: { gameFlags: ReadonlySet<string>; turnFlags: ReadonlySet<string> },
): PlanFieldContext[] {
  return specs.map((spec) => {
    const base: PlanFieldContext = {
      state: point.state,
      side,
      phaseId: null,
      actionsTakenThisTurn: 0,
      gameData: data,
      endPhaseFacts: tacticalFacts(data, point.gameVersion),
      ...(point.endPhaseSnapshot !== undefined ? { endPhaseSnapshot: point.endPhaseSnapshot } : {}),
      opponentDeckCards: opponentDeck,
      gameFlags: flags.gameFlags,
      turnFlags: flags.turnFlags,
      lastActionCase: "none",
      skillUsedThisTurn: new Set(),
      cardPlayedThisTurn: new Set(),
      cardPlayedThisGame: counters.cardPlayedThisGame,
      tuningsThisGame: counters.tuningsThisGame,
      oppCardPlayedThisGame: counters.oppCardPlayedThisGame,
      diceSpentThisTurn: counters.diceSpentThisTurn,
    }
    const phase = (spec.plan.phases ?? []).find((candidate) => evaluateWhenAll(candidate.when, base))
    return phase ? { ...base, phaseId: phase.phaseId } : base
  })
}

function keyOfRule(item: ChainOrderedRule): string {
  return ruleKeyOf(item.rule, attributionOfOrdered(item))
}

function firstHit(view: PointView): string | null {
  for (const item of view.ordered) {
    if (evaluateWhenAll(item.rule.when, view.ctxs[item.layerIndex])) return keyOfRule(item)
  }
  return null
}

/** Same general-layer reconstruction as the current public replay, with per-point evidence retained. */
function buildViews(input: ReplayChainInput, corpus: ReplayCorpus, data: GameData): PointView[] {
  const spec: ChainLayerSpec = input.layered === true ? { plan: input.general, layer: "general" } : { plan: input.general }
  const specs = [spec]
  const counters = counterSnapshots(corpus)
  const opponentDeck = opponentDeckOf(input.general)
  const intents = (input.general as { intents?: PlanIntentV2[] }).intents
  const index = buildIntentIndex(intents)
  const slot = emptyIntentSlot()
  const gameFlags = new Set<string>()
  const turnFlags = new Set<string>()
  let game: string | null = null
  let round: number | null = null
  const result: PointView[] = []
  for (const [i, point] of corpus.points.entries()) {
    if (point.game !== game) {
      game = point.game
      round = point.round
      gameFlags.clear()
      turnFlags.clear()
      resetIntentSlot(slot)
    } else if (point.round !== round) {
      round = point.round
      turnFlags.clear()
    }
    const ctxs = layerContexts(point, point.side ?? corpus.side, specs, data, opponentDeck, counters[i], {
      gameFlags: new Set(gameFlags), turnFlags: new Set(turnFlags),
    })
    const pointSpecs = specs.map((item) => ({ ...item, activePhase: ctxs[0]?.phaseId ?? null }))
    const intentViews: ReplayIntentView[] = []
    if (index !== null) {
      const intentStep = stepIntent({
        index, slot,
        evalAll: (when) => evaluateWhenAll(when, ctxs[0]),
        evalAny: (when) => evaluateWhenAny(when, ctxs[0]),
      })
      intentViews.push({ id: intentStep.activeIntentId, transition: intentStep.transition, from: intentStep.from, actions: slot.actionsSinceEntry })
      const active = intentStep.activeIntentId === null ? null : index.byId.get(intentStep.activeIntentId) ?? null
      if (active !== null && active.rules.length > 0) pointSpecs[0] = { ...pointSpecs[0], localRules: active.rules, intentId: active.id }
      if (point.noValidAction !== true) noteActionConsumed(slot)
    }
    const ordered = combinedChain(pointSpecs, { evolutionV3: input.evolutionV3 === true })
    if (point.noValidAction !== true) {
      for (const item of ordered) {
        if (!evaluateWhenAll(item.rule.when, ctxs[item.layerIndex])) continue
        for (const name of item.rule.sets ?? []) gameFlags.add(name)
        for (const name of item.rule.setsTurn ?? []) turnFlags.add(name)
        break
      }
    }
    result.push({ ordered, ctxs, intents: intentViews })
  }
  return result
}

function outcomeOf(summary: RunSummary | undefined, gameDir: string, trace: PlanTraceFile | undefined): { outcome: TemporalOutcome; missing: boolean } {
  const game = summary?.perGame?.find((item) => item.gameDir === gameDir)
  if (game && (game.planSide === 0 || game.planSide === 1)) {
    if (game.winner === null || game.winner === undefined) return { outcome: "draw", missing: false }
    return { outcome: game.winner === game.planSide ? "win" : "loss", missing: false }
  }
  if (trace?.summary.result !== undefined) return { outcome: trace.summary.result, missing: false }
  return { outcome: "unfinished", missing: true }
}

function opponentOf(runDir: string): string {
  const normalized = displayPath(runDir)
  if (normalized.includes("pub-a")) return "pub-a"
  if (normalized.includes("pub-b")) return "pub-b"
  if (normalized.includes("train")) return "train"
  return normalized.split("/").pop() ?? "unknown"
}

function traceRuleKey(entry: PlanTraceEntry): string | null {
  const matched = entry.matchedRule
  if (!matched) return null
  return formatRuleKey({
    scope: matched.scope,
    priority: matched.priority,
    phaseId: entry.phaseId,
    layer: matched.layer,
    layerLabel: matched.layerLabel,
    intentId: matched.intentId,
  })
}

const ENGINE_PHASES = ["initHands", "initActives", "roll", "action", "end", "gameEnd"] as const

function phaseOf(entry: PlanTraceEntry, point: ReplayPoint | undefined): string {
  const numericPhase = (point?.state as PbViewState & { phase?: number } | undefined)?.phase
  if (typeof numericPhase === "number") return ENGINE_PHASES[numericPhase] ?? `phase-${numericPhase}`
  if (entry.method === "switchHands") return "initHands"
  if (entry.method === "chooseActive") return "initActives"
  if (entry.method === "rerollDice") return "roll"
  return "action"
}

function hasCandidateArray(entry: PlanTraceEntry): boolean {
  const raw = entry as PlanTraceEntry & { candidates?: unknown; actionCandidates?: unknown }
  return Array.isArray(raw.candidates) || Array.isArray(raw.actionCandidates)
}

function addLean(diagnostics: ProbeDiagnostics, corpus: ReplayCorpus): void {
  const lean = corpus.diagnostics
  if (!lean) return
  diagnostics.lean.backfillAttempted += lean.backfillAttempted
  diagnostics.lean.backfillRestored += lean.backfillRestored
  diagnostics.lean.backfillMissed += lean.backfillMissed
  diagnostics.lean.droppedNoSignature += lean.droppedNoSignature
  diagnostics.lean.droppedUnparsable += lean.droppedUnparsable
}

async function processRun(
  runDir: string,
  accumulator: TemporalTelemetryAccumulator,
  diagnostics: ProbeDiagnostics,
  dataCache: Map<Version, GameData>,
): Promise<void> {
  const plan = await readJson<AnyGamePlanV1V2>(join(runDir, "plan.side0.json"))
  if (!plan || plan.version !== "GamePlanV2") {
    bump(diagnostics.skippedRuns, "missing_or_non_v2_plan")
    return
  }
  const portfolio = await readJson<PortfolioSidecar>(join(runDir, "portfolio.side0.json"))
  if (portfolio !== undefined && (portfolio.routing ?? "general-only") !== "general-only") {
    bump(diagnostics.skippedRuns, "unresolved_single_route")
    return
  }
  const summary = await readJson<RunSummary>(join(runDir, "summary.json"))
  if (summary?.planId !== undefined && summary.planId !== plan.planId) {
    bump(diagnostics.skippedRuns, "plan_summary_id_mismatch")
    return
  }
  const version = parseGameVersion(plan.context.gameVersion ?? summary?.gameVersion)
  if (version === undefined) {
    bump(diagnostics.skippedRuns, "unsupported_game_version")
    return
  }
  let data = dataCache.get(version)
  if (!data) {
    data = getData(version)
    dataCache.set(version, data)
  }
  let corpus: ReplayCorpus
  try {
    corpus = await loadReplayCorpus(runDir, 0, { evidence: "engine-only" })
  } catch {
    bump(diagnostics.skippedRuns, "corpus_read_error")
    return
  }
  addLean(diagnostics, corpus)
  diagnostics.replayedActionPoints += corpus.points.length
  const input: ReplayChainInput = portfolio !== undefined
    ? { general: plan, layered: true, evolutionV3: true }
    : { general: plan, evolutionV3: false }
  const publicReplay = replayChainPlan(input, corpus, data)
  const views = buildViews(input, corpus, data)
  const staticByGameSeq = new Map<string, TemporalMatchedBranch[]>()
  const pointByGameSeq = new Map<string, ReplayPoint>()
  for (const [index, point] of corpus.points.entries()) {
    const id = `${point.game}:${point.seq}`
    pointByGameSeq.set(id, point)
    const ownKey = firstHit(views[index])
    if (ownKey !== publicReplay.pointKeys[index]) {
      diagnostics.staticReplayPointKeyMismatches++
      continue
    }
    const trueItems = views[index].ordered.filter((item) => evaluateWhenAll(item.rule.when, views[index].ctxs[item.layerIndex]))
    staticByGameSeq.set(id, trueItems.map((item) => ({
      branchId: keyOfRule(item),
      ...(ownKey !== null && keyOfRule(item) !== ownKey ? { shadowedBy: ownKey } : {}),
    })))
  }

  const gameDirs = (await readdir(runDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
    .map((entry) => entry.name).sort()
  const shownRun = displayPath(runDir)
  const opponent = opponentOf(runDir)
  for (const gameDir of gameDirs) {
    const trace = await readJson<PlanTraceFile>(join(runDir, gameDir, "plan_trace.json"))
    if (!trace || !Array.isArray(trace.entries)) {
      bump(diagnostics.skippedGames, "missing_or_unreadable_trace")
      continue
    }
    if (trace.planId !== plan.planId) {
      bump(diagnostics.skippedGames, "trace_plan_id_mismatch")
      continue
    }
    bump(diagnostics.seedPools, trace.seedPool?.pool ?? "unlabelled")
    const outcome = outcomeOf(summary, gameDir, trace)
    if (outcome.missing) diagnostics.missingOutcomeGames++
    const steps: TemporalTelemetryStep[] = trace.entries.map((entry) => {
      if (entry.method === "action") {
        diagnostics.traceActionPoints++
        if (!hasCandidateArray(entry)) diagnostics.missingCandidateArrays++
      }
      const id = `${gameDir}:${entry.seq}`
      const scriptEvents = entry.script === undefined ? [] : (entry.script.events ?? [{ step: entry.script.step, event: entry.script.event }])
        .map((script) => ({ event: script.event, step: script.step, intentId: entry.script!.intent }))
      return {
        seq: entry.seq,
        round: entry.round,
        phase: phaseOf(entry, pointByGameSeq.get(id)),
        matchedBranches: staticByGameSeq.get(id) ?? [],
        firedBranchId: traceRuleKey(entry),
        ...(entry.intent !== undefined ? {
          intentId: entry.intent.id,
          intentTransition: entry.intent.transition,
        } : {}),
        scriptEvents,
      }
    })
    const game: TemporalTelemetryGame = {
      gameId: `${shownRun}/${gameDir}`,
      runId: shownRun,
      planId: plan.planId,
      opponent,
      outcome: outcome.outcome,
      steps,
    }
    accumulator.addGame(game)
  }
  diagnostics.processedRuns++
}

function fixed(value: number | null | undefined): string {
  return value === null || value === undefined ? "n/a" : value.toFixed(4)
}

function md(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ")
}

function evidenceLine(evidence: { gameId: string; seq: number } | undefined): string {
  return evidence === undefined ? "n/a" : `${evidence.gameId}#seq${evidence.seq}`
}

function table(headers: string[], rows: Array<Array<string | number>>): string[] {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map((cell) => md(String(cell))).join(" | ")} |`),
  ]
}

function top<T>(rows: readonly T[]): T[] {
  return rows.slice(0, EXAMPLE_COUNT)
}

function renderReport(
  report: TemporalTelemetryReport,
  summary: ReturnType<typeof formatTemporalTelemetrySummary>,
  diagnostics: ProbeDiagnostics,
  discovery: Discovery,
  roots: readonly string[],
): string {
  const lines: string[] = [
    "# Temporal telemetry Phase 1 offline probe",
    "",
    "## Inputs and measurement boundary",
    "",
    `- Roots: ${roots.map((root) => `\`${displayPath(root)}\``).join(", ")}`,
    `- Runs: discovered ${diagnostics.discoveredRuns}, processed ${diagnostics.processedRuns}; games ${report.gameCount}; decisions ${report.decisionCount}.`,
    `- Static action points ${diagnostics.replayedActionPoints}; trace action points ${diagnostics.traceActionPoints}; public-replay point-key mismatches excluded ${diagnostics.staticReplayPointKeyMismatches}.`,
    `- Discovery scanned ${discovery.scannedDirectories} directories; max-depth skips ${discovery.maxDepthSkipped}; missing roots ${discovery.missingRoots.length}.`,
    "- `round <= 1` maps to R1 (including round-0 opening), round 2 to R2, and later rounds to R3+. Engine phases, not plan `phaseId`, are retained.",
    "- `matched_count` replays `when` only. Archived entries lack full candidate arrays, so candidate/then feasibility is not inferred. `fired_count` comes from trace `matchedRule`. Their difference is a shadowing candidate, not proof of priority shadowing or causation.",
    "- Opening and script steps have execution telemetry but no comparable static script replay. Oscillations use the complete trace sequence, not the signature-filtered replay corpus.",
    "- Current flag reconstruction is approximate: then-miss/takeover flag writes and hidden opponent-window turn-flag resets are not fully recoverable from old logs. Reports therefore do not claim exact `plan.flag.*`/`plan.turnFlag.*` reconstruction.",
    `- Missing candidate arrays on action points: ${diagnostics.missingCandidateArrays}. Missing outcomes: ${diagnostics.missingOutcomeGames}. Seed-pool labels: ${JSON.stringify(diagnostics.seedPools)}.`,
    `- Lean backfill attempted/restored/missed: ${diagnostics.lean.backfillAttempted}/${diagnostics.lean.backfillRestored}/${diagnostics.lean.backfillMissed}; dropped no-signature/unparsable: ${diagnostics.lean.droppedNoSignature}/${diagnostics.lean.droppedUnparsable}.`,
    "",
    "## Q1. Absolute cond-win alarms versus bucket-centered alarms",
    "",
    "The raw alarm is `cond_win_rate <= 0.5`; the centered alarm is `delta_p <= -0.15`, both requiring at least eight fired games. A raw-only alarm is a de-scapegoating proxy, not a proven causal false positive.",
    "",
    ...table(["Raw alarms", "Centered alarms", "Raw-only", "Raw-only rate"], [[
      report.scapegoatComparison.raw_alarm_count,
      report.scapegoatComparison.centered_alarm_count,
      report.scapegoatComparison.raw_only_alarm_count,
      fixed(report.scapegoatComparison.raw_only_alarm_rate),
    ]]),
    "",
    ...table(["planId", "ruleKey", "bucket", "cond", "bucket baseline", "delta", "n", "evidence"], top(report.scapegoatComparison.raw_only_examples).map((row) => [
      row.planId, row.branch_id, row.round_bucket, fixed(row.cond_win_rate), fixed(row.bucket_win_rate), fixed(row.delta_p), row.sample_games, evidenceLine(row.evidence[0]),
    ])),
    "",
    "## Q2. Verifiable high-signal examples",
    "",
    "### Time-aliased branches",
    "",
    ...table(["planId", "ruleKey", "buckets", "delta left/right", "difference", "n left/right", "evidence"], top(report.temporalAliases).map((row) => [
      row.planId, row.ruleKey, `${row.left_bucket}/${row.right_bucket}`, `${fixed(row.left_delta_p)}/${fixed(row.right_delta_p)}`, fixed(row.delta_difference), `${row.left_sample_games}/${row.right_sample_games}`, evidenceLine(row.evidence[0]),
    ])),
    "",
    "### High-shadowing candidates",
    "",
    ...table(["planId", "ruleKey", "bucket", "matched/fired", "rate", "top shadowers", "evidence"], top(report.highShadowing).map((row) => [
      row.planId, row.ruleKey, row.round_bucket, `${row.matched_count}/${row.fired_count}`, fixed(row.shadowed_rate), row.top_shadowing_branches.map((item) => `${item.branch_id}:${item.count}`).join(", "), evidenceLine(row.evidence[0]),
    ])),
    "",
    "### Two-step oscillation pairs",
    "",
    ...table(["planId", "pair", "count", "hot rounds", "evidence"], top(report.oscillations.filter((row) => row.kind === "two_step_cycle")).map((row) => [
      row.planId, `${row.ruleKey} ↔ ${row.otherKey}`, row.count, row.rounds.map((item) => `${item.round}:${item.count}`).join(", "), evidenceLine(row.evidence[0]),
    ])),
    "",
    "### Self-loops and intent switches",
    "",
    ...table(["kind", "planId", "key/other", "count", "hot rounds", "evidence"], top(report.oscillations.filter((row) => row.kind !== "two_step_cycle")).map((row) => [
      row.kind, row.planId, `${row.ruleKey}/${row.otherKey ?? ""}`, row.count, row.rounds.map((item) => `${item.round}:${item.count}`).join(", "), evidenceLine(row.evidence[0]),
    ])),
    "",
    "### Cross-opponent conflicts",
    "",
    ...table(["planId", "ruleKey", "range", "positive", "negative", "slice n", "sample game"], top(report.opponentConflicts).map((row) => [
      row.planId, row.ruleKey, fixed(row.delta_range), row.positive_opponents.join(","), row.negative_opponents.join(","), row.slices.map((slice) => `${slice.opponent}:${slice.sample_games}`).join("/"), row.slices[0]?.sample_game_ids[0] ?? "n/a",
    ])),
    "",
    "### Win/loss JS-divergence rounds",
    "",
    ...table(["planId", "opponent", "kind", "round", "JS", "normalized", "win/loss n", "top key"], top(report.divergence).map((row) => [
      row.planId, row.opponent, row.kind, row.round, fixed(row.js_divergence), fixed(row.normalized_js_divergence), `${row.win_sample_games}/${row.loss_sample_games}`, row.top_categories[0]?.key ?? "n/a",
    ])),
    "",
    "### Intent time profiles",
    "",
    ...table(["planId", "intentId", "first entry", "dwell", "entry games/rate", "script complete", "interruption rounds"], top(report.intentProfiles).map((row) => [
      row.planId, row.intentId, fixed(row.first_entry_round), fixed(row.mean_dwell_steps), `${row.entry_games}/${fixed(row.entry_rate)}`, `${row.script_completions}/${row.script_activations} (${fixed(row.script_completion_rate)})`, row.interruption_round_distribution.map((item) => `${item.round}:${item.count}`).join(", ") || "n/a",
    ])),
    "",
    "## Q3. Reflection-summary token budget",
    "",
    `- Actual characters: ${summary.charCount} / 6000; estimated tokens: ${summary.estimatedTokens}; truncated: ${summary.truncated}.`,
    `- Included rows: ${JSON.stringify(summary.included)}. Full sparse bucket statistics are present only in summary.json, never in the reflection text.`,
    "",
    "```text",
    summary.text,
    "```",
    "",
    "## Skips and reproducibility",
    "",
    `- Skipped runs: ${JSON.stringify(diagnostics.skippedRuns)}`,
    `- Skipped games: ${JSON.stringify(diagnostics.skippedGames)}`,
    "- Aggregation is deterministic: sorted run/game discovery, fixed floating-point accumulation order, natural-log JS divergence, and stable lexical tie-breaks. No random stream, engine state, model, network, or new game is used.",
    "",
  ]
  return lines.join("\n")
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const discovery: Discovery = { scannedDirectories: 0, maxDepthSkipped: 0, missingRoots: [] }
  const found = new Set<string>()
  for (const root of options.roots) await discoverUnder(root, found, discovery)
  let runs = [...found].sort((a, b) => displayPath(a).localeCompare(displayPath(b)))
  if (options.maxRuns !== null) runs = runs.slice(0, options.maxRuns)
  const diagnostics: ProbeDiagnostics = {
    discoveredRuns: runs.length, processedRuns: 0, skippedRuns: {}, skippedGames: {},
    replayedActionPoints: 0, traceActionPoints: 0, staticReplayPointKeyMismatches: 0,
    missingCandidateArrays: 0, missingOutcomeGames: 0, seedPools: {},
    lean: { backfillAttempted: 0, backfillRestored: 0, backfillMissed: 0, droppedNoSignature: 0, droppedUnparsable: 0 },
  }
  const accumulator = new TemporalTelemetryAccumulator({ topK: 50 })
  const dataCache = new Map<Version, GameData>()
  for (const [index, runDir] of runs.entries()) {
    await processRun(runDir, accumulator, diagnostics, dataCache)
    if ((index + 1) % 10 === 0 || index + 1 === runs.length) {
      console.log(`[temporal-telemetry] ${index + 1}/${runs.length} runs, ${diagnostics.processedRuns} processed`)
    }
  }
  const report = accumulator.build()
  const reflection = formatTemporalTelemetrySummary(report, { maxChars: 6000, topK: 5 })
  const exampleCounts = {
    temporalAliases: report.temporalAliases.length,
    highShadowing: report.highShadowing.length,
    twoStepOscillationPairs: report.oscillations.filter((row) => row.kind === "two_step_cycle").length,
    opponentConflicts: report.opponentConflicts.length,
    divergence: report.divergence.length,
    intentProfiles: report.intentProfiles.length,
  }
  const output = {
    schema: "temporal-telemetry-probe/1",
    inputs: options.roots.map(displayPath),
    discovery,
    diagnostics,
    telemetry: report,
    engineeringAnswers: {
      scapegoat: report.scapegoatComparison,
      exampleCounts,
      allRequestedCategoriesHaveFiveExamples: Object.values(exampleCounts).every((count) => count >= EXAMPLE_COUNT),
      reflectionSummary: reflection,
    },
  }
  await mkdir(OUT_DIR, { recursive: true })
  await writeFile(join(OUT_DIR, "summary.json"), `${JSON.stringify(output, null, 2)}\n`, "utf8")
  await writeFile(join(OUT_DIR, "REPORT.md"), renderReport(report, reflection, diagnostics, discovery, options.roots), "utf8")
  console.log(`[temporal-telemetry] wrote ${displayPath(OUT_DIR)}; games=${report.gameCount}; summaryChars=${reflection.charCount}; estimatedTokens=${reflection.estimatedTokens}`)
}

await main()
