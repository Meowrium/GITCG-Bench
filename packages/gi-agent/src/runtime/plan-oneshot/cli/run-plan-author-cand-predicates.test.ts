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
 * Direction-5 follow-up 5A: `--v3-cand-predicates` author wiring.
 *
 * Covers the opt-in gate on `plan:author` (`--v3-cand-predicates` requires
 * `--evolution-v3`), the parity of the disabled state, and the prompt
 * construction handed to the authoring paths.
 */

import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { parseArgs } from "./run-plan-author.js"
import { authorSystemPrompt, authorSystemPromptFor } from "./plan-prompts.js"

function argv(...extra: readonly string[]): string[] {
  return [
    "--deck", "AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA",
    "--unknown",
    "--out", "output/x/plan.json",
    ...extra,
  ]
}

describe("--v3-cand-predicates author wiring", () => {
  it("缺省不出现 ⇒ args.v3CandPredicates 缺省（提示词/产物的旧字节前提）", () => {
    const args = parseArgs(argv("--evolution-v3", "--turns", "9"))
    expect(args.v3CandPredicates).toBeUndefined()
    expect(args.evolutionV3).toBe(true)
  })

  it("只给旗标不给 --evolution-v3 ⇒ 启动即拒", () => {
    expect(() => parseArgs(argv("--v3-cand-predicates"))).toThrow(/--v3-cand-predicates requires --evolution-v3/)
  })

  it("--evolution-v3 + --v3-cand-predicates ⇒ 接受并落参数", () => {
    const args = parseArgs(argv("--evolution-v3", "--turns", "9", "--v3-cand-predicates"))
    expect(args.v3CandPredicates).toBe(true)
    expect(args.evolutionV3).toBe(true)
  })

  it("参数透传到 authorSystemPromptFor（关闭态逐字节等于旧基线，开启态追加文档）", () => {
    const base = {
      candidates: undefined,
      turns: 9,
      moduleBudget: 12,
      perTurnModules: 4,
      compressionPrompt: "on" as const,
      sequenceFields: "on" as const,
      strategyForm: "v2" as const,
      evolutionV3: true,
    }
    const off = authorSystemPromptFor(base)
    const viaDefault = authorSystemPromptFor({ ...base, candPredicates: false })
    const on = authorSystemPromptFor({ ...base, candPredicates: true })
    expect(viaDefault).toBe(off)
    expect(off).not.toContain("cand.exists")
    expect(on.startsWith(off.slice(0, off.indexOf("# Multi-round drafting protocol")))).toBe(true)
    expect(on).toContain("# Multi-round drafting protocol")
    expect(on).toContain("cand.exists.skill.<skill_def_id>.killsActive")
    expect(on).toContain("cand.exists.anyKills")
    expect(on).not.toBe(off)
  })

  it("one-shot 入口与 authorSystemPrompt 一致：开启态追加在成品末尾", () => {
    const off = authorSystemPrompt("on", "on", "v2", [], "off", true)
    const on = authorSystemPrompt("on", "on", "v2", [], "off", true, false, true)
    expect(on.startsWith(off)).toBe(true)
    expect(on.slice(off.length)).toContain("cand.exists.*")
  })

  it("source wiring：known flag、布尔旗标、args 透传与 one-shot 调用点", () => {
    const src = readFileSync(new URL("./run-plan-author.ts", import.meta.url), "utf-8")
    const known = src.slice(src.indexOf("const KNOWN_AUTHOR_FLAGS"), src.indexOf("const AUTHOR_BOOLEAN_FLAGS"))
    const booleans = src.slice(src.indexOf("const AUTHOR_BOOLEAN_FLAGS"), src.indexOf("function readOptionalPathFlag"))
    expect(known).toContain('"--v3-cand-predicates"')
    expect(booleans).toContain('"--v3-cand-predicates"')
    expect(src).toContain("...(v3CandPredicates ? { v3CandPredicates } : {})")
    expect(src).toContain("args.v3TelemetryPrompt === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
  })
})
