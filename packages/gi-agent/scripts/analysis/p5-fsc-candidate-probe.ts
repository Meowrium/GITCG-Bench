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
 * Engine-only candidate confirmation and paired turnSolver experiment.
 * No model, network, or archived v3 output writes are performed.
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { deriveGameSeeds, type DeckConfig, type GameData, type PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, type RpcRequest } from "@gi-tcg/typings"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import {
  buildSkillTypeIndex,
  candidateMatchesSpec,
  type ActionMatchContext,
  type RpcAction,
} from "../../src/runtime/plan-oneshot/action-match.js"
import {
  evaluateWhenAll,
  evaluateWhenAny,
  type PbViewState,
  type PlanFieldContext,
} from "../../src/runtime/plan-oneshot/fields.js"
import type { DecisionRuleV1, WhenConditionV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2, PlanIntentV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import {
  buildIntentIndex,
  emptyIntentSlot,
  noteActionConsumed,
  resetIntentSlot,
  stepIntent,
} from "../../src/runtime/plan-oneshot/intent-machine.js"
import {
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
import { tacticalBudgetOf } from "../../src/runtime/plan-oneshot/turn-solver.js"
import { TURN_SOLVER_DISABLED, turnSolverCanonicalOf, type TurnSolverOptions } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { revealedOppCardDefIdsOf, type PlanTraceEntry, type PlanTraceFile } from "../../src/runtime/plan-oneshot/trace.js"

const PKG_DIR = resolve(import.meta.dirname, "..", "..")
const DEFAULT_OUT = join(PKG_DIR, "output", "p5-fsc-candidate-probe")
const PREVIOUS_SUMMARY = join(PKG_DIR, "output", "p5-fsc-offline-audit", "summary.json")
const GAME_VERSION = "v4.0.0" as const
const PAIR_SCHEMA = "p5-fsc-candidate-pair/2"
const SUMMARY_SCHEMA = "p5-fsc-candidate-probe/1"
/** Bump whenever pair checkpoint contents or probe semantics change. */
const PROBE_STRUCTURE_VERSION = 2
const SAMPLE_LIMIT = 5
const DIRECT_PREVIEW_SKILLS = new Set([11031, 11032, 11041, 11043, 11071, 12031, 14011, 14071, 14073, 22021, 22023, 23011, 23013])
const URGENT_SURVIVAL_FIELDS = new Set(["opp.threat.lethal", "opp.threat.lethalP", "opp.threat.lethalPPost"])
const SOLVER_ON: TurnSolverOptions = { enabled: true, version: 2, maxDepth: 3, maxNodes: 64, maxBranches: 4 }
const SEEDS = Array.from({ length: 16 }, (_, index) => 71001 + index)

type Outcome = "win" | "loss" | "draw"
type DeckClass = "雷狼" | "雷鹤"
type FlagStratum = "non_flag_condition" | "flag_reconstructed"

interface PlanDefinition {
  key: string
  label: string
  deckClass: DeckClass
  path: string
}

interface OpponentDefinition {
  key: string
  path: string
}

interface LoadedPlan extends PlanDefinition {
  plan: AnyGamePlanV1V2
  deck: DeckConfig
}

interface LoadedOpponent extends OpponentDefinition {
  plan: AnyGamePlanV1V2
  deck: DeckConfig
}

interface PairIdentity {
  key: string
  planKey: string
  planId: string
  planPath: string
  deckClass: DeckClass
  opponent: string
  seed: number
  side: 0 | 1
}

type SolverBehaviorConfig = Readonly<Record<string, unknown>>

interface PairFingerprint {
  readonly probeStructureVersion: typeof PROBE_STRUCTURE_VERSION
  readonly planId: string
  readonly opponentPlanId: string
  readonly gameVersion: typeof GAME_VERSION
  readonly turnSolver: {
    readonly off: SolverBehaviorConfig
    readonly on: SolverBehaviorConfig
  }
}

interface Options {
  outDir: string
  concurrency: number
  smoke: boolean
  resume: boolean
  reportOnly: boolean
  planKeys: string[] | null
  opponentKeys: string[] | null
  seeds: number[] | null
  help: boolean
}

interface CapturedPoint {
  entry: PlanTraceEntry
  state: PbViewState
  candidates: readonly RpcAction[]
  chosenIndex: number
}

interface RuleEvidence {
  ruleKey: string
  kinds: string[]
  flag: boolean
  candidateIndex: number | null
  candidateAction: string | null
}

interface AlternativeEvidence {
  intentId: string
  ruleKey: string
  flag: boolean
  candidateIndex: number | null
  candidateAction: string | null
}

interface ProbeSample extends PairIdentity {
  outcome: Outcome
  round: number
  turn: number
  seq: number
  activeIntent: string | null
  actualAction: string
  matchedRule: string | null
  subjectAction?: string | null
  shadowedRules?: string[]
  alternativeIntents?: string[]
  alternativeActions?: string[]
  lowKind?: string | null
  offOutcome?: Outcome
  onOutcome?: Outcome
  solverDecision?: string
  overrideKind?: string
  tacticalPath?: string[]
}

interface AuditEvent extends ProbeSample {
  chosenIndex: number
  local: boolean
  strictStatus: string
  strictProof: boolean
  strictOutsideWhitelist: boolean
  previewAnyStatus: string
  proofAction: string | null
  koAction: string | null
  bUpper: RuleEvidence[]
  bConfirmed: RuleEvidence[]
  readyIntentIds: string[]
  s2Upper: AlternativeEvidence[]
  s2Confirmed: AlternativeEvidence[]
  lowKind: string | null
  s2Denominator: boolean
  s2Excluded: string | null
  flagActual: FlagStratum
  flag1bUpper: FlagStratum
  flag1bConfirmed: FlagStratum
  flag2Denominator: FlagStratum
  flag2Upper: FlagStratum
  flag2Confirmed: FlagStratum
  unmeasured: string[]
}

interface SolverEvent extends ProbeSample {
  decision: string
  overrideKind: string
  proofSteps: string[]
  guardBlocks: string[]
}

interface PairRecord extends PairIdentity {
  schema: typeof PAIR_SCHEMA
  fingerprint: PairFingerprint
  offOutcome: Outcome
  onOutcome: Outcome
  offRounds: number
  onRounds: number
  offElapsedMs: number
  onElapsedMs: number
  offActionPoints: number
  onActionPoints: number
  auditEvents: AuditEvent[]
  solverEvents: SolverEvent[]
  pairingFaults: string[]
  choiceDivergences: Array<{
    index: number
    seq: number
    offAction: string
    onAction: string
    sameCandidates: boolean
    onDecision: string
    onOverrideKind: string
  }>
}

interface Cell {
  count: number
  denominator: number
  rate: number | null
}

interface GroupCells {
  all: Cell
  win: Cell
  loss: Cell
  draw: Cell
}

interface Reading extends GroupCells {
  byDeck: Record<DeckClass, GroupCells>
}

interface PairStats {
  games: number
  off: Record<Outcome, number> & { winRate: number }
  on: Record<Outcome, number> & { winRate: number }
  deltaWinRate: number
  flips: Record<string, number>
  onActionPoints: number
  tacticalTracePoints: number
  decisions: Record<string, number>
  overrides: Record<string, number>
  guardBlocks: number
  l2wWithOverride: Record<string, number>
  choiceDivergences: number
  sameCandidateRuleChainDivergences: number
  candidateSlateDivergences: number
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

interface RunResult {
  outcome: Outcome
  rounds: number
  elapsedMs: number
  trace: PlanTraceFile
  captured: CapturedPoint[]
  pairingFaults: string[]
}

const PLANS: PlanDefinition[] = [
  { key: "p1-leilang-d4", label: "雷狼 D4 fallback", deckClass: "雷狼", path: "output/v3-strategy-ablation-20261216-d4/out/leilang/rep4/D4/r0/fallback/plans/general.r0-fb.json" },
  { key: "p2-tool-prob-204", label: "雷狼 tool-prob seed204", deckClass: "雷狼", path: "output/v3-prob-tool-stage2/run-20261220-094947/plans/v3-tool-prob/seed-204/plan.json" },
  { key: "p3-tool-prob-206", label: "雷狼 tool-prob seed206", deckClass: "雷狼", path: "output/v3-prob-tool-stage2/run-20261220-094947/plans/v3-tool-prob/seed-206/plan.json" },
  { key: "p4-mental-205", label: "雷狼 mental seed205", deckClass: "雷狼", path: "output/v3-prob-tool-stage2/run-20261220-094947/plans/v3-mental/seed-205/plan.json" },
  { key: "p5-mental-g0", label: "雷鹤 mental g0", deckClass: "雷鹤", path: "output/v3-formal-multigen-crn32-20261206-153626/out/v3-me-mental/g0/proposal/candidate-0/plans/general.g0i0.json" },
]

const OPPONENTS: OpponentDefinition[] = [
  { key: "train", path: "output/v3-formal-multigen-crn32-20261206-153626/refs/train.r0.json" },
  { key: "pub-a", path: "output/v3-formal-multigen-crn32-20261206-153626/refs/pub-a.r0.json" },
  { key: "pub-b", path: "output/v3-formal-multigen-crn32-20261206-153626/refs/pub-b.r0.json" },
]

function parseArgs(argv: readonly string[]): Options {
  const args = argv.filter((arg) => arg !== "--")
  let outDir = DEFAULT_OUT
  let concurrency = 1
  let smoke = false
  let resume = false
  let reportOnly = false
  let planKeys: string[] | null = null
  let opponentKeys: string[] | null = null
  let seeds: number[] | null = null
  let help = false
  const list = (value: string | undefined, flag: string): string[] => {
    if (!value) throw new Error(`${flag} requires a comma-separated value`)
    return value.split(",").map((item) => item.trim()).filter(Boolean)
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--smoke") smoke = true
    else if (arg === "--resume") resume = true
    else if (arg === "--report-only") reportOnly = true
    else if (arg === "--out") outDir = resolve(PKG_DIR, args[++index] ?? "")
    else if (arg.startsWith("--out=")) outDir = resolve(PKG_DIR, arg.slice(6))
    else if (arg === "--concurrency") concurrency = Number(args[++index])
    else if (arg.startsWith("--concurrency=")) concurrency = Number(arg.slice(14))
    else if (arg === "--plans") planKeys = list(args[++index], "--plans")
    else if (arg.startsWith("--plans=")) planKeys = list(arg.slice(8), "--plans")
    else if (arg === "--opponents") opponentKeys = list(args[++index], "--opponents")
    else if (arg.startsWith("--opponents=")) opponentKeys = list(arg.slice(12), "--opponents")
    else if (arg === "--seeds") seeds = list(args[++index], "--seeds").map(Number)
    else if (arg.startsWith("--seeds=")) seeds = list(arg.slice(8), "--seeds").map(Number)
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer")
  if (seeds !== null && (!seeds.length || seeds.some((seed) => !Number.isSafeInteger(seed)))) throw new Error("--seeds must contain integers")
  return { outDir, concurrency, smoke, resume, reportOnly, planKeys, opponentKeys, seeds, help }
}

function printHelp(): void {
  console.log(`Usage from packages/gi-agent:
  pnpm exec gnx scripts/analysis/p5-fsc-candidate-probe.ts
  pnpm exec gnx scripts/analysis/p5-fsc-candidate-probe.ts -- --smoke --out output/p5-fsc-candidate-probe-smoke
  pnpm exec gnx scripts/analysis/p5-fsc-candidate-probe.ts -- --resume --concurrency 4
  pnpm exec gnx scripts/analysis/p5-fsc-candidate-probe.ts -- --report-only

Defaults: 5 plans x 3 opponents x 16 seeds x 2 seats = 480 pairs.
Checkpoints are stored below the output directory. --resume reuses successful pairs.`)
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T
}

let temporaryPairSequence = 0

function temporaryPairPath(path: string): string {
  temporaryPairSequence++
  return `${path}.${process.pid}.${Date.now()}.${temporaryPairSequence}.tmp`
}

async function writePairCheckpoint(path: string, pair: PairRecord): Promise<void> {
  const temporary = temporaryPairPath(path)
  try {
    await writeFile(temporary, `${JSON.stringify(pair)}\n`, "utf8")
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

function pairFingerprintOf(planId: string, opponentPlanId: string): PairFingerprint {
  return {
    probeStructureVersion: PROBE_STRUCTURE_VERSION,
    planId,
    opponentPlanId,
    gameVersion: GAME_VERSION,
    turnSolver: {
      off: turnSolverCanonicalOf(TURN_SOLVER_DISABLED),
      on: turnSolverCanonicalOf(SOLVER_ON),
    },
  }
}

function fingerprintFieldMismatches(
  actual: Readonly<Record<string, unknown>>,
  expected: Readonly<Record<string, unknown>>,
  prefix: string,
): string[] {
  const mismatches: string[] = []
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actualValue = actual[key]
    if (actualValue !== expectedValue) {
      mismatches.push(`${prefix}${key}: expected ${JSON.stringify(expectedValue)}, found ${JSON.stringify(actualValue)}`)
    }
  }
  return mismatches
}

function fingerprintMismatches(actual: unknown, expected: PairFingerprint): string[] {
  if (typeof actual !== "object" || actual === null || Array.isArray(actual)) {
    return [`fingerprint: expected object, found ${JSON.stringify(actual)}`]
  }
  const record = actual as Record<string, unknown>
  const mismatches = fingerprintFieldMismatches(record, {
    probeStructureVersion: expected.probeStructureVersion,
    planId: expected.planId,
    opponentPlanId: expected.opponentPlanId,
    gameVersion: expected.gameVersion,
  }, "fingerprint.")
  const solver = record.turnSolver
  if (typeof solver !== "object" || solver === null || Array.isArray(solver)) {
    mismatches.push(`fingerprint.turnSolver: expected object, found ${JSON.stringify(solver)}`)
    return mismatches
  }
  const solverRecord = solver as Record<string, unknown>
  for (const arm of ["off", "on"] as const) {
    const actualArm = solverRecord[arm]
    if (typeof actualArm !== "object" || actualArm === null || Array.isArray(actualArm)) {
      mismatches.push(`fingerprint.turnSolver.${arm}: expected object, found ${JSON.stringify(actualArm)}`)
      continue
    }
    mismatches.push(...fingerprintFieldMismatches(actualArm as Record<string, unknown>, expected.turnSolver[arm], `fingerprint.turnSolver.${arm}.`))
  }
  return mismatches
}

function validatePairCheckpoint(pair: PairRecord, file: string, plan: LoadedPlan | undefined, opponent: LoadedOpponent | undefined): void {
  const problems: string[] = []
  if (pair.schema !== PAIR_SCHEMA) problems.push(`schema: expected ${PAIR_SCHEMA}, found ${JSON.stringify(pair.schema)}`)
  if (plan === undefined) problems.push(`planKey: unknown plan ${JSON.stringify(pair.planKey)}`)
  if (opponent === undefined) problems.push(`opponent: unknown opponent ${JSON.stringify(pair.opponent)}`)
  if (plan !== undefined && pair.planId !== plan.plan.planId) problems.push(`planId: expected ${plan.plan.planId} (${plan.key}), found ${pair.planId}`)
  if (!pair.fingerprint) {
    problems.push("fingerprint: missing")
  } else if (plan !== undefined && opponent !== undefined) {
    problems.push(...fingerprintMismatches(pair.fingerprint, pairFingerprintOf(plan.plan.planId, opponent.plan.planId)))
  }
  if (problems.length > 0) throw new Error(`[candidate-probe] refusing to reuse checkpoint ${file}: ${problems.join("; ")}`)
}

function displayPath(path: string): string {
  return relative(PKG_DIR, path).split("\\").join("/")
}

function decodeDeck(code: string): DeckConfig {
  return DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
}

function cardCounts(deck: DeckConfig): ReadonlyMap<number, number> {
  const result = new Map<number, number>()
  for (const id of deck.cards) result.set(id, (result.get(id) ?? 0) + 1)
  return result
}

async function loadInputs(): Promise<{ plans: LoadedPlan[]; opponents: LoadedOpponent[] }> {
  const plans: LoadedPlan[] = []
  for (const definition of PLANS) {
    const plan = await readJson<AnyGamePlanV1V2>(join(PKG_DIR, definition.path))
    if (plan.version !== "GamePlanV2" || !Array.isArray(plan.intents)) throw new Error(`${definition.path} is not GamePlanV2 with intents`)
    if (plan.context.gameVersion !== GAME_VERSION) throw new Error(`${definition.path} has unexpected gameVersion ${plan.context.gameVersion}`)
    plans.push({ ...definition, plan, deck: decodeDeck(plan.context.deckCode) })
  }
  const opponents: LoadedOpponent[] = []
  for (const definition of OPPONENTS) {
    const plan = await readJson<AnyGamePlanV1V2>(join(PKG_DIR, definition.path))
    if (plan.context.gameVersion !== GAME_VERSION) throw new Error(`${definition.path} has unexpected gameVersion ${plan.context.gameVersion}`)
    opponents.push({ ...definition, plan, deck: decodeDeck(plan.context.deckCode) })
  }
  return { plans, opponents }
}

function refs(when: readonly WhenConditionV1[] | undefined): string[] {
  return whenFieldPathsOf(when)
}

function hasFlagReference(fields: readonly string[]): boolean {
  return fields.some((field) => field.startsWith("plan.flag.") || field.startsWith("plan.turnFlag."))
}

function flagStratum(fields: readonly string[]): FlagStratum {
  return hasFlagReference(fields) ? "flag_reconstructed" : "non_flag_condition"
}

function staticBlindReasons(fields: readonly string[]): string[] {
  const reasons = new Set<string>()
  for (const field of fields) {
    if (field.startsWith("opp.estimate.")) reasons.add("opponent_estimate_not_reconstructed")
    if (field === "self.firstMoverThisRound") reasons.add("round_first_mover_not_reconstructed")
    if (field === "actionsTakenThisTurn") reasons.add("actions_taken_this_turn_defaults_to_zero")
    if (field === "self.lastActionCase") reasons.add("last_action_case_defaults_to_none")
    if (field.startsWith("self.skillUsedThisTurn.")) reasons.add("skills_this_turn_default_to_empty")
    if (field.startsWith("self.cardPlayedThisTurn.")) reasons.add("cards_this_turn_default_to_empty")
  }
  return [...reasons].sort()
}

function emptyCounters(): Counters {
  return { cardPlayedThisGame: new Map(), tuningsThisGame: 0, oppCardPlayedThisGame: new Map(), diceSpentThisTurn: 0 }
}

function bump(map: Map<number, number>, id: number): void {
  map.set(id, (map.get(id) ?? 0) + 1)
}

function counterSnapshots(corpus: ReplayCorpus): Counters[] {
  const result: Counters[] = []
  const counters = emptyCounters()
  let turn: string | null = null
  for (const point of corpus.points) {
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

function layerContexts(
  point: ReplayPoint,
  side: 0 | 1,
  spec: ChainLayerSpec,
  data: GameData,
  opponentDeckCards: ReadonlyMap<number, number>,
  counters: Counters,
  flags: { gameFlags: ReadonlySet<string>; turnFlags: ReadonlySet<string> },
): PlanFieldContext[] {
  const base: PlanFieldContext = {
    state: point.state,
    side,
    phaseId: null,
    actionsTakenThisTurn: 0,
    gameData: data,
    endPhaseFacts: tacticalFacts(data, point.gameVersion),
    ...(point.endPhaseSnapshot !== undefined ? { endPhaseSnapshot: point.endPhaseSnapshot } : {}),
    opponentDeckCards,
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
  return [phase ? { ...base, phaseId: phase.phaseId } : base]
}

function buildViews(
  input: ReplayChainInput,
  corpus: ReplayCorpus,
  data: GameData,
  opponentDeckCards: ReadonlyMap<number, number>,
): PointView[] {
  const spec: ChainLayerSpec = { plan: input.general, layer: "general" }
  const specs = [spec]
  const counters = counterSnapshots(corpus)
  const intents = (input.general as { intents?: PlanIntentV2[] }).intents
  const index = buildIntentIndex(intents)
  const slot = emptyIntentSlot()
  const gameFlags = new Set<string>()
  const turnFlags = new Set<string>()
  let round: number | null = null
  const result: PointView[] = []
  for (const [i, point] of corpus.points.entries()) {
    if (round !== null && point.round !== round) turnFlags.clear()
    round = point.round
    const ctxs = layerContexts(point, point.side ?? corpus.side, spec, data, opponentDeckCards, counters[i], {
      gameFlags: new Set(gameFlags), turnFlags: new Set(turnFlags),
    })
    const pointSpecs = specs.map((item) => ({ ...item, activePhase: ctxs[0]?.phaseId ?? null }))
    const intentViews: ReplayIntentView[] = []
    if (index !== null) {
      const step = stepIntent({
        index,
        slot,
        evalAll: (when) => evaluateWhenAll(when, ctxs[0]),
        evalAny: (when) => evaluateWhenAny(when, ctxs[0]),
      })
      intentViews.push({ id: step.activeIntentId, transition: step.transition, from: step.from, actions: slot.actionsSinceEntry })
      const active = step.activeIntentId === null ? null : index.byId.get(step.activeIntentId) ?? null
      if (active !== null && active.rules.length > 0) pointSpecs[0] = { ...pointSpecs[0], localRules: active.rules, intentId: active.id }
      if (point.noValidAction !== true) noteActionConsumed(slot)
    }
    const ordered = combinedChain(pointSpecs, { evolutionV3: true })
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

function actionToken(action: RpcAction | undefined): string {
  const inner = action?.action
  if (!inner) return "unavailable"
  if (inner.$case === "useSkill") return `useSkill:${inner.value.skillDefinitionId}:${inner.value.mainDamageTargetId}`
  if (inner.$case === "playCard") return `playCard:${inner.value.cardDefinitionId}`
  if (inner.$case === "switchActive") return `switchActive:${inner.value.characterDefinitionId}`
  if (inner.$case === "elementalTuning") return `elementalTuning:${inner.value.removedCardId}`
  return inner.$case
}

function actualActionOf(entry: PlanTraceEntry): string {
  const chosen = entry.chosen
  if (!chosen) return "unavailable"
  const ids = [chosen.skillDefId, chosen.cardDefId, chosen.targetDefId, ...(chosen.targetDefIds ?? [])]
    .filter((value): value is number => typeof value === "number")
  return `${chosen.actionCase}${ids.length > 0 ? `:${ids.join(":")}` : ""}`
}

function isLocalOrScript(entry: PlanTraceEntry): boolean {
  return entry.matchedRule?.scope === "script" || entry.matchedRule?.layer === "intent" || typeof entry.matchedRule?.intentId === "string"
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
  if (matched.scope === "script" && intent !== null) return refs(intent.script?.steps[matched.priority]?.checkpoint)
  if (intent !== null && (matched.layer === "intent" || matched.intentId !== undefined)) {
    return refs(intent.rules.find((rule) => rule.priority === matched.priority)?.when)
  }
  if (matched.scope === "phase") {
    return refs((plan.phases ?? []).find((phase) => phase.phaseId === entry.phaseId)?.rules.find((rule) => rule.priority === matched.priority)?.when)
  }
  return refs((plan.rules ?? []).find((rule) => rule.priority === matched.priority)?.when)
}

function intentTransitionFields(intent: PlanIntentV2): string[] {
  const conditions: Array<readonly WhenConditionV1[] | undefined> = [
    intent.entry_when,
    intent.success_when,
    intent.fail_when,
    intent.interrupt_when,
    ...(intent.next ?? []).map((edge) => edge.condition),
    ...(intent.script?.steps ?? []).map((step) => step.checkpoint),
  ]
  return conditions.flatMap((when) => refs(when))
}

function emergencyKinds(rule: ChainScopedRule): string[] {
  const kinds: string[] = []
  if (rule.then.kills === true) kinds.push("kills_true")
  if (refs(rule.when).some((field) => URGENT_SURVIVAL_FIELDS.has(field))) kinds.push("urgent_survival_condition")
  return kinds
}

function matchContextOf(point: ReplayPoint, side: 0 | 1, plan: AnyGamePlanV1V2, data: GameData): ActionMatchContext | null {
  const self = point.state.player[side]
  const opponent = point.state.player[side === 0 ? 1 : 0]
  if (!self || !opponent) return null
  const defIdByEntityId = new Map<number, number>()
  for (const player of point.state.player) {
    for (const character of player.character) defIdByEntityId.set(character.id, character.definitionId)
  }
  return {
    gameData: data,
    opponentCharacterIds: new Set(opponent.character.map((character) => character.id)),
    opponentActiveId: opponent.activeCharacterId,
    defIdByEntityId,
    selfHandCardDefIds: new Map(self.handCard.map((card) => [card.id, card.definitionId])),
    opponentHp: new Map(opponent.character.map((character) => [character.id, character.health])),
    declaredValues: plan.values,
  }
}

function previewKillsOpponent(action: RpcAction, state: PbViewState, side: 0 | 1): boolean {
  const opponentIds = new Set(state.player[side === 0 ? 1 : 0]?.character.map((character) => character.id) ?? [])
  return action.preview.some((item) => item.mutation?.$case === "damage"
    && item.mutation.value.causeDefeated
    && opponentIds.has(item.mutation.value.targetId))
}

function replayPointOf(captured: CapturedPoint, side: 0 | 1): ReplayPoint {
  const { entry } = captured
  const chosen = entry.chosen
  return {
    game: "game",
    gameVersion: GAME_VERSION,
    seq: entry.seq,
    round: entry.round,
    turn: entry.turn,
    state: captured.state,
    side,
    chosenAction: chosen === null ? undefined : {
      actionCase: chosen.actionCase,
      ...(chosen.cardDefId !== undefined ? { cardDefId: chosen.cardDefId } : {}),
      ...(chosen.skillDefId !== undefined ? { skillDefId: chosen.skillDefId } : {}),
      ...(chosen.mainTargetDefId !== undefined ? { mainTargetDefId: chosen.mainTargetDefId } : {}),
      ...(chosen.targetDefIds !== undefined ? { targetDefIds: chosen.targetDefIds } : {}),
      ...(chosen.diceSpent !== undefined ? { diceSpent: chosen.diceSpent } : {}),
      ...(chosen.diceSpentReset === true ? { diceSpentReset: true as const } : {}),
    },
    oppRevealedCardDefIds: revealedOppCardDefIdsOf(entry.infoFlow ?? [], side === 0 ? 1 : 0),
    ...(entry.fallbackPolicy === "no_valid_action" ? { noValidAction: true } : {}),
    ...(entry.endPhaseSnapshot !== undefined ? { endPhaseSnapshot: entry.endPhaseSnapshot } : {}),
  }
}

function baseSample(identity: PairIdentity, outcome: Outcome, captured: CapturedPoint, view: PointView): ProbeSample {
  const entry = captured.entry
  return {
    ...identity,
    outcome,
    round: entry.round,
    turn: entry.turn,
    seq: entry.seq,
    activeIntent: activeIntentId(entry, view),
    actualAction: actualActionOf(entry),
    matchedRule: entry.matchedRule === null ? null : ruleKeyOf({
      scope: entry.matchedRule.scope,
      priority: entry.matchedRule.priority,
      when: [],
      then: { action_case: "declareEnd" },
      reason: "",
      ...(entry.matchedRule.layer !== undefined ? { layer: entry.matchedRule.layer } : {}),
      ...(entry.matchedRule.layerLabel !== undefined ? { layerLabel: entry.matchedRule.layerLabel } : {}),
      ...(entry.matchedRule.intentId !== undefined ? { intentId: entry.matchedRule.intentId } : {}),
    }),
  }
}

function lowChoiceKind(entry: PlanTraceEntry, active: PlanIntentV2 | null): string | null {
  if (active === null) return null
  if (isLocalOrScript(entry) && entry.matchedRule?.intentId !== undefined && entry.matchedRule.scope !== "script") {
    const rules = [...active.rules].sort((a, b) => a.priority - b.priority)
    if (rules.length > 1 && rules.at(-1)?.priority === entry.matchedRule.priority) return "local_last_priority_rule"
    return null
  }
  if (entry.matchedRule?.scope === "script") return null
  if (entry.fallbackUsed) return "fallback_with_active_intent"
  return "global_with_active_intent"
}

function auditCapturedGame(
  identity: PairIdentity,
  plan: AnyGamePlanV1V2,
  captured: readonly CapturedPoint[],
  outcome: Outcome,
  data: GameData,
  opponentDeckCards: ReadonlyMap<number, number>,
): AuditEvent[] {
  const corpus: ReplayCorpus = {
    side: identity.side,
    gameCount: 1,
    points: captured.map((point) => replayPointOf(point, identity.side)),
    hasEval: false,
  }
  const views = buildViews({ general: plan, layered: true, evolutionV3: true }, corpus, data, opponentDeckCards)
  const skillTypeIndex = buildSkillTypeIndex(data)
  const intents = (plan as { intents?: PlanIntentV2[] }).intents ?? []
  const events: AuditEvent[] = []
  for (const [index, point] of captured.entries()) {
    const replayPoint = corpus.points[index]
    const view = views[index]
    const entry = point.entry
    const sample = baseSample(identity, outcome, point, view)
    const local = isLocalOrScript(entry)
    const activeId = sample.activeIntent
    const active = findIntent(plan, activeId)
    const actualFields = actualConditionFields(entry, plan)
    const flagActual = flagStratum([...actualFields, ...(active === null ? [] : intentTransitionFields(active))])
    const flag2Denominator = flagStratum(actualFields)
    const valid = point.candidates.filter((action) => action.validity === ActionValidity.VALID)
    const ko = valid.filter((action) => previewKillsOpponent(action, replayPoint.state, identity.side))
    const actualKo = point.chosenIndex >= 0 && point.chosenIndex < point.candidates.length
      ? previewKillsOpponent(point.candidates[point.chosenIndex], replayPoint.state, identity.side)
      : false
    let strictStatus = "not_applicable"
    let strictProof = false
    let strictOutsideWhitelist = false
    let previewAnyStatus = "not_applicable"
    let proofAction: string | null = null
    const koAction = ko.length > 0 ? actionToken(ko[0]) : null
    const bUpper: RuleEvidence[] = []
    const bConfirmed: RuleEvidence[] = []
    const readyIntentIds: string[] = []
    const s2Upper: AlternativeEvidence[] = []
    const s2Confirmed: AlternativeEvidence[] = []
    const unmeasured = new Set<string>()
    if (local) {
      if (point.chosenIndex < 0 || entry.chosen === null) previewAnyStatus = "actual_action_missing"
      else if (ko.length === 0) previewAnyStatus = "no_preview_ko"
      else previewAnyStatus = actualKo ? "already_taken" : "missed"
      let proof: ReturnType<typeof previewLethal>
      try {
        proof = previewLethal({
          view: replayPoint.state,
          side: identity.side,
          gameVersion: GAME_VERSION,
          data,
          candidates: point.candidates.map((action, candidateIndex) => ({ index: candidateIndex, action })),
          budget: tacticalBudgetOf(SOLVER_ON),
        })
      } catch {
        proof = undefined
        strictStatus = "preview_error"
      }
      if (proof !== undefined) {
        strictProof = true
        proofAction = actionToken(proof.choice.action)
        if (point.chosenIndex < 0 || entry.chosen === null) strictStatus = "actual_action_missing"
        else if (point.chosenIndex === proof.choice.index) strictStatus = "already_taken"
        else if (actualKo) strictStatus = "other_ko_taken"
        else strictStatus = "missed"
      } else if (strictStatus !== "preview_error") {
        strictOutsideWhitelist = ko.some((action) => action.action?.$case !== "useSkill"
          || !DIRECT_PREVIEW_SKILLS.has(action.action.value.skillDefinitionId))
        if (strictOutsideWhitelist) strictStatus = "out_of_whitelist"
        else if (valid.length === 0) strictStatus = "no_valid_candidates"
        else strictStatus = "no_certificate"
      }
      if (proof === undefined) {
        strictOutsideWhitelist = ko.some((action) => action.action?.$case !== "useSkill"
          || !DIRECT_PREVIEW_SKILLS.has(action.action.value.skillDefinitionId))
      }
      const matchContext = matchContextOf(replayPoint, identity.side, plan, data)
      for (const item of view.ordered) {
        if (item.rule.layer === "intent" || item.rule.scope === "script") continue
        const kinds = emergencyKinds(item.rule)
        if (kinds.length === 0) continue
        const fields = refs(item.rule.when)
        for (const reason of staticBlindReasons(fields)) unmeasured.add(reason)
        if (staticBlindReasons(fields).length > 0) continue
        if (!evaluateWhenAll(item.rule.when, view.ctxs[item.layerIndex])) continue
        const ruleKey = ruleKeyOf(item.rule, attributionOfOrdered(item))
        const upper: RuleEvidence = { ruleKey, kinds, flag: hasFlagReference(fields), candidateIndex: null, candidateAction: null }
        bUpper.push(upper)
        if (matchContext === null) {
          unmeasured.add("invalid_public_view")
          continue
        }
        const matchedIndex = valid.findIndex((action) => candidateMatchesSpec(item.rule.then, action, matchContext, skillTypeIndex))
        if (matchedIndex >= 0) bConfirmed.push({ ...upper, candidateIndex: point.candidates.indexOf(valid[matchedIndex]), candidateAction: actionToken(valid[matchedIndex]) })
      }
    }
    const flag1bUpper = flagStratum([...actualFields, ...bUpper.flatMap((rule) => rule.flag ? ["plan.flag.<event>"] : [])])
    const flag1bConfirmed = flagStratum([...actualFields, ...bConfirmed.flatMap((rule) => rule.flag ? ["plan.flag.<event>"] : [])])
    const lowKind = lowChoiceKind(entry, active)
    const confirmed1a = strictStatus === "missed" || previewAnyStatus === "missed"
    const confirmed1b = bConfirmed.length > 0
    let s2Denominator = false
    let s2Excluded: string | null = null
    if (confirmed1a) s2Excluded = "excluded_confirmed_signal_1a"
    else if (confirmed1b) s2Excluded = "excluded_confirmed_signal_1b"
    else if (entry.matchedRule?.scope === "script") s2Excluded = "excluded_actual_script_step"
    else if (active === null) s2Excluded = "excluded_no_active_intent"
    else if (lowKind === null) s2Excluded = "excluded_not_low_choice_proxy"
    else s2Denominator = true
    if (s2Denominator) {
      const matchContext = matchContextOf(replayPoint, identity.side, plan, data)
      for (const alternative of intents) {
        if (alternative.id === activeId) continue
        const entryFields = refs(alternative.entry_when)
        const entryBlind = staticBlindReasons(entryFields)
        if (entryBlind.length > 0) {
          for (const reason of entryBlind) unmeasured.add(reason)
          continue
        }
        if (!evaluateWhenAll(alternative.entry_when, view.ctxs[0])) continue
        readyIntentIds.push(alternative.id)
        let upperAdded = false
        let confirmedAdded = false
        for (const rule of [...alternative.rules].sort((a, b) => a.priority - b.priority)) {
          const fields = refs(rule.when)
          const blind = staticBlindReasons(fields)
          if (blind.length > 0) {
            for (const reason of blind) unmeasured.add(reason)
            continue
          }
          if (!evaluateWhenAll(rule.when, view.ctxs[0])) continue
          const flag = hasFlagReference([...entryFields, ...fields])
          const ruleKey = `intent:${alternative.id}:global:${rule.priority}`
          if (!upperAdded) {
            s2Upper.push({ intentId: alternative.id, ruleKey, flag, candidateIndex: null, candidateAction: null })
            upperAdded = true
          }
          if (!confirmedAdded && matchContext !== null) {
            const matchedIndex = valid.findIndex((action) => candidateMatchesSpec(rule.then, action, matchContext, skillTypeIndex))
            if (matchedIndex >= 0) {
              s2Confirmed.push({ intentId: alternative.id, ruleKey, flag, candidateIndex: point.candidates.indexOf(valid[matchedIndex]), candidateAction: actionToken(valid[matchedIndex]) })
              confirmedAdded = true
            }
          }
        }
      }
      if (matchContext === null) unmeasured.add("invalid_public_view")
    }
    const flag2Upper = flagStratum([...actualFields, ...s2Upper.flatMap((rule) => rule.flag ? ["plan.flag.<event>"] : [])])
    const flag2Confirmed = flagStratum([...actualFields, ...s2Confirmed.flatMap((rule) => rule.flag ? ["plan.flag.<event>"] : [])])
    events.push({
      ...sample,
      chosenIndex: point.chosenIndex,
      local,
      strictStatus,
      strictProof,
      strictOutsideWhitelist,
      previewAnyStatus,
      proofAction,
      koAction,
      bUpper,
      bConfirmed,
      readyIntentIds,
      s2Upper,
      s2Confirmed,
      lowKind,
      s2Denominator,
      s2Excluded,
      flagActual,
      flag1bUpper,
      flag1bConfirmed,
      flag2Denominator,
      flag2Upper,
      flag2Confirmed,
      unmeasured: [...unmeasured].sort(),
    })
  }
  return events
}

function solverOverrideKind(entry: PlanTraceEntry): string {
  const tactical = entry.tacticalSolver
  if (!tactical) return "none"
  if (tactical.decision === "lethal") {
    const steps = tactical.proof?.steps
    if (!steps) return "lethal_unclassified"
    return steps.length <= 1 ? "one_step_lethal" : "multi_step_lethal"
  }
  if (tactical.decision === "initiative") return "early_end"
  if (tactical.guards?.some((guard) => guard.decision === "block")) return "card_guard"
  return "none"
}

function solverEventOf(identity: PairIdentity, offOutcome: Outcome, onOutcome: Outcome, entry: PlanTraceEntry): SolverEvent {
  const tactical = entry.tacticalSolver
  return {
    ...identity,
    outcome: onOutcome,
    offOutcome,
    onOutcome,
    round: entry.round,
    turn: entry.turn,
    seq: entry.seq,
    activeIntent: entry.intent?.id ?? entry.matchedRule?.intentId ?? null,
    actualAction: actualActionOf(entry),
    matchedRule: entry.matchedRule?.reason ?? null,
    decision: tactical?.decision ?? "missing",
    overrideKind: solverOverrideKind(entry),
    proofSteps: tactical?.proof?.steps.map((step) => step.label) ?? [],
    guardBlocks: tactical?.guards?.filter((guard) => guard.decision === "block").map((guard) => `card:${guard.cardDefId}:${guard.reason}`) ?? [],
  }
}

async function runOneGame(
  identity: PairIdentity,
  plan: LoadedPlan,
  opponent: LoadedOpponent,
  solverEnabled: boolean,
  data: GameData,
): Promise<RunResult> {
  const derivation = deriveGameSeeds(identity.seed)
  const side = identity.side
  const opponentSide = (1 - side) as 0 | 1
  const deckCodes: [string, string] = side === 0
    ? [plan.plan.context.deckCode, opponent.plan.context.deckCode]
    : [opponent.plan.context.deckCode, plan.plan.context.deckCode]
  const captured: CapturedPoint[] = []
  const pairingFaults: string[] = []
  const planIo = new PlanPlayerIO({
    side,
    plan: plan.plan,
    layered: true,
    evolutionV3: true,
    gameData: data,
    opponentDeckCards: cardCounts(opponent.deck),
    captureBoundarySnapshots: true,
    captureOwnHandObservation: true,
    ...(solverEnabled ? { turnSolver: SOLVER_ON } : { turnSolver: TURN_SOLVER_DISABLED }),
    trace: {
      planId: plan.plan.planId,
      parentPlanId: plan.plan.parentPlanId,
      side,
      opponentPolicy: opponent.key,
      seed: identity.seed,
      deriveVersion: derivation.deriveVersion,
      derivedSeeds: derivation,
      deckCodes,
      gameVersion: GAME_VERSION,
    },
  })
  const opponentIo = new PlanPlayerIO({
    side: opponentSide,
    plan: opponent.plan,
    layered: false,
    evolutionV3: false,
    gameData: data,
    opponentDeckCards: cardCounts(plan.deck),
    trace: {
      planId: opponent.plan.planId,
      parentPlanId: opponent.plan.parentPlanId,
      side: opponentSide,
      opponentPolicy: plan.key,
      seed: identity.seed,
      deriveVersion: derivation.deriveVersion,
      derivedSeeds: derivation,
      deckCodes,
      gameVersion: GAME_VERSION,
    },
  })
  const observedIo: PlayerIO = new Proxy(planIo, {
    get(target, property) {
      if (property === "rpc") {
        return async (request: RpcRequest) => {
          if (request.request?.$case !== "action") return target.rpc(request)
          const candidates = request.request.value.action
          const before = target.getTraceFile().entries.length
          const response = await target.rpc(request)
          const entries = target.getTraceFile().entries
          const added = entries.slice(before)
          const entry = added.at(-1)
          const chosenIndex = response.response?.$case === "action" ? response.response.value.chosenActionIndex : -1
          if (added.length !== 1 || entry?.method !== "action") {
            pairingFaults.push(`rpc_trace_pairing:${identity.key}:added=${added.length}`)
            return response
          }
          if (typeof entry.stateSignature !== "string") {
            pairingFaults.push(`missing_state_signature:${identity.key}:seq${entry.seq}`)
            return response
          }
          const state = JSON.parse(entry.stateSignature) as PbViewState
          const chosen = candidates[chosenIndex]
          if (chosen !== undefined && entry.chosen !== null && chosen.action?.$case !== entry.chosen.actionCase) {
            pairingFaults.push(`chosen_case_mismatch:${identity.key}:seq${entry.seq}`)
          }
          captured.push({ entry, state, candidates, chosenIndex })
          return response
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const ios: [PlayerIO, PlayerIO] = side === 0 ? [observedIo, opponentIo] : [opponentIo, observedIo]
  const decks: [DeckConfig, DeckConfig] = side === 0 ? [plan.deck, opponent.deck] : [opponent.deck, plan.deck]
  const ioErrors: string[] = []
  const result = await new SandboxRunner().runOne(decks, data, ios, {
    seed: identity.seed,
    seedDerivation: derivation,
    replayVersion: GAME_VERSION,
    versionBehavior: GAME_VERSION,
    onIoError: (info) => ioErrors.push(`${info.phase ?? "unknown"}:${info.who ?? "?"}:${info.message ?? "unknown"}`),
  })
  if (ioErrors.length > 0) throw new Error(`${identity.key} IO errors: ${ioErrors.join(" | ")}`)
  const outcome: Outcome = result.winner === null ? "draw" : result.winner === side ? "win" : "loss"
  return {
    outcome,
    rounds: result.rounds,
    elapsedMs: result.elapsedMs,
    trace: planIo.getTraceFile(),
    captured,
    pairingFaults,
  }
}

async function runPair(
  identity: PairIdentity,
  plan: LoadedPlan,
  opponent: LoadedOpponent,
  data: GameData,
): Promise<PairRecord> {
  const off = await runOneGame(identity, plan, opponent, false, data)
  const auditEvents = auditCapturedGame(identity, plan.plan, off.captured, off.outcome, data, cardCounts(opponent.deck))
  if (off.captured.length !== off.trace.entries.filter((entry) => entry.method === "action").length) {
    off.pairingFaults.push(`capture_count_mismatch:${identity.key}:${off.captured.length}`)
  }
  const on = await runOneGame(identity, plan, opponent, true, data)
  const solverEvents = on.trace.entries
    .filter((entry) => entry.method === "action" && entry.tacticalSolver !== undefined)
    .map((entry) => solverEventOf(identity, off.outcome, on.outcome, entry))
  const choiceDivergences: PairRecord["choiceDivergences"] = []
  const common = Math.min(off.captured.length, on.captured.length)
  for (let index = 0; index < common; index++) {
    const offPoint = off.captured[index]
    const onPoint = on.captured[index]
    const offAction = actionToken(offPoint.candidates[offPoint.chosenIndex])
    const onAction = actionToken(onPoint.candidates[onPoint.chosenIndex])
    const sameCandidates = offPoint.candidates.length === onPoint.candidates.length
      && offPoint.candidates.every((action, candidateIndex) => actionToken(action) === actionToken(onPoint.candidates[candidateIndex])
        && action.validity === onPoint.candidates[candidateIndex]?.validity)
    if (offAction === onAction && sameCandidates) continue
    choiceDivergences.push({
      index,
      seq: offPoint.entry.seq,
      offAction,
      onAction,
      sameCandidates,
      onDecision: onPoint.entry.tacticalSolver?.decision ?? "missing",
      onOverrideKind: solverOverrideKind(onPoint.entry),
    })
  }
  return {
    schema: PAIR_SCHEMA,
    fingerprint: pairFingerprintOf(plan.plan.planId, opponent.plan.planId),
    ...identity,
    offOutcome: off.outcome,
    onOutcome: on.outcome,
    offRounds: off.rounds,
    onRounds: on.rounds,
    offElapsedMs: off.elapsedMs,
    onElapsedMs: on.elapsedMs,
    offActionPoints: off.captured.length,
    onActionPoints: on.trace.entries.filter((entry) => entry.method === "action").length,
    auditEvents,
    solverEvents,
    pairingFaults: [...off.pairingFaults, ...on.pairingFaults],
    choiceDivergences,
  }
}

function cell(events: readonly AuditEvent[], numerator: (event: AuditEvent) => boolean, denominator: (event: AuditEvent) => boolean): Cell {
  const eligible = events.filter(denominator)
  const count = eligible.filter(numerator).length
  return { count, denominator: eligible.length, rate: eligible.length > 0 ? count / eligible.length : null }
}

function groupCells(events: readonly AuditEvent[], numerator: (event: AuditEvent) => boolean, denominator: (event: AuditEvent) => boolean): GroupCells {
  return {
    all: cell(events, numerator, denominator),
    win: cell(events.filter((event) => event.outcome === "win"), numerator, denominator),
    loss: cell(events.filter((event) => event.outcome === "loss"), numerator, denominator),
    draw: cell(events.filter((event) => event.outcome === "draw"), numerator, denominator),
  }
}

function reading(events: readonly AuditEvent[], numerator: (event: AuditEvent) => boolean, denominator: (event: AuditEvent) => boolean): Reading {
  return {
    ...groupCells(events, numerator, denominator),
    byDeck: {
      雷狼: groupCells(events.filter((event) => event.deckClass === "雷狼"), numerator, denominator),
      雷鹤: groupCells(events.filter((event) => event.deckClass === "雷鹤"), numerator, denominator),
    },
  }
}

function sampleOf(event: AuditEvent, details?: Partial<ProbeSample>): ProbeSample {
  const {
    chosenIndex: _chosenIndex,
    local: _local,
    strictStatus: _strictStatus,
    strictProof: _strictProof,
    strictOutsideWhitelist: _strictOutsideWhitelist,
    previewAnyStatus: _previewAnyStatus,
    proofAction: _proofAction,
    koAction: _koAction,
    bUpper: _bUpper,
    bConfirmed: _bConfirmed,
    readyIntentIds: _readyIntentIds,
    s2Upper: _s2Upper,
    s2Confirmed: _s2Confirmed,
    s2Denominator: _s2Denominator,
    s2Excluded: _s2Excluded,
    flagActual: _flagActual,
    flag1bUpper: _flag1bUpper,
    flag1bConfirmed: _flag1bConfirmed,
    flag2Denominator: _flag2Denominator,
    flag2Upper: _flag2Upper,
    flag2Confirmed: _flag2Confirmed,
    unmeasured: _unmeasured,
    ...base
  } = event
  return { ...base, ...details }
}

function collectSamples(events: readonly AuditEvent[], predicate: (event: AuditEvent) => boolean, details: (event: AuditEvent) => Partial<ProbeSample>): ProbeSample[] {
  return events.filter(predicate).slice(0, SAMPLE_LIMIT).map((event) => sampleOf(event, details(event)))
}

function emptyRecord(): Record<string, number> {
  return {}
}

function addCount(target: Record<string, number>, key: string, amount = 1): void {
  target[key] = (target[key] ?? 0) + amount
}

function pairStats(pairs: readonly PairRecord[]): PairStats {
  const off = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const on = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const flips: Record<string, number> = { "L→W": 0, "W→L": 0, unchanged: 0, "L→D": 0, "D→W": 0, "W→D": 0, "D→L": 0, "D→D": 0, "W→W": 0, "L→L": 0 }
  const decisions = emptyRecord()
  const overrides = emptyRecord()
  const l2wWithOverride = emptyRecord()
  let onActionPoints = 0
  let tacticalTracePoints = 0
  let guardBlocks = 0
  let choiceDivergences = 0
  let sameCandidateRuleChainDivergences = 0
  let candidateSlateDivergences = 0
  for (const pair of pairs) {
    off[pair.offOutcome]++
    on[pair.onOutcome]++
    if (pair.offOutcome === pair.onOutcome) flips.unchanged++
    const letter = (outcome: Outcome) => outcome === "win" ? "W" : outcome === "loss" ? "L" : "D"
    const transition = `${letter(pair.offOutcome)}→${letter(pair.onOutcome)}`
    flips[transition] = (flips[transition] ?? 0) + 1
    onActionPoints += pair.onActionPoints
    tacticalTracePoints += pair.solverEvents.length
    const overrideKinds = new Set<string>()
    for (const event of pair.solverEvents) {
      addCount(decisions, event.decision)
      if (event.overrideKind !== "none") {
        addCount(overrides, event.overrideKind)
        overrideKinds.add(event.overrideKind)
      }
      guardBlocks += event.guardBlocks.length
    }
    if (transition === "L→W") for (const kind of overrideKinds) addCount(l2wWithOverride, kind)
    for (const divergence of pair.choiceDivergences ?? []) {
      choiceDivergences++
      if (!divergence.sameCandidates) candidateSlateDivergences++
      if (divergence.sameCandidates && divergence.onDecision === "rule_chain" && divergence.onOverrideKind === "none") sameCandidateRuleChainDivergences++
    }
  }
  off.winRate = pairs.length > 0 ? off.win / pairs.length : 0
  on.winRate = pairs.length > 0 ? on.win / pairs.length : 0
  return {
    games: pairs.length,
    off,
    on,
    deltaWinRate: on.winRate - off.winRate,
    flips,
    onActionPoints,
    tacticalTracePoints,
    decisions,
    overrides,
    guardBlocks,
    l2wWithOverride,
    choiceDivergences,
    sameCandidateRuleChainDivergences,
    candidateSlateDivergences,
  }
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(2)}%`
}

function signedPct(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)} pp`
}

function cellText(value: Cell): string {
  return `${value.count} / ${value.denominator} (${pct(value.rate)})`
}

function readingRow(name: string, value: Reading): string {
  return `| ${name} | ${cellText(value.all)} | ${cellText(value.win)} | ${cellText(value.loss)} | ${cellText(value.byDeck.雷狼.all)} | ${cellText(value.byDeck.雷鹤.all)} |`
}

function statsRow(name: string, stats: PairStats): string {
  return `| ${name} | ${stats.games} | ${pct(stats.off.winRate)} | ${pct(stats.on.winRate)} | ${signedPct(stats.deltaWinRate)} | ${stats.flips["L→W"] ?? 0} | ${stats.flips["W→L"] ?? 0} | ${stats.flips.unchanged} |`
}

function overrideTotal(stats: PairStats): number {
  return Object.values(stats.overrides).reduce((sum, count) => sum + count, 0)
}

function overrideRow(name: string, stats: PairStats): string {
  const total = overrideTotal(stats)
  return `| ${name} | ${stats.overrides.one_step_lethal ?? 0} | ${stats.overrides.multi_step_lethal ?? 0} | ${stats.overrides.early_end ?? 0} | ${stats.overrides.card_guard ?? 0} | ${total} / ${stats.onActionPoints} (${pct(stats.onActionPoints > 0 ? total / stats.onActionPoints : null)}) | ${stats.guardBlocks} |`
}

function sampleText(sample: ProbeSample): string {
  const parts = [
    `plan=${sample.planKey}/${sample.planId}`,
    `planPath=${sample.planPath}`,
    `opponent=${sample.opponent}`,
    `seed=${sample.seed}`,
    `seat=${sample.side}`,
    `round=${sample.round}`,
    `turn=${sample.turn}`,
    `seq=${sample.seq}`,
    `activeIntent=${sample.activeIntent ?? "none"}`,
    `actual=${sample.actualAction}`,
    `outcome=${sample.outcome}`,
  ]
  if (sample.offOutcome !== undefined) parts.push(`off=${sample.offOutcome}`, `on=${sample.onOutcome}`)
  if (sample.subjectAction !== undefined) parts.push(`subject=${sample.subjectAction ?? "none"}`)
  if (sample.shadowedRules !== undefined) parts.push(`rules=${sample.shadowedRules.join(",")}`)
  if (sample.alternativeIntents !== undefined) parts.push(`alternatives=${sample.alternativeIntents.join(",")}`)
  if (sample.alternativeActions !== undefined) parts.push(`alternativeActions=${sample.alternativeActions.join(",")}`)
  if (sample.overrideKind !== undefined) parts.push(`override=${sample.overrideKind}`)
  if (sample.tacticalPath !== undefined) parts.push(`tacticalPath=${sample.tacticalPath.join(" -> ") || "none"}`)
  return parts.join("；")
}

function sampleLines(name: string, values: readonly ProbeSample[]): string[] {
  return [
    `### ${name}`,
    "",
    ...(values.length === 0 ? ["无。该类事件不足 5 条时已全部列出。"] : values.map((value, index) => `${index + 1}. ${sampleText(value)}`)),
    "",
  ]
}

function solverTransitionSamples(pairs: readonly PairRecord[], from: Outcome, to: Outcome): ProbeSample[] {
  const result: ProbeSample[] = []
  for (const pair of pairs) {
    if (pair.offOutcome !== from || pair.onOutcome !== to) continue
    const preferred = pair.solverEvents.find((event) => event.overrideKind === "multi_step_lethal")
      ?? pair.solverEvents.find((event) => event.overrideKind === "one_step_lethal")
      ?? pair.solverEvents.find((event) => event.overrideKind === "early_end")
      ?? pair.solverEvents.find((event) => event.overrideKind === "card_guard")
      ?? pair.solverEvents[0]
    if (!preferred) continue
    result.push({
      ...preferred,
      outcome: to,
      offOutcome: pair.offOutcome,
      onOutcome: pair.onOutcome,
      subjectAction: preferred.actualAction,
      tacticalPath: preferred.proofSteps,
    })
    if (result.length >= SAMPLE_LIMIT) break
  }
  return result
}

interface PreviousSummary {
  localOrScriptPoints: { count: number }
  signal1a: { missedLethal: { count: number } }
  signal1b: { shadowed: { count: number; byOutcome: { win: number; loss: number } } }
  signal2: {
    denominator: { count: number }
    whenTrueUpperBound: { count: number; byOutcome: { win: number; loss: number } }
  }
}

function routeDecision(part1: Record<string, Reading>, overall: PairStats): Record<string, string> {
  const previewMissed = part1.previewAnyMissed.all.count
  const strictMissed = part1.strictMissed.all.count
  const emergency = part1.signal1bConfirmed.all.count
  const alternatives = part1.signal2Confirmed.all.count
  const emergencyNotTaken = part1.signal1bConfirmedNotTaken.all.count
  const distinctAlternatives = part1.signal2ConfirmedDistinct.all.count
  const oneStep = overall.overrides.one_step_lethal ?? 0
  const multiStep = overall.overrides.multi_step_lethal ?? 0
  const guards = overall.overrides.card_guard ?? 0
  const hasRoute1Evidence = strictMissed + previewMissed + emergencyNotTaken > 0
  const route1 = hasRoute1Evidence
    ? `方案一获得真实候选证据支持：1a-preview-any 漏击倒 ${previewMissed} 点、1a-strict 漏击倒 ${strictMissed} 点、1b 可执行且实际未选择紧急动作的 ${emergencyNotTaken} 点（全部 1b 候选确认点为 ${emergency}）。三类点可能重叠，不能相加为事件总数。建议先实现并验证三层抢占。`
    : "本测试集没有观察到候选已确认的 1a 漏击倒，或 1b 可执行且实际未选择的紧急动作；不支持仅凭本批数据优先实施方案一。"
  const route2 = distinctAlternatives > 0
    ? `排除已确认信号 1a/1b 后，仍有 ${distinctAlternatives} 个低优代理点存在候选已确认且不同于实际动作的其他意图局部动作（全部候选确认点为 ${alternatives}），支持在方案一处理后继续评估方案二。`
    : `排除已确认信号 1a/1b 后，没有观察到候选已确认且不同于实际动作的其他意图局部动作（全部候选确认点为 ${alternatives}）；本测试集不支持方案二的必要性。`
  const route3 = overall.deltaWinRate > 0 && multiStep > 0
    ? `turnSolver 开启臂胜率变化为 ${signedPct(overall.deltaWinRate)}，并出现 ${multiStep} 个多步斩杀链接管点，说明多步前瞻存在进一步核查价值；但 turnSolver 不等同于方案三，建议作为后续叠加实验。`
    : overall.deltaWinRate > 0
      ? `turnSolver 开启臂胜率变化为 ${signedPct(overall.deltaWinRate)}；接管分解为 1 步击倒 ${oneStep}、多步链 ${multiStep}、护栏干预 ${guards}。没有多步链接管证据时，不把收益归于方案三。`
      : `turnSolver 配对胜率变化为 ${signedPct(overall.deltaWinRate)}，本测试集没有显示方案三的正向胜率边际。`
  const recommended = hasRoute1Evidence
    ? distinctAlternatives > 0 ? "先方案一，再方案二；方案三仅作后续叠加验证" : "优先方案一；暂不升级方案二"
    : distinctAlternatives > 0 ? "优先核查方案二" : "暂不据此选择方案一或方案二"
  return { recommended, route1, route2, route3 }
}

function renderReport(input: {
  options: Options
  generatedAt: string
  durationMs: number
  pairs: PairRecord[]
  events: AuditEvent[]
  part1: Record<string, Reading>
  samples: Record<string, ProbeSample[]>
  overall: PairStats
  byPlan: Record<string, PairStats>
  byOpponent: Record<string, PairStats>
  previous: PreviousSummary | null
  decision: Record<string, string>
  flagCounts: Record<string, unknown>
}): string {
  const { options, generatedAt, durationMs, pairs, events, part1, samples, overall, byPlan, byOpponent, previous, decision } = input
  const expected = pairs.length
  const planCount = new Set(pairs.map((pair) => pair.planKey)).size
  const opponentCount = new Set(pairs.map((pair) => pair.opponent)).size
  const seedCount = new Set(pairs.map((pair) => pair.seed)).size
  const oldRate = (count: number, denominator: number) => denominator > 0 ? pct(count / denominator) : "n/a"
  const flagTables: string[] = []
  for (const flag of ["non_flag_condition", "flag_reconstructed"] as const) {
    const local = events.filter((event) => event.local && event.flagActual === flag).length
    flagTables.push(`| 1a ${flag} | ${local} | strict=${events.filter((event) => event.local && event.flagActual === flag && event.strictStatus === "missed").length} | preview-any=${events.filter((event) => event.local && event.flagActual === flag && event.previewAnyStatus === "missed").length} |`)
  }
  for (const flag of ["non_flag_condition", "flag_reconstructed"] as const) {
    const denominator = events.filter((event) => event.local && event.flagActual === flag).length
    const upper = events.filter((event) => event.local && event.flag1bUpper === flag && event.bUpper.length > 0).length
    const confirmed = events.filter((event) => event.local && event.flag1bConfirmed === flag && event.bConfirmed.length > 0).length
    flagTables.push(`| 1b ${flag} | ${denominator} | ${upper} | ${confirmed} |`)
  }
  for (const flag of ["non_flag_condition", "flag_reconstructed"] as const) {
    const denominator = events.filter((event) => event.s2Denominator && event.flag2Denominator === flag).length
    const upper = events.filter((event) => event.s2Denominator && event.flag2Upper === flag && event.s2Upper.length > 0).length
    const confirmed = events.filter((event) => event.s2Denominator && event.flag2Confirmed === flag && event.s2Confirmed.length > 0).length
    flagTables.push(`| 2 ${flag} | ${denominator} | ${upper} | ${confirmed} |`)
  }
  const lines: string[] = [
    "# P5 与有限状态控制器候选确认及配对实验报告",
    "",
    "本报告是工程审计记录。所有对局均由本地引擎执行；脚本不调用模型或网络服务，也不修改冻结计划与既有实验产物。",
    "",
    "## 执行范围与完整性",
    "",
    `生成时间为 ${generatedAt}，本次命令耗时 ${(durationMs / 1000).toFixed(2)} 秒；逐局引擎耗时合计 ${(pairs.reduce((sum, pair) => sum + pair.offElapsedMs + pair.onElapsedMs, 0) / 1000).toFixed(2)} 秒。输出目录为 \`${displayPath(options.outDir)}\`。`,
    "",
    `本次实际覆盖 ${planCount} 棵 GamePlanV2、${opponentCount} 个对手、${seedCount} 个原始种子和双座次。关闭臂与开启臂使用相同 \`deriveGameSeeds\` 派生、牌表顺序和计划侧座次；我方 \`evolutionV3=true\`，对手 \`evolutionV3=false\`。开启配置为 \`{enabled:true,version:2,maxDepth:3,maxNodes:64,maxBranches:4}\`。`,
    "",
    `完成 ${pairs.length} / ${expected} 对，共 ${pairs.length * 2} 局。关闭臂 action 点 ${events.length}，开启臂 action 点 ${overall.onActionPoints}；逐对配对错误 ${pairs.reduce((sum, pair) => sum + pair.pairingFaults.length, 0)}。`,
    "",
    `本次执行并发度为 ${options.concurrency}。预试中并发运行曾出现不可复现的跨进程结果差异，因此正式矩阵使用顺序执行；报告只采用本次顺序执行保存的检查点。`,
    "",
    "真实候选来自关闭臂只读 Proxy 的 `request.request.value.action`。转发后按新增 trace 条目配对 `stateSignature`、`chosenActionIndex` 与 `chosen`。脚本没有启用 `captureActionRpcStates` 作为候选来源。",
    "",
    "## 与无候选离线审计对比",
    "",
    `此前审计覆盖 803 个 run；本次是固定的 ${pairs.length} 局关闭臂测试集。两组计划的分布和分母不同，下表比较测量层级与各自组内比例，不把所有数值差解释为同一总体的净变化。`,
    "",
    "| 指标 | 此前无候选审计 | 本次真实候选审计 |",
    "|---|---:|---:|",
    `| 1a-strict 漏击倒 | 未测量（${previous?.signal1a.missedLethal.count ?? 0} 个已证实事件不等于无事件） | ${cellText(part1.strictMissed.all)} |`,
    `| 1a-preview-any 漏击倒 | 未测量 | ${cellText(part1.previewAnyMissed.all)} |`,
    `| 1b when 条件上界 | ${previous ? `${previous.signal1b.shadowed.count} / ${previous.localOrScriptPoints.count} (${oldRate(previous.signal1b.shadowed.count, previous.localOrScriptPoints.count)})` : "未读取"} | ${cellText(part1.signal1bUpper.all)} |`,
    `| 1b confirmedExecutable | 未测量 | ${cellText(part1.signal1bConfirmed.all)} |`,
    `| 2 when 条件上界 | ${previous ? `${previous.signal2.whenTrueUpperBound.count} / ${previous.signal2.denominator.count} (${oldRate(previous.signal2.whenTrueUpperBound.count, previous.signal2.denominator.count)})` : "未读取"} | ${cellText(part1.signal2Upper.all)} |`,
    `| 2 confirmedExecutable | 未测量 | ${cellText(part1.signal2Confirmed.all)} |`,
    "",
    `本次 1b 从条件上界到候选确认的条件保留率为 ${pct(part1.signal1bConfirmedOnUpper.all.rate)}；信号 2 的对应保留率为 ${pct(part1.signal2ConfirmedOnUpper.all.rate)}。这两项的分母分别是本次条件上界点。`,
    "",
    "## 信号 1a：真实候选击倒确认",
    "",
    "两种口径的分母均为实际执行活跃意图局部规则或脚本步的 action 点。`1a-strict` 只接受 `previewLethal` 的证明；`1a-preview-any` 接受任意 VALID 候选中针对对方角色的 `causeDefeated` 预览，两者不合并。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 雷狼 | 雷鹤 |",
    "|---|---:|---:|---:|---:|---:|",
    readingRow("1a-strict 漏击倒", part1.strictMissed),
    readingRow("1a-strict 实际选择证明动作", part1.strictAlreadyTaken),
    readingRow("1a-strict 实际选择其他预览击倒", part1.strictOtherKoTaken),
    readingRow("1a-strict out_of_whitelist", part1.strictOutOfWhitelist),
    readingRow("1a-strict no_certificate", part1.strictNoCertificate),
    readingRow("1a-strict no_valid_candidates", part1.strictNoValidCandidates),
    readingRow("1a-strict preview_error", part1.strictPreviewError),
    readingRow("1a-preview-any 漏击倒", part1.previewAnyMissed),
    readingRow("1a-preview-any 实际击倒", part1.previewAnyAlreadyTaken),
    "",
    "`out_of_whitelist` 独立表示真实预览中存在白名单外击倒；`no_certificate` 覆盖所有未获得严格证明的点，两行可以重叠。`no_certificate` 不证明没有击倒。`other_ko_taken` 防止把实际选择另一个预览击倒动作误报为漏击倒。",
    "",
    "## 信号 1b：紧急规则的候选确认",
    "",
    "紧急规则为全局或阶段规则中的 `then.kills=true`，或 `when` 引用 `opp.threat.lethal/lethalP/lethalPPost`。先要求静态回放中的 `when` 为真，再要求 `candidateMatchesSpec` 至少匹配一个真实 VALID 候选。五个冻结计划均未声明 `budget` 或 `handPolicy`，因此本确认层没有这两项后续过滤。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 雷狼 | 雷鹤 |",
    "|---|---:|---:|---:|---:|---:|",
    readingRow("1b whenTrueUpperBound", part1.signal1bUpper),
    readingRow("1b confirmedExecutable", part1.signal1bConfirmed),
    readingRow("1b 候选已确认且实际未选择", part1.signal1bConfirmedNotTaken),
    readingRow("1b 候选已确认且实际已选择", part1.signal1bConfirmedTaken),
    readingRow("kills_true 条件上界", part1.signal1bKillsUpper),
    readingRow("kills_true 候选已确认", part1.signal1bKillsConfirmed),
    readingRow("urgent_survival 条件上界", part1.signal1bUrgentUpper),
    readingRow("urgent_survival 候选已确认", part1.signal1bUrgentConfirmed),
    "",
    "旗标分层如下。1a 的两列分别是 strict 与 preview-any 漏击倒；1b/2 的两列分别是条件上界与候选确认。分母按实际规则条件分层，上界和确认再按本次相关规则条件分层，因此不同列的分层条件不完全相同。",
    "",
    "| 信号与分层 | 分母 | 漏击倒或条件上界 | 候选确认 |",
    "|---|---:|---:|---:|",
    ...flagTables,
    "",
    "`flag_reconstructed` 使用规则链重建的 sets/setsTurn，只作分层观察。",
    "",
    "## 信号 2：其他意图动作的候选确认",
    "",
    "分母是排除候选已确认的信号 1a/1b 后，活跃意图回落全局、兜底或执行局部最末优先级规则的决策点。`confirmedExecutable` 要求其他意图的 `entry_when`、至少一条局部规则 `when` 同时为真，并且该规则的 `then` 匹配至少一个真实 VALID 候选。",
    "",
    "| 分类 | 总体 | 胜局 | 败局 | 雷狼 | 雷鹤 |",
    "|---|---:|---:|---:|---:|---:|",
    readingRow("其他意图 entry_when 为真", part1.signal2ReadyEntry),
    readingRow("entry 与局部 when 条件上界", part1.signal2Upper),
    readingRow("confirmedExecutable", part1.signal2Confirmed),
    readingRow("候选已确认且不同于实际动作", part1.signal2ConfirmedDistinct),
    readingRow("候选确认仅包含实际动作", part1.signal2ConfirmedSameAction),
    readingRow("低优代理=全局", part1.signal2Global),
    readingRow("低优代理=兜底", part1.signal2Fallback),
    readingRow("低优代理=局部最末优先级", part1.signal2LocalLast),
    "",
    "低优代理只描述规则位置，不评价动作质量。候选确认证明动作存在且可匹配，不证明该动作优于当前选择。",
    "",
    "## 信号 3：turnSolver 同种子配对对照",
    "",
    "胜率按胜局数 / 对局数计算，平局不进入胜局数。翻转矩阵以计划侧胜负为准；`unchanged` 包含 W→W、L→L 和 D→D。",
    "",
    "| 分组 | 对数 | 关闭胜率 | 开启胜率 | ΔwinRate | L→W | W→L | 不变 |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    statsRow("总体", overall),
    ...Object.entries(byPlan).map(([key, value]) => statsRow(`计划 ${key}`, value)),
    ...Object.entries(byOpponent).map(([key, value]) => statsRow(`对手 ${key}`, value)),
    "",
    "完整胜负转移矩阵：",
    "",
    "| 关闭臂 → 开启臂 | W | L | D |",
    "|---|---:|---:|---:|",
    `| W | ${overall.flips["W→W"] ?? 0} | ${overall.flips["W→L"] ?? 0} | ${overall.flips["W→D"] ?? 0} |`,
    `| L | ${overall.flips["L→W"] ?? 0} | ${overall.flips["L→L"] ?? 0} | ${overall.flips["L→D"] ?? 0} |`,
    `| D | ${overall.flips["D→W"] ?? 0} | ${overall.flips["D→L"] ?? 0} | ${overall.flips["D→D"] ?? 0} |`,
    "",
    `决策分布：${JSON.stringify(overall.decisions)}。开启臂带 tacticalSolver 的 action 点为 ${overall.tacticalTracePoints} / ${overall.onActionPoints}。`,
    "",
    "| 分组 | 1 步击倒 | 多步斩杀链 | early_end | card_guard | 接管或干预 / action 点 | 护栏 block 数 |",
    "|---|---:|---:|---:|---:|---:|---:|",
    overrideRow("总体", overall),
    ...Object.entries(byPlan).map(([key, value]) => overrideRow(`计划 ${key}`, value)),
    ...Object.entries(byOpponent).map(([key, value]) => overrideRow(`对手 ${key}`, value)),
    "",
    `互斥接管或干预分类：${JSON.stringify(overall.overrides)}。1 步与多步击倒由 proof.steps 长度拆分；initiative 记为 early_end；带 block 的 rule_chain 记为 card_guard。护栏分类表示干预点，不单独证明最终动作一定变化。护栏 block 总数为 ${overall.guardBlocks}。`,
    "",
    `L→W 对局中出现的接管或干预类别：${JSON.stringify(overall.l2wWithOverride)}。这些是共现统计，不是单个模块对翻转的因果归因。`,
    "",
    `采集自检共记录 ${overall.choiceDivergences} 个动作或候选列表分歧，其中 ${overall.candidateSlateDivergences} 个伴随候选列表差异；同候选列表且仍由 rule_chain 选择不同动作的点为 ${overall.sameCandidateRuleChainDivergences}。该自检用于识别未被 decision 字段覆盖的行为差异，不把它们强行归入击倒或护栏。`,
    "",
    "## 路线裁决建议",
    "",
    "判据来源为 [p5-and-fsc-reconciliation.md 第四节](../../../gitcg-theory/gi-tcg/framework/p5-and-fsc-reconciliation.md)：信号 1a/1b 对应三层抢占，排除已确认信号 1 后的信号 2 对应多意图并行提议，turnSolver 配对结果只用于估计浅层前瞻的边际空间。",
    "",
    `**总体建议：${decision.recommended}。**`,
    "",
    `- 方案一：${decision.route1}`,
    `- 方案二：${decision.route2}`,
    `- 方案三：${decision.route3}`,
    "",
    "## 可核查样例",
    "",
    "每类至多列 5 条，不足 5 条时全部列出。翻转样例选择该对局中的代表性求解器记录；对局翻转后状态轨迹已经分叉，因此不把相同 seq 当作两臂同状态反事实。",
    "",
    ...sampleLines("1a-strict 漏击倒", samples.strictMissed),
    ...sampleLines("1a-preview-any 漏击倒", samples.previewAnyMissed),
    ...sampleLines("1b confirmedExecutable", samples.signal1bConfirmed),
    ...sampleLines("1b 候选已确认且实际未选择", samples.signal1bConfirmedNotTaken),
    ...sampleLines("2 confirmedExecutable", samples.signal2Confirmed),
    ...sampleLines("2 候选已确认且不同于实际动作", samples.signal2ConfirmedDistinct),
    ...sampleLines("信号 3 L→W", samples.signal3LossToWin),
    ...sampleLines("信号 3 W→L", samples.signal3WinToLoss),
    "## 证据边界",
    "",
    `- 结论只覆盖本次 ${planCount} 棵计划、${opponentCount} 个对手、${seedCount} 个原始种子、v4.0.0 与当前引擎实现，不外推到其他卡组、版本或种子分布。`,
    "- 信号 1a/1b/2 的胜负均取关闭臂结果；信号 3 使用同一计划侧在关闭与开启臂的成对结果。",
    "- `when` 求值复用静态回放字段上下文。flag 条件单列；`opp.estimate.*`、回合首位行动者与部分回合动作史等无法重建的条件列入未测量原因，不纳入纯公开盘面结论。",
    "- `previewLethal` 的 no_certificate 只表示未获得证明；1a-preview-any 是引擎预览击倒，不等于经过全部公开修正审计的严格证明。",
    "- 信号 1b 与信号 2 的候选确认证明规则至少有一个 VALID 匹配动作，不证明该动作是最优动作，也不直接测量方案改造后的胜率。",
    "- turnSolver 是现有固定模块组合，不等同于方案三的通用候选路径仲裁。翻转与模块类别只作共现证据。",
    "- 正式矩阵使用 concurrency=1。任何并发预试产物都不并入本报告；逐点候选与动作分歧计数用于检查未被 decision 字段覆盖的差异。",
    "- 检查点文件包含结构化统计与样例，不包含完整 RpcAction 数组；原始候选只在本地进程内用于计算。",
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
  const started = Date.now()
  const loaded = await loadInputs()
  const selectedPlans = loaded.plans.filter((plan) => options.planKeys === null || options.planKeys.includes(plan.key)).slice(0, options.smoke ? 1 : undefined)
  const selectedOpponents = loaded.opponents.filter((opponent) => options.opponentKeys === null || options.opponentKeys.includes(opponent.key)).slice(0, options.smoke ? 1 : undefined)
  const selectedSeeds = (options.seeds ?? SEEDS).slice(0, options.smoke ? 1 : undefined)
  if (selectedPlans.length === 0 || selectedOpponents.length === 0 || selectedSeeds.length === 0) throw new Error("empty selected test set")
  const expectedIdentities: PairIdentity[] = []
  for (const plan of selectedPlans) {
    for (const opponent of selectedOpponents) {
      for (const seed of selectedSeeds) {
        for (const side of [0, 1] as const) {
          expectedIdentities.push({
            key: `${plan.key}__${opponent.key}__${seed}__s${side}`,
            planKey: plan.key,
            planId: plan.plan.planId,
            planPath: plan.path,
            deckClass: plan.deckClass,
            opponent: opponent.key,
            seed,
            side,
          })
        }
      }
    }
  }
  const pairsDir = join(options.outDir, "pairs")
  await mkdir(pairsDir, { recursive: true })
  const pairByKey = new Map<string, PairRecord>()
  if (options.resume || options.reportOnly) {
    const planByKey = new Map(loaded.plans.map((plan): [string, LoadedPlan] => [plan.key, plan]))
    const opponentByKey = new Map(loaded.opponents.map((opponent): [string, LoadedOpponent] => [opponent.key, opponent]))
    for (const file of await readdir(pairsDir)) {
      if (!file.endsWith(".json") || file.endsWith(".tmp")) continue
      const path = join(pairsDir, file)
      const pair = await readJson<PairRecord>(path)
      validatePairCheckpoint(pair, displayPath(path), planByKey.get(pair.planKey), opponentByKey.get(pair.opponent))
      if (expectedIdentities.some((identity) => identity.key === pair.key)) pairByKey.set(pair.key, pair)
    }
  }
  if (!options.reportOnly) {
    const data = getData(GAME_VERSION)
    const pending = expectedIdentities.filter((identity) => !pairByKey.has(identity.key))
    const errors: string[] = []
    let cursor = 0
    let completed = 0
    const worker = async () => {
      while (cursor < pending.length) {
        const identity = pending[cursor++]
        const plan = selectedPlans.find((item) => item.key === identity.planKey)!
        const opponent = selectedOpponents.find((item) => item.key === identity.opponent)!
        try {
          const pair = await runPair(identity, plan, opponent, data)
          const path = join(pairsDir, `${identity.key}.json`)
          await writePairCheckpoint(path, pair)
          pairByKey.set(pair.key, pair)
          completed++
          console.log(`[candidate-probe] ${completed}/${pending.length} ${identity.key} off=${pair.offOutcome} on=${pair.onOutcome} points=${pair.offActionPoints}/${pair.onActionPoints} faults=${pair.pairingFaults.length}`)
        } catch (error) {
          const message = `${identity.key}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
          errors.push(message)
          console.error(`[candidate-probe] ERROR ${message}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(options.concurrency, pending.length) }, () => worker()))
    if (errors.length > 0) {
      await writeFile(join(options.outDir, "errors.json"), `${JSON.stringify(errors, null, 2)}\n`, "utf8")
      throw new Error(`${errors.length} pair(s) failed; successful pairs can be reused with --resume`)
    }
  }
  const pairs = expectedIdentities.map((identity) => pairByKey.get(identity.key)).filter((pair): pair is PairRecord => pair !== undefined)
  if (pairs.length !== expectedIdentities.length) throw new Error(`incomplete pairs: ${pairs.length}/${expectedIdentities.length}; run with --resume`)
  const events = pairs.flatMap((pair) => pair.auditEvents)
  const local = (event: AuditEvent) => event.local
  const s2den = (event: AuditEvent) => event.s2Denominator
  const part1: Record<string, Reading> = {
    strictMissed: reading(events, (event) => event.strictStatus === "missed", local),
    strictAlreadyTaken: reading(events, (event) => event.strictStatus === "already_taken", local),
    strictOtherKoTaken: reading(events, (event) => event.strictStatus === "other_ko_taken", local),
    strictOutOfWhitelist: reading(events, (event) => event.strictOutsideWhitelist, local),
    strictNoCertificate: reading(events, (event) => !event.strictProof, local),
    strictNoValidCandidates: reading(events, (event) => event.strictStatus === "no_valid_candidates", local),
    strictPreviewError: reading(events, (event) => event.strictStatus === "preview_error", local),
    previewAnyMissed: reading(events, (event) => event.previewAnyStatus === "missed", local),
    previewAnyAlreadyTaken: reading(events, (event) => event.previewAnyStatus === "already_taken", local),
    signal1bUpper: reading(events, (event) => event.bUpper.length > 0, local),
    signal1bConfirmed: reading(events, (event) => event.bConfirmed.length > 0, local),
    signal1bConfirmedNotTaken: reading(events, (event) => event.chosenIndex >= 0 && event.actualAction !== "unavailable" && event.bConfirmed.length > 0 && !event.bConfirmed.some((rule) => rule.candidateIndex === event.chosenIndex), local),
    signal1bConfirmedTaken: reading(events, (event) => event.bConfirmed.some((rule) => rule.candidateIndex === event.chosenIndex), local),
    signal1bConfirmedOnUpper: reading(events, (event) => event.bConfirmed.length > 0, (event) => event.bUpper.length > 0),
    signal1bKillsUpper: reading(events, (event) => event.bUpper.some((rule) => rule.kinds.includes("kills_true")), local),
    signal1bKillsConfirmed: reading(events, (event) => event.bConfirmed.some((rule) => rule.kinds.includes("kills_true")), local),
    signal1bUrgentUpper: reading(events, (event) => event.bUpper.some((rule) => rule.kinds.includes("urgent_survival_condition")), local),
    signal1bUrgentConfirmed: reading(events, (event) => event.bConfirmed.some((rule) => rule.kinds.includes("urgent_survival_condition")), local),
    signal2ReadyEntry: reading(events, (event) => event.readyIntentIds.length > 0, s2den),
    signal2Upper: reading(events, (event) => event.s2Upper.length > 0, s2den),
    signal2Confirmed: reading(events, (event) => event.s2Confirmed.length > 0, s2den),
    signal2ConfirmedDistinct: reading(events, (event) => event.chosenIndex >= 0 && event.actualAction !== "unavailable" && event.s2Confirmed.some((rule) => rule.candidateIndex !== event.chosenIndex), s2den),
    signal2ConfirmedSameAction: reading(events, (event) => event.s2Confirmed.length > 0 && event.s2Confirmed.every((rule) => rule.candidateIndex === event.chosenIndex), s2den),
    signal2ConfirmedOnUpper: reading(events, (event) => event.s2Confirmed.length > 0, (event) => event.s2Upper.length > 0),
    signal2Global: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "global_with_active_intent", s2den),
    signal2Fallback: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "fallback_with_active_intent", s2den),
    signal2LocalLast: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "local_last_priority_rule", s2den),
  }
  const samples: Record<string, ProbeSample[]> = {
    strictMissed: collectSamples(events, (event) => event.strictStatus === "missed", (event) => ({ subjectAction: event.proofAction })),
    previewAnyMissed: collectSamples(events, (event) => event.previewAnyStatus === "missed", (event) => ({ subjectAction: event.koAction })),
    signal1bConfirmed: events.filter((event) => event.bConfirmed.length > 0).slice(0, SAMPLE_LIMIT).map((event) => sampleOf(event, {
      shadowedRules: event.bConfirmed.map((rule) => rule.ruleKey),
      subjectAction: event.bConfirmed.map((rule) => rule.candidateAction).filter(Boolean).join(","),
    })),
    signal2Confirmed: events.filter((event) => event.s2Confirmed.length > 0).slice(0, SAMPLE_LIMIT).map((event) => sampleOf(event, {
      alternativeIntents: event.s2Confirmed.map((rule) => rule.intentId),
      alternativeActions: event.s2Confirmed.map((rule) => rule.candidateAction ?? "unknown"),
    })),
    signal1bConfirmedNotTaken: events.filter((event) => event.chosenIndex >= 0 && event.actualAction !== "unavailable" && event.bConfirmed.length > 0 && !event.bConfirmed.some((rule) => rule.candidateIndex === event.chosenIndex)).slice(0, SAMPLE_LIMIT).map((event) => sampleOf(event, {
      shadowedRules: event.bConfirmed.map((rule) => rule.ruleKey),
      subjectAction: event.bConfirmed.map((rule) => rule.candidateAction).filter(Boolean).join(","),
    })),
    signal2ConfirmedDistinct: events.filter((event) => event.chosenIndex >= 0 && event.actualAction !== "unavailable" && event.s2Confirmed.some((rule) => rule.candidateIndex !== event.chosenIndex)).slice(0, SAMPLE_LIMIT).map((event) => sampleOf(event, {
      alternativeIntents: event.s2Confirmed.filter((rule) => rule.candidateIndex !== event.chosenIndex).map((rule) => rule.intentId),
      alternativeActions: event.s2Confirmed.filter((rule) => rule.candidateIndex !== event.chosenIndex).map((rule) => rule.candidateAction ?? "unknown"),
    })),
    signal3LossToWin: solverTransitionSamples(pairs, "loss", "win"),
    signal3WinToLoss: solverTransitionSamples(pairs, "win", "loss"),
  }
  const overall = pairStats(pairs)
  const byPlan = Object.fromEntries(selectedPlans.map((plan) => [plan.key, pairStats(pairs.filter((pair) => pair.planKey === plan.key))]))
  const byOpponent = Object.fromEntries(selectedOpponents.map((opponent) => [opponent.key, pairStats(pairs.filter((pair) => pair.opponent === opponent.key))]))
  const flagCounts = {
    signal1a: Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((flag) => [flag, {
      denominator: events.filter((event) => event.local && event.flagActual === flag).length,
      strictMissed: events.filter((event) => event.local && event.flagActual === flag && event.strictStatus === "missed").length,
      previewAnyMissed: events.filter((event) => event.local && event.flagActual === flag && event.previewAnyStatus === "missed").length,
    }])),
    signal1b: Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((flag) => [flag, {
      denominator: events.filter((event) => event.local && event.flagActual === flag).length,
      upper: events.filter((event) => event.local && event.flag1bUpper === flag && event.bUpper.length > 0).length,
      confirmed: events.filter((event) => event.local && event.flag1bConfirmed === flag && event.bConfirmed.length > 0).length,
    }])),
    signal2: Object.fromEntries(["non_flag_condition", "flag_reconstructed"].map((flag) => [flag, {
      denominator: events.filter((event) => event.s2Denominator && event.flag2Denominator === flag).length,
      upper: events.filter((event) => event.s2Denominator && event.flag2Upper === flag && event.s2Upper.length > 0).length,
      confirmed: events.filter((event) => event.s2Denominator && event.flag2Confirmed === flag && event.s2Confirmed.length > 0).length,
    }])),
  }
  const decision = routeDecision(part1, overall)
  let previous: PreviousSummary | null = null
  try {
    previous = await readJson<PreviousSummary>(PREVIOUS_SUMMARY)
  } catch {
    previous = null
  }
  const generatedAt = new Date().toISOString()
  const durationMs = Date.now() - started
  const summary = {
    schema: SUMMARY_SCHEMA,
    generatedAt,
    durationMs,
    options: { ...options, outDir: displayPath(options.outDir) },
    gameVersion: GAME_VERSION,
    solverOff: TURN_SOLVER_DISABLED,
    solverOn: SOLVER_ON,
    seeds: selectedSeeds,
    plans: selectedPlans.map((plan) => ({ key: plan.key, planId: plan.plan.planId, deckClass: plan.deckClass, path: plan.path })),
    opponents: selectedOpponents.map((opponent) => ({ key: opponent.key, planId: opponent.plan.planId, path: opponent.path })),
    completeness: {
      expectedPairs: expectedIdentities.length,
      completedPairs: pairs.length,
      offGames: pairs.length,
      onGames: pairs.length,
      errors: 0,
      pairingFaults: pairs.flatMap((pair) => pair.pairingFaults),
      choiceDivergences: pairs.flatMap((pair) => pair.choiceDivergences ?? []).slice(0, 100),
      offActionPoints: events.length,
      onActionPoints: overall.onActionPoints,
      engineElapsedMs: pairs.reduce((sum, pair) => sum + pair.offElapsedMs + pair.onElapsedMs, 0),
    },
    part1: {
      metrics: part1,
      samples,
      flagCounts,
      unmeasured: Object.fromEntries([...new Set(events.flatMap((event) => event.unmeasured))].sort().map((reason) => [reason, events.filter((event) => event.unmeasured.includes(reason)).length])),
      exclusions: Object.fromEntries([...new Set(events.map((event) => event.s2Excluded).filter((reason): reason is string => reason !== null))].sort().map((reason) => [reason, events.filter((event) => event.s2Excluded === reason).length])),
      byRule1b: Object.fromEntries([...new Set(events.flatMap((event) => event.bConfirmed.map((rule) => rule.ruleKey)))].sort().map((key) => {
        const matching = events.filter((event) => event.bConfirmed.some((rule) => rule.ruleKey === key))
        return [key, { points: matching.length, win: matching.filter((event) => event.outcome === "win").length, loss: matching.filter((event) => event.outcome === "loss").length }]
      })),
      byAlternative2: Object.fromEntries([...new Set(events.flatMap((event) => event.s2Confirmed.map((rule) => rule.intentId)))].sort().map((key) => {
        const matching = events.filter((event) => event.s2Confirmed.some((rule) => rule.intentId === key))
        return [key, { points: matching.length, win: matching.filter((event) => event.outcome === "win").length, loss: matching.filter((event) => event.outcome === "loss").length }]
      })),
    },
    signal3: { overall, byPlan, byOpponent },
    comparisonWithPrevious: {
      source: displayPath(PREVIOUS_SUMMARY),
      available: previous !== null,
      previous: previous === null ? null : {
        localOrScriptPoints: { count: previous.localOrScriptPoints.count },
        signal1a: { missedLethal: { count: previous.signal1a.missedLethal.count } },
        signal1b: { shadowed: { count: previous.signal1b.shadowed.count, byOutcome: previous.signal1b.shadowed.byOutcome } },
        signal2: {
          denominator: { count: previous.signal2.denominator.count },
          whenTrueUpperBound: { count: previous.signal2.whenTrueUpperBound.count, byOutcome: previous.signal2.whenTrueUpperBound.byOutcome },
        },
      },
      current: { strictMissed: part1.strictMissed, previewAnyMissed: part1.previewAnyMissed, signal1bUpper: part1.signal1bUpper, signal1bConfirmed: part1.signal1bConfirmed, signal2Upper: part1.signal2Upper, signal2Confirmed: part1.signal2Confirmed },
      note: "Different fixed cohort; compare measurement levels and within-cohort rates, not raw count deltas as one population.",
    },
    routeDecision: decision,
    evidenceBoundaries: [
      "Fixed five plans, three opponents, sixteen raw seeds, seat pairs, v4.0.0 only",
      "Part 1 outcomes use turnSolver-off games",
      "when evaluation uses reconstructed replay context; flag strata are separate",
      "candidate confirmation proves a VALID candidateMatchesSpec match, not action superiority",
      "no_certificate is not evidence of no lethal",
      "turnSolver is not identical to proposal 3 general lookahead arbitration",
      "L-to-W module categories are co-occurrences, not causal attribution",
    ],
  }
  const report = renderReport({ options, generatedAt, durationMs, pairs, events, part1, samples, overall, byPlan, byOpponent, previous, decision, flagCounts })
  await writeFile(join(options.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8")
  await writeFile(join(options.outDir, "REPORT.md"), report, "utf8")
  console.log(`[candidate-probe] wrote ${join(options.outDir, "summary.json")} and REPORT.md`)
  console.log(`[candidate-probe] pairs=${pairs.length} local=${events.filter(local).length} strictMissed=${part1.strictMissed.all.count} previewAnyMissed=${part1.previewAnyMissed.all.count} 1b=${part1.signal1bConfirmed.all.count}/${part1.signal1bUpper.all.count} 2=${part1.signal2Confirmed.all.count}/${part1.signal2Upper.all.count} delta=${signedPct(overall.deltaWinRate)}`)
}

await main()
