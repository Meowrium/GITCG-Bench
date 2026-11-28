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
 * G1 规则复现率（泛化性读数 A1）：**条件关联的 split-half 稳定性**。
 *
 * 口径唯一来源 = `docs/records/proposed/testing/2026-10-31-tournament-randomness-sampling-and-generalization.md`
 * 的「泛化性读数 / G1」与「审阅意见 #2、#3」。本模块按**审阅后的判据**实现，不复活已否决判据：
 *
 * 1. 切半：按 **seed 簇**随机对半切 A/B（同一 seed 的座次对局同簇，不拆开）；切半由
 *    `splitSeed` 确定性派生，与输入行顺序无关。
 * 2. 逐规则条件差：`Δ = 匹配该规则的局均分 − 未匹配局的局均分`（局分 1/0.5/0），在
 *    **预注册层**（matchup × planSide × opponent）内分别估计后按层局数加权合并——层内任一侧没有样本
 *    时不贡献，被剔除的层数逐规则上报。
 * 3. 复现判据：**同号 且 |Δ_A − Δ_B| ≤ Δ_A − Δ_B 自身的区间半宽**。区间 = 两半各自的
 *    seed-cluster 百分位 bootstrap（两半独立重采样后取差 ⇒ `Var(Δ_A−Δ_B) = Var(Δ_A) + Var(Δ_B)`
 *    由重采样自动体现）。**不使用 pooled Δ 的区间**（审阅已否决；本模块不产出该区间），
 *    pooled Δ 只用于「另行检验是否非零」，并做 Holm 多重检验校正。
 * 4. 零分布：在预注册层内、按 seed 簇**整体**置换匹配标签（簇内标签向量一起移动，不拆散
 *    同 seed 的相关性）。给出每规则**复现指示**的置换 p 值（`replicationPermutationP` =
 *    (1 + 置换中复现成立次数) / (1 + 有效置换次数)）、每规则 `|pooled Δ|` 的置换 p 值，以及
 *    `replicationRate` 在置换零分布下的分布（全局校准读数）。复现指示用指示量而非
 *    `|Δ_A − Δ_B|`：后者在两半完全一致时观测差 0 已是最小值，p 会退化成 1。
 * 5. 分母规则：A、B **各至少 8 局匹配**（`minMatchedPerHalf`，审阅保留项）。该筛选用了
 *    两侧数据，会偏向高频规则 ⇒ 同报按「切半前总匹配数 ≥ 2×阈值」的预注册替代分母
 *    （`replicationRateByTotal`），让选择偏差可见，而不是隐藏。
 *
 * **解释边界（硬约束，随报告落盘）**：规则匹配取决于局面与此前行动，是内生、post-treatment
 * 标签 ⇒ 本读数只是「条件胜率关联的稳定性」，不是规则因果效果；因果效应须走预注册的
 * rule-ablation（`rule-ablation.ts`）。
 */

/** 输入 sidecar 的 schema（逐局行的唯一解码口径） */
export const GENERALIZATION_INPUT_SCHEMA = "plan-generalization-input/1" as const
/** 报告 schema（含读数口径、判据与零分布说明） */
export const GENERALIZATION_STATS_SCHEMA = "plan-generalization-stats/1" as const

/** 解释边界：报告原样落盘，读侧不得改写 */
export const GENERALIZATION_READING_CONTRACT = {
  reading: "conditional-association-stability",
  allowed: "规则匹配标签在未见随机性上的 split-half 条件关联稳定性",
  forbidden: [
    "规则带来的胜率增量（因果效果）——规则匹配是内生 post-treatment 标签",
    "模型理解了规则",
    "用 pooled Δ 的区间判复现（审阅已否决，本模块不产出该区间）",
  ],
} as const

/**
 * 默认分母规则：A、B 各至少 8 局匹配（审阅保留项）。
 * 提高或降低它是**预注册决定**，必须在跑批前写进产物；本模块把实际取值落盘。
 */
export const DEFAULT_MIN_MATCHED_PER_HALF = 8
/**
 * 每半未匹配局的稳定下限（缺省 1 = 条件差有定义的最小值）。
 * 这不是分母规则的一部分，只是「没有对照就没有差」的结构性下限。
 */
export const DEFAULT_MIN_UNMATCHED_PER_HALF = 1
/** 百分位 bootstrap 缺省重复次数（纯函数、确定性 RNG） */
export const DEFAULT_BOOTSTRAP_REPLICATES = 2000
/** 标签置换缺省次数（逐规则 p 值与 replicationRate 零分布共用同一次置换） */
export const DEFAULT_PERMUTATIONS = 500
/** 切半 / 重采样 / 置换的统一 RNG 缺省种子 */
export const DEFAULT_GENERALIZATION_SEED = 20261109
/** 缺省置信水平 */
export const DEFAULT_ALPHA = 0.05

/** 单局输入行：逐规则**二元**匹配标签 + 局结局分（不是决策点计数） */
export interface GeneralizationGameRow {
  /** 对局唯一键（同一批重复即报错；置换时按它稳定对齐） */
  gameId: string
  /** 局种子；**也是重采样/置换的簇单位**（座次对局共享同簇） */
  seed: number
  /** 本局该计划执舵侧（0/1）；与 matchup（+ 可选 opponent）组成预注册层 */
  planSide: 0 | 1
  /** 对局标签（例如 matchup 名）；与 planSide 组成预注册层 */
  matchup: string
  /**
   * 对手标识（可选）：同一 matchup 下若有多对手，分层与置换必须再分一层
   * （审阅：matchup / seat / opponent / seed 都必须是可交换条件的边界）。
   */
  opponent?: string
  /** 局分：1 胜 / 0.5 平 / 0 负 */
  score: number
  /**
   * 本局匹配到的规则键（`formatRuleKey` 的形态）。
   * 口径 = 该局内该规则**至少命中一次**的二元标记；**不得**把 `perRuleHits`（决策点次数）
   * 直接当逐局标记使用——那会把同一局内的多次命中重复计成多个样本。
   */
  matchedRuleKeys: readonly string[]
}

/** 输入 sidecar（`plan-generalization-input/1`） */
export interface GeneralizationInput {
  schema: typeof GENERALIZATION_INPUT_SCHEMA
  planId?: string
  /** 种子池标签（evidence / rating / heldout）；G1 只允许评级池或封存池 */
  pool?: string
  games: readonly GeneralizationGameRow[]
}

export interface GeneralizationStatsOptions {
  /** 参与统计的规则键（预注册清单）；缺省 = 输入里出现过的全部键（字典序） */
  ruleKeys?: readonly string[]
  /** A、B 各至少多少局匹配才进入分母（缺省 8，见 {@link DEFAULT_MIN_MATCHED_PER_HALF}） */
  minMatchedPerHalf?: number
  /** 每半至少多少局未匹配（缺省 1，见 {@link DEFAULT_MIN_UNMATCHED_PER_HALF}） */
  minUnmatchedPerHalf?: number
  /** 每规则 bootstrap 重复次数（缺省 2000） */
  replicates?: number
  /** 标签置换次数（缺省 500；逐规则 p 与 replicationRate 零分布共用同一批置换） */
  permutations?: number
  /** 切半 / 重采样 / 置换的统一 RNG 种子（缺省 20261109） */
  seed?: number
  /** 复现区间与多重检验的显著性水平（缺省 0.05） */
  alpha?: number
}

export interface GeneralizationBootstrapCi {
  lower: number
  upper: number
  /** 区间半宽（= (upper − lower) / 2）——复现判据用的就是它 */
  halfWidth: number
  level: number
  method: "percentile-bootstrap"
  replicates: number
  /** 重采样后有定义（层内两侧都有样本）并进入区间的 replicate 数 */
  validReplicates: number
  rngSeed: number
}

export interface GeneralizationHalfReading {
  matched: number
  unmatched: number
  /** 分层加权后的条件差；层内没有对照时为 null */
  delta: number | null
  /** 贡献了条件差的层数（matchup × planSide） */
  strataUsed: number
  /** 有局但层内缺一侧样本、因此不贡献的层数 */
  strataSkipped: number
}

/** 未进入分母的原因（可判定、可核对，不使用自由文本） */
export type GeneralizationIneligibleReason =
  | "no-games-in-a-half"
  | "insufficient-matched-games-in-a-half"
  | "insufficient-unmatched-games-in-a-half"
  | "no-conditional-contrast"
  | "bootstrap-interval-unavailable"

export interface GeneralizationRuleReading {
  ruleKey: string
  halfA: GeneralizationHalfReading
  halfB: GeneralizationHalfReading
  /**
   * Δ_A − Δ_B 及其**自身**的 seed-cluster 分层百分位 bootstrap 区间（两半独立重采样）；
   * 无定义（任一半缺对照或有效 replicate 不足）时为 null。
   */
  difference: { value: number; ci: GeneralizationBootstrapCi } | null
  /**
   * 复现指示：同号 且 |Δ_A − Δ_B| ≤ 自身区间半宽。
   * `null` = 未进入分母（样本不足），**不是** false。
   */
  replicated: boolean | null
  /** 分母规则判定（样本不足时 `reason` 说明卡在哪一项） */
  eligibility: { eligible: boolean; reason: GeneralizationIneligibleReason | null }
  /**
   * pooled Δ（两半合并、分层加权）——只用于「另行检验是否非零」，
   * **不参与复现判据**（已否决的 pooled 区间判据不在此复活）。
   */
  pooled: {
    delta: number | null
    matched: number
    unmatched: number
    /** 置换零分布 p 值：|pooled Δ| 在层内按 seed 簇置换标签下的双侧 p */
    permutationP: number | null
    /** 同一 p 值的 Holm 校正（跨参与统计的规则；`null` = 未参与校正） */
    permutationPHolm: number | null
  }
  /**
   * 置换零分布 p 值（复现**指示**统计量）：(1 + #{置换中复现成立的次数}) / (1 + 有效置换次数)。
   * 置换 = 层内按 seed 簇整体重排匹配标签。它回答的是「同号且差落在自身区间内」这件事
   * 有多少可能只由标签噪声产生——用 |Δ_A − Δ_B| 本身当统计量会在两半完全一致时退化为 p=1
   * （观测差 0 是最小值），因此不采用。
   */
  replicationPermutationP: number | null
}

export interface GeneralizationStatsReport {
  schema: typeof GENERALIZATION_STATS_SCHEMA
  /** 解释边界（原样落盘，见 {@link GENERALIZATION_READING_CONTRACT}） */
  reading: typeof GENERALIZATION_READING_CONTRACT
  planId: string | null
  pool: string | null
  input: { games: number; seeds: number; rules: number; strata: readonly string[] }
  options: {
    minMatchedPerHalf: number
    minUnmatchedPerHalf: number
    replicates: number
    permutations: number
    seed: number
    alpha: number
  }
  split: {
    method: "seed-cluster-hash"
    splitSeed: number
    /** A 半的 seed 清单（升序；簇元数据，供冻结重跑/复核复用同一划分） */
    halfASeeds: readonly number[]
    /** B 半的 seed 清单（升序） */
    halfBSeeds: readonly number[]
  }
  rules: readonly GeneralizationRuleReading[]
  /** 复现规则数 / 参与统计规则数；没有规则进入分母时为 null（n/a，不是 0） */
  replicationRate: number | null
  replicatedRules: number
  participatingRules: number
  /**
   * 按「切半前总匹配数 ≥ 2 × minMatchedPerHalf」这一预注册替代分母算出的复现率
   * （诊断用：与 `replicationRate` 的差 = 两侧筛选带来的选择偏差）。
   */
  replicationRateByTotal: number | null
  /**
   * 置换零分布下 `replicationRate` 的分布与观测值的位置。
   * 每次置换用**观测到的**区间半宽判复现（区间不逐次重估，见模块注释）。
   */
  replicationRateNull: {
    permutations: number
    mean: number
    p50: number
    p95: number
    /** (1 + #{零分布 ≥ 观测值}) / (1 + 置换次数) */
    pValueOfObserved: number
    /** 每次置换里参与判定的规则数（= 参与统计的规则数；eligibility 固定） */
    participatingRules: number
  } | null
  diagnostics: {
    rulesWithAnyMatch: number
    exclusionsByReason: Readonly<Record<GeneralizationIneligibleReason, number>>
    /** 同一 gameId 重复出现的次数；正常恒 0（重复会让置换对齐失真） */
    duplicateGameIds: number
    /** 同一 seed 同时落进两半的次数；正常恒 0（构造上不可能，落盘便于核对） */
    splitConflicts: number
  }
  notes: readonly string[]
}

// ─────────────────────────────────────────────────────────────────────────────
// 基础工具（确定性、零 IO）
// ─────────────────────────────────────────────────────────────────────────────

/** murmur3 fmix32 族最终雪崩：只用于统计侧切半/置换的派生，与引擎种子派生无关 */
function fmix32(value: number): number {
  let h = value >>> 0
  h ^= h >>> 16
  h = Math.imul(h, 0x21f0aaad)
  h ^= h >>> 15
  h = Math.imul(h, 0x735a2d97)
  h ^= h >>> 15
  return h >>> 0
}

/** 字符串稳定哈希（FNV-1a + fmix32）：给每规则派生独立的 RNG 流 */
function hashString(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return fmix32(hash >>> 0)
}

/** 确定性 PRNG（mulberry32）：与 rule-ablation / plan-gate 的重采样同族、本地实现 */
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
  if (sorted.length === 1) return sorted[0] as number
  const index = p * (sorted.length - 1)
  const lo = Math.floor(index)
  const hi = Math.min(sorted.length - 1, Math.ceil(index))
  const weight = index - lo
  return (sorted[lo] as number) * (1 - weight) + (sorted[hi] as number) * weight
}

/** 预注册层键：matchup × planSide × opponent（分层估计与置换的最小单位） */
function stratumKeyOf(row: Pick<GeneralizationGameRow, "matchup" | "planSide" | "opponent">): string {
  return row.matchup + "\u0000" + String(row.planSide) + "\u0000" + (row.opponent ?? "")
}

/**
 * seed 簇对半切分：按 `fmix32(splitSeed ^ fmix32(seed))` 排序后取前一半为 A。
 * 与输入顺序无关（同 splitSeed + 同 seed 集合 ⇒ 同一划分），两半 seed 数最多差 1。
 */
export function assignSplitHalves(
  seeds: readonly number[],
  splitSeed: number = DEFAULT_GENERALIZATION_SEED,
): { halfASeeds: number[]; halfBSeeds: number[] } {
  const unique = [...new Set(seeds)].sort((a, b) => a - b)
  const ranked = unique.map((seed) => ({ seed, key: fmix32((splitSeed ^ fmix32(seed)) >>> 0) }))
  ranked.sort((a, b) => a.key - b.key || a.seed - b.seed)
  const half = Math.ceil(ranked.length / 2)
  return {
    halfASeeds: ranked.slice(0, half).map((entry) => entry.seed),
    halfBSeeds: ranked.slice(half).map((entry) => entry.seed),
  }
}

interface StratumAccumulator {
  matchedSum: number
  matchedCount: number
  unmatchedSum: number
  unmatchedCount: number
}

function emptyAccumulator(): StratumAccumulator {
  return { matchedSum: 0, matchedCount: 0, unmatchedSum: 0, unmatchedCount: 0 }
}

function accumulate(
  acc: Map<string, StratumAccumulator>,
  key: string,
  score: number,
  matched: boolean,
): void {
  let bucket = acc.get(key)
  if (!bucket) {
    bucket = emptyAccumulator()
    acc.set(key, bucket)
  }
  if (matched) {
    bucket.matchedSum += score
    bucket.matchedCount += 1
  } else {
    bucket.unmatchedSum += score
    bucket.unmatchedCount += 1
  }
}

interface DeltaReading {
  delta: number | null
  strataUsed: number
  strataSkipped: number
  matched: number
  unmatched: number
}

/**
 * 分层条件差：层内 `mean(匹配) − mean(未匹配)`，按层局数加权合并；
 * 层内任一侧无样本 ⇒ 该层不贡献（`strataSkipped` 计数，不静默补 0）。
 */
function deltaOf(acc: ReadonlyMap<string, StratumAccumulator>): DeltaReading {
  let weightSum = 0
  let weighted = 0
  let strataUsed = 0
  let strataSkipped = 0
  let matched = 0
  let unmatched = 0
  for (const bucket of acc.values()) {
    matched += bucket.matchedCount
    unmatched += bucket.unmatchedCount
    if (bucket.matchedCount === 0 || bucket.unmatchedCount === 0) {
      strataSkipped += 1
      continue
    }
    const weight = bucket.matchedCount + bucket.unmatchedCount
    weighted += weight * (bucket.matchedSum / bucket.matchedCount - bucket.unmatchedSum / bucket.unmatchedCount)
    weightSum += weight
    strataUsed += 1
  }
  return {
    delta: weightSum > 0 ? weighted / weightSum : null,
    strataUsed,
    strataSkipped,
    matched,
    unmatched,
  }
}

function observedAccumulator(rows: readonly GeneralizationGameRow[], ruleKey: string): Map<string, StratumAccumulator> {
  const acc = new Map<string, StratumAccumulator>()
  for (const row of rows) accumulate(acc, stratumKeyOf(row), row.score, row.matchedRuleKeys.includes(ruleKey))
  return acc
}

/** 单个 seed 簇在每个层内的聚合读数（bootstrap 重采样用，避免每次重建行数组） */
interface SeedStratumAggregate {
  seed: number
  strata: ReadonlyMap<string, StratumAccumulator>
}

function aggregateBySeed(rows: readonly GeneralizationGameRow[], ruleKey: string): SeedStratumAggregate[] {
  const bySeed = new Map<number, Map<string, StratumAccumulator>>()
  for (const row of rows) {
    let strata = bySeed.get(row.seed)
    if (!strata) {
      strata = new Map<string, StratumAccumulator>()
      bySeed.set(row.seed, strata)
    }
    accumulate(strata, stratumKeyOf(row), row.score, row.matchedRuleKeys.includes(ruleKey))
  }
  return [...bySeed.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seed, strata]) => ({ seed, strata }))
}

function resampleHalf(clusters: readonly SeedStratumAggregate[], rand: () => number): Map<string, StratumAccumulator> {
  const acc = new Map<string, StratumAccumulator>()
  if (clusters.length === 0) return acc
  for (let draw = 0; draw < clusters.length; draw++) {
    const cluster = clusters[Math.floor(rand() * clusters.length) % clusters.length] as SeedStratumAggregate
    for (const [key, bucket] of cluster.strata) {
      let target = acc.get(key)
      if (!target) {
        target = emptyAccumulator()
        acc.set(key, target)
      }
      target.matchedSum += bucket.matchedSum
      target.matchedCount += bucket.matchedCount
      target.unmatchedSum += bucket.unmatchedSum
      target.unmatchedCount += bucket.unmatchedCount
    }
  }
  return acc
}

/**
 * 两半独立 seed-cluster 重采样后取 `Δ_A − Δ_B` 的百分位区间。
 * 重采样里层内缺对照的 replicate 没有定义 ⇒ 丢弃并计数；有效 replicate 少于一半时
 * 不给区间（`null`），不伪造。
 */
export function bootstrapSplitDifference(
  halfA: readonly SeedStratumAggregate[],
  halfB: readonly SeedStratumAggregate[],
  options: { replicates: number; alpha: number; rngSeed: number },
): GeneralizationBootstrapCi | null {
  const replicates = Math.max(1, Math.floor(options.replicates))
  const rand = mulberry32(options.rngSeed)
  const values: number[] = []
  for (let r = 0; r < replicates; r++) {
    const deltaA = deltaOf(resampleHalf(halfA, rand)).delta
    const deltaB = deltaOf(resampleHalf(halfB, rand)).delta
    if (deltaA === null || deltaB === null) continue
    values.push(deltaA - deltaB)
  }
  if (values.length === 0 || values.length < Math.ceil(replicates / 2)) return null
  values.sort((a, b) => a - b)
  const lower = percentileOf(values, options.alpha / 2)
  const upper = percentileOf(values, 1 - options.alpha / 2)
  return {
    lower,
    upper,
    halfWidth: (upper - lower) / 2,
    level: 1 - options.alpha,
    method: "percentile-bootstrap",
    replicates,
    validReplicates: values.length,
    rngSeed: options.rngSeed,
  }
}


// ─────────────────────────────────────────────────────────────────────────────
// 层内 seed 簇置换（标签向量整块移动）
// ─────────────────────────────────────────────────────────────────────────────

interface SeedBlock {
  seed: number
  /** 按 gameId 升序，置换时标签向量与目标簇的行顺序一一对齐 */
  games: readonly GeneralizationGameRow[]
}

interface StratumBlocks {
  key: string
  /** 同层内按簇大小分组：置换只在同大小簇之间进行（标签向量长度必须一致） */
  sizeGroups: readonly (readonly SeedBlock[])[]
}

function stratumBlocksOf(rows: readonly GeneralizationGameRow[]): StratumBlocks[] {
  const byStratum = new Map<string, Map<number, GeneralizationGameRow[]>>()
  for (const row of rows) {
    const key = stratumKeyOf(row)
    let seeds = byStratum.get(key)
    if (!seeds) {
      seeds = new Map<number, GeneralizationGameRow[]>()
      byStratum.set(key, seeds)
    }
    let games = seeds.get(row.seed)
    if (!games) {
      games = []
      seeds.set(row.seed, games)
    }
    games.push(row)
  }
  const out: StratumBlocks[] = []
  for (const [key, seeds] of [...byStratum.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const bySize = new Map<number, SeedBlock[]>()
    for (const [seed, games] of [...seeds.entries()].sort((a, b) => a[0] - b[0])) {
      const ordered = [...games].sort((a, b) => (a.gameId < b.gameId ? -1 : a.gameId > b.gameId ? 1 : 0))
      const list = bySize.get(ordered.length) ?? []
      list.push({ seed, games: ordered })
      bySize.set(ordered.length, list)
    }
    out.push({
      key,
      sizeGroups: [...bySize.entries()].sort((a, b) => a[0] - b[0]).map(([, blocks]) => blocks),
    })
  }
  return out
}


/**
 * 一次置换调度：层内把整块 seed 簇的「源簇」重新分配给同层同大小的目标簇。
 * 返回 层键|目标 seed → 源簇的行数组。
 */
function buildPermutationAssignment(
  blocks: readonly StratumBlocks[],
  rand: () => number,
): Map<string, readonly GeneralizationGameRow[]> {
  const assignment = new Map<string, readonly GeneralizationGameRow[]>()
  for (const stratum of blocks) {
    for (const group of stratum.sizeGroups) {
      const sources = [...group]
      for (let i = sources.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1))
        const swap = sources[i] as SeedBlock
        sources[i] = sources[j] as SeedBlock
        sources[j] = swap
      }
      group.forEach((target, index) => {
        const source = sources[index] as SeedBlock
        assignment.set(stratum.key + "\u0000" + String(target.seed), source.games)
      })
    }
  }
  return assignment
}


// ─────────────────────────────────────────────────────────────────────────────
// 主计算
// ─────────────────────────────────────────────────────────────────────────────

/** computeGeneralizationStats 的输入（schema 由 parseGeneralizationInput 负责校验） */
export interface GeneralizationStatsInput {
  planId?: string
  pool?: string
  games: readonly GeneralizationGameRow[]
}


interface RuleDraft {
  ruleKey: string
  readingA: DeltaReading
  readingB: DeltaReading
  pooled: DeltaReading
  difference: { value: number; ci: GeneralizationBootstrapCi } | null
  /** 内部：ci 可用且同号时是否复现（只在进入分母后对外暴露） */
  replicatedInternally: boolean | null
  eligibility: { eligible: boolean; reason: GeneralizationIneligibleReason | null }
  /** 内部：按总匹配数的替代分母是否有资格（用于诊断选择偏差） */
  eligibleByTotal: boolean
  replicationPermutationP: number | null
}


/** 预计算好的分层上下文（切半结果、层块结构、阈值） */
interface SplitContext {
  rows: readonly GeneralizationGameRow[]
  rowsA: readonly GeneralizationGameRow[]
  rowsB: readonly GeneralizationGameRow[]
  halfASet: ReadonlySet<number>
  halfBSet: ReadonlySet<number>
  allSeedsSet: ReadonlySet<number>
  blocks: readonly StratumBlocks[]
  minMatched: number
  minUnmatched: number
  replicates: number
  alpha: number
  seed: number
}


/** 观测读数 + 自身区间 + 分母判定（不含置换） */
function draftRules(ruleKeys: readonly string[], ctx: SplitContext): RuleDraft[] {
  const drafts: RuleDraft[] = []
  for (const ruleKey of ruleKeys) {
    const readingA = deltaOf(observedAccumulator(ctx.rowsA, ruleKey))
    const readingB = deltaOf(observedAccumulator(ctx.rowsB, ruleKey))
    const pooled = deltaOf(observedAccumulator(ctx.rows, ruleKey))

    let reason: GeneralizationIneligibleReason | null = null
    if (ctx.rowsA.length === 0 || ctx.rowsB.length === 0) {
      reason = "no-games-in-a-half"
    } else if (readingA.matched < ctx.minMatched || readingB.matched < ctx.minMatched) {
      reason = "insufficient-matched-games-in-a-half"
    } else if (readingA.unmatched < ctx.minUnmatched || readingB.unmatched < ctx.minUnmatched) {
      reason = "insufficient-unmatched-games-in-a-half"
    } else if (readingA.delta === null || readingB.delta === null) {
      reason = "no-conditional-contrast"
    }

    let difference: { value: number; ci: GeneralizationBootstrapCi } | null = null
    let replicatedInternally: boolean | null = null
    if (readingA.delta !== null && readingB.delta !== null && readingA.strataUsed > 0 && readingB.strataUsed > 0) {
      const ci = bootstrapSplitDifference(aggregateBySeed(ctx.rowsA, ruleKey), aggregateBySeed(ctx.rowsB, ruleKey), {
        replicates: ctx.replicates,
        alpha: ctx.alpha,
        rngSeed: fmix32((ctx.seed ^ hashString(ruleKey)) >>> 0),
      })
      if (ci !== null) {
        const value = readingA.delta - readingB.delta
        difference = { value, ci }
        replicatedInternally = sameSign(readingA.delta, readingB.delta) && Math.abs(value) <= ci.halfWidth
      }
    }
    if (reason === null && difference === null) reason = "bootstrap-interval-unavailable"

    const eligible = reason === null && difference !== null && replicatedInternally !== null
    drafts.push({
      ruleKey,
      readingA,
      readingB,
      pooled,
      difference,
      replicatedInternally,
      eligibility: { eligible, reason: eligible ? null : (reason ?? "no-conditional-contrast") },
      eligibleByTotal:
        pooled.matched >= 2 * ctx.minMatched &&
        readingA.delta !== null &&
        readingB.delta !== null &&
        difference !== null &&
        replicatedInternally !== null,
      replicationPermutationP: null,
    })
  }
  return drafts
}


function sameSign(left: number, right: number): boolean {
  if (left === 0 || right === 0) return false
  return left > 0 === right > 0
}


interface PermutationPhase {
  /** 每规则：置换中「复现成立」的次数（判据同观测：同号且差 ≤ 观测区间半宽） */
  replicatedCounts: Map<string, number>
  /** 每规则：置换中 Δ_A / Δ_B 都有定义、因而不可能判复现的次数（p 值分母） */
  validCounts: Map<string, number>
  pooledNull: Map<string, number[]>
  /** 每次置换下 replicationRate 的取值（用观测到的区间半宽判复现） */
  nullRates: number[]
}


/**
 * 置换零分布：层内按 seed 簇整体重排匹配标签，同一次置换同时服务
 * 逐规则 p 值与 replicationRate 零分布（联合零分布，不逐规则独立重排）。
 */
function runPermutations(
  participating: readonly RuleDraft[],
  ctx: SplitContext,
  permutations: number,
): PermutationPhase {
  const replicatedCounts = new Map<string, number>()
  const validCounts = new Map<string, number>()
  const pooledNull = new Map<string, number[]>()
  const nullRates: number[] = []
  if (permutations <= 0 || participating.length === 0) {
    return { replicatedCounts, validCounts, pooledNull, nullRates }
  }
  for (const draft of participating) {
    replicatedCounts.set(draft.ruleKey, 0)
    validCounts.set(draft.ruleKey, 0)
    pooledNull.set(draft.ruleKey, [])
  }
  const rand = mulberry32(fmix32((ctx.seed ^ 0x9e3779b9) >>> 0))
  for (let p = 0; p < permutations; p++) {
    const assignment = buildPermutationAssignment(ctx.blocks, rand)
    let replicatedCount = 0
    for (const draft of participating) {
      const permutedA = deltaOf(permutationAccumulator(ctx.blocks, assignment, ctx.halfASet, draft.ruleKey))
      const permutedB = deltaOf(permutationAccumulator(ctx.blocks, assignment, ctx.halfBSet, draft.ruleKey))
      const permutedAll = deltaOf(permutationAccumulator(ctx.blocks, assignment, ctx.allSeedsSet, draft.ruleKey))
      if (permutedA.delta !== null && permutedB.delta !== null) {
        validCounts.set(draft.ruleKey, (validCounts.get(draft.ruleKey) ?? 0) + 1)
        const difference = permutedA.delta - permutedB.delta
        if (
          draft.difference !== null &&
          sameSign(permutedA.delta, permutedB.delta) &&
          Math.abs(difference) <= draft.difference.ci.halfWidth
        ) {
          replicatedCounts.set(draft.ruleKey, (replicatedCounts.get(draft.ruleKey) ?? 0) + 1)
          replicatedCount += 1
        }
      }
      if (permutedAll.delta !== null) pooledNull.get(draft.ruleKey)?.push(permutedAll.delta)
    }
    nullRates.push(replicatedCount / participating.length)
  }
  return { replicatedCounts, validCounts, pooledNull, nullRates }
}


/**
 * 按置换调度重算某一半（halfSeeds 选出的簇）的分层累加器：
 * 目标簇的行（分数、层）不动，只把匹配标签换成源簇同序行的标签。
 */
function permutationAccumulator(
  blocks: readonly StratumBlocks[],
  assignment: ReadonlyMap<string, readonly GeneralizationGameRow[]>,
  halfSeeds: ReadonlySet<number>,
  ruleKey: string,
): Map<string, StratumAccumulator> {
  const acc = new Map<string, StratumAccumulator>()
  for (const stratum of blocks) {
    for (const group of stratum.sizeGroups) {
      for (const block of group) {
        if (!halfSeeds.has(block.seed)) continue
        const source = assignment.get(stratum.key + "\u0000" + String(block.seed))
        if (!source) continue
        block.games.forEach((game, index) => {
          const sourceGame = source[index]
          const matched = sourceGame ? sourceGame.matchedRuleKeys.includes(ruleKey) : false
          accumulate(acc, stratum.key, game.score, matched)
        })
      }
    }
  }
  return acc
}


/** 双侧置换 p 值：(1 + #{|零分布| ≥ |观测|}) / (1 + 置换次数) */
function permutationPValue(observed: number, nullValues: readonly number[]): number {
  if (nullValues.length === 0) return Number.NaN
  const target = Math.abs(observed) - 1e-12
  let atLeast = 0
  for (const value of nullValues) if (Math.abs(value) >= target) atLeast += 1
  return (1 + atLeast) / (1 + nullValues.length)
}


/** Holm step-down 校正：输入 = 规则键 → 原始 p；输出 = 规则键 → 校正 p */
export function holmAdjustedPValues(entries: readonly { key: string; p: number }[]): Map<string, number> {
  const sorted = [...entries].filter((entry) => Number.isFinite(entry.p)).sort((a, b) => a.p - b.p)
  const adjusted = new Map<string, number>()
  const m = sorted.length
  let running = 0
  sorted.forEach((entry, index) => {
    const value = Math.min(1, (m - index) * entry.p)
    running = Math.max(running, value)
    adjusted.set(entry.key, running)
  })
  return adjusted
}


function noteLines(): string[] {
  return [
    "复现判据 = 同号 且 |Δ_A − Δ_B| ≤ Δ_A − Δ_B 自身的 seed-cluster 分层百分位 bootstrap 区间半宽；不使用 pooled Δ 的区间。",
    "Δ 的形状 = 层内（matchup × planSide × opponent）匹配局均分 − 未匹配局均分，按层局数加权合并；层内缺一侧样本的层不贡献。",
    "置换零分布 = 层内按 seed 簇整体重排匹配标签（簇内标签向量一起移动），同一次置换同时用于逐规则 p 值与 replicationRate 零分布。",
    "分母规则 = A、B 各至少 minMatchedPerHalf 局匹配；另报按切半前总匹配数 ≥ 2×minMatchedPerHalf 的替代分母，两者之差即选择偏差。",
    "replicationRate 零分布用观测到的区间半宽判复现（区间不逐次重估）：它是全局校准读数，不是逐规则的显著性检验。",
    "解释边界：规则匹配是内生、post-treatment 标签 ⇒ 只读成条件关联稳定性，不是规则因果效果。",
  ]
}

/**
 * 计算 G1 读数。纯函数：同输入 + 同 options ⇒ 逐字段同报告（RNG 全部确定性派生）。
 *
 * 输入必须是逐局二元匹配标签；不要从 perRuleHits（决策点次数）反推
 * （见 {@link GeneralizationGameRow.matchedRuleKeys}）。
 */
export function computeGeneralizationStats(
  input: GeneralizationStatsInput,
  options: GeneralizationStatsOptions = {},
): GeneralizationStatsReport {
  const rows = input.games
  const minMatched = Math.max(1, Math.floor(options.minMatchedPerHalf ?? DEFAULT_MIN_MATCHED_PER_HALF))
  const minUnmatched = Math.max(1, Math.floor(options.minUnmatchedPerHalf ?? DEFAULT_MIN_UNMATCHED_PER_HALF))
  const replicates = Math.max(1, Math.floor(options.replicates ?? DEFAULT_BOOTSTRAP_REPLICATES))
  const permutations = Math.max(0, Math.floor(options.permutations ?? DEFAULT_PERMUTATIONS))
  const seed = Math.floor(options.seed ?? DEFAULT_GENERALIZATION_SEED)
  const alpha = options.alpha ?? DEFAULT_ALPHA

  const seeds = rows.map((row) => row.seed)
  const { halfASeeds, halfBSeeds } = assignSplitHalves(seeds, seed)
  const halfASet = new Set(halfASeeds)
  const halfBSet = new Set(halfBSeeds)
  const rowsA = rows.filter((row) => halfASet.has(row.seed))
  const rowsB = rows.filter((row) => halfBSet.has(row.seed))
  const allSeedsSet = new Set([...halfASeeds, ...halfBSeeds])

  const ruleKeys =
    options.ruleKeys !== undefined
      ? [...options.ruleKeys]
      : [...new Set(rows.flatMap((row) => [...row.matchedRuleKeys]))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const strataLabels = [
    ...new Set(
      rows.map(
        (row) =>
          row.matchup +
          "|side" +
          String(row.planSide) +
          (row.opponent !== undefined && row.opponent !== "" ? "|opp:" + row.opponent : ""),
      ),
    ),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const ctx: SplitContext = {
    rows,
    rowsA,
    rowsB,
    halfASet,
    halfBSet,
    allSeedsSet,
    blocks: stratumBlocksOf(rows),
    minMatched,
    minUnmatched,
    replicates,
    alpha,
    seed,
  }

  const drafts = draftRules(ruleKeys, ctx)
  const participating = drafts.filter((draft) => draft.eligibility.eligible)
  const phase = runPermutations(participating, ctx, permutations)

  const pooledPEntries: { key: string; p: number }[] = []
  for (const draft of drafts) {
    if (!draft.eligibility.eligible) continue
    const pooledSamples = phase.pooledNull.get(draft.ruleKey) ?? []
    const valid = phase.validCounts.get(draft.ruleKey) ?? 0
    if (valid > 0) {
      draft.replicationPermutationP = (1 + (phase.replicatedCounts.get(draft.ruleKey) ?? 0)) / (1 + valid)
    }
    if (pooledSamples.length > 0 && draft.pooled.delta !== null) {
      pooledPEntries.push({ key: draft.ruleKey, p: permutationPValue(draft.pooled.delta, pooledSamples) })
    }
  }
  const holm = holmAdjustedPValues(pooledPEntries)

  const rules: GeneralizationRuleReading[] = drafts.map((draft) => {
    const eligible = draft.eligibility.eligible
    const pooledSamples = phase.pooledNull.get(draft.ruleKey) ?? []
    return {
      ruleKey: draft.ruleKey,
      halfA: {
        matched: draft.readingA.matched,
        unmatched: draft.readingA.unmatched,
        delta: draft.readingA.delta,
        strataUsed: draft.readingA.strataUsed,
        strataSkipped: draft.readingA.strataSkipped,
      },
      halfB: {
        matched: draft.readingB.matched,
        unmatched: draft.readingB.unmatched,
        delta: draft.readingB.delta,
        strataUsed: draft.readingB.strataUsed,
        strataSkipped: draft.readingB.strataSkipped,
      },
      difference: draft.difference,
      replicated: eligible ? draft.replicatedInternally : null,
      eligibility: draft.eligibility,
      pooled: {
        delta: draft.pooled.delta,
        matched: draft.pooled.matched,
        unmatched: draft.pooled.unmatched,
        permutationP:
          eligible && draft.pooled.delta !== null && pooledSamples.length > 0
            ? permutationPValue(draft.pooled.delta, pooledSamples)
            : null,
        permutationPHolm: eligible ? (holm.get(draft.ruleKey) ?? null) : null,
      },
      replicationPermutationP: draft.replicationPermutationP,
    }
  })

  const replicatedRules = rules.filter((rule) => rule.replicated === true).length
  const participatingRules = rules.filter((rule) => rule.eligibility.eligible).length
  const byTotalCandidates = drafts.filter((draft) => draft.eligibleByTotal)
  const replicatedByTotal = byTotalCandidates.filter((draft) => draft.replicatedInternally === true).length

  const exclusionsByReason: Record<GeneralizationIneligibleReason, number> = {
    "no-games-in-a-half": 0,
    "insufficient-matched-games-in-a-half": 0,
    "insufficient-unmatched-games-in-a-half": 0,
    "no-conditional-contrast": 0,
    "bootstrap-interval-unavailable": 0,
  }
  for (const draft of drafts) {
    const reason = draft.eligibility.reason
    if (reason !== null) exclusionsByReason[reason] += 1
  }

  const gameIds = rows.map((row) => row.gameId)
  const duplicateGameIds = gameIds.length - new Set(gameIds).size
  const splitConflicts = halfASeeds.filter((value) => halfBSet.has(value)).length

  const sortedRates = [...phase.nullRates].sort((a, b) => a - b)
  const observedRate = participatingRules > 0 ? replicatedRules / participatingRules : null
  const replicationRateNull =
    permutations > 0 && participating.length > 0 && observedRate !== null
      ? {
          permutations,
          mean: sortedRates.reduce((sum, value) => sum + value, 0) / Math.max(1, sortedRates.length),
          p50: percentileOf(sortedRates, 0.5),
          p95: percentileOf(sortedRates, 0.95),
          pValueOfObserved:
            (1 + sortedRates.filter((value) => value >= observedRate - 1e-12).length) / (1 + sortedRates.length),
          participatingRules,
        }
      : null
  return {
    schema: GENERALIZATION_STATS_SCHEMA,
    reading: GENERALIZATION_READING_CONTRACT,
    planId: input.planId ?? null,
    pool: input.pool ?? null,
    input: {
      games: rows.length,
      seeds: allSeedsSet.size,
      rules: ruleKeys.length,
      strata: strataLabels,
    },
    options: { minMatchedPerHalf: minMatched, minUnmatchedPerHalf: minUnmatched, replicates, permutations, seed, alpha },
    split: {
      method: "seed-cluster-hash",
      splitSeed: seed,
      halfASeeds: [...halfASeeds].sort((a, b) => a - b),
      halfBSeeds: [...halfBSeeds].sort((a, b) => a - b),
    },
    rules,
    replicationRate: observedRate,
    replicatedRules,
    participatingRules,
    replicationRateByTotal: byTotalCandidates.length > 0 ? replicatedByTotal / byTotalCandidates.length : null,
    replicationRateNull,
    diagnostics: {
      rulesWithAnyMatch: rules.filter((rule) => rule.pooled.matched > 0).length,
      exclusionsByReason,
      duplicateGameIds,
      splitConflicts,
    },
    notes: noteLines(),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 输入 sidecar 校验（零 IO，解析失败不静默补值）
// ─────────────────────────────────────────────────────────────────────────────

export interface GeneralizationParseResult {
  input: GeneralizationInput | null
  errors: string[]
}


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}


/**
 * 解析 plan-generalization-input/1 sidecar：形状不对就返回 errors，绝不静默清洗。
 * 逐局行的硬约束：score ∈ {0, 0.5, 1}；seed 为整数；planSide ∈ {0, 1}；
 * matchedRuleKeys 为非空字符串列表；gameId 唯一。
 */
export function parseGeneralizationInput(value: unknown): GeneralizationParseResult {
  const errors: string[] = []
  if (!isRecord(value)) return { input: null, errors: ["input 不是对象"] }
  if (value.schema !== GENERALIZATION_INPUT_SCHEMA) {
    errors.push("schema 应为 " + GENERALIZATION_INPUT_SCHEMA + "，实际 " + String(value.schema))
  }
  if (value.planId !== undefined && typeof value.planId !== "string") errors.push("planId 应为字符串")
  if (value.pool !== undefined && typeof value.pool !== "string") errors.push("pool 应为字符串")
  const rawGames = value.games
  if (!Array.isArray(rawGames) || rawGames.length === 0) {
    errors.push("games 应为非空数组")
    return { input: null, errors }
  }
  const games: GeneralizationGameRow[] = []
  const seen = new Set<string>()
  rawGames.forEach((raw, index) => {
    const where = "games[" + String(index) + "]"
    if (!isRecord(raw)) {
      errors.push(where + " 不是对象")
      return
    }
    if (typeof raw.gameId !== "string" || raw.gameId.length === 0) errors.push(where + ".gameId 应为非空字符串")
    else if (seen.has(raw.gameId)) errors.push(where + ".gameId 重复：" + raw.gameId)
    else seen.add(raw.gameId)
    if (typeof raw.seed !== "number" || !Number.isInteger(raw.seed)) errors.push(where + ".seed 应为整数")
    if (raw.planSide !== 0 && raw.planSide !== 1) errors.push(where + ".planSide 应为 0 或 1")
    if (typeof raw.matchup !== "string" || raw.matchup.length === 0) errors.push(where + ".matchup 应为非空字符串")
    if (raw.opponent !== undefined && typeof raw.opponent !== "string") errors.push(where + ".opponent 应为字符串")
    if (raw.score !== 0 && raw.score !== 0.5 && raw.score !== 1) errors.push(where + ".score 应为 0 / 0.5 / 1")
    const keys = raw.matchedRuleKeys
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string" || key.length === 0)) {
      errors.push(where + ".matchedRuleKeys 应为非空字符串数组")
    }
    if (errors.some((message) => message.startsWith(where))) return
    games.push({
      gameId: raw.gameId as string,
      seed: raw.seed as number,
      planSide: raw.planSide as 0 | 1,
      matchup: raw.matchup as string,
      ...(raw.opponent !== undefined ? { opponent: raw.opponent as string } : {}),
      score: raw.score as number,
      matchedRuleKeys: [...(keys as string[])],
    })
  })
  if (errors.length > 0) return { input: null, errors }
  return {
    input: {
      schema: GENERALIZATION_INPUT_SCHEMA,
      ...(value.planId !== undefined ? { planId: value.planId as string } : {}),
      ...(value.pool !== undefined ? { pool: value.pool as string } : {}),
      games,
    },
    errors,
  }
}
