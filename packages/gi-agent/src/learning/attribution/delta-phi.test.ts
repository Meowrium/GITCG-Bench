// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { describe, expect, it } from "vitest"
import {
  buildDeltaPhiRecords,
  buildGameReport,
  checkTelescoping,
  classifySubject,
  crossesRoundBoundary,
  diffCi95,
  isNaRecord,
  isOpeningPhase,
  segmentOf,
  type TrajectoryPhiPoint,
} from "./delta-phi.js"
import type { PotentialEstimateV1 } from "./types.js"

function fakePhi(winRate: number, ciHalf = 0.05): PotentialEstimateV1 {
  return {
    schema_version: "potential.v1",
    state_ref: "game#0",
    perspective: 0,
    ref_policy: "baseline-policy",
    rollouts: 32,
    paired_seed_set: "test-set",
    win_rate: winRate,
    ci95: [winRate - ciHalf, winRate + ciHalf],
    wins: Math.round(winRate * 32),
    losses: Math.round((1 - winRate) * 32),
    draws: 0,
  }
}

function point(
  entryIndex: number,
  turn: 0 | 1 | null,
  phi: number,
  round = 1,
  phase: string | null = "action",
): TrajectoryPhiPoint {
  return {
    entryIndex,
    round,
    currentTurn: turn,
    phase,
    actionType: "useSkill",
    actionDefinitionId: 12345,
    phi: fakePhi(phi),
  }
}

describe("classifySubject", () => {
  it("视角方行动 = self，对方 = opponent（round 不变）", () => {
    const base = { perspective: 0 as const, fromRound: 1, toRound: 1, fromPhase: "action" }
    expect(classifySubject({ ...base, fromTurn: 0 })).toBe("self")
    expect(classifySubject({ ...base, fromTurn: 1 })).toBe("opponent")
  })

  it("round 变化 ⇒ environment（骰子/抽牌/回合结算不再折进相邻行动）", () => {
    expect(
      classifySubject({ fromTurn: 0, perspective: 0, fromRound: 1, toRound: 2, fromPhase: "action" }),
    ).toBe("environment")
    // 跨 round 优先于行动方：同样 from 点是对方行动，仍归 environment
    expect(
      classifySubject({ fromTurn: 1, perspective: 0, fromRound: 2, toRound: 1, fromPhase: "action" }),
    ).toBe("environment")
    expect(crossesRoundBoundary(3, 3)).toBe(false)
    expect(crossesRoundBoundary(3, 4)).toBe(true)
  })

  it("非决策点 / 开局相位 ⇒ environment", () => {
    const base = { perspective: 0 as const, fromRound: 1, toRound: 1 }
    expect(classifySubject({ ...base, fromTurn: null, fromPhase: "action" })).toBe("environment")
    expect(classifySubject({ ...base, fromTurn: 0, fromPhase: "initHands" })).toBe("environment")
    expect(classifySubject({ ...base, fromTurn: 0, fromPhase: "roll" })).toBe("environment")
    expect(classifySubject({ ...base, fromTurn: 0, fromPhase: undefined })).toBe("self")
  })

  it("开局相位判据与段标注", () => {
    expect(isOpeningPhase("initHands")).toBe(true)
    expect(isOpeningPhase("initActives")).toBe(true)
    expect(isOpeningPhase("roll")).toBe(true)
    expect(isOpeningPhase("action")).toBe(false)
    expect(isOpeningPhase("end")).toBe(false)
    expect(isOpeningPhase(null)).toBe(false)
    expect(segmentOf("roll")).toBe("opening")
    expect(segmentOf("action")).toBe("battle")
    expect(segmentOf(undefined)).toBe("battle")
  })
})

describe("diffCi95 / isNaRecord", () => {
  it("CI 为 root-sum-square 合成", () => {
    const ci = diffCi95(fakePhi(0.5, 0.03), fakePhi(0.7, 0.04))
    const half = Math.sqrt(0.03 ** 2 + 0.04 ** 2)
    expect(ci[0]).toBeCloseTo(0.2 - half, 6)
    expect(ci[1]).toBeCloseTo(0.2 + half, 6)
  })
  it("CI 跨 0 ⇒ n/a", () => {
    expect(isNaRecord([-0.1, 0.2])).toBe(true)
    expect(isNaRecord([0.05, 0.3])).toBe(false)
  })
})

describe("buildDeltaPhiRecords + telescoping", () => {
  it("无噪声时 ΣΔΦ 精确闭合到终局 − Φ(s₀)", () => {
    const points = [
      point(0, 0, 0.5, 1),
      point(1, 0, 0.62, 1),
      point(2, 1, 0.55, 1),
      point(3, 0, 1.0, 1),
    ]
    const records = buildDeltaPhiRecords({ gameId: "g", perspective: 0, points })
    expect(records).toHaveLength(3)
    // 记录归属取 from 点的 currentTurn：turn=[0,0,1,0] ⇒ [self, self, opponent]
    expect(records.map((r) => r.subject)).toEqual(["self", "self", "opponent"])
    // round 不变 ⇒ 全部 battle 段、to_round === round
    expect(records.map((r) => r.segment)).toEqual(["battle", "battle", "battle"])
    expect(records.map((r) => r.to_round)).toEqual([1, 1, 1])
    // CI 半宽 0.05*sqrt(2)≈0.07，ΔΦ 0.12/0.07/0.45 中第二个跨 0 判 n/a
    const t = checkTelescoping({ records, phiInitial: fakePhi(0.5), finalOutcome: 1 })
    expect(t.telescopingTarget).toBeCloseTo(0.5, 6)
    // 无噪声场景下关掉 n/a 判定再验证闭合
    const allAttributed = records.map((r) => ({ ...r, is_na: false }))
    const t2 = checkTelescoping({ records: allAttributed, phiInitial: fakePhi(0.5), finalOutcome: 1 })
    expect(t2.deltaPhiSum).toBeCloseTo(0.5, 6)
    expect(t2.telescopingGap).toBeCloseTo(0, 6)
  })

  it("round 边界区间 ⇒ environment 且标注 to_round", () => {
    // 1 回合末行动 → 2 回合首个行动：区间含 end + roll + 抽牌
    const records = buildDeltaPhiRecords({
      gameId: "g",
      perspective: 0,
      points: [point(0, 0, 0.4, 1), point(1, 0, 0.7, 2)],
    })
    expect(records[0]!.subject).toBe("environment")
    expect(records[0]!.round).toBe(1)
    expect(records[0]!.to_round).toBe(2)
    expect(records[0]!.segment).toBe("battle")
  })

  it("开局段点（initHands/initActives/roll）⇒ environment + segment=opening", () => {
    // 开局前缀 + 首个 action 决策点（W2.2 口径）
    const points = [
      point(0, 0, 0.5, 0, "initHands"),
      point(2, 0, 0.5, 0, "initActives"),
      point(3, 0, 0.52, 1, "roll"),
      point(4, 0, 0.6, 1, "action"),
      point(6, 1, 0.45, 1, "action"),
    ]
    const records = buildDeltaPhiRecords({ gameId: "g", perspective: 0, points })
    expect(records.map((r) => r.subject)).toEqual([
      "environment", // 换牌段（initHands 相位）
      "environment", // initActives→roll（同时跨 round 0→1）
      "environment", // 首轮掷骰段（roll 相位）
      "self", // 首个行动步
    ])
    expect(records.map((r) => r.segment)).toEqual(["opening", "opening", "opening", "battle"])
    expect(records.map((r) => r.to_round)).toEqual([0, 1, 1, 1])
  })
})

describe("buildGameReport", () => {
  it("汇总字段齐全", () => {
    const report = buildGameReport({
      gameId: "g",
      perspective: 0,
      refPolicy: "baseline-policy",
      pairedSeedSet: "s",
      rolloutsPerState: 8,
      phiInitial: fakePhi(0.4),
      finalOutcome: 1,
      points: [point(0, 0, 0.4), point(1, 0, 0.9)],
      eventAttribution: null,
      warnings: ["w1"],
    })
    expect(report.schema_version).toBe("game_attr.v1")
    expect(report.records).toHaveLength(1)
    expect(report.warnings).toEqual(["w1"])
  })
})
