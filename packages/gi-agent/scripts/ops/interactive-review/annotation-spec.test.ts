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
 * 标注口径单测（P2-7 / P0-6 / P1-8）：
 * 枚举都有判定规则与反例、能力清单能挡住「不可表达」的误判、证据等级按逐拍证据判、
 * 第二复核缺口的严重度按新旧记录分层、correction 与行构成可校验。
 */

import { describe, expect, it } from "vitest"
import {
  ANNOTATION_SPEC_VERSION,
  CAPABILITY_CLASS_RULES,
  CAPABILITY_INVENTORY,
  EVIDENCE_GRADE_RULES,
  EXPRESSIBILITY_RULES,
  FAILURE_TYPE_ALIASES,
  FAILURE_TYPE_RULES,
  REVIEW_CHECKLIST,
  SECOND_REVIEW_POLICY,
  STATIC_DERIVABLE_FACTS,
  VERDICT_RULES,
  auditAnnotations,
  canonicalFailureTypes,
  effectiveRecords,
  secondReviewCoverage,
  capabilityClassOf,
  evidenceGradeOf,
  inventoryHits,
  liveNumberClaims,
  secondReviewMissing,
} from "./annotation-spec.js"
import {
  CAPABILITY_CLASSES,
  EVIDENCE_GRADES,
  EXPRESSIBILITY,
  FAILURE_TYPES,
  REVIEW_RECORD_VERSION,
  VERDICTS,
  type ReviewRecordV2,
} from "./schema.js"

function record(overrides: Record<string, unknown> = {}): ReviewRecordV2 {
  return {
    recordVersion: REVIEW_RECORD_VERSION,
    session: "synthetic-session",
    game: "synthetic-game",
    tick: 1,
    tickEvidencePath: "ticks/000001.json",
    round: 4,
    side: 0,
    sigHash: "9433c7efc86fdc83",
    traceSeq: 7,
    humanAction: { case: "useSkill", skillDefId: 16052 },
    treeAction: null,
    treeAvailability: "live_shadow",
    expressibility: "expressible_miss",
    verdict: "uncertain",
    failureType: [],
    rationale: "synthetic",
    confidence: "high",
    anchored: false,
    hindsight: false,
    evidence: [],
    nullReasons: [],
    ...overrides,
  } as ReviewRecordV2
}

function legacy(overrides: Record<string, unknown> = {}): ReviewRecordV2 {
  const rec = record(overrides) as unknown as Record<string, unknown>
  delete rec.recordVersion
  return rec as unknown as ReviewRecordV2
}

const codes = (findings: { code: string }[]): string[] => findings.map((f) => f.code)

describe("枚举口径", () => {
  it("每个取值都有定义、判定规则与反例", () => {
    expect(ANNOTATION_SPEC_VERSION).toBeGreaterThanOrEqual(1)
    const groups: [string, Record<string, { definition: string; decisionRule: string; counterexamples: string[] }>][] = [
      ["expressibility", EXPRESSIBILITY_RULES as never],
      ["verdict", VERDICT_RULES as never],
      ["failureType", FAILURE_TYPE_RULES as never],
      ["capabilityClass", CAPABILITY_CLASS_RULES as never],
      ["evidenceGrade", EVIDENCE_GRADE_RULES as never],
    ]
    for (const [name, rules] of groups) {
      for (const [value, rule] of Object.entries(rules)) {
        expect(rule.definition, name + "." + value + " definition").toBeTruthy()
        expect(rule.decisionRule, name + "." + value + " decisionRule").toBeTruthy()
        expect(rule.counterexamples.length, name + "." + value + " counterexamples").toBeGreaterThan(0)
      }
    }
    expect(Object.keys(EXPRESSIBILITY_RULES).sort()).toEqual([...EXPRESSIBILITY].sort())
    expect(Object.keys(VERDICT_RULES).sort()).toEqual([...VERDICTS].sort())
    expect(Object.keys(FAILURE_TYPE_RULES).sort()).toEqual([...FAILURE_TYPES].sort())
    expect(Object.keys(CAPABILITY_CLASS_RULES).sort()).toEqual([...CAPABILITY_CLASSES].sort())
    expect(Object.keys(EVIDENCE_GRADE_RULES).sort()).toEqual([...EVIDENCE_GRADES].sort())
  })

  it("能力分类把「计划未写」与「语言不支持」分开", () => {
    expect(capabilityClassOf("expressible_miss")).toBe("plan-not-written")
    expect(capabilityClassOf("underspecified")).toBe("plan-not-written")
    expect(capabilityClassOf("not_expressible")).toBe("language-unsupported")
    expect(capabilityClassOf("expressible_hit")).toBe("not-applicable")
    expect(capabilityClassOf(undefined)).toBeNull()
  })

  it("历史标签单独映射，不并入枚举", () => {
    expect(FAILURE_TYPES).not.toContain("rule_not_using_available_field" as never)
    expect(FAILURE_TYPE_ALIASES.rule_not_using_available_field.canonical).toBe("no_rule")
    expect(FAILURE_TYPE_ALIASES.kill_missed.canonical).toBe("wrong_priority")
    expect(canonicalFailureTypes(["rule_not_using_available_field"])).toEqual({
      canonical: ["no_rule"],
      aliased: [{ from: "rule_not_using_available_field", to: "no_rule" }],
      unmapped: [],
    })
    expect(canonicalFailureTypes(["kill_missed", "defense"]).canonical).toEqual(["wrong_priority", "defense"])
    expect(canonicalFailureTypes(["bogus"]).unmapped).toEqual(["bogus"])
  })
})

describe("能力清单（P0-6 审查清单）", () => {
  it("点名四类既有能力，且与审查清单同源", () => {
    const ids = CAPABILITY_INVENTORY.map((c) => c.id)
    expect(ids).toContain("actionspec-declare-end")
    expect(ids).toContain("kills-damage-min")
    expect(ids).toContain("gameplan-v2-script-steps")
    expect(ids).toContain("duplicate-support-coexist")
    expect(REVIEW_CHECKLIST).toBe(CAPABILITY_INVENTORY)
    for (const item of CAPABILITY_INVENTORY) {
      expect(item.source).toContain("packages/")
      expect(item.expressibleAs.length).toBeGreaterThan(0)
      expect(item.counterexample.length).toBeGreaterThan(0)
    }
  })

  it("记录文本能对上能力项", () => {
    expect(inventoryHits("计划侧没有任何 declareEnd 规则，语汇缺位").map((i) => i.id)).toContain("actionspec-declare-end")
    expect(inventoryHits("需要新增 self.canKillActive 才能表达斩杀").map((i) => i.id)).toContain("kills-damage-min")
    expect(inventoryHits("计划按单拍首条命中，无法表达跨拍序列").map((i) => i.id)).toContain("gameplan-v2-script-steps")
    expect(inventoryHits("第二张阿圆换不到任何新能力").map((i) => i.id)).toContain("duplicate-support-coexist")
    expect(inventoryHits("调和后占卜天气")).toHaveLength(0)
  })
})

describe("证据等级（P1-8）", () => {
  it("只有指向逐拍证据的记录才算可复算", () => {
    expect(evidenceGradeOf(record(), { hasTickEvidence: true })).toBe("recomputable")
    expect(evidenceGradeOf(record(), { hasTickEvidence: false })).toBe("transcript-consistent-not-recomputable")
    expect(evidenceGradeOf(record({ tickEvidencePath: null }), { hasTickEvidence: true })).toBe(
      "transcript-consistent-not-recomputable",
    )
  })

  it("实时数值片段能被点名，静态费用不被当作实时读数", () => {
    expect(liveNumberClaims(["shadow threat: {maxDamage: 8, lethal: true}"])).toContain("maxDamage: 8")
    expect(liveNumberClaims(["shadow: previewDamage=5, mainTargetDefId=1401"])).toContain("previewDamage=5")
    expect(liveNumberClaims(["mcp:骰数 3->4，之后重击"])).toContain("骰数 3->4")
    expect(liveNumberClaims(["data/food.ts:59 莲花酥 1 费"])).toEqual([])
  })

  it("静态可推导事实单列（莲花酥 1 费、爆发 3 雷 + 3 能量）", () => {
    const text = STATIC_DERIVABLE_FACTS.map((f) => f.claim + f.fact).join("\n")
    expect(text).toContain("莲花酥是 1 费")
    expect(text).toContain("3 雷 + 3 能量")
    expect(text).toContain("怒目鬼王不减费")
  })
})

describe("第二复核（P2-7）", () => {
  it("human_better / tree_better 缺复核会被点名", () => {
    const records = [
      record({ verdict: "human_better" }),
      record({ verdict: "uncertain" }),
      record({ verdict: "tree_better", secondReview: { reviewer: "r2", verdict: "tree_better", at: "2026-11-17T00:00:00Z" } }),
    ]
    expect(secondReviewMissing(records)).toEqual([{ index: 0, ref: "\u00231", verdict: "human_better" }])
    expect(SECOND_REVIEW_POLICY.requiredFor).toContain("human_better")
  })
})

describe("auditAnnotations", () => {
  it("旧记录违反口径记 warning，新记录记 error", () => {
    const oldFindings = auditAnnotations({ records: [legacy({ verdict: "human_better" })] })
    expect(codes(oldFindings)).toContain("human-better-without-second-review")
    expect(oldFindings.find((f) => f.code === "human-better-without-second-review")?.severity).toBe("warning")

    const newFindings = auditAnnotations({ records: [record({ verdict: "human_better" })] })
    expect(newFindings.find((f) => f.code === "human-better-without-second-review")?.severity).toBe("error")
  })

  it("not_expressible 与能力清单冲突时判错", () => {
    const findings = auditAnnotations({
      records: [record({ expressibility: "not_expressible", rationale: "计划侧没有 declareEnd，语汇缺位" })],
    })
    expect(codes(findings)).toContain("not-expressible-but-inventory-supports")
  })

  it("缺 expressibility 会提示，分类与 expressibility 冲突判错", () => {
    const missing = auditAnnotations({ records: [record({ expressibility: undefined })] })
    expect(missing.find((f) => f.code === "expressibility-missing")?.severity).toBe("warning")
    const conflict = auditAnnotations({
      records: [record({ expressibility: "not_expressible", capabilityClass: "plan-not-written" })],
    })
    expect(codes(conflict)).toContain("capability-class-conflict")
  })

  it("证据等级不得高于实际：声明可复算但没有逐拍证据判错", () => {
    const overstated = auditAnnotations({
      records: [record({ tickEvidencePath: null, evidenceGrade: "recomputable" })],
    })
    expect(codes(overstated)).toContain("evidence-grade-overstated")
    // 没有声明时等级由 evidenceGradeOf 推导，不判错（清单由汇总列 liveNumberRecordsWithoutTick）
    const derivedOnly = auditAnnotations({
      records: [record({ tickEvidencePath: null, evidence: ["shadow threat: {maxDamage: 8}"] })],
      tickLinkedIndices: new Set(),
    })
    expect(codes(derivedOnly)).not.toContain("evidence-grade-overstated")
  })

  it("静态规则推读不能支撑 match", () => {
    const findings = auditAnnotations({
      records: [record({ treeAvailability: "static_rule_read", verdict: "match" })],
    })
    expect(codes(findings)).toContain("static-rule-read-as-match")
  })

  it("correction 必须字段齐全、目标存在且不重复", () => {
    const bad = auditAnnotations({
      records: [
        record(),
        { session: "s", game: "g", kind: "correction", target: { record: "game_result" }, field: "note" } as never,
        { session: "s", game: "g", kind: "correction", target: { ref: "#9" }, field: "x", prior: "a", corrected: "b", reason: "r" } as never,
      ],
    })
    expect(codes(bad)).toContain("correction-schema-invalid")
    expect(codes(bad)).toContain("correction-unknown-target")
  })

  it("行构成按 22 + 1 + 1 校验", () => {
    const rows = [
      record(),
      { session: "s", game: "g", kind: "game_result", winner: 1, humanSide: 1, rounds: 6, note: "x" } as never,
      { session: "s", game: "g", kind: "followup_check", topic: "t" } as never,
    ]
    expect(codes(auditAnnotations({ records: rows, expectedRows: { decision: 1, gameResult: 1, followupCheck: 1 } }))).not.toContain(
      "row-composition-mismatch",
    )
    expect(codes(auditAnnotations({ records: rows, expectedRows: { decision: 22, gameResult: 1, followupCheck: 1 } }))).toContain(
      "row-composition-mismatch",
    )
  })
})

describe("限定第二复核（t12 口径）", () => {
  const qualifiedReview = {
    reviewer: "decision",
    verdict: "human_better" as const,
    at: "2026-11-17",
    basis: "transcript-consistent-not-recomputable" as const,
    scope: ["same-tick-kill"],
    notCovering: ["independent-replay", "kills-true-verification", "plan-level-better", "win-rate-evidence"],
    source: "t12",
    note: "仅确认转录一致的当拍立即斩杀",
  }

  it("限定复核被记为已记录，并单列 scope / notCovering（不是人工通过）", () => {
    const records = [record({ verdict: "human_better", secondReview: qualifiedReview })]
    const coverage = secondReviewCoverage(records)
    expect(coverage).toMatchObject({ required: 1, recorded: 1, missing: [] })
    expect(coverage.qualified).toEqual([
      {
        ref: "\u00231",
        reviewer: "decision",
        verdict: "human_better",
        basis: "transcript-consistent-not-recomputable",
        scope: ["same-tick-kill"],
        notCovering: ["independent-replay", "kills-true-verification", "plan-level-better", "win-rate-evidence"],
        source: "t12",
      },
    ])
    const findings = auditAnnotations({ records })
    expect(codes(findings)).not.toContain("human-better-without-second-review")
    expect(codes(findings)).not.toContain("second-review-scope-undocumented")
  })

  it("带 scope 的复核必须写 notCovering，否则判错", () => {
    const records = [record({ verdict: "human_better", secondReview: { ...qualifiedReview, notCovering: [] } })]
    expect(codes(auditAnnotations({ records }))).toContain("second-review-scope-undocumented")
  })

  it("复核 verdict 与记录 verdict 不一致判错（改判必须同时有 correction）", () => {
    const records = [record({ verdict: "human_better", secondReview: { ...qualifiedReview, verdict: "uncertain" } })]
    expect(codes(auditAnnotations({ records }))).toContain("second-review-verdict-mismatch")
  })

  it("原文出现超出限定范围的结论时给 warning", () => {
    const records = [
      record({
        verdict: "human_better",
        secondReview: qualifiedReview,
        rationale: "这次 kills: true 回放已确认，整体计划更优且胜率更高",
      }),
    ]
    expect(codes(auditAnnotations({ records }))).toContain("claim-exceeds-review-scope")
  })

  it("结构化 correction 的 value 写入有效视图（secondReview），覆盖率随之更新", () => {
    const records = [
      record({ verdict: "human_better" }),
      {
        session: "synthetic-session",
        game: "synthetic-game",
        kind: "correction",
        target: { record: "decision", ref: "\u00231" },
        field: "secondReview",
        prior: "（未记录）",
        corrected: "限定复核（reviewer=decision，source=t12）",
        reason: "t12 裁决",
        value: qualifiedReview,
      } as never,
    ]
    const eff = effectiveRecords(records)
    expect((eff[0] as unknown as Record<string, unknown>).secondReview).toMatchObject({ reviewer: "decision", scope: ["same-tick-kill"] })
    expect(secondReviewCoverage(eff)).toMatchObject({ required: 1, recorded: 1, missing: [] })
    expect(codes(auditAnnotations({ records: eff }))).not.toContain("human-better-without-second-review")
  })
})
