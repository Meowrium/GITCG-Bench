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

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deriveGameSeeds, type DeckConfig, type PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../../sandbox/runner.js"
import { cardCountMapOf } from "../plan-oneshot/fields.js"
import { PlanPlayerIO } from "../plan-oneshot/plan-player-io.js"
import { LiveMcpBridge } from "./live-mcp-bridge.js"
import { DECK_D0, DECK_D1, buildMinimalPlan, driveLiveSeatWithMcpTools } from "./test-helpers.js"

describe("LiveMcpBridge real-engine integration", () => {
  let tempDir: string
  let origCwd: string

  beforeEach(() => {
    origCwd = process.cwd()
    tempDir = mkdtempSync(join(tmpdir(), "gi-live-bridge-test-"))
    process.chdir(tempDir)
  })

  afterEach(() => {
    process.chdir(origCwd)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("plays a full v4.0.0 game with PlanPlayerIO on P0 vs MCP tool handler on P1", async () => {
    const gameVersion = "v4.0.0" as const
    const data = getData(gameVersion)
    const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK_D0) as DeckConfig
    const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK_D1) as DeckConfig
    const plan = buildMinimalPlan("test_d0_vs_d1", DECK_D0, DECK_D1)
    const derivation = deriveGameSeeds(93006101)

    const planIo = new PlanPlayerIO({
      side: 0,
      plan,
      gameData: data,
      opponentDeckCards: cardCountMapOf(deck1.cards),
      searchSeed: derivation.seeds.search,
      trace: {
        planId: plan.planId,
        parentPlanId: null,
        side: 0,
        opponentPolicy: "live:test",
        seed: 93006101,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        deckCodes: [DECK_D0, DECK_D1],
        gameVersion,
      },
    })

    const bridge = new LiveMcpBridge({
      liveSide: 1,
      deckCodes: [DECK_D0, DECK_D1],
      gameVersion,
    })
    await bridge.start()

    try {
      const runner = new SandboxRunner()
      const ios: [PlayerIO, PlayerIO] = [planIo, bridge.playerIO]
      const [gameRes, driverRes] = await Promise.all([
        runner.runOne([deck0, deck1], data, ios, {
          seed: 93006101,
          seedDerivation: derivation,
          versionBehavior: gameVersion,
          onPause: bridge.onPause,
          onIoError: bridge.onIoError,
        }).then((r) => {
          bridge.markGameOver(r.winner)
          return r
        }),
        driveLiveSeatWithMcpTools(bridge.url, 1),
      ])

      expect([0, 1, null]).toContain(gameRes.winner)
      expect(driverRes.deck0Code).toBe(DECK_D0)
      expect(driverRes.deck1Code).toBe(DECK_D1)
      expect(driverRes.gameOverSeen).toBe(true)
      expect(driverRes.actionsSubmitted).toBeGreaterThan(3)

      const metrics = bridge.getMetrics()
      expect(metrics.liveSide).toBe(1)
      expect(metrics.decisionCount).toBe(driverRes.actionsSubmitted)
      expect(metrics.ioErrorCount).toBe(0)
      expect(planIo.getTraceFile().entries.length).toBeGreaterThan(0)
    } finally {
      await bridge.close()
    }
  }, 30_000)

  it("plays a full v4.0.0 game with MCP tool handler on P0 vs PlanPlayerIO on P1", async () => {
    const gameVersion = "v4.0.0" as const
    const data = getData(gameVersion)
    const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK_D0) as DeckConfig
    const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK_D1) as DeckConfig
    const plan = buildMinimalPlan("test_d1_vs_d0", DECK_D1, DECK_D0)
    const derivation = deriveGameSeeds(93006102)

    const planIo = new PlanPlayerIO({
      side: 1,
      plan,
      gameData: data,
      opponentDeckCards: cardCountMapOf(deck0.cards),
      searchSeed: derivation.seeds.search,
      trace: {
        planId: plan.planId,
        parentPlanId: null,
        side: 1,
        opponentPolicy: "live:test",
        seed: 93006102,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        deckCodes: [DECK_D0, DECK_D1],
        gameVersion,
      },
    })

    const bridge = new LiveMcpBridge({
      liveSide: 0,
      deckCodes: [DECK_D0, DECK_D1],
      gameVersion,
    })
    await bridge.start()

    try {
      const runner = new SandboxRunner()
      const ios: [PlayerIO, PlayerIO] = [bridge.playerIO, planIo]
      const [gameRes, driverRes] = await Promise.all([
        runner.runOne([deck0, deck1], data, ios, {
          seed: 93006102,
          seedDerivation: derivation,
          versionBehavior: gameVersion,
          onPause: bridge.onPause,
          onIoError: bridge.onIoError,
        }).then((r) => {
          bridge.markGameOver(r.winner)
          return r
        }),
        driveLiveSeatWithMcpTools(bridge.url, 0),
      ])

      expect([0, 1, null]).toContain(gameRes.winner)
      expect(driverRes.gameOverSeen).toBe(true)
      expect(bridge.getMetrics().ioErrorCount).toBe(0)
      expect(bridge.getMetrics().decisionCount).toBeGreaterThan(3)
    } finally {
      await bridge.close()
    }
  }, 30_000)

  it("rejects mismatched or out-of-range commands cleanly without crashing the game", async () => {
    const gameVersion = "v4.0.0" as const
    const data = getData(gameVersion)
    const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK_D0) as DeckConfig
    const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK_D1) as DeckConfig
    const plan = buildMinimalPlan("test_reject", DECK_D0, DECK_D1)
    const derivation = deriveGameSeeds(93006103)

    const planIo = new PlanPlayerIO({
      side: 0,
      plan,
      gameData: data,
      opponentDeckCards: cardCountMapOf(deck1.cards),
      searchSeed: derivation.seeds.search,
      trace: {
        planId: plan.planId,
        parentPlanId: null,
        side: 0,
        opponentPolicy: "live:test",
        seed: 93006103,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        deckCodes: [DECK_D0, DECK_D1],
        gameVersion,
      },
    })

    const bridge = new LiveMcpBridge({
      liveSide: 1,
      deckCodes: [DECK_D0, DECK_D1],
      gameVersion,
    })
    await bridge.start()

    try {
      const runner = new SandboxRunner()
      const gamePromise = runner.runOne([deck0, deck1], data, [planIo, bridge.playerIO], {
        seed: 93006103,
        seedDerivation: derivation,
        versionBehavior: gameVersion,
        onPause: bridge.onPause,
        onIoError: bridge.onIoError,
      }).then((r) => {
        bridge.markGameOver(r.winner)
        return r
      })

      // Wait until live seat has pending switchHands RPC
      for (let i = 0; i < 100; i++) {
        const st = await (await fetch(`${bridge.url}/api/mcp/1/status`)).json() as { hasPendingRpc?: boolean }
        if (st.hasPendingRpc) break
        await new Promise((r) => setTimeout(r, 10))
      }

      // Send wrong method ("action" while pendingMethod is "switchHands")
      const wrongMethod = await (await fetch(`${bridge.url}/api/mcp/1/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actionIndex: 999, usedDice: [] }),
      })).json() as { success: boolean; error?: string }
      expect(wrongMethod.success).toBe(false)
      expect(wrongMethod.error).toContain("Pending RPC is")

      // Send command to compiled seat (who=0) -> rejected
      const wrongSeat = await (await fetch(`${bridge.url}/api/mcp/0/switchHands`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ removedHandIds: [] }),
      })).json() as { success: boolean; error?: string }
      expect(wrongSeat.success).toBe(false)

      // Finish the game cleanly via real MCP tool handler
      const driverRes = await driveLiveSeatWithMcpTools(bridge.url, 1)
      await gamePromise

      expect(driverRes.gameOverSeen).toBe(true)
      expect(bridge.getMetrics().rejectedCommandCount).toBeGreaterThanOrEqual(1)
      expect(bridge.getMetrics().ioErrorCount).toBe(0)
    } finally {
      await bridge.close()
    }
  }, 30_000)
})
