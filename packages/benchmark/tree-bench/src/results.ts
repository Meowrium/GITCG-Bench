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
 * 对局结果的数据模型与解析。
 *
 * 输入 JSON 格式(数组):
 *   [
 *     { "p1": "agent-a", "p2": "agent-b", "winner": "p1" | "p2" | "draw",
 *       "period": 0,          // 可选:同一期内的对局合并为一个 Glicko-2 rating period
 *       "seed": 101,          // 可选:原始局种子(局标识,不是引擎种子)
 *       "seedCluster": "c0",  // 可选:显式 seed cluster;bootstrap 按整簇重采样
 *       "matchup": "v6.3:0-vs-1", // 可选:卡组对位(plan 侧视角)
 *       "planSide": 0 },      // 可选:plan 侧物理执舵侧
 *     ...
 *   ]
 *
 * winner 也可写 "result": "win" | "loss" | "draw"(相对 p1)。
 *
 * seed / seedCluster / matchup / planSide 是增量可选字段:旧输入没有它们仍可评级,
 * 只是 seed-cluster bootstrap 与 seed 描述性稳健性会报 n/a,不会用局号推断。
 */

export interface GameResult {
  /** 选手 1(对局输入侧,先手与否由外部决定,对称赛程下无影响) */
  p1: string
  p2: string
  /** 胜负:p1 / p2 / draw */
  winner: "p1" | "p2" | "draw"
  /** 可选:Glicko-2 rating period 分组号(缺省时全部视为同一期) */
  period?: number
  /** 可选:原始局种子(局标识,不是引擎种子) */
  seed?: number
  /** 可选:显式 seed cluster 标识;同簇的局共享随机源,必须整簇重采样 */
  seedCluster?: string
  /** 可选:matchup 标识(形如 `<env>:<di>-vs-<dj>`,plan 侧视角) */
  matchup?: string
  /** 可选:plan 侧在本局的物理执舵侧 0 / 1 */
  planSide?: 0 | 1
}

export interface PairStats {
  a: string
  b: string
  games: number
  aWins: number
  bWins: number
  draws: number
  /** a 对 b 的胜率(平局计 0.5) */
  aWinRate: number
}

/** 解析并校验一条原始记录(JSON 反序列化后的任意值)。 */
export function parseGameResult(raw: unknown, index: number): GameResult {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`第 ${index} 条对局不是对象`)
  }
  const r = raw as Record<string, unknown>
  const p1 = r.p1
  const p2 = r.p2
  if (typeof p1 !== "string" || typeof p2 !== "string" || p1.length === 0 || p2.length === 0) {
    throw new Error(`第 ${index} 条对局缺少 p1/p2 字符串`)
  }
  if (p1 === p2) {
    throw new Error(`第 ${index} 条对局 p1 === p2(不允许自对局): ${p1}`)
  }
  let winner: GameResult["winner"]
  const w = r.winner
  const res = r.result
  if (w === "p1" || w === "p2" || w === "draw") {
    winner = w
  } else if (res === "win") {
    winner = "p1"
  } else if (res === "loss") {
    winner = "p2"
  } else if (res === "draw") {
    winner = "draw"
  } else {
    throw new Error(
      `第 ${index} 条对局 winner 非法: ${JSON.stringify(w)} ` +
        `(应为 "p1" | "p2" | "draw",或 result 为 "win" | "loss" | "draw")`,
    )
  }
  const period = r.period
  let seed: number | undefined
  if (r.seed !== undefined) {
    if (typeof r.seed !== "number" || !Number.isSafeInteger(r.seed)) {
      throw new Error(`第 ${index} 条对局 seed 非法: ${JSON.stringify(r.seed)}(应为安全整数)`)
    }
    seed = r.seed
  }
  let seedCluster: string | undefined
  if (r.seedCluster !== undefined) {
    if (typeof r.seedCluster !== "string" || r.seedCluster.length === 0) {
      throw new Error(`第 ${index} 条对局 seedCluster 非法: ${JSON.stringify(r.seedCluster)}(应为非空字符串)`)
    }
    seedCluster = r.seedCluster
  }
  let matchup: string | undefined
  if (r.matchup !== undefined) {
    if (typeof r.matchup !== "string" || r.matchup.length === 0) {
      throw new Error(`第 ${index} 条对局 matchup 非法: ${JSON.stringify(r.matchup)}(应为非空字符串)`)
    }
    matchup = r.matchup
  }
  let planSide: 0 | 1 | undefined
  if (r.planSide !== undefined) {
    if (r.planSide !== 0 && r.planSide !== 1) {
      throw new Error(`第 ${index} 条对局 planSide 非法: ${JSON.stringify(r.planSide)}(应为 0 或 1)`)
    }
    planSide = r.planSide
  }
  return {
    p1,
    p2,
    winner,
    ...(typeof period === "number" && Number.isFinite(period) ? { period } : {}),
    ...(seed !== undefined ? { seed } : {}),
    ...(seedCluster !== undefined ? { seedCluster } : {}),
    ...(matchup !== undefined ? { matchup } : {}),
    ...(planSide !== undefined ? { planSide } : {}),
  }
}

/** 按出现顺序收集去重后的选手 id 列表。 */
export function collectAgentIds(results: GameResult[]): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  for (const g of results) {
    for (const id of [g.p1, g.p2]) {
      if (!seen.has(id)) {
        seen.add(id)
        ids.push(id)
      }
    }
  }
  return ids
}

/** 按无序对聚合统计(胜/负/平/对局数)。 */
export function collectPairs(results: GameResult[]): Map<string, PairStats> {
  const map = new Map<string, PairStats>()
  const key = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`)
  for (const g of results) {
    const k = key(g.p1, g.p2)
    let s = map.get(k)
    if (!s) {
      s = { a: g.p1 < g.p2 ? g.p1 : g.p2, b: g.p1 < g.p2 ? g.p2 : g.p1, games: 0, aWins: 0, bWins: 0, draws: 0, aWinRate: 0.5 }
      map.set(k, s)
    }
    s.games += 1
    if (g.winner === "draw") {
      s.draws += 1
    } else if (g.winner === "p1") {
      if (g.p1 === s.a) s.aWins += 1
      else s.bWins += 1
    } else {
      if (g.p2 === s.a) s.aWins += 1
      else s.bWins += 1
    }
  }
  for (const s of map.values()) {
    s.aWinRate = (s.aWins + 0.5 * s.draws) / s.games
  }
  return map
}

/**
 * 构建胜率矩阵 A:A[i][j] = P(选手 i 胜 选手 j),对角线 0.5。
 * 平局按 0.5 折半计入;某对无对局时按 0.5 处理。
 */
export function buildWinProbMatrix(agentIds: string[], results: GameResult[]): number[][] {
  const n = agentIds.length
  const idx = new Map(agentIds.map((id, i) => [id, i]))
  const count: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0))
  const total: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0))
  for (const g of results) {
    const i = idx.get(g.p1)
    const j = idx.get(g.p2)
    if (i === undefined || j === undefined) continue
    total[i][j] += 1
    total[j][i] += 1
    if (g.winner === "draw") {
      count[i][j] += 0.5
      count[j][i] += 0.5
    } else if (g.winner === "p1") {
      count[i][j] += 1
    } else {
      count[j][i] += 1
    }
  }
  const A: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (_, j) => (i === j ? 0.5 : total[i][j] > 0 ? count[i][j] / total[i][j] : 0.5)),
  )
  return A
}

/** 每对选手的对局总数矩阵 counts[i][j](i≠j 时 = i 与 j 的对局数,对角线 0)。 */
export function buildPairCounts(agentIds: string[], results: GameResult[]): number[][] {
  const n = agentIds.length
  const idx = new Map(agentIds.map((id, i) => [id, i]))
  const counts: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0))
  for (const g of results) {
    const i = idx.get(g.p1)
    const j = idx.get(g.p2)
    if (i === undefined || j === undefined) continue
    counts[i]![j]! += 1
    counts[j]![i]! += 1
  }
  return counts
}
