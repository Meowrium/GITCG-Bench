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
 * 旧记录升级单测（P2-8：旧记录无法补齐的字段写 null 并注明原因，禁止倒填）。
 */

import { describe, expect, it } from "vitest"
import {
  findRecordIdentityConfusions,
  isModernRecord,
  parseJsonl,
  sideOf,
  upgradeLegacyRecord,
  validateReviewRecord,
} from "./legacy.js"
import type { ReviewRecordV2 } from "./schema.js"
import { REGISTRY, SIDE0_PLAN_ID, SIDE1_PLAN_ID } from "./fixtures/builders.js"

const LEGACY_LINE = {
  session: "live-3921-20261116",
  game: "live-20261116-a",
  round: 1,
  side: 1,
  sigHash: null,
  traceSeq: null,
  humanAction: { case: "playCard", cardDefId: 332013 },
  treeAction: null,
  treeAvailability: "unavailable",
  expressibility: "underspecified",
  verdict: "unavailable",
  failureType: ["tempo"],
  rationale: "synthetic legacy record",
  confidence: "medium",
  anchored: false,
  hindsight: false,
  evidence: ["mcp:p1 dice 8->3"],
}

const LEGACY_WITH_SIG = {
  ...LEGACY_LINE,
  sigHash: "9433c7efc86fdc83",
  treeAvailability: "live_shadow",
  p0_mulligan_deviated: true,
}

const GAME_RESULT = {
  session: "live-3921-20261116",
  game: "live-20261116-a",
  kind: "game_result",
  winner: 1,
  humanSide: 1,
  rounds: 6,
  finalHp: { 0: [0, 0, 0], 1: [4, 3, 6] },
  note: "用户(p1)获胜；p0 侧驱动为离线计划 c806d796ef42 的影子命中（部分拍 FALLBACK）",
}

describe("parseJsonl", () => {
  it("坏行单独收，不中断整份文件", () => {
    const r = parseJsonl(`{"a":1}\nnot json\n{"b":2}\n\n`)
    expect(r.records).toEqual([{ a: 1 }, { b: 2 }])
    expect(r.badLines).toHaveLength(1)
    expect(r.badLines[0].line).toBe(2)
  })
})

describe("upgradeLegacyRecord", () => {
  it("只加 null + 原因，不改已有取值", () => {
    const r = upgradeLegacyRecord(LEGACY_WITH_SIG)
    expect(r.sigHash).toBe("9433c7efc86fdc83")
    expect(r.p0_mulligan_deviated).toBe(true)
    expect(r.failureType).toEqual(["tempo"])
    expect(r.traceSeq).toBeNull()
    expect(r.tick).toBeNull()
    expect(r.plan).toBeNull()
    expect(r.opponent).toBeNull()
    const fields = (r.nullReasons ?? []).map((n) => n.field)
    expect(fields).toEqual(expect.arrayContaining(["traceSeq", "tick", "tickEvidencePath", "plan", "opponent"]))
    // 已有 sigHash 的记录不得被补一条 sigHash 缺口
    expect(fields).not.toContain("sigHash")
    expect(isModernRecord(r as unknown as Record<string, unknown>)).toBe(false)
  })

  it("sigHash 为 null 时补缺口原因，且**不从任何来源倒填**", () => {
    const r = upgradeLegacyRecord(LEGACY_LINE)
    expect(r.sigHash).toBeNull()
    const reason = (r.nullReasons ?? []).find((n) => n.field === "sigHash")
    expect(reason?.reason).toContain("不可按回合数倒填")
  })

  it("缺 p0_mulligan_deviated 时标 null 而不复制其他记录的值", () => {
    const r = upgradeLegacyRecord(LEGACY_LINE)
    expect(r.p0_mulligan_deviated).toBeNull()
    expect((r.nullReasons ?? []).some((n) => n.field === "p0_mulligan_deviated")).toBe(true)
  })

  it("已是 v2 的记录原样返回（幂等）", () => {
    const v2 = { ...LEGACY_WITH_SIG, recordVersion: 2, tick: 3, nullReasons: [] }
    expect(upgradeLegacyRecord(v2)).toBe(v2)
  })

  it("升级后的旧记录仍通过记录校验（null 都有原因）", () => {
    const r = upgradeLegacyRecord(LEGACY_LINE)
    expect(validateReviewRecord(r).filter((f) => f.severity === "error")).toEqual([])
  })
})

describe("sideOf", () => {
  it("决策记录用 side，game_result 用 humanSide", () => {
    expect(sideOf(LEGACY_LINE)).toBe(1)
    expect(sideOf(GAME_RESULT)).toBe(1)
    expect(sideOf({ session: "s" })).toBeNull()
  })
})

describe("findRecordIdentityConfusions", () => {
  it("game_result 把臂名 c806d796ef42 说成 p0 的计划时报错", () => {
    const records: ReviewRecordV2[] = [upgradeLegacyRecord(GAME_RESULT)]
    const hits = findRecordIdentityConfusions(records, REGISTRY)
    expect(hits).toHaveLength(1)
    expect(hits[0].side).toBe(1)
    expect(hits[0].findings[0].code).toBe("identity-side-claimed-other-plan")
  })

  it("p0 记录声称自己的 planId 是 2e9c81967922 不报错", () => {
    const records: ReviewRecordV2[] = [
      upgradeLegacyRecord({ ...LEGACY_LINE, side: 0, evidence: [`plan.side0.json (planId ${SIDE0_PLAN_ID})`] }),
    ]
    expect(findRecordIdentityConfusions(records, REGISTRY)).toEqual([])
  })

  it("p1 记录提到 c806d796ef42 不算错误归属", () => {
    const records: ReviewRecordV2[] = [
      upgradeLegacyRecord({ ...LEGACY_LINE, side: 1, evidence: [`tree from ${SIDE1_PLAN_ID}`] }),
    ]
    expect(findRecordIdentityConfusions(records, REGISTRY)).toEqual([])
  })
})
