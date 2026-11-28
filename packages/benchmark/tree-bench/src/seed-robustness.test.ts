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

import { describe, expect, it } from "vitest"
import { computeSeedRobustness, SEED_ROBUSTNESS_CLAIMS } from "./seed-robustness"
import type { GameResult } from "./results"

function game(seed: number, winner: "p1" | "p2" | "draw", matchup?: string, planSide?: 0 | 1, seedCluster?: string): GameResult {
  return {
    p1: "A@v6.3/0@r0",
    p2: "B@v6.3/1@r0",
    winner,
    period: 0,
    seed,
    ...(seedCluster !== undefined ? { seedCluster } : { seedCluster: `seed:${seed}` }),
    ...(matchup !== undefined ? { matchup } : {}),
    ...(planSide !== undefined ? { planSide } : {}),
  }
}

describe("G3 descriptive seed robustness", () => {
  it("reports the 0 / 0.5 / 1 degeneracy with q10/q90, sample sizes and MDE", () => {
    const report = computeSeedRobustness([
      game(1, "p1", "m1", 0),
      game(2, "p2", "m1", 1),
      game(3, "draw", "m2", 0),
    ])
    expect(report.status).toBe("ok")
    expect(report.nPlans).toBe(1)
    const plan = report.plans[0]!
    expect(plan.seedClusters).toBe(3)
    expect(plan.games).toBe(3)
    expect(plan.degenerateSeedOutcome).toBe(true)
    expect(plan.overall.status).toBe("ok")
    expect(plan.overall.games).toBe(3)
    expect(plan.overall.seedClusters).toBe(3)
    // 逐 seed 胜率 = 1, 0, 0.5 → 排序后 0, 0.5, 1
    expect(plan.overall.q10).toBeCloseTo(0.1, 10)
    expect(plan.overall.q90).toBeCloseTo(0.9, 10)
    expect(plan.overall.clusterWinRate).toBeCloseTo(0.5, 10)
    expect(plan.overall.power!.mde80VsChance).toBeCloseTo(2.801585 * Math.sqrt(0.25 / 3), 6)
    expect(plan.overall.power!.mde80BetweenEqualPlans).toBeCloseTo(2.801585 * Math.sqrt(0.5 / 3), 6)
    expect(plan.overall.power!.insufficientVsChance).toBe(true)
    expect(plan.overall.power!.insufficientBetweenEqualPlans).toBe(true)
    expect(plan.overall.power!.insufficient).toBe(true)
    expect(plan.seedCurve.map((point) => [point.seedCluster, point.seeds, point.games])).toEqual([
      ["seed:1", [1], 1],
      ["seed:2", [2], 1],
      ["seed:3", [3], 1],
    ])
    expect(report.claims).toEqual(SEED_ROBUSTNESS_CLAIMS)
    expect(report.claims.varianceComponents).toBe("not-estimated")
    expect(report.claims.strengthStability).toBe("not-established")
    expect(report.claims.riskAdjustedRanking).toBe("not-implemented")
    expect(report.mde.note).toMatch(/提示量/)
    expect(report.degenerateNote).toMatch(/0 \/ 0\.5 \/ 1/)
  })

  it("flags insufficient when the two-arm MDE misses the target even if the one-arm MDE passes", () => {
    // n=60: mde80VsChance≈18.1pp ≤ 20pp，mde80BetweenEqualPlans≈25.6pp > 20pp
    const report = computeSeedRobustness(
      Array.from({ length: 60 }, (_, i) => game(i + 1, i % 2 === 0 ? "p1" : "p2", "m1", 0)),
      { targetDifference: 0.2 },
    )
    const power = report.plans[0]!.overall.power!
    expect(power.mde80VsChance!).toBeLessThanOrEqual(0.2)
    expect(power.mde80BetweenEqualPlans!).toBeGreaterThan(0.2)
    expect(power.insufficientVsChance).toBe(false)
    expect(power.insufficientBetweenEqualPlans).toBe(true)
    expect(power.insufficient).toBe(true)
    expect(report.warnings.join("\n")).toMatch(/两等样本臂.*功效不足/)
  })

  it("stratifies by matchup and seat, and reports n/a with sample sizes when a stratum has one seed", () => {
    const report = computeSeedRobustness([
      game(1, "p1", "m1", 0),
      game(2, "p2", "m1", 0),
      game(3, "p1", "m1", 1),
      game(4, "p2", "m2", 0),
    ])
    const plan = report.plans[0]!
    const m1 = plan.byMatchup.find((stratum) => stratum.matchup === "m1")!
    expect(m1.status).toBe("ok")
    expect(m1.seedClusters).toBe(3)
    expect(m1.games).toBe(3)
    expect(m1.seat).toBeNull()
    const m2 = plan.byMatchup.find((stratum) => stratum.matchup === "m2")!
    expect(m2.status).toBe("n/a")
    expect(m2.reason).toBe("insufficient-seed-clusters")
    expect(m2.games).toBe(1)
    expect(m2.seedClusters).toBe(1)
    expect(m2.q10).toBeNull()
    expect(m2.q90).toBeNull()
    expect(m2.power!.mde80VsChance).not.toBeNull()

    const seat0 = plan.bySeat.find((stratum) => stratum.seat === 0)!
    expect(seat0.games).toBe(3)
    expect(seat0.matchup).toBeNull()
    const seat1 = plan.bySeat.find((stratum) => stratum.seat === 1)!
    expect(seat1.games).toBe(1)

    const combo = plan.byMatchupSeat.find((stratum) => stratum.matchup === "m1" && stratum.seat === 0)!
    expect(combo.games).toBe(2)
  })

  it("marks missing matchup / planSide strata n/a instead of inferring them", () => {
    const report = computeSeedRobustness([
      game(1, "p1"),
      game(2, "p2"),
    ])
    const plan = report.plans[0]!
    expect(plan.byMatchup).toHaveLength(1)
    expect(plan.byMatchup[0]!.matchup).toBeNull()
    expect(plan.byMatchup[0]!.status).toBe("n/a")
    expect(plan.byMatchup[0]!.reason).toBe("missing-matchup")
    expect(plan.bySeat[0]!.seat).toBeNull()
    expect(plan.bySeat[0]!.reason).toBe("missing-plan-side")
    expect(plan.byMatchupSeat[0]!.reason).toBe("missing-matchup-or-plan-side")
  })

  it("reports the whole report n/a when any row is missing seedCluster", () => {
    const raw = game(1, "p1", "m1", 0)
    delete raw.seedCluster
    const report = computeSeedRobustness([raw, game(2, "p2", "m1", 0)])
    expect(report.status).toBe("n/a")
    expect(report.reason).toBe("missing-seed-cluster")
    expect(report.plans).toHaveLength(0)
    expect(report.nGames).toBe(2)
    expect(report.warnings.join("\n")).toMatch(/缺少 seedCluster/)
  })
})
