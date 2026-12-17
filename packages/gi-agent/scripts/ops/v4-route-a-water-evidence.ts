// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Verify the archive and the fixed-board experiment without starting a game.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import type { PlanTraceEntry, PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import type { PlanBatchSummary } from '../../src/runtime/plan-oneshot/batch-runner.js'

const pkg = resolve(import.meta.dirname, '../..')
const old = join(pkg, 'output/v4-route-a-paid-light-repository-01')
const rundir = process.argv[2] ?? ''
assert.match(rundir, /^v4-route-a-water-diagnosis-[a-zA-Z0-9]{6}$/)
const root = join(pkg, 'output', rundir)
const rating = 'g1/rating/rating-train-train'
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const json = async <T>(p: string): Promise<T> => JSON.parse(await readFile(p, 'utf8'))
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const normPath = (p: string) => relative(pkg, p).replaceAll('\\', '/')
const trace = (d: string, other = false) => json<PlanTraceFile>(join(d, other ? 'plan_trace.side1.json' : 'plan_trace.json'))
const game = (i: number) => `game-${String(i + 1).padStart(4, '0')}`
const phys = (e: PlanTraceEntry) => e.chosen?.actionIdentity ?? e.chosen
const choice = (e: PlanTraceEntry) => {
  const c = e.chosen
  return { actionCase: c?.actionCase, skill: c?.skillDefId, card: c?.cardDefId, target: c?.targetDefId, targets: c?.targetDefIds, discard: c?.discardDefId, targetDice: c?.targetDiceType, mulligan: c?.removedDefIds }
}
function compact(e: PlanTraceEntry) {
  assert.ok(e.stateSignature)
  return {seq: e.seq, round: e.round, turn: e.turn, method: e.method, choice: choice(e), identity: phys(e), layer: e.matchedRule?.layer ?? null, rule: e.matchedRule, preSig: hash(e.stateSignature), legalCount: e.candidateCount, hand: e.decisionView?.hand, dice: e.decisionView?.dice}
}
function firstDifferent(a: PlanTraceFile, b: PlanTraceFile, equal: (x: PlanTraceEntry, y: PlanTraceEntry) => boolean, actionOnly = false) {
  const xx = actionOnly ? a.entries.filter(e => e.method === 'action') : a.entries
  const yy = actionOnly ? b.entries.filter(e => e.method === 'action') : b.entries
  const k = xx.findIndex((e, i) => yy[i] && (e.method !== yy[i].method || !equal(e, yy[i])))
  assert.ok(k >= 0)
  const x = xx[k], y = yy[k]
  return {ordinal: k + 1, sameObservedBoard: x.stateSignature === y.stateSignature, a: compact(x), b: compact(y)}
}
type Ref = {$: number}
type EngineEntity = {id: number, definition: Ref}
type Mut = {type: string, who?: number, value?: Ref, reason?: string, from?: Ref}
type Replay = {store: unknown[], log: {s: Ref, e: Ref[]}[], gv: string}
type SigPlayer = {activeCharacterId: number, character: {id: number, definitionId: number}[], handCard: {id: number, definitionId: number}[]}
async function archive(arm: string, i: number) {
  const base = join(old, arm, rating)
  const d = join(base, game(i))
  const [t, opp, l, sum] = await Promise.all([trace(d), trace(d, true), json<Replay>(join(d, 'game_state_log.json')), json<PlanBatchSummary>(join(base, 'summary.json'))])
  assert.equal(t.seed, 1700002049 + Math.floor(i/2))
  assert.equal(t.side, i%2)
  assert.equal(opp.side, 1 - t.side)
  assert.equal(opp.planId, 'd2ab02ed1480')
  assert.equal(t.opponentPolicy, `plan:${opp.planId}`)
  assert.equal(t.routing, 'single:train')
  assert.equal(t.seedPool?.poolId, 'V1')
  assert.deepEqual(t.derivedSeeds, opp.derivedSeeds)
  assert.ok(t.entries.every(e => !e.tacticalSolver))
  assert.equal(t.summary.result === 'win', sum.perGame[i].winner === t.side)
  assert.equal(opp.summary.result, t.summary.result === 'win' ? 'loss' : 'win')
  const v = <T>(r: Ref) => l.store[r.$] as T
  const state = (r: Ref) => v<{roundNumber: number, phase: string, currentTurn: number, winner: number | null}>(r)
  const phaseEvents = (phase: string) => l.log.find(x => state(x.s).phase === phase)!.e.map(r => v<Mut>(r))
  const opening = phaseEvents('initActives')
  const switched = phaseEvents('roll').find(e => e.type === 'switchActive' && e.who === t.side)!.value!
  const active = v<EngineEntity>(switched)
  const characterDefId = v<{id: number}>(active.definition).id
  const players = (e: PlanTraceEntry): SigPlayer[] => JSON.parse(e.stateSignature!).player
  const init = t.entries[0]
  const choose = t.entries[1]
  const first = t.entries[3]
  assert.deepEqual(t.entries.slice(0,4).map(e => e.method), ['switchHands','chooseActive','rerollDice','action'])
  assert.equal(choose.chosen?.targetDefId, characterDefId)
  const initialHand = players(init)[t.side].handCard
  const removed = opening.filter(e => e.type === 'moveEntity' && e.reason === 'switch' && v<{who: number,type: string}>(e.from!).who === t.side && v<{type: string}>(e.from!).type === 'hands').map(e => {
    const c = v<EngineEntity>(e.value!)
    const h = initialHand.findIndex(v => v.id === c.id)
    assert.ok(h >= 0)
    const defId = v<{id: number}>(c.definition).id
    assert.equal(initialHand[h].definitionId, defId)
    return {slot: h, entityId: c.id, defId}
  })
  assert.deepEqual(removed.map(e => e.defId), init.chosen?.removedDefIds)
  assert.equal(init.mulligan?.matchesRequested, true)
  assert.equal(first.turn, t.side)
  const firstActionPhase = l.log.find(x => state(x.s).phase === 'action')!
  assert.equal(state(firstActionPhase.s).currentTurn, 0)
  const resets = firstActionPhase.e.map(x => v<Mut>(x)).filter(e => e.type === 'resetDice' && e.reason === 'roll' && e.who === t.side).map(e => v<number[]>(e.value!))
  const faceName = ['unknown','cryo','hydro','pyro','electro','anemo','geo','dendro','omni']
  assert.deepEqual(resets[0].map(x => faceName[x]), t.entries[2].decisionView?.dice)
  assert.deepEqual(resets.at(-1)!.map(x => faceName[x]), first.decisionView?.dice)
  const oppActs = opp.entries.filter(e => e.method === 'action')
  const firstCombat = oppActs.findIndex(e => e.chosen?.actionIdentity?.isFast === false)
  assert.ok(!t.side || firstCombat >= 0)
  const beforeSelf = t.side === 1 ? oppActs.slice(0, firstCombat + 1).map(compact) : []
  const winner = state(l.log.at(-1)!.s).winner
  assert.equal(winner, sum.perGame[i].winner)
  return {t, opp, brief: {src: normPath(d), result: t.summary.result, winner, rounds: t.summary.rounds, derivedSeeds: t.derivedSeeds, planId: t.planId, portfolioId: t.portfolioId, route: t.routing, executedPlanId: t.executedPlanId, initialHand, removed, drawn: init.mulligan!.drawnIntoHand, chooseActive: {rosterSlot: players(init)[t.side].character.findIndex(x => x.id === active.id), storeRef: switched.$, definitionRef: active.definition.$, entityId: active.id, defId: characterDefId}, stepRandomDuringMulligansBothSides: opening.filter(e => e.type === 'stepRandom').length, diceResetsInRoll: resets, firstAction: compact(first), opponentActionsBeforeOwn: beforeSelf}}
}
async function fixedG(g: 'A' | 'B', i: number) {
  const [a,b] = await Promise.all(['A','B'].map(s => trace(join(root, g+s,'games',game(i)))))
  assert.equal(a.planId, b.planId)
  assert.notEqual(a.executedPlanId, b.executedPlanId)
  const f = firstDifferent(a,b,(x,y) => same(phys(x),phys(y)))
  assert.ok(f.sameObservedBoard && f.a.seq === f.b.seq && f.a.method === 'action' && f.b.method === 'action')
  for (let j = 0; j <= f.a.seq; j++) {
    assert.equal(a.entries[j].stateSignature,b.entries[j].stateSignature)
    assert.equal(a.entries[j].candidateCount,b.entries[j].candidateCount)
    if (j < f.a.seq) assert.deepEqual(phys(a.entries[j]),phys(b.entries[j]))
  }
  assert.ok(f.a.layer === 'single' || f.b.layer === 'single')
  return {...f, prefixMatches: true, src: [`${g}A`,`${g}B`].map(x => `${x}/games/${game(i)}/plan_trace.json`)}
}
const results = []
for (let i = 0; i < 8; i++) {
  const [a,b] = await Promise.all(['v3-me-mental','v4-me-mental'].map(arm => archive(arm,i)))
  assert.deepEqual(a.t.derivedSeeds,b.t.derivedSeeds)
  assert.deepEqual(a.brief.initialHand,b.brief.initialHand)
  assert.equal(a.opp.entries[0].stateSignature,b.opp.entries[0].stateSignature)
  assert.deepEqual(a.opp.entries[0].chosen,b.opp.entries[0].chosen)
  assert.deepEqual(a.opp.entries[1].chosen,b.opp.entries[1].chosen)
  const first = firstDifferent(a.t,b.t,(x,y) => same(choice(x),choice(y)))
  assert.ok(first.sameObservedBoard && first.a.layer === 'general' && first.b.layer === 'general' && first.a.seq <= 1)
  const firstCardOrSkill = firstDifferent(a.t,b.t,(x,y) => same(choice(x),choice(y)),true)
  const firstIncludingPayment = firstDifferent(a.t,b.t,(x,y) => same(phys(x),phys(y)),true)
  assert.ok(!firstCardOrSkill.sameObservedBoard)
  const alignment = {mulliganBoard: a.t.entries[0].stateSignature === b.t.entries[0].stateSignature, chooseActiveBoard: a.t.entries[1].stateSignature === b.t.entries[1].stateSignature, firstActionHand: same(a.brief.firstAction.hand,b.brief.firstAction.hand), initialRollFaces: same([...a.brief.diceResetsInRoll[0]].sort(),[...b.brief.diceResetsInRoll[0]].sort()), firstActionDice: same(a.brief.firstAction.dice,b.brief.firstAction.dice), firstActionState: a.t.entries[3].stateSignature === b.t.entries[3].stateSignature}
  results.push({key:`${a.t.seed}:${a.t.side}`, A:a.brief, B:b.brief, alignment, first, firstCardOrSkill, firstIncludingPayment, fixedGeneralA:await fixedG('A',i), fixedGeneralB:await fixedG('B',i)})
}
const sim = await json<{rows:{name:string, paired:{key:string,result:string}[]}[]}>(join(root,'simulation.json'))
const events = results.map(x => ({key:x.key, outcomes:Object.fromEntries(sim.rows.map(run => [run.name,run.paired.find(g => g.key === x.key)!.result]))}))
const dst = join(root,'paired-evidence.json')
await writeFile(dst, JSON.stringify({schema:'water-eight-evidence/1',key:'rawSeed:physicalCandidateSeat; physicalSeat0 starts R1', archiveInputs: normPath(old), simulation: basename(root), firstCardOrSkillDefinition:'Candidate action ordinal by kind + card/skill/discard/target definition, not candidate index. Payment-only differences are reported separately.', fixedGeneral:'Earliest changed physical action with invariant General, opponent and observed pre-action board; previous observed choices and board signatures matched. This is not an independent terminal effect of that one action.', results, events},null,2)+'\n', {flag:'wx'})
console.log('Verified archive, engine IDs, RNG/dice, and same-General first differences:',dst)
