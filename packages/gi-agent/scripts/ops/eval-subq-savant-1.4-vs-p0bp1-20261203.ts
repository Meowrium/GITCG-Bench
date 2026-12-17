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
 * `subq-savant-1.4` 端到端评测（P0B + P1 决策树管线，own-r0 起点），与冻结基线
 * `metric-p0bp1-verify-deepseek-r4-20261202`（deepseek-flash / v4.0.0 / 三参照臂）做
 * 零 LLM 对战对照。
 *
 * 与基线批次的严格对齐项（全部写进 tournament.json，可在产物里自证）：
 * - 环境：label `v4.0` / gameVersion `v4.0.0` / 3 套卡组（索引 0/1/2 顺序不可变）；
 * - 进化：gamesPerCell 4、rounds 4、evidenceScope own-generations、seedBase 20261202、
 *   gameArchive.stateLogSample 1、concurrency 4、llmConcurrency 2、reflectTurns 10、
 *   strategyForm v1、optionSequences off、traceSignatures lean、evidenceMaxGroups 4、
 *   evidenceMaxGamesPerGroup 16、reflectCompressionPrompt off、P1 接受闸同参数；
 * - 唯一有意偏离：`metricMode`（本批 autonomous，对齐基线最强臂 Arm C）。
 *
 * 供应商硬约束（https://docs.subq.ai/endpoints/chat-completions-api/）：SubQ Savant 固定
 * `temperature: 1`，其它值 400 `unsupported_value`；推理不可关闭，只接受
 * `reasoning_effort` low|high|max。故 tournament.json 的 models[0] 显式声明
 * `temperature: 1`（`--temperature` 透传链见 tournament-config.ts / model-tournament.ts）。
 *
 * 用法（`packages/gi-agent` 目录内，`NODE_ENV` 保持未设置）：
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts prepare
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts author
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts run
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts measure
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts measure-mirror
 *   pnpm exec gnx scripts/ops/eval-subq-savant-1.4-vs-p0bp1-20261203.ts report
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { appendFile, copyFile, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises"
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

// ── 实验参数（与 P0B+P1 基线批次对齐；改动即口径断点） ───────────────────
const NEW_MODEL = "subq-savant-1.4"
const NEW_MODEL_KEY_ENV = "SUBA_API_KEY"
const NEW_MODEL_BASE_URL = "https://api.subq.ai/v1"
const NEW_MODEL_TEMPERATURE = 1
const NEW_MODEL_THINKING_EFFORT = "high"
const METRIC_MODE: TournamentMetricMode = "autonomous"

const OUT_REL = "output/eval-subq-savant-1.4-vs-p0bp1-20261203"
const OUT_DIR = resolve(GI_ROOT, OUT_REL)

const BASELINE_REL = "output/metric-p0bp1-verify-deepseek-r4-20261202"
const BASE_MODEL = "deepseek-flash"
const ENV_LABEL = "v4.0"
const GAME_VERSION = "v4.0.0"
const FROZEN_AT = "2026-12-03T04:00:00.000Z"
const ROUNDS = 4
const GAMES_PER_CELL = 4
const REFLECT_TURNS = 10
const SEED_BASE = 20261202

const H_MAIN_SEED_START = 29_000_000
const H_MAIN_SEED_COUNT = 32
const H_MIRROR_SEED_START = 29_200_000
const H_MIRROR_SEED_COUNT = 64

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

function cfgRel(): string {
  return `${OUT_REL}/tournament.json`
}

function portfolioDir(deckIndex: number): string {
  return join(OUT_DIR, "portfolios", NEW_MODEL, ENV_LABEL, String(deckIndex))
}

function newManifest(deckIndex: number, round: number): string {
  return join(portfolioDir(deckIndex), `portfolio.r${round}.json`)
}

function baselineManifest(arm: string, deckIndex: number, round: number): string {
  return resolve(GI_ROOT, BASELINE_REL, arm, "portfolios", BASE_MODEL, ENV_LABEL, String(deckIndex), `portfolio.r${round}.json`)
}

// ── prepare ─────────────────────────────────────────────────────────────

async function cmdPrepare(): Promise<void> {
  await mkdir(OUT_DIR, { recursive: true })
  const scheduleSpecs = enumerateSchedule({
    models: [NEW_MODEL],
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

  // H1 heldout：评测专用种子（H_main 异卡组 + H_mirror 同卡组镜像）。
  // 与 V/E 世代池不重叠，绝不参与 battle/evolve（只由 measure* 子命令消费）。
  const hMainSeeds = range(H_MAIN_SEED_START, H_MAIN_SEED_COUNT)
  const hMirrorSeeds = range(H_MIRROR_SEED_START, H_MIRROR_SEED_COUNT)
  const hAllSeeds = [...hMainSeeds, ...hMirrorSeeds]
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

  await writeJson(join(OUT_DIR, "seed-pools.json"), seedPoolsObj)
  await writeJson(join(OUT_DIR, "seed-clusters.json"), {
    schema: "seed-clusters/1",
    clusters: allClusterSeeds.map((s) => ({ id: `seed:${s}`, seeds: [s] })),
  })

  const configObj = {
    models: [
      {
        name: NEW_MODEL,
        baseUrl: NEW_MODEL_BASE_URL,
        model: NEW_MODEL,
        apiKeyEnv: NEW_MODEL_KEY_ENV,
        // 任务口径：maxTokens / reflectMaxTokens 不设置（走 CLI 缺省 65536）
        thinkingEffort: NEW_MODEL_THINKING_EFFORT,
        concurrency: 2,
        // SubQ Savant 固定 temperature=1（其它值 400 unsupported_value）
        temperature: NEW_MODEL_TEMPERATURE,
      },
    ],
    environments: [{ label: ENV_LABEL, gameVersion: GAME_VERSION, decks: DECKS.map((d) => d.code) }],
    gamesPerCell: GAMES_PER_CELL,
    rounds: ROUNDS,
    evidenceScope: "own-generations",
    seedBase: SEED_BASE,
    outRoot: OUT_REL,
    gameArchive: { stateLogSample: 1 },
    concurrency: 4,
    llmConcurrency: 2,
    reflectTurns: REFLECT_TURNS,
    strategyForm: "v1",
    optionSequences: "off",
    traceSignatures: "lean",
    evidenceMaxGroups: 4,
    evidenceMaxGamesPerGroup: 16,
    metricMode: METRIC_MODE,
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
    seedPoolsFile: `${OUT_REL}/seed-pools.json`,
    seedClusterFile: `${OUT_REL}/seed-clusters.json`,
  }

  const resolved = resolveTournamentConfig(configObj)
  const schedErrors = seedPoolsScheduleErrors({
    seedPools: parsedPools.config,
    config: resolved.config,
    envs: resolved.envs,
    batchCountByRound,
  })
  if (schedErrors.length > 0) {
    throw new Error(`seedPoolsScheduleErrors:\n${schedErrors.join("\n")}`)
  }

  await writeJson(join(OUT_DIR, "tournament.json"), configObj)

  // own-r0 起点：author 会话必须真的跑（不得像 shared-r0 批次那样预置 done）。
  const statePath = join(OUT_DIR, "state.json")
  const state = await loadState(statePath, cfgRel())
  await saveState(statePath, state)

  console.log(
    `OK: prepared own-r0 ${ROUNDS}-round eval at ${OUT_REL} `
      + `(decks=${DECKS.length}, rounds=${ROUNDS}, batches=${[...batchCountByRound.entries()].map(([r, c]) => `r${r}:${c}`).join(",")}, `
      + `metricMode=${METRIC_MODE}, H_main=${H_MAIN_SEED_COUNT}, H_mirror=${H_MIRROR_SEED_COUNT})`,
  )
}

// ── 子进程封装 ───────────────────────────────────────────────────────────

interface SubprocessResult {
  readonly code: number
  readonly outputTail: string
}

function spawnNode(args: readonly string[], extraEnv: Record<string, string> = {}): Promise<SubprocessResult> {
  return new Promise((res) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...extraEnv }
    delete childEnv.NODE_ENV
    const child = spawn(process.execPath, ["--import", import.meta.resolve("@gi-tcg/config/preload"), ...args], {
      cwd: GI_ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })
    let combined = ""
    const collect = (chunk: unknown): void => {
      const s = String(chunk)
      combined += s
      if (combined.length > 24_000) combined = combined.slice(-16_000)
      process.stdout.write(s)
    }
    child.stdout.on("data", collect)
    child.stderr.on("data", collect)
    child.on("close", (code) => {
      res({ code: code ?? 1, outputTail: combined.slice(-2000) })
    })
  })
}

function runTournamentSubprocess(subcmd: "author" | "battle" | "evolve", round: number | null, extraEnv: Record<string, string>): Promise<SubprocessResult> {
  const args = ["scripts/ops/model-tournament.ts", cfgRel(), subcmd]
  if (round !== null) args.push("--round", String(round))
  return spawnNode(args, extraEnv)
}

function runBatchProcess(configPath: string): Promise<void> {
  return spawnNode(["src/runtime/plan-oneshot/cli/run-plan-batch.ts", configPath]).then((r) => {
    if (r.code !== 0) {
      throw new Error(`run-plan-batch failed (code=${r.code}) for ${configPath}:\n${r.outputTail}`)
    }
  })
}

function loadNewModelKeyFromDotEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  const envPath = join(GI_ROOT, ".env")
  if (!existsSync(envPath)) return out
  for (const line of readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim())
    if (!m) continue
    const [, key, raw] = m
    if (key !== NEW_MODEL_KEY_ENV || !raw) continue
    out[key] = raw.replace(/^["']|["']$/g, "")
  }
  return out
}

/**
 * author/reflect 子进程的固定注入：
 * - `GI_TCG_AUTHOR_ASSETS=repository`：牌表详情走本地 `packages/data` 源码，不打
 *   `static-data.piovium.org`。2026-12-03 实测该服务的 `/api/v4/**` 全部 404
 *   （`/api/v5/data/latest/CHS/all` 才 200），v4 路由下线导致 assets-manager 的
 *   `prepareForSync()` 在 `{data}` 为 undefined 时抛 `t is not iterable`。该开关是
 *   仓库内置的离线路径（`run-plan-author.ts:521` / `run-plan-reflect.ts:2076`，
 *   单测 `repository-author-assets.test.ts` 覆盖），并要求显式 `--game-version`。
 */
const BASE_EXTRA_ENV: Readonly<Record<string, string>> = { GI_TCG_AUTHOR_ASSETS: "repository" }

function subprocessEnv(): Record<string, string> {
  return { ...BASE_EXTRA_ENV, ...loadNewModelKeyFromDotEnv() }
}

// ── author（own-r0） ─────────────────────────────────────────────────────

async function cmdAuthor(): Promise<void> {
  const extraEnv = subprocessEnv()
  if (!process.env[NEW_MODEL_KEY_ENV] && !extraEnv[NEW_MODEL_KEY_ENV]) {
    throw new Error(`${NEW_MODEL_KEY_ENV} missing in process env and .env`)
  }
  const t0 = Date.now()
  const res = await runTournamentSubprocess("author", null, extraEnv)
  await appendFile(
    join(OUT_DIR, "driver-log.jsonl"),
    `${JSON.stringify({ ts: new Date().toISOString(), step: "author", code: res.code, wallMs: Date.now() - t0 })}\n`,
  )
  if (res.code !== 0) {
    throw new Error(`author failed (code=${res.code}):\n${res.outputTail}`)
  }
  for (const d of DECKS) {
    const manifest = newManifest(d.index, 0)
    if (!existsSync(manifest)) throw new Error(`author 未产出 r0 manifest：${manifest}`)
    await loadPortfolioWithValidation(manifest)
  }
  console.log(`OK: author 完成并通过 portfolio.r0.json 校验（${OUT_REL}）`)
}

// ── 训练循环：r=0..3 battle → evolve(r+1) ────────────────────────────────

async function snapshotRoundSidecars(round: number): Promise<void> {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["reflect.harness.json", `reflect.harness.r${round}.json`],
    ["reflect.reflection.json", `reflect.reflection.r${round}.json`],
    ["reflect.reasoning.jsonl", `reflect.reasoning.r${round}.jsonl`],
    ["reflect.transcript.jsonl", `reflect.transcript.r${round}.jsonl`],
    ["reflect.prompt.txt", `reflect.prompt.r${round}.txt`],
  ]
  for (const d of DECKS) {
    const dir = portfolioDir(d.index)
    for (const [srcName, dstName] of pairs) {
      const src = join(dir, srcName)
      const dst = join(dir, dstName)
      if (!existsSync(dst) && existsSync(src)) {
        await copyFile(src, dst)
      }
    }
  }
}

async function cleanupUnacceptedRoundArtifacts(round: number): Promise<void> {
  const statePath = join(OUT_DIR, "state.json")
  const state = existsSync(statePath)
    ? (JSON.parse(await readFile(statePath, "utf-8")) as { done?: Record<string, boolean> })
    : null
  const done = state?.done ?? {}

  for (const d of DECKS) {
    const evolveKey = `evolve|${NEW_MODEL}|${ENV_LABEL}|${d.index}|r${round}`
    if (done[evolveKey] === true) continue

    const dir = portfolioDir(d.index)
    const manifestR = join(dir, `portfolio.r${round}.json`)
    if (existsSync(manifestR)) {
      console.log(`[cleanup] removing unaccepted ${manifestR} and rolling portfolio.json back to r${round - 1}`)
      await unlink(manifestR)
    }
    const planFiles = [
      join(dir, "plans", `general.r${round}.json`),
      ...DECKS.map((s) => join(dir, "plans", `single.${s.index}.r${round}.json`)),
    ]
    for (const pf of planFiles) {
      if (existsSync(pf)) await unlink(pf)
    }
    const prevManifest = join(dir, `portfolio.r${round - 1}.json`)
    if (existsSync(prevManifest)) {
      await copyFile(prevManifest, join(dir, "portfolio.json"))
    }
  }
}

async function isRoundEvolveDone(round: number): Promise<boolean> {
  const statePath = join(OUT_DIR, "state.json")
  if (!existsSync(statePath)) return false
  const state = JSON.parse(await readFile(statePath, "utf-8")) as { done?: Record<string, boolean> }
  const done = state.done ?? {}
  return DECKS.every((d) => done[`evolve|${NEW_MODEL}|${ENV_LABEL}|${d.index}|r${round}`] === true)
}

async function cmdRun(): Promise<void> {
  const extraEnv = subprocessEnv()
  if (!process.env[NEW_MODEL_KEY_ENV] && !extraEnv[NEW_MODEL_KEY_ENV]) {
    throw new Error(`${NEW_MODEL_KEY_ENV} missing in process env and .env`)
  }
  const logPath = join(OUT_DIR, "driver-log.jsonl")

  for (let r = 0; r < ROUNDS; r++) {
    const tBattle = Date.now()
    console.log(`=== Round ${r} battle ===`)
    const bRes = await runTournamentSubprocess("battle", r, extraEnv)
    await appendFile(
      logPath,
      `${JSON.stringify({ ts: new Date().toISOString(), step: "battle", round: r, code: bRes.code, wallMs: Date.now() - tBattle })}\n`,
    )
    if (bRes.code !== 0) {
      throw new Error(`battle --round ${r} failed (code=${bRes.code}):\n${bRes.outputTail}`)
    }

    const evolveRound = r + 1
    if (await isRoundEvolveDone(evolveRound)) {
      await snapshotRoundSidecars(evolveRound)
      console.log(`=== Round ${evolveRound} evolve already done, skipping ===`)
      continue
    }
    let evolveOk = false
    let attemptsUsed = 0
    const maxDriverAttempts = 5
    for (let attempt = 1; attempt <= maxDriverAttempts; attempt++) {
      attemptsUsed = attempt
      await cleanupUnacceptedRoundArtifacts(evolveRound)
      const tEvolve = Date.now()
      console.log(`=== Round ${evolveRound} evolve (driver attempt ${attempt}/${maxDriverAttempts}) ===`)
      const eRes = await runTournamentSubprocess("evolve", evolveRound, extraEnv)
      await appendFile(
        logPath,
        `${JSON.stringify({ ts: new Date().toISOString(), step: "evolve", round: evolveRound, attempt, code: eRes.code, wallMs: Date.now() - tEvolve })}\n`,
      )
      if (eRes.code === 0) {
        evolveOk = true
        break
      }
      console.warn(`evolve --round ${evolveRound} attempt ${attempt} exited ${eRes.code}`)
    }
    if (!evolveOk) {
      throw new Error(`evolve --round ${evolveRound} failed after ${attemptsUsed} driver attempts`)
    }
    await snapshotRoundSidecars(evolveRound)
    console.log(`snapshotted r${evolveRound} reflect sidecars cleanly`)
  }
  console.log(`OK: completed r0..r${ROUNDS} cleanly`)
}

// ── 零 LLM 评测矩阵 ─────────────────────────────────────────────────────

interface PairSpec {
  readonly pairId: string
  readonly aLabel: string
  readonly bLabel: string
  readonly portfolioA: (deckIndex: number) => string
  readonly portfolioB: (deckIndex: number) => string
}

const PAIRS: readonly PairSpec[] = [
  {
    pairId: "new_r4__vs__c_r4",
    aLabel: `${NEW_MODEL} r4`,
    bLabel: `${BASE_MODEL} Arm C r4`,
    portfolioA: (d) => newManifest(d, ROUNDS),
    portfolioB: (d) => baselineManifest("arm-c-autonomous", d, ROUNDS),
  },
  {
    pairId: "new_r4__vs__b_r4",
    aLabel: `${NEW_MODEL} r4`,
    bLabel: `${BASE_MODEL} Arm B r4`,
    portfolioA: (d) => newManifest(d, ROUNDS),
    portfolioB: (d) => baselineManifest("arm-b-fixed", d, ROUNDS),
  },
  {
    pairId: "new_r4__vs__a_r4",
    aLabel: `${NEW_MODEL} r4`,
    bLabel: `${BASE_MODEL} Arm A r4`,
    portfolioA: (d) => newManifest(d, ROUNDS),
    portfolioB: (d) => baselineManifest("arm-a-outcome", d, ROUNDS),
  },
  {
    pairId: "new_r4__vs__shared_r0",
    aLabel: `${NEW_MODEL} r4`,
    bLabel: `Shared r0 (${BASE_MODEL})`,
    portfolioA: (d) => newManifest(d, ROUNDS),
    portfolioB: (d) => baselineManifest("arm-c-autonomous", d, 0),
  },
  {
    pairId: "new_r4__vs__new_r0",
    aLabel: `${NEW_MODEL} r4`,
    bLabel: `${NEW_MODEL} r0`,
    portfolioA: (d) => newManifest(d, ROUNDS),
    portfolioB: (d) => newManifest(d, 0),
  },
  {
    pairId: "new_r0__vs__shared_r0",
    aLabel: `${NEW_MODEL} r0`,
    bLabel: `Shared r0 (${BASE_MODEL})`,
    portfolioA: (d) => newManifest(d, 0),
    portfolioB: (d) => baselineManifest("arm-c-autonomous", d, 0),
  },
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

interface MeasureTask {
  readonly pairId: string
  readonly poolTag: "H_main" | "H_mirror"
  readonly di: 0 | 1 | 2
  readonly dj: 0 | 1 | 2
  readonly cellId: string
  readonly seeds: readonly number[]
  readonly portfolioA: string
  readonly portfolioB: string
  readonly oppDeckCode: string
  readonly cellDir: string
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

async function assertManifests(): Promise<void> {
  for (const d of DECKS) {
    for (const r of [0, ROUNDS]) {
      const p = newManifest(d.index, r)
      if (!existsSync(p)) throw new Error(`missing ${NEW_MODEL} r${r} manifest: ${p}`)
    }
  }
  for (const arm of ["arm-a-outcome", "arm-b-fixed", "arm-c-autonomous"]) {
    for (const d of DECKS) {
      for (const r of [0, ROUNDS]) {
        const p = baselineManifest(arm, d.index, r)
        if (!existsSync(p)) throw new Error(`missing baseline manifest: ${p}`)
      }
    }
  }
}

async function readSeedPoolsMeta(): Promise<{ deriveVersion: number; frozenAt: string }> {
  return JSON.parse(await readFile(join(OUT_DIR, "seed-pools.json"), "utf-8")) as { deriveVersion: number; frozenAt: string }
}

function buildTasks(poolTag: "H_main" | "H_mirror", cells: readonly CellSpec[], seeds: readonly number[]): MeasureTask[] {
  const tasks: MeasureTask[] = []
  for (const spec of PAIRS) {
    for (const c of cells) {
      tasks.push({
        pairId: spec.pairId,
        poolTag,
        di: c.di,
        dj: c.dj,
        cellId: c.id,
        seeds,
        portfolioA: spec.portfolioA(c.di),
        portfolioB: spec.portfolioB(c.dj),
        oppDeckCode: c.oppDeckCode,
        cellDir: join(OUT_DIR, "heldout-measure", poolTag, spec.pairId, c.id),
      })
    }
  }
  return tasks
}

async function runMeasureTasks(tasks: readonly MeasureTask[], poolId: string): Promise<void> {
  const seedPools = await readSeedPoolsMeta()
  let completed = 0
  await runPoolConcurrent(tasks, 4, async (task) => {
    const expectedGames = task.seeds.length * 2
    const summaryPath = join(task.cellDir, "summary.json")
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
    if (completed % 12 === 0 || completed === tasks.length) {
      console.log(`[${poolId}] progress ${completed}/${tasks.length} batches`)
    }
  })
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

interface CellEval {
  games: number
  clusters: number
  wins: number
  losses: number
  draws: number
  avgRounds: number | null
  scoreRateA: number | null
  meanDiff: number | null
  ci95: { lower: number; upper: number } | null
  halfWidth: number | null
  pValue: number | null
}

async function evalCells(pairDir: string, cells: readonly CellSpec[], seedKey: string): Promise<CellEval> {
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
        computeEstimate: (sampled) => (sampled.length > 0 ? sampled.reduce((s, x) => s + x.diff, 0) / sampled.length : null),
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

async function cmdMeasure(): Promise<void> {
  await assertManifests()
  const tasks = buildTasks("H_main", CROSS_CELLS, range(H_MAIN_SEED_START, H_MAIN_SEED_COUNT))
  await runMeasureTasks(tasks, "H1")
  console.log(`OK: H_main measurement complete (${tasks.length} batches)`)
}

async function cmdMeasureMirror(): Promise<void> {
  await assertManifests()
  const tasks = buildTasks("H_mirror", MIRROR_CELLS, range(H_MIRROR_SEED_START, H_MIRROR_SEED_COUNT))
  await runMeasureTasks(tasks, "H_mirror")
  console.log(`OK: H_mirror measurement complete (${tasks.length} batches)`)
}

// ── report ─────────────────────────────────────────────────────────────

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

async function computeTreeScale(): Promise<TreeScaleRow[]> {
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
      const plansDir = join(portfolioDir(d.index), "plans")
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

interface GateAttemptLike {
  gateAttempt: number
  status: string
  verdict?: { mirrorScoreRate?: number; meanCrossDelta?: number | null; combinedScoreRate?: number }
}

interface GateReportLike {
  round: number
  decision: string
  acceptedAttempt: number | null
  attempts?: GateAttemptLike[]
}

interface GateStats {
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

async function computeGateStats(): Promise<GateStats> {
  let acceptedAttempt1 = 0
  let acceptedAttempt2 = 0
  let keepParentCount = 0
  let totalRejections = 0
  const units: GateStats["units"] = []
  for (let r = 1; r <= ROUNDS; r++) {
    for (const d of DECKS) {
      const gp = join(portfolioDir(d.index), `gate-report.r${r}.json`)
      if (!existsSync(gp)) continue
      const rep = JSON.parse(await readFile(gp, "utf-8")) as GateReportLike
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
  return { totalUnits: units.length, acceptedAttempt1, acceptedAttempt2, keepParentCount, totalRejections, units }
}

interface UsageTotals {
  prompt: number
  completion: number
  reasoning: number
  cached: number
  calls: number
  unavailable: number
}

interface HarnessLike {
  tokens?: { prompt?: number | null; completion?: number | null; reasoning?: number | null; cached?: number | null; available?: boolean }
  counters?: { totalAttempts?: number }
  responseEvents?: { requests?: number }
}

function emptyUsage(): UsageTotals {
  return { prompt: 0, completion: 0, reasoning: 0, cached: 0, calls: 0, unavailable: 0 }
}

function addHarnessUsage(into: UsageTotals, raw: unknown): void {
  const h = raw as HarnessLike
  const tokens = h.tokens
  if (!tokens || tokens.available === false) into.unavailable++
  into.prompt += tokens?.prompt ?? 0
  into.completion += tokens?.completion ?? 0
  into.reasoning += tokens?.reasoning ?? 0
  into.cached += tokens?.cached ?? 0
  into.calls += h.counters?.totalAttempts ?? h.responseEvents?.requests ?? 0
}

interface AuthorCallStats {
  /** candidate 模式 one-shot 起草的响应条数（`*.drafts.jsonl` 记录数；含 repair 轮） */
  draftResponses: number
  /** 候选评审旁档数量（每个成功单元一份；评审本身是 1..2 次 LLM 调用） */
  candidateReviews: number
  /** 起草提示词字节数合计（token 估算用；该路径不落 harness 边车） */
  promptChars: number
}

async function computeAuthorCallStats(): Promise<AuthorCallStats> {
  let draftResponses = 0
  let candidateReviews = 0
  let promptChars = 0
  const dir = join(OUT_DIR, "plans", NEW_MODEL, ENV_LABEL)
  if (!existsSync(dir)) return { draftResponses, candidateReviews, promptChars }
  for (const name of await readdir(dir)) {
    if (name.endsWith(".drafts.jsonl")) {
      const text = await readFile(join(dir, name), "utf-8")
      draftResponses += text.split(/\r?\n/).filter((line) => line.trim() !== "").length
    } else if (name.endsWith(".prompt.txt")) {
      promptChars += (await readFile(join(dir, name), "utf-8")).length
    } else if (name.endsWith(".candidate-review.json")) {
      candidateReviews++
    }
  }
  return { draftResponses, candidateReviews, promptChars }
}

async function computeUsage(): Promise<{
  authorCompose: UsageTotals
  reflect: UsageTotals
  propose: UsageTotals
  authorCalls: AuthorCallStats
}> {
  const authorCompose = emptyUsage()
  const reflect = emptyUsage()
  const propose = emptyUsage()

  for (const d of DECKS) {
    const dir = portfolioDir(d.index)
    const composeHarness = join(dir, "compose.harness.json")
    if (existsSync(composeHarness)) {
      addHarnessUsage(authorCompose, JSON.parse(await readFile(composeHarness, "utf-8")))
    }
    for (let r = 1; r <= ROUNDS; r++) {
      const gateDir = join(dir, "acceptance-gate", `r${r}`)
      const harnessFiles: string[] = []
      if (existsSync(gateDir)) {
        const entries = (await readdir(gateDir)).filter((name) => /^attempt-\d+$/.test(name)).sort()
        for (const entry of entries) {
          const hp = join(gateDir, entry, "reflect.harness.json")
          if (existsSync(hp)) harnessFiles.push(hp)
        }
      }
      if (harnessFiles.length === 0) {
        const snap = join(dir, `reflect.harness.r${r}.json`)
        if (existsSync(snap)) harnessFiles.push(snap)
        else if (r === ROUNDS && existsSync(join(dir, "reflect.harness.json"))) {
          harnessFiles.push(join(dir, "reflect.harness.json"))
        }
      }
      for (const hp of harnessFiles) addHarnessUsage(reflect, JSON.parse(await readFile(hp, "utf-8")))

      const pPath = join(OUT_DIR, "metrics", NEW_MODEL, ENV_LABEL, String(d.index), `r${r}`, "metric-set.json.propose.json")
      if (existsSync(pPath)) {
        const ps = JSON.parse(await readFile(pPath, "utf-8")) as PlanMetricProposeSidecar
        propose.prompt += ps.usage.promptTokens
        propose.completion += ps.usage.completionTokens
        propose.reasoning += ps.usage.reasoningTokens
        propose.calls += ps.calls
      }
    }
  }
  return { authorCompose, reflect, propose, authorCalls: await computeAuthorCallStats() }
}

async function computeMetricSets(): Promise<Record<string, Array<{ round: number; metricSetId: string; ids: string[] }>>> {
  const out: Record<string, Array<{ round: number; metricSetId: string; ids: string[] }>> = {}
  for (const d of DECKS) {
    out[`d${d.index}`] = []
    for (let r = 1; r <= ROUNDS; r++) {
      const p = join(OUT_DIR, "metrics", NEW_MODEL, ENV_LABEL, String(d.index), `r${r}`, "metric-set.json")
      if (!existsSync(p)) continue
      const ms = JSON.parse(await readFile(p, "utf-8")) as PlanMetricSetV1
      const propP = `${p}.propose.json`
      const prop = existsSync(propP) ? (JSON.parse(await readFile(propP, "utf-8")) as PlanMetricProposeSidecar) : null
      out[`d${d.index}`]!.push({ round: r, metricSetId: prop?.metricSetId ?? "-", ids: ms.metrics.map((m) => m.id) })
    }
  }
  return out
}

interface PairReport {
  pairId: string
  aLabel: string
  bLabel: string
  overall: CellEval
  cells: Record<string, CellEval>
}

async function evalPair(pairId: string, poolTag: "H_main" | "H_mirror", cells: readonly CellSpec[], aLabel: string, bLabel: string): Promise<PairReport> {
  const pairDir = join(OUT_DIR, "heldout-measure", poolTag, pairId)
  const overall = await evalCells(pairDir, cells, `${poolTag}:${pairId}`)
  const cellResults: Record<string, CellEval> = {}
  for (const c of cells) {
    cellResults[c.id] = await evalCells(pairDir, [c], `${poolTag}:${pairId}:${c.id}`)
  }
  return { pairId, aLabel, bLabel, overall, cells: cellResults }
}

function completenessOf(rep: PairReport, expectedGamesPerCell: number, cellIds: readonly string[], clustersPerCell: number): {
  ok: boolean
  expectedCells: number
  presentCells: number
  expectedGames: number
  actualGames: number
  expectedClusters: number
  actualClusters: number
} {
  const present = cellIds.filter((id) => (rep.cells[id]?.games ?? 0) > 0)
  const expectedGames = expectedGamesPerCell * cellIds.length
  return {
    ok: present.length === cellIds.length && rep.overall.games === expectedGames && rep.overall.clusters === clustersPerCell * cellIds.length,
    expectedCells: cellIds.length,
    presentCells: present.length,
    expectedGames,
    actualGames: rep.overall.games,
    expectedClusters: clustersPerCell * cellIds.length,
    actualClusters: rep.overall.clusters,
  }
}

async function cmdReport(): Promise<void> {
  const hMainReports: PairReport[] = []
  const hMirrorReports: PairReport[] = []
  for (const spec of PAIRS) {
    hMainReports.push(await evalPair(spec.pairId, "H_main", CROSS_CELLS, spec.aLabel, spec.bLabel))
    hMirrorReports.push(await evalPair(spec.pairId, "H_mirror", MIRROR_CELLS, spec.aLabel, spec.bLabel))
  }

  const completeness = {
    H_main: Object.fromEntries(
      hMainReports.map((r) => [r.pairId, completenessOf(r, H_MAIN_SEED_COUNT * 2, CROSS_CELLS.map((c) => c.id), H_MAIN_SEED_COUNT)]),
    ),
    H_mirror: Object.fromEntries(
      hMirrorReports.map((r) => [r.pairId, completenessOf(r, H_MIRROR_SEED_COUNT * 2, MIRROR_CELLS.map((c) => c.id), H_MIRROR_SEED_COUNT)]),
    ),
  }
  const allComplete = [...Object.values(completeness.H_main), ...Object.values(completeness.H_mirror)].every((c) => c.ok)

  const treeScale = await computeTreeScale()
  const gate = await computeGateStats()
  const usage = await computeUsage()
  const metricSets = await computeMetricSets()

  const summaryJson = {
    generatedAt: new Date().toISOString(),
    outRel: OUT_REL,
    newModel: NEW_MODEL,
    baseline: { rel: BASELINE_REL, model: BASE_MODEL },
    gameVersion: GAME_VERSION,
    rounds: ROUNDS,
    metricMode: METRIC_MODE,
    deliberateDeviations: {
      temperature: NEW_MODEL_TEMPERATURE,
      reason: "SubQ Savant 固定 temperature=1（其它值 400 unsupported_value）；基线用 0.2",
      maxTokens: "unset（CLI 缺省 65536）",
      reflectMaxTokens: "unset（CLI 缺省 65536）",
      thinkingEffort: NEW_MODEL_THINKING_EFFORT,
    },
    decks: DECKS,
    seeds: {
      H_main: { start: H_MAIN_SEED_START, count: H_MAIN_SEED_COUNT },
      H_mirror: { start: H_MIRROR_SEED_START, count: H_MIRROR_SEED_COUNT },
    },
    completeness: { allComplete, ...completeness },
    hMain: hMainReports,
    hMirror: hMirrorReports,
    treeScale,
    acceptanceGate: gate,
    usage,
    metricSets,
  }
  await writeJson(join(OUT_DIR, "summary.json"), summaryJson)

  const fmtPct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`)
  const fmtSigned = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v.toFixed(3)}`)
  const fmtCi = (ci: { lower: number; upper: number } | null) => (ci === null ? "n/a" : `[${ci.lower.toFixed(3)}, ${ci.upper.toFixed(3)}]`)
  const fmtP = (v: number | null) => (v === null ? "n/a" : v.toFixed(3))
  const fmtCell = (c: CellEval | undefined) =>
    c && c.games > 0
      ? `${fmtPct(c.scoreRateA)} (${c.wins}W/${c.losses}L/${c.draws}D, p=${fmtP(c.pValue)})`
      : "n/a"

  const md: string[] = [
    `# \`${NEW_MODEL}\` 端到端评测（P0B + P1 管线，own-r0 → r${ROUNDS}）vs \`${BASE_MODEL}\` 冻结基线`,
    "",
    `- **实验目录**：\`${OUT_REL}\``,
    `- **对照基线**：\`${BASELINE_REL}\`（\`${BASE_MODEL}\` / \`${GAME_VERSION}\` / Arm A outcome、Arm B fixed、Arm C autonomous）`,
    `- **新模型配置**：\`thinkingEffort=${NEW_MODEL_THINKING_EFFORT}\`、\`concurrency=2\`、\`temperature=${NEW_MODEL_TEMPERATURE}\`（SubQ Savant 硬约束）、\`maxTokens\`/\`reflectMaxTokens\` 未设置（CLI 缺省 65536）`,
    `- **metricMode**：\`${METRIC_MODE}\`（对齐基线最强臂 Arm C）`,
    `- **种子**：H_main \`[${H_MAIN_SEED_START} .. ${H_MAIN_SEED_START + H_MAIN_SEED_COUNT - 1}]\`（${H_MAIN_SEED_COUNT} seeds × seatPairs = 每格 64 局）、H_mirror \`[${H_MIRROR_SEED_START} .. ${H_MIRROR_SEED_START + H_MIRROR_SEED_COUNT - 1}]\`（${H_MIRROR_SEED_COUNT} seeds × seatPairs = 每格 128 局）`,
    "",
    "## 0. 完整性校验",
    "",
    `总体：**${allComplete ? "PASS" : "FAIL"}**（H_main 每对 6 格 × 64 = 384 局 / 192 clusters；H_mirror 每对 3 格 × 128 = 384 局 / 192 clusters）`,
    "",
    "| 口径 | 对阵 | 格数 | 局数（实际/应得） | clusters（实际/应得） | 判定 |",
    "| --- | --- | :---: | :---: | :---: | :---: |",
    ...hMainReports.map((r) => {
      const c = completeness.H_main[r.pairId]!
      return `| H_main | \`${r.pairId}\` | ${c.presentCells}/${c.expectedCells} | ${c.actualGames}/${c.expectedGames} | ${c.actualClusters}/${c.expectedClusters} | ${c.ok ? "PASS" : "FAIL"} |`
    }),
    ...hMirrorReports.map((r) => {
      const c = completeness.H_mirror[r.pairId]!
      return `| H_mirror | \`${r.pairId}\` | ${c.presentCells}/${c.expectedCells} | ${c.actualGames}/${c.expectedGames} | ${c.actualClusters}/${c.expectedClusters} | ${c.ok ? "PASS" : "FAIL"} |`
    }),
    "",
    "## 1. H_main 异卡组总表（每对 384 局 / 192 clusters，左侧总为 A 视角）",
    "",
    "| 对阵（A vs B） | 局数 / 簇 | A 得分率 | W / L / D | Δ (A−B) | 95% CI | p-value | 均回合 |",
    "| --- | :---: | ---: | :---: | ---: | :---: | ---: | ---: |",
    ...hMainReports.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${r.overall.games} / ${r.overall.clusters} | ${fmtPct(r.overall.scoreRateA)} | \`${r.overall.wins}/${r.overall.losses}/${r.overall.draws}\` | ${fmtSigned(r.overall.meanDiff)} | ${fmtCi(r.overall.ci95)} | ${fmtP(r.overall.pValue)} | ${r.overall.avgRounds !== null ? r.overall.avgRounds.toFixed(2) : "n/a"} |`,
    ),
    "",
    "## 2. H_main 六格明细（每格 64 局 / 32 clusters）",
    "",
    "| 对阵（A vs B） | `0-vs-1` | `0-vs-2` | `1-vs-0` | `1-vs-2` | `2-vs-0` | `2-vs-1` |",
    "| --- | :---: | :---: | :---: | :---: | :---: | :---: |",
    ...hMainReports.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${fmtCell(r.cells["0-vs-1"])} | ${fmtCell(r.cells["0-vs-2"])} | ${fmtCell(r.cells["1-vs-0"])} | ${fmtCell(r.cells["1-vs-2"])} | ${fmtCell(r.cells["2-vs-0"])} | ${fmtCell(r.cells["2-vs-1"])} |`,
    ),
    "",
    "## 3. H_mirror 同卡组镜像总表（每对 384 局 / 192 clusters）",
    "",
    "| 对战（左侧视角） | 局数 / 簇 | 得分率 | W / L / D | Δ | 95% CI | p-value | 均回合 |",
    "| --- | :---: | ---: | :---: | ---: | :---: | ---: | ---: |",
    ...hMirrorReports.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${r.overall.games} / ${r.overall.clusters} | ${fmtPct(r.overall.scoreRateA)} | \`${r.overall.wins}/${r.overall.losses}/${r.overall.draws}\` | ${fmtSigned(r.overall.meanDiff)} | ${fmtCi(r.overall.ci95)} | ${fmtP(r.overall.pValue)} | ${r.overall.avgRounds !== null ? r.overall.avgRounds.toFixed(2) : "n/a"} |`,
    ),
    "",
    "## 4. H_mirror 分卡组镜像明细（每格 128 局 / 64 clusters）",
    "",
    "| 对战（左侧视角） | `0-vs-0`（" + DECKS[0]!.label + "） | `1-vs-1`（" + DECKS[1]!.label + "） | `2-vs-2`（" + DECKS[2]!.label + "） |",
    "| --- | :---: | :---: | :---: |",
    ...hMirrorReports.map(
      (r) =>
        `| **${r.aLabel} vs ${r.bLabel}** | ${fmtCell(r.cells["0-vs-0"])} | ${fmtCell(r.cells["1-vs-1"])} | ${fmtCell(r.cells["2-vs-2"])} |`,
    ),
    "",
    `## 5. 决策树规模演化（r0 → r${ROUNDS}，3 卡组 / 12 份计划合计）`,
    "",
    "| 代次 | 总规则 | general | single | when 条件 | opp 条件 | 旗标写手 | phases |",
    "| :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...treeScale.map(
      (s) =>
        `| r${s.round} | ${s.totalRules} | ${s.generalRules} | ${s.singleRules} | ${s.whenPreds} | ${s.oppFields} | ${s.flagWriters} | ${s.phases} |`,
    ),
    "",
    "## 6. P1 接受闸统计（r1..r4 共 12 个单元）",
    "",
    `- 总单元：**${gate.totalUnits}**（应得 12 = 3 卡组 × 4 代）`,
    `- 首次通过：**${gate.acceptedAttempt1}**`,
    `- 重试通过（≥2 次）：**${gate.acceptedAttempt2}**`,
    `- \`keep-parent\` 顺延：**${gate.keepParentCount}**`,
    `- 闸拦截拒收次数：**${gate.totalRejections}**`,
    "",
    "| 卡组 | 代次 | 裁决 | 接受 attempt | 各 attempt 判据 |",
    "| :---: | :---: | --- | :---: | --- |",
    ...gate.units.map((u) => {
      const detail = u.attempts
        .map((a) => `#${a.gateAttempt} ${a.status}（mirror=${fmtPct(a.mirrorScoreRate)} / Δ=${a.meanCrossDelta === null ? "n/a" : a.meanCrossDelta.toFixed(3)} / combined=${fmtPct(a.combinedScoreRate)}）`)
        .join("；")
      return `| d${u.deckIndex} | r${u.round} | ${u.decision} | ${u.acceptedAttempt ?? "-"} | ${detail || "n/a"} |`
    }),
    "",
    "## 7. LLM 调用与 token 消耗",
    "",
    "| 阶段 | 调用/轮次 | prompt | completion | reasoning | cached | 实测合计 | 成本估算 (USD) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...[
      ["author·compose（3 单元，有边车）", usage.authorCompose],
      ["reflect（evolve）", usage.reflect],
      ["metric-propose", usage.propose],
    ].map(([label, u]) => {
      const x = u as UsageTotals
      const cost = (x.prompt - x.cached) * 0.1 / 1e6 + x.cached * 0.01 / 1e6 + x.completion * 0.5 / 1e6
      return `| ${label as string} | ${x.calls} | ${x.prompt} | ${x.completion} | ${x.reasoning} | ${x.cached} | ${x.prompt + x.completion} | ${cost.toFixed(3)} |`
    }),
    "",
    "**author·general/single 起草（one-shot 候选模式，无 token 边车）**："
      + `${usage.authorCalls.draftResponses} 条起草响应（\`*.drafts.jsonl\` 记录，含 repair 轮）+ `
      + `${usage.authorCalls.candidateReviews} 份候选评审旁档；提示词合计 ${usage.authorCalls.promptChars} 字符。`
      + "该路径 `--turns 1` ⇒ 不落 `<plan>.harness.json`，token 无法从产物直读；"
      + `按 4 字符/token 粗估 ≈ ${Math.round(usage.authorCalls.promptChars / 4).toLocaleString()} prompt tokens（仅起草首轮，未含候选递增与评审），`
      + "成本量级 ≈ \\$0.2。",
    "",
    `> 口径：SubQ 定价 input \\$0.10 / cached \\$0.01 / output \\$0.50 每 1M tokens（reasoning 计入 completion）。reflect 行含 P1 闸重试产生的 attempt 目录边车。`,
    "",
    "## 8. 过程指标（autonomous 臂 metric-set）",
    "",
    "| 卡组 | 代次 | metricSetId | 指标 id |",
    "| :---: | :---: | --- | --- |",
    ...Object.entries(metricSets).flatMap(([deck, rows]) =>
      rows.map((row) => `| ${deck} | r${row.round} | ${row.metricSetId} | ${row.ids.join(", ") || "n/a"} |`),
    ),
  ]

  await writeFile(join(OUT_DIR, "summary.md"), `${md.join("\n")}\n`, "utf-8")
  console.log(`OK: wrote ${OUT_REL}/summary.json and summary.md (allComplete=${allComplete})`)
}

async function cmdStatus(): Promise<void> {
  const logPath = join(OUT_DIR, "driver-log.jsonl")
  if (existsSync(logPath)) process.stdout.write(await readFile(logPath, "utf-8"))
  const statePath = join(OUT_DIR, "state.json")
  if (existsSync(statePath)) {
    const state = JSON.parse(await readFile(statePath, "utf-8")) as { done?: Record<string, boolean> }
    console.log(`done keys: ${Object.keys(state.done ?? {}).length}`)
  }
  for (const d of DECKS) {
    const rounds = [0, 1, 2, 3, 4].filter((r) => existsSync(newManifest(d.index, r)))
    console.log(`d${d.index}: manifests r${rounds.join(", r") || "none"}`)
  }
}

const cmd = process.argv[2]
if (cmd === "prepare") await cmdPrepare()
else if (cmd === "author") await cmdAuthor()
else if (cmd === "run") await cmdRun()
else if (cmd === "measure") await cmdMeasure()
else if (cmd === "measure-mirror") await cmdMeasureMirror()
else if (cmd === "report") await cmdReport()
else if (cmd === "status") await cmdStatus()
else {
  console.error(
    "usage: eval-subq-savant-1.4-vs-p0bp1-20261203.ts <prepare|author|run|measure|measure-mirror|report|status>",
  )
  process.exit(1)
}
