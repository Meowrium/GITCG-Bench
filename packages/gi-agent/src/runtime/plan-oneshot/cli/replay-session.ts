// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ReplayIndex, ReplayRow, ReplayScope } from "./replay-index.js"
import { channel } from "node:diagnostics_channel"
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"

const accessChannel = channel("reflect.replay.access.phase")
type AccessPhase = "init" | "prompt" | "search" | "window" | "egress"
/** Content-free boundaries for local I/O audits; observers receive no writable authority. */
export function beginReplayAccess(phase:AccessPhase,scope:ReplayScope,gameId?:string) {
  const fields={phase,scope,...(gameId===undefined?{}:{gameId})}
  accessChannel.publish(Object.freeze({...fields,edge:"begin"}))
  let ended=false
  return ()=>{if(!ended){ended=true;accessChannel.publish(Object.freeze({...fields,edge:"end"}))}}
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const integer = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && (v as number)>=min && (v as number)<=max
const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const only = (o:Record<string,unknown>,keys:readonly string[])=>Object.keys(o).every(k=>keys.includes(k))
const reject = (s: string): never => { throw new Error(`replay session: ${s}`) }
const ZERO = "0".repeat(64)
const MAX_EVENTS = 128 // Includes refusals. A caller cannot use empty windows to run indefinitely.

async function safeDir(path:string) {
  const abs=resolve(path)
  if (path.split(/[\\/]/).includes("..") || await realpath(abs)!==abs || !(await lstat(abs)).isDirectory()) reject("unsafe directory")
}
async function writeNew(path:string,text:string) {
  const f=await open(path,"wx",0o600)
  try {await f.writeFile(text); await f.sync()} finally {await f.close()}
}
async function append(path:string,text:string) {
  const s=await lstat(path)
  if (!s.isFile() || s.isSymbolicLink() || s.nlink!==1) reject("unsafe journal file")
  const f=await open(path,constants.O_WRONLY|constants.O_APPEND|(constants.O_NOFOLLOW??0))
  try { const t=await f.stat(); if (s.ino!==t.ino || s.dev!==t.dev) reject("journal replaced"); await f.writeFile(text); await f.sync() } finally {await f.close()}
}
async function readJournal(path:string) {
  const s=await lstat(path)
  if (!s.isFile() || s.isSymbolicLink() || s.nlink!==1 || s.size>1024*1024) reject("invalid journal file")
  const f=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0))
  try {const t=await f.stat(); if(s.ino!==t.ino || s.dev!==t.dev) reject("journal replaced"); return await f.readFile("utf8")} finally {await f.close()}
}
interface Header {type:"open";owner:string;round:number;slot:number;previous:string}
interface UsageEvent {type:"attempt";action:"search"|"read"|"invalid";ok:boolean;game:string|null;steps:number}
interface Closed {type:"closed";events:number;searches:number;steps:number;games:number}
type Event = Header|UsageEvent|Closed
function seal(event:Event,previous:string) {
  const hash=digest(previous+JSON.stringify(event))
  return {hash,line:JSON.stringify({event,hash})+"\n"}
}
/** One permanent sequential slot per owner/deck/generation. Two processes that see the same
 * closed prefix contend for the same O_EXCL filename (even if requesting different rounds).
 * A crashed/unclosed generation is never reclaimed or treated as having spent zero. */
async function claimHistory(historyDir:string, owner:string, round:number) {
  await safeDir(historyDir)
  const root=join(historyDir,owner)
  let fresh=false
  try {await mkdir(root);fresh=true} catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e}
  await safeDir(root)
  const files=(await readdir(root)).sort()
  if(!fresh && !files.length) reject("missing owner journal")
  const seen=new Set<string>()
  let lastRound=-1,tail=ZERO
  const name=(i:number)=>`generation-${String(i).padStart(9,"0")}.jsonl`
  for(const [idx,file] of files.entries()) {
    if(file!==name(idx+1)) reject("history sequence invalid")
    const text=await readJournal(join(root,file))
    if(!text.endsWith("\n")) reject("incomplete history")
    const lines=text.slice(0,-1).split("\n")
    if(lines.length<2 || lines.length>MAX_EVENTS+2) reject("incomplete history")
    let searches=0,steps=0
    const ids=new Set<string>()
    for(const [j,line] of lines.entries()) {
      const x:unknown=JSON.parse(line)
      if(!record(x)||!record(x.event)||!only(x,["event","hash"]) || x.hash!==digest(tail+JSON.stringify(x.event))) reject("invalid history integrity")
      const event=(x as {event:Record<string,unknown>}).event
      const prev=tail
      tail=(x as {hash:string}).hash
      if(j===0) {
        if(event.previous!==prev || event.type!=="open" || event.owner!==owner || event.slot!==idx+1 || !integer(event.round,lastRound+1,Number.MAX_SAFE_INTEGER)) reject("invalid generation record")
        lastRound=event.round as number
      } else if(j===lines.length-1) {
        if(event.type!=="closed" || event.events!==j-1 || event.steps!==steps || event.games!==ids.size || event.searches!==searches) reject("generation not completely settled")
      } else {
        if(event.type!=="attempt" || !["read","search","invalid"].includes(String(event.action)) || typeof event.ok!=="boolean" || !integer(event.steps,0,25)) reject("invalid historical event")
        if(event.action==="search") searches++
        if(event.ok && event.action==="read") {
          if(typeof event.game!=="string" || !event.game.length || !event.steps) reject("invalid historical read")
          ids.add(event.game as string); steps+=event.steps as number
        } else if(event.game!==null || event.steps!==0) reject("invalid historical usage")
      }
    }
    if(steps>100 || ids.size>6) reject("invalid cumulative history")
    if(lastRound>=round-2) for(const id of ids) seen.add(id)
  }
  if(lastRound>=round) reject("generation already claimed or stale")
  const slot=files.length+1,path=join(root,name(slot))
  const first=seal({type:"open",owner,round,slot,previous:tail},tail)
  await writeNew(path,first.line);tail=first.hash
  return {seen, async add(event:UsageEvent|Closed){const next=seal(event,tail);await append(path,next.line);tail=next.hash}}
}

type Scope="same_model"|"all_models"
type Settings={ownerModel:string;ownerDeckIndex:number;targetRound:number;scope:Scope;maxUniqueGamesRead:number;outDir:string}
export interface ReplaySession {
  assertEgress():Promise<void>
  handle(raw:unknown):Promise<{feedback:string}>
  finish(costs?:unknown):Promise<void>
}
const TAGS=["early_dice_starved","wasted_dice_or_overdraw","char_burst_lethal_miss","key_char_early_ko","high_then_miss","clean_setup_or_combo"] as const
const token=(v:unknown):v is string=>typeof v==="string" && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(v) && !v.includes("..")
const id=(v:unknown)=>integer(v,0,0x7fffffff)
const validArray=(v:unknown,p:(x:unknown)=>boolean,max:number)=>Array.isArray(v) && v.length<=max && v.every(p) && new Set(v).size===v.length
const fields=["self_deck_id","opp_deck_id","is_first_player","outcome","turning_point_tags","involved_def_ids","source_scope","exclude_seen","limit"]
function filtersValid(f:Record<string,unknown>) {
  return only(f,fields) && [f.self_deck_id,f.opp_deck_id].every(v=>v===undefined || id(v)) &&
    (f.is_first_player===undefined || typeof f.is_first_player==="boolean") &&
    (f.outcome===undefined || typeof f.outcome==="string" && ["win","loss","draw"].includes(f.outcome)) &&
    (f.source_scope===undefined || f.source_scope==="same_model" || f.source_scope==="all_models") &&
    (f.exclude_seen===undefined || typeof f.exclude_seen==="boolean") && (f.limit===undefined || integer(f.limit,1,10)) &&
    (f.turning_point_tags===undefined || validArray(f.turning_point_tags,x=>TAGS.some(t=>t===x),6)) &&
    (f.involved_def_ids===undefined || validArray(f.involved_def_ids,id,64))
}
function authorized(r:ReplayRow, opts:Settings, scope:Scope) {
  return token(r.gameId) && token(r.authorModel) && r.selfDeckIndex===opts.ownerDeckIndex &&
    r.generation===opts.targetRound-1 && integer(r.opponentRound,0,opts.targetRound-1) &&
    (scope==="all_models" && opts.scope==="all_models" || r.authorModel===opts.ownerModel)
}
function matches(r:ReplayRow,f:Record<string,unknown>) {
  return (f.self_deck_id===undefined||r.selfDeckIndex===f.self_deck_id) && (f.opp_deck_id===undefined||r.opponentDeckIndex===f.opp_deck_id) &&
    (f.is_first_player===undefined||r.isFirstPlayer===f.is_first_player) && (f.outcome===undefined||r.outcome===f.outcome) &&
    (f.turning_point_tags===undefined||(f.turning_point_tags as string[]).every(t=>r.turningPointTags.some(x=>x===t))) &&
    (f.involved_def_ids===undefined||(f.involved_def_ids as number[]).every(n=>r.involvedDefIds.includes(n)))
}
function summary(r:ReplayRow) {
  return {gameId:r.gameId,generation:r.generation,authorModel:r.authorModel,selfDeckIndex:r.selfDeckIndex,opponentDeckIndex:r.opponentDeckIndex,opponentRound:r.opponentRound,
    planSide:r.planSide,isFirstPlayer:r.isFirstPlayer,outcome:r.outcome,rounds:r.rounds,entryCount:r.entryCount,actionCount:r.actionCount,fallbackCount:r.fallbackCount,thenMissCount:r.thenMissCount,
    turningPointTags:r.turningPointTags,keySeqAnchors:Object.fromEntries(TAGS.filter(t=>r.keySeqAnchors[t].length).map(t=>[t,r.keySeqAnchors[t].slice(0,3)])),
    anchorCounts:Object.fromEntries(TAGS.map(t=>[t,r.keySeqAnchors[t].length])),anchorsTruncated:TAGS.some(t=>r.keySeqAnchors[t].length>3)}
}
const count=(x:unknown)=>integer(x,0,Number.MAX_SAFE_INTEGER)?x:null
function costFields(costs:unknown) {
  const c=record(costs)?costs:{},t=record(c.tokens)?c.tokens:{}
  return {status:["final","failed","completed","interrupted","closed"].some(s=>s===c.status)?c.status:null,requests:count(c.requests),elapsedMs:count(c.elapsedMs),
    tokens:{prompt:count(t.prompt),completion:count(t.completion),reasoning:count(t.reasoning),cached:count(t.cached)}}
}
/** Shared across author stages. A search clears all earlier grants; exclude_seen=false
 * overrides only the two-round cooldown, never owner, deck, pool, generation or view. */
export async function openReplaySession(index:ReplayIndex, opts:Settings):Promise<ReplaySession> {
  if (!token(opts.ownerModel)||!id(opts.ownerDeckIndex)||!integer(opts.targetRound,1,Number.MAX_SAFE_INTEGER)||!["all_models","same_model"].includes(opts.scope)||!integer(opts.maxUniqueGamesRead,1,6)) reject("invalid session settings")
  if(index.ownerModel!==opts.ownerModel || index.ownerDeckIndex!==opts.ownerDeckIndex || index.targetRound!==opts.targetRound || index.scope!==opts.scope) reject("session identity differs from index")
  const endInit=beginReplayAccess("init",opts.scope)
  try {await index.assertCurrent(opts.scope)} finally {endInit()}
  await safeDir(opts.outDir);await safeDir(index.historyDir)
  const output=(s:string)=>join(opts.outDir,s)
  const indexPath=output("replay-index.jsonl"),auditPath=output("replay-audit.jsonl"),metricPath=output("reflect-metrics.jsonl")
  const byId=new Map<string,ReplayRow>()
  for(const r of index.rows) {
    if(!authorized(r,opts,opts.scope)||byId.has(r.gameId)) reject("unauthorized or duplicate index row")
    byId.set(r.gameId,r)
  }
  // Check all collisions before claiming history or writing; exclusive creation remains the race guard.
  for(const path of [indexPath,auditPath,metricPath]) {try {await lstat(path);reject("replay output exists")} catch(e){if((e as NodeJS.ErrnoException).code!=="ENOENT")throw e}}
  const history=await claimHistory(index.historyDir,digest(JSON.stringify([index.experiment,opts.ownerModel,opts.ownerDeckIndex])),opts.targetRound)
  await writeNew(indexPath,index.jsonl);await writeNew(auditPath,"");await writeNew(metricPath,"")
  let chain:Promise<unknown>=Promise.resolve(),closed=false,poisoned=false,attempts=0
  let searches=0,searchSuccesses=0,windowAttempts=0,windowSuccesses=0,steps=0,cooldownExcluded=0
  type Grant={scope:Scope;override:boolean;self?:number;opp?:number}
  const grants=new Map<string,Grant>(),read=new Map<string,ReplayRow>(),targets=new Map<string,boolean>()
  // The staged agent loop retains each acknowledged feedback verbatim. A later
  // narrow query revokes read grants, not summaries already in the conversation.
  const disclosedGuests=new Set<string>()
  async function assertEgress(){
    if(closed||poisoned)reject("replay session cannot dispatch")
    const end=beginReplayAccess("egress",disclosedGuests.size?"all_models":"same_model")
    try {
      await index.assertCurrent("same_model") // the original P1 prompt retains all primary groups
      for(const game of disclosedGuests)if(!await index.verify(game,"all_models"))reject("retained evidence authorization changed")
    } finally {end()}
  }
  const usage=()=>({searchAttempts:searches,searchSuccesses,searchRefusals:searches-searchSuccesses,windowAttempts,windowSuccesses,windowRefusals:windowAttempts-windowSuccesses,uniqueGamesRead:read.size,totalSeqRead:steps,cooldownExcluded})
  function serialize<T>(op:()=>Promise<T>):Promise<T> {const result=chain.then(op);chain=result.catch(()=>{});return result}
  async function handle(raw:unknown) {
    if(closed||poisoned||attempts>=MAX_EVENTS) return {feedback:JSON.stringify({ok:false,reason:"session_closed_or_request_cap",usage:usage()})}
    attempts++
    const cmd=record(raw)?raw:{}, action=cmd.action==="search_traces"?"search":cmd.action==="read_trace_window"?"read":"invalid"
    const safeFilters=action==="search" && only(cmd,["action","filters"]) && record(cmd.filters) && filtersValid(cmd.filters) ? {...cmd.filters} : null
    const requestedGame=typeof cmd.game_id==="string"&&byId.has(cmd.game_id)?cmd.game_id:null
    const grant=requestedGame?grants.get(requestedGame):undefined
    const scope=action==="search" ? safeFilters ? (safeFilters.source_scope??"same_model") as Scope : null : grant?.scope??null
    const requestedRange=action==="read" && integer(cmd.seq_start,0,Number.MAX_SAFE_INTEGER) && integer(cmd.seq_end,cmd.seq_start,Number.MAX_SAFE_INTEGER) ? [cmd.seq_start,cmd.seq_end] : null
    let ok=false,reason="invalid_request",details:Record<string,unknown>={},chargedId:string|null=null,n=0,override=action==="search" ? safeFilters?.exclude_seen===false : !!grant?.override
    if(action==="search") {searches++;grants.clear()} else if(action==="read") windowAttempts++
    const endAccess=action==="invalid"?undefined:beginReplayAccess(action==="search"?"search":"window",scope??"same_model",action==="read"&&grant&&requestedGame?requestedGame:undefined)
    try {
      if(action==="search" && searches>3) reason="search_budget_exhausted"
      else if(action==="search" && safeFilters && scope) {
        const f=safeFilters
        if(scope==="all_models" && opts.scope!==scope || f.self_deck_id!==undefined && f.self_deck_id!==opts.ownerDeckIndex) reason="scope_denied"
        else {
          override=f.exclude_seen===false
          await index.assertCurrent(scope,{opponentDeckIndex:f.opp_deck_id as number|undefined}) // authenticate even empty results within this query boundary
          const rows=[]
          for(const row of byId.values()) {
            if(!authorized(row,opts,scope) || !matches(row,f)) continue
            if(history.seen.has(row.gameId) && !override){cooldownExcluded++;continue}
            if(!await index.verify(row.gameId,scope)) reject("source authorization changed")
            rows.push(summary(row));grants.set(row.gameId,{scope,override,self:f.self_deck_id as number|undefined,opp:f.opp_deck_id as number|undefined})
            if(rows.length===(f.limit??10))break
          }
          searchSuccesses++;ok=true;reason="ok";details={results:rows,scope,excludeSeen:!override}
        }
      } else if(action==="read" && only(cmd,["action","game_id","seq_start","seq_end"]) && token(cmd.game_id) && integer(cmd.seq_start,0,Number.MAX_SAFE_INTEGER) && integer(cmd.seq_end,cmd.seq_start,Number.MAX_SAFE_INTEGER)) {
        const game=cmd.game_id, grant=grants.get(game),row=byId.get(game),a=cmd.seq_start,b=cmd.seq_end
        if(!grant||!row||!authorized(row,opts,grant.scope)||(!grant.override && history.seen.has(game)))reason="not_authorized_by_search"
        else if(!read.has(game)&&read.size>=opts.maxUniqueGamesRead)reason="unique_game_budget_exhausted"
        else if(steps>=100)reason="step_budget_exhausted"
        else if(!await index.verify(game,grant.scope))reason="source_not_authorized"
        else {
          override=grant.override
          const end=Math.min(b,a+24,a+(100-steps)-1)
          const returned=await index.window(game,a,end,grant.scope)
          if (!Array.isArray(returned)||returned.length>end-a+1 || returned.some((s,i)=>!integer(s.seq,a,end)||i>0&&s.seq!==returned[i-1]!.seq+1)) reason="invalid_projected_window"
          else if(!returned.length) {reason="empty_window";details={requested:[a,b],actual:null,truncated:true}}
          else {
            // window() is the trusted projector; never spread arbitrary source records.
            const projected=returned.map(({seq,gameRound,method,chosen,matchedRule,fallbackUsed,thenMissCount,visible,candidates})=>({seq,gameRound,method,chosen,matchedRule,fallbackUsed,thenMissCount,visible,candidates}))
            n=projected.length;chargedId=game;steps+=n;read.set(game,row);windowSuccesses++
            if(grant.self!==undefined||grant.opp!==undefined) targets.set(game,(grant.self===undefined||grant.self===row.selfDeckIndex)&&(grant.opp===undefined||grant.opp===row.opponentDeckIndex))
            ok=true;reason="ok";const first=projected[0]!.seq,last=projected[n-1]!.seq
            details={gameId:game,requested:[a,b],actual:[first,last],truncated:first!==a||last!==b,steps:projected}
            if(first!==a||last!==b) details.truncationReason=end<b?"window_or_remaining_budget":"archive_boundary"
          }
        }
      }
    } catch {ok=false;reason="source_not_authorized";details={};if(action==="search")grants.clear()} finally {endAccess?.()}
    // Commit actual disclosures before acknowledging; poisoned sessions cannot settle successfully.
    try {
      await history.add({type:"attempt",action,ok,game:chargedId,steps:n})
      const query=action==="search" ? safeFilters ? {...safeFilters,source_scope:scope,exclude_seen:!override,limit:safeFilters.limit??10} : "redacted_invalid" : null
      await append(auditPath,JSON.stringify({attempt:attempts,action,ok,reason,filters:query,scope,overrideCooldown:override,
        gameId:chargedId,requestedGameId:requestedGame,requested:requestedRange,actual:details.actual??null,returned:n,
        truncated:details.truncated??null,truncationReason:details.truncationReason??(details.truncated?reason:null),
        resultIds:Array.isArray(details.results)?details.results.map(r=>r.gameId):[],usage:usage()})+"\n")
    } catch {poisoned=true;reject("unable to persist request")}
    if(ok&&action==="search")for(const game of grants.keys()){
      if(byId.get(game)!.authorModel!==opts.ownerModel)disclosedGuests.add(game)
    }
    return {feedback:JSON.stringify({ok,reason,...details,usage:usage()})}
  }
  async function finish(costs?:unknown) {
    if(closed)return
    if(poisoned)reject("unable to settle incomplete journal")
    closed=true
    const rows=[...read.values()],cross=rows.filter(r=>r.authorModel!==opts.ownerModel).length,match=[...targets.values()].filter(Boolean).length
    const ratio=(numerator:number,denominator:number)=>({numerator,denominator,value:denominator?numerator/denominator:null})
    const metrics={ownerModel:opts.ownerModel,ownerDeckIndex:opts.ownerDeckIndex,targetRound:opts.targetRound,scope:opts.scope,attempts,...usage(),
      targetDeckMatch:ratio(match,targets.size),crossModel:ratio(cross,rows.length),seatOutcomePairs:new Set(rows.map(r=>`${r.planSide}:${r.outcome}`)).size,distinctTags:new Set(rows.flatMap(r=>r.turningPointTags)).size,
      cost:costFields(costs)}
    await append(metricPath,JSON.stringify(metrics)+"\n")
    await history.add({type:"closed",events:attempts,searches,steps,games:read.size})
  }
  return {handle:raw=>serialize(()=>handle(raw)),finish:costs=>serialize(()=>finish(costs)),assertEgress:()=>serialize(assertEgress)}
}
