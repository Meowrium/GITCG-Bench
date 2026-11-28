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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * heuristic-metrics（E5）—— 备忘录 §6 的七个指标，按**逐代事实**计算，并显式映射到本仓已有读数。
 *
 * 设计纪律（与全仓读数纪律一致）：
 * - 输入是**事实行**（每代一条），不是原始产物；本模块零 IO、零引擎、零 LLM，不猜缺失值；
 * - 任何缺字段 ⇒ 该指标报 `n/a`（`value: null`），**不用 0 代替**，也不跨代插值；
 * - 七个指标各自独立报告，不合成单一分数（备忘录 §6 与审阅口径均要求分开读）；
 * - 映射表 `HEURISTIC_METRIC_MAP` 是产物的一部分：每个指标写明它读的是哪个现有读数，
 *   避免文档与代码各写一份口径。
 *
 * 指标来源：packages/gitcg-theory/paper-scout/analysis/2026-11-05-llm-heuristic-levels-memo.md §6。
 */

import type { EditScope } from "./plan-diff.js"

export const HEURISTIC_METRICS_SCHEMA = "heuristic-metrics/1" as const

export const HEURISTIC_METRIC_IDS = [
  "acceptance-rate",
  "iterations-to-target",
  "cross-module-consistency-errors",
  "near-duplicate-rate",
  "plateau",
  "scale-sensitivity",
  "level-convergence",
] as const
export type HeuristicMetricId = (typeof HEURISTIC_METRIC_IDS)[number]

/**
 * 七项指标 → 现有读数的唯一映射表（代码与文档共用；改口径必须同时改这里）。
 * `existing` 只写读数来源与字段，不重复定义；`missing` 写明缺哪些字段会退化成 n/a。
 */
export const HEURISTIC_METRIC_MAP: Record<HeuristicMetricId, { label: string; formula: string; existing: string; missing: string }> = {
  "acceptance-rate": {
    label: "可接受率",
    formula: "accepted 代数 / 产出代数",
    existing: "plan:validate 的 validateGamePlan 结果 + fields-lint 的 lintPlan findings（0 error 才计入 accepted）",
    missing: "该代没有 validate/lint 记录 ⇒ n/a（不得默认 accepted）",
  },
  "iterations-to-target": {
    label: "达标迭代数",
    formula: "首个 readout ≥ target 的代次（相对首代）",
    existing: "逐代 readout（coverage / fallback / 配对胜率差等，来源见 trace summary 与 plan:gate）+ 预注册 target",
    missing: "缺 readout 或缺 target ⇒ n/a；从未达标 ⇒ n/a 且 note 说明",
  },
  "cross-module-consistency-errors": {
    label: "跨模块一致性错误",
    formula: "Σ crossModuleErrors（可选按 100 单元归一）",
    existing: "fields-lint 的 chain / sequence / mesh 三类 findings（跨规则/跨节约定不一致）+ 静态回放的 thenMiss 差异",
    missing: "未提供 crossModuleErrors ⇒ n/a（不能把 lint 全 0 当已核对）",
  },
  "near-duplicate-rate": {
    label: "近重复率",
    formula: "Σ nearDuplicateUnits / Σ units",
    existing: "pattern-stats 的重复模式分组（跨 scope 重复组数 / 克隆家族）与 plan-diff 的骨架相同判定",
    missing: "未提供 nearDuplicateUnits/units ⇒ n/a",
  },
  plateau: {
    label: "平台期",
    formula: "相邻代 |Δreadout| ≤ ε 的比例（ε 缺省 0.01）",
    existing: "逐代 readout 序列（同 iterations-to-target），门限由调用方预注册",
    missing: "少于 1 对相邻代 ⇒ n/a；缺 readout 的代不参与",
  },
  "scale-sensitivity": {
    label: "规模敏感度",
    formula: "readout 对 conditionCount（缺省回退 ruleCount）的 OLS 斜率",
    existing: "计划规模读数（规则数 / 条件数）+ 逐代 readout",
    missing: "少于 3 个有效点或规模无变异 ⇒ n/a",
  },
  "level-convergence": {
    label: "层级收敛",
    formula: "逐代 EditScope 分布 + 高层（T3/T4）占比 + 低层（T1/T2）占比",
    existing: "plan-diff 的 editScopeOf（本批 E4 实现）",
    missing: "未提供 scope ⇒ n/a",
  },
}

/** 逐代事实行（输入；缺字段 = 未测，不是 0） */
export interface HeuristicMetricGeneration {
  generation: number
  /** 该代是否被 harness 接受（解析 + 静态检查 0 error） */
  accepted: boolean
  /** 该代读数（coverage / 配对胜率差 / 其它单一口径）；缺 = 未测 */
  readout?: number
  /** 达标阈值（预注册）；缺 = 未声明目标 */
  target?: number
  /** 跨模块一致性错误数（lint 的 chain/sequence/mesh findings 等） */
  crossModuleErrors?: number
  /** 近重复单元数（与档案已有结构近重复） */
  nearDuplicateUnits?: number
  /** 参与比较的单元总数（近重复率的分母） */
  units?: number
  /** 计划规模读数 */
  ruleCount?: number
  conditionCount?: number
  /** 该代编辑作用域（由 plan-diff 的 editScopeOf 判定） */
  scope?: EditScope | null
}

export interface HeuristicMetricReading {
  id: HeuristicMetricId
  label: string
  /** 数值；`null` = n/a（样本不足或缺字段），不得读作 0 */
  value: number | null
  unit: "ratio" | "count" | "slope" | "generation"
  /** 参与计算的样本量（代/对/点） */
  n: number
  status: "ok" | "n/a"
  /** n/a 或 ok 的口径说明（机读，不用自由文本做结论） */
  note: string
  mappedFrom: string
}

export interface HeuristicMetricsReport {
  schema: typeof HEURISTIC_METRICS_SCHEMA
  /** 输入代数与代次序列（升序） */
  generations: number[]
  metrics: HeuristicMetricReading[]
  mapping: typeof HEURISTIC_METRIC_MAP
  notes: string[]
}

export interface HeuristicMetricsOptions {
  /** 平台期判定门限（|Δreadout| ≤ ε 视为平台）；缺省 0.01 */
  plateauEpsilon?: number
}

function sortedUniqueGenerations(rows: readonly HeuristicMetricGeneration[]): HeuristicMetricGeneration[] {
  return [...rows].sort((a, b) => a.generation - b.generation)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function readingOf(
  id: HeuristicMetricId,
  unit: HeuristicMetricReading["unit"],
  value: number | null,
  n: number,
  note: string,
): HeuristicMetricReading {
  return {
    id,
    label: HEURISTIC_METRIC_MAP[id].label,
    value,
    unit,
    n,
    status: value === null ? "n/a" : "ok",
    note,
    mappedFrom: HEURISTIC_METRIC_MAP[id].existing,
  }
}

/**
 * 纯函数：逐代事实 → 七项指标。
 *
 * 每一项都独立判定 ok/n/a；不因某一项缺字段而连带其它项，也不跨项合并成分数。
 */
export function heuristicMetricsOf(
  rows: readonly HeuristicMetricGeneration[],
  options: HeuristicMetricsOptions = {},
): HeuristicMetricsReport {
  const ordered = sortedUniqueGenerations(rows)
  const n = ordered.length
  const epsilon = isFiniteNumber(options.plateauEpsilon) ? options.plateauEpsilon : 0.01
  const metrics: HeuristicMetricReading[] = []

  // 1. 可接受率
  const acceptedCount = ordered.filter((row) => row.accepted === true).length
  metrics.push(
    readingOf("acceptance-rate", "ratio", n === 0 ? null : acceptedCount / n, n,
      n === 0 ? "no generations" : `${String(acceptedCount)}/${String(n)} accepted`),
  )

  // 2. 达标迭代数
  const withTarget = ordered.filter((row) => isFiniteNumber(row.readout) && isFiniteNumber(row.target))
  const firstHit = withTarget.find((row) => (row.readout as number) >= (row.target as number))
  metrics.push(
    readingOf("iterations-to-target", "generation",
      withTarget.length === 0 ? null : firstHit === undefined ? null : firstHit.generation - ordered[0]!.generation,
      withTarget.length,
      withTarget.length === 0
        ? "no generation declares both readout and target"
        : firstHit === undefined
          ? "no generation reached target"
          : `reached at generation ${String(firstHit.generation)}`),
  )

  // 3. 跨模块一致性错误
  const withCross = ordered.filter((row) => isFiniteNumber(row.crossModuleErrors))
  const crossTotal = withCross.reduce((sum, row) => sum + (row.crossModuleErrors as number), 0)
  metrics.push(
    readingOf("cross-module-consistency-errors", "count",
      withCross.length === 0 ? null : crossTotal,
      withCross.length,
      withCross.length === 0
        ? "no generation declares crossModuleErrors (lint all-clear is NOT proof)"
        : `${String(crossTotal)} error(s) over ${String(withCross.length)} generation(s)`),
  )

  // 4. 近重复率
  const withDup = ordered.filter((row) => isFiniteNumber(row.nearDuplicateUnits) && isFiniteNumber(row.units) && (row.units as number) > 0)
  const dupNumerator = withDup.reduce((sum, row) => sum + (row.nearDuplicateUnits as number), 0)
  const dupDenominator = withDup.reduce((sum, row) => sum + (row.units as number), 0)
  metrics.push(
    readingOf("near-duplicate-rate", "ratio",
      dupDenominator === 0 ? null : dupNumerator / dupDenominator,
      withDup.length,
      dupDenominator === 0
        ? "no generation declares nearDuplicateUnits/units"
        : `${String(dupNumerator)}/${String(dupDenominator)} units near-duplicate`),
  )

  // 5. 平台期
  const tracked = ordered.filter((row) => isFiniteNumber(row.readout))
  let flatPairs = 0
  let comparablePairs = 0
  for (let i = 1; i < tracked.length; i++) {
    const delta = Math.abs((tracked[i]!.readout as number) - (tracked[i - 1]!.readout as number))
    comparablePairs += 1
    if (delta <= epsilon) flatPairs += 1
  }
  metrics.push(
    readingOf("plateau", "ratio",
      comparablePairs === 0 ? null : flatPairs / comparablePairs,
      comparablePairs,
      comparablePairs === 0
        ? "fewer than 2 generations carry a readout"
        : `${String(flatPairs)}/${String(comparablePairs)} adjacent pairs flat (eps=${String(epsilon)})`),
  )

  // 6. 规模敏感度（readout ~ conditionCount，缺省回退 ruleCount）
  const scalePoints = ordered
    .map((row) => ({
      x: isFiniteNumber(row.conditionCount) ? row.conditionCount : isFiniteNumber(row.ruleCount) ? row.ruleCount : null,
      y: isFiniteNumber(row.readout) ? row.readout : null,
    }))
    .filter((point): point is { x: number; y: number } => point.x !== null && point.y !== null)
  let slope: number | null = null
  if (scalePoints.length >= 3) {
    const meanX = scalePoints.reduce((sum, point) => sum + point.x, 0) / scalePoints.length
    const meanY = scalePoints.reduce((sum, point) => sum + point.y, 0) / scalePoints.length
    let covariance = 0
    let varianceX = 0
    for (const point of scalePoints) {
      covariance += (point.x - meanX) * (point.y - meanY)
      varianceX += (point.x - meanX) ** 2
    }
    if (varianceX > 0) slope = covariance / varianceX
  }
  metrics.push(
    readingOf("scale-sensitivity", "slope", slope, scalePoints.length,
      slope === null
        ? `insufficient scale points (${String(scalePoints.length)} < 3) or no scale variation`
        : `OLS slope over ${String(scalePoints.length)} generation(s)`),
  )

  // 7. 层级收敛
  const withScope = ordered.filter((row) => row.scope !== undefined)
  const scopeCounts: Record<string, number> = {}
  for (const row of withScope) {
    const key = row.scope === null || row.scope === undefined ? "none" : row.scope
    scopeCounts[key] = (scopeCounts[key] ?? 0) + 1
  }
  const highCount = (scopeCounts["T3:unit"] ?? 0) + (scopeCounts["T4:package"] ?? 0)
  const lowCount = (scopeCounts["T1:leaf"] ?? 0) + (scopeCounts["T2:rule"] ?? 0)
  metrics.push(
    readingOf("level-convergence", "ratio",
      withScope.length === 0 ? null : lowCount / withScope.length,
      withScope.length,
      withScope.length === 0
        ? "no generation declares an EditScope"
        : `T1/T2 share=${String(lowCount)}/${String(withScope.length)}, T3/T4 share=${String(highCount)}/${String(withScope.length)}, distribution=${JSON.stringify(scopeCounts)}`),
  )

  return {
    schema: HEURISTIC_METRICS_SCHEMA,
    generations: ordered.map((row) => row.generation),
    metrics,
    mapping: HEURISTIC_METRIC_MAP,
    notes: [
      "七项指标各自独立报告，不合成单一分数；n/a（value=null）不等于 0，也不等于「没有改进」。",
      "level-convergence 的 value = 低层（T1/T2）占比；高层占比写在 note 里（两者互补，缺一不可读）。",
      "全部指标按逐代事实计算，缺字段即 n/a；跨代插值、用 lint 全 0 推断「无一致性错误」都被禁止。",
    ],
  }
}
