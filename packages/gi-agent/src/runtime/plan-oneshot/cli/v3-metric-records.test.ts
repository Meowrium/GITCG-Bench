// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-metric-records 的正反例：外传逐局记录必须与**本轮重算**逐行等价。
 *
 * 关键回归（旧口径的两个缺陷）：
 * 1. **同一局的不同指标不是重复**：一局 × 两指标 × 两 layer ⇒ 4 行全部通过（旧
 *    `auditV3MetricBinding` 会在第 2 行就报 duplicate）；
 * 2. **数值与 plan 身份篡改必须被抓**：旧口径只审身份、不比内容。
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { PlanMetricGameRecord } from "../metric-report.js"
import {
  compareV3MetricRecords,
  readSuppliedMetricRecords,
  v3MetricIdsFlagProblems,
  MAX_RECORD_DIFFS_REPORTED,
} from "./v3-metric-records.js"

// ── 夹具：一行一指标（同一局会出现多行）──────────────────────────────────

function makeRecord(overrides: Partial<PlanMetricGameRecord> = {}): PlanMetricGameRecord {
  return {
    planId: "generalplan01",
    planSha256: "a".repeat(64),
    planVersion: "GamePlanV2",
    layer: "general",
    model: "fixture-model",
    deckCode: "OWN_DECK",
    opponentPlanId: "opponent0001",
    opponentGeneration: "r3",
    gameVersion: "v6.6.0",
    side: 0,
    planSide: 0,
    rawSeed: 1001,
    seedCluster: "c1",
    deriveVersion: 1,
    seedPoolTag: "evidence",
    runDir: "output/run-e3",
    gameDir: "game-01",
    id: "rec-1001-metricA",
    metricId: "metricA",
    expressionId: "expr-metricA",
    view: "decision-side",
    perspective: "player",
    transferable: true,
    status: "measured",
    value: 0.5,
    outcome: 1,
    rounds: 6,
    ...overrides,
  }
}

const cleanup: string[] = []
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

// ── 正例 ──────────────────────────────────────────────────────────────────

describe("compareV3MetricRecords 正例", () => {
  it("逐行等价即通过（记录顺序与对象键顺序都不影响）", () => {
    const a = makeRecord()
    const b = makeRecord({ id: "rec-1001-metricB", metricId: "metricB", expressionId: "expr-metricB", value: 0.75 })
    const recomputed = [a, b]
    // 顺序颠倒 + 键序不同（用展开重排）——判据必须无关
    const reordered = [{ ...b }, { ...a }]
    const shuffledKeys = reordered.map((row) => Object.fromEntries(Object.entries(row).reverse()))
    const result = compareV3MetricRecords({ supplied: shuffledKeys, recomputed })
    expect(result.ok).toBe(true)
    expect(result.matched).toBe(2)
    expect(result.diffs).toEqual([])
    expect(result.suppliedCount).toBe(2)
    expect(result.recomputedCount).toBe(2)
  })

  it("回归：同一局的不同指标/layer 不是重复（旧口径会误报 duplicate）", () => {
    // 同一 (runDir, gameDir, seed, planSide)，4 个不同的指标槽位
    const rows = [
      makeRecord({ metricId: "metricA", expressionId: "expr-metricA", layer: "general" }),
      makeRecord({ metricId: "metricB", expressionId: "expr-metricB", layer: "general" }),
      makeRecord({ metricId: "metricA", expressionId: "expr-metricA", layer: "single:hongniu" }),
      makeRecord({ metricId: "metricC", expressionId: "expr-metricC", layer: "single:hongniu" }),
    ]
    const result = compareV3MetricRecords({ supplied: rows.map((row) => ({ ...row })), recomputed: rows })
    expect(result.ok).toBe(true)
    expect(result.matched).toBe(4)
  })

  it("runDir 的分隔符与尾斜杠是表示差异，不算篡改", () => {
    const recomputed = [makeRecord({ runDir: "output/run-e3" })]
    const supplied = [{ ...makeRecord({ runDir: "output\\run-e3\\" }) }]
    expect(compareV3MetricRecords({ supplied, recomputed }).ok).toBe(true)
  })
})

// ── 反例 ──────────────────────────────────────────────────────────────────

describe("compareV3MetricRecords 反例", () => {
  const recomputed = [
    makeRecord({ metricId: "metricA", expressionId: "expr-metricA" }),
    makeRecord({ metricId: "metricB", expressionId: "expr-metricB", value: 0.75 }),
  ]

  it("缺行：外传记录少了重算里的一行 ⇒ 拒", () => {
    const result = compareV3MetricRecords({ supplied: [{ ...recomputed[0]! }], recomputed })
    expect(result.ok).toBe(false)
    expect(result.diffs.join("\n")).toMatch(/缺行/)
    expect(result.matched).toBe(1)
  })

  it("注入行：外传记录多出一行 ⇒ 拒", () => {
    const injected = makeRecord({ id: "rec-injected", metricId: "metricZ", expressionId: "expr-metricZ" })
    const result = compareV3MetricRecords({ supplied: [...recomputed.map((row) => ({ ...row })), { ...injected }], recomputed })
    expect(result.ok).toBe(false)
    expect(result.diffs.join("\n")).toMatch(/注入行/)
  })

  it("重复注入：同一行复制两份（重数不守恒）⇒ 拒", () => {
    const result = compareV3MetricRecords({
      supplied: [{ ...recomputed[0]! }, { ...recomputed[0]! }, { ...recomputed[1]! }],
      recomputed,
    })
    expect(result.ok).toBe(false)
    expect(result.diffs.join("\n")).toMatch(/注入行/)
  })

  it("数值篡改：value 被改 ⇒ 拒，并点名字段", () => {
    const tampered = recomputed.map((row) => ({ ...row }))
    tampered[1] = { ...tampered[1]!, value: 0.9 }
    const result = compareV3MetricRecords({ supplied: tampered, recomputed })
    expect(result.ok).toBe(false)
    const text = result.diffs.join("\n")
    expect(text).toMatch(/读数被篡改/)
    expect(text).toMatch(/value: 期望 0\.75，实为 0\.9/)
  })

  it("plan 身份篡改：planId 被改 ⇒ 拒，并点名字段", () => {
    const tampered = recomputed.map((row) => ({ ...row, planId: "otherplan002" }))
    const result = compareV3MetricRecords({ supplied: tampered, recomputed })
    expect(result.ok).toBe(false)
    const text = result.diffs.join("\n")
    expect(text).toMatch(/读数被篡改/)
    expect(text).toMatch(/planId: 期望 "generalplan01"，实为 "otherplan002"/)
  })

  it("planSha256 / planVersion 篡改 ⇒ 拒", () => {
    const tampered = [{ ...recomputed[0]!, planSha256: null }, { ...recomputed[1]!, planVersion: "GamePlanV1" as const }]
    const result = compareV3MetricRecords({ supplied: tampered, recomputed })
    expect(result.ok).toBe(false)
    const text = result.diffs.join("\n")
    expect(text).toMatch(/planSha256/)
    expect(text).toMatch(/planVersion/)
  })

  it("换座（planSide）导致身份漂移 ⇒ 拒（既报缺行也报注入）", () => {
    const moved = recomputed.map((row) => ({ ...row }))
    moved[0] = { ...moved[0]!, planSide: 1 as const }
    const result = compareV3MetricRecords({ supplied: moved, recomputed })
    expect(result.ok).toBe(false)
    const text = result.diffs.join("\n")
    expect(text).toMatch(/缺行|注入行/)
    expect(text).toMatch(/planSide=1/)
  })

  it("差异条数按上限截断（不刷屏）", () => {
    const many = Array.from({ length: MAX_RECORD_DIFFS_REPORTED + 5 }, (_, index) =>
      makeRecord({ id: `rec-${index}`, metricId: `metric-${index}`, expressionId: `expr-${index}` }))
    const result = compareV3MetricRecords({ supplied: [], recomputed: many })
    expect(result.ok).toBe(false)
    expect(result.diffs.length).toBe(MAX_RECORD_DIFFS_REPORTED + 1)
    expect(result.diffs.at(-1)).toMatch(/more diffs/)
  })

  it("maxDiffs 非法 ⇒ 抛错（不静默截断成 0）", () => {
    expect(() => compareV3MetricRecords({ supplied: [], recomputed: [], maxDiffs: 0 })).toThrow(/maxDiffs/)
  })
})

// ── 读文件 ────────────────────────────────────────────────────────────────

describe("readSuppliedMetricRecords", () => {
  it("取 records[]；缺数组 / 非法 JSON / 文件不存在 ⇒ records=null + 可读 error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "v3-records-"))
    cleanup.push(dir)
    const ok = join(dir, "records.json")
    await writeFile(ok, JSON.stringify({ schema: "plan-metric-records/1", records: [makeRecord()] }), "utf-8")
    const loaded = await readSuppliedMetricRecords(ok)
    expect(loaded.error).toBeNull()
    expect(loaded.records).toHaveLength(1)

    const noArray = join(dir, "no-array.json")
    await writeFile(noArray, JSON.stringify({ schema: "plan-metric-records/1" }), "utf-8")
    expect((await readSuppliedMetricRecords(noArray)).records).toBeNull()

    const broken = join(dir, "broken.json")
    await writeFile(broken, "{not json", "utf-8")
    const brokenResult = await readSuppliedMetricRecords(broken)
    expect(brokenResult.records).toBeNull()
    expect(brokenResult.error).toMatch(/不是合法 JSON/)

    const missing = await readSuppliedMetricRecords(join(dir, "nope.json"))
    expect(missing.records).toBeNull()
    expect(missing.error).toMatch(/读取 --metric-records 失败/)
  })
})

// ── flags：V3 reflect 必填 metricIds（与 rewrite 对齐）──────────────────────

describe("v3MetricIdsFlagProblems", () => {
  it("给了非空子集 ⇒ 无问题", () => {
    expect(v3MetricIdsFlagProblems({ metricIds: ["hp_adv_r1"] })).toEqual([])
    expect(v3MetricIdsFlagProblems({ metricIds: ["hp_adv_r1", "intent_cover_r1"] })).toEqual([])
  })

  it("未给 / 空数组 ⇒ 报必填（与 plan:rewrite 同口径）", () => {
    for (const metricIds of [undefined, []]) {
      const problems = v3MetricIdsFlagProblems({ metricIds })
      expect(problems).toHaveLength(1)
      expect(problems[0]).toMatch(/--metric-ids/)
      expect(problems[0]).toMatch(/plan:rewrite/)
    }
  })
})
