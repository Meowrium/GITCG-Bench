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

import { describe, it, expect, vi } from "vitest"
import { PbDiceType } from "@gi-tcg/typings"
import type { RpcAction } from "./action-match.js"
import { diceOutcomes, evaluateCardGuard, spendsGeneratedDie, type ShadowConsumption } from "./tactical-card-guard.js"

const base = { cardDefId: 330002, teamTerminal: false, retainsTurn: true, storage: false, nodesLeft: 63 }
describe("public outcome enumeration", () => {
  it("covers exactly the legal 21 unordered pairs, without sampling", () => {
    const pairs = diceOutcomes(330002)
    expect(new Set(pairs.map(p => p.join(","))).size).toBe(21)
    expect(pairs.every(([x,y]) => x >= 1 && x < y && y <= 7)).toBe(true)
    expect(diceOutcomes(331401)).toEqual([[PbDiceType.ELECTRO]])
  })
  it.each(["spend", "stop", "unknown", "mixed"] as const)("aggregates %s", async kind => {
    const probe = vi.fn(async (added: readonly PbDiceType[]): Promise<ShadowConsumption> => kind === "mixed" ? (added.includes(PbDiceType.ELECTRO) ? "spend" : "stop") : kind)
    const decision = await evaluateCardGuard({ ...base, probe })
    expect(probe).toHaveBeenCalledTimes(21)
    expect(decision.decision).toBe(kind === "spend" ? "allow" : kind === "stop" ? "block" : "abstain")
  })
  it("never infers forced waste under storage, intervening choices or a partial budget", async () => {
    for (const extra of [{ storage: true }, { retainsTurn: false }, { nodesLeft: 20 }]) {
      expect((await evaluateCardGuard({ ...base, ...extra, probe: async () => "stop" })).decision).toBe("abstain")
    }
  })
  it("requires team terminal proof for a delayed card", async () => {
    for (const teamTerminal of [false,true]) {
      expect((await evaluateCardGuard({ ...base, teamTerminal, cardDefId: 331802, probe: async () => { throw Error("not a generator") } })).decision).toBe(teamTerminal ? "block" : "abstain")
    }
  })
  it("attributes only net payment requiring a new face or copy", () => {
    const attack = { action: { $case: "useSkill" } } as RpcAction
    expect(spendsGeneratedDie(attack, [1], [1,2])).toBe(false)
    expect(spendsGeneratedDie(attack, [1,1], [1,2])).toBe(true)
    expect(spendsGeneratedDie({ action: { $case:"elementalTuning" } } as RpcAction, [1], [])).toBe(false)
  })
})
