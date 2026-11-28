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
import { applyRatingPeriod, newRatedAgent } from "./glicko2"
import {
  bootstrapGlickoSeedClusters,
  buildSeedClusters,
  MIN_GLICKO_BOOTSTRAP_REPLICATES,
  replayGlickoFromInitial,
  resampleSeedClusters,
} from "./glicko-bootstrap"
import { parseGameResult } from "./results"
import type { GameResult } from "./results"

function game(overrides: Partial<GameResult> & Pick<GameResult, "p1" | "p2" | "winner">): GameResult {
  return overrides
}

const fixture: GameResult[] = [
  game({ p1: "A", p2: "B", winner: "p1", period: 0, seed: 1, seedCluster: "c0", matchup: "m:0-vs-1", planSide: 0 }),
  game({ p1: "B", p2: "A", winner: "p2", period: 0, seed: 2, seedCluster: "c1", matchup: "m:0-vs-1", planSide: 1 }),
  game({ p1: "A", p2: "B", winner: "p1", period: 1, seed: 1, seedCluster: "c0", matchup: "m:0-vs-1", planSide: 0 }),
  game({ p1: "B", p2: "A", winner: "p2", period: 1, seed: 2, seedCluster: "c1", matchup: "m:0-vs-1", planSide: 1 }),
]

describe("tree-bench result parser", () => {
  it("preserves seed / seedCluster / matchup / planSide", () => {
    const parsed = parseGameResult(
      { p1: "A", p2: "B", winner: "p1", period: 2, seed: 7, seedCluster: "c0", matchup: "v6.3:0-vs-1", planSide: 1 },
      0,
    )
    expect(parsed).toEqual({
      p1: "A",
      p2: "B",
      winner: "p1",
      period: 2,
      seed: 7,
      seedCluster: "c0",
      matchup: "v6.3:0-vs-1",
      planSide: 1,
    })
  })

  it("rejects malformed incremental fields instead of silently dropping them", () => {
    expect(() => parseGameResult({ p1: "A", p2: "B", winner: "p1", seed: 1.5 }, 0)).toThrow(/seed 非法/)
    expect(() => parseGameResult({ p1: "A", p2: "B", winner: "p1", seedCluster: "" }, 0)).toThrow(/seedCluster 非法/)
    expect(() => parseGameResult({ p1: "A", p2: "B", winner: "p1", planSide: 2 }, 0)).toThrow(/planSide 非法/)
  })
})

describe("seed-cluster resampling", () => {
  it("groups games by explicit cluster and reports missing clusters", () => {
    const built = buildSeedClusters(fixture)
    expect(built.ok).toBe(true)
    expect(built.clusters.map((cluster) => [cluster.id, cluster.games.length])).toEqual([
      ["c0", 2],
      ["c1", 2],
    ])
    const missing = buildSeedClusters([...fixture, game({ p1: "A", p2: "B", winner: "p1" })])
    expect(missing.ok).toBe(false)
    expect(missing.missing).toBe(1)
  })

  it("resamples whole clusters, never a single game out of a cluster", () => {
    const clusters = [
      { id: "a", games: [game({ p1: "A", p2: "B", winner: "p1", seedCluster: "a" }), game({ p1: "A", p2: "B", winner: "p2", seedCluster: "a" })] },
      { id: "b", games: [game({ p1: "A", p2: "B", winner: "draw", seedCluster: "b" })] },
    ]
    const seq = [0.1, 0.9]
    let i = 0
    const picked = resampleSeedClusters(clusters, () => seq[i++]!)
    expect(picked).toHaveLength(3)
    expect(picked[0]).toBe(clusters[0]!.games[0])
    expect(picked[1]).toBe(clusters[0]!.games[1])
    expect(picked[2]).toBe(clusters[1]!.games[0])
    // 抽中同一簇两次 → 该簇的全部局重复出现，不会只出现其中一局
    const twice = resampleSeedClusters(clusters, () => 0.1)
    expect(twice).toHaveLength(4)
    expect(twice[0]).toBe(clusters[0]!.games[0])
    expect(twice[1]).toBe(clusters[0]!.games[1])
    expect(twice[2]).toBe(clusters[0]!.games[0])
    expect(twice[3]).toBe(clusters[0]!.games[1])
  })
})

describe("Glicko-2 seed-cluster bootstrap", () => {
  it("replays all rating periods from initial ratings and reports a sampling CI separately from phi", () => {
    const report = bootstrapGlickoSeedClusters(fixture, ["A", "B"], { replicates: 80, seed: 7 })
    expect(report.status).toBe("ok")
    expect(report.unit).toBe("seed-cluster")
    expect(report.replay).toBe("all-rating-periods-from-initial")
    expect(report.nSeedClusters).toBe(2)
    expect(report.nPeriods).toBe(2)
    for (const player of report.players) {
      expect(player.seedClusterCI).not.toBeNull()
      expect(player.glickoPhiInterval.low).toBeCloseTo(player.mu - 2 * player.phi, 10)
      expect(player.glickoPhiInterval.high).toBeCloseTo(player.mu + 2 * player.phi, 10)
      expect(player.glickoPhiInterval.basis).toBe("mu-plus-minus-2-phi")
      expect(player.seedClusterCI!.basis).toBe("seed-cluster-percentile-bootstrap")
    }
    expect(report.notes.phi).toMatch(/不是 seed 总体抽样区间/)
    expect(report.notes.spinningTop).toMatch(/不是 Glicko 区间/)

    // 点估计必须等于从初始评级按 period 顺序重放全部期的结果（不是只重放最后一期）
    const agents = new Map([["A", newRatedAgent("A")], ["B", newRatedAgent("B")]])
    applyRatingPeriod(agents, fixture.filter((g) => g.period === 0))
    applyRatingPeriod(agents, fixture.filter((g) => g.period === 1))
    const a = report.players.find((player) => player.id === "A")!
    expect(a.mu).toBeCloseTo(agents.get("A")!.player.mu, 10)
    expect(a.phi).toBeCloseTo(agents.get("A")!.player.phi, 10)
    expect(replayGlickoFromInitial(["A", "B"], fixture).get("A")!.player.mu).toBeCloseTo(a.mu, 10)
  })

  it("reports n/a for missing clusters, fewer than two clusters, or disabled bootstrap while keeping point ratings", () => {
    const missing = bootstrapGlickoSeedClusters(
      [...fixture, game({ p1: "A", p2: "B", winner: "p1", period: 0 })],
      ["A", "B"],
      { replicates: 20, seed: 1 },
    )
    expect(missing.status).toBe("n/a")
    expect(missing.reason).toBe("missing-seed-cluster")
    expect(missing.players.every((player) => player.seedClusterCI === null)).toBe(true)
    expect(missing.players[0]!.glickoPhiInterval.halfWidth).toBeGreaterThan(0)

    const one = bootstrapGlickoSeedClusters([fixture[0]!], ["A", "B"], { replicates: 20, seed: 1 })
    expect(one.status).toBe("n/a")
    expect(one.reason).toBe("insufficient-seed-clusters")

    const disabled = bootstrapGlickoSeedClusters(fixture, ["A", "B"], { replicates: 0, seed: 1 })
    expect(disabled.status).toBe("n/a")
    expect(disabled.reason).toBe("bootstrap-disabled")
    expect(disabled.replicates).toBe(0)
  })

  it("refuses to report CI below the minimum replicate count", () => {
    const one = bootstrapGlickoSeedClusters(fixture, ["A", "B"], { replicates: 1, seed: 1 })
    expect(one.status).toBe("n/a")
    expect(one.reason).toBe("insufficient-replicates")
    expect(one.replicates).toBe(0)
    expect(one.players.every((player) => player.seedClusterCI === null)).toBe(true)
    expect(one.warnings.join("\n")).toMatch(/低于最小值 50/)

    const atMinimum = bootstrapGlickoSeedClusters(fixture, ["A", "B"], {
      replicates: MIN_GLICKO_BOOTSTRAP_REPLICATES,
      seed: 1,
    })
    expect(atMinimum.status).toBe("ok")
    expect(atMinimum.replicates).toBe(MIN_GLICKO_BOOTSTRAP_REPLICATES)
    expect(atMinimum.players.every((player) => player.seedClusterCI !== null)).toBe(true)
  })
})
