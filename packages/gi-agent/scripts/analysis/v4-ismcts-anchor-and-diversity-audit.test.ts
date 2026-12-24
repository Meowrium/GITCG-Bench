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

import { expect, it } from 'vitest'
import { clusters, compare, paired, ranks, reserve, wilson } from './v4-ismcts-anchor-and-diversity-audit.js'

it('uses midranks and tau-b, not arbitrary tie breaks', () => {
  const r = ranks([1, 1, 2], [3, 2, 1])
  expect(r.rho).toBeCloseTo(-Math.sqrt(3) / 2)
  expect(r.tau).toBeCloseTo(-2 / Math.sqrt(6))
  expect(r.reversalRate).toBe(1)
  expect(ranks([1, 1], [0, 1])).toMatchObject({ rho: null, tau: null, reversalRate: null })
})
it('bounds Wilson at the edges', () => {
  expect(wilson(0, 10)[0]).toBe(0)
  expect(wilson(10, 10)[1]).toBe(1)
  expect(wilson(5, 10)[0]).toBeCloseTo(0.236593, 5)
})
const games = (wins: number, seed = 1) =>
  [0, 1].map((planSide) => ({ seed, planSide, winner: planSide < wins ? planSide : null }))
it('requires exactly two distinct seats and counts draws as nonwins', () => {
  expect(clusters(games(1)).values).toEqual([0.5])
  expect(() => clusters(games(1).slice(1))).toThrow()
  expect(() => clusters([...games(1), ...games(1)])).toThrow()
})
it('keeps the same raw draws across dependent families', () => {
  expect(
    paired([
      { seeds: [1, 2], values: [1, -1] },
      { seeds: [1, 2], values: [-1, 1] },
    ]),
  ).toEqual({ pp: 0, ci: [0, 0], rawSeeds: 2 })
  expect(paired([{ seeds: [1, 2], values: [0, 1] }]).ci).toEqual([0, 100])
})
const rows = [2, 1, 0, 0].map((w, i) => ({
  planId: String(i),
  m: { a: games(w), b: games(2 - w), c: games(2 - w) },
}))
it('measures top-k regret against held-out top-k, including ties', () => {
  const r = compare(rows, ['a'], 'c')
  expect(r.top1.regret.pp).toBe(100)
  expect(r.top3!.regret.pp).toBeCloseTo(100 / 3)
  expect(r.wrong).toBe(true)
  expect(compare(rows, ['a', 'b'], 'c').ties).toBe(4)
  expect(compare(rows, ['b'], 'c').wrong).toBe(false)
})
it('rejects leakage and mismatched seeds', () => {
  expect(() => compare(rows, ['c'], 'c')).toThrow()
  expect(() => compare([...rows, { planId: 'x', m: { a: games(1), c: games(1, 2) } }], ['a'], 'c')).toThrow()
})
it('rejects duplicates and collisions with public evidence', () => {
  expect(() => reserve([94001, 94001])).toThrow()
  expect(() => reserve([1700200001])).toThrow()
  expect(() => reserve([94001])).not.toThrow()
})
