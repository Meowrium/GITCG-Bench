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
 * frozen-plan-rerun —— **同一冻结 plan 在证据池与样本外池上的独立重跑**（schema
 * `frozen-plan-rerun/1`；纯函数、零 IO）。
 *
 * 这是 G2“样本外落差”的替代实现。旧口径在同一代里比较 E_r（V_{r-1} 的实际对局）与 V_r
 * （plan r 的对局），差值混入 plan 代际变化，且两池按定义没有相同 seed，逐 seed 配对在
 * 数学上不可执行。这里改为：
 *
 * 1. **冻结同一个 plan r**（planId + 计划文件 sha256 + 代次）；
 * 2. 在 `E_r`（实际训练证据种子）与全新的 `V_r` 上分别重跑**完全相同**的
 *    matchup × planSide × seat × opponent generation × gameVersion 矩阵；
 * 3. 两池的 seed 不相交；各自按 **seed cluster** 独立重采样，再对两次重采样的均值取差
 *    （`paired=false`）。禁止逐 seed paired bootstrap；共同随机数（CRN）只保留在**同一池内
 *    跨 plan** 的对照里；
 * 4. 报告分栏写“证据内（in-evidence）”与“样本外（out-of-sample）”，差值不直接称过拟合。
 *
 * 输入是已经跑完的对局行（本模块不跑引擎、不读盘）；矩阵不一致、跨代 plan 混合、
 * 两池 seed 重叠、身份不符都会在计算区间之前 fail-fast。
 */

import type { SeedPoolsV1 } from "./seed-pools.js"

/** 输入 schema */
export const FROZEN_PLAN_RERUN_SCHEMA = "frozen-plan-rerun/1" as const
/** 报告 schema */
export const FROZEN_PLAN_RERUN_REPORT_SCHEMA = "frozen-plan-rerun-report/1" as const

/** 默认 bootstrap 参数（确定性；报告记录实际值） */
export const DEFAULT_FROZEN_RERUN_BOOTSTRAP = {
  replicates: 2000,
  seed: 20261104,
  confidence: 0.95,
} as const

/** 计划侧（planSide 与物理 seat 分开记录，矩阵要求两者都一致） */
export const FROZEN_RERUN_PLAN_SIDES = ["side0", "side1"] as const
export type FrozenRerunPlanSide = (typeof FROZEN_RERUN_PLAN_SIDES)[number]

/** 两池（输入与报告共用） */
export const FROZEN_RERUN_POOLS = ["evidence", "rating"] as const
export type FrozenRerunPool = (typeof FROZEN_RERUN_POOLS)[number]

/** 分栏文案（报告与文档同源） */
export const FROZEN_RERUN_LABELS = {
  inEvidence: "证据内（in-evidence）：同一冻结 plan 在 E_r 的实际证据种子上重跑",
  outOfSample: "样本外（out-of-sample）：同一冻结 plan 在全新 V_r 种子上重跑",
  difference: "两池独立 seed-cluster bootstrap 后取差（in-evidence − out-of-sample；非 paired）",
} as const

/** 结论边界（写进报告；不得把两池差直接称过拟合） */
export const FROZEN_RERUN_CLAIMS = {
  overfitting: "not-established",
  note:
    "两池均值差是同一冻结 plan 在证据种子与样本外种子上的重跑差，不直接等于过拟合："
    + "对手组成、种子分布、局数与 plan 代际之外的实验条件都可能贡献差异；报告只按"
    + " in-evidence / out-of-sample 两栏陈述，并给出独立重采样的区间。",
} as const

/** 重采样口径文案 */
export const FROZEN_RERUN_RESAMPLING_NOTE =
  "重采样单位 = seed cluster；两池各自独立重采样后取差（paired=false）。"
  + "两池 seed 按定义不相交，不能逐 seed 配对，也不存在跨池的 common random numbers。"

/** CRN 适用范围：只允许同一池内跨 plan 的逐种子对照 */
export const CRN_SCOPE_NOTE =
  "共同随机数（CRN）只用于同一池内跨 plan 的逐种子配对；E 与 V 两池之间不得配对，"
  + "也不得用同一 seed 同时出现在两池。"

/** 一个矩阵格（matchup × planSide × seat × opponent generation × gameVersion） */
export interface FrozenRerunCell {
  matchup: string
  planSide: FrozenRerunPlanSide
  /** 计划侧的物理座位（0 / 1） */
  seat: 0 | 1
  opponentModel: string
  /** 对手代次（与 plan 代次分开；同一对局矩阵要求两池一致） */
  opponentRound: number
  opponentPlanId: string
  gameVersion: string
}

/** 一行对局结果（plan 视角） */
export interface FrozenRerunRow {
  pool: FrozenRerunPool
  /** 原始 seed（局标识，不是引擎种子） */
  seed: number
  /** 冻结 plan 身份（逐行复核，防跨代 plan 混入） */
  planId: string
  planSha256: string
  planRound: number
  cell: FrozenRerunCell
  /** 0 / 0.5 / 1（plan 视角） */
  outcome: 0 | 0.5 | 1
}

/** 冻结 plan 身份（两池必须使用同一个） */
export interface FrozenPlanIdentity {
  planId: string
  planSha256: string
  model: string
  round: number
}

/** bootstrap 参数（可省略，缺省见 DEFAULT_FROZEN_RERUN_BOOTSTRAP） */
export interface FrozenRerunBootstrap {
  replicates: number
  seed: number
  confidence: number
}

/** 输入 */
export interface FrozenPlanRerunInput {
  schema: typeof FROZEN_PLAN_RERUN_SCHEMA
  frozenPlan: FrozenPlanIdentity
  /** E_r 池 id（报告与 seed-pools 对账用） */
  evidencePoolId: string
  /** V_r 池 id */
  ratingPoolId: string
  rows: readonly FrozenRerunRow[]
  bootstrap?: Partial<FrozenRerunBootstrap>
}

/** 校验结果（错误一次列全） */
export interface FrozenRerunValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  matrix: {
    cellCount: number
    /** 每个矩阵格的局数（两池一致） */
    gamesPerCell: Record<string, number>
    totalGames: number
  }
  evidenceSeeds: number[]
  ratingSeeds: number[]
  evidenceGames: number
  ratingGames: number
  bootstrap: FrozenRerunBootstrap
}

/** 单池读数 */
export interface FrozenRerunPoolReadout {
  pool: FrozenRerunPool
  poolId: string
  round: number
  label: string
  seedCount: number
  gameCount: number
  mean: number
  ci: { low: number; high: number; confidence: number }
}

/** 报告 */
export interface FrozenPlanRerunReport {
  schema: typeof FROZEN_PLAN_RERUN_REPORT_SCHEMA
  generatedAt: string
  frozenPlan: FrozenPlanIdentity
  matrix: FrozenRerunValidation["matrix"]
  inEvidence: FrozenRerunPoolReadout
  outOfSample: FrozenRerunPoolReadout
  difference: {
    estimate: number
    ci: { low: number; high: number; confidence: number }
    method: "independent-seed-cluster-bootstrap"
    direction: "in-evidence-minus-out-of-sample"
    label: string
  }
  resampling: {
    unit: "seed-cluster"
    independentPools: true
    paired: false
    replicates: number
    seed: number
    confidence: number
    note: string
  }
  seedDisjoint: true
  labels: typeof FROZEN_RERUN_LABELS
  claims: typeof FROZEN_RERUN_CLAIMS
  warnings: string[]
}

/** 解析结果 */
export interface FrozenRerunParseResult {
  input: FrozenPlanRerunInput | null
  errors: string[]
}

/** 禁止的 paired 字段（出现即拒绝：两池逐 seed 配对不可执行） */
const FORBIDDEN_PAIR_KEYS = ["pairId", "pairSeed", "paired", "pairedWith", "pairKey", "pairedBootstrap"] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isSafeSeed(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

function isPlanSide(value: unknown): value is FrozenRerunPlanSide {
  return value === "side0" || value === "side1"
}

function isSeat(value: unknown): value is 0 | 1 {
  return value === 0 || value === 1
}

function isOutcome(value: unknown): value is 0 | 0.5 | 1 {
  return value === 0 || value === 0.5 || value === 1
}

function forbiddenPairKeyOf(value: unknown): string | null {
  if (!isPlainObject(value)) return null
  for (const key of FORBIDDEN_PAIR_KEYS) {
    if (key in value) return key
  }
  return null
}

function cellKeyOf(cell: FrozenRerunCell): string {
  return JSON.stringify([
    cell.matchup,
    cell.planSide,
    cell.seat,
    cell.opponentModel,
    cell.opponentRound,
    cell.opponentPlanId,
    cell.gameVersion,
  ])
}

function cellLabelOf(cell: FrozenRerunCell): string {
  return `${cell.matchup}|${cell.planSide}|seat${cell.seat}|${cell.opponentModel}@r${cell.opponentRound}|${cell.gameVersion}`
}

function cellOf(value: unknown, at: string, errors: string[]): FrozenRerunCell | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  let ok = true
  if (!isNonEmptyString(value.matchup)) {
    errors.push(`${at}.matchup 必须是非空字符串`)
    ok = false
  }
  if (!isPlanSide(value.planSide)) {
    errors.push(`${at}.planSide 只接受 side0|side1（实为 ${JSON.stringify(value.planSide)}）`)
    ok = false
  }
  if (!isSeat(value.seat)) {
    errors.push(`${at}.seat 只接受 0|1（实为 ${JSON.stringify(value.seat)}）`)
    ok = false
  }
  if (!isNonEmptyString(value.opponentModel)) {
    errors.push(`${at}.opponentModel 必须是非空字符串`)
    ok = false
  }
  if (!Number.isInteger(value.opponentRound) || (value.opponentRound as number) < 0) {
    errors.push(`${at}.opponentRound 必须是 ≥0 的整数（实为 ${JSON.stringify(value.opponentRound)}）`)
    ok = false
  }
  if (!isNonEmptyString(value.opponentPlanId)) {
    errors.push(`${at}.opponentPlanId 必须是非空字符串`)
    ok = false
  }
  if (!isNonEmptyString(value.gameVersion)) {
    errors.push(`${at}.gameVersion 必须是非空字符串`)
    ok = false
  }
  if (!ok) return null
  return {
    matchup: value.matchup as string,
    planSide: value.planSide as FrozenRerunPlanSide,
    seat: value.seat as 0 | 1,
    opponentModel: value.opponentModel as string,
    opponentRound: value.opponentRound as number,
    opponentPlanId: value.opponentPlanId as string,
    gameVersion: value.gameVersion as string,
  }
}

function rowOf(value: unknown, at: string, errors: string[]): FrozenRerunRow | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  const forbidden = forbiddenPairKeyOf(value)
  if (forbidden) {
    errors.push(`${at} 含禁止的 paired 字段 ${forbidden}：两池 seed 不相交，逐 seed paired bootstrap 不可执行`)
    return null
  }
  let ok = true
  if (value.pool !== "evidence" && value.pool !== "rating") {
    errors.push(`${at}.pool 只接受 evidence|rating（实为 ${JSON.stringify(value.pool)}）`)
    ok = false
  }
  if (!isSafeSeed(value.seed)) {
    errors.push(`${at}.seed 必须是安全整数（实为 ${JSON.stringify(value.seed)}）`)
    ok = false
  }
  if (!isNonEmptyString(value.planId)) {
    errors.push(`${at}.planId 必须是非空字符串`)
    ok = false
  }
  if (!isNonEmptyString(value.planSha256)) {
    errors.push(`${at}.planSha256 必须是非空字符串（冻结 plan 身份）`)
    ok = false
  }
  if (!Number.isInteger(value.planRound) || (value.planRound as number) < 0) {
    errors.push(`${at}.planRound 必须是 ≥0 的整数（实为 ${JSON.stringify(value.planRound)}）`)
    ok = false
  }
  if (!isOutcome(value.outcome)) {
    errors.push(`${at}.outcome 只接受 0|0.5|1（实为 ${JSON.stringify(value.outcome)}）`)
    ok = false
  }
  const cell = cellOf(value.cell, `${at}.cell`, errors)
  if (!cell) ok = false
  if (!ok) return null
  return {
    pool: value.pool as FrozenRerunPool,
    seed: value.seed as number,
    planId: value.planId as string,
    planSha256: value.planSha256 as string,
    planRound: value.planRound as number,
    cell: cell!,
    outcome: value.outcome as 0 | 0.5 | 1,
  }
}

function bootstrapOf(value: unknown, errors: string[]): FrozenRerunBootstrap {
  if (value === undefined) return { ...DEFAULT_FROZEN_RERUN_BOOTSTRAP }
  if (!isPlainObject(value)) {
    errors.push("bootstrap 必须是对象")
    return { ...DEFAULT_FROZEN_RERUN_BOOTSTRAP }
  }
  const forbidden = forbiddenPairKeyOf(value)
  if (forbidden) {
    errors.push(`bootstrap 含禁止的 paired 字段 ${forbidden}：两池 seed 不相交，paired bootstrap 不可执行`)
  }
  const replicates = value.replicates ?? DEFAULT_FROZEN_RERUN_BOOTSTRAP.replicates
  const seed = value.seed ?? DEFAULT_FROZEN_RERUN_BOOTSTRAP.seed
  const confidence = value.confidence ?? DEFAULT_FROZEN_RERUN_BOOTSTRAP.confidence
  if (!Number.isInteger(replicates) || (replicates as number) < 1 || (replicates as number) > 100000) {
    errors.push(`bootstrap.replicates 必须是 1..100000 的整数（实为 ${JSON.stringify(replicates)}）`)
  }
  if (!isSafeSeed(seed)) {
    errors.push(`bootstrap.seed 必须是安全整数（实为 ${JSON.stringify(seed)}）`)
  }
  if (typeof confidence !== "number" || !(confidence > 0 && confidence < 1)) {
    errors.push(`bootstrap.confidence 必须在 (0,1) 内（实为 ${JSON.stringify(confidence)}）`)
  }
  return {
    replicates: replicates as number,
    seed: seed as number,
    confidence: confidence as number,
  }
}

/** 解析输入（含 paired 字段拒绝与基础结构校验） */
export function parseFrozenPlanRerunInput(value: unknown): FrozenRerunParseResult {
  const errors: string[] = []
  if (!isPlainObject(value)) {
    return { input: null, errors: ["frozen-plan-rerun 输入必须是 JSON 对象"] }
  }
  const forbiddenTop = forbiddenPairKeyOf(value)
  if (forbiddenTop) {
    errors.push(`输入含禁止的 paired 字段 ${forbiddenTop}：不得用 paired bootstrap / 跨池配对`)
  }
  if (value.schema !== FROZEN_PLAN_RERUN_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(FROZEN_PLAN_RERUN_SCHEMA)}（实为 ${JSON.stringify(value.schema)}）`)
  }
  let frozenPlan: FrozenPlanIdentity | null = null
  if (!isPlainObject(value.frozenPlan)) {
    errors.push("frozenPlan 必须是对象")
  } else {
    const p = value.frozenPlan
    let ok = true
    if (!isNonEmptyString(p.planId)) {
      errors.push("frozenPlan.planId 必须是非空字符串")
      ok = false
    }
    if (!isNonEmptyString(p.planSha256)) {
      errors.push("frozenPlan.planSha256 必须是非空字符串（冻结计划文件 sha256）")
      ok = false
    }
    if (!isNonEmptyString(p.model)) {
      errors.push("frozenPlan.model 必须是非空字符串")
      ok = false
    }
    if (!Number.isInteger(p.round) || (p.round as number) < 0) {
      errors.push(`frozenPlan.round 必须是 ≥0 的整数（实为 ${JSON.stringify(p.round)}）`)
      ok = false
    }
    if (ok) {
      frozenPlan = {
        planId: p.planId as string,
        planSha256: p.planSha256 as string,
        model: p.model as string,
        round: p.round as number,
      }
    }
  }
  if (!isNonEmptyString(value.evidencePoolId)) errors.push("evidencePoolId 必须是非空字符串")
  if (!isNonEmptyString(value.ratingPoolId)) errors.push("ratingPoolId 必须是非空字符串")
  const rows: FrozenRerunRow[] = []
  if (!Array.isArray(value.rows) || value.rows.length === 0) {
    errors.push("rows 必须是非空数组")
  } else {
    value.rows.forEach((item, index) => {
      const parsed = rowOf(item, `rows[${index}]`, errors)
      if (parsed) rows.push(parsed)
    })
  }
  const bootstrap = bootstrapOf(value.bootstrap, errors)
  if (errors.length > 0) return { input: null, errors }
  return {
    input: {
      schema: FROZEN_PLAN_RERUN_SCHEMA,
      frozenPlan: frozenPlan!,
      evidencePoolId: value.evidencePoolId as string,
      ratingPoolId: value.ratingPoolId as string,
      rows,
      bootstrap,
    },
    errors: [],
  }
}

/**
 * 语义校验：冻结 plan 身份、矩阵一致、两池 seed 不相交、每行唯一、bootstrap 合法。
 * 全部错误收集后返回；`ok=false` 时不得继续计算报告。
 */
export function validateFrozenPlanRerun(input: FrozenPlanRerunInput): FrozenRerunValidation {
  const errors: string[] = []
  const warnings: string[] = []
  if (input.schema !== FROZEN_PLAN_RERUN_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(FROZEN_PLAN_RERUN_SCHEMA)}（实为 ${JSON.stringify(input.schema)}）`)
  }
  const bootstrap = {
    ...DEFAULT_FROZEN_RERUN_BOOTSTRAP,
    ...(input.bootstrap ?? {}),
  }
  if (!Number.isInteger(bootstrap.replicates) || bootstrap.replicates < 1 || bootstrap.replicates > 100000) {
    errors.push(`bootstrap.replicates 必须是 1..100000 的整数（实为 ${JSON.stringify(bootstrap.replicates)}）`)
  }
  if (!isSafeSeed(bootstrap.seed)) errors.push(`bootstrap.seed 必须是安全整数（实为 ${JSON.stringify(bootstrap.seed)}）`)
  if (!(bootstrap.confidence > 0 && bootstrap.confidence < 1)) {
    errors.push(`bootstrap.confidence 必须在 (0,1) 内（实为 ${JSON.stringify(bootstrap.confidence)}）`)
  }
  if (input.evidencePoolId === input.ratingPoolId) {
    errors.push("evidencePoolId 与 ratingPoolId 不能相同（两池必须是独立的种子集合）")
  }
  const frozen = input.frozenPlan
  if (!isNonEmptyString(frozen.planId)) errors.push("frozenPlan.planId 必须是非空字符串")
  if (!isNonEmptyString(frozen.planSha256)) errors.push("frozenPlan.planSha256 必须是非空字符串")
  if (!isNonEmptyString(frozen.model)) errors.push("frozenPlan.model 必须是非空字符串")
  if (!Number.isInteger(frozen.round) || frozen.round < 0) errors.push("frozenPlan.round 必须是 ≥0 的整数")

  const byPool: Record<FrozenRerunPool, FrozenRerunRow[]> = { evidence: [], rating: [] }
  const seenRows = new Set<string>()
  for (const [index, row] of input.rows.entries()) {
    const at = `rows[${index}]`
    if (row.pool !== "evidence" && row.pool !== "rating") {
      errors.push(`${at}.pool 非法：${String(row.pool)}`)
      continue
    }
    byPool[row.pool].push(row)
    // 同一冻结 plan：身份与代次逐行复核（禁止跨代 plan 混合）
    if (row.planId !== frozen.planId) {
      errors.push(`${at}.planId=${row.planId} 与冻结 plan ${frozen.planId} 不一致（禁止跨代 plan 混合）`)
    }
    if (row.planSha256 !== frozen.planSha256) {
      errors.push(`${at}.planSha256 与冻结计划文件不一致（同一冻结 plan 必须有同一 sha256）`)
    }
    if (row.planRound !== frozen.round) {
      errors.push(`${at}.planRound=${row.planRound} 与冻结代次 r${frozen.round} 不一致（禁止跨代 plan 混合）`)
    }
    const rowKey = `${row.pool}\u0000${row.seed}\u0000${cellKeyOf(row.cell)}`
    if (seenRows.has(rowKey)) {
      errors.push(`${at} 重复：同池同 seed 同矩阵格出现多行`)
    }
    seenRows.add(rowKey)
  }
  if (byPool.evidence.length === 0) errors.push("证据池（evidence）没有任何对局行")
  if (byPool.rating.length === 0) errors.push("评级池（rating）没有任何对局行")

  // 矩阵：两池的格集合与每格局数必须完全一致
  const matrixOf = (rows: readonly FrozenRerunRow[]): Map<string, { cell: FrozenRerunCell; count: number }> => {
    const matrix = new Map<string, { cell: FrozenRerunCell; count: number }>()
    for (const row of rows) {
      const key = cellKeyOf(row.cell)
      const existing = matrix.get(key)
      if (existing) existing.count += 1
      else matrix.set(key, { cell: row.cell, count: 1 })
    }
    return matrix
  }
  const evidenceMatrix = matrixOf(byPool.evidence)
  const ratingMatrix = matrixOf(byPool.rating)
  for (const [key, entry] of evidenceMatrix) {
    const other = ratingMatrix.get(key)
    if (!other) {
      errors.push(`矩阵不一致：证据池有格 ${cellLabelOf(entry.cell)}（${entry.count} 局），评级池没有`)
    } else if (other.count !== entry.count) {
      errors.push(
        `矩阵不一致：格 ${cellLabelOf(entry.cell)} 两池局数不等（证据池 ${entry.count}，评级池 ${other.count}）`,
      )
    }
  }
  for (const [key, entry] of ratingMatrix) {
    if (!evidenceMatrix.has(key)) {
      errors.push(`矩阵不一致：评级池有格 ${cellLabelOf(entry.cell)}（${entry.count} 局），证据池没有`)
    }
  }

  // seed 集合：互不相交，且每池 ≥1
  const evidenceSeeds = [...new Set(byPool.evidence.map((row) => row.seed))].sort((a, b) => a - b)
  const ratingSeeds = [...new Set(byPool.rating.map((row) => row.seed))].sort((a, b) => a - b)
  const ratingSeedSet = new Set(ratingSeeds)
  const overlap = evidenceSeeds.filter((seed) => ratingSeedSet.has(seed))
  if (overlap.length > 0) {
    errors.push(
      `两池 seed 必须不相交（重叠 ${overlap.length} 个，如 ${overlap.slice(0, 5).join(",")}）：`
        + "否则不能做独立重采样，也不能声称样本外",
    )
  }
  if (evidenceSeeds.length < 2) warnings.push("证据池 seed 簇 <2：cluster bootstrap 区间会退化（只能描述性读取）")
  if (ratingSeeds.length < 2) warnings.push("评级池 seed 簇 <2：cluster bootstrap 区间会退化（只能描述性读取）")

  const gamesPerCell: Record<string, number> = {}
  for (const entry of evidenceMatrix.values()) {
    gamesPerCell[cellLabelOf(entry.cell)] = entry.count
  }
  const totalGames = byPool.evidence.length + byPool.rating.length
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    matrix: { cellCount: evidenceMatrix.size, gamesPerCell, totalGames },
    evidenceSeeds,
    ratingSeeds,
    evidenceGames: byPool.evidence.length,
    ratingGames: byPool.rating.length,
    bootstrap,
  }
}

// ── 独立 seed-cluster bootstrap ───────────────────────────────────────────

/** 32 位确定性 PRNG（bootstrap 用；不参与对局随机） */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface SeedCluster {
  seed: number
  sum: number
  count: number
}

function clustersOf(rows: readonly FrozenRerunRow[]): SeedCluster[] {
  const bySeed = new Map<number, SeedCluster>()
  for (const row of rows) {
    const cluster = bySeed.get(row.seed)
    if (cluster) {
      cluster.sum += row.outcome
      cluster.count += 1
    } else {
      bySeed.set(row.seed, { seed: row.seed, sum: row.outcome, count: 1 })
    }
  }
  return [...bySeed.values()].sort((a, b) => a.seed - b.seed)
}

/** 一次 cluster 重采样的均值（cluster 按 seed 抽取，抽中多次即重复计权） */
function resampledMeanOf(clusters: readonly SeedCluster[], rand: () => number): number {
  let sum = 0
  let count = 0
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[Math.floor(rand() * clusters.length)]!
    sum += cluster.sum
    count += cluster.count
  }
  return count > 0 ? sum / count : Number.NaN
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN
  if (sorted.length === 1) return sorted[0]!
  const index = (sorted.length - 1) * p
  const low = Math.floor(index)
  const high = Math.ceil(index)
  if (low === high) return sorted[low]!
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low)
}

function intervalOf(
  samples: readonly number[],
  confidence: number,
): { low: number; high: number; confidence: number } {
  const sorted = [...samples].sort((a, b) => a - b)
  const alpha = (1 - confidence) / 2
  return { low: percentile(sorted, alpha), high: percentile(sorted, 1 - alpha), confidence }
}

function meanOf(rows: readonly FrozenRerunRow[]): number {
  if (rows.length === 0) return Number.NaN
  return rows.reduce((sum, row) => sum + row.outcome, 0) / rows.length
}

/**
 * 计算同一冻结 plan 的 in-evidence / out-of-sample 读数。
 *
 * 两池分别按 seed cluster 独立重采样（两套独立 PRNG 流），逐 replicate 取
 * `mean_E - mean_V`；区间取差值的百分位区间。**不是** paired bootstrap：两池 seed 不相交，
 * 也没有按 seed 配对。
 */
export function computeFrozenPlanRerun(
  input: FrozenPlanRerunInput,
  options?: { generatedAt?: string },
): FrozenPlanRerunReport {
  const validation = validateFrozenPlanRerun(input)
  if (!validation.ok) {
    throw new Error(
      `frozen-plan-rerun 校验失败（${validation.errors.length} 项）：\n${validation.errors.map((e) => `  - ${e}`).join("\n")}`,
    )
  }
  const evidenceRows = input.rows.filter((row) => row.pool === "evidence")
  const ratingRows = input.rows.filter((row) => row.pool === "rating")
  const evidenceClusters = clustersOf(evidenceRows)
  const ratingClusters = clustersOf(ratingRows)
  const bootstrap = validation.bootstrap
  const randEvidence = mulberry32(bootstrap.seed >>> 0)
  const randRating = mulberry32((bootstrap.seed ^ 0x9e3779b9) >>> 0)
  const evidenceSamples: number[] = []
  const ratingSamples: number[] = []
  const differenceSamples: number[] = []
  for (let i = 0; i < bootstrap.replicates; i++) {
    const evidenceMean = resampledMeanOf(evidenceClusters, randEvidence)
    const ratingMean = resampledMeanOf(ratingClusters, randRating)
    evidenceSamples.push(evidenceMean)
    ratingSamples.push(ratingMean)
    differenceSamples.push(evidenceMean - ratingMean)
  }
  const evidenceMean = meanOf(evidenceRows)
  const ratingMean = meanOf(ratingRows)
  const report: FrozenPlanRerunReport = {
    schema: FROZEN_PLAN_RERUN_REPORT_SCHEMA,
    generatedAt: options?.generatedAt ?? new Date().toISOString(),
    frozenPlan: input.frozenPlan,
    matrix: validation.matrix,
    inEvidence: {
      pool: "evidence",
      poolId: input.evidencePoolId,
      round: input.frozenPlan.round,
      label: FROZEN_RERUN_LABELS.inEvidence,
      seedCount: validation.evidenceSeeds.length,
      gameCount: validation.evidenceGames,
      mean: evidenceMean,
      ci: intervalOf(evidenceSamples, bootstrap.confidence),
    },
    outOfSample: {
      pool: "rating",
      poolId: input.ratingPoolId,
      round: input.frozenPlan.round,
      label: FROZEN_RERUN_LABELS.outOfSample,
      seedCount: validation.ratingSeeds.length,
      gameCount: validation.ratingGames,
      mean: ratingMean,
      ci: intervalOf(ratingSamples, bootstrap.confidence),
    },
    difference: {
      estimate: evidenceMean - ratingMean,
      ci: intervalOf(differenceSamples, bootstrap.confidence),
      method: "independent-seed-cluster-bootstrap",
      direction: "in-evidence-minus-out-of-sample",
      label: FROZEN_RERUN_LABELS.difference,
    },
    resampling: {
      unit: "seed-cluster",
      independentPools: true,
      paired: false,
      replicates: bootstrap.replicates,
      seed: bootstrap.seed,
      confidence: bootstrap.confidence,
      note: FROZEN_RERUN_RESAMPLING_NOTE,
    },
    seedDisjoint: true,
    labels: FROZEN_RERUN_LABELS,
    claims: FROZEN_RERUN_CLAIMS,
    warnings: validation.warnings,
  }
  return report
}

/** CRN 作用域断言：只允许同一池内跨 plan 的配对 */
export function assertCrnWithinPool(poolA: string, poolB: string): void {
  if (poolA !== poolB) {
    throw new Error(`CRN 作用域违规：${poolA} 与 ${poolB} 是不同池；${CRN_SCOPE_NOTE}`)
  }
}

/**
 * 与 seed-pools 配置对账：E_r / V_r 的角色与代次、每行 seed 是否确实属于声明池。
 * 只在实验显式启用 seed-pools/1 时调用；旧输入不要求。
 */
export function validateFrozenRerunAgainstSeedPools(
  input: FrozenPlanRerunInput,
  config: SeedPoolsV1,
): string[] {
  const errors: string[] = []
  const evidencePool = config.pools.find((pool) => pool.id === input.evidencePoolId)
  const ratingPool = config.pools.find((pool) => pool.id === input.ratingPoolId)
  if (!evidencePool) {
    errors.push(`evidencePoolId=${input.evidencePoolId} 不在 seed-pools 配置中`)
  } else {
    if (evidencePool.role !== "evidence") errors.push(`证据池 ${evidencePool.id} 的角色是 ${evidencePool.role}，不是 evidence`)
    if (evidencePool.round !== input.frozenPlan.round) {
      errors.push(`证据池 ${evidencePool.id} 代次 ${String(evidencePool.round)} 与冻结 plan r${input.frozenPlan.round} 不一致`)
    }
  }
  if (!ratingPool) {
    errors.push(`ratingPoolId=${input.ratingPoolId} 不在 seed-pools 配置中`)
  } else {
    if (ratingPool.role !== "rating") errors.push(`评级池 ${ratingPool.id} 的角色是 ${ratingPool.role}，不是 rating`)
    if (ratingPool.round !== input.frozenPlan.round) {
      errors.push(`评级池 ${ratingPool.id} 代次 ${String(ratingPool.round)} 与冻结 plan r${input.frozenPlan.round} 不一致`)
    }
  }
  if (evidencePool) {
    const seeds = new Set(evidencePool.rawSeeds)
    for (const [index, row] of input.rows.entries()) {
      if (row.pool === "evidence" && !seeds.has(row.seed)) {
        errors.push(`rows[${index}].seed=${row.seed} 不在证据池 ${evidencePool.id} 的显式清单中`)
      }
    }
  }
  if (ratingPool) {
    const seeds = new Set(ratingPool.rawSeeds)
    for (const [index, row] of input.rows.entries()) {
      if (row.pool === "rating" && !seeds.has(row.seed)) {
        errors.push(`rows[${index}].seed=${row.seed} 不在评级池 ${ratingPool.id} 的显式清单中`)
      }
    }
  }
  return errors
}
