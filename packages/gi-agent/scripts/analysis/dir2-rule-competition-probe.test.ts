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

import { test, expect } from "vitest"
import { bucket, classify, cost, pareto, summarize } from "./dir2-rule-competition-probe.js"

test("first eligible option: distinct RPC indices, exact duplicate and miss", () => {
  expect(classify(2, [1])).toBe("competition")
  expect(classify(2, [2, 3])).toBe("competition")
  expect(classify(2, [2])).toBe("redundant")
  expect(classify(2, [])).toBe("thenMiss")
})
test("dice exclude energy and legend", () => {
  expect(
    cost([
      { type: 8, count: 3 },
      { type: 9, count: 2 },
      { type: 10, count: 1 },
    ]),
  ).toEqual({ dice: 3, energy: 2 })
})
test("Pareto comparison maximizes outcomes and minimizes separate costs", () => {
  const a = { damage: 3, effectiveDamage: 2, kills: 0, dice: 3, energy: 1, values: null }
  expect(pareto(a, a)).toBe("equal")
  expect(pareto(a, { ...a, energy: 2 })).toBe("up")
  expect(pareto(a, { ...a, kills: 1 })).toBe("down")
  expect(pareto(a, { ...a, damage: 4, dice: 4 })).toBe("trade")
})
test("Tier 0 and scripts never inflate ordinary same-table competition", () => {
  const g = { owner: 0, table: "global" } as const
  expect(bucket(g, g)).toBe("same")
  expect(bucket(g, { ...g, owner: 1 })).toBe("cross")
  expect(bucket(g, { ...g, table: "intent" })).toBe("cross")
  expect(bucket({ ...g, table: "reflex" }, g)).toBe("tier0")
  expect(bucket({ ...g, table: "script" }, g)).toBe("script")
})

test("deduplicate by decision and RPC index, not by rule or action category", () => {
  const rule = { owner: 0, table: "global", key: "g", indices: [0], option: 0 } as const
  const score = {
    kind: "useSkill",
    damage: 1,
    effectiveDamage: 1,
    kills: 0,
    dice: 1,
    energy: 0,
    values: null,
  } as const
  const stats = summarize([
    {
      tree: "tree",
      ref: "ref",
      seed: 1,
      side: 0,
      winner: null,
      rounds: 1,
      elapsedMs: 1,
      single: null,
      points: [
        {
          raw: 3,
          valid: 2,
          allowed: 2,
          chosen: 0,
          active: [null],
          phases: [null],
          upstream: { ...rule, indices: [0] },
          downstream: [
            { ...rule, key: "mixed", indices: [0, 1] },
            { ...rule, key: "other", indices: [1] },
            { ...rule, key: "same", indices: [0] },
            { ...rule, key: "miss", indices: [], option: -1 },
          ],
          scores: { 0: score, 1: { ...score, damage: 2, dice: 2 } },
        },
      ],
    },
  ])
  expect(stats.same.rules).toEqual({ competition: 2, mixedSameFirst: 1, redundant: 1, thenMiss: 1 })
  expect(stats.same.pairs).toBe(1)
  expect(stats.same.nonEndFirstTrade).toBe(1)
  expect(stats.same.matrix["useSkill → useSkill"]).toBe(1)
  expect(stats.tier0.points).toBe(0)
})
