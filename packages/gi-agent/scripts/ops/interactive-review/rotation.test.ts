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
 * 轮转证据目录的读取契约（与 M 侧 `EvidenceWriter` 的落盘形态配对）：
 * 逐拍 JSON 按代目录轮转、JSONL 按字节分片；读侧必须**既不漏拍也不重复**。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readTickEvidenceDir } from "./evidence.js"
import { buildTickEvidence } from "./evidence.js"
import { tickInput } from "./fixtures/builders.js"
import type { TickEvidenceV1 } from "./schema.js"

const deps = {
  readdir: readdirSync,
  readFile: (f: string) => readFileSync(f, "utf8"),
  isDirectory: (p: string) => statSync(p).isDirectory(),
  join,
}

let root = ""
const tickAt = (n: number): TickEvidenceV1 => buildTickEvidence(tickInput({ tick: n }))
const line = (ev: TickEvidenceV1): string => JSON.stringify(ev) + "\n"

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "interactive-review-rotation-"))
})

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true })
})

describe("readTickEvidenceDir", () => {
  it("跨代目录（ticks/000, ticks/001）不漏拍，按 tick 排序", async () => {
    const dir = join(root, "gen")
    await mkdir(join(dir, "000"), { recursive: true })
    await mkdir(join(dir, "001"), { recursive: true })
    await writeFile(join(dir, "000", "000001-tick.json"), JSON.stringify(tickAt(1), null, 1))
    await writeFile(join(dir, "000", "000002-tick.json"), JSON.stringify(tickAt(2), null, 1))
    await writeFile(join(dir, "001", "000003-tick.json"), JSON.stringify(tickAt(3), null, 1))
    const res = readTickEvidenceDir(dir, deps)
    expect(res.ticks.map((t) => t.tick)).toEqual([1, 2, 3])
    expect(res.badLines).toEqual([])
    expect(res.duplicatesSkipped).toBe(0)
  })

  it("同一拍同时存在 JSON 与 JSONL 时以 JSON 为准，只计一次", async () => {
    const dir = join(root, "dedupe")
    await mkdir(join(dir, "000"), { recursive: true })
    await writeFile(join(dir, "000", "000001-tick.json"), JSON.stringify(tickAt(1)))
    await writeFile(join(dir, "000", "000002-tick.json"), JSON.stringify(tickAt(2)))
    await writeFile(join(dir, "ticks-0001.jsonl"), line(tickAt(1)) + line(tickAt(2)) + line(tickAt(3)))
    const res = readTickEvidenceDir(dir, deps)
    expect(res.ticks.map((t) => t.tick)).toEqual([1, 2, 3])
    // 2 条来自 JSON，第 3 拍来自 JSONL 的补充分片
    expect(res.duplicatesSkipped).toBe(2)
    const json = res.sources.filter((s) => s.kind === "json")
    const jsonl = res.sources.filter((s) => s.kind === "jsonl")
    expect(json.reduce((n, s) => n + s.contributed, 0)).toBe(2)
    expect(jsonl.reduce((n, s) => n + s.contributed, 0)).toBe(1)
    expect(jsonl[0].count).toBe(3)
  })

  it("只有 JSONL 分片（轮转流）时也能读全，多分片按内容合并", async () => {
    const dir = join(root, "jsonl-only")
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, "ticks-0001.jsonl"), line(tickAt(1)) + line(tickAt(2)))
    await writeFile(join(dir, "ticks-0002.jsonl"), line(tickAt(3)))
    const res = readTickEvidenceDir(dir, deps)
    expect(res.ticks.map((t) => t.tick)).toEqual([1, 2, 3])
    expect(res.sources.filter((s) => s.kind === "jsonl").length).toBe(2)
  })

  it("坏行与坏文件单独记，不中断其余证据", async () => {
    const dir = join(root, "broken")
    await mkdir(join(dir, "000"), { recursive: true })
    await writeFile(join(dir, "000", "000001-tick.json"), "{ not json")
    await writeFile(join(dir, "000", "000002-tick.json"), JSON.stringify({ tick: 2 }))
    await writeFile(join(dir, "000", "000003-tick.json"), JSON.stringify(tickAt(3)))
    await writeFile(join(dir, "ticks-0001.jsonl"), "garbage\n" + line(tickAt(4)))
    const res = readTickEvidenceDir(dir, deps)
    expect(res.ticks.map((t) => t.tick)).toEqual([3, 4])
    expect(res.badLines.length).toBe(3)
    expect(res.badLines.map((b) => b.file)).toEqual(
      expect.arrayContaining([join(dir, "000", "000001-tick.json"), join(dir, "000", "000002-tick.json"), join(dir, "ticks-0001.jsonl")]),
    )
  })

  it("目录不存在时返回空结果而不是抛错", () => {
    expect(readTickEvidenceDir(join(root, "missing"), deps)).toEqual({
      ticks: [],
      sources: [],
      duplicatesSkipped: 0,
      badLines: [],
    })
  })
})
