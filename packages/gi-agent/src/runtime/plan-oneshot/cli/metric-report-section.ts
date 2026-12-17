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
 * metric-report-section — `plan:reflect` 可选冻结机制指标报告的校验、切片筛选与提示词渲染
 * （`docs/character-design-plan.md` §3.3、§4.6、§5.1、§6.3 Step 4）。
 *
 * 硬边界：
 * 1. 关闭（未传 `--metric-report`）时**零读取、零注入、零产物键变化**；
 * 2. 只读已冻结的 `plan-metric-report/1` 与可选 `plan-metric-records/1`，绝不读 ISMCTS/NN 产物；
 * 3. 拒绝任何全知/不可迁移指标或记录（`allTransferable !== true` 或 `perspective !== "player"` 或
 *    `transferable !== true`）；
 * 4. 拒绝任何来自验证池 V（`rating` / `v`）或留出池 H（`final-analysis` / `heldout` / `h`）
 *    的报告或逐局记录——反思只能消费 `evidence` 与 `metric-confirmation`；
 * 5. `unavailable` 记录永不补 0；定向切片紧贴筛选规则声明，绝不替代整体胜率，且绝不进入
 *    `planId`、`route_audit` 硬授权门、champion、`plan:gate`、`plan:arena` 或 `tree-bench`；
 * 6. 报告文本与表格绝不使用 `STRONG` / `CONTROLLABLE` / `KEEP` / `PRUNE` 等无预注册裁决词。
 */

import { readFile } from "node:fs/promises"
import { dirname, join, posix } from "node:path"
import type { PlanMetricDirection } from "../metric-plan.js"
import {
  PLAN_METRIC_RECORDS_SCHEMA,
  PLAN_METRIC_REPORT_SCHEMA,
  type PlanMetricConfidenceInterval,
  type PlanMetricGameRecord,
  type PlanMetricPhase,
  type PlanMetricRecordsFile,
  type PlanMetricReportEntry,
  type PlanMetricReportV1,
  type PlanMetricStatus,
} from "../metric-report.js"

export const ALLOWED_REFLECT_METRIC_SEED_USES = ["evidence", "metric-confirmation"] as const
export type ReflectMetricSeedUse = (typeof ALLOWED_REFLECT_METRIC_SEED_USES)[number]

export const FORBIDDEN_REFLECT_SEED_POOL_TAGS: ReadonlySet<string> = new Set([
  "rating",
  "v",
  "heldout",
  "h",
  "final-analysis",
])

export const DEFAULT_METRIC_REFLECT_MAX_SLICES_PER_SIDE = 2

const VALID_SEED_USES: ReadonlySet<string> = new Set([
  "evidence",
  "rating",
  "metric-confirmation",
  "final-analysis",
])
const VALID_PHASES: ReadonlySet<string> = new Set(["exploratory", "confirmation"])
const VALID_STATUSES: ReadonlySet<string> = new Set([
  "draft",
  "exploratory",
  "frozen",
  "confirmed",
  "not-confirmed",
  "unavailable",
])

export type MetricReportSliceBucket = "favorable-metric-loss" | "unfavorable-metric-win"

export interface MetricReportSliceExample {
  readonly metricId: string
  readonly id: string
  readonly bucket: MetricReportSliceBucket
  readonly value: number
  readonly outcome: 0 | 1
  readonly rawSeed: number
  readonly planSide: 0 | 1
  readonly seedCluster: string | null
  readonly gameDir: string
  readonly runDirLabel: string
  readonly rounds: number | null
  readonly checkpoint?: PlanMetricGameRecord["checkpoint"]
  readonly deltaSlices?: PlanMetricGameRecord["deltaSlices"]
}

export interface MetricReportExtremeSlices {
  readonly metricId: string
  readonly id: string
  readonly direction: PlanMetricDirection | null
  readonly favorableLosses: readonly MetricReportSliceExample[]
  readonly unfavorableWins: readonly MetricReportSliceExample[]
}

export interface PlanMetricReflectSidecarMeta {
  readonly metricSetId: string
  readonly reportPath: string
  readonly recordsPath: string | null
  readonly seedUse: ReflectMetricSeedUse
  readonly phase: PlanMetricPhase
  readonly generation: number | null
  readonly poolId: string | null
  readonly games: number
  readonly metricCount: number
  readonly sliceCount: number
}

export interface MetricOutcomeMeans {
  readonly metricId: string
  readonly overallMean: number | null
  readonly overallN: number
  readonly winMean: number | null
  readonly winN: number
  readonly lossMean: number | null
  readonly lossN: number
}

export interface LoadedMetricReportEvidence {
  readonly report: PlanMetricReportV1
  readonly reportPath: string
  readonly recordsPath: string | null
  readonly recordsCount: number
  readonly maxSlicesPerSide: number
  readonly outcomeMeans: Readonly<Record<string, MetricOutcomeMeans>>
  readonly extremeSlices: readonly MetricReportExtremeSlices[]
  readonly sidecarMeta: PlanMetricReflectSidecarMeta
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function assertNonEmptyString(value: unknown, fieldPath: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${fieldPath} 必须是非空字符串`)
  }
  return value
}

/** 校验 `plan-metric-report/1` 是否满足反思只读摄入护栏（player 可迁移 + 非 V/H） */
export function validateMetricReportForReflect(raw: unknown): PlanMetricReportV1 {
  if (!isRecord(raw)) {
    throw new Error("metric-report 根节点必须是 JSON 对象")
  }
  if (raw.schema !== PLAN_METRIC_REPORT_SCHEMA) {
    throw new Error(`metric-report schema 必须是 ${PLAN_METRIC_REPORT_SCHEMA}（收到 ${String(raw.schema)}）`)
  }
  assertNonEmptyString(raw.metricSetId, "metric-report.metricSetId")

  if (!isRecord(raw.data)) {
    throw new Error("metric-report.data 必须是对象")
  }
  const seedUse = raw.data.seedUse
  if (typeof seedUse !== "string" || !VALID_SEED_USES.has(seedUse)) {
    throw new Error(`metric-report.data.seedUse 非法：${String(seedUse)}`)
  }
  if (seedUse === "rating" || seedUse === "final-analysis") {
    throw new Error(`metric-report 禁止在 plan:reflect 中使用验证/留出池数据（seedUse=${seedUse}；V 与 H 严格隔离）`)
  }
  const phase = raw.data.phase
  if (typeof phase !== "string" || !VALID_PHASES.has(phase)) {
    throw new Error(`metric-report.data.phase 非法：${String(phase)}`)
  }
  for (const field of ["games", "records", "seedClusters", "candidateMetricCount"] as const) {
    if (!isNonNegativeSafeInt(raw.data[field])) {
      throw new Error(`metric-report.data.${field} 必须是非负整数（收到 ${String(raw.data[field])}）`)
    }
  }

  if (!isRecord(raw.coverage)) {
    throw new Error("metric-report.coverage 必须是对象")
  }
  if (raw.coverage.allTransferable !== true) {
    throw new Error("metric-report.coverage.allTransferable 必须为 true（拒绝不可迁移或全知指标报告）")
  }
  if (!Array.isArray(raw.coverage.perspectives)) {
    throw new Error("metric-report.coverage.perspectives 必须是数组")
  }
  for (const p of raw.coverage.perspectives) {
    if (p !== "player") {
      throw new Error(`metric-report.coverage.perspectives 包含非玩家视角 "${String(p)}"（拒绝全知视角报告）`)
    }
  }

  if (!isRecord(raw.effectiveRank)) {
    throw new Error("metric-report.effectiveRank 必须是对象")
  }
  if (!Array.isArray(raw.metrics)) {
    throw new Error("metric-report.metrics 必须是数组")
  }
  for (let i = 0; i < raw.metrics.length; i++) {
    const entry = raw.metrics[i]
    if (!isRecord(entry)) {
      throw new Error(`metric-report.metrics[${i}] 必须是对象`)
    }
    const id = assertNonEmptyString(entry.id, `metric-report.metrics[${i}].id`)
    if (typeof entry.metricId !== "string") {
      throw new Error(`metric-report.metrics[${i}].metricId 必须是字符串`)
    }
    if (entry.perspective !== "player") {
      throw new Error(`指标 "${id}" 的 perspective=${String(entry.perspective)}，拒绝非玩家视角指标`)
    }
    if (entry.transferable !== true) {
      throw new Error(`指标 "${id}" 的 transferable=${String(entry.transferable)}，拒绝不可迁移指标`)
    }
    if (typeof entry.status !== "string" || !VALID_STATUSES.has(entry.status)) {
      throw new Error(`指标 "${id}" 的 status 非法：${String(entry.status)}`)
    }
    if (!isRecord(entry.coverage) || !isRecord(entry.auc) || !isRecord(entry.incrementalAuc) || !isRecord(entry.tailCheck)) {
      throw new Error(`指标 "${id}" 缺少 coverage / auc / incrementalAuc / tailCheck 结构`)
    }
    if (!Array.isArray(entry.warnings)) {
      throw new Error(`指标 "${id}".warnings 必须是数组`)
    }
  }

  return raw as unknown as PlanMetricReportV1
}

/** 校验 `plan-metric-records/1` 逐局记录（metricSetId 对齐 + player 可迁移 + 禁止 V/H 池泄漏） */
export function validateMetricRecordsForReflect(raw: unknown, expectedMetricSetId: string): PlanMetricRecordsFile {
  if (!isRecord(raw)) {
    throw new Error("metric-records 根节点必须是 JSON 对象")
  }
  if (raw.schema !== PLAN_METRIC_RECORDS_SCHEMA) {
    throw new Error(`metric-records schema 必须是 ${PLAN_METRIC_RECORDS_SCHEMA}（收到 ${String(raw.schema)}）`)
  }
  const metricSetId = assertNonEmptyString(raw.metricSetId, "metric-records.metricSetId")
  if (metricSetId !== expectedMetricSetId) {
    throw new Error(`metric-records metricSetId=${metricSetId} 与报告 metricSetId=${expectedMetricSetId} 不匹配`)
  }
  if (!Array.isArray(raw.records)) {
    throw new Error("metric-records.records 必须是数组")
  }

  for (let i = 0; i < raw.records.length; i++) {
    const rec = raw.records[i]
    if (!isRecord(rec)) {
      throw new Error(`metric-records.records[${i}] 必须是对象`)
    }
    assertNonEmptyString(rec.id, `metric-records.records[${i}].id`)
    assertNonEmptyString(rec.metricId, `metric-records.records[${i}].metricId`)
    assertNonEmptyString(rec.gameDir, `metric-records.records[${i}].gameDir`)
    assertNonEmptyString(rec.runDir, `metric-records.records[${i}].runDir`)

    if (rec.perspective !== "player") {
      throw new Error(`metric-records.records[${i}] 包含非玩家视角（perspective=${String(rec.perspective)}）`)
    }
    if (rec.transferable !== true) {
      throw new Error(`metric-records.records[${i}] 包含不可迁移记录（transferable=${String(rec.transferable)}）`)
    }
    if (typeof rec.seedPoolTag === "string") {
      const normalizedTag = rec.seedPoolTag.trim().toLowerCase()
      if (FORBIDDEN_REFLECT_SEED_POOL_TAGS.has(normalizedTag)) {
        throw new Error(`metric-records.records[${i}] 包含受禁池标签 seedPoolTag="${rec.seedPoolTag}"（V 与 H 严格隔离）`)
      }
    }
    if (rec.status !== "measured" && rec.status !== "unavailable") {
      throw new Error(`metric-records.records[${i}].status 非法：${String(rec.status)}`)
    }
    if (rec.status === "measured" && (typeof rec.value !== "number" || !Number.isFinite(rec.value))) {
      throw new Error(`metric-records.records[${i}] 标为 measured 但 value 非有限数：${String(rec.value)}`)
    }
    if (rec.outcome !== 0 && rec.outcome !== 0.5 && rec.outcome !== 1) {
      throw new Error(`metric-records.records[${i}].outcome 非法：${String(rec.outcome)}`)
    }
    if (typeof rec.rawSeed !== "number" || !Number.isFinite(rec.rawSeed)) {
      throw new Error(`metric-records.records[${i}].rawSeed 必须是有限数`)
    }
    if (rec.planSide !== 0 && rec.planSide !== 1) {
      throw new Error(`metric-records.records[${i}].planSide 必须是 0 或 1`)
    }
  }

  return raw as unknown as PlanMetricRecordsFile
}

function compareSliceTieBreak(a: PlanMetricGameRecord, b: PlanMetricGameRecord): number {
  if (a.rawSeed !== b.rawSeed) return a.rawSeed - b.rawSeed
  if (a.planSide !== b.planSide) return a.planSide - b.planSide
  const gameCmp = a.gameDir.localeCompare(b.gameDir)
  if (gameCmp !== 0) return gameCmp
  return a.runDir.localeCompare(b.runDir)
}

function runDirBasenameOf(runDir: string): string {
  const normalized = runDir.replaceAll("\\", "/").replace(/\/+$/, "")
  const base = posix.basename(normalized)
  return base.length > 0 ? base : runDir
}

function toSliceExample(
  record: PlanMetricGameRecord,
  bucket: MetricReportSliceBucket,
  outcome: 0 | 1,
): MetricReportSliceExample {
  return {
    metricId: record.metricId,
    id: record.id,
    bucket,
    value: record.value!,
    outcome,
    rawSeed: record.rawSeed,
    planSide: record.planSide,
    seedCluster: record.seedCluster,
    gameDir: record.gameDir,
    runDirLabel: runDirBasenameOf(record.runDir),
    rounds: record.rounds,
    ...(record.checkpoint !== undefined ? { checkpoint: record.checkpoint } : {}),
    ...(record.deltaSlices !== undefined ? { deltaSlices: record.deltaSlices } : {}),
  }
}

/**
 * 确定性定向对局切片挑选：
 * 对每个指标分别挑选「指标有利却输」与「指标不利却赢」的极端对局各至多 `maxPerSide` 条。
 * 严格剔除 `unavailable`（永不补 0）与平局（`outcome === 0.5`）。
 */
export function selectExtremeMetricSlices(
  records: readonly PlanMetricGameRecord[],
  metrics: readonly PlanMetricReportEntry[],
  options?: { readonly maxPerSide?: number },
): MetricReportExtremeSlices[] {
  const maxPerSide = options?.maxPerSide ?? DEFAULT_METRIC_REFLECT_MAX_SLICES_PER_SIDE
  if (!Number.isInteger(maxPerSide) || maxPerSide <= 0) {
    throw new Error(`maxPerSide 必须是正整数（收到 ${String(maxPerSide)}）`)
  }

  const out: MetricReportExtremeSlices[] = []
  for (const entry of metrics) {
    const measured = records.filter(
      (r) =>
        r.id === entry.id
        && (entry.metricId === "" || r.metricId === entry.metricId)
        && r.status === "measured"
        && typeof r.value === "number"
        && Number.isFinite(r.value),
    )
    const isLowerBetter = entry.auc.direction === "lower"

    const losses = measured.filter((r) => r.outcome === 0)
    losses.sort((a, b) => {
      const primary = isLowerBetter ? a.value! - b.value! : b.value! - a.value!
      return primary !== 0 ? primary : compareSliceTieBreak(a, b)
    })

    const wins = measured.filter((r) => r.outcome === 1)
    wins.sort((a, b) => {
      const primary = isLowerBetter ? b.value! - a.value! : a.value! - b.value!
      return primary !== 0 ? primary : compareSliceTieBreak(a, b)
    })

    const favorableLosses = losses.slice(0, maxPerSide).map((r) => toSliceExample(r, "favorable-metric-loss", 0))
    const unfavorableWins = wins.slice(0, maxPerSide).map((r) => toSliceExample(r, "unfavorable-metric-win", 1))
    if (favorableLosses.length > 0 || unfavorableWins.length > 0) {
      out.push({
        metricId: entry.metricId,
        id: entry.id,
        direction: entry.auc.direction,
        favorableLosses,
        unfavorableWins,
      })
    }
  }
  return out
}

function meanOfValues(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, v) => sum + v, 0) / values.length
}

/** 计算每个指标在已测对局上的全量/胜局/负局均值（忽略 unavailable；平局计入 overall 不计入 win/loss） */
export function computeMetricOutcomeMeans(
  records: readonly PlanMetricGameRecord[],
  metrics: readonly PlanMetricReportEntry[],
): Readonly<Record<string, MetricOutcomeMeans>> {
  const out: Record<string, MetricOutcomeMeans> = {}
  for (const entry of metrics) {
    const measured = records.filter(
      (r) =>
        r.id === entry.id
        && (entry.metricId === "" || r.metricId === entry.metricId)
        && r.status === "measured"
        && typeof r.value === "number"
        && Number.isFinite(r.value),
    )
    const overallVals = measured.map((r) => r.value!)
    const winVals = measured.filter((r) => r.outcome === 1).map((r) => r.value!)
    const lossVals = measured.filter((r) => r.outcome === 0).map((r) => r.value!)
    out[entry.id] = {
      metricId: entry.metricId,
      overallMean: meanOfValues(overallVals),
      overallN: overallVals.length,
      winMean: meanOfValues(winVals),
      winN: winVals.length,
      lossMean: meanOfValues(lossVals),
      lossN: lossVals.length,
    }
  }
  return out
}

function isEnoent(err: unknown): boolean {
  return err !== null && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}

/** 只读装载并严格校验冻结指标报告与可选逐局记录旁档 */
export async function loadMetricReportEvidenceForReflect(options: {
  readonly reportPath: string
  readonly recordsPath?: string
  readonly maxSlicesPerSide?: number
}): Promise<LoadedMetricReportEvidence> {
  const maxSlicesPerSide = options.maxSlicesPerSide ?? DEFAULT_METRIC_REFLECT_MAX_SLICES_PER_SIDE
  const rawReportText = await readFile(options.reportPath, "utf-8")
  let parsedReport: unknown
  try {
    parsedReport = JSON.parse(rawReportText) as unknown
  } catch (e) {
    throw new Error(`metric-report JSON 解析失败（${options.reportPath}）：${e instanceof Error ? e.message : String(e)}`)
  }
  const report = validateMetricReportForReflect(parsedReport)

  let resolvedRecordsPath: string | null = null
  let recordsFile: PlanMetricRecordsFile | null = null
  if (options.recordsPath !== undefined) {
    const rawRecordsText = await readFile(options.recordsPath, "utf-8")
    let parsedRecords: unknown
    try {
      parsedRecords = JSON.parse(rawRecordsText) as unknown
    } catch (e) {
      throw new Error(`metric-records JSON 解析失败（${options.recordsPath}）：${e instanceof Error ? e.message : String(e)}`)
    }
    recordsFile = validateMetricRecordsForReflect(parsedRecords, report.metricSetId)
    resolvedRecordsPath = options.recordsPath
  } else {
    const siblingPath = join(dirname(options.reportPath), "metric-records.json")
    try {
      const siblingText = await readFile(siblingPath, "utf-8")
      let parsedSibling: unknown
      try {
        parsedSibling = JSON.parse(siblingText) as unknown
      } catch (e) {
        throw new Error(`同目录旁档 metric-records.json JSON 解析失败（${siblingPath}）：${e instanceof Error ? e.message : String(e)}`)
      }
      recordsFile = validateMetricRecordsForReflect(parsedSibling, report.metricSetId)
      resolvedRecordsPath = siblingPath
    } catch (e) {
      if (!isEnoent(e)) throw e
    }
  }

  const records = recordsFile?.records ?? []
  const outcomeMeans = records.length > 0
    ? computeMetricOutcomeMeans(records, report.metrics)
    : {}
  const extremeSlices = records.length > 0
    ? selectExtremeMetricSlices(records, report.metrics, { maxPerSide: maxSlicesPerSide })
    : []
  const sliceCount = extremeSlices.reduce(
    (sum, group) => sum + group.favorableLosses.length + group.unfavorableWins.length,
    0,
  )

  return {
    report,
    reportPath: options.reportPath,
    recordsPath: resolvedRecordsPath,
    recordsCount: records.length,
    maxSlicesPerSide,
    outcomeMeans,
    extremeSlices,
    sidecarMeta: {
      metricSetId: report.metricSetId,
      reportPath: options.reportPath,
      recordsPath: resolvedRecordsPath,
      seedUse: report.data.seedUse as ReflectMetricSeedUse,
      phase: report.data.phase,
      generation: report.data.generation,
      poolId: report.data.poolId,
      games: report.data.games,
      metricCount: report.metrics.length,
      sliceCount,
    },
  }
}

function fmtNum(v: number | null, digits = 3): string {
  return v === null ? "n/a" : v.toFixed(digits)
}

function fmtCi(ci: PlanMetricConfidenceInterval | null): string {
  return ci === null ? "n/a" : `[${ci.lower.toFixed(3)},${ci.upper.toFixed(3)}]`
}

function formatSliceLabel(entry: PlanMetricReportEntry): string {
  if (entry.checkpoint !== undefined) {
    return `r${entry.checkpoint.round}:${entry.checkpoint.at}`
  }
  if (entry.deltaSlices !== undefined) {
    return `r${entry.deltaSlices[0].round}:${entry.deltaSlices[0].at}->r${entry.deltaSlices[1].round}:${entry.deltaSlices[1].at}`
  }
  return "-"
}

function formatStatusTag(status: PlanMetricStatus): string {
  return status
}

function fmtOutcomeMeans(means: MetricOutcomeMeans | undefined): string {
  if (means === undefined || means.overallMean === null || means.overallN === 0) return "n/a"
  const winStr = means.winMean === null ? "n/a" : means.winMean.toFixed(2)
  const lossStr = means.lossMean === null ? "n/a" : means.lossMean.toFixed(2)
  return `${means.overallMean.toFixed(2)} (W:${winStr} / L:${lossStr})`
}

/** 渲染 `plan:reflect` 首轮 prompt 注入段（确定性、零时间戳、零非玩家信息、零裁决标签） */
export function formatMetricReportReflectSection(evidence: LoadedMetricReportEvidence): string {
  const { report, extremeSlices, maxSlicesPerSide, outcomeMeans } = evidence
  const lines: string[] = [
    "# Metric report evidence (frozen process feedback — association, coverage & intervention readouts only; NOT a strength verdict and does NOT authorize route_audit or override plan:gate / plan:arena)",
    "",
    `- metricSetId=${report.metricSetId}, phase=${report.data.phase}, seedUse=${report.data.seedUse}, pool=${report.data.poolId ?? "null"}, generation=${report.data.generation ?? "null"}, games=${report.data.games}, seedClusters=${report.data.seedClusters}, mc=${report.data.multipleComparison}(k=${report.data.candidateMetricCount}, alpha=${report.data.alpha})`,
    `- coverage: measured=${report.coverage.measured}, unavailable=${report.coverage.unavailable}, drawsExcludedFromAuc=${report.coverage.drawsExcludedFromAuc}, perspectives=[${report.coverage.perspectives.join(",")}], allTransferable=${String(report.coverage.allTransferable)}, eRank=${fmtNum(report.effectiveRank.value)} (active=${report.effectiveRank.activeMetricCount}/${report.effectiveRank.metricCount}, commonN=${report.effectiveRank.commonMeasuredN}, shrinkage=${report.effectiveRank.shrinkage})`,
    "",
    "| id | slice | status | mean (W vs L) | coverage | auc [clusterCi] (p_adj) | deltaAucCV [clusterCi] | intervention (chg / dMetric [ci]) | tailCheck | warnings |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ]

  for (const m of report.metrics) {
    const slice = formatSliceLabel(m)
    const meanStr = fmtOutcomeMeans(outcomeMeans[m.id])
    const cov = `${m.coverage.measured}/${m.coverage.total} (unavail=${m.coverage.unavailable})`
    const pAdj = m.auc.adjustedPValue === null ? "n/a" : m.auc.adjustedPValue.toFixed(3)
    const aucStr = `${fmtNum(m.auc.estimate)} ${fmtCi(m.auc.clusterCi)} (p=${pAdj})`
    const incStr = `${fmtNum(m.incrementalAuc.estimate)} ${fmtCi(m.incrementalAuc.clusterCi)}`
    const intStr = m.intervention === null
      ? "n/a"
      : `${fmtNum(m.intervention.changedDecisionRate, 2)} / ${fmtNum(m.intervention.deltaMetricMean, 2)} ${fmtCi(m.intervention.deltaMetricCi)}`
    const tailStr = m.tailCheck.diff === null
      ? (m.tailCheck.warning ? "warn" : "n/a")
      : `diff=${m.tailCheck.diff.toFixed(3)}${m.tailCheck.warning ? " warn" : ""}`
    const warnStr = m.warnings.length > 0 ? m.warnings.join(",") : "-"
    lines.push(
      `| ${m.id} | ${slice} (${m.view}) | ${formatStatusTag(m.status)} | ${meanStr} | ${cov} | ${aucStr} | ${incStr} | ${intStr} | ${tailStr} | ${warnStr} |`,
    )
  }

  lines.push(
    "",
    "## How to use this metric report",
    `- At per-round evidence sample sizes (N=${report.data.games}, seedClusters=${report.data.seedClusters}), multiple-comparison correction routinely labels process metrics \`exploratory\` with \`p_adj > 0.05\`. \`exploratory\` only forbids claiming standalone statistical strength proof — it does NOT mean "ignore" or "unactionable".`,
    "- Compare `mean (W vs L)` across metrics to spot operational execution gaps (e.g. R1 damage dealt/taken, unspent dice left, kept-card conversion, or core setup progress).",
    ...(extremeSlices.length > 0
      ? [
          "- Use `## Targeted game slices` below to turn metric divergence into concrete rule fixes: inspect the listed `[favorable-metric-loss]` and `[unfavorable-metric-win]` `gameDir`s in `# Decision-point evidence` (`Full decision-point digest`) to see why opening / mulligan / R1-R2 choices diverged from outcome, and cite the metric id and `gameDir` in `predictionPostmortem` or patch `reason` when addressing them.",
        ]
      : []),
  )

  const unavailableEntries = report.metrics.filter((m) => m.coverage.unavailable > 0)
  if (unavailableEntries.length > 0) {
    lines.push("", "### Unavailable breakdown (unavailable records are never replaced with 0)")
    for (const m of unavailableEntries) {
      const reasons = Object.entries(m.coverage.unavailableByReason)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([reason, count]) => `${reason}=${count}`)
        .join(", ") || "none"
      const byOut = m.coverage.unavailableByOutcome
      lines.push(
        `- ${m.id}: unavailable=${m.coverage.unavailable}/${m.coverage.total}; reasons=[${reasons}]; byOutcome(win=${byOut.win.unavailable}/${byOut.win.total}, draw=${byOut.draw.unavailable}/${byOut.draw.total}, loss=${byOut.loss.unavailable}/${byOut.loss.total})`,
      )
    }
  }

  if (extremeSlices.length > 0) {
    lines.push(
      "",
      "## Targeted game slices (extreme selection — NOT overall win rate)",
      `Selection rule: per metric, up to ${maxSlicesPerSide} measured non-draw games with the most favorable metric value among losses (outcome=0) and up to ${maxSlicesPerSide} with the least favorable value among wins (outcome=1), ordered by direction (lower-is-better reverses extremes), deterministic tie-break (rawSeed, planSide, gameDir, runDir); unavailable records excluded. These targeted extremes diagnose where the metric and final outcome diverge and MUST NOT be interpreted as overall win rate.`,
    )
    for (const group of extremeSlices) {
      const dirLabel = group.direction ?? "higher(default)"
      lines.push("", `- Metric \`${group.id}\` (direction=${dirLabel}):`)
      for (const s of group.favorableLosses) {
        lines.push(
          `  - [favorable-metric-loss] value=${s.value.toFixed(3)}, outcome=${s.outcome}, run=${s.runDirLabel}, game=${s.gameDir}, seed=${s.rawSeed}, side=${s.planSide}, cluster=${s.seedCluster ?? "null"}, rounds=${s.rounds ?? "null"}`,
        )
      }
      for (const s of group.unfavorableWins) {
        lines.push(
          `  - [unfavorable-metric-win] value=${s.value.toFixed(3)}, outcome=${s.outcome}, run=${s.runDirLabel}, game=${s.gameDir}, seed=${s.rawSeed}, side=${s.planSide}, cluster=${s.seedCluster ?? "null"}, rounds=${s.rounds ?? "null"}`,
        )
      }
    }
  }

  lines.push(
    "",
    "Boundary reminder: process metric readouts measure candidate-policy-associated player-perspective quantities only; never assume causal win-rate gain without plan:gate / plan:arena.",
  )
  return lines.join("\n")
}
