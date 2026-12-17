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

import { describe, it, expect } from "vitest"
import type { PlanTraceEntry } from "../src/runtime/plan-oneshot/trace.js"
import { observations } from "./stage1-frozen-inventory.js"
import { replacementSource, rerollGap } from "./stage1-frozen-supplement.js"
const e = (data: Partial<PlanTraceEntry>): PlanTraceEntry => ({ method:"action",round:1,seq:0, ...data } as PlanTraceEntry)
const obs = (entries:PlanTraceEntry[], set:number[]=[]) => observations(entries,0,0,new Set(set))

describe("descriptive opportunities",()=>{
  it("keeps unknown and zero apart",()=>{const row=obs([e({round:2})]);expect(row).toHaveProperty('endPreview');expect(row.endPreview).toBeUndefined();expect(row.midGeneral).toBeUndefined()})
  it("does not treat a post-roll skill's dice cost as a known intended plan",()=>{expect(rerollGap(["cryo","omni","electro"],[{type:1,count:3},{type:9,count:2}])).toMatchObject({elementalGap:1,totalGap:0,diceGap:1,energy:2});expect(rerollGap(["cryo"],undefined)).toBeNull()})
  it("spends a wildcard only once; energy and void do not add elemental demand",()=>{expect(rerollGap(["omni","pyro"],[{type:1,count:1},{type:4,count:1},{type:0,count:1},{type:9,count:2}])).toMatchObject({elementalGap:1,totalGap:1,diceGap:1});expect(rerollGap([], [{type:8,count:1}])).toBeNull()})
  it("requires three of one basic element, not just omni or a multicolor triplet",()=>{const row=(dice:string[])=>obs([e({method:"rerollDice",candidateCount:dice.length,decisionView:{dice} as never})]).reroll;expect(row(["omni","omni","omni"])).toBe(false);expect(row(["cryo","hydro","pyro"])).toBe(false);expect(row(["cryo","cryo","cryo"])).toBe(true);expect(row(["?90"])).toBeUndefined()})
  it("counts a replacement choice only after opening and only where candidates differ",()=>{const target=e({method:"chooseActive",round:3,candidateCount:2,fallbackPolicy:"first_candidate"});expect(obs([target]).replacement).toBe(true);expect(replacementSource(target)).toBe("first_candidate");expect(replacementSource({...target,matchedRule:{scope:"opening"} as never})).toBe("legacy_opening");expect(replacementSource({...target,candidateCount:1})).toBeNull();expect(replacementSource({...target,round:0})).toBeNull();expect(obs([{...target,round:0}])).not.toHaveProperty("replacement")})
  it("only records the actual discarded definition",()=>{const tune=e({chosen:{actionCase:"elementalTuning",discardDefId:1}});expect(obs([tune],[1]).tuning).toBe(true);expect(obs([tune],[2]).tuning).toBe(false);expect(obs([e({chosen:{actionCase:"elementalTuning"}})],[1]).tuning).toBeUndefined()})
  it("does not turn a missing next action into a stop; keeps generator types apart",()=>{const play=e({chosen:{actionCase:"playCard",cardDefId:330002}});expect(obs([play]).generatorStop).toBeUndefined();expect(obs([play,e({chosen:{actionCase:"declareEnd"}})]).generatorStop).toBe(true);expect(obs([play,e({round:2,chosen:{actionCase:"declareEnd"}})]).generatorStop).toBe(false);expect(obs([{...play,chosen:{actionCase:"playCard",cardDefId:331802}}])).not.toHaveProperty("generatorStop")})
  it("does not infer the general slot from a different routed layer",()=>{expect(obs([e({round:2,intent:{layer:"single:train",id:null} as never})]).midGeneral).toBeUndefined();expect(obs([e({round:2,intent:{layer:"general",id:null} as never})]).midGeneral).toBe(true)})
})
