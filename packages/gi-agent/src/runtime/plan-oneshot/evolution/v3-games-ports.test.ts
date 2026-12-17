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
 * v3-games-ports 的窄集成测试（真实 runPlanBatch + 真实引擎，种子/目录隔离到临时目录）。
 *
 * 钉住四件事：
 * 1. `evidence` 对 evolution ∪ public 都跑，但 `trainingDirs` **只含 evolution**；
 * 2. 每个对手一个 run 目录（按 opponent id 索引），每 pool 只取前 `gamesPerOpponentPerRound/2` 个 seed；
 * 3. `compare` 产出 `V3GatePoolInput`（label = 唯一 opponentId、kind 按 roster、pairs 为
 *    `../plan-gate.js` 的 `GateSeedPair`），且 CRN 键集不一致时抛错；
 * 4. `rate` 返回 void、终端账落自己的目录、不泄漏给演化；H 池没有入口；
 * 5. groupId 的 `.` / `..` / 路径嵌套在规划期被拒。
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { validateSeedPoolsV1, type SeedPoolsV1 } from "../seed-pools.js"
import type { V3ConfigV1 } from "./v3-config.js"
import { createV3GamePorts } from "./v3-games-ports.js"

const DECK = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const root = mkdtempSync(join(tmpdir(), "v3-ports-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function planOf(planId: string, opponent: { kind: "unknown_deck" } | { kind: "known_deck"; deckCode: string }) {
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: "test",
    context: { deckCode: DECK, opponent },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: 1407, reason: "starter" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      { priority: 10, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "平 A" },
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "收尾" },
    ],
    fallback: { policy: "conservative" },
  }
}

function writeJson(relative: string, value: unknown): string {
  const path = join(root, relative)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
  return relative
}

// 候选 portfolio（General + 绑定参照牌表的 Single）+ 两棵冻结参照树
writeJson("ws/candidate/general.json", planOf("gen-r0", { kind: "unknown_deck" }))
writeJson("ws/candidate/single.json", planOf("single-r0", { kind: "known_deck", deckCode: DECK }))
writeJson("ws/candidate/portfolio.json", {
  version: "PlanPortfolioV1",
  generalPlan: "general.json",
  singles: [{ opponentDeckCode: DECK, label: "ref", planRef: "single.json" }],
})
const EVO_PLAN = writeJson("ws/refs/evo-a.json", planOf("evo-a", { kind: "unknown_deck" }))
const PUB_PLAN = writeJson("ws/refs/pub-a.json", planOf("pub-a", { kind: "unknown_deck" }))
writeJson("ws/metrics/set.json", { schema: "plan-metric-set/1", metrics: [] })

const E_SEED = 920001
const V_SEED = 920002
function seedsOf(seeds: readonly number[]) {
  return { rawSeeds: seeds, derivedSeeds: seeds.map((seed) => deriveGameSeeds(seed)) }
}
const SEED_POOLS: SeedPoolsV1 = {
  schema: "seed-pools/1",
  deriveVersion: deriveGameSeeds(E_SEED).deriveVersion,
  frozenAt: "2026-12-05T00:00:00.000Z",
  pools: [
    { id: "E1", role: "evidence", round: 1, ...seedsOf([E_SEED, E_SEED + 10]), visibleArtifacts: ["evidence"] },
    { id: "V1", role: "rating", round: 1, ...seedsOf([V_SEED, V_SEED + 10]), visibleArtifacts: [] },
    { id: "H1", role: "heldout", round: null, ...seedsOf([V_SEED + 100]), visibleArtifacts: [] },
  ],
  rotation: [],
}

/**
 * 构造一份形状合规的 `V3ConfigV1`（**类型层**校验：`satisfies V3ConfigV1`）。
 *
 * 说明：这里不调 `parseV3Config`，因为该模块在并行开发期曾因重复导出而不可加载；
 * 本测试只关心 ports 的契约，配置形状由类型系统钉住。config 侧修好后可改回
 * `parseV3Config` 以获得运行时校验（字段语义不变）。
 */
function configOf(overrides: { evolutionId?: string; gamesPerOpponent?: number; traceSignatures?: "full" | "lean" } = {}): V3ConfigV1 {
  const opp = (id: string) => ({ id, deckCode: DECK, planPath: id.startsWith("pub") ? PUB_PLAN : EVO_PLAN, planId: id })
  return {
    schema: "plan-evolution-v3/1",
    runId: "ports-smoke",
    arm: "v3-mental",
    gameVersion: "v6.3.0",
    rounds: 1,
    deckCode: DECK,
    outDir: "out/ports-smoke",
    seedPoolsPath: "ws/pools.json",
    publicOpponents: [opp("pub-a")],
    evolutionOpponents: [{ id: "evo-group", opponents: [opp(overrides.evolutionId ?? "evo-a")] }],
    crn: { gamesPerOpponentPerRound: overrides.gamesPerOpponent ?? 2, seedsFromEvidencePool: true },
    caps: { games: 64, calls: 8, tokens: 100000 },
    models: { author: { model: "test-model" } },
    metrics: { setPath: "ws/metrics/set.json", metricIds: ["rounds"] },
    ...(overrides.traceSignatures !== undefined ? { traceSignatures: overrides.traceSignatures } : {}),
  } satisfies V3ConfigV1
}

function portsOf(config: V3ConfigV1, reserved: number[] = [], traceSignatures?: "full" | "lean") {
  return createV3GamePorts({
    config,
    workspaceRoot: root,
    seedPools: SEED_POOLS,
    reserve: async (games) => {
      reserved.push(games)
    },
    ...(traceSignatures !== undefined ? { traceSignatures } : {}),
  })
}

const artifactOf = (portfolio = "ws/candidate/portfolio.json") => ({ portfolio, behaviorId: "b-0" })
const evPool = SEED_POOLS.pools[0]!
const vPool = SEED_POOLS.pools[1]!
const hPool = SEED_POOLS.pools[2]!

describe("v3-games-ports", () => {
  it("fixture 自身合法", () => {
    expect(validateSeedPoolsV1(SEED_POOLS).errors).toEqual([])
  })

  it("evidence：全部对手都跑，但 trainingDirs 只含 evolution；每对手一个 run 目录", async () => {
    const reserved: number[] = []
    const ports = portsOf(configOf(), reserved)
    const batch = await ports.evidence(artifactOf(), evPool, join(root, "r0/evidence"))

    // 2 对手 × 1 seed × 2 座 = 4 场，且预留发生在跑之前（同一数量）
    expect(batch.matches).toBe(4)
    expect(reserved).toEqual([4])
    expect(batch.evolutionOpponentIds).toEqual(["evo-a"])
    expect(batch.publicOpponentIds).toEqual(["pub-a"])
    // 全部对手都有 run 目录（按 opponent id 索引）
    expect(Object.keys(batch.runsByOpponent).sort()).toEqual(["evo-a", "pub-a"])
    // 训练面只含 evolution：公共参照是评估面，不得作为"学过什么"回灌
    expect(batch.trainingDirs).toEqual([batch.runsByOpponent["evo-a"]])
    expect(batch.trainingDirs).not.toContain(batch.runsByOpponent["pub-a"])
    for (const dir of Object.values(batch.runsByOpponent)) expect(existsSync(dir)).toBe(true)

    // 跨座归属审计：`plan_trace.json` 是角色命名（候选），不是座位命名。planSide=1 的局里
    // 候选执 seat1 ⇒ 该文件内 `side` 必须是 1，而 `plan_trace.side1.json`（对手）是 0。
    let crossSeatChecked = 0
    for (const dir of Object.values(batch.runsByOpponent)) {
      for (const gameDir of readdirSync(dir).filter((name) => name.startsWith("game-"))) {
        const candidate = JSON.parse(readFileSync(join(dir, gameDir, "plan_trace.json"), "utf-8"))
        expect([0, 1]).toContain(candidate.side)
        const opponent = JSON.parse(readFileSync(join(dir, gameDir, "plan_trace.side1.json"), "utf-8"))
        expect(opponent.side).toBe(1 - candidate.side)
        if (candidate.side === 1) crossSeatChecked++
      }
    }
    // 座次对保证每个 seed 必有一局候选执 seat1 ⇒ 必然覆盖跨座情形
    expect(crossSeatChecked).toBeGreaterThan(0)

    // 每个对手各一对行（1 seed × 两座）
    expect(batch.pairedRows).toHaveLength(2)
    expect(new Set(batch.pairedRows.map((row) => row.opponentId))).toEqual(new Set(["evo-a", "pub-a"]))
    for (const row of batch.pairedRows) {
      expect(row.seed).toBe(E_SEED)
      expect(row.side0.planSide).toBe(0)
      expect(row.side1.planSide).toBe(1)
    }
  }, 240_000)

  it("compare：per-opponent 池、label=唯一 opponentId、pairs 用 plan-gate 的 GateSeedPair", async () => {
    const ports = portsOf(configOf())
    const base = await ports.evidence(artifactOf(), evPool, join(root, "cmp/base"))
    const child = await ports.evidence(artifactOf(), evPool, join(root, "cmp/child"))
    const pools = ports.compare(base, child)

    expect(pools.map((pool) => pool.label)).toEqual(["evo-a", "pub-a"])
    expect(pools.map((pool) => pool.kind)).toEqual(["evolution", "public-ref"])
    for (const pool of pools) {
      // 1 seed × 2 座 = 2 条配对；键唯一
      expect(pool.pairs).toHaveLength(2)
      expect(pool.pairs.map((pair) => pair.planSide).sort()).toEqual([0, 1])
      expect(new Set(pool.pairs.map((pair) => `${pair.seed}|${pair.planSide}`)).size).toBe(2)
      for (const pair of pool.pairs) {
        expect(pair.seed).toBe(E_SEED)
        expect(pair.baseRounds).toBeGreaterThan(0)
        expect(pair.revisedRounds).toBeGreaterThan(0)
      }
    }

    // CRN 不成立（少一个对手）⇒ 抛错而不是取子集
    const narrowed = { ...base, pairedRows: base.pairedRows.filter((row) => row.opponentId === "evo-a") }
    expect(() => ports.compare(narrowed, child)).toThrow(/只在单侧有对局|CRN 键集不一致/)
  }, 240_000)

  it("rate：返回 void、账落自己目录、不进 trainingDirs", async () => {
    const reserved: number[] = []
    const ports = portsOf(configOf(), reserved)
    const dir = join(root, "r0/rating")
    const result = await ports.rate(artifactOf(), vPool, dir)

    expect(result).toBeUndefined()
    expect(reserved).toEqual([4])
    const ledger = JSON.parse(readFileSync(join(dir, "rating-ledger.json"), "utf-8"))
    expect(ledger.schema).toBe("v3-rating-ledger/1")
    expect(ledger.poolId).toBe("V1")
    expect(ledger.matches).toBe(4)
    expect(ledger.rows).toHaveLength(2)
    // 评级不产出训练目录（不泄漏给演化）
    expect(ledger).not.toHaveProperty("trainingDirs")
  }, 240_000)

  it("H 没有入口；池角色用错即抛", async () => {
    const ports = portsOf(configOf())
    await expect(ports.evidence(artifactOf(), hPool, join(root, "h/evidence"))).rejects.toThrow(/H 池.*没有 evidence 端口/)
    await expect(ports.rate(artifactOf(), hPool, join(root, "h/rating"))).rejects.toThrow(/H 池.*没有 rate 端口/)
    await expect(ports.evidence(artifactOf(), vPool, join(root, "mismatch"))).rejects.toThrow(/只接受证据池/)
    await expect(ports.rate(artifactOf(), evPool, join(root, "mismatch2"))).rejects.toThrow(/只接受评级池/)
  })

  it("groupId 拒绝 '.' / '..' / 路径嵌套（规划期，不开跑）", async () => {
    for (const bad of [".", "..", "a/b", ""]) {
      const ports = portsOf(configOf({ evolutionId: bad }))
      await expect(ports.evidence(artifactOf(), evPool, join(root, `bad-${bad || "empty"}`))).rejects.toThrow(/id 非法|对手/)
    }
  })

  it("每 pool 只取前 gamesPerOpponentPerRound/2 个 seed；池容量不足即抛", async () => {
    const ports = portsOf(configOf({ gamesPerOpponent: 4 }))
    // 4 场/对手 ⇒ 2 个 raw seed/对手（E1 恰好有 2 个）
    const batch = await ports.evidence(artifactOf(), evPool, join(root, "seeds/full"))
    expect(batch.matches).toBe(2 /* opponents */ * 2 /* seeds */ * 2 /* seats */)
    expect(new Set(batch.pairedRows.map((row) => row.seed))).toEqual(new Set([E_SEED, E_SEED + 10]))

    // 需要 3 个 seed 但池只有 2 个 ⇒ 抛错
    const shortPorts = portsOf(configOf({ gamesPerOpponent: 6 }))
    await expect(shortPorts.evidence(artifactOf(), evPool, join(root, "seeds/short"))).rejects.toThrow(/不足每对手所需/)
  }, 240_000)

  it("traceSignatures=lean：config 声明与端口覆写均使 evidence/rate 写出 lean trace", async () => {
    const assertLeanRun = (runDir: string) => {
      for (const gameDir of readdirSync(runDir).filter((name) => name.startsWith("game-"))) {
        const cand = JSON.parse(readFileSync(join(runDir, gameDir, "plan_trace.json"), "utf-8")) as {
          traceSignatures?: string
          entries: Array<{ sigHash?: string; stateSignature?: string }>
        }
        expect(cand.traceSignatures).toBe("lean")
        expect(cand.entries.length).toBeGreaterThan(0)
        expect(cand.entries.every((e) => e.sigHash !== undefined && e.stateSignature === undefined)).toBe(true)
      }
    }

    const fromConfig = portsOf(configOf({ traceSignatures: "lean" }))
    const batch = await fromConfig.evidence(artifactOf(), evPool, join(root, "lean-config/evidence"))
    for (const dir of Object.values(batch.runsByOpponent)) assertLeanRun(dir)

    const fromOverride = portsOf(configOf({ traceSignatures: "full" }), [], "lean")
    const rateDir = join(root, "lean-override/rating")
    await fromOverride.rate(artifactOf(), vPool, rateDir)
    assertLeanRun(join(rateDir, "runs", "evo-a"))
    assertLeanRun(join(rateDir, "runs", "pub-a"))
  }, 240_000)
})
