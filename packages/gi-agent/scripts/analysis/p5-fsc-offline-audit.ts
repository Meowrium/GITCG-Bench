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
 * Offline P5/FSC audit. It reads archived games only and never starts a game,
 * model request, or network request. Run from packages/gi-agent with gnx.
 */

import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import type { DeckConfig, GameData, Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity } from "@gi-tcg/typings"
import { candidateMatchesSpec, buildSkillTypeIndex, type ActionMatchContext, type RpcAction } from "../../src/runtime/plan-oneshot/action-match.js"
import { evaluateWhenAll } from "../../src/runtime/plan-oneshot/fields.js"
import type { PlanFieldContext, PbViewState } from "../../src/runtime/plan-oneshot/fields.js"
import type { DecisionRuleV1, WhenConditionV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2, PlanIntentV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import {
  buildIntentIndex,
  emptyIntentSlot,
  noteActionConsumed,
  resetIntentSlot,
  stepIntent,
} from "../../src/runtime/plan-oneshot/intent-machine.js"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"
import {
  loadReplayCorpus,
  replayChainPlan,
  ruleKeyOf,
  whenFieldPathsOf,
  type ReplayChainInput,
  type ReplayCorpus,
  type ReplayIntentView,
  type ReplayPoint,
} from "../../src/runtime/plan-oneshot/plan-replay.js"
import {
  attributionOfOrdered,
  combinedChain,
  type ChainLayerSpec,
  type ChainOrderedRule,
  type ChainScopedRule,
} from "../../src/runtime/plan-oneshot/rule-chain.js"
import { tacticalFacts } from "../../src/runtime/plan-oneshot/tactical-field-context.js"
import { previewLethal } from "../../src/runtime/plan-oneshot/tactical-preview-lethal.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { tacticalBudgetOf } from "../../src/runtime/plan-oneshot/turn-solver.js"
import type { PlanTraceEntry, PlanTraceFile } from "../../src/runtime/plan-oneshot/trace.js"

const PKG_DIR = resolve(import.meta.dirname, "..", "..")
const DEFAULT_OUT = join(PKG_DIR, "output", "p5-fsc-offline-audit")
const SAMPLE_LIMIT = 5
const MAX_DISCOVERY_DEPTH = 14
const DIRECT_PREVIEW_SKILLS = new Set([11031, 11032, 11041, 11043, 11071, 12031, 14011, 14071, 14073, 22021, 22023, 23011, 23013])
const URGENT_SURVIVAL_FIELDS = new Set(["opp.threat.lethal", "opp.threat.lethalP", "opp.threat.lethalPPost"])

interface Options {
  runRoots: string[] | null
  outDir: string
  maxRuns: number | null
  help: boolean
}

type Outcome = "win" | "loss" | "draw" | "unknown"
type MetricSamples = Record<"all" | Outcome, Sample[]>

interface Sample {
  runDir: string
  gameDir: string
  seq: number
  round: number
  turn: number
  outcome: Outcome
  activeIntent: string | null
  actualAction: string
  detail?: Record<string, string | number | boolean | null>
}

interface Metric {
  count: number
  byOutcome: Record<Outcome, number>
  samples: MetricSamples
}

interface PointId {
  runDir: string
  gameDir: string
  seq: number
  round: number
  turn: number
  outcome: Outcome
  activeIntent: string | null
  actualAction: string
}

interface Discovery {
  roots: string[]
  candidates: string[]
  skipped: Record<string, number>
  skippedRuns: Array<{ runDir: string; reason: string }>
  scannedDirectories: number
  maxDepthSkipped: number
}

interface RunSummary {
  planId?: string
  gameVersion?: string
  perGame?: Array<{ gameDir: string; planSide: 0 | 1; winner: 0 | 1 | null }>
}

interface PortfolioSidecar {
  routing?: string
  singles?: Array<{ label?: string; planRef?: string }>
}

interface RunAudit {
  runDir: string
  planId: string
  gameVersion: Version
  shape: "single" | "portfolio-general-only"
  gamesRead: number
  gamesAudited: number
  actionPoints: number
  localOrScriptPoints: number
  replayPointKeyMismatches: number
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

interface AuditState {
  runs: RunAudit[]
  skippedGames: Record<string, number>
  lean: {
    backfillAttempted: number
    backfillRestored: number
    backfillMissed: number
    droppedNoSignature: number
    droppedUnparsable: number
    opening: {
      included: Record<string, number>
      droppedNoSignature: Record<string, number>
      droppedUnparsable: Record<string, number>
      selectCardExcluded: number
    }
  }
  actionPoints: Metric
  localOrScriptPoints: Metric
  replayPointKeyMismatches: Metric
  missingTraceEntries: Metric
  signal1a: {
    missedLethal: Metric
    lethalAlreadyTaken: Metric
    unmeasured: Record<string, Metric>
    flagStrata: Record<string, { denominator: Metric; missedLethal: Metric }>
    previewCalls: number
    proofs: number
    candidateAvailablePoints: number
  }
  signal1b: {
    shadowed: Metric
    byKind: Record<string, Metric>
    unmeasuredStaticContext: Record<string, Metric>
    flagConditionCandidates: Metric
    flagStrata: Record<string, { denominator: Metric; shadowed: Metric }>
    topShadowingBranches: Map<string, { metric: Metric; kinds: Set<string> }>
    topShadowingBranchesByIntent: Map<string, { metric: Metric; kinds: Set<string>; activeIntentId: string; ruleKey: string }>
  }
  signal2: {
    denominator: Metric
    candidateAvailablePoints: number
    excluded: Record<string, Metric>
    lowChoiceKinds: Record<string, Metric>
    readyEntry: Metric
    whenTrueUpperBound: Metric
    confirmedExecutable: Metric
    unconfirmedExecutable: Metric
    unmeasuredStaticContext: Record<string, Metric>
    alternativeConditionStrata: Record<string, Metric>
    flagStrata: Record<string, { denominator: Metric; whenTrueUpperBound: Metric; confirmedExecutable: Metric }>
    byLowChoiceKind: Record<string, Metric>
    byAlternativeIntent: Map<string, Metric>
  }
}

function emptySamples(): MetricSamples {
  return { all: [], win: [], loss: [], draw: [], unknown: [] }
}

function metric(): Metric {
  return { count: 0, byOutcome: { win: 0, loss: 0, draw: 0, unknown: 0 }, samples: emptySamples() }
}

function add(metricValue: Metric, point: PointId, detail?: Sample["detail"], amount = 1): void {
  metricValue.count += amount
  metricValue.byOutcome[point.outcome] += amount
  const sample: Sample = {
    runDir: point.runDir,
    gameDir: point.gameDir,
    seq: point.seq,
    round: point.round,
    turn: point.turn,
    outcome: point.outcome,
    activeIntent: point.activeIntent,
    actualAction: point.actualAction,
    ...(detail !== undefined ? { detail } : {}),
  }
  if (metricValue.samples.all.length < SAMPLE_LIMIT) metricValue.samples.all.push(sample)
  if (metricValue.samples[point.outcome].length < SAMPLE_LIMIT) metricValue.samples[point.outcome].push(sample)
}

function addReason(target: Record<string, Metric>, reason: string, point: PointId, detail?: Sample["detail"]): void {
  target[reason] ??= metric()
  add(target[reason], point, detail)
}

function makeState(): AuditState {
  const flagStrata1a = Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((key) => [key, { denominator: metric(), missedLethal: metric() }]))
  const flagStrata1b = Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((key) => [key, { denominator: metric(), shadowed: metric() }]))
  const flagStrata2 = Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((key) => [key, { denominator: metric(), whenTrueUpperBound: metric(), confirmedExecutable: metric() }]))
  return {
    runs: [],
    skippedGames: {},
    lean: {
      backfillAttempted: 0, backfillRestored: 0, backfillMissed: 0, droppedNoSignature: 0, droppedUnparsable: 0,
      opening: { included: {}, droppedNoSignature: {}, droppedUnparsable: {}, selectCardExcluded: 0 },
    },
    actionPoints: metric(),
    localOrScriptPoints: metric(),
    replayPointKeyMismatches: metric(),
    missingTraceEntries: metric(),
    signal1a: {
      missedLethal: metric(), lethalAlreadyTaken: metric(), unmeasured: {}, flagStrata: flagStrata1a,
      previewCalls: 0, proofs: 0, candidateAvailablePoints: 0,
    },
    signal1b: {
      shadowed: metric(), byKind: {}, unmeasuredStaticContext: {}, flagConditionCandidates: metric(),
      flagStrata: flagStrata1b, topShadowingBranches: new Map(), topShadowingBranchesByIntent: new Map(),
    },
    signal2: {
      denominator: metric(), candidateAvailablePoints: 0, excluded: {}, lowChoiceKinds: {}, readyEntry: metric(), whenTrueUpperBound: metric(),
      confirmedExecutable: metric(), unconfirmedExecutable: metric(), unmeasuredStaticContext: {},
      alternativeConditionStrata: { non_flag_condition: metric(), flag_reconstructed: metric() }, flagStrata: flagStrata2,
      byLowChoiceKind: {}, byAlternativeIntent: new Map(),
    },
  }
}

function parseArgs(argv: readonly string[]): Options {
  const args = argv.filter((arg) => arg !== "--")
  const runRoots: string[] = []
  let outDir = DEFAULT_OUT
  let maxRuns: number | null = null
  let help = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === "--help" || arg === "-h") {
      help = true
    } else if (arg === "--runs") {
      const value = args[++i]
      if (!value) throw new Error("--runs requires a comma-separated value")
      runRoots.push(...value.split(",").map((part) => part.trim()).filter(Boolean))
    } else if (arg.startsWith("--runs=")) {
      runRoots.push(...arg.slice("--runs=".length).split(",").map((part) => part.trim()).filter(Boolean))
    } else if (arg === "--out") {
      const value = args[++i]
      if (!value) throw new Error("--out requires a directory")
      outDir = resolve(PKG_DIR, value)
    } else if (arg.startsWith("--out=")) {
      outDir = resolve(PKG_DIR, arg.slice("--out=".length))
    } else if (arg === "--max-runs") {
      maxRuns = Number(args[++i])
    } else if (arg.startsWith("--max-runs=")) {
      maxRuns = Number(arg.slice("--max-runs=".length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  if (maxRuns !== null && (!Number.isSafeInteger(maxRuns) || maxRuns <= 0)) throw new Error("--max-runs must be a positive integer")
  if (runRoots.length === 0 && maxRuns !== null) throw new Error("--max-runs requires an explicit --runs value")
  return { runRoots: runRoots.length > 0 ? runRoots : null, outDir, maxRuns, help }
}

function printHelp(): void {
  console.log(`Usage:
  pnpm exec gnx scripts/analysis/p5-fsc-offline-audit.ts
  pnpm exec gnx scripts/analysis/p5-fsc-offline-audit.ts -- --runs <runDirOrArchiveRoot[,more...]> [--out <dir>] [--max-runs N]

Defaults discover the latest formal V3 run, the latest probability-tool Stage 2 run,
probability-tool Stage 3, recent strategy-ablation runs, and the Mesh tournament.
--max-runs is a debugging limit and requires --runs.`)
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

async function latestNamedDir(parent: string, prefix: string): Promise<string | null> {
  try {
    const names = (await readdir(parent, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
      .map((entry) => entry.name)
      .sort()
    return names.length > 0 ? join(parent, names[names.length - 1]) : null
  } catch {
    return null
  }
}

async function defaultRoots(): Promise<string[]> {
  const output = join(PKG_DIR, "output")
  const roots: string[] = []
  const formal = await latestNamedDir(output, "v3-formal-multigen-crn32-")
  if (formal !== null) roots.push(join(formal, "out"))
  const stage2 = await latestNamedDir(join(output, "v3-prob-tool-stage2"), "run-")
  if (stage2 !== null) roots.push(stage2)
  const stage3 = join(output, "v3-prob-tool-stage3", "out")
  if (await exists(stage3)) roots.push(stage3)
  const pinnedStrategy = join(output, "v3-strategy-ablation-20261216-d4", "out")
  if (await exists(pinnedStrategy)) roots.push(pinnedStrategy)
  const latestStrategy = await latestNamedDir(output, "v3-strategy-ablation-2")
  if (latestStrategy !== null) {
    const latestStrategyOut = join(latestStrategy, "out")
    if (await exists(latestStrategyOut) && !roots.includes(latestStrategyOut)) roots.push(latestStrategyOut)
  }
  const mesh = join(output, "mesh-v2-p4-tournament-20260915")
  if (await exists(mesh)) roots.push(mesh)
  return roots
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
    discovery.skipped.missing_input_root = (discovery.skipped.missing_input_root ?? 0) + 1
    discovery.skippedRuns.push({ runDir: displayPath(root), reason: "missing_input_root" })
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
    discovery.skipped.unreadable_directory = (discovery.skipped.unreadable_directory ?? 0) + 1
    return
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue
    if (["node_modules", ".git", "_viewer", "_viewer-dev", "p5-fsc-offline-audit"].includes(entry.name)) continue
    await discoverUnder(join(root, entry.name), found, discovery, depth + 1)
  }
}

function emptyCounters(): Counters {
  return { cardPlayedThisGame: new Map(), tuningsThisGame: 0, oppCardPlayedThisGame: new Map(), diceSpentThisTurn: 0 }
}

function bump(map: Map<number, number>, id: number): void {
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
    for (const id of point.oppRevealedCardDefIds ?? []) bump(counters.oppCardPlayedThisGame, id)
    result.push({
      cardPlayedThisGame: new Map(counters.cardPlayedThisGame),
      tuningsThisGame: counters.tuningsThisGame,
      oppCardPlayedThisGame: new Map(counters.oppCardPlayedThisGame),
      diceSpentThisTurn: counters.diceSpentThisTurn,
    })
    const chosen = point.chosenAction
    if (chosen?.actionCase === "playCard" && chosen.cardDefId !== undefined) bump(counters.cardPlayedThisGame, chosen.cardDefId)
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
    for (const id of deck.cards) bump(result, id)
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

function firstHit(view: PointView): string | null {
  for (const item of view.ordered) {
    if (evaluateWhenAll(item.rule.when, view.ctxs[item.layerIndex])) return ruleKeyOf(item.rule, attributionOfOrdered(item))
  }
  return null
}

function buildViews(input: ReplayChainInput, corpus: ReplayCorpus, data: GameData): PointView[] {
  const spec: ChainLayerSpec = input.layered === true
    ? { plan: input.general, layer: "general" }
    : { plan: input.general }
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
      const step = stepIntent({
        index, slot,
        evalAll: (when) => evaluateWhenAll(when, ctxs[0]),
        evalAny: (when) => when !== undefined && when.some((condition) => evaluateWhenAll([condition], ctxs[0])),
      })
      intentViews.push({ id: step.activeIntentId, transition: step.transition, from: step.from, actions: slot.actionsSinceEntry })
      const active = step.activeIntentId === null ? null : index.byId.get(step.activeIntentId) ?? null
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

function outcomeOf(summary: RunSummary | undefined, gameDir: string): Outcome {
  const game = summary?.perGame?.find((item) => item.gameDir === gameDir)
  if (!game || (game.planSide !== 0 && game.planSide !== 1)) return "unknown"
  if (game.winner === null || game.winner === undefined) return "draw"
  return game.winner === game.planSide ? "win" : "loss"
}

function refs(when: readonly WhenConditionV1[] | undefined): string[] {
  return whenFieldPathsOf(when)
}

function hasFlagReference(fields: readonly string[]): boolean {
  return fields.some((field) => field.startsWith("plan.flag.") || field.startsWith("plan.turnFlag."))
}

function staticBlindReasons(fields: readonly string[], opponentDeckAvailable: boolean): string[] {
  const reasons = new Set<string>()
  for (const field of fields) {
    if (field.startsWith("opp.estimate.")) reasons.add("opponent_estimate_not_in_replay")
    if (!opponentDeckAvailable && field.startsWith("opp.hand.hasCardP.")) reasons.add("opponent_deck_not_in_plan")
    if (field === "self.firstMoverThisRound") reasons.add("round_first_mover_not_in_replay")
    if (field === "actionsTakenThisTurn") reasons.add("actions_taken_this_turn_defaults_to_zero")
    if (field === "self.lastActionCase") reasons.add("last_action_case_defaults_to_none")
    if (field.startsWith("self.skillUsedThisTurn.")) reasons.add("skills_this_turn_default_to_empty")
    if (field.startsWith("self.cardPlayedThisTurn.")) reasons.add("cards_this_turn_default_to_empty")
  }
  return [...reasons].sort()
}

function intentTransitionFields(intent: PlanIntentV2): string[] {
  const conditions: Array<readonly WhenConditionV1[] | undefined> = [
    intent.entry_when, intent.success_when, intent.fail_when, intent.interrupt_when,
    ...(intent.next ?? []).map((edge) => edge.condition),
    ...(intent.script?.steps ?? []).map((step) => step.checkpoint),
  ]
  return conditions.flatMap((when) => refs(when))
}

function emergencyKinds(rule: ChainScopedRule): string[] {
  const fields = refs(rule.when)
  const kinds: string[] = []
  if (rule.then.kills === true) kinds.push("kills_true")
  if (fields.some((field) => URGENT_SURVIVAL_FIELDS.has(field))) kinds.push("urgent_survival_condition")
  return kinds
}

function isLocalOrScript(entry: PlanTraceEntry): boolean {
  return entry.matchedRule?.scope === "script" || entry.matchedRule?.layer === "intent" || typeof entry.matchedRule?.intentId === "string"
}

function actualActionOf(entry: PlanTraceEntry): string {
  const chosen = entry.chosen
  if (!chosen) return "unavailable"
  const ids = [chosen.skillDefId, chosen.cardDefId, chosen.targetDefId, ...(chosen.targetDefIds ?? [])]
    .filter((value): value is number => typeof value === "number")
  return `${chosen.actionCase}${ids.length > 0 ? `:${ids.join(":")}` : ""}`
}

function activeIntentId(entry: PlanTraceEntry, view: PointView): string | null {
  if (entry.intent !== undefined) return entry.intent.id
  return entry.matchedRule?.intentId ?? (isLocalOrScript(entry) ? view.intents[0]?.id ?? null : null)
}

function findIntent(plan: AnyGamePlanV1V2, id: string | null): PlanIntentV2 | null {
  if (id === null) return null
  return ((plan as { intents?: PlanIntentV2[] }).intents ?? []).find((intent) => intent.id === id) ?? null
}

function actualConditionFields(entry: PlanTraceEntry, plan: AnyGamePlanV1V2): string[] {
  const matched = entry.matchedRule
  if (!matched) return []
  const intent = findIntent(plan, matched.intentId ?? entry.intent?.id ?? null)
  if (matched.scope === "script" && intent !== null) {
    return refs(intent.script?.steps[matched.priority]?.checkpoint)
  }
  if (intent !== null && (matched.layer === "intent" || matched.intentId !== undefined)) {
    return refs(intent.rules.find((rule) => rule.priority === matched.priority)?.when)
  }
  if (matched.scope === "phase") {
    return refs((plan.phases ?? []).find((phase) => phase.phaseId === entry.phaseId)?.rules.find((rule) => rule.priority === matched.priority)?.when)
  }
  return refs((plan.rules ?? []).find((rule) => rule.priority === matched.priority)?.when)
}

function matchContextOf(point: ReplayPoint, side: 0 | 1, plan: AnyGamePlanV1V2): ActionMatchContext | null {
  const self = point.state.player[side]
  const opponent = point.state.player[side === 0 ? 1 : 0]
  if (!self || !opponent) return null
  const defIdByEntityId = new Map<number, number>()
  for (const player of point.state.player) for (const character of player.character) defIdByEntityId.set(character.id, character.definitionId)
  return {
    gameData: undefined as never,
    opponentCharacterIds: new Set(opponent.character.map((character) => character.id)),
    opponentActiveId: opponent.activeCharacterId,
    defIdByEntityId,
    selfHandCardDefIds: new Map(self.handCard.map((card) => [card.id, card.definitionId])),
    opponentHp: new Map(opponent.character.map((character) => [character.id, character.health])),
    declaredValues: plan.values,
  }
}

function candidatesOf(entry: PlanTraceEntry): readonly RpcAction[] | null {
  const raw = entry as PlanTraceEntry & { candidates?: unknown; actionCandidates?: unknown }
  const candidates = Array.isArray(raw.candidates) ? raw.candidates : Array.isArray(raw.actionCandidates) ? raw.actionCandidates : null
  return candidates as readonly RpcAction[] | null
}

function usesPreviewWhiteListOutside(candidates: readonly RpcAction[]): boolean {
  return candidates.some((action) => action.validity === ActionValidity.VALID && action.action?.$case === "useSkill"
    && !DIRECT_PREVIEW_SKILLS.has(action.action.value.skillDefinitionId)
    && action.preview.some((mutation) => mutation.mutation?.$case === "damage" && mutation.mutation.value.causeDefeated))
}

function addLean(state: AuditState, corpus: ReplayCorpus): void {
  const diagnostics = corpus.diagnostics
  if (!diagnostics) return
  state.lean.backfillAttempted += diagnostics.backfillAttempted
  state.lean.backfillRestored += diagnostics.backfillRestored
  state.lean.backfillMissed += diagnostics.backfillMissed
  state.lean.droppedNoSignature += diagnostics.droppedNoSignature
  state.lean.droppedUnparsable += diagnostics.droppedUnparsable
  if (diagnostics.opening !== undefined) {
    const opening = diagnostics.opening
    for (const [method, count] of Object.entries(opening.included)) {
      state.lean.opening.included[method] = (state.lean.opening.included[method] ?? 0) + count
    }
    for (const [method, count] of Object.entries(opening.droppedNoSignature)) {
      state.lean.opening.droppedNoSignature[method] = (state.lean.opening.droppedNoSignature[method] ?? 0) + count
    }
    for (const [method, count] of Object.entries(opening.droppedUnparsable)) {
      state.lean.opening.droppedUnparsable[method] = (state.lean.opening.droppedUnparsable[method] ?? 0) + count
    }
    state.lean.opening.selectCardExcluded += opening.selectCardExcluded
  }
}

async function auditRun(runDir: string, state: AuditState, discovery: Discovery, dataCache: Map<Version, GameData>): Promise<void> {
  const shownRun = displayPath(runDir)
  const plan = await readJson<AnyGamePlanV1V2>(join(runDir, "plan.side0.json"))
  if (!plan) {
    discovery.skipped.missing_or_unreadable_v2_plan = (discovery.skipped.missing_or_unreadable_v2_plan ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "missing_or_unreadable_v2_plan" })
    return
  }
  if (plan.version !== "GamePlanV2") {
    discovery.skipped.not_game_plan_v2 = (discovery.skipped.not_game_plan_v2 ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "not_game_plan_v2" })
    return
  }
  const portfolio = await readJson<PortfolioSidecar>(join(runDir, "portfolio.side0.json"))
  const routing = portfolio?.routing ?? "general-only"
  if (portfolio !== undefined && routing !== "general-only") {
    discovery.skipped.unresolved_single_route = (discovery.skipped.unresolved_single_route ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: `unresolved_single_route:${routing}` })
    return
  }
  const summary = await readJson<RunSummary>(join(runDir, "summary.json"))
  if (summary?.planId !== undefined && summary.planId !== plan.planId) {
    discovery.skipped.plan_summary_id_mismatch = (discovery.skipped.plan_summary_id_mismatch ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "plan_summary_id_mismatch" })
    return
  }
  const version = parseGameVersion(plan.context.gameVersion ?? summary?.gameVersion)
  if (version === undefined) {
    discovery.skipped.unsupported_game_version = (discovery.skipped.unsupported_game_version ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "unsupported_game_version" })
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
  } catch (error) {
    discovery.skipped.corpus_read_error = (discovery.skipped.corpus_read_error ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: `corpus_read_error:${error instanceof Error ? error.message : String(error)}` })
    return
  }
  addLean(state, corpus)
  if (corpus.points.length === 0) {
    discovery.skipped.no_replayable_action_points = (discovery.skipped.no_replayable_action_points ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "no_replayable_action_points" })
    return
  }

  const traces = new Map<string, PlanTraceFile>()
  const validPoints: ReplayPoint[] = []
  for (const game of [...new Set(corpus.points.map((point) => point.game))].sort()) {
    const trace = await readJson<PlanTraceFile>(join(runDir, game, "plan_trace.json"))
    if (!trace || !Array.isArray(trace.entries)) {
      state.skippedGames.missing_or_unreadable_trace = (state.skippedGames.missing_or_unreadable_trace ?? 0) + 1
      continue
    }
    if (typeof trace.planId === "string" && trace.planId !== plan.planId) {
      state.skippedGames.trace_plan_id_mismatch = (state.skippedGames.trace_plan_id_mismatch ?? 0) + 1
      continue
    }
    traces.set(game, trace)
    validPoints.push(...corpus.points.filter((point) => point.game === game))
  }
  if (validPoints.length === 0) {
    discovery.skipped.no_plan_associated_points = (discovery.skipped.no_plan_associated_points ?? 0) + 1
    discovery.skippedRuns.push({ runDir: shownRun, reason: "no_plan_associated_points" })
    return
  }
  corpus = { ...corpus, gameCount: traces.size, points: validPoints }
  const input: ReplayChainInput = portfolio !== undefined
    ? { general: plan, layered: true, evolutionV3: true }
    : { general: plan, evolutionV3: false }
  const publicReplay = replayChainPlan(input, corpus, data)
  const views = buildViews(input, corpus, data)
  const skillTypeIndex = buildSkillTypeIndex(data)
  const opponentDeckAvailable = opponentDeckOf(plan) !== undefined
  let mismatches = 0
  let localPoints = 0

  for (const [i, point] of corpus.points.entries()) {
    const id: PointId = {
      runDir: shownRun,
      gameDir: point.game,
      seq: point.seq,
      round: point.round,
      turn: point.turn,
      outcome: outcomeOf(summary, point.game),
      activeIntent: null,
      actualAction: "unavailable",
    }
    const ownKey = firstHit(views[i])
    const rawEntry = traces.get(point.game)?.entries.find((candidate) => candidate.seq === point.seq)
    const entry = rawEntry !== undefined && rawEntry.method === "action" ? rawEntry : undefined
    if (entry !== undefined) {
      id.activeIntent = activeIntentId(entry, views[i])
      id.actualAction = actualActionOf(entry)
    }
    add(state.actionPoints, id)
    if (ownKey !== publicReplay.pointKeys[i]) {
      mismatches++
      add(state.replayPointKeyMismatches, id, { own: ownKey ?? "<fallback>", public: publicReplay.pointKeys[i] ?? "<fallback>" })
      continue
    }
    if (entry === undefined) {
      add(state.missingTraceEntries, id)
      continue
    }
    const localPoint = isLocalOrScript(entry)
    if (!localPoint && entry.intent?.id == null) continue
    const activeId = id.activeIntent
    const activeIntent = findIntent(plan, activeId)
    const actualFields = actualConditionFields(entry, plan)
    const conditionFields = [...actualFields, ...(activeIntent ? intentTransitionFields(activeIntent) : [])]
    const flagKey = hasFlagReference(conditionFields) ? "flag_reconstructed" : "non_flag_condition"
    const side = point.side ?? corpus.side
    const candidates = candidatesOf(entry)
    let shadowedHere = false
    let missedLethalHere = false

    if (localPoint) {
      localPoints++
      add(state.localOrScriptPoints, id)
      add(state.signal1a.flagStrata[flagKey].denominator, id)
      if (candidates !== null && candidates.length > 0) state.signal1a.candidateAvailablePoints++
      if (candidates === null || candidates.length === 0) {
        addReason(state.signal1a.unmeasured, "unmeasured_missing_candidates", id, {
          activeIntent: activeId,
          candidateCount: candidates === null ? null : candidates.length,
        })
      } else {
        state.signal1a.previewCalls++
        let proof: ReturnType<typeof previewLethal>
        let previewError = false
        try {
          proof = previewLethal({
            view: point.state as PbViewState,
            side,
            gameVersion: version,
            data,
            candidates: candidates.map((action, index) => ({ index, action })),
            budget: tacticalBudgetOf({ ...TURN_SOLVER_DISABLED, enabled: true }),
          })
        } catch {
          proof = undefined
          previewError = true
          addReason(state.signal1a.unmeasured, "unmeasured_preview_error", id)
        }
        if (proof !== undefined) {
          state.signal1a.proofs++
          const proofSkill = proof.choice.action.action?.$case === "useSkill" ? proof.choice.action.action.value.skillDefinitionId : undefined
          const chosen = entry.chosen
          if (chosen === null || chosen === undefined || typeof chosen.actionCase !== "string") {
            addReason(state.signal1a.unmeasured, "unmeasured_actual_action_missing", id, { proofSkill: proofSkill ?? null })
          } else {
            const chosenSkill = chosen.actionCase === "useSkill" ? chosen.skillDefId : undefined
            if (chosenSkill !== undefined && chosenSkill === proofSkill) {
              add(state.signal1a.lethalAlreadyTaken, id, { skillDefId: proofSkill ?? null })
            } else {
              missedLethalHere = true
              add(state.signal1a.missedLethal, id, { proofSkill: proofSkill ?? null, chosenSkill: chosenSkill ?? null, activeIntent: activeId })
              add(state.signal1a.flagStrata[flagKey].missedLethal, id, { proofSkill: proofSkill ?? null })
            }
          }
        } else if (!previewError) {
          if (usesPreviewWhiteListOutside(candidates)) {
            addReason(state.signal1a.unmeasured, "unmeasured_out_of_whitelist", id)
          } else {
            addReason(state.signal1a.unmeasured, "unmeasured_no_certificate", id)
          }
        }
      }

      const kindsHere = new Set<string>()
      const staticHere = new Set<string>()
      const trueEmergencyFields: string[] = []
      const shadowedRuleKeys: string[] = []
      const shadowedKeysByKind = new Map<string, string[]>()
      const flagCandidateRuleKeys: string[] = []
      for (const item of views[i].ordered) {
        if (item.rule.layer === "intent" || item.rule.scope === "script") continue
        const kinds = emergencyKinds(item.rule)
        if (kinds.length === 0) continue
        const fields = refs(item.rule.when)
        const key = ruleKeyOf(item.rule, attributionOfOrdered(item))
        if (hasFlagReference(fields)) flagCandidateRuleKeys.push(key)
        const blind = staticBlindReasons(fields, opponentDeckAvailable)
        if (blind.length > 0) {
          for (const reason of blind) staticHere.add(reason)
          continue
        }
        if (!evaluateWhenAll(item.rule.when, views[i].ctxs[item.layerIndex])) continue
        shadowedHere = true
        trueEmergencyFields.push(...fields)
        shadowedRuleKeys.push(key)
        for (const kind of kinds) kindsHere.add(kind)
        for (const kind of kinds) shadowedKeysByKind.set(kind, [...(shadowedKeysByKind.get(kind) ?? []), key])
        const branch = state.signal1b.topShadowingBranches.get(key) ?? { metric: metric(), kinds: new Set<string>() }
        for (const kind of kinds) branch.kinds.add(kind)
        add(branch.metric, id, { activeIntent: activeId, shadowedRuleKeys: key })
        state.signal1b.topShadowingBranches.set(key, branch)
        const activeKey = activeId ?? "<none>"
        const combinedKey = `${activeKey}|${key}`
        const combined = state.signal1b.topShadowingBranchesByIntent.get(combinedKey)
          ?? { metric: metric(), kinds: new Set<string>(), activeIntentId: activeKey, ruleKey: key }
        for (const kind of kinds) combined.kinds.add(kind)
        add(combined.metric, id, { activeIntentId: activeKey, shadowedRuleKeys: key })
        state.signal1b.topShadowingBranchesByIntent.set(combinedKey, combined)
      }
      if (flagCandidateRuleKeys.length > 0) add(state.signal1b.flagConditionCandidates, id, { flagEmergencyRuleKeys: flagCandidateRuleKeys.join(",") })
      const flag1b = hasFlagReference([...actualFields, ...trueEmergencyFields]) ? "flag_reconstructed" : "non_flag_condition"
      add(state.signal1b.flagStrata[flag1b].denominator, id)
      for (const reason of staticHere) addReason(state.signal1b.unmeasuredStaticContext, reason, id)
      if (shadowedHere) {
        add(state.signal1b.shadowed, id, { activeIntent: activeId, kinds: [...kindsHere].sort().join("+"), shadowedRuleKeys: shadowedRuleKeys.join(",") })
        add(state.signal1b.flagStrata[flag1b].shadowed, id, { activeIntent: activeId, shadowedRuleKeys: shadowedRuleKeys.join(",") })
        for (const kind of kindsHere) addReason(state.signal1b.byKind, kind, id, { activeIntent: activeId, shadowedRuleKeys: (shadowedKeysByKind.get(kind) ?? []).join(",") })
      }
    }

    if (missedLethalHere) {
      addReason(state.signal2.excluded, "excluded_signal_1a", id)
      continue
    }
    if (shadowedHere) {
      addReason(state.signal2.excluded, "excluded_signal_1b", id)
      continue
    }
    if (entry.matchedRule?.scope === "script") {
      addReason(state.signal2.excluded, "excluded_actual_script_step", id)
      continue
    }
    if (activeId === null || activeIntent === null) {
      addReason(state.signal2.excluded, "excluded_no_active_intent", id)
      continue
    }
    let lowKind: string | null = null
    if (isLocalOrScript(entry) && entry.matchedRule?.intentId !== undefined) {
      const orderedRules = [...activeIntent.rules].sort((a, b) => a.priority - b.priority)
      if (orderedRules.length > 1 && orderedRules[orderedRules.length - 1].priority === entry.matchedRule.priority) lowKind = "local_last_priority_rule"
    } else if (entry.fallbackUsed) {
      lowKind = "fallback_with_active_intent"
    } else {
      lowKind = "global_with_active_intent"
    }
    if (lowKind === null) {
      addReason(state.signal2.excluded, "excluded_not_low_choice_proxy", id)
      continue
    }
    add(state.signal2.denominator, id, { lowKind, activeIntent: activeId })
    if (candidates !== null && candidates.length > 0) state.signal2.candidateAvailablePoints++
    addReason(state.signal2.lowChoiceKinds, lowKind, id)
    const intents = (plan as { intents?: PlanIntentV2[] }).intents ?? []
    const denominatorFlag2 = hasFlagReference(actualFields) ? "flag_reconstructed" : "non_flag_condition"
    add(state.signal2.flagStrata[denominatorFlag2].denominator, id, { lowKind })
    let upperHere = false
    const readyAlternativeIds: string[] = []
    const upperAlternativeIds: string[] = []
    const confirmedAlternativeIds: string[] = []
    const unconfirmedAlternativeIds: string[] = []
    const unconfirmedReasons = new Set<string>()
    const static2 = new Map<string, Set<string>>()
    const readyEntryFields: string[] = []
    const upperLocalFields: string[] = []
    const recordStatic = (reason: string, alternativeId: string): void => {
      const alternatives = static2.get(reason) ?? new Set<string>()
      alternatives.add(alternativeId)
      static2.set(reason, alternatives)
    }
    for (const alternative of intents) {
      if (alternative.id === activeId) continue
      const entryFields = refs(alternative.entry_when)
      const entryBlind = staticBlindReasons(entryFields, opponentDeckAvailable)
      if (entryBlind.length > 0) {
        for (const reason of entryBlind) recordStatic(reason, alternative.id)
        continue
      }
      if (!evaluateWhenAll(alternative.entry_when, views[i].ctxs[0])) continue
      readyAlternativeIds.push(alternative.id)
      readyEntryFields.push(...entryFields)
      let local: DecisionRuleV1 | undefined
      for (const rule of [...alternative.rules].sort((a, b) => a.priority - b.priority)) {
        const blind = staticBlindReasons(refs(rule.when), opponentDeckAvailable)
        if (blind.length > 0) {
          for (const reason of blind) recordStatic(reason, alternative.id)
          continue
        }
        if (evaluateWhenAll(rule.when, views[i].ctxs[0])) {
          local = rule
          break
        }
      }
      const alternativeFlag = hasFlagReference([...entryFields, ...(local ? refs(local.when) : [])]) ? "flag_reconstructed" : "non_flag_condition"
      add(state.signal2.alternativeConditionStrata[alternativeFlag], id, { alternativeIntentIds: alternative.id, localWhenMatched: local !== undefined })
      if (!local) continue
      upperHere = true
      upperAlternativeIds.push(alternative.id)
      upperLocalFields.push(...refs(local.when))
      add(state.signal2.byAlternativeIntent.get(alternative.id) ?? (() => {
        const created = metric()
        state.signal2.byAlternativeIntent.set(alternative.id, created)
        return created
      })(), id, { alternativeIntentIds: alternative.id, lowKind })
      if (candidates === null || candidates.length === 0) {
        unconfirmedReasons.add("missing_candidates")
        unconfirmedAlternativeIds.push(alternative.id)
      } else {
        const matchBase = matchContextOf(point, side, plan)
        if (matchBase === null) {
          unconfirmedReasons.add("invalid_public_view")
          unconfirmedAlternativeIds.push(alternative.id)
        } else {
          const matchContext = { ...matchBase, gameData: data }
          const matched = candidates.some((action) => action.validity === ActionValidity.VALID && candidateMatchesSpec(local.then, action, matchContext, skillTypeIndex))
          if (matched) {
            confirmedAlternativeIds.push(alternative.id)
          } else {
            unconfirmedReasons.add("no_candidate_matches_then")
            unconfirmedAlternativeIds.push(alternative.id)
          }
        }
      }
    }
    for (const [reason, alternatives] of static2) {
      addReason(state.signal2.unmeasuredStaticContext, reason, id, { alternativeIntentIds: [...alternatives].sort().join(",") })
    }
    const eventFlag2 = hasFlagReference([...actualFields, ...readyEntryFields, ...upperLocalFields]) ? "flag_reconstructed" : "non_flag_condition"
    if (readyAlternativeIds.length > 0) add(state.signal2.readyEntry, id, { alternativeIntentIds: readyAlternativeIds.join(","), lowKind })
    if (upperHere) {
      add(state.signal2.whenTrueUpperBound, id, { activeIntent: activeId, lowKind, alternativeIntentIds: upperAlternativeIds.join(",") })
      add(state.signal2.flagStrata[eventFlag2].whenTrueUpperBound, id, { lowKind, alternativeIntentIds: upperAlternativeIds.join(",") })
      addReason(state.signal2.byLowChoiceKind, lowKind, id, { activeIntent: activeId, alternativeIntentIds: upperAlternativeIds.join(",") })
    }
    if (confirmedAlternativeIds.length > 0) {
      add(state.signal2.confirmedExecutable, id, { alternativeIntentIds: confirmedAlternativeIds.join(","), lowKind })
      add(state.signal2.flagStrata[eventFlag2].confirmedExecutable, id, { alternativeIntentIds: confirmedAlternativeIds.join(",") })
    }
    if (unconfirmedReasons.size > 0) add(state.signal2.unconfirmedExecutable, id, { reasons: [...unconfirmedReasons].sort().join(","), alternativeIntentIds: unconfirmedAlternativeIds.join(",") })
    if (confirmedAlternativeIds.length > 0 && !upperHere) throw new Error(`signal 2 invariant failed at ${shownRun}/${point.game}:${point.seq}`)
  }

  state.runs.push({
    runDir: shownRun,
    planId: plan.planId,
    gameVersion: version,
    shape: portfolio !== undefined ? "portfolio-general-only" : "single",
    gamesRead: corpus.gameCount,
    gamesAudited: traces.size,
    actionPoints: corpus.points.length,
    localOrScriptPoints: localPoints,
    replayPointKeyMismatches: mismatches,
  })
}

function pct(count: number, denominator: number): string {
  return denominator > 0 ? `${(count * 100 / denominator).toFixed(2)}%` : "n/a"
}

function sampleText(samples: readonly Sample[]): string {
  if (samples.length === 0) return "无"
  return samples.map((sample) => {
    const detail = sample.detail === undefined ? "" : ` ${JSON.stringify(sample.detail)}`
    const identity = `\`${sample.runDir}#${sample.gameDir}:seq${sample.seq}\``
    return `${identity} round=${sample.round} turn=${sample.turn} outcome=${sample.outcome} activeIntent=${sample.activeIntent ?? "<none>"} actualAction=${sample.actualAction}${detail}`
  }).join("<br>")
}

function metricRows(name: string, value: Metric, denominator: Metric): string[] {
  return [
    `| ${name} | ${value.count} / ${denominator.count} (${pct(value.count, denominator.count)}) | ${value.byOutcome.win} / ${denominator.byOutcome.win} (${pct(value.byOutcome.win, denominator.byOutcome.win)}) | ${value.byOutcome.loss} / ${denominator.byOutcome.loss} (${pct(value.byOutcome.loss, denominator.byOutcome.loss)}) | ${value.byOutcome.draw + value.byOutcome.unknown} |`,
  ]
}

function metricSamples(name: string, value: Metric): string[] {
  return [
    `- ${name}，总体（至多 5 条）：${sampleText(value.samples.all)}`,
    `- ${name}，胜局（至多 5 条）：${sampleText(value.samples.win)}`,
    `- ${name}，败局（至多 5 条）：${sampleText(value.samples.loss)}`,
  ]
}

function countsText(record: Record<string, number>): string {
  const entries = Object.entries(record).sort((a, b) => a[0].localeCompare(b[0]))
  return entries.length > 0 ? entries.map(([key, value]) => `${key}=${value}`).join("，") : "无"
}

function renderReport(
  options: Options,
  roots: string[],
  discovery: Discovery,
  state: AuditState,
  startedAt: string,
  durationMs: number,
): string {
  const nonFlag1b = state.signal1b.flagStrata.non_flag_condition.shadowed.count
  const flag1b = state.signal1b.flagStrata.flag_reconstructed.shadowed.count
  const route1 = nonFlag1b > 0
    ? "非 flag 层存在“when 为真且实际由局部/脚本规则执行”的全局紧急规则条件上界，可列为核查对象；因归档缺完整 RpcAction 候选无法证实 then 可执行性，不能据此得出方案一收益。"
    : state.signal1b.shadowed.count > 0
      ? "条件上界点全部位于 flag 重建层；flag 由首条 when 为真的规则重建，不是执行归因，不能据此独立确定方案一收益，应先复核这些点的执行期 flag 与候选。"
      : "本次未观察到信号 1b 条件上界点，不支持仅凭本批归档确定方案一收益。"
  const candidate2Note = state.signal2.candidateAvailablePoints === 0
    ? "本次分母中没有可用的归档候选，候选可执行性的可测量点为 0；候选已确认 0 与未确认都是未测量，不能读作零可执行备选。"
    : ""
  const signal2ExcludedTotal = Object.values(state.signal2.excluded).reduce((sum, value) => sum + value.count, 0)
  const signal2NoIntentSkipped = state.actionPoints.count - state.replayPointKeyMismatches.count - state.missingTraceEntries.count - state.signal2.denominator.count - signal2ExcludedTotal
  const auditedGames = state.runs.reduce((sum, run) => sum + run.gamesAudited, 0)
  const planCount = new Set(state.runs.map((run) => run.planId)).size
  const versionCounts: Record<string, number> = {}
  const shapeCounts: Record<string, number> = {}
  for (const run of state.runs) {
    versionCounts[run.gameVersion] = (versionCounts[run.gameVersion] ?? 0) + 1
    shapeCounts[run.shape] = (shapeCounts[run.shape] ?? 0) + 1
  }
  const lines: string[] = [
    "# P5 与有限状态控制器离线审计记录",
    "",
    "本报告是工程审计记录。输入仅为既有对局归档；本次脚本没有发起模型请求、网络请求或新对局。",
    "",
    "## 执行范围",
    "",
    `执行时间为 ${startedAt}，脚本处理耗时 ${(durationMs / 1000).toFixed(2)} 秒。实际入口为 \`packages/gi-agent/scripts/analysis/p5-fsc-offline-audit.ts\`，运行方式是在 \`packages/gi-agent\` 下执行 \`pnpm exec gnx scripts/analysis/p5-fsc-offline-audit.ts\`。`,
    "",
    `归档根共 ${roots.length} 个：${roots.map((root) => `\`${displayPath(root)}\``).join("、")}。${options.maxRuns === null ? "未设置 run 数上限。" : `调试上限为 ${options.maxRuns} 个 run。`}`,
    "",
    `扫描到 ${discovery.candidates.length} 个含直接 \`game-*\` 子目录的候选 run；成功关联并审计 ${state.runs.length} 个 GamePlanV2 run，共 ${state.actionPoints.count} 个 action 决策点。当前活跃脚本步或意图局部规则实际执行的点共 ${state.localOrScriptPoints.count} 个。`,
    "",
    `样本规模：审计 ${auditedGames} 局；覆盖 ${state.runs.length} 个 run、${planCount} 个不同 planId；gameVersion 分布（${countsText(versionCounts)}）；形状分布（${countsText(shapeCounts)}；portfolio-general-only 指带 portfolio 侧车文件且路由为 general-only，single 指没有 portfolio 侧车文件的单树计划，与跳过列表中的单路由 run 不同）。`,
    "",
    "### 跳过统计",
    "",
    "| 原因 | run 数 |",
    "|---|---:|",
    ...(Object.keys(discovery.skipped).length > 0 ? Object.entries(discovery.skipped).sort().map(([reason, count]) => `| ${reason} | ${count} |`) : ["| 无 | 0 |"]),
    "",
    `跳过目录扫描达到深度上限的次数为 ${discovery.maxDepthSkipped}。逐局跳过统计：${Object.keys(state.skippedGames).length > 0 ? Object.entries(state.skippedGames).sort().map(([key, count]) => `${key}=${count}`).join("，") : "无"}。`,
    "",
    "单路由且需要未归档 Single 计划的 run（unresolved_single_route）与非 GamePlanV2 run（not_game_plan_v2）不进入统计；没有据此把 General 计划错配给 Single 轨迹。默认根取正式运行、策略与概率工具目录的 `out/` 或 `run-*`，另有固定的 Mesh 赛事目录；只有 `runs/` 而无 `out/` 的 heldout 目录（如 `v3-strategy-ablation-*-heldout*`）不在默认发现范围，需要显式 `--runs`。所有跳过原因的完整 run 列表在 `summary.json` 的 `discovery.skippedRuns`。",
    "",
    "### lean 回填与逐点求值核对",
    "",
    `lean 签名回填尝试 ${state.lean.backfillAttempted}，恢复 ${state.lean.backfillRestored}，未恢复 ${state.lean.backfillMissed}；无签名剔除 ${state.lean.droppedNoSignature}，签名不可解析剔除 ${state.lean.droppedUnparsable}。这些数直接汇总自 \`loadReplayCorpus\` 的诊断。`,
    "",
    `顶层 backfillAttempted/Restored/Missed 汇总自逐局 backfillTraceSignatures（覆盖 trace 全部条目）；顶层 droppedNoSignature/droppedUnparsable 只统计 action 条目。opening 分项：included（${countsText(state.lean.opening.included)}），droppedNoSignature（${countsText(state.lean.opening.droppedNoSignature)}），droppedUnparsable（${countsText(state.lean.opening.droppedUnparsable)}），selectCardExcluded=${state.lean.opening.selectCardExcluded}。lean run 中未恢复的回填与被剔除的条目以上述计数为覆盖边界，不能读成零遗漏。`,
    "",
    `脚本内逐点求值与公开 \`replayChainPlan\` 的首条规则键不一致点为 ${state.replayPointKeyMismatches.count}；该核对只校验脚本自建静态链与公开回放实现的首条 when 真键一致，不代表与执行期 trace 的 matchedRule 逐点一致（执行期还受 then 可执行性与候选影响，且缺候选未测量）。这些点不进入信号统计。缺少对应 trace 条目的点为 ${state.missingTraceEntries.count}。`,
    "",
    "## 信号 1a：确定击倒被局部规则跳过",
    "",
    "分母为当前活跃脚本步或意图局部规则实际执行的 action 点。只有归档提供完整 `RpcAction` 候选时，脚本才以真实 `TacticalBudget` 调用 `previewLethal`。没有候选、候选为空或 `previewLethal` 返回 undefined 时都不产生“无击倒”结论。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 平局及结果未知 |",
    "|---|---:|---:|---:|---:|",
    ...metricRows("已证实的击倒被跳过", state.signal1a.missedLethal, state.localOrScriptPoints),
    ...metricRows("已证实且实际选择击倒", state.signal1a.lethalAlreadyTaken, state.localOrScriptPoints),
    ...Object.entries(state.signal1a.unmeasured).sort().flatMap(([reason, value]) => metricRows(reason, value, state.localOrScriptPoints)),
    "",
    `实际调用 \`previewLethal\` ${state.signal1a.previewCalls} 次，返回击倒证明 ${state.signal1a.proofs} 份。\`unmeasured_missing_candidates\` 同时覆盖归档未提供候选与候选为空两种情况；\`unmeasured_out_of_whitelist\` 只在候选预览明确出现白名单外击倒技能时计数；\`unmeasured_no_certificate\` 不表示没有击倒。`,
    "",
    `候选存在且非空的局部点为 ${state.signal1a.candidateAvailablePoints} / ${state.localOrScriptPoints.count}；其余局部点没有可用候选，相关击倒证据为未测量，不代表零击倒。\`previewLethal\` 另要求 v4.0.0/v6.6.0、白名单 13 个直接伤害技能、ACTION 相位且当前行动侧、未宣布结束且公开状态与实体审计通过；即便有候选，许多点也不会得到证明。`,
    "",
    "若已得到击倒证明但实际动作缺失（chosen 为 null 或缺少 actionCase），单独计入 `unmeasured_actual_action_missing`，不并入 `missedLethal`。",
    "",
    "flag 分层：`non_flag_condition` 不引用 `plan.flag.*` 或 `plan.turnFlag.*`；`flag_reconstructed` 的相关条件引用这些字段，重建值只作单独观察。1a 的分层条件包括该点实际规则的 `when` 与该点活跃意图的 `entry_when`、`success_when`、`fail_when`、`interrupt_when`、`next[].condition` 与 `script.steps[].checkpoint` 中引用的字段。",
    "",
    "| flag 分层 | 分母 | 已证实的击倒被跳过 |",
    "|---|---:|---:|",
    ...Object.entries(state.signal1a.flagStrata).map(([key, value]) => `| ${key} | ${value.denominator.count} | ${value.missedLethal.count} |`),
    "",
    "## 信号 1b：紧急全局规则条件上界（when 为真且实际由局部/脚本规则执行）",
    "",
    "紧急规则采用封闭判据：非意图局部、非脚本规则中，`then.kills == true`，或条件引用 `opp.threat.lethal`、`opp.threat.lethalP`、`opp.threat.lethalPPost`。只有实际执行归因属于脚本步或意图局部规则且规则 when 为真时，才计入条件上界。`then.kills == true` 只是规则声明；缺完整 RpcAction 候选时无法验证 then 可执行性，因此本节计数是 when 为真的条件上界，不是已证实漏杀或错失紧急规则发生率。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 平局及结果未知 |",
    "|---|---:|---:|---:|---:|",
    ...metricRows("至少一条紧急全局规则 when 为真且实际由局部/脚本规则执行（条件上界）", state.signal1b.shadowed, state.localOrScriptPoints),
    ...Object.entries(state.signal1b.byKind).sort().flatMap(([kind, value]) => metricRows(kind, value, state.localOrScriptPoints)),
    ...Object.entries(state.signal1b.unmeasuredStaticContext).sort().flatMap(([reason, value]) => metricRows(`未测量：${reason}`, value, state.localOrScriptPoints)),
    ...metricRows("含 flag 的紧急条件候选点", state.signal1b.flagConditionCandidates, state.localOrScriptPoints),
    "",
    "`kills_true` 仅表示规则 then 声明 kills 且 when 为真；候选期 kills 是硬过滤，不能由此认定可击杀。`urgent_survival_condition` 仅表示 when 引用生存威胁字段。同一决策点可以同时计入两类；未测量行也可以与条件上界行由不同紧急规则分别计入。这些行不是互斥分类，不能相加得到分母。",
    "",
    "| flag 分层 | 分母 | 条件上界点 | 占同层分母 |",
    "|---|---:|---:|---:|",
    ...Object.entries(state.signal1b.flagStrata).map(([key, value]) => `| ${key} | ${value.denominator.count} | ${value.shadowed.count} | ${pct(value.shadowed.count, value.denominator.count)} |`),
    "",
    "本次逐点上下文与当前 `plan-replay.ts` 使用同一处理顺序：按规则链首条 `when` 为真的规则重建 `sets`/`setsTurn`，`turnFlags` 在 round 变化时清零；这只是静态回放复刻，不等于执行期 matchedRule 的归因。事件分层只使用实际规则与本次条件为真的紧急规则字段；含 flag 的紧急条件候选点另列，不让无关全局规则改变事件分层。当前回放实现未单独接入 `script.steps`，若归档存在脚本步则相关遮蔽与脚本步统计不能作为完整覆盖；phase 选择同样使用静态首条 when 真。",
    "",
    "### 条件上界规则（按规则键，事件=点×规则；按触发次数取前 20）",
    "",
    "| 规则键 | 类别 | 触发次数（点×规则） | 胜局 | 败局 | 样例 |",
    "|---|---|---:|---:|---:|---|",
    ...[...state.signal1b.topShadowingBranches.entries()].sort((a, b) => b[1].metric.count - a[1].metric.count || a[0].localeCompare(b[0])).slice(0, 20).map(([key, value]) =>
      `| ${key} | ${[...value.kinds].sort().join("+")} | ${value.metric.count} | ${value.metric.byOutcome.win} | ${value.metric.byOutcome.loss} | ${sampleText(value.metric.samples.all)} |`),
    "",
    "### 活跃意图与遮蔽规则组合（条件上界；按触发次数取前 20）",
    "",
    "| activeIntentId | shadowedRuleKey | 类别 | 触发次数（点×规则） | 胜局 | 败局 | 样例 |",
    "|---|---|---|---:|---:|---:|---|",
    ...[...state.signal1b.topShadowingBranchesByIntent.values()].sort((a, b) => b.metric.count - a.metric.count || `${a.activeIntentId}|${a.ruleKey}`.localeCompare(`${b.activeIntentId}|${b.ruleKey}`)).slice(0, 20).map((value) =>
      `| ${value.activeIntentId} | ${value.ruleKey} | ${[...value.kinds].sort().join("+")} | ${value.metric.count} | ${value.metric.byOutcome.win} | ${value.metric.byOutcome.loss} | ${sampleText(value.metric.samples.all)} |`),
    "",
    "注：本节两个表的计数是（决策点 × 规则）事件，同一决策点可匹配到多条规则，不能相加等于分母点数；本节两个表只列前 20 项，完整表在 `summary.json`。`top_shadowing_branches` 按 activeIntentId+ruleKey 组合列出，不是时间分桶 branch。规则键由 scope、优先级、phase、层与意图归属组成，是单个计划内的定位键；不同 run 的计划在同一规则键上可以有不同 `when`/`then`，因此按规则键或 (activeIntentId, ruleKey) 聚合时，“类别”列是这些计划触发事件的并集。",
    "",
    "## 信号 2：其他就绪意图的条件上界",
    "",
    "低优备选使用结构代理：当前意图至少有两条局部规则且实际选择最后优先级规则；或者当前意图仍活跃但实际回落到全局规则或兜底。该代理不直接评价动作质量。已计入信号 1b 条件上界的点、已证实被跳过的击倒（`missedLethal`）与实际脚本步点不进入本节分母；由于 1b 是未验证 then 的条件上界、1a 在本批缺候选，本节分母是保守子集，不能读作已排除信号 1 的全部。",
    "",
    `低优备选代理分母为 ${state.signal2.denominator.count}。排除统计：${Object.keys(state.signal2.excluded).length > 0 ? Object.entries(state.signal2.excluded).sort().map(([key, value]) => `${key}=${value.count}`).join("，") : "无"}。`,
    "",
    `另有 ${signal2NoIntentSkipped} 个非局部点因 trace 没有可用的意图 id（\`entry.intent?.id\` 缺失）在低优备选判定前被跳过；它们不属于本节代理分母，也未列入上述排除统计。`,
    "",
    `分母中归档提供非空候选的点为 ${state.signal2.candidateAvailablePoints} / ${state.signal2.denominator.count}。缺候选时 confirmedExecutable 是未测量，不是零可执行备选。`,
    "",
    "`readyEntry` 只表示另一个意图的 `entry_when` 同点为真（`entry_when` 未声明时按真处理），不等于该意图已就绪。`whenTrueUpperBound` 表示 `entry_when` 与至少一条局部规则 `when` 同点为真。只有归档带完整候选时，`confirmedExecutable` 才进一步要求该规则 `then` 至少匹配一个 VALID 候选。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 平局及结果未知 |",
    "|---|---:|---:|---:|---:|",
    ...metricRows("其他意图 entry_when 为真", state.signal2.readyEntry, state.signal2.denominator),
    ...metricRows("entry 与局部 when 上界", state.signal2.whenTrueUpperBound, state.signal2.denominator),
    ...metricRows("候选已确认可执行", state.signal2.confirmedExecutable, state.signal2.denominator),
    ...metricRows("可执行性未确认", state.signal2.unconfirmedExecutable, state.signal2.denominator),
    ...Object.entries(state.signal2.byLowChoiceKind).sort().flatMap(([kind, value]) => metricRows(`上界，当前选择=${kind}`, value, state.signal2.denominator)),
    ...Object.entries(state.signal2.unmeasuredStaticContext).sort().flatMap(([reason, value]) => metricRows(`未测量：${reason}`, value, state.signal2.denominator)),
    "",
    "未测量行按点计数：一个点可因一条备选意图的盲条件列入未测量，同时因另一条备选意图列入条件上界或可执行性未确认，这些行可以重叠，不能相加得到分母。",
    "",
    "分母 flag 分层（仅实际规则条件；事件字段不计入本表分层）：",
    "",
    "| flag 分层 | 分母 |",
    "|---|---:|",
    ...Object.entries(state.signal2.flagStrata).map(([key, value]) => `| ${key} | ${value.denominator.count} |`),
    "",
    "事件 flag 分层（含本次 ready 的 `entry_when` 与匹配到的局部 `when`）：",
    "",
    "| flag 分层 | 条件上界 | 候选已确认 |",
    "|---|---:|---:|",
    ...Object.entries(state.signal2.flagStrata).map(([key, value]) => `| ${key} | ${value.whenTrueUpperBound.count} | ${value.confirmedExecutable.count} |`),
    "",
    "信号 2 的分母分层只看实际规则；事件分层再加入本次 ready 的 `entry_when` 与匹配到的局部 `when`，两张表的同一行属于不同分层口径，不能直接比较或相减。下表按备选意图事件计数：一个事件 = 某点的某条备选意图 `entry_when` 为真（不要求局部规则 `when` 为真，`detail.localWhenMatched` 标出是否匹配到局部规则）；一个决策点有多个备选意图时会分别计入对应行。",
    "",
    "| 备选条件分层 | 事件数 | 胜局 | 败局 |",
    "|---|---:|---:|---:|",
    ...Object.entries(state.signal2.alternativeConditionStrata).map(([key, value]) => `| ${key} | ${value.count} | ${value.byOutcome.win} | ${value.byOutcome.loss} |`),
    "",
    "信号 1a 在缺候选归档上未测量，因此本节分母只是排除已观察到的 1b 条件上界候选与已证实被跳过的击倒（`missedLethal`）后的保守子集；在 1a 完全未测量时，分母仍含可能真实的 1a 点，不能证明已经排除所有信号 1。`whenTrueUpperBound` 也不能替代候选可执行性证明。",
    "",
    "### 其他意图分布（按上界点数取前 20）",
    "",
    "| 意图 | 上界点数 | 胜局 | 败局 | 样例 |",
    "|---|---:|---:|---:|---|",
    ...[...state.signal2.byAlternativeIntent.entries()].sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0])).slice(0, 20).map(([key, value]) =>
      `| ${key} | ${value.count} | ${value.byOutcome.win} | ${value.byOutcome.loss} | ${sampleText(value.samples.all)} |`),
    "",
    "## 信号 3",
    "",
    "本次明确跳过信号 3。该信号要求对同一冻结计划新增 `turnSolver` 开关对照及强搜索参照对局；本任务不启动新对局，也不产生模型费用。现有读数不能判断方案三的边际空间。",
    "",
    "## 路线结论",
    "",
    `方案一：非 flag 层信号 1b 条件上界为 ${nonFlag1b} 点，flag 重建层另有 ${flag1b} 点。信号 1a 缺候选的部分不能纳入收益上限。${route1}`,
    "",
    `方案二：信号 2 条件上界为 ${state.signal2.whenTrueUpperBound.count} 点，其中非 flag 层 ${state.signal2.flagStrata.non_flag_condition.whenTrueUpperBound.count} 点、flag 重建层 ${state.signal2.flagStrata.flag_reconstructed.whenTrueUpperBound.count} 点；候选已确认为 ${state.signal2.confirmedExecutable.count} 点，可执行性未确认为 ${state.signal2.unconfirmedExecutable.count} 点。${state.signal2.confirmedExecutable.count > 0 ? "已确认点可作为多意图提议的复核对象。" : "在候选可执行性未确认前，不能把条件上界写成方案二必要性的已证实发生率。"}${candidate2Note}`,
    "",
    "方案三：本次没有新增对照对局，不作路线判断。若需继续比较三种方案，应先补齐相同决策点的完整 `RpcAction` 候选，再复算信号 1a 与信号 2 的候选确认层。",
    "",
    "## 证据边界",
    "",
    "- 统计只覆盖成功关联的 GamePlanV2 run；跳过项不是零事件。不同 run 的计划、对手与种子池不去重，也不解释为独立同分布样本。",
    "- 默认发现范围把单路由且未归档对应 Single 计划的 run（`unresolved_single_route`）与非 GamePlanV2 run（`not_game_plan_v2`）跳过，原因计数见上表；完整 run 列表在 `summary.json` 的 `discovery.skippedRuns`。",
    "- 胜败按 run 级 `summary.json` 的 `perGame.planSide` 与 `winner` 关联。结果未知或平局单列，不并入败局。",
    "- 归档 trace 没有完整 `RpcAction` 候选数组时，signal 1a 只能计 `unmeasured_missing_candidates`；信号 2 的 `confirmedExecutable=0` 是未测量，不是零可执行备选。缺候选、空候选与 `previewLethal` 返回 undefined 都不能读成无击倒。",
    "- `previewLethal` 只接受 v4.0.0/v6.6.0、白名单 13 个直接伤害技能、ACTION 相位且当前行动侧、未宣布结束且公开状态与实体审计通过的候选；版本不匹配或旧语料即便有候选也不会出证明。",
    "- 信号 1b 的 shadowed 是 when 为真且实际由局部/脚本规则执行的条件上界；`then` 可执行性未验证，`kills_true` 未证实可击杀。",
    "- 静态回放没有完整运行时信息。`opp.estimate.*`、无法从计划解析的对手牌表（`opp.hand.hasCardP.*`）、回合首位行动者、回合动作史等字段的未测量原因单列；旧语料缺 chosen/infoFlow 时整局/回合计数按 0 下界；endPhase 快照缺失时使用静态求值结果。",
    "- flag 条件使用首条 `when` 为真的规则重建 `sets`/`setsTurn`，不是执行期 matchedRule 归因，可能与执行期不同；`flag_reconstructed` 层只作单列观察，不作为路线判断的独立依据。",
    "- 当前回放实现未单独接入 `script.steps`；phase 选择同样是静态首条 when 真且未单列 unmeasured。若归档含脚本步或新 phase 形态，相关覆盖需另行验证。",
    "- `replayPointKeyMismatches` 只校验脚本自建静态链与公开 `replayChainPlan` 实现一致；执行期 matchedRule 还受 then 可执行性与候选影响，0 不能推断静态链与执行链逐点一致。",
    "- `top_shadowing_branches` 是 (activeIntentId, ruleKey) 的（决策点 × 规则）事件计数，不是时间分桶 branch，也不能相加等于分母点数。同一个 ruleKey 在不同计划中可以对应不同规则内容，按规则键聚合时“类别”列是并集。",
    "- 信号 2 的条件上界不证明备选动作合法，也不证明动作优于当前选择。当前选择分类只是规则位置代理。",
    "- 归档可能是其他进程仍在写入的目录；本报告描述脚本逐文件读取时观察到的内容，不提供跨文件原子快照保证。",
    "",
    "## 可核查样例",
    "",
    "每类在总体、胜局、败局分别至多列 5 条；不足 5 条时全部列出。样例中的 run 路径相对于 `packages/gi-agent`，`gameDir:seq` 可直接定位 trace 条目。完整样例及未在正文展开的分类见 `summary.json`。",
    "",
    ...metricSamples("信号 1a 已证实的击倒被跳过", state.signal1a.missedLethal),
    ...metricSamples("信号 1a 已证实且实际选择击倒", state.signal1a.lethalAlreadyTaken),
    ...Object.entries(state.signal1a.unmeasured).sort().flatMap(([reason, value]) => metricSamples(`信号 1a ${reason}`, value)),
    ...metricSamples("信号 1b 条件上界点", state.signal1b.shadowed),
    ...Object.entries(state.signal1b.byKind).sort().flatMap(([kind, value]) => metricSamples(`信号 1b ${kind}`, value)),
    ...Object.entries(state.signal1b.unmeasuredStaticContext).sort().flatMap(([reason, value]) => metricSamples(`信号 1b 未测量 ${reason}`, value)),
    ...metricSamples("信号 1b 含 flag 的紧急条件候选点", state.signal1b.flagConditionCandidates),
    ...metricSamples("信号 2 条件上界", state.signal2.whenTrueUpperBound),
    ...metricSamples("信号 2 候选已确认", state.signal2.confirmedExecutable),
    ...metricSamples("信号 2 可执行性未确认", state.signal2.unconfirmedExecutable),
    ...Object.entries(state.signal2.byLowChoiceKind).sort().flatMap(([kind, value]) => metricSamples(`信号 2 上界，当前选择=${kind}`, value)),
    ...Object.entries(state.signal2.unmeasuredStaticContext).sort().flatMap(([reason, value]) => metricSamples(`信号 2 未测量 ${reason}`, value)),
    ...Object.entries(state.signal2.alternativeConditionStrata).sort().flatMap(([key, value]) => metricSamples(`信号 2 备选条件分层 ${key}`, value)),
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
  const startedAtMs = Date.now()
  const startedAt = new Date(startedAtMs).toISOString()
  const roots = (options.runRoots ?? await defaultRoots()).map((root) => resolve(PKG_DIR, root))
  if (roots.length === 0) throw new Error("No archive roots found; pass --runs explicitly")
  const discovery: Discovery = { roots: roots.map(displayPath), candidates: [], skipped: {}, skippedRuns: [], scannedDirectories: 0, maxDepthSkipped: 0 }
  const found = new Set<string>()
  for (const root of roots) await discoverUnder(root, found, discovery)
  let candidates = [...found].sort()
  if (options.maxRuns !== null) candidates = candidates.slice(0, options.maxRuns)
  discovery.candidates = candidates.map(displayPath)
  const state = makeState()
  const dataCache = new Map<Version, GameData>()
  for (const [index, runDir] of candidates.entries()) {
    console.log(`[p5-fsc] ${index + 1}/${candidates.length} ${displayPath(runDir)}`)
    try {
      await auditRun(runDir, state, discovery, dataCache)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      discovery.skipped.audit_error = (discovery.skipped.audit_error ?? 0) + 1
      discovery.skippedRuns.push({ runDir: displayPath(runDir), reason: `audit_error:${message}` })
      console.error(`[p5-fsc] audit error at ${displayPath(runDir)}: ${message}`)
    }
  }
  const durationMs = Date.now() - startedAtMs
  const shadowingByRule = [...state.signal1b.topShadowingBranches.entries()]
    .sort((a, b) => b[1].metric.count - a[1].metric.count || a[0].localeCompare(b[0]))
    .map(([ruleKey, value]) => ({
      ruleKey,
      kinds: [...value.kinds].sort(),
      count: value.metric.count,
      byOutcome: value.metric.byOutcome,
      samples: value.metric.samples,
    }))
  const shadowingByIntent = [...state.signal1b.topShadowingBranchesByIntent.values()]
    .sort((a, b) => b.metric.count - a.metric.count
      || `${a.activeIntentId}|${a.ruleKey}`.localeCompare(`${b.activeIntentId}|${b.ruleKey}`))
    .map((value) => ({
      activeIntentId: value.activeIntentId,
      ruleKey: value.ruleKey,
      kinds: [...value.kinds].sort(),
      count: value.metric.count,
      byOutcome: value.metric.byOutcome,
      samples: value.metric.samples,
    }))
  const summary = {
    schema: "p5-fsc-offline-audit/1",
    generatedAt: new Date().toISOString(),
    startedAt,
    durationMs,
    packageDir: PKG_DIR,
    options: { runRoots: options.runRoots, outDir: displayPath(options.outDir), maxRuns: options.maxRuns },
    discovery,
    skippedGames: state.skippedGames,
    lean: state.lean,
    runs: state.runs,
    actionPoints: state.actionPoints,
    localOrScriptPoints: state.localOrScriptPoints,
    replayPointKeyMismatches: state.replayPointKeyMismatches,
    missingTraceEntries: state.missingTraceEntries,
    signal1a: {
      ...state.signal1a,
      measurement: "certified_only_with_complete_candidates",
      measurementNote: "missedLethal requires complete RpcAction candidates and a previewLethal certificate; missing or empty candidates, undefined previews and unknown chosen actions are unmeasured, never negative lethal evidence",
    },
    signal1b: {
      ...state.signal1b,
      measurement: "when_true_upper_bound_then_unverified",
      measurementNote: "shadowed counts points where an emergency global/phase rule when is true while the executed rule is local/script; then feasibility and kills filtering are not verified without complete candidates; top_shadowing_branches counts point×rule events by activeIntentId+ruleKey and top_shadowing_branches_by_rule by ruleKey, not time-bucketed branches; ruleKey is a per-plan position key, so the same key can refer to different rule content across plans and aggregated kinds are a union; byKind and unmeasuredStaticContext rows can overlap",
      topShadowingBranches: Object.fromEntries([...state.signal1b.topShadowingBranches.entries()]
        .map(([key, value]) => [key, { kinds: [...value.kinds].sort(), metric: value.metric }])),
      topShadowingBranchesByIntent: Object.fromEntries([...state.signal1b.topShadowingBranchesByIntent.entries()]
        .map(([key, value]) => [key, {
          activeIntentId: value.activeIntentId,
          ruleKey: value.ruleKey,
          kinds: [...value.kinds].sort(),
          metric: value.metric,
        }])),
      top_shadowing_branches_by_rule: shadowingByRule,
      top_shadowing_branches: shadowingByIntent,
    },
    signal2: {
      ...state.signal2,
      skippedNoActiveIntent: state.actionPoints.count - state.replayPointKeyMismatches.count - state.missingTraceEntries.count
        - state.signal2.denominator.count - Object.values(state.signal2.excluded).reduce((sum, value) => sum + value.count, 0),
      measurement: "entry_and_local_when_true_upper_bound_then_unverified",
      measurementNote: "confirmedExecutable requires archived RpcAction candidates; missing candidates are unmeasured, not zero executable alternatives; the denominator excludes upper-bound 1b points and confirmed missed-lethal 1a points only; non-local points without a recorded intent id never enter the low-choice proxy and are reported as skippedNoActiveIntent rather than in excluded; unmeasuredStaticContext rows can overlap with event rows",
      flagStrataNote: "flagStrata.denominator is stratified by actual rule conditions only; flagStrata.whenTrueUpperBound and flagStrata.confirmedExecutable are stratified by event conditions including ready alternative entry_when and matched local when; the two groups are different populations and must not be compared directly",
      flagStrataByActualCondition: Object.fromEntries(Object.entries(state.signal2.flagStrata).map(([key, value]) => [key, value.denominator])),
      flagStrataByEventCondition: Object.fromEntries(Object.entries(state.signal2.flagStrata).map(([key, value]) => [key, {
        whenTrueUpperBound: value.whenTrueUpperBound,
        confirmedExecutable: value.confirmedExecutable,
      }])),
      byAlternativeIntent: Object.fromEntries(state.signal2.byAlternativeIntent),
    },
    signal3: {
      status: "skipped",
      reason: "requires new turnSolver and strong-search comparison games; this audit starts no games and no model calls",
    },
    evidenceBoundaries: [
      "signal 1a requires complete RpcAction candidates; missing or empty candidates are never treated as no lethal",
      "previewLethal is limited to v4.0.0/v6.6.0, 13 whitelisted direct-damage skills, ACTION phase on the executing side and audited public state",
      "signal 1b shadowing is a when-true upper bound; then feasibility is unverified without complete RpcAction candidates",
      "signal 2 whenTrueUpperBound is not an executable-action proof",
      "plan.flag and plan.turnFlag conditions are stratified as flag_reconstructed",
      "flag_reconstructed is reported separately and is not independent evidence for route conclusions",
      "flag reconstruction follows first when-true rules, not executed matchedRule attribution",
      "script.steps are not wired into the audit chain; phase selection is static first-when-true",
      "static replay fields that cannot be reconstructed are reported as unmeasured static context; these rows can overlap with event rows and are not a partition",
      "rule keys are per-plan position keys; the same key can refer to different rule content across plans, so aggregated kinds are a union",
      "signal 2 skippedNoActiveIntent counts non-local points without a recorded intent id; they are outside the low-choice proxy and the excluded statistic",
      "replayPointKeyMismatches only compares the script's static chain with public replayChainPlan first-when keys; it is not agreement with execution-time matchedRule (then feasibility and candidates are not included)",
      "default discovery roots are listed in discovery.roots; archives that expose only runs/ without out/ (for example v3-strategy-ablation-*-heldout*) are not discovered by default and require --runs",
      "single-route runs without an archived associated Single plan are skipped",
      "out-of-whitelist or uncertified previews are unmeasured, not negative lethal evidence",
    ],
  }
  await mkdir(options.outDir, { recursive: true })
  await writeFile(join(options.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8")
  await writeFile(join(options.outDir, "REPORT.md"), renderReport(options, roots, discovery, state, startedAt, durationMs), "utf8")
  console.log(`[p5-fsc] runs=${state.runs.length} points=${state.actionPoints.count} local=${state.localOrScriptPoints.count} signal1b=${state.signal1b.shadowed.count} signal2Upper=${state.signal2.whenTrueUpperBound.count} duration=${(durationMs / 1000).toFixed(1)}s`)
  console.log(`[p5-fsc] wrote ${join(options.outDir, "summary.json")} and REPORT.md`)
}

await main()
