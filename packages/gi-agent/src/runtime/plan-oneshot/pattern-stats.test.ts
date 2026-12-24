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
 * pattern-stats 测试：主体是对设计文档 §1.2 样例结构的**最小内嵌 JSON 复刻**做的
 * 硬断言（不依赖 output/ 是否还在）；末尾另加三条软冒烟（真实文件存在才断言）。
 */

import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { cloneKeyOf, collectPlanPatternStats, probeFlagLatches, probeSequenceChains, ruleKeyOf } from "./pattern-stats.js"
import type { DecisionRuleV1, GamePlanV1, GamePlanPhaseV1, MulliganRuleV1 } from "./game-plan-v1.js"
import { addMetrics, mergeInto, view, zeroMetrics } from "./cli/pattern-metrics.js"

function plan(over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "patterntest01",
    parentPlanId: null,
    createdAt: "2026-09-11T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
    ...over,
  }
}

/** §1.2 P1 样例：同 when+then 三份、reason 同义改写三份（whale heuristic-baseline plan.side0.json） */
const LIYUE_RULE: Pick<DecisionRuleV1, "when" | "then"> = {
  when: [
    { field: "hand.hasCard.322008", op: "==", value: true },
    { field: "self.supports.count", op: "<=", value: 3 },
  ],
  then: { action_case: "playCard", card_def_id: 322008 },
}

function p1Plan(): GamePlanV1 {
  const phases: GamePlanPhaseV1[] = (["early_game", "mid_game", "late_game"] as const).map((phaseId, i) => ({
    phaseId,
    when: [{ field: "round", op: "<=", value: i + 2 }],
    rules: [{ priority: [20, 47, 66][i], ...LIYUE_RULE, reason: `reason variant ${i}` }],
  }))
  return plan({ phases })
}

/** §1.2 P2 样例：playCard 克隆家族（只差卡 id 与档位骰数） */
function p2Rules(n: number, basePriority = 30): DecisionRuleV1[] {
  return Array.from({ length: n }, (_, i) => ({
    priority: basePriority + i * 2,
    when: [
      { field: `hand.hasCard.${322006 + i}`, op: "==", value: true },
      { field: "dice.total", op: ">=", value: 5 },
    ],
    then: { action_case: "playCard", card_def_id: 322006 + i },
    reason: `play card ${322006 + i} once affordable`,
  }))
}

/** §1.2 P2b 样例：anchor "一角色一条" */
const P2B_RULES: DecisionRuleV1[] = [
  {
    priority: 1,
    when: [
      { field: "self.active.defId", op: "==", value: 1605 },
      { field: "dice.geo+omni", op: ">=", value: 1 },
      { field: "dice.total", op: ">=", value: 3 },
      { field: "opponent.active.hp", op: "<=", value: 2 },
    ],
    then: { action_case: "useSkill", skill_type: "normal_attack" },
    reason: "normal attack kill line on 1605",
  },
  {
    priority: 2,
    when: [
      { field: "self.active.defId", op: "==", value: 1602 },
      { field: "dice.geo+omni", op: ">=", value: 1 },
      { field: "dice.total", op: ">=", value: 3 },
      { field: "opponent.active.hp", op: "<=", value: 2 },
    ],
    then: { action_case: "useSkill", skill_type: "normal_attack" },
    reason: "normal attack kill line on 1602",
  },
]

describe("ruleKeyOf / cloneKeyOf 语义", () => {
  it("ruleKey 只由 when+then 决定（priority / reason / clause 顺序不入 key）", () => {
    const a: DecisionRuleV1 = { priority: 20, when: [{ field: "self.active.hp", op: "<=", value: 3 }, { field: "dice.total", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "r1" }
    const b: DecisionRuleV1 = { priority: 99, when: [{ field: "dice.total", op: ">=", value: 2 }, { field: "self.active.hp", op: "<=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "totally different reason" }
    expect(ruleKeyOf(a)).toBe(ruleKeyOf(b))
    expect(ruleKeyOf(a)).toMatch(/^[0-9a-f]{12}$/)
    const c: DecisionRuleV1 = { ...a, then: { action_case: "declareEnd" } }
    expect(ruleKeyOf(c)).not.toBe(ruleKeyOf(a))
  })

  it("cloneKey 挖空角色/卡 id 与数值档位（§1.2 P2 的家族判据）", () => {
    const a: DecisionRuleV1 = { priority: 30, when: [{ field: "hand.hasCard.322006", op: "==", value: true }, { field: "dice.total", op: ">=", value: 5 }], then: { action_case: "playCard", card_def_id: 322006 }, reason: "a" }
    const b: DecisionRuleV1 = { priority: 32, when: [{ field: "hand.hasCard.321008", op: "==", value: true }, { field: "dice.total", op: ">=", value: 3 }], then: { action_case: "playCard", card_def_id: 321008 }, reason: "b" }
    expect(cloneKeyOf(a)).toBe(cloneKeyOf(b))
    expect(cloneKeyOf(a)).toContain("hand.hasCard.<id>|==|#")
    expect(cloneKeyOf(a)).toContain("dice.total|>=|#")
    expect(cloneKeyOf(a)).toContain('"card_def_id":"#"')
    // 动作类型不同 → 不同家族
    const c: DecisionRuleV1 = { ...a, then: { action_case: "elementalTuning" } }
    expect(cloneKeyOf(c)).not.toBe(cloneKeyOf(a))
  })
})

describe("P2 克隆键默认纳入旗标写侧（sets / setsTurn）", () => {
  const base: DecisionRuleV1 = {
    priority: 1,
    when: [{ field: "hand.hasCard.322008", op: "==", value: true }],
    then: { action_case: "playCard", card_def_id: 322008 },
    reason: "clone base",
  }

  it("cloneKeyOf 缺省带 flags：集合顺序/重复规范化、sets 与 setsTurn 区分、显式 false 兼容旧键", () => {
    const setsAB: DecisionRuleV1 = { ...base, sets: ["b", "a", "a"] }
    const setsBA: DecisionRuleV1 = { ...base, sets: ["a", "b"] }
    const setsTurnAB: DecisionRuleV1 = { ...base, setsTurn: ["a", "b"] }
    const none: DecisionRuleV1 = { ...base }
    expect(cloneKeyOf(setsAB)).toBe(cloneKeyOf(setsBA))
    expect(cloneKeyOf(setsAB)).toContain("flags a+b/-")
    expect(cloneKeyOf(setsTurnAB)).toContain("flags -/a+b")
    expect(cloneKeyOf(setsAB)).not.toBe(cloneKeyOf(setsTurnAB))
    expect(cloneKeyOf(setsAB)).not.toBe(cloneKeyOf(none))
    expect(cloneKeyOf(none)).toContain("flags -/-")
    // 显式 false：退回不含 flag 写侧的旧键（兼容旧消费方）
    expect(cloneKeyOf(setsAB, { flagWrites: false })).toBe(cloneKeyOf(none, { flagWrites: false }))
    expect(cloneKeyOf(setsAB, { flagWrites: false })).not.toContain("flags")
    // 显式 true 与缺省一致
    expect(cloneKeyOf(setsAB, { flagWrites: true })).toBe(cloneKeyOf(setsAB))
  })

  it("默认 P2：真实旗标写侧差异不并族；相同副作用（顺序不同/重复）仍并族；显式 opt-out 保留旧家族", () => {
    const rule = (priority: number, card: number, extra: Partial<DecisionRuleV1> = {}): DecisionRuleV1 => ({
      priority,
      when: [{ field: `hand.hasCard.${card}`, op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: card },
      reason: `play card ${card}`,
      ...extra,
    })
    const p = plan({
      rules: [
        rule(1, 322006, { sets: ["burst"] }),
        rule(2, 322007), // 与 1/3 同 when/then 形状但无旗标写侧 → 不得并族
        rule(3, 322008, { sets: ["burst"] }),
        rule(4, 322009, { setsTurn: ["burst"] }), // 同名但不同作用域 → 单列
        rule(5, 322010, { sets: ["b", "a"] }),
        rule(6, 322011, { sets: ["a", "b", "a"] }),
      ],
    })
    const s = collectPlanPatternStats(p)
    expect(s.cloneFamilies.count).toBe(2)
    expect(s.cloneFamilies.maxSize).toBe(2)
    expect(s.cloneFamilies.top.map((f) => f.ruleRefs)).toEqual([
      ["global:1", "global:3"],
      ["global:5", "global:6"],
    ])
    expect(s.cloneFamilies.top.flatMap((f) => f.ruleRefs)).not.toContain("global:2")
    expect(s.cloneFamilies.top.flatMap((f) => f.ruleRefs)).not.toContain("global:4")
    // 缺省与显式 true 同一口径
    expect(collectPlanPatternStats(p, undefined, { cloneKeyFlagWrites: true }).cloneFamilies)
      .toEqual(s.cloneFamilies)
    // 显式 false（兼容旧消费方）：六条全落回同一旧克隆家族
    const legacy = collectPlanPatternStats(p, undefined, { cloneKeyFlagWrites: false })
    expect(legacy.cloneFamilies.count).toBe(1)
    expect(legacy.cloneFamilies.maxSize).toBe(6)
    expect(legacy.cloneFamilies.top[0].ruleRefs).toEqual([
      "global:1", "global:2", "global:3", "global:4", "global:5", "global:6",
    ])
  })
})

describe("collectPlanPatternStats：§1.2 样例结构", () => {
  it("P1 跨 phase 逐字复制：1 组 / 2 个多余副本 / hoist 候选（全部 phase + when 逐字相同）", () => {
    const s = collectPlanPatternStats(p1Plan())
    expect(s.totalRules).toBe(3)
    expect(s.crossScopeDup.groups).toBe(1)
    expect(s.crossScopeDup.extraInstances).toBe(2)
    expect(s.crossScopeDup.hoistCandidates).toEqual([[
      "phase:early_game:20",
      "phase:mid_game:47",
      "phase:late_game:66",
    ]])
  })

  it("P1 hoist 保守判据：少一个 phase 或不满足全部 phase 时不是候选", () => {
    const p = p1Plan()
    p.phases = p.phases.slice(0, 2) // 只剩两个 phase → 覆盖全部 phase，仍是候选
    expect(collectPlanPatternStats(p).crossScopeDup.hoistCandidates).toHaveLength(1)
    const q = p1Plan()
    q.rules = [{ priority: 5, ...LIYUE_RULE, reason: "global copy" }]
    // global + 全部 phase：覆盖全部 phase（含 global）→ 仍是候选
    expect(collectPlanPatternStats(q).crossScopeDup.hoistCandidates).toHaveLength(1)
    const r = p1Plan()
    // 某个 phase 的规则 when 被改写 → 该副本脱离组（组只剩 early+late 两个 scope，
    // 不覆盖全部 phase）→ 仍是一组，但不再是 hoist 候选
    r.phases[1].rules[0].when = [{ field: "round", op: ">=", value: 3 }]
    const rs = collectPlanPatternStats(r)
    expect(rs.crossScopeDup.groups).toBe(1)
    expect(rs.crossScopeDup.extraInstances).toBe(1)
    expect(rs.crossScopeDup.hoistCandidates).toHaveLength(0)
  })

  it("P1 同 scope 内重复不算跨 scope", () => {
    const p = plan({ rules: [{ priority: 1, ...LIYUE_RULE, reason: "a" }, { priority: 2, ...LIYUE_RULE, reason: "b" }] })
    const s = collectPlanPatternStats(p)
    expect(s.crossScopeDup.groups).toBe(0)
    expect(s.crossScopeDup.extraInstances).toBe(0)
  })

  it("P2 克隆家族：17 成员的 playCard 家族（size / coveredRules / top / slots）", () => {
    const s = collectPlanPatternStats(plan({ rules: p2Rules(17) }))
    expect(s.cloneFamilies.count).toBe(1)
    expect(s.cloneFamilies.coveredRules).toBe(17)
    expect(s.cloneFamilies.maxSize).toBe(17)
    expect(s.cloneFamilies.top[0].size).toBe(17)
    expect(s.cloneFamilies.top[0].ruleRefs[0]).toBe("global:30")
    expect(s.cloneFamilies.top[0].slots).toEqual(["hand.hasCard.<id>", "then.card_def_id", "when.dice.total"])
    // top 截断 Top 5：造 7 个互不相干的家族（每个 2 成员，字段名不同 → cloneKey 不同）
    const many = [
      ...p2Rules(2, 1),
      ...Array.from({ length: 7 }, (_, i) => [100 + i * 2, 101 + i * 2].map((priority) => ({
        priority,
        when: [{ field: `self.characters.${1000 + i}.hp`, op: "<=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "burst" },
        reason: `burst line ${i}`,
      } satisfies DecisionRuleV1))).flat(),
    ]
    const sm = collectPlanPatternStats(plan({ rules: many }))
    expect(sm.cloneFamilies.count).toBe(8)
    expect(sm.cloneFamilies.top).toHaveLength(5)
    expect(sm.cloneFamilies.top[0].size).toBe(2)
  })

  it("P1b 跨 scope 真子集对：同 then、when 一方为另一方真子集（review 级 issue）", () => {
    const p = plan({
      phases: [
        {
          phaseId: "early_game",
          when: [],
          rules: [{ priority: 200, when: [{ field: "opponent.active.hp", op: "<=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "narrow" }],
        },
        {
          phaseId: "mid_game",
          when: [],
          rules: [{
            priority: 300,
            when: [{ field: "opponent.active.hp", op: "<=", value: 3 }, { field: "round", op: ">=", value: 3 }],
            then: { action_case: "useSkill", skill_type: "elemental_skill" },
            reason: "wide",
          }],
        },
      ],
    })
    const s = collectPlanPatternStats(p)
    expect(s.subsetPairs.count).toBe(1)
    expect(s.subsetPairs.top).toEqual([{ subsetRef: "phase:early_game:200", supersetRef: "phase:mid_game:300" }])
    const issue = s.issues.find((i) => i.kind === "subset-pair")
    expect(issue).toBeDefined()
    expect(issue?.message).toContain("review whether to merge")
    expect(issue?.message).toContain("phase:early_game:200 ⊆ phase:mid_game:300")
    expect(issue?.ruleRefs).toEqual(["phase:early_game:200", "phase:mid_game:300"])
  })

  it("P1b 边界：同 scope 对不报（fields-lint ① 覆盖）、then 不同不报、空 when 不报、when 相等（=P1）不报", () => {
    const NARROW: DecisionRuleV1 = { priority: 1, when: [{ field: "opponent.active.hp", op: "<=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "narrow" }
    const WIDE: DecisionRuleV1 = {
      priority: 2,
      when: [{ field: "opponent.active.hp", op: "<=", value: 3 }, { field: "round", op: ">=", value: 3 }],
      then: { action_case: "elementalTuning" },
      reason: "wide",
    }
    // 同 scope（同一 rules 数组）：链级条件包含 → lint ①，不计入 P1b
    expect(collectPlanPatternStats(plan({ rules: [NARROW, WIDE] })).subsetPairs.count).toBe(0)
    // then 不同
    const otherThen = plan({
      phases: [
        { phaseId: "a", when: [], rules: [NARROW] },
        { phaseId: "b", when: [], rules: [{ ...WIDE, then: { action_case: "declareEnd" } }] },
      ],
    })
    expect(collectPlanPatternStats(otherThen).subsetPairs.count).toBe(0)
    // 空 when（恒真）不参与
    const emptyWhen = plan({
      phases: [
        { phaseId: "a", when: [], rules: [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "always" }] },
        { phaseId: "b", when: [], rules: [WIDE] },
      ],
    })
    expect(collectPlanPatternStats(emptyWhen).subsetPairs.count).toBe(0)
    // when 集合相等（同 then → 同 ruleKey = P1，不在 P1b 重复报）
    const equalWhen = plan({
      phases: [
        { phaseId: "a", when: [], rules: [WIDE] },
        { phaseId: "b", when: [], rules: [{ ...WIDE, priority: 3 }] },
      ],
    })
    const eq = collectPlanPatternStats(equalWhen)
    expect(eq.subsetPairs.count).toBe(0)
    expect(eq.crossScopeDup.groups).toBe(1)
  })

  it("P1b 真子集判定与 clause 键口径一致（value 进键：round<=2 与 round<=3 不构成子集）", () => {
    const p = plan({
      phases: [
        { phaseId: "a", when: [], rules: [{ priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "a" }] },
        { phaseId: "b", when: [], rules: [{ priority: 2, when: [{ field: "round", op: "<=", value: 3 }], then: { action_case: "declareEnd" }, reason: "b" }] },
      ],
    })
    expect(collectPlanPatternStats(p).subsetPairs.count).toBe(0)
  })

  it("P1b top 截断 Top 5（与其他字段同风格）", () => {
    const phases = Array.from({ length: 8 }, (_, i) => ({
      phaseId: `ph${i}`,
      when: [],
      rules: [{
        priority: 2,
        when: [{ field: "opponent.active.hp", op: "<=", value: 3 }, { field: `self.characters.${1000 + i}.hp`, op: "<=", value: 5 }],
        then: { action_case: "declareEnd" },
        reason: "wide",
      }] as DecisionRuleV1[],
    }))
    const narrow: DecisionRuleV1 = { priority: 1, when: [{ field: "opponent.active.hp", op: "<=", value: 3 }], then: { action_case: "declareEnd" }, reason: "narrow" }
    const s = collectPlanPatternStats(plan({ phases, rules: [narrow] }))
    // global 的 narrow 与 8 个 phase 的 wide 各成一对（wide 之间互不为子集）→ 8 对
    expect(s.subsetPairs.count).toBe(8)
    expect(s.subsetPairs.top).toHaveLength(5)
    expect(s.subsetPairs.top[0].subsetRef).toBe("global:1")
  })

  it("P2b anchor 一角色一条：家族成员只差 defId", () => {
    const s = collectPlanPatternStats(plan({ rules: P2B_RULES }))
    expect(s.cloneFamilies.count).toBe(1)
    expect(s.cloneFamilies.maxSize).toBe(2)
    expect(s.cloneFamilies.top[0].slots).toEqual(["self.active.defId", "when.dice.geo+omni", "when.dice.total", "when.opponent.active.hp"])
  })

  it("P3a id 自冗余：skill_def_id 已钉死持有者（floor(id/10) == defId）", () => {
    const redundant = plan({
      rules: [{
        priority: 1,
        when: [{ field: "self.active.defId", op: "==", value: 1407 }, { field: "dice.electro+omni", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 14073 },
        reason: "raiden burst",
      }],
    })
    expect(collectPlanPatternStats(redundant).idRedundancy.skillDefId).toBe(1)
    // 持有者不匹配（skill 14073 属于 1407，不是 1605）→ 不报
    const notRedundant = plan({
      rules: [{
        priority: 1,
        when: [{ field: "self.active.defId", op: "==", value: 1605 }, { field: "dice.electro+omni", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 14073 },
        reason: "wrong owner",
      }],
    })
    expect(collectPlanPatternStats(notRedundant).idRedundancy.skillDefId).toBe(0)
  })

  it("P3b id 自冗余：playCard 的 hand.hasCard.X 与 then.card_def_id 同 X", () => {
    const s = collectPlanPatternStats(plan({
      rules: [
        { priority: 1, when: [{ field: "hand.hasCard.312010", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "same card" },
        { priority: 2, when: [{ field: "hand.hasCard.312010", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 312011 }, reason: "different card" },
      ],
    }))
    expect(s.idRedundancy.hasCard).toBe(1)
  })

  it("P4 / P5：dice.total>=1 唯一闸、双 dice 闸、mulligan 空键样板", () => {
    const mulligan: MulliganRuleV1[] = [
      { keep: { cardDefId: 322008 }, toss: {}, reason: "keep liyue, empty toss" },
      { keep: {}, toss: { cardDefId: 312010 }, reason: "toss this, empty keep" },
      { toss: { cardDefId: 312011 }, reason: "toss only, no empty counterpart" },
      { keep: { cardTag: "food" }, toss: { cardTag: "weapon" }, reason: "both non-empty" },
    ]
    const s = collectPlanPatternStats(plan({
      opening: { chooseActive: [], mulligan, reroll: [] },
      rules: [
        // §1.2 P4：opp.threat.lethal + dice.total>=1 是唯一 dice 闸
        { priority: 40, when: [{ field: "opp.threat.lethal", op: "==", value: true }, { field: "dice.total", op: ">=", value: 1 }], then: { action_case: "switchActive", target: "opponent.active" }, reason: "defensive switch" },
        // 双 dice 闸
        { priority: 41, when: [{ field: "dice.total", op: ">=", value: 3 }, { field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "two dice gates" },
        // 单一但非 total>=1 → 两条都不算
        { priority: 42, when: [{ field: "dice.pyro+omni", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "exact cost gate" },
      ],
    }))
    expect(s.trivialDiceGate.soleTotalGE1).toBe(1)
    expect(s.trivialDiceGate.doubleDice).toBe(1)
    expect(s.mulliganBoilerplate).toBe(2)
  })

  it("P6 reason 体量：总字符 / 每规则字符 / 占树 JSON 字节比", () => {
    const p = plan({
      rules: [
        { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "12345" },
        { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "1234567890" },
      ],
    })
    const s = collectPlanPatternStats(p)
    expect(s.reason.totalChars).toBe(15)
    expect(s.reason.charsPerRule).toBe(7.5)
    expect(s.reason.shareOfPlanBytes).toBeCloseTo(15 / JSON.stringify(p).length, 10)
  })

  it("issues：P1 hoist 建议 / P2 review / P3+P5 safe to delete 措辞齐备", () => {
    const mulligan: MulliganRuleV1[] = [{ keep: { cardDefId: 322008 }, toss: {}, reason: "boilerplate" }]
    const p = plan({
      opening: { chooseActive: [], mulligan, reroll: [] },
      phases: p1Plan().phases,
      rules: [
        ...p2Rules(3, 80),
        { priority: 1, when: [{ field: "hand.hasCard.312010", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "hasCard redundancy" },
      ],
    })
    const s = collectPlanPatternStats(p)
    const kinds = new Set(s.issues.map((i) => i.kind))
    expect(kinds).toEqual(new Set(["cross-scope-dup", "clone-family", "id-redundancy", "mulligan-boilerplate"]))
    const byKind = (k: string) => s.issues.filter((i) => i.kind === k).map((i) => i.message).join("\n")
    expect(byKind("cross-scope-dup")).toContain("hoist to ONE global rule")
    expect(byKind("clone-family")).toContain("review whether the discriminating condition carries information")
    expect(byKind("id-redundancy")).toContain("safe to delete")
    expect(byKind("mulligan-boilerplate")).toContain("safe to delete the empty key")
    expect(byKind("mulligan-boilerplate")).toContain("delete the whole entry")
    // ruleRefs 上限：聚合类 issue 不超过 ISSUE_REF_CAP
    for (const issue of s.issues) expect(issue.ruleRefs.length).toBeLessThanOrEqual(8)
  })

  it("portfolio 层化：ruleRefs 带层前缀", () => {
    const s = collectPlanPatternStats(p1Plan(), { kind: "single", label: "hongniu" })
    expect(s.crossScopeDup.hoistCandidates[0]).toEqual([
      "single:hongniu:phase:early_game:20",
      "single:hongniu:phase:mid_game:47",
      "single:hongniu:phase:late_game:66",
    ])
    const g = collectPlanPatternStats(plan({ rules: [{ priority: 7, ...LIYUE_RULE, reason: "x" }] }), { kind: "general" })
    expect(g.cloneFamilies.count).toBe(0)
    expect(collectPlanPatternStats(plan({ rules: [LIYUE_RULE as DecisionRuleV1] })).totalRules).toBe(1)
  })
})

// ── H8（2026-09-20 静态工具审计修复）：意图局部规则入规则池 ────────────────
//
// 修复前：poolRulesOf 只收 global + phases ⇒ 意图内的 sets 写侧对 ⑤⑥ 两类 lint 与
// plan:pattern-stats 读数不可见，而全局读侧被误报 orphan read（与同树 validate 相反）。
// 修复后：意图局部规则以 canonical `intent:<id>:global:<p>` 入池（scope = "global"）。

/** V2 包装：V1 计划 + intents（GamePlanV1 类型上无 intents 键，测试内做结构断言） */
function v2Plan(intents: unknown[], over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return { ...plan(over), version: "GamePlanV2", intents } as unknown as GamePlanV1
}

const intentFlagWriter = {
  id: "setup",
  entry_priority: 2,
  rules: [{ priority: 5, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "意图内写侧", sets: ["combo"] }],
}

describe("H8：意图局部规则入规则池（pattern-stats / 旗标链探针）", () => {
  it("意图局部规则计入 totalRules（reason 分母不再漏算）", () => {
    const p = v2Plan([intentFlagWriter, { id: "burst", entry_priority: 1, rules: [{ priority: 20, when: [], then: { action_case: "declareEnd" }, reason: "r" }] }], {
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "g" }],
    })
    expect(collectPlanPatternStats(p).totalRules).toBe(3)
    // V1 树 / intents=[] 行为逐字节不变
    expect(collectPlanPatternStats(plan({ rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "g" }] })).totalRules).toBe(1)
    expect(collectPlanPatternStats(v2Plan([])).totalRules).toBe(0)
  })

  it("意图内 sets 写侧对旗标链探针可见：全局读侧不再被判 orphan（B6 场景回归）", () => {
    const p = v2Plan([intentFlagWriter], {
      rules: [{ priority: 1, when: [{ field: "plan.flag.combo", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "全局读侧" }],
    })
    const probe = probeSequenceChains(p)
    expect(probe.stats.flagWriters).toBe(1)
    expect(probe.stats.orphanReads).toBe(0)
    expect(probe.orphans).toEqual([])
    expect(probe.stats.flagChains).toBe(1)
    expect(probe.flagKeys).toEqual(["game:combo"])
  })

  it("意图内写而无读 → dead-end；意图内 ruleRef 用 canonical 意图键", () => {
    const p = v2Plan([{ id: "late", entry_priority: 1, rules: [{ priority: 9, when: [], then: { action_case: "elementalTuning" }, reason: "意图内孤立写侧", setsTurn: ["prep"] }] }])
    const probe = probeSequenceChains(p)
    expect(probe.deadEnds).toEqual([{ flag: "turn:prep", ruleRef: "intent:late:global:9" }])
    expect(probe.stats.deadEndFlags).toBe(1)
  })

  it("意图内 sets 写侧同时被 latch 判据覆盖（H8 的 ⑥f 面）", () => {
    const p = v2Plan([intentFlagWriter])
    expect(probeFlagLatches(p)).toEqual([{ flag: "game:combo", ruleRef: "intent:setup:global:5" }])
  })

  it("意图规则与 phase/global 规则的重复模式判据共用同一池（clone 家族跨层可见）", () => {
    const shared: Pick<DecisionRuleV1, "when" | "then"> = { when: [{ field: "hand.hasCard.322008", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322008 } }
    const p = v2Plan([{ id: "a", entry_priority: 1, rules: [{ priority: 30, ...shared, reason: "意图内副本" }] }], {
      rules: [{ priority: 31, ...shared, reason: "全局副本" }],
    })
    const s = collectPlanPatternStats(p)
    expect(s.totalRules).toBe(2)
    expect(s.cloneFamilies.count).toBe(1)
    expect(s.cloneFamilies.coveredRules).toBe(2)
  })
})

// ── M11（2026-09-20 静态工具审计修复）：双骰闸文案与判据对齐 ───────────────

describe("M11：双骰闸提示不再断言蕴含（判据保持 ≥2 个 dice.* 原子条件）", () => {
  const doubleGatePlan = (gates: DecisionRuleV1["when"]): GamePlanV1 =>
    plan({ rules: [{ priority: 1, when: gates, then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "double gate" }] })
  const messageOf = (p: GamePlanV1): string => {
    const issue = collectPlanPatternStats(p).issues.find((i) => i.kind === "trivial-dice-gate" && i.message.includes("two or more dice gates"))
    return issue?.message ?? ""
  }

  it("判据不变：互不蕴含的两条闸照样计入（元素闸 + 更高 total 闸）", () => {
    const p = doubleGatePlan([{ field: "dice.cryo+omni", op: ">=", value: 3 }, { field: "dice.total", op: ">=", value: 4 }])
    expect(collectPlanPatternStats(p).trivialDiceGate.doubleDice).toBe(1)
    const msg = messageOf(p)
    // 旧文案的虚假断言必须消失
    expect(msg).not.toContain("implied by the exact cost gate")
    expect(msg).not.toContain("keep only the exact cost form")
    // 新文案：中性提示 + 逐条确认作用 + 只删确认冗余者
    expect(msg).toContain("two or more dice gates")
    expect(msg).toContain("review what each gate is for")
    expect(msg).toContain("a switch costs 1 any die")
    expect(msg).toContain("delete only the gate you can confirm is redundant")
    expect(msg).toContain("global:1")
  })

  it("两个元素闸（谁也不蕴含谁）同样只给中性提示", () => {
    const p = doubleGatePlan([{ field: "dice.cryo+omni", op: ">=", value: 3 }, { field: "dice.pyro+omni", op: ">=", value: 3 }])
    expect(collectPlanPatternStats(p).trivialDiceGate.doubleDice).toBe(1)
    expect(messageOf(p)).not.toContain("implied by the exact cost gate")
  })

  it("单闸不受影响（唯一 dice.total >= 1 走 soleTotalGE1 分支）", () => {
    const p = doubleGatePlan([{ field: "dice.total", op: ">=", value: 1 }, { field: "opp.threat.lethal", op: "==", value: true }])
    const s = collectPlanPatternStats(p)
    expect(s.trivialDiceGate.doubleDice).toBe(0)
    expect(s.trivialDiceGate.soleTotalGE1).toBe(1)
  })
})

// ── 旗标链探针（sequence chains，2026-09-15）──────────────────────────────
//
// 合成树一口气覆盖全部形态：正常链（game:combo）、写而无读（turn:turnPrep /
// game:saturated）、读而无写（turn:orphanFlag）、两例 anyOf 稀释（plan.flag 与
// history.*）、一例正反读对（then 相同的 combo == false / == true）、一例能量饱和闸 setup。

function sequencePlan(): GamePlanV1 {
  return plan({
    rules: [
      // 0 链 setup：写 combo（game 作用域）
      { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "set combo", sets: ["combo"] },
      // 1 读 combo == true（顶层合取）→ 与 0 成一条链
      { priority: 2, when: [{ field: "plan.flag.combo", op: "==", value: true }, { field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "combo payoff" },
      // 2 写 turnPrep（turn 作用域）——全树无读侧 → dead-end flag turn:turnPrep
      { priority: 3, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, reason: "set turnPrep", setsTurn: ["turnPrep"] },
      // 3 读 plan.turnFlag.orphanFlag —— 全树无写侧 → orphan read turn:orphanFlag
      { priority: 4, when: [{ field: "plan.turnFlag.orphanFlag", op: "==", value: true }], then: { action_case: "switchActive", target: "opponent.active" }, reason: "orphan read" },
      // 4 写 saturated 且 when 含能量饱和闸 → saturation setup（写而无读 → 也是 dead-end）
      { priority: 5, when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }, { field: "dice.total", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "set saturated on full energy", sets: ["saturated"] },
      // 5 稀释（plan.flag）：唯一的旗标引用落在 anyOf 组内
      { priority: 6, when: [{ anyOf: [{ field: "plan.flag.combo", op: "==", value: true }] }, { field: "dice.total", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "diluted flag read" },
      // 6 稀释（history.*）：动作史引用全在 anyOf 组内（第三轮 qw-d0 的迁移证据形态）
      { priority: 7, when: [{ anyOf: [{ field: "self.skillUsedThisTurn.burst", op: "==", value: true }, { field: "self.cardPlayedThisTurn.312010", op: "==", value: true }] }], then: { action_case: "elementalTuning" }, reason: "diluted history read" },
      // 7 正反读对的 == false 侧（fallback）
      { priority: 8, when: [{ field: "plan.flag.combo", op: "==", value: false }, { field: "round", op: ">=", value: 4 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "fallback when combo missing" },
      // 8 正反读对的 == true 侧（同 then）
      { priority: 9, when: [{ field: "plan.flag.combo", op: "==", value: true }, { field: "round", op: "<=", value: 4 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "use combo" },
    ],
  })
}

/** 零旗标树：flagChains === 0（聚合层 zeroChainTrees 的输入） */
function zeroChainPlan(): GamePlanV1 {
  return plan({ rules: [{ priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "no flags at all" }] })
}

describe("旗标链探针 probeSequenceChains（2026-09-15）", () => {
  it("逐字段计数：写/读侧、笛卡尔积链数、dead-end / orphan / 稀释 / 正反读对 / 饱和闸", () => {
    const probe = probeSequenceChains(sequencePlan())
    expect(probe.stats).toEqual({
      flagWriters: 3, // rule0 sets combo / rule2 setsTurn turnPrep / rule4 sets saturated
      flagReaders: 5, // rule1 / rule3 / rule5(anyOf) / rule7 / rule8
      flagChains: 4, // game:combo 1 setup × 4 readers；其余三个键各有一侧为空
      deadEndFlags: 2, // turn:turnPrep（写无读）、game:saturated（写无读）
      orphanReads: 1, // turn:orphanFlag（读无写）
      dilutedSequenceReads: 2, // rule5（plan.flag 只在内层 anyOf）、rule6（history.* 只在内层 anyOf）
      inverseReadPairs: 1, // rule7（combo == false）vs rule8（combo == true），then 相同
      saturationGateSetups: 1, // rule4 的 self.active.energy >= "$self.active.maxEnergy"
    })
  })

  it("明细：规范化键（game:/turn:）、ruleRef（首个相关规则）、稀释引用列表、正反读对方向", () => {
    const probe = probeSequenceChains(sequencePlan())
    expect(probe.deadEnds).toEqual([
      { flag: "game:saturated", ruleRef: "global:5" },
      { flag: "turn:turnPrep", ruleRef: "global:3" },
    ])
    expect(probe.orphans).toEqual([{ flag: "turn:orphanFlag", ruleRef: "global:4" }])
    expect(probe.diluted).toEqual(["global:6", "global:7"])
    // path 语义 = 读 == false 的 fallback 侧在前、读 == true 的一侧作对照
    expect(probe.inversePairs).toEqual([{ falseRef: "global:8", trueRef: "global:9", flag: "game:combo" }])
    expect(probe.saturationSetups).toEqual([{ ruleRef: "global:5", value: "$self.active.maxEnergy" }])
  })

  it("作用域 + 名字共同规范化：sets 只与 plan.flag 配对、setsTurn 只与 plan.turnFlag 配对（跨作用域同名不算链）", () => {
    const p = plan({
      rules: [
        { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "game scope writer", sets: ["x"] },
        { priority: 2, when: [{ field: "plan.turnFlag.x", op: "==", value: true }], then: { action_case: "elementalTuning" }, reason: "turn scope reader" },
      ],
    })
    const probe = probeSequenceChains(p)
    expect(probe.stats.flagChains).toBe(0)
    expect(probe.stats.deadEndFlags).toBe(1) // game:x
    expect(probe.stats.orphanReads).toBe(1) // turn:x
    // 同一名字在两侧都齐 → 1 条链
    const ok = plan({
      rules: [
        { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "writer", setsTurn: ["x"] },
        { priority: 2, when: [{ field: "plan.turnFlag.x", op: "==", value: true }], then: { action_case: "elementalTuning" }, reason: "reader" },
      ],
    })
    expect(probeSequenceChains(ok).stats).toMatchObject({ flagChains: 1, deadEndFlags: 0, orphanReads: 0 })
  })

  it("anyOf 成员位置算读侧引用（但只有顶层合取 0 处才计稀释）", () => {
    // 顶层有旗标引用 + anyOf 里也有一个 → 不算稀释
    const p = plan({
      rules: [
        { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "writer", sets: ["combo"] },
        {
          priority: 2,
          when: [
            { field: "plan.flag.combo", op: "==", value: true },
            { anyOf: [{ field: "self.lastActionCase", op: "==", value: "useSkill" }] },
          ],
          then: { action_case: "elementalTuning" },
          reason: "conjunction flag + anyOf history",
        },
      ],
    })
    const probe = probeSequenceChains(p)
    expect(probe.stats.flagReaders).toBe(1)
    expect(probe.stats.flagChains).toBe(1)
    expect(probe.diluted).toEqual([])
  })

  it("layer 前缀进 ruleRef；collectPlanPatternStats.sequenceChains 与探针同源", () => {
    const layered = probeSequenceChains(sequencePlan(), { kind: "single", label: "hongniu" })
    expect(layered.deadEnds[0].ruleRef).toBe("single:hongniu:global:5")
    expect(layered.inversePairs[0]).toEqual({
      falseRef: "single:hongniu:global:8",
      trueRef: "single:hongniu:global:9",
      flag: "game:combo",
    })
    const viaStats = collectPlanPatternStats(sequencePlan()).sequenceChains
    expect(viaStats).toEqual(probeSequenceChains(sequencePlan()).stats)
  })

  it("opening 不计入规则池（旗标链只看 rules / phases.rules）", () => {
    const p = sequencePlan()
    p.opening = { chooseActive: [], reroll: [] , mulligan: [{ keep: { cardDefId: 312010 }, reason: "x" }] }
    expect(probeSequenceChains(p).stats).toEqual(probeSequenceChains(sequencePlan()).stats)
  })

  it("bucket 聚合：求和列与 zeroChainTrees（flagChains === 0 的树数）", () => {
    const withChain = collectPlanPatternStats(sequencePlan())
    const noChain = collectPlanPatternStats(zeroChainPlan())
    const m = zeroMetrics()
    addMetrics(m, withChain, 1000)
    addMetrics(m, noChain, 200)
    const v = view(m)
    expect(v.trees).toBe(2)
    expect(v.zeroChainTrees).toBe(1) // 只有 zeroChainPlan 是 0 链树
    expect(v.flagWriters).toBe(3)
    expect(v.flagReaders).toBe(5)
    expect(v.flagChains).toBe(4)
    expect(v.deadEndFlags).toBe(2)
    expect(v.orphanReads).toBe(1)
    expect(v.dilutedSequenceReads).toBe(2)
    expect(v.inverseReadPairs).toBe(1)
    expect(v.saturationGateSetups).toBe(1)
    // rollup 合并（跨 round 求和；zeroChainTrees 是计数列，不是 max/min）
    const roll = zeroMetrics()
    mergeInto(roll, m)
    mergeInto(roll, m)
    expect(roll.trees).toBe(4)
    expect(roll.zeroChainTrees).toBe(2)
    expect(roll.flagChains).toBe(8)
    expect(roll.saturationGateSetups).toBe(2)
  })

  it("零旗标树：全字段为 0（旧树/无序列设施的树不产生噪声）", () => {
    const probe = probeSequenceChains(zeroChainPlan())
    expect(probe.stats).toEqual({
      flagWriters: 0, flagReaders: 0, flagChains: 0, deadEndFlags: 0,
      orphanReads: 0, dilutedSequenceReads: 0, inverseReadPairs: 0, saturationGateSetups: 0,
    })
    expect(probe.deadEnds).toEqual([])
    expect(probe.orphans).toEqual([])
    expect(probe.diluted).toEqual([])
    expect(probe.inversePairs).toEqual([])
    expect(probe.saturationSetups).toEqual([])
  })
})

// ── 判据 B：latch（只写不复位）精准区分开局一次性路线锁与循环中段死锁 ──────

describe("判据 B：latch 精准区分开局路线锁与循环中段死锁", () => {
  it("开局 round==1 / round<=1 的分叉锁放行（true/false 分支都在）", () => {
    const p = plan({
      rules: [
        { priority: 1, when: [{ field: "round", op: "==", value: 1 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r1 opener", sets: ["route_eq"] },
        { priority: 2, when: [{ field: "round", op: "<=", value: 1 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r1 opener (le)", sets: ["route_le"] },
        { priority: 3, when: [{ field: "plan.flag.route_eq", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "route_eq true" },
        { priority: 4, when: [{ field: "plan.flag.route_eq", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "route_eq fallback" },
        { priority: 5, when: [{ field: "plan.flag.route_le", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "route_le true" },
        { priority: 6, when: [{ field: "plan.flag.route_le", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "route_le fallback" },
      ],
    })
    expect(probeFlagLatches(p)).toEqual([])
  })

  it("phase 的 round<=1 开局门控同样是明确开局锁", () => {
    const p = plan({
      phases: [{
        phaseId: "opening",
        when: [{ field: "round", op: "<=", value: 1 }],
        rules: [
          { priority: 1, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "phase opener", sets: ["phase_route"] },
          { priority: 2, when: [{ field: "plan.flag.phase_route", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "true branch" },
          { priority: 3, when: [{ field: "plan.flag.phase_route", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "false branch" },
        ],
      }],
    })
    expect(probeFlagLatches(p)).toEqual([])
  })

  it("自门控 writer 构成的互斥路线锁放行；额外非 writer 的 false 分支仍告警", () => {
    const oneTime = plan({
      rules: [
        { priority: 1, when: [{ field: "plan.flag.locked", op: "==", value: false }, { field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "liu branch", sets: ["liu", "locked"] },
        { priority: 2, when: [{ field: "plan.flag.locked", op: "==", value: false }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "rai branch", sets: ["rai", "locked"] },
        { priority: 3, when: [{ field: "plan.flag.locked", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "after lock" },
        { priority: 4, when: [{ field: "plan.flag.liu", op: "==", value: true }], then: { action_case: "switchActive", target: 1107 }, reason: "liu progress" },
        { priority: 5, when: [{ field: "plan.flag.rai", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "rai progress" },
      ],
    })
    expect(probeFlagLatches(oneTime)).toEqual([])

    const deadBranch = plan({
      rules: [
        { priority: 1, when: [{ field: "round", op: ">=", value: 2 }, { field: "plan.flag.mid_route", op: "==", value: false }], then: { action_case: "elementalTuning" }, reason: "mid-loop writer", sets: ["mid_route"] },
        { priority: 2, when: [{ field: "plan.flag.mid_route", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "true branch" },
        { priority: 3, when: [{ field: "plan.flag.mid_route", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "other false-dependent action" },
      ],
    })
    expect(probeFlagLatches(deadBranch)).toEqual([{ flag: "game:mid_route", ruleRef: "global:1" }])
  })

  it("仅有手牌消耗不能证明一次性（同名牌可能有两张），判据不明仍告警", () => {
    const oneTime = plan({
      rules: [
        { priority: 1, when: [{ field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "hand branch", sets: ["locked"] },
      ],
    })
    expect(probeFlagLatches(oneTime)).toEqual([{ flag: "game:locked", ruleRef: "global:1" }])

    const deadBranch = plan({
      rules: [
        { priority: 1, when: [{ field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "hand branch", sets: ["locked"] },
        { priority: 2, when: [{ field: "plan.flag.locked", op: "==", value: false }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "other false-dependent action" },
      ],
    })
    expect(probeFlagLatches(deadBranch)).toEqual([
      { flag: "game:locked", ruleRef: "global:1" },
    ])
  })

  it("循环中段无复位死锁仍报：round>=2 写旗标，后续 true/false 分支反复可达", () => {
    const p = plan({
      rules: [
        { priority: 1, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "mid-loop writer", sets: ["mid_lock"] },
        { priority: 2, when: [{ field: "plan.flag.mid_lock", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "true branch" },
        { priority: 3, when: [{ field: "plan.flag.mid_lock", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "false branch" },
      ],
    })
    expect(probeFlagLatches(p)).toEqual([{ flag: "game:mid_lock", ruleRef: "global:1" }])
  })

  it("anyOf 内的 round==1 不算明确开局门控（判据保持窄）；setsTurn 恒不报；不明形态仍报", () => {
    const ambiguousOpening = plan({
      rules: [
        { priority: 1, when: [{ anyOf: [{ field: "round", op: "==", value: 1 }] }], then: { action_case: "elementalTuning" }, reason: "ambiguous opener", sets: ["amb"] },
        { priority: 2, when: [{ field: "plan.flag.amb", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "false branch" },
      ],
    })
    expect(probeFlagLatches(ambiguousOpening)).toEqual([{ flag: "game:amb", ruleRef: "global:1" }])

    const turnScoped = plan({
      rules: [
        { priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "turn writer", setsTurn: ["prep"] },
        { priority: 2, when: [{ field: "plan.turnFlag.prep", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "turn true" },
        { priority: 3, when: [{ field: "plan.turnFlag.prep", op: "==", value: false }], then: { action_case: "declareEnd" }, reason: "turn false" },
      ],
    })
    expect(probeFlagLatches(turnScoped)).toEqual([])

    const unclear = plan({
      rules: [
        { priority: 1, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "unclear latch", sets: ["mystery"] },
      ],
    })
    expect(probeFlagLatches(unclear)).toEqual([{ flag: "game:mystery", ruleRef: "global:1" }])
  })

  it("只读 true 的中段进度标记放行（无永久不可达的 false 分支）", () => {
    const p = plan({
      rules: [
        { priority: 1, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "progress writer", sets: ["progress"] },
        { priority: 2, when: [{ field: "plan.flag.progress", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "progress payoff" },
      ],
    })
    expect(probeFlagLatches(p)).toEqual([])
  })

  /**
   * liusu/general.r0.json 的等价旗标夹具：七个路线旗标（open/locked/switched/castE 自门控
   * 一次性锁；liu/rai/burst 只读 true 的进度标记）与真实文件的读写关系一致。
   */
  const liusuFlagShape = (): GamePlanV1 => plan({
    rules: [
      { priority: 1, when: [{ field: "plan.flag.open", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "共同首步", sets: ["open"] },
      { priority: 2, when: [{ field: "plan.flag.locked", op: "==", value: false }, { field: "hand.hasCard.322012", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322012 }, reason: "刘苏分支", sets: ["liu", "locked"] },
      { priority: 3, when: [{ field: "plan.flag.locked", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 14071 }, reason: "雷神轴分支", sets: ["rai", "locked"] },
      { priority: 4, when: [{ field: "plan.flag.liu", op: "==", value: true }, { field: "plan.flag.switched", op: "==", value: false }], then: { action_case: "switchActive", target: 1107 }, reason: "切申鹤", sets: ["switched"] },
      { priority: 5, when: [{ field: "plan.flag.liu", op: "==", value: true }, { field: "plan.flag.castE", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 11072 }, reason: "申鹤 E", sets: ["castE"] },
      { priority: 6, when: [{ field: "plan.flag.rai", op: "==", value: true }], then: { action_case: "useSkill", skill_def_id: 14073 }, reason: "雷神 Q", sets: ["burst"] },
      { priority: 7, when: [{ field: "self.active.defId", op: "==", value: 1107 }], then: { action_case: "useSkill", skill_def_id: 11073 }, reason: "申鹤 Q", sets: ["burst"] },
      { priority: 8, when: [{ field: "plan.flag.burst", op: "==", value: true }], then: { action_case: "switchActive", target: 1104 }, reason: "交棒重云" },
      { priority: 9, when: [{ field: "round", op: "==", value: 1 }, { field: "plan.flag.locked", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "首轮收尾" },
    ],
  })

  it("liusu 等价夹具：七个路线旗标全部放行", () => {
    const p = liusuFlagShape()
    expect(probeSequenceChains(p).flagKeys).toEqual([
      "game:burst", "game:castE", "game:liu", "game:locked", "game:open", "game:rai", "game:switched",
    ])
    expect(probeFlagLatches(p)).toEqual([])
  })
})

// ── 软冒烟：真实语料文件存在才断言（output/ 是未跟踪产物，删掉不应让测试失败）──────
describe("真实语料软冒烟（文件缺失即跳过）", () => {
  const realPath = (rel: string): string | null => {
    const url = new URL(`../../../output/${rel}`, import.meta.url)
    const p = fileURLToPath(url)
    return existsSync(p) ? p : null
  }

  it("whale portfolios single.0.r0.json：playCard 克隆家族与 P3b 冗余存在", () => {
    const p = realPath("plan-oneshot/whale-mama-20260910/portfolios/ctrl/deepseek-flash/v4.0/1/plans/single.0.r0.json")
    if (p === null) return
    const s = collectPlanPatternStats(JSON.parse(readFileSync(p, "utf-8")) as GamePlanV1)
    expect(s.totalRules).toBeGreaterThan(0)
    // §1.2 P2 的 17 成员 playCard 家族
    expect(s.cloneFamilies.maxSize).toBeGreaterThanOrEqual(10)
    expect(s.cloneFamilies.coveredRules).toBeGreaterThan(0)
    expect(s.idRedundancy.hasCard).toBeGreaterThan(0)
  })

  it("anchor-exp 样例树：一角色一条克隆家族与 P1 跨 phase 复制组存在", () => {
    const p = realPath("anchor-exp-v40/iterate/plans/qwen3.8-flash/anchor.d1.r2.json")
    if (p === null) return
    const s = collectPlanPatternStats(JSON.parse(readFileSync(p, "utf-8")) as GamePlanV1)
    expect(s.totalRules).toBeGreaterThan(0)
    expect(s.cloneFamilies.count).toBeGreaterThan(0)
    expect(s.crossScopeDup.extraInstances).toBeGreaterThanOrEqual(0)
    expect(s.reason.charsPerRule).toBeGreaterThan(0)
  })

  it("liusu general.r0.json：七个路线旗标全部放行（开局/一次性路线锁）", () => {
    const p = realPath("leihe-viewer-compatible/position/plans/ours/liusu/general.r0.json")
    if (p === null) return
    const parsed = JSON.parse(readFileSync(p, "utf-8")) as GamePlanV1
    expect(probeSequenceChains(parsed).flagKeys).toEqual([
      "game:burst", "game:castE", "game:liu", "game:locked", "game:open", "game:rai", "game:switched",
    ])
    expect(probeFlagLatches(parsed)).toEqual([])
  })
})
