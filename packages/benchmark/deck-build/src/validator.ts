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

import { staticDecode, staticEncode } from "@gi-tcg/assets-manager"
import type { Deck } from "@gi-tcg/core"
import {
  DeckBuildError,
  type DeckBuildTask,
  type DeckDiff,
  type DeckOutputJson,
  type ValidationIssue,
  type VersionCardPool,
} from "./types"

const SINGLETON_TAGS = ["GCG_TAG_LEGEND", "GCG_TAG_CARD_BLESSING"] as const
const MAX_EXPANDED_CARDS = 200

/**
 * Decode a deck share code safely using staticDecode, throwing DeckBuildError on malformed input.
 */
export function decodeDeckSafe(code: string): Deck {
  const trimmed = typeof code === "string" ? code.trim() : ""
  if (!trimmed) {
    throw new DeckBuildError("Deck code is empty")
  }
  try {
    const decoded = staticDecode(trimmed)
    if (!Array.isArray(decoded.characters) || !Array.isArray(decoded.cards)) {
      throw new Error("Decoded deck has invalid shape")
    }
    return {
      characters: [...decoded.characters],
      cards: [...decoded.cards],
    }
  } catch (err) {
    if (err instanceof DeckBuildError) throw err
    const detail = err instanceof Error ? err.message : String(err)
    throw new DeckBuildError(`Failed to decode deck code "${trimmed}": ${detail}`)
  }
}

/**
 * Encode a deck into a share code safely using staticEncode, throwing DeckBuildError on failure.
 */
export function encodeDeckSafe(deck: Deck): string {
  try {
    return staticEncode(deck)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new DeckBuildError(`Failed to encode deck code: ${detail}`)
  }
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

/**
 * Parse and validate an unknown JSON value into canonical DeckOutputJson and expanded Deck.
 * Accepts canonical `{ characters, cards: [{ id, count, name? }], rationale? }`
 * and also tolerates flat `cards: number[]`.
 */
export function parseDeckOutput(
  raw: unknown,
): { output: DeckOutputJson | null; deck: Deck | null; error?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { output: null, deck: null, error: "Deck output must be a JSON object" }
  }
  const obj = raw as Record<string, unknown>

  if (!Array.isArray(obj.characters)) {
    return { output: null, deck: null, error: "Field \"characters\" must be an array of positive integers" }
  }
  const characters: number[] = []
  for (let i = 0; i < obj.characters.length; i++) {
    const id = obj.characters[i]
    if (!isPositiveInt(id)) {
      return {
        output: null,
        deck: null,
        error: `Field "characters[${i}]" must be a positive integer, got ${JSON.stringify(id)}`,
      }
    }
    characters.push(id)
  }

  if (!Array.isArray(obj.cards)) {
    return { output: null, deck: null, error: "Field \"cards\" must be an array" }
  }

  const cardEntries: { id: number; count: number; name?: string }[] = []
  if (obj.cards.length > 0 && typeof obj.cards[0] === "number") {
    const counts = new Map<number, number>()
    const order: number[] = []
    for (let i = 0; i < obj.cards.length; i++) {
      const id = obj.cards[i]
      if (!isPositiveInt(id)) {
        return {
          output: null,
          deck: null,
          error: `Flat "cards[${i}]" must be a positive integer, got ${JSON.stringify(id)}`,
        }
      }
      if (!counts.has(id)) {
        counts.set(id, 0)
        order.push(id)
      }
      counts.set(id, counts.get(id)! + 1)
    }
    for (const id of order) {
      cardEntries.push({ id, count: counts.get(id)! })
    }
  } else {
    for (let i = 0; i < obj.cards.length; i++) {
      const entry = obj.cards[i]
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        return {
          output: null,
          deck: null,
          error: `Field "cards[${i}]" must be an object { id, count, name? }`,
        }
      }
      const rec = entry as Record<string, unknown>
      if (!isPositiveInt(rec.id)) {
        return {
          output: null,
          deck: null,
          error: `Field "cards[${i}].id" must be a positive integer, got ${JSON.stringify(rec.id)}`,
        }
      }
      if (!isPositiveInt(rec.count)) {
        return {
          output: null,
          deck: null,
          error: `Field "cards[${i}].count" must be a positive integer, got ${JSON.stringify(rec.count)}`,
        }
      }
      if (rec.name !== undefined && typeof rec.name !== "string") {
        return {
          output: null,
          deck: null,
          error: `Field "cards[${i}].name" must be a string if provided`,
        }
      }
      const item: { id: number; count: number; name?: string } = {
        id: rec.id,
        count: rec.count,
      }
      if (rec.name !== undefined) {
        item.name = rec.name
      }
      cardEntries.push(item)
    }
  }

  let totalCards = 0
  const expandedCards: number[] = []
  for (const entry of cardEntries) {
    totalCards += entry.count
    if (totalCards > MAX_EXPANDED_CARDS) {
      return {
        output: null,
        deck: null,
        error: `Expanded action card count exceeds safety cap (${MAX_EXPANDED_CARDS})`,
      }
    }
    for (let k = 0; k < entry.count; k++) {
      expandedCards.push(entry.id)
    }
  }

  const output: DeckOutputJson = {
    characters,
    cards: cardEntries,
  }
  if (typeof obj.rationale === "string") {
    output.rationale = obj.rationale
  }

  return {
    output,
    deck: {
      characters: [...characters],
      cards: expandedCards,
    },
  }
}

function multisetEquals(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].sort((x, y) => x - y)
  const sortedB = [...b].sort((x, y) => x - y)
  for (let i = 0; i < sortedA.length; i++) {
    if (sortedA[i] !== sortedB[i]) return false
  }
  return true
}

/**
 * Validate all 7 deck legality rules against the versioned card pool:
 * 1. Exactly 3 unique characters, all in version pool
 * 2. Exactly 30 action cards, all in version pool (GCG_TAG_NON_DISCOVERABLE kept)
 * 3. Copy cap: max 1 for GCG_TAG_LEGEND / GCG_TAG_CARD_BLESSING, max 2 otherwise
 * 4. Talent cards (relatedCharacterId !== null): that character must be in deck
 * 5. Resonance/region/camp cards (relatedCharacterTag !== null): >= 2 deck chars with tag
 * 6. No weapon/artifact deck-building restriction
 * 7. staticEncode <-> staticDecode roundtrip preserves sorted characters and card multiset
 */
export function validateDeckLegality(
  deck: Deck,
  pool: VersionCardPool,
): {
  legal: boolean
  deckCode: string | null
  deckCodeRoundtripOk: boolean
  issues: ValidationIssue[]
} {
  const issues: ValidationIssue[] = []

  // Rule 1: characters
  if (deck.characters.length !== 3) {
    issues.push({
      code: "CHAR_COUNT",
      severity: "error",
      message: `Expected exactly 3 characters, found ${deck.characters.length}`,
    })
  }

  const seenChars = new Set<number>()
  const dupChars = new Set<number>()
  for (const id of deck.characters) {
    if (seenChars.has(id)) {
      if (!dupChars.has(id)) {
        dupChars.add(id)
        issues.push({
          code: "CHAR_DUPLICATE",
          severity: "error",
          message: `Duplicate character ID ${id}`,
        })
      }
    } else {
      seenChars.add(id)
    }
  }

  let allCharsInPool = true
  for (const id of seenChars) {
    if (!pool.characters.has(id)) {
      allCharsInPool = false
      issues.push({
        code: "CHAR_NOT_IN_VERSION",
        severity: "error",
        message: `Character ID ${id} is not available in ${pool.version}`,
      })
    }
  }

  // Rule 2: action cards count & pool membership
  if (deck.cards.length !== 30) {
    issues.push({
      code: "CARD_COUNT",
      severity: "error",
      message: `Expected exactly 30 action cards, found ${deck.cards.length}`,
    })
  }

  const cardCounts = new Map<number, number>()
  for (const id of deck.cards) {
    cardCounts.set(id, (cardCounts.get(id) ?? 0) + 1)
  }

  const charTagCounts = new Map<string, number>()
  for (const id of seenChars) {
    const ch = pool.characters.get(id)
    if (!ch) continue
    for (const tag of ch.tags) {
      charTagCounts.set(tag, (charTagCounts.get(tag) ?? 0) + 1)
    }
  }

  let allCardsInPool = true
  for (const [cardId, count] of cardCounts.entries()) {
    const card = pool.cards.get(cardId)
    if (!card) {
      allCardsInPool = false
      issues.push({
        code: "CARD_NOT_IN_VERSION",
        severity: "error",
        message: `Action card ID ${cardId} is not available in ${pool.version}`,
        cardId,
      })
      continue
    }

    // Rule 3: copy cap
    const isSingleton = card.tags.some((t) =>
      (SINGLETON_TAGS as readonly string[]).includes(t),
    )
    const maxCopies = isSingleton ? 1 : 2
    if (count > maxCopies) {
      issues.push({
        code: "COPY_CAP_EXCEEDED",
        severity: "error",
        message: `Card ${cardId} (${card.name}) has ${count} copies; max allowed is ${maxCopies}`,
        cardId,
      })
    }

    // Rule 4: talent requires related character
    if (card.relatedCharacterId !== null && !seenChars.has(card.relatedCharacterId)) {
      issues.push({
        code: "TALENT_MISSING_CHAR",
        severity: "error",
        message: `Talent card ${cardId} (${card.name}) requires character ${card.relatedCharacterId} in deck`,
        cardId,
      })
    }

    // Rule 5: resonance / region / camp requires >= 2 matching characters
    if (card.relatedCharacterTag !== null) {
      const matched = charTagCounts.get(card.relatedCharacterTag) ?? 0
      if (matched < 2) {
        issues.push({
          code: "RESONANCE_TAG_INSUFFICIENT",
          severity: "error",
          message: `Card ${cardId} (${card.name}) requires >=2 characters with ${card.relatedCharacterTag}; found ${matched}`,
          cardId,
        })
      }
    }
  }

  // Rule 7: staticEncode <-> staticDecode roundtrip check
  let deckCode: string | null = null
  let deckCodeRoundtripOk = false
  if (deck.characters.length === 3 && deck.cards.length === 30 && allCharsInPool && allCardsInPool) {
    try {
      const encoded = staticEncode(deck)
      deckCode = encoded
      const decoded = staticDecode(encoded)
      const charsMatch = multisetEquals(deck.characters, decoded.characters)
      const cardsMatch = multisetEquals(deck.cards, decoded.cards)
      if (charsMatch && cardsMatch) {
        deckCodeRoundtripOk = true
      } else {
        issues.push({
          code: "DECK_CODE_ROUNDTRIP",
          severity: "error",
          message: "Deck share code roundtrip did not preserve characters or action card multiset",
        })
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      issues.push({
        code: "DECK_CODE_ROUNDTRIP",
        severity: "error",
        message: `Deck share code encode/decode failed: ${detail}`,
      })
    }
  }

  const legal = !issues.some((i) => i.severity === "error")
  return {
    legal,
    deckCode,
    deckCodeRoundtripOk,
    issues,
  }
}

/**
 * Compute character and action-card diff from seed deck to candidate deck.
 */
export function diffDecks(seed: Deck, candidate: Deck): DeckDiff {
  const seedChars = new Set(seed.characters)
  const candChars = new Set(candidate.characters)

  const charactersAdded = [...candChars].filter((id) => !seedChars.has(id)).sort((a, b) => a - b)
  const charactersRemoved = [...seedChars].filter((id) => !candChars.has(id)).sort((a, b) => a - b)
  const charactersChanged = Math.max(charactersAdded.length, charactersRemoved.length)

  const seedCounts = new Map<number, number>()
  for (const id of seed.cards) {
    seedCounts.set(id, (seedCounts.get(id) ?? 0) + 1)
  }
  const candCounts = new Map<number, number>()
  for (const id of candidate.cards) {
    candCounts.set(id, (candCounts.get(id) ?? 0) + 1)
  }

  const allIds = [...new Set([...seedCounts.keys(), ...candCounts.keys()])].sort((a, b) => a - b)
  const cardsAdded: { id: number; count: number }[] = []
  const cardsRemoved: { id: number; count: number }[] = []
  let addedSum = 0
  let removedSum = 0

  for (const id of allIds) {
    const sc = seedCounts.get(id) ?? 0
    const cc = candCounts.get(id) ?? 0
    if (cc > sc) {
      const delta = cc - sc
      cardsAdded.push({ id, count: delta })
      addedSum += delta
    } else if (sc > cc) {
      const delta = sc - cc
      cardsRemoved.push({ id, count: delta })
      removedSum += delta
    }
  }

  const cardCopiesChanged = Math.max(addedSum, removedSum)
  return {
    charactersAdded,
    charactersRemoved,
    charactersChanged,
    cardsAdded,
    cardsRemoved,
    cardCopiesChanged,
    isNoOp: charactersChanged === 0 && cardCopiesChanged === 0,
  }
}

function normalizeElementTag(raw: string): string {
  const upper = raw.trim().toUpperCase()
  if (upper.startsWith("GCG_TAG_ELEMENT_")) return upper
  return `GCG_TAG_ELEMENT_${upper}`
}

/**
 * Validate task-specific constraints beyond base game legality.
 */
export function validateTaskConstraints(
  deck: Deck,
  task: DeckBuildTask,
  pool: VersionCardPool,
  seedDeck?: Deck,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const charSet = new Set(deck.characters)
  const cardSet = new Set(deck.cards)

  if (task.bannedCharacters) {
    for (const id of task.bannedCharacters) {
      if (charSet.has(id)) {
        const name = pool.characters.get(id)?.name
        issues.push({
          code: "CONSTRAINT_BANNED_CHAR",
          severity: "error",
          message: `Character ${id}${name ? ` (${name})` : ""} is banned by task "${task.id}"`,
        })
      }
    }
  }

  if (task.bannedCards) {
    for (const id of task.bannedCards) {
      if (cardSet.has(id)) {
        const name = pool.cards.get(id)?.name
        issues.push({
          code: "CONSTRAINT_BANNED_CARD",
          severity: "error",
          message: `Card ${id}${name ? ` (${name})` : ""} is banned by task "${task.id}"`,
          cardId: id,
        })
      }
    }
  }

  if (task.kind === "build") {
    if (task.requiredCharacters) {
      for (const id of task.requiredCharacters) {
        if (!charSet.has(id)) {
          const name = pool.characters.get(id)?.name
          issues.push({
            code: "CONSTRAINT_REQUIRED_CHAR",
            severity: "error",
            message: `Required character ${id}${name ? ` (${name})` : ""} is missing`,
          })
        }
      }
    }

    if (task.requiredElements) {
      const deckElementTags = new Set<string>()
      for (const id of charSet) {
        const ch = pool.characters.get(id)
        if (!ch) continue
        for (const tag of ch.tags) {
          if (tag.startsWith("GCG_TAG_ELEMENT_")) {
            deckElementTags.add(tag)
          }
        }
      }
      for (const el of task.requiredElements) {
        const tag = normalizeElementTag(el)
        if (!deckElementTags.has(tag)) {
          issues.push({
            code: "CONSTRAINT_REQUIRED_ELEMENT",
            severity: "error",
            message: `Required element "${el}" (${tag}) is not represented by any character in deck`,
          })
        }
      }
    }
  } else {
    let resolvedSeed = seedDeck
    if (!resolvedSeed && task.seedDeckCode) {
      try {
        resolvedSeed = decodeDeckSafe(task.seedDeckCode)
      } catch {
        // Handled below if needed
      }
    }

    const lockChars = task.lockCharacters !== false
    if (lockChars) {
      if (!resolvedSeed) {
        issues.push({
          code: "CONSTRAINT_LOCKED_CHARS",
          severity: "error",
          message: `Cannot verify locked characters constraint because seed deck could not be decoded`,
        })
      } else if (!multisetEquals(resolvedSeed.characters, deck.characters)) {
        issues.push({
          code: "CONSTRAINT_LOCKED_CHARS",
          severity: "error",
          message: `Characters must remain locked to [${[...resolvedSeed.characters].sort((a, b) => a - b).join(", ")}]`,
        })
      }
    }

    if (typeof task.maxCardChanges === "number") {
      if (!resolvedSeed) {
        issues.push({
          code: "CONSTRAINT_MAX_CHANGES",
          severity: "error",
          message: `Cannot verify maxCardChanges (${task.maxCardChanges}) because seed deck could not be decoded`,
        })
      } else {
        const diff = diffDecks(resolvedSeed, deck)
        if (diff.cardCopiesChanged > task.maxCardChanges) {
          issues.push({
            code: "CONSTRAINT_MAX_CHANGES",
            severity: "error",
            message: `Deck changed ${diff.cardCopiesChanged} card copies, exceeding maxCardChanges=${task.maxCardChanges}`,
          })
        }
      }
    }
  }

  return issues
}
