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
 * repetition-section 测试：注入段形态（设计文档 §2.3 模板逐行）。
 * 用真实 collectPlanPatternStats 产出统计（合成最小计划），只钉渲染口径。
 */

import { describe, expect, it } from "vitest"
import { collectPlanPatternStats } from "../pattern-stats.js"
import { formatRepetitionSection } from "./repetition-section.js"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"

function plan(over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "section00001",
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

const DUPLICATED: Pick<DecisionRuleV1, "when" | "then"> = {
  when: [
    { field: "hand.hasCard.322008", op: "==", value: true },
    { field: "self.supports.count", op: "<=", value: 3 },
  ],
  then: { action_case: "playCard", card_def_id: 322008 },
}

function threePhasePlan(): GamePlanV1 {
  return plan({
    phases: [
      { phaseId: "early_game", when: [], rules: [{ priority: 20, ...DUPLICATED, reason: "r0" }] },
      { phaseId: "mid_game", when: [], rules: [{ priority: 47, ...DUPLICATED, reason: "r1" }] },
      { phaseId: "late_game", when: [], rules: [{ priority: 66, ...DUPLICATED, reason: "r2" }] },
    ],
    rules: [
      { priority: 80, when: [{ field: "dice.total", op: ">=", value: 1 }, { field: "opp.threat.lethal", op: "==", value: true }], then: { action_case: "switchActive", target: "opponent.active" }, reason: "defensive switch" },
      { priority: 82, when: [{ field: "dice.total", op: ">=", value: 3 }, { field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "double gate" },
    ] as DecisionRuleV1[],
  })
}

/** P1b 样例：同 then，early_game 的 when 是 mid_game 的 when 的真子集（跨 scope） */
function subsetPairPlan(): GamePlanV1 {
  return plan({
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
}

describe("formatRepetitionSection", () => {
  it("单树：模板六行 + hoist 示例 + 收尾要求", () => {
    const s = collectPlanPatternStats(threePhasePlan())
    const text = formatRepetitionSection([{ label: null, stats: s }])
    expect(text.startsWith("# Repetition stats (pure mechanical structural counts over the base plan; ruleRefs use the same keys as trace/ruleVerdicts)")).toBe(true)
    expect(text).toContain("- Cross-scope duplicates: 1 groups, 2 extra rule instances (delete the copies, keep ONE scope):")
    expect(text).toContain("  - phase:early_game:20 = phase:mid_game:47 = phase:late_game:66 (identical when+then; hoist to ONE global rule, or keep only the phase where its conditions differ)")
    expect(text).toMatch(/- Clone families \(same rule modulo character\/card id\): \d+ families covering \d+ of \d+ rules; largest family \(\d+ members\):/)
    expect(text).toMatch(/- Id redundancy \(zero-risk deletions\): \d+ rules carry self\.active\.defId == X while then\.skill_def_id already pins skill X\*; \d+ playCard rules repeat hand\.hasCard\.X == true/)
    expect(text).toMatch(/- Trivial dice gates: 1 rules gate on dice\.total >= 1 as their only dice condition \(zero selectivity — candidates are already validity-filtered\); 1 rules carry two or more dice gates — review what each gate is for \(the exact-cost form budgets the action, while a dice\.total \/ dice\.omni gate may be reserving dice for a switch, which costs 1 any die\) and delete only the ones you can confirm are redundant/)
    expect(text).toContain("- Mulligan boilerplate: 0 entries carry an empty keep/toss {} counterpart (drop the empty key; if that leaves the entry with no keep/toss selector, drop the whole entry)")
    expect(text).toMatch(/- Reason volume: \d+ chars over 5 rules \(\d+\.\d chars\/rule, \d+\.\d% of plan bytes\)\. Reasons must not grow across revisions\./)
    expect(text).toContain("Treat every line above as a compression issue to fix in this revision")
    expect(text).toContain("falsifiableClaim")
  })

  it("P1b 真子集对：有对时渲染一行（含示例），零对时不显示", () => {
    const withPairs = formatRepetitionSection([{ label: null, stats: collectPlanPatternStats(subsetPairPlan()) }])
    expect(withPairs).toContain(
      "- Same-then subset pairs across scopes: 1 pairs (e.g. phase:early_game:200 ⊆ phase:mid_game:300) — one when is a strict subset of the other with an identical then, so the pair duplicates one behaviour and differs only by the extra conditions; merge into ONE rule or differentiate the narrower conditions (check first-match order before merging)",
    )
    // 零对：该行不出现（与 P1 示例行的条件渲染同口径）
    const noPairs = formatRepetitionSection([{ label: null, stats: collectPlanPatternStats(threePhasePlan()) }])
    expect(noPairs).not.toContain("Same-then subset pairs")
    // 但真子集对存在时收尾仍是"修一轮"要求
    expect(withPairs).toContain("Treat every line above as a compression issue to fix in this revision")
  })

  it("portfolio 多层：按层分节 + 层前缀 ruleRefs", () => {
    const g = collectPlanPatternStats(plan({
      rules: [{ priority: 5, when: [{ field: "dice.total", op: ">=", value: 1 }, { field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "g" }],
    }), { kind: "general" })
    const s = collectPlanPatternStats(threePhasePlan(), { kind: "single", label: "hongniu" })
    const text = formatRepetitionSection([
      { label: "general", stats: g },
      { label: "hongniu", stats: s },
    ])
    expect(text).toContain("; one section per layer)")
    expect(text).toContain("## Layer: general (1 rules)")
    expect(text).toContain("## Layer: hongniu (5 rules)")
    expect(text).toContain("single:hongniu:phase:early_game:20 = single:hongniu:phase:mid_game:47")
  })

  it("无冗余：收尾改为鼓励句，--patch 追加预算提示", () => {
    const s = collectPlanPatternStats(plan({
      rules: [
        { priority: 1, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "clean rule" },
      ],
    }))
    const text = formatRepetitionSection([{ label: null, stats: s }])
    expect(text).toContain("No mechanically-detected redundancy in the base plan")
    expect(text).not.toContain("Treat every line above as a compression issue")
    const patched = formatRepetitionSection([{ label: null, stats: s }], { patch: true })
    expect(patched).toContain("In patch mode a duplicate group / clone family costs at most ONE add")
  })

  it("空计划（0 规则）不崩", () => {
    const s = collectPlanPatternStats(plan())
    const text = formatRepetitionSection([{ label: null, stats: s }])
    expect(text).toContain("0 chars over 0 rules (0.0 chars/rule, 0.0% of plan bytes)")
  })

  // H8（2026-09-20 静态工具审计修复）：意图局部规则入统计池 ⇒ 段内规则总数/冗余计数
  // 覆盖 GamePlanV2 的 intents[].rules（修复前该批规则对压缩提示完全不可见）。
  it("H8：意图局部规则计入规则总数与克隆家族（V2 树不再漏算）", () => {
    const shared = { when: [{ field: "hand.hasCard.322008", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322008 } }
    const v2 = {
      ...plan({
        rules: [{ priority: 31, ...shared, reason: "全局副本" }] as DecisionRuleV1[],
      }),
      version: "GamePlanV2",
      intents: [{ id: "setup", entry_priority: 1, rules: [{ priority: 30, ...shared, reason: "意图内副本" }] }],
    } as unknown as GamePlanV1
    const text = formatRepetitionSection([{ label: null, stats: collectPlanPatternStats(v2) }])
    expect(text).toContain("over 2 rules")
    expect(text).toContain("intent:setup:global:30")
  })
})
