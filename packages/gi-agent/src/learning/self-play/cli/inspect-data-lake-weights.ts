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
 * 归因 W4.1 — 已落库 credit-decay 权重的**可行性探针**（只读，不写任何数据）。
 *
 *   pnpm exec gnx src/learning/self-play/cli/inspect-data-lake-weights.ts \
 *     --db D:/gitcg-data/v31-f6/samples.sqlite --games 40 --json <report.json>
 *
 * 回答三件事：
 *   1. 库有多大（行数 / 局数 / 每局样本数分布 / 权重值分布 / 来源与侧别）；
 *   2. 旧权重是不是**修复前公式**的侧别常数模式（同局同侧权重恒等；逐行与
 *      `1 - turn/maxTurn`（turn = 侧别）的闭式解比对）；
 *   3. 能不能重建 ordinal ⇒ 能不能 backfill：
 *      - 物理落库顺序是否 **side-blocked**（先整块 side 0 再整块 side 1）——
 *        若是，则 `(gameId, rowid)` 顺序 **≠** 真实行动交错顺序，必须重建；
 *      - `state_observation.candidate_actions[..].is_fast` 的可用率（重建的燃料）；
 *      - 抽样局的 `trusted` 比例（交错唯一确定的比例）与重算后与落库值**逐行相等**
 *        的比例（后者只有在"落库值已经是修复后正确值"的库上才会是 100%，
 *        可用来给权重重建器做端到端验收）。
 */

import { existsSync, statSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import {
  collectLakeTableStats,
  listGameIds,
  loadGameRows,
  loadOpponentPristineFlags,
  measureOldWeightSignature,
  openLake,
  sampleColumns,
  type LakeTableStats,
  type SqliteDatabase,
} from "../credit-weight-lake.js"
import { planGameBackfill } from "../credit-weight-reconstruct.js"

interface CliArgs {
  dbPath: string
  games: number
  jsonPath?: string
}

interface LayoutEvidence {
  gamesSampled: number
  sideBlockedGames: number
  /** 交错布局的局数（side 0/1 交替出现）——若 > 0 说明库不是单一写入路径 */
  interleavedGames: number
  /** 样本行 id 在局内是否连续（AUTOINCREMENT 顺序 = 物理落库顺序） */
  contiguousIdGames: number
}

interface ReconstructabilityEvidence {
  gamesSampled: number
  gamesWithObservation: number
  gamesWithIsFast: number
  trustedGames: number
  ambiguousGames: number
  inconsistentGames: number
  structuralIssueGames: number
  resolutionCounts: Record<string, number>
  rowsRecomputed: number
  rowsChanged: number
  rowsUnchanged: number
  /** 重算值 == 落库值的局数（post-fix 库上应等于可重建局数） */
  exactMatchGames: number
  /** 重算值 == 落库值的行数 */
  exactMatchRows: number
  sampleChanges: Array<{ gameId: string; rowId: number; ordinal: number; from: number; to: number }>
}

interface ProbeReport {
  schema: "w41_credit_weight_probe.v1"
  dbPath: string
  dbBytes: number
  generatedAt: string
  columns: string[]
  /** `samples` 表是否有 ordinal 列（修复后新增列应出现在这里） */
  hasOrdinalColumn: boolean
  stats: LakeTableStats
  buggyPattern: {
    gamesSampled: number
    rowsSampled: number
    /** 整局每一行都与旧闭式解完全一致的局数（旧库应 = gamesSampled） */
    gamesFullyMatchingOldFormula: number
    rowsMatchingOldFormula: number
  }
  layout: LayoutEvidence
  reconstructability: ReconstructabilityEvidence
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dbPath = resolve(args.dbPath)
  if (!existsSync(dbPath)) throw new Error(`data-lake not found: ${dbPath}`)

  const db = openLake(dbPath, { readonly: true })
  let report: ProbeReport
  try {
    report = buildReport(db, dbPath, args)
  } finally {
    db.close()
  }

  if (args.jsonPath) {
    const target = resolve(args.jsonPath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[w41-probe] report: ${target}`)
  }
  console.log(formatSummary(report))
}

function buildReport(db: SqliteDatabase, dbPath: string, args: CliArgs): ProbeReport {
  const columns = sampleColumns(db)
  const stats = collectLakeTableStats(db)
  const gameIds = listGameIds(db, args.games)
  const buggy = measureOldWeightSignature(db, gameIds)
  const layout = measureLayout(db, gameIds)
  const reconstructability = measureReconstructability(db, gameIds)

  return {
    schema: "w41_credit_weight_probe.v1",
    dbPath,
    dbBytes: statSync(dbPath).size,
    generatedAt: new Date().toISOString(),
    columns,
    hasOrdinalColumn: columns.includes("ordinal"),
    stats,
    buggyPattern: {
      gamesSampled: buggy.games,
      rowsSampled: buggy.rows,
      gamesFullyMatchingOldFormula: buggy.gamesFullyMatchingOldFormula,
      rowsMatchingOldFormula: buggy.rowsMatchingOldFormula,
    },
    layout,
    reconstructability,
  }
}

/**
 * 物理落库布局证据：`buildSampleRecords` 先追加整块 side 0、再整块 side 1，
 * 因此局内行序是 `0…01…1`。若成立 ⇒ rowid 推不出真实行动 ordinal。
 */
function measureLayout(db: SqliteDatabase, gameIds: readonly string[]): LayoutEvidence {
  const stmt = db.prepare("SELECT id, player FROM samples WHERE game_id = ? ORDER BY id")
  let sideBlockedGames = 0
  let interleavedGames = 0
  let contiguousIdGames = 0
  for (const gameId of gameIds) {
    const rows = stmt.all(gameId) as Array<{ id: number; player: number }>
    const players = rows.map((row) => row.player)
    const firstOne = players.indexOf(1)
    const blocked =
      firstOne === -1 ||
      (players.slice(0, firstOne).every((player) => player === 0) &&
        players.slice(firstOne).every((player) => player === 1))
    if (blocked) sideBlockedGames++
    else interleavedGames++
    const contiguous = rows.every(
      (row, index) => index === 0 || row.id === rows[index - 1]!.id + 1,
    )
    if (contiguous) contiguousIdGames++
  }
  return {
    gamesSampled: gameIds.length,
    sideBlockedGames,
    interleavedGames,
    contiguousIdGames,
  }
}

function measureReconstructability(
  db: SqliteDatabase,
  gameIds: readonly string[],
): ReconstructabilityEvidence {
  const resolutionCounts: Record<string, number> = {}
  const sampleChanges: ReconstructabilityEvidence["sampleChanges"] = []
  let gamesWithObservation = 0
  let gamesWithIsFast = 0
  let trustedGames = 0
  let ambiguousGames = 0
  let inconsistentGames = 0
  let structuralIssueGames = 0
  let rowsRecomputed = 0
  let rowsChanged = 0
  let rowsUnchanged = 0
  let exactMatchGames = 0
  let exactMatchRows = 0

  for (const gameId of gameIds) {
    const loaded = loadGameRows(db, gameId)
    if (loaded.rows.length === 0) continue
    if (loaded.missingOpponentDeclaredEnd < loaded.rows.length) gamesWithObservation++
    if (loaded.missingIsFast === 0) gamesWithIsFast++
    if (loaded.missingIsFast > 0) continue

    const pristine = loadOpponentPristineFlags(db, loaded.firstRowIds)
    for (const row of loaded.rows) {
      const flag = pristine.get(row.rowId)
      if (flag !== undefined) row.opponentPristine = flag
    }

    const plan = planGameBackfill(loaded.rows)
    const reconstruction = plan.reconstruction
    resolutionCounts[reconstruction.resolution] =
      (resolutionCounts[reconstruction.resolution] ?? 0) + 1
    if (reconstruction.structuralIssues.length > 0) structuralIssueGames++
    if (reconstruction.trusted) trustedGames++
    if (reconstruction.resolution === "ambiguous") ambiguousGames++
    if (reconstruction.resolution === "inconsistent") inconsistentGames++

    rowsRecomputed += loaded.rows.length
    rowsChanged += plan.updates.length
    rowsUnchanged += plan.unchanged
    exactMatchRows += plan.unchanged
    let gameExact = true
    for (const update of plan.updates) {
      gameExact = false
      if (sampleChanges.length < 12) {
        sampleChanges.push({
          gameId,
          rowId: update.rowId,
          ordinal: update.ordinal,
          from: update.from,
          to: update.to,
        })
      }
    }
    if (gameExact) exactMatchGames++
  }

  return {
    gamesSampled: gameIds.length,
    gamesWithObservation,
    gamesWithIsFast,
    trustedGames,
    ambiguousGames,
    inconsistentGames,
    structuralIssueGames,
    resolutionCounts,
    rowsRecomputed,
    rowsChanged,
    rowsUnchanged,
    exactMatchGames,
    exactMatchRows,
    sampleChanges,
  }
}

function formatSummary(report: ProbeReport): string {
  const { stats, buggyPattern, layout, reconstructability: rec } = report
  const pct = (numerator: number, denominator: number) =>
    denominator > 0 ? `${((numerator / denominator) * 100).toFixed(1)}%` : "n/a"
  return [
    `[w41-probe] db=${report.dbPath} (${(report.dbBytes / 1024 / 1024).toFixed(1)} MiB)`,
    `[w41-probe] samples table columns: ${report.columns.join(", ")}`,
    `[w41-probe] ordinal column present: ${report.hasOrdinalColumn}`,
    `[w41-probe] rows=${stats.totalRows} games=${stats.totalGames} rows/game min=${stats.gameSize.min} p50=${stats.gameSize.p50} p90=${stats.gameSize.p90} max=${stats.gameSize.max}`,
    `[w41-probe] players=${JSON.stringify(stats.playerCounts)} sources=${JSON.stringify(stats.sourceCounts)}`,
    `[w41-probe] weight histogram (top): ${stats.weightHistogram
      .slice(0, 10)
      .map((entry) => `${entry.weight}×${entry.count}`)
      .join(" ")}`,
    `[w41-probe] state_observation rows=${stats.rowsWithObservation}/${stats.totalRows} selected_action_index rows=${stats.rowsWithSelectedAction}/${stats.totalRows}`,
    `[w41-probe] OLD-FORMULA SIGNATURE: sampled ${buggyPattern.gamesSampled} games / ${buggyPattern.rowsSampled} rows; games fully matching the old formula ${buggyPattern.gamesFullyMatchingOldFormula}/${buggyPattern.gamesSampled}; rows matching ${buggyPattern.rowsMatchingOldFormula}/${buggyPattern.rowsSampled} (${pct(buggyPattern.rowsMatchingOldFormula, buggyPattern.rowsSampled)})`,
    `[w41-probe] LAYOUT: side-blocked games ${layout.sideBlockedGames}/${layout.gamesSampled}, interleaved ${layout.interleavedGames}, contiguous-id ${layout.contiguousIdGames}`,
    `[w41-probe] RECONSTRUCT: is_fast available in ${rec.gamesWithIsFast}/${rec.gamesSampled} sampled games; trusted ${rec.trustedGames}, ambiguous ${rec.ambiguousGames}, inconsistent ${rec.inconsistentGames}, structural-issue ${rec.structuralIssueGames}`,
    `[w41-probe] RECONSTRUCT: resolutions ${JSON.stringify(rec.resolutionCounts)}`,
    `[w41-probe] RECONSTRUCT: rows recomputed=${rec.rowsRecomputed} changed=${rec.rowsChanged} already-correct=${rec.rowsUnchanged}`,
    `[w41-probe] RECONSTRUCT: exact-match games ${rec.exactMatchGames}/${rec.trustedGames} (post-fix 库应 = trusted 局数) rows ${rec.exactMatchRows}/${rec.rowsRecomputed}`,
  ].join("\n")
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dbPath: "", games: 40 }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    switch (flag) {
      case "--db":
        args.dbPath = argv[++i] ?? ""
        break
      case "--games": {
        const value = Number(argv[++i])
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error("--games expects a positive integer")
        }
        args.games = value
        break
      }
      case "--json":
        args.jsonPath = argv[++i]
        break
      default:
        throw new Error(`unknown flag: ${flag}`)
    }
  }
  if (!args.dbPath) {
    throw new Error(
      "Usage: pnpm exec gnx src/learning/self-play/cli/inspect-data-lake-weights.ts --db <samples.sqlite> [--games <n>] [--json <path>]",
    )
  }
  return args
}

await main()
