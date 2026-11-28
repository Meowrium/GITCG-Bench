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

import { execFile } from "node:child_process"
import { join } from "node:path"
import { promisify } from "node:util"
import { deriveGameSeeds } from "@gi-tcg/core"
import { routeSingle, type ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import { stableStringify } from "../../src/runtime/plan-oneshot/validate.js"
import { seatAwarePairsOf, type GateSideGame } from "../../src/runtime/plan-oneshot/plan-gate.js"
import { isRecord, natural, requireThat } from "./tournament-champion-config.js"
import { json } from "./tournament-champion-store.js"

export interface ChampionBatch {
  portfolio: string; opponent: {type: "plan"; portfolio: string}; gameVersion: "v4.0.0"
  seedBase: number; games: number; seeds: number[]; alternateFirstPlayer: true; seatPairs: true; concurrency: 1; outDir: string
  /** Existing sandbox strict-IO capture: an IO exception must fail the batch, never count as a forfeit. */
  captureActionRpcStates: true
}
export interface ChampionBatchRequest {
  batch: ChampionBatch; configPath: string; giRoot: string; timeoutMs: number
  stage: "Q" | "C"; role: "parent" | "candidate"; portfolioId: string; opponentId: string
}
export type ChampionBatchRunner = (request: ChampionBatchRequest) => Promise<void>

/** Run the actual plan:batch script with gnx's preload/conditions, without an intervening shell/gnx child
 * that could continue playing after its wrapper was killed. No retries; nonzero exit, signal or timeout rejects. */
export const runChampionBatch: ChampionBatchRunner = async ({configPath,giRoot,timeoutMs}) => {
  await promisify(execFile)(process.execPath, ["--disable-warning=DEP0205",
    ...(process.env.NODE_ENV ? [`--conditions=${process.env.NODE_ENV}`] : []),
    "--import", import.meta.resolve("@gi-tcg/config/preload"), "src/runtime/plan-oneshot/cli/run-plan-batch.ts", configPath],
  {cwd:giRoot, timeout:timeoutMs, killSignal:"SIGKILL", windowsHide:true})
}

export type Wins = [number, number]
export interface BatchResult { rows: GateSideGame[]; wins: Wins }

/** Use plan-gate's seat-aware join, never its seed-only pairing. Draws earn zero wins here, not gate's half point. */
export function pairedGain(parent: BatchResult, candidate: BatchResult): Wins {
  const paired = seatAwarePairsOf(parent.rows, candidate.rows)
  requireThat(!paired.errors.length && paired.completeness.base.complete && paired.completeness.revised.complete,
    `incomplete paired results: ${paired.errors.join("; ")}`)
  const gain: Wins = [0, 0]
  for (const p of paired.pairs) gain[p.planSide] += Number(p.revisedScore === 1) - Number(p.baseScore === 1)
  return gain
}

export async function readBatchWins(batch: ChampionBatch, self: ResolvedPortfolio, opponent: ResolvedPortfolio): Promise<BatchResult> {
  const wins: Wins = [0, 0]
  const rows: GateSideGame[] = []
  const outcomes = new Map<string, {dir:string; winner:unknown}>()
  for (const who of [0,1] as const) {
    const p = who === 0 ? self : opponent
    const routed = routeSingle(p, (who === 0 ? opponent : self).general.context.deckCode)
    const snapshot = await json(join(batch.outDir, `portfolio.side${who}.json`))
    const general = await json(join(batch.outDir, `plan.side${who}.json`))
    requireThat(isRecord(snapshot) && snapshot.portfolioId === p.portfolioId
      && snapshot.routing === (routed ? `single:${routed.label}` : "general-only")
      && stableStringify(snapshot.resolved) === stableStringify({generalId:p.generalId,
        singles:Object.fromEntries(p.singles.map(s => [s.label,{opponentDeckCode:s.opponentDeckCode,planId:s.planId}]))})
      && stableStringify(general) === stableStringify(p.general), `wrong side${who} portfolio, deck, tree or routing`)
    const s = await json(join(batch.outDir, who === 0 ? "summary.json" : "summary.side1.json"))
    requireThat(isRecord(s) && s.planId === p.generalId && s.gameVersion === batch.gameVersion && s.games === batch.games
      && s.seatPairs === true && s.alternateFirstPlayer === true && stableStringify(s.seeds) === stableStringify(batch.seeds)
      && Array.isArray(s.perGame) && s.perGame.length === batch.games, `invalid side${who} batch header or sample size`)
    let won = 0, draws = 0
    const seen = new Set<string>(), dirs = new Set<string>()
    for (const row of s.perGame) {
      requireThat(isRecord(row) && typeof row.seed === "number" && batch.seeds.includes(row.seed)
        && (row.planSide === 0 || row.planSide === 1) && (row.winner === null || row.winner === 0 || row.winner === 1)
        && typeof row.gameDir === "string" && /^game-\d+$/.test(row.gameDir) && !dirs.has(row.gameDir), `invalid side${who} game row`)
      const derivation = deriveGameSeeds(row.seed)
      requireThat(row.deriveVersion === derivation.deriveVersion && s.deriveVersion === derivation.deriveVersion
        && stableStringify(row.derivedSeeds) === stableStringify(derivation), "wrong engine seed derivation")
      dirs.add(row.gameDir)
      const key = `${row.seed}:${who === 0 ? row.planSide : 1 - row.planSide}`
      requireThat(!seen.has(key), "duplicate seed/seat result")
      seen.add(key)
      requireThat(natural(row.rounds), "missing engine round count")
      if (who === 0) {
        outcomes.set(key, {dir:row.gameDir, winner:row.winner})
        rows.push({seed:row.seed, planSide:row.planSide, winner:row.winner, rounds:row.rounds, gameDir:row.gameDir})
      }
      else requireThat(outcomes.get(key)?.dir === row.gameDir && outcomes.get(key)?.winner === row.winner, "asymmetric opponent game result")
      if (row.winner === null) draws++
      else if (row.winner === row.planSide) { won++; if (who === 0) wins[row.planSide]++ }
    }
    requireThat(won === s.wins && draws === s.draws && s.losses === batch.games - won - draws, "aggregate contradicts row outcomes")
  }
  return {wins, rows}
}
