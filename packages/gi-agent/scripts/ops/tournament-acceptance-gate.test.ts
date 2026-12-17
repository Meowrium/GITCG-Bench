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

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import {
  carryForwardParentPortfolio,
  deriveAcceptanceGateSeeds,
  evaluateAcceptanceGate,
  judgeAcceptanceGate,
  publishStagedPortfolio,
  resolveAcceptanceGateConfig,
  scoreRateOf,
  validateAcceptanceGateConfig,
  type GateBatchRequest,
  type GateBatchSummary,
} from "./tournament-acceptance-gate.js"

const DECK_A = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const DECK_B = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "accept-gate-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

function samplePlan(tag: string, single: boolean): GamePlanV1 {
  const draft: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "",
    parentPlanId: null,
    author: "fixture",
    createdAt: "2026-12-02T00:00:00.000Z",
    context: {
      gameVersion: "v4.0.0",
      deckCode: DECK_A,
      opponent: single ? { kind: "known_deck", deckCode: DECK_B } : { kind: "unknown_deck" },
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 7,
      confidence: 0.4,
      keyThreats: [tag],
    },
    opening: {
      chooseActive: [],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: single ? 2 : 1,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "normal_attack" },
        reason: `attack (${tag})`,
      },
    ],
    fallback: { policy: "conservative" },
  }
  return { ...draft, planId: computePlanId(draft) }
}

async function writePortfolioDir(dir: string, round: number, tag: string): Promise<string> {
  await mkdir(join(dir, "plans"), { recursive: true })
  const general = samplePlan(`${tag}-gen-r${round}`, false)
  const single = samplePlan(`${tag}-s1-r${round}`, true)
  await writeFile(join(dir, `plans/general.r${round}.json`), `${JSON.stringify(general, null, 2)}\n`, "utf-8")
  await writeFile(join(dir, `plans/single.1.r${round}.json`), `${JSON.stringify(single, null, 2)}\n`, "utf-8")
  const manifest = {
    version: "PlanPortfolioV1",
    generalPlan: `plans/general.r${round}.json`,
    singles: [
      {
        opponentDeckCode: DECK_B,
        label: "1",
        planRef: `plans/single.1.r${round}.json`,
      },
    ],
    lineage: {
      generalId: general.planId,
      singles: { "1": single.planId },
    },
  }
  const manifestPath = join(dir, `portfolio.r${round}.json`)
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf-8")
  await writeFile(join(dir, "portfolio.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8")
  return manifestPath
}

describe("tournament-acceptance-gate config & seed validation", () => {
  it("validates valid configs and resolves defaults cleanly", () => {
    expect(validateAcceptanceGateConfig(undefined)).toBeUndefined()
    expect(validateAcceptanceGateConfig({ mode: "off", mirrorGames: 999 })).toEqual({ mode: "off" })
    const valid = validateAcceptanceGateConfig({
      mode: "on",
      mirrorGames: 16,
      crossGamesPerOpp: 8,
      minMirrorScoreRate: 0.35,
      minCrossDelta: -0.1,
      minCombinedScoreRate: 0.42,
      maxRetries: 1,
    })
    expect(valid?.mode).toBe("on")
    expect(resolveAcceptanceGateConfig({ mode: "on" })).toEqual({
      mode: "on",
      mirrorGames: 16,
      crossGamesPerOpp: 8,
      minMirrorScoreRate: 0.35,
      minCrossDelta: -0.1,
      minCombinedScoreRate: 0.42,
      maxRetries: 1,
    })
  })

  it("rejects invalid odd games, unknown keys, and out-of-range thresholds", () => {
    expect(() => validateAcceptanceGateConfig("on")).toThrow(/must be an object/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", badKey: 1 })).toThrow(/not supported/)
    expect(() => validateAcceptanceGateConfig({ mode: "bad" })).toThrow(/must be "off" or "on"/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", mirrorGames: 7 })).toThrow(/even integer >= 4/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", crossGamesPerOpp: 3 })).toThrow(/even integer >= 0/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", minMirrorScoreRate: 1.5 })).toThrow(/minMirrorScoreRate/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", minCrossDelta: -2 })).toThrow(/minCrossDelta/)
    expect(() => validateAcceptanceGateConfig({ mode: "on", maxRetries: 5 })).toThrow(/maxRetries/)
  })

  it("derives deterministic seeds disjoint from 20000000..29999999", () => {
    const a = deriveAcceptanceGateSeeds({ seedBase: 20261202, tag: "mirror|v4.0|d0|r1|a1", count: 8 })
    const b = deriveAcceptanceGateSeeds({ seedBase: 20261202, tag: "mirror|v4.0|d0|r1|a1", count: 8 })
    const c = deriveAcceptanceGateSeeds({ seedBase: 20261202, tag: "mirror|v4.0|d0|r1|a2", count: 8 })
    expect(a).toEqual(b)
    expect(a).toHaveLength(8)
    expect(a[0]).not.toBe(c[0])
    for (const s of [...a, ...c]) {
      expect(s).toBeGreaterThanOrEqual(30_000_000)
    }
    expect(scoreRateOf({ games: 16, wins: 7, draws: 2 })).toBeCloseTo(0.5)
  })
})

describe("judgeAcceptanceGate", () => {
  const thresholds = resolveAcceptanceGateConfig({ mode: "on" })

  it("accepts when mirror, cross delta, and combined scoreRate all clear thresholds", () => {
    const v = judgeAcceptanceGate({
      mirror: { games: 16, wins: 8, losses: 8, draws: 0, avgRounds: 7.4 },
      cross: [
        { oppDeckIndex: 1, candidate: { games: 8, wins: 4, losses: 4, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } },
        { oppDeckIndex: 2, candidate: { games: 8, wins: 5, losses: 3, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } },
      ],
      thresholds,
    })
    expect(v.accepted).toBe(true)
    expect(v.mirrorScoreRate).toBeCloseTo(0.5)
    expect(v.meanCrossDelta).toBeCloseTo(0.0625)
    expect(v.combinedScoreRate).toBeCloseTo(0.53125)
    expect(v.rejectReasons).toEqual([])
  })

  it("rejects on mirror collapse", () => {
    const v = judgeAcceptanceGate({
      mirror: { games: 16, wins: 4, losses: 12, draws: 0 },
      thresholds,
    })
    expect(v.accepted).toBe(false)
    expect(v.mirrorPass).toBe(false)
    expect(v.rejectReasons[0]).toContain("mirror scoreRate 25.0%")
    expect(v.feedbackText).toContain("REJECTED")
  })

  it("rejects on cross-deck collapse even when mirror is OK", () => {
    const v = judgeAcceptanceGate({
      mirror: { games: 16, wins: 8, losses: 8, draws: 0 },
      cross: [
        { oppDeckIndex: 1, candidate: { games: 8, wins: 2, losses: 6, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } },
        { oppDeckIndex: 2, candidate: { games: 8, wins: 3, losses: 5, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } },
      ],
      thresholds,
    })
    expect(v.accepted).toBe(false)
    expect(v.mirrorPass).toBe(true)
    expect(v.crossPass).toBe(false)
    expect(v.meanCrossDelta).toBeCloseTo(-0.1875)
    expect(v.feedbackText).toContain("opp d1")
    expect(v.feedbackText).toContain("opp d2")
  })

  it("rejects when combined scoreRate drops below threshold despite narrow individual passes", () => {
    const v = judgeAcceptanceGate({
      mirror: { games: 16, wins: 6, losses: 10, draws: 0 }, // 0.375 >= 0.35
      cross: [
        { oppDeckIndex: 1, candidate: { games: 8, wins: 3, losses: 5, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } }, // -0.125
        { oppDeckIndex: 2, candidate: { games: 8, wins: 4, losses: 4, draws: 0 }, parent: { games: 8, wins: 4, losses: 4, draws: 0 } }, // 0 -> mean -0.0625 >= -0.10
      ],
      thresholds, // combined = 0.5*0.375 + 0.5*0.4375 = 0.40625 < 0.42
    })
    expect(v.accepted).toBe(false)
    expect(v.mirrorPass).toBe(true)
    expect(v.crossPass).toBe(true)
    expect(v.combinedPass).toBe(false)
    expect(v.combinedScoreRate).toBeCloseTo(0.40625)
  })
})

describe("evaluateAcceptanceGate orchestration & parent caching", () => {
  it("fails early on mirror collapse without dispatching cross batches", async () => {
    const gateDir = await makeTempDir()
    const calls: GateBatchRequest[] = []
    const verdict = await evaluateAcceptanceGate(
      {
        candidatePortfolio: "/cand.json",
        parentPortfolio: "/parent.json",
        ownDeckCode: DECK_A,
        deckIndex: 0,
        round: 1,
        attempt: 1,
        envLabel: "v4.0",
        gameVersion: "v4.0.0",
        seedBase: 20261202,
        giRoot: "/gi",
        gateDir,
        config: resolveAcceptanceGateConfig({ mode: "on" }),
        opponents: [
          { deckIndex: 1, deckCode: DECK_B, portfolioPath: "/opp1.json" },
          { deckIndex: 2, deckCode: DECK_B, portfolioPath: "/opp2.json" },
        ],
      },
      {
        runBatch: async (req): Promise<GateBatchSummary> => {
          calls.push(req)
          return { games: req.games, wins: 2, losses: req.games - 2, draws: 0 }
        },
      },
    )
    expect(verdict.accepted).toBe(false)
    expect(calls).toHaveLength(1)
  })

  it("caches parent cross batches across retries and includes full stats in feedback", async () => {
    const gateDir = await makeTempDir()
    const calls: string[] = []
    const runner = async (req: GateBatchRequest): Promise<GateBatchSummary> => {
      calls.push(req.outDir)
      if (req.outDir.endsWith("mirror")) {
        return { games: req.games, wins: 8, losses: 8, draws: 0, avgRounds: 7.5 }
      }
      if (req.outDir.includes("parent-cross")) {
        return { games: req.games, wins: 5, losses: 3, draws: 0 }
      }
      return { games: req.games, wins: 2, losses: 6, draws: 0 }
    }

    const baseInput = {
      candidatePortfolio: "/cand.json",
      parentPortfolio: "/parent.json",
      ownDeckCode: DECK_A,
      deckIndex: 0,
      round: 2,
      envLabel: "v4.0",
      gameVersion: "v4.0.0",
      seedBase: 20261202,
      giRoot: "/gi",
      gateDir,
      config: resolveAcceptanceGateConfig({ mode: "on" }),
      opponents: [
        { deckIndex: 1, deckCode: DECK_B, portfolioPath: "/opp1.json" },
        { deckIndex: 2, deckCode: DECK_B, portfolioPath: "/opp2.json" },
      ],
    }

    const v1 = await evaluateAcceptanceGate({ ...baseInput, attempt: 1 }, { runBatch: runner })
    expect(v1.accepted).toBe(false)
    expect(calls).toHaveLength(5) // 1 mirror + 2 parent + 2 candidate
    expect(v1.feedbackText).toContain("Mirror (candidate vs parent, 16g): 50.0%")
    expect(v1.feedbackText).toContain("opp d1: candidate 25.0%")

    calls.length = 0
    const v2 = await evaluateAcceptanceGate({ ...baseInput, attempt: 2 }, { runBatch: runner })
    expect(v2.accepted).toBe(false)
    expect(calls).toHaveLength(3) // 1 mirror + 0 parent (cached!) + 2 candidate
  })
})

describe("publishStagedPortfolio & carryForwardParentPortfolio", () => {
  it("publishes staged plans, manifests, and reflect sidecars into portfolioDir", async () => {
    const root = await makeTempDir()
    const stageDir = join(root, "stage")
    const portfolioDir = join(root, "live")
    await writePortfolioDir(stageDir, 2, "cand")
    await writeFile(join(stageDir, "reflect.harness.json"), JSON.stringify({ terminatedBy: "final" }), "utf-8")
    await writeFile(join(stageDir, "reflect.reflection.json"), JSON.stringify({ predictionPostmortem: "ok" }), "utf-8")

    await publishStagedPortfolio({ stageDir, portfolioDir, round: 2 })

    const loaded = await loadPortfolioWithValidation(join(portfolioDir, "portfolio.r2.json"))
    expect(loaded.portfolio.general.predictions.keyThreats).toEqual(["cand-gen-r2"])
    expect(loaded.portfolio.singles[0]!.plan.predictions.keyThreats).toEqual(["cand-s1-r2"])
    const current = await readFile(join(portfolioDir, "portfolio.json"), "utf-8")
    const versioned = await readFile(join(portfolioDir, "portfolio.r2.json"), "utf-8")
    expect(JSON.parse(current)).toEqual(JSON.parse(versioned))
    expect(JSON.parse(await readFile(join(portfolioDir, "reflect.harness.json"), "utf-8"))).toEqual({ terminatedBy: "final" })
  })

  it("carries parent plans forward cleanly to target round with sidecars", async () => {
    const root = await makeTempDir()
    const portfolioDir = join(root, "live")
    const stageDir = join(root, "rejected-stage")
    const parentManifest = await writePortfolioDir(portfolioDir, 1, "parent")
    await mkdir(stageDir, { recursive: true })
    await writeFile(join(stageDir, "reflect.reflection.json"), JSON.stringify({ predictionPostmortem: "rejected" }), "utf-8")

    await carryForwardParentPortfolio({
      portfolioDir,
      parentManifestPath: parentManifest,
      round: 2,
      latestStageDir: stageDir,
    })

    const loaded = await loadPortfolioWithValidation(join(portfolioDir, "portfolio.r2.json"))
    expect(loaded.portfolio.general.predictions.keyThreats).toEqual(["parent-gen-r1"])
    expect(loaded.portfolio.singles[0]!.plan.predictions.keyThreats).toEqual(["parent-s1-r1"])
    expect(JSON.parse(await readFile(join(portfolioDir, "portfolio.json"), "utf-8")).generalPlan).toBe("plans/general.r2.json")
    expect(JSON.parse(await readFile(join(portfolioDir, "reflect.reflection.json"), "utf-8"))).toEqual({
      predictionPostmortem: "rejected",
    })
  })
})
