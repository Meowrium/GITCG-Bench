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
 * WP4：`--v3-sandbox` 在**三个入口**（author / reflect / rewrite）上的旗标面覆盖。
 *
 * 三个入口的旗标面是各写一份的（各自的 KNOWN_*_FLAGS + 各自的 parse），所以"改了一处"
 * 不等于"三处都通了"。这里逐个入口断言三件事：
 * ① 只给 `--v3-sandbox` ⇒ **启动即拒**（不静默降级成 Mental 臂，否则四臂对照作废）；
 * ② 与 `--evolution-v3` 同给 ⇒ 被接受并落到参数对象的 `v3Sandbox` 上；
 * ③ 两个都不给 ⇒ `v3Sandbox` 缺省（一样"逐字节不变"的前提）。
 *
 * author / rewrite 的 parse 是导出的纯函数，直接调；reflect 的 parse 在 `main()` 里
 * 且用 `process.exit(1)`，所以用**真子进程**验证闸门（这是它唯一的真实入口面）。
 */

import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import { parseArgs as parseAuthorArgs } from "./run-plan-author.js"
import { parseRewriteArgs } from "./run-plan-rewrite.js"

/** author 的最小合法 argv（单对手路径） */
function authorArgv(...extra: readonly string[]): string[] {
  return ["--deck", "ArcPyroFvFvJgQNBQEUBRAAYX0eAQAA8QAA", "--mirror", "--out", "output/x/plan.json", ...extra]
}

/** rewrite 的最小合法 argv（V3 必填项在 flag 判据里，不在 parse 里；这里只测旗标面） */
function rewriteArgv(...extra: readonly string[]): string[] {
  return [
    "--portfolio", "output/x/portfolio.json",
    "--run-dir", "output/x/run",
    "--out", "output/x/rewrite",
    ...extra,
  ]
}

describe("--v3-sandbox 旗标面：author", () => {
  it("不给 ⇒ v3Sandbox 缺省（协议/提示词/产物逐字节不变的前提）", () => {
    const args = parseAuthorArgs(authorArgv())
    expect(args.v3Sandbox).toBeUndefined()
    expect(args.evolutionV3).toBeUndefined()
  })

  it("只给 --v3-sandbox ⇒ 启动即拒（不静默降级成 Mental 臂）", () => {
    expect(() => parseAuthorArgs(authorArgv("--v3-sandbox"))).toThrow(/requires --evolution-v3/)
  })

  it("--evolution-v3 + --v3-sandbox ⇒ 接受并落到 args.v3Sandbox（V3 强制 turns>=3，天然满足 harness 前置）", () => {
    const args = parseAuthorArgs(authorArgv("--evolution-v3", "--v3-sandbox"))
    expect(args.v3Sandbox).toBe(true)
    expect(args.evolutionV3).toBe(true)
    expect(args.turns).toBeGreaterThan(1)
  })

  it("harness 前置天然满足：--evolution-v3 已强制 --turns >= 3（故沙盒永远有修错回合）", () => {
    // turns<2 的沙盒组合在 V3 下不可达（V3 的 turns 闸先拦），所以这里断言的是
    // 「沙盒永远落在 harness 循环里」这条不变量，而不是一条走不到的拒绝分支。
    expect(() => parseAuthorArgs(authorArgv("--evolution-v3", "--turns", "1"))).toThrow(/--turns >= 3/)
    const args = parseAuthorArgs(authorArgv("--evolution-v3", "--v3-sandbox"))
    expect(args.turns).toBeGreaterThanOrEqual(3)
  })

  it("未知旗标仍然拒（--v3-sandbox 进了已知集合，拼错的变体不能静默通过）", () => {
    expect(() => parseAuthorArgs(authorArgv("--v3-sandboxx"))).toThrow(/unknown flag/)
  })
})

describe("--v3-sandbox 旗标面：rewrite", () => {
  it("不给 ⇒ v3Sandbox 缺省", () => {
    const args = parseRewriteArgs(rewriteArgv())
    expect(args.v3Sandbox).toBeUndefined()
  })

  it("只给 --v3-sandbox ⇒ 启动即拒", () => {
    expect(() => parseRewriteArgs(rewriteArgv("--v3-sandbox"))).toThrow(/requires --evolution-v3/)
  })

  it("--evolution-v3 + --v3-sandbox ⇒ 接受（布尔旗标不吃值）", () => {
    const args = parseRewriteArgs(rewriteArgv("--evolution-v3", "--v3-sandbox"))
    expect(args.v3Sandbox).toBe(true)
    expect(args.evolutionV3).toBe(true)
  })

  it("未知旗标仍然拒", () => {
    expect(() => parseRewriteArgs(rewriteArgv("--v3-sandbo"))).toThrow(/unknown flag/)
  })
})

/**
 * reflect 的 parse 关在 `main()` 里（用 `process.exit(1)`），没有可导出的纯入口，
 * 而派生真子进程在 Windows 上不稳（`npx` 解析 + shell 差异）。这里改用**接线断言**：
 * 直接读源文件，逐条核对"旗标进已知集合 / 闸门被调用 / 适配器被构造 / 提示词段被追加 /
 * loop 收到 applySandbox"。任何一处漏接都会红，且不依赖进程派生。
 */
describe("--v3-sandbox 旗标面：reflect（接线断言）", () => {
  const source = readFileSync(new URL("./run-plan-reflect.ts", import.meta.url), "utf-8")

  it("旗标进了 KNOWN_REFLECT_FLAGS（否则 F9 未知旗标闸会先拒掉它）", () => {
    const knownFlags = source.slice(source.indexOf("const KNOWN_REFLECT_FLAGS"), source.indexOf("function parseArgs"))
    expect(knownFlags).toContain('"--v3-sandbox"')
  })

  it("parse 里过了闸门（只给沙盒不配 V3 ⇒ 启动即拒）", () => {
    expect(source).toMatch(/assertV3SandboxGate\(\{\s*v3Sandbox,\s*evolutionV3\s*\}\)/)
  })

  it("适配器被构造、提示词段被追加、loop 收到 applySandbox", () => {
    expect(source).toContain("createV3SandboxCorrection(")
    expect(source).toContain("v3SandboxSystemSection()")
    expect(source).toContain("applySandbox:")
    expect(source).toContain("sandboxCorrection: { max: sandboxHandler.maxCalls }")
    // 缺省不追加：system 走三元而不是无条件拼段
    expect(source).toMatch(/system: sandboxHandler === null \? reflectSystem :/)
  })
})

describe("--v3-sandbox 旗标面：rewrite（接线断言）", () => {
  const source = readFileSync(new URL("./run-plan-rewrite.ts", import.meta.url), "utf-8")

  it("V2 原生慢环（runPortfolioRewriteV3）的 general / single 两个 loop 都接上了", () => {
    // 两层各一个 handler（COR 逐层独立，不共用预算）
    expect(source.match(/const (general|single)Sandbox = sandboxFor\(/g)?.length).toBe(2)
    expect(source.match(/system: systemWithSandbox\((general|single)Sandbox(?:,|\))/g)?.length).toBe(2)
    expect(source.match(/\.\.\.sandboxOptions\((general|single)Sandbox\)/g)?.length).toBe(2)
  })

  it("缺省返回 null / 空对象（Mental 臂逐字节不变）", () => {
    expect(source).toMatch(/sandboxEnabled\s*\n?\s*\?\s*createV3SandboxCorrection/)
    // 缺省路径返回空对象（不注册 applySandbox）
    expect(source).toMatch(/handler === null\s*\n?\s*\?\s*\{\}/)
    // 缺省路径原样返回系统提示词（不做字符串拼接）
    expect(source).toMatch(/handler === null \? (?:systemPrompt|promptText) :/)
  })
})

describe("--v3-prob-tool 与 --v3-sandbox-max-calls 旗标面：author / reflect / rewrite", () => {
  it("三入口均接上 --v3-prob-tool、--v3-sandbox-max-calls、assertV3ProbToolGate 与 v3ProbToolSystemSection", () => {
    for (const file of ["./run-plan-author.ts", "./run-plan-reflect.ts", "./run-plan-rewrite.ts"] as const) {
      const src = readFileSync(new URL(file, import.meta.url), "utf-8")
      expect(src).toContain('"--v3-prob-tool"')
      expect(src).toContain('"--v3-sandbox-max-calls"')
      expect(src).toContain("assertV3ProbToolGate")
      expect(src).toContain("v3ProbToolSystemSection")
    }
  })
})

describe("--v3-telemetry-tool / --v3-telemetry-push 的隔离接线", () => {
  it("reflect 接受两个独立开关且旧入口不需要认识它们；v3-actors 只在 reflect 阶段下发", () => {
    const reflect = readFileSync(new URL("./run-plan-reflect.ts", import.meta.url), "utf-8")
    expect(reflect).toContain('"--v3-telemetry-tool", "--v3-telemetry-push"')
    expect(reflect).toContain("assertV3TelemetryGate")
    expect(reflect).toContain("v3TelemetryToolSystemSection")
    expect(reflect).toContain("telemetryGames")
    const actors = readFileSync(new URL("../evolution/v3-actors.ts", import.meta.url), "utf-8")
    expect(actors).toContain('input.stage === "reflect" ? v3TelemetryFlagsForConfig(ctx.config) : []')
    const evolve = readFileSync(new URL("./run-plan-evolve-v3.ts", import.meta.url), "utf-8")
    expect(evolve).toContain('"--v3-telemetry-tool", "--v3-telemetry-push"')
  })
})

describe("--v3-telemetry-require-query 的 opt-in 隔离接线", () => {
  it("reflect 认识新旗标并把它传给旗标闸 / checkpoint / finalGate；author 与 rewrite 不需要认识它", () => {
    const reflect = readFileSync(new URL("./run-plan-reflect.ts", import.meta.url), "utf-8")
    // 原有子串保持逐字节不动（v3-sandbox-entrypoints 兼容断言仍成立）
    expect(reflect).toContain('"--v3-telemetry-tool", "--v3-telemetry-push"')
    expect(reflect).toContain('"--v3-telemetry-require-query"')
    expect(reflect).toContain("assertV3TelemetryGate({ v3TelemetryTool, v3TelemetryPush, v3TelemetryRequireQuery, v3Sandbox, evolutionV3 })")
    expect(reflect).toContain("v3TelemetryCheckpointSection(args.v3TelemetryTool === true, args.v3TelemetryRequireQuery === true)")
    expect(reflect).toContain("let telemetryFinalRedirects = 0")
    expect(reflect).toContain("finalRedirects: telemetryFinalRedirects")
    for (const file of ["./run-plan-author.ts", "./run-plan-rewrite.ts", "../evolution/v3-actors.ts"] as const) {
      const src = readFileSync(new URL(file, import.meta.url), "utf-8")
      expect(src, `${file} 不应擅自接受 --v3-telemetry-require-query`).not.toContain("--v3-telemetry-require-query")
    }
  })
})

describe("--v3-cand-predicates opt-in 接线", () => {
  it("reflect 旗标进入已知集合、需要 --evolution-v3、并入 args 且透传提示词", () => {
    const reflect = readFileSync(new URL("./run-plan-reflect.ts", import.meta.url), "utf-8")
    expect(reflect).toContain('"--v3-cand-predicates"')
    expect(reflect).toContain('const v3CandPredicates = args.includes("--v3-cand-predicates")')
    expect(reflect).toContain("--v3-cand-predicates requires --evolution-v3")
    expect(reflect).toContain("...(v3CandPredicates ? { v3CandPredicates } : {})")
    expect(reflect).toContain("args.v3CandPredicates === true")
    // 未开启（false）时两条提示词路径都传 false ⇒ 与旧字节一致
    expect(reflect).toContain("args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
    // rewrite 仍不擅自接受该旗标（author 已按 opt-in 接线，见下方 describe）
    const rewrite = readFileSync(new URL("./run-plan-rewrite.ts", import.meta.url), "utf-8")
    expect(rewrite).not.toContain("--v3-cand-predicates")
  })

  it("author 旗标进入已知集合、需要 --evolution-v3、并入 args 且透传提示词", () => {
    const author = readFileSync(new URL("./run-plan-author.ts", import.meta.url), "utf-8")
    expect(author).toContain('"--v3-cand-predicates"')
    expect(author).toContain('const v3CandPredicates = args.includes("--v3-cand-predicates")')
    expect(author).toContain("--v3-cand-predicates requires --evolution-v3")
    expect(author).toContain("...(v3CandPredicates ? { v3CandPredicates } : {})")
    expect(author).toContain("args.v3CandPredicates === true ? { candPredicates: true }")
    expect(author).toContain("args.v3TelemetryPrompt === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
  })

  it("author parseArgs：缺省 undefined；只给旗标拒；--evolution-v3 + 旗标接受", () => {
    const argv = (...extra: readonly string[]): string[] => [
      "--deck", "ArcPyroFvFvJgQNBQEUBRAAYX0eAQAA8QAA", "--mirror", "--out", "output/x/plan.json", ...extra,
    ]
    expect(parseAuthorArgs(argv()).v3CandPredicates).toBeUndefined()
    expect(() => parseAuthorArgs(argv("--v3-cand-predicates"))).toThrow(/requires --evolution-v3/)
    const parsed = parseAuthorArgs(argv("--evolution-v3", "--v3-cand-predicates"))
    expect(parsed.v3CandPredicates).toBe(true)
    expect(parsed.evolutionV3).toBe(true)
  })
})

describe("--v3-then-fallbacks opt-in 接线", () => {
  it("reflect 旗标进入已知集合、需要 --evolution-v3、并入 args 且透传提示词", () => {
    const reflect = readFileSync(new URL("./run-plan-reflect.ts", import.meta.url), "utf-8")
    expect(reflect).toContain('"--v3-then-fallbacks"')
    expect(reflect).toContain('const v3ThenFallbacks = args.includes("--v3-then-fallbacks")')
    expect(reflect).toContain("--v3-then-fallbacks requires --evolution-v3")
    expect(reflect).toContain("...(v3ThenFallbacks ? { v3ThenFallbacks } : {})")
    expect(reflect).toContain("args.v3ThenFallbacks === true")
    expect(reflect).toContain("args.v3CandPredicates === true, args.v3ThenFallbacks === true)")
    const rewrite = readFileSync(new URL("./run-plan-rewrite.ts", import.meta.url), "utf-8")
    expect(rewrite).not.toContain("--v3-then-fallbacks")
  })
})
