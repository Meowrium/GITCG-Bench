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
 * tournament-export — battles summary → tree-bench results 双视角（impl-spec-1 §4.4）。
 * 纯函数（可单测）；文件写出由 model-tournament 的 export 子命令承担。
 *
 * winner 映射（关键）：引擎 perGame.winner 是玩家位 0|1|null；plan 侧选手 = p1；
 * 相对胜负按 perGame.planSide 换算——winner === planSide → "p1"（plan 侧胜）、
 * winner 另一位 → "p2"、null → "draw"。tree-bench parseGameResult 对其他值 fail-fast。
 *
 * results 视角：
 * - by-model：p1/p2 = `<model>@r<n>`（选手 id）；同选手自对局（单模型 selfCross 批，
 *   plan/对手同 id）不进本视图（p1===p2 无意义）；
 * - by-model-deck：p1/p2 = `<model>@<env>/<di>@r<n>`（卡组级 id）——selfCross 批的
 *   两个卡组 id 互不相同，仍全量进本视图（单模型锦标赛的主读数视角）；
 * - mirror-only 变体：同一批对局过滤 di === dj。
 *
 * 拒绝（throw）：同选手自对局且 di === dj（真·同卡组自博弈，任何视角都无意义）；
 * 卡组级 p1===p2（同模型同代同卡组）。
 *
 * 评级/bootstrapping 字段（增量）：
 * - `seed` = perGame 的原始局种子（局标识，不是引擎种子）；
 * - `seedCluster` = **显式** 清单里的簇标识；缺省清单时用 `seed:<seed>` 单例簇。
 *   legacy seedBase 含 pairName / round，seed-pools 从 V_r 按批切片；同局号都不等于
 *   同 seed，因此绝不能按局号、seedBase 结构或切片顺序推断簇；
 * - `matchup` = `<env>:<di>-vs-<dj>`（plan 侧视角）；
 * - `planSide` = plan 侧在本局的物理执舵侧；
 * - `period` 沿用 plan 侧代数（Glicko rating period）。
 */

import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { parsePairDir, parseCellDir, parsePlayerId } from "./tournament-config.js"

/** seed-cluster 清单 schema（显式对齐跨 pair/cell 的同一 seed 抽样单元） */
export const SEED_CLUSTER_SCHEMA = "seed-clusters/1" as const

export interface SeedClusterV1 {
  /** 簇标识（唯一、非空；写入 ResultRow.seedCluster） */
  id: string
  /** 属于同一 seed 抽样单元（seed 槽位）的原始 seed 列表；跨 pair/cell 可对应不同 raw seed */
  seeds: number[]
}

export interface SeedClusterManifestV1 {
  schema: typeof SEED_CLUSTER_SCHEMA
  clusters: SeedClusterV1[]
}

export interface ResultRow {
  p1: string
  p2: string
  winner: "p1" | "p2" | "draw"
  period: number
  /** 原始局种子（局标识；不是引擎种子） */
  seed: number
  /** 显式 seed cluster；同簇的局在 bootstrap 中整簇进出 */
  seedCluster: string
  /** matchup（`<env>:<di>-vs-<dj>`，plan 侧视角） */
  matchup: string
  /** plan 侧物理执舵侧 0 / 1 */
  planSide: 0 | 1
}

export interface CollectResultsOptions {
  /**
   * 显式 seed cluster 清单。给出时必须覆盖导出中出现的全部 seed（未列出即 fail-fast）；
   * 缺省时每局用 `seed:<seed>` 单例簇（仍不按局号推断）。
   */
  seedClusters?: SeedClusterManifestV1
}

/** 解析 `seed-clusters/1` 清单；错误一次列全，不做局部修正。 */
export function parseSeedClusterManifest(raw: unknown): {
  manifest?: SeedClusterManifestV1
  errors: string[]
} {
  const errors: string[] = []
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { errors: ["seed-clusters 清单必须是 JSON 对象"] }
  }
  const r = raw as Record<string, unknown>
  if (r.schema !== SEED_CLUSTER_SCHEMA) {
    errors.push(`seed-clusters.schema 必须是 ${JSON.stringify(SEED_CLUSTER_SCHEMA)}（实为 ${JSON.stringify(r.schema)}）`)
  }
  if (!Array.isArray(r.clusters) || r.clusters.length === 0) {
    errors.push("seed-clusters.clusters 必须是非空数组")
    return { errors }
  }
  const clusters: SeedClusterV1[] = []
  const ids = new Set<string>()
  const seedOwner = new Map<number, string>()
  r.clusters.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      errors.push(`clusters[${index}] 必须是对象`)
      return
    }
    const c = entry as Record<string, unknown>
    const id = c.id
    if (typeof id !== "string" || id.length === 0) {
      errors.push(`clusters[${index}].id 必须是非空字符串`)
      return
    }
    if (ids.has(id)) {
      errors.push(`clusters[${index}].id 重复：${id}`)
      return
    }
    ids.add(id)
    if (!Array.isArray(c.seeds) || c.seeds.length === 0) {
      errors.push(`clusters[${index}].seeds 必须是非空数组`)
      return
    }
    const seeds: number[] = []
    for (const seed of c.seeds) {
      if (typeof seed !== "number" || !Number.isSafeInteger(seed)) {
        errors.push(`clusters[${index}].seeds 含非安全整数：${JSON.stringify(seed)}`)
        continue
      }
      const owner = seedOwner.get(seed)
      if (owner !== undefined) {
        errors.push(`seed ${seed} 同时出现在簇 ${owner} 与 ${id}（不允许重复归属）`)
        continue
      }
      seedOwner.set(seed, id)
      seeds.push(seed)
    }
    clusters.push({ id, seeds })
  })
  if (errors.length > 0) return { errors }
  return { manifest: { schema: SEED_CLUSTER_SCHEMA, clusters }, errors }
}

export interface ResultsViews {
  byModel: ResultRow[]
  byModelDeck: ResultRow[]
  byModelMirror: ResultRow[]
  byModelDeckMirror: ResultRow[]
}

/** 引擎玩家位 → 相对 p1（= plan 侧选手）的胜负 */
export function mapWinner(winner: 0 | 1 | null, planSide: 0 | 1): "p1" | "p2" | "draw" {
  if (winner === null) return "draw"
  return winner === planSide ? "p1" : "p2"
}

/** 扫描 battles 目录树 → 双视角 results 行
 *  （同选手自对局：di≠dj 合法（单模型 selfCross 跨卡组批，只进卡组级视图）；
 *   di===dj 抛错——同卡组自博弈不合法） */
export async function collectResults(
  battlesRoot: string,
  knownEnvLabels: ReadonlyArray<string>,
  options: CollectResultsOptions = {},
): Promise<ResultsViews> {
  const byModel: ResultRow[] = []
  const byModelDeck: ResultRow[] = []
  const byModelMirror: ResultRow[] = []
  const byModelDeckMirror: ResultRow[] = []
  const clusterBySeed = new Map<number, string>()
  if (options.seedClusters) {
    for (const cluster of options.seedClusters.clusters) {
      for (const seed of cluster.seeds) clusterBySeed.set(seed, cluster.id)
    }
  }
  const unlistedSeeds = new Set<number>()
  const clusterIdOf = (seed: number): string => {
    if (!options.seedClusters) return `seed:${seed}`
    const id = clusterBySeed.get(seed)
    if (id !== undefined) return id
    unlistedSeeds.add(seed)
    return `unlisted:${seed}`
  }
  let pairNames: string[] = []
  try {
    pairNames = (await readdir(battlesRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch {
    return { byModel, byModelDeck, byModelMirror, byModelDeckMirror }
  }
  for (const pairName of pairNames) {
    const pair = parsePairDir(pairName)
    if (!pair) continue
    const planP = parsePlayerId(pair.planPlayerId)
    const oppP = parsePlayerId(pair.oppPlayerId)
    if (!planP || !oppP) continue
    const envRoot = join(battlesRoot, pairName)
    let envLabels: string[] = []
    try {
      envLabels = (await readdir(envRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      continue
    }
    for (const envLabel of envLabels) {
      if (!knownEnvLabels.includes(envLabel)) continue
      let cellNames: string[] = []
      try {
        cellNames = (await readdir(join(envRoot, envLabel), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
      } catch {
        continue
      }
      for (const cellName of cellNames) {
        const cell = parseCellDir(cellName)
        if (!cell) continue
        const summaryPath = join(envRoot, envLabel, cellName, "summary.json")
        if (!existsSync(summaryPath)) continue
        const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as {
          perGame?: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null }>
        }
        for (const g of summary.perGame ?? []) {
          if (typeof g.seed !== "number" || !Number.isSafeInteger(g.seed)) {
            throw new Error(
              `export：perGame.seed 非法（${pairName}/${envLabel}/${cellName}，实为 ${JSON.stringify(g.seed)}）`
              + `——无法为评级区间保留局种子`,
            )
          }
          if (g.planSide !== 0 && g.planSide !== 1) {
            throw new Error(
              `export：perGame.planSide 非法（${pairName}/${envLabel}/${cellName}，实为 ${JSON.stringify(g.planSide)}）`,
            )
          }
          const winner = mapWinner(g.winner, g.planSide)
          const selfPair = pair.planPlayerId === pair.oppPlayerId
          if (selfPair && cell.di === cell.dj) {
            throw new Error(`export：p1===p2（${pair.planPlayerId}，${pairName}/${envLabel}/${cellName}）——同卡组自博弈不合法`)
          }
          const p1Deck = `${planP.model}@${envLabel}/${cell.di}@r${planP.round}`
          const p2Deck = `${oppP.model}@${envLabel}/${cell.dj}@r${oppP.round}`
          if (p1Deck === p2Deck) {
            throw new Error(`export：卡组级 p1===p2（${p1Deck}，${pairName}/${envLabel}/${cellName}）——不合法`)
          }
          const common = {
            winner,
            period: planP.round,
            seed: g.seed,
            seedCluster: clusterIdOf(g.seed),
            matchup: `${envLabel}:${cell.di}-vs-${cell.dj}`,
            planSide: g.planSide,
          } as const
          // 同选手自对局（单模型 selfCross 跨卡组批）：选手级视图无意义（p1===p2），
          // 只进卡组级视图（两卡组 id 不同，是本实验主读数）
          if (!selfPair) {
            byModel.push({ ...common, p1: pair.planPlayerId, p2: pair.oppPlayerId })
          }
          byModelDeck.push({ ...common, p1: p1Deck, p2: p2Deck })
          if (cell.di === cell.dj) {
            byModelMirror.push({ ...common, p1: pair.planPlayerId, p2: pair.oppPlayerId })
            byModelDeckMirror.push({ ...common, p1: p1Deck, p2: p2Deck })
          }
        }
      }
    }
  }
  if (unlistedSeeds.size > 0) {
    throw new Error(
      `export：seed-clusters 清单未覆盖 ${unlistedSeeds.size} 个 seed（${[...unlistedSeeds].sort((a, b) => a - b).join(", ")}）`
      + "——显式清单必须覆盖全部导出局；未列出的 seed 不能用局号或旧清单猜测归属",
    )
  }
  return { byModel, byModelDeck, byModelMirror, byModelDeckMirror }
}
