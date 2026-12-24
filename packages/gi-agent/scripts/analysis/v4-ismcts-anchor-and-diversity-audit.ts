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

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statfsSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CURRENT_VERSION, deriveGameSeeds, type Game, type PlayerIO, type DeckConfig } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import { ActionValidity, type RpcResponse } from '@gi-tcg/typings'
import { chooseDice } from '@gi-tcg/utils'
import { ismctsSearch } from '../../src/mcts/ismcts.js'
import { hpLeaf } from '../../src/mcts/heuristic-leaf.js'
import { PlanPlayerIO } from '../../src/runtime/plan-oneshot/plan-player-io.js'
import type { AnyGamePlanV1V2 as Plan } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import { TURN_SOLVER_DISABLED } from '../../src/runtime/plan-oneshot/evolution/turn-solver-config.js'
import { assertSeedPoolsV1, seedPoolReservationErrors } from '../../src/runtime/plan-oneshot/seed-pools.js'
import { SandboxRunner } from '../../src/sandbox/runner.js'

const out = 'output/v4-ismcts-anchor-and-diversity-20261225'
const version = 'v4.0.0'
const data = getData(version)
const budget = { determinizations: 1, simulations: 16, roundActionBudget: 0, timeBudgetMs: undefined }
const read = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8'))
const save = (name: string, x: unknown) => writeFileSync(`${out}/${name}.json`, JSON.stringify(x))
const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length
const decks = ['leilang', 'leihe']
type G = { seed: number; planSide: number; winner: number | null }
type Matrix = Record<string, G[]>
type Row = {
  group: string
  planId: string
  contentId: string
  labels: string[]
  refs: Record<string, { perGame: G[] }>
}
type Archive = {
  evaluation: {
    seedPool: string
    deckGroups: Record<string, { seedPools: string[]; refs: { deckCode: string }[] }>
  }
  plans: Record<string, Row>
}
const evalPath = (arm: string) => `output/v3-then-fallbacks-${arm}-20261224/analysis/evaluation.json`
const author = read<Archive>(evalPath('author'))
const groups = author.evaluation.deckGroups
const opponent = groups.leilang.refs[0].deckCode
const win = (g: G) => Number(g.planSide === g.winner)
const rates = (m: Matrix) => Object.fromEntries(Object.entries(m).map(([r, g]) => [r, mean(g.map(win))]))
const score = (m: Matrix) => mean(Object.values(rates(m)))
const matrix = (r: Row): Matrix => Object.fromEntries(Object.entries(r.refs).map(([k, v]) => [k, v.perGame]))
type Tree = {
  source: string
  planId: string
  behaviorId: string
  group: string
  label: string
  champion: string
  m: Matrix
}
const collapse = ['10ebe7c14624', '767904fedada', '957556da3b4f', 'cc7e7ec11f29']
const arms = ['prob-ctrl', 'prob-phase3-pull', 'v3-me-tool-matched', 'v3-me-tool-prob']
function generation(arm: string, n: number) {
  const base = `output/${
    arm.startsWith('prob') ? 'v3-phase3-ablation-20261222' : 'v3-prob-tool-stage3-rerun-20261221'
  }/out/${arm}`
  const dir = `${base}/g${n}/candidates`
  const id = read<{ behaviorId: string }>(`${base}/checkpoint-g2.json`).behaviorId
  const rows: Tree[] = []
  for (const behaviorId of readdirSync(dir)) {
    const stages = [
      'quick/quick-train-train',
      'confirm/confirm-train-train',
      'public-refs/public-train-pub-a',
      'public-refs/public-train-pub-b',
    ].map((k) => `${dir}/${behaviorId}/${k}`)
    if (!stages.every((p) => existsSync(p + '/summary.json'))) continue
    const source = stages[1] + '/plan.side0.json'
    const { planId } = read<Plan>(source)
    const [q, c, a, b] = stages.map((p) => {
      const s = read<{ gameVersion: string; seedPool: { pool: string }; planId: string; perGame: G[] }>(
        p + '/summary.json',
      )
      assert(s.gameVersion === version && s.seedPool.pool === 'evidence' && s.planId === planId)
      return s.perGame
    })
    rows.push({
      source,
      planId,
      behaviorId,
      group: 'leilang',
      label: arm + (id === behaviorId ? ' g0' : collapse.includes(planId) ? ' ME2' : ' variant'),
      champion: '',
      m: { train: q.concat(c), 'pub-a': a, 'pub-b': b },
    })
  }
  for (const t of rows) t.champion = rows.find((r) => r.behaviorId === id)?.planId ?? ''
  return rows
}
function sample() {
  const trees = arms.flatMap((a) =>
    generation(a, 3).filter((t) => t.planId === t.champion || collapse.includes(t.planId)),
  )
  for (const group of decks) {
    const all = Object.values(author.plans)
      .filter((r) => r.group === group)
      .sort((a, b) => score(matrix(b)) - score(matrix(a)))
    for (const i of [0, 1, all.length - 2, all.length - 1]) {
      const r = all[i],
        [, arm, seed] = r.labels[0].split('.')
      trees.push({
        group,
        planId: r.planId,
        behaviorId: r.contentId,
        source: `output/v3-then-fallbacks-author-20261224/plans/${arm}/${group}/${seed}/plan.json`,
        label: `1A ${arm} #${i + 1}`,
        champion: all[0].planId,
        m: matrix(r),
      })
    }
  }
  for (const id of [...collapse, '4f82245d4c07', '05b27af7f891'])
    assert(
      trees.some((t) => t.planId === id),
      id,
    )
  for (const t of trees) {
    const p = read<Plan>(t.source)
    assert(p.context.gameVersion === version && p.planId === t.planId && t.champion)
  }
  return trees
}
const pools = [
  ...new Set(
    Object.values(groups)
      .flatMap((g) => g.seedPools)
      .concat([
        'output/v3-phase3-ablation-20261222/seed-pools.json',
        'output/v3-prob-tool-stage3-rerun-20261221/seed-pools.json',
      ]),
  ),
]
export function reserve(seeds: number[]) {
  assert(seeds.length && new Set(seeds).size === seeds.length)
  for (const p of pools)
    assert.equal(
      seedPoolReservationErrors(assertSeedPoolsV1(read(p)), [{ label: 'anchor', seeds }]).length,
      0,
      p,
    )
}
async function play(t: Tree, seed: number, side: 0 | 1) {
  const start = Date.now()
  const plan = read<Plan>(t.source)
  const order = <T>(a: T, b: T): [T, T] => (side ? [b, a] : [a, b])
  const deckCodes = order(plan.context.deckCode, opponent)
  const configs = deckCodes.map((c) => DEFAULT_ASSETS_MANAGER.decode(c)) as [DeckConfig, DeckConfig]
  const who = side ? 0 : 1
  const cards = new Map<number, number>()
  for (const c of configs[who].cards) cards.set(c, (cards.get(c) ?? 0) + 1)
  const derivedSeeds = deriveGameSeeds(seed)
  const io = new PlanPlayerIO({
    plan,
    side,
    gameData: data,
    layered: true,
    evolutionV3: true,
    turnSolver: TURN_SOLVER_DISABLED,
    opponentDeckCards: cards,
    trace: {
      side,
      seed,
      deckCodes,
      derivedSeeds,
      deriveVersion: derivedSeeds.deriveVersion,
      gameVersion: version,
      planId: t.planId,
      parentPlanId: plan.parentPlanId,
      opponentPolicy: 'ismcts',
    },
  })
  let game: Game,
    searches = 0,
    forced = 0,
    invalid = 0,
    errors = 0,
    sims = 0,
    decision = derivedSeeds.seeds.search
  const faults: string[] = []
  const ai: PlayerIO = {
    notify: () => {},
    async rpc(req) {
      const r = req.request!
      const reply = (value: object) => ({ response: { $case: r.$case, value } }) as RpcResponse
      switch (r.$case) {
        case 'chooseActive':
          return reply({ activeCharacterId: r.value.candidateIds[0] })
        case 'selectCard':
          return reply({ selectedDefinitionId: r.value.candidateDefinitionIds[0] })
        case 'switchHands':
          return reply({ removedHandIds: [] })
        case 'rerollDice':
          return reply({ diceToReroll: [] })
        case 'action': {
          const state = game.state
          const res = await ismctsSearch(state, who, hpLeaf, { config: { ...budget, seed: decision++ } })
          assert(!res.truncated && res.bestAction)
          if (res.earlyReturn) forced++
          else {
            searches++
            sims += res.actualBudget.simulationsCompleted
            errors += res.transitionErrors.length
            if (!res.validForPrimary) invalid++
          }
          const valid = r.value.action.flatMap((a, i) => (a.validity === ActionValidity.VALID ? [i] : []))
          assert.equal(valid.length, res.rootActions.length)
          const a = res.bestAction,
            dice = state.players[who].dice,
            sel = chooseDice(a.cost, dice)
          return reply({
            chosenActionIndex: valid[res.bestActionIndex],
            usedDice: a.autoSelectedDice?.length ? [...a.autoSelectedDice] : dice.filter((_, i) => sel[i]),
          })
        }
        default:
          throw Error('unknown RPC')
      }
    },
  }
  const result = await new SandboxRunner().runOne(configs, data, order<PlayerIO>(io, ai), {
    seed,
    seedDerivation: derivedSeeds,
    versionBehavior: version,
    replayVersion: version,
    onGameCreated: (g) => {
      game = g
    },
    onIoError: (e) => faults.push(String(e.message)),
  })
  assert.deepEqual(faults, [])
  return {
    seed,
    planSide: side,
    winner: result.winner,
    planId: t.planId,
    searches,
    forced,
    invalid,
    errors,
    sims,
    ms: Date.now() - start,
  }
}
type Played = Awaited<ReturnType<typeof play>>
async function main() {
  const start = Date.now(),
    args = process.argv.slice(2),
    smoke = args.includes('--smoke')
  assert(args[args.indexOf('--concurrency') + 1] === '4')
  const disk = statfsSync('D:/'),
    freeGiB = (disk.bavail * disk.bsize) / 2 ** 30
  assert(freeGiB >= 8)
  mkdirSync(out, { recursive: true })
  const trees = sample()
  const pilot = smoke ? null : read<{ ms: number; n: number; meanMs: number }>(out + '/smoke.json')
  if (pilot) assert(pilot.n >= 2 && pilot.n <= 32)
  const seeds = Array.from({ length: pilot?.n ?? 2 }, (_, i) => (smoke ? 93001 + i : 94001 + i))
  reserve([...seeds, ...(smoke ? [] : [93001, 93002])])
  const tasks = seeds.flatMap((seed) =>
    (smoke ? [trees[0], trees.at(-1)!] : trees).flatMap((t) =>
      ([0, 1] as const).map((side) => ({ seed, t, side })),
    ),
  )
  if (process.send) {
    process.on('message', async (i: number) => {
      const { seed, t, side } = tasks[i]
      process.send!(await play(t, seed, side))
    })
    return
  }
  const pre = {
    freeGiB,
    current: CURRENT_VERSION,
    gameVersion: version,
    versionBehavior: version,
    cli: 'run-ismcts-benchmark uses CURRENT_VERSION; default search timeout 500ms disabled here',
    budget: { ...budget, timeBudgetMs: null },
    initialPilot: {
      determinizations: 4,
      simulations: 32,
      roundActionBudget: 4,
      firstWaveMs: [192010, 198014, 210068, 239607],
    },
    opponent,
    pools,
    seeds,
    reservationErrors: 0,
    concurrency: 4,
    pilot,
    trees: trees.map(({ m, ...t }) => ({ ...t, context: read<Plan>(t.source).context.gameVersion })),
  }
  console.log(
    CURRENT_VERSION,
    trees.map((t) => t.planId),
    tasks.length,
  )
  if (!smoke) save('preflight', pre)
  let next = 0
  const games: Played[] = []
  await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise<void>((ok, fail) => {
          const child = fork(import.meta.filename, args)
          function send() {
            if (next < tasks.length) child.send(next++)
            else child.disconnect()
          }
          child.on('message', (g: Played) => {
            games.push(g)
            if (smoke || games.length % 64 === 0)
              console.log(games.length, g.ms, g.searches, g.invalid, g.errors, g.sims, Date.now() - start)
            send()
          })
          child.on('exit', (code) => (code === 0 ? ok() : fail(Error('worker ' + code))))
          send()
        }),
    ),
  )
  assert.equal(games.length, tasks.length)
  const ms = Date.now() - start,
    meanMs = mean(games.map((g) => g.ms))
  if (smoke) {
    const n = Math.min(32, Math.floor((1150000 * 4) / (trees.length * 2 * meanMs)))
    save('smoke', { ms, n, meanMs, games })
    console.log({ ms, n, meanMs })
  } else {
    save('games', { ms, games })
    report()
  }
}

export function wilson(w: number, n: number) {
  assert(n > 0 && w >= 0 && w <= n)
  const z = 1.959963984540054,
    p = w / n,
    d = 1 + (z * z) / n,
    c = (p + (z * z) / (2 * n)) / d,
    h = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / d
  return [w === 0 ? 0 : c - h, w === n ? 1 : c + h]
}
export function ranks(x: number[], y: number[]) {
  assert(x.length === y.length && x.length >= 2)
  const center = (a: number[]) => a.map((v) => a.reduce((s, u) => s + Math.sign(v - u), 0) / 2)
  const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * b[i], 0)
  const u = center(x),
    v = center(y),
    den = Math.sqrt(dot(u, u) * dot(v, v))
  let nx = 0,
    ny = 0,
    reverse = 0,
    comparable = 0
  for (const [i, a] of x.entries())
    for (const [j, b] of x.entries())
      if (j < i) {
        const p = Math.sign(a - b),
          q = Math.sign(y[i] - y[j])
        nx += Math.abs(p)
        ny += Math.abs(q)
        comparable += Math.abs(p * q)
        reverse += Number(p * q < 0)
      }
  return {
    rho: den ? dot(u, v) / den : null,
    tau: nx * ny ? (comparable - 2 * reverse) / Math.sqrt(nx * ny) : null,
    reverse,
    comparable,
    reversalRate: comparable ? reverse / comparable : null,
  }
}
export function clusters(g: G[]) {
  const by = new Map<number, G[]>()
  assert(g.length)
  for (const r of g) {
    assert(Number.isSafeInteger(r.seed) && [0, 1, null].includes(r.winner))
    by.set(r.seed, [...(by.get(r.seed) ?? []), r])
  }
  const seeds = [...by.keys()].sort((a, b) => a - b)
  return {
    seeds,
    values: seeds.map((s) => {
      const rows = by.get(s)!
      assert.deepEqual(rows.map((r) => r.planSide).sort(), [0, 1])
      return mean(rows.map(win))
    }),
  }
}
type Panel = ReturnType<typeof clusters>
// Within a common target, resample identical raw seeds jointly across families.
export function paired(panels: Panel[]) {
  const strata = new Map<string, number[]>()
  const membership = new Map<number, number[]>()
  const sums = new Map<number, number>()
  for (const [i, p] of panels.entries())
    for (const [j, s] of p.seeds.entries()) {
      membership.set(s, [...(membership.get(s) ?? []), i])
      sums.set(s, (sums.get(s) ?? 0) + (p.values[j] * 100) / p.values.length / panels.length)
    }
  for (const [s, list] of membership) {
    const key = list.join(',')
    strata.set(key, [...(strata.get(key) ?? []), sums.get(s)!])
  }
  let state = 20261225
  const samples = new Float64Array(10000)
  const groups = [...strata.values()]
  for (const i of samples.keys()) {
    let sum = 0
    for (const a of groups)
      for (const _ of a) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        sum += a[Math.floor((state / 4294967296) * a.length)]
      }
    samples[i] = sum
  }
  samples.sort()
  return {
    pp: stable(100 * mean(panels.map((p) => mean(p.values)))),
    ci: [stable(samples[249]), stable(samples[9749])],
    rawSeeds: sums.size,
  }
}
type Candidate = { planId: string; m: Matrix }
type Batch = { name: string; group: string; rows: Candidate[] }
function archiveBatches() {
  const batches: Batch[] = []
  for (const arm of arms)
    for (const n of [0, 1, 2, 3]) {
      const rows = generation(arm, n)
      if (rows.length >= 2) batches.push({ name: `${arm}/g${n}`, group: 'leilang', rows })
    }
  for (const kind of ['author', 'b2']) {
    const a = read<Archive>(evalPath(kind))
    assert.equal(a.evaluation.seedPool, 'E1')
    for (const r of Object.values(a.plans)) {
      const family = kind === 'author' ? r.group : r.labels[0].split(':')[1].split('.')[0]
      const name = kind + '/' + family
      let batch = batches.find((b) => b.name === name)
      if (!batch) batches.push((batch = { name, group: r.group, rows: [] }))
      batch.rows.push({ planId: r.planId, m: matrix(r) })
    }
  }
  for (const kind of ['dir1', 'dir2']) {
    const first = kind === 'dir1'
    const path = first
      ? 'output/dir1-prefallback-crossdeck-20261224/pairs'
      : 'output/dir2-global-group-rerank-20261224/games'
    const by = new Map<string, Matrix>()
    for (const file of readdirSync(path).filter((f) => f.endsWith('.json'))) {
      const g = read<{
        tree: string
        seed: number
        side: number
        ref: string
        opponent: string
        default: { win: boolean }
        pre: { win: boolean }
        results: Record<string, { winner: number | null }>
      }>(path + '/' + file)
      const ref = first ? g.opponent : g.ref
      const variants = first
        ? Object.entries({ default: g.default, pre: g.pre }).map(
            ([k, v]) => [k, { winner: v.win ? g.side : 1 - g.side }] as const,
          )
        : Object.entries(g.results)
      for (const [policy, v] of variants) {
        const id = g.tree + ':' + policy
        const m: Matrix = by.get(id) ?? {}
        const games = (m[ref] ??= [])
        games.push({ seed: g.seed, planSide: g.side, winner: v.winner })
        by.set(id, m)
      }
    }
    for (const [planId, m] of by) {
      const group = planId.startsWith('leihe') || planId.startsWith('p5-') ? 'leihe' : 'leilang'
      const name =
        kind +
        '/' +
        group +
        '/' +
        (!first && /^p\d-/.test(planId) ? 'P5' : m.train ? 'train' : 'water') +
        '/' +
        planId.split(':')[1]
      let b = batches.find((x) => x.name === name)
      if (!b) batches.push((b = { name, group, rows: [] }))
      b.rows.push({ planId, m })
    }
  }
  return batches.filter((b) => b.rows.length >= 2)
}
const average = (a: (number | null)[]) => {
  const numbers = a.filter((x) => x !== null)
  return numbers.length ? mean(numbers) : null
}
const stable = (n: number) => Math.round(n * 1e12) / 1e12
export function compare(rows: Candidate[], select: string[], target: string) {
  assert(!select.includes(target) && select.length && rows.length >= 2)
  const panels = rows.map((r) => clusters(r.m[target]))
  const seeds = panels[0].seeds
  for (const p of panels) assert.deepEqual(p.seeds, seeds)
  for (const key of select) {
    const expected = clusters(rows[0].m[key]).seeds
    for (const r of rows) assert.deepEqual(clusters(r.m[key]).seeds, expected)
  }
  const x = rows.map((r) => stable(mean(select.map((k) => mean(r.m[k].map(win))))))
  const y = panels.map((p) => mean(p.values))
  const order = (a: number[]) =>
    a.map((_, i) => i).sort((i, j) => a[j] - a[i] || rows[i].planId.localeCompare(rows[j].planId, 'en'))
  const picked = order(x),
    best = order(y)
  function top(k: number) {
    const ids = (a: number[]) => a.slice(0, k).map((i) => rows[i].planId)
    const at = (a: number[], j: number) => mean(a.slice(0, k).map((i) => panels[i].values[j]))
    const values = seeds.map((_, j) => at(best, j) - at(picked, j))
    return {
      picked: ids(picked),
      best: ids(best),
      regret: paired([{ seeds, values }]),
      outcome: seeds.map((_, j) => at(picked, j)),
    }
  }
  const top1 = top(1)
  return {
    select: select.join('+'),
    target,
    n: rows.length,
    seeds,
    ...ranks(x, y),
    wrong: y[picked[0]] < y[best[0]],
    ties: x.filter((v) => v === x[picked[0]]).length,
    top1,
    top3: rows.length >= 3 ? top(3) : null,
  }
}
function evaluate(b: Batch, external = false) {
  const refs = ['train', 'train-water', 'train-geo', 'pub-a', 'pub-b'].filter((k) => b.rows[0].m[k])
  for (const r of b.rows)
    assert.deepEqual(
      Object.keys(r.m)
        .filter((k) => k !== 'ISMCTS')
        .sort(),
      [...refs].sort(),
    )
  const tests = []
  for (const target of external ? ['ISMCTS'] : refs) {
    const available = refs.filter((k) => k !== target)
    for (const mask of Array.from({ length: 2 ** available.length - 1 }, (_, i) => i + 1)) {
      const select = available.filter((_, i) => mask & (1 << i))
      tests.push(compare(b.rows, select, target))
    }
  }
  return {
    name: b.name,
    group: b.group,
    games: Object.fromEntries(Object.entries(b.rows[0].m).map(([k, g]) => [k, g.length])),
    candidates: b.rows.map((r) => ({ id: r.planId, wr: rates(r.m) })),
    tests,
  }
}
type Audit = ReturnType<typeof evaluate>
function contrast(audits: Audit[], group: string, single: string, mix: string, target: string) {
  const rows = audits
    .filter((a) => a.group === group)
    .flatMap((a) => {
      const get = (k: string) => a.tests.find((t) => t.select === k && t.target === target)
      const s = get(single),
        m = get(mix)
      return s && m ? [{ name: a.name, s, m }] : []
    })
  assert(rows.length, `${group} ${mix} ${target}`)
  const describe = (arm: 's' | 'm') => {
    const ts = rows.map((r) => r[arm])
    return {
      rho: average(ts.map((t) => t.rho)),
      tau: average(ts.map((t) => t.tau)),
      defined: ts.filter((t) => t.rho !== null).length,
      wrong: mean(ts.map((t) => +t.wrong)),
      reversal: average(ts.map((t) => t.reversalRate)),
      regret1: mean(ts.map((t) => t.top1.regret.pp)),
      regret3: average(ts.map((t) => t.top3?.regret.pp ?? null)),
    }
  }
  const details = rows.map(({ name, s, m }) => {
    const diff = (k: 'top1' | 'top3') => ({
      seeds: s.seeds,
      values: m[k]!.outcome.map((v, i) => v - s[k]!.outcome[i]),
    })
    return { name, one: diff('top1'), three: s.top3 ? diff('top3') : null }
  })
  const three = details.flatMap((d) => (d.three ? [d.three] : []))
  return {
    group,
    single,
    mix,
    target,
    n: rows.length,
    n3: three.length,
    base: describe('s'),
    mixed: describe('m'),
    delta1: paired(details.map((d) => d.one)),
    delta3: three.length ? paired(three) : null,
    details: details.map((d) => ({
      name: d.name,
      delta1: paired([d.one]),
      delta3: d.three ? paired([d.three]) : null,
    })),
  }
}
function offline() {
  const audits = archiveBatches().map((b) => evaluate(b))
  const contrasts = [
    contrast(audits, 'leilang', 'train', 'train+pub-a', 'pub-b'),
    contrast(audits, 'leilang', 'train', 'train+pub-b', 'pub-a'),
    ...['train-water', 'train-geo'].flatMap((k) =>
      ['pub-a', 'pub-b'].map((t) => contrast(audits, 'leihe', k, 'train-water+train-geo', t)),
    ),
  ]
  return { audits, contrasts }
}
function anchor(games: Played[]) {
  const trees = sample()
  const pre = read<{ seeds: number[]; budget: object; gameVersion: string; opponent: string }>(
    out + '/preflight.json',
  )
  assert.deepEqual(pre.budget, { ...budget, timeBudgetMs: null })
  assert(pre.gameVersion === version && pre.opponent === opponent)
  assert.equal(games.length, trees.length * pre.seeds.length * 2)
  assert.equal(new Set(trees.map((t) => t.planId)).size, trees.length)
  const rows = trees.map((t) => ({ ...t, m: { ...t.m, ISMCTS: games.filter((g) => g.planId === t.planId) } }))
  const results = rows.map(({ m, ...t }) => {
    const gs = m.ISMCTS,
      c = rows.find((r) => r.planId === t.champion)!
    const p = clusters(gs),
      q = clusters(c.m.ISMCTS)
    assert.deepEqual(p.seeds, pre.seeds)
    assert.deepEqual(p.seeds, q.seeds)
    const w = gs.filter(win).length,
      d = gs.filter((g) => g.winner === null).length
    const delta = paired([{ seeds: p.seeds, values: p.values.map((v, i) => v - q.values[i]) }])
    const { ISMCTS, ...archive } = rates(m)
    return {
      ...t,
      deckCode: read<Plan>(t.source).context.deckCode,
      archive,
      archiveGames: Object.fromEntries(
        Object.entries(m)
          .filter(([k]) => k !== 'ISMCTS')
          .map(([k, g]) => [k, g.length]),
      ),
      w,
      d,
      l: gs.length - w - d,
      wr: ISMCTS,
      wilson: wilson(w, gs.length),
      delta,
      below: delta.pp < 0,
      strictCI: delta.ci[1] < 0,
    }
  })
  const me = results.filter((t) => collapse.includes(t.planId))
  const external: Audit[] = []
  for (const group of decks) {
    const subset = rows.filter((r) => r.group === group)
    for (const kind of ['1A', 'g3']) {
      const part = subset.filter((r) => r.label.startsWith('1A') === (kind === '1A'))
      if (part.length) external.push(evaluate({ name: kind + '/' + group, group, rows: part }, true))
    }
  }
  const correlations = external.flatMap((a) =>
    a.tests
      .filter((t) => !t.select.includes('+'))
      .map(({ select, n, rho, tau, reversalRate }) => ({ batch: a.name, select, n, rho, tau, reversalRate })),
  )
  const wolf = results.filter((t) => t.group === 'leilang')
  for (const select of ['train', 'pub-a', 'pub-b']) {
    const { rho, tau, reversalRate } = ranks(
      wolf.map((t) => t.archive[select]),
      wolf.map((t) => t.wr),
    )
    correlations.push({ batch: 'all/leilang', select, n: wolf.length, rho, tau, reversalRate })
  }
  const sum = (key: 'searches' | 'forced' | 'sims' | 'errors' | 'invalid') =>
    games.reduce((s, g) => s + g[key], 0)
  const diagnostics = {
    searches: sum('searches'),
    forced: sum('forced'),
    sims: sum('sims'),
    errors: sum('errors'),
    invalid: sum('invalid'),
  }
  assert.equal(diagnostics.sims, diagnostics.searches * budget.simulations * budget.determinizations)
  return {
    results,
    external,
    diagnostics,
    correlations,
    below: me.filter((t) => t.below).length,
    ties: me.filter((t) => !t.delta.pp).length,
    strict: me.filter((t) => t.strictCI).length,
  }
}
const fmt = (x: number | null) => (x === null ? '—' : x.toFixed(3))
const pct = (x: number | null) => (x === null ? '—' : (100 * x).toFixed(2))
const ci = (x: ReturnType<typeof paired> | null) => (x ? `${fmt(x.pp)} [${x.ci.map(fmt).join(', ')}]` : '—')
const deck = (s: string) => (s === 'leilang' ? '雷狼' : '雷合')
function report() {
  const start = Date.now()
  const { games, ms } = read<{ games: Played[]; ms: number }>(out + '/games.json')
  const a = anchor(games)
  const audit = offline()
  const external = a.external.flatMap((b) => {
    const wolf = b.group === 'leilang'
    return (wolf ? ['train'] : ['train-water', 'train-geo']).flatMap((k) =>
      (wolf
        ? ['train+pub-a', 'train+pub-a+pub-b']
        : ['train-water+train-geo', 'train-water+train-geo+pub-a']
      ).map((mix) => ({ ...contrast([b], b.group, k, mix, 'ISMCTS'), batch: b.name })),
    )
  })
  const short = ({ details, ...r }: ReturnType<typeof contrast>) => r
  const contrasts = audit.contrasts.map(short)
  const nGames = audit.audits.reduce(
    (s, b) => s + b.candidates.length * Object.values(b.games).reduce((x, y) => x + y, 0),
    0,
  )
  const summary = {
    gameVersion: version,
    current: CURRENT_VERSION,
    budget: { ...budget, timeBudgetMs: null },
    trees: a.results.length,
    games: games.length,
    ms,
    analysisMs: Date.now() - start,
    below: a.below,
    ties: a.ties,
    strict: a.strict,
    diagnostics: a.diagnostics,
    archiveBatches: audit.audits.length,
    archiveGames: nGames,
    contrasts,
    external: external.map((e) => ({ ...short(e), batch: e.batch })),
    costCny: 0,
  }
  save('summary', summary)
  save('ismcts-anchor', { ...a, ms, opponent, budget: summary.budget, games })
  save('diversity-audit', { ...audit, anchor: a.external, external, bootstrap: 10000 })
  const d = a.diagnostics
  const pilot = read<{ ms: number; meanMs: number; n: number }>(out + '/smoke.json')
  const first = a.results.filter((t) => t.label.startsWith('1A'))
  const wolf = first.filter((t) => t.group === 'leilang')
  const he = first.filter((t) => t.group === 'leihe')
  const lines = [
    '# 固定算力 ISMCTS 与对手筛选审计',
    '',
    `雷狼四棵 ME2 相比各自 g0 冠军，${a.below} 棵胜率更低，${a.ties} 棵持平，${
      4 - a.below - a.ties
    } 棵更高；只有 ${a.strict} 棵差值区间上限低于零。雷合没有同类 ME2 对照，不能据此确认跨卡组稳定性。`,
    '',
    `按 1A 归档第 1、2、11、12 名顺序，雷狼实测胜率为 ${wolf
      .map((t) => pct(t.wr) + '%')
      .join('、')}，雷合为 ${he
      .map((t) => pct(t.wr) + '%')
      .join('、')}。雷合归档第 11 名与冠军同分，说明对手过弱时无法可靠区分候选；不能将零遗憾解释为筛选准确。`,
    '',
    `雷狼在 pub-b 上用 train+pub-a 代替 train，所选第一名的胜率变化为 ${ci(
      contrasts[0].delta1,
    )} pp。雷合在 pub-a 上用双训练对手代替水、岩单对手，分别为 ${ci(contrasts[2].delta1)}、${ci(
      contrasts[4].delta1,
    )} pp。混合筛选的收益取决于比较对象。`,
    '',
    '## 版本和算力',
    '',
    `当前核心包 CURRENT_VERSION=${CURRENT_VERSION}，不是归档的 ${version}。src/mcts/cli/run-ismcts-benchmark.ts 用当前版本；本次直接调用 src/mcts/ismcts.ts 的 ismctsSearch。逐树核验 context.gameVersion，getData、versionBehavior、replayVersion 都指定 ${version}。这是当前引擎的旧规则模式，不是历史二进制复刻。`,
    '',
    `固定对手沿用 train / train-water 的卡组（${opponent}），仅替换策略。因此是外部策略，不是未见卡组。按座位派生洗牌、骰子及搜索随机流，搜索种子逐决策加一。HP 叶值、均匀先验、首个可选角色和卡牌、不换手不重投；计划树使用 General、evolutionV3，关闭回合求解。`,
    '',
    `4 次确定化 × 每次 32 次访问、根后 4 动作的首批四局用时 192.010–239.607 秒，停止该配置。改为 1×16、根后 0 动作，只执行根动作，不模拟对手反应。关闭默认 500 ms 截断。访问是固定叶值上的 PUCT 分配，不是 16 条完整对局。93001–93002 校准 8 局耗时 ${(
      pilot.ms / 1000
    ).toFixed(3)} 秒，平均 ${(pilot.meanMs / 1000).toFixed(
      3,
    )} 秒。按 1150 秒×4 / (32 局×单局均时) 向下取整，上限 32 个种子。正式从 94001 起共 ${
      pilot.n
    } 个原始种子，双座次每树 ${2 * pilot.n} 局。五份预留清单校验零冲突，未读取封存对局。`,
    '',
    `正式 4 个进程共 ${games.length} 局，用时 ${(ms / 1000).toFixed(2)} 秒。搜索 ${d.searches} 次，访问 ${
      d.sims
    } 次，单动作早退 ${d.forced} 次，非早退中不满足主指标条件 ${d.invalid} 次，转换错误 ${
      d.errors
    } 次。无网络、无模型调用，费用 ¥0。`,
    '',
    '## 外部锚点结果',
    '',
    '1A 每套卡组取归档各对手等权胜率前二、末二，对照为该组第一名；ME2 对照为同实验臂冠军。胜率仅计胜，平局不计胜。表内归档与 Wilson 区间用百分数，Δ 为本树减对照的百分点（pp）。Wilson 按局计算，忽略座次依赖；差值区间按种子配对。完整路径、行为标识、卡组码和归档分母见 ismcts-anchor.json 的 results。',
    '',
    '|卡组和标签|planId|归档各对手 %|胜/平/负|胜率 % [Wilson 95%]|对照|Δ pp [95%]|',
    '|---|---|---|---|---|---|---|',
    ...a.results.map(
      (t) =>
        `|${deck(t.group)} ${t.label}|${t.planId}|${Object.entries(t.archive)
          .map(([k, v]) => k + ' ' + pct(v))
          .join('；')}|${t.w}/${t.d}/${t.l}|${pct(t.wr)} [${t.wilson.map(pct).join(', ')}]|${t.champion}|${ci(
          t.delta,
        )}|`,
    ),
    '',
    '锚点排名对归档排名如下。all/leilang 合并不同批次，只描述样本，不视作独立重复。',
    '',
    '|批次|对手|树数|Spearman ρ|Kendall τ-b|反转 %|',
    '|---|---|---:|---:|---:|---:|',
    ...a.correlations.map(
      (r) => `|${r.batch}|${r.select}|${r.n}|${fmt(r.rho)}|${fmt(r.tau)}|${pct(r.reversalRate)}|`,
    ),
    '',
    '## 对手多样性',
    '',
    `共 ${audit.audits.length} 个分组、${nGames} 条归档对局记录。按实验臂和代、1A 卡组、B2 父代（含父代）、dir1 和 dir2 卡组与策略分别排名。dir2 单列 P5，排除只有一棵树的组。仅纳入对手齐全且双座次匹配的候选；g0–g3 合并 quick 和 confirm 作为 train。没有重算归档对局。`,
    '',
    '同一行只比较相同批次、相同留出对手。每个对手等权，每组等权。指标按单对手 → 混合显示。Δ 为混合所选树减单对手所选树的留出胜率；正值表示降低遗憾。样本数为 Top-1 / Top-3 的组数。',
    '',
    '|卡组或锚点子集|单 → 混合|留出|组数|ρ|τ-b|错选 %|反转 %|遗憾1 pp|遗憾3 pp|Δ1 pp [95%]|Δ3 pp [95%]|',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...[...contrasts, ...external].map((r) => {
      const pair = (k: keyof typeof r.base, f = fmt) => [r.base[k], r.mixed[k]].map(f).join(' → ')
      return `|${'batch' in r ? r.batch : deck(r.group)}|${r.single} → ${r.mix}|${r.target}|${r.n}/${
        r.n3
      }|${pair('rho')}|${pair('tau')}|${pair('wrong', pct)}|${pair('reversal', pct)}|${pair(
        'regret1',
      )}|${pair('regret3')}|${ci(r.delta1)}|${ci(r.delta3)}|`
    }),
    '',
    '## 解释与建议',
    '',
    'Spearman 用平均秩，Kendall 用 τ-b。反转率是两边都不并列的候选对中顺序相反的比例。常数列或无可比对记为 —，均值跳过未定义值。筛选并列按候选 ID 英文排序，留出并列最优不算选错。遗憾是留出最优 k 棵平均胜率减筛选前 k 棵的留出均值；不足 3 棵不计算，恰好 3 棵时必为零。',
    '',
    '区间固定已选集合和观测最优集合，按原始种子连同两座、所有候选一起有放回抽样 10,000 次，取 2.5% 和 97.5% 分位点。汇总按种子覆盖的组集合分层，共用种子同步抽样。共享父代、冠军、种子和不同策略下复用的树不是独立重复。区间不包含重新筛选、家族抽样及多重比较的不确定性。',
    '',
    '留出只针对本次筛选，对手可能参与过历史演化，训练和公开对手也可能共享原始种子。1A 按归档强弱选样，ME2 按历史崩溃选样，所以锚点子集不是无偏的候选总体。完整留一法、各非空子集、逐组选项和区间见 diversity-audit.json 的 audits、anchor 和 external。',
    '',
    '建议雷狼保留 train 与一个公开对手作筛选，轮换另一个对手复核，同时跟踪 Top-3；雷合保留单岩对照，不直接以双对手替代。当前锚点仅用于检查明显退化，不作为自动淘汰依据。独立验证应预先固定候选，增加非封存种子，并分开检验搜索深度和对手卡组变化。',
  ]
  writeFileSync(out + '/REPORT.md', lines.join('\n') + '\n')
  console.log({
    ms,
    diagnostics: d,
    below: a.below,
    ties: a.ties,
    strict: a.strict,
    nGames,
    analysisMs: summary.analysisMs,
  })
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  if (process.argv.includes('--report')) report()
  else await main()
}
