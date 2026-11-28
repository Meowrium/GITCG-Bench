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
 * model-tournament 的种子池接线窄测试（零 LLM、零引擎）：
 * - `battleBatchSeedsOf` 从 V_r 显式清单分配，**不等于**旧 seedBase 派生；
 * - legacy（无 pools）返回 null，调用方回退旧路径；
 * - `auxiliarySeedReservationsOf` 产出 author/reflect/analyze 预留，并能被
 *   `seedPoolReservationErrors` 检出与池的重叠（实际 initCtx 调用同一函数）。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { seedPoolReservationErrors } from "../../src/runtime/plan-oneshot/seed-pools.js"
import {
  auxiliarySeedReservationsOf,
  battleBatchSeedsOf,
  evolveProducer,
  llmAttemptSeedOf,
  retryArgsForAttempt,
  seedPoolsScheduleErrors,
  type AuthorContext,
} from "./model-tournament.js"
import { deriveSeed, type ResolvedTournament, type TournamentConfig } from "./tournament-config.js"
import type { BuildEvidenceOptions } from "./tournament-evidence.js"
import { loadState, markDone } from "./tournament-state.js"

function configOf(): TournamentConfig {
  return {
    models: [
      { name: "model-a", baseUrl: "http://127.0.0.1:9/v1", model: "model-a", apiKeyEnv: "M_A" },
    ],
    environments: [{ label: "v6.3", gameVersion: "v6.3.0", decks: ["FqHByvwMF5AxyXwNF3HBh1cYFXJxHasPGkCx9MEYHKERijUeGIFBzIQcGMFR1IUdHEAA"] }],
    gamesPerCell: 1,
    rounds: 2,
    evidenceScope: "own-generations",
    seedBase: 20261104,
    outRoot: "output/unit-test",
    gameArchive: { stateLogSample: 0 },
    schedule: { selfCross: false },
  }
}

function poolConfig(ratingSeeds: number[], extraRaw: number[] = []): SeedPoolsV1 {
  const pool = (id: string, role: "evidence" | "rating" | "heldout", round: number | null, rawSeeds: number[]) => ({
    id,
    role,
    round,
    rawSeeds,
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
    visibleArtifacts: [],
  })
  return {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: "2026-11-04T00:00:00.000Z",
    pools: [
      pool("E1", "evidence", 1, [4001]),
      pool("V1", "rating", 1, [5001, 5002]),
      pool("E2", "evidence", 2, [5001, 5002]),
      pool("V2", "rating", 2, ratingSeeds),
      ...(extraRaw.length > 0 ? [pool("H1", "heldout", null, extraRaw)] : []),
    ],
    rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V1" }],
  }
}

describe("battleBatchSeedsOf（model-tournament 实际对局接线）", () => {
  it("从 V_r 显式清单切片，不等于旧 seedBase 派生；seedPool 标签齐全", () => {
    const config = configOf()
    const pools = poolConfig([6001, 6002, 6003, 6004])
    const assignment = battleBatchSeedsOf({
      seedPools: pools,
      round: 2,
      batchKey: "b",
      roundBatchKeys: ["a", "b"],
      gamesPerCell: 1,
    })
    expect(assignment).not.toBeNull()
    expect(assignment!.seeds).toEqual([6003, 6004])
    expect(assignment!.seedBase).toBe(6003)
    expect(assignment!.seedPool).toEqual({
      poolId: "V2",
      pool: "rating",
      deriveVersion: 1,
      frozenAt: "2026-11-04T00:00:00.000Z",
    })
    const legacyDerived = deriveSeed(config.seedBase, ["battle", "pair", "v6.3", 0, 0, 2])
    expect(assignment!.seeds).not.toContain(legacyDerived)
    expect(assignment!.seedBase).not.toBe(legacyDerived)
  })

  it("legacy（无 seedPools）返回 null，调用方仍走 seedBase 派生", () => {
    expect(battleBatchSeedsOf({
      round: 2,
      batchKey: "b",
      roundBatchKeys: ["a", "b"],
      gamesPerCell: 1,
    })).toBeNull()
  })

  it("V_r 种子不足 ⇒ 抛错（不静默回退 seedBase 梯）", () => {
    expect(() => battleBatchSeedsOf({
      seedPools: poolConfig([6001, 6002]),
      round: 2,
      batchKey: "b",
      roundBatchKeys: ["a", "b"],
      gamesPerCell: 1,
    })).toThrow(/需要 4 个/)
  })
})

describe("auxiliarySeedReservationsOf（author/reflect/analyze 与池预留审计）", () => {
  it("产出 author general/single、portfolio-compose、reflect、analyze 预留", () => {
    const config = configOf()
    const envs = [{ label: "v6.3", gameVersion: "v6.3.0" as const, decks: ["deck"], deckSummaries: [] }] as unknown as ResolvedTournament["envs"]
    const reservations = auxiliarySeedReservationsOf(config, envs)
    const labels = reservations.map((item) => item.label)
    expect(labels).toContain("analyze:seed")
    expect(labels.some((label) => label.startsWith("author:model-a/v6.3/d0/general"))).toBe(true)
    expect(labels.some((label) => label.startsWith("portfolio-compose:"))).toBe(true)
    expect(labels.some((label) => label.startsWith("reflect:model-a/v6.3/d0/r2"))).toBe(true)
  })

  it("author seedBase 派生值落进池 ⇒ seedPoolReservationErrors 命中（initCtx 调用同一函数）", () => {
    const config = configOf()
    const envs = [{ label: "v6.3", gameVersion: "v6.3.0" as const, decks: ["deck"], deckSummaries: [] }] as unknown as ResolvedTournament["envs"]
    const reservations = auxiliarySeedReservationsOf(config, envs)
    const authorSeed = reservations.find((item) => item.label.includes("/general"))!.seeds[0]!
    const pools = poolConfig([7001, 7002], [authorSeed])
    const errors = seedPoolReservationErrors(pools, reservations)
    expect(errors.join("\n")).toMatch(/author:model-a\/v6.3\/d0\/general/)
    expect(errors.join("\n")).toMatch(/H1/)
  })
})

describe("seedPoolsScheduleErrors（initCtx 实际调用的赛程/预留审计）", () => {
  const envs = [{ label: "v6.3", gameVersion: "v6.3.0" as const, decks: ["deck"], deckSummaries: [] }] as unknown as ResolvedTournament["envs"]

  it("容量与 E_r 覆盖满足 ⇒ 无错；缺 V0 / 作者派生撞池 ⇒ 报错", () => {
    const config = configOf()
    const pools = poolConfig([6001, 6002, 6003, 6004])
    // 只审计 round 1/2（各 1 批），config.rounds=2 → E1/E2 都在
    expect(seedPoolsScheduleErrors({
      seedPools: pools,
      config,
      envs,
      batchCountByRound: new Map([[1, 1], [2, 1]]),
    })).toEqual([])

    // 加入 round 0 的批但池里没有 V0
    expect(seedPoolsScheduleErrors({
      seedPools: pools,
      config,
      envs,
      batchCountByRound: new Map([[0, 1], [1, 1], [2, 1]]),
    }).join("\n")).toMatch(/V_0/)

    // author seedBase 派生值落进 H ⇒ 预留冲突（同一函数在 initCtx 里被调用）
    const authorSeed = auxiliarySeedReservationsOf(config, envs)
      .find((item) => item.label.includes("/general"))!.seeds[0]!
    const colliding = poolConfig([6001, 6002, 6003, 6004], [authorSeed])
    expect(seedPoolsScheduleErrors({
      seedPools: colliding,
      config,
      envs,
      batchCountByRound: new Map([[1, 1], [2, 1]]),
    }).join("\n")).toMatch(/预留种子冲突/)
  })
})

describe("evolve 证据代次隔离", () => {
  it("非 newReflectPath 在 seedPools 下也排除当代对手，不使用当代链批", async () => {
    const root = await mkdtemp(join(tmpdir(), "tournament-evolve-seed-pools-"))
    try {
      const config = { ...configOf(), outRoot: root }
      const env = {
        label: "v6.3",
        gameVersion: "v6.3.0" as const,
        decks: config.environments[0]!.decks,
        deckSummaries: [],
      } as unknown as ResolvedTournament["envs"][number]
      const configPath = join(root, "tournament.json")
      const statePath = join(root, "state.json")
      const state = await loadState(statePath, configPath)
      markDone(state, "author|model-a|v6.3|manifest|0")
      const portfolioDir = join(root, "portfolios", "model-a", "v6.3", "0")
      await mkdir(portfolioDir, { recursive: true })
      await writeFile(join(portfolioDir, "portfolio.r0.json"), JSON.stringify({
        version: "PlanPortfolioV1",
        generalPlan: "general.r0.json",
        singles: [],
      }))
      const ctx: AuthorContext = {
        config,
        resolved: { config, envs: [env] },
        configPath,
        giRoot: root,
        outRoot: root,
        benchmarkRoot: root,
        treeBenchRoot: root,
        statePath,
        state,
        roundFilter: 1,
        denseSubset: undefined,
        seedPools: poolConfig([6001, 6002]),
      }
      let seen: BuildEvidenceOptions | undefined
      await evolveProducer(ctx, {
        injectEnv: () => ({}),
        evidence: async (options) => {
          seen = options
          return { groups: [], totalGames: 0 }
        },
      })
      expect(seen).toBeDefined()
      expect(seen!.excludeFutureOpponents).toBe(true)
      expect(seen!.allowedBatchDirs).toBeUndefined()
      expect(seen!.regularTraceFiles).toBeUndefined()
      expect(seen!.expectedSeeds).toEqual([4001])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("LLM 重试 seed（共享派生 + 全 attempt 预留审计）", () => {
  const envs = [{ label: "v6.3", gameVersion: "v6.3.0" as const, decks: ["deck"], deckSummaries: [] }] as unknown as ResolvedTournament["envs"]

  it("llmAttemptSeedOf / retryArgsForAttempt 是同一规则", () => {
    expect(llmAttemptSeedOf(100, 1)).toBe(100)
    expect(llmAttemptSeedOf(100, 2)).toBe(100 + 2 * 1009)
    expect(llmAttemptSeedOf(100, 3)).toBe(100 + 3 * 1009)
    const args = ["--seed", "100", "--max-tokens", "10"]
    expect(retryArgsForAttempt(args, 1)).toEqual(args)
    expect(retryArgsForAttempt(args, 2)[1]).toBe(String(100 + 2 * 1009))
    expect(retryArgsForAttempt(["--x"], 2)).toEqual(["--x"])
  })

  it("auxiliarySeedReservationsOf 覆盖 attempt 1..3（不只首 attempt）", () => {
    const labels = auxiliarySeedReservationsOf(configOf(), envs).map((item) => item.label)
    expect(labels).toContain("author:model-a/v6.3/d0/general/attempt-1")
    expect(labels).toContain("author:model-a/v6.3/d0/general/attempt-2")
    expect(labels).toContain("author:model-a/v6.3/d0/general/attempt-3")
    expect(labels).toContain("reflect:model-a/v6.3/d0/r2/attempt-2")
  })

  it("重试 seed 与池派生值碰撞 ⇒ seedPoolsScheduleErrors fail-fast", () => {
    const config = configOf()
    const authorBase = deriveSeed(config.seedBase, ["author", "model-a", "v6.3", 0, "general"])
    const retrySeed = llmAttemptSeedOf(authorBase, 2)
    const retryDice = deriveGameSeeds(retrySeed).seeds.dice
    const pools = poolConfig([6001, 6002, 6003, 6004])
    const colliding: SeedPoolsV1 = {
      ...pools,
      pools: pools.pools.map((pool) => {
        if (pool.id !== "V2") return pool
        const first = pool.derivedSeeds[0]!
        return {
          ...pool,
          derivedSeeds: [
            { ...first, seeds: { ...first.seeds, dice: retryDice } },
            ...pool.derivedSeeds.slice(1),
          ],
        }
      }),
    }
    const errors = seedPoolsScheduleErrors({
      seedPools: colliding,
      config,
      envs,
      batchCountByRound: new Map([[1, 1], [2, 1]]),
    })
    expect(errors.join("\n")).toMatch(/attempt-2/)
    expect(errors.join("\n")).toMatch(/派生值 dice/)
    expect(errors.join("\n")).toMatch(/V2/)
  })
})
