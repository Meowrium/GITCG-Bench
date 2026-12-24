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
  attributionOfOrdered,
  combinedChain,
  parseInsertBeforeAnchor,
  portfolioCrossLayerIssues,
  SINGLE_FIRST_MOVE_BASIS_MARKER,
  type ChainPlanView,
} from "./rule-chain.js"

const rule = (priority: number, insertBefore?: string) => ({
  priority,
  ...(insertBefore !== undefined ? { insertBefore } : {}),
  then: { action_case: "declareEnd" as const },
  reason: `r${priority}`,
})

const makePlan = (rules: ReturnType<typeof rule>[], phases: ChainPlanView["phases"] = []): ChainPlanView => ({
  rules,
  phases,
})

describe("rule-chain: combinedChain & insertBefore", () => {
  it("parseInsertBeforeAnchor accepts global:<p>, phase:<id>:<p>, and intent:<id>:<p> and rejects others", () => {
    expect(parseInsertBeforeAnchor("global:29")).toEqual({ scope: "global", priority: 29 })
    expect(parseInsertBeforeAnchor("global:29.5")).toEqual({ scope: "global", priority: 29.5 })
    expect(parseInsertBeforeAnchor("phase:mid_game:3")).toEqual({ scope: "phase", phaseId: "mid_game", priority: 3 })
    expect(parseInsertBeforeAnchor("intent:setup_oz:4")).toEqual({ scope: "intent", intentId: "setup_oz", priority: 4 })
    expect(parseInsertBeforeAnchor("general:global:5")).toBeNull()
    expect(parseInsertBeforeAnchor("global:-1")).toBeNull()
    expect(parseInsertBeforeAnchor("global:")).toBeNull()
    expect(parseInsertBeforeAnchor(123)).toBeNull()
  })

  it("without insertBefore, D1=A puts all Single rules before all General rules", () => {
    const general = makePlan([rule(1), rule(10), rule(30)])
    const single = makePlan([rule(500)])
    const chain = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "single:500",
      "general:1",
      "general:10",
      "general:30",
    ])
  })

  it("splices anchored Single rules before target General priority while keeping unanchored rules at top", () => {
    const general = makePlan([rule(1), rule(10), rule(29), rule(40)])
    const single = makePlan([
      rule(1), // unanchored -> top
      rule(2, "global:29"),
      rule(3, "global:29"),
      rule(4, "global:25"), // no exact 25 -> before 29
      rule(5, "global:99"), // > max -> end of general
    ])
    const chain = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "single:1",
      "general:1",
      "general:10",
      "single:2",
      "single:3",
      "single:4",
      "general:29",
      "general:40",
      "single:5",
    ])
    // Anchored single rules retain layerIndex 0 (single's context)
    expect(chain.find((x) => x.rule.layer === "single" && x.rule.priority === 2)?.layerIndex).toBe(0)
    expect(chain.find((x) => x.rule.layer === "general" && x.rule.priority === 1)?.layerIndex).toBe(1)
  })

  it("handles phase:<id>:<p> anchoring when General phase is active vs inactive", () => {
    const general = makePlan(
      [rule(10)],
      [{ phaseId: "mid_game", when: [], rules: [rule(1), rule(5)] }],
    )
    const single = makePlan([
      rule(2, "phase:mid_game:5"),
      rule(3, "phase:mid_game:9"), // after last rule of mid_game (before global:10)
    ])
    const active = combinedChain([
      { plan: single, layer: "single", layerLabel: "a", activePhase: null },
      { plan: general, layer: "general", activePhase: "mid_game" },
    ])
    expect(active.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "general:phase:1",
      "single:global:2",
      "general:phase:5",
      "single:global:3",
      "general:global:10",
    ])

    const inactive = combinedChain([
      { plan: single, layer: "single", layerLabel: "a", activePhase: null },
      { plan: general, layer: "general", activePhase: null },
    ])
    expect(inactive.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "general:global:10",
    ])
  })

  it("handles intent:<id>:<p> anchoring into General localRules when General intent is active vs inactive", () => {
    const general = makePlan([rule(10)])
    const single = makePlan([
      rule(2, "intent:setup_oz:5"),
      rule(3, "intent:setup_oz:9"),
    ])
    const active = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general", intentId: "setup_oz", localRules: [rule(1), rule(5)] },
    ])
    expect(active.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "single:2",
      "intent:5",
      "single:3",
      "general:10",
    ])

    const otherIntent = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general", intentId: "burst_push", localRules: [rule(1)] },
    ])
    expect(otherIntent.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "general:10",
    ])

    const noIntent = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(noIntent.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "general:10",
    ])
  })
})

// ── WP1：跨层防截胡 + 首发依据校验 ───────────────────────────────────────────
describe("WP1 跨层防截胡：evolutionV3 下 Single 无锚点规则不再抢在 General head 之前", () => {
  const generalWithIntent = (): ChainPlanView => makePlan([rule(10), rule(50)])

  it("缺省（不传开关）逐字节等于旧层主序：single 整层在 general 整层之前", () => {
    const chain = combinedChain([
      { plan: makePlan([rule(500)]), layer: "single", layerLabel: "a" },
      { plan: generalWithIntent(), layer: "general", intentId: "setup", localRules: [rule(1), rule(2)] },
    ])
    // 旧 D1=A：single.head + single.floor + general.head + general.floor
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "single:500",
      "intent:1",
      "intent:2",
      "general:10",
      "general:50",
    ])
  })

  it("V3：Single head → General head → Single floor → General floor（无 Single head 时即下式）", () => {
    const chain = combinedChain([
      { plan: makePlan([rule(500)]), layer: "single", layerLabel: "a" },
      { plan: generalWithIntent(), layer: "general", intentId: "setup", localRules: [rule(1), rule(2)] },
    ], { evolutionV3: true })
    // 唯一差别 = single:500 从句首挪到 general head 之后
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "intent:2",
      "single:500",
      "general:10",
      "general:50",
    ])
  })

  it("V3：General 活跃意图序列整体先于 Single 无锚点规则；General floor 仍在其后", () => {
    const oldOrder = combinedChain([
      { plan: makePlan([rule(500)]), layer: "single", layerLabel: "a" },
      { plan: generalWithIntent(), layer: "general", intentId: "setup", localRules: [rule(1), rule(2)], scriptSteps: [{ index: 0, step: { then: { action_case: "declareEnd" }, reason: "s0" } }] },
    ])
    const v3Order = combinedChain([
      { plan: makePlan([rule(500)]), layer: "single", layerLabel: "a" },
      { plan: generalWithIntent(), layer: "general", intentId: "setup", localRules: [rule(1), rule(2)], scriptSteps: [{ index: 0, step: { then: { action_case: "declareEnd" }, reason: "s0" } }] },
    ], { evolutionV3: true })
    // 旧：single 抢在脚本步与局部规则之前
    expect(oldOrder.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "single:global:500",
      "intent:script:0",
      "intent:global:1",
      "intent:global:2",
      "general:global:10",
      "general:global:50",
    ])
    // V3：General head（脚本步 + 局部规则）先跑完，single 才轮到；general floor 仍在其后
    expect(v3Order.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "intent:script:0",
      "intent:global:1",
      "intent:global:2",
      "single:global:500",
      "general:global:10",
      "general:global:50",
    ])
  })

  it("V3：显式 insertBefore 锚点照旧精确插入（含 General head 的 intent 锚点）", () => {
    const chain = combinedChain([
      { plan: makePlan([rule(7, "global:50"), rule(600)]), layer: "single", layerLabel: "a" },
      { plan: generalWithIntent(), layer: "general", intentId: "setup", localRules: [rule(1), rule(2)] },
    ], { evolutionV3: true })
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "intent:2",
      "single:600",
      "general:10",
      "single:7",
      "general:50",
    ])
  })

  it("V3：General 无意图层时 single 规则仍排在 general floor 之前（层主序不回退）", () => {
    const chain = combinedChain([
      { plan: makePlan([rule(500)]), layer: "single", layerLabel: "a" },
      { plan: makePlan([rule(10)]), layer: "general" },
    ], { evolutionV3: true })
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual(["single:500", "general:10"])
  })

  it("V3：general-only 层化链与旧单树链不受开关影响", () => {
    const generalOnly = combinedChain([{ plan: makePlan([rule(10)]), layer: "general" }], { evolutionV3: true })
    expect(generalOnly.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual(["general:10"])
    // 旧单树（无层标注）⇒ layer 缺省，键不带任何前缀（旧行为）
    const singleTree = combinedChain([{ plan: makePlan([rule(10)]) }], { evolutionV3: true })
    expect(singleTree.map((x) => `${x.rule.layer ?? "none"}:${x.rule.priority}`)).toEqual(["none:10"])
  })

  it("V3：意图局部规则/脚本步挂归属层（intentOwner），非 V3 不挂", () => {
    const specs = [
      { plan: makePlan([rule(500)]), layer: "single" as const, layerLabel: "a" },
      { plan: makePlan([rule(10)]), layer: "general" as const, intentId: "setup", localRules: [rule(1)] },
    ]
    const v3 = combinedChain(specs, { evolutionV3: true })
    expect(v3.find((x) => x.rule.layer === "intent")?.intentOwner).toEqual({ layer: "general" })
    expect(attributionOfOrdered(v3.find((x) => x.rule.layer === "intent")!)).toEqual({ layer: "general" })
    expect(v3.find((x) => x.rule.layer === "single")?.intentOwner).toBeUndefined()
    const legacy = combinedChain(specs)
    expect(legacy.find((x) => x.rule.layer === "intent")?.intentOwner).toBeUndefined()
    expect(attributionOfOrdered(legacy.find((x) => x.rule.layer === "intent")!)).toEqual({ layer: "intent" })
    // single 层的意图局部规则挂 single 归属层（含 label）
    const singleIntents = combinedChain([
      { plan: makePlan([rule(9)]), layer: "single" as const, layerLabel: "hongniu", intentId: "setup", localRules: [rule(1)] },
      { plan: makePlan([rule(10)]), layer: "general" as const },
    ], { evolutionV3: true })
    expect(attributionOfOrdered(singleIntents.find((x) => x.rule.layer === "intent")!))
      .toEqual({ layer: "single", layerLabel: "hongniu" })
  })
})

// ── WP1：跨层防截胡 + 首发依据的可复用校验 ───────────────────────────────────
const chooseActive = (characterDefId: number, when?: unknown[], reason = "r") => ({
  characterDefId,
  ...(when !== undefined ? { when } : {}),
  reason,
})

const openingPlan = (chooseActiveRules: ReturnType<typeof chooseActive>[], rules: ReturnType<typeof rule>[] = [], intents?: unknown[]): ChainPlanView => ({
  rules,
  phases: [],
  opening: { chooseActive: chooseActiveRules, mulligan: [], reroll: [] },
  ...(intents !== undefined ? { intents } : {}),
} as unknown as ChainPlanView)

describe("WP1 portfolioCrossLayerIssues：跨层防截胡 + 首发依据（机械判据）", () => {
  it("General 声明 intents 且 Single floor 规则无 insertBefore ⇒ 报防截胡（仅 V3 未开启时）", () => {
    const input = {
      general: openingPlan([], [rule(10)], [{ id: "setup", entry_priority: 1, entry_when: [], rules: [] }]),
      singles: [{ label: "hongniu", plan: openingPlan([], [rule(500), rule(600, "global:10")]) }],
    }
    const legacy = portfolioCrossLayerIssues(input)
    expect(legacy.map((i) => i.code)).toEqual(["single-unanchored-preempts-general-intent"])
    expect(legacy[0]).toMatchObject({ layerLabel: "single:hongniu", path: "rules[0]" })
    // V3 链序已把无锚点规则排到 General head 之后 ⇒ 不再报该条
    expect(portfolioCrossLayerIssues(input, { evolutionV3: true })).toEqual([])
  })

  it("General 无 intents ⇒ 不报防截胡（无活跃意图序列可截胡）", () => {
    const input = {
      general: openingPlan([], [rule(10)]),
      singles: [{ label: "a", plan: openingPlan([], [rule(500)]) }],
    }
    expect(portfolioCrossLayerIssues(input)).toEqual([])
  })

  it("insertBefore 锚点解析不到 ⇒ 报 single-insert-before-unresolved（与开关无关）", () => {
    const input = {
      general: openingPlan([], [rule(10)], [{ id: "setup", entry_priority: 1, entry_when: [], rules: [] }]),
      singles: [{
        label: "a",
        plan: openingPlan([], [
          rule(1, "intent:nope:5"), // intent 不存在
          rule(2, "phase:early_game:5"), // phase 不存在
          rule(3, "bogus_anchor"), // 语法坏
          rule(4, "global:10"), // 合法
          rule(5, "intent:setup:1"), // 合法（intent 存在）
        ]),
      }],
    }
    for (const opts of [undefined, { evolutionV3: true }]) {
      const issues = portfolioCrossLayerIssues(input, opts).filter((i) => i.code === "single-insert-before-unresolved")
      expect(issues.map((i) => i.path)).toEqual(["rules[0]", "rules[1]", "rules[2]"])
    }
  })

  it("Single 无条件改写首发 ⇒ single-first-move-unconditional", () => {
    const input = {
      general: openingPlan([chooseActive(1104)]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203)]) }],
    }
    const issues = portfolioCrossLayerIssues(input)
    expect(issues.map((i) => i.code)).toEqual(["single-first-move-unconditional"])
    expect(issues[0].path).toBe("opening.chooseActive[0]")
  })

  it("有条件但 reason 缺 counterfactual: 标记 ⇒ single-first-move-without-basis", () => {
    const when = [{ field: "self.hand.count", op: ">=", value: 3 }]
    const input = {
      general: openingPlan([chooseActive(1104)]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "just because")]) }],
    }
    const issues = portfolioCrossLayerIssues(input)
    expect(issues.map((i) => i.code)).toEqual(["single-first-move-without-basis"])
    expect(issues[0].message).toContain(SINGLE_FIRST_MOVE_BASIS_MARKER)
    // 标记是大小写敏感的原文
    const upper = { ...input, singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "Counterfactual: x")]) }] }
    expect(portfolioCrossLayerIssues(upper).map((i) => i.code)).toEqual(["single-first-move-without-basis"])
  })

  it("有标记但未点名 General 首发 ⇒ single-first-move-without-comparison；点名后无 issue", () => {
    const when = [{ field: "self.hand.count", op: ">=", value: 3 }]
    const vague = {
      general: openingPlan([chooseActive(1104)]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: tempo switch")]) }],
    }
    expect(portfolioCrossLayerIssues(vague).map((i) => i.code)).toEqual(["single-first-move-without-comparison"])
    const named = {
      general: openingPlan([chooseActive(1104)]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104 opening, switch to 2203")]) }],
    }
    expect(portfolioCrossLayerIssues(named)).toEqual([])
  })

  it("General 无 chooseActive ⇒ 不要求对照（无从对照）", () => {
    const when = [{ field: "self.hand.count", op: ">=", value: 3 }]
    const input = {
      general: openingPlan([]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: own hand ramp")]) }],
    }
    expect(portfolioCrossLayerIssues(input)).toEqual([])
  })

  it("与 General 完全相同 ⇒ single-first-move-duplicates-general（建议留空继承）", () => {
    const when = [{ field: "self.hand.count", op: ">=", value: 3 }]
    const input = {
      general: openingPlan([chooseActive(1104, when, "general")]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(1104, when, "counterfactual: vs general 1104")]) }],
    }
    expect(portfolioCrossLayerIssues(input).map((i) => i.code)).toEqual(["single-first-move-duplicates-general"])
  })


  it("【仅 V3】开局条件引用对手隐藏手牌/估计字段 ⇒ single-first-move-hidden-information（含 anyOf 成员展开）", () => {
    const hiddenWhens: unknown[][] = [
      [{ field: "opp.hand.hasCardP.333003", op: ">=", value: 0.3 }],
      [{ field: "opp.estimate.holdP.333003", op: ">=", value: 0.2 }],
      // 析取组里的成员同样要检查（anyOf 展开一层）
      [{ anyOf: [{ field: "self.hand.count", op: ">=", value: 2 }, { field: "opp.estimate.response.burst", op: ">=", value: 0.3 }] }],
    ]
    for (const when of hiddenWhens) {
      const input = {
        general: openingPlan([chooseActive(1104)]),
        singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104 opening")]) }],
      }
      const v3Codes = portfolioCrossLayerIssues(input, { evolutionV3: true }).map((i) => i.code)
      expect(v3Codes).toContain("single-first-move-hidden-information")
      // 旧臂判据面不变：不报这一类
      expect(portfolioCrossLayerIssues(input).map((i) => i.code)).not.toContain("single-first-move-hidden-information")
    }
  })

  it("【仅 V3】空对象 / 开局恒真原子 ⇒ single-first-move-vacuous-condition", () => {
    const vacuousWhens: unknown[][] = [
      [{}], // 空对象不是条件
      [{ field: "round", op: ">=", value: 1 }], // 开局即 R1 之前 ⇒ 恒真
      [{ field: "self.characters.1104.alive", op: "==", value: true }], // 开局全员存活
      [{ field: "self.characters.2203.alive", op: "==", value: true }], // 任选 rol defId 也算恒真 ⇒ 不算条件
      [{ field: "self.hand.count", op: ">=", value: 0 }], // 非负计数 >= 0
      [{ field: "dice.total", op: ">=", value: 0 }],
      [{ anyOf: [{}, { field: "round", op: ">=", value: 1 }] }], // 全组恒真
    ]
    for (const when of vacuousWhens) {
      const input = {
        general: openingPlan([chooseActive(1104)]),
        singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104 opening")]) }],
      }
      expect(portfolioCrossLayerIssues(input, { evolutionV3: true }).map((i) => i.code)).toContain(
        "single-first-move-vacuous-condition",
      )
      expect(portfolioCrossLayerIssues(input).map((i) => i.code)).not.toContain("single-first-move-vacuous-condition")
    }
  })

  it("【仅 V3】真实开局条件原样保留（己方关键牌 / 公开对手状态），不误报两类新码", () => {
    const realWhens: unknown[][] = [
      [{ field: "hand.hasCard.322012", op: "==", value: true }], // 己方关键牌
      [{ field: "self.hand.count", op: ">=", value: 2 }], // 己方手牌量（n>=1）
      [{ field: "opponent.active.defId", op: "==", value: 2203 }], // 公开对手出战角色
      [{ field: "opp.declaredEnd", op: "==", value: true }], // 公开对手已结束回合
      [{ field: "opp.threat.lethal", op: "==", value: true }], // 公开板面推导的威胁
      // 混合：一条恒真 + 一条真实 ⇒ 仍有有效条件（不报 vacuous）
      [{ field: "round", op: ">=", value: 1 }, { field: "hand.hasCard.322012", op: "==", value: true }],
      // anyOf 里有一条真实成员 ⇒ 不报 vacuous
      [{ anyOf: [{ field: "round", op: ">=", value: 1 }, { field: "opponent.active.defId", op: "==", value: 2203 }] }],
    ]
    for (const when of realWhens) {
      const input = {
        general: openingPlan([chooseActive(1104)]),
        singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104 opening")]) }],
      }
      const codes = portfolioCrossLayerIssues(input, { evolutionV3: true }).map((i) => i.code)
      expect(codes, JSON.stringify(when)).not.toContain("single-first-move-vacuous-condition")
      expect(codes, JSON.stringify(when)).not.toContain("single-first-move-hidden-information")
    }
  })

  it("【仅 V3】隐藏信息优先于恒真：一条隐藏 + 一条恒真 ⇒ 只报 hidden-information", () => {
    const when = [
      { field: "round", op: ">=", value: 1 },
      { field: "opp.estimate.holdP.333003", op: ">=", value: 0.2 },
    ]
    const input = {
      general: openingPlan([chooseActive(1104)]),
      singles: [{ label: "a", plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104 opening")]) }],
    }
    const codes = portfolioCrossLayerIssues(input, { evolutionV3: true }).map((i) => i.code)
    expect(codes).toContain("single-first-move-hidden-information")
    expect(codes).not.toContain("single-first-move-vacuous-condition")
  })

  it("无 issue 的一整组（有条件 + 有标记 + 点名对比 + 有锚点）恒为空", () => {
    const when = [{ field: "self.hand.count", op: ">=", value: 3 }]
    const input = {
      general: openingPlan([chooseActive(1104)], [rule(10)]),
      singles: [{
        label: "hongniu",
        plan: openingPlan([chooseActive(2203, when, "counterfactual: vs general 1104")], [rule(1, "global:10")]),
      }],
    }
    expect(portfolioCrossLayerIssues(input)).toEqual([])
    expect(portfolioCrossLayerIssues(input, { evolutionV3: true })).toEqual([])
  })

  it("never-throw：畸形树（opening / rules / intents 非预期形状）不抛", () => {
    const dirty = {
      general: { rules: [null, {}], phases: "nope", opening: { chooseActive: [null, { characterDefId: "x" }] } } as unknown as ChainPlanView,
      singles: [{ label: "a", plan: { rules: [null], opening: { chooseActive: "nope" } } as unknown as ChainPlanView }],
    }
    expect(() => portfolioCrossLayerIssues(dirty)).not.toThrow()
    expect(portfolioCrossLayerIssues(dirty)).toEqual([])
  })
})

describe("V3 策略消融：allowSingleDefaultOpener 与 independent 模式", () => {
  it("allowSingleDefaultOpener=true：允许末尾单条无 when 默认覆盖（仍须 counterfactual: + General defId），多条或不在末尾仍拒", () => {
    const general = openingPlan([chooseActive(1104)], [rule(10)])
    const validDefault = openingPlan([chooseActive(2203, [], "counterfactual: vs general 1104 opening")])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "a", plan: validDefault }] }, { evolutionV3: true, allowSingleDefaultOpener: true })).toEqual([])

    const notLast = openingPlan([
      chooseActive(2203, [], "counterfactual: vs general 1104 opening"),
      chooseActive(2201, [{ field: "hand.hasCard.322012", op: "==", value: true }], "counterfactual: vs general 1104 hand"),
    ])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "a", plan: notLast }] }, { evolutionV3: true, allowSingleDefaultOpener: true }).map((i) => i.code))
      .toContain("single-first-move-default-not-last")

    const twoDefaults = openingPlan([
      chooseActive(2203, [], "counterfactual: vs general 1104 a"),
      chooseActive(2201, [], "counterfactual: vs general 1104 b"),
    ])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "a", plan: twoDefaults }] }, { evolutionV3: true, allowSingleDefaultOpener: true }).map((i) => i.code))
      .toContain("single-first-move-multiple-defaults")

    const noCounterfactual = openingPlan([chooseActive(2203, [], "prefers 2203")])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "a", plan: noCounterfactual }] }, { evolutionV3: true, allowSingleDefaultOpener: true }).map((i) => i.code))
      .toContain("single-first-move-without-basis")
  })

  it("mode='independent'：禁 insertBefore、强制非空 opening.chooseActive、跳过 General 锚点/对比检查", () => {
    const general = openingPlan([chooseActive(1104)], [rule(10)])
    const validIndep = openingPlan([chooseActive(2203, [], "standalone opener")], [rule(5)])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "indep", plan: validIndep, mode: "independent" }] }, { evolutionV3: true })).toEqual([])

    const withAnchor = openingPlan([chooseActive(2203, [], "standalone opener")], [rule(5, "global:10")])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "indep", plan: withAnchor, mode: "independent" }] }, { evolutionV3: true }).map((i) => i.code))
      .toContain("single-independent-forbids-insert-before")

    const missingOpener = openingPlan([], [rule(5)])
    expect(portfolioCrossLayerIssues({ general, singles: [{ label: "indep", plan: missingOpener, mode: "independent" }] }, { evolutionV3: true }).map((i) => i.code))
      .toContain("single-independent-missing-opener")
  })
})

describe("Tier 0 全局反射层链序", () => {
  const withReflex = (priorities: number[]): ChainPlanView => ({
    ...makePlan([rule(50)]),
    version: "GamePlanV2",
    reflexRules: priorities.map((priority) => rule(priority)),
  })

  it("单层顺序为 reflex → script + intent.local → phase + global，reflex 内按 priority 稳定排序", () => {
    const chain = combinedChain([{
      plan: withReflex([20, 10]),
      intentId: "survive_lethal",
      localRules: [rule(2)],
      scriptSteps: [{ index: 0, step: { then: { action_case: "declareEnd" }, reason: "script" } }],
      activePhase: null,
    }])
    expect(chain.map((x) => `${x.rule.layer ?? "none"}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "none:reflex:10",
      "none:reflex:20",
      "intent:script:0",
      "intent:global:2",
      "none:global:50",
    ])
  })

  it("evolutionV3 保留 single/general 的 Tier 0 内层序，并让两层 reflex 都先于全部 Tier 1/2", () => {
    const specs = [
      {
        plan: withReflex([200]),
        layer: "single" as const,
        layerLabel: "a",
        intentId: "single_intent",
        localRules: [rule(1)],
      },
      {
        plan: withReflex([100]),
        layer: "general" as const,
        intentId: "general_intent",
        localRules: [rule(2)],
      },
    ]
    expect(combinedChain(specs, { evolutionV3: true }).map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "single:reflex:200",
      "general:reflex:100",
      "intent:global:1",
      "intent:global:2",
      "single:global:50",
      "general:global:50",
    ])
    expect(attributionOfOrdered(combinedChain(specs, { evolutionV3: true })[1])).toEqual({ layer: "general" })
  })

  it("未声明或空 reflexRules 时逐键保持旧链序", () => {
    const specs = [
      { plan: makePlan([rule(500)]), layer: "single" as const, layerLabel: "a" },
      { plan: makePlan([rule(10)]), layer: "general" as const, intentId: "open", localRules: [rule(1)] },
    ]
    const legacy = combinedChain(specs, { evolutionV3: true })
    const empty = combinedChain(specs.map((spec) => ({ ...spec, plan: { ...spec.plan, reflexRules: [] } })), { evolutionV3: true })
    expect(empty).toEqual(legacy)
  })

  it("V1 即使意外携带 reflexRules 也不执行该 V2 专有字段", () => {
    const v1 = { ...withReflex([1]), version: "GamePlanV1" }
    expect(combinedChain([{ plan: v1 }]).map((x) => x.rule.scope)).toEqual(["global"])
  })
})
