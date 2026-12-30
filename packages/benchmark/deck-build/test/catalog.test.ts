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
  formatCatalogForLlm,
  formatDeckSummary,
  loadVersionCardPool,
} from "../src/catalog"
import { loadOpponentPool, resolveTaskOpponents } from "../src/pools"
import { DeckBuildError, type BuildTask } from "../src/types"
import { decodeDeckSafe } from "../src/validator"

const SHUIBA_CODE = "A0BQ9CEPA1Bw9ZUPCWCw+MIPDIBg/cYQDCGQCskQDaEQC9EQDbEgDt0QD+EQD/IQD/AA"

describe("loadVersionCardPool", () => {
  it("loads v6.3.0 CHS pool offline with exact version filtering", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    expect(pool.version).toBe("v6.3.0")
    expect(pool.lang).toBe("CHS")
    expect(pool.textSource).toBe("offline-jsdoc-latest")
    expect(pool.characters.size).toBe(130)
    expect(pool.cards.size).toBe(424)

    // Includes v6.3.0 characters and GCG_TAG_NON_DISCOVERABLE deck-legal cards
    expect(pool.characters.has(1211)).toBe(true)
    expect(pool.cards.has(224011)).toBe(true)
    expect(pool.cards.has(330001)).toBe(true)

    // Excludes v6.4.0+ characters and cards
    expect(pool.characters.has(1117)).toBe(false)
    expect(pool.cards.has(211171)).toBe(false)
  })

  it("caches pools by version+lang and keeps EN catalog free of CHS descriptions", async () => {
    const chs1 = await loadVersionCardPool("v6.3.0", "CHS")
    const chs2 = await loadVersionCardPool("v6.3.0", "CHS")
    expect(chs1).toBe(chs2)

    const en = await loadVersionCardPool("v6.3.0", "EN")
    expect(en.characters.get(1211)?.name).toBe("Furina")
    expect(en.characters.get(1211)?.description).toBeUndefined()
    expect(en.cards.get(331101)?.description).toBeUndefined()
  })

  it("handles patch version v4.6.1 absent from deck.json allVersions", async () => {
    const pool = await loadVersionCardPool("v4.6.1", "CHS")
    expect(pool.version).toBe("v4.6.1")
    expect(pool.characters.size).toBeGreaterThan(50)
    expect(pool.characters.has(1101)).toBe(true)
    // Furina (1211) was released in v4.7.0, after v4.6.1
    expect(pool.characters.has(1211)).toBe(false)
  })
})

describe("catalog & deck formatting", () => {
  it("formats compact and minimal grouped catalogs and prunes irrelevant cards", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")

    const compact = formatCatalogForLlm(pool, { detail: "compact" })
    expect(compact).toContain("[Characters] (130)")
    expect(compact).toContain("[Talents]")
    expect(compact).toContain("[Resonance]")
    expect(compact).toContain("[Legends/Blessings]")
    expect(compact).toContain("[Equipment]")
    expect(compact).toContain("[Support]")
    expect(compact).toContain("[Event]")
    expect(compact).toContain("textSource=offline-jsdoc-latest")

    const minimal = formatCatalogForLlm(pool, {
      detail: "minimal",
      allowedCharacters: [2201, 1408, 2301],
      excludeIrrelevantCharacterCards: true,
    })
    expect(minimal).toContain("[Characters] (3)")
    expect(minimal).not.toContain("211011 |") // Ganyu talent pruned
    expect(minimal).not.toContain("331101 |") // Cryo resonance pruned
    expect(minimal).not.toContain("[Resonance]")
  })

  it("formats a concise deck summary", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const deck = decodeDeckSafe(SHUIBA_CODE)
    const summary = formatDeckSummary(deck, pool)
    expect(summary).toContain("Characters (3):")
    expect(summary).toContain("1408 |")
    expect(summary).toContain("Action Cards (30 total, 20 unique):")
    expect(summary).toContain("322005 x2 |")
  })
})

describe("opponent pool loaders", () => {
  it("loads and normalizes deck-analysis, gold-match, and summoners presets for v6.3.0", async () => {
    const da = await loadOpponentPool({ preset: "deck-analysis" }, "v6.3.0")
    expect(da.length).toBe(8)
    expect(da[0]?.name).toBe("水八")
    expect(da[0]?.code).toBe(SHUIBA_CODE)

    const gm = await loadOpponentPool({ preset: "gold-match", limit: 3 }, "v6.3.0")
    expect(gm.length).toBe(3)
    expect(gm[0]?.code.length).toBeGreaterThan(20)

    const sum = await loadOpponentPool({ preset: "summoners", limit: 2 }, "v6.3.0")
    expect(sum.length).toBe(2)
    expect(sum[0]?.metaNote).toContain("games=")
    expect(sum[0]?.metaNote).toContain("wr=")
  })

  it("throws DeckBuildError on preset version mismatch", async () => {
    await expect(
      loadOpponentPool({ preset: "deck-analysis" }, "v5.3.0"),
    ).rejects.toThrow(DeckBuildError)
  })

  it("resolves task opponents with maxOpponents cap", async () => {
    const task: BuildTask = {
      id: "opp-test",
      kind: "build",
      version: "v6.3.0",
      title: "opp",
      brief: "test",
      opponentPoolRef: { preset: "deck-analysis" },
    }
    const opps = await resolveTaskOpponents(task, "v6.3.0", 3)
    expect(opps.length).toBe(3)
  })
})
