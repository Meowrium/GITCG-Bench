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
import { checkSeeds, classify, diff, first } from "./me2-first-divergence-audit.js"

const base = {
  seq: 1,
  round: 1,
  method: "chooseActive",
  action: "switchActive:1402",
  response: "1402",
  ruleKey: "general:opening:0",
  activeIntent: null,
}
it.each(["chooseActive", "switchHands", "rerollDice"])(
  "compares actual %s replies before action",
  (method) => {
    const p = { ...base, method }
    expect(first([p, base], [{ ...p, response: "other" }, base])?.h.method).toBe(method)
  },
)
it("ignores rule changes until a different action or payment", () => {
  const p = { ...base, method: "action", seq: 5 }
  expect(
    first(
      [base, p],
      [
        { ...base, ruleKey: "other" },
        { ...p, response: "new payment" },
      ],
    )?.h.seq,
  ).toBe(5)
  expect(first([base], [base])).toBeNull()
})
it("separates opening, fallback and tuning", () => {
  const p = { ...base, method: "action", action: "elementalTuning:123" }
  expect(classify(base, p)).toBe("首发")
  expect(classify(p, p)).toBe("调和")
  expect(classify(p, { ...p, ruleKey: "fallback" })).toBe("兜底")
})
it("counts global and intent rules separately", () => {
  const rule = { priority: 1, when: [], then: { kills: true } }
  const t = {
    opening: { reroll: [] },
    rules: [rule],
    intents: [{ id: "guard", rules: [rule] }],
    phases: [],
    fallback: {},
  }
  const d = diff(t, { ...t, intents: [], opening: { reroll: [1] } })
  expect(d.h.local).toBe(1)
  expect(d.m.global).toBe(1)
  expect(d.openingChanged).toEqual(["reroll"])
  expect(d.removedOrChanged).toEqual(["intent:guard:global:1"])
})
it("rejects foreign tags, out of range seeds and duplicate reservations", () => {
  const s = 1700400001
  expect(() => checkSeeds([s, s + 1], "E3", "evidence")).not.toThrow()
  expect(() => checkSeeds([s], "H", "heldout")).toThrow()
  expect(() => checkSeeds([s - 1], "E3", "evidence")).toThrow()
  expect(() => checkSeeds([s, s], "E3", "evidence")).toThrow()
})
