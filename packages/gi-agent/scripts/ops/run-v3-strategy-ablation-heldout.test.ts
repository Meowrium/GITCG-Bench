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

import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { deriveGameSeeds } from "@gi-tcg/core"
import { afterEach, describe, expect, it } from "vitest"
import { V3_GAMES_SCHEMA, type V3PairedTerminalRow } from "../../src/runtime/plan-oneshot/evolution/v3-games.js"
import { v3BehaviorId } from "../../src/runtime/plan-oneshot/evolution/v3-cycle.js"
import { v3ConfigRunIdentityOf, type V3ConfigV1 } from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import { heldoutPoolClaimKeyOf } from "../../src/runtime/plan-oneshot/evolution/v3-postfreeze-games.js"
import { SEED_POOLS_SCHEMA, type SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { computePlanId, type PlanIdInput } from "../../src/runtime/plan-oneshot/validate.js"
import {
  HELDOUT_SPEC_SCHEMA,
  analyzeHeldoutGroup,
  parseHeldoutAblationArgs,
  preflightHeldoutAblation,
  type HeldoutAblationSpecV1,
} from "./run-v3-strategy-ablation-heldout.js"

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const OPP_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const OPP_B = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const OPP_WATER = "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA"
const GAME_VERSION = "v4.0.0"

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

function makeRow(input: {
  opponentId: string
  roster: "evolution" | "public"
  seed: number
  s0Win: 0 | 1 | "draw"
  s1Win: 0 | 1 | "draw"
}): V3PairedTerminalRow {
  const s0Winner = input.s0Win === "draw" ? null : input.s0Win === 1 ? 0 : 1
  const s1Winner = input.s1Win === "draw" ? null : input.s1Win === 1 ? 1 : 0
  const wins = (input.s0Win === 1 ? 1 : 0) + (input.s1Win === 1 ? 1 : 0)
  const draws = (input.s0Win === "draw" ? 1 : 0) + (input.s1Win === "draw" ? 1 : 0)
  return {
    schema: V3_GAMES_SCHEMA,
    contestId: `c-${input.opponentId}`,
    groupId: `g-${input.opponentId}`,
    roster: input.roster,
    opponentId: input.opponentId,
    poolId: "H",
    pool: "heldout",
    seed: input.seed,
    side0: { planSide: 0, winner: s0Winner, rounds: 4, gameDir: "g0", candidateWon: input.s0Win === 1 },
    side1: { planSide: 1, winner: s1Winner, rounds: 4, gameDir: "g1", candidateWon: input.s1Win === 1 },
    candidateWins: wins,
    candidateLosses: 2 - wins - draws,
    draws,
  }
}

function makePlanV2(priority = 50): Record<string, unknown> {
  const base = {
    version: "GamePlanV2",
    planId: "",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "fixture",
    context: { gameVersion: GAME_VERSION, deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["fixture"] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority,
        when: [{ field: "round", op: ">=", value: 1 }],
        then: { action_case: "declareEnd" },
        reason: "fixture rule",
      },
    ],
    intents: [
      {
        id: "setup",
        entry_priority: 100,
        entry_when: [],
        rules: [
          { priority: 5, when: [], then: { action_case: "useSkill" }, reason: "fixture intent" },
        ],
      },
    ],
    fallback: { policy: "conservative" },
  }
  return { ...base, planId: computePlanId(base as unknown as PlanIdInput) }
}

function makeSeedPools(): SeedPoolsV1 {
  const makePool = (id: string, role: "evidence" | "rating" | "heldout", round: number | null, rawSeeds: number[]) => ({
    id,
    role,
    round,
    rawSeeds,
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
    visibleArtifacts: role === "evidence" ? ["plan.md"] : [],
  })
  return {
    schema: SEED_POOLS_SCHEMA,
    deriveVersion: 1,
    frozenAt: "2026-12-16T00:00:00.000Z",
    pools: [
      makePool("E0", "evidence", 0, [101, 102]),
      makePool("V0", "rating", 0, [201, 202]),
      makePool("E1", "evidence", 1, [201, 202]),
      makePool("V1", "rating", 1, [301, 302]),
      makePool("H", "heldout", null, [401, 402, 403, 404]),
    ],
    rotation: [{ round: 1, evidencePoolId: "E1", ratingPoolId: "V0" }],
  }
}

async function setupIsolatedHeldoutFixture(options: { precreateClaim?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), "heldout-ablation-test-"))
  tempDirs.push(root)

  const bundleRoot = join(root, "bundle")
  const runDir = join(bundleRoot, "out", "A")
  const authorDir = join(runDir, "author")
  const refsDir = join(bundleRoot, "refs")
  const claimsDir = join(root, "claims")
  const outDir = join(root, "heldout-out")
  for (const d of [join(runDir, "inputs"), authorDir, refsDir, claimsDir]) {
    await mkdir(d, { recursive: true })
  }

  const seedPools = makeSeedPools()
  const seedPoolsText = JSON.stringify(seedPools, null, 2)
  const seedPoolsPath = join(bundleRoot, "seed-pools.json")
  await writeFile(seedPoolsPath, seedPoolsText, "utf-8")
  const poolSha256 = createHash("sha256").update(seedPoolsText, "utf-8").digest("hex")

  const refPlanA = makePlanV2(40)
  const refPlanB = makePlanV2(41)
  const refPlanW = makePlanV2(42)
  await writeFile(join(refsDir, "ref-a.r0.json"), JSON.stringify(refPlanA, null, 2), "utf-8")
  await writeFile(join(refsDir, "ref-b.r0.json"), JSON.stringify(refPlanB, null, 2), "utf-8")
  await writeFile(join(refsDir, "train-water.r0.json"), JSON.stringify(refPlanW, null, 2), "utf-8")

  const metricPath = join(bundleRoot, "metrics.json")
  await writeFile(metricPath, JSON.stringify({ metrics: [] }), "utf-8")

  const config: V3ConfigV1 = {
    schema: "plan-evolution-v3/1",
    runId: "fixture-run",
    arm: "v3-mental",
    gameVersion: GAME_VERSION,
    rounds: 1,
    deckCode: OWN_DECK,
    outDir: "out/A",
    seedPoolsPath: "seed-pools.json",
    publicOpponents: [
      { id: "pub-a", deckCode: OPP_A, planPath: "refs/ref-a.r0.json", planId: String(refPlanA.planId) },
      { id: "pub-b", deckCode: OPP_B, planPath: "refs/ref-b.r0.json", planId: String(refPlanB.planId) },
    ],
    evolutionOpponents: [
      {
        id: "train-group",
        opponents: [
          { id: "train-water", deckCode: OPP_WATER, planPath: "refs/train-water.r0.json", planId: String(refPlanW.planId) },
        ],
      },
    ],
    crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true },
    caps: { games: 100, calls: 20, tokens: 100000 },
    models: { author: { model: "deepseek-flash" } },
    metrics: { setPath: "metrics.json", metricIds: ["fixed_dealt_r1"] },
    strategyConfig: {
      profile: "v3_baseline",
      quickGamesPerOpponent: 2,
      clusterBySeed: true,
      recordGeneralControl: true,
    },
  }
  await writeFile(join(runDir, "inputs", "manifest.json"), JSON.stringify(config, null, 2), "utf-8")
  await writeFile(join(runDir, "inputs", "preflight.json"), JSON.stringify({ poolSha256 }, null, 2), "utf-8")

  const generalPlan = makePlanV2(50)
  const generalPath = join(authorDir, "general.json")
  await writeFile(generalPath, JSON.stringify(generalPlan, null, 2), "utf-8")
  const portfolioManifest = {
    version: "PlanPortfolioV1",
    generalPlan: "general.json",
    singles: [],
  }
  const portfolioPath = join(authorDir, "portfolio.r0.json")
  await writeFile(portfolioPath, JSON.stringify(portfolioManifest, null, 2), "utf-8")
  const behaviorId = v3BehaviorId(
    [{ route: "general", plan: generalPlan }],
    v3ConfigRunIdentityOf(config),
  )

  await writeFile(
    join(runDir, "training-summary.json"),
    JSON.stringify({
      checkpoints: [
        { round: 0, portfolio: portfolioPath, behaviorId },
        { round: 1, portfolio: portfolioPath, behaviorId },
      ],
      selected: { portfolio: portfolioPath, behaviorId },
    }, null, 2),
    "utf-8",
  )

  if (options.precreateClaim) {
    const key = heldoutPoolClaimKeyOf({ seedPools, heldoutPoolId: "H" })
    await writeFile(join(claimsDir, `${key}.json`), JSON.stringify({ key }), "utf-8")
  }

  const spec: HeldoutAblationSpecV1 = {
    schema: HELDOUT_SPEC_SCHEMA,
    groups: [
      {
        id: "fixture-rep",
        deck: "leilang",
        rep: "rep3",
        heldoutPoolId: "H",
        seedPoolsPath,
        arms: [
          { arm: "A", profile: "v3_baseline", runDir, bundleRoot },
        ],
      },
    ],
  }
  const specPath = join(root, "spec.json")
  await writeFile(specPath, JSON.stringify(spec, null, 2), "utf-8")
  return { specPath, outDir, claimsDir }
}

describe("parseHeldoutAblationArgs", () => {
  it("缺省为 dry-run 且 traceSignatures 默认为 lean，--execute 强制要求 --max-games", () => {
    const dry = parseHeldoutAblationArgs(["--spec", "s.json", "--out", "o"])
    expect(dry.execute).toBe(false)
    expect(dry.traceSignatures).toBe("lean")

    const exec = parseHeldoutAblationArgs([
      "--spec",
      "s.json",
      "--out",
      "o",
      "--execute",
      "--max-games",
      "4096",
      "--trace-signatures",
      "full",
      "--concurrency",
      "4",
    ])
    expect(exec.execute).toBe(true)
    expect(exec.maxGames).toBe(4096)
    expect(exec.traceSignatures).toBe("full")
    expect(exec.concurrency).toBe(4)

    expect(() => parseHeldoutAblationArgs(["--spec", "s.json", "--out", "o", "--execute"])).toThrow(/--max-games/)
    expect(() =>
      parseHeldoutAblationArgs(["--spec", "s.json", "--out", "o", "--dry-run", "--execute", "--max-games", "10"]),
    ).toThrow(/usage:/)
    expect(() =>
      parseHeldoutAblationArgs(["--spec", "s.json", "--out", "o", "--trace-signatures", "compact"]),
    ).toThrow(/--trace-signatures/)
  })
})

describe("analyzeHeldoutGroup", () => {
  it("正确聚合各切片胜率（含平局 0.5 记分）并计算 CRN 聚类 CI 与精确符号检验", () => {
    const seeds = [1, 2, 3, 4]
    const armARows: V3PairedTerminalRow[] = [
      ...seeds.map((seed, idx) =>
        makeRow({
          opponentId: "train-water",
          roster: "evolution",
          seed,
          s0Win: idx === 0 ? "draw" : 0,
          s1Win: 0,
        }),
      ),
      ...seeds.map((seed) => makeRow({ opponentId: "pub-a", roster: "public", seed, s0Win: 0, s1Win: 1 })),
    ]
    const armDRows: V3PairedTerminalRow[] = [
      ...seeds.map((seed) => makeRow({ opponentId: "train-water", roster: "evolution", seed, s0Win: 1, s1Win: 1 })),
      ...seeds.map((seed) => makeRow({ opponentId: "pub-a", roster: "public", seed, s0Win: 0, s1Win: 1 })),
    ]

    const result = analyzeHeldoutGroup({
      id: "g1",
      deck: "leilang",
      rep: "rep3",
      heldoutPoolId: "H",
      rawSeedsCount: 4,
      arms: [
        { arm: "A", profile: "v3_baseline", behaviorId: "aaaa1111", selectedPortfolio: "/p/A.json", pairedRows: armARows },
        { arm: "D", profile: "v3_independent_single", behaviorId: "dddd2222", selectedPortfolio: "/p/D.json", pairedRows: armDRows },
      ],
    })

    const sumA = result.armSummaries.find((a) => a.arm === "A")!
    const sumD = result.armSummaries.find((a) => a.arm === "D")!
    // Arm A on train-water: 1 draw (0.5) + 7 losses out of 8 games => 0.5 / 8 = 6.25%
    expect(sumA.slices["train-water"]!.winRatePct).toBeCloseTo(6.25, 6)
    // Arm A on pub-a: 4 wins / 8 games => 50%
    expect(sumA.slices["pub-a"]!.winRatePct).toBeCloseTo(50, 6)
    // Arm D all: 8/8 on water + 4/8 on pub-a = 12/16 = 75%
    expect(sumD.slices.all!.winRatePct).toBeCloseTo(75, 6)

    const dVsA = result.pairwise.find((c) => c.label === "D vs A")!
    expect(dVsA.slices["train-water"]!.n).toBe(8)
    // mean diff on train-water: (8 - 0.5) / 8 = 7.5 / 8 = +93.75pp
    expect(dVsA.slices["train-water"]!.meanDiffPp).toBeCloseTo(93.75, 6)
    expect(dVsA.slices["train-water"]!.revisedBetter).toBe(8)
    expect(dVsA.slices["train-water"]!.baseBetter).toBe(0)
    expect(dVsA.slices["pub-a"]!.meanDiffPp).toBeCloseTo(0, 6)
    expect(dVsA.slices.all!.meanDiffPp).toBeCloseTo(46.875, 6)
    expect(dVsA.slices.all!.ci95LowerPp!).toBeGreaterThan(0)
  })
})

describe("preflightHeldoutAblation fail-closed guards", () => {
  it("当存在已认领 H claim 文件或 totalPlannedGames 超过 --max-games 时拒绝通过", async () => {
    const f1 = await setupIsolatedHeldoutFixture({ precreateClaim: true })
    const resClaim = await preflightHeldoutAblation({
      specPath: f1.specPath,
      outDir: f1.outDir,
      execute: false,
      claimsDir: f1.claimsDir,
      maxGames: 100,
      traceSignatures: "lean",
    })
    expect(resClaim.ok).toBe(false)
    expect(resClaim.errors.some((e) => e.includes("已存在"))).toBe(true)

    const f2 = await setupIsolatedHeldoutFixture({ precreateClaim: false })
    // 3 opponents * 4 H seeds * 2 seats = 24 planned games
    const resOk = await preflightHeldoutAblation({
      specPath: f2.specPath,
      outDir: f2.outDir,
      execute: false,
      claimsDir: f2.claimsDir,
      maxGames: 24,
      traceSignatures: "lean",
    })
    expect(resOk.errors).toEqual([])
    expect(resOk.ok).toBe(true)
    expect(resOk.totalPlannedGames).toBe(24)

    const resOver = await preflightHeldoutAblation({
      specPath: f2.specPath,
      outDir: f2.outDir,
      execute: false,
      claimsDir: f2.claimsDir,
      maxGames: 23,
      traceSignatures: "lean",
    })
    expect(resOver.ok).toBe(false)
    expect(resOver.errors.some((e) => e.includes("超过 --max-games"))).toBe(true)
  })
})
