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
 * aggregate-generations 离线单测（2026-09-15 sequence 列增量）：合成两/三代 run 目录骨架
 * （各一份 summary.json + 含/不含 sequence 字段的 harness.json），断言
 * ① trend.json 每代行的 issueHistogram.sequence / counters.sequence / counters.sequenceFixed；
 * ② 旧产物缺字段按 0 计 + missingSequenceFields legacy 标注；
 * ③ trend.md 的 sequence/sequenceFixed 列渲染、口径行与 legacy 断层行；
 * ④ writeTrend 落盘产物（trend.json + trend.md）与表格列数自洽。
 *
 * 注：本文件顶部 import 即验证脚本被 import 时不执行 CLI main（否则无 argv 会直接抛
 * Usage 错误，测试收集期即失败）。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildRow, buildTrend, trendMarkdown, writeTrend, type TrendJson } from "./aggregate-generations.js"

const roots: string[] = []

function makeRun(root: string, name: string, opts: { harness: Record<string, unknown> | null; summary?: Record<string, unknown> }): string {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, "summary.json"),
    JSON.stringify(
      {
        games: 20,
        wins: 11,
        losses: 9,
        draws: 0,
        winRate: 0.55,
        avgRounds: 7.5,
        avgCoverage: 0.8,
        fallbackRate: 0.1,
        perRuleThenMiss: { "global:1": 3 },
        perRuleThenMissAvailability: { "global:1": 1 },
        perRuleThenMissPreviewFiltered: {},
        ...(opts.summary ?? {}),
      },
      null,
      2,
    ),
    "utf-8",
  )
  if (opts.harness !== null) writeFileSync(join(dir, "harness.json"), JSON.stringify(opts.harness, null, 2), "utf-8")
  return dir
}

/** P0-4 新 schema、且带 2026-09-15 sequence + 第六轮（items ②/④）零链/零确认落盘增量的 harness sidecar */
const HARNESS_WITH_SEQUENCE = {
  issueHistogram: { deadRule: 0, format: 1, closedSet: 0, lint: 5, cardFace: 2, repetition: 3, sequence: 4, patchRejected: 0 },
  counters: { lintFindings: 5, droppedAttempts: 1, totalAttempts: 3, cardFaceFixed: 1, repetition: 3, repetitionFixed: 1, sequence: 4, sequenceFixed: 2, zeroChainPlans: 2 },
  landedOpsWithoutFinal: 3,
}

/** 2026-09-15 第五轮（sequence 探针已落地、第六轮两键未落地）产物：缺 zeroChainPlans / landedOpsWithoutFinal */
const HARNESS_SEQUENCE_ONLY = {
  issueHistogram: { deadRule: 0, format: 0, closedSet: 0, lint: 4, cardFace: 0, repetition: 1, sequence: 2, patchRejected: 0 },
  counters: { lintFindings: 4, droppedAttempts: 0, totalAttempts: 2, cardFaceFixed: 0, repetition: 1, repetitionFixed: 0, sequence: 2, sequenceFixed: 1 },
}

/** 2026-09-11..09-14 产物：p04 schema 但无 sequence 字段（第六轮两键同样没有） */
const HARNESS_LEGACY_SEQUENCE = {
  issueHistogram: { deadRule: 0, format: 0, closedSet: 0, lint: 2, cardFace: 1, repetition: 1, patchRejected: 0 },
  counters: { lintFindings: 2, droppedAttempts: 0, totalAttempts: 2, cardFaceFixed: 0, repetition: 1, repetitionFixed: 0 },
}

/** 2026-09-15 前的代（p04 schema、无 sequence）→ missing 清单 = sequence vintage 2 键 + 第六轮 vintage 2 键 */
const MISSING_ALL_20260915 = ["issueHistogram.sequence", "counters.sequenceFixed", "counters.zeroChainPlans", "landedOpsWithoutFinal"]
/** 第五轮产物 → 只缺第六轮 vintage 2 键 */
const MISSING_ROUND6_ONLY = ["counters.zeroChainPlans", "landedOpsWithoutFinal"]
/** 只有 counters.sequence（无 sequenceFixed、无第六轮两键） */
const MISSING_PARTIAL = ["counters.sequenceFixed", "counters.zeroChainPlans", "landedOpsWithoutFinal"]

let root: string
let warnSpy: ReturnType<typeof vi.spyOn>

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "aggregate-generations-"))
  roots.push(root)
  // buildRow 对 legacy 产物按设计打 console.warn；测试期静音（断言看标注而非日志）
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
})

afterAll(() => {
  warnSpy.mockRestore()
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

describe("buildRow：sequence / 第六轮计数扩展取数与 legacy 标注", () => {
  it("sequence + 第六轮两键齐全的代：直读各列，无缺失标注", () => {
    const dir = makeRun(root, "gen-new", { harness: HARNESS_WITH_SEQUENCE })
    const row = buildRow(dir)
    expect(row.harnessSchema).toBe("p04")
    expect(row.issueHistogram.sequence).toBe(4)
    expect(row.counters.sequence).toBe(4)
    expect(row.counters.sequenceFixed).toBe(2)
    expect(row.missingSequenceFields).toEqual([])
    // 第六轮 items ②/④：zeroChainPlans（counters 内）+ landedOpsWithoutFinal（顶层）
    expect(row.counters.zeroChainPlans).toBe(2)
    expect(row.landedOpsWithoutFinal).toBe(3)
    // 与 repetition 同口径的既有列不受影响
    expect(row.issueHistogram.repetition).toBe(3)
    expect(row.counters.repetitionFixed).toBe(1)
  })

  it("2026-09-15 前的代：sequence 与第六轮两键全缺 → 逐列按 0 计并列出 4 个 missing（不读作'该代无此类问题/无零链产物'）", () => {
    const dir = makeRun(root, "gen-legacy-seq", { harness: HARNESS_LEGACY_SEQUENCE })
    const row = buildRow(dir)
    expect(row.harnessSchema).toBe("p04")
    expect(row.issueHistogram.sequence).toBe(0)
    expect(row.counters.sequence).toBe(0)
    expect(row.counters.sequenceFixed).toBe(0)
    expect(row.counters.zeroChainPlans).toBe(0)
    expect(row.landedOpsWithoutFinal).toBe(0)
    expect(row.missingSequenceFields).toEqual(MISSING_ALL_20260915)
  })

  it("第五轮产物（sequence 齐全、第六轮两键未落地）：只标第六轮 vintage 两键，sequence 列不标", () => {
    const dir = makeRun(root, "gen-round5", { harness: HARNESS_SEQUENCE_ONLY })
    const row = buildRow(dir)
    expect(row.issueHistogram.sequence).toBe(2)
    expect(row.counters.sequenceFixed).toBe(1)
    expect(row.counters.zeroChainPlans).toBe(0)
    expect(row.landedOpsWithoutFinal).toBe(0)
    expect(row.missingSequenceFields).toEqual(MISSING_ROUND6_ONLY)
  })

  it("无 harness sidecar 的代：schema=none，各增量列按 0 + 四项缺失标注", () => {
    const dir = makeRun(root, "gen-none", { harness: null })
    const row = buildRow(dir)
    expect(row.harnessSchema).toBe("none")
    expect(row.issueHistogram.sequence).toBe(0)
    expect(row.counters.sequenceFixed).toBe(0)
    expect(row.counters.zeroChainPlans).toBe(0)
    expect(row.landedOpsWithoutFinal).toBe(0)
    expect(row.missingSequenceFields).toEqual(MISSING_ALL_20260915)
  })

  it("issueHistogram.sequence 缺失但 counters.sequence 存在：以 counters 为等价源取数", () => {
    const dir = makeRun(root, "gen-counter-only", {
      harness: {
        issueHistogram: { lint: 1, repetition: 0 },
        counters: { lintFindings: 1, sequence: 5 },
      },
    })
    const row = buildRow(dir)
    expect(row.issueHistogram.sequence).toBe(5)
    expect(row.counters.sequence).toBe(5)
    expect(row.missingSequenceFields).toEqual(MISSING_PARTIAL)
  })
})

describe("trend.md：列渲染 + 口径行 + legacy 断层标注", () => {
  it("含 sequence/zeroChainPlans/landedOpsWithoutFinal 列与口径行；legacy 代在 harness 列标注", () => {
    const newDir = makeRun(root, "md-new", { harness: HARNESS_WITH_SEQUENCE })
    const legacyDir = makeRun(root, "md-legacy", { harness: HARNESS_LEGACY_SEQUENCE })
    const md = trendMarkdown(buildTrend([newDir, legacyDir]))

    expect(md).toContain("sequence/sequenceFixed = fields-lint 第 6 类")
    expect(md).toContain("2026-09-15 前的 run 无此字段按 0（legacy 断层，不读作\"该代无此类问题\"）")
    expect(md).toContain("legacy sequence 口径断层")
    expect(md).toContain("md-legacy 缺 issueHistogram.sequence + counters.sequenceFixed")
    expect(md).toContain("（legacy sequence）")
    // 第六轮列的口径行 + 断层行 + 语义分工行
    expect(md).toContain("zeroChainPlans = **定稿产物中旗标链数为 0 的树计数**")
    expect(md).toContain("landedOpsWithoutFinal = **「落盘但未定稿」的已合并 patch op 总数**")
    expect(md).toContain("⚠️ legacy 计数扩展口径断层（本轮 = 2026-09-15 第六轮 items ②/④）")
    expect(md).toContain("md-legacy 缺 counters.zeroChainPlans + landedOpsWithoutFinal")
    expect(md).toContain("（legacy 计数扩展）")
    expect(md).toContain("「设施没被使用 ≠ 设施没发现问题」")

    const lines = md.split("\n")
    const headerIdx = lines.findIndex((l) => l.startsWith("| generation |"))
    expect(headerIdx).toBeGreaterThanOrEqual(0)
    const cols = (line: string) => line.split("|").length
    const header = lines[headerIdx]!
    // 表头含四个增量列
    expect(header).toContain("| sequence |")
    expect(header).toContain("| sequenceFixed |")
    expect(header).toContain("| zeroChainPlans |")
    expect(header).toContain("| landedOpsWithoutFinal |")
    // 数据行与表头 / 分隔行列数一致（增列后不错位）
    expect(cols(lines[headerIdx + 1]!)).toBe(cols(header))
    expect(cols(lines[headerIdx + 2]!)).toBe(cols(header))
    expect(cols(lines[headerIdx + 3]!)).toBe(cols(header))

    // 各代行的增量单元格落在对应列位（表头列位 → 值）
    const headerCells = header.split("|").map((c) => c.trim())
    const seqIdx = headerCells.indexOf("sequence")
    const seqFixedIdx = headerCells.indexOf("sequenceFixed")
    const zeroIdx = headerCells.indexOf("zeroChainPlans")
    const landedIdx = headerCells.indexOf("landedOpsWithoutFinal")
    const newCells = lines[headerIdx + 2]!.split("|").map((c) => c.trim())
    expect(newCells[seqIdx]).toBe("4")
    expect(newCells[seqFixedIdx]).toBe("2")
    expect(newCells[zeroIdx]).toBe("2")
    expect(newCells[landedIdx]).toBe("3")
    const legacyCells = lines[headerIdx + 3]!.split("|").map((c) => c.trim())
    expect(legacyCells[seqIdx]).toBe("0")
    expect(legacyCells[seqFixedIdx]).toBe("0")
    expect(legacyCells[zeroIdx]).toBe("0")
    expect(legacyCells[landedIdx]).toBe("0")
  })

  it("第五轮产物：行内只标 legacy 计数扩展，不标 legacy sequence；断层行各出一条", () => {
    const round5 = makeRun(root, "md-round5", { harness: HARNESS_SEQUENCE_ONLY })
    const legacy = makeRun(root, "md-round5-legacy", { harness: HARNESS_LEGACY_SEQUENCE })
    const md = trendMarkdown(buildTrend([round5, legacy]))
    // 第五轮行：只缺第六轮两键 → 不出现 legacy sequence 标注
    const lines = md.split("\n")
    const round5Line = lines.find((l) => l.startsWith("| md-round5 |"))!
    expect(round5Line).toContain("（legacy 计数扩展）")
    expect(round5Line).not.toContain("legacy sequence")
    // 断层行：第五轮行只出现在第六轮断层行里，不进 sequence 断层行
    const seqBreakLine = lines.find((l) => l.includes("legacy sequence 口径断层"))!
    expect(seqBreakLine).toContain("md-round5-legacy")
    expect(seqBreakLine).not.toContain("md-round5 缺")
    const round6BreakLine = lines.find((l) => l.includes("legacy 计数扩展口径断层"))!
    expect(round6BreakLine).toContain("md-round5 缺 counters.zeroChainPlans + landedOpsWithoutFinal")
    expect(round6BreakLine).toContain("md-round5-legacy")
  })

  it("全部代增量齐全：不产两条 legacy 断层行 / 行内无增量标注", () => {
    const a = makeRun(root, "md-full-a", { harness: HARNESS_WITH_SEQUENCE })
    const b = makeRun(root, "md-full-b", { harness: HARNESS_WITH_SEQUENCE })
    const md = trendMarkdown(buildTrend([a, b]))
    expect(md).not.toContain("legacy sequence 口径断层")
    expect(md).not.toContain("（legacy sequence）")
    expect(md).not.toContain("legacy 计数扩展口径断层")
    expect(md).not.toContain("（legacy 计数扩展）")
  })
})

describe("writeTrend：落盘 trend.json + trend.md", () => {
  it("JSON 行含 sequence 与第六轮两键，md 同源落盘", () => {
    const newDir = makeRun(root, "out-new", { harness: HARNESS_WITH_SEQUENCE })
    const legacyDir = makeRun(root, "out-legacy", { harness: HARNESS_LEGACY_SEQUENCE })
    const outPath = join(root, "reports", "trend.json")
    const { jsonPath, mdPath } = writeTrend(buildTrend([newDir, legacyDir]), outPath)
    expect(jsonPath).toBe(outPath)
    expect(mdPath).toBe(join(root, "reports", "trend.md"))

    const trend = JSON.parse(readFileSync(jsonPath, "utf-8")) as TrendJson
    expect(trend.generations).toHaveLength(2)
    expect(trend.generations[0]!.issueHistogram.sequence).toBe(4)
    expect(trend.generations[0]!.counters.sequenceFixed).toBe(2)
    expect(trend.generations[0]!.counters.zeroChainPlans).toBe(2)
    expect(trend.generations[0]!.landedOpsWithoutFinal).toBe(3)
    expect(trend.generations[0]!.missingSequenceFields).toEqual([])
    expect(trend.generations[1]!.issueHistogram.sequence).toBe(0)
    expect(trend.generations[1]!.counters.sequenceFixed).toBe(0)
    expect(trend.generations[1]!.counters.zeroChainPlans).toBe(0)
    expect(trend.generations[1]!.landedOpsWithoutFinal).toBe(0)
    expect(trend.generations[1]!.missingSequenceFields).toEqual(MISSING_ALL_20260915)

    const md = readFileSync(mdPath, "utf-8")
    expect(md).toContain("legacy sequence 口径断层")
    expect(md).toContain("（legacy sequence）")
    expect(md).toContain("legacy 计数扩展口径断层")
    expect(md).toContain("（legacy 计数扩展）")
  })
})
