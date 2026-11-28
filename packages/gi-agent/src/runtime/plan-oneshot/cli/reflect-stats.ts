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

import { readFile, realpath } from "node:fs/promises"
import { join } from "node:path"
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"

type Seat = 0 | 1
type ReadOwnTrace = (dir: string, gameDir: string, side: Seat) => Promise<unknown>
interface StatsGroup {
  dir: string
  summary: Record<string, unknown>
}

function counts() {
  return {
    games: 0, unknownGameCounts: 0, unseated: 0, rowMismatch: 0,
    seats: [{ games: 0, wins: 0, unknownWinner: 0 }, { games: 0, wins: 0, unknownWinner: 0 }],
    readable: 0, actionPoints: 0, fallback: 0, thenMiss: 0,
    missingMethod: 0, missingSeq: 0, missingFallback: 0, missingThenMiss: 0,
  }
}
type Counts = ReturnType<typeof counts>
const isRecord = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x)
const isSeat = (x: unknown): x is Seat => x === 0 || x === 1
const isCount = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0

/** Summaries belong to the selected plan role. In particular, a side1 summary's
 * perGame.planSide is ALREADY the opponent-plan's actual seat, not the main plan's. */
async function addGroup(c: Counts, { dir, summary }: StatsGroup, archiveSide: Seat, readTrace?: ReadOwnTrace): Promise<void> {
  const rows: unknown[] = Array.isArray(summary.perGame) ? summary.perGame : []
  if (isCount(summary.games)) {
    c.games += summary.games
    c.rowMismatch += Math.abs(summary.games - rows.length)
  } else c.unknownGameCounts++

  const gameDirs = readTrace ? null : new Set(await listGameDirs(dir))
  const seen = new Set<string>()
  for (const row of rows) {
    const seat = isRecord(row) ? row.planSide : undefined
    if (isSeat(seat) && isRecord(row)) {
      const bucket = c.seats[seat]!
      bucket.games++
      if (row.winner === seat) bucket.wins++
      else if (row.winner !== null && !isSeat(row.winner)) bucket.unknownWinner++
    } else c.unseated++

    // Use group + row directory, not seed (dual seats and multiple batches may share it).
    // Never follow a path from summary data outside the enumerated game directories.
    if (!isRecord(row) || typeof row.gameDir !== "string") continue
    if (seen.has(row.gameDir)) throw new Error("--reflect-stats: duplicate perGame.gameDir in one group")
    seen.add(row.gameDir)
    if (gameDirs && !gameDirs.has(row.gameDir)) continue
    let trace: unknown
    if (readTrace) trace = await readTrace(dir, row.gameDir, archiveSide)
    else {
      try {
        trace = JSON.parse(await readFile(join(dir, row.gameDir, traceFileNameOf(archiveSide)), "utf8"))
      } catch { continue }
    }
    if (!isRecord(trace) || !Array.isArray(trace.entries) || !isSeat(trace.side)) continue
    if (trace.gameVersion !== undefined && trace.gameVersion !== "v4.0.0") throw new Error("--reflect-stats requires v4.0.0 traces")
    if (isSeat(seat) && trace.side !== seat) throw new Error("--reflect-stats: trace.side disagrees with perGame.planSide")
    c.readable++
    // Count one action per sequence within this game/view. Multiple thenMiss rule
    // keys (or repeated records for an action) still contribute only one point.
    const points = new Map<number, { fallback?: boolean; thenMiss?: boolean }>()
    for (const e of trace.entries as unknown[]) {
      if (!isRecord(e) || typeof e.method !== "string") { c.missingMethod++; continue }
      if (e.method !== "action") continue
      if (!isCount(e.seq)) { c.missingSeq++; continue }
      const point = points.get(e.seq) ?? {}
      if (typeof e.fallbackUsed === "boolean") point.fallback = point.fallback || e.fallbackUsed
      if (Array.isArray(e.thenMiss) && e.thenMiss.every(k => typeof k === "string")) point.thenMiss = point.thenMiss || e.thenMiss.length > 0
      points.set(e.seq, point)
    }
    c.actionPoints += points.size
    for (const p of points.values()) {
      if (p.fallback === undefined) c.missingFallback++
      else if (p.fallback) c.fallback++
      if (p.thenMiss === undefined) c.missingThenMiss++
      else if (p.thenMiss) c.thenMiss++
    }
  }
}

function ratio(n: number, d: number, missing: number): string {
  if (missing > 0) return `NA (missing/inconsistent fields: ${missing})`
  return d === 0 ? "NA (zero denominator)" : `${n}/${d} (${(100 * n / d).toFixed(1)}%)`
}

/** Independently scoped denominators; only numeric readouts enter the model text. */
export async function reflectStatsSection(groups: readonly StatsGroup[], archiveSide: Seat, readTrace?: ReadOwnTrace): Promise<string> {
  const c = counts()
  const seen = new Set<string>()
  for (const g of groups) {
    const key = await realpath(g.dir)
    if (seen.has(key)) throw new Error("--reflect-stats: duplicate run directory")
    seen.add(key)
    await addGroup(c, g, archiveSide, readTrace)
  }
  const sample = c.unknownGameCounts ? "NA" : String(c.games)
  const missingRows = c.unseated + c.rowMismatch + c.unknownGameCounts
  const missingPoints = c.missingMethod + c.missingSeq
  return [
    "# Full-batch seats and retained-trace actions (pooled across the selected groups)",
    `Sample N=${sample}; readable own traces=${c.readable}/${sample}; unreadable or absent=${c.unknownGameCounts || c.rowMismatch ? "NA" : c.games - c.readable}.`,
    ...c.seats.map((s, i) => `Seat ${i} wins/games=${ratio(s.wins, s.games, missingRows + s.unknownWinner)}`),
    `Retained-trace actionPoints=${c.actionPoints}; actionFallbackRate=${ratio(c.fallback, c.actionPoints, missingPoints + c.missingFallback)}; thenMissPointRate=${ratio(c.thenMiss, c.actionPoints, missingPoints + c.missingThenMiss)}.`,
    `Missing fields: batch game counts=${c.unknownGameCounts}, perGame row count discrepancies=${c.rowMismatch}, seat=${c.unseated}, winner=${c.seats.reduce((n,s) => n + s.unknownWinner, 0)}, method=${c.missingMethod}, action seq=${c.missingSeq}, fallbackUsed=${c.missingFallback}, thenMiss=${c.missingThenMiss}.`,
    "Seat denominators include draws and summary-only games. Action rates describe readable own records before display sampling, not an unbiased estimate for missing games.",
  ].join("\n")
}
