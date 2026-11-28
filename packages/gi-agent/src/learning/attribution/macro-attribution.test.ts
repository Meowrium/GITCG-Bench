// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L2 宏行动层纯函数单测：声明折叠（贪心子序列对齐）+ 截断 Shapley（含效率公理）。
 */

import { describe, expect, it } from "vitest"

import {
  defIdOfIdentity,
  foldMacroToTrace,
  matchMacroSteps,
  permutationOf,
  subsetKey,
  traceDecisionsOf,
  truncatedShapleyFromValues,
  truncatedShapleyPlan,
  truncatedShapleyWithValueFn,
  type DeclaredMacroInput,
  type TraceDecision,
} from "./macro-attribution.js"

const trace: TraceDecision[] = [
  { entry_index: 4, identity: "useSkill#13062", def_id: 13062 },
  { entry_index: 9, identity: "tune#330002", def_id: 330002 },
  { entry_index: 18, identity: "playCard#331301", def_id: 331301 },
  { entry_index: 19, identity: "playCard#331301", def_id: 331301 },
  { entry_index: 20, identity: "switch#1403", def_id: 1403 },
  { entry_index: 21, identity: "playCard#330002", def_id: 330002 },
]

describe("defIdOfIdentity / traceDecisionsOf", () => {
  it("解析尾号 defId", () => {
    expect(defIdOfIdentity("useSkill#13062")).toBe(13062)
    expect(defIdOfIdentity("declareEnd")).toBeNull()
    expect(defIdOfIdentity(null)).toBeNull()
  })

  it("从切片步骤构造轨迹观测（defId 优先，identity 兜底）", () => {
    const decisions = traceDecisionsOf([
      { entry_index: 1, identity: "useSkill#1", skill_definition_id: 999 },
      { entry_index: 2, identity: "declareEnd", card_definition_id: null },
    ])
    expect(decisions[0]!.def_id).toBe(999)
    expect(decisions[1]!.def_id).toBeNull()
  })
})

describe("matchMacroSteps（foldMacroToTrace 的单一判据来源）", () => {
  const combo: DeclaredMacroInput = {
    macro_id: "m1",
    label: "挂火→调和→AOE",
    declared_by: "comboLine",
    steps: [
      { def_id: 13062, identity: null, text: "元素战技挂火" },
      { def_id: 331301, identity: null, text: "调和骰子" },
      { def_id: 1403, identity: null, text: "换人" },
    ],
  }

  it("返回与声明等长的命中落点（未命中为 null），与 foldMacroToTrace 的跨度一致", () => {
    const matches = matchMacroSteps(combo, trace)
    expect(matches.map((m) => m?.entry_index ?? null)).toEqual([4, 18, 20])
    const folded = foldMacroToTrace(combo, trace)!
    expect(matches[0]!.entry_index).toBe(folded.from_entry_index)
    expect(matches[2]!.entry_index).toBe(folded.to_entry_index)
    expect(matches.filter(Boolean)).toHaveLength(folded.matched_steps)
  })

  it("未命中的步给 null 且游标不前移（后续步仍从同一位置找）", () => {
    const missing: DeclaredMacroInput = {
      ...combo,
      steps: [
        { def_id: 999999, identity: null, text: "" },
        { def_id: 13062, identity: null, text: "" },
      ],
    }
    expect(matchMacroSteps(missing, trace).map((m) => m?.entry_index ?? null)).toEqual([null, 4])
  })

  it("单步声明也照实返回（是否算宏由 foldMacroToTrace 的 ≥2 步判据决定）", () => {
    const single: DeclaredMacroInput = { ...combo, steps: [combo.steps[0]!] }
    expect(matchMacroSteps(single, trace).map((m) => m?.entry_index)).toEqual([4])
    expect(foldMacroToTrace(single, trace)).toBeNull()
  })
})

describe("foldMacroToTrace", () => {
  const combo: DeclaredMacroInput = {
    macro_id: "m1",
    label: "挂火→调和→AOE",
    declared_by: "comboLine",
    steps: [
      { def_id: 13062, identity: null, text: "元素战技挂火" },
      { def_id: 331301, identity: null, text: "调和骰子" },
      { def_id: 1403, identity: null, text: "换人" },
    ],
  }

  it("按顺序贪心匹配（可跳过轨迹上的其它决策点），给出跨度与命中数", () => {
    const result = foldMacroToTrace(combo, trace)!
    expect(result.from_entry_index).toBe(4)
    expect(result.to_entry_index).toBe(20)
    expect(result.matched_steps).toBe(3)
    expect(result.complete).toBe(true)
    expect(result.trace_steps).toBe(5)
  })

  it("顺序敏感：声明顺序与轨迹相反 ⇒ 折叠不完整或失败", () => {
    const reversed: DeclaredMacroInput = {
      ...combo,
      steps: [...combo.steps].reverse(),
    }
    const result = foldMacroToTrace(reversed, trace)
    // 反向声明只能匹配到 switch#1403 之后无更早匹配 ⇒ 命中 1 步 ⇒ 判失败
    expect(result).toBeNull()
  })

  it("命中少于 2 步 ⇒ 不构成宏（null）", () => {
    const single: DeclaredMacroInput = {
      ...combo,
      steps: [{ def_id: 13062, identity: null, text: "只声明一步" }],
    }
    expect(foldMacroToTrace(single, trace)).toBeNull()
  })

  it("纯文本声明可经 identity 字面量兜底匹配（部分命中记 complete=false）", () => {
    const textOnly: DeclaredMacroInput = {
      macro_id: "m2",
      label: "文本声明",
      declared_by: "manual",
      steps: [
        { def_id: null, identity: "useSkill#13062", text: "起手战技" },
        { def_id: null, identity: "playCard#331301", text: "莲花酥" },
        { def_id: null, identity: "useSkill#99999", text: "轨迹里没有的一步" },
      ],
    }
    const result = foldMacroToTrace(textOnly, trace)!
    expect(result.matched_steps).toBe(2)
    expect(result.complete).toBe(false)
    expect(result.to_entry_index).toBe(18)
  })
})

describe("truncatedShapleyPlan", () => {
  it("计划含 ∅ 与全集，联盟去重", () => {
    const plan = truncatedShapleyPlan({ units: ["a", "b", "c"], permutations: 4, seed: "t" })
    expect(plan.subsets.some((s) => s.length === 0)).toBe(true)
    expect(plan.subsets.some((s) => s.length === 3)).toBe(true)
    const keys = plan.subsets.map(subsetKey)
    expect(new Set(keys).size).toBe(keys.length)
    expect(plan.permutations).toHaveLength(4)
  })

  it("单元数 > 20 直接报错（spec L2 上限）", () => {
    const units = Array.from({ length: 21 }, (_, i) => `u${i}`)
    expect(() => truncatedShapleyPlan({ units, permutations: 2 })).toThrow(/20/)
  })

  it("置换确定性：同 seed 同序", () => {
    const planA = truncatedShapleyPlan({ units: ["a", "b", "c", "d"], permutations: 3, seed: "s" })
    const planB = truncatedShapleyPlan({ units: ["a", "b", "c", "d"], permutations: 3, seed: "s" })
    expect(planA.permutations).toEqual(planB.permutations)
    const planC = truncatedShapleyPlan({ units: ["a", "b", "c", "d"], permutations: 3, seed: "other" })
    expect(planC.permutations).not.toEqual(planA.permutations)
  })

  it("permutationOf 是置换且同 rand 序列可复现", () => {
    const rand = () => 0.42
    const perm = permutationOf(["a", "b", "c"], rand)
    expect([...perm].sort()).toEqual(["a", "b", "c"])
    expect(permutationOf(["a", "b", "c"], () => 0.42)).toEqual(perm)
  })
})

describe("truncatedShapleyFromValues", () => {
  const units = ["a", "b", "c"]

  it("加法值函数 ⇒ Shapley = 各自独立贡献，效率差为 0", () => {
    const valueOf = (subset: readonly string[]) =>
      subset.reduce((acc, u) => acc + ({ a: 0.1, b: 0.2, c: 0.3 } as Record<string, number>)[u]!, 0)
    const values = new Map<string, number>()
    for (const subset of truncatedShapleyPlan({ units, permutations: 6, seed: "add" }).subsets) {
      values.set(subsetKey(subset), valueOf(subset))
    }
    const plan = truncatedShapleyPlan({ units, permutations: 6, seed: "add" })
    const result = truncatedShapleyFromValues({ units, values, permutations: plan.permutations })
    expect(result.shapley.get("a")).toBeCloseTo(0.1, 10)
    expect(result.shapley.get("b")).toBeCloseTo(0.2, 10)
    expect(result.shapley.get("c")).toBeCloseTo(0.3, 10)
    expect(result.efficiencyGap).toBeCloseTo(0, 10)
  })

  it("纯协同值函数（各自为 0、合体才有值）⇒ 均分，效率公理严格成立", () => {
    const ranks: Record<string, number> = { a: 1, b: 2, c: 3 }
    const valueOf = (subset: readonly string[]) => {
      if (subset.length < 2) return 0
      return subset.reduce((acc, u) => acc + ranks[u]!, 0) / 10
    }
    const plan = truncatedShapleyPlan({ units, permutations: 12, seed: "syn" })
    const values = new Map<string, number>()
    for (const subset of plan.subsets) values.set(subsetKey(subset), valueOf(subset))
    const result = truncatedShapleyFromValues({ units, values, permutations: plan.permutations })
    const sum = [...result.shapley.values()].reduce((x, y) => x + y, 0)
    expect(result.efficiencyGap).toBeCloseTo(0, 10)
    expect(sum).toBeCloseTo((0.1 + 0.2 + 0.3) * (1 / 3) * 3 - 0 + 0, 5)
  })

  it("缺联盟值 ⇒ 报错（不允许静默按 0 计）", () => {
    const plan = truncatedShapleyPlan({ units, permutations: 2, seed: "miss" })
    const values = new Map<string, number>([[subsetKey([]), 0]])
    expect(() =>
      truncatedShapleyFromValues({ units, values, permutations: plan.permutations }),
    ).toThrow(/缺联盟值/)
  })

  it("truncatedShapleyWithValueFn 一并返回计划与效率差", () => {
    const result = truncatedShapleyWithValueFn({
      units: ["x", "y"],
      permutations: 4,
      seed: "fn",
      valueOf: (subset) => subset.length * 0.25,
    })
    expect(result.shapley.get("x")).toBeCloseTo(0.25, 10)
    expect(result.shapley.get("y")).toBeCloseTo(0.25, 10)
    expect(result.efficiencyGap).toBeCloseTo(0, 10)
    expect(result.plan.subsets.length).toBeGreaterThanOrEqual(3)
  })
})
