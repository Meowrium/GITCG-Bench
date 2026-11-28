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
 * tournament-export 的评级字段窄测试：seed / seedCluster / matchup / planSide / period
 * 贯穿 ResultRow；显式 seed-cluster 清单覆盖检查；不得按局号推断簇。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  collectResults,
  parseSeedClusterManifest,
  type SeedClusterManifestV1,
} from "./tournament-export.js"

const roots: string[] = []

async function makeBattles(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tournament-export-"))
  roots.push(root)
  const writeSummary = async (pair: string, cell: string, perGame: unknown[]): Promise<void> => {
    const dir = join(root, "battles", pair, "v6.3", cell)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "summary.json"), JSON.stringify({ perGame }), "utf-8")
  }
  await writeSummary("a@r0__vs__b@r0", "0-vs-1", [
    { gameDir: "game-0001", seed: 10, planSide: 0, winner: 0 },
    { gameDir: "game-0002", seed: 11, planSide: 1, winner: 1 },
    { gameDir: "game-0003", seed: 12, planSide: 0, winner: null },
  ])
  await writeSummary("b@r0__vs__a@r0", "1-vs-0", [
    { gameDir: "game-0001", seed: 20, planSide: 0, winner: 1 },
    { gameDir: "game-0002", seed: 21, planSide: 1, winner: 0 },
  ])
  await writeSummary("a@r0__vs__c@r0", "0-vs-1", [
    { gameDir: "game-0001", seed: 30, planSide: 0, winner: 0 },
  ])
  return root
}

const manifest: SeedClusterManifestV1 = {
  schema: "seed-clusters/1",
  clusters: [
    { id: "c0", seeds: [10, 20] },
    { id: "c1", seeds: [11, 21] },
    { id: "c2", seeds: [12, 30] },
  ],
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe("tournament-export seed fields", () => {
  it("writes seed / seedCluster / matchup / planSide / period through every view", async () => {
    const root = await makeBattles()
    const views = await collectResults(join(root, "battles"), ["v6.3"])
    expect(views.byModelDeck).toHaveLength(6)
    const seed10 = views.byModelDeck.find((row) => row.seed === 10)!
    expect(seed10).toMatchObject({
      p1: "a@v6.3/0@r0",
      p2: "b@v6.3/1@r0",
      winner: "p1",
      period: 0,
      seed: 10,
      seedCluster: "seed:10",
      matchup: "v6.3:0-vs-1",
      planSide: 0,
    })
    const seed11 = views.byModelDeck.find((row) => row.seed === 11)!
    expect(seed11.winner).toBe("p1") // winner=1 === planSide=1
    expect(seed11.planSide).toBe(1)
    const seed12 = views.byModelDeck.find((row) => row.seed === 12)!
    expect(seed12.winner).toBe("draw")
    // by-model 与 mirror 视图同样带字段（这里 di≠dj，mirror 为空）
    expect(views.byModel.every((row) => typeof row.seed === "number" && row.seedCluster.length > 0)).toBe(true)
    expect(views.byModelMirror).toHaveLength(0)
  })

  it("does not infer a cluster from game index: same index in two cells has different seed and cluster", async () => {
    const root = await makeBattles()
    const views = await collectResults(join(root, "battles"), ["v6.3"])
    const cellA = views.byModelDeck.find((row) => row.p1 === "a@v6.3/0@r0" && row.p2 === "b@v6.3/1@r0")
    const cellB = views.byModelDeck.find((row) => row.p1 === "b@v6.3/1@r0" && row.p2 === "a@v6.3/0@r0")
    expect(cellA?.seed).toBe(10)
    expect(cellB?.seed).toBe(20)
    expect(cellA?.seedCluster).not.toBe(cellB?.seedCluster)
  })

  it("uses the explicit manifest to align different raw seeds into one cluster", async () => {
    const root = await makeBattles()
    const views = await collectResults(join(root, "battles"), ["v6.3"], { seedClusters: manifest })
    const c0 = views.byModelDeck.filter((row) => row.seedCluster === "c0").map((row) => row.seed)
    expect(new Set(c0)).toEqual(new Set([10, 20]))
    const c2 = views.byModelDeck.filter((row) => row.seedCluster === "c2").map((row) => row.seed)
    expect(new Set(c2)).toEqual(new Set([12, 30]))
    expect(views.byModelDeck.every((row) => row.seedCluster === "c0" || row.seedCluster === "c1" || row.seedCluster === "c2")).toBe(true)
  })

  it("fails fast when the explicit manifest does not cover an exported seed", async () => {
    const root = await makeBattles()
    const partial: SeedClusterManifestV1 = { schema: "seed-clusters/1", clusters: [{ id: "c0", seeds: [10, 20] }] }
    await expect(collectResults(join(root, "battles"), ["v6.3"], { seedClusters: partial })).rejects.toThrow(
      /未覆盖 4 个 seed.*11, 12, 21, 30/s,
    )
  })

  it("rejects duplicate seed ownership and malformed perGame seeds", async () => {
    const duplicate = parseSeedClusterManifest({
      schema: "seed-clusters/1",
      clusters: [
        { id: "a", seeds: [1] },
        { id: "b", seeds: [1] },
      ],
    })
    expect(duplicate.manifest).toBeUndefined()
    expect(duplicate.errors.join("\n")).toMatch(/seed 1 同时出现在簇 a 与 b/)

    const root = await makeBattles()
    const dir = join(root, "battles", "a@r0__vs__b@r0", "v6.3", "0-vs-1")
    await writeFile(join(dir, "summary.json"), JSON.stringify({ perGame: [{ seed: 1.5, planSide: 0, winner: 0 }] }), "utf-8")
    await expect(collectResults(join(root, "battles"), ["v6.3"])).rejects.toThrow(/perGame.seed 非法/)
  })
})
