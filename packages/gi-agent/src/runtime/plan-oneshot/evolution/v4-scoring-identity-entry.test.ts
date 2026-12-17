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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * 跨配置缓存/观测去重的**实际入口**验证（全离线：合成 checkpoint，零 H、零模型、零对局）。
 *
 * 被验证的入口不是新的辅助函数，而是真正决定"打几次 H"的那三处：
 * 1. `planV3Postfreeze` 的 `behaviorIdsToScore` / `scoringTargets`（post-freeze 计划）；
 * 2. `heldoutBehaviorsOfTargets`（H 赛程：行为 → portfolio 去重）；
 * 3. `buildV3Trajectory` 的 `reusedHeldoutObservation`（轨迹复用标记）。
 *
 * 三条要钉住的性质：
 * - **V3 基线行为不变**：没有 V4 配置/字段时，入口输出与改造前同形（指纹全为
 *   `"v3-behavior-id"`、冻结哈希不变）；
 * - **同树不同求解配置不得折叠**：身份含配置 ⇒ 两个行为、两次观测；
 * - **同树同配置仍按行为去重**：省观测数照旧（不因新增守卫而重复烧 H）。
 */

import { describe, expect, it } from "vitest"
import { RANDOM_SEED_DERIVE_VERSION, deriveGameSeeds } from "@gi-tcg/core"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { behaviorIdOf, resolveV4RunConfig, runConfigFingerprintOf, V3_RUN_CONFIG_FINGERPRINT } from "./v4-behavior-id.js"
import { resolveTurnSolverOptions, TURN_SOLVER_DISABLED, TURN_SOLVER_VERSION } from "./turn-solver-config.js"
import { V3_ARMS, type V3Arm, type V3ConfigV1 } from "./v3-config.js"
import { v3BehaviorId } from "./v3-cycle.js"
import { heldoutBehaviorsOfTargets } from "./v3-postfreeze-games.js"
import {
  buildV3Trajectory,
  planV3Postfreeze,
  type V3ArmCheckpoints,
  type V3ArmRunIntegrity,
  type V3CheckpointRow,
  type V3HeldoutScore,
  type V3PostfreezeArmInput,
} from "./v3-postfreeze.js"

const ROUNDS = 1
const HELDOUT_POOL_ID = "H1"
const FREEZE_AT = "2026-12-01T00:00:00.000Z"
const PREREG_AT = "2026-12-02T00:00:00.000Z"

function syntheticSeedPools(): ReturnType<typeof assertSeedPoolsV1> {
  const rawSeeds = [7001, 7002]
  return assertSeedPoolsV1({
    schema: "seed-pools/1",
    deriveVersion: RANDOM_SEED_DERIVE_VERSION,
    frozenAt: FREEZE_AT,
    pools: [
      {
        id: HELDOUT_POOL_ID,
        role: "heldout",
        round: null,
        rawSeeds,
        derivedSeeds: rawSeeds.map((rawSeed) => deriveGameSeeds(rawSeed)),
        visibleArtifacts: [],
      },
    ],
    rotation: [],
  })
}

function baseConfig(arm: V3Arm): V3ConfigV1 {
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
  } as unknown as V3ConfigV1
}

function armInputs(): V3PostfreezeArmInput[] {
  return V3_ARMS.map((arm) => ({ arm, config: baseConfig(arm), runDir: `out/${arm}` }))
}

function checkpointSets(behaviorOf: (arm: V3Arm, round: number) => string): V3ArmCheckpoints[] {
  return V3_ARMS.map((arm) => ({
    arm,
    runDir: `out/${arm}`,
    rounds: ROUNDS,
    rows: Array.from({ length: ROUNDS + 1 }, (_, round): V3CheckpointRow => ({
      round,
      portfolio: `out/${arm}/r${round}/portfolio.json`,
      behaviorId: behaviorOf(arm, round),
      spent: { games: 10 * (round + 1), calls: round + 1, tokens: 1000 * (round + 1) },
    })),
  }))
}

function planInput(identityByArm?: Record<string, ReturnType<typeof resolveV4RunConfig>>) {
  return {
    arms: armInputs(),
    seedPools: syntheticSeedPools(),
    heldoutPoolId: HELDOUT_POOL_ID,
    preregistration: {
      question: "同树开/关求解器：H 观测是否被跨配置复用",
      planIds: [],
      models: ["m"],
      analysis: "final-analysis/1 one-shot H",
      decisionRule: "若两配置共用同一行为身份则判失败",
    },
    visibleArtifacts: ["postfreeze-trajectory.json"],
    preregisteredAt: PREREG_AT,
    analysisId: "postfreeze-H1",
    ...(identityByArm !== undefined ? { identityByArm } : {}),
  }
}

function hex(seed: string): string {
  let h = 0
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, "0").repeat(8)
}

/** 一棵合成的 general 树（V3 语义键面齐全，含旧段落 roles/chance） */
const TREE = {
  version: "GamePlanV2",
  planId: "p1",
  createdAt: "2026-12-01T00:00:00.000Z",
  author: "m",
  predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.5, keyThreats: [] },
  opening: { chooseActive: [{ when: [], choose: { by: "defId", defId: 1307 } }], mulligan: [], reroll: [{ when: [], keepElements: ["electro"] }] },
  phases: [{ when: [], allow: ["action", "declareEnd"] }],
  rules: [{ when: [], then: { kind: "action", action: { type: "skill", skillDefId: 13071 } }, reason: "r0" }],
  intents: [{ id: "open", entry_priority: 0, entry_when: [], rules: [] }],
  fallback: { policy: "declareEnd" },
  roles: { opening: 1307 },
}
const LAYERS = [{ route: "general", plan: TREE }]

const SOLVER_OFF = resolveV4RunConfig({
  schema: "v4-runtime-config/1",
  planFeatures: ["onDefeatChooseActive"],
  turnSolver: TURN_SOLVER_DISABLED,
})
/** 第二份"求解器关闭"配置：静态能力不同 ⇒ 与 SOLVER_OFF 是两个身份（用于对照去重） */
const PLAN_ONLY_B = resolveV4RunConfig({
  schema: "v4-runtime-config/1",
  planFeatures: ["handPolicy"],
  turnSolver: TURN_SOLVER_DISABLED,
})
const SOLVER_ON = resolveV4RunConfig({
  schema: "v4-runtime-config/1",
  planFeatures: ["onDefeatChooseActive"],
  turnSolver: resolveTurnSolverOptions({ enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 }),
})

describe("入口①：planV3Postfreeze 的待打行为集合", () => {
  it("V3 基线：无 identityByArm ⇒ 指纹全为 v3、冻结哈希与改造前一致（同输入可复现）", () => {
    const sets = checkpointSets((arm, round) => hex(`${arm}-r${round}`))
    const plan = planV3Postfreeze({ plan: planInput(), checkpointsByArm: sets })
    expect(plan.ok).toBe(true)
    expect(plan.errors).toEqual([])
    expect(plan.runConfigFingerprintByArm).toEqual(
      Object.fromEntries(V3_ARMS.map((arm) => [arm, V3_RUN_CONFIG_FINGERPRINT])),
    )
    // 每行行为各异 ⇒ 全部待打，且目标上不出现运行配置指纹字段（保持 V3 产物形状）
    expect(plan.behaviorIdsToScore).toHaveLength(V3_ARMS.length * (ROUNDS + 1))
    expect(plan.reusedBehaviorObservations).toBe(0)
    for (const target of plan.scoringTargets) expect(target).not.toHaveProperty("identityFingerprint")

    // 显式给全 null 与完全不给 ⇒ 同一份计划（冻结哈希不受影响）
    const explicitNull = planV3Postfreeze({
      plan: planInput(Object.fromEntries(V3_ARMS.map((arm) => [arm, null]))),
      checkpointsByArm: sets,
    })
    expect(explicitNull.freezeHash).toBe(plan.freezeHash)
    expect(explicitNull.behaviorIdsToScore).toEqual(plan.behaviorIdsToScore)
  })

  it("同树不同静态能力配置（求解器均关闭）：两个身份、两次观测，绝不折叠且计划可推进", () => {
    const aId = behaviorIdOf(LAYERS, SOLVER_OFF)
    const bId = behaviorIdOf(LAYERS, PLAN_ONLY_B)
    expect(aId).not.toBe(bId)
    // 也不同于 V3 基线（V4 配置本身换身份）
    expect(aId).not.toBe(v3BehaviorId(LAYERS))
    expect(bId).not.toBe(v3BehaviorId(LAYERS))

    const identityByArm = { "v3-mental": SOLVER_OFF, "v3-tool": PLAN_ONLY_B } as Record<string, ReturnType<typeof resolveV4RunConfig>>
    const sets = checkpointSets((arm, round) => {
      if (arm === "v3-mental") return aId
      if (arm === "v3-tool") return bId
      return hex(`${arm}-r${round}`)
    })
    const plan = planV3Postfreeze({ plan: planInput(identityByArm), checkpointsByArm: sets })
    expect(plan.errors).toEqual([])
    expect(plan.ok).toBe(true)

    // 两个配置各自成行为（每臂 rounds+1 行同 id ⇒ 臂内复用照旧）
    expect(plan.behaviorIdsToScore).toContain(aId)
    expect(plan.behaviorIdsToScore).toContain(bId)
    expect(plan.reusedBehaviorObservations).toBe(2)
    expect(plan.runConfigFingerprintByArm["v3-mental"]).not.toBe(V3_RUN_CONFIG_FINGERPRINT)
    expect(plan.runConfigFingerprintByArm["v3-mental"]).not.toBe(plan.runConfigFingerprintByArm["v3-tool"])

    // 目标带指纹：同 id 的目标指纹相同，不同配置的目标指纹不同
    const byId = new Map(plan.scoringTargets.map((target) => [target.behaviorId, target.identityFingerprint]))
    expect(byId.get(aId)).toBe(plan.runConfigFingerprintByArm["v3-mental"])
    expect(byId.get(bId)).toBe(plan.runConfigFingerprintByArm["v3-tool"])
  })

  it("开启求解器与关闭：身份不同（不复用观测），但本阶段计划拒绝推进", () => {
    const offId = behaviorIdOf(LAYERS, SOLVER_OFF)
    const onId = behaviorIdOf(LAYERS, SOLVER_ON)
    expect(offId).not.toBe(onId)
    const identityByArm = { "v3-mental": SOLVER_OFF, "v3-tool": SOLVER_ON } as Record<string, ReturnType<typeof resolveV4RunConfig>>
    const plan = planV3Postfreeze({
      plan: planInput(identityByArm),
      checkpointsByArm: checkpointSets((arm, round) => {
        if (arm === "v3-mental") return offId
        if (arm === "v3-tool") return onId
        return hex(`${arm}-r${round}`)
      }),
    })
    // 身份层面已经隔离：两个行为都在待打集合里
    expect(plan.behaviorIdsToScore).toContain(offId)
    expect(plan.behaviorIdsToScore).toContain(onId)
    // 但 H 分析路径尚未接线求解器 ⇒ 明确拒绝，而不是按关闭态对局打分
    expect(plan.ok).toBe(false)
    expect(plan.errors.some((error) => error.includes("尚未接线求解器"))).toBe(true)
  })

  it("同树同配置：仍按行为去重（新增守卫不放大小样本量）", () => {
    const id = behaviorIdOf(LAYERS, PLAN_ONLY_B)
    const identityByArm = Object.fromEntries(V3_ARMS.map((arm) => [arm, PLAN_ONLY_B])) as Record<string, ReturnType<typeof resolveV4RunConfig>>
    const sets = checkpointSets(() => id)
    const plan = planV3Postfreeze({ plan: planInput(identityByArm), checkpointsByArm: sets })
    expect(plan.ok).toBe(true)
    expect(plan.behaviorIdsToScore).toEqual([id])
    expect(plan.reusedBehaviorObservations).toBe(V3_ARMS.length * (ROUNDS + 1) - 1)
  })

  it("run 完整性事实按另一份配置重算 ⇒ 报错（重算身份与打分配置不同源）", () => {
    // 最小完整性事实：本用例只验证"指纹对账"这一路径，不做磁盘重算。
    const stub = (arm: string): V3ArmRunIntegrity => ({
      arm,
      runDir: `out/${arm}`,
      ok: true,
      errors: [],
      warnings: [],
      frozenInputs: { arm, outDir: `out/${arm}`, receipt: null, registrationSha256: null },
      recomputed: {
        manifestSha256: null,
        seedPoolsSha256: null,
        metricSetSha256: null,
        referenceSha256: {},
        comparisonConfigsSha256: null,
        comparisonRegistrationSha256: null,
        trainingSummarySha256: null,
      },
      config: null,
      configId: null,
      rounds: null,
      kind: "round",
      seedPools: null,
      comparison: null,
      comparisonConfigs: null,
      comparisonIndex: null,
      checkpoints: null,
      trainingSummary: null,
      portfolios: [],
      identityFingerprint: V3_RUN_CONFIG_FINGERPRINT,
    }) as unknown as V3ArmRunIntegrity
    const identityByArm = Object.fromEntries(V3_ARMS.map((arm) => [arm, SOLVER_ON]))
    const plan = planV3Postfreeze({
      plan: {
        ...planInput(identityByArm as Record<string, ReturnType<typeof resolveV4RunConfig>>),
        runIntegrityByArm: Object.fromEntries(V3_ARMS.map((arm) => [arm, stub(arm)])),
      },
      checkpointsByArm: checkpointSets((arm, round) => hex(`${arm}-r${round}`)),
    })
    expect(plan.errors.join("\n")).toContain("重算身份与打分配置不同源")
    expect(plan.freezeHash).toBeNull()
  })


  it("求解器开启态 ⇒ 拒绝推进（不允许拿关闭态对局冒充开启态身份）", () => {
    const identityByArm = Object.fromEntries(V3_ARMS.map((arm) => [arm, SOLVER_ON])) as Record<
      string,
      ReturnType<typeof resolveV4RunConfig>
    >
    const plan = planV3Postfreeze({
      plan: planInput(identityByArm),
      checkpointsByArm: checkpointSets((arm, round) => hex(`${arm}-r${round}`)),
    })
    expect(plan.ok).toBe(false)
    expect(plan.errors.some((error) => error.includes("尚未接线求解器"))).toBe(true)
    expect(plan.errors.some((error) => error.includes("拒绝把开启态身份按关闭态对局打分"))).toBe(true)
    expect(plan.freezeHash).toBeNull()
  })

  it("未声明 identityByArm 时，指纹以完整性事实为准（与重算同源）", () => {
    const fingerprint = runConfigFingerprintOf(SOLVER_OFF!)
    expect(fingerprint).not.toBe(V3_RUN_CONFIG_FINGERPRINT)
    const stub = (arm: string): V3ArmRunIntegrity => ({
      arm,
      runDir: `out/${arm}`,
      ok: true,
      errors: [],
      warnings: [],
      frozenInputs: { arm, outDir: `out/${arm}`, receipt: null, registrationSha256: null },
      recomputed: {
        manifestSha256: null,
        seedPoolsSha256: null,
        metricSetSha256: null,
        referenceSha256: {},
        comparisonConfigsSha256: null,
        comparisonRegistrationSha256: null,
        trainingSummarySha256: null,
      },
      config: null,
      configId: null,
      rounds: null,
      kind: "round",
      seedPools: null,
      comparison: null,
      comparisonConfigs: null,
      comparisonIndex: null,
      checkpoints: null,
      trainingSummary: null,
      portfolios: [],
      identity: SOLVER_OFF,
      identityFingerprint: fingerprint,
    }) as unknown as V3ArmRunIntegrity
    const plan = planV3Postfreeze({
      plan: {
        ...planInput(),
        runIntegrityByArm: Object.fromEntries(V3_ARMS.map((arm) => [arm, stub(arm)])),
      },
      checkpointsByArm: checkpointSets((arm, round) => hex(`${arm}-r${round}`)),
    })
    // 指纹取自完整性事实，而不是"没声明 ⇒ 当成 V3"
    for (const arm of V3_ARMS) expect(plan.runConfigFingerprintByArm[arm]).toBe(fingerprint)
    expect(plan.errors.some((error) => error.includes("重算身份与打分配置不同源"))).toBe(false)
  })

  it("同 id 被声明为两份不同配置 ⇒ 报错（绝不折叠）", () => {
    const id = behaviorIdOf(LAYERS, PLAN_ONLY_B)
    const identityByArm = { "v3-mental": PLAN_ONLY_B, "v3-tool": null } as Record<string, ReturnType<typeof resolveV4RunConfig>>
    const sets = checkpointSets((arm) => (arm === "v3-mental" || arm === "v3-tool" ? id : hex(`${arm}-x`)))
    const plan = planV3Postfreeze({ plan: planInput(identityByArm), checkpointsByArm: sets })
    expect(plan.ok).toBe(false)
    expect(plan.errors.join("\n")).toContain("同时对应多份运行配置")
    expect(plan.freezeHash).toBeNull()
  })
})

describe("入口②③：H 赛程去重与轨迹复用标记", () => {
  const offId = behaviorIdOf(LAYERS, SOLVER_OFF)
  const onId = behaviorIdOf(LAYERS, PLAN_ONLY_B)

  function twoConfigPlan() {
    const identityByArm = { "v3-mental": SOLVER_OFF, "v3-tool": PLAN_ONLY_B } as Record<string, ReturnType<typeof resolveV4RunConfig>>
    const sets = checkpointSets((arm, round) => {
      if (arm === "v3-mental") return offId
      if (arm === "v3-tool") return onId
      return hex(`${arm}-r${round}`)
    })
    return planV3Postfreeze({ plan: planInput(identityByArm), checkpointsByArm: sets })
  }

  it("H 赛程：两配置各自成行（同树不同配置不合并 portfolio）", () => {
    const plan = twoConfigPlan()
    const behaviors = heldoutBehaviorsOfTargets(plan.scoringTargets)
    expect(behaviors).toHaveLength(plan.behaviorIdsToScore.length)
    const ids = behaviors.map((behavior) => behavior.behaviorId)
    expect(ids).toContain(offId)
    expect(ids).toContain(onId)
    // 每个行为都能落到一个真实 portfolio（端口只认成对事实）
    for (const behavior of behaviors) expect(behavior.portfolio.length).toBeGreaterThan(0)
    // 同 id 的臂内重复被折成一条
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("轨迹：同配置复用标记为 true，跨配置各自独立观测", () => {
    const plan = twoConfigPlan()
    const heldoutByBehaviorId = new Map<string, V3HeldoutScore>(
      plan.behaviorIdsToScore.map((behaviorId) => [behaviorId, {
        behaviorId,
        games: 4,
        wins: 3,
        losses: 1,
        draws: 0,
        calls: 1,
        tokens: 10,
      }]),
    )
    const trajectory = buildV3Trajectory({
      freezeHash: plan.freezeHash!,
      checkpointsByArm: checkpointSets((arm, round) => {
        if (arm === "v3-mental") return offId
        if (arm === "v3-tool") return onId
        return hex(`${arm}-r${round}`)
      }),
      heldoutByBehaviorId,
      scoringBehaviorIdOf: (arm, row) => {
        const target = plan.scoringTargets.find((entry) => entry.arm === arm && entry.round === row.round)
        return target?.behaviorId ?? row.behaviorId
      },
    })
    const rowsOf = (arm: string) => trajectory.rows.filter((row) => row.arm === arm)
    // 每臂第 0 行是新观测、第 1 行复用
    expect(rowsOf("v3-mental").map((row) => row.reusedHeldoutObservation)).toEqual([false, true])
    expect(rowsOf("v3-tool").map((row) => row.reusedHeldoutObservation)).toEqual([false, true])
    // 两次独立观测（不同配置不共享）
    expect(trajectory.uniqueHeldoutObservations.length).toBeGreaterThanOrEqual(2)
    expect(new Set(rowsOf("v3-mental").map((row) => row.behaviorId))).toEqual(new Set([offId]))
    expect(new Set(rowsOf("v3-tool").map((row) => row.behaviorId))).toEqual(new Set([onId]))
  })
})
