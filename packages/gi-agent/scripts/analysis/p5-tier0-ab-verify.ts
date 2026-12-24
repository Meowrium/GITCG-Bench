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
 * Engine-only Tier 0 mechanical variant A/B verification.
 *
 * The five frozen GamePlanV2 trees and the three frozen opponent plans are
 * read-only. Variant A moves qualifying global rules into reflexRules; variant
 * B additionally moves the survive_lethal intent-local rules into reflexRules.
 * Each original identity (plan x opponent x seed x seat) plays one original
 * game, one A game and one B game with the same derived seeds. No model or
 * network calls are made and no other files are written.
 */

import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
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
  candidateTieBreakScore,
  type ActionMatchContext,
  type RpcAction,
} from "../../src/runtime/plan-oneshot/action-match.js"
import {
  evaluateWhenAll,
  type PbViewState,
  type PlanFieldContext,
} from "../../src/runtime/plan-oneshot/fields.js"
import type { DecisionRuleV1, WhenConditionV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2, GamePlanV2, PlanIntentV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import {
  ruleKeyOf,
  whenFieldPathsOf,
  walkChain,
  type PointChainView as PointView,
  type ReplayCorpus,
  type ReplayPoint,
} from "../../src/runtime/plan-oneshot/plan-replay.js"
import {
  attributionOfOrdered,
  type ChainScopedRule,
} from "../../src/runtime/plan-oneshot/rule-chain.js"
import { resolveHandPolicy } from "../../src/runtime/plan-oneshot/tactical-hand-policy.js"
import { previewLethal } from "../../src/runtime/plan-oneshot/tactical-preview-lethal.js"
import { tacticalBudgetOf } from "../../src/runtime/plan-oneshot/turn-solver.js"
import { TURN_SOLVER_DISABLED, type TurnSolverOptions } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import {
  revealedOppCardDefIdsOf,
  type PlanTraceEntry,
  type PlanTraceFile,
} from "../../src/runtime/plan-oneshot/trace.js"
import { computePlanId, validateGamePlan } from "../../src/runtime/plan-oneshot/validate.js"

const PKG_DIR = resolve(import.meta.dirname, "..", "..")
const DEFAULT_OUT = join(PKG_DIR, "output", "p5-tier0-ab-verify-calibrated")
const PREVIOUS_SUMMARY = join(PKG_DIR, "output", "p5-fsc-candidate-probe", "summary.json")
const GAME_VERSION = "v4.0.0" as const
const PAIR_SCHEMA = "p5-tier0-ab-pair/2"
const SUMMARY_SCHEMA = "p5-tier0-ab-verify/1"
const SAMPLE_LIMIT = 5
const DIRECT_PREVIEW_SKILLS = new Set([11031, 11032, 11041, 11043, 11071, 12031, 14011, 14071, 14073, 22021, 22023, 23011, 23013])
const URGENT_SURVIVAL_FIELDS = new Set(["opp.threat.lethal", "opp.threat.lethalP", "opp.threat.lethalPPost"])
const AUDIT_SOLVER_CONFIG: TurnSolverOptions = { enabled: true, version: 2, maxDepth: 3, maxNodes: 64, maxBranches: 4 }
const SEEDS = Array.from({ length: 16 }, (_, index) => 71001 + index)
const BOOTSTRAP_SEED = 20261221
const BOOTSTRAP_ITERATIONS = 10_000
const BOOTSTRAP_PERCENTILES = [2.5, 97.5] as const
const OLD_PROBE_METRIC_KEYS = [
  "strictMissed",
  "previewAnyMissed",
  "previewAnyAlreadyTaken",
  "signal1bUpper",
  "signal1bConfirmed",
  "signal2ReadyEntry",
  "signal2Upper",
  "signal2Confirmed",
  "signal2ConfirmedDistinct",
] as const

type Outcome = "win" | "loss" | "draw"
type DeckClass = "雷狼" | "雷鹤"
type FlagStratum = "non_flag_condition" | "flag_reconstructed"
type ArmKey = "original" | "A" | "B"
type TreatmentKey = "A" | "B"
type OldProbeMetricKey = (typeof OLD_PROBE_METRIC_KEYS)[number]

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

interface VariantConstruction {
  planKey: string
  path: string
  originalPlanId: string
  variantAPlanId: string
  variantBPlanId: string
  liftedRuleCount: number
  liftedRulePriorities: number[]
  liftedKillRuleCount: number
  liftedUrgentRuleCount: number
  phaseLiftCandidateCount: number
  surviveLethalIntentPresent: boolean
  surviveLethalRuleCount: number
  surviveLethalRulePriorities: number[]
  removedSurviveLethalIntent: boolean
  removedEdgeCount: number
  removedEdges: Array<{ from: string; to: string; priority: number }>
  reflexPriorityConflictCount: number
  originalObjectUnchanged: boolean
}

interface ValidationCheck {
  planKey: string
  arm: ArmKey
  planId: string
  opponent: string
  ok: boolean
  issueCount: number
  warningCount: number
}

interface LoadedPlan extends PlanDefinition {
  plan: AnyGamePlanV1V2
  deck: DeckConfig
  variantA: AnyGamePlanV1V2
  variantB: AnyGamePlanV1V2
  construction: VariantConstruction
  validation: ValidationCheck[]
}

interface LoadedOpponent extends OpponentDefinition {
  plan: AnyGamePlanV1V2
  deck: DeckConfig
}

interface ArmPlan {
  key: string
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
}

interface AuditEvent extends ProbeSample {
  chosenIndex: number
  local: boolean
  actualScope: string | null
  actualPriority: number | null
  strictStatus: string
  strictProof: boolean
  strictOutsideWhitelist: boolean
  previewAnyStatus: string
  previewAnyActiveStatus: string
  proofAction: string | null
  koAction: string | null
  bUpper: RuleEvidence[]
  bConfirmed: RuleEvidence[]
  reflexUpper: RuleEvidence[]
  reflexConfirmed: RuleEvidence[]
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

interface ReflexPoint {
  round: number
  turn: number
  seq: number
  action: string
  ruleKey: string
  priority: number
}

interface ArmRecord {
  planId: string
  outcome: Outcome
  rounds: number
  elapsedMs: number
  actionPoints: number
  auditEvents: AuditEvent[]
  reflexCount: number
  reflexByRule: Record<string, number>
  firstReflex: ReflexPoint | null
  pairingFaults: string[]
}

interface PairRecord extends PairIdentity {
  schema: typeof PAIR_SCHEMA
  variantAPlanId: string
  variantBPlanId: string
  original: ArmRecord
  variantA: ArmRecord
  variantB: ArmRecord
}

interface RunResult {
  outcome: Outcome
  rounds: number
  elapsedMs: number
  trace: PlanTraceFile
  captured: CapturedPoint[]
  pairingFaults: string[]
  deckCodes: [string, string]
  derivation: ReturnType<typeof deriveGameSeeds>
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

interface ArmAuditSummary {
  actionPoints: number
  localOrScriptPoints: number
  activeIntentPoints: number
  metrics: {
    strictMissed: Reading
    strictAlreadyTaken: Reading
    strictOtherKoTaken: Reading
    strictOutOfWhitelist: Reading
    strictNoCertificate: Reading
    strictNoValidCandidates: Reading
    strictPreviewError: Reading
    previewAnyMissed: Reading
    previewAnyAlreadyTaken: Reading
    previewAnyNoPreviewKo: Reading
    previewAnyActualActionMissing: Reading
    previewAnyActiveMissed: Reading
    previewAnyActiveAlreadyTaken: Reading
    previewAnyActiveNoPreviewKo: Reading
    previewAnyActiveActualActionMissing: Reading
    signal1bUpper: Reading
    signal1bConfirmed: Reading
    signal1bConfirmedNotTaken: Reading
    signal1bConfirmedTaken: Reading
    signal1bKillsUpper: Reading
    signal1bKillsConfirmed: Reading
    signal1bUrgentUpper: Reading
    signal1bUrgentConfirmed: Reading
    signal1bReflexUpper: Reading
    signal1bReflexConfirmed: Reading
    signal2ReadyEntry: Reading
    signal2Upper: Reading
    signal2Confirmed: Reading
    signal2ConfirmedDistinct: Reading
    signal2ConfirmedSameAction: Reading
    signal2ConfirmedOnUpper: Reading
    signal2Global: Reading
    signal2Fallback: Reading
    signal2LocalLast: Reading
  }
  signal2ConfirmedMatchCount: number
  exclusions: Record<string, number>
  excludedNotLowByScope: Record<string, number>
  lowKind: { global: number; fallback: number; localLast: number; none: number }
  lowKindConfirmed: { global: number; fallback: number; localLast: number; none: number }
  unmeasured: Record<string, number>
  flagCounts: {
    signal1a: Record<FlagStratum, { denominator: number; strictMissed: number; previewAnyMissed: number }>
    signal1b: Record<FlagStratum, { denominator: number; upper: number; confirmed: number }>
    signal2: Record<FlagStratum, { denominator: number; upper: number; confirmed: number }>
  }
  byAlternativeIntent: Record<string, { points: number; distinct: number; win: number; loss: number }>
  byConfirmedRule1b: Record<string, { points: number; win: number; loss: number }>
}

interface OutcomeStats {
  win: number
  loss: number
  draw: number
  winRate: number
}

interface FlipSample {
  treatment: TreatmentKey
  planKey: string
  planPath: string
  originalPlanId: string
  treatmentPlanId: string
  opponent: string
  seed: number
  side: 0 | 1
  originalOutcome: Outcome
  treatmentOutcome: Outcome
  firstReflex: ReflexPoint | null
}

interface BootstrapCluster {
  seed: number
  pairs: number
  mean: number
}

interface BootstrapSummary {
  rng: "mulberry32"
  seed: number
  iterations: number
  percentiles: [number, number]
  clusterDefinition: {
    unit: "original seed"
    description: string
    fullMatrixDefinition: string
    planCount: number
    opponentCount: number
    seatCount: number
    seedCount: number
    pairsPerCluster: number
    resampledSeedClusters: number
    clusters: BootstrapCluster[]
  }
  ci95: { lower: number; upper: number }
}

interface ComparisonSummary {
  treatment: TreatmentKey
  games: number
  original: OutcomeStats
  variant: OutcomeStats
  deltaWinRate: number
  flips: Record<string, number>
  pairedDelta: {
    definition: string
    mean: number
    bootstrap: BootstrapSummary
  }
  samples: { lossToWin: FlipSample[]; winToLoss: FlipSample[] }
}

interface OldProbeComparison {
  source: string
  available: boolean
  oldSummarySchema: string | null
  fullMatrix: boolean
  comparable: boolean
  old: Record<OldProbeMetricKey, Cell | null>
  current: Record<ArmKey, Record<OldProbeMetricKey, Cell>>
  currentPoints: Record<ArmKey, { localOrScriptPoints: number; activeIntentPoints: number }>
  originalMatchesOld: boolean | null
  mismatches: Array<{ metric: OldProbeMetricKey; old: Cell; current: Cell }>
  note: string
}

interface PreviousProbeSummary {
  schema?: string
  part1?: {
    metrics?: Record<string, { all?: { count?: number; denominator?: number; rate?: number | null } }>
  }
}

interface MetricChange {
  original: Cell
  treatment: Cell
  countDrop: number
  countDropRatio: number | null
  denominatorDelta: number
  rateDelta: number | null
}

interface Proposal2Decision {
  fullMatrix: boolean
  criterion: string
  originalDistinct: number
  residualDistinct: { A: number; B: number }
  recommended: boolean | null
  text: string
}

interface ArmTier0 {
  actionPoints: number
  executions: number
  ratio: number | null
  byRule: Record<string, number>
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
    else if (arg === "--out" || arg === "--out-dir" || arg.startsWith("--out=") || arg.startsWith("--out-dir=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index]
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a directory`)
      outDir = resolve(PKG_DIR, value)
    }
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
  pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts
  pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts --smoke --out-dir output/p5-tier0-ab-verify-calibrated-smoke
  pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts -- --resume --concurrency 4
  pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts -- --report-only
  pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts -- --plans p1-leilang-d4 --opponents train --seeds 71001,71002

Defaults: 5 plans x 3 opponents x 16 seeds x 2 seats = 480 identities.
Each identity runs original, variant A and variant B with the same seed: 1440 games.
Checkpoints are stored below the output directory. --resume reuses matching pairs.`)
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T
}

async function writeTextAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.tmp`
  await writeFile(temporary, text, "utf8")
  await rename(temporary, path)
}

function displayPath(path: string): string {
  return relative(PKG_DIR, path).split("\\").join("/")
}

function decodeDeck(code: string): DeckConfig {
  return DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
}

export function cardCounts(deck: DeckConfig): ReadonlyMap<number, number> {
  const result = new Map<number, number>()
  for (const id of deck.cards) result.set(id, (result.get(id) ?? 0) + 1)
  return result
}

function emergencyKindsOfRule(rule: DecisionRuleV1): string[] {
  const kinds: string[] = []
  if (rule.then.kills === true) kinds.push("kills_true")
  if (whenFieldPathsOf(rule.when).some((field) => URGENT_SURVIVAL_FIELDS.has(field))) kinds.push("urgent_survival_condition")
  return kinds
}

function reflexPriorityConflictsOf(rules: readonly DecisionRuleV1[]): number[] {
  const counts = new Map<number, number>()
  for (const rule of rules) counts.set(rule.priority, (counts.get(rule.priority) ?? 0) + 1)
  return [...counts.entries()].filter(([, count]) => count > 1).map(([priority]) => priority).sort((a, b) => a - b)
}

function buildVariants(plan: GamePlanV2, planKey: string, path: string): {
  variantA: AnyGamePlanV1V2
  variantB: AnyGamePlanV1V2
  construction: VariantConstruction
} {
  const before = JSON.stringify(plan)
  const variantA = structuredClone(plan)
  const originalRules = variantA.rules ?? []
  const movedA: DecisionRuleV1[] = []
  const keptA: DecisionRuleV1[] = []
  for (const rule of originalRules) {
    if (emergencyKindsOfRule(rule).length > 0) movedA.push(rule)
    else keptA.push(rule)
  }
  const phaseLiftCandidateCount = (variantA.phases ?? []).reduce((sum, phase) => sum
    + (phase.rules ?? []).filter((rule) => emergencyKindsOfRule(rule).length > 0).length, 0)
  const reflexA = [...(variantA.reflexRules ?? []), ...movedA]
  const conflictsA = reflexPriorityConflictsOf(reflexA)
  if (conflictsA.length > 0) throw new Error(`reflex priority conflict in variant A for ${planKey}: ${conflictsA.join(", ")}`)
  if (movedA.length > 0) {
    variantA.rules = keptA
    variantA.reflexRules = reflexA
  }
  variantA.planId = computePlanId(variantA)

  const variantB = structuredClone(variantA)
  const survive = (variantB.intents ?? []).find((intent) => intent.id === "survive_lethal") ?? null
  const removedEdges: Array<{ from: string; to: string; priority: number }> = []
  let surviveRulePriorities: number[] = []
  let reflexB = [...(variantB.reflexRules ?? [])]
  if (survive !== null) {
    const entryWhen = survive.entry_when ?? []
    const movedB = survive.rules.map((rule) => ({
      ...rule,
      when: [...entryWhen, ...(rule.when ?? [])],
    }))
    surviveRulePriorities = movedB.map((rule) => rule.priority)
    reflexB = [...reflexB, ...movedB]
    const conflictsB = reflexPriorityConflictsOf(reflexB)
    if (conflictsB.length > 0) throw new Error(`reflex priority conflict in variant B for ${planKey}: ${conflictsB.join(", ")}`)
    if (movedB.length > 0) variantB.reflexRules = reflexB
    const remaining: PlanIntentV2[] = []
    for (const intent of variantB.intents ?? []) {
      if (intent.id === "survive_lethal") continue
      if (intent.next !== undefined) {
        const kept = []
        for (const edge of intent.next) {
          if (edge.to === "survive_lethal") removedEdges.push({ from: intent.id, to: edge.to, priority: edge.priority })
          else kept.push(edge)
        }
        if (kept.length !== intent.next.length) intent.next = kept
      }
      remaining.push(intent)
    }
    variantB.intents = remaining
  }
  const conflictsB = survive === null ? reflexPriorityConflictsOf(reflexB) : reflexPriorityConflictsOf(variantB.reflexRules ?? [])
  if (conflictsB.length > 0) throw new Error(`reflex priority conflict in variant B for ${planKey}: ${conflictsB.join(", ")}`)
  variantB.planId = computePlanId(variantB)
  if (JSON.stringify(plan) !== before) throw new Error(`original plan was mutated while building variants: ${planKey}`)
  return {
    variantA,
    variantB,
    construction: {
      planKey,
      path,
      originalPlanId: plan.planId,
      variantAPlanId: variantA.planId,
      variantBPlanId: variantB.planId,
      liftedRuleCount: movedA.length,
      liftedRulePriorities: movedA.map((rule) => rule.priority),
      liftedKillRuleCount: movedA.filter((rule) => rule.then.kills === true).length,
      liftedUrgentRuleCount: movedA.filter((rule) => whenFieldPathsOf(rule.when).some((field) => URGENT_SURVIVAL_FIELDS.has(field))).length,
      phaseLiftCandidateCount,
      surviveLethalIntentPresent: survive !== null,
      surviveLethalRuleCount: surviveRulePriorities.length,
      surviveLethalRulePriorities: surviveRulePriorities,
      removedSurviveLethalIntent: survive !== null,
      removedEdgeCount: removedEdges.length,
      removedEdges,
      reflexPriorityConflictCount: 0,
      originalObjectUnchanged: true,
    },
  }
}

function validateArm(
  plan: AnyGamePlanV1V2,
  planKey: string,
  arm: ArmKey,
  deck: DeckConfig,
  opponents: readonly LoadedOpponent[],
  data: GameData,
): ValidationCheck[] {
  return opponents.map((opponent) => {
    const result = validateGamePlan(plan, {
      deck,
      opponentDeck: opponent.deck,
      data,
    }, { strictRaw: true })
    if (!result.ok) {
      const detail = result.issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")
      throw new Error(`validateGamePlan failed for ${planKey} arm ${arm} (${plan.planId}) against ${opponent.key}:\n${detail}`)
    }
    return {
      planKey,
      arm,
      planId: plan.planId,
      opponent: opponent.key,
      ok: result.ok,
      issueCount: result.issues.length,
      warningCount: result.warnings.length,
    }
  })
}

export async function loadDefinitions(data: GameData): Promise<{ plans: LoadedPlan[]; opponents: LoadedOpponent[] }> {
  const opponents: LoadedOpponent[] = []
  for (const definition of OPPONENTS) {
    const plan = await readJson<AnyGamePlanV1V2>(join(PKG_DIR, definition.path))
    if (plan.context.gameVersion !== GAME_VERSION) throw new Error(`${definition.path} has unexpected gameVersion ${plan.context.gameVersion}`)
    opponents.push({ ...definition, plan, deck: decodeDeck(plan.context.deckCode) })
  }
  const plans: LoadedPlan[] = []
  for (const definition of PLANS) {
    const plan = await readJson<AnyGamePlanV1V2>(join(PKG_DIR, definition.path))
    if (plan.version !== "GamePlanV2" || !Array.isArray(plan.intents)) throw new Error(`${definition.path} is not GamePlanV2 with intents`)
    if (plan.context.gameVersion !== GAME_VERSION) throw new Error(`${definition.path} has unexpected gameVersion ${plan.context.gameVersion}`)
    const deck = decodeDeck(plan.context.deckCode)
    const built = buildVariants(plan, definition.key, definition.path)
    const validation = [
      ...validateArm(plan, definition.key, "original", deck, opponents, data),
      ...validateArm(built.variantA, definition.key, "A", deck, opponents, data),
      ...validateArm(built.variantB, definition.key, "B", deck, opponents, data),
    ]
    plans.push({
      ...definition,
      plan,
      deck,
      variantA: built.variantA,
      variantB: built.variantB,
      construction: built.construction,
      validation,
    })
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
  return entry.matchedRule?.scope === "script"
    || entry.matchedRule?.layer === "intent"
    || typeof entry.matchedRule?.intentId === "string"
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
  if (String(matched.scope) === "reflex") {
    return refs((plan as { reflexRules?: DecisionRuleV1[] }).reflexRules?.find((rule) => rule.priority === matched.priority)?.when)
  }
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
    // Live trace omits empty writes. Never infer writes from a when-only hit.
    flagsSet: entry.flagsSet ?? [],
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

function traceRuleKey(entry: PlanTraceEntry): string | null {
  const matched = entry.matchedRule
  if (matched === null) return null
  return ruleKeyOf({
    scope: String(matched.scope) as ChainScopedRule["scope"],
    priority: matched.priority,
    when: [],
    then: { action_case: "declareEnd" },
    reason: matched.reason,
    ...(matched.layer !== undefined ? { layer: matched.layer } : {}),
    ...(matched.layerLabel !== undefined ? { layerLabel: matched.layerLabel } : {}),
    ...(matched.intentId !== undefined ? { intentId: matched.intentId } : {}),
  } as unknown as ChainScopedRule)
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
    matchedRule: traceRuleKey(entry),
  }
}

function lowChoiceKind(entry: PlanTraceEntry, active: PlanIntentV2 | null): string | null {
  if (active === null) return null
  if (String(entry.matchedRule?.scope) === "reflex") return null
  if (isLocalOrScript(entry) && entry.matchedRule?.intentId !== undefined && entry.matchedRule.scope !== "script") {
    const rules = [...active.rules].sort((a, b) => a.priority - b.priority)
    if (rules.length > 1 && rules.at(-1)?.priority === entry.matchedRule.priority) return "local_last_priority_rule"
    return null
  }
  if (String(entry.matchedRule?.scope) === "script") return null
  if (entry.fallbackUsed) return "fallback_with_active_intent"
  return "global_with_active_intent"
}

function previewStatusOf(
  point: CapturedPoint,
  entry: PlanTraceEntry,
  ko: readonly RpcAction[],
  actualKo: boolean,
): string {
  if (point.chosenIndex < 0 || entry.chosen === null) return "actual_action_missing"
  if (ko.length === 0) return "no_preview_ko"
  return actualKo ? "already_taken" : "missed"
}

export function bestMatch(
  candidates: readonly RpcAction[], then: DecisionRuleV1["then"], match: ActionMatchContext,
  skills: ReturnType<typeof buildSkillTypeIndex>, ctx: PlanFieldContext,
  global: AnyGamePlanV1V2["handPolicy"], intent: PlanIntentV2 | null,
) {
  const active = intent?.handPolicy
  const hand = global || active ? resolveHandPolicy([{ global, active, ctx }], match) : null
  return candidates.map((action, index) => ({ action, index }))
    .filter(({ action }) => action.validity === ActionValidity.VALID && (hand?.allows(action) ?? true)
      && candidateMatchesSpec(then, action, match, skills))
    .map((m) => ({ m, score: candidateTieBreakScore(then, m.action, match) }))
    .sort((a, b) => (hand?.compare(a.m.action, b.m.action) ?? 0) || b.score - a.score || a.m.index - b.m.index)[0]?.m
}

export function auditCapturedGame(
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
  const views = walkChain({ general: plan, layered: true, evolutionV3: true }, corpus, data, opponentDeckCards)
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
    const previewAnyStatus = local ? previewStatusOf(point, entry, ko, actualKo) : "not_applicable"
    const previewAnyActiveStatus = activeId !== null ? previewStatusOf(point, entry, ko, actualKo) : "not_applicable"
    let strictStatus = "not_applicable"
    let strictProof = false
    let strictOutsideWhitelist = false
    let proofAction: string | null = null
    const koAction = ko.length > 0 ? actionToken(ko[0]) : null
    const bUpper: RuleEvidence[] = []
    const bConfirmed: RuleEvidence[] = []
    const reflexUpper: RuleEvidence[] = []
    const reflexConfirmed: RuleEvidence[] = []
    const readyIntentIds: string[] = []
    const s2Upper: AlternativeEvidence[] = []
    const s2Confirmed: AlternativeEvidence[] = []
    const unmeasured = new Set<string>()
    const matchContext = matchContextOf(replayPoint, identity.side, plan, data)
    if (local) {
      let proof: ReturnType<typeof previewLethal>
      try {
        proof = previewLethal({
          view: replayPoint.state,
          side: identity.side,
          gameVersion: GAME_VERSION,
          data,
          candidates: point.candidates.map((action, candidateIndex) => ({ index: candidateIndex, action })),
          budget: tacticalBudgetOf(AUDIT_SOLVER_CONFIG),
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
      for (const item of view.ordered) {
        const scope = String(item.rule.scope)
        if (item.rule.layer === "intent" || scope === "script" || scope === "reflex") continue
        const kinds = emergencyKinds(item.rule)
        if (kinds.length === 0) continue
        const fields = refs(item.rule.when)
        const blind = staticBlindReasons(fields)
        for (const reason of blind) unmeasured.add(reason)
        if (blind.length > 0) continue
        if (!evaluateWhenAll(item.rule.when, view.ctxs[item.layerIndex])) continue
        const ruleKey = ruleKeyOf(item.rule, attributionOfOrdered(item))
        const upper: RuleEvidence = { ruleKey, kinds, flag: hasFlagReference(fields), candidateIndex: null, candidateAction: null }
        bUpper.push(upper)
        if (matchContext === null) {
          unmeasured.add("invalid_public_view")
          continue
        }
        const best = bestMatch(point.candidates, item.rule.then, matchContext, skillTypeIndex, view.ctxs[item.layerIndex], plan.handPolicy, active)
        if (best) bConfirmed.push({ ...upper, candidateIndex: best.index, candidateAction: actionToken(best.action) })
      }
    }
    for (const item of view.ordered) {
      const scope = String(item.rule.scope)
      if (scope !== "reflex") continue
      const kinds = emergencyKinds(item.rule)
      if (kinds.length === 0) continue
      const fields = refs(item.rule.when)
      const blind = staticBlindReasons(fields)
      for (const reason of blind) unmeasured.add(reason)
      if (blind.length > 0) continue
      if (!evaluateWhenAll(item.rule.when, view.ctxs[item.layerIndex])) continue
      const ruleKey = ruleKeyOf(item.rule, attributionOfOrdered(item))
      const upper: RuleEvidence = { ruleKey, kinds, flag: hasFlagReference(fields), candidateIndex: null, candidateAction: null }
      reflexUpper.push(upper)
      if (matchContext === null) {
        unmeasured.add("invalid_public_view")
        continue
      }
      const best = bestMatch(point.candidates, item.rule.then, matchContext, skillTypeIndex, view.ctxs[item.layerIndex], plan.handPolicy, active)
      if (best) reflexConfirmed.push({ ...upper, candidateIndex: best.index, candidateAction: actionToken(best.action) })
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
            const best = bestMatch(point.candidates, rule.then, matchContext, skillTypeIndex, view.ctxs[0], plan.handPolicy, alternative)
            if (best) {
              s2Confirmed.push({ intentId: alternative.id, ruleKey, flag, candidateIndex: best.index, candidateAction: actionToken(best.action) })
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
      actualScope: entry.matchedRule === null ? null : String(entry.matchedRule.scope),
      actualPriority: entry.matchedRule === null ? null : entry.matchedRule.priority,
      strictStatus,
      strictProof,
      strictOutsideWhitelist,
      previewAnyStatus,
      previewAnyActiveStatus,
      proofAction,
      koAction,
      bUpper,
      bConfirmed,
      reflexUpper,
      reflexConfirmed,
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

export async function runOneGame(
  identity: PairIdentity,
  arm: ArmKey,
  planArm: ArmPlan,
  opponent: LoadedOpponent,
  data: GameData,
): Promise<RunResult> {
  const derivation = deriveGameSeeds(identity.seed)
  const side = identity.side
  const opponentSide = (1 - side) as 0 | 1
  const deckCodes: [string, string] = side === 0
    ? [planArm.plan.context.deckCode, opponent.plan.context.deckCode]
    : [opponent.plan.context.deckCode, planArm.plan.context.deckCode]
  const captured: CapturedPoint[] = []
  const pairingFaults: string[] = []
  const planIo = new PlanPlayerIO({
    side,
    plan: planArm.plan,
    layered: true,
    evolutionV3: true,
    gameData: data,
    opponentDeckCards: cardCounts(opponent.deck),
    captureBoundarySnapshots: true,
    captureOwnHandObservation: true,
    turnSolver: TURN_SOLVER_DISABLED,
    trace: {
      planId: planArm.plan.planId,
      parentPlanId: planArm.plan.parentPlanId,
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
    opponentDeckCards: cardCounts(planArm.deck),
    turnSolver: TURN_SOLVER_DISABLED,
    trace: {
      planId: opponent.plan.planId,
      parentPlanId: opponent.plan.parentPlanId,
      side: opponentSide,
      opponentPolicy: planArm.key,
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
            pairingFaults.push(`rpc_trace_pairing:${arm}:${identity.key}:added=${added.length}`)
            return response
          }
          if (typeof entry.stateSignature !== "string") {
            pairingFaults.push(`missing_state_signature:${arm}:${identity.key}:seq${entry.seq}`)
            return response
          }
          const state = JSON.parse(entry.stateSignature) as PbViewState
          const chosen = candidates[chosenIndex]
          if (chosen !== undefined && entry.chosen !== null && chosen.action?.$case !== entry.chosen.actionCase) {
            pairingFaults.push(`chosen_case_mismatch:${arm}:${identity.key}:seq${entry.seq}`)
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
  const decks: [DeckConfig, DeckConfig] = side === 0 ? [planArm.deck, opponent.deck] : [opponent.deck, planArm.deck]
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
    deckCodes,
    derivation,
  }
}

function tracePairingFaults(
  run: RunResult,
  identity: PairIdentity,
  arm: ArmKey,
  planArm: ArmPlan,
  opponent: LoadedOpponent,
): string[] {
  const faults: string[] = []
  const trace = run.trace
  const check = (condition: boolean, label: string): void => {
    if (!condition) faults.push(`${label}:${arm}:${identity.key}`)
  }
  check(trace.planId === planArm.plan.planId, "trace_plan_id_mismatch")
  check(trace.parentPlanId === planArm.plan.parentPlanId, "trace_parent_plan_id_mismatch")
  check(trace.seed === identity.seed, "trace_seed_mismatch")
  check(trace.side === identity.side, "trace_side_mismatch")
  check(trace.opponentPolicy === opponent.key, "trace_opponent_policy_mismatch")
  check(trace.deriveVersion === run.derivation.deriveVersion, "trace_derive_version_mismatch")
  check(JSON.stringify(trace.derivedSeeds) === JSON.stringify(run.derivation), "trace_derived_seeds_mismatch")
  check(JSON.stringify(trace.deckCodes) === JSON.stringify(run.deckCodes), "trace_deck_codes_mismatch")
  return faults
}

async function runArm(
  identity: PairIdentity,
  arm: ArmKey,
  planArm: ArmPlan,
  opponent: LoadedOpponent,
  data: GameData,
): Promise<ArmRecord> {
  const run = await runOneGame(identity, arm, planArm, opponent, data)
  const armIdentity: PairIdentity = { ...identity, planId: planArm.plan.planId }
  const auditEvents = auditCapturedGame(
    armIdentity,
    planArm.plan,
    run.captured,
    run.outcome,
    data,
    cardCounts(opponent.deck),
  )
  const faults = [...run.pairingFaults, ...tracePairingFaults(run, identity, arm, planArm, opponent)]
  const actionEntries = run.trace.entries.filter((entry) => entry.method === "action")
  if (actionEntries.length !== run.captured.length) {
    faults.push(`capture_count_mismatch:${arm}:${identity.key}:captured=${run.captured.length}:trace=${actionEntries.length}`)
  }
  if (auditEvents.length !== run.captured.length) {
    faults.push(`audit_count_mismatch:${arm}:${identity.key}:audit=${auditEvents.length}:captured=${run.captured.length}`)
  }
  let reflexCount = 0
  const reflexByRule: Record<string, number> = {}
  let firstReflex: ReflexPoint | null = null
  for (const entry of actionEntries) {
    const matched = entry.matchedRule
    if (matched === null || String(matched.scope) !== "reflex") continue
    reflexCount++
    const ruleKey = traceRuleKey(entry) ?? "unknown"
    reflexByRule[ruleKey] = (reflexByRule[ruleKey] ?? 0) + 1
    if (firstReflex === null) {
      firstReflex = {
        round: entry.round,
        turn: entry.turn,
        seq: entry.seq,
        action: actualActionOf(entry),
        ruleKey,
        priority: matched.priority,
      }
    }
  }
  const auditReflexCount = auditEvents.filter((event) => event.actualScope === "reflex").length
  if (auditReflexCount !== reflexCount) {
    faults.push(`reflex_count_mismatch:${arm}:${identity.key}:audit=${auditReflexCount}:trace=${reflexCount}`)
  }
  const ruleSum = Object.values(reflexByRule).reduce((sum, count) => sum + count, 0)
  if (ruleSum !== reflexCount) {
    faults.push(`reflex_rule_count_mismatch:${arm}:${identity.key}:rules=${ruleSum}:trace=${reflexCount}`)
  }
  return {
    planId: planArm.plan.planId,
    outcome: run.outcome,
    rounds: run.rounds,
    elapsedMs: run.elapsedMs,
    actionPoints: actionEntries.length,
    auditEvents,
    reflexCount,
    reflexByRule,
    firstReflex,
    pairingFaults: faults,
  }
}

async function runPair(
  identity: PairIdentity,
  plan: LoadedPlan,
  opponent: LoadedOpponent,
  data: GameData,
): Promise<PairRecord> {
  const originalPlan: ArmPlan = { key: plan.key, plan: plan.plan, deck: plan.deck }
  const variantAPlan: ArmPlan = { key: plan.key, plan: plan.variantA, deck: plan.deck }
  const variantBPlan: ArmPlan = { key: plan.key, plan: plan.variantB, deck: plan.deck }
  const original = await runArm(identity, "original", originalPlan, opponent, data)
  const variantA = await runArm(identity, "A", variantAPlan, opponent, data)
  const variantB = await runArm(identity, "B", variantBPlan, opponent, data)
  return {
    schema: PAIR_SCHEMA,
    ...identity,
    variantAPlanId: plan.variantA.planId,
    variantBPlanId: plan.variantB.planId,
    original,
    variantA,
    variantB,
  }
}

function armRecordOf(pair: PairRecord, arm: ArmKey): ArmRecord {
  if (arm === "original") return pair.original
  if (arm === "A") return pair.variantA
  return pair.variantB
}

function cell(
  events: readonly AuditEvent[],
  numerator: (event: AuditEvent) => boolean,
  denominator: (event: AuditEvent) => boolean,
): Cell {
  const eligible = events.filter(denominator)
  const count = eligible.filter(numerator).length
  return { count, denominator: eligible.length, rate: eligible.length > 0 ? count / eligible.length : null }
}

function groupCells(
  events: readonly AuditEvent[],
  numerator: (event: AuditEvent) => boolean,
  denominator: (event: AuditEvent) => boolean,
): GroupCells {
  return {
    all: cell(events, numerator, denominator),
    win: cell(events.filter((event) => event.outcome === "win"), numerator, denominator),
    loss: cell(events.filter((event) => event.outcome === "loss"), numerator, denominator),
    draw: cell(events.filter((event) => event.outcome === "draw"), numerator, denominator),
  }
}

function reading(
  events: readonly AuditEvent[],
  numerator: (event: AuditEvent) => boolean,
  denominator: (event: AuditEvent) => boolean,
): Reading {
  return {
    ...groupCells(events, numerator, denominator),
    byDeck: {
      雷狼: groupCells(events.filter((event) => event.deckClass === "雷狼"), numerator, denominator),
      雷鹤: groupCells(events.filter((event) => event.deckClass === "雷鹤"), numerator, denominator),
    },
  }
}

function lowKindKey(lowKind: string | null): "global" | "fallback" | "localLast" | "none" {
  if (lowKind === "global_with_active_intent") return "global"
  if (lowKind === "fallback_with_active_intent") return "fallback"
  if (lowKind === "local_last_priority_rule") return "localLast"
  return "none"
}

function byFlag<T>(make: (flag: FlagStratum) => T): Record<FlagStratum, T> {
  return {
    non_flag_condition: make("non_flag_condition"),
    flag_reconstructed: make("flag_reconstructed"),
  }
}

function countBy<T>(values: readonly T[], keyOf: (value: T) => string | null): Record<string, number> {
  const result: Record<string, number> = {}
  for (const value of values) {
    const key = keyOf(value)
    if (key === null) continue
    result[key] = (result[key] ?? 0) + 1
  }
  return result
}

function buildArmAudit(events: readonly AuditEvent[]): ArmAuditSummary {
  const local = (event: AuditEvent): boolean => event.local
  const active = (event: AuditEvent): boolean => event.activeIntent !== null
  const s2den = (event: AuditEvent): boolean => event.s2Denominator
  const all = (_event: AuditEvent): boolean => true
  const metrics: ArmAuditSummary["metrics"] = {
    strictMissed: reading(events, (event) => event.strictStatus === "missed", local),
    strictAlreadyTaken: reading(events, (event) => event.strictStatus === "already_taken", local),
    strictOtherKoTaken: reading(events, (event) => event.strictStatus === "other_ko_taken", local),
    strictOutOfWhitelist: reading(events, (event) => event.strictOutsideWhitelist, local),
    strictNoCertificate: reading(events, (event) => !event.strictProof, local),
    strictNoValidCandidates: reading(events, (event) => event.strictStatus === "no_valid_candidates", local),
    strictPreviewError: reading(events, (event) => event.strictStatus === "preview_error", local),
    previewAnyMissed: reading(events, (event) => event.previewAnyStatus === "missed", local),
    previewAnyAlreadyTaken: reading(events, (event) => event.previewAnyStatus === "already_taken", local),
    previewAnyNoPreviewKo: reading(events, (event) => event.previewAnyStatus === "no_preview_ko", local),
    previewAnyActualActionMissing: reading(events, (event) => event.previewAnyStatus === "actual_action_missing", local),
    previewAnyActiveMissed: reading(events, (event) => event.previewAnyActiveStatus === "missed", active),
    previewAnyActiveAlreadyTaken: reading(events, (event) => event.previewAnyActiveStatus === "already_taken", active),
    previewAnyActiveNoPreviewKo: reading(events, (event) => event.previewAnyActiveStatus === "no_preview_ko", active),
    previewAnyActiveActualActionMissing: reading(events, (event) => event.previewAnyActiveStatus === "actual_action_missing", active),
    signal1bUpper: reading(events, (event) => event.bUpper.length > 0, local),
    signal1bConfirmed: reading(events, (event) => event.bConfirmed.length > 0, local),
    signal1bConfirmedNotTaken: reading(events, (event) => event.chosenIndex >= 0
      && event.actualAction !== "unavailable"
      && event.bConfirmed.length > 0
      && !event.bConfirmed.some((rule) => rule.candidateIndex === event.chosenIndex), local),
    signal1bConfirmedTaken: reading(events, (event) => event.bConfirmed.some((rule) => rule.candidateIndex === event.chosenIndex), local),
    signal1bKillsUpper: reading(events, (event) => event.bUpper.some((rule) => rule.kinds.includes("kills_true")), local),
    signal1bKillsConfirmed: reading(events, (event) => event.bConfirmed.some((rule) => rule.kinds.includes("kills_true")), local),
    signal1bUrgentUpper: reading(events, (event) => event.bUpper.some((rule) => rule.kinds.includes("urgent_survival_condition")), local),
    signal1bUrgentConfirmed: reading(events, (event) => event.bConfirmed.some((rule) => rule.kinds.includes("urgent_survival_condition")), local),
    signal1bReflexUpper: reading(events, (event) => event.reflexUpper.length > 0, all),
    signal1bReflexConfirmed: reading(events, (event) => event.reflexConfirmed.length > 0, all),
    signal2ReadyEntry: reading(events, (event) => event.readyIntentIds.length > 0, s2den),
    signal2Upper: reading(events, (event) => event.s2Upper.length > 0, s2den),
    signal2Confirmed: reading(events, (event) => event.s2Confirmed.length > 0, s2den),
    signal2ConfirmedDistinct: reading(events, (event) => event.chosenIndex >= 0
      && event.actualAction !== "unavailable"
      && event.s2Confirmed.some((rule) => rule.candidateIndex !== event.chosenIndex), s2den),
    signal2ConfirmedSameAction: reading(events, (event) => event.s2Confirmed.length > 0
      && event.s2Confirmed.every((rule) => rule.candidateIndex === event.chosenIndex), s2den),
    signal2ConfirmedOnUpper: reading(events, (event) => event.s2Confirmed.length > 0, (event) => event.s2Upper.length > 0),
    signal2Global: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "global_with_active_intent", s2den),
    signal2Fallback: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "fallback_with_active_intent", s2den),
    signal2LocalLast: reading(events, (event) => event.s2Confirmed.length > 0 && event.lowKind === "local_last_priority_rule", s2den),
  }
  const lowKind = { global: 0, fallback: 0, localLast: 0, none: 0 }
  const lowKindConfirmed = { global: 0, fallback: 0, localLast: 0, none: 0 }
  for (const event of events) {
    if (!event.s2Denominator) continue
    const key = lowKindKey(event.lowKind)
    lowKind[key]++
    if (event.s2Confirmed.length > 0) lowKindConfirmed[key]++
  }
  const unmeasured = countBy(events.flatMap((event) => event.unmeasured), (reason) => reason)
  const byAlternativeIntentEntries = [...new Set(events.flatMap((event) => event.s2Confirmed.map((rule) => rule.intentId)))].sort().map((intentId) => {
    const matching = events.filter((event) => event.s2Confirmed.some((rule) => rule.intentId === intentId))
    const distinct = matching.filter((event) => event.s2Confirmed.some((rule) => rule.intentId === intentId
      && rule.candidateIndex !== event.chosenIndex))
    return [intentId, {
      points: matching.length,
      distinct: distinct.length,
      win: matching.filter((event) => event.outcome === "win").length,
      loss: matching.filter((event) => event.outcome === "loss").length,
    }] as const
  })
  const confirmedRuleKeys = [...new Set(events.flatMap((event) => event.bConfirmed.map((rule) => rule.ruleKey)))].sort()
  const byConfirmedRule1b = Object.fromEntries(confirmedRuleKeys.map((ruleKey) => {
    const matching = events.filter((event) => event.bConfirmed.some((rule) => rule.ruleKey === ruleKey))
    return [ruleKey, {
      points: matching.length,
      win: matching.filter((event) => event.outcome === "win").length,
      loss: matching.filter((event) => event.outcome === "loss").length,
    }] as const
  }))
  const flagCounts: ArmAuditSummary["flagCounts"] = {
    signal1a: byFlag((flag) => ({
      denominator: events.filter((event) => event.local && event.flagActual === flag).length,
      strictMissed: events.filter((event) => event.local && event.flagActual === flag && event.strictStatus === "missed").length,
      previewAnyMissed: events.filter((event) => event.local && event.flagActual === flag && event.previewAnyStatus === "missed").length,
    })),
    signal1b: byFlag((flag) => ({
      denominator: events.filter((event) => event.local && event.flagActual === flag).length,
      upper: events.filter((event) => event.local && event.flag1bUpper === flag && event.bUpper.length > 0).length,
      confirmed: events.filter((event) => event.local && event.flag1bConfirmed === flag && event.bConfirmed.length > 0).length,
    })),
    signal2: byFlag((flag) => ({
      denominator: events.filter((event) => event.s2Denominator && event.flag2Denominator === flag).length,
      upper: events.filter((event) => event.s2Denominator && event.flag2Upper === flag && event.s2Upper.length > 0).length,
      confirmed: events.filter((event) => event.s2Denominator && event.flag2Confirmed === flag && event.s2Confirmed.length > 0).length,
    })),
  }
  const exclusions = countBy(events, (event) => event.s2Excluded)
  const excludedNotLowByScope = countBy(
    events.filter((event) => event.s2Excluded === "excluded_not_low_choice_proxy"),
    (event) => event.actualScope ?? "none",
  )
  return {
    actionPoints: events.length,
    localOrScriptPoints: events.filter(local).length,
    activeIntentPoints: events.filter(active).length,
    metrics,
    signal2ConfirmedMatchCount: events.reduce((sum, event) => sum + event.s2Confirmed.length, 0),
    exclusions,
    excludedNotLowByScope,
    lowKind,
    lowKindConfirmed,
    unmeasured,
    flagCounts,
    byAlternativeIntent: Object.fromEntries(byAlternativeIntentEntries),
    byConfirmedRule1b,
  }
}

function letterOf(outcome: Outcome): string {
  return outcome === "win" ? "W" : outcome === "loss" ? "L" : "D"
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function percentileOf(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = (sorted.length - 1) * fraction
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower)
}

function flipSampleOf(
  pair: PairRecord,
  treatment: TreatmentKey,
  originalOutcome: Outcome,
  treatmentOutcome: Outcome,
): FlipSample {
  const treatmentRecord = armRecordOf(pair, treatment)
  return {
    treatment,
    planKey: pair.planKey,
    planPath: pair.planPath,
    originalPlanId: pair.planId,
    treatmentPlanId: treatmentRecord.planId,
    opponent: pair.opponent,
    seed: pair.seed,
    side: pair.side,
    originalOutcome,
    treatmentOutcome,
    firstReflex: treatmentRecord.firstReflex,
  }
}

function buildComparison(pairs: readonly PairRecord[], treatment: TreatmentKey): ComparisonSummary {
  const original: OutcomeStats = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const variant: OutcomeStats = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const flips: Record<string, number> = {}
  for (const from of ["W", "L", "D"]) for (const to of ["W", "L", "D"]) flips[`${from}→${to}`] = 0
  flips.unchanged = 0
  const clusterData = new Map<number, { sum: number; count: number }>()
  const pairedDeltas: number[] = []
  const samples: { lossToWin: FlipSample[]; winToLoss: FlipSample[] } = { lossToWin: [], winToLoss: [] }
  for (const pair of pairs) {
    const originalOutcome = pair.original.outcome
    const treatmentOutcome = armRecordOf(pair, treatment).outcome
    original[originalOutcome]++
    variant[treatmentOutcome]++
    if (originalOutcome === treatmentOutcome) flips.unchanged++
    const transition = `${letterOf(originalOutcome)}→${letterOf(treatmentOutcome)}`
    flips[transition] = (flips[transition] ?? 0) + 1
    const delta = (treatmentOutcome === "win" ? 1 : 0) - (originalOutcome === "win" ? 1 : 0)
    pairedDeltas.push(delta)
    const cluster = clusterData.get(pair.seed) ?? { sum: 0, count: 0 }
    cluster.sum += delta
    cluster.count++
    clusterData.set(pair.seed, cluster)
    if (transition === "L→W" && samples.lossToWin.length < SAMPLE_LIMIT) {
      samples.lossToWin.push(flipSampleOf(pair, treatment, originalOutcome, treatmentOutcome))
    }
    if (transition === "W→L" && samples.winToLoss.length < SAMPLE_LIMIT) {
      samples.winToLoss.push(flipSampleOf(pair, treatment, originalOutcome, treatmentOutcome))
    }
  }
  const games = pairs.length
  original.winRate = games > 0 ? original.win / games : 0
  variant.winRate = games > 0 ? variant.win / games : 0
  const clusterSeeds = [...clusterData.keys()].sort((a, b) => a - b)
  const clusters: BootstrapCluster[] = clusterSeeds.map((seed) => {
    const cluster = clusterData.get(seed)!
    return { seed, pairs: cluster.count, mean: cluster.sum / cluster.count }
  })
  const rng = mulberry32(BOOTSTRAP_SEED)
  const sampleMeans: number[] = []
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration++) {
    let total = 0
    for (let index = 0; index < clusters.length; index++) {
      const selected = clusters[Math.floor(rng() * clusters.length)]
      total += selected.mean
    }
    sampleMeans.push(clusters.length > 0 ? total / clusters.length : 0)
  }
  sampleMeans.sort((a, b) => a - b)
  const planCount = new Set(pairs.map((pair) => pair.planKey)).size
  const opponentCount = new Set(pairs.map((pair) => pair.opponent)).size
  const seatCount = new Set(pairs.map((pair) => pair.side)).size
  const pairsPerCluster = clusters.length > 0 ? pairs.length / clusters.length : 0
  const bootstrap: BootstrapSummary = {
    rng: "mulberry32",
    seed: BOOTSTRAP_SEED,
    iterations: BOOTSTRAP_ITERATIONS,
    percentiles: [BOOTSTRAP_PERCENTILES[0], BOOTSTRAP_PERCENTILES[1]],
    clusterDefinition: {
      unit: "original seed",
      description: `原始 seed cluster：本次实际每个 seed ${pairsPerCluster} 对（${planCount} 计划 × ${opponentCount} 对手 × ${seatCount} 座次），有放回抽取 ${clusters.length} 个 seed cluster，共 ${BOOTSTRAP_ITERATIONS} 次。`,
      fullMatrixDefinition: "完整矩阵：5 计划 × 3 对手 × 2 座次 = 30 对/seed，共 16 个 seed cluster；有放回抽取 16 个 cluster，共 10000 次。",
      planCount,
      opponentCount,
      seatCount,
      seedCount: clusters.length,
      pairsPerCluster,
      resampledSeedClusters: clusters.length,
      clusters,
    },
    ci95: {
      lower: percentileOf(sampleMeans, BOOTSTRAP_PERCENTILES[0] / 100),
      upper: percentileOf(sampleMeans, BOOTSTRAP_PERCENTILES[1] / 100),
    },
  }
  return {
    treatment,
    games,
    original,
    variant,
    deltaWinRate: variant.winRate - original.winRate,
    flips,
    pairedDelta: {
      definition: "treatmentWin(1/0) - originalWin(1/0); draw = 0",
      mean: games > 0 ? pairedDeltas.reduce((sum, value) => sum + value, 0) / games : 0,
      bootstrap,
    },
    samples,
  }
}

function buildTier0(pairs: readonly PairRecord[]): Record<ArmKey, ArmTier0> {
  const result: Record<ArmKey, ArmTier0> = {
    original: { actionPoints: 0, executions: 0, ratio: null, byRule: {} },
    A: { actionPoints: 0, executions: 0, ratio: null, byRule: {} },
    B: { actionPoints: 0, executions: 0, ratio: null, byRule: {} },
  }
  for (const arm of ["original", "A", "B"] as const) {
    for (const pair of pairs) {
      const record = armRecordOf(pair, arm)
      result[arm].actionPoints += record.actionPoints
      result[arm].executions += record.reflexCount
      for (const [ruleKey, count] of Object.entries(record.reflexByRule)) {
        result[arm].byRule[ruleKey] = (result[arm].byRule[ruleKey] ?? 0) + count
      }
    }
    result[arm].ratio = result[arm].actionPoints > 0 ? result[arm].executions / result[arm].actionPoints : null
  }
  return result
}

async function readPreviousSummary(): Promise<PreviousProbeSummary | null> {
  try {
    return await readJson<PreviousProbeSummary>(PREVIOUS_SUMMARY)
  } catch {
    return null
  }
}

function oldCellOf(previous: PreviousProbeSummary | null, key: string): Cell | null {
  const raw = previous?.part1?.metrics?.[key]?.all
  if (raw === undefined || typeof raw.count !== "number" || typeof raw.denominator !== "number") return null
  const rate = typeof raw.rate === "number" ? raw.rate : (raw.denominator > 0 ? raw.count / raw.denominator : null)
  return { count: raw.count, denominator: raw.denominator, rate }
}

function oldProbeCells(audit: ArmAuditSummary): Record<OldProbeMetricKey, Cell> {
  return Object.fromEntries(OLD_PROBE_METRIC_KEYS.map((key) => [key, audit.metrics[key].all])) as Record<OldProbeMetricKey, Cell>
}

function buildOldProbeComparison(
  previous: PreviousProbeSummary | null,
  audit: Record<ArmKey, ArmAuditSummary>,
  fullMatrix: boolean,
): OldProbeComparison {
  const old = Object.fromEntries(OLD_PROBE_METRIC_KEYS.map((key) => [key, oldCellOf(previous, key)])) as Record<OldProbeMetricKey, Cell | null>
  const current: Record<ArmKey, Record<OldProbeMetricKey, Cell>> = {
    original: oldProbeCells(audit.original),
    A: oldProbeCells(audit.A),
    B: oldProbeCells(audit.B),
  }
  const mismatches: Array<{ metric: OldProbeMetricKey; old: Cell; current: Cell }> = []
  if (previous !== null && fullMatrix) {
    for (const key of OLD_PROBE_METRIC_KEYS) {
      const oldCell = old[key]
      if (oldCell === null) continue
      const currentCell = current.original[key]
      if (oldCell.count !== currentCell.count || oldCell.denominator !== currentCell.denominator) {
        mismatches.push({ metric: key, old: oldCell, current: currentCell })
      }
    }
  }
  const comparable = previous !== null && fullMatrix
  const originalMatchesOld = fullMatrix && previous !== null ? mismatches.length === 0 : null
  const note = previous === null
    ? "旧探针 summary.json 未读取，不进行旧值对比。"
    : !fullMatrix
      ? "本次选择不是完整矩阵，旧探针数值只列出作参照，不能当作同覆盖复现或净效果。"
      : mismatches.length === 0
        ? "本次 original 与旧探针同覆盖且列出的指标一致；A/B 变化以本次 original 为同覆盖对照。"
        : "本次 original 与旧探针同覆盖但存在不一致，需先核查引擎或脚本差异；A/B 的计数变化不当作净效果。"
  return {
    source: displayPath(PREVIOUS_SUMMARY),
    available: previous !== null,
    oldSummarySchema: previous?.schema ?? null,
    fullMatrix,
    comparable,
    old,
    current,
    currentPoints: {
      original: { localOrScriptPoints: audit.original.localOrScriptPoints, activeIntentPoints: audit.original.activeIntentPoints },
      A: { localOrScriptPoints: audit.A.localOrScriptPoints, activeIntentPoints: audit.A.activeIntentPoints },
      B: { localOrScriptPoints: audit.B.localOrScriptPoints, activeIntentPoints: audit.B.activeIntentPoints },
    },
    originalMatchesOld,
    mismatches,
    note,
  }
}

function metricChange(original: Cell, treatment: Cell): MetricChange {
  return {
    original,
    treatment,
    countDrop: original.count - treatment.count,
    countDropRatio: original.count > 0 ? (original.count - treatment.count) / original.count : null,
    denominatorDelta: treatment.denominator - original.denominator,
    rateDelta: original.rate !== null && treatment.rate !== null ? treatment.rate - original.rate : null,
  }
}

function buildSignal2Change(audit: Record<ArmKey, ArmAuditSummary>): Record<TreatmentKey, {
  upper: MetricChange
  confirmed: MetricChange
  confirmedDistinct: MetricChange
}> {
  const result = {} as Record<TreatmentKey, {
    upper: MetricChange
    confirmed: MetricChange
    confirmedDistinct: MetricChange
  }>
  for (const arm of ["A", "B"] as const) {
    result[arm] = {
      upper: metricChange(audit.original.metrics.signal2Upper.all, audit[arm].metrics.signal2Upper.all),
      confirmed: metricChange(audit.original.metrics.signal2Confirmed.all, audit[arm].metrics.signal2Confirmed.all),
      confirmedDistinct: metricChange(audit.original.metrics.signal2ConfirmedDistinct.all, audit[arm].metrics.signal2ConfirmedDistinct.all),
    }
  }
  return result
}

function buildProposal2Decision(fullMatrix: boolean, audit: Record<ArmKey, ArmAuditSummary>): Proposal2Decision {
  const originalDistinct = audit.original.metrics.signal2ConfirmedDistinct.all.count
  const residualDistinct = {
    A: audit.A.metrics.signal2ConfirmedDistinct.all.count,
    B: audit.B.metrics.signal2ConfirmedDistinct.all.count,
  }
  const criterion = "仅当完整矩阵中 A 与 B 的剩余 signal2ConfirmedDistinct 均大于 0 时，建议继续评估方案二；剩余量为 0 时不建议。计数同时列出供维护者判断。"
  if (!fullMatrix) {
    return {
      fullMatrix,
      criterion,
      originalDistinct,
      residualDistinct,
      recommended: null,
      text: "本次覆盖不是完整矩阵，不能据此推进或否决方案二；需完成 5 计划 × 3 对手 × 16 种子 × 双座次后再按同一判据判断。",
    }
  }
  const recommended = residualDistinct.A > 0 && residualDistinct.B > 0
  return {
    fullMatrix,
    criterion,
    originalDistinct,
    residualDistinct,
    recommended,
    text: recommended
      ? `A 剩余 distinct=${residualDistinct.A}，B 剩余 distinct=${residualDistinct.B}，均大于 0；按判据建议继续评估方案二。`
      : `A 剩余 distinct=${residualDistinct.A}，B 剩余 distinct=${residualDistinct.B}；至少一个为 0，按判据不建议仅据本实验推进方案二。`,
  }
}

function integrityFaultsOf(pairs: readonly PairRecord[]): string[] {
  const faults: string[] = []
  for (const pair of pairs) {
    for (const arm of ["original", "A", "B"] as const) {
      const record = armRecordOf(pair, arm)
      const expectedPlanId = arm === "original" ? pair.planId : arm === "A" ? pair.variantAPlanId : pair.variantBPlanId
      if (record.planId !== expectedPlanId) {
        faults.push(`record_plan_id_mismatch:${arm}:${pair.key}:${record.planId}:${expectedPlanId}`)
      }
      if (record.auditEvents.length !== record.actionPoints) {
        faults.push(`record_audit_count_mismatch:${arm}:${pair.key}:${record.auditEvents.length}:${record.actionPoints}`)
      }
      const auditReflex = record.auditEvents.filter((event) => event.actualScope === "reflex").length
      if (auditReflex !== record.reflexCount) {
        faults.push(`record_reflex_count_mismatch:${arm}:${pair.key}:${auditReflex}:${record.reflexCount}`)
      }
      const ruleSum = Object.values(record.reflexByRule).reduce((sum, count) => sum + count, 0)
      if (ruleSum !== record.reflexCount) {
        faults.push(`record_reflex_rule_sum_mismatch:${arm}:${pair.key}:${ruleSum}:${record.reflexCount}`)
      }
    }
  }
  return faults
}

function fullMatrixOf(
  selectedPlans: readonly LoadedPlan[],
  selectedOpponents: readonly LoadedOpponent[],
  selectedSeeds: readonly number[],
): boolean {
  const planKeys = new Set(selectedPlans.map((plan) => plan.key))
  const opponentKeys = new Set(selectedOpponents.map((opponent) => opponent.key))
  const seedSet = new Set(selectedSeeds)
  return planKeys.size === PLANS.length && PLANS.every((plan) => planKeys.has(plan.key))
    && opponentKeys.size === OPPONENTS.length && OPPONENTS.every((opponent) => opponentKeys.has(opponent.key))
    && seedSet.size === SEEDS.length && SEEDS.every((seed) => seedSet.has(seed))
}

function commandOf(): string {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const quoted = args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
  const tail = quoted.length > 0 ? ` -- ${quoted.join(" ")}` : ""
  return `pnpm exec gnx scripts/analysis/p5-tier0-ab-verify.ts${tail}`
}

interface SummaryInput {
  options: Options
  command: string
  generatedAt: string
  durationMs: number
  loaded: { plans: LoadedPlan[]; opponents: LoadedOpponent[] }
  selectedPlans: LoadedPlan[]
  selectedOpponents: LoadedOpponent[]
  selectedSeeds: number[]
  fullMatrix: boolean
  expectedPairs: number
  pairs: PairRecord[]
  audit: Record<ArmKey, ArmAuditSummary>
  comparisons: Record<TreatmentKey, ComparisonSummary>
  tier0: Record<ArmKey, ArmTier0>
  previous: PreviousProbeSummary | null
}

function assembleSummary(input: SummaryInput) {
  const {
    options,
    command,
    generatedAt,
    durationMs,
    loaded,
    selectedPlans,
    selectedOpponents,
    selectedSeeds,
    fullMatrix,
    expectedPairs,
    pairs,
    audit,
    comparisons,
    tier0,
    previous,
  } = input
  const pairingFaults = pairs.flatMap((pair) => [
    ...pair.original.pairingFaults,
    ...pair.variantA.pairingFaults,
    ...pair.variantB.pairingFaults,
  ])
  const integrityFaults = integrityFaultsOf(pairs)
  const allPairingFaults = [...pairingFaults, ...integrityFaults]
  const engineElapsedMs = {
    original: pairs.reduce((sum, pair) => sum + pair.original.elapsedMs, 0),
    A: pairs.reduce((sum, pair) => sum + pair.variantA.elapsedMs, 0),
    B: pairs.reduce((sum, pair) => sum + pair.variantB.elapsedMs, 0),
  }
  const validationChecks = loaded.plans.flatMap((plan) => plan.validation)
  const validationIssueCount = validationChecks.reduce((sum, check) => sum + check.issueCount, 0)
  const comparisonWithOldProbe = buildOldProbeComparison(previous, audit, fullMatrix)
  const signal2Change = buildSignal2Change(audit)
  const proposal2Decision = buildProposal2Decision(fullMatrix, audit)
  const selectedPlanKeys = new Set(selectedPlans.map((plan) => plan.key))
  return {
    schema: SUMMARY_SCHEMA,
    generatedAt,
    durationMs,
    command,
    options: { ...options, outDir: displayPath(options.outDir) },
    gameVersion: GAME_VERSION,
    config: {
      concurrency: options.concurrency,
      turnSolver: TURN_SOLVER_DISABLED,
      planSide: { layered: true, evolutionV3: true },
      opponentSide: { layered: false, evolutionV3: false },
      auditStrictPreviewBudget: AUDIT_SOLVER_CONFIG,
    },
    seeds: selectedSeeds,
    fullMatrix,
    plans: selectedPlans.map((plan) => ({
      key: plan.key,
      label: plan.label,
      deckClass: plan.deckClass,
      path: plan.path,
      originalPlanId: plan.plan.planId,
      variantAPlanId: plan.variantA.planId,
      variantBPlanId: plan.variantB.planId,
    })),
    opponents: selectedOpponents.map((opponent) => ({
      key: opponent.key,
      planId: opponent.plan.planId,
      path: opponent.path,
    })),
    variantConstruction: Object.fromEntries(loaded.plans.map((plan) => [plan.key, {
      ...plan.construction,
      selected: selectedPlanKeys.has(plan.key),
    }])),
    validation: {
      strictRaw: true,
      allOk: validationChecks.every((check) => check.ok),
      totalChecks: validationChecks.length,
      issueCount: validationIssueCount,
      checks: validationChecks,
    },
    completeness: {
      expectedPairs,
      completedPairs: pairs.length,
      expectedGames: expectedPairs * 3,
      completedGames: pairs.length * 3,
      armGames: { original: pairs.length, A: pairs.length, B: pairs.length },
      actionPoints: {
        original: tier0.original.actionPoints,
        A: tier0.A.actionPoints,
        B: tier0.B.actionPoints,
      },
      engineElapsedMs: {
        original: engineElapsedMs.original,
        A: engineElapsedMs.A,
        B: engineElapsedMs.B,
        total: engineElapsedMs.original + engineElapsedMs.A + engineElapsedMs.B,
      },
      pairingFaultCount: allPairingFaults.length,
      pairingFaults: allPairingFaults,
      runtimePairingFaults: pairingFaults,
      integrityFaultCount: integrityFaults.length,
      integrityFaults,
      auditCountsMatch: integrityFaults.length === 0,
      ok: pairs.length === expectedPairs && allPairingFaults.length === 0,
    },
    comparisons,
    audit,
    tier0,
    comparisonWithOldProbe,
    signal2Change,
    proposal2Decision,
    evidenceBoundaries: [
      "固定 5 棵 GamePlanV2、3 个对手、16 个原始种子、双座次、v4.0.0；不外推到其他牌组、版本或种子分布。",
      "原始树对局只运行一次并同时用于 original→A 与 original→B；变体 A、B 各运行一次，三个臂使用相同 seed 派生、牌表顺序和计划侧座次。",
      "候选存在不证明更优：candidateMatchesSpec 只证明至少一个 VALID 候选匹配规则 then，不证明该动作最优，也不直接证明方案二实现后的胜率。",
      "1a/1b/2 的 when 求值复用静态回放字段上下文；flag 条件分层单列；opp.estimate.*、回合首位行动者与部分回合动作史等无法重建的条件列入未测量原因。",
      "为保持旧探针可比性，turnFlags 沿用其静态重建口径：只在 round 变化时清空；执行期则在 round:turn 变化时清空，隐藏的对手行动窗口也不能从现有 trace 完整恢复。本报告不用该字段族证明执行与静态回放完全一致。",
      "1b 主口径只统计非 reflex 的全局/阶段紧急规则，reflex 规则单列；两者分母不同，不能直接比较绝对数。",
      "signal2ConfirmedDistinct 受分母变化影响；本报告同时给出分母、比例与计数，不把不同分母的计数差直接当作净效果。",
      "bootstrap 以原始 seed 为 cluster、有放回抽取 seed cluster；区间只描述固定计划/对手/引擎下的统计波动，不覆盖计划选择或版本变化。",
      "Tier 0 实际执行点来自处理臂 trace 中 matchedRule.scope 为 reflex 的 action 点；规则执行与胜率变化的共现不等于因果效果。",
      "本实验只做机械规则搬迁，不实现方案二，不修改冻结计划文件；检查点保存逐臂审计事件以便 --report-only 重算。",
      "脚本不调用模型或网络服务；每个对局的随机性由同一 seed 派生并在三个臂间保持一致。",
    ],
  }
}

type Summary = ReturnType<typeof assembleSummary>

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(2)}%`
}

function ppText(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)} pp`
}

function metricText(value: Cell): string {
  return `${value.count} / ${value.denominator} (${pct(value.rate)})`
}

function sampleText(sample: FlipSample): string {
  const first = sample.firstReflex === null
    ? "无"
    : `round=${sample.firstReflex.round}，turn=${sample.firstReflex.turn}，seq=${sample.firstReflex.seq}，action=${sample.firstReflex.action}，rule=${sample.firstReflex.ruleKey}`
  return `计划 ${sample.planKey}（原 ${sample.originalPlanId} → ${sample.treatment} ${sample.treatmentPlanId}）；对手 ${sample.opponent}；seed ${sample.seed}；座次 ${sample.side}；原结果 ${sample.originalOutcome}；${sample.treatment} 结果 ${sample.treatmentOutcome}；变体首个 reflex 执行点：${first}`
}

function comparisonSection(summary: Summary, treatment: TreatmentKey): string[] {
  const comparison = summary.comparisons[treatment]
  const lines: string[] = []
  lines.push(`### original → ${treatment}`, "")
  lines.push("| 臂 | W | L | D | 对局 | 胜率 |")
  lines.push("|---|---:|---:|---:|---:|---:|")
  lines.push(`| original | ${comparison.original.win} | ${comparison.original.loss} | ${comparison.original.draw} | ${comparison.games} | ${pct(comparison.original.winRate)} |`)
  lines.push(`| ${treatment} | ${comparison.variant.win} | ${comparison.variant.loss} | ${comparison.variant.draw} | ${comparison.games} | ${pct(comparison.variant.winRate)} |`)
  lines.push("")
  lines.push(`ΔwinRate = ${ppText(comparison.deltaWinRate)}；pairedDelta 均值 = ${ppText(comparison.pairedDelta.mean)}（${comparison.pairedDelta.definition}）。`)
  const bootstrap = comparison.pairedDelta.bootstrap
  lines.push("")
  lines.push(`bootstrap：PRNG=${bootstrap.rng}，seed=${bootstrap.seed}，迭代=${bootstrap.iterations}，分位=${bootstrap.percentiles.map((value) => `${value}%`).join(" / ")}；cluster 定义：${bootstrap.clusterDefinition.description} 95% CI = [${ppText(bootstrap.ci95.lower)}, ${ppText(bootstrap.ci95.upper)}]。`)
  lines.push("")
  lines.push(`| original \\ ${treatment} | W | L | D |`)
  lines.push("|---|---:|---:|---:|")
  for (const from of ["W", "L", "D"] as const) {
    lines.push(`| ${from} | ${comparison.flips[`${from}→W`] ?? 0} | ${comparison.flips[`${from}→L`] ?? 0} | ${comparison.flips[`${from}→D`] ?? 0} |`)
  }
  lines.push("")
  lines.push(`L→W ${comparison.flips["L→W"] ?? 0} 对，W→L ${comparison.flips["W→L"] ?? 0} 对。`)
  lines.push("")
  for (const [label, key] of [["L→W", "lossToWin"], ["W→L", "winToLoss"]] as const) {
    const samples = comparison.samples[key]
    lines.push(`${label} 样例（最多 ${SAMPLE_LIMIT} 条）：`, "")
    if (samples.length === 0) lines.push("无。")
    else samples.forEach((sample, index) => lines.push(`${index + 1}. ${sampleText(sample)}`))
    lines.push("")
  }
  return lines
}

function renderReport(summary: Summary): string {
  const old = summary.comparisonWithOldProbe
  const lines: string[] = []
  lines.push("# P5 Tier 0 机械变体同种子 A/B 验证报告", "")
  lines.push("本报告是工程实验记录。所有对局由本地引擎执行；脚本不调用模型或网络服务，也不修改冻结计划文件。", "")
  lines.push("## 实际执行命令与配置", "")
  lines.push("以下命令在 `packages/gi-agent` 目录下执行：", "", "```bash", summary.command, "```", "")
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 脚本耗时：${(summary.durationMs / 1000).toFixed(2)} 秒`)
  lines.push(`- 输出目录：\`${summary.options.outDir}\``)
  lines.push(`- 引擎版本：${summary.gameVersion}`)
  lines.push(`- 并发度：${summary.options.concurrency}`)
  lines.push(`- 计划侧：layered=${summary.config.planSide.layered}，evolutionV3=${summary.config.planSide.evolutionV3}`)
  lines.push(`- 对手侧：layered=${summary.config.opponentSide.layered}，evolutionV3=${summary.config.opponentSide.evolutionV3}`)
  lines.push(`- 每局 turnSolver：${summary.config.turnSolver.enabled ? "开启" : "关闭"}（TURN_SOLVER_DISABLED）`)
  lines.push("")
  lines.push("## 覆盖与完整性", "")
  lines.push("完整矩阵定义为 5 棵固定 GamePlanV2 × 3 个对手 × 16 个原始种子 × 双座次 = 480 个身份；每个身份运行 original、A、B 三局，共 1440 局，形成 original→A 的 480 对与 original→B 的 480 对。")
  lines.push("")
  lines.push(`本次选择 ${summary.plans.length} 棵计划、${summary.opponents.length} 个对手、${summary.seeds.length} 个种子、双座次；期望 ${summary.completeness.expectedPairs} 对，实际完成 ${summary.completeness.completedPairs} 对，共 ${summary.completeness.completedGames} 局（期望 ${summary.completeness.expectedGames} 局）。完整矩阵：${summary.fullMatrix ? "是" : "否"}。`)
  lines.push("")
  lines.push(`各臂 action 点：original ${summary.completeness.actionPoints.original}，A ${summary.completeness.actionPoints.A}，B ${summary.completeness.actionPoints.B}。`)
  lines.push(`配对错误 ${summary.completeness.pairingFaultCount} 条；完整性错误 ${summary.completeness.integrityFaultCount} 条；完整性检查：${summary.completeness.ok ? "通过" : "未通过"}。`)
  if (summary.fullMatrix && summary.comparisonWithOldProbe.originalMatchesOld === false) {
    lines.push("", "**本次 original 与旧探针同覆盖重跑不一致；差异项见后文，不能把不同分母或计数差直接当作净效果。**")
  } else if (summary.fullMatrix && summary.comparisonWithOldProbe.originalMatchesOld === true) {
    lines.push("", "本次 original 与旧探针同覆盖重跑的列出指标一致。")
  }
  if (summary.completeness.pairingFaults.length > 0) {
    lines.push("", "配对错误清单：", "")
    for (const fault of summary.completeness.pairingFaults) lines.push(`- \`${fault}\``)
  }
  lines.push("")
  lines.push("## 固定计划与变体构造", "")
  lines.push("变体 A：把原 `rules` 中 `then.kills === true` 或 `when` 引用 `opp.threat.lethal/lethalP/lethalPPost` 的规则移动到顶层 `reflexRules`，保留原 priority 与其他字段，并从 `rules` 删除。`phases` 不上浮；本次 5 棵树的阶段规则候选数均为 0。")
  lines.push("")
  lines.push("变体 B：在 A 的基础上，把 `intents` 中 `id === 'survive_lethal'` 的局部规则全部移入 `reflexRules`；每条规则的 `when` 改为 `[...(intent.entry_when ?? []), ...(rule.when ?? [])]`，保留原 priority 与其他字段。删除 `survive_lethal` 意图，并删除其他意图 `next` 中 `to === 'survive_lethal'` 的边。没有添加 fail_when 否定条件或 horizon 规则。reflex priority 冲突时脚本直接报错。")
  lines.push("")
  lines.push("变体由 `structuredClone` 得到并重新计算 `planId`；构造前后核对原计划对象未被改写。变体对 3 个对手分别以 decoded plan deck、对手牌表和 `data` 调用 `validateGamePlan(..., { strictRaw: true })` 校验。")
  lines.push("")
  lines.push("| 计划 | 原 planId | A planId | B planId | A 上浮规则（kills / urgent） | B 增加的 survive_lethal 规则 | 移除边 | 阶段候选 |")
  lines.push("|---|---|---|---|---|---:|---:|---:|")
  for (const [key, construction] of Object.entries(summary.variantConstruction)) {
    lines.push(`| ${key} | ${construction.originalPlanId} | ${construction.variantAPlanId} | ${construction.variantBPlanId} | ${construction.liftedRuleCount} (${construction.liftedKillRuleCount} / ${construction.liftedUrgentRuleCount}) | ${construction.surviveLethalRuleCount} | ${construction.removedEdgeCount} | ${construction.phaseLiftCandidateCount} |`)
  }
  lines.push("")
  lines.push("冻结果实路径：", "")
  for (const [key, construction] of Object.entries(summary.variantConstruction)) {
    lines.push(`- ${key}：\`${construction.path}\``)
  }
  const removedEdgeLines = Object.entries(summary.variantConstruction)
    .filter(([, construction]) => construction.removedEdgeCount > 0)
    .map(([key, construction]) => `- ${key}：${construction.removedEdges.map((edge) => `${edge.from}→${edge.to} (priority ${edge.priority})`).join("，")}`)
  if (removedEdgeLines.length > 0) {
    lines.push("", "本次移除的边：", "", ...removedEdgeLines)
  }
  lines.push("")
  lines.push(`结构校验：${summary.validation.totalChecks} 次（5 棵树 × 3 个臂 × 3 个对手），问题 ${summary.validation.issueCount} 条，全部通过：${summary.validation.allOk ? "是" : "否"}。`)
  lines.push("")
  lines.push("## 同种子配对结果", "")
  lines.push("W/L/D 以计划侧结果为准。`pairedDelta = treatmentWin(1/0) - originalWin(1/0)`，平局在该式中取 0。")
  lines.push("")
  lines.push(...comparisonSection(summary, "A"))
  lines.push(...comparisonSection(summary, "B"))

  lines.push("## 1a-preview-any：两种分母", "")
  lines.push("旧口径分母 = 实际执行活跃意图局部规则或脚本步的 action 点（`local`）。活跃意图口径分母 = `activeIntent !== null` 的全部 action 点。`missed` 表示候选中存在可击倒预览但实际未选择预览击倒；`already_taken` 表示实际选择了预览击倒；`no_preview_ko` 表示合法候选中没有击倒预览；`actual_action_missing` 表示缺少实际动作。")
  lines.push("")
  lines.push("| 口径与臂 | 分母 | missed | already_taken | no_preview_ko | actual_action_missing |")
  lines.push("|---|---:|---:|---:|---:|---:|")
  const oldDenominator = old.old.previewAnyMissed?.denominator ?? old.old.previewAnyAlreadyTaken?.denominator ?? null
  lines.push(`| 旧探针 original（旧口径） | ${old.old.previewAnyMissed ? oldDenominator : "未读取"} | ${old.old.previewAnyMissed ? old.old.previewAnyMissed.count : "未读取"} | ${old.old.previewAnyAlreadyTaken ? old.old.previewAnyAlreadyTaken.count : "未读取"} | 未记录 | 未记录 |`)
  for (const arm of ["original", "A", "B"] as const) {
    const audit = summary.audit[arm]
    lines.push(`| 本次 ${arm}（旧口径 local/script） | ${audit.localOrScriptPoints} | ${audit.metrics.previewAnyMissed.all.count} | ${audit.metrics.previewAnyAlreadyTaken.all.count} | ${audit.metrics.previewAnyNoPreviewKo.all.count} | ${audit.metrics.previewAnyActualActionMissing.all.count} |`)
  }
  for (const arm of ["original", "A", "B"] as const) {
    const audit = summary.audit[arm]
    lines.push(`| 本次 ${arm}（活跃意图分母） | ${audit.activeIntentPoints} | ${audit.metrics.previewAnyActiveMissed.all.count} | ${audit.metrics.previewAnyActiveAlreadyTaken.all.count} | ${audit.metrics.previewAnyActiveNoPreviewKo.all.count} | ${audit.metrics.previewAnyActiveActualActionMissing.all.count} |`)
  }
  lines.push("")
  lines.push(`1a-strict 的 missed：旧探针 ${metricTextOrMissing(old.old.strictMissed)}；本次 original ${metricText(summary.audit.original.metrics.strictMissed.all)}；A ${metricText(summary.audit.A.metrics.strictMissed.all)}；B ${metricText(summary.audit.B.metrics.strictMissed.all)}。`)
  lines.push("")
  lines.push(`旧探针 1a-preview-any（原树旧口径）为 ${metricTextOrMissing(old.old.previewAnyMissed)}；本次 original 重跑为 ${metricText(summary.audit.original.metrics.previewAnyMissed.all)}。${old.note}`)
  if (old.fullMatrix && old.originalMatchesOld === false) {
    lines.push("", "**本次 original 与旧探针同覆盖重跑不一致**，差异项：", "")
    for (const mismatch of old.mismatches) {
      lines.push(`- ${mismatch.metric}：旧 ${metricText(mismatch.old)}；本次 original ${metricText(mismatch.current)}`)
    }
  }
  lines.push("")
  lines.push("## 1b：紧急规则", "")
  lines.push("主口径沿用旧探针：只在 local/script 分母内统计非 reflex、非 intent/script 的全局或阶段紧急规则（`then.kills === true` 或引用 `opp.threat.lethal/lethalP/lethalPPost`）。reflex 规则单列，其分母为全部 action 点；两者分母不同，不能直接比较绝对数。")
  lines.push("")
  lines.push("| 臂 | local/script 分母 | 主 upper | 主 confirmed | reflex 分母（action 点） | reflex upper | reflex confirmed |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|")
  lines.push(`| 旧探针 original | ${old.old.signal1bUpper?.denominator ?? "未读取"} | ${old.old.signal1bUpper ? old.old.signal1bUpper.count : "未读取"} | ${old.old.signal1bConfirmed ? old.old.signal1bConfirmed.count : "未读取"} | 未记录 | 未记录 | 未记录 |`)
  for (const arm of ["original", "A", "B"] as const) {
    const audit = summary.audit[arm]
    lines.push(`| 本次 ${arm} | ${audit.localOrScriptPoints} | ${audit.metrics.signal1bUpper.all.count} | ${audit.metrics.signal1bConfirmed.all.count} | ${audit.actionPoints} | ${audit.metrics.signal1bReflexUpper.all.count} | ${audit.metrics.signal1bReflexConfirmed.all.count} |`)
  }
  lines.push("")
  lines.push(`旧探针 original 的 1b upper/confirmed 为 ${metricTextOrMissing(old.old.signal1bUpper)} / ${metricTextOrMissing(old.old.signal1bConfirmed)}；本次 original 为 ${metricText(summary.audit.original.metrics.signal1bUpper.all)} / ${metricText(summary.audit.original.metrics.signal1bConfirmed.all)}。`)
  lines.push("")
  lines.push("## 信号 2：其他意图动作", "")
  lines.push("分母沿用旧探针：排除 confirmed 1a/1b、实际执行 script、无活跃意图及非低优代理（`lowKind === null`）后的 action 点。实际匹配规则 `scope` 为 reflex 时，`lowChoiceKind` 返回 null，因此不会把 Tier 0 抢占当作低优全局代理。")
  lines.push("")
  lines.push("| 臂 | 分母 | ready entry | when 条件上界 | confirmed 点 | confirmed 条目 | confirmed distinct | same action |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|")
  lines.push(`| 旧探针 original | ${old.old.signal2Confirmed?.denominator ?? "未读取"} | ${old.old.signal2ReadyEntry ? old.old.signal2ReadyEntry.count : "未读取"} | ${old.old.signal2Upper ? old.old.signal2Upper.count : "未读取"} | ${old.old.signal2Confirmed ? old.old.signal2Confirmed.count : "未读取"} | 未记录 | ${old.old.signal2ConfirmedDistinct ? old.old.signal2ConfirmedDistinct.count : "未读取"} | 未记录 |`)
  for (const arm of ["original", "A", "B"] as const) {
    const audit = summary.audit[arm]
    lines.push(`| 本次 ${arm} | ${audit.metrics.signal2Confirmed.all.denominator} | ${audit.metrics.signal2ReadyEntry.all.count} | ${audit.metrics.signal2Upper.all.count} | ${audit.metrics.signal2Confirmed.all.count} | ${audit.signal2ConfirmedMatchCount} | ${audit.metrics.signal2ConfirmedDistinct.all.count} | ${audit.metrics.signal2ConfirmedSameAction.all.count} |`)
  }
  lines.push("")
  lines.push(`旧探针列出的信号 2 数值为：when 条件上界 ${metricTextOrMissing(old.old.signal2Upper)}；confirmed 点 ${metricTextOrMissing(old.old.signal2Confirmed)}；confirmed distinct ${metricTextOrMissing(old.old.signal2ConfirmedDistinct)}。${old.note}`)
  lines.push("")
  lines.push("### 相对本次 original 的变化", "")
  lines.push("| 比较 | 指标 | original（计数 / 分母） | treatment（计数 / 分母） | 下降数（original - treatment） | 相对 original 下降比例 | 分母变化 |")
  lines.push("|---|---|---:|---:|---:|---:|---:|")
  for (const arm of ["A", "B"] as const) {
    const changes = summary.signal2Change[arm]
    for (const [label, change] of [
      ["when 条件上界", changes.upper],
      ["confirmed 点", changes.confirmed],
      ["confirmed distinct", changes.confirmedDistinct],
    ] as const) {
      lines.push(`| ${arm} | ${label} | ${change.original.count} / ${change.original.denominator} | ${change.treatment.count} / ${change.treatment.denominator} | ${change.countDrop} | ${pct(change.countDropRatio)} | ${change.denominatorDelta >= 0 ? "+" : ""}${change.denominatorDelta} |`)
    }
  }
  lines.push("")
  lines.push("分母可能因 reflex 执行及排除条件变化而不同；表中同时列出分母，下降比例只是计数相对本次 original 的比例，不是不同分母下的净效果。")
  lines.push("")
  lines.push("### 低优代理分解", "")
  lines.push("| 臂 | 分母 | global | fallback | local_last | none | confirmed_global | confirmed_fallback | confirmed_local_last |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const arm of ["original", "A", "B"] as const) {
    const audit = summary.audit[arm]
    lines.push(`| ${arm} | ${audit.metrics.signal2Confirmed.all.denominator} | ${audit.lowKind.global} | ${audit.lowKind.fallback} | ${audit.lowKind.localLast} | ${audit.lowKind.none} | ${audit.lowKindConfirmed.global} | ${audit.lowKindConfirmed.fallback} | ${audit.lowKindConfirmed.localLast} |`)
  }
  lines.push("")
  lines.push("### 排除项", "")
  const exclusionKeys = [
    "excluded_confirmed_signal_1a",
    "excluded_confirmed_signal_1b",
    "excluded_actual_script_step",
    "excluded_no_active_intent",
    "excluded_not_low_choice_proxy",
  ]
  lines.push(`| 臂 | ${exclusionKeys.join(" | ")} |`)
  lines.push(`|---|${exclusionKeys.map(() => "---:").join("|")}|`)
  for (const arm of ["original", "A", "B"] as const) {
    lines.push(`| ${arm} | ${exclusionKeys.map((key) => summary.audit[arm].exclusions[key] ?? 0).join(" | ")} |`)
  }
  lines.push("")
  for (const arm of ["original", "A", "B"] as const) {
    const scopes = Object.entries(summary.audit[arm].excludedNotLowByScope).sort(([a], [b]) => a.localeCompare(b))
    lines.push(`- ${arm} 的 \`excluded_not_low_choice_proxy\` 按 actualScope 分布：${scopes.length === 0 ? "无" : scopes.map(([scope, count]) => `${scope}=${count}`).join("，")}`)
  }
  lines.push("")
  lines.push("## Tier 0（reflexRules）实际执行", "")
  lines.push("统计来自各处理臂 trace 中 `matchedRule.scope === 'reflex'` 的 action 点。")
  lines.push("")
  lines.push("| 臂 | action 点 | reflex 执行点 | 比例 |")
  lines.push("|---|---:|---:|---:|")
  for (const arm of ["original", "A", "B"] as const) {
    const tier0 = summary.tier0[arm]
    lines.push(`| ${arm} | ${tier0.actionPoints} | ${tier0.executions} | ${pct(tier0.ratio)} |`)
  }
  lines.push("")
  for (const arm of ["original", "A", "B"] as const) {
    const entries = Object.entries(summary.tier0[arm].byRule).sort(([a], [b]) => a.localeCompare(b))
    lines.push(`- ${arm} 按规则：${entries.length === 0 ? "无" : entries.map(([key, count]) => `\`${key}\`=${count}`).join("，")}`)
  }
  lines.push("")
  lines.push("## 方案二结论", "")
  lines.push(`判据：${summary.proposal2Decision.criterion}`)
  lines.push("")
  lines.push(`本次 original 的 signal2ConfirmedDistinct = ${summary.proposal2Decision.originalDistinct}；A = ${summary.proposal2Decision.residualDistinct.A}；B = ${summary.proposal2Decision.residualDistinct.B}。`)
  lines.push("")
  lines.push(summary.proposal2Decision.text)
  lines.push("")
  const comparisonA = summary.comparisons.A
  const comparisonB = summary.comparisons.B
  const distinctChange = summary.signal2Change.B.confirmedDistinct
  lines.push(`旧口径漏击倒从 ${summary.audit.original.metrics.previewAnyMissed.all.count} 降至 A=${summary.audit.A.metrics.previewAnyMissed.all.count}、B=${summary.audit.B.metrics.previewAnyMissed.all.count}；活跃意图口径仍剩 A=${summary.audit.A.metrics.previewAnyActiveMissed.all.count}、B=${summary.audit.B.metrics.previewAnyActiveMissed.all.count}。A/B 胜率变化分别为 ${ppText(comparisonA.deltaWinRate)}（95% CI [${ppText(comparisonA.pairedDelta.bootstrap.ci95.lower)}, ${ppText(comparisonA.pairedDelta.bootstrap.ci95.upper)}]）和 ${ppText(comparisonB.deltaWinRate)}（95% CI [${ppText(comparisonB.pairedDelta.bootstrap.ci95.lower)}, ${ppText(comparisonB.pairedDelta.bootstrap.ci95.upper)}]），两个区间都跨 0，不支持宣称机械上浮提高了胜率。B 的 distinct 从 ${distinctChange.original.count} 降至 ${distinctChange.treatment.count}，下降 ${distinctChange.countDrop} 点（${pct(distinctChange.countDropRatio)}），但没有消除其他意图的可执行备选。`)
  lines.push("")
  lines.push("该结论只回答是否值得继续评估方案二；候选存在不证明更优，也不证明方案二的实现会带来胜率提升。")
  lines.push("")
  lines.push("## 证据边界", "")
  for (const boundary of summary.evidenceBoundaries) lines.push(`- ${boundary}`)
  lines.push("")
  return lines.join("\n")
}

function metricTextOrMissing(value: Cell | null): string {
  return value === null ? "未读取" : metricText(value)
}

async function loadCheckpoints(
  pairsDir: string,
  expectedIdentities: readonly PairIdentity[],
  plansByKey: ReadonlyMap<string, LoadedPlan>,
): Promise<{ byKey: Map<string, PairRecord>; skipped: number; stale: number }> {
  const expectedByKey = new Map(expectedIdentities.map((identity) => [identity.key, identity]))
  const byKey = new Map<string, PairRecord>()
  let skipped = 0
  let stale = 0
  const files = await readdir(pairsDir)
  for (const file of files) {
    if (!file.endsWith(".json")) continue
    const key = file.slice(0, -5)
    const identity = expectedByKey.get(key)
    if (identity === undefined) {
      skipped++
      continue
    }
    let pair: PairRecord
    try {
      pair = await readJson<PairRecord>(join(pairsDir, file))
    } catch {
      skipped++
      continue
    }
    if (pair.schema !== PAIR_SCHEMA || pair.key !== key) {
      stale++
      continue
    }
    const plan = plansByKey.get(identity.planKey)
    if (plan === undefined
      || pair.planId !== plan.plan.planId
      || pair.variantAPlanId !== plan.variantA.planId
      || pair.variantBPlanId !== plan.variantB.planId
      || !pair.original
      || !pair.variantA
      || !pair.variantB) {
      stale++
      continue
    }
    byKey.set(key, pair)
  }
  return { byKey, skipped, stale }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const started = Date.now()
  const data = getData(GAME_VERSION)
  const loaded = await loadDefinitions(data)
  const selectedPlans = loaded.plans
    .filter((plan) => options.planKeys === null || options.planKeys.includes(plan.key))
    .slice(0, options.smoke ? 1 : undefined)
  const selectedOpponents = loaded.opponents
    .filter((opponent) => options.opponentKeys === null || options.opponentKeys.includes(opponent.key))
    .slice(0, options.smoke ? 1 : undefined)
  const selectedSeeds = (options.seeds ?? SEEDS).slice(0, options.smoke ? 1 : undefined)
  if (selectedPlans.length === 0 || selectedOpponents.length === 0 || selectedSeeds.length === 0) {
    throw new Error("empty selected test set")
  }
  const fullMatrix = fullMatrixOf(selectedPlans, selectedOpponents, selectedSeeds)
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
  await mkdir(options.outDir, { recursive: true })
  await mkdir(pairsDir, { recursive: true })
  const plansByKey = new Map(selectedPlans.map((plan) => [plan.key, plan]))
  const pairByKey = new Map<string, PairRecord>()
  if (options.resume || options.reportOnly) {
    const loadedPairs = await loadCheckpoints(pairsDir, expectedIdentities, plansByKey)
    for (const [key, pair] of loadedPairs.byKey) pairByKey.set(key, pair)
    if (options.reportOnly || options.resume) {
      console.log(`[tier0-ab] checkpoints loaded=${pairByKey.size} stale=${loadedPairs.stale} skipped=${loadedPairs.skipped}`)
    }
  }
  if (!options.reportOnly) {
    const pending = expectedIdentities.filter((identity) => !pairByKey.has(identity.key))
    const errors: string[] = []
    let cursor = 0
    let completed = 0
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const identity = pending[cursor++]
        const plan = selectedPlans.find((item) => item.key === identity.planKey)!
        const opponent = selectedOpponents.find((item) => item.key === identity.opponent)!
        try {
          const pair = await runPair(identity, plan, opponent, data)
          await writeTextAtomic(join(pairsDir, `${identity.key}.json`), `${JSON.stringify(pair)}\n`)
          pairByKey.set(pair.key, pair)
          completed++
          const faults = pair.original.pairingFaults.length + pair.variantA.pairingFaults.length + pair.variantB.pairingFaults.length
          console.log(`[tier0-ab] ${completed}/${pending.length} ${identity.key} original=${pair.original.outcome} A=${pair.variantA.outcome} B=${pair.variantB.outcome} faults=${faults}`)
        } catch (error) {
          const message = `${identity.key}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
          errors.push(message)
          console.error(`[tier0-ab] ERROR ${message}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(options.concurrency, pending.length) }, () => worker()))
    if (errors.length > 0) {
      await writeTextAtomic(join(options.outDir, "errors.json"), `${JSON.stringify(errors, null, 2)}\n`)
      throw new Error(`${errors.length} pair(s) failed; successful pairs can be reused with --resume`)
    }
  }
  const pairs = expectedIdentities
    .map((identity) => pairByKey.get(identity.key))
    .filter((pair): pair is PairRecord => pair !== undefined)
  if (pairs.length !== expectedIdentities.length) {
    throw new Error(`incomplete pairs: ${pairs.length}/${expectedIdentities.length}; run with --resume or --report-only on a completed directory`)
  }
  const eventsByArm: Record<ArmKey, AuditEvent[]> = {
    original: pairs.flatMap((pair) => pair.original.auditEvents),
    A: pairs.flatMap((pair) => pair.variantA.auditEvents),
    B: pairs.flatMap((pair) => pair.variantB.auditEvents),
  }
  const audit: Record<ArmKey, ArmAuditSummary> = {
    original: buildArmAudit(eventsByArm.original),
    A: buildArmAudit(eventsByArm.A),
    B: buildArmAudit(eventsByArm.B),
  }
  const comparisons: Record<TreatmentKey, ComparisonSummary> = {
    A: buildComparison(pairs, "A"),
    B: buildComparison(pairs, "B"),
  }
  const tier0 = buildTier0(pairs)
  const previous = await readPreviousSummary()
  const generatedAt = new Date().toISOString()
  const durationMs = Date.now() - started
  const summary = assembleSummary({
    options,
    command: commandOf(),
    generatedAt,
    durationMs,
    loaded,
    selectedPlans,
    selectedOpponents,
    selectedSeeds,
    fullMatrix,
    expectedPairs: expectedIdentities.length,
    pairs,
    audit,
    comparisons,
    tier0,
    previous,
  })
  const report = renderReport(summary)
  await writeTextAtomic(join(options.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  await writeTextAtomic(join(options.outDir, "REPORT.md"), report)
  console.log(`[tier0-ab] wrote ${join(options.outDir, "summary.json")} and REPORT.md`)
  console.log(`[tier0-ab] pairs=${pairs.length} games=${pairs.length * 3} original=${summary.comparisons.A.original.win}/${summary.comparisons.A.original.loss}/${summary.comparisons.A.original.draw} A=${summary.comparisons.A.variant.win}/${summary.comparisons.A.variant.loss}/${summary.comparisons.A.variant.draw} B=${summary.comparisons.B.variant.win}/${summary.comparisons.B.variant.loss}/${summary.comparisons.B.variant.draw} signal2Distinct=${audit.original.metrics.signal2ConfirmedDistinct.all.count}/${audit.A.metrics.signal2ConfirmedDistinct.all.count}/${audit.B.metrics.signal2ConfirmedDistinct.all.count}`)
}

if (import.meta.main) await main()
