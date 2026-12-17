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
 * `plan:metric-report`（`cli/run-plan-metric-report.ts` + `cli/metric-evidence-io.ts`）真实引擎端到端测试。
 */

import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, deriveGameSeeds, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { loadPlanWithValidation, runPlanBatch } from "../batch-runner.js"
import { computePlanId } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "../game-plan-v2.js"
import { SEED_POOLS_SCHEMA, type SeedPoolsV1 } from "../seed-pools.js"
import { PLAN_METRIC_SCHEMA, PLAN_METRIC_SET_SCHEMA, type PlanMetricSetV1 } from "../metric-plan.js"
import { PLAN_METRIC_RECORDS_SCHEMA, PLAN_METRIC_REPORT_SCHEMA } from "../metric-report.js"
import { parseMetricReportArgs, runPlanMetricReportCli } from "./run-plan-metric-report.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const data = getData(CURRENT_VERSION)

function makeV2Plan(overrides: Partial<GamePlanV2> = {}): GamePlanV2 {
  const base: Omit<GamePlanV1, "version"> = {
    planId: "cli-metric-v2",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["test"] },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "火骰与万能" }],
    },
    phases: [],
    rules: [
      { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束" },
    ],
    fallback: { policy: "conservative" },
  }
  const intents: PlanIntentV2[] = [
    {
      id: "setup",
      entry_priority: 100,
      entry_when: [],
      horizon: { min: 1 },
      success_when: [{ field: "round", op: ">=", value: 4 }],
      rules: [
        {
          priority: 5,
          when: [],
          then: { action_case: "useSkill", skill_type: "elemental_skill" },
          sets: ["r1Setup"],
          reason: "setup 战技",
        },
      ],
    },
  ]
  const plan: GamePlanV2 = { ...base, version: "GamePlanV2", intents, ...overrides }
  return { ...plan, planId: computePlanId(plan) }
}

/** 递归收集目录下所有文件的相对路径与 sha256（验证只读性） */
function directoryDigestSnapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (cur: string, relPrefix: string) => {
    for (const ent of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      const full = join(cur, ent.name)
      if (ent.isDirectory()) walk(full, rel)
      else out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex")
    }
  }
  walk(dir, "")
  return out
}

describe("plan:metric-report CLI: 参数解析与只读端到端生成", () => {
  it("parseMetricReportArgs 拒绝未知旗标与缺少必填参数", () => {
    expect(() => parseMetricReportArgs(["--unknown-flag", "1"])).toThrow(/unknown flag/)
    expect(() => parseMetricReportArgs(["--metrics", "m.json", "--out-dir", "o"])).toThrow(/--run-dir/)
    expect(() => parseMetricReportArgs(["--run-dir", "r", "--out-dir", "o", "--phase", "bad"])).toThrow(/--phase/)
  })

  it("真实引擎批跑 → 两份相同参数生成逐字节一致产物、不触碰输入目录，且支持配对干预与种子池门禁", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cli-metric-report-"))
    try {
      const basePlan = makeV2Plan()
      const candPlan = makeV2Plan({
        opening: {
          chooseActive: [{ characterDefId: deck0.characters[1]!, reason: "换二号位开局对照" }],
          mulligan: [],
          reroll: [{ keepElements: ["hydro", "omni"], reason: "水骰" }],
        },
      })
      const basePlanFile = join(dir, "base.v2.json")
      const candPlanFile = join(dir, "cand.v2.json")
      writeFileSync(basePlanFile, JSON.stringify(basePlan, null, 2), "utf-8")
      writeFileSync(candPlanFile, JSON.stringify(candPlan, null, 2), "utf-8")

      const runSeeds = [19101, 19102, 19103, 19104]
      const baseRunDir = join(dir, "run-base")
      const candRunDir = join(dir, "run-cand")
      const evidenceTag = {
        poolId: "E1",
        pool: "evidence" as const,
        deriveVersion: 1,
        frozenAt: "2026-12-01T00:00:00.000Z",
      }

      await runPlanBatch({
        plan: await loadPlanWithValidation(basePlanFile),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: runSeeds.length * 2,
        seedBase: runSeeds[0]!,
        seeds: runSeeds,
        seedPool: evidenceTag,
        alternateFirstPlayer: true,
        seatPairs: true,
        outDir: baseRunDir,
        captureBoundarySnapshots: true,
      }, data)

      await runPlanBatch({
        plan: await loadPlanWithValidation(candPlanFile),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: runSeeds.length * 2,
        seedBase: runSeeds[0]!,
        seeds: runSeeds,
        seedPool: evidenceTag,
        alternateFirstPlayer: true,
        seatPairs: true,
        outDir: candRunDir,
        captureBoundarySnapshots: true,
      }, data)

      const metricSet: PlanMetricSetV1 = {
        schema: PLAN_METRIC_SET_SCHEMA,
        metrics: [
          {
            schema: PLAN_METRIC_SCHEMA,
            id: "r1_active_hp",
            planVersion: "GamePlanV2",
            layer: "",
            checkpoint: { round: 1, at: "round-end" },
            view: "decision-side",
            direction: "higher",
            expression: { kind: "field", field: "self.active.hp" },
          },
          {
            schema: PLAN_METRIC_SCHEMA,
            id: "r1_dealt",
            planVersion: "GamePlanV2",
            layer: "",
            checkpoint: { round: 1, at: "round-end" },
            view: "decision-side",
            direction: "higher",
            expression: { kind: "mechanic", endpoint: "dealtR1" },
          },
        ],
      }
      const metricsPath = join(dir, "metrics.json")
      writeFileSync(metricsPath, JSON.stringify(metricSet, null, 2), "utf-8")

      // 记录 CLI 运行前所有输入目录文件指纹
      const beforeBaseSnap = directoryDigestSnapshot(baseRunDir)
      const beforeCandSnap = directoryDigestSnapshot(candRunDir)

      const outA = join(dir, "out-a")
      const outB = join(dir, "out-b")

      const commonArgs = [
        "--run-dir", baseRunDir,
        "--candidate-run-dir", candRunDir,
        "--metrics", metricsPath,
        "--side", "0",
        "--phase", "exploratory",
        "--seed-use", "evidence",
        "--cluster-by-seed",
        "--replicates", "80",
        "--seed", "20261201",
      ]

      const resA = await runPlanMetricReportCli(parseMetricReportArgs([...commonArgs, "--out-dir", outA]))
      const resB = await runPlanMetricReportCli(parseMetricReportArgs([...commonArgs, "--out-dir", outB]))

      // 1) 同输入产出逐字节一致
      expect(await readFile(resA.outFiles.recordsPath, "utf-8")).toBe(await readFile(resB.outFiles.recordsPath, "utf-8"))
      expect(await readFile(resA.outFiles.reportJsonPath, "utf-8")).toBe(await readFile(resB.outFiles.reportJsonPath, "utf-8"))
      expect(await readFile(resA.outFiles.reportMdPath, "utf-8")).toBe(await readFile(resB.outFiles.reportMdPath, "utf-8"))

      // 2) 输入 run 目录只读不改
      expect(directoryDigestSnapshot(baseRunDir)).toEqual(beforeBaseSnap)
      expect(directoryDigestSnapshot(candRunDir)).toEqual(beforeCandSnap)

      expect(resA.recordsFile.schema).toBe(PLAN_METRIC_RECORDS_SCHEMA)
      expect(resA.report.schema).toBe(PLAN_METRIC_REPORT_SCHEMA)
      expect(resA.report.data.games).toBe(8)
      expect(resA.report.data.records).toBe(16)
      expect(resA.report.coverage.allTransferable).toBe(true)

      const hpMetric = resA.report.metrics.find((m) => m.id === "r1_active_hp")!
      expect(hpMetric.intervention).not.toBeNull()
      expect(hpMetric.intervention?.pairsTotal).toBe(8)
      expect(hpMetric.intervention?.changedDecisionRate).not.toBeNull()

      // 3) E/V/H 访问校验：evidence 模式拒绝 heldout；metric-confirmation 拒绝碰撞种子池、放行不相交池
      const heldoutDir = join(dir, "run-heldout")
      await runPlanBatch({
        plan: await loadPlanWithValidation(basePlanFile),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 99101,
        seeds: [99101],
        seedPool: { poolId: "H1", pool: "heldout", deriveVersion: 1, frozenAt: "2026-12-01T00:00:00.000Z" },
        outDir: heldoutDir,
      }, data)

      await expect(
        runPlanMetricReportCli(
          parseMetricReportArgs([
            "--run-dir", heldoutDir,
            "--metrics", metricsPath,
            "--out-dir", join(dir, "out-blocked"),
            "--seed-use", "evidence",
          ]),
        ),
      ).rejects.toThrow(/heldout/)

      // 构造 E1 含 19101 的 SeedPoolsV1 ⇒ metric-confirmation 必须拒绝 baseRunDir，但放行不重合的 disjointPools
      const collidingPools: SeedPoolsV1 = {
        schema: SEED_POOLS_SCHEMA,
        deriveVersion: 1,
        frozenAt: "2026-12-01T00:00:00.000Z",
        pools: [
          {
            id: "E1",
            role: "evidence",
            round: 1,
            rawSeeds: [19101],
            derivedSeeds: [deriveGameSeeds(19101)],
            visibleArtifacts: [],
          },
          {
            id: "V1",
            role: "rating",
            round: 1,
            rawSeeds: [29101],
            derivedSeeds: [deriveGameSeeds(29101)],
            visibleArtifacts: [],
          },
          {
            id: "H1",
            role: "heldout",
            round: null,
            rawSeeds: [39101],
            derivedSeeds: [deriveGameSeeds(39101)],
            visibleArtifacts: [],
          },
        ],
        rotation: [],
      }
      const collidingPoolsPath = join(dir, "pools-collide.json")
      writeFileSync(collidingPoolsPath, JSON.stringify(collidingPools, null, 2), "utf-8")

      await expect(
        runPlanMetricReportCli(
          parseMetricReportArgs([
            "--run-dir", baseRunDir,
            "--metrics", metricsPath,
            "--out-dir", join(dir, "out-collide"),
            "--seed-use", "metric-confirmation",
            "--seed-pools", collidingPoolsPath,
          ]),
        ),
      ).rejects.toThrow(/预留种子/)

      const disjointPools: SeedPoolsV1 = {
        schema: SEED_POOLS_SCHEMA,
        deriveVersion: 1,
        frozenAt: "2026-12-01T00:00:00.000Z",
        pools: [
          {
            id: "E1",
            role: "evidence",
            round: 1,
            rawSeeds: [59101],
            derivedSeeds: [deriveGameSeeds(59101)],
            visibleArtifacts: [],
          },
          {
            id: "V1",
            role: "rating",
            round: 1,
            rawSeeds: [69101],
            derivedSeeds: [deriveGameSeeds(69101)],
            visibleArtifacts: [],
          },
          {
            id: "H1",
            role: "heldout",
            round: null,
            rawSeeds: [79101],
            derivedSeeds: [deriveGameSeeds(79101)],
            visibleArtifacts: [],
          },
        ],
        rotation: [],
      }
      const disjointPoolsPath = join(dir, "pools-disjoint.json")
      writeFileSync(disjointPoolsPath, JSON.stringify(disjointPools, null, 2), "utf-8")

      const seedClustersPath = join(dir, "seed-clusters.json")
      writeFileSync(
        seedClustersPath,
        JSON.stringify({
          schema: "seed-clusters/1",
          clusters: runSeeds.map((s) => ({ id: `seed:${s}`, seeds: [s] })),
        }),
        "utf-8",
      )

      const confRes = await runPlanMetricReportCli(
        parseMetricReportArgs([
          "--run-dir", baseRunDir,
          "--metrics", metricsPath,
          "--out-dir", join(dir, "out-conf"),
          "--phase", "confirmation",
          "--seed-use", "metric-confirmation",
          "--seed-pools", disjointPoolsPath,
          "--seed-cluster-file", seedClustersPath,
          "--replicates", "60",
        ]),
      )
      expect(confRes.report.data.phase).toBe("confirmation")
      expect(confRes.report.data.seedUse).toBe("metric-confirmation")
      expect(confRes.report.data.missingSeedClusterCount).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 180000)
})
