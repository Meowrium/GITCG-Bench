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
 * evolution/v3-population-games — 小种群（V3-Me）的**真实对局适配器**。
 *
 * 只做「把调度给定的显式计划跑成真实对局，并给出**冻结指标集**读数」这一件事。
 * 预算账本、同构比较、门判决、算子概率都不在这里。
 *
 * ## 口径（改动前必须先与调度/配置侧对齐）
 *
 * 1. **计划即真值**：`plan` 逐项 `{ opponentId, seeds }`，每 seed 两座 ⇒ 场数
 *    `2 × Σ|seeds|`，必须等于 `trainingGamesTotal`（不等即抛）。
 * 2. **quick 全量 / confirm 仅增量**：confirm 计划与 `previousQuick` 的
 *    `(opponentId, seed, planSide)` 键集零重叠；重叠即抛。
 * 3. **C 是终计数**：本模块不扩张计划；Q+C 合并归调度。
 * 4. **池身份强校验**：`evaluate`/`evaluatePublic` 只接受 `role === "evidence"`
 *    **且** `round === generation`；`rate` 只接受 `role === "rating"`。
 *    **不是**「与 config 里那个池属性一致就放行」——真 V/H 池传给训练入口即拒。
 * 5. **F 来自真实证据装载**：每次评测后对**本次真实训练目录**（confirm 时 =
 *    `previousQuick ∪ 本次`）跑 `loadV3EvolutionEvidence`，给出每个预注册指标的
 *    measured / unavailable / measurableRate / mean / auc。**缺失写 null，绝不补 0**；
 *    Q+C **不做两个均值的盲平均**，而是对**并集重算**（分母 = 实测条数）。
 * 6. **公共参照真名落盘**：`evaluatePublic` 用 `publicOpponents` + `roster:"public"`，
 *    `games: []` / `trainingDirs: []`，不挪用训练配额。
 * 7. **生产必须预留**：`reserve` 缺省即抛；测试显式传 no-op stub。
 * 8. **目录叶子名跨 stage 唯一**：`quick-train-<opponentId>` 等；
 *    `<stage>/<opponentId>` 会让跨 stage 叶子 basename 相同，装载侧判 duplicate。
 * 9. **显式 gameVersion / deckCode**：不透传就会被适配器静默回落最新版。
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { GameData, Version } from "@gi-tcg/core"
import type { SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"
import { v3ConfigRunIdentityOf, type V3ConfigV1, type V3OpponentV1 } from "./v3-config.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { populationExpressionIssues } from "./v4-population-gate.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import { turnSolverOfRunConfig } from "./v4-launch-plan.js"
import { loadV3EvolutionEvidence, type LoadV3EvolutionEvidenceResult } from "./v3-evolution-loader.js"
import { summarizeV3RunDirsMechanismTelemetry } from "./v3-mechanism-telemetry.js"
import {
  runV3Games,
  type V3GamesResult,
  type V3OpponentSpec,
  type V3ScheduleEntry,
} from "./v3-games.js"
import {
  holdReservationOf,
  reasonOf,
  settleReservationOf,
  type V3GamesReserve,
} from "./v3-games-ports.js"
import type {
  V3PopArtifact,
  V3PopGame,
  V3PopGameRequest,
  V3PopMetrics,
  V3PopResult,
} from "./v3-population-cycle.js"

/** 各 stage 的落盘叶子前缀（必须彼此不同：装载侧按 basename 判组） */
export const V3_POP_RUN_DIRS = {
  quick: "quick-train",
  confirm: "confirm-train",
  public: "public-train",
  rating: "rating-train",
} as const

export interface V3PopulationGamesOptions {
  /** Registered V3 control: keep archived independent V3 rating semantics unchanged. */
  strictV3Control?: boolean
  /**
   * **生产必填**：调用前预留场数的预算钩子（单位 = 场），返回可结算句柄。
   *
   * 语义与 `v3-games-ports.ts` 的 `V3GamesReserve` 同源：先预留、**跑完按实际完成场数核销**；
   * 失败保守 hold 到预留上界（批量是并发的，失败瞬间仍有局在飞，释放会把它们一起退掉）。
   * 缺省即抛；返回 `void` 视为无账本夹具（离线兼容），此时不结算。
   */
  reserve: V3GamesReserve
  data?: GameData
  onGameDone?: (line: string) => void
  /** 证据装载器（缺省 = 真实实现；仅测试可在无盘环境替换） */
  loadEvidence?: typeof loadV3EvolutionEvidence
  /** trace 签名模式覆写（缺省取 `config.traceSignatures`，均未设时为 `"full"`） */
  traceSignatures?: "full" | "lean"
  /** Opt-in：评测后从本侧 state log 提取领域无关路线签名与机制摘要（缺省 false） */
  includeMechanismTelemetry?: boolean
}

export interface V3PopulationGamePorts {
  evaluate(input: {
    generation: number
    artifact: V3PopArtifact
    pool: SeedPoolV1
    stage: "quick" | "confirm"
    plan: readonly V3PopGameRequest[]
    previousQuick?: V3PopResult
    trainingGamesTotal: number
    outDir: string
  }): Promise<V3PopResult>
  evaluatePublic(input: {
    generation: number
    artifact: V3PopArtifact
    opponents: readonly V3OpponentV1[]
    pool: SeedPoolV1
    gamesPerOpponent: number
    outDir: string
  }): Promise<V3PopResult>
  rate(input: {
    published?: { portfolio: string; path?: string; hash?: string }
    generation: number
    artifact: V3PopArtifact
    opponents: readonly V3OpponentV1[]
    pool: SeedPoolV1
    gamesPerOpponent: number
    outDir: string
  }): Promise<void>
}

function gameKeyOf(game: Pick<V3PopGame, "opponentId" | "seed" | "planSide">): string {
  return `${game.opponentId}|${game.seed}|${game.planSide}`
}

function plannedMatchesOf(plan: readonly V3PopGameRequest[]): number {
  return plan.reduce((sum, item) => sum + item.seeds.length * 2, 0)
}

/** runV3Games 读数 → 调度要求的扁平终局行 */
function popGamesOf(result: V3GamesResult): V3PopGame[] {
  const games: V3PopGame[] = []
  for (const contest of result.contests) {
    for (const row of contest.pairedRows) {
      for (const seat of [row.side0, row.side1]) {
        games.push({
          opponentId: row.opponentId,
          seed: row.seed,
          planSide: seat.planSide,
          winner: seat.winner,
          rounds: seat.rounds,
        })
      }
    }
  }
  return games
}

export interface V3SummaryFallbackSource {
  readonly games?: number
  readonly fallbackRate?: number
  readonly actionDecisionCounts?: {
    readonly total: number
    readonly fallback: number
  }
}

/**
 * Aggregate effective fallback rate from batch summary.json payloads.
 * Uses action-decision counts when all contributing summaries provide them;
 * otherwise computes the game-weighted mean of finite `fallbackRate` values.
 * Returns null when no games/decisions are available (never fabricates 0).
 */
export function fallbackRateOfSummaries(
  summaries: readonly V3SummaryFallbackSource[],
): number | null {
  if (summaries.length === 0) return null
  const allHaveActionCounts = summaries.every(
    (s) => s.actionDecisionCounts !== undefined
      && Number.isFinite(s.actionDecisionCounts.total)
      && Number.isFinite(s.actionDecisionCounts.fallback),
  )
  if (allHaveActionCounts) {
    let total = 0
    let fallback = 0
    for (const s of summaries) {
      total += s.actionDecisionCounts!.total
      fallback += s.actionDecisionCounts!.fallback
    }
    return total > 0 ? fallback / total : null
  }
  let weightedSum = 0
  let totalWeight = 0
  for (const s of summaries) {
    const rate = s.fallbackRate
    const weight = s.games
    if (
      typeof rate === "number" && Number.isFinite(rate)
      && typeof weight === "number" && Number.isFinite(weight) && weight > 0
    ) {
      weightedSum += rate * weight
      totalWeight += weight
    }
  }
  return totalWeight > 0 ? weightedSum / totalWeight : null
}

async function readRunSummaryFallback(runDir: string): Promise<V3SummaryFallbackSource | null> {
  try {
    const raw = JSON.parse(await readFile(join(runDir, "summary.json"), "utf-8")) as V3SummaryFallbackSource
    return raw && typeof raw === "object" ? raw : null
  } catch {
    return null
  }
}

/**
 * 证据装载结果 → 扁平指标读数（`V3PopMetrics` 只能是标量表）。
 * **缺失写 null**（`status !== "measured"` / 无样本 ⇒ null），绝不补 0。
 */
export function metricsOfEvidence(
  evidence: LoadV3EvolutionEvidenceResult,
  games: readonly V3PopGame[],
  fallbackRate: number | null = null,
): V3PopMetrics {
  const out: Record<string, number | string | null> = {}
  out.games = games.length
  out.fallbackRate = fallbackRate
  out.reportMetricSetId = evidence.metricSetId
  out.reportPoolId = evidence.poolId
  out.reportMeasured = evidence.report.coverage.measured
  out.reportUnavailable = evidence.report.coverage.unavailable
  for (const entry of evidence.report.metrics) {
    const prefix = entry.id
    out[`${prefix}.status`] = entry.status
    out[`${prefix}.measured`] = entry.coverage.measured
    out[`${prefix}.unavailable`] = entry.coverage.unavailable
    out[`${prefix}.measurableRate`] = entry.coverage.measurableRate
    out[`${prefix}.mean`] = entry.distribution.mean ?? null
    out[`${prefix}.n`] = entry.distribution.measuredN
    out[`${prefix}.auc`] = entry.auc.estimate ?? null
    // 缺失原因显式落键（不把"为什么没测到"藏起来）
    const reason = Object.keys(entry.coverage.unavailableByReason)[0]
    out[`${prefix}.unavailableReason`] = reason ?? null
  }
  return out
}

function specOf(opponent: V3OpponentV1, workspaceRoot: string): V3OpponentSpec {
  return {
    id: opponent.id,
    deckCode: opponent.deckCode,
    planPath: resolve(workspaceRoot, opponent.planPath),
    planId: opponent.planId,
    ...(opponent.planSha256 !== undefined ? { planSha256: opponent.planSha256 } : {}),
  }
}

function assertPoolForTraining(pool: SeedPoolV1, generation: number, port: "evaluate" | "evaluatePublic"): void {
  if (pool.role === "heldout") {
    throw new Error(`H 池（${pool.id}）没有 ${port} 入口——留出池只服务一次性最终分析`)
  }
  if (pool.role !== "evidence") {
    throw new Error(`${port} 只接受证据池（E_r），收到 ${pool.id}（${pool.role}）`)
  }
  if (pool.round !== generation) {
    throw new Error(`${port} 的代次必须等于 generation（池 ${pool.id} round=${String(pool.round)}，generation=${generation}）`)
  }
}

function assertPoolForRating(pool: SeedPoolV1): void {
  if (pool.role === "heldout") {
    throw new Error(`H 池（${pool.id}）没有 rate 入口——留出池只服务一次性最终分析`)
  }
  if (pool.role !== "rating") {
    throw new Error(`rate 只接受评级池（V_r），收到 ${pool.id}（${pool.role}）`)
  }
}

/**
 * 建端口。参数对齐 CLI：**直接给完整 config** + workspaceRoot / seedPools / reserve。
 * `artifact.portfolio` 是**真实文件路径**（相对 workspaceRoot 解析）。
 */
export function createV3PopulationGamePorts(input: {
  workspaceRoot: string
  config: V3ConfigV1
  seedPools: SeedPoolsV1
  /**
   * 训练 roster（CLI 显式传入）。虽然 `config.evolutionOpponents` 可派生，
   * 仍保留显式入参：CLI 可能只跑其中一部分，派生会静默扩大评测面。
   */
  trainingOpponents: readonly V3OpponentV1[]
  options: V3PopulationGamesOptions
}): V3PopulationGamePorts {
  const { workspaceRoot, config, seedPools: seedPoolsConfig, options } = input
  if (options.reserve === undefined) {
    throw new Error("v3-population-games: 生产必须注入 reserve（调用前预留场数）；测试请显式传 no-op stub")
  }
  const reserve = options.reserve
  const traceSignatures = options.traceSignatures ?? config.traceSignatures
  const loadEvidence = options.loadEvidence ?? loadV3EvolutionEvidence
  const gameVersion = config.gameVersion as Version
  const deckCode = config.deckCode
  const metricSetPath = resolve(workspaceRoot, config.metrics.setPath)
  const seedPoolsPath = resolve(workspaceRoot, config.seedPoolsPath)
  const trainingById = new Map(input.trainingOpponents.map((opponent) => [opponent.id, opponent]))

  const opponentOf = (id: string): V3OpponentV1 => {
    const opponent = trainingById.get(id)
    if (opponent === undefined) throw new Error(`v3-population-games: 训练 roster 里没有对手 ${id}`)
    return opponent
  }
  const checkedPoolOf = (pool: SeedPoolV1): SeedPoolV1 => {
    const known = seedPoolsConfig.pools.find((item) => item.id === pool.id)
    if (known === undefined) throw new Error(`v3-population-games: seedPools 里没有池 ${pool.id}`)
    if (known.role !== pool.role || known.round !== pool.round) {
      throw new Error(`v3-population-games: 池 ${pool.id} 的角色/代次与 seedPools 不一致`)
    }
    return known
  }
  const portfolioPathOf = (artifact: V3PopArtifact): string => resolve(workspaceRoot, artifact.portfolio)

  /** 跑一组计划（两座）；显式带 gameVersion / deckCode */
  async function play(input: {
    artifact: V3PopArtifact
    pool: SeedPoolV1
    roster: "evolution" | "public"
    opponents: readonly V3OpponentV1[]
    plan: readonly V3PopGameRequest[]
    dirPrefix: string
    runRoot: string
    games: number
  }): Promise<V3GamesResult> {
    const schedule: V3ScheduleEntry[] = input.plan.map((item) => ({
      groupId: `${input.dirPrefix}-${item.opponentId}`,
      roster: input.roster,
      opponentId: item.opponentId,
      poolId: input.pool.id,
      rawSeeds: item.seeds,
    }))
    const specs = input.opponents.map((opponent) => specOf(opponent, workspaceRoot))
    // 外层计费：先预留，**跑完按实际完成场数结算**；失败保守 hold（并发失败不释放在飞局）
    const reservation = await reserve(input.games)
    try {
      const result = await runV3Games(
        {
          candidate: { id: "candidate", portfolioPath: portfolioPathOf(input.artifact) },
          evolutionOpponents: input.roster === "evolution" ? specs : [],
          publicOpponents: input.roster === "public" ? specs : [],
          schedule,
          seedPools: seedPoolsConfig,
          poolRoots: { [input.pool.id]: input.runRoot },
          gameVersion,
          deckCode,
          turnSolver: turnSolverOfRunConfig(v3ConfigRunIdentityOf(config)),
          ...(traceSignatures !== undefined ? { traceSignatures } : {}),
        },
        {
          reservationMatches: input.games,
          ...(options.data !== undefined ? { data: options.data } : {}),
          ...(options.onGameDone !== undefined ? { onGameDone: options.onGameDone } : {}),
        },
      )
      await settleReservationOf(reservation, result.billedMatches)
      return result
    } catch (error) {
      await holdReservationOf(reservation, reasonOf(error))
      throw error
    }
  }

  /** 对给定训练目录跑冻结指标集（真实证据装载；缺失写 null） */
  async function evidenceMetricsOf(input: {
    runDirs: readonly string[]
    generation: number
    games: readonly V3PopGame[]
    summaries?: ReadonlyMap<string, V3SummaryFallbackSource>
  }): Promise<V3PopMetrics> {
    const evidence = await loadEvidence({
      runDirs: input.runDirs,
      // 文件序 = 角色序：候选侧恒为 `plan_*`（= 0）；座位由记录里的 planSide 给出
      side: 0,
      round: input.generation,
      seedPoolsPath,
      metricSetPath,
      metricIds: [...config.metrics.metricIds],
    })
    if (evidence.errors.length) throw new Error(`invalid population training evidence: ${evidence.errors.join("; ")}`)
    const summarySources: V3SummaryFallbackSource[] = []
    for (const dir of input.runDirs) {
      const fromMemory = input.summaries?.get(dir)
      if (fromMemory !== undefined) {
        summarySources.push(fromMemory)
      } else {
        const fromDisk = await readRunSummaryFallback(dir)
        if (fromDisk !== null) summarySources.push(fromDisk)
      }
    }
    const fallbackRate = fallbackRateOfSummaries(summarySources)
    return metricsOfEvidence(evidence, input.games, fallbackRate)
  }

  return {
    async evaluate(input) {
      const planned = plannedMatchesOf(input.plan)
      if (planned !== input.trainingGamesTotal) {
        throw new Error(
          `v3-population-games: 计划场数 ${planned} ≠ trainingGamesTotal ${input.trainingGamesTotal}`
          + "——账实不符会污染最坏上限核算",
        )
      }
      if (input.plan.length === 0) throw new Error("v3-population-games: 计划为空")
      assertPoolForTraining(input.pool, input.generation, "evaluate")
      if (input.stage === "confirm" && input.previousQuick === undefined) {
        throw new Error("v3-population-games: confirm 阶段必须带 previousQuick 才能核对增量")
      }
      if (input.stage === "confirm") {
        const done = new Set(input.previousQuick!.games.map(gameKeyOf))
        const overlap = input.plan.flatMap((item) => item.seeds.flatMap((seed) => ([0, 1] as const).map((planSide) => ({
          opponentId: item.opponentId,
          seed,
          planSide,
        })))).filter((game) => done.has(gameKeyOf(game)))
        if (overlap.length > 0) {
          throw new Error(
            `v3-population-games: confirm 计划与 previousQuick 重叠 ${overlap.length} 场`
            + `（例：${gameKeyOf(overlap[0]!)}）——增量必须零重叠，否则会重复计数`,
          )
        }
      }

      const pool = checkedPoolOf(input.pool)
      const opponents = [...new Set(input.plan.map((item) => item.opponentId))].sort().map(opponentOf)
      const result = await play({
        artifact: input.artifact,
        pool,
        roster: "evolution",
        opponents,
        plan: input.plan,
        dirPrefix: V3_POP_RUN_DIRS[input.stage],
        runRoot: input.outDir,
        games: planned,
      })
      const games = popGamesOf(result)
      const stageDirs = result.contests.map((contest) => contest.runDir)
      // Q+C 合并：对并集**重算**（不是两个均值做平均）
      const mergedDirs = input.stage === "confirm"
        ? [...new Set([...input.previousQuick!.trainingDirs, ...stageDirs])]
        : stageDirs
      const mergedGames = input.stage === "confirm"
        ? [...input.previousQuick!.games, ...games]
        : games
      const metrics = await evidenceMetricsOf({
        runDirs: mergedDirs,
        generation: input.generation,
        games: mergedGames,
        summaries: new Map(result.contests.map((contest) => [contest.runDir, contest.summary])),
      })
      const telemetry = options.includeMechanismTelemetry === true
        ? await summarizeV3RunDirsMechanismTelemetry(mergedDirs, options.data)
        : null
      return {
        behaviorId: input.artifact.behaviorId,
        stage: input.stage,
        opponentIds: [...new Set(input.plan.map((item) => item.opponentId))].sort(),
        games,
        trainingDirs: stageDirs,
        metrics,
        ...(telemetry !== null ? { routeSignature: telemetry.routeSignature, mechanismSummary: telemetry.mechanismSummary } : {}),
      }
    },

    async evaluatePublic(input) {
      assertPoolForTraining(input.pool, input.generation, "evaluatePublic")
      if (input.gamesPerOpponent < 2 || input.gamesPerOpponent % 2 !== 0) {
        throw new Error(`v3-population-games: gamesPerOpponent 必须是 ≥2 的偶数（实为 ${input.gamesPerOpponent}）`)
      }
      if (input.opponents.length === 0) throw new Error("v3-population-games: evaluatePublic 至少需要 1 个公共参照")
      const pool = checkedPoolOf(input.pool)
      const seeds = pool.rawSeeds.slice(0, input.gamesPerOpponent / 2)
      if (seeds.length < input.gamesPerOpponent / 2) {
        throw new Error(
          `v3-population-games: 池 ${pool.id} 只有 ${pool.rawSeeds.length} 个 raw seed，`
          + `不足每参照所需的 ${input.gamesPerOpponent / 2} 个`,
        )
      }
      const plan = input.opponents.map((opponent) => ({ opponentId: opponent.id, seeds }))
      const games = plan.reduce((sum, item) => sum + item.seeds.length * 2, 0)
      // 公共参照**真名**落盘（roster: "public"）
      const result = await play({
        artifact: input.artifact,
        pool,
        roster: "public",
        opponents: input.opponents,
        plan,
        dirPrefix: V3_POP_RUN_DIRS.public,
        runRoot: input.outDir,
        games,
      })
      const publicGames = popGamesOf(result)
      const metrics = await evidenceMetricsOf({
        runDirs: result.contests.map((contest) => contest.runDir),
        generation: input.generation,
        games: publicGames,
        summaries: new Map(result.contests.map((contest) => [contest.runDir, contest.summary])),
      })
      return {
        behaviorId: input.artifact.behaviorId,
        stage: "confirm",
        opponentIds: [...input.opponents.map((opponent) => opponent.id)].sort(),
        games: [],
        trainingDirs: [],
        metrics,
        publicGames,
      }
    },

    async rate(input) {
      assertPoolForRating(input.pool)
      // V_r 的代次必须**等于本代** generation：不接受其它代的评级池
      // （那不是本代的评级读数；累积口径也不允许拿 V_{r'} 冒充 V_r）
      if (input.pool.round !== input.generation) {
        throw new Error(
          `rate: 评级池 ${input.pool.id} 的代次必须等于 generation`
          + `（pool.round=${String(input.pool.round)}，generation=${input.generation}）`,
        )
      }
      if (input.gamesPerOpponent < 2 || input.gamesPerOpponent % 2 !== 0) {
        throw new Error(`v3-population-games: gamesPerOpponent 必须是 ≥2 的偶数（实为 ${input.gamesPerOpponent}）`)
      }
      if (input.opponents.length === 0) throw new Error("v3-population-games: rate 至少需要 1 个对手")
      const pool = checkedPoolOf(input.pool)
      const seeds = pool.rawSeeds.slice(0, input.gamesPerOpponent / 2)
      if (seeds.length < input.gamesPerOpponent / 2) {
        throw new Error(
          `v3-population-games: 池 ${pool.id} 只有 ${pool.rawSeeds.length} 个 raw seed，`
          + `不足每对手所需的 ${input.gamesPerOpponent / 2} 个`,
        )
      }
      // **roster 分开**：训练对手走 evolution、公参走 public，绝不把训练对手标成 public
      const trainSide: V3OpponentV1[] = []
      const publicSide: V3OpponentV1[] = []
      for (const opponent of input.opponents) {
        if (trainingById.has(opponent.id)) trainSide.push(opponent)
        else if (config.publicOpponents.some((item) => item.id === opponent.id)) publicSide.push(opponent)
        else throw new Error(`rate: 对手 ${opponent.id} 既不在训练 roster 也不在公共参照里`)
      }
      let ratedArtifact = input.artifact
      // Only the new comparison changes this path. Its checkpoint identifies the complete
      // published portfolio, so both rosters must play that portfolio, not its General parent.
      if (input.published && (options.strictV3Control || config.arm === "v4-me-mental")) {
        const path = resolve(workspaceRoot, input.published.portfolio)
        const pf = (await loadPortfolioWithValidation(path)).portfolio
        const layers = [{ route: "general", plan: pf.general }, ...pf.singles.map(s => ({ route: `single:${s.label}`, plan: s.plan }))]
        const issues = layers.flatMap(l => populationExpressionIssues(l.plan, config, options.strictV3Control, l.route === "general"))
        const identity = v3ConfigRunIdentityOf(config)
        const publishedId = behaviorIdOf(layers, identity)
        if (issues.length || !pf.singles.length || input.published.hash !== publishedId ||
          (input.published.path !== undefined && resolve(workspaceRoot, input.published.path) !== path) ||
          behaviorIdOf([{ route: "general", plan: pf.general }], identity) !== input.artifact.behaviorId) {
          throw new Error(`rating: published portfolio does not match checkpoint / champion identity: ${issues.join("; ")}`)
        }
        ratedArtifact = { ...input.artifact, portfolio: path, behaviorId: publishedId, plan: pf.general }
      }
      const runRoster = async (roster: "evolution" | "public", rosterOpponents: readonly V3OpponentV1[]) => {
        if (rosterOpponents.length === 0) return
        const plan = rosterOpponents.map((opponent) => ({ opponentId: opponent.id, seeds }))
        const games = plan.reduce((sum, item) => sum + item.seeds.length * 2, 0)
        await play({
          artifact: ratedArtifact,
          pool,
          roster,
          opponents: rosterOpponents,
          plan,
          dirPrefix: roster === "evolution" ? V3_POP_RUN_DIRS.rating : "rating-public",
          runRoot: input.outDir,
          games,
        })
      }
      // 评级读数不回灌：只跑、只记账
      await runRoster("evolution", trainSide)
      await runRoster("public", publicSide)
    },
  }
}

/** 公共参照名单（config 直出；供 CLI 组装 evaluatePublic / rate 的对手） */
export function v3PublicOpponentsOf(config: V3ConfigV1): readonly V3OpponentV1[] {
  return [...config.publicOpponents]
}
