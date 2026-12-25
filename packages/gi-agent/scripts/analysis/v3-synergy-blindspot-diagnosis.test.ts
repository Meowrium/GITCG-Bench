// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY, without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import { expect, test } from 'vitest'
import { correlate, guard, metrics, structure } from './v3-synergy-blindspot-diagnosis.js'

const base = { opening: { chooseActive: [{ characterDefId: 1405 }] }, rules: [], phases: [], intents: [] }
const skill = { action_case: 'useSkill', skill_def_id: 11042 }
const gate = (value: boolean) => ({ field: 'hand.hasCard.211041', op: '==', value })

test('accept only unique E3 values', () => {
  guard([1700400001, 1700400024])
  expect(() => guard([1700400001, 1700400001])).toThrow()
  expect(() => guard([0])).toThrow()
})

test('separate talent-only, absent talent, generic skill and fallback', () => {
  const s = structure({ ...base, rules: [
    { priority: 1, when: [gate(true)], then: skill },
    { priority: 2, when: [gate(false)], then: skill },
    { priority: 3, then: { action_case: 'useSkill', skill_type: 'elemental_skill' },
      thenFallbacks: [{ then: { action_case: 'useSkill', skill_def_id: 14053 } }] },
  ] })
  expect(s.e).toEqual(['global:2'])
  expect(s.gated).toEqual(['global:1'])
  expect(s.generic).toHaveLength(1)
  expect(s.beidou).toBe(true)
  expect(s.q).toEqual(['global:3f1'])
})

test('intent transition is not a switch and entry does not pin the active forever', () => {
  const s = structure({ ...base, intents: [{
    id: 'food_line', entry_when: [{ field: 'self.active.defId', op: '==', value: 1104 }],
    rules: [{ priority: 6, when: [{ field: 'self.active.defId', op: '==', value: 1402 }],
      then: { action_case: 'useSkill', skill_type: 'elemental_skill' } }],
    next: [{ to: 'talent_line', condition: [gate(true)] }],
  }] })
  expect(s.links).toHaveLength(1)
  expect(s.foodSwitch).toEqual([])
  expect(s.e).toEqual([])
})

test('cast rate uses games and mean round uses casts', () => {
  const row = { first: 1405, field: 2, plain: 1, e: 1, direct: 1, win: 1, ice: 1, physical: 2,
    sc: 1, q: [2, 5], overlap: 1, chain: 1, full: 1, b: 3, razor: 0, talent: false }
  const m = metrics([row, { ...row, q: [] }])
  expect(m.burst).toBe(0.5)
  expect(m.round).toBe(3.5)
  expect(m.threeQ).toBe(1)
  expect(metrics([{ ...row, q: [] }]).round).toBeNull()
  expect(metrics([]).field).toBeNull()
})

test('average ranks for ties and no correlation for constant data', () => {
  expect(correlate([1, 2, 2], [3, 2, 1]).rho).toBeCloseTo(-Math.sqrt(0.75))
  expect(correlate([1, 2, 3], [3, 2, 1]).r).toBeCloseTo(-1)
  expect(correlate([1, 1], [0, 1])).toEqual({ n: 2, r: null, rho: null })
})
