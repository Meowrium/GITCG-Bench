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
 * 工具链审计修复批（2026-09-20）的对账用例。逐条对应 validate.ts 头注里的修复项：
 * - **M3** 畸形成员守卫：任何 JSON 输入只产生 issues、不抛未捕获 TypeError；
 * - **M4** 类型腿：`then.kills` / `then.target` / `then.damage_min`；
 * - **H11** 布尔语义 when 字段的字面量 `"true"` / `"false"`（运行时恒假）；
 * - **F10** 非字符串 phaseId 逃过 charset 腿；
 * - **F11** mulligan / selectCard 的 `cardTag` 词表腿 + `intents[i].rules` 必填 +
 *   `intent.label` 类型；
 * - **F14** 重复 intent id 的指代标签消歧（不再输出 `intent "a" is shadowed by intent "a"`）；
 * - **H12** planId 口径：`sampling` 退出内容寻址 + `stableStringify` 与 JSON 语义对齐。
 */

import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { autoRepairCounts, autoRepairNote, autoRepairPlan, computePlanId, normalizePlanNumericFields, stableStringify, validateGamePlan, type PlanValidationContext } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const DATA = getData(CURRENT_VERSION)
/** 牌表取版本数据的前几个 defId（跨版本稳健：不写死"某版本有某卡"） */
const SELF_CHAR = [...DATA.characters.keys()][0]!
const SELF_CARD = [...DATA.entities.keys()][0]!
const OPP_CHAR = [...DATA.characters.keys()][1]!

/** 无版本数据词表的 ctx（多数形态用例用：不触发存在性腿，断言只盯目标 path） */
const CTX: PlanValidationContext = { deck: { characters: [SELF_CHAR], cards: [SELF_CARD] } }
/** 带版本数据词表的 ctx（tag 词表 / 实体存在性腿走这里） */
const CTX_DATA: PlanValidationContext = { ...CTX, data: DATA }

function basePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
    fallback: { policy: "baseline" },
  }
}

const messagesAt = (plan: unknown, path: string, ctx: PlanValidationContext = CTX): string[] =>
  validateGamePlan(plan as GamePlanV1, ctx).issues.filter((i) => i.path === path).map((i) => i.message)

// ── M3：畸形成员 → issue 而不是未捕获异常 ──────────────────────────────

describe("M3 畸形成员守卫（任何 JSON 输入不抛异常）", () => {
  const cases: Array<{ name: string; mutate: (p: Record<string, unknown>) => void; path: string }> = [
    { name: "phases[0].rules = {}", mutate: (p) => void (p.phases = [{ phaseId: "mid", when: [], rules: {} }]), path: "phases[0].rules" },
    { name: "phases[0] = null", mutate: (p) => void (p.phases = [null]), path: "phases[0]" },
    { name: "phases[0] = 'x'", mutate: (p) => void (p.phases = ["x"]), path: "phases[0]" },
    { name: "phases[0] = []", mutate: (p) => void (p.phases = [[]]), path: "phases[0]" },
    { name: "rules[1] = null", mutate: (p) => void (p.rules as unknown[]).push(null), path: "rules[1]" },
    { name: "rules[1] = 42", mutate: (p) => void (p.rules as unknown[]).push(42), path: "rules[1]" },
    { name: "rules[1].when[0] = null", mutate: (p) => void (p.rules as unknown[]).push({ priority: 2, when: [null], then: { action_case: "declareEnd" }, reason: "r" }), path: "rules[1].when[0]" },
    { name: "rules[1].when = [{}] is fine (field 缺失另有 issue)", mutate: (p) => void (p.rules as unknown[]).push({ priority: 2, when: [{}], then: { action_case: "declareEnd" }, reason: "r" }), path: "rules[1].when[0].field" },
    { name: "opening.chooseActive[0] = null", mutate: (p) => void ((p.opening as Record<string, unknown>).chooseActive = [null]), path: "opening.chooseActive[0]" },
    { name: "opening.mulligan[0] = null", mutate: (p) => void ((p.opening as Record<string, unknown>).mulligan = [null]), path: "opening.mulligan[0]" },
    { name: "opening.reroll[0] = null", mutate: (p) => void ((p.opening as Record<string, unknown>).reroll = [null]), path: "opening.reroll[0]" },
    { name: "selectCard[0] = null", mutate: (p) => void (p.selectCard = [null]), path: "selectCard[0]" },
    { name: "intents[0].rules[0] = null", mutate: (p) => {
      p.version = "GamePlanV2"
      p.intents = [{ id: "a", entry_priority: 1, rules: [null] }]
    }, path: "intents[0].rules[0]" },
    { name: "phases[0] = null 也不影响空计划闸的计数", mutate: (p) => void (p.phases = [null, { phaseId: "mid", when: [], rules: [] }]), path: "phases[0]" },
  ]

  for (const c of cases) {
    it(`${c.name} ⇒ 报 issue 且不抛`, () => {
      const plan = basePlan() as unknown as Record<string, unknown>
      c.mutate(plan)
      let result: ReturnType<typeof validateGamePlan> | null = null
      expect(() => { result = validateGamePlan(plan as unknown as GamePlanV1, CTX) }).not.toThrow()
      expect(result!.ok).toBe(false)
      expect(result!.issues.some((i) => i.path === c.path)).toBe(true)
    })
  }

  it("畸形 input 的全量清单（回归护栏：任何一类都不抛）", () => {
    const shapes: unknown[] = [
      null,
      [],
      "x",
      42,
      { version: "GamePlanV1" },
      { version: "GamePlanV1", rules: {}, phases: {} },
      { version: "GamePlanV1", rules: [null], phases: [null], opening: { chooseActive: [null], mulligan: [null], reroll: [null] }, selectCard: [null] },
      { version: "GamePlanV2", rules: [], intents: [null, { id: "a" }, { id: "b", entry_priority: 1, next: [null], rules: [null] }] },
      { version: "GamePlanV2", intents: {} },
    ]
    for (const s of shapes) {
      expect(() => validateGamePlan(s as unknown as GamePlanV1, CTX)).not.toThrow()
    }
  })

  it("畸形规则不产生假 duplicate priority 噪声", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.rules = [null, null, { priority: 1, then: { action_case: "declareEnd" }, reason: "r" }]
    const dup = messagesAt(plan, "rules[1].priority")
    expect(dup).toEqual([])
  })
})

// ── M3b：auto-repair 永不抛（normalize / autoRepairPlan）────────────────

describe("M3b normalizePlanNumericFields / autoRepairPlan 对畸形成员永不抛", () => {
  /** 覆盖 normalize / autoRepair / validate 会遍历的每一类容器与成员 */
  const MALFORMED: Array<{ name: string; plan: Record<string, unknown>; repairNote?: boolean; coercionOnly?: boolean }> = [
    { name: "rules:[null]", plan: { rules: [null] }, repairNote: true },
    { name: "rules:[1,'x']", plan: { rules: [1, "x"] }, repairNote: true },
    { name: "rules:{}（非数组容器）", plan: { rules: {} }, repairNote: true },
    { name: "phases:[null]", plan: { phases: [null] }, repairNote: true },
    { name: "phases:[{rules:null}]", plan: { phases: [{ phaseId: "mid", rules: null }] } },
    { name: "phases:[{rules:{}}]", plan: { phases: [{ phaseId: "mid", rules: {} }] }, repairNote: true },
    { name: "phases:[{rules:[null]}]", plan: { phases: [{ phaseId: "mid", rules: [null] }] }, repairNote: true },
    { name: "phases:{}", plan: { phases: {} }, repairNote: true },
    { name: "opening.chooseActive:[null]", plan: { opening: { chooseActive: [null], mulligan: [], reroll: [] } }, repairNote: true },
    { name: "opening.mulligan:[null]", plan: { opening: { chooseActive: [], mulligan: [null], reroll: [] } }, repairNote: true },
    { name: "opening.mulligan:[{keep:null,toss:'x'}]", plan: { opening: { chooseActive: [], mulligan: [{ keep: null, toss: "x" }], reroll: [] } } },
    { name: "opening.reroll:[null]", plan: { opening: { chooseActive: [], mulligan: [], reroll: [null] } } },
    { name: "selectCard:[null]", plan: { selectCard: [null, { choose: { cardTag: "food" }, reason: "r" }] } },
    { name: "selectCard:{}", plan: { selectCard: {} } },
    { name: "intents:[null]", plan: { version: "GamePlanV2", intents: [null] }, repairNote: true },
    { name: "intents:[{rules:null}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: null }] }, coercionOnly: true },
    { name: "intents:[{rules:[null]}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: [null] }] }, repairNote: true },
    { name: "intents:[{next:[null]}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: [], next: [null] }] } },
    { name: "intents:[{next:{}}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: [], next: { to: "a" } }] } },
    { name: "intents:[{horizon:null}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: [], horizon: null }] } },
    { name: "intents:[{horizon:'x'}]", plan: { version: "GamePlanV2", intents: [{ id: "a", entry_priority: 1, rules: [], horizon: "x" as unknown as object }] } },
  ]

  for (const c of MALFORMED) {
    it(`normalize + autoRepair + validate 全程不抛${c.coercionOnly === true ? "" : "且 validate 报 issue"}：${c.name}`, () => {
      const plan = { ...basePlan(), ...c.plan } as unknown as GamePlanV1
      let normalized: GamePlanV1 | null = null
      expect(() => { normalized = normalizePlanNumericFields(plan) }).not.toThrow()
      let repaired: { plan: GamePlanV1; dropped: string[] } | null = null
      expect(() => { repaired = autoRepairPlan(plan, CTX) }).not.toThrow()
      // 第三条防线：规范化后的树仍可安全送进 validate
      let res: ReturnType<typeof validateGamePlan> | null = null
      expect(() => { res = validateGamePlan(normalized!, CTX) }).not.toThrow()
      if (c.coercionOnly === true) {
        // 既有 `arr()` 归一语义（`null` → `[]`，与 phases/rules 同一通道）：不是本次
        // M3b 的判据对象——这里只钉「不抛」，口径变更须另案（见 game-plan-v2.test.ts
        // 的「写成单对象时数组化」用例）。
        expect(Array.isArray((normalized as unknown as GamePlanV2).intents![0]!.rules)).toBe(true)
      } else {
        // 「不能安全修复的留给 validate 报 issue」：畸形成员一律有可读 issue（不静默）
        expect(res!.ok).toBe(false)
        expect(res!.issues.length).toBeGreaterThan(0)
      }
      // auto-repair 只对**它自己会遍历**的成员记账（其余交给 validate）
      if (c.repairNote === true) {
        expect(repaired!.dropped.some((d) => d.includes("malformed"))).toBe(true)
      }
    })
  }

  it("畸形成员原样保留（不修不删：留给 validate 报 issue）", () => {
    const plan = { ...basePlan(), rules: [null, { priority: 1, then: { action_case: "declareEnd" }, reason: "r" }] } as unknown as GamePlanV1
    const normalized = normalizePlanNumericFields(plan)
    expect((normalized.rules as unknown[])[0]).toBeNull()
    const repaired = autoRepairPlan(plan, CTX)
    expect((repaired.plan.rules as unknown[])[0]).toBeNull()
    // validate 侧给出可读 issue（而非 TypeError）
    const res = validateGamePlan(repaired.plan, CTX)
    expect(res.ok).toBe(false)
    expect(res.issues.some((i) => i.path === "rules[0]" && i.message.includes("rule must be an object"))).toBe(true)
  })

  it("非数组容器键原样保留 + 记账（validate 报 'must be an array'）", () => {
    const plan = { ...basePlan(), rules: { priority: 1 } } as unknown as GamePlanV1
    const repaired = autoRepairPlan(plan, CTX)
    expect(repaired.dropped.some((d) => d.includes("malformed rules: object"))).toBe(true)
    expect(repaired.plan.rules).toEqual({ priority: 1 })
    expect(validateGamePlan(repaired.plan, CTX).issues.some((i) => i.path === "rules" && i.message.includes("must be an array"))).toBe(true)
  })

  it("正常路径不被守卫改动：死规则仍被移除、规范化仍生效、dropped 措辞不变", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.rules = [
      { priority: 1, then: { action_case: "playCard", card_def_id: 999999 }, reason: "dead" },
      { priority: 2, when: [{ field: "dice.total", op: ">=", value: "3" }], then: { action_case: "declareEnd" }, reason: "ok" },
    ]
    const repaired = autoRepairPlan(plan as unknown as GamePlanV1, CTX)
    expect(repaired.plan.rules!.length).toBe(1)
    expect(repaired.plan.rules![0]!.priority).toBe(2)
    expect(repaired.dropped.some((d) => d.includes("card_def_id 999999 not in deck"))).toBe(true)
    expect(repaired.dropped.some((d) => d.includes("malformed"))).toBe(false)
    // 字符串数值字面量仍被规范化（"3" → 3）
    const normalized = normalizePlanNumericFields(plan as unknown as GamePlanV1)
    expect((normalized.rules![1]!.when![0] as { value: number }).value).toBe(3)
  })

  it("autoRepairCounts / autoRepairNote：dropped 的双类条目不混读（reflect/author 记账的单一来源）", () => {
    expect(autoRepairCounts([])).toEqual({ removed: 0, malformed: 0 })
    const mixed = [
      "rule(priority=1): card_def_id 9 not in deck",
      "malformed rules[0]: null (kept as-is; validateGamePlan reports it)",
    ]
    expect(autoRepairCounts(mixed)).toEqual({ removed: 1, malformed: 1 })
    const note = autoRepairNote(mixed)
    expect(note).toContain("removed 1 dead rules/entries")
    expect(note).toContain("kept 1 malformed entries as-is")
    // 纯删除时不得出现 kept 子句（旧文案的语义面）
    const clean = autoRepairNote([mixed[0]!])
    expect(clean).toContain("removed 1 dead rules/entries")
    expect(clean).not.toContain("kept ")
    // 端到端：autoRepairPlan 同时遇到畸形成员与死规则 ⇒ 两类各计 1
    const plan = {
      ...basePlan(),
      rules: [null, { priority: 2, then: { action_case: "playCard", card_def_id: 999999 }, reason: "dead" }],
    } as unknown as GamePlanV1
    const { dropped } = autoRepairPlan(plan, CTX)
    expect(autoRepairCounts(dropped)).toEqual({ removed: 1, malformed: 1 })
  })

  it("正常路径的 planId 不受守卫影响（内容寻址口径不变）", () => {
    const plan = basePlan()
    expect(computePlanId(normalizePlanNumericFields(plan))).toBe(computePlanId(plan))
    expect(computePlanId(autoRepairPlan(plan, CTX).plan)).toBe(computePlanId(plan))
  })
})

// ── M4：then 的类型腿 ─────────────────────────────────────────────────

describe("M4 then 的类型腿", () => {
  const withRule = (then: unknown): Record<string, unknown> => {
    const plan = basePlan() as unknown as Record<string, unknown>
    ;(plan.rules as unknown[]).push({ priority: 2, then, reason: "r" })
    return plan
  }

  it("kills 只接受 boolean", () => {
    for (const bad of ["yes", 1, null, {}]) {
      const msgs = messagesAt(withRule({ action_case: "useSkill", kills: bad }), "rules[1].then.kills")
      expect(msgs.length).toBe(1)
      expect(msgs[0]).toContain("kills must be a boolean")
    }
    expect(messagesAt(withRule({ action_case: "useSkill", kills: true }), "rules[1].then.kills")).toEqual([])
    expect(messagesAt(withRule({ action_case: "useSkill", kills: false }), "rules[1].then.kills")).toEqual([])
  })

  it("target 只接受 number/string（null/boolean/对象 = 永不死规则的死规则）", () => {
    for (const bad of [null, true, {}, []]) {
      const msgs = messagesAt(withRule({ action_case: "useSkill", target: bad }), "rules[1].then.target")
      expect(msgs.length).toBe(1)
      expect(msgs[0]).toContain("target must be a numeric defId")
    }
    expect(messagesAt(withRule({ action_case: "useSkill", target: SELF_CHAR }), "rules[1].then.target")).toEqual([])
    expect(messagesAt(withRule({ action_case: "useSkill", target: "opponent.active" }), "rules[1].then.target")).toEqual([])
  })

  it("damage_min 必须有限（JSON 1e999 → Infinity 此前静默通过）", () => {
    const inf = JSON.parse('{"damage_min":1e999}') as { damage_min: number }
    expect(inf.damage_min).toBe(Number.POSITIVE_INFINITY)
    const msgs = messagesAt(withRule({ action_case: "useSkill", damage_min: inf.damage_min }), "rules[1].then.damage_min")
    expect(msgs.length).toBe(1)
    expect(msgs[0]).toContain("must be finite")
    // 原有措辞与判据不变（非数 / 负数）
    expect(messagesAt(withRule({ action_case: "useSkill", damage_min: -1 }), "rules[1].then.damage_min")[0])
      .toBe("damage_min must be a non-negative number")
    expect(messagesAt(withRule({ action_case: "useSkill", damage_min: 3 }), "rules[1].then.damage_min")).toEqual([])
  })
})

// ── H11：布尔字段的字符串字面量 ───────────────────────────────────────

describe("H11 布尔语义 when 字段不接受字符串 true/false", () => {
  const BOOLEAN_FIELDS = [
    "self.active.alive",
    `opponent.characters.${OPP_CHAR}.satied`,
    `hand.hasCard.${SELF_CARD}`,
    "hand.attached.201",
    `hand.${SELF_CARD}.attached.201`,
    "self.declaredEnd",
    "opponent.declaredEnd",
    "plan.flag.opener_done",
    "plan.turnFlag.setup",
    "self.skillUsedThisTurn.burst",
    `self.cardPlayedThisTurn.${SELF_CARD}`,
    "self.active.hasStatus.1234",
    "opponent.summons.has.1234",
    "self.combatStatus.has.1234",
    "opponent.active.equipped.weapon",
    "opp.threat.lethal",
    "opp.threat.burstReady",
  ]

  const withWhen = (field: string, op: string, value: unknown): Record<string, unknown> => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.rules = [{ priority: 1, when: [{ field, op, value }], then: { action_case: "declareEnd" }, reason: "r" }]
    return plan
  }

  for (const field of BOOLEAN_FIELDS) {
    it(`${field} 的字面量字符串被拒`, () => {
      const msgs = messagesAt(withWhen(field, "==", "true"), "rules[0].when[0].value")
      expect(msgs.length).toBe(1)
      expect(msgs[0]).toContain("is a boolean field")
      expect(messagesAt(withWhen(field, "!=", "false"), "rules[0].when[0].value").length).toBe(1)
      // 大小写 / 首尾空白不敏感
      expect(messagesAt(withWhen(field, "==", " TRUE "), "rules[0].when[0].value").length).toBe(1)
    })
  }

  it("合法的布尔写法不受影响（bare boolean / 1·0 同化 / $动态引用）", () => {
    for (const value of [true, false, 1, 0]) {
      expect(messagesAt(withWhen("plan.flag.f", "==", value), "rules[0].when[0].value")).toEqual([])
    }
    expect(messagesAt(withWhen("plan.flag.f", "==", "$self.active.alive"), "rules[0].when[0].value")).toEqual([])
  })

  it("非布尔字段的字符串字面量不在 H11 范围内（边界如实记录）", () => {
    // 数值/字符串字段的错类型字面量是另一类问题（H11 只覆盖布尔字段）
    expect(messagesAt(withWhen("self.active.hp", "==", "true"), "rules[0].when[0].value")).toEqual([])
    expect(messagesAt(withWhen("self.lastActionCase", "==", "true"), "rules[0].when[0].value")).toEqual([])
  })

  it("未知字段不会与被 H11 双报（只报 unknown field）", () => {
    const msgs = messagesAt(withWhen("plan.flag.", "==", "true"), "rules[0].when[0].field")
    expect(msgs[0]).toContain("unknown field")
    expect(messagesAt(withWhen("plan.flag.", "==", "true"), "rules[0].when[0].value")).toEqual([])
  })

  it("sequenceFields=false 控制臂下 plan.flag.* 仍走未知字段通道（不双报）", () => {
    const plan = withWhen("plan.flag.f", "==", "true")
    const issues = validateGamePlan(plan as unknown as GamePlanV1, CTX, { sequenceFields: false }).issues
    expect(issues.filter((i) => i.path === "rules[0].when[0].field")[0]?.message).toContain("unknown field")
    expect(issues.filter((i) => i.path === "rules[0].when[0].value")).toEqual([])
  })
})

// ── F10 / F11 / F14 ──────────────────────────────────────────────────

describe("F10 phaseId 类型", () => {
  it("数字 phaseId 报 issue（此前逃过 charset 腿）", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.phases = [{ phaseId: 5, when: [], rules: [] }]
    const msgs = messagesAt(plan, "phases[0].phaseId")
    expect(msgs.length).toBe(1)
    expect(msgs[0]).toContain("phaseId must be a string")
  })

  it("字符串 phaseId 的既有两条判据措辞不变", () => {
    const bad = basePlan() as unknown as Record<string, unknown>
    bad.phases = [{ phaseId: "bad:id", when: [], rules: [] }]
    expect(messagesAt(bad, "phases[0].phaseId")[0]).toBe("phaseId only allows [A-Za-z0-9_-] (a ':' would break ruleRef parsing)")
    const missing = basePlan() as unknown as Record<string, unknown>
    missing.phases = [{ when: [], rules: [] }]
    expect(messagesAt(missing, "phases[0].phaseId")[0]).toContain("missing or duplicate phaseId")
  })
})

describe("F11 mulligan / selectCard 的 cardTag 词表（需版本数据）", () => {
  it("mulligan keep/toss.cardTag 走 then.card_tag 同一词表", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    ;(plan.opening as Record<string, unknown>).mulligan = [
      { keep: { cardTag: "not_a_tag" }, reason: "r" },
      { toss: { cardTag: "weapon" }, reason: "r" },
    ]
    const bad = messagesAt(plan, "opening.mulligan[0].keep.cardTag", CTX_DATA)
    expect(bad.length).toBe(1)
    expect(bad[0]).toContain("carries that tag")
    expect(messagesAt(plan, "opening.mulligan[1].toss.cardTag", CTX_DATA)).toEqual([])
  })

  it("mulligan cardTag 非字符串 / 空串报类型 issue", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    ;(plan.opening as Record<string, unknown>).mulligan = [{ keep: { cardTag: 7 }, reason: "r" }]
    expect(messagesAt(plan, "opening.mulligan[0].keep.cardTag", CTX_DATA)[0]).toContain("must be a non-empty string")
  })

  it("selectCard choose.cardTag 同词表", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.selectCard = [
      { choose: { cardTag: "nope_tag" }, reason: "r" },
      { choose: { cardTag: "food" }, reason: "r" },
    ]
    const bad = messagesAt(plan, "selectCard[0].choose.cardTag", CTX_DATA)
    expect(bad.length).toBe(1)
    expect(bad[0]).toContain("carries that tag")
    expect(messagesAt(plan, "selectCard[1].choose.cardTag", CTX_DATA)).toEqual([])
  })

  it("无版本数据词表时 tag 腿整体跳过（宁漏不误判）", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.selectCard = [{ choose: { cardTag: "nope_tag" }, reason: "r" }]
    expect(messagesAt(plan, "selectCard[0].choose.cardTag", CTX)).toEqual([])
  })

  it("mulligan keep/toss 必须是对象（非对象选择键此前静默永不生效）", () => {
    const mk = (sel: unknown): Record<string, unknown> => {
      const plan = basePlan() as unknown as Record<string, unknown>
      ;(plan.opening as Record<string, unknown>).mulligan = [{ keep: sel, reason: "r" }]
      return plan
    }
    for (const bad of ["food", 7, true, [1]]) {
      const msgs = messagesAt(mk(bad), "opening.mulligan[0].keep")
      expect(msgs.length).toBe(1)
      expect(msgs[0]).toContain("must be an object {cardDefId?, cardTag?}")
    }
    // `null` 仍按"键不存在"的既有口径（由 keep-or-toss 闸兜底，不在此路径双报）
    expect(messagesAt(mk(null), "opening.mulligan[0].keep")).toEqual([])
    expect(messagesAt(mk({ cardTag: "food" }), "opening.mulligan[0].keep")).toEqual([])
  })
})

describe("F11 intent 必填/类型腿（V2）", () => {
  const v2 = (intents: unknown): Record<string, unknown> => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.version = "GamePlanV2"
    plan.intents = intents
    return plan
  }

  it("intents[i].rules 缺失报 issue（schema 必填）", () => {
    const msgs = messagesAt(v2([{ id: "a", entry_priority: 1 }]), "intents[0].rules")
    expect(msgs.length).toBe(1)
    expect(msgs[0]).toContain("missing intent rules")
  })

  it("rules: [] 合法（空数组是显式声明的空链）", () => {
    expect(messagesAt(v2([{ id: "a", entry_priority: 1, rules: [] }]), "intents[0].rules")).toEqual([])
  })

  it("rules 非数组仍走既有措辞", () => {
    expect(messagesAt(v2([{ id: "a", entry_priority: 1, rules: {} }]), "intents[0].rules")[0])
      .toBe("intent rules must be an array (possibly empty)")
  })

  it("intent.label 非字符串报 issue", () => {
    const msgs = messagesAt(v2([{ id: "a", entry_priority: 1, rules: [], label: { x: 1 } }]), "intents[0].label")
    expect(msgs.length).toBe(1)
    expect(msgs[0]).toContain("intent label must be a string")
    expect(messagesAt(v2([{ id: "a", entry_priority: 1, rules: [], label: "开局" }]), "intents[0].label")).toEqual([])
  })
})

describe("F14 重复 intent id 的指代标签", () => {
  it("不再输出 intent \"a\" is shadowed by intent \"a\"", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.version = "GamePlanV2"
    plan.intents = [
      { id: "a", entry_priority: 1, rules: [] },
      { id: "a", entry_priority: 2, rules: [] },
    ]
    const shadow = validateGamePlan(plan as unknown as GamePlanV1, CTX).issues
      .filter((i) => i.path.endsWith(".entry_when"))
      .map((i) => i.message)
    expect(shadow.length).toBe(1)
    expect(shadow[0]).toContain('intent "a" (intents[1])')
    expect(shadow[0]).toContain('intent "a" (intents[0])')
    expect(/intent "a" is shadowed by intent "a"/.test(shadow[0]!)).toBe(false)
  })

  it("id 唯一时文案逐字节不变", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.version = "GamePlanV2"
    plan.intents = [
      { id: "first", entry_priority: 100, rules: [] },
      { id: "second", entry_priority: 90, rules: [] },
    ]
    const shadow = validateGamePlan(plan as unknown as GamePlanV1, CTX).issues
      .filter((i) => i.path.endsWith(".entry_when"))
      .map((i) => i.message)
    expect(shadow[0]).toContain('intent "second" is shadowed by intent "first"')
  })
})

// ── H12：planId 口径 ─────────────────────────────────────────────────

/** 旧实现（口径变更前的 stableStringify + computePlanId）——只用于对照旧 hash */
function legacyStableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(legacyStableStringify).join(",")}]`
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${legacyStableStringify(v)}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value)
}

function legacyPlanId(plan: GamePlanV1): string {
  const { planId: _p, parentPlanId: _parent, createdAt: _c, ...rest } = plan
  return createHash("sha256").update(legacyStableStringify(rest)).digest("hex").slice(0, 12)
}

describe("H12 planId 口径（sampling 退出内容寻址）", () => {
  it("sampling 的任意变化不改变 planId（生成侧元数据不是行为内容）", () => {
    const bare = basePlan()
    const withSampling: GamePlanV1 = {
      ...basePlan(),
      sampling: { temperature: 0.2, seed: 7, anchor: true, reasoningEffort: "high", salvage: true },
    }
    expect(computePlanId(withSampling)).toBe(computePlanId(bare))
  })

  it("plan:gate 零修订判据成立：内容不变 + sampling 重写 ⇒ computedPlanId 相等", () => {
    const base = { ...basePlan(), sampling: { temperature: 0.2, seed: 1 } }
    const revised = { ...basePlan(), parentPlanId: base.planId, sampling: { temperature: 0.7, seed: 99, reasoningEffort: "max" } }
    expect(computePlanId(revised)).toBe(computePlanId(base))
  })

  it("salvage 标注不再改变 planId（落盘闸的重算保持同值）", () => {
    const draft: GamePlanV1 = { ...basePlan(), sampling: { temperature: 0.2 } }
    const marked: GamePlanV1 = { ...draft, sampling: { ...draft.sampling!, salvage: true } }
    expect(computePlanId(marked)).toBe(computePlanId(draft))
  })

  it("行为内容变化仍然改变 planId", () => {
    const a = basePlan()
    const b = basePlan()
    b.rules[0]!.priority = 2
    expect(computePlanId(b)).not.toBe(computePlanId(a))
    const c = basePlan()
    c.context = { deckCode: "other", opponent: { kind: "unknown_deck" } }
    expect(computePlanId(c)).not.toBe(computePlanId(a))
  })

  it("planId / parentPlanId / createdAt 仍被剔除", () => {
    const a = basePlan()
    const b: GamePlanV1 = { ...basePlan(), planId: "zzz", parentPlanId: "yyy", createdAt: "2030-01-01T00:00:00.000Z" }
    expect(computePlanId(b)).toBe(computePlanId(a))
  })

  it("无 sampling / 无 undefined 的树：planId 与旧实现逐字节相同（口径变更只影响含 sampling 的树）", () => {
    const plan = basePlan()
    expect(computePlanId(plan)).toBe(legacyPlanId(plan))
  })

  it("stableStringify 与 JSON 语义对齐：对象 undefined 键跳过、数组 undefined → null", () => {
    expect(stableStringify({ a: undefined, b: 1 })).toBe(stableStringify({ b: 1 }))
    expect(stableStringify({ a: undefined })).toBe("{}")
    expect(stableStringify([undefined])).toBe("[null]")
    expect(stableStringify([undefined, 1])).toBe("[null,1]")
    // 键排序仍然稳定
    expect(stableStringify({ b: 1, a: 2 })).toBe('{"a":2,"b":1}')
    expect(stableStringify({ a: { d: 1, c: [2, 3] } })).toBe('{"a":{"c":[2,3],"d":1}}')
  })

  it("落盘往返不变量：JSON 往返后的 planId 与原对象一致（含 undefined 键）", () => {
    const plan = basePlan() as unknown as Record<string, unknown>
    plan.extraUndefined = undefined
    const roundTrip = JSON.parse(JSON.stringify(plan)) as GamePlanV1
    expect(computePlanId(roundTrip)).toBe(computePlanId(plan as unknown as GamePlanV1))
  })

  it("V2：intents 仍参与内容寻址（只差 entry_priority ⇒ 不同 planId）", () => {
    const mk = (priority: number): GamePlanV2 => ({
      ...basePlan(),
      version: "GamePlanV2",
      intents: [{ id: "a", entry_priority: priority, rules: [] } satisfies PlanIntentV2],
    })
    expect(computePlanId(mk(1))).not.toBe(computePlanId(mk(2)))
  })
})
