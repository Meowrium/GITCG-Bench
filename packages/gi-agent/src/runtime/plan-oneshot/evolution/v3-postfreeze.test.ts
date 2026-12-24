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
 * `evolution/v3-postfreeze` 窄测（**全离线**：合成 checkpoint + 小规模 fake 端口）。
 *
 * 钉住 WP3 的五条硬约束：
 * 1. 四臂齐全 + 共享口径可比 + 训练全部完成，才允许推进（否则 fail closed）；
 * 2. 冻结哈希覆盖选择输入：换树/多跑局即变，旧产物不得复用；
 * 3. 一次性：已 consumed 的记录拒绝；分析目录独占预留，防重复/部分覆盖；
 * 4. 双轴轨迹取 checkpoint 的**累计**读数，不归一化；缺 H 成绩抛错而非补 0；
 * 5. 同 `behaviorId` 只打一次 H，轨迹行标出复用（不虚增样本量）。
 *
 * 本文件**不**触正式 H、外网或模型服务。
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildV3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"
import { evolveV3, preflightV3Comparison } from "../cli/run-plan-evolve-v3.js"
import { createFinalAnalysisRecord, recordHeldoutBasedDecision, type FinalAnalysisRecordV1 } from "../final-analysis.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { computePlanId } from "../validate.js"
import { RANDOM_SEED_DERIVE_VERSION, deriveGameSeeds } from "@gi-tcg/core"
import { v3PortfolioLayersOf } from "./v3-actors.js"
import { parseV3Config, v3ArmPartsOf, V3_ARMS, type V3Arm, type V3ConfigV1 } from "./v3-config.js"
import { v3BehaviorId } from "./v3-cycle.js"
import {
  buildV3Trajectory,
  executeV3Postfreeze,
  loadV3ArmRunIntegrity,
  loadV3PostfreezeRuns,
  planV3Postfreeze,
  postfreezeComparisonGroupHashOf,
  checkV3FrozenInputs,
  checkV3RunIntegrity,
  claimHeldoutOnce,
  heldoutClaimIdentityOf,
  readV3ArmCheckpoints,
  readV3ArmFrozenInputs,
  v3ComparisonConfigsSha256Of,
  type V3ArmCheckpoints,
  type V3ArmFrozenInputs,
  type V3CheckpointRow,
  type V3HeldoutScore,
  type V3PostfreezeArmInput,
  type V3PostfreezePorts,
} from "./v3-postfreeze.js"

const ROUNDS = 2
const HELDOUT_POOL_ID = "H1"
const FREEZE_AT = "2026-11-20T00:00:00.000Z"
const PREREG_AT = "2026-11-21T00:00:00.000Z"
const ACCESS_AT = "2026-11-22T00:00:00.000Z"

/** 最小但**结构合法**的 seed-pools（H 池 + 一代 E/V，仅供本模块读 id/role/版本/时点） */
function syntheticSeedPools(): ReturnType<typeof assertSeedPoolsV1> {
  const rawSeeds = [7001, 7002]
  return assertSeedPoolsV1({
    schema: "seed-pools/1",
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    frozenAt: FREEZE_AT,
    pools: [
      {
        id: "H1",
        role: "heldout",
        round: null,
        rawSeeds,
        // 派生清单不是缓存：必须是 deriveGameSeeds 的重算结果（审计锚点）
        derivedSeeds: rawSeeds.map((rawSeed) => deriveGameSeeds(rawSeed)),
        visibleArtifacts: [],
      },
    ],
    rotation: [],
  })
}

function baseConfig(arm: V3Arm, overrides: Partial<V3ConfigV1> = {}): V3ConfigV1 {
  return {
    schema: "v3-config/1",
    runId: `run-${arm}`,
    arm,
    gameVersion: "v4.0.0",
    rounds: ROUNDS,
    deckCode: "DECK",
    outDir: `out/${arm}`,
    seedPoolsPath: "pools.json",
    publicOpponents: [],
    evolutionOpponents: [],
    crn: { gamesPerOpponentPerRound: 2 },
    caps: { games: 100, calls: 100, tokens: 100_000 },
    models: { author: { model: "m" } },
    metrics: { setPath: "metrics.json", metricIds: [] },
    comparisonGroup: "g1",
    ...overrides,
  } as unknown as V3ConfigV1
}

/** 一臂的 checkpoint 行（`v3-cycle.ts` 形状：round/portfolio/behaviorId/spent） */
function rowsOf(arm: V3Arm, behaviorOf: (round: number) => string, gamesBase = 10, tokensBase = 1000): V3CheckpointRow[] {
  return Array.from({ length: ROUNDS + 1 }, (_, round) => ({
    round,
    portfolio: `out/${arm}/r${round}/portfolio.json`,
    behaviorId: behaviorOf(round),
    spent: { games: gamesBase * (round + 1), calls: round + 1, tokens: tokensBase * (round + 1) },
  }))
}

function armInputs(configs?: Partial<Record<V3Arm, V3ConfigV1>>): V3PostfreezeArmInput[] {
  return V3_ARMS.map((arm) => ({
    arm,
    config: configs?.[arm] ?? baseConfig(arm),
    runDir: `out/${arm}`,
  }))
}

function checkpointSets(behaviorOf: (arm: V3Arm, round: number) => string = (arm, round) => stableHash(`${arm}-r${round}`)): V3ArmCheckpoints[] {
  return V3_ARMS.map((arm) => ({
    arm,
    runDir: `out/${arm}`,
    rounds: ROUNDS,
    rows: rowsOf(arm, (round) => behaviorOf(arm, round)),
  }))
}

/** 稳定的伪内容哈希（形状满足 `^[0-9a-f]{8,}$`） */
function stableHash(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, "0").repeat(8)
}

function planInput(overrides: Partial<Parameters<typeof planV3Postfreeze>[0]["plan"]> = {}) {
  return {
    arms: armInputs(),
    seedPools: syntheticSeedPools(),
    heldoutPoolId: HELDOUT_POOL_ID,
    preregistration: {
      question: "post-freeze 四臂强度是否随累计预算单调上升",
      planIds: [],
      models: ["m"],
      analysis: "final-analysis/1 one-shot H",
      decisionRule: "若四臂末轮胜率区间不重叠则判有差异",
    },
    visibleArtifacts: ["postfreeze-trajectory.json"],
    preregisteredAt: PREREG_AT,
    analysisId: "postfreeze-H1",
    ...overrides,
  }
}

describe("planV3Postfreeze：四臂齐全 / 口径可比 / 训练完成", () => {
  it("四臂齐全且口径一致、训练完整 ⇒ ok 且给出冻结哈希与待打行为集", () => {
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: checkpointSets() })
    expect(plan.errors).toEqual([])
    expect(plan.ok).toBe(true)
    expect(plan.allTrainingComplete).toBe(true)
    expect(plan.freezeHash).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.sharedProjectionHash).toMatch(/^[0-9a-f]{64}$/)
    // 四臂 × (rounds+1) 个 checkpoint，行为各异 ⇒ 待打集合 = 全部行
    expect(plan.behaviorIdsToScore).toHaveLength(V3_ARMS.length * (ROUNDS + 1))
    expect(plan.reusedBehaviorObservations).toBe(0)
  })

  it("缺一臂 ⇒ ok=false 且无冻结哈希（不得推进）", () => {
    const arms = armInputs().filter((entry) => entry.arm !== "v3-me-tool")
    const plan = planV3Postfreeze({ plan: planInput({ arms }), checkpointsByArm: checkpointSets() })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("缺臂 v3-me-tool")
    expect(plan.freezeHash).toBeNull()
    expect(plan.frozenInputs).toBeNull()
  })

  it("某臂训练未完成（缺 checkpoint 轮）⇒ fail closed，不做部分分析", () => {
    const sets = checkpointSets().map((entry) => (entry.arm === "v3-tool"
      ? { ...entry, rows: entry.rows.filter((row) => row.round !== ROUNDS) }
      : entry))
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
    expect(plan.ok).toBe(false)
    expect(plan.allTrainingComplete).toBe(false)
    expect(plan.errors.join("\n")).toContain(`缺 checkpoint-r{${ROUNDS}}.json`)
    expect(plan.freezeHash).toBeNull()
  })

  it("caps 不同（等预算被破坏）⇒ 口径不可比，ok=false", () => {
    const configs = { "v3-me-mental": baseConfig("v3-me-mental", { caps: { games: 999, calls: 100, tokens: 100_000 } as never }) }
    const plan = planV3Postfreeze({
      plan: planInput({ arms: armInputs(configs) }),
      checkpointsByArm: checkpointSets(),
    })
    expect(plan.ok).toBe(false)
    // 文案来自 `v3ComparisonErrors`（唯一真源），不再由本模块自建投影产出
    expect(plan.errors.join("\n")).toContain("caps（等预算）")
    expect(plan.freezeHash).toBeNull()
  })

  it("comparisonGroup 不同 ⇒ 拒（跨批不可追溯）", () => {
    const configs = { "v3-tool": baseConfig("v3-tool", { comparisonGroup: "g2" }) }
    const plan = planV3Postfreeze({
      plan: planInput({ arms: armInputs(configs) }),
      checkpointsByArm: checkpointSets(),
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("同 comparisonGroup")
  })

  it("H 池角色不对（给成证据池）⇒ 拒", () => {
    const pools = assertSeedPoolsV1({
      schema: "seed-pools/1",
      deriveVersion: RANDOM_SEED_DERIVE_VERSION,
      frozenAt: FREEZE_AT,
      pools: [
        {
          id: "H1",
          role: "evidence",
          round: 1,
          rawSeeds: [7001],
          derivedSeeds: [deriveGameSeeds(7001)],
          visibleArtifacts: ["summary.json"],
        },
      ],
      rotation: [],
    })
    const plan = planV3Postfreeze({ plan: planInput({ seedPools: pools }), checkpointsByArm: checkpointSets() })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("不是 heldout")
  })

  it("冻结哈希覆盖选择输入：换一棵树 ⇒ 哈希变；同输入 ⇒ 哈希稳定", () => {
    const base = planV3Postfreeze({ plan: planInput(), checkpointsByArm: checkpointSets() })
    const again = planV3Postfreeze({ plan: planInput(), checkpointsByArm: checkpointSets() })
    expect(again.freezeHash).toBe(base.freezeHash)

    const swapped = planV3Postfreeze({
      plan: planInput(),
      checkpointsByArm: checkpointSets((arm, round) => stableHash(`${arm}-r${round}-swapped`)),
    })
    expect(swapped.ok).toBe(true)
    expect(swapped.freezeHash).not.toBe(base.freezeHash)
  })

  it("冻结哈希覆盖累计花费：同一棵树多跑局 ⇒ 哈希也变", () => {
    const base = planV3Postfreeze({ plan: planInput(), checkpointsByArm: checkpointSets() })
    const moreGames = checkpointSets().map((entry) => ({
      ...entry,
      rows: entry.rows.map((row) => ({ ...row, spent: { ...row.spent, games: row.spent.games + 1 } })),
    }))
    const after = planV3Postfreeze({ plan: planInput(), checkpointsByArm: moreGames })
    expect(after.ok).toBe(true)
    expect(after.freezeHash).not.toBe(base.freezeHash)
  })

  it("同行为 checkpoint 去重：多轮同 behaviorId ⇒ 待打集合只留一份并记下省下的观测数", () => {
    const sets = checkpointSets((arm) => stableHash(`${arm}-frozen`))
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
    expect(plan.ok).toBe(true)
    expect(plan.behaviorIdsToScore).toHaveLength(V3_ARMS.length)
    expect(plan.reusedBehaviorObservations).toBe(V3_ARMS.length * ROUNDS)
  })

  it("行为 id 不是内容哈希 ⇒ 拒（无法做同行为重用）", () => {
    const sets = checkpointSets().map((entry) => (entry.arm === "v3-mental"
      ? { ...entry, rows: entry.rows.map((row) => ({ ...row, behaviorId: "not-a-hash" })) }
      : entry))
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("不是内容哈希")
  })
})

describe("buildV3Trajectory：双轴（累计对局 / 累计 tokens）与同行为复用", () => {
  const heldoutOf = (behaviorIds: readonly string[]): Map<string, V3HeldoutScore> => new Map(
    behaviorIds.map((behaviorId, index) => [behaviorId, {
      behaviorId,
      games: 10,
      wins: 6 + (index % 2),
      losses: 4 - (index % 2),
      draws: index % 2,
      calls: 1,
      tokens: 100,
    }]),
  )

  it("每行横轴取该 checkpoint 的累计读数（不归一化、不跨臂插值）", () => {
    const sets = checkpointSets()
    const ids = sets.flatMap((entry) => entry.rows.map((row) => row.behaviorId))
    const trajectory = buildV3Trajectory({
      freezeHash: "f".repeat(64),
      checkpointsByArm: sets,
      heldoutByBehaviorId: heldoutOf(ids),
    })
    expect(trajectory.axes).toEqual({ x1: "cumulativeGames", x2: "cumulativeTokens" })
    expect(trajectory.rows).toHaveLength(ids.length)
    const row = trajectory.rows.find((entry) => entry.arm === "v3-mental" && entry.round === 2)!
    expect(row.cumulativeGames).toBe(30)
    expect(row.cumulativeTokens).toBe(3000)
    expect(row.cumulativeCalls).toBe(3)
    expect(row.reusedHeldoutObservation).toBe(false)
  })

  it("胜率只看决胜局（draws 不进分母）；无决胜局 ⇒ null（不补 0）", () => {
    const sets = checkpointSets()
    const ids = sets.flatMap((entry) => entry.rows.map((row) => row.behaviorId))
    const table = heldoutOf(ids)
    table.set(ids[0]!, { behaviorId: ids[0]!, games: 3, wins: 0, losses: 0, draws: 3, calls: 1, tokens: 10 })
    const trajectory = buildV3Trajectory({ freezeHash: "f".repeat(64), checkpointsByArm: sets, heldoutByBehaviorId: table })
    const decided = trajectory.rows.find((row) => row.behaviorId === ids[1]!)!
    expect(decided.heldout.winRate).toBeCloseTo(decided.heldout.wins / (decided.heldout.wins + decided.heldout.losses))
    const allDraw = trajectory.rows.find((row) => row.behaviorId === ids[0]!)!
    expect(allDraw.heldout.winRate).toBeNull()
  })

  it("同 behaviorId 多 checkpoint ⇒ 复用同一份 H 观测并在行上标注", () => {
    const sets = checkpointSets((arm) => stableHash(`${arm}-frozen`))
    const ids = [...new Set(sets.flatMap((entry) => entry.rows.map((row) => row.behaviorId)))]
    const trajectory = buildV3Trajectory({ freezeHash: "f".repeat(64), checkpointsByArm: sets, heldoutByBehaviorId: heldoutOf(ids) })
    expect(trajectory.uniqueHeldoutObservations).toHaveLength(ids.length)
    const reused = trajectory.rows.filter((row) => row.reusedHeldoutObservation)
    expect(reused).toHaveLength(ids.length * ROUNDS)
    expect(trajectory.notes.join("\n")).toContain("复用同一份 H 观测")
  })

  it("缺 H 成绩 ⇒ 抛错（绝不用 0 冒充读数）", () => {
    const sets = checkpointSets()
    expect(() => buildV3Trajectory({
      freezeHash: "f".repeat(64),
      checkpointsByArm: sets,
      heldoutByBehaviorId: new Map(),
    })).toThrow(/缺 H 成绩/)
  })
})

describe("executeV3Postfreeze：一次性 H、独立目录、防重复覆盖", () => {
  function fakePorts(ids: readonly string[]): V3PostfreezePorts {
    const table = new Map(ids.map((behaviorId) => [behaviorId, {
      behaviorId, games: 2, wins: 1, losses: 1, draws: 0, calls: 1, tokens: 50,
    }]))
    return {
      async scoreBehavior(input) {
        const score = table.get(input.behaviorId)
        if (score === undefined) throw new Error(`no score for ${input.behaviorId}`)
        return score
      },
    }
  }

  function readyPlan() {
    const sets = checkpointSets()
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
    return { sets, plan }
  }

  it("preflight 未过 ⇒ 一局 H 都不打、不建目录", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-bad-"))
    try {
      const sets = checkpointSets()
      const badPlan = planV3Postfreeze({
        plan: planInput({ arms: armInputs().filter((entry) => entry.arm !== "v3-tool") }),
        checkpointsByArm: sets,
      })
      let called = 0
      const result = await executeV3Postfreeze({
        plan: badPlan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "analysis"),
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        ports: { async scoreBehavior(input) { called += 1; return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(called).toBe(0)
      expect(result.trajectory).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("正常执行：写 final-analysis 与轨迹，逐行为只打一次 H", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-ok-"))
    try {
      const { sets, plan } = readyPlan()
      const scores = new Map<string, number>()
      const ports: V3PostfreezePorts = {
        async scoreBehavior(input) {
          scores.set(input.behaviorId, (scores.get(input.behaviorId) ?? 0) + 1)
          return { behaviorId: input.behaviorId, games: 2, wins: 1, losses: 1, draws: 0, calls: 1, tokens: 50 }
        },
      }
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "analysis"),
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        ports,
      })
      expect(result.ok).toBe(true)
      expect(result.freezeHash).toBe(plan.freezeHash)
      expect([...scores.values()].every((count) => count === 1)).toBe(true)
      expect(result.trajectory?.rows).toHaveLength(V3_ARMS.length * (ROUNDS + 1))
      expect(result.trajectory?.freezeHash).toBe(plan.freezeHash)

      const trajectoryRaw = JSON.parse(await readFile(result.trajectoryPath!, "utf-8")) as { schema: string }
      expect(trajectoryRaw.schema).toBe("v3-postfreeze-trajectory/1")
      const recordRaw = JSON.parse(await readFile(result.recordPath!, "utf-8")) as FinalAnalysisRecordV1
      expect(recordRaw.accesses.length).toBe(1)
      expect(recordRaw.consumed).toBe(false)
      expect(recordRaw.heldoutPoolId).toBe(HELDOUT_POOL_ID)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("分析目录已存在 ⇒ 拒（防重复/部分运行覆盖），且不读 H", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-dup-"))
    try {
      const { sets, plan } = readyPlan()
      const analysisDir = join(dir, "analysis")
      // 先占位（模拟上一次已跑过）
      writeFileSync(join(dir, "placeholder.txt"), "x")
      const { mkdirSync } = await import("node:fs")
      mkdirSync(analysisDir, { recursive: true })
      let called = 0
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir,
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        ports: { async scoreBehavior(input) { called += 1; return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(called).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("分析目录与臂产物重叠 ⇒ 拒（必须独立目录）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-overlap-"))
    try {
      const { sets, plan } = readyPlan()
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "out", "v3-mental", "analysis"),
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        reservedDirs: [join(dir, "out", "v3-mental")],
        ports: { async scoreBehavior(input) { return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(result.errors.join("\n")).toContain("重叠")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("H 记录已 consumed ⇒ 拒（同一 H 不得再做最终分析）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-consumed-"))
    try {
      const { sets, plan } = readyPlan()
      const pristine = createFinalAnalysisRecord({
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        deriveVersion: 1,
        heldoutFrozenAt: FREEZE_AT,
        preregisteredAt: PREREG_AT,
        preregistered: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
      })
      // 手工造一个"已访问 + 已消费"的记录
      const consumed = recordHeldoutBasedDecision(
        { ...pristine, accesses: [{ kind: "access", at: ACCESS_AT, artifacts: ["postfreeze-trajectory.json"] }] },
        { at: ACCESS_AT, changes: ["plan"], reason: "先前的分析已经改过计划" },
      )
      let called = 0
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        record: consumed,
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "analysis"),
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        ports: { async scoreBehavior(input) { called += 1; return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(called).toBe(0)
      expect(result.errors.join("\n")).toContain("已消费")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("端口返回别的 behaviorId ⇒ 拒（不允许张冠李戴的读数）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-mismatch-"))
    try {
      const { sets, plan } = readyPlan()
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "analysis"),
        accessedAt: ACCESS_AT,
        // 认领目录必须给（否则执行在认领闸处就 fail closed，测不到本用例的目标环节）
        claimsDir: join(dir, "claims"),
        ports: { async scoreBehavior(input) { return { behaviorId: "f".repeat(64), games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(result.errors.join("\n")).toContain("不一致")
      void inputs0
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("读 checkpoint：缺文件不补、形状不符即报错", async () => {
    const dir = mkdtempSync(join(tmpdir(), "postfreeze-read-"))
    try {
      const files = new Map<string, string>([
        ["checkpoint-r0.json", JSON.stringify({ round: 0, portfolio: "p0", behaviorId: stableHash("a"), spent: { games: 1, calls: 1, tokens: 1 } })],
        ["checkpoint-r1.json", JSON.stringify({ round: 9, portfolio: "p1", behaviorId: stableHash("b"), spent: { games: 2, calls: 2, tokens: 2 } })],
        ["checkpoint-r2.json", "{ not json"],
      ])
      const read = await readV3ArmCheckpoints({
        arm: "v3-mental",
        runDir: "run",
        rounds: 2,
        readText: async (path) => {
          const name = path.replace(/\\/g, "/").split("/").pop()!
          return files.get(name) ?? null
        },
      })
      expect(read.entry.rows).toHaveLength(1)
      expect(read.entry.rows[0]!.round).toBe(0)
      expect(read.errors.join("\n")).toContain("round=9 与文件名不符")
      expect(read.errors.join("\n")).toContain("JSON 解析失败")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** 供上面某个用例引用的占位（避免未使用导入告警时误删） */
const inputs0 = 0

describe("postfreezeComparisonGroupHashOf：规范化比较组身份", () => {
  it("同一组成员 ⇒ 同一哈希，且与数组顺序无关（按臂固定排序）", () => {
    const configs = armInputs().map((entry) => entry.config)
    const forward = postfreezeComparisonGroupHashOf(configs)
    const backward = postfreezeComparisonGroupHashOf([...configs].reverse())
    expect(forward).toMatch(/^[0-9a-f]{64}$/)
    expect(backward).toBe(forward)
  })

  it("任一臂的口径变了 ⇒ 组身份变；少一臂 ⇒ 也变", () => {
    const base = armInputs().map((entry) => entry.config)
    const capsChanged = base.map((config) => (config.arm === "v3-mental"
      ? { ...config, caps: { games: 7, calls: 7, tokens: 7 } }
      : config)) as V3ConfigV1[]
    expect(postfreezeComparisonGroupHashOf(capsChanged)).not.toBe(postfreezeComparisonGroupHashOf(base))
    expect(postfreezeComparisonGroupHashOf(base.slice(1))).not.toBe(postfreezeComparisonGroupHashOf(base))
  })
})

// ── 可比性唯一真源：v3ComparisonErrors ──────────────────────────────────────
//
// 本模块**不**再自己投影字段清单。否则会开出第二个真源，并误拒两类合法对照：
// ① 跨架构（v3-* × v3-me-*）允许不同轮数；② 单线臂没有 crossover/metaInsight。

/** Me 的种群参数（只用于跨架构对照的构造，不参与本模块的判据） */
const ME_POPULATION = {
  n0: 4, k: 3, npop: 3, neRounds: 1, meRounds: 1, pcStart: 0.7, pcEnd: 0.5,
} as unknown as NonNullable<V3ConfigV1["population"]>

/** Me 专属模型角色（单线臂没有） */
const ME_ONLY_MODELS = {
  author: { model: "m" },
  crossover: { model: "crossover-model" },
  metaInsight: { model: "metainsight-model" },
} as unknown as V3ConfigV1["models"]

/** 按臂给定轮数造 checkpoint（跨架构对照：单线与 Me 允许不同轮数） */
function checkpointSetsOfRounds(roundsOf: (arm: V3Arm) => number): V3ArmCheckpoints[] {
  return V3_ARMS.map((arm) => {
    const rounds = roundsOf(arm)
    return {
      arm,
      runDir: `out/${arm}`,
      rounds,
      rows: Array.from({ length: rounds + 1 }, (_, round) => ({
        round,
        portfolio: `out/${arm}/r${round}/portfolio.json`,
        behaviorId: stableHash(`${arm}-r${round}`),
        spent: { games: 10 * (round + 1), calls: round + 1, tokens: 1_000 * (round + 1) },
      })),
    }
  })
}

describe("可比性以 v3ComparisonErrors 为唯一真源（不误拒跨架构 / Me 专属角色）", () => {
  const meArm = (arm: V3Arm, overrides: Partial<V3ConfigV1> = {}) => baseConfig(arm, {
    rounds: 4,
    population: ME_POPULATION,
    models: ME_ONLY_MODELS,
    ...overrides,
  })

  it("跨架构不同轮数 + 单线臂没有 Me 专属模型角色 ⇒ 接受（生产 plan() 必须能过）", () => {
    const arms = armInputs({
      "v3-mental": baseConfig("v3-mental", { rounds: 2 }),
      "v3-tool": baseConfig("v3-tool", { rounds: 2 }),
      "v3-me-mental": meArm("v3-me-mental"),
      "v3-me-tool": meArm("v3-me-tool"),
    })
    const plan = planV3Postfreeze({
      plan: planInput({ arms }),
      checkpointsByArm: checkpointSetsOfRounds((arm) => (arm.startsWith("v3-me-") ? 4 : 2)),
    })
    expect(plan.errors).toEqual([])
    expect(plan.ok).toBe(true)
    expect(plan.allTrainingComplete).toBe(true)
    expect(plan.sharedProjectionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(plan.freezeHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("同架构轮数不一致 ⇒ 拒（单线两臂轮数必须相等）", () => {
    const arms = armInputs({ "v3-tool": baseConfig("v3-tool", { rounds: 3 }) })
    const plan = planV3Postfreeze({
      plan: planInput({ arms }),
      checkpointsByArm: checkpointSetsOfRounds((arm) => (arm === "v3-tool" ? 3 : ROUNDS)),
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("rounds")
  })

  it("同架构 Me 专属角色不一致 ⇒ 拒（crossover 只在 Me×Me 对里比）", () => {
    const arms = armInputs({
      "v3-me-mental": meArm("v3-me-mental"),
      "v3-me-tool": meArm("v3-me-tool", {
        models: { ...ME_ONLY_MODELS, crossover: { model: "another-crossover" } } as unknown as V3ConfigV1["models"],
      }),
    })
    const plan = planV3Postfreeze({
      plan: planInput({ arms }),
      checkpointsByArm: checkpointSetsOfRounds((arm) => (arm.startsWith("v3-me-") ? 4 : ROUNDS)),
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("models")
  })
})

describe("checkV3FrozenInputs：四臂同一组比较的机读凭据", () => {
  const HEX = (c: string) => c.repeat(64)

  function receipt(arm: V3Arm, overrides: Partial<V3ArmFrozenInputs> = {}): V3ArmFrozenInputs {
    return {
      arm,
      outDir: `out/${arm}`,
      comparisonSha256: HEX("a"),
      comparisonGroup: "g1",
      registrationSha256: HEX("b"),
      poolSha256: HEX("c"),
      metricSha256: HEX("d"),
      referenceSha256: { refA: HEX("e"), refB: HEX("f") },
      configId: HEX("1"),
      receipt: null,
      errors: [],
      ...overrides,
    }
  }

  function allArms(overrides?: (arm: V3Arm) => Partial<V3ArmFrozenInputs>) {
    const map: Record<string, V3ArmFrozenInputs> = {}
    for (const arm of V3_ARMS) map[arm] = receipt(arm, overrides?.(arm) ?? {})
    return map
  }

  it("四臂共享同一 comparison / pool / metric / reference digest ⇒ ok", () => {
    const check = checkV3FrozenInputs(allArms())
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
    expect(check.sharedComparisonSha256).toBe(HEX("a"))
    expect(check.sharedPoolSha256).toBe(HEX("c"))
    expect(check.sharedMetricSha256).toBe(HEX("d"))
    expect(check.referencesFingerprint).toMatch(/^[0-9a-f]{64}$/)
  })

  it("某臂 comparison digest 不同 ⇒ 拒（不是同一组比较）", () => {
    const check = checkV3FrozenInputs(allArms((arm) => (arm === "v3-tool" ? { comparisonSha256: HEX("9") } : {})))
    expect(check.ok).toBe(false)
    expect(check.errors.join("\n")).toContain("comparison sha256")
    expect(check.sharedComparisonSha256).toBeNull()
  })

  it("池/指标 digest 不一致 ⇒ 拒（不是同池同指标集）", () => {
    const pool = checkV3FrozenInputs(allArms((arm) => (arm === "v3-me-tool" ? { poolSha256: HEX("7") } : {})))
    expect(pool.errors.join("\n")).toContain("poolSha256")
    const metric = checkV3FrozenInputs(allArms((arm) => (arm === "v3-me-mental" ? { metricSha256: HEX("8") } : {})))
    expect(metric.errors.join("\n")).toContain("metricSha256")
  })

  it("reference digest 不一致 ⇒ 拒（参照矩阵被换过）", () => {
    const check = checkV3FrozenInputs(allArms((arm) => (
      arm === "v3-mental" ? { referenceSha256: { refA: HEX("0"), refB: HEX("f") } } : {}
    )))
    expect(check.ok).toBe(false)
    expect(check.errors.join("\n")).toContain("reference digests")
  })

  it("缺臂 / 全部缺 comparison ⇒ 拒", () => {
    const missingArm = allArms()
    delete (missingArm as Record<string, unknown>)["v3-tool"]
    expect(checkV3FrozenInputs(missingArm).errors.join("\n")).toContain("要求四臂齐全")

    const noComparison = allArms(() => ({ comparisonSha256: null }))
    expect(checkV3FrozenInputs(noComparison).errors.join("\n")).toContain("comparison.json")
  })

  it("某臂 receipt 自带错误 ⇒ 直接汇总（fail closed）", () => {
    const check = checkV3FrozenInputs(allArms((arm) => (
      arm === "v3-tool" ? { errors: ["v3-tool: 缺 inputs/preflight.json（该臂没有冻结 receipt）"] } : {}
    )))
    expect(check.ok).toBe(false)
    expect(check.errors.join("\n")).toContain("缺 inputs/preflight.json")
  })

  it("冻结 receipt 的 digest 进冻结哈希：换 comparison 即换分析身份", () => {
    const stable = planV3Postfreeze({
      plan: planInput({ frozenInputsByArm: allArms() }),
      checkpointsByArm: checkpointSets(),
    })
    expect(stable.ok).toBe(true)
    const rotated = planV3Postfreeze({
      plan: planInput({ frozenInputsByArm: allArms(() => ({ comparisonSha256: HEX("5") })) }),
      checkpointsByArm: checkpointSets(),
    })
    expect(rotated.ok).toBe(true)
    expect(rotated.freezeHash).not.toBe(stable.freezeHash)
    expect((stable.frozenInputs as Record<string, unknown>).frozenReceipts).toMatchObject({
      comparisonSha256: HEX("a"),
      poolSha256: HEX("c"),
    })
  })

  it("不给冻结 receipt ⇒ 仍可规划，但明确警告这道核对没做", () => {
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: checkpointSets() })
    expect(plan.ok).toBe(true)
    expect(plan.warnings.join("\n")).toContain("没有核对")
    expect((plan.frozenInputs as Record<string, unknown>).frozenReceipts).toBeUndefined()
  })

  it("readV3ArmFrozenInputs：receipt 不自洽（arm 不符 / comparisonSha256 不等）⇒ 记错误", async () => {
    const comparison = {
      schema: "v3-comparison-freeze/1",
      group: "g1",
      registrationSha256: HEX("b"),
      sha256: HEX("a"),
      configs: [],
    }
    const preflight = {
      comparisonSha256: HEX("a"),
      arm: "v3-tool",
      configId: HEX("1"),
      poolSha256: HEX("c"),
      metricSha256: HEX("d"),
      referenceSha256: {},
    }
    const read = await readV3ArmFrozenInputs({
      arm: "v3-mental",
      outDir: "out/v3-mental",
      readText: async (path) => {
        const name = path.split(/[\\/]/).pop()!
        if (name === "comparison.json") return JSON.stringify(comparison)
        if (name === "preflight.json") return JSON.stringify(preflight)
        return null
      },
    })
    expect(read.comparisonSha256).toBe(HEX("a"))
    expect(read.errors.join("\n")).toContain("与目录所属臂不一致")

    const mismatched = await readV3ArmFrozenInputs({
      arm: "v3-mental",
      outDir: "out/v3-mental",
      readText: async (path) => {
        const name = path.split(/[\\/]/).pop()!
        if (name === "comparison.json") return JSON.stringify(comparison)
        if (name === "preflight.json") return JSON.stringify({ ...preflight, arm: "v3-mental", comparisonSha256: HEX("9") })
        return null
      },
    })
    expect(mismatched.errors.join("\n")).toContain("receipt 不自洽")
  })

  it("readV3ArmFrozenInputs：缺文件 ⇒ 记错误而不是回落到原始可变路径", async () => {
    const read = await readV3ArmFrozenInputs({
      arm: "v3-mental",
      outDir: "out/v3-mental",
      readText: async () => null,
    })
    expect(read.comparisonSha256).toBeNull()
    expect(read.errors.join("\n")).toContain("缺 inputs/comparison.json")
    expect(read.errors.join("\n")).toContain("缺 inputs/preflight.json")
  })
})

describe("claimHeldoutOnce：跨 analysis-dir 的一次性 H 认领", () => {
  const prereg = {
    question: "四臂强度是否随累计预算上升",
    planIds: [] as string[],
    models: ["m"],
    analysis: "final-analysis/1",
    decisionRule: "区间不重叠则判有差异",
  }

  it("认领指纹只由池身份 + 预注册决定：与 analysisId / analysisDir 无关", () => {
    const a = heldoutClaimIdentityOf({ seedPools: syntheticSeedPools(), heldoutPoolId: HELDOUT_POOL_ID, preregistration: prereg })
    const b = heldoutClaimIdentityOf({ seedPools: syntheticSeedPools(), heldoutPoolId: HELDOUT_POOL_ID, preregistration: prereg })
    expect(a.key).toBe(b.key)
    // 指纹里不含 analysis-id / dir 这类调用方标签
    expect(Object.keys(a.identity).sort()).toEqual([
      "deriveVersion", "frozenAt", "heldoutPoolId", "preregistration", "rawSeeds", "schema",
    ])
  })

  it("预注册内容变了 ⇒ 换指纹（是另一次分析，合法）", () => {
    const base = heldoutClaimIdentityOf({ seedPools: syntheticSeedPools(), heldoutPoolId: HELDOUT_POOL_ID, preregistration: prereg })
    const changed = heldoutClaimIdentityOf({
      seedPools: syntheticSeedPools(), heldoutPoolId: HELDOUT_POOL_ID, preregistration: { ...prereg, decisionRule: "换一个判据" },
    })
    expect(changed.key).not.toBe(base.key)
  })

  it("同一 H + 同一预注册：第一次成功，第二次（哪怕换 claim 目录名下的另一个 analysis-dir）必被拒", async () => {
    const root = mkdtempSync(join(tmpdir(), "hclaim-"))
    try {
      const claimsDir = join(root, "claims")
      const first = await claimHeldoutOnce({
        claimsRoot: claimsDir,
        seedPools: syntheticSeedPools(),
        heldoutPoolId: HELDOUT_POOL_ID,
        preregistration: prereg,
        claimedAt: ACCESS_AT,
      })
      expect(first.key).toMatch(/^[0-9a-f]{64}$/)

      // 关键：换一个 analysis-dir 不改变认领指纹（claimsRoot 才是判据）
      await expect(claimHeldoutOnce({
        claimsRoot: claimsDir,
        seedPools: syntheticSeedPools(),
        heldoutPoolId: HELDOUT_POOL_ID,
        preregistration: prereg,
        claimedAt: "2026-12-01T00:00:00.000Z",
      })).rejects.toThrow(/已被认领/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("并发认领：只有一个赢家（`wx` 独占）", async () => {
    const root = mkdtempSync(join(tmpdir(), "hclaim-race-"))
    try {
      const claimsDir = join(root, "claims")
      const attempts = Array.from({ length: 8 }, () => claimHeldoutOnce({
        claimsRoot: claimsDir,
        seedPools: syntheticSeedPools(),
        heldoutPoolId: HELDOUT_POOL_ID,
        preregistration: prereg,
        claimedAt: ACCESS_AT,
      }).then(() => "won" as const).catch(() => "lost" as const))
      const results = await Promise.all(attempts)
      expect(results.filter((r) => r === "won")).toHaveLength(1)
      expect(results.filter((r) => r === "lost")).toHaveLength(7)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("执行期缺 claimsDir ⇒ 拒（否则换 analysis-dir 就能重读同一 H）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hclaim-nodir-"))
    try {
      const { sets, plan } = (() => {
        const sets0 = checkpointSets()
        return { sets: sets0, plan: planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets0 }) }
      })()
      let called = 0
      const result = await executeV3Postfreeze({
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        analysisDir: join(dir, "analysis"),
        accessedAt: ACCESS_AT,
        ports: { async scoreBehavior(input) { called += 1; return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(result.ok).toBe(false)
      expect(called).toBe(0)
      expect(result.errors.join("\n")).toContain("缺 claimsDir")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("换 analysis-dir 重跑同一 H ⇒ 被认领闸拒绝，且一个 H 都没打", async () => {
    const root = mkdtempSync(join(tmpdir(), "hclaim-rerun-"))
    try {
      const claimsDir = join(root, "claims")
      const sets = checkpointSets()
      const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
      const common = {
        plan,
        checkpointsByArm: sets,
        seedPools: syntheticSeedPools(),
        preregistration: planInput().preregistration,
        visibleArtifacts: ["postfreeze-trajectory.json"],
        preregisteredAt: PREREG_AT,
        analysisId: "postfreeze-H1",
        heldoutPoolId: HELDOUT_POOL_ID,
        accessedAt: ACCESS_AT,
        claimsDir,
        ports: { async scoreBehavior(input: { behaviorId: string }) { return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      }
      const first = await executeV3Postfreeze({ ...common, analysisDir: join(root, "a1") })
      expect(first.ok).toBe(true)

      let secondCalls = 0
      const second = await executeV3Postfreeze({
        ...common,
        analysisDir: join(root, "a2"),
        ports: { async scoreBehavior(input) { secondCalls += 1; return { behaviorId: input.behaviorId, games: 1, wins: 1, losses: 0, draws: 0, calls: 1, tokens: 1 } } },
      })
      expect(second.ok).toBe(false)
      expect(secondCalls).toBe(0)
      expect(second.errors.join("\n")).toContain("已被认领")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════════
// 真实夹具：训练 CLI 的 preflight 产出 → 逐字节冻结副本 → portfolio 重载重算
// ═══════════════════════════════════════════════════════════════════════════════
//
// 这一组**不是**自报值测试：`inputs/` 下的每个文件都由生产代码写出（`evolveV3` 的
// preflight + `preflightV3Comparison`），checkpoint 指向的 portfolio 是**真实可装载**的
// GamePlanV2 树（由 `scripts/ops/v3-smoke-inputs.ts` 用官方牌表构造）。判据全部来自
// 「重新读字节 / 重新装载 / 重新算哈希」，没有任何一处复用被测产物自报的值。
//
// 不跑对局、不调模型、不发网络：本组只读文件与装载计划。

const FIXTURE_ROUNDS = 4
/** Me 臂的周期：`neRounds(1) + meRounds(1)` —— 与 `v3-population-cycle` 的 `isPeriodEnd` 同式 */
const FIXTURE_PERIOD = 2

interface IntegrityFixtureRun {
  readonly arm: V3Arm
  readonly runDir: string
  readonly receipt: Record<string, unknown>
}

interface IntegrityFixture {
  readonly root: string
  readonly workspaceRoot: string
  readonly comparisonPath: string
  readonly seedPools: ReturnType<typeof assertSeedPoolsV1>
  readonly runs: readonly IntegrityFixtureRun[]
}

/** 造一棵「同一策略、第 N 轮」的可执行树：只动一条规则的优先级，并重算内容寻址 planId */
function variantPlanOf(template: unknown, round: number): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(template)) as Record<string, unknown>
  const rules = clone.rules
  if (round > 0 && Array.isArray(rules) && rules.length > 0) {
    const first = rules[0] as Record<string, unknown>
    first.priority = Number(first.priority ?? 10) + round
  }
  delete clone.planId
  return { ...clone, planId: computePlanId(clone as Parameters<typeof computePlanId>[0]) }
}

/**
 * 写一份真实 portfolio，**命名与生产演员一致**（`writePortfolioManifest`）：
 * - 层文件在 `plans/general.<tag>.json`、`plans/single.<label>.<tag>.json`；
 * - 代际不可变 manifest `portfolio.<tag>.json`（`publishGeneralOnly` 返回的就是它）；
 * - 当前指针 `portfolio.json`（生产侧同内容写入）。
 *
 * 返回**tag 化**的 manifest 路径（与生产 artifact.portfolio 一致），这样 checkpoint /
 * summary 里存的都是不可变代际记录，而不是会被覆写的指针。
 */
async function writeFixturePortfolio(input: {
  readonly dir: string
  readonly tag: string
  readonly round: number
  readonly mode: "general" | "published"
  readonly generalTemplate: unknown
  readonly singleTemplate: unknown
}): Promise<string> {
  const plansDir = join(input.dir, "plans")
  await mkdir(plansDir, { recursive: true })
  const general = variantPlanOf(input.generalTemplate, input.round)
  await writeFile(join(plansDir, `general.${input.tag}.json`), JSON.stringify(general, null, 2))
  const manifest: Record<string, unknown> = {
    version: "PlanPortfolioV1",
    generalPlan: `plans/general.${input.tag}.json`,
    singles: [],
  }
  if (input.mode === "published") {
    const single = variantPlanOf(input.singleTemplate, input.round)
    const singleRel = `plans/single.train.${input.tag}.json`
    await writeFile(join(input.dir, singleRel), JSON.stringify(single, null, 2))
    const opponent = (single.context as Record<string, unknown>).opponent as Record<string, unknown>
    manifest.singles = [{ opponentDeckCode: opponent.deckCode, label: "train", planRef: singleRel }]
    manifest.lineage = { generalId: general.planId, singles: { train: single.planId } }
  }
  const body = `${JSON.stringify(manifest, null, 2)}\n`
  const taggedPath = join(input.dir, `portfolio.${input.tag}.json`)
  await writeFile(taggedPath, body)
  // 当前代指针（生产 `writePortfolioManifest` 同内容覆写）
  await writeFile(join(input.dir, "portfolio.json"), body)
  return taggedPath
}

/** 用**生产 loader** 装载后重算语义身份（夹具据此写 checkpoint 的 behaviorId） */
async function behaviorIdOfPortfolio(path: string): Promise<string> {
  const { portfolio } = await loadPortfolioWithValidation(path)
  return v3BehaviorId(v3PortfolioLayersOf(portfolio))
}

async function buildIntegrityFixture(root: string): Promise<IntegrityFixture> {
  // ① 真实输入：官方牌表 + 真实 V2 树 + 真实种子池/指标集（离线，零网络）
  const smoke = await buildV3SmokeInputs({
    outRoot: root,
    runId: "postfreeze-integrity",
    deterministicSeed: "postfreeze-integrity-v1",
    rounds: FIXTURE_ROUNDS,
    // 32 场/对手/轮 ⇒ 每池 16 个 raw seed：Me 臂的 C 终局（默认 32 场 = 16 对）容量判据要求这么多
    gamesPerOpponentPerRound: 32,
    caps: { games: 100_000, calls: 10_000, tokens: 100_000_000 },
  })
  const workspaceRoot = smoke.dir
  const seedPoolsBytes = await readFile(smoke.seedPoolsPath)
  const seedPools = assertSeedPoolsV1(JSON.parse(seedPoolsBytes.toString("utf-8")))
  const metricSetBytes = await readFile(smoke.metricSetPath)

  // ② 四臂配置：唯一差异 = arm / runId / outDir（+ Me 的 population）
  const configs: V3ConfigV1[] = V3_ARMS.map((arm) => {
    const raw: Record<string, unknown> = {
      ...(smoke.config as unknown as Record<string, unknown>),
      runId: `postfreeze-${arm}`,
      arm,
      outDir: `runs/${arm}`,
      comparisonGroup: "postfreeze-integrity",
    }
    if (v3ArmPartsOf(arm).population) {
      raw.population = { n0: 4, k: 3, npop: 3, neRounds: 1, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 }
    }
    const parsed = parseV3Config(raw)
    if (parsed.config === null) throw new Error(`夹具配置不合法：${parsed.errors.join("\n")}`)
    return parsed.config
  })

  // ③ 冻结参照的原始字节（CLI 就是把这几份逐字节复制进 inputs/）
  const refBytes = new Map<string, Buffer>()
  for (const ref of smoke.refs) refBytes.set(ref.refId, await readFile(join(workspaceRoot, ref.relPath)))

  for (const config of configs) {
    await writeFile(join(workspaceRoot, `${config.arm}.json`), JSON.stringify(config, null, 2))
  }
  const comparisonPath = join(workspaceRoot, "group.json")
  await writeFile(comparisonPath, JSON.stringify({
    schema: "v3-comparison/1",
    manifests: configs.map((config) => `${config.arm}.json`),
  }, null, 2))
  // 真实的 comparison 冻结对象（训练 CLI 的 preflight 用同一个函数产出）
  const comparison = await preflightV3Comparison(comparisonPath, configs[0]!, workspaceRoot, seedPools)

  const generalTemplate = JSON.parse(await readFile(join(workspaceRoot, "candidate", "general.r0.json"), "utf-8")) as unknown
  const singleTemplate = JSON.parse(await readFile(join(workspaceRoot, "candidate", "single.train.r0.json"), "utf-8")) as unknown

  const runs: IntegrityFixtureRun[] = []
  for (const config of configs) {
    // ④ 生产 preflight 的 receipt（executed:false ⇒ 零模型、零对局）
    const produced = await evolveV3({
      configPath: join(workspaceRoot, `${config.arm}.json`),
      workspaceRoot,
      execute: false,
      comparisonManifest: comparisonPath,
    })
    if (!("preflight" in produced)) throw new Error("预检没有返回 receipt")
    const receipt = produced.preflight as unknown as Record<string, unknown>

    // ⑤ 按训练 CLI 的落盘布局冻结副本
    const runDir = join(workspaceRoot, "runs", config.arm)
    const inputsDir = join(runDir, "inputs")
    await mkdir(inputsDir, { recursive: true })
    await writeFile(join(inputsDir, "manifest.json"), JSON.stringify(config, null, 2))
    await writeFile(join(inputsDir, "seed-pools.json"), seedPoolsBytes)
    await writeFile(join(inputsDir, "metrics.json"), metricSetBytes)
    for (const opponent of [...config.publicOpponents, ...config.evolutionOpponents.flatMap((group) => group.opponents)]) {
      const bytes = refBytes.get(opponent.id)
      if (bytes === undefined) throw new Error(`夹具缺参照字节：${opponent.id}`)
      await writeFile(join(inputsDir, `ref-${opponent.id}.json`), bytes)
    }
    await writeFile(join(inputsDir, "comparison.json"), JSON.stringify(comparison, null, 2))
    await writeFile(join(inputsDir, "preflight.json"), JSON.stringify(receipt, null, 2))

    // ⑥ checkpoint + training-summary：portfolio 都是**真实可装载**的树
    const me = v3ArmPartsOf(config.arm).population
    const rows: Record<string, unknown>[] = []
    const drafts: string[] = []
    let published: Record<string, unknown> | null = null
    for (let index = 0; index <= FIXTURE_ROUNDS; index++) {
      const spent = { games: 20 * (index + 1), calls: 10 * (index + 1), tokens: 1_000 * (index + 1) }
      if (!me) {
        // 单线臂的 tag 与生产一致：`portfolioTagOf({round}) === r<N>`
        const portfolio = await writeFixturePortfolio({
          dir: join(runDir, `r${index}`), tag: `r${index}`, round: index, mode: "published", generalTemplate, singleTemplate,
        })
        rows.push({ round: index, portfolio, behaviorId: await behaviorIdOfPortfolio(portfolio), spent })
        continue
      }
      const draft = await writeFixturePortfolio({
        dir: join(runDir, `g${index}`, "draft"), tag: `g${index}`, round: index, mode: "general", generalTemplate, singleTemplate,
      })
      drafts.push(draft)
      const draftHash = await behaviorIdOfPortfolio(draft)
      const isPublish = index === FIXTURE_ROUNDS || (index > 0 && index % FIXTURE_PERIOD === 0)
      if (isPublish) {
        // 发布 tag 与 `runRefreshSingles` 一致：`g<generation>s`
        const publishedPath = await writeFixturePortfolio({
          dir: join(runDir, `g${index}`, "singles"), tag: `g${index}s`, round: index, mode: "published", generalTemplate, singleTemplate,
        })
        const publishedHash = await behaviorIdOfPortfolio(publishedPath)
        rows.push({
          generation: index,
          behaviorId: draftHash,
          ratedPortfolio: publishedPath,
          ratedPhase: "published",
          ratedHash: publishedHash,
          topologyHash: `topology-${index}`,
          spent,
        })
        published = { portfolio: publishedPath, behaviorId: publishedHash }
      } else {
        rows.push({
          generation: index,
          behaviorId: draftHash,
          ratedPortfolio: draft,
          ratedPhase: "general",
          topologyHash: `topology-${index}`,
          spent,
        })
      }
    }
    for (const [index, row] of rows.entries()) {
      await writeFile(join(runDir, me ? `checkpoint-g${index}.json` : `checkpoint-r${index}.json`), `${JSON.stringify(row, null, 2)}\n`)
    }
    const last = rows[rows.length - 1]!
    const summary: Record<string, unknown> = me
      ? {
        checkpoints: rows,
        generations: rows.map((row, index) => ({
          generation: index,
          stage: "ne",
          poolId: "E0",
          selected: { portfolio: drafts[index], behaviorId: String(row.behaviorId) },
          adopted: false,
          guard: null,
          children: 4,
          spent: row.spent,
        })),
        selected: { portfolio: drafts[drafts.length - 1], behaviorId: last.behaviorId },
        history: { schema: "v3-history/1", events: [] },
        lastGate: null,
        published,
      }
      : {
        checkpoints: rows,
        selected: { portfolio: last.portfolio, behaviorId: last.behaviorId },
        scheduler: { mode: "fast", decision: null },
      }
    await writeFile(join(runDir, "training-summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
    runs.push({ arm: config.arm, runDir, receipt })
  }
  return { root, workspaceRoot, comparisonPath, seedPools, runs }
}

async function withFixture(fn: (fixture: IntegrityFixture) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "postfreeze-integrity-"))
  try {
    await fn(await buildIntegrityFixture(root))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function loadFixture(fixture: IntegrityFixture) {
  return loadV3PostfreezeRuns({
    runs: fixture.runs.map((run) => ({ arm: run.arm, runDir: run.runDir })),
    comparisonManifestPath: fixture.comparisonPath,
  })
}

/** plan 输入（用夹具装载出来的真实事实） */
function fixturePlanInput(loaded: Awaited<ReturnType<typeof loadFixture>>) {
  return {
    arms: loaded.arms,
    seedPools: loaded.seedPools!,
    heldoutPoolId: "H",
    preregistration: {
      question: "四臂强度是否随累计预算上升",
      planIds: [] as string[],
      models: ["m"],
      analysis: "final-analysis/1 one-shot H",
      decisionRule: "区间不重叠则判有差异",
    },
    visibleArtifacts: ["postfreeze-trajectory.json"],
    preregisteredAt: PREREG_AT,
    analysisId: "postfreeze-integrity",
    runIntegrityByArm: loaded.byArm,
  }
}

describe("运行目录完整性：真实冻结副本 + 真实 portfolio 重载", () => {
  it("基线：四臂通过，重算 digest 等于训练 CLI 的 receipt，portfolio 身份由重载算出", async () => {
    await withFixture(async (fixture) => {
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.errors).toEqual([])
      expect(loaded.integrity.ok).toBe(true)
      // 冻结池来自 inputs/ 的副本（不是 workspace 里的可变原件）
      expect(loaded.seedPools).not.toBeNull()
      expect(loaded.integrity.sharedComparisonSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(loaded.integrity.sharedRegistrationSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(loaded.integrity.sharedConfigIds).toHaveLength(V3_ARMS.length)

      for (const run of fixture.runs) {
        const entry = loaded.byArm[run.arm]!
        // 重算值 == CLI receipt 自报值 ⇒ 证明夹具确实是 CLI 的产物
        expect(entry.recomputed.manifestSha256).toBe(run.receipt.manifestSha256)
        expect(entry.recomputed.seedPoolsSha256).toBe(run.receipt.poolSha256)
        expect(entry.recomputed.metricSetSha256).toBe(run.receipt.metricSha256)
        expect(entry.recomputed.comparisonConfigsSha256).toBe(entry.comparison?.sha256)
        expect(entry.recomputed.comparisonRegistrationSha256).toBe(entry.comparison?.registrationSha256)
        expect(entry.configId).toBe(run.receipt.configId)
        expect(entry.comparisonIndex).not.toBeNull()
        expect(entry.checkpoints?.rows).toHaveLength(FIXTURE_ROUNDS + 1)
        expect(entry.checkpoints?.kind).toBe(v3ArmPartsOf(run.arm).population ? "generation" : "round")
        // 每个 checkpoint 的 portfolio 都真的被重载过，且身份是重算出来的
        expect(entry.portfolios.length).toBeGreaterThanOrEqual(FIXTURE_ROUNDS + 1)
        for (const reload of entry.portfolios) {
          expect(reload.ok).toBe(true)
          expect(reload.recomputedBehaviorId).toMatch(/^[0-9a-f]{64}$/)
          expect(reload.layerRoutes[0]).toBe("general")
        }
      }

      // Me 臂：中间发布（g2）+ 终局发布（g4）两个变体都被重载
      const me = loaded.byArm["v3-me-mental"]!
      expect(me.trainingSummary?.published).not.toBeNull()
      expect(me.portfolios.filter((reload) => reload.where.startsWith("g"))).toHaveLength(FIXTURE_ROUNDS + 1)
      expect(me.portfolios.some((reload) => reload.where === "published")).toBe(true)
      // 产物命名与生产演员一致：checkpoint/summary 指向**tag 化** manifest，层文件在 plans/
      for (const row of me.checkpoints!.rows) {
        expect(row.portfolio).toMatch(/portfolio\.g\d+s?\.json$/)
      }
      const publishedManifest = JSON.parse(await readFile(me.trainingSummary!.published!.portfolio, "utf-8")) as {
        generalPlan: string
        singles: Array<{ planRef: string }>
      }
      expect(publishedManifest.generalPlan).toMatch(/^plans\/general\.g\d+s\.json$/)
      expect(publishedManifest.singles[0]!.planRef).toMatch(/^plans\/single\.train\.g\d+s\.json$/)
      // 发布版比起草版多一层 single ⇒ 身份必然不同（这正是"不能拿 behaviorId 当发布版身份"的证据）
      const publishedPath = me.trainingSummary!.published!.portfolio
      const publishedHash = await behaviorIdOfPortfolio(publishedPath)
      expect(publishedHash).toBe(me.trainingSummary!.published!.behaviorId)
      const meLast = me.checkpoints!.rows[me.checkpoints!.rows.length - 1]!
      expect(meLast.ratedPhase).toBe("published")
      expect(meLast.behaviorId).not.toBe(publishedHash)
    })
  }, 180_000)

  it("planV3Postfreeze 接受完整性事实，把重算 digest 与重载身份烧进冻结哈希", async () => {
    await withFixture(async (fixture) => {
      const loaded = await loadFixture(fixture)
      const plan = planV3Postfreeze({ plan: fixturePlanInput(loaded), checkpointsByArm: loaded.checkpointsByArm })
      expect(plan.errors).toEqual([])
      expect(plan.ok).toBe(true)
      expect(plan.freezeHash).toMatch(/^[0-9a-f]{64}$/)
      const frozen = plan.frozenInputs as Record<string, unknown>
      const runIntegrity = frozen.runIntegrity as Record<string, unknown>
      expect(runIntegrity.configIds).toHaveLength(V3_ARMS.length)
      expect(Object.keys(runIntegrity.manifestSha256ByArm as Record<string, string>)).toHaveLength(V3_ARMS.length)
      // 重载出来的语义身份进了冻结哈希输入（不是 checkpoint 自报值）
      const rated = runIntegrity.ratedBehaviors as Record<string, Array<{ behaviorId: string }>>
      expect(rated["v3-mental"]![0]!.behaviorId).toMatch(/^[0-9a-f]{64}$/)

      // 同一份磁盘事实 ⇒ 同一冻结哈希（可复用）
      const again = planV3Postfreeze({ plan: fixturePlanInput(loaded), checkpointsByArm: loaded.checkpointsByArm })
      expect(again.freezeHash).toBe(plan.freezeHash)
    })
  }, 180_000)

  it("Me 发布变体的 H 打分身份 = 重算的发布版哈希（不是起草版 behaviorId）", async () => {
    await withFixture(async (fixture) => {
      const loaded = await loadFixture(fixture)
      const plan = planV3Postfreeze({ plan: fixturePlanInput(loaded), checkpointsByArm: loaded.checkpointsByArm })
      expect(plan.ok).toBe(true)
      const meRows = loaded.byArm["v3-me-mental"]!.checkpoints!.rows
      // 中间发布代（g2）：checkpoint 的 behaviorId 是起草版，portfolio 是发布变体
      const publishedRow = meRows.find((row) => row.ratedPhase === "published" && row.round === FIXTURE_PERIOD)!
      const target = plan.scoringTargets.find((entry) => entry.arm === "v3-me-mental" && entry.round === FIXTURE_PERIOD)!
      expect(target.portfolio).toBe(publishedRow.portfolio)
      expect(target.behaviorId).toBe(await behaviorIdOfPortfolio(publishedRow.portfolio))
      expect(target.behaviorId).not.toBe(publishedRow.behaviorId)
      // 起草版（general）行仍然用起草版身份
      const draftRow = meRows.find((row) => row.ratedPhase === "general")!
      const draftTarget = plan.scoringTargets.find((entry) => entry.arm === "v3-me-mental" && entry.round === draftRow.round)!
      expect(draftTarget.behaviorId).toBe(draftRow.behaviorId)
      // 每个 checkpoint 行都有且只有一条打分目标
      expect(plan.scoringTargets).toHaveLength(V3_ARMS.length * (FIXTURE_ROUNDS + 1))
    })
  }, 180_000)

  it("published 行既无完整性重载、也无 ratedHash ⇒ 拒（绝不拿起草版身份顶替）", async () => {
    await withFixture(async (fixture) => {
      const loaded = await loadFixture(fixture)
      // 去掉 ratedHash（模拟一份没记发布版哈希的 checkpoint），同时不给完整性事实
      const stripped = loaded.checkpointsByArm.map((entry) => ({
        ...entry,
        rows: entry.rows.map((row) => {
          if (row.ratedPhase === undefined) return row
          const { ratedHash, ...rest } = row
          void ratedHash
          return rest
        }),
      }))
      const { runIntegrityByArm, ...withoutIntegrity } = fixturePlanInput(loaded)
      void runIntegrityByArm
      const plan = planV3Postfreeze({ plan: withoutIntegrity, checkpointsByArm: stripped })
      expect(plan.ok).toBe(false)
      expect(plan.errors.join("\n")).toContain("缺打分身份")
      expect(plan.freezeHash).toBeNull()
    })
  }, 180_000)
})

describe("运行目录完整性：篡改与不完整一律 fail closed", () => {
  it("参照树字节被改 ⇒ digest 不符（不信 receipt 自报值）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      const path = join(run.runDir, "inputs", "ref-train.json")
      const plan = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      plan.author = "tampered"
      await writeFile(path, JSON.stringify(plan, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("参照 train 的字节 digest 与 receipt 不符")
    })
  }, 180_000)

  it("manifest.json 被换 ⇒ manifestSha256 与 configId 双判据都不符", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-tool")!
      const path = join(run.runDir, "inputs", "manifest.json")
      const manifest = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      manifest.caps = { ...(manifest.caps as Record<string, number>), games: 99_999 }
      await writeFile(path, JSON.stringify(manifest, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("manifestSha256 不符")
      expect(loaded.integrity.errors.join("\n")).toContain("preflight.configId")
    })
  }, 180_000)

  it("checkpoint 自报 behaviorId 与重载重算不符 ⇒ 拒（never trust reported hash）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      const path = join(run.runDir, "checkpoint-r1.json")
      const row = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      row.behaviorId = "f".repeat(64)
      await writeFile(path, JSON.stringify(row, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("自报 behaviorId")
    })
  }, 180_000)

  it("缺一轮 checkpoint ⇒ fail closed on partial，且 ok=false / freezeHash=null", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      await rm(join(run.runDir, `checkpoint-r${FIXTURE_ROUNDS}.json`))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("磁盘没有对应文件")
      const plan = planV3Postfreeze({ plan: fixturePlanInput(loaded), checkpointsByArm: loaded.checkpointsByArm })
      expect(plan.ok).toBe(false)
      expect(plan.allTrainingComplete).toBe(false)
      expect(plan.freezeHash).toBeNull()
    })
  }, 180_000)

  it("comparison.configs 被改 ⇒ canonical 哈希不符（四臂同组的机读凭据断了）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      const path = join(run.runDir, "inputs", "comparison.json")
      const comparison = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      const configs = comparison.configs as Array<Record<string, unknown>>
      configs[1] = { ...configs[1]!, caps: { games: 1, calls: 1, tokens: 1 } }
      await writeFile(path, JSON.stringify(comparison, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("与 canonical configs 哈希不符")
    })
  }, 180_000)

  it("注册文件字节被改 ⇒ registrationSha256 不符（registration 也重算，不信自报）", async () => {
    await withFixture(async (fixture) => {
      const group = JSON.parse(await readFile(fixture.comparisonPath, "utf-8")) as Record<string, unknown>
      // 真正改字节（不是重排 JSON）：加一个字段即可让 registration 的字节 digest 变掉
      group.tampered = "registration-drift"
      await writeFile(fixture.comparisonPath, JSON.stringify(group, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("registrationSha256 与注册文件实际字节不符")
    })
  }, 180_000)

  it("portfolio 指向 run 之外 ⇒ 拒（产物不得指向 run 外可替换的树）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      const path = join(run.runDir, "checkpoint-r0.json")
      const row = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      row.portfolio = join(fixture.workspaceRoot, "candidate", "portfolio.json")
      await writeFile(path, JSON.stringify(row, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("不在 run 目录内")
    })
  }, 180_000)

  it("Me 中间发布变体缺失 ⇒ 拒（周期末必须真的发布过 singles，tag 版与指针都认）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-me-mental")!
      const singles = join(run.runDir, `g${FIXTURE_PERIOD}`, "singles")
      // 生产落两份：代际不可变 tag 版 + 当前指针。两份都删掉才算"没发布"
      await rm(join(singles, `portfolio.g${FIXTURE_PERIOD}s.json`))
      await rm(join(singles, "portfolio.json"))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain(`周期末发布缺 g${FIXTURE_PERIOD}/singles/portfolio.g${FIXTURE_PERIOD}s.json`)
    })
  }, 180_000)

  it("Me 周期末 CRN 拒绝 Singles ⇒ 有审计事件时接受纯 General 回退，无事件仍拒", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-me-mental")!
      const generation = FIXTURE_PERIOD
      const checkpointPath = join(run.runDir, `checkpoint-g${generation}.json`)
      const summaryPath = join(run.runDir, "training-summary.json")
      const checkpoint = JSON.parse(await readFile(checkpointPath, "utf-8")) as Record<string, unknown>
      const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as {
        checkpoints: Record<string, unknown>[]
        history: { events: Record<string, unknown>[] }
      }
      const draft = join(run.runDir, `g${generation}`, "draft", `portfolio.g${generation}.json`)
      const summaryRow = summary.checkpoints.find((row) => row.generation === generation)!
      for (const row of [checkpoint, summaryRow]) {
        row.ratedPortfolio = draft
        row.ratedPhase = "general"
        row.ratedHash = row.behaviorId
      }
      summary.history.events = [{ kind: "error", code: "singles-rejected-keep-general", generation }]
      await writeFile(checkpointPath, `${JSON.stringify(checkpoint, null, 2)}\n`)
      await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)

      const accepted = await loadFixture(fixture)
      expect(accepted.integrity.errors).toEqual([])
      expect(accepted.integrity.ok).toBe(true)

      summary.history.events = []
      await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`)
      const rejected = await loadFixture(fixture)
      expect(rejected.integrity.ok).toBe(false)
      expect(rejected.integrity.errors.join("\n")).toContain(`g${generation}: ratedPhase=general`)
    })
  }, 180_000)

  it("只删指针、保留 tag 版 ⇒ 仍算已发布（tag 版才是不可变记录）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-me-mental")!
      // 中间代的指针本来就会被后续代覆写，缺它不影响"这一代发布过"的证据
      await rm(join(run.runDir, `g${FIXTURE_PERIOD}`, "singles", "portfolio.json"))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.errors).toEqual([])
      expect(loaded.integrity.ok).toBe(true)
    })
  }, 180_000)

  it("portfolio 的层文件被指到 run 外（planRef 用 .. 逃逸）⇒ 拒（只核 manifest 外壳不够）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      // 把 generalPlan 指到 run 之外的真实树（candidate/general.r0.json 在 workspace 里）
      const outside = join("..", "..", "..", "candidate", "general.r0.json")
      const path = join(run.runDir, "r0", "portfolio.r0.json")
      const manifest = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      manifest.generalPlan = outside
      await writeFile(path, JSON.stringify(manifest, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("层计划文件不在 run 目录内")
    })
  }, 180_000)

  it("符号链接把层文件指到 run 外 ⇒ 经 realpath 拒（字典序判定看不出）", async () => {
    const root = mkdtempSync(join(tmpdir(), "postfreeze-integrity-link-"))
    try {
      const fixture = await buildIntegrityFixture(root)
      const run = fixture.runs.find((entry) => entry.arm === "v3-mental")!
      const outsideDir = join(fixture.workspaceRoot, "outside-tree")
      await mkdir(outsideDir, { recursive: true })
      const outsidePlan = join(outsideDir, "general.json")
      await writeFile(outsidePlan, await readFile(join(run.runDir, "r0", "plans", "general.r0.json"), "utf-8"))
      // run 内的链接目录 → run 外目录；manifest 用链接路径引用层文件（字典序仍在 run 内）
      const linkDir = join(run.runDir, "r0", "link")
      let linked = true
      try {
        await symlink(outsideDir, linkDir, "junction")
      } catch {
        linked = false
      }
      if (!linked) {
        // 平台不允许创建链接（无权限）：该攻击面在本机不可复现，跳过而不是假通过
        expect(linked).toBe(false)
        return
      }
      const path = join(run.runDir, "r0", "portfolio.r0.json")
      const manifest = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      manifest.generalPlan = "link/general.json"
      await writeFile(path, JSON.stringify(manifest, null, 2))
      const loaded = await loadFixture(fixture)
      expect(loaded.integrity.ok).toBe(false)
      expect(loaded.integrity.errors.join("\n")).toContain("层计划文件不在 run 目录内")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 180_000)

  it("checkpoint 累计花费回退 ⇒ 拒（预算读数也是完整性判据）", async () => {
    await withFixture(async (fixture) => {
      const run = fixture.runs.find((entry) => entry.arm === "v3-tool")!
      // 改磁盘上的 checkpoint：累计 tokens 回退到 1（summary 仍是原值 ⇒ 同时触发逐行对账）
      const path = join(run.runDir, "checkpoint-r2.json")
      const row = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
      row.spent = { games: 40, calls: 20, tokens: 1 }
      await writeFile(path, JSON.stringify(row, null, 2))
      const loaded = await loadFixture(fixture)
      const errors = loaded.integrity.errors.join("\n")
      expect(loaded.integrity.ok).toBe(false)
      expect(errors).toContain("与磁盘文件不一致")
      expect(errors).toContain("累计 tokens 回退")
    })
  }, 180_000)

  it("plan 的输入不是磁盘事实的副本 ⇒ 拒（防止 A 的读数配 B 的配置）", async () => {
    await withFixture(async (fixture) => {
      const loaded = await loadFixture(fixture)
      const tampered = loaded.checkpointsByArm.map((entry) => (entry.arm === "v3-tool"
        ? { ...entry, rows: entry.rows.map((row) => (row.round === 1 ? { ...row, behaviorId: "a".repeat(64) } : row)) }
        : entry))
      const plan = planV3Postfreeze({ plan: fixturePlanInput(loaded), checkpointsByArm: tampered })
      expect(plan.ok).toBe(false)
      expect(plan.freezeHash).toBeNull()
      expect(plan.errors.join("\n")).toContain("与 run 目录磁盘 checkpoint 不一致")
    })
  }, 180_000)
})
