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
 * `plan:metric-report` — 自主中间指标统计报告 CLI（只读运行目录、只写 `--out-dir`）。
 *
 * 用法（`packages/gi-agent` 目录内）：
 *   pnpm run plan:metric-report -- --run-dir <dir[,dir...]> --metrics <metrics.json> --out-dir <outDir>
 *     [--candidate-run-dir <dir[,dir...]>] [--side 0|1]
 *     [--phase exploratory|confirmation] [--seed-use evidence|rating|metric-confirmation|final-analysis]
 *     [--generation N] [--pool-id <id>] [--seed-pools <seed-pools.json>]
 *     [--seed-cluster-file <clusters.json>] [--cluster-by-seed]
 *     [--correction holm|bonferroni] [--alpha F] [--gamma F] [--replicates N] [--seed N]
 *     [--model <name>] [--opponent-generation <gen>]
 *
 * 只写 `--out-dir` 内三份产物（不含时间戳，同输入同字节输出）：
 * - `metric-records.json`（`plan-metric-records/1`）
 * - `metric-report.json`（`plan-metric-report/1`）
 * - `metric-report.md`
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  PLAN_METRIC_SCHEMA,
  PLAN_METRIC_SET_SCHEMA,
  planMetricSetIdOf,
  validatePlanMetric,
  validatePlanMetricSet,
  type PlanMetricV1,
} from "../metric-plan.js"
import {
  DEFAULT_METRIC_REPORT_ALPHA,
  DEFAULT_METRIC_REPORT_GAMMA,
  DEFAULT_METRIC_REPORT_REPLICATES,
  DEFAULT_METRIC_REPORT_SEED,
  PLAN_METRIC_RECORDS_SCHEMA,
  computePlanMetricReport,
  formatPlanMetricReportMarkdown,
  type PlanMetricInterventionPair,
  type PlanMetricMultipleComparisonMethod,
  type PlanMetricPhase,
  type PlanMetricRecordsFile,
  type PlanMetricReportV1,
  type PlanMetricSeedUse,
} from "../metric-report.js"
import { parseSeedPoolsV1, type SeedPoolsV1 } from "../seed-pools.js"
import { loadMetricEvidenceFromRunDirs, loadMetricInterventionPairs } from "./metric-evidence-io.js"

const USAGE =
  "用法：pnpm run plan:metric-report -- --run-dir <dir[,dir...]> --metrics <metrics.json> --out-dir <outDir> "
  + "[--candidate-run-dir <dir[,dir...]>] [--side 0|1] [--phase exploratory|confirmation] "
  + "[--seed-use evidence|rating|metric-confirmation|final-analysis] [--generation N] [--pool-id <id>] "
  + "[--seed-pools <path>] [--seed-cluster-file <path>] [--cluster-by-seed] "
  + "[--correction holm|bonferroni] [--alpha F] [--gamma F] [--replicates N] [--seed N] "
  + "[--model <name>] [--opponent-generation <gen>]"

export interface PlanMetricReportCliArgs {
  readonly runDirs: string[]
  readonly candidateRunDirs: string[]
  readonly metricsPath: string
  readonly outDir: string
  readonly side: 0 | 1
  readonly phase: PlanMetricPhase
  readonly seedUse: PlanMetricSeedUse
  readonly generation: number | null
  readonly poolId: string | null
  readonly seedPoolsPath: string | null
  readonly seedClusterFilePath: string | null
  readonly clusterBySeed: boolean
  readonly correction: PlanMetricMultipleComparisonMethod
  readonly alpha: number
  readonly gamma: number
  readonly replicates: number
  readonly seed: number
  readonly model: string | null
  readonly opponentGeneration: string | null
}

function needValue(flag: string, raw: string | undefined): string {
  if (raw === undefined || raw.length === 0 || raw.startsWith("--")) {
    throw new Error(`${flag} 需要参数值\n${USAGE}`)
  }
  return raw
}

function splitDirs(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

function parseNumberFlag(flag: string, raw: string | undefined): number {
  const s = needValue(flag, raw)
  const v = Number(s)
  if (!Number.isFinite(v)) {
    throw new Error(`${flag} 需要有限数值，得到：${s}\n${USAGE}`)
  }
  return v
}

function parseIntFlag(flag: string, raw: string | undefined, minValue: number): number {
  const v = parseNumberFlag(flag, raw)
  if (!Number.isInteger(v) || v < minValue) {
    throw new Error(`${flag} 需要 >= ${minValue} 的整数，得到：${String(v)}\n${USAGE}`)
  }
  return v
}

/** 严格解析 CLI 参数（未知旗标 / 非法枚举 / 缺必填项一律抛错，fail-fast） */
export function parseMetricReportArgs(argv: readonly string[]): PlanMetricReportCliArgs {
  const args = argv.filter((a) => a !== "--")
  const runDirs: string[] = []
  const candidateRunDirs: string[] = []
  let metricsPath: string | null = null
  let outDir: string | null = null
  let side: 0 | 1 = 0
  let phase: PlanMetricPhase = "exploratory"
  let seedUse: PlanMetricSeedUse = "evidence"
  let generation: number | null = null
  let poolId: string | null = null
  let seedPoolsPath: string | null = null
  let seedClusterFilePath: string | null = null
  let clusterBySeed = false
  let correction: PlanMetricMultipleComparisonMethod = "holm"
  let alpha = DEFAULT_METRIC_REPORT_ALPHA
  let gamma = DEFAULT_METRIC_REPORT_GAMMA
  let replicates = DEFAULT_METRIC_REPORT_REPLICATES
  let seed = DEFAULT_METRIC_REPORT_SEED
  let model: string | null = null
  let opponentGeneration: string | null = null

  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    switch (flag) {
      case "--run-dir":
        runDirs.push(...splitDirs(needValue(flag, args[++i])))
        break
      case "--candidate-run-dir":
        candidateRunDirs.push(...splitDirs(needValue(flag, args[++i])))
        break
      case "--metrics":
        metricsPath = needValue(flag, args[++i])
        break
      case "--out-dir":
        outDir = needValue(flag, args[++i])
        break
      case "--side": {
        const s = needValue(flag, args[++i])
        if (s !== "0" && s !== "1") throw new Error(`--side 只接受 0 或 1，得到：${s}\n${USAGE}`)
        side = Number(s) as 0 | 1
        break
      }
      case "--phase": {
        const p = needValue(flag, args[++i])
        if (p !== "exploratory" && p !== "confirmation") {
          throw new Error(`--phase 只接受 exploratory|confirmation，得到：${p}\n${USAGE}`)
        }
        phase = p
        break
      }
      case "--seed-use": {
        const u = needValue(flag, args[++i])
        if (u !== "evidence" && u !== "rating" && u !== "metric-confirmation" && u !== "final-analysis") {
          throw new Error(`--seed-use 非法：${u}\n${USAGE}`)
        }
        seedUse = u
        break
      }
      case "--generation":
        generation = parseIntFlag(flag, args[++i], 0)
        break
      case "--pool-id":
        poolId = needValue(flag, args[++i])
        break
      case "--seed-pools":
        seedPoolsPath = needValue(flag, args[++i])
        break
      case "--seed-cluster-file":
        seedClusterFilePath = needValue(flag, args[++i])
        break
      case "--cluster-by-seed":
        clusterBySeed = true
        break
      case "--correction": {
        const c = needValue(flag, args[++i])
        if (c !== "holm" && c !== "bonferroni") {
          throw new Error(`--correction 只接受 holm|bonferroni，得到：${c}\n${USAGE}`)
        }
        correction = c
        break
      }
      case "--alpha":
        alpha = parseNumberFlag(flag, args[++i])
        if (!(alpha > 0 && alpha < 1)) throw new Error(`--alpha 须在 (0, 1) 内，得到：${alpha}\n${USAGE}`)
        break
      case "--gamma":
        gamma = parseNumberFlag(flag, args[++i])
        if (!(gamma > 0 && gamma <= 1)) throw new Error(`--gamma 须在 (0, 1] 内，得到：${gamma}\n${USAGE}`)
        break
      case "--replicates":
        replicates = parseIntFlag(flag, args[++i], 20)
        break
      case "--seed":
        seed = parseIntFlag(flag, args[++i], 0)
        break
      case "--model":
        model = needValue(flag, args[++i])
        break
      case "--opponent-generation":
        opponentGeneration = needValue(flag, args[++i])
        break
      default:
        throw new Error(`unknown flag: ${flag}\n${USAGE}`)
    }
  }

  if (runDirs.length === 0) throw new Error(`缺少 --run-dir\n${USAGE}`)
  if (metricsPath === null) throw new Error(`缺少 --metrics\n${USAGE}`)
  if (outDir === null) throw new Error(`缺少 --out-dir\n${USAGE}`)

  return {
    runDirs,
    candidateRunDirs,
    metricsPath,
    outDir,
    side,
    phase,
    seedUse,
    generation,
    poolId,
    seedPoolsPath,
    seedClusterFilePath,
    clusterBySeed,
    correction,
    alpha,
    gamma,
    replicates,
    seed,
    model,
    opponentGeneration,
  }
}

function loadValidatedMetrics(metricsPath: string): {
  readonly metrics: readonly PlanMetricV1[]
  readonly metricSetId: string
} {
  const raw = JSON.parse(readFileSync(metricsPath, "utf-8")) as unknown
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const schema = (raw as { schema?: unknown }).schema
    if (schema === PLAN_METRIC_SET_SCHEMA) {
      const res = validatePlanMetricSet(raw)
      if (res.issues.length > 0 || res.metricSet === undefined || res.metricSetId === undefined) {
        throw new Error(
          `[plan:metric-report] 指标集校验失败：\n${res.issues.map((i) => `  - ${i.path}: [${i.code}] ${i.message}`).join("\n")}`,
        )
      }
      return { metrics: res.metricSet.metrics, metricSetId: res.metricSetId }
    }
    if (schema === PLAN_METRIC_SCHEMA) {
      const res = validatePlanMetric(raw)
      if (res.issues.length > 0 || res.metric === undefined) {
        throw new Error(
          `[plan:metric-report] 单条指标校验失败：\n${res.issues.map((i) => `  - ${i.path}: [${i.code}] ${i.message}`).join("\n")}`,
        )
      }
      return { metrics: [res.metric], metricSetId: planMetricSetIdOf([res.metric]) }
    }
  }
  throw new Error(`[plan:metric-report] --metrics 必须是 "${PLAN_METRIC_SCHEMA}" 或 "${PLAN_METRIC_SET_SCHEMA}"`)
}

function loadSeedClusterMap(path: string | null): Map<number, string> | undefined {
  if (path === null) return undefined
  const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown
  const map = new Map<number, string>()
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item !== null && typeof item === "object") {
        const rec = item as Record<string, unknown>
        const s = rec.seed ?? rec.rawSeed
        const c = rec.cluster ?? rec.seedCluster
        if (typeof s === "number" && Number.isSafeInteger(s) && typeof c === "string" && c.length > 0) {
          map.set(s, c)
        }
      }
    }
    return map
  }
  if (raw !== null && typeof raw === "object") {
    const clustersProp = (raw as { clusters?: unknown }).clusters
    if (Array.isArray(clustersProp)) {
      for (const entry of clustersProp) {
        if (entry === null || typeof entry !== "object") {
          throw new Error(`[plan:metric-report] 无法解析 --seed-cluster-file: ${path}（clusters 元素非对象）`)
        }
        const rec = entry as { id?: unknown; seeds?: unknown }
        if (typeof rec.id !== "string" || rec.id.length === 0 || !Array.isArray(rec.seeds)) {
          throw new Error(`[plan:metric-report] 无法解析 --seed-cluster-file: ${path}（clusters 元素缺少 id/seeds）`)
        }
        for (const s of rec.seeds) {
          if (typeof s !== "number" || !Number.isSafeInteger(s)) {
            throw new Error(`[plan:metric-report] 无法解析 --seed-cluster-file: ${path}（seed 非整数：${String(s)}）`)
          }
          const prev = map.get(s)
          if (prev !== undefined && prev !== rec.id) {
            throw new Error(`[plan:metric-report] --seed-cluster-file 种子冲突：seed=${s} 同属于 "${prev}" 与 "${rec.id}"`)
          }
          map.set(s, rec.id)
        }
      }
      return map
    }
    const obj = clustersProp ?? raw
    if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const s = Number(k)
        if (Number.isSafeInteger(s) && typeof v === "string" && v.length > 0) {
          map.set(s, v)
        }
      }
      return map
    }
  }
  throw new Error(`[plan:metric-report] 无法解析 --seed-cluster-file: ${path}`)
}

function loadSeedPools(path: string | null): SeedPoolsV1 | undefined {
  if (path === null) return undefined
  const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown
  const parsed = parseSeedPoolsV1(raw)
  if (parsed.config === null || parsed.errors.length > 0) {
    throw new Error(`[plan:metric-report] seed-pools 文件非法：\n${parsed.errors.join("\n")}`)
  }
  return parsed.config
}

export interface RunPlanMetricReportResult {
  readonly recordsFile: PlanMetricRecordsFile
  readonly report: PlanMetricReportV1
  readonly markdown: string
  readonly warnings: readonly string[]
  readonly outFiles: {
    readonly recordsPath: string
    readonly reportJsonPath: string
    readonly reportMdPath: string
  }
}

/** 只读消费运行目录并把报告产物写入 `args.outDir` */
export async function runPlanMetricReportCli(
  args: PlanMetricReportCliArgs,
): Promise<RunPlanMetricReportResult> {
  const { metrics, metricSetId } = loadValidatedMetrics(args.metricsPath)
  const seedClusterMap = loadSeedClusterMap(args.seedClusterFilePath)
  const seedPoolsConfig = loadSeedPools(args.seedPoolsPath)

  const loaded = await loadMetricEvidenceFromRunDirs({
    runDirs: args.runDirs,
    metrics,
    side: args.side,
    model: args.model,
    opponentGeneration: args.opponentGeneration,
    seedClusterMap,
    clusterBySeed: args.clusterBySeed,
    seedUse: args.seedUse,
    seedPoolsConfig,
  })

  let interventionPairs: PlanMetricInterventionPair[] | undefined
  const warnings = [...loaded.warnings]
  if (args.candidateRunDirs.length > 0) {
    const paired = await loadMetricInterventionPairs({
      baseRunDirs: args.runDirs,
      candidateRunDirs: args.candidateRunDirs,
      metrics,
      side: args.side,
      seedClusterMap,
      clusterBySeed: args.clusterBySeed,
      seedUse: args.seedUse,
      seedPoolsConfig,
    })
    interventionPairs = paired.pairs
    warnings.push(...paired.warnings)
  }

  const recordsFile: PlanMetricRecordsFile = {
    schema: PLAN_METRIC_RECORDS_SCHEMA,
    metricSetId,
    records: loaded.records,
  }

  const report = computePlanMetricReport({
    metricSetId,
    metrics,
    records: loaded.records,
    ...(interventionPairs !== undefined ? { interventionPairs } : {}),
    options: {
      generation: args.generation,
      seedUse: args.seedUse,
      phase: args.phase,
      poolId: args.poolId,
      multipleComparison: args.correction,
      alpha: args.alpha,
      gamma: args.gamma,
      replicates: args.replicates,
      seed: args.seed,
    },
  })

  const markdown = formatPlanMetricReportMarkdown(report)

  const outDir = resolve(args.outDir)
  mkdirSync(outDir, { recursive: true })
  const recordsPath = join(outDir, "metric-records.json")
  const reportJsonPath = join(outDir, "metric-report.json")
  const reportMdPath = join(outDir, "metric-report.md")

  writeFileSync(recordsPath, `${JSON.stringify(recordsFile, null, 2)}\n`, "utf-8")
  writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  writeFileSync(reportMdPath, markdown, "utf-8")

  return {
    recordsFile,
    report,
    markdown,
    warnings,
    outFiles: {
      recordsPath,
      reportJsonPath,
      reportMdPath,
    },
  }
}

async function main(): Promise<void> {
  const args = parseMetricReportArgs(process.argv.slice(2))
  const res = await runPlanMetricReportCli(args)
  for (const w of res.warnings) console.warn(`[plan:metric-report warn] ${w}`)
  console.log(
    `[plan:metric-report] metricSetId=${res.report.metricSetId} records=${res.report.data.records} `
    + `measured=${res.report.coverage.measured} unavailable=${res.report.coverage.unavailable} `
    + `eRank=${res.report.effectiveRank.value?.toFixed(3) ?? "n/a"} -> ${res.outFiles.reportJsonPath}`,
  )
}

const entryArg = process.argv[1]
const entryUrl = fileURLToPath(import.meta.url)
const isEntryPoint = entryArg !== undefined
  && (entryArg === entryUrl
    || resolve(entryArg).toLowerCase() === resolve(entryUrl).toLowerCase())
if (isEntryPoint) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:metric-report] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
