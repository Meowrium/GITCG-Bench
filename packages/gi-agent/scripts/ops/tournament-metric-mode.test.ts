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

import { existsSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { resolveTournamentConfig } from "./tournament-config.js"
import { buildEvidenceGroups } from "./tournament-evidence.js"
import { resolvedSnapshotOf } from "./model-tournament.js"

const PKG = resolve(fileURLToPath(new URL("../../", import.meta.url)))
const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const tempDirs: string[] = []
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function rawConfigBase(overrides: Record<string, unknown> = {}) {
  return {
    models: [
      {
        name: "model-a",
        baseUrl: "https://example.invalid/v1",
        model: "model-a",
        apiKeyEnv: "TEST_MODEL_A_KEY",
      },
    ],
    environments: [{ label: "v4.0", gameVersion: CURRENT_VERSION, decks: [DECK0, DECK1] }],
    gamesPerCell: 2,
    rounds: 1,
    evidenceScope: "own-generations",
    seedBase: 20261201,
    outRoot: "output/test-metric-mode",
    gameArchive: { stateLogSample: 1 },
    schedule: { selfCross: true },
    ...overrides,
  }
}

describe("Step 5: tournament metricMode (outcome | fixed | autonomous)", () => {
  it("resolveTournamentConfig + resolvedSnapshotOf keep omitted/outcome byte-identical and validate fixed/autonomous", () => {
    const baseResolved = resolveTournamentConfig(rawConfigBase())
    const outcomeResolved = resolveTournamentConfig(rawConfigBase({ metricMode: "outcome" }))
    expect(baseResolved.config.metricMode).toBeUndefined()
    expect(outcomeResolved.config.metricMode).toBeUndefined()

    const ts = "2026-12-01T00:00:00.000Z"
    expect(resolvedSnapshotOf(outcomeResolved, "cfg.json", ts)).toEqual(
      resolvedSnapshotOf(baseResolved, "cfg.json", ts),
    )
    expect("metricMode" in resolvedSnapshotOf(outcomeResolved, "cfg.json", ts)).toBe(false)

    const fixedResolved = resolveTournamentConfig(rawConfigBase({ metricMode: "fixed" }))
    expect(fixedResolved.config.metricMode).toBe("fixed")
    expect(resolvedSnapshotOf(fixedResolved, "cfg.json", ts).metricMode).toBe("fixed")

    const autoResolved = resolveTournamentConfig(rawConfigBase({ metricMode: "autonomous" }))
    expect(autoResolved.config.metricMode).toBe("autonomous")
    expect(resolvedSnapshotOf(autoResolved, "cfg.json", ts).metricMode).toBe("autonomous")

    expect(() => resolveTournamentConfig(rawConfigBase({ metricMode: "bogus" }))).toThrow(/metricMode/)
    expect(() =>
      resolveTournamentConfig(rawConfigBase({ metricMode: "fixed", gameArchive: { stateLogSample: 0.5 } })),
    ).toThrow(/stateLogSample === 1/)
    expect(() =>
      resolveTournamentConfig(rawConfigBase({ metricMode: "autonomous", replaySearch: true, seedPoolsFile: "pools.json" })),
    ).toThrow(/replaySearch=true/)

    const compOffResolved = resolveTournamentConfig(rawConfigBase({ reflectCompressionPrompt: "off" }))
    expect(compOffResolved.config.reflectCompressionPrompt).toBe("off")
    expect(resolvedSnapshotOf(compOffResolved, "cfg.json", ts).reflectCompressionPrompt).toBe("off")
    expect("reflectCompressionPrompt" in resolvedSnapshotOf(baseResolved, "cfg.json", ts)).toBe(false)
    expect(() => resolveTournamentConfig(rawConfigBase({ reflectCompressionPrompt: "invalid" }))).toThrow(/reflectCompressionPrompt/)
  })

  it("buildEvidenceGroups forwards plan_boundary_snapshots(.side1).json to evidence game dirs without failing when absent", async () => {
    const outRoot = await makeTempDir("tourn-ev-boundary-")
    const planA: GamePlanV1 = {
      version: "GamePlanV1",
      planId: "aa0000000001",
      parentPlanId: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      author: "manual",
      context: { gameVersion: CURRENT_VERSION, deckCode: DECK0, opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "test" }],
      fallback: { policy: "conservative" },
    }
    planA.planId = computePlanId(planA)
    const planB: GamePlanV1 = {
      ...structuredClone(planA),
      context: { gameVersion: CURRENT_VERSION, deckCode: DECK1, opponent: { kind: "unknown_deck" } },
    }
    planB.planId = computePlanId(planB)

    const portDir = join(outRoot, "portfolios", "model-a", "v4.0", "0")
    await mkdir(join(portDir, "plans"), { recursive: true })
    await writeFile(join(portDir, "plans", "general.r0.json"), JSON.stringify(planA))
    const manifestPath = join(portDir, "portfolio.r0.json")
    await writeFile(manifestPath, JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r0.json", singles: [] }))

    // Forward batch (plan at side 0)
    const fwdBatch = join(outRoot, "battles", "model-a@r0__vs__model-a@r0", "v4.0", "0-vs-1")
    await mkdir(join(fwdBatch, "game-0001"), { recursive: true })
    await writeFile(join(fwdBatch, "plan.side0.json"), JSON.stringify(planA))
    await writeFile(join(fwdBatch, "plan.side1.json"), JSON.stringify(planB))
    await writeFile(
      join(fwdBatch, "summary.json"),
      JSON.stringify({
        gameVersion: CURRENT_VERSION,
        planId: planA.planId,
        games: 1,
        wins: 1,
        losses: 0,
        draws: 0,
        winRate: 1,
        avgCoverage: 1,
        avgRounds: 4,
        fallbackRate: 0,
        perRuleHits: {},
        perRuleThenMiss: {},
        perGame: [{ gameDir: "game-0001", seed: 101, planSide: 0, winner: 0, rounds: 4 }],
      }),
    )
    await writeFile(join(fwdBatch, "game-0001", "plan_trace.json"), JSON.stringify({ side: 0, entries: [], deckCodes: [DECK0, DECK1] }))
    await writeFile(join(fwdBatch, "game-0001", "plan_boundary_snapshots.json"), JSON.stringify({ marker: "fwd-boundary" }))

    // Reverse batch (opponent ran 1-vs-0 so planA is at side 1!)
    const revBatch = join(outRoot, "battles", "model-a@r0__vs__model-a@r0", "v4.0", "1-vs-0")
    await mkdir(join(revBatch, "game-0001"), { recursive: true })
    await writeFile(join(revBatch, "plan.side0.json"), JSON.stringify(planB))
    await writeFile(join(revBatch, "plan.side1.json"), JSON.stringify(planA))
    await writeFile(
      join(revBatch, "summary.side1.json"),
      JSON.stringify({
        gameVersion: CURRENT_VERSION,
        planId: planA.planId,
        games: 1,
        wins: 0,
        losses: 1,
        draws: 0,
        winRate: 0,
        avgCoverage: 1,
        avgRounds: 5,
        fallbackRate: 0,
        perRuleHits: {},
        perRuleThenMiss: {},
        perGame: [{ gameDir: "game-0001", seed: 202, planSide: 1, winner: 0, rounds: 5 }],
      }),
    )
    await writeFile(join(revBatch, "game-0001", "plan_trace.side1.json"), JSON.stringify({ side: 1, entries: [], deckCodes: [DECK1, DECK0] }))
    await writeFile(join(revBatch, "game-0001", "plan_boundary_snapshots.side1.json"), JSON.stringify({ marker: "rev-boundary" }))

    const built = await buildEvidenceGroups({
      outRoot,
      envLabel: "v4.0",
      gameVersion: CURRENT_VERSION,
      deckCodes: [DECK0, DECK1],
      model: "model-a",
      holdIndex: 0,
      round: 1,
      manifestPath,
    })
    expect(built.groups.length).toBe(1)
    const evDir = built.groups[0]!.dir
    const b1 = JSON.parse(await readFile(join(evDir, "game-101", "plan_boundary_snapshots.json"), "utf-8")) as { marker: string }
    const b2 = JSON.parse(await readFile(join(evDir, "game-202", "plan_boundary_snapshots.json"), "utf-8")) as { marker: string }
    expect(b1.marker).toBe("fwd-boundary")
    expect(b2.marker).toBe("rev-boundary")
  })

  it("model-tournament wires captureBoundarySnapshots, prepareUnitMetricReport, and --metric-report strictly behind metricMode", () => {
    const src = readFileSync(join(PKG, "scripts/ops/model-tournament.ts"), "utf-8")
    expect(src).toContain('ctx.config.metricMode === "fixed" || ctx.config.metricMode === "autonomous"')
    expect(src).toContain("captureBoundarySnapshots: true")
    expect(src).toContain('spawnPnpmAsync(["run", "plan:metric-propose", "--"')
    expect(src).toContain('spawnPnpmAsync(["run", "plan:metric-report", "--"')
    expect(src).toContain('"--seed-use", "evidence"')
    expect(src).toContain('metricReportPath !== undefined ? ["--metric-report", metricReportPath] : []')
    expect(src).toContain('"--compression-prompt", config.reflectCompressionPrompt ?? "off"')
  })
})
