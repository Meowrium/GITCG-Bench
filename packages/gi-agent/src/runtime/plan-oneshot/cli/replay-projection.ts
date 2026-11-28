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

import getData from "@gi-tcg/data"
import { DICE_TYPE_NAMES } from "../trace.js"
import { demandOfCost, payableOf } from "../spend-planner.js"

export const REPLAY_TAGS = ["early_dice_starved", "wasted_dice_or_overdraw", "char_burst_lethal_miss", "key_char_early_ko", "high_then_miss", "clean_setup_or_combo"] as const
export type ReplayTag = typeof REPLAY_TAGS[number]
const cases = ["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"] as const
const methods = ["action", "chooseActive", "switchHands", "rerollDice", "selectCard"] as const
const choices = [...cases, "switchHands", "rerollDice", "selectCard"] as const
type ActionCase = typeof cases[number]
export type ReplaySetupAction = { actionCase: "useSkill" | "playCard" | "switchActive"; defId: number }
export type ReplayRpcAction = { actionCase: ActionCase; defId?: number; validity: 0 | 3; requiredCost: readonly {type:number; count:number}[]; defeatedTargetEntityIds?: readonly number[] }
/** Operator-attested excerpt of the same own ActionRequest and chosen response. Cost is
 * modified RPC cost, not printed/base cost. Only VALID and NO_DICE rows are represented;
 * chosenIndex indexes this excerpt. Defeats are damage previews explicitly flagged by the
 * engine. This is NOT a field in PlanTraceV1; never look for it in the untrusted trace. */
export type ReplayPublicPoint = { traceSha256:string; side:0|1; seq:number; gameRound:number; activeDefId:number; opponentCharacters: readonly {entityId:number;defId:number}[];chosenIndex:number;actions:readonly ReplayRpcAction[] }
export type ReplayProjectionContext = { outcome:"win"|"loss"|"draw"|"unknown"; planSide?:0|1; traceSha256?:string; setup?:readonly ReplaySetupAction[]; coreDefIds?:readonly number[]; publicPoints?:readonly ReplayPublicPoint[] }
const rec = (x: unknown): x is Record<string,unknown> => !!x && typeof x === "object" && !Array.isArray(x)
const row = (x:unknown) => rec(x)? x : {}
const exact = (x:unknown, keys:readonly string[]) => rec(x) && Object.keys(x).every(k=>keys.includes(k))
const num = (v:unknown,min=0,max=1_000_000):v is number=>typeof v === "number" && Number.isSafeInteger(v) && v>=min && v<=max
const member = <T extends string>(x:unknown, vocabulary:readonly T[]):x is T => typeof x==="string" && vocabulary.includes(x as T)
const invalid = (why:string):never=>{throw new Error(`Replay projection: ${why}`)}
let vocab: ReturnType<typeof makeVocab> | undefined
function makeVocab(){const d=getData("v4.0.0"), skills = new Map<number,{owner:number;burst:boolean}>(); for(const c of d.characters.values())for(const s of c.skills)if(s.skillType)skills.set(s.id,{owner:c.id,burst:s.skillType==="burst"});return {cards:new Set([...d.entities.values()].filter(e=>e.type==="eventCard"||e.type==="support"||e.type==="equipment").map(e=>e.id)),chars:d.characters,entities:d.entities,skills}}
const v4=()=>vocab??=makeVocab()
const card=(id:unknown):id is number=>num(id,1)&&v4().cards.has(id)
const char=(id:unknown):id is number=>num(id,1)&&v4().chars.has(id)
const entity=(id:unknown):id is number=>num(id,1)&&v4().entities.has(id)
const ids=(x:unknown, test:(v:unknown)=>v is number,max=64):number[]|null=>Array.isArray(x)&&x.length<=max&&x.every(test)?x.slice():null
const skill=(id:unknown):id is number=>num(id,1)&&v4().skills.has(id)
const permittedId=(c:unknown,id:unknown)=>c==="useSkill"?skill(id):c==="playCard"?card(id):c==="switchActive"?char(id):id===undefined
export function parseReplayCoreDefIds(raw:unknown):number[]{const a=ids(raw,char,3); if(!a||new Set(a).size!==a.length)return invalid("invalid core character list");return a}
export function parseReplaySetup(raw:unknown):ReplaySetupAction[]{if(!Array.isArray(raw)||!raw.length||raw.length>8)return invalid("invalid setup sequence");return raw.map(o=>{if(!rec(o)||!exact(o,["actionCase","defId"])||!member(o.actionCase,["playCard","useSkill","switchActive"] as const)||!permittedId(o.actionCase,o.defId))return invalid("invalid public setup action");return {actionCase:o.actionCase,defId:o.defId as number}})}
const instance=(v:unknown):v is number=>num(v,-2_147_483_648,2_147_483_647)&&v!==0
export function parseReplayPublicPoints(raw:unknown):ReplayPublicPoint[]{
  if(!Array.isArray(raw)||raw.length>1024)return invalid("invalid public point list")
  const seen=new Set<number>()
  return raw.map(p=>{
    if(!rec(p)||!exact(p,["traceSha256","side","seq","gameRound","activeDefId","opponentCharacters","chosenIndex","actions"])||typeof p.traceSha256!=="string"||!/^[0-9a-f]{64}$/.test(p.traceSha256)||!num(p.seq)||seen.has(p.seq)||!num(p.gameRound,1,1000)||(p.side!==0&&p.side!==1)||!char(p.activeDefId)||!Array.isArray(p.opponentCharacters)||p.opponentCharacters.length>3||!Array.isArray(p.actions)||!p.actions.length||p.actions.length>512||!num(p.chosenIndex,0,p.actions.length-1))return invalid("invalid public point identity or shape")
    seen.add(p.seq)
    const opponentCharacters=p.opponentCharacters.map(o=>{if(!rec(o)||!exact(o,["entityId","defId"])||!instance(o.entityId)||!char(o.defId))return invalid("invalid public opponent character");return {entityId:o.entityId,defId:o.defId}})
    if(new Set(opponentCharacters.map(c=>c.entityId)).size!==opponentCharacters.length)return invalid("ambiguous public opponent character")
    const actions:ReplayRpcAction[]=p.actions.map(a=>{
      if(!rec(a)||!exact(a,["actionCase","defId","validity","requiredCost","defeatedTargetEntityIds"])||!member(a.actionCase,cases)||!permittedId(a.actionCase,a.defId)||(a.validity!==0&&a.validity!==3)||!Array.isArray(a.requiredCost)||a.requiredCost.length>11)return invalid("invalid own candidate")
      const requiredCost=a.requiredCost.map(c=>{if(!rec(c)||!exact(c,["type","count"])||!num(c.type,0,9)||!num(c.count,1,32))return invalid("missing or unsupported actual RPC cost");return {type:c.type,count:c.count}})
      const defeated=a.defeatedTargetEntityIds===undefined?undefined:ids(a.defeatedTargetEntityIds,instance,3)
      if(defeated===null||defeated?.some(id=>!opponentCharacters.some(c=>c.entityId===id)))return invalid("invalid public defeat preview")
      return {actionCase:a.actionCase,...(typeof a.defId==="number"&&{defId:a.defId}),validity:a.validity,requiredCost,...(defeated&&{defeatedTargetEntityIds:defeated})}
    })
    return {side:p.side,traceSha256:p.traceSha256,seq:p.seq,gameRound:p.gameRound,activeDefId:p.activeDefId,opponentCharacters,chosenIndex:p.chosenIndex,actions}
  })
}
function visible(raw:unknown){const v=row(raw),opp=row(v.opp);const dice=Array.isArray(v.dice)&&v.dice.length<=32&&v.dice.every(f=>member(f,DICE_TYPE_NAMES)&&f!=="unspecified")?v.dice.map(f=>f as typeof DICE_TYPE_NAMES[number]):null
  const roster= v.viewVersion===2 && Array.isArray(v.self)&&v.self.length===3 ? v.self.map(c=>{const r=row(c);return char(r.defId)&&num(r.hp,0,99)? {defId:r.defId,hp:r.hp,energy:num(r.energy,0,32)?r.energy:null,maxEnergy:num(r.maxEnergy,0,32)?r.maxEnergy:null,status:ids(r.status,entity),equipment:ids(r.equipment,entity)} : null}):null
  const self=roster && roster.every(c=>c!==null)&&new Set(roster.map(c=>c.defId)).size===roster.length?roster:null
  return {dice,hand:ids(v.hand,card),self,opponentCounts:{hand:num(opp.hand,0,64)?opp.hand:null,dice:num(opp.dice,0,32)?opp.dice:null}}
}
function choice(raw:unknown,method:typeof methods[number]){const a=row(raw);if(!member(a.actionCase,choices)||!(method==="action"?member(a.actionCase,cases):method==="chooseActive"?a.actionCase==="switchActive":a.actionCase===method))return null
  const id=a.actionCase==="useSkill"&&skill(a.skillDefId)?a.skillDefId:(a.actionCase==="playCard"||a.actionCase==="selectCard")&&card(a.cardDefId)?a.cardDefId:a.actionCase==="switchActive"&&char(a.targetDefId)?a.targetDefId:null
  return {actionCase:a.actionCase,defId:id,diceSpent:num(a.diceSpent,0,32)?a.diceSpent:null,costSum:num(a.costSum,0,64)?a.costSum:null,...(a.actionCase==="useSkill"&&char(a.mainTargetDefId)&&{mainTargetDefId:a.mainTargetDefId}),...((a.actionCase==="playCard"||a.actionCase==="useSkill")&&ids(a.targetDefIds,char,3)&&{targetDefIds:ids(a.targetDefIds,char,3)}),...(a.actionCase==="switchHands"&&{removedDefIds:ids(a.removedDefIds,card)}),...(a.actionCase==="elementalTuning"&&card(a.discardDefId)&&{discardDefId:a.discardDefId}),...(a.actionCase==="useSkill"&&num(a.previewDamage,0,99)&&{previewDamage:a.previewDamage})}
}
type Candidate = {actionCase: ActionCase; defId?:number; requiredCost: {type:number;count:number}[]; previewDefeatedDefIds:number[] | null}
export type ReplayStep={seq:number;gameRound:number;method:typeof methods[number];chosen:ReturnType<typeof choice>; matchedRule:{scope:"global"|"phase"|"opening";priority:number;layer:"general"|"single"|null}|null;fallbackUsed:boolean|null;thenMissCount:number|null;visible:ReturnType<typeof visible>;candidateCount:number|null;candidates:Candidate[]|null;candidateDefIds:number[]|null;ownOverflow:boolean}
export type ReplayProof={seq:number;reason:string;defIds:number[]}
export type ReplayProjection={steps:ReplayStep[];tags:ReplayTag[];anchors:Record<ReplayTag,number[]>;proofs:Record<ReplayTag,ReplayProof[]>;diagnostics:Record<ReplayTag,string>;involvedDefIds:number[];actionPoints:number;fallbackCount:number;thenMissPointCount:number}
const byTag=<T>(f:(t:ReplayTag)=>T)=>Object.fromEntries(REPLAY_TAGS.map(t=>[t,f(t)])) as Record<ReplayTag,T>
const missKey=(v:unknown)=>typeof v==="string"&&/^(?:(?:general|single:[A-Za-z0-9_.-]{1,64}):)?(?:global|phase:[A-Za-z0-9_-]{1,64}):\d{1,6}$/.test(v)

/** Input is one already-authorized own side only; no lookup/backfill. Distinguish
 * an unrecorded slate (`null`) from a proven empty slate. No unvalidated strings. */
export function projectReplay(trace:unknown,ctx:ReplayProjectionContext):ReplayProjection{
  const t=row(trace); if(t.version!=="PlanTraceV1"||(t.gameVersion!==undefined&&t.gameVersion!=="v4.0.0")||(t.side!==0&&t.side!==1)||(ctx.planSide!==undefined&&ctx.planSide!==t.side)||!Array.isArray(t.entries))return invalid("unsupported trace or side")
  const setup=ctx.setup===undefined?[]:parseReplaySetup(ctx.setup),cores=parseReplayCoreDefIds(ctx.coreDefIds??[]),points=parseReplayPublicPoints(ctx.publicPoints??[])
  const steps:ReplayStep[]=[], mentioned=new Set<number>(),proofs=byTag<ReplayProof[]>(()=>[]),anchors=byTag<number[]>(()=>[])
  const prove=(tag:ReplayTag,seq:number,reason:string,defIds:number[]=[])=>{if(!anchors[tag].includes(seq))anchors[tag].push(seq);proofs[tag].push({seq,reason,defIds});defIds.forEach(id=>mentioned.add(id))}
  for(const e of t.entries){if(!rec(e)||!num(e.seq)||!num(e.round,0,1000)||!member(e.method,methods)|| (steps.length && (e.seq<=steps.at(-1)!.seq || e.round<steps.at(-1)!.gameRound)))return invalid("invalid or duplicate decision coordinate")
    const r=row(e.matchedRule), view=visible(e.decisionView),chosen=choice(e.chosen,e.method)
    const matchedRule=member(r.scope,["global","phase","opening"] as const)&&num(r.priority)?{scope:r.scope,priority:r.priority,layer:member(r.layer,["general","single"] as const)?r.layer:null}:null
    const candidateDefIds=e.method==="chooseActive"?ids(e.candidateDefIds,char,3):null
    const ownOverflow=Array.isArray(e.infoFlow)&&e.infoFlow.some(f=>rec(f)&&f.kind==="remove"&&f.who===t.side&&f.reason==="overflow"&&(f.area==="hand"||f.area==="pile")&&card(f.defId))
    steps.push({seq:e.seq,gameRound:e.round,method:e.method,chosen,matchedRule,visible:view,fallbackUsed:typeof e.fallbackUsed==="boolean"?e.fallbackUsed:null,thenMissCount:Array.isArray(e.thenMiss)&&e.thenMiss.every(missKey)?e.thenMiss.length:null,candidateCount:num(e.candidateCount,0,512)?e.candidateCount:null,candidates:null,candidateDefIds,ownOverflow})
    for(const id of [...view.hand??[],...candidateDefIds??[],...view.self?.flatMap(c=>[c.defId,...c.status??[],...c.equipment??[]])??[],chosen?.defId,chosen?.mainTargetDefId,chosen?.discardDefId,...chosen?.targetDefIds??[],...chosen?.removedDefIds??[]])if(typeof id==="number")mentioned.add(id)
  }
  const bySeq=new Map(steps.map(s=>[s.seq,s])), actions=steps.filter(s=>s.method==="action"), fallbackCount=actions.filter(a=>a.fallbackUsed).length,misses=actions.filter(a=>a.thenMissCount!==null&&a.thenMissCount>0)
  const contiguous=steps.every((s,i)=>s.seq===i)
  for(const proof of points){
    const s=bySeq.get(proof.seq),pick=proof.actions[proof.chosenIndex]!,legal=proof.actions.filter(a=>a.validity===0)
    if(proof.traceSha256!==ctx.traceSha256||ctx.planSide!==proof.side||t.side!==proof.side||!s||s.gameRound!==proof.gameRound||s.method!=="action"||!s.chosen||pick.validity!==0||pick.actionCase!==s.chosen.actionCase||(pick.defId??null)!==s.chosen.defId||legal.length!==s.candidateCount) return invalid("public witness does not match trace identity, chosen response or candidate count")
    const actor=s.visible.self?.find(c=>c.defId===proof.activeDefId)
    if(!actor||!actor.hp||!s.visible.dice)return invalid("public witness lacks confirmed resource snapshot")
    // Fail closed for unknown costs; do not guess from the chosen aggregate or a printed card.
    const paidCost=pick.requiredCost.reduce((n,c)=>n+c.count,0)
    if(s.chosen.costSum!==null&&paidCost!==s.chosen.costSum)return invalid("public witness chosen cost mismatch")
    s.candidates=[]
    const assessed=proof.actions.map(a=>{
      const {demand,energy}=demandOfCost(a.requiredCost);const payable=payableOf(demand,s.visible.dice!.map(f=>DICE_TYPE_NAMES.indexOf(f)));const sk=a.actionCase==="useSkill"?v4().skills.get(a.defId!):undefined
      const energyKnown=energy===0||actor.energy!==null&&actor.energy>=energy
      const identityOK=sk?sk.owner===actor.defId:a.actionCase==="playCard"?!!s.visible.hand?.includes(a.defId!):true
      const energyOK=energyKnown&&(!sk?.burst||energy>0&&actor.energy!==null&&actor.energy>=energy)
      // ALIGNED takes a distinct engine payment path. Reject unsupported mixtures
      // rather than interpreting its selected subset as a complete payment.
      if(demand.has(8)&&demand.size>1)return invalid("unsupported mixed aligned cost witness")
      const defeated=a.defeatedTargetEntityIds?.map(id=>proof.opponentCharacters.find(c=>c.entityId===id)!.defId)??null
      if(a.validity===0){s.candidates!.push({actionCase:a.actionCase,...(a.defId&&{defId:a.defId}),requiredCost:a.requiredCost.map(c=>({...c})),previewDefeatedDefIds:defeated});if(a.defId)mentioned.add(a.defId);defeated?.forEach(id=>mentioned.add(id))}
      return {a,payable,energyOK,identityOK,defeated}
    })
    const actual=assessed[proof.chosenIndex]!
    if(!actual.payable||!actual.energyOK||!actual.identityOK||legal.filter(c=>c.actionCase===pick.actionCase&&c.defId===pick.defId).length!==1)return invalid("unpayable or ambiguous chosen response witness")
    if(s.chosen.diceSpent!==null&&pick.actionCase!=="elementalTuning"&&pick.requiredCost.filter(c=>c.type!==9).reduce((n,c)=>n+c.count,0)!==s.chosen.diceSpent)return invalid("witness disagrees with observed dice payment")
    for(const item of assessed){const {a,payable,energyOK,identityOK,defeated}=item
      if(a.validity===3&&!payable&&identityOK&&energyOK&&s.gameRound<=2&&setup.some(x=>x.actionCase===a.actionCase&&x.defId===a.defId)&&!legal.some(b=>b.actionCase===a.actionCase&&b.defId===a.defId))prove("early_dice_starved",s.seq,"declared_setup_rpc_no_dice_and_unpayable",[a.defId!])
      if(a.validity===0&&payable&&energyOK&&identityOK&&(a.actionCase==="useSkill"||a.actionCase==="playCard")&&defeated?.length&&(a.actionCase!==pick.actionCase||a.defId!==pick.defId)&&!assessed[proof.chosenIndex]?.defeated?.length)prove("char_burst_lethal_miss",s.seq,"different_payable_valid_action_public_opponent_defeat",[a.defId!,...defeated])
    }
  }
  for(let i=0;i<steps.length;i++){
    const s=steps[i]!,prev=steps[i-1],next=steps[i+1]
    if(s.ownOverflow)prove("wasted_dice_or_overdraw",s.seq,"own_public_overflow_removal")
    // The side actually declared end and paid zero dice; the following own decision
    // is in a new round. Never use the pre-payment pool of a last attack or card.
    if(s.method==="action"&&s.chosen?.actionCase==="declareEnd"&&s.chosen.diceSpent===0&&(s.visible.dice?.length??0)>=2&&next?.seq===s.seq+1&&next.gameRound===s.gameRound+1)prove("wasted_dice_or_overdraw",s.seq,"confirmed_zero_paid_declare_end_with_two_dice")
    const roster=s.visible.self,old=prev?.visible.self
    if(s.gameRound>=1&&s.gameRound<=3&&prev?.seq===s.seq-1&&roster&&old&&roster.every(c=>old.some(p=>p.defId===c.defId))){const dead=roster.filter(c=>c.hp===0&&old.some(p=>p.defId===c.defId&&p.hp>0))
      // In core, post-opening chooseActive is asked ONLY when the active character is
      // defeated. Exactly one dead on this roster removes ambiguity with bench deaths.
      for(const c of dead)if(cores.includes(c.defId)||s.method==="chooseActive"&&roster.filter(c=>c.hp===0).length===1)prove("key_char_early_ko",s.seq,cores.includes(c.defId)?"declared_core_hp_to_zero":"forced_active_replacement_single_identified_ko",[c.defId])
    }
  }
  if(misses.length>=2)for(const m of misses)prove("high_then_miss",m.seq,"two_distinct_action_points_with_then_miss")
  const total=row(row(t.summary).decisionCounts).total
  if(ctx.outcome==="win"&&setup.length>=2&&contiguous&&total===steps.length&&actions.every(a=>a.fallbackUsed!==null)&&fallbackCount<=1){for(let i=0;i<=actions.length-setup.length;i++){
    const matched=actions.slice(i,i+setup.length);if(matched.every((s,j)=>s.gameRound>=1&&s.gameRound<=2&&s.chosen?.actionCase===setup[j]!.actionCase&&s.chosen.defId===setup[j]!.defId)){for(const s of matched)prove("clean_setup_or_combo",s.seq,"won_with_declared_contiguous_setup_and_low_fallback",[s.chosen!.defId!]);break}
  }}
  const tags=REPLAY_TAGS.filter(t=>anchors[t].length>0),diagnostics=byTag(t=>anchors[t].length?"proven":(t==="early_dice_starved"||t==="char_burst_lethal_miss")&&!points.length?"public_rpc_alternatives_unavailable":(t==="early_dice_starved"||t==="clean_setup_or_combo")&&!setup.length?"declared_setup_unavailable":"insufficient_positive_evidence")
  return {steps,tags,anchors,proofs,diagnostics,involvedDefIds:[...mentioned].sort((a,b)=>a-b),actionPoints:actions.length,fallbackCount,thenMissPointCount:misses.length}
}
