// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest"
import type { TemporalTelemetryGame, TemporalTelemetryStep } from "./temporal-telemetry.js"
import {
  executeV3TelemetryQuery,
  formatV3TelemetryPush,
  parseV3TelemetryCommand,
  V3_TELEMETRY_MAX_CHARS,
} from "./v3-telemetry.js"
import { createV3SandboxCorrection } from "./cli/v3-sandbox-correction.js"
import { runAgentLoop } from "./cli/agent-loop.js"

function step(seq: number, round: number, firedBranchId: string | null, extra?: Partial<TemporalTelemetryStep>): TemporalTelemetryStep {
  return { seq, round, phase: "action", firedBranchId, ...extra }
}

function game(
  gameId: string,
  outcome: TemporalTelemetryGame["outcome"],
  opponent: string,
  steps: TemporalTelemetryStep[],
): TemporalTelemetryGame {
  return { gameId, planId: "plan-a", opponent, outcome, steps }
}

const corpus: TemporalTelemetryGame[] = [
  game("a1", "win", "train-a", [step(1, 1, "mixed"), step(2, 2, "filler")]),
  game("a2", "win", "train-a", [step(1, 1, "mixed"), step(2, 2, "filler")]),
  game("a3", "loss", "train-a", [step(1, 1, "filler"), step(2, 2, "mixed")]),
  game("a4", "loss", "train-a", [step(1, 1, "filler"), step(2, 2, "mixed")]),
  game("b1", "loss", "train-b", [step(1, 1, "mixed"), step(2, 2, "filler")]),
  game("b2", "loss", "train-b", [step(1, 1, "mixed"), step(2, 2, "filler")]),
  game("b3", "win", "train-b", [step(1, 1, "filler"), step(2, 2, "mixed")]),
  game("b4", "win", "train-b", [step(1, 1, "filler"), step(2, 2, "mixed")]),
  game("shadow", "win", "train-a", [
    step(1, 0, "general:opening:0"),
    step(2, 0, "general:opening:0"),
    step(3, 1, "winner", { matchedBranches: [{ branchId: "covered", shadowedBy: "winner" }] }),
    step(4, 1, "fallback", { matchedBranches: [{ branchId: "infeasible" }] }),
    step(5, 1, "setup", { intentId: "setup", intentTransition: "entry" }),
    step(6, 1, "setup", { intentId: "setup" }),
  ]),
]

const thresholds = {
  minSampleGames: 2,
  temporalDeltaThreshold: 0.15,
  shadowMinMatched: 1,
  shadowRateThreshold: 0.7,
  oscillationMinOccurrences: 1,
  opponentConflictThreshold: 0.15,
  divergenceMinGamesPerOutcome: 1,
}

describe("read-only E_r telemetry query tools", () => {
  it("validates a closed command schema and enforces the global character cap", () => {
    expect(parseV3TelemetryCommand({ action: "sandbox", tool: "query_temporal_aliasing", branchId: "mixed", opponent: "train-a" })).toMatchObject({ ok: true })
    expect(parseV3TelemetryCommand({ action: "sandbox", tool: "query_temporal_aliasing", runDir: "secret" })).toMatchObject({ ok: false })
    expect(parseV3TelemetryCommand({ action: "sandbox", tool: "query_temporal_aliasing", maxChars: V3_TELEMETRY_MAX_CHARS + 1 })).toMatchObject({ ok: false })
  })

  it("returns delta_p and per-bucket sample_games with branch and opponent filters", () => {
    const parsed = parseV3TelemetryCommand({ action: "sandbox", tool: "query_temporal_aliasing", branchId: "mixed", opponent: "train-a" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const text = executeV3TelemetryQuery(corpus, parsed.command, thresholds)
    expect(text).toContain("delta_p=0.400/-0.500")
    expect(text).toContain("sample_games=2/2")
    expect(text).toContain("opponent=train-a")
    expect(text).not.toContain("train-b")
  })

  it("separates real shadowers from thenMiss and removes opening:0 pseudo oscillations", () => {
    const parsed = parseV3TelemetryCommand({ action: "sandbox", tool: "query_shadowing_and_oscillation" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const text = executeV3TelemetryQuery(corpus, parsed.command, thresholds)
    expect(text).toContain("topShadowers=winner(1)")
    expect(text).toContain("thenMiss-dominated / infeasible")
    expect(text).toContain("opening:0 excluded")
    expect(text).not.toContain("self_loop general:opening:0")
    expect(text).toContain("first_entry_round=1.000")
    expect(text).toContain("mean_dwell_steps=2.000")
  })

  it("returns cross-opponent conflicts, fork rounds and bounded push output", () => {
    const parsed = parseV3TelemetryCommand({ action: "sandbox", tool: "query_subtree_conflicts" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const text = executeV3TelemetryQuery(corpus, parsed.command, thresholds)
    expect(text).toContain("Opponent conflict table")
    expect(text).toContain("train-a")
    expect(text).toContain("train-b")
    expect(text).toContain("Jensen-Shannon divergence")
    const push = formatV3TelemetryPush(corpus, thresholds)
    expect(push.length).toBeLessThan(V3_TELEMETRY_MAX_CHARS)
    expect(push).toContain("thenMiss-dominated")
    const bounded = executeV3TelemetryQuery(corpus, { ...parsed.command, topK: 10, maxChars: 80 }, thresholds)
    expect(bounded.length).toBeLessThanOrEqual(80)
  })

  it("drills into a branch beyond the global Top-K before truncating", () => {
    const branches = Array.from({ length: 11 }, (_, index) => `b${String(index).padStart(2, "0")}`)
    const crowded = branches.flatMap((branch) => [
      game(`${branch}-w1`, "win", "train-a", [step(1, 1, branch), step(2, 2, `${branch}-filler`)]),
      game(`${branch}-w2`, "win", "train-a", [step(1, 1, branch), step(2, 2, `${branch}-filler`)]),
      game(`${branch}-l1`, "loss", "train-a", [step(1, 1, `${branch}-filler`), step(2, 2, branch)]),
      game(`${branch}-l2`, "loss", "train-a", [step(1, 1, `${branch}-filler`), step(2, 2, branch)]),
    ])
    const parsed = parseV3TelemetryCommand({ action: "sandbox", tool: "query_temporal_aliasing", branchId: "b10" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const text = executeV3TelemetryQuery(crowded, parsed.command, thresholds)
    expect(text).toContain("b10 R1/R2")
    expect(text).not.toContain("b00 R1/R2")
  })
})

describe("telemetry split-pool budget and audit", () => {
  it("legacy prob arms do not gain zero-valued telemetry sidecar keys", async () => {
    const handler = createV3SandboxCorrection({ deckCode: "fixture", gameVersion: "fixture", draft: () => null, probTools: true, maxCalls: 0 })
    const outcome = await runAgentLoop<{ done: boolean }>({
      label: "reflect", system: "fixture", initialUser: "fixture", maxTurns: 1, moduleBudget: 0, perTurnModuleLimit: 0,
      llm: { maxTokens: 1, temperature: 0, thinking: false, stream: false },
      resolveModules: async () => [],
      check: (_action, payload) => ({ ok: true, issues: [], result: payload as { done: boolean } }),
      applySandbox: (raw, pos) => handler.apply(raw, pos),
      sandboxCorrection: { max: 0, probMax: 0 },
      responder: async () => ({ content: JSON.stringify({ action: "final", result: { done: true } }), finishReason: "stop" }),
    })
    expect(outcome.status).toBe("final")
    expect(outcome.stats.sandbox).not.toHaveProperty("telemetryCorMax")
    expect(outcome.stats.sandbox).not.toHaveProperty("telemetryCorGranted")
  })

  it("accepts at most two queries without consuming ruleCOR or probCalls", async () => {
    const handler = createV3SandboxCorrection({
      deckCode: "fixture",
      gameVersion: "fixture",
      draft: () => null,
      telemetryTools: true,
      telemetryGames: corpus,
      maxCalls: 0,
      probTools: true,
      probMaxCalls: 0,
    })
    const first = await handler.apply({ action: "sandbox", tool: "query_temporal_aliasing", maxChars: 80 }, { turn: 1 })
    const second = await handler.apply({ action: "sandbox", tool: "query_shadowing_and_oscillation" }, { turn: 2 })
    const third = await handler.apply({ action: "sandbox", tool: "query_subtree_conflicts" }, { turn: 3 })
    expect(first.ok).toBe(true)
    expect(first.feedback.length).toBeLessThanOrEqual(80)
    expect(second.ok).toBe(true)
    expect(third.ok).toBe(false)
    expect(third.feedback).toContain("telemetry budget exhausted (2/2)")
    expect(handler.snapshot()).toMatchObject({
      maxCalls: 0,
      callsUsed: 0,
      probCallsUsed: 0,
      telemetryCallsUsed: 2,
      telemetryToolCalls: { query_temporal_aliasing: 1, query_shadowing_and_oscillation: 1, query_subtree_conflicts: 0 },
    })
    expect(handler.snapshot().repairAudit.executed).toBe(0)
  })

  it("grants independent agent-loop turns and records telemetryCorGranted", async () => {
    const handler = createV3SandboxCorrection({
      deckCode: "fixture",
      gameVersion: "fixture",
      draft: () => null,
      telemetryTools: true,
      telemetryGames: corpus,
      maxCalls: 0,
    })
    const replies = [
      JSON.stringify({ action: "sandbox", tool: "query_temporal_aliasing" }),
      JSON.stringify({ action: "sandbox", tool: "query_subtree_conflicts" }),
      JSON.stringify({ action: "final", result: { done: true } }),
    ]
    const outcome = await runAgentLoop<{ done: boolean }>({
      label: "reflect",
      system: "fixture",
      initialUser: "fixture",
      maxTurns: 1,
      moduleBudget: 0,
      perTurnModuleLimit: 0,
      llm: { maxTokens: 1, temperature: 0, thinking: false, stream: false },
      resolveModules: async () => [],
      check: (_action, payload) => ({ ok: true, issues: [], result: payload as { done: boolean } }),
      applySandbox: (raw, pos) => handler.apply(raw, pos),
      sandboxCorrection: { max: 0, telemetryMax: 2 },
      responder: async () => ({ content: replies.shift()!, finishReason: "stop" }),
    })
    expect(outcome.status, outcome.stats.error).toBe("final")
    expect(outcome.stats.sandbox).toMatchObject({ corMax: 2, corGranted: 2, telemetryCorMax: 2, telemetryCorGranted: 2, callsAccepted: 2 })
  })
})
