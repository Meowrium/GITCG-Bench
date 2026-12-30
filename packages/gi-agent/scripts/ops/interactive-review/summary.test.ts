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
 * 汇总生成器单测：头部身份登记、真实对手与自声明不一致、p0 起跑偏离、
 * 逐拍完备性（过滤前后）、global:23 矛盾、限制节、错误归属进限制。
 */

import { describe, expect, it } from "vitest"
import { renderSummaryMarkdown, summarizeSession, type SessionMeta } from "./summary.js"
import { upgradeLegacyRecord } from "./legacy.js"
import type { ReviewRecordV2, TickEvidenceV1 } from "./schema.js"
import { buildTickEvidence } from "./evidence.js"
import {
  CODE_VERSION,
  OPPONENT_HUMAN,
  REGISTRY,
  SIDE0_PLAN_ID,
  SIDE1_PLAN_ID,
  planIdentity,
  planJson,
  tickInput,
  traceEntry,
} from "./fixtures/builders.js"

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    session: "synthetic-session",
    game: "synthetic-game",
    plans: [planIdentity(0), planIdentity(1)],
    opponent: OPPONENT_HUMAN,
    p0MulliganDeviated: false,
    p0MulliganDeviatedSource: "trace-mulligan-matchesRequested",
    codeVersion: CODE_VERSION,
    ...overrides,
  }
}

const LEGACY_BASE = {
  session: "synthetic-session",
  game: "synthetic-game",
  round: 1,
  side: 1,
  humanAction: { case: "declareEnd" },
  treeAction: null,
  treeAvailability: "unavailable",
  expressibility: "underspecified",
  verdict: "unavailable",
  failureType: ["no_rule"],
  rationale: "synthetic",
  confidence: "medium",
  anchored: false,
  hindsight: false,
  evidence: ["mcp:p1"],
}

function legacyRecords(): ReviewRecordV2[] {
  return [
    upgradeLegacyRecord({ ...LEGACY_BASE, sigHash: null, traceSeq: null }),
    upgradeLegacyRecord({ ...LEGACY_BASE, sigHash: "9433c7efc86fdc83", traceSeq: null, verdict: "match" }),
    upgradeLegacyRecord({
      session: "synthetic-session",
      game: "synthetic-game",
      kind: "game_result",
      winner: 1,
      humanSide: 1,
      rounds: 6,
      note: "p0 侧驱动为离线计划 c806d796ef42 的影子命中（部分拍 FALLBACK）",
    }),
  ]
}

function ticks(): TickEvidenceV1[] {
  return [
    buildTickEvidence(tickInput({ tick: 1, traceEntry: traceEntry({ seq: 7, diceCount: 2, handCount: 3 }) as never })),
    buildTickEvidence(tickInput({ tick: 2, traceEntry: traceEntry({ seq: 8, diceCount: 1, handCount: 3 }) as never })),
    buildTickEvidence(tickInput({ tick: 3, traceEntry: traceEntry({ seq: 9, fallbackUsed: true, diceCount: 1 }) as never })),
  ]
}

describe("summarizeSession", () => {
  it("头部登记两侧计划身份（路径/planId/parentPlanId/armId/来源）", () => {
    const s = summarizeSession({ meta: meta(), records: [], ticks: [], registry: REGISTRY })
    expect(s.plans).toHaveLength(2)
    expect(s.plans[0]).toMatchObject({ side: 0, planId: SIDE0_PLAN_ID, parentPlanId: "3828fb6a6ec1", armId: SIDE1_PLAN_ID })
    expect(s.plans[0].path).toContain("plan.side0.json")
    expect(s.plans[0].source).toBe("mixed-batch-drift-t38/arm-c806d796ef42")
    expect(s.plans[1]).toMatchObject({ side: 1, planId: SIDE1_PLAN_ID, parentPlanId: "0aa225aa2e7c" })
    expect(s.plans[0].knownPlanIdsForSide).toEqual([SIDE0_PLAN_ID])
  })

  it("旧记录 sigHash/traceSeq 缺失按分母分别计数，不与新证据合并", () => {
    const s = summarizeSession({ meta: meta(), records: legacyRecords(), ticks: [], registry: REGISTRY })
    expect(s.evidence.records.decisionRecords).toBe(2)
    expect(s.evidence.records.legacy).toBe(2)
    expect(s.evidence.records.otherRows).toBe(1)
    expect(s.evidence.records.sigHashNull).toBe(1)
    expect(s.evidence.records.traceSeqNull).toBe(2)
    expect(s.evidence.records.tickLinked).toBe(0)
    expect(s.evidence.tickFiles).toBe(0)
    expect(s.limitations.join("\n")).toContain("没有逐拍证据文件")
  })

  it("逐拍证据完备性与过滤前后可恢复性分开计", () => {
    const s = summarizeSession({ meta: meta(), records: [], ticks: ticks(), registry: REGISTRY })
    expect(s.evidence.tickFiles).toBe(3)
    expect(s.evidence.completeTicks).toBe(3)
    expect(s.evidence.beforeFilter).toBe(3)
    expect(s.evidence.afterFilter).toBe(3)
    expect(s.evidence.validationErrors).toEqual([])
  })

  it("global:23 的 dice/hand 矛盾进限制节", () => {
    const s = summarizeSession({ meta: meta(), records: [], ticks: ticks(), planJson: planJson(), registry: REGISTRY })
    expect(s.constraints.checked).toBe(4)
    expect(s.constraints.failures).toHaveLength(1)
    expect(s.constraints.failures[0]).toMatchObject({ tick: 2, ruleKey: "global:23", field: "dice.total", actual: 1 })
    expect(s.limitations.join("\n")).toContain("自声明约束矛盾")
  })

  it("真实对手与计划自声明不一致进限制", () => {
    const s = summarizeSession({ meta: meta(), records: [], ticks: [], registry: REGISTRY })
    expect(s.opponent?.matchesDeclared).toBe(false)
    expect(s.limitations.join("\n")).toContain("计划自声明对手 = mirror")
    expect(s.limitations.join("\n")).toContain("针对性规则的前提不成立")
  })

  it("p0 起手偏离不可判时明确写 null，不写成未偏离", () => {
    const s = summarizeSession({
      meta: meta({ p0MulliganDeviated: null, p0MulliganDeviatedSource: "legacy-not-recorded" }),
      records: [],
      ticks: [],
      registry: REGISTRY,
    })
    expect(s.p0MulliganDeviated).toMatchObject({ value: null, retrievable: false })
    expect(s.limitations.join("\n")).toContain("p0 起手偏离不可判")
  })

  it("把臂名说成 p0 计划的备注被识别为身份错误", () => {
    const s = summarizeSession({ meta: meta(), records: legacyRecords(), ticks: [], registry: REGISTRY })
    expect(s.identity.ok).toBe(false)
    const hit = s.identity.findings.find((f) => f.source === "record")
    expect(hit?.findings[0].code).toBe("identity-side-claimed-other-plan")
    expect(s.limitations.join("\n")).toContain("身份错误")
    expect(s.limitations.join("\n")).toContain(SIDE1_PLAN_ID)
  })

  it("汇总带能力分类/证据等级/第二复核/历史映射与有效视图（P2-7）", () => {
    const records = [
      upgradeLegacyRecord({
        ...LEGACY_BASE,
        verdict: "human_better",
        expressibility: "not_expressible",
        failureType: ["rule_not_using_available_field"],
        evidence: ["shadow threat: {maxDamage: 8}"],
      }),
      {
        session: "synthetic-session",
        game: "synthetic-game",
        kind: "correction",
        target: { record: "decision", ref: "#1" },
        field: "verdict",
        prior: "human_better",
        corrected: "uncertain：未证明严格更优",
        reason: "synthetic",
      } as never,
    ]
    const s = summarizeSession({ meta: meta(), records, ticks: [], registry: REGISTRY })
    // 原文分布不动，有效视图单独列
    expect(s.distribution.verdict).toEqual({ human_better: 1 })
    expect(s.annotation.effectiveVerdict).toEqual({ uncertain: 1 })
    expect(s.annotation.capabilityClass).toEqual({ "language-unsupported": 1 })
    expect(s.annotation.evidenceGrade).toEqual({ "transcript-consistent-not-recomputable": 1 })
    expect(s.annotation.failureTypeCanonical).toEqual({ no_rule: 1 })
    expect(s.annotation.failureTypeAliased).toEqual([{ from: "rule_not_using_available_field", to: "no_rule" }])
    expect(s.annotation.secondReview).toEqual({ required: 0, recorded: 0, missing: [], qualified: [] })
    expect(s.annotation.corrections[0].field).toBe("verdict")
    expect(s.annotation.liveNumberRecordsWithoutTick[0].claims).toContain("maxDamage: 8")
    expect(s.annotation.capabilityInventory).toContain("kills-damage-min")
    const md = renderSummaryMarkdown(s)
    expect(md).toContain("### 标注口径（P2-7）")
    expect(md).toContain("审查清单（P0-6")
    expect(md).toContain("第二复核")
    expect(md).toContain("已追加 correction")
  })

  it("failureType 统计按赋值次数（可重叠），24 不是枚举大小", () => {
    const records = [
      upgradeLegacyRecord({ ...LEGACY_BASE, failureType: ["wrong_priority", "defense"] }),
      upgradeLegacyRecord({ ...LEGACY_BASE, failureType: ["defense"] }),
      upgradeLegacyRecord({ ...LEGACY_BASE, failureType: [] }),
    ]
    const s = summarizeSession({ meta: meta(), records, ticks: [], registry: REGISTRY })
    expect(s.distribution.failureTypeAssignments).toBe(3)
    expect(s.distribution.failureType).toEqual({ defense: 2, wrong_priority: 1 })
  })
})

describe("renderSummaryMarkdown", () => {
  it("渲染头部表格与限制节（可直接交给 P0-2/P1-8 的文档任务）", () => {
    const s = summarizeSession({ meta: meta(), records: legacyRecords(), ticks: ticks(), planJson: planJson(), registry: REGISTRY })
    const md = renderSummaryMarkdown(s)
    expect(md).toContain("### 计划身份与来源")
    expect(md).toContain(SIDE0_PLAN_ID)
    expect(md).toContain(SIDE1_PLAN_ID)
    expect(md).toContain("3828fb6a6ec1")
    expect(md).toContain("mixed-batch-drift-t38/arm-c806d796ef42")
    expect(md).toContain("真实对手：human")
    expect(md).toContain("p0 起手偏离：false")
    expect(md).toContain("### 逐拍证据完备性")
    expect(md).toContain("过滤前可恢复 3/3")
    expect(md).toContain("### 限制")
    expect(md).toContain("自声明约束矛盾")
  })
})
