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
 * 分层配对 bootstrap（DECISION.md §11、requirements.json `statistics.bootstrap`）。
 *
 * 重采样顺序固定为 lineage → game → state：
 * 1. 有放回抽 `L` 个谱系（谱系数不变）；
 * 2. 在每个被抽中的谱系里，有放回抽该谱系原有数量的 game；
 * 3. 在每个被抽中的 game 里，有放回抽该 game 原有数量的 state。
 *
 * **所有参照共用同一组抽签**：抽签序列只由 `seedKey` 与层级结构决定，与参照值无关。
 * 因此第 r 个 replicate 上参照 A 与 B 的差是真正的配对差（同一批状态），
 * 而不是两条独立区间的比较。`resampleFingerprint` 是抽签序列的 32 位滚动指纹，
 * 用于审计"两次运行是否用了同一套索引"。
 *
 * 每个 replicate 同时重算 `plan-macro` 与 `state-micro`：不允许把谱系等权结果
 * 直接当作 state-micro（要求原文见修订稿统计规程第 3 条）。
 */

import { AnalysisError } from "./errors.js"
import { buildHierarchy, type HierarchyIndex } from "./hierarchy.js"
import { fnv1a32, mulberry32 } from "./prng.js"
import type { EstimatorId } from "../metrics/types.js"
import {
  DEFAULT_MINIMUM_VALID_REPLICATES,
  DEFAULT_REPLICATES,
  type ValueTableInput,
} from "./types.js"
import type { EstimatorPair } from "./estimators.js"
import { planMacro, stateMicro } from "./estimators.js"

export interface BootstrapOptions {
  /** 重采样次数；默认 2000。 */
  replicates?: number
  /** 有效 replicate 下限；默认 1900。 */
  minimumValidReplicates?: number
  /** 抽签种子键；同一键必须复现同一组索引。 */
  seedKey: string
}

export interface EstimatorReplicates {
  planMacro: number[]
  stateMicro: number[]
}

export interface BootstrapResult {
  replicatesRequested: number
  replicatesValid: number
  replicatesInvalid: number
  invalidReasons: Record<string, number>
  /** 非空表示证据不足（目前只有 `insufficient-replicates`）。 */
  insufficientReasons: string[]
  pointEstimates: Record<string, EstimatorPair>
  /** 每个参照的逐 replicate 估计量值（只含有效 replicate，顺序一致）。 */
  replicates: Record<string, EstimatorReplicates>
  /** 抽签序列的 32 位滚动指纹（审计用，非密码学哈希）。 */
  resampleFingerprint: string
  seedKey: string
}

function validateValueTable(input: ValueTableInput): string[] {
  const { rows, values } = input
  if (rows.length === 0) {
    throw new AnalysisError("empty-rows", "bootstrapPairedValues: no rows")
  }
  const referenceKeys = Object.keys(values)
  if (referenceKeys.length === 0) {
    throw new AnalysisError("invalid-input", "bootstrapPairedValues: no reference values")
  }
  for (const key of referenceKeys) {
    const series = values[key]!
    if (series.length !== rows.length) {
      throw new AnalysisError(
        "invalid-input",
        `bootstrapPairedValues: ${key} has ${series.length} values for ${rows.length} rows`,
      )
    }
    for (let i = 0; i < series.length; i++) {
      if (!Number.isFinite(series[i]!)) {
        throw new AnalysisError(
          "invalid-numeric-value",
          `bootstrapPairedValues: non-finite value for ${key} at row ${i}`,
        )
      }
    }
  }
  return referenceKeys
}

interface ReplicateLoopArgs {
  replicates: number
  referenceKeys: readonly string[]
  rows: ValueTableInput["rows"]
  values: ValueTableInput["values"]
  hierarchy: HierarchyIndex
  rng: () => number
}

interface ReplicateLoopResult {
  planMacro: number[][]
  stateMicro: number[][]
  invalidReasons: Record<string, number>
  replicatesInvalid: number
  fingerprint: number
}

/**
 * 单遍重采样循环：每个 replicate 同时算两个估计量，参照之间共用抽签。
 *
 * 这里的抽签顺序（谱系 → game → state）与 `multiple-comparisons` 无关，
 * 只由 `rng` 决定，因此外部只要传同一个 rng 就必然得到同一套索引。
 */
function runReplicates(args: ReplicateLoopArgs): ReplicateLoopResult {
  const { replicates, referenceKeys, rows, values, hierarchy, rng } = args
  const refCount = referenceKeys.length
  const lineageCount = hierarchy.lineageIds.length
  const planMacro: number[][] = referenceKeys.map(() => [])
  const stateMicro: number[][] = referenceKeys.map(() => [])
  const invalidReasons: Record<string, number> = {}
  let fingerprint = 0x811c9dc5 >>> 0
  let replicatesInvalid = 0

  const lineageWeighted = new Array<number>(refCount).fill(0)
  const macroSum = new Array<number>(refCount).fill(0)
  const microWeighted = new Array<number>(refCount).fill(0)

  for (let replicate = 0; replicate < replicates; replicate++) {
    lineageWeighted.fill(0)
    macroSum.fill(0)
    microWeighted.fill(0)
    let microWeight = 0
    let invalidReason: string | null = null

    for (let lineageDraw = 0; lineageDraw < lineageCount; lineageDraw++) {
      const lineageIndex = Math.floor(rng() * lineageCount)
      fingerprint = (Math.imul(fingerprint, 31) + lineageIndex) >>> 0
      const games = hierarchy.lineageGames[lineageIndex]!
      let lineageWeight = 0
      lineageWeighted.fill(0)

      for (let g = 0; g < games.length; g++) {
        const gameIndex = games[Math.floor(rng() * games.length)]!
        fingerprint = (Math.imul(fingerprint, 31) + gameIndex) >>> 0
        const gameRows = hierarchy.gameRows[gameIndex]!
        for (let s = 0; s < gameRows.length; s++) {
          const rowIndex = gameRows[Math.floor(rng() * gameRows.length)]!
          fingerprint = (Math.imul(fingerprint, 31) + rowIndex) >>> 0
          const weight = rows[rowIndex]!.samplingWeight
          lineageWeight += weight
          for (let r = 0; r < refCount; r++) {
            lineageWeighted[r]! += weight * values[referenceKeys[r]!]![rowIndex]!
          }
        }
      }

      if (games.length === 0 || lineageWeight <= 0) {
        invalidReason = lineageWeight <= 0 ? "zero-weight-resample" : "empty-lineage-resample"
        break
      }
      for (let r = 0; r < refCount; r++) {
        macroSum[r]! += lineageWeighted[r]! / lineageWeight
        microWeighted[r]! += lineageWeighted[r]!
      }
      microWeight += lineageWeight
    }

    if (invalidReason === null && (microWeight <= 0 || lineageCount === 0)) {
      invalidReason = "zero-weight-resample"
    }

    if (invalidReason !== null) {
      replicatesInvalid += 1
      invalidReasons[invalidReason] = (invalidReasons[invalidReason] ?? 0) + 1
      continue
    }

    let finite = true
    const pendingMacro: number[] = []
    const pendingMicro: number[] = []
    for (let r = 0; r < refCount; r++) {
      const micro = microWeighted[r]! / microWeight
      const macro = macroSum[r]! / lineageCount
      if (!Number.isFinite(micro) || !Number.isFinite(macro)) {
        finite = false
        break
      }
      pendingMicro.push(micro)
      pendingMacro.push(macro)
    }
    if (!finite) {
      replicatesInvalid += 1
      invalidReasons["non-finite-estimate"] = (invalidReasons["non-finite-estimate"] ?? 0) + 1
      continue
    }
    for (let r = 0; r < refCount; r++) {
      stateMicro[r]!.push(pendingMicro[r]!)
      planMacro[r]!.push(pendingMacro[r]!)
    }
  }

  return { planMacro, stateMicro, invalidReasons, replicatesInvalid, fingerprint }
}

/**
 * 跑分层配对 bootstrap。返回逐 replicate 值而不返回区间：
 * 区间口径由 `multiple-comparisons` 决定（Bonferroni 同时区间），
 * 这样同一批 replicate 可以被多个比较复用。
 */
export function bootstrapPairedValues(
  input: ValueTableInput & { options: BootstrapOptions },
): BootstrapResult {
  const replicates = input.options.replicates ?? DEFAULT_REPLICATES
  const minimumValid = input.options.minimumValidReplicates ?? DEFAULT_MINIMUM_VALID_REPLICATES
  if (!Number.isInteger(replicates) || replicates < 1) {
    throw new AnalysisError(
      "invalid-config",
      `bootstrapPairedValues: replicates must be a positive integer, got ${String(replicates)}`,
    )
  }
  if (!Number.isInteger(minimumValid) || minimumValid < 1) {
    throw new AnalysisError(
      "invalid-config",
      `bootstrapPairedValues: minimumValidReplicates must be a positive integer, got ${String(minimumValid)}`,
    )
  }
  if (input.options.seedKey.length === 0) {
    throw new AnalysisError("invalid-config", "bootstrapPairedValues: seedKey must not be empty")
  }

  const referenceKeys = validateValueTable(input)
  const hierarchy = buildHierarchy(input.rows)
  const rng = mulberry32(fnv1a32(`search-behavior-bootstrap:${input.options.seedKey}`))
  const loop = runReplicates({
    replicates,
    referenceKeys,
    rows: input.rows,
    values: input.values,
    hierarchy,
    rng,
  })

  const pointEstimates: Record<string, EstimatorPair> = {}
  const replicateValues: Record<string, EstimatorReplicates> = {}
  for (let r = 0; r < referenceKeys.length; r++) {
    const key = referenceKeys[r]!
    const series = input.values[key]!
    // 点估计直接复用 estimators 的冻结定义，避免两处各写一遍公式。
    const valuedRows = input.rows.map((row, rowIndex) => ({ ...row, value: series[rowIndex]! }))
    pointEstimates[key] = { planMacro: planMacro(valuedRows), stateMicro: stateMicro(valuedRows) }
    replicateValues[key] = {
      planMacro: loop.planMacro[r]!,
      stateMicro: loop.stateMicro[r]!,
    }
  }

  const replicatesValid = replicates - loop.replicatesInvalid
  const insufficientReasons = replicatesValid < minimumValid ? ["insufficient-replicates"] : []
  return {
    replicatesRequested: replicates,
    replicatesValid,
    replicatesInvalid: loop.replicatesInvalid,
    invalidReasons: loop.invalidReasons,
    insufficientReasons,
    pointEstimates,
    replicates: replicateValues,
    resampleFingerprint: (loop.fingerprint >>> 0).toString(16).padStart(8, "0"),
    seedKey: input.options.seedKey,
  }
}

/** 一个配对比较的逐 replicate 差值样本。 */
export interface PairedDifferenceSample {
  comparisonId: string
  referenceA: string
  referenceB: string
  estimator: EstimatorId
  /** 点估计差 `A - B`。 */
  pointEstimate: number
  /** 逐 replicate 配对差 `A_r - B_r`（共同索引）。 */
  differences: number[]
}

/**
 * 从 bootstrap 结果取配对差样本。
 *
 * 两个参照的 replicate 数组必然等长、同序（同一次抽签），因此逐元素相减就是
 * 配对差；这里的断言是防止有人把不同 `seedKey` 的两份结果拼在一起。
 */
export function pairedDifferences(
  result: BootstrapResult,
  referenceA: string,
  referenceB: string,
  estimator: EstimatorId,
  comparisonId = `${referenceA}-${referenceB}`,
): PairedDifferenceSample {
  const a = result.replicates[referenceA]
  const b = result.replicates[referenceB]
  if (!a || !b) {
    throw new AnalysisError(
      "invalid-input",
      `pairedDifferences: unknown reference (${referenceA}, ${referenceB})`,
    )
  }
  const left = estimator === "plan-macro" ? a.planMacro : a.stateMicro
  const right = estimator === "plan-macro" ? b.planMacro : b.stateMicro
  if (left.length !== right.length) {
    throw new AnalysisError(
      "invalid-input",
      `pairedDifferences: replicate lengths differ (${left.length} vs ${right.length})`,
    )
  }
  const differences = new Array<number>(left.length)
  for (let i = 0; i < left.length; i++) differences[i] = left[i]! - right[i]!
  const pointOf = (pair: EstimatorPair): number =>
    estimator === "plan-macro" ? pair.planMacro : pair.stateMicro
  return {
    comparisonId,
    referenceA,
    referenceB,
    estimator,
    pointEstimate:
      pointOf(result.pointEstimates[referenceA]!) - pointOf(result.pointEstimates[referenceB]!),
    differences,
  }
}
