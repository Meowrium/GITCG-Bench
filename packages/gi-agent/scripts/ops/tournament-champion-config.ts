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

import { deriveGameSeeds, derivedSeedEntries } from "@gi-tcg/core"

export interface ChampionConfig {
  quickSeeds: number[]
  confirmSeeds: number[]
  opponentPortfolio: string
  opponentPortfolioId: string
  seatPairs: true
  alternateFirstPlayer: true
  /** Lifetime limit shared across tournament units and process restarts. */
  maxGames: number
  /** One wall-clock deadline for the whole Q/C selection, not per batch. */
  timeoutMs: number
}

export const isId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{12}$/.test(v)
export const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
export function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`champion: ${message}`)
}
export const natural = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0

/** No implicit pool, opponent, seat, games or deadline. Other tournament pools can be audited here by raw seed. */
export function validateChampionConfig(raw: unknown, excludedSeeds: readonly number[] = []): ChampionConfig {
  requireThat(isRecord(raw), "champion config must be an object")
  const keys: (keyof ChampionConfig)[] = ["quickSeeds", "confirmSeeds", "opponentPortfolio", "opponentPortfolioId", "seatPairs", "alternateFirstPlayer", "maxGames", "timeoutMs"]
  for (const key of Object.keys(raw)) requireThat(keys.includes(key as keyof ChampionConfig), `unknown champion.${key}`)
  requireThat(raw.seatPairs === true && raw.alternateFirstPlayer === true, "seatPairs and alternateFirstPlayer must both be explicitly true")
  requireThat(typeof raw.opponentPortfolio === "string" && raw.opponentPortfolio.trim().length, "missing fixed opponentPortfolio")
  requireThat(isId(raw.opponentPortfolioId), "invalid opponentPortfolioId")
  requireThat(natural(raw.maxGames) && raw.maxGames > 0, "maxGames must be a positive safe integer")
  requireThat(natural(raw.timeoutMs) && raw.timeoutMs > 0 && raw.timeoutMs <= 2 ** 31 - 1, "invalid timeoutMs")
  const numbers = (seed: number) => [seed, ...derivedSeedEntries(deriveGameSeeds(seed)).map(e => e.value)]
  const used = new Set<number>(excludedSeeds.flatMap(numbers))
  function pool(value: unknown, key: string) {
    requireThat(Array.isArray(value) && value.length > 0 && [...value].every(Number.isSafeInteger), `${key} must be a nonempty raw seed list`)
    for (const seed of value as number[]) for (const n of numbers(seed)) {
      requireThat(!used.has(n), `${key}: raw or derived seed collision`)
      used.add(n)
    }
    return [...value] as number[]
  }
  return { quickSeeds: pool(raw.quickSeeds, "quickSeeds"), confirmSeeds: pool(raw.confirmSeeds, "confirmSeeds"),
    opponentPortfolio: raw.opponentPortfolio, opponentPortfolioId: raw.opponentPortfolioId,
    seatPairs: true, alternateFirstPlayer: true, maxGames: raw.maxGames, timeoutMs: raw.timeoutMs }
}
