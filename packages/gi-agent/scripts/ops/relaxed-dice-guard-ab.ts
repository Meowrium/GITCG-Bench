// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runPlanBatch, type PlanBatchConfig } from '../../src/runtime/plan-oneshot/batch-runner.js'
import { loadPortfolioWithValidation } from '../../src/runtime/plan-oneshot/portfolio.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import { FROZEN_COMBO, FROZEN_GAME_VERSION, FROZEN_OWN_DECK_CODE, REFERENCE_OPPONENTS } from './v4-turn-solver-pairing.js'
import { json, OPPONENTS, PKG, RATING, save, type Opponent } from './stage1-frozen-design.js'

const GUARD_ARMS = ['off', 'on'] as const
type GuardArm = typeof GUARD_ARMS[number]

const OUT_REL = 'output/relaxed-dice-guard-ab-01'
const OUT_DIR = join(PKG, OUT_REL)

interface GuardRow {
  arm: GuardArm
  opponent: Opponent
  seed: number
  seat: 0 | 1
  score: number
  rounds: number
  guardChecks: number
  guardSummary: Record<string, number>
  probeRefusals: Record<string, number>
  covenantCasts: number
  covenantEndNext: number
  covenantEndWithLiben: number
  covenantEndNoLiben: number
  wovenCasts: number
  wovenEndNext: number
}

const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length

function bootstrap95(x: number[]) {
  let state = 20261210
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const boot = Array.from({ length: 10000 }, () => mean(x.map(() => x[Math.floor(next() * x.length)]!))).sort((a, b) => a - b)
  return [boot[249]!, boot[9749]!] as const
}

function summarizePaired(rows: GuardRow[]) {
  const map = new Map<string, number>()
  for (const r of rows) map.set([r.arm, r.opponent, r.seed, r.seat].join('|'), r.score)
  const bySeed = (arm: GuardArm, opps: readonly Opponent[]) => RATING.map(s => mean(opps.flatMap(o => [0, 1].map(seat => map.get([arm, o, s, seat].join('|'))!))))
  const compare = (opps: readonly Opponent[]) => {
    const off = bySeed('off', opps), on = bySeed('on', opps)
    const deltas = on.map((v, i) => v - off[i]!)
    return {
      gamesPerArm: opps.length * RATING.length * 2,
      rawSeedClusters: RATING.length,
      offScore: mean(off),
      onScore: mean(on),
      delta: mean(deltas),
      paired95: bootstrap95(deltas),
      deltas,
    }
  }
  return {
    primary: compare(OPPONENTS),
    perOpponent: Object.fromEntries(OPPONENTS.map(o => [o, compare([o])])),
    versusFrozenMirror: Object.fromEntries(GUARD_ARMS.map(a => {
      const diffs = bySeed(a, ['mirror']).map(v => v - 0.5)
      return [a, { deltaFromHalf: mean(diffs), paired95: bootstrap95(diffs) }]
    })),
  }
}

function analyzeTrace(trace: PlanTraceFile) {
  const acts = trace.entries.filter(e => e.method === 'action')
  const guardSummary: Record<string, number> = {}
  const probeRefusals: Record<string, number> = {}
  let guardChecks = 0
  let covenantCasts = 0, covenantEndNext = 0, covenantEndWithLiben = 0, covenantEndNoLiben = 0
  let wovenCasts = 0, wovenEndNext = 0

  for (let i = 0; i < acts.length; i++) {
    const e = acts[i]!
    for (const g of e.diceGuard ?? []) {
      guardChecks++
      const k = `${g.cardDefId}:${g.decision}:${g.reason}`
      guardSummary[k] = (guardSummary[k] ?? 0) + 1
      for (const r of g.probeRefusals ?? []) probeRefusals[r] = (probeRefusals[r] ?? 0) + 1
    }
    if (e.chosen?.actionCase === 'playCard') {
      const id = e.chosen.cardDefId
      const next = acts[i + 1]
      const endNext = Boolean(next && next.round === e.round && next.chosen?.actionCase === 'declareEnd')
      if (id === 330002) {
        covenantCasts++
        if (endNext) {
          covenantEndNext++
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
      } else if (id === 331101) {
        wovenCasts++
        if (endNext) wovenEndNext++
      }
    }
  }
  return { guardChecks, guardSummary, probeRefusals, covenantCasts, covenantEndNext, covenantEndWithLiben, covenantEndNoLiben, wovenCasts, wovenEndNext }
}

function mergeCounts(items: Record<string, number>[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const m of items) for (const [k, v] of Object.entries(m)) out[k] = (out[k] ?? 0) + v
  return out
}

async function main() {
  await mkdir(OUT_DIR)
  const portfolioPath = resolve(PKG, FROZEN_COMBO.dir, FROZEN_COMBO.portfolio.path)
  const { portfolio } = await loadPortfolioWithValidation(portfolioPath)
  assert.equal(portfolio.portfolioId, FROZEN_COMBO.portfolioId)

  const wallMs: Record<GuardArm, number> = { off: 0, on: 0 }
  const rows: GuardRow[] = []

  for (const opponent of OPPONENTS) {
    const ref = REFERENCE_OPPONENTS.find(r => r.id === opponent)
    const oppDeckCode = ref?.deckCode ?? FROZEN_OWN_DECK_CODE
    const oppPlan: PlanBatchConfig['plan'] = ref ? JSON.parse(await readFile(resolve(PKG, ref.planPath), 'utf8')) : portfolio.general
    for (const arm of GUARD_ARMS) {
      const batchDir = join(OUT_DIR, arm, opponent)
      const t0 = Date.now()
      const summary = await runPlanBatch({
        plan: portfolio.general,
        portfolio,
        opponent: { type: 'plan', plan: oppPlan, ...(!ref ? { portfolio } : {}) },
        opponentDeckCode: oppDeckCode,
        gameVersion: FROZEN_GAME_VERSION,
        evolutionV3: true,
        opponentEvolutionV3: !ref,
        relaxedDiceGuard: arm === 'on',
        traceSignatures: 'full',
        games: RATING.length * 2,
        seedBase: RATING[0]!,
        seeds: RATING,
        seatPairs: true,
        alternateFirstPlayer: true,
        concurrency: 4,
        outDir: batchDir,
      })
      wallMs[arm] += Date.now() - t0
      assert.equal(summary.games, RATING.length * 2)
      for (const row of summary.perGame) {
        assert.ok(row.winner === 0 || row.winner === 1 || row.winner === null)
        const trace: PlanTraceFile = JSON.parse(await readFile(join(batchDir, row.gameDir, 'plan_trace.json'), 'utf8'))
        assert.equal(trace.side, row.planSide)
        assert.ok(trace.entries.every(e => !e.tacticalSolver && !e.search && !e.spend))
        assert.ok(trace.entries.every(e => e.fallbackPolicy !== 'exception_default' && !e.notes?.some(n => /(?:^|:)exception:/i.test(n))))
        if (arm === 'off') assert.ok(trace.entries.every(e => e.diceGuard === undefined))
        const score = row.winner === null ? 0.5 : Number(row.winner === row.planSide)
        rows.push({
          arm, opponent, seed: row.seed, seat: row.planSide, score, rounds: row.rounds,
          ...analyzeTrace(trace),
        })
      }
    }
  }

  const byArm = Object.fromEntries(GUARD_ARMS.map(arm => {
    const r = rows.filter(x => x.arm === arm)
    return [arm, {
      games: r.length,
      wins: r.filter(x => x.score === 1).length,
      draws: r.filter(x => x.score === 0.5).length,
      losses: r.filter(x => x.score === 0).length,
      guardChecks: r.reduce((s, x) => s + x.guardChecks, 0),
      guardSummary: mergeCounts(r.map(x => x.guardSummary)),
      probeRefusals: mergeCounts(r.map(x => x.probeRefusals)),
      covenantCasts: r.reduce((s, x) => s + x.covenantCasts, 0),
      covenantEndNext: r.reduce((s, x) => s + x.covenantEndNext, 0),
      covenantEndWithLiben: r.reduce((s, x) => s + x.covenantEndWithLiben, 0),
      covenantEndNoLiben: r.reduce((s, x) => s + x.covenantEndNoLiben, 0),
      wovenCasts: r.reduce((s, x) => s + x.wovenCasts, 0),
      wovenEndNext: r.reduce((s, x) => s + x.wovenEndNext, 0),
      wallMs: wallMs[arm],
    }]
  }))

  const offByCell = new Map(rows.filter(r => r.arm === 'off').map(r => [`${r.opponent}|${r.seed}|${r.seat}`, r]))
  const flippedGames = rows
    .filter(r => r.arm === 'on')
    .flatMap(on => {
      const off = offByCell.get(`${on.opponent}|${on.seed}|${on.seat}`)!
      return off.score === on.score ? [] : [{
        opponent: on.opponent, seed: on.seed, seat: on.seat,
        offScore: off.score, onScore: on.score,
        offRounds: off.rounds, onRounds: on.rounds,
        offCovenantNoLiben: off.covenantEndNoLiben, onCovenantNoLiben: on.covenantEndNoLiben,
      }]
    })

  const report = {
    schema: 'relaxed-dice-guard-ab/1',
    portfolioId: portfolio.portfolioId,
    seeds: RATING,
    games: rows.length,
    costCny: 0,
    scores: summarizePaired(rows),
    byArm,
    flippedGames,
  }
  await save(join(OUT_DIR, 'report.json'), report)
  console.log(json(report))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
