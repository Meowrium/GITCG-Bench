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

/**
 * v3-population-cycle：**真实临时目录 + 真调度 + 真 wx 产物 + 真 selection/history**。
 *
 * 只把模型/引擎端口换成受控实现；排名、父代池、机制摘要、共享历史全部走真模块。
 * 断言集中在**调度契约**上（两阶段、预算上界、目录归属、wx、历史口径），
 * 不重复测 selection/history 内部判据（它们有自己的测试）。
 */

import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  defaultOpenerCharacterIdOf,
  gameAllocationOf,
  incrementPlanOf,
  mergeResultsOf,
  pcAtOf,
  pickOperatorOf,
  populationOperatorSeed,
  plannedGamesOf,
  screenV3QuickCrashFilter,
  judgeV3SinglesRefresh,
  runV3PopulationCycle,
  stageOf,
  type V3PopArtifact,
  type V3PopGame,
  type V3PopGameRequest,
  type V3PopPorts,
  type V3PopResult,
  type V3PopUsage,
} from "./v3-population-cycle.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { V3OperatorError } from "./v3-population-operators.js"
import type { V3ConfigV1, V3OpponentV1 } from "./v3-config.js"
import type { SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
async function newOutDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-pop-"))
  tempDirs.push(dir)
  return dir
}

const HELDOUT = [9001, 9002]

function seedPoolsFixture(rounds: number): SeedPoolsV1 {
  const pool = (id: string, role: SeedPoolV1["role"], round: number | null, rawSeeds: number[]): SeedPoolV1 =>
    ({ id, role, round, rawSeeds, derivedSeeds: [], visibleArtifacts: [] })
  const pools: SeedPoolV1[] = []
  for (let round = 0; round <= rounds; round++) {
    pools.push(pool(`E${round}`, "evidence", round, Array.from({ length: 8 }, (_, i) => 1000 * (round + 1) + i)))
    pools.push(pool(`V${round}`, "rating", round, Array.from({ length: 8 }, (_, i) => 5000 * (round + 1) + i)))
  }
  pools.push(pool("H1", "heldout", null, [...HELDOUT]))
  return { schema: "seed-pools/1", deriveVersion: 1, frozenAt: "2026-12-05T00:00:00.000Z", pools, rotation: [] } as unknown as SeedPoolsV1
}

const opponent = (id: string): V3OpponentV1 =>
  ({ id, deckCode: `DECK-${id}`, planPath: `plans/${id}.json`, planId: `plan-${id}` })

/** 最小可用计划：机制摘要只读 opening/intents/rules，其它字段用不到 */
const planOf = (opener: number): GamePlanV1 =>
  ({ version: "game-plan/1", opening: { chooseActive: [{ characterDefId: opener }], mulligan: [], reroll: [] }, intents: [], rules: [] }) as unknown as GamePlanV1

function configFixture(options: { rounds: number; n0?: number; npop?: number; k?: number; neRounds?: number; meRounds?: number }): V3ConfigV1 {
  return {
    schema: "v3-config/1",
    runId: "run-pop-test",
    arm: "v3-me-mental",
    gameVersion: "v6.3.0",
    rounds: options.rounds,
    deckCode: "OWN-Deck",
    outDir: "out/pop",
    seedPoolsPath: "pools.json",
    publicOpponents: [opponent("pub_a"), opponent("pub_b")],
    evolutionOpponents: [{ id: "g1", opponents: [opponent("tr_a"), opponent("tr_b")] }],
    crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true },
    caps: { games: 1e6, calls: 1e6, tokens: 1e9 },
    models: { author: { model: "m" } },
    metrics: {},
    population: {
      n0: options.n0 ?? 4,
      npop: options.npop ?? 2,
      k: options.k ?? 3,
      neRounds: options.neRounds ?? 2,
      meRounds: options.meRounds ?? 1,
      pcStart: 0.7,
      pcEnd: 0.5,
    },
  } as unknown as V3ConfigV1
}

type Strength = "win" | "lose" | "draw" | "mixed"

interface Recorder {
  author: Array<{ generation: number; index: number; outDir: string; previousMechanisms: readonly string[] }>
  crossover: Array<{ generation: number; neRound: number; parentTrainingDirs: readonly [readonly string[], readonly string[]]; outDir: string }>
  mutate: Array<{ generation: number; trainingDirs: readonly string[]; outDir: string }>
  metaInsight: Array<{ generation: number; modelSection: string; withheld: readonly string[]; historyEvents: number }>
  metaInject: Array<Record<string, unknown>>
  evaluate: Array<{ generation: number; behaviorId: string; stage: "quick" | "confirm"; plan: readonly V3PopGameRequest[]; trainingGamesTotal: number; hasPreviousQuick: boolean; outDir: string }>
  evaluatePublic: Array<{ generation: number; behaviorId: string; outDir: string }>
  rate: Array<{ generation: number; behaviorId: string; dir: string }>
  refreshSingles: Array<{ generation: number; behaviorId: string }>
}

function makeHarness(options?: { strengthOf?: (behaviorId: string) => Strength; publicRefsEmpty?: boolean }): {
  ports: V3PopPorts
  log: Recorder
} {
  const log: Recorder = {
    author: [], crossover: [], mutate: [], metaInsight: [], metaInject: [],
    evaluate: [], evaluatePublic: [], rate: [], refreshSingles: [],
  }
  let seq = 0
  let openerSeq = 1104
  const strengthOf = options?.strengthOf ?? ((behaviorId: string) => (behaviorId.startsWith("auth") ? "lose" : "win"))

  const artifactOf = async (behaviorId: string, outDir: string): Promise<V3PopArtifact> => ({
    behaviorId,
    dir: outDir,
    portfolio: `pf-${behaviorId}`,
    plan: planOf(openerSeq++),
  })

  const gamesOf = (plan: readonly V3PopGameRequest[], behaviorId: string): { games: V3PopGame[]; dirs: string[] } => {
    const strength = strengthOf(behaviorId)
    const games: V3PopGame[] = []
    const dirs: string[] = []
    for (const request of plan) {
      for (const seed of request.seeds) {
        for (const seat of [0, 1] as const) {
          const mode: Strength = strength === "mixed" ? (seed % 2 === 0 ? "win" : "lose") : strength
          const winner: 0 | 1 | null = mode === "draw" ? null : mode === "win" ? seat : (seat === 0 ? 1 : 0)
          games.push({ opponentId: request.opponentId, seed, planSide: seat, winner, rounds: 6 })
          dirs.push(join("battles", behaviorId, `${request.opponentId}-${seed}-${seat}`))
        }
      }
    }
    return { games, dirs }
  }

  const ports: V3PopPorts = {
    async authorGeneral(input) {
      log.author.push({ generation: input.generation, index: input.index, outDir: input.outDir, previousMechanisms: [...input.previousMechanisms] })
      return artifactOf(`auth-${seq++}`, input.outDir)
    },
    async crossover(input) {
      log.crossover.push({ generation: input.generation, neRound: input.neRound, parentTrainingDirs: [input.parentTrainingDirs[0], input.parentTrainingDirs[1]], outDir: input.outDir })
      const artifact = await artifactOf(`cross-${seq++}`, input.outDir)
      return {
        ...artifact,
        crossoverSummary: "把一方的开局首发与另一方的中局意图拼接。删掉了一条互相冲突的优先级规则。新增一处早结束的分支处理。",
        contributions: [
          { parentBehaviorId: input.parents[0].behaviorId, modules: ["opening"] },
          { parentBehaviorId: input.parents[1].behaviorId, modules: ["intents"] },
        ],
      }
    },
    async mutate(input) {
      log.mutate.push({ generation: input.generation, trainingDirs: input.trainingDirs, outDir: input.outDir })
      const artifact = await artifactOf(`mut-${seq++}`, input.outDir)
      return {
        ...artifact,
        mutationSummary: "把回合末的倾泻牌改成早结束。联合预留骰闸，避免关键回合缺骰。",
      }
    },
    async metaInsight(input) {
      log.metaInsight.push({
        generation: input.generation,
        modelSection: input.modelSection,
        withheld: input.withheld,
        historyEvents: input.history.events.length,
      })
      return { convergence: "steady", insight: `insight@g${input.generation}` }
    },
    async metaInject(input) {
      log.metaInject.push({ ...input })
      const out: V3PopArtifact[] = []
      for (let index = 0; index < input.count; index++) {
        out.push(await artifactOf(`inject-${seq++}`, join(input.outDir, `child-${index}`)))
      }
      return out
    },
    async evaluate(input) {
      log.evaluate.push({
        generation: input.generation,
        behaviorId: input.artifact.behaviorId,
        stage: input.stage,
        plan: input.plan.map((request) => ({ opponentId: request.opponentId, seeds: [...request.seeds] })),
        trainingGamesTotal: input.trainingGamesTotal,
        hasPreviousQuick: input.previousQuick !== undefined,
        outDir: input.outDir,
      })
      const { games, dirs } = gamesOf(input.plan, input.artifact.behaviorId)
      return {
        behaviorId: input.artifact.behaviorId,
        stage: input.stage,
        opponentIds: [...new Set(input.plan.map((request) => request.opponentId))],
        games,
        trainingDirs: dirs.map((dir) => join(input.outDir, dir)),
        metrics: {
          "agg.threat.mean": 0.62,
          "agg.threat.measured": 12,
          "risk.mistake.mean": 0.3,
          "risk.mistake.measured": 12,
          // 无样本：均值必须被历史省略、支撑键保留为显式 NA
          "deck.coverage.mean": 0.9,
          "deck.coverage.measured": 0,
        },
      }
    },
    async evaluatePublic(input) {
      log.evaluatePublic.push({ generation: input.generation, behaviorId: input.artifact.behaviorId, outDir: input.outDir })
      if (options?.publicRefsEmpty === true) {
        return { behaviorId: input.artifact.behaviorId, stage: "confirm", opponentIds: [], games: [], trainingDirs: [], metrics: {} }
      }
      const plan: V3PopGameRequest[] = input.opponents.map((opp) => ({ opponentId: opp.id, seeds: [1, 2] }))
      const { games } = gamesOf(plan, input.artifact.behaviorId)
      return {
        behaviorId: input.artifact.behaviorId,
        stage: "confirm",
        opponentIds: plan.map((row) => row.opponentId),
        games: [],
        trainingDirs: [],
        metrics: {},
        publicGames: games,
      }
    },
    async rate(input) {
      log.rate.push({ generation: input.generation, behaviorId: input.artifact.behaviorId, dir: input.outDir })
    },
    async refreshSingles(input) {
      log.refreshSingles.push({ generation: input.generation, behaviorId: input.general.behaviorId })
      return { portfolio: `pf-${input.general.behaviorId}-singles`, behaviorId: input.general.behaviorId }
    },
    async usage(): Promise<V3PopUsage> {
      return { games: log.evaluate.length * 2 + log.evaluatePublic.length * 3 + log.rate.length * 5, calls: log.rate.length, tokens: log.evaluate.length }
    },
  }
  return { ports, log }
}

// ── 纯判据 ────────────────────────────────────────────────────────────

describe("v3-population-cycle：纯判据", () => {
  const roster = [opponent("a"), opponent("b")]
  const seeds = [11, 12, 13, 14]

  it("gameAllocationOf：轮转摊分、前缀性质、容量与偶数校验", () => {
    const alloc = gameAllocationOf({ roster, rawSeeds: seeds, totalGames: 8 })
    expect(plannedGamesOf(alloc)).toBe(8)
    expect(alloc.map((row) => `${row.opponentId}:${row.seeds.join(",")}`)).toEqual(["a:11,12", "b:11,12"])
    const bigger = gameAllocationOf({ roster, rawSeeds: seeds, totalGames: 16 })
    const increment = incrementPlanOf(bigger, alloc)
    expect(plannedGamesOf(increment)).toBe(8)
    expect(increment.map((row) => `${row.opponentId}:${row.seeds.join(",")}`)).toEqual(["a:13,14", "b:13,14"])
    expect(() => gameAllocationOf({ roster, rawSeeds: seeds, totalGames: 18 })).toThrow(/超出 E_r 可用容量/)
    expect(() => gameAllocationOf({ roster, rawSeeds: seeds, totalGames: 7 })).toThrow(/必须是偶数/)
  })

  it("mergeResultsOf：并成 confirm 终计数并去重", () => {
    const quick: V3PopResult = {
      behaviorId: "b1", stage: "quick", opponentIds: ["a"],
      games: [{ opponentId: "a", seed: 1, planSide: 0, winner: 0, rounds: 6 }],
      trainingDirs: ["d1"], metrics: { m: 1 },
    }
    const increment: V3PopResult = {
      behaviorId: "b1", stage: "confirm", opponentIds: ["a"],
      games: [{ opponentId: "a", seed: 2, planSide: 0, winner: 1, rounds: 6 }],
      trainingDirs: ["d2"], metrics: { n: 2 },
    }
    const merged = mergeResultsOf(quick, increment)
    expect(merged.stage).toBe("confirm")
    expect(merged.games).toHaveLength(2)
    expect(merged.trainingDirs).toEqual(["d1", "d2"])
    expect(() => mergeResultsOf(quick, { ...increment, behaviorId: "other" })).toThrow(/不是同一候选/)
  })

  it("paired arms share operator draws without changing legacy runId seeding", () => {
    expect(populationOperatorSeed("v3-run", "pair")).toBe(populationOperatorSeed("v4-run", "pair"))
    expect(populationOperatorSeed("v4-run", "pair")).toBe(populationOperatorSeed("pair"))
    expect(populationOperatorSeed("v3-run")).not.toBe(populationOperatorSeed("v4-run"))
    expect(populationOperatorSeed("v3-run", "pair", 0)).toBe(0)
  })

  it("stageOf / pcAtOf / pickOperatorOf", () => {
    const population = configFixture({ rounds: 6 }).population!
    expect([1, 2, 3, 4, 5, 6, 7].map((g) => stageOf(population, g))).toEqual(["ne", "ne", "me", "ne", "ne", "me", "ne"])
    expect(pcAtOf(population, 0, 2)).toBeCloseTo(0.7, 10)
    expect(pcAtOf(population, 1, 2)).toBeCloseTo(0.5, 10)
    expect(pickOperatorOf(0.7, 0.69)).toBe("crossover")
    expect(pickOperatorOf(0.7, 0.7)).toBe("mutate")
  })
})

// ── 两阶段调度 ────────────────────────────────────────────────────────

describe("v3-population-cycle：两阶段调度", () => {
  it("a mislabeled artifact from an injected port cannot spend any Q games", async () => {
    const config = configFixture({ rounds: 1 })
    const { ports, log } = makeHarness()
    const original = ports.authorGeneral
    ports.authorGeneral = async input => ({ ...await original(input), plan: { opening: {}, rules: [] } as unknown as GamePlanV1, behaviorId: "foreign-arm" })
    await expect(runV3PopulationCycle({ config, seedPools: seedPoolsFixture(1), outDir: await newOutDir(), operatorSeedKey: "pair", ports, stages: { quickGames: 16, confirmGames: 32 } })).rejects.toThrow(/behaviorId/)
    expect(log.evaluate).toHaveLength(0)
    expect(log.rate).toHaveLength(0)
  })

  it("g0：N0 全员 Q → 只入围者补 C；子代产出时只跑 Q", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 4, npop: 2, k: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness()
    await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(1), outDir, ports, rngSeed: 5, stages: { quickGames: 16, confirmGames: 32 } })

    // g0：4 个候选各一次 Q；极端崩溃过滤器保留未崩盘候选进 C
    const g0Quick = log.evaluate.filter((row) => row.generation === 0 && row.stage === "quick")
    const g0Confirm = log.evaluate.filter((row) => row.generation === 0 && row.stage === "confirm")
    expect(g0Quick).toHaveLength(4)
    expect(g0Confirm.length).toBeGreaterThan(0)
    expect(g0Confirm.length).toBeLessThanOrEqual(4)
    // confirm 只跑增量（16 → 32 ⇒ 增量 16 场），且带 previousQuick
    for (const row of g0Confirm) {
      expect(row.trainingGamesTotal).toBe(16)
      expect(row.hasPreviousQuick).toBe(true)
    }
  })

  it("Task 5 极端崩溃过滤器：仅淘汰落后 ≥25pp 或 fallback≥40% 的个体，保留结构/ME 微弱波动候选", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 2, n0: 4, npop: 2, k: 3, neRounds: 2, meRounds: 0 })
    const { ports, log } = makeHarness()
    await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(2), outDir, ports, rngSeed: 7, stages: { quickGames: 16, confirmGames: 32 } })
    for (const generation of [1, 2]) {
      const confirmations = log.evaluate.filter((row) => row.generation === generation && row.stage === "confirm")
      expect(confirmations.length).toBeGreaterThan(0)
    }
    const screened = screenV3QuickCrashFilter({
      parentBaselineWinRate: 0.5,
      candidates: [
        { candidateId: "champ", winRate: 0.5, fallbackRate: 0, isChampion: true },
        { candidateId: "me_dip", winRate: 0.31, fallbackRate: 0.05 }, // -19pp (< 25pp) -> KEEP
        { candidateId: "crash_wr", winRate: 0.2, fallbackRate: 0 },     // -30pp -> CULL
        { candidateId: "crash_fb", winRate: 0.45, fallbackRate: 0.45 }, // fb 45% -> CULL
      ],
    })
    expect(screened.passedIds).toEqual(["champ", "me_dip"])
    expect(screened.culled.map((c) => c.candidateId)).toEqual(["crash_wr", "crash_fb"])
  })

  it("证据目录归当代所有：绝不写 artifact.dir，也不写 r0 目录", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 2, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 0 })
    const { ports, log } = makeHarness()
    await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(2), outDir, ports, rngSeed: 11, stages: { quickGames: 16, confirmGames: 32 } })
    // 每代评测都落在 g{n}/candidates/<id>/... 下；g1 的父代证据不得写回 g0
    for (const row of log.evaluate.filter((row) => row.generation >= 1)) {
      expect(row.outDir).toContain(join(`g${row.generation}`, "candidates"))
      expect(row.outDir).not.toContain(join("g0", "candidates"))
    }
    for (const row of log.evaluatePublic) expect(row.outDir).toContain(join("candidates"))
  })

  it("历史只记证据池读数，且 metaInsight 拿到已裁剪的模型段", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })
    const { ports, log } = makeHarness()
    const result = await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 13, stages: { quickGames: 16, confirmGames: 32 } })
    expect(result.history.events.length).toBeGreaterThan(0)
    for (const event of result.history.events) {
      if (event.kind === "evaluated") expect(event.pool).toBe("evidence")
    }
    // 只有 ME 代（g3）会调 metaInsight，且拿到裁剪后的段落
    expect(log.metaInsight.map((row) => row.generation)).toEqual([3])
    expect(typeof log.metaInsight[0]!.modelSection).toBe("string")
    expect(Array.isArray(log.metaInsight[0]!.withheld)).toBe(true)
    // 历史水位冻结（只追加）
    expect(result.history.sealedThrough).toBe(result.history.events.length)
  })

  it("ME2 不收 trainingDirs", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, neRounds: 2, meRounds: 1 })
    const { ports, log } = makeHarness()
    await runV3PopulationCycle({
      config, seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 17,
      stages: { quickGames: 16, confirmGames: 32 }, ownFaces: ["face-1104"],
    })
    expect(Object.keys(log.metaInject[0]!).sort()).toEqual(["best", "count", "generation", "insight", "outDir", "ownFaces"])
    expect(log.metaInject[0]!.ownFaces).toEqual(["face-1104"])
  })

  it("公参只读不混训练：publicGames 独立通道", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness()
    await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(1), outDir, ports, rngSeed: 19, stages: { quickGames: 16, confirmGames: 32 } })
    expect(log.evaluatePublic.length).toBeGreaterThan(0)
    // 训练评测的计划里不出现公共参照对手
    const publicIds = new Set(config.publicOpponents.map((opp) => opp.id))
    for (const row of log.evaluate) {
      for (const request of row.plan) expect(publicIds.has(request.opponentId)).toBe(false)
    }
  })
})

// ── wx 与命名空间 ─────────────────────────────────────────────────────

describe("v3-population-cycle：wx 产物与占位", () => {
  it("重跑同一 outDir ⇒ 任何端口运行之前失败，旧文件不变", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const pools = seedPoolsFixture(1)
    const first = makeHarness()
    await runV3PopulationCycle({ config, seedPools: pools, outDir, ports: first.ports, rngSeed: 23, stages: { quickGames: 16, confirmGames: 32 } })
    const before = await readFile(join(outDir, "checkpoint-g0.json"), "utf8")

    const second = makeHarness()
    await expect(runV3PopulationCycle({ config, seedPools: pools, outDir, ports: second.ports, rngSeed: 23, stages: { quickGames: 16, confirmGames: 32 } }))
      .rejects.toMatchObject({ code: "EEXIST" })
    expect(second.log.author).toHaveLength(0)
    expect(second.log.evaluate).toHaveLength(0)
    expect(await readFile(join(outDir, "checkpoint-g0.json"), "utf8")).toBe(before)
  })

  it("checkpoint 含真实机制拓扑（不是算子名）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports } = makeHarness()
    const result = await runV3PopulationCycle({ config, seedPools: seedPoolsFixture(1), outDir, ports, rngSeed: 29, stages: { quickGames: 16, confirmGames: 32 } })
    for (const row of result.checkpoints) {
      expect(row.topologyHash).toMatch(/^[0-9a-f]{12}$/)
      expect(row.behaviorId).not.toBe(row.topologyHash)
    }
    const onDisk = JSON.parse(await readFile(join(outDir, "checkpoint-g0.json"), "utf8")) as { topologyHash: string }
    expect(onDisk.topologyHash).toBe(result.checkpoints[0]!.topologyHash)
  })

  it("预算越界 / 顺序非法 ⇒ fail-fast，且不落任何代目录", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 3, neRounds: 1, meRounds: 0 })
    const { ports } = makeHarness()
    const pools = seedPoolsFixture(1)
    await expect(runV3PopulationCycle({ config, seedPools: pools, outDir, ports, stages: { quickGames: 16, confirmGames: 49 } }))
      .rejects.toThrow(/超出规格上限 48/)
    await expect(runV3PopulationCycle({ config, seedPools: pools, outDir, ports, stages: { quickGames: 32, confirmGames: 16 } }))
      .rejects.toThrow(/confirmGames/)
    await expect(runV3PopulationCycle({ config, seedPools: pools, outDir, ports, stages: { quickGames: 34, confirmGames: 34 } }))
      .rejects.toThrow(/超出 E_r 可用容量/)
    expect((await stat(join(outDir, "g0")).catch(() => null))).toBeNull()
  })
})

describe("算子失败 transcript 的调度写入", () => {
  it("两次失败都保留标准 usage 记录，且不阻断后续代数", async () => {
    const outDir = await newOutDir()
    const { ports } = makeHarness()
    ports.metaInsight = async () => {
      throw new V3OperatorError("invalid-json", "metaInsight: incomplete JSON", {
        operator: "metaInsight",
        transcript: [{ turn: 1, command: "metaInsight", raw: "{", finishReason: "length", model: "fixture-model", usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } }],
      })
    }
    const result = await runV3PopulationCycle({
      config: configFixture({ rounds: 3, n0: 3, npop: 1, k: 3, neRounds: 2, meRounds: 1 }),
      seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 31,
      stages: { quickGames: 16, confirmGames: 32 },
    })
    expect(result.checkpoints.map((row) => row.generation)).toEqual([0, 1, 2, 3])
    for (const directory of [join(outDir, "g3", "me", "insight"), join(outDir, "g3", "me", "insight-retry1")]) {
      const rows = (await readFile(join(directory, "operator.transcript.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ turn: 1, command: "metaInsight", finishReason: "length", usage: { prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 } })
    }
  })
})

// ── 早期指标投影与 checkpoint 的 rated 字段 ────────────────────────────

describe("v3-population-cycle：早期指标投影与 rated 字段", () => {
  it("checkpoint 的 ratedPath/ratedHash 永不留空；周期末 ratedPhase = published", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })
    const { ports, log } = makeHarness()
    const result = await runV3PopulationCycle({
      config, seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 31,
      stages: { quickGames: 16, confirmGames: 32 },
      metricPolarity: { "agg.threat": "higher" },
    })
    const byGeneration = new Map(result.checkpoints.map((row) => [row.generation, row]))
    expect(byGeneration.get(0)!.ratedPhase).toBe("general")
    expect(byGeneration.get(3)!.ratedPhase).toBe("published")
    for (const row of result.checkpoints) {
      expect((row.ratedPath ?? "").length).toBeGreaterThan(0)
      expect((row.ratedHash ?? "").length).toBeGreaterThan(0)
    }
    // published 的 portfolio 来自 refreshSingles 返回，而不是 General 的 portfolio
    expect(byGeneration.get(3)!.ratedPortfolio).toContain("-singles")
    expect(log.refreshSingles.map((row) => row.generation)).toEqual([3])
    expect(result.history.events.some((event) => event.kind === "error" && event.code === "singles-validation-skipped-legacy-port")).toBe(true)
    expect(result.generations.map((row) => row.parentPool.length)).toEqual([3, 3, 3, 3])
    expect(result.generations.every((row) => new Set(row.parentPool).size === row.parentPool.length)).toBe(true)
    expect(result.generations.every((row) => row.parentPool.includes(row.selected.behaviorId))).toBe(true)
  })

  it.each([
    { name: "显著劣化则拒绝并保留纯 General", champion: "win" as const, published: "lose" as const, adopted: false },
    { name: "同种子显著优于纯 General 则采纳", champion: "mixed" as const, published: "win" as const, adopted: true },
  ])("refreshSingles 同种子 CRN 闸：$name", async ({ champion, published, adopted }) => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 1, npop: 0, k: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({
      strengthOf: (behaviorId) => behaviorId === "published-candidate" ? published : champion,
    })
    ports.refreshSingles = async (input) => ({
      portfolio: `pf-${input.general.behaviorId}-singles`,
      behaviorId: "published-candidate",
    })
    const validation: Array<{ championId: string; publishedId: string; plan: readonly V3PopGameRequest[] }> = []
    ports.evaluatePublished = async (input) => {
      validation.push({
        championId: input.champion.behaviorId,
        publishedId: input.artifact.behaviorId,
        plan: input.plan.map((request) => ({ opponentId: request.opponentId, seeds: [...request.seeds] })),
      })
      return ports.evaluate({
        generation: input.generation,
        artifact: input.artifact,
        pool: input.pool,
        stage: "quick",
        plan: input.plan,
        trainingGamesTotal: input.trainingGamesTotal,
        outDir: input.outDir,
      })
    }
    const result = await runV3PopulationCycle({
      config,
      seedPools: seedPoolsFixture(1),
      outDir,
      ports,
      rngSeed: 41,
      stages: { quickGames: 16, confirmGames: 32 },
    })

    expect(validation).toHaveLength(1)
    expect(validation[0]!.publishedId).toBe("published-candidate")
    expect(validation[0]!.plan).toEqual(gameAllocationOf({ roster: config.evolutionOpponents[0]!.opponents, rawSeeds: seedPoolsFixture(1).pools.find((pool) => pool.id === "E1")!.rawSeeds, totalGames: 32 }))
    const checkpoint = result.checkpoints.find((row) => row.generation === 1)!
    const rejection = result.history.events.find((event) => event.kind === "error" && event.code === "singles-rejected-keep-general")
    if (adopted) {
      expect(checkpoint.ratedPhase).toBe("published")
      expect(checkpoint.ratedPortfolio).toBe("pf-auth-0-singles")
      expect(result.published?.behaviorId).toBe("published-candidate")
      expect(rejection).toBeUndefined()
    } else {
      expect(checkpoint.ratedPhase).toBe("general")
      expect(checkpoint.ratedPortfolio).toBe("pf-auth-0")
      expect(result.published).toMatchObject({ portfolio: "pf-auth-0", behaviorId: "auth-0" })
      expect(rejection).toMatchObject({ kind: "error", stage: "refresh-singles", candidateId: "published-candidate" })
      const persisted = await readFile(join(outDir, "history", `event-${String(rejection!.seq).padStart(5, "0")}.json`), "utf8")
      expect(JSON.parse(persisted)).toMatchObject({ code: "singles-rejected-keep-general" })
    }
  })

  it("自描述生产刷新产物未显式给 evaluatePublished 时，缺省复用 evaluate 跑同批 C 种子", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 1, n0: 1, npop: 0, k: 3, neRounds: 1, meRounds: 0 })
    const { ports, log } = makeHarness({ strengthOf: () => "draw" })
    ports.refreshSingles = async (input) => ({
      portfolio: `pf-${input.general.behaviorId}-singles`,
      behaviorId: "published-default",
      path: `pf-${input.general.behaviorId}-singles`,
      hash: "published-default",
    })
    const result = await runV3PopulationCycle({
      config, seedPools: seedPoolsFixture(1), outDir, ports, rngSeed: 43,
      stages: { quickGames: 16, confirmGames: 32 },
    })
    const validation = log.evaluate.filter((row) => row.outDir.includes(join("singles-validation", "published")))
    expect(validation).toHaveLength(1)
    expect(validation[0]).toMatchObject({ behaviorId: "published-default", trainingGamesTotal: 32 })
    expect(result.checkpoints.at(-1)).toMatchObject({ ratedPhase: "published", ratedPortfolio: "pf-auth-0-singles" })
    expect(result.history.events.some((event) => event.kind === "error" && event.code === "singles-validation-skipped-legacy-port")).toBe(false)
  })

  it("refreshSingles 非退化闸：回退率恶化即使终局不差也拒绝", () => {
    const games = (behaviorId: string): V3PopGame[] => [1, 2, 3, 4].flatMap((seed) => [0, 1].map((planSide) => ({
      opponentId: "tr_a", seed, planSide: planSide as 0 | 1, winner: planSide as 0 | 1, rounds: 6,
    })))
    const resultOf = (behaviorId: string, fallbackRate: number): V3PopResult => ({
      behaviorId, stage: "confirm", opponentIds: ["tr_a"], games: games(behaviorId), trainingDirs: [], metrics: { fallbackRate },
    })
    const gate = judgeV3SinglesRefresh({
      opponents: [opponent("tr_a")],
      champion: resultOf("general", 0.01),
      published: resultOf("published", 0.02),
    })
    expect(gate).toMatchObject({ adopt: false, guard: "fallback-regressed" })
  })

  const directionalResultOf = (behaviorId: string, losingSeeds: ReadonlySet<number>): V3PopResult => ({
    behaviorId,
    stage: "confirm",
    opponentIds: ["tr_a"],
    games: Array.from({ length: 16 }, (_, index) => index + 1).flatMap((seed) => [0, 1].map((planSide) => ({
      opponentId: "tr_a",
      seed,
      planSide: planSide as 0 | 1,
      winner: (losingSeeds.has(seed) ? 1 - planSide : planSide) as 0 | 1,
      rounds: 6,
    }))),
    trainingDirs: [],
    metrics: {},
  })

  it("refreshSingles 非退化闸：负均值但 CI 跨 0 仍以 mean-regressed 拒绝", () => {
    const gate = judgeV3SinglesRefresh({
      opponents: [opponent("tr_a")],
      champion: directionalResultOf("general", new Set([1, 2, 3, 4, 5, 6])),
      // C=32：正/负分歧并存且净差 -3 局（-9.375pp），形成 CI 跨 0 的负向 inconclusive。
      published: directionalResultOf("published", new Set([3, 4, 5, 6, 7, 8, 9, 10, 11])),
    })
    expect(gate.gates[0]?.guard).toBe("inconclusive")
    expect(gate.gates[0]?.pools[0]?.reading?.meanDiff).toBeLessThan(0)
    expect(gate.gates[0]?.pools[0]?.regressed).toBe(true)
    expect(gate).toMatchObject({ adopt: false, guard: "mean-regressed" })
  })

  it("refreshSingles 非退化闸：正向 inconclusive 与零差分继续采纳", () => {
    const positive = judgeV3SinglesRefresh({
      opponents: [opponent("tr_a")],
      champion: directionalResultOf("general", new Set([3, 4, 5, 6, 7, 8, 9, 10, 11])),
      published: directionalResultOf("published", new Set([1, 2, 3, 4, 5, 6])),
    })
    expect(positive.gates[0]?.guard).toBe("inconclusive")
    expect(positive.gates[0]?.pools[0]?.reading?.meanDiff).toBeGreaterThan(0)
    expect(positive).toMatchObject({ adopt: true, guard: null })

    const zero = judgeV3SinglesRefresh({
      opponents: [opponent("tr_a")],
      champion: directionalResultOf("general", new Set()),
      published: directionalResultOf("published", new Set()),
    })
    expect(zero.gates[0]?.guard).toBe("zero-information")
    expect(zero.gates[0]?.pools[0]?.reading?.meanDiff).toBe(0)
    expect(zero).toMatchObject({ adopt: true, guard: null })
  })

  it("共享历史记录确切训练 F（原始值、不按 lower 转负；无样本只留 NA 支撑键）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })
    const { ports, log } = makeHarness()
    const result = await runV3PopulationCycle({
      config, seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 33,
      stages: { quickGames: 16, confirmGames: 32 },
      // 只声明一个早期指标：历史必须仍然记录**全部**有样本的 F
      metricPolarity: { "risk.mistake": "lower" },
    })
    const evaluated = result.history.events.filter((event) => event.kind === "evaluated")
    expect(evaluated.length).toBeGreaterThan(0)
    const metrics = evaluated[0]!.metrics!
    // 有样本的两条都记，且都是**原始值**（risk.mistake 是 lower，但历史里不取负）
    expect(metrics["agg.threat.mean"]).toBeCloseTo(0.62, 10)
    expect(metrics["risk.mistake.mean"]).toBeCloseTo(0.3, 10)
    expect(metrics["agg.threat.measured"]).toBe(12)
    // 无样本：均值不进历史，支撑键保留为显式 NA
    expect(metrics["deck.coverage.mean"]).toBeUndefined()
    expect(metrics["deck.coverage.measured"]).toBe(0)
    // 模型段里能看到真实数值（不是空的历史）
    const section = log.metaInsight.at(-1)!.modelSection
    expect(section).toContain("agg.threat.mean=0.62")
    expect(log.metaInsight.at(-1)!.historyEvents).toBeGreaterThan(0)
  })

  it("血缘进共享历史：父行为 ID + 来源 + 2–4 句摘要（含被拒不丢）", async () => {
    const outDir = await newOutDir()
    // 全平局 ⇒ 所有子代都被拒；血缘仍必须完整留下
    const config = configFixture({ rounds: 3, n0: 3, npop: 2, k: 3, neRounds: 2, meRounds: 1 })
    const { ports } = makeHarness({ strengthOf: () => "draw" })
    const result = await runV3PopulationCycle({
      config, seedPools: seedPoolsFixture(3), outDir, ports, rngSeed: 37,
      stages: { quickGames: 16, confirmGames: 32 },
    })
    const lineage = result.history.events.filter((event) => event.kind === "lineage")
    expect(lineage.length).toBeGreaterThan(0)
    // 起草：无父
    const authored = lineage.filter((event) => event.origin === "author")
    expect(authored.length).toBe(3)
    for (const event of authored) expect(event.parentBehaviorIds).toHaveLength(0)
    // 杂交：恰好 2 个父 + 双父贡献 + 摘要
    for (const event of lineage.filter((row) => row.origin === "crossover")) {
      expect(event.parentBehaviorIds).toHaveLength(2)
      expect(event.crossoverSummary).toBeTruthy()
      const referenced = (event.contributions ?? []).map((row) => row.parentBehaviorId)
      for (const parentId of referenced) expect(event.parentBehaviorIds).toContain(parentId)
    }
    // 变异：1 个父 + 摘要
    for (const event of lineage.filter((row) => row.origin === "mutate")) {
      expect(event.parentBehaviorIds).toHaveLength(1)
      expect(event.mutationSummary).toBeTruthy()
    }
    // ME 注入：父 = 当时冠军
    for (const event of lineage.filter((row) => row.origin === "metaInject")) {
      expect(event.parentBehaviorIds).toHaveLength(1)
    }
    // 被拒也留下血缘：证明不是"只在采纳时记"
    expect(result.generations.filter((row) => row.adopted)).toHaveLength(0)
    expect(lineage.some((row) => row.origin === "mutate" || row.origin === "crossover")).toBe(true)
  })

  it("ME2 单体失败时保留合格候选并只重试失败槽位（整组齐备后统一入场）", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, neRounds: 2, meRounds: 1 })
    const { ports } = makeHarness()
    const counts: number[] = []
    const makeArtifact = (id: string, dir: string): V3PopArtifact => ({
      behaviorId: id,
      dir,
      portfolio: join(dir, "portfolio.json"),
      plan: { version: "GamePlanV2", planId: id, opening: { chooseActive: [{ characterDefId: 1104, reason: "test" }], mulligan: [], reroll: [] }, intents: [], rules: [], fallback: { policy: "conservative" } } as unknown as V3PopArtifact["plan"],
      thoughtSummary: "kept candidate",
    })
    ports.metaInject = async (input) => {
      counts.push(input.count)
      if (counts.length === 1) {
        const first = makeArtifact("me-kept-1", join(input.outDir, "c1"))
        const err = new Error("slot 2: intents[0].kind is invalid (tempo)") as Error & { code: string; candidateScoped: boolean; partialArtifacts: V3PopArtifact[] }
        err.name = "V3OperatorError"
        err.code = "invalid-artifact"
        err.candidateScoped = true
        err.partialArtifacts = [first]
        throw err
      }
      const second = makeArtifact("me-kept-2", join(input.outDir, "c2"))
      const err = new Error("slot 2: intents[0].kind is invalid (defense)") as Error & { code: string; candidateScoped: boolean; partialArtifacts: V3PopArtifact[] }
      err.name = "V3OperatorError"
      err.code = "invalid-artifact"
      err.candidateScoped = true
      err.partialArtifacts = [second]
      throw err
    }
    const result = await runV3PopulationCycle({
      config,
      seedPools: seedPoolsFixture(3),
      outDir,
      ports,
      rngSeed: 13,
      stages: { quickGames: 16, confirmGames: 32 },
      ownFaces: ["face-1104"],
    })
    expect(counts).toEqual([2, 1])
    const meLineage = result.history.events.filter((e) => e.kind === "lineage" && e.origin === "metaInject")
    expect(meLineage.map((e) => e.candidateId).sort()).toEqual(["me-kept-1", "me-kept-2"])
  })

  it("ME2 重试仍返回重复行为 ID 时拒绝且不入场半组", async () => {
    const outDir = await newOutDir()
    const config = configFixture({ rounds: 3, n0: 3, neRounds: 2, meRounds: 1 })
    const { ports } = makeHarness()
    const counts: number[] = []
    const makeArtifact = (id: string, dir: string): V3PopArtifact => ({
      behaviorId: id,
      dir,
      portfolio: join(dir, "portfolio.json"),
      plan: { version: "GamePlanV2", planId: id, opening: { chooseActive: [{ characterDefId: 1104, reason: "test" }], mulligan: [], reroll: [] }, intents: [], rules: [], fallback: { policy: "conservative" } } as unknown as V3PopArtifact["plan"],
      thoughtSummary: "kept candidate",
    })
    ports.metaInject = async (input) => {
      counts.push(input.count)
      if (counts.length === 1) {
        const first = makeArtifact("me-dup-1", join(input.outDir, "c1"))
        const err = new Error("slot 2: intents[0].kind is invalid (tempo)") as Error & { code: string; candidateScoped: boolean; partialArtifacts: V3PopArtifact[] }
        err.name = "V3OperatorError"
        err.code = "invalid-artifact"
        err.candidateScoped = true
        err.partialArtifacts = [first]
        throw err
      }
      return [makeArtifact("me-dup-1", join(input.outDir, "c2"))]
    }
    const result = await runV3PopulationCycle({
      config,
      seedPools: seedPoolsFixture(3),
      outDir,
      ports,
      rngSeed: 13,
      stages: { quickGames: 16, confirmGames: 32 },
      ownFaces: ["face-1104"],
    })
    expect(counts).toEqual([2, 1])
    expect(result.history.events.filter((e) => e.kind === "lineage" && e.origin === "metaInject")).toHaveLength(0)
    expect(result.history.events.some((e) => e.kind === "error" && e.code === "me-inject-exhausted")).toBe(true)
  })

  it("P1-4 allowPartialMe2Admission=false（默认）丢弃半组并记 me-inject-exhausted；=true 时入场 1 棵合格子代", async () => {
    const runWithPartial = async (allowPartialMe2Admission: boolean) => {
      const outDir = await newOutDir()
      const config = configFixture({ rounds: 3, n0: 3, neRounds: 2, meRounds: 1 })
      const { ports } = makeHarness()
      const counts: number[] = []
      const makeArtifact = (id: string, dir: string): V3PopArtifact => ({
        behaviorId: id,
        dir,
        portfolio: join(dir, "portfolio.json"),
        plan: { version: "GamePlanV2", planId: id, opening: { chooseActive: [{ characterDefId: 1104, reason: "test" }], mulligan: [], reroll: [] }, intents: [], rules: [], fallback: { policy: "conservative" } } as unknown as V3PopArtifact["plan"],
        thoughtSummary: "kept candidate",
      })
      ports.metaInject = async (input) => {
        counts.push(input.count)
        if (counts.length === 1) {
          const first = makeArtifact("me-partial-1", join(input.outDir, "c1"))
          const err = new Error("slot 2: intents[0].kind is invalid (tempo)") as Error & { code: string; candidateScoped: boolean; partialArtifacts: V3PopArtifact[] }
          err.name = "V3OperatorError"
          err.code = "invalid-artifact"
          err.candidateScoped = true
          err.partialArtifacts = [first]
          throw err
        }
        return [makeArtifact("me-partial-1", join(input.outDir, "c2"))]
      }
      const result = await runV3PopulationCycle({
        config,
        seedPools: seedPoolsFixture(3),
        outDir,
        ports,
        rngSeed: 13,
        stages: { quickGames: 16, confirmGames: 32 },
        ownFaces: ["face-1104"],
        allowPartialMe2Admission,
      })
      return { counts, result }
    }

    const strict = await runWithPartial(false)
    expect(strict.counts).toEqual([2, 1])
    expect(strict.result.history.events.filter((e) => e.kind === "lineage" && e.origin === "metaInject")).toHaveLength(0)
    expect(strict.result.history.events.some((e) => e.kind === "error" && e.code === "me-inject-exhausted")).toBe(true)

    const partial = await runWithPartial(true)
    expect(partial.counts).toEqual([2, 1])
    const meLineage = partial.result.history.events.filter((e) => e.kind === "lineage" && e.origin === "metaInject")
    expect(meLineage.map((e) => e.candidateId)).toEqual(["me-partial-1"])
    expect(partial.result.history.events.some((e) => e.kind === "error" && e.code === "me-inject-exhausted")).toBe(false)
  })
})

describe("defaultOpenerCharacterIdOf", () => {
  it("跳过带条件的 chooseActive[0]，返回首个无条件默认首发", () => {
    expect(defaultOpenerCharacterIdOf({
      opening: {
        chooseActive: [
          { characterDefId: 1104, when: [{ field: "hand.countCard.211041", op: ">=", value: 1 }] },
          { characterDefId: 1405, when: [] },
          { characterDefId: 1402 },
        ],
      },
    })).toBe(1405)
    expect(defaultOpenerCharacterIdOf({
      opening: {
        chooseActive: [
          { characterDefId: 1104, when: [{ field: "round", op: "==", value: 1 }] },
          { characterDefId: 1402 },
        ],
      },
    })).toBe(1402)
  })

  it("全为条件分支时回退到最后一个数值 characterDefId；空数组或无效输入返回 null", () => {
    expect(defaultOpenerCharacterIdOf({
      opening: {
        chooseActive: [
          { characterDefId: 1104, when: [{ field: "round", op: "==", value: 1 }] },
          { characterDefId: 1405, when: [{ field: "round", op: "==", value: 2 }] },
        ],
      },
    })).toBe(1405)
    expect(defaultOpenerCharacterIdOf({ opening: { chooseActive: [] } })).toBeNull()
    expect(defaultOpenerCharacterIdOf({ opening: {} })).toBeNull()
    expect(defaultOpenerCharacterIdOf(null)).toBeNull()
  })
})

describe("mechanism telemetry propagation", () => {
  it("mergeResultsOf 与 recordEvaluation 将 routeSignature/mechanismSummary 写入历史并传给 metaInsight", async () => {
    const merged = mergeResultsOf(
      {
        behaviorId: "cand-1",
        stage: "quick",
        opponentIds: ["tr_a"],
        games: [{ opponentId: "tr_a", seed: 1, planSide: 0, winner: 0, rounds: 5 }],
        trainingDirs: ["q"],
        metrics: {},
        routeSignature: "open=1405|sw=1104|seq=14052",
        mechanismSummary: "g=16 c1405:Q=50%@R3.0",
      },
      {
        behaviorId: "cand-1",
        stage: "confirm",
        opponentIds: ["tr_a"],
        games: [{ opponentId: "tr_a", seed: 2, planSide: 0, winner: 0, rounds: 4 }],
        trainingDirs: ["c"],
        metrics: {},
        routeSignature: "open=1405|sw=1104|seq=14052,14053",
        mechanismSummary: "g=32 c1405:Q=75%@R3.1",
      },
    )
    expect(merged.routeSignature).toBe("open=1405|sw=1104|seq=14052,14053")
    expect(merged.mechanismSummary).toBe("g=32 c1405:Q=75%@R3.1")

    const outDir = await newOutDir()
    const config = configFixture({ rounds: 2, n0: 3, neRounds: 1, meRounds: 1 })
    const { ports, log } = makeHarness()
    const origEval = ports.evaluate
    ports.evaluate = async (inp) => ({
      ...(await origEval(inp)),
      routeSignature: "open=1405|sw=1104|seq=14052",
      mechanismSummary: "g=16 c1405:Q=60%@R3.0",
    })
    const result = await runV3PopulationCycle({
      config,
      seedPools: seedPoolsFixture(2),
      outDir,
      ports,
      rngSeed: 17,
      stages: { quickGames: 16, confirmGames: 32 },
      includeMechanismTelemetry: true,
      ownFaces: ["face-1104"],
    })
    const evalEvents = result.history.events.filter((e) => e.kind === "evaluated")
    expect(evalEvents.length).toBeGreaterThan(0)
    expect(evalEvents.every((e) => e.routeSignature === "open=1405|sw=1104|seq=14052" && e.mechanismSummary === "g=16 c1405:Q=60%@R3.0")).toBe(true)
    expect(log.metaInsight.length).toBeGreaterThan(0)
    expect(log.metaInsight[0]!.modelSection).toContain("route=open=1405|sw=1104|seq=14052 mech=g=16 c1405:Q=60%@R3.0")
  })
})
