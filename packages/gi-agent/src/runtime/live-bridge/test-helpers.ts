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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

import type { DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { StandaloneMcpToolHandler } from "@gi-tcg/mcp"
import type { GamePlanV1 } from "../plan-oneshot/game-plan-v1.js"

// v4.0.0 d0 (水债) & d1 (水凝) from nesy-fm-2027
export const DECK_D0 = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
export const DECK_D1 = "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB"

export function buildMinimalPlan(
  planId: string,
  deckCode: string,
  opponentDeckCode: string,
): GamePlanV1 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "live-bridge-test",
    context: {
      gameVersion: "v4.0.0",
      deckCode,
      opponent: { kind: "known_deck", deckCode: opponentDeckCode },
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: {
      chooseActive: [{ characterDefId: deck.characters[0], reason: "default active" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill" },
        reason: "use skill when dice available",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "end round",
      },
    ],
    fallback: { policy: "conservative" },
  }
}

async function callToolJson(
  handler: StandaloneMcpToolHandler,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await handler.executeTool(name, args)
  const text = res.content[0]?.text ?? "{}"
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(`MCP tool "${name}" returned non-JSON (isError=${String(res.isError)}): ${text}`)
  }
  if (res.isError === true || parsed.ok === false) {
    throw new Error(`MCP tool "${name}" failed: ${text}`)
  }
  return parsed
}

interface PendingActionEntry {
  validity?: number
  autoSelectedDice?: number[]
  action?: { $case?: string }
}

function selectActionFromStatus(status: Record<string, unknown>): {
  actionIndex: number
  usedDice: number[]
} {
  const pr = status.pendingRequest as { value?: { action?: PendingActionEntry[] } } | undefined
  const actions = Array.isArray(pr?.value?.action) ? pr!.value!.action! : []
  let idx = actions.findIndex((a) => a.validity === 0 && a.action?.$case === "useSkill")
  if (idx < 0) idx = actions.findIndex((a) => a.validity === 0 && a.action?.$case === "declareEnd")
  if (idx < 0) idx = actions.findIndex((a) => a.validity === 0)
  if (idx < 0) idx = 0
  const selected = actions[idx]
  const usedDice = Array.isArray(selected?.autoSelectedDice) ? selected!.autoSelectedDice! : []
  return { actionIndex: idx + 1, usedDice }
}

export async function driveLiveSeatWithMcpTools(
  bridgeUrl: string,
  liveSide: 0 | 1,
): Promise<{
  deck0Code: string
  deck1Code: string
  actionsSubmitted: number
  gameOverSeen: boolean
}> {
  const handler = new StandaloneMcpToolHandler(bridgeUrl, {
    who: liveSide,
    toolExposureMode: "direct-action",
  })

  const deck0 = await callToolJson(handler, "get_player0_deck", {})
  const deck1 = await callToolJson(handler, "get_player1_deck", {})

  let actionsSubmitted = 0
  let gameOverSeen = false
  let pendingMethod: string | null = null
  let currentDigest: Record<string, unknown> | undefined

  for (let step = 0; step < 300; step++) {
    if (!pendingMethod) {
      const waited = await callToolJson(handler, "wait_for_my_turn", {
        poll_interval_ms: 10,
        timeout_ms: 15_000,
      })
      if (waited.game_over === true) {
        gameOverSeen = true
        break
      }
      pendingMethod = typeof waited.pending_method === "string" ? waited.pending_method : null
      currentDigest = waited.digest as Record<string, unknown> | undefined
    }

    if (pendingMethod === "switchHands") {
      await callToolJson(handler, "switch_hands", { removed_hand_ids: [] })
      pendingMethod = null
      currentDigest = undefined
      actionsSubmitted += 1
      continue
    }

    if (pendingMethod === "chooseActive") {
      const status = await callToolJson(handler, "get_game_status", {})
      const pr = status.pendingRequest as { value?: { candidateIds?: number[] } } | undefined
      const charId = pr?.value?.candidateIds?.[0]
        ?? ((currentDigest?.self_summary as { characters?: Array<{ id: number }> } | undefined)?.characters?.[0]?.id ?? 0)
      await callToolJson(handler, "choose_active", { character_id: charId })
      pendingMethod = null
      currentDigest = undefined
      actionsSubmitted += 1
      continue
    }

    if (pendingMethod === "rerollDice") {
      await callToolJson(handler, "reroll_dice", { dice_to_reroll: [] })
      pendingMethod = null
      currentDigest = undefined
      actionsSubmitted += 1
      continue
    }

    if (pendingMethod === "selectCard") {
      const status = await callToolJson(handler, "get_game_status", {})
      const pr = status.pendingRequest as { value?: { candidateDefinitionIds?: number[] } } | undefined
      const selectedId = pr?.value?.candidateDefinitionIds?.[0] ?? 0
      await callToolJson(handler, "select_card", { selected_definition_id: selectedId })
      pendingMethod = null
      currentDigest = undefined
      actionsSubmitted += 1
      continue
    }

    if (pendingMethod === "action") {
      const status = await callToolJson(handler, "get_game_status", {})
      if (status.gameOver === true) {
        gameOverSeen = true
        break
      }
      const { actionIndex, usedDice } = selectActionFromStatus(status)
      const actionRes = await callToolJson(handler, "choose_action", {
        action_index: actionIndex,
        used_dice: usedDice,
        explanation: "test deterministic policy",
      })
      actionsSubmitted += 1
      if (actionRes.game_over === true) {
        gameOverSeen = true
        break
      }
      pendingMethod = null
      currentDigest = undefined
      continue
    }

    const status = await callToolJson(handler, "get_game_status", {})
    if (status.gameOver === true) {
      gameOverSeen = true
      break
    }
    pendingMethod = null
    currentDigest = undefined
  }

  return {
    deck0Code: String(deck0.deck_code ?? ""),
    deck1Code: String(deck1.deck_code ?? ""),
    actionsSubmitted,
    gameOverSeen,
  }
}
