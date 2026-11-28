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
 * opening 候选授权通道的零件单测（零对局、零 LLM）：
 * - 预注册坐标与 argv（side 常量 / seedBase = 该代证据 seedBase / `--reuse-baseline` / 无 held-out 泄漏）；
 * - 报告与 blocked/failure 的身份校验、三态分类、**回退扫描**最新有效 attempt；
 * - 派生 reflect 输入（全新临时目录 + **复制** + 原子替换 + marker 逐文件 sha manifest；幂等复用）；
 * - 预算分账：探针独立 cap，不占全局 gamesHardCap；settle 按实际候选臂局数回填；
 * - 探针只属于 on 臂（planned 只数 on；off 不跑/不派生）；
 * - driver 阶段顺序与默认关闭（源码断言）。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { openingEntriesSha256Of } from "../../src/runtime/plan-oneshot/opening-candidate.js"
import { OPENING_PROBE_BLOCKED_SCHEMA, OPENING_PROBE_SCHEMA } from "../../src/runtime/plan-oneshot/opening-probe-contract.js"
import {
  assertDerivedPathsDistinct,
  classifyOpeningProbeAttempts,
  classifyOpeningProbeRun,
  derivedInputIssues,
  derivedSidecarPathOf,
  deriveReflectInput,
  OPENING_PROBE_OFF_ARM_STATUS,
  openingProbeArgvOf,
  openingProbeBlockedIssues,
  openingProbeExpectationOf,
  openingProbeReportIssues,
  openingProbeSeedCoverageOf,
  openingProbeRefOf,
  openingProbeSidecarNameOf,
  openingProbeStatusForArm,
  ROUTE_DERIVED_INPUT_MARKER,
  ROUTE_OPENING_PROBE_DERIVED_SCHEMA,
  ROUTE_OPENING_PROBE_SIDE,
} from "./route-strength-opening-probe.js"
import {
  buildRouteMatrix,
  heldoutBatchesOf,
  mergeRouteCharges,
  plannedOpeningProbeGames,
  routeChargeTotals,
  routeReservationRefusal,
  validateRouteOpeningProbe,
  validateRouteConfig,
  type RouteCharge,
  type RouteStrengthConfig,
} from "./route-strength-replicates-lib.js"

const baseConfig = JSON.parse(readFileSync(join(__dirname, "route-strength-replicates.config.json"), "utf8")) as RouteStrengthConfig

function probeConfig(over: Partial<NonNullable<RouteStrengthConfig["openingProbe"]>> = {}): RouteStrengthConfig {
  const config = structuredClone(baseConfig)
  config.openingProbe = { enabled: true, sections: ["chooseActive"], maxCandidates: 1, games: 2, traceSignatures: "lean", ...over }
  config.budget.openingProbeGamesHardCap = 1000
  return config
}

const config = probeConfig()
const units = buildRouteMatrix(config)
const onUnits = units.filter((unit) => unit.arm === "on")
const unit = units.find((candidate) => candidate.unitId === "A.on.k2.r2")!

function candidateEntries(label = "chooseActive-1209"): unknown[] {
  return [{ characterDefId: 1209, reason: `(plan:opening-probe candidate) ${label}` }]
}

function reportOf(over: Record<string, unknown> = {}, entries: unknown[] = candidateEntries()): Record<string, unknown> {
  return {
    version: OPENING_PROBE_SCHEMA,
    runDir: "runs/evidence",
    side: ROUTE_OPENING_PROBE_SIDE,
    planFile: "plans/parent.json",
    planId: "parent-plan-id",
    gameVersion: "v4.8.0",
    seedBase: unit.evidenceSeedBase,
    games: 2,
    seeds: [...unit.evidenceSeeds],
    baselineSource: "evidence-run",
    sections: ["chooseActive"],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    baseline: { profile: { games: 8, wins: 4, losses: 4, rows: [], cohorts: [], bases: [] }, coverage: [] },
    candidates: [{
      section: "chooseActive",
      label: "chooseActive-1209",
      value: "1209",
      planId: "candidate-arm-plan-id",
      runDir: "runs/chooseActive-1209",
      entries,
      entriesSha256: openingEntriesSha256Of(entries),
      flipGate: { key: "firstActiveDefId", flipped: 2, total: 2, rate: 1, passed: true },
      primary: { endpoint: "dealtR1", role: "primary", preferred: "higher", rationale: "r", pairs: [], n: 2, decisive: 2, pos: 2, neg: 0, zero: 0, mean: 1, median: 1, pOneSided: 0.25, ci: null, favourableToCandidate: true },
      secondary: [],
      verdict: "mechanism-shift",
      favourableToCandidate: true,
      verdictReason: "ok",
    }],
    endpointsTested: 1,
    alpha: 0.05,
    alphaAdjusted: 0.05 / 3,
    strengthReadout: { endpoint: "winner", n: 2, meanHalfScore: 0, sd: null, mde80HalfScore: null },
    guards: [],
    warnings: [],
    ...over,
  }
}

const expectation = openingProbeExpectationOf(config, unit, "parent-plan-id")

function blockedOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: OPENING_PROBE_BLOCKED_SCHEMA,
    version: OPENING_PROBE_SCHEMA,
    reason: "no-candidate",
    detail: "no mechanically enumerable opening candidate",
    side: ROUTE_OPENING_PROBE_SIDE,
    planId: "parent-plan-id",
    seedBase: unit.evidenceSeedBase,
    seeds: [...unit.evidenceSeeds],
    sections: ["chooseActive"],
    maxCandidates: 1,
    ...over,
  }
}

describe("预注册坐标与 argv（零对局）", () => {
  it("每代以当前 parent plan 为基线；seedBase = 该代证据 seedBase；side = 集中常量", () => {
    expect(ROUTE_OPENING_PROBE_SIDE).toBe(0)
    expect(expectation).toMatchObject({ parentPlanId: "parent-plan-id", side: ROUTE_OPENING_PROBE_SIDE, seedBase: unit.evidenceSeedBase, games: 2, maxCandidates: 1, sections: ["chooseActive"] })
    expect(expectation.seeds).toEqual(unit.evidenceSeeds)
  })

  it("r1/r2/r3 是不同 unit（不同 parent / seed 阶梯），探针身份随之不同", () => {
    const r1 = openingProbeExpectationOf(config, units.find((u) => u.unitId === "A.on.k2.r1")!, "parent-r0")
    const r3 = openingProbeExpectationOf(config, units.find((u) => u.unitId === "A.on.k2.r3")!, "parent-r2")
    expect(r1.parentPlanId).not.toBe(r3.parentPlanId)
    expect(r1.seedBase).not.toBe(r3.seedBase)
    expect(openingProbeRefOf(unit)).toBe("A.on.k2.r2:opening-probe")
  })

  it("argv 冻结：--side 由常量派生 / --reuse-baseline / 节与局数与上限来自配置；不泄漏 held-out", () => {
    const argv = openingProbeArgvOf({
      evidenceDir: "out/units/A.on.k2.r2/evidence/attempt-1",
      outDir: "out/units/A.on.k2.r2/opening-probe/attempt-1",
      parentPlanFile: "out/generations/A.on.k2/r1.json",
      expectation,
      concurrency: 3,
    })
    expect(argv.slice(0, 2)).toEqual(["--run-dir", "out/units/A.on.k2.r2/evidence/attempt-1"])
    expect(argv).toContain("--reuse-baseline")
    expect(argv[argv.indexOf("--side") + 1]).toBe(String(ROUTE_OPENING_PROBE_SIDE))
    expect(argv[argv.indexOf("--sections") + 1]).toBe("chooseActive")
    expect(argv[argv.indexOf("--games") + 1]).toBe("2")
    expect(argv[argv.indexOf("--max-candidates") + 1]).toBe("1")
    expect(argv[argv.indexOf("--seed-base") + 1]).toBe(String(unit.evidenceSeedBase))
    expect(argv[argv.indexOf("--trace-signatures") + 1]).toBe("lean")
    expect(argv[argv.indexOf("--plan") + 1]).toBe("out/generations/A.on.k2/r1.json")
    for (const batch of heldoutBatchesOf(config, unit)) {
      expect(argv).not.toContain(String(batch.seedBase))
      expect(argv).not.toContain(batch.opponentId)
    }
    expect(argv).not.toContain("--sidecar")
  })

  it("默认关闭 = 0 游戏、旧配置校验零变化；开启后只数 on 臂（18 unit）", () => {
    expect(plannedOpeningProbeGames(baseConfig)).toBe(0)
    expect(validateRouteOpeningProbe(baseConfig)).toEqual([])
    expect(validateRouteConfig(baseConfig)).toEqual([])
    expect(onUnits).toHaveLength(18)
    // 18 on unit × 1 候选 × 2 局 = 36
    expect(plannedOpeningProbeGames(config)).toBe(36)
    expect(validateRouteConfig(config)).toEqual([])
  })

  it("maxCandidates=3 / games=8：预注册上限 = 18 × 3 × 8 = 432，独立 cap 必须覆盖", () => {
    const wide = probeConfig({ maxCandidates: 3, games: 8 })
    expect(plannedOpeningProbeGames(wide)).toBe(432)
    const tight = structuredClone(wide)
    tight.budget.openingProbeGamesHardCap = 431
    expect(validateRouteConfig(tight).join(" ")).toContain("openingProbeGamesHardCap")
    tight.budget.openingProbeGamesHardCap = 432
    expect(validateRouteConfig(tight)).toEqual([])
    const widened = structuredClone(wide)
    widened.openingProbe = { ...wide.openingProbe!, sections: ["chooseActive", "mulligan"] as unknown as ["chooseActive"] }
    expect(validateRouteConfig(widened).join(" ")).toContain('sections must be exactly ["chooseActive"]')
    const tooFewGames = structuredClone(wide)
    tooFewGames.openingProbe = { ...wide.openingProbe!, games: 1 }
    expect(validateRouteConfig(tooFewGames).join(" ")).toContain("games must be an integer >= 2")
  })
})

describe("报告身份校验（有效产物可幂等恢复的判据）", () => {
  it("合法报告 ⇒ 零 issue", () => {
    expect(openingProbeReportIssues(reportOf(), expectation)).toEqual([])
  })

  it("身份不符（planId / side / seedBase / seeds / games / baselineSource）逐条点名", () => {
    const text = openingProbeReportIssues(reportOf({ planId: "stale", side: 1, seedBase: -1, seeds: [1, 2], games: 99, baselineSource: "fresh-arm" }), expectation).join("\n")
    expect(text).toContain("planId stale != parent parent-plan-id")
    expect(text).toContain("side 1 != 0")
    expect(text).toContain("seedBase -1")
    expect(text).toContain("seeds 1,2")
    expect(text).toContain("games 99 != 2")
    expect(text).toContain("baselineSource fresh-arm != evidence-run")
  })

  it("候选内容摘要必须存在且与 entries 自洽；候选 planId 不得复用父计划", () => {
    const tampered = reportOf()
    const candidates = tampered.candidates as Record<string, unknown>[]
    candidates[0]!.entries = [{ characterDefId: 1306, reason: "hand-edited" }]
    expect(openingProbeReportIssues(tampered, expectation).join("\n")).toContain("does not match its entries")
    const noDigest = reportOf()
    delete (noDigest.candidates as Record<string, unknown>[])[0]!.entriesSha256
    expect(openingProbeReportIssues(noDigest, expectation).join("\n")).toContain("entriesSha256 is missing")
    const notArray = reportOf()
    ;(notArray.candidates as Record<string, unknown>[])[0]!.entries = null
    expect(openingProbeReportIssues(notArray, expectation).join("\n")).toContain("entries must be an array")
    const sameParent = reportOf()
    ;(sameParent.candidates as Record<string, unknown>[])[0]!.planId = "parent-plan-id"
    expect(openingProbeReportIssues(sameParent, expectation).join("\n")).toContain("candidate arm's own planId")
  })

  it("entries=[]（清空该节）是合法受测内容，摘要自洽即通过；摘要不符仍拒绝", () => {
    expect(openingProbeReportIssues(reportOf({}, []), expectation)).toEqual([])
    const staleDigest = reportOf({}, [])
    ;(staleDigest.candidates as Record<string, unknown>[])[0]!.entriesSha256 = openingEntriesSha256Of([{ characterDefId: 1 }])
    expect(openingProbeReportIssues(staleDigest, expectation).join("\n")).toContain("does not match its entries")
  })

  it("seeds = 实际可读证据种子：子集有效（如实 low-n），越出预注册阶梯/重复/更多 ⇒ 拒绝", () => {
    const subset = reportOf({ seeds: [unit.evidenceSeeds[0], unit.evidenceSeeds[1]] })
    expect(openingProbeReportIssues(subset, expectation)).toEqual([])
    expect(openingProbeSeedCoverageOf(subset, expectation)).toMatchObject({ readable: 2, expected: 8, complete: false })
    expect(openingProbeSeedCoverageOf(reportOf(), expectation)).toMatchObject({ readable: 8, expected: 8, complete: true })
    expect(openingProbeReportIssues(reportOf({ seeds: [] }), expectation).join(String.fromCharCode(10))).toContain("seeds is missing/empty")
    expect(openingProbeReportIssues(reportOf({ seeds: [unit.evidenceSeeds[0], -1] }), expectation).join(String.fromCharCode(10))).toContain("not in the pre-registered evidence seed ladder")
    expect(openingProbeReportIssues(reportOf({ seeds: [unit.evidenceSeeds[0], unit.evidenceSeeds[0]] }), expectation).join(String.fromCharCode(10))).toContain("duplicated seeds")
    expect(openingProbeReportIssues(reportOf({ seeds: [...unit.evidenceSeeds, 999999] }), expectation).join(String.fromCharCode(10))).toContain("readable seeds > the pre-registered")
  })

  it("空候选 / 超上限 / 越界 section ⇒ 拒绝", () => {
    expect(openingProbeReportIssues(reportOf({ candidates: [] }), expectation).join("\n")).toContain("candidates is empty")
    const two = reportOf()
    const candidates = two.candidates as Record<string, unknown>[]
    candidates.push({ ...candidates[0], label: "chooseActive-1111" })
    expect(openingProbeReportIssues(two, expectation).join("\n")).toContain("> the pre-registered 1")
    const wrongSection = reportOf()
    ;(wrongSection.candidates as Record<string, unknown>[])[0]!.section = "reroll"
    expect(openingProbeReportIssues(wrongSection, expectation).join("\n")).toContain("is not one of the pre-registered sections")
  })
})

describe("blocked / failure 身份与三态分类", () => {
  it("blocked 身份：合法零 issue；planId / side / seedBase / sections / maxCandidates 不符逐条点名", () => {
    expect(openingProbeBlockedIssues(blockedOf(), expectation)).toEqual([])
    const text = openingProbeBlockedIssues(blockedOf({ planId: "stale", side: 1, seedBase: -1, seeds: [9], sections: ["mulligan"], maxCandidates: 9 }), expectation).join("\n")
    expect(text).toContain("planId stale")
    expect(text).toContain("side 1 != 0")
    expect(text).toContain("seedBase -1")
    expect(text).toContain("seeds 9")
    expect(text).toContain("sections")
    expect(text).toContain("maxCandidates 9")
    expect(openingProbeBlockedIssues("nope", expectation)).toEqual(["blocked record is not a JSON object"])
  })

  it("分类顺序：报告型失败优先，不因目录里有 blocked 文件被吞掉", () => {
    const failed = classifyOpeningProbeRun({ exitOk: false, reportIssues: ["planId stale != parent x"], blocked: blockedOf(), blockedIssues: [], output: "" })
    expect(failed.status).toBe("failed")
    expect(failed.reason).toContain("report exists but failed validation")
    expect(classifyOpeningProbeRun({ exitOk: true, reportIssues: [], blocked: blockedOf(), blockedIssues: [] }).status).toBe("ready")
  })

  it("无报告时：身份合法的 no-candidate ⇒ no-candidate；身份不符 ⇒ failed；无产物 ⇒ failed", () => {
    expect(classifyOpeningProbeRun({ exitOk: false, reportIssues: null, blocked: blockedOf(), blockedIssues: [], output: "boom" }).status).toBe("no-candidate")
    const mismatch = classifyOpeningProbeRun({ exitOk: false, reportIssues: null, blocked: blockedOf({ planId: "x" }), blockedIssues: ["planId x"], output: "" })
    expect(mismatch.status).toBe("failed")
    expect(mismatch.reason).toContain("does not match this run's pre-registered identity")
    const nothing = classifyOpeningProbeRun({ exitOk: false, reportIssues: null, blocked: null, output: "" })
    expect(nothing.status).toBe("failed")
    expect(nothing.reason).toContain("without a report or a blocked record")
  })

  it("回退扫描：无效的最新报告不遮蔽早前的有效报告（采用较早 attempt）", () => {
    const reading = classifyOpeningProbeAttempts({
      unitId: unit.unitId,
      expected: expectation,
      attempts: [
        { attempt: 2, report: reportOf({ planId: "stale" }), blocked: null, failure: null },
        { attempt: 1, report: reportOf(), blocked: null, failure: null },
      ],
    })
    expect(reading.status).toBe("ready")
    expect(reading.attempt).toBe(1)
    expect(reading.report).not.toBeNull()
  })

  it("回退扫描：最新失败记录（身份合法）⇒ failed；身份不符不遮蔽较早的有效 blocked", () => {
    const failureOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
      schema: "route-opening-probe-failure/1",
      status: "failed",
      reason: "boom",
      unitId: unit.unitId,
      attempt: 2,
      planId: "parent-plan-id",
      seedBase: unit.evidenceSeedBase,
      ...over,
    })
    const failed = classifyOpeningProbeAttempts({
      unitId: unit.unitId,
      expected: expectation,
      attempts: [{ attempt: 2, report: null, blocked: null, failure: failureOf() }],
    })
    expect(failed).toMatchObject({ status: "failed", attempt: 2, reason: "boom" })
    const shadowed = classifyOpeningProbeAttempts({
      unitId: unit.unitId,
      expected: expectation,
      attempts: [
        { attempt: 3, report: null, blocked: null, failure: failureOf({ attempt: 3, planId: "stale" }) },
        { attempt: 2, report: null, blocked: blockedOf(), failure: null },
      ],
    })
    expect(shadowed.status).toBe("no-candidate")
    expect(shadowed.attempt).toBe(2)
    expect(classifyOpeningProbeAttempts({ unitId: unit.unitId, expected: expectation, attempts: [] })).toMatchObject({ status: "pending", attempt: null })
  })
})

describe("派生 reflect 输入（复制 + 原子替换 + manifest；幂等）", () => {
  function writeFixture(root: string, files: ReadonlyMap<string, string>): void {
    for (const [path, text] of files) {
      const full = join(root, ...path.split("/"))
      mkdirSync(full.slice(0, full.lastIndexOf(process.platform === "win32" ? "\\" : "/")), { recursive: true })
      writeFileSync(full, text, "utf8")
    }
  }
  function fixtureEvidence(): { root: string; files: Map<string, string> } {
    const root = join(mkdtempSync(join(tmpdir(), "rs-probe-src-")), "evidence")
    const files = new Map<string, string>([
      ["plan.side0.json", JSON.stringify({ planId: "parent-plan-id" }) + String.fromCharCode(10)],
      ["summary.json", JSON.stringify({ games: 8 }) + String.fromCharCode(10)],
      ["game-0000/trace.json", JSON.stringify({ seed: 1 }) + String.fromCharCode(10)],
    ])
    writeFixture(root, files)
    return { root, files }
  }
  function treeSnapshot(root: string): Map<string, string> {
    const out = new Map<string, string>()
    const walk = (dir: string, prefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const relPath = prefix === "" ? entry.name : `${prefix}/${entry.name}`
        if (entry.isDirectory()) { walk(join(dir, entry.name), relPath); continue }
        out.set(relPath, createHash("sha256").update(readFileSync(join(dir, entry.name))).digest("hex"))
      }
    }
    walk(root, "")
    return out
  }
  function optionsOf(root: string, destDir: string, reportPath: string, over: Record<string, unknown> = {}): Parameters<typeof deriveReflectInput>[0] {
    return {
      sourceDir: root,
      destDir,
      side: ROUTE_OPENING_PROBE_SIDE,
      reportPath,
      sourceAttempt: 1,
      identity: { unitId: "A.on.k2.r2", generation: 2, parentPlanId: "parent-plan-id", attempt: 1 },
      ...over,
    }
  }
  function reportFileOf(work: string): string {
    const path = join(work, "opening-probe.json")
    writeFileSync(path, JSON.stringify(reportOf()), "utf8")
    return path
  }

  it("派生目录 = 只读 evidence 的**复制** + 旁档 + 逐文件 sha manifest；原始目录字节不变", () => {
    const { root } = fixtureEvidence()
    const before = treeSnapshot(root)
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out-"))
    const dest = join(work, "unit", "reflect-input")
    const reportPath = reportFileOf(work)
    const result = deriveReflectInput(optionsOf(root, dest, reportPath))
    expect(result.action).toBe("created")
    expect(result.copied).toBe(4) // 3 evidence files + sidecar
    expect(result.replaced).toBe(false)
    expect(result.sidecarPath).toBe(derivedSidecarPathOf(dest, 0))
    expect(existsSync(join(dest, openingProbeSidecarNameOf(0)))).toBe(true)
    const marker = JSON.parse(readFileSync(join(dest, ROUTE_DERIVED_INPUT_MARKER), "utf8")) as Record<string, unknown>
    expect(marker).toMatchObject({ schema: ROUTE_OPENING_PROBE_DERIVED_SCHEMA, side: ROUTE_OPENING_PROBE_SIDE, sourceAttempt: 1 })
    const files = marker.files as { path: string; sha256: string }[]
    expect(files.map((file) => file.path)).toEqual(["game-0000/trace.json", "plan.side0.json", "summary.json"])
    expect(treeSnapshot(root)).toEqual(before)
  })

  it("复制而不共享 inode：改派生文件不会改到原始 evidence", () => {
    const { root } = fixtureEvidence()
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out-"))
    const dest = join(work, "reflect-input")
    const reportPath = reportFileOf(work)
    deriveReflectInput(optionsOf(root, dest, reportPath))
    const sourcePath = join(root, "summary.json")
    const destPath = join(dest, "summary.json")
    const sourceBefore = readFileSync(sourcePath, "utf8")
    writeFileSync(destPath, "{\"games\":0}", "utf8")
    expect(readFileSync(sourcePath, "utf8")).toBe(sourceBefore)
    expect(derivedInputIssues(dest, optionsOf(root, dest, reportPath)).join("\n")).toContain("does not match its manifest")
  })

  it("幂等复用：同输入 ⇒ reused（不重写）；旧克隆残留 ⇒ 整体替换且不留旧文件", () => {
    const { root } = fixtureEvidence()
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out2-"))
    const reportPath = reportFileOf(work)
    const dest = join(work, "reflect-input")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath)).action).toBe("created")
    const sidecarMtime = statSync(join(dest, openingProbeSidecarNameOf(0))).mtimeMs
    expect(deriveReflectInput(optionsOf(root, dest, reportPath))).toMatchObject({ action: "reused", copied: 0 })
    expect(statSync(join(dest, openingProbeSidecarNameOf(0))).mtimeMs).toBe(sidecarMtime)
    writeFileSync(join(dest, "stale-from-r1.txt"), "old", "utf8")
    expect(derivedInputIssues(dest, optionsOf(root, dest, reportPath)).join("\n")).toContain("outside the manifest")
    const rebuilt = deriveReflectInput(optionsOf(root, dest, reportPath))
    expect(rebuilt).toMatchObject({ action: "created", replaced: true })
    expect(existsSync(join(dest, "stale-from-r1.txt"))).toBe(false)
  })

  it("source 变化 / sourceAttempt 变化 ⇒ 不复用（重建），不会混代", () => {
    const { root } = fixtureEvidence()
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out3-"))
    const reportPath = reportFileOf(work)
    const dest = join(work, "reflect-input")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath)).action).toBe("created")
    writeFileSync(join(root, "summary.json"), JSON.stringify({ games: 9 }), "utf8")
    expect(derivedInputIssues(dest, optionsOf(root, dest, reportPath)).join("\n")).toContain("source file summary.json changed")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath)).action).toBe("created")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath, { sourceAttempt: 2 })).action).toBe("created")
  })

  it("source 自带同名旁档：不克隆、dest 旁档仍为已校验报告，且不会每次重建", () => {
    const { root } = fixtureEvidence()
    const sourceSidecar = join(root, openingProbeSidecarNameOf(0))
    writeFileSync(sourceSidecar, JSON.stringify({ version: "OpeningProbeV1", stale: 1 }), "utf8")
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out5-"))
    const reportPath = reportFileOf(work)
    const dest = join(work, "reflect-input")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath))).toMatchObject({ action: "created", replaced: false })
    const marker = JSON.parse(readFileSync(join(dest, ROUTE_DERIVED_INPUT_MARKER), "utf8")) as {
      files: { path: string }[]
      sourceSidecarSha256: string | null
    }
    expect(marker.files.map((file) => file.path)).not.toContain(openingProbeSidecarNameOf(0))
    expect(marker.sourceSidecarSha256).toBe(createHash("sha256").update(readFileSync(sourceSidecar)).digest("hex"))
    // dest 的旁档 = 已校验的探针报告，而不是 source 里的旧旁档
    expect(readFileSync(join(dest, openingProbeSidecarNameOf(0)), "utf8")).toBe(readFileSync(reportPath, "utf8"))
    // 同输入再派生 ⇒ reused（修复前：sidecar 名使文件集合恒不匹配，每次重跑都会重建）
    expect(deriveReflectInput(optionsOf(root, dest, reportPath))).toMatchObject({ action: "reused", copied: 0 })
    // source 自带的旁档变了 ⇒ 身份失配 ⇒ 重建；仍不克隆它
    writeFileSync(sourceSidecar, JSON.stringify({ version: "OpeningProbeV1", stale: 2 }), "utf8")
    expect(derivedInputIssues(dest, optionsOf(root, dest, reportPath)).join(String.fromCharCode(10))).toContain("source directory's own opening-probe sidecar changed")
    expect(deriveReflectInput(optionsOf(root, dest, reportPath)).action).toBe("created")
    expect(readFileSync(join(dest, openingProbeSidecarNameOf(0)), "utf8")).toBe(readFileSync(reportPath, "utf8"))
  })

  it("路径守卫：source/dest 重叠拒绝；报告位于 dest 内拒绝", () => {
    const root = mkdtempSync(join(tmpdir(), "rs-probe-guard-"))
    expect(() => assertDerivedPathsDistinct(root, root)).toThrow(/overlap/)
    expect(() => assertDerivedPathsDistinct(root, join(root, "sub"))).toThrow(/overlap/)
    const work = mkdtempSync(join(tmpdir(), "rs-probe-out4-"))
    const dest = join(work, "reflect-input")
    mkdirSync(dest, { recursive: true })
    const inside = join(dest, "opening-probe.json")
    writeFileSync(inside, "{}", "utf8")
    expect(() => deriveReflectInput(optionsOf(root, dest, inside))).toThrow(/inside the destination/)
  })
})

describe("独立预算账（探针不占全局 gamesHardCap；settle 回填实际局数）", () => {
  function charge(over: Partial<RouteCharge> = {}): RouteCharge {
    return {
      chargeId: "opening-probe:A.on.k2.r2:opening-probe:attempt-1",
      kind: "opening-probe",
      ref: "A.on.k2.r2:opening-probe",
      unitId: "A.on.k2.r2",
      attempt: 1,
      startedAt: "2026-10-28T00:00:00.000Z",
      sessions: 0,
      games: 24,
      responsesPlanned: 0,
      reserved: true,
      ...over,
    }
  }

  it("未结算 = 预留上界；settle 回填实际局数（含 0）；evidence 账不受影响", () => {
    const reserved = mergeRouteCharges([charge()])
    expect(routeChargeTotals(reserved).openingProbeGamesUsed).toBe(24)
    expect(routeChargeTotals(reserved).gamesUsed).toBe(0)
    const settled = mergeRouteCharges([charge(), { ...charge(), settled: true, games: 8, measured: true, responses: 0 }])
    expect(routeChargeTotals(settled)).toMatchObject({ openingProbeGamesUsed: 8, gamesUsed: 0, sessionsUsed: 0, responsesUsed: 0 })
    const noneRun = mergeRouteCharges([charge(), { ...charge(), settled: true, games: 0, measured: true, responses: 0 }])
    expect(routeChargeTotals(noneRun).openingProbeGamesUsed).toBe(0)
    const unproven = mergeRouteCharges([charge(), { ...charge(), settled: true, measured: true, responses: 0 }])
    expect(routeChargeTotals(unproven).openingProbeGamesUsed).toBe(24)
  })

  it("全局 gamesHardCap 只算 evidence/held-out；探针只受 openingProbeGamesHardCap", () => {
    const evidence = charge({ chargeId: "evidence:x", kind: "evidence", ref: "x:evidence", games: 8, unitId: "x" })
    const entries = mergeRouteCharges([evidence])
    const tight = structuredClone(config)
    tight.budget.gamesHardCap = 8
    tight.budget.openingProbeGamesHardCap = 4
    expect(routeReservationRefusal(tight, entries, { games: 1, kind: "evidence" })).toContain("game hard cap")
    expect(routeReservationRefusal(tight, entries, { games: 4, kind: "opening-probe" })).toBeNull()
    expect(routeReservationRefusal(tight, entries, { games: 5, kind: "opening-probe" })).toContain("opening-probe game cap")
    const probeUsed = mergeRouteCharges([evidence, charge({ games: 4 })])
    expect(routeReservationRefusal(tight, probeUsed, { games: 1, kind: "opening-probe" })).toContain("opening-probe game cap")
    expect(routeReservationRefusal(tight, probeUsed, { games: 0, kind: "evidence" })).toBeNull()
  })
})

describe("summary/state 的探针状态：off 臂显式 n/a（不显示 pending）", () => {
  it("openingProbeStatusForArm：on 透传实际状态，off 恒为 n/a", () => {
    expect(OPENING_PROBE_OFF_ARM_STATUS).toBe("n/a")
    expect(openingProbeStatusForArm("on", "ready")).toBe("ready")
    expect(openingProbeStatusForArm("on", "pending")).toBe("pending")
    expect(openingProbeStatusForArm("off", "pending")).toBe("n/a")
    expect(openingProbeStatusForArm("off", "ready")).toBe("n/a")
  })

  it("driver 的 summary/state 对 off 落 n/a（源码断言）", () => {
    const source = readFileSync(join(__dirname, "route-strength-replicates.ts"), "utf8")
    expect(source).toContain("probeArmOf(unit) ? openingProbeStateOf(unit).status : OPENING_PROBE_OFF_ARM_STATUS")
    expect(source).toContain("probeArmOf(unit) ? openingProbeRecordOf(unit) : { status: OPENING_PROBE_OFF_ARM_STATUS }")
    expect(source).not.toContain("units.filter((unit) => probeArmOf(unit)).map((unit) => [unit.unitId, openingProbeStateOf(unit).status])")
  })
})

describe("driver 阶段顺序 / on-only / 默认关闭（源码断言）", () => {
  const source = readFileSync(join(__dirname, "route-strength-replicates.ts"), "utf8")

  it("stageAll 的顺序是 evidence → opening-probe → reflect", () => {
    const evidence = source.indexOf('await runBatchStage("evidence", generation)')
    const probe = source.indexOf("await runOpeningProbeStage(generation)")
    const reflect = source.indexOf("await runReflectStage(generation)")
    expect(probe).toBeGreaterThan(evidence)
    expect(reflect).toBeGreaterThan(probe)
  })

  it("默认关闭即早退；探针阶段只遍历 on 臂", () => {
    const start = source.indexOf("async function runOpeningProbeStage")
    const end = source.indexOf("// ── stages ──")
    const body = source.slice(start, end)
    expect(body).toContain("if (!openingProbeEnabled()) return []")
    expect(body.indexOf("if (!openingProbeEnabled()) return []")).toBeLessThan(body.indexOf("reserve("))
    expect(body).toContain("probeArmOf(candidate)")
    // off 臂不派生、不注入
    expect(source).toContain("if (!openingProbeEnabled() || !probeArmOf(unit)) return rel(evidenceOutDir)")
  })

  it("reflect run-dir：on + 合法探针 ⇒ 派生目录（preflight 的 projection 同一判据），否则原始 evidence", () => {
    expect(source).toContain("const runDir = reflectRunDirFor(unit, evidence.outDir)")
    expect(source).toContain("reflectRunDir: probeReflectRunDirOf(unit, paths.evidenceDir)")
    expect(source).toContain('return state.status === "ready" ? rel(reflectInputDirOf(unit)) : rel(evidenceOutDir)')
  })

  it("settle 回填实际局数；no-candidate 不 push 实验失败；不伪造强度/健康结论", () => {
    const start = source.indexOf("async function runOpeningProbeStage")
    const end = source.indexOf("// ── stages ──")
    const body = source.slice(start, end)
    expect(body).toContain("probeActualGamesOf({")
    expect(body).toContain('candidateCount: classified.status === "ready" ? reportCandidateCount : null')
    expect(body).toContain("...(actualGames !== undefined ? { games: actualGames } : {})")
    expect(body).toContain("classifyOpeningProbeRun")
    expect(body).toContain("if (classified.status !== \"ready\")")
    const classifyBlock = body.slice(body.indexOf("if (classified.status !== \"ready\")"))
    expect(classifyBlock.slice(0, classifyBlock.indexOf("settle("))).not.toContain("failures.push")
  })

  it("side 只从集中常量派生（driver 断言 + 不散落字面量 side: 0）", () => {
    expect(source).toContain("if (expectation.side !== ROUTE_OPENING_PROBE_SIDE) throw new Error")
    expect(source).toContain("side: ROUTE_OPENING_PROBE_SIDE,")
    expect(source).not.toContain("side: 0,")
  })
})

describe("纵向顺序：evidence 延迟封存 → probe 读满 → 2/8 封存 → reflect", () => {
  const source = readFileSync(join(__dirname, "route-strength-replicates.ts"), "utf8")

  it("probe-enabled on 单元的 evidence storage 延迟到 probe 之后（同一 2/8 抽样与预算）", () => {
    const start = source.indexOf("async function runBatchAllowed")
    const end = source.indexOf("// ── reflect gate and publication")
    const body = source.slice(start, end)
    expect(source).toContain("function deferEvidenceStorage(unit: RouteUnit): boolean")
    expect(source).toContain('const deferStorage = batch.kind === "evidence"')
    expect(source).toContain("runBatch(batch, { deferStorage })")
    expect(body).toContain("storage archival deferred until the opening-probe has read the full evidence ladder")
    expect(body).toContain("done+storage-deferred(post-probe)")
    // 仍然只用 archiveEvidenceBatch（固定 2/8 抽样、原磁盘预算），没有为 probe 改留存策略
    expect(source).toContain("await ensureBatchStorage(batch, reading)")
    expect(source).not.toContain("retainedTraceGames = 8")
  })

  it("探针读完后再封存、再派生；低 n 明示；未封存的 on 臂拒绝 reflect（不静默回退）", () => {
    const start = source.indexOf("async function runOpeningProbeStage")
    const end = source.indexOf("// ── stages ──")
    const body = source.slice(start, end)
    const archiveAt = body.indexOf("const archiveFailure = await archiveDeferredEvidence(unit)")
    const deriveAt = body.indexOf('if (classified.status === "ready" && archiveFailure === null) reflectRunDirFor')
    expect(archiveAt).toBeGreaterThan(-1)
    expect(deriveAt).toBeGreaterThan(archiveAt)
    expect(body).toContain("low-n")
    expect(body).toContain("archiveDeferredEvidence(unit)")
    expect(source).toContain("evidence storage is not sealed (2/8 archival)")
    expect(source).toContain("refusing reflect instead of silently reading unarchived traces")
  })
})
