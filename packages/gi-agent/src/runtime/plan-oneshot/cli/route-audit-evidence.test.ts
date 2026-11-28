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
 * route-audit-evidence 单测（证据集合的装配口径；设计矩阵 D 的装配侧）。
 *
 * 重点：
 * - **只收本轮真有读数的 stat 指标**（旧 run 产物缺 avgChoiceCoverage / budget 映射 ⇒
 *   对应指标不进 metrics ⇒ 引用被拒）；
 * - opening 候选只来自合法装载 + 生效层匹配的报告（错层组零候选）；
 * - anchor 引用只收侧档真实下标（缺文件 ⇒ 零引用）；
 * - alternate 候选从旁档来、chosen 标记 chosenIndex。
 */

import { describe, expect, it } from "vitest"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildRouteAuditEvidence, loadAnchorRefsForRouteAudit, openingCandidatesOf, statMetricsOf } from "./route-audit-evidence.js"
import type { OpeningProbeGroup } from "./opening-probe-section.js"
import type { OpeningProbeReport } from "../opening-probe.js"
import { OPENING_PROBE_GUARDS } from "../opening-probe.js"
import { openingEntriesSha256Of } from "../opening-candidate.js"
import { patchOpsSha256Of } from "../plan-patch.js"

function report(over: Partial<OpeningProbeReport> = {}): OpeningProbeReport {
  return {
    version: "OpeningProbeV1",
    runDir: "batches/x",
    side: 0,
    planFile: "plans/x.json",
    planId: "abcdef123456",
    gameVersion: "v4.8.0",
    seedBase: 1,
    games: 2,
    seeds: [1, 2],
    baselineSource: "fresh-arm",
    sections: ["chooseActive"],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    baseline: { profile: { games: 2, wins: 1, losses: 1, rows: [], cohorts: [], bases: [] }, coverage: [] },
    candidates: [
      {
        section: "chooseActive",
        label: "chooseActive-1209",
        value: "1209",
        planId: "cand11111111",
        runDir: "runs/chooseActive-1209",
        flipGate: { key: "firstActiveDefId", flipped: 2, total: 2, rate: 1, passed: true },
        primary: {
          endpoint: "dealtR1", role: "primary", preferred: "higher", rationale: "r", pairs: [], n: 2, decisive: 2,
          pos: 2, neg: 0, zero: 0, mean: 1, median: 1, pOneSided: 0.25, ci: null, favourableToCandidate: true,
        },
        secondary: [],
        verdict: "mechanism-shift",
        favourableToCandidate: true,
        verdictReason: "ok",
      },
    ],
    endpointsTested: 1,
    alpha: 0.05,
    alphaAdjusted: 0.05 / 3,
    strengthReadout: { endpoint: "winner", n: 2, meanHalfScore: 0, sd: 0.7, mde80HalfScore: 1.4 },
    guards: OPENING_PROBE_GUARDS,
    warnings: [],
    ...over,
  }
}

describe("statMetricsOf：只报真有读数的指标", () => {
  it("完整 summary + digest + budget ⇒ 七项齐全", () => {
    expect(statMetricsOf({
      summary: { avgCoverage: 0.9, fallbackRate: 0.1, perRuleThenMiss: {}, winRate: 0.5, avgRounds: 8 },
      digest: { totalPoints: 10 },
      thenMissBudget: { "global:5": 2 },
    })).toEqual(["coverage", "fallback", "thenMiss", "budget", "declareEnd", "winRate", "rounds"])
  })

  it("旧 run 产物缺 avgCoverage / budget ⇒ 对应指标缺席（引用会被拒）", () => {
    expect(statMetricsOf({
      summary: { fallbackRate: 0.1, winRate: 0.5, avgRounds: 8 },
      digest: { totalPoints: 0 },
    })).toEqual(["fallback", "winRate", "rounds"])
  })
})

describe("openingCandidatesOf：错层 / 降级 / 缺旁档一律零候选", () => {
  it("合法报告 ⇒ 候选带 flip 结果与 planId 溯源（旧报告无内容摘要 ⇒ 不带 entries 绑定）", () => {
    const group: OpeningProbeGroup = { label: "g", report: report(), absent: false }
    expect(openingCandidatesOf(group)).toEqual([
      { label: "chooseActive-1209", section: "chooseActive", verdict: "mechanism-shift", flipPassed: true, candidateSource: "mechanical-enumeration", favourableToCandidate: true, planId: "cand11111111" },
    ])
  })

  it("新报告 ⇒ 候选透传 entries 与 entriesSha256（严格授权的绑定对象）", () => {
    const entries = [{ characterDefId: 1209, reason: "candidate" }]
    const base = report()
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{ ...base.candidates[0]!, entries, entriesSha256: openingEntriesSha256Of(entries) }],
      },
    }
    expect(openingCandidatesOf(group)).toEqual([{
      label: "chooseActive-1209",
      section: "chooseActive",
      verdict: "mechanism-shift",
      flipPassed: true,
      candidateSource: "mechanical-enumeration",
      favourableToCandidate: true,
      planId: "cand11111111",
      entries,
      entriesSha256: openingEntriesSha256Of(entries),
    }])
  })

  it("摘要不自洽 / 带摘要但 entries 非数组 ⇒ 该候选不可引用（F6）", () => {
    const base = report()
    const entries = [{ characterDefId: 1209, reason: "candidate" }]
    const valid = { ...base.candidates[0]!, entries, entriesSha256: openingEntriesSha256Of(entries) }
    const tampered = { ...valid, entriesSha256: openingEntriesSha256Of([{ characterDefId: 1306 }]) }
    const noEntries = { ...valid, entries: undefined }
    const badShape = { ...valid, entriesSha256: "not-a-digest" }
    for (const candidate of [tampered, noEntries, badShape]) {
      const group: OpeningProbeGroup = {
        label: "g",
        absent: false,
        report: { ...base, candidates: [candidate] },
      }
      expect(openingCandidatesOf(group)).toEqual([])
    }
    // 合法候选不受牵连
    const group: OpeningProbeGroup = { label: "g", absent: false, report: { ...base, candidates: [valid] } }
    expect(openingCandidatesOf(group)).toHaveLength(1)
  })

  it("错层（layerMismatch）⇒ 报告被 loader 置 null ⇒ 零候选", () => {
    const group: OpeningProbeGroup = {
      label: "g",
      report: null,
      absent: false,
      layer: "single:hongniu",
      layerMismatch: { expected: "single:hongniu", expectedPlanId: "aaaa", actualPlanId: "bbbb" },
      degradedReason: "mismatch",
    }
    expect(openingCandidatesOf(group)).toEqual([])
    expect(openingCandidatesOf(undefined)).toEqual([])
  })

  it("冻结复合计划报告 ⇒ candidateSource=frozen-composite-plan + frozenPlan 摘要（叶数只留有限数值）", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const base = report({ candidateSource: "frozen-composite-plan" })
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{
          ...base.candidates[0]!,
          entries,
          entriesSha256: openingEntriesSha256Of(entries),
          frozenPlan: {
            file: "candidate.json",
            sha256: "b".repeat(64),
            planId: "frozen-plan-1",
            parentPlanId: "parent-plan",
            diff: [],
            diffSummary: { opening: 23, rules: 314, bogus: Number.NaN },
          },
        }],
      },
    }
    expect(openingCandidatesOf(group)).toMatchObject([{
      label: "chooseActive-1209",
      candidateSource: "frozen-composite-plan",
      // P1-7：parentPlanId 是整包绑定的一部分，必须透传（旧旁档缺键时不补）。
      frozenPlan: { planId: "frozen-plan-1", sha256: "b".repeat(64), parentPlanId: "parent-plan", diffSummary: { opening: 23, rules: 314 } },
    }])
  })

  it("冻结报告带 canonical ops / opsSha256 / predictions ⇒ 候选透传服务端 payload（useCandidateOps 的绑定来源）", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const ops = [{ op: "revise", ruleRef: "global:5", reason: "audited rule" }, { op: "revise_opening", section: "chooseActive", entries, reason: "audited opening" }]
    const predictions = { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] }
    const base = report({ candidateSource: "frozen-composite-plan" })
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{
          ...base.candidates[0]!,
          entries,
          entriesSha256: openingEntriesSha256Of(entries),
          frozenPlan: {
            file: "candidate.json",
            sha256: "e".repeat(64),
            planId: "frozen-plan-4",
            parentPlanId: "d".repeat(12),
            diff: [],
            diffSummary: { opening: 2, rules: 2 },
            atomicExpressible: true,
            ops,
            opsSha256: patchOpsSha256Of(ops as never),
            predictions,
          },
        }],
      },
    }
    const [candidate] = openingCandidatesOf(group)
    expect(candidate?.frozenPlan?.ops).toEqual(ops)
    expect(candidate?.frozenPlan?.opsSha256).toBe(patchOpsSha256Of(ops as never))
    expect(candidate?.frozenPlan?.predictions).toEqual(predictions)
  })

  it("候选自带 frozenPlan、报告顶层未标来源 ⇒ 仍判 frozen-composite-plan（手改旁档不漏判）", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const base = report()
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{
          ...base.candidates[0]!,
          entries,
          entriesSha256: openingEntriesSha256Of(entries),
          frozenPlan: {
            file: "candidate.json",
            sha256: "c".repeat(64),
            planId: "frozen-plan-2",
            parentPlanId: null,
            diff: [],
            diffSummary: {},
          },
        }],
      },
    }
    const [candidate] = openingCandidatesOf(group)
    expect(candidate?.candidateSource).toBe("frozen-composite-plan")
    expect(candidate?.frozenPlan).toEqual({ planId: "frozen-plan-2", sha256: "c".repeat(64), parentPlanId: null, diffSummary: {} })
  })

  it("旧旁档的 frozenPlan 缺 parentPlanId ⇒ 不补键（复合分支会因身份不完整拒绝，单字段路径不受影响）", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const base = report({ candidateSource: "frozen-composite-plan" })
    const legacyFrozen = {
      file: "candidate.json",
      sha256: "d".repeat(64),
      planId: "frozen-plan-3",
      diff: [],
      diffSummary: { opening: 1, rules: 2 },
    }
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{ ...base.candidates[0]!, entries, entriesSha256: openingEntriesSha256Of(entries), frozenPlan: legacyFrozen as never }],
      },
    }
    const [candidate] = openingCandidatesOf(group)
    expect(candidate?.frozenPlan && "parentPlanId" in candidate.frozenPlan).toBe(false)
    expect(candidate?.frozenPlan?.diffSummary).toEqual({ opening: 1, rules: 2 })
  })

  it("D3：非空叶级 diff 透传到候选（有界渲染的输入）；空 diff 不写键", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const base = report({ candidateSource: "frozen-composite-plan" })
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{
          ...base.candidates[0]!,
          entries,
          entriesSha256: openingEntriesSha256Of(entries),
          frozenPlan: {
            file: "candidate.json",
            sha256: "e".repeat(64),
            planId: "frozen-plan-diff",
            parentPlanId: "parent-plan",
            diff: [{ path: "opening.chooseActive[0].characterDefId", before: 1305, after: 1209 }],
            diffSummary: { opening: 1 },
          },
        }],
      },
    }
    const [candidate] = openingCandidatesOf(group)
    expect(candidate?.frozenPlan?.diff).toEqual([{ path: "opening.chooseActive[0].characterDefId", before: 1305, after: 1209 }])
    expect(candidate?.frozenPlan && "diff" in candidate.frozenPlan).toBe(true)
  })

  it("D3：ops / opsBlockers / atomicExpressible 透传（新报告；旧报告无键不变）", () => {
    const entries = [{ characterDefId: 1209, reason: "bundle" }]
    const base = report({ candidateSource: "frozen-composite-plan" })
    const group: OpeningProbeGroup = {
      label: "g",
      absent: false,
      report: {
        ...base,
        candidates: [{
          ...base.candidates[0]!,
          entries,
          entriesSha256: openingEntriesSha256Of(entries),
          frozenPlan: {
            file: "candidate.json",
            sha256: "f".repeat(64),
            planId: "frozen-plan-ops",
            parentPlanId: "parent-plan",
            diff: [],
            diffSummary: { opening: 1 },
            ops: [{ op: "revise", ruleRef: "global:2", reason: "x" }],
            atomicExpressible: true,
          },
        }],
      },
    }
    const [candidate] = openingCandidatesOf(group)
    expect(candidate?.frozenPlan?.ops).toEqual([{ op: "revise", ruleRef: "global:2", reason: "x" }])
    expect(candidate?.frozenPlan?.atomicExpressible).toBe(true)
    const blocked: OpeningProbeGroup = {
      ...group,
      report: {
        ...group.report!,
        candidates: [{
          ...group.report!.candidates[0]!,
          frozenPlan: {
            file: "candidate.json",
            sha256: "f".repeat(64),
            planId: "frozen-plan-ops",
            parentPlanId: "parent-plan",
            diff: [],
            diffSummary: { opening: 1 },
            atomicExpressible: false,
            opsBlockers: ["sets-writer @ rules[2].sets: nope"],
          },
        }],
      },
    }
    expect(openingCandidatesOf(blocked)[0]?.frozenPlan?.opsBlockers).toEqual(["sets-writer @ rules[2].sets: nope"])
    expect(openingCandidatesOf(blocked)[0]?.frozenPlan?.atomicExpressible).toBe(false)
  })

  it("prereg-override 来源原样透传（仍可授权：不是包级）", () => {
    const group: OpeningProbeGroup = { label: "g", report: report({ candidateSource: "prereg-override" }), absent: false }
    expect(openingCandidatesOf(group)[0]?.candidateSource).toBe("prereg-override")
    expect(openingCandidatesOf(group)[0]?.frozenPlan).toBeUndefined()
  })
})

describe("buildRouteAuditEvidence：P1-7 基线身份透传（复合 parent 校验）", () => {
  it("单树 basePlanId / portfolio layerBasePlanIds 原样装配；缺省不写键", () => {
    const single = buildRouteAuditEvidence({ portfolio: false, groups: [], basePlanId: "aaaaaaaaaaaa" })
    expect(single.basePlanId).toBe("aaaaaaaaaaaa")
    expect("layerBasePlanIds" in single).toBe(false)
    const legacy = buildRouteAuditEvidence({ portfolio: false, groups: [] })
    expect("basePlanId" in legacy).toBe(false)
    // D4：内容寻址基线身份同样透传；缺省不写键（旧装配逐字节不变）。
    const d4 = buildRouteAuditEvidence({
      portfolio: false,
      groups: [],
      basePlanId: "aaaaaaaaaaaa",
      basePlanIdComputed: "bbbbbbbbbbbb",
      layerBasePlanIdComputed: { general: "cccccccccccc" },
    })
    expect(d4.basePlanIdComputed).toBe("bbbbbbbbbbbb")
    expect(d4.layerBasePlanIdComputed).toEqual({ general: "cccccccccccc" })
    const portfolio = buildRouteAuditEvidence({ portfolio: true, groups: [], layers: ["general", "single:A"], layerBasePlanIds: { general: "111111111111", "single:A": "222222222222" } })
    expect(portfolio.layerBasePlanIds).toEqual({ general: "111111111111", "single:A": "222222222222" })
  })
})

describe("buildRouteAuditEvidence：合并规则键 / anchor / alternate", () => {
  it("逐组合并；opening 候选与 stat 指标按组合自", () => {
    const ev = buildRouteAuditEvidence({
      portfolio: false,
      groups: [
        {
          label: "g1",
          summary: { avgCoverage: 0.9, winRate: 0.5 },
          ruleRefs: ["global:5", "phase:burst:20"],
          openingProbe: { label: "g1", report: report(), absent: false },
          anchorRefs: ["anchor:g1:killMath[0]"],
        },
        { label: "g2", summary: { winRate: 0.4 }, ruleRefs: ["global:5", "global:6"] },
      ],
      alternates: [{ index: 0, chosen: true }, { index: 2, chosen: false }],
    })
    expect([...ev.ruleRefs].sort()).toEqual(["global:5", "global:6", "phase:burst:20"])
    expect([...ev.anchorRefs]).toEqual(["anchor:g1:killMath[0]"])
    expect(ev.groups[0].metrics).toEqual(["coverage", "winRate"])
    expect(ev.groups[1].metrics).toEqual(["winRate"])
    expect(ev.groups[0].openingCandidates).toHaveLength(1)
    expect(ev.groups[1].openingCandidates).toHaveLength(0)
    expect(ev.alternates).toEqual([{ index: 0, chosen: true }, { index: 2, chosen: false }])
    expect(ev.layers).toBeNull()
  })

  it("alternates 缺省 ⇒ null（alternate 引用全拒）；portfolio 层清单透传", () => {
    const ev = buildRouteAuditEvidence({
      portfolio: true,
      groups: [{ label: "g1", summary: { winRate: 0.5 }, ruleRefs: [] }],
      layers: ["general", "single:hongniu"],
    })
    expect(ev.alternates).toBeNull()
    expect(ev.layers).toEqual(["general", "single:hongniu"])
    expect(ev.portfolio).toBe(true)
  })
})

describe("loadAnchorRefsForRouteAudit：只读侧档、真实下标", () => {
  it("读到 killMath / comboLines 的逐条引用；缺文件 ⇒ 空集合（不臆造）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "route-audit-anchor-"))
    await writeFile(join(dir, "plan.side0.anchor-assertions.json"), JSON.stringify({
      version: "AnchorAssertionsV1",
      killMath: [{}, {}],
      comboLines: [{}],
    }), "utf-8")
    const empty = await mkdtemp(join(tmpdir(), "route-audit-anchor-empty-"))
    const refs = await loadAnchorRefsForRouteAudit([
      { label: "g1", dir },
      { label: "g2", dir: empty },
    ], 0)
    expect(refs.get("g1")).toEqual([
      "anchor:g1:killMath[0]",
      "anchor:g1:killMath[1]",
      "anchor:g1:comboLines[0]",
    ])
    expect(refs.get("g2")).toEqual([])
  })

  it("坏 JSON ⇒ 该组空集合（不阻断）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "route-audit-anchor-bad-"))
    await writeFile(join(dir, "plan.side0.anchor-assertions.json"), "{ not json", "utf-8")
    const refs = await loadAnchorRefsForRouteAudit([{ label: "g", dir }], 0)
    expect(refs.get("g")).toEqual([])
  })
})

describe("方向字段透传（授权侧另行判定）", () => {
  it("favourableToCandidate 原样透传 true/false/null；旧旁档缺字段则缺省", () => {
    const base = report()
    const entries = [{ characterDefId: 1209, reason: "candidate" }]
    const make = (favourable: boolean | null | undefined) => {
      const candidate: Record<string, unknown> = { ...base.candidates[0]!, entries, entriesSha256: openingEntriesSha256Of(entries) }
      if (favourable !== undefined) candidate.favourableToCandidate = favourable
      else delete candidate.favourableToCandidate
      return candidate
    }
    const of = (candidate: Record<string, unknown>) =>
      openingCandidatesOf({
        label: "g",
        absent: false,
        report: { ...base, candidates: [candidate] as unknown as OpeningProbeReport["candidates"] },
      })[0]?.favourableToCandidate
    expect(of(make(true))).toBe(true)
    expect(of(make(false))).toBe(false)
    expect(of(make(null))).toBeNull()
    expect(of(make(undefined))).toBeUndefined()
  })
})
