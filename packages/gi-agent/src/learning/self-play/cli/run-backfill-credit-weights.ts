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
 * 归因 W4.1 — 旧 credit-decay 权重的一次性 backfill CLI。
 *
 * 用法（`pnpm exec gnx`，不带 NODE_ENV=development）：
 *
 *   # 干跑（默认）：只读，打印将变更的行数与前后权重分布
 *   pnpm exec gnx src/learning/self-play/cli/run-backfill-credit-weights.ts \
 *     --db D:/gitcg-data/v31-f6/samples.sqlite --report output/_w41-credit-backfill/dryrun.json
 *
 *   # 真写：先自动备份 db 文件，再在单事务里批量 UPDATE
 *   pnpm exec gnx src/learning/self-play/cli/run-backfill-credit-weights.ts \
 *     --db D:/gitcg-data/v31-f6/samples.sqlite --apply
 *
 * 旗标
 * ----
 *   --db <path>           data-lake SQLite（必需）
 *   --apply               真写（缺省 = 干跑）
 *   --backup <path>       备份路径（缺省 `<db>.backup-<yyyyMMdd-HHmmss>`；仅 --apply 有效）
 *   --limit-games <n>     只处理前 n 局（干跑冒烟 / 抽样）
 *   --report <path>       落 JSON 报告
 *   --include-untrusted   连"判定不唯一"的局也按 best-effort 写（默认跳过；**不安全**）
 *
 * 安全性
 * ------
 *   1. **默认干跑**，只有显式 `--apply` 才写；
 *   2. `--apply` 先 `PRAGMA wal_checkpoint(TRUNCATE)` 再整文件备份（含 -wal/-shm）；
 *   3. 只有 `reconstructGameOrder(...).trusted === true` 的局才会被写；判定不唯一 /
 *      结构自检失败 / `is_fast` 缺失的局**整局跳过**并在报告里逐条列因由；
 *   4. 公式与 `self-play-collector.buildSampleRecords` 同源：credit 直接 import
 *      `computeCreditDecay`，其余因子镜像在 `credit-weight-reconstruct.ts` 的
 *      `WEIGHT_FORMULA`（单测逐值对齐）。
 */

import { copyFileSync, existsSync, statSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import {
  listGameIds,
  loadGameRows,
  loadOpponentPristineFlags,
  openLake,
  sampleColumns,
  type SqliteDatabase,
} from "../credit-weight-lake.js"
import {
  buggyCreditWeight,
  planGameBackfill,
  WEIGHT_FORMULA,
  type GameBackfillUpdate,
  type GameOrderReconstruction,
} from "../credit-weight-reconstruct.js"

interface CliArgs {
  dbPath: string
  apply: boolean
  backupPath?: string
  limitGames?: number
  reportPath?: string
  includeUntrusted: boolean
}

interface SkippedGame {
  gameId: string
  rows: number
  reason: string
  detail: string
}

interface GameReportRow {
  gameId: string
  rows: number
  startSide: 0 | 1
  resolution: string
  candidateMismatches: [number, number]
  changed: number
  unchanged: number
  storedBuggyMatch: number
}

interface BackfillReport {
  schema: "w41_credit_weight_backfill.v1"
  dbPath: string
  mode: "dry-run" | "apply"
  columns: string[]
  generatedAt: string
  formula: typeof WEIGHT_FORMULA & { credit: string }
  totals: {
    games: number
    gamesBackfilled: number
    gamesSkipped: number
    rows: number
    rowsChanged: number
    rowsUnchanged: number
    rowsSkipped: number
    storedWeightMatchesBuggyFormula: number
  }
  weightDistribution: {
    before: Array<{ weight: number; count: number }>
    after: Array<{ weight: number; count: number }>
  }
  skipped: SkippedGame[]
  games: GameReportRow[]
  apply?: {
    backupPath: string
    updatedRows: number
    transaction: "committed"
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const dbPath = resolve(args.dbPath)

  if (!existsSync(dbPath)) {
    throw new Error(`data-lake not found: ${dbPath}`)
  }

  // ── 干跑（只读）───────────────────────────────────────────────────────────
  const readonlyDb = openLake(dbPath, { readonly: true })
  let plan: ReturnType<typeof scan> | null = null
  let columns: string[] = []
  try {
    columns = sampleColumns(readonlyDb)
    plan = scan(readonlyDb, args)
  } finally {
    readonlyDb.close()
  }
  if (plan === null) throw new Error("unreachable: scan did not run")

  const report: BackfillReport = buildReport(args, dbPath, plan, columns)

  if (args.apply && plan.totalUpdates.length > 0) {
    const backupPath = args.backupPath
      ? resolve(args.backupPath)
      : `${dbPath}.backup-${timestampSlug(new Date())}`
    // 备份前先落 WAL，保证单文件备份就是完整快照。
    const checkpointDb = openLake(dbPath, { readonly: false })
    try {
      try {
        checkpointDb.pragma("wal_checkpoint(TRUNCATE)")
      } catch {
        // 非 WAL 库 / 权限不足时忽略：仍会连 -wal/-shm 一起备份
      }
    } finally {
      checkpointDb.close()
    }
    backupLakeFiles(dbPath, backupPath)

    const writeDb = openLake(dbPath, { readonly: false })
    let updatedRows = 0
    try {
      writeDb.transaction((updates: GameBackfillUpdate[]) => {
        const stmt = writeDb.prepare("UPDATE samples SET weight = ? WHERE id = ?")
        for (const update of updates) {
          updatedRows += stmt.run(update.to, update.rowId).changes
        }
      })(plan.totalUpdates)
    } finally {
      writeDb.close()
    }
    report.apply = { backupPath, updatedRows, transaction: "committed" }
    console.log(`[w41-backfill] backup: ${backupPath}`)
    console.log(`[w41-backfill] updated rows: ${updatedRows}`)
  }

  if (args.reportPath) {
    const target = resolve(args.reportPath)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, `${JSON.stringify(report, null, 2)}\n`, "utf8")
    console.log(`[w41-backfill] report: ${target}`)
  }

  console.log(formatSummary(report))
}

interface ScanResult {
  rows: number
  totalUpdates: GameBackfillUpdate[]
  skipped: SkippedGame[]
  games: GameReportRow[]
  rowsUnchanged: number
  rowsSkipped: number
  storedBuggyMatch: number
  before: Map<number, number>
  after: Map<number, number>
  totalGames: number
}

function scan(db: SqliteDatabase, args: CliArgs): ScanResult {
  const gameIds = listGameIds(db, args.limitGames)
  const totalGames = Number(
    (db.prepare("SELECT COUNT(DISTINCT game_id) AS c FROM samples").get() as { c: number }).c,
  )
  const totalUpdates: GameBackfillUpdate[] = []
  const skipped: SkippedGame[] = []
  const games: GameReportRow[] = []
  const before = new Map<number, number>()
  const after = new Map<number, number>()
  let rows = 0
  let rowsUnchanged = 0
  let rowsSkipped = 0
  let storedBuggyMatch = 0

  for (const gameId of gameIds) {
    const loaded = loadGameRows(db, gameId)
    rows += loaded.rows.length

    // pristine tiebreak 只需要两侧首行
    const pristine = loadOpponentPristineFlags(db, loaded.firstRowIds)
    for (const row of loaded.rows) {
      const flag = pristine.get(row.rowId)
      if (flag !== undefined) row.opponentPristine = flag
      before.set(row.storedWeight, (before.get(row.storedWeight) ?? 0) + 1)
      if (
        Math.abs(
          buggyCreditWeight({
            side: row.side,
            round: row.round,
            isWinner: row.isWinner,
          }) - row.storedWeight,
        ) < 1e-9
      ) {
        storedBuggyMatch++
      }
    }

    if (loaded.missingIsFast > 0) {
      rowsSkipped += loaded.rows.length
      skipped.push({
        gameId,
        rows: loaded.rows.length,
        reason: "missing-is-fast",
        detail: `${loaded.missingIsFast}/${loaded.rows.length} 行取不到 candidate_actions[selected_action_index].is_fast（state_observation 为空或 schema 过旧）`,
      })
      continue
    }

    const gamePlan = planGameBackfill(loaded.rows)
    const reconstruction = gamePlan.reconstruction

    if (!reconstruction.trusted && !args.includeUntrusted) {
      rowsSkipped += loaded.rows.length
      skipped.push({
        gameId,
        rows: loaded.rows.length,
        reason: reconstruction.resolution,
        detail: describeUntrusted(reconstruction),
      })
      continue
    }

    rowsUnchanged += gamePlan.unchanged
    for (const update of gamePlan.updates) {
      totalUpdates.push(update)
      after.set(update.to, (after.get(update.to) ?? 0) + 1)
    }
    // 未变更行也要计入 after 分布
    const changedIds = new Set(gamePlan.updates.map((update) => update.rowId))
    for (const row of loaded.rows) {
      if (!changedIds.has(row.rowId)) {
        after.set(row.storedWeight, (after.get(row.storedWeight) ?? 0) + 1)
      }
    }

    games.push({
      gameId,
      rows: loaded.rows.length,
      startSide: reconstruction.startSide,
      resolution: reconstruction.resolution,
      candidateMismatches: reconstruction.candidateMismatches,
      changed: gamePlan.updates.length,
      unchanged: gamePlan.unchanged,
      storedBuggyMatch: loaded.rows.filter(
        (row) =>
          Math.abs(
            buggyCreditWeight({
              side: row.side,
              round: row.round,
              isWinner: row.isWinner,
            }) - row.storedWeight,
          ) < 1e-9,
      ).length,
    })
  }

  return {
    rows,
    totalUpdates,
    skipped,
    games,
    rowsUnchanged,
    rowsSkipped,
    storedBuggyMatch,
    before,
    after,
    totalGames,
  }
}

function describeUntrusted(reconstruction: GameOrderReconstruction): string {
  if (reconstruction.structuralIssues.length > 0) {
    return `结构自检失败：${reconstruction.structuralIssues.slice(0, 3).join("; ")}`
  }
  if (reconstruction.resolution === "ambiguous") {
    return `两个候选交错均与 opponent_declared_end 自洽（${reconstruction.candidateMismatches.join("/")}），且 is_first_player / pristine tiebreak 判不出唯一答案`
  }
  return `两个候选交错均与 opponent_declared_end 失配（${reconstruction.candidateMismatches.join("/")}）：落库数据与"快速行动不改变行动权 + 先宣布结束者下回合先手"模型不符`
}

function buildReport(
  args: CliArgs,
  dbPath: string,
  plan: ScanResult,
  columns: string[],
): BackfillReport {
  const sorted = (map: Map<number, number>, limit = 24) =>
    [...map.entries()]
      .map(([weight, count]) => ({ weight, count }))
      .sort((a, b) => b.count - a.count || a.weight - b.weight)
      .slice(0, limit)
  return {
    schema: "w41_credit_weight_backfill.v1",
    dbPath,
    mode: args.apply ? "apply" : "dry-run",
    columns,
    generatedAt: new Date().toISOString(),
    formula: {
      ...WEIGHT_FORMULA,
      credit: "computeCreditDecay(ordinal, totalActions) = exp(-clamp(1 - ordinal/(totalActions-1), 0, 1) * 1.5)",
    },
    totals: {
      games: plan.totalGames,
      gamesBackfilled: plan.games.length,
      gamesSkipped: plan.skipped.length,
      rows: plan.rows,
      rowsChanged: plan.totalUpdates.length,
      rowsUnchanged: plan.rowsUnchanged,
      rowsSkipped: plan.rowsSkipped,
      storedWeightMatchesBuggyFormula: plan.storedBuggyMatch,
    },
    weightDistribution: {
      before: sorted(plan.before),
      after: sorted(plan.after),
    },
    skipped: plan.skipped,
    games: plan.games,
  }
}

function formatSummary(report: BackfillReport): string {
  const { totals } = report
  const changedPct =
    totals.rows > 0 ? ((totals.rowsChanged / totals.rows) * 100).toFixed(1) : "0.0"
  return [
    `[w41-backfill] mode=${report.mode} db=${report.dbPath}`,
    `[w41-backfill] games scanned=${totals.games} backfillable=${totals.gamesBackfilled} skipped=${totals.gamesSkipped}`,
    `[w41-backfill] rows=${totals.rows} changed=${totals.rowsChanged} (${changedPct}%) unchanged=${totals.rowsUnchanged} skipped=${totals.rowsSkipped}`,
    `[w41-backfill] stored weights matching the OLD buggy formula: ${totals.storedWeightMatchesBuggyFormula}/${totals.rows}`,
    `[w41-backfill] weight before (top): ${formatHistogram(report.weightDistribution.before)}`,
    `[w41-backfill] weight after  (top): ${formatHistogram(report.weightDistribution.after)}`,
    ...report.skipped
      .slice(0, 5)
      .map((entry) => `[w41-backfill] skipped ${entry.gameId} (${entry.reason}): ${entry.detail}`),
  ].join("\n")
}

function formatHistogram(entries: Array<{ weight: number; count: number }>): string {
  return entries
    .slice(0, 8)
    .map((entry) => `${entry.weight}×${entry.count}`)
    .join(" ")
}

/** 备份 db 主文件与同目录的 -wal / -shm 旁档。 */
function backupLakeFiles(dbPath: string, backupPath: string): void {
  copyFileSync(dbPath, backupPath)
  for (const suffix of ["-wal", "-shm"]) {
    const side = `${dbPath}${suffix}`
    if (existsSync(side) && statSync(side).isFile()) {
      copyFileSync(side, `${backupPath}${suffix}`)
    }
  }
}

function timestampSlug(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0")
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("")
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { dbPath: "", apply: false, includeUntrusted: false }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!
    switch (flag) {
      case "--db":
        args.dbPath = argv[++i] ?? ""
        break
      case "--apply":
        args.apply = true
        break
      case "--backup":
        args.backupPath = argv[++i]
        break
      case "--limit-games":
        args.limitGames = parsePositiveInt(flag, argv[++i])
        break
      case "--report":
        args.reportPath = argv[++i]
        break
      case "--include-untrusted":
        args.includeUntrusted = true
        break
      default:
        throw new Error(`unknown flag: ${flag}`)
    }
  }
  if (!args.dbPath) {
    throw new Error(
      "Usage: pnpm exec gnx src/learning/self-play/cli/run-backfill-credit-weights.ts --db <samples.sqlite> [--apply] [--backup <path>] [--limit-games <n>] [--report <path>] [--include-untrusted]",
    )
  }
  return args
}

function parsePositiveInt(flag: string, raw: string | undefined): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} expects a positive integer, got: ${raw ?? "(missing)"}`)
  }
  return value
}

await main()
