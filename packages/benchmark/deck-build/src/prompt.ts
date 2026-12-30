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
import { formatCatalogForLlm, formatDeckSummary } from "./catalog"
import {
  DeckBuildError,
  type CatalogDetail,
  type DeckBuildTask,
  type LlmMessage,
  type OpponentDeckRef,
  type ValidationIssue,
  type VersionCardPool,
} from "./types"
import { decodeDeckSafe } from "./validator"

export interface BuildInitialMessagesOptions {
  catalogDetail?: CatalogDetail
  seedDeck?: Deck
  showOpponentDecklists?: boolean
}

const SYSTEM_PROMPT = [
  "You are a Genius Invokation TCG (七圣召唤) deck-building assistant.",
  "Ground every effect and synergy claim strictly in the official card text provided in the prompt. Do not invent card effects, numbers, or cards not listed in the catalog.",
  "",
  "Strict deck legality rules (ALL 7 must hold):",
  "1. Exactly 3 unique character IDs from the provided version catalog.",
  "2. Exactly 30 action cards total (sum of `count` across `cards`), all from the provided version catalog.",
  "3. Copy limit: max 1 copy per card tagged `GCG_TAG_LEGEND` or `GCG_TAG_CARD_BLESSING`; max 2 copies for all other action cards.",
  "4. Talent cards (`relatedCharacterId`) require that exact character ID in your 3 characters.",
  "5. Resonance / region / camp cards (`relatedCharacterTag`) require at least 2 of your 3 characters to share that tag.",
  "6. Weapon cards are technically legal regardless of character weapon types, but mismatched weapons cannot be equipped in play — prefer matching weapons.",
  "7. Use canonical numeric IDs from the catalog and ensure your deck encodes cleanly as a valid deck code.",
  "",
  "Output format: respond with a SINGLE valid JSON object only (no prose before or after, no markdown fences):",
  "{",
  '  "characters": [charId1, charId2, charId3],',
  '  "cards": [{ "id": cardId, "count": 1 }, { "id": cardId2, "count": 2 }],',
  '  "rationale": "Brief justification grounded strictly in the catalog card text."',
  "}",
].join("\n")

function formatEntityList(ids: readonly number[], lookup: (id: number) => string | undefined): string {
  return ids
    .map((id) => {
      const name = lookup(id)
      return name ? `${id} (${name})` : String(id)
    })
    .join(", ")
}

function formatConstraints(
  task: DeckBuildTask,
  pool: VersionCardPool,
  seedDeck?: Deck,
): string[] {
  const lines: string[] = []
  const charName = (id: number) => pool.characters.get(id)?.name
  const cardName = (id: number) => pool.cards.get(id)?.name

  if (task.kind === "build") {
    if (task.requiredCharacters && task.requiredCharacters.length > 0) {
      lines.push(`- Required characters: ${formatEntityList(task.requiredCharacters, charName)}`)
    }
    if (task.requiredElements && task.requiredElements.length > 0) {
      lines.push(`- Required elements (at least 1 character each): ${task.requiredElements.join(", ")}`)
    }
    if (task.strategyHint) {
      lines.push(`- Strategy hint: ${task.strategyHint}`)
    }
  } else {
    const lockChars = task.lockCharacters ?? true
    lines.push(`- Seed deck name: ${task.seedDeckName ?? "(unnamed)"}`)
    lines.push(`- Seed deck code: ${task.seedDeckCode}`)
    lines.push(`- lockCharacters: ${lockChars ? "true (MUST keep exact same 3 characters)" : "false (may swap characters)"}`)
    if (task.maxCardChanges !== undefined) {
      lines.push(`- maxCardChanges: at most ${task.maxCardChanges} card-copy swaps relative to the seed deck`)
    }
    if (task.weaknessBrief) {
      lines.push(`- Weakness to address: ${task.weaknessBrief}`)
    }
    if (seedDeck) {
      lines.push("")
      lines.push("### Seed Deck")
      lines.push(formatDeckSummary(seedDeck, pool))
    }
  }

  if (task.bannedCharacters && task.bannedCharacters.length > 0) {
    lines.push(`- Banned characters: ${formatEntityList(task.bannedCharacters, charName)}`)
  }
  if (task.bannedCards && task.bannedCards.length > 0) {
    lines.push(`- Banned cards: ${formatEntityList(task.bannedCards, cardName)}`)
  }

  return lines
}

function formatOpponents(
  opponents: readonly OpponentDeckRef[],
  pool: VersionCardPool,
  showOpponentDecklists: boolean,
): string[] {
  if (opponents.length === 0) return []
  const lines = ["### Target Opponents"]
  for (const opp of opponents) {
    const meta = opp.metaNote ? ` | ${opp.metaNote}` : ""
    lines.push(`- ${opp.name} (${opp.code})${meta}`)
    if (showOpponentDecklists) {
      try {
        const deck = decodeDeckSafe(opp.code)
        for (const summaryLine of formatDeckSummary(deck, pool).split("\n")) {
          lines.push(`  ${summaryLine}`)
        }
      } catch (err) {
        if (err instanceof DeckBuildError) {
          lines.push("  (unable to decode opponent deck code)")
        } else {
          throw err
        }
      }
    }
  }
  return lines
}

/**
 * 构建初始构筑/优化任务的系统 + 用户消息列表。
 */
export function buildInitialMessages(
  task: DeckBuildTask,
  pool: VersionCardPool,
  opponents: OpponentDeckRef[],
  opts?: BuildInitialMessagesOptions,
): LlmMessage[] {
  const detail = opts?.catalogDetail ?? "compact"
  const seedDeck = opts?.seedDeck
  const showOpponentDecklists = opts?.showOpponentDecklists ?? false
  const isLockedOptimize = task.kind === "optimize" && (task.lockCharacters ?? true) && seedDeck !== undefined

  const userSections: string[] = [
    `## Task: ${task.title}`,
    `- id: ${task.id}`,
    `- kind: ${task.kind}`,
    `- version: ${pool.version}`,
    `- lang: ${pool.lang}`,
    `- textSource: ${pool.textSource}`,
    "",
    "### Brief",
    task.brief,
  ]

  const constraintLines = formatConstraints(task, pool, seedDeck)
  if (constraintLines.length > 0) {
    userSections.push("", "### Constraints", ...constraintLines)
  }

  const opponentLines = formatOpponents(opponents, pool, showOpponentDecklists)
  if (opponentLines.length > 0) {
    userSections.push("", ...opponentLines)
  }

  const catalogText = formatCatalogForLlm(pool, {
    detail,
    ...(isLockedOptimize
      ? {
          allowedCharacters: seedDeck.characters,
          excludeIrrelevantCharacterCards: true,
        }
      : {}),
  })

  userSections.push(
    "",
    "### Allowed Version Card Catalog",
    catalogText,
    "",
    "Return ONLY the JSON object matching `{ characters, cards: [{ id, count }], rationale }`.",
  )

  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: userSections.join("\n") },
  ]
}

/**
 * 基于解析错误和校验问题构建简洁的修复轮消息列表。
 */
export function buildRepairMessages(
  priorMessages: LlmMessage[],
  rawAssistantReply: string,
  parseError: string | undefined,
  issues: ValidationIssue[],
): LlmMessage[] {
  const bullets: string[] = []
  if (parseError) {
    bullets.push(`- [PARSE_ERROR] ${parseError}`)
  }
  for (const issue of issues) {
    const cardSuffix = issue.cardId !== undefined ? ` (cardId=${issue.cardId})` : ""
    bullets.push(`- [${issue.severity.toUpperCase()}] [${issue.code}] ${issue.message}${cardSuffix}`)
  }
  if (bullets.length === 0) {
    bullets.push("- [UNKNOWN] Previous deck output did not pass validation.")
  }

  const repairPrompt = [
    "Your previous output failed validation with the following issues:",
    ...bullets,
    "",
    "Fix ALL issues above while staying within the task constraints and allowed version card catalog.",
    "Respond with ONLY the complete corrected JSON object `{ characters, cards: [{ id, count }], rationale }`.",
  ].join("\n")

  return [
    ...priorMessages,
    { role: "assistant", content: rawAssistantReply },
    { role: "user", content: repairPrompt },
  ]
}
