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

import { expect, it } from "vitest"
import getData from "@gi-tcg/data"
import { ActionValidity } from "@gi-tcg/typings"
import { buildSkillTypeIndex, type RpcAction } from "../../src/runtime/plan-oneshot/action-match.js"
import { auditCapturedGame, bestMatch, cardCounts, loadDefinitions, runOneGame } from "./p5-tier0-ab-verify.js"

const data = getData("v4.0.0")

it("p1-leilang-d4__pub-a__71003__s1 B: axis_b closes axis_c_setup before seq=6", async () => {
  const { plans, opponents } = await loadDefinitions(data)
  const p = plans.find(p => p.key === "p1-leilang-d4")!
  const opponent = opponents.find(o => o.key === "pub-a")!
  const identity = {
    key: "p1-leilang-d4__pub-a__71003__s1", planKey: p.key, planPath: p.path,
    planId: p.variantB.planId, deckClass: p.deckClass, opponent: opponent.key, seed: 71003, side: 1 as const,
  }
  const run = await runOneGame(identity, "B", { key: p.key, deck: p.deck, plan: p.variantB }, opponent, data)
  expect(run.pairingFaults).toEqual([])
  expect(run.captured.find(c => c.entry.seq === 3)?.entry).toMatchObject({
    matchedRule: { intentId: "axis_b_setup", priority: 10 }, chosen: { cardDefId: 322001 }, flagsSet: ["game:axis_b"],
  })
  const atSix = (points: typeof run.captured) => auditCapturedGame(identity, p.variantB, points, run.outcome, data, cardCounts(opponent.deck))
    .find(e => e.seq === 6)!
  const event = atSix(run.captured)
  expect(event).toMatchObject({ activeIntent: "cryo_commit", s2Denominator: true })
  expect(event.readyIntentIds).not.toContain("axis_c_setup")
  expect(event.s2Confirmed.map(r => r.intentId)).not.toContain("axis_c_setup")
  // Positive control: the same legal card really is available without the write.
  const control = atSix(run.captured.map(c => c.entry.seq === 3 ? { ...c, entry: { ...c.entry, flagsSet: [] } } : c))
  expect(control.s2Confirmed).toContainEqual(expect.objectContaining({ intentId: "axis_c_setup", candidateAction: "playCard:332004" }))
}, 30000)

it("orders tuning matches by hand preference, score, then original RPC index", () => {
  const candidates = [1, 2, 3, 4].map((removedCardId): RpcAction => ({
    action: { $case: "elementalTuning", value: { removedCardId, targetDice: 3 } },
    preview: [], requiredCost: [], autoSelectedDice: [], isFast: true, validity: ActionValidity.VALID,
  }))
  const match = {
    opponentActiveId: undefined,
    gameData: data, opponentCharacterIds: new Set<number>(), defIdByEntityId: new Map<number, number>(),
    selfHandCardDefIds: new Map([[1, 11], [2, 22], [3, 33], [4, 33]]),
  }
  const pick = (policy?: Parameters<typeof bestMatch>[5]) => bestMatch(candidates,
    { action_case: "elementalTuning", discard: { prefer: [33, 22] } }, match, buildSkillTypeIndex(data), {} as never, policy, null)?.index
  expect(pick()).toBe(2)
  expect(pick({ preferDiscard: [{ cardDefId: 11 }] })).toBe(0)
  expect(pick({ protect: [{ cardDefId: 33 }] })).toBe(1)
})
