// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL, fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import type { ReplayIndex, ReplayRow } from "./replay-index.js"
import { openReplaySession } from "./replay-session.js"

const testRows=(round:number,n:number):ReplayRow[]=>Array.from({length:n},(_,i)=>({gameId:`rg-${String(i).padStart(32,"0")}`,generation:round-1,authorModel:i%2?"B":"A",planId:"abc",selfDeckIndex:0,opponentDeckIndex:i%3,opponentRound:0,planSide:i%2?1:0,isFirstPlayer:!(i%2),outcome:i%2?"loss":"win",rounds:4,entryCount:47,actionCount:45,fallbackCount:2,thenMissCount:3,turningPointTags:["high_then_miss"],keySeqAnchors:{early_dice_starved:[],wasted_dice_or_overdraw:[],char_burst_lethal_miss:[],key_char_early_ko:[],high_then_miss:[2,3],clean_setup_or_combo:[]},involvedDefIds:[123]}))
async function setup(k=4,anchorCount?:number) {
  const root=await mkdtemp(join(tmpdir(),"replay-session-")),historyDir=join(root,"history"),outDir=join(root,"out")
  await mkdir(historyDir);await mkdir(outDir)
  const rows=testRows(4,15)
  if(anchorCount!==undefined) rows[0]!.keySeqAnchors.high_then_miss=Array.from({length:anchorCount},(_,i)=>i)
  let current=true
  const index:ReplayIndex={ownerModel:"A",ownerDeckIndex:0,targetRound:4,scope:"all_models",rows,jsonl:rows.map(r=>JSON.stringify(r)+"\n").join(""),experiment:"synthetic",historyDir,ownerDeckCode:"abc",ownerPortfolioId:"xyz",assertCurrent:async()=>{if(!current)throw Error("PRIVATE_PATH")},verify:async()=>current,
    window:async(_g,a,b)=>Array.from({length:Math.max(0,Math.min(b,46)-a+1)},(_,i)=>({seq:a+i,gameRound:3,method:"action",chosen:null,matchedRule:null,fallbackUsed:false,thenMissCount:0,visible:{},candidates:[],privateField:"PRIVATE_PATH"})) as unknown as Awaited<ReturnType<ReplayIndex["window"]>>}
  const options={ownerModel:"A",ownerDeckIndex:0,targetRound:4,scope:"all_models" as const,maxUniqueGamesRead:k,outDir}
  const s=await openReplaySession(index,options),send=async(cmd:unknown)=>JSON.parse((await s.handle(cmd)).feedback)
  const search=(filters:Record<string,unknown>={})=>send({action:"search_traces",filters})
  const window=(i:number,a:number,b:number)=>send({action:"read_trace_window",game_id:rows[i]!.gameId,seq_start:a,seq_end:b})
  return {root,historyDir,outDir,index,options,s,search,window,send,revoke:()=>{current=false}}
}
export function registerReplaySessionCases() {
  describe("P2 replay session",()=>{
    it("limits summaries to the first three anchors per tag without trimming the local index",async()=>{
      const t=await setup(4,10000),{results}=await t.search({limit:2})
      expect(results[0]).toMatchObject({keySeqAnchors:{high_then_miss:[0,1,2]},anchorCounts:{high_then_miss:10000},anchorsTruncated:true})
      expect(results[1]).toMatchObject({keySeqAnchors:{high_then_miss:[2,3]},anchorCounts:{high_then_miss:2},anchorsTruncated:false})
      const local=JSON.parse((await readFile(join(t.outDir,"replay-index.jsonl"),"utf8")).split("\n")[0]!)
      expect(local.keySeqAnchors.high_then_miss).toHaveLength(10000);await t.s.finish()
    })
    it("clips actual output, charges repeats, serializes concurrent calls and reports measured denominators",async()=>{
      const t=await setup();const listed=await t.search({source_scope:"all_models"});expect(listed.results).toHaveLength(10);expect(listed.results[0]).not.toHaveProperty("steps")
      const results=await Promise.all(Array.from({length:5},()=>t.window(1,0,Number.MAX_SAFE_INTEGER)))
      expect(results.map(r=>r.steps?.length??0)).toEqual([25,25,25,25,0]);expect(results[0].actual).toEqual([0,24]);expect(results[0].truncated).toBe(true)
      expect(JSON.stringify(results)).not.toContain("PRIVATE_PATH"); expect(results[4].reason).toBe("step_budget_exhausted")
      await t.s.finish({status:"final",requests:2,elapsedMs:400,tokens:{prompt:10}})
      const m=JSON.parse(await readFile(join(t.outDir,"reflect-metrics.jsonl"),"utf8"));expect(m).toMatchObject({searchAttempts:1,totalSeqRead:100,uniqueGamesRead:1,targetDeckMatch:{value:null},crossModel:{value:1},cost:{tokens:{prompt:10,completion:null}}})
      const audit=(await readFile(join(t.outDir,"replay-audit.jsonl"),"utf8")).trim().split("\n").map(x=>JSON.parse(x));expect(audit.map(r=>r.returned)).toEqual([0,25,25,25,25,0]);expect(await readFile(join(t.outDir,"replay-index.jsonl"),"utf8")).toBe(t.index.jsonl)
      expect(audit[0].filters).toEqual({source_scope:"all_models",exclude_seen:true,limit:10});expect(audit[1]).toMatchObject({requestedGameId:t.index.rows[1]!.gameId,scope:"all_models",requested:[0,Number.MAX_SAFE_INTEGER],actual:[0,24],truncated:true,truncationReason:"window_or_remaining_budget"});expect(audit[5]).toMatchObject({reason:"step_budget_exhausted",requestedGameId:t.index.rows[1]!.gameId,requested:[0,Number.MAX_SAFE_INTEGER],actual:null,returned:0})
    })
    it.each([1,4,6])("limits distinct reads to %s and checks renewed narrower grants",async quota=>{
      const t=await setup(quota);await t.search({self_deck_id:0,source_scope:"all_models"});for(let i=0;i<quota;i++)expect((await t.window(i,46,50)).actual).toEqual([46,46]);expect((await t.window(quota,0,0)).reason).toBe("unique_game_budget_exhausted")
      await t.search({source_scope:"same_model",self_deck_id:0});expect((await t.window(1,0,0)).ok).toBe(false);expect((await t.window(0,47,48)).reason).toBe("empty_window");expect((await t.window(0,-1,5)).ok).toBe(false)
      expect((await t.search({forbidden:"PRIVATE_PATH"})).ok).toBe(false);expect((await t.search()).reason).toBe("search_budget_exhausted");expect((await t.window(0,1,1)).ok).toBe(false);await t.s.finish()
      const m=JSON.parse(await readFile(join(t.outDir,"reflect-metrics.jsonl"),"utf8"));expect(m.targetDeckMatch).toEqual({numerator:quota,denominator:quota,value:1});expect(m.cost.tokens.prompt).toBeNull();expect(await readFile(join(t.outDir,"replay-audit.jsonl"),"utf8")).not.toContain("PRIVATE_PATH")
    })
    it("defaults to same author, preserves preexisting output, and refuses re-keying even an empty index",async()=>{
      const t=await setup();const search=await t.search();expect(search.scope).toBe("same_model");expect(search.results.every((r:{authorModel:string})=>r.authorModel==="A")).toBe(true)
      expect((await t.window(1,0,0)).ok).toBe(false);const before=await readFile(join(t.outDir,"replay-index.jsonl"));await expect(openReplaySession(t.index,t.options)).rejects.toThrow();expect(await readFile(join(t.outDir,"replay-index.jsonl"))).toEqual(before)
      const fresh=join(t.root,"fresh");await mkdir(fresh);await expect(openReplaySession({...t.index,rows:[],jsonl:""},{...t.options,ownerModel:"B",outDir:fresh})).rejects.toThrow(/identity/);expect(await readdir(fresh)).toEqual([]);await t.s.finish()
    })
    it("checks pool authorization again at read and search, including an empty narrowed search",async()=>{
      const t=await setup();await t.search();t.revoke();expect((await t.window(0,0,0)).reason).toBe("source_not_authorized");const res=await t.search({opp_deck_id:100});expect(res.ok).toBe(false);expect(JSON.stringify(res)).not.toContain("PRIVATE_PATH");await t.s.finish()
    })
    it("blocks same-round restart in another process, applies a two-round cooldown and records explicit override",async()=>{
      const t=await setup();await t.search();await t.window(0,0,0);await t.s.finish()
      const script=join(t.root,"new-process.mjs"),base=pathToFileURL(fileURLToPath(new URL("./replay-session.ts",import.meta.url))).href
      // Node's built-in type stripping: replay-session has only type imports from the index.
      await writeFile(script,`import {openReplaySession} from ${JSON.stringify(base)};import{mkdir}from'node:fs/promises';const [rstr,out,mode]=process.argv.slice(2),r=Number(rstr);await mkdir(out);const rows=${JSON.stringify(t.index.rows.slice(0,1))};rows[0].generation=r-1;const index={ownerModel:'A',ownerDeckIndex:0,targetRound:r,scope:'all_models',historyDir:${JSON.stringify(t.historyDir)},experiment:'synthetic',rows,jsonl:JSON.stringify(rows[0])+'\\n',assertCurrent:async()=>{},verify:async()=>true,window:async()=>[]};try{const s=await openReplaySession(index,{ownerModel:'A',ownerDeckIndex:0,targetRound:r,scope:'all_models',maxUniqueGamesRead:4,outDir:out});const doSearch=async filters=>JSON.parse((await s.handle({action:'search_traces',filters})).feedback);console.log(JSON.stringify([(await doSearch({})).results.length,(await doSearch({exclude_seen:false})).results.length]));if(mode!=='crash')await s.finish()}catch{console.log('rejected')}`)
      let attempt=0;const run=async(round:number,mode="close")=>(await promisify(execFile)(process.execPath,[script,String(round),join(t.root,`child-${++attempt}`),mode])).stdout.trim()
      expect(await run(4)).toBe("rejected");expect(await run(5)).toBe("[0,1]");expect(await run(6)).toBe("[0,1]");expect(await run(7,"crash")).toBe("[1,1]");expect(await run(8)).toBe("rejected")
    },30000)
    it("refuses corrupted persistent usage instead of resetting the journal",async()=>{
      const t=await setup();await t.search();await t.s.finish();const [name]=await readdir(t.historyDir),dir=join(t.historyDir,name!),[file]=await readdir(dir);await writeFile(join(dir,file!),'{"steps":-1}\n');const fresh=join(t.root,"new");await mkdir(fresh);await expect(openReplaySession({...t.index,targetRound:5,rows:[],jsonl:""},{...t.options,targetRound:5,outDir:fresh})).rejects.toThrow();expect(await readdir(fresh)).toEqual([])
    })
  })
}
