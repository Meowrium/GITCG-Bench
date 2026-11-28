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
 * 归因 W4.1 — data-lake（`samples` 表）只读/读写访问层，供
 * `inspect-data-lake-weights.ts`（探针）与 `run-backfill-credit-weights.ts`
 * （回填）复用。
 *
 * 与 `src/db/data-lake.ts` 的关系：那份是**写入侧**的 DataLake（含 JSON 兜底、
 * 迁移、批量插入）。本文件只做**离线批处理**读取 + 定向 UPDATE，因此：
 *   - 不引入 JSON 兜底（回填工具必须在 SQLite 上失败得响亮）；
 *   - 只取重建 ordinal 必需的最小列集，`state_observation` 用
 *     `json_extract` 在 SQL 侧裁剪（59k 行 × 5KB 的 JSON 全量解析没必要）；
 *   - better-sqlite3 的解析方式与 data-lake.ts 保持一致（`createRequire(import.meta.url)`，
 *     这样 gnx 的 NODE_PATH 不会把它带偏到 JSON 兜底）。
 */

import { createRequire } from "node:module"
import type BetterSqlite3 from "better-sqlite3"
import type { LakeSampleRow } from "./credit-weight-reconstruct.js"

const requireFromHere = createRequire(import.meta.url)

export type SqliteDatabase = BetterSqlite3.Database
export type SqliteStatement = BetterSqlite3.Statement

let cachedCtor: typeof BetterSqlite3 | undefined
let cachedError: string | undefined

/** 解析 better-sqlite3 构造器；失败时抛出（不做 JSON 兜底）。 */
export function requireSqlite(): typeof BetterSqlite3 {
  if (cachedCtor) return cachedCtor
  try {
    cachedCtor = requireFromHere("better-sqlite3") as typeof BetterSqlite3
    return cachedCtor
  } catch (error) {
    cachedError = error instanceof Error ? error.message.split("\n")[0] : String(error)
    throw new Error(
      `better-sqlite3 不可用（${cachedError}）：backfill 工具必须在 SQLite 上运行，不提供 JSON 兜底。`,
    )
  }
}

export interface OpenLakeOptions {
  readonly?: boolean
}

/** 打开 data-lake SQLite。`readonly` 缺省 true。 */
export function openLake(dbPath: string, options: OpenLakeOptions = {}): SqliteDatabase {
  const DatabaseCtor = requireSqlite()
  const readonly = options.readonly ?? true
  return new DatabaseCtor(dbPath, { readonly, fileMustExist: true })
}

/** `samples` 表的列名（用于探针报告与字段可用性诊断）。 */
export function sampleColumns(db: SqliteDatabase): string[] {
  return db
    .prepare("PRAGMA table_info(samples)")
    .all()
    .map((row) => String((row as { name: unknown }).name))
}

/**
 * 单局行查询：把重建所需字段在 SQL 侧裁出来。
 *
 * `is_fast` / `opponent_declared_end` / `is_first_player` 全部走 `json_extract`，
 * 路径 `candidate_actions[selected_action_index]` 用 SQL 字符串拼接（SQLite 支持）。
 */
const GAME_ROWS_SQL = `
SELECT
  id,
  player,
  round,
  action_case,
  label,
  weight,
  json_extract(state_observation, '$.meta.opponent_declared_end') AS opponent_declared_end,
  json_extract(
    state_observation,
    '$.candidate_actions[' || json_extract(state_observation, '$.selected_action_index') || '].is_fast'
  ) AS is_fast,
  json_extract(state_observation, '$.self.is_first_player') AS is_first_player
FROM samples
WHERE game_id = ?
ORDER BY id
`

interface RawGameRow {
  id: number
  player: number
  round: number
  action_case: string
  label: number
  weight: number
  opponent_declared_end: number | null
  is_fast: number | null
  is_first_player: number | null
}

export interface GameRowsLoad {
  rows: LakeSampleRow[]
  /** `is_fast` 缺失（state_observation 为空 / schema 过旧）的行数 */
  missingIsFast: number
  /** `opponent_declared_end` 缺失的行数 */
  missingOpponentDeclaredEnd: number
  /** 有 `is_first_player` 的行数（schema ≥3 才有） */
  rowsWithFirstPlayer: number
  /** 两侧各自第一行的 rowId（pristine tiebreak 用），按 side 索引 */
  firstRowIds: [number | null, number | null]
}

/** 逐行读入一局样本（含列级可用性统计）。 */
export function loadGameRows(db: SqliteDatabase, gameId: string): GameRowsLoad {
  const raw = db.prepare(GAME_ROWS_SQL).all(gameId) as RawGameRow[]
  let missingIsFast = 0
  let missingOpponentDeclaredEnd = 0
  let rowsWithFirstPlayer = 0
  const firstRowIds: [number | null, number | null] = [null, null]
  const rows: LakeSampleRow[] = raw.map((row) => {
    const side = (row.player === 1 ? 1 : 0) as 0 | 1
    if (row.is_fast === null || row.is_fast === undefined) missingIsFast++
    if (row.opponent_declared_end === null || row.opponent_declared_end === undefined) {
      missingOpponentDeclaredEnd++
    }
    if (row.is_first_player !== null && row.is_first_player !== undefined) rowsWithFirstPlayer++
    if (firstRowIds[side] === null) firstRowIds[side] = row.id
    return {
      rowId: row.id,
      side,
      round: row.round,
      actionCase: row.action_case,
      isFast: row.is_fast === 1,
      opponentDeclaredEnd: row.opponent_declared_end === 1,
      isWinner: row.label === 1,
      storedWeight: row.weight,
      isFirstPlayer:
        row.is_first_player === null || row.is_first_player === undefined
          ? null
          : row.is_first_player === 1,
      opponentPristine: null,
    }
  })
  return { rows, missingIsFast, missingOpponentDeclaredEnd, rowsWithFirstPlayer, firstRowIds }
}

/**
 * 开局"对手尚未行动"判定。
 *
 * 口径 = 该样本视角下对手的快照仍处于**行动阶段开始前**的初值：
 *   hand 5 / pile 25（默认 `initialHandsCount` = 5，30 张牌组）
 *   dice 合计 8（默认 `initialDiceCount` = 8）
 *   角色全部满血、0 充能、无附着、无 aura，场上无召唤物/支援/战斗状态
 *   declared_end / legend_used 均为 false
 *
 * ⚠️ 这是**启发式**，只在 `opponent_declared_end` 首要判据并列时用于 tiebreak；
 * 判不出唯一答案就整局跳过（不写）。
 */
export function isPristineOpponentView(view: unknown): boolean {
  if (!view || typeof view !== "object") return false
  const side = view as Record<string, unknown>
  if (side.hand_size !== 5) return false
  if (side.pile_size !== 25) return false
  if (side.declared_end !== false) return false
  if (side.legend_used !== false) return false
  const diceTotal = Array.isArray(side.dice_counts)
    ? (side.dice_counts as unknown[]).reduce<number>(
        (sum, value) => sum + (typeof value === "number" ? value : 0),
        0,
      )
    : -1
  if (diceTotal !== 8) return false
  for (const key of ["summons", "supports", "combat_statuses"]) {
    const list = side[key]
    if (!Array.isArray(list) || list.length > 0) return false
  }
  const characters = side.characters
  if (!Array.isArray(characters) || characters.length === 0) return false
  for (const character of characters as Array<Record<string, unknown>>) {
    if (character.health !== character.max_health) return false
    if (character.energy !== 0) return false
    if ((character.aura ?? 0) !== 0) return false
    const attached = character.attached_definition_ids
    if (Array.isArray(attached) && attached.length > 0) return false
  }
  if (Array.isArray(side.hand) && (side.hand as unknown[]).length !== 5) return false
  return true
}

/** 读出指定行的 pristine tiebreak 标记（只读 `opponent` 子对象）。 */
export function loadOpponentPristineFlags(
  db: SqliteDatabase,
  rowIds: readonly (number | null)[],
): Map<number, boolean> {
  const ids = rowIds.filter((id): id is number => typeof id === "number")
  const result = new Map<number, boolean>()
  if (ids.length === 0) return result
  const placeholders = ids.map(() => "?").join(", ")
  const rows = db
    .prepare(`SELECT id, state_observation FROM samples WHERE id IN (${placeholders})`)
    .all(...ids) as Array<{ id: number; state_observation: string | null }>
  for (const row of rows) {
    if (!row.state_observation) {
      result.set(row.id, false)
      continue
    }
    try {
      const observation = JSON.parse(row.state_observation) as { opponent?: unknown }
      result.set(row.id, isPristineOpponentView(observation.opponent))
    } catch {
      result.set(row.id, false)
    }
  }
  return result
}

// ─────────────────────────────────────────────────────────────────────────────
// 表级统计（探针用）
// ─────────────────────────────────────────────────────────────────────────────

export interface LakeTableStats {
  totalRows: number
  totalGames: number
  playerCounts: Array<{ player: number; count: number }>
  sourceCounts: Array<{ source: string; count: number }>
  gameSize: { min: number; p50: number; p90: number; max: number }
  weightHistogram: Array<{ weight: number; count: number }>
  /** 有 state_observation 的行数 */
  rowsWithObservation: number
  /** state_observation 里能取到 selected_action_index 的行数 */
  rowsWithSelectedAction: number
}

/** 表级统计（全表扫描若干次；大库上按 `--limit-games` 的调用方自行取舍）。 */
export function collectLakeTableStats(
  db: SqliteDatabase,
  histogramLimit = 20,
): LakeTableStats {
  const totalRows = Number(
    (db.prepare("SELECT COUNT(*) AS c FROM samples").get() as { c: number }).c,
  )
  const totalGames = Number(
    (db.prepare("SELECT COUNT(DISTINCT game_id) AS c FROM samples").get() as { c: number }).c,
  )
  const playerCounts = db
    .prepare("SELECT player, COUNT(*) AS count FROM samples GROUP BY player ORDER BY player")
    .all() as Array<{ player: number; count: number }>
  const sourceCounts = db
    .prepare("SELECT source, COUNT(*) AS count FROM samples GROUP BY source ORDER BY count DESC")
    .all() as Array<{ source: string; count: number }>
  const sizes = db
    .prepare("SELECT COUNT(*) AS n FROM samples GROUP BY game_id ORDER BY n")
    .all() as Array<{ n: number }>
  const pick = (q: number) =>
    sizes.length === 0 ? 0 : sizes[Math.min(sizes.length - 1, Math.floor(q * sizes.length))]!.n
  const weightHistogram = db
    .prepare(
      `SELECT weight, COUNT(*) AS count FROM samples
       GROUP BY weight ORDER BY count DESC, weight ASC LIMIT ?`,
    )
    .all(histogramLimit) as Array<{ weight: number; count: number }>
  const observed = db
    .prepare(
      `SELECT
         SUM(CASE WHEN state_observation IS NOT NULL THEN 1 ELSE 0 END) AS obs,
         SUM(CASE WHEN json_extract(state_observation, '$.selected_action_index') IS NOT NULL
                  THEN 1 ELSE 0 END) AS sel
       FROM samples`,
    )
    .get() as { obs: number | null; sel: number | null }

  return {
    totalRows,
    totalGames,
    playerCounts,
    sourceCounts,
    gameSize: {
      min: sizes[0]?.n ?? 0,
      p50: pick(0.5),
      p90: pick(0.9),
      max: sizes[sizes.length - 1]?.n ?? 0,
    },
    weightHistogram,
    rowsWithObservation: observed.obs ?? 0,
    rowsWithSelectedAction: observed.sel ?? 0,
  }
}

/**
 * 旧 buggy 口径的**直接指纹**：修复前的权重只是 `(side, round === 1, isWinner)`
 * 三元的函数（credit 退化成侧别常数），因此逐行与闭式解比对即可判定。
 *
 * 注意：旧口径下**同侧权重并不恒等**（同一侧还会因 R1 惩罚 / 胜负角色因子分成
 * 2–4 个值），所以别用"同局同侧权重唯一"当判据——用逐行闭式解命中率。
 * 只统计 `--limit-games` 指定的前 N 局，避免大库全表扫描。
 */
export function measureOldWeightSignature(
  db: SqliteDatabase,
  gameIds: readonly string[],
): {
  games: number
  rows: number
  rowsMatchingOldFormula: number
  gamesFullyMatchingOldFormula: number
} {
  const stmt = db.prepare(
    "SELECT player, round, label, weight FROM samples WHERE game_id = ? ORDER BY id",
  )
  let rows = 0
  let rowsMatchingOldFormula = 0
  let gamesFullyMatchingOldFormula = 0
  for (const gameId of gameIds) {
    const gameRows = stmt.all(gameId) as Array<{
      player: number
      round: number
      label: number
      weight: number
    }>
    let gameMatches = 0
    for (const row of gameRows) {
      rows++
      const expected = oldFormulaWeight(row.player, row.round, row.label === 1)
      if (Math.abs(expected - row.weight) < 1e-9) {
        rowsMatchingOldFormula++
        gameMatches++
      }
    }
    if (gameRows.length > 0 && gameMatches === gameRows.length) gamesFullyMatchingOldFormula++
  }
  return { games: gameIds.length, rows, rowsMatchingOldFormula, gamesFullyMatchingOldFormula }
}

/** 探针用：按**修复前**公式算一份期望的 buggy 权重（闭式解）。 */
function oldFormulaWeight(side: number, round: number, isWinner: boolean): number {
  const maxTurn = 1
  const distFromEnd = Math.min(1, Math.max(0, 1 - side / maxTurn))
  const credit = Math.exp(-distFromEnd * 1.5)
  const r1Penalty = round === 1 ? 0.6 : 1.0
  const roleFactor = isWinner ? 1.0 : 0.8
  const weight = Math.min(1.5, Math.max(0.2, credit * r1Penalty * roleFactor))
  return Math.round(weight * 1000) / 1000
}

/** 列出 game_id（可限流）。 */
export function listGameIds(db: SqliteDatabase, limit?: number): string[] {
  const sql =
    limit && limit > 0
      ? "SELECT DISTINCT game_id FROM samples ORDER BY game_id LIMIT ?"
      : "SELECT DISTINCT game_id FROM samples ORDER BY game_id"
  const rows = (limit && limit > 0
    ? db.prepare(sql).all(limit)
    : db.prepare(sql).all()) as Array<{ game_id: string }>
  return rows.map((row) => row.game_id)
}
