// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY, without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import '@gi-tcg/core/builder'
import { Game, exposeState, type DeckConfig, type GameState } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import { ActionValidity, PbEntityArea, createRpcRequest, createRpcResponse, type Notification, type RpcResponse } from '@gi-tcg/typings'
import { createSeededInitialState } from '../../src/sandbox/seeded-game.js'
import { mulberry32 } from '../../src/learning/attribution/potential.js'
import { assertSeedPoolReadable, assertSeedPoolsV1, seedPoolReservationErrors } from '../../src/runtime/plan-oneshot/seed-pools.js'
import { PlanPlayerIO } from '../../src/runtime/plan-oneshot/plan-player-io.js'
import { loadPortfolioWithValidation, routeSingle } from '../../src/runtime/plan-oneshot/portfolio.js'
import type { AnyGamePlanV1V2 as Plan } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import type { RpcAction } from '../../src/runtime/plan-oneshot/action-match.js'
import { buildPublicClone, viewObservationOf } from '../../src/runtime/plan-oneshot/tactical-public-engine.js'
import { temporalRoundBucketOf } from '../../src/runtime/plan-oneshot/temporal-telemetry.js'

const base = 'output/v3-then-fallbacks-b2-20261224'
const root = 'output/cf-responsive-continuation-snr-20261225'
const version = 'v4.0.0'
const data = getData(version)
const sides = [0, 1] as const
type Side = 0 | 1
type Result = { seed: number, planSide: Side, winner: Side | null, rounds: number }
type Ref = { id: string, kind: string, path: string, seeds: number[], planId: string }
type Entry = { manifestPath: string, behaviorId: string, deckGroup: string, planId: string }
type Child = Entry & { id: string, parent: string, valid: boolean }
type Archive = {
  evaluation: { seedPool: string, deckGroups: Record<string, { refs: Ref[], seedPools: string[], rawSeeds: number[] }> }
  parents: Record<string, Entry>, children: Child[]
  plans: Record<string, { refs: Record<string, { perGame: Result[] }> }>
}
const read = <T>(p: string): T => JSON.parse(readFileSync(p, 'utf8'))
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 20)
const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
function save(p: string, value: unknown) {
  writeFileSync(p + '.tmp', typeof value === 'string' ? value : JSON.stringify(value))
  renameSync(p + '.tmp', p)
}
const archive = read<Archive>(base + '/analysis/evaluation.json')
const groups = archive.evaluation.deckGroups
const configs = Object.values(groups).flatMap(g => g.seedPools.map(p => assertSeedPoolsV1(read(p))))
const stream = (group: string, index: number, side: Side, turn: number, k: number) =>
  31000000 + (group === 'leihe' ? 100000 : 0) + index * 2000 + side * 1000 + turn * 8 + k
export function preflight() {
  assert.equal(archive.evaluation.seedPool, 'E1')
  const extra: number[] = []
  const raw: number[] = []
  for (const [name, g] of Object.entries(groups)) {
    assert(g.rawSeeds.length >= 24)
    g.rawSeeds = g.rawSeeds.slice(0, 24)
    for (const p of g.seedPools) {
      const e = assertSeedPoolReadable(assertSeedPoolsV1(read(p)), 'E1', 'reflect')
      assert(g.rawSeeds.every(s => e.rawSeeds.includes(s)))
    }
    for (const r of g.refs) {
      assert(['public-ref', 'evolution'].includes(r.kind))
      assert.deepEqual(r.seeds, g.rawSeeds.slice(0, r.kind === 'public-ref' ? 16 : 24))
    }
    raw.push(...g.rawSeeds)
    for (const i of g.rawSeeds.keys()) if (i >= 16) for (const side of sides) {
      for (let t = 0; t < 32; t++) for (let k = 0; k < 8; k++) extra.push(stream(name, i, side, t, k))
    }
  }
  for (const c of configs) {
    const protectedPools = c.pools.filter(p => p.id !== 'E1' && !(p.id === 'V0' && c.rotation.some(x => x.evidencePoolId === 'E1' && x.ratingPoolId === p.id)))
    assert.equal(seedPoolReservationErrors({ ...c, pools: protectedPools }, [{ label: 'E1', seeds: raw }]).length, 0, 'E1 collision')
    assert.equal(seedPoolReservationErrors(c, [{ label: 'B', seeds: extra }]).length, 0, 'B collision')
  }
  return { configs: configs.length, reserved: extra.length, collisions: 0 }
}
export function guard(group: string, seed: number) {
  assert(groups[group]?.rawSeeds.slice(16).includes(seed), 'not in training split')
}
const checked = preflight()
const decode = (p: Plan) => DEFAULT_ASSETS_MANAGER.decode(p.context.deckCode) as DeckConfig
async function load(e: Entry) {
  const { portfolio } = await loadPortfolioWithValidation(e.manifestPath)
  assert(portfolio && portfolio.general.planId === e.planId)
  return portfolio
}
type Portfolio = Awaited<ReturnType<typeof load>>
export async function setup(parent: string, refIndex = 0) {
  const e = archive.parents[parent]
  const group = e.deckGroup
  const ref = groups[group].refs.filter(r => r.kind === 'evolution')[refIndex]
  const opponent = read<Plan>(ref.path)
  assert.equal(opponent.planId, ref.planId)
  const pi = await load(e)
  const children = archive.children.filter(c => c.parent === parent && c.valid && c.behaviorId !== e.behaviorId)
    .filter((c, i, a) => a.findIndex(o => o.behaviorId === c.behaviorId) === i)
  const variants = await Promise.all(children.map(load))
  const results = (p: Entry, id: string) => archive.plans[group + '|' + p.behaviorId].refs[id].perGame
  return { parent, group, ref, pi, opponent, variants, children, results }
}
type Setup = Awaited<ReturnType<typeof setup>>
function makeIO(s: Setup, side: Side, portfolio?: Portfolio) {
  const plan = portfolio?.general ?? s.opponent
  const other = portfolio ? s.opponent : s.pi.general
  const counts = new Map<number, number>()
  for (const id of decode(other).cards) counts.set(id, (counts.get(id) ?? 0) + 1)
  return new PlanPlayerIO({ side, plan, gameData: data, traceSignatures: 'lean', opponentDeckCards: counts,
    single: portfolio ? routeSingle(portfolio, other.context.deckCode) ?? undefined : undefined,
    layered: !!portfolio, evolutionV3: !!portfolio,
    trace: { side, planId: plan.planId, parentPlanId: plan.parentPlanId, opponentPolicy: other.planId, gameVersion: version } })
}
function choice(r: RpcResponse) {
  assert(r.response?.$case === 'action')
  return r.response.value.chosenActionIndex
}
const key = (a: RpcAction) => JSON.stringify(a.action)
function category(a: RpcAction) {
  const x = a.action!
  return x.$case + (x.$case === 'playCard' ? x.value.cardDefinitionId : x.$case === 'useSkill' ? x.value.skillDefinitionId : x.$case === 'switchActive' ? x.value.characterDefinitionId : '')
}
function alternatives(actions: RpcAction[], actual: number, proposed: number[]) {
  const out = [actual]
  const valid = actions.map((a, i) => i).filter(i => actions[i].validity === ActionValidity.VALID)
  const add = (i: number) => {
    if (valid.includes(i) && out.length < 4 && !out.includes(i)) out.push(i)
  }
  proposed.forEach(add)
  for (const i of valid) if (!out.some(j => actions[j].action?.$case === actions[i].action?.$case)) add(i)
  valid.forEach(add)
  return out
}
// Record only publicly revealed exits. Unknown costs such as tuning remove an anonymous slot.
function ledger() {
  const spent: number[][] = [[], []]
  let supported = true
  const hidden = (v: number) => v === PbEntityArea.HAND || v === PbEntityArea.PILE
  function observe(n: Notification) {
    for (const item of n.mutation) {
      const m = item.mutation
      if (m?.$case === 'createEntity' && hidden(m.value.where)) supported = false
      if (m?.$case === 'moveEntity') {
        const v = m.value
        if (v.fromWho !== v.toWho || (!hidden(v.fromWhere) && hidden(v.toWhere))) supported = false
        if (hidden(v.fromWhere) && !hidden(v.toWhere)) spent[v.fromWho].push(v.entity?.definitionId ?? 0)
      }
      if (m?.$case === 'removeEntity' && hidden(m.value.where)) spent[m.value.who].push(m.value.entity?.definitionId ?? 0)
    }
  }
  return { observe, snapshot: () => supported ? spent.map(x => [...x]) : null }
}
type View = ReturnType<typeof exposeState>
type PublicPoint = { view: View, side: Side, spent: number[][], decks: [DeckConfig, DeckConfig], group: string, index: number, turn: number }
export function sample(p: PublicPoint, k: number): GameState {
  assert(k >= 0 && k < 8 && Number.isInteger(k) && p.turn >= 0 && p.turn < 32 && Number.isInteger(p.turn))
  guard(p.group, groups[p.group].rawSeeds[p.index])
  const seed = stream(p.group, p.index, p.side, p.turn, k)
  const observed = viewObservationOf(p.view, p.side, { data, gameVersion: version, purpose: 'action' })
  if (!observed.ok) throw new Error('view: ' + observed.reason + ' ' + observed.detail)
  const clone = buildPublicClone(observed.observation, { data, version })
  const { initialState, derivation } = createSeededInitialState({ data, decks: p.decks, rawSeed: seed, config: { versionBehavior: version } })
  const players = sides.map(who => {
    const pub = observed.observation.players[who]
    const player = clone.players[who]
    const pool = [...initialState.players[who].pile]
    const remove = (id: number) => {
      const i = pool.findIndex(x => x.definition.id === id)
      assert(i >= 0, 'card not in declared deck')
      pool.splice(i, 1)
    }
    for (const id of p.spent[who]) if (id) remove(id)
    for (const c of player.hands) remove(c.definition.id)
    const rng = mulberry32(derivation.seeds.policy[who])
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1))
      const tmp = pool[i]
      pool[i] = pool[j]
      pool[j] = tmp
    }
    pool.splice(0, p.spent[who].filter(x => !x).length)
    const cards = pool.map((c, i) => ({ ...c, id: -100000 - who * 1000 - i }))
    const hands = who === p.side ? player.hands : cards.splice(0, pub.handCount)
    assert.equal(cards.length, pub.pileCount, 'unsupported card flow')
    const dice = who === p.side ? player.dice : Array.from({ length: pub.diceCount }, () => 1 + Math.floor(rng() * 8))
    return { ...player, dice, hands, pile: cards, initialPile: initialState.players[who].initialPile }
  })
  const random = derivation.seeds.dice
  return { ...clone, config: { ...clone.config, randomSeed: random }, iterators: { ...clone.iterators, random }, players: [players[0], players[1]] }
}
function memory(io: PlanPlayerIO) {
  // The internal method copies observable counters, never the live engine or its cursor.
  return io['forkShadow']()
}
type Point = { pub: PublicPoint, state: GameState, self: PlanPlayerIO, opp: PlanPlayerIO, actions: RpcAction[], indices: number[], proposed: number[], seed: number }
export async function replay(s: Setup, seed: number, side: Side, fixture = false) {
  guard(s.group, seed)
  const other = side === 0 ? 1 : 0
  const decks: [DeckConfig, DeckConfig] = [decode(s.pi.general), decode(s.opponent)]
  if (side) decks.reverse()
  const { initialState } = createSeededInitialState({ data, decks, rawSeed: seed, config: { versionBehavior: version } })
  const game = new Game(initialState)
  const self = makeIO(s, side, s.pi)
  const opp = makeIO(s, other)
  for (const io of [self, opp]) io.attachGameContext({ data, stateProvider: () => game.state })
  const shadows = s.variants.map(v => makeIO(s, side, v))
  const log = ledger()
  const points: Point[] = []
  const seen = new Set<string>()
  let turn = 0
  let fault: unknown
  game.onIoError = e => { fault = e }
  game.players[other].io = opp
  game.players[side].io = {
    notify(n) {
      self.notify(n)
      log.observe(n)
      shadows.forEach(io => io.notify(n))
    },
    rpc(req) {
      const r = req.request
      if (r?.$case !== 'action') {
        shadows.forEach(io => { void io.rpc(req) })
        return self.rpc(req)
      }
      return (async () => {
      const state = game.state
      const before = memory(self)
      const res = await self.rpc(req)
      const actual = choice(res)
      const proposed = await Promise.all(shadows.map(async io => choice(await memory(io).rpc(req))))
      const actions = r.value.action
      const indices = alternatives(actions, actual, proposed)
      const round = temporalRoundBucketOf(state.roundNumber)
      seen.add(round + ':' + category(actions[actual]))
      const spent = log.snapshot()
      if (turn < 32 && spent && indices.length === 4 && (fixture || proposed.some(i => i !== actual)) &&
        state.players.every(x => x.characters.filter(c => c.variables.alive).length >= 2) && !state.players[other].declaredEnd) {
        const pub = { view: exposeState(side, state), side, spent, decks, group: s.group, index: groups[s.group].rawSeeds.indexOf(seed), turn }
        points.push({ pub, state, self: before, opp: memory(opp), actions, indices, proposed, seed })
      }
      // Teacher-force the observed prefix, not each child's hypothetical trajectory.
      await Promise.all(shadows.map(io => io.rpc(createRpcRequest('action', { action: [actions[actual]] }))))
      turn++
      return res
      })()
    },
  }
  const winner = await game.start()
  if (fault) throw fault
  const row = s.results(archive.parents[s.parent], s.ref.id).find(x => x.seed === seed && x.planSide === side)
  const no = s.results(archive.parents[s.parent], s.ref.id).indexOf(row!) + 1
  const path = `${base}/analysis/eval/${s.group}/${archive.parents[s.parent].behaviorId}/${s.ref.id}/game-${String(no).padStart(4, '0')}/plan_trace.json`
  const trace = read<ReturnType<PlanPlayerIO['getTraceFile']>>(path)
  assert(trace.seed === seed && trace.side === side)
  const entries = self.getTraceFile().entries
  const mismatch = entries.findIndex((entry, i) => entry.sigHash !== trace.entries[i]?.sigHash || hash(entry.chosen) !== hash(trace.entries[i]?.chosen))
  assert(mismatch === -1 && entries.length === trace.entries.length && row?.winner === winner && row.rounds === game.state.roundNumber, `archive mismatch ${path} entry ${mismatch}`)
  return { points, seen, win: Number(winner === side), rounds: game.state.roundNumber, seed, side }
}

type Branch = { win: number, responses: number, rounds: number, first: string, start: string }
async function branch(state: GameState, self: PlanPlayerIO, opp: PlanPlayerIO, action: RpcAction, actual: boolean): Promise<Branch> {
  const game = new Game(state)
  const side = state.currentTurn
  let first = ''
  let responses = 0
  let fault: unknown
  game.onIoError = e => { fault = e }
  for (const who of sides) {
    const io = who === side ? self : opp
    game.players[who].io = {
      notify: n => io.notify(n),
      rpc(req) {
        const r = req.request
        if (r?.$case !== 'action') return io.rpc(req)
        if (who !== side) return io.rpc(req).then(res => {
          if (r.value.action[choice(res)].action?.$case !== 'declareEnd') responses++
          return res
        })
        if (first) return io.rpc(req)
        const i = r.value.action.findIndex(a => key(a) === key(action) && a.validity === ActionValidity.VALID)
        assert(i >= 0, 'root action unavailable')
        const selected = r.value.action[i]
        first = key(selected)
        const input = actual ? req : createRpcRequest('action', { action: [selected] })
        return io.rpc(input).then(res => {
          if (actual) assert.equal(choice(res), i, 'A actual changed')
          return createRpcResponse('action', { chosenActionIndex: i, usedDice: [...selected.autoSelectedDice] })
        })
      },
    }
  }
  const winner = await game.start()
  if (fault) throw fault
  assert(first && game.state.phase === 'gameEnd')
  return { win: Number(winner === side), responses, rounds: game.state.roundNumber, first,
    start: hash([exposeState(side, state), state.iterators, state.players.map(p => [...p.hands, ...p.pile].map(c => c.definition.id))]) }
}
export async function compare(s: Setup, p: Point, k: number | null) {
  const state = k === null ? p.state : sample(p.pub, k)
  const rows: Branch[] = []
  for (const i of p.indices) {
    const opp = k === null ? memory(p.opp) : makeIO(s, p.pub.side ? 0 : 1)
    rows.push(await branch(state, memory(p.self), opp, p.actions[i], k === null && i === p.indices[0]))
  }
  assert.equal(new Set(rows.map(x => x.start)).size, 1)
  return rows
}
type Replay = Awaited<ReturnType<typeof replay>>
function observation(games: Replay[], p: Point, i: number) {
  const bucket = temporalRoundBucketOf(p.pub.view.roundNumber)
  const matching = games.filter(g => g.seen.has(bucket + ':' + category(p.actions[i])))
  return { n: matching.length, wr: matching.length ? mean(matching.map(g => g.win)) : null }
}
async function measure(s: Setup, games: Replay[], g: Replay, p: Point) {
  const start = performance.now()
  const a = await compare(s, p, null)
  assert(a[0].win === g.win && a[0].rounds === g.rounds, 'A replay continuation drift')
  const middle = performance.now()
  const b: Branch[][] = []
  for (let k = 0; k < 8; k++) b.push(await compare(s, p, k))
  const end = performance.now()
  const wins = (v: Branch[]) => v.map(r => r.win)
  return { parent: s.parent, ref: s.ref.id, seed: g.seed, side: g.side, turn: p.pub.turn, round: p.pub.view.roundNumber,
    actions: a.map(x => x.first), obs: p.indices.map(i => observation(games, p, i)),
    votes: Object.fromEntries(s.children.map((c, i) => [c.id, p.indices.indexOf(p.proposed[i])])),
    a: wins(a), b: b.map(wins), responses: [...a, ...b.flat()].map(x => x.responses), aMs: middle - start, bMs: end - middle }
}
type Probe = Awaited<ReturnType<typeof measure>>
const smoke = process.argv.includes('--smoke')
const dir = root + (smoke ? '/smoke' : '')
const resume = process.argv.includes('--resume')
const tasks = Object.entries(archive.parents).flatMap(([parent, e]) => groups[e.deckGroup].refs.filter(r => r.kind === 'evolution').map((r, index) => ({ parent, index, ref: r.id }))).slice(0, smoke ? 1 : undefined)
const fingerprint = hash([archive.parents, archive.children.map(c => c.behaviorId), 'snr-v1'])
async function study(task: typeof tasks[number]) {
  const s = await setup(task.parent, task.index)
  const games: Replay[] = []
  for (const seed of s.ref.seeds.slice(16, smoke ? 18 : 24)) for (const side of sides) games.push(await replay(s, seed, side))
  const probes: Probe[] = []
  const skipped: string[] = []
  const covered = s.children.map(() => 0)
  for (const side of sides) {
    const score = (p: Point) => p.proposed.reduce((n, i, j) => n + (p.indices.indexOf(i) > 0 ? 1 / (1 + covered[j]) : 0), 0)
    const diversity = (p: Point) => new Set(p.proposed.map(i => key(p.actions[i]))).size
    const sorted = games.filter(g => g.side === side).flatMap(g => g.points).sort((a, b) => diversity(b) - diversity(a) || score(b) - score(a) || b.pub.turn - a.pub.turn)
    for (const p of sorted) {
      const g = games.find(x => x.side === side && x.seed === p.seed)!
      const file = `${dir}/${task.parent}-${s.ref.id}-${g.seed}-${g.side}-${p.pub.turn}.json`
      let result: Probe
      try {
        if (resume && existsSync(file)) {
          const cache = read<{ fingerprint: string, result: Probe }>(file)
          assert.equal(cache.fingerprint, fingerprint)
          result = cache.result
        } else {
          result = await measure(s, games, g, p)
          save(file, { fingerprint, result })
        }
      } catch (e) {
        const msg = (e as Error).message
        if (!/^(view:|unsupported card flow|card not in declared deck|root action unavailable|A replay continuation drift|A actual changed)/.test(msg)) throw e
        skipped.push(msg.split('\n')[0])
        continue
      }
      probes.push(result)
      s.children.forEach((c, j) => { if (result.votes[c.id] > 0) covered[j]++ })
      break
    }
    if (smoke && probes.length) break
  }
  console.log(task, games.length, probes.length, covered, skipped.slice(0, 3))
  save(`${dir}/${task.parent}-${task.ref}.json`, { games: games.length, probes, skipped })
}

type Run = { jobs: number, elapsedMs: number, resume: boolean, games: number, skipped: string[], probes: Probe[] }
const signals = ['obs', 'A', 'B1', 'B4', 'B8'] as const
type Signal = typeof signals[number]
function metrics(pairs: { x: number, y: number }[]) {
  const mx = mean(pairs.map(p => p.x))
  const my = mean(pairs.map(p => p.y))
  const sx = new Set(pairs.map(p => p.x)).size > 1 ? Math.sqrt(mean(pairs.map(p => (p.x - mx) ** 2))) : 0
  const sy = new Set(pairs.map(p => p.y)).size > 1 ? Math.sqrt(mean(pairs.map(p => (p.y - my) ** 2))) : 0
  const labels = pairs.filter(p => p.y !== 0)
  const scores = pairs.filter(p => p.y > 0).flatMap(p => pairs.filter(q => q.y <= 0).map(q => (1 + Math.sign(p.x - q.x)) / 2))
  return { n: pairs.length, positive: pairs.filter(p => p.y > 0).length, directional: labels.length,
    r: sx && sy ? mean(pairs.map(p => (p.x - mx) * (p.y - my))) / sx / sy : null,
    sign: labels.length ? mean(labels.map(p => Number(p.x * p.y > 0))) : null,
    auc: scores.length ? mean(scores) : null, sd: sx || 0 }
}
const fmt = (n: number | null) => n === null || !Number.isFinite(n) ? '—' : n.toFixed(3)
function report(run: Run) {
  const { probes } = run
  const rows = archive.children.filter(c => c.valid && probes.some(p => c.id in p.votes)).map(c => {
    const parent = archive.parents[c.parent]
    const refs = groups[c.deckGroup].refs.filter(r => r.kind === 'public-ref')
    assert.deepEqual(refs.map(r => r.id).sort(), ['pub-a', 'pub-b'])
    const labels = refs.flatMap(r => {
      const games = (e: Entry) => archive.plans[e.deckGroup + '|' + e.behaviorId].refs[r.id].perGame
      const baseGames = games(parent)
      assert.equal(baseGames.length, 32)
      assert.equal(games(c).length, 32)
      return games(c).map((x, i) => {
        const y = baseGames[i]
        assert(x.seed === y.seed && x.planSide === y.planSide && r.seeds.includes(x.seed))
        return Number(x.winner === x.planSide) - Number(y.winner === y.planSide)
      })
    })
    const points = probes.filter(p => p.votes[c.id] > 0).map(p => {
      const i = p.votes[c.id]
      const b = p.b.map(w => w[i] - w[0])
      const actual = p.obs[0].wr
      const alt = p.obs[i].wr
      return { obs: actual === null || alt === null ? null : alt - actual, A: p.a[i] - p.a[0], B1: b[0], B4: mean(b.slice(0, 4)), B8: mean(b) }
    })
    const aggregate = (key: Signal) => points.length && points.every(p => p[key] !== null) ? mean(points.map(p => p[key]!)) : null
    return { id: c.id, parent: c.parent, y: mean(labels), n: points.length, obs: aggregate('obs'), A: aggregate('A'), B1: aggregate('B1'), B4: aggregate('B4'), B8: aggregate('B8') }
  })
  const results = signals.map(signal => {
    const evaluate = (rs: typeof rows) => metrics(rs.flatMap(r => r[signal] === null ? [] : [{ x: r[signal], y: r.y }]))
    return { signal, ...evaluate(rows), common: evaluate(rows.filter(r => r.obs !== null)),
      within: Object.fromEntries(Object.keys(archive.parents).map(parent => [parent, evaluate(rows.filter(r => r.parent === parent))])) }
  })
  const contrasts = probes.flatMap(p => [1, 2, 3].map(i => p.b.map(w => w[i] - w[0])))
  const variance = mean(contrasts.map(v => v.reduce((n, x) => n + (x - mean(v)) ** 2, 0) / 7))
  const power = Math.max(0, mean(contrasts.map(v => mean(v) ** 2)) - variance / 8)
  const noise = [1, 4, 8].map(k => {
    const draws = contrasts.flatMap(v => Array.from({ length: 8 / k }, (_, i) => mean(v.slice(i * k, (i + 1) * k))))
    const disjoint = contrasts.flatMap(v => Array.from({ length: Math.floor(4 / k) }, (_, i) => mean(v.slice(i * k, i * k + k)) - mean(v.slice(4 + i * k, 4 + i * k + k))))
    return { k, rmsNoise: Math.sqrt(variance / k), snr: variance ? Math.sqrt(power * k / variance) : null,
      splitNoise: disjoint.length ? Math.sqrt(mean(disjoint.map(x => x * x)) / 2) : null, nonzero: mean(draws.map(x => Number(x !== 0))) }
  })
  const aMs = mean(probes.map(p => p.aMs)) / 4
  const bMs = mean(probes.map(p => p.bMs)) / 32
  const costs = [10, 20].flatMap(m => [1, 4, 8].map(k => ({ m, k, serialSec: m * 4 * k * bMs / 1000, ideal4Sec: m * k * bMs / 1000 })))
  const responses = probes.flatMap(p => p.responses)
  const within = results.map(r => {
    const rs = rows.filter(x => x[r.signal] !== null)
    const comparisons = rs.flatMap(x => rs.filter(y => x.parent === y.parent && x.y > y.y)
      .map(y => (1 + Math.sign(x[r.signal]! - y[r.signal]!)) / 2))
    return { signal: r.signal, pairs: comparisons.length, accuracy: comparisons.length ? mean(comparisons) : null }
  })
  const stats = { n: probes.length, branches: responses.length, responsive: responses.filter(x => x > 0).length,
    aNonzero: mean(probes.flatMap(p => p.a.slice(1).map(x => Number(x !== p.a[0])))),
    uniqueLabels: new Set(rows.filter(r => r.n).map(r => r.parent)).size,
    profiles: new Set(rows.filter(r => r.n).map(r => probes.map(p => p.votes[r.id] ?? '-').join(','))).size }
  const summary = { schema: 'cf-responsive-snr/1', verdict: 'NO-GO', checked, stats, jobs: run.jobs, elapsedMs: run.elapsedMs, resumed: run.resume,
    games: run.games, skipped: run.skipped, results, within, rows, noise, variance, power, costs, aMs, bMs, probes }
  save(dir + '/summary.json', summary)
  save(dir + '/REPORT.md', `# 可响应训练对手的同点续打检验

**NO-GO：不接入生产 reflect。** ${rows.length} 个不同子代中，${rows.filter(r => r.n).length} 个在选点上提出了可测替代；只来自 ${stats.uniqueLabels} 个父代，实际投票组合只有 ${stats.profiles} 种。不能把这些子代当成独立重复，也不能把整份计划的效果归给一次动作。以下是离线探索结果，不是因果认证。模型、网络调用和新增费用均为零。

## 训练和样本外参照

数据来自 output/v3-then-fallbacks-b2-20261224/analysis/evaluation.json 和同目录 eval 下的训练轨迹。按行为标识在每个父代内去重。雷狼用 train，雷合用 train-water、train-geo。双座次只重放 E1 第 17–24 个种子，公开参照 pub-a、pub-b 各取前 16 个种子双座次。两边种子和对手都不同。标签 y 是 64 局配对的子代减父代胜率，平局不计胜。三个来源配置通过 seedPoolReservationErrors，原始及派生值冲突为零。仅排除 E1 本身及其声明的 V0 同池别名；B 的模拟随机流对全部池检查。没有读取封存对局或结果。

重放 ${run.games} 局，逐条核对己方归档签名和动作，并核对终局胜者与轮数。子代在父代可见历史上评估，过去行动以单候选请求强制跟随父代。限前 32 次己方决策、双方至少两名角色存活、对方未结束、至少四个合法动作。排除未知造牌或跨区转移无法重建的前缀。每个父代×对手×座次优先挑子代意见最多样、再按尚少覆盖的子代加权、再偏后期的一个点。三个替代优先用子代提议，再补不同类别。共 ${probes.length} 点，尝试后跳过 ${run.skipped.length} 点（原因见 summary.json）。没有按胜负择点。检查点记录动作、票、胜负、响应数和耗时，不保存整局。

## 三种预测信号

每个子代只平均其提出不同且入选动作的点；无提议不记为零。观测信号按 temporalRoundBucketOf 的 R1/R2/R3+，在同父代同训练对手内按局去重，比较替代与实际动作类别及技能、卡牌或切换目标定义的条件胜率；调和只分动作类。无样本记缺失，不按零胜率处理。共同集要求每个点都有观测值。r 是 Pearson 相关；符号分母排除 y=0，预测平局不算正确；AUROC 比较 y>0 对 y≤0，同分计半。— 表示不可估。

|信号|子代数|提升数|r|符号一致率|分母|AUROC|共同集 n|共同集 r|共同集 AUROC|
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
${results.map(x => `|${x.signal}|${x.n}|${x.positive}|${fmt(x.r)}|${fmt(x.sign)}|${x.directional}|${fmt(x.auc)}|${x.common.n}|${fmt(x.common.r)}|${fmt(x.common.auc)}|`).join('\n')}

同父代内部排序准确率（只比 y 不等的子代，预测同分算半）：${within.map(x => `${x.signal} ${fmt(x.accuracy)}（${x.pairs} 对）`).join('，')}。这些比较共享子代，不能当作独立样本。不同父代的胜率变化幅度也会影响合并相关性。

样本偏向提升。对所有有方向的续打样本一律预测提升，符号一致率就是 ${fmt(results[1].positive / results[1].directional)}。因此不能把 B8 的 ${fmt(results[4].sign)} 解读成优于简单猜测。A 的合并相关为 ${fmt(results[1].r)}，但同父代排序仅 ${fmt(within[1].accuracy)}；B8 同父代排序为 ${fmt(within[4].accuracy)}。当前证据不足以用续打替代观测或独立评测。

A 是样本内训练回放续打，仅供低方差对照。保留真实状态、随机游标和两侧可见决策记忆。实际动作分支必须复现归档终局胜负和轮数。A 的 ${probes.length * 3} 个对比中非零占 ${fmt(stats.aNonzero)}。单次真实流不能估计 A 的跨流方差。观测读数也没有 K 次重复，不把相关性称为信噪比。

B 从玩家视图和已知双方牌表出发，扣除己方手牌、已知打出和匿名消耗，重新抽取隐藏手牌、双方牌序、对手骰色及后续随机流。每个 k 内四分支共享同一份样本。此为张数和公开耗牌约束下的近似先验，不是按对手行为推断的后验。未公开状态变量、扩展、技能日志和对手历史记忆不从真局复制；对手从当前样本重新运行冻结计划。己方保留可见决策计数，替代动作用单候选请求记账。重启 action 阶段可能再触发行动前事件，不能据终局相同宣称所有中间状态等价。B 不是精确模拟证明。

## 抽样噪声与算力

按点×替代计算 8 个成对胜负差 d。噪声方差取各组样本方差的均值，信号功率取 max(0, 平均组均值平方 − 噪声方差/8)。信噪比 SNR 为信号均方根除以 K 次均值的噪声标准差。分半噪声用互不重叠的两组均值之差的均方根除以 √2；K=8 没有第二组，不能实测分半值。预测表使用嵌套前 K 次，非零率用全部不重叠 K 次块。

|K|估计噪声标准差|实测分半噪声|SNR|非零率|
|---|---:|---:|---:|---:|
${noise.map(x => `|${x.k}|${fmt(x.rmsNoise)}|${fmt(x.splitNoise)}|${fmt(x.snr)}|${fmt(x.nonzero)}|`).join('\n')}

${stats.branches} 次终局续打中，${stats.responsive} 次对手执行过非结束动作。每次 A 平均 ${fmt(aMs)} ms，B 平均 ${fmt(bMs)} ms，含分叉重建的分摊，不含训练重放。此次运行 ${run.jobs} 进程上限，耗时 ${fmt(run.elapsedMs / 1000)} 秒，复用检查点：${run.resume ? '是' : '否'}。下表每点按实际动作加三个替代计，四进程为理想均摊，不含启动、排队和重放。

|点数|K|串行秒|四进程估计秒|
|---:|---:|---:|---:|
${costs.map(x => `|${x.m}|${x.k}|${fmt(x.serialSec)}|${fmt(x.ideal4Sec)}|`).join('\n')}

## 模块复用边界

|src 下的模块|可复用部分及限制|
|---|---|
|runtime/plan-oneshot/cf-simulate.ts|resolveCfCandidate 与 simulateCounterfactual 可解析动作和单步差异；需要内部状态，不负责续打。|
|cf-claim.ts|parseCounterfactualClaim、evaluateCounterfactualClaim 检查声明，不能给出终局胜率。|
|cf-probe.ts|scoreCfProbe、blindDigestOf 适合单步问答与摘要，不是隐藏状态采样器。|
|v3-rule-sandbox.ts|runV3RuleSandbox 最多两回合八步，空动作对手不能代替训练计划。|
|cli/v3-claim-audit.ts|auditV3Claims 审计声明与沙盒证据，不估计对手响应。|
|plan-player-io.ts|直接用 PlanPlayerIO.rpc、notify，离线借用私有 forkShadow 复制可见计数；不能作为稳定生产接口。|
|tactical-public-engine.ts|直接用 viewObservationOf 和 buildPublicClone；另补隐藏区域采样，不使用 rawStateObservationOf。|
|learning/attribution/potential.ts|复用 mulberry32；runPairedContinuation 重设种子、使用 PolicyPlayerIO，不能直接延续计划记忆。|
|learning/attribution/window-counterfactual.ts|runForcedRollout 复用上述函数，适合策略候选；这里用 Game 与计划 RPC 同点强制动作。|

## 只读反馈建议

即使 K=8，每个对比的估计噪声仍为 ${fmt(100 * noise[2].rmsNoise)} 个百分点，10 点的理想四进程耗时为 ${fmt(costs[2].ideal4Sec)} 秒。仅凭四个父代也不足以确认预测优势。不提供在线接口。离线复核只传训练点标识、实际及候选动作标识、K、配对胜率差、有效样本数、分半噪声、响应数和不可用原因；禁止传原始状态、隐藏身份、随机游标和逐样本未来轨迹。下一次评估应增加独立父代，预先固定替代，并在不同种子上只修改目标规则，分别检验局部作用与整计划效果。
`)
  console.log(stats, results.map(({ within, common, ...x }) => x), noise, aMs, bMs)
}

async function main() {
  const n = process.argv.indexOf('--concurrency')
  const jobs = n < 0 ? 1 : Number(process.argv[n + 1])
  assert(Number.isInteger(jobs) && jobs >= 1 && jobs <= 4)
  mkdirSync(dir, { recursive: true })
  if (process.argv.includes('--report')) return report(read<Run>(dir + '/run.json'))
  if (process.env.SNR_SHARD) return study(tasks[Number(process.env.SNR_SHARD)])
  const start = performance.now()
  const queue = [...tasks.keys()]
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (queue.length) {
      const i = queue.shift()!
      if (jobs === 1) await study(tasks[i])
      else await new Promise<void>((ok, fail) => {
        const child = fork(import.meta.filename, process.argv.slice(2), { env: { ...process.env, SNR_SHARD: String(i) } })
        child.on('error', fail)
        child.on('exit', code => code === 0 ? ok() : fail(new Error(`worker ${i}: ${code}`)))
      })
    }
  }))
  const batches = tasks.map(t => read<{ probes: Probe[], games: number, skipped: string[] }>(`${dir}/${t.parent}-${t.ref}.json`))
  const run = { checked, jobs, elapsedMs: performance.now() - start, resume, games: batches.reduce((a, b) => a + b.games, 0), skipped: batches.flatMap(b => b.skipped), probes: batches.flatMap(b => b.probes) }
  assert(run.probes.length > 0, 'no eligible points')
  save(dir + '/run.json', run)
  report(run)
}
if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main().catch(e => {
  console.error(e)
  process.exitCode = 1
})
