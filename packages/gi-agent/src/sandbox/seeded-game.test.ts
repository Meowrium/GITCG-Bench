// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  RANDOM_SEED_DERIVE_VERSION,
  RANDOM_SEED_MAX,
  RANDOM_SEED_MIN,
  isLegalRandomSeed,
  type DeckConfig,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { createSeededInitialState, decksWithDerivation, seedDecks } from "./seeded-game.js"

const DECK = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const data = getData(CURRENT_VERSION)
const deck = DEFAULT_ASSETS_MANAGER.decode(DECK) as DeckConfig

/** 牌堆的实际 defId 顺序（洗牌 + legend 前置之后）。 */
function pileOrder(state: ReturnType<typeof createSeededInitialState>["initialState"], side: 0 | 1): number[] {
  return state.players[side].pile.map((e) => e.definition.id)
}

describe("seeded-game（真实引擎种子接线）", () => {
  it("把派生 dice 作为 GameConfig.randomSeed（不是 raw seed）", () => {
    const { initialState, derivation } = createSeededInitialState({
      data,
      decks: [deck, deck],
      rawSeed: 123,
    })
    expect(initialState.config.randomSeed).toBe(derivation.seeds.dice)
    expect(initialState.config.randomSeed).not.toBe(123)
    expect(isLegalRandomSeed(initialState.config.randomSeed)).toBe(true)
    expect(derivation.deriveVersion).toBe(RANDOM_SEED_DERIVE_VERSION)
    expect(derivation.seeds.shuffle[0]).toBeGreaterThanOrEqual(RANDOM_SEED_MIN)
    expect(derivation.seeds.shuffle[0]).toBeLessThanOrEqual(RANDOM_SEED_MAX)
  })

  it("同 raw seed ⇒ 同骰种子与同两副牌序（确定性回归）", () => {
    const a = createSeededInitialState({ data, decks: [deck, deck], rawSeed: 4242 })
    const b = createSeededInitialState({ data, decks: [deck, deck], rawSeed: 4242 })
    expect(a.derivation).toEqual(b.derivation)
    expect(a.initialState.config.randomSeed).toBe(b.initialState.config.randomSeed)
    expect(pileOrder(a.initialState, 0)).toEqual(pileOrder(b.initialState, 0))
    expect(pileOrder(a.initialState, 1)).toEqual(pileOrder(b.initialState, 1))
  })

  it("两副牌不共用洗牌种子 ⇒ 同一牌表产出两种牌序", () => {
    const { initialState, derivation } = createSeededInitialState({
      data,
      decks: [deck, deck],
      rawSeed: 7,
    })
    expect(derivation.seeds.shuffle[0]).not.toBe(derivation.seeds.shuffle[1])
    expect(pileOrder(initialState, 0)).not.toEqual(pileOrder(initialState, 1))
  })

  it("相邻 raw seed 不复用牌序（旧 seed+1/+2 缺陷的回归）", () => {
    for (let rawSeed = 1; rawSeed <= 25; rawSeed++) {
      const a = createSeededInitialState({ data, decks: [deck, deck], rawSeed })
      const b = createSeededInitialState({ data, decks: [deck, deck], rawSeed: rawSeed + 1 })
      // 局 i 的 player1 与局 i+1 的 player0 曾是同一 shuffleSeed ⇒ 同牌序
      expect(pileOrder(a.initialState, 1)).not.toEqual(pileOrder(b.initialState, 0))
      for (const side of [0, 1] as const) {
        expect(pileOrder(a.initialState, side)).not.toEqual(pileOrder(b.initialState, side))
      }
    }
  })

  it("不修改调用方传入的 deck 对象", () => {
    const original: DeckConfig = { characters: [...deck.characters], cards: [...deck.cards] }
    const { decks } = seedDecks(99, [original, original])
    expect(original.shuffleSeed).toBeUndefined()
    expect(decks[0].shuffleSeed).toBeGreaterThan(0)
    expect(decks[1].shuffleSeed).toBeGreaterThan(0)
    expect(decks[0]).not.toBe(original)
  })

  it("decksWithDerivation 与 seedDecks 使用同一组派生值", () => {
    const { derivation } = seedDecks(5150, [deck, deck])
    const decks = decksWithDerivation([deck, deck], derivation)
    expect(decks[0].shuffleSeed).toBe(derivation.seeds.shuffle[0])
    expect(decks[1].shuffleSeed).toBe(derivation.seeds.shuffle[1])
  })
})
