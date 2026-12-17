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
import { ActionValidity, DiceType } from "@gi-tcg/typings"
import type { RpcAction } from "./action-match.js"
import type { PublicActionRef } from "./tactical-public-engine.js"
import { proofRpcMatch } from "./tactical-proof-rpc.js"
import { resolveHandPolicy } from "./tactical-hand-policy.js"
import type { ActionMatchContext } from "./action-match.js"
import { actionPhaseState } from "./engine-fixture.js"
import { exposeState } from "@gi-tcg/core"

const ref: PublicActionRef = { index: 7, type: "playCard", definitionId: 332008, cardId: 11,
  fast: true, cost: [{ type: DiceType.Void, count: 2 }], autoSelectedDice: [DiceType.Cryo, DiceType.Pyro], targetIds: [19] }
const card = (cardId: number, targetIds: number[]) => ({ action: { $case: "playCard", value: { cardId, cardDefinitionId: 332008, targetIds } },
  isFast: true, validity: ActionValidity.VALID, requiredCost: ref.cost, autoSelectedDice: [DiceType.Pyro, DiceType.Cryo], preview: [] }) as unknown as RpcAction

describe("proof commit binding", () => {
  it("ignores stale slate index and payment order but requires the same card instance and targets", () => {
    expect(proofRpcMatch(card(11, [19]), ref)).toBe(true)
    expect(proofRpcMatch(card(17, [19]), ref)).toBe(false)
    expect(proofRpcMatch(card(11, [20]), ref)).toBe(false)
  })
  it("locks the required copy of a card, not every copy with its definition", () => {
    const match = { selfHandCardDefIds: new Map([[11, 332008], [12, 332008]]) } satisfies Pick<ActionMatchContext, "selfHandCardDefIds">
    const tune = (removedCardId: number) => ({ action: { $case: "elementalTuning", value: { removedCardId } } }) as RpcAction
    const locked = resolveHandPolicy([], match, [11])
    expect(locked.allows(tune(11))).toBe(false)
    expect(locked.allows(tune(12))).toBe(true)
    expect(resolveHandPolicy([], match).allows(tune(11))).toBe(true)
  })
  it("orders discards within the active scope across layers before global preferences", () => {
    const state = actionPhaseState({myCharacters:[1104],dice:0})
    const ctx = {side: 0 as const, state: exposeState(0, state), gameData: state.data, phaseId:null, actionsTakenThisTurn:1}
    const single = {ctx, active: {preferDiscard:[{cardDefId:101, priority:1}]}, global: {preferDiscard:[{cardDefId:103,priority:30}]}}
    const general = {ctx, active: {preferDiscard:[{cardDefId:102, priority:2}]}}
    const policy = resolveHandPolicy([single,general], {selfHandCardDefIds:new Map([[1,101],[2,102],[3,103]])})
    const tune = (removedCardId:number) => ({action:{$case:"elementalTuning",value:{removedCardId}}}) as RpcAction
    expect([3,1,2].sort((a,b) => policy.compare(tune(a),tune(b)))).toEqual([2,1,3])
  })
  it("cannot commit after speed, pricing, validity, or payment changed", () => {
    const live = card(11, [19])
    for (const patch of [{ isFast: false }, { requiredCost: [] }, { validity: ActionValidity.NO_DICE }, { autoSelectedDice: [] }]) {
      expect(proofRpcMatch({ ...live, ...patch }, ref)).toBe(false)
    }
  })
})
