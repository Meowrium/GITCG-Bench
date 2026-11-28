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

/**
 * Seeded game construction — the single place where a raw batch seed becomes
 * engine seeds.
 *
 * A raw seed is an identity, not an engine seed: the engine's `randomSeed` and
 * each deck's `shuffleSeed` are derived through independent domains (see
 * `@gi-tcg/core` `deriveGameSeeds`). The same `(rawSeed, deriveVersion)` pair
 * always yields the same manifest, so re-running a batch with the same config
 * reproduces the same dice stream and the same two deck orders.
 *
 * Two decks never share a shuffle seed: physical player 0 uses `shuffle[0]`,
 * player 1 uses `shuffle[1]`. This removes the old `seed + 1 / seed + 2`
 * pattern, in which game *i*'s player 1 and game *i + 1*'s player 0 received
 * the same seed and therefore the same deck order.
 */

import {
  Game,
  type CreateInitialStateConfig,
  type DeckConfig,
  type GameData,
  type GameSeedDerivation,
  type GameState,
} from "@gi-tcg/core"
import { deriveGameSeeds } from "@gi-tcg/core"

export interface SeededDecks {
  readonly decks: readonly [DeckConfig, DeckConfig]
  readonly derivation: GameSeedDerivation
}

/**
 * Attach an already-derived manifest to a pair of decks.
 *
 * `noShuffle` is preserved as-is; when it is set the engine ignores
 * `shuffleSeed` and the deck order stays the declared order.
 */
export function decksWithDerivation(
  decks: readonly [DeckConfig, DeckConfig],
  derivation: GameSeedDerivation,
): readonly [DeckConfig, DeckConfig] {
  return [
    { ...decks[0], shuffleSeed: derivation.seeds.shuffle[0] },
    { ...decks[1], shuffleSeed: derivation.seeds.shuffle[1] },
  ]
}

/**
 * Attach the two derived shuffle seeds to a pair of decks.
 */
export function seedDecks(
  rawSeed: number,
  decks: readonly [DeckConfig, DeckConfig],
): SeededDecks {
  const derivation = deriveGameSeeds(rawSeed)
  return {
    decks: decksWithDerivation(decks, derivation),
    derivation,
  }
}

export interface SeededInitialState {
  readonly initialState: GameState
  readonly derivation: GameSeedDerivation
}

/**
 * Create an initial state whose engine randomness is fully derived from one
 * raw seed. Used by the batch runner and by the ISMCTS self-play entry points.
 */
export function createSeededInitialState(options: {
  data: GameData
  decks: readonly [DeckConfig, DeckConfig]
  rawSeed: number
  /** Optional initial-state config passthrough (e.g. `versionBehavior`). */
  config?: Omit<CreateInitialStateConfig, "data" | "decks" | "randomSeed">
}): SeededInitialState {
  const { decks, derivation } = seedDecks(options.rawSeed, options.decks)
  const initialState = Game.createInitialState({
    ...(options.config ?? {}),
    data: options.data,
    decks,
    randomSeed: derivation.seeds.dice,
  })
  return { initialState, derivation }
}
