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

import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { PLAN_METRIC_SCHEMA, type PlanMetricV1 } from "../metric-plan.js"
import {
  PLAN_METRIC_RECORDS_SCHEMA,
  computePlanMetricReport,
  type PlanMetricGameRecord,
  type PlanMetricRecordsFile,
  type PlanMetricReportV1,
} from "../metric-report.js"
import { computePlanId } from "../validate.js"
import {
  formatMetricReportReflectSection,
  loadMetricReportEvidenceForReflect,
  selectExtremeMetricSlices,
  validateMetricRecordsForReflect,
  validateMetricReportForReflect,
} from "./metric-report-section.js"

const PKG = fileURLToPath(new URL("../../../../", import.meta.url))
const FORBIDDEN_VERDICT_WORDS_RE = /\b(STRONG|CONTROLLABLE|KEEP|PRUNE)\b/

const createdDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeMetricDef(overrides: Partial<PlanMetricV1> = {}): PlanMetricV1 {
  return {
    schema: PLAN_METRIC_SCHEMA,
    id: "hp_adv_r1",
    planVersion: "GamePlanV2",
    layer: "general",
    view: "decision-side",
    checkpoint: { round: 1, at: "round-end" },
    direction: "higher",
    expression: { kind: "field", field: "self.active.hp" },
    ...overrides,
  }
}

function makeRecord(overrides: Partial<PlanMetricGameRecord> = {}): PlanMetricGameRecord {
  const rawSeed = overrides.rawSeed ?? 1
  const planSide = overrides.planSide ?? 0
  return {
    planId: "plan-a",
    planSha256: null,
    planVersion: "GamePlanV2",
    layer: "general",
    model: "test-model",
    deckCode: "DECK0",
    opponentPlanId: "opp-a",
    opponentGeneration: "r0",
    gameVersion: "v4.0.0",
    side: planSide,
    planSide,
    rawSeed,
    seedCluster: `cluster-${rawSeed % 4}`,
    deriveVersion: 1,
    seedPoolTag: "evidence",
    runDir: "/tmp/runs/vs-opp-a",
    gameDir: `game-${String(rawSeed).padStart(4, "0")}`,
    id: "hp_adv_r1",
    metricId: "m-hp-adv",
    expressionId: "e-hp-adv",
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: "higher",
    perspective: "player",
    transferable: true,
    status: "measured",
    value: 5,
    outcome: 1,
    rounds: 4,
    baselineFeatures: {
      hpDiff: 1,
      aliveCountDiff: 0,
      energyDiff: 0,
      summonCountDiff: 0,
      supportCountDiff: 0,
      handCountDiff: 0,
      diceTotal: 8,
    },
    ...overrides,
  }
}

function buildSampleReport(
  options: {
    readonly seedUse?: "evidence" | "rating" | "metric-confirmation" | "final-analysis"
    readonly perspective?: "player" | "omniscient"
    readonly transferable?: boolean
    readonly includeUnavailable?: boolean
  } = {},
): { report: PlanMetricReportV1; recordsFile: PlanMetricRecordsFile } {
  const metricSetId = "mset-step4-001"
  const perspective = options.perspective ?? "player"
  const transferable = options.transferable ?? (perspective === "player")
  const view = perspective === "omniscient" ? "omniscient" : "decision-side"
  const def = makeMetricDef({ view })
  const records: PlanMetricGameRecord[] = []
  for (let i = 0; i < 16; i++) {
    const planSide: 0 | 1 = i % 2 === 0 ? 0 : 1
    const isWin = (i % 4) < 2
    const outcome: 0 | 1 = isWin ? 1 : 0
    const baseValue = isWin ? 8 + (i % 3) : 2 + (i % 4)
    records.push(
      makeRecord({
        rawSeed: 100 + i,
        planSide,
        side: planSide,
        seedCluster: `cluster-${Math.floor(i / 2)}`,
        gameDir: `game-${String(i + 1).padStart(4, "0")}`,
        perspective,
        transferable,
        view,
        value: baseValue,
        outcome,
      }),
    )
  }
  if (options.includeUnavailable) {
    records.push(
      makeRecord({
        rawSeed: 999,
        planSide: 0,
        side: 0,
        seedCluster: "cluster-9",
        gameDir: "game-0999",
        perspective,
        transferable,
        view,
        status: "unavailable",
        value: null,
        reason: "slice-not-reached",
        outcome: 0,
        rounds: 1,
      }),
    )
  }
  const report = computePlanMetricReport({
    metricSetId,
    metrics: [def],
    records,
    options: {
      seedUse: options.seedUse ?? "evidence",
      phase: options.seedUse === "metric-confirmation" ? "confirmation" : "exploratory",
      generation: 1,
      poolId: "E-pool",
      replicates: 60,
    },
  })
  return {
    report,
    recordsFile: {
      schema: PLAN_METRIC_RECORDS_SCHEMA,
      metricSetId,
      records,
    },
  }
}

describe("Step 4: metric-report-section 校验、切片与渲染", () => {
  it("validateMetricReportForReflect 接受 player 可迁移 evidence / metric-confirmation，并拒绝 V/H 与全知指标", () => {
    const { report: evidenceReport } = buildSampleReport({ seedUse: "evidence" })
    expect(validateMetricReportForReflect(evidenceReport).metricSetId).toBe(evidenceReport.metricSetId)

    const { report: confirmReport } = buildSampleReport({ seedUse: "metric-confirmation" })
    expect(validateMetricReportForReflect(confirmReport).data.seedUse).toBe("metric-confirmation")

    const { report: ratingReport } = buildSampleReport({ seedUse: "rating" })
    expect(() => validateMetricReportForReflect(ratingReport)).toThrow(/seedUse=rating/)

    const { report: heldoutReport } = buildSampleReport({ seedUse: "final-analysis" })
    expect(() => validateMetricReportForReflect(heldoutReport)).toThrow(/seedUse=final-analysis/)

    const { report: omniReport } = buildSampleReport({ perspective: "omniscient", transferable: false })
    expect(() => validateMetricReportForReflect(omniReport)).toThrow(/allTransferable|omniscient/)

    const sneakyPerMetric: PlanMetricReportV1 = {
      ...evidenceReport,
      metrics: [
        {
          ...evidenceReport.metrics[0]!,
          perspective: "omniscient",
          transferable: false,
        },
      ],
    }
    expect(() => validateMetricReportForReflect(sneakyPerMetric)).toThrow(/omniscient|perspective/)
    expect(() => validateMetricReportForReflect({ ...evidenceReport, schema: "other/1" })).toThrow(/schema/)
  })

  it("validateMetricRecordsForReflect 严格校验 metricSetId、player/transferable 与禁止 V/H 池标签", () => {
    const { report, recordsFile } = buildSampleReport({ includeUnavailable: true })
    expect(validateMetricRecordsForReflect(recordsFile, report.metricSetId).records.length).toBe(recordsFile.records.length)

    expect(() => validateMetricRecordsForReflect(recordsFile, "wrong-set-id")).toThrow(/不匹配/)

    for (const tag of ["rating", "V", "heldout", "h", "final-analysis"]) {
      const tainted: PlanMetricRecordsFile = {
        ...recordsFile,
        records: [{ ...recordsFile.records[0]!, seedPoolTag: tag }],
      }
      expect(() => validateMetricRecordsForReflect(tainted, report.metricSetId), tag).toThrow(/seedPoolTag/)
    }

    const omniRec: PlanMetricRecordsFile = {
      ...recordsFile,
      records: [{ ...recordsFile.records[0]!, perspective: "omniscient", transferable: false }],
    }
    expect(() => validateMetricRecordsForReflect(omniRec, report.metricSetId)).toThrow(/非玩家视角/)

    const nonFiniteMeasured: PlanMetricRecordsFile = {
      ...recordsFile,
      records: [{ ...recordsFile.records[0]!, status: "measured", value: null }],
    }
    expect(() => validateMetricRecordsForReflect(nonFiniteMeasured, report.metricSetId)).toThrow(/measured/)
  })

  it("selectExtremeMetricSlices 按方向确定性挑选极端切片，剔除 unavailable 与平局", () => {
    const { report } = buildSampleReport()
    const baseEntry = report.metrics[0]!
    const poolRecords: PlanMetricGameRecord[] = [
      makeRecord({ rawSeed: 1, planSide: 0, gameDir: "game-0001", value: 9, outcome: 0 }),
      makeRecord({ rawSeed: 2, planSide: 0, gameDir: "game-0002", value: 12, outcome: 0 }),
      makeRecord({ rawSeed: 3, planSide: 1, gameDir: "game-0003", value: 12, outcome: 0 }),
      makeRecord({ rawSeed: 4, planSide: 0, gameDir: "game-0004", value: 1, outcome: 1 }),
      makeRecord({ rawSeed: 5, planSide: 0, gameDir: "game-0005", value: 3, outcome: 1 }),
      makeRecord({ rawSeed: 6, planSide: 0, gameDir: "game-0006", value: 100, outcome: 0.5 }),
      makeRecord({ rawSeed: 7, planSide: 0, gameDir: "game-0007", status: "unavailable", value: null, outcome: 0, reason: "slice-not-reached" }),
      makeRecord({ rawSeed: 8, planSide: 0, gameDir: "game-0008", status: "unavailable", value: null, outcome: 1, reason: "slice-not-reached" }),
    ]

    const higherA = selectExtremeMetricSlices(poolRecords, [baseEntry], { maxPerSide: 2 })
    const higherB = selectExtremeMetricSlices([...poolRecords].reverse(), [baseEntry], { maxPerSide: 2 })
    expect(higherA).toEqual(higherB)
    expect(higherA[0]?.favorableLosses.map((s) => s.rawSeed)).toEqual([2, 3])
    expect(higherA[0]?.unfavorableWins.map((s) => s.rawSeed)).toEqual([4, 5])

    const lowerEntry = {
      ...baseEntry,
      auc: { ...baseEntry.auc, direction: "lower" as const },
    }
    const lowerSlices = selectExtremeMetricSlices(poolRecords, [lowerEntry], { maxPerSide: 2 })
    expect(lowerSlices[0]?.favorableLosses.map((s) => s.rawSeed)).toEqual([1, 2])
    expect(lowerSlices[0]?.unfavorableWins.map((s) => s.rawSeed)).toEqual([5, 4])
  })

  it("loadMetricReportEvidenceForReflect + formatMetricReportReflectSection 确定性输出、暴露 unavailable 并绝不输出禁用词", async () => {
    const dir = await makeTempDir("metric-report-section-")
    const { report, recordsFile } = buildSampleReport({ includeUnavailable: true })
    const reportPath = join(dir, "metric-report.json")
    const recordsPath = join(dir, "metric-records.json")
    await writeFile(reportPath, JSON.stringify(report, null, 2), "utf-8")
    await writeFile(recordsPath, JSON.stringify(recordsFile, null, 2), "utf-8")

    const loaded = await loadMetricReportEvidenceForReflect({ reportPath })
    expect(loaded.recordsPath).toBe(recordsPath)
    const firstId = report.metrics[0]!.id
    expect(loaded.outcomeMeans[firstId]?.overallN).toBeGreaterThan(0)
    expect(loaded.outcomeMeans[firstId]?.winMean).not.toBeNull()
    expect(loaded.outcomeMeans[firstId]?.lossMean).not.toBeNull()
    expect(loaded.extremeSlices.length).toBe(1)
    expect(loaded.sidecarMeta.sliceCount).toBeGreaterThan(0)

    const md1 = formatMetricReportReflectSection(loaded)
    const md2 = formatMetricReportReflectSection(loaded)
    expect(md1).toBe(md2)
    expect(md1).toContain("# Metric report evidence")
    expect(md1).toContain("NOT a strength verdict")
    expect(md1).toContain("| mean (W vs L) |")
    expect(md1).toMatch(/\(W:\d+\.\d{2} \/ L:\d+\.\d{2}\)/)
    expect(md1).toContain("## How to use this metric report")
    expect(md1).toContain("Unavailable breakdown (unavailable records are never replaced with 0)")
    expect(md1).toContain("slice-not-reached=1")
    expect(md1).toContain("## Targeted game slices (extreme selection — NOT overall win rate)")
    expect(md1).toContain("Selection rule:")
    expect(md1).not.toMatch(FORBIDDEN_VERDICT_WORDS_RE)

    const standaloneDir = await makeTempDir("metric-report-norec-")
    const standaloneReportPath = join(standaloneDir, "metric-report.json")
    await writeFile(standaloneReportPath, JSON.stringify(report, null, 2), "utf-8")
    const noRecLoaded = await loadMetricReportEvidenceForReflect({ reportPath: standaloneReportPath })
    expect(noRecLoaded.recordsPath).toBeNull()
    expect(noRecLoaded.outcomeMeans).toEqual({})
    expect(noRecLoaded.extremeSlices).toEqual([])
    const noRecMd = formatMetricReportReflectSection(noRecLoaded)
    expect(noRecMd).toContain("| n/a |")
    expect(noRecMd).not.toContain("## Targeted game slices")
  })

  it("real CLI: 关闭 --metric-report 时逐字节不变；开启时注入报告；V/H/全知/单传 records 均在发包前 fail-fast", async () => {
    const dir = await makeTempDir("reflect-metric-cli-")
    const plan: GamePlanV1 = {
      version: "GamePlanV1",
      planId: "aa0000000001",
      parentPlanId: null,
      createdAt: "2026-01-01T00:00:00Z",
      author: "manual",
      context: {
        gameVersion: "v4.0.0",
        deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA",
        opponent: { kind: "unknown_deck" },
      },
      predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 1, then: { action_case: "useSkill" }, reason: "test fixture" }],
      fallback: { policy: "conservative" },
    }
    plan.planId = computePlanId(plan)
    const runDir = join(dir, "run-a")
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, "plan.side0.json"), JSON.stringify(plan))
    await writeFile(join(runDir, "summary.json"), JSON.stringify({
      gameVersion: "v4.0.0",
      planId: plan.planId,
      games: 2,
      wins: 1,
      losses: 1,
      draws: 0,
      winRate: 0.5,
      avgCoverage: 0.8,
      avgRounds: 6,
      fallbackRate: 0,
      perRuleHits: {},
      perRuleThenMiss: {},
      perGame: [
        { gameDir: "game-1", planSide: 0, winner: 0 },
        { gameDir: "game-2", planSide: 0, winner: 1 },
      ],
    }))

    const preload = join(dir, "stop-at-prompt.mjs")
    await writeFile(
      preload,
      String.raw`import fs from 'node:fs'; import fsp from 'node:fs/promises'; import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
const exists = fs.existsSync; fs.existsSync = (p) => !/(?:^|[\\/])\.env(?:$|\.)/.test(String(p)) && exists(p);
net.Socket.prototype.connect = () => process.exit(81);
globalThis.fetch = async (_url, init) => { if ((init?.method ?? 'GET') === 'GET') return Response.json({}, { status: 404 }); process.exit(82) };
const write = fsp.writeFile; fsp.writeFile = async (...args) => { await write(...args); if (String(args[0]).endsWith('.prompt.txt')) process.exit(27) }; syncBuiltinESMExports();`,
      "utf-8",
    )

    const { report: evReport, recordsFile: evRecords } = buildSampleReport({ seedUse: "evidence", includeUnavailable: true })
    const { report: ratingReport } = buildSampleReport({ seedUse: "rating" })
    const { report: omniReport } = buildSampleReport({ perspective: "omniscient", transferable: false })
    const evReportPath = join(dir, "ev-report.json")
    const evRecordsPath = join(dir, "ev-records.json")
    const ratingPath = join(dir, "rating-report.json")
    const omniPath = join(dir, "omni-report.json")
    await writeFile(evReportPath, JSON.stringify(evReport, null, 2))
    await writeFile(evRecordsPath, JSON.stringify(evRecords, null, 2))
    await writeFile(ratingPath, JSON.stringify(ratingReport, null, 2))
    await writeFile(omniPath, JSON.stringify(omniReport, null, 2))

    const runCli = async (extraFlags: string[], outName: string) => {
      const cliArgs = [
        join(PKG, "../config/bin/gnx.mjs"),
        "--import",
        pathToFileURL(preload).href,
        "src/runtime/plan-oneshot/cli/run-plan-reflect.ts",
        "--run-dir",
        runDir,
        "--side",
        "0",
        "--out",
        join(dir, outName),
        "--evidence",
        "engine-only",
        "--no-thinking",
        ...extraFlags,
      ]
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|TEMP|TMP|PATHEXT|COMSPEC|LOCALAPPDATA|APPDATA)$/i.test(k)),
      )
      try {
        const { stdout, stderr } = await promisify(execFile)(process.execPath, cliArgs, {
          cwd: PKG,
          encoding: "utf8",
          timeout: 60_000,
          env,
        })
        return { status: 0, stdout, stderr }
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string; killed?: boolean }
        if (e.killed || typeof e.code !== "number") throw err
        return { status: e.code, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }
      }
    }

    const baselineA = await runCli([], "base-a.json")
    const baselineB = await runCli([], "base-b.json")
    expect(baselineA.status).toBe(27)
    expect(baselineB.status).toBe(27)
    const promptBaseA = await readFile(join(dir, "base-a.json.prompt.txt"), "utf-8")
    const promptBaseB = await readFile(join(dir, "base-b.json.prompt.txt"), "utf-8")
    expect(promptBaseA).toBe(promptBaseB)
    expect(promptBaseA).not.toContain("# Metric report evidence")

    const withReport = await runCli(["--metric-report", evReportPath, "--metric-records", evRecordsPath], "with-report.json")
    expect(withReport.status).toBe(27)
    const promptWithReport = await readFile(join(dir, "with-report.json.prompt.txt"), "utf-8")
    expect(promptWithReport).toContain("# Metric report evidence")
    expect(promptWithReport).toContain(evReport.metricSetId)
    expect(promptWithReport).toContain("## Targeted game slices")
    expect(promptWithReport.replace(/\n\n# Metric report evidence[\s\S]*?never assume causal win-rate gain without plan:gate \/ plan:arena\./, "")).toBe(promptBaseA)

    const onlyRecords = await runCli(["--metric-records", evRecordsPath], "fail-only-rec.json")
    expect(onlyRecords.status).toBe(1)
    expect(onlyRecords.stderr).toContain("--metric-records 不能单独使用")

    const failRating = await runCli(["--metric-report", ratingPath], "fail-rating.json")
    expect(failRating.status).toBe(1)
    expect(failRating.stderr).toContain("seedUse=rating")

    const failOmni = await runCli(["--metric-report", omniPath], "fail-omni.json")
    expect(failOmni.status).toBe(1)
    expect(failOmni.stderr).toMatch(/allTransferable|omniscient/)
  }, 60_000)
})
