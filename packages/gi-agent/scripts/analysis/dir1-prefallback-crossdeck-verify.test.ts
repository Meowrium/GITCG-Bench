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

import { expect, test } from 'vitest'
import { checkSeeds, load, stats, unique } from './dir1-prefallback-crossdeck-verify.js'

test('paired wins, exact two-sided tail and cluster resampling', () => {
  const rows = Array.from({ length: 11 }, (_, i) => ({ seed: i < 7 ? 1 : 2, a: i >= 7, b: i < 7 }))
  const s = stats(rows)
  expect(s).toMatchObject({ winsA: 4, winsB: 7, lw: 7, wl: 4, ci: [-100, 100] })
  expect(s.p).toBeCloseTo(0.548828125, 9)
  expect(s.delta).toBeCloseTo(300 / 11)
  expect(stats(rows.reverse())).toEqual(s)
  expect(stats([{ seed: 1, a: true, b: true }])).toMatchObject({ p: 1, ci: [0, 0] })
})
test('reject duplicates, P5 overlap and reserved pool collision without requesting H', () => {
  expect(() => unique(['a', 'a'])).toThrow()
  expect(() => unique(['b'], ['b'])).toThrow()
  expect(() => checkSeeds(Array(16).fill(81001))).toThrow()
  expect(() => checkSeeds(Array.from({ length: 16 }, (_, i) => 1700200001 + i))).toThrow(/collision/)
})
test('frozen portfolios route both Singles and isolate every layer and bundle', async () => {
  const trees = await load()
  expect(trees).toHaveLength(16)
  expect(trees.filter(t => t.meta.layerMode === 'General+Single')).toHaveLength(4)
  for (const { meta, opponents } of trees) {
    expect(meta.ids.default).not.toBe(meta.ids.pre)
    for (const l of meta.layers) expect(l.ids.default).not.toBe(l.ids.pre)
    if (meta.layers.length > 1) {
      expect(meta.ids.default).not.toBe(meta.layers[0].ids.default)
      expect(opponents.map(r => r.single?.label)).toEqual(['train-water', 'train-geo', undefined])
    }
  }
}, 30000)
