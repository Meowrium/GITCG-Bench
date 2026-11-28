// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import fs from "node:fs"
import fsp from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { deriveGameSeeds } from "@gi-tcg/core"
import { createHash } from "node:crypto"
import { mkdir,mkdtemp,readFile,rm,writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename,dirname,join } from "node:path"
import { afterEach,describe,expect,it,vi } from "vitest"
import { computePlanId } from "../validate.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { loadReplayIndex, type ReplayManifestV1 } from "./replay-index.js"

const ops=(name:string)=>import(/* @vite-ignore */ `../../../../scripts/ops/${name}.ts`)
const deck="BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const frozenAt="2026-01-01T00:00:00Z",pool={poolId:"E2",pool:"evidence",deriveVersion:1,frozenAt},rating={...pool,pool:"rating",poolId:"V1"}
function pools(rawSeeds:number[]) {
  return {schema:'seed-pools/1',deriveVersion:1,frozenAt,pools:[{id:'V1',role:'rating',round:1},{id:'E2',role:'evidence',round:2}].map(p=>({...p,rawSeeds,derivedSeeds:rawSeeds.map(s=>deriveGameSeeds(s)),visibleArtifacts:[]})),rotation:[{round:2,evidencePoolId:'E2',ratingPoolId:'V1'}]}
}
const held=(root:string)=>join(root,"portfolios/offline/v4.0/0")
const put=(path:string,obj:unknown)=>writeFile(path,JSON.stringify(obj))
const get=async(path:string)=>JSON.parse(await readFile(path,"utf8"))
const digest=async(path:string)=>createHash("sha256").update(await readFile(path)).digest("hex")
function options(outRoot:string){return {models:[{name:"offline",model:"model-stub",baseUrl:"https://unused.invalid",apiKeyEnv:"UNUSED"}],environments:[{label:"v4.0",gameVersion:"v4.0.0",decks:[deck]}],rounds:2,gamesPerCell:1,evidenceScope:"own-generations",schedule:{selfCross:false},seedBase:17,gameArchive:{stateLogSample:0},outRoot}}
async function publish(root:string,r:number,author="offline"){
  await mkdir(root,{recursive:true});const generalPlan=`general.r${r}.json`
  const p:GamePlanV1={version:"GamePlanV1",planId:"",parentPlanId:null,author,createdAt:frozenAt,context:{gameVersion:"v4.0.0",deckCode:deck,opponent:{kind:"unknown_deck"}},
    predictions:{winRateEstimate:0.5,expectedRounds:7,confidence:0.5,keyThreats:[]},opening:{chooseActive:[],reroll:[],mulligan:[]},phases:[],
    rules:[{priority:1,when:[{field:"dice.total",op:">=",value:1}],then:{action_case:"elementalTuning"},reason:"resource"},{priority:9,when:[],then:{action_case:"declareEnd"},reason:"fallback"}],fallback:{policy:"conservative"}}
  p.planId=computePlanId(p)
  const m={version:"PlanPortfolioV1",generalPlan,singles:[]}
  await put(join(root,generalPlan),p);await put(join(root,"portfolio.json"),m);await put(join(root,`portfolio.r${r}.json`),m)
  return (await loadPortfolioWithValidation(join(root,"portfolio.json"))).portfolio
}
async function setup(root:string, author="offline"){
  const p=await publish(held(root),1,author),base=join(root,`battles/${author}@r1__vs__${author}@r0/v4.0/0-vs-0`)
  const seed=17,perGame=[{gameDir:"game-0001",seed,planSide:0,winner:0,rounds:2,total:1,fallback:0,seedPool:rating},{gameDir:"game-0002",seed:18,planSide:1,winner:0,rounds:2,total:1,fallback:0,seedPool:rating}]
  await mkdir(join(base,"game-0001"),{recursive:true})
  await put(join(base,"summary.json"),{gameVersion:"v4.0.0",planId:p.generalId,seeds:[17,18],seedBase:17,seedPool:rating,games:2,wins:1,losses:1,draws:0,avgRounds:2,avgCoverage:1,perRuleHits:{},perRuleThenMiss:{},perGame})
  await put(join(base,"game-0001/plan_trace.json"),{version:"PlanTraceV1",gameVersion:"v4.0.0",seed,seedPool:rating,side:0,deckCodes:[deck,deck],planId:p.generalId,portfolioId:p.portfolioId,routing:"general-only",entries:[]})
  // No game-2 trace: its seed/seat stays pinned, and the index must verify absence.
  return {base,parentPath:join(held(root),"portfolio.r1.json")}
}
async function built(root:string,author="offline"){
  const {base,parentPath}=await setup(root,author),{buildEvidenceGroups}=await ops("tournament-evidence"),allowedBatchDirs=new Set([base])
  const {groups}=await buildEvidenceGroups({outRoot:root,envLabel:"v4.0",gameVersion:"v4.0.0",deckCodes:[deck],model:author,holdIndex:0,round:2,manifestPath:parentPath,
    expectedSeedPool:pool,expectedSeeds:[17,18],allowedBatchDirs,scheduledBatchGames:new Map([[base,2]]),scheduledBatchSeeds:new Map([[base,[17,18]]]),excludeFutureOpponents:true,regularTraceFiles:true})
  return {outRoot:root,model:author,envLabel:"v4.0",round:2,deckIndex:0,deckCodes:[deck],pool,seeds:[17,18],groups,allowedBatchDirs,parentPath}
}
export function registerReplayAuthorityCases(){describe("scheduled replay authority",{timeout:60000},()=>{
  const roots:string[]=[];const fresh=async()=>{const r=await mkdtemp(join(tmpdir(),"replay-auth-"));roots.push(r);return r}
  afterEach(async()=>{for(const r of roots.splice(0))await rm(r,{recursive:true,force:true})})
  it("forwards independent P2 flags from real raw tournament config with fresh pins and stable history",async()=>{
    const root=await fresh();await setup(root)
    const {resolveTournamentConfig}=await ops("tournament-config"),{evolveProducer,resolvedSnapshotOf}=await ops("model-tournament")
    const {loadState,markDone}=await ops("tournament-state"),{enumerateSchedule}=await ops("tournament-schedule"),{battleKey}=await ops("tournament-scheduler")
    const raw=options(root),resolved=resolveTournamentConfig({...raw,replaySearch:true,seedPoolsFile:"frozen.json"}),{config}=resolved
    const shot=(r:unknown)=>resolvedSnapshotOf(r,"config","frozen")
    expect(shot(resolveTournamentConfig({...raw,replaySearch:false}))).toEqual(shot(resolveTournamentConfig(raw)))
    expect(shot(resolved)).toMatchObject({replaySearch:true,replaySearchScope:"same_model",maxUniqueGamesRead:4})
    for(const x of [{replayHistoryDir:"history"},{replayManifest:"external.json"},{replaySearch:true},{replaySearch:true,seedPoolsFile:"e",replaySearchScope:"all_models"},{replaySearch:true,replayManifest:"external.json",seedPoolsFile:"e"}]) expect(()=>resolveTournamentConfig({...raw,...x})).toThrow()
    const statePath=join(root,"state.json"),configPath=join(root,"unit.json"),state=await loadState(statePath,configPath)
    markDone(state,"evolve|offline|v4.0|0|r1");for(const s of enumerateSchedule({models:["offline"],envs:[{label:"v4.0",deckCount:1}],rounds:2,roundFilter:1}))markDone(state,battleKey(s))
    const ctx={resolved,config,statePath,configPath,state,giRoot:root,benchmarkRoot:root,treeBenchRoot:root,outRoot:root,roundFilter:2,seedPools:pools([17,18])}
    const command=vi.fn(async(entry:string,args:string[])=>{
      expect(entry).toBe("run-plan-reflect");const arg=(key:string)=>args[args.indexOf(`--${key}`)+1]!
      for(const [k,v] of Object.entries({"replay-search":"on","replay-search-scope":"same_model","max-unique-games-read":"4","evidence-owner-model":"offline","evidence-owner-deck-index":"0",round:"2"}))expect(arg(k)).toBe(v)
      expect(args).not.toContain("--reflect-two-stage");expect(args).not.toContain("--digest-mode")
      const m=await get(arg("replay-manifest")) as ReplayManifestV1
      expect(m).toMatchObject({version:"ReplayManifestV1",experiment:basename(root),ownerModel:"offline",ownerDeckIndex:0,targetRound:2,poolId:"E2",historyDir:join(root,"replay-history/offline/v4.0/0")})
      const [g]=m.groups;expect(m.groups).toHaveLength(1);expect(g.dir).toBe(arg("run-dir"))
      const index=await loadReplayIndex(arg("replay-manifest"),{ownerModel:"offline",ownerDeckIndex:0,targetRound:2,scope:"same_model",side:0,runDirs:[arg("run-dir")],portfolioId:g.portfolioId,ownDeckCode:deck})
      expect(index.ownerPortfolioId).toBe(g.portfolioId)
      for(const [k,n] of [["summary","summary.json"],["plan","plan.side0.json"],["portfolio","portfolio.side0.json"],["fingerprint","evidence.fingerprint.json"]] as const) expect(g.files[k]).toBe(await digest(join(g.dir,n)))
      expect(g.games).toEqual([{gameDir:"game-17",seed:17,planSide:0,traceSha256:await digest(join(g.dir,"game-17/plan_trace.json"))},{gameDir:"game-18",seed:18,planSide:1,traceSha256:null}])
      await publish(arg("out"),2)
      await put(join(arg("out"),"reflect.harness.json"),{terminatedBy:"final",planWritten:true,salvage:false});await put(join(arg("out"),"reflect.reflection.json"),{reviewCoverage:{status:"complete",complete:true}});return true
    })
    const forbid=vi.fn(async()=>{throw Error("unexpected engine")});const deps={command,injectEnv:()=>({}),runBatch:forbid}
    await expect(evolveProducer({...ctx,seedPools:undefined},deps)).rejects.toThrow(/frozen E pool/)
    await evolveProducer(ctx,deps)
    expect(ctx.state.failures).toEqual([]);expect(command).toHaveBeenCalledTimes(1);expect(forbid).not.toHaveBeenCalled()
  })
  it.each(['valid','batch-cap','root-H','last-row-H','derive-version','freeze-time','allocation-swap'] as const)('preselects both scheduled source roles and authorizes every V row before touching any game: %s',async variant=>{
    const root=await fresh(),{resolveTournamentConfig}=await ops('tournament-config'),{evolveProducer,battleBatchSeedsOf}=await ops('model-tournament')
    const {enumerateSchedule}=await ops('tournament-schedule'),{battleKey}=await ops('tournament-scheduler'),{markDone,loadState}=await ops('tournament-state')
    const cap=variant==='batch-cap',positive=variant==='valid'||cap
    const raw=options(root),models=['offline','rival'];const resolved=resolveTournamentConfig({...raw,models:models.map(name=>({...raw.models[0],name,apiKeyEnv:`UNUSED_${name.toUpperCase()}`})),replaySearch:true,seedPoolsFile:'frozen.json',evidenceMaxGroups:1,...(cap?{evidenceMaxGamesPerGroup:3}:{}),evidenceGroupSelectMode:'deck_dedup_rotate'})
    const specs=enumerateSchedule({models,envs:[{label:'v4.0',deckCount:1}],rounds:2,roundFilter:1,schedule:raw.schedule}),keys=specs.map(battleKey).sort()
    const seedPools=pools(Array.from({length:specs.length*2},(_,i)=>17+i)),statePath=join(root,'state.json'),configPath=join(root,'config.json'),state=await loadState(statePath,configPath)
    const parents=new Map<string,Awaited<ReturnType<typeof publish>>>()
    for(const author of models){const store=join(root,'portfolios',author,'v4.0','0');parents.set(author,await publish(store,1,author));markDone(state,`evolve|${author}|v4.0|0|r1`);if(author==='rival'){await publish(store,2,author);markDone(state,`evolve|${author}|v4.0|0|r2`)}}
    const selected:string[]=[],excluded:string[]=[],expectedSeeds:number[]=[],expectedSeats:number[]=[],gameFiles:string[]=[];const trap={...rating,pool:'heldout',poolId:'H1'}
    for(const spec of specs){
      const key=battleKey(spec);markDone(state,key)
      if(spec.planModel!=='offline'&&spec.oppModel!=='offline')continue
      const reverse=spec.planModel!=='offline',dir=join(root,'battles',`${spec.planModel}@r${spec.planRound}__vs__${spec.oppModel}@r${spec.oppRound}`,'v4.0','0-vs-0')
      const chosen=spec.oppRound===1&&(!cap||!reverse);(chosen?selected:excluded).push(dir)
      // A counterfeit allocation can be internally consistent at the source (root,
      // rows and traces) and still belong to a different completed cell of V1/E2.
      const twin=variant==='allocation-swap'&&spec.oppRound===1?specs.find((s:typeof spec)=>s.planModel===spec.oppModel&&s.oppModel===spec.planModel&&s.oppRound===1):null
      const {seeds,seedBase,seedPool}=battleBatchSeedsOf({seedPools,batchKey:twin?battleKey(twin):key,roundBatchKeys:keys,gamesPerCell:1,round:1}),parent=parents.get('offline')!
      const perGame=[]
      for(let i=0;i<seeds.length;i++){
        const gameDir=`game-${String(i+1).padStart(4,'0')}`,planSide=reverse?1-i:i,seed=seeds[i]
        if(chosen){expectedSeeds.push(seed);expectedSeats.push(planSide)}
        perGame.push({gameDir,seed,planSide,winner:0,rounds:2,total:1,fallback:0,seedPool:reverse && i===seeds.length-1?(variant==='last-row-H'?trap:variant==='freeze-time'?{...seedPool,frozenAt:'2026-01-01T00:00:01Z'}:seedPool):seedPool})
        await mkdir(join(dir,gameDir),{recursive:true});const trace=join(dir,gameDir,reverse?'plan_trace.side1.json':'plan_trace.json');gameFiles.push(trace)
        await put(trace,{version:'PlanTraceV1',gameVersion:'v4.0.0',planId:parent.generalId,portfolioId:parent.portfolioId,deckCodes:[deck,deck],side:planSide,seed,seedPool,routing:'general-only',entries:[]})
      }
      await put(join(dir,reverse?'summary.side1.json':'summary.json'),{gameVersion:'v4.0.0',planId:parent.generalId,seedBase,seeds,seedPool:reverse&&variant==='root-H'?trap:reverse&&variant==='derive-version'?{...seedPool,deriveVersion:2}:seedPool,games:2,wins:1,losses:1,draws:0,avgRounds:2,avgCoverage:1,perRuleHits:{},perRuleThenMiss:{},perGame})
    }
    expect(selected).toHaveLength(cap?1:2);expect(excluded).toHaveLength(cap?2:1)
    const ctx={resolved,config:resolved.config,statePath,configPath,state,giRoot:root,benchmarkRoot:root,treeBenchRoot:root,outRoot:root,roundFilter:2,seedPools}
    const command=vi.fn(async(entry:string,args:string[])=>{
      if(!positive)throw Error('unexpected dispatch')
      const value=(name:string)=>args[args.indexOf(name)+1]!
      expect(entry).toBe('run-plan-reflect');const manifest=await get(value('--replay-manifest')) as ReplayManifestV1
      expect(manifest.groups).toHaveLength(1);const g=manifest.groups[0]!
      expect(g).toMatchObject({opponentRound:1,opponentDeckIndex:0,dir:value('--run-dir')})
      const sum=await get(join(g.dir,'summary.json'));expect(sum).toMatchObject({games:cap?2:4,wins:cap?1:2,losses:cap?1:2,draws:0,seedPool:pool})
      expect(g.games.map(x=>[x.seed,x.planSide]).sort()).toEqual(expectedSeeds.map((s,i)=>[s,expectedSeats[i]]).sort())
      expect(new Set(sum.perGame.map((x:{source:{traceName:string}})=>x.source.traceName))).toEqual(new Set(cap?['plan_trace.json']:['plan_trace.json','plan_trace.side1.json']))
      await publish(value('--out'),2);await put(join(value('--out'),'reflect.harness.json'),{terminatedBy:'final',planWritten:true,salvage:false});await put(join(value('--out'),'reflect.reflection.json'),{reviewCoverage:{status:'complete',complete:true}});return true
    })
    // Observe actual Node I/O, not only the resulting manifest. Both operands of copy/link
    // and sync calls are counted, including failed path probes normally swallowed by exists().
    const events:{op:string;path:string}[]=[],normalize=(s:string)=>s.replaceAll('\\','/').toLowerCase();const normalizedRoot=normalize(root)+'/'
    const restorers:(()=>void)[]=[]
    for(const [api,names] of [[fsp,['access','lstat','stat','readFile','open','readdir','realpath','mkdir','mkdtemp','copyFile','cp','link','writeFile','appendFile','rename']], [fs,['existsSync','lstatSync','statSync','readFileSync','openSync','readdirSync','realpathSync','copyFileSync','linkSync','writeFileSync','createReadStream','createWriteStream']]] as const){
      for(const name of names){const obj=api as unknown as Record<string,(...args:unknown[])=>unknown>,fn=obj[name]!;if(typeof fn!=='function')continue
        const spy=vi.spyOn(obj,name).mockImplementation((...args)=>{for(const p of args.slice(0,/copy|rename|link|^cp$/.test(name)?2:1))if(typeof p==='string'&&normalize(p).startsWith(normalizedRoot))events.push({op:name,path:normalize(p)});return Reflect.apply(fn,api,args)});restorers.push(()=>spy.mockRestore())
      }
    }
    syncBuiltinESMExports()
    const noGames=vi.fn(async()=>{throw Error('unexpected real game')});const exit=vi.spyOn(process,'exit').mockImplementation((code)=>{throw Error(`producer refused (${code})`)})
    let rejected=false
    try{await evolveProducer(ctx,{command,runBatch:noGames,injectEnv:()=>({})})}catch(error){if(positive)throw error;rejected=true}finally{exit.mockRestore();for(const restore of restorers.reverse())restore();syncBuiltinESMExports()}
    expect(noGames).not.toHaveBeenCalled();const sourceGameOps=events.filter(e=>e.path.includes('/battles/')&&/\/game-\d+(?:\/|$)/.test(e.path));const groupWrites=events.filter(e=>/write|copy|mkdir|mkdtemp|rename|link/i.test(e.op)&&e.path.includes('/reflect-public-evidence/'))
    if(positive){
      expect(state.failures).toEqual([]);expect(command).toHaveBeenCalledTimes(1)
      for(const trace of gameFiles.filter(p=>selected.some(d=>p.startsWith(d))))expect(sourceGameOps.some(e=>e.path===normalize(trace))).toBe(true)
      for(const dir of excluded)expect(events.filter(e=>e.path===normalize(dir)||e.path.startsWith(normalize(dir)+'/'))).toEqual([])
      expect(groupWrites.some(e=>e.path.includes('/vs-0-r1/'))).toBe(true);expect(groupWrites.some(e=>e.path.includes('/vs-0-r0'))).toBe(false)
    }else{
      expect(rejected||state.failures.length>0).toBe(true);expect(command).not.toHaveBeenCalled()
      const inspected=variant==='allocation-swap'?'offline@r1__vs__rival@r1/v4.0/0-vs-0/summary.json':'rival@r1__vs__offline@r1/v4.0/0-vs-0/summary.side1.json'
      expect(events.some(e=>e.path.endsWith(inspected)&&/open|readfile/i.test(e.op))).toBe(true)
      expect(sourceGameOps).toEqual([]);expect(groupWrites).toEqual([])
      expect(events.filter(e=>e.path.includes('/replay-authority/')||e.path.includes('/replay-history/'))).toEqual([])
    }
  })
  it("rejects unscheduled cells, non-E seeds, modified trace and E row mismatches before issuing authority",async()=>{
    const root=await fresh(),i=await built(root),{issueReplayManifest}=await ops("tournament-replay-authority")
    const a=await issueReplayManifest(i),b=await issueReplayManifest(i);expect(a).not.toBe(b);expect((await get(a)).historyDir).toBe((await get(b)).historyDir)
    await expect(issueReplayManifest({...i,allowedBatchDirs:new Set()})).rejects.toThrow(/unscheduled/)
    await expect(issueReplayManifest({...i,seeds:[99]})).rejects.toThrow(/non-E/)
    const dir=i.groups[0].dir,sp=join(dir,"summary.json"),tp=join(dir,"game-17/plan_trace.json"),s=await get(sp),t=await get(tp)
    await put(tp,{...t,entries:[{seq:1,privateDatum:"cannot enter grant"}]});await expect(issueReplayManifest(i)).rejects.toThrow(/trace content/);await put(tp,t)
    await put(sp,{...s,perGame:s.perGame.map((r:object)=>({...r,winner:1}))});await expect(issueReplayManifest(i)).rejects.toThrow(/game row differs/)
  })
  it("merges only explicitly pinned external grants; a second author's bytes are never trusted by discovery",async()=>{
    const root=await fresh(),i=await built(root), externalRoot=await fresh(),j=await built(externalRoot,"other"),{issueReplayManifest}=await ops("tournament-replay-authority")
    const self=await get(await issueReplayManifest(i)),external=await get(await issueReplayManifest(j))
    const supplement=join(root,"operator.json");await put(supplement,{...self,groups:external.groups})
    const m=await get(await issueReplayManifest({...i,supplement}));expect(m.groups.map((g:object)=>g)).toEqual([...self.groups,...external.groups])
    await put(supplement,self);await expect(issueReplayManifest({...i,supplement})).rejects.toThrow(/foreign grant owner/)
    await put(supplement,{...self,groups:external.groups});await put(join(external.groups[0].dir,"game-17/plan_trace.json"),{})
    await expect(issueReplayManifest({...i,supplement})).rejects.toThrow(/foreign trace hash/)
    expect(dirname(supplement)).toBe(root)
  })
})}
