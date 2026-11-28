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

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  EVIDENCE_SAMPLE_INDICES,
  HELDOUT_SAMPLE_INDICES,
  estimateRouteDiskBudget,
} from "./route-strength-storage.js"
import {
  ROUTE_REPLICATES_EXPERIMENT,
  assertRouteOutputRoot,
  baselineBatchesOf,
  buildAllRouteBatches,
  buildRouteMatrix,
  evidenceBatchOf,
  heldoutBatchesOf,
  isTechnicalRouteFailure,
  mergeRouteCharges,
  normalizeRouteReflectArgv,
  plannedRouteGames,
  routeChainId,
  routeChargeTotals,
  routeDirectParentBlockReason,
  routeReflectArgv,
  routeReservationRefusal,
  runWithRouteParentGate,
  seedLadder,
  totalObservedTokenFields,
  validateRouteBatchSummary,
  validateRouteConfig,
  type RouteBatchSummary,
  type RouteCharge,
  type RouteStrengthConfig,
  type RouteUnit,
} from "./route-strength-replicates-lib.js"

const config = JSON.parse(readFileSync(join(__dirname, "route-strength-replicates.config.json"), "utf8")) as RouteStrengthConfig
const recoveryConfig = JSON.parse(readFileSync(join(__dirname, "route-strength-multigen-repair.config.json"), "utf8")) as RouteStrengthConfig
const units = buildRouteMatrix(config)

function unit(id: string): RouteUnit {
  const found = units.find((candidate) => candidate.unitId === id)
  if (!found) throw new Error(`missing test unit ${id}`)
  return found
}

function reservation(overrides: Partial<RouteCharge> = {}): RouteCharge {
  return {
    chargeId: "reflect:A.off.k1.r1:attempt-1",
    kind: "reflect",
    ref: "A.off.k1.r1:reflect",
    unitId: "A.off.k1.r1",
    attempt: 1,
    startedAt: "2026-10-28T00:00:00.000Z",
    sessions: 1,
    games: 0,
    responsesPlanned: 7,
    reserved: true,
    ...overrides,
  }
}

function summaryOf(planId: string, opponentId: string, seedBase = 950000, games = 100): { main: RouteBatchSummary; opponent: RouteBatchSummary } {
  const make = (id: string, opponentSide = false): RouteBatchSummary => {
    const perGame = seedLadder(seedBase, games).map((seed, index) => ({
      gameDir: `game-${String(index).padStart(4, "0")}`,
      seed,
      planSide: (opponentSide ? 1 - (index % 2) : index % 2) as 0 | 1,
      winner: (index % 3 === 0 ? null : index % 2) as 0 | 1 | null,
    }))
    const wins = perGame.filter((game) => game.winner !== null && game.winner === game.planSide).length
    const losses = perGame.filter((game) => game.winner !== null && game.winner !== game.planSide).length
    const draws = perGame.filter((game) => game.winner === null).length
    return { planId: id, gameVersion: "v4.8.0", games, seedBase, alternateFirstPlayer: true, wins, losses, draws, perGame }
  }
  return { main: make(planId), opponent: make(opponentId, true) }
}

describe("frozen independent-replicate matrix", () => {
  it("validates the exact config and recomputes 36 sessions / 11688 games / 150 batches", () => {
    expect(validateRouteConfig(config)).toEqual([])
    expect(units).toHaveLength(36)
    expect(new Set(units.map((row) => row.unitId)).size).toBe(36)
    expect(new Set(units.map((row) => row.chainId)).size).toBe(12)
    expect(plannedRouteGames(config)).toBe(11688)
    expect(buildAllRouteBatches(config)).toHaveLength(150)
    expect(config.budget.plannedResponses).toBe(252)
  })

  it("keeps every replicate chain independent and every r2/r3 parent in the same chain", () => {
    for (const row of units) {
      expect(row.chainId).toBe(routeChainId(row.deck, row.arm, row.replicate))
      expect(row.unitId).toBe(`${row.chainId}.r${row.generation}`)
      if (row.generation > 1) {
        const parent = unit(`${row.chainId}.r${row.generation - 1}`)
        expect(parent.chainId).toBe(row.chainId)
        expect(parent.arm).toBe(row.arm)
        expect(parent.replicate).toBe(row.replicate)
      }
    }
  })

  it("pairs evidence and reflect seeds only inside the intended off/on cell", () => {
    for (const deck of ["A", "B"] as const) for (const replicate of [1, 2, 3] as const) for (const generation of [1, 2, 3] as const) {
      const off = unit(`${deck}.off.k${replicate}.r${generation}`)
      const on = unit(`${deck}.on.k${replicate}.r${generation}`)
      expect(on.evidenceSeeds).toEqual(off.evidenceSeeds)
      expect(on.reflectSeed).toBe(off.reflectSeed)
      for (const otherReplicate of [1, 2, 3] as const) {
        if (otherReplicate === replicate) continue
        expect(unit(`${deck}.off.k${otherReplicate}.r${generation}`).reflectSeed).not.toBe(off.reflectSeed)
      }
    }
    expect(unit("A.off.k1.r1").reflectSeed).toBe(920101)
    expect(unit("B.on.k3.r3").reflectSeed).toBe(940203)
    expect(unit("A.off.k1.r3").evidenceSeeds).toEqual(seedLadder(903000, 8))
    expect(unit("B.off.k2.r2").evidenceSeeds).toEqual(seedLadder(912000, 8))
  })

  it("uses the same held-out CRN vectors for r0, both arms, all replicates and all generations", () => {
    const expected = heldoutBatchesOf(config, unit("A.off.k1.r1"))
    expect(expected.map((batch) => batch.seedBase)).toEqual([950000, 950100, 950200])
    for (const id of ["A.off.k1.r3", "A.on.k3.r2"]) {
      expect(heldoutBatchesOf(config, unit(id)).map((batch) => batch.seeds)).toEqual(expected.map((batch) => batch.seeds))
    }
    const baselines = baselineBatchesOf(config)
    expect(baselines).toHaveLength(6)
    expect(baselines.filter((batch) => batch.deck === "A").map((batch) => batch.seeds)).toEqual(expected.map((batch) => batch.seeds))
    expect(baselines.filter((batch) => batch.deck === "B").map((batch) => batch.seedBase)).toEqual([960000, 960100, 960200])
    for (const batch of expected) {
      expect(batch.games).toBe(100)
      expect(batch.seeds.filter((_, index) => index % 2 === 0)).toHaveLength(50)
      expect(batch.seeds.filter((_, index) => index % 2 === 1)).toHaveLength(50)
    }
  })

  it("freezes 984 result-independent trace selections with 4/4 held-out seat balance", () => {
    expect(config.trace.evidenceIndices).toEqual([0, 1])
    expect(config.trace.heldoutIndices).toEqual([0, 14, 28, 42, 57, 71, 85, 99])
    expect(config.trace.heldoutIndices.filter((index) => index % 2 === 0)).toHaveLength(4)
    expect(config.trace.heldoutIndices.filter((index) => index % 2 === 1)).toHaveLength(4)
    const total = units.length * config.trace.evidenceIndices.length
      + (units.length + config.decks.length) * config.opponents.length * config.trace.heldoutIndices.length
    expect(total).toBe(984)
  })

  it("matches the independent storage sampler and its 984-trace / 8GiB budget projection", () => {
    expect([...EVIDENCE_SAMPLE_INDICES]).toEqual(config.trace.evidenceIndices)
    expect([...HELDOUT_SAMPLE_INDICES]).toEqual(config.trace.heldoutIndices)
    const estimate = estimateRouteDiskBudget()
    expect(estimate.evidenceGames).toBe(288)
    expect(estimate.heldOutGames).toBe(11400)
    expect(estimate.evidenceGames + estimate.heldOutGames).toBe(11688)
    expect(estimate.retainedTraceGames).toBe(984)
    expect(estimate.estimatedBytes).toBe(2_409_627_648)
    expect(estimate.estimatedBytes).toBeLessThan(config.trace.optionalArchiveCapBytes)
    expect(estimate.withinHardLimit).toBe(true)
  })

  it("detects config drift instead of deriving expectations from the artifact", () => {
    const drift = structuredClone(config)
    drift.budget.gamesHardCap = 12001
    drift.opponents[0]!.planId = "different"
    expect(validateRouteConfig(drift).some((error) => error.includes("game budget"))).toBe(true)
    // The planId literal is checked by the driver's source preflight, not recomputed here.
    expect(config.opponents[0]!.planId).toBe("af4c6f14aaac")
  })
})

describe("A.on multi-generation recovery matrix", () => {
  it("reuses the accepted k1/r1 reflect but not its evidence or held-out games", () => {
    expect(validateRouteConfig(recoveryConfig)).toEqual([])
    const recoveredUnits = buildRouteMatrix(recoveryConfig)
    const batches = buildAllRouteBatches(recoveryConfig)
    expect(recoveredUnits).toHaveLength(9)
    expect(new Set(recoveredUnits.map((row) => row.chainId)).size).toBe(3)
    expect(batches).toHaveLength(35)
    expect(batches.filter((batch) => batch.kind === "evidence")).toHaveLength(8)
    expect(batches.filter((batch) => batch.kind === "heldout")).toHaveLength(27)
    expect(batches.some((batch) => batch.batchId === "A.on.k1.r1:evidence")).toBe(false)
    expect(batches.some((batch) => batch.kind === "baseline")).toBe(false)
    expect(plannedRouteGames(recoveryConfig)).toBe(2764)
    expect(recoveryConfig.budget).toMatchObject({ sessionsHardCap: 9, gamesHardCap: 3000, responsesHardCap: 63, plannedResponses: 62, retrySessions: 0, retryGames: 0 })
  })

  it("keeps the original evidence/reflect/held-out seed ladders and blocks later parents", () => {
    const recoveredUnits = buildRouteMatrix(recoveryConfig)
    const byId = new Map(recoveredUnits.map((row) => [row.unitId, row]))
    expect(byId.get("A.on.k1.r2")?.parentPlanId).toBeUndefined()
    expect(byId.get("A.on.k1.r2")?.reflectSeed).toBe(920102)
    expect(byId.get("A.on.k2.r1")?.reflectSeed).toBe(930101)
    expect(byId.get("A.on.k3.r3")?.reflectSeed).toBe(940103)
    expect(byId.get("A.on.k2.r1")?.evidenceSeeds).toEqual(seedLadder(901000, 8))
    expect(byId.get("A.on.k1.r2")?.evidenceSeeds).toEqual(seedLadder(902000, 8))
    expect(heldoutBatchesOf(recoveryConfig, byId.get("A.on.k3.r3")!).map((batch) => batch.seedBase)).toEqual([950000, 950100, 950200])
    const blocked = routeDirectParentBlockReason({
      unitId: "A.on.k1.r3", generation: 3, parentUnitId: "A.on.k1.r2",
      parentPlanFile: "output/new/generations/A.on.k1/r2.json", parentPlanId: null, expectedRootPlanId: "dd4e7337bba8",
    })
    expect(blocked).toContain("failure never advances")
  })

  it("counts the recovered six responses and leaves exactly eight sessions in the hard-cap budget", () => {
    const recovered = reservation({
      chargeId: "reflect:A.on.k1.r1:reflect:attempt-1", ref: "A.on.k1.r1:reflect", unitId: "A.on.k1.r1",
    })
    const entries = mergeRouteCharges([recovered, { ...recovered, settled: true, measured: true, responses: 6, exitCode: 0, technical: false }])
    expect(routeChargeTotals(entries)).toMatchObject({ sessionsUsed: 1, responsesUsed: 6, gamesUsed: 0 })
    expect(routeReservationRefusal(recoveryConfig, entries, { sessions: 8, games: 2764, responsesPlanned: 56 })).toBeNull()
    expect(routeReservationRefusal(recoveryConfig, entries, { sessions: 9 })).toContain("session hard cap")
    expect(routeReservationRefusal(recoveryConfig, entries, { responsesPlanned: 58 })).toContain("response hard cap")
  })
})

describe("paired reflect argv", () => {
  it("differs only by --route-audit after output/evidence path normalization", () => {
    const off = unit("A.off.k2.r2")
    const on = unit("A.on.k2.r2")
    const offPaths = { evidenceDir: "output/x/A.off.k2.r2/evidence", outFile: "output/x/A.off.k2.r2/revised.json", noteFile: "output/x/note.md" }
    const onPaths = { evidenceDir: "output/x/A.on.k2.r2/evidence", outFile: "output/x/A.on.k2.r2/revised.json", noteFile: "output/x/note.md" }
    const offArgs = routeReflectArgv(config, off, offPaths)
    const onArgs = routeReflectArgv(config, on, onPaths)
    expect(offArgs.filter((token) => ["--candidates", "--opening-probe"].includes(token))).toEqual([])
    expect(offArgs[offArgs.indexOf("--route-audit") + 1]).toBe("off")
    expect(onArgs[onArgs.indexOf("--route-audit") + 1]).toBe("on")
    const offNormalized = normalizeRouteReflectArgv(config, off, offPaths)
    const onNormalized = normalizeRouteReflectArgv(config, on, onPaths)
    expect(offNormalized.filter((token, index) => token !== onNormalized[index])).toEqual(["off"])
    expect(onNormalized.filter((token, index) => token !== offNormalized[index])).toEqual(["on"])
    expect(offArgs).toContain("--patch")
    expect(offArgs[offArgs.indexOf("--strength-gate") + 1]).toBe("off")
    expect(offArgs[offArgs.indexOf("--turns") + 1]).toBe("7")
    expect(offArgs[offArgs.indexOf("--seed") + 1]).toBe("930102")
  })

  it("never exposes held-out batches, external opponents, or their seeds to reflect argv", () => {
    for (const row of units) {
      const paths = {
        evidenceDir: `output/${ROUTE_REPLICATES_EXPERIMENT}/units/${row.unitId}/evidence/attempt-1`,
        outFile: `output/${ROUTE_REPLICATES_EXPERIMENT}/units/${row.unitId}/out/attempt-1/revised.json`,
        noteFile: `output/${ROUTE_REPLICATES_EXPERIMENT}/notes/route-neutral.md`,
      }
      const args = routeReflectArgv(config, row, paths)
      const runDir = args[args.indexOf("--run-dir") + 1]!
      expect(runDir).toBe(paths.evidenceDir)
      expect(runDir).not.toContain("heldout")
      expect(args).not.toContain("--candidates")
      expect(args).not.toContain("--opening-probe")
      for (const batch of heldoutBatchesOf(config, row)) {
        expect(args).not.toContain(String(batch.seedBase))
        expect(args).not.toContain(batch.opponentId)
        expect(args).not.toContain(config.opponents.find((opponent) => opponent.id === batch.opponentId)!.planFile)
      }
    }
  })
})

describe("crash-safe budget ledger", () => {
  it("counts reservations once, retains unsettled full reserves, and uses measured settlements", () => {
    const first = reservation()
    const second = reservation({ chargeId: "reflect:A.off.k1.r1:attempt-2", attempt: 2, startedAt: "2026-10-28T01:00:00.000Z" })
    const entries = mergeRouteCharges([
      first,
      { ...first, settled: true, measured: true, responses: 5, tokens: { prompt: 10, completion: 20, reasoning: 30, available: true } },
      second,
    ])
    expect(entries).toHaveLength(2)
    const totals = routeChargeTotals(entries)
    expect(totals.sessionsUsed).toBe(2)
    expect(totals.responsesUsed).toBe(12)
    expect(totals.unmeasuredSessions).toBe(1)
    expect(totalObservedTokenFields(totals)).toBe(60)
  })

  it("refuses a reservation before any of the three hard caps can be crossed", () => {
    const atCaps = mergeRouteCharges([
      reservation({ sessions: 45, games: 12000, responsesPlanned: 315 }),
    ])
    expect(routeReservationRefusal(config, atCaps, { sessions: 1 })).toContain("session hard cap")
    expect(routeReservationRefusal(config, atCaps, { games: 1 })).toContain("game hard cap")
    expect(routeReservationRefusal(config, atCaps, { responsesPlanned: 1 })).toContain("response hard cap")
    expect(routeReservationRefusal(config, [], { sessions: 1, games: 100, responsesPlanned: 7 })).toBeNull()
  })

  it("never treats batches as reflect sessions", () => {
    const batch = reservation({ kind: "evidence", ref: "A.off.k1.r1:evidence", sessions: 0, games: 8, responsesPlanned: 0 })
    const totals = routeChargeTotals(mergeRouteCharges([batch]))
    expect(totals.sessionsUsed).toBe(0)
    expect(totals.gamesUsed).toBe(8)
    expect(totals.unmeasuredSessions).toBe(0)
  })
})

describe("technical retry and batch completeness gates", () => {
  it("allows only infrastructure failures and never rescues turn-cap/quality artifacts", () => {
    expect(isTechnicalRouteFailure({ unsettled: true })).toBe(true)
    expect(isTechnicalRouteFailure({ timedOut: true })).toBe(true)
    expect(isTechnicalRouteFailure({ exitCode: 1, output: "HTTP 429 rate limit" })).toBe(true)
    expect(isTechnicalRouteFailure({ exitCode: 1, output: "502 Bad Gateway" })).toBe(true)
    expect(isTechnicalRouteFailure({ exitCode: 1, output: "turn_cap_draft salvage=true" })).toBe(false)
    expect(isTechnicalRouteFailure({ exitCode: 1, output: "validation failed", qualityFailure: true })).toBe(false)
    expect(isTechnicalRouteFailure({ exitCode: 1, output: "model produced invalid patch operations" })).toBe(false)
  })

  it("requires all 100 paired seeds, exact seats, both plan ids and consistent W/L/D", () => {
    const { main, opponent } = summaryOf("child", "external")
    expect(validateRouteBatchSummary(main, { planId: "child", opponentPlanId: "external", opponentSummary: opponent, seedBase: 950000, games: 100, gameVersion: "v4.8.0" })).toEqual([])
    const missing = structuredClone(main)
    missing.perGame.pop()
    missing.games = 99
    expect(validateRouteBatchSummary(missing, { planId: "child", opponentPlanId: "external", opponentSummary: opponent, seedBase: 950000, games: 100, gameVersion: "v4.8.0" }).join(" ")).toContain("games/perGame")
    const reseeded = structuredClone(main)
    reseeded.perGame[14]!.seed++
    expect(validateRouteBatchSummary(reseeded, { planId: "child", opponentPlanId: "external", opponentSummary: opponent, seedBase: 950000, games: 100, gameVersion: "v4.8.0" }).join(" ")).toContain("seed")
    const wrongOpponent = structuredClone(opponent)
    wrongOpponent.planId = "r0"
    expect(validateRouteBatchSummary(main, { planId: "child", opponentPlanId: "external", opponentSummary: wrongOpponent, seedBase: 950000, games: 100, gameVersion: "v4.8.0" }).join(" ")).toContain("opponent planId")
    const sameSeat = structuredClone(opponent)
    sameSeat.perGame[0]!.planSide = main.perGame[0]!.planSide
    expect(validateRouteBatchSummary(main, { planId: "child", opponentPlanId: "external", opponentSummary: sameSeat, seedBase: 950000, games: 100, gameVersion: "v4.8.0" }).join(" ")).toContain("complementary-seat")
  })

  it("validates the 8-game evidence ladder without deduplicating replicate sessions", () => {
    const rows = units.filter((row) => row.deck === "A" && row.generation === 1).map((row) => evidenceBatchOf(config, row))
    expect(rows).toHaveLength(6)
    expect(new Set(rows.map((row) => row.batchId)).size).toBe(6)
    expect(rows.every((row) => row.games === 8 && row.seedBase === 901000)).toBe(true)
    expect(rows.reduce((sum, row) => sum + row.games, 0)).toBe(48)
  })
})

describe("direct-parent evidence gate", () => {
  // Full-ledger review found these exact ten historical broken-parent shapes (A=7, B=3).
  // They are fixtures only: this test never reads or rewrites their real charges or strength data.
  const brokenUnitIds = [
    "A.off.k1.r3",
    "A.on.k1.r2", "A.on.k1.r3",
    "A.on.k2.r2", "A.on.k2.r3",
    "A.on.k3.r2", "A.on.k3.r3",
    "B.off.k1.r3",
    "B.on.k2.r2", "B.on.k2.r3",
  ] as const

  it("blocks all ten on/off broken chains before any runnable/reserve callback and preserves charges", async () => {
    expect(brokenUnitIds).toHaveLength(10)
    expect(brokenUnitIds.filter((id) => id.startsWith("A."))).toHaveLength(7)
    expect(brokenUnitIds.filter((id) => id.startsWith("B."))).toHaveLength(3)
    expect(brokenUnitIds.length * config.evidenceGames).toBe(80)
    for (const id of brokenUnitIds) {
      const row = unit(id)
      const parentUnitId = `${row.chainId}.r${row.generation - 1}`
      const reason = routeDirectParentBlockReason({
        unitId: row.unitId,
        generation: row.generation,
        parentUnitId,
        parentPlanFile: `output/x/generations/${row.chainId}/r${row.generation - 1}.json`,
        parentPlanId: null,
        expectedRootPlanId: config.decks.find((deck) => deck.id === row.deck)!.r0PlanId,
      })
      expect(reason).toContain("not published with a readable planFile")
      const charges = [reservation({ kind: "evidence", ref: `${id}:evidence`, sessions: 0, games: 8, responsesPlanned: 0 })]
      const before = JSON.stringify(charges)
      let runnableCalls = 0
      const outcome = await runWithRouteParentGate(reason, (blockedReason) => `blocked:${blockedReason}`, () => {
        runnableCalls++
        charges.push(reservation({ chargeId: "must-not-append", kind: "evidence", sessions: 0, games: 8, responsesPlanned: 0 }))
        return "ran"
      })
      expect(outcome).toBe(`blocked:${reason}`)
      expect(runnableCalls).toBe(0)
      expect(JSON.stringify(charges)).toBe(before)
    }
  })

  it("allows the same ten units only after their direct parent becomes readable, without rewriting old charges", async () => {
    for (const id of brokenUnitIds) {
      const row = unit(id)
      const reason = routeDirectParentBlockReason({
        unitId: row.unitId,
        generation: row.generation,
        parentUnitId: `${row.chainId}.r${row.generation - 1}`,
        parentPlanFile: `output/x/generations/${row.chainId}/r${row.generation - 1}.json`,
        parentPlanId: `recovered-parent-${row.chainId}-r${row.generation - 1}`,
        expectedRootPlanId: config.decks.find((deck) => deck.id === row.deck)!.r0PlanId,
      })
      expect(reason).toBeNull()
      const charges = [reservation({ kind: "evidence", ref: `${id}:evidence`, sessions: 0, games: 8, responsesPlanned: 0 })]
      const before = JSON.stringify(charges)
      await expect(runWithRouteParentGate(reason, () => "blocked", () => "ran")).resolves.toBe("ran")
      expect(JSON.stringify(charges)).toBe(before)
    }
  })

  it("keeps the runBatch defensive wrapper free of reserve/spawn/archive side effects", () => {
    const source = readFileSync(join(__dirname, "route-strength-replicates.ts"), "utf8")
    const start = source.indexOf("async function runBatch(batch: RouteBatch")
    const end = source.indexOf("async function runBatchAllowed(batch: RouteBatch")
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    const wrapper = source.slice(start, end)
    expect(wrapper).toContain("directParentBlockReason(unit)")
    expect(wrapper).toContain("runWithRouteParentGate")
    expect(wrapper).not.toContain("reserve(")
    expect(wrapper).not.toContain("spawnPnpmAsync(")
    expect(wrapper).not.toContain("ensureBatchStorage(")
    expect(wrapper).not.toContain("chargesFor(")
  })

  it("also rejects a missing or wrong frozen r0 before first-generation evidence", () => {
    const row = unit("A.off.k1.r1")
    const base = {
      unitId: row.unitId,
      generation: row.generation,
      parentUnitId: "A.r0",
      parentPlanFile: "output/x/r0/A.json",
      expectedRootPlanId: config.decks[0]!.r0PlanId,
    }
    expect(routeDirectParentBlockReason({ ...base, parentPlanId: null })).toContain("frozen r0")
    expect(routeDirectParentBlockReason({ ...base, parentPlanId: "wrong-root" })).toContain("wrong-root")
    expect(routeDirectParentBlockReason({ ...base, parentPlanId: config.decks[0]!.r0PlanId })).toBeNull()
  })
})

describe("new-output guard", () => {
  it("accepts only the new direct child and rejects previous/outside directories", () => {
    const gi = join("tmp", "gi-agent")
    expect(assertRouteOutputRoot(gi, `output/${ROUTE_REPLICATES_EXPERIMENT}`)).toContain(ROUTE_REPLICATES_EXPERIMENT)
    expect(() => assertRouteOutputRoot(gi, "output/route-strength-iterations-20261028")).toThrow(/refusing|exactly/)
    expect(() => assertRouteOutputRoot(gi, "../elsewhere")).toThrow(/refusing|exactly/)
  })
})
