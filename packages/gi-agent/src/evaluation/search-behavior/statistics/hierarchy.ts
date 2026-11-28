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
 * 分层 bootstrap 的层级索引（lineage → game → state）。
 *
 * 三层结构一次性建好并复用：同一批行要跑 2000 个 replicate，每层都重扫一遍
 * 会让重采样退化成 O(replicates × rows²)。索引只依赖行，不依赖参照值，
 * 所以所有参照共用同一份索引——这正是"共同重采样索引"的实现基础。
 */

import { AnalysisError } from "./errors.js"
import type { HierarchyRow } from "./types.js"

export interface HierarchyGame {
  gameId: string
  lineageIndex: number
}

export interface HierarchyIndex {
  rows: readonly HierarchyRow[]
  lineageIds: string[]
  /** 谱系下标 → 该谱系内的 game 下标。 */
  lineageGames: number[][]
  games: HierarchyGame[]
  /** game 下标 → 该 game 内的行下标。 */
  gameRows: number[][]
  /** 谱系下标 → 该谱系内的行下标。 */
  lineageRows: number[][]
}

/** 构建层级索引；state 行必须唯一，权重必须可用。 */
export function buildHierarchy(rows: readonly HierarchyRow[]): HierarchyIndex {
  if (rows.length === 0) {
    throw new AnalysisError("empty-rows", "buildHierarchy: no rows")
  }
  const lineageIds: string[] = []
  const lineageIndex = new Map<string, number>()
  const gameIndex = new Map<string, number>()
  const games: HierarchyGame[] = []
  const lineageGames: number[][] = []
  const lineageRows: number[][] = []
  const gameRows: number[][] = []
  const seenStates = new Set<string>()

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex]!
    if (seenStates.has(row.stateId)) {
      throw new AnalysisError(
        "duplicate-state-id",
        `buildHierarchy: duplicate stateId ${row.stateId}`,
      )
    }
    seenStates.add(row.stateId)
    if (!Number.isFinite(row.samplingWeight) || row.samplingWeight <= 0) {
      throw new AnalysisError(
        "zero-weight",
        `buildHierarchy: unusable samplingWeight ${String(row.samplingWeight)} for state ${row.stateId}`,
      )
    }

    let lineage = lineageIndex.get(row.lineageId)
    if (lineage === undefined) {
      lineage = lineageIds.length
      lineageIndex.set(row.lineageId, lineage)
      lineageIds.push(row.lineageId)
      lineageGames.push([])
      lineageRows.push([])
    }

    const gameKey = `${lineage}\u0000${row.gameId}`
    let game = gameIndex.get(gameKey)
    if (game === undefined) {
      game = games.length
      gameIndex.set(gameKey, game)
      games.push({ gameId: row.gameId, lineageIndex: lineage })
      gameRows.push([])
      lineageGames[lineage]!.push(game)
    }

    gameRows[game]!.push(rowIndex)
    lineageRows[lineage]!.push(rowIndex)
  }

  return { rows, lineageIds, lineageGames, games, gameRows, lineageRows }
}

/** 行下标 → 行。 */
export function rowAt(index: HierarchyIndex, rowIndex: number): HierarchyRow {
  const row = index.rows[rowIndex]
  if (!row) {
    throw new AnalysisError("invalid-input", `rowAt: row index ${rowIndex} out of range`)
  }
  return row
}
