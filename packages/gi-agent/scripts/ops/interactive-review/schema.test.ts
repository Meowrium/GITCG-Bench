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
 * 记录契约单测：枚举封闭、必备键、null 必须带原因、v2/旧格式区分。
 */

import { describe, expect, it } from "vitest"
import {
  CONFIDENCE,
  EXPRESSIBILITY,
  FAILURE_TYPES,
  REVIEW_RECORD_VERSION,
  TICK_EVIDENCE_SCHEMA,
  TREE_AVAILABILITY,
  VERDICTS,
  hasNullReason,
  type ReviewRecordV2,
} from "./schema.js"
import { validateReviewRecord } from "./legacy.js"

function validRecord(overrides: Record<string, unknown> = {}): ReviewRecordV2 {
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
    expressibility: "expressible_hit",
    verdict: "match",
    failureType: [],
    rationale: "synthetic",
    confidence: "high",
    anchored: false,
    hindsight: false,
    evidence: ["plan.side0.json#rules[priority=23]"],
    nullReasons: [],
    ...overrides,
  } as ReviewRecordV2
}

describe("schema 枚举", () => {
  it("verdict / confidence / expressibility / treeAvailability 的字面集固定", () => {
    expect([...VERDICTS]).toEqual([
      "match", "equivalent", "human_better", "tree_better", "uncertain", "unavailable",
    ])
    expect([...CONFIDENCE]).toEqual(["high", "medium", "low"])
    expect(EXPRESSIBILITY.length).toBe(4)
    expect(TREE_AVAILABILITY).toContain("live_shadow")
    expect(TREE_AVAILABILITY).toContain("static_rule_read")
  })

  it("failureType 是 12 值可重叠集合，不是 24 个独立标签", () => {
    expect(FAILURE_TYPES.length).toBe(12)
    expect(new Set(FAILURE_TYPES).size).toBe(12)
    // 24 是跨记录的"标签赋值"总数口径（P2-7），不是枚举大小
    expect(FAILURE_TYPES.length).not.toBe(24)
  })

  it("tick evidence schema 标识带版本", () => {
    expect(TICK_EVIDENCE_SCHEMA).toBe("interactive-review/tick-evidence@1")
  })
})

describe("validateReviewRecord", () => {
  it("接受完整 v2 记录", () => {
    expect(validateReviewRecord(validRecord())).toEqual([])
  })

  it("拒绝未知 verdict / confidence / failureType", () => {
    const codes = (r: ReviewRecordV2) => validateReviewRecord(r).map((f) => `${f.code}:${f.field}`)
    expect(codes(validRecord({ verdict: "great" }))).toContain("unknown-enum:verdict")
    expect(codes(validRecord({ confidence: "certain" }))).toContain("unknown-enum:confidence")
    expect(codes(validRecord({ failureType: ["made_up"] }))).toContain("unknown-enum:failureType")
  })

  it("failureType 必须是数组（空数组合法）", () => {
    const findings = validateReviewRecord(validRecord({ failureType: undefined }))
    expect(findings.map((f) => f.field)).toContain("failureType")
  })

  it("sigHash 为 null 时必须写 nullReasons，否则报 null-without-reason", () => {
    const bad = validRecord({ sigHash: null })
    expect(validateReviewRecord(bad).map((f) => `${f.code}:${f.field}`)).toContain("null-without-reason:sigHash")
    const good = validRecord({
      sigHash: null,
      nullReasons: [{ field: "sigHash", reason: "旧记录：没有逐拍 trace" }],
    })
    expect(validateReviewRecord(good)).toEqual([])
    expect(hasNullReason(good as never, "sigHash")).toBe(true)
  })

  it("v2 记录缺 tick 只记 warning（不伪造拍序）", () => {
    const findings = validateReviewRecord(validRecord({ tick: null }))
    expect(findings.some((f) => f.code === "modern-record-no-tick" && f.severity === "warning")).toBe(true)
  })

  it("会话级行（game_result）允许没有 side", () => {
    const row = { session: "s", game: "g", kind: "game_result", winner: 1 } as unknown as ReviewRecordV2
    expect(validateReviewRecord(row)).toEqual([])
    expect(validateReviewRecord(row, { requireSide: true }).map((f) => f.field)).toContain("side")
  })
})
