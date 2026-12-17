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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { computePlanId } from "../plan-oneshot/validate.js"
import type { GamePlanV1 } from "../plan-oneshot/game-plan-v1.js"
import { buildOpencodePerGameConfig, parseLiveLlmJsonlMetrics } from "./live-agent-launcher.js"
import {
  formatLiveH2hSuiteReportMarkdown,
  planLiveH2hDryRun,
  runLiveH2hMatchup,
  summarizePairedSeeds,
  validateLiveH2hConfig,
  wilson95Interval,
  type LiveH2hGameRow,
  type LiveH2hMatchupConfig,
  type LiveH2hMatchupSummary,
  type LiveH2hSuiteSummary,
} from "./live-h2h-runner.js"
import { driveLiveSeatWithMcpTools } from "./test-helpers.js"

const DECK_D0 = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const DECK_D1 = "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB"

function buildValidPlan(deckCode: string, opponentDeckCode: string): GamePlanV1 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  const base: Omit<GamePlanV1, "planId"> = {
    version: "GamePlanV1",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "h2h-test",
    context: {
      gameVersion: "v4.0.0",
      deckCode,
      opponent: { kind: "known_deck", deckCode: opponentDeckCode },
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: {
      chooseActive: [{ characterDefId: deck.characters[0], reason: "first active" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill" },
        reason: "use skill",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "declare end",
      },
    ],
    fallback: { policy: "conservative" },
  }
  const planId = computePlanId(base)
  return { ...base, planId }
}

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..")
}

describe("validateLiveH2hConfig", () => {
  const validSingle = {
    planFile: "plan.json",
    games: 2,
    seedBase: 1000,
    alternateFirstPlayer: true,
    seatPairs: true,
    gameVersion: "v4.0.0",
    outDir: "out",
    live: { mode: "llm-agent", model: "deepseek-flash" },
  }

  it("accepts valid single and suite configs", () => {
    expect(validateLiveH2hConfig(validSingle)).toEqual({
      kind: "single",
      errors: [],
      warnings: [],
    })

    const suiteRes = validateLiveH2hConfig({
      suiteId: "s1",
      gameVersion: "v4.0.0",
      outDir: "out-suite",
      live: { mode: "opencode", model: "GLM-5" },
      matchups: [
        {
          id: "m1",
          portfolio: "p.json",
          games: 2,
          seedBase: 1000,
          alternateFirstPlayer: true,
          seatPairs: true,
        },
      ],
    })
    expect(suiteRes.kind).toBe("suite")
    expect(suiteRes.errors).toEqual([])
  })

  it("rejects invalid fields cleanly", () => {
    expect(validateLiveH2hConfig({ ...validSingle, outDir: "" }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, portfolio: "p.json" }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, alternateFirstPlayer: false }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, games: 3 }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, live: { mode: "invalid" } }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, live: { mode: "llm-agent" } }).errors.length).toBeGreaterThan(0)
    expect(validateLiveH2hConfig({ ...validSingle, gameVersion: "v99.0.0" }).errors.length).toBeGreaterThan(0)
  })
})

describe("parseLiveLlmJsonlMetrics", () => {
  it("sums opening + main llm_response usage, cached/reasoning tokens, tool errors, and auto-remediations", () => {
    const jsonl = [
      JSON.stringify({
        type: "llm_response",
        phase: "opening",
        elapsed_ms: 1200,
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          total_tokens: 1100,
          prompt_tokens_details: { cached_tokens: 400 },
          completion_tokens_details: { reasoning_tokens: 60 },
        },
      }),
      JSON.stringify({
        type: "llm_response",
        elapsed_ms: 2300,
        usage: {
          prompt_tokens: 2000,
          completion_tokens: 200,
          total_tokens: 2200,
          cached_tokens: 1500,
          reasoning_tokens: 120,
        },
      }),
      JSON.stringify({ type: "tool_result", tool: "choose_action", is_error: false }),
      JSON.stringify({ type: "tool_result", tool: "choose_action", is_error: true }),
      JSON.stringify({ type: "tool_error", tool: "wait_for_my_turn" }),
      JSON.stringify({ type: "auto_remediate", reason: "3 consecutive errors" }),
    ].join("\n")

    const m = parseLiveLlmJsonlMetrics(jsonl, { isContent: true })
    expect(m).toEqual({
      llmCalls: 2,
      promptTokens: 3000,
      completionTokens: 300,
      totalTokens: 3300,
      cachedTokens: 1900,
      reasoningTokens: 180,
      toolCalls: 3,
      toolErrors: 2,
      autoRemediations: 1,
      totalLlmLatencyMs: 3500,
      hasUsage: true,
    })
  })
})

describe("buildOpencodePerGameConfig", () => {
  it("patches .opencode agent templates without mutating the source object", () => {
    const root = repoRoot()
    const p0Raw = JSON.parse(readFileSync(join(root, ".opencode/opencode-p0-agent.json"), "utf-8")) as Record<string, unknown>
    const p1Raw = JSON.parse(readFileSync(join(root, ".opencode/opencode-p1-agent.json"), "utf-8")) as Record<string, unknown>

    const patched0 = buildOpencodePerGameConfig(p0Raw, {
      liveSide: 0,
      bridgeUrl: "http://127.0.0.1:4567",
      toolExposureMode: "direct-action",
      model: "deepseek-v4.1-flash-1017",
    })
    const patched1 = buildOpencodePerGameConfig(p1Raw, {
      liveSide: 1,
      bridgeUrl: "http://127.0.0.1:4568",
      toolExposureMode: "fragmented-decision",
    })

    expect(patched0.model).toBe("deepseek-v4.1-flash-1017")
    const cmd0 = ((patched0.mcp as Record<string, { command: string[] }>)["genius-invokation-p0"]!).command
    expect(cmd0).toContain("http://127.0.0.1:4567")
    expect(cmd0).toContain("--who")
    expect(cmd0).toContain("0")

    const mcp1 = (patched1.mcp as Record<string, { command: string[]; environment: Record<string, string> }>)["genius-invokation-p1"]!
    expect(mcp1.command).toContain("http://127.0.0.1:4568")
    expect(mcp1.command).toContain("fragmented-decision")
    expect(mcp1.environment.MCP_TOOL_EXPOSURE_MODE).toBe("fragmented-decision")

    // Source templates remain untouched
    const origCmd0 = ((p0Raw.mcp as Record<string, { command: string[] }>)["genius-invokation-p0"]!).command
    expect(origCmd0).toContain("http://localhost:3901")
  })
})

describe("statistics & Markdown/LaTeX report formatting", () => {
  it("computes Wilson 95% CI, paired seed summary, and suite Markdown + LaTeX report", () => {
    const [lo, hi] = wilson95Interval(8, 10)
    expect(lo).toBeGreaterThan(0.45)
    expect(hi).toBeLessThan(0.96)

    const mkRow = (seed: number, planSide: 0 | 1, compiledWon: boolean, liveWon: boolean): LiveH2hGameRow => ({
      gameDir: `game-${seed}-${planSide}`,
      index: 0,
      seed,
      planSide,
      liveSide: (1 - planSide) as 0 | 1,
      winner: compiledWon ? planSide : liveWon ? ((1 - planSide) as 0 | 1) : null,
      compiledWon,
      liveWon,
      isDraw: !compiledWon && !liveWon,
      rounds: 6,
      coverage: 1,
      choiceCoverage: 1,
      fallbackRate: 0,
      gameWallMs: 1000,
      compiledDecisionMs: 20,
      liveDecisionMs: 950,
      liveDecisions: 10,
      liveIoErrors: 0,
      liveRejectedCommands: 0,
      llmMetrics: {
        llmCalls: 10,
        promptTokens: 10000,
        completionTokens: 500,
        totalTokens: 10500,
        cachedTokens: 5000,
        reasoningTokens: 200,
        toolCalls: 12,
        toolErrors: 0,
        autoRemediations: 0,
        totalLlmLatencyMs: 900,
        hasUsage: true,
      },
      error: null,
    })

    const paired = summarizePairedSeeds([
      mkRow(1, 0, true, false),
      mkRow(1, 1, true, false),
      mkRow(2, 0, true, false),
      mkRow(2, 1, false, true),
    ])
    expect(paired).toEqual({
      totalSeeds: 2,
      completeSeeds: 2,
      compiledSweep: 1,
      split: 1,
      liveSweep: 0,
      incomplete: 0,
      meanPairedWinRateDiff: 0.5,
    })

    const matchup: LiveH2hMatchupSummary = {
      schemaVersion: "plan-vs-live-h2h/1",
      generatedAt: "2026-12-02T00:00:00.000Z",
      matchupId: "d0-vs-d1",
      label: "d0 vs d1",
      gameVersion: "v4.0.0",
      planId: "plan123",
      portfolioId: null,
      routing: null,
      compiledDeckCode: DECK_D0,
      opponentDeckCode: DECK_D1,
      opponentDeckLabel: "d1",
      liveBackend: { mode: "llm-agent", model: "deepseek-flash", toolExposureMode: "direct-action" },
      games: 4,
      completedGames: 4,
      errorGames: 0,
      winsCompiled: 3,
      winsLive: 1,
      draws: 0,
      compiledWinRate: 0.75,
      compiledWinRateCi95: wilson95Interval(3, 4),
      liveWinRate: 0.25,
      liveWinRateCi95: wilson95Interval(1, 4),
      perSeat: {
        side0: { games: 2, wins: 2, losses: 0, draws: 0 },
        side1: { games: 2, wins: 1, losses: 1, draws: 0 },
      },
      pairedSeatSummary: paired,
      avgRounds: 6,
      avgCoverage: 1,
      avgChoiceCoverage: 1,
      fallbackRate: 0,
      medianGameWallMs: 1000,
      medianCompiledDecisionMs: 20,
      medianLiveDecisionMs: 950,
      totalLlmCalls: 40,
      medianLlmCallsPerGame: 10,
      totalPromptTokens: 40000,
      totalCompletionTokens: 2000,
      totalTokens: 42000,
      totalCachedTokens: 20000,
      totalReasoningTokens: 800,
      medianTokensPerGame: 10500,
      totalToolCalls: 48,
      totalToolErrors: 0,
      totalAutoRemediations: 0,
      totalLiveIoErrors: 0,
      totalLiveRejectedCommands: 0,
      perGame: [],
    }
    const suite: LiveH2hSuiteSummary = {
      schemaVersion: "plan-vs-live-h2h-suite/1",
      generatedAt: "2026-12-02T00:00:00.000Z",
      suiteId: "nesy-test",
      gameVersion: "v4.0.0",
      outDir: "out",
      liveBackend: { mode: "llm-agent", model: "deepseek-flash" },
      totalMatchups: 1,
      totalGames: 4,
      errorGames: 0,
      winsCompiled: 3,
      winsLive: 1,
      draws: 0,
      compiledWinRate: 0.75,
      compiledWinRateCi95: wilson95Interval(3, 4),
      medianCompiledDecisionMs: 20,
      medianLiveDecisionMs: 950,
      totalLlmCalls: 40,
      totalTokens: 42000,
      totalToolErrors: 0,
      matchups: [matchup],
    }

    const md = formatLiveH2hSuiteReportMarkdown(suite)
    expect(md).toContain("| d0-vs-d1 |")
    expect(md).toContain("\\begin{tabular}")
    expect(md).toContain("\\texttt{d0-vs-d1}")
  })
})

describe("runLiveH2hMatchup & planLiveH2hDryRun (zero LLM)", () => {
  let tempDir: string
  let origCwd: string

  beforeEach(() => {
    origCwd = process.cwd()
    tempDir = mkdtempSync(join(tmpdir(), "gi-live-h2h-test-"))
    process.chdir(tempDir)
  })

  afterEach(() => {
    process.chdir(origCwd)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it("runs paired seats (seatPairs=true) end-to-end against external MCP driver and emits all artifacts", async () => {
    const plan = buildValidPlan(DECK_D0, DECK_D1)
    const planPath = join(tempDir, "plan.json")
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf-8")

    const outDir = join(tempDir, "h2h-out")
    const cfg: LiveH2hMatchupConfig = {
      id: "d0-vs-d1-paired",
      planFile: planPath,
      opponentDeckCode: DECK_D1,
      games: 2,
      seedBase: 93006200,
      alternateFirstPlayer: true,
      seatPairs: true,
      gameVersion: "v4.0.0",
      outDir,
      live: { mode: "external" },
    }

    const summary = await runLiveH2hMatchup(cfg, {
      baseDir: tempDir,
      onBridgeReady: ({ bridge, slot }) =>
        driveLiveSeatWithMcpTools(bridge.url, (1 - slot.planSide) as 0 | 1).then(() => undefined),
    })

    expect(summary.games).toBe(2)
    expect(summary.completedGames).toBe(2)
    expect(summary.errorGames).toBe(0)
    expect(summary.perSeat.side0.games).toBe(1)
    expect(summary.perSeat.side1.games).toBe(1)
    expect(summary.pairedSeatSummary.completeSeeds).toBe(1)
    expect(summary.winsCompiled + summary.winsLive + summary.draws).toBe(2)

    expect(existsSync(join(outDir, "plan.side0.json"))).toBe(true)
    expect(existsSync(join(outDir, "summary.json"))).toBe(true)
    expect(existsSync(join(outDir, "h2h_summary.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0001", "plan_trace.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0001", "game_state_log.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0001", "live_bridge_metrics.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0002", "plan_trace.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0002", "game_state_log.json"))).toBe(true)
    expect(existsSync(join(outDir, "game-0002", "live_bridge_metrics.json"))).toBe(true)

    const diskSummary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf-8")) as {
      seatPairs?: boolean
      perSeat?: { side0: { games: number }; side1: { games: number } }
    }
    expect(diskSummary.seatPairs).toBe(true)
    expect(diskSummary.perSeat?.side0.games).toBe(1)
    expect(diskSummary.perSeat?.side1.games).toBe(1)
  }, 45_000)

  it("planLiveH2hDryRun validates config and expands slots without running games", async () => {
    const plan = buildValidPlan(DECK_D0, DECK_D1)
    const planPath = join(tempDir, "plan.json")
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf-8")

    const cfgPath = join(tempDir, "h2h.json")
    writeFileSync(cfgPath, JSON.stringify({
      id: "dry-run-cell",
      planFile: planPath,
      games: 2,
      seedBase: 93006300,
      alternateFirstPlayer: true,
      seatPairs: true,
      outDir: join(tempDir, "should-not-exist"),
      live: { mode: "llm-agent", model: "deepseek-v4.1-flash-1017" },
    }), "utf-8")

    const dry = await planLiveH2hDryRun(cfgPath, { baseDir: tempDir })
    expect(dry.valid).toBe(true)
    expect(dry.totalGames).toBe(2)
    expect(dry.plannedMatchups[0]?.slots).toEqual([
      { index: 0, seed: 93006300, planSide: 0 },
      { index: 1, seed: 93006300, planSide: 1 },
    ])
    expect(existsSync(join(tempDir, "should-not-exist"))).toBe(false)
  })
})
