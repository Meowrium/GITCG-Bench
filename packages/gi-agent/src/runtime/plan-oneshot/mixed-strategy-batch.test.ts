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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * mixed-strategy-batch 单测（B7-b 批次接线）：配置校验、逐局定臂、summary/trace 字段、
 * 漂移（既有 mismatch 语义）、以及注入式编排的端到端（假 loadPlan / 假 runBatch，不跑引擎）。
 */

import { describe, expect, it } from "vitest"
import { mixedStrategyIdOf, type MixedStrategyV1 } from "./mixed-strategy.js"
import {
  MIXED_BATCH_GUARDS,
  mixedBatchAssignmentsOf,
  mixedBatchSummaryOf,
  mixedBatchTraceBlockOf,
  mixedBatchTraceBlockOfFields,
  mixedBatchTraceDriftOf,
  mixedBatchTraceFieldsOf,
  runMixedBatchOrchestration,
  withMixedBatchTraceBlock,
  validateMixedBatchConfig,
  verifyMixedBatchDriftOf,
  verifyMixedBatchReportDriftOf,
  type MixedBatchSlot,
} from "./mixed-strategy-batch.js"

function strategyOf(arms: Array<[string, number]>, label = "pool-a"): MixedStrategyV1 {
  return { version: 1, label, arms: arms.map(([planId, weight]) => ({ planId, weight })) }
}

function slotsOf(count: number, seedBase = 1000): MixedBatchSlot[] {
  return Array.from({ length: count }, (_, index) => ({
    index,
    seed: seedBase + index,
    planSide: (index % 2 === 1 ? 1 : 0) as 0 | 1,
  }))
}

const THREE = strategyOf([["p-aaa", 0.5], ["p-bbb", 0.3], ["p-ccc", 0.2]])
const PLAN_FILES = { "p-aaa": "plans/aaa.json", "p-bbb": "plans/bbb.json", "p-ccc": "plans/ccc.json" }

describe("validateMixedBatchConfig", () => {
  it("合法配置 ⇒ spec；未知键 / 版本错 / 权重错 / 缺臂文件都是 error", () => {
    const ok = validateMixedBatchConfig({ strategy: THREE, planFiles: PLAN_FILES })
    expect(ok.errors).toEqual([])
    expect(ok.spec?.strategy.label).toBe("pool-a")
    expect(validateMixedBatchConfig(undefined).errors[0]).toContain("缺失")
    expect(validateMixedBatchConfig({ strategy: THREE, planFiles: PLAN_FILES, fileName: "x" }).errors[0]).toContain("不是已知键")
    expect(validateMixedBatchConfig({ strategy: { ...THREE, version: 2 }, planFiles: PLAN_FILES }).errors.some((e) => e.includes("version"))).toBe(true)
    const badWeights = strategyOf([["p-aaa", 0.9], ["p-bbb", 0.9]])
    expect(validateMixedBatchConfig({ strategy: badWeights, planFiles: PLAN_FILES }).errors.length).toBeGreaterThan(0)
    const missingArm = validateMixedBatchConfig({ strategy: THREE, planFiles: { "p-aaa": "a.json" } })
    expect(missingArm.errors.filter((e) => e.includes("缺臂")).length).toBe(2)
    expect(missingArm.spec).toBeNull()
  })

  it("多余的 planFiles 条目只警告，不阻断", () => {
    const validation = validateMixedBatchConfig({ strategy: THREE, planFiles: { ...PLAN_FILES, "p-zzz": "z.json" } })
    expect(validation.errors).toEqual([])
    expect(validation.warnings.some((w) => w.includes("p-zzz"))).toBe(true)
  })
})

describe("mixedBatchAssignmentsOf（逐局定臂）", () => {
  it("输出长度 = 局数（不做叉乘展开），字段逐局对得上", () => {
    const slots = slotsOf(40)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    expect(assignments).toHaveLength(slots.length)
    expect(assignments.map((a) => a.gameIndex)).toEqual(slots.map((s) => s.index))
    expect(assignments.map((a) => a.rawSeed)).toEqual(slots.map((s) => s.seed))
    for (const assignment of assignments) {
      expect(["p-aaa", "p-bbb", "p-ccc"]).toContain(assignment.planId)
      expect(assignment.attributionKey).toBe(assignment.strategyId + "#" + String(assignment.gameIndex) + "#" + String(assignment.rawSeed))
      expect(assignment.u).toBeGreaterThanOrEqual(0)
      expect(assignment.u).toBeLessThan(1)
    }
    expect(new Set(assignments.map((a) => a.attributionKey)).size).toBe(assignments.length)
  })

  it("确定性：同输入同输出；分布与权重相符（±6σ）", () => {
    const slots = slotsOf(600)
    const first = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    const second = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    expect(first).toEqual(second)
    for (const arm of THREE.arms) {
      const observed = first.filter((assignment) => assignment.planId === arm.planId).length
      const expected = arm.weight * slots.length
      const sigma = Math.sqrt(slots.length * arm.weight * (1 - arm.weight))
      expect(Math.abs(observed - expected)).toBeLessThan(6 * sigma)
    }
    const shifted = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 2000, slots })
    expect(shifted.map((a) => a.planId)).not.toEqual(first.map((a) => a.planId))
  })
})

describe("summary / trace 字段", () => {
  it("trace 字段含 mixedStrategyId / 版本 / 实际 arm / gameIndex / 归因键", () => {
    const slots = slotsOf(6)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    const fields = mixedBatchTraceFieldsOf(assignments[2]!, THREE)
    expect(fields.mixedStrategyId).toBe(mixedStrategyIdOf(THREE))
    expect(fields.strategyVersion).toBe(1)
    expect(fields.armPlanId).toBe(assignments[2]!.planId)
    expect(fields.gameIndex).toBe(2)
    expect(fields.attributionKey).toBe(assignments[2]!.attributionKey)
  })

  it("summary 各臂分桶且 games 之和 = 局数；不给跨臂合并胜率", () => {
    const slots = slotsOf(60)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    const report = mixedBatchSummaryOf({ strategy: THREE, assignments, planFiles: PLAN_FILES })
    expect(report.arms.reduce((sum, arm) => sum + arm.games, 0)).toBe(slots.length)
    expect(report.perGame).toHaveLength(slots.length)
    expect(report.mixedStrategyId).toBe(mixedStrategyIdOf(THREE))
    expect(report.notes.join(" ")).toContain("不给跨臂合并胜率")
    expect(report.notes.join(" ")).toContain("不展开未观察臂")
  })
})

describe("漂移检测（复用既有 mismatch 语义）", () => {
  it("记录臂与重算臂一致 ⇒ ok；不一致 ⇒ 逐局 mismatch", () => {
    const slots = slotsOf(20)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    const recorded = assignments.map((a) => ({ gameIndex: a.gameIndex, rawSeed: a.rawSeed, recordedPlanId: a.planId }))
    expect(verifyMixedBatchDriftOf({ strategy: THREE, seedBase: 1000, recorded }).ok).toBe(true)
    // 篡改必须选一个与重算期望不同的臂（否则本来就命中，不构成漂移）
    const expectedFirst = assignments[0]!.planId
    const wrongArm = ["p-aaa", "p-bbb", "p-ccc"].find((planId) => planId !== expectedFirst)!
    const tampered = recorded.map((row, index) => (index === 0 ? { ...row, recordedPlanId: wrongArm } : row))
    const drifted = verifyMixedBatchDriftOf({ strategy: THREE, seedBase: 1000, recorded: tampered })
    expect(drifted.ok).toBe(false)
    expect(drifted.mismatches).toHaveLength(1)
    expect(drifted.mismatches[0]!.recordedPlanId).toBe(wrongArm)
    expect(drifted.mismatches[0]!.expectedPlanId).toBe(expectedFirst)
  })

  it("从已保存 report 反查：策略/权重改动或种子口径改动 ⇒ 漂移", () => {
    const slots = slotsOf(30)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    const report = mixedBatchSummaryOf({ strategy: THREE, assignments, planFiles: PLAN_FILES })
    expect(verifyMixedBatchReportDriftOf({ report, strategy: THREE, seedBase: 1000 }).ok).toBe(true)
    const reweighted = strategyOf([["p-aaa", 0.2], ["p-bbb", 0.3], ["p-ccc", 0.5]])
    expect(verifyMixedBatchReportDriftOf({ report, strategy: reweighted, seedBase: 1000 }).ok).toBe(false)
    expect(verifyMixedBatchReportDriftOf({ report, strategy: THREE, seedBase: 9999 }).ok).toBe(false)
  })
})

describe("runMixedBatchOrchestration（注入式端到端，不跑引擎）", () => {
  const config = { strategy: THREE, planFiles: PLAN_FILES }
  const loadPlanOf = (actual: Record<string, string>) => (path: string) => {
    const planId = Object.keys(PLAN_FILES).find((key) => PLAN_FILES[key as keyof typeof PLAN_FILES] === path)!
    return { plan: { file: path }, planId: actual[planId] ?? planId }
  }

  it("正常路径：只跑分到局的臂，逐臂 seeds 与定臂一致，report 落齐字段", async () => {
    const slots = slotsOf(24)
    const calls: Array<{ planId: string; seeds: number[]; games: number }> = []
    const result = await runMixedBatchOrchestration({
      config,
      slots,
      seedBase: 1000,
      loadPlan: loadPlanOf({}),
      runBatch: async (batch) => {
        calls.push({ planId: batch.planId, seeds: batch.seeds, games: batch.slots.length })
        expect(batch.plan).toBeDefined()
        return { wins: 0, losses: 0, games: batch.slots.length }
      },
    })
    expect(result.ok).toBe(true)
    expect(result.loadMismatches).toEqual([])
    expect(result.report?.perGame).toHaveLength(slots.length)
    const assignments = mixedBatchAssignmentsOf({ strategy: THREE, seedBase: 1000, slots })
    for (const call of calls) {
      const expected = assignments.filter((a) => a.planId === call.planId).map((a) => a.rawSeed)
      expect(call.seeds).toEqual(expected)
      expect(call.games).toBe(expected.length)
    }
    expect(calls.reduce((sum, call) => sum + call.games, 0)).toBe(slots.length)
    expect(result.armRuns.length).toBe(calls.length)
  })

  it("臂计划文件漂移 ⇒ fail-fast，一局都不跑；--allow-opponent-mismatch 才继续", async () => {
    let ran = 0
    const drifted = await runMixedBatchOrchestration({
      config,
      slots: slotsOf(8),
      seedBase: 1000,
      loadPlan: loadPlanOf({ "p-bbb": "p-bbb-v2" }),
      runBatch: async () => {
        ran += 1
        return {}
      },
    })
    expect(drifted.ok).toBe(false)
    expect(ran).toBe(0)
    expect(drifted.loadMismatches).toHaveLength(1)
    expect(drifted.loadMismatches[0]!.actualPlanId).toBe("p-bbb-v2")
    expect(drifted.errors.join(" ")).toContain("配置漂移")

    const allowed = await runMixedBatchOrchestration({
      config,
      slots: slotsOf(8),
      seedBase: 1000,
      loadPlan: loadPlanOf({ "p-bbb": "p-bbb-v2" }),
      runBatch: async () => {
        ran += 1
        return {}
      },
      allowOpponentMismatch: true,
    })
    expect(allowed.ok).toBe(true)
    expect(ran).toBeGreaterThan(0)
    expect(allowed.warnings.join(" ")).toContain("allow-opponent-mismatch")
  })

  it("配置非法 ⇒ 直接返回错误，不读臂文件、不跑对局", async () => {
    let ran = 0
    const result = await runMixedBatchOrchestration({
      config: { strategy: THREE },
      slots: slotsOf(4),
      seedBase: 1000,
      loadPlan: () => {
        throw new Error("不该被调用")
      },
      runBatch: async () => {
        ran += 1
        return {}
      },
    })
    expect(result.ok).toBe(false)
    expect(ran).toBe(0)
    expect(result.errors.join(" ")).toContain("planFiles")
  })
})

describe("MIXED_BATCH_GUARDS", () => {
  it("护栏覆盖：不展开未观察臂 / 不合并胜率 / 不求解 / 不接 NN", () => {
    const text = MIXED_BATCH_GUARDS.join(" ")
    expect(MIXED_BATCH_GUARDS.length).toBeGreaterThanOrEqual(6)
    expect(text).toContain("不展开未观察臂")
    expect(text).toContain("跨臂合并胜率")
    expect(text).toContain("PSRO")
    expect(text).toContain("NN")
  })
})

// ── 逐局 trace 归因（t39 收尾）：不只看 summary/perGame ──────────────────
describe("逐局 trace 归因块（mixedStrategy 键写进每局 plan_trace.json）", () => {
  const STRATEGY = strategyOf([["a", 0.5], ["b", 0.5]])
  const assignments = mixedBatchAssignmentsOf({ slots: slotsOf(4), strategy: STRATEGY, seedBase: 1000 })

  it("block 与 perGame 行同值：id/版本/label/臂下标/实际 armPlanId/gameIndex/rawSeed/planSide/归因键", () => {
    const fields = mixedBatchTraceFieldsOf(assignments[0]!, STRATEGY)
    const block = mixedBatchTraceBlockOfFields(fields)
    expect(block).toEqual(mixedBatchTraceBlockOf(assignments[0]!, STRATEGY))
    expect(block.mixedStrategyId).toBe(mixedStrategyIdOf(STRATEGY))
    expect(block.strategyVersion).toBe(1)
    expect(block.strategyLabel).toBe("pool-a")
    expect(block.armPlanId).toBe(assignments[0]!.planId)
    expect(block.armIndex).toBe(assignments[0]!.armIndex)
    expect(block.gameIndex).toBe(assignments[0]!.gameIndex)
    expect(block.rawSeed).toBe(assignments[0]!.rawSeed)
    expect(block.planSide).toBe(assignments[0]!.planSide)
    expect(block.attributionKey).toBe(assignments[0]!.attributionKey)
  })

  it("写入返回新对象、不改入参；同一 block 重复写幂等", () => {
    // 显式标注可选键，否则字面量类型不带宽字段、跨函数返回值也推不出 mixedStrategy
    const trace: { planId: string; seed: number; mixedStrategy?: ReturnType<typeof mixedBatchTraceBlockOf> } = {
      planId: assignments[0]!.planId,
      seed: assignments[0]!.rawSeed,
    }
    const block = mixedBatchTraceBlockOf(assignments[0]!, STRATEGY)
    const once = withMixedBatchTraceBlock(trace, block)
    expect(trace).not.toHaveProperty("mixedStrategy")
    expect(once.mixedStrategy).toEqual(block)
    expect(withMixedBatchTraceBlock(once, block).mixedStrategy).toEqual(block)
  })

  it("错配即抛：armPlanId≠本局 planId、rawSeed≠本局 seed、已带另一份归因", () => {
    const block = mixedBatchTraceBlockOf(assignments[0]!, STRATEGY)
    const good = { planId: block.armPlanId, seed: block.rawSeed }
    expect(() => withMixedBatchTraceBlock({ ...good, planId: "other-plan" }, block)).toThrow(/armPlanId/)
    expect(() => withMixedBatchTraceBlock({ ...good, seed: block.rawSeed + 1 }, block)).toThrow(/rawSeed/)
    const other = { ...block, attributionKey: "deadbeef#9#9" }
    expect(() => withMixedBatchTraceBlock({ ...good, mixedStrategy: other }, block)).toThrow(/另一份归因/)
  })

  it("trace 归因漂移：缺块 / 一致 / 不一致 三种判定", () => {
    const block = mixedBatchTraceBlockOf(assignments[1]!, STRATEGY)
    expect(mixedBatchTraceDriftOf({}, block)).toMatchObject({ match: false, reason: "missing", recordedKey: null })
    expect(mixedBatchTraceDriftOf({ mixedStrategy: block }, block)).toMatchObject({ match: true, reason: null, recordedKey: block.attributionKey })
    const stale = { ...block, attributionKey: "deadbeef#0#0" }
    expect(mixedBatchTraceDriftOf({ mixedStrategy: stale }, block)).toMatchObject({ match: false, reason: "mismatch" })
  })

  it("未观察臂零记录：定臂输出长度 = 局数，且只覆盖实际分到的臂", () => {
    // 4 局 × 两臂：perGame 行数 = 4（不是 8）；每条臂的记录数之和也 = 4
    expect(assignments).toHaveLength(4)
    const perArm = new Map<string, number>()
    for (const assignment of assignments) perArm.set(assignment.planId, (perArm.get(assignment.planId) ?? 0) + 1)
    expect([...perArm.values()].reduce((a, b) => a + b, 0)).toBe(4)
  })
})
