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
 * Glicko-2 seed-cluster bootstrap。
 *
 * 与 spinning-top 的 bootstrap 是两条独立读数：本模块只重采样 **seed cluster**，
 * 每个 replicate 都从初始评级（µ=1500、φ=350、σ=0.06）重建选手池，并按原顺序
 * 重放全部 rating periods。它给出的是“换一批 seed 时评级均值的抽样分布”，
 * 不是 Glicko 自身的 φ/±2φ（那是模型对单个选手评分的不确定度）。
 *
 * 重采样单位必须是显式 `seedCluster`：同一簇的局（同 seed 槽位跨 matchup / plan /
 * seat 的配对局）在任何 replicate 里都要一起进出。簇内 raw seed 可以不同——它们
 * 是同一抽样单元在不同 cell 上的落点，不是逐字节相同的随机流。不得按局号或
 * “同局号即同 seed”推断簇——legacy seedBase 含 pairName / round，seed-pools 从
 * V_r 按批切片，两条路径的局号相同都不代表 seed 相同。簇清单由导出侧显式给出
 * （见 tournament-export 的 seed-clusters/1 清单）。
 *
 * 共同随机数（CRN）只降低跨 plan 对照的方差，不是组间可比性的必要条件；
 * 本模块不对跨簇相关做任何额外假设。
 */

import { applyRatingPeriod, newRatedAgent, type RatedAgent } from "./glicko2"
import type { GameResult } from "./results"

export const GLICKO_SEED_CLUSTER_BOOTSTRAP_SCHEMA = "glicko-seed-cluster-bootstrap/1" as const

export const GLICKO_SEED_CLUSTER_BOOTSTRAP_NOTES = {
  phi:
    "φ（rating deviation）与 μ ± 2φ 是 Glicko-2 对单个选手评分的不确定度，"
    + "不是 seed 总体抽样区间；两者必须分栏报告。",
  seedCluster:
    "seedCluster 是显式清单里的簇标识；同簇的局必须整簇重采样。局号相同不代表 seed 相同，"
    + "本模块从不按局号推断簇。",
  spinningTop:
    "spin-top.json 的 bootstrap 只用于传递/循环结构诊断，不是 Glicko 区间，不能互相替代。",
  crn:
    "共同随机数（CRN）只降低跨 plan 对照的方差，不是组间可比性的必要条件；"
    + "本模块只按簇抽样，不假设跨簇配对。",
  replay:
    "每个 replicate 都从初始评级重建选手池，并按原顺序重放全部 rating periods；"
    + "不是在上一个 replicate 的评级上继续。",
} as const

/** 计算百分位 CI 的最小 bootstrap 次数；1–49 次报 n/a，不输出 CI。 */
export const MIN_GLICKO_BOOTSTRAP_REPLICATES = 50

export interface GlickoSeedClusterBootstrapOptions {
  /** bootstrap 次数（默认 500；0 = 关闭；1–49 视为不足，报告 n/a） */
  replicates?: number
  /** PRNG 种子（默认 20261104；确定性，只影响 bootstrap 抽样） */
  seed?: number
  /** 百分位区间置信水平（默认 0.95） */
  confidence?: number
}

export interface GlickoPhiInterval {
  low: number
  high: number
  halfWidth: number
  /** 固定说明：这是 φ 区间，不是抽样 CI */
  basis: "mu-plus-minus-2-phi"
}

export interface GlickoSeedClusterCI {
  low: number
  high: number
  confidence: number
  basis: "seed-cluster-percentile-bootstrap"
}

export interface GlickoSeedClusterPlayerReadout {
  id: string
  /** 点估计：从初始评级重放全部 period 后的 µ */
  mu: number
  /** 点估计：φ */
  phi: number
  /** 点估计：σ */
  sigma: number
  /** Glicko 自身的不确定度区间 μ ± 2φ（**不是** seed 抽样 CI） */
  glickoPhiInterval: GlickoPhiInterval
  /** seed 总体抽样区间；n/a 时为 null */
  seedClusterCI: GlickoSeedClusterCI | null
}

export interface GlickoSeedClusterBootstrapReport {
  schema: typeof GLICKO_SEED_CLUSTER_BOOTSTRAP_SCHEMA
  method: "glicko2-seed-cluster-bootstrap"
  /** 重采样单位 */
  unit: "seed-cluster"
  /** 每个 replicate 的重放方式 */
  replay: "all-rating-periods-from-initial"
  status: "ok" | "n/a"
  /** n/a 原因；ok 时为 null */
  reason: string | null
  nGames: number
  nPlayers: number
  nPeriods: number
  nSeedClusters: number
  /** 实际执行的 replicate 数（关闭或报 n/a 时为 0；请求次数见 warnings） */
  replicates: number
  seed: number
  confidence: number
  players: GlickoSeedClusterPlayerReadout[]
  notes: typeof GLICKO_SEED_CLUSTER_BOOTSTRAP_NOTES
  warnings: string[]
}

/** 一个 seed cluster：同簇的局在 bootstrap 中一起进出。 */
export interface SeedCluster {
  id: string
  games: GameResult[]
}

const DEFAULT_REPLICATES = 500
const DEFAULT_SEED = 20261104
const DEFAULT_CONFIDENCE = 0.95

/** 与 spinning-top 独立的一份确定性 PRNG（避免共享 bootstrap 实现）。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 按显式 `seedCluster` 聚合。缺失 `seedCluster` 时返回 ok=false（调用方报 n/a），
 * 不做任何“按 seed / 按局号”兜底推断。
 */
export function buildSeedClusters(results: readonly GameResult[]): {
  ok: boolean
  clusters: SeedCluster[]
  missing: number
} {
  const byId = new Map<string, SeedCluster>()
  let missing = 0
  for (const game of results) {
    const id = game.seedCluster
    if (id === undefined) {
      missing += 1
      continue
    }
    const cluster = byId.get(id)
    if (cluster) cluster.games.push(game)
    else byId.set(id, { id, games: [game] })
  }
  return {
    ok: missing === 0,
    clusters: [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    missing,
  }
}

/**
 * 一次整簇重采样：抽 |clusters| 个簇（有放回），每个抽中的簇贡献其全部对局。
 * 抽中多次的簇就重复贡献多次，因此 replicate 的总局数可以不同于原样本。
 */
export function resampleSeedClusters(clusters: readonly SeedCluster[], rand: () => number): GameResult[] {
  const out: GameResult[] = []
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[Math.floor(rand() * clusters.length)]!
    for (const game of cluster.games) out.push(game)
  }
  return out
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

/** 按 period 分组（缺省 period = 0），只保留原样本里出现过的 period。 */
function groupByPeriod(results: readonly GameResult[]): { periods: number[]; byPeriod: Map<number, GameResult[]> } {
  const byPeriod = new Map<number, GameResult[]>()
  for (const game of results) {
    const period = game.period ?? 0
    const list = byPeriod.get(period)
    if (list) list.push(game)
    else byPeriod.set(period, [game])
  }
  const periods = [...byPeriod.keys()].sort((a, b) => a - b)
  return { periods, byPeriod }
}

function initialAgents(agentIds: readonly string[]): Map<string, RatedAgent> {
  return new Map(agentIds.map((id) => [id, newRatedAgent(id)]))
}

/** 从初始评级重放全部 period（点估计；不重采样）。 */
export function replayGlickoFromInitial(
  agentIds: readonly string[],
  results: readonly GameResult[],
): Map<string, RatedAgent> {
  const agents = initialAgents(agentIds)
  const { periods, byPeriod } = groupByPeriod(results)
  for (const period of periods) {
    applyRatingPeriod(agents, byPeriod.get(period) ?? [])
  }
  return agents
}

/**
 * 计算 seed-cluster bootstrap 报告。
 *
 * - 每个 replicate 都从初始评级重建选手池；按原 period 顺序重放全部 period
 *   （某个 period 在 replicate 中没有被抽到对局时仍执行空更新，保持 period 数不变）。
 * - 同簇的局整簇进出；不同簇按有放回抽样。
 * - `seedCluster` 缺失、簇数 < 2 或 replicates = 0 时，点估计照常给出，
 *   抽样区间报 n/a（`reason` 写明原因）。
 */
export function bootstrapGlickoSeedClusters(
  results: readonly GameResult[],
  agentIds: readonly string[],
  options: GlickoSeedClusterBootstrapOptions = {},
): GlickoSeedClusterBootstrapReport {
  const replicates = options.replicates ?? DEFAULT_REPLICATES
  const seed = options.seed ?? DEFAULT_SEED
  const confidence = options.confidence ?? DEFAULT_CONFIDENCE
  const ids = agentIds.length > 0 ? [...agentIds] : [...new Set(results.flatMap((g) => [g.p1, g.p2]))]
  const { periods } = groupByPeriod(results)
  const pointAgents = replayGlickoFromInitial(ids, results)
  const built = buildSeedClusters(results)
  const warnings: string[] = []
  if (built.missing > 0) {
    warnings.push(`有 ${built.missing} 局缺少 seedCluster：无法按显式清单整簇重采样，抽样区间报 n/a。`)
  }
  if (built.ok && built.clusters.length < 2) {
    warnings.push(`seed cluster 少于 2 个（实际 ${built.clusters.length}）：cluster bootstrap 区间会退化，报 n/a。`)
  }
  if (!Number.isInteger(replicates) || replicates < 0) {
    throw new Error(`glicko bootstrap replicates 必须是 ≥0 的整数（实为 ${replicates}）`)
  }
  if (replicates > 0 && replicates < MIN_GLICKO_BOOTSTRAP_REPLICATES) {
    warnings.push(
      `bootstrap 请求 ${replicates} 次，低于最小值 ${MIN_GLICKO_BOOTSTRAP_REPLICATES}：`
      + "不计算百分位 CI，报告 n/a。",
    )
  }
  const pointPlayers: GlickoSeedClusterPlayerReadout[] = ids.map((id) => {
    const agent = pointAgents.get(id)!
    const player = agent.player
    return {
      id,
      mu: player.mu,
      phi: player.phi,
      sigma: player.sigma,
      glickoPhiInterval: {
        low: player.mu - 2 * player.phi,
        high: player.mu + 2 * player.phi,
        halfWidth: 2 * player.phi,
        basis: "mu-plus-minus-2-phi",
      },
      seedClusterCI: null,
    }
  })

  let reason: string | null = null
  if (replicates === 0) reason = "bootstrap-disabled"
  else if (!built.ok) reason = "missing-seed-cluster"
  else if (built.clusters.length < 2) reason = "insufficient-seed-clusters"
  else if (replicates < MIN_GLICKO_BOOTSTRAP_REPLICATES) reason = "insufficient-replicates"
  else if (periods.length === 0) reason = "no-rating-periods"

  if (reason !== null) {
    return {
      schema: GLICKO_SEED_CLUSTER_BOOTSTRAP_SCHEMA,
      method: "glicko2-seed-cluster-bootstrap",
      unit: "seed-cluster",
      replay: "all-rating-periods-from-initial",
      status: "n/a",
      reason,
      nGames: results.length,
      nPlayers: ids.length,
      nPeriods: periods.length,
      nSeedClusters: built.clusters.length,
      replicates: 0,
      seed,
      confidence,
      players: pointPlayers,
      notes: GLICKO_SEED_CLUSTER_BOOTSTRAP_NOTES,
      warnings,
    }
  }

  const rand = mulberry32(seed)
  const samples = new Map<string, number[]>(ids.map((id) => [id, []]))
  for (let r = 0; r < replicates; r++) {
    const sampled = resampleSeedClusters(built.clusters, rand)
    const sampledByPeriod = new Map<number, GameResult[]>()
    for (const game of sampled) {
      const period = game.period ?? 0
      const list = sampledByPeriod.get(period)
      if (list) list.push(game)
      else sampledByPeriod.set(period, [game])
    }
    const agents = initialAgents(ids)
    for (const period of periods) {
      applyRatingPeriod(agents, sampledByPeriod.get(period) ?? [])
    }
    for (const id of ids) {
      samples.get(id)!.push(agents.get(id)!.player.mu)
    }
  }
  const alpha = (1 - confidence) / 2
  const players = pointPlayers.map((player) => {
    const sorted = samples.get(player.id)!.sort((a, b) => a - b)
    return {
      ...player,
      seedClusterCI: {
        low: percentile(sorted, alpha),
        high: percentile(sorted, 1 - alpha),
        confidence,
        basis: "seed-cluster-percentile-bootstrap" as const,
      },
    }
  })
  return {
    schema: GLICKO_SEED_CLUSTER_BOOTSTRAP_SCHEMA,
    method: "glicko2-seed-cluster-bootstrap",
    unit: "seed-cluster",
    replay: "all-rating-periods-from-initial",
    status: "ok",
    reason: null,
    nGames: results.length,
    nPlayers: ids.length,
    nPeriods: periods.length,
    nSeedClusters: built.clusters.length,
    replicates,
    seed,
    confidence,
    players,
    notes: GLICKO_SEED_CLUSTER_BOOTSTRAP_NOTES,
    warnings,
  }
}
