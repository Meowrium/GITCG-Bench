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
import { SCOPED_VERDICT_DEBT_SHOWN, formatOfficialCombinedStats, formatScopedVerdictDebtEntries, formatScopedVerdictDebtNote, officialCombinedStats, pendingScopedReviewEntries, pendingScopedReviewRefs, ruleVerdictCoverageIssues, scopedReviewCoverage, v3EvidenceRuleRefsOf } from "./reflect-integrity.js"
import { splitThenMiss } from "./thenmiss-split.js"

describe("officialCombinedStats", () => {
  it("胜率与回合数按局数合并，declareEnd 直接合计 digest 分子分母", () => {
    const stats = officialCombinedStats(
      [{ games: 32, wins: 23, avgRounds: 9.1 }, { games: 40, wins: 9, avgRounds: 7.7 }],
      [{ totalPoints: 100, declareEnds: 10 }, { totalPoints: 300, declareEnds: 30 }],
    )
    expect(stats.winRate).toBeCloseTo(32 / 72)
    expect(stats.avgRounds).toBeCloseTo((32 * 9.1 + 40 * 7.7) / 72)
    expect(stats.declareEndShare).toBeCloseTo(40 / 400)
    expect(formatOfficialCombinedStats(stats)).toContain("directly quotable")
    expect(formatOfficialCombinedStats(stats)).toContain("revisedPredictions are forecasts")
  })

  it("空 digest 不伪造 declareEnd 百分比", () => {
    const stats = officialCombinedStats([{ games: 0, wins: 0, avgRounds: 0 }], [{ totalPoints: 0, declareEnds: 0 }])
    expect(stats.declareEndShare).toBeNull()
    expect(formatOfficialCombinedStats(stats)).toContain("n/a (0 digest points)")
  })
})

describe("scoped ruleVerdictCoverageIssues", () => {
  const declaredRefs = new Set(["general:global:1", "general:global:99", "general:phase:p:2", "single:d:opening:0", "intent:i:global:3"])
  const changedRefs = new Set(["general:global:1", "add:single:d:global:9"])
  const zeroHitRefs = new Set(["general:phase:p:2"])
  const evidenceRefs = new Set(["single:d:opening:0"])
  const input = { declaredRefs, changedRefs, zeroHitRefs, evidenceRefs }
  const scopedVerdicts = [
    { ruleRef: "general:global:1", verdict: "revise", justification: "changed from patch evidence" },
    { ruleRef: "add:single:d:global:9", verdict: "revise", justification: "added from patch evidence" },
    { ruleRef: "general:phase:p:2", verdict: "remove", justification: "zero-hit constraint evidence" },
    { ruleRef: "single:d:opening:0", verdict: "keep", justification: "reviewed evidence for opening" },
  ]

  it("只要求修改、证据、告警与显式复核项；其余声明规则无需伪造 keep", () => {
    expect(ruleVerdictCoverageIssues(scopedVerdicts, input)).toEqual([])
    const coverage = scopedReviewCoverage(scopedVerdicts, input, "scoped-complete")
    expect(coverage.scopeRuleRefs).toEqual([...changedRefs, ...zeroHitRefs, ...evidenceRefs].sort())
    expect(coverage.notReviewedRuleRefs).toEqual(["general:global:99", "intent:i:global:3"])
    expect(coverage.reviewedRuleRefs).not.toContain("general:global:99")
  })

  it("V3 证据域排除常规命中与良性落空，只保留异常和预算证据", () => {
    const refs = v3EvidenceRuleRefsOf({
      constraintByRule: { "general:global:17": 2 },
      perRuleThenMissDisabled: { "general:global:18": 1 },
      thenMissBudget: { "single:train:global:3": 4 },
      evalPerRule: { "general:global:19": 1 },
    })
    expect([...refs].sort()).toEqual(["general:global:17", "general:global:18", "general:global:19", "single:train:global:3"])
    const declared = new Set([...refs, "general:global:99", ...Array.from({ length: 20 }, (_, i) => `general:global:${i + 100}`)])
    const coverage = { declaredRefs: declared, changedRefs: new Set<string>(), zeroHitRefs: new Set<string>(), evidenceRefs: refs }
    expect(ruleVerdictCoverageIssues([], coverage)).toHaveLength(1)
    expect(ruleVerdictCoverageIssues([], coverage)[0]).toContain("missing 4 required")
    expect(ruleVerdictCoverageIssues([], coverage)[0]).not.toContain("general:global:99")
  })

  it("V3 只收 constraint：纯 availability / previewFiltered 良性落空不进入 evidenceRuleRefs", () => {
    const split = splitThenMiss(
      {
        "general:availability-only": 3,
        "general:preview-only": 4,
        "general:constraint": 5,
        "general:mixed": 4,
      },
      { "general:availability-only": 3, "general:mixed": 1 },
      { "general:preview-only": 4, "general:mixed": 1 },
    )
    expect(split.constraintByRule).toEqual({ "general:constraint": 5, "general:mixed": 2 })
    const refs = v3EvidenceRuleRefsOf({ constraintByRule: split.constraintByRule })
    expect([...refs].sort()).toEqual(["general:constraint", "general:mixed"])
    expect(refs.has("general:availability-only")).toBe(false)
    expect(refs.has("general:preview-only")).toBe(false)
  })

  it("模型显式复核项进入范围，缺证据项才报缺失", () => {
    const explicit = [...scopedVerdicts, { ruleRef: "intent:i:global:3", verdict: "keep", justification: "explicitly reviewed" }]
    expect(ruleVerdictCoverageIssues(explicit, input)).toEqual([])
    expect(scopedReviewCoverage(explicit, input, "scoped-complete").notReviewedRuleRefs).toEqual(["general:global:99"])
    const issues = ruleVerdictCoverageIssues(scopedVerdicts.slice(0, 3), input)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("missing 1 required")
    expect(issues[0]).toContain("single:d:opening:0")
  })

  it("改动不能写 keep，所有范围内判定都要理由；turn-cap 账不伪造完成", () => {
    const bad = scopedVerdicts.map((v) => v.ruleRef === "general:global:1" ? { ...v, verdict: "keep", justification: " " } : v)
    const issues = ruleVerdictCoverageIssues(bad, input).join("\n")
    expect(issues).toContain("changed this round")
    expect(issues).toContain("non-empty justification")
    const coverage = scopedReviewCoverage(scopedVerdicts.slice(0, 2), input, "turn-cap-patch-salvage")
    expect(coverage.scopeRuleRefs).toHaveLength(4)
    expect(coverage.reviewedRuleRefs).toHaveLength(2)
    expect(coverage.note).toContain("remain not-reviewed")
  })

  it("pendingScopedReviewRefs 与覆盖闸同判据（还欠哪些键 ⇒ 为空等价于收尾不会报覆盖）", () => {
    // 全交齐 ⇒ 无欠账（与 ruleVerdictCoverageIssues 的 [] 同源）
    expect(pendingScopedReviewRefs(scopedVerdicts, input)).toEqual([])
    // 少交一条证据键 ⇒ 恰好点名那一条
    expect(pendingScopedReviewRefs(scopedVerdicts.slice(0, 3), input)).toEqual(["single:d:opening:0"])
    // 四种问题都计入：改动的键写 keep + 空理由、另一条非法 verdict、一条缺理由
    const bad = [
      { ruleRef: "general:global:1", verdict: "keep", justification: " " },
      { ruleRef: "general:phase:p:2", verdict: "maybe", justification: "invalid verdict value" },
      { ruleRef: "single:d:opening:0", verdict: "keep", justification: "" },
    ]
    const pending = pendingScopedReviewRefs(bad, input)
    // `add:single:d:global:9` 是本轮改动的键、这版没交 ⇒ 也欠（与覆盖闸同一必填域）
    expect(pending).toEqual(["add:single:d:global:9", "general:global:1", "general:phase:p:2", "single:d:opening:0"])
    // 与消息通道的口径一致：三个"仍不合法"的键也都在 issues 里被点到
    const issues = ruleVerdictCoverageIssues(bad, input).join("\n")
    for (const ref of pending) expect(issues).toContain(ref)
    // 显式复核的声明键也算必填（模型自己把规则拖进范围 ⇒ 必须给它一个判定）
    expect(pendingScopedReviewRefs([{ ruleRef: "intent:i:global:3", verdict: "", justification: "x" }], input)).toContain("intent:i:global:3")
  })
})

// 审查 F1：欠账文案在 pending > 12 时不得暗示被截断的键"不必判定"。
// A 卡组必填 31 条、B 卡组 19 条，两者都超过逐条列出上限，所以这条文案正是
// 被修复场景里模型实际读到的那一句。
describe("formatScopedVerdictDebtNote（欠账文案）", () => {
  const pending31 = Array.from({ length: 31 }, (_, i) => `global:${String(i + 1).padStart(2, "0")}`).sort()

  it("空欠账不产生任何文案（调用方据此不追加文本）", () => {
    expect(formatScopedVerdictDebtNote([])).toBeNull()
  })

  it("31 条：计数正确、只列前 12 条、其余给条数且说明它们同样必填", () => {
    const note = formatScopedVerdictDebtNote(pending31)!
    expect(note).toContain("scoped verdict debt: 31 required ruleRef(s)")
    // 前 12 条逐条列出
    for (const ref of pending31.slice(0, SCOPED_VERDICT_DEBT_SHOWN)) expect(note).toContain(ref)
    // 第 13 条起不列出，但必须给出条数
    expect(note).not.toContain(pending31[SCOPED_VERDICT_DEBT_SHOWN]!)
    expect(note).toContain(`… +${31 - SCOPED_VERDICT_DEBT_SHOWN} more`)
    // 关键：截断的键仍然必填，文案必须这么说
    expect(note).toContain(`All 31 are required, including the ${31 - SCOPED_VERDICT_DEBT_SHOWN} omitted above`)
    expect(note).toContain("this line prints only the first 12")
  })

  it("31 条：权威清单指向证据段，且不再出现「未列出即 not-reviewed」的旧说法", () => {
    const note = formatScopedVerdictDebtNote(pending31)!
    expect(note).toContain("# Route audit evidence")
    expect(note).toContain("rule: list")
    // 旧文案的自我矛盾句必须消失
    expect(note).not.toContain("rules not listed here are not-reviewed")
    expect(note).not.toContain("not listed here")
    // not-reviewed 只用于"既不在清单、也不在本轮改动与零命中告警"的规则
    expect(note).toContain("appear in neither that list nor this round's changes and zero-hit warnings are not-reviewed")
    expect(note).toContain("turn-cap salvage")
  })

  it("≤12 条：不出现截断语与权威清单指引（避免多余指路）", () => {
    const note = formatScopedVerdictDebtNote(pending31.slice(0, 3))!
    expect(note).toContain("scoped verdict debt: 3 required ruleRef(s)")
    expect(note).not.toContain("… +")
    expect(note).not.toContain("omitted above")
    expect(note).not.toContain("# Route audit evidence")
    expect(note).toContain("All of them are required")
  })
})

/**
 * t2（2026-11-11）：treatment 臂的欠账通道。
 *
 * route-audit 臂的文案（`formatScopedVerdictDebtNote`）截断 12 条并指向 `# Route audit evidence`
 * 段；treatment 臂没有那一段（route-audit off），因此需要一条**逐条列全 + 带来源**的渲染。
 * 两条通道必须共用同一判据（`coverageProblemsOf`），否则早显示与收尾裁决会漂移。
 */
describe("t2：pendingScopedReviewEntries / formatScopedVerdictDebtEntries（treatment 欠账通道）", () => {
  const declaredRefs = new Set(["general:global:1", "general:global:99", "general:phase:p:2", "single:d:opening:0", "intent:i:global:3"])
  const changedRefs = new Set(["general:global:1", "add:single:d:global:9"])
  const zeroHitRefs = new Set(["general:phase:p:2"])
  const evidenceRefs = new Set(["single:d:opening:0"])
  const input = { declaredRefs, changedRefs, zeroHitRefs, evidenceRefs }

  it("与 pendingScopedReviewRefs 逐项同源（同一判据的两种视图）", () => {
    const cases = [
      [],
      [{ ruleRef: "general:global:1", verdict: "revise", justification: "x" }],
      [
        { ruleRef: "general:global:1", verdict: "keep", justification: " " },
        { ruleRef: "general:phase:p:2", verdict: "maybe", justification: "invalid" },
        { ruleRef: "single:d:opening:0", verdict: "keep", justification: "" },
      ],
      [{ ruleRef: "intent:i:global:3", verdict: "", justification: "explicitly dragged in" }],
    ]
    for (const verdicts of cases) {
      expect(pendingScopedReviewEntries(verdicts, input).map((entry) => entry.ref))
        .toEqual(pendingScopedReviewRefs(verdicts, input))
    }
  })

  it("来源按 changed > zero-hit > evidence > 显式复核归组；仍缺什么与覆盖桶同源", () => {
    const verdicts = [
      { ruleRef: "general:global:1", verdict: "keep", justification: " " },
      { ruleRef: "general:phase:p:2", verdict: "maybe", justification: "invalid verdict value" },
      { ruleRef: "single:d:opening:0", verdict: "keep", justification: "" },
      { ruleRef: "intent:i:global:3", verdict: "", justification: "explicitly dragged in" },
    ]
    const entries = pendingScopedReviewEntries(verdicts, input)
    const byRef = new Map(entries.map((entry) => [entry.ref, entry]))
    // changed（改动却写 keep；理由为空）
    expect(byRef.get("general:global:1")).toEqual({ ref: "general:global:1", sources: ["changed"], problems: ["missing-justification", "changed-kept"] })
    // zero-hit（verdict 非法）
    expect(byRef.get("general:phase:p:2")).toEqual({ ref: "general:phase:p:2", sources: ["zero-hit"], problems: ["invalid-verdict"] })
    // evidence（缺理由）
    expect(byRef.get("single:d:opening:0")).toEqual({ ref: "single:d:opening:0", sources: ["evidence"], problems: ["missing-justification"] })
    // 只在模型自己的判定里出现 ⇒ 显式复核；verdict 为空串 ⇒ invalid-verdict
    expect(byRef.get("intent:i:global:3")).toEqual({ ref: "intent:i:global:3", sources: ["explicitly-reviewed"], problems: ["invalid-verdict"] })
    // 本轮改动的 add 键没交判定 ⇒ changed + no-verdict
    expect(byRef.get("add:single:d:global:9")).toEqual({ ref: "add:single:d:global:9", sources: ["changed"], problems: ["no-verdict"] })
    // 未涉及的声明键不进必填域（not-reviewed，不合成 keep）
    expect(byRef.has("general:global:99")).toBe(false)
  })

  it("全部必填键逐条列出（31 条也不截断、不指向 route-audit 证据段）", () => {
    const refs = Array.from({ length: 31 }, (_, i) => `general:global:${String(i + 1).padStart(2, "0")}`)
    const declared = new Set(refs)
    const changed = new Set(refs)
    const entries = pendingScopedReviewEntries([], { declaredRefs: declared, changedRefs: changed, zeroHitRefs: new Set(), evidenceRefs: new Set() })
    expect(entries).toHaveLength(31)
    const note = formatScopedVerdictDebtEntries(entries)!
    expect(note).toContain("scoped verdict debt: 31 required ruleRef(s)")
    for (const ref of refs) expect(note).toContain(ref)
    // treatment 里没有那一段可指：不得出现旧指针，也不得出现截断语
    expect(note).not.toContain("# Route audit evidence")
    expect(note).not.toContain("… +")
    expect(note).not.toContain("omitted above")
    // 纪律三句仍在
    expect(note).toContain("keep|revise|remove")
    expect(note).toContain("non-empty justification")
    expect(note).toContain("stays not-reviewed and needs no entry")
    expect(note).toContain("never fabricate a bulk keep list")
    // 提前显示不放宽收尾检查
    expect(note).toContain("same coverage check the closing final runs")
    expect(note).toContain("it does not relax it")
    expect(note).toContain("turn-cap salvage")
  })

  it("改动键的 keep 被点名（含已删除规则）；已由 patch 判定覆盖的改动键单列「不要降级」", () => {
    const entries = pendingScopedReviewEntries(
      [{ ruleRef: "general:global:1", verdict: "keep", justification: "thought unchanged" }],
      input,
    )
    const note = formatScopedVerdictDebtEntries(entries, { changedRefs: [...changedRefs] })!
    expect(note).toContain("written as keep although the rule changed")
    expect(note).toContain("including one you already deleted")
    expect(note).toContain("needs revise|remove")
    // `add:single:d:global:9` 也在 changedRefs 里且未交判定 ⇒ 在欠账组里（组内按字典序），
    // 不重复进「不要降级」句
    expect(note).toContain("changed this round (needs revise|remove — keep is rejected, deleted rules included): add:single:d:global:9, general:global:1")
    // 已由 patch 判定覆盖的改动键（在 changedRefs 里、但不在欠账里）单列提醒
    const withCovered = formatScopedVerdictDebtEntries(entries, { changedRefs: ["general:global:77"] })!
    expect(withCovered).toContain("do not downgrade any of them to keep in the final")
    expect(withCovered).toContain("general:global:77")
  })

  it("空欠账不产生任何文案", () => {
    expect(formatScopedVerdictDebtEntries([])).toBeNull()
    // 全交齐 ⇒ 条目为空（同一判据下 pendingScopedReviewRefs 亦为空）
    const complete = [
      { ruleRef: "general:global:1", verdict: "revise", justification: "changed" },
      { ruleRef: "add:single:d:global:9", verdict: "revise", justification: "added" },
      { ruleRef: "general:phase:p:2", verdict: "remove", justification: "dead" },
      { ruleRef: "single:d:opening:0", verdict: "keep", justification: "reviewed" },
    ]
    expect(pendingScopedReviewEntries(complete, input)).toEqual([])
    expect(pendingScopedReviewRefs(complete, input)).toEqual([])
  })
})
