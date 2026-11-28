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
 * route-audit 单测（`--route-audit on` 的判据层；设计矩阵 A/B/C/D/F/G + 审查修复 R2/R3）。
 *
 * 覆盖：
 * - A. 五分支各一正例 + 拒绝面（缺证据 / 错引用 / opening-only switch / Single full
 *   reauthor / 分支与后续命令不符）；
 * - B. 审计是首步：未审计的任何改树命令被拒；重复审计被拒；`--turns < 3` 由 CLI 拦截
 *   （此处只钉纯函数侧的「一次性」语义）；
 * - C. opening 候选授权只认 flip-gate 通过的 mechanism-shift / mechanism-flag
 *   （no-op / no-shift / no-flip / insufficient 与 L0 描述一律不授权）；
 * - D. 证据集合的跨组 / 错层 / 不存在引用被拒；opening replay 形态的引用走点名禁令；
 * - F. keep 的 planId 不变闸（内容寻址；非 keep 分支恒放行）；
 * - G. `changed 0/N`（no-op）在段文本与拒绝文案里都明写「不是原路线健康证明」；
 * - R2（审查 t3）：opening_rewrite 的证据必须绑定 targetLayer + openingSections
 *   （跨层 / 跨 section / 跨组混用一律在改树前拒绝，含同层同 section 正例）；
 * - R3（审查 t3）：portfolio 未注入锚点 / 替代路线正文 ⇒ anchor / alternate refs
 *   不在闭集内（单树的合法 route_switch 不受影响）。
 * - 收敛修复（2026-10-29）：不用 targetLayer / openingSections 的分支**忽略并 advisory**
 *   （不再整条拒收 —— 实测白吃 1 轮/单元，A 组 3/3 turn-cap 的触发因素之一）；分支专属的
 *   实质载荷（routeSwitch / replacementRoute）仍拒；零命中告警键作为闭集成员可引用。
 * - P0-1：`candidateSource=frozen-composite-plan`（或候选自带 `frozenPlan`）的包级候选
 *   **恒不授权** opening_rewrite（flip + mechanism + favourable 全正向也一样），证据段
 *   不打印可复制 entries，单字段候选的同条件授权照旧。
 */

import { describe, expect, it } from "vitest"
import {
  candidatePlanBindingCanonicalOf,
  formatRouteAuditEvidenceSection,
  formatRouteAuditSummary,
  keepBranchPlanIdIssues,
  openingCandidateAuthorises,
  parseRouteAuditMode,
  parseRouteAuditRef,
  routeAuditGate,
  routeAuditOpLayerOf,
  routeAuditPatchAttemptOf,
  validateRouteAuditCommand,
  type RouteAuditAtomicSetView,
  type RouteAuditCommand,
  type RouteAuditEvidence,
  type RouteAuditOpeningCandidate,
  type RouteAuditPatchOpView,
  type RouteAuditRuntimeState,
  type RouteAuditStatGroup,
} from "./route-audit.js"
import { openingEntriesSha256Of } from "../opening-candidate.js"
import { applyPlanPatch, atomicSetCommitOf, parsePlanPatchCommand, patchOpsSha256Of } from "../plan-patch.js"
import { compositeExpressibilityOf } from "../composite-expressibility.js"
import { computePlanId, normalizePlanNumericFields } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

// ── 测试用证据集合 ───────────────────────────────────────────────────────

function evidence(over: Partial<RouteAuditEvidence> = {}): RouteAuditEvidence {
  return {
    portfolio: false,
    groups: [
      {
        label: "vs-hongniu",
        metrics: ["coverage", "fallback", "thenMiss", "declareEnd", "winRate", "rounds"],
        openingCandidates: [
          cand("chooseActive-1209", "chooseActive"),
          cand("chooseActive-1306", "chooseActive", "no-flip", false),
          cand("mulligan-drop-keep-0-pyro", "mulligan", "no-shift", true),
        ],
      },
      {
        label: "vs-shuizao",
        metrics: ["coverage", "fallback", "winRate", "rounds"],
        openingCandidates: [],
      },
    ],
    ruleRefs: new Set(["global:5", "phase:burst:20", "single:hongniu:global:3"]),
    anchorRefs: new Set(["anchor:vs-hongniu:killMath[0]", "anchor:vs-hongniu:comboLines[1]"]),
    alternates: [
      { index: 0, chosen: true },
      { index: 1, chosen: false },
    ],
    layers: null,
    // P1-7：复合绑定的 parent 必须等于基线（被替换）计划；测试默认用 PACKAGE_BINDING 的 parent。
    basePlanId: "dd4e7337bba8",
    // D4：声明 id 与内容寻址 id 默认一致；失配用例显式覆盖。
    basePlanIdComputed: "dd4e7337bba8",
    ...over,
  }
}

function axis(verdict: "keep" | "revise" | "unknown", refs: string[] = []): { verdict: string; summary: string; evidenceRefs: string[] } {
  return { verdict, summary: `${verdict} axis`, evidenceRefs: refs }
}

// R2/R3：可控制生效层与候选的证据组（单树测试仍用上面的 `evidence()` 默认组）
function groupOf(label: string, over: Partial<RouteAuditStatGroup> = {}): RouteAuditStatGroup {
  return { label, metrics: ["coverage", "winRate"], openingCandidates: [], ...over }
}

/** 候选的测试 entries：内容由 label 决定（不同 label ⇒ 不同摘要） */
function entriesOf(label: string): unknown[] {
  return [{ characterDefId: 1209, reason: `candidate ${label}` }]
}

function cand(
  label: string,
  section: RouteAuditOpeningCandidate["section"],
  verdict: RouteAuditOpeningCandidate["verdict"] = "mechanism-shift",
  flipPassed = true,
  entries: unknown[] = entriesOf(label),
  favourable: boolean | null | undefined = true,
): RouteAuditOpeningCandidate {
  return {
    label,
    section,
    verdict,
    flipPassed,
    planId: `plan-${label}`,
    entries,
    entriesSha256: openingEntriesSha256Of(entries),
    // undefined = 旧旁档缺方向字段（legacy）；null = 报告明确不可判。
    ...(favourable !== undefined ? { favourableToCandidate: favourable } : {}),
  }
}

/** 包级候选（`--candidate-plan` 的冻结复合计划）：flip / 判定词 / 方向全正向也不授权 */
function compositeCand(over: Partial<RouteAuditOpeningCandidate> = {}): RouteAuditOpeningCandidate {
  return {
    ...cand("chooseActive-composite", "chooseActive"),
    candidateSource: "frozen-composite-plan",
    frozenPlan: { planId: "frozen-plan-1", sha256: "a".repeat(64), diffSummary: { opening: 23, rules: 314 } },
    ...over,
  }
}

/** 手搓 audit 的绑定（gate 单测用；生产路径由 validateRouteAuditCommand 机械派生） */
function bindingsOf(candidates: readonly RouteAuditOpeningCandidate[]): RouteAuditCommand["openingBindings"] {
  return candidates.map((c) => ({
    section: c.section,
    candidateRef: `opening:g:${c.label}`,
    planId: c.planId ?? null,
    entriesSha256: c.entriesSha256 as string,
  }))
}

/** portfolio 的**真实装配形态**（R3：锚点段与替代路线段都未注入 ⇒ 无 anchor refs、无 alternates） */
function portfolioEvidence(over: Partial<RouteAuditEvidence> = {}): RouteAuditEvidence {
  return evidence({
    portfolio: true,
    layers: ["general", "single:A", "single:B"],
    anchorRefs: new Set(),
    alternates: null,
    // P1-7：逐层基线 planId（复合绑定的 parent 校验按层取）。
    layerBasePlanIds: { general: "111111111111", "single:A": "dd4e7337bba8", "single:B": "333333333333" },
    // D4：逐层内容寻址 id 与声明值一致（失配用例显式覆盖）。
    layerBasePlanIdComputed: { general: "111111111111", "single:A": "dd4e7337bba8", "single:B": "333333333333" },
    ...over,
  })
}

function rawAudit(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    opening: axis("keep"),
    resourceAxis: axis("keep"),
    winCondition: axis("keep"),
    branch: "keep",
    branchEvidenceRefs: ["stat:vs-hongniu:coverage"],
    reason: "route holds",
    ...over,
  }
}

function expectRejected(raw: unknown, ev: RouteAuditEvidence, needle: string): void {
  const r = validateRouteAuditCommand(raw, ev)
  expect(r.ok).toBe(false)
  if (r.ok) return
  expect(r.issues.join("\n")).toContain(needle)
}

// ── 旗标 ────────────────────────────────────────────────────────────────

describe("parseRouteAuditMode（缺省 off；非法值抛错）", () => {
  it("缺省 / off / on 三态；其它值不静默兜底", () => {
    expect(parseRouteAuditMode(undefined)).toBe("off")
    expect(parseRouteAuditMode("")).toBe("off")
    expect(parseRouteAuditMode("off")).toBe("off")
    expect(parseRouteAuditMode("on")).toBe("on")
    expect(() => parseRouteAuditMode("true")).toThrow(/route-audit/)
  })
})

// ── A. 五分支正例 ───────────────────────────────────────────────────────

describe("A：五分支各一正例", () => {
  it("keep：三轴 keep + 空分支证据合法（keep 不需要机械证据）", () => {
    const r = validateRouteAuditCommand(rawAudit({ branchEvidenceRefs: [] }), evidence())
    // branchEvidenceRefs 非空是全局要求（分支本身必须有引用）；keep 至少引用一个读数
    expect(r.ok).toBe(false)
    const ok = validateRouteAuditCommand(rawAudit(), evidence())
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.audit.branch).toBe("keep")
      expect(ok.audit.targetLayer).toBeUndefined()
    }
  })

  it("local_revision：rule / stat / anchor 任一证据即可，alternate 单独不行", () => {
    expect(validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:5", "stat:vs-hongniu:thenMiss"],
    }), evidence()).ok).toBe(true)
    expectRejected(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["alternate:1"],
    }), evidence(), "local_revision requires at least one rule / stat / anchor evidence ref")
  })

  it("opening_rewrite：opening.verdict=revise + flip 通过的 mechanism-* 候选 + sections", () => {
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209", "rule:global:5"],
      openingSections: ["chooseActive"],
    }), evidence())
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.audit.openingSections).toEqual(["chooseActive"])
  })

  it("route_switch：非 alternate 缺陷证据 + alternate 引用 + 非 opening-only units", () => {
    const r = validateRouteAuditCommand(rawAudit({
      resourceAxis: axis("revise", ["stat:vs-hongniu:fallback"]),
      branch: "route_switch",
      branchEvidenceRefs: ["stat:vs-hongniu:fallback", "alternate:1"],
      routeSwitch: { candidateIndex: 1, units: ["rules"] },
    }), evidence())
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.audit.routeSwitch).toEqual({ candidateIndex: 1, units: ["rules"] })
  })

  it("full_reauthor：winCondition.verdict=revise + ≥2 类别（alternate 不计）+ 三项 replacementRoute", () => {
    const r = validateRouteAuditCommand(rawAudit({
      winCondition: axis("revise", ["rule:phase:burst:20"]),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:phase:burst:20", "stat:vs-hongniu:winRate", "alternate:1"],
      replacementRoute: { opening: "start 1206", resourceAxis: "dice ramp", winCondition: "burst round 3" },
    }), evidence())
    expect(r.ok).toBe(true)
  })
})

// ── A. 拒绝面 ───────────────────────────────────────────────────────────

describe("A：拒绝面（错误引用 / 分支条件不符）", () => {
  it("未知键整命令拒绝（严格 schema）", () => {
    expectRejected(rawAudit({ extraKey: 1 }), evidence(), "route_audit has unknown keys: extraKey")
    expectRejected(rawAudit({ opening: { ...axis("keep"), note: "x" } }), evidence(), "opening has unknown keys: note")
  })

  it("惰性分支字段（targetLayer / openingSections）在不用它的分支被忽略并回注 advisory，不拒收", () => {
    // 这两个字段在不消费它的分支里不授权任何命令；整条拒收只会白吃一轮。A.on.k1/k2/k3 与
    // B.on.k1/k2 各因它被拒 1 轮，A 组三个独立种子因此 3/3 以轮次耗尽结束（读数见
    // packages/gi-agent/output/route-strength-replicates-20261028/units/*/out/attempt-1/
    // 的 harness sidecar `rejected[]`）。
    const withLayer = validateRouteAuditCommand(rawAudit({ targetLayer: "general" }), evidence())
    expect(withLayer.ok).toBe(true)
    if (withLayer.ok) {
      // 不进 audit ⇒ 摘要不会把"被忽略的层"印成本次审计的目标层（假读数）
      expect(withLayer.audit.targetLayer).toBeUndefined()
      expect((withLayer.warnings ?? []).join("\n")).toContain("targetLayer \"general\" was ignored")
    }
    const withSections = validateRouteAuditCommand(rawAudit({ openingSections: ["chooseActive"] }), evidence())
    expect(withSections.ok).toBe(true)
    if (withSections.ok) {
      expect(withSections.audit.openingSections).toBeUndefined()
      expect((withSections.warnings ?? []).join("\n")).toContain("openingSections [\"chooseActive\"] was ignored")
    }
    // local_revision 同样只忽略、不削弱：分支条件与后续 gate 判据一字未动
    const local = validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:5"],
      targetLayer: "single:A",
      openingSections: ["mulligan"],
    }), evidence())
    expect(local.ok).toBe(true)
    if (local.ok) {
      expect(local.audit.targetLayer).toBeUndefined()
      expect(local.audit.openingSections).toBeUndefined()
      expect(local.warnings).toHaveLength(2)
    }
  })

  it("分支专属的**实质载荷**仍整命令拒收（routeSwitch / replacementRoute 不是惰性元数据）", () => {
    expectRejected(rawAudit({ routeSwitch: { candidateIndex: 1, units: ["rules"] } }), evidence(), "routeSwitch is only used by branch=route_switch")
    expectRejected(rawAudit({ replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" } }), evidence(), "replacementRoute is only used by branch=full_reauthor")
  })

  it("单树 opening_rewrite / full_reauthor 带 targetLayer ⇒ 接受 + advisory，且不记录该层（审查 F3）", () => {
    // 单树没有层：targetLayer 在这里不授予任何命令，与 local_revision 带它是同一类摩擦。
    const opening = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209"],
      openingSections: ["chooseActive"],
      targetLayer: "general",
    }), evidence())
    expect(opening.ok).toBe(true)
    if (opening.ok) {
      // 未被记录 ⇒ 摘要不会印出虚假的目标层，后续 gate 也不会拿它做授权
      expect(opening.audit.targetLayer).toBeUndefined()
      expect(opening.audit.openingSections).toEqual(["chooseActive"])
      expect((opening.warnings ?? []).join("\n")).toContain("this run revises a single tree")
      expect(formatRouteAuditSummary(opening.audit)).not.toContain("layer=")
    }
    const full = validateRouteAuditCommand(rawAudit({
      winCondition: axis("revise", ["rule:global:5"]),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:global:5", "stat:vs-hongniu:coverage"],
      replacementRoute: { opening: "start 1206", resourceAxis: "dice ramp", winCondition: "burst round 3" },
      targetLayer: "general",
    }), evidence())
    expect(full.ok).toBe(true)
    if (full.ok) {
      expect(full.audit.targetLayer).toBeUndefined()
      expect((full.warnings ?? []).join("\n")).toContain("this run revises a single tree")
    }
    // portfolio 不变：opening_rewrite/full_reauthor 仍必须给 targetLayer，且必须在已声明层里
    expectRejected(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209"],
      openingSections: ["chooseActive"],
    }), portfolioEvidence(), "requires targetLayer")
  })

  it("zero-hit 告警键进入证据闭集后可被引用（死规则是本轮最硬的缺陷证据）", () => {
    // 闭集由 run-plan-reflect 装配（证据键 ∪ 零命中告警键）；本用例钉住"闭集成员一律可引用"，
    // 防止有人再按 perRuleHits>0 过滤掉零命中键（那正好是模型最该引用的那批）。
    const withZeroHit = evidence({ ruleRefs: new Set([...evidence().ruleRefs, "global:45"]) })
    const r = validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:45"],
    }), withZeroHit)
    expect(r.ok).toBe(true)
    // 不在闭集里的键仍被拒（不因为"是规则键"就放行）
    const notInSet = validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:46"],
    }), withZeroHit)
    expect(notInSet.ok).toBe(false)
    if (!notInSet.ok) expect(notInSet.issues.join("\n")).toContain("does not appear in this round's evidence")
  })

  it("opening_rewrite 用未过 flip 闸的候选 / no-shift 候选 ⇒ 拒绝并点名", () => {
    expectRejected(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1306"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1306"],
      openingSections: ["chooseActive"],
    }), evidence(), "cannot authorise an opening rewrite")
    expectRejected(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:mulligan-drop-keep-0-pyro"],
      openingSections: ["mulligan"],
    }), evidence(), "no-shift")
  })

  it("opening_rewrite 缺 opening.verdict=revise / 缺 opening 候选 / 缺 sections ⇒ 各自点名", () => {
    expectRejected(rawAudit({
      branch: "opening_rewrite",
      branchEvidenceRefs: ["rule:global:5"],
      openingSections: ["chooseActive"],
    }), evidence(), "requires opening.verdict = revise")
    expectRejected(rawAudit({
      opening: axis("revise"),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["rule:global:5"],
      openingSections: ["chooseActive"],
    }), evidence(), "requires at least one opening:<group>:<candidate label> ref")
    expectRejected(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209"],
    }), evidence(), "requires openingSections")
  })

  it("route_switch：opening-only units / chosenIndex / 缺缺陷证据 / 缺 alternate 引用 ⇒ 各自点名", () => {
    expectRejected(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["rule:global:5", "alternate:1"],
      routeSwitch: { candidateIndex: 1, units: ["opening"] },
    }), evidence(), "opening-only change is the smaller opening_rewrite branch")
    expectRejected(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["rule:global:5", "alternate:0"],
      routeSwitch: { candidateIndex: 0, units: ["rules"] },
    }), evidence(), "already adopted by this run (chosenIndex)")
    expectRejected(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["alternate:1"],
      routeSwitch: { candidateIndex: 1, units: ["rules"] },
    }), evidence(), "requires at least one non-alternate evidence ref")
    expectRejected(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["rule:global:5"],
      routeSwitch: { candidateIndex: 1, units: ["rules"] },
    }), evidence(), "must cite alternate:1")
  })

  it("route_switch 在 portfolio 模式明确拒绝（不支持），并指路其它分支", () => {
    const ev = evidence({
      portfolio: true,
      layers: ["general", "single:hongniu"],
      ruleRefs: new Set(["general:global:5", "single:hongniu:global:3"]),
    })
    expectRejected(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["rule:general:global:5", "alternate:1"],
      routeSwitch: { candidateIndex: 1, units: ["rules"] },
    }), ev, "not supported in portfolio mode")
  })

  it("full_reauthor：缺 winCondition=revise / 单类别证据 / replacementRoute 缺项 ⇒ 各自点名", () => {
    expectRejected(rawAudit({
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:global:5", "stat:vs-hongniu:winRate"],
      replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" },
    }), evidence(), "requires winCondition.verdict = revise")
    expectRejected(rawAudit({
      winCondition: axis("revise"),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:global:5", "rule:phase:burst:20"],
      replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" },
    }), evidence(), "at least two different evidence categories")
    expectRejected(rawAudit({
      winCondition: axis("revise"),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:global:5", "stat:vs-hongniu:winRate"],
      replacementRoute: { opening: "a", resourceAxis: "", winCondition: "c" },
    }), evidence(), "replacementRoute.resourceAxis must be a non-empty string")
  })

  it("portfolio 的 Single full reauthor 明确拒绝；general-only 放行", () => {
    const ev = evidence({
      portfolio: true,
      layers: ["general", "single:hongniu"],
      ruleRefs: new Set(["general:global:5", "single:hongniu:global:3"]),
    })
    expectRejected(rawAudit({
      winCondition: axis("revise"),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:general:global:5", "stat:vs-hongniu:winRate"],
      targetLayer: "single:hongniu",
      replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" },
    }), ev, "accepts targetLayer=general only")
    expect(validateRouteAuditCommand(rawAudit({
      winCondition: axis("revise"),
      branch: "full_reauthor",
      branchEvidenceRefs: ["rule:general:global:5", "stat:vs-hongniu:winRate"],
      targetLayer: "general",
      replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" },
    }), ev).ok).toBe(true)
  })

  it("portfolio 的 opening_rewrite 必须给合法 targetLayer（且证据来自该层，R2）", () => {
    const ev = portfolioEvidence({
      layers: ["general", "single:hongniu"],
      groups: [groupOf("vs-hongniu", { layer: "single:hongniu", openingCandidates: [cand("chooseActive-1209", "chooseActive")] })],
    })
    const base = {
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209"],
      openingSections: ["chooseActive"],
    }
    expectRejected(rawAudit(base), ev, "requires targetLayer")
    expectRejected(rawAudit({ ...base, targetLayer: "single:nope" }), ev, "is not a declared portfolio layer")
    expect(validateRouteAuditCommand(rawAudit({ ...base, targetLayer: "single:hongniu" }), ev).ok).toBe(true)
  })
})

// ── D. 证据闭集 ─────────────────────────────────────────────────────────

describe("D：证据闭集（不存在 / 跨组 / 错层 / 非证据形态）", () => {
  it("规则键必须在证据集合里", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["rule:global:999"] }), evidence(), "does not appear in this round's evidence")
  })

  it("stat 组必须是本轮证据组；指标必须有读数", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["stat:vs-unknown:coverage"] }), evidence(), "not one of this round's evidence groups")
    expectRejected(rawAudit({ branchEvidenceRefs: ["stat:vs-shuizao:thenMiss"] }), evidence(), 'reads "thenMiss", but that metric has no readout')
  })

  it("opening 候选 / 组必须真实存在（跨组引用被拒）", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["opening:vs-shuizao:chooseActive-1209"] }), evidence(), "not an OpeningProbeV1 candidate")
    expectRejected(rawAudit({ branchEvidenceRefs: ["opening:vs-nope:chooseActive-1209"] }), evidence(), "not one of this round's evidence groups")
  })

  it("anchor 引用必须对应侧档真实下标", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["anchor:vs-hongniu:killMath[3]"] }), evidence(), "does not appear in this round's anchor-assertion sidecar")
    expect(validateRouteAuditCommand(rawAudit({ branchEvidenceRefs: ["anchor:vs-hongniu:killMath[0]"] }), evidence()).ok).toBe(true)
  })

  it("无 alternates 旁档 ⇒ alternate 引用非法", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["alternate:1"] }), evidence({ alternates: null }), "this run has no alternates sidecar")
  })

  it("opening replay 形态（含 no-op）走点名禁令，且文案明写不是路线健康证明", () => {
    for (const ref of ["replay:vs-hongniu:chooseActive", "opening-replay:vs-hongniu:no-op"]) {
      const r = validateRouteAuditCommand(rawAudit({ branchEvidenceRefs: [ref] }), evidence())
      expect(r.ok).toBe(false)
      if (r.ok) continue
      const text = r.issues.join("\n")
      expect(text).toContain("is not route-audit evidence")
      expect(text).toContain("changed 0/N")
      expect(text).toContain("does NOT prove the current route is healthy")
      expect(text).toContain("NOT a strength or route-correctness result")
    }
  })

  it("未知引用形态被点名（列出合法五种形态）", () => {
    expectRejected(rawAudit({ branchEvidenceRefs: ["opening_replay:1"] }), evidence(), "is not a legal evidenceRef")
  })

  it("parseRouteAuditRef：五种形态各自解析，垃圾输入 null", () => {
    expect(parseRouteAuditRef("rule:global:5")).toMatchObject({ kind: "rule", ruleRef: "global:5" })
    expect(parseRouteAuditRef("stat:g1:coverage")).toMatchObject({ kind: "stat", group: "g1", metric: "coverage" })
    expect(parseRouteAuditRef("opening:g1:chooseActive-1209")).toMatchObject({ kind: "opening", group: "g1", candidateLabel: "chooseActive-1209" })
    expect(parseRouteAuditRef("anchor:g1:killMath[2]")).toMatchObject({ kind: "anchor", list: "killMath", index: 2 })
    expect(parseRouteAuditRef("alternate:3")).toMatchObject({ kind: "alternate", candidateIndex: 3 })
    expect(parseRouteAuditRef("stat:g1:bogus")).toBeNull()
    expect(parseRouteAuditRef("")).toBeNull()
  })
})

// ── B. 审计是首步 + 一次性 ───────────────────────────────────────────────

describe("B：审计先于任何改树命令（未审计 ⇒ 拒绝且不改树）", () => {
  const state = (over: Partial<RouteAuditRuntimeState> = {}): RouteAuditRuntimeState => ({ audit: null, firstChangeDone: false, ...over })
  const auditOf = (branch: RouteAuditCommand["branch"], extra: Partial<RouteAuditCommand> = {}): RouteAuditCommand => ({
    opening: { verdict: "keep", summary: "s", evidenceRefs: [] },
    resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
    winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
    branch,
    branchEvidenceRefs: ["stat:g:coverage"],
    reason: "r",
    ...extra,
  })

  it("未审计 ⇒ patch / switch_route / draft·final 全部拒绝，文案点明先交 route_audit", () => {
    for (const attempt of [
      { kind: "patch", ops: [{ op: "revise" }] },
      { kind: "switch_route", candidateIndex: 1, units: ["rules"] },
      { kind: "full_final", portfolio: false },
      { kind: "bare_final" },
    ] as const) {
      const r = routeAuditGate(state(), attempt)
      expect(r.ok).toBe(false)
      expect(r.issues[0]).toContain("route_audit is required before the first patch / switch_route / draft / final")
      expect(r.issues[0]).toContain("Nothing was changed")
    }
  })

  it("keep：禁止 patch / switch_route；允许 full_final 与 bare_final", () => {
    const s = state({ audit: auditOf("keep") })
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise" }] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["rules"] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: false }).ok).toBe(true)
    expect(routeAuditGate(s, { kind: "bare_final" }).ok).toBe(true)
  })

  it("local_revision：局部 patch 放行；revise_opening / switch_route / 全量稿拒绝", () => {
    const s = state({ audit: auditOf("local_revision") })
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise" }, { op: "add" }] }).ok).toBe(true)
    // P1-4：roles 整段替换是局部 patch（不是 opening_rewrite），local_revision 放行
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise_roles" }] }).ok).toBe(true)
    const opening = routeAuditGate(s, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive" }] })
    expect(opening.ok).toBe(false)
    expect(opening.issues.join("\n")).toContain("forbids revise_opening")
    expect(routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["rules"] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: false }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "bare_final" }).ok).toBe(true)
  })

  it("opening_rewrite：首改必须含审计 sections 的 revise_opening（portfolio 要求 layer 相符）", () => {
    const choose = cand("chooseActive-1209", "chooseActive")
    const mulligan = cand("mulligan-drop-keep-0-pyro", "mulligan")
    const s = state({
      audit: auditOf("opening_rewrite", {
        opening: { verdict: "revise", summary: "s", evidenceRefs: ["opening:g:chooseActive-1209"] },
        openingSections: ["chooseActive", "mulligan"],
        targetLayer: "single:hongniu",
        openingBindings: bindingsOf([choose, mulligan]),
      }),
      firstChangeDone: false,
    })
    const chooseEntries = entriesOf("chooseActive-1209")
    const mulliganEntries = entriesOf("mulligan-drop-keep-0-pyro")
    // 首改只给 chooseActive ⇒ 缺 mulligan
    const partial = routeAuditGate(s, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", layer: "single:hongniu", entries: chooseEntries }] })
    expect(partial.ok).toBe(false)
    expect(partial.issues.join("\n")).toContain('must include revise_opening for section "mulligan"')
    // layer 不符
    const wrongLayer = routeAuditGate(s, {
      kind: "patch",
      ops: [
        { op: "revise_opening", section: "chooseActive", layer: "general", entries: chooseEntries },
        { op: "revise_opening", section: "mulligan", layer: "single:hongniu", entries: mulliganEntries },
      ],
    })
    expect(wrongLayer.ok).toBe(false)
    expect(wrongLayer.issues.join("\n")).toContain('must carry layer="single:hongniu"')
    // 正确形态放行
    expect(routeAuditGate(s, {
      kind: "patch",
      ops: [
        { op: "revise_opening", section: "chooseActive", layer: "single:hongniu", entries: chooseEntries },
        { op: "revise_opening", section: "mulligan", layer: "single:hongniu", entries: mulliganEntries },
      ],
    }).ok).toBe(true)
    // 改完之后只允许局部 op
    const after = state({ audit: s.audit, firstChangeDone: true })
    const again = routeAuditGate(after, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", layer: "single:hongniu", entries: chooseEntries }] })
    expect(again.ok).toBe(false)
    expect(again.issues.join("\n")).toContain("opening rewrite is the first change")
  })

  it("route_switch：首改必须恰为审计承诺的 candidateIndex + units", () => {
    const s = state({
      audit: auditOf("route_switch", {
        routeSwitch: { candidateIndex: 1, units: ["rules", "fallback"] },
      }),
    })
    const wrongCandidate = routeAuditGate(s, { kind: "switch_route", candidateIndex: 2, units: ["rules", "fallback"] })
    expect(wrongCandidate.ok).toBe(false)
    expect(wrongCandidate.issues.join("\n")).toContain("but the audit commits to candidate 1")
    const wrongUnits = routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["rules"] })
    expect(wrongUnits.ok).toBe(false)
    expect(wrongUnits.issues.join("\n")).toContain("but the audit commits to [rules, fallback]")
    expect(routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["fallback", "rules"] }).ok).toBe(true)
    // patch 先于换轴 ⇒ 拒
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise" }] }).ok).toBe(false)
    // 换轴之后再换 ⇒ 拒
    const after = state({ audit: s.audit, firstChangeDone: true })
    expect(routeAuditGate(after, { kind: "switch_route", candidateIndex: 1, units: ["rules", "fallback"] }).ok).toBe(false)
    // 换轴之后局部 patch 放行
    expect(routeAuditGate(after, { kind: "patch", ops: [{ op: "revise" }] }).ok).toBe(true)
  })

  it("full_reauthor：首改必须是完整稿；之前 patch / switch_route 拒绝；portfolio 只允许 general", () => {
    const s = state({
      audit: auditOf("full_reauthor", {
        winCondition: { verdict: "revise", summary: "s", evidenceRefs: [] },
        targetLayer: "general",
        replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" },
      }),
    })
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise" }] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["rules"] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "bare_final" }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: true, targetLayer: "general" }).ok).toBe(true)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: true, targetLayer: "single:hongniu" }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: false }).ok).toBe(true)
  })
})

// ── G. 段文本 ───────────────────────────────────────────────────────────

describe("G：`# Route audit evidence` 段（opening replay no-op 禁令 + 可引用清单）", () => {
  it("段首写明审计先于任何改树命令；每类引用都列出", () => {
    const text = formatRouteAuditEvidenceSection(evidence())
    expect(text).toContain("# Route audit evidence")
    expect(text).toContain("before the first patch / switch_route / draft / final")
    for (const branch of ["keep", "local_revision", "opening_rewrite", "route_switch", "full_reauthor"]) {
      expect(text).toContain(`- ${branch}:`)
    }
    expect(text).toContain("rule:global:5")
    expect(text).toContain("stat:vs-hongniu:<coverage|fallback|thenMiss|declareEnd|winRate|rounds>")
    expect(text).toContain("stat:vs-shuizao:<coverage|fallback|winRate|rounds>")
    expect(text).toContain("opening:vs-hongniu:chooseActive-1209 (chooseActive, verdict=mechanism-shift, flip passed, authorises opening_rewrite; direction favourable to the candidate)")
    expect(text).toContain("opening:vs-hongniu:chooseActive-1306 (chooseActive, verdict=no-flip, flip did NOT pass, cannot authorise opening_rewrite; direction favourable to the candidate)")
    expect(text).toContain("anchor:vs-hongniu:killMath[0]")
    expect(text).toContain("alternate:0 (already adopted as this run's tree — cannot be switched to)")
    expect(text).toContain("alternate:1")
  })

  it("no-op 禁令逐字出现（不是原路线健康证明 / 不是强度或路线正确性结果 / 不得作证据）", () => {
    const text = formatRouteAuditEvidenceSection(evidence())
    expect(text).toContain("Opening replay discipline (binding)")
    expect(text).toContain("changed 0/N")
    expect(text).toContain("It does NOT prove the current route is healthy")
    expect(text).toContain("is NOT a strength or route-correctness result")
    expect(text).toContain("cannot be cited as route-audit evidence")
  })

  it("portfolio 段明写 route_switch 不支持 + 声明层清单；单树段明写 targetLayer 不使用", () => {
    const pf = formatRouteAuditEvidenceSection(evidence({ portfolio: true, layers: ["general", "single:hongniu"] }))
    expect(pf).toContain("route_switch is not supported")
    expect(pf).toContain("declared layers: general, single:hongniu")
    expect(pf).toContain("full_reauthor: general only")
    const single = formatRouteAuditEvidenceSection(evidence())
    expect(single).toContain("single-tree mode: targetLayer is not used")
  })

  it("无 alternates 旁档 ⇒ 段里明写 alternate 不可用", () => {
    expect(formatRouteAuditEvidenceSection(evidence({ alternates: null }))).toContain("no alternates sidecar this run")
  })

  it("formatRouteAuditSummary：分支 + 层 + 三轴", () => {
    const audit = validateRouteAuditCommand(rawAudit({
      opening: axis("revise"),
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:5"],
    }), evidence())
    expect(audit.ok).toBe(true)
    if (!audit.ok) return
    expect(formatRouteAuditSummary(audit.audit)).toBe("branch=local_revision; opening=revise / resourceAxis=keep / winCondition=keep")
  })
})

// ── C. opening 候选授权（flip-gate 先行）────────────────────────────────

describe("C：opening 候选授权只认 flip 通过的 mechanism-*", () => {
  const mkEvidence = (verdict: "mechanism-shift" | "mechanism-flag" | "no-shift" | "no-flip" | "insufficient", flipPassed: boolean): RouteAuditEvidence =>
    evidence({
      groups: [{
        label: "g",
        metrics: ["coverage"],
        openingCandidates: [cand("c1", "chooseActive", verdict, flipPassed)],
      }],
    })
  const audit = {
    opening: axis("revise", ["opening:g:c1"]),
    branch: "opening_rewrite",
    branchEvidenceRefs: ["opening:g:c1"],
    openingSections: ["chooseActive"],
    reason: "opening defect",
  }
  it("机制判定 + flip 通过 ⇒ 授权", () => {
    expect(validateRouteAuditCommand(rawAudit(audit), mkEvidence("mechanism-shift", true)).ok).toBe(true)
    expect(validateRouteAuditCommand(rawAudit(audit), mkEvidence("mechanism-flag", true)).ok).toBe(true)
  })
  it("no-shift / no-flip / insufficient 与 flip 未通过 ⇒ 不授权", () => {
    for (const [v, f] of [["no-shift", true], ["no-flip", true], ["insufficient", true], ["mechanism-shift", false]] as const) {
      expect(validateRouteAuditCommand(rawAudit(audit), mkEvidence(v, f)).ok, `${v}/${f}`).toBe(false)
    }
  })
})

// ── F. keep 的 planId 不变闸 ─────────────────────────────────────────────

describe("F：keep 的 planId 不变闸（内容寻址；非 keep 恒放行）", () => {
  const baseline = "ab12cd34ef56"
  const revised = "ff99ee88dd77"

  it("keep + planId 未变 ⇒ 放行（原样照抄的 keep 稿是合法出口）", () => {
    expect(keepBranchPlanIdIssues("keep", baseline, baseline)).toEqual([])
  })

  it("keep + planId 变了 ⇒ 一条 issue：点名两个 id，并给出两条出路", () => {
    const issues = keepBranchPlanIdIssues("keep", baseline, revised)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("branch=keep requires the plan to stay unchanged")
    expect(issues[0]).toContain(`computed planId ${baseline}`)
    expect(issues[0]).toContain(`changes it to ${revised}`)
    // 出路：改回原计划，或改成 local_revision（同 run 不能重审）
    expect(issues[0]).toContain("either submit the original plan unchanged")
    expect(issues[0]).toContain("cannot re-audit")
  })

  it("非 keep 分支 ⇒ 恒放行（planId 变化是它们的正常工作方式）", () => {
    for (const branch of ["local_revision", "opening_rewrite", "route_switch", "full_reauthor"] as const) {
      expect(keepBranchPlanIdIssues(branch, baseline, revised), branch).toEqual([])
    }
  })

  it("未审计（branch=null）⇒ 放行：前置拦截归 routeAuditGate，不重复报错", () => {
    expect(keepBranchPlanIdIssues(null, baseline, revised)).toEqual([])
  })

  it("与 routeAuditGate 互补：keep 的 full_final 先被 gate 放行，再由本闸判内容是否真的没变", () => {
    const state: RouteAuditRuntimeState = {
      audit: {
        opening: { verdict: "keep", summary: "s", evidenceRefs: [] },
        resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
        winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
        branch: "keep",
        branchEvidenceRefs: [],
        reason: "route holds",
      },
      firstChangeDone: false,
    }
    expect(routeAuditGate(state, { kind: "full_final", portfolio: false }).ok).toBe(true)
    expect(keepBranchPlanIdIssues(state.audit!.branch, baseline, baseline)).toEqual([])
    expect(keepBranchPlanIdIssues(state.audit!.branch, baseline, revised)).toHaveLength(1)
  })
})

// ── R2. opening_rewrite 的证据绑定改写目标（层 + 节）────────────────────

describe("R2：opening_rewrite 证据必须绑定 targetLayer 与 openingSections", () => {
  const rewrite = (over: Record<string, unknown> = {}) => rawAudit({
    opening: axis("revise", ["opening:gA:mulligan-drop-keep-0-pyro"]),
    branch: "opening_rewrite",
    branchEvidenceRefs: ["opening:gA:mulligan-drop-keep-0-pyro"],
    openingSections: ["mulligan"],
    ...over,
  })

  it("正例：同层同 section（portfolio：组生效层 = targetLayer，候选 section = 审计 section）", () => {
    const ev = portfolioEvidence({
      layers: ["general", "single:A", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [cand("mulligan-drop-keep-0-pyro", "mulligan")] })],
    })
    const r = validateRouteAuditCommand(rewrite({ targetLayer: "single:B" }), ev)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.audit).toMatchObject({ branch: "opening_rewrite", targetLayer: "single:B", openingSections: ["mulligan"] })
    // 证据段把组的生效层印在 opening 候选旁（模型据此选对 targetLayer），且不污染 stat 行
    const text = formatRouteAuditEvidenceSection(ev)
    expect(text).toContain("opening:gA:<candidate label> [effective opening layer: single:B]")
    expect(text).toContain("stat:gA:<coverage|winRate>")
  })

  it("正例：单树多节由**同一组**的候选覆盖", () => {
    const ev = evidence({
      groups: [groupOf("gA", {
        openingCandidates: [
          cand("chooseActive-1209", "chooseActive"),
          cand("mulligan-drop-keep-0-pyro", "mulligan"),
        ],
      })],
    })
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209", "opening:gA:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209", "opening:gA:mulligan-drop-keep-0-pyro"],
      openingSections: ["chooseActive", "mulligan"],
    }), ev)
    expect(r.ok).toBe(true)
  })

  it("反例①跨层：gA 的 chooseActive 候选 + targetLayer=single:B（gA 生效层是 single:A）⇒ 改树前拒绝", () => {
    // 评审探针的原始形态：证据来自 gA，目标却写在 single:B。
    const ev = portfolioEvidence({
      layers: ["general", "single:A", "single:B"],
      groups: [groupOf("gA", { layer: "single:A", openingCandidates: [cand("chooseActive-1209", "chooseActive")] })],
    })
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209"],
      openingSections: ["chooseActive"],
      targetLayer: "single:B",
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain('opening evidence "opening:gA:chooseActive-1209"')
    expect(text).toContain("effective opening layer is single:A")
    expect(text).toContain('rewrites targetLayer "single:B"')
  })

  it("反例②跨 section：chooseActive 候选授权 mulligan 改写（同层）⇒ 拒绝", () => {
    // 评审探针的另一半：gA/chooseActive + targetLayer=single:B + openingSections=[mulligan]。
    const ev = portfolioEvidence({
      layers: ["general", "single:A", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [cand("chooseActive-1209", "chooseActive")] })],
    })
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209"],
      openingSections: ["mulligan"],
      targetLayer: "single:B",
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain("openingSections [mulligan] must be authorised by candidates of ONE group")
    expect(text).toContain('on targetLayer "single:B"')
    expect(text).toContain("gA covers chooseActive")
  })

  it("反例②′ 评审探针原始形态（gA/chooseActive + targetLayer=single:B + sections=[mulligan]）⇒ 拒绝", () => {
    // t3 的只读探针：同一份载荷在修复前 ok=true；修复后必须两条绑定都不成立而被拒。
    const ev = portfolioEvidence({
      layers: ["general", "single:A", "single:B"],
      groups: [groupOf("gA", { layer: "single:A", openingCandidates: [cand("chooseActive-1209", "chooseActive")] })],
    })
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209"],
      openingSections: ["mulligan"],
      targetLayer: "single:B",
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    // 跨层：候选所在组的生效层 ≠ targetLayer
    expect(text).toContain("effective opening layer is single:A")
    // 跨 section：mulligan 没有被任何候选覆盖
    expect(text).toContain("openingSections [mulligan] must be authorised by candidates of ONE group")
  })

  it("反例③单树跨 section：chooseActive 候选授权 mulligan 改写 ⇒ 拒绝", () => {    const ev = evidence({
      groups: [groupOf("gA", { openingCandidates: [cand("chooseActive-1209", "chooseActive")] })],
    })
    expectRejected(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209"],
      openingSections: ["mulligan"],
    }), ev, "openingSections [mulligan] must be authorised by candidates of ONE group")
  })

  it("反例④跨组混用：两个组各覆盖一节 ⇒ 一次改写不能由两份报告联合授权", () => {
    const ev = evidence({
      groups: [
        groupOf("gA", { openingCandidates: [cand("chooseActive-1209", "chooseActive")] }),
        groupOf("gB", { openingCandidates: [cand("mulligan-drop-keep-0-pyro", "mulligan")] }),
      ],
    })
    const r = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:chooseActive-1209", "opening:gB:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:chooseActive-1209", "opening:gB:mulligan-drop-keep-0-pyro"],
      openingSections: ["chooseActive", "mulligan"],
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain("must be authorised by candidates of ONE group")
    expect(text).toContain("gA covers chooseActive")
    expect(text).toContain("gB covers mulligan")
  })

  it("反例⑤portfolio 里没有生效层的组不能授权（层归属缺失 ≠ 匹配）", () => {
    const ev = portfolioEvidence({
      layers: ["general", "single:B"],
      groups: [groupOf("gA", { openingCandidates: [cand("mulligan-drop-keep-0-pyro", "mulligan")] })],
    })
    const r = validateRouteAuditCommand(rewrite({ targetLayer: "single:B" }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("with no recorded effective opening layer")
  })

  it("审核通过的审计在首改闸上仍然按自己承诺的 layer + section 放行/拦截", () => {
    const ev = portfolioEvidence({
      layers: ["general", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [cand("mulligan-drop-keep-0-pyro", "mulligan")] })],
    })
    const checked = validateRouteAuditCommand(rewrite({ targetLayer: "single:B" }), ev)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    // 首改只改 chooseActive ⇒ 缺审计承诺的 mulligan
    const boundEntries = entriesOf("mulligan-drop-keep-0-pyro")
    const missing = routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", layer: "single:B", entries: boundEntries }] })
    expect(missing.ok).toBe(false)
    expect(missing.issues.join("\n")).toContain('must include revise_opening for section "mulligan"')
    // 正确形态放行
    // 正确形态放行（entries 与受测候选逐字段相同）
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "mulligan", layer: "single:B", entries: boundEntries }] }).ok).toBe(true)
  })
})

// ── R3. portfolio 只收本轮**注入正文**的引用 ─────────────────────────────

describe("R3：portfolio 未注入 anchor / alternates 正文 ⇒ 引用不可用", () => {
  const ev = portfolioEvidence({
    layers: ["general", "single:A"],
    ruleRefs: new Set(["general:global:5", "single:A:global:3"]),
  })

  it("portfolio：anchor ref 被拒，且文案点明该段未注入（不是泛化的「不存在」）", () => {
    const r = validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:general:global:5", "anchor:gA:killMath[0]"],
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("portfolio mode does not inject the anchor-assertion section")
  })

  it("portfolio：alternate ref 被拒，且文案点明替代路线段未注入", () => {
    const r = validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["rule:general:global:5", "alternate:1"],
    }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("portfolio mode does not inject the alternates section")
  })

  it("portfolio：anchor ref 不能单独满足 local_revision 的分支证据条件", () => {
    expectRejected(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["anchor:gA:killMath[0]"],
    }), ev, "portfolio mode does not inject the anchor-assertion section")
  })

  it("装配形态即闭集形态：空 anchorRefs + null alternates，段文本明写两类不可用且不打印任何 ref", () => {
    // 装配侧保证由 run-plan-reflect 的 R3 门控负责（源码断言见 run-plan-reflect-wiring.test.ts）。
    expect(ev.anchorRefs.size).toBe(0)
    expect(ev.alternates).toBeNull()
    const text = formatRouteAuditEvidenceSection(ev)
    expect(text).toContain("portfolio mode does not inject the anchor-assertion section: no anchor ref is citable this round")
    expect(text).toContain("portfolio mode does not inject the alternates section: route_switch and alternate refs are unavailable")
    expect(text).not.toContain("anchor:gA:killMath[0]")
    expect(text).not.toContain("alternate:1")
  })

  it("单树不受影响：anchor ref 仍可作 local_revision 证据，route_switch 仍认 alternate", () => {
    const single = evidence()
    expect(validateRouteAuditCommand(rawAudit({
      branch: "local_revision",
      branchEvidenceRefs: ["anchor:vs-hongniu:killMath[0]"],
    }), single).ok).toBe(true)
    expect(validateRouteAuditCommand(rawAudit({
      branch: "route_switch",
      branchEvidenceRefs: ["rule:global:5", "alternate:1"],
      routeSwitch: { candidateIndex: 1, units: ["rules"] },
    }), single).ok).toBe(true)
  })
})

// ── 收敛修复回归：复现 A.on.k1 的两次真实拒收形态 ────────────────────────────
//
// 载荷形状取自（路径相对仓库根，输出目录在 gi-agent 包内，不在仓库根的 output/）：
// packages/gi-agent/output/route-strength-replicates-20261028/units/A.on.k1.r1/out/attempt-1/
// revised.json.transcript.jsonl 的 turn 1 / turn 2 两条 route_audit 原文；长 summary 截短，
// 引用与分支字段保持原样。若该目录已被清理，可按以下读数复核：A 卡组必填 31 个 ruleRef
// （30 个证据键 + 零命中键 global:45），k1/k2/k3 首稿分别只交 16/10/20 条；三个独立种子
// （920101 / 930101 / 940101）的两次拒收文案完全同形，是 A 组 3/3 turn-cap 的直接原因：
// 每次拒收吃掉 1 轮，而 A 组 7 轮本来就零余量（A.off.k1 用满 5 patch + 2 final）。
describe("收敛修复：A.on 的真实拒收形态不再吃掉轮次", () => {
  /** 与真实单组 run 同形的证据集（组标签 = 证据 run 目录 basename；含零命中键 global:45） */
  function recordedEvidence(): RouteAuditEvidence {
    return {
      portfolio: false,
      groups: [{
        label: "attempt-1",
        metrics: ["coverage", "fallback", "thenMiss", "declareEnd", "winRate", "rounds"],
        openingCandidates: [],
      }],
      // 30 个证据键里抽代表性的几个 + 零命中告警键 global:45（原本不在闭集）
      ruleRefs: new Set(["global:11", "global:34", "global:45", "global:60", "opening:0"]),
      anchorRefs: new Set(),
      alternates: null,
      layers: null,
    }
  }

  it("turn 1：用零命中死规则（rule:global:45）论证分支 ⇒ 接受（原实现：'does not appear' 拒收）", () => {
    const r = validateRouteAuditCommand({
      opening: { verdict: "keep", summary: "重云 as the starter is the plan's only consistent carry.", evidenceRefs: ["rule:opening:0", "rule:global:34", "rule:global:11", "stat:attempt-1:coverage"] },
      resourceAxis: { verdict: "revise", summary: "8 card rules gate 3-4 dice above their card-face cost.", evidenceRefs: ["stat:attempt-1:declareEnd", "stat:attempt-1:fallback", "rule:global:60"] },
      winCondition: { verdict: "keep", summary: "Games are closed by cryo damage lines.", evidenceRefs: ["rule:global:11", "stat:attempt-1:rounds", "stat:attempt-1:winRate"] },
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:45", "rule:global:60", "stat:attempt-1:declareEnd", "stat:attempt-1:fallback"],
      reason: "global:45 never fired in 8 games; the rest is rule-local.",
    }, recordedEvidence())
    expect(r.ok).toBe(true)
  })

  it("turn 2：local_revision 额外带 targetLayer/openingSections ⇒ 接受 + advisory（原实现：整条拒收）", () => {
    const r = validateRouteAuditCommand({
      opening: { verdict: "keep", summary: "opening holds.", evidenceRefs: ["rule:opening:0", "rule:global:34"] },
      resourceAxis: { verdict: "revise", summary: "dice economy is the defective axis.", evidenceRefs: ["rule:global:60", "stat:attempt-1:fallback"] },
      winCondition: { verdict: "keep", summary: "damage line closes games.", evidenceRefs: ["rule:global:11", "stat:attempt-1:winRate"] },
      branch: "local_revision",
      branchEvidenceRefs: ["rule:global:45", "rule:global:60", "stat:attempt-1:declareEnd"],
      reason: "route holds on all three axes; defects are rule-local.",
      // 真实载荷原样：这两键在 local_revision 下无任何授权作用
      targetLayer: "general",
      openingSections: [],
    }, recordedEvidence())
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.audit.branch).toBe("local_revision")
      // 惰性字段被丢弃（摘要不会印出虚假的目标层）
      expect(r.audit.targetLayer).toBeUndefined()
      expect(r.audit.openingSections).toBeUndefined()
      expect((r.warnings ?? []).join("\n")).toContain("was ignored")
      // 摘要里不出现 layer= ⇒ 落档读数不谎报
      expect(formatRouteAuditSummary(r.audit)).not.toContain("layer=")
    }
  })

  it("分支语义未被放宽：同一证据下 keep 仍禁 patch、local_revision 仍禁 revise_opening/switch_route", () => {
    const state = (branch: "keep" | "local_revision"): RouteAuditRuntimeState => ({
      audit: validateRouteAuditCommand(rawAudit({ branch, branchEvidenceRefs: ["rule:global:45"] }), recordedEvidence()).ok
        ? (validateRouteAuditCommand(rawAudit({ branch, branchEvidenceRefs: ["rule:global:45"] }), recordedEvidence()) as { ok: true; audit: RouteAuditCommand }).audit
        : null,
      firstChangeDone: false,
    })
    expect(routeAuditGate(state("keep"), { kind: "patch", ops: [{ op: "revise" }] }).ok).toBe(false)
    expect(routeAuditGate(state("local_revision"), { kind: "patch", ops: [{ op: "revise_opening", section: "mulligan" }] }).ok).toBe(false)
    expect(routeAuditGate(state("local_revision"), { kind: "switch_route", candidateIndex: 1, units: ["rules"] }).ok).toBe(false)
    expect(routeAuditGate(state("local_revision"), { kind: "full_final", portfolio: false }).ok).toBe(false)
    expect(routeAuditGate(state("local_revision"), { kind: "bare_final" }).ok).toBe(true)
  })
})

// ── R4. opening_rewrite 的内容绑定（section + entries 摘要）─────────────────
//
// 授权不能止于「引用了某个受测候选」：提交的 revise_opening 必须是**那份**受测内容。
// 审计提交时机械派生 `openingBindings`（逐 section 的候选引用 + planId + entries 摘要），
// 首改闸要求同 section + 同摘要；旧旁档缺摘要 ⇒ 只可展示、不可授权。

describe("R4：opening_rewrite 必须绑定受测候选的 entries", () => {
  const boundCandidate = cand("chooseActive-1209", "chooseActive")
  const ev = (candidates: RouteAuditOpeningCandidate[] = [boundCandidate]): RouteAuditEvidence =>
    evidence({ groups: [groupOf("g", { openingCandidates: candidates })] })

  const rewrite = (refs: string[] = ["opening:g:chooseActive-1209"], sections: string[] = ["chooseActive"]): Record<string, unknown> => rawAudit({
    opening: axis("revise", refs),
    branch: "opening_rewrite",
    branchEvidenceRefs: refs,
    openingSections: sections,
  })

  it("正例：审计落 section + planId + 摘要；首改逐字段复现 ⇒ 放行", () => {
    const checked = validateRouteAuditCommand(rewrite(), ev())
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.audit.openingBindings).toEqual([{
      section: "chooseActive",
      candidateRef: "opening:g:chooseActive-1209",
      planId: "plan-chooseActive-1209",
      entriesSha256: boundCandidate.entriesSha256,
    }])
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    const pass = routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: entriesOf("chooseActive-1209") }] })
    expect(pass.ok).toBe(true)
    // 键序不同但内容相同 ⇒ canonical JSON 摘要相同 ⇒ 仍放行
    const reordered = [{ reason: "candidate chooseActive-1209", characterDefId: 1209 }]
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: reordered }] }).ok).toBe(true)
  })

  it("反例①借壳：引用受测候选却提交另一份 opening ⇒ 改树前拒绝并点名两个摘要", () => {
    const checked = validateRouteAuditCommand(rewrite(), ev())
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    const wrong = routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "hand-written" }] }] })
    expect(wrong.ok).toBe(false)
    const text = wrong.issues.join("\n")
    expect(text).toContain("carries entries sha256")
    expect(text).toContain(boundCandidate.entriesSha256 as string)
    expect(text).toContain("opening:g:chooseActive-1209")
    expect(text).toContain("nothing was changed")
  })

  it("反例②缺 entries / 改未受测 section / 审计无绑定 ⇒ 各自拒绝", () => {
    const checked = validateRouteAuditCommand(rewrite(["opening:g:chooseActive-1209"], ["chooseActive"]), ev())
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive" }] }).issues.join("\n"))
      .toContain("must carry entries")
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "mulligan", entries: [] }] }).issues.join("\n"))
      .toContain("is not bound to any authorised opening candidate")
    // legacy 审计（无 binding）同样不得放行首改
    const legacy: RouteAuditRuntimeState = { audit: { ...checked.audit, openingBindings: undefined }, firstChangeDone: false }
    expect(routeAuditGate(legacy, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: entriesOf("chooseActive-1209") }] }).issues.join("\n"))
      .toContain("no candidate content binding")
  })

  it("反例③同 section 两个受测候选 ⇒ 绑定歧义、整命令拒绝（不允许二选一猜）", () => {
    const second = cand("chooseActive-1306-second", "chooseActive")
    const checked = validateRouteAuditCommand(rewrite(
      ["opening:g:chooseActive-1209", `opening:g:${second.label}`],
    ), ev([boundCandidate, second]))
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain('opening section "chooseActive" is authorised by 2 candidates')
    expect(checked.issues.join("\n")).toContain("ambiguous binding authorises nothing")
  })

  it("反例④旧旁档（无 entriesSha256）⇒ 可展示但不得授权 opening_rewrite", () => {
    // 方向为 favourable，单独把「无内容摘要」的 legacy 降级钉在这里；方向缺失的 legacy 由 R6 覆盖。
    const legacyCandidate: RouteAuditOpeningCandidate = { label: "chooseActive-legacy", section: "chooseActive", verdict: "mechanism-shift", flipPassed: true, favourableToCandidate: true, planId: "legacy-plan" }
    const legacyEvidence = ev([legacyCandidate])
    const checked = validateRouteAuditCommand(rewrite(["opening:g:chooseActive-legacy"]), legacyEvidence)
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain("carries no candidate content digest")
    expect(checked.issues.join("\n")).toContain("re-run plan:opening-probe")
    // 证据段照常打印该候选（可展示），但**不得**声称它可以授权（F7）
    const text = formatRouteAuditEvidenceSection(legacyEvidence)
    expect(text).toContain("opening:g:chooseActive-legacy (chooseActive, verdict=mechanism-shift, flip passed, cannot authorise opening_rewrite; direction favourable to the candidate)")
    expect(text).not.toContain("chooseActive-legacy (chooseActive, verdict=mechanism-shift, flip passed, authorises opening_rewrite)")
    expect(text).toContain("legacy report: no candidate content digest")
  })

  it("证据段打印可复制的 entries 与摘要（模型据此写首改）", () => {
    const text = formatRouteAuditEvidenceSection(ev())
    expect(text).toContain(`tested entries (copy them verbatim; sha256 ${boundCandidate.entriesSha256 as string}):`)
    expect(text).toContain('{"characterDefId":1209,"reason":"candidate chooseActive-1209"}')
    expect(text).toContain("the first revise_opening must reproduce the cited candidate's entries below exactly")
  })

  it("routeAuditPatchAttemptOf 把 entries 递进闸（缺省 op 面不带该键）", () => {
    const ops = [
      { op: "revise_opening", section: "chooseActive", entries: [1] },
      { op: "revise", ruleRef: "global:5" },
    ]
    const attempt = routeAuditPatchAttemptOf(ops)
    expect(attempt.kind).toBe("patch")
    expect(attempt.ops[0]).toEqual({ op: "revise_opening", section: "chooseActive", entries: [1] })
    // P1-7：可见面新增 ruleRef（复合分支的层归属判定要用）；旧字段不变
    expect(attempt.ops[1]).toEqual({ op: "revise", ruleRef: "global:5" })
  })
})

// ── P0-1. 包级候选（frozen composite plan）恒不授权 opening_rewrite ───────────
//
// 受测对象是整份计划（opening + 规则的策略包），判定是包级读数；复制一节 entries 会把
// 规则与时序静默丢掉。授权对象与受测对象不一致 ⇒ 恒不授权，且证据段不得诱导复制。

describe("P0-1：包级候选恒不授权 opening_rewrite（单树与 portfolio 同规则）", () => {
  const composite = compositeCand()
  const ev = (candidates: RouteAuditOpeningCandidate[] = [composite]): RouteAuditEvidence =>
    evidence({ groups: [groupOf("g", { openingCandidates: candidates })] })
  const rewrite = (label = "chooseActive-composite"): Record<string, unknown> => rawAudit({
    opening: axis("revise", [`opening:g:${label}`]),
    branch: "opening_rewrite",
    branchEvidenceRefs: [`opening:g:${label}`],
    openingSections: ["chooseActive"],
  })

  it("恒不授权：flip 通过 + mechanism-shift + favourable=true 仍拒绝，点名 bundle-level 与复合提交单位", () => {
    // 条件与单字段候选完全一致，唯一差别是来源。
    expect(composite.flipPassed).toBe(true)
    expect(composite.verdict).toBe("mechanism-shift")
    expect(composite.favourableToCandidate).toBe(true)
    expect(openingCandidateAuthorises(composite)).toBe(false)
    const checked = validateRouteAuditCommand(rewrite(), ev())
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    const issues = checked.issues.join("\n")
    expect(issues).toContain("bundle-level candidate")
    expect(issues).toContain("needs a composite submission unit")
    expect(issues).toContain("frozen composite plan planId=frozen-plan-1")
    expect(issues).toContain("diffSummary opening=23/rules=314")
  })

  it("候选只带 frozenPlan（顶层来源缺失 / 手改旁档）同样判包级、恒不授权", () => {
    const hidden: RouteAuditOpeningCandidate = { ...composite, candidateSource: undefined }
    expect(openingCandidateAuthorises(hidden)).toBe(false)
    const checked = validateRouteAuditCommand(rewrite(), ev([hidden]))
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain("bundle-level candidate")
  })

  it("portfolio 同规则：层与节都合法、方向正向，包级候选仍拒绝", () => {
    const portfolioEv = portfolioEvidence({
      layers: ["general", "single:A"],
      groups: [groupOf("g", { layer: "single:A", openingCandidates: [composite] })],
    })
    expect(openingCandidateAuthorises(composite)).toBe(false)
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:g:chooseActive-composite"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:g:chooseActive-composite"],
      openingSections: ["chooseActive"],
      targetLayer: "single:A",
    }), portfolioEv)
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain("bundle-level candidate")
    expect(checked.issues.join("\n")).toContain("needs a composite submission unit")
  })

  it("单字段候选同条件仍授权（回归：改动只针对来源）", () => {
    const single = cand("chooseActive-1209", "chooseActive")
    expect(openingCandidateAuthorises(single)).toBe(true)
    const checked = validateRouteAuditCommand(rewrite("chooseActive-1209"), ev([single]))
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.audit.openingBindings).toEqual([{
      section: "chooseActive",
      candidateRef: "opening:g:chooseActive-1209",
      planId: "plan-chooseActive-1209",
      entriesSha256: single.entriesSha256,
    }])
  })

  it("证据段：包级候选打印 cannot authorise + 复合提交单位，不出现 copy verbatim / 可复制 entries", () => {
    const text = formatRouteAuditEvidenceSection(ev())
    expect(text).toContain("opening:g:chooseActive-composite (chooseActive, verdict=mechanism-shift, flip passed, cannot authorise opening_rewrite; direction favourable to the candidate)")
    expect(text).toContain("bundle-level candidate (frozen composite plan planId=frozen-plan-1")
    expect(text).toContain("a composite change needs a composite submission unit")
    expect(text).toContain("no single section may be copied out of it")
    // 不得出现单字段候选的复制诱导，也不得打印该候选的可复制 entries。
    expect(text).not.toContain("copy them verbatim")
    expect(text).not.toContain('{"characterDefId":1209')
    expect(text).not.toContain("chooseActive-composite (chooseActive, verdict=mechanism-shift, flip passed, authorises opening_rewrite")
  })
})

// ── R5. 去重 / entries 形态 / portfolio 层+节+摘要联合 ─────────────────────

describe("R5：引用去重、entries 形态与层+节+摘要联合授权", () => {
  const candidate = cand("chooseActive-1209", "chooseActive")
  const ev = (candidates: RouteAuditOpeningCandidate[] = [candidate]): RouteAuditEvidence =>
    evidence({ groups: [groupOf("g", { openingCandidates: candidates })] })

  it("同一 opening ref 重复引用先去重：不是歧义，绑定照常成立", () => {
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:g:chooseActive-1209", "opening:g:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:g:chooseActive-1209", "opening:g:chooseActive-1209"],
      openingSections: ["chooseActive"],
    }), ev())
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.audit.openingBindings).toHaveLength(1)
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: entriesOf("chooseActive-1209") }] }).ok).toBe(true)
  })

  it("首改 entries:null（清空该节）⇒ 拒绝；entries 非数组 ⇒ 拒绝", () => {
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:g:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:g:chooseActive-1209"],
      openingSections: ["chooseActive"],
    }), ev())
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    const cleared = routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: null }] })
    expect(cleared.ok).toBe(false)
    expect(cleared.issues.join("\n")).toContain("entries:null (clear the section)")
    const scalar = routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: { characterDefId: 1 } }] })
    expect(scalar.ok).toBe(false)
    expect(scalar.issues.join("\n")).toContain("must carry entries as an array")
  })

  it("受测候选的 entries=[]（清空该节）是合法受测内容：摘要匹配即放行", () => {
    const emptyCandidate = cand("chooseActive-clear", "chooseActive", "mechanism-shift", true, [])
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:g:chooseActive-clear"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:g:chooseActive-clear"],
      openingSections: ["chooseActive"],
    }), ev([emptyCandidate]))
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: [] }] }).ok).toBe(true)
    expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: entriesOf("other") }] }).ok).toBe(false)
  })

  it("portfolio 层 + 节 + 摘要三者联合：同层同节同摘要放行；错层/错摘要各自拒绝", () => {
    const mulligan = cand("mulligan-drop-keep-0-pyro", "mulligan")
    const portfolioEv = portfolioEvidence({
      layers: ["general", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [mulligan] })],
    })
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:mulligan-drop-keep-0-pyro"],
      openingSections: ["mulligan"],
      targetLayer: "single:B",
    }), portfolioEv)
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.audit.openingBindings).toEqual([{
      section: "mulligan",
      candidateRef: "opening:gA:mulligan-drop-keep-0-pyro",
      planId: "plan-mulligan-drop-keep-0-pyro",
      entriesSha256: mulligan.entriesSha256,
    }])
    const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
    expect(routeAuditGate(state, {
      kind: "patch",
      ops: [{ op: "revise_opening", section: "mulligan", layer: "single:B", entries: entriesOf("mulligan-drop-keep-0-pyro") }],
    }).ok).toBe(true)
    const wrongLayer = routeAuditGate(state, {
      kind: "patch",
      ops: [{ op: "revise_opening", section: "mulligan", layer: "general", entries: entriesOf("mulligan-drop-keep-0-pyro") }],
    })
    expect(wrongLayer.ok).toBe(false)
    expect(wrongLayer.issues.join("\n")).toContain('must carry layer="single:B"')
    const wrongDigest = routeAuditGate(state, {
      kind: "patch",
      ops: [{ op: "revise_opening", section: "mulligan", layer: "single:B", entries: entriesOf("chooseActive-1209") }],
    })
    expect(wrongDigest.ok).toBe(false)
    expect(wrongDigest.issues.join("\n")).toContain("carries entries sha256")
    // 审计侧跨层仍拒（层闸在绑定之前）
    const crossLayer = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:mulligan-drop-keep-0-pyro"],
      openingSections: ["mulligan"],
      targetLayer: "general",
    }), portfolioEv)
    expect(crossLayer.ok).toBe(false)
  })
})

// ── R6. 方向闸：mechanism-* 不等于“朝有利方向动” ─────────────────────────
//
// mechanism-shift / mechanism-flag 只说明预注册端点出现了（单向/显著的）位移，
// **不说明位移利好候选**。真实的 adverse 候选（如首发改 2203：flip 16/16、
// dealtThroughR3 15/16 下降、p=0.00026、verdict=mechanism-flag）若只看 flip+机制标签
// 就会被授权成反向 opening_rewrite。授权三分条件 = flip passed + mechanism-* +
// favourableToCandidate === true；反向/不可判（null/缺省）一律不授权。

describe("R6：opening_rewrite 授权必须有 favourableToCandidate === true", () => {
  const rewrite = (refs: string[], extra: Record<string, unknown> = {}): Record<string, unknown> => rawAudit({
    opening: axis("revise", refs),
    branch: "opening_rewrite",
    branchEvidenceRefs: refs,
    openingSections: ["chooseActive"],
    ...extra,
  })
  const evOf = (candidates: RouteAuditOpeningCandidate[]): RouteAuditEvidence =>
    evidence({ groups: [groupOf("g", { openingCandidates: candidates })] })

  it("adverse mechanism-flag（flip 16/16 但方向不利）⇒ 拒绝并点名反向", () => {
    const adverse = cand("chooseActive-2203", "chooseActive", "mechanism-flag", true, entriesOf("chooseActive-2203"), false)
    const checked = validateRouteAuditCommand(rewrite(["opening:g:chooseActive-2203"]), evOf([adverse]))
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    const text = checked.issues.join("\n")
    expect(text).toContain("cannot authorise an opening rewrite")
    expect(text).toContain("direction ADVERSE to the candidate (favourableToCandidate=false)")
    expect(text).toContain("favourableToCandidate=true")
    // 证据段也不能只看 mechanism 标签
    const section = formatRouteAuditEvidenceSection(evOf([adverse]))
    expect(section).toContain("chooseActive-2203 (chooseActive, verdict=mechanism-flag, flip passed, cannot authorise opening_rewrite; direction ADVERSE to the candidate")
  })

  it("方向不可判（null）⇒ 拒绝；favourable no-shift ⇒ 拒绝", () => {
    const unreadable = cand("chooseActive-x", "chooseActive", "mechanism-shift", true, entriesOf("chooseActive-x"), null)
    const unknownDir = validateRouteAuditCommand(rewrite(["opening:g:chooseActive-x"]), evOf([unreadable]))
    expect(unknownDir.ok).toBe(false)
    if (!unknownDir.ok) expect(unknownDir.issues.join("\n")).toContain("direction unreadable/legacy")
    const noShift = cand("chooseActive-y", "chooseActive", "no-shift", true, entriesOf("chooseActive-y"), true)
    expect(validateRouteAuditCommand(rewrite(["opening:g:chooseActive-y"]), evOf([noShift])).ok).toBe(false)
  })

  it("favourable mechanism-shift / mechanism-flag ⇒ 接受（三分条件齐备）", () => {
    for (const verdict of ["mechanism-shift", "mechanism-flag"] as const) {
      const candidate = cand(`chooseActive-${verdict}`, "chooseActive", verdict, true, entriesOf(`chooseActive-${verdict}`), true)
      const checked = validateRouteAuditCommand(rewrite([`opening:g:chooseActive-${verdict}`]), evOf([candidate]))
      expect(checked.ok, verdict).toBe(true)
      if (!checked.ok) continue
      expect(checked.audit.openingBindings).toHaveLength(1)
      const state: RouteAuditRuntimeState = { audit: checked.audit, firstChangeDone: false }
      expect(routeAuditGate(state, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: entriesOf(`chooseActive-${verdict}`) }] }).ok).toBe(true)
    }
  })

  it("legacy（缺 favourableToCandidate 字段）⇒ 不授权", () => {
    const legacy: RouteAuditOpeningCandidate = {
      label: "chooseActive-legacy-dir",
      section: "chooseActive",
      verdict: "mechanism-flag",
      flipPassed: true,
      planId: "plan-chooseActive-legacy-dir",
      entries: entriesOf("chooseActive-legacy-dir"),
      entriesSha256: openingEntriesSha256Of(entriesOf("chooseActive-legacy-dir")),
    }
    expect(legacy.favourableToCandidate).toBeUndefined()
    const checked = validateRouteAuditCommand(rewrite(["opening:g:chooseActive-legacy-dir"]), evOf([legacy]))
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain("direction unreadable/legacy")
  })

  it("portfolio 同规则：adverse 候选即使层/节/摘要都对也不授权", () => {
    const adverse = cand("mulligan-drop-keep-0-pyro", "mulligan", "mechanism-flag", true, entriesOf("mulligan-drop-keep-0-pyro"), false)
    const portfolioEv = portfolioEvidence({
      layers: ["general", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [adverse] })],
    })
    const checked = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:mulligan-drop-keep-0-pyro"],
      openingSections: ["mulligan"],
      targetLayer: "single:B",
    }), portfolioEv)
    expect(checked.ok).toBe(false)
    if (checked.ok) return
    expect(checked.issues.join("\n")).toContain("direction ADVERSE to the candidate")
    // 同候选换成 favourable=true ⇒ 同层同节同摘要放行
    const favourable = cand("mulligan-drop-keep-0-pyro", "mulligan", "mechanism-flag", true, entriesOf("mulligan-drop-keep-0-pyro"), true)
    const accepted = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:gA:mulligan-drop-keep-0-pyro"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:gA:mulligan-drop-keep-0-pyro"],
      openingSections: ["mulligan"],
      targetLayer: "single:B",
    }), portfolioEvidence({
      layers: ["general", "single:B"],
      groups: [groupOf("gA", { layer: "single:B", openingCandidates: [favourable] })],
    }))
    expect(accepted.ok).toBe(true)
  })

  it("openingCandidateAuthorises 是唯一三分判据（flip ∧ mechanism-* ∧ favourable=true）", () => {
    const base = cand("c", "chooseActive")
    expect(openingCandidateAuthorises(base)).toBe(true)
    expect(openingCandidateAuthorises({ ...base, flipPassed: false })).toBe(false)
    expect(openingCandidateAuthorises({ ...base, verdict: "no-shift" })).toBe(false)
    expect(openingCandidateAuthorises({ ...base, favourableToCandidate: false })).toBe(false)
    expect(openingCandidateAuthorises({ ...base, favourableToCandidate: null })).toBe(false)
    expect(openingCandidateAuthorises({ ...base, favourableToCandidate: undefined })).toBe(false)
  })
})

// ── P1-7. composite_rewrite：整包候选 + 完整冻结身份 + 原子提交绑定 ───────────

/** P1-7 复合整包候选（完整冻结身份：12-hex planId + parentPlanId + sha256 + 实质轴 diff） */
function compositePackageCand(over: Partial<RouteAuditOpeningCandidate> = {}): RouteAuditOpeningCandidate {
  return {
    ...cand("chooseActive-package", "chooseActive"),
    planId: "34aa6907a07c",
    candidateSource: "frozen-composite-plan",
    frozenPlan: {
      planId: "34aa6907a07c",
      sha256: "a".repeat(64),
      parentPlanId: "dd4e7337bba8",
      diffSummary: { opening: 23, rules: 314 },
    },
    ...over,
  }
}

function compositeEvidence(over: Partial<RouteAuditEvidence> = {}): RouteAuditEvidence {
  return evidence({ groups: [{ ...groupOf("g"), openingCandidates: [compositePackageCand()] }], ...over })
}

function compositeRaw(over: Record<string, unknown> = {}): Record<string, unknown> {
  return rawAudit({
    opening: axis("revise", ["opening:g:chooseActive-package"]),
    branch: "composite_rewrite",
    branchEvidenceRefs: ["opening:g:chooseActive-package", "rule:global:5"],
    openingSections: ["chooseActive"],
    ...over,
  })
}

const PACKAGE_BINDING = {
  sha256: "a".repeat(64),
  planId: "34aa6907a07c",
  parentPlanId: "dd4e7337bba8",
  diffSummary: { opening: 23, rules: 314 },
} as const

function compositeAtomicSet(over: Record<string, unknown> = {}): RouteAuditAtomicSetView {
  return { planId: PACKAGE_BINDING.planId, candidatePlan: structuredClone(PACKAGE_BINDING), ...over }
}

describe("P1-7 composite_rewrite：审计校验（整包候选 + 完整身份）", () => {
  it("正例：包级候选 + flip/mechanism/方向 + 实质轴 diff ⇒ 机械派生 candidatePlanBinding", () => {
    const r = validateRouteAuditCommand(compositeRaw(), compositeEvidence())
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.audit.branch).toBe("composite_rewrite")
    expect(r.audit.openingSections).toEqual(["chooseActive"])
    expect(r.audit.candidatePlanBinding).toEqual({
      sha256: PACKAGE_BINDING.sha256,
      planId: PACKAGE_BINDING.planId,
      parentPlanId: PACKAGE_BINDING.parentPlanId,
      diffSummary: PACKAGE_BINDING.diffSummary,
    })
    // 包级候选不产生 openingBidings（那是 opening_rewrite 的绑定）
    expect(r.audit.openingBindings).toBeUndefined()
    expect(formatRouteAuditSummary(r.audit)).toContain(`package planId=${PACKAGE_BINDING.planId}`)
  })

  it("单字段候选不能授权包提交（复合分支与 opening_rewrite 的授权对象互斥）", () => {
    expectRejected(compositeRaw({
      opening: axis("revise", ["opening:g:chooseActive-1209"]),
      branchEvidenceRefs: ["opening:g:chooseActive-1209", "rule:global:5"],
    }), evidence({ groups: [{ ...groupOf("g"), openingCandidates: [cand("chooseActive-1209", "chooseActive")] }] }), "is a single-field candidate")
  })

  it("flip / 判定词 / 方向三条件不放宽（反向与不可判都不授权）", () => {
    const ev = (c: RouteAuditOpeningCandidate) => evidence({ groups: [{ ...groupOf("g"), openingCandidates: [c] }] })
    expectRejected(compositeRaw(), ev(compositePackageCand({ flipPassed: false })), "its flip gate did not pass")
    expectRejected(compositeRaw(), ev(compositePackageCand({ verdict: "no-shift" })), "its flip gate passed and its verdict is no-shift")
    expectRejected(compositeRaw(), ev(compositePackageCand({ favourableToCandidate: false })), "direction ADVERSE to the candidate")
    expectRejected(compositeRaw(), ev(compositePackageCand({ favourableToCandidate: null })), "direction unreadable/legacy")
  })

  it("只改 opening 的冻结包不是复合包（不授权 composite_rewrite）", () => {
    const c = compositePackageCand({
      frozenPlan: { planId: PACKAGE_BINDING.planId, sha256: PACKAGE_BINDING.sha256, parentPlanId: PACKAGE_BINDING.parentPlanId, diffSummary: { opening: 4, planId: 1, createdAt: 1, predictions: 2 } },
    })
    expectRejected(compositeRaw(), evidence({ groups: [{ ...groupOf("g"), openingCandidates: [c] }] }), "no opening-external substantive axis")
  })

  it("冻结身份不完整（缺 parentPlanId / sha256）⇒ 不授权（旧旁档不猜测）", () => {
    const noParent = compositePackageCand({ frozenPlan: { planId: PACKAGE_BINDING.planId, sha256: PACKAGE_BINDING.sha256, diffSummary: { opening: 23, rules: 314 } } })
    expectRejected(compositeRaw(), evidence({ groups: [{ ...groupOf("g"), openingCandidates: [noParent] }] }), "carries no complete frozen identity")
    const badSha = compositePackageCand({ frozenPlan: { planId: PACKAGE_BINDING.planId, sha256: "not-a-sha", parentPlanId: PACKAGE_BINDING.parentPlanId, diffSummary: { opening: 23, rules: 314 } } })
    expectRejected(compositeRaw(), evidence({ groups: [{ ...groupOf("g"), openingCandidates: [badSha] }] }), "carries no complete frozen identity")
  })

  it("一个审计只绑定一个包：引用两个包级候选 = 绑定歧义", () => {
    const a = compositePackageCand()
    const b = compositePackageCand({ label: "chooseActive-package-2", planId: "2106a021b7b7" })
    const ev = evidence({ groups: [{ ...groupOf("g"), openingCandidates: [a, b] }] })
    expectRejected(compositeRaw({
      opening: axis("revise", ["opening:g:chooseActive-package", "opening:g:chooseActive-package-2"]),
      branchEvidenceRefs: ["opening:g:chooseActive-package", "opening:g:chooseActive-package-2"],
    }), ev, "commits to ONE tested package")
  })

  it("openingSections 必须含受测包实际替换的 section", () => {
    expectRejected(compositeRaw({ openingSections: ["mulligan"] }), compositeEvidence(), "must include the probed section")
  })

  it("portfolio：targetLayer 必填且必须等于候选生效层（否则不授权）", () => {
    const ev = portfolioEvidence({ groups: [{ ...groupOf("g", { layer: "single:A" }), openingCandidates: [compositePackageCand()] }] })
    expectRejected(compositeRaw(), ev, "requires targetLayer")
    expectRejected(compositeRaw({ targetLayer: "single:C" }), ev, "is not a declared portfolio layer")
    const r = validateRouteAuditCommand(compositeRaw({ targetLayer: "single:A" }), ev)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.audit.targetLayer).toBe("single:A")
      expect(r.audit.candidatePlanBinding?.planId).toBe(PACKAGE_BINDING.planId)
    }
    // 候选来自另一层的组 ⇒ 跨层不授权
    const otherLayer = portfolioEvidence({ groups: [{ ...groupOf("g", { layer: "single:A" }), openingCandidates: [compositePackageCand()] }] })
    expectRejected(compositeRaw({ targetLayer: "general" }), { ...otherLayer, layers: ["general", "single:A"] }, "a package only authorises the layer it was probed on")
  })
})

describe("P1-7 composite_rewrite：首改闸（atomicSet 整包绑定）", () => {
  const state = (over: Partial<RouteAuditRuntimeState> = {}): RouteAuditRuntimeState => ({ audit: null, firstChangeDone: false, ...over })
  const auditOf = (over: Partial<RouteAuditCommand> = {}): RouteAuditCommand => ({
    opening: { verdict: "revise", summary: "s", evidenceRefs: [] },
    resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
    winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
    branch: "composite_rewrite",
    branchEvidenceRefs: ["opening:g:chooseActive-package"],
    reason: "r",
    openingSections: ["chooseActive"],
    candidatePlanBinding: { ...PACKAGE_BINDING, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
    ...over,
  })
  const packageOps = (): RouteAuditPatchOpView[] => [
    { op: "revise_opening", section: "chooseActive", entries: entriesOf("chooseActive-package") },
    { op: "revise", ruleRef: "global:5" },
  ]

  it("首改必须是 atomicSet（没有原子提交的 section 复制不是整包提交）", () => {
    const gate = routeAuditGate(state({ audit: auditOf() }), { kind: "patch", ops: packageOps() })
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain("requires the first change to be ONE atomic commit")
  })

  it("atomicSet.planId 必须等于审计绑定的候选 planId", () => {
    const gate = routeAuditGate(state({ audit: auditOf() }), {
      kind: "patch",
      ops: packageOps(),
      atomicSet: compositeAtomicSet({ planId: "ffffffffffff" }),
    })
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain("must equal the audited candidate planId")
  })

  it("candidatePlan 必须存在并逐字段等于审计绑定（sha256 / planId / parentPlanId / diffSummary）", () => {
    const missing = routeAuditGate(state({ audit: auditOf() }), { kind: "patch", ops: packageOps(), atomicSet: { planId: PACKAGE_BINDING.planId } })
    expect(missing.ok).toBe(false)
    expect(missing.issues.join("\n")).toContain("atomicSet.candidatePlan is required")
    const wrong = routeAuditGate(state({ audit: auditOf() }), {
      kind: "patch",
      ops: packageOps(),
      atomicSet: { planId: PACKAGE_BINDING.planId, candidatePlan: { ...PACKAGE_BINDING, sha256: "b".repeat(64) } },
    })
    expect(wrong.ok).toBe(false)
    expect(wrong.issues.join("\n")).toContain("does not equal the audited whole-package binding")
    const wrongDiff = routeAuditGate(state({ audit: auditOf() }), {
      kind: "patch",
      ops: packageOps(),
      atomicSet: { planId: PACKAGE_BINDING.planId, candidatePlan: { ...PACKAGE_BINDING, diffSummary: { opening: 1, rules: 1 } } },
    })
    expect(wrongDiff.ok).toBe(false)
    expect(wrongDiff.issues.join("\n")).toContain("does not equal the audited whole-package binding")
  })

  it("首改必须真的落地每个审计 section 的 revise_opening", () => {
    const gate = routeAuditGate(state({ audit: auditOf() }), {
      kind: "patch",
      ops: [{ op: "revise", ruleRef: "global:5" }],
      atomicSet: compositeAtomicSet(),
    })
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain('must include revise_opening for section "chooseActive"')
  })

  it("正确形态放行；switch_route / full draft-final 一律禁止", () => {
    const s = state({ audit: auditOf() })
    const ok = routeAuditGate(s, { kind: "patch", ops: packageOps(), atomicSet: compositeAtomicSet() })
    expect(ok.ok).toBe(true)
    expect(routeAuditGate(s, { kind: "switch_route", candidateIndex: 1, units: ["rules"] }).ok).toBe(false)
    expect(routeAuditGate(s, { kind: "full_final", portfolio: false }).ok).toBe(false)
    // 无 candidatePlanBinding 的审计（legacy）不得授权整包提交
    const legacy = state({ audit: auditOf({ candidatePlanBinding: undefined }) })
    const gate = routeAuditGate(legacy, { kind: "patch", ops: packageOps(), atomicSet: compositeAtomicSet() })
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain("carries no candidatePlanBinding")
  })

  it("包提交之后只允许局部 patch；再次 atomicSet / revise_opening 拒绝", () => {
    const after = state({ audit: auditOf(), firstChangeDone: true })
    expect(routeAuditGate(after, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }] }).ok).toBe(true)
    const opening = routeAuditGate(after, { kind: "patch", ops: [{ op: "revise_opening", section: "chooseActive", entries: [] }] })
    expect(opening.ok).toBe(false)
    expect(opening.issues.join("\n")).toContain("package commit is the first change")
    const again = routeAuditGate(after, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }], atomicSet: compositeAtomicSet() })
    expect(again.ok).toBe(false)
    expect(again.issues.join("\n")).toContain("atomicSet belongs to the first package commit")
  })

  it("portfolio：整组 op 必须全部落在审计 targetLayer（含 ruleRef 层前缀）", () => {
    const s = state({ audit: auditOf({ targetLayer: "single:A" }) })
    const ok = routeAuditGate(s, {
      kind: "patch",
      ops: [
        { op: "revise_opening", section: "chooseActive", layer: "single:A", entries: entriesOf("chooseActive-package") },
        { op: "revise", ruleRef: "single:A:global:5" },
      ],
      atomicSet: compositeAtomicSet(),
    })
    expect(ok.ok).toBe(true)
    const wrongOpening = routeAuditGate(s, {
      kind: "patch",
      ops: [
        { op: "revise_opening", section: "chooseActive", layer: "general", entries: entriesOf("chooseActive-package") },
        { op: "revise", ruleRef: "single:A:global:5" },
      ],
      atomicSet: compositeAtomicSet(),
    })
    expect(wrongOpening.ok).toBe(false)
    expect(wrongOpening.issues.join("\n")).toContain('targets layer general, but the audited package rewrites targetLayer "single:A"')
    const wrongRule = routeAuditGate(s, {
      kind: "patch",
      ops: [
        { op: "revise_opening", section: "chooseActive", layer: "single:A", entries: entriesOf("chooseActive-package") },
        { op: "revise", ruleRef: "single:B:global:5" },
      ],
      atomicSet: compositeAtomicSet(),
    })
    expect(wrongRule.ok).toBe(false)
    expect(wrongRule.issues.join("\n")).toContain('targets layer single:B, but the audited package rewrites targetLayer "single:A"')
  })

  it("routeAuditPatchAttemptOf：op 层归属与 atomicSet 透传（ruleRef 形态也参与层判定）", () => {
    const attempt = routeAuditPatchAttemptOf(
      [{ op: "revise", ruleRef: "single:A:global:5" }, { op: "add", layer: "general" }, { op: "remove", ruleRef: "global:5" }],
      compositeAtomicSet(),
    )
    expect(attempt.atomicSet).toEqual(compositeAtomicSet())
    expect(routeAuditOpLayerOf(attempt.ops[0] as RouteAuditPatchOpView)).toBe("single:A")
    expect(routeAuditOpLayerOf(attempt.ops[1] as RouteAuditPatchOpView)).toBe("general")
    expect(routeAuditOpLayerOf(attempt.ops[2] as RouteAuditPatchOpView)).toBeUndefined()
  })

  it("绑定 canonical 形态：键序不同但内容相同 = 同绑定", () => {
    const a = candidatePlanBindingCanonicalOf(PACKAGE_BINDING)
    const b = candidatePlanBindingCanonicalOf({
      diffSummary: { rules: 314, opening: 23 },
      parentPlanId: PACKAGE_BINDING.parentPlanId,
      planId: PACKAGE_BINDING.planId,
      sha256: PACKAGE_BINDING.sha256,
    })
    expect(b).toBe(a)
    expect(candidatePlanBindingCanonicalOf({ ...PACKAGE_BINDING, parentPlanId: null })).not.toBe(a)
  })
})

// ── P1-7 端到端：受测整包 → 审计绑定 → 原子提交（两个模块同一对象）───────────

describe("P1-7 端到端：合并 planId 成为审计绑定，首改闸与提交闸同判", () => {
  function e2eBase(): GamePlanV1 {
    const plan = {
      version: "GamePlanV1",
      planId: "aaaaaaaaaaaa",
      parentPlanId: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      author: "test",
      context: { deckCode: "ABC", opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [{ characterDefId: 1104, reason: "base" }], mulligan: [], reroll: [] },
      phases: [],
      rules: [
        { priority: 5, when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r5" },
        { priority: 20, then: { action_case: "declareEnd" }, reason: "r20" },
      ],
      fallback: { policy: "conservative" },
    } as unknown as GamePlanV1
    // D4：声明 planId 必须等于内容寻址 id（合成 base 也一样）。
    plan.planId = computePlanId(plan)
    return plan
  }

  it("整包 op 的合并 planId = 审计派生绑定 = atomicSet 声明；opening-only 组被提交闸拒绝", () => {
    const base = e2eBase()
    const packageOps = [
      { op: "revise_opening" as const, section: "chooseActive" as const, entries: [{ characterDefId: 1306, reason: "cand" }], reason: "package opening" },
      { op: "revise" as const, ruleRef: "global:5", when: [{ field: "dice.pyro+omni" as const, op: ">=" as const, value: 2 }], reason: "package rule" },
      { op: "set_fallback" as const, policy: "declare_end" as const, reason: "package fallback" },
    ]
    const applied = applyPlanPatch(base, { ops: packageOps })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    // reflect 收尾顺序：normalize → 谱系/planId（谱系字段不进内容寻址）
    const mergedPlanId = computePlanId(normalizePlanNumericFields(structuredClone(applied.plan)))
    const candidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      planId: mergedPlanId,
      frozenPlan: {
        planId: mergedPlanId,
        sha256: "c".repeat(64),
        parentPlanId: base.planId,
        diffSummary: { opening: 3, rules: 2, fallback: 1 },
      },
    }
    const checked = validateRouteAuditCommand(compositeRaw(), evidence({
      groups: [{ ...groupOf("g"), openingCandidates: [candidate] }],
      basePlanId: base.planId,
      basePlanIdComputed: computePlanId(base),
    }))
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    const binding = checked.audit.candidatePlanBinding
    expect(binding).toEqual({ sha256: "c".repeat(64), planId: mergedPlanId, parentPlanId: base.planId, diffSummary: { opening: 3, rules: 2, fallback: 1 } })
    // 首改闸：同一 atomicSet 通过
    const atomicSet = { planId: mergedPlanId, candidatePlan: { ...binding! } }
    const attempt = routeAuditPatchAttemptOf(applied.appliedOps, atomicSet)
    expect(routeAuditGate({ audit: checked.audit, firstChangeDone: false }, attempt).ok).toBe(true)
    // 提交闸：合并后重算 == 声明 ⇒ 通过（patchSetId 内容寻址）
    const commit = atomicSetCommitOf({ atomicSet, basePlanId: base.planId, mergedPlanId, ops: applied.appliedOps })
    expect(commit.ok).toBe(true)
    if (!commit.ok) return
    expect(commit.record.planId).toBe(mergedPlanId)
    expect(commit.record.patchSetId).toMatch(/^patchset-[0-9a-f]{16}$/)
    // 只抄 opening 的组：合并 planId 不同 ⇒ 声明整包 planId 的提交被整组拒绝
    const openingOnly = applyPlanPatch(base, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "cand" }], reason: "opening only" }],
    })
    expect(openingOnly.ok).toBe(true)
    if (!openingOnly.ok) return
    const openingOnlyId = computePlanId(normalizePlanNumericFields(structuredClone(openingOnly.plan)))
    expect(openingOnlyId).not.toBe(mergedPlanId)
    const rejected = atomicSetCommitOf({ atomicSet, basePlanId: base.planId, mergedPlanId: openingOnlyId, ops: openingOnly.appliedOps })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.errors.join("\n")).toContain("the whole op group was rejected")
  })
})

describe("P1-7 复核 M1：candidatePlan 只能由 composite_rewrite 的首次原子提交携带", () => {
  const state = (over: Partial<RouteAuditRuntimeState> = {}): RouteAuditRuntimeState => ({ audit: null, firstChangeDone: false, ...over })
  const auditOf = (branch: RouteAuditCommand["branch"], over: Partial<RouteAuditCommand> = {}): RouteAuditCommand => ({
    opening: { verdict: "revise", summary: "s", evidenceRefs: [] },
    resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
    winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
    branch,
    branchEvidenceRefs: ["stat:g:coverage"],
    reason: "r",
    ...over,
  })
  const candidatePlan = { ...PACKAGE_BINDING }
  const atomicWithCandidate = { planId: PACKAGE_BINDING.planId, candidatePlan }

  it("keep / local_revision / route_switch / full_reauthor 携带 candidatePlan ⇒ 一律拒绝", () => {
    const attempts: Array<{ branch: RouteAuditCommand["branch"]; over: Partial<RouteAuditCommand>; ops: RouteAuditPatchOpView[] }> = [
      { branch: "keep", over: {}, ops: [{ op: "revise", ruleRef: "global:5" }] },
      { branch: "local_revision", over: {}, ops: [{ op: "revise", ruleRef: "global:5" }] },
      { branch: "route_switch", over: { routeSwitch: { candidateIndex: 1, units: ["rules"] } }, ops: [{ op: "revise", ruleRef: "global:5" }] },
      { branch: "full_reauthor", over: { replacementRoute: { opening: "a", resourceAxis: "b", winCondition: "c" } }, ops: [{ op: "revise", ruleRef: "global:5" }] },
    ]
    for (const { branch, over, ops } of attempts) {
      const gate = routeAuditGate(state({ audit: auditOf(branch, over) }), { kind: "patch", ops, atomicSet: atomicWithCandidate })
      expect(gate.ok, branch).toBe(false)
      expect(gate.issues.join("\n"), branch).toContain("a non-composite branch cannot carry a package binding")
      expect(gate.issues.join("\n"), branch).toContain("nothing was changed")
    }
  })

  it("opening_rewrite 携带 candidatePlan ⇒ 拒绝；去掉 candidatePlan 的同一首次改写放行", () => {
    const entries = entriesOf("chooseActive-1209")
    const audit = auditOf("opening_rewrite", {
      openingSections: ["chooseActive"],
      openingBindings: [{ section: "chooseActive", candidateRef: "opening:g:chooseActive-1209", planId: "plan-chooseActive-1209", entriesSha256: openingEntriesSha256Of(entries) }],
    })
    const ops: RouteAuditPatchOpView[] = [{ op: "revise_opening", section: "chooseActive", entries }]
    const s = state({ audit })
    const rejected = routeAuditGate(s, { kind: "patch", ops, atomicSet: atomicWithCandidate })
    expect(rejected.ok).toBe(false)
    expect(rejected.issues.join("\n")).toContain("a non-composite branch cannot carry a package binding")
    // 控制：atomicSet 本身（不带 candidatePlan）不被分支限制拦下；同一首次改写照旧放行
    const control = routeAuditGate(s, { kind: "patch", ops, atomicSet: { planId: PACKAGE_BINDING.planId } })
    expect(control.ok).toBe(true)
  })

  it("local_revision 的普通 patch 带裸 atomicSet（无 candidatePlan）仍放行（旧原子性通道不受影响）", () => {
    const s = state({ audit: auditOf("local_revision") })
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }] }).ok).toBe(true)
    expect(routeAuditGate(s, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }], atomicSet: { planId: PACKAGE_BINDING.planId } }).ok).toBe(true)
  })

  it("composite_rewrite 的首次提交仍可携带 candidatePlan；非首改携带 ⇒ 拒绝", () => {
    const first = state({ audit: auditOf("composite_rewrite", {
      openingSections: ["chooseActive"],
      candidatePlanBinding: { ...PACKAGE_BINDING, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
    }) })
    const ops: RouteAuditPatchOpView[] = [
      { op: "revise_opening", section: "chooseActive", entries: entriesOf("chooseActive-package") },
      { op: "revise", ruleRef: "global:5" },
    ]
    expect(routeAuditGate(first, { kind: "patch", ops, atomicSet: atomicWithCandidate }).ok).toBe(true)
    const after = state({ audit: first.audit, firstChangeDone: true })
    const late = routeAuditGate(after, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }], atomicSet: atomicWithCandidate })
    expect(late.ok).toBe(false)
    expect(late.issues.join("\n")).toContain("can only ride the FIRST composite package commit")
  })
})

describe("P1-7 复核 M2：复合绑定的 parent 必须等于被替换计划（审计 + 提交双层）", () => {
  function m2Base(): GamePlanV1 {
    return {
      version: "GamePlanV1",
      planId: "aaaaaaaaaaaa",
      parentPlanId: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      author: "test",
      context: { deckCode: "ABC", opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [{ characterDefId: 1104, reason: "base" }], mulligan: [], reroll: [] },
      phases: [],
      rules: [
        { priority: 5, when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r5" },
        { priority: 20, then: { action_case: "declareEnd" }, reason: "r20" },
      ],
      fallback: { policy: "conservative" },
    }
  }

  it("审计：binding.parentPlanId ≠ 基线 planId ⇒ 不授权（父代不同 = 不同包）", () => {
    const cand = compositePackageCand({
      frozenPlan: { planId: PACKAGE_BINDING.planId, sha256: PACKAGE_BINDING.sha256, parentPlanId: "999999999999", diffSummary: PACKAGE_BINDING.diffSummary },
    })
    const ev = evidence({ groups: [{ ...groupOf("g"), openingCandidates: [cand] }] })
    const r = validateRouteAuditCommand(compositeRaw(), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain('declares parentPlanId "999999999999"')
    expect(text).toContain("must descend from the tree it replaces")
    expect(text).toContain("a different parent is a different package")
  })

  it("审计：本轮证据没有基线 planId ⇒ 不猜测、不授权", () => {
    const r = validateRouteAuditCommand(compositeRaw(), compositeEvidence({ basePlanId: undefined }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("carries no base planId")
  })

  it("审计（portfolio）：parent 按 targetLayer 的层基线核对，跨层父代拒绝", () => {
    const ev = portfolioEvidence({
      groups: [{ ...groupOf("g", { layer: "single:A" }), openingCandidates: [compositePackageCand()] }],
      layerBasePlanIds: { general: "111111111111", "single:A": "999999999999", "single:B": "333333333333" },
    })
    const r = validateRouteAuditCommand(compositeRaw({ targetLayer: "single:A" }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain('targetLayer "single:A"')
    expect(text).toContain("must descend from the tree it replaces")
  })

  it("提交：合并 planId 相同但 base 不同（parent 不符）⇒ 整组拒绝、工作树不动", () => {
    // 两棵 base 只在 opening 上不同（planId 不同）；整包 op 把 opening 整节替换成同一内容，
    // 因而合并结果的 planId 相同 —— 此时只有 parent 能区分「从哪棵树分叉」。
    const baseA: GamePlanV1 = {
      ...m2Base(),
      opening: { chooseActive: [{ characterDefId: 1104, reason: "a" }], mulligan: [], reroll: [] },
    }
    const baseB: GamePlanV1 = {
      ...m2Base(),
      planId: "bbbbbbbbbbbb",
      opening: { chooseActive: [{ characterDefId: 1209, reason: "b" }], mulligan: [], reroll: [] },
    }
    const ops = [{ op: "revise_opening" as const, section: "chooseActive" as const, entries: [{ characterDefId: 1306, reason: "cand" }], reason: "package opening" },
      { op: "set_fallback" as const, policy: "declare_end" as const, reason: "package fallback" }]
    const appliedA = applyPlanPatch(baseA, { ops })
    const appliedB = applyPlanPatch(baseB, { ops })
    expect(appliedA.ok).toBe(true)
    expect(appliedB.ok).toBe(true)
    if (!appliedA.ok || !appliedB.ok) return
    const mergedA = computePlanId(normalizePlanNumericFields(structuredClone(appliedA.plan)))
    const mergedB = computePlanId(normalizePlanNumericFields(structuredClone(appliedB.plan)))
    expect(mergedA).toBe(mergedB) // 合并内容相同 ⇒ 同 planId；parent 是唯一区分
    const atomicSet = {
      planId: mergedA,
      candidatePlan: {
        sha256: "c".repeat(64),
        planId: mergedA,
        parentPlanId: baseA.planId, // 声称从 A 分叉
        diffSummary: { opening: 2, fallback: 1 },
      },
    }
    const before = structuredClone(baseB)
    const rejected = atomicSetCommitOf({ atomicSet, basePlanId: baseB.planId, mergedPlanId: mergedB, ops: appliedB.appliedOps })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) {
      expect(rejected.errors.join("\n")).toContain("does not equal the replaced plan's planId")
      expect(rejected.errors.join("\n")).toContain("must descend from the tree it replaces")
    }
    expect(baseB).toEqual(before)
    // 控制：parent = 实际 base ⇒ 通过
    const accepted = atomicSetCommitOf({
      atomicSet: { ...atomicSet, candidatePlan: { ...atomicSet.candidatePlan, parentPlanId: baseB.planId } },
      basePlanId: baseB.planId,
      mergedPlanId: mergedB,
      ops: appliedB.appliedOps,
    })
    expect(accepted.ok).toBe(true)
  })
})


// ── D3（候选明细进 prompt）/ D4（基线内容寻址身份）──────────────────────────

describe("D3：包级候选的有界叶级 diff 进入证据段", () => {
  it("带 diff ⇒ 打印逐叶明细；不带 diff（旧旁档）⇒ 不打印（旧 prompt 不变）", () => {
    const withDiff: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: {
        ...(compositePackageCand().frozenPlan!),
        diff: [
          { path: "opening.chooseActive[0].characterDefId", before: 1305, after: 1209 },
          { path: "rules[2].sets", before: null, after: ["yelan_burst"], beforeAbsent: true },
        ],
      },
    }
    const section = formatRouteAuditEvidenceSection(evidence({ groups: [{ ...groupOf("g"), openingCandidates: [withDiff] }] }))
    expect(section).toContain("frozen plan leaf diff (2 leaf/leaves")
    expect(section).toContain("opening.chooseActive[0].characterDefId: 1305 -> 1209")
    expect(section).toContain("rules[2].sets: null (absent) -> [\"yelan_burst\"]")
    const legacy = formatRouteAuditEvidenceSection(evidence({ groups: [{ ...groupOf("g"), openingCandidates: [compositePackageCand()] }] }))
    expect(legacy).not.toContain("frozen plan leaf diff")
  })

  it("diff 超出上限 ⇒ 打印省略计数（有界）", () => {
    const diff = Array.from({ length: 5 }, (_, i) => ({ path: `rules[${i}].reason`, before: "a", after: "b" }))
    const cand: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: { ...(compositePackageCand().frozenPlan!), diff },
    }
    const section = formatRouteAuditEvidenceSection(
      evidence({ groups: [{ ...groupOf("g"), openingCandidates: [cand] }] }),
      { maxFrozenDiffEntries: 2 },
    )
    expect(section).toContain("3 more leaf/leaves omitted")
  })
})

describe("D3：prompt 提供 canonical op 组（不依赖截断的 leaf diff）", () => {
  it("有 ops（即使 diff > 200 叶）⇒ 打印 audited payload（含 ops sha / predictions 与两种提交模式）、不打印 leaf diff、长值不截断", () => {
    const longReason = "r".repeat(300)
    const diff = Array.from({ length: 250 }, (_, i) => ({ path: `rules[${i}].reason`, before: "a", after: "b" }))
    const ops = [{ op: "revise", ruleRef: "global:2", then: { action_case: "declareEnd" }, reason: longReason }]
    const opsSha = patchOpsSha256Of(ops as never)
    const predictions = { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] }
    const candidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: {
        ...(compositePackageCand().frozenPlan!),
        diff,
        ops,
        opsSha256: opsSha,
        predictions,
        atomicExpressible: true,
      },
    }
    const section = formatRouteAuditEvidenceSection(evidence({ groups: [{ ...groupOf("g"), openingCandidates: [candidate] }] }))
    expect(section).toContain("audited candidate payload (planId")
    expect(section).toContain(`ops sha256 ${opsSha}`)
    expect(section).toContain("server-side mode: submit atomicSet.useCandidateOps=true")
    expect(section).toContain("tested predictions")
    expect(section).toContain(longReason) // 完整，不截断
    expect(section).not.toContain("frozen plan leaf diff")
  })

  it("atomicExpressible=false ⇒ 打印阻塞项 + 审计拒绝 composite_rewrite", () => {
    const candidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: {
        ...(compositePackageCand().frozenPlan!),
        atomicExpressible: false,
        opsBlockers: ["sets-writer @ rules[2].sets: flag writer cannot be expressed"],
      },
    }
    const ev = evidence({ groups: [{ ...groupOf("g"), openingCandidates: [candidate] }] })
    const section = formatRouteAuditEvidenceSection(ev)
    expect(section).toContain("NOT atomic-expressible")
    expect(section).toContain("cannot authorise composite_rewrite")
    const r = validateRouteAuditCommand(compositeRaw(), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("is not atomic-expressible")
  })
})

describe("D3：旧报告 diff 超上限（无法完整进 prompt）⇒ 不允许授权", () => {
  it("legacy（无 atomicExpressible）+ >200 叶 diff ⇒ 审计拒绝并提示重跑 probe", () => {
    const diff = Array.from({ length: 250 }, (_, i) => ({ path: `rules[${i}].reason`, before: "a", after: "b" }))
    const candidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: { ...(compositePackageCand().frozenPlan!), diff },
    }
    const ev = evidence({ groups: [{ ...groupOf("g"), openingCandidates: [candidate] }] })
    const r = validateRouteAuditCommand(compositeRaw(), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("above the prompt cap")
    expect(r.issues.join("\n")).toContain("re-run plan:opening-probe")
  })
})

describe("D3：legacy diff 超上限的 prompt 文案同步 cannot authorise", () => {
  it("prompt 行明确 cannot authorise composite_rewrite 并提示重跑 probe", () => {
    const diff = Array.from({ length: 250 }, (_, i) => ({ path: `rules[${i}].reason`, before: "a", after: "b" }))
    const candidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      frozenPlan: { ...(compositePackageCand().frozenPlan!), diff },
    }
    const section = formatRouteAuditEvidenceSection(evidence({ groups: [{ ...groupOf("g"), openingCandidates: [candidate] }] }))
    const line = section.split("\n").find((entry) => entry.includes("opening:g:chooseActive-package")) ?? ""
    expect(line).toContain("cannot authorise composite_rewrite")
    expect(line).toContain("above the prompt cap")
    expect(line).toContain("re-run plan:opening-probe")
  })
})

describe("D4：composite 分支要求声明 planId 与内容寻址 id 一致", () => {
  it("失配 ⇒ 拒绝并提示重寻址；其它分支不受影响", () => {
    const ev = compositeEvidence({ basePlanIdComputed: "1cf5ca81b290" })
    const r = validateRouteAuditCommand(compositeRaw(), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.issues.join("\n")
    expect(text).toContain("declares planId dd4e7337bba8")
    expect(text).toContain("content-addressed id is 1cf5ca81b290")
    expect(text).toContain("re-address the base")
    // opening_rewrite 不读该键：同一失配基线仍可正常审计（用含该候选的默认证据组）
    const opening = validateRouteAuditCommand(rawAudit({
      opening: axis("revise", ["opening:vs-hongniu:chooseActive-1209"]),
      branch: "opening_rewrite",
      branchEvidenceRefs: ["opening:vs-hongniu:chooseActive-1209"],
      openingSections: ["chooseActive"],
    }), evidence({ basePlanIdComputed: "1cf5ca81b290" }))
    expect(opening.ok).toBe(true)
  })

  it("证据缺内容寻址基线 id ⇒ 复合分支拒绝（无法核验），不再空转", () => {
    const r = validateRouteAuditCommand(compositeRaw(), compositeEvidence({ basePlanIdComputed: undefined }))
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("carries no computed (content-addressed) base planId")
  })

  it("portfolio：逐层失配同样拒绝", () => {
    const ev = portfolioEvidence({
      groups: [{ ...groupOf("g", { layer: "single:A" }), openingCandidates: [compositePackageCand()] }],
      layerBasePlanIdComputed: { general: "111111111111", "single:A": "ffffffffffff", "single:B": "333333333333" },
    })
    const r = validateRouteAuditCommand(compositeRaw({ targetLayer: "single:A" }), ev)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.issues.join("\n")).toContain("content-addressed id is ffffffffffff")
  })
})

// ── P1-7 服务端候选 payload（useCandidateOps）：完整 audited payload ──────────

const AUDITED_OPS = [
  { op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "audited" }], reason: "audited opening" },
  { op: "revise", ruleRef: "global:5", reason: "audited rule" },
]
const AUDITED_OPS_SHA = patchOpsSha256Of(AUDITED_OPS as never)
const AUDITED_PREDICTIONS = { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] }
const AUDITED_PACKAGE_BINDING = {
  ...PACKAGE_BINDING,
  ops: AUDITED_OPS,
  opsSha256: AUDITED_OPS_SHA,
  predictions: AUDITED_PREDICTIONS,
}

function auditedAuditOf(over: Partial<RouteAuditCommand> = {}): RouteAuditCommand {
  return {
    opening: { verdict: "revise", summary: "s", evidenceRefs: [] },
    resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
    winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
    branch: "composite_rewrite",
    branchEvidenceRefs: ["opening:g:chooseActive-package"],
    reason: "r",
    openingSections: ["chooseActive"],
    candidatePlanBinding: { ...AUDITED_PACKAGE_BINDING, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
    ...over,
  }
}

describe("P1-7 复核：useCandidateOps 完整 audited payload（ops + predictions）", () => {
  const state = (over: Partial<RouteAuditRuntimeState> = {}): RouteAuditRuntimeState => ({ audit: null, firstChangeDone: false, ...over })
  const useOpsAtomic = (over: Record<string, unknown> = {}): RouteAuditAtomicSetView => ({
    planId: PACKAGE_BINDING.planId,
    candidatePlan: { ...PACKAGE_BINDING },
    useCandidateOps: true,
    candidateOpsSha256: AUDITED_OPS_SHA,
    ...over,
  })

  it("正例：服务端 payload 模式通过（ops 由 harness 解析出的审计组，计划 predictions 由 payload 拥有）", () => {
    const attempt = routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic())
    expect(attempt.opsSha256).toBe(AUDITED_OPS_SHA)
    const gate = routeAuditGate(state({ audit: auditedAuditOf() }), attempt)
    expect(gate.ok).toBe(true)
  })

  it("candidateOpsSha256 缺失 / 错误 ⇒ 拒绝", () => {
    const missing = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic({ candidateOpsSha256: undefined })))
    expect(missing.ok).toBe(false)
    expect(missing.issues.join("\n")).toContain("requires atomicSet.candidateOpsSha256")
    const wrong = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic({ candidateOpsSha256: "f".repeat(64) })))
    expect(wrong.ok).toBe(false)
    expect(wrong.issues.join("\n")).toContain("≠ the audited canonical ops sha256")
  })

  it("实际解析出的 op 组与审计摘要不符 ⇒ 拒绝（payload 必须逐字应用）", () => {
    const otherOps = [AUDITED_OPS[0]!, { ...AUDITED_OPS[1]!, reason: "tampered" }]
    const gate = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(otherOps, useOpsAtomic()))
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain("is not the audited canonical payload")
  })

  it("审计没有 canonical payload（旧报告/不可复现）⇒ useCandidateOps 拒绝；手写模式仍可用", () => {
    const noPayload = state({ audit: auditedAuditOf({ candidatePlanBinding: { ...PACKAGE_BINDING, diffSummary: { ...PACKAGE_BINDING.diffSummary } } }) })
    const rejected = routeAuditGate(noPayload, routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic()))
    expect(rejected.ok).toBe(false)
    expect(rejected.issues.join("\n")).toContain("no canonical candidate payload")
    // 手写模式：同一组 ops + 精确 predictions（旧报告无 predictions 绑定 ⇒ 不吃该闸）
    const handwritten = routeAuditGate(noPayload, routeAuditPatchAttemptOf(AUDITED_OPS, { planId: PACKAGE_BINDING.planId, candidatePlan: { ...PACKAGE_BINDING } }))
    expect(handwritten.ok).toBe(true)
  })

  it("useCandidateOps 只允许 composite_rewrite 首改：非 composite / 非首改一律拒绝", () => {
    for (const branch of ["keep", "local_revision", "opening_rewrite", "route_switch", "full_reauthor"] as const) {
      const audit = auditedAuditOf({ branch, ...(branch === "route_switch" ? { routeSwitch: { candidateIndex: 1, units: ["rules"] } } : {}) })
      const gate = routeAuditGate(state({ audit }), routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic()))
      expect(gate.ok, branch).toBe(false)
      expect(gate.issues.join("\n"), branch).toContain("cannot rely on an audited candidate payload")
    }
    const after = state({ audit: auditedAuditOf(), firstChangeDone: true })
    const late = routeAuditGate(after, routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic()))
    expect(late.ok).toBe(false)
    expect(late.issues.join("\n")).toContain("can only ride the FIRST composite package commit")
  })

  it("ops 正确但 predictions 不同 ⇒ 预检拒绝（服务端 payload 拥有 predictions）", () => {
    const modelPredictions = { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.4, keyThreats: [] as string[] }
    const gate = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic(), modelPredictions))
    expect(gate.ok).toBe(false)
    expect(gate.issues.join("\n")).toContain("drop predictions from this command (the audited payload")
    // 同值 predictions 不阻——但它不会改变 payload
    const same = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, useOpsAtomic(), AUDITED_PREDICTIONS))
    expect(same.ok).toBe(true)
  })

  it("手写模式：ops 正确但 predictions 缺失/不同 ⇒ 预检拒绝；逐字匹配放行", () => {
    const atomic = { planId: PACKAGE_BINDING.planId, candidatePlan: { ...PACKAGE_BINDING } }
    const missing = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, atomic))
    expect(missing.ok).toBe(false)
    expect(missing.issues.join("\n")).toContain("must copy exactly these predictions")
    const wrong = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, atomic, { ...AUDITED_PREDICTIONS, expectedRounds: 6 }))
    expect(wrong.ok).toBe(false)
    expect(wrong.issues.join("\n")).toContain("must copy exactly these predictions")
    const ok = routeAuditGate(state({ audit: auditedAuditOf() }), routeAuditPatchAttemptOf(AUDITED_OPS, atomic, AUDITED_PREDICTIONS))
    expect(ok.ok).toBe(true)
  })

  it("手写模式 + 候选未改 predictions：命令带 predictions 也在闸前拒绝（ops 正确也不放行）", () => {
    // binding 无 predictions（受测包未改 predictions）；命令写 predictions 必改内容 ⇒ 闸前拒，
    // 而不是留到末轮 commit 的 planId 失配。
    const auditNoPredictions: RouteAuditCommand = {
      ...auditedAuditOf(),
      candidatePlanBinding: { ...AUDITED_PACKAGE_BINDING, predictions: undefined, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
    }
    const atomic = { planId: PACKAGE_BINDING.planId, candidatePlan: { ...PACKAGE_BINDING } }
    const rejected = routeAuditGate(state({ audit: auditNoPredictions }), routeAuditPatchAttemptOf(AUDITED_OPS, atomic, { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.4, keyThreats: [] }))
    expect(rejected.ok).toBe(false)
    expect(rejected.issues.join("\n")).toContain("drop predictions from this command")
    expect(rejected.issues.join("\n")).toContain("does not change predictions")
    // 不带 predictions ⇒ 放行（内容一致性仍由 commit 的 planId 复核）
    expect(routeAuditGate(state({ audit: auditNoPredictions }), routeAuditPatchAttemptOf(AUDITED_OPS, atomic)).ok).toBe(true)
  })

  it("portfolio：payload 主题仍须全部落在审计层（审计组本身也要过层检查）", () => {
    const layeredOps = [
      { op: "revise_opening", section: "chooseActive", layer: "single:A", entries: [{ characterDefId: 1306 }], reason: "audited opening" },
      { op: "revise", ruleRef: "single:A:global:5", reason: "audited rule" },
    ]
    const layeredSha = patchOpsSha256Of(layeredOps as never)
    const audit = auditedAuditOf({
      targetLayer: "single:A",
      candidatePlanBinding: { ...AUDITED_PACKAGE_BINDING, ops: layeredOps, opsSha256: layeredSha, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
    })
    const ok = routeAuditGate(state({ audit }), routeAuditPatchAttemptOf(layeredOps, useOpsAtomic({ candidateOpsSha256: layeredSha })))
    expect(ok.ok).toBe(true)
    const wrongLayer = routeAuditGate(state({ audit }), routeAuditPatchAttemptOf([layeredOps[0]!, { ...layeredOps[1]!, ruleRef: "single:B:global:5" }], useOpsAtomic({ candidateOpsSha256: layeredSha })))
    expect(wrongLayer.ok).toBe(false)
    expect(wrongLayer.issues.join("\n")).toContain("whole package must land on one layer")
  })
})

// ── P1-7 服务端 payload：ops 正确但 predictions 不同（真实确认的失败形态）──────

describe("P1-7 端到端：ops 正确但 predictions 不同 ⇒ 预检或提交拒绝（服务端 payload 成功）", () => {
  function predBase(): GamePlanV1 {
    return {
      version: "GamePlanV1",
      planId: "aaaaaaaaaaaa",
      parentPlanId: null,
      createdAt: "2026-11-01T00:00:00.000Z",
      author: "test",
      context: { deckCode: "ABC", opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.4, keyThreats: [] },
      opening: { chooseActive: [{ characterDefId: 1104, reason: "base" }], mulligan: [], reroll: [] },
      phases: [],
      rules: [
        { priority: 5, when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r5" },
        { priority: 20, then: { action_case: "declareEnd" }, reason: "r20" },
      ],
      fallback: { policy: "conservative" },
    }
  }

  it("装配受测 payload（ops+predictions）→ 审计绑定 → useCandidateOps 放行；错误 predictions 预检拒绝；无 predictions 的合并被提交闸拒绝", () => {
    const base = predBase()
    // 审计侧要求 base 的声明 planId = 内容寻址 id（另一个机械闸）；先按内容重寻址。
    base.planId = computePlanId(base)
    const testedPredictions = { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] }
    const candidate: GamePlanV1 = {
      ...structuredClone(base),
      opening: { chooseActive: [{ characterDefId: 1306, reason: "cand" }], mulligan: [], reroll: [] },
      rules: [
        { priority: 5, when: [{ field: "dice.pyro+omni", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "r5" },
        { priority: 20, then: { action_case: "declareEnd" }, reason: "r20" },
      ],
      predictions: testedPredictions,
    }
    candidate.planId = "placeholder"
    // 内容寻址的候选身份（predictions 参与 planId）
    const candidatePlanId = computePlanId(candidate)
    candidate.planId = candidatePlanId
    candidate.parentPlanId = base.planId
    const expressibility = compositeExpressibilityOf(base, candidate)
    expect(expressibility.ok).toBe(true)
    const parsed = parsePlanPatchCommand({
      ops: expressibility.ops,
      ...(expressibility.predictions !== undefined ? { predictions: expressibility.predictions } : {}),
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const payloadOps = parsed.cmd.ops
    const payloadPredictions = parsed.cmd.predictions
    const payloadSha = patchOpsSha256Of(payloadOps)
    // 服务端复现：apply → normalize → predictions 浅合并 → computePlanId
    const applied = applyPlanPatch(base, parsed.cmd)
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const merged = normalizePlanNumericFields(structuredClone(applied.plan))
    merged.predictions = { ...(base.predictions ?? {}), ...payloadPredictions } as GamePlanV1["predictions"]
    const mergedPlanId = computePlanId(merged)
    expect(mergedPlanId).toBe(candidatePlanId)
    // 审计绑定（含 payload 的 ops / opsSha / predictions）
    const auditCandidate: RouteAuditOpeningCandidate = {
      ...compositePackageCand(),
      planId: candidatePlanId,
      frozenPlan: {
        planId: candidatePlanId,
        sha256: "c".repeat(64),
        parentPlanId: base.planId,
        diffSummary: { opening: 2, rules: 2, predictions: 2 },
        ops: payloadOps,
        opsSha256: payloadSha,
        predictions: payloadPredictions,
        atomicExpressible: true,
      },
    }
    const checked = validateRouteAuditCommand(compositeRaw(), evidence({ groups: [{ ...groupOf("g"), openingCandidates: [auditCandidate] }], basePlanId: base.planId, basePlanIdComputed: computePlanId(base) }))
    expect(checked.ok).toBe(true)
    if (!checked.ok) return
    expect(checked.audit.candidatePlanBinding?.opsSha256).toBe(payloadSha)
    expect(checked.audit.candidatePlanBinding?.predictions).toEqual(payloadPredictions)
    const s = { audit: checked.audit, firstChangeDone: false }
    const atomic = {
      planId: candidatePlanId,
      candidatePlan: { sha256: "c".repeat(64), planId: candidatePlanId, parentPlanId: base.planId, diffSummary: { opening: 2, rules: 2, predictions: 2 } },
      useCandidateOps: true,
      candidateOpsSha256: payloadSha,
    }
    // 服务端 payload：ops 审计组 + prediction 由 payload 拥有 ⇒ 放行
    expect(routeAuditGate(s, routeAuditPatchAttemptOf(payloadOps, atomic)).ok).toBe(true)
    // 错误 predictions：预检拒绝（不再走到提交才失败）
    const wrongPredictions = { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.4, keyThreats: [] as string[] }
    const rejectedByPredictions = routeAuditGate(s, routeAuditPatchAttemptOf(payloadOps, atomic, wrongPredictions))
    expect(rejectedByPredictions.ok).toBe(false)
    expect(rejectedByPredictions.issues.join("\n")).toContain("drop predictions from this command (the audited payload")
    // 提交：正确 payload ⇒ 通过
    const commit = atomicSetCommitOf({ atomicSet: atomic, basePlanId: base.planId, mergedPlanId, ops: payloadOps })
    expect(commit.ok).toBe(true)
    // 真实失败形态：同一组 ops 但**没有** predictions 覆盖 ⇒ merged planId 不同 ⇒ 整组拒绝
    const withoutPredictions = applyPlanPatch(base, { ops: expressibility.ops })
    expect(withoutPredictions.ok).toBe(true)
    if (!withoutPredictions.ok) return
    const mergedNoPred = computePlanId(normalizePlanNumericFields(structuredClone(withoutPredictions.plan)))
    expect(mergedNoPred).not.toBe(candidatePlanId)
    const rejected = atomicSetCommitOf({ atomicSet: { ...atomic, useCandidateOps: undefined, candidateOpsSha256: undefined }, basePlanId: base.planId, mergedPlanId: mergedNoPred, ops: payloadOps })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.errors.join("\n")).toContain("the whole op group was rejected")
  })
})

// ── P1-7 复核 2：exact-package 锁（useCandidateOps 接受后只允许 bare final）────────

describe("P1-7 exact-package：useCandidateOps 接受后只允许 bare final", () => {
  const state = (over: Partial<RouteAuditRuntimeState> = {}): RouteAuditRuntimeState => ({ audit: null, firstChangeDone: true, exactPackageAccepted: true, ...over })
  const acceptedAudit = (): RouteAuditCommand => ({
    opening: { verdict: "revise", summary: "s", evidenceRefs: [] },
    resourceAxis: { verdict: "keep", summary: "s", evidenceRefs: [] },
    winCondition: { verdict: "keep", summary: "s", evidenceRefs: [] },
    branch: "composite_rewrite",
    branchEvidenceRefs: ["opening:g:chooseActive-package"],
    reason: "r",
    openingSections: ["chooseActive"],
    candidatePlanBinding: { ...PACKAGE_BINDING, diffSummary: { ...PACKAGE_BINDING.diffSummary } },
  })
  const s = (): RouteAuditRuntimeState => state({ audit: acceptedAudit() })

  it("patch / switch_route / 全量 draft-final 全部拒绝，文案指向 bare final + 新预注册", () => {
    for (const attempt of [
      { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }] },
      { kind: "switch_route", candidateIndex: 1, units: ["rules"] },
      { kind: "full_final", portfolio: false },
    ] as const) {
      const gate = routeAuditGate(s(), attempt)
      const text = gate.issues.join(String.fromCharCode(10))
      expect(gate.ok, attempt.kind).toBe(false)
      expect(text, attempt.kind).toContain("the next command must be a bare final")
      expect(text, attempt.kind).toContain("NEW pre-registration")
      expect(text, attempt.kind).toContain("nothing was changed")
    }
    expect(routeAuditGate(s(), { kind: "bare_final" }).ok).toBe(true)
  })

  it("exactPackageAccepted 缺省/ false ⇒ 旧的 composite 规则不变（首改后仍可局部 patch）", () => {
    const audit = acceptedAudit()
    const afterPatch = { audit, firstChangeDone: true }
    expect(routeAuditGate(afterPatch, { kind: "patch", ops: [{ op: "revise", ruleRef: "global:5" }] }).ok).toBe(true)
    expect(routeAuditGate(afterPatch, { kind: "bare_final" }).ok).toBe(true)
  })
})
