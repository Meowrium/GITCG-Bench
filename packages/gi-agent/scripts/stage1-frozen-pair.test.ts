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

import { describe,it,expect } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { resolve } from "node:path"
import { STAGE1_INVENTORY_ROOT as root, STAGE1_INVENTORY_SEEDS as inventory, STAGE1_RATING_SEEDS as rating, STAGE1_MOCK_SEEDS as mock, FROZEN_GAME_VERSION, assertFreshStage1Destination, verifyStage1Outcome,verifyStage1Trace } from "./stage1-frozen-pair.js"
import type { PlanTraceFile } from "../src/runtime/plan-oneshot/trace.js"
const seed = inventory[0]!, expected={seed,side:1 as const, generalId:"g",portfolioId:"p",routing:"single:train",executedLayer:"single",executedPlanId:"s",deckCodes:["opp","own"]}
const trace = {...expected, planId:"g",version:"PlanTraceV1",gameVersion:FROZEN_GAME_VERSION,derivedSeeds:deriveGameSeeds(seed),entries:[{notes:[]}],summary:{result:"win"}} as unknown as PlanTraceFile

describe("stage1 paired identity",()=>{
  it("uses disjoint inventories, ratings and mock seeds",()=>{expect(new Set([...inventory,...rating,...mock]).size).toBe(26)})
  it("accepts confirmed physical seat and both IDs",()=>expect(()=>verifyStage1Trace(trace,expected)).not.toThrow())
  it.each([['seed',123],['side',0],['routing','general-only'],['executedPlanId','g'],['portfolioId',undefined],['deckCodes',['own','opp']],['derivedSeeds',deriveGameSeeds(seed+1)]])("refuses wrong %s",(key,val)=>expect(()=>verifyStage1Trace({...trace,[key as string]:val},expected)).toThrow())
  it("rejects a false mirror that supplied only general",()=>expect(()=>verifyStage1Trace({...trace,routing:undefined,portfolioId:undefined}, {...expected,routing:"general-only"})).toThrow())
  it.each([['unfinished',null],['draw',1],['win',0],['loss',1]])("rejects inconsistent terminal %s/%s",(result,winner)=>expect(()=>verifyStage1Outcome({...trace,summary:{...trace.summary,result} as PlanTraceFile['summary']},winner as 0|1|null)).toThrow())
  it("accepts side1 win and confirmed draw only",()=>{verifyStage1Outcome(trace,1);verifyStage1Outcome({...trace,summary:{...trace.summary,result:"draw"}},null)})
  it.each([{tacticalSolver:{}},{fallbackPolicy:"exception_default"},{notes:["intent:exception: failed"]}])("rejects solver/exception traces", entry=>expect(()=>verifyStage1Outcome({...trace,entries:[entry as never]},1)).toThrow())
  it("rejects output outside new roots, wrong pool and a root as leaf",async()=>{
    await expect(assertFreshStage1Destination(resolve(root,"../older/leaf"),seed)).rejects.toThrow()
    await expect(assertFreshStage1Destination(resolve(root,"../stage1-frozen-paid-01/new"),seed)).rejects.toThrow()
    await expect(assertFreshStage1Destination(root,seed)).rejects.toThrow()
  })
})
