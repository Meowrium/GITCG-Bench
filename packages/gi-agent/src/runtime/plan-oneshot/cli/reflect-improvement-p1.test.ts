// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Piovium Labs

import { describe, it, expect } from "vitest"
import { lstat, mkdir, mkdtemp, readFile, writeFile, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { registerReflectCoherentCases } from "./reflect-coherent-cases.js"
import { registerP1CliCases } from "./reflect-p1-cli-cases.js"
import { registerP1ScoreCases } from "./reflect-p1-score-cases.js"
import { registerAttributionCases } from "./reflect-attribution-cases.js"
import { readP1Config, parseP1Flags } from "./reflect-p1-options.js"

describe("reflect-improvement P1", () => {
  registerReflectCoherentCases()
  registerP1CliCases()
  registerP1ScoreCases()
  registerAttributionCases()
  it("materializes only authorized regular own-side files; rejects links and contaminated identities", async () => {
    const script = "../../../../scripts/ops/tournament-evidence.ts"
    const {buildEvidenceGroups} = await import(/* @vite-ignore */ script)
    const root = await mkdtemp(join(tmpdir(),"reflect-public-view-"))
    const own = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB", opp = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
    const put = (name:string,value:unknown) => writeFile(name,JSON.stringify(value))
    const planId = "aa0000000001", manifestPath = join(root,"portfolio.json")
    await put(join(root,"general.json"),{version:"GamePlanV1",planId,parentPlanId:null,createdAt:"2026-01-01T00:00:00Z",author:"fixture",context:{deckCode:own,gameVersion:"v4.0.0",opponent:{kind:"unknown_deck"}},predictions:{winRateEstimate:0.5,expectedRounds:5,confidence:0.5,keyThreats:[]},opening:{chooseActive:[],mulligan:[],reroll:[]},phases:[],rules:[{priority:1,when:[],then:{action_case:"declareEnd"},reason:"fixture"}],fallback:{policy:"conservative"}})
    await put(manifestPath,{version:"PlanPortfolioV1",generalPlan:"general.json",singles:[]})
    const {portfolio} = await loadPortfolioWithValidation(manifestPath)
    const source = join(root,"battles","Y@r1__vs__X@r1","world","1-vs-0")
    const game = join(source,"game-0001"), traceName = "plan_trace.side1.json"
    await mkdir(game,{recursive:true})
    const row = {gameDir:"game-0001",seed:18,planSide:0,winner:0,rounds:5,coverage:1,ruleMatched:1,fallback:0,total:1}
    const summary = {planId,gameVersion:"v4.0.0",games:1,seedBase:18,wins:1,losses:0,draws:0,winRate:1,avgRounds:5,avgCoverage:1,fallbackRate:0,perRuleHits:{},perRuleThenMiss:{},perGame:[row]}
    await put(join(source,"summary.side1.json"),summary)
    const trace = {version:"PlanTraceV1",planId,portfolioId:portfolio.portfolioId,seed:18,side:0,deckCodes:[own,opp],gameVersion:"v4.0.0",entries:[]}
    await put(join(game,traceName),trace)
    await put(join(game,"game_state_log.json"),{private:"never materialize state log"})
    const view = async () => buildEvidenceGroups({outRoot:root,envLabel:"world",gameVersion:"v4.0.0",deckCodes:[own,opp],model:"X",holdIndex:0,round:2,manifestPath,regularTraceFiles:true,allowedBatchDirs:new Set([source]),excludeFutureOpponents:true,expectedSeeds:[18]})
    const first = (await view()).groups[0].dir, target = join(first,"game-18","plan_trace.json")
    expect((await lstat(target)).isSymbolicLink()).toBe(false)
    expect(JSON.parse(await readFile(target,"utf8"))).toEqual(trace)
    await expect(lstat(join(first,"game-18","game_state_log.json"))).rejects.toMatchObject({code:"ENOENT"})
    const second = (await view()).groups[0].dir
    expect(second).not.toBe(first)
    for (const bad of [{side:1},{seed:19},{planId:"unrelated"},{portfolioId:"unrelated"}]) {
      await put(join(game,traceName),{...trace,...bad})
      await expect(view()).rejects.toThrow(/trace identity/)
    }
    await put(join(game,traceName),trace)
    await symlink(game,join(source,"game-0002"),"junction")
    await put(join(source,"summary.side1.json"),{...summary,perGame:[{...row,gameDir:"game-0002"}]})
    await expect(view()).rejects.toThrow(/linked ancestor/)
    await put(join(source,"summary.side1.json"),{...summary,perGame:[{...row,gameDir:"../heldout"}]})
    await expect(view()).rejects.toThrow(/source game identity/)
    expect(JSON.parse(await readFile(target,"utf8"))).toEqual(trace)
  })
  it("explicit uniform/off does not add options to the tournament snapshot", () => {
    expect(readP1Config({digestMode:"uniform_all",reflectTwoStage:false})).toEqual({})
    expect(parseP1Flags([])).toEqual(parseP1Flags(["--digest-mode","uniform_all","--reflect-two-stage","off"]))
    expect(() => parseP1Flags(["--digest-mode","stratified_coherent","--digest-k","2","--digest-k","3"])).toThrow()
    expect(() => readP1Config({digestScope:"per_group"})).toThrow()
  })
})
