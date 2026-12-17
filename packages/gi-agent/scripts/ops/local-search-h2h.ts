// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { deriveGameSeeds } from '@gi-tcg/core'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runPlanBatch, type PlanBatchConfig } from '../../src/runtime/plan-oneshot/batch-runner.js'
import type { GamePlanV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import {
  DECK_ROSTER,
  EVIDENCE_SEEDS,
  MOCK_EVIDENCE_SEEDS,
  MOCK_RATING_SEEDS,
  RATING_SEEDS,
  type DeckSpec,
} from './local-search-scale.js'
import { MOCK, PKG, RATING } from './stage1-frozen-design.js'
import { devSeedsOf, FROZEN_GAME_VERSION, WARMUP_SEEDS } from './v4-turn-solver-pairing.js'

const SCHEMA = 'local-search-h2h/1'
type ArmId = 'control' | 'treatment'
type H2hRound = 'r0' | 'r1' | 'r2' | 'r3' | 'r4'
type DeckId = DeckSpec['id']

export const H2H_SEEDS = Array.from({ length: 16 }, (_, i) => 1_930_000_001 + i)

const PRIOR_RECENT_SEEDS = [
  ...Array.from({ length: 16 }, (_, i) => 1_810_000_001 + i),
  ...Array.from({ length: 8 }, (_, i) => 1_850_000_001 + i),
  ...Array.from({ length: 16 }, (_, i) => 1_860_000_001 + i),
  1_870_000_001,
  1_870_000_002,
]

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

interface VerifiedPlans {
  plans: Map<string, GamePlanV1>
  planIds: Record<string, string>
}

export async function verifyH2hInputs(scaleDir: string, rounds: readonly H2hRound[], seeds: readonly number[]): Promise<VerifiedPlans> {
  assert.ok(seeds.length > 0, 'seeds must be non-empty')
  const h2hDerived = allDerivedSeeds(seeds)
  const usedDerived = allDerivedSeeds([
    ...EVIDENCE_SEEDS,
    ...RATING_SEEDS,
    ...MOCK_EVIDENCE_SEEDS,
    ...MOCK_RATING_SEEDS,
    ...RATING,
    ...MOCK,
    ...WARMUP_SEEDS,
    ...devSeedsOf(),
    ...PRIOR_RECENT_SEEDS,
  ])
  for (const x of h2hDerived) {
    assert.ok(!usedDerived.has(x), `derived seed collision on H2H seed stream ${x}`)
  }

  const plans = new Map<string, GamePlanV1>()
  const planIds: Record<string, string> = {}

  for (const deck of DECK_ROSTER) {
    const reportPath = join(scaleDir, 'decks', deck.id, 'report.json')
    const deckReport = JSON.parse(await readFile(reportPath, 'utf8')) as {
      rounds?: Array<{ arm: ArmId; round: H2hRound; planId: string }>
    }
    const roundList = deckReport.rounds ?? []
    for (const arm of ['control', 'treatment'] as const) {
      for (const round of rounds) {
        const planPath = join(scaleDir, 'decks', deck.id, arm, round, 'plan.json')
        const plan = JSON.parse(await readFile(planPath, 'utf8')) as GamePlanV1
        assert.ok(plan && typeof plan === 'object', `invalid plan object: ${planPath}`)
        assert.equal(plan.context?.deckCode, deck.deckCode, `deckCode mismatch in ${planPath}`)
        const rec = roundList.find(r => r.arm === arm && r.round === round)
        assert.ok(rec, `missing round record ${arm}/${round} in ${reportPath}`)
        assert.equal(plan.planId, rec.planId, `planId mismatch vs report.json for ${deck.id}/${arm}/${round}`)
        if (arm === 'control') {
          assert.equal(plan.localSearch, undefined, `control plan must not define localSearch: ${planPath}`)
        }
        const key = `${deck.id}|${arm}|${round}`
        plans.set(key, plan)
        planIds[key] = plan.planId
      }
    }
  }

  return { plans, planIds }
}

interface H2hGameRow {
  round: H2hRound
  trtDeck: DeckId
  ctrlDeck: DeckId
  seed: number
  seat: 0 | 1
  score: number
  rounds: number
  actionCount: number
  fallbackCount: number
  lsTriggerCount: number
  lsRanCount: number
  lsOverrideCount: number
  lsTotalNodes: number
  lsTotalDurationMs: number
  covenantCasts: number
  covenantEndNoLiben: number
}

function analyzeH2hTrace(
  trace: PlanTraceFile,
  round: H2hRound,
  trtDeck: DeckId,
  ctrlDeck: DeckId,
  seed: number,
  seat: 0 | 1,
  score: number,
  rounds: number,
): H2hGameRow {
  const acts = trace.entries.filter(e => e.method === 'action')
  let fallbackCount = 0
  let lsTriggerCount = 0
  let lsRanCount = 0
  let lsOverrideCount = 0
  let lsTotalNodes = 0
  let lsTotalDurationMs = 0
  let covenantCasts = 0
  let covenantEndNoLiben = 0

  for (let i = 0; i < acts.length; i++) {
    const e = acts[i]!
    if (e.fallbackUsed) fallbackCount++
    const ls = e.localSearch
    if (ls) {
      if (ls.trigger) lsTriggerCount++
      if (ls.ran) {
        lsRanCount++
        lsTotalNodes += ls.nodesExpanded
        lsTotalDurationMs += ls.durationMs
      }
      if (ls.overridden) lsOverrideCount++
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
        if (!hasLiben) covenantEndNoLiben++
      }
    }
  }

  return {
    round,
    trtDeck,
    ctrlDeck,
    seed,
    seat,
    score,
    rounds,
    actionCount: acts.length,
    fallbackCount,
    lsTriggerCount,
    lsRanCount,
    lsOverrideCount,
    lsTotalNodes,
    lsTotalDurationMs,
    covenantCasts,
    covenantEndNoLiben,
  }
}

async function runH2hWorker(args: {
  trtDeck: DeckSpec
  scaleDir: string
  outDir: string
  rounds: readonly H2hRound[]
  seeds: readonly number[]
  resume: boolean
}) {
  const { plans } = await verifyH2hInputs(args.scaleDir, args.rounds, args.seeds)
  const rows: H2hGameRow[] = []

  for (const round of args.rounds) {
    const trtPlan = plans.get(`${args.trtDeck.id}|treatment|${round}`)!
    for (const ctrlDeck of DECK_ROSTER) {
      const ctrlPlan = plans.get(`${ctrlDeck.id}|control|${round}`)!
      const batchDir = join(args.outDir, 'batches', round, `${args.trtDeck.id}_vs_${ctrlDeck.id}`)
      let summary: Awaited<ReturnType<typeof runPlanBatch>> | null = null

      if (args.resume) {
        const raw = await readFile(join(batchDir, 'summary.json'), 'utf8').catch(() => null)
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as Awaited<ReturnType<typeof runPlanBatch>>
            if (parsed.games === args.seeds.length * 2 && Array.isArray(parsed.perGame) && parsed.perGame.length === parsed.games) {
              summary = parsed
            }
          } catch {
            summary = null
          }
        }
      }

      if (!summary) {
        await rm(batchDir, { recursive: true, force: true })
        summary = await runPlanBatch({
          plan: trtPlan,
          opponent: { type: 'plan', plan: ctrlPlan as PlanBatchConfig['plan'] },
          opponentDeckCode: ctrlDeck.deckCode,
          gameVersion: FROZEN_GAME_VERSION,
          traceSignatures: 'full',
          games: args.seeds.length * 2,
          seedBase: args.seeds[0]!,
          seeds: args.seeds,
          seatPairs: true,
          alternateFirstPlayer: true,
          concurrency: 2,
          outDir: batchDir,
        })
        assert.equal(summary.games, args.seeds.length * 2)
      }

      for (const row of summary.perGame) {
        assert.ok(row.winner === 0 || row.winner === 1 || row.winner === null, `unexpected winner ${row.winner}`)
        const trace: PlanTraceFile = JSON.parse(await readFile(join(batchDir, row.gameDir, 'plan_trace.json'), 'utf8'))
        assert.equal(trace.side, row.planSide)
        assert.ok(
          trace.entries.every(e => e.fallbackPolicy !== 'exception_default' && !e.notes?.some(n => /(?:^|:)exception:/i.test(n))),
          `trace exception in ${batchDir}/${row.gameDir}`,
        )
        const score = row.winner === null ? 0.5 : Number(row.winner === row.planSide)
        rows.push(analyzeH2hTrace(trace, round, args.trtDeck.id, ctrlDeck.id, row.seed, row.planSide, score, row.rounds))
      }
    }
  }

  await mkdir(join(args.outDir, 'workers'), { recursive: true })
  await writeFile(join(args.outDir, 'workers', `${args.trtDeck.id}.json`), JSON.stringify(rows, null, 2), 'utf8')
  console.log(`[h2h-worker:${args.trtDeck.id}] done rows=${rows.length}`)
}

function summarizeGroup(rows: readonly H2hGameRow[], seeds: readonly number[]) {
  const bySeed = new Map<number, number[]>()
  for (const s of seeds) bySeed.set(s, [])
  for (const r of rows) {
    bySeed.get(r.seed)?.push(r.score - 0.5)
  }
  const clusterEdges = seeds.map(s => mean(bySeed.get(s) ?? []))
  const scoreRate = mean(rows.map(r => r.score))
  const lsRanCount = rows.reduce((s, r) => s + r.lsRanCount, 0)
  const lsTotalNodes = rows.reduce((s, r) => s + r.lsTotalNodes, 0)
  const lsTotalDurationMs = rows.reduce((s, r) => s + r.lsTotalDurationMs, 0)
  const actionCount = rows.reduce((s, r) => s + r.actionCount, 0)
  const fallbackCount = rows.reduce((s, r) => s + r.fallbackCount, 0)

  return {
    games: rows.length,
    seedClusters: seeds.length,
    scoreRate,
    wins: rows.filter(r => r.score === 1).length,
    draws: rows.filter(r => r.score === 0.5).length,
    losses: rows.filter(r => r.score === 0).length,
    edgeVs50: scoreRate - 0.5,
    edge95: bootstrap95(clusterEdges),
    avgRounds: mean(rows.map(r => r.rounds)),
    actionCount,
    fallbackRate: actionCount > 0 ? fallbackCount / actionCount : 0,
    lsTriggerCount: rows.reduce((s, r) => s + r.lsTriggerCount, 0),
    lsRanCount,
    lsOverrideCount: rows.reduce((s, r) => s + r.lsOverrideCount, 0),
    meanNodesPerSearch: lsRanCount > 0 ? lsTotalNodes / lsRanCount : 0,
    meanMsPerSearch: lsRanCount > 0 ? lsTotalDurationMs / lsRanCount : 0,
    covenantCasts: rows.reduce((s, r) => s + r.covenantCasts, 0),
    covenantEndNoLiben: rows.reduce((s, r) => s + r.covenantEndNoLiben, 0),
  }
}

function pairedDiffBySeed(aRows: readonly H2hGameRow[], bRows: readonly H2hGameRow[], seeds: readonly number[]) {
  const clusterScore = (rows: readonly H2hGameRow[]) => {
    const bySeed = new Map<number, number[]>()
    for (const s of seeds) bySeed.set(s, [])
    for (const r of rows) bySeed.get(r.seed)?.push(r.score)
    return seeds.map(s => mean(bySeed.get(s) ?? []))
  }
  const xs = clusterScore(aRows)
  const ys = clusterScore(bRows)
  const deltas = ys.map((v, i) => v - xs[i]!)
  return {
    gamesPerRound: aRows.length,
    seedClusters: seeds.length,
    r0ScoreRate: mean(xs),
    r4ScoreRate: mean(ys),
    delta: mean(deltas),
    paired95: bootstrap95(deltas),
  }
}

const pct = (v: number) => `${(v * 100).toFixed(2)}%`
const pp = (v: number) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)} pp`
const ciPp = (ci: readonly [number, number]) => `[${pp(ci[0]).replace(' pp', '')}, ${pp(ci[1]).replace(' pp', '')}] pp`

async function aggregateH2h(args: {
  scaleDir: string
  outDir: string
  rounds: readonly H2hRound[]
  seeds: readonly number[]
  planIds: Record<string, string>
}) {
  const allRows: H2hGameRow[] = []
  for (const deck of DECK_ROSTER) {
    const wRows = JSON.parse(await readFile(join(args.outDir, 'workers', `${deck.id}.json`), 'utf8')) as H2hGameRow[]
    allRows.push(...wRows)
  }

  const deckIds = DECK_ROSTER.map(d => d.id)
  const covIds = new Set(DECK_ROSTER.filter(d => d.has330002).map(d => d.id))

  const byRound: Record<string, unknown> = {}
  for (const round of args.rounds) {
    const rRows = allRows.filter(r => r.round === round)
    const mirrorRows = rRows.filter(r => r.trtDeck === r.ctrlDeck)
    const crossRows = rRows.filter(r => r.trtDeck !== r.ctrlDeck)

    const matrix = Object.fromEntries(deckIds.map(td => [
      td,
      Object.fromEntries(deckIds.map(cd => [
        cd,
        summarizeGroup(rRows.filter(r => r.trtDeck === td && r.ctrlDeck === cd), args.seeds),
      ])),
    ]))

    const symmetricPairs: Array<Record<string, unknown>> = []
    for (let i = 0; i < deckIds.length; i++) {
      for (let j = i + 1; j < deckIds.length; j++) {
        const a = deckIds[i]!
        const b = deckIds[j]!
        const aVsB = rRows.filter(r => r.trtDeck === a && r.ctrlDeck === b)
        const bVsA = rRows.filter(r => r.trtDeck === b && r.ctrlDeck === a)
        const combined = summarizeGroup([...aVsB, ...bVsA], args.seeds)
        symmetricPairs.push({
          pair: `${a} <-> ${b}`,
          deckA: a,
          deckB: b,
          trtAVsCtrlBScore: mean(aVsB.map(r => r.score)),
          trtBVsCtrlAScore: mean(bVsA.map(r => r.score)),
          ...combined,
        })
      }
    }

    byRound[round] = {
      overall: summarizeGroup(rRows, args.seeds),
      mirror: summarizeGroup(mirrorRows, args.seeds),
      crossDeck: summarizeGroup(crossRows, args.seeds),
      mirrorByCovenant: {
        with330002: summarizeGroup(mirrorRows.filter(r => covIds.has(r.trtDeck)), args.seeds),
        without330002: summarizeGroup(mirrorRows.filter(r => !covIds.has(r.trtDeck)), args.seeds),
      },
      byTrtCovenant: {
        with330002: summarizeGroup(rRows.filter(r => covIds.has(r.trtDeck)), args.seeds),
        without330002: summarizeGroup(rRows.filter(r => !covIds.has(r.trtDeck)), args.seeds),
      },
      byTrtDeck: Object.fromEntries(deckIds.map(td => [td, summarizeGroup(rRows.filter(r => r.trtDeck === td), args.seeds)])),
      byCtrlDeck: Object.fromEntries(deckIds.map(cd => [cd, summarizeGroup(rRows.filter(r => r.ctrlDeck === cd), args.seeds)])),
      matrix,
      symmetricPairs,
    }
  }

  let pairedR4MinusR0: Record<string, unknown> | null = null
  if (args.rounds.includes('r0') && args.rounds.includes('r4')) {
    const r0 = allRows.filter(r => r.round === 'r0')
    const r4 = allRows.filter(r => r.round === 'r4')
    pairedR4MinusR0 = {
      overall: pairedDiffBySeed(r0, r4, args.seeds),
      mirror: pairedDiffBySeed(r0.filter(r => r.trtDeck === r.ctrlDeck), r4.filter(r => r.trtDeck === r.ctrlDeck), args.seeds),
      crossDeck: pairedDiffBySeed(r0.filter(r => r.trtDeck !== r.ctrlDeck), r4.filter(r => r.trtDeck !== r.ctrlDeck), args.seeds),
      mirrorByDeck: Object.fromEntries(deckIds.map(d => [
        d,
        pairedDiffBySeed(
          r0.filter(r => r.trtDeck === d && r.ctrlDeck === d),
          r4.filter(r => r.trtDeck === d && r.ctrlDeck === d),
          args.seeds,
        ),
      ])),
    }
  }

  const report = {
    schema: SCHEMA,
    scaleDir: args.scaleDir,
    rounds: args.rounds,
    seeds: args.seeds,
    totalGames: allRows.length,
    planIds: args.planIds,
    byRound,
    pairedR4MinusR0,
  }
  await writeFile(join(args.outDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8')

  const lines: string[] = [
    '# Cross-Deck Arm-vs-Arm H2H Report (`treatment` vs `control`)',
    '',
    `- Rounds: ${args.rounds.join(', ')}`,
    `- Seeds: ${args.seeds.length} (${args.seeds[0]}..${args.seeds[args.seeds.length - 1]})`,
    `- Total games: ${allRows.length} (¥0 local engine)`,
    '',
  ]

  for (const round of args.rounds) {
    const rb = byRound[round] as {
      overall: ReturnType<typeof summarizeGroup>
      mirror: ReturnType<typeof summarizeGroup>
      crossDeck: ReturnType<typeof summarizeGroup>
      mirrorByCovenant: { with330002: ReturnType<typeof summarizeGroup>; without330002: ReturnType<typeof summarizeGroup> }
      byTrtCovenant: { with330002: ReturnType<typeof summarizeGroup>; without330002: ReturnType<typeof summarizeGroup> }
      byTrtDeck: Record<DeckId, ReturnType<typeof summarizeGroup>>
      byCtrlDeck: Record<DeckId, ReturnType<typeof summarizeGroup>>
      matrix: Record<DeckId, Record<DeckId, ReturnType<typeof summarizeGroup>>>
      symmetricPairs: Array<{
        pair: string
        games: number
        scoreRate: number
        edgeVs50: number
        edge95: readonly [number, number]
        trtAVsCtrlBScore: number
        trtBVsCtrlAScore: number
      }>
    }
    lines.push(
      `## Round \`${round}\` (\`treatment_${round}\` vs \`control_${round}\`)`,
      '',
      `- Overall (${rb.overall.games} games): **${pct(rb.overall.scoreRate)}** (${rb.overall.wins}W/${rb.overall.draws}D/${rb.overall.losses}L), edge ${pp(rb.overall.edgeVs50)} (95% CI ${ciPp(rb.overall.edge95)})`,
      `- Mirror same-deck (${rb.mirror.games} games): **${pct(rb.mirror.scoreRate)}**, edge ${pp(rb.mirror.edgeVs50)} (${ciPp(rb.mirror.edge95)})`,
      `  - Mirror with \`330002\` (\`leilang\` + \`pub-a\`, ${rb.mirrorByCovenant.with330002.games} games): **${pct(rb.mirrorByCovenant.with330002.scoreRate)}**, edge ${pp(rb.mirrorByCovenant.with330002.edgeVs50)} (${ciPp(rb.mirrorByCovenant.with330002.edge95)})`,
      `  - Mirror without \`330002\` (\`train\` + \`pub-b\`, ${rb.mirrorByCovenant.without330002.games} games): **${pct(rb.mirrorByCovenant.without330002.scoreRate)}**, edge ${pp(rb.mirrorByCovenant.without330002.edgeVs50)} (${ciPp(rb.mirrorByCovenant.without330002.edge95)})`,
      `- Cross-deck (${rb.crossDeck.games} games): **${pct(rb.crossDeck.scoreRate)}**, edge ${pp(rb.crossDeck.edgeVs50)} (${ciPp(rb.crossDeck.edge95)})`,
      `- All matchups by \`treatment\` \`330002\`: with=${pct(rb.byTrtCovenant.with330002.scoreRate)} (${pp(rb.byTrtCovenant.with330002.edgeVs50)}) | without=${pct(rb.byTrtCovenant.without330002.scoreRate)} (${pp(rb.byTrtCovenant.without330002.edgeVs50)})`,
      `- \`localSearch\` telemetry: ran=${rb.overall.lsRanCount}, overrides=${rb.overall.lsOverrideCount}, meanNodes=${rb.overall.meanNodesPerSearch.toFixed(2)}, meanMs=${rb.overall.meanMsPerSearch.toFixed(1)}, covenantEndNoLiben=${rb.overall.covenantEndNoLiben}`,
      '',
      '### 4x4 Score Rate Matrix (`treatment` rows vs `control` cols)',
      '',
      `| \`trt\` \\ \`ctrl\` | ${deckIds.map(d => `\`${d}\``).join(' | ')} | Row Mean (128g) |`,
      `|---|${deckIds.map(() => '---:').join('|')}|---:|`,
    )
    for (const td of deckIds) {
      const cells = deckIds.map(cd => {
        const c = rb.matrix[td]![cd]!
        return `${td === cd ? '**' : ''}${pct(c.scoreRate)} (${c.wins}W/${c.losses}L)${td === cd ? '**' : ''}`
      })
      lines.push(`| \`${td}\` | ${cells.join(' | ')} | ${pct(rb.byTrtDeck[td]!.scoreRate)} (${pp(rb.byTrtDeck[td]!.edgeVs50)}) |`)
    }
    lines.push(
      `| **Trt vs Col Mean** | ${deckIds.map(cd => `${pct(rb.byCtrlDeck[cd]!.scoreRate)}`).join(' | ')} | **${pct(rb.overall.scoreRate)}** |`,
      '',
      '### 6 Symmetric Cross-Deck Pairs (Deck-Asymmetry Cancelled, 64 games/pair)',
      '',
      '| Pair | `trt(A) vs ctrl(B)` | `trt(B) vs ctrl(A)` | Combined Trt Score | Edge vs 50% | 95% CI |',
      '|---|---:|---:|---:|---:|---|',
    )
    for (const sp of rb.symmetricPairs) {
      lines.push(`| \`${sp.pair}\` | ${pct(sp.trtAVsCtrlBScore)} | ${pct(sp.trtBVsCtrlAScore)} | **${pct(sp.scoreRate)}** | ${pp(sp.edgeVs50)} | ${ciPp(sp.edge95)} |`)
    }
    lines.push('')
  }

  if (pairedR4MinusR0) {
    const p = pairedR4MinusR0 as {
      overall: ReturnType<typeof pairedDiffBySeed>
      mirror: ReturnType<typeof pairedDiffBySeed>
      crossDeck: ReturnType<typeof pairedDiffBySeed>
      mirrorByDeck: Record<DeckId, ReturnType<typeof pairedDiffBySeed>>
    }
    lines.push(
      '## Paired `r0 -> r4` H2H Shift (`r4 - r0` on shared seed clusters)',
      '',
      `- Overall (512g/round): ${pct(p.overall.r0ScoreRate)} -> ${pct(p.overall.r4ScoreRate)} (**${pp(p.overall.delta)}**, ${ciPp(p.overall.paired95)})`,
      `- Mirror (128g/round): ${pct(p.mirror.r0ScoreRate)} -> ${pct(p.mirror.r4ScoreRate)} (**${pp(p.mirror.delta)}**, ${ciPp(p.mirror.paired95)})`,
      `- Cross-deck (384g/round): ${pct(p.crossDeck.r0ScoreRate)} -> ${pct(p.crossDeck.r4ScoreRate)} (**${pp(p.crossDeck.delta)}**, ${ciPp(p.crossDeck.paired95)})`,
      ...deckIds.map(d => `- Mirror \`${d}\`: ${pct(p.mirrorByDeck[d]!.r0ScoreRate)} -> ${pct(p.mirrorByDeck[d]!.r4ScoreRate)} (${pp(p.mirrorByDeck[d]!.delta)}, ${ciPp(p.mirrorByDeck[d]!.paired95)})`),
      '',
    )
  }

  await writeFile(join(args.outDir, 'summary.md'), lines.join('\n'), 'utf8')
}

async function spawnWorkerProcess(args: string[]) {
  return new Promise<void>((ok, fail) => {
    const child = spawn('pnpm', ['exec', 'gnx', 'scripts/ops/local-search-h2h.ts', ...args], {
      cwd: PKG,
      shell: true,
      stdio: 'inherit',
      env: process.env,
    })
    child.once('error', fail)
    child.once('exit', code => {
      if (code === 0) ok()
      else fail(new Error(`h2h worker exited with code ${code}: ${args.join(' ')}`))
    })
  })
}

function argVal(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag)
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : undefined
}

async function main() {
  const argv = process.argv.slice(2)
  const scaleDir = resolve(PKG, argVal(argv, '--scale-dir') ?? 'output/local-search-scale-01')
  const outDir = resolve(PKG, argVal(argv, '--out') ?? join(scaleDir, 'h2h'))
  const roundsRaw = argVal(argv, '--rounds') ?? 'r0,r4'
  const rounds = roundsRaw.split(',').map(s => s.trim()).filter(Boolean) as H2hRound[]
  assert.ok(rounds.length > 0 && rounds.every(r => ['r0', 'r1', 'r2', 'r3', 'r4'].includes(r)), `invalid --rounds: ${roundsRaw}`)
  const seedCount = Number(argVal(argv, '--seeds') ?? H2H_SEEDS.length)
  assert.ok(Number.isInteger(seedCount) && seedCount > 0 && seedCount <= H2H_SEEDS.length, `invalid --seeds: ${seedCount}`)
  const seeds = H2H_SEEDS.slice(0, seedCount)
  const resume = argv.includes('--resume')

  if (argv.includes('--dry-run')) {
    const verified = await verifyH2hInputs(scaleDir, rounds, seeds)
    console.log(JSON.stringify({
      ok: true,
      schema: SCHEMA,
      scaleDir,
      outDir,
      rounds,
      seedCount: seeds.length,
      totalGames: rounds.length * DECK_ROSTER.length * DECK_ROSTER.length * seeds.length * 2,
      verifiedPlans: verified.planIds,
    }, null, 2))
    return
  }

  if (argv.includes('--worker')) {
    const trtId = argVal(argv, '--trt-deck')
    const trtDeck = DECK_ROSTER.find(d => d.id === trtId)
    assert.ok(trtDeck, `unknown --trt-deck: ${trtId}`)
    await runH2hWorker({ trtDeck, scaleDir, outDir, rounds, seeds, resume })
    return
  }

  assert.ok(argv.includes('--execute'), 'pass --dry-run, --worker, or --execute')
  const verified = await verifyH2hInputs(scaleDir, rounds, seeds)
  await mkdir(outDir, { recursive: true })

  const settled = await Promise.allSettled(DECK_ROSTER.map(deck =>
    spawnWorkerProcess([
      '--worker',
      '--trt-deck',
      deck.id,
      '--scale-dir',
      scaleDir,
      '--out',
      outDir,
      '--rounds',
      rounds.join(','),
      '--seeds',
      String(seeds.length),
      ...(resume ? ['--resume'] : []),
    ])))
  const failed = settled
    .map((res, idx) => (res.status === 'rejected' ? `${DECK_ROSTER[idx]!.id}: ${String(res.reason)}` : null))
    .filter((x): x is string => x !== null)
  if (failed.length > 0) {
    throw new Error(`one or more h2h workers failed: ${failed.join(' | ')}`)
  }

  await aggregateH2h({ scaleDir, outDir, rounds, seeds, planIds: verified.planIds })
  console.log(`H2H aggregate complete: ${join(outDir, 'summary.md')}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
