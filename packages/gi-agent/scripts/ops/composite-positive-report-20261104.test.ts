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
 * composite-positive-report 单测：
 * - token 三种口径（literal / cached / non-cached）与上限的机械判定；
 * - 已声明 non-cached 上限时，超限即 violation（run negative），不能只当 observation；
 * - 未声明上限 / 无 token 账 ⇒ 无法认证（violation）；
 * - 空运行目录 ⇒ status not-run-at-gate、ok=false，并写出 RUN-REPORT.json/.md。
 */

import { existsSync, readFileSync } from "node:fs"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { postRunReportOf, tokenCapViolationsOf, tokenReadingOf, writePostRunReport } from "./composite-positive-report-20261104.js"
import { parseCompositePositiveConfig, type CompositePositiveConfig } from "./composite-positive-20261104.js"

const HARNESS_TOKENS = { prompt: 1102303, cached: 898176, completion: 51524, reasoning: 47201 }

describe("tokenReadingOf / tokenCapViolationsOf", () => {
  it("三种口径分列：literal 含完整 prompt；non-cached 扣掉 cache", () => {
    const reading = tokenReadingOf(HARNESS_TOKENS)!
    expect(reading.literal).toBe(1102303 + 51524 + 47201)
    expect(reading.nonCached).toBe((1102303 - 898176) + 51524 + 47201)
  })

  it("声明 non-cached 500k：non-cached 合规、literal 再大也不违规（只校验声明的口径）", () => {
    const reading = tokenReadingOf(HARNESS_TOKENS)!
    expect(tokenCapViolationsOf(reading, { nonCached: 500000 })).toEqual([])
  })

  it("声明 literal 500k ⇒ literal 超限即 violation", () => {
    const reading = tokenReadingOf(HARNESS_TOKENS)!
    const violations = tokenCapViolationsOf(reading, { literal: 500000 })
    expect(violations.join(" ")).toContain("literal tokens")
  })

  it("non-cached 超限 ⇒ violation（run negative，不是 observation）", () => {
    const reading = tokenReadingOf({ prompt: 600000, cached: 0, completion: 1000, reasoning: 1000 })!
    const violations = tokenCapViolationsOf(reading, { nonCached: 500000 })
    expect(violations.join(" ")).toContain("non-cached tokens 602000")
  })

  it("未声明上限 / 无 token 账 ⇒ 无法认证", () => {
    const reading = tokenReadingOf(HARNESS_TOKENS)!
    expect(tokenCapViolationsOf(reading, {}).join(" ")).toContain("no token cap declared")
    expect(tokenCapViolationsOf(null, { nonCached: 1 }).join(" ")).toContain("no usable token accounting")
  })
})

function tempConfigOf(): CompositePositiveConfig {
  const root = mkdtempSync(join(tmpdir(), "composite-report-"))
  const raw = {
    schema: "composite-positive/1",
    experimentId: "composite-positive-report-unit",
    outputRoot: root,
    unitId: "C",
    section: "chooseActive",
    candidateDefId: 1209,
    gameVersion: "v4.8.0",
    sourceBasePlanFile: join(root, "src.json"),
    basePlanFile: join(root, "base.json"),
    opsFile: join(root, "ops.json"),
    frozenPlanFile: join(root, "frozen.json"),
    freezeFile: join(root, "freeze.json"),
    preregFile: join(root, "prereg.json"),
    phaseFreezeFile: join(root, "phase-freeze.json"),
    evidenceDir: join(root, "evidence"),
    probeOutDir: join(root, "probe"),
    reflectOutFile: join(root, "reflect.json"),
    deckCode: "x",
    opponent: { id: "A", planFile: join(root, "opp.json"), planId: "p", deckCode: "d" },
    seedBase: 975000,
    games: 16,
    alpha: 0.05,
    frozenAt: "2026-11-04T00:00:00.000Z",
    reflectTurns: 3,
    heldout: { seedBase: 975100, gamesPerOpponent: 100, opponents: [
      { id: "A", planFile: join(root, "a.json"), planId: "a", deckCode: "d" },
      { id: "B", planFile: join(root, "b.json"), planId: "b", deckCode: "d" },
      { id: "C", planFile: join(root, "c.json"), planId: "c", deckCode: "d" },
    ] },
    budget: { nonCachedTokensHardCap: 500000, reflectResponsesHardCap: 3, newGamesHardCap: 332 },
  }
  const parsed = parseCompositePositiveConfig(raw)
  if (parsed.config === null) throw new Error(parsed.errors.join(" | "))
  return parsed.config
}

describe("postRunReportOf / writePostRunReport", () => {
  it("空运行目录 ⇒ not-run-at-gate、ok=false；报告仍落盘且分列 token 口径", () => {
    const config = tempConfigOf()
    const report = postRunReportOf(config)
    expect(report.ok).toBe(false)
    expect(report.status).toBe("not-run-at-gate")
    const written = writePostRunReport(config)
    expect(written.ok).toBe(false)
    expect(existsSync(written.jsonPath)).toBe(true)
    const json = JSON.parse(readFileSync(written.jsonPath, "utf-8")) as Record<string, unknown>
    expect(json.status).toBe("not-run-at-gate")
    expect(json.budgetActual).toBeTruthy()
    const tokens = (json.budgetActual as Record<string, unknown>).tokens as Record<string, unknown>
    expect(tokens).toHaveProperty("literal")
    expect(tokens).toHaveProperty("cached")
    expect(tokens).toHaveProperty("nonCached")
    expect(tokens).toHaveProperty("caps")
    // 无 harness ⇒ token 认证必须是 unverified（violations 非空），不能误读成合规
    expect(tokens.certification).toBe("unverified")
    expect(Array.isArray(tokens.violations)).toBe(true)
    expect((tokens.violations as string[]).join(" ")).toContain("no usable token accounting")
    // 仍保持 not-run-at-gate（不因 token unverified 改判成 token failure）
    expect(report.status).toBe("not-run-at-gate")
    const checks = json.checks as Record<string, unknown>
    const tokenChecks = checks.tokens as Record<string, unknown>
    expect(tokenChecks.certification).toBe("unverified")
    expect((tokenChecks.violations as string[]).length).toBeGreaterThan(0)
  })

  it("suffix 写旁档：原始 RUN-REPORT 字节不变，旁档含 unverified/violations", () => {
    const config = tempConfigOf()
    const base = writePostRunReport(config)
    const beforeJson = readFileSync(base.jsonPath, "utf-8")
    const beforeMd = readFileSync(base.mdPath, "utf-8")
    const side = writePostRunReport(config, { suffix: "token-certified" })
    expect(side.jsonPath).toContain("RUN-REPORT.token-certified.json")
    expect(readFileSync(base.jsonPath, "utf-8")).toBe(beforeJson)
    expect(readFileSync(base.mdPath, "utf-8")).toBe(beforeMd)
    expect(existsSync(side.jsonPath)).toBe(true)
    const sideJson = JSON.parse(readFileSync(side.jsonPath, "utf-8")) as Record<string, unknown>
    const tokens = (sideJson.budgetActual as Record<string, unknown>).tokens as Record<string, unknown>
    expect(tokens.certification).toBe("unverified")
    expect((tokens.violations as string[]).length).toBeGreaterThan(0)
  })
})
