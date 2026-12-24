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
 * Wave 2 零模型费用三臂冻结树对照实验（原链 vs entry-reeval/1 vs pre-fallback/1）。
 *
 * - 复用 p5-tier0-ab-verify.ts 的 5 棵冻结树（默认取其 B 变体，亦可用 --base-arm original）、
 *   3 个对手、16 个原始种子 × 双座次 = 480 个身份；
 * - 每个身份依次运行 default / entry-reeval/1 / pre-fallback/1 三局，共 1,440 局；
 * - 零模型调用、零网络调用；不修改冻结计划；
 * - 输出 summary.json 与 REPORT.md：配对胜率、ΔWR、按原始种子簇 10,000 次 bootstrap 95% CI、
 *   L→W / W→L 分歧矩阵、精确 McNemar p、行为诊断（改选 / 回落 / 意图切换与 2 步震荡 /
 *   脚本中断 / 耗时）、分计划明细与 p3-tool-prob-206（尤其 b_chongyun）剖析、三臂 behaviorId 核对。
 */

import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { deriveGameSeeds, type DeckConfig, type GameData, type PlayerIO } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, type RpcRequest } from "@gi-tcg/typings"
import { SandboxRunner } from "../../src/sandbox/runner.js"
import { PlanPlayerIO } from "../../src/runtime/plan-oneshot/plan-player-io.js"
import type { IntentExecutionPolicy } from "../../src/runtime/plan-oneshot/intent-machine.js"
import type { AnyGamePlanV1V2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PlanTraceEntry, PlanTraceFile } from "../../src/runtime/plan-oneshot/trace.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { parseV4RunConfig, behaviorIdOf, v4FieldPathsPresentIn, V4_RUN_CONFIG_SCHEMA } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { v3BehaviorId } from "../../src/runtime/plan-oneshot/evolution/v3-cycle.js"
import { loadDefinitions, cardCounts } from "./p5-tier0-ab-verify.js"

const PKG_DIR = resolve(import.meta.dirname, "..", "..")
const DEFAULT_OUT = join(PKG_DIR, "output", "p5-reeval-ab-verify")
const GAME_VERSION = "v4.0.0" as const
const PAIR_SCHEMA = "p5-reeval-ab-pair/1"
const SUMMARY_SCHEMA = "p5-reeval-ab-verify/1"
const SEEDS = Array.from({ length: 16 }, (_, index) => 71001 + index)
const BOOTSTRAP_SEED = 20261221
const BOOTSTRAP_ITERATIONS = 10_000
const BOOTSTRAP_PERCENTILES = [2.5, 97.5] as const

type Outcome = "win" | "loss" | "draw"
type PolicyArm = "default" | "entry-reeval/1" | "pre-fallback/1"
type ArmKey = "default" | "entry_reeval" | "pre_fallback"
type BaseArm = "B" | "original"

const ARMS: readonly PolicyArm[] = ["default", "entry-reeval/1", "pre-fallback/1"]
const ARM_KEYS: readonly ArmKey[] = ["default", "entry_reeval", "pre_fallback"]
const ARM_KEY_OF: Record<PolicyArm, ArmKey> = {
  "default": "default",
  "entry-reeval/1": "entry_reeval",
  "pre-fallback/1": "pre_fallback",
}
const ARM_LABEL: Record<ArmKey, string> = {
  default: "原链 default",
  entry_reeval: "entry-reeval/1",
  pre_fallback: "pre-fallback/1",
}
const COMPARISONS: ReadonlyArray<{ from: ArmKey; to: ArmKey; label: string }> = [
  { from: "default", to: "entry_reeval", label: "default → entry-reeval/1" },
  { from: "default", to: "pre_fallback", label: "default → pre-fallback/1" },
  { from: "entry_reeval", to: "pre_fallback", label: "entry-reeval/1 → pre-fallback/1" },
]

interface Options {
  outDir: string
  concurrency: number
  smoke: boolean
  resume: boolean
  reportOnly: boolean
  baseArm: BaseArm
  planKeys: string[] | null
  opponentKeys: string[] | null
  seeds: number[] | null
  help: boolean
}

interface Identity {
  key: string
  planKey: string
  planId: string
  planPath: string
  deckClass: string
  opponent: string
  seed: number
  side: 0 | 1
}

interface ArmBehavior {
  actionPoints: number
  borrowCount: number
  borrowFromIntents: Record<string, number>
  borrowIntoIntents: Record<string, number>
  borrowRules: Record<string, number>
  reevalSwitchCount: number
  /** 回落至 phase / global 层（有活跃意图但局部头未命中，落到非 intent 规则）次数 */
  fallbackToGlobalCount: number
  fallbackCount: number
  fallbackByPolicy: Record<string, number>
  intentTransitions: number
  twoStepOscillations: number
  scriptAborts: number
  chongyunActivePoints: number
  /** b_chongyun 活跃但局部规则未命中、落到全局/反射/回落层的点数 */
  chongyunActiveFallthroughPoints: number
  chongyunFallbackPoints: number
  chongyunBorrowCount: number
  chongyunMatchedRules: Record<string, number>
}

interface ArmRecord {
  arm: ArmKey
  policy: PolicyArm
  planId: string
  outcome: Outcome
  rounds: number
  elapsedMs: number
  faults: string[]
  behavior: ArmBehavior
}

interface PairRecord extends Identity {
  schema: typeof PAIR_SCHEMA
  baseArm: BaseArm
  plan: ArmRecord
  arms: Record<ArmKey, ArmRecord>
}

interface RunResult {
  outcome: Outcome
  rounds: number
  elapsedMs: number
  trace: PlanTraceFile
  faults: string[]
}

function parseArgs(argv: readonly string[]): Options {
  const args = argv.filter((arg) => arg !== "--")
  let outDir = DEFAULT_OUT
  let concurrency = 1
  let smoke = false
  let resume = false
  let reportOnly = false
  let baseArm: BaseArm = "B"
  let planKeys: string[] | null = null
  let opponentKeys: string[] | null = null
  let seeds: number[] | null = null
  let help = false
  const list = (value: string | undefined, flag: string): string[] => {
    if (!value) throw new Error(`${flag} requires a comma-separated value`)
    return value.split(",").map((item) => item.trim()).filter(Boolean)
  }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--smoke") smoke = true
    else if (arg === "--resume") resume = true
    else if (arg === "--report-only") reportOnly = true
    else if (arg === "--out" || arg === "--out-dir" || arg.startsWith("--out=") || arg.startsWith("--out-dir=")) {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++index]
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a directory`)
      outDir = resolve(PKG_DIR, value)
    } else if (arg === "--concurrency") concurrency = Number(args[++index])
    else if (arg.startsWith("--concurrency=")) concurrency = Number(arg.slice(14))
    else if (arg === "--base-arm") baseArm = (args[++index] ?? "") as BaseArm
    else if (arg.startsWith("--base-arm=")) baseArm = arg.slice(11) as BaseArm
    else if (arg === "--plans") planKeys = list(args[++index], "--plans")
    else if (arg.startsWith("--plans=")) planKeys = list(arg.slice(8), "--plans")
    else if (arg === "--opponents") opponentKeys = list(args[++index], "--opponents")
    else if (arg.startsWith("--opponents=")) opponentKeys = list(arg.slice(12), "--opponents")
    else if (arg === "--seeds") seeds = list(args[++index], "--seeds").map(Number)
    else if (arg.startsWith("--seeds=")) seeds = list(arg.slice(8), "--seeds").map(Number)
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a positive integer")
  if (baseArm !== "B" && baseArm !== "original") throw new Error("--base-arm must be B or original")
  if (seeds !== null && (!seeds.length || seeds.some((seed) => !Number.isSafeInteger(seed)))) throw new Error("--seeds must contain integers")
  return { outDir, concurrency, smoke, resume, reportOnly, baseArm, planKeys, opponentKeys, seeds, help }
}

function printHelp(): void {
  console.log(`Usage from packages/gi-agent:
  pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts --smoke --out-dir output/p5-reeval-ab-verify-smoke
  pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts --out-dir output/p5-reeval-ab-verify --concurrency 4
  pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts --base-arm original --out-dir output/p5-reeval-ab-verify-original
  pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts -- --resume --concurrency 4
  pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts -- --report-only

Defaults: 5 frozen plans (variant B) x 3 opponents x 16 seeds x 2 seats = 480 identities.
Each identity plays default, entry-reeval/1 and pre-fallback/1 with the same derived seeds: 1440 games.
Zero model / network calls. --base-arm B|original selects which frozen plan variant is the base tree.`)
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T
}

async function writeTextAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.tmp`
  await writeFile(temporary, text, "utf8")
  await rename(temporary, path)
}

function displayPath(path: string): string {
  return relative(PKG_DIR, path).split("\\").join("/")
}

function decodeDeck(code: string): DeckConfig {
  return DEFAULT_ASSETS_MANAGER.decode(code) as DeckConfig
}

function emptyBehavior(): ArmBehavior {
  return {
    actionPoints: 0,
    borrowCount: 0,
    borrowFromIntents: {},
    borrowIntoIntents: {},
    borrowRules: {},
    reevalSwitchCount: 0,
    fallbackToGlobalCount: 0,
    fallbackCount: 0,
    fallbackByPolicy: {},
    intentTransitions: 0,
    twoStepOscillations: 0,
    scriptAborts: 0,
    chongyunActivePoints: 0,
    chongyunActiveFallthroughPoints: 0,
    chongyunFallbackPoints: 0,
    chongyunBorrowCount: 0,
    chongyunMatchedRules: {},
  }
}

function bump(record: Record<string, number>, key: string): void {
  record[key] = (record[key] ?? 0) + 1
}

const B_CHONGYUN = "b_chongyun"

export function behaviorOfTrace(entries: readonly PlanTraceEntry[]): ArmBehavior {
  const out = emptyBehavior()
  const intentPath: Array<string | null> = []
  for (const entry of entries) {
    if (entry.method !== "action") continue
    out.actionPoints++
    const intentId = entry.intent?.id ?? null
    if (intentId === B_CHONGYUN) out.chongyunActivePoints++
    const transition = entry.intent?.transition ?? null
    if (transition !== null && transition !== "entry") out.intentTransitions++
    if (entry.intentPolicy?.reevalSwitch !== undefined) out.reevalSwitchCount++
    if (entry.intentPolicy?.preFallbackBorrow !== undefined) {
      const borrow = entry.intentPolicy.preFallbackBorrow
      out.borrowCount++
      bump(out.borrowFromIntents, borrow.fromIntentId ?? "none")
      bump(out.borrowIntoIntents, borrow.intentId)
      bump(out.borrowRules, borrow.ruleKey)
      if (borrow.fromIntentId === B_CHONGYUN) out.chongyunBorrowCount++
    }
    // 回落至 phase / global 层：有活跃意图但本条命中规则不是该意图局部/脚本/反射
    const matched = entry.matchedRule
    const localHit = matched !== null && (matched.scope === "script" || matched.layer === "intent" || matched.intentId !== undefined)
    const reflexHit = matched !== null && String(matched.scope) === "reflex"
    if (intentId !== null && !localHit && !reflexHit) out.fallbackToGlobalCount++
    if (entry.fallbackUsed) {
      out.fallbackCount++
      bump(out.fallbackByPolicy, entry.fallbackPolicy ?? "unknown")
      if (intentId === B_CHONGYUN) out.chongyunFallbackPoints++
    }
    if (entry.script?.event === "abort" || (entry.script?.events ?? []).some((event) => event.event === "abort")) {
      out.scriptAborts++
    }
    if (intentId === B_CHONGYUN && entry.matchedRule !== null) {
      const matched = entry.matchedRule
      const key = `${matched.scope}:${matched.intentId ?? "-"}:${matched.priority}`
      bump(out.chongyunMatchedRules, key)
    }
    if (intentId === B_CHONGYUN && !localHit) out.chongyunActiveFallthroughPoints++
    // 2-step short-cycle oscillation: same intent returns after one intervening decision
    if (intentId !== null && intentPath.length >= 2) {
      const prev = intentPath[intentPath.length - 1]
      const prev2 = intentPath[intentPath.length - 2]
      if (prev2 === intentId && prev !== intentId) out.twoStepOscillations++
    }
    intentPath.push(intentId)
  }
  return out
}

function mergeBehavior(target: ArmBehavior, source: ArmBehavior): void {
  target.actionPoints += source.actionPoints ?? 0
  target.borrowCount += source.borrowCount ?? 0
  target.reevalSwitchCount += source.reevalSwitchCount ?? 0
  target.fallbackToGlobalCount += source.fallbackToGlobalCount ?? 0
  target.fallbackCount += source.fallbackCount ?? 0
  target.intentTransitions += source.intentTransitions ?? 0
  target.twoStepOscillations += source.twoStepOscillations ?? 0
  target.scriptAborts += source.scriptAborts ?? 0
  target.chongyunActivePoints += source.chongyunActivePoints ?? 0
  target.chongyunActiveFallthroughPoints += source.chongyunActiveFallthroughPoints ?? 0
  target.chongyunFallbackPoints += source.chongyunFallbackPoints ?? 0
  target.chongyunBorrowCount += source.chongyunBorrowCount ?? 0
  for (const key of ["borrowFromIntents", "borrowIntoIntents", "borrowRules", "fallbackByPolicy", "chongyunMatchedRules"] as const) {
    for (const [id, count] of Object.entries(source[key])) {
      target[key][id] = (target[key][id] ?? 0) + count
    }
  }
}

export async function runOneGame(
  identity: Identity,
  planArm: { plan: AnyGamePlanV1V2; deck: DeckConfig },
  opponent: { key: string; plan: AnyGamePlanV1V2; deck: DeckConfig },
  policy: PolicyArm,
  data: GameData,
): Promise<RunResult> {
  const derivation = deriveGameSeeds(identity.seed)
  const side = identity.side
  const opponentSide = (1 - side) as 0 | 1
  const deckCodes: [string, string] = side === 0
    ? [planArm.plan.context.deckCode, opponent.plan.context.deckCode]
    : [opponent.plan.context.deckCode, planArm.plan.context.deckCode]
  const faults: string[] = []
  const planIo = new PlanPlayerIO({
    side,
    plan: planArm.plan,
    layered: true,
    evolutionV3: true,
    gameData: data,
    opponentDeckCards: cardCounts(opponent.deck),
    turnSolver: TURN_SOLVER_DISABLED,
    intentExecutionPolicy: policy,
    trace: {
      planId: planArm.plan.planId,
      parentPlanId: planArm.plan.parentPlanId,
      side,
      opponentPolicy: opponent.key,
      seed: identity.seed,
      deriveVersion: derivation.deriveVersion,
      derivedSeeds: derivation,
      deckCodes,
      gameVersion: GAME_VERSION,
    },
  })
  const opponentIo = new PlanPlayerIO({
    side: opponentSide,
    plan: opponent.plan,
    layered: false,
    evolutionV3: false,
    gameData: data,
    opponentDeckCards: cardCounts(planArm.deck),
    turnSolver: TURN_SOLVER_DISABLED,
    trace: {
      planId: opponent.plan.planId,
      parentPlanId: opponent.plan.parentPlanId,
      side: opponentSide,
      opponentPolicy: identity.planKey,
      seed: identity.seed,
      deriveVersion: derivation.deriveVersion,
      derivedSeeds: derivation,
      deckCodes,
      gameVersion: GAME_VERSION,
    },
  })
  let actionRpcs = 0
  const observedIo: PlayerIO = new Proxy(planIo, {
    get(target, property) {
      if (property === "rpc") {
        return async (request: RpcRequest) => {
          if (request.request?.$case === "action") actionRpcs++
          return target.rpc(request)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  const ios: [PlayerIO, PlayerIO] = side === 0 ? [observedIo, opponentIo] : [opponentIo, observedIo]
  const decks: [DeckConfig, DeckConfig] = side === 0 ? [planArm.deck, opponent.deck] : [opponent.deck, planArm.deck]
  const ioErrors: string[] = []
  const result = await new SandboxRunner().runOne(decks, data, ios, {
    seed: identity.seed,
    seedDerivation: derivation,
    replayVersion: GAME_VERSION,
    versionBehavior: GAME_VERSION,
    onIoError: (info) => ioErrors.push(`${info.phase ?? "unknown"}:${info.who ?? "?"}:${info.message ?? "unknown"}`),
  })
  if (ioErrors.length > 0) faults.push(`io_errors:${ioErrors.join("|")}`)
  const outcome: Outcome = result.winner === null ? "draw" : result.winner === side ? "win" : "loss"
  const trace = planIo.getTraceFile()
  if (trace.planId !== planArm.plan.planId) faults.push("trace_plan_id_mismatch")
  if (trace.seed !== identity.seed) faults.push("trace_seed_mismatch")
  if (trace.side !== side) faults.push("trace_side_mismatch")
  if (trace.opponentPolicy !== opponent.key) faults.push("trace_opponent_policy_mismatch")
  if (trace.entries.filter((entry) => entry.method === "action").length !== actionRpcs) {
    faults.push(`action_entry_count_mismatch:${trace.entries.filter((entry) => entry.method === "action").length}:${actionRpcs}`)
  }
  return { outcome, rounds: result.rounds, elapsedMs: result.elapsedMs, trace, faults }
}

async function runArm(
  identity: Identity,
  planArm: { plan: AnyGamePlanV1V2; deck: DeckConfig },
  opponent: { key: string; plan: AnyGamePlanV1V2; deck: DeckConfig },
  policy: PolicyArm,
  data: GameData,
): Promise<ArmRecord> {
  const run = await runOneGame(identity, planArm, opponent, policy, data)
  return {
    arm: ARM_KEY_OF[policy],
    policy,
    planId: planArm.plan.planId,
    outcome: run.outcome,
    rounds: run.rounds,
    elapsedMs: run.elapsedMs,
    faults: run.faults,
    behavior: behaviorOfTrace(run.trace.entries),
  }
}

async function runPair(
  identity: Identity,
  plan: { key: string; plan: AnyGamePlanV1V2; variantB: AnyGamePlanV1V2; deck: DeckConfig },
  opponent: { key: string; plan: AnyGamePlanV1V2; deck: DeckConfig },
  baseArm: BaseArm,
  data: GameData,
): Promise<PairRecord> {
  const basePlan = baseArm === "B" ? plan.variantB : plan.plan
  const planArm = { plan: basePlan, deck: plan.deck }
  const arms = {} as Record<ArmKey, ArmRecord>
  for (const policy of ARMS) {
    arms[ARM_KEY_OF[policy]] = await runArm(identity, planArm, opponent, policy, data)
  }
  return {
    schema: PAIR_SCHEMA,
    ...identity,
    planId: basePlan.planId,
    baseArm,
    plan: arms.default,
    arms,
  }
}

function letterOf(outcome: Outcome): "W" | "L" | "D" {
  return outcome === "win" ? "W" : outcome === "loss" ? "L" : "D"
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6D2B79F5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function percentileOf(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = (sorted.length - 1) * fraction
  const lower = Math.floor(index)
  const upper = Math.ceil(index)
  if (lower === upper) return sorted[lower]
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower)
}

function logGamma(x: number): number {
  const coefficients = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ]
  let y = x
  let temp = x + 5.5
  temp -= (x + 0.5) * Math.log(temp)
  let ser = 1.000000000190015
  for (const coefficient of coefficients) ser += coefficient / ++y
  return -temp + Math.log(2.5066282746310005 * ser / x)
}

function logChoose(n: number, k: number): number {
  return logGamma(n + 1) - logGamma(k + 1) - logGamma(n - k + 1)
}

/** 精确 McNemar 双侧 p（仅分布式对 b/c；n=b+c，Binomial(n, 0.5) 两侧尾和，封顶 1） */
export function exactMcNemarP(b: number, c: number): number | null {
  const n = b + c
  if (n === 0) return null
  const tail = Math.min(b, c)
  let sum = 0
  for (let k = 0; k <= tail; k++) sum += Math.exp(logChoose(n, k) - n * Math.LN2)
  return Math.min(1, 2 * sum)
}

interface FlipSample {
  planKey: string
  opponent: string
  seed: number
  side: 0 | 1
  fromOutcome: Outcome
  toOutcome: Outcome
}

interface BootstrapSummary {
  rng: string
  seed: number
  iterations: number
  percentiles: [number, number]
  clusterUnit: string
  clusterCount: number
  pairsPerCluster: number
  ci95: { lower: number; upper: number }
}

interface ComparisonSummary {
  label: string
  from: ArmKey
  to: ArmKey
  games: number
  baseline: { win: number; loss: number; draw: number; winRate: number }
  treatment: { win: number; loss: number; draw: number; winRate: number }
  deltaWinRate: number
  pairedDeltaMean: number
  pairedDeltaDefinition: string
  bootstrap: BootstrapSummary
  flips: Record<string, number>
  discordant: { fromWinToLoss: number; fromLossToWin: number }
  mcnemarP: number | null
  samples: { lossToWin: FlipSample[]; winToLoss: FlipSample[] }
}

function compareArms(pairs: readonly PairRecord[], from: ArmKey, to: ArmKey, label: string): ComparisonSummary {
  const baseline = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const treatment = { win: 0, loss: 0, draw: 0, winRate: 0 }
  const flips: Record<string, number> = {}
  for (const a of ["W", "L", "D"]) for (const b of ["W", "L", "D"]) flips[`${a}→${b}`] = 0
  const clusterData = new Map<number, { sum: number; count: number }>()
  const deltas: number[] = []
  const samples: { lossToWin: FlipSample[]; winToLoss: FlipSample[] } = { lossToWin: [], winToLoss: [] }
  for (const pair of pairs) {
    const fromOutcome = pair.arms[from].outcome
    const toOutcome = pair.arms[to].outcome
    baseline[fromOutcome]++
    treatment[toOutcome]++
    const transition = `${letterOf(fromOutcome)}→${letterOf(toOutcome)}`
    flips[transition] = (flips[transition] ?? 0) + 1
    const delta = (toOutcome === "win" ? 1 : 0) - (fromOutcome === "win" ? 1 : 0)
    deltas.push(delta)
    const cluster = clusterData.get(pair.seed) ?? { sum: 0, count: 0 }
    cluster.sum += delta
    cluster.count++
    clusterData.set(pair.seed, cluster)
    if (transition === "L→W" && samples.lossToWin.length < 5) {
      samples.lossToWin.push({ planKey: pair.planKey, opponent: pair.opponent, seed: pair.seed, side: pair.side, fromOutcome, toOutcome })
    }
    if (transition === "W→L" && samples.winToLoss.length < 5) {
      samples.winToLoss.push({ planKey: pair.planKey, opponent: pair.opponent, seed: pair.seed, side: pair.side, fromOutcome, toOutcome })
    }
  }
  const games = pairs.length
  baseline.winRate = games > 0 ? baseline.win / games : 0
  treatment.winRate = games > 0 ? treatment.win / games : 0
  const clusters = [...clusterData.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seed, data]) => ({ seed, mean: data.count > 0 ? data.sum / data.count : 0 }))
  const rng = mulberry32(BOOTSTRAP_SEED)
  const sampleMeans: number[] = []
  for (let iteration = 0; iteration < BOOTSTRAP_ITERATIONS; iteration++) {
    let total = 0
    for (let index = 0; index < clusters.length; index++) {
      total += clusters[Math.floor(rng() * clusters.length)].mean
    }
    sampleMeans.push(clusters.length > 0 ? total / clusters.length : 0)
  }
  sampleMeans.sort((a, b) => a - b)
  const n = deltas.length
  return {
    label,
    from,
    to,
    games,
    baseline,
    treatment,
    deltaWinRate: treatment.winRate - baseline.winRate,
    pairedDeltaMean: n > 0 ? deltas.reduce((sum, value) => sum + value, 0) / n : 0,
    pairedDeltaDefinition: "treatmentWin(1/0) - baselineWin(1/0); draw = 0",
    bootstrap: {
      rng: "mulberry32",
      seed: BOOTSTRAP_SEED,
      iterations: BOOTSTRAP_ITERATIONS,
      percentiles: [BOOTSTRAP_PERCENTILES[0], BOOTSTRAP_PERCENTILES[1]],
      clusterUnit: "original seed",
      clusterCount: clusters.length,
      pairsPerCluster: clusters.length > 0 ? games / clusters.length : 0,
      ci95: {
        lower: percentileOf(sampleMeans, BOOTSTRAP_PERCENTILES[0] / 100),
        upper: percentileOf(sampleMeans, BOOTSTRAP_PERCENTILES[1] / 100),
      },
    },
    flips,
    discordant: { fromWinToLoss: flips["W→L"] ?? 0, fromLossToWin: flips["L→W"] ?? 0 },
    mcnemarP: exactMcNemarP(flips["L→W"] ?? 0, flips["W→L"] ?? 0),
    samples,
  }
}

interface PlanBreakdown {
  planKey: string
  label: string
  deckClass: string
  planId: string
  arms: Record<ArmKey, { win: number; loss: number; draw: number; games: number; winRate: number; actionPoints: number; elapsedMs: number }>
  deltas: Record<string, { deltaWinRate: number; lossToWin: number; winToLoss: number }>
  behavior: Record<ArmKey, ArmBehavior>
}

function behaviorSummary(records: readonly ArmRecord[]): { total: ArmBehavior; elapsedMs: number; games: number } {
  const total = emptyBehavior()
  let elapsedMs = 0
  for (const record of records) {
    mergeBehavior(total, record.behavior)
    elapsedMs += record.elapsedMs
  }
  return { total, elapsedMs, games: records.length }
}

function behaviorIdConfig(policy: PolicyArm) {
  if (policy === "default") return null
  const parsed = parseV4RunConfig({
    schema: V4_RUN_CONFIG_SCHEMA,
    planFeatures: [],
    turnSolver: TURN_SOLVER_DISABLED,
    executionPolicy: policy,
  })
  if (parsed.config === null) throw new Error(`[reeval-ab] invalid v4 config: ${parsed.errors.join("; ")}`)
  return parsed.config
}

function behaviorIdChecks(
  plans: readonly { key: string; label: string; plan: AnyGamePlanV1V2; variantB: AnyGamePlanV1V2; deckClass: string }[],
  baseArm: BaseArm,
): Array<{
  planKey: string
  label: string
  deckClass: string
  planId: string
  defaultId: string
  v3Id: string
  treeTriggersV4: boolean
  defaultEqualsPlainV3: boolean
  defaultCompat: boolean
  v4Fields: string[]
  entryReevalId: string
  preFallbackId: string
  allDistinct: boolean
}> {
  return plans.map((plan) => {
    const tree = baseArm === "B" ? plan.variantB : plan.plan
    const layers = [{ route: "general", plan: tree }]
    const defaultId = behaviorIdOf(layers, behaviorIdConfig("default"))
    const v3Id = v3BehaviorId(layers)
    // 无 V4 字段的旧树兼容硬核对：behaviorIdOf(layers, null) 必须等于 v3BehaviorId(layers)
    const plainLayers = [{ route: "general", plan: { rules: [] } }]
    const defaultEqualsPlainV3 = behaviorIdOf(plainLayers, null) === v3BehaviorId(plainLayers)
    const v4Fields = v4FieldPathsPresentIn(layers)
    const treeTriggersV4 = v4Fields.length > 0
    // default 兼容口径：无 V4 字段 ⇒ 等于 v3BehaviorId；含 V4 字段（如 reflexRules）⇒ 按既有字段推导自动 V4
    const defaultCompat = treeTriggersV4 ? behaviorIdOf(layers, null) === defaultId : defaultId === v3Id
    const entryReevalId = behaviorIdOf(layers, behaviorIdConfig("entry-reeval/1"))
    const preFallbackId = behaviorIdOf(layers, behaviorIdConfig("pre-fallback/1"))
    return {
      planKey: plan.key,
      label: plan.label,
      deckClass: plan.deckClass,
      planId: tree.planId,
      defaultId,
      v3Id,
      treeTriggersV4,
      defaultEqualsPlainV3,
      defaultCompat,
      v4Fields,
      entryReevalId,
      preFallbackId,
      allDistinct: new Set([defaultId, entryReevalId, preFallbackId]).size === 3,
    }
  })
}

interface Summary {
  schema: string
  generatedAt: string
  durationMs: number
  command: string
  options: Omit<Options, "outDir"> & { outDir: string }
  gameVersion: string
  fullMatrix: boolean
  baseArm: BaseArm
  seeds: number[]
  plans: Array<{ key: string; label: string; deckClass: string; path: string; planId: string }>
  opponents: Array<{ key: string; planId: string }>
  completeness: {
    expectedPairs: number
    completedPairs: number
    expectedGames: number
    completedGames: number
    faults: string[]
    faultCount: number
    ok: boolean
  }
  comparisons: Record<string, ComparisonSummary>
  behavior: Record<ArmKey, ArmBehavior>
  elapsed: Record<ArmKey, { totalMs: number; meanMs: number; games: number }>
  planBreakdown: PlanBreakdown[]
  focusPlan: { planKey: string; planBreakdown: PlanBreakdown | null; chongyun: Record<ArmKey, ArmBehavior> | null }
  behaviorIds: ReturnType<typeof behaviorIdChecks>
  evidenceBoundaries: string[]
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(2)}%`
}

function ppText(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)} pp`
}

function pText(value: number | null): string {
  if (value === null) return "n/a（无分歧对）"
  return value < 0.001 ? `${value.toExponential(3)}` : value.toFixed(4)
}

function behaviorRow(label: string, behavior: ArmBehavior, elapsedMs: number, games: number): string {
  const meanMs = games > 0 ? elapsedMs / games : 0
  return `| ${label} | ${behavior.actionPoints} | ${behavior.borrowCount} | ${behavior.reevalSwitchCount} | ${behavior.fallbackToGlobalCount} | ${behavior.fallbackCount} | ${behavior.intentTransitions} | ${behavior.twoStepOscillations} | ${behavior.scriptAborts} | ${(elapsedMs / 1000).toFixed(1)} | ${meanMs.toFixed(0)} |`
}

function renderReport(summary: Summary): string {
  const lines: string[] = []
  lines.push("# Wave 2 零模型费用三臂冻结树对照实验报告（default / entry-reeval/1 / pre-fallback/1）", "")
  lines.push("本报告是工程实验记录。所有对局由本地引擎执行；脚本不调用模型或网络服务，也不修改冻结计划文件。", "")
  lines.push("## 实际执行命令与配置", "")
  lines.push("以下命令在 `packages/gi-agent` 目录下执行：", "", "```bash", summary.command, "```", "")
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 脚本耗时：${(summary.durationMs / 1000).toFixed(1)} 秒`)
  lines.push(`- 输出目录：\`${displayPath(summary.options.outDir)}\``)
  lines.push(`- 基准树变体：${summary.baseArm}（${summary.baseArm === "B" ? "Tier 0 反射层 + survive_lethal 上浮变体" : "原始冻结树"}）`)
  lines.push("- 三臂：`default`（原链）、`entry-reeval/1`（仅按入口与优先级重评）、`pre-fallback/1`（回落前试选可执行局部提议）")
  lines.push(`- 计划侧：layered=true，evolutionV3=true，turnSolver 关闭（TURN_SOLVER_DISABLED）`)
  lines.push(`- 对手侧：layered=false，evolutionV3=false，三臂同一牌表与座次`)
  lines.push(`- 并发度：${summary.options.concurrency}`)
  lines.push(`- 完整矩阵：5 棵冻结计划 × 3 个对手 × 16 个原始种子 × 双座次 = 480 个身份 × 3 臂 = 1,440 局`)
  lines.push("")
  lines.push("## 覆盖与完整性", "")
  lines.push(`期望 ${summary.completeness.expectedPairs} 个身份对、${summary.completeness.expectedGames} 局；实际完成 ${summary.completeness.completedPairs} 个身份对、${summary.completeness.completedGames} 局。完整矩阵：${summary.fullMatrix ? "是" : "否"}。`)
  lines.push("")
  lines.push(`配对/完整性错误：${summary.completeness.faultCount} 条；完整性检查：${summary.completeness.ok ? "通过" : "未通过"}。`)
  if (summary.completeness.faults.length > 0) {
    lines.push("", "错误清单：", "")
    for (const fault of summary.completeness.faults.slice(0, 50)) lines.push(`- \`${fault}\``)
  }
  lines.push("")
  lines.push("## 配对胜率与分歧", "")
  lines.push("W/L/D 以计划侧结果为准。`pairedDelta = treatmentWin(1/0) - baselineWin(1/0)`，平局取 0。bootstrap 以原始种子为 cluster 有放回重抽 16 个 cluster，共 10,000 次，取 2.5% / 97.5% 分位。")
  lines.push("")
  const comparisonList = Object.values(summary.comparisons)
  lines.push("| 比较 | 基准 W/L/D | 基准胜率 | 处理 W/L/D | 处理胜率 | ΔWR | pairedDelta | bootstrap 95% CI | L→W | W→L | 精确 McNemar p |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|")
  for (const comparison of comparisonList) {
    const ci = comparison.bootstrap.ci95
    lines.push(`| ${comparison.label} | ${comparison.baseline.win}/${comparison.baseline.loss}/${comparison.baseline.draw} | ${pct(comparison.baseline.winRate)} | ${comparison.treatment.win}/${comparison.treatment.loss}/${comparison.treatment.draw} | ${pct(comparison.treatment.winRate)} | ${ppText(comparison.deltaWinRate)} | ${ppText(comparison.pairedDeltaMean)} | [${ppText(ci.lower)}, ${ppText(ci.upper)}] | ${comparison.discordant.fromLossToWin} | ${comparison.discordant.fromWinToLoss} | ${pText(comparison.mcnemarP)} |`)
  }
  lines.push("")
  for (const comparison of comparisonList) {
    lines.push(`### ${comparison.label}：分歧矩阵`, "")
    lines.push("| 基准 \\ 处理 | →W | →L | →D |")
    lines.push("|---|---:|---:|---:|")
    for (const from of ["W", "L", "D"] as const) {
      lines.push(`| ${from} | ${comparison.flips[`${from}→W`] ?? 0} | ${comparison.flips[`${from}→L`] ?? 0} | ${comparison.flips[`${from}→D`] ?? 0} |`)
    }
    lines.push("")
    for (const [label, key] of [["L→W", "lossToWin"], ["W→L", "winToLoss"]] as const) {
      const samples = comparison.samples[key]
      if (samples.length === 0) continue
      lines.push(`${label} 样例（最多 5 条）：`, "")
      samples.forEach((sample, index) => {
        lines.push(`${index + 1}. 计划 ${sample.planKey}；对手 ${sample.opponent}；seed ${sample.seed}；座次 ${sample.side}；${sample.fromOutcome} → ${sample.toOutcome}`)
      })
      lines.push("")
    }
  }
  lines.push("## 行为诊断", "")
  lines.push("口径：`改选` = trace 条目带 `intentPolicy.preFallbackBorrow` 的回落前借用；`重评切换` = `intentPolicy.reevalSwitch`；`回落至全局/phase` = 有活跃意图但命中规则非该意图局部/脚本且非 reflex（即 Tier 0 与活跃意图头均未执行，落到 phase/global 层）；`回落至兜底` = `fallbackUsed === true`；`意图切换` = action 条目 `intent.transition` 非空且非 entry；`2 步震荡` = 连续决策点意图 id 呈现 X→Y→X；`脚本中断` = 脚本事件 `abort`。")
  lines.push("")
  lines.push("| 臂 | action 点 | 改选(借用) | 重评切换 | 回落至全局/phase | 回落至兜底 | 意图切换 | 2 步短周期震荡 | 脚本中断 | 总耗时(s) | 平均每局耗时(ms) |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const arm of ARM_KEYS) {
    const elapsed = summary.elapsed[arm]
    lines.push(behaviorRow(ARM_LABEL[arm], summary.behavior[arm], elapsed.totalMs, elapsed.games))
  }
  lines.push("")
  lines.push("### 改选与回落明细", "")
  for (const arm of ARM_KEYS) {
    const behavior = summary.behavior[arm]
    const fromEntries = Object.entries(behavior.borrowFromIntents).sort((a, b) => b[1] - a[1])
    const intoEntries = Object.entries(behavior.borrowIntoIntents).sort((a, b) => b[1] - a[1])
    const policyEntries = Object.entries(behavior.fallbackByPolicy).sort((a, b) => b[1] - a[1])
    lines.push(`- ${ARM_LABEL[arm]}：改选来源意图 ${fromEntries.length === 0 ? "无" : fromEntries.map(([k, v]) => `${k}=${v}`).join("，")}；借用目标意图 ${intoEntries.length === 0 ? "无" : intoEntries.map(([k, v]) => `${k}=${v}`).join("，")}；回落策略分布 ${policyEntries.length === 0 ? "无" : policyEntries.map(([k, v]) => `${k}=${v}`).join("，")}`)
  }
  lines.push("")
  lines.push("### 按计划明细", "")
  lines.push("| 计划 | 臂 | W | L | D | 胜率 | action 点 | 改选 | 重评切换 | 回落至全局/phase | 回落至兜底 | 意图切换 | 2 步震荡 | 脚本中断 | 总耗时(s) |")
  lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const plan of summary.planBreakdown) {
    for (const arm of ARM_KEYS) {
      const stats = plan.arms[arm]
      const behavior = plan.behavior[arm]
      lines.push(`| ${plan.planKey} | ${ARM_LABEL[arm]} | ${stats.win} | ${stats.loss} | ${stats.draw} | ${pct(stats.winRate)} | ${behavior.actionPoints} | ${behavior.borrowCount} | ${behavior.reevalSwitchCount} | ${behavior.fallbackToGlobalCount} | ${behavior.fallbackCount} | ${behavior.intentTransitions} | ${behavior.twoStepOscillations} | ${behavior.scriptAborts} | ${(stats.elapsedMs / 1000).toFixed(1)} |`)
    }
  }
  lines.push("")
  lines.push("### 分计划三臂配对差异", "")
  lines.push("| 计划 | 比较 | 基准胜率 | 处理胜率 | ΔWR | L→W | W→L |")
  lines.push("|---|---|---:|---:|---:|---:|---:|")
  for (const plan of summary.planBreakdown) {
    for (const [key, delta] of Object.entries(plan.deltas)) {
      const [from, to] = key.split("→") as [ArmKey, ArmKey]
      const title = `${ARM_LABEL[from]} → ${ARM_LABEL[to]}`
      lines.push(`| ${plan.planKey} | ${title} | ${pct(plan.arms[from].winRate)} | ${pct(plan.arms[to].winRate)} | ${ppText(delta.deltaWinRate)} | ${delta.lossToWin} | ${delta.winToLoss} |`)
    }
  }
  lines.push("")
  lines.push("## p3-tool-prob-206 剖析（含 b_chongyun 活跃回落场景）", "")
  const focus = summary.focusPlan
  if (focus.planBreakdown === null || focus.chongyun === null) {
    lines.push("本次选择不包含 `p3-tool-prob-206`，无此剖析。")
  } else {
    const plan = focus.planBreakdown
    lines.push(`计划 \`p3-tool-prob-206\`（${plan.label}，${plan.deckClass}，planId \`${plan.planId}\`）三臂成绩与行为：`, "")
    lines.push("| 臂 | W | L | D | 胜率 | action 点 | 改选 | 重评切换 | 回落至全局/phase | 回落至兜底 | b_chongyun 活跃点 | b_chongyun 活跃回落点 | b_chongyun 被借用点 | b_chongyun 命中规则 |")
    lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|")
    for (const arm of ARM_KEYS) {
      const stats = plan.arms[arm]
      const behavior = plan.behavior[arm]
      const rules = Object.entries(behavior.chongyunMatchedRules).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join("，") || "无"
      lines.push(`| ${ARM_LABEL[arm]} | ${stats.win} | ${stats.loss} | ${stats.draw} | ${pct(stats.winRate)} | ${behavior.actionPoints} | ${behavior.borrowCount} | ${behavior.reevalSwitchCount} | ${behavior.fallbackToGlobalCount} | ${behavior.fallbackCount} | ${behavior.chongyunActivePoints} | ${behavior.chongyunActiveFallthroughPoints} | ${behavior.chongyunBorrowCount} | ${rules} |`)
    }
    lines.push("")
    lines.push("`b_chongyun` 活跃点 = action 条目 `intent.id === \"b_chongyun\"`；活跃回落点 = 其中活跃意图局部/脚本未命中（落到全局/反射/兜底层，Tier 0 与活跃意图头均未执行）的点；被借用点 = `intentPolicy.preFallbackBorrow.fromIntentId === \"b_chongyun\"` 的点（以单拍借用方式沿用其他就绪意图动作）；回落至兜底另列 `fallbackUsed === true` 点数。")
    lines.push("")
    lines.push("三臂配对结果：", "")
    for (const [key, delta] of Object.entries(plan.deltas)) {
      const [from, to] = key.split("→") as [ArmKey, ArmKey]
      lines.push(`- ${ARM_LABEL[from]} → ${ARM_LABEL[to]}：ΔWR ${ppText(delta.deltaWinRate)}，L→W ${delta.lossToWin} 对，W→L ${delta.winToLoss} 对`)
    }
  }
  lines.push("")
  lines.push("## 三臂 behaviorId 核对", "")
  lines.push("同树、仅执行策略不同的三臂必须产出互异身份；`default` 兼容旧身份：无 V4 字段的旧树逐字节等于 `v3BehaviorId`，含 `reflexRules` 等 V4 字段的树按既有字段推导自动切 V4 身份（与 `behaviorIdOf(layers, null)` 完全相同）。", "")
  lines.push("| 计划 | base planId | 树含 V4 字段 | default ≡ behaviorIdOf(null) | default | entry-reeval/1 | pre-fallback/1 | 三臂互异 |")
  lines.push("|---|---|---|---|---|---|---|---|")
  for (const check of summary.behaviorIds) {
    lines.push(`| ${check.planKey} | ${check.planId} | ${check.treeTriggersV4 ? `是（${check.v4Fields.slice(0, 4).join(", ")}）` : "否"} | ${check.defaultCompat ? "是" : "否"} | \`${check.defaultId.slice(0, 16)}…\` | \`${check.entryReevalId.slice(0, 16)}…\` | \`${check.preFallbackId.slice(0, 16)}…\` | ${check.allDistinct ? "是" : "否"} |`)
  }
  lines.push("")
  lines.push(`无 V4 字段基线树的兼容性硬核对（\`behaviorIdOf(layers, null) === v3BehaviorId(layers)\`）：${summary.behaviorIds.every((check) => check.defaultEqualsPlainV3) ? "通过" : "未通过"}。`)
  lines.push("")
  lines.push("完整身份（sha256）：", "")
  for (const check of summary.behaviorIds) {
    lines.push(`- ${check.planKey}：default=\`${check.defaultId}\`；v3BehaviorId=\`${check.v3Id}\`；entry-reeval/1=\`${check.entryReevalId}\`；pre-fallback/1=\`${check.preFallbackId}\``)
  }
  lines.push("")
  lines.push("## 证据边界", "")
  for (const boundary of summary.evidenceBoundaries) lines.push(`- ${boundary}`)
  lines.push("")
  return lines.join("\n")
}

async function loadCheckpoints(
  pairsDir: string,
  expected: ReadonlyMap<string, Identity>,
  plans: ReadonlyMap<string, { planId: string }>,
  baseArm: BaseArm,
): Promise<{ byKey: Map<string, PairRecord>; skipped: number; stale: number }> {
  const byKey = new Map<string, PairRecord>()
  let skipped = 0
  let stale = 0
  let files: string[]
  try {
    files = await readdir(pairsDir)
  } catch {
    return { byKey, skipped, stale }
  }
  for (const file of files) {
    if (!file.endsWith(".json")) continue
    const key = file.slice(0, -5)
    const identity = expected.get(key)
    if (identity === undefined) { skipped++; continue }
    let pair: PairRecord
    try {
      pair = await readJson<PairRecord>(pairsDir + "/" + file)
    } catch { skipped++; continue }
    if (pair.schema !== PAIR_SCHEMA || pair.key !== key || pair.baseArm !== baseArm
      || pair.arms?.default === undefined || pair.arms?.entry_reeval === undefined || pair.arms?.pre_fallback === undefined) {
      stale++
      continue
    }
    const planMeta = plans.get(identity.planKey)
    if (planMeta === undefined || pair.plan.planId !== planMeta.planId) { stale++; continue }
    byKey.set(key, pair)
  }
  return { byKey, skipped, stale }
}

function commandOf(): string {
  const args = process.argv.slice(2).filter((arg) => arg !== "--")
  const quoted = args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg))
  const tail = quoted.length > 0 ? ` -- ${quoted.join(" ")}` : ""
  return `pnpm exec gnx scripts/analysis/p5-reeval-ab-verify.ts${tail}`
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const started = Date.now()
  const data = getData(GAME_VERSION)
  const loaded = await loadDefinitions(data)
  const allPlans = loaded.plans.filter((plan) => options.planKeys === null || options.planKeys.includes(plan.key))
  const selectedPlans = (options.smoke ? allPlans.slice(0, 1) : allPlans)
  const allOpponents = loaded.opponents.filter((opponent) => options.opponentKeys === null || options.opponentKeys.includes(opponent.key))
  const selectedOpponents = (options.smoke ? allOpponents.slice(0, 1) : allOpponents)
  const selectedSeeds = (options.seeds ?? SEEDS).slice(0, options.smoke ? 1 : undefined)
  if (selectedPlans.length === 0 || selectedOpponents.length === 0 || selectedSeeds.length === 0) {
    throw new Error("empty selected test set")
  }
  const fullMatrix = (options.planKeys === null || options.planKeys.length === selectedPlans.length)
    && (options.opponentKeys === null || options.opponentKeys.length === selectedOpponents.length)
    && (options.seeds === null || selectedSeeds.length === SEEDS.length)
    && loaded.plans.length === selectedPlans.length && loaded.opponents.length === selectedOpponents.length
    && SEEDS.every((seed) => selectedSeeds.includes(seed))
  const expectedIdentities: Identity[] = []
  for (const plan of selectedPlans) {
    for (const opponent of selectedOpponents) {
      for (const seed of selectedSeeds) {
        for (const side of [0, 1] as const) {
          const basePlan = options.baseArm === "B" ? plan.variantB : plan.plan
          expectedIdentities.push({
            key: `${plan.key}__${opponent.key}__${seed}__s${side}`,
            planKey: plan.key,
            planId: basePlan.planId,
            planPath: plan.path,
            deckClass: plan.deckClass,
            opponent: opponent.key,
            seed,
            side,
          })
        }
      }
    }
  }
  const pairsDir = join(options.outDir, "pairs")
  await mkdir(options.outDir, { recursive: true })
  await mkdir(pairsDir, { recursive: true })
  const planMeta = new Map(selectedPlans.map((plan) => [plan.key, { planId: (options.baseArm === "B" ? plan.variantB : plan.plan).planId }]))
  const pairByKey = new Map<string, PairRecord>()
  if (options.resume || options.reportOnly) {
    const loadedPairs = await loadCheckpoints(pairsDir, new Map(expectedIdentities.map((identity) => [identity.key, identity])), planMeta, options.baseArm)
    for (const [key, pair] of loadedPairs.byKey) pairByKey.set(key, pair)
    console.log(`[reeval-ab] checkpoints loaded=${pairByKey.size} stale=${loadedPairs.stale} skipped=${loadedPairs.skipped}`)
  }
  if (!options.reportOnly) {
    const pending = expectedIdentities.filter((identity) => !pairByKey.has(identity.key))
    const errors: string[] = []
    let cursor = 0
    let completed = 0
    const worker = async (): Promise<void> => {
      while (cursor < pending.length) {
        const identity = pending[cursor++]
        const plan = selectedPlans.find((item) => item.key === identity.planKey)!
        const opponent = selectedOpponents.find((item) => item.key === identity.opponent)!
        try {
          const pair = await runPair(identity, plan, opponent, options.baseArm, data)
          await writeTextAtomic(join(pairsDir, `${identity.key}.json`), `${JSON.stringify(pair)}\n`)
          pairByKey.set(pair.key, pair)
          completed++
          const faults = pair.plan.faults.length + pair.arms.entry_reeval.faults.length + pair.arms.pre_fallback.faults.length
          console.log(`[reeval-ab] ${completed}/${pending.length} ${identity.key} default=${pair.arms.default.outcome} reeval=${pair.arms.entry_reeval.outcome} prefallback=${pair.arms.pre_fallback.outcome} faults=${faults}`)
        } catch (error) {
          const message = `${identity.key}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`
          errors.push(message)
          console.error(`[reeval-ab] ERROR ${message}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(options.concurrency, pending.length) }, () => worker()))
    if (errors.length > 0) {
      await writeTextAtomic(join(options.outDir, "errors.json"), `${JSON.stringify(errors, null, 2)}\n`)
      throw new Error(`${errors.length} pair(s) failed; successful pairs can be reused with --resume`)
    }
  }
  const pairs = expectedIdentities.map((identity) => pairByKey.get(identity.key)).filter((pair): pair is PairRecord => pair !== undefined)
  if (pairs.length !== expectedIdentities.length) {
    throw new Error(`incomplete pairs: ${pairs.length}/${expectedIdentities.length}; run with --resume or --report-only on a completed directory`)
  }
  const comparisons: Record<string, ComparisonSummary> = {}
  for (const comparison of COMPARISONS) {
    comparisons[`${comparison.from}→${comparison.to}`] = compareArms(pairs, comparison.from, comparison.to, comparison.label)
  }
  const behavior: Record<ArmKey, ArmBehavior> = {
    default: emptyBehavior(),
    entry_reeval: emptyBehavior(),
    pre_fallback: emptyBehavior(),
  }
  const elapsed: Record<ArmKey, { totalMs: number; meanMs: number; games: number }> = {
    default: { totalMs: 0, meanMs: 0, games: pairs.length },
    entry_reeval: { totalMs: 0, meanMs: 0, games: pairs.length },
    pre_fallback: { totalMs: 0, meanMs: 0, games: pairs.length },
  }
  const faultList: string[] = []
  for (const pair of pairs) {
    for (const arm of ARM_KEYS) {
      const record = pair.arms[arm]
      mergeBehavior(behavior[arm], record.behavior)
      elapsed[arm].totalMs += record.elapsedMs
      for (const fault of record.faults) faultList.push(`${arm}:${pair.key}:${fault}`)
    }
  }
  for (const arm of ARM_KEYS) elapsed[arm].meanMs = elapsed[arm].games > 0 ? elapsed[arm].totalMs / elapsed[arm].games : 0
  const planBreakdown: PlanBreakdown[] = selectedPlans.map((plan) => {
    const planPairs = pairs.filter((pair) => pair.planKey === plan.key)
    const arms = {} as PlanBreakdown["arms"]
    const planBehavior = {} as Record<ArmKey, ArmBehavior>
    for (const arm of ARM_KEYS) {
      const stats = { win: 0, loss: 0, draw: 0, games: 0, winRate: 0, actionPoints: 0, elapsedMs: 0 }
      const total = emptyBehavior()
      for (const pair of planPairs) {
        const record = pair.arms[arm]
        stats[record.outcome]++
        stats.games++
        stats.actionPoints += record.behavior.actionPoints
        stats.elapsedMs += record.elapsedMs
        mergeBehavior(total, record.behavior)
      }
      stats.winRate = stats.games > 0 ? stats.win / stats.games : 0
      arms[arm] = stats
      planBehavior[arm] = total
    }
    const deltas: PlanBreakdown["deltas"] = {}
    for (const comparison of COMPARISONS) {
      let lossToWin = 0
      let winToLoss = 0
      for (const pair of planPairs) {
        const from = pair.arms[comparison.from].outcome
        const to = pair.arms[comparison.to].outcome
        if (from === "loss" && to === "win") lossToWin++
        if (from === "win" && to === "loss") winToLoss++
      }
      deltas[`${comparison.from}→${comparison.to}`] = {
        deltaWinRate: arms[comparison.to].winRate - arms[comparison.from].winRate,
        lossToWin,
        winToLoss,
      }
    }
    return {
      planKey: plan.key,
      label: plan.label,
      deckClass: plan.deckClass,
      planId: (options.baseArm === "B" ? plan.variantB : plan.plan).planId,
      arms,
      deltas,
      behavior: planBehavior,
    }
  })
  const focusBreakdown = planBreakdown.find((item) => item.planKey === "p3-tool-prob-206") ?? null
  const chongyun = focusBreakdown === null ? null : {
    default: focusBreakdown.behavior.default,
    entry_reeval: focusBreakdown.behavior.entry_reeval,
    pre_fallback: focusBreakdown.behavior.pre_fallback,
  }
  const behaviorIds = behaviorIdChecks(selectedPlans, options.baseArm)
  const generatedAt = new Date().toISOString()
  const durationMs = Date.now() - started
  const summary: Summary = {
    schema: SUMMARY_SCHEMA,
    generatedAt,
    durationMs,
    command: commandOf(),
    options: { ...options, outDir: displayPath(options.outDir) },
    gameVersion: GAME_VERSION,
    fullMatrix,
    baseArm: options.baseArm,
    seeds: selectedSeeds,
    plans: selectedPlans.map((plan) => ({
      key: plan.key,
      label: plan.label,
      deckClass: plan.deckClass,
      path: plan.path,
      planId: (options.baseArm === "B" ? plan.variantB : plan.plan).planId,
    })),
    opponents: selectedOpponents.map((opponent) => ({ key: opponent.key, planId: opponent.plan.planId })),
    completeness: {
      expectedPairs: expectedIdentities.length,
      completedPairs: pairs.length,
      expectedGames: expectedIdentities.length * ARMS.length,
      completedGames: pairs.length * ARMS.length,
      faults: faultList,
      faultCount: faultList.length,
      ok: pairs.length === expectedIdentities.length && faultList.length === 0,
    },
    comparisons,
    behavior,
    elapsed,
    planBreakdown,
    focusPlan: { planKey: "p3-tool-prob-206", planBreakdown: focusBreakdown, chongyun },
    behaviorIds,
    evidenceBoundaries: [
      "固定 5 棵冻结 GamePlanV2（默认 B 变体）与 3 个冻结对手计划、16 个原始种子、双座次、v4.0.0；不外推到其他牌组、版本或种子分布。",
      "三臂在同一身份上使用同一 deriveGameSeeds 派生种子、同一牌表顺序与座次；计划侧仅 intentExecutionPolicy 不同，对手侧完全一致。",
      "default 臂身份等于 behaviorIdOf(layers, null)（无 V4 字段的旧树逐字节等于 v3BehaviorId；含 reflexRules 等 V4 字段的树按字段自动推导切 V4 身份）；entry-reeval/1 与 pre-fallback/1 通过 v4 运行配置 executionPolicy 进入身份哈希，三臂互异。",
      "配对胜率与差值为同种子配对；bootstrap 以原始种子为 cluster（16 个），区间只描述固定计划/对手/引擎下的统计波动，不覆盖计划选择或版本变化。",
      "精确 McNemar 双侧 p 仅基于不一致对（L→W 与 W→L）；无分歧对时为 n/a。",
      "行为诊断来自 trace 动作条目的 intentPolicy / intent / fallbackUsed / script 事件字段，只描述执行期读数，不证明因果收益。",
      "本实验为短期行为对照：pre-fallback/1 采用单拍借用（保持原活跃意图指针、计数与脚本游标），entry-reeval/1 为持久切换并重置计数/游标。",
      "脚本不调用模型或网络服务；配对检查点保存在输出目录 pairs/ 下，可用 --resume 复用、--report-only 重算。",
    ],
  }
  const report = renderReport(summary)
  await writeTextAtomic(join(options.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
  await writeTextAtomic(join(options.outDir, "REPORT.md"), report)
  console.log(`[reeval-ab] wrote ${join(options.outDir, "summary.json")} and REPORT.md`)
  console.log(`[reeval-ab] pairs=${pairs.length} games=${pairs.length * 3} default=${summary.comparisons["default→entry_reeval"].baseline.win}/${summary.comparisons["default→entry_reeval"].baseline.loss}/${summary.comparisons["default→entry_reeval"].baseline.draw} reeval=${summary.comparisons["default→entry_reeval"].treatment.win}/${summary.comparisons["default→entry_reeval"].treatment.loss}/${summary.comparisons["default→entry_reeval"].treatment.draw} prefallback=${summary.comparisons["default→pre_fallback"].treatment.win}/${summary.comparisons["default→pre_fallback"].treatment.loss}/${summary.comparisons["default→pre_fallback"].treatment.draw} faults=${faultList.length}`)
}

if (import.meta.main) await main()
