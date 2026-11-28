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
 * G3：seed 描述性稳健性。
 *
 * 本模块只做描述性读数：逐 seed cluster 的胜率曲线、按 matchup / seat 分层的
 * q10 / q90、样本量与 n/a。它**不**估计方差成分（seed 主效应、plan×seed 交互），
 * **不**声称“实力稳定”，**不**实现 μ−λσ 排名，也**不**用 K<32 之类的硬门槛隐藏点估计。
 * 小样本下只报告 MDE80 与“功效不足”提示，由读者决定能读到什么。
 *
 * 关键退化：当前锦标赛通常每 seed 一局，逐 seed 胜率只能取 0 / 0.5 / 1；
 * 此时 q10/q90 往往只是这些端点的近邻，几乎不提供超出均值的信息。输出用
 * `degenerate` 与 `degenerateNote` 明示这一点，不把它包装成稳定分布。
 *
 * 分层只使用显式字段：matchup、planSide（seat）。缺失字段进入 `null` 层并标 n/a，
 * 不用局号、period 或 seed 值反推。
 */

import type { GameResult } from "./results"

export const SEED_ROBUSTNESS_SCHEMA = "seed-robustness/1" as const

/** z_{0.975} + z_{0.80}（双侧 5%、80% 功效的正态近似） */
const Z_SUM_80 = 1.959964 + 0.841621
const DEFAULT_TARGET_DIFFERENCE = 0.1
const DEFAULT_QUANTILES = [0.1, 0.9] as const

export const SEED_ROBUSTNESS_CLAIMS = {
  varianceComponents: "not-estimated",
  strengthStability: "not-established",
  riskAdjustedRanking: "not-implemented",
  note:
    "本报告只给逐 seed 的描述性曲线与分层分位数。没有可识别的方差成分模型，"
    + "不把 seed 间波动解释为实力稳定，也不实现 μ−λσ 合成分。",
} as const

export const SEED_ROBUSTNESS_DEGENERATE_NOTE =
  "每 seed 一局时，逐 seed 胜率只能取 0 / 0.5 / 1；q10/q90 通常是这些端点的近邻，"
  + "不提供超出均值的分布信息。每 seed 多局时簇均值会落在更细的分数上，但仍不是连续分布。"

export interface SeedRobustnessOptions {
  /** 分位数对（默认 [0.1, 0.9]） */
  quantiles?: readonly [number, number]
  /** MDE 提示的参照差（默认 0.10；只用于标记功效不足，不隐藏点估计） */
  targetDifference?: number
}

export interface SeedCurvePoint {
  seedCluster: string
  /** 本簇包含的原始 seed（排序去重；显式清单下可能多于一个） */
  seeds: number[]
  games: number
  wins: number
  draws: number
  losses: number
  /** 本簇的 plan 侧胜率（平局 0.5） */
  meanWinRate: number
}

export interface SeedPowerReadout {
  nSeedClusters: number
  /** 对 0.5 的单臂 MDE80（p=0.5 最坏情形） */
  mde80VsChance: number | null
  /** 两个等样本独立臂之间的 MDE80（每臂 n 个 seed cluster；未假设 CRN 配对） */
  mde80BetweenEqualPlans: number | null
  targetDifference: number
  /** 对 0.5 的单臂 MDE 超过目标差 */
  insufficientVsChance: boolean
  /** 两等样本臂的 MDE 超过目标差（两臂不可分辨） */
  insufficientBetweenEqualPlans: boolean
  /**
   * 任一 MDE 超过目标差即不足以支撑“可分辨”结论；只是提示，不是隐藏点估计的闸门。
   * 两臂不可分辨时即使单臂恰好达标，也不得标为可分辨。
   */
  insufficient: boolean
}

export interface SeedStratum {
  matchup: string | null
  seat: 0 | 1 | null
  games: number
  seedClusters: number
  minGamesPerCluster: number
  maxGamesPerCluster: number
  /** 按 seed cluster 等权聚合的胜率 */
  clusterWinRate: number | null
  /** 按局等权的胜率（与 clusterWinRate 一起给出，避免误读加权口径） */
  gameWinRate: number | null
  q10: number | null
  q90: number | null
  /** 每个簇恰好一局：逐 seed 胜率退化为 0 / 0.5 / 1 */
  degenerate: boolean
  power: SeedPowerReadout | null
  status: "ok" | "n/a"
  /** status = n/a 的原因；ok 时为 null */
  reason: string | null
}

export interface PlanSeedRobustness {
  /** 行的 p1（与 tournament-export 的 plan 侧一致） */
  plan: string
  games: number
  seedClusters: number
  degenerateSeedOutcome: boolean
  seedCurve: SeedCurvePoint[]
  overall: SeedStratum
  byMatchup: SeedStratum[]
  bySeat: SeedStratum[]
  byMatchupSeat: SeedStratum[]
}

export interface SeedRobustnessReport {
  schema: typeof SEED_ROBUSTNESS_SCHEMA
  status: "ok" | "n/a"
  reason: string | null
  nGames: number
  nSeedClusters: number
  nPlans: number
  quantiles: [number, number]
  claims: typeof SEED_ROBUSTNESS_CLAIMS
  mde: {
    formula: string
    zSum: number
    targetDifference: number
    note: string
  }
  degenerateNote: string
  plans: PlanSeedRobustness[]
  warnings: string[]
}

function outcomeOf(game: GameResult): 0 | 0.5 | 1 {
  if (game.winner === "draw") return 0.5
  return game.winner === "p1" ? 1 : 0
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

function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/** 确定的字符串/null 排序（不使用 localeCompare，避免宿主 locale 影响产物顺序） */
function compareNullable(a: string | null, b: string | null): number {
  if (a === b) return 0
  if (a === null) return 1
  if (b === null) return -1
  return a < b ? -1 : 1
}

function powerOf(nSeedClusters: number, targetDifference: number): SeedPowerReadout {
  if (nSeedClusters <= 0) {
    return {
      nSeedClusters,
      mde80VsChance: null,
      mde80BetweenEqualPlans: null,
      targetDifference,
      insufficientVsChance: true,
      insufficientBetweenEqualPlans: true,
      insufficient: true,
    }
  }
  const mde80VsChance = Z_SUM_80 * Math.sqrt(0.25 / nSeedClusters)
  const mde80BetweenEqualPlans = Z_SUM_80 * Math.sqrt(0.5 / nSeedClusters)
  const insufficientVsChance = mde80VsChance > targetDifference
  const insufficientBetweenEqualPlans = mde80BetweenEqualPlans > targetDifference
  return {
    nSeedClusters,
    mde80VsChance,
    mde80BetweenEqualPlans,
    targetDifference,
    insufficientVsChance,
    insufficientBetweenEqualPlans,
    insufficient: insufficientVsChance || insufficientBetweenEqualPlans,
  }
}

interface StratumSummaryInput {
  rows: readonly GameResult[]
  matchup: string | null
  seat: 0 | 1 | null
  quantiles: readonly [number, number]
  targetDifference: number
  /** 维度字段缺失时的 n/a 原因；给出时即使能算分位数也标 n/a */
  missingReason?: string
}

function summarizeStratum(input: StratumSummaryInput): SeedStratum {
  const { rows, matchup, seat, quantiles, targetDifference, missingReason } = input
  const byCluster = new Map<string, number[]>()
  for (const game of rows) {
    const id = game.seedCluster
    if (id === undefined) continue
    const list = byCluster.get(id)
    if (list) list.push(outcomeOf(game))
    else byCluster.set(id, [outcomeOf(game)])
  }
  const clusterMeans = [...byCluster.values()].map((values) => meanOf(values)!)
  const allOutcomes = [...byCluster.values()].flat()
  const nSeedClusters = clusterMeans.length
  const games = rows.length
  const clusterSizes = [...byCluster.values()].map((values) => values.length)
  const degenerate = nSeedClusters > 0 && clusterSizes.every((size) => size === 1)
  const hasQuantiles = nSeedClusters >= 2
  const sortedClusterMeans = [...clusterMeans].sort((a, b) => a - b)
  let reason: string | null = null
  if (missingReason !== undefined) reason = missingReason
  else if (games === 0) reason = "no-games"
  else if (nSeedClusters < 2) reason = "insufficient-seed-clusters"
  return {
    matchup,
    seat,
    games,
    seedClusters: nSeedClusters,
    minGamesPerCluster: clusterSizes.length > 0 ? Math.min(...clusterSizes) : 0,
    maxGamesPerCluster: clusterSizes.length > 0 ? Math.max(...clusterSizes) : 0,
    clusterWinRate: meanOf(clusterMeans),
    gameWinRate: meanOf(allOutcomes),
    q10: hasQuantiles ? percentile(sortedClusterMeans, quantiles[0]) : null,
    q90: hasQuantiles ? percentile(sortedClusterMeans, quantiles[1]) : null,
    degenerate,
    power: games > 0 ? powerOf(nSeedClusters, targetDifference) : null,
    status: reason === null ? "ok" : "n/a",
    reason,
  }
}

function seedCurveOf(rows: readonly GameResult[]): SeedCurvePoint[] {
  const byCluster = new Map<string, { point: SeedCurvePoint; seeds: Set<number> }>()
  for (const game of rows) {
    const id = game.seedCluster
    if (id === undefined) continue
    let entry = byCluster.get(id)
    if (!entry) {
      entry = { point: { seedCluster: id, seeds: [], games: 0, wins: 0, draws: 0, losses: 0, meanWinRate: 0 }, seeds: new Set() }
      byCluster.set(id, entry)
    }
    if (game.seed !== undefined) entry.seeds.add(game.seed)
    entry.point.games += 1
    if (game.winner === "draw") entry.point.draws += 1
    else if (game.winner === "p1") entry.point.wins += 1
    else entry.point.losses += 1
  }
  const curve = [...byCluster.values()]
    .sort((a, b) => (a.point.seedCluster < b.point.seedCluster ? -1 : a.point.seedCluster > b.point.seedCluster ? 1 : 0))
    .map(({ point, seeds }) => ({ ...point, seeds: [...seeds].sort((a, b) => a - b) }))
  for (const point of curve) {
    point.meanWinRate = (point.wins + 0.5 * point.draws) / point.games
  }
  return curve
}

/**
 * 计算 G3 描述性读数。
 *
 * 输入是 tree-bench 的 `GameResult[]`，p1 视作读数侧（与 tournament-export 的 plan 侧一致）。
 * 若任一局缺少 `seedCluster`，无法定义逐 seed 曲线，整份报告 n/a；若只有 matchup /
 * planSide 缺失，则对应分层进入 null 层并标 n/a，其余维度照常。
 */
export function computeSeedRobustness(
  results: readonly GameResult[],
  options: SeedRobustnessOptions = {},
): SeedRobustnessReport {
  const quantiles: [number, number] = [
    options.quantiles?.[0] ?? DEFAULT_QUANTILES[0],
    options.quantiles?.[1] ?? DEFAULT_QUANTILES[1],
  ]
  const targetDifference = options.targetDifference ?? DEFAULT_TARGET_DIFFERENCE
  if (!(quantiles[0] > 0 && quantiles[0] < quantiles[1] && quantiles[1] < 1)) {
    throw new Error(`seed robustness quantiles 必须满足 0 < q10 < q90 < 1（实为 ${quantiles.join(", ")}）`)
  }
  const warnings: string[] = []
  const missingCluster = results.filter((game) => game.seedCluster === undefined).length
  const allClusters = new Set(results.map((game) => game.seedCluster).filter((id): id is string => id !== undefined))
  const base = {
    schema: SEED_ROBUSTNESS_SCHEMA,
    nGames: results.length,
    nSeedClusters: allClusters.size,
    quantiles,
    claims: SEED_ROBUSTNESS_CLAIMS,
    mde: {
      formula:
        "MDE80 = (z0.975 + z0.80) * sqrt(p(1-p)/nSeedClusters)，p=0.5 最坏情形；"
        + "nSeedClusters 是 cluster 数。betweenEqualPlans 用 sqrt(0.5/n) 对应两个独立等样本臂；"
        + "CRN 配对可降方差，但本报告不假设配对。",
      zSum: Z_SUM_80,
      targetDifference,
      note:
        "MDE80 是提示量，不是判据。它远大于常见差异时，报告仍给描述性点估计与样本量，"
        + "但不得据此宣称名次或实力稳定。",
    },
    degenerateNote: SEED_ROBUSTNESS_DEGENERATE_NOTE,
    warnings,
  } as const

  if (missingCluster > 0) {
    warnings.push(`有 ${missingCluster} 局缺少 seedCluster：无法定义逐 seed 曲线，整份报告 n/a。`)
    return {
      ...base,
      status: "n/a",
      reason: "missing-seed-cluster",
      nPlans: 0,
      plans: [],
    }
  }
  if (results.length === 0) {
    return {
      ...base,
      status: "n/a",
      reason: "no-games",
      nPlans: 0,
      plans: [],
    }
  }

  const byPlan = new Map<string, GameResult[]>()
  for (const game of results) {
    const list = byPlan.get(game.p1)
    if (list) list.push(game)
    else byPlan.set(game.p1, [game])
  }

  const plans: PlanSeedRobustness[] = []
  for (const [plan, rows] of [...byPlan.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const planClusters = new Set(rows.map((game) => game.seedCluster!))
    const seedCurve = seedCurveOf(rows)
    const overall = summarizeStratum({ rows, matchup: null, seat: null, quantiles, targetDifference })
    if (overall.degenerate) {
      warnings.push(`${plan}：每 seed 一局，逐 seed 胜率退化为 0 / 0.5 / 1。`)
    }
    if (overall.power?.insufficient === true) {
      const kinds = [
        overall.power.insufficientVsChance ? "对 0.5" : null,
        overall.power.insufficientBetweenEqualPlans ? "两等样本臂" : null,
      ].filter((kind): kind is string => kind !== null)
      warnings.push(
        `${plan}：seed cluster 数 ${String(planClusters.size)}，MDE80（对 0.5）≈`
        + `${(overall.power.mde80VsChance! * 100).toFixed(1)}pp、`
        + `两等样本臂≈${(overall.power.mde80BetweenEqualPlans! * 100).toFixed(1)}pp；`
        + `${kinds.join("与")}功效不足，读数只作描述。`,
      )
    }

    const matchupGroups = new Map<string | null, GameResult[]>()
    const seatGroups = new Map<0 | 1 | null, GameResult[]>()
    const matchupSeatGroups = new Map<string, { matchup: string | null; seat: 0 | 1 | null; rows: GameResult[] }>()
    for (const game of rows) {
      const matchup = game.matchup ?? null
      const seat = game.planSide ?? null
      const mg = matchupGroups.get(matchup)
      if (mg) mg.push(game)
      else matchupGroups.set(matchup, [game])
      const sg = seatGroups.get(seat)
      if (sg) sg.push(game)
      else seatGroups.set(seat, [game])
      const key = `${matchup ?? "\u0000"}::${seat === null ? "\u0000" : String(seat)}`
      const msg = matchupSeatGroups.get(key)
      if (msg) msg.rows.push(game)
      else matchupSeatGroups.set(key, { matchup, seat, rows: [game] })
    }

    const byMatchup = [...matchupGroups.entries()]
      .sort((a, b) => compareNullable(a[0], b[0]))
      .map(([matchup, group]) =>
        summarizeStratum({
          rows: group,
          matchup,
          seat: null,
          quantiles,
          targetDifference,
          ...(matchup === null ? { missingReason: "missing-matchup" } : {}),
        }),
      )
    const bySeat = [...seatGroups.entries()]
      .sort((a, b) => (a[0] === null ? 1 : b[0] === null ? -1 : a[0] - b[0]))
      .map(([seat, group]) =>
        summarizeStratum({
          rows: group,
          matchup: null,
          seat,
          quantiles,
          targetDifference,
          ...(seat === null ? { missingReason: "missing-plan-side" } : {}),
        }),
      )
    const byMatchupSeat = [...matchupSeatGroups.values()]
      .sort((a, b) =>
        compareNullable(a.matchup, b.matchup)
        || (a.seat === null ? 1 : b.seat === null ? -1 : a.seat - b.seat),
      )
      .map((group) =>
        summarizeStratum({
          rows: group.rows,
          matchup: group.matchup,
          seat: group.seat,
          quantiles,
          targetDifference,
          ...(group.matchup === null || group.seat === null
            ? { missingReason: "missing-matchup-or-plan-side" }
            : {}),
        }),
      )

    plans.push({
      plan,
      games: rows.length,
      seedClusters: planClusters.size,
      degenerateSeedOutcome: overall.degenerate,
      seedCurve,
      overall,
      byMatchup,
      bySeat,
      byMatchupSeat,
    })
  }

  return {
    ...base,
    status: "ok",
    reason: null,
    nPlans: plans.length,
    plans,
  }
}
