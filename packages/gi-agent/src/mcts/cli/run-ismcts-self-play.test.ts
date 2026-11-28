// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { describe, expect, test } from "vitest"
import { RANDOM_SEED_MAX, RANDOM_SEED_MIN } from "@gi-tcg/core"
import { deriveSelfPlaySeeds, shardTasks, type Matchup } from "./run-ismcts-self-play.js"

const LEGAL = (seed: number) => seed >= RANDOM_SEED_MIN && seed <= RANDOM_SEED_MAX

describe("deriveSelfPlaySeeds", () => {
  test("raw seed keeps the historical linear ladder", () => {
    const baseSeed = 20260203
    const matchupId = "pyroke-vs-cryohe"
    for (let g = 0; g < 10; g++) {
      const { rawSeed, gameId } = deriveSelfPlaySeeds(baseSeed, matchupId, g, 0)
      const expectedRaw = baseSeed + g * 101 + matchupId.length
      expect(rawSeed).toBe(expectedRaw)
      expect(gameId).toBe(`${matchupId}-${g + 1}-${expectedRaw}`)
    }
  })

  test("engine seeds are derived by domain and stay in the legal range", () => {
    const { derivation } = deriveSelfPlaySeeds(42, "match-x", 3, 0)
    const { dice, shuffle, search, policy } = derivation.seeds
    expect(derivation.deriveVersion).toBeGreaterThanOrEqual(1)
    for (const seed of [dice, ...shuffle, search, ...policy]) {
      expect(Number.isInteger(seed)).toBe(true)
      expect(LEGAL(seed)).toBe(true)
    }
    // 两副牌、骰流、搜索、策略五路互不相同
    expect(new Set([dice, ...shuffle, search, ...policy]).size).toBe(6)
  })

  test("different worker ids produce disjoint raw and shuffle seeds", () => {
    const rawSeeds = new Set<number>()
    const shuffleSeeds = new Set<number>()
    for (let w = 0; w < 8; w++) {
      for (let g = 0; g < 20; g++) {
        const { rawSeed, derivation } = deriveSelfPlaySeeds(42, "match-x", g, w)
        rawSeeds.add(rawSeed)
        shuffleSeeds.add(derivation.seeds.shuffle[0]!)
        shuffleSeeds.add(derivation.seeds.shuffle[1]!)
      }
    }
    expect(rawSeeds.size).toBe(8 * 20)
    // 160 局 × 2 副牌 = 320 个互不相同的牌序种子
    expect(shuffleSeeds.size).toBe(8 * 20 * 2)
  })

  test("gameId for worker > 0 carries the worker suffix", () => {
    const { gameId } = deriveSelfPlaySeeds(1, "m1", 0, 3)
    expect(gameId.endsWith("-w3")).toBe(true)
  })

  test("derivation is deterministic", () => {
    const a = deriveSelfPlaySeeds(123, "m", 5, 2)
    const b = deriveSelfPlaySeeds(123, "m", 5, 2)
    expect(a).toEqual(b)
  })
})

describe("shardTasks", () => {
  const matchups: Matchup[] = [
    { id: "a", deck0: "deckA0", deck1: "deckA1", games: 3 },
    { id: "b", deck0: "deckB0", deck1: "deckB1", games: 2 },
  ]

  test("preserves total game count across shards", () => {
    const shards = shardTasks(matchups, 2)
    const total = shards.reduce(
      (sum, s) => sum + s.reduce((mu, m) => mu + m.games, 0),
      0,
    )
    expect(total).toBe(3 + 2)
  })

  test("returns at most workerCount shards", () => {
    const shards = shardTasks(matchups, 4)
    expect(shards.length).toBeLessThanOrEqual(4)
  })

  test("filters out empty shards", () => {
    // Only 2 games for matchup b vs 8 workers → some workers get 0 work.
    const shards = shardTasks(
      [{ id: "tiny", deck0: "d0", deck1: "d1", games: 2 }],
      8,
    )
    expect(shards.every((s) => s.length > 0)).toBe(true)
  })

  test("workerCount = 1 returns the original matchup list", () => {
    const shards = shardTasks(matchups, 1)
    expect(shards.length).toBe(1)
    expect(shards[0]).toHaveLength(matchups.length)
    expect(shards[0]!.reduce((s, m) => s + m.games, 0)).toBe(5)
  })
})
