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

/**
 * P0B（关闭 discard-burn 强制打回与 reflect ⑨b 啰嗦提醒）+ P1（候选-vs-上代同种子配对接受闸）
 * 4 轮受控验证实验（r0 → r4，3 套代表性卡组 × deepseek-flash × 三参照臂）。
 *
 * 用法（`packages/gi-agent` 目录内，`NODE_ENV` 保持未设置）：
 *   pnpm exec gnx scripts/ops/metric-p0bp1-verify-deepseek-r4-20261202.ts prepare
 *   pnpm exec gnx scripts/ops/metric-p0bp1-verify-deepseek-r4-20261202.ts run-arm <arm-a-outcome|arm-b-fixed|arm-c-autonomous>
 *   pnpm exec gnx scripts/ops/metric-p0bp1-verify-deepseek-r4-20261202.ts measure
 *   pnpm exec gnx scripts/ops/metric-p0bp1-verify-deepseek-r4-20261202.ts report
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { appendFile, copyFile, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { PlanMetricSetV1 } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { metricOutcomeOf } from "../../src/runtime/plan-oneshot/metric-plan.js"
import { computeClusterBootstrapCi, type PlanMetricReportV1 } from "../../src/runtime/plan-oneshot/metric-report.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { parseSeedPoolsV1, validateSeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import type { PlanMetricProposeSidecar } from "../../src/runtime/plan-oneshot/cli/run-plan-metric-propose.js"
import { seedPoolsScheduleErrors } from "./model-tournament.js"
import { resolveTournamentConfig, type TournamentMetricMode } from "./tournament-config.js"
import { enumerateSchedule } from "./tournament-schedule.js"
import { loadState, markDone, saveState } from "./tournament-state.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT_REL = "output/metric-p0bp1-verify-deepseek-r4-20261202"
const OUT_DIR = resolve(GI_ROOT, OUT_REL)
const SOURCE_R0_ROOT = resolve(GI_ROOT, "output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0")

const MODEL_NAME = "deepseek-flash"
const ENV_LABEL = "v4.0"
const GAME_VERSION = "v4.0.0"
const FROZEN_AT = "2026-12-02T19:45:00.000Z"
const ROUNDS = 4
const GAMES_PER_CELL = 4 // 2 * 4 = 8 games per battle batch
const REFLECT_TURNS = 10
const SEED_BASE = 20261202

const H_MAIN_SEED_START = 29_000_000
const H_MAIN_SEED_COUNT = 32 // 6 directed cross-deck cells * 64 games = 384 games / pair (192 clusters)
const H_TRAJ_SEED_START = 29_100_000
const H_TRAJ_SEED_COUNT = 8 // 6 directed cross-deck cells * 16 games = 96 games / (arm, round) point
const H_MIRROR_SEED_START = 29_200_000
const H_MIRROR_SEED_COUNT = 64 // 3 mirror cells * 128 games = 384 games / pair (192 clusters)

const DECKS: readonly { readonly index: 0 | 1 | 2; readonly label: string; readonly code: string }[] = [
  {
    index: 0,
    label: "纯水/菲谢尔/火债",
    code: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
  },
  {
    index: 1,
    label: "荒泷一斗/芭芭拉/诺艾尔",
    code: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA",
  },
  {
    index: 2,
    label: "重云/雷电将军/申鹤",
    code: "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA",
  },
]

const ARMS: readonly { readonly dir: string; readonly mode: TournamentMetricMode; readonly label: string }[] = [
  { dir: "arm-a-outcome", mode: "outcome", label: "Arm A (outcome)" },
  { dir: "arm-b-fixed", mode: "fixed", label: "Arm B (fixed)" },
  { dir: "arm-c-autonomous", mode: "autonomous", label: "Arm C (autonomous)" },
]

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

function makePool(id: string, role: "rating" | "evidence" | "heldout", round: number | null, rawSeeds: number[]) {
  return {
    id,
    role,
    round,
    rawSeeds,
    visibleArtifacts: [],
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
  }
}

function loadDeepSeekKeyFromDotEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  const envPath = join(GI_ROOT, ".env")
  if (!existsSync(envPath)) return out
  for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim())
    if (!m) continue
    const [, key, raw] = m
    if (key === "DEEPSEEK_API_KEY" && raw) {
      out[key] = raw.replace(/^["']|["']$/g, "")
    }
  }
  return out
}

async function copySharedR0Portfolio(armRoot: string, di: 0 | 1 | 2): Promise<void> {
  const srcPortDir = join(SOURCE_R0_ROOT, String(di))
  const dstPortDir = join(armRoot, "portfolios", MODEL_NAME, ENV_LABEL, String(di))
  const dstPlansDir = join(dstPortDir, "plans")
  await mkdir(dstPlansDir, { recursive: true })

  for (const rel of ["general.r0.json", "single.0.r0.json", "single.1.r0.json", "single.2.r0.json"]) {
    await copyFile(join(srcPortDir, "plans", rel), join(dstPlansDir, rel))
  }

  const manifest = {
    version: "PlanPortfolioV1" as const,
    generalPlan: "plans/general.r0.json",
    singles: DECKS.map((d) => ({
      opponentDeckCode: d.code,
      label: String(d.index),
      planRef: `plans/single.${d.index}.r0.json`,
    })),
  }
  const r0ManifestPath = join(dstPortDir, "portfolio.r0.json")
  const activeManifestPath = join(dstPortDir, "portfolio.json")
  await writeJson(r0ManifestPath, manifest)
  await writeJson(activeManifestPath, manifest)
  await loadPortfolioWithValidation(r0ManifestPath)
}

async function cmdPrepare(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true })
  const scheduleSpecs = enumerateSchedule({
    models: [MODEL_NAME],
    envs: [{ label: ENV_LABEL, deckCount: DECKS.length }],
    rounds: ROUNDS,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
  })
  const batchCountByRound = new Map<number, number>()
  for (const spec of scheduleSpecs) {
    batchCountByRound.set(spec.round, (batchCountByRound.get(spec.round) ?? 0) + 1)
  }

  const seedsPerBatch = 2 * GAMES_PER_CELL
  const pools: ReturnType<typeof makePool>[] = []
  const rotation: Array<{ round: number; evidencePoolId: string; ratingPoolId: string }> = []
  const allClusterSeeds: number[] = []
  const vSeedsByRound = new Map<number, number[]>()

  for (let r = 0; r <= ROUNDS; r++) {
    const batches = batchCountByRound.get(r) ?? 0
    const count = batches * seedsPerBatch
    const vSeeds = range(20_000_000 + r * 100_000, count)
    vSeedsByRound.set(r, vSeeds)
    allClusterSeeds.push(...vSeeds)
    pools.push(makePool(`V${r}`, "rating", r, vSeeds))
    if (r >= 1) {
      const prevSeeds = vSeedsByRound.get(r - 1)!
      pools.push(makePool(`E${r}`, "evidence", r, prevSeeds))
      rotation.push({ round: r, evidencePoolId: `E${r}`, ratingPoolId: `V${r - 1}` })
    }
  }

  const hMainSeeds = range(H_MAIN_SEED_START, H_MAIN_SEED_COUNT)
  const hTrajSeeds = range(H_TRAJ_SEED_START, H_TRAJ_SEED_COUNT)
  const hAllSeeds = [...hMainSeeds, ...hTrajSeeds]
  allClusterSeeds.push(...hAllSeeds)
  pools.push(makePool("H1", "heldout", null, hAllSeeds))

  const seedPoolsObj = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools,
    rotation,
  }
  const parsedPools = parseSeedPoolsV1(seedPoolsObj)
  if (!parsedPools.config) {
    throw new Error(`seed-pools parse failed: ${parsedPools.errors.join("; ")}`)
  }
  const validatedPools = validateSeedPoolsV1(parsedPools.config)
  if (!validatedPools.ok) {
    throw new Error(`seed-pools validation failed: ${validatedPools.errors.join("; ")}`)
  }

  const seedPoolsRel = `${OUT_REL}/seed-pools.json`
  await writeJson(resolve(GI_ROOT, seedPoolsRel), seedPoolsObj)

  const seedClustersObj = {
    schema: "seed-clusters/1",
    clusters: allClusterSeeds.map((s) => ({ id: `seed:${s}`, seeds: [s] })),
  }
  const seedClusterRel = `${OUT_REL}/seed-clusters.json`
  await writeJson(resolve(GI_ROOT, seedClusterRel), seedClustersObj)

  for (const arm of ARMS) {
    const outRel = `${OUT_REL}/${arm.dir}`
    const armRoot = resolve(GI_ROOT, outRel)
    await mkdir(armRoot, { recursive: true })
    for (const d of DECKS) {
      await copySharedR0Portfolio(armRoot, d.index)
    }

    const configObj = {
      models: [
        {
          name: MODEL_NAME,
          baseUrl: "https://api.deepseek.com",
          model: MODEL_NAME,
          apiKeyEnv: "DEEPSEEK_API_KEY",
          maxTokens: 65536,
          reflectMaxTokens: 65536,
          thinkingEffort: "max",
          concurrency: 2,
        },
      ],
      environments: [{ label: ENV_LABEL, gameVersion: GAME_VERSION, decks: DECKS.map((d) => d.code) }],
      gamesPerCell: GAMES_PER_CELL,
      rounds: ROUNDS,
      evidenceScope: "own-generations",
      seedBase: SEED_BASE,
      outRoot: outRel,
      gameArchive: { stateLogSample: 1 },
      concurrency: 4,
      llmConcurrency: 2,
      reflectTurns: REFLECT_TURNS,
      strategyForm: "v1",
      optionSequences: "off",
      traceSignatures: "lean",
      evidenceMaxGroups: 4,
      evidenceMaxGamesPerGroup: 16,
      metricMode: arm.mode,
      reflectCompressionPrompt: "off",
      acceptanceGate: {
        mode: "on",
        mirrorGames: 16,
        crossGamesPerOpp: 8,
        minMirrorScoreRate: 0.35,
        minCrossDelta: -0.1,
        minCombinedScoreRate: 0.42,
        maxRetries: 1,
      },
      schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
      seedPoolsFile: seedPoolsRel,
      seedClusterFile: seedClusterRel,
    }
    const resolved = resolveTournamentConfig(configObj)
    const schedErrors = seedPoolsScheduleErrors({
      seedPools: parsedPools.config,
      config: resolved.config,
      envs: resolved.envs,
      batchCountByRound,
    })
    if (schedErrors.length > 0) {
      throw new Error(`seedPoolsScheduleErrors (${arm.dir}):\n${schedErrors.join("\n")}`)
    }

    const cfgRel = `${outRel}/tournament.json`
    await writeJson(resolve(GI_ROOT, cfgRel), configObj)

    const statePath = join(armRoot, "state.json")
    const state = await loadState(statePath, cfgRel)
    for (const di of [0, 1, 2] as const) {
      markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|general|${di}`)
      for (const dj of [0, 1, 2] as const) {
        markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|single|${di}-vs-${dj}`)
      }
      markDone(state, `author|${MODEL_NAME}|${ENV_LABEL}|manifest|${di}`)
    }
    await saveState(statePath, state)
  }

  console.log(
    `OK: prepared ${ROUNDS}-round 3-arm verify experiment at ${OUT_REL} (decks=${DECKS.length}, rounds=${ROUNDS}, batches=${[...batchCountByRound.entries()].map(([r, c]) => `r${r}:${c}`).join(",")}, H_main=${H_MAIN_SEED_COUNT}, H_traj=${H_TRAJ_SEED_COUNT})`,
  )
}

function runTournamentSubprocess(
  cfgRel: string,
  subcmd: "battle" | "evolve",
  round: number,
  extraEnv: Record<string, string>,
): Promise<{ code: number; outputTail: string }> {
  return new Promise((res) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
    delete childEnv.NODE_ENV
    const child = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("@gi-tcg/config/preload"),
        "scripts/ops/model-tournament.ts",
        cfgRel,
        subcmd,
        "--round",
        String(round),
      ],
      { cwd: GI_ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let combined = ""
    child.stdout.on("data", (c) => {
      const s = String(c)
      combined += s
      if (combined.length > 24_000) combined = combined.slice(-16_000)
      process.stdout.write(s)
    })
    child.stderr.on("data", (c) => {
      const s = String(c)
      combined += s
      if (combined.length > 24_000) combined = combined.slice(-16_000)
      process.stderr.write(s)
    })
    child.on("close", (code) => {
      res({ code: code ?? 1, outputTail: combined.slice(-2000) })
    })
  })
}

async function snapshotRoundSidecars(armRoot: string, round: number): Promise<void> {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["reflect.harness.json", `reflect.harness.r${round}.json`],
    ["reflect.reflection.json", `reflect.reflection.r${round}.json`],
    ["reflect.reasoning.jsonl", `reflect.reasoning.r${round}.jsonl`],
    ["reflect.transcript.jsonl", `reflect.transcript.r${round}.jsonl`],
    ["reflect.prompt.txt", `reflect.prompt.r${round}.txt`],
  ]
  for (const d of DECKS) {
    const portDir = join(armRoot, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index))
    for (const [srcName, dstName] of pairs) {
      const src = join(portDir, srcName)
      const dst = join(portDir, dstName)
      if (!existsSync(dst) && existsSync(src)) {
        await copyFile(src, dst)
      }
    }
  }
}

async function cleanupUnacceptedRoundArtifacts(armRoot: string, round: number): Promise<void> {
  const statePath = join(armRoot, "state.json")
  const state = existsSync(statePath)
    ? (JSON.parse(await readFile(statePath, "utf-8")) as { done?: Record<string, boolean> })
    : null
  const done = state?.done ?? {}

  for (const d of DECKS) {
    const evolveKey = `evolve|${MODEL_NAME}|${ENV_LABEL}|${d.index}|r${round}`
    if (done[evolveKey] === true) continue

    const portDir = join(armRoot, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index))
    const manifestR = join(portDir, `portfolio.r${round}.json`)
    if (existsSync(manifestR)) {
      console.log(`[cleanup] removing unaccepted ${manifestR} and rolling portfolio.json back to r${round - 1}`)
      await unlink(manifestR)
    }
    const planFiles = [
      join(portDir, "plans", `general.r${round}.json`),
      ...DECKS.map((s) => join(portDir, "plans", `single.${s.index}.r${round}.json`)),
    ]
    for (const pf of planFiles) {
      if (existsSync(pf)) await unlink(pf)
    }
    const prevManifest = join(portDir, `portfolio.r${round - 1}.json`)
    if (existsSync(prevManifest)) {
      await copyFile(prevManifest, join(portDir, "portfolio.json"))
    }
  }
}

async function isRoundEvolveDone(armRoot: string, round: number): Promise<boolean> {
  const statePath = join(armRoot, "state.json")
  if (!existsSync(statePath)) return false
  const state = JSON.parse(await readFile(statePath, "utf-8")) as { done?: Record<string, boolean> }
  const done = state.done ?? {}
  return DECKS.every((d) => done[`evolve|${MODEL_NAME}|${ENV_LABEL}|${d.index}|r${round}`] === true)
}

async function cmdRunArm(armDir: string): Promise<void> {
  const arm = ARMS.find((a) => a.dir === armDir)
  if (!arm) {
    throw new Error(`unknown arm "${armDir}"; expected one of ${ARMS.map((a) => a.dir).join(", ")}`)
  }
  const extraEnv = loadDeepSeekKeyFromDotEnv()
  if (!process.env.DEEPSEEK_API_KEY && !extraEnv.DEEPSEEK_API_KEY) {
    throw new Error("DEEPSEEK_API_KEY missing in process env and .env")
  }
  const cfgRel = `${OUT_REL}/${arm.dir}/tournament.json`
  const armRoot = resolve(GI_ROOT, OUT_REL, arm.dir)
  const logPath = join(armRoot, "driver-log.jsonl")

  for (let r = 0; r < ROUNDS; r++) {
    const tBattle = Date.now()
    console.log(`[${arm.dir}] === Round ${r} battle ===`)
    const bRes = await runTournamentSubprocess(cfgRel, "battle", r, extraEnv)
    await appendFile(
      logPath,
      `${JSON.stringify({ ts: new Date().toISOString(), arm: arm.dir, step: "battle", round: r, code: bRes.code, wallMs: Date.now() - tBattle })}\n`,
    )
    if (bRes.code !== 0) {
      throw new Error(`[${arm.dir}] battle --round ${r} failed (code=${bRes.code}):\n${bRes.outputTail}`)
    }

    const evolveRound = r + 1
    if (await isRoundEvolveDone(armRoot, evolveRound)) {
      await snapshotRoundSidecars(armRoot, evolveRound)
      console.log(`[${arm.dir}] === Round ${evolveRound} evolve already done, skipping ===`)
      continue
    }
    let evolveOk = false
    let attemptsUsed = 0
    const maxDriverAttempts = 5
    for (let attempt = 1; attempt <= maxDriverAttempts; attempt++) {
      attemptsUsed = attempt
      await cleanupUnacceptedRoundArtifacts(armRoot, evolveRound)
      const tEvolve = Date.now()
      console.log(`[${arm.dir}] === Round ${evolveRound} evolve (driver attempt ${attempt}/${maxDriverAttempts}) ===`)
      const eRes = await runTournamentSubprocess(cfgRel, "evolve", evolveRound, extraEnv)
      await appendFile(
        logPath,
        `${JSON.stringify({ ts: new Date().toISOString(), arm: arm.dir, step: "evolve", round: evolveRound, attempt, code: eRes.code, wallMs: Date.now() - tEvolve })}\n`,
      )
      if (eRes.code === 0) {
        evolveOk = true
        break
      }
      console.warn(`[${arm.dir}] evolve --round ${evolveRound} attempt ${attempt} exited ${eRes.code}`)
    }
    if (!evolveOk) {
      throw new Error(`[${arm.dir}] evolve --round ${evolveRound} failed after ${attemptsUsed} driver attempts`)
    }
    await snapshotRoundSidecars(armRoot, evolveRound)
    console.log(`[${arm.dir}] snapshotted r${evolveRound} reflect sidecars cleanly`)
  }
  console.log(`OK: [${arm.dir}] completed r0..r${ROUNDS} cleanly`)
}

function manifestOf(armDir: string, di: 0 | 1 | 2, round: number): string {
  return resolve(OUT_DIR, armDir, "portfolios", MODEL_NAME, ENV_LABEL, String(di), `portfolio.r${round}.json`)
}

interface MeasureTask {
  readonly pairId: string
  readonly aLabel: string
  readonly bLabel: string
  readonly poolTag: "H_main" | "H_traj" | "H_mirror"
  readonly roundTag: number | null
  readonly di: 0 | 1 | 2
  readonly dj: 0 | 1 | 2
  readonly seeds: readonly number[]
  readonly portfolioA: string
  readonly portfolioB: string
  readonly oppDeckCode: string
  readonly cellDir: string
}

interface PrimarySpec {
  readonly pairId: string
  readonly aLabel: string
  readonly bLabel: string
  readonly armA: string
  readonly roundA: number
  readonly armB: string
  readonly roundB: number
}

const PRIMARY_SPECS: readonly PrimarySpec[] = [
  { pairId: "C_r4__vs__A_r4", aLabel: "Arm C r4", bLabel: "Arm A r4", armA: "arm-c-autonomous", roundA: ROUNDS, armB: "arm-a-outcome", roundB: ROUNDS },
  { pairId: "C_r4__vs__B_r4", aLabel: "Arm C r4", bLabel: "Arm B r4", armA: "arm-c-autonomous", roundA: ROUNDS, armB: "arm-b-fixed", roundB: ROUNDS },
  { pairId: "B_r4__vs__A_r4", aLabel: "Arm B r4", bLabel: "Arm A r4", armA: "arm-b-fixed", roundA: ROUNDS, armB: "arm-a-outcome", roundB: ROUNDS },
  { pairId: "A_r4__vs__r0", aLabel: "Arm A r4", bLabel: "Shared r0", armA: "arm-a-outcome", roundA: ROUNDS, armB: "arm-a-outcome", roundB: 0 },
  { pairId: "B_r4__vs__r0", aLabel: "Arm B r4", bLabel: "Shared r0", armA: "arm-b-fixed", roundA: ROUNDS, armB: "arm-b-fixed", roundB: 0 },
  { pairId: "C_r4__vs__r0", aLabel: "Arm C r4", bLabel: "Shared r0", armA: "arm-c-autonomous", roundA: ROUNDS, armB: "arm-c-autonomous", roundB: 0 },
]

interface CellSpec {
  readonly di: 0 | 1 | 2
  readonly dj: 0 | 1 | 2
  readonly id: string
  readonly oppDeckCode: string
}

const CROSS_CELLS: readonly CellSpec[] = [
  { di: 0, dj: 1, id: "0-vs-1", oppDeckCode: DECKS[1]!.code },
  { di: 1, dj: 0, id: "1-vs-0", oppDeckCode: DECKS[0]!.code },
  { di: 0, dj: 2, id: "0-vs-2", oppDeckCode: DECKS[2]!.code },
  { di: 2, dj: 0, id: "2-vs-0", oppDeckCode: DECKS[0]!.code },
  { di: 1, dj: 2, id: "1-vs-2", oppDeckCode: DECKS[2]!.code },
  { di: 2, dj: 1, id: "2-vs-1", oppDeckCode: DECKS[1]!.code },
]

const MIRROR_CELLS: readonly CellSpec[] = [
  { di: 0, dj: 0, id: "0-vs-0", oppDeckCode: DECKS[0]!.code },
  { di: 1, dj: 1, id: "1-vs-1", oppDeckCode: DECKS[1]!.code },
  { di: 2, dj: 2, id: "2-vs-2", oppDeckCode: DECKS[2]!.code },
]

function runBatchProcess(configPath: string): Promise<void> {
  return new Promise((res, rej) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    delete childEnv.NODE_ENV
    const child = spawn(
      process.execPath,
      ["--import", import.meta.resolve("@gi-tcg/config/preload"), "src/runtime/plan-oneshot/cli/run-plan-batch.ts", configPath],
      { cwd: GI_ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    )
    let stderr = ""
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    child.on("close", (code) => {
      if (code === 0) res()
      else rej(new Error(`run-plan-batch failed (code=${code}) for ${configPath}:\n${stderr.slice(-1500)}`))
    })
  })
}

async function runPoolConcurrent<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
}

async function assertFrozenManifests(rounds: readonly number[]): Promise<void> {
  for (const arm of ARMS) {
    for (const d of DECKS) {
      for (const r of rounds) {
        const p = manifestOf(arm.dir, d.index, r)
        if (!existsSync(p)) {
          throw new Error(`missing frozen r${r} manifest: ${p}`)
        }
      }
    }
  }
}

async function runMeasureTasks(
  tasks: readonly MeasureTask[],
  poolId: string,
  seedPools: { deriveVersion: number; frozenAt: string },
  logPrefix: string,
  progressEvery: number,
): Promise<void> {
  let completed = 0
  await runPoolConcurrent(tasks, 4, async (task) => {
    const summaryPath = join(task.cellDir, "summary.json")
    const expectedGames = task.seeds.length * 2
    if (existsSync(summaryPath)) {
      const existing = JSON.parse(await readFile(summaryPath, "utf-8")) as { games?: number }
      if (existing.games === expectedGames) {
        completed++
        return
      }
    }
    await mkdir(task.cellDir, { recursive: true })
    const cfgPath = join(task.cellDir, "batch.json")
    await writeJson(cfgPath, {
      portfolio: task.portfolioA,
      opponent: { type: "plan", portfolio: task.portfolioB },
      opponentDeckCode: task.oppDeckCode,
      games: expectedGames,
      seedBase: task.seeds[0]!,
      seeds: task.seeds,
      seedPool: {
        poolId,
        pool: "heldout",
        deriveVersion: seedPools.deriveVersion,
        frozenAt: seedPools.frozenAt,
      },
      alternateFirstPlayer: true,
      seatPairs: true,
      concurrency: 1,
      outDir: task.cellDir,
      gameVersion: GAME_VERSION,
      traceSignatures: "lean",
    })
    await runBatchProcess(cfgPath)
    completed++
    if (completed % progressEvery === 0 || completed === tasks.length) {
      console.log(`[${logPrefix}] progress ${completed}/${tasks.length} batches`)
    }
  })
}

async function cmdMeasure(): Promise<void> {
  await assertFrozenManifests([ROUNDS])

  const seedPools = JSON.parse(await readFile(join(OUT_DIR, "seed-pools.json"), "utf-8")) as {
    deriveVersion: number
    frozenAt: string
  }
  const hMainSeeds = range(H_MAIN_SEED_START, H_MAIN_SEED_COUNT)
  const hTrajSeeds = range(H_TRAJ_SEED_START, H_TRAJ_SEED_COUNT)

  const tasks: MeasureTask[] = []

  for (const spec of PRIMARY_SPECS) {
    for (const c of CROSS_CELLS) {
      tasks.push({
        pairId: spec.pairId,
        aLabel: spec.aLabel,
        bLabel: spec.bLabel,
        poolTag: "H_main",
        roundTag: ROUNDS,
        di: c.di,
        dj: c.dj,
        seeds: hMainSeeds,
        portfolioA: manifestOf(spec.armA, c.di, spec.roundA),
        portfolioB: manifestOf(spec.armB, c.dj, spec.roundB),
        oppDeckCode: c.oppDeckCode,
        cellDir: join(OUT_DIR, "heldout-measure", "H_main", spec.pairId, c.id),
      })
    }
  }

  for (const arm of ARMS) {
    for (let r = 1; r <= ROUNDS; r++) {
      const pairId = `${arm.dir}__r${r}__vs__r0`
      for (const c of CROSS_CELLS) {
        tasks.push({
          pairId,
          aLabel: `${arm.label} r${r}`,
          bLabel: "Shared r0",
          poolTag: "H_traj",
          roundTag: r,
          di: c.di,
          dj: c.dj,
          seeds: hTrajSeeds,
          portfolioA: manifestOf(arm.dir, c.di, r),
          portfolioB: manifestOf(arm.dir, c.dj, 0),
          oppDeckCode: c.oppDeckCode,
          cellDir: join(OUT_DIR, "heldout-measure", "H_traj", pairId, c.id),
        })
      }
    }
  }

  await runMeasureTasks(tasks, "H1", seedPools, "measure", 12)
  console.log(`OK: heldout measurement complete (${tasks.length} batches)`)
}

interface SummaryPerGame {
  seed: number
  planSide: 0 | 1
  winner: 0 | 1 | null
}

interface CellSummaryFile {
  games?: number
  wins?: number
  losses?: number
  draws?: number
  avgRounds?: number | null
  perGame: SummaryPerGame[]
}

async function evalCellsBootstrap(pairDir: string, cells: readonly CellSpec[], seedKey: string) {
  const items: Array<{ clusterKey: string; scoreA: number; diff: number }> = []
  let wins = 0
  let losses = 0
  let draws = 0
  let totalRoundsWeighted = 0
  let totalRoundGames = 0

  for (const cell of cells) {
    const sPath = join(pairDir, cell.id, "summary.json")
    if (!existsSync(sPath)) continue
    const summary = JSON.parse(await readFile(sPath, "utf-8")) as CellSummaryFile
    wins += summary.wins ?? 0
    losses += summary.losses ?? 0
    draws += summary.draws ?? 0
    const cellGames = summary.games ?? summary.perGame.length
    if (typeof summary.avgRounds === "number" && cellGames > 0) {
      totalRoundsWeighted += summary.avgRounds * cellGames
      totalRoundGames += cellGames
    }
    for (const g of summary.perGame) {
      const sA = metricOutcomeOf(g.winner, g.planSide)
      const sB = 1 - sA
      items.push({
        clusterKey: `${cell.id}:seed:${g.seed}`,
        scoreA: sA,
        diff: sA - sB,
      })
    }
  }

  const meanScoreA = items.length > 0 ? items.reduce((s, x) => s + x.scoreA, 0) / items.length : null
  const meanDiff = items.length > 0 ? items.reduce((s, x) => s + x.diff, 0) / items.length : null
  const boot = items.length > 0
    ? computeClusterBootstrapCi({
        items,
        clusterKeyOf: (x) => x.clusterKey,
        computeEstimate: (sampled) =>
          sampled.length > 0 ? sampled.reduce((s, x) => s + x.diff, 0) / sampled.length : null,
        nullValue: 0,
        alpha: 0.05,
        replicates: 1000,
        seed: SEED_BASE,
        key: seedKey,
      })
    : { ci: null, pValue: null }
  return {
    games: items.length,
    clusters: new Set(items.map((x) => x.clusterKey)).size,
    wins,
    losses,
    draws,
    avgRounds: totalRoundGames > 0 ? totalRoundsWeighted / totalRoundGames : null,
    scoreRateA: meanScoreA,
    meanDiff,
    ci95: boot.ci,
    halfWidth: boot.ci !== null ? (boot.ci.upper - boot.ci.lower) / 2 : null,
    pValue: boot.pValue,
  }
}

async function evalHeldoutPair(pairDir: string, seedKey: string) {
  const res = await evalCellsBootstrap(pairDir, CROSS_CELLS, seedKey)
  return {
    games: res.games,
    clusters: res.clusters,
    scoreRateA: res.scoreRateA,
    meanDiff: res.meanDiff,
    ci95: res.ci95,
    halfWidth: res.halfWidth,
    pValue: res.pValue,
  }
}

async function cmdMeasureMirror(): Promise<void> {
  await assertFrozenManifests([0, ROUNDS])

  const seedPools = JSON.parse(await readFile(join(OUT_DIR, "seed-pools.json"), "utf-8")) as {
    deriveVersion: number
    frozenAt: string
  }
  const mirrorSeeds = range(H_MIRROR_SEED_START, H_MIRROR_SEED_COUNT)
  const tasks: MeasureTask[] = []

  for (const spec of PRIMARY_SPECS) {
    for (const c of MIRROR_CELLS) {
      tasks.push({
        pairId: spec.pairId,
        aLabel: spec.aLabel,
        bLabel: spec.bLabel,
        poolTag: "H_mirror",
        roundTag: ROUNDS,
        di: c.di,
        dj: c.dj,
        seeds: mirrorSeeds,
        portfolioA: manifestOf(spec.armA, c.di, spec.roundA),
        portfolioB: manifestOf(spec.armB, c.dj, spec.roundB),
        oppDeckCode: c.oppDeckCode,
        cellDir: join(OUT_DIR, "heldout-measure", "H_mirror", spec.pairId, c.id),
      })
    }
  }

  await runMeasureTasks(tasks, "H_mirror", seedPools, "measure-mirror", 3)

  const results: Array<{
    pairId: string
    aLabel: string
    bLabel: string
    overall: Awaited<ReturnType<typeof evalCellsBootstrap>>
    cells: Record<string, Awaited<ReturnType<typeof evalCellsBootstrap>>>
  }> = []

  for (const spec of PRIMARY_SPECS) {
    const pairDir = join(OUT_DIR, "heldout-measure", "H_mirror", spec.pairId)
    const overall = await evalCellsBootstrap(pairDir, MIRROR_CELLS, `H_mirror:${spec.pairId}`)
    const cells: Record<string, Awaited<ReturnType<typeof evalCellsBootstrap>>> = {}
    for (const c of MIRROR_CELLS) {
      cells[c.id] = await evalCellsBootstrap(pairDir, [c], `H_mirror:${spec.pairId}:${c.id}`)
    }
    results.push({
      pairId: spec.pairId,
      aLabel: spec.aLabel,
      bLabel: spec.bLabel,
      overall,
      cells,
    })
  }

  const fmtPct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
  const fmtSigned = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(3)}`)
  const fmtCi = (ci: { lower: number; upper: number } | null) =>
    ci === null ? "n/a" : `[${ci.lower.toFixed(3)}, ${ci.upper.toFixed(3)}]`
  const fmtP = (v: number | null) => (v === null ? "n/a" : v.toFixed(3))

  const interArmPairs = results.filter((r) => !r.pairId.endsWith("__vs__r0"))
  const vsR0Pairs = results.filter((r) => r.pairId.endsWith("__vs__r0"))

  const formatCellCol = (c: Awaited<ReturnType<typeof evalCellsBootstrap>> | undefined) =>
    c ? `${fmtPct(c.scoreRateA)} (${c.wins}W/${c.losses}L/${c.draws}D, p=${fmtP(c.pValue)})` : "n/a"

  const md: string[] = [
    "# P0B + P1 同卡组镜像对战汇总（`H_mirror`, r4）",
    "",
    `- **实验目录**：\`${OUT_REL}\``,
    `- **种子区间**：\`[${H_MIRROR_SEED_START} .. ${H_MIRROR_SEED_START + H_MIRROR_SEED_COUNT - 1}]\`（${H_MIRROR_SEED_COUNT} seeds × \`seatPairs: true\` = 每格 128 局 / 64 clusters，每对 384 局 / 192 clusters）`,
    `- **卡组映射**：\`0-vs-0\` = ${DECKS[0]!.label}，\`1-vs-1\` = ${DECKS[1]!.label}，\`2-vs-2\` = ${DECKS[2]!.label}`,
    "",
    "## 1. 臂间同卡组镜像总表（384 局 / 192 clusters）",
    "",
    "| 对战（左侧视角） | 局数 / 簇 | 得分率 | W / L / D | Δ (左 − 右) | 95% CI | p-value | 均回合 |",
    "| --- | :---: | ---: | :---: | ---: | :---: | ---: | ---: |",
    ...interArmPairs.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${r.overall.games} / ${r.overall.clusters} | ${fmtPct(r.overall.scoreRateA)} | \`${r.overall.wins}/${r.overall.losses}/${r.overall.draws}\` | ${fmtSigned(r.overall.meanDiff)} | ${fmtCi(r.overall.ci95)} | ${fmtP(r.overall.pValue)} | ${r.overall.avgRounds !== null ? r.overall.avgRounds.toFixed(2) : "n/a"} |`,
    ),
    "",
    "## 2. 臂间分卡组镜像明细（每格 128 局 / 64 clusters）",
    "",
    "| 对战（左侧视角） | `0-vs-0`（" + DECKS[0]!.label + "） | `1-vs-1`（" + DECKS[1]!.label + "） | `2-vs-2`（" + DECKS[2]!.label + "） |",
    "| --- | :---: | :---: | :---: |",
    ...interArmPairs.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${formatCellCol(r.cells["0-vs-0"])} | ${formatCellCol(r.cells["1-vs-1"])} | ${formatCellCol(r.cells["2-vs-2"])} |`,
    ),
    "",
    "## 3. 各臂 `r4 vs r0` 同卡组镜像参照（总表 + 分卡组）",
    "",
    "| 对战（左侧视角） | 总得分率 (384g) | W / L / D | Δ | 95% CI | p-value | `0-vs-0` (128g) | `1-vs-1` (128g) | `2-vs-2` (128g) |",
    "| --- | ---: | :---: | ---: | :---: | ---: | :---: | :---: | :---: |",
    ...vsR0Pairs.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${fmtPct(r.overall.scoreRateA)} | \`${r.overall.wins}/${r.overall.losses}/${r.overall.draws}\` | ${fmtSigned(r.overall.meanDiff)} | ${fmtCi(r.overall.ci95)} | ${fmtP(r.overall.pValue)} | ${formatCellCol(r.cells["0-vs-0"])} | ${formatCellCol(r.cells["1-vs-1"])} | ${formatCellCol(r.cells["2-vs-2"])} |`,
    ),
  ]

  await writeJson(join(OUT_DIR, "p0bp1-mirror-summary.json"), {
    generatedAt: new Date().toISOString(),
    seedStart: H_MIRROR_SEED_START,
    seedCount: H_MIRROR_SEED_COUNT,
    decks: DECKS,
    results,
  })
  await writeFile(join(OUT_DIR, "p0bp1-mirror-summary.md"), `${md.join("\n")}\n`, "utf-8")
  console.log(`OK: mirror measurement complete (${tasks.length} batches), wrote ${join(OUT_REL, "p0bp1-mirror-summary.md")}`)
}

interface HarnessRootLike {
  tokens?: { prompt?: number | null; completion?: number | null; reasoning?: number | null; cached?: number | null }
  turns?: number
  terminatedBy?: string
  counters?: { totalAttempts?: number }
  responseEvents?: { requests?: number }
  stats?: HarnessRootLike
}

interface PlanRuleLike {
  when?: unknown[]
  sets?: string[]
  setsTurn?: string[]
}

interface PlanPhaseLike {
  rules?: PlanRuleLike[]
}

interface PlanFileLike {
  phases?: PlanPhaseLike[]
  rules?: PlanRuleLike[]
}

function inspectWhenPreds(when: readonly unknown[] | undefined): { whenPreds: number; oppFields: number } {
  let whenPreds = 0
  let oppFields = 0
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const rec = node as Record<string, unknown>
    if (Array.isArray(rec.anyOf)) {
      walk(rec.anyOf)
      return
    }
    if (Array.isArray(rec.any)) {
      walk(rec.any)
      return
    }
    if (Array.isArray(rec.all)) {
      walk(rec.all)
      return
    }
    if (rec.not && typeof rec.not === "object") {
      walk(rec.not)
      return
    }
    whenPreds++
    const field = typeof rec.field === "string" ? rec.field : ""
    const val = typeof rec.value === "string" ? rec.value : ""
    if (field.startsWith("opp.") || field.startsWith("opponent.") || val.startsWith("$opp.") || val.startsWith("$opponent.")) {
      oppFields++
    }
  }
  walk(when)
  return { whenPreds, oppFields }
}

interface TreeScaleRow {
  round: number
  totalRules: number
  generalRules: number
  singleRules: number
  whenPreds: number
  oppFields: number
  flagWriters: number
  phases: number
}

async function computeTreeScaleTrajectory(armDir: string): Promise<TreeScaleRow[]> {
  const rows: TreeScaleRow[] = []
  for (let r = 0; r <= ROUNDS; r++) {
    let totalRules = 0
    let generalRules = 0
    let singleRules = 0
    let whenPreds = 0
    let oppFields = 0
    let flagWriters = 0
    let phases = 0
    for (const d of DECKS) {
      const plansDir = join(OUT_DIR, armDir, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index), "plans")
      const files = [
        { path: join(plansDir, `general.r${r}.json`), isGeneral: true },
        ...DECKS.map((s) => ({ path: join(plansDir, `single.${s.index}.r${r}.json`), isGeneral: false })),
      ]
      for (const f of files) {
        if (!existsSync(f.path)) continue
        const plan = JSON.parse(await readFile(f.path, "utf-8")) as PlanFileLike
        const planPhases = Array.isArray(plan.phases) ? plan.phases : []
        phases += planPhases.length
        const allRules: PlanRuleLike[] = [
          ...(Array.isArray(plan.rules) ? plan.rules : []),
          ...planPhases.flatMap((ph) => (Array.isArray(ph.rules) ? ph.rules : [])),
        ]
        totalRules += allRules.length
        if (f.isGeneral) generalRules += allRules.length
        else singleRules += allRules.length
        for (const rule of allRules) {
          const wStats = inspectWhenPreds(rule.when)
          whenPreds += wStats.whenPreds
          oppFields += wStats.oppFields
          if ((Array.isArray(rule.sets) && rule.sets.length > 0) || (Array.isArray(rule.setsTurn) && rule.setsTurn.length > 0)) {
            flagWriters++
          }
        }
      }
    }
    rows.push({ round: r, totalRules, generalRules, singleRules, whenPreds, oppFields, flagWriters, phases })
  }
  return rows
}

interface MetricAdoptionStats {
  armDir: string
  totalUnits: number
  unitsCitingMetrics: number
  postmortemHits: number
  verdictHits: number
}

const METRIC_PHRASE_MARKERS = ["favorable-metric-loss", "unfavorable-metric-win", "mean (W vs L)", "metric-report"] as const

async function computeMetricAdoptionStats(armDir: string): Promise<MetricAdoptionStats> {
  let totalUnits = 0
  let unitsCitingMetrics = 0
  let postmortemHits = 0
  let verdictHits = 0

  for (let r = 1; r <= ROUNDS; r++) {
    for (const d of DECKS) {
      const mSetPath = join(OUT_DIR, armDir, "metrics", MODEL_NAME, ENV_LABEL, String(d.index), `r${r}`, "metric-set.json")
      let metricIds: string[] = []
      if (existsSync(mSetPath)) {
        const ms = JSON.parse(await readFile(mSetPath, "utf-8")) as PlanMetricSetV1
        metricIds = ms.metrics.map((m) => m.id)
      }

      const portDir = join(OUT_DIR, armDir, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index))
      const rSnap = join(portDir, `reflect.reflection.r${r}.json`)
      const rFallback = r === ROUNDS ? join(portDir, "reflect.reflection.json") : rSnap
      const rPath = existsSync(rSnap) ? rSnap : rFallback
      if (!existsSync(rPath)) continue
      totalUnits++

      const refl = JSON.parse(await readFile(rPath, "utf-8")) as {
        predictionPostmortem?: unknown
        ruleVerdicts?: unknown
      }
      const pmText = typeof refl.predictionPostmortem === "string" ? refl.predictionPostmortem : ""
      const rvText = refl.ruleVerdicts !== undefined ? JSON.stringify(refl.ruleVerdicts) : ""

      let unitCited = false
      for (const id of metricIds) {
        if (pmText.includes(id)) {
          postmortemHits++
          unitCited = true
        }
        if (rvText.includes(id)) {
          verdictHits++
          unitCited = true
        }
      }
      if (!unitCited) {
        for (const marker of METRIC_PHRASE_MARKERS) {
          if (pmText.includes(marker) || rvText.includes(marker)) {
            unitCited = true
            break
          }
        }
      }
      if (unitCited) unitsCitingMetrics++
    }
  }

  return { armDir, totalUnits, unitsCitingMetrics, postmortemHits, verdictHits }
}

async function cmdReport(): Promise<void> {
  // 1. r0 parity check
  const r0Parity: Record<string, Record<string, { games: number; wins: number; losses: number; draws: number; winRate: number }>> = {}
  for (const arm of ARMS) {
    r0Parity[arm.dir] = {}
    for (const c of CROSS_CELLS) {
      const p = join(OUT_DIR, arm.dir, "battles", `${MODEL_NAME}@r0__vs__${MODEL_NAME}@r0`, ENV_LABEL, c.id, "summary.json")
      if (existsSync(p)) {
        const s = JSON.parse(await readFile(p, "utf-8")) as { games: number; wins: number; losses: number; draws: number; winRate: number }
        r0Parity[arm.dir]![c.id] = { games: s.games, wins: s.wins, losses: s.losses, draws: s.draws, winRate: s.winRate }
      }
    }
  }

  // 2. Per-arm per-round budgets & metrics
  const armBudgets: Array<{
    armDir: string
    mode: TournamentMetricMode
    proposeTokens: number
    proposeReasoning: number
    proposeCalls: number
    reflectTokens: number
    reflectReasoning: number
    reflectCalls: number
    roundMetrics: Array<{
      round: number
      measuredTotal: number
      totalRecords: number
      avgERank: number | null
      metricSetIds: string[]
    }>
  }> = []

  for (const arm of ARMS) {
    let proposeTokens = 0
    let proposeReasoning = 0
    let proposeCalls = 0
    let reflectTokens = 0
    let reflectReasoning = 0
    let reflectCalls = 0
    const roundMetrics: Array<{ round: number; measuredTotal: number; totalRecords: number; avgERank: number | null; metricSetIds: string[] }> = []

    for (let r = 1; r <= ROUNDS; r++) {
      let rMeasured = 0
      let rTotal = 0
      const eRanks: number[] = []
      const setIds: string[] = []
      for (const d of DECKS) {
        const portDir = join(OUT_DIR, arm.dir, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index))
        const gateRoundDir = join(portDir, "acceptance-gate", `r${r}`)
        const harnessFiles: string[] = []
        if (existsSync(gateRoundDir)) {
          const entries = (await readdir(gateRoundDir)).filter((name) => /^attempt-\d+$/.test(name)).sort()
          for (const entry of entries) {
            const hp = join(gateRoundDir, entry, "reflect.harness.json")
            if (existsSync(hp)) harnessFiles.push(hp)
          }
        }
        if (harnessFiles.length === 0) {
          const hSnap = join(portDir, `reflect.harness.r${r}.json`)
          const hFallback = r === ROUNDS ? join(portDir, "reflect.harness.json") : hSnap
          const hPath = existsSync(hSnap) ? hSnap : hFallback
          if (existsSync(hPath)) harnessFiles.push(hPath)
        }
        for (const hPath of harnessFiles) {
          const raw = JSON.parse(await readFile(hPath, "utf-8")) as HarnessRootLike
          const h = raw.stats ?? raw
          reflectTokens += (h.tokens?.prompt ?? 0) + (h.tokens?.completion ?? 0)
          reflectReasoning += h.tokens?.reasoning ?? 0
          reflectCalls += h.counters?.totalAttempts ?? h.responseEvents?.requests ?? h.turns ?? 0
        }

        const mDir = join(OUT_DIR, arm.dir, "metrics", MODEL_NAME, ENV_LABEL, String(d.index), `r${r}`)
        const pPath = join(mDir, "metric-set.json.propose.json")
        if (existsSync(pPath)) {
          const ps = JSON.parse(await readFile(pPath, "utf-8")) as PlanMetricProposeSidecar
          proposeTokens += ps.usage.totalTokens
          proposeReasoning += ps.usage.reasoningTokens
          proposeCalls += ps.calls
        }
        const repPath = join(mDir, "report", "metric-report.json")
        if (existsSync(repPath)) {
          const rep = JSON.parse(await readFile(repPath, "utf-8")) as PlanMetricReportV1
          rMeasured += rep.coverage.measured
          rTotal += rep.coverage.measured + rep.coverage.unavailable
          if (rep.effectiveRank.value !== null) eRanks.push(rep.effectiveRank.value)
          setIds.push(rep.metricSetId)
        }
      }
      roundMetrics.push({
        round: r,
        measuredTotal: rMeasured,
        totalRecords: rTotal,
        avgERank: eRanks.length > 0 ? eRanks.reduce((a, b) => a + b, 0) / eRanks.length : null,
        metricSetIds: setIds,
      })
    }
    armBudgets.push({
      armDir: arm.dir,
      mode: arm.mode,
      proposeTokens,
      proposeReasoning,
      proposeCalls,
      reflectTokens,
      reflectReasoning,
      reflectCalls,
      roundMetrics,
    })
  }

  // 3. H_main primary r4 comparisons
  const hMainSpecs = [
    { id: "C_r4__vs__A_r4", label: "Arm C r4 vs Arm A r4" },
    { id: "C_r4__vs__B_r4", label: "Arm C r4 vs Arm B r4" },
    { id: "B_r4__vs__A_r4", label: "Arm B r4 vs Arm A r4" },
    { id: "A_r4__vs__r0", label: "Arm A r4 vs Shared r0" },
    { id: "B_r4__vs__r0", label: "Arm B r4 vs Shared r0" },
    { id: "C_r4__vs__r0", label: "Arm C r4 vs Shared r0" },
  ]
  const hMainResults = []
  for (const sp of hMainSpecs) {
    const res = await evalHeldoutPair(join(OUT_DIR, "heldout-measure", "H_main", sp.id), `H_main:${sp.id}`)
    hMainResults.push({ ...sp, ...res })
  }

  // 4. H_traj convergence curves (r1..r4 vs r0)
  const trajRows: Array<{
    round: number
    byArm: Record<string, Awaited<ReturnType<typeof evalHeldoutPair>>>
  }> = []
  for (let r = 1; r <= ROUNDS; r++) {
    const byArm: Record<string, Awaited<ReturnType<typeof evalHeldoutPair>>> = {}
    for (const arm of ARMS) {
      const pairId = `${arm.dir}__r${r}__vs__r0`
      byArm[arm.dir] = await evalHeldoutPair(join(OUT_DIR, "heldout-measure", "H_traj", pairId), `H_traj:${pairId}`)
    }
    trajRows.push({ round: r, byArm })
  }

  // 5. Tree scale trajectories (r0..r4) and process metric adoption stats (r1..r4)
  const treeScaleByArm: Record<string, TreeScaleRow[]> = {}
  const metricAdoptionByArm: Record<string, MetricAdoptionStats> = {}
  for (const arm of ARMS) {
    treeScaleByArm[arm.dir] = await computeTreeScaleTrajectory(arm.dir)
    metricAdoptionByArm[arm.dir] = await computeMetricAdoptionStats(arm.dir)
  }

  // 6. Inspect Arm C r1..r4 metric sets
  const armCSets: Record<string, Array<{ round: number; metricSetId: string; ids: string[] }>> = {}
  for (const d of DECKS) {
    armCSets[`d${d.index}`] = []
    for (let r = 1; r <= ROUNDS; r++) {
      const p = join(OUT_DIR, "arm-c-autonomous", "metrics", MODEL_NAME, ENV_LABEL, String(d.index), `r${r}`, "metric-set.json")
      if (existsSync(p)) {
        const ms = JSON.parse(await readFile(p, "utf-8")) as PlanMetricSetV1
        const propP = `${p}.propose.json`
        const prop = existsSync(propP) ? (JSON.parse(await readFile(propP, "utf-8")) as PlanMetricProposeSidecar) : null
        armCSets[`d${d.index}`]!.push({
          round: r,
          metricSetId: prop?.metricSetId ?? "-",
          ids: ms.metrics.map((m) => m.id),
        })
      }
    }
  }

  // 7. P1 acceptance gate reports (gate-report.r1..r4.json)
  interface GateAttemptReportLike {
    gateAttempt: number
    status: string
    verdict?: { mirrorScoreRate?: number; meanCrossDelta?: number | null; combinedScoreRate?: number }
  }
  interface GateReportFileLike {
    round: number
    decision: string
    acceptedAttempt: number | null
    attempts?: GateAttemptReportLike[]
  }
  const acceptanceGateByArm: Record<
    string,
    {
      armDir: string
      totalUnits: number
      acceptedAttempt1: number
      acceptedAttempt2: number
      keepParentCount: number
      totalRejections: number
      units: Array<{
        deckIndex: number
        round: number
        decision: string
        acceptedAttempt: number | null
        attempts: Array<{ gateAttempt: number; status: string; mirrorScoreRate: number | null; meanCrossDelta: number | null; combinedScoreRate: number | null }>
      }>
    }
  > = {}
  for (const arm of ARMS) {
    let acceptedAttempt1 = 0
    let acceptedAttempt2 = 0
    let keepParentCount = 0
    let totalRejections = 0
    const units: Array<{
      deckIndex: number
      round: number
      decision: string
      acceptedAttempt: number | null
      attempts: Array<{ gateAttempt: number; status: string; mirrorScoreRate: number | null; meanCrossDelta: number | null; combinedScoreRate: number | null }>
    }> = []
    for (let r = 1; r <= ROUNDS; r++) {
      for (const d of DECKS) {
        const gp = join(OUT_DIR, arm.dir, "portfolios", MODEL_NAME, ENV_LABEL, String(d.index), `gate-report.r${r}.json`)
        if (!existsSync(gp)) continue
        const rep = JSON.parse(await readFile(gp, "utf-8")) as GateReportFileLike
        const attempts = (rep.attempts ?? []).map((a) => ({
          gateAttempt: a.gateAttempt,
          status: a.status,
          mirrorScoreRate: a.verdict?.mirrorScoreRate ?? null,
          meanCrossDelta: a.verdict?.meanCrossDelta ?? null,
          combinedScoreRate: a.verdict?.combinedScoreRate ?? null,
        }))
        totalRejections += attempts.filter((a) => a.status === "rejected").length
        if (rep.decision === "keep-parent") keepParentCount++
        else if (rep.decision === "accepted" && rep.acceptedAttempt === 1) acceptedAttempt1++
        else if (rep.decision === "accepted" && (rep.acceptedAttempt ?? 0) >= 2) acceptedAttempt2++
        units.push({ deckIndex: d.index, round: r, decision: rep.decision, acceptedAttempt: rep.acceptedAttempt, attempts })
      }
    }
    acceptanceGateByArm[arm.dir] = {
      armDir: arm.dir,
      totalUnits: units.length,
      acceptedAttempt1,
      acceptedAttempt2,
      keepParentCount,
      totalRejections,
      units,
    }
  }

  // 8. Per-cell H_main r4 vs r0 breakdown
  const hMainCellsVsR0: Record<string, Record<string, { games: number; wins: number; losses: number; draws: number; scoreRate: number }>> = {}
  for (const spId of ["A_r4__vs__r0", "B_r4__vs__r0", "C_r4__vs__r0"]) {
    hMainCellsVsR0[spId] = {}
    for (const c of CROSS_CELLS) {
      const sp = join(OUT_DIR, "heldout-measure", "H_main", spId, c.id, "summary.json")
      if (!existsSync(sp)) continue
      const s = JSON.parse(await readFile(sp, "utf-8")) as { games: number; wins: number; losses: number; draws: number }
      hMainCellsVsR0[spId]![c.id] = {
        games: s.games,
        wins: s.wins,
        losses: s.losses,
        draws: s.draws,
        scoreRate: s.games > 0 ? (s.wins + 0.5 * s.draws) / s.games : 0,
      }
    }
  }

  const summaryJson = {
    outRel: OUT_REL,
    model: MODEL_NAME,
    gameVersion: GAME_VERSION,
    rounds: ROUNDS,
    decks: DECKS,
    r0Parity,
    armBudgets,
    hMainResults,
    hMainCellsVsR0,
    trajRows,
    treeScaleByArm,
    metricAdoptionByArm,
    acceptanceGateByArm,
    armCSets,
  }
  await writeJson(join(OUT_DIR, "p0bp1-verify-r4-summary.json"), summaryJson)

  const fmtPct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
  const fmtDiff = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(3)}`)
  const fmtCi = (ci: { lower: number; upper: number } | null) => (ci === null ? "n/a" : `[${ci.lower.toFixed(3)}, ${ci.upper.toFixed(3)}]`)

  const md: string[] = [
    `# P0B + P1 4 轮受控验证报告（\`${MODEL_NAME}\`, \`${GAME_VERSION}\`, ${DECKS.length} 卡组）`,
    "",
    "## 1. H_main 末代（r4）主要对照结果（同 seed 双座位对称配对，每对 384 局 / 192 clusters）",
    "",
    "| 对位 (A vs B) | 局数 / 簇数 | A 得分率 | 平均分差 Δ(A-B) | 95% `seedCluster` CI | 半宽 ± | 双侧 p |",
    "| --- | :---: | :---: | :---: | --- | :---: | :---: |",
    ...hMainResults.map(
      (r) =>
        `| **${r.label}** | ${r.games} / ${r.clusters} | ${fmtPct(r.scoreRateA)} | ${fmtDiff(r.meanDiff)} | ${fmtCi(r.ci95)} | ${r.halfWidth === null ? "n/a" : `±${r.halfWidth.toFixed(3)}`} | ${r.pValue === null ? "n/a" : r.pValue.toFixed(3)} |`,
    ),
    "",
    "## 2. H_traj 代际演化轨迹（r1..r4 对共享 r0，每点 96 局 / 48 clusters）",
    "",
    "| 代次 | Arm A (`outcome`) 胜率 / Δ | Arm B (`fixed`) 胜率 / Δ | Arm C (`autonomous`) 胜率 / Δ |",
    "| :---: | --- | --- | --- |",
    ...trajRows.map((row) => {
      const cell = (dir: string) => {
        const x = row.byArm[dir]!
        return `${fmtPct(x.scoreRateA)} (${fmtDiff(x.meanDiff)}, p=${x.pValue === null ? "n/a" : x.pValue.toFixed(2)})`
      }
      return `| r${row.round} | ${cell("arm-a-outcome")} | ${cell("arm-b-fixed")} | ${cell("arm-c-autonomous")} |`
    }),
    "",
    "## 3. 决策树规模变化轨迹（r0..r4，3 套卡组 / 12 份计划合计）",
    "",
    "| 臂 | 代次 | 总规则 | general | single | when 条件 | opp 条件 | 旗标写手 (`sets`/`setsTurn`) | phases |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...ARMS.flatMap((arm) =>
      (treeScaleByArm[arm.dir] ?? []).map(
        (s) =>
          `| ${arm.dir} | r${s.round} | ${s.totalRules} | ${s.generalRules} | ${s.singleRules} | ${s.whenPreds} | ${s.oppFields} | ${s.flagWriters} | ${s.phases} |`,
      ),
    ),
    "",
    "## 4. 过程指标覆盖率、引用率与 LLM Token 预算（r1..r4 累计）",
    "",
    "| 臂 | `metric-propose` | `reflect` | 合计 tokens | 指标覆盖 | 平均 eRank | 指标引用单元 | postmortem 命中 | verdict 命中 |",
    "| --- | --- | --- | ---: | :---: | :---: | :---: | :---: | :---: |",
    ...armBudgets.map((b) => {
      const mSum = b.roundMetrics.reduce((s, x) => s + x.measuredTotal, 0)
      const tSum = b.roundMetrics.reduce((s, x) => s + x.totalRecords, 0)
      const eVals = b.roundMetrics.map((x) => x.avgERank).filter((v): v is number => v !== null)
      const eAvg = eVals.length > 0 ? (eVals.reduce((x, y) => x + y, 0) / eVals.length).toFixed(2) : "n/a"
      const cov = tSum > 0 ? `${mSum}/${tSum} (${((mSum / tSum) * 100).toFixed(1)}%)` : "0/0"
      const ad = metricAdoptionByArm[b.armDir]!
      return `| ${b.armDir} | ${b.proposeCalls}c / ${b.proposeTokens} (r=${b.proposeReasoning}) | ${b.reflectCalls}c / ${b.reflectTokens} (r=${b.reflectReasoning}) | ${b.proposeTokens + b.reflectTokens} | ${cov} | ${eAvg} | ${ad.unitsCitingMetrics}/${ad.totalUnits} | ${ad.postmortemHits} | ${ad.verdictHits} |`
    }),
    "",
    "## 5. P1 接受闸统计（`gate-report.r1..r4.json`）",
    "",
    "| 臂 | 总单元 | 首次通过 | 重试通过 | `keep-parent` 顺延 | 闸拦截拒收次数 |",
    "| --- | :---: | :---: | :---: | :---: | :---: |",
    ...ARMS.map((arm) => {
      const g = acceptanceGateByArm[arm.dir]!
      return `| ${arm.dir} | ${g.totalUnits} | ${g.acceptedAttempt1} | ${g.acceptedAttempt2} | ${g.keepParentCount} | ${g.totalRejections} |`
    }),
    "",
    "## 6. H_main (`r4 vs r0`) 逐格得分率明细（每格 64 局）",
    "",
    "| 对位组合 | `0-vs-1` | `0-vs-2` | `1-vs-0` | `1-vs-2` | `2-vs-0` | `2-vs-1` |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...["A_r4__vs__r0", "B_r4__vs__r0", "C_r4__vs__r0"].map((spId) => {
      const cells = hMainCellsVsR0[spId] ?? {}
      const fmtCell = (cid: string) => {
        const c = cells[cid]
        return c ? `${(c.scoreRate * 100).toFixed(1)}% (${c.wins}W/${c.losses}L/${c.draws}D)` : "n/a"
      }
      return `| **${spId}** | ${fmtCell("0-vs-1")} | ${fmtCell("0-vs-2")} | ${fmtCell("1-vs-0")} | ${fmtCell("1-vs-2")} | ${fmtCell("2-vs-0")} | ${fmtCell("2-vs-1")} |`
    }),
  ]

  await writeFile(join(OUT_DIR, "p0bp1-verify-r4-summary.md"), `${md.join("\n")}\n`, "utf-8")
  console.log(`OK: wrote ${join(OUT_REL, "p0bp1-verify-r4-summary.md")} and p0bp1-verify-r4-summary.json`)
}

const cmd = process.argv[2]
if (cmd === "prepare") await cmdPrepare()
else if (cmd === "run-arm") {
  const armArg = process.argv[3]
  if (!armArg) throw new Error("usage: run-arm <arm-a-outcome|arm-b-fixed|arm-c-autonomous>")
  await cmdRunArm(armArg)
} else if (cmd === "measure") await cmdMeasure()
else if (cmd === "measure-mirror") await cmdMeasureMirror()
else if (cmd === "report") await cmdReport()
else {
  console.error("usage: metric-p0bp1-verify-deepseek-r4-20261202.ts <prepare|run-arm|measure|measure-mirror|report>")
  process.exit(1)
}
