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

import { describe, expect, it } from "vitest"
import {
  buildFrozenRerunRows,
  frozenRerunCellKeyOf,
  frozenRerunInputOf,
  frozenRerunOutcomeOf,
  type FrozenRerunBatchSource,
} from "./frozen-rerun-rows.js"
import { validateFrozenPlanRerun } from "./frozen-plan-rerun.js"

const PLAN = { planId: "aaaa11112222", planSha256: "f".repeat(64), model: "deepseek-flash", round: 1 }
const OPPONENT = { model: "qwen3.8-flash", round: 1, planId: "bbbb33334444" }

function summaryOf(rows: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null }>, planId = PLAN.planId) {
  return { planId, gameVersion: "v4.0.0", perGame: rows.map((row, i) => ({ gameDir: `game-000${i + 1}`, ...row })) }
}

function batchOf(overrides: Partial<FrozenRerunBatchSource> = {}): FrozenRerunBatchSource {
  return {
    label: "evidence-batch",
    summary: summaryOf([
      { seed: 175000000, planSide: 0, winner: 0 },
      { seed: 175000000, planSide: 1, winner: 1 },
      { seed: 175000001, planSide: 0, winner: 1 },
      { seed: 175000001, planSide: 1, winner: null },
    ]),
    plan: PLAN,
    opponent: OPPONENT,
    matchup: "d0-vs-d0",
    ...overrides,
  }
}

function poolsOf(evidenceSeeds = [175000000, 175000001], ratingSeeds = [175000010, 175000011]) {
  return { evidencePoolId: "E1", ratingPoolId: "V1", evidenceSeeds, ratingSeeds }
}

describe("frozenRerunOutcomeOf", () => {
  it("平局半分记分，胜负按 plan 视角", () => {
    expect(frozenRerunOutcomeOf(null, 0)).toBe(0.5)
    expect(frozenRerunOutcomeOf(0, 0)).toBe(1)
    expect(frozenRerunOutcomeOf(1, 0)).toBe(0)
    expect(frozenRerunOutcomeOf(1, 1)).toBe(1)
    expect(frozenRerunOutcomeOf(0, 1)).toBe(0)
  })
})

describe("buildFrozenRerunRows", () => {
  it("按 seed 归属分池，行身份取自冻结计划，seat=planSide", () => {
    const build = buildFrozenRerunRows([batchOf()], poolsOf())
    expect(build.errors).toEqual([])
    expect(build.rows).toHaveLength(4)
    expect(build.rows.every((row) => row.pool === "evidence")).toBe(true)
    expect(build.rows[0]).toMatchObject({
      pool: "evidence",
      seed: 175000000,
      planId: PLAN.planId,
      planSha256: PLAN.planSha256,
      planRound: 1,
      outcome: 1,
      cell: { matchup: "d0-vs-d0", planSide: "side0", seat: 0, opponentModel: OPPONENT.model, opponentRound: 1, opponentPlanId: OPPONENT.planId, gameVersion: "v4.0.0" },
    })
    expect(build.stats.evidenceGames).toBe(4)
    expect(build.stats.ratingGames).toBe(0)
    expect(build.stats.evidenceSeeds).toBe(2)
  })

  it("两批（E/V）合起来后矩阵一致，产出可过 validateFrozenPlanRerun", () => {
    const eBatch = batchOf()
    const vBatch = batchOf({
      label: "rating-batch",
      summary: summaryOf([
        { seed: 175000010, planSide: 0, winner: 1 },
        { seed: 175000010, planSide: 1, winner: 0 },
        { seed: 175000011, planSide: 0, winner: 0 },
        { seed: 175000011, planSide: 1, winner: 0 },
      ]),
    })
    const build = buildFrozenRerunRows([eBatch, vBatch], poolsOf())
    expect(build.errors).toEqual([])
    expect(build.stats.evidenceGames).toBe(4)
    expect(build.stats.ratingGames).toBe(4)
    const input = frozenRerunInputOf(build, {
      frozenPlan: { planId: PLAN.planId, planSha256: PLAN.planSha256, model: PLAN.model, round: 1 },
      evidencePoolId: "E1",
      ratingPoolId: "V1",
    })
    const validation = validateFrozenPlanRerun(input)
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)
    expect(validation.matrix.cellCount).toBe(2)
    expect(validation.matrix.totalGames).toBe(8)
  })

  it("summary 声明的 planId 与冻结计划不一致即拒（跨代混入）", () => {
    const build = buildFrozenRerunRows([batchOf({ summary: summaryOf([{ seed: 175000000, planSide: 0, winner: 1 }], "stalePlanId") })], poolsOf())
    expect(build.rows).toEqual([])
    expect(build.errors.join("\n")).toContain("跨代计划混入")
  })

  it("seed 不在任何池 / 属于两池 / 两池清单重叠 都报错", () => {
    const notInPool = buildFrozenRerunRows([batchOf({ summary: summaryOf([{ seed: 999999, planSide: 0, winner: 1 }]) })], poolsOf())
    expect(notInPool.errors.join("\n")).toContain("不在任何池清单中")

    const overlapping = buildFrozenRerunRows([batchOf()], poolsOf([175000000, 175000001], [175000001, 175000011]))
    expect(overlapping.errors.join("\n")).toContain("重叠")

    const bothPools = buildFrozenRerunRows([batchOf()], { evidencePoolId: "E1", ratingPoolId: "V1", evidenceSeeds: [175000000, 175000001], ratingSeeds: [] })
    expect(bothPools.errors.join("\n")).toContain("评级池 V1 的 seed 清单为空")
  })

  it("同池同 seed 同格重复即拒", () => {
    const dup = batchOf({ summary: summaryOf([{ seed: 175000000, planSide: 0, winner: 1 }, { seed: 175000000, planSide: 0, winner: 0 }]) })
    const build = buildFrozenRerunRows([dup], poolsOf())
    expect(build.errors.join("\n")).toContain("重复行")
    expect(build.rows).toHaveLength(1)
  })

  it("不同池同 seed 同格不算重复（各自成行），但两池清单重叠会先被拒", () => {
    const eBatch = batchOf({ summary: summaryOf([{ seed: 175000000, planSide: 0, winner: 1 }]) })
    const vBatch = batchOf({ label: "v", summary: summaryOf([{ seed: 175000000, planSide: 0, winner: 0 }]) })
    const build = buildFrozenRerunRows([eBatch, vBatch], { evidencePoolId: "E1", ratingPoolId: "V1", evidenceSeeds: [175000000, 175000001], ratingSeeds: [175000000, 175000011] })
    expect(build.errors.join("\n")).toContain("重叠")
  })

  it("结构非法/缺 gameVersion/perGame 非数组 都报错且不产出行", () => {
    const noPerGame = buildFrozenRerunRows([batchOf({ summary: { planId: PLAN.planId, gameVersion: "v4.0.0" } })], poolsOf())
    expect(noPerGame.rows).toEqual([])
    expect(noPerGame.errors.join("\n")).toContain("perGame")

    const noVersion = buildFrozenRerunRows([batchOf({ summary: { planId: PLAN.planId, perGame: [] } })], poolsOf())
    expect(noVersion.errors.join("\n")).toContain("gameVersion")

    const badSeed = buildFrozenRerunRows([batchOf({ summary: summaryOf([{ seed: 1.5 as unknown as number, planSide: 0, winner: 1 }]) })], poolsOf())
    expect(badSeed.errors.join("\n")).toContain("seed")
  })

  it("声明了但没跑到的 seed 只警告、不补 0", () => {
    const build = buildFrozenRerunRows([batchOf()], poolsOf([175000000, 175000001, 175000002]))
    expect(build.errors).toEqual([])
    expect(build.warnings.join("\n")).toContain("没跑到")
    expect(build.rows).toHaveLength(4)
  })

  it("空批次清单 / 两池 id 相同 报错", () => {
    expect(buildFrozenRerunRows([], poolsOf()).errors.join("\n")).toContain("至少要给一个批次产物")
    const sameId = buildFrozenRerunRows([batchOf()], { evidencePoolId: "X", ratingPoolId: "X", evidenceSeeds: [175000000], ratingSeeds: [175000010] })
    expect(sameId.errors.join("\n")).toContain("不能相同")
  })

  it("cellKey 对 planSide/seat/对手代次敏感", () => {
    const base = { matchup: "m", planSide: "side0" as const, seat: 0 as const, opponentModel: "q", opponentRound: 1, opponentPlanId: "p", gameVersion: "v4.0.0" }
    expect(frozenRerunCellKeyOf(base)).toBe(frozenRerunCellKeyOf({ ...base }))
    expect(frozenRerunCellKeyOf(base)).not.toBe(frozenRerunCellKeyOf({ ...base, seat: 1 }))
    expect(frozenRerunCellKeyOf(base)).not.toBe(frozenRerunCellKeyOf({ ...base, opponentRound: 2 }))
  })

  it("outcome 汇总：平局计 0.5", () => {
    const build = buildFrozenRerunRows([batchOf()], poolsOf())
    const mean = build.rows.reduce((sum, row) => sum + row.outcome, 0) / build.rows.length
    // rows: 0(W),1(W),1(W),null(0.5) ⇒ plan 视角 0,1,1,0.5 ⇒ 均值 0.625
    expect(mean).toBeCloseTo(0.625, 12)
  })
})
