// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Offline, fixed eight-cell experiment. Reads only the two published train matchups.
import '@gi-tcg/core/builder'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { loadPlanWithValidation, runPlanBatch, type PlanBatchSummary } from '../../src/runtime/plan-oneshot/batch-runner.js'
import { computePlanId } from '../../src/runtime/plan-oneshot/validate.js'
import { loadPortfolioWithValidation } from '../../src/runtime/plan-oneshot/portfolio.js'
import { TURN_SOLVER_DISABLED } from '../../src/runtime/plan-oneshot/evolution/turn-solver-config.js'
import type { GamePlanV2 } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'

const pkg = resolve(import.meta.dirname, '../..')
const old = join(pkg, 'output/v4-route-a-paid-light-repository-01')
const arms = { A: 'v3-me-mental', B: 'v4-me-mental' } as const
const batch = 'g1/rating/rating-train-train'
const seeds = [1700002049, 1700002050, 1700002051, 1700002052]
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, 'utf8'))
const save = (path: string, obj: unknown) => writeFile(path, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' })
const out = await mkdtemp(join(pkg, 'output/v4-route-a-water-diagnosis-'))
console.log('fresh output:', out)
const load = async (key: keyof typeof arms) => {
  const dir = join(old, arms[key])
  const cp = await json<{ratedPath: string, ratedPhase: string}>(join(dir, 'checkpoint-g1.json'))
  assert.equal(cp.ratedPhase, 'published')
  assert.equal(resolve(cp.ratedPath), join(dir, 'g1/singles/portfolio.g1s.json'))
  const m = await json<{gameVersion: string, deckCode: string, runConfig?: {turnSolver: {enabled: boolean}}, evolutionOpponents: {opponents: {id: string, deckCode: string, planId: string, planSha256: string}[]}[]}>(join(dir, 'inputs/manifest.json'))
  assert.equal(m.gameVersion, 'v4.0.0')
  assert.equal(m.runConfig?.turnSolver.enabled ?? false, false)
  const ref = m.evolutionOpponents[0]!.opponents[0]!
  assert.equal(ref.id, 'train')
  assert.equal(ref.planId, 'd2ab02ed1480')
  const refPath = join(dir, 'inputs/ref-train.json')
  assert.equal(digest(await readFile(refPath)), ref.planSha256)
  assert.equal(digest(await readFile(join(dir, batch, 'plan.side1.json'))), ref.planSha256)
  const opponent = await loadPlanWithValidation(refPath)
  assert.equal(opponent.version, 'GamePlanV1')
  assert.equal(opponent.planId, ref.planId)
  assert.equal(opponent.context.deckCode, ref.deckCode)
  const summary = await json<PlanBatchSummary>(join(dir, batch, 'summary.json'))
  assert.deepEqual(summary.seeds, seeds)
  assert.equal(summary.seatPairs, true)
  assert.equal(summary.alternateFirstPlayer, true)
  assert.equal(summary.seedPool?.poolId, 'V1')
  assert.equal(summary.seedPool?.pool, 'rating')
  const plans = join(dir, 'g1/singles/plans')
  const general = await json<GamePlanV2>(join(plans, 'general.g1s.json'))
  const single = await json<GamePlanV2>(join(plans, 'single.train.g1s.json'))
  assert.equal(general.context.deckCode, m.deckCode)
  const origin = await json<{generalPlan: string, singles: {label: string, planRef: string}[]}>(cp.ratedPath)
  assert.equal(origin.generalPlan, 'plans/general.g1s.json')
  assert.deepEqual(origin.singles.map(s => [s.label, s.planRef]), [['train', 'plans/single.train.g1s.json']])
  return { general, single, opponent, summary, ref, dir }
}
const source = { A: await load('A'), B: await load('B') }
assert.deepEqual(source.A.ref, source.B.ref)
assert.deepEqual(source.A.summary.seedPool, source.B.summary.seedPool)
const setups = [
  ['AA', 'A', 'A'], ['BB', 'B', 'B'], ['AB', 'A', 'B'], ['BA', 'B', 'A'],
  ['A0', 'A', null], ['B0', 'B', null],
  ['AA-openB', 'A', 'A', 'B'], ['BB-openA', 'B', 'B', 'A'],
] as const
const rows = []
for (const [name, g, s, opening] of setups) {
  const general = structuredClone(source[g].general)
  if (opening) {
    // The old rule still applies to all post-defeat replacements. Intervene only at round zero.
    const [entry] = source[opening].general.opening.chooseActive
    assert.ok(entry && !entry.when?.length)
    general.opening = { ...general.opening, chooseActive: [{...entry, when: [{field: 'round', op: '==', value: 0}]}, ...general.opening.chooseActive] }
    general.planId = computePlanId(general)
  }
  const dir = join(out, name)
  await mkdir(dir)
  await save(join(dir, 'general.json'), general)
  if (s) await save(join(dir, 'single.json'), source[s].single)
  const spec = {version: 'PlanPortfolioV1', generalPlan: 'general.json', singles: s ? [{label: 'train', opponentDeckCode: source.A.ref.deckCode, planRef: 'single.json'}] : []}
  await save(join(dir, 'portfolio.json'), spec)
  const {portfolio, warnings} = await loadPortfolioWithValidation(join(dir, 'portfolio.json'))
  const resultDir = join(dir, 'games')
  const result = await runPlanBatch({ plan: portfolio.general, portfolio, gameVersion: 'v4.0.0', opponent: {type: 'plan', plan: source.A.opponent}, opponentDeckCode: source.A.ref.deckCode, games: 8, seeds, seedBase: seeds[0]!, seedPool: source.A.summary.seedPool, seatPairs: true, alternateFirstPlayer: true, turnSolver: TURN_SOLVER_DISABLED, evolutionV3: true, opponentEvolutionV3: false, traceSignatures: 'full', captureBoundarySnapshots: true, concurrency: 1, outDir: resultDir })
  const paired = []
  for (const [i, game] of result.perGame.entries()) {
    assert.equal(game.seed, seeds[Math.floor(i / 2)])
    assert.equal(game.planSide, i % 2)
    const archived = name === 'AA' || name === 'BB'
    const gd = join(resultDir, game.gameDir)
    const hashes: Record<string, string> = {}
    for (const f of ['plan_trace.json', 'plan_trace.side1.json', 'game_state_log.json']) {
      const hash = digest(await readFile(join(gd, f)))
      if (archived) assert.equal(hash, digest(await readFile(join(source[g].dir, batch, game.gameDir, f))), `${name}/${game.gameDir}/${f}`)
      hashes[f] = hash
    }
    const t = await json<PlanTraceFile>(join(gd, 'plan_trace.json'))
    const bound = await json<{snapshots: {round: number, at: string, runtime: {roundFirstMover: number}}[]}>(join(gd, 'plan_boundary_snapshots.json'))
    assert.equal(bound.snapshots.find(x => x.round === 1 && x.at === 'round-action-start')?.runtime.roundFirstMover, 0)
    assert.equal(t.routing, s ? 'single:train' : 'general-only')
    assert.equal(t.executedPlanId, s ? source[s].single.planId : general.planId)
    assert.equal(t.opponentPolicy, `plan:${source.A.ref.planId}`)
    assert.equal(t.entries.find(e => e.method === 'chooseActive')?.chosen?.targetDefId, source[opening ?? g].general.opening.chooseActive[0]!.characterDefId)
    assert.equal(t.summary.result, game.winner === game.planSide ? 'win' : game.winner == null ? 'draw' : 'loss')
    paired.push({key: `${game.seed}:${game.planSide}`, result: t.summary.result, rounds: game.rounds, firstMover: 0, archiveByteMatch: archived ? true : null, hashes})
  }
  const record = {name, general: g, single: s, roundZeroOpener: opening ?? g, generalId: general.planId, singleId: s ? source[s].single.planId : null, portfolioId: portfolio.portfolioId, warnings, wins: result.wins, paired}
  rows.push(record)
  console.log(name, record.wins, paired.map(p => p.result).join(','), 'loaderWarnings=', warnings.length)
}
await save(join(out, 'simulation.json'), {schema: 'water-eight-local/1', inputs: Object.values(source).map(x => relative(pkg,x.dir)), ref: source.A.ref, gameVersion: 'v4.0.0', seedPool: source.A.summary.seedPool, seeds, solver: TURN_SOLVER_DISABLED, controls: 'AA and BB must byte-match both player traces and engine log in every cell before running crosses.', rows})
console.log('verified output:', out)
