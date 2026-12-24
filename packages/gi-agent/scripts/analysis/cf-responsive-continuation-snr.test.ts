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

import { beforeAll, expect, test } from 'vitest'
import { exposeState, type GameState } from '@gi-tcg/core'
import { compare, guard, preflight, replay, sample, setup } from './cf-responsive-continuation-snr.js'

let s: Awaited<ReturnType<typeof setup>>
let game: Awaited<ReturnType<typeof replay>>
beforeAll(async () => {
  s = await setup('leilang-p1')
  game = await replay(s, s.ref.seeds[16], 0, true)
}, 180000)

test('only the E1 training partition passes, including official reservation checks', () => {
  expect(preflight()).toMatchObject({ configs: 3, collisions: 0 })
  expect(() => guard(s.group, -1)).toThrow()
  expect(() => guard(s.group, s.ref.seeds[0])).toThrow()
  guard(s.group, s.ref.seeds[16])
})

test('actual and three alternatives fork together and the frozen opponent plays non-end actions', async () => {
  const rows = await compare(s, game.points[0], null)
  expect(new Set(rows.map(x => x.start)).size).toBe(1)
  expect(new Set(rows.map(x => x.first)).size).toBe(4)
  expect(rows.every(x => x.responses > 0)).toBe(true)
  expect(rows[0]).toMatchObject({ win: game.win, rounds: game.rounds })
}, 240000)

test('B ignores hidden hand identities, hand/pile membership, dice and the live cursor through terminal play', async () => {
  const p = game.points[0]
  const [self, opp] = p.state.players
  const i = opp.pile.findIndex(c => c.definition.id !== opp.hands[0].definition.id)
  expect(i).toBeGreaterThanOrEqual(0)
  const swap = { ...opp, hands: opp.hands.map((c, j) => j ? c : { ...opp.pile[i], id: c.id }),
    pile: opp.pile.map((c, j) => j === i ? { ...opp.hands[0], id: c.id } : c), dice: [...opp.dice].reverse() }
  const state: GameState = { ...p.state, players: [{ ...self, pile: [...self.pile].reverse() }, swap], iterators: { ...p.state.iterators, random: 123 } }
  const altered = { ...p, state, pub: { ...p.pub, view: exposeState(0, state) } }
  const shuffled: GameState = { ...p.state, players: [self, { ...opp,
    hands: opp.hands.map((card, j) => ({ ...opp.hands[(j + 1) % opp.hands.length], id: card.id })) }] }
  const permuted = { ...p, state: shuffled, pub: { ...p.pub, view: exposeState(0, shuffled) } }
  expect(shuffled.players[1].hands.map(c => c.definition.id)).not.toEqual(opp.hands.map(c => c.definition.id))
  expect(swap.hands[0].definition.id).not.toBe(opp.hands[0].definition.id)
  const signature = (x: GameState) => [x.iterators, ...x.players.map(a => [a.dice, a.hands.map(c => c.definition.id), a.pile.map(c => c.definition.id)])]
  for (let k = 0; k < 8; k++) expect(signature(sample(altered.pub, k))).toEqual(signature(sample(p.pub, k)))
  expect(signature(sample(p.pub, 0))).not.toEqual(signature(sample(p.pub, 1)))
  const rows = await compare(s, p, 0)
  expect(await compare(s, permuted, 0)).toEqual(rows)
  expect(await compare(s, altered, 0)).toEqual(rows)
  expect(rows.every(x => x.responses > 0)).toBe(true)
}, 360000)
