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
 * P11（2026-09-19）锚点阶段 prompt / transcript 落档旁档单测（SCHEMA-PROPOSALS §P11）：
 * ① `<out>.anchor.prompt.txt` 与起草阶段 `<out>.prompt.txt` **逐字节同形**（`formatPromptSidecar`）；
 * ② `<out>.anchor.transcript.jsonl` 每行一条 JSON、行数 = attempt 数、可选键缺省时不落键；
 * ③ 空 turns（首轮 prompt 先落、尚未发起调用）⇒ prompt 有内容、transcript 空文件（无空行）；
 * ④ 失败样本可回收：`check-failed`（带 issues）/ `parse-error` / `shape-error` / `request-error` 全落盘；
 * ⑤ 零行为变化：helper 不改入参、不抛。
 *
 * 不 mock LLM、不跑 CLI —— 只校验落档形态（锚点流程本身不在此文件覆盖）。
 */

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { writeAnchorSidecars, type AnchorTurnRecord } from "./run-plan-author.js"
import { formatPromptSidecar } from "./plan-prompts.js"

const SYSTEM = "# anchor system\n\nOutput JSON only."
const USER = "# Your deck (share code FZ…)\n\n…deck table…\n\nProduce the strategy-anchor JSON."

const cleanups: string[] = []
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "p11-anchor-sidecar-"))
  cleanups.push(dir)
  return dir
}
afterEach(async () => {
  while (cleanups.length > 0) await rm(cleanups.pop()!, { recursive: true, force: true })
})

function turn(over: Partial<AnchorTurnRecord> = {}): AnchorTurnRecord {
  return { attempt: 0, prompt: USER, raw: "{}", reasoningFallback: false, latencyMs: 1234, status: "ok", ...over }
}

describe("P11：锚点阶段旁档落盘", () => {
  it("anchor.prompt.txt 与起草阶段 prompt 旁档逐字节同形（formatPromptSidecar）", async () => {
    const dir = await tempDir()
    const out = join(dir, "anchor.d0.r0.json")
    await writeAnchorSidecars(out, SYSTEM, USER, [turn()])
    const written = await readFile(`${out}.anchor.prompt.txt`, "utf-8")
    expect(written).toBe(formatPromptSidecar(SYSTEM, USER))
    expect(written.startsWith("# SYSTEM\n\n")).toBe(true)
    expect(written).toContain("\n\n# USER（首轮）\n\n")
    expect(written).toContain("# Your deck (share code FZ…)")
    // 与 transcript 旁档互不覆盖
    expect(written).not.toBe(await readFile(`${out}.anchor.transcript.jsonl`, "utf-8"))
  })

  it("anchor.transcript.jsonl：每行一条 JSON、行数 = attempt 数、字段往返一致", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const first = turn({ attempt: 0, raw: "{\"archetype\":\"midrange\"}", usage: { completion_tokens: 42 }, finishReason: "stop" })
    const second = turn({ attempt: 1, prompt: `${USER}\n\n# The previous output failed the check; fix it…\nbad`, raw: "not json", status: "parse-error", error: "Unexpected token o in JSON" })
    await writeAnchorSidecars(out, SYSTEM, USER, [first, second])
    const body = await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")
    expect(body.endsWith("\n")).toBe(true)
    const lines = body.split("\n").filter((l) => l !== "")
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toEqual(first)
    expect(JSON.parse(lines[1]!)).toEqual(second)
    // 可选键缺省时不落键（增量可选键纪律）
    const minimal = JSON.parse(lines[1]!) as Record<string, unknown>
    expect("usage" in minimal).toBe(false)
    expect("issues" in minimal).toBe(false)
    expect("finishReason" in minimal).toBe(false)
  })

  it("空 turns（首轮 prompt 已落、尚未调用）⇒ transcript 为空文件，不制造空行", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    await writeAnchorSidecars(out, SYSTEM, USER, [])
    expect(await readFile(`${out}.anchor.prompt.txt`, "utf-8")).toBe(formatPromptSidecar(SYSTEM, USER))
    expect(await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")).toBe("")
  })

  it("失败样本可回收：check-failed 带 issues、request-error 带 error，均落盘", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const issues = [{ path: "killMath[0].damage", message: "damage=9 exceeds the skill's base damage 7 + 2" }]
    const turns = [
      turn({ attempt: 0, status: "check-failed", issues, error: "anchor numeric check failed (1 issues)" }),
      turn({ attempt: 1, raw: "", status: "request-error", error: "fetch failed", latencyMs: 12 }),
    ]
    await writeAnchorSidecars(out, SYSTEM, USER, turns)
    const lines = (await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")).split("\n").filter((l) => l !== "")
    expect(lines).toHaveLength(2)
    const [a, b] = lines.map((l) => JSON.parse(l) as AnchorTurnRecord)
    expect(a!.status).toBe("check-failed")
    expect(a!.issues).toEqual(issues)
    expect(b!.status).toBe("request-error")
    expect(b!.error).toBe("fetch failed")
    expect(b!.raw).toBe("")
  })

  it("reasoningFallback：content 空、答案落思考链时标记为 true（与 agent-loop 同判据）", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    await writeAnchorSidecars(out, SYSTEM, USER, [turn({ raw: "{\"archetype\":\"x\"}", reasoningFallback: true })])
    const rec = JSON.parse((await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")).trim()) as AnchorTurnRecord
    expect(rec.reasoningFallback).toBe(true)
  })

  it("零行为变化：helper 不改入参、可重复调用且幂等", async () => {
    const dir = await tempDir()
    const out = join(dir, "plan.json")
    const turns = [turn()]
    const snapshot = JSON.stringify(turns)
    await writeAnchorSidecars(out, SYSTEM, USER, turns)
    await writeAnchorSidecars(out, SYSTEM, USER, turns)
    expect(JSON.stringify(turns)).toBe(snapshot)
    expect((await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")).split("\n").filter(Boolean)).toHaveLength(1)
  })
})

describe("思维链另行落档（2026-09-21，不影响当前管线）", () => {
  it("reasoning 键不进 transcript（字节形态与无该键时一致），另写 .anchor.reasoning.jsonl", async () => {
    const dir = await tempDir()
    const out = join(dir, "anchor.d0.r0.json")
    const thinking = "…完整思维链：如果当时转场夜兰，就能在 r2 开出渊图玲珑骰…"
    const t0 = turn({ finishReason: "stop", usage: { completion_tokens: 100 } })
    const t1 = turn({ attempt: 1, status: "ok", finishReason: "stop", reasoning: thinking })
    await writeAnchorSidecars(out, SYSTEM, USER, [t0, t1])
    // transcript：剥除 reasoning 后与「该键不存在」逐字节一致
    const transcript = await readFile(`${out}.anchor.transcript.jsonl`, "utf-8")
    const { reasoning: _r, ...t1Stripped } = t1
    expect(transcript).toBe(`${JSON.stringify(t0)}\n${JSON.stringify(t1Stripped)}\n`)
    // reasoning 旁档：只留有思维链的行；剥掉 raw（transcript 已有），留元数据 + 思维链全文
    const reasoningBody = await readFile(`${out}.anchor.reasoning.jsonl`, "utf-8")
    const lines = reasoningBody.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(1)
    expect(lines[0].attempt).toBe(1)
    expect(lines[0].reasoning).toBe(thinking)
    expect(lines[0].reasoningChars).toBe(thinking.length)
    expect(lines[0].raw).toBeUndefined()
    expect(lines[0].finishReason).toBe("stop")
  })

  it("无任何一轮带思维链 ⇒ 不写 .anchor.reasoning.jsonl（不留空文件）", async () => {
    const dir = await tempDir()
    const out = join(dir, "anchor.d0.r0.json")
    await writeAnchorSidecars(out, SYSTEM, USER, [turn(), turn({ attempt: 1 })])
    const { existsSync } = await import("node:fs")
    expect(existsSync(`${out}.anchor.reasoning.jsonl`)).toBe(false)
  })
})
