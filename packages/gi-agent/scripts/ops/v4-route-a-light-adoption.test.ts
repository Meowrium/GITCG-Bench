// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { basename } from 'node:path'
import { Meters, parseOptions } from './v4-route-a-light-adoption.js'
import { bucketLineage, guardFamilies, guardOffControl, replacementOffControl, sameRollBucketControl } from './v4-route-a-light-controls.js'

const frozen = { field: 'self.active.frozen', op: '==', value: false }
const next = { field: 'self.active.defId', op: '==', value: '$opponent.nextActive.defId' }
const bucket = { kind: 'element', element: 'cryo', count: 1 }
const roll = { when: [], intentIds: ['one'], buckets: [bucket], reason: 'roll A' }
const plan = { opening: { reroll: [roll] }, intents: [{id: 'one'}] }
const rerollEntry = { seq: 1, method: 'rerollDice', chosen: {actionCase: 'rerollDice'}, candidateCount: 3, decisionView: { dice: ['cryo','hydro','omni'] }, matchedRule: { layer: 'general', scope: 'opening', reason: 'roll A', priority: 0 }, fallbackUsed: false }
const fields = { handPolicy: {}, tacticalPredicates: {}, rerollBuckets: {}, fullCycleIntentMesh: {}, onDefeatChooseActive: {}, intentPhaseClass: {}, initiativeEarlyEnd: {} }
const layer = { route: 'general', id: 'test-id', plan, fields, path: 'fixture', mesh: false }

describe('read-only light adoption', () => {
  it('pins paid roots and stop confirmation without touching either run in parsing', () => {
    expect(basename(parseOptions([]).root)).toBe('v4-route-a-paid-light-repository-01')
    expect(basename(parseOptions(['--run','02','--both-arms-stopped']).root)).toBe('v4-route-a-paid-light-repository-02')
    for (const args of [['--run','02'],['--run','../02'],['--run','full'],['--out','packages/gi-agent/output/foo.json'],['--fixture','output/v4-route-a-smoke-test','--run','01'],['--run','01','--run','01']]) expect(() => parseOptions(args)).toThrow()
  })
  it('never chooses a parent by order or by prose; separates identical buckets from an executable row', () => {
    const child = { opening: { reroll: [{...roll, reason: 'rewritten'}] } }
    const other = { opening: { reroll: [{...roll, when: [frozen]}] } }
    const r = bucketLineage(child,[other,plan]).child[0]!
    expect(r.exactRuleSources).toEqual([{parent:1,index:0}]); expect(r.sameBucketsSources).toHaveLength(2)
    expect(r.unresolvedIntentIds).toEqual(['one'])
    expect(bucketLineage(plan,[plan,plan]).child[0]!.exactRuleSources).toHaveLength(2)
  })
  it('compares the exact same dice with only buckets off; preserves multiplicity and rejects an incomplete slate', () => {
    expect(sameRollBucketControl(roll,rerollEntry)).toEqual({withBuckets:['hydro'],withoutBuckets:['cryo','hydro'],changed:true})
    expect(sameRollBucketControl(roll,{...rerollEntry,candidateCount:4})).toBeNull()
    const m = new Meters(); m.observe({entries:[rerollEntry]},[layer],'fixture'); const report=m.report()
    expect(report.sameRollBucketChange).toEqual({hits:1,denominator:1,rate:1})
    const ambiguous={...layer,plan:{opening:{reroll:[roll,roll]}}}; const n=new Meters(); n.observe({entries:[rerollEntry]},[ambiguous],'fixture')
    expect(n.report().sameRollBucketChange).toEqual({hits:0,denominator:0,rate:null})
  })
  it('resolves the replacement decision on the original ordered living candidates only', () => {
    const character = [{id:4,definitionId:1104,defeated:true},{id:5,definitionId:1407,defeated:false},{id:6,definitionId:1107,defeated:false}]
    const e={method:'chooseActive',round:1,candidateCount:2,chosen:{targetDefId:1107},stateSignature:JSON.stringify({player:[{activeCharacterId:4,character,handCard:[{definitionId:33}]}]})}
    const p={opening:{chooseActive:[{characterDefId:1104}]}}
    expect(replacementOffControl([p],0,e)).toMatchObject({actual:1107,alternative:1407,changed:true})
    const select=(when:object[])=>({opening:{chooseActive:[{characterDefId:1107,when}]}})
    expect(replacementOffControl([select([{field:'hand.hasCard.33',op:'==',value:true}])],0,e)?.changed).toBe(false)
    expect(replacementOffControl([select([frozen])],0,e)).toBeNull()
    expect(replacementOffControl([p],0,{...e,candidateCount:3})).toBeNull()
  })
  it('counts dynamic RHS and does not infer a family necessary from an anyOf alternative', () => {
    expect(guardFamilies([{anyOf:[next, frozen]}])).toEqual({present:['nextActive','frozenOrCanAct'],required:[]})
    expect(guardFamilies([next,frozen]).required).toHaveLength(2)
    expect(guardFamilies([next,frozen],true).required).toEqual([])
    expect(guardFamilies([{ field: 'endPhase.ifBothEndNow.self.damage', op:'>', value:'$self.characters.withAura.cryo.count' }]).required).toEqual(['withAuraCount','endPhaseIfBothEndNow'])
  })
  it('does not turn changed rule attribution into changed action; abstains on a different opaque then', () => {
    const winning={priority:3, reason:'first', when:[frozen],then:{action_case:'useSkill',skill_def_id:12}}
    const following={priority:4,reason:'next',then:winning.then}
    const p=(later:object)=>({intents:[{id:'active',rules:[winning,later]}]})
    const e={seq:0,method:'action',chosen:{actionCase:'useSkill',skillDefId:12},candidateCount:2,intent:{layer:'general',id:'active'},matchedRule:{intentId:'active',layer:'general',scope:'global',priority:3,reason:'first'},fallbackUsed:false}
    expect(guardOffControl(p(following),1,winning,e)?.changed).toBe(false)
    expect(guardOffControl(p({...following,then:{action_case:'declareEnd'}}),1,winning,e)?.changed).toBe(true)
    expect(guardOffControl(p({...following,then:{action_case:'playCard'}}),1,winning,e)).toBeNull()
    expect(guardOffControl(p(following),2,winning,e)).toBeNull()
    const m = new Meters(); const l={...layer,plan:p({...following,then:{action_case:'declareEnd'}}),fields:{...fields,tacticalPredicates:{'self.active.frozen':1}}}
    m.observe({entries:[e]},[l],'fixture')
    expect(m.report().predicateFamilies!.frozenOrCanAct).toMatchObject({inStack:1,winning:1,required:1,compared:1,changed:1})
  })
})
