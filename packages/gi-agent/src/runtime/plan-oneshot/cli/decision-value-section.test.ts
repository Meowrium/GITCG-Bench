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
 * decision-value-section（C 层）单测：段落内容 = 离线报告对象，逐层归属与口径字句。
 *
 * 断言三件事：
 * 1. 段标题与结构恒在（T0 的「差集只落在声明段内」依赖固定标题）；
 * 2. 逐层、逐 `ruleKey`、`priority`、`seq` 与三态数字都在段里（不是纯文本评价）；
 * 3. 禁止内容不出现（「多次匹配即健康」「最优路线」、把 undecidable 计入 0）。
 */

import { describe, expect, it } from "vitest"
import {
  DECISION_VALUE_READOUTS_HEADING,
  ROUTE_COMPARISON_HEADING,
  formatDecisionValueReadoutsSection,
  formatDecisionValueSections,
  formatRouteComparisonSection,
  type RouteComparisonRecord,
} from "./decision-value-section.js"
import {
  attributionOfEntry,
  routeOpportunityOf,
  summarizeDecisionValue,
  type DecisionValueInstance,
} from "../decision-value.js"
import { ROUTE_COMPARISON_USAGE, ROUTE_INFORMATION_BOUNDARY, ROUTE_SETTLEMENT_SEMANTICS, type RouteComparison, type RouteResult } from "../decision-value-routes.js"

function attribution(seq: number, opts: { layer?: "general" | "single"; priority?: number } = {}) {
  return attributionOfEntry({
    seq,
    round: 1,
    turn: 1,
    phaseId: null,
    method: "action",
    candidateCount: 3,
    chosen: null,
    matchedRule: {
      scope: "global",
      priority: opts.priority ?? 41,
      ...(opts.layer === "single" ? { layer: "single" as const, layerLabel: "ju" } : { layer: "general" as const }),
    },
    fallbackUsed: false,
  })
}

function instance(partial: {
  readout: DecisionValueInstance["readout"]
  state: DecisionValueInstance["state"]
  seq: number
  reasonCode?: DecisionValueInstance["reasonCode"]
  layer?: "general" | "single"
  priority?: number
}): DecisionValueInstance {
  const attributionValue = attribution(partial.seq, { layer: partial.layer, priority: partial.priority })
  return {
    instanceId: `run-a/game-0001/side0/${partial.readout}/${partial.seq}`,
    readout: partial.readout,
    run: "run-a",
    game: "game-0001",
    side: 0,
    seq: partial.seq,
    state: partial.state,
    reasonCode: partial.reasonCode ?? "ok",
    witness: { generated: 2 },
    attribution: attributionValue,
    denominatorClass: "inner",
    evidenceSources: ["trace", "e"],
    exception: "none",
  }
}

function routeResult(overrides: Partial<RouteResult> = {}): RouteResult {
  return {
    routeId: "R-actual",
    status: "complete",
    reasonCode: "ok",
    steps: [],
    components: {
      damageToOpponent: 4,
      reactionDamage: 0,
      auraApplied: null,
      summonsCreated: 0,
      healSelf: 0,
      energyDelta: 0,
      boardDelta: 0,
      diceSpent: 1,
      energySpent: 0,
      actionsUsed: 1,
    },
    actionRightsUsed: 1,
    actionRightsBudget: 3,
    randomEventCount: 0,
    rngEvidence: { rerollDone: 0, switchHandsDone: 0, selectCardDone: 0 },
    informationBoundary: ROUTE_INFORMATION_BOUNDARY,
    settlement: ROUTE_SETTLEMENT_SEMANTICS,
    ...overrides,
  }
}

function routeRecord(seq: number, comparison: Partial<RouteComparison> = {}, layer: "general" | "single" = "general"): RouteComparisonRecord {
  const actual = routeResult()
  return {
    attribution: attribution(seq, { layer }),
    comparison: {
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq,
      actual,
      candidates: [routeResult({ routeId: "R-switch-skill", actionRightsUsed: 2 })],
      verdict: "incomparable",
      damageDelta: null,
      reason: "incomparable-actionright",
      counts: { completed: 1, truncated: 0, infeasible: 0 },
      settlement: ROUTE_SETTLEMENT_SEMANTICS,
      usage: ROUTE_COMPARISON_USAGE,
      ...comparison,
    },
  }
}

describe("formatDecisionValueReadoutsSection", () => {
  const instances = [
    instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 4 }),
    instance({ readout: "generatedButUnusedDice", state: "observed", seq: 5 }),
    instance({ readout: "unconsumedBuff", state: "undecidable", seq: 6, reasonCode: "bonus-not-separable", layer: "single", priority: 7 }),
    instance({ readout: "unconsumedDefense", state: "missing", seq: 7, reasonCode: "field-absent" }),
  ]
  const readouts = summarizeDecisionValue(instances, { generatedButUnusedDice: 6, unconsumedBuff: 4 })

  it("标题与合计行含分母口径（observed + not_observed / outer / 覆盖率 / 不可判比例）", () => {
    const text = formatDecisionValueReadoutsSection({ arm: "treatment-r1", cell: "ds-d4", readouts, instances, routes: [] })
    expect(text.startsWith(DECISION_VALUE_READOUTS_HEADING)).toBe(true)
    expect(text).toContain("outer=6 inner=")
    expect(text).toContain("(denominator = observed + not_observed")
    expect(text).toContain("(denominator = outer =")
    expect(text).toContain("undecidable_share=")
    expect(text).toContain("coverage=")
  })

  it("逐层归属：general 与 single:ju 两行都在（只有合计视为未完成）", () => {
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: "ds-d4", readouts, instances, routes: [] })
    expect(text).toContain("layer `general`")
    expect(text).toContain("layer `single:ju`")
  })

  it("逐规则 Top-N 带 ruleKey / priority / seq 列表", () => {
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [] })
    expect(text).toContain("rule `general:global:41`")
    expect(text).toContain("priority 41")
    expect(text).toContain("seq=[4,5]")
    expect(text).toContain("rule `single:ju:global:7`")
  })

  it("不可判理由码直方图逐码列出", () => {
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [] })
    expect(text).toContain("bonus-not-separable=1")
    // 直方图只统计 undecidable 的理由码（协议 §4.7）；missing 单列在合计行
    expect(text).toContain("missing=1")
  })

  it("禁止内容：「多次匹配即健康」「最优路线」、把 undecidable 并入分母的说法", () => {
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [] })
    expect(text).not.toMatch(/health(y)?\s+match/i)
    expect(text).not.toMatch(/多次匹配即健康/)
    expect(text).not.toMatch(/optimal route|最优路线/i)
    // undecidable 只在专门的行里出现，不进 rate 分子/分母说明
    expect(text).toContain("`undecidable` 与 `missing` 都不进分母")
  })
})

describe("formatRouteComparisonSection", () => {
  it("无候选路线的点写 no candidate routes + 桩声明", () => {
    const record = routeRecord(9, { candidates: [], verdict: "no-alternative", reason: "no-alternative", damageDelta: null })
    const readouts = summarizeDecisionValue([], {})
    const text = formatRouteComparisonSection({ arm: "treatment-r1", cell: null, readouts, instances: [], routes: [record] })
    expect(text.startsWith(ROUTE_COMPARISON_HEADING)).toBe(true)
    expect(text).toContain("no candidate routes")
    expect(text).toContain("opponentStub=declareEnd")
    expect(text).toContain("no-alternative=1")
  })

  it("逐层给出占优/不可比计数、damageDelta 与 settlement 声明", () => {
    const records = [
      routeRecord(3, {}, "general"),
      routeRecord(4, { verdict: "advantage", reason: undefined, damageDelta: 2, candidates: [routeResult({ routeId: "R-switch-skill", components: { ...routeResult().components, damageToOpponent: 6 } })] }, "single"),
    ]
    const text = formatRouteComparisonSection({ arm: null, cell: "qw-d7", readouts: summarizeDecisionValue([], {}), instances: [], routes: records })
    expect(text).toContain("layer `general`")
    expect(text).toContain("layer `single:ju`")
    expect(text).toContain("advantage=1")
    expect(text).toContain("incomparable=1")
    expect(text).toContain("damageDelta=2")
    expect(text).toContain("truncation_rate=")
    expect(text).toContain("only route-vs-route comparisons under this assumption are meaningful")
  })

  it("空批次也能成段（无路线时不编数字）", () => {
    const text = formatRouteComparisonSection({ arm: null, cell: null, readouts: summarizeDecisionValue([], {}), instances: [], routes: [] })
    expect(text).toContain("No sampled decision point produced a route comparison")
    expect(text).toContain("opponentStub=declareEnd")
    const readoutText = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts: summarizeDecisionValue([], {}), instances: [], routes: [] })
    expect(readoutText).toContain("(no instances)")
  })
})

describe("formatDecisionValueSections", () => {
  it("两段拼接且确定性（同输入逐字节同序）", () => {
    const instances = [instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 4 })]
    const readouts = summarizeDecisionValue(instances, { generatedButUnusedDice: 1 })
    const input = { arm: "treatment-r1", cell: "ds-d4", readouts, instances, routes: [routeRecord(4)] }
    const first = formatDecisionValueSections(input)
    const second = formatDecisionValueSections({ ...input })
    expect(first).toBe(second)
    expect(first.indexOf(DECISION_VALUE_READOUTS_HEADING)).toBe(0)
    expect(first.indexOf(ROUTE_COMPARISON_HEADING)).toBeGreaterThan(0)
    // 路线证据与离线读数同源：段落里出现的 seq 与实例的 seq 一致
    expect(first).toContain("seq=4")
    expect(first).toContain("not_observed=1")
  })

  it("routeOpportunity 实例也能进读数段（A/B 同一批对象）", () => {
    const routeInstance = routeOpportunityOf({
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq: 9,
      verdict: "incomparable",
      damageDelta: null,
      reason: "incomparable-actionright",
      witness: { counts: { completed: 1 } },
    }, attribution(9))
    const instances = [routeInstance]
    const readouts = summarizeDecisionValue(instances, { routeOpportunity: 1 })
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [routeRecord(9)] })
    expect(text).toContain("## routeOpportunity")
    expect(text).toContain("incomparable-actionright=1")
  })
})

// ── t9 N2/N3：kind 分组与用途边界渲染 ────────────────────────────────────

describe("t9 N2/N3", () => {
  function sequenceInstance(seq: number, kind: string, state: DecisionValueInstance["state"]): DecisionValueInstance {
    return {
      ...instance({ readout: "sequenceOutcome", state, seq }),
      witness: { kind, seqs: [seq] },
    }
  }

  it("sequenceOutcome 按 kind 分组，并明示组合行不得与整回合行相加", () => {
    const instances = [
      sequenceInstance(3, "turn", "observed"),
      sequenceInstance(4, "switchCombo", "not_observed"),
    ]
    // P1（t11）：outer 只数 turn 行（这里显式给 1，模拟 IO 的 turn-only 外层分母）
    const readouts = summarizeDecisionValue(instances, { sequenceOutcome: 1 })
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [] })
    expect(text).toContain("kind `turn`: eligibleInner=1 observed=1")
    expect(text).toContain("kind `switchCombo`: eligibleInner=1 observed=0 not_observed=1")
    expect(text).toContain("in totals above (main reading)")
    expect(text).toContain("separate group — NOT in totals")
    expect(text).toContain("do not add switchCombo rows to turn rows")
    // 主口径：totals 只含 turn 行（observed=1、not_observed=0）
    const sequenceRow = readouts.find((r) => r.readout === "sequenceOutcome")!
    expect(sequenceRow.observed).toBe(1)
    expect(sequenceRow.notObserved).toBe(0)
    expect(sequenceRow.byKind?.["turn"]?.includedInTotals).toBe(true)
    expect(sequenceRow.byKind?.["switchCombo"]?.includedInTotals).toBe(false)
  })

  it("# Route comparison 段顶部渲染用途边界声明（单一来源常量）", () => {
    const readouts = summarizeDecisionValue([], {})
    const text = formatRouteComparisonSection({ arm: null, cell: null, readouts, instances: [], routes: [routeRecord(3)] })
    const lines = text.split("\n")
    expect(lines[0]).toBe(ROUTE_COMPARISON_HEADING)
    const usageLine = lines.findIndex((line) => line.includes("Usage boundary:"))
    expect(usageLine).toBeGreaterThan(0)
    expect(lines[usageLine]).toContain("readout-only-not-route-superiority")
    expect(lines[usageLine]).toContain("never support")
    // 边界声明必须在逐层/逐点之前
    const firstLayer = lines.findIndex((line) => line.startsWith("## layer"))
    expect(firstLayer).toBeGreaterThan(usageLine)
  })
})

describe("t13：口径警句补充三条", () => {
  it("包含 sequenceOutcome 首拍归因、净差口径与 reaction/aura 缺失不构成 partial", () => {
    const readouts = summarizeDecisionValue([], {})
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances: [], routes: [] })
    expect(text).toContain("归因 = 该序列**首拍**命中的规则")
    expect(text).toContain("damageToOpponent = **我方来源**打给对手角色、非治疗、非穿透的伤害事件累加（gross）")
    expect(text).toContain("reactionDamage / auraApplied 为 n/a 不构成 partial-item")
  })
})

// ── t3 P4：per-rule 主块与 totals 同口径（只读 turn 行） ─────────────────────

describe("t3 P4：sequenceOutcome 的 per-rule 主块只读 turn 行、switchCombo 独立分组", () => {
  function sequenceInstance(
    seq: number,
    kind: string | undefined,
    state: DecisionValueInstance["state"],
    priority: number,
  ): DecisionValueInstance {
    const base = instance({ readout: "sequenceOutcome", state, seq, priority })
    return { ...base, witness: kind === undefined ? { seqs: [seq] } : { kind, seqs: [seq] } }
  }

  function renderBatch(instances: DecisionValueInstance[]) {
    // outer 显式给 turn 行数（模拟 IO 的 turn-only 外层分母），与聚合侧的 kind 过滤一致
    const turnOnly = instances.filter((i) => {
      const kind = i.witness["kind"]
      return (typeof kind === "string" ? kind : "turn") === "turn"
    }).length
    const readouts = summarizeDecisionValue(instances, { sequenceOutcome: turnOnly })
    const text = formatDecisionValueReadoutsSection({ arm: null, cell: null, readouts, instances, routes: [] })
    const lines = text.split("\n")
    const mainAt = lines.findIndex((line) => line.includes("per-rule (turn sequences only"))
    const comboAt = lines.findIndex((line) => line.includes("per-rule (switchCombo — separate group"))
    return {
      text,
      readouts,
      sequenceRow: readouts.find((r) => r.readout === "sequenceOutcome")!,
      mainAt,
      comboAt,
      mainBlock: mainAt < 0 ? "" : lines.slice(mainAt, comboAt).join("\n"),
      comboBlock: comboAt < 0 ? "" : lines.slice(comboAt).join("\n"),
    }
  }

  it("主块只聚 turn 行；组合规则的键不出现在主块，独立分组单独列出并标注边界", () => {
    const batch = renderBatch([
      sequenceInstance(3, "turn", "observed", 41),
      sequenceInstance(4, "turn", "not_observed", 41),
      sequenceInstance(5, "switchCombo", "not_observed", 77),
      sequenceInstance(6, "switchCombo", "observed", 77),
    ])
    expect(batch.mainAt).toBeGreaterThan(-1)
    expect(batch.comboAt).toBeGreaterThan(batch.mainAt)
    // 主块：只含 turn 的两条（41 规则 observed=1 / not_observed=1），且声明与 totals 同口径
    expect(batch.mainBlock).toContain("rule `general:global:41`")
    expect(batch.mainBlock).toContain("observed=1 not_observed=1")
    expect(batch.mainBlock).toContain("matches the totals above")
    // 组合规则（77）绝不进主块——这正是 P4 的缺陷
    expect(batch.mainBlock).not.toContain("general:global:77")
    expect(batch.mainBlock).not.toContain("switchCombo")
    // 独立分组：组合行自己一套计数 + 逐行标注 + 组标题写明不进 totals / 不进 turn 行
    expect(batch.comboBlock).toContain("NOT in totals and NOT in the turn rows above")
    expect(batch.comboBlock).toContain("do not add these to the turn rows")
    expect(batch.comboBlock).toContain("rule `general:global:77`")
    expect(batch.comboBlock).toContain("observed=1 not_observed=1 undecidable=0 (switchCombo, separate group)")
    expect(batch.comboBlock).not.toContain("general:global:41")
  })

  it("缺省 kind（非字符串）记 turn：与聚合侧同一判据，进主块不进组合组", () => {
    const batch = renderBatch([
      sequenceInstance(7, undefined, "not_observed", 41),
      sequenceInstance(8, "switchCombo", "observed", 77),
    ])
    expect(batch.mainBlock).toContain("rule `general:global:41`")
    expect(batch.mainBlock).toContain("observed=0 not_observed=1")
    expect(batch.comboBlock).toContain("rule `general:global:77`")
    expect(batch.comboBlock).not.toContain("general:global:41")
  })

  it("没有组合行时组合分组仍显式声明为空（不给「看起来没有这一组」的错觉）", () => {
    const batch = renderBatch([sequenceInstance(9, "turn", "observed", 41)])
    expect(batch.comboAt).toBeGreaterThan(batch.mainAt)
    expect(batch.comboBlock).toContain("per-rule (switchCombo — separate group")
    expect(batch.comboBlock).toContain("(no decisive rule instances)")
    // 该批没有组合实例 ⇒ byKind 里不会凭空出现 switchCombo 桶（不伪造空组读数）
    expect(batch.sequenceRow.byKind?.["switchCombo"]).toBeUndefined()
  })

  it("主 totals / byKind 与既有口径一致：外层只数 turn、组合恒 includedInTotals=false", () => {
    const batch = renderBatch([
      sequenceInstance(3, "turn", "observed", 41),
      sequenceInstance(4, "turn", "not_observed", 41),
      sequenceInstance(5, "switchCombo", "not_observed", 77),
      sequenceInstance(6, "switchCombo", "observed", 77),
    ])
    // 主口径（129/27/22 同形）：outer / inner / observed / not_observed 只来自 turn 行
    expect(batch.sequenceRow.eligibleOuter).toBe(2)
    expect(batch.sequenceRow.eligibleInner).toBe(2)
    expect(batch.sequenceRow.observed).toBe(1)
    expect(batch.sequenceRow.notObserved).toBe(1)
    expect(batch.text).toContain("totals: outer=2 inner=2")
    // byKind 两组的独立读数与 includedInTotals 标志不变
    expect(batch.sequenceRow.byKind?.["turn"]?.includedInTotals).toBe(true)
    expect(batch.sequenceRow.byKind?.["switchCombo"]?.includedInTotals).toBe(false)
    expect(batch.text).toContain("kind `turn`: eligibleInner=2 observed=1 not_observed=1")
    expect(batch.text).toContain("kind `switchCombo`: eligibleInner=2 observed=1 not_observed=1")
  })
})
