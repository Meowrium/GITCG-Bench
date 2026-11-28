// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { ActionValidity, PbDiceRequirementType, createRpcRequest } from "@gi-tcg/typings"
import { describe, expect, it, vi } from "vitest"
import { candidateMatchesSpec, candidateTieBreakScore, type ActionMatchContext, type RpcAction } from "../action-match.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { PlanPlayerIO } from "../plan-player-io.js"
import { computePlanId } from "../validate.js"

const self = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const opponent = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const seed = 817
function plan(single: boolean, weighted = false): GamePlanV1 {
  const p: GamePlanV1 = {version:"GamePlanV1",planId:"",parentPlanId:null,author:"offline",createdAt:"2026-01-01T00:00:00Z",
    context:{deckCode:self,gameVersion:"v4.0.0",opponent:single ? {kind:"known_deck",deckCode:opponent} : {kind:"unknown_deck"}},
    predictions:{winRateEstimate:0.5,expectedRounds:6,confidence:0.5,keyThreats:[]},opening:{chooseActive:[],mulligan:[],reroll:[]},phases:[],
    rules:single ? [{priority:10,when:[],then:{action_case:"useSkill",skill_def_id:11032,...(weighted ? {scoreWeights:{damage:1,cost:-2}} : {})},reason:"opponent counter"}]
      : [{priority:20,when:[{field:"dice.total",op:">=",value:1}],then:{action_case:"elementalTuning"},reason:"resource"},
        {priority:90,when:[],then:{action_case:"declareEnd"},reason:"fallback"}],fallback:{policy:"conservative"}}
  p.planId = computePlanId(p)
  return p
}

function player(id: number, definitionId: number) {
  return {activeCharacterId:id,character:[{id,definitionId,defeated:false,health:10,maxHealth:10,energy:0,maxEnergy:2,aura:0,entity:[]}],
    dice:[8,8,8,8],handCard:[],summon:[],support:[],pileCard:[],declaredEnd:false}
}
function skill(defId: number, damage: number, cost: number, validity = ActionValidity.VALID): RpcAction {
  return {action:{$case:"useSkill",value:{skillDefinitionId:defId,targetIds:[21]}},
    validity,isFast:false,autoSelectedDice:[],requiredCost:[{type:PbDiceRequirementType.VOID,count:cost}],
    preview:[{mutation:{$case:"damage",value:{sourceId:11,sourceDefinitionId:1103,targetId:21,targetDefinitionId:1301,isSkillMainDamage:true,
      oldHealth:10,newHealth:10-damage,healKind:0,value:damage,damageType:0,oldAura:0,newAura:0,causeDefeated:false,reactionType:0}}}]}
}

export function registerP1ScoreCases() {
  describe("reflect-improvement P1: score weights and tournament forwarding",{timeout:60000},()=>{
    it("on the same seed and observation, scores only legal matches; layer rule counts stay unchanged",async()=>{
      const state = {roundNumber:2,currentTurn:0,player:[player(11,1103),player(21,1301)]}
      // Synthetic action RPC; no game, engine search, or hidden state provider.
      const actions = [skill(11032,5,3),skill(11032,3,1),skill(11032,9,0,ActionValidity.DISABLED),skill(11031,8,0)]
      const general = plan(false), before = plan(true), after = plan(true,true)
      const counts = (single:GamePlanV1) => ({general:general.rules.length,single:single.rules.length})
      expect([counts(before),counts(after)]).toEqual([{general:2,single:1},{general:2,single:1}])
      const data = getData("v4.0.0")
      const context: ActionMatchContext = {gameData:data,opponentCharacterIds:new Set([21]),opponentActiveId:21,defIdByEntityId:new Map([[11,1103],[21,1301]]),selfHandCardDefIds:new Map()}
      for (const [single,selected,scores] of [[before,0,[5,3,9,8]],[after,1,[-1,1,9,8]]] as const) {
        const spec = single.rules[0]!.then
        expect(actions.map(a=>candidateTieBreakScore(spec,a,context))).toEqual(scores)
        expect(actions.map(a=>a.validity===ActionValidity.VALID && candidateMatchesSpec(spec,a,context,new Map()))).toEqual([true,true,false,false])
        const io = new PlanPlayerIO({plan:general,side:0,single:{plan:single,label:"counter"},gameData:data,trace:{seed,planId:general.planId,parentPlanId:null,side:0,opponentPolicy:"baseline"}})
        io.notify({state:structuredClone(state)} as never)
        const result = await io.rpc(createRpcRequest("action",{action:structuredClone(actions)}))
        expect(result.response?.$case==="action" && result.response.value.chosenActionIndex).toBe(selected)
        const entry = io.getTraceFile().entries.find(e=>e.method==="action")!
        expect(entry.matchedRule).toMatchObject({layer:"single",layerLabel:"counter",priority:10})
        expect(entry.fallbackUsed).toBe(false)
        if (single===before) expect(entry.chosen?.scoreBreakdown).toBeUndefined()
        else expect(entry.chosen?.scoreBreakdown).toMatchObject({mode:"weighted",score:scores[selected]})
      }
    })
    it("rejects unsupported tournament combinations and omits all disabled keys",async()=>{
      const {reflectOptions} = await ops("tournament-reflect-options")
      expect(reflectOptions({digestMode:"uniform_all",reflectTwoStage:false},["v6.3.0"])).toEqual({})
      expect(reflectOptions({digestMode:"stratified_coherent"},["v4.0.0"])).toEqual({digestMode:"stratified_coherent",digestK:4,digestScope:"across_groups"})
      expect(reflectOptions({reflectTwoStage:true},["v4.0.0"])).toEqual({reflectTwoStage:true})
      for (const raw of [{digestK:2},{digestScope:"across_groups"},{digestMode:"stratified_coherent",digestK:5},
        {reflectTwoStage:true,reflectTurns:2},{reflectTwoStage:true,routeAudit:"on"},{digestMode:"stratified_coherent",evidence:"oracle"}]) {
        expect(()=>reflectOptions(raw,["v4.0.0"])).toThrow()
      }
      expect(()=>reflectOptions({reflectTwoStage:true},["v6.3.0"])).toThrow()
    })
    it("P1 round repair boundary: two-stage owns its corrections; digest-only keeps the P0 repair path",async()=>{
      const {runReflectRound} = await ops("tournament-reflect-round")
      const {resolveTournamentConfig} = await ops("tournament-config"), {resolvedSnapshotOf} = await ops("model-tournament")
      const root = await mkdtemp(join(tmpdir(),"reflect-p1-repair-"))
      try {
        const base = {models:[{name:"offline",model:"stub",baseUrl:"https://unused.invalid",apiKeyEnv:"UNUSED"}],
          environments:[{label:"v4.0",decks:[self],gameVersion:"v4.0.0"}],rounds:1,gamesPerCell:1,gameArchive:{stateLogSample:0},seedBase:seed,
          evidenceScope:"own-generations",schedule:{selfCross:false},outRoot:root}
        const snap = (options: Record<string,unknown>) => resolvedSnapshotOf(resolveTournamentConfig({...base,...options}),"fixture","frozen")
        const off = snap({})
        expect(snap({digestMode:"uniform_all",reflectTwoStage:false})).toEqual(off)
        expect(snap({digestMode:"stratified_coherent"})).toEqual({...off,digestMode:"stratified_coherent",digestK:4,digestScope:"across_groups"})
        expect(snap({reflectTwoStage:true})).toEqual({...off,reflectTwoStage:true})
        const manifest = {version:"PlanPortfolioV1",generalPlan:"general.json",singles:[]}
        const previous = join(root,"parent.json")
        await writeFile(previous,JSON.stringify(manifest)); await writeFile(join(root,"general.json"),JSON.stringify(plan(false)))
        for (const mode of ["two-stage","digest","two-stage-without-strict"] as const) {
          const twoStage = mode !== "digest", strict = mode !== "two-stage-without-strict"
          const options = {...(strict ? {reflectStrictValidation:true,reflectRepairOnce:true} : {}),
            ...(twoStage ? {reflectTwoStage:true} : {digestMode:"stratified_coherent"})}
          const {config} = resolveTournamentConfig({...base,...options})
          const unit = join(root,mode)
          await mkdir(unit)
          const reflect = vi.fn(async(_p:string,dir:string)=>{
            await mkdir(dir)
            const bad = plan(false)
            // Mimics a generated unsupported field: actual portfolio validator rejects it.
            bad.rules[0]!.when = [{field:"self.active.satiated",op:"==",value:false}]
            bad.planId = computePlanId(bad)
            await writeFile(join(dir,"general.json"),JSON.stringify(bad))
            await writeFile(join(dir,"portfolio.r1.json"),JSON.stringify(manifest))
            await writeFile(join(dir,"reflect.strict.json"),JSON.stringify({firstPass:false,repairCalls:0}))
            return strict // the unchecked variant fails in the generator itself, before assessment
          })
          const assess = vi.fn(async()=>{}), repair = vi.fn(async()=>false), runBatch = vi.fn(async()=>{throw Error("unexpected game")})
          await expect(runReflectRound({root:unit,round:1,previous,config,sources:[],deckCode:self},{reflect,repair,assess,runBatch})).rejects.toThrow(/no evaluated champion/)
          expect(reflect).toHaveBeenCalledTimes(1); expect(repair).toHaveBeenCalledTimes(twoStage ? 0 : 1)
          expect(assess).not.toHaveBeenCalled(); expect(runBatch).not.toHaveBeenCalled()
          const run = join(unit,"reflect-attempts/r1/run-1"), entries = await readdir(run)
          expect(JSON.parse(await readFile(join(run,"generation.json"),"utf8"))).toMatchObject({attemptLimit:1})
          expect(entries.filter(e=>e.startsWith("generation-dispatch-"))).toEqual(["generation-dispatch-1.json"])
          expect(entries.includes("repair-dispatch.json")).toBe(!twoStage)
          expect(await readdir(unit)).not.toContain("portfolio.r1.json")
        }
      } finally { await rm(root,{recursive:true,force:true}) }
    })
    it("forwards tournament P1 options to the real producer command and restricts evidence inputs even without P0",async()=>{
      const {evolveProducer,resolvedSnapshotOf} = await ops("model-tournament")
      const {resolveTournamentConfig} = await ops("tournament-config")
      const {loadState,markDone} = await ops("tournament-state")
      const {enumerateSchedule} = await ops("tournament-schedule"), {battleKey} = await ops("tournament-scheduler")
      const root = await mkdtemp(join(tmpdir(),"reflect-p1-forward-"))
      try {
        const mod = {name:"offline",model:"stub",baseUrl:"https://unused.invalid",apiKeyEnv:"UNUSED"}
        const env = {label:"v4.0",decks:[self],gameVersion:"v4.0.0",deckSummaries:[]}
        const resolved = resolveTournamentConfig({models:[mod],environments:[env],rounds:2,gamesPerCell:1,gameArchive:{stateLogSample:0},seedBase:seed,
          evidenceScope:"own-generations",schedule:{selfCross:false},outRoot:root,reflectTurns:3,digestMode:"stratified_coherent",digestK:2,digestScope:"per_group",reflectTwoStage:true})
        const {config} = resolved, configPath = join(root,"unit.json"), statePath = join(root,"state.json")
        const ctx = {config,resolved,configPath,giRoot:root,outRoot:root,benchmarkRoot:root,treeBenchRoot:root,statePath,state:await loadState(statePath,configPath),roundFilter:2}
        expect(resolvedSnapshotOf(resolved,configPath,"fixture")).toMatchObject({digestMode:"stratified_coherent",digestK:2,digestScope:"per_group",reflectTwoStage:true})
        const source = join(root,"portfolios",mod.name,env.label,"0"), group = join(root,"allowed-source")
        async function publish(dir:string,r:number) {
          await mkdir(dir,{recursive:true})
          const generalPlan=`general.r${r}.json`, manifest={version:"PlanPortfolioV1",generalPlan,singles:[]}
          await writeFile(join(dir,generalPlan),JSON.stringify(plan(false)))
          for (const key of ["portfolio.json",`portfolio.r${r}.json`]) await writeFile(join(dir,key),JSON.stringify(manifest))
        }
        await publish(source,1); markDone(ctx.state,"evolve|offline|v4.0|0|r1")
        for (const spec of enumerateSchedule({models:[mod.name],envs:[{label:env.label,deckCount:1}],rounds:2,roundFilter:1})) markDone(ctx.state,battleKey(spec))
        const evidence=vi.fn(async(_input:Record<string,unknown>)=>({groups:[{dir:group,opponentDeckIndex:0,opponentRound:1,gameCount:2,skipped:false}],totalGames:2}))
        const command=vi.fn(async(_entry:string,argv:string[])=>{
          const out=argv[argv.indexOf("--out")+1]!
          await publish(out,2)
          await writeFile(join(out,"reflect.harness.json"),JSON.stringify({terminatedBy:"final",planWritten:true,salvage:false}))
          await writeFile(join(out,"reflect.reflection.json"),JSON.stringify({reviewCoverage:{status:"complete",complete:true}}))
          return true
        })
        const deps = {command,evidence,injectEnv:()=>({}),runBatch:vi.fn(async()=>{throw Error("unexpected match")})}
        await expect(evolveProducer({...ctx,reflectTurnsRecovery:{rounds:[2],turns:2}},deps)).rejects.toThrow(/requires at least 3 turns/)
        expect(command).not.toHaveBeenCalled(); expect(evidence).not.toHaveBeenCalled()
        await evolveProducer(ctx,deps)
        expect(ctx.state.failures).toEqual([])
        expect(command).toHaveBeenCalledTimes(1); expect(deps.runBatch).not.toHaveBeenCalled()
        expect(evidence).toHaveBeenCalledWith(expect.objectContaining({regularTraceFiles:true,excludeFutureOpponents:true,allowedBatchDirs:expect.any(Set)}))
        const [entry,args] = command.mock.calls[0]!
        expect(entry).toBe("run-plan-reflect")
        // The author is the scheduled tournament identity (offline), not the API model (stub).
        // Round is the requested generation, not the evidence group's opponentRound (1).
        for (const [flag,value] of Object.entries({"evidence-owner-model":mod.name,"evidence-owner-deck-index":"0",round:"2",model:mod.model,"digest-mode":"stratified_coherent","digest-k":"2","digest-scope":"per_group","reflect-two-stage":"on",turns:"3","run-dir":group,evidence:"engine-only",portfolio:join(source,"portfolio.r1.json"),out:join(source,"reflect-attempts/r2/run-1/attempt-1")})) {
          expect(args.filter(x=>x===`--${flag}`)).toHaveLength(1)
          expect(args[args.indexOf(`--${flag}`)+1]).toBe(value)
        }
        expect(args).toContain("--patch"); expect(args).not.toContain("--route-audit")
      } finally { await rm(root,{recursive:true,force:true}) }
    })
  })
}

// The optional tournament tools are scripts, not part of the src package build.
const ops = (name:string) => import(/* @vite-ignore */ `../../../../scripts/ops/${name}.ts`)
