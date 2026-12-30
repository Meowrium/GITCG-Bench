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

import type { Deck } from "@gi-tcg/core"
import type { DeckBuildTask, StaticEvalResult, VersionCardPool } from "./types"
import {
  decodeDeckSafe,
  diffDecks,
  validateDeckLegality,
  validateTaskConstraints,
} from "./validator"

const SPECIFIC_WEAPON_TAGS = new Set([
  "GCG_TAG_WEAPON_SWORD",
  "GCG_TAG_WEAPON_CLAYMORE",
  "GCG_TAG_WEAPON_POLE",
  "GCG_TAG_WEAPON_BOW",
  "GCG_TAG_WEAPON_CATALYST",
])

/**
 * Tier 1 instant static evaluator: runs legality checks, task constraints,
 * deck composition/cost/weapon-usability metrics, and optimize diff from seed.
 */
export function evaluateDeckStatic(
  deck: Deck,
  task: DeckBuildTask,
  pool: VersionCardPool,
  seedDeck?: Deck,
): StaticEvalResult {
  let resolvedSeed = seedDeck
  if (!resolvedSeed && task.kind === "optimize" && task.seedDeckCode) {
    try {
      resolvedSeed = decodeDeckSafe(task.seedDeckCode)
    } catch {
      // Constraint validation emits an explicit error if seed is required
    }
  }

  const legality = validateDeckLegality(deck, pool)
  const constraintIssues = validateTaskConstraints(deck, task, pool, resolvedSeed)
  const constraintsSatisfied = !constraintIssues.some((i) => i.severity === "error")
  const issues = [...legality.issues, ...constraintIssues]

  // Element counts across unique characters in deck
  const elementCounts: Record<string, number> = {}
  const deckWeaponTags = new Set<string>()
  const uniqueChars = new Set(deck.characters)
  for (const charId of uniqueChars) {
    const ch = pool.characters.get(charId)
    if (!ch) continue
    const elTag = ch.tags.find((t) => t.startsWith("GCG_TAG_ELEMENT_"))
    const el = elTag ? elTag.slice("GCG_TAG_ELEMENT_".length).toLowerCase() : ch.element
    if (el) {
      elementCounts[el] = (elementCounts[el] ?? 0) + 1
    }
    for (const tag of ch.tags) {
      if (SPECIFIC_WEAPON_TAGS.has(tag)) {
        deckWeaponTags.add(tag)
      }
    }
  }

  // Action card counts, type breakdown, cost curve, unusable weapons
  const cardTypeCounts = {
    equipment: 0,
    support: 0,
    event: 0,
    talent: 0,
    resonance: 0,
    arcaneLegend: 0,
    blessing: 0,
    unknown: 0,
  }
  const costCurve = { c0: 0, c1: 0, c2: 0, c3Plus: 0, avgCost: 0 }
  let costSum = 0
  let costSampleCount = 0
  let unusableWeaponCount = 0

  const copyCounts = new Map<number, number>()
  for (const cardId of deck.cards) {
    copyCounts.set(cardId, (copyCounts.get(cardId) ?? 0) + 1)
    const card = pool.cards.get(cardId)
    if (!card) {
      cardTypeCounts.unknown += 1
      continue
    }

    if (card.type === "GCG_CARD_MODIFY") cardTypeCounts.equipment += 1
    else if (card.type === "GCG_CARD_ASSIST") cardTypeCounts.support += 1
    else if (card.type === "GCG_CARD_EVENT") cardTypeCounts.event += 1
    else cardTypeCounts.unknown += 1

    if (card.tags.includes("GCG_TAG_TALENT")) cardTypeCounts.talent += 1
    if (card.tags.includes("GCG_TAG_RESONANCE")) cardTypeCounts.resonance += 1
    if (card.tags.includes("GCG_TAG_LEGEND")) cardTypeCounts.arcaneLegend += 1
    if (card.tags.includes("GCG_TAG_CARD_BLESSING")) cardTypeCounts.blessing += 1

    if (typeof card.costTotal === "number" && Number.isFinite(card.costTotal)) {
      costSum += card.costTotal
      costSampleCount += 1
      if (card.costTotal <= 0) costCurve.c0 += 1
      else if (card.costTotal === 1) costCurve.c1 += 1
      else if (card.costTotal === 2) costCurve.c2 += 1
      else costCurve.c3Plus += 1
    }

    if (card.tags.includes("GCG_TAG_WEAPON")) {
      const requiredWeapons = card.tags.filter((t) => SPECIFIC_WEAPON_TAGS.has(t))
      if (requiredWeapons.length > 0 && !requiredWeapons.some((t) => deckWeaponTags.has(t))) {
        unusableWeaponCount += 1
      }
    }
  }

  costCurve.avgCost =
    costSampleCount > 0 ? Math.round((costSum / costSampleCount) * 100) / 100 : 0

  let twoCopyCount = 0
  let oneCopyCount = 0
  for (const count of copyCounts.values()) {
    if (count === 2) twoCopyCount += 1
    else if (count === 1) oneCopyCount += 1
  }

  const result: StaticEvalResult = {
    legal: legality.legal,
    constraintsSatisfied,
    deckCode: legality.deckCode,
    deckCodeRoundtripOk: legality.deckCodeRoundtripOk,
    issues,
    metrics: {
      elementCounts,
      cardTypeCounts,
      costCurve,
      uniqueActionCards: copyCounts.size,
      twoCopyCount,
      oneCopyCount,
      unusableWeaponCount,
    },
  }

  if (task.kind === "optimize" && resolvedSeed) {
    result.diffFromSeed = diffDecks(resolvedSeed, deck)
  }

  return result
}
