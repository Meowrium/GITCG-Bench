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
 * Seeded PRNG shared by agent-side stochastic consumers (policies, MCTS).
 *
 * `mulberry32` is a 32-bit-state integer PRNG. Same seed ⇒ same sequence on
 * every host (pure integer arithmetic, no `Math.random`). Callers that do not
 * pass a seed keep their legacy `Math.random` path and are explicitly
 * **non-reproducible** — the seeded contract only applies when a seed or RNG
 * is supplied (or a `deriveGameSeeds` manifest is passed down).
 */
export function mulberry32(seed: number): () => number {
  let a = seed | 0
  return function next(): number {
    a = (a + 0x6d2b79f5) | 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
