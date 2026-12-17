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
 * v3-offline-artifact-audit 测试：用**合成 run 目录**钉住三件事。
 *
 * 1. transcript 只取 `finishReason` / `usage`：哨兵文本（`raw` 里的"推理"）绝不出现在
 *    结构化报告或文本报告里；
 * 2. 缺失/算术不一致必须判 FAIL（不能把"没有 usage"读成 0）；
 * 3. 臂类型与比较预注册的判据：未声明 comparisonGroup = 合法的未登记比较；声明了就必须有
 *    `inputs/comparison.json`；prereg 的 caps/attempts 与配置不一致要报。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  aggregateTranscript,
  auditV3RunDir,
  formatV3RunAudit,
  parseHarness,
  parseTranscriptRecord,
  parseV3OfflineAuditArgs,
  V3_AUDIT_PRODUCTION_DEFAULTS,
} from "./v3-offline-artifact-audit.js"

const roots: string[] = []
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const SENTINEL = "SENTINEL_REASONING_MUST_NOT_LEAK"

function makeRun(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "v3-audit-"))
  roots.push(root)
  for (const [path, text] of Object.entries(files)) {
    const abs = join(root, path)
    mkdirSync(join(abs, ".."), { recursive: true })
    writeFileSync(abs, text)
  }
  return root
}

const CONFIG = (over: Record<string, unknown> = {}): string => JSON.stringify({
  schema: "plan-evolution-v3/1",
  arm: "v3-me-mental",
  rounds: 1,
  caps: { games: 16, calls: 20, tokens: 2_800_000 },
  models: { author: { model: "deepseek-flash", maxTokens: 24576 } },
  ...over,
}, null, 2)

const PREREG = (over: Record<string, unknown> = {}): string => JSON.stringify({
  role: "fixture",
  comparison: false,
  heldout: false,
  caps: { games: 16, calls: 20, tokens: 2_800_000 },
  attempts: [9, 9],
  ...over,
}, null, 2)

const HARNESS = JSON.stringify({ label: "author", model: "deepseek-flash", turns: 9, terminatedBy: "final", drafts: 4, protocolErrors: 1 }, null, 2)

const TRANSCRIPT = [
  JSON.stringify({
    turn: 1,
    command: "route_compare",
    finishReason: "stop",
    usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, completion_tokens_details: { reasoning_tokens: 20 } },
    raw: SENTINEL,
    feedback: SENTINEL,
    responseEvents: [{ content: SENTINEL }],
  }),
  JSON.stringify({
    turn: 2,
    command: "final",
    finishReason: "length",
    usage: { prompt_tokens: 200, completion_tokens: 100, total_tokens: 300, completion_tokens_details: { reasoning_tokens: 0 } },
    raw: SENTINEL,
  }),
].join("\n")

describe("transcript 解析：只取元数据", () => {
  it("单条记录只保留 finishReason/usage，raw 里的推理不进入结构化结果", () => {
    const record = parseTranscriptRecord(TRANSCRIPT.split("\n")[0]!, 0)
    expect(record).not.toBeNull()
    expect(Object.keys(record!).sort()).toEqual([
      "completionTokens",
      "finishReason",
      "index",
      "promptTokens",
      "reasoningTokens",
      "totalTokens",
    ])
    expect(JSON.stringify(record)).not.toContain(SENTINEL)
  })

  it("聚合：finish 直方图 / 用量求和 / 算术核查", () => {
    const audit = aggregateTranscript("draft.json.transcript.jsonl", TRANSCRIPT.split("\n"))
    expect(audit.requests).toBe(2)
    expect(audit.finishReasons).toEqual({ stop: 1, length: 1 })
    expect(audit.usage).toEqual({
      promptTokens: 300,
      completionTokens: 150,
      totalTokens: 450,
      reasoningTokens: 20,
      maxCompletionTokens: 100,
    })
    expect(audit.missingFinishReason).toBe(0)
    expect(audit.missingUsage).toBe(0)
    expect(audit.usageArithmeticMismatches).toBe(0)
  })

  it("缺 usage / total 不等 ⇒ 计入缺失与算术不一致（不补 0）", () => {
    const lines = [
      JSON.stringify({ finishReason: "stop", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 } }),
      JSON.stringify({ finishReason: "stop" }),
    ]
    const audit = aggregateTranscript("t.jsonl", lines)
    expect(audit.missingUsage).toBe(1)
    expect(audit.usageArithmeticMismatches).toBe(1)
  })
})

describe("run 目录核查", () => {
  it("合法单臂：所有检查通过；输出不含推理哨兵；缺省偏离被如实写出", async () => {
    const run = makeRun({
      "candidate-config.json": CONFIG(),
      "prereg.json": PREREG(),
      "attempt-1/stages/general/draft.json.harness.json": HARNESS,
      "attempt-1/stages/general/draft.json.transcript.jsonl": TRANSCRIPT,
    })
    const audit = await auditV3RunDir(run)
    expect(audit.config?.arm).toBe("v3-me-mental")
    expect(audit.config?.armParts).toEqual({ line: "me", tool: "mental", population: true })
    expect(audit.config?.authorTurnsEffective).toBe(V3_AUDIT_PRODUCTION_DEFAULTS.authorTurns)
    expect(audit.config?.authorMaxTokensEffective).toBe(24576)
    expect(audit.harnesses).toHaveLength(1)
    expect(audit.harnesses[0]?.turns).toBe(9)
    expect(audit.transcripts).toHaveLength(1)
    expect(audit.checks.every((check) => check.ok)).toBe(true)
    const defaults = audit.checks.find((check) => check.id === "production-defaults")
    expect(defaults?.detail).toMatch(/author\.maxTokens=24576.*缺省 65536/)
    const json = JSON.stringify(audit)
    const text = formatV3RunAudit(audit)
    expect(json).not.toContain(SENTINEL)
    expect(text).not.toContain(SENTINEL)
    // 文本报告必须给出实际 finish 与用量
    expect(text).toMatch(/finish=\{stop:1,length:1\}/)
    expect(text).toMatch(/prompt=300 completion=150 total=450 reasoning=20/)
  })

  it("transcript 缺 usage ⇒ 元数据检查 FAIL", async () => {
    const run = makeRun({
      "candidate-config.json": CONFIG(),
      "attempt-0/stages/general/draft.json.harness.json": HARNESS,
      "attempt-0/stages/general/draft.json.transcript.jsonl": JSON.stringify({ finishReason: "stop" }),
    })
    const audit = await auditV3RunDir(run)
    const check = audit.checks.find((item) => item.id === "transcript-metadata-complete")
    expect(check?.ok).toBe(false)
    expect(check?.detail).toMatch(/缺 usage 1 条/)
  })

  it("声明 comparisonGroup 但没有 inputs/comparison.json ⇒ FAIL；补上就通过", async () => {
    const base = {
      "candidate-config.json": CONFIG({ comparisonGroup: "g1" }),
      "attempt-0/stages/general/draft.json.harness.json": HARNESS,
      "attempt-0/stages/general/draft.json.transcript.jsonl": TRANSCRIPT,
    }
    const missing = await auditV3RunDir(makeRun(base))
    expect(missing.checks.find((item) => item.id === "comparison-registration")?.ok).toBe(false)
    const registered = await auditV3RunDir(makeRun({ ...base, "inputs/comparison.json": JSON.stringify({ schema: "v3-comparison-freeze/1", group: "g1" }) }))
    expect(registered.checks.find((item) => item.id === "comparison-registration")?.ok).toBe(true)
  })

  it("prereg 与配置不一致（caps / attempts<3 / comparison=true 但无组）⇒ FAIL", async () => {
    const run = makeRun({
      "candidate-config.json": CONFIG(),
      "prereg.json": PREREG({ comparison: true, caps: { games: 99, calls: 20, tokens: 2_800_000 }, attempts: [9, 2] }),
      "attempt-0/stages/general/draft.json.harness.json": HARNESS,
      "attempt-0/stages/general/draft.json.transcript.jsonl": TRANSCRIPT,
    })
    const audit = await auditV3RunDir(run)
    const check = audit.checks.find((item) => item.id === "prereg-alignment")
    expect(check?.ok).toBe(false)
    expect(check?.detail).toMatch(/prereg\.comparison=true/)
    expect(check?.detail).toMatch(/attempts 含 <3/)
  })

  it("新回执写明 authorTurns / modelBudgets ⇒ 通过；缺任一 ⇒ FAIL（历史 receipt 显形）", async () => {
    const preflight = JSON.stringify({
      arm: "v3-me-mental",
      authorTurns: 9,
      fastTurns: 8,
      rewriteTurns: 9,
      modelBudgets: [{ role: "author", maxTokens: 65536 }, { role: "reflect", maxTokens: 65536 }],
    })
    const ok = await auditV3RunDir(makeRun({
      "candidate-config.json": CONFIG(),
      "inputs/preflight.json": preflight,
      "attempt-0/stages/general/draft.json.harness.json": HARNESS,
      "attempt-0/stages/general/draft.json.transcript.jsonl": TRANSCRIPT,
    }))
    expect(ok.receipt?.authorTurns).toBe(9)
    expect(ok.receipt?.fastTurns).toBe(8)
    expect(ok.receipt?.rewriteTurns).toBe(9)
    expect(ok.receipt?.modelBudgets).toHaveLength(2)
    expect(ok.checks.find((item) => item.id === "receipt-effective-budgets")?.ok).toBe(true)

    const missing = await auditV3RunDir(makeRun({
      "candidate-config.json": CONFIG(),
      "inputs/preflight.json": JSON.stringify({ arm: "v3-me-mental", configId: "0123456789abcdef" }),
      "attempt-0/stages/general/draft.json.harness.json": HARNESS,
      "attempt-0/stages/general/draft.json.transcript.jsonl": TRANSCRIPT,
    }))
    const check = missing.checks.find((item) => item.id === "receipt-effective-budgets")
    expect(check?.ok).toBe(false)
    expect(check?.detail).toMatch(/authorTurns/)
    expect(check?.detail).toMatch(/modelBudgets/)
    expect(check?.detail).toMatch(/历史 receipt/)
  })

  it("没有 harness/transcript 的目录不会被读成通过", async () => {
    const audit = await auditV3RunDir(makeRun({ "candidate-config.json": CONFIG() }))
    expect(audit.checks.find((item) => item.id === "transcript-metadata-complete")?.ok).toBe(false)
    expect(audit.checks.find((item) => item.id === "harness-termination-recorded")?.ok).toBe(false)
  })
})

describe("harness 与 argv 解析", () => {
  it("harness 只取轮次/终止/模型/计数", () => {
    const harness = parseHarness("h.json", HARNESS)
    expect(harness).toEqual({
      file: "h.json",
      turns: 9,
      terminatedBy: "final",
      model: "deepseek-flash",
      drafts: 4,
      protocolErrors: 1,
    })
  })

  it("argv：--run 可重复；未知旗标/缺值/没有 run 一律拒", () => {
    const parsed = parseV3OfflineAuditArgs(["--run", "a", "--run", "b", "--json"])
    expect(parsed.runs).toHaveLength(2)
    expect(parsed.json).toBe(true)
    expect(() => parseV3OfflineAuditArgs([])).toThrow(/至少给一个 --run/)
    expect(() => parseV3OfflineAuditArgs(["--run"])).toThrow(/缺少取值/)
    expect(() => parseV3OfflineAuditArgs(["--run", "a", "--wat"])).toThrow(/unknown flag/)
  })
})
