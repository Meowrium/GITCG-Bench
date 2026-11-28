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

/**
 * analyze CLI 的端到端窄测试：带 seed/seedCluster/matchup/planSide 的 results →
 * glicko-bootstrap.json / seed-robustness.json；旧输入（无 seed 字段）仍能评级，
 * 两个新读数报 n/a；spinning-top 保持独立。
 */

import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const benchmarkDir = fileURLToPath(new URL("../../../", import.meta.url))
const gnxPath = fileURLToPath(new URL("../../../../config/bin/gnx.mjs", import.meta.url))

function runAnalyze(results: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "tree-bench-seed-"))
  const input = join(dir, "results.json")
  const out = join(dir, "out")
  writeFileSync(input, JSON.stringify(results), "utf8")
  const result = spawnSync(
    process.execPath,
    [
      gnxPath,
      "tree-bench/src/cli/analyze.ts",
      "--input",
      input,
      "--out",
      out,
      "--bootstrap",
      "0",
      "--glicko-bootstrap",
      "50",
      "--seed",
      "3",
    ],
    {
      cwd: benchmarkDir,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "development" },
      timeout: 60_000,
    },
  )
  expect(result.status, result.stderr || result.error?.message).toBe(0)
  return out
}

describe("analyze seeded end-to-end", () => {
  it("carries seed fields into Glicko cluster bootstrap and G3 descriptive report", () => {
    const out = runAnalyze([
      { p1: "A@r0", p2: "B@r0", winner: "p1", period: 0, seed: 1, seedCluster: "c0", matchup: "v6.3:0-vs-1", planSide: 0 },
      { p1: "A@r0", p2: "B@r0", winner: "p2", period: 0, seed: 2, seedCluster: "c1", matchup: "v6.3:0-vs-1", planSide: 1 },
      { p1: "A@r0", p2: "B@r0", winner: "p1", period: 1, seed: 1, seedCluster: "c0", matchup: "v6.3:0-vs-1", planSide: 0 },
      { p1: "A@r0", p2: "B@r0", winner: "p2", period: 1, seed: 2, seedCluster: "c1", matchup: "v6.3:0-vs-1", planSide: 1 },
    ])
    try {
      const ratings = JSON.parse(readFileSync(join(out, "ratings.json"), "utf8")) as {
        agents: Record<string, { mu: number; phi: number }>
      }
      const boot = JSON.parse(readFileSync(join(out, "glicko-bootstrap.json"), "utf8")) as {
        status: string
        unit: string
        replay: string
        nSeedClusters: number
        players: Array<{ id: string; mu: number; phi: number; glickoPhiInterval: { low: number; high: number }; seedClusterCI: { low: number; high: number } | null }>
      }
      expect(boot.status).toBe("ok")
      expect(boot.unit).toBe("seed-cluster")
      expect(boot.replay).toBe("all-rating-periods-from-initial")
      expect(boot.nSeedClusters).toBe(2)
      for (const player of boot.players) {
        expect(player.seedClusterCI).not.toBeNull()
        expect(player.glickoPhiInterval.low).toBeCloseTo(player.mu - 2 * player.phi, 8)
        expect(player.mu).toBeCloseTo(ratings.agents[player.id]!.mu, 8)
      }

      const robustness = JSON.parse(readFileSync(join(out, "seed-robustness.json"), "utf8")) as {
        status: string
        nSeedClusters: number
        plans: Array<{ plan: string; seedClusters: number; degenerateSeedOutcome: boolean }>
      }
      expect(robustness.status).toBe("ok")
      expect(robustness.nSeedClusters).toBe(2)
      expect(robustness.plans).toHaveLength(1)
      expect(robustness.plans[0]!.seedClusters).toBe(2)
      // 每个 seed cluster 两局（两个 period），不是 0/0.5/1 退化
      expect(robustness.plans[0]!.degenerateSeedOutcome).toBe(false)

      const spin = JSON.parse(readFileSync(join(out, "spin-top.json"), "utf8")) as { bootstrap: unknown; report: unknown }
      expect(spin.bootstrap).toBeNull() // --bootstrap 0；spinning-top 与 Glicko bootstrap 独立
      expect(JSON.stringify(spin)).not.toContain("seedClusterCI")
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })

  it("keeps ratings for legacy inputs and reports n/a for both seed-dependent readouts", () => {
    const out = runAnalyze([
      { p1: "A@r0", p2: "B@r0", winner: "p1", period: 0 },
      { p1: "B@r0", p2: "A@r0", winner: "p2", period: 0 },
    ])
    try {
      const ratings = JSON.parse(readFileSync(join(out, "ratings.json"), "utf8")) as { agents: Record<string, unknown> }
      expect(Object.keys(ratings.agents).sort()).toEqual(["A@r0", "B@r0"])
      const boot = JSON.parse(readFileSync(join(out, "glicko-bootstrap.json"), "utf8")) as { status: string; reason: string; players: Array<{ seedClusterCI: unknown }> }
      expect(boot.status).toBe("n/a")
      expect(boot.reason).toBe("missing-seed-cluster")
      expect(boot.players.every((player) => player.seedClusterCI === null)).toBe(true)
      const robustness = JSON.parse(readFileSync(join(out, "seed-robustness.json"), "utf8")) as { status: string; reason: string }
      expect(robustness.status).toBe("n/a")
      expect(robustness.reason).toBe("missing-seed-cluster")
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })
})
