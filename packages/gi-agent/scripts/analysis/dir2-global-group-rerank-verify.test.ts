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

import { expect, test } from "vitest"
import { resolve } from "node:path"
import getData from "@gi-tcg/data"
import { ActionValidity, createRpcRequest } from "@gi-tcg/typings"
import type { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import { cost, rank, mcnemar, paired, observe, prepare } from "./dir2-global-group-rerank-verify.js"

const a = { kind: "useSkill", kills: 0, damage: 3, dice: 3, energy: 2 }
const end = { ...a, kind: "declareEnd", kills: 10 }
test("declareEnd never enters or opens a group", () => {
  expect(rank("cross-class-lex", a, [end])).toBe(a)
  expect(rank("cross-class-lex", end, [a])).toBe(end)
})
test("class, kill, damage, dice, energy and stable order", () => {
  const card = { ...a, kind: "playCard", kills: 1, damage: 1 }
  const b = { ...a, energy: 0 }
  expect(rank("default", a, [card, b])).toBe(a)
  expect(rank("cross-class-lex", a, [card, b])).toBe(card)
  expect(rank("same-class-lex", a, [card, b])).toBe(b)
  expect(rank("same-class-damage-skill", a, [card, b])).toBe(a)
  expect(rank("same-class-damage-skill", card, [{ ...card, kills: 2 }])).toBe(card)
  const c = { ...a, dice: 2 }
  expect(rank("same-class-damage-skill", a, [c, { ...c }])).toBe(c)
  expect(rank("same-class-lex", b, [c, { ...a, damage: 4 }]).damage).toBe(4)
})
test("pure dice exclude legend and energy", () => {
  expect(cost([{type: 8, count: 3}, {type: 9, count: 2}, {type: 10, count: 1}])).toEqual({ dice: 3, energy: 2 })
})
test("raw seed clusters remain intact, exact McNemar is symmetric", () => {
  const rows = [1, 2, 3].flatMap(seed => [true, false].map(base => ({ seed, base, test: !base })))
  expect(paired(rows)).toMatchObject({ ci: [0, 0], p: 1, clusters: 3 })
  const sample = rows.slice(1)
  expect(paired(sample)).toEqual(paired([...sample].reverse()))
  expect(mcnemar(0, 0)).toBe(1)
  expect(mcnemar(1, 9)).toBeCloseTo(22 / 1024, 12)
  expect(mcnemar(9, 1)).toBe(mcnemar(1, 9))
})
test("actual RPC commits only the selected fallback option's flags and rule trace", async () => {
  const path = await prepare("output/dir2-global-group-rerank-20261224/test")
  const Player: typeof PlanPlayerIO = (await import(/* @vite-ignore */ resolve(path).replaceAll("\\", "/"))).PlanPlayerIO
  const io = new Player({ side: 0, gameData: getData("v4.0.0"),
    trace: { planId: "rerank", parentPlanId: null, side: 0, opponentPolicy: "test" },
    plan: { version: "GamePlanV1", planId: "rerank", parentPlanId: null, createdAt: "2026-12-24", author: "manual",
      context: { deckCode: "test", opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [], fallback: { policy: "conservative" },
      rules: [
        { priority: 1, reason: "first", then: { action_case: "useSkill", skill_def_id: 11031 }, sets: ["old"], setsTurn: ["oldTurn"] },
        { priority: 2, reason: "winner", then: { action_case: "playCard" }, sets: ["miss"], setsTurn: ["missTurn"],
          thenFallbacks: [{ then: { action_case: "useSkill", skill_def_id: 11032 }, sets: ["new"], setsTurn: ["newTurn"] }] },
      ] } })
  const stats = observe(io, "same-class-lex")
  io.notify({ state: { roundNumber: 1, currentTurn: 0, player: [11, 21].map(id => ({ activeCharacterId: id,
    character: [{id, definitionId: 1103, defeated: false, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, entity: []}],
    dice: [8,8,8], handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false })) } } as never)
  const response = await io.rpc(createRpcRequest("action", { action: [11031, 11032].map((skillDefinitionId, i) => ({
    action: { $case: "useSkill" as const, value: { skillDefinitionId, targetIds: [] } }, preview: [],
    requiredCost: [{type: 8, count: 3 - i}], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
  })) }))
  expect(response.response?.value).toMatchObject({ chosenActionIndex: 1 })
  expect(stats.changed).toBe(1)
  expect(io.getTraceFile().entries[0]).toMatchObject({ matchedRule: { priority: 2, reason: "winner" },
    flagsSet: ["game:new", "turn:newTurn"], thenChain: { optionIndex: 1 } })
  expect(Reflect.get(io, "gameFlags")).toEqual(new Set(["new"]))
  expect(Reflect.get(io, "turnFlags")).toEqual(new Set(["newTurn"]))
})
