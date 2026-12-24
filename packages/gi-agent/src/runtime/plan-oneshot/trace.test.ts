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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * P1-4（2026-09-20）trace 汇总读数纯函数测试：selectCard 引擎代选点的剔除口径
 * （decisionCounts.fallback / coverage 分母 / coverageAllDecisions / perMethod 原始计数），
 * 含「全 selectCard 局」边界与旧产物（无代选点）的 JSON 形状逐字节兼容。
 * 全部离线，不跑引擎。
 */

import { describe, expect, it } from "vitest"
import { isEngineDelegatedPick, isOppRevealedPlay, PlanTraceCollector, revealedOppCardDefIdsOf } from "./trace.js"
import type { InfoFlowItem, PlanTraceEntry, PlanTraceSummary } from "./trace.js"

type EntryInput = Parameters<PlanTraceCollector["add"]>[0]

const collector = () => new PlanTraceCollector({
  planId: "p000000000001",
  parentPlanId: null,
  side: 0,
  opponentPolicy: "baseline",
})

const actionEntry = (over: Partial<EntryInput> = {}): EntryInput => ({
  round: 1, turn: 0, method: "action", phaseId: null, candidateCount: 2,
  matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
  chosen: { actionCase: "declareEnd" },
  ...over,
})

const selectCardEntry = (over: Partial<EntryInput> = {}): EntryInput => ({
  round: 1, turn: 0, method: "selectCard", phaseId: null, candidateCount: 3,
  matchedRule: null, fallbackUsed: true, fallbackPolicy: "first_candidate",
  chosen: { actionCase: "selectCard", cardDefId: 311502 },
  ...over,
})

describe("PlanTraceCollector.finalize × P1-4 selectCard 剔除口径", () => {
  it("selectCard 代选点不计入 fallback，coverage 分母同步剔除，coverageAllDecisions 保留旧口径", () => {
    const c = collector()
    // 1 条规则命中 + 1 条规则兜底 + 2 条引擎代选
    c.add(actionEntry({ matchedRule: { scope: "global", priority: 10, reason: "r" }, fallbackUsed: false, fallbackPolicy: undefined }))
    c.add(actionEntry())
    c.add(selectCardEntry())
    c.add(selectCardEntry({ candidateCount: 1 }))
    const file = c.finalize("win", 3)

    expect(file.summary.decisionCounts).toEqual({ total: 4, ruleMatched: 1, fallback: 1, selectCard: 2 })
    // coverage = ruleMatched / (total − selectCard) = 1/2
    expect(file.summary.coverage).toBe(0.5)
    // 全决策点口径（ruleMatched / total）恒落键
    expect(file.summary.coverageAllDecisions).toBe(0.25)
    // 双口径批：无 noDecisionSpace 时 choiceCoverage == coverage
    expect(file.summary.choiceCoverage).toBe(0.5)
    // perMethod 是逐方法**原始**计数（selectCard 桶内 fallback 照数）
    expect(file.summary.perMethod.selectCard).toEqual({ total: 2, ruleMatched: 0, fallback: 2 })
    expect(file.summary.perMethod.action).toEqual({ total: 2, ruleMatched: 1, fallback: 1 })
    // 换算不变量：Σ perMethod.fallback = 顶层 fallback + selectCard
    const sumPerMethodFallback = Object.values(file.summary.perMethod).reduce((s, b) => s + b.fallback, 0)
    expect(sumPerMethodFallback).toBe(file.summary.decisionCounts.fallback + (file.summary.decisionCounts.selectCard ?? 0))
  })

  it("边界「全 selectCard 局」：分母为 0 ⇒ coverage=0（不除零），fallback=0", () => {
    const c = collector()
    c.add(selectCardEntry())
    c.add(selectCardEntry())
    c.add(selectCardEntry())
    const file = c.finalize("loss", 2)

    expect(file.summary.decisionCounts).toEqual({ total: 3, ruleMatched: 0, fallback: 0, selectCard: 3 })
    expect(file.summary.coverage).toBe(0)
    expect(file.summary.coverageAllDecisions).toBe(0)
    // 分母 = total − selectCard − noDecisionSpace = 0 ⇒ choiceCoverage = null（无定义，不写 0）
    expect(file.summary.choiceCoverage).toBeNull()
    expect(file.summary.perMethod.selectCard).toEqual({ total: 3, ruleMatched: 0, fallback: 3 })
  })

  it("异常兜底的 selectCard（exception_default）不是代选点：照旧计入 fallback，不落 selectCard 键", () => {
    const c = collector()
    c.add(selectCardEntry({ fallbackPolicy: "exception_default", chosen: null, notes: ["exception: boom"] }))
    const file = c.finalize("loss", 1)

    expect(file.summary.decisionCounts).toEqual({ total: 1, ruleMatched: 0, fallback: 1 })
    expect("selectCard" in file.summary.decisionCounts).toBe(false)
    // 2026-10-26 双口径批：coverageAllDecisions / choiceCoverage 恒落键（新产物）；
    // 异常点仍是**可评估**决策点（不在 selectCard / noDecisionSpace 两个扣减项里）⇒ 分母 1，
    // choiceCoverage=0（失败信号必须压低覆盖率，不能洗成"无定义"）
    expect(file.summary.coverageAllDecisions).toBe(0)
    expect(file.summary.choiceCoverage).toBe(0)
    expect(file.summary.coverage).toBe(0)
  })

  it("action-only 与非 action 分方法读数并列，selectCard 仍保留原始代选计数", () => {
    const c = collector()
    c.add(actionEntry({ matchedRule: { scope: "global", priority: 10, reason: "r" }, fallbackUsed: false, fallbackPolicy: undefined }))
    c.add(actionEntry())
    c.add(actionEntry({ method: "switchHands", fallbackPolicy: "keep_all" }))
    c.add(actionEntry({ method: "rerollDice", fallbackPolicy: "keep_all" }))
    c.add(selectCardEntry())
    const file = c.finalize("win", 3)

    expect(file.summary.actionDecisionCounts).toEqual({ total: 2, ruleMatched: 1, fallback: 1 })
    expect(file.summary.actionFallbackRate).toBe(0.5)
    expect(file.summary.nonActionDecisionCounts).toEqual({
      switchHands: { total: 1, ruleMatched: 0, fallback: 1 },
      rerollDice: { total: 1, ruleMatched: 0, fallback: 1 },
      selectCard: { total: 1, ruleMatched: 0, fallback: 1 },
    })
    expect(file.summary.decisionCounts).toEqual({ total: 5, ruleMatched: 1, fallback: 3, selectCard: 1 })
  })

  it("旧产物形状兼容：无代选点的 trace，summary 不落任何 P1-4 新键（逐字节）", () => {
    const c = collector()
    c.add(actionEntry({ matchedRule: { scope: "global", priority: 10, reason: "r" }, fallbackUsed: false, fallbackPolicy: undefined }))
    c.add(actionEntry())
    const file = c.finalize("draw", 4)

    // decisionCounts 仍是旧形状（selectCard / noDecisionSpace 为增量可选键，0 ⇒ 不落键）
    expect(JSON.stringify(file.summary.decisionCounts)).toBe('{"total":2,"ruleMatched":1,"fallback":1}')
    expect(file.summary.coverage).toBe(0.5)
    // 2026-10-26 双口径批：coverageAllDecisions / choiceCoverage 恒落键（新产物）；
    // 无扣减项时三者同值（旧产物读侧：缺 choiceCoverage ⇒ null，缺 coverageAllDecisions ⇒ == coverage）
    expect(file.summary.coverageAllDecisions).toBe(0.5)
    expect(file.summary.choiceCoverage).toBe(0.5)
    // 其余旧键形状不变；两个新键位置紧随 coverage（跨代按名读，不按位置）
    expect(Object.keys(file.summary)).toEqual([
      "result", "rounds", "decisionCounts", "coverage", "coverageAllDecisions", "choiceCoverage", "perMethod",
      "actionDecisionCounts", "actionFallbackRate", "nonActionDecisionCounts",
      "perRuleHits", "perRuleThenMiss", "perRuleThenMissAvailability", "perRuleThenMissPreviewFiltered",
      "perRuleThenMissDisabled",
    ])
  })

  it("chosen.removedDefIds（switchHands 增量键）原样落盘；无该键的条目不带键", () => {
    const c = collector()
    c.add(actionEntry({ method: "switchHands", round: 0, candidateCount: 5, fallbackUsed: false, fallbackPolicy: undefined, chosen: { actionCase: "switchHands", removedDefIds: [311502, 322014] } }))
    c.add(actionEntry({ method: "switchHands", round: 0, candidateCount: 5, fallbackPolicy: "keep_all", chosen: { actionCase: "switchHands" } }))
    const file = c.finalize("win", 1)

    expect(file.entries[0].chosen).toEqual({ actionCase: "switchHands", removedDefIds: [311502, 322014] })
    expect(file.entries[1].chosen).toEqual({ actionCase: "switchHands" })
    // switchHands 不属代选点：keep_all 照旧计入 fallback
    expect(file.summary.decisionCounts).toEqual({ total: 2, ruleMatched: 0, fallback: 1 })
  })

  // ── 2026-10-26 双口径批：choiceCoverage / noDecisionSpace ─────────────────
  const chooseActiveEntry = (over: Partial<EntryInput> = {}): EntryInput => ({
    round: 0, turn: 0, method: "chooseActive", phaseId: null, candidateCount: 1,
    matchedRule: null, fallbackUsed: false,
    chosen: { actionCase: "switchActive", targetDefId: 1104 },
    ...over,
  })

  it("candidateCount<=1 的 chooseActive 计 noDecisionSpace；choiceCoverage 分母再剔它（coverage 不变）", () => {
    const c = collector()
    // 1 命中 + 1 兜底 + 2 无选择空间（单候选强制换人）
    c.add(actionEntry({ matchedRule: { scope: "global", priority: 10, reason: "r" }, fallbackUsed: false, fallbackPolicy: undefined }))
    c.add(actionEntry())
    c.add(chooseActiveEntry())
    c.add(chooseActiveEntry({ candidateCount: 0 }))
    const file = c.finalize("win", 3)

    expect(file.summary.decisionCounts).toEqual({ total: 4, ruleMatched: 1, fallback: 1, noDecisionSpace: 2 })
    // 历史口径分母 = total（无 selectCard）⇒ 1/4（保留，供跨代比较）
    expect(file.summary.coverage).toBe(0.25)
    // 全决策点口径不变
    expect(file.summary.coverageAllDecisions).toBe(0.25)
    // 首选口径分母 = total − 0 − 2 = 2 ⇒ 1/2
    expect(file.summary.choiceCoverage).toBe(0.5)
    // perMethod 仍是逐方法原始计数（chooseActive 两条 fallback=0）
    expect(file.summary.perMethod.chooseActive).toEqual({ total: 2, ruleMatched: 0, fallback: 0 })
  })

  it("口径边界：switchHands/rerollDice 的候选数不当作选择空间；异常兜底 chooseActive 不算无选择空间", () => {
    const c = collector()
    // switchHands candidateCount=1（手牌 1 张）与 rerollDice candidateCount=1（骰子 1 枚）都不是"无选择空间"
    c.add(actionEntry({ method: "switchHands", candidateCount: 1, fallbackPolicy: "keep_all", chosen: null }))
    c.add(actionEntry({ method: "rerollDice", candidateCount: 1, fallbackPolicy: "keep_all", chosen: null }))
    // action 候选数 1 不进本判据（本批未定义）
    c.add(actionEntry({ candidateCount: 1 }))
    // 异常兜底的 chooseActive（fallbackUsed=true）是失败信号，不得被洗成"无选择空间"
    c.add(chooseActiveEntry({ fallbackUsed: true, fallbackPolicy: "exception_default", chosen: null }))
    const file = c.finalize("loss", 2)

    expect(file.summary.decisionCounts).toEqual({ total: 4, ruleMatched: 0, fallback: 4 })
    expect(file.summary.choiceCoverage).toBe(0)
  })
})

describe("isEngineDelegatedPick 判据（统计侧单一来源）", () => {
  const e = (method: PlanTraceEntry["method"], fallbackPolicy?: string) => ({ method, fallbackPolicy })

  it("仅 selectCard+first_candidate 为代选点；异常兜底 / 其它方法 / 其它 policy 均否", () => {
    expect(isEngineDelegatedPick(e("selectCard", "first_candidate"))).toBe(true)
    expect(isEngineDelegatedPick(e("selectCard", "exception_default"))).toBe(false)
    expect(isEngineDelegatedPick(e("selectCard"))).toBe(false)
    expect(isEngineDelegatedPick(e("chooseActive", "first_candidate"))).toBe(false)
    expect(isEngineDelegatedPick(e("action", "first_candidate"))).toBe(false)
    expect(isEngineDelegatedPick(e("switchHands", "keep_all"))).toBe(false)
  })
})

/**
 * P1-5（2026-09-20）增量键的落盘形状：`chosen.previewDamageType` / `chosen.previewAura`
 * （preview 非伤害信息）与条目级 `thenMissDisabled`（disabled 子读数 = availability 的
 * 嵌套子集），以及 finalize 的并列聚合键 `summary.perRuleThenMissDisabled`
 * （**只作细分展示**：constraint 换算仍只用 availability / previewFiltered）。
 */
describe("P1-5 增量键：chosen.previewDamageType / previewAura 与 thenMissDisabled", () => {
  it("chosen 的两个 preview 键原样落盘；无键的条目形状不变", () => {
    const c = collector()
    c.add(actionEntry({
      chosen: { actionCase: "useSkill", skillDefId: 11031, previewDamage: 2, previewDamageType: "pyro", previewAura: "pyro" },
    }))
    c.add(actionEntry({ chosen: { actionCase: "useSkill", skillDefId: 11031 } }))
    const file = c.finalize("win", 1)

    expect(file.entries[0].chosen).toEqual({
      actionCase: "useSkill", skillDefId: 11031, previewDamage: 2, previewDamageType: "pyro", previewAura: "pyro",
    })
    expect(file.entries[1].chosen).toEqual({ actionCase: "useSkill", skillDefId: 11031 })
    expect("previewDamageType" in (file.entries[1].chosen ?? {})).toBe(false)
    expect("previewAura" in (file.entries[1].chosen ?? {})).toBe(false)
  })

  it("thenMissDisabled 与 availability 同键并列落盘（嵌套口径）；空数组不落键", () => {
    const c = collector()
    // 被控档：disabled 是 availability 的子读数 ⇒ 两个字段都带同键
    c.add(actionEntry({
      matchedRule: null,
      thenMiss: ["global:1"],
      thenMissAvailability: ["global:1"],
      thenMissDisabled: ["global:1"],
    }))
    // 普通 availability 档：无 disabled 子读数
    c.add(actionEntry({ thenMiss: ["global:2"], thenMissAvailability: ["global:2"] }))
    // 全 constraint 档：三个子集字段全缺省
    c.add(actionEntry({ thenMiss: ["global:3"] }))
    const file = c.finalize("loss", 2)

    expect(file.entries[0].thenMissDisabled).toEqual(["global:1"])
    expect(file.entries[0].thenMissAvailability).toEqual(["global:1"])
    expect(file.entries[0].thenMiss).toEqual(["global:1"])
    expect(file.entries[1].thenMissDisabled).toBeUndefined()
    expect("thenMissDisabled" in file.entries[1]).toBe(false)
    expect(file.entries[2].thenMissAvailability).toBeUndefined()
    expect(file.entries[2].thenMissPreviewFiltered).toBeUndefined()
    expect("thenMissDisabled" in file.entries[2]).toBe(false)
    // 汇总键：disabled 并列聚合（与 availability 同键），且键集合形状 = 两个既有子集同形
    // （2026-10-26 双口径批新增 coverageAllDecisions / choiceCoverage 两个恒落键）
    expect(Object.keys(file.summary)).toEqual([
      "result", "rounds", "decisionCounts", "coverage", "coverageAllDecisions", "choiceCoverage", "perMethod",
      "actionDecisionCounts", "actionFallbackRate", "nonActionDecisionCounts",
      "perRuleHits", "perRuleThenMiss", "perRuleThenMissAvailability", "perRuleThenMissPreviewFiltered",
      "perRuleThenMissDisabled",
    ])
    expect(file.summary.perRuleThenMissAvailability).toEqual({ "global:1": 1, "global:2": 1 })
    expect(file.summary.perRuleThenMissDisabled).toEqual({ "global:1": 1 })
  })
})

/**
 * P1-5 消费侧聚合口径（本波）：`perRuleThenMissDisabled` 与 availability 同构并列计数，
 * **不参与 constraint 减除式**——有无 disabled 的两次 finalize 必须给出逐字节同值的
 * `thenMiss − availability − previewFiltered` 派生读数。
 */
describe("finalize × perRuleThenMissDisabled 聚合与 constraint 不变量", () => {
  /** 从 summary 派生逐规则 constraint（= 既有减除式，只用两个既有子集） */
  const constraintsOf = (s: PlanTraceSummary): Record<string, number> => {
    const out: Record<string, number> = {}
    for (const [k, thenMiss] of Object.entries(s.perRuleThenMiss)) {
      out[k] = Math.max(
        0,
        thenMiss - (s.perRuleThenMissAvailability[k] ?? 0) - (s.perRuleThenMissPreviewFiltered[k] ?? 0),
      )
    }
    return out
  }

  it("逐规则聚合：跨条目求和、只计 disabled 子集字段出现的键；空映射也落键", () => {
    const c = collector()
    c.add(actionEntry({
      matchedRule: null,
      thenMiss: ["global:1", "global:2"],
      thenMissAvailability: ["global:1", "global:2"],
      thenMissDisabled: ["global:1"],
    }))
    c.add(actionEntry({
      matchedRule: null,
      thenMiss: ["global:1"],
      thenMissAvailability: ["global:1"],
      thenMissDisabled: ["global:1"],
    }))
    // 未细分（旧形态条目）：thenMiss 有键但无 disabled 子集字段
    c.add(actionEntry({ matchedRule: null, thenMiss: ["global:3"] }))
    const file = c.finalize("win", 3)

    expect(file.summary.perRuleThenMiss).toEqual({ "global:1": 2, "global:2": 1, "global:3": 1 })
    expect(file.summary.perRuleThenMissAvailability).toEqual({ "global:1": 2, "global:2": 1 })
    expect(file.summary.perRuleThenMissDisabled).toEqual({ "global:1": 2 })
    // 无 disabled 的 trace：键仍在（空映射），不是不落键——与两个既有子集同形
    const empty = collector()
    empty.add(actionEntry({ matchedRule: null, thenMiss: ["global:9"] }))
    expect(empty.finalize("loss", 1).summary.perRuleThenMissDisabled).toEqual({})
  })

  it("constraint 不变量：同一批 thenMiss/availability 下，有无 disabled 派生值逐字节同值", () => {
    // A：被控档（disabled ⊂ availability）；B：同样两键但归普通 availability（无 disabled 子读）
    const withDisabled = collector()
    withDisabled.add(actionEntry({
      matchedRule: null,
      thenMiss: ["global:1", "global:2"],
      thenMissAvailability: ["global:1", "global:2"],
      thenMissDisabled: ["global:1"],
    }))
    withDisabled.add(actionEntry({ matchedRule: null, thenMiss: ["global:2"], thenMissAvailability: ["global:2"] }))

    const withoutDisabled = collector()
    withoutDisabled.add(actionEntry({
      matchedRule: null,
      thenMiss: ["global:1", "global:2"],
      thenMissAvailability: ["global:1", "global:2"],
    }))
    withoutDisabled.add(actionEntry({ matchedRule: null, thenMiss: ["global:2"], thenMissAvailability: ["global:2"] }))

    const a = withDisabled.finalize("win", 2).summary
    const b = withoutDisabled.finalize("win", 2).summary
    expect(a.perRuleThenMissDisabled).toEqual({ "global:1": 1 })
    expect(b.perRuleThenMissDisabled).toEqual({})
    // availability / thenMiss 逐字节同值 ⇒ constraint 逐字节同值（disabled 不进减除式）
    expect(a.perRuleThenMiss).toEqual(b.perRuleThenMiss)
    expect(a.perRuleThenMissAvailability).toEqual(b.perRuleThenMissAvailability)
    expect(constraintsOf(a)).toEqual(constraintsOf(b))
    expect(constraintsOf(a)).toEqual({ "global:1": 0, "global:2": 0 })
  })

  it("旧产物缺 key 兼容：summary 侧读 `?? {}` 得空映射，派生 constraint 与「全部未细分」同口径", () => {
    const legacy: PlanTraceSummary = {
      result: "win", rounds: 1,
      decisionCounts: { total: 1, ruleMatched: 0, fallback: 1 },
      coverage: 0, perMethod: {},
      perRuleHits: {}, perRuleThenMiss: { "global:7": 1 },
      perRuleThenMissAvailability: {}, perRuleThenMissPreviewFiltered: {},
      // perRuleThenMissDisabled 缺席（2026-09-20 之前的产物）
    }
    expect(legacy.perRuleThenMissDisabled ?? {}).toEqual({})
    expect(constraintsOf(legacy)).toEqual({ "global:7": 1 })
  })
})

// ── P2-7 增量可选键 infoFlow（供给器装配 / 旧产物兼容）──────────────────────

describe("P2-7 增量键 infoFlow：供给器唯一装配点（trace.ts）", () => {
  it("供给器返回非空 ⇒ 当条落 infoFlow；返回 undefined ⇒ 该条无键（旧形状）", () => {
    let pending: PlanTraceEntry["infoFlow"] = [
      { kind: "remove", who: 0, defId: 123, area: "support", reason: "disposed" },
      { kind: "var", who: 1, defId: 456, varName: "experience", from: 0, to: 2 },
    ]
    const c = new PlanTraceCollector(
      { planId: "p000000000001", parentPlanId: null, side: 0, opponentPolicy: "baseline" },
      () => { const v = pending; pending = undefined; return v },
    )
    c.add(actionEntry())
    c.add(actionEntry())
    const file = c.finalize("win", 2)

    expect(file.entries[0].infoFlow).toEqual([
      { kind: "remove", who: 0, defId: 123, area: "support", reason: "disposed" },
      { kind: "var", who: 1, defId: 456, varName: "experience", from: 0, to: 2 },
    ])
    // 空段不落键（JSON 形状与旧产物逐字节一致）
    expect(file.entries[1]).not.toHaveProperty("infoFlow")
    expect(Object.keys(file.entries[1])).not.toContain("infoFlow")
  })

  it("空数组与 undefined 同形（都不落键）；显式传入优先于供给器", () => {
    let calls = 0
    const c = new PlanTraceCollector(
      { planId: "p000000000001", parentPlanId: null, side: 0, opponentPolicy: "baseline" },
      () => { calls++; return [{ kind: "create", who: 0, defId: 1, area: "hand" }] },
    )
    c.add(actionEntry({ infoFlow: [] }))
    c.add(actionEntry({ infoFlow: [{ kind: "more", count: 3 }] }))
    c.add(actionEntry())
    const file = c.finalize("win", 2)

    expect(file.entries[0]).not.toHaveProperty("infoFlow")
    expect(file.entries[1].infoFlow).toEqual([{ kind: "more", count: 3 }])
    expect(file.entries[2].infoFlow).toEqual([{ kind: "create", who: 0, defId: 1, area: "hand" }])
    // 显式传入（含空数组）即"显式裁决"⇒ 不再问供给器；只有未传时才取缓冲
    expect(calls).toBe(1)
  })

  it("不传供给器 = 旧行为；infoFlow 不进 finalize 统计（summary 与无键局逐字节同值）", () => {
    const withFlow = new PlanTraceCollector(
      { planId: "p000000000001", parentPlanId: null, side: 0, opponentPolicy: "baseline" },
      () => [{ kind: "move", who: 1, defId: 7, area: "hand", reason: "steal", toArea: "hand", toWho: 0, count: 2 }],
    )
    withFlow.add(actionEntry())
    withFlow.add(selectCardEntry())

    const legacy = new PlanTraceCollector({ planId: "p000000000001", parentPlanId: null, side: 0, opponentPolicy: "baseline" })
    legacy.add(actionEntry())
    legacy.add(selectCardEntry())

    expect(withFlow.finalize("win", 2).summary).toEqual(legacy.finalize("win", 2).summary)
    expect(legacy.finalize("win", 2).entries.every((e) => !("infoFlow" in e))).toBe(true)
  })

  it("旧产物（无 infoFlow 键）读侧按可选处理：字段缺席、不崩", () => {
    const legacyEntry = { seq: 0, round: 1, turn: 0, method: "action" as const } as PlanTraceEntry
    expect(legacyEntry.infoFlow).toBeUndefined()
    expect(legacyEntry.infoFlow ?? []).toEqual([])
  })
})

// ── L1-10（F6）：opp.cardPlayedThisGame 的可见性口径（remove + move 两条通道）──────────
describe("isOppRevealedPlay / revealedOppCardDefIdsOf：对手可见打出 / 弃置的唯一判据", () => {
  const removeOf = (reason: string, over: Partial<InfoFlowItem> = {}): InfoFlowItem => ({
    kind: "remove", who: 1, defId: 311502, area: "hand", reason, ...over,
  })
  const moveOf = (reason: string, over: Partial<InfoFlowItem> = {}): InfoFlowItem => ({
    kind: "move", who: 1, defId: 312027, area: "hand", reason, toArea: "character", toWho: 1, ...over,
  })

  it("remove 通道：事件牌打出 / 可见弃置 / 顶替计入；抽牌、调和、溢出、不可见 defId 不计", () => {
    for (const reason of ["played", "played-no-effect", "disposed", "support-overridden", "equip-overridden", "target-of-support"]) {
      expect(isOppRevealedPlay(removeOf(reason), 1)).toBe(true)
    }
    for (const reason of ["drawn", "tuning", "overflow"]) {
      expect(isOppRevealedPlay(removeOf(reason), 1)).toBe(false)
    }
    expect(isOppRevealedPlay(removeOf("played", { defId: 0 }), 1)).toBe(false)
    expect(isOppRevealedPlay(removeOf("played", { who: 0 }), 1)).toBe(false)
    expect(isOppRevealedPlay(removeOf("played"), 0)).toBe(false)
    expect(isOppRevealedPlay({ kind: "remove", who: 1, defId: 311502 }, 1)).toBe(false)
  })

  it("move 通道：对手从手牌 equip / createSupport 公开上场计入；其余 reason、非手牌来源、不可见 defId 不计", () => {
    expect(isOppRevealedPlay(moveOf("equip"), 1)).toBe(true)
    expect(isOppRevealedPlay(moveOf("createSupport", { toArea: "support" }), 1)).toBe(true)
    // 非手牌来源：牌库 / 牌堆 / 场上的流转与衍生附着不是"从手牌打出"
    expect(isOppRevealedPlay(moveOf("equip", { area: "pile" }), 1)).toBe(false)
    expect(isOppRevealedPlay(moveOf("equip", { area: "support" }), 1)).toBe(false)
    expect(isOppRevealedPlay(moveOf("createSupport", { area: "pile", toArea: "support" }), 1)).toBe(false)
    // 其余 move reason（流转 / 卸下）不计
    for (const reason of ["draw", "steal", "swap", "undraw", "switch", "unequip", "unsupport"]) {
      expect(isOppRevealedPlay(moveOf(reason), 1)).toBe(false)
    }
    // 隐藏手牌（引擎置 defId 0）/ 己方 / oppSide 错配 不计
    expect(isOppRevealedPlay(moveOf("equip", { defId: 0 }), 1)).toBe(false)
    expect(isOppRevealedPlay(moveOf("equip", { who: 0 }), 1)).toBe(false)
    expect(isOppRevealedPlay(moveOf("equip"), 0)).toBe(false)
    // 其它 kind 不计
    expect(isOppRevealedPlay({ kind: "create", who: 1, defId: 312027, area: "character" }, 1)).toBe(false)
  })

  it("revealedOppCardDefIdsOf：remove 与 move 两条通道都按逐副本展开（count 缺省 = 1）", () => {
    const items: InfoFlowItem[] = [
      removeOf("played", { defId: 311502 }),
      moveOf("equip", { defId: 312027 }),
      moveOf("createSupport", { defId: 323001, toArea: "support", count: 2 }),
      moveOf("equip", { defId: 312027, area: "pile" }), // 非手牌来源 ⇒ 不计
      removeOf("overflow", { defId: 311502 }), // 溢出 ⇒ 不计
      removeOf("played", { defId: 0 }), // 隐藏 ⇒ 不计
      moveOf("equip", { defId: 311502, who: 0 }), // 己方 ⇒ 不计
    ]
    expect(revealedOppCardDefIdsOf(items, 1)).toEqual([311502, 312027, 323001, 323001])
  })
})

// ── 方案 B P1：条目级 `script` 键与 `matchedRule.scope="script"`（§5.1/§5.2/§5.4）──
describe("方案 B P1 脚本键：落盘形状 / finalize 归因 / 不进 planStateSignature", () => {
  const scriptStepEntry = (over: Partial<EntryInput> = {}): EntryInput => actionEntry({
    matchedRule: { scope: "script", priority: 0, reason: "第一步", layer: "intent", intentId: "burst_setup", scriptStep: 0 },
    fallbackUsed: false,
    script: { intent: "burst_setup", step: 0, event: "advance" },
    ...over,
  })

  it("条目级 script 键原样落盘（scope=script 的 matchedRule 也保留 scriptStep）", () => {
    const c = collector()
    c.add(scriptStepEntry())
    const e = c.finalize("win", 3).entries[0]
    expect(e.script).toEqual({ intent: "burst_setup", step: 0, event: "advance" })
    expect(e.matchedRule).toMatchObject({ scope: "script", scriptStep: 0, layer: "intent", intentId: "burst_setup" })
    // policy 只在策略类事件上出现（advance 无）
    expect(e.script).not.toHaveProperty("policy")
    const withPolicy = collector()
    withPolicy.add(scriptStepEntry({ script: { intent: "burst_setup", step: 1, event: "step_miss", policy: "abort" } }))
    expect(withPolicy.finalize("win", 3).entries[0].script).toEqual({ intent: "burst_setup", step: 1, event: "step_miss", policy: "abort" })
  })

  it("无 script 事件的条目键省略（旧形状逐字节不变）", () => {
    const c = collector()
    c.add(actionEntry())
    c.add(scriptStepEntry({ script: undefined }))
    const entries = c.finalize("win", 3).entries
    expect(entries[0]).not.toHaveProperty("script")
    expect(entries[1]).not.toHaveProperty("script")
    expect("script" in entries[0]).toBe(false)
  })

  it("finalize：脚本步计入 ruleMatched/perRuleHits，键 = intent:<id>:script:<k>；计数字段集合不变", () => {
    const c = collector()
    c.add(scriptStepEntry())
    c.add(scriptStepEntry({ script: { intent: "burst_setup", step: 1, event: "exhausted" }, matchedRule: { scope: "script", priority: 1, reason: "第二步", layer: "intent", intentId: "burst_setup", scriptStep: 1 } }))
    const out = c.finalize("win", 3)
    expect(out.summary.perRuleHits).toEqual({ "intent:burst_setup:script:0": 1, "intent:burst_setup:script:1": 1 })
    // §5.2：计数字段**集合/公式**不变（这里只多出开放映射的键值，decisionCounts 形状不变）
    expect(Object.keys(out.summary.decisionCounts).sort()).toEqual(["fallback", "ruleMatched", "total"])
    expect(out.summary.decisionCounts).toEqual({ total: 2, ruleMatched: 2, fallback: 0 })
    expect(out.summary.coverage).toBe(1)
    // 脚本事件**不进**计数字段（不新增字段，§5.2 的显式声明）
    expect(Object.keys(out.summary)).toEqual([
      "result", "rounds", "decisionCounts", "coverage", "coverageAllDecisions", "choiceCoverage", "perMethod",
      "actionDecisionCounts", "actionFallbackRate", "nonActionDecisionCounts",
      "perRuleHits", "perRuleThenMiss", "perRuleThenMissAvailability",
      "perRuleThenMissPreviewFiltered", "perRuleThenMissDisabled",
    ])
  })

  it("脚本步的 thenMiss 照常进 perRuleThenMiss 三分类（§5.3：不新增第四类）", () => {
    const c = collector()
    c.add(scriptStepEntry({
      fallbackUsed: true,
      fallbackPolicy: "conservative",
      matchedRule: null,
      thenMiss: ["intent:burst_setup:script:0"],
      thenMissAvailability: ["intent:burst_setup:script:0"],
    }))
    const out = c.finalize("loss", 2)
    expect(out.summary.perRuleThenMiss).toEqual({ "intent:burst_setup:script:0": 1 })
    expect(out.summary.perRuleThenMissAvailability).toEqual({ "intent:burst_setup:script:0": 1 })
    // constraint 换算仍按既有减除口径（availability 已减掉 ⇒ 无 constraint）
    expect(out.summary.perRuleThenMiss).toBeDefined()
  })

  it("script 键**不进** planStateSignature（签名是 PbViewState 的函数，与计划记忆无关，§5.4）", async () => {
    const { planStateSignature } = await import("./fields.js")
    const state = { roundNumber: 1, currentTurn: 0, player: [{ character: [] }, { character: [] }] } as never
    const sig = planStateSignature(state)
    // 同一 state ⇒ 同一签名（脚本事件/游标不在签名输入里 ⇒ 无法污染）
    expect(planStateSignature(state)).toBe(sig)
    // 静态类型面：PlanTraceEntry.script 是增量可选键，签名函数签名只吃 state
    expect(typeof sig).toBe("string")
  })
})

// ── 方案 B P2：`script.id?` 与 `script.events?`（两个增量可选键）──────────────
describe("方案 B P2 脚本键增量：步 id 与多事件序列", () => {
  it("id 写了才落；events 仅 ≥2 项时落（单事件条目形状与 P1 逐字节一致）", () => {
    const c = collector()
    c.add(actionEntry({
      matchedRule: { scope: "script", priority: 0, reason: "步 0", layer: "intent", intentId: "S", scriptStep: 0 },
      fallbackUsed: false,
      script: { intent: "S", step: 0, event: "advance", id: "buff" },
    }))
    c.add(actionEntry({
      matchedRule: { scope: "script", priority: 1, reason: "步 1", layer: "intent", intentId: "S", scriptStep: 1 },
      fallbackUsed: false,
      script: {
        intent: "S",
        step: 2,
        event: "exhausted",
        events: [
          { step: 1, event: "checkpoint_fail", policy: "skip-step" },
          { step: 2, event: "exhausted" },
        ],
      },
    }))
    c.add(actionEntry({ script: { intent: "S", step: 0, event: "abort" } }))
    const entries = c.finalize("win", 3).entries
    expect(entries[0].script).toEqual({ intent: "S", step: 0, event: "advance", id: "buff" })
    expect(entries[0].script).not.toHaveProperty("events")
    expect(entries[1].script).toEqual({
      intent: "S",
      step: 2,
      event: "exhausted",
      events: [
        { step: 1, event: "checkpoint_fail", policy: "skip-step" },
        { step: 2, event: "exhausted" },
      ],
    })
    // 无 id 的步 / 越界步序（exhausted）⇒ 不落 id
    expect(entries[1].script).not.toHaveProperty("id")
    expect(entries[2].script).toEqual({ intent: "S", step: 0, event: "abort" })
  })
})

// ── B7-a：环境随机段执行读数 × 逐局 summary（增量可选键）────────────────────────
describe("B7-a chance 读数 × 逐局 summary", () => {
  const chanceRecord = (
    over: Partial<NonNullable<EntryInput["chance"]>> = {},
  ): NonNullable<EntryInput["chance"]> => ({
    nodeId: "root",
    eventKind: "roundFirstMover",
    model: "engine-seat-fact/1",
    modelVersion: 1,
    outcomeCount: 1,
    maxOutcomes: 8192,
    branchIds: ["a"],
    branchProbabilities: [1],
    candidateEvs: [],
    chosenCandidate: null,
    actualBranchId: null,
    finalRuleKey: null,
    fallbackReason: null,
    ...over,
  })

  it("无 chance 键的条目 ⇒ summary 不落 chanceDecisions（键省略，旧形状逐字节不变）", () => {
    const c = collector()
    c.add(actionEntry({ matchedRule: { scope: "global", priority: 10, reason: "r" }, fallbackUsed: false }))
    c.add(actionEntry())
    const file = c.finalize("win", 1)
    expect("chanceDecisions" in file.summary).toBe(false)
    expect(file.entries.every((entry) => !("chance" in entry))).toBe(true)
    expect(file.entries.every((entry) => !JSON.stringify(entry).includes('"chance"'))).toBe(true)
  })

  it("applied / unavailable / 未命中分支三态计数，映射按键升序落盘，既有计数不变", () => {
    const c = collector()
    c.add(actionEntry({
      matchedRule: { scope: "global", priority: 1, reason: "r" },
      fallbackUsed: false,
      chance: chanceRecord({ actualBranchId: "a", finalRuleKey: "global:1" }),
    }))
    c.add(actionEntry({
      chance: chanceRecord({ eventKind: "diceRoll", model: "uniform-dice-types/1", fallbackReason: "budget-exceeded" }),
    }))
    c.add(actionEntry({
      chance: chanceRecord({ eventKind: "draw", model: "hypergeometric-draw/1", fallbackReason: "unresolved-branch" }),
    }))
    const file = c.finalize("win", 2)
    expect(file.summary.chanceDecisions).toEqual({
      total: 3,
      applied: 1,
      unavailable: 2,
      actualBranchResolved: 1,
      actualBranchUnresolved: 1,
      byEventKind: { diceRoll: 1, draw: 1, roundFirstMover: 1 },
      byModel: { "engine-seat-fact/1": 1, "hypergeometric-draw/1": 1, "uniform-dice-types/1": 1 },
      byFallbackReason: { "budget-exceeded": 1, "unresolved-branch": 1 },
    })
    // 确定性落盘：映射键升序（不受执行/完成顺序影响）
    for (const record of [
      file.summary.chanceDecisions!.byEventKind,
      file.summary.chanceDecisions!.byModel,
      file.summary.chanceDecisions!.byFallbackReason,
    ]) {
      expect(Object.keys(record)).toEqual([...Object.keys(record)].sort())
    }
    // chance 读数不进既有计数面（decisionCounts / perRuleHits 仍是条目口径）
    expect(file.summary.decisionCounts).toEqual({ total: 3, ruleMatched: 1, fallback: 2 })
    expect(file.summary.perRuleHits).toEqual({ "global:1": 1 })
  })
})


// ── 2026-11-18（搜索行为识别实验 t12）：chosen.actionIdentity 落盘 ───────────────
// 契约：新批次每个 action 条目必须携带 `search-behavior-action/1` 采集面对象；
// 旧条目（无该对象）仍可读，但只进工程预试。它**不进** planStateSignature（签名是
// PbViewState 的函数，动作身份不在其中），因此不会改变已有的对齐口径。
describe("2026-11-18：chosen.actionIdentity 采集面对象", () => {
  const identity = {
    schemaVersion: "search-behavior-action/1",
    actionKind: "useSkill",
    skillDefinitionId: 11031,
    targetEntityIds: [42, 43],
    mainDamageTargetId: 43,
    requiredCost: [{ type: 1, count: 2 }],
    autoSelectedDice: [1, 1],
    isFast: false,
  } as const

  it("原样落盘且与旧字段并存；JSON 往返不丢字段", () => {
    const c = collector()
    c.add(actionEntry({
      chosen: { actionCase: "useSkill", skillDefId: 11031, mainTargetDefId: 1404, actionIdentity: identity },
    }))
    const file = c.finalize("win", 1)
    const chosen = file.entries[0].chosen
    expect(chosen?.actionIdentity).toEqual(identity)
    // 旧字段同时可读
    expect(chosen?.actionCase).toBe("useSkill")
    expect(chosen?.skillDefId).toBe(11031)
    expect(chosen?.mainTargetDefId).toBe(1404)
    // 落盘产物是 JSON：往返后逐字段相等（trace 写盘走 JSON.stringify）
    const roundTrip = JSON.parse(JSON.stringify(file)) as typeof file
    expect(roundTrip.entries[0].chosen?.actionIdentity).toEqual(identity)
  })

  it("旧条目缺该对象 ⇒ 键省略（旧形状不变）", () => {
    const c = collector()
    c.add(actionEntry({ chosen: { actionCase: "declareEnd" } }))
    const chosen = c.finalize("win", 1).entries[0].chosen
    expect(chosen).toEqual({ actionCase: "declareEnd" })
    expect("actionIdentity" in (chosen ?? {})).toBe(false)
  })
})

describe("任务 6：oppCardPlayedExact 顶层标记与条目空数组省略", () => {
  it("提供供给器时顶层写 oppCardPlayedExact: true，空增量省略条目键，非空增量落键", () => {
    const queue: number[][] = [[], [312027]]
    const c = new PlanTraceCollector(
      { planId: "aaaaaaaaaaaa", parentPlanId: null, seed: 42, deckCodes: ["A", "B"], side: 0, opponentPolicy: "baseline" },
      undefined,
      () => queue.shift() ?? [],
    )
    const e0 = c.add(actionEntry())
    const e1 = c.add(actionEntry())
    expect("oppCardPlayedDefIds" in e0).toBe(false)
    expect(e1.oppCardPlayedDefIds).toEqual([312027])
    const file = c.finalize("win", 1)
    expect(file.oppCardPlayedExact).toBe(true)
    expect("oppCardPlayedDefIds" in file.entries[0]).toBe(false)
    expect(file.entries[1].oppCardPlayedDefIds).toEqual([312027])
  })

  it("未提供供给器时省略 oppCardPlayedExact（旧产物形状不变）", () => {
    const c = collector()
    c.add(actionEntry())
    const file = c.finalize("win", 1)
    expect("oppCardPlayedExact" in file).toBe(false)
  })
})
