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
 * Deterministic, engine-free temporal and multiscale telemetry.
 *
 * The caller supplies static-replay matches and execution-time attributions.
 * This module deliberately performs no plan evaluation, file IO, simulation,
 * network access, or model calls. `matchedBranches` is a static when-cover
 * estimate; `firedBranchId` is the rule recorded by the execution trace.
 */

export const TEMPORAL_ROUND_BUCKETS = ["R1", "R2", "R3+"] as const
export type TemporalRoundBucket = (typeof TEMPORAL_ROUND_BUCKETS)[number]
export type TemporalOutcome = "win" | "loss" | "draw" | "unfinished"
export type TemporalScriptEvent = "advance" | "step_miss" | "checkpoint_fail" | "abort" | "exhausted" | "restart"

export interface TemporalMatchedBranch {
  branchId: string
  /** First static when-true branch, when it differs from this branch. */
  shadowedBy?: string | null
}

export interface TemporalScriptEventRef {
  event: TemporalScriptEvent
  intentId?: string
  step?: number
}

export interface TemporalTelemetryStep {
  seq: number
  round: number
  phase?: string | null
  matchedBranches?: readonly TemporalMatchedBranch[]
  firedBranchId?: string | null
  intentId?: string | null
  intentTransition?: string | null
  scriptEvents?: readonly TemporalScriptEventRef[]
}

export interface TemporalTelemetryGame {
  /** Globally unique within the input corpus. */
  gameId: string
  planId: string
  opponent: string
  outcome: TemporalOutcome
  runId?: string
  steps: readonly TemporalTelemetryStep[]
}

export interface TemporalTelemetryOptions {
  minSampleGames: number
  temporalDeltaThreshold: number
  shadowMinMatched: number
  shadowRateThreshold: number
  oscillationMinOccurrences: number
  opponentConflictThreshold: number
  divergenceMinGamesPerOutcome: number
  divergenceMinValue: number
  rawCondWinRateThreshold: number
  centeredNegativeDeltaThreshold: number
  topK: number
}

export const DEFAULT_TEMPORAL_TELEMETRY_OPTIONS: Readonly<TemporalTelemetryOptions> = {
  minSampleGames: 8,
  temporalDeltaThreshold: 0.15,
  shadowMinMatched: 20,
  shadowRateThreshold: 0.7,
  oscillationMinOccurrences: 3,
  opponentConflictThreshold: 0.15,
  divergenceMinGamesPerOutcome: 4,
  divergenceMinValue: 0,
  rawCondWinRateThreshold: 0.5,
  centeredNegativeDeltaThreshold: -0.15,
  topK: 10,
}

export interface TemporalEvidence {
  gameId: string
  runId?: string
  planId: string
  opponent: string
  round: number
  seq: number
  ruleKey?: string
  intentId?: string
}

export interface ShadowingBranchCount {
  branch_id: string
  count: number
}

export interface TemporalBucketStat {
  planId: string
  branch_id: string
  round_bucket: TemporalRoundBucket
  matched_count: number
  fired_count: number
  shadowed_rate: number | null
  top_shadowing_branches: ShadowingBranchCount[]
  phase_distribution: Record<string, number>
  cond_win_rate: number | null
  sample_games: number
  wins: number
  bucket_win_rate: number | null
  bucket_sample_games: number
  delta_p: number | null
  evidence: TemporalEvidence[]
}

export interface TemporalBucketBaseline {
  round_bucket: TemporalRoundBucket
  sample_games: number
  wins: number
  win_rate: number | null
}

export interface TemporalAliasAlert {
  planId: string
  ruleKey: string
  left_bucket: TemporalRoundBucket
  right_bucket: TemporalRoundBucket
  left_delta_p: number
  right_delta_p: number
  delta_difference: number
  left_sample_games: number
  right_sample_games: number
  evidence: TemporalEvidence[]
}

export interface HighShadowAlert {
  planId: string
  ruleKey: string
  round_bucket: TemporalRoundBucket
  matched_count: number
  fired_count: number
  shadowed_rate: number
  top_shadowing_branches: ShadowingBranchCount[]
  evidence: TemporalEvidence[]
}

export type TemporalOscillationKind = "self_loop" | "two_step_cycle" | "intent_switch"

export interface TemporalOscillationAlert {
  kind: TemporalOscillationKind
  planId: string
  ruleKey: string
  otherKey: string | null
  count: number
  rounds: Array<{ round: number; count: number }>
  evidence: TemporalEvidence[]
}

export interface TemporalRoundCount {
  round: number
  count: number
}

export interface TemporalIntentProfile {
  planId: string
  intentId: string
  first_entry_round: number | null
  mean_dwell_steps: number | null
  entry_games: number
  plan_games: number
  entry_rate: number
  dwell_episodes: number
  script_activations: number
  script_completions: number
  script_completion_rate: number | null
  script_interruptions: number
  interruption_round_distribution: TemporalRoundCount[]
}

export interface OpponentConflictSlice {
  opponent: string
  cond_win_rate: number
  baseline_win_rate: number
  delta_p: number
  sample_games: number
  sample_game_ids: string[]
}

export interface OpponentConflictAlert {
  planId: string
  ruleKey: string
  delta_range: number
  positive_opponents: string[]
  negative_opponents: string[]
  slices: OpponentConflictSlice[]
}

export interface DivergenceCategory {
  key: string
  win_count: number
  loss_count: number
  win_share: number
  loss_share: number
}

export interface TemporalDivergenceAlert {
  planId: string
  opponent: string
  kind: "branch" | "intent"
  round: number
  js_divergence: number
  normalized_js_divergence: number
  win_sample_games: number
  loss_sample_games: number
  top_categories: DivergenceCategory[]
  win_game_ids: string[]
  loss_game_ids: string[]
}

export interface ScapegoatComparison {
  definition: string
  raw_alarm_count: number
  centered_alarm_count: number
  raw_only_alarm_count: number
  raw_only_alarm_rate: number | null
  raw_only_examples: TemporalBucketStat[]
}

export interface TemporalTelemetryReport {
  schema: "temporal-telemetry/1"
  config: TemporalTelemetryOptions
  gameCount: number
  decisionCount: number
  staticMatchDecisionCount: number
  firedDecisionCount: number
  bucketBaselines: TemporalBucketBaseline[]
  bucketStats: TemporalBucketStat[]
  temporalAliases: TemporalAliasAlert[]
  highShadowing: HighShadowAlert[]
  thenMissDominated: HighShadowAlert[]
  oscillations: TemporalOscillationAlert[]
  intentProfiles: TemporalIntentProfile[]
  opponentConflicts: OpponentConflictAlert[]
  divergence: TemporalDivergenceAlert[]
  scapegoatComparison: ScapegoatComparison
  alertTotals: Record<"temporalAliases" | "highShadowing" | "thenMissDominated" | "oscillations" | "opponentConflicts" | "divergence", number>
  limitations: string[]
}

export interface TemporalSummaryFormatOptions {
  maxChars: number
  topK: number
}

export interface TemporalSummaryText {
  text: string
  charCount: number
  estimatedTokens: number
  truncated: boolean
  included: Record<"temporalAliases" | "highShadowing" | "thenMissDominated" | "oscillations" | "opponentConflicts" | "divergence", number>
}

interface OutcomeSample {
  outcome: TemporalOutcome
  evidence: TemporalEvidence
}

interface BucketAcc {
  planId: string
  branchId: string
  bucket: TemporalRoundBucket
  matched: number
  fired: number
  phases: Map<string, number>
  shadowers: Map<string, number>
  games: Map<string, OutcomeSample>
  evidence: TemporalEvidence[]
}

interface OpponentBranchAcc {
  planId: string
  branchId: string
  opponent: string
  games: Map<string, OutcomeSample>
}

interface OscillationAcc {
  kind: TemporalOscillationKind
  planId: string
  primary: string
  secondary: string | null
  count: number
  rounds: Map<number, number>
  evidence: TemporalEvidence[]
}

interface IntentAcc {
  planId: string
  intentId: string
  firstEntrySum: number
  firstEntryCount: number
  entryGames: Set<string>
  dwellSteps: number
  dwellEpisodes: number
  scriptActivations: number
  scriptCompletions: number
  scriptInterruptions: number
  interruptionRounds: Map<number, number>
}

interface DivergenceAcc {
  planId: string
  opponent: string
  kind: "branch" | "intent"
  round: number
  counts: { win: Map<string, number>; loss: Map<string, number> }
  games: { win: Set<string>; loss: Set<string> }
}

interface Episode {
  intentId: string
  steps: number
  lastRound: number
  scriptSeen: boolean
  scriptCompleted: boolean
  scriptInterrupted: boolean
  interruptionRound: number | null
}

const LIMITATIONS = [
  "matched_count is a static replay when-cover estimate, not an execution-time candidate-feasibility count",
  "opening and script steps are not statically replayed; their fired counts may have no comparable static match",
  "conditional win rates and centered deltas are associational diagnostics, not causal effects",
  "draw and unfinished games count as non-wins in conditional win-rate denominators",
  "JS divergence uses empirical fired-branch/intent distributions within each plan-opponent-round slice",
]

function optionsOf(options: Partial<TemporalTelemetryOptions> | undefined): TemporalTelemetryOptions {
  const merged = { ...DEFAULT_TEMPORAL_TELEMETRY_OPTIONS, ...options }
  for (const [key, value] of Object.entries(merged)) {
    if (!Number.isFinite(value) || (key !== "centeredNegativeDeltaThreshold" && value < 0)) {
      throw new Error(`Invalid temporal telemetry option ${key}: ${value}`)
    }
  }
  if (merged.centeredNegativeDeltaThreshold > 0) throw new Error("centeredNegativeDeltaThreshold must be non-positive")
  for (const key of ["minSampleGames", "shadowMinMatched", "oscillationMinOccurrences", "divergenceMinGamesPerOutcome", "topK"] as const) {
    if (!Number.isSafeInteger(merged[key])) throw new Error(`${key} must be an integer`)
  }
  if (merged.topK < 1) throw new Error("topK must be positive")
  return merged
}

export function temporalRoundBucketOf(round: number): TemporalRoundBucket {
  if (round <= 1) return "R1"
  if (round === 2) return "R2"
  return "R3+"
}

function winOf(outcome: TemporalOutcome): number {
  return outcome === "win" ? 1 : 0
}

function ratio(wins: number, count: number): number | null {
  return count > 0 ? wins / count : null
}

function winsOf(samples: Iterable<OutcomeSample>): number {
  let wins = 0
  for (const sample of samples) wins += winOf(sample.outcome)
  return wins
}

function bump<K>(map: Map<K, number>, key: K, amount = 1): void {
  map.set(key, (map.get(key) ?? 0) + amount)
}

function evidenceOf(game: TemporalTelemetryGame, step: TemporalTelemetryStep, key?: string, intentId?: string): TemporalEvidence {
  return {
    gameId: game.gameId,
    ...(game.runId !== undefined ? { runId: game.runId } : {}),
    planId: game.planId,
    opponent: game.opponent,
    round: step.round,
    seq: step.seq,
    ...(key !== undefined ? { ruleKey: key } : {}),
    ...(intentId !== undefined ? { intentId } : {}),
  }
}

function noteEvidence(target: TemporalEvidence[], evidence: TemporalEvidence): void {
  if (target.length < 5) target.push(evidence)
}

function sortedRounds(map: ReadonlyMap<number, number>): TemporalRoundCount[] {
  return [...map.entries()]
    .map(([round, count]) => ({ round, count }))
    .sort((a, b) => b.count - a.count || a.round - b.round)
    .slice(0, 8)
}

function sortedRecord(map: ReadonlyMap<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort((a, b) => a[0].localeCompare(b[0])))
}

function branchOrder(bucket: TemporalRoundBucket): number {
  return TEMPORAL_ROUND_BUCKETS.indexOf(bucket)
}

function isOpeningPseudoBranch(branchId: string): boolean {
  return /(?:^|:)opening:0$/.test(branchId)
}

function compareEvidence(a: TemporalEvidence, b: TemporalEvidence): number {
  return a.gameId.localeCompare(b.gameId) || a.seq - b.seq
}

/**
 * Mutable only as an in-memory collection optimization. No external side effects.
 * Use this for large corpora; `aggregateTemporalTelemetry` is the pure convenience API.
 */
export class TemporalTelemetryAccumulator {
  private readonly config: TemporalTelemetryOptions
  private gameCount = 0
  private decisionCount = 0
  private staticMatchDecisionCount = 0
  private firedDecisionCount = 0
  private readonly planGames = new Map<string, Set<string>>()
  private readonly reached = new Map<TemporalRoundBucket, Map<string, OutcomeSample>>()
  private readonly buckets = new Map<string, BucketAcc>()
  private readonly opponentBaseline = new Map<string, Map<string, OutcomeSample>>()
  private readonly opponentBranches = new Map<string, OpponentBranchAcc>()
  private readonly oscillationMap = new Map<string, OscillationAcc>()
  private readonly intents = new Map<string, IntentAcc>()
  private readonly divergenceMap = new Map<string, DivergenceAcc>()

  constructor(options?: Partial<TemporalTelemetryOptions>) {
    this.config = optionsOf(options)
  }

  private bucketAcc(game: TemporalTelemetryGame, branchId: string, bucket: TemporalRoundBucket): BucketAcc {
    const key = `${game.planId}\0${branchId}\0${bucket}`
    let acc = this.buckets.get(key)
    if (acc === undefined) {
      acc = {
        planId: game.planId, branchId, bucket, matched: 0, fired: 0,
        phases: new Map(), shadowers: new Map(), games: new Map(), evidence: [],
      }
      this.buckets.set(key, acc)
    }
    return acc
  }

  private intentAcc(planId: string, intentId: string): IntentAcc {
    const key = `${planId}\0${intentId}`
    let acc = this.intents.get(key)
    if (acc === undefined) {
      acc = {
        planId, intentId, firstEntrySum: 0, firstEntryCount: 0, entryGames: new Set(),
        dwellSteps: 0, dwellEpisodes: 0, scriptActivations: 0, scriptCompletions: 0,
        scriptInterruptions: 0, interruptionRounds: new Map(),
      }
      this.intents.set(key, acc)
    }
    return acc
  }

  private oscillation(
    kind: TemporalOscillationKind,
    game: TemporalTelemetryGame,
    step: TemporalTelemetryStep,
    primary: string,
    secondary: string | null,
  ): void {
    if (kind !== "intent_switch" && (isOpeningPseudoBranch(primary)
      || (secondary !== null && isOpeningPseudoBranch(secondary)))) return
    const key = `${kind}\0${game.planId}\0${primary}\0${secondary ?? ""}`
    let acc = this.oscillationMap.get(key)
    if (acc === undefined) {
      acc = { kind, planId: game.planId, primary, secondary, count: 0, rounds: new Map(), evidence: [] }
      this.oscillationMap.set(key, acc)
    }
    acc.count++
    bump(acc.rounds, step.round)
    noteEvidence(acc.evidence, evidenceOf(game, step, primary, kind === "intent_switch" ? primary : undefined))
  }

  private divergence(game: TemporalTelemetryGame, step: TemporalTelemetryStep, kind: "branch" | "intent", category: string): void {
    const key = `${game.planId}\0${game.opponent}\0${kind}\0${step.round}`
    let acc = this.divergenceMap.get(key)
    if (acc === undefined) {
      acc = {
        planId: game.planId, opponent: game.opponent, kind, round: step.round,
        counts: { win: new Map(), loss: new Map() }, games: { win: new Set(), loss: new Set() },
      }
      this.divergenceMap.set(key, acc)
    }
    if (game.outcome === "win" || game.outcome === "loss") bump(acc.counts[game.outcome], category)
  }

  private divergenceGame(game: TemporalTelemetryGame, step: TemporalTelemetryStep, kind: "branch" | "intent"): void {
    const key = `${game.planId}\0${game.opponent}\0${kind}\0${step.round}`
    let acc = this.divergenceMap.get(key)
    if (acc === undefined) {
      acc = {
        planId: game.planId, opponent: game.opponent, kind, round: step.round,
        counts: { win: new Map(), loss: new Map() }, games: { win: new Set(), loss: new Set() },
      }
      this.divergenceMap.set(key, acc)
    }
    if (game.outcome === "win" || game.outcome === "loss") acc.games[game.outcome].add(game.gameId)
  }

  private closeEpisode(episode: Episode | null): void {
    if (episode === null) return
    const acc = this.intentAcc(this.currentPlanId, episode.intentId)
    acc.dwellSteps += episode.steps
    acc.dwellEpisodes++
    if (!episode.scriptSeen) return
    acc.scriptActivations++
    if (episode.scriptCompleted) {
      acc.scriptCompletions++
      return
    }
    acc.scriptInterruptions++
    bump(acc.interruptionRounds, episode.interruptionRound ?? episode.lastRound)
  }

  private currentPlanId = ""

  addGame(game: TemporalTelemetryGame): void {
    this.gameCount++
    this.currentPlanId = game.planId
    const planGames = this.planGames.get(game.planId) ?? new Set<string>()
    planGames.add(game.gameId)
    this.planGames.set(game.planId, planGames)
    const opponentKey = `${game.planId}\0${game.opponent}`
    const baseline = this.opponentBaseline.get(opponentKey) ?? new Map<string, OutcomeSample>()
    this.opponentBaseline.set(opponentKey, baseline)

    const steps = [...game.steps].sort((a, b) => a.seq - b.seq)
    const firstEntry = new Set<string>()
    let episode: Episode | null = null
    for (const step of steps) {
      this.decisionCount++
      const bucket = temporalRoundBucketOf(step.round)
      const sample: OutcomeSample = { outcome: game.outcome, evidence: evidenceOf(game, step) }
      const reached = this.reached.get(bucket) ?? new Map<string, OutcomeSample>()
      reached.set(game.gameId, sample)
      this.reached.set(bucket, reached)
      baseline.set(game.gameId, sample)

      if ((step.matchedBranches?.length ?? 0) > 0) this.staticMatchDecisionCount++
      const fired = step.firedBranchId ?? null
      if (fired !== null) this.firedDecisionCount++
      const branchIds = new Set<string>((step.matchedBranches ?? []).map((branch) => branch.branchId))
      if (fired !== null) branchIds.add(fired)
      for (const branchId of branchIds) {
        const acc = this.bucketAcc(game, branchId, bucket)
        bump(acc.phases, step.phase ?? "unknown")
        const matches = (step.matchedBranches ?? []).filter((branch) => branch.branchId === branchId)
        if (matches.length > 0) {
          acc.matched += matches.length
          for (const match of matches) {
            if (match.shadowedBy !== undefined && match.shadowedBy !== null && match.shadowedBy !== branchId) {
              bump(acc.shadowers, match.shadowedBy)
            }
          }
          noteEvidence(acc.evidence, evidenceOf(game, step, branchId))
        }
        if (fired === branchId) {
          acc.fired++
          acc.games.set(game.gameId, { outcome: game.outcome, evidence: evidenceOf(game, step, branchId) })
          noteEvidence(acc.evidence, evidenceOf(game, step, branchId))
          const oppKey = `${game.planId}\0${branchId}\0${game.opponent}`
          const opp = this.opponentBranches.get(oppKey) ?? { planId: game.planId, branchId, opponent: game.opponent, games: new Map<string, OutcomeSample>() }
          opp.games.set(game.gameId, { outcome: game.outcome, evidence: evidenceOf(game, step, branchId) })
          this.opponentBranches.set(oppKey, opp)
        }
      }

      this.divergenceGame(game, step, "branch")
      this.divergenceGame(game, step, "intent")
      if (fired !== null) this.divergence(game, step, "branch", fired)
      if (step.intentId != null) this.divergence(game, step, "intent", step.intentId)

      const intent = step.intentId ?? null
      const transitionStarts = step.intentTransition === "entry" || step.intentTransition === "edge"
      if (intent !== (episode === null ? null : episode.intentId) || (intent !== null && transitionStarts)) {
        this.closeEpisode(episode)
        episode = intent === null ? null : {
          intentId: intent, steps: 0, lastRound: step.round, scriptSeen: false,
          scriptCompleted: false, scriptInterrupted: false, interruptionRound: null,
        }
        if (intent !== null && !firstEntry.has(intent)) {
          firstEntry.add(intent)
          const acc = this.intentAcc(game.planId, intent)
          acc.firstEntrySum += step.round
          acc.firstEntryCount++
          acc.entryGames.add(game.gameId)
        }
      }
      if (episode !== null) {
        episode.steps++
        episode.lastRound = step.round
        for (const script of step.scriptEvents ?? []) {
          if (script.intentId !== undefined && script.intentId !== episode.intentId) continue
          episode.scriptSeen = true
          if (script.event === "exhausted" || script.event === "restart") episode.scriptCompleted = true
          if (script.event === "abort") {
            episode.scriptInterrupted = true
            episode.interruptionRound ??= step.round
          }
        }
      }
    }
    this.closeEpisode(episode)

    const branches = steps.map((step) => step.firedBranchId ?? "<fallback>")
    for (let i = 1; i < steps.length; i++) {
      if (branches[i] === branches[i - 1]) this.oscillation("self_loop", game, steps[i], branches[i], null)
      const previousIntent = steps[i - 1].intentId ?? "<none>"
      const currentIntent = steps[i].intentId ?? "<none>"
      if (previousIntent !== currentIntent) this.oscillation("intent_switch", game, steps[i], previousIntent, currentIntent)
    }
    for (let i = 2; i < steps.length; i++) {
      if (branches[i] === branches[i - 2] && branches[i] !== branches[i - 1]) {
        this.oscillation("two_step_cycle", game, steps[i], branches[i - 1], branches[i])
      }
    }
  }

  private buildBaselines(): TemporalBucketBaseline[] {
    return TEMPORAL_ROUND_BUCKETS.map((bucket) => {
      const samples = this.reached.get(bucket)?.values() ?? []
      const games = [...samples]
      return {
        round_bucket: bucket, sample_games: games.length, wins: winsOf(games),
        win_rate: ratio(winsOf(games), games.length),
      }
    })
  }

  private buildBucketStats(baselines: readonly TemporalBucketBaseline[]): TemporalBucketStat[] {
    const baselineByBucket = new Map(baselines.map((baseline) => [baseline.round_bucket, baseline]))
    return [...this.buckets.values()].map((acc): TemporalBucketStat => {
      const baseline = baselineByBucket.get(acc.bucket)!
      const sampleGames = acc.games.size
      const wins = winsOf(acc.games.values())
      const condWinRate = ratio(wins, sampleGames)
      const shadowing = [...acc.shadowers.entries()]
        .map(([branch_id, count]) => ({ branch_id, count }))
        .sort((a, b) => b.count - a.count || a.branch_id.localeCompare(b.branch_id))
        .slice(0, 2)
      return {
        planId: acc.planId, branch_id: acc.branchId, round_bucket: acc.bucket,
        matched_count: acc.matched, fired_count: acc.fired,
        shadowed_rate: acc.matched > 0 ? (acc.matched - acc.fired) / acc.matched : null,
        top_shadowing_branches: shadowing,
        phase_distribution: sortedRecord(acc.phases),
        cond_win_rate: condWinRate, sample_games: sampleGames, wins,
        bucket_win_rate: baseline.win_rate, bucket_sample_games: baseline.sample_games,
        delta_p: condWinRate !== null && baseline.win_rate !== null ? condWinRate - baseline.win_rate : null,
        evidence: [...acc.evidence].sort(compareEvidence).slice(0, 5),
      }
    }).sort((a, b) => a.planId.localeCompare(b.planId)
      || a.branch_id.localeCompare(b.branch_id)
      || branchOrder(a.round_bucket) - branchOrder(b.round_bucket))
  }

  private buildAliases(stats: readonly TemporalBucketStat[]): TemporalAliasAlert[] {
    const grouped = new Map<string, TemporalBucketStat[]>()
    for (const stat of stats) {
      const key = `${stat.planId}\0${stat.branch_id}`
      const group = grouped.get(key) ?? []
      group.push(stat)
      grouped.set(key, group)
    }
    const alerts: TemporalAliasAlert[] = []
    for (const group of grouped.values()) {
      for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
        const left = group[i]
        const right = group[j]
        if (left.sample_games < this.config.minSampleGames || right.sample_games < this.config.minSampleGames) continue
        if (left.delta_p === null || right.delta_p === null) continue
        const difference = Math.abs(left.delta_p - right.delta_p)
        if (difference < this.config.temporalDeltaThreshold) continue
        alerts.push({
          planId: left.planId, ruleKey: left.branch_id,
          left_bucket: left.round_bucket, right_bucket: right.round_bucket,
          left_delta_p: left.delta_p, right_delta_p: right.delta_p,
          delta_difference: difference, left_sample_games: left.sample_games, right_sample_games: right.sample_games,
          evidence: [...left.evidence, ...right.evidence].sort(compareEvidence).slice(0, 5),
        })
      }
    }
    return alerts.sort((a, b) => b.delta_difference - a.delta_difference
      || a.planId.localeCompare(b.planId) || a.ruleKey.localeCompare(b.ruleKey))
  }

  private buildOpponentConflicts(): OpponentConflictAlert[] {
    const grouped = new Map<string, OpponentBranchAcc[]>()
    for (const acc of this.opponentBranches.values()) {
      const key = `${acc.planId}\0${acc.branchId}`
      const group = grouped.get(key) ?? []
      group.push(acc)
      grouped.set(key, group)
    }
    const alerts: OpponentConflictAlert[] = []
    for (const [key, group] of grouped) {
      const slices: OpponentConflictSlice[] = []
      for (const acc of group) {
        if (acc.games.size < this.config.minSampleGames) continue
        const baselineGames = this.opponentBaseline.get(`${acc.planId}\0${acc.opponent}`) ?? new Map<string, OutcomeSample>()
        const baselineRate = ratio(winsOf(baselineGames.values()), baselineGames.size)
        const condRate = ratio(winsOf(acc.games.values()), acc.games.size)
        if (baselineRate === null || condRate === null) continue
        slices.push({
          opponent: acc.opponent, cond_win_rate: condRate, baseline_win_rate: baselineRate,
          delta_p: condRate - baselineRate, sample_games: acc.games.size,
          sample_game_ids: [...acc.games.keys()].sort().slice(0, 5),
        })
      }
      const positive = slices.filter((slice) => slice.delta_p >= this.config.opponentConflictThreshold)
      const negative = slices.filter((slice) => slice.delta_p <= -this.config.opponentConflictThreshold)
      if (positive.length === 0 || negative.length === 0) continue
      const deltas = slices.map((slice) => slice.delta_p)
      const [planId, ruleKey] = key.split("\0")
      alerts.push({
        planId, ruleKey, delta_range: Math.max(...deltas) - Math.min(...deltas),
        positive_opponents: positive.map((slice) => slice.opponent).sort(),
        negative_opponents: negative.map((slice) => slice.opponent).sort(),
        slices: slices.sort((a, b) => b.delta_p - a.delta_p || a.opponent.localeCompare(b.opponent)),
      })
    }
    return alerts.sort((a, b) => b.delta_range - a.delta_range
      || a.planId.localeCompare(b.planId) || a.ruleKey.localeCompare(b.ruleKey))
  }

  private buildDivergence(): TemporalDivergenceAlert[] {
    const alerts: TemporalDivergenceAlert[] = []
    for (const acc of this.divergenceMap.values()) {
      if (acc.games.win.size < this.config.divergenceMinGamesPerOutcome
        || acc.games.loss.size < this.config.divergenceMinGamesPerOutcome) continue
      const categories = new Set([...acc.counts.win.keys(), ...acc.counts.loss.keys()])
      const winTotal = [...acc.counts.win.values()].reduce((sum, count) => sum + count, 0)
      const lossTotal = [...acc.counts.loss.values()].reduce((sum, count) => sum + count, 0)
      if (winTotal === 0 || lossTotal === 0) continue
      let divergence = 0
      const rows: DivergenceCategory[] = []
      for (const category of categories) {
        const winCount = acc.counts.win.get(category) ?? 0
        const lossCount = acc.counts.loss.get(category) ?? 0
        const p = winCount / winTotal
        const q = lossCount / lossTotal
        const midpoint = (p + q) / 2
        if (p > 0) divergence += 0.5 * p * Math.log(p / midpoint)
        if (q > 0) divergence += 0.5 * q * Math.log(q / midpoint)
        rows.push({ key: category, win_count: winCount, loss_count: lossCount, win_share: p, loss_share: q })
      }
      if (divergence < this.config.divergenceMinValue) continue
      alerts.push({
        planId: acc.planId, opponent: acc.opponent, kind: acc.kind, round: acc.round,
        js_divergence: divergence, normalized_js_divergence: divergence / Math.log(2),
        win_sample_games: acc.games.win.size, loss_sample_games: acc.games.loss.size,
        top_categories: rows.sort((a, b) => Math.abs(b.win_share - b.loss_share) - Math.abs(a.win_share - a.loss_share)
          || a.key.localeCompare(b.key)).slice(0, 3),
        win_game_ids: [...acc.games.win].sort().slice(0, 5),
        loss_game_ids: [...acc.games.loss].sort().slice(0, 5),
      })
    }
    return alerts.sort((a, b) => b.js_divergence - a.js_divergence
      || a.planId.localeCompare(b.planId) || a.opponent.localeCompare(b.opponent)
      || a.kind.localeCompare(b.kind) || a.round - b.round)
  }

  build(): TemporalTelemetryReport {
    const baselines = this.buildBaselines()
    const bucketStats = this.buildBucketStats(baselines)
    const temporalAliasesAll = this.buildAliases(bucketStats)
    const highShadowingCandidates = bucketStats.filter((stat): stat is TemporalBucketStat & { shadowed_rate: number } =>
      stat.shadowed_rate !== null && stat.matched_count >= this.config.shadowMinMatched
      && stat.shadowed_rate >= this.config.shadowRateThreshold)
      .map((stat): HighShadowAlert => ({
        planId: stat.planId, ruleKey: stat.branch_id, round_bucket: stat.round_bucket,
        matched_count: stat.matched_count, fired_count: stat.fired_count, shadowed_rate: stat.shadowed_rate,
        top_shadowing_branches: stat.top_shadowing_branches, evidence: stat.evidence,
      }))
      .sort((a, b) => (b.matched_count - b.fired_count) - (a.matched_count - a.fired_count)
        || b.shadowed_rate - a.shadowed_rate || a.ruleKey.localeCompare(b.ruleKey))
    const highShadowingAll = highShadowingCandidates.filter((row) => row.top_shadowing_branches.length > 0)
    const thenMissDominatedAll = highShadowingCandidates.filter((row) => row.top_shadowing_branches.length === 0)
    const oscillationsAll = [...this.oscillationMap.values()]
      .filter((acc) => acc.count >= this.config.oscillationMinOccurrences)
      .map((acc): TemporalOscillationAlert => ({
        kind: acc.kind, planId: acc.planId, ruleKey: acc.primary, otherKey: acc.secondary,
        count: acc.count, rounds: sortedRounds(acc.rounds), evidence: [...acc.evidence].sort(compareEvidence).slice(0, 5),
      }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)
        || a.planId.localeCompare(b.planId) || a.ruleKey.localeCompare(b.ruleKey))
    const opponentConflictsAll = this.buildOpponentConflicts()
    const divergenceAll = this.buildDivergence()

    const eligibleRaw = bucketStats.filter((stat) => stat.sample_games >= this.config.minSampleGames
      && stat.cond_win_rate !== null && stat.cond_win_rate <= this.config.rawCondWinRateThreshold)
    const centered = bucketStats.filter((stat) => stat.sample_games >= this.config.minSampleGames
      && stat.delta_p !== null && stat.delta_p <= this.config.centeredNegativeDeltaThreshold)
    const rawOnly = eligibleRaw.filter((stat) => stat.delta_p !== null && stat.delta_p > this.config.centeredNegativeDeltaThreshold)
      .sort((a, b) => (b.delta_p ?? 0) - (a.delta_p ?? 0) || a.planId.localeCompare(b.planId))

    const intentProfiles = [...this.intents.values()].map((acc): TemporalIntentProfile => {
      const planGames = this.planGames.get(acc.planId)?.size ?? 0
      return {
        planId: acc.planId, intentId: acc.intentId,
        first_entry_round: ratio(acc.firstEntrySum, acc.firstEntryCount),
        mean_dwell_steps: ratio(acc.dwellSteps, acc.dwellEpisodes),
        entry_games: acc.entryGames.size, plan_games: planGames,
        entry_rate: planGames > 0 ? acc.entryGames.size / planGames : 0,
        dwell_episodes: acc.dwellEpisodes,
        script_activations: acc.scriptActivations, script_completions: acc.scriptCompletions,
        script_completion_rate: ratio(acc.scriptCompletions, acc.scriptActivations),
        script_interruptions: acc.scriptInterruptions,
        interruption_round_distribution: sortedRounds(acc.interruptionRounds),
      }
    }).sort((a, b) => a.planId.localeCompare(b.planId) || a.intentId.localeCompare(b.intentId))

    const topK = this.config.topK
    // Keep a bounded Top-K per diagnostic subtype so frequent self-loops or
    // branch rows cannot starve two-step cycles / intent views out of the report.
    const oscillations = (["self_loop", "two_step_cycle", "intent_switch"] as const)
      .flatMap((kind) => oscillationsAll.filter((row) => row.kind === kind).slice(0, topK))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)
        || a.planId.localeCompare(b.planId) || a.ruleKey.localeCompare(b.ruleKey))
    const divergence = (["branch", "intent"] as const)
      .flatMap((kind) => divergenceAll.filter((row) => row.kind === kind).slice(0, topK))
      .sort((a, b) => b.js_divergence - a.js_divergence
        || a.planId.localeCompare(b.planId) || a.opponent.localeCompare(b.opponent)
        || a.kind.localeCompare(b.kind) || a.round - b.round)
    return {
      schema: "temporal-telemetry/1", config: this.config,
      gameCount: this.gameCount, decisionCount: this.decisionCount,
      staticMatchDecisionCount: this.staticMatchDecisionCount, firedDecisionCount: this.firedDecisionCount,
      bucketBaselines: baselines, bucketStats,
      temporalAliases: temporalAliasesAll.slice(0, topK),
      highShadowing: highShadowingAll.slice(0, topK),
      thenMissDominated: thenMissDominatedAll.slice(0, topK),
      oscillations,
      intentProfiles,
      opponentConflicts: opponentConflictsAll.slice(0, topK),
      divergence,
      scapegoatComparison: {
        definition: "raw: cond_win_rate <= configured absolute threshold; centered: delta_p <= configured negative threshold; raw-only is a de-scapegoating proxy, not a proven causal false positive",
        raw_alarm_count: eligibleRaw.length, centered_alarm_count: centered.length,
        raw_only_alarm_count: rawOnly.length,
        raw_only_alarm_rate: ratio(rawOnly.length, eligibleRaw.length),
        raw_only_examples: rawOnly.slice(0, topK),
      },
      alertTotals: {
        temporalAliases: temporalAliasesAll.length, highShadowing: highShadowingAll.length,
        thenMissDominated: thenMissDominatedAll.length,
        oscillations: oscillationsAll.length, opponentConflicts: opponentConflictsAll.length,
        divergence: divergenceAll.length,
      },
      limitations: [...LIMITATIONS],
    }
  }
}

/** Pure deterministic aggregation over any iterable corpus. */
export function aggregateTemporalTelemetry(
  games: Iterable<TemporalTelemetryGame>,
  options?: Partial<TemporalTelemetryOptions>,
): TemporalTelemetryReport {
  const accumulator = new TemporalTelemetryAccumulator(options)
  for (const game of games) accumulator.addGame(game)
  return accumulator.build()
}

/** Jensen-Shannon divergence in nats for callers that need a standalone check. */
export function jensenShannonDivergence(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): number {
  const leftTotal = Object.values(left).reduce((sum, value) => sum + value, 0)
  const rightTotal = Object.values(right).reduce((sum, value) => sum + value, 0)
  if (leftTotal <= 0 || rightTotal <= 0) return 0
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  let result = 0
  for (const key of keys) {
    const p = (left[key] ?? 0) / leftTotal
    const q = (right[key] ?? 0) / rightTotal
    const midpoint = (p + q) / 2
    if (p > 0) result += 0.5 * p * Math.log(p / midpoint)
    if (q > 0) result += 0.5 * q * Math.log(q / midpoint)
  }
  return result
}

function fixed(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3)
}

/** A deterministic mixed-language token heuristic: ASCII ≈ 4 chars/token, other chars ≈ 1/token. */
export function estimateTemporalSummaryTokens(text: string): number {
  let estimate = 0
  for (const char of text) estimate += char.codePointAt(0)! <= 0x7f ? 0.25 : 1
  return Math.ceil(estimate)
}

/** Render only Top-K alerts; the sparse bucket matrix never enters the reflection summary. */
export function formatTemporalTelemetrySummary(
  report: TemporalTelemetryReport,
  options?: Partial<TemporalSummaryFormatOptions>,
): TemporalSummaryText {
  const maxChars = options?.maxChars ?? 6000
  const topK = options?.topK ?? 5
  if (!Number.isSafeInteger(maxChars) || maxChars < 1) throw new Error("maxChars must be a positive integer")
  if (!Number.isSafeInteger(topK) || topK < 1) throw new Error("topK must be a positive integer")
  const included = { temporalAliases: 0, highShadowing: 0, thenMissDominated: 0, oscillations: 0, opponentConflicts: 0, divergence: 0 }
  const lines: string[] = [
    `# Temporal telemetry: games=${report.gameCount}, decisions=${report.decisionCount}`,
    `Static matched decisions=${report.staticMatchDecisionCount}; matched_count is a coverage estimate, not causal evidence.`,
  ]
  const sections: Array<{ key: keyof typeof included; title: string; rows: string[] }> = [
    {
      key: "temporalAliases", title: "Time-aliased branches",
      rows: report.temporalAliases.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.ruleKey} ${row.left_bucket}/${row.right_bucket}: Δ=${fixed(row.left_delta_p)}/${fixed(row.right_delta_p)}, |ΔΔ|=${fixed(row.delta_difference)}, n=${row.left_sample_games}/${row.right_sample_games}`),
    },
    {
      key: "highShadowing", title: "Priority-shadowed branches",
      rows: report.highShadowing.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.ruleKey} ${row.round_bucket}: matched=${row.matched_count}, fired=${row.fired_count}, shadowed=${fixed(row.shadowed_rate)}, by=${row.top_shadowing_branches.map((item) => `${item.branch_id}(${item.count})`).join(",") || "unknown"}`),
    },
    {
      key: "thenMissDominated", title: "thenMiss-dominated / infeasible candidates (no upstream shadower)",
      rows: report.thenMissDominated.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.ruleKey} ${row.round_bucket}: matched=${row.matched_count}, fired=${row.fired_count}, thenMissDominated=${fixed(row.shadowed_rate)}; inspect candidate feasibility, not priority`),
    },
    {
      key: "oscillations", title: "Short-cycle oscillations",
      rows: report.oscillations.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.kind} ${row.ruleKey}${row.otherKey === null ? "" : ` ↔ ${row.otherKey}`}: count=${row.count}, rounds=${row.rounds.slice(0, 3).map((item) => `${item.round}(${item.count})`).join(",")}`),
    },
    {
      key: "opponentConflicts", title: "Cross-opponent conflicts",
      rows: report.opponentConflicts.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.ruleKey}: range=${fixed(row.delta_range)}, positive=${row.positive_opponents.join(",")}, negative=${row.negative_opponents.join(",")}, n=${row.slices.map((slice) => `${slice.opponent}:${slice.sample_games}`).join("/")}`),
    },
    {
      key: "divergence", title: "Win/loss trajectory divergence",
      rows: report.divergence.slice(0, topK).map((row) =>
        `- ${row.planId} ${row.opponent} ${row.kind} round=${row.round}: JS=${fixed(row.js_divergence)}, normalized=${fixed(row.normalized_js_divergence)}, win/loss n=${row.win_sample_games}/${row.loss_sample_games}, top=${row.top_categories[0]?.key ?? "n/a"}`),
    },
  ]
  let truncated = false
  let used = lines.join("\n").length
  for (const section of sections) {
    if (section.rows.length === 0) continue
    const candidateLines = [`\n## ${section.title}`, ...section.rows]
    for (const line of candidateLines) {
      if (used + line.length + 1 > maxChars) {
        truncated = true
        break
      }
      lines.push(line)
      used += line.length + 1
      if (line.startsWith("- ")) included[section.key]++
    }
  }
  for (const [key, total] of Object.entries(report.alertTotals)) {
    if (included[key as keyof typeof included] < Math.min(total, topK)) truncated = true
  }
  let text = lines.join("\n")
  if (text.length > maxChars) {
    text = text.slice(0, maxChars)
    truncated = true
  }
  return {
    text, charCount: text.length, estimatedTokens: estimateTemporalSummaryTokens(text),
    truncated, included,
  }
}
