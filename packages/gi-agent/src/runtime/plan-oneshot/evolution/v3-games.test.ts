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
 * v3-games 适配器的窄集成测试：真实 `runPlanBatch` + 真实引擎，但**种子与目录隔离到
 * 临时目录**（测试对局不算实战对局）。覆盖四件事：
 *
 * 1. CRN 两座真的成对（每 seed 两场、planSide 0/1 各一，`pairedRowsOf` 不静默退化）；
 * 2. 池标签准确（E→evidence / V→rating）+ E/V 产物根分离；
 * 3. 观测面真的是生产通道（boundary 快照 + player trace 落盘）；
 * 4. 计费单位是「场」而非 seed 数：预留不足在**开跑前**失败、caps 不足在规划期失败；
 * 5. gate 配对面（base=parent / revised=child、per-group、两座）能对齐且 CRN 校验生效。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve, sep } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { backfillTraceSignatures } from "../sig-backfill.js"
import { SIG_HASH_ALGO, type PlanTraceFile } from "../trace.js"
import {
  gateScoreOf,
  gateSeedPairsOf,
  planV3Games,
  runV3Games,
  type V3GamesRequest,
  type V3OpponentSpec,
  type V3ScheduleEntry,
} from "./v3-games.js"
import { readSeedPool, validateSeedPoolsV1, type SeedPoolsV1 } from "../seed-pools.js"

const DECK = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const root = mkdtempSync(join(tmpdir(), "v3-games-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

/** 最小但**能过 batch 装载校验**的计划：平 A 攒伤害、无骰即收尾 */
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

function writeJson(name: string, value: unknown): string {
  const path = join(root, name)
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
  return path
}

// ── fixture：候选 portfolio（General + 1 个 Single 路由层）+ 异构冻结参照 ──
const generalPath = writeJson("candidate/general.json", planOf("gen-base", { kind: "unknown_deck" }))
const singlePath = writeJson("candidate/single.json", planOf("single-base", { kind: "known_deck", deckCode: DECK }))
const portfolioPath = writeJson("candidate/portfolio.json", {
  version: "PlanPortfolioV1",
  generalPlan: "general.json",
  singles: [{ opponentDeckCode: DECK, label: "ref", planRef: "single.json" }],
})
// 子代：同一条赛程、同一批 seed，只有 general 的计划内容不同（gate 的 revised 臂）
const childGeneralPath = writeJson("candidate/general-child.json", planOf("gen-child", { kind: "unknown_deck" }))
const childPortfolioPath = writeJson("candidate/portfolio-child.json", {
  version: "PlanPortfolioV1",
  generalPlan: "general-child.json",
  singles: [{ opponentDeckCode: DECK, label: "ref", planRef: "single.json" }],
})

const refAPath = writeJson("refs/ref-a.json", planOf("ref-a", { kind: "unknown_deck" }))
const refBPath = writeJson("refs/ref-b.json", planOf("ref-b", { kind: "unknown_deck" }))

const EVO_OPPONENTS: V3OpponentSpec[] = [
  { id: "ref-a", deckCode: DECK, planPath: refAPath, planId: "ref-a" },
]
const PUBLIC_OPPONENTS: V3OpponentSpec[] = [
  { id: "ref-b", deckCode: DECK, planPath: refBPath, planId: "ref-b" },
]

// ── 种子池：E1 / V1，互不相交（用真实派生清单，validate 必须过） ──
const E_SEED = 910001
const V_SEED = 910002
function poolSeeds(seeds: readonly number[]) {
  return { rawSeeds: seeds, derivedSeeds: seeds.map((seed) => deriveGameSeeds(seed)) }
}
const SEED_POOLS: SeedPoolsV1 = {
  schema: "seed-pools/1",
  deriveVersion: deriveGameSeeds(E_SEED).deriveVersion,
  frozenAt: "2026-12-05T00:00:00.000Z",
  pools: [
    { id: "E1", role: "evidence", round: 1, ...poolSeeds([E_SEED]), visibleArtifacts: ["evidence"] },
    { id: "V1", role: "rating", round: 1, ...poolSeeds([V_SEED]), visibleArtifacts: [] },
  ],
  rotation: [],
}

function scheduleOf(poolFor: { evo: string; pub: string }): V3ScheduleEntry[] {
  return [
    { groupId: "g-evo", roster: "evolution", opponentId: "ref-a", poolId: poolFor.evo, rawSeeds: [E_SEED] },
    { groupId: "g-pub", roster: "public", opponentId: "ref-b", poolId: poolFor.pub, rawSeeds: [V_SEED] },
  ]
}

function requestOf(input: {
  candidate: { id: string; planPath?: string; portfolioPath?: string; parentId?: string }
  poolRoots: Record<string, string>
  caps?: { games: number; calls: number; tokens: number }
  evolutionOpponents?: V3OpponentSpec[]
}): V3GamesRequest {
  return {
    candidate: input.candidate,
    evolutionOpponents: input.evolutionOpponents ?? EVO_OPPONENTS,
    publicOpponents: PUBLIC_OPPONENTS,
    schedule: scheduleOf({ evo: "E1", pub: "V1" }),
    seedPools: SEED_POOLS,
    poolRoots: input.poolRoots,
    ...(input.caps !== undefined ? { caps: input.caps } : {}),
    gameVersion: "v6.3.0",
    deckCode: DECK,
  }
}

const rootErr = (dir: string) => `${dir}${sep}`

describe("v3-games：生产对局适配器", () => {
  it("种子池 fixture 自身合法（否则下面的标签断言没有意义）", () => {
    const validation = validateSeedPoolsV1(SEED_POOLS)
    expect(validation.errors).toEqual([])
    expect(readSeedPool(SEED_POOLS, "reflect", { round: 1 }).role).toBe("evidence")
    expect(readSeedPool(SEED_POOLS, "rating", { round: 1 }).role).toBe("rating")
  })

  // 真实引擎对局（测试对局不算实战）；每格 2 场，给足墙钟预算
  it("CRN 两座 / 准确池标签 / 独立 run 目录 / 真实观测面（计费单位 = 场）", async () => {
    const poolRoots = { E1: join(root, "run/E1"), V1: join(root, "run/V1") }
    const request = requestOf({
      candidate: { id: "cand-base", portfolioPath, parentId: "parent-0" },
      poolRoots,
      caps: { games: 4, calls: 100, tokens: 1000 },
    })
    // 规划期：场数 = 2 组 × 1 seed × 2 座 = 4 场（不是 2 个 seed）
    const planned = planV3Games(request)
    expect(planned.errors).toEqual([])
    expect(planned.reservedMatches).toBe(4)

    // 预留不足 ⇒ 一场都不跑（计费单位是场，不是 seed 数）
    await expect(
      runV3Games(request, { reservationMatches: 2 }),
    ).rejects.toThrow(/预留不足/)
    expect(() => statSync(join(root, "run/E1/g-evo"))).toThrow()

    const result = await runV3Games(request, { reservationMatches: planned.reservedMatches })
    expect(result.billedMatches).toBe(4)
    expect(result.reservedMatches).toBe(4)
    expect(result.contests).toHaveLength(2)

    // 池标签准确 + 目录独立（E/V 不互读）
    const [evo, pub] = result.contests
    expect(evo!.summary.seedPool?.pool).toBe("evidence")
    expect(evo!.summary.seedPool?.poolId).toBe("E1")
    expect(pub!.summary.seedPool?.pool).toBe("rating")
    expect(pub!.summary.seedPool?.poolId).toBe("V1")
    expect(evo!.runDir.startsWith(rootErr(resolve(poolRoots.E1)))).toBe(true)
    expect(pub!.runDir.startsWith(rootErr(resolve(poolRoots.V1)))).toBe(true)
    expect(evo!.runDir).not.toBe(pub!.runDir)

    // 两座成对：每个 seed 两场、planSide 0/1 各一
    for (const contest of result.contests) {
      expect(contest.summary.seatPairs).toBe(true)
      expect(contest.summary.games).toBe(2)
      expect(contest.pairedRows).toHaveLength(1)
      const row = contest.pairedRows[0]!
      expect(row.seed).toBe(contest.slot.seeds[0])
      expect(row.side0.planSide).toBe(0)
      expect(row.side1.planSide).toBe(1)
      expect(row.candidateWins + row.candidateLosses + row.draws).toBe(2)
    }
    expect(result.pairedRows).toHaveLength(2)

    // 真实观测面：boundary 快照与 player trace 都真的落盘
    for (const contest of result.contests) {
      expect(contest.boundarySnapshotFiles.length).toBeGreaterThan(0)
      for (const file of contest.boundarySnapshotFiles) {
        expect(statSync(file).size).toBeGreaterThan(0)
      }
      expect(contest.traceFiles.length).toBeGreaterThanOrEqual(contest.summary.games)
      // portfolio 真的被路由到 single 层（否则这条链只测了个单计划）
      const side0Trace = contest.traceFiles.find((file) => file.endsWith("plan_trace.json"))!
      const trace = JSON.parse(readFileSync(side0Trace, "utf-8"))
      expect(trace.routing).toBe("single:ref")
    }
  }, 120_000)

  it("gate 配对面：base=parent / revised=child，per-group、两座，CRN 键集必须相等", async () => {
    const baseRequest = requestOf({
      candidate: { id: "cand-base", portfolioPath, parentId: "parent-0" },
      poolRoots: { E1: join(root, "gate/base/E1"), V1: join(root, "gate/base/V1") },
    })
    const revisedRequest = requestOf({
      candidate: { id: "cand-child", portfolioPath: childPortfolioPath, parentId: "parent-0" },
      poolRoots: { E1: join(root, "gate/child/E1"), V1: join(root, "gate/child/V1") },
    })
    const base = await runV3Games(baseRequest, { reservationMatches: planV3Games(baseRequest).reservedMatches })
    const revised = await runV3Games(revisedRequest, { reservationMatches: planV3Games(revisedRequest).reservedMatches })

    const pairs = gateSeedPairsOf({ base, revised })
    // 2 组 × 1 seed × 2 座
    expect(pairs).toHaveLength(4)
    expect(new Set(pairs.map((pair) => pair.groupId))).toEqual(new Set(["g-evo", "g-pub"]))
    expect(pairs.filter((pair) => pair.seat === 0)).toHaveLength(2)
    expect(pairs.filter((pair) => pair.seat === 1)).toHaveLength(2)
    for (const pair of pairs) {
      expect(pair.base.candidateId).toBe("cand-base")
      expect(pair.revised.candidateId).toBe("cand-child")
      expect(pair.scoreDelta).toBe((pair.revised.candidateWon ? 1 : 0) - (pair.base.candidateWon ? 1 : 0))
    }
    const score = gateScoreOf(pairs)
    expect(score.pairs).toBe(4)
    expect(score.groups.map((group) => group.groupId)).toEqual(["g-evo", "g-pub"])
    expect(score.wins + score.losses + score.draws).toBe(4)
    expect(score.scoreDelta).toBe(pairs.reduce((sum, pair) => sum + pair.scoreDelta, 0))

    // CRN 不成立时 fail-fast（不同赛程不能配成对）
    const narrowed = requestOf({
      candidate: { id: "cand-child", portfolioPath: childPortfolioPath },
      poolRoots: { E1: join(root, "gate/child2/E1"), V1: join(root, "gate/child2/V1") },
    })
    const narrowedRun = await runV3Games(
      { ...narrowed, schedule: narrowed.schedule.slice(0, 1) },
      { reservationMatches: 2 },
    )
    expect(() => gateSeedPairsOf({ base, revised: narrowedRun })).toThrow(/CRN 不成立/)
  }, 180_000)

  it("规划期拦截：池外 seed / 池根重叠 / caps 不足 / roster 错配", () => {
    const okRoots = { E1: join(root, "plan/E1"), V1: join(root, "plan/V1") }
    const request = requestOf({ candidate: { id: "cand", portfolioPath }, poolRoots: okRoots })

    const foreignSeed = planV3Games({
      ...request,
      schedule: [{ ...request.schedule[0]!, rawSeeds: [V_SEED] }, request.schedule[1]!],
    })
    expect(foreignSeed.errors.join("\n")).toMatch(/不在池 E1/)

    const sharedRoot = planV3Games({ ...request, poolRoots: { E1: join(root, "plan/shared"), V1: join(root, "plan/shared/V1") } })
    expect(sharedRoot.errors.join("\n")).toMatch(/重叠/)

    const overCaps = planV3Games({ ...request, caps: { games: 3, calls: 10, tokens: 10 } })
    expect(overCaps.errors.join("\n")).toMatch(/caps\.games/)

    const wrongRoster = planV3Games({
      ...request,
      schedule: [{ ...request.schedule[0]!, roster: "public" }, request.schedule[1]!],
    })
    expect(wrongRoster.errors.join("\n")).toMatch(/属于 evolution/)
  })

  it("冻结参照身份：planSha256 不匹配则拒绝开跑", async () => {
    const request = requestOf({
      candidate: { id: "cand", portfolioPath },
      poolRoots: { E1: join(root, "sha/E1"), V1: join(root, "sha/V1") },
      evolutionOpponents: [{ ...EVO_OPPONENTS[0]!, planSha256: "0".repeat(64) }],
    })
    await expect(
      runV3Games(request, { reservationMatches: planV3Games(request).reservedMatches }),
    ).rejects.toThrow(/planSha256 不匹配/)
  })

  it("traceSignatures=lean：拒绝非法取值；真对局写 sigHash 指针并通过跨座审计与回填", async () => {
    const baseReq = requestOf({
      candidate: { id: "cand-lean", portfolioPath },
      poolRoots: { E1: join(root, "lean/E1"), V1: join(root, "lean/V1") },
    })
    const badPlan = planV3Games({ ...baseReq, traceSignatures: "compact" as unknown as "lean" })
    expect(badPlan.errors.join("\n")).toContain("traceSignatures")

    const leanReq: V3GamesRequest = { ...baseReq, traceSignatures: "lean" }
    const planned = planV3Games(leanReq)
    expect(planned.errors).toEqual([])

    const result = await runV3Games(leanReq, { reservationMatches: planned.reservedMatches })
    expect(result.billedMatches).toBe(4)

    for (const contest of result.contests) {
      expect(contest.traceFiles.length).toBe(2)
      for (const traceFile of contest.traceFiles) {
        const trace = JSON.parse(readFileSync(traceFile, "utf-8")) as PlanTraceFile
        expect(trace.traceSignatures).toBe("lean")
        expect(trace.sigHashAlgo).toBe(SIG_HASH_ALGO)
        expect(trace.entries.length).toBeGreaterThan(0)
        for (const entry of trace.entries) {
          expect(entry.sigHash).toMatch(/^[0-9a-f]{16}$/)
          expect(entry.stateSignature).toBeUndefined()
        }
        const backfill = await backfillTraceSignatures(dirname(traceFile), trace)
        expect(backfill.attempted).toBe(trace.entries.length)
        expect(backfill.restored).toBeGreaterThan(0)
      }
      expect(contest.opponentArtifacts.length).toBe(2)
      for (const oppTraceFile of contest.opponentArtifacts) {
        const oppTrace = JSON.parse(readFileSync(oppTraceFile, "utf-8")) as PlanTraceFile
        expect(oppTrace.traceSignatures).toBe("lean")
        expect(oppTrace.entries.every((e) => e.sigHash !== undefined && e.stateSignature === undefined)).toBe(true)
      }
    }
  }, 120_000)
})
