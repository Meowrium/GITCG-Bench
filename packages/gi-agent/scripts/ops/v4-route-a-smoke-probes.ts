// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Forced public fixtures for events the passive training roster need not produce. Not scored games. */
import assert from "node:assert/strict"
import { CURRENT_VERSION, exposeState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity, createRpcRequest, DiceType } from "@gi-tcg/typings"
import { actionPhaseState } from "../../src/runtime/plan-oneshot/engine-fixture.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { resolveHandPolicy } from "../../src/runtime/plan-oneshot/tactical-hand-policy.js"
import type { RpcAction } from "../../src/runtime/plan-oneshot/action-match.js"
import type { GamePlanV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PbViewState } from "../../src/runtime/plan-oneshot/fields.js"

export async function probeStage1(plan: GamePlanV2) {
  const data = getData(CURRENT_VERSION)
  const order = plan.onDefeatChooseActive!.map(r => r.targetDefId!)
  const state = exposeState(0, actionPhaseState({ myCharacters: order })) as PbViewState
  const me = state.player[0]!
  const dead = me.character[0]!, expected = me.character[1]!
  const afterDefeat = { ...state, roundNumber: 2, player: [{ ...me, character: me.character.map(c => c.id === dead.id ? { ...c, health: 0, defeated: true } : c) },state.player[1]!] }
  const io = new PlanPlayerIO({ side: 0, gameData: data, plan, turnSolver: TURN_SOLVER_DISABLED,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" } })
  io.notify({ state: afterDefeat } as never)
  const candidates = me.character.slice(1).map(c => c.id).reverse() // default first candidate would be wrong
  const response = await io.rpc(createRpcRequest("chooseActive", { candidateIds: candidates }))
  assert.ok(response.response?.$case === "chooseActive")
  assert.equal(response.response.value.activeCharacterId, expected.id)
  const entry = io.getTraceFile().entries.at(-1)!
  assert.equal(entry.defeatReplacement?.source, "onDefeatChooseActive"); assert.equal(entry.tacticalSolver, undefined)
  const card = plan.handPolicy!.protect![0]!.cardDefId
  const key = 711, other = 712
  const legal = { preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: true }
  const tune = (id: number): RpcAction => ({ ...legal, action: { $case:"elementalTuning",value:{ removedCardId:id,targetDice:DiceType.Pyro } } })
  const play: RpcAction = { ...legal, action: { $case:"playCard",value:{ cardId:key,cardDefinitionId:card,targetIds:[],willBeEffectless:false } } }
  const hand = (round: number) => resolveHandPolicy([{ global: plan.handPolicy, active: plan.intents!.find(i=>i.id === "pivot")!.handPolicy,
    ctx: { gameData:data, side:0, phaseId:null, actionsTakenThisTurn:0,state:{...state,roundNumber:round} } }], { selfHandCardDefIds: new Map([[key,card],[other,card+1]]) })
  const last = plan.handPolicy!.protect![0]!.lastRound!, deadline = plan.handPolicy!.latePlayMaxRound![0]!.round
  const values = { protected: !hand(last).allows(tune(key)), released: hand(last+1).allows(tune(key)), preferred: hand(last+1).compare(tune(key), tune(other))<0,
    canPlayAtDeadline: hand(deadline).allows(play), blockedAfterDeadline: !hand(deadline+1).allows(play) }
  for (const [k,v] of Object.entries(values)) assert.ok(v,k)
  return { kind:"forced-fixture-not-scored", sourcePlan:plan.planId, defeat:{ candidates, expected:expected.id, chosen:response.response.value.activeCharacterId, trace:entry }, hand:{card, last, deadline, ...values} }
}
