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

import { beforeAll, describe, expect, it } from "vitest"
import type { Deck } from "@gi-tcg/core"
import { loadVersionCardPool } from "../src/catalog"
import { evaluateDeckStatic } from "../src/eval-static"
import {
  DeckBuildError,
  type BuildTask,
  type OptimizeTask,
  type VersionCardPool,
} from "../src/types"
import {
  decodeDeckSafe,
  diffDecks,
  encodeDeckSafe,
  parseDeckOutput,
  validateDeckLegality,
  validateTaskConstraints,
} from "../src/validator"
import { getMaxDeckDataVersionIndex, parseVersion } from "../src/version"

// Verified v6.3.0 deck from packages/benchmark/deck-analysis/data/deck-list.json ("水八")
const SHUIBA_CODE = "A0BQ9CEPA1Bw9ZUPCWCw+MIPDIBg/cYQDCGQCskQDaEQC9EQDbEgDt0QD+EQD/IQD/AA"

let pool63: VersionCardPool
let shuibaDeck: Deck

beforeAll(async () => {
  pool63 = await loadVersionCardPool("v6.3.0", "CHS")
  shuibaDeck = decodeDeckSafe(SHUIBA_CODE)
})

function replaceCard(deck: Deck, removeIdx: number, addId: number): Deck {
  const cards = [...deck.cards]
  cards[removeIdx] = addId
  return { characters: [...deck.characters], cards }
}

describe("version helpers", () => {
  it("normalizes supported version strings", () => {
    expect(parseVersion("6.3")).toBe("v6.3.0")
    expect(parseVersion("v6.3")).toBe("v6.3.0")
    expect(parseVersion("6.3.0")).toBe("v6.3.0")
    expect(parseVersion("v6.3.0")).toBe("v6.3.0")
    expect(parseVersion("v4.6.1")).toBe("v4.6.1")
    expect(parseVersion("4.6.1")).toBe("v4.6.1")
  })

  it("throws DeckBuildError on invalid versions", () => {
    expect(() => parseVersion("invalid")).toThrow(DeckBuildError)
    expect(() => parseVersion("v99.0.0")).toThrow(DeckBuildError)
  })

  it("computes max deck.json index safely for patch and future versions", () => {
    const versions = ["v3.3.0", "v4.6.0", "v4.7.0", "v6.3.0", "v7.0.0"]
    expect(getMaxDeckDataVersionIndex(versions, "v4.6.1")).toBe(1)
    expect(getMaxDeckDataVersionIndex(versions, "v6.3.0")).toBe(3)
    expect(getMaxDeckDataVersionIndex(versions, "v3.3.0")).toBe(0)
  })
})

describe("deck code & JSON output parsing", () => {
  it("roundtrips real v6.3.0 deck code safely", () => {
    const encoded = encodeDeckSafe(shuibaDeck)
    const decoded = decodeDeckSafe(encoded)
    expect([...decoded.characters].sort((a, b) => a - b)).toEqual(
      [...shuibaDeck.characters].sort((a, b) => a - b),
    )
    expect([...decoded.cards].sort((a, b) => a - b)).toEqual(
      [...shuibaDeck.cards].sort((a, b) => a - b),
    )
  })

  it("throws DeckBuildError on malformed deck code", () => {
    expect(() => decodeDeckSafe("")).toThrow(DeckBuildError)
    expect(() => decodeDeckSafe("not-a-deck-code")).toThrow(DeckBuildError)
  })

  it("parses canonical { id, count, name? } JSON output", () => {
    const counts = new Map<number, number>()
    for (const id of shuibaDeck.cards) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    const raw = {
      characters: shuibaDeck.characters,
      cards: [...counts.entries()].map(([id, count]) => ({ id, count, name: `c${id}` })),
      rationale: "test rationale",
    }
    const parsed = parseDeckOutput(raw)
    expect(parsed.error).toBeUndefined()
    expect(parsed.output?.rationale).toBe("test rationale")
    expect(parsed.deck?.characters).toEqual(shuibaDeck.characters)
    expect(parsed.deck?.cards.length).toBe(30)
  })

  it("tolerates flat cards: number[] format", () => {
    const parsed = parseDeckOutput({
      characters: shuibaDeck.characters,
      cards: shuibaDeck.cards,
    })
    expect(parsed.error).toBeUndefined()
    expect(parsed.deck?.cards.length).toBe(30)
    expect(parsed.output?.cards.reduce((s, c) => s + c.count, 0)).toBe(30)
  })

  it("rejects malformed JSON shapes and invalid counts", () => {
    expect(parseDeckOutput(null).error).toBeDefined()
    expect(parseDeckOutput({ characters: [1101, "bad"], cards: [] }).error).toBeDefined()
    expect(
      parseDeckOutput({ characters: [1101, 1102, 1103], cards: [{ id: 322005, count: 0 }] }).error,
    ).toBeDefined()
    expect(
      parseDeckOutput({ characters: [1101, 1102, 1103], cards: [{ id: 322005, count: -1 }] }).error,
    ).toBeDefined()
    expect(
      parseDeckOutput({ characters: [1101, 1102, 1103], cards: [{ id: 322005, count: 1.5 }] }).error,
    ).toBeDefined()
    expect(
      parseDeckOutput({ characters: [1101, 1102, 1103], cards: [{ id: 322005, count: 1000 }] }).error,
    ).toBeDefined()
  })
})

describe("validateDeckLegality (all 7 rules)", () => {
  it("accepts a legal v6.3.0 deck with valid roundtrip", () => {
    const res = validateDeckLegality(shuibaDeck, pool63)
    expect(res.legal).toBe(true)
    expect(res.deckCodeRoundtripOk).toBe(true)
    expect(res.deckCode).toBeTruthy()
    expect(res.issues).toEqual([])
  })

  it("rejects wrong char count, duplicate chars, and out-of-version chars", () => {
    const badChars: Deck = {
      characters: [1101, 1101, 1117, 1102], // 4 chars, dup 1101, v6.4.0 char 1117
      cards: shuibaDeck.cards,
    }
    const codes = new Set(validateDeckLegality(badChars, pool63).issues.map((i) => i.code))
    expect(codes.has("CHAR_COUNT")).toBe(true)
    expect(codes.has("CHAR_DUPLICATE")).toBe(true)
    expect(codes.has("CHAR_NOT_IN_VERSION")).toBe(true)
  })

  it("rejects wrong card count and out-of-version cards", () => {
    const badCards: Deck = {
      characters: shuibaDeck.characters,
      cards: [...shuibaDeck.cards.slice(0, 28), 211171], // 29 cards + v6.4.0 card 211171
    }
    const codes = new Set(validateDeckLegality(badCards, pool63).issues.map((i) => i.code))
    expect(codes.has("CARD_COUNT")).toBe(true)
    expect(codes.has("CARD_NOT_IN_VERSION")).toBe(true)
  })

  it("enforces copy caps: max 2 normal, max 1 legend, max 1 blessing", () => {
    // 3 copies of normal card 322005 (already has 2 in shuiba)
    const threeNormal = replaceCard(shuibaDeck, 0, 322005)
    expect(
      validateDeckLegality(threeNormal, pool63).issues.some(
        (i) => i.code === "COPY_CAP_EXCEEDED" && i.cardId === 322005,
      ),
    ).toBe(true)

    // 2 copies of legend card 330001
    const twoLegend = replaceCard(replaceCard(shuibaDeck, 0, 330001), 1, 330001)
    expect(
      validateDeckLegality(twoLegend, pool63).issues.some(
        (i) => i.code === "COPY_CAP_EXCEEDED" && i.cardId === 330001,
      ),
    ).toBe(true)

    // 2 copies of a synthetic GCG_TAG_CARD_BLESSING card in cloned pool
    const syntheticPool: VersionCardPool = {
      ...pool63,
      cards: new Map(pool63.cards),
    }
    syntheticPool.cards.set(331004, {
      id: 331004,
      name: "BlessingTest",
      type: "GCG_CARD_ASSIST",
      tags: ["GCG_TAG_CARD_BLESSING", "GCG_TAG_NON_DISCOVERABLE"],
      relatedCharacterId: null,
      relatedCharacterTag: null,
    })
    const twoBlessing = replaceCard(replaceCard(shuibaDeck, 0, 331004), 1, 331004)
    expect(
      validateDeckLegality(twoBlessing, syntheticPool).issues.some(
        (i) => i.code === "COPY_CAP_EXCEEDED" && i.cardId === 331004,
      ),
    ).toBe(true)
  })

  it("allows GCG_TAG_NON_DISCOVERABLE talent when matching character is in deck", () => {
    // 224011 is a GCG_TAG_NON_DISCOVERABLE event talent for character 2401
    const nonDiscCard = pool63.cards.get(224011)
    expect(nonDiscCard?.tags.includes("GCG_TAG_NON_DISCOVERABLE")).toBe(true)
    const deckWith2401: Deck = {
      characters: [2401, 1408, 2201],
      cards: replaceCard(shuibaDeck, 0, 224011).cards,
    }
    const res = validateDeckLegality(deckWith2401, pool63)
    expect(res.legal).toBe(true)
  })

  it("rejects talent card when relatedCharacterId is missing", () => {
    // 211011 requires character 1101 (not in shuiba)
    const badTalent = replaceCard(shuibaDeck, 0, 211011)
    expect(
      validateDeckLegality(badTalent, pool63).issues.some(
        (i) => i.code === "TALENT_MISSING_CHAR" && i.cardId === 211011,
      ),
    ).toBe(true)
  })

  it("enforces >= 2 matching characters for resonance cards", () => {
    // 331101 requires >= 2 GCG_TAG_ELEMENT_CRYO characters
    const badRes = replaceCard(shuibaDeck, 0, 331101)
    expect(
      validateDeckLegality(badRes, pool63).issues.some(
        (i) => i.code === "RESONANCE_TAG_INSUFFICIENT" && i.cardId === 331101,
      ),
    ).toBe(true)

    const goodRes: Deck = {
      characters: [1101, 1102, 1408], // 2 cryo chars
      cards: badRes.cards,
    }
    expect(
      validateDeckLegality(goodRes, pool63).issues.some(
        (i) => i.code === "RESONANCE_TAG_INSUFFICIENT",
      ),
    ).toBe(false)
  })

  it("keeps mismatched weapon cards legal and reports them in static metrics", () => {
    // 311101 is catalyst (Yae 1408 uses catalyst); test on non-catalyst team [1101, 1102, 1103]
    const task: BuildTask = {
      id: "t-weapon",
      kind: "build",
      version: "v6.3.0",
      title: "weapon test",
      brief: "test",
    }
    const deck: Deck = {
      characters: [1101, 1102, 1103], // bow, bow, sword
      cards: replaceCard(shuibaDeck, 0, 311101).cards, // 1 catalyst weapon
    }
    const res = evaluateDeckStatic(deck, task, pool63)
    expect(res.legal).toBe(true)
    expect(res.metrics.unusableWeaponCount).toBe(1)
  })
})

describe("diffDecks, task constraints, and static metrics", () => {
  it("computes accurate diffs for no-op, character swaps, and card swaps", () => {
    const noOp = diffDecks(shuibaDeck, shuibaDeck)
    expect(noOp.isNoOp).toBe(true)
    expect(noOp.charactersChanged).toBe(0)
    expect(noOp.cardCopiesChanged).toBe(0)

    const mutated: Deck = {
      characters: [1211, shuibaDeck.characters[1]!, shuibaDeck.characters[2]!],
      cards: replaceCard(shuibaDeck, 0, 332001).cards, // replaces 312002 with +1 332001
    }
    const diff = diffDecks(shuibaDeck, mutated)
    expect(diff.isNoOp).toBe(false)
    expect(diff.charactersChanged).toBe(1)
    expect(diff.charactersAdded).toEqual([1211])
    expect(diff.cardCopiesChanged).toBe(1)
  })

  it("validates build constraints (required/banned chars, banned cards, required elements)", () => {
    const task: BuildTask = {
      id: "b1",
      kind: "build",
      version: "v6.3.0",
      title: "build test",
      brief: "test",
      requiredCharacters: [1211],
      bannedCharacters: [2301],
      bannedCards: [322001],
      requiredElements: ["cryo", "GCG_TAG_ELEMENT_HYDRO"],
    }
    const codes = new Set(validateTaskConstraints(shuibaDeck, task, pool63).map((i) => i.code))
    expect(codes.has("CONSTRAINT_REQUIRED_CHAR")).toBe(true)
    expect(codes.has("CONSTRAINT_BANNED_CHAR")).toBe(true)
    expect(codes.has("CONSTRAINT_BANNED_CARD")).toBe(true)
    expect(codes.has("CONSTRAINT_REQUIRED_ELEMENT")).toBe(true)
  })

  it("validates optimize constraints (lockCharacters default true & maxCardChanges)", () => {
    const task: OptimizeTask = {
      id: "o1",
      kind: "optimize",
      version: "v6.3.0",
      title: "opt test",
      brief: "test",
      seedDeckCode: SHUIBA_CODE,
      maxCardChanges: 1,
    }
    const violated: Deck = {
      characters: [1211, shuibaDeck.characters[1]!, shuibaDeck.characters[2]!],
      cards: replaceCard(replaceCard(shuibaDeck, 0, 332001), 1, 332002).cards,
    }
    const res = evaluateDeckStatic(violated, task, pool63, shuibaDeck)
    expect(res.constraintsSatisfied).toBe(false)
    const codes = new Set(res.issues.map((i) => i.code))
    expect(codes.has("CONSTRAINT_LOCKED_CHARS")).toBe(true)
    expect(codes.has("CONSTRAINT_MAX_CHANGES")).toBe(true)
    expect(res.diffFromSeed?.cardCopiesChanged).toBe(2)
  })

  it("computes consistent Tier 1 static metrics on 水八", () => {
    const task: BuildTask = {
      id: "m1",
      kind: "build",
      version: "v6.3.0",
      title: "metrics test",
      brief: "test",
    }
    const res = evaluateDeckStatic(shuibaDeck, task, pool63)
    expect(res.metrics.elementCounts).toEqual({ hydro: 1, electro: 1, pyro: 1 })
    expect(res.metrics.uniqueActionCards).toBe(20)
    expect(res.metrics.oneCopyCount).toBe(10)
    expect(res.metrics.twoCopyCount).toBe(10)
    expect(res.metrics.cardTypeCounts.arcaneLegend).toBe(1)
    expect(res.metrics.unusableWeaponCount).toBe(0)
    const totalCurve =
      res.metrics.costCurve.c0 +
      res.metrics.costCurve.c1 +
      res.metrics.costCurve.c2 +
      res.metrics.costCurve.c3Plus
    expect(totalCurve).toBeGreaterThan(0)
  })
})
