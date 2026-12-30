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

import { DEFAULT_ASSETS_MANAGER, getAllNamesSync } from "@gi-tcg/assets-manager"
import type { Deck, Version } from "@gi-tcg/core"
import getGameData from "@gi-tcg/data"
import { scanDataSource, type ScannedDef } from "../../shared/jsdoc-scan"
import type {
  CatalogCardEntry,
  CatalogCharacterEntry,
  CatalogDetail,
  CatalogLanguage,
  VersionCardPool,
} from "./types"
import { getMaxDeckDataVersionIndex } from "./version"

const _poolCache = new Map<string, VersionCardPool>()
let _scannedById: Map<number, ScannedDef> | null = null

function getScannedLookup(): Map<number, ScannedDef> {
  if (_scannedById) return _scannedById
  _scannedById = new Map()
  for (const def of scanDataSource()) {
    if (def.kind !== "skill" && !_scannedById.has(def.definitionId)) {
      _scannedById.set(def.definitionId, def)
    }
  }
  return _scannedById
}

function flattenDescription(desc: string): string {
  return desc.replace(/\s+/g, " ").trim()
}

function extractTagSuffix(tags: readonly string[], prefix: string): string | undefined {
  const found = tags.find((t) => t.startsWith(prefix))
  return found ? found.slice(prefix.length).toLowerCase() : undefined
}

function extractWeapon(tags: readonly string[]): string | undefined {
  const found = tags.find((t) => t.startsWith("GCG_TAG_WEAPON_") && t !== "GCG_TAG_WEAPON")
  if (!found) return undefined
  const suffix = found.slice("GCG_TAG_WEAPON_".length).toLowerCase()
  return suffix === "none" ? "otherWeapon" : suffix
}

function extractNation(tags: readonly string[]): string | undefined {
  const nation = extractTagSuffix(tags, "GCG_TAG_NATION_")
  if (nation) return nation
  return extractTagSuffix(tags, "GCG_TAG_CAMP_")
}

/**
 * Load an offline, version-filtered card pool combining:
 * - bundled deck metadata (@gi-tcg/assets-manager DEFAULT_ASSETS_MANAGER.getDeckData())
 * - bundled localized names (getAllNamesSync)
 * - runtime versioned registry (@gi-tcg/data getGameData(version))
 * - offline JSDoc text (packages/benchmark/shared/jsdoc-scan.ts; latest text only)
 *
 * Intentionally keeps GCG_TAG_NON_DISCOVERABLE action cards because shareable
 * signature talents, legends, and blessings remain deck-legal.
 */
export async function loadVersionCardPool(
  version: Version,
  lang: CatalogLanguage = "CHS",
): Promise<VersionCardPool> {
  const cacheKey = `${version}:${lang}`
  const cached = _poolCache.get(cacheKey)
  if (cached) return cached

  const deckData = await DEFAULT_ASSETS_MANAGER.getDeckData()
  const names = getAllNamesSync(lang)
  const gameData = getGameData(version)
  const scannedById = getScannedLookup()
  const maxVerIdx = getMaxDeckDataVersionIndex(deckData.allVersions, version)

  const characters = new Map<number, CatalogCharacterEntry>()
  for (const ch of deckData.characters.values()) {
    if (ch.version < 0 || ch.version > maxVerIdx) continue
    if (!gameData.characters.has(ch.id)) continue
    const scanned = scannedById.get(ch.id)
    const desc =
      lang === "CHS" && scanned?.description
        ? flattenDescription(scanned.description)
        : undefined
    characters.set(ch.id, {
      id: ch.id,
      name: names[ch.id] ?? scanned?.name ?? `Char-${ch.id}`,
      tags: [...ch.tags],
      element: scanned?.element ?? extractTagSuffix(ch.tags, "GCG_TAG_ELEMENT_"),
      weapon: scanned?.weapon ?? extractWeapon(ch.tags),
      nation: scanned?.nation ?? extractNation(ch.tags),
      hp: scanned?.hp,
      energy: scanned?.energy,
      description: desc || undefined,
    })
  }

  const cards = new Map<number, CatalogCardEntry>()
  for (const ac of deckData.actionCards.values()) {
    if (ac.version < 0 || ac.version > maxVerIdx) continue
    if (!gameData.entities.has(ac.id)) continue
    const scanned = scannedById.get(ac.id)
    const desc =
      lang === "CHS" && scanned?.description
        ? flattenDescription(scanned.description)
        : undefined
    cards.set(ac.id, {
      id: ac.id,
      name: names[ac.id] ?? scanned?.name ?? `Card-${ac.id}`,
      type: ac.type,
      tags: [...ac.tags],
      costDisplay: scanned?.costDisplay,
      costTotal: scanned?.costTotal,
      relatedCharacterId: ac.relatedCharacterId,
      relatedCharacterTag: ac.relatedCharacterTag,
      description: desc || undefined,
    })
  }

  const pool: VersionCardPool = {
    version,
    lang,
    characters,
    cards,
    textSource: "offline-jsdoc-latest",
  }
  _poolCache.set(cacheKey, pool)
  return pool
}

function formatCardConstraints(card: CatalogCardEntry): string {
  const notes: string[] = []
  if (card.relatedCharacterId !== null) {
    notes.push(`char:${card.relatedCharacterId}`)
  }
  if (card.relatedCharacterTag !== null) {
    notes.push(`need2:${card.relatedCharacterTag}`)
  }
  if (card.tags.includes("GCG_TAG_LEGEND")) {
    notes.push("max1", "legend")
  }
  if (card.tags.includes("GCG_TAG_CARD_BLESSING")) {
    notes.push("max1", "blessing")
  }
  const weaponTag = card.tags.find((t) => t.startsWith("GCG_TAG_WEAPON_") && t !== "GCG_TAG_WEAPON")
  if (weaponTag) {
    notes.push(`weapon:${weaponTag.slice("GCG_TAG_WEAPON_".length).toLowerCase()}`)
  } else if (card.tags.includes("GCG_TAG_ARTIFACT")) {
    notes.push("artifact")
  } else if (card.tags.includes("GCG_TAG_FOOD")) {
    notes.push("food")
  } else if (card.tags.includes("GCG_TAG_PLACE")) {
    notes.push("place")
  } else if (card.tags.includes("GCG_TAG_ALLY")) {
    notes.push("ally")
  } else if (card.tags.includes("GCG_TAG_ITEM")) {
    notes.push("item")
  }
  return notes.join(",")
}

function formatCharacterLine(ch: CatalogCharacterEntry, detail: CatalogDetail): string {
  const meta = [ch.element, ch.weapon, ch.nation].filter(Boolean).join("/")
  const stats = [
    ch.hp !== undefined ? `HP${ch.hp}` : "",
    ch.energy !== undefined ? `E${ch.energy}` : "",
  ].filter(Boolean).join(" ")
  if (detail === "minimal") {
    return `${ch.id} | ${ch.name} | ${meta || "-"}`
  }
  const parts = [String(ch.id), ch.name, meta || "-"]
  if (stats) parts.push(stats)
  if (ch.description) parts.push(ch.description)
  return parts.join(" | ")
}

function formatCardLine(card: CatalogCardEntry, detail: CatalogDetail): string {
  const cost = card.costDisplay ?? "?"
  const tags = formatCardConstraints(card)
  if (detail === "minimal") {
    return [String(card.id), card.name, cost, tags || "-"].join(" | ")
  }
  const parts = [String(card.id), card.name, cost, tags || "-"]
  if (card.description) parts.push(card.description)
  return parts.join(" | ")
}

/**
 * Format a versioned card pool into compact grouped lines for LLM prompts.
 */
export function formatCatalogForLlm(
  pool: VersionCardPool,
  opts?: {
    detail?: CatalogDetail
    allowedCharacters?: readonly number[]
    excludeIrrelevantCharacterCards?: boolean
  },
): string {
  const detail: CatalogDetail = opts?.detail ?? "compact"
  const allowedSet =
    opts?.allowedCharacters && opts.allowedCharacters.length > 0
      ? new Set(opts.allowedCharacters)
      : null
  const excludeIrrelevant = opts?.excludeIrrelevantCharacterCards === true && allowedSet !== null

  const chars = [...pool.characters.values()]
    .filter((ch) => !allowedSet || allowedSet.has(ch.id))
    .sort((a, b) => a.id - b.id)

  const allowedTagCounts = new Map<string, number>()
  if (excludeIrrelevant) {
    for (const ch of chars) {
      for (const tag of ch.tags) {
        allowedTagCounts.set(tag, (allowedTagCounts.get(tag) ?? 0) + 1)
      }
    }
  }

  const talents: CatalogCardEntry[] = []
  const resonance: CatalogCardEntry[] = []
  const legends: CatalogCardEntry[] = []
  const equipment: CatalogCardEntry[] = []
  const support: CatalogCardEntry[] = []
  const events: CatalogCardEntry[] = []
  const other: CatalogCardEntry[] = []

  const allCards = [...pool.cards.values()].sort((a, b) => a.id - b.id)
  for (const card of allCards) {
    if (excludeIrrelevant && allowedSet) {
      if (card.relatedCharacterId !== null && !allowedSet.has(card.relatedCharacterId)) {
        continue
      }
      if (
        card.relatedCharacterTag !== null &&
        (allowedTagCounts.get(card.relatedCharacterTag) ?? 0) < 2
      ) {
        continue
      }
    }

    if (card.relatedCharacterId !== null || card.tags.includes("GCG_TAG_TALENT")) {
      talents.push(card)
    } else if (card.relatedCharacterTag !== null || card.tags.includes("GCG_TAG_RESONANCE")) {
      resonance.push(card)
    } else if (
      card.tags.includes("GCG_TAG_LEGEND") ||
      card.tags.includes("GCG_TAG_CARD_BLESSING")
    ) {
      legends.push(card)
    } else if (card.type === "GCG_CARD_MODIFY") {
      equipment.push(card)
    } else if (card.type === "GCG_CARD_ASSIST") {
      support.push(card)
    } else if (card.type === "GCG_CARD_EVENT") {
      events.push(card)
    } else {
      other.push(card)
    }
  }

  const sections: string[] = [
    `# Card Pool ${pool.version} (${pool.lang}, textSource=${pool.textSource})`,
    `# Format: id | name | cost/meta | tags/unlock${detail === "compact" ? " | desc" : ""}`,
    `[Characters] (${chars.length})`,
    ...chars.map((ch) => formatCharacterLine(ch, detail)),
  ]

  const pushGroup = (label: string, entries: CatalogCardEntry[]) => {
    if (entries.length === 0) return
    sections.push("", `[${label}] (${entries.length})`)
    for (const c of entries) {
      sections.push(formatCardLine(c, detail))
    }
  }

  pushGroup("Talents", talents)
  pushGroup("Resonance", resonance)
  pushGroup("Legends/Blessings", legends)
  pushGroup("Equipment", equipment)
  pushGroup("Support", support)
  pushGroup("Event", events)
  pushGroup("Other", other)

  return sections.join("\n")
}

/**
 * Format a deck concisely for prompts, repair feedback, or CLI summaries.
 */
export function formatDeckSummary(deck: Deck, pool: VersionCardPool): string {
  const charLines = deck.characters.map((id) => {
    const ch = pool.characters.get(id)
    if (!ch) return `  - ${id} | <unknown character>`
    const meta = [ch.element, ch.weapon, ch.nation].filter(Boolean).join("/")
    return `  - ${id} | ${ch.name} (${meta || "-"})`
  })

  const counts = new Map<number, number>()
  for (const id of deck.cards) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }

  const cardLines = [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, count]) => {
      const card = pool.cards.get(id)
      if (!card) return `  - ${id} x${count} | <unknown card>`
      const cost = card.costDisplay ?? "?"
      return `  - ${id} x${count} | ${card.name} (cost: ${cost})`
    })

  return [
    `Characters (${deck.characters.length}):`,
    ...charLines,
    `Action Cards (${deck.cards.length} total, ${counts.size} unique):`,
    ...cardLines,
  ].join("\n")
}
