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
 * v3-gate — V3 演化管线的**唯一采纳闸**（快环 patch 与慢环 rewrite 共用同一判决），
 * 外加快慢双环的**纯调度状态机**（`nextV3SchedulerMode` / `advanceV3Scheduler`）。
 *
 * ## 与旧闸的关系（旧闸一行不改）
 *
 * 两套旧判据都保留原样，本模块只 **import 复用**其纯函数：
 * - [`plan-gate.ts`](../plan-gate.ts)：逐配对读数（`seedPairOf` / `pairedReadingOf`）、
 *   bootstrap 百分位区间、符号检验、三区裁决（`judgeGate`）、统计默认值（`GATE_DEFAULTS`）、
 *   0.5 记分口径（`gateScoreOf`）；
 * - `scripts/ops/tournament-acceptance-gate.ts`：只借其"镜像 + 异构交叉一起看"的**验收思想**，
 *   不 import（该文件是 async 编排壳，其纯函数部分已由 plan-gate 覆盖）。
 *
 * ## V3 口径：比旧闸严的三处
 *
 * 旧 `judgeGate` 对**普通 inconclusive 放行**（`adoptionBlocked: false` + 留痕注记），那是
 * 实用档取舍。V3 不继承：
 *
 * 1. **只有"显著更强"才采纳**：`adopt`（CI 下界 > `minEffect`）之外的普通 inconclusive /
 *    零信息 / 零修订 / 匹配不全 / 样本不足 **一律保父**。理由：V3 的 patch 与 rewrite 都在
 *    同一条血统上反复迭代，inconclusive 放行会让"没测出差异"的改动逐代累积——正是
 *    `rw1..rw3` 相对公共参照回吐的机制。保父只浪费一轮，放行换来不可归因的漂移。
 * 2. **异构公开参照不得退化，且不看"是否检出显著性"就放行**：任一公开参照
 *    （a）单侧判据为 `reject`（CI 上界 ≤ 0 = 显著退化），**或**
 *    （b）配对均值为**负**（`meanDiff < 0`，未检出显著但方向明确为负）
 *    ⇒ `public-ref-regressed`，保父。**纯平局/同分池**（均值为 0、无差异信息）**不算退化**，
 *    不会被误称"显著退化"。
 * 3. **异构参照的数量下限不可下调**：`minPublicRefs` 被**硬夹到 ≥ 2**，传 0/1 无效
 *    （防止用 opts 把"防过拟合"这道门拆掉）。
 *
 * ## 中间指标**不能**放行
 *
 * 自主中间指标（`PlanMetricV1` 等）只写进结果的 `intermediate` 留痕，`usedForDecision` 恒
 * `false`（类型即字面量，调用方读不到"它参与过判决"的可能）。有专门用例：中间指标拉满 +
 * 统计 inconclusive ⇒ 仍然 `keep-parent`。
 *
 * ## CRN 配对（同 seed / 同座 / 同对手）
 *
 * 输入 `pairs` 复用 `plan-gate.ts` 的 `GateSeedPair`：**base = parent、revised = child**。
 * 一条记录自带**同一个** `planSide`——"两侧座次一致"因此是**结构保证**（旧 CLI 的
 * base/revised 来自两批分别跑的对局，才需要逐种子核验座次）。
 *
 * **座位配对**（B8 口径）：同一个 seed 允许（并默认要求）**两个座位各一条**，
 * 唯一键是 `(seed, planSide)` 而不是裸 seed。`requireSeatPairs`（缺省 true）打开时：
 * - 同一池内 `(seed, planSide)` 不得重复（重复 ⇒ `incomplete-matching`）；
 * - 每个 seed 必须 side 0 与 side 1 **都齐**（缺侧 ⇒ `incomplete-matching`）。
 * 单座批跑（`alternateFirstPlayer` 逐局交替、同 seed 只有一局）显式传
 * `requireSeatPairs: false` 即可；那是**批跑形态的声明**，不是把门放宽。
 *
 * ## 身份/机制 no-op
 *
 * 只比 `planId` 不够：`planId` 是内容寻址但会随 `author`/`createdAt` 等元数据变化（见
 * {@link executableContentIdOf}）。因此除 `planId` 相等外，**可执行内容指纹相等**也算 no-op
 * （剔除 `planId` / `parentPlanId` / `derivedFromPlanId` / `createdAt` / `author` / `sampling`
 * 后哈希）——即"只改了作者/时间戳/编号"的提交一律保父。
 * 上游若已有自己的内容指纹，直接传 `parentContentId` / `childContentId`；否则用
 * `executableContentIdOf(plan)` 现算。
 */

import { createHash } from "node:crypto"
import {
  gateScoreOf,
  GATE_DEFAULTS,
  judgeGate,
  pairedReadingOf,
  seedPairOf,
  type GateJudgement,
  type GatePairedReading,
  type GateSeedPair,
  type GateSeedPairReading,
  type GateSideGame,
} from "../plan-gate.js"
import { stableStringify } from "../validate.js"

// ── 阈值 ──────────────────────────────────────────────────────────────

/** 异构公开参照的**硬下限**：`minPublicRefs` 参数只能往上调，不能降到 0/1 */
export const MIN_PUBLIC_REFS_FLOOR = 2

/** V3 闸的默认阈值（与 `GATE_DEFAULTS` 的统计口径分开命名，便于实验单独调） */
export const V3_GATE_DEFAULTS = {
  /** 双侧显著性水平（沿用旧闸） */
  alpha: GATE_DEFAULTS.alpha,
  /** 最小增益（主口径 = 0.5 记分制胜率差；0 = 不升则保父） */
  minEffect: GATE_DEFAULTS.minEffect,
  /** 异构公开参照池**至少**几个（"必须存在"；硬下限见 MIN_PUBLIC_REFS_FLOOR） */
  minPublicRefs: MIN_PUBLIC_REFS_FLOOR,
  /** evolution 池合并后的配对样本下限（n 计 `(seed, seat)` 条数） */
  minEvolutionPairs: 8,
  /** 单个公开参照池的配对样本下限 */
  minPublicRefPairs: 4,
  /** 是否要求座位成对（每 seed 两座齐）；单座批跑显式关掉 */
  requireSeatPairs: true,
} as const

// ── 输入 ──────────────────────────────────────────────────────────────

/** 池角色：训练演化池（E_r）与异构公开参照（防过拟合） */
export type V3GatePoolKind = "evolution" | "public-ref"

/** 一个对手池的 CRN 配对输入 */
export interface V3GatePoolInput {
  /** 池标识（`E_r` / 公开参照名 / 留出池名；进报告与 reason） */
  label: string
  kind: V3GatePoolKind
  /**
   * CRN 配对记录：一条 = 同一 `seed`、同一 `planSide`、同一对手下的
   * parent（base）与 child（revised）终局。
   * **唯一键 = `(seed, planSide)`**：同 seed 允许两座各一条，重复键不允许。
   */
  pairs: readonly GateSeedPair[]
}

export interface V3GateInput {
  parentPlanId: string
  childPlanId: string
  /**
   * 可执行内容指纹（**上游算好**，剔除 planId/parentPlanId/derivedFromPlanId/createdAt/
   * author/sampling；无现成指纹时用 {@link executableContentIdOf}）。两侧都给且相等 ⇒
   * 身份/机制 no-op（只改了作者/时间戳/编号）⇒ 保父。
   */
  parentContentId?: string
  childContentId?: string
  pools: readonly V3GatePoolInput[]
  /**
   * 自主中间指标等**非终局**证据：只写进结果的 `intermediate` 留痕，
   * **永不参与判决**（见文件头「中间指标不能放行」）。
   */
  intermediateEvidence?: Record<string, unknown>
}

export interface V3GateOptions {
  alpha?: number
  minEffect?: number
  /** bootstrap 重抽样次数（缺省同旧闸） */
  replicates?: number
  /** bootstrap RNG 种子（缺省同旧闸；固定种子 ⇒ 同输入逐位相同） */
  seed?: number
  /** 异构公开参照池数下限；**被硬夹到 ≥ {@link MIN_PUBLIC_REFS_FLOOR}** */
  minPublicRefs?: number
  minEvolutionPairs?: number
  minPublicRefPairs?: number
  /** 是否要求每 seed 两座齐（缺省 true；单座批跑传 false） */
  requireSeatPairs?: boolean
  /** 按 raw seed 聚类 bootstrap（跨座位 + 合并池内跨对手同 seed 聚类；缺省 false = 旧口径不变） */
  clusterBySeed?: boolean
}

// ── 输出 ──────────────────────────────────────────────────────────────

/** 阻止采纳的稳定守卫名（`adopt` ⇒ `guard === null`） */
export type V3GateGuard =
  /** planId 相同，或可执行内容指纹相同（只改了作者/时间戳/编号）：没有测量对象 */
  | "no-op"
  /** 配对结构不完整：`(seed, seat)` 重复 / 座位缺侧 / evolution 各池 seed 集不一致 */
  | "incomplete-matching"
  /** 没有 kind:"evolution" 的池 */
  | "no-evolution-pool"
  /** 异构公开参照池数 < minPublicRefs（下限恒 ≥ 2） */
  | "missing-public-refs"
  /** 某个池的配对样本量低于下限（或 n < 2，区间不可用） */
  | "insufficient-pairs"
  /** 逐配对差分恒 0（全平局 / 全同分）：不含差异信息 */
  | "zero-information"
  /** evolution 池的 CI 跨 minEffect：测不出显著更强（V3 一律保父） */
  | "inconclusive"
  /** evolution 池的 CI 上界 ≤ 0：child 不升或显著更差 */
  | "reject"
  /** 某个异构公开参照池退化（显著退化，或配对均值为负） */
  | "public-ref-regressed"

export type V3GateDecision = "adopt" | "keep-parent"

/** 单个池的读数（诊断用；判决由 `judgeV3Gate` 汇总） */
export interface V3GatePoolReading {
  label: string
  kind: V3GatePoolKind
  /** 参与统计的配对数（计 `(seed, seat)` 条数） */
  n: number
  /** 配对读数；配对不可用（空池 / n=0）⇒ null */
  reading: GatePairedReading | null
  /** 复用旧三区裁决的**读数**（V3 不沿用它的 inconclusive 放行，见文件头） */
  judgement: GateJudgement | null
  /** 该池结构缺口（空数组 = 齐备） */
  issues: string[]
  /**
   * 是否退化（公开参照的"不得退化"判据）：
   * `judgement.verdict === "reject"`（显著退化）**或** `reading.meanDiff < 0`（方向为负）。
   * 纯平局/同分（均值 0）**不算**退化。
   */
  regressed: boolean
}

export interface V3GateResult {
  decision: V3GateDecision
  /** 阻止采纳的守卫；`adopt` ⇒ null */
  guard: V3GateGuard | null
  /** 人读一行（含触发读数，供 reflect / rewrite 反馈） */
  reason: string
  pools: V3GatePoolReading[]
  /** 异构公开参照的存在性与退化清单 */
  publicRefs: { present: number; required: number; regressed: string[] }
  /** 中间指标留痕（`usedForDecision` 恒 false：类型即字面量） */
  intermediate: { provided: boolean; usedForDecision: false }
}

// ── 可执行内容指纹（身份/机制 no-op 的判据）──────────────────────────

/** 内容指纹时剔除的元数据键（与 `computePlanId` 相比**多剔除 `author`**） */
const CONTENT_ID_EXCLUDED_KEYS = [
  "planId",
  "parentPlanId",
  "derivedFromPlanId",
  "createdAt",
  "author",
  "sampling",
] as const

/**
 * 计划**可执行内容**的指纹（纯函数）：
 * 剔除 `planId` / `parentPlanId` / `derivedFromPlanId` / `createdAt` / `author` / `sampling`
 * 后做稳定序列化哈希。用途 = 识别"身份/机制 no-op"——只改了作者、时间戳或编号的提交，
 * 可执行内容与父代完全相同（`planId` 因内容寻址会变，故不能只看 planId）。
 *
 * 与 `validate.ts` 的 `computePlanId` 的差别：多剔除 `author`（前者把作者算进内容寻址）。
 * 畸形输入（null / 数组 / 非对象）⇒ 以其稳定序列化参与哈希，不抛。
 */
export function executableContentIdOf(plan: unknown): string {
  const record = plan !== null && typeof plan === "object" && !Array.isArray(plan)
    ? plan as Record<string, unknown>
    : null
  const payload = record === null
    ? plan
    : Object.fromEntries(Object.entries(record).filter(([k]) => !(CONTENT_ID_EXCLUDED_KEYS as readonly string[]).includes(k)))
  return createHash("sha256").update(stableStringify(payload)).digest("hex").slice(0, 12)
}

// ── 内部：配对装配与结构校验 ──────────────────────────────────────────

/**
 * 规范化后的池（**never-throw 的第一道门**）：畸形池（null / 非对象 / pairs 不是数组）
 * 不被丢弃、也不让判据崩掉，而是转成 `malformed` + 空 pairs ⇒ 后续结构检查报
 * `incomplete-matching`（静默丢池会让"少了一个参照池"看起来像通过）。
 */
interface NormalizedPool {
  label: string
  kind: V3GatePoolKind
  pairs: GateSeedPair[]
  malformed: boolean
}

function normalizePool(raw: unknown, index: number): NormalizedPool {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { label: `pools[${index}]`, kind: "evolution", pairs: [], malformed: true }
  }
  const record = raw as { label?: unknown; kind?: unknown; pairs?: unknown }
  return {
    label: typeof record.label === "string" && record.label !== "" ? record.label : `pools[${index}]`,
    kind: record.kind === "public-ref" ? "public-ref" : "evolution",
    pairs: Array.isArray(record.pairs) ? record.pairs as GateSeedPair[] : [],
    malformed: !Array.isArray(record.pairs),
  }
}

/** 把一条配对拆成两侧的逐局记录（`seedPairOf` 的入参形态） */
function sideGameOf(pair: GateSeedPair, side: "base" | "revised"): GateSideGame {
  return {
    seed: pair.seed,
    planSide: pair.planSide,
    winner: side === "base" ? pair.baseWinner : pair.revisedWinner,
    rounds: side === "base" ? pair.baseRounds : pair.revisedRounds,
  }
}

/** 单条配对的结构合法性（畸形输入 ⇒ issues，不抛；本模块契约 = never-throw） */
function pairIssuesOf(pool: NormalizedPool): string[] {
  const issues: string[] = []
  for (const [i, pair] of pool.pairs.entries()) {
    const where = `${pool.label}.pairs[${i}]`
    if (pair === null || typeof pair !== "object") {
      issues.push(`${where}: not an object`)
      continue
    }
    if (!Number.isFinite(pair.seed)) issues.push(`${where}: seed is not a finite number`)
    if (pair.planSide !== 0 && pair.planSide !== 1) issues.push(`${where}: planSide must be 0 or 1`)
    if ([pair.baseWinner, pair.revisedWinner].some((w) => w !== null && w !== 0 && w !== 1)) {
      issues.push(`${where}: winner must be 0 / 1 / null`)
    }
    if (!Number.isFinite(pair.baseRounds) || !Number.isFinite(pair.revisedRounds)) {
      issues.push(`${where}: rounds must be finite numbers`)
    }
  }
  return issues
}

/**
 * 座位配对结构（B8 口径）：
 * - 唯一键 = `(seed, planSide)`，重复 ⇒ issue；
 * - `requireSeatPairs` 时每个 seed 必须 side0 + side1 都齐，缺侧 ⇒ issue。
 */
function seatPairIssuesOf(pool: NormalizedPool, requireSeatPairs: boolean): string[] {
  const keyCounts = new Map<string, number>()
  const seatsBySeed = new Map<number, Set<number>>()
  for (const pair of pool.pairs) {
    if (pair === null || typeof pair !== "object" || !Number.isFinite(pair.seed)) continue
    if (pair.planSide !== 0 && pair.planSide !== 1) continue
    const key = `${pair.seed}:${pair.planSide}`
    keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1)
    const seats = seatsBySeed.get(pair.seed) ?? new Set<number>()
    seats.add(pair.planSide)
    seatsBySeed.set(pair.seed, seats)
  }
  const issues: string[] = []
  const duplicates = [...keyCounts.entries()].filter(([, count]) => count > 1).map(([key]) => key)
  if (duplicates.length > 0) {
    issues.push(`${pool.label}: duplicate (seed, seat) key(s) ${duplicates.join(", ")} — a CRN pair is unique per (seed, seat)`)
  }
  if (!requireSeatPairs) return issues
  const oneSeatOnly = [...seatsBySeed.entries()].filter(([, seats]) => seats.size < 2).map(([seed]) => seed)
  if (oneSeatOnly.length > 0) {
    issues.push(`${pool.label}: seed(s) ${oneSeatOnly.join(", ")} lack a seat pair (need both side 0 and side 1; pass requireSeatPairs:false for single-seat batches)`)
  }
  return issues
}

/** evolution 各池的 seed 集是否一致（不一致 ⇒ 无法按 CRN 汇总成一份配对样本） */
function seedSetMismatchIssuesOf(pools: readonly NormalizedPool[]): string[] {
  if (pools.length < 2) return []
  const seedSetOf = (pool: NormalizedPool): string =>
    [...new Set(pool.pairs.filter((p) => p !== null && typeof p === "object" && Number.isFinite(p.seed)).map((p) => p.seed))]
      .sort((a, b) => a - b).join(",")
  const first = pools[0]
  const firstSeedSet = seedSetOf(first)
  const issues: string[] = []
  for (const pool of pools.slice(1)) {
    const seedSet = seedSetOf(pool)
    if (seedSet !== firstSeedSet) {
      issues.push(`evolution pools disagree on the seed set (${first.label}: [${firstSeedSet}] vs ${pool.label}: [${seedSet}]) — CRN aggregation requires the same seeds per pool`)
    }
  }
  return issues
}

/** 池的配对读数（`seedPairOf` 抛错时降级为跳过 + issue） */
function readingsOfPool(pool: NormalizedPool): { readings: GateSeedPairReading[]; issues: string[] } {
  const readings: GateSeedPairReading[] = []
  const issues: string[] = []
  for (const [i, pair] of pool.pairs.entries()) {
    if (pair === null || typeof pair !== "object") continue
    try {
      readings.push(seedPairOf(sideGameOf(pair, "base"), sideGameOf(pair, "revised")))
    } catch (error) {
      issues.push(`${pool.label}.pairs[${i}]: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { readings, issues }
}

/** 一个池的完整读数（结构 issues + 配对读数 + 旧三区裁决读数） */
function readingFor(pool: NormalizedPool, opts: {
  alpha: number
  minEffect: number
  replicates?: number
  seed?: number
  requireSeatPairs: boolean
  clusterBySeed?: boolean
}): V3GatePoolReading {
  const { readings, issues: pairErrors } = readingsOfPool(pool)
  const issues = [
    ...(pool.malformed ? [`${pool.label}: "pairs" is not an array (malformed pool)`] : []),
    ...pairIssuesOf(pool),
    ...seatPairIssuesOf(pool, opts.requireSeatPairs),
    ...pairErrors,
  ]
  if (readings.length === 0) {
    return {
      label: pool.label,
      kind: pool.kind,
      n: 0,
      reading: null,
      judgement: null,
      issues: issues.length > 0 ? issues : [`${pool.label}: no pairs`],
      regressed: false,
    }
  }
  const reading = pairedReadingOf(readings, {
    alpha: opts.alpha,
    ...(opts.replicates !== undefined ? { replicates: opts.replicates } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.clusterBySeed ? { clusterBySeed: true } : {}),
  })
  const judgement = judgeGate({
    n: reading.n,
    diffs: readings.map((p) => p.diff),
    ci: reading.ci,
    alpha: opts.alpha,
    minEffect: opts.minEffect,
  })
  return {
    label: pool.label,
    kind: pool.kind,
    n: reading.n,
    reading,
    judgement,
    issues,
    // 不得"未检出显著退化就放行明显负向均值"：显著退化 **或** 均值为负 ⇒ 退化。
    // 纯平局/同分（均值 0）不算退化，因此这里不会被误称"显著退化"。
    regressed: judgement.verdict === "reject" || reading.meanDiff < 0,
  }
}

/** 汇总读数的人读一行（reason 用） */
function describeReading(label: string, kind: V3GatePoolKind, reading: GatePairedReading, judgement: GateJudgement | null): string {
  const ci = reading.ci
  const ciText = ci === null ? "no-ci" : `[${(ci.lower * 100).toFixed(1)}, ${(ci.upper * 100).toFixed(1)}]pp`
  return `${label}: n=${reading.n} Δ=${reading.meanDiffPp.toFixed(1)}pp CI${ciText} (${judgement?.verdict ?? "n/a"})`
}

function describePool(pool: V3GatePoolReading): string {
  if (pool.reading === null) return `${pool.label}: n/a`
  return describeReading(pool.label, pool.kind, pool.reading, pool.judgement)
}

// ── 陈宫入口 ──────────────────────────────────────────────────────────

/**
 * V3 采纳闸（纯函数、never-throw）。快环（patch）与慢环（rewrite）**共用**本函数：
 * 两环只在"候选从哪来"上不同，采纳判据必须同一份，否则"快环消化慢环产物"没有共同口径。
 *
 * 判决顺序（任一命中 ⇒ `keep-parent`，全部通过才 `adopt`）：
 * `no-op` → `no-evolution-pool` → `missing-public-refs` → `incomplete-matching` →
 * `insufficient-pairs` → `zero-information` → `reject` → `inconclusive` →
 * `public-ref-regressed` → adopt。
 */
export function judgeV3Gate(input: V3GateInput, opts?: V3GateOptions): V3GateResult {
  const alpha = opts?.alpha ?? V3_GATE_DEFAULTS.alpha
  const minEffect = opts?.minEffect ?? V3_GATE_DEFAULTS.minEffect
  // 硬下限：不允许用 opts 把防过拟合的门降到 0/1
  const minPublicRefs = Math.max(MIN_PUBLIC_REFS_FLOOR, Math.floor(opts?.minPublicRefs ?? V3_GATE_DEFAULTS.minPublicRefs))
  const minEvolutionPairs = opts?.minEvolutionPairs ?? V3_GATE_DEFAULTS.minEvolutionPairs
  const minPublicRefPairs = opts?.minPublicRefPairs ?? V3_GATE_DEFAULTS.minPublicRefPairs
  const requireSeatPairs = opts?.requireSeatPairs ?? V3_GATE_DEFAULTS.requireSeatPairs
  const readingOpts = {
    alpha,
    minEffect,
    requireSeatPairs,
    ...(opts?.replicates !== undefined ? { replicates: opts.replicates } : {}),
    ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts?.clusterBySeed ? { clusterBySeed: true } : {}),
  }
  const intermediate = {
    provided: input.intermediateEvidence !== undefined,
    usedForDecision: false as const,
  }

  // never-throw 第一道门：畸形池规范化（不丢池、不抛，转成 malformed issue）
  const normalizedPools = (Array.isArray(input.pools) ? input.pools : []).map((pool, index) => normalizePool(pool, index))
  const pools = normalizedPools.map((pool) => readingFor(pool, readingOpts))
  const evolutionPools = pools.filter((p) => p.kind === "evolution")
  const publicRefPools = pools.filter((p) => p.kind === "public-ref")
  const publicRefs = {
    present: publicRefPools.length,
    required: minPublicRefs,
    regressed: publicRefPools.filter((p) => p.regressed).map((p) => p.label),
  }
  const keep = (guard: V3GateGuard, reason: string): V3GateResult => ({
    decision: "keep-parent",
    guard,
    reason,
    pools,
    publicRefs,
    intermediate,
  })

  // 1) 零修订：planId 相同，或可执行内容指纹相同（只改了作者/时间戳/编号）
  const contentIdEqual = input.parentContentId !== undefined
    && input.childContentId !== undefined
    && input.parentContentId === input.childContentId
  if (input.parentPlanId === input.childPlanId || contentIdEqual) {
    const basis = input.parentPlanId === input.childPlanId
      ? `planId 相同（${String(input.parentPlanId)}）`
      : `可执行内容指纹相同（${String(input.parentContentId)}；剔除 author/createdAt/planId 等元数据后无差异）`
    return keep("no-op", `零修订：${basis} ⇒ 无测量对象，保留父。`)
  }
  // 2) 没有演化池
  if (evolutionPools.length === 0) {
    return keep("no-evolution-pool", "没有 kind:\"evolution\" 的配对池 ⇒ 没有强度读数，保留父。")
  }
  // 3) 异构公开参照必须存在（下限恒 ≥ 2）
  if (publicRefPools.length < minPublicRefs) {
    return keep(
      "missing-public-refs",
      `异构公开参照池 ${publicRefPools.length} < ${minPublicRefs}（下限恒 ≥ ${MIN_PUBLIC_REFS_FLOOR}）⇒ 无法排除向窄池过拟合，保留父（现有：${publicRefPools.map((p) => p.label).join(", ") || "none"}）。`,
    )
  }
  // 4) 配对结构完整性（(seed,seat) 重复 / 座位缺侧 / evolution 各池 seed 集不一致）
  const evolutionInputs = normalizedPools.filter((p) => p.kind === "evolution")
  const structureIssues = seedSetMismatchIssuesOf(evolutionInputs)
  const poolIssues = pools.flatMap((p) => p.issues)
  if (structureIssues.length > 0 || poolIssues.length > 0) {
    return keep(
      "incomplete-matching",
      `配对不完整（CRN 要求同 seed / 同座 / 同对手一一对应）⇒ 保留父：${[...structureIssues, ...poolIssues].slice(0, 4).join("; ")}`,
    )
  }
  // 5) 样本量下限（合并 evolution 池；public-ref 逐池）
  const mergedReadings: GateSeedPairReading[] = []
  for (const pool of evolutionInputs) mergedReadings.push(...readingsOfPool(pool).readings)
  if (mergedReadings.length < minEvolutionPairs) {
    return keep(
      "insufficient-pairs",
      `evolution 池合并配对样本 n=${mergedReadings.length} < ${minEvolutionPairs} ⇒ 局数不足，保留父。`,
    )
  }
  for (const pool of publicRefPools) {
    if (pool.n < minPublicRefPairs) {
      return keep(
        "insufficient-pairs",
        `公开参照池 ${pool.label} 配对样本 n=${pool.n} < ${minPublicRefPairs} ⇒ 无法判定其是否退化，保留父。`,
      )
    }
  }
  // 6) 零信息：合并后的逐配对差分恒 0（全平局/同分；不含可检出差异）
  if (mergedReadings.every((p) => p.diff === 0)) {
    return keep(
      "zero-information",
      `evolution 池逐配对差分恒 0（n=${mergedReadings.length}，全平局/同分）⇒ 不含可检出的差异信息，保留父。`,
    )
  }
  // 7) 主判据：合并 evolution 池的一份配对样本（避免多池多次检验抬高假阳性）
  const mergedPaired = pairedReadingOf(mergedReadings, {
    alpha,
    ...(opts?.replicates !== undefined ? { replicates: opts.replicates } : {}),
    ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts?.clusterBySeed ? { clusterBySeed: true } : {}),
  })
  const mergedJudge = judgeGate({
    n: mergedPaired.n,
    diffs: mergedReadings.map((p) => p.diff),
    ci: mergedPaired.ci,
    alpha,
    minEffect,
  })
  const mergedSummary = describeReading("merged", "evolution", mergedPaired, mergedJudge)
  const evolutionSummary = evolutionPools.map(describePool).join("; ")
  if (mergedJudge.verdict === "reject") {
    return keep(
      "reject",
      `evolution 池合并 CI 上界 ≤ 0 ⇒ child 不升或显著更差，保留父（${mergedSummary}；分池：${evolutionSummary}）。`,
    )
  }
  // 8) inconclusive ⇒ 保父（V3 明确不沿用旧闸的"放行留痕"）
  if (mergedJudge.verdict !== "adopt") {
    return keep(
      "inconclusive",
      `evolution 池合并读数 inconclusive（${mergedSummary}）⇒ 测不出显著更强即保父（V3 不放行 inconclusive；分池：${evolutionSummary}）。`,
    )
  }
  // 9) 异构公开参照不得退化：显著退化 **或** 配对均值为负（不看"是否检出显著性"）
  if (publicRefs.regressed.length > 0) {
    const detail = publicRefPools
      .filter((p) => p.regressed)
      .map((p) => {
        const meanDiffPp = p.reading === null ? "?" : p.reading.meanDiffPp.toFixed(1)
        const kind = p.judgement?.verdict === "reject" ? "显著退化" : "均值为负（未检出显著性但方向为负）"
        return `${p.label} (${kind}, Δ=${meanDiffPp}pp)`
      })
      .join("; ")
    return keep(
      "public-ref-regressed",
      `evolution 池显著更强，但异构公开参照退化：${detail} ⇒ 视为窄池过拟合，保留父（全部公开参照：${publicRefPools.map(describePool).join("; ")}）。`,
    )
  }
  // 10) 放行
  return {
    decision: "adopt",
    guard: null,
    reason: `evolution 池合并读数 adopt（${mergedSummary}），异构公开参照 ${publicRefPools.length} 个齐备且无退化（${publicRefPools.map(describePool).join("; ")}）⇒ 采纳 child。`,
    pools,
    publicRefs,
    intermediate,
  }
}

/**
 * 隔离独立路由（`mode: "independent"`）单池采纳闸：当 General 未改动且该 Single 独立执行、
 * 不回落也不影响 General 或其他对手时，只按该对手自身的演化池判闸，免除无关对手波动与公开参照拖累。
 */
export function judgeV3IsolatedRouteGate(
  input: { parentPlanId: string; childPlanId: string; pool: V3GatePoolInput },
  opts?: V3GateOptions,
): V3GateResult {
  const alpha = opts?.alpha ?? V3_GATE_DEFAULTS.alpha
  const minEffect = opts?.minEffect ?? V3_GATE_DEFAULTS.minEffect
  const minEvolutionPairs = opts?.minEvolutionPairs ?? V3_GATE_DEFAULTS.minEvolutionPairs
  const requireSeatPairs = opts?.requireSeatPairs ?? V3_GATE_DEFAULTS.requireSeatPairs
  const readingOpts = {
    alpha,
    minEffect,
    requireSeatPairs,
    ...(opts?.replicates !== undefined ? { replicates: opts.replicates } : {}),
    ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts?.clusterBySeed ? { clusterBySeed: true } : {}),
  }
  const normalized = normalizePool(input.pool, 0)
  const poolReading = readingFor(normalized, readingOpts)
  const keep = (guard: V3GateGuard, reason: string): V3GateResult => ({
    decision: "keep-parent",
    guard,
    reason,
    pools: [poolReading],
    publicRefs: { present: 0, required: 0, regressed: [] },
    intermediate: { provided: false, usedForDecision: false },
  })
  if (input.parentPlanId === input.childPlanId) {
    return keep("no-op", `零修订：planId 相同（${String(input.parentPlanId)}）⇒ 保留父。`)
  }
  if (poolReading.kind !== "evolution") {
    return keep("no-evolution-pool", `隔离路由 ${poolReading.label} 不是 evolution 池 ⇒ 保留父。`)
  }
  if (poolReading.issues.length > 0) {
    return keep("incomplete-matching", `配对不完整 ⇒ 保留父：${poolReading.issues.slice(0, 4).join("; ")}`)
  }
  if (poolReading.n < minEvolutionPairs) {
    return keep("insufficient-pairs", `${poolReading.label} 配对样本 n=${poolReading.n} < ${minEvolutionPairs} ⇒ 局数不足，保留父。`)
  }
  const { readings } = readingsOfPool(normalized)
  if (readings.every((p) => p.diff === 0)) {
    return keep("zero-information", `${poolReading.label} 逐配对差分恒 0（n=${readings.length}）⇒ 保留父。`)
  }
  if (poolReading.judgement?.verdict === "reject") {
    return keep("reject", `隔离路由不升或显著更差 ⇒ 保留父（${describePool(poolReading)}）。`)
  }
  if (poolReading.judgement?.verdict !== "adopt") {
    return keep("inconclusive", `隔离路由 inconclusive ⇒ 保留父（${describePool(poolReading)}）。`)
  }
  return {
    decision: "adopt",
    guard: null,
    reason: `隔离路由 adopt（${describePool(poolReading)}）⇒ 采纳。`,
    pools: [poolReading],
    publicRefs: { present: 0, required: 0, regressed: [] },
    intermediate: { provided: false, usedForDecision: false },
  }
}

// ── 快慢双环调度（纯状态机）──────────────────────────────────────────

/** 演化轮次状态（纯数据；`advanceV3Scheduler` 返回新实例，不改入参） */
export interface V3SchedulerState {
  /** 已完成的演化轮数 */
  round: number
  /** 上次 slow 发生在第几轮（0 = 尚未发生过） */
  lastSlowRound: number
  /** fast 连续未被采纳的次数 */
  fastRejectedStreak: number
}

export interface V3SchedulerOptions {
  /** 距上次 slow 多少轮后强制 slow（缺省 3） */
  slowEveryRounds?: number
  /** fast 连续未采纳多少次后强制 slow（缺省 2） */
  fastRejectLimit?: number
}

/** 调度的默认节律 */
export const V3_SCHEDULER_DEFAULTS = {
  slowEveryRounds: 3,
  fastRejectLimit: 2,
} as const

/** 初始状态（尚未跑任何轮；虚拟 `lastSlowRound = 0` ⇒ 首轮走 fast） */
export function initialV3SchedulerState(): V3SchedulerState {
  return { round: 0, lastSlowRound: 0, fastRejectedStreak: 0 }
}

/**
 * 下一轮走哪条环（**纯读**，不修改 state）。两条触发条件同时成立时 **coalesce 成一个 slow**：
 * `mode` 只可能是单个 `"slow"`，两条理由都写进 `reasons`（不是连着跑两次 slow）。
 */
export function nextV3SchedulerMode(
  state: V3SchedulerState,
  opts?: V3SchedulerOptions,
): { mode: "fast" | "slow"; reasons: string[]; state: V3SchedulerState } {
  const slowEveryRounds = opts?.slowEveryRounds ?? V3_SCHEDULER_DEFAULTS.slowEveryRounds
  const fastRejectLimit = opts?.fastRejectLimit ?? V3_SCHEDULER_DEFAULTS.fastRejectLimit
  const sinceSlow = state.round - state.lastSlowRound
  const reasons: string[] = []
  if (sinceSlow >= slowEveryRounds) reasons.push(`rounds-since-slow ${sinceSlow} >= ${slowEveryRounds}`)
  if (state.fastRejectedStreak >= fastRejectLimit) reasons.push(`fast-rejected-streak ${state.fastRejectedStreak} >= ${fastRejectLimit}`)
  return { mode: reasons.length > 0 ? "slow" : "fast", reasons, state }
}

/**
 * 结算一轮（**纯**，返回新 state，不改入参）：
 * - `kind: "slow"` ⇒ `lastSlowRound = 新 round`、`fastRejectedStreak = 0`（slow 之后重新计）；
 * - `kind: "fast"` + `decision: "adopt"` ⇒ `fastRejectedStreak = 0`（成功即复位）；
 * - `kind: "fast"` + `decision: "keep-parent"` ⇒ `fastRejectedStreak += 1`；
 * - `round` 恒 `+1`。
 */
export function advanceV3Scheduler(
  state: V3SchedulerState,
  event: { kind: "fast" | "slow"; decision: V3GateDecision },
  // 节律只影响 next；保留入参以便将来 event 级策略扩展时不改签名
  _opts?: V3SchedulerOptions,
): V3SchedulerState {
  const round = state.round + 1
  if (event.kind === "slow") {
    return { round, lastSlowRound: round, fastRejectedStreak: 0 }
  }
  return {
    round,
    lastSlowRound: state.lastSlowRound,
    fastRejectedStreak: event.decision === "adopt" ? 0 : state.fastRejectedStreak + 1,
  }
}

/** 便利读数：当前是否已到 slow 周期（等价 `nextV3SchedulerMode(...).mode === "slow"`） */
export function isSlowDue(state: V3SchedulerState, opts?: V3SchedulerOptions): boolean {
  return nextV3SchedulerMode(state, opts).mode === "slow"
}

/** 0.5 记分口径（与 `plan-gate.ts` 同一实现；转导出以免消费侧再去 import 旧模块） */
export { gateScoreOf }
