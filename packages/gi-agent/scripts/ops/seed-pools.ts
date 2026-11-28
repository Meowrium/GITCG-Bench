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
 * seed-pools —— 种子池配置审计、派生清单生成、H 一次性记录维护与冻结 plan 重跑报告。
 *
 * 用法（cwd = packages/gi-agent）：
 *
 *   pnpm exec gnx scripts/ops/seed-pools.ts audit --config=<seed-pools.json> \
 *     [--final-analysis=<record.json> ...] [--rerun=<g2-input.json>] [--write] [--dry-run]
 *   pnpm exec gnx scripts/ops/seed-pools.ts derive --seeds=1,2,3 [--json]
 *   pnpm exec gnx scripts/ops/seed-pools.ts final-analysis --record=<record.json> \
 *     [--config=<seed-pools.json>] [--artifacts=a,b --at=<iso>] [--consume --changes=plan,params --reason=...] \
 *     [--write] [--dry-run]
 *   pnpm exec gnx scripts/ops/seed-pools.ts rerun --input=<g2-input.json> [--config=<seed-pools.json>] \
 *     [--out=<report.json>] [--write] [--dry-run]
 *
 * `--dry-run` 只打印将写入的路径与摘要，不写盘。`audit` 缺省只读；加 `--write` 才落审计 JSON。
 * `final-analysis` 缺省只读；加 `--write` 才把更新后的记录写回。
 * `rerun` 只计算报告（输入是已跑完的对局行），不跑引擎、不跑 LLM、不改旧 output。
 */

import { readFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveGameSeeds } from "@gi-tcg/core"
import {
  parseSeedPoolsV1,
  validateSeedPoolsV1,
  seedPoolLabelAt,
  SEED_POOL_ACCESS_NOTE,
  type SeedPoolsV1,
} from "../../src/runtime/plan-oneshot/seed-pools.js"
import {
  parseFinalAnalysisRecord,
  recordFinalAnalysisAccess,
  recordHeldoutBasedDecision,
  validateFinalAnalysisAgainstSeedPools,
  validateFinalAnalysisRegistry,
  writeFinalAnalysisRecord,
  type FinalAnalysisChangeKind,
  type FinalAnalysisRecordV1,
} from "../../src/runtime/plan-oneshot/final-analysis.js"
import {
  computeFrozenPlanRerun,
  parseFrozenPlanRerunInput,
  validateFrozenPlanRerun,
  validateFrozenRerunAgainstSeedPools,
  type FrozenPlanRerunInput,
  type FrozenPlanRerunReport,
} from "../../src/runtime/plan-oneshot/frozen-plan-rerun.js"

/** 审计产物 schema */
export const SEED_POOLS_AUDIT_SCHEMA = "seed-pools-audit/1" as const

export type SeedPoolsCommand = "audit" | "derive" | "final-analysis" | "rerun"

/** CLI 参数 */
export interface SeedPoolsCliArgs {
  command: SeedPoolsCommand
  configPath?: string
  rerunPath?: string
  outPath?: string
  recordPath?: string
  finalAnalysisPaths: string[]
  seeds: number[]
  artifacts: string[]
  changes: FinalAnalysisChangeKind[]
  reason?: string
  at?: string
  consume: boolean
  write: boolean
  dryRun: boolean
  json: boolean
}

const USAGE = [
  "用法：",
  "  audit --config=<seed-pools.json> [--final-analysis=<record.json> ...] [--rerun=<g2-input.json>] [--out=<path>] [--write] [--dry-run]",
  "  derive --seeds=1,2,3 [--json]",
  "  final-analysis --record=<record.json> [--config=<seed-pools.json>] [--artifacts=a,b --at=<iso>] [--consume --changes=plan,params --reason=...] [--write] [--dry-run]",
  "  rerun --input=<g2-input.json> [--config=<seed-pools.json>] [--out=<report.json>] [--write] [--dry-run]",
].join("\n")

function flagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`
  const inline = argv.find((arg) => arg.startsWith(prefix))
  if (inline !== undefined) return inline.slice(prefix.length)
  const index = argv.indexOf(`--${name}`)
  if (index >= 0) {
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith("--")) return next
  }
  return undefined
}

function flagValues(argv: readonly string[], name: string): string[] {
  const prefix = `--${name}=`
  return argv.filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length))
}

function commaListOf(value: string | undefined): string[] {
  if (value === undefined) return []
  return value.split(",").map((item) => item.trim()).filter((item) => item.length > 0)
}

/** 解析 argv（不含 node 与脚本路径）；错误即抛，CLI 在写盘/开跑前退出 */
export function parseSeedPoolsArgs(argv: readonly string[]): SeedPoolsCliArgs {
  const positional = argv.filter((arg) => !arg.startsWith("--"))
  const command = positional[0]
  if (command !== "audit" && command !== "derive" && command !== "final-analysis" && command !== "rerun") {
    throw new Error(`未知子命令 ${JSON.stringify(command)}；只接受 audit|derive|final-analysis|rerun\n${USAGE}`)
  }
  const seeds = commaListOf(flagValue(argv, "seeds")).map((item) => {
    const value = Number(item)
    if (!Number.isInteger(value)) throw new Error(`--seeds 只接受整数（实为 ${item}）`)
    return value
  })
  const changes = commaListOf(flagValue(argv, "changes")) as FinalAnalysisChangeKind[]
  const allowedChanges = new Set(["plan", "model", "params", "decision-to-continue"])
  for (const change of changes) {
    if (!allowedChanges.has(change)) {
      throw new Error(`--changes 只接受 plan|model|params|decision-to-continue（实为 ${change}）`)
    }
  }
  const consume = argv.includes("--consume")
  if (consume) {
    if (changes.length === 0) throw new Error("--consume 必须给出 --changes=plan|model|params|decision-to-continue")
    if (!flagValue(argv, "reason")) throw new Error("--consume 必须给出 --reason")
  }
  return {
    command,
    configPath: flagValue(argv, "config"),
    rerunPath: flagValue(argv, "input"),
    outPath: flagValue(argv, "out"),
    recordPath: flagValue(argv, "record"),
    finalAnalysisPaths: flagValues(argv, "final-analysis"),
    seeds,
    artifacts: commaListOf(flagValue(argv, "artifacts")),
    changes,
    reason: flagValue(argv, "reason"),
    at: flagValue(argv, "at"),
    consume,
    write: argv.includes("--write"),
    dryRun: argv.includes("--dry-run"),
    json: argv.includes("--json"),
  }
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(resolve(path), "utf-8")) as unknown
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
    renameSync(tmp, path)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // ignore cleanup failure
    }
    throw error
  }
}

function requireConfigPath(args: SeedPoolsCliArgs): string {
  if (!args.configPath) throw new Error("缺少 --config=<seed-pools.json>")
  return resolve(args.configPath)
}

function loadSeedPools(path: string): { config: SeedPoolsV1 | null; errors: string[] } {
  const parsed = parseSeedPoolsV1(readJson(path))
  if (!parsed.config) return { config: null, errors: parsed.errors }
  const validation = validateSeedPoolsV1(parsed.config)
  return { config: validation.ok ? parsed.config : null, errors: validation.errors }
}

interface AuditReport {
  schema: typeof SEED_POOLS_AUDIT_SCHEMA
  generatedAt: string
  configPath: string
  deriveVersion: number
  frozenAt: string
  pools: Array<{
    id: string
    role: string
    round: number | null
    rawSeedCount: number
    derivedSeedCount: number
    visibleArtifacts: readonly string[]
  }>
  rotation: Array<{ round: number; evidencePoolId: string; ratingPoolId: string; labelNote: string }>
  access: typeof SEED_POOL_ACCESS_NOTE
  errors: string[]
  warnings: string[]
  finalAnalyses: Array<{ file: string; analysisId: string | null; consumed: boolean | null; errors: string[] }>
  rerun: FrozenPlanRerunReport | null
}

function poolLines(config: SeedPoolsV1): string[] {
  const lines: string[] = ["池："]
  for (const pool of config.pools) {
    const round = pool.role === "heldout" ? "H" : `${pool.role === "evidence" ? "E" : "V"}${String(pool.round)}`
    lines.push(
      `  - ${pool.id} (${round}) raw=${pool.rawSeeds.length} derived=${pool.derivedSeeds.length}`
        + ` visible=${pool.visibleArtifacts.length}`,
    )
  }
  lines.push("轮换（E_r = V_{r-1}，own-generations）：")
  if (config.rotation.length === 0) lines.push("  - （无）")
  for (const entry of config.rotation) {
    lines.push(`  - E_${entry.round} = V_${entry.round - 1}：${entry.evidencePoolId} = ${entry.ratingPoolId}`)
  }
  lines.push("访问矩阵：")
  lines.push(`  - reflect：只读 E_r。${SEED_POOL_ACCESS_NOTE.reflect}`)
  lines.push(`  - rating：写/读 V_r。${SEED_POOL_ACCESS_NOTE.rating}`)
  lines.push(`  - final-analysis：只读 H。${SEED_POOL_ACCESS_NOTE.finalAnalysis}`)
  lines.push(`  - 标签：${SEED_POOL_ACCESS_NOTE.rotation}`)
  return lines
}

function auditOf(
  configPath: string,
  config: SeedPoolsV1,
  finalAnalysisPaths: readonly string[],
  rerunPath: string | undefined,
  extraErrors: string[],
  warnings: string[],
): AuditReport {
  const finalAnalyses: AuditReport["finalAnalyses"] = []
  const records: FinalAnalysisRecordV1[] = []
  for (const file of finalAnalysisPaths) {
    const parsed = parseFinalAnalysisRecord(readJson(file))
    if (parsed.record) {
      records.push(parsed.record)
      finalAnalyses.push({ file, analysisId: parsed.record.analysisId, consumed: parsed.record.consumed, errors: [] })
    } else {
      finalAnalyses.push({ file, analysisId: null, consumed: null, errors: parsed.errors })
      extraErrors.push(...parsed.errors.map((error) => `${file}：${error}`))
    }
  }
  if (records.length > 0) {
    extraErrors.push(...validateFinalAnalysisRegistry(records).map((error) => `final-analysis：${error}`))
    for (const record of records) {
      const errors = validateFinalAnalysisAgainstSeedPools(record, config)
      const entry = finalAnalyses.find((item) => item.analysisId === record.analysisId)
      if (entry) entry.errors.push(...errors)
      extraErrors.push(...errors.map((error) => `${record.analysisId}：${error}`))
    }
  }
  let rerun: FrozenPlanRerunReport | null = null
  if (rerunPath) {
    const parsed = parseFrozenPlanRerunInput(readJson(rerunPath))
    if (!parsed.input) {
      extraErrors.push(...parsed.errors.map((error) => `${rerunPath}：${error}`))
    } else {
      const validation = validateFrozenPlanRerun(parsed.input)
      extraErrors.push(...validation.errors.map((error) => `rerun：${error}`))
      extraErrors.push(...validateFrozenRerunAgainstSeedPools(parsed.input, config).map((error) => `rerun：${error}`))
      warnings.push(...validation.warnings)
      if (validation.ok) rerun = computeFrozenPlanRerun(parsed.input)
    }
  }
  return {
    schema: SEED_POOLS_AUDIT_SCHEMA,
    generatedAt: new Date().toISOString(),
    configPath,
    deriveVersion: config.deriveVersion,
    frozenAt: config.frozenAt,
    pools: config.pools.map((pool) => ({
      id: pool.id,
      role: pool.role,
      round: pool.round,
      rawSeedCount: pool.rawSeeds.length,
      derivedSeedCount: pool.derivedSeeds.length,
      visibleArtifacts: pool.visibleArtifacts,
    })),
    rotation: config.rotation.map((entry) => ({
      round: entry.round,
      evidencePoolId: entry.evidencePoolId,
      ratingPoolId: entry.ratingPoolId,
      labelNote: `V_${entry.round - 1} 从第 ${entry.round} 代起标签为 ${seedPoolLabelAt(config, entry.ratingPoolId, entry.round)}`,
    })),
    access: SEED_POOL_ACCESS_NOTE,
    errors: extraErrors,
    warnings,
    finalAnalyses,
    rerun,
  }
}

function rerunLines(report: FrozenPlanRerunReport): string[] {
  const pct = (value: number): string => `${(value * 100).toFixed(2)}%`
  return [
    `冻结 plan：${report.frozenPlan.planId}（${report.frozenPlan.model}@r${report.frozenPlan.round}，sha256 ${report.frozenPlan.planSha256.slice(0, 16)}…）`,
    `矩阵：${report.matrix.cellCount} 格 / ${report.matrix.totalGames} 局`,
    `${report.inEvidence.label}：${pct(report.inEvidence.mean)}（${report.inEvidence.gameCount} 局 / ${report.inEvidence.seedCount} seeds）`,
    `${report.outOfSample.label}：${pct(report.outOfSample.mean)}（${report.outOfSample.gameCount} 局 / ${report.outOfSample.seedCount} seeds）`,
    `${report.difference.label}：${pct(report.difference.estimate)}，${pct(report.difference.ci.low)} .. ${pct(report.difference.ci.high)}`
      + `（confidence=${report.difference.ci.confidence}，replicates=${report.resampling.replicates}）`,
    `结论边界：${report.claims.note}`,
  ]
}

async function runAudit(args: SeedPoolsCliArgs): Promise<number> {
  const configPath = requireConfigPath(args)
  const raw = readJson(configPath)
  const parsed = parseSeedPoolsV1(raw)
  if (!parsed.config) {
    for (const error of parsed.errors) console.error(`ERROR: ${error}`)
    return 1
  }
  const validation = validateSeedPoolsV1(parsed.config)
  const errors = [...validation.errors]
  const warnings = [...validation.warnings]
  for (const line of poolLines(parsed.config)) console.log(line)
  const report = auditOf(configPath, parsed.config, args.finalAnalysisPaths, args.rerunPath, errors, warnings)
  for (const warning of report.warnings) console.warn(`WARN: ${warning}`)
  if (report.rerun) {
    for (const line of rerunLines(report.rerun)) console.log(line)
  }
  for (const error of report.errors) console.error(`ERROR: ${error}`)
  if (report.errors.length > 0) return 1
  const outPath = args.outPath ? resolve(args.outPath) : join(dirname(configPath), "seed-pools.audit.json")
  if (!args.write) {
    console.log(`audit: OK（未写盘；加 --write 写 ${outPath}）`)
    return 0
  }
  if (args.dryRun) {
    console.log(`[dry-run] would write: ${outPath}（0 文件写入）`)
    return 0
  }
  writeJsonAtomic(outPath, report)
  console.log(`wrote ${outPath}`)
  return 0
}

async function runDerive(args: SeedPoolsCliArgs): Promise<number> {
  if (args.seeds.length === 0) throw new Error("缺少 --seeds=1,2,3")
  const derivations = args.seeds.map((seed) => deriveGameSeeds(seed))
  if (args.json) {
    console.log(JSON.stringify(derivations, null, 2))
  } else {
    for (const derivation of derivations) {
      const { seeds } = derivation
      console.log(
        `raw ${derivation.rawSeed}: dice=${seeds.dice} shuffle=${seeds.shuffle.join(",")}`
          + ` search=${seeds.search} policy=${seeds.policy.join(",")}`,
      )
    }
  }
  return 0
}

async function runFinalAnalysis(args: SeedPoolsCliArgs): Promise<number> {
  if (!args.recordPath) throw new Error("缺少 --record=<record.json>")
  const recordPath = resolve(args.recordPath)
  const parsed = parseFinalAnalysisRecord(readJson(recordPath))
  if (!parsed.record) {
    for (const error of parsed.errors) console.error(`ERROR: ${error}`)
    return 1
  }
  let record = parsed.record
  const errors: string[] = []
  const now = args.at ?? new Date().toISOString()
  if (args.artifacts.length > 0) {
    record = recordFinalAnalysisAccess(record, { at: now, artifacts: args.artifacts })
  }
  if (args.consume) {
    record = recordHeldoutBasedDecision(record, {
      at: now,
      changes: args.changes,
      reason: args.reason ?? "",
    })
  }
  if (args.configPath) {
    const config = loadSeedPools(resolve(args.configPath))
    if (!config.config) errors.push(...config.errors)
    else errors.push(...validateFinalAnalysisAgainstSeedPools(record, config.config))
  }
  errors.push(...validateFinalAnalysisRegistry([record]))
  for (const error of errors) console.error(`ERROR: ${error}`)
  if (errors.length > 0) return 1
  console.log(
    `final-analysis ${record.analysisId}：H=${record.heldoutPoolId} consumed=${String(record.consumed)}`
      + (record.requiredNewHeldout ? "（需要新 H）" : ""),
  )
  if (!args.write) {
    console.log("final-analysis: OK（未写盘；加 --write 写回记录）")
    return 0
  }
  if (args.dryRun) {
    console.log(`[dry-run] would write: ${recordPath}（0 文件写入）`)
    return 0
  }
  const written = writeFinalAnalysisRecord(recordPath, record)
  console.log(`wrote ${written.path}`)
  return 0
}

async function runRerun(args: SeedPoolsCliArgs): Promise<number> {
  if (!args.rerunPath) throw new Error("缺少 --input=<g2-input.json>")
  const inputPath = resolve(args.rerunPath)
  const parsed = parseFrozenPlanRerunInput(readJson(inputPath))
  if (!parsed.input) {
    for (const error of parsed.errors) console.error(`ERROR: ${error}`)
    return 1
  }
  const input: FrozenPlanRerunInput = parsed.input
  const errors = validateFrozenPlanRerun(input).errors
  if (args.configPath) {
    const config = loadSeedPools(resolve(args.configPath))
    if (!config.config) errors.push(...config.errors)
    else errors.push(...validateFrozenRerunAgainstSeedPools(input, config.config))
  }
  for (const error of errors) console.error(`ERROR: ${error}`)
  if (errors.length > 0) return 1
  const report = computeFrozenPlanRerun(input)
  for (const line of rerunLines(report)) console.log(line)
  const outPath = args.outPath ? resolve(args.outPath) : join(dirname(inputPath), "frozen-plan-rerun.report.json")
  if (!args.write) {
    console.log(`rerun: OK（未写盘；加 --write 写 ${outPath}）`)
    return 0
  }
  if (args.dryRun) {
    console.log(`[dry-run] would write: ${outPath}（0 文件写入）`)
    return 0
  }
  writeJsonAtomic(outPath, report)
  console.log(`wrote ${outPath}`)
  return 0
}

/** CLI 入口（被测试 import 时不执行） */
export async function runSeedPoolsCli(argv: readonly string[]): Promise<number> {
  let args: SeedPoolsCliArgs
  try {
    args = parseSeedPoolsArgs(argv)
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  try {
    switch (args.command) {
      case "audit":
        return await runAudit(args)
      case "derive":
        return await runDerive(args)
      case "final-analysis":
        return await runFinalAnalysis(args)
      case "rerun":
        return await runRerun(args)
    }
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
}

// ── 入口（被单测 import 时不执行 CLI）────────────────────────────────────

const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        return resolve(argv1) === fileURLToPath(import.meta.url)
      } catch {
        return false
      }
    })()

if (isMainModule) {
  process.exitCode = await runSeedPoolsCli(process.argv.slice(2))
}
