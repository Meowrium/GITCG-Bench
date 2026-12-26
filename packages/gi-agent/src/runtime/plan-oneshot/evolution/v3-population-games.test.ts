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
 * v3-population-games 的窄集成测试：真实 `runV3Games`（= `plan:batch` 同一通道）
 * + 真实引擎，但种子/目录隔离在临时目录（测试对局不算实战）。
 *
 * 钉住的口径：计划场数 = `2 × Σ|seeds|` 且必须等于 `trainingGamesTotal`；
 * confirm 增量与 quick **零重叠**（否则重复计数）；公共参照单独算；rate 返回 void；
 * 四个 stage 的落盘 basename 互不相同（装载侧按 basename 判组）。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { validateSeedPoolsV1, type SeedPoolV1, type SeedPoolsV1 } from "../seed-pools.js"
import type { V3ConfigV1, V3OpponentV1 } from "./v3-config.js"
import type { V3PopArtifact, V3PopResult } from "./v3-population-cycle.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import {
  createV3PopulationGamePorts,
  fallbackRateOfSummaries,
  metricsOfEvidence,
  V3_POP_RUN_DIRS,
} from "./v3-population-games.js"
import { judgeV3SinglesRefresh, screenV3QuickCrashFilter } from "./v3-population-cycle.js"

const DECK = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const root = mkdtempSync(join(tmpdir(), "v3-pop-games-"))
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
  return path
}

// 候选 portfolio（General + 绑定参照牌表的 Single）
writeJson("ws/cand/general.json", planOf("gen-r1", { kind: "unknown_deck" }))
writeJson("ws/cand/single.json", planOf("single-r1", { kind: "known_deck", deckCode: DECK }))
const PORTFOLIO = writeJson("ws/cand/portfolio.json", {
  version: "PlanPortfolioV1",
  generalPlan: "general.json",
  singles: [{ opponentDeckCode: DECK, label: "ref", planRef: "single.json" }],
})
const REF_A = writeJson("ws/refs/a.json", planOf("ref-a", { kind: "unknown_deck" }))
const REF_B = writeJson("ws/refs/b.json", planOf("ref-b", { kind: "unknown_deck" }))
const PUB_A = writeJson("ws/refs/pub.json", planOf("pub-a", { kind: "unknown_deck" }))
// 真实冻结指标集：一个 R1 round-end 的 hand.count 指标（id 与 CONFIG.metrics.metricIds 对齐）
writeJson("ws/metrics/set.json", {
  schema: "plan-metric-set/1",
  metrics: [{
    schema: "plan-metric/1",
    id: "m1",
    planVersion: "GamePlanV1",
    layer: "single:ref",
    view: "decision-side",
    checkpoint: { round: 1, at: "round-end" },
    expression: { kind: "field", field: "hand.count" },
  }],
})

const OPPONENTS: V3OpponentV1[] = [
  { id: "ref-a", deckCode: DECK, planPath: REF_A, planId: "ref-a" },
  { id: "ref-b", deckCode: DECK, planPath: REF_B, planId: "ref-b" },
]

const S1 = 930001
const S2 = 930002
const S3 = 930003
function seedsOf(seeds: readonly number[]) {
  return { rawSeeds: seeds, derivedSeeds: seeds.map((seed) => deriveGameSeeds(seed)) }
}
const SEED_POOLS: SeedPoolsV1 = {
  schema: "seed-pools/1",
  deriveVersion: deriveGameSeeds(S1).deriveVersion,
  frozenAt: "2026-12-05T00:00:00.000Z",
  pools: [
    { id: "E1", role: "evidence", round: 1, ...seedsOf([S1, S2, S3]), visibleArtifacts: ["evidence"] },
    // 评级池必须与证据池的 raw/派生值都不相交（跨池碰撞是硬错误）
    { id: "V1", role: "rating", round: 1, ...seedsOf([S1 + 100, S2 + 100]), visibleArtifacts: [] },
  ],
  rotation: [],
}
writeJson("ws/pools.json", SEED_POOLS)
const E1 = SEED_POOLS.pools[0]!
const V1 = SEED_POOLS.pools[1]!

const ARTIFACT: V3PopArtifact = {
  behaviorId: "b-cand",
  dir: join(root, "ws/cand"),
  portfolio: PORTFOLIO,
  // 真实已装载计划（机制摘要由 mechanismSummaryOf(plan) 机械提取）
  plan: planOf("gen-r1", { kind: "unknown_deck" }) as unknown as V3PopArtifact["plan"],
}

const CONFIG: V3ConfigV1 = {
  schema: "plan-evolution-v3/1",
  runId: "pop-smoke",
  arm: "v3-me-mental",
  gameVersion: "v6.3.0",
  rounds: 1,
  deckCode: DECK,
  outDir: "out/pop-smoke",
  seedPoolsPath: "ws/pools.json",
  publicOpponents: [{ id: "pub-a", deckCode: DECK, planPath: PUB_A, planId: "pub-a" }],
  evolutionOpponents: [{ id: "g1", opponents: OPPONENTS }],
  crn: { gamesPerOpponentPerRound: 2, seedsFromEvidencePool: true },
  caps: { games: 64, calls: 8, tokens: 100000 },
  models: { author: { model: "m" } },
  metrics: { setPath: "ws/metrics/set.json", metricIds: ["m1"] },
  population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
} satisfies V3ConfigV1

/** 证据装载器 stub：只验证读的是**真实训练目录并集**，不碰磁盘 */
function fakeEvidence(runDirs: readonly string[]) {
  const games = runDirs.length * 2
  return {
    errors: [] as string[],
    metricSetId: "set",
    poolId: "E1",
    report: {
      coverage: { measured: games, unavailable: 1, allTransferable: true },
      metrics: [{
        id: "m1",
        status: "measured",
        coverage: { measured: games, unavailable: 1, measurableRate: games / (games + 1), unavailableByReason: {} },
        distribution: { mean: 0.5, measuredN: games },
        auc: { estimate: null },
      }],
    },
  } as never
}

function portsOf(reserved: number[] = [], seenDirs: string[][] = []) {
  return createV3PopulationGamePorts({
    workspaceRoot: root,
    config: CONFIG,
    seedPools: SEED_POOLS,
    trainingOpponents: OPPONENTS,
    options: {
      // 生产必须 reserve；测试用显式记录型 stub
      reserve: async (games) => {
        reserved.push(games)
      },
      loadEvidence: (async (input: { runDirs: readonly string[] }) => {
        seenDirs.push([...input.runDirs])
        return fakeEvidence(input.runDirs)
      }) as never,
    },
  })
}

function quickOf(overrides: Partial<V3PopResult> = {}): V3PopResult {
  return {
    behaviorId: ARTIFACT.behaviorId,
    stage: "quick",
    opponentIds: ["ref-a"],
    games: [{ opponentId: "ref-a", seed: S1, planSide: 0, winner: 0, rounds: 3 }],
    trainingDirs: [],
    metrics: {},
    ...overrides,
  }
}

/** 真实证据装载（**不 mock**）：用于端到端证明能读真实落盘文件 */
function realPorts(reserved: number[] = []) {
  return createV3PopulationGamePorts({
    workspaceRoot: root,
    config: CONFIG,
    seedPools: SEED_POOLS,
    trainingOpponents: OPPONENTS,
    options: { reserve: async (games) => { reserved.push(games) } },
  })
}

describe("v3-population-games", () => {
  it("fixture 合法（池清单与派生值自洽）", () => {
    expect(validateSeedPoolsV1(SEED_POOLS).errors).toEqual([])
  })

  it("quick：按显式计划跑两座，场数 = 2×Σ|seeds|，落 quick-train 目录", async () => {
    const reserved: number[] = []
    const ports = portsOf(reserved)
    const plan = [{ opponentId: "ref-a", seeds: [S1] }, { opponentId: "ref-b", seeds: [S2] }]
    const result = await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan,
      trainingGamesTotal: 4,
      outDir: join(root, "g1"),
    })
    expect(result.stage).toBe("quick")
    expect(result.games).toHaveLength(4)
    expect(reserved).toEqual([4])
    expect(result.opponentIds).toEqual(["ref-a", "ref-b"])
    // 两座齐：每个 (对手, seed) 各 0/1 一条
    for (const opponentId of ["ref-a", "ref-b"]) {
      const seats = result.games.filter((game) => game.opponentId === opponentId).map((game) => game.planSide).sort()
      expect(seats).toEqual([0, 1])
    }
    // 落盘目录叶子 basename 带 stage 前缀（装载侧按 basename 判组，跨 stage 不许重名）
    expect(result.trainingDirs.length).toBe(2)
    for (const dir of result.trainingDirs) {
      expect(basename(dir)).toMatch(/^quick-train-ref-[ab]$/)
      expect(existsSync(dir)).toBe(true)
    }
    expect(result.trainingDirs.map((dir) => basename(dir)).sort()).toEqual(["quick-train-ref-a", "quick-train-ref-b"])
    expect(result.metrics.games).toBe(4)
    // F 来自冻结指标集（不是只有 WDL）：缺失写 null，不补 0
    expect(result.metrics["m1.measured"]).toBe(4)
    expect(result.metrics["m1.unavailable"]).toBe(1)
    expect(result.metrics["m1.auc"]).toBeNull()
    expect(result.metrics["m1.mean"]).toBe(0.5)
  }, 240_000)

  it("confirm：只跑增量；与 quick 重叠或被篡改的场数一律拒绝", async () => {
    const seenDirs: string[][] = []
    const ports = portsOf([], seenDirs)
    const quick = quickOf({ trainingDirs: [join(root, "g1-expl")] })
    // 增量 seed 与 quick 不同 ⇒ 通过
    const incremental = await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "confirm",
      previousQuick: quick,
      plan: [{ opponentId: "ref-a", seeds: [S2] }],
      trainingGamesTotal: 2,
      outDir: join(root, "g1"),
    })
    expect(incremental.stage).toBe("confirm")
    expect(incremental.games).toHaveLength(2)
    expect(basename(incremental.trainingDirs[0]!)).toBe("confirm-train-ref-a")
    // Q+C 合并：证据装载读到的是 quick ∪ confirm 的目录并集
    const merged = seenDirs.at(-1)!
    expect(merged).toContain(quick.trainingDirs[0])
    expect(merged).toHaveLength(2)
    // 同 stage 的 quick 目录叶子与 confirm 不同 ⇒ 装载侧不会判 duplicate
    expect(basename(incremental.trainingDirs[0]!)).not.toBe(basename((await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S3] }],
      trainingGamesTotal: 2,
      outDir: join(root, "g1-quick2"),
    })).trainingDirs[0]!))

    // 与 quick 重叠（同 seed 同座次）⇒ 拒绝（否则一场计两次）
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "confirm",
      previousQuick: quick,
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "g1-dup"),
    })).rejects.toThrow(/重叠/)

    // 计划场数与 trainingGamesTotal 不符 ⇒ 拒绝
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 99,
      outDir: join(root, "g1-mismatch"),
    })).rejects.toThrow(/≠ trainingGamesTotal/)

    // confirm 缺 previousQuick ⇒ 拒绝（无法核对增量）
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "confirm",
      plan: [{ opponentId: "ref-a", seeds: [S3] }],
      trainingGamesTotal: 2,
      outDir: join(root, "g1-noquick"),
    })).rejects.toThrow(/previousQuick/)
  }, 240_000)

  it("evaluatePublic：每参照另算，进 publicGames，不碰训练配额", async () => {
    const reserved: number[] = []
    const ports = portsOf(reserved)
    const result = await ports.evaluatePublic({
      generation: 1,
      artifact: ARTIFACT,
      opponents: [CONFIG.publicOpponents[0]!],
      pool: E1 as SeedPoolV1,   // 公共参照在演化期用证据池 seeds 另算
      gamesPerOpponent: 2,
      outDir: join(root, "g-pub"),
    })
    // 1 公共参照 × 1 seed × 2 座
    expect(result.publicGames).toHaveLength(2)
    expect(result.games).toEqual([])
    expect(result.trainingDirs).toEqual([])
    expect(reserved).toEqual([2])
    for (const game of result.publicGames!) expect(game.opponentId).toBe("pub-a")
    // 公共参照真名落盘（roster: "public"），不再是 evolution
    expect(existsSync(join(root, "g-pub", "public-train-pub-a"))).toBe(true)
    expect(result.metrics["m1.measured"]).toBeDefined()
  }, 240_000)

  it("rate：返回 void，落 rating-train，不回灌读数", async () => {
    const reserved: number[] = []
    const ports = portsOf(reserved)
    const outDir = join(root, "g-rate")
    const result = await ports.rate({
      generation: 1,
      artifact: ARTIFACT,
      opponents: OPPONENTS,
      pool: V1 as SeedPoolV1,
      gamesPerOpponent: 2,
      outDir,
    })
    expect(result).toBeUndefined()
    expect(reserved).toEqual([4])
    expect(existsSync(join(outDir, "rating-train-ref-a"))).toBe(true)
    expect(existsSync(join(outDir, "rating-train-ref-b"))).toBe(true)
  }, 240_000)

  it("paired rating plays the refreshed portfolio and rejects a stale ratedHash before reserving games", async () => {
    const reserved: number[] = []
    const ports = createV3PopulationGamePorts({ workspaceRoot: root, config: CONFIG, seedPools: SEED_POOLS,
      trainingOpponents: OPPONENTS, options: { strictV3Control: true, reserve: async n => { reserved.push(n) } },
    })
    const pf = (await loadPortfolioWithValidation(PORTFOLIO)).portfolio
    const generalId = behaviorIdOf([{ route: "general", plan: pf.general }])
    const hash = behaviorIdOf([{ route: "general", plan: pf.general }, ...pf.singles.map(s => ({ route: `single:${s.label}`, plan: s.plan }))])
    const outDir = join(root, "paired-rating")
    const args = { generation: 1, pool: V1, gamesPerOpponent: 2, opponents: [OPPONENTS[0]!], outDir,
      artifact: { ...ARTIFACT, behaviorId: generalId, portfolio: join(root, "not-the-published-portfolio.json") },
      published: { portfolio: PORTFOLIO, path: PORTFOLIO, hash },
    }
    await expect(ports.rate({ ...args, published: { ...args.published, hash: generalId } })).rejects.toThrow(/published portfolio/)
    expect(reserved).toEqual([])
    await ports.rate(args)
    expect(reserved).toEqual([2])
    const trace = JSON.parse(readFileSync(join(outDir, "rating-train-ref-a", "game-0001", "plan_trace.json"), "utf-8"))
    expect(JSON.stringify(trace)).toContain("single-r1")
  }, 240_000)

  const setOfLeafNames = (): Set<string> => new Set(
    Object.values(V3_POP_RUN_DIRS).map((prefix) => `${prefix}-ref-a`),
  )

  it("四个 stage 的落盘 basename 互不相同（否则 loader 判 duplicate）", () => {
    const names = Object.values(V3_POP_RUN_DIRS)
    expect(new Set(names).size).toBe(names.length)
    // 明确钉住前缀语义：quick / confirm 分别是 quick-train / confirm-train
    expect(V3_POP_RUN_DIRS.quick).toBe("quick-train")
    expect(V3_POP_RUN_DIRS.confirm).toBe("confirm-train")
    // 叶子目录 = <prefix>-<opponentId> ⇒ 跨 stage 亦不重名
    expect(setOfLeafNames()).toEqual(new Set(["quick-train-ref-a", "confirm-train-ref-a", "public-train-ref-a", "rating-train-ref-a"]))
    for (const name of names) expect(name).not.toBe("stage")
    expect(names).not.toContain("train")
  })

  it("池身份强校验：V 池不能进训练入口，H 池无入口，代次不符即拒", async () => {
    const ports = portsOf()
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: V1 as SeedPoolV1,   // 真评级池，即便与 config 属性一致也不放行
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "pool-v"),
    })).rejects.toThrow(/只接受证据池/)

    const H = { ...E1, id: "H1", role: "heldout" as const, round: null } as unknown as SeedPoolV1
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: H,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "pool-h"),
    })).rejects.toThrow(/H 池/)

    // 代次不符（E1 是 round 1，generation 2）
    await expect(ports.evaluate({
      generation: 2,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "pool-round"),
    })).rejects.toThrow(/只有 \d+ 个 raw seed|代次必须等于 generation|seedPools 里没有池/)

    // rate 只接受评级池
    await expect(ports.rate({
      generation: 1,
      artifact: ARTIFACT,
      opponents: OPPONENTS,
      pool: E1 as SeedPoolV1,
      gamesPerOpponent: 2,
      outDir: join(root, "pool-rate-e"),
    })).rejects.toThrow(/只接受评级池/)
  }, 120_000)

  it("rate 只认本代评级池：其它代次的 V 池一律拒绝", async () => {
    const ports = portsOf()
    // V1 是 round 1；用 generation 2 调用 ⇒ 拒（不是"整数就放行"）
    await expect(ports.rate({
      generation: 2,
      artifact: ARTIFACT,
      opponents: OPPONENTS,
      pool: V1 as SeedPoolV1,
      gamesPerOpponent: 2,
      outDir: join(root, "rate-wrong-round"),
    })).rejects.toThrow(/代次必须等于 generation/)
  }, 120_000)

  it("未知对手 id（roster 里没有）直接拒绝，不猜牌表", async () => {
    const ports = portsOf()
    await expect(ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ghost", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "g-ghost"),
    })).rejects.toThrow(/训练 roster 里没有对手 ghost/)
  }, 120_000)
})

describe("真实指标集端到端（不 mock 装载器）", () => {
  it("读真实 boundary/trace 文件：gameVersion、metricIds 的 F、Q/C 合并后 n 分母", async () => {
    const ports = realPorts()
    const outDir = join(root, "e2e")
    const quick = await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir,
    })
    // 1) F 真的来自冻结指标集（不是 WDL 拼装）
    expect(quick.metrics.reportMetricSetId).toBeTypeOf("string")
    // 真实读数：F 的可用性看 measured / measurableRate / mean，**不是** status
    // （status 是指标级更严判定：AUC 不可算时会是 unavailable，但样本确实测到了）
    const quickMeasured = Number(quick.metrics["m1.measured"])
    const quickN = Number(quick.metrics["m1.n"])
    expect(quickMeasured).toBeGreaterThanOrEqual(2)
    expect(Number(quick.metrics["m1.measurableRate"])).toBeGreaterThan(0)
    expect(typeof quick.metrics["m1.mean"]).toBe("number")
    expect(quick.metrics["m1.auc"]).toBeNull()
    expect(quickN).toBeGreaterThan(0)

    // 2) 实际游戏版本 = config 显式传下去的那个（此前后备会静默回落最新版）
    const gameDir = join(quick.trainingDirs[0]!, "game-0001")
    const trace = JSON.parse(readFileSync(join(gameDir, "plan_trace.json"), "utf-8")) as { gameVersion?: string }
    expect(trace.gameVersion).toBe(CONFIG.gameVersion)
    // boundary 快照真的落盘（真实文件的另一证）
    expect(existsSync(join(gameDir, "plan_boundary_snapshots.json"))).toBe(true)

    // 3) Q+C 合并：对并集重算 ⇒ 分母增大，不是两个均值平均
    const confirm = await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "confirm",
      previousQuick: quick,
      plan: [{ opponentId: "ref-a", seeds: [S2] }],
      trainingGamesTotal: 2,
      outDir,
    })
    expect(Number(confirm.metrics["m1.n"])).toBeGreaterThan(quickN)
    expect(Number(confirm.metrics["m1.measured"])).toBeGreaterThan(quickMeasured)
  }, 300_000)

  it("traceSignatures=lean 透传到真实种群对局并正常产出指标", async () => {
    const reserved: number[] = []
    const ports = createV3PopulationGamePorts({
      workspaceRoot: root,
      config: CONFIG,
      seedPools: SEED_POOLS,
      trainingOpponents: OPPONENTS,
      options: {
        traceSignatures: "lean",
        reserve: async (games) => {
          reserved.push(games)
        },
      },
    })
    const result = await ports.evaluate({
      generation: 1,
      artifact: ARTIFACT,
      pool: E1 as SeedPoolV1,
      stage: "quick",
      plan: [{ opponentId: "ref-a", seeds: [S1] }],
      trainingGamesTotal: 2,
      outDir: join(root, "e2e-lean"),
    })
    expect(reserved).toEqual([2])
    expect(Number(result.metrics["m1.measured"])).toBeGreaterThanOrEqual(2)
    const gameDir = join(result.trainingDirs[0]!, "game-0001")
    const trace = JSON.parse(readFileSync(join(gameDir, "plan_trace.json"), "utf-8")) as {
      traceSignatures?: string
      entries: Array<{ sigHash?: string; stateSignature?: string }>
    }
    expect(trace.traceSignatures).toBe("lean")
    expect(trace.entries.length).toBeGreaterThan(0)
    expect(trace.entries.every((e) => e.sigHash !== undefined && e.stateSignature === undefined)).toBe(true)
  }, 240_000)

  it("P0-6：fallbackRateOfSummaries / metricsOfEvidence 回填 fallbackRate 并联动崩溃过滤与 Singles 回退守卫", () => {
    expect(fallbackRateOfSummaries([])).toBeNull()
    expect(fallbackRateOfSummaries([
      { games: 10, fallbackRate: 0.5 },
      { games: 10, fallbackRate: 0.6 },
    ])).toBeCloseTo(0.55)
    expect(fallbackRateOfSummaries([
      { actionDecisionCounts: { total: 40, fallback: 22 } },
      { actionDecisionCounts: { total: 60, fallback: 33 } },
    ])).toBeCloseTo(0.55)

    const evidence = fakeEvidence([]) as never
    const metrics = metricsOfEvidence(evidence, [], 0.55)
    expect(metrics.fallbackRate).toBe(0.55)

    const crash = screenV3QuickCrashFilter({
      candidates: [
        { candidateId: "bad", winRate: 0.3, fallbackRate: Number(metrics.fallbackRate) },
        { candidateId: "ok", winRate: 0.6, fallbackRate: 0.02 },
      ],
      parentBaselineWinRate: 0.5,
    })
    expect(crash.culled.map((c) => c.candidateId)).toEqual(["bad"])
    expect(crash.culled[0]!.reason).toContain("fallbackRate")

    const pairedGames = [1, 2, 3, 4].flatMap((seed) => ([
      { opponentId: "ref-a", seed, planSide: 0 as const, winner: 0 as const, rounds: 5 },
      { opponentId: "ref-a", seed, planSide: 1 as const, winner: 1 as const, rounds: 5 },
    ]))
    const judge = judgeV3SinglesRefresh({
      champion: {
        behaviorId: "champ",
        stage: "confirm",
        opponentIds: ["ref-a"],
        games: pairedGames,
        trainingDirs: [],
        metrics: metricsOfEvidence(evidence, [], 0.01),
      },
      published: {
        behaviorId: "pub",
        stage: "confirm",
        opponentIds: ["ref-a"],
        games: pairedGames,
        trainingDirs: [],
        metrics: metricsOfEvidence(evidence, [], 0.55),
      },
      opponents: [OPPONENTS[0]!],
    })
    expect(judge.adopt).toBe(false)
    expect(judge.guard).toBe("fallback-regressed")
  })
})
