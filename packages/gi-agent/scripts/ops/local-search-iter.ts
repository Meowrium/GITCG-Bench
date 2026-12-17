// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import { deriveGameSeeds } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runPlanBatch, type PlanBatchConfig } from '../../src/runtime/plan-oneshot/batch-runner.js'
import { chatCompletion } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { BudgetLedger } from '../../src/runtime/plan-oneshot/evolution/v3-budget.js'
import type { GamePlanV1, LocalSearchV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import { applyReflectLineage } from '../../src/runtime/plan-oneshot/plan-lineage.js'
import { applyPlanPatch, parsePlanPatchCommand, type PatchPlanTarget } from '../../src/runtime/plan-oneshot/plan-patch.js'
import { loadPortfolioWithValidation, type ResolvedPortfolio } from '../../src/runtime/plan-oneshot/portfolio.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import { computePlanId, validateGamePlan } from '../../src/runtime/plan-oneshot/validate.js'
import { guardLoopback } from './stage1-frozen-mock.js'
import { checkInputs, json, MOCK, OPPONENTS, PKG, POLICY, RATING, save, sha, type Opponent } from './stage1-frozen-design.js'
import {
  devSeedsOf,
  FROZEN_COMBO,
  FROZEN_GAME_VERSION,
  FROZEN_OWN_DECK_CODE,
  REFERENCE_OPPONENTS,
  WARMUP_SEEDS,
} from './v4-turn-solver-pairing.js'

const SCHEMA = 'local-search-iter/1'
const OUT_REL = 'output/local-search-iter-01'
const ROUNDS = ['r0', 'r1', 'r2'] as const
type RoundId = typeof ROUNDS[number]
type EvalArmId = 'base' | RoundId

export const EVIDENCE_SEEDS = Array.from({ length: 8 }, (_, i) => 1_850_000_001 + i)
export const RATING_SEEDS = Array.from({ length: 16 }, (_, i) => 1_860_000_001 + i)
export const MOCK_EVIDENCE_SEEDS = [1_870_000_001]
export const MOCK_RATING_SEEDS = [1_870_000_002]
const RELAXED_AB_SEEDS = Array.from({ length: 16 }, (_, i) => 1_810_000_001 + i)

const LS_POLICY = {
  model: POLICY.model,
  endpoint: POLICY.endpoint,
  pricing: POLICY.pricing,
  temperature: POLICY.temperature,
  modelSeed: POLICY.modelSeed,
  maxOutputTokens: 65_536,
  thinking: true,
  reasoningEffort: 'max' as const,
  timeoutMs: 1_200_000,
  maxAttemptsPerRound: 2,
  maxCalls: 6,
  maxRepairFeedbackBytes: POLICY.maxRepairFeedbackBytes,
}

const data = getData(FROZEN_GAME_VERSION)
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

function bootstrap95(xs: readonly number[]) {
  if (xs.length === 0) return [0, 0] as const
  let state = 20261210
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  const draws = Array.from({ length: 10_000 }, () => mean(xs.map(() => xs[Math.floor(next() * xs.length)]!))).sort((a, b) => a - b)
  return [draws[249]!, draws[9749]!] as const
}

function allDerivedSeeds(raws: readonly number[]): Set<number> {
  const s = new Set<number>()
  for (const r of raws) {
    s.add(r)
    const { dice, search, shuffle, policy } = deriveGameSeeds(r).seeds
    s.add(dice).add(search)
    for (const x of shuffle) s.add(x)
    for (const x of policy) s.add(x)
  }
  return s
}

export async function verifySeedIsolation() {
  await checkInputs()
  const ev = allDerivedSeeds(EVIDENCE_SEEDS)
  const rt = allDerivedSeeds(RATING_SEEDS)
  const mk = allDerivedSeeds([...MOCK_EVIDENCE_SEEDS, ...MOCK_RATING_SEEDS])
  const hist = allDerivedSeeds([
    ...RATING,
    ...MOCK,
    ...RELAXED_AB_SEEDS,
    ...WARMUP_SEEDS,
    ...devSeedsOf(),
  ])
  for (const x of ev) {
    assert.ok(!rt.has(x), `seed collision between evidence and rating: ${x}`)
    assert.ok(!mk.has(x), `seed collision between evidence and mock: ${x}`)
    assert.ok(!hist.has(x), `seed collision between evidence and historical: ${x}`)
  }
  for (const x of rt) {
    assert.ok(!mk.has(x), `seed collision between rating and mock: ${x}`)
    assert.ok(!hist.has(x), `seed collision between rating and historical: ${x}`)
  }
  for (const x of mk) {
    assert.ok(!hist.has(x), `seed collision between mock and historical: ${x}`)
  }
}

interface GameEvalRow {
  arm: EvalArmId
  pool: 'evidence' | 'rating'
  opponent: Opponent
  seed: number
  seat: 0 | 1
  score: number
  rounds: number
  actionCount: number
  lsTriggerCount: number
  lsRanCount: number
  lsOverrideCount: number
  lsTotalNodes: number
  lsTotalDurationMs: number
  lsTransitions: Record<string, number>
  covenantCasts: number
  covenantEndNoLiben: number
  covenantEndWithLiben: number
  sampleOverrides: Array<{
    round: number
    trigger: string
    baseline: string
    chosen: string
    margin: number | null
    seq: string[]
  }>
}

function summarizeActionEntry(e: PlanTraceFile['entries'][number]): string {
  const c = e.chosen
  if (!c) return 'none'
  if (c.actionCase === 'playCard') return `playCard:${c.cardDefId ?? 0}`
  if (c.actionCase === 'useSkill') return `useSkill:${c.skillDefId ?? 0}`
  if (c.actionCase === 'switchActive') return `switchActive:${c.characterDefId ?? 0}`
  if (c.actionCase === 'elementalTuning') return `elementalTuning:${c.removedCardDefId ?? 0}`
  return c.actionCase
}

function analyzeGameTrace(
  trace: PlanTraceFile,
  arm: EvalArmId,
  pool: 'evidence' | 'rating',
  opponent: Opponent,
  seed: number,
  seat: 0 | 1,
  score: number,
  rounds: number,
): GameEvalRow {
  const acts = trace.entries.filter(e => e.method === 'action')
  let lsTriggerCount = 0
  let lsRanCount = 0
  let lsOverrideCount = 0
  let lsTotalNodes = 0
  let lsTotalDurationMs = 0
  let covenantCasts = 0
  let covenantEndNoLiben = 0
  let covenantEndWithLiben = 0
  const lsTransitions: Record<string, number> = {}
  const sampleOverrides: GameEvalRow['sampleOverrides'] = []

  for (let i = 0; i < acts.length; i++) {
    const e = acts[i]!
    const ls = e.localSearch
    if (ls) {
      if (ls.trigger) lsTriggerCount++
      if (ls.ran) {
        lsRanCount++
        lsTotalNodes += ls.nodesExpanded
        lsTotalDurationMs += ls.durationMs
      }
      if (ls.overridden) {
        lsOverrideCount++
        const k = `${ls.baselineActionCase} -> ${summarizeActionEntry(e)}`
        lsTransitions[k] = (lsTransitions[k] ?? 0) + 1
        if (sampleOverrides.length < 4) {
          sampleOverrides.push({
            round: e.round,
            trigger: ls.trigger ?? 'unknown',
            baseline: ls.baselineActionCase,
            chosen: summarizeActionEntry(e),
            margin: ls.margin,
            seq: ls.bestSequenceCases ?? [],
          })
        }
      }
    }
    if (e.chosen?.actionCase === 'playCard' && e.chosen.cardDefId === 330002) {
      covenantCasts++
      const next = acts[i + 1]
      if (next && next.round === e.round && next.chosen?.actionCase === 'declareEnd') {
        let hasLiben = false
        try {
          const st = JSON.parse(e.stateSignature ?? '{}') as { player?: Array<{ support?: Array<{ definitionId?: number }> }> }
          const sups = st.player?.[trace.side]?.support ?? []
          hasLiben = sups.some(s => s.definitionId === 322008 || s.definitionId === 321011)
        } catch {
          // ignore
        }
        if (hasLiben) covenantEndWithLiben++
        else covenantEndNoLiben++
      }
    }
  }

  return {
    arm,
    pool,
    opponent,
    seed,
    seat,
    score,
    rounds,
    actionCount: acts.length,
    lsTriggerCount,
    lsRanCount,
    lsOverrideCount,
    lsTotalNodes,
    lsTotalDurationMs,
    lsTransitions,
    covenantCasts,
    covenantEndNoLiben,
    covenantEndWithLiben,
    sampleOverrides,
  }
}

function summarizeArm(rows: readonly GameEvalRow[]) {
  const transitions: Record<string, number> = {}
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.lsTransitions)) transitions[k] = (transitions[k] ?? 0) + v
  }
  const lsRanCount = rows.reduce((s, r) => s + r.lsRanCount, 0)
  const lsTotalNodes = rows.reduce((s, r) => s + r.lsTotalNodes, 0)
  const lsTotalDurationMs = rows.reduce((s, r) => s + r.lsTotalDurationMs, 0)
  return {
    games: rows.length,
    scoreRate: mean(rows.map(r => r.score)),
    wins: rows.filter(r => r.score === 1).length,
    draws: rows.filter(r => r.score === 0.5).length,
    losses: rows.filter(r => r.score === 0).length,
    avgRounds: mean(rows.map(r => r.rounds)),
    actionCount: rows.reduce((s, r) => s + r.actionCount, 0),
    lsTriggerCount: rows.reduce((s, r) => s + r.lsTriggerCount, 0),
    lsRanCount,
    lsOverrideCount: rows.reduce((s, r) => s + r.lsOverrideCount, 0),
    meanNodesPerSearch: lsRanCount > 0 ? lsTotalNodes / lsRanCount : 0,
    meanMsPerSearch: lsRanCount > 0 ? lsTotalDurationMs / lsRanCount : 0,
    topTransitions: Object.entries(transitions).sort((a, b) => b[1] - a[1]).slice(0, 10),
    covenantCasts: rows.reduce((s, r) => s + r.covenantCasts, 0),
    covenantEndNoLiben: rows.reduce((s, r) => s + r.covenantEndNoLiben, 0),
    covenantEndWithLiben: rows.reduce((s, r) => s + r.covenantEndWithLiben, 0),
  }
}

function comparePair(rows: readonly GameEvalRow[], seeds: readonly number[], a: EvalArmId, b: EvalArmId) {
  const map = new Map<string, number>()
  for (const r of rows) map.set(`${r.arm}|${r.opponent}|${r.seed}|${r.seat}`, r.score)
  const perOpp = (opps: readonly Opponent[], arm: EvalArmId) =>
    seeds.map(s => mean(opps.flatMap(o => [0, 1].map(seat => map.get(`${arm}|${o}|${s}|${seat}`)!))))
  const compareOpps = (opps: readonly Opponent[]) => {
    const xs = perOpp(opps, a)
    const ys = perOpp(opps, b)
    const deltas = ys.map((v, i) => v - xs[i]!)
    return {
      gamesPerArm: seeds.length * opps.length * 2,
      seedClusters: seeds.length,
      baselineScore: mean(xs),
      candidateScore: mean(ys),
      delta: mean(deltas),
      paired95: bootstrap95(deltas),
    }
  }
  return {
    pair: `${b} - ${a}`,
    overall: compareOpps(OPPONENTS),
    perOpponent: Object.fromEntries(OPPONENTS.map(o => [o, compareOpps([o])])),
  }
}

function buildSystemPrompt(): string {
  return [
    'You are designing and iteratively tuning ONLY the declarative zero-omniscience `localSearch` component of an already-strong frozen Genius Invokation TCG strategy portfolio.',
    '',
    '## Hard Constraints',
    '- Base rules, phases, intents, opening rules, selectCard, handPolicy, onDefeatChooseActive, fallback, and all single-opponent layers are FROZEN.',
    '- Output strictly a single JSON patch object with ONLY key `"ops"` containing ONE `"revise_local_search"` op targeting `"layer": "general"`.',
    '- Do NOT emit markdown prose outside JSON. Valid output schema:',
    '  {"ops":[{"op":"revise_local_search","layer":"general","localSearch":{...},"reason":"...","falsifiableClaim":"..."}]}',
    '',
    '## LocalSearchV1 Schema & Bounds',
    '- `enabled`: boolean',
    '- `triggers`: non-empty array of `"on_action" | "on_rule_match" | "on_fallback" | "on_dice_producer"`',
    '  - `on_dice_producer`: triggers when baseline chose an immediate dice generator like Covenant of Rock (`330002`).',
    '  - `on_rule_match` / `on_fallback` / `on_action`: triggers on rule match, fallback, or any action.',
    '- `when?`: optional array of condition objects `{ field, op, value }` using standard plan fields (`dice.total`, `round`, etc.).',
    '- `maxDepth`: integer in `[1, 3]` (lookahead plies).',
    '- `beamWidth`: integer in `[1, 4]`.',
    '- `maxNodes`: integer in `[1, 24]` (total expanded search nodes per decision; keep modest so runtime stays fast).',
    '- `maxSearchesPerGame?`: integer in `[1, 16]` (default `8`, cap on searches executed per game; pair with targeted triggers / `when` guards so high-leverage turns use the budget).',
    '- `fastChainLimit?`: integer in `[0, 2]` (extra fast-action extensions at horizon).',
    '- `includeOpponentReply?`: boolean (if true, simulates 1 greedy public-view opponent reply on top-2 candidate leaves ending on opponent turn).',
    '- `overrideMargin?`: number `>= 0` (candidate must beat baseline backed-up leaf score by strictly `> overrideMargin` to override).',
    '- `candidateKinds?`: optional non-empty subset of `["useSkill","playCard","switchActive","elementalTuning","declareEnd"]`.',
    '- `pruning?`: `{ "skipWastedDiceProducers"?: boolean, "pruneUselessTuning"?: boolean, "noImmediateSwitchBack"?: boolean }`',
    '  - `skipWastedDiceProducers`: if a dice-producer gain leaves dice unspent at the leaf without Liben (`322008`), treats remaining dice as wasted (`usableSelfDice=0`, `wastedSelfDice=dice.length`).',
    '  - `pruneUselessTuning`: prunes `elementalTuning` when non-tuning combat/card actions are available.',
    '  - `noImmediateSwitchBack`: avoids switching to a character already switched to in the same macro sequence.',
    '- `leafWeights` (required, >= 1 key, finite numbers in `[-1000, 1000]`):',
    '  - `hpDiff`: net alive character HP (`self - opp`)',
    '  - `killDiff`: dead opponent chars minus dead self chars',
    '  - `energyDiff`: capped alive energy (`self - opp`)',
    '  - `shieldDiff`: alive + active combat shield (`self - opp`)',
    '  - `summonDiff`: summon count (`self - opp`)',
    '  - `supportDiff`: support count (`self - opp`)',
    '  - `diceDiff`: remaining usable dice if `!self.declaredEnd` (`self - opp`)',
    '  - `alignedDiceDiff`: omni + active-element matching usable dice (`self - oppOpp`)',
    '  - `handDiff`: hand count (`self - opp`)',
    '  - `oppAuraBonus`: `1` if opponent active has an elemental aura attached',
    '  - `wastedDicePenalty`: **MUST BE >= 0** (subtracted per leftover wasted die on `declaredEnd` without Liben `322008`, or unspent producer dice under `skipWastedDiceProducers`)',
    '  - `diceGainUtilizationBonus`: `1` if sequence played a dice producer AND subsequently spent dice on a `useSkill` or non-producer `playCard`.',
    '',
    '## Zero-Omniscience Property',
    '- Search executes on strictly public state (`openPublicCloneFromView`); hidden opponent cards/deck are never read.',
  ].join('\n')
}

function buildRound0UserPrompt(): string {
  return [
    'Round r0: Author the initial `localSearch` component for the frozen V3 Raiden-Shenhe-Chongyun deck (`e26049cb0892`).',
    '',
    'Key tactical behaviors to target:',
    '1. Avoid casting `330002` (Covenant of Rock) at `0` dice just to declare end and waste both the card and 2 dice when Liben (`322008`) is absent and no follow-up skill/card spends those dice — UNLESS Liben is present or a real follow-up action uses them.',
    '2. Compare skill / fast card / switch / elemental tuning / declareEnd lookahead chains cleanly without overfitting noise (use sensible weights and `overrideMargin > 0` so overrides occur only for clear tactical/value gains, or focus triggers where greedy rules misfire).',
    '3. Keep `maxNodes` within budget (`<= 24`), `beamWidth <= 4`, and use targeted triggers / `when` / `maxSearchesPerGame` cleanly so execution latency stays fast across hundreds of games.',
    '',
    'Return ONLY `{"ops":[{"op":"revise_local_search","layer":"general","localSearch":{...},"reason":"...","falsifiableClaim":"..."}]}`.',
  ].join('\n')
}

function buildReflectUserPrompt(args: {
  round: 'r1' | 'r2'
  currentConfig: LocalSearchV1 | undefined
  priorRounds: Array<{
    round: string
    config: LocalSearchV1 | undefined
    summary: ReturnType<typeof summarizeArm>
    vsBase: ReturnType<typeof comparePair>
  }>
  latestRows: readonly GameEvalRow[]
}): string {
  const baseSummary = args.priorRounds.find(r => r.round === 'base')?.summary
  const lossesWithOverrides = args.latestRows
    .filter(r => r.score < 1 && r.sampleOverrides.length > 0)
    .slice(0, 6)
    .map(r => ({
      opponent: r.opponent,
      seed: r.seed,
      seat: r.seat,
      score: r.score,
      rounds: r.rounds,
      covenantEndNoLiben: r.covenantEndNoLiben,
      overrides: r.sampleOverrides,
    }))
  const wastedGames = args.latestRows
    .filter(r => r.covenantEndNoLiben > 0)
    .slice(0, 6)
    .map(r => ({
      opponent: r.opponent,
      seed: r.seed,
      seat: r.seat,
      score: r.score,
      covenantEndNoLiben: r.covenantEndNoLiben,
    }))

  return [
    `Round ${args.round}: Revise \`localSearch\` on \`general\` based on real 64-game paired evidence below.`,
    '',
    'Current `general.localSearch`:',
    JSON.stringify(args.currentConfig ?? null, null, 2),
    '',
    'Baseline summary:',
    JSON.stringify(baseSummary ?? null, null, 2),
    '',
    'Candidate round summaries & paired comparisons vs base:',
    JSON.stringify(args.priorRounds.filter(r => r.round !== 'base'), null, 2),
    '',
    'Sample losing/drawn games with `localSearch` overrides:',
    JSON.stringify(lossesWithOverrides, null, 2),
    '',
    'Sample games with leftover no-Liben `330002 -> declareEnd`:',
    JSON.stringify(wastedGames, null, 2),
    '',
    'Analyze why `r0` (or `r1`) gained or lost value vs `base` (e.g., over-overriding good rule-chain plays, bad leafWeights, too small/large `overrideMargin`, `includeOpponentReply` on/off, trigger scope, pruning flags, or depth/beam).',
    'Return ONLY `{"ops":[{"op":"revise_local_search","layer":"general","localSearch":{...},"reason":"...","falsifiableClaim":"..."}]}`.',
  ].join('\n')
}

function parseJsonResponse(content: string): unknown {
  const trimmed = content.trim()
  const unwrapped = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    : trimmed
  const parsed = JSON.parse(unwrapped) as unknown
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>
    if (rec.action === 'patch' && 'ops' in rec) {
      const { action: _drop, ...rest } = rec
      return rest
    }
  }
  return parsed
}

async function publishRoundPortfolio(
  dir: string,
  base: ResolvedPortfolio,
  nextGeneral: GamePlanV1,
  touched: boolean,
) {
  await mkdir(join(dir, 'plans'), { recursive: true })
  const finalGeneral = structuredClone(nextGeneral)
  if (touched) {
    applyReflectLineage(finalGeneral, { publishedPlan: base.general })
  }
  finalGeneral.planId = computePlanId(finalGeneral)
  await save(join(dir, 'plans/general.json'), finalGeneral)

  const singles = []
  for (const s of base.singles) {
    const planRef = `plans/single.${s.label}.json`
    await save(join(dir, planRef), s.plan)
    singles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, planRef })
  }
  const portfolioPath = join(dir, 'portfolio.json')
  await save(portfolioPath, {
    version: 'PlanPortfolioV1',
    generalPlan: 'plans/general.json',
    singles,
    lineage: {
      generalId: finalGeneral.planId,
      singles: Object.fromEntries(base.singles.map(s => [s.label, s.plan.planId])),
    },
  })
  const { portfolio } = await loadPortfolioWithValidation(portfolioPath)
  assert.equal(portfolio.generalId, finalGeneral.planId)
  assert.deepEqual(portfolio.singles.map(s => s.planId), base.singles.map(s => s.planId))
  return { portfolio, path: portfolioPath }
}

async function proposeLocalSearch(args: {
  round: RoundId
  dir: string
  basePortfolio: ResolvedPortfolio
  currentPortfolio: ResolvedPortfolio
  systemPrompt: string
  userPrompt: string
  binding: { baseUrl: string; apiKey: string; ledger: BudgetLedger }
}) {
  await mkdir(args.dir, { recursive: true })
  const general = args.currentPortfolio.general
  const deck = DEFAULT_ASSETS_MANAGER.decode(general.context.deckCode)
  const valCtx = { deck, data }

  let suffix = ''
  let status: 'patched' | 'rejected-retained' = 'rejected-retained'
  let nextGeneral = structuredClone(general)
  const requests: string[] = []

  for (let attempt = 1; attempt <= LS_POLICY.maxAttemptsPerRound; attempt++) {
    const user = args.userPrompt + suffix
    assert.ok(Buffer.byteLength(suffix) <= LS_POLICY.maxRepairFeedbackBytes)
    await save(join(args.dir, `request-${attempt}.json`), {
      round: args.round,
      attempt,
      model: LS_POLICY.model,
      userSha256: sha(user),
      systemSha256: sha(args.systemPrompt),
      user,
    })

    let reservationId: string | null = null
    const reply = await chatCompletion({
      binding: args.binding,
      system: args.systemPrompt,
      user,
      model: LS_POLICY.model,
      temperature: LS_POLICY.temperature,
      seed: LS_POLICY.modelSeed,
      maxTokens: LS_POLICY.maxOutputTokens,
      timeoutMs: LS_POLICY.timeoutMs,
      stream: true,
      visibleContentOnly: true,
      thinking: LS_POLICY.thinking,
      reasoningEffort: LS_POLICY.reasoningEffort,
      singleRequest: true,
      onRequest: id => {
        assert.ok(id)
        reservationId = id
        requests.push(id)
      },
    }).catch(async () => {
      const row = (await args.binding.ledger.readCallTranscripts()).find(r => r.reservationId === reservationId)
      await save(join(args.dir, `failure-${attempt}.json`), {
        reservationId,
        round: args.round,
        attempt,
        outcome: row?.outcome ?? (reservationId ? 'unverified' : 'not-dispatched'),
        failureStage: row?.failureStage ?? null,
      })
      throw new Error(`localSearch proposal failed: ${args.round} attempt ${attempt}, stage ${row?.failureStage ?? 'unknown'}`)
    })
    assert.ok(reservationId)

    let issues: string[] = []
    let parsedRaw: unknown = null
    if (reply.refusal || reply.finishReason !== 'stop') {
      issues = ['expected complete non-refused JSON patch with finishReason=stop']
    } else {
      try {
        parsedRaw = parseJsonResponse(reply.content)
      } catch (e) {
        issues = [`JSON parse failed: ${e instanceof Error ? e.message : String(e)}`]
      }
    }

    let candidatePlan: GamePlanV1 | null = null
    if (issues.length === 0) {
      const parsedCmd = parsePlanPatchCommand(parsedRaw, {
        allowLocalSearch: true,
        onlyLocalSearch: true,
      })
      if (!parsedCmd.ok) {
        issues = parsedCmd.errors
      } else {
        const portfolioTarget: PatchPlanTarget = {
          general: structuredClone(general),
          singles: args.currentPortfolio.singles.map(({ label, plan }) => ({
            label,
            plan: structuredClone(plan),
          })),
        }
        const applied = applyPlanPatch(portfolioTarget, parsedCmd.cmd, {
          allowLocalSearch: true,
          onlyLocalSearch: true,
        })
        if (!applied.ok) {
          issues = applied.errors
        } else if (applied.touchedLayers.some(l => l !== 'general')) {
          issues = ['only layer "general" may be modified by revise_local_search']
        } else {
          // Verify strict rule freeze: only `localSearch` + metadata on `general` changed; singles untouched.
          const strippedBefore: Record<string, unknown> = { ...general }
          const strippedAfter: Record<string, unknown> = { ...applied.portfolio.general }
          for (const k of ['planId', 'parentPlanId', 'derivedFromPlanId', 'createdAt', 'localSearch', 'sampling']) {
            delete strippedBefore[k]
            delete strippedAfter[k]
          }
          assert.deepEqual(strippedAfter, strippedBefore, 'frozen general base changed outside localSearch')
          assert.deepEqual(applied.portfolio.singles, portfolioTarget.singles, 'frozen single layers changed')
          const val = validateGamePlan(applied.portfolio.general, valCtx, { strictRaw: true })
          if (val.issues.length > 0) {
            issues = val.issues.map(x => `${x.path}: ${x.message}`)
          } else {
            candidatePlan = applied.portfolio.general
          }
        }
      }
    }

    await save(join(args.dir, `reply-${attempt}.json`), {
      reservationId,
      finishReason: reply.finishReason,
      accepted: issues.length === 0,
      content: reply.content,
      ...(issues.length > 0 ? { issues } : { localSearch: candidatePlan?.localSearch }),
    })

    if (candidatePlan) {
      nextGeneral = candidatePlan
      status = 'patched'
      break
    }

    suffix = '\nPrevious patch rejected. Fix ALL issues and return strictly valid JSON: '
      + issues.join('; ').replace(/[^\x20-\x7e]/g, ' ').slice(0, 800)
  }

  const published = await publishRoundPortfolio(args.dir, args.currentPortfolio, nextGeneral, status === 'patched')
  return {
    ...published,
    round: args.round,
    status,
    requests,
    localSearch: published.portfolio.general.localSearch,
  }
}

async function evaluatePortfolioOnPool(args: {
  arm: EvalArmId
  pool: 'evidence' | 'rating'
  seeds: readonly number[]
  portfolio: ResolvedPortfolio
  outDir: string
  ledger: BudgetLedger
}): Promise<GameEvalRow[]> {
  const rows: GameEvalRow[] = []
  for (const opponent of OPPONENTS) {
    const ref = REFERENCE_OPPONENTS.find(r => r.id === opponent)
    const oppDeckCode = ref?.deckCode ?? FROZEN_OWN_DECK_CODE
    const oppPlan: PlanBatchConfig['plan'] = ref
      ? JSON.parse(await readFile(resolve(PKG, ref.planPath), 'utf8'))
      : args.portfolio.general
    const batchDir = join(args.outDir, args.pool, args.arm, opponent)
    const reservation = await args.ledger.reserveGames({
      count: args.seeds.length * 2,
      reason: `${args.pool}/${args.arm}/${opponent}`,
    })
    assert.ok(reservation.ok, `games reservation refused for ${args.pool}/${args.arm}/${opponent}`)

    const summary = await runPlanBatch({
      plan: args.portfolio.general,
      portfolio: args.portfolio,
      opponent: { type: 'plan', plan: oppPlan, ...(!ref ? { portfolio: args.portfolio } : {}) },
      opponentDeckCode: oppDeckCode,
      gameVersion: FROZEN_GAME_VERSION,
      evolutionV3: true,
      opponentEvolutionV3: !ref,
      traceSignatures: 'full',
      games: args.seeds.length * 2,
      seedBase: args.seeds[0]!,
      seeds: args.seeds,
      seatPairs: true,
      alternateFirstPlayer: true,
      concurrency: 4,
      outDir: batchDir,
    })
    assert.equal(summary.games, args.seeds.length * 2)
    await args.ledger.settleGames(reservation.reservationId, summary.games)

    for (const row of summary.perGame) {
      assert.ok(row.winner === 0 || row.winner === 1 || row.winner === null)
      const trace: PlanTraceFile = JSON.parse(await readFile(join(batchDir, row.gameDir, 'plan_trace.json'), 'utf8'))
      assert.equal(trace.side, row.planSide)
      assert.equal(trace.portfolioId, args.portfolio.portfolioId)
      assert.ok(trace.entries.every(e => e.fallbackPolicy !== 'exception_default' && !e.notes?.some(n => /(?:^|:)exception:/i.test(n))))
      const score = row.winner === null ? 0.5 : Number(row.winner === row.planSide)
      rows.push(analyzeGameTrace(trace, args.arm, args.pool, opponent, row.seed, row.planSide, score, row.rounds))
    }
  }
  return rows
}

async function startMockLocalSearchServer() {
  const seenPrompts: Array<{ round: string }> = []
  const configs: Record<RoundId, LocalSearchV1> = {
    r0: {
      enabled: true,
      triggers: ['on_dice_producer', 'on_fallback'],
      maxDepth: 2,
      beamWidth: 4,
      maxNodes: 20,
      maxSearchesPerGame: 6,
      fastChainLimit: 2,
      includeOpponentReply: false,
      overrideMargin: 0.2,
      pruning: { skipWastedDiceProducers: true, pruneUselessTuning: true, noImmediateSwitchBack: true },
      leafWeights: { hpDiff: 2, killDiff: 12, energyDiff: 1.5, supportDiff: 2, summonDiff: 1.5, handDiff: 1, wastedDicePenalty: 1.8, diceGainUtilizationBonus: 2 },
    },
    r1: {
      enabled: true,
      triggers: ['on_dice_producer', 'on_rule_match', 'on_fallback'],
      maxDepth: 2,
      beamWidth: 4,
      maxNodes: 20,
      maxSearchesPerGame: 6,
      fastChainLimit: 2,
      includeOpponentReply: true,
      overrideMargin: 0.5,
      pruning: { skipWastedDiceProducers: true, pruneUselessTuning: true, noImmediateSwitchBack: true },
      leafWeights: { hpDiff: 2.5, killDiff: 14, energyDiff: 1.5, supportDiff: 2, summonDiff: 1.8, handDiff: 1.2, oppAuraBonus: 0.8, wastedDicePenalty: 2.0, diceGainUtilizationBonus: 2 },
    },
    r2: {
      enabled: true,
      triggers: ['on_dice_producer'],
      maxDepth: 3,
      beamWidth: 4,
      maxNodes: 24,
      maxSearchesPerGame: 8,
      fastChainLimit: 2,
      includeOpponentReply: false,
      overrideMargin: 0.1,
      pruning: { skipWastedDiceProducers: true, pruneUselessTuning: true, noImmediateSwitchBack: true },
      leafWeights: { hpDiff: 2, killDiff: 12, energyDiff: 1.5, supportDiff: 2.2, summonDiff: 1.8, handDiff: 1.0, wastedDicePenalty: 2.0, diceGainUtilizationBonus: 2.5 },
    },
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/chat/completions')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      assert.equal(body.model, LS_POLICY.model)
      assert.equal(body.max_tokens, LS_POLICY.maxOutputTokens)
      assert.equal(body.enable_thinking, LS_POLICY.thinking)
      assert.equal(body.reasoning_effort, LS_POLICY.reasoningEffort)
      const user = String(body.messages?.[1]?.content ?? '')
      const round: RoundId = user.includes('Round r2:') ? 'r2' : user.includes('Round r1:') ? 'r1' : 'r0'
      seenPrompts.push({ round })
      const content = JSON.stringify({
        ops: [{
          op: 'revise_local_search',
          layer: 'general',
          localSearch: configs[round],
          reason: `mock ${round} localSearch tuning`,
          falsifiableClaim: `${round} avoids wasted 330002 while improving score`,
        }],
      })
      const packet = {
        model: LS_POLICY.model,
        choices: [{ delta: { content, reasoning_content: `mock-cot-${round}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 400, completion_tokens: 180, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 400 },
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`)
    } catch {
      res.writeHead(400)
      res.end('mock protocol error')
    }
  })
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    apiKey: 'local-test-only',
    seenPrompts,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((ok, fail) => server.close(e => (e ? fail(e) : ok())))
    },
  }
}

function estimateMaxCostCny(maxCalls: number, maxInputTokensPerCall: number): number {
  const perCall = (maxInputTokensPerCall / 1e6) * LS_POLICY.pricing.inputCnyPerMillionTokens
    + (LS_POLICY.maxOutputTokens / 1e6) * LS_POLICY.pricing.outputCnyPerMillionTokens
  return Math.round(maxCalls * perCall * 1e6) / 1e6
}

async function main() {
  const args = process.argv.slice(2)
  const mode = args.includes('--execute') ? 'execute' : args.includes('--mock') ? 'mock' : 'dry-run'
  const maxCnyIdx = args.indexOf('--max-cny')
  const maxCny = maxCnyIdx >= 0 ? Number(args[maxCnyIdx + 1]) : 10
  assert.ok(Number.isFinite(maxCny) && maxCny > 0 && maxCny <= 10, `invalid --max-cny ${maxCny}`)

  await verifySeedIsolation()
  const basePortfolioPath = resolve(PKG, FROZEN_COMBO.dir, FROZEN_COMBO.portfolio.path)
  const { portfolio: basePortfolio } = await loadPortfolioWithValidation(basePortfolioPath)
  assert.equal(basePortfolio.portfolioId, FROZEN_COMBO.portfolioId)

  const systemPrompt = buildSystemPrompt()
  const r0UserPrompt = buildRound0UserPrompt()
  const estimatedInputTokensPerCall = Math.ceil((systemPrompt.length + r0UserPrompt.length + 12_000) / 3)
  const worstCaseCny = estimateMaxCostCny(LS_POLICY.maxCalls, estimatedInputTokensPerCall)

  if (mode === 'dry-run') {
    console.log(json({
      schema: SCHEMA,
      mode,
      frozenChampionPortfolioId: basePortfolio.portfolioId,
      evidenceSeeds: EVIDENCE_SEEDS,
      ratingSeeds: RATING_SEEDS,
      model: LS_POLICY.model,
      maxOutputTokens: LS_POLICY.maxOutputTokens,
      thinking: LS_POLICY.thinking,
      reasoningEffort: LS_POLICY.reasoningEffort,
      maxCalls: LS_POLICY.maxCalls,
      maxCny,
      worstCaseCny,
      withinCap: worstCaseCny <= maxCny,
    }))
    assert.ok(worstCaseCny <= maxCny, `worstCaseCny=${worstCaseCny} exceeds maxCny=${maxCny}`)
    return
  }

  const isMock = mode === 'mock'
  const root = isMock ? await mkdtemp(join(PKG, 'output/local-search-iter-mock-')) : join(PKG, OUT_REL)
  if (!isMock) {
    const exists = await stat(root).then(() => true, () => false)
    assert.ok(!exists, `${root} already exists; refusing to overwrite`)
    await mkdir(root)
  }

  const evSeeds = isMock ? MOCK_EVIDENCE_SEEDS : EVIDENCE_SEEDS
  const rtSeeds = isMock ? MOCK_RATING_SEEDS : RATING_SEEDS
  const maxGames = evSeeds.length * OPPONENTS.length * 2 * 4 + rtSeeds.length * OPPONENTS.length * 2 * 4

  const ledger = await BudgetLedger.init({
    dir: join(root, 'budget'),
    maxGames,
    maxCalls: LS_POLICY.maxCalls,
    maxTokens: LS_POLICY.maxCalls * (estimatedInputTokensPerCall + LS_POLICY.maxOutputTokens + LS_POLICY.maxRepairFeedbackBytes),
    allowedModels: [LS_POLICY.model],
    ...(isMock ? {} : {
      maxCny,
      pricing: { [LS_POLICY.model]: LS_POLICY.pricing },
      allowedEndpointHosts: [new URL(LS_POLICY.endpoint).hostname],
    }),
  })

  const mock = isMock ? await startMockLocalSearchServer() : null
  const restoreNetwork = mock ? guardLoopback(mock.baseUrl) : null
  try {
    const binding = mock
      ? { baseUrl: mock.baseUrl, apiKey: mock.apiKey, ledger }
      : { baseUrl: LS_POLICY.endpoint, apiKey: process.env.OPENAI_API_KEY ?? '', ledger }
    assert.ok(binding.apiKey, 'missing OPENAI_API_KEY')

    const evidenceRows: GameEvalRow[] = []
    const portfolios: Record<EvalArmId, ResolvedPortfolio> = {
      base: basePortfolio,
      r0: basePortfolio,
      r1: basePortfolio,
      r2: basePortfolio,
    }
    const roundRecords: Array<{
      round: RoundId
      status: 'patched' | 'rejected-retained'
      portfolioId: string
      requests: string[]
      localSearch: LocalSearchV1 | undefined
    }> = []

    // Baseline on evidence pool
    const t0 = Date.now()
    evidenceRows.push(...await evaluatePortfolioOnPool({
      arm: 'base',
      pool: 'evidence',
      seeds: evSeeds,
      portfolio: basePortfolio,
      outDir: root,
      ledger,
    }))
    const baseEvMs = Date.now() - t0

    const roundSummaries: Array<{
      round: string
      config: LocalSearchV1 | undefined
      summary: ReturnType<typeof summarizeArm>
      vsBase: ReturnType<typeof comparePair>
    }> = [{
      round: 'base',
      config: undefined,
      summary: summarizeArm(evidenceRows),
      vsBase: comparePair(evidenceRows, evSeeds, 'base', 'base'),
    }]

    for (const round of ROUNDS) {
      const prevRound: EvalArmId = round === 'r0' ? 'base' : round === 'r1' ? 'r0' : 'r1'
      const currentPortfolio = portfolios[prevRound]
      const userPrompt = round === 'r0'
        ? buildRound0UserPrompt()
        : buildReflectUserPrompt({
          round,
          currentConfig: currentPortfolio.general.localSearch,
          priorRounds: roundSummaries,
          latestRows: evidenceRows.filter(r => r.arm === prevRound),
        })

      const proposed = await proposeLocalSearch({
        round,
        dir: join(root, 'rounds', round),
        basePortfolio,
        currentPortfolio,
        systemPrompt,
        userPrompt,
        binding,
      })
      portfolios[round] = proposed.portfolio
      roundRecords.push({
        round,
        status: proposed.status,
        portfolioId: proposed.portfolio.portfolioId,
        requests: proposed.requests,
        localSearch: proposed.localSearch,
      })

      const armRows = await evaluatePortfolioOnPool({
        arm: round,
        pool: 'evidence',
        seeds: evSeeds,
        portfolio: proposed.portfolio,
        outDir: root,
        ledger,
      })
      evidenceRows.push(...armRows)
      roundSummaries.push({
        round,
        config: proposed.localSearch,
        summary: summarizeArm(armRows),
        vsBase: comparePair(evidenceRows, evSeeds, 'base', round),
      })
    }

    // Unseen development rating across all 4 arms
    const ratingRows: GameEvalRow[] = []
    for (const arm of ['base', 'r0', 'r1', 'r2'] as const) {
      ratingRows.push(...await evaluatePortfolioOnPool({
        arm,
        pool: 'rating',
        seeds: rtSeeds,
        portfolio: portfolios[arm],
        outDir: root,
        ledger,
      }))
    }

    const snapshot = await ledger.snapshot()
    const transcripts = await ledger.readCallTranscripts()
    assert.equal(snapshot.openCalls, 0)
    assert.equal(snapshot.openGames, 0)
    assert.equal(transcripts.length, snapshot.totals.callsReserved)
    assert.equal(snapshot.totals.gamesSettled, maxGames)
    if (isMock) {
      assert.ok(roundRecords.every(r => r.status === 'patched' && r.portfolioId !== basePortfolio.portfolioId), 'all mock rounds must patch cleanly')
    }

    const report = {
      schema: SCHEMA,
      mode,
      frozenBase: { portfolioId: basePortfolio.portfolioId, generalId: basePortfolio.generalId },
      seeds: { evidence: evSeeds, rating: rtSeeds },
      budget: {
        maxCny,
        committedCny: snapshot.committed.cny,
        committedCalls: snapshot.committed.calls,
        committedTokens: snapshot.committed.tokens,
        committedGames: snapshot.committed.games,
        openCalls: snapshot.openCalls,
        openGames: snapshot.openGames,
        transcripts,
      },
      rounds: roundRecords,
      evidence: {
        baseWallMs: baseEvMs,
        byArm: Object.fromEntries((['base', 'r0', 'r1', 'r2'] as const).map(a => [a, summarizeArm(evidenceRows.filter(r => r.arm === a))])),
        pairedVsBase: {
          r0: comparePair(evidenceRows, evSeeds, 'base', 'r0'),
          r1: comparePair(evidenceRows, evSeeds, 'base', 'r1'),
          r2: comparePair(evidenceRows, evSeeds, 'base', 'r2'),
        },
      },
      rating: {
        byArm: Object.fromEntries((['base', 'r0', 'r1', 'r2'] as const).map(a => [a, summarizeArm(ratingRows.filter(r => r.arm === a))])),
        paired: {
          r0_vs_base: comparePair(ratingRows, rtSeeds, 'base', 'r0'),
          r1_vs_base: comparePair(ratingRows, rtSeeds, 'base', 'r1'),
          r2_vs_base: comparePair(ratingRows, rtSeeds, 'base', 'r2'),
          r2_vs_r0: comparePair(ratingRows, rtSeeds, 'r0', 'r2'),
          r2_vs_r1: comparePair(ratingRows, rtSeeds, 'r1', 'r2'),
        },
      },
    }

    await save(join(root, 'report.json'), report)
    const md = [
      `# Model-Authored LocalSearch 3-Round Report (${mode})`,
      '',
      `- Frozen Base: \`${basePortfolio.portfolioId}\``,
      `- Committed Cost: ¥${snapshot.committed.cny.toFixed(6)} (${snapshot.committed.calls} LLM calls, ${snapshot.committed.games} games)`,
      '',
      '## Rating Pool (Unseen Dev)',
      ...(['base', 'r0', 'r1', 'r2'] as const).map(a => {
        const s = report.rating.byArm[a]!
        return `- **${a}**: scoreRate=${s.scoreRate.toFixed(4)} (${s.wins}W/${s.draws}D/${s.losses}L), lsRan=${s.lsRanCount}, lsOverridden=${s.lsOverrideCount}, meanMs=${s.meanMsPerSearch.toFixed(3)}, noLibenCovenantWaste=${s.covenantEndNoLiben}`
      }),
      '',
      `Report JSON: ${relative(PKG, join(root, 'report.json'))}`,
    ].join('\n')
    await save(join(root, 'summary.md'), md)
    console.log(json(report))
  } finally {
    if (restoreNetwork) restoreNetwork()
    if (mock) await mock.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
