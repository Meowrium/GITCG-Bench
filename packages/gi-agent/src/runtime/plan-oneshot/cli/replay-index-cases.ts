// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { createHash } from "node:crypto"
import { channel } from "node:diagnostics_channel"
import fs, { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import syncFs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { computePortfolioId } from "../portfolio.js"
import { openReplaySession } from "./replay-session.js"
import { loadReplayIndex, type ReplayGrant, type ReplayManifestV1 } from "./replay-index.js"

const sum=(s:string)=>createHash("sha256").update(s).digest("hex")
const put=async(file:string,data:unknown)=>{const text=JSON.stringify(data);await writeFile(file,text);return sum(text)}
const pool={pool:"evidence",poolId:"E4",deriveVersion:1,frozenAt:"2026-01-01T00:00:00Z"}
async function temp(f:(dir:string)=>Promise<void>){const dir=await mkdtemp(join(tmpdir(),"replay-grant-"));try{await f(dir)}finally{await rm(dir,{force:true,recursive:true})}}
async function fixture(root:string,authorModel:string,folder:string,missing=false):Promise<ReplayGrant>{
  const d=join(root,folder);await mkdir(d)
  const parent={generalId:"aaaabbbb0001",singles:[]}, portfolioId=computePortfolioId(parent)
  const sources=["peerA","peerB"].map(opponentModel=>({relDir:`battles/${authorModel}@r3__vs__${opponentModel}@r2/world/0-vs-1`,opponentModel,opponentRound:2}))
  const games:ReplayGrant["games"]=[],rows=[]
  for(let i=0;i<4;i++){
    const gameDir=`game-${i}`,seed=17,planSide=i===1?1 as const:0 as const,source=sources[i===2?1:0]!
    const winner=0, outcome=winner===planSide?"win":"loss"
    const trace={version:"PlanTraceV1",gameVersion:"v4.0.0",planId:parent.generalId,seed,side:planSide,portfolioId,routing:"general-only",deckCodes:planSide===0?["own","opp"]:["opp","own"],seedPool:{...pool,pool:"rating",poolId:"V3"},summary:{result:outcome},entries:[0,1,2].map(seq=>({seq,round:1,method:"action",matchedRule:null,chosen:{actionCase:"declareEnd"},fallbackUsed:true,thenMiss:["general:global:1"],notes:["PRIVATE_TEST_GHOST"],decisionView:{viewVersion:2,dice:["omni","pyro"],opp:{hand:["PRIVATE_TEST_GHOST"]}}}))}
    let traceSha256:string|null=null
    if(!missing){await mkdir(join(d,gameDir));traceSha256=await put(join(d,gameDir,"plan_trace.json"),trace)}
    games.push({gameDir,seed,planSide,traceSha256});rows.push({gameDir,seed,planSide,winner,seedPool:pool,source:{...source,traceName:"plan_trace.json",planId:parent.generalId}})
  }
  const coords={schemaVersion:3,opponentRound:2,opponentDeckIndex:1,seedPool:pool}
  return {dir:folder,authorModel,selfDeckIndex:0,opponentDeckIndex:1,opponentRound:2,side:0,ownDeckCode:"own",opponentDeckCode:"opp",portfolioId,parent,games,files:{
    plan:await put(join(d,"plan.side0.json"),{version:"GamePlanV1",context:{deckCode:"own",gameVersion:"v4.0.0"},planId:parent.generalId}),
    summary:await put(join(d,"summary.json"),{...coords,gameVersion:"v4.0.0",games:rows.length,perGame:rows}),
    portfolio:await put(join(d,"portfolio.side0.json"),{version:"PlanPortfolioV1",portfolioId,routing:"general-only",resolved:{generalId:parent.generalId,singles:{}}}),
    fingerprint:await put(join(d,"evidence.fingerprint.json"),{...coords,portfolioId,generalPlanId:parent.generalId,totalGames:rows.length,sources})}}
}
async function setup(root:string,missing=false){
  await mkdir(join(root,"history"));const own=await fixture(root,"owner","own-group",missing),extra=await fixture(root,"other","other-group",missing)
  const m:ReplayManifestV1={version:"ReplayManifestV1",gameVersion:"v4.0.0",experiment:"experiment-A",targetRound:4,poolId:"E4",ownerModel:"owner",ownerDeckIndex:0,historyDir:"history",groups:[own,extra]}
  const path=join(root,"grant.json");await put(path,m)
  const opts={ownerModel:"owner",ownerDeckIndex:0,side:0 as const,targetRound:4,scope:"same_model" as const,runDirs:[join(root,own.dir)],ownDeckCode:"own",portfolioId:own.portfolioId}
  return {own,extra,m,path,opts}
}
export function registerReplayIndexCases(){
  describe("reflect-improvement P2: replay index",()=>{
    it("separates synthetic retrieval scope from retained-history egress at actual filesystem boundaries",()=>temp(async root=>{
      const {own,extra,m,path,opts}=await setup(root),owner=join(root,own.dir),guest=join(root,extra.dir),outDir=join(root,"run-output")
      const notReturned=join(guest,"game-0","plan_trace.json"),disclosed=join(guest,"game-1","plan_trace.json")
      const untouched=await fixture(root,"third","other-guest");m.groups.push(untouched);await put(path,m)
      const otherGuest=join(root,untouched.dir);await mkdir(outDir)
      // Only the second guest seat loses among guests: make the third author have
      // no loss, keeping its metadata consistent, before opening any authority.
      const sFile=join(otherGuest,"summary.json"),traceFile=join(otherGuest,"game-1","plan_trace.json")
      const summary=JSON.parse(await readFile(sFile,"utf8")),trace=JSON.parse(await readFile(traceFile,"utf8"))
      summary.perGame[1].winner=1;trace.summary.result="win";untouched.files.summary=await put(sFile,summary);untouched.games[1]!.traceSha256=await put(traceFile,trace);await put(path,m)
      const spies:Array<{name:string;mock:{calls:unknown[][]};restore:()=>void}>=[]
      for(const name of ["open","readdir","readFile","lstat","stat","realpath"] as const){const s=vi.spyOn(fs,name);spies.push({name,mock:s.mock,restore:()=>s.mockRestore()})}
      for(const name of ["openSync","readdirSync","readFileSync","lstatSync","statSync","realpathSync"] as const){const s=vi.spyOn(syncFs,name);spies.push({name,mock:s.mock,restore:()=>s.mockRestore()})}
      syncBuiltinESMExports()
      const c=channel("reflect.replay.access.phase"),mark=()=>spies.map(s=>s.mock.calls.length)
      const events:{phase:string;edge:string;scope:string;gameId?:string;at:number[];frozen:boolean}[]=[]
      const capture=(msg:unknown)=>{const e=msg as (typeof events)[number];events.push({...e,at:mark(),frozen:Object.isFrozen(msg)})};c.subscribe(capture)
      // No access to an archive group may escape diagnostics (including after a
      // phase end) or touch any disallowed path, even a stat of a sibling game.
      const range=(from:number[],to:number[])=>spies.flatMap((s,i)=>s.mock.calls.slice(from[i],to[i]).flatMap(([p])=>typeof p==="string"?[{path:resolve(p),name:s.name}]:[]))
      const below=(p:string,d:string)=>p===d||p.startsWith(d+"\\")||p.startsWith(d+"/")
      const groups=[owner,guest,otherGuest]
      const run=async<T>(phase:string,scope:string,work:()=>Promise<T>,deny:string[],opened:string[],gameId?:string)=>{
        const before=mark(),n=events.length,value=await work(),after=mark()
        const edges=events.slice(n);expect(edges.map(e=>[e.edge,e.phase,e.scope,e.frozen,e.gameId])).toEqual(["begin","end"].map(edge=>[edge,phase,scope,true,gameId]))
        expect([...range(before,edges[0]!.at),...range(edges[1]!.at,after)].filter(e=>groups.some(d=>below(e.path,d)))).toEqual([])
        const seen=range(edges[0]!.at,edges[1]!.at);expect(seen.filter(e=>deny.some(d=>below(e.path,d)))).toEqual([])
        for(const p of opened)expect(seen.some(e=>e.path===p&&e.name==="open"),`missing actual open in ${phase}`).toBe(true)
        return value
      }
      const ownTrace=join(owner,"game-0","plan_trace.json"),ownerOnly=[guest,otherGuest],allModels={...opts,scope:"all_models" as const}
      try {
        const index=await run("init","all_models",()=>loadReplayIndex(path,allModels),[],[ownTrace,notReturned,disclosed,traceFile])
        const sess=await run("init","all_models",()=>openReplaySession(index,{...allModels,maxUniqueGamesRead:4,outDir}),[],[ownTrace,notReturned,disclosed,traceFile])
        await run("egress","same_model",()=>sess.assertEgress(),ownerOnly,[ownTrace])
        const search=async(filters:Record<string,unknown>)=>JSON.parse((await sess.handle({action:"search_traces",filters})).feedback)
        const a=await run("search","same_model",()=>search({}),ownerOnly,[ownTrace]);expect(a.ok).toBe(true);expect(a.results.every((r:{authorModel:string})=>r.authorModel==="owner")).toBe(true)
        await run("egress","same_model",()=>sess.assertEgress(),ownerOnly,[ownTrace])
        const unseenGames=extra.games.filter(x=>x.gameDir!=="game-1").map(x=>join(guest,x.gameDir))
        const b=await run("search","all_models",()=>search({source_scope:"all_models",outcome:"loss"}),[...unseenGames,...untouched.games.map(x=>join(otherGuest,x.gameDir))],[disclosed]);expect(b.ok).toBe(true);expect(b.results).toHaveLength(2)
        const game=b.results.find((r:{authorModel:string})=>r.authorModel==="other").gameId as string
        const w=await run("window","all_models",()=>sess.handle({action:"read_trace_window",game_id:game,seq_start:0,seq_end:1}),[owner,otherGuest,...unseenGames],[disclosed],game);expect(JSON.parse(w.feedback).steps).toHaveLength(2)
        // Post-build changes to UNDISCLOSED bytes do not contaminate a narrow
        // retrieval or a dispatch containing only the previously exposed guest.
        await writeFile(notReturned,"{}");await writeFile(traceFile,"{}")
        const narrow=await run("search","same_model",()=>search({source_scope:"same_model"}),ownerOnly,[ownTrace]);expect(narrow.ok).toBe(true)
        await run("egress","all_models",()=>sess.assertEgress(),[otherGuest,...unseenGames],[ownTrace,disclosed])
        await writeFile(disclosed,"{}")
        await run("egress","all_models",()=>expect(sess.assertEgress()).rejects.toThrow("retained evidence"),[otherGuest,...unseenGames],[ownTrace,disclosed])
        await sess.finish()
      } finally {c.unsubscribe(capture);for(const s of spies.reverse())s.restore();syncBuiltinESMExports()}
    }),30_000)
    it("audits actual filesystem reads: no sibling, excluded author, or ungranted game access during build, verification and window",()=>temp(async root=>{
      const {own,extra,path,opts}=await setup(root),sibling=join(root,"ungranted-sibling"),nested=join(root,own.dir,"game-999"),guest=join(root,extra.dir)
      for(const d of [sibling,nested]){await mkdir(d);await put(join(d,"plan_eval.sentinel.json"),{secret:"unread"})}
      // The authorized foreign group is dirty, but only all_models may walk it.
      const oracle=join(guest,"game-1","plan_eval_summary.json");await put(oracle,{secret:"unread"})
      const outDir=join(root,"run-output");await mkdir(outDir)
      const hooks:Array<{name:string;mock:{calls:unknown[][]};mockRestore:()=>void}>=[]
      for(const name of ["readdir","open","readFile","lstat","stat","realpath"] as const){const spy=vi.spyOn(fs,name);hooks.push({name,mock:spy.mock,mockRestore:()=>spy.mockRestore()})}
      for(const name of ["readdirSync","openSync","readFileSync","lstatSync","statSync","realpathSync"] as const){const spy=vi.spyOn(syncFs,name);hooks.push({name,mock:spy.mock,mockRestore:()=>spy.mockRestore()})}
      syncBuiltinESMExports() // patch live node:fs/promises ESM imports, not only this test's object
      try {
        const audit=(from:number[],deny:string[])=>{
          const seen=hooks.flatMap((h,i)=>h.mock.calls.slice(from[i]).map(([arg])=>({name:h.name,path:typeof arg==="string"?resolve(arg):null})))
          const below=(file:string,d:string)=>file===d||file.startsWith(d+"\\")||file.startsWith(d+"/")
          // Positive controls in EVERY phase: the spies genuinely intercepted both
          // the authorized trace handle and the actual scoped hygiene traversal.
          expect(seen.some(x=>x.name==="open"&&x.path?.endsWith("plan_trace.json"))).toBe(true)
          expect(seen.some(x=>x.name==="readdir"&&x.path===join(root,own.dir))).toBe(true)
          expect(seen.filter(x=>x.path!==null&&deny.some(d=>below(x.path!,d)))).toEqual([])
          expect(seen.filter(x=>x.name.startsWith("readdir")&&x.path===root)).toEqual([])
        }
        const mark=()=>hooks.map(h=>h.mock.calls.length),deny=[sibling,nested,guest]
        let start=mark();const index=await loadReplayIndex(path,opts);audit(start,deny)
        start=mark();const session=await openReplaySession(index,{...opts,maxUniqueGamesRead:4,outDir});audit(start,deny)
        start=mark();const search=JSON.parse((await session.handle({action:"search_traces",filters:{}})).feedback)
        expect(search.ok).toBe(true);expect(search.results).toHaveLength(3);audit(start,deny)
        start=mark();const read=JSON.parse((await session.handle({action:"read_trace_window",game_id:search.results[0].gameId,seq_start:0,seq_end:1})).feedback)
        expect(read.ok).toBe(true);expect(read.steps).toHaveLength(2);audit(start,deny)
        await session.finish()
        start=mark();await index.assertCurrent();audit(start,deny)
        start=mark();await expect(loadReplayIndex(path,{...opts,scope:"all_models"})).rejects.toThrow("oracle artifact")
        audit(start,[sibling,nested,oracle]);expect(hooks.find(h=>h.name==="readdir")!.mock.calls.some(([p])=>p===dirname(oracle))).toBe(true)
      } finally {for(const h of hooks.reverse())h.mockRestore();syncBuiltinESMExports()}
    }))
    it("indexes four pinned historical E4 author views with their original V3 trace tags and actual seats",()=>temp(async root=>{
      const pkg=fileURLToPath(new URL("../../../../",import.meta.url)),repo=resolve(pkg,"../..")
      const hash=(b:Buffer)=>createHash("sha256").update(b).digest("hex")
      const baseline=await readFile(join(pkg,"output/reflect-improvement-20261125/baseline/manifest.inputs.json"))
      expect(hash(baseline)).toBe("f435e51ec2f6deaebb7356e2886249a2e0ae7160cf0c6aaa76a5898b2b0faa9b")
      type FilePin={path:string;sha256:string}
      const pins=JSON.parse(baseline.toString("utf8")) as {archiveRoot:string;evidenceRoot:string;files:FilePin[];groups:{name:string;files:FilePin[];games:{gameDir:string;sha256:string}[]}[]}
      const label="vs-0-r2",source=join(repo,pins.evidenceRoot,label),d=join(root,label),group=pins.groups.find(x=>x.name===label)!
      await mkdir(d);await mkdir(join(root,"history"))
      async function exact(p:FilePin){const b=await readFile(join(repo,p.path));expect(hash(b)).toBe(p.sha256);return b}
      async function parentFile(name:string){return JSON.parse((await exact(pins.files.find(x=>basename(x.path)===name)!)).toString())}
      const parentManifest=await parentFile("portfolio.r3.json"),general=await parentFile("general.r3.json")
      const parent:ReplayGrant["parent"]={generalId:general.planId,singles:await Promise.all((parentManifest.singles as {label:string;opponentDeckCode:string;planRef:string}[]).map(async s=>({label:s.label,opponentDeckCode:s.opponentDeckCode,planId:(await parentFile(basename(s.planRef))).planId as string})))}
      const files={} as ReplayGrant["files"]
      for(const [key,name] of [["plan","plan.side0.json"],["portfolio","portfolio.side0.json"],["summary","summary.json"],["fingerprint","evidence.fingerprint.json"]] as const){const p=group.files.find(x=>basename(x.path)===name)!;await writeFile(join(d,name),await exact(p),{flag:"wx"});files[key]=p.sha256}
      const summary=JSON.parse(await readFile(join(d,"summary.json"),"utf8")),rows=summary.perGame as {gameDir:string;seed:number;planSide:0|1;source:{relDir:string;traceName:string}}[]
      expect(summary.seedPool.poolId).toBe("E4");expect(computePortfolioId(parent)).toBe("8f9712c44c9c")
      const games:ReplayGrant["games"]=[]
      for(const p of group.games){const row=rows.find(x=>x.gameDir===p.gameDir)!,actual=await realpath(join(source,p.gameDir,"plan_trace.json"))
        expect(dirname(dirname(actual))).toBe(resolve(repo,pins.archiveRoot,row.source.relDir.replaceAll("\\","/")));expect(basename(actual)).toBe(row.source.traceName)
        const b=await readFile(actual);expect(hash(b)).toBe(p.sha256);expect(JSON.parse(b.toString()).seedPool.poolId).toBe("V3")
        await mkdir(join(d,p.gameDir));await writeFile(join(d,p.gameDir,"plan_trace.json"),b,{flag:"wx"});games.push({gameDir:p.gameDir,planSide:row.planSide,seed:row.seed,traceSha256:p.sha256})}
      const g:ReplayGrant={dir:label,authorModel:"deepseek-flash",selfDeckIndex:0,opponentDeckIndex:0,opponentRound:2,side:0,ownDeckCode:general.context.deckCode,opponentDeckCode:general.context.deckCode,portfolioId:computePortfolioId(parent),parent,games,files}
      const m:ReplayManifestV1={version:"ReplayManifestV1",gameVersion:"v4.0.0",poolId:"E4",experiment:"frozen-E4",targetRound:4,ownerModel:g.authorModel,ownerDeckIndex:0,historyDir:"history",groups:[g]},path=join(root,"grant.json");await put(path,m)
      const index=await loadReplayIndex(path,{ownerDeckIndex:0,ownerModel:g.authorModel,targetRound:4,side:0,scope:"same_model",runDirs:[d],ownDeckCode:g.ownDeckCode,portfolioId:g.portfolioId})
      expect(index.rows).toHaveLength(4);expect(index.rows.filter(r=>r.isFirstPlayer)).toHaveLength(2);expect(index.rows.every(r=>r.generation===3&&r.opponentRound===2)).toBe(true)
      for(const r of index.rows)expect(await index.verify(r.gameId,"same_model")).toBe(true)
    }))
    it("rebuilds identical JSONL; distinguishes original source, seat and author for repeated seeds; deduplicates true copies",()=>temp(async dir=>{
      const {m,path,opts}=await setup(dir),same=await loadReplayIndex(path,opts),broader=await loadReplayIndex(path,{...opts,scope:"all_models"})
      expect(same.rows).toHaveLength(3);expect(broader.rows).toHaveLength(6)
      expect(same.rows.map(r=>r.gameId)).toEqual(same.rows.map(r=>r.gameId).sort())
      expect(same.rows.every(r=>r.authorModel==="owner")).toBe(true)
      const foreign=broader.rows.find(r=>r.authorModel==="other")!,own=same.rows[0]!
      expect(await broader.verify(foreign.gameId,"same_model")).toBe(false)
      await expect(broader.window(foreign.gameId,0,1,"same_model")).rejects.toThrow("scope")
      expect(await broader.verify(foreign.gameId,"all_models")).toBe(true)
      expect(await same.verify(own.gameId,"all_models")).toBe(false)
      expect(await same.verify(own.gameId,"same_model")).toBe(true)
      const window=await same.window(own.gameId,0,1,"same_model");expect(window.map(x=>x.seq)).toEqual([0,1])
      await expect(same.window(own.gameId,0,26,"same_model")).rejects.toThrow("sequence")
      for(const s of ["PRIVATE_TEST_GHOST","own-group","plan_trace","traceSha256","battles/"])expect(same.jsonl+JSON.stringify(window)).not.toContain(s)
      for(const g of m.groups)g.games.reverse();m.groups.reverse();await put(path,m)
      expect((await loadReplayIndex(path,{...opts,scope:"all_models"})).jsonl).toBe(broader.jsonl)
      await expect(same.assertCurrent()).rejects.toThrow("digest") // no post-start grant substitution, even semantically equivalent
    }))
    it("checks root grant, complete primary set and current row/trace identity independently on every read",()=>temp(async dir=>{
      const {m,own,extra,path,opts}=await setup(dir)
      extra.dir="unmounted-other-author";await put(path,m) // no touching excluded author directories
      const same=await loadReplayIndex(path,opts)
      await expect(loadReplayIndex(path,{...opts,scope:"all_models"})).rejects.toThrow()
      await expect(loadReplayIndex(path,{...opts,runDirs:[]})).rejects.toThrow("primary")
      await expect(loadReplayIndex(path,{...opts,side:1})).rejects.toThrow("role")
      const file=join(dir,own.dir,"summary.json"),original=await readFile(file,"utf8")
      await writeFile(file,"{}")
      const r=same.rows[0]!;expect(await same.verify(r.gameId,"same_model")).toBe(false)
      await expect(same.window(r.gameId,0,0,"same_model")).rejects.toThrow("digest")
      await writeFile(file,original)
      const traceFile=join(dir,own.dir,"game-1","plan_trace.json"),raw=JSON.parse(await readFile(traceFile,"utf8"))
      const role=same.rows.find(r=>r.planSide===1)!
      await writeFile(traceFile,JSON.stringify({...raw,side:0}))
      expect(await same.verify(role.gameId,"same_model")).toBe(false)
      await expect(same.window(role.gameId,0,1,"same_model")).rejects.toThrow("digest")
      for(const change of [{side:0},{seedPool:{...pool,pool:"heldout",poolId:"H4"}},{routing:"single:999"}]){
        own.games[1]!.traceSha256=await put(traceFile,{...raw,...change});await put(path,m)
        await expect(loadReplayIndex(path,opts)).rejects.toThrow(/perspective|seed pool|route/)
      }
      own.games[1]!.traceSha256=await put(traceFile,raw)
      own.games.pop();await put(path,m)
      await expect(loadReplayIndex(path,opts)).rejects.toThrow("complete group")
    }))
    it("binds a public RPC point to the pinned own trace; rejects substitutions and foreign self decks",()=>temp(async dir=>{
      const {m,own,extra,path,opts}=await setup(dir)
      // Modify only the second seat's unique trace (not an alias). Candidate
      // slate: chosen zero-cost end vs unaffordable three-pyro declared setup.
      const game=own.games[1]!,file=join(dir,own.dir,game.gameDir,"plan_trace.json"),t=JSON.parse(await readFile(file,"utf8")),p=t.entries[0]
      p.candidateCount=1;p.decisionView.self=[1303,1401,1101].map(defId=>({defId,hp:10,energy:0,maxEnergy:3,status:[],equipment:[]}))
      game.traceSha256=await put(file,t);own.setup=[{actionCase:"useSkill",defId:13032}]
      const witness={traceSha256:game.traceSha256,side:1 as const,seq:0,gameRound:1,activeDefId:1303,opponentCharacters:[],chosenIndex:0,actions:[{actionCase:"declareEnd" as const,validity:0 as const,requiredCost:[]},{actionCase:"useSkill" as const,defId:13032,validity:3 as const,requiredCost:[{type:3,count:3}]}]}
      game.publicPoints=[witness];await put(path,m)
      const index=await loadReplayIndex(path,opts),read=index.rows.find(r=>r.planSide===1)!
      expect(read.turningPointTags).toContain("early_dice_starved");expect(read.keySeqAnchors.early_dice_starved).toEqual([0])
      expect((await index.window(read.gameId,0,0,"same_model"))[0]!.candidates?.length).toBe(1)
      for(const change of [{seq:99},{side:0 as const},{traceSha256:"a".repeat(64)},{chosenIndex:1}]){
        game.publicPoints=[{...witness,...change}];await put(path,m);await expect(loadReplayIndex(path,opts)).rejects.toThrow(/witness/)
      }
      game.publicPoints=[witness];extra.selfDeckIndex=7;await put(path,m)
      await expect(loadReplayIndex(path,{...opts,scope:"all_models"})).rejects.toThrow("outside own deck")
      expect((await loadReplayIndex(path,opts)).rows).toHaveLength(3)
    }))
    it("permits an authorized empty index; rejects dangling links, unsafe coordinates and future generations",()=>temp(async dir=>{
      const {m,own,path,opts}=await setup(dir,true)
      expect((await loadReplayIndex(path,opts)).rows).toEqual([])
      own.games[0]!.gameDir="../forbidden";await put(path,m);await expect(loadReplayIndex(path,opts)).rejects.toThrow("game grant")
      own.games[0]!.gameDir="game-0";own.opponentRound=4;await put(path,m);await expect(loadReplayIndex(path,opts)).rejects.toThrow("invalid group grant")
      own.opponentRound=2;await put(path,m)
      await symlink(join(dir,"history"),join(dir,own.dir,"game-0"),"junction")
      await expect(loadReplayIndex(path,opts)).rejects.toThrow("unsafe archive directory")
      m.historyDir="../unapproved";await put(path,m);await expect(loadReplayIndex(path,opts)).rejects.toThrow("coordinate")
    }))
  })
}
