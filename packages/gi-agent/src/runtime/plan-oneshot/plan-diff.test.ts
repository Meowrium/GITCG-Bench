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
 * plan-diff 单测：完整叶级 diff（对象/数组递归、缺失键显式标记、按顶层节汇总）。
 * 这是 `--candidate-plan` 报告"完整计划 diff"的唯一实现，必须逐叶可核。
 */

import { describe, expect, it } from "vitest"
import {
  arrayEditShapeOf,
  candidateMechanismDiffOf,
  classifyPlanDiff,
  designSpaceChangeOf,
  editScopeOf,
  isNonSubstantivePlanPath,
  isPlanMechanismAxis,
  PLAN_MECHANISM_AXES,
  planContentDiffOf,
  planDiffShiftBreakdownOf,
  planDiffSummaryOf,
  planMechanismAxisOfPath,
  planStructureUnitOfPath,
  substantivePlanDiffOf,
  templatedInstantiationOf,
} from "./plan-diff.js"

describe("planContentDiffOf", () => {
  it("对象/数组递归到叶；相同值不产条目", () => {
    const before = { a: 1, b: { c: [1, 2] }, d: "x" }
    const after = { a: 1, b: { c: [1, 3] }, d: "y" }
    expect(planContentDiffOf(before, after)).toEqual([
      { path: "b.c[1]", before: 2, after: 3 },
      { path: "d", before: "x", after: "y" },
    ])
  })

  it("新增/删除键用 absent 标记（undefined 不能进 JSON）", () => {
    const before = { a: 1 }
    const after = { a: 1, b: 2 }
    expect(planContentDiffOf(before, after)).toEqual([{ path: "b", before: null, after: 2, beforeAbsent: true }])
    expect(planContentDiffOf(after, before)).toEqual([{ path: "b", before: 2, after: null, afterAbsent: true }])
  })

  it("数组长度变化：多出的下标整段标记", () => {
    const before = { rules: [{ p: 1 }] }
    const after = { rules: [{ p: 1 }, { p: 2 }] }
    expect(planContentDiffOf(before, after)).toEqual([
      { path: "rules[1]", before: null, after: { p: 2 }, beforeAbsent: true },
    ])
  })

  it("同名同值不同序的对象不产 diff（键序无关）", () => {
    expect(planContentDiffOf({ a: 1, b: 2 }, { b: 2, a: 1 })).toEqual([])
  })
})

describe("planDiffSummaryOf", () => {
  it("按顶层节计数（opening / rules / planId 等元数据也计入）", () => {
    const diff = planContentDiffOf(
      { planId: "a", opening: { chooseActive: [{ characterDefId: 1104 }] }, rules: [] },
      { planId: "b", opening: { chooseActive: [{ characterDefId: 2203 }] }, rules: [{ priority: 1 }] },
    )
    expect(planDiffSummaryOf(diff)).toEqual({ planId: 1, opening: 1, rules: 1 })
  })
})

// ── P1-5 机制化差异判据 ─────────────────────────────────────────────────

const basePlan = {
  version: "GamePlanV1",
  planId: "aaaa11112222",
  parentPlanId: "parent000001",
  createdAt: "2026-11-01T00:00:00.000Z",
  author: "deepseek-flash",
  sampling: { temperature: 0.2, seed: 1, stream: false },
  context: { deckCode: "deck-a", gameVersion: "v4.8.0" },
  predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.4, keyThreats: [] },
  opening: {
    chooseActive: [{ characterDefId: 1104, reason: "base first" }],
    mulligan: [{ keep: { cardDefId: 311303 }, reason: "keep weapon" }],
    reroll: [{ keepElements: ["omni"], reason: "keep omni" }],
  },
  rules: [
    { priority: 10, when: [{ field: "round", op: "==", value: 2 }], then: { action_case: "useSkill" }, reason: "round 2 skill" },
    { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "end" },
  ],
  phases: [],
  fallback: { policy: "baseline" },
} as const

/** 只改 opening 首条 characterDefId + 一条规则动作（满足最小差异判据） */
const mechanisedCandidate = {
  ...basePlan,
  planId: "bbbb33334444",
  opening: {
    ...basePlan.opening,
    chooseActive: [{ characterDefId: 2203, reason: "base first" }],
  },
  rules: [
    { priority: 10, when: [{ field: "round", op: "==", value: 2 }], then: { action_case: "switchActive" }, reason: "round 2 skill" },
    basePlan.rules[1],
  ],
} as Record<string, unknown>

describe("isNonSubstantivePlanPath（只改这些不算候选不同）", () => {
  it("reason 文本 / planId / 谱系 / 生成元数据 / context / predictions 都是非实质", () => {
    for (const path of [
      "opening.chooseActive[0].reason",
      "rules[1].reason",
      "reason",
      "planId",
      "parentPlanId",
      "derivedFromPlanId",
      "createdAt",
      "author",
      "sampling.temperature",
      "context.deckCode",
      "predictions.winRateEstimate",
    ]) {
      expect(isNonSubstantivePlanPath(path), path).toBe(true)
    }
    for (const path of [
      "opening.chooseActive[0].characterDefId",
      "opening.chooseActive[0]",
      "rules[0].when[0].value",
      "phases[0].when[0].field",
      "fallback.policy",
      "budget.perTurn[0].diceMax",
      "values.defId:311303.value",
      "$",
    ]) {
      expect(isNonSubstantivePlanPath(path), path).toBe(false)
    }
  })

  it("机制轴判定：opening/rules/phases 在词表内，未知键归 other；词表封闭", () => {
    expect(planMechanismAxisOfPath("opening.chooseActive[0].characterDefId")).toBe("opening")
    expect(planMechanismAxisOfPath("rules[2].then.action_case")).toBe("rules")
    expect(planMechanismAxisOfPath("phases[0].when[0].field")).toBe("phases")
    expect(planMechanismAxisOfPath("context.deckCode")).toBe("other")
    expect(isPlanMechanismAxis("rules")).toBe(true)
    expect(isPlanMechanismAxis("reasoning")).toBe(false)
    expect(isPlanMechanismAxis(3)).toBe(false)
  })
})

describe("classifyPlanDiff / substantivePlanDiffOf（实质 vs 非实质分层）", () => {
  it("reason/planId/谱系/元数据全部归 ignored，决策内容归 substantive", () => {
    const after = {
      ...basePlan,
      planId: "bbbb33334444",
      parentPlanId: "other-parent0",
      createdAt: "2026-11-02T00:00:00.000Z",
      sampling: { temperature: 0.7, seed: 9, stream: true },
      opening: {
        ...basePlan.opening,
        chooseActive: [{ characterDefId: 2203, reason: "base first" }],
      },
    }
    const classification = classifyPlanDiff(planContentDiffOf(basePlan, after))
    expect(classification.opening).toBe(1)
    expect(classification.rules).toBe(0)
    expect(classification.ignored.length).toBeGreaterThanOrEqual(6)
    expect(classification.substantive.map((e) => e.path)).toEqual(["opening.chooseActive[0].characterDefId"])
    expect(substantivePlanDiffOf(basePlan, after)).toEqual(classification.substantive)
  })
})

describe("candidateMechanismDiffOf（P1-5 最小差异判据）", () => {
  it("opening ≥1 且规则/时序 ≥1 的整包候选通过（声明对齐）", () => {
    const diff = candidateMechanismDiffOf({
      reference: basePlan,
      candidate: mechanisedCandidate,
      declaredMechanisms: ["opening", "rules"],
    })
    expect(diff.ok).toBe(true)
    expect(diff.issues).toEqual([])
    expect(diff.opening).toBe(1)
    expect(diff.rules).toBe(1)
    expect(diff.undeclared).toBe(0)
  })

  it("只改 reason / planId / 谱系 / 元数据 ⇒ 判同一候选并拒绝（不是「另一个候选」）", () => {
    const renamed = {
      ...basePlan,
      planId: "cccc55556666",
      createdAt: "2026-11-03T00:00:00.000Z",
      author: "other-model",
      opening: {
        ...basePlan.opening,
        chooseActive: [{ characterDefId: 1104, reason: "a much better reason" }],
      },
      rules: basePlan.rules.map((r) => ({ ...r, reason: `${r.reason} (rewritten)` })),
    }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: renamed, declaredMechanisms: ["opening", "rules"] })
    expect(diff.ok).toBe(false)
    expect(diff.substantive).toEqual([])
    expect(diff.ignored.length).toBeGreaterThan(0)
    expect(diff.issues.join("\n")).toContain("0 substantive opening leaves")
    expect(diff.issues.join("\n")).toContain("0 substantive rule or timing leaves")
  })

  it("只改 opening、规则未动 ⇒ 拒绝（最小差异必须 opening + 规则/时序）", () => {
    const openingOnly = {
      ...basePlan,
      opening: { ...basePlan.opening, chooseActive: [{ characterDefId: 2203, reason: "base first" }] },
    }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: openingOnly, declaredMechanisms: ["opening", "rules"] })
    expect(diff.ok).toBe(false)
    expect(diff.opening).toBe(1)
    expect(diff.rules).toBe(0)
    expect(diff.issues.join("\n")).toContain("rules/timing")
  })

  it("只改规则、opening 未动 ⇒ 拒绝", () => {
    const rulesOnly = {
      ...basePlan,
      rules: [{ ...basePlan.rules[0], then: { action_case: "playCard" } }, basePlan.rules[1]],
    }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: rulesOnly, declaredMechanisms: ["opening", "rules"] })
    expect(diff.ok).toBe(false)
    expect(diff.opening).toBe(0)
    expect(diff.issues.join("\n")).toContain("0 substantive opening leaves")
  })

  it("差异落在**未声明**的机制轴上 ⇒ 拒绝（未声明不得偷偷改）", () => {
    const withPhases = {
      ...mechanisedCandidate,
      phases: [{ phaseId: "p1", when: [{ field: "round", op: ">=", value: 3 }], rules: [] }],
    }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: withPhases, declaredMechanisms: ["opening", "rules"] })
    expect(diff.ok).toBe(false)
    expect(diff.undeclared).toBeGreaterThan(0)
    expect(diff.issues.join("\n")).toContain("undeclared mechanism: phases")
  })

  it("声明了却未改的机制轴 ⇒ 拒绝（声明必须与 diff 一致）", () => {
    const diff = candidateMechanismDiffOf({
      reference: basePlan,
      candidate: mechanisedCandidate,
      declaredMechanisms: ["opening", "rules", "phases"],
    })
    expect(diff.ok).toBe(false)
    expect(diff.issues.join("\n")).toContain("declared mechanism phases is unchanged")
  })

  it("缺省声明 ⇒ 只校核两条硬门槛（机械枚举候选无声明），其余轴不拦", () => {
    const withPhases = { ...mechanisedCandidate, phases: [{ phaseId: "p1", when: [], rules: [] }] }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: withPhases })
    expect(diff.ok).toBe(true)
    expect(diff.undeclared).toBe(0)
    expect(diff.byAxis.phases.length).toBeGreaterThan(0)
  })

  it("未分类键（词表外）在声明模式下点名，不静默通过", () => {
    const withUnknown = { ...mechanisedCandidate, houseRules: [{ when: [], then: {} }] }
    const diff = candidateMechanismDiffOf({ reference: basePlan, candidate: withUnknown, declaredMechanisms: ["opening", "rules"] })
    expect(diff.ok).toBe(false)
    expect(diff.issues.join("\n")).toContain("unclassified change")
  })
})

describe("候选两两比较的声明口径（P1-5 复核修复）", () => {
  // base：opening 1104 + 一条 declareEnd；prior：opening 2203 + 一个 phase；
  // next：opening 1507 + 另一个 phase（与 prior 的差异 = opening 1 + phases 1）
  const baseRule = { priority: 30, then: { action_case: "declareEnd" }, reason: "end" }
  const pairwiseBase = {
    planId: "base",
    opening: { chooseActive: [{ characterDefId: 1104, reason: "x" }] },
    rules: [baseRule],
    phases: [{ phaseId: "p1", when: [], rules: [] }],
  }
  const prior = {
    ...pairwiseBase,
    planId: "prior",
    opening: { chooseActive: [{ characterDefId: 2203, reason: "x" }] },
    phases: [{ phaseId: "p1", when: [], rules: [] }],
  }
  const nextOnlyOpeningDeclared = {
    ...pairwiseBase,
    planId: "next",
    opening: { chooseActive: [{ characterDefId: 1507, reason: "x" }] },
    phases: [{ phaseId: "p2", when: [], rules: [] }],
  }
  const sharedRules = {
    ...pairwiseBase,
    planId: "shared",
    opening: { chooseActive: [{ characterDefId: 1507, reason: "x" }] },
    rules: [{ priority: 10, when: [], then: { action_case: "useSkill" }, reason: "skill" }, baseRule],
    // 与 prior 相同的 phase（声明的轴在两者之间未变，但 opening 与 rules 都变了）
    phases: [{ phaseId: "p1", when: [], rules: [] }],
  }

  it("声明只取候选自己的：用并集会掩盖 next 漏声明的轴，改用 next 声明后被拒", () => {
    const withUnion = candidateMechanismDiffOf({
      reference: prior,
      candidate: nextOnlyOpeningDeclared,
      declaredMechanisms: ["opening", "phases"],
    })
    expect(withUnion.ok).toBe(true)
    const withNextOnly = candidateMechanismDiffOf({
      reference: prior,
      candidate: nextOnlyOpeningDeclared,
      declaredMechanisms: ["opening"],
    })
    expect(withNextOnly.ok).toBe(false)
    expect(withNextOnly.issues.join(String.fromCharCode(10))).toContain("undeclared mechanism: phases")
  })

  it("共享轴在两者间未变但其它机制差异合法 ⇒ 两两比较不判「声明失真」", () => {
    const pairwise = candidateMechanismDiffOf({
      reference: prior,
      candidate: sharedRules,
      declaredMechanisms: ["opening", "rules", "phases"],
      enforceDeclaredChanges: false,
    })
    expect(pairwise.ok).toBe(true)
    expect(pairwise.opening).toBeGreaterThanOrEqual(1)
    expect(pairwise.rules).toBeGreaterThanOrEqual(1)
    expect(pairwise.byAxis.phases).toEqual([])
    // 同一份候选与 base 参照时，默认仍要求「声明了的轴必须都改」
    const vsBase = candidateMechanismDiffOf({
      reference: pairwiseBase,
      candidate: sharedRules,
      declaredMechanisms: ["opening", "rules", "phases"],
    })
    expect(vsBase.ok).toBe(false)
    expect(vsBase.issues.join(String.fromCharCode(10))).toContain("declared mechanism phases is unchanged")
  })
})

// ── P1-4：roles 进入机制轴（多候选可声明职责差异）─────────────────────────

describe("roles 机制轴（P1-4）", () => {
  it("roles 在封闭词表内，roles 叶差异归 roles 而不是 other", () => {
    expect(PLAN_MECHANISM_AXES).toContain("roles")
    expect(isPlanMechanismAxis("roles")).toBe(true)
    expect(planMechanismAxisOfPath("roles.carry[0]")).toBe("roles")
    const classified = classifyPlanDiff([{ path: "roles.carry[0]", before: 1104, after: 1507 }])
    expect(classified.byAxis.roles).toHaveLength(1)
    expect(classified.other).toBe(0)
    expect(classified.substantive).toHaveLength(1)
  })

  it("候选可显式声明 roles 差异（与 opening / rules 同批满足最小差异判据）", () => {
    const candidate = {
      ...mechanisedCandidate,
      roles: { opening: 2203, carry: [2203] },
    }
    const diff = candidateMechanismDiffOf({
      reference: basePlan,
      candidate,
      declaredMechanisms: ["opening", "rules", "roles"],
    })
    expect(diff.ok).toBe(true)
    expect(diff.byAxis.roles).toHaveLength(1)
    expect(diff.byAxis.other).toEqual([])
  })

  it("roles 改动未声明 ⇒ 判 undeclared mechanism（不能只在旁路加职责）", () => {
    const candidate = {
      ...mechanisedCandidate,
      roles: { carry: [2203] },
    }
    const diff = candidateMechanismDiffOf({
      reference: basePlan,
      candidate,
      declaredMechanisms: ["opening", "rules"],
    })
    expect(diff.ok).toBe(false)
    expect(diff.undeclared).toBeGreaterThan(0)
    expect(diff.issues.join(String.fromCharCode(10))).toContain("undeclared mechanism: roles")
  })

  it("只改 roles 不构成另一个候选（opening / rules 两条最小差异门槛不变）", () => {
    const candidate = { ...basePlan, roles: { carry: [2203] } }
    const diff = candidateMechanismDiffOf({
      reference: basePlan,
      candidate,
      declaredMechanisms: ["roles"],
    })
    expect(diff.ok).toBe(false)
    expect(diff.issues.join(String.fromCharCode(10))).toContain("0 substantive opening leaves")
    expect(diff.issues.join(String.fromCharCode(10))).toContain("0 substantive rule or timing leaves")
  })
})

// ── E4 / E6：EditScope 判定与新规则结构判据（本批新增）────────────────────

function ruleOf(priority: number, actionCase: string, value = 5) {
  return { priority, when: [{ field: "self.hp", op: ">=", value }], then: { action_case: actionCase }, reason: "r" }
}

function planOf(overrides: Record<string, unknown> = {}) {
  return {
    version: "GamePlanV1",
    planId: "pid",
    parentPlanId: null,
    createdAt: "2026-11-09T00:00:00.000Z",
    author: "m",
    opening: { chooseActive: [{ characterDefId: 11 }] },
    rules: [ruleOf(10, "useSkill"), ruleOf(20, "playCard")],
    budget: { perTurn: [{ diceMax: 3 }] },
    ...overrides,
  }
}

describe("planStructureUnitOfPath（单元映射）", () => {
  it("规则 / phase / intent / opening 节 / 顶层段 / portfolio 层各自归位", () => {
    expect(planStructureUnitOfPath("rules[2].when[0].value").id).toBe("rule:rules[2]")
    expect(planStructureUnitOfPath("phases[1].rules[0].then.cost").id).toBe("rule:phases[1].rules[0]")
    expect(planStructureUnitOfPath("phases[1].name").id).toBe("phase:phases[1]")
    expect(planStructureUnitOfPath("opening.chooseActive[0].characterDefId").id).toBe("opening:chooseActive")
    expect(planStructureUnitOfPath("intents[0].edges[1].to").id).toBe("intent:intents[0]")
    expect(planStructureUnitOfPath("budget.perTurn[0].diceMax").id).toBe("section:budget")
    expect(planStructureUnitOfPath("singles[1].rules[0].priority").layer).toBe("portfolio")
    expect(planStructureUnitOfPath("general.rules[0].priority").id).toBe("layer:general")
  })
})

describe("arrayEditShapeOf（插入/删除 vs 复杂改动）", () => {
  it("单点插入与单点删除可识别；多处改动为 complex", () => {
    expect(arrayEditShapeOf([1, 2, 3], [1, 9, 2, 3])).toEqual({ kind: "insert", index: 1 })
    expect(arrayEditShapeOf([1, 2, 3], [1, 3])).toEqual({ kind: "delete", index: 1 })
    expect(arrayEditShapeOf([1, 2, 3], [1, 2, 4])).toEqual({ kind: "complex" })
    expect(arrayEditShapeOf([1, 2], [1, 2])).toEqual({ kind: "equal" })
  })
})

describe("editScopeOf（E4：合并后叶级 diff → EditScope.T1–T4）", () => {
  it("规则内单个行为叶 ⇒ T1:leaf", () => {
    const before = planOf()
    const after = planOf({ rules: [ruleOf(10, "useSkill", 6), ruleOf(20, "playCard")] })
    const reading = editScopeOf(before, after)
    expect(reading.scope).toBe("T1:leaf")
    expect(reading.units).toEqual(["rule:rules[0]"])
    expect(reading.leafEditsInSingleRule).toBe(1)
    expect(reading.priorityTouched).toBe(false)
  })

  it("同一条规则改 priority 或多个叶 ⇒ T2:rule", () => {
    const before = planOf()
    const priorityChanged = editScopeOf(before, planOf({ rules: [ruleOf(15, "useSkill"), ruleOf(20, "playCard")] }))
    expect(priorityChanged.scope).toBe("T2:rule")
    expect(priorityChanged.priorityTouched).toBe(true)
    const twoLeaves = editScopeOf(before, planOf({ rules: [ruleOf(10, "useSkill", 7), ruleOf(20, "playCard")].map((rule, index) => index === 0 ? { ...rule, when: [{ field: "self.hp", op: ">=", value: 7 }, { field: "self.energy", op: ">=", value: 2 }] } : rule) }))
    expect(twoLeaves.scope).toBe("T2:rule")
  })

  it("插入/删除一条规则 ⇒ T2:rule，且位移伪差不被算成多个单元", () => {
    const before = planOf()
    const inserted = editScopeOf(before, planOf({ rules: [ruleOf(10, "useSkill"), ruleOf(15, "useSkill"), ruleOf(20, "playCard")] }))
    expect(inserted.scope).toBe("T2:rule")
    expect(inserted.ruleAddedOrRemoved).toBe(true)
    expect(inserted.shiftArtifacts).toBeGreaterThan(0)
    const removed = editScopeOf(before, planOf({ rules: [ruleOf(10, "useSkill")] }))
    expect(removed.scope).toBe("T2:rule")
    expect(removed.ruleAddedOrRemoved).toBe(true)
  })

  it("改两条不同规则 ⇒ T4:package", () => {
    const before = planOf()
    const after = planOf({ rules: [ruleOf(10, "useSkill", 6), ruleOf(20, "playCard", 4)] })
    const reading = editScopeOf(before, after)
    expect(reading.scope).toBe("T4:package")
    expect(reading.units).toEqual(["rule:rules[0]", "rule:rules[1]"])
  })

  it("opening 一节 / 顶层段 ⇒ T3:unit", () => {
    const opening = editScopeOf(planOf(), planOf({ opening: { chooseActive: [{ characterDefId: 12 }] } }))
    expect(opening.scope).toBe("T3:unit")
    expect(opening.units).toEqual(["opening:chooseActive"])
    const budget = editScopeOf(planOf(), planOf({ budget: { perTurn: [{ diceMax: 4 }] } }))
    expect(budget.scope).toBe("T3:unit")
    expect(budget.units).toEqual(["section:budget"])
  })

  it("opening 与规则同时改 ⇒ T4:package；无改动 ⇒ scope 为 null", () => {
    const both = editScopeOf(planOf(), planOf({ opening: { chooseActive: [{ characterDefId: 12 }] }, rules: [ruleOf(10, "useSkill", 6), ruleOf(20, "playCard")] }))
    expect(both.scope).toBe("T4:package")
    expect(editScopeOf(planOf(), planOf()).scope).toBeNull()
  })

  it("顶层键集合变化（分解方式变）⇒ T4:package 且标记 decompositionChanged", () => {
    const reading = editScopeOf(planOf(), planOf({ values: { entries: [] } }))
    expect(reading.scope).toBe("T4:package")
    expect(reading.decompositionChanged).toBe(true)
  })

  it("portfolio 的多层改动 ⇒ T4:package（层数 > 1）", () => {
    // 同时改单树 rules 与 portfolio 的 general（两个计划层）；不新增顶层键，避免走分解分支
    const base = planOf({ general: { rules: [ruleOf(5, "useSkill")] } })
    const after = planOf({ general: { rules: [ruleOf(5, "useSkill", 9)] }, rules: [ruleOf(10, "useSkill", 6), ruleOf(20, "playCard")] })
    const reading = editScopeOf(base, after)
    expect(reading.layers.length).toBeGreaterThan(1)
    expect(reading.scope).toBe("T4:package")
  })
})

describe("templatedInstantiationOf（E6：固定模板实例化 vs 新规则结构）", () => {
  it("只改取值 ⇒ templated，不是新结构", () => {
    const reading = templatedInstantiationOf(planOf(), planOf({ rules: [ruleOf(10, "useSkill", 9), ruleOf(20, "playCard")], budget: { perTurn: [{ diceMax: 5 }] } }))
    expect(reading.templated).toBe(true)
    expect(reading.newStructure).toBe(false)
    expect(reading.changedDimensions).toEqual([])
    expect(reading.scope).not.toBeNull()
  })

  it("加一条 when 谓词 ⇒ 新规则结构（unit-shape）", () => {
    const after = planOf({ rules: [{ priority: 10, when: [{ field: "self.hp", op: ">=", value: 5 }, { field: "self.energy", op: ">=", value: 1 }], then: { action_case: "useSkill" }, reason: "r" }, ruleOf(20, "playCard")] })
    const reading = templatedInstantiationOf(planOf(), after)
    expect(reading.newStructure).toBe(true)
    expect(reading.templated).toBe(false)
    expect(reading.changedDimensions).toContain("unit-shape")
    expect(reading.reshapedUnits).toContain("rule:rules[0]")
  })

  it("换动作种类（action_case）⇒ 新规则结构；增删规则 ⇒ unit-set", () => {
    const actionChanged = templatedInstantiationOf(planOf(), planOf({ rules: [ruleOf(10, "burst"), ruleOf(20, "playCard")] }))
    expect(actionChanged.changedDimensions).toContain("unit-shape")
    const added = templatedInstantiationOf(planOf(), planOf({ rules: [ruleOf(10, "useSkill"), ruleOf(15, "useSkill"), ruleOf(20, "playCard")] }))
    expect(added.changedDimensions).toContain("unit-set")
  })

  it("顶层键变化 ⇒ top-level-keys；无改动 ⇒ 两个判据都为 false", () => {
    const added = templatedInstantiationOf(planOf(), planOf({ values: { entries: [] } }))
    expect(added.changedDimensions).toContain("top-level-keys")
    const none = templatedInstantiationOf(planOf(), planOf())
    expect(none.templated).toBe(false)
    expect(none.newStructure).toBe(false)
  })
})

describe("designSpaceChangeOf（轴一 L5 的必要条件）", () => {
  it("改取值不触及设计空间；增删顶层键才触及", () => {
    expect(designSpaceChangeOf(planOf(), planOf({ budget: { perTurn: [{ diceMax: 9 }] } })).changed).toBe(false)
    const changed = designSpaceChangeOf(planOf(), planOf({ values: { entries: [] } }))
    expect(changed.changed).toBe(true)
    expect(changed.addedTopLevelKeys).toEqual(["values"])
    const withoutBudget = planOf()
    delete (withoutBudget as Record<string, unknown>).budget
    const removed = designSpaceChangeOf(planOf(), withoutBudget)
    expect(removed.removedTopLevelKeys).toContain("budget")
  })
})

describe("planDiffShiftBreakdownOf（B10：位移伪差分解，editScopeOf 与 rule-ablation 的同一来源）", () => {
  it("删中间一条规则：窗口内叶归 shiftArtifacts，窗口外为空，并标记规则增删", () => {
    const ruleOf2 = (priority: number, actionCase: string) => ({ priority, when: [{ field: "self.hp", op: ">=", value: priority }], then: { action_case: actionCase }, reason: "r" })
    const before = planOf({ rules: [ruleOf2(10, "useSkill"), ruleOf2(20, "useSkill"), ruleOf2(30, "playCard")] })
    const after = planOf({ rules: [ruleOf2(10, "useSkill"), ruleOf2(30, "playCard")] })
    const breakdown = planDiffShiftBreakdownOf(before, after)
    expect(breakdown.windows).toEqual([{ array: "rules", from: 1, kind: "delete" }])
    expect(breakdown.ruleAddedOrRemoved).toBe(true)
    expect(breakdown.substantive).toEqual([])
    expect(breakdown.shiftArtifacts.length).toBeGreaterThan(0)
    expect(breakdown.complexArrays).toEqual([])
  })

  it("与 editScopeOf 的 shiftArtifacts 完全一致（同一实现，不是两份判据）", () => {
    const before = planOf()
    const cases = [
      planOf({ rules: [ruleOf(10, "useSkill"), ruleOf(15, "useSkill"), ruleOf(20, "playCard")] }),
      planOf({ rules: [ruleOf(10, "useSkill")] }),
      planOf({ rules: [ruleOf(10, "useSkill", 7), ruleOf(20, "playCard")] }),
    ]
    for (const after of cases) {
      expect(editScopeOf(before, after).shiftArtifacts).toBe(planDiffShiftBreakdownOf(before, after).shiftArtifacts.length)
    }
  })

  it("规则体内改叶：无窗口、无伪差，叶全部是实质改动", () => {
    const breakdown = planDiffShiftBreakdownOf(planOf(), planOf({ rules: [ruleOf(10, "useSkill", 7), ruleOf(20, "playCard")] }))
    expect(breakdown.windows).toEqual([])
    expect(breakdown.shiftArtifacts).toEqual([])
    expect(breakdown.substantive.length).toBeGreaterThan(0)
    expect(breakdown.ruleAddedOrRemoved).toBe(false)
  })

  it("多处改动/重排 ⇒ complex（不给单一位移解释，叶全部留在 substantive）", () => {
    const before = planOf()
    const after = planOf({ rules: [ruleOf(20, "playCard"), ruleOf(10, "useSkill")] })
    const breakdown = planDiffShiftBreakdownOf(before, after)
    expect(breakdown.windows).toEqual([])
    expect(breakdown.complexArrays).toEqual(["rules"])
    expect(breakdown.shiftArtifacts).toEqual([])
    expect(breakdown.substantive.length).toBeGreaterThan(0)
  })

  it("非实质叶不计入（只改 reason ⇒ 无实质差异）", () => {
    const before = planOf()
    const after = planOf({ rules: before.rules.map((rule) => ({ ...rule, reason: "改过的理由" })) })
    const breakdown = planDiffShiftBreakdownOf(before, after)
    expect(breakdown.substantive).toEqual([])
    expect(breakdown.shiftArtifacts).toEqual([])
  })
})
