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
 * frozen-plan-rerun（G2 替代实现）窄测试：同一冻结 plan 的两池身份、矩阵一致、
 * seed 不相交、禁止 paired bootstrap、独立 seed-cluster 区间与分栏文案。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "./seed-pools.js"
import {
  FROZEN_RERUN_CLAIMS,
  FROZEN_RERUN_LABELS,
  assertCrnWithinPool,
  computeFrozenPlanRerun,
  parseFrozenPlanRerunInput,
  validateFrozenPlanRerun,
  validateFrozenRerunAgainstSeedPools,
  type FrozenPlanRerunInput,
  type FrozenRerunCell,
  type FrozenRerunRow,
} from "./frozen-plan-rerun.js"

const PLAN = {
  planId: "plan-r2",
  planSha256: "a".repeat(64),
  model: "model-a",
  round: 2,
}

const CELL_A: FrozenRerunCell = {
  matchup: "A-vs-B",
  planSide: "side0",
  seat: 0,
  opponentModel: "opponent-a",
  opponentRound: 1,
  opponentPlanId: "opp-r1",
  gameVersion: "v6.3.0",
}

const CELL_B: FrozenRerunCell = {
  ...CELL_A,
  seat: 1,
  planSide: "side1",
}

function rowOf(
  pool: "evidence" | "rating",
  seed: number,
  cell: FrozenRerunCell,
  outcome: 0 | 0.5 | 1,
): FrozenRerunRow {
  return {
    pool,
    seed,
    planId: PLAN.planId,
    planSha256: PLAN.planSha256,
    planRound: PLAN.round,
    cell,
    outcome,
  }
}

function inputOf(): FrozenPlanRerunInput {
  return {
    schema: "frozen-plan-rerun/1",
    frozenPlan: PLAN,
    evidencePoolId: "E2",
    ratingPoolId: "V2",
    rows: [
      // E2：每个格 K=2（两个 seed 各一局）
      rowOf("evidence", 2001, CELL_A, 1),
      rowOf("evidence", 2002, CELL_A, 0.5),
      rowOf("evidence", 2001, CELL_B, 1),
      rowOf("evidence", 2002, CELL_B, 1),
      // V2：相同矩阵，全新 seed
      rowOf("rating", 3001, CELL_A, 0.5),
      rowOf("rating", 3002, CELL_A, 0),
      rowOf("rating", 3001, CELL_B, 1),
      rowOf("rating", 3002, CELL_B, 0.5),
    ],
    bootstrap: { replicates: 64, seed: 7, confidence: 0.9 },
  }
}

function seedPoolsConfig(): SeedPoolsV1 {
  const pool = (id: string, role: "evidence" | "rating", round: number, rawSeeds: number[]) => ({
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
      pool("V1", "rating", 1, [2001, 2002]),
      pool("E2", "evidence", 2, [2001, 2002]),
      pool("V2", "rating", 2, [3001, 3002]),
    ],
    rotation: [{ round: 2, evidencePoolId: "E2", ratingPoolId: "V1" }],
  }
}

describe("frozen-plan-rerun/1 解析与矩阵", () => {
  it("两池同矩阵、seed 不相交 ⇒ 通过；报告分栏且不称过拟合", () => {
    const parsed = parseFrozenPlanRerunInput(JSON.parse(JSON.stringify(inputOf())) as unknown)
    expect(parsed.errors).toEqual([])
    const validation = validateFrozenPlanRerun(parsed.input!)
    expect(validation.errors).toEqual([])
    expect(validation.matrix.cellCount).toBe(2)
    expect(validation.evidenceSeeds).toEqual([2001, 2002])
    expect(validation.ratingSeeds).toEqual([3001, 3002])

    const report = computeFrozenPlanRerun(inputOf(), { generatedAt: "2026-11-04T00:00:00.000Z" })
    expect(report.inEvidence.label).toBe(FROZEN_RERUN_LABELS.inEvidence)
    expect(report.outOfSample.label).toBe(FROZEN_RERUN_LABELS.outOfSample)
    expect(report.inEvidence.label).toContain("证据内")
    expect(report.outOfSample.label).toContain("样本外")
    expect(report.difference.label).toContain("非 paired")
    expect(report.resampling.paired).toBe(false)
    expect(report.resampling.independentPools).toBe(true)
    expect(report.resampling.unit).toBe("seed-cluster")
    expect(report.claims.overfitting).toBe("not-established")
    expect(report.claims.note).toContain("不直接等于过拟合")
    expect(report.seedDisjoint).toBe(true)
    // 点估计 = 两池均值差（plan 视角）
    expect(report.difference.estimate).toBeCloseTo(report.inEvidence.mean - report.outOfSample.mean, 12)
    expect(report.difference.ci.low).toBeLessThanOrEqual(report.difference.ci.high)
  })

  it("同参数两次计算确定性一致（bootstrap 有固定 seed）", () => {
    const a = computeFrozenPlanRerun(inputOf(), { generatedAt: "2026-11-04T00:00:00.000Z" })
    const b = computeFrozenPlanRerun(inputOf(), { generatedAt: "2026-11-04T00:00:00.000Z" })
    expect(a).toEqual(b)
  })

  it("两池 seed 数可以不同（独立重采样不要求逐 seed 配对）", () => {
    const input = inputOf()
    input.rows = [
      // E：3 个 seed 分布在 2 个格；V：4 个 seed 分布在同样的 2 个格。
      rowOf("evidence", 2001, CELL_A, 1),
      rowOf("evidence", 2002, CELL_A, 0.5),
      rowOf("evidence", 2002, CELL_B, 1),
      rowOf("evidence", 2003, CELL_B, 1),
      rowOf("rating", 3001, CELL_A, 0.5),
      rowOf("rating", 3002, CELL_A, 0),
      rowOf("rating", 3003, CELL_B, 1),
      rowOf("rating", 3004, CELL_B, 0.5),
    ]
    const validation = validateFrozenPlanRerun(input)
    expect(validation.errors).toEqual([])
    const report = computeFrozenPlanRerun(input, { generatedAt: "2026-11-04T00:00:00.000Z" })
    expect(report.inEvidence.seedCount).toBe(3)
    expect(report.outOfSample.seedCount).toBe(4)
    expect(report.resampling.paired).toBe(false)
  })

  it("矩阵缺格 / 局数不等 ⇒ 报错（两池必须完全相同的矩阵）", () => {
    const missing = inputOf()
    missing.rows = missing.rows.filter((row) => !(row.pool === "rating" && row.cell === CELL_B))
    expect(validateFrozenPlanRerun(missing).errors.join("\n")).toMatch(/矩阵不一致.*评级池没有/)

    const countMismatch = inputOf()
    countMismatch.rows = countMismatch.rows.filter(
      (row) => !(row.pool === "rating" && row.seed === 3002 && row.cell === CELL_A),
    )
    expect(validateFrozenPlanRerun(countMismatch).errors.join("\n")).toMatch(/两池局数不等/)
  })

  it("对手代次/游戏版本不同 ⇒ 矩阵不一致（不能被当成同一格）", () => {
    const differentOpponent = inputOf()
    differentOpponent.rows = differentOpponent.rows.map((row) => (
      row.pool === "rating" && row.cell === CELL_A
        ? { ...row, cell: { ...row.cell, opponentRound: 2 } }
        : row
    ))
    expect(validateFrozenPlanRerun(differentOpponent).errors.join("\n")).toMatch(/矩阵不一致/)
    const differentVersion = inputOf()
    differentVersion.rows = differentVersion.rows.map((row) => (
      row.pool === "rating"
        ? { ...row, cell: { ...row.cell, gameVersion: "v6.4.0" } }
        : row
    ))
    expect(validateFrozenPlanRerun(differentVersion).errors.join("\n")).toMatch(/矩阵不一致/)
  })
})

describe("同一冻结 plan、禁止跨代混合与 paired", () => {
  it("planId / planSha256 / planRound 任一不一致 ⇒ 报错", () => {
    const wrongId = inputOf()
    wrongId.rows = wrongId.rows.map((row, index) => (index === 0 ? { ...row, planId: "other-plan" } : row))
    expect(validateFrozenPlanRerun(wrongId).errors.join("\n")).toMatch(/禁止跨代 plan 混合/)

    const wrongSha = inputOf()
    wrongSha.rows = wrongSha.rows.map((row, index) => (index === 0 ? { ...row, planSha256: "b".repeat(64) } : row))
    expect(validateFrozenPlanRerun(wrongSha).errors.join("\n")).toMatch(/计划文件不一致/)

    const wrongRound = inputOf()
    wrongRound.rows = wrongRound.rows.map((row, index) => (index === 0 ? { ...row, planRound: 1 } : row))
    expect(validateFrozenPlanRerun(wrongRound).errors.join("\n")).toMatch(/禁止跨代 plan 混合/)
  })

  it("两池 seed 重叠 ⇒ 报错（不能声称样本外，也不能做独立重采样）", () => {
    const overlap = inputOf()
    overlap.rows = overlap.rows.map((row) => (row.pool === "rating" && row.seed === 3001
      ? { ...row, seed: 2001 }
      : row))
    expect(validateFrozenPlanRerun(overlap).errors.join("\n")).toMatch(/两池 seed 必须不相交/)
  })

  it("输入含 paired 字段 ⇒ 解析直接拒绝", () => {
    const paired = JSON.parse(JSON.stringify(inputOf())) as Record<string, unknown>
    ;(paired.rows as Record<string, unknown>[])[0]!.pairSeed = 2001
    const parsed = parseFrozenPlanRerunInput(paired)
    expect(parsed.input).toBeNull()
    expect(parsed.errors.join("\n")).toMatch(/禁止的 paired 字段/)

    const pairedBootstrap = JSON.parse(JSON.stringify(inputOf())) as Record<string, unknown>
    ;(pairedBootstrap.bootstrap as Record<string, unknown>).paired = true
    const parsedBootstrap = parseFrozenPlanRerunInput(pairedBootstrap)
    expect(parsedBootstrap.input).toBeNull()
    expect(parsedBootstrap.errors.join("\n")).toMatch(/bootstrap 含禁止的 paired 字段/)
  })

  it("CRN 只允许同一池内跨 plan", () => {
    expect(() => assertCrnWithinPool("E2", "E2")).not.toThrow()
    expect(() => assertCrnWithinPool("E2", "V2")).toThrow(/CRN 作用域违规/)
  })
})

describe("与 seed-pools 对账", () => {
  it("E_r / V_r 角色、代次与逐行 seed 归属都对账", () => {
    expect(validateFrozenRerunAgainstSeedPools(inputOf(), seedPoolsConfig())).toEqual([])
    const outside = inputOf()
    outside.rows = outside.rows.map((row) => (row.pool === "evidence" && row.seed === 2001
      ? { ...row, seed: 9999 }
      : row))
    expect(validateFrozenRerunAgainstSeedPools(outside, seedPoolsConfig()).join("\n")).toMatch(
      /9999 不在证据池 E2/,
    )
  })

  it("报告常量与分栏文案不被改名（防止把差值直接叫过拟合）", () => {
    expect(FROZEN_RERUN_CLAIMS.overfitting).toBe("not-established")
    expect(FROZEN_RERUN_CLAIMS.note).not.toMatch(/^过拟合/)
    expect(Object.keys(FROZEN_RERUN_LABELS).sort()).toEqual(["difference", "inEvidence", "outOfSample"])
  })
})
