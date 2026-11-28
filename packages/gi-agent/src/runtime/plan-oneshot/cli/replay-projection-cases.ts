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

import { describe, expect, it } from "vitest"
import { projectReplay, parseReplayPublicPoints, type ReplayPublicPoint, type ReplayProjectionContext } from "./replay-projection.js"

const sha="a".repeat(64), drain=332004, skill=14013
const setup=[{actionCase:"playCard",defId:drain},{actionCase:"useSkill",defId:skill}] as const
const ctx={outcome:"win",planSide:1,traceSha256:sha,setup} as const
const char=(defId:number,hp=10,energy=3)=>({defId,hp,energy,maxEnergy:3,status:[],equipment:[]})
const view=(hp=10,energy=3)=>({viewVersion:2,dice:["hydro","omni"],hand:[drain],self:[char(1401,hp,energy),char(2201),char(2301)],opp:{dice:8,hand:4}})
const step=(seq:number,extra:Record<string,unknown>={})=>({seq,round:1,method:"action",candidateCount:1,decisionView:view(),fallbackUsed:false,chosen:{actionCase:"declareEnd",diceSpent:0},thenMiss:[],...extra})
const trace=(...entries:unknown[])=>({version:"PlanTraceV1",gameVersion:"v4.0.0",side:1,entries,summary:{decisionCounts:{total:entries.length}}})
const end={actionCase:"declareEnd",validity:0,requiredCost:[]} as const
const dead={actionCase:"useSkill",defId:skill,validity:0,requiredCost:[{type:2,count:2},{type:9,count:3}],defeatedTargetEntityIds:[-45]} as const
const noDice={actionCase:"playCard",defId:drain,validity:3,requiredCost:[{type:3,count:2}]} as const
const point=(actions:ReplayPublicPoint['actions']):ReplayPublicPoint=>({traceSha256:sha,side:1,gameRound:1,seq:0,activeDefId:1401,opponentCharacters:[{entityId:-45,defId:2201}],chosenIndex:0,actions})
const run=(entries:unknown[],opts:Partial<ReplayProjectionContext>={})=>projectReplay(trace(...entries),{...ctx,...opts})

export function registerReplayProjectionCases(){describe("P2 public step projection and proven turning points",()=>{
  it("does not reinterpret archive text, hand order of opponents, signatures or unverified candidate properties",()=>{
    const input=step(0,{candidateCount:3,notes:["NEVER_SEND"],publicPoints:[point([end,dead])],actionCandidates:[dead],decisionView:{...view(),opp:{dice:2,hand:1,deck:["NEVER_SEND"],handCards:[999999]},private:"NEVER_SEND"},matchedRule:{scope:"global",priority:2,layer:"single",layerLabel:"NEVER_SEND",reason:"NEVER_SEND"},thenMiss:["NEVER_SEND"],chosen:{actionCase:"declareEnd",diceSpent:0,reason:"NEVER_SEND",cardDefId:drain,actionIdentity:{key:"NEVER_SEND"}},threat:{lethal:true},oppEstimate:{private:"NEVER_SEND"},stateSignature:"NEVER_SEND"})
    const r=run([input]);expect(JSON.stringify(r)).not.toMatch(/NEVER_SEND|999999|actionIdentity|stateSignature|oppEstimate/);expect(r.steps[0]?.candidates).toBeNull();expect(r.steps[0]?.matchedRule).toEqual({scope:"global",priority:2,layer:"single"});expect(r.diagnostics.char_burst_lethal_miss).toBe("public_rpc_alternatives_unavailable")
    expect(run([step(0,{chosen:{actionCase:"playCard",cardDefId:drain},decisionView:undefined})]).steps[0]?.visible.dice).toBeNull()
  })
  it("proves early dice starvation only for an explicit setup with real unpayable modified cost",()=>{
    const tag="early_dice_starved",p=point([end,noDice]);expect(run([step(0)],{publicPoints:[p]}).anchors[tag]).toEqual([0]);expect(run([step(0)],{publicPoints:[p],setup:undefined}).tags).not.toContain(tag)
    expect(run([step(0)],{publicPoints:[point([end,{...noDice,requiredCost:[{type:2,count:1}]}])]}).tags).not.toContain(tag)
    expect(run([step(0)],{publicPoints:[point([end,{...noDice,requiredCost:[]}])]}).tags).not.toContain(tag)
    expect(()=>parseReplayPublicPoints([point([end,{...noDice,requiredCost:undefined} as never])])).toThrow(); expect(run([step(0,{chosen:{actionCase:"elementalTuning",costSum:2}})]).tags).not.toContain(tag)
    expect(run([step(0,{round:3})],{publicPoints:[{...p,gameRound:3}]}).tags).not.toContain(tag)
  })
  it("requires an observed zero-spend end with next round or own explicit overflow, never pre-payment dice",()=>{
    const tag="wasted_dice_or_overdraw",next=step(1,{round:2,method:"rerollDice"})
    expect(run([step(0),next]).anchors[tag]).toEqual([0]);for(const change of [{chosen:{actionCase:"useSkill",skillDefId:skill,diceSpent:2}},{chosen:{actionCase:"declareEnd"}},{decisionView:{...view(),dice:["unspecified","hydro"]}},{decisionView:undefined}])expect(run([step(0,change),next]).tags).not.toContain(tag)
    expect(run([step(0)]).tags).not.toContain(tag);const over={kind:"remove",area:"hand",reason:"overflow",who:1,defId:drain};expect(run([step(0,{infoFlow:[over]})]).tags).toContain(tag);expect(run([step(0,{infoFlow:[{...over,who:0}]})]).tags).not.toContain(tag)
  })
  it("confirms an unchosen own payable candidate, actual energy, enemy identity and an explicit defeat preview",()=>{
    const tag="char_burst_lethal_miss",s=step(0,{candidateCount:2}),p=point([end,dead]);expect(run([s],{publicPoints:[p]}).anchors[tag]).toEqual([0]);expect(run([s],{publicPoints:[p]}).steps[0]?.candidates?.[1]?.previewDefeatedDefIds).toEqual([2201]);expect(JSON.stringify(run([s],{publicPoints:[p]}))).not.toContain("-45")
    for(const a of [{...dead,requiredCost:[{type:2,count:5},{type:9,count:3}]},{...dead,requiredCost:[{type:2,count:1}]},{...dead,defeatedTargetEntityIds:undefined}])expect(run([s],{publicPoints:[point([end,a])]}).tags).not.toContain(tag)
    expect(run([step(0,{candidateCount:2,decisionView:view(10,1)})],{publicPoints:[p]}).tags).not.toContain(tag);expect(run([step(0,{threat:{lethal:true}})]).tags).not.toContain(tag)
    expect(()=>parseReplayPublicPoints([{...p,opponentCharacters:[]}])).toThrow();expect(run([step(0,{candidateCount:1,chosen:{actionCase:"useSkill",skillDefId:skill,costSum:5}})],{publicPoints:[point([dead])]}).tags).not.toContain(tag)
  })
  it("binds public proofs to file digest, seat, round, seq, chosen action, and candidate count",()=>{
    const p=point([end,noDice]);for(const changed of [{...p,side:0 as const},{...p,traceSha256:"b".repeat(64)},{...p,gameRound:2},{...p,seq:1},{...p,chosenIndex:1},{...p,actions:[end,end]}])expect(()=>run([step(0)],{publicPoints:[changed]})).toThrow()
    expect(()=>parseReplayPublicPoints([{...p,modelSummary:"secret"}])).toThrow();expect(()=>run([step(0,{chosen:{actionCase:"useSkill",skillDefId:skill}})],{publicPoints:[p]})).toThrow();expect(()=>run([step(0)],{planSide:0})).toThrow()
  })
  it("requires identity of a declared core casualty or unambiguous forced active replacement",()=>{
    const tag="key_char_early_ko",ko=step(1,{decisionView:view(0)});expect(run([step(0),ko],{coreDefIds:[1401]}).anchors[tag]).toEqual([1]);expect(run([step(0),ko]).tags).not.toContain(tag);expect(run([step(0),{...ko,method:"chooseActive"}]).tags).toContain(tag)
    expect(run([step(0),step(1,{decisionView:{aliveCount:2}})],{coreDefIds:[1401]}).tags).not.toContain(tag);expect(run([step(0),{...ko,round:4}],{coreDefIds:[1401]}).tags).not.toContain(tag);expect(run([step(0),{...ko,seq:3}],{coreDefIds:[1401]}).tags).not.toContain(tag)
  })
  it("counts distinct action thenMiss decisions, never multiple rules at one point",()=>{
    const tag="high_then_miss",miss={thenMiss:["general:global:1","general:global:2"]};expect(run([step(0,miss),step(1,miss)]).anchors[tag]).toEqual([0,1]);expect(run([step(0,miss),step(1,{...miss,method:"chooseActive"}),step(2,{thenMiss:undefined})]).tags).not.toContain(tag);expect(()=>run([step(0,miss),step(0,miss)])).toThrow()
  })
  it("requires the exact declared early sequence in a complete win with at most one action fallback",()=>{
    const tag="clean_setup_or_combo",a=step(0,{chosen:{actionCase:"playCard",cardDefId:drain}}),b=step(1,{chosen:{actionCase:"useSkill",skillDefId:skill}});expect(run([a,b]).anchors[tag]).toEqual([0,1]);for(const opts of [{setup:undefined},{outcome:"loss" as const},{setup:[setup[1],setup[0]]}])expect(run([a,b],opts).tags).not.toContain(tag)
    for(const es of [[a,{...b,round:3}],[a,{...b,seq:2}],[{...a,fallbackUsed:true},{...b,fallbackUsed:true}],[a,{...b,fallbackUsed:null}]])expect(run(es).tags).not.toContain(tag)
  })
})}
