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

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { evolveProducer, type AuthorContext } from "./model-tournament.js"
import { loadState, markDone } from "./tournament-state.js"
import { enumerateSchedule } from "./tournament-schedule.js"
import { battleKey } from "./tournament-scheduler.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { loadPlanBatchRunInputs } from "../../src/runtime/plan-oneshot/cli/run-plan-batch.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { loadPortfolioWithValidation, routeSingle } from "../../src/runtime/plan-oneshot/portfolio.js"
import { chooseChampion, readChampionDecision, resolveChampionParent, validateChampionConfig, type ChampionBatchRequest, type ChampionInput } from "./tournament-champion.js"

const self = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const opp = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const write = (path:string,v:unknown) => writeFile(path, JSON.stringify(v))
const read = async (path:string) => JSON.parse(await readFile(path,"utf8"))
const tmp: string[] = []
afterEach(async () => { for (const root of tmp.splice(0)) await rm(root,{recursive:true,force:true}) })
async function tree(dir:string, author:string, deckCode=self) {
  await mkdir(dir)
  const other = deckCode === self ? opp : self
  const general: GamePlanV1 = {version:"GamePlanV1",planId:"",createdAt:"2026-11-01T00:00:00Z",parentPlanId:null,author,
    context:{deckCode,gameVersion:"v4.0.0",opponent:{kind:"unknown_deck"}},predictions:{winRateEstimate:0.5,expectedRounds:6,confidence:0.5,keyThreats:[]},
    opening:{chooseActive:[],mulligan:[],reroll:[]},phases:[],rules:[{priority:1,when:[{field:"dice.total",op:">=",value:0}],then:{action_case:"elementalTuning"},reason:author},{priority:2,when:[],then:{action_case:"declareEnd"},reason:"fallback"}],fallback:{policy:"conservative"}}
  const single: GamePlanV1 = {...general,context:{...general.context,opponent:{kind:"known_deck",deckCode:other}}}
  for (const [key,p] of [["general",general],["single",single]] as const) {
    p.planId = computePlanId(p); await write(join(dir,`${key}.json`),p)
  }
  const path = join(dir,"portfolio.json")
  await write(path,{version:"PlanPortfolioV1",generalPlan:"general.json",singles:[{label:"route",opponentDeckCode:other,planRef:"single.json"}]})
  return {path,id:(await loadPortfolioWithValidation(path)).portfolio.portfolioId}
}
async function fixture(maxGames=200) {
  const root = await mkdtemp(join(tmpdir(),"reflect-p0-champion-")); tmp.push(root)
  const a = await tree(join(root,"I"),"initial"), b = await tree(join(root,"B"),"candidate"), o = await tree(join(root,"O"),"fixed",opp)
  const input: ChampionInput = {storeDir:join(root,"store"),budgetDir:join(root,"budget"),giRoot:root,deckCode:self,initialPortfolio:a.path,
    config:{quickSeeds:[101,102],confirmSeeds:[201,202,203],opponentPortfolio:o.path,opponentPortfolioId:o.id,maxGames,timeoutMs:60000,seatPairs:true,alternateFirstPlayer:true}}
  return {root,input,a,b,o}
}

// Synthetic engine boundary only: write the actual CLI's result shapes, no call to plan:batch or game runner.
function runner(score:(r:ChampionBatchRequest,index:number,seat:0|1)=>boolean = r => r.role === "candidate",
  corrupt?: (r:ChampionBatchRequest, who:0|1, result:Record<string,any>)=>void) {
  return vi.fn(async (r:ChampionBatchRequest) => {
    const {batch}=r
    expect(await read(r.configPath)).toEqual(batch)
    expect(batch).toMatchObject({seatPairs:true,alternateFirstPlayer:true,gameVersion:"v4.0.0",games:batch.seeds.length*2,concurrency:1,captureActionRpcStates:true})
    const sides = await Promise.all([batch.portfolio,batch.opponent.portfolio].map(async p => (await loadPortfolioWithValidation(p)).portfolio))
    await mkdir(batch.outDir)
    for (const who of [0,1] as const) {
      const p = sides[who]!, routed = routeSingle(p,sides[1-who]!.general.context.deckCode)
      await write(join(batch.outDir,`plan.side${who}.json`),p.general)
      await write(join(batch.outDir,`portfolio.side${who}.json`), {...p.manifest, portfolioId:p.portfolioId, routing:routed ? `single:${routed.label}`:"general-only",
        resolved:{generalId:p.generalId,singles:Object.fromEntries(p.singles.map(s=>[s.label,{opponentDeckCode:s.opponentDeckCode,planId:s.planId}]))}})
      const perGame = batch.seeds.flatMap((seed,i) => ([0,1] as const).map(seat => ({gameDir:`game-${2*i+seat+1}`,seed,
        planSide:who===0 ? seat : 1-seat,rounds:6,winner:score(r,i,seat) ? seat : 1-seat, derivedSeeds:deriveGameSeeds(seed), deriveVersion:deriveGameSeeds(seed).deriveVersion})))
      const wins=perGame.filter(g=>g.winner===g.planSide).length
      const result = {gameVersion:batch.gameVersion,games:batch.games,seeds:batch.seeds,planId:p.generalId,seatPairs:true,alternateFirstPlayer:true,
        deriveVersion:perGame[0]!.deriveVersion,wins,losses:batch.games-wins,draws:0,perGame}
      corrupt?.(r,who,result)
      await write(join(batch.outDir,who===0 ? "summary.json":"summary.side1.json"), result)
    }
  })
}

describe("reflect-improvement P0 champion selection", {timeout:60000}, () => {
  it("freezes explicit independent pools, budget, deadline, version and fixed opponent identity",async()=>{
    const {input}=await fixture(), c=input.config
    for (const override of [{quickSeeds:[]},{confirmSeeds:[101]}, {quickSeeds:[101,101]}, {quickSeeds:[1.5]},
      {quickSeeds:[deriveGameSeeds(201).seeds.dice]}, {seatPairs:false},{alternateFirstPlayer:false},{maxGames:Infinity},
      {maxGames:-1},{timeoutMs:NaN},{timeoutMs:3e9},{opponentPortfolio:" "},{opponentPortfolioId:"other"},{unknown:1}]) {
      expect(()=>validateChampionConfig({...c,...override})).toThrow()
    }
    expect(()=>validateChampionConfig(c,[101])).toThrow(/collision/)
    expect(()=>validateChampionConfig(c)).not.toThrow()
    await expect(resolveChampionParent({...input,config:{...c,opponentPortfolioId:"deadbeef1234"}})).rejects.toThrow(/ID mismatch/)
  })
  it("promotes on Q/C, uses that pack (not prior candidate) across restart and skips settled rounds",async()=>{
    const {input,a,b,o,root}=await fixture(), runBatch=runner()
    const parent=await resolveChampionParent(input)
    expect(parent).toMatchObject({id:a.id,evaluated:false})
    const attempt={...input,parent,round:4,candidatePath:b.path}
    const selected=await chooseChampion(attempt,{runBatch})
    expect(selected).toMatchObject({id:b.id,championId:b.id,promoted:true,evaluated:true,gamesStarted:20,gamesCharged:20})
    expect(runBatch.mock.calls.map(([r])=>[r.stage,r.portfolioId,r.opponentId])).toEqual([["Q",a.id,o.id],["Q",b.id,o.id],["C",a.id,o.id],["C",b.id,o.id]])
    // Remove the producer's inputs. Actual path/ID/content must still be usable by the next reflect.
    for (const path of [a.path,b.path,o.path]) await rm(dirname(path),{recursive:true})
    const next=await resolveChampionParent({...input,initialPortfolio:"absent previous candidate"})
    expect(next).toEqual({id:b.id,evaluated:true,path:selected.path})
    const restored=(await loadPortfolioWithValidation(next.path)).portfolio
    expect([restored.general.author,restored.singles[0]?.plan.author]).toEqual(["candidate","candidate"])
    expect(await readChampionDecision(input,4)).toEqual(selected)
    expect(await chooseChampion(attempt,{runBatch})).toEqual(selected)
    expect(runBatch).toHaveBeenCalledTimes(4)
    const loser=await tree(join(root,"D"),"loser"), tie=runner(()=>false)
    const retained=await chooseChampion({...input,round:5,parent:next,candidatePath:loser.path},{runBatch:tie})
    expect(retained).toMatchObject({id:b.id,parentId:b.id,candidateId:loser.id,promoted:false,reason:"Q gain below 1"})
    expect(tie.mock.calls[0]![0].portfolioId).toBe(b.id)
    expect((await resolveChampionParent({...input,initialPortfolio:loser.path})).id).toBe(b.id)
  })
  it("reads selected ID and content in a separate Node process (no engine child)",async()=>{
    const {root,input,a,b}=await fixture(), parent=await resolveChampionParent(input)
    const d=await chooseChampion({...input,parent,round:4,candidatePath:b.path},{runBatch:runner()})
    expect(d.promoted).toBe(true)
    const configFile=join(root,"restart.json")
    await write(configFile,{...input,initialPortfolio:a.path})
    const source=new URL("./tournament-champion.ts",import.meta.url).href
    const loader=new URL("../../src/runtime/plan-oneshot/portfolio.ts",import.meta.url).href
    const childCode=`import {readFile} from 'node:fs/promises'; import {resolveChampionParent} from ${JSON.stringify(source)}; import {loadPortfolioWithValidation} from ${JSON.stringify(loader)}; const parent=await resolveChampionParent(JSON.parse(await readFile(process.argv[1], 'utf8'))); const {portfolio}=await loadPortfolioWithValidation(parent.path); console.log(JSON.stringify({parent,id:portfolio.portfolioId,author:portfolio.general.author}))`
    const result=await promisify(execFile)(process.execPath,["--import",import.meta.resolve("@gi-tcg/config/preload"),"--input-type=module","-e",childCode,configFile],{timeout:55000,windowsHide:true})
    expect(JSON.parse(result.stdout)).toEqual({parent:{path:d.path,id:b.id,evaluated:true},id:b.id,author:"candidate"})
  })
  it.each(["tie","regression","seat regression","confirmation tie"])("retains incumbent on %s",async(kind)=>{
    const {a,b,input}=await fixture(), parent=await resolveChampionParent(input)
    const runBatch=runner((r,i,seat) => {
      if (kind==="tie") return false
      if (kind==="regression") return r.role === "parent"
      if (r.stage==="Q") return r.role==="candidate"
      if (kind==="confirmation tie") return false
      return r.role==="parent" ? seat===1 && i===0 : seat===0 // net +2 but seat 1 regresses
    })
    const d=await chooseChampion({...input,parent,round:1,candidatePath:b.path},{runBatch})
    expect(d).toMatchObject({id:a.id,promoted:false,evaluated:true,championId:a.id})
    expect(runBatch).toHaveBeenCalledTimes(kind==="tie" || kind==="regression" ? 2 : 4)
  })
  it.each(["missing seat","duplicate seat","wrong seed","opponent mismatch","wrong derivation","bad version","engine error"])("bad parent Q does not initialize a champion: %s",async(kind)=>{
    const {input,a,b}=await fixture(),parent=await resolveChampionParent(input)
    const runBatch=runner(undefined,(_r,who,s)=>{
      if(kind==="engine error") throw new Error("engine failed")
      if(kind==="missing seat") s.perGame.pop()
      if(kind==="duplicate seat") s.perGame[1].planSide=s.perGame[0].planSide
      if(kind==="wrong seed") s.perGame[0].seed=999
      if(kind==="opponent mismatch" && who===1) s.perGame[1].winner=1-s.perGame[1].winner
      if(kind==="wrong derivation") s.perGame[0].derivedSeeds.rawSeed=999
      if(kind==="bad version") s.gameVersion="v4.1.0"
    })
    const d=await chooseChampion({...input,parent,round:1,candidatePath:b.path},{runBatch})
    expect(d).toMatchObject({championId:null,id:a.id,evaluated:false,promoted:false,gamesCharged:4,gamesStarted:null})
    expect(runBatch).toHaveBeenCalledTimes(1)
  })
  it("real plan:batch input loader accepts strict-IO champion configuration but not a mistyped opt-in",async()=>{
    const {input,b,root}=await fixture(),parent=await resolveChampionParent(input),runBatch=runner(()=>false)
    await chooseChampion({...input,parent,round:1,candidatePath:b.path},{runBatch})
    const {configPath,batch,opponentId,portfolioId} = runBatch.mock.calls[0]![0]
    // Loading inputs is the same pure preparation used by CLI main: no runPlanBatch or engine invocation.
    const opts = {configPath,force:false,allowOpponentMismatch:false}
    const loaded = await loadPlanBatchRunInputs(opts)
    expect(loaded.config.captureActionRpcStates).toBe(true)
    expect(loaded.portfolio?.portfolioId).toBe(portfolioId)
    expect(loaded.opponent.type === "plan" && loaded.opponent.portfolio?.portfolioId).toBe(opponentId)
    const bad=join(root,"bad-config.json"); await write(bad,{...batch,captureActionRpcStates:"yes"})
    await expect(loadPlanBatchRunInputs({...opts,configPath:bad})).rejects.toThrow(/captureActionRpcStates/)
  })
  it("expired before the first batch means no starts and no evaluated parent",async()=>{
    const {input,b}=await fixture(); input.config.timeoutMs=100
    const parent=await resolveChampionParent(input), runBatch=runner()
    const clock=vi.spyOn(Date,"now").mockReturnValueOnce(1000).mockReturnValue(1101)
    try {
      const d=await chooseChampion({...input,parent,candidatePath:b.path,round:1},{runBatch})
      expect(d).toMatchObject({evaluated:false,championId:null,gamesCharged:0,gamesStarted:0})
      expect(d.reason).toMatch(/deadline/); expect(runBatch).not.toHaveBeenCalled()
    } finally { clock.mockRestore() }
  })
  it("a missing settled round or store cannot silently install an arbitrary previous generation",async()=>{
    const {input,b}=await fixture(), parent=await resolveChampionParent(input)
    await chooseChampion({...input,parent,candidatePath:b.path,round:4},{runBatch:runner()})
    await rm(join(input.storeDir,"round-4"),{recursive:true})
    await expect(resolveChampionParent({...input,initialPortfolio:b.path})).rejects.toThrow(/missing decision/)
    await rm(input.storeDir,{recursive:true})
    await expect(resolveChampionParent({...input,initialPortfolio:b.path})).rejects.toThrow(/existing unit/)
  })
  it("shares budget across units, preserves charges on restart, fails closed on ambiguous attempts",async()=>{
    const {input,a,b,root}=await fixture(5),parent=await resolveChampionParent(input),runBatch=runner()
    const d=await chooseChampion({...input,parent,round:1,candidatePath:b.path},{runBatch})
    expect(d).toMatchObject({id:a.id,evaluated:true,gamesCharged:4,gamesStarted:4})
    expect(d.reason).toMatch(/budget/)
    const other={...input,storeDir:join(root,"other")}
    const second=await chooseChampion({...other,parent:await resolveChampionParent(other),round:1,candidatePath:b.path},{runBatch})
    expect(second).toMatchObject({evaluated:false,gamesCharged:0,gamesStarted:0})
    expect(runBatch).toHaveBeenCalledTimes(1)
    await mkdir(join(input.storeDir,"round-2"))
    await expect(resolveChampionParent(input)).rejects.toThrow(/unfinished/)
    await expect(chooseChampion({...input,parent,round:2,candidatePath:b.path},{runBatch})).rejects.toThrow(/unfinished/)
    expect(runBatch).toHaveBeenCalledTimes(1)
  })
  it("producer uses selected groups and reloads the historical champion as the actual reflect parent",async()=>{
    const {input,root,a,b} = await fixture(), loser = await tree(join(root,"loser"),"rejected")
    const model = {name:"offline",model:"mock",apiKeyEnv:"UNUSED",baseUrl:"http://unused.invalid"}
    const decks = [self,opp,"APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA","ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA"]
    const env = {label:"v4.0",gameVersion:"v4.0.0" as const,decks,deckSummaries:[]}
    const config: AuthorContext["config"] = {models:[model],environments:[env],rounds:6,gamesPerCell:1,gameArchive:{stateLogSample:0},seedBase:7,
      evidenceScope:"own-generations", evidenceGroupSelectMode:"deck_dedup_rotate", evidenceMaxGroups:3, championSelection:true, champion:input.config,
      outRoot:root, llmConcurrency:1, schedule:{selfCross:true}}
    const statePath = join(root,"state.json"), configPath = join(root,"unit-config.json")
    const dir = (di:number) => join(root,"portfolios",model.name,env.label,String(di))
    const ctx: AuthorContext = {config,resolved:{config,envs:[env]},configPath,giRoot:root,outRoot:root,benchmarkRoot:root,treeBenchRoot:root,statePath,
      state:await loadState(statePath,configPath),roundFilter:4,denseSubset:undefined}
    async function publish(src:string,dest:string,r:number) {
      const {portfolio:p} = await loadPortfolioWithValidation(src)
      await mkdir(dest,{recursive:true})
      const generalPlan=`general.r${r}.json`, planRef=`single.r${r}.json`
      const manifest={version:"PlanPortfolioV1",generalPlan,singles:[{opponentDeckCode:p.singles[0]!.opponentDeckCode,label:"route",planRef}]}
      await write(join(dest,generalPlan),p.general); await write(join(dest,planRef),p.singles[0]!.plan)
      await write(join(dest,"portfolio.json"),manifest); await write(join(dest,`portfolio.r${r}.json`),manifest)
    }
    // Only deck 0 has work left. Other deck units and all necessary battles have completed in this isolated schedule.
    for (const [di,deck] of decks.entries()) {
      const source = di===0 ? a : await tree(join(root,`ready-${di}`),"ready",deck)
      for (let r=3;r<=(di===0?3:6);r++) {
        await publish(source.path,dir(di),r); markDone(ctx.state,`evolve|offline|v4.0|${di}|r${r}`)
      }
    }
    for (const spec of enumerateSchedule({models:[model.name],envs:[{label:env.label,deckCount:4}],rounds:5,schedule:config.schedule})) markDone(ctx.state,battleKey(spec))
    const groups = decks.flatMap((_,d)=>[2,3].map(r=>({dir:join(root,`vs-${d}-r${r}`),opponentDeckIndex:d,opponentRound:r,gameCount:2,skipped:false})))
    const observations: {r:number;parent:string;path:string;sources:string[]}[]=[]
    const command = vi.fn(async (entry:string,args:string[]) => {
      expect(entry).toBe("run-plan-reflect")
      const flag = (name:string) => args[args.indexOf(`--${name}`)+1]!
      const r=Number(flag("round")), path=flag("portfolio"), d=flag("out")
      observations.push({r,path,parent:(await loadPortfolioWithValidation(path)).portfolio.portfolioId,sources:flag("run-dir").split(",").map(p=>basename(p))})
      await publish(r===4 ? b.path : loser.path,d,r)
      await write(join(d,"reflect.harness.json"),{terminatedBy:"final",planWritten:true,salvage:false})
      await write(join(d,"reflect.reflection.json"),{reviewCoverage:{status:"complete",complete:true}})
      return true
    })
    const runBatch=runner(r=>r.portfolioId===b.id)
    const deps={command,runBatch,injectEnv:()=>({}),evidence:async()=>({groups,totalGames:16})}
    for (const [n,group] of groups.entries()) {
      await mkdir(group.dir)
      await write(join(group.dir,"summary.json"), {games:2, perGame:[{seed:6000+2*n},{seed:6001+2*n}]})
    }
    // Even a group omitted by the display cap must not intersect a promotion pool.
    const summaryPath = join(groups[0]!.dir,"summary.json"), clean = await read(summaryPath)
    await write(summaryPath,{games:2, perGame:[{seed:101},{seed:6001}]})
    await expect(evolveProducer(ctx,deps)).rejects.toThrow(/collision/)
    expect(command).not.toHaveBeenCalled(); expect(runBatch).not.toHaveBeenCalled()
    await write(summaryPath,clean)
    for(const r of [4,5,6]) {
      if(r>4) ctx.state=await loadState(statePath,configPath)
      ctx.roundFilter=r
      await evolveProducer(ctx,deps)
      expect(ctx.state.failures).toEqual([])
      expect((await loadPortfolioWithValidation(join(dir(0),`portfolio.r${r}.json`))).portfolio.portfolioId).toBe(b.id)
    }
    expect(observations.map(o=>[o.r,o.parent,o.sources])).toEqual([
      [4,a.id,["vs-0-r3","vs-1-r3","vs-2-r3"]], [5,b.id,["vs-1-r3","vs-2-r3","vs-3-r3"]], [6,b.id,["vs-2-r3","vs-3-r3","vs-0-r3"]],
    ])
    expect(observations[2]!.path).toBe(join(dir(0),"champion-selection","objects",b.id,"portfolio.json"))
    expect(observations[2]!.parent).not.toBe(loser.id)
    expect(runBatch.mock.calls.map(([r])=>r.stage)).toEqual(["Q","Q","C","C","Q","Q","Q","Q"])
  })
  it("does not play an invalid tree or silently reset the champion",async()=>{
    const {input,b}=await fixture(),parent=await resolveChampionParent(input),runBatch=runner()
    const bad=await chooseChampion({...input,parent,round:1,failure:"validator failed",candidatePath:b.path},{runBatch})
    expect(bad).toMatchObject({evaluated:false,championId:null,reason:"validator failed",gamesCharged:0})
    const g=join(dirname(b.path),"single.json"), single=await read(g);single.author="edited";await write(g,single)
    const spoof=await chooseChampion({...input,parent,round:2,candidatePath:b.path},{runBatch})
    expect(spoof.reason).toMatch(/ID mismatch/);expect(runBatch).not.toHaveBeenCalled()
    await write(join(dirname(parent.path),"general.json"),single)
    await expect(resolveChampionParent(input)).rejects.toThrow()
  })
})
