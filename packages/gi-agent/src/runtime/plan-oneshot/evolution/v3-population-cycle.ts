// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-population-cycle — `V3-Me` 的**运转层**（真实生产编排；`wx` 产物归本模块）。
 *
 * 设计依据：`docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * §「小种群参数与双层作用域」/§「演化算子与不可变共享历史」。
 *
 * ## 职责切分（**不留 placeholder**）
 *
 * - **排名与父代池**：`v3-population-selection.ts` 的 `rankV3Population` /
 *   `selectV3PopulationParents`（含 Top-2 + 异构保护槽的真实判据与 `heterogeneity` 理由）。
 *   机制摘要一律由**已装载的真实 plan** 经其 `mechanismSummaryOf` 提取——
 *   **不允许拿算子名/自造标签当机制**。
 * - **共享历史**：`v3-population-history.ts` 的 `emptyV3History` / `appendV3History` /
 *   `historyForModel` / `championOf`（只追加、事件化、模型侧裁剪）。
 * - **本模块**：阶段节律、预算分配、父子目录与 `wx` 产物、端口调用顺序、缓存与增量、
 *   `rate` / `refreshSingles` 的时机。
 *
 * ## 阶段节律：一代 = 单一阶段
 *
 * `neRounds=2` / `meRounds=1` 是**跨代模式**：`g1 NE → g2 NE → g3 ME → g4 NE → …`。
 * 每个 NE 代产出 `npop` 个子代；每个 ME 代产出 **≤2** 个（先 `metaInsight` 再 `metaInject`）。
 *
 * ## 预算口径（写死在调度里，不交给端口）
 *
 * - `Q=16` / `C=32`（可配到 48）是**每候选对训练 roster 的实际总场（含两座）**，**不乘对手数**；
 * - **`C` 是终计数，只补增量**（`incrementPlanOf`），且 `evaluate({stage:"confirm"})` 显式带
 *   `previousQuick`；
 * - **公共参照另算**：`evaluatePublic` 每对手 `crn.gamesPerOpponentPerRound` 场，只在 confirm
 *   阶段为 champion 与挑战者各跑一次（缓存）；公参对局进 `publicGames`，**不向模型公开**；
 * - **`V` 按 `per × (训练 + 公共)`** 与单线同 roster；`rate` 返回 `void`，阶段完成后才调用。
 *
 * ## 独立上下文
 *
 * 每代只用本代 `E_g`；`H` 没有端口，本模块从不调用 `finalAnalysisSeedsOf`。
 * 历史只记 `pool:"evidence"` 的读数（评级池读数类型上就进不了历史）。
 *
 * ## 失败分类：可恢复的记 ERR 继续，其余 fail closed
 *
 * 判据在 `v3-population-errors.ts`（本模块只调用，不重判）。落到调度上有三条硬规矩：
 *
 * 1. **候选/算子产出失败**（`authorGeneral` / `crossover` / `mutate` / `metaInsight` /
 *    `metaInject` 抛出的**可信内容级**失败：actor 的 `candidate-rejected`、operator 的
 *    `invalid-json` / `static-check-failed`）⇒ 记 ERR，按
 *    `V3_POP_G0_ATTEMPTS_PER_SLOT` / `V3_POP_CHILD_ATTEMPTS_PER_SLOT` 的**固定次数**重试；
 *    耗尽后记一条 `<stage>-exhausted` 并跳过这一位，本代继续。
 *    **非零退出的 `command-failed` 不在此列**：429 / 额度 / ECONNRESET / loader 故障与
 *    内容拒绝在进程边界上不可区分，一律 fatal（判据见 `v3-population-errors.ts`）。
 * 2. **g0 有界收尾**：`n0` 个起草位里失败的位不补人——**不足**（0 < 有效 < n0）记
 *    `g0-shortfall` 后按实际种群继续；**全灭**（0 个有效）`V3PopEmptyPopulationError`
 *    fail closed（不写 checkpoint、不评级）。
 * 3. **付费/证据阶段失败绝不降级**（`evaluate` / `evaluatePublic` / `rate` /
 *    `refreshSingles`）⇒ **不重试、不容忍、不产出读数**：失败即原样上抛。
 *    引擎批次失败可能已经计费并留下部分产物，把"少跑几场"当读数就是拿付费失败
 *    洗成证据；预算/授权/基础设施错误更是必须停。
 *
 * **不提前终止**：`checkpoint-g0..g<rounds>` 必须齐全（`v3-postfreeze` 的硬约束），
 * 因此"后续代没有新的可保留父代"只记 `no-new-parents` 并沿用上一代父代池，代数由
 * `config.rounds` 硬上界，不引入任何无界循环。
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { seedPairOf, type GateSeedPairReading } from "../plan-gate.js"
import { ratingSeedsOf, reflectEvidenceSeedsOf, type SeedPoolV1, type SeedPoolsV1 } from "../seed-pools.js"
import { populationExpressionIssues } from "./v4-population-gate.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import { v3ConfigRunIdentityOf, v3StagesOf, v3PopulationStageOf, V3_ME_MAX_CHILDREN, type V3ConfigV1, type V3OpponentV1, type V3PopulationV1 } from "./v3-config.js"
import { judgeV3Gate, judgeV3IsolatedRouteGate, type V3GatePoolInput, type V3GateResult } from "./v3-gate.js"
import {
  emptyV3History,
  appendV3History,
  historyForModel,
  validateV3History,
  type V3HistoryEvaluation,
  type V3HistoryEventRecord,
  type V3HistoryV1,
} from "./v3-population-history.js"
import {
  classifyV3PopError,
  redactV3ErrDetail,
  V3PopEmptyPopulationError,
  V3PopRecoverableError,
  type V3PopErrorClassification,
} from "./v3-population-errors.js"
import { persistV3OperatorFailureTranscript } from "./v3-population-operators.js"
import {
  mechanismSummaryOf,
  rankV3Population,
  selectV3PopulationParents,
  type V3MechanismSummary,
  type V3PopGame,
  type V3RankedCandidate,
  type V3SelectionResult,
} from "./v3-population-selection.js"

export type { V3PopGame }

/**
 * 共享历史条目 = 真实历史事件记录（`v3-population-history.ts` 的只追加事件）。
 *
 * 别名存在只为让并行模块（`v3-population-operator-ports.ts` 等）有一个稳定的导入名；
 * 语义就是"一条已入账/待入账的历史事件"，不是另一套结构。
 */
export type V3PopHistoryEntry = V3HistoryEventRecord

// ══════════════════════════════════════════════════════════════════════
// 有界尝试（**固定常数**；不随代数、失败次数或种群规模增长）
// ══════════════════════════════════════════════════════════════════════

/**
 * g0 每个起草位的尝试上限（含首次）。
 *
 * 为什么是常数而不是"重试到成功"：起草是付费模型调用，无界重试会把"这个模型写不出
 * 合格计划"变成无限花钱；固定两次既给了瞬时失败（JSON 截断、装载抖动）一次机会，
 * 又保证最坏情况下的调用次数可复算。
 *
 * 重试用**独立尝试目录**（`candidate-<i>` → `candidate-<i>-retry<n>`）：actor 端口对
 * "试验区已有旧产物"是 `stale-output` fail closed，复用同一目录会让第二次尝试必败；
 * 独立目录同时保证失败尝试的半成品永远不会被当成候选（没有任何 checkpoint / 历史
 * 事件引用它们）。
 */
export const V3_POP_G0_ATTEMPTS_PER_SLOT = 2

/**
 * NE/ME 每个子代位的尝试上限（含首次）。语义同上：只有**内容级**失败才重试，
 * 每次尝试用独立目录（`ne-<i>/<op>` → `ne-<i>/<op>-retry<n>`、`me/insight` → `me/insight-retry<n>`），
 * 耗尽即记 ERR 并跳过这一位——**该代照常走完、checkpoint 照常落盘**（checkpoint g0..g<rounds>
 * 必须齐全，这是 `v3-postfreeze` 的硬约束，不能因为几位子代失败就提前终止）。
 */
export const V3_POP_CHILD_ATTEMPTS_PER_SLOT = 2

// ══════════════════════════════════════════════════════════════════════
// 共享 types
// ══════════════════════════════════════════════════════════════════════

/** 一个候选（General 树）：身份 + 产物目录 + **真实已装载计划** */
export interface V3PopArtifact {
  /** 可执行内容指纹（剔除 author / createdAt / planId 等元数据） */
  behaviorId: string
  /** 本候选的独立 fresh 目录 */
  dir: string
  /** 可发布产物标识（单树 = planId；分层 = portfolio id） */
  portfolio: string
  /**
   * **真实已装载计划**（必需）。机制摘要由 `mechanismSummaryOf(plan)` 机械提取，
   * 因此"算子名/自造标签当机制"在类型层面就写不进来。
   */
  plan: GamePlanV1
  /** 公开设计摘要（报告/人读；可选） */
  summary?: string
  /** 公共 TH（200–300 计量词；给了才进共享历史，非法则记 ERR） */
  thoughtSummary?: string
  /**
   * 血缘摘要（**进共享历史的 lineage 事件**，不只是产物字段）：
   * - `mutationSummary`：单亲变异 2–4 句（改了什么、为什么）；
   * - `crossoverSummary`：双亲杂交 2–4 句；
   * - `contributions`：双亲各自贡献的模块短标签（人读）。
   * 不含目录、不含原始模型输出；校验在 `validateV3HistoryEvent` 的 lineage 分支。
   */
  mutationSummary?: string
  crossoverSummary?: string
  contributions?: readonly { parentBehaviorId: string; modules: readonly string[] }[]
  /** 额外增强字段（进产物不进判据） */
  enhancements?: Readonly<Record<string, unknown>>
}

/** 自主中间指标读数（不参与采纳判决；进报告与共享历史） */
export type V3PopMetrics = Readonly<Record<string, number | string | null>>

/** 一次评测的读数 */
export interface V3PopResult {
  behaviorId: string
  stage: "quick" | "confirm"
  opponentIds: readonly string[]
  /** 训练对局 */
  games: readonly V3PopGame[]
  /** 训练落盘目录（模型可见的唯一证据来源） */
  trainingDirs: readonly string[]
  /** 自主中间指标（不参与判决） */
  metrics: V3PopMetrics
  /** 公共参照对局：**不向模型公开** */
  publicGames?: readonly V3PopGame[]
  /** 可选：领域无关行为路线签名（仅 `includeMechanismTelemetry: true` 时由游戏端口填充） */
  routeSignature?: string
  /** 可选：单行紧凑机制摘要（仅 `includeMechanismTelemetry: true` 时由游戏端口填充） */
  mechanismSummary?: string
}

/** 训练评测的显式计划项（每个 seed 两座 ⇒ 2 场） */
export interface V3PopGameRequest {
  opponentId: string
  seeds: readonly number[]
}

export interface V3PopUsage {
  games: number
  calls: number
  tokens: number
}

/** ME 第一步的诊断产物（只诊断，不写树） */
export interface V3PopInsight {
  convergence: "premature" | "steady" | "oscillating" | "stalled"
  insight: string
}

// ══════════════════════════════════════════════════════════════════════
// 端口
// ══════════════════════════════════════════════════════════════════════

export interface V3PopPorts {
  /** 冷启动：每个 index 都必须产出（N0 全量进引擎） */
  authorGeneral(input: {
    generation: number
    index: number
    previousMechanisms: readonly string[]
    stratifiedDiversity?: boolean
    previousOpeners?: readonly number[]
    outDir: string
  }): Promise<V3PopArtifact>

  /** NE 杂交：训练 dirs **按父代分两组** */
  crossover(input: {
    generation: number
    neRound: number
    parents: readonly [V3PopArtifact, V3PopArtifact]
    parentTrainingDirs: readonly [readonly string[], readonly string[]]
    outDir: string
  }): Promise<V3PopArtifact>

  /** NE 变异：产出独立副本，不覆写 parent */
  mutate(input: {
    generation: number
    neRound: number
    parent: V3PopArtifact
    trainingDirs: readonly string[]
    outDir: string
  }): Promise<V3PopArtifact>

  /**
   * ME 第一步：只读共享历史（**已按 `historyForModel` 裁成模型可读段**，并附原始
   * `V3HistoryV1` 供算子自行取用），输出结构化诊断，不写树。
   */
  metaInsight(input: {
    generation: number
    history: V3HistoryV1
    /** 模型可读段（当代明细 + 旧代公开压缩） */
    modelSection: string
    /** 被排除的内容与原因（审计；不得进提示词） */
    withheld: readonly string[]
    outDir: string
  }): Promise<V3PopInsight>

  /** ME 第二步：诊断 + 己方卡面 + `h*`；**不接收 trainingDirs** */
  metaInject(input: {
    generation: number
    insight: V3PopInsight
    ownFaces: readonly string[]
    best: V3PopArtifact | null
    count: number
    outDir: string
  }): Promise<readonly V3PopArtifact[]>

  /** 训练评测：`confirm` 只给增量并带 `previousQuick` */
  evaluate(input: {
    generation: number
    artifact: V3PopArtifact
    pool: SeedPoolV1
    stage: "quick" | "confirm"
    previousQuick?: V3PopResult
    plan: readonly V3PopGameRequest[]
    trainingGamesTotal: number
    outDir: string
  }): Promise<V3PopResult>

  /**
   * 周期末发布版的同种子验证（可选）。`artifact` 是含 Singles 的组合包，`champion`
   * 是纯 General；`plan` 与当代 C 终计数使用同一批 raw seed / 座位。
   *
   * 旧夹具不提供本端口、且刷新结果也不带自描述 `path + hash` 时，cycle 保留旧的
   * 直接发布行为并记审计事件。生产 actor 返回自描述发布产物，因此缺省会复用下面
   * 的 `evaluate` 跑完整 C 计划，不需要生产 runtime 另接一套对局实现。
   */
  evaluatePublished?(input: {
    generation: number
    artifact: V3PopArtifact
    champion: V3PopArtifact
    pool: SeedPoolV1
    plan: readonly V3PopGameRequest[]
    trainingGamesTotal: number
    outDir: string
  }): Promise<V3PopResult>

  /** 公共参照（单独执行、成本另算；只在 confirm 阶段） */
  evaluatePublic(input: {
    generation: number
    artifact: V3PopArtifact
    opponents: readonly V3OpponentV1[]
    pool: SeedPoolV1
    gamesPerOpponent: number
    outDir: string
  }): Promise<V3PopResult>

  /** 评级（`per × (训练 + 公共)`）；返回 void，模型侧读不到 */
  rate(input: {
    generation: number
    artifact: V3PopArtifact
    opponents: readonly V3OpponentV1[]
    pool: SeedPoolV1
    gamesPerOpponent: number
    /** 周期末/末代：评的**真实发布版**（含 Singles），不是纯 General */
    published?: { portfolio: string; path?: string; hash?: string }
    outDir: string
  }): Promise<void>

  /** single 层刷新：只在阶段周期末 / 最后一代，合并一次 */
  refreshSingles(input: { generation: number; general: V3PopArtifact; outDir: string }): Promise<{
    portfolio: string
    behaviorId: string
    /** 发布版产物路径/指纹（周期末要评这个真实发布版，并留给 H 读取） */
    path?: string
    hash?: string
  }>

  usage(): Promise<V3PopUsage>
}

// ══════════════════════════════════════════════════════════════════════
// 纯判据 A：算子概率与确定性 PRNG
// ══════════════════════════════════════════════════════════════════════

/** NE 代内第 `index` 个孩子的杂交概率：`pcStart` 线性降到 `pcEnd` */
export function pcAtOf(population: V3PopulationV1, index: number, totalNeRounds: number): number {
  if (totalNeRounds <= 1) return population.pcStart
  const clamped = Math.min(Math.max(index, 0), totalNeRounds - 1)
  return population.pcStart + (population.pcEnd - population.pcStart) * (clamped / (totalNeRounds - 1))
}

/** 按 `pc` 抽算子：`rand < pc` ⇒ 杂交 */
export function pickOperatorOf(pc: number, rand: number): "crossover" | "mutate" {
  return rand < pc ? "crossover" : "mutate"
}

/** 确定性 PRNG（mulberry32） */
export function mulberry32Of(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ══════════════════════════════════════════════════════════════════════
// 纯判据 B：记分（与 selection 模块同口径）
// ══════════════════════════════════════════════════════════════════════

function gameScoreOf(game: V3PopGame): number {
  if (game.winner === null) return 0.5
  return game.winner === game.planSide ? 1 : 0
}

/** 逐对手的 0.5 记分制胜率 */
export function perOpponentScoreRatesOf(result: V3PopResult): Record<string, number> {
  const tally = new Map<string, { score: number; games: number }>()
  for (const game of result.games) {
    const entry = tally.get(game.opponentId) ?? { score: 0, games: 0 }
    entry.score += gameScoreOf(game)
    entry.games += 1
    tally.set(game.opponentId, entry)
  }
  const out: Record<string, number> = {}
  for (const [opponentId, { score, games }] of [...tally.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[opponentId] = games === 0 ? 0 : score / games
  }
  return out
}

/** 候选总分 = 逐对手胜率均值 */
export function scoreRateOf(result: V3PopResult): number {
  const values = Object.values(perOpponentScoreRatesOf(result))
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length
}

/**
 * 早期指标投影（selection 的第 3 排序键；也用于历史记录）。
 *
 * 规则（逐条对应冻结指标表的纪律）：
 * - 只认 `<id>.mean`，且同 id 的 `<id>.measured` 必须 **> 0**（没有实测的均值不是表现）；
 * - `direction: "lower"` 取负，统一成"越大越好"；
 * - **其它键一律排除**：auc、测量率、场次/覆盖/计数都不算表现；
 * - 极性表里没有的 id 排除（fail closed，不猜方向）。
 *
 * 返回空对象 ⇒ selection 明示回退终局得分排序（不会拿样本数或覆盖率当强度）。
 */
function earlyMetricsOf(
  result: V3PopResult,
  polarity: Readonly<Record<string, "higher" | "lower">> = {},
): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(result.metrics)) {
    if (!key.endsWith(".mean")) continue
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    const id = key.slice(0, -".mean".length)
    const direction = polarity[id]
    if (direction === undefined) continue
    const measured = result.metrics[`${id}.measured`]
    if (typeof measured !== "number" || !(measured > 0)) continue
    out[`${id}.mean`] = direction === "lower" ? -value : value
  }
  return out
}

/**
 * 共享历史用的**确切训练 F**（与 selection 的排序投影分开）。
 *
 * 与 `earlyMetricsOf` 的差别，逐条：
 * - **不做极性转换**：历史要的是原始读数（`lower` 不取负），否则事后无法复核真实数值；
 * - **不要求极性表**：没被选进早期指标的指标也照样记录（历史是事实，不是排序键）；
 * - 只收 `<id>.mean` 与它的支撑键 `.measured` / `.n` / `.coverage`，其它派生键（auc 等）不进；
 * - 均值只在**有样本**时记录（`.measured` / `.n` > 0）；没样本时省略均值，但**保留支撑键**
 *   （例如 `.measured: 0`），等于显式 NA，而不是把 0 当成"表现 0"。
 */
function historyMetricsOf(result: V3PopResult): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(result.metrics)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue
    if (/\.(measured|n|coverage|unavailable|measurableRate)$/.test(key)) {
      out[key] = value
      continue
    }
    if (!key.endsWith(".mean")) continue
    const id = key.slice(0, -".mean".length)
    const measured = result.metrics[`${id}.measured`] ?? result.metrics[`${id}.n`]
    const hasSamples = typeof measured === "number" && measured > 0
    if (hasSamples) out[key] = value
  }
  return out
}

// ══════════════════════════════════════════════════════════════════════
// 纯判据 C：预算分配
// ══════════════════════════════════════════════════════════════════════

/**
 * 把训练总场（含两座）确定性轮转摊到 roster 与 `E_r` 的 raw seed 上。
 * 前缀性质保证"同 totalGames 的分配在所有候选间一致"，且较小分配是较大分配的前缀。
 */
export function gameAllocationOf(input: {
  roster: readonly V3OpponentV1[]
  rawSeeds: readonly number[]
  totalGames: number
}): V3PopGameRequest[] {
  const { roster, rawSeeds, totalGames } = input
  if (roster.length === 0) throw new Error("gameAllocationOf：训练 roster 为空")
  if (rawSeeds.length === 0) throw new Error("gameAllocationOf：E_r 的 rawSeeds 为空")
  if (!Number.isSafeInteger(totalGames) || totalGames < 0) throw new Error(`gameAllocationOf：totalGames 必须是非负整数（实为 ${JSON.stringify(totalGames)}）`)
  if (totalGames % 2 !== 0) throw new Error(`gameAllocationOf：totalGames 必须是偶数（一对 = 同 seed 两座，实为 ${totalGames}）`)
  const pairs = totalGames / 2
  const capacity = rawSeeds.length * roster.length
  if (pairs > capacity) {
    throw new Error(`gameAllocationOf：预算 ${totalGames} 场超出 E_r 可用容量（${rawSeeds.length} seed × ${roster.length} 对手 = ${capacity} 对 = ${capacity * 2} 场）`)
  }
  const byOpponent = new Map<string, number[]>()
  for (const opponent of roster) byOpponent.set(opponent.id, [])
  let assigned = 0
  for (let pairIndex = 0; pairIndex < rawSeeds.length && assigned < pairs; pairIndex++) {
    for (const opponent of roster) {
      if (assigned >= pairs) break
      byOpponent.get(opponent.id)!.push(rawSeeds[pairIndex])
      assigned += 1
    }
  }
  const out: V3PopGameRequest[] = []
  for (const opponent of roster) {
    const seeds = byOpponent.get(opponent.id) ?? []
    if (seeds.length > 0) out.push({ opponentId: opponent.id, seeds })
  }
  return out
}

/** `full` 相对 `done` 的增量（同一分配的前缀关系） */
export function incrementPlanOf(full: readonly V3PopGameRequest[], done: readonly V3PopGameRequest[]): V3PopGameRequest[] {
  const doneByOpponent = new Map<string, Set<number>>()
  for (const request of done) doneByOpponent.set(request.opponentId, new Set(request.seeds))
  const out: V3PopGameRequest[] = []
  for (const request of full) {
    const doneSeeds = doneByOpponent.get(request.opponentId) ?? new Set<number>()
    const seeds = request.seeds.filter((seed) => !doneSeeds.has(seed))
    if (seeds.length > 0) out.push({ opponentId: request.opponentId, seeds })
  }
  return out
}

/** 计划的总训练场数（含两座） */
export function plannedGamesOf(plan: readonly V3PopGameRequest[]): number {
  return plan.reduce((sum, request) => sum + request.seeds.length * 2, 0)
}

/** Quick-screen candidate summary for the extreme-crash filter (Task 5). */
export interface CandidateQuickSummary {
  readonly candidateId: string
  readonly winRate: number
  readonly fallbackRate?: number
  readonly isChampion?: boolean
}

export interface V3QuickCrashFilterResult {
  readonly passedIds: string[]
  readonly culled: Array<{ candidateId: string; reason: string; winRate: number; fallbackRate: number }>
}

/**
 * Q=16 extreme-crash filter (Task 5): only culls candidates that are severely below
 * the parent baseline win rate (default >= 25pp) or exhibit degenerate fallback rates
 * (default >= 40%). Never culls the incumbent champion and never returns an empty set.
 */
export function screenV3QuickCrashFilter(input: {
  readonly candidates: readonly CandidateQuickSummary[]
  readonly parentBaselineWinRate: number
  readonly minDropToCull?: number
  readonly maxFallbackToCull?: number
}): V3QuickCrashFilterResult {
  const minDrop = input.minDropToCull ?? 0.25
  const maxFallback = input.maxFallbackToCull ?? 0.40
  const passedIds: string[] = []
  const culled: Array<{ candidateId: string; reason: string; winRate: number; fallbackRate: number }> = []

  for (const c of input.candidates) {
    const fb = c.fallbackRate ?? 0
    if (c.isChampion === true) {
      passedIds.push(c.candidateId)
      continue
    }
    const reasons: string[] = []
    if (c.winRate < input.parentBaselineWinRate - minDrop) {
      reasons.push(`winRate ${(c.winRate * 100).toFixed(1)}% < baseline ${(input.parentBaselineWinRate * 100).toFixed(1)}% - ${(minDrop * 100).toFixed(0)}pp`)
    }
    if (fb >= maxFallback) {
      reasons.push(`fallbackRate ${(fb * 100).toFixed(1)}% >= ${(maxFallback * 100).toFixed(0)}%`)
    }
    if (reasons.length > 0) {
      culled.push({ candidateId: c.candidateId, reason: reasons.join("; "), winRate: c.winRate, fallbackRate: fb })
    } else {
      passedIds.push(c.candidateId)
    }
  }

  if (passedIds.length === 0 && input.candidates.length > 0) {
    const best = [...input.candidates].sort((a, b) => b.winRate - a.winRate)[0]!
    passedIds.push(best.candidateId)
    const idx = culled.findIndex((x) => x.candidateId === best.candidateId)
    if (idx >= 0) culled.splice(idx, 1)
  }
  return { passedIds, culled }
}

function quickWinRateOf(games: readonly V3PopGame[]): number {
  if (games.length === 0) return 0
  let score = 0
  for (const g of games) {
    if (g.winner === null) score += 0.5
    else if (g.winner === g.planSide) score += 1
  }
  return score / games.length
}

/** quick + confirm 增量 ⇒ C 终计数（去重） */
export function mergeResultsOf(quick: V3PopResult, increment: V3PopResult): V3PopResult {
  if (quick.behaviorId !== increment.behaviorId) {
    throw new Error(`mergeResultsOf：两侧不是同一候选（${quick.behaviorId} vs ${increment.behaviorId}）`)
  }
  const keyed = new Map<string, V3PopGame>()
  for (const game of [...quick.games, ...increment.games]) {
    keyed.set(`${game.opponentId}\u0000${game.seed}\u0000${game.planSide}`, game)
  }
  return {
    behaviorId: quick.behaviorId,
    stage: "confirm",
    opponentIds: [...new Set([...quick.opponentIds, ...increment.opponentIds])].sort(),
    games: [...keyed.values()],
    trainingDirs: [...new Set([...quick.trainingDirs, ...increment.trainingDirs])],
    metrics: { ...quick.metrics, ...increment.metrics },
    ...(quick.publicGames !== undefined || increment.publicGames !== undefined
      ? { publicGames: [...(quick.publicGames ?? []), ...(increment.publicGames ?? [])] }
      : {}),
    ...(increment.routeSignature ?? quick.routeSignature
      ? { routeSignature: increment.routeSignature ?? quick.routeSignature }
      : {}),
    ...(increment.mechanismSummary ?? quick.mechanismSummary
      ? { mechanismSummary: increment.mechanismSummary ?? quick.mechanismSummary }
      : {}),
  }
}

// ══════════════════════════════════════════════════════════════════════
// 纯判据 D：CRN 配对与闸输入
// ══════════════════════════════════════════════════════════════════════

/** 两个候选在同一对手上的 CRN 配对（键 = `(seed, planSide)`；缺/重/数量不等即抛） */
export function pairingsOf(lhs: V3PopResult, rhs: V3PopResult, opponentId: string): GateSeedPairReading[] {
  const index = (result: V3PopResult): Map<string, V3PopGame> => {
    const map = new Map<string, V3PopGame>()
    for (const game of [...result.games, ...(result.publicGames ?? [])]) {
      if (game.opponentId !== opponentId) continue
      const key = `${game.seed}\u0000${game.planSide}`
      if (map.has(key)) throw new Error(`pairingsOf：${result.behaviorId} 在 ${opponentId} 上重复了 (seed=${game.seed}, seat=${game.planSide})`)
      map.set(key, game)
    }
    return map
  }
  const left = index(lhs)
  const right = index(rhs)
  if (left.size !== right.size) {
    throw new Error(`pairingsOf：${opponentId} 上两侧配对数不一致（${lhs.behaviorId}=${left.size} vs ${rhs.behaviorId}=${right.size}）`)
  }
  const out: GateSeedPairReading[] = []
  for (const [, a] of left) {
    const b = right.get(`${a.seed}\u0000${a.planSide}`)
    if (b === undefined) throw new Error(`pairingsOf：${opponentId} 上 ${rhs.behaviorId} 缺少 (seed=${a.seed}, seat=${a.planSide})`)
    out.push(seedPairOf(
      { seed: a.seed, planSide: a.planSide, winner: a.winner, rounds: a.rounds },
      { seed: b.seed, planSide: b.planSide, winner: b.winner, rounds: b.rounds },
    ))
  }
  out.sort((x, y) => (x.seed - y.seed) || (x.planSide - y.planSide))
  return out
}

export interface V3SinglesRefreshGateResult {
  readonly adopt: boolean
  readonly guard: string | null
  readonly reason: string
  readonly gates: readonly V3GateResult[]
}

/**
 * 发布刷新的非退化闸：逐个当代训练对手复用隔离路由 CRN 判据。
 *
 * 与冠军更替的“显著更强才采纳”不同，这里允许正向 inconclusive / zero-information；
 * 但复用池读数的 `regressed`（显著拒绝或配对均值 < 0），CI 跨 0 的负均值也拒绝。
 * Singles 是附加层，只有无负向退化且回退率没有恶化才保留；配对不齐、样本不足或
 * 零改动一律保留纯 General。
 */
export function judgeV3SinglesRefresh(input: {
  readonly opponents: readonly V3OpponentV1[]
  readonly champion: V3PopResult
  readonly published: V3PopResult
}): V3SinglesRefreshGateResult {
  const gates: V3GateResult[] = []
  for (const opponent of input.opponents) {
    let pairs: GateSeedPairReading[]
    try {
      pairs = pairingsOf(input.champion, input.published, opponent.id)
    } catch (error) {
      return {
        adopt: false,
        guard: "incomplete-matching",
        reason: `${opponent.id}: ${error instanceof Error ? error.message : String(error)}`,
        gates,
      }
    }
    const gate = judgeV3IsolatedRouteGate({
      parentPlanId: input.champion.behaviorId,
      childPlanId: input.published.behaviorId,
      pool: { label: opponent.id, kind: "evolution", pairs },
    })
    gates.push(gate)
    if (gate.guard !== null && !["inconclusive", "zero-information"].includes(gate.guard)) {
      return { adopt: false, guard: gate.guard, reason: gate.reason, gates }
    }
    if (gate.pools[0]?.regressed === true) {
      return {
        adopt: false,
        guard: "mean-regressed",
        reason: `${opponent.id}: 配对均值为负；即使 95% CI 跨 0（inconclusive）也拒绝 Singles，保留纯 General`,
        gates,
      }
    }
  }
  const fallbackOf = (result: V3PopResult): number => {
    const value = result.metrics.fallbackRate
    return typeof value === "number" && Number.isFinite(value) ? value : 0
  }
  const championFallback = fallbackOf(input.champion)
  const publishedFallback = fallbackOf(input.published)
  if (publishedFallback > championFallback) {
    return {
      adopt: false,
      guard: "fallback-regressed",
      reason: `回退率从 ${(championFallback * 100).toFixed(2)}% 升至 ${(publishedFallback * 100).toFixed(2)}%`,
      gates,
    }
  }
  return {
    adopt: true,
    guard: null,
    reason: `同种子 CRN 非退化检查通过（${gates.length} 个训练对手；显著更优、正向 inconclusive 或零差分可采纳，负均值与显著退化不可）`,
    gates,
  }
}

/** 该结果里是否真有该对手的对局（`games` 或 `publicGames` 任一） */
function hasOpponentGames(result: V3PopResult | null, opponentId: string): boolean {
  if (result === null) return false
  return result.games.some((game) => game.opponentId === opponentId)
    || (result.publicGames ?? []).some((game) => game.opponentId === opponentId)
}

/** 组装闸池：每训练对手一个 `evolution` 池、每公共参照一个 `public-ref` 池 */
export function gatePoolInputsOf(input: {
  opponents: readonly V3OpponentV1[]
  publicOpponents: readonly V3OpponentV1[]
  selected: V3PopResult
  challenger: V3PopResult
  selectedPublic: V3PopResult | null
  challengerPublic: V3PopResult | null
}): { pools: V3GatePoolInput[]; missing: string[]; pairingErrors: string[] } {
  const pools: V3GatePoolInput[] = []
  const missing: string[] = []
  const pairingErrors: string[] = []
  for (const opponent of input.opponents) {
    try {
      pools.push({ label: opponent.id, kind: "evolution", pairs: pairingsOf(input.selected, input.challenger, opponent.id) })
    } catch (error) {
      pairingErrors.push(`${opponent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const opponent of input.publicOpponents) {
    // "空读数"与"没读数"同义 ⇒ 记为缺读数（保父），不退化成配对错误
    if (!hasOpponentGames(input.selectedPublic, opponent.id) || !hasOpponentGames(input.challengerPublic, opponent.id)) {
      missing.push(opponent.id)
      continue
    }
    try {
      pools.push({ label: opponent.id, kind: "public-ref", pairs: pairingsOf(input.selectedPublic!, input.challengerPublic!, opponent.id) })
    } catch (error) {
      pairingErrors.push(`${opponent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { pools, missing, pairingErrors }
}

// ══════════════════════════════════════════════════════════════════════
// 调度器
// ══════════════════════════════════════════════════════════════════════

export interface V3PopStages {
  quickGames?: number
  confirmGames?: number
}

export type V3PopStage = "ne" | "me"

/** 第 `generation` 代属于哪个阶段：NE × neRounds 与 ME × meRounds 跨代轮转 */
export function stageOf(population: V3PopulationV1, generation: number): V3PopStage {
  return v3PopulationStageOf(population, generation)
}

export interface V3PopCycleInput {
  config: V3ConfigV1
  seedPools: SeedPoolsV1
  outDir: string
  ports: V3PopPorts
  stages?: V3PopStages
  rngSeed?: number
  /** Registered comparison arms share operator draws; legacy runs are seeded by runId. */
  operatorSeedKey?: string
  /** Opt-in：`g0` 起草启用领域无关分层多样性引导（缺省 false） */
  stratifiedDiversity?: boolean
  /** Opt-in：`MetaInsight` 压缩历史附带通用机制摘要并保留旧代异构路线代表（缺省 false） */
  includeMechanismTelemetry?: boolean
  /** Opt-in：ME2 在重试耗尽后允许保留并入场 1..V3_ME_MAX_CHILDREN-1 棵合格子代（缺省 false） */
  allowPartialMe2Admission?: boolean
  /** ME2 的己方卡面 */
  ownFaces?: readonly string[]
  /**
   * 早期指标的极性表（取值与 `metric-plan.ts` 的 `PlanMetricV1.direction` 一致）。
   *
   * 由调用方从**已验证的冻结指标集**挑出早期 id 后传入。cycle 只做投影：
   * 取 `<id>.mean` 且 `<id>.measured > 0`；`lower` 取负，统一成"越大越好"；
   * **其它键一律排除**（auc、测量率、场次/覆盖/计数都不是"表现"）；
   * 表里没有的 id 也排除（fail closed，不猜方向）。全空 ⇒ selection 回退终局得分排序。
   */
  metricPolarity?: Readonly<Record<string, "higher" | "lower">>
}

export interface V3PopGenerationRecord {
  generation: number
  stage: V3PopStage
  poolId: string
  selected: V3PopArtifact
  adopted: boolean
  guard: string | null
  children: number
  /** 本代选择完成后的实际父代池；与冠军 adopted 是不同事实。 */
  parentPool: readonly string[]
  spent: V3PopUsage
}

export interface V3PopCycleResult {
  checkpoints: Array<{
    generation: number
    behaviorId: string
    ratedPortfolio: string
    ratedPhase: "general" | "published"
    ratedPath?: string
    ratedHash?: string
    topologyHash: string
    spent: V3PopUsage
  }>
  generations: V3PopGenerationRecord[]
  selected: V3PopArtifact
  history: V3HistoryV1
  lastGate: V3GateResult | null
  published: { portfolio: string; behaviorId: string; path?: string; hash?: string } | null
}

/** 一代内候选状态（每代重置：独立上下文） */
interface CandidateState {
  artifact: V3PopArtifact
  quick: V3PopResult | null
  confirm: V3PopResult | null
  publicRefs: V3PopResult | null
}

/** Unpaired runs retain the historical runId hash, including its exact truncation. */
export function populationOperatorSeed(runId: string, pairedKey?: string, override?: number): number {
  return override ?? Number.parseInt(createHash("sha256").update(pairedKey ?? runId).digest("hex").slice(0, 8), 16)
}

/**
 * Extract the unconditional default opener `characterDefId` from `plan.opening.chooseActive`.
 * Skips conditional entries (`when` is a non-empty array); if every entry is conditional,
 * falls back to the last numeric `characterDefId` (or `null` when none is present).
 */
export function defaultOpenerCharacterIdOf(plan: unknown): number | null {
  const chooseActive = (plan as { opening?: { chooseActive?: unknown } } | null | undefined)?.opening?.chooseActive
  if (!Array.isArray(chooseActive)) return null
  let fallback: number | null = null
  for (const entry of chooseActive) {
    if (!entry || typeof entry !== "object") continue
    const rec = entry as { characterDefId?: unknown; when?: unknown }
    if (typeof rec.characterDefId !== "number" || !Number.isFinite(rec.characterDefId)) continue
    if (!Array.isArray(rec.when) || rec.when.length === 0) return rec.characterDefId
    fallback = rec.characterDefId
  }
  return fallback
}

export async function runV3PopulationCycle(input: V3PopCycleInput): Promise<V3PopCycleResult> {
  const { config, seedPools, outDir, ports } = input
  const populationRaw = config.population
  if (populationRaw === undefined) throw new Error("runV3PopulationCycle：config.population 缺失（本调度只服务种群臂）")
  /**
   * 非可选别名：`config.population` 的收窄在闭包里会丢（TS 不对闭包内的可选属性做流分析），
   * 所以显式落成非可选 `const` 再供闭包使用。
   */
  const population: V3PopulationV1 = populationRaw
  const ownFaces = input.ownFaces ?? []
  const registeredStages = v3StagesOf(population)
  const quickGames = input.stages?.quickGames ?? registeredStages.quickGames
  const confirmGames = input.stages?.confirmGames ?? registeredStages.confirmGames
  if (confirmGames < quickGames) throw new Error(`runV3PopulationCycle：confirmGames（${confirmGames}）不得小于 quickGames（${quickGames}）——C 是终计数`)
  if (confirmGames > 48) throw new Error(`runV3PopulationCycle：confirmGames（${confirmGames}）超出规格上限 48`)
  // round-robin 的对手顺序必须**稳定**：按 opponentId 排序，而不是配置里的声明顺序
  const roster = config.evolutionOpponents.flatMap((group) => group.opponents)
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  if (roster.length === 0) throw new Error("runV3PopulationCycle：训练 roster 为空")
  if (config.publicOpponents.length === 0) throw new Error("runV3PopulationCycle：公共参照为空（采纳必须公参齐备）")
  if (population.n0 < 1) throw new Error("runV3PopulationCycle：population.n0 必须 ≥1")

  // 预算与容量**先校验**（fail-fast 不得留下半成品目录）：用 E_0 的 seed 试算一遍分配。
  {
    const probeSeeds = reflectEvidenceSeedsOf(seedPools, 0).rawSeeds
    gameAllocationOf({ roster, rawSeeds: probeSeeds, totalGames: quickGames })
    gameAllocationOf({ roster, rawSeeds: probeSeeds, totalGames: confirmGames })
  }

  // 命名空间先占位（在任何端口运行之前）
  await mkdir(outDir, { recursive: true })
  await mkdir(join(outDir, "g0"), { recursive: false })

  const rng = mulberry32Of(populationOperatorSeed(config.runId, input.operatorSeedKey, input.rngSeed))
  const strictV3Control = input.operatorSeedKey !== undefined && config.arm === "v3-me-mental"
  const assertArmArtifact = (artifact: V3PopArtifact): void => {
    if (!strictV3Control && config.arm !== "v4-me-mental") return
    const issues = populationExpressionIssues(artifact.plan, config, strictV3Control)
    if (issues.length) throw new V3PopRecoverableError("candidate-rejected", issues.join("; "))
    // A wrong hash is an actor/port wiring error, not something buying another draft can repair.
    if (artifact.behaviorId !== behaviorIdOf([{ route: "general", plan: artifact.plan }], v3ConfigRunIdentityOf(config))) {
      throw new Error("population artifact behaviorId does not match the registered expression arm")
    }
  }
  const checkpoints: V3PopCycleResult["checkpoints"] = []
  const generations: V3PopGenerationRecord[] = []
  /** 全局候选索引（父代池跨代引用时用来取回 artifact） */
  const artifactById = new Map<string, V3PopArtifact>()
  let lastGate: V3GateResult | null = null
  const currentGuardOf = (): string | null => (lastGate === null ? null : lastGate.guard)
  let published: V3PopCycleResult["published"] = null

  /** 仅把算子已记录的元数据写到本次 attempt 的输出目录；不吞掉原错误。 */
  const attemptDirOf = (base: string, attempt: number): string => (attempt === 1 ? base : `${base}-retry${attempt - 1}`)

  const persistFailureTranscript = async (error: unknown, directory: string): Promise<void> => {
    try {
      await persistV3OperatorFailureTranscript(directory, error)
    } catch {
      // 原错误保持由调用方处理；旁档写入失败不能被伪装成成功或替换原始失败原因。
    }
  }

  const period = Math.max(1, population.neRounds) + Math.max(0, population.meRounds)
  const isPeriodEnd = (generation: number): boolean =>
    generation === config.rounds || (generation > 0 && generation % period === 0)

  /**
   * 事件 ledger（**只追加、可恢复**）：每条事件单独一个 `event-{seq}.json`，用 `flag:"wx"` 落盘。
   * 为什么不是"最后统一写一份历史"：那样一旦中途失败，重跑会在写历史时抹掉上一轮已经
   * 产生的 ERR/评测记录（错误证据消失 = 审计失效）。逐事件 `wx` 也让"同一事件写两次"直接
   * EEXIST，与 `appendV3History` 的指纹去重互为双保险。
   */
  const ledgerDir = join(outDir, "history")
  let history: V3HistoryV1 = emptyV3History()

  /** 重放既有 ledger（续跑时恢复历史）；事件指纹去重，重复入账会被拒绝 */
  async function replayLedger(dir: string): Promise<V3HistoryV1> {
    const existing = await readdir(dir).catch(() => [] as string[])
    const files = existing.filter((name) => /^event-\d{5}\.json$/.test(name)).sort()
    let restored = emptyV3History()
    for (const name of files) {
      const raw = await readFile(join(dir, name), "utf8")
      restored = appendV3History(restored, JSON.parse(raw) as Parameters<typeof appendV3History>[1])
    }
    return restored
  }

  /** 追加历史事件：入账 → 立刻 `wx` 落盘；非法事件转成 ERR 再入账（不静默吞掉） */
  async function record(events: Parameters<typeof appendV3History>[1][]): Promise<void> {
    for (const event of events) {
      let next: V3HistoryV1
      try {
        next = appendV3History(history, event)
      } catch (error) {
        // 账本结构已坏 ⇒ **fail closed**：继续跑等于在没有可信证据的情况下继续花钱。
        // （事件级不合法才降级成 ERR；二者都在同一处抛，只能靠结构复核区分。）
        if (validateV3History(history).length > 0) throw error
        const message = redactV3ErrDetail(error instanceof Error ? error.message.split("\n").slice(0, 6).join(" | ") : String(error))
        try {
          next = appendV3History(history, {
            kind: "error",
            candidateId: "candidateId" in event ? event.candidateId : null,
            generation: event.generation,
            stage: "history",
            code: "history-rejected",
            message,
          })
        } catch (nested) {
          // 连 ERR 都入不了账：结构仍然健康就只是同一事件重复提交（已有账可依），
          // 结构不健康就 fail closed，绝不静默丢事件。
          if (validateV3History(history).length > 0) throw nested
          continue
        }
      }
      const seq = next.events[next.events.length - 1]!.seq
      const body = { ...next.events[next.events.length - 1]! } as { seq?: number }
      delete body.seq
      await writeFile(join(ledgerDir, `event-${String(seq).padStart(5, "0")}.json`), JSON.stringify(body, null, 2) + "\n", { flag: "wx" })
      history = next
    }
  }

  async function recordEvaluation(result: V3PopResult, generation: number, poolId: string): Promise<void> {
    await record([{
      kind: "evaluated",
      candidateId: result.behaviorId,
      generation,
      phase: result.stage,
      score: scoreRateOf(result),
      games: result.games.length,
      // 历史记的是**确切训练 F**（原始数值、不按 lower 转负），与 selection 的
      // 排序投影（`earlyMetricsOf`）是两件事：后者只取入围用的合规早期指标。
      metrics: historyMetricsOf(result),
      pool: "evidence",
      poolId,
      ...(result.routeSignature !== undefined ? { routeSignature: result.routeSignature } : {}),
      ...(result.mechanismSummary !== undefined ? { mechanismSummary: result.mechanismSummary } : {}),
    } satisfies V3HistoryEvaluation])
  }

  /** 机制摘要一律来自真实 plan */
  function topologyOf(artifact: V3PopArtifact): V3MechanismSummary {
    return mechanismSummaryOf(artifact.plan)
  }

  // 续跑：ledger 已有事件 ⇒ 重放历史（失败重跑不会抹掉上一轮的 ERR）
  await mkdir(ledgerDir, { recursive: true })
  const ledgerFiles = (await readdir(ledgerDir)).filter(name => /^event-\d{5}\.json$/.test(name))
  const resumeFromLedger = ledgerFiles.length > 0
  if (resumeFromLedger) history = await replayLedger(ledgerDir)

  /**
   * 记录结构化血缘。**必须在候选产出后立即调用**（含被拒的情况）：
   * 血缘是"这次尝试怎么来的"的事实，候选后来没被采纳也不能丢。
   */
  async function recordLineage(
    artifact: V3PopArtifact,
    generation: number,
    origin: "author" | "crossover" | "mutate" | "metaInject",
    parentBehaviorIds: readonly string[],
  ): Promise<void> {
    await record([{
      kind: "lineage",
      candidateId: artifact.behaviorId,
      generation,
      origin,
      parentBehaviorIds: [...parentBehaviorIds],
      ...(artifact.contributions !== undefined ? { contributions: artifact.contributions } : {}),
      ...(artifact.mutationSummary !== undefined ? { mutationSummary: artifact.mutationSummary } : {}),
      ...(artifact.crossoverSummary !== undefined ? { crossoverSummary: artifact.crossoverSummary } : {}),
    }])
  }

  /**
   * 记一条 ERR（**唯一入口**）：消息先脱敏（绝对路径 / V/H 池痕迹 / 多行 / 超长），
   * 保证 (a) 审计文件不含宿主路径与 provider 诊断，(b) 一定能通过
   * `validateV3HistoryEvent`——否则 ERR 会被历史校验拒收，等于失败证据消失。
   *
   * `bestEffort`：fatal 路径专用。写历史失败不得掩盖原始错误——
   * fail closed 以**原始错误**为准，审计只是尽力而为。
   */
  async function recordError(input: {
    generation: number
    stage: string
    code: string
    message: string
    candidateId?: string | null
  }, options: { bestEffort?: boolean } = {}): Promise<void> {
    const event = {
      kind: "error" as const,
      candidateId: input.candidateId ?? null,
      generation: input.generation,
      stage: input.stage,
      code: input.code,
      message: redactV3ErrDetail(input.message),
    }
    if (options.bestEffort === true) {
      try {
        await record([event])
      } catch {
        // 历史写不进去时，原始错误才是判据；这里只丢一条审计，不改写任何产物
      }
      return
    }
    await record([event])
  }

  /**
   * **有界尝试**（只用于候选/算子产出）：`attempts` 是固定常数，绝不"重试到成功"。
   *
   * - 可恢复失败：每次尝试记一条 ERR（含 `attempt i/N` + 分类码）后重试；
   * - 耗尽：记一条 `<exhaustionCode>` 并返回 `ok:false`，由调用方决定跳过这一位；
   * - fatal（预算/授权/基础设施/未知）：**先尽力记一条 ERR，再原样上抛**，绝不重试。
   *
   * `run(attempt)` 拿到 1 基尝试序号，用来给每次尝试分配**独立产物目录**（见
   * `V3_POP_G0_ATTEMPTS_PER_SLOT` 的说明）。
   */
  async function attemptStage<T>(input: {
    generation: number
    /** 出错位的稳定标识（如 `起草位 1` / `NE 位 0（mutate）`）：进 ERR 消息，**同代不同位不得同形** */
    slot: string
    stage: string
    attempts: number
    exhaustionCode: string
    candidateId?: string | null
    /** 算子重试目录的根路径；没有该路径的端口不写失败 transcript。 */
    outDir?: string
    run: (attempt: number) => Promise<T>
  }): Promise<
    | { ok: true; value: T; attempts: number }
    | { ok: false; attempts: number; classification: V3PopErrorClassification }
  > {
    let last: V3PopErrorClassification = {
      disposition: "recoverable",
      code: "recoverable-failure",
      message: "未捕获到分类结果",
      basis: "unknown",
    }
    for (let attempt = 1; attempt <= input.attempts; attempt++) {
      try {
        return { ok: true, value: await input.run(attempt), attempts: attempt }
      } catch (error) {
        if (input.outDir !== undefined) await persistFailureTranscript(error, attemptDirOf(input.outDir, attempt))
        const classification = classifyV3PopError(error)
        last = classification
        if (classification.disposition === "fatal") {
          await recordError({
            generation: input.generation,
            stage: input.stage,
            candidateId: input.candidateId ?? null,
            code: classification.code,
            message: `${input.slot}: fatal（attempt ${attempt}/${input.attempts}，${classification.basis}）：${classification.message}`,
          }, { bestEffort: true })
          throw error
        }
        await recordError({
          generation: input.generation,
          stage: input.stage,
          candidateId: input.candidateId ?? null,
          code: classification.code,
          message: `${input.slot}: 可恢复（attempt ${attempt}/${input.attempts}，${classification.basis}）：${classification.message}`,
        })
      }
    }
    await recordError({
      generation: input.generation,
      stage: input.stage,
      candidateId: input.candidateId ?? null,
      code: input.exhaustionCode,
      message: `${input.slot}: 可恢复失败在 ${input.attempts} 次尝试内未消除（${last.code}）；跳过这一位，本代继续`,
    })
    return { ok: false, attempts: input.attempts, classification: last }
  }

  /**
   * **付费/证据阶段**的守卫（评测、公共参照、评级、发布版刷新）：
   * **不重试、不容忍、不产出可用读数**。
   *
   * 失败一律记 ERR 后原样上抛。为什么连"可恢复"也不放行：这些阶段的产物就是证据本身，
   * 引擎批次失败可能**已经计费**并留下部分对战产物；把"少跑几场"当读数，等于拿付费
   * 失败洗成证据，而预算/授权/基础设施错误更是必须停。
   *
   * `tolerateRecoverable` 只给 **g0 的公共参照**用：g0 定冠军只读 C 终局（`rankV3Population`
   * 的 confirm 读数），公参缺失留给后续代的挑战判决显式保父（`public-ref-regressed`）。
   * 即便容忍，失败时也**不产出任何读数**（`state.publicRefs` 保持 null）。
   */
  async function paidStage<T>(input: {
    generation: number
    stage: string
    candidateId?: string | null
    tolerateRecoverable?: boolean
  }, run: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; classification: V3PopErrorClassification }> {
    try {
      return { ok: true, value: await run() }
    } catch (error) {
      const classification = classifyV3PopError(error)
      const tolerated = input.tolerateRecoverable === true && classification.disposition === "recoverable"
      await recordError({
        generation: input.generation,
        stage: input.stage,
        candidateId: input.candidateId ?? null,
        code: classification.code,
        message: tolerated
          ? `可恢复（${classification.basis}）：${classification.message}——不产出读数，公参按缺证据处理`
          : `付费/证据阶段失败，不产出可用读数（${classification.basis}）：${classification.message}`,
      }, { bestEffort: !tolerated })
      if (tolerated) return { ok: false, classification }
      throw error
    }
  }

  /** 未容忍的付费阶段不会返回失败；真返回了就是调度器内部不变量被破坏 */
  function mustSucceed<T>(outcome: { ok: true; value: T } | { ok: false; classification: V3PopErrorClassification }): T {
    if (!outcome.ok) {
      throw new Error(`内部不变量：未容忍可恢复失败的付费阶段返回了失败（${outcome.classification.code}）`)
    }
    return outcome.value
  }

  /** 不容忍模式下必须拿到读数（`null` 只可能来自容忍模式，属调用方写错） */
  function requireReading<T>(value: T | null, what: string): T {
    if (value === null) throw new Error(`内部不变量：${what} 在不容忍模式下必须产出读数`)
    return value
  }

  async function writeCheckpoint(
    generation: number,
    selected: V3PopArtifact,
    rated: { portfolio: string; path?: string; hash?: string; phase: "general" | "published" },
  ): Promise<V3PopUsage> {
    const spent = await ports.usage()
    const topology = topologyOf(selected)
    const row = {
      generation,
      behaviorId: selected.behaviorId,
      /** 本代**实际被评级**的发布版标识（H 读取据此对齐，避免起草了却没评发布版） */
      ratedPortfolio: rated.portfolio,
      ratedPhase: rated.phase,
      ...(rated.path !== undefined ? { ratedPath: rated.path } : {}),
      ...(rated.hash !== undefined ? { ratedHash: rated.hash } : {}),
      topologyHash: topology.topologyHash,
      spent,
    }
    await writeFile(join(outDir, `checkpoint-g${generation}.json`), JSON.stringify(row, null, 2) + "\n", { flag: "wx" })
    checkpoints.push(row)
    return spent
  }

  interface Scope {
    generation: number
    pool: SeedPoolV1
    dir: string
    quickPlan: readonly V3PopGameRequest[]
    confirmIncrement: readonly V3PopGameRequest[]
    candidates: Map<string, CandidateState>
    dirs: Set<string>
  }

  function scopeOf(generation: number, pool: SeedPoolV1, dir: string): Scope {
    const quickPlan = gameAllocationOf({ roster, rawSeeds: pool.rawSeeds, totalGames: quickGames })
    const confirmPlan = gameAllocationOf({ roster, rawSeeds: pool.rawSeeds, totalGames: confirmGames })
    return {
      generation, pool, dir, quickPlan,
      confirmIncrement: incrementPlanOf(confirmPlan, quickPlan),
      candidates: new Map(),
      dirs: new Set(),
    }
  }

  /**
   * 候选目录只建一次。**复用防线在"代"这一层**（每代 `mkdir(g{n}, {recursive:false})`），
   * 因此候选子目录用 recursive 创建是安全的（`parents/<id>` 需要中间层）。
   */
  async function ensureCandidateDir(scope: Scope, candidateDir: string): Promise<void> {
    if (scope.dirs.has(candidateDir)) return
    await mkdir(candidateDir, { recursive: true })
    scope.dirs.add(candidateDir)
  }

  /** 每个候选的 cycle 独占证据目录：**绝不写 `artifact.dir`**（actor 独占、r0 必须冻结） */
  function cycleDirOf(scope: Scope, behaviorId: string): string {
    return join(scope.dir, "candidates", behaviorId)
  }

  /** 注册并跑 Q（缓存：同一候选在同一代只跑一次）；证据写进 cycle 独占目录 */
  async function registerAndQuick(scope: Scope, artifact: V3PopArtifact): Promise<CandidateState> {
    const existing = scope.candidates.get(artifact.behaviorId)
    if (existing !== undefined && existing.quick !== null) return existing
    const candidateDir = cycleDirOf(scope, artifact.behaviorId)
    await ensureCandidateDir(scope, candidateDir)
    const state: CandidateState = existing ?? { artifact, quick: null, confirm: null, publicRefs: null }
    scope.candidates.set(artifact.behaviorId, state)
    artifactById.set(artifact.behaviorId, artifact)
    state.quick = mustSucceed(await paidStage({
      generation: scope.generation,
      stage: "quick-evaluate",
      candidateId: artifact.behaviorId,
    }, () => ports.evaluate({
      generation: scope.generation,
      artifact,
      pool: scope.pool,
      stage: "quick",
      plan: scope.quickPlan,
      trainingGamesTotal: plannedGamesOf(scope.quickPlan),
      outDir: join(candidateDir, "quick"),
    })))
    await recordEvaluation(state.quick, scope.generation, scope.pool.id)
    return state
  }

  /** 补到 C 终计数（只跑增量；缓存）；证据同样写 cycle 独占目录 */
  async function confirmOf(scope: Scope, state: CandidateState): Promise<V3PopResult> {
    if (state.confirm !== null) return state.confirm
    const quick = state.quick
    if (quick === null) throw new Error(`confirmOf：${state.artifact.behaviorId} 还没有 Q 读数`)
    if (plannedGamesOf(scope.confirmIncrement) === 0) {
      state.confirm = { ...quick, stage: "confirm" }
      return state.confirm
    }
    const candidateDir = cycleDirOf(scope, state.artifact.behaviorId)
    await ensureCandidateDir(scope, candidateDir)
    const increment = mustSucceed(await paidStage({
      generation: scope.generation,
      stage: "confirm-evaluate",
      candidateId: state.artifact.behaviorId,
    }, () => ports.evaluate({
      generation: scope.generation,
      artifact: state.artifact,
      pool: scope.pool,
      stage: "confirm",
      previousQuick: quick,
      plan: scope.confirmIncrement,
      trainingGamesTotal: plannedGamesOf(scope.confirmIncrement),
      outDir: join(candidateDir, "confirm"),
    })))
    state.confirm = mergeResultsOf(quick, increment)
    await recordEvaluation(state.confirm, scope.generation, scope.pool.id)
    return state.confirm
  }

  /**
   * 公共参照（另算；只在 confirm；缓存）；结果进 `publicGames`，不混进 training。
   *
   * `tolerateRecoverable` 只在 g0 打开（理由见 `paidStage`）：容忍时返回 `null`，
   * 且**不写 `state.publicRefs`**——失败不产生任何可用读数。
   */
  async function publicRefsOf(
    scope: Scope,
    state: CandidateState,
    options: { tolerateRecoverable?: boolean } = {},
  ): Promise<V3PopResult | null> {
    if (state.publicRefs !== null) return state.publicRefs
    const candidateDir = cycleDirOf(scope, state.artifact.behaviorId)
    await ensureCandidateDir(scope, candidateDir)
    const outcome = await paidStage({
      generation: scope.generation,
      stage: "public-refs",
      candidateId: state.artifact.behaviorId,
      tolerateRecoverable: options.tolerateRecoverable === true,
    }, () => ports.evaluatePublic({
      generation: scope.generation,
      artifact: state.artifact,
      opponents: config.publicOpponents,
      pool: scope.pool,
      gamesPerOpponent: config.crn.gamesPerOpponentPerRound,
      outDir: join(candidateDir, "public-refs"),
    }))
    if (!outcome.ok) return null
    state.publicRefs = outcome.value
    return state.publicRefs
  }

  /** 候选 → selection 的输入（`phase` 决定用哪一阶段读数；同阶段才同分母） */
  function selectionCandidatesOf(scope: Scope, phase: "quick" | "confirm") {
    const out: Array<{
      behaviorId: string
      stage: "quick" | "confirm"
      games: readonly V3PopGame[]
      publicGames?: readonly V3PopGame[]
      metrics: Record<string, number>
      plan: GamePlanV1
    }> = []
    for (const state of scope.candidates.values()) {
      const reading = phase === "quick" ? state.quick : state.confirm
      if (reading === null) continue
      const publicGames = state.publicRefs?.publicGames ?? state.publicRefs?.games
      out.push({
        behaviorId: state.artifact.behaviorId,
        stage: phase,
        games: reading.games,
        ...(phase === "confirm" && publicGames !== undefined ? { publicGames } : {}),
        metrics: earlyMetricsOf(reading, input.metricPolarity),
        plan: state.artifact.plan,
      })
    }
    return out
  }

  /** Q 阶段选池（极端崩溃过滤器，Task 5）：保留未严重崩盘的结构与 ME 候选进入 C 确认 */
  function quickPoolOf(scope: Scope, championId: string | null = null): string[] {
    const candidates = selectionCandidatesOf(scope, "quick")
    if (candidates.length === 0) return []
    const summaries: CandidateQuickSummary[] = candidates.map((c) => {
      const state = scope.candidates.get(c.behaviorId)
      const rawFallback = state?.quick?.metrics?.fallbackRate
      const fallbackRate = typeof rawFallback === "number" && Number.isFinite(rawFallback) ? rawFallback : 0
      return {
        candidateId: c.behaviorId,
        winRate: quickWinRateOf(c.games),
        fallbackRate,
        isChampion: championId !== null && c.behaviorId === championId,
      }
    })
    const champ = championId !== null ? summaries.find((s) => s.candidateId === championId) : undefined
    const sortedRates = summaries.map((s) => s.winRate).sort((a, b) => a - b)
    const medianRate = sortedRates[Math.floor(sortedRates.length / 2)] ?? 0
    const baseline = champ !== undefined ? champ.winRate : medianRate
    const screened = screenV3QuickCrashFilter({ candidates: summaries, parentBaselineWinRate: baseline })
    for (const drop of screened.culled) {
      console.log(`[v3-pop] Q crash-filter culled ${drop.candidateId} (g${scope.generation}): ${drop.reason}`)
    }
    return screened.passedIds
  }

  /** C 阶段选池：冠军参与排名（其余候选都已带公参 ⇒ 满足 selection 的纪律 6） */
  function confirmPoolOf(scope: Scope, championId: string, candidates = selectionCandidatesOf(scope, "confirm")): V3SelectionResult {
    return selectV3PopulationParents({ phase: "confirm", k: population.k, championId, candidates })
  }

  /** C 终局排序（挑挑战者用） */
  function confirmRankingOf(scope: Scope): V3RankedCandidate[] {
    const candidates = selectionCandidatesOf(scope, "confirm")
    if (candidates.length === 0) return []
    const ranked = rankV3Population({ phase: "confirm", k: population.k, candidates })
    return ranked.errors.length > 0 ? [] : ranked.rankings
  }

  /** 入围 = 通过 Q 极端崩溃过滤的候选（老冠军无条件保留） */
  function finalistIdsOf(scope: Scope, championId: string | null): string[] {
    const ids = quickPoolOf(scope, championId)
    if (championId !== null && !ids.includes(championId) && scope.candidates.has(championId)) ids.push(championId)
    return ids
  }

  /** 真闸判决：champion vs challenger（公参齐备才可能采纳） */
  async function judgeChallenge(scope: Scope, champion: CandidateState, challenger: CandidateState): Promise<V3GateResult> {
    const championConfirm = await confirmOf(scope, champion)
    const challengerConfirm = await confirmOf(scope, challenger)
    // 公参评测失败一律上抛：BudgetExceeded / 非法种子 / 伪造身份 / 引擎批次失败都是真错误，
    // 不得伪装成公参不足而静默保父。合法的没有读数由 hasOpponentGames 判为 missing。
    // （`publicRefsOf` 在不容忍模式只会返回读数或抛错；`requireReading` 兜住内部不变量。）
    const championPublic: V3PopResult = requireReading(await publicRefsOf(scope, champion), `judgeChallenge 的 champion ${champion.artifact.behaviorId} 公参`)
    const challengerPublic: V3PopResult = requireReading(await publicRefsOf(scope, challenger), `judgeChallenge 的 challenger ${challenger.artifact.behaviorId} 公参`)
    const built = gatePoolInputsOf({
      opponents: roster,
      publicOpponents: config.publicOpponents,
      selected: championConfirm,
      challenger: challengerConfirm,
      selectedPublic: championPublic,
      challengerPublic,
    })
    if (built.missing.length > 0 || built.pairingErrors.length > 0) {
      return {
        decision: "keep-parent",
        guard: built.missing.length > 0 ? "public-ref-regressed" : "incomplete-matching",
        reason: built.missing.length > 0
          ? `公共参照缺读数（${built.missing.join(", ")}）⇒ 公参不齐不放行，保留 champion。`
          : `CRN 配对不齐 ⇒ 保留 champion：${built.pairingErrors.slice(0, 3).join("; ")}`,
        pools: [],
        publicRefs: {
          present: config.publicOpponents.length - built.missing.length,
          required: config.publicOpponents.length,
          regressed: [],
        },
        intermediate: { provided: false, usedForDecision: false },
      }
    }
    return judgeV3Gate({
      parentPlanId: champion.artifact.behaviorId,
      childPlanId: challenger.artifact.behaviorId,
      pools: built.pools,
    })
  }

  // ══ g0：N0 全员 Q → ≤K 入围 → 只入围者补 C+公参 → C 终局 top 当冠军 ══
  const scope0 = scopeOf(0, reflectEvidenceSeedsOf(seedPools, 0), join(outDir, "g0"))
  const mechanisms: string[] = []
  const openers: number[] = []
  for (let index = 0; index < population.n0; index++) {
    // 起草位：**固定次数**尝试；内容级失败换独立目录再来一次，耗尽就留空位。
    const authored = await attemptStage({
      generation: 0,
      slot: `起草位 ${index}`,
      stage: "author",
      attempts: V3_POP_G0_ATTEMPTS_PER_SLOT,
      exhaustionCode: "author-exhausted",
      run: async (attempt) => {
        const artifact = await ports.authorGeneral({
          generation: 0,
          index,
          previousMechanisms: [...mechanisms],
          ...(input.stratifiedDiversity === true ? { stratifiedDiversity: true, previousOpeners: [...openers] } : {}),
          // 第 2 次尝试换目录：actor 端口对"试验区已有旧产物"是 stale-output fail closed，
          // 复用同一目录会让重试必败；独立目录也让失败尝试的半成品永远不会被引用。
          outDir: join(scope0.dir, "proposal", attempt === 1 ? `candidate-${index}` : `candidate-${index}-retry${attempt - 1}`),
        })
        // 同一行为 ID 已在册 ⇒ **内容级**失败（换一稿再来），不是新候选；绝不覆盖已注册状态
        assertArmArtifact(artifact)
        if (scope0.candidates.has(artifact.behaviorId) || artifactById.has(artifact.behaviorId)) {
          throw new V3PopRecoverableError("duplicate-candidate", `起草产出重复行为 ID ${artifact.behaviorId}`)
        }
        return artifact
      },
    })
    if (!authored.ok) continue
    const artifact = authored.value
    mechanisms.push(topologyOf(artifact).summaryLine)
    if (input.stratifiedDiversity === true) {
      const lead = defaultOpenerCharacterIdOf(artifact.plan)
      if (lead !== null && !openers.includes(lead)) openers.push(lead)
    }
    // 血缘：起草也要记（否则 ME 看不到候选从哪来）
    await recordLineage(artifact, 0, "author", [])
    artifactById.set(artifact.behaviorId, artifact)
    const state: CandidateState = { artifact, quick: null, confirm: null, publicRefs: null }
    scope0.candidates.set(artifact.behaviorId, state)
    if (artifact.thoughtSummary !== undefined) {
      await record([{ kind: "thought-summary", candidateId: artifact.behaviorId, generation: 0, summary: artifact.thoughtSummary }])
    }
    state.quick = mustSucceed(await paidStage({
      generation: 0,
      stage: "quick-evaluate",
      candidateId: artifact.behaviorId,
    }, () => ports.evaluate({
      generation: 0,
      artifact,
      pool: scope0.pool,
      stage: "quick",
      plan: scope0.quickPlan,
      trainingGamesTotal: plannedGamesOf(scope0.quickPlan),
      outDir: join(cycleDirOf(scope0, artifact.behaviorId), "quick"),
    })))
    await recordEvaluation(state.quick, 0, scope0.pool.id)
  }
  // g0 **全灭** ⇒ fail closed：没有种群无从演化，绝不能"空种群也算跑通"（不写 checkpoint、不评级）
  if (scope0.candidates.size === 0) {
    await recordError({
      generation: 0,
      stage: "author",
      code: "g0-extinct",
      message: `${population.n0} 个起草位在 ${V3_POP_G0_ATTEMPTS_PER_SLOT} 次尝试内全灭，没有可用候选`,
    }, { bestEffort: true })
    throw new V3PopEmptyPopulationError(
      `g0 全灭：${population.n0} 个起草位各试 ${V3_POP_G0_ATTEMPTS_PER_SLOT} 次仍无可用候选——`,
    )
  }
  // g0 **不足** ⇒ 记 ERR 后按实际种群继续（不补人：补人等于绕过固定尝试次数）
  if (scope0.candidates.size < population.n0) {
    await recordError({
      generation: 0,
      stage: "author",
      code: "g0-shortfall",
      message: `g0 只有 ${scope0.candidates.size}/${population.n0} 个可用候选；按实际种群继续，缺口不补人`,
    })
  }
  const finalists0 = quickPoolOf(scope0)
  if (finalists0.length === 0) {
    await recordError({
      generation: 0,
      stage: "selection",
      code: "g0-empty-finalists",
      message: "g0 入围为空：Q 排名不可用（selection 报错或没有合格读数）",
    }, { bestEffort: true })
    throw new Error("g0 入围为空：Q 排名不可用（检查 selection 错误）")
  }
  for (const behaviorId of finalists0) {
    const state = scope0.candidates.get(behaviorId)!
    await confirmOf(scope0, state)
    // g0 定冠军只看 C 终局 ⇒ 公参**可容忍内容级失败**（记 ERR、不产出读数）；预算/授权/
    // 基础设施失败仍 fail closed（`paidStage` 里分类决定，不在这里吞）。
    await publicRefsOf(scope0, state, { tolerateRecoverable: true })
  }
  const confirmed0 = selectionCandidatesOf(scope0, "confirm")
  const ranked0 = rankV3Population({ phase: "confirm", k: population.k, candidates: confirmed0 })
  if (ranked0.errors.length > 0 || ranked0.rankings.length === 0) {
    throw new Error(`g0 C 终局排名不可用：${ranked0.errors.slice(0, 3).join("; ")}`)
  }
  let championArtifact = scope0.candidates.get(ranked0.rankings[0]!.candidateId)!.artifact
  await record([{ kind: "champion", candidateId: championArtifact.behaviorId, generation: 0, reason: "g0 C 终局第一" }])
  const selection0 = confirmPoolOf(scope0, championArtifact.behaviorId, confirmed0)
  let parentIds = selection0.errors.length > 0 || selection0.pool.length === 0 ? finalists0 : [...selection0.pool]
  await paidStage({
    generation: 0,
    stage: "rating",
    candidateId: championArtifact.behaviorId,
  }, () => ports.rate({
    generation: 0,
    artifact: championArtifact,
    opponents: [...roster, ...config.publicOpponents],
    pool: ratingSeedsOf(seedPools, 0),
    gamesPerOpponent: config.crn.gamesPerOpponentPerRound,
    outDir: join(scope0.dir, "rating"),
  }))
  const spent0 = await writeCheckpoint(0, championArtifact, {
    portfolio: championArtifact.portfolio,
    path: championArtifact.portfolio,
    hash: championArtifact.behaviorId,
    phase: "general",
  })
  generations.push({
    generation: 0, stage: "ne", poolId: scope0.pool.id, selected: championArtifact,
    adopted: false, guard: null, children: scope0.candidates.size, parentPool: [...parentIds], spent: spent0,
  })

  /**
   * 「后续无新可保留父代」判据的对照面：**上一代**的父代池与老冠军。
   *
   * 新一代的父代池里出现"既不在上一代池里、也不是上一代冠军"的 ID，才算产生了新的
   * 可保留父代；否则这一代记 `no-new-parents`（沿用旧池继续，不提前终止）。
   */
  let previousParentIds: string[] = [...parentIds]
  let previousChampionId: string = championArtifact.behaviorId

  // ══ 演化代：一代 = 单一阶段；两阶段（全员 Q → 入围者 C）══
  for (let generation = 1; generation <= config.rounds; generation++) {
    const stage = stageOf(population, generation)
    const dir = join(outDir, `g${generation}`)
    await mkdir(dir, { recursive: false })
    const scope = scopeOf(generation, reflectEvidenceSeedsOf(seedPools, generation), dir)

    // 1) 父代先在本代 E_g 上跑 Q（证据写当代 dir，绝不碰 artifact.dir）
    for (const behaviorId of parentIds) {
      const artifact = artifactById.get(behaviorId)
      if (artifact === undefined) continue
      await registerAndQuick(scope, artifact)
    }
    if (!scope.candidates.has(championArtifact.behaviorId)) await registerAndQuick(scope, championArtifact)

    // 2) 产出本代子代（NE = npop；ME ≤2）；子代**只跑 Q**，不立即 confirm
    let childrenCount = 0
    /**
     * 登记一个**已产出**的子代：查重 → 血缘 → TH → 注册 → Q 评测。
     *
     * Q 评测走 `paidStage`：失败即上抛（fail closed），**不会**留下"有血缘、无读数"的候选，
     * 也就不会被 selection 当成可保留父代。
     */
    const admitChild = async (
      artifact: V3PopArtifact,
      lineage: { origin: "crossover" | "mutate" | "metaInject"; parents: readonly string[] },
    ): Promise<void> => {
      childrenCount += 1
      artifactById.set(artifact.behaviorId, artifact)
      await recordLineage(artifact, generation, lineage.origin, lineage.parents)
      if (artifact.thoughtSummary !== undefined) {
        await record([{ kind: "thought-summary", candidateId: artifact.behaviorId, generation, summary: artifact.thoughtSummary }])
      }
      const state: CandidateState = { artifact, quick: null, confirm: null, publicRefs: null }
      scope.candidates.set(artifact.behaviorId, state)
      state.quick = mustSucceed(await paidStage({
        generation,
        stage: "quick-evaluate",
        candidateId: artifact.behaviorId,
      }, () => ports.evaluate({
        generation,
        artifact,
        pool: scope.pool,
        stage: "quick",
        plan: scope.quickPlan,
        trainingGamesTotal: plannedGamesOf(scope.quickPlan),
        outDir: join(cycleDirOf(scope, artifact.behaviorId), "quick"),
      })))
      await recordEvaluation(state.quick, generation, scope.pool.id)
    }

    /** 内容级失败换独立目录重试：首次沿用原路径（生产布局/集成夹具都按它读），重试另开目录 */
    /** 子代查重（与 g0 同口径）：同 ID 已在册 ⇒ 内容级可恢复失败，绝不覆盖已注册状态 */
    const assertFreshChild = (artifact: V3PopArtifact): V3PopArtifact => {
      assertArmArtifact(artifact)
      if (scope.candidates.has(artifact.behaviorId) || artifactById.has(artifact.behaviorId)) {
        throw new V3PopRecoverableError("duplicate-candidate", `子代产出重复行为 ID ${artifact.behaviorId}`)
      }
      return artifact
    }

    let adoptedThisGeneration = false
    if (stage === "ne") {
      const sampleIds = finalistIdsOf(scope, championArtifact.behaviorId)
      const pool = sampleIds.length > 0 ? sampleIds : [...scope.candidates.keys()]
      for (let index = 0; index < population.npop; index++) {
        const indexInPeriod = (generation - 1) % period
        const pc = pcAtOf(population, indexInPeriod * Math.max(1, population.npop) + index, Math.max(1, population.neRounds) * Math.max(1, population.npop))
        const operator = pickOperatorOf(pc, rng())
        const first = scope.candidates.get(pool[index % pool.length]!)!
        const second = scope.candidates.get(pool[(index + 1) % pool.length]!) ?? first
        const crossover = operator === "crossover" && second.artifact.behaviorId !== first.artifact.behaviorId
        const produced = await attemptStage({
          generation,
          slot: `NE 位 ${index}（${crossover ? "crossover" : "mutate"}）`,
          stage: crossover ? "crossover" : "mutate",
          outDir: join(dir, "proposal", `ne-${index}`, crossover ? "crossover" : "mutate"),
          attempts: V3_POP_CHILD_ATTEMPTS_PER_SLOT,
          exhaustionCode: "child-exhausted",
          run: async (attempt) => {
            const base = join(dir, "proposal", `ne-${index}`, crossover ? "crossover" : "mutate")
            const outDir = attemptDirOf(base, attempt)
            return assertFreshChild(crossover
              ? await ports.crossover({
                generation,
                neRound: index + 1,
                parents: [first.artifact, second.artifact],
                parentTrainingDirs: [
                  [...(first.quick?.trainingDirs ?? [])],
                  [...(second.quick?.trainingDirs ?? [])],
                ],
                outDir,
              })
              : await ports.mutate({
                generation,
                neRound: index + 1,
                parent: first.artifact,
                trainingDirs: [...(first.quick?.trainingDirs ?? [])],
                outDir,
              }))
          },
        })
        if (!produced.ok) continue
        await admitChild(produced.value, crossover
          ? { origin: "crossover", parents: [first.artifact.behaviorId, second.artifact.behaviorId] }
          : { origin: "mutate", parents: [first.artifact.behaviorId] })
      }
    } else {
      // ME 第一步：只诊断；失败（内容级）记 ERR 后按固定次数重试，耗尽则**本代不出子代**
      // ——不拿一个伪造/空的诊断继续注入。
      const insightAttempt = await attemptStage({
        generation,
        slot: "ME1 诊断",
        stage: "me-insight",
        outDir: join(dir, "me", "insight"),
        attempts: V3_POP_CHILD_ATTEMPTS_PER_SLOT,
        exhaustionCode: "me-insight-exhausted",
        run: async (attempt) => {
          const modelView = historyForModel({
            history,
            generation,
            ...(input.includeMechanismTelemetry === true ? { includeMechanismTelemetry: true } : {}),
          })
          return ports.metaInsight({
            generation,
            history,
            modelSection: modelView.section,
            withheld: modelView.withheld,
            outDir: attemptDirOf(join(dir, "me", "insight"), attempt),
          })
        },
      })
      if (insightAttempt.ok) {
        const injectBaseDir = join(dir, "me", "inject")
        const retained: V3PopArtifact[] = []
        const retainedIds = new Set<string>()
        const tryRetain = (candidate: V3PopArtifact): V3PopRecoverableError | null => {
          if (retained.length >= V3_ME_MAX_CHILDREN) return null
          try {
            if (retainedIds.has(candidate.behaviorId)) {
              return new V3PopRecoverableError("duplicate-child", `子代产出重复行为 ID ${candidate.behaviorId}`)
            }
            const fresh = assertFreshChild(candidate)
            retainedIds.add(fresh.behaviorId)
            retained.push(fresh)
            return null
          } catch (error) {
            if (error instanceof V3PopRecoverableError) return error
            throw error
          }
        }
        let lastClassification: V3PopErrorClassification | null = null
        for (let attempt = 1; attempt <= V3_POP_CHILD_ATTEMPTS_PER_SLOT && retained.length < V3_ME_MAX_CHILDREN; attempt++) {
          const needed = Math.max(1, V3_ME_MAX_CHILDREN - retained.length) as 1 | 2
          const attemptDir = attemptDirOf(injectBaseDir, attempt)
          try {
            const injected = await ports.metaInject({
              generation,
              insight: insightAttempt.value,
              ownFaces,
              best: championArtifact,
              count: needed,
              outDir: attemptDir,
            })
            if (injected.length === 0) {
              throw new V3PopRecoverableError("empty-children", "metaInject 未产出任何子代")
            }
            let firstDup: V3PopRecoverableError | null = null
            for (const artifact of injected) {
              const dup = tryRetain(artifact)
              if (dup !== null && firstDup === null) firstDup = dup
            }
            if (retained.length < V3_ME_MAX_CHILDREN && firstDup !== null) {
              throw firstDup
            }
          } catch (error) {
            await persistFailureTranscript(error, attemptDir)
            const classification = classifyV3PopError(error)
            lastClassification = classification
            if (classification.disposition === "fatal") {
              await recordError({
                generation,
                stage: "me-inject",
                candidateId: null,
                code: classification.code,
                message: `ME2 注入: fatal（attempt ${attempt}/${V3_POP_CHILD_ATTEMPTS_PER_SLOT}，${classification.basis}）：${classification.message}`,
              }, { bestEffort: true })
              throw error
            }
            const partials = (error as { partialArtifacts?: unknown }).partialArtifacts
            if (Array.isArray(partials)) {
              for (const raw of partials) {
                if (raw !== null && typeof raw === "object" && "behaviorId" in raw) {
                  tryRetain(raw as V3PopArtifact)
                }
              }
            }
            await recordError({
              generation,
              stage: "me-inject",
              candidateId: null,
              code: classification.code,
              message: `ME2 注入: 可恢复（attempt ${attempt}/${V3_POP_CHILD_ATTEMPTS_PER_SLOT}，${classification.basis}，已保留 ${retained.length}/${V3_ME_MAX_CHILDREN}）：${classification.message}`,
            })
          }
        }
        if (retained.length === V3_ME_MAX_CHILDREN || (input.allowPartialMe2Admission === true && retained.length > 0)) {
          for (const artifact of retained.slice(0, V3_ME_MAX_CHILDREN)) {
            await admitChild(artifact, { origin: "metaInject", parents: [championArtifact.behaviorId] })
          }
        } else {
          await recordError({
            generation,
            stage: "me-inject",
            candidateId: null,
            code: "me-inject-exhausted",
            message: `ME2 注入: 可恢复失败在 ${V3_POP_CHILD_ATTEMPTS_PER_SLOT} 次尝试内未凑齐 ${V3_ME_MAX_CHILDREN} 棵（已保留 ${retained.length}，末次 ${lastClassification?.code ?? "insufficient-children"}）；跳过这一位，本代继续`,
          })
        }
      }
    }

    // 3) 两阶段：全员 Q 跑完 → 入围 = Top-2 + 异构槽（≤K）+ 老冠军（无条件）
    const finalistIds = finalistIdsOf(scope, championArtifact.behaviorId)
    if (finalistIds.length === 0) {
      await recordError({ generation, stage: "selection", code: "empty-finalists", message: "Q 排名不可用，保留上一代父代池" })
    } else {
      for (const behaviorId of finalistIds) {
        const state = scope.candidates.get(behaviorId)
        if (state === undefined) continue
        await confirmOf(scope, state)
        // 进化代的公参**不容忍**：它直接决定采纳判决，缺读数会让判决退化成保父
        requireReading(await publicRefsOf(scope, state), `g${generation} 的 ${behaviorId} 公参`)
      }
      // 4) C 终局定序选池（预算上界：每代 K+1，g0 为 K）
      const selection = confirmPoolOf(scope, championArtifact.behaviorId)
      if (selection.errors.length === 0 && selection.pool.length > 0) {
        parentIds = [...selection.pool]
      } else {
        await recordError({
          generation, stage: "selection", code: "selection-rejected",
          message: selection.errors.slice(0, 3).join("; ") || "pool 为空",
        })
      }
      // 5) 冠军判决：挑战者 = C 终局最强的非冠军
      const challengerId = confirmRankingOf(scope).find((row) => row.candidateId !== championArtifact.behaviorId)?.candidateId
      if (challengerId !== undefined) {
        const gate = await judgeChallenge(scope, scope.candidates.get(championArtifact.behaviorId)!, scope.candidates.get(challengerId)!)
        lastGate = gate
        if (gate.decision === "adopt") {
          championArtifact = scope.candidates.get(challengerId)!.artifact
          adoptedThisGeneration = true
          await record([{ kind: "champion", candidateId: championArtifact.behaviorId, generation, reason: `g${generation} adopted` }])
        }
      }
    }

    // 5b) 「后续无新可保留父代」：本代没有产生**新的**可保留父代时记 ERR 并沿用旧父代池。
    //     不提前终止：checkpoint g0..g<rounds> 必须齐全（v3-postfreeze 硬约束），
    //     代数由 config.rounds 硬上界，天然有界，不存在无限循环。
    const freshParentIds = parentIds.filter((id) => !previousParentIds.includes(id) && id !== previousChampionId)
    if (freshParentIds.length === 0) {
      await recordError({
        generation,
        stage: "cycle",
        code: "no-new-parents",
        message: `本代没有新的可保留父代（子代 ${childrenCount} 个，采纳=${adoptedThisGeneration}）；沿用上一代父代池`,
      })
    }
    previousParentIds = [...parentIds]
    previousChampionId = championArtifact.behaviorId

    // 6) 先定身份 →（周期末/末代）刷新并评**真实发布版** → 含评级成本的 checkpoint
    let rated: { portfolio: string; path?: string; hash?: string; phase: "general" | "published" } = {
      portfolio: championArtifact.portfolio,
      // General 同理：路径/指纹就取 portfolio 与 behaviorId，checkpoint 不留空让 H 猜
      path: championArtifact.portfolio,
      hash: championArtifact.behaviorId,
      phase: "general",
    }
    if (isPeriodEnd(generation)) {
      const refreshed = mustSucceed(await paidStage({
        generation,
        stage: "refresh-singles",
        candidateId: championArtifact.behaviorId,
      }, () => ports.refreshSingles({ generation, general: championArtifact, outDir: join(dir, "singles") })))
      const publishedArtifact: V3PopArtifact = {
        ...championArtifact,
        behaviorId: refreshed.behaviorId,
        portfolio: refreshed.path ?? refreshed.portfolio,
        dir: join(dir, "singles"),
      }
      // 旧单测夹具只返回 portfolio + behaviorId：不隐式增加付费对局。生产 actor 自描述
      // path + hash，缺省复用现有 evaluate；显式 evaluatePublished 则始终优先。
      const evaluatePublished = ports.evaluatePublished ?? (refreshed.path !== undefined && refreshed.hash !== undefined
        ? (request: Parameters<NonNullable<V3PopPorts["evaluatePublished"]>>[0]) => ports.evaluate({
            generation: request.generation,
            artifact: request.artifact,
            pool: request.pool,
            // 现有生产 evaluate 的 quick 入口接受一份完整显式计划；这里跑的是完整 C 种子，
            // stage 只沿用传输标签，不参与下面的 CRN 判决，也不是 Q 快筛选池。
            stage: "quick",
            plan: request.plan,
            trainingGamesTotal: request.trainingGamesTotal,
            outDir: request.outDir,
          })
        : undefined)
      let publishRefreshed = false
      if (evaluatePublished === undefined) {
        await recordError({
          generation,
          stage: "refresh-singles",
          candidateId: refreshed.behaviorId,
          code: "singles-validation-skipped-legacy-port",
          message: "未提供发布版验证端口，且刷新产物没有自描述路径与指纹；按旧兼容口径直接采纳组合包，本周期不新增验证对局",
        })
        published = refreshed
        publishRefreshed = true
      } else {
        const championState = scope.candidates.get(championArtifact.behaviorId)
        if (championState === undefined) throw new Error("内部不变量：周期末 champion 不在当代候选状态中")
        const championConfirm = await confirmOf(scope, championState)
        const fullPlan = gameAllocationOf({ roster, rawSeeds: scope.pool.rawSeeds, totalGames: confirmGames })
        const publishedResult = mustSucceed(await paidStage({
          generation,
          stage: "singles-crn-evaluate",
          candidateId: refreshed.behaviorId,
        }, () => evaluatePublished({
          generation,
          artifact: publishedArtifact,
          champion: championArtifact,
          pool: scope.pool,
          plan: fullPlan,
          trainingGamesTotal: plannedGamesOf(fullPlan),
          outDir: join(dir, "singles-validation", "published"),
        })))
        if (publishedResult.behaviorId !== refreshed.behaviorId) {
          throw new Error(`发布版验证身份不一致：刷新=${refreshed.behaviorId}，读数=${publishedResult.behaviorId}`)
        }
        const gate = judgeV3SinglesRefresh({ opponents: roster, champion: championConfirm, published: publishedResult })
        if (gate.adopt) {
          published = refreshed
          publishRefreshed = true
        } else {
          await recordError({
            generation,
            stage: "refresh-singles",
            candidateId: refreshed.behaviorId,
            code: "singles-rejected-keep-general",
            message: `同种子 CRN 验证未通过（${gate.guard ?? "unknown"}），保留纯 General：${gate.reason}`,
          })
          published = {
            portfolio: championArtifact.portfolio,
            behaviorId: championArtifact.behaviorId,
            path: championArtifact.portfolio,
            hash: championArtifact.behaviorId,
          }
        }
      }
      if (publishRefreshed && published !== null) {
        rated = {
          portfolio: published.portfolio,
          phase: "published",
          path: published.path ?? published.portfolio,
          hash: published.hash ?? published.behaviorId,
        }
      }
    }
    await paidStage({
      generation,
      stage: "rating",
      candidateId: championArtifact.behaviorId,
    }, () => ports.rate({
      generation,
      artifact: championArtifact,
      opponents: [...roster, ...config.publicOpponents],
      pool: ratingSeedsOf(seedPools, generation),
      gamesPerOpponent: config.crn.gamesPerOpponentPerRound,
      ...(rated.phase === "published" ? { published: rated } : {}),
      outDir: join(dir, "rating"),
    }))
    const spent = await writeCheckpoint(generation, championArtifact, rated)
    generations.push({
      generation,
      stage,
      poolId: scope.pool.id,
      selected: championArtifact,
      adopted: adoptedThisGeneration,
      guard: currentGuardOf(),
      children: childrenCount,
      parentPool: [...parentIds],
      spent,
    })
  }

  return { checkpoints, generations, selected: championArtifact, history, lastGate, published }
}
