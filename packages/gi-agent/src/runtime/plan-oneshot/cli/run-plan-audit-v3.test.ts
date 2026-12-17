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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * `plan:audit-v3` CLI 的契约测试。
 *
 * 钉住四件事：
 * 1. **参数面是闭集**：未知 / 重复 / 缺值 / 混用 `--help` 一律拒，`usage:` 与
 *    `KNOWN_V3_CLAIM_AUDIT_FLAGS` 保持一致（docs 生成器靠这两处取旗标）；
 * 2. **只写两份报告**：`claims-audit.json` + `claims-audit.md`，不在输出目录里生成任何
 *    计划 / 训练产物（审计是旁路读数）；
 * 3. **拒绝落进训练产物目录**（`plans/` / `inputs/` / `battles/` / `training-summary.json`）；
 * 4. **源码层面不回注**：两个源文件都不 import `evolution/**` 或任何训练入口/对局端口。
 */

import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  KNOWN_V3_CLAIM_AUDIT_FLAGS,
  main,
  parseV3ClaimAuditArgs,
  runV3ClaimAuditCli,
  TRAINING_ARTIFACT_MARKERS,
  USAGE,
  v3ClaimAuditOutDirIssues,
  V3ClaimAuditUsageError,
} from "./run-plan-audit-v3.js"
import type { V3RuleSandboxResult, V3RuleSandboxRunner, V3RuleSandboxStepResult } from "../v3-rule-sandbox.js"
import { V3_CLAIM_AUDIT_SCHEMA } from "./v3-claim-audit.js"

const TEMP_DIRS: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  process.exitCode = undefined
  while (TEMP_DIRS.length > 0) {
    await rm(TEMP_DIRS.pop()!, { recursive: true, force: true })
  }
})

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  TEMP_DIRS.push(dir)
  return dir
}

function fakeSnap(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hp: [30, 30, 30],
    energy: [0, 0, 0],
    oppHp: [30, 30, 30],
    oppEnergy: [0, 0, 0],
    effects: [],
    dice: [4, 4, 8, 8, 8, 8, 8, 8],
    activeDefId: 1107,
    round: 1,
    ...over,
  }
}

/** 与沙盒新契约同形：`steps[0]` = 开局选人步，声明步从 `steps[1]` 开始 */
function fakeResult(): V3RuleSandboxResult {
  return {
    tool: "dry_run_opening",
    ok: true,
    steps: [
      {
        index: 0,
        round: 1,
        action: "chooseActive:1107",
        ok: true,
        paidDice: [],
        before: fakeSnap({ activeDefId: 1107 }),
        after: fakeSnap({ activeDefId: 1107 }),
        ruleKey: "global:1",
        intentKey: null,
        scriptKey: null,
        thenMiss: false,
        checkpointFail: false,
        executed: true,
        expectedAction: null,
        chosenAction: "chooseActive:1107",
        diverged: false,
        requiredCost: [],
        energyPaid: 0,
      },
      {
        index: 1,
        round: 1,
        action: "useSkill:11072",
        ok: true,
        paidDice: [4, 8, 8],
        before: fakeSnap({ energy: [0, 0, 0] }),
        after: fakeSnap({ energy: [1, 0, 0], dice: [8, 8, 8, 8, 8] }),
        ruleKey: "global:1",
        intentKey: null,
        scriptKey: null,
        thenMiss: false,
        checkpointFail: false,
        executed: true,
        expectedAction: "useSkill:11072",
        chosenAction: "useSkill:11072",
        diverged: false,
        requiredCost: [],
        energyPaid: 0,
      },
    ],
    requestedSteps: 1,
    playedRounds: 1,
    ended: "steps-exhausted",
    planArm: true,
    hand: [322012],
    dice: [4, 4, 8, 8, 8, 8, 8, 8],
    characters: [1107, 1407, 1104],
    r1EndDice: [8, 8, 8, 8, 8],
    r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
    thenMissKeys: [],
    checkpointFailKeys: [],
    guards: [],
  } as unknown as V3RuleSandboxResult
}

function fakeRunner(): { runner: V3RuleSandboxRunner, calls: string[] } {
  const calls: string[] = []
  const runner: V3RuleSandboxRunner = (input) => {
    calls.push(input.deckCode)
    return fakeResult()
  }
  return { runner, calls }
}

/** 一份最小可审计输入（来源与生产产物同形，数字是雷鹤的可验读数） */
function claimsInput(): Record<string, unknown> {
  return {
    schema: V3_CLAIM_AUDIT_SCHEMA,
    deckCode: "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA",
    gameVersion: "v6.3.0",
    ownHand: [322012],
    ownDice: [4, 4, 8, 8, 8, 8, 8, 8],
    draft: { version: "GamePlanV1", context: { deckCode: "x", gameVersion: "v6.3.0" }, rules: [] },
    arm: "tool",
    sources: [{
      kind: "route_compare",
      ref: "cli/run-07",
      payload: {
        sharedPrefix: [],
        mainAxis: {
          id: "route_a",
          actions: [{ kind: "useSkill", defId: 11072 }],
          r1Dice: { start: 8, shared: [], branch: [{ on: "申鹤 E", dice: 3 }], totalSpent: 3, end: 5 },
          r1EndEnergy: [{ characterDefId: 1107, energy: 1 }],
          rationale: "r",
          tradeoff: "t",
        },
        branches: [],
      },
    }],
    toolLog: {
      schema: "v3-sandbox-correction/1",
      records: [{ seq: 1, turn: 1, tool: "dry_run_opening", accepted: true, code: null, requestedSteps: 1, reportedSteps: 1, firstFailureIndex: null, detailRedacted: null, draftDigest: "d1", wallMs: 3 }],
      breaks: [],
    },
  }
}

// ── 参数面 ────────────────────────────────────────────────────────────────

describe("plan:audit-v3 参数面", () => {
  it("usage 与已知旗标集合同源", () => {
    for (const flag of KNOWN_V3_CLAIM_AUDIT_FLAGS) expect(USAGE).toContain(flag)
    expect(KNOWN_V3_CLAIM_AUDIT_FLAGS.has("--input")).toBe(true)
    expect(KNOWN_V3_CLAIM_AUDIT_FLAGS.has("--out")).toBe(true)
  })

  it("解析正常参数并 resolve 成绝对路径", () => {
    const parsed = parseV3ClaimAuditArgs(["--input", "claims.json", "--out", "audit/run-07"])
    expect(parsed.help).toBe(false)
    if (parsed.help) return
    expect(parsed.options.inputPath.endsWith("claims.json")).toBe(true)
    expect(parsed.options.inputPath.startsWith("/") || /^[A-Za-z]:/.test(parsed.options.inputPath)).toBe(true)
    expect(parsed.options.outDir).toContain("run-07")
  })

  it("--help 可单独出现，但不能与执行参数混用", () => {
    expect(parseV3ClaimAuditArgs(["--help"])).toEqual({ help: true })
    expect(() => parseV3ClaimAuditArgs(["--help", "--input", "a.json"])).toThrow(V3ClaimAuditUsageError)
    expect(() => parseV3ClaimAuditArgs(["--help", "-h"])).toThrow(/重复/)
  })

  it("拒绝未知 / 重复 / 缺值 / 位置参数", () => {
    expect(() => parseV3ClaimAuditArgs(["--input", "a.json", "--out", "o", "--verbose"])).toThrow(/未知参数/)
    expect(() => parseV3ClaimAuditArgs(["--input", "a.json", "--input", "b.json", "--out", "o"])).toThrow(/重复/)
    expect(() => parseV3ClaimAuditArgs(["--input", "--out", "o"])).toThrow(/缺少取值/)
    expect(() => parseV3ClaimAuditArgs(["claims.json", "--out", "o"])).toThrow(/未知参数/)
    expect(() => parseV3ClaimAuditArgs(["--input", "a.json"])).toThrow(/缺少 --out/)
    expect(() => parseV3ClaimAuditArgs(["--out", "o"])).toThrow(/缺少 --input/)
  })

  it("裸 -- 被忽略（与仓内其他 CLI 一致）", () => {
    const parsed = parseV3ClaimAuditArgs(["--", "--input", "a.json", "--out", "o"])
    expect(parsed.help).toBe(false)
  })
})

// ── 输出目录护栏 ──────────────────────────────────────────────────────────

describe("--out 护栏：审计不得落进训练产物目录", () => {
  it("路径里出现训练产物目录名即拒", async () => {
    for (const marker of TRAINING_ARTIFACT_MARKERS) {
      const issues = await v3ClaimAuditOutDirIssues(join("workspace", "runs", marker, "audit"))
      expect(issues.join(" ")).toContain(marker)
    }
  })

  it("目录里已有训练产物即拒", async () => {
    const dir = await tempDir("audit-out-guard-")
    await writeFile(join(dir, "training-summary.json"), "{}\n")
    const issues = await v3ClaimAuditOutDirIssues(dir)
    expect(issues.join(" ")).toContain("training-summary.json")

    const plain = await tempDir("audit-out-plain-")
    expect(await v3ClaimAuditOutDirIssues(plain)).toEqual([])
    expect(await v3ClaimAuditOutDirIssues(join(plain, "not-created-yet"))).toEqual([])
  })

  it("--out 指向文件而非目录即拒", async () => {
    const dir = await tempDir("audit-out-file-")
    const file = join(dir, "report.json")
    await writeFile(file, "{}\n")
    expect((await v3ClaimAuditOutDirIssues(file)).join(" ")).toContain("不是目录")
  })
})

// ── 端到端 ────────────────────────────────────────────────────────────────

describe("端到端：只写两份报告", () => {
  it("写出 claims-audit.json / claims-audit.md，且不生成任何计划/训练产物", async () => {
    const dir = await tempDir("audit-cli-")
    const inputPath = join(dir, "claims.json")
    await writeFile(inputPath, `${JSON.stringify(claimsInput(), null, 2)}\n`)
    const outDir = join(dir, "report")
    const stub = fakeRunner()

    const result = await runV3ClaimAuditCli(["--input", inputPath, "--out", outDir], { runSandbox: stub.runner })

    expect(stub.calls).toHaveLength(1)
    expect(result.report.channel).toBe("offline-audit")
    expect(result.report.feedsTraining).toBe(false)
    expect(result.report.totals.overall).toMatchObject({ match: 6, mismatch: 0, unavailable: 0 })
    expect(result.report.capabilities).toEqual({ usedDice: true, r1EndDice: true, r1EndEnergy: true })
    expect(result.report.tool.calls).toMatchObject({ available: true, total: 1 })

    const entries = (await readdir(outDir)).sort()
    expect(entries).toEqual(["claims-audit.json", "claims-audit.md"])

    const written = JSON.parse(await readFile(result.jsonPath, "utf8")) as { schema: string, channel: string, feedsTraining: boolean }
    expect(written).toMatchObject({ schema: "v3-claim-audit-report/1", channel: "offline-audit", feedsTraining: false })

    const markdown = await readFile(result.markdownPath, "utf8")
    expect(markdown).toContain("V3 离线声明审计")
    expect(markdown).toContain("`cost_total`")
    expect(markdown).toContain("Tool 臂（调用 / 修复 / 合法性代理 / 结构收敛，只从日志读）")
    expect(markdown).toContain("不可检说明")

    // 报告目录里没有计划 / 训练面
    for (const forbidden of ["plans", "inputs", "battles", "training-summary.json"]) {
      await expect(stat(join(outDir, forbidden))).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  it("重复执行覆盖同一份报告（审计可复查，不产生第二份口径）", async () => {
    const dir = await tempDir("audit-cli-rerun-")
    const inputPath = join(dir, "claims.json")
    await writeFile(inputPath, JSON.stringify(claimsInput()))
    const outDir = join(dir, "report")
    const stub = fakeRunner()
    await runV3ClaimAuditCli(["--input", inputPath, "--out", outDir], { runSandbox: stub.runner })
    const second = await runV3ClaimAuditCli(["--input", inputPath, "--out", outDir], { runSandbox: stub.runner })
    expect((await readdir(outDir)).sort()).toEqual(["claims-audit.json", "claims-audit.md"])
    expect(second.report.totals.overall.total).toBe(6)
  })

  it("输入不是 JSON 对象 / 读不到文件 ⇒ 用法错误（不写半份报告）", async () => {
    const dir = await tempDir("audit-cli-bad-")
    const outDir = join(dir, "report")

    const badJson = join(dir, "bad.json")
    await writeFile(badJson, "[]\n")
    await expect(runV3ClaimAuditCli(["--input", badJson, "--out", outDir])).rejects.toThrow(/顶层必须是 JSON 对象/)
    await expect(stat(outDir)).rejects.toMatchObject({ code: "ENOENT" })

    await expect(runV3ClaimAuditCli(["--input", join(dir, "missing.json"), "--out", outDir]))
      .rejects.toThrow(/读不了 --input/)
    await expect(stat(outDir)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("输入 schema 不合法 ⇒ 抛 V3ClaimAuditError 并逐条列出问题", async () => {
    const dir = await tempDir("audit-cli-schema-")
    const inputPath = join(dir, "claims.json")
    await writeFile(inputPath, JSON.stringify({ ...claimsInput(), schema: "v3-claim-audit/0" }))
    await expect(runV3ClaimAuditCli(["--input", inputPath, "--out", join(dir, "report")]))
      .rejects.toThrow(/审计输入不合法/)
  })

  it("main：--help 打印 usage；坏参数置非 0 退出码且不写报告", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    await main(["--help"])
    expect(log.mock.calls.flat().join("\n")).toContain("usage: plan:audit-v3")
    expect(process.exitCode).toBeUndefined()

    await main(["--input"])
    expect(process.exitCode).toBe(1)
    expect(error.mock.calls.flat().join("\n")).toContain("用法错误")
  })
})

// ── 旁路架构护栏 ──────────────────────────────────────────────────────────

describe("审计是旁路：源码不回注训练", () => {
  it("两个源文件都不 import 训练端口 / 对局入口", async () => {
    const files = ["./v3-claim-audit.ts", "./run-plan-audit-v3.ts"]
    // 注释里允许讨论"不回注"（本文件顶部就在讨论），所以先剥注释再扫代码
    const stripComments = (source: string): string => source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
    const forbidden = [
      "evolution/",
      "v3-cycle",
      "runV3Cycle",
      "runV3Games",
      "createV3Actors",
      "v3-evolution-loader",
      "v3-population",
    ]
    for (const file of files) {
      const code = stripComments(await readFile(new URL(file, import.meta.url), "utf8"))
      for (const token of forbidden) {
        expect(code.includes(token), `${file} 不应出现 ${token}`).toBe(false)
      }
    }
  })

  it("核心模块不做文件 IO（读写留在 CLI）", async () => {
    const code = await readFile(new URL("./v3-claim-audit.ts", import.meta.url), "utf8")
    expect(code.includes("node:fs")).toBe(false)
    expect(code.includes("node:path")).toBe(false)
  })

  it("报告与 CLI 都不产出可采纳的计划文件", async () => {
    const dir = await tempDir("audit-cli-noplan-")
    const inputPath = join(dir, "claims.json")
    await writeFile(inputPath, JSON.stringify(claimsInput()))
    const outDir = join(dir, "report")
    const stub = fakeRunner()
    const result = await runV3ClaimAuditCli(["--input", inputPath, "--out", outDir], { runSandbox: stub.runner })
    const written = JSON.parse(await readFile(result.jsonPath, "utf8")) as Record<string, unknown>
    expect(Object.keys(written)).not.toContain("plan")
    expect(Object.keys(written)).not.toContain("revisedPlan")
    expect(Object.keys(written)).not.toContain("portfolio")
    await mkdir(outDir, { recursive: true })
  })
})
