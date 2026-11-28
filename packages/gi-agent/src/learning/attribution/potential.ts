// Copyright (C) 2026 Meowrium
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
 * Φ 势函数估计器（action-attribution-spec §2.1 / §6.1）。
 *
 * Φ(s) = 参照策略 π_ref（双方同策略）从局面 s 打满 K 局的经验胜率，
 * 带**同种子配对**（paired seed set）与 **seed-batch bootstrap** 95% CI。
 *
 * 关键设计（见 `cli/probe-seed-diversity.ts` 的实测结论）：
 * - 引擎唯一随机源 = `GameState.iterators.random`（core 的 `nextRandom()` 步进）。
 *   直接从同一 state 连打 K 局会得到**完全雷同**的结局（确定性续打），
 *   故每局续打前把 `iterators.random` 浅拷贝改写为派生种子 `seed_i`；
 * - 配对设计：`seed_i = deriveRolloutSeed(pairedSeedSet, i)`。
 *   同一 `pairedSeedSet` 下**所有待比较局面**对同一个 i 用同一个种子
 *   ⇒ ΔΦ 比较的两侧共享随机数流，方差被大幅压低；
 * - CI：把 rollout 按 batch（默认 8 个种子一批）分组，用 batch 胜率做
 *   百分位 bootstrap（≥1000 次重抽样）。
 *
 * W1.2/W1.3 增量（2026-09-26）：
 * - `estimatePotentialDetailed` 额外返回**逐种子得分**（配对差分 CI 的输入）
 *   与 `priorScores` 增量续估钩子；
 * - `estimatePotentialAdaptive` = 序贯抽样（K=16 起步、半宽 > τ 则加倍到上限），
 *   提前收敛点省预算（见 EFFECTIVENESS.md 改进路径 2）。
 * `estimatePotential` 的对外行为（返回 `PotentialEstimateV1` 逐字段）未变。
 *
 * 本文件只 import 已有组件，不修改任何已有文件。
 */

import {
  CURRENT_VERSION,
  Game,
  type GameData,
  type GameState,
  StateSymbol,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { BaselinePolicy } from "../../runtime/policy/baseline-policy.js"
import {
  PolicyPlayerIO,
  type PolicyLike,
} from "../../runtime/io/policy-player-io.js"
import type { PotentialEstimateV1 } from "./types.js"

/** minstd LCG 模数（core/src/random.ts 的 M）。 */
export const RANDOM_MODULUS = 2147483647

/** 默认参照策略标识（契约 `ref_policy`）。 */
export const DEFAULT_REF_POLICY_ID = "baseline-policy"

/** 默认 rollout 总数。 */
export const DEFAULT_ROLLOUTS = 32

/** 默认 seed batch 大小（spec 要求 8–16）。 */
export const DEFAULT_BATCH_SIZE = 8

/** 默认 bootstrap 重抽样次数（spec 要求 ≥1000）。 */
export const DEFAULT_BOOTSTRAP_ITERATIONS = 1000

/** 默认单局超时兜底（与 branch-eval 的 runContinuation 同口径）。 */
export const DEFAULT_TIMEOUT_MS = 60_000

/** 默认配对种子集标识。 */
export const DEFAULT_PAIRED_SEED_SET = "default"

// ─────────────────────────────────────────────────────────────────────────────
// 种子派生
// ─────────────────────────────────────────────────────────────────────────────

/**
 * FNV-1a 32-bit 字符串散列（确定性、无依赖）。
 * 用于把 `paired_seed_set` 名字机械映射到数值种子。
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i)
    // hash *= 16777619, 保持 32-bit 无符号语义
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 派生第 `index` 个 rollout 的确定性种子。
 *
 * 同一 `(pairedSeedSet, index)` 恒得同一值；结果落在 [1, RANDOM_MODULUS-1]，
 * 排除 0（0 是 LCG 的吸收态：`nextRandom(0) === 0`，会让整局失去随机性）。
 */
export function deriveRolloutSeed(pairedSeedSet: string, index: number): number {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`deriveRolloutSeed: index must be a non-negative integer, got ${String(index)}`)
  }
  const mixed = fnv1a32(`${pairedSeedSet}#${index}`)
  // 再掺一次 index，避免不同 seed set 在同一下标上撞车
  const mixed2 = (Math.imul(mixed ^ (index + 0x9e3779b9), 0x85ebca6b) >>> 0)
  return (mixed2 % (RANDOM_MODULUS - 1)) + 1
}

/** 派生一整组配对种子（长度 = count）。 */
export function deriveSeedSet(pairedSeedSet: string, count: number): number[] {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`deriveSeedSet: count must be a non-negative integer, got ${String(count)}`)
  }
  const out: number[] = []
  for (let i = 0; i < count; i++) {
    out.push(deriveRolloutSeed(pairedSeedSet, i))
  }
  return out
}

// ─────────────────────────────────────────────────────────────────────────────
// 种子注入
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 把 `state.iterators.random` 改写为 `seed`，返回**浅拷贝**的新局面。
 *
 * - 只动 `iterators.random`（引擎唯一随机源）；`iterators.id` 是 id 计数器，
 *   续打需要沿用日志里的值，**绝不改动**；
 * - 其余字段（players / extensions / data / config …）按引用共享，
 *   不做深拷贝也不做 Immer produce（避免 brand 与冻结语义的额外风险）；
 * - 顶层展开保留 `StateSymbol`（自有可枚举 symbol 属性随展开复制），
 *   `new Game(...)` 接受改造后的局面。
 */
export function injectRandomSeed(state: GameState, seed: number): GameState {
  if (!Number.isInteger(seed) || seed <= 0 || seed >= RANDOM_MODULUS) {
    throw new Error(
      `injectRandomSeed: seed must be an integer in [1, ${RANDOM_MODULUS - 1}], got ${String(seed)}`,
    )
  }
  const next: GameState = {
    ...state,
    iterators: {
      ...state.iterators,
      random: seed,
    },
  }
  // 展开保留 symbol brand；此处显式赋值以防未来 TS/编译目标改变行为。
  ;(next as { [StateSymbol]: "game" })[StateSymbol] = "game"
  return next
}

// ─────────────────────────────────────────────────────────────────────────────
// 续打
// ─────────────────────────────────────────────────────────────────────────────

export interface RunPairedContinuationOptions {
  /** 单局超时兜底（ms）；超时按平局（null）记。 */
  timeoutMs?: number
  /** 传给 PolicyPlayerIO 的 GameData；缺省 `getData(CURRENT_VERSION)`。 */
  data?: GameData
}

/**
 * 从 `state` 出发、注入 `seed` 后打满一局，返回 winner（`null` = 平局/超时/异常）。
 *
 * 「配对」的含义：同一 `seed` 在**不同局面**上启动同一段随机数流，
 * 使得不同局面之间的续打结果共享随机性（方差控制），
 * 而不是各局面各自抽随机种子。
 */
export async function runPairedContinuation(
  state: GameState,
  seed: number,
  policyA: PolicyLike,
  policyB: PolicyLike,
  options: RunPairedContinuationOptions = {},
): Promise<0 | 1 | null> {
  const data = options.data ?? getData(CURRENT_VERSION)
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const seeded = injectRandomSeed(state, seed)
  const game = new Game(seeded)
  const ioA = new PolicyPlayerIO({
    side: 0,
    policy: policyA,
    searchOptions: { enabled: false },
  })
  const ioB = new PolicyPlayerIO({
    side: 1,
    policy: policyB,
    searchOptions: { enabled: false },
  })
  ioA.attachGameContext({ data, stateProvider: () => game.state })
  ioB.attachGameContext({ data, stateProvider: () => game.state })
  game.players[0].io = ioA
  game.players[1].io = ioB

  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs)
  })
  try {
    const winner = await Promise.race([game.start(), timeoutPromise])
    return winner as 0 | 1 | null
  } catch {
    return null
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// bootstrap
// ─────────────────────────────────────────────────────────────────────────────

/** mulberry32 —— 小而快的确定性 PRNG（bootstrap 重抽样用）。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 把 rollout 逐批切分（batch 大小 = seedBatchSize）。 */
export function chunkIntoBatches<T>(items: readonly T[], batchSize: number): T[][] {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`chunkIntoBatches: batchSize must be a positive integer, got ${String(batchSize)}`)
  }
  const batches: T[][] = []
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push(items.slice(i, i + batchSize))
  }
  return batches
}

/** 升序数组上的线性插值分位数（输入必须已排序）。 */
export function quantileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    throw new Error("quantileSorted: empty array")
  }
  if (sorted.length === 1) {
    return sorted[0]!
  }
  const clamped = Math.min(1, Math.max(0, p))
  const pos = clamped * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) {
    return sorted[lo]!
  }
  const frac = pos - lo
  return sorted[lo]! * (1 - frac) + sorted[hi]! * frac
}

export interface BootstrapOptions {
  /** 重抽样次数（默认 1000）。 */
  iterations?: number
  /** 显著性水平（默认 0.05 ⇒ 95% CI）。 */
  alpha?: number
  /** 确定性 PRNG 种子（默认由 seedKey 派生）。 */
  seed?: number
  /** 用于派生默认 PRNG 种子的字符串键（= paired_seed_set）。 */
  seedKey?: string
}

/**
 * seed-batch 百分位 bootstrap CI。
 *
 * 输入 = 逐 **batch** 的胜率（不是逐局），重抽样单位即 batch。
 * 输出 = `[lower, upper]`（默认 95%）。
 */
export function bootstrapCi(
  batchWinRates: readonly number[],
  options: BootstrapOptions = {},
): [number, number] {
  const arr = [...batchWinRates]
  if (arr.length === 0) {
    return [0, 0]
  }
  const iterations = options.iterations ?? DEFAULT_BOOTSTRAP_ITERATIONS
  const alpha = options.alpha ?? 0.05
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`bootstrapCi: iterations must be a positive integer, got ${String(iterations)}`)
  }
  const seed = options.seed ?? fnv1a32(`bootstrap:${options.seedKey ?? ""}`)
  const rand = mulberry32(seed)
  const n = arr.length
  const means = new Array<number>(iterations)
  for (let it = 0; it < iterations; it++) {
    let sum = 0
    for (let k = 0; k < n; k++) {
      sum += arr[Math.floor(rand() * n)]!
    }
    means[it] = sum / n
  }
  means.sort((a, b) => a - b)
  return [
    quantileSorted(means, alpha / 2),
    quantileSorted(means, 1 - alpha / 2),
  ]
}

/** bootstrapCi 的 95% 便捷封装。 */
export function bootstrapCi95(
  batchWinRates: readonly number[],
  options: Omit<BootstrapOptions, "alpha"> = {},
): [number, number] {
  return bootstrapCi(batchWinRates, { ...options, alpha: 0.05 })
}

/**
 * 单局结局 → [0,1] 得分（从 `perspective` 视角）。
 * 平局（winner === null）记 0.5 —— 也是超时/异常的兜底口径。
 */
export function outcomeScore(winner: 0 | 1 | null, perspective: 0 | 1): number {
  if (winner === null) {
    return 0.5
  }
  return winner === perspective ? 1 : 0
}

// ─────────────────────────────────────────────────────────────────────────────
// Φ 估计
// ─────────────────────────────────────────────────────────────────────────────

export interface RolloutResult {
  index: number
  seed: number
  winner: 0 | 1 | null
  /** 从 perspective 视角的 [0,1] 得分。 */
  score: number
  elapsedMs: number
}

export interface EstimatePotentialOptions {
  /** 估值视角；win_rate 为该 side 的胜率（默认 0）。 */
  perspective?: 0 | 1
  /** 固定参照策略实例（双方同策略）。给定时两侧共用同一对象。 */
  refPolicy?: PolicyLike
  /** 参照策略工厂（每局新建，避免跨局可变状态互染）；缺省 = `new BaselinePolicy()`。 */
  createRefPolicy?: () => PolicyLike
  /** 契约 `ref_policy` 标识（默认 "baseline-policy"）。 */
  refPolicyId?: string
  /** 契约 `state_ref`（默认 "unknown#0"）。 */
  stateRef?: string
  /** rollout 总数 K（默认 32）。 */
  rollouts?: number
  /** 配对种子集标识（默认 "default"）。 */
  pairedSeedSet?: string
  /** 单局超时兜底（ms，默认 60000）。 */
  timeoutMs?: number
  /** bootstrap 的 seed batch 大小（默认 8）。 */
  batchSize?: number
  /** bootstrap 重抽样次数（默认 1000）。 */
  bootstrapIterations?: number
  /** GameData（缺省 `getData(CURRENT_VERSION)`）。 */
  data?: GameData
  /**
   * 单局执行器（测试注入点）：`(state, seed, policyA, policyB) => winner`。
   * 缺省 = `runPairedContinuation`。
   */
  rolloutRunner?: (
    state: GameState,
    seed: number,
    policyA: PolicyLike,
    policyB: PolicyLike,
  ) => Promise<0 | 1 | null>
  /** 逐局回调（进度观测）。 */
  onRollout?: (result: RolloutResult) => void
  /**
   * **增量续估**：已经算出的逐种子得分（按 index 升序，长度 L ≤ rollouts）。
   *
   * 序贯抽样（W1.2）与 branch-Q 的逐点加深（W1.1）都靠它避免重跑已有 rollout：
   * 传 `priorScores` 后只补跑 index ∈ [L, rollouts) 的种子。
   *
   * 调用方责任：`priorScores` 必须来自**同一 state / perspective / pairedSeedSet /
   * 策略配置**的先前估计，否则配对语义被破坏（不做运行期校验）。
   */
  priorScores?: readonly number[]
}

/** 逐种子明细估计结果（增量续估 + 配对差分的输入；不进 `PotentialEstimateV1` 契约） */
export interface DetailedPotentialEstimate {
  /** 严格符合 `PotentialEstimateV1`（不加额外键） */
  estimate: PotentialEstimateV1
  /** 逐种子得分（`scores[i]` 对应 `deriveRolloutSeed(pairedSeedSet, i)`，长度 = `estimate.rollouts`） */
  scores: number[]
  /** 逐 rollout 的 winner；**只含本次新跑的段**（下标 ≥ `priorScores.length`） */
  winners: Array<0 | 1 | null>
}

/**
 * 估计 Φ(s)：参照策略从 `state` 出发打满 K 局、从 `perspective` 视角的经验胜率，
 * 带同种子配对与 seed-batch bootstrap 95% CI。
 *
 * 返回严格符合 `PotentialEstimateV1`（不加额外键）。
 */
export async function estimatePotential(
  state: GameState,
  opts: EstimatePotentialOptions = {},
): Promise<PotentialEstimateV1> {
  return (await estimatePotentialDetailed(state, opts)).estimate
}

/**
 * 同 `estimatePotential`，但**另附逐种子得分/胜负**。
 *
 * 用途：W1.3 的配对差分 bootstrap（同种子差分消除公共方差）需要两侧的逐种子序列；
 * W1.2 / W1.1 的序贯加深需要把已算结果经 `priorScores` 回灌以避免重跑。
 *
 * `estimate` 部分与 `estimatePotential` 逐字段一致（同一实现）。
 */
export async function estimatePotentialDetailed(
  state: GameState,
  opts: EstimatePotentialOptions = {},
): Promise<DetailedPotentialEstimate> {
  const perspective = opts.perspective ?? 0
  const rollouts = opts.rollouts ?? DEFAULT_ROLLOUTS
  const pairedSeedSet = opts.pairedSeedSet ?? DEFAULT_PAIRED_SEED_SET
  const refPolicyId = opts.refPolicyId ?? DEFAULT_REF_POLICY_ID
  const batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE
  const bootstrapIterations = opts.bootstrapIterations ?? DEFAULT_BOOTSTRAP_ITERATIONS
  if (!Number.isInteger(rollouts) || rollouts <= 0) {
    throw new Error(`estimatePotential: rollouts must be a positive integer, got ${String(rollouts)}`)
  }

  const seeds = deriveSeedSet(pairedSeedSet, rollouts)
  const prior = opts.priorScores ?? []
  if (prior.length > rollouts) {
    throw new Error(
      `estimatePotential: priorScores length ${prior.length} exceeds rollouts ${rollouts}`,
    )
  }
  const createSidePolicies = (): [PolicyLike, PolicyLike] => {
    if (opts.refPolicy) {
      return [opts.refPolicy, opts.refPolicy]
    }
    const factory = opts.createRefPolicy ?? (() => new BaselinePolicy())
    return [factory(), factory()]
  }

  const runner =
    opts.rolloutRunner ??
    ((s, seed, a, b) =>
      runPairedContinuation(s, seed, a, b, {
        timeoutMs: opts.timeoutMs,
        data: opts.data,
      }))

  const scores: number[] = [...prior]
  const winners: Array<0 | 1 | null> = []
  let wins = 0
  let losses = 0
  let draws = 0
  // prior 只携带得分；胜负计数从得分口径还原（1 = 胜、0 = 负、0.5 = 平）
  for (const s of prior) {
    if (s === 1) wins++
    else if (s === 0) losses++
    else draws++
  }
  for (let i = prior.length; i < rollouts; i++) {
    const seed = seeds[i]!
    const [policyA, policyB] = createSidePolicies()
    const started = Date.now()
    const winner = await runner(state, seed, policyA, policyB)
    const score = outcomeScore(winner, perspective)
    if (winner === null) {
      draws++
    } else if (winner === perspective) {
      wins++
    } else {
      losses++
    }
    scores.push(score)
    winners.push(winner)
    opts.onRollout?.({
      index: i,
      seed,
      winner,
      score,
      elapsedMs: Date.now() - started,
    })
  }

  const batchWinRates = chunkIntoBatches(scores, batchSize).map(
    (batch) => batch.reduce((a, b) => a + b, 0) / batch.length,
  )
  const winRate = scores.reduce((a, b) => a + b, 0) / scores.length
  const ci95 = bootstrapCi95(batchWinRates, {
    iterations: bootstrapIterations,
    seedKey: `${pairedSeedSet}:${refPolicyId}:${perspective}:${rollouts}`,
  })

  return {
    estimate: {
      schema_version: "potential.v1",
      state_ref: opts.stateRef ?? "unknown#0",
      perspective,
      ref_policy: refPolicyId,
      rollouts,
      paired_seed_set: pairedSeedSet,
      win_rate: winRate,
      ci95,
      wins,
      losses,
      draws,
    },
    scores,
    winners,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 序贯抽样（自适应 K，W1.2）
// ─────────────────────────────────────────────────────────────────────────────

/** 自适应 K 默认起点（spec §6.1 的第一版 K=64 太贵，提前收敛点用 16 足够）。 */
export const DEFAULT_ADAPTIVE_MIN_ROLLOUTS = 16

/** 自适应 K 默认上限。 */
export const DEFAULT_ADAPTIVE_MAX_ROLLOUTS = 128

/** 自适应 K 默认 CI 半宽阈值 τ（5pp 胜率）。 */
export const DEFAULT_ADAPTIVE_TAU = 0.05

export interface AdaptivePotentialOptions extends EstimatePotentialOptions {
  /** 起点 K（默认 16）；也是自适应的最小可选值。 */
  minRollouts?: number
  /** 上限 K（默认 128）。 */
  maxRollouts?: number
  /** CI 半宽阈值 τ（默认 0.05 = 5pp）：半宽 ≤ τ 即停。 */
  tau?: number
}

export interface AdaptiveStage {
  /** 该阶段的总 rollout 数（含 prior） */
  rollouts: number
  /** 该阶段的 CI 半宽：`(ci95[1] − ci95[0]) / 2` */
  ci_half_width: number
  /** 该阶段的点估计 */
  win_rate: number
  /** 该阶段新增的 rollout 数（0 = 仅复用 prior） */
  newly_run: number
  /** 该阶段是否满足 τ 而停止 */
  stopped: boolean
}

export interface AdaptivePotentialEstimate {
  /** 严格符合 `PotentialEstimateV1`（`rollouts` = 实际使用的 K） */
  estimate: PotentialEstimateV1
  /** 逐阶段读数（审计用：预算花在哪、为什么停） */
  stages: AdaptiveStage[]
  /** 停止原因：tau-met = 半宽 ≤ τ；max-rollouts = 打满上限 */
  stop_reason: "tau-met" | "max-rollouts"
  /** 逐种子得分（同 `estimatePotentialDetailed`，供配对差分复用） */
  scores: number[]
}

/**
 * 序贯抽样估计 Φ(s)（W1.2）：K 从 `minRollouts`（默认 16）起步，
 * 若 CI 半宽 > τ（默认 5pp）则 K 加倍（16 → 32 → 64 → 128），直到达标或打满 `maxRollouts`。
 *
 * 设计要点：
 * - **只补跑增量**：每阶段用 `priorScores` 回灌上一阶段的逐种子得分，总 rollout 数线性；
 * - **配对不受影响**：种子由 `deriveRolloutSeed(pairedSeedSet, i)` 下标决定，
 *   因此「K=16 的读数」与「K=128 的前 16 个种子」逐值相同 —— 与固定 K 的估计**可比较**；
 * - **提前收敛点省预算**：CI 半宽在 K=16 即 ≤ τ 的点（多数中后盘点）只花 16 局。
 *
 * 注意：返回的 `estimate.ci95` 是**该 K 下**的 CI（不是 K=16 的短 CI），
 * 因此同一个局面的不同 K 读数不能混用（`stages` 保留了全过程）。
 */
export async function estimatePotentialAdaptive(
  state: GameState,
  opts: AdaptivePotentialOptions = {},
): Promise<AdaptivePotentialEstimate> {
  const minRollouts = opts.minRollouts ?? DEFAULT_ADAPTIVE_MIN_ROLLOUTS
  const maxRollouts = opts.maxRollouts ?? DEFAULT_ADAPTIVE_MAX_ROLLOUTS
  const tau = opts.tau ?? DEFAULT_ADAPTIVE_TAU
  if (!Number.isInteger(minRollouts) || minRollouts <= 0) {
    throw new Error(`estimatePotentialAdaptive: minRollouts must be a positive integer, got ${String(minRollouts)}`)
  }
  if (!Number.isInteger(maxRollouts) || maxRollouts < minRollouts) {
    throw new Error(
      `estimatePotentialAdaptive: maxRollouts (${String(maxRollouts)}) must be ≥ minRollouts (${String(minRollouts)})`,
    )
  }
  if (!(tau >= 0)) {
    throw new Error(`estimatePotentialAdaptive: tau must be ≥ 0, got ${String(tau)}`)
  }

  // K 阶梯：min, 2·min, 4·min… ≤ max；若 max 不是 2 的幂次，最后一档补 max 本身
  const schedule: number[] = []
  for (let k = minRollouts; k <= maxRollouts; k *= 2) {
    schedule.push(k)
  }
  if (schedule[schedule.length - 1] !== maxRollouts) {
    schedule.push(maxRollouts)
  }

  const stages: AdaptiveStage[] = []
  let priorScores: number[] | undefined = undefined
  let last: DetailedPotentialEstimate | null = null
  let stopReason: AdaptivePotentialEstimate["stop_reason"] = "max-rollouts"
  for (const k of schedule) {
    const newlyRun = k - (priorScores?.length ?? 0)
    const detailed = await estimatePotentialDetailed(state, {
      ...opts,
      rollouts: k,
      priorScores,
    })
    priorScores = detailed.scores
    last = detailed
    const half = (detailed.estimate.ci95[1] - detailed.estimate.ci95[0]) / 2
    const stopped = half <= tau
    stages.push({
      rollouts: k,
      ci_half_width: half,
      win_rate: detailed.estimate.win_rate,
      newly_run: newlyRun,
      stopped,
    })
    if (stopped) {
      stopReason = "tau-met"
      break
    }
  }

  const estimate = last!.estimate
  return { estimate, stages, stop_reason: stopReason, scores: last!.scores }
}

/**
 * 辅助：把逐局结果压成 batch 胜率表（CLI / 诊断用，不进契约）。
 */
export function batchWinRatesOf(scores: readonly number[], batchSize: number = DEFAULT_BATCH_SIZE): number[] {
  return chunkIntoBatches(scores, batchSize).map(
    (batch) => batch.reduce((a, b) => a + b, 0) / batch.length,
  )
}
