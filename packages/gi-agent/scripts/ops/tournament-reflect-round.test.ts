// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { mkdtemp, mkdir, readFile, writeFile, readdir } from "node:fs/promises"
import { deriveGameSeeds } from "@gi-tcg/core"
import { readChampionDecision, resolveChampionParent, type ChampionBatchRequest, type ChampionInput } from "./tournament-champion.js"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { describe, it, expect, vi } from "vitest"
import { runReflectRound } from "./tournament-reflect-round.js"
import { reflectOptions } from "./tournament-reflect-options.js"
import { repairPortfolioOnce } from "../../src/runtime/plan-oneshot/cli/reflect-strict-repair.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"

const deckCode = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const put = (p:string,v:unknown)=>writeFile(p,JSON.stringify(v))
const get = async(p:string)=>JSON.parse(await readFile(p,"utf8"))
async function pack(dir:string,round:number,bad=false,parent?:string) {
  await mkdir(dir,{recursive:true})
  const p:GamePlanV1 = {version:"GamePlanV1",planId:"",parentPlanId:parent ?? null,author:"fixture",createdAt:"2026-01-01T00:00:00Z",
    context:{deckCode,gameVersion:"v4.0.0",opponent:{kind:"unknown_deck"}},predictions:{winRateEstimate:0.5,expectedRounds:6,confidence:0.5,keyThreats:[]},
    opening:{chooseActive:[],mulligan:[],reroll:[]},phases:[],rules:[{priority:1,when:[{field:bad ? "self.active.satiated" : "self.active.satied",op:"==",value:false}],then:{action_case:"useSkill"},reason:"fixture"}],fallback:{policy:"conservative"}}
  p.planId = computePlanId(p)
  const generalPlan = `general.r${round}.json`
  await put(join(dir,generalPlan),p)
  const manifest = {version:"PlanPortfolioV1",generalPlan,singles:[]}
  await put(join(dir,"portfolio.json"),manifest)
  const path = join(dir,`portfolio.r${round}.json`)
  await put(path,manifest)
  return {path,planId:p.planId}
}

// Include empty directory names as well as file bytes, so an extra retry leaf is observable.
async function snapshot(root: string): Promise<Record<string, string | null>> {
  const entries: Record<string, string | null> = {}
  async function visit(rel: string) {
    for (const entry of await readdir(join(root, rel), {withFileTypes:true})) {
      const key = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) { entries[key] = null; await visit(key) }
      else entries[key] = (await readFile(join(root,key))).toString("base64")
    }
  }
  await visit("")
  return entries
}

// Establish an evaluated incumbent through the actual Q evidence reader. No engine invocation.
async function parentQDraw({batch, stage, role, portfolioId, opponentId}: ChampionBatchRequest) {
  expect([stage,role]).toEqual(["Q","parent"])
  await mkdir(batch.outDir)
  for (const side of [0,1] as const) {
    const {portfolio:p} = await loadPortfolioWithValidation(side === 0 ? batch.portfolio : batch.opponent.portfolio)
    expect(p.portfolioId).toBe(side === 0 ? portfolioId : opponentId)
    await put(join(batch.outDir,`plan.side${side}.json`),p.general)
    await put(join(batch.outDir,`portfolio.side${side}.json`),{...p.manifest,portfolioId:p.portfolioId,routing:"general-only",resolved:{generalId:p.generalId,singles:{}}})
    const perGame = batch.seeds.flatMap((seed,index)=>([0,1] as const).map(seat=>({seed,gameDir:`game-${2*index+seat+1}`,
      planSide:side === 0 ? seat : 1-seat,winner:null,rounds:12,derivedSeeds:deriveGameSeeds(seed),deriveVersion:deriveGameSeeds(seed).deriveVersion})))
    await put(join(batch.outDir,side === 0 ? "summary.json" : "summary.side1.json"), {games:batch.games,gameVersion:batch.gameVersion,
      seeds:batch.seeds,seatPairs:true,alternateFirstPlayer:true,deriveVersion:perGame[0]!.deriveVersion,planId:p.generalId,wins:0,losses:0,draws:batch.games,perGame})
  }
}

describe("reflect-improvement P0 candidate admission",{timeout:60000},()=>{
  it("refuses to redispatch when an older run-* attempt exists without a decision",async()=>{
    const root = await mkdtemp(join(tmpdir(),"reflect-p0-legacy-claim-"))
    const initial = await pack(root,0)
    const legacy = join(root,"reflect-attempts/r1/run-p6uYH2/attempt-1")
    await mkdir(legacy,{recursive:true})
    await writeFile(join(legacy,"reflect.requests.jsonl"),'{"request":1}\n')
    const before = await snapshot(root)
    const unused = vi.fn(async()=>{ throw new Error("retry must not dispatch") })
    const input = {root,round:1,previous:initial.path,config:{reflectStrictValidation:true,reflectRepairOnce:true},sources:[],deckCode}
    await expect(runReflectRound(input,{reflect:unused,repair:unused,assess:unused,runBatch:unused})).rejects.toThrow(/already claimed.*no automatic retry/)
    expect(unused).not.toHaveBeenCalled()
    expect(await snapshot(root)).toEqual(before)
  })

  it("a concurrent or resumed strict generation cannot replay an unresolved dispatch or change the evaluated champion",async()=>{
    const root = await mkdtemp(join(tmpdir(),"reflect-p0-durable-claim-"))
    const initial = await pack(root,0)
    const {portfolio:p} = await loadPortfolioWithValidation(initial.path)
    const champion: ChampionInput = {storeDir:join(root,"champion"),budgetDir:join(root,"budget"),giRoot:root,deckCode,
      initialPortfolio:initial.path, config:{quickSeeds:[123],confirmSeeds:[456],opponentPortfolio:initial.path,
        opponentPortfolioId:p.portfolioId,maxGames:8,timeoutMs:60000,seatPairs:true,alternateFirstPlayer:true}}
    const input = {root,round:1,previous:initial.path,config:{reflectStrictValidation:true,reflectRepairOnce:true},sources:[],deckCode,champion}
    const firstBatch = vi.fn(parentQDraw)
    const unused = vi.fn(async()=>{ throw new Error("unexpected dispatch") })
    await runReflectRound(input,{reflect:async(_parent,dir)=>{await pack(dir,1);return true},assess:async()=>{},repair:unused,runBatch:firstBatch})
    expect(firstBatch).toHaveBeenCalledTimes(1)
    const prior = await readChampionDecision(champion,1)
    expect(prior).toMatchObject({id:p.portfolioId,evaluated:true,championId:p.portfolioId,gamesStarted:2})
    const championBytes = await snapshot(join(root,"champion/objects"))
    const r2 = {...input,round:2,previous:join(root,"portfolio.r1.json")}
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const owner = vi.fn(async(parent:string)=>{
      entered.resolve()
      await release.promise
      expect(parent).toBe(prior!.path)
      return false // first child ultimately fails; no candidate exists to evaluate
    })
    const first = runReflectRound(r2,{reflect:owner,assess:unused,repair:unused,runBatch:unused})
    try {
      await Promise.race([entered.promise,first.then(()=>{throw new Error("owner never reached dispatch")})])
      expect(await get(join(root,"reflect-attempts/r2/run-1/generation-dispatch-1.json"))).toMatchObject({parentId:p.portfolioId})
      const before = await snapshot(root)
      const forbidden = vi.fn(async()=>{ throw new Error("second caller must never generate, repair, assess or play") })
      await expect(runReflectRound(structuredClone(r2),{reflect:forbidden,assess:forbidden,repair:forbidden,runBatch:forbidden})).rejects.toThrow(/already claimed.*no automatic retry/)
      expect(forbidden).not.toHaveBeenCalled(); expect(owner).toHaveBeenCalledTimes(1)
      expect(await readChampionDecision(champion,2)).toBeNull()
      const restored = await resolveChampionParent(champion)
      expect(restored).toEqual({path:prior!.path,id:p.portfolioId,evaluated:true})
      expect((await loadPortfolioWithValidation(restored.path)).portfolio.general).toEqual(p.general)
      expect(await snapshot(root)).toEqual(before)
      expect(before).not.toHaveProperty(["selected/r2"]); expect(before).not.toHaveProperty(["portfolio.r2.json"])
    } finally { release.resolve(); await first }
    expect(unused).not.toHaveBeenCalled()
    expect(await snapshot(join(root,"champion/objects"))).toEqual(championBytes)
    expect(await readChampionDecision(champion,1)).toEqual(prior)
    expect(await readChampionDecision(champion,2)).toMatchObject({id:p.portfolioId,evaluated:true,promoted:false,candidateId:null,gamesStarted:0,gamesCharged:0})
  })
  it("rejects incompatible switch combinations before generation",()=>{
    expect(reflectOptions({evidenceGroupSelectMode:"legacy",reflectMetrics:false},["v6.3.0"])).toEqual({})
    expect(()=>reflectOptions({championSelection:true},["v4.0.0"])).toThrow()
    expect(()=>reflectOptions({champion:{}},["v4.0.0"])).toThrow()
    expect(()=>reflectOptions({reflectStats:true},["v6.3.0"])).toThrow()
    expect(()=>reflectOptions({reflectRepairOnce:true},["v4.0.0"])).toThrow()
    expect(()=>reflectOptions({reflectMetrics:"on"},["v4.0.0"])).toThrow()
  })
  it.each([true,false])("validates actual portfolio after exactly one targeted repair (valid=%s)",async(success)=>{
    const root = await mkdtemp(join(tmpdir(),"reflect-p0-repair-"))
    const initial=await pack(root,0)
    const config = {reflectStrictValidation:true,reflectRepairOnce:true,reflectMetrics:true}
    const reflect = vi.fn(async(parent:string,dir:string)=>{
      expect(parent).toBe(initial.path)
      await pack(dir,1,true,initial.planId)
      await put(join(dir,"reflect.strict.json"),{firstPass:true,repairCalls:0})
      return true
    })
    const call = vi.fn(async()=>({content:JSON.stringify({choices:[success ? 0 : 999999]}),model:"fixture",usage:{prompt_tokens:6,completion_tokens:4}}))
    const repair = vi.fn(async(candidate:string,parent:string,dir:string,issuesFile:string)=>{
      const issues = await get(issuesFile)
      expect(issues.some((s:string)=>s.startsWith("general.rules[0].when[0].field"))).toBe(true)
      try {await repairPortfolioOnce({candidateManifest:candidate,parentManifest:parent,outDir:dir,round:1,model:"fixture",issues},call);return true} catch {return false}
    })
    const assess=vi.fn(async(dir:string,quality:string)=>{
      expect(dirname(dir)).toBe(quality)
      expect((await loadPortfolioWithValidation(join(dir,"portfolio.r1.json"))).portfolio.general.rules![0]!.when![0]!).toHaveProperty("field","self.active.satied")
    })
    const input = {root,round:1,previous:initial.path,config,sources:[],deckCode}
    const runBatch = vi.fn(async()=>{ throw new Error("unexpected game") })
    const ops = {reflect,repair,assess,runBatch}
    if (success) await runReflectRound(input,ops)
    else {
      await expect(runReflectRound(input,ops)).rejects.toThrow(/no evaluated champion/)
      const before = await snapshot(root)
      expect(before).toHaveProperty(["reflect-attempts/r1/run-1/repair-dispatch.json"])
      await expect(runReflectRound(input,ops)).rejects.toThrow(/already claimed.*no automatic retry/)
      expect(await snapshot(root)).toEqual(before)
    }
    expect(runBatch).not.toHaveBeenCalled()
    expect(reflect).toHaveBeenCalledTimes(1);expect(repair).toHaveBeenCalledTimes(1);expect(call).toHaveBeenCalledTimes(1)
    expect(assess).toHaveBeenCalledTimes(success?1:0)
    expect((await readdir(root)).includes("portfolio.r1.json")).toBe(success)
    const [dir]=await readdir(join(root,"reflect-attempts/r1"))
    const metrics=await get(join(root,"reflect-attempts/r1",dir!,"attempt-1/reflect-metrics.json"))
    expect(metrics).toMatchObject({firstPass:false,postArtifactRepair:{requests:1},championId:null,gamesStarted:0,improved:null})
  })
})
