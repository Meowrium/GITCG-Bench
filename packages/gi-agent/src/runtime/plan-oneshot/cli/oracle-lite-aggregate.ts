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
 * oracle-lite 聚合读数（L1-4 解决方案 3「自进化臂恢复 oracle 读数」，2026-10-09）。
 *
 * 本文件 = oracle-lite 臂**唯一可见**的 oracle 侧数据结构（**聚合层，绝不含逐点行**）：
 *
 * - `OracleLiteAggregateV1`：reflect 首轮 user 消息聚合段的取数格式（schema 键）；
 * - `oracleLiteAggregateFromSummary`：从既有 `plan_eval_summary*.json`（`plan:eval` 的
 *   run 级汇总产物）转成该格式。**该产物本身不携带 visitGap 分布** ⇒ `visitGap: null`，
 *   渲染侧按「本产物不携带」显式标注（不臆造分位）；
 * - `oracleLiteAggregateFromDetails`：**离线**聚合（读逐点 `plan_eval*.json`），由
 *   `cli/run-oracle-lite-aggregate.ts` 调用，把逐点产物压成聚合旁档
 *   `plan_eval_summary.oracle-lite[.side1].json`（含 visitGap 分位），**只写显式给出的
 *   新目录、源 run 目录零写入**。reflect 侧永远不读逐点，只读这两类聚合产物。
 *
 * 读数口径与 `evaluation/plan-eval/eval-game.ts` **逐字段对齐**（同一批数字的两种来源
 * 必须可比，否则跨来源比较无意义）：
 * - `totalPoints` = 逐点条目数（含 alignmentMiss）；`comparablePoints` = 非 alignmentMiss 的点数；
 * - `blunderRate` = `totalBlunders / comparablePoints`（alignmentMiss 不进分母）；
 * - `perRule` 桶**只统计 comparable 点**（key = 逐点产物写下的 `matchedRule`，缺省 `<fallback>`）；
 * - `visitGap` 分位只取 comparable **且** `visitGap` 非 null 的点（分位 = numpy 默认线性插值）。
 *
 * 产物命名（**单一来源**，`evidence-extract.ts` 的 reflect 侧读取与 `run-oracle-lite-aggregate.ts`
 * 的写入都走 `oracleLiteFileNames`，两侧不同步即视为 bug）：
 * - 逐点明细：`plan_eval<.suffix>[.side1].json`（`plan:eval` 产物，本臂**不读**）；
 * - run 级汇总：`plan_eval_summary<.suffix>[.side1].json`（本臂可读，无 visitGap 分布）；
 * - 离线聚合旁档：`plan_eval_summary.oracle-lite[.side1].json`（本文件 schema，含分位）。
 */

import { readFile, readdir } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import type { GameEvalResult, RunEvalAggregate } from "../../../evaluation/plan-eval/eval-game.js"

/** 聚合旁档的 schema 键（消费侧据此拒收异构文件；未知 ⇒ 一律降级为「无聚合产物」） */
export const ORACLE_LITE_AGGREGATE_SCHEMA = "OracleLiteAggregateV1"

export interface OracleLiteVisitGapStats {
  p50: number
  p90: number
  max: number
  mean: number
  /** 参与分位计算的 visitGap 数（≠ comparablePoints：null 值不计） */
  n: number
}

export interface OracleLiteAggregateV1 {
  schema: typeof ORACLE_LITE_AGGREGATE_SCHEMA
  /**
   * 取数来源：
   * - `summary` = 直接读 `plan:eval` 的 `plan_eval_summary*`（无 visitGap 分布）；
   * - `offline-aggregate` = 本文件的离线聚合（读逐点明细后压成的聚合旁档）。
   */
  source: "summary" | "offline-aggregate"
  /** 生成该聚合时是否读过逐点明细（`summary` 恒 false——reflect 侧读聚合时恒 false） */
  perPointRead: boolean
  side: 0 | 1
  /** oracle 回算产物后缀（`nn` 等；缺省 null = ISMCTS 口径） */
  evalSuffix: string | null
  games: number
  totalPoints: number
  comparablePoints: number
  totalBlunders: number
  blunderRate: number
  totalDivergences: number
  totalAlignmentMisses: number
  /** = totalAlignmentMisses / totalPoints（0 分母 ⇒ 0） */
  alignmentMissRate: number
  /** visitGap 分位；`summary` 来源与无有效值时 null（渲染侧标 n/a，不臆造） */
  visitGap: OracleLiteVisitGapStats | null
  perRule: Record<string, { points: number; blunders: number }>
  /** 回算配置回声（跨代可比性纪律：跨轮比较必须附配置）；取不到 ⇒ null */
  config: Record<string, unknown> | null
}

/** 有限数取值（非数 / NaN / Infinity ⇒ null；M3 精神：畸形产物不抛、不臆造） */
function finiteOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function objectOrNull(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * visitGap 分位（线性插值，idx = q·(n−1)，与 numpy 默认口径一致）。
 * 空集 / 全非有限值 ⇒ null（消费侧按 n/a 渲染）。
 */
export function visitGapQuantiles(values: readonly number[]): OracleLiteVisitGapStats | null {
  const xs = values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b)
  if (xs.length === 0) return null
  const at = (q: number): number => {
    const idx = q * (xs.length - 1)
    const lo = Math.floor(idx)
    const hi = Math.ceil(idx)
    return lo === hi ? xs[lo] : xs[lo] + (idx - lo) * (xs[hi] - xs[lo])
  }
  return {
    p50: at(0.5),
    p90: at(0.9),
    max: xs[xs.length - 1],
    mean: xs.reduce((s, v) => s + v, 0) / xs.length,
    n: xs.length,
  }
}

/** 结构校验：消费侧认领聚合旁档的唯一判据（schema 键） */
export function isOracleLiteAggregateV1(v: unknown): v is OracleLiteAggregateV1 {
  const o = objectOrNull(v)
  return o !== null && o.schema === ORACLE_LITE_AGGREGATE_SCHEMA
}

/**
 * 该侧三类 eval 产物的文件名（命名单一来源；`evidence-extract.ts` 的读取侧与
 * `run-oracle-lite-aggregate.ts` 的写入侧必须同源，否则旁档读不到 = 静默降级）。
 */
export function oracleLiteFileNames(side: 0 | 1, evalSuffix: string | undefined): {
  /** 逐点明细（oracle-lite **不读**；engine-only 的泄漏断言捕获面） */
  detail: string
  /** run 级汇总（oracle-lite 可读；无 visitGap 分布） */
  summary: string
  /** 离线聚合旁档（oracle-lite 优先读；含 visitGap 分位） */
  sidecar: string
} {
  const suffix = evalSuffix ? `.${evalSuffix}` : ""
  const sideTag = side === 0 ? "" : ".side1"
  return {
    detail: `plan_eval${suffix}${sideTag}.json`,
    summary: `plan_eval_summary${suffix}${sideTag}.json`,
    sidecar: `plan_eval_summary.oracle-lite${sideTag}.json`,
  }
}

/**
 * `--out-dir` 是否被 `--run-dir` 包含（含相等）——离线聚合器据此拒绝写入源 run 目录
 * （源目录零写入不变量；纯函数，便于单测）。
 */
export function outDirInsideRunDir(runDir: string, outDir: string): boolean {
  const rel = relative(resolve(runDir), resolve(outDir))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/**
 * 离线读取该 run 目录的逐点 eval 明细（按 `game-*` 目录名排序；缺文件/畸形 JSON 跳过）。
 * **只给离线聚合器用**——reflect 的 oracle-lite 臂绝不调用（泄漏面 = 逐点）。
 */
export async function loadPointwiseEvalDetails(
  runDir: string,
  side: 0 | 1,
  evalSuffix: string | undefined,
): Promise<unknown[]> {
  let entries
  try {
    entries = await readdir(runDir, { withFileTypes: true })
  } catch {
    return []
  }
  const detailName = oracleLiteFileNames(side, evalSuffix).detail
  const gameDirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()
  const out: unknown[] = []
  for (const g of gameDirs) {
    try {
      out.push(JSON.parse(await readFile(join(runDir, g, detailName), "utf-8")) as unknown)
    } catch {
      // 缺文件 / 畸形 ⇒ 跳过该局（不臆造、不阻断）
    }
  }
  return out
}

function perRuleOf(raw: unknown): Record<string, { points: number; blunders: number }> {
  const perRule: Record<string, { points: number; blunders: number }> = {}
  const o = objectOrNull(raw)
  if (o === null) return perRule
  for (const [k, v] of Object.entries(o)) {
    const b = objectOrNull(v)
    if (b === null) continue
    perRule[k] = { points: finiteOrNull(b.points) ?? 0, blunders: finiteOrNull(b.blunders) ?? 0 }
  }
  return perRule
}

/**
 * `plan_eval_summary*`（`RunEvalAggregate`，plan:eval 产物）→ `OracleLiteAggregateV1`。
 * 畸形 / 非对象 ⇒ null（消费侧降级一行，不阻断）。`visitGap` 恒 null（该产物不携带分布）。
 */
export function oracleLiteAggregateFromSummary(
  raw: unknown,
  opts: { side: 0 | 1; evalSuffix?: string | null },
): OracleLiteAggregateV1 | null {
  // 类型腿：`plan_eval_summary*` = RunEvalAggregate 的形状。只读字段名，畸形值逐字段回落
  // （Partial ⇒ 缺键/异型都不抛；M3 精神：畸形产物不阻断启动）。
  const r = objectOrNull(raw) as (Partial<RunEvalAggregate> & Record<string, unknown>) | null
  if (r === null) return null
  const totalPoints = finiteOrNull(r.totalPoints) ?? 0
  const comparablePoints = finiteOrNull(r.comparablePoints) ?? 0
  const totalBlunders = finiteOrNull(r.totalBlunders) ?? 0
  const totalAlignmentMisses = finiteOrNull(r.totalAlignmentMisses) ?? 0
  return {
    schema: ORACLE_LITE_AGGREGATE_SCHEMA,
    source: "summary",
    perPointRead: false,
    side: opts.side,
    evalSuffix: opts.evalSuffix ?? null,
    games: finiteOrNull(r.games) ?? 0,
    totalPoints,
    comparablePoints,
    totalBlunders,
    blunderRate: finiteOrNull(r.blunderRate) ?? (comparablePoints > 0 ? totalBlunders / comparablePoints : 0),
    totalDivergences: finiteOrNull(r.totalDivergences) ?? 0,
    totalAlignmentMisses,
    alignmentMissRate: totalPoints > 0 ? totalAlignmentMisses / totalPoints : 0,
    visitGap: null,
    perRule: perRuleOf(r.perRule),
    config: objectOrNull(r.config),
  }
}

/**
 * 离线聚合：逐局逐点 eval 产物（`plan_eval*.json` 的解析结果数组）→ 聚合读数。
 * 口径与 `evalGameDir` 的累加段逐字段一致（见本文件头注）；畸形条目跳过、永不抛。
 */
export function oracleLiteAggregateFromDetails(
  details: readonly unknown[],
  opts: { side: 0 | 1; evalSuffix?: string | null },
): OracleLiteAggregateV1 {
  let games = 0
  let totalPoints = 0
  let comparablePoints = 0
  let totalBlunders = 0
  let totalDivergences = 0
  let totalAlignmentMisses = 0
  const perRule: Record<string, { points: number; blunders: number }> = {}
  const gaps: number[] = []
  let config: Record<string, unknown> | null = null
  for (const d of details) {
    // 类型腿：逐局产物 = GameEvalResult 的形状（`{config, points, metrics, ...}`）
    const file = objectOrNull(d) as (Partial<GameEvalResult> & Record<string, unknown>) | null
    if (file === null) continue
    games++
    if (config === null) config = objectOrNull(file.config)
    const pts: unknown[] = Array.isArray(file.points) ? file.points : []
    totalPoints += pts.length
    for (const p of pts) {
      // 类型腿：逐点条目 = DecisionPointEval 的形状
      const point = objectOrNull(p) as (Partial<GameEvalResult["points"][number]> & Record<string, unknown>) | null
      if (point === null) continue
      if (point.alignmentMiss === true) {
        totalAlignmentMisses++
        continue
      }
      comparablePoints++
      const key = typeof point.matchedRule === "string" && point.matchedRule.length > 0 ? point.matchedRule : "<fallback>"
      const bucket = (perRule[key] ??= { points: 0, blunders: 0 })
      bucket.points++
      if (point.isBlunder === true) {
        bucket.blunders++
        totalBlunders++
      }
      if (point.isDivergence === true) totalDivergences++
      const gap = finiteOrNull(point.visitGap)
      if (gap !== null) gaps.push(gap)
    }
  }
  return {
    schema: ORACLE_LITE_AGGREGATE_SCHEMA,
    source: "offline-aggregate",
    perPointRead: true,
    side: opts.side,
    evalSuffix: opts.evalSuffix ?? null,
    games,
    totalPoints,
    comparablePoints,
    totalBlunders,
    blunderRate: comparablePoints > 0 ? totalBlunders / comparablePoints : 0,
    totalDivergences,
    totalAlignmentMisses,
    alignmentMissRate: totalPoints > 0 ? totalAlignmentMisses / totalPoints : 0,
    visitGap: visitGapQuantiles(gaps),
    perRule,
    config,
  }
}
