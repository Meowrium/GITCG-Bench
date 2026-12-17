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
 * `PlanMetricV1` 逐局统计与报告引擎（`metric-report.ts`）。
 *
 * 设计文档：`docs/character-design-plan.md` §4–§5。
 * 纯函数、确定性、零文件 IO / 网络 / 时钟 / `Math.random`。
 *
 * 核心统计边界：
 * 1. 分层：所有读数先在 `gameVersion × deckCode × opponent(Plan+Gen) × planSide × view` 内计算后加权合并；
 * 2. 簇重采样：统一以显式 `seedCluster` 为重采样单元，缺 `seedCluster` 时区间置 null 并落警告；
 * 3. 平局：`outcome = 0.5` 在二元 ROC-AUC 与分组交叉验证中显式剔除并记 `drawsExcludedFromAuc`，
 *    分布/干涉/尾部分析与胜率均值保留 `0.5` 平局语义；
 * 4. 增量信息（ΔAUC）：严格按 `seedCluster` 分组 k 折交叉验证，只用验证折 OOF 预测计算，绝不报训练集 AUC；
 * 5. 严格禁止在报告状态、标签或说明中使用 `STRONG` / `CONTROLLABLE` / `KEEP` / `PRUNE` 等无预注册裁决词。
 */

import { holmAdjustedPValues } from "./generalization-stats.js"
import type { PlanBoundaryCheckpoint } from "./boundary-snapshots.js"
import type { PlanExprLayerKey, PlanExprPerspective } from "./expression/types.js"
import type {
  PlanMetricDirection,
  PlanMetricUnavailableReason,
  PlanMetricV1,
  PlanMetricView,
} from "./metric-plan.js"

export const PLAN_METRIC_RECORDS_SCHEMA = "plan-metric-records/1" as const
export const PLAN_METRIC_REPORT_SCHEMA = "plan-metric-report/1" as const

export const DEFAULT_METRIC_REPORT_ALPHA = 0.05
export const DEFAULT_METRIC_REPORT_GAMMA = 0.75
export const DEFAULT_METRIC_REPORT_REPLICATES = 500
export const DEFAULT_METRIC_REPORT_SEED = 20261201
export const DEFAULT_METRIC_ENTROPY_BINS = 10

export type PlanMetricSeedUse = "evidence" | "rating" | "metric-confirmation" | "final-analysis"
export type PlanMetricPhase = "exploratory" | "confirmation"
export type PlanMetricStatus = "draft" | "exploratory" | "frozen" | "confirmed" | "not-confirmed" | "unavailable"
export type PlanMetricMultipleComparisonMethod = "holm" | "bonferroni"

export type PlanMetricWarningCode =
  | "missing-data"
  | "missing-seed-cluster"
  | "empty-sample"
  | "draws-excluded"
  | "multiple-comparison"
  | "over-optimization-warning"
  | "small-sample-erank"
  | "insufficient-cv-clusters"
  | "single-class-outcome"
  | "omniscient-not-transferable"

export interface PlanMetricBaselineFeatures {
  readonly hpDiff: number
  readonly aliveCountDiff: number
  readonly energyDiff: number
  readonly summonCountDiff: number
  readonly supportCountDiff: number
  readonly handCountDiff: number
  readonly diceTotal: number
}

export interface PlanMetricGameRecord {
  readonly planId: string
  readonly planSha256: string | null
  readonly planVersion: "GamePlanV1" | "GamePlanV2"
  readonly layer: PlanExprLayerKey
  readonly model: string | null
  readonly deckCode: string
  readonly opponentPlanId: string
  readonly opponentGeneration: string | null
  readonly gameVersion: string
  readonly side: 0 | 1
  readonly planSide: 0 | 1
  readonly rawSeed: number
  readonly seedCluster: string | null
  readonly deriveVersion: number | null
  readonly seedPoolTag: string | null
  readonly runDir: string
  readonly gameDir: string

  readonly id: string
  readonly metricId: string
  readonly expressionId: string
  readonly checkpoint?: PlanBoundaryCheckpoint
  readonly deltaSlices?: readonly [PlanBoundaryCheckpoint, PlanBoundaryCheckpoint]
  readonly view: PlanMetricView
  readonly direction?: PlanMetricDirection
  readonly perspective: PlanExprPerspective
  readonly transferable: boolean
  readonly status: "measured" | "unavailable"
  readonly value: number | null
  readonly reason?: PlanMetricUnavailableReason
  readonly path?: string

  readonly outcome: 0 | 0.5 | 1
  readonly rounds: number | null
  readonly baselineFeatures?: PlanMetricBaselineFeatures | null
}

export interface PlanMetricRecordsFile {
  readonly schema: typeof PLAN_METRIC_RECORDS_SCHEMA
  readonly metricSetId: string
  readonly records: readonly PlanMetricGameRecord[]
}

export interface PlanMetricInterventionPair {
  readonly id: string
  readonly metricId: string
  readonly rawSeed: number
  readonly seedCluster: string | null
  readonly planSide: 0 | 1
  readonly stratumKey: string
  readonly baseStatus: "measured" | "unavailable"
  readonly candidateStatus: "measured" | "unavailable"
  readonly baseValue: number | null
  readonly candidateValue: number | null
  readonly deltaMetric: number | null
  readonly baseOutcome: 0 | 0.5 | 1
  readonly candidateOutcome: 0 | 0.5 | 1
  readonly deltaOutcome: number
  readonly decisionChanged: boolean | null
}

export interface PlanMetricConfidenceInterval {
  readonly lower: number
  readonly upper: number
  readonly level: number
  readonly replicates: number
  readonly clusters: number
}

export interface PlanMetricAucSummary {
  readonly estimate: number | null
  readonly discriminationD: number | null
  readonly earlyScore: number | null
  readonly earlyRound: 1 | 2 | null
  readonly gamma: number
  readonly clusterCi: PlanMetricConfidenceInterval | null
  readonly pValue: number | null
  readonly adjustedPValue: number | null
  readonly direction: PlanMetricDirection | null
  readonly nonDrawN: number
  readonly drawsExcluded: number
  readonly eligibleStrata: number
  readonly excludedStrata: number
}

export interface PlanMetricInterventionSummary {
  readonly pairsTotal: number
  readonly pairsMeasured: number
  readonly changedDecisionRate: number | null
  readonly deltaMetricMean: number | null
  readonly deltaMetricCi: PlanMetricConfidenceInterval | null
  readonly deltaOutcomeMean: number | null
}

export interface PlanMetricIncrementalAucSummary {
  readonly aucBase: number | null
  readonly aucWithMetric: number | null
  readonly estimate: number | null
  readonly clusterCi: PlanMetricConfidenceInterval | null
  readonly folds: number
  readonly nonDrawN: number
}

export interface PlanMetricDistributionSummary {
  readonly measuredN: number
  readonly nonZeroRate: number | null
  readonly distinctCount: number
  readonly mean: number | null
  readonly variance: number | null
  readonly binnedEntropy: number | null
}

export interface PlanMetricTailCheckSummary {
  readonly measuredN: number
  readonly bucketN: number
  readonly orientation: PlanMetricDirection | null
  readonly top20MeanOutcome: number | null
  readonly mid20MeanOutcome: number | null
  readonly diff: number | null
  readonly clusterCi: PlanMetricConfidenceInterval | null
  readonly warning: boolean
}

export interface PlanMetricOutcomeMissingness {
  readonly win: { readonly total: number; readonly unavailable: number }
  readonly draw: { readonly total: number; readonly unavailable: number }
  readonly loss: { readonly total: number; readonly unavailable: number }
}

export interface PlanMetricReportEntry {
  readonly id: string
  readonly metricId: string
  readonly expressionId: string
  readonly layer: PlanExprLayerKey
  readonly view: PlanMetricView
  readonly perspective: PlanExprPerspective
  readonly transferable: boolean
  readonly checkpoint?: PlanBoundaryCheckpoint
  readonly deltaSlices?: readonly [PlanBoundaryCheckpoint, PlanBoundaryCheckpoint]
  readonly status: PlanMetricStatus
  readonly coverage: {
    readonly total: number
    readonly measured: number
    readonly unavailable: number
    readonly measurableRate: number
    readonly unavailableByReason: Readonly<Record<string, number>>
    readonly unavailableByOutcome: PlanMetricOutcomeMissingness
  }
  readonly distribution: PlanMetricDistributionSummary
  readonly auc: PlanMetricAucSummary
  readonly intervention: PlanMetricInterventionSummary | null
  readonly incrementalAuc: PlanMetricIncrementalAucSummary
  readonly tailCheck: PlanMetricTailCheckSummary
  readonly warnings: readonly PlanMetricWarningCode[]
}

export interface PlanMetricEffectiveRankSummary {
  readonly value: number | null
  readonly commonMeasuredN: number
  readonly metricCount: number
  readonly activeMetricCount: number
  readonly shrinkage: number
  readonly constantMetricIds: readonly string[]
  readonly warnings: readonly PlanMetricWarningCode[]
}

export interface PlanMetricReportDataMeta {
  readonly generation: number | null
  readonly seedUse: PlanMetricSeedUse
  readonly phase: PlanMetricPhase
  readonly poolId: string | null
  readonly games: number
  readonly records: number
  readonly seedClusters: number
  readonly strata: number
  readonly missingSeedClusterCount: number
  readonly multipleComparison: PlanMetricMultipleComparisonMethod
  readonly candidateMetricCount: number
  readonly alpha: number
  readonly gamma: number
  readonly replicates: number
}

export interface PlanMetricReportV1 {
  readonly schema: typeof PLAN_METRIC_REPORT_SCHEMA
  readonly metricSetId: string
  readonly data: PlanMetricReportDataMeta
  readonly coverage: {
    readonly measured: number
    readonly unavailable: number
    readonly drawsExcludedFromAuc: number
    readonly perspectives: readonly PlanExprPerspective[]
    readonly allTransferable: boolean
  }
  readonly effectiveRank: PlanMetricEffectiveRankSummary
  readonly metrics: readonly PlanMetricReportEntry[]
  readonly notes: readonly string[]
}

export interface ComputePlanMetricReportOptions {
  readonly generation?: number | null
  readonly seedUse?: PlanMetricSeedUse
  readonly phase?: PlanMetricPhase
  readonly poolId?: string | null
  readonly multipleComparison?: PlanMetricMultipleComparisonMethod
  readonly alpha?: number
  readonly gamma?: number
  readonly replicates?: number
  readonly seed?: number
  readonly entropyBins?: number
}

export interface ComputePlanMetricReportInput {
  readonly metricSetId: string
  readonly metrics: readonly PlanMetricV1[]
  readonly records: readonly PlanMetricGameRecord[]
  readonly interventionPairs?: readonly PlanMetricInterventionPair[]
  readonly options?: ComputePlanMetricReportOptions
}

// ── 确定性伪随机与数值原语 ─────────────────────────────────────────────────

function fmix32(value: number): number {
  let h = value >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x21f0aaad)
  h ^= h >>> 15
  h = Math.imul(h, 0x735a2d97)
  h ^= h >>> 15
  return h >>> 0
}

function hashString(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return fmix32(hash >>> 0)
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function percentileOf(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  if (sorted.length === 1) return sorted[0]!
  const index = p * (sorted.length - 1)
  const lo = Math.floor(index)
  const hi = Math.min(sorted.length - 1, Math.ceil(index))
  const weight = index - lo
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

/** 固定分层键：`gameVersion × deckCode × opponent(Plan+Gen) × planSide × view` */
export function metricStratumKeyOf(
  record: Pick<
    PlanMetricGameRecord,
    "gameVersion" | "deckCode" | "opponentPlanId" | "opponentGeneration" | "planSide" | "view"
  >,
): string {
  return [
    record.gameVersion,
    record.deckCode,
    `${record.opponentPlanId}:${record.opponentGeneration ?? ""}`,
    String(record.planSide),
    record.view,
  ].join("\u0000")
}

// ── 精确 ROC-AUC 与分层聚合 ────────────────────────────────────────────────

/**
 * 基于 Mann-Whitney U 统计量（含同分平均中位秩）的精确二元 ROC-AUC。
 * 若正类或负类样本数为 0，返回 `null`。
 */
export function computeBinaryRocAuc(
  pairs: readonly { readonly score: number; readonly label: 0 | 1 }[],
): number | null {
  let nPos = 0
  let nNeg = 0
  for (const p of pairs) {
    if (!Number.isFinite(p.score)) return null
    if (p.label === 1) nPos++
    else nNeg++
  }
  if (nPos === 0 || nNeg === 0) return null

  const sorted = [...pairs].sort((a, b) => a.score - b.score)
  let rankSumPos = 0
  let i = 0
  while (i < sorted.length) {
    let j = i + 1
    while (j < sorted.length && sorted[j]!.score === sorted[i]!.score) j++
    // 1-based rank range: [i + 1, j]
    const avgRank = (i + 1 + j) / 2
    for (let k = i; k < j; k++) {
      if (sorted[k]!.label === 1) rankSumPos += avgRank
    }
    i = j
  }
  const u = rankSumPos - (nPos * (nPos + 1)) / 2
  return u / (nPos * nNeg)
}

export interface StratifiedAucResult {
  readonly estimate: number | null
  readonly nonDrawN: number
  readonly drawsExcluded: number
  readonly eligibleStrata: number
  readonly excludedStrata: number
}

export interface AucInputRow {
  readonly score: number
  readonly outcome: 0 | 0.5 | 1
  readonly stratumKey: string
}

/** 分层计算二元 ROC-AUC（剔除 `outcome === 0.5` 平局并单独计数），按合格层非平局样本量加权汇总 */
export function computeStratifiedRocAuc(rows: readonly AucInputRow[]): StratifiedAucResult {
  let drawsExcluded = 0
  const byStratum = new Map<string, Array<{ score: number; label: 0 | 1 }>>()
  for (const row of rows) {
    if (!Number.isFinite(row.score)) continue
    if (row.outcome === 0.5) {
      drawsExcluded++
      continue
    }
    const label: 0 | 1 = row.outcome === 1 ? 1 : 0
    const list = byStratum.get(row.stratumKey) ?? []
    list.push({ score: row.score, label })
    byStratum.set(row.stratumKey, list)
  }

  let eligibleStrata = 0
  let excludedStrata = 0
  let weightedSum = 0
  let totalWeight = 0

  for (const key of [...byStratum.keys()].sort()) {
    const pairs = byStratum.get(key)!
    const auc = computeBinaryRocAuc(pairs)
    if (auc === null) {
      excludedStrata++
      continue
    }
    eligibleStrata++
    weightedSum += auc * pairs.length
    totalWeight += pairs.length
  }

  return {
    estimate: totalWeight > 0 ? weightedSum / totalWeight : null,
    nonDrawN: totalWeight,
    drawsExcluded,
    eligibleStrata,
    excludedStrata,
  }
}

// ── 等宽分箱熵 ──────────────────────────────────────────────────────────────

/** 分布等宽分箱熵（单位：bit；全相等或空集返回 0） */
export function computeBinnedEntropy(
  values: readonly number[],
  bins: number = DEFAULT_METRIC_ENTROPY_BINS,
): number {
  const finite = values.filter((v) => Number.isFinite(v))
  if (finite.length === 0) return 0
  let minVal = finite[0]!
  let maxVal = finite[0]!
  for (const v of finite) {
    if (v < minVal) minVal = v
    if (v > maxVal) maxVal = v
  }
  if (maxVal === minVal || bins <= 1) return 0

  const counts = new Array<number>(bins).fill(0)
  const width = (maxVal - minVal) / bins
  for (const v of finite) {
    const rawIdx = Math.floor((v - minVal) / width)
    const idx = Math.max(0, Math.min(bins - 1, rawIdx))
    counts[idx]!++
  }
  let entropy = 0
  for (const count of counts) {
    if (count === 0) continue
    const p = count / finite.length
    entropy -= p * Math.log2(p)
  }
  return normalizeZero(entropy)
}

// ── SeedCluster Bootstrap 区间与 p 值 ──────────────────────────────────────

export interface ClusterBootstrapResult {
  readonly ci: PlanMetricConfidenceInterval | null
  readonly pValue: number | null
  readonly missingSeedCluster: boolean
  readonly clusterCount: number
}

export function computeClusterBootstrapCi<T>(input: {
  readonly items: readonly T[]
  readonly clusterKeyOf: (item: T) => string | null
  readonly computeEstimate: (sampled: readonly T[]) => number | null
  readonly nullValue?: number
  readonly alpha?: number
  readonly replicates?: number
  readonly seed?: number
  readonly key?: string
}): ClusterBootstrapResult {
  const alpha = input.alpha ?? DEFAULT_METRIC_REPORT_ALPHA
  const replicates = input.replicates ?? DEFAULT_METRIC_REPORT_REPLICATES
  const seed = input.seed ?? DEFAULT_METRIC_REPORT_SEED
  if (input.items.length === 0) {
    return { ci: null, pValue: null, missingSeedCluster: false, clusterCount: 0 }
  }

  const byCluster = new Map<string, T[]>()
  for (const item of input.items) {
    const cluster = input.clusterKeyOf(item)
    if (cluster === null || cluster.length === 0) {
      return { ci: null, pValue: null, missingSeedCluster: true, clusterCount: 0 }
    }
    const list = byCluster.get(cluster) ?? []
    list.push(item)
    byCluster.set(cluster, list)
  }

  const clusters = [...byCluster.keys()].sort()
  if (clusters.length === 0) {
    return { ci: null, pValue: null, missingSeedCluster: false, clusterCount: 0 }
  }

  const rng = mulberry32(fmix32((seed ^ hashString(input.key ?? "")) >>> 0))
  const samples: number[] = []
  for (let rep = 0; rep < replicates; rep++) {
    const sampled: T[] = []
    for (let j = 0; j < clusters.length; j++) {
      const idx = Math.floor(rng() * clusters.length)
      const group = byCluster.get(clusters[idx]!)!
      for (const item of group) sampled.push(item)
    }
    const est = input.computeEstimate(sampled)
    if (est !== null && Number.isFinite(est)) {
      samples.push(est)
    }
  }

  if (samples.length < 20) {
    return { ci: null, pValue: null, missingSeedCluster: false, clusterCount: clusters.length }
  }

  samples.sort((a, b) => a - b)
  const lower = percentileOf(samples, alpha / 2)
  const upper = percentileOf(samples, 1 - alpha / 2)

  let pValue: number | null = null
  if (input.nullValue !== undefined) {
    let le = 0
    let ge = 0
    for (const s of samples) {
      if (s <= input.nullValue) le++
      if (s >= input.nullValue) ge++
    }
    const minTail = Math.min(le, ge)
    pValue = Math.min(1, (2 * (minTail + 1)) / (samples.length + 1))
  }

  return {
    ci: {
      lower,
      upper,
      level: 1 - alpha,
      replicates: samples.length,
      clusters: clusters.length,
    },
    pValue,
    missingSeedCluster: false,
    clusterCount: clusters.length,
  }
}

// ── 分组 k 折交叉验证逻辑回归与 ΔAUC ─────────────────────────────────────

function baselineFeatureVectorOf(f: PlanMetricBaselineFeatures): number[] {
  return [
    f.hpDiff,
    f.aliveCountDiff,
    f.energyDiff,
    f.summonCountDiff,
    f.supportCountDiff,
    f.handCountDiff,
    f.diceTotal,
  ]
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const e = Math.exp(-z)
    return 1 / (1 + e)
  }
  const e = Math.exp(z)
  return e / (1 + e)
}

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!
  return sum
}

/** 高斯消元解小规模对称正定线性方程组 `A x = b` */
function solveLinearSystem(A: readonly (readonly number[])[], b: readonly number[]): number[] | null {
  const n = b.length
  const M = A.map((row, idx) => [...row, b[idx]!])
  for (let col = 0; col < n; col++) {
    let pivot = col
    let bestAbs = Math.abs(M[col]![col]!)
    for (let row = col + 1; row < n; row++) {
      const cand = Math.abs(M[row]![col]!)
      if (cand > bestAbs) {
        bestAbs = cand
        pivot = row
      }
    }
    if (bestAbs < 1e-12) return null
    if (pivot !== col) {
      const tmp = M[col]!
      M[col] = M[pivot]!
      M[pivot] = tmp
    }
    const diag = M[col]![col]!
    for (let row = col + 1; row < n; row++) {
      const factor = M[row]![col]! / diag
      for (let k = col; k <= n; k++) {
        M[row]![k]! -= factor * M[col]![k]!
      }
    }
  }
  const x = new Array<number>(n).fill(0)
  for (let row = n - 1; row >= 0; row--) {
    let rhs = M[row]![n]!
    for (let col = row + 1; col < n; col++) {
      rhs -= M[row]![col]! * x[col]!
    }
    x[row] = rhs / M[row]![row]!
  }
  return x
}

/** 仅按训练折计算标准化参数并拟合 L2 逻辑回归（截距不惩罚；阻尼牛顿 + Armijo 线搜索） */
function fitAndPredictLogistic(
  trainX: readonly (readonly number[])[],
  trainY: readonly (0 | 1)[],
  valX: readonly (readonly number[])[],
  l2 = 1.0,
): number[] {
  const d = trainX[0]?.length ?? 0
  const n = trainX.length
  if (n === 0 || d === 0) return valX.map(() => 0.5)

  const posCount = trainY.filter((y) => y === 1).length
  if (posCount === 0 || posCount === n) {
    const p = posCount / n
    return valX.map(() => p)
  }

  // 仅用训练折标准化（防数据泄漏）
  const means = new Array<number>(d).fill(0)
  const stds = new Array<number>(d).fill(1)
  for (let j = 0; j < d; j++) {
    let s = 0
    for (let i = 0; i < n; i++) s += trainX[i]![j]!
    const mean = s / n
    means[j] = mean
    let sq = 0
    for (let i = 0; i < n; i++) {
      const diff = trainX[i]![j]! - mean
      sq += diff * diff
    }
    const sd = Math.sqrt(sq / n)
    stds[j] = sd > 1e-8 ? sd : 1
  }

  const design = (rows: readonly (readonly number[])[]): number[][] =>
    rows.map((r) => [1, ...r.map((val, j) => (stds[j]! === 1 && means[j]! === val ? 0 : (val - means[j]!) / stds[j]!))])

  const Xtr = design(trainX)
  const Xva = design(valX)
  const p = d + 1
  let w = new Array<number>(p).fill(0)

  const objectiveOf = (weights: readonly number[]): number => {
    let loss = 0
    for (let i = 0; i < n; i++) {
      const z = dot(Xtr[i]!, weights)
      const y = trainY[i]!
      loss += Math.log1p(Math.exp(z > 0 ? -z : z)) + (z > 0 ? z : 0) - y * z
    }
    for (let j = 1; j < p; j++) {
      loss += 0.5 * l2 * weights[j]! * weights[j]!
    }
    return loss
  }

  let currentObj = objectiveOf(w)
  for (let iter = 0; iter < 25; iter++) {
    const grad = new Array<number>(p).fill(0)
    const H: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0))
    for (let i = 0; i < n; i++) {
      const xi = Xtr[i]!
      const prob = sigmoid(dot(xi, w))
      const err = prob - trainY[i]!
      const wt = Math.max(prob * (1 - prob), 1e-6)
      for (let a = 0; a < p; a++) {
        grad[a]! += err * xi[a]!
        for (let b = 0; b <= a; b++) {
          H[a]![b]! += wt * xi[a]! * xi[b]!
        }
      }
    }
    H[0]![0]! += 1e-6
    for (let j = 1; j < p; j++) {
      grad[j]! += l2 * w[j]!
      H[j]![j]! += l2
      for (let b = 0; b < j; b++) H[b]![j] = H[j]![b]!
    }

    const negGrad = grad.map((g) => -g)
    const step = solveLinearSystem(H, negGrad)
    if (step === null) break
    const stepNorm = Math.hypot(...step)
    if (stepNorm < 1e-7) break

    let stepSize = 1.0
    const directional = dot(grad, step)
    let accepted = false
    for (let ls = 0; ls < 12; ls++) {
      const cand = w.map((wj, j) => wj + stepSize * step[j]!)
      const candObj = objectiveOf(cand)
      if (candObj <= currentObj + 1e-4 * stepSize * directional) {
        w = cand
        currentObj = candObj
        accepted = true
        break
      }
      stepSize *= 0.5
    }
    if (!accepted) break
  }

  return Xva.map((xv) => sigmoid(dot(xv, w)))
}

export interface GroupedIncrementalAucOptions {
  readonly alpha?: number
  readonly replicates?: number
  readonly seed?: number
  readonly metricKey?: string
}

export interface GroupedIncrementalAucResult extends PlanMetricIncrementalAucSummary {
  readonly warnings: readonly PlanMetricWarningCode[]
}

/** 按 `seedCluster` 分组 k 折交叉验证计算增量 AUC（`AUC_val(B_t ∪ {M}) - AUC_val(B_t)`） */
export function computeGroupedIncrementalAuc(
  records: readonly PlanMetricGameRecord[],
  options: GroupedIncrementalAucOptions = {},
): GroupedIncrementalAucResult {
  const alpha = options.alpha ?? DEFAULT_METRIC_REPORT_ALPHA
  const replicates = options.replicates ?? DEFAULT_METRIC_REPORT_REPLICATES
  const seed = options.seed ?? DEFAULT_METRIC_REPORT_SEED

  const eligible = records.filter(
    (r) =>
      r.status === "measured"
      && r.value !== null
      && Number.isFinite(r.value)
      && r.outcome !== 0.5
      && r.baselineFeatures !== undefined
      && r.baselineFeatures !== null
      && r.seedCluster !== null
      && r.seedCluster.length > 0,
  )

  const uniqueClusters = [...new Set(eligible.map((r) => r.seedCluster!))].sort(
    (a, b) => hashString(`${a}:${seed}`) - hashString(`${b}:${seed}`) || (a < b ? -1 : a > b ? 1 : 0),
  )
  const posN = eligible.filter((r) => r.outcome === 1).length
  const negN = eligible.length - posN

  if (uniqueClusters.length < 4 || posN < 2 || negN < 2) {
    return {
      aucBase: null,
      aucWithMetric: null,
      estimate: null,
      clusterCi: null,
      folds: 0,
      nonDrawN: eligible.length,
      warnings: ["insufficient-cv-clusters"],
    }
  }

  const folds = Math.min(5, uniqueClusters.length)
  const clusterToFold = new Map<string, number>()
  uniqueClusters.forEach((c, idx) => clusterToFold.set(c, idx % folds))

  const oofRows: Array<{
    readonly stratumKey: string
    readonly seedCluster: string
    readonly outcome: 0 | 1
    readonly pBase: number
    readonly pWith: number
  }> = []

  for (let fold = 0; fold < folds; fold++) {
    const train = eligible.filter((r) => clusterToFold.get(r.seedCluster!) !== fold)
    const val = eligible.filter((r) => clusterToFold.get(r.seedCluster!) === fold)
    if (train.length === 0 || val.length === 0) continue

    const trainY = train.map((r): 0 | 1 => (r.outcome === 1 ? 1 : 0))
    const trainBaseX = train.map((r) => baselineFeatureVectorOf(r.baselineFeatures!))
    const valBaseX = val.map((r) => baselineFeatureVectorOf(r.baselineFeatures!))
    const pBase = fitAndPredictLogistic(trainBaseX, trainY, valBaseX)

    const trainWithX = train.map((r) => [...baselineFeatureVectorOf(r.baselineFeatures!), r.value!])
    const valWithX = val.map((r) => [...baselineFeatureVectorOf(r.baselineFeatures!), r.value!])
    const pWith = fitAndPredictLogistic(trainWithX, trainY, valWithX)

    for (let i = 0; i < val.length; i++) {
      const r = val[i]!
      oofRows.push({
        stratumKey: metricStratumKeyOf(r),
        seedCluster: r.seedCluster!,
        outcome: r.outcome === 1 ? 1 : 0,
        pBase: pBase[i]!,
        pWith: pWith[i]!,
      })
    }
  }

  const baseAuc = computeStratifiedRocAuc(
    oofRows.map((o) => ({ score: o.pBase, outcome: o.outcome, stratumKey: o.stratumKey })),
  )
  const withAuc = computeStratifiedRocAuc(
    oofRows.map((o) => ({ score: o.pWith, outcome: o.outcome, stratumKey: o.stratumKey })),
  )
  const estimate =
    baseAuc.estimate !== null && withAuc.estimate !== null
      ? withAuc.estimate - baseAuc.estimate
      : null

  const boot = computeClusterBootstrapCi({
    items: oofRows,
    clusterKeyOf: (o) => o.seedCluster,
    computeEstimate: (sampled) => {
      const b = computeStratifiedRocAuc(
        sampled.map((o) => ({ score: o.pBase, outcome: o.outcome, stratumKey: o.stratumKey })),
      )
      const w = computeStratifiedRocAuc(
        sampled.map((o) => ({ score: o.pWith, outcome: o.outcome, stratumKey: o.stratumKey })),
      )
      return b.estimate !== null && w.estimate !== null ? w.estimate - b.estimate : null
    },
    alpha,
    replicates,
    seed: (seed ^ 0x9e3779b9) >>> 0,
    key: `inc-auc:${options.metricKey ?? ""}`,
  })

  return {
    aucBase: baseAuc.estimate,
    aucWithMetric: withAuc.estimate,
    estimate,
    clusterCi: boot.ci,
    folds,
    nonDrawN: oofRows.length,
    warnings: [],
  }
}

// ── 有效秩（收缩相关矩阵 + 确定性 Jacobi 特征值）───────────────────────────

/** 对称矩阵特征值分解（经典 Jacobi 旋转；纯函数、确定序） */
function symmetricEigenvalues(matrix: readonly (readonly number[])[]): number[] {
  const n = matrix.length
  if (n === 0) return []
  const A = matrix.map((r) => [...r])
  const maxSweeps = 50 * n * n
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let p = 0
    let q = 1
    let maxOff = 0
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const val = Math.abs(A[i]![j]!)
        if (val > maxOff) {
          maxOff = val
          p = i
          q = j
        }
      }
    }
    if (maxOff < 1e-12) break
    const app = A[p]![p]!
    const aqq = A[q]![q]!
    const apq = A[p]![q]!
    const tau = (aqq - app) / (2 * apq)
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau))
    const c = 1 / Math.sqrt(1 + t * t)
    const s = t * c

    A[p]![p] = app - t * apq
    A[q]![q] = aqq + t * apq
    A[p]![q] = 0
    A[q]![p] = 0

    for (let k = 0; k < n; k++) {
      if (k === p || k === q) continue
      const akp = A[k]![p]!
      const akq = A[k]![q]!
      A[k]![p] = c * akp - s * akq
      A[p]![k] = A[k]![p]!
      A[k]![q] = s * akp + c * akq
      A[q]![k] = A[k]![q]!
    }
  }
  return Array.from({ length: n }, (_, i) => A[i]![i]!)
}

/** 指标集线性有效秩 `eRank(R) = exp(-Σ p_j ln p_j)`（仅在共同可测量样本上计算并做半正定收缩） */
export function computeEffectiveRank(
  records: readonly PlanMetricGameRecord[],
  metricIds: readonly string[],
): PlanMetricEffectiveRankSummary {
  const uniqueIds = [...new Set(metricIds)]
  const idSet = new Set(uniqueIds)
  const byGame = new Map<string, Map<string, number>>()
  for (const r of records) {
    if (!idSet.has(r.id)) continue
    if (r.status !== "measured" || r.value === null || !Number.isFinite(r.value)) continue
    const gameKey = `${r.runDir}\u0000${r.gameDir}\u0000${r.planSide}`
    const m = byGame.get(gameKey) ?? new Map<string, number>()
    m.set(r.id, r.value)
    byGame.set(gameKey, m)
  }

  const completeGames: Array<Map<string, number>> = []
  for (const gameKey of [...byGame.keys()].sort()) {
    const row = byGame.get(gameKey)!
    if (uniqueIds.every((id) => row.has(id))) {
      completeGames.push(row)
    }
  }

  const commonMeasuredN = completeGames.length
  const warnings: PlanMetricWarningCode[] = []
  if (commonMeasuredN < 5 * uniqueIds.length && uniqueIds.length >= 2) {
    warnings.push("small-sample-erank")
  }

  const constantMetricIds: string[] = []
  const activeIds: string[] = []
  const means = new Map<string, number>()
  const stds = new Map<string, number>()

  for (const id of uniqueIds) {
    if (commonMeasuredN === 0) {
      constantMetricIds.push(id)
      continue
    }
    const vals = completeGames.map((g) => g.get(id)!)
    const mean = vals.reduce((a, b) => a + b, 0) / commonMeasuredN
    const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / commonMeasuredN
    if (variance <= 1e-12) {
      constantMetricIds.push(id)
    } else {
      activeIds.push(id)
      means.set(id, mean)
      stds.set(id, Math.sqrt(variance))
    }
  }

  const k = activeIds.length
  if (k < 2 || commonMeasuredN < 3) {
    return {
      value: k === 1 && commonMeasuredN >= 3 ? 1 : null,
      commonMeasuredN,
      metricCount: uniqueIds.length,
      activeMetricCount: k,
      shrinkage: 0,
      constantMetricIds,
      warnings,
    }
  }

  const zCols = activeIds.map((id) => {
    const mean = means.get(id)!
    const std = stds.get(id)!
    return completeGames.map((g) => (g.get(id)! - mean) / std)
  })

  const shrinkage = commonMeasuredN < 5 * k ? 0.2 : 0.05
  const R: number[][] = Array.from({ length: k }, (_, i) =>
    Array.from({ length: k }, (__, j) => {
      if (i === j) return 1
      let cov = 0
      const ci = zCols[i]!
      const cj = zCols[j]!
      for (let nIdx = 0; nIdx < commonMeasuredN; nIdx++) {
        cov += ci[nIdx]! * cj[nIdx]!
      }
      const r = cov / commonMeasuredN
      return (1 - shrinkage) * r
    }),
  )

  const eigenvalues = symmetricEigenvalues(R).map((v) => (v > 0 ? v : 0))
  const eigSum = eigenvalues.reduce((a, b) => a + b, 0)
  if (eigSum <= 0) {
    return {
      value: null,
      commonMeasuredN,
      metricCount: uniqueIds.length,
      activeMetricCount: k,
      shrinkage,
      constantMetricIds,
      warnings,
    }
  }

  let shannon = 0
  for (const eig of eigenvalues) {
    if (eig <= 0) continue
    const p = eig / eigSum
    shannon -= p * Math.log(p)
  }

  return {
    value: Math.exp(shannon),
    commonMeasuredN,
    metricCount: uniqueIds.length,
    activeMetricCount: k,
    shrinkage,
    constantMetricIds,
    warnings,
  }
}

// ── 尾部高分段检查（over-optimization-warning）─────────────────────────────

export function computeTailOverOptimization(input: {
  readonly measuredRows: readonly PlanMetricGameRecord[]
  readonly orientation: PlanMetricDirection | null
  readonly alpha?: number
  readonly replicates?: number
  readonly seed?: number
  readonly metricKey?: string
}): PlanMetricTailCheckSummary {
  const rows = input.measuredRows.filter((r) => r.status === "measured" && r.value !== null && Number.isFinite(r.value))
  const n = rows.length
  const distinctCount = new Set(rows.map((r) => r.value!)).size
  if (n < 10 || distinctCount < 3 || input.orientation === null) {
    return {
      measuredN: n,
      bucketN: 0,
      orientation: input.orientation,
      top20MeanOutcome: null,
      mid20MeanOutcome: null,
      diff: null,
      clusterCi: null,
      warning: false,
    }
  }

  const orientation = input.orientation
  const bucketN = Math.max(1, Math.floor(0.2 * n))
  const midStart = Math.floor(0.4 * n)

  const sliceDiffOf = (sample: readonly PlanMetricGameRecord[]): {
    topMean: number
    midMean: number
    diff: number
  } | null => {
    if (sample.length < 10) return null
    const sorted = [...sample].sort((a, b) => {
      const dv = orientation === "higher" ? b.value! - a.value! : a.value! - b.value!
      if (dv !== 0) return dv
      return (
        (a.runDir < b.runDir ? -1 : a.runDir > b.runDir ? 1 : 0)
        || (a.gameDir < b.gameDir ? -1 : a.gameDir > b.gameDir ? 1 : 0)
        || a.rawSeed - b.rawSeed
        || a.planSide - b.planSide
      )
    })
    const k = Math.max(1, Math.floor(0.2 * sorted.length))
    const ms = Math.floor(0.4 * sorted.length)
    const topSlice = sorted.slice(0, k)
    const midSlice = sorted.slice(ms, ms + k)
    if (topSlice.length === 0 || midSlice.length === 0) return null
    const topMean = topSlice.reduce((s, r) => s + r.outcome, 0) / topSlice.length
    const midMean = midSlice.reduce((s, r) => s + r.outcome, 0) / midSlice.length
    return { topMean, midMean, diff: topMean - midMean }
  }

  const obs = sliceDiffOf(rows)
  if (obs === null) {
    return {
      measuredN: n,
      bucketN: 0,
      orientation,
      top20MeanOutcome: null,
      mid20MeanOutcome: null,
      diff: null,
      clusterCi: null,
      warning: false,
    }
  }

  const boot = computeClusterBootstrapCi({
    items: rows,
    clusterKeyOf: (r) => r.seedCluster,
    computeEstimate: (sampled) => sliceDiffOf(sampled)?.diff ?? null,
    alpha: input.alpha,
    replicates: input.replicates,
    seed: ((input.seed ?? DEFAULT_METRIC_REPORT_SEED) ^ 0x517cc1b7) >>> 0,
    key: `tail:${input.metricKey ?? ""}`,
  })

  const warning = obs.diff < 0 && (boot.ci === null || boot.ci.upper < 0)
  return {
    measuredN: n,
    bucketN,
    orientation,
    top20MeanOutcome: obs.topMean,
    mid20MeanOutcome: obs.midMean,
    diff: obs.diff,
    clusterCi: boot.ci,
    warning,
  }
}

// ── 配对可控性干预分析 ──────────────────────────────────────────────────────

function summarizeIntervention(input: {
  readonly pairs: readonly PlanMetricInterventionPair[]
  readonly alpha: number
  readonly replicates: number
  readonly seed: number
  readonly metricKey: string
}): { summary: PlanMetricInterventionSummary; missingCluster: boolean } {
  const pairs = input.pairs
  const measurable = pairs.filter(
    (p) => p.baseStatus === "measured" && p.candidateStatus === "measured" && p.deltaMetric !== null && Number.isFinite(p.deltaMetric),
  )
  const decisionKnown = pairs.filter((p) => p.decisionChanged !== null)
  const changedDecisionRate = decisionKnown.length > 0
    ? decisionKnown.filter((p) => p.decisionChanged === true).length / decisionKnown.length
    : null
  const deltaMetricMean = measurable.length > 0
    ? measurable.reduce((s, p) => s + p.deltaMetric!, 0) / measurable.length
    : null
  const deltaOutcomeMean = pairs.length > 0
    ? pairs.reduce((s, p) => s + p.deltaOutcome, 0) / pairs.length
    : null

  const boot = computeClusterBootstrapCi({
    items: measurable,
    clusterKeyOf: (p) => p.seedCluster,
    computeEstimate: (sampled) => {
      if (sampled.length === 0) return null
      return sampled.reduce((s, p) => s + p.deltaMetric!, 0) / sampled.length
    },
    alpha: input.alpha,
    replicates: input.replicates,
    seed: (input.seed ^ 0x85ebca6b) >>> 0,
    key: `interv:${input.metricKey}`,
  })

  return {
    summary: {
      pairsTotal: pairs.length,
      pairsMeasured: measurable.length,
      changedDecisionRate,
      deltaMetricMean,
      deltaMetricCi: boot.ci,
      deltaOutcomeMean,
    },
    missingCluster: boot.missingSeedCluster,
  }
}

// ── 完整报告组装与 Markdown 渲染 ────────────────────────────────────────────

/** 计算 `plan-metric-report/1` 报告（纯函数、确定性、无禁词标签） */
export function computePlanMetricReport(input: ComputePlanMetricReportInput): PlanMetricReportV1 {
  const opts = input.options ?? {}
  const seedUse: PlanMetricSeedUse = opts.seedUse ?? "evidence"
  const phase: PlanMetricPhase = opts.phase ?? "exploratory"
  const multipleComparison: PlanMetricMultipleComparisonMethod = opts.multipleComparison ?? "holm"
  const alpha = opts.alpha ?? DEFAULT_METRIC_REPORT_ALPHA
  const gamma = opts.gamma ?? DEFAULT_METRIC_REPORT_GAMMA
  const replicates = opts.replicates ?? DEFAULT_METRIC_REPORT_REPLICATES
  const seed = opts.seed ?? DEFAULT_METRIC_REPORT_SEED
  const entropyBins = opts.entropyBins ?? DEFAULT_METRIC_ENTROPY_BINS

  const byMetricId = new Map<string, PlanMetricGameRecord[]>()
  for (const m of input.metrics) byMetricId.set(m.id, [])
  for (const rec of input.records) {
    const bucket = byMetricId.get(rec.id)
    if (bucket !== undefined) bucket.push(rec)
  }

  const intervById = new Map<string, PlanMetricInterventionPair[]>()
  for (const pair of input.interventionPairs ?? []) {
    const bucket = intervById.get(pair.id) ?? []
    bucket.push(pair)
    intervById.set(pair.id, bucket)
  }

  const gameKeys = new Set<string>()
  const clusterKeys = new Set<string>()
  const strataKeys = new Set<string>()
  const drawGameKeys = new Set<string>()
  const perspectives = new Set<PlanExprPerspective>()
  let missingSeedClusterCount = 0
  let totalMeasured = 0
  let totalUnavailable = 0
  let allTransferable = true

  for (const rec of input.records) {
    const gk = `${rec.runDir}\u0000${rec.gameDir}\u0000${rec.planSide}`
    gameKeys.add(gk)
    if (rec.outcome === 0.5) drawGameKeys.add(gk)
    if (rec.seedCluster !== null && rec.seedCluster.length > 0) clusterKeys.add(rec.seedCluster)
    else missingSeedClusterCount++
    strataKeys.add(metricStratumKeyOf(rec))
    perspectives.add(rec.perspective)
    if (!rec.transferable) allTransferable = false
    if (rec.status === "measured") totalMeasured++
    else totalUnavailable++
  }

  const candidateMetricCount = input.metrics.length
  const rawMetrics = input.metrics.map((metric) => {
    const rows = byMetricId.get(metric.id) ?? []
    const measuredRows = rows.filter((r) => r.status === "measured" && r.value !== null && Number.isFinite(r.value))
    const unavailableRows = rows.filter((r) => r.status === "unavailable")
    const unavailableByReason: Record<string, number> = {}
    for (const r of unavailableRows) {
      const reason = r.reason ?? "unknown"
      unavailableByReason[reason] = (unavailableByReason[reason] ?? 0) + 1
    }
    const sortedReasons: Record<string, number> = {}
    for (const key of Object.keys(unavailableByReason).sort()) {
      sortedReasons[key] = unavailableByReason[key]!
    }

    const byOutcome: {
      win: { total: number; unavailable: number }
      draw: { total: number; unavailable: number }
      loss: { total: number; unavailable: number }
    } = {
      win: { total: 0, unavailable: 0 },
      draw: { total: 0, unavailable: 0 },
      loss: { total: 0, unavailable: 0 },
    }
    for (const r of rows) {
      const bucket = r.outcome === 1 ? byOutcome.win : r.outcome === 0.5 ? byOutcome.draw : byOutcome.loss
      bucket.total++
      if (r.status === "unavailable") bucket.unavailable++
    }

    const values = measuredRows.map((r) => r.value!)
    const nMeasured = values.length
    const distinctCount = new Set(values).size
    const nonZeroRate = nMeasured > 0 ? values.filter((v) => v !== 0).length / nMeasured : null
    const mean = nMeasured > 0 ? values.reduce((a, b) => a + b, 0) / nMeasured : null
    const variance =
      nMeasured > 0 && mean !== null
        ? values.reduce((a, b) => a + (b - mean) ** 2, 0) / nMeasured
        : null
    const binnedEntropy = nMeasured > 0 ? computeBinnedEntropy(values, entropyBins) : null

    const aucInput: Array<AucInputRow & { readonly seedCluster: string | null }> = measuredRows.map((r) => ({
      score: r.value!,
      outcome: r.outcome,
      stratumKey: metricStratumKeyOf(r),
      seedCluster: r.seedCluster,
    }))
    const stratifiedAuc = computeStratifiedRocAuc(aucInput)
    const aucBoot = computeClusterBootstrapCi({
      items: aucInput.filter((a) => a.outcome !== 0.5),
      clusterKeyOf: (a) => a.seedCluster,
      computeEstimate: (sampled) => computeStratifiedRocAuc(sampled).estimate,
      nullValue: 0.5,
      alpha,
      replicates,
      seed,
      key: `auc:${metric.id}`,
    })

    const earlyRound: 1 | 2 | null =
      metric.checkpoint !== undefined && (metric.checkpoint.round === 1 || metric.checkpoint.round === 2)
        ? metric.checkpoint.round
        : null
    const discriminationD = stratifiedAuc.estimate !== null ? 2 * Math.abs(stratifiedAuc.estimate - 0.5) : null
    const earlyScore =
      discriminationD !== null && earlyRound !== null
        ? discriminationD * Math.pow(gamma, earlyRound - 1)
        : null

    const incAuc = computeGroupedIncrementalAuc(rows, { alpha, replicates, seed, metricKey: metric.id })

    const inferredOrientation: PlanMetricDirection | null =
      metric.direction ?? (stratifiedAuc.estimate !== null ? (stratifiedAuc.estimate >= 0.5 ? "higher" : "lower") : null)
    const tailCheck = computeTailOverOptimization({
      measuredRows,
      orientation: inferredOrientation,
      alpha,
      replicates,
      seed,
      metricKey: metric.id,
    })

    const intervPairs = intervById.get(metric.id)
    const intervSummary = intervPairs !== undefined && intervPairs.length > 0
      ? summarizeIntervention({ pairs: intervPairs, alpha, replicates, seed, metricKey: metric.id })
      : null

    const perspective: PlanExprPerspective = metric.view === "omniscient" ? "omniscient" : "player"
    const transferable = perspective === "player"

    const warnings = new Set<PlanMetricWarningCode>()
    if (rows.length === 0) warnings.add("empty-sample")
    if (unavailableRows.length > 0) warnings.add("missing-data")
    if (aucBoot.missingSeedCluster || (intervSummary?.missingCluster ?? false)) warnings.add("missing-seed-cluster")
    if (stratifiedAuc.drawsExcluded > 0) warnings.add("draws-excluded")
    if (candidateMetricCount > 1) warnings.add("multiple-comparison")
    if (tailCheck.warning) warnings.add("over-optimization-warning")
    for (const w of incAuc.warnings) warnings.add(w)
    if (nMeasured > 0 && stratifiedAuc.estimate === null) warnings.add("single-class-outcome")
    if (!transferable) warnings.add("omniscient-not-transferable")

    const sampleRow = rows[0]
    return {
      metric,
      perspective,
      transferable,
      metricId: sampleRow?.metricId ?? "",
      expressionId: sampleRow?.expressionId ?? "",
      coverage: {
        total: rows.length,
        measured: nMeasured,
        unavailable: unavailableRows.length,
        measurableRate: rows.length > 0 ? nMeasured / rows.length : 0,
        unavailableByReason: sortedReasons,
        unavailableByOutcome: byOutcome,
      },
      distribution: {
        measuredN: nMeasured,
        nonZeroRate,
        distinctCount,
        mean,
        variance,
        binnedEntropy,
      },
      stratifiedAuc,
      aucBoot,
      discriminationD,
      earlyRound,
      earlyScore,
      incAuc,
      tailCheck,
      intervSummary: intervSummary?.summary ?? null,
      warnings: [...warnings].sort() as PlanMetricWarningCode[],
    }
  })

  // 多重比较校正
  const pEntries = rawMetrics
    .filter((m) => m.aucBoot.pValue !== null)
    .map((m) => ({ key: m.metric.id, p: m.aucBoot.pValue! }))
  const adjustedMap: ReadonlyMap<string, number> =
    multipleComparison === "holm"
      ? holmAdjustedPValues(pEntries)
      : new Map(pEntries.map((e) => [e.key, Math.min(1, pEntries.length * e.p)]))

  const metricEntries: PlanMetricReportEntry[] = rawMetrics.map((m) => {
    const adjP = adjustedMap.get(m.metric.id) ?? null
    let status: PlanMetricStatus
    if (m.coverage.measured === 0 || m.stratifiedAuc.estimate === null) {
      status = "unavailable"
    } else if (phase === "exploratory") {
      status = "exploratory"
    } else {
      const sig = adjP !== null && adjP < alpha
      const directionMatch =
        m.metric.direction === undefined
          ? true
          : m.metric.direction === "higher"
            ? m.stratifiedAuc.estimate >= 0.5
            : m.stratifiedAuc.estimate <= 0.5
      status = sig && directionMatch ? "confirmed" : "not-confirmed"
    }

    return {
      id: m.metric.id,
      metricId: m.metricId,
      expressionId: m.expressionId,
      layer: m.metric.layer,
      view: m.metric.view,
      perspective: m.perspective,
      transferable: m.transferable,
      ...(m.metric.checkpoint !== undefined ? { checkpoint: m.metric.checkpoint } : {}),
      ...(m.metric.deltaSlices !== undefined ? { deltaSlices: m.metric.deltaSlices } : {}),
      status,
      coverage: m.coverage,
      distribution: m.distribution,
      auc: {
        estimate: m.stratifiedAuc.estimate,
        discriminationD: m.discriminationD,
        earlyScore: m.earlyScore,
        earlyRound: m.earlyRound,
        gamma,
        clusterCi: m.aucBoot.ci,
        pValue: m.aucBoot.pValue,
        adjustedPValue: adjP,
        direction: m.metric.direction ?? null,
        nonDrawN: m.stratifiedAuc.nonDrawN,
        drawsExcluded: m.stratifiedAuc.drawsExcluded,
        eligibleStrata: m.stratifiedAuc.eligibleStrata,
        excludedStrata: m.stratifiedAuc.excludedStrata,
      },
      intervention: m.intervSummary,
      incrementalAuc: {
        aucBase: m.incAuc.aucBase,
        aucWithMetric: m.incAuc.aucWithMetric,
        estimate: m.incAuc.estimate,
        clusterCi: m.incAuc.clusterCi,
        folds: m.incAuc.folds,
        nonDrawN: m.incAuc.nonDrawN,
      },
      tailCheck: m.tailCheck,
      warnings: m.warnings,
    }
  })

  const effectiveRank = computeEffectiveRank(
    input.records,
    input.metrics.map((m) => m.id),
  )

  return {
    schema: PLAN_METRIC_REPORT_SCHEMA,
    metricSetId: input.metricSetId,
    data: {
      generation: opts.generation ?? null,
      seedUse,
      phase,
      poolId: opts.poolId ?? null,
      games: gameKeys.size,
      records: input.records.length,
      seedClusters: clusterKeys.size,
      strata: strataKeys.size,
      missingSeedClusterCount,
      multipleComparison,
      candidateMetricCount,
      alpha,
      gamma,
      replicates,
    },
    coverage: {
      measured: totalMeasured,
      unavailable: totalUnavailable,
      drawsExcludedFromAuc: drawGameKeys.size,
      perspectives: [...perspectives].sort(),
      allTransferable,
    },
    effectiveRank,
    metrics: metricEntries,
    notes: [
      "指标报告只汇报相关性、覆盖率、可控性与验证折增量信息，不表示计划因果强度提升。",
      "候选采纳、champion 与 Glicko-2 评级只依赖对局终局结果，指标数值不得进入采纳阈值或改写 planId。",
      "所有置信区间按显式 seedCluster 重采样计算；missingSeedCluster > 0 时区间置为不可计算。",
      "over-optimization-warning 只标记样本内高分段负偏，仅作为复核提示，不构成自动剔除依据。",
    ],
  }
}

/** 渲染 `plan-metric-report/1` 为确定性 Markdown 文本（无时间戳） */
export function formatPlanMetricReportMarkdown(report: PlanMetricReportV1): string {
  const fmt = (v: number | null, digits = 3): string => (v === null ? "n/a" : v.toFixed(digits))
  const fmtCi = (ci: PlanMetricConfidenceInterval | null): string =>
    ci === null ? "n/a" : `[${ci.lower.toFixed(3)}, ${ci.upper.toFixed(3)}]`

  const lines: string[] = [
    `# 自主指标统计报告（${report.schema}）`,
    "",
    `- **metricSetId**: \`${report.metricSetId}\``,
    `- **phase / seedUse**: \`${report.data.phase}\` / \`${report.data.seedUse}\`（poolId: \`${report.data.poolId ?? "null"}\`, generation: \`${report.data.generation ?? "null"}\`）`,
    `- **样本**: games=${report.data.games}, records=${report.data.records}, seedClusters=${report.data.seedClusters}, strata=${report.data.strata}, drawsExcludedFromAuc=${report.coverage.drawsExcludedFromAuc}`,
    `- **视角与可迁移性**: perspectives=\`[${report.coverage.perspectives.join(", ")}]\`, allTransferable=${String(report.coverage.allTransferable)}`,
    `- **多重比较**: method=\`${report.data.multipleComparison}\`, k=${report.data.candidateMetricCount}, alpha=${report.data.alpha}, gamma=${report.data.gamma}`,
    `- **有效秩（eRank）**: ${fmt(report.effectiveRank.value)}（commonN=${report.effectiveRank.commonMeasuredN}, active=${report.effectiveRank.activeMetricCount}/${report.effectiveRank.metricCount}, shrinkage=${report.effectiveRank.shrinkage}${report.effectiveRank.warnings.length > 0 ? `, warnings=${report.effectiveRank.warnings.join(",")}` : ""}）`,
    "",
    "## 指标明细",
    "",
    "| 指标 | 切片 / 视角 | 状态 | 覆盖 (`measured/total`) | 分层 AUC (95% CI) | ΔAUC_CV (95% CI) | 干预 `changedRate / Δmetric` | 警告 |",
    "| --- | --- | :---: | :---: | :---: | :---: | --- | --- |",
  ]

  for (const m of report.metrics) {
    const sliceText = m.checkpoint !== undefined
      ? `r${m.checkpoint.round}:${m.checkpoint.at}`
      : m.deltaSlices !== undefined
        ? `r${m.deltaSlices[0].round}:${m.deltaSlices[0].at}→r${m.deltaSlices[1].round}:${m.deltaSlices[1].at}`
        : "-"
    const aucText = `${fmt(m.auc.estimate)} ${fmtCi(m.auc.clusterCi)}`
    const incText = `${fmt(m.incrementalAuc.estimate)} ${fmtCi(m.incrementalAuc.clusterCi)}`
    const intText = m.intervention === null
      ? "n/a"
      : `${fmt(m.intervention.changedDecisionRate, 2)} / ${fmt(m.intervention.deltaMetricMean, 2)} ${fmtCi(m.intervention.deltaMetricCi)}`
    lines.push(
      `| \`${m.id}\` | \`${sliceText}\` (\`${m.perspective}\`) | \`${m.status}\` | ${m.coverage.measured}/${m.coverage.total} | ${aucText} | ${incText} | ${intText} | ${m.warnings.join(", ") || "-"} |`,
    )
  }

  lines.push("", "## 阅读边界", "")
  for (const note of report.notes) {
    lines.push(`- ${note}`)
  }
  lines.push("")
  return lines.join("\n")
}
