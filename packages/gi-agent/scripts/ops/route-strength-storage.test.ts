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

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  archiveEvidenceBatch,
  archiveHeldOutBatch,
  assertPairedBatchSummaries,
  assertRouteDiskLimit,
  assertRouteLineage,
  estimateRouteDiskBudget,
  REQUIRED_GAME_FILES,
  ROUTE_DISK_DEFAULTS,
  selectGamesAtFixedIndices,
  verifyStoredBatch,
  withRouteDiskCharge,
  type RouteBatchSummary,
  type RouteLineagePlan,
  type RouteLineageUnit,
} from "./route-strength-storage.js"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function summaryOf(planId: string, games: number, seedBase: number, opponent = false): RouteBatchSummary {
  const perGame = Array.from({ length: games }, (_, i) => {
    const mainSide = (i % 2) as 0 | 1
    const planSide = (opponent ? 1 - mainSide : mainSide) as 0 | 1
    const winner = (i % 3 === 0 ? null : mainSide) as 0 | 1 | null
    return { gameDir: `game-${String(i + 1).padStart(4, "0")}`, seed: seedBase + i, planSide, winner }
  })
  const wins = perGame.filter((g) => g.winner !== null && g.winner === g.planSide).length
  const losses = perGame.filter((g) => g.winner !== null && g.winner !== g.planSide).length
  const draws = perGame.filter((g) => g.winner === null).length
  return { planId, gameVersion: "v4.8.0", games, seedBase, alternateFirstPlayer: true,
    wins, losses, draws, perGame }
}

async function makeBatch(games = 100): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "route-storage-"))
  roots.push(root)
  const main = summaryOf("candidate", games, 9100)
  const opponent = summaryOf("external", games, 9100, true)
  await writeFile(join(root, "summary.json"), JSON.stringify(main), "utf-8")
  await writeFile(join(root, "summary.side1.json"), JSON.stringify(opponent), "utf-8")
  for (const g of main.perGame) {
    await mkdir(join(root, g.gameDir))
    for (const name of REQUIRED_GAME_FILES) {
      await writeFile(join(root, g.gameDir, name), `${name}:${g.seed}`, "utf-8")
    }
  }
  return root
}

const opts = (batchDir: string, expectedGames = 100) => ({
  batchDir, planId: "candidate", opponentPlanId: "external", expectedGames,
  sampleKey: "route-strength-v1/candidate/external",
})

describe("held-out storage", () => {
  it("keeps the eight frozen indices, all seed hashes and both summaries", async () => {
    const dir = await makeBatch()
    const before = JSON.parse(await readFile(join(dir, "summary.json"), "utf-8")) as RouteBatchSummary
    const selected = selectGamesAtFixedIndices(before, "heldout")
    const manifest = await archiveHeldOutBatch(opts(dir))
    expect(manifest.sampling.indices).toEqual([0, 14, 28, 42, 57, 71, 85, 99])
    expect(selected.filter((g) => g.planSide === 0)).toHaveLength(4)
    expect(selected.filter((g) => g.planSide === 1)).toHaveLength(4)
    expect(manifest.sampling.selectedGameDirs).toEqual(selected.map((g) => g.gameDir))
    expect(manifest.perGame).toHaveLength(100)
    expect(manifest.perGame.filter((g) => g.retained)).toHaveLength(8)
    expect(manifest.perGame.every((g) => Object.keys(g.files).length === 3)).toBe(true)
    for (const g of before.perGame) {
      expect(existsSync(join(dir, g.gameDir))).toBe(selected.some((x) => x.gameDir === g.gameDir))
    }
    expect(existsSync(join(dir, "summary.json"))).toBe(true)
    expect(existsSync(join(dir, "summary.side1.json"))).toBe(true)
    await expect(verifyStoredBatch(dir)).resolves.toMatchObject({ complete: true, pruned: true })
    await expect(archiveHeldOutBatch(opts(dir))).resolves.toMatchObject({ complete: true })
  })

  it("selection is reproducible and independent of outcomes", () => {
    const a = summaryOf("candidate", 100, 100)
    const b = { ...a, perGame: a.perGame.map((g) => ({ ...g, winner: g.winner === null ? 0 as const : null })) }
    expect(selectGamesAtFixedIndices(a, "heldout").map((g) => g.gameDir))
      .toEqual(selectGamesAtFixedIndices(b, "heldout").map((g) => g.gameDir))
  })

  it("hard-rejects a sampled seat distribution other than 4/4", () => {
    const broken = summaryOf("candidate", 100, 100)
    broken.perGame[57]!.planSide = 0
    expect(() => selectGamesAtFixedIndices(broken, "heldout")).toThrow(/座次必须 4\/4，实际 5\/3/)
  })

  it("detects retained trace tampering and summary changes", async () => {
    const dir = await makeBatch()
    const manifest = await archiveHeldOutBatch(opts(dir))
    const sampled = manifest.sampling.selectedGameDirs[0]!
    await writeFile(join(dir, sampled, "plan_trace.json"), "tampered", "utf-8")
    await expect(verifyStoredBatch(dir)).rejects.toThrow(/哈希不符/)
    await writeFile(join(dir, sampled, "plan_trace.json"), `plan_trace.json:${manifest.sampling.selectedSeeds[0]}`, "utf-8")
    await writeFile(join(dir, "summary.json"), "{}", "utf-8")
    await expect(verifyStoredBatch(dir)).rejects.toThrow(/summary 哈希变化/)
  })

  it("fails before pruning when plan-level rows are incomplete", async () => {
    const dir = await makeBatch()
    const summary = summaryOf("candidate", 100, 9100)
    summary.perGame.pop()
    await writeFile(join(dir, "summary.json"), JSON.stringify(summary), "utf-8")
    await expect(archiveHeldOutBatch(opts(dir))).rejects.toThrow(/数据不完整/)
    expect(existsSync(join(dir, "game-0001", "game_state_log.json"))).toBe(true)
  })
})

describe("evidence storage", () => {
  it("retains the two frozen evidence games with complete trace and state log", async () => {
    const dir = await makeBatch(8)
    const manifest = await archiveEvidenceBatch(opts(dir, 8))
    expect(manifest.pruned).toBe(true)
    expect(manifest.sampling.indices).toEqual([0, 1])
    expect(manifest.perGame.filter((g) => g.retained)).toHaveLength(2)
    for (let i = 1; i <= 8; i++) {
      expect(existsSync(join(dir, `game-${String(i).padStart(4, "0")}`, "game_state_log.json"))).toBe(i <= 2)
    }
  })

  it("rejects a missing lean-trace state log without deleting other evidence", async () => {
    const dir = await makeBatch(8)
    await rm(join(dir, "game-0003", "game_state_log.json"))
    await expect(archiveEvidenceBatch(opts(dir, 8))).rejects.toThrow(/缺 game_state_log/)
    expect(existsSync(join(dir, "game-0001", "plan_trace.json"))).toBe(true)
  })
})

describe("pairing and lineage", () => {
  it("checks seed and plan-side pairing, not winners", () => {
    const a = summaryOf("off", 4, 50)
    const b = summaryOf("on", 4, 50)
    b.perGame[0]!.winner = b.perGame[0]!.winner === null ? 0 : null
    expect(() => assertPairedBatchSummaries(a, b)).not.toThrow()
    b.perGame[1]!.seed++
    expect(() => assertPairedBatchSummaries(a, b)).toThrow(/seed\/planSide/)
  })

  it("accepts 12 independent three-generation chains and disjoint external roots", () => {
    const rootPlans: RouteLineagePlan[] = ["A", "B"].map((deck) => ({
      planId: `root-${deck}`, parentPlanId: null, context: { deckCode: `deck-${deck}`, gameVersion: "v4.8.0" },
    }))
    const units: RouteLineageUnit[] = []
    for (const root of rootPlans) {
      for (const arm of ["off", "on"]) {
        for (let k = 1; k <= 3; k++) {
          const chainId = `${root.planId}.${arm}.k${k}`
          let parent = root.planId
          for (let generation = 1; generation <= 3; generation++) {
            const planId = `${chainId}.r${generation}`
            units.push({ chainId, generation: generation as 1 | 2 | 3, rootPlanId: root.planId,
              plan: { planId, parentPlanId: parent, context: root.context } })
            parent = planId
          }
        }
      }
    }
    const opponents = ["O1", "O2", "O3"].map((id) => ({
      planId: id, parentPlanId: null, context: { deckCode: `deck-${id}`, gameVersion: "v4.8.0" },
    }))
    expect(() => assertRouteLineage({ roots: rootPlans, units, opponents })).not.toThrow()
    // r1 keep 与原 r0 同 planId，继承 null 父指针；r2 以该 keep/r0 为直接父代，均不得自指。
    units[0]!.plan.planId = "root-A"
    units[0]!.plan.parentPlanId = null
    units[1]!.plan.parentPlanId = "root-A"
    expect(() => assertRouteLineage({ roots: rootPlans, units, opponents })).not.toThrow()
    opponents[0]!.planId = units[1]!.plan.planId
    expect(() => assertRouteLineage({ roots: rootPlans, units, opponents })).toThrow(/外部对手/)
  })
})

describe("disk budget", () => {
  it("covers 288 evidence games, 11400 held-out games and 984 retained traces", () => {
    const report = estimateRouteDiskBudget()
    expect(report.evidenceGames).toBe(288)
    expect(report.heldOutGames).toBe(11_400)
    expect(report.batches).toBe(114)
    expect(report.retainedTraceGames).toBe(984)
    expect(report.hardLimitBytes).toBe(8 * 1024 ** 3)
    expect(report.estimatedBytes).toBeLessThanOrEqual(ROUTE_DISK_DEFAULTS.hardLimitBytes)
    expect(report.withinHardLimit).toBe(true)
  })

  it("enforces the actual-byte hard limit", async () => {
    const dir = await makeBatch(2)
    await expect(assertRouteDiskLimit(dir, 1)).rejects.toThrow(/超过硬上限/)
    await expect(assertRouteDiskLimit(dir, 1024 * 1024)).resolves.toBeGreaterThan(0)
  })

  it("serializes cross-shard reservations and releases them", async () => {
    const dir = await makeBatch(2)
    await withRouteDiskCharge({ outRoot: dir, chargeId: "A", bytes: 8, hardLimitBytes: 10 }, async () => {
      await expect(withRouteDiskCharge({ outRoot: dir, chargeId: "B", bytes: 3, hardLimitBytes: 10 }, async () => undefined))
        .rejects.toThrow(/超过硬上限/)
    })
    await expect(withRouteDiskCharge({ outRoot: dir, chargeId: "B", bytes: 10, hardLimitBytes: 10 }, async () => "ok"))
      .resolves.toBe("ok")
    const ledger = await readFile(join(dir, "logs", "disk-charges.jsonl"), "utf-8")
    expect(ledger).toContain("\"chargeId\":\"A\"")
    expect(ledger).toContain("\"type\":\"release\"")
  })

  it("resumes an interrupted disk charge without touching the driver's RouteCharge ledger", async () => {
    const dir = await makeBatch(2)
    const logs = join(dir, "logs")
    await mkdir(logs, { recursive: true })
    const diskLedger = join(logs, "disk-charges.jsonl")
    await writeFile(diskLedger, `${JSON.stringify({ type: "reserve", chargeId: "storage:batch:attempt-1", bytes: 8 })}\n`, "utf-8")
    await expect(withRouteDiskCharge({ outRoot: dir, chargeId: "storage:batch:attempt-1", bytes: 8, hardLimitBytes: 10, resumeExisting: true }, async () => "resumed"))
      .resolves.toBe("resumed")
    expect(await readFile(diskLedger, "utf-8")).toContain("\"type\":\"release\"")
    expect(existsSync(join(logs, "charges.jsonl"))).toBe(false)
  })
})
