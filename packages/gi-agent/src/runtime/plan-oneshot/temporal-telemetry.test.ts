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
import {
  aggregateTemporalTelemetry,
  estimateTemporalSummaryTokens,
  formatTemporalTelemetrySummary,
  jensenShannonDivergence,
  temporalRoundBucketOf,
  type TemporalTelemetryGame,
  type TemporalTelemetryStep,
} from "./temporal-telemetry.js"

function step(
  seq: number,
  round: number,
  firedBranchId: string | null,
  extra?: Partial<TemporalTelemetryStep>,
): TemporalTelemetryStep {
  return { seq, round, phase: round === 0 ? "initHands" : "action", firedBranchId, ...extra }
}

function game(
  gameId: string,
  outcome: TemporalTelemetryGame["outcome"],
  steps: TemporalTelemetryStep[],
  opponent = "train",
): TemporalTelemetryGame {
  return { gameId, planId: "plan-a", opponent, outcome, runId: "synthetic", steps }
}

function stat(report: ReturnType<typeof aggregateTemporalTelemetry>, branch: string, bucket: "R1" | "R2" | "R3+") {
  const row = report.bucketStats.find((candidate) => candidate.branch_id === branch && candidate.round_bucket === bucket)
  expect(row).toBeDefined()
  return row!
}

describe("temporal bucket statistics", () => {
  it("uses unique fired games and the reached-bucket baseline for centered delta", () => {
    const games = [
      game("g1", "win", [step(1, 1, "b", { matchedBranches: [{ branchId: "b", shadowedBy: "a" }] })]),
      game("g2", "win", [step(1, 1, "b", { matchedBranches: [{ branchId: "b", shadowedBy: "a" }] })]),
      game("g3", "loss", [step(1, 1, "a", { matchedBranches: [{ branchId: "b", shadowedBy: "a" }] })]),
      game("g4", "loss", [step(1, 1, "a", { matchedBranches: [{ branchId: "b", shadowedBy: "a" }] })]),
    ]
    const report = aggregateTemporalTelemetry(games, { minSampleGames: 2, shadowMinMatched: 2 })
    const row = stat(report, "b", "R1")
    expect(row.matched_count).toBe(4)
    expect(row.fired_count).toBe(2)
    expect(row.shadowed_rate).toBe(0.5)
    expect(row.top_shadowing_branches).toEqual([{ branch_id: "a", count: 4 }])
    expect(row.phase_distribution).toEqual({ action: 4 })
    expect(row.sample_games).toBe(2)
    expect(row.cond_win_rate).toBe(1)
    expect(row.bucket_sample_games).toBe(4)
    expect(row.bucket_win_rate).toBe(0.5)
    expect(row.delta_p).toBe(0.5)
    expect(report.scapegoatComparison.raw_alarm_count).toBe(1)
    expect(report.highShadowing).toHaveLength(0)
    expect(temporalRoundBucketOf(0)).toBe("R1")
    expect(temporalRoundBucketOf(1)).toBe("R1")
    expect(temporalRoundBucketOf(2)).toBe("R2")
    expect(temporalRoundBucketOf(9)).toBe("R3+")
  })

  it("separates absolute low-win-rate alarms from centered scapegoat alarms", () => {
    const games = [
      game("g1", "win", [step(1, 1, "rescue")]),
      game("g2", "loss", [step(1, 1, "rescue")]),
      game("g3", "loss", [step(1, 1, "bad")]),
      game("g4", "loss", [step(1, 1, "bad")]),
    ]
    const report = aggregateTemporalTelemetry(games, { minSampleGames: 2 })
    expect(stat(report, "rescue", "R1").delta_p).toBe(0.25)
    expect(stat(report, "bad", "R1").delta_p).toBe(-0.25)
    expect(report.scapegoatComparison.raw_alarm_count).toBe(2)
    expect(report.scapegoatComparison.centered_alarm_count).toBe(1)
    expect(report.scapegoatComparison.raw_only_alarm_count).toBe(1)
    expect(report.scapegoatComparison.raw_only_examples[0].branch_id).toBe("rescue")
  })

  it("filters temporal aliasing by per-bucket sample minima and delta separation", () => {
    const games = [
      game("g1", "win", [step(1, 1, "mixed"), step(2, 2, "filler-g1")]),
      game("g2", "win", [step(1, 1, "mixed"), step(2, 2, "filler-g2")]),
      game("g3", "loss", [step(1, 1, "filler-g3"), step(2, 2, "mixed")]),
      game("g4", "loss", [step(1, 1, "filler-g4"), step(2, 2, "mixed")]),
      game("g5", "win", [step(1, 1, "filler-g5"), step(2, 2, "filler-g5")]),
      game("g6", "win", [step(1, 1, "filler-g6"), step(2, 2, "filler-g6")]),
      game("g7", "loss", [step(1, 1, "filler-g7"), step(2, 2, "filler-g7")]),
      game("g8", "loss", [step(1, 1, "filler-g8"), step(2, 2, "filler-g8")]),
    ]
    const report = aggregateTemporalTelemetry(games, { minSampleGames: 2, temporalDeltaThreshold: 0.15 })
    expect(report.temporalAliases).toHaveLength(1)
    expect(report.temporalAliases[0]).toMatchObject({
      ruleKey: "mixed", left_bucket: "R1", right_bucket: "R2",
      left_delta_p: 0.5, right_delta_p: -0.5, delta_difference: 1,
      left_sample_games: 2, right_sample_games: 2,
    })
    const filtered = aggregateTemporalTelemetry(games, { minSampleGames: 3 })
    expect(filtered.temporalAliases).toHaveLength(0)
  })

  it("emits high-shadowing alerts with the leading static shadowers", () => {
    const games = Array.from({ length: 4 }, (_, index) => game(`g${index}`, index < 2 ? "win" : "loss", [
      step(1, 1, "winner", {
        matchedBranches: [
          { branchId: "winner" },
          { branchId: "covered", shadowedBy: "winner" },
          { branchId: "covered", shadowedBy: "winner" },
        ],
      }),
    ]))
    const report = aggregateTemporalTelemetry(games, { shadowMinMatched: 2, shadowRateThreshold: 0.7 })
    expect(report.highShadowing).toHaveLength(1)
    expect(report.highShadowing[0]).toMatchObject({
      ruleKey: "covered", matched_count: 8, fired_count: 0,
      shadowed_rate: 1, top_shadowing_branches: [{ branch_id: "winner", count: 8 }],
    })
  })

  it("separates thenMiss-dominated candidates from real priority shadowing", () => {
    const games = [
      ...Array.from({ length: 2 }, (_, index) => game(`shadowed-${index}`, "win", [
        step(1, 1, "winner", { matchedBranches: [{ branchId: "covered", shadowedBy: "winner" }] }),
      ])),
      ...Array.from({ length: 2 }, (_, index) => game(`miss-${index}`, "loss", [
        step(1, 1, "fallback", { matchedBranches: [{ branchId: "infeasible" }] }),
      ])),
    ]
    const report = aggregateTemporalTelemetry(games, { shadowMinMatched: 2, shadowRateThreshold: 0.7 })
    expect(report.highShadowing.map((row) => row.ruleKey)).toEqual(["covered"])
    expect(report.thenMissDominated.map((row) => row.ruleKey)).toEqual(["infeasible"])
    expect(report.thenMissDominated[0]?.top_shadowing_branches).toEqual([])
    expect(report.alertTotals).toMatchObject({ highShadowing: 1, thenMissDominated: 1 })
    const summary = formatTemporalTelemetrySummary(report)
    expect(summary.text).toContain("## Priority-shadowed branches")
    expect(summary.text).toContain("## thenMiss-dominated / infeasible candidates")
    expect(summary.text).toContain("inspect candidate feasibility, not priority")
    expect(summary.included).toMatchObject({ highShadowing: 1, thenMissDominated: 1 })
  })
})

describe("short-cycle and intent profiles", () => {
  it("uses adjacent complete decision sequences for self loops, cycles and intent switches", () => {
    const games = [game("g1", "win", [
      step(1, 1, "a", { intentId: "setup" }),
      step(2, 1, "a", { intentId: "setup" }),
      step(3, 2, "b", { intentId: "burst" }),
      step(4, 2, "a", { intentId: "setup" }),
    ])]
    const report = aggregateTemporalTelemetry(games, { oscillationMinOccurrences: 1 })
    expect(report.oscillations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "self_loop", ruleKey: "a", count: 1 }),
      expect.objectContaining({ kind: "two_step_cycle", ruleKey: "b", otherKey: "a", count: 1 }),
      expect.objectContaining({ kind: "intent_switch", ruleKey: "setup", otherKey: "burst", count: 1 }),
      expect.objectContaining({ kind: "intent_switch", ruleKey: "burst", otherKey: "setup", count: 1 }),
    ]))
    expect(report.oscillations.find((row) => row.kind === "two_step_cycle")?.rounds).toEqual([{ round: 2, count: 1 }])
  })

  it("excludes opening:0 pseudo loops before Top-K aggregation, including layered keys", () => {
    const games = [game("g1", "win", [
      step(1, 0, "opening:0"),
      step(2, 0, "general:opening:0"),
      step(3, 0, "single:train:opening:0"),
      step(4, 0, "opening:0"),
      step(5, 1, "a"),
      step(6, 1, "a"),
      step(7, 1, "b"),
      step(8, 1, "a"),
    ])]
    const report = aggregateTemporalTelemetry(games, { oscillationMinOccurrences: 1, topK: 10 })
    expect(report.oscillations).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "self_loop", ruleKey: "a", count: 1 }),
      expect.objectContaining({ kind: "two_step_cycle", ruleKey: "b", otherKey: "a", count: 1 }),
    ]))
    expect(report.oscillations.some((row) => /(?:^|:)opening:0$/.test(row.ruleKey)
      || (row.otherKey !== null && /(?:^|:)opening:0$/.test(row.otherKey)))).toBe(false)
    expect(report.alertTotals.oscillations).toBe(2)
  })

  it("computes first entry, dwell episodes, script completion and interruption rounds", () => {
    const games = [
      game("g1", "win", [
        step(1, 1, "a", { intentId: "setup", intentTransition: "entry" }),
        step(2, 1, "b", { intentId: "setup", scriptEvents: [{ event: "advance" }] }),
        step(3, 2, "c", { intentId: "setup", scriptEvents: [{ event: "exhausted" }] }),
        step(4, 2, "d", { intentId: null }),
      ]),
      game("g2", "loss", [
        step(1, 3, "a", { intentId: "setup", intentTransition: "entry" }),
        step(2, 3, "b", { intentId: "setup", scriptEvents: [{ event: "abort" }] }),
      ]),
    ]
    const report = aggregateTemporalTelemetry(games)
    expect(report.intentProfiles).toHaveLength(1)
    expect(report.intentProfiles[0]).toMatchObject({
      intentId: "setup", first_entry_round: 2, mean_dwell_steps: 2.5,
      entry_games: 2, plan_games: 2, entry_rate: 1, dwell_episodes: 2,
      script_activations: 2, script_completions: 1, script_completion_rate: 0.5,
      script_interruptions: 1,
    })
    const second = aggregateTemporalTelemetry([
      game("g3", "loss", [
        step(1, 2, "a", { intentId: "setup", intentTransition: "entry" }),
        step(2, 4, "b", { intentId: "setup", scriptEvents: [{ event: "abort" }] }),
      ]),
    ])
    expect(second.intentProfiles[0]).toMatchObject({
      script_activations: 1, script_completions: 0, script_completion_rate: 0,
      script_interruptions: 1, interruption_round_distribution: [{ round: 4, count: 1 }],
    })
  })
})

describe("multiscale diagnostics", () => {
  it("detects significant opposite-signed opponent deltas with sample sizes", () => {
    const games = [
      game("a1", "win", [step(1, 1, "shared")], "pub-a"),
      game("a2", "win", [step(1, 1, "shared")], "pub-a"),
      game("a3", "loss", [step(1, 1, "other")], "pub-a"),
      game("a4", "loss", [step(1, 1, "other")], "pub-a"),
      game("b1", "loss", [step(1, 1, "shared")], "pub-b"),
      game("b2", "loss", [step(1, 1, "shared")], "pub-b"),
      game("b3", "win", [step(1, 1, "other")], "pub-b"),
      game("b4", "win", [step(1, 1, "other")], "pub-b"),
    ]
    const report = aggregateTemporalTelemetry(games, { minSampleGames: 2, opponentConflictThreshold: 0.15 })
    expect(report.opponentConflicts).toHaveLength(2)
    const conflict = report.opponentConflicts.find((row) => row.ruleKey === "shared")!
    expect(conflict).toMatchObject({
      ruleKey: "shared", delta_range: 1,
      positive_opponents: ["pub-a"], negative_opponents: ["pub-b"],
    })
    expect(conflict.slices.map((slice) => [slice.opponent, slice.sample_games])).toEqual([
      ["pub-a", 2], ["pub-b", 2],
    ])
  })

  it("computes JS divergence in nats and locates the divergent round", () => {
    expect(jensenShannonDivergence({ a: 1 }, { b: 1 })).toBeCloseTo(Math.log(2), 12)
    expect(jensenShannonDivergence({ a: 1 }, { a: 1 })).toBe(0)
    const games = [
      game("w1", "win", [step(1, 3, "safe", { intentId: "setup" })]),
      game("w2", "win", [step(1, 3, "safe", { intentId: "setup" })]),
      game("l1", "loss", [step(1, 3, "risky", { intentId: "burst" })]),
      game("l2", "loss", [step(1, 3, "risky", { intentId: "burst" })]),
    ]
    const report = aggregateTemporalTelemetry(games, { divergenceMinGamesPerOutcome: 2, topK: 10 })
    expect(report.divergence).toHaveLength(2)
    for (const row of report.divergence) {
      expect(row.round).toBe(3)
      expect(row.js_divergence).toBeCloseTo(Math.log(2), 12)
      expect(row.normalized_js_divergence).toBeCloseTo(1, 12)
      expect(row.win_sample_games).toBe(2)
      expect(row.loss_sample_games).toBe(2)
    }
  })
})

describe("summary budget and determinism", () => {
  it("renders Top-K only, reports budget use and never serializes the sparse matrix", () => {
    const games = [
      game("g1", "win", [step(1, 1, "mixed")]),
      game("g2", "win", [step(1, 1, "mixed")]),
      game("g3", "loss", [step(1, 2, "mixed")]),
      game("g4", "loss", [step(1, 2, "mixed")]),
    ]
    const report = aggregateTemporalTelemetry(games, { minSampleGames: 2 })
    const summary = formatTemporalTelemetrySummary(report, { maxChars: 500, topK: 1 })
    expect(summary.charCount).toBeLessThanOrEqual(500)
    expect(summary.charCount).toBe(summary.text.length)
    expect(summary.estimatedTokens).toBe(estimateTemporalSummaryTokens(summary.text))
    expect(summary.included.temporalAliases).toBeLessThanOrEqual(1)
    expect(summary.text).not.toContain("phase_distribution")
    expect(summary.text).not.toContain("\"matched_count\":")
    expect(formatTemporalTelemetrySummary(report, { maxChars: 80, topK: 1 }).truncated).toBe(true)
  })

  it("is byte-deterministic and does not mutate the input steps", () => {
    const steps = [step(2, 2, "b"), step(1, 1, "a")]
    const games = [game("g1", "win", steps)]
    const before = JSON.stringify(games)
    const first = aggregateTemporalTelemetry(games)
    const second = aggregateTemporalTelemetry(games)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(JSON.stringify(games)).toBe(before)
  })
})
