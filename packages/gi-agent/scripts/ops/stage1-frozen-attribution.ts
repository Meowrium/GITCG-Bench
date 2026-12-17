// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import getData from '@gi-tcg/data'
import assert from 'node:assert/strict'
import { ActionValidity, DiceType } from '@gi-tcg/typings'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import type { ResolvedPortfolio } from '../../src/runtime/plan-oneshot/portfolio.js'
import type { PbViewState } from '../../src/runtime/plan-oneshot/fields.js'
import type { RpcAction } from '../../src/runtime/plan-oneshot/action-match.js'
import { resolveHandPolicy } from '../../src/runtime/plan-oneshot/tactical-hand-policy.js'
import { replacementOffControl, sameRollBucketControl } from './v4-route-a-light-controls.js'
import { diceToReroll } from '../../src/runtime/plan-oneshot/tactical-reroll.js'
import { tacticalPredicateFieldsIn } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import type { GamePlanV2 } from '../../src/runtime/plan-oneshot/game-plan-v2.js'

/** Attribute a selected rule, not just a field declaration. Only count unambiguous rule identities. */
export function attribution(t: PlanTraceFile, portfolio: ResolvedPortfolio) {
  const result = { defeatSelections: 0, defeatCompared: 0, defeatChanged: 0, bucketCompared: 0, bucketChanged: 0, bucketMatches: 0, tacticalMatches: 0, scopedRerollMatches: 0, handTargetVisible: 0 }
  for (const e of t.entries) {
    const m = e.matchedRule
    const layer = (m?.layer === 'single' ? portfolio.singles.find(s => s.label === m.layerLabel)?.plan : portfolio.general) as unknown as GamePlanV2 | undefined
    const routed = [portfolio.general, ...portfolio.singles.filter(s => t.routing === `single:${s.label}`).map(s => s.plan)]
    if (e.method === 'action' && e.decisionView) {
      const ids = routed.flatMap(p => {
        const active = ((p as unknown as GamePlanV2).intents ?? []).find(n => n.id === e.intent?.id && e.intent?.layer === (p === portfolio.general ? 'general' : t.routing))
        return [p.handPolicy,active?.handPolicy].flatMap(h => [...h?.protect ?? [], ...h?.preferDiscard ?? [], ...h?.latePlayMaxRound ?? []].map(r => r.cardDefId))
      })
      if (ids.some(id => e.decisionView!.hand.includes(id))) result.handTargetVisible++
    }
    const d = e.defeatReplacement
    if (d?.source === 'onDefeatChooseActive') {
      const p = d.layer === 'single' ? portfolio.singles.find(s => s.label === d.layerLabel)?.plan : portfolio.general
      const rule = p?.onDefeatChooseActive?.[d.ruleIndex!]
      if (e.candidateCount < 2 || !e.round || e.method !== 'chooseActive' || !rule || e.chosen?.actionCase !== 'switchActive' || e.chosen.targetDefId !== rule.targetDefId) continue
      result.defeatSelections++
      const cf = replacementOffControl([...routed].reverse(), t.side, e)
      if (cf) { result.defeatCompared++; if (cf.changed) result.defeatChanged++ }
      if (tacticalPredicateFieldsIn([{ route:'guard', plan:rule }]).length) result.tacticalMatches++
      continue
    }
    if (!m || !layer) continue
    const rules = e.method === 'rerollDice' ? layer.opening.reroll.filter(r => r.reason === m.reason) : e.method === 'action' && m.scope !== 'script'
      ? (m.intentId ? layer.intents?.find(i => i.id === m.intentId)?.rules : m.scope === 'phase' ? layer.phases.find(p => p.phaseId === e.phaseId)?.rules : layer.rules)?.filter(r => r.priority === m.priority && r.reason === m.reason) : []
    if (!rules || rules.length !== 1) continue
    const [rule] = rules
    if ('buckets' in rule && rule.buckets?.length) {
      result.bucketMatches++
      const cf = sameRollBucketControl(rule, e)
      if (cf) { result.bucketCompared++; if (cf.changed) result.bucketChanged++ }
    }
    if ('intentIds' in rule && rule.intentIds?.length) result.scopedRerollMatches++
    if (tacticalPredicateFieldsIn([{ route:'guard', plan:rule }]).length) result.tacticalMatches++
  }
  return result
}

/** Test ONLY the deliberate fixture, not arbitrary model-selected strategies. These are mechanism checks, not scored selections. */
export function mockSameStateProbe(trace: PlanTraceFile, candidate: ResolvedPortfolio, frozen: ResolvedPortfolio) {
  const plan = candidate.general, data = getData('v4.0.0')
  const early = trace.entries.find(e => e.method === 'action' && e.round === 1 && e.stateSignature)!
  const state: PbViewState = JSON.parse(early.stateSignature!)
  const late = trace.entries.find(e => e.method === 'action' && e.round >= 4 && e.stateSignature)
  const card = plan.handPolicy!.protect![0].cardDefId, inst = 995
  const base = { preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: true }
  const tune: RpcAction = { ...base, action: { $case: 'elementalTuning', value: { removedCardId: inst, targetDice: DiceType.Cryo } } }
  const play: RpcAction = { ...base, action: { $case: 'playCard', value: { cardId:inst, cardDefinitionId:card, targetIds:[], willBeEffectless:false } } }
  const check = (view: PbViewState, policy: typeof plan.handPolicy) => resolveHandPolicy([{ global:policy, ctx:{ state:view, side:trace.side, gameData:data, actionsTakenThisTurn:0, phaseId:null } }], { selfHandCardDefIds:new Map([[inst, card]]) })
  assert.ok(check(state, undefined).allows(tune) && !check(state, plan.handPolicy).allows(tune))
  assert.ok(late)
  const lateView: PbViewState = JSON.parse(late.stateSignature!)
  assert.ok(check(lateView, plan.handPolicy).allows(tune) && !check(lateView, plan.handPolicy).allows(play) && check(lateView, undefined).allows(play))
  let compared = 0, changed = 0
  for (const e of trace.entries.filter(e => e.method === 'rerollDice' && e.matchedRule?.reason === 'fixture-two-colour-buckets')) {
    const view: PbViewState = JSON.parse(e.stateSignature!), dice = view.player[trace.side]!.dice
    const a = diceToReroll(plan.opening.reroll.find(r => r.reason === e.matchedRule!.reason)!, dice), b = diceToReroll(frozen.general.opening.reroll[0]!, dice)
    if (JSON.stringify(a.sort()) !== JSON.stringify(b.sort())) changed++
    compared++
  }
  return { scope:'controlled candidates for the published mock hand policy, real early/late board; not a natural prevented play. Same dice for the two reroll rules, not a counterfactual game.', earlySeq:early.seq, lateSeq:late.seq, card, earlyTuneRejected:true, lateTuneReleased:true, latePlayRejected:true, rerollMultisetsCompared:compared, rerollMultisetsChanged:changed }
}
