// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

import { describe, expect, it } from "vitest"

import type { ActionInfoWithModification } from "../../runtime/adapters/internal-types.js"
import {
  actionKeyOf,
  adaptiveLadder,
  choosePointCandidates,
  decideDeepen,
  decidePrune,
  parseAnchorSpec,
  type BranchQScanPointV1,
} from "./branch-q-scan.js"

/** 造一个最小可判的动作对象（只填 actionKeyOf 读的字段） */
function fakeAction(kind: string, defId: number): ActionInfoWithModification {
  switch (kind) {
    case "useSkill":
      return { type: "useSkill", skill: { definition: { id: defId } } } as unknown as ActionInfoWithModification
    case "playCard":
      return { type: "playCard", skill: { caller: { definition: { id: defId } } } } as unknown as ActionInfoWithModification
    case "elementalTuning":
      return { type: "elementalTuning", card: { definition: { id: defId } } } as unknown as ActionInfoWithModification
    case "switchActive":
      return { type: "switchActive", to: { definition: { id: defId } } } as unknown as ActionInfoWithModification
    default:
      return { type: "declareEnd" } as unknown as ActionInfoWithModification
  }
}

describe("actionKeyOf", () => {
  it("按动作类型 + 目标 defId 区分", () => {
    expect(actionKeyOf(fakeAction("useSkill", 1))).toBe("useSkill#1")
    expect(actionKeyOf(fakeAction("playCard", 2))).toBe("playCard#2")
    expect(actionKeyOf(fakeAction("elementalTuning", 3))).toBe("tuning#3")
    expect(actionKeyOf(fakeAction("switchActive", 4))).toBe("switch#4")
    expect(actionKeyOf(fakeAction("declareEnd", 0))).toBe("declareEnd")
    expect(actionKeyOf(undefined)).toBe("none")
  })

  it("同一动作的不同骰子/预算变体折叠为同键（不误判为分歧）", () => {
    // 同 defId 的两个 useSkill 变体（引擎 slate 里按骰子选择分列）
    expect(actionKeyOf(fakeAction("useSkill", 7))).toBe(actionKeyOf(fakeAction("useSkill", 7)))
  })
})

describe("adaptiveLadder", () => {
  it("2 的幂次阶梯", () => {
    expect(adaptiveLadder(16, 128)).toEqual([16, 32, 64, 128])
    expect(adaptiveLadder(16, 64)).toEqual([16, 32, 64])
  })
  it("上限非 2 的幂次 ⇒ 补最后一档；min = max ⇒ 单档", () => {
    expect(adaptiveLadder(16, 40)).toEqual([16, 32, 40])
    expect(adaptiveLadder(32, 32)).toEqual([32])
    expect(adaptiveLadder(16, 20)).toEqual([16, 20])
  })
})

describe("decidePrune（Gate A/B/C）", () => {
  const base = {
    legalCount: 5,
    rankedKeys: ["useSkill#1", "tuning#2"],
    rankedScoreGap: 0.3,
    actualKnown: true,
    actualMismatch: false,
    minLegal: 2,
    requireTop2Divergence: true,
    scoreGapMax: 1.0,
    includeActualMismatch: false,
    requireActual: true,
  }
  it("默认：合法 ≥2 且前 2 动作不同且分数差 ≤ 阈值 ⇒ 测", () => {
    const d = decidePrune(base)
    expect(d.test).toBe(true)
    expect(d.reason).toBe("selected")
    expect(d.top2KeysDiffer).toBe(true)
  })
  it("Gate A′：实际行动不可机械推断 ⇒ actual-unknown（默认跳过，regret 必为 unknown）", () => {
    const d = decidePrune({ ...base, actualKnown: false })
    expect(d.test).toBe(false)
    expect(d.reason).toBe("actual-unknown")
    // --include-actual-unknown 关掉该闸 ⇒ 照测（只要候选 Φ 剖面）
    expect(decidePrune({ ...base, actualKnown: false, requireActual: false }).test).toBe(true)
  })
  it("合法候选不足 ⇒ too-few-legal", () => {
    expect(decidePrune({ ...base, legalCount: 1 }).reason).toBe("too-few-legal")
  })
  it("策略排名不足 2 项 ⇒ policy-rank-missing", () => {
    expect(decidePrune({ ...base, rankedKeys: ["useSkill#1"] }).reason).toBe("policy-rank-missing")
  })
  it("前 2 名同动作 ⇒ top2-same-action（键闸）", () => {
    expect(
      decidePrune({ ...base, rankedKeys: ["useSkill#1", "useSkill#1"] }).reason,
    ).toBe("top2-same-action")
  })
  it("关掉键闸后同动作也测（--no-require-top2-divergence）", () => {
    expect(
      decidePrune({ ...base, rankedKeys: ["useSkill#1", "useSkill#1"], requireTop2Divergence: false }).test,
    ).toBe(true)
  })
  it("分数差超阈值 ⇒ score-gap-too-wide；阈值 off（null）⇒ 不收紧", () => {
    expect(decidePrune({ ...base, rankedScoreGap: 2.5 }).reason).toBe("score-gap-too-wide")
    expect(decidePrune({ ...base, rankedScoreGap: 2.5, scoreGapMax: null }).test).toBe(true)
  })
  it("实际偏离策略首选 ⇒ Gate C 无条件纳入（即使前 2 同动作）", () => {
    const d = decidePrune({
      ...base,
      rankedKeys: ["useSkill#1", "useSkill#1"],
      actualMismatch: true,
      includeActualMismatch: true,
    })
    expect(d.test).toBe(true)
    expect(d.reason).toBe("selected-actual-mismatch")
  })
})

describe("choosePointCandidates", () => {
  const valid = [3, 4, 5, 6, 9, 11, 12, 13, 14]
  it("优先级 = declareEnd → 实际 → 策略排名（game-0001 entry#22 的真实形态）", () => {
    // 实测：策略前 2 = full6/full9（同为 1.700 分并列），实际 = full3，最优 = full14（declareEnd）
    const picked = choosePointCandidates({
      rankedOrder: [6, 9, 11, 3, 4, 5, 12, 13, 14],
      actualActionIndex: 3,
      declareEndIndex: 14,
      validIndices: valid,
      maxCandidates: 4,
    })
    expect(picked).toEqual([3, 6, 9, 14])
  })
  it("上限 4 时挤掉策略#3（保证 declareEnd 与实际都在）", () => {
    const picked = choosePointCandidates({
      rankedOrder: [6, 9, 11, 4, 5],
      actualActionIndex: 4,
      declareEndIndex: 14,
      validIndices: valid,
      maxCandidates: 3,
    })
    expect(picked).toEqual([4, 6, 14])
  })
  it("declareEnd 与实际行动同一项 ⇒ 去重；非法下标被滤掉", () => {
    const picked = choosePointCandidates({
      rankedOrder: [99, 5, 6],
      actualActionIndex: 14,
      declareEndIndex: 14,
      validIndices: valid,
      maxCandidates: 4,
    })
    expect(picked).toEqual([5, 6, 14])
  })
  it("declareEnd 缺省（不在合法集）⇒ 只用实际 + 策略排名", () => {
    const picked = choosePointCandidates({
      rankedOrder: [5, 6],
      actualActionIndex: 4,
      declareEndIndex: null,
      validIndices: valid,
      maxCandidates: 4,
    })
    expect(picked).toEqual([4, 5, 6])
  })
})

describe("decideDeepen（逐点自适应 K 的停止判据）", () => {
  const base = { tau: 0.05, k: 16, kMax: 64 }
  it("判词未定（regret > 0 且 CI 下界 ≤ 0 且半宽 > τ）⇒ 加深", () => {
    const d = decideDeepen({ ...base, regret: 0.1, ci: [-0.05, 0.25] })
    expect(d.deepens).toBe(true)
    expect(d.reason).toBe("deepen")
  })
  it("已显著的 blunder（CI 下界 > 0）⇒ 立刻停（判词已定，不再烧预算）", () => {
    const d = decideDeepen({ ...base, regret: 0.375, ci: [0.125, 0.625] })
    expect(d.deepens).toBe(false)
    expect(d.reason).toBe("verdict-determined")
  })
  it("regret ≤ 0（实际就是最优/更优）⇒ 停", () => {
    expect(decideDeepen({ ...base, regret: 0, ci: [0, 0] }).reason).toBe("regret-nonpositive")
  })
  it("半宽 ≤ τ ⇒ 停（分辨率够了）", () => {
    expect(decideDeepen({ ...base, regret: 0.06, ci: [0.03, 0.09], tau: 0.05 }).reason).toBe("ci-within-tau")
  })
  it("打满 K 上限 ⇒ 停；regret/CI 不可得 ⇒ 停", () => {
    expect(decideDeepen({ ...base, k: 64, regret: 0.1, ci: [-0.05, 0.25] }).reason).toBe("k-max-reached")
    expect(decideDeepen({ ...base, regret: null, ci: null }).reason).toBe("no-regret")
    expect(decideDeepen({ ...base, regret: 0.1, ci: null }).reason).toBe("no-regret")
  })
})

describe("parseAnchorSpec（含等价类）", () => {
  const point = (entry: number, verdict: string | null): BranchQScanPointV1 =>
    ({
      entry_index: entry,
      report: verdict === null ? null : { verdict },
    }) as unknown as BranchQScanPointV1

  it("单值预期 + 等价类预期（ok|best）", () => {
    const points = [point(22, "blunder"), point(48, "best"), point(60, "ok"), point(70, null)]
    const hit = parseAnchorSpec("22:blunder,48:ok|best", points)!
    expect(hit.passed).toBe(true)
    expect(hit.rows.map((r) => r.actual)).toEqual(["blunder", "best"])
    const miss = parseAnchorSpec("22:ok,60:blunder", points)!
    expect(miss.passed).toBe(false)
    expect(miss.rows.map((r) => r.ok)).toEqual([false, false])
  })
  it("未测 / 缺失 entry 分别是 not-tested / missing（都不通过）", () => {
    const points = [point(70, null)]
    const res = parseAnchorSpec("70:blunder,99:blunder", points)!
    expect(res.rows.map((r) => r.actual)).toEqual(["not-tested", "missing"])
    expect(res.passed).toBe(false)
  })
  it("spec 为 null 或全非法项 ⇒ null / 不通过", () => {
    expect(parseAnchorSpec(null, [])).toBeNull()
    const res = parseAnchorSpec("bad,::", [])
    expect(res!.passed).toBe(false)
  })
})
