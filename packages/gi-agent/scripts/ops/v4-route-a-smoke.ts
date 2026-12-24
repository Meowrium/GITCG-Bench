// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Run from packages/gi-agent with: pnpm exec gnx scripts/ops/v4-route-a-smoke.ts */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createWriteStream } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { finished } from "node:stream/promises"
import { deriveGameSeeds } from "@gi-tcg/core"
import { createFixedR1MechanicMetricSet } from "../../src/runtime/plan-oneshot/metric-presets.js"
import { assertSeedPoolsV1, type SeedPoolV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { cliFixtureEnvOf, populationRngSeedOf, V3_CLI_CAPS, V3_CLI_POPULATION } from "../../src/runtime/plan-oneshot/evolution/v3-population-cli-fixture.js"
import { mulberry32Of, pcAtOf, pickOperatorOf } from "../../src/runtime/plan-oneshot/evolution/v3-population-cycle.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { ROUTE_A_PLAN_FEATURES } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { SEED_POOLS_FROZEN_AT, smokeOpponentPlan, V3_SMOKE_DEFAULT_MODEL, V3_SMOKE_GAME_VERSION, V3_SMOKE_METRIC_IDS, V3_SMOKE_OUR_DECK, V3_SMOKE_PUBLIC_A_DECK, V3_SMOKE_PUBLIC_B_DECK, V3_SMOKE_TRAINING_DECK } from "./v3-smoke-inputs.js"
import { startArmMock } from "./v4-route-a-smoke-replies.js"

const pkg = resolve(import.meta.dirname, "../..")
const output = resolve(pkg, "../../output")
const rounds = 2
const population = { ...V3_CLI_POPULATION, npop: 2 }
export const arms = ["v3-me-mental", "v4-me-mental"] as const
export type Arm = (typeof arms)[number]
const json = (file: string, data: unknown) => writeFile(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" })

/** Every allocated block is an E or V block. The old shared fixture also allocates H; never call it here. */
export function developmentPools() {
  const pools: SeedPoolV1[] = []
  const rotation = []
  const add = (role: "evidence" | "rating", round: number, block: number) => {
    const rawSeeds = Array.from({ length: 16 }, (_, i) => 7_240_000 + block * 4096 + i)
    pools.push({ role, round, id: `${role === "evidence" ? "E" : "V"}${round}`, rawSeeds, derivedSeeds: rawSeeds.map(s => deriveGameSeeds(s)), visibleArtifacts: role === "evidence" ? ["evidence"] : [] })
  }
  for (let i = 0; i <= rounds; i++) {
    add("evidence", i, i)
    add("rating", i, i + 1)
    if (i > 0) rotation.push({ round: i, evidencePoolId: `E${i}`, ratingPoolId: `V${i - 1}` })
  }
  return assertSeedPoolsV1({ schema: "seed-pools/1", frozenAt: SEED_POOLS_FROZEN_AT, deriveVersion: deriveGameSeeds(1).deriveVersion, pools, rotation })
}

export function operatorDraws(key: string) {
  const rng = mulberry32Of(populationRngSeedOf(key))
  return [0, 1].map(i => pickOperatorOf(pcAtOf(population, i, 2), rng()))
}
const group = Array.from({ length: 100 }, (_, i) => `route-a-smoke-${i}`).find(s => operatorDraws(s).join() === "mutate,crossover")!
assert.ok(group)

async function freeze(root: string) {
  await mkdir(join(root, "refs"))
  const refs = await Promise.all(([ ["train", V3_SMOKE_TRAINING_DECK], ["pub-a", V3_SMOKE_PUBLIC_A_DECK], ["pub-b", V3_SMOKE_PUBLIC_B_DECK] ] as const).map(async ([id, deckCode]) => {
    const plan = smokeOpponentPlan(deckCode)
    const planPath = `refs/${id}.json`
    await json(join(root, planPath), plan)
    return { id, deckCode, planPath, planId: plan.planId }
  }))
  await json(join(root, "seeds.json"), developmentPools())
  await json(join(root, "metrics.json"), createFixedR1MechanicMetricSet({ layer: "general", planVersion: "GamePlanV2" }))
  await json(join(root, "comparison.json"), { schema: "v4-route-a-comparison/1", manifests: arms.map(arm => `${arm}.json`) })
  for (const arm of arms) await json(join(root, `${arm}.json`), {
    schema: "plan-evolution-v3/1", runId: `smoke-${arm}`, comparisonGroup: group, arm, rounds, population, authorTurns: 3, fastTurns: 3, rewriteTurns: 3,
    outDir: arm, deckCode: V3_SMOKE_OUR_DECK, gameVersion: V3_SMOKE_GAME_VERSION, seedPoolsPath: "seeds.json", publicOpponents: refs.slice(1), evolutionOpponents: [{ id: "train-group", opponents: [refs[0]] }],
    crn: { gamesPerOpponentPerRound: 4, seedsFromEvidencePool: true }, metrics: { setPath: "metrics.json", metricIds: V3_SMOKE_METRIC_IDS }, caps: V3_CLI_CAPS, models: { author: { model: V3_SMOKE_DEFAULT_MODEL } },
    ...(arm === "v4-me-mental" ? { runConfig: { schema: "v4-runtime-config/1", planFeatures: [...ROUTE_A_PLAN_FEATURES], turnSolver: TURN_SOLVER_DISABLED } } : {}),
  })
}

async function execute(root: string, arm: Arm) {
  const { mock, prompts } = await startArmMock(arm === "v4-me-mental")
  const log = createWriteStream(join(root, `${arm}.log`), { flags: "wx" })
  try {
    const guard = resolve(import.meta.dirname, "v4-route-a-smoke-network.cjs")
    const args = [join(pkg, "../config/bin/gnx.mjs"), join(pkg, "src/runtime/plan-oneshot/cli/run-plan-evolve-v3.ts"), "--", "--config", join(root, `${arm}.json`), "--workspace-root", root, "--comparison-manifest", join(root, "comparison.json"), "--execute"]
    const child = spawn(process.execPath, args, { cwd: pkg, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...cliFixtureEnvOf(mock), NODE_OPTIONS: `--require ${JSON.stringify(guard.replaceAll("\\", "/"))}`, NODE_ENV: "test", NODE_USE_ENV_PROXY: "0" } })
    child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false })
    const status = await new Promise<number | null>((ok, fail) => { child.once("error", fail); child.once("close", ok) })
    if (status !== 0) throw new Error(`${arm}: CLI exit ${status}; ${root}/${arm}.log`)
  } finally {
    log.end(); await finished(log)
    await mock.close()
    await json(join(root, `${arm}.requests.json`), { endpoint: mock.url, malformed: mock.malformedBodyCount, rejectedMethod: mock.rejectedMethodCount, rejectedPath: mock.rejectedPathCount, requests: mock.requests, prompts })
  }
}

export async function runSmoke() {
  await mkdir(output, { recursive: true })
  const root = await mkdtemp(join(output, "v4-route-a-smoke-"))
  console.log(`Evidence: ${root}`)
  try {
    await freeze(root)
    const runs = await Promise.allSettled(arms.map(arm => execute(root, arm)))
    for (const run of runs) if (run.status === "rejected") throw run.reason
    const { auditPair } = await import("./v4-route-a-smoke-audit.js")
    const report = await auditPair(root)
    await json(join(root, "smoke-report.json"), report)
    console.log(JSON.stringify({ passed: report.passed, report: join(root, "smoke-report.json"), arms: report.arms.map(a => ({ arm:a.arm, games:a.observed.games, calls:a.totals.callsSettled, transcriptCoverage:a.transcript.requestCoverageComplete, gate:a.gate.decision })) }, null, 2))
  } catch (error) {
    await json(join(root, "failure.json"), { passed: false, error: String(error) })
    for (const arm of arms) console.error((await readFile(join(root, `${arm}.log`), "utf8").catch(() => "")).slice(-1400))
    throw error
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.slice(2).some(x => x !== "--")) throw new Error("This smoke takes no inputs, credential flags, or existing output directory.")
  await runSmoke()
}
