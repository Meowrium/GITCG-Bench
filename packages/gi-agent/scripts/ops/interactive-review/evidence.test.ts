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
 * 逐拍证据单测：必备键、null 带原因、过滤前后候选、global:23 的 dice/hand 核对、
 * 可恢复性读数。全部用合成夹具，不跑新对局。
 */

import { describe, expect, it } from "vitest"
import {
  assertTickEvidence,
  buildTickEvidence,
  candidateSetOf,
  checkMatchedRuleConstraints,
  mulliganDeviationOf,
  rawCandidatesOf,
  recoverabilityOf,
  validateTickEvidence,
} from "./evidence.js"
import { REQUIRED_TICK_FIELDS } from "./schema.js"
import {
  actionRequest,
  planJson,
  stateFor,
  tickInput,
  traceEntry,
} from "./fixtures/builders.js"

describe("过滤前候选面（pendingRequest）", () => {
  it("action 的两条候选按引擎序归一化，preview 伤害与费用进摘要", () => {
    const { raw, semantics } = rawCandidatesOf("action", actionRequest())
    expect(semantics).toBe("engine-actions")
    expect(raw).toHaveLength(2)
    expect(raw?.[0]).toMatchObject({ index: 0, actionCase: "useSkill", skillDefId: 16052, costSum: 3, previewDamage: 5 })
    expect(raw?.[1]).toMatchObject({ index: 1, actionCase: "elementalTuning" })
    expect(raw?.[1].costSum).toBeUndefined()
  })

  it("switchHands / chooseActive / selectCard 的候选语义各自标注", () => {
    expect(rawCandidatesOf("switchHands", { $case: "switchHands", value: { handCardDefinitionIds: [321001] } }).semantics).toBe("hand-cards")
    expect(rawCandidatesOf("chooseActive", { $case: "chooseActive", value: { candidateIds: [-1, -2] } }).raw).toHaveLength(2)
    expect(rawCandidatesOf("selectCard", { $case: "selectCard", value: { candidateDefinitionIds: [331601] } }).semantics).toBe("card-choices")
  })

  it("rerollDice 的 request 是空 message：候选面为空数组而不是 null", () => {
    const { raw, semantics } = rawCandidatesOf("rerollDice", { $case: "rerollDice", value: {} })
    expect(semantics).toBe("dice")
    expect(raw).toEqual([])
  })

  it("没有 pendingRequest 时 raw = null（不编造空集）", () => {
    expect(rawCandidatesOf("action", null).raw).toBeNull()
  })
})

describe("candidateSetOf：过滤前 vs 过滤后", () => {
  it("engine-actions 语义下算出被计划过滤掉的候选数", () => {
    const set = candidateSetOf("action", actionRequest(), traceEntry() as never)
    expect(set.rawCount).toBe(2)
    expect(set.usedCandidateCount).toBe(1)
    expect(set.droppedByPlanFilter).toBe(1)
    expect(set.chosen).not.toBeNull()
  })

  it("过滤后多于过滤前时校验报错（读数不同源）", () => {
    const ev = buildTickEvidence(tickInput())
    const broken = {
      ...ev,
      candidates: { ...ev.candidates, rawCount: 2, raw: [ev.candidates.raw![0]], usedCandidateCount: 19, droppedByPlanFilter: -17 },
    } as typeof ev
    expect(validateTickEvidence(broken).map((f) => f.code)).toContain("candidate-count-inconsistent")
  })

  it("非 action 语义不硬减（candidateCount 语义不同）", () => {
    const set = candidateSetOf("switchHands", { $case: "switchHands", value: { handCardDefinitionIds: [1, 2, 3, 4, 5] } }, traceEntry() as never)
    expect(set.rawCount).toBe(5)
    expect(set.droppedByPlanFilter).toBeNull()
  })
})

describe("buildTickEvidence", () => {
  it("P0-3 要求的每一面都能从一份文件恢复", () => {
    const ev = buildTickEvidence(tickInput())
    for (const field of REQUIRED_TICK_FIELDS) expect(ev).toHaveProperty(field)
    expect(ev.traceSeq).toBe(7)
    expect(ev.sigHash).toBe("9433c7efc86fdc83")
    expect(ev.matchedRule).toEqual({ scope: "global", priority: 23, reason: "对照组 synthetic reason" })
    expect(ev.fallbackUsed).toBe(false)
    expect(ev.thenMiss).toEqual(["global:25"])
    expect(ev.pendingMethod).toBe("action")
    expect(ev.plan.planId).toBe("2e9c81967922")
    expect(ev.plan.parentPlanId).toBe("3828fb6a6ec1")
    expect(ev.plan.armId).toBe("c806d796ef42")
    expect(ev.plan.path).toContain("plan.side0.json")
    expect(ev.opponent.matchesDeclared).toBe(false)
    expect(ev.p0MulliganDeviated).toBe(false)
    expect(ev.codeVersion.gitCommit).toBe("d874bf7837433a3cb2a8be616161c247259f4074")
    expect(ev.decision.diceTotal).toBe(2)
    expect(ev.decision.handCount).toBe(3)
    expect(ev.stateSummary?.selfHandCount).toBe(2)
    expect(validateTickEvidence(ev).filter((f) => f.severity === "error")).toEqual([])
    assertTickEvidence(ev)
  })

  it("没有 trace 条目时，逐项写 null + 原因，不推测", () => {
    const ev = buildTickEvidence(tickInput({ traceEntry: null }))
    expect(ev.traceSeq).toBeNull()
    expect(ev.sigHash).toBeNull()
    expect(ev.matchedRule).toBeNull()
    expect(ev.fallbackUsed).toBeNull()
    expect(ev.thenMiss).toBeNull()
    const fields = ev.nullReasons.map((r) => r.field)
    expect(fields).toContain("traceSeq")
    expect(fields).toContain("sigHash")
    expect(fields).toContain("matchedRule")
    expect(fields).toContain("fallbackUsed")
    expect(validateTickEvidence(ev).filter((f) => f.severity === "error")).toEqual([])
  })

  it("没有 state 时 stateView 为 null 且带原因", () => {
    const ev = buildTickEvidence(tickInput({ state: null }))
    expect(ev.stateView).toBeNull()
    expect(ev.nullReasons.some((r) => r.field === "stateView")).toBe(true)
    expect(validateTickEvidence(ev).filter((f) => f.severity === "error")).toEqual([])
  })

  it("无因 null 被校验抓住（禁止无因 null）", () => {
    const ev = buildTickEvidence(tickInput({ traceEntry: null }))
    const broken = { ...ev, nullReasons: [] } as typeof ev
    const codes = validateTickEvidence(broken).map((f) => f.code)
    expect(codes).toContain("null-without-reason")
  })

  it("planId = armId 被校验拒绝", () => {
    const ev = buildTickEvidence(tickInput())
    const broken = { ...ev, plan: { ...ev.plan, planId: ev.plan.armId } } as typeof ev
    expect(validateTickEvidence(broken).map((f) => f.code)).toContain("identity-arm-id-as-plan-id")
  })

  it("上游泄漏对手私有构成时被抹掉并留痕", () => {
    const ev = buildTickEvidence(tickInput({ state: stateFor(0, { leakOpponent: true }) }))
    expect(ev.redaction.leaksDetected).toHaveLength(2)
    const findings = validateTickEvidence(ev)
    expect(findings.some((f) => f.code === "redaction-upstream-leak" && f.severity === "warning")).toBe(true)
    expect(findings.filter((f) => f.severity === "error")).toEqual([])
  })
})

describe("mulliganDeviationOf", () => {
  const entries = (matchesRequested: boolean | null) =>
    [{ method: "switchHands", round: 0, mulligan: { matchesRequested } }] as never

  it("matchesRequested=true → 未偏离；false → 偏离", () => {
    expect(mulliganDeviationOf(entries(true))).toEqual({ value: false, source: "trace-mulligan-matchesRequested", reason: null })
    expect(mulliganDeviationOf(entries(false)).value).toBe(true)
  })

  it("不可判时给 null 与原因（不倒填）", () => {
    expect(mulliganDeviationOf(entries(null)).value).toBeNull()
    expect(mulliganDeviationOf(entries(null)).reason).toContain("不推测")
    expect(mulliganDeviationOf([]).value).toBeNull()
    expect(mulliganDeviationOf([]).source).toBe("legacy-not-recorded")
  })
})

describe("checkMatchedRuleConstraints（global:23 的 dice/hand 核对）", () => {
  it("满足自声明 when 时零矛盾", () => {
    const ticks = [buildTickEvidence(tickInput({ traceEntry: traceEntry({ diceCount: 2, handCount: 3 }) as never }))]
    const r = checkMatchedRuleConstraints(planJson(), ticks)
    expect(r.failures).toEqual([])
    expect(r.checked).toBe(2)
  })

  it("dice.total=1 却命中 global:23 时报矛盾（这是本局此前无法回答的问题）", () => {
    const ticks = [buildTickEvidence(tickInput({ traceEntry: traceEntry({ diceCount: 1, handCount: 3 }) as never }))]
    const r = checkMatchedRuleConstraints(planJson(), ticks)
    expect(r.failures).toHaveLength(1)
    expect(r.failures[0]).toMatchObject({ ruleKey: "global:23", field: "dice.total", op: ">=", expected: 2, actual: 1 })
    expect(r.failures[0].message).toContain("实际 1")
  })

  it("hand.count=1 也报矛盾", () => {
    const ticks = [buildTickEvidence(tickInput({ traceEntry: traceEntry({ diceCount: 2, handCount: 1 }) as never }))]
    const r = checkMatchedRuleConstraints(planJson(), ticks)
    expect(r.failures.map((f) => f.field)).toContain("hand.count")
  })

  it("兜底拍（没有规则命中）不参与判定", () => {
    const ticks = [buildTickEvidence(tickInput({ traceEntry: traceEntry({ fallbackUsed: true, diceCount: 1 }) as never }))]
    expect(checkMatchedRuleConstraints(planJson(), ticks).failures).toEqual([])
  })

  it("不支持的字段点名跳过，不当作通过", () => {
    const ticks = [buildTickEvidence(tickInput({ traceEntry: traceEntry({ priority: 25 }) as never }))]
    const r = checkMatchedRuleConstraints(planJson(), ticks)
    expect(r.skipped.some((s) => s.includes("opp.threat.lethal"))).toBe(true)
    expect(r.failures).toEqual([])
  })
})

describe("recoverabilityOf（过滤前后证据是否可恢复）", () => {
  it("完整证据：四层都可恢复，无 gap", () => {
    const r = recoverabilityOf(buildTickEvidence(tickInput()))
    expect(r).toMatchObject({ beforeFilter: true, afterFilter: true, playerView: true, postRedactionState: true })
    expect(r.gaps).toEqual([])
  })

  it("缺 trace：过滤后不可恢复，缺口写明原因", () => {
    const r = recoverabilityOf(buildTickEvidence(tickInput({ traceEntry: null })))
    expect(r.beforeFilter).toBe(true)
    expect(r.afterFilter).toBe(false)
    expect(r.gaps.join(" | ")).toContain("过滤后候选面")
    expect(r.gaps.join(" | ")).toContain("traceSeq")
  })

  it("缺 state：玩家视角与脱敏后读数都不可恢复", () => {
    const r = recoverabilityOf(buildTickEvidence(tickInput({ state: null })))
    expect(r.playerView).toBe(false)
    expect(r.postRedactionState).toBe(false)
  })
})
