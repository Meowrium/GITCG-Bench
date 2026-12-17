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

import { describe, expect, it } from "vitest"
import getData from "@gi-tcg/data"
import { ActionValidity, createRpcRequest, PbDiceType as D } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import type { GamePlanV2 } from "./game-plan-v2.js"
import type { RpcAction } from "./action-match.js"

const LIU = 322012
const FOOD = 333002
const plan: GamePlanV2 = {
  version: "GamePlanV2", author: "fixture", planId: "leihe-v3", parentPlanId: null,
  createdAt: "2026-11-20T00:00:00Z",
  context: { deckCode: "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA", opponent: { kind: "unknown_deck" } },
  opening: { chooseActive: [{ characterDefId: 1407, reason: "common starter" }], mulligan: [], reroll: [] },
  predictions: { expectedRounds: 4, winRateEstimate: 0.5, confidence: 0.5, keyThreats: [] },
  phases: [], rules: [{ priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "terminal floor" }], fallback: { policy: "conservative" },
  intents: [
    { id: "open", entry_priority: 100, rules: [{ priority: 1, then: { action_case: "useSkill", skill_def_id: 14072 }, sets: ["open"], reason: "common Raiden skill" }],
      next: [{ to: "branch", priority: 1, condition: [{ field: "plan.flag.open", op: "==", value: true }] }] },
    { id: "branch", entry_priority: 10, rules: [
      { priority: 2, when: [{ field: "plan.flag.locked", op: "==", value: false }, { field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: LIU }, sets: ["locked"], reason: "Liu Su in hand" },
      { priority: 3, when: [{ field: "plan.flag.locked", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 14071 }, sets: ["locked", "rai"], reason: "Raiden normal attack" },
      { priority: 6, when: [
        { field: "plan.flag.rai", op: "==", value: true }, { field: "hand.hasCard.333002", op: "==", value: true }, { field: "self.active.defId", op: "==", value: 1407 },
        { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }, { field: "dice.total", op: ">=", value: 5 }, { field: "dice.electro+omni", op: ">=", value: 3 },
      ], then: { action_case: "playCard", card_def_id: FOOD, target: 1407 }, reason: "pay for food and burst" },
      { priority: 11, when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }, { field: "dice.total", op: ">=", value: 3 }, { field: "self.active.satied", op: "==", value: false }], then: { action_case: "elementalTuning", discard: { forbid_def_ids: [LIU, FOOD] } }, reason: "protect Liu Su and food" },
      { priority: 12, when: [{ field: "round", op: "==", value: 1 }, { field: "plan.flag.locked", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "round-one end" },
    ] },
  ],
}

const skill = (skillDefinitionId: number) => ({ $case: "useSkill", value: { skillDefinitionId, targetIds: [] } })
const play = (cardDefinitionId: number) => ({ $case: "playCard", value: { cardDefinitionId, cardId: cardDefinitionId + 1, targetIds: cardDefinitionId === FOOD ? [11] : [] } })
const tune = (defId: number) => ({ $case: "elementalTuning", value: { removedCardId: defId + 1, targetDice: D.ELECTRO } })
const end = { $case: "declareEnd", value: {} }
const okDice = [D.OMNI, D.ELECTRO, D.ELECTRO, D.HYDRO, D.HYDRO]
function player() {
  const io = new PlanPlayerIO({ side: 0, layered: true, evolutionV3: true, plan, gameData: getData("v6.3.0"), trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" } })
  return async (actions: { $case: string; value: object }[], hand: number[], dice = okDice, round = 1, energy = 2) => {
    const sides = [0, 1].map(side => ({ activeCharacterId: side * 10 + 11, character: [1407, 1107, 1104].map((definitionId, i) => ({ id: side * 10 + 11 + i, definitionId, defeated: false, health: 10, maxHealth: 10, energy, maxEnergy: 2, aura: 0, entity: [] })), dice: side ? [] : dice, handCard: side ? [] : hand.map(definitionId => ({ id: definitionId + 1, definitionId })), summon: [], support: [], pileCard: [], declaredEnd: false }))
    io.notify({ state: { roundNumber: round, currentTurn: 0, player: sides } } as never)
    const candidates = actions.map(action => ({ action, validity: ActionValidity.VALID, requiredCost: [], autoSelectedDice: [], preview: [], isFast: false }) as RpcAction)
    const response = await io.rpc(createRpcRequest("action", { action: candidates }))
    if (response.response?.$case !== "action") throw new Error("expected action")
    const trace = io.getTraceFile()
    const entry = trace.entries.filter(e => e.method === "action").at(-1)
    return { index: response.response.value.chosenActionIndex, hits: trace.summary.perRuleHits, matchedRule: entry?.matchedRule }
  }
}

describe("Lei-He conditional opening through PlanPlayerIO", () => {
  it.each([true, false])("chooses the same E then branches on Liu Su (present=%s)", async present => {
    const act = player()
    const hand = present ? [LIU] : []
    expect(await act([end, skill(14071), skill(14072)], hand)).toMatchObject({ index: 2, matchedRule: { scope: "global", priority: 1, layer: "general", intentId: "open" }, hits: { "general:intent:open:global:1": 1 } })
    const second = await act(present ? [end, skill(14071), play(LIU)] : [end, skill(14071)], hand)
    expect(second).toMatchObject({ index: present ? 2 : 1, matchedRule: { scope: "global", priority: present ? 2 : 3, layer: "general", intentId: "branch" }, hits: { [`general:intent:branch:global:${present ? 2 : 3}`]: 1 } })
  })

  it.each([
    [okDice, 2, true], [[D.ELECTRO, D.ELECTRO, D.OMNI, D.HYDRO], 2, false],
    [[D.ELECTRO, D.OMNI, D.HYDRO, D.HYDRO, D.HYDRO], 2, false], [okDice, 1, false],
  ] as const)("checks both dice gates and energy independently: %j, %i", async (dice, energy, allowed) => {
    const act = player()
    await act([skill(14072)], [FOOD])
    await act([skill(14071)], [FOOD])
    expect(await act([play(FOOD), end], [FOOD], [...dice], 1, energy)).toMatchObject({ index: allowed ? 0 : 1, hits: { [`general:intent:branch:global:${allowed ? 6 : 12}`]: 1 } })
  })

  it("protects both cards from tuning and distinguishes an early end from the terminal floor", async () => {
    const act = player()
    await act([skill(14072)], [])
    await act([skill(14071)], [])
    expect(await act([tune(LIU), tune(FOOD), tune(332004), end], [LIU, FOOD, 332004])).toMatchObject({ index: 2, hits: { "general:intent:branch:global:11": 1 } })
    expect(await act([tune(LIU), tune(FOOD), end], [LIU, FOOD])).toMatchObject({ index: 2, hits: { "general:intent:branch:global:12": 1 } })
    expect(await act([end], [], [], 2)).toMatchObject({ index: 0, hits: { "general:global:90": 1 } })
  })

  it("keeps the round-one early end distinct from the terminal floor", async () => {
    // 同一轮次（round=1）但路线锁 `locked` 尚未置位：提前结束的门不成立 ⇒ 只剩最后兜底
    const unlocked = await player()([end], [], [], 1)
    expect(unlocked).toMatchObject({ index: 0, matchedRule: { scope: "global", priority: 90, layer: "general" } })
    // 精确键面：只落兜底键，绝不落 R1 提前结束键（两条同形 declareEnd 可区分）
    expect(unlocked.hits).toEqual({ "general:global:90": 1 })
  })
})
