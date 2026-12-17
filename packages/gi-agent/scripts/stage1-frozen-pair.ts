// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import "@gi-tcg/core/builder"
import { deriveGameSeeds, deserializeGameStateLog, exposeState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import assert from "node:assert/strict"
import { lstat, readFile, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import type { PlanBatchConfig } from "../src/runtime/plan-oneshot/batch-runner.js"
import { loadPortfolioWithValidation, routeSingle, type ResolvedPortfolio } from "../src/runtime/plan-oneshot/portfolio.js"
import type { PlanTraceFile } from "../src/runtime/plan-oneshot/trace.js"
import { FROZEN_COMBO, FROZEN_GAME_VERSION, FROZEN_OWN_DECK_CODE, REFERENCE_OPPONENTS, loadFrozenCombo, verifyFrozenBytes, loadPlanBatchRunner } from "./ops/v4-turn-solver-pairing.js"

export { FROZEN_COMBO, FROZEN_GAME_VERSION, FROZEN_OWN_DECK_CODE, REFERENCE_OPPONENTS }
export const STAGE1_PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const STAGE1_FROZEN_PORTFOLIO = resolve(STAGE1_PACKAGE_ROOT, FROZEN_COMBO.dir, FROZEN_COMBO.portfolio.path)
export const STAGE1_OPPONENTS = ["train", "pub-a", "pub-b", "mirror"] as const
export type Stage1Opponent = typeof STAGE1_OPPONENTS[number]
export const STAGE1_INVENTORY_ROOT = resolve(STAGE1_PACKAGE_ROOT, "output/stage1-frozen-inventory-01")
export const STAGE1_INVENTORY_SEEDS = Object.freeze(Array.from({ length: 8 }, (_, i) => 1_800_000_001 + i))
export const STAGE1_RATING_SEED_BASE = 1_810_000_001
export const STAGE1_RATING_SEEDS = Object.freeze(Array.from({ length: 16 }, (_, i) => STAGE1_RATING_SEED_BASE + i))
export const STAGE1_MOCK_SEEDS = [1_820_000_001, 1_820_000_002] as const
const allowedSeeds = new Set([...STAGE1_INVENTORY_SEEDS, ...STAGE1_RATING_SEEDS, ...STAGE1_MOCK_SEEDS])

const freshRootName = /^stage1-frozen-(?:inventory-01|paid-01|mock-[\w-]+)$/
/** Check lexically AND via existing ancestors, so a junction cannot redirect a new leaf into old outputs. */
export async function assertFreshStage1Destination(runDir: string, seed: number) {
  const output = resolve(STAGE1_PACKAGE_ROOT, "output")
  const parts = relative(output, resolve(runDir)).split(sep)
  assert.ok(parts.length >= 2 && freshRootName.test(parts[0]!) && !parts.includes("..") && !isAbsolute(parts[0]!), "unapproved stage1 output root")
  const expected = STAGE1_INVENTORY_SEEDS.includes(seed) ? "inventory-01" : STAGE1_RATING_SEEDS.includes(seed) ? "paid-01" : "mock-"
  assert.ok(parts[0]!.startsWith(`stage1-frozen-${expected}`), "raw seed not assigned to this output root")
  const canonicalOutput = resolve(await realpath(STAGE1_PACKAGE_ROOT), "output")
  let p = resolve(runDir)
  while (p !== dirname(p)) {
    try {
      await lstat(p)
      assert.notEqual(p, resolve(runDir), "run directory already exists")
      assert.equal(relative(resolve(canonicalOutput, relative(output,p)),await realpath(p)), "", `not a canonical output ancestor: ${basename(p)}`)
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err }
    if (p === output) break
    p = dirname(p)
  }
}

export async function verifyStage1Freeze() {
  const bytes = await verifyFrozenBytes(STAGE1_PACKAGE_ROOT)
  assert.deepEqual([...bytes.errors, ...bytes.warnings], [], "frozen byte/deck verification failed: " + [...bytes.errors, ...bytes.warnings].join("; "))
  const { portfolio, errors } = await loadFrozenCombo(STAGE1_PACKAGE_ROOT)
  assert.deepEqual(errors, [])
  assert.equal(portfolio.portfolioId, FROZEN_COMBO.portfolioId)
  return { portfolio, bytes }
}

interface ExpectedSide { side: 0 | 1; seed: number; deckCodes: string[]; generalId: string; portfolioId?: string; routing?: string; executedPlanId?: string; executedLayer?: string }
function routeOf(portfolio: ResolvedPortfolio, deckCode: string) {
  const single = routeSingle(portfolio, deckCode)
  return { generalId: portfolio.generalId, portfolioId: portfolio.portfolioId, routing: single ? `single:${single.label}` : "general-only", executedLayer: single ? "single" : "general", executedPlanId: single?.planId ?? portfolio.generalId }
}

/** Both sides are checked against independently supplied seat, seed and route expectations. */
export function verifyStage1Trace(trace: PlanTraceFile, expected: ExpectedSide) {
  assert.equal(trace.version, "PlanTraceV1")
  assert.equal(trace.seed, expected.seed, "trace raw seed mismatch")
  assert.deepEqual(trace.derivedSeeds, deriveGameSeeds(expected.seed), "trace RNG derivation mismatch")
  assert.equal(trace.side, expected.side, "physical seat mismatch")
  assert.deepEqual(trace.deckCodes, expected.deckCodes, "physical deck order mismatch")
  assert.equal(trace.gameVersion, FROZEN_GAME_VERSION)
  assert.equal(trace.planId, expected.generalId)
  assert.equal(trace.portfolioId, expected.portfolioId, "portfolio mismatch")
  assert.equal(trace.routing, expected.routing, "portfolio routing mismatch")
  assert.equal(trace.executedLayer, expected.executedLayer, "executed layer mismatch")
  assert.equal(trace.executedPlanId, expected.executedPlanId, "executed plan mismatch")
  assert.ok(trace.entries?.length, "missing decisions")
}

export function verifyStage1Outcome(trace: PlanTraceFile, winner: Stage1Seat["winner"]) {
  assert.ok(winner === null || winner === 0 || winner === 1, "winner must be a physical seat or draw")
  const expected = winner === null ? "draw" : winner === trace.side ? "win" : "loss"
  assert.equal(trace.summary.result, expected, "unfinished/inconsistent terminal result")
  assert.ok(trace.entries.every(e => !e.tacticalSolver && !e.search && !e.spend), "unexpected solver or search attribution")
  assert.ok(trace.entries.every(e => e.fallbackPolicy !== "exception_default" && !e.notes?.some(n => /(?:^|:)exception:/i.test(n))), "IO exception in game")
}

/** The engine can turn an IO failure into a loss. Require a public terminal board compatible with this game's rules, not just a return code. */
export async function stage1TerminalView(gameDir: string, seat: 0 | 1, winner: 0 | 1 | null) {
  const raw = JSON.parse(await readFile(join(gameDir, "game_state_log.json"), "utf8"))
  const end = deserializeGameStateLog(getData(FROZEN_GAME_VERSION), raw).at(-1)?.state
  assert.ok(end && end.phase === "gameEnd" && end.winner === winner, "missing/inconsistent terminal board")
  const view = exposeState(seat, end)
  if (winner !== null) {
    const losingTeam = view.player[1-winner]?.character
    assert.ok(losingTeam?.length && losingTeam.every(c => c.defeated), "winner not supported by defeated team; possible forfeited/IO-error game")
  } else assert.ok(end.roundNumber >= end.config.maxRoundsCount || view.player.every(p => p.character.every(c => c.defeated)), "uncertified draw")
  return view
}

export interface Stage1PairInput { portfolioPath: string; opponent: Stage1Opponent; seed: number; outDir: string }
export interface Stage1Seat { seat: 0 | 1; seed: number; score: number; winner: 0 | 1 | null; rounds: number; runDir: string; gameDir: string; tracePath: string; opponentTracePath: string; routing: string; portfolioId: string; executedPlanId: string; opponentPlanId: string; opponentRouting: string | null; opponentPortfolioId: string | null }
export interface Stage1Pair { seed: number; opponent: Stage1Opponent; runDir: string; seats: Stage1Seat[] }

/** Writes exactly one NEW two-game batch. `runDir` is a reflect --runs input, NOT a game directory. */
export async function runStage1Pair(input: Stage1PairInput): Promise<Stage1Pair> {
  const { seed, opponent } = input
  assert.ok(allowedSeeds.has(seed), "only registered inventory/rating/mock raw seeds allowed")
  assert.ok(STAGE1_OPPONENTS.includes(opponent), "unknown opponent")
  const runDir = resolve(input.outDir)
  await assertFreshStage1Destination(runDir, seed)
  const { portfolio: champion } = await verifyStage1Freeze()
  const portfolio = resolve(input.portfolioPath) === STAGE1_FROZEN_PORTFOLIO ? champion : (await loadPortfolioWithValidation(resolve(input.portfolioPath))).portfolio
  assert.equal(portfolio.general.context.deckCode, FROZEN_OWN_DECK_CODE)
  assert.equal(portfolio.commonGameVersion, FROZEN_GAME_VERSION)
  const ref = REFERENCE_OPPONENTS.find(r => r.id === opponent)
  const oppDeckCode = ref?.deckCode ?? FROZEN_OWN_DECK_CODE
  const oppPlan: PlanBatchConfig["plan"] = ref ? JSON.parse(await readFile(resolve(STAGE1_PACKAGE_ROOT, ref.planPath), "utf8")) : champion.general
  assert.equal(oppPlan.context.deckCode, oppDeckCode)
  const own = routeOf(portfolio, oppDeckCode)
  const other = ref ? { generalId: ref.planId } : routeOf(champion, FROZEN_OWN_DECK_CODE)
  const config: PlanBatchConfig = {
    plan: portfolio.general, portfolio,
    opponent: { type: "plan", plan: oppPlan, ...(!ref ? { portfolio: champion } : {}) },
    opponentDeckCode: oppDeckCode, gameVersion: FROZEN_GAME_VERSION,
    evolutionV3: true, opponentEvolutionV3: !ref, traceSignatures: "full", captureBoundarySnapshots: true,
    games: 2, seedBase: seed, seeds: [seed], seatPairs: true, alternateFirstPlayer: true, concurrency: 1, outDir: runDir,
  }
  // evolutionV3 makes runPlanBatch reserve runDir exclusively BEFORE writing any artifact.
  const summary = await (await loadPlanBatchRunner())(config)
  assert.deepEqual(summary.seeds, [seed])
  assert.equal(summary.games, 2)
  assert.equal(summary.seatPairs, true)
  assert.equal(summary.gameVersion, FROZEN_GAME_VERSION)
  assert.deepEqual(summary.perGame.map(g => g.planSide).sort(), [0, 1])
  const seats: Stage1Seat[] = []
  for (const row of summary.perGame) {
    const seat = row.planSide
    assert.equal(row.seed, seed)
    assert.deepEqual(row.derivedSeeds, deriveGameSeeds(seed))
    assert.ok(row.winner === 0 || row.winner === 1 || row.winner === null, "unrecognized winner")
    const gameDir = join(runDir, row.gameDir)
    const tracePath = join(gameDir, "plan_trace.json"), opponentTracePath = join(gameDir, "plan_trace.side1.json")
    const ownTrace: PlanTraceFile = JSON.parse(await readFile(tracePath, "utf8"))
    const oppTrace: PlanTraceFile = JSON.parse(await readFile(opponentTracePath, "utf8"))
    const deckCodes = seat === 0 ? [FROZEN_OWN_DECK_CODE, oppDeckCode] : [oppDeckCode, FROZEN_OWN_DECK_CODE]
    verifyStage1Trace(ownTrace, { ...own, seed, side: seat, deckCodes })
    verifyStage1Trace(oppTrace, { ...other, seed, side: seat === 0 ? 1 : 0, deckCodes })
    verifyStage1Outcome(ownTrace, row.winner)
    verifyStage1Outcome(oppTrace, row.winner)
    await stage1TerminalView(gameDir, seat, row.winner)
    seats.push({ seat, seed, score: row.winner === null ? 0.5 : Number(row.winner === seat), winner: row.winner, rounds: row.rounds,
      runDir, gameDir, tracePath, opponentTracePath, portfolioId: own.portfolioId, routing: own.routing, executedPlanId: own.executedPlanId,
      opponentPlanId: oppTrace.executedPlanId ?? oppTrace.planId, opponentRouting: oppTrace.routing ?? null, opponentPortfolioId: oppTrace.portfolioId ?? null })
  }
  return { seed, opponent, runDir, seats: seats.sort((a,b) => a.seat-b.seat) }
}
