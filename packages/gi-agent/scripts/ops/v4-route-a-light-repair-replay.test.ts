// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { lstatSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import getData from '@gi-tcg/data'
import { createRpcRequest, Notification, PbDiceType as D } from '@gi-tcg/typings'
import { extractJson } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { buildCardFaceTable } from '../../src/runtime/plan-oneshot/card-face-table.js'
import { v3ConfigRunIdentityOf, type V3ConfigV1 } from '../../src/runtime/plan-oneshot/evolution/v3-config.js'
import { createV3PopulationOperators, generalLayerIssues, normalizeV3PopArtifactPlan, V3OperatorError, type V3CrossoverPayload, type V3OperatorParent } from '../../src/runtime/plan-oneshot/evolution/v3-population-operators.js'
import { behaviorIdOf } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { populationExpressionIssues } from '../../src/runtime/plan-oneshot/evolution/v4-population-gate.js'
import type { GamePlanV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import type { GamePlanV2 } from '../../src/runtime/plan-oneshot/game-plan-v2.js'
import { PlanPlayerIO } from '../../src/runtime/plan-oneshot/plan-player-io.js'
import { loadPortfolioWithValidation } from '../../src/runtime/plan-oneshot/portfolio.js'
import { parseGameVersion } from '../../src/runtime/plan-oneshot/version.js'
import { nestFallback, replayAuthor, type Row } from './v4-route-a-light-repair-author.js'

// No glob over output, paths supplied by artifacts, credential files, reasoning or evaluation pools.
const pkg = resolve(import.meta.dirname, '../..')
const fixture = 'output/v4-route-a-paid-light-repository-01/v4-me-mental'
function checkPath(rel: string) {
  let path = pkg
  for (const part of rel.split('/')) {
    assert(/^[\w.-]+$/.test(part) && part !== '..' && part !== '.')
    path = join(path, part)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return undefined
    assert(!stat.isSymbolicLink(), `linked fixture refused: ${rel}`)
  }
  return path
}
function file(rel: string) {
  const path = checkPath(`${fixture}/${rel}`)
  assert(path && lstatSync(path).isFile(), `incomplete paid archive: ${rel}`)
  return path
}
function json<T>(rel: string): T { return JSON.parse(readFileSync(file(rel), 'utf8')) }
function rows(rel: string): Row[] {
  return readFileSync(file(rel), 'utf8').trim().split(/\r?\n/).map((line, i) => {
    const { turn, raw, command, feedback, responseEvents, finishReason }: Row = JSON.parse(line)
    assert(turn === i + 1 && typeof raw === 'string' && raw.length > 0)
    return { turn, raw, command, feedback, responseEvents, finishReason }
  })
}
const g0 = (i: number) => `g0/proposal/candidate-${i}`
const slot0 = 'g1/proposal/ne-0/crossover/operator.transcript.jsonl'
const accepted = ['g1/proposal/ne-0/crossover-retry1/g1-ne1-crossover-bd1d64e76df2', 'g1/proposal/ne-1/crossover/g1-ne2-crossover-866c6746dbf3'] as const
const same = (a: unknown, b: unknown) => expect(isDeepStrictEqual(a, b)).toBe(true) // no diff dumping private content
const placement = [2, 3, 4, 5]
const publicNotes = [
  'The scoped opening reserves cryo dice when the cryo opening intent is active. The independent reroll row remains available in other stages.',
  '',
  'The two closing routes previously shared one entry priority. The revised ordering keeps the earlier closing route first and assigns the next lower slot to the other route. The child still carries the parent card selection rules. The additional hand policy covers a late support deadline and protected cards, while the existing defeat choices keep their original conditions and order.',
] as const

/** Edits are enumerated per historical row. No use of a later accepted child to replace a failed plan. */
function repairOperator(turn: number, child: V3CrossoverPayload, preceding: V3CrossoverPayload): V3CrossoverPayload {
  if (turn === 2) {
    assert(!Object.hasOwn(child.plan, 'predictions'))
    return { ...child, plan: { ...child.plan, predictions: structuredClone(preceding.plan.predictions) } }
  }
  assert(turn === 1 || turn === 3)
  const thoughtSummary = `${child.thoughtSummary}\n${publicNotes[turn - 1]}`
  if (turn === 1) return { ...child, thoughtSummary }
  const intents = child.plan.intents!
  assert.deepEqual(intents.filter(i => i.entry_priority === 600).map(i => i.id), ['cryo_close', 'close_out'])
  assert(!intents.some(i => i.entry_priority === 599))
  return { ...child, thoughtSummary,
    plan: { ...child.plan, intents: intents.map(i => i.id === 'close_out' ? { ...i, entry_priority: 599 } : i) },
    provenance: { ...child.provenance, units: child.provenance.units.filter(u => u.path !== 'selectCard').map(u =>
      u.path === 'intent:close_out' ? { ...u, from: 'novel' } : u) } }
}

// The entire proprietary/local paid run may be absent in CI. Missing members in a present run fail.
const suite = checkPath('output/v4-route-a-paid-light-repository-01') ? describe : describe.skip
suite('V4 paid light: read-only reply replay (not a prompt efficacy or win-rate test)', () => {
  let config: V3ConfigV1
  let parents: V3OperatorParent[]
  let pairs: [V3OperatorParent, V3OperatorParent][]
  beforeAll(async () => {
    config = json('inputs/manifest.json')
    assert.equal(config.arm, 'v4-me-mental')
    parents = await Promise.all([0, 1, 2].map(async i => {
      const manifest = `${g0(i)}/portfolio.g0i${i}.json`
      const mf = json<{ generalPlan: string, singles: unknown[] }>(manifest)
      assert(mf.generalPlan === `plans/general.g0i${i}.json` && mf.singles.length === 0)
      file(`${g0(i)}/${mf.generalPlan}`)
      const { portfolio } = await loadPortfolioWithValidation(file(manifest))
      const { general: plan, generalId: planId } = portfolio
      expect([...generalLayerIssues(plan, config), ...populationExpressionIssues(plan, config)]).toEqual([])
      return { plan, planId }
    }))
    const byId = new Map(parents.map(p => [behaviorIdOf([{ route: 'general', plan: p.plan }], v3ConfigRunIdentityOf(config)), p]))
    assert.equal(byId.size, 3)
    // The cycle selects its ordered two parents OUTSIDE the attempt loop. The same NE slot's
    // accepted retry lineage therefore identifies the failed first attempt's actual parents.
    pairs = accepted.map((dir, slot): [V3OperatorParent, V3OperatorParent] => {
      const lineage = json<{ origin: string, candidateId: string, parentBehaviorIds: string[] }>(`history/event-000${[18, 21][slot]}.json`)
      assert.equal(lineage.origin, 'crossover')
      assert.equal(lineage.candidateId, json<{ behaviorId: string }>(`${dir}/population.operator.json`).behaviorId)
      const [a, b] = lineage.parentBehaviorIds.map(id => byId.get(id))
      assert(a && b && lineage.parentBehaviorIds.length === 2 && a !== b)
      expect([a.planId, b.planId]).toEqual(slot ? ['b140b5e408a9', '2b226d0a4e4f'] : ['106dd3864f74', 'b140b5e408a9'])
      return [a, b]
    })
  })

  async function operator(raw: string, slot: number) {
    const [parentA, parentB] = pairs[slot]!
    let reads = 0
    const api = createV3PopulationOperators({ config, repairs: 0,
      prompts: { crossover: '', metaInsight: '', insightMapping: '' },
      llm: async () => {
        assert(++reads === 1)
        return { content: raw, finishReason: 'stop' }
      },
    })
    try {
      const { plan, counts } = await api.crossoverRaw({ parentA, parentB })
      expect(counts).toMatchObject({ attempts: 1, repairs: 0, sandboxCalls: 0, sandboxRefused: 0 })
      // Additional landing-time General-only layer check. Do not invoke the writer.
      const normalized = normalizeV3PopArtifactPlan(plan, { createdAt: '2026-01-01T00:00:00Z', context: { deckCode: config.deckCode, gameVersion: config.gameVersion, opponent: { kind: 'unknown_deck' } } })
      return generalLayerIssues(normalized, config)
    } catch (e) {
      if (!(e instanceof V3OperatorError) || e.code !== 'static-check-failed') throw e
      assert(e.issues.length > 0, 'native static rejection without diagnostics')
      return [...e.issues]
    }
  }

  it('replays all 28 author turns, preserves unrelated outcomes, isolates 4 hard protocol errors from lint', async () => {
    const summary = (feedback: string) => feedback.match(/^\(?[\w_]+ (?:accepted|rejected|failed|error|passed validation(?: but the static lint gate)?)/i)?.[0]
    let turns = 0
    const rejected: [number, number][] = []
    for (const i of [0, 1, 2, 3]) {
      const single = i === 3
      const rs = rows(`${single ? 'g1/singles/stages/single-train' : `${g0(i)}/stages/general`}/draft.json.transcript.jsonl`)
      const ctx = single ? { opponentCode: json<GamePlanV1>('g1/singles/plans/single.train.g1s.json').context.opponent,
        general: json<GamePlanV1>('g1/singles/plans/general.g1s.json') } : null
      assert(!ctx || ctx.opponentCode.kind === 'known_deck')
      const old = await replayAuthor(rs, config, ctx && ctx.opponentCode.kind === 'known_deck' ? { general: ctx.general, opponentCode: ctx.opponentCode.deckCode } : undefined)
      turns += old.replies
      expect(old.replies).toBe(rs.length)
      expect(old.outcome.status).toBe('final')
      expect(old.outcome.stats.routeCompare?.accepted).toBe(true)
      // Task 8 tightened isolated cost-over and unconditional switchActive-without-HP-floor
      // from evolutionV3 advisory to blocking on these two historical turns only.
      const task8StrictTurns = new Set(['0:6', '2:7'])
      for (const [j, record] of old.outcome.turns.entries()) {
        const historical = rs[j]!
        expect(record.command).toBe(historical.command)
        expect(record.responseEvents ?? []).toEqual(historical.responseEvents ?? [])
        if (task8StrictTurns.has(`${i}:${record.turn}`)) {
          expect(summary(historical.feedback!)).toBe('draft passed validation')
          expect(summary(record.feedback)).toBe('draft passed validation but the static lint gate')
          const bullets = record.feedback.split(/\r?\n/).filter(l => l.startsWith('- '))
          expect(bullets.length).toBeGreaterThan(0)
          for (const bullet of bullets) expect(bullet).toMatch(/above the card cost|without an HP floor/)
        } else {
          expect(summary(record.feedback)).toBe(summary(historical.feedback!))
        }
        if (record.responseEvents?.includes('command_protocol_error')) rejected.push([i, record.turn])
      }
      if (i !== 2) continue
      const revised = rs.map(r => {
        if (!placement.includes(r.turn)) return r
        const cmd = extractJson(r.raw) as { plan: GamePlanV2, fallback: GamePlanV2['fallback'] }
        if (r.turn === 2 || r.turn === 4) {
          expect(() => JSON.parse(r.raw)).toThrow(SyntaxError)
          same(JSON.parse(r.raw.trim().slice(0, -1)), cmd) // one trailing brace only
        } else same(JSON.parse(r.raw), cmd)
        const raw = nestFallback(r.raw)
        const nested = JSON.parse(raw)
        same(Object.keys(nested), ['action', 'plan'])
        same(nested.plan, { ...cmd.plan, fallback: cmd.fallback })
        return { ...r, raw }
      })
      const fixed = await replayAuthor(revised, config)
      expect(fixed.replies).toBe(rs.length)
      expect(fixed.outcome.status).toBe('final')
      expect(fixed.outcome.stats.protocolErrors).toBe(0)
      expect(fixed.outcome.stats.salvaged).toBe(0)
      expect(fixed.outcome.result!.planId).toBe(old.outcome.result!.planId)
      const notAccepted = (rs: { turn: number, feedback: string }[]) => rs
        .filter(r => /^(?:Protocol error|route_compare rejected|(?:draft|final) (?:failed|passed validation but))/.test(r.feedback))
        .map(r => r.turn)
      expect(notAccepted(old.outcome.turns)).toEqual([2, 3, 4, 5, 6, 7])
      expect(notAccepted(fixed.outcome.turns)).toEqual([2, 3])
      for (const t of placement) {
        expect(old.outcome.turns[t - 1]!.feedback).toMatch(/^Protocol error: structure mismatch: fallback appear at the action level \(depth 0\) alongside action=draft/)
        expect(fixed.outcome.turns[t - 1]!.command).toBe('draft')
        const check = fixed.checks.find(c => c.turn === t)!
        expect(check.issues).toEqual([])
        expect(check.dropped).toBe(0)
        expect(check.warnings).toBeGreaterThan(0)
        expect(check.feedback).toBe(t <= 3 ? 'lint' : null)
      }
      for (const [j, r] of rs.entries()) if (!placement.includes(r.turn)) {
        expect(revised[j] === r).toBe(true) // same raw bytes, not reconstructed
        if (old.checks.find(c => c.turn === r.turn && !c.issues.length && !c.feedback)) {
          expect(fixed.checks.find(c => c.turn === r.turn)).toMatchObject({ issues: [], feedback: null })
        }
      }
    }
    expect(turns).toBe(28)
    expect(rejected).toEqual(placement.map(t => [2, t]))
  }, 30000)

  it('reproduces ALL native failures (including both priority diagnostics); local edits pass the same gates', async () => {
    const failures = rows(slot0)
    expect(failures.map(r => r.turn)).toEqual([1, 2, 3])
    const expected = [
      [/thoughtSummary: TH 词数 183\.660.*不在 200–300/],
      [/^predictions: predictions is required$/],
      [/^plan: entry_priority 600 is shared by "cryo_close" and "close_out"/, /provenance\.units\[10\]\.path=selectCard 在本树里不存在/,
        /thoughtSummary: TH 词数 146\.924.*不在 200–300/, /^intents\[4\]\.entry_priority: duplicate entry_priority 600/],
    ]
    const first: V3CrossoverPayload = JSON.parse(failures[0]!.raw)
    for (const [i, r] of failures.entries()) {
      const actual = await operator(r.raw, 0)
      expect(actual).toHaveLength(expected[i]!.length)
      expected[i]!.forEach((diagnosis, j) => expect(actual[j]).toMatch(diagnosis))
      const child: V3CrossoverPayload = JSON.parse(r.raw)
      const revised = repairOperator(r.turn, child, first)
      expect(await operator(JSON.stringify(revised), 0)).toEqual([])
      if (r.turn === 3) {
        // One changed priority, one reclassified intent, and only the unindexable claim removed.
        same(revised.plan.selectCard, pairs[0]![0].plan.selectCard)
        expect(revised.plan.selectCard).toHaveLength(3)
        expect(revised.provenance.units).toHaveLength(child.provenance.units.length - 1)
        const unchangedClaim = { ...revised, provenance: { ...revised.provenance, units: revised.provenance.units.map(u => u.path === 'intent:close_out' ? { ...u, from: 'parentB' } : u) } }
        const issues = await operator(JSON.stringify(unchangedClaim), 0)
        expect(issues).toHaveLength(1)
        expect(issues[0]).toMatch(/intent:close_out.*parentB.*来源造假/)
      }
      if (r.turn === 2) {
        same(revised.plan.predictions, first.plan.predictions)
        expect(revised.plan.predictions.keyThreats.length).toBeGreaterThan(0)
      }
      if (r.turn !== 2) expect(revised.thoughtSummary.startsWith(child.thoughtSummary)).toBe(true)
      same(revised.provenance.improvements, child.provenance.improvements)
      same(revised.plan.handPolicy, child.plan.handPolicy)
      same(revised.plan.onDefeatChooseActive, child.plan.onDefeatChooseActive)
      same(revised.plan.rules, child.plan.rules)
    }
  })

  it('accepts both successful crossover replies byte-for-byte against their own ordered parents', async () => {
    for (const [i, dir] of accepted.entries()) {
      const rs = rows(`${dir}/operator.transcript.jsonl`)
      expect(rs).toHaveLength(1)
      expect(await operator(rs[0]!.raw, i)).toEqual([])
    }
  })

  it('optional positive control: retain a payable parent bucket with an honest novel opening and independent fallback', async () => {
    const good: V3CrossoverPayload = JSON.parse(rows(`${accepted[0]}/operator.transcript.jsonl`)[0]!.raw)
    const [a] = pairs[0]!
    same(good.plan.handPolicy, a.plan.handPolicy)
    same(good.plan.onDefeatChooseActive, a.plan.onDefeatChooseActive)
    assert(good.plan.handPolicy!.protect!.length && good.plan.handPolicy!.preferDiscard!.length && good.plan.onDefeatChooseActive!.length)
    const bucket = a.plan.opening.reroll.find(r => r.intentIds?.includes('chongyun_fork'))!
    const intent = good.plan.intents!.find(i => i.id === 'cryo_ignition')!
    assert(intent.rules.some(r => r.then.skill_def_id === 11042))
    assert(bucket.buckets?.some(b => b.kind === 'element' && b.element === 'cryo' && b.count >= 3))
    expect(buildCardFaceTable({ gameVersion: config.gameVersion }).get(11042)?.costs).toEqual([{ element: 'cryo', count: 3 }])
    const opening = { ...good.plan.opening, reroll: [{ ...bucket, intentIds: [intent.id], reason: 'Reserve cryo for the opening elemental skill.' }, ...good.plan.opening.reroll] }
    const example = { ...good, plan: { ...good.plan, opening }, provenance: { ...good.provenance,
      units: good.provenance.units.map(u => u.path === 'opening' ? { ...u, from: 'novel' } : u),
      improvements: [...good.provenance.improvements, { path: 'opening', rationale: 'The child opening uses skill 11042, which costs three cryo dice.', expectedEffect: 'Preserve payment for the declared skill in the opening round.' }] } }
    expect(await operator(JSON.stringify(example), 0)).toEqual([])
    // Demonstrate actual selection on two public states, not acceptance by a weaker schema
    // or merely the presence of a field. No games, no simulator/solver and no empirical win rate.
    const io = new PlanPlayerIO({ side: 0, plan: example.plan, gameData: getData(parseGameVersion(config.gameVersion)),
      trace: { planId: good.plan.planId, parentPlanId: null, side: 0, opponentPolicy: 'baseline' } })
    const deck = DEFAULT_ASSETS_MANAGER.decode(config.deckCode)
    const dice = [D.CRYO, D.CRYO, D.CRYO, D.OMNI, D.HYDRO, D.HYDRO, D.PYRO, D.GEO]
    const roll = async (roundNumber: number) => {
      const player = [0, 1].map(side => ({ activeCharacterId: side * 10 + 1, dice: side ? [] : dice, handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false,
        character: deck.characters.map((definitionId, i) => ({ id: side * 10 + i + 1, definitionId, health: 10, maxHealth: 10, defeated: false, energy: 0, maxEnergy: 3, aura: 0, entity: [] })) }))
      io.notify(Notification.create({ state: { roundNumber, currentTurn: 0, player } }))
      const resp = await io.rpc(createRpcRequest('rerollDice', {}))
      assert(resp.response?.$case === 'rerollDice')
      return resp.response.value.diceToReroll
    }
    expect(await roll(1)).toEqual([D.PYRO, D.GEO])
    expect(await roll(3)).toEqual([D.HYDRO, D.HYDRO, D.PYRO, D.GEO])
  })
})
