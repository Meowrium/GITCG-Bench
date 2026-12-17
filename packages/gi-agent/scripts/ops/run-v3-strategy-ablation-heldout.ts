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

/**
 * `run-v3-strategy-ablation-heldout` — V3 策略改进消融（同一 `v3-mental` 架构内
 * 跨 bundle / 跨复本的 A/B/C/D/D2/D3）一次性封存池 `H` 盲测脚本。
 *
 * - 缺省 `--dry-run`：仅做全量预检（config / preflight / training-summary /
 *   acceptV3PortfolioArtifact 语义重算校验 / 冻结对手一致性 / claim 未消费 /
 *   `planV3Games` / `--max-games`），不写 claim、不跑对局；
 * - `--execute`：写入一次性 `heldout-claims/<key>.json`（每个唯一 H 种子集仅
 *   认领一次），在独立 `BudgetLedger`（`calls=0, tokens=0`）监督下跑全量 `H`
 *   引擎对局，并输出逐臂胜率与成对 CRN 聚类 bootstrap / 精确符号检验报告。
 */

import { createHash } from "node:crypto"
import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Version } from "@gi-tcg/core"
import { acceptV3PortfolioArtifact } from "../../src/runtime/plan-oneshot/evolution/v3-actors.js"
import { BudgetLedger } from "../../src/runtime/plan-oneshot/evolution/v3-budget.js"
import {
  parseV3Config,
  v3ConfigRunIdentityOf,
  type V3ConfigV1,
  type V3OpponentV1,
  type V3StrategyProfile,
} from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import {
  planV3Games,
  runV3Games,
  type V3GamesRequest,
  type V3OpponentSpec,
  type V3PairedTerminalRow,
  type V3ScheduleEntry,
} from "../../src/runtime/plan-oneshot/evolution/v3-games.js"
import {
  claimHeldoutPoolOnce,
  heldoutClaimsRootOf,
  heldoutPoolClaimKeyOf,
} from "../../src/runtime/plan-oneshot/evolution/v3-postfreeze-games.js"
import {
  pairedReadingOf,
  seedPairOf,
  type GatePairedReading,
  type GateSeedPairReading,
  type GateSideGame,
} from "../../src/runtime/plan-oneshot/plan-gate.js"
import {
  assertSeedPoolsV1,
  parseSeedPoolsV1,
  type SeedPoolsV1,
} from "../../src/runtime/plan-oneshot/seed-pools.js"

export const HELDOUT_SPEC_SCHEMA = "v3-strategy-ablation-heldout-spec/1" as const
export const HELDOUT_REPORT_SCHEMA = "v3-strategy-ablation-heldout-report/1" as const

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

const USAGE = [
  "usage: run-v3-strategy-ablation-heldout -- --spec <path> --out <dir>",
  "  [--dry-run | --execute --max-games <N>]",
  "  [--claims-dir <dir>] [--trace-signatures full|lean] [--concurrency <N>]",
].join(" ")

export interface HeldoutSpecArmInput {
  readonly arm: string
  readonly profile: V3StrategyProfile
  readonly runDir: string
  readonly bundleRoot: string
}

export interface HeldoutSpecGroupInput {
  readonly id: string
  readonly deck: string
  readonly rep: string
  readonly heldoutPoolId: string
  readonly seedPoolsPath: string
  readonly arms: readonly HeldoutSpecArmInput[]
}

export interface HeldoutAblationSpecV1 {
  readonly schema: typeof HELDOUT_SPEC_SCHEMA
  readonly groups: readonly HeldoutSpecGroupInput[]
}

export interface HeldoutAblationCliOptions {
  readonly specPath: string
  readonly outDir: string
  readonly execute: boolean
  readonly maxGames?: number
  readonly claimsDir?: string
  readonly traceSignatures: "full" | "lean"
  readonly concurrency?: number
}

export function parseHeldoutAblationArgs(argv: readonly string[]): HeldoutAblationCliOptions {
  const args = argv.filter((a) => a !== "--")
  let specPath: string | undefined
  let outDir: string | undefined
  let dryRun = false
  let execute = false
  let maxGames: number | undefined
  let claimsDir: string | undefined
  let traceSignatures: "full" | "lean" | undefined
  let concurrency: number | undefined

  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    if (flag === "--dry-run") {
      dryRun = true
      continue
    }
    if (flag === "--execute") {
      execute = true
      continue
    }
    const val = args[++i]
    if (val === undefined || val.startsWith("--")) {
      throw new Error(USAGE)
    }
    if (flag === "--spec") {
      specPath = val
    } else if (flag === "--out") {
      outDir = val
    } else if (flag === "--max-games") {
      const parsed = Number(val)
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`--max-games 必须为非负整数（实为 ${val}）\n${USAGE}`)
      }
      maxGames = parsed
    } else if (flag === "--claims-dir") {
      claimsDir = val
    } else if (flag === "--trace-signatures") {
      if (traceSignatures !== undefined || (val !== "full" && val !== "lean")) {
        throw new Error(`--trace-signatures 需为 full|lean（实为 ${val}）\n${USAGE}`)
      }
      traceSignatures = val
    } else if (flag === "--concurrency") {
      const parsed = Number(val)
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new Error(`--concurrency 必须为正整数（实为 ${val}）\n${USAGE}`)
      }
      concurrency = parsed
    } else {
      throw new Error(`未知参数 ${flag}\n${USAGE}`)
    }
  }

  if (!specPath || !outDir || (dryRun && execute)) {
    throw new Error(USAGE)
  }
  if (execute && maxGames === undefined) {
    throw new Error(`--execute 必须显式给出 --max-games\n${USAGE}`)
  }

  return {
    specPath: resolve(PACKAGE_ROOT, specPath),
    outDir: resolve(PACKAGE_ROOT, outDir),
    execute,
    ...(maxGames !== undefined ? { maxGames } : {}),
    ...(claimsDir !== undefined ? { claimsDir: resolve(PACKAGE_ROOT, claimsDir) } : {}),
    traceSignatures: traceSignatures ?? "lean",
    ...(concurrency !== undefined ? { concurrency } : {}),
  }
}

export interface HeldoutSliceScore {
  readonly games: number
  readonly wins: number
  readonly losses: number
  readonly draws: number
  readonly winRate: number
  readonly winRatePct: number
}

export interface HeldoutV5Comparison {
  readonly behaviorId: string
  readonly source: string
  readonly v5: Readonly<Record<string, HeldoutSliceScore>>
  readonly deltaVsV5Pct: Readonly<Record<string, number>>
}

export interface HeldoutArmSummary {
  readonly arm: string
  readonly profile: V3StrategyProfile
  readonly behaviorId: string
  readonly selectedPortfolio: string
  readonly games: number
  readonly slices: Readonly<Record<string, HeldoutSliceScore>>
  readonly v5Comparison: HeldoutV5Comparison | null
}

export interface HeldoutPairwiseSliceReading {
  readonly n: number
  readonly meanDiffPp: number
  readonly equivDeltaWrPp: number
  readonly ci95LowerPp: number | null
  readonly ci95UpperPp: number | null
  readonly pValueTwoSided: number
  readonly revisedBetter: number
  readonly baseBetter: number
  readonly ties: number
  readonly decisivePairs: number
}

export interface HeldoutPairwiseComparison {
  readonly label: string
  readonly baseArm: string
  readonly revisedArm: string
  readonly slices: Readonly<Record<string, HeldoutPairwiseSliceReading>>
}

export interface HeldoutGroupAnalysis {
  readonly id: string
  readonly deck: string
  readonly rep: string
  readonly heldoutPoolId: string
  readonly rawSeedsCount: number
  readonly armSummaries: readonly HeldoutArmSummary[]
  readonly pairwise: readonly HeldoutPairwiseComparison[]
}

export interface HeldoutArmInputForAnalysis {
  readonly arm: string
  readonly profile: V3StrategyProfile
  readonly behaviorId: string
  readonly selectedPortfolio: string
  readonly pairedRows: readonly V3PairedTerminalRow[]
  readonly v5Scores?: Readonly<{ source: string; slices: Readonly<Record<string, HeldoutSliceScore>> }> | null
}

export interface HeldoutGroupInputForAnalysis {
  readonly id: string
  readonly deck: string
  readonly rep: string
  readonly heldoutPoolId: string
  readonly rawSeedsCount: number
  readonly arms: readonly HeldoutArmInputForAnalysis[]
}

const SLICE_ORDER = ["train-water", "train-geo", "evo", "pub-a", "pub-b", "pub", "all"] as const

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export function sliceScoreOf(wins: number, losses: number, draws: number): HeldoutSliceScore {
  const games = wins + losses + draws
  const winRate = games === 0 ? 0 : (wins + 0.5 * draws) / games
  return {
    games,
    wins,
    losses,
    draws,
    winRate,
    winRatePct: winRate * 100,
  }
}

export function summarizePairedRowsBySlice(
  rows: readonly V3PairedTerminalRow[],
): Record<string, HeldoutSliceScore> {
  const accum = new Map<string, { wins: number; losses: number; draws: number }>()
  const add = (key: string, wins: number, losses: number, draws: number): void => {
    const cur = accum.get(key)
    if (cur === undefined) accum.set(key, { wins, losses, draws })
    else {
      cur.wins += wins
      cur.losses += losses
      cur.draws += draws
    }
  }
  for (const row of rows) {
    add(row.opponentId, row.candidateWins, row.candidateLosses, row.draws)
    add(row.roster === "evolution" ? "evo" : "pub", row.candidateWins, row.candidateLosses, row.draws)
    add("all", row.candidateWins, row.candidateLosses, row.draws)
  }
  const out: Record<string, HeldoutSliceScore> = {}
  const keys = [
    ...SLICE_ORDER.filter((k) => accum.has(k)),
    ...[...accum.keys()].filter((k) => !(SLICE_ORDER as readonly string[]).includes(k)).sort(),
  ]
  for (const key of keys) {
    const entry = accum.get(key)!
    out[key] = sliceScoreOf(entry.wins, entry.losses, entry.draws)
  }
  return out
}

function sideGamesBySliceOf(rows: readonly V3PairedTerminalRow[]): Map<string, GateSideGame[]> {
  const bySlice = new Map<string, GateSideGame[]>()
  const push = (sliceKey: string, game: GateSideGame): void => {
    const list = bySlice.get(sliceKey)
    if (list === undefined) bySlice.set(sliceKey, [game])
    else list.push(game)
  }
  for (const row of rows) {
    const g0: GateSideGame = {
      seed: row.seed,
      planSide: row.side0.planSide,
      winner: row.side0.winner,
      rounds: row.side0.rounds,
      gameDir: row.side0.gameDir,
    }
    const g1: GateSideGame = {
      seed: row.seed,
      planSide: row.side1.planSide,
      winner: row.side1.winner,
      rounds: row.side1.rounds,
      gameDir: row.side1.gameDir,
    }
    const rosterKey = row.roster === "evolution" ? "evo" : "pub"
    push(row.opponentId, g0)
    push(row.opponentId, g1)
    push(rosterKey, g0)
    push(rosterKey, g1)
    push("all", g0)
    push("all", g1)
  }
  return bySlice
}

function pairReadingsForSlice(
  baseGames: readonly GateSideGame[],
  revisedGames: readonly GateSideGame[],
  opponentSlices: boolean,
): GatePairedReading {
  if (opponentSlices) {
    const byKey = (games: readonly GateSideGame[]): Map<string, GateSideGame> => {
      const m = new Map<string, GateSideGame>()
      for (const g of games) {
        const key = `${g.seed}|${g.planSide}`
        if (m.has(key)) throw new Error(`duplicate (seed, planSide) ${key} within opponent slice`)
        m.set(key, g)
      }
      return m
    }
    const bm = byKey(baseGames)
    const rm = byKey(revisedGames)
    if (bm.size !== rm.size) {
      throw new Error(`CRN size mismatch in opponent slice (${bm.size} vs ${rm.size})`)
    }
    const pairs: GateSeedPairReading[] = []
    for (const key of [...bm.keys()].sort()) {
      const b = bm.get(key)!
      const r = rm.get(key)
      if (r === undefined) throw new Error(`missing revised key ${key} in opponent slice`)
      pairs.push(seedPairOf(b, r))
    }
    return pairedReadingOf(pairs, { clusterBySeed: true })
  }

  // Multi-opponent aggregate (`evo`, `pub`, `all`): rely on identical insertion order
  // across CRN rows and verify exact `(seed, planSide)` match pairwise.
  if (baseGames.length !== revisedGames.length) {
    throw new Error(`CRN aggregate size mismatch (${baseGames.length} vs ${revisedGames.length})`)
  }
  const pairs: GateSeedPairReading[] = []
  for (let i = 0; i < baseGames.length; i++) {
    pairs.push(seedPairOf(baseGames[i]!, revisedGames[i]!))
  }
  return pairedReadingOf(pairs, { clusterBySeed: true })
}

function toPairwiseSliceReading(reading: GatePairedReading): HeldoutPairwiseSliceReading {
  return {
    n: reading.n,
    meanDiffPp: reading.meanDiffPp,
    equivDeltaWrPp: reading.equivDeltaWrPp,
    ci95LowerPp: reading.ci === null ? null : reading.ci.lower * 100,
    ci95UpperPp: reading.ci === null ? null : reading.ci.upper * 100,
    pValueTwoSided: reading.sign.pValueTwoSided,
    revisedBetter: reading.sign.revisedBetter,
    baseBetter: reading.sign.baseBetter,
    ties: reading.sign.ties,
    decisivePairs: reading.decisivePairs,
  }
}

function canonicalRowsForAggregate(rows: readonly V3PairedTerminalRow[]): readonly V3PairedTerminalRow[] {
  return [...rows].sort((a, b) => {
    if (a.opponentId !== b.opponentId) return a.opponentId < b.opponentId ? -1 : 1
    return a.seed - b.seed
  })
}

export function analyzeHeldoutGroup(input: HeldoutGroupInputForAnalysis): HeldoutGroupAnalysis {
  const armByName = new Map(input.arms.map((a) => [a.arm, a]))
  const sideGamesByArm = new Map<string, Map<string, GateSideGame[]>>()
  const armSummaries: HeldoutArmSummary[] = []

  for (const arm of input.arms) {
    const canonicalRows = canonicalRowsForAggregate(arm.pairedRows)
    const slices = summarizePairedRowsBySlice(canonicalRows)
    sideGamesByArm.set(arm.arm, sideGamesBySliceOf(canonicalRows))

    let v5Comparison: HeldoutV5Comparison | null = null
    if (arm.v5Scores !== null && arm.v5Scores !== undefined) {
      const deltaVsV5Pct: Record<string, number> = {}
      for (const [key, hScore] of Object.entries(slices)) {
        const v5Score = arm.v5Scores.slices[key]
        if (v5Score !== undefined) {
          deltaVsV5Pct[key] = hScore.winRatePct - v5Score.winRatePct
        }
      }
      v5Comparison = {
        behaviorId: arm.behaviorId,
        source: arm.v5Scores.source,
        v5: arm.v5Scores.slices,
        deltaVsV5Pct,
      }
    }

    armSummaries.push({
      arm: arm.arm,
      profile: arm.profile,
      behaviorId: arm.behaviorId,
      selectedPortfolio: arm.selectedPortfolio,
      games: slices.all?.games ?? 0,
      slices,
      v5Comparison,
    })
  }

  const pairSpecs: Array<{ base: string; revised: string }> = []
  if (armByName.has("A")) {
    for (const arm of input.arms) {
      if (arm.arm !== "A") pairSpecs.push({ base: "A", revised: arm.arm })
    }
  }
  const extraPairs: Array<[string, string]> = [
    ["B", "C"],
    ["D", "D2"],
    ["D", "D3"],
    ["D", "D4"],
    ["D2", "D3"],
    ["D3", "D4"],
    ["C", "D2"],
    ["C", "D3"],
    ["C", "D4"],
  ]
  for (const [base, revised] of extraPairs) {
    if (armByName.has(base) && armByName.has(revised)) {
      if (!pairSpecs.some((p) => p.base === base && p.revised === revised)) {
        pairSpecs.push({ base, revised })
      }
    }
  }

  const pairwise: HeldoutPairwiseComparison[] = []
  for (const { base, revised } of pairSpecs) {
    const baseSlices = sideGamesByArm.get(base)!
    const revisedSlices = sideGamesByArm.get(revised)!
    const sliceKeys = [
      ...SLICE_ORDER.filter((k) => baseSlices.has(k) && revisedSlices.has(k)),
      ...[...baseSlices.keys()]
        .filter((k) => !(SLICE_ORDER as readonly string[]).includes(k) && revisedSlices.has(k))
        .sort(),
    ]
    const comparedSlices: Record<string, HeldoutPairwiseSliceReading> = {}
    for (const key of sliceKeys) {
      const isSingleOpponent = key !== "all" && key !== "evo" && key !== "pub"
      const reading = pairReadingsForSlice(baseSlices.get(key)!, revisedSlices.get(key)!, isSingleOpponent)
      comparedSlices[key] = toPairwiseSliceReading(reading)
    }
    pairwise.push({
      label: `${revised} vs ${base}`,
      baseArm: base,
      revisedArm: revised,
      slices: comparedSlices,
    })
  }

  return {
    id: input.id,
    deck: input.deck,
    rep: input.rep,
    heldoutPoolId: input.heldoutPoolId,
    rawSeedsCount: input.rawSeedsCount,
    armSummaries,
    pairwise,
  }
}

interface VerifiedArmPlan {
  readonly arm: string
  readonly profile: V3StrategyProfile
  readonly runDir: string
  readonly bundleRoot: string
  readonly config: V3ConfigV1
  readonly behaviorId: string
  readonly selectedPortfolio: string
  readonly gamesRequest: V3GamesRequest
  readonly plannedGames: number
  readonly v5RatingSources: readonly string[]
}

interface VerifiedGroupPlan {
  readonly id: string
  readonly deck: string
  readonly rep: string
  readonly heldoutPoolId: string
  readonly seedPoolsPath: string
  readonly seedPoolsSha256: string
  readonly seedPools: SeedPoolsV1
  readonly claimKey: string
  readonly rawSeedsCount: number
  readonly arms: readonly VerifiedArmPlan[]
}

interface UniqueClaimPlan {
  readonly key: string
  readonly claimPath: string
  readonly heldoutPoolId: string
  readonly seedPools: SeedPoolsV1
  readonly groupIds: readonly string[]
}

export interface HeldoutPreflightResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly claimsRoot: string
  readonly groups: readonly VerifiedGroupPlan[]
  readonly uniqueClaims: readonly UniqueClaimPlan[]
  readonly totalPlannedGames: number
}

interface TrainingSummaryShape {
  readonly checkpoints?: readonly { round: number; portfolio: string; behaviorId: string }[]
  readonly selected?: { portfolio: string; behaviorId: string }
}

interface PreflightReceiptShape {
  readonly poolSha256?: string
}

function flattenOpponents(config: V3ConfigV1): Array<{ roster: "public" | "evolution"; opponent: V3OpponentV1 }> {
  return [
    ...config.publicOpponents.map((opponent) => ({ roster: "public" as const, opponent })),
    ...config.evolutionOpponents.flatMap((g) =>
      g.opponents.map((opponent) => ({ roster: "evolution" as const, opponent })),
    ),
  ]
}

function opponentFingerprint(config: V3ConfigV1): string {
  return JSON.stringify(
    flattenOpponents(config).map(({ roster, opponent }) => ({
      roster,
      id: opponent.id,
      deckCode: opponent.deckCode,
      planId: opponent.planId,
      planSha256: opponent.planSha256 ?? null,
    })),
  )
}

function toOpponentSpec(opponent: V3OpponentV1, bundleRoot: string): V3OpponentSpec {
  return {
    id: opponent.id,
    deckCode: opponent.deckCode,
    planPath: resolve(bundleRoot, opponent.planPath),
    planId: opponent.planId,
    ...(opponent.planSha256 !== undefined ? { planSha256: opponent.planSha256 } : {}),
  }
}

export async function preflightHeldoutAblation(opts: HeldoutAblationCliOptions): Promise<HeldoutPreflightResult> {
  const errors: string[] = []
  const claimsRoot = opts.claimsDir ?? heldoutClaimsRootOf(PACKAGE_ROOT)

  let specRaw: unknown
  try {
    specRaw = JSON.parse(await readFile(opts.specPath, "utf-8"))
  } catch (error) {
    throw new Error(`无法读取 spec 文件 ${opts.specPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const spec = specRaw as Partial<HeldoutAblationSpecV1>
  if (spec?.schema !== HELDOUT_SPEC_SCHEMA || !Array.isArray(spec.groups) || spec.groups.length === 0) {
    throw new Error(`spec schema 必须为 ${HELDOUT_SPEC_SCHEMA} 且包含非空 groups`)
  }

  const groups: VerifiedGroupPlan[] = []
  const claimsMap = new Map<string, UniqueClaimPlan & { groupIds: string[] }>()
  let totalPlannedGames = 0
  const seenGroupIds = new Set<string>()

  for (const group of spec.groups) {
    if (seenGroupIds.has(group.id)) {
      errors.push(`spec 组 id 重复: ${group.id}`)
      continue
    }
    seenGroupIds.add(group.id)

    const seedPoolsPath = resolve(PACKAGE_ROOT, group.seedPoolsPath)
    let seedPoolsRawText: string
    try {
      seedPoolsRawText = await readFile(seedPoolsPath, "utf-8")
    } catch (error) {
      errors.push(`组 ${group.id}: 无法读取 seed-pools 文件 ${seedPoolsPath}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const seedPoolsSha256 = sha256Hex(seedPoolsRawText)
    const parsedPools = parseSeedPoolsV1(JSON.parse(seedPoolsRawText) as unknown)
    if (parsedPools.config === null) {
      errors.push(`组 ${group.id}: seed-pools 解析失败: ${parsedPools.errors.join("; ")}`)
      continue
    }
    try {
      assertSeedPoolsV1(parsedPools.config)
    } catch (error) {
      errors.push(`组 ${group.id}: seed-pools 校验失败: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const seedPools = parsedPools.config
    const hPool = seedPools.pools.find((p) => p.id === group.heldoutPoolId)
    if (hPool === undefined || hPool.role !== "heldout" || hPool.rawSeeds.length === 0) {
      errors.push(`组 ${group.id}: heldout 池 ${group.heldoutPoolId} 缺失、角色非 heldout 或为空`)
      continue
    }

    const claimKey = heldoutPoolClaimKeyOf({ seedPools, heldoutPoolId: group.heldoutPoolId })
    const claimPath = join(claimsRoot, `${claimKey}.json`)
    if (await fileExists(claimPath)) {
      errors.push(`组 ${group.id}: 一次性 H 认领已存在（${claimPath}），拒绝重复消费 H`)
    }
    const existingClaim = claimsMap.get(claimKey)
    if (existingClaim === undefined) {
      claimsMap.set(claimKey, {
        key: claimKey,
        claimPath,
        heldoutPoolId: group.heldoutPoolId,
        seedPools,
        groupIds: [group.id],
      })
    } else {
      existingClaim.groupIds.push(group.id)
    }

    const verifiedArms: VerifiedArmPlan[] = []
    let referenceVersion: string | null = null
    let referenceDeckCode: string | null = null
    let referenceOpponents: string | null = null
    const seenArmIds = new Set<string>()

    for (const armSpec of group.arms) {
      if (seenArmIds.has(armSpec.arm)) {
        errors.push(`组 ${group.id}: 臂 ${armSpec.arm} 重复`)
        continue
      }
      seenArmIds.add(armSpec.arm)

      const runDir = resolve(PACKAGE_ROOT, armSpec.runDir)
      const bundleRoot = resolve(PACKAGE_ROOT, armSpec.bundleRoot)
      const manifestPath = join(runDir, "inputs", "manifest.json")
      const preflightPath = join(runDir, "inputs", "preflight.json")
      const summaryPath = join(runDir, "training-summary.json")

      let configRaw: unknown
      let preflightRaw: PreflightReceiptShape
      let summaryRaw: TrainingSummaryShape
      try {
        configRaw = JSON.parse(await readFile(manifestPath, "utf-8")) as unknown
        preflightRaw = JSON.parse(await readFile(preflightPath, "utf-8")) as PreflightReceiptShape
        summaryRaw = JSON.parse(await readFile(summaryPath, "utf-8")) as TrainingSummaryShape
      } catch (error) {
        errors.push(`${group.id}/${armSpec.arm}: 读取冻结输入/摘要失败: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }

      const parsedConfig = parseV3Config(configRaw)
      if (parsedConfig.config === null) {
        errors.push(`${group.id}/${armSpec.arm}: manifest 无效: ${parsedConfig.errors.join("; ")}`)
        continue
      }
      const config = parsedConfig.config
      if (config.strategyConfig?.profile !== armSpec.profile) {
        errors.push(
          `${group.id}/${armSpec.arm}: manifest strategyConfig.profile (${String(config.strategyConfig?.profile)}) ≠ spec (${armSpec.profile})`,
        )
      }
      if (preflightRaw.poolSha256 !== seedPoolsSha256) {
        errors.push(
          `${group.id}/${armSpec.arm}: inputs/preflight.json poolSha256 (${String(preflightRaw.poolSha256)}) ≠ ${seedPoolsSha256}`,
        )
      }

      const checkpoints = summaryRaw.checkpoints ?? []
      if (checkpoints.length !== config.rounds + 1) {
        errors.push(`${group.id}/${armSpec.arm}: checkpoints 数量 ${checkpoints.length} ≠ rounds+1 (${config.rounds + 1})`)
      }
      const selected = summaryRaw.selected
      if (!selected?.portfolio || !selected?.behaviorId) {
        errors.push(`${group.id}/${armSpec.arm}: training-summary.json 缺 selected.portfolio/behaviorId`)
        continue
      }
      const selectedPortfolio = resolve(runDir, selected.portfolio)
      if (!(await fileExists(selectedPortfolio))) {
        errors.push(`${group.id}/${armSpec.arm}: selected.portfolio 不存在: ${selectedPortfolio}`)
        continue
      }

      try {
        const accepted = await acceptV3PortfolioArtifact({
          manifestPath: selectedPortfolio,
          expectedGameVersion: config.gameVersion,
          identity: v3ConfigRunIdentityOf(config),
        })
        if (accepted.artifact.behaviorId !== selected.behaviorId) {
          errors.push(
            `${group.id}/${armSpec.arm}: 重算 behaviorId (${accepted.artifact.behaviorId}) ≠ training-summary (${selected.behaviorId})`,
          )
          continue
        }
      } catch (error) {
        errors.push(
          `${group.id}/${armSpec.arm}: acceptV3PortfolioArtifact 失败: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }

      const fp = opponentFingerprint(config)
      if (referenceVersion === null) {
        referenceVersion = config.gameVersion
        referenceDeckCode = config.deckCode
        referenceOpponents = fp
      } else {
        if (config.gameVersion !== referenceVersion) {
          errors.push(`${group.id}/${armSpec.arm}: gameVersion ${config.gameVersion} ≠ ${referenceVersion}`)
        }
        if (config.deckCode !== referenceDeckCode) {
          errors.push(`${group.id}/${armSpec.arm}: deckCode 与同组其他臂不一致`)
        }
        if (fp !== referenceOpponents) {
          errors.push(`${group.id}/${armSpec.arm}: 冻结对手矩阵与同组其他臂不一致`)
        }
      }

      const evolutionOpponents = config.evolutionOpponents
        .flatMap((g) => g.opponents)
        .map((opp) => toOpponentSpec(opp, bundleRoot))
      const publicOpponents = config.publicOpponents.map((opp) => toOpponentSpec(opp, bundleRoot))
      for (const opp of [...publicOpponents, ...evolutionOpponents]) {
        if (!(await fileExists(opp.planPath))) {
          errors.push(`${group.id}/${armSpec.arm}: 冻结对手树不存在: ${opp.planPath}`)
        }
      }

      const schedule: V3ScheduleEntry[] = [
        ...publicOpponents.map((opp) => ({
          groupId: `${group.id}-${armSpec.arm}-${opp.id}`,
          roster: "public" as const,
          opponentId: opp.id,
          poolId: group.heldoutPoolId,
          rawSeeds: [...hPool.rawSeeds],
        })),
        ...evolutionOpponents.map((opp) => ({
          groupId: `${group.id}-${armSpec.arm}-${opp.id}`,
          roster: "evolution" as const,
          opponentId: opp.id,
          poolId: group.heldoutPoolId,
          rawSeeds: [...hPool.rawSeeds],
        })),
      ]
      const expectedArmGames = schedule.length * hPool.rawSeeds.length * 2
      const gamesRequest: V3GamesRequest = {
        candidate: {
          id: `${group.id}-${armSpec.arm}`,
          portfolioPath: selectedPortfolio,
        },
        evolutionOpponents,
        publicOpponents,
        schedule,
        seedPools,
        poolRoots: {
          [group.heldoutPoolId]: join(opts.outDir, "runs", group.id, armSpec.arm),
        },
        caps: {
          games: expectedArmGames,
          calls: 0,
          tokens: 0,
        },
        gameVersion: config.gameVersion as Version,
        deckCode: config.deckCode,
        traceSignatures: opts.traceSignatures,
        ...(opts.concurrency !== undefined ? { concurrency: opts.concurrency } : {}),
      }

      const gamesPlan = planV3Games(gamesRequest)
      if (gamesPlan.errors.length > 0) {
        errors.push(`${group.id}/${armSpec.arm}: planV3Games 失败: ${gamesPlan.errors.join("; ")}`)
        continue
      }
      if (gamesPlan.reservedMatches !== expectedArmGames) {
        errors.push(`${group.id}/${armSpec.arm}: 场数重算不一致 ${gamesPlan.reservedMatches} ≠ ${expectedArmGames}`)
        continue
      }
      totalPlannedGames += gamesPlan.reservedMatches

      verifiedArms.push({
        arm: armSpec.arm,
        profile: armSpec.profile,
        runDir,
        bundleRoot,
        config,
        behaviorId: selected.behaviorId,
        selectedPortfolio,
        gamesRequest,
        plannedGames: gamesPlan.reservedMatches,
        v5RatingSources: [
          join(runDir, `r${config.rounds}`, "rating", "rating-ledger.json"),
          join(runDir, `r${config.rounds}`, "child-stage2", "rating-ledger.json"),
          join(runDir, `r${config.rounds}`, "child-stage1", "rating-ledger.json"),
        ],
      })
    }

    groups.push({
      id: group.id,
      deck: group.deck,
      rep: group.rep,
      heldoutPoolId: group.heldoutPoolId,
      seedPoolsPath,
      seedPoolsSha256,
      seedPools,
      claimKey,
      rawSeedsCount: hPool.rawSeeds.length,
      arms: verifiedArms,
    })
  }

  if (opts.maxGames !== undefined && totalPlannedGames > opts.maxGames) {
    errors.push(`总计划场数 ${totalPlannedGames} 超过 --max-games ${opts.maxGames}`)
  }

  return {
    ok: errors.length === 0,
    errors,
    claimsRoot,
    groups,
    uniqueClaims: [...claimsMap.values()],
    totalPlannedGames,
  }
}

interface RatingLedgerShape {
  readonly schema?: string
  readonly poolId?: string
  readonly artifact?: { readonly behaviorId?: string }
  readonly rows?: readonly {
    readonly opponentId: string
    readonly candidateWins: number
    readonly candidateLosses: number
    readonly draws: number
  }[]
}

async function readOptionalV5Scores(
  arm: VerifiedArmPlan,
): Promise<{ source: string; slices: Readonly<Record<string, HeldoutSliceScore>> } | null> {
  const expectedPoolId = `V${arm.config.rounds}`
  const evoIds = new Set(arm.config.evolutionOpponents.flatMap((g) => g.opponents.map((o) => o.id)))
  const pubIds = new Set(arm.config.publicOpponents.map((o) => o.id))

  for (const path of arm.v5RatingSources) {
    try {
      const parsed = JSON.parse(await readFile(path, "utf-8")) as RatingLedgerShape
      if (
        parsed.schema !== "v3-rating-ledger/1"
        || parsed.poolId !== expectedPoolId
        || parsed.artifact?.behaviorId !== arm.behaviorId
        || !Array.isArray(parsed.rows)
      ) {
        continue
      }
      const accum = new Map<string, { wins: number; losses: number; draws: number }>()
      const add = (key: string, wins: number, losses: number, draws: number): void => {
        const cur = accum.get(key)
        if (cur === undefined) accum.set(key, { wins, losses, draws })
        else {
          cur.wins += wins
          cur.losses += losses
          cur.draws += draws
        }
      }
      for (const row of parsed.rows) {
        add(row.opponentId, row.candidateWins, row.candidateLosses, row.draws)
        if (evoIds.has(row.opponentId)) add("evo", row.candidateWins, row.candidateLosses, row.draws)
        else if (pubIds.has(row.opponentId)) add("pub", row.candidateWins, row.candidateLosses, row.draws)
        add("all", row.candidateWins, row.candidateLosses, row.draws)
      }
      const slices: Record<string, HeldoutSliceScore> = {}
      for (const [k, v] of accum.entries()) {
        slices[k] = sliceScoreOf(v.wins, v.losses, v.draws)
      }
      return { source: path, slices }
    } catch {
      continue
    }
  }
  return null
}

function fmtPct(v: number | undefined): string {
  return v === undefined ? "—" : `${v.toFixed(2)}%`
}

function fmtSignedPp(v: number | undefined): string {
  if (v === undefined) return "—"
  return `${v >= 0 ? "+" : ""}${v.toFixed(2)}pp`
}

function fmtCi(s: HeldoutPairwiseSliceReading | undefined): string {
  if (s === undefined || s.ci95LowerPp === null || s.ci95UpperPp === null) return "—"
  return `[${s.ci95LowerPp.toFixed(2)}, ${s.ci95UpperPp.toFixed(2)}]`
}

export interface HeldoutReportV1 {
  readonly schema: typeof HELDOUT_REPORT_SCHEMA
  readonly generatedAt: string
  readonly outDir: string
  readonly traceSignatures: "full" | "lean"
  readonly totalGames: number
  readonly claims: readonly {
    readonly key: string
    readonly path: string
    readonly heldoutPoolId: string
    readonly groups: readonly string[]
  }[]
  readonly budgetCommitted: {
    readonly games: number
    readonly calls: number
    readonly tokens: number
    readonly cny: number
  }
  readonly groups: readonly HeldoutGroupAnalysis[]
}

export function renderHeldoutReportMarkdown(report: HeldoutReportV1): string {
  const lines: string[] = [
    "# V3 策略改进消融 — 封存池 H 盲测报告",
    "",
    `- 生成时间: \`${report.generatedAt}\``,
    `- 总对局数: \`${report.budgetCommitted.games}\`（`
      + `calls=\`${report.budgetCommitted.calls}\`, tokens=\`${report.budgetCommitted.tokens}\`, `
      + `traceSignatures=\`${report.traceSignatures}\`）`,
    `- 认领文件 (${report.claims.length} 份):`,
    ...report.claims.map((c) => `  - \`${c.key.slice(0, 12)}\` (${c.groups.join(", ")}) -> \`${c.path}\``),
    "",
  ]

  for (const group of report.groups) {
    lines.push(`## ${group.id} (${group.deck} / ${group.rep}, H seeds=${group.rawSeedsCount})`)
    lines.push("")
    lines.push("| Arm | Profile | games | train-water | train-geo | evo | pub-a | pub-b | pub | all | H − V5 (all) |")
    lines.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for (const arm of group.armSummaries) {
      const s = arm.slices
      const deltaV5 = arm.v5Comparison?.deltaVsV5Pct.all
      lines.push(
        `| ${arm.arm} | \`${arm.profile}\` | ${arm.games} | `
          + `${fmtPct(s["train-water"]?.winRatePct)} | `
          + `${fmtPct(s["train-geo"]?.winRatePct)} | `
          + `${fmtPct(s.evo?.winRatePct)} | `
          + `${fmtPct(s["pub-a"]?.winRatePct)} | `
          + `${fmtPct(s["pub-b"]?.winRatePct)} | `
          + `${fmtPct(s.pub?.winRatePct)} | `
          + `**${fmtPct(s.all?.winRatePct)}** | `
          + `${fmtSignedPp(deltaV5)} |`,
      )
    }
    lines.push("")
    lines.push("### 成对 CRN 比较（按 raw seed 聚类 95% bootstrap CI + 双侧精确符号检验）")
    lines.push("")
    lines.push("| 对照 | all Δpp [95% CI] | p(all) | + / − / = | evo Δpp [95% CI] | pub Δpp [95% CI] | water Δpp | geo Δpp | pub-a Δpp | pub-b Δpp |")
    lines.push("|---|---|---:|---:|---|---|---|---|---|---|")
    for (const cmp of group.pairwise) {
      const all = cmp.slices.all
      const evo = cmp.slices.evo
      const pub = cmp.slices.pub
      lines.push(
        `| ${cmp.label} | ${fmtSignedPp(all?.meanDiffPp)} ${fmtCi(all)} | `
          + `${all ? all.pValueTwoSided.toFixed(4) : "—"} | `
          + `${all ? `${all.revisedBetter}/${all.baseBetter}/${all.ties}` : "—"} | `
          + `${fmtSignedPp(evo?.meanDiffPp)} ${fmtCi(evo)} | `
          + `${fmtSignedPp(pub?.meanDiffPp)} ${fmtCi(pub)} | `
          + `${fmtSignedPp(cmp.slices["train-water"]?.meanDiffPp)} | `
          + `${fmtSignedPp(cmp.slices["train-geo"]?.meanDiffPp)} | `
          + `${fmtSignedPp(cmp.slices["pub-a"]?.meanDiffPp)} | `
          + `${fmtSignedPp(cmp.slices["pub-b"]?.meanDiffPp)} |`,
      )
    }
    lines.push("")
  }
  return `${lines.join("\n")}\n`
}

export async function runHeldoutAblation(opts: HeldoutAblationCliOptions): Promise<{
  readonly executed: boolean
  readonly preflight: HeldoutPreflightResult
  readonly report?: HeldoutReportV1
}> {
  const reportPath = join(opts.outDir, "heldout-report.json")
  if (await fileExists(reportPath)) {
    throw new Error(`输出目录已存在完成报告 ${reportPath}（拒绝覆盖一次性盲测产物）`)
  }
  if (opts.execute && (await fileExists(join(opts.outDir, "budget", "ledger.json")))) {
    throw new Error(`输出目录 ${opts.outDir} 已存在 budget/ledger.json（拒绝复用半成品输出目录）`)
  }

  const preflight = await preflightHeldoutAblation(opts)
  if (!preflight.ok) {
    throw new Error(
      `预检失败（未写入任何认领、未跑任何对局）：\n${preflight.errors.map((e) => `  - ${e}`).join("\n")}`,
    )
  }

  if (!opts.execute) {
    console.log(
      `[DRY-RUN] 预检通过：${preflight.groups.length} 组、`
        + `${preflight.groups.reduce((n, g) => n + g.arms.length, 0)} 臂、`
        + `${preflight.uniqueClaims.length} 份唯一 H 池（claimsDir=${preflight.claimsRoot}）、`
        + `总计划对局=${preflight.totalPlannedGames}（calls=0, tokens=0, traceSignatures=${opts.traceSignatures}）`,
    )
    for (const group of preflight.groups) {
      console.log(
        `  - ${group.id}: H=${group.heldoutPoolId} (${group.rawSeedsCount} seeds), `
          + `claimKey=${group.claimKey.slice(0, 12)}, arms=${group.arms.map((a) => `${a.arm}:${a.behaviorId.slice(0, 8)}`).join(", ")}`,
      )
    }
    return { executed: false, preflight }
  }

  await mkdir(opts.outDir, { recursive: true })
  await writeFile(
    join(opts.outDir, "preflight-frozen.json"),
    `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      specPath: opts.specPath,
      claimsRoot: preflight.claimsRoot,
      totalPlannedGames: preflight.totalPlannedGames,
      uniqueClaims: preflight.uniqueClaims.map((c) => ({
        key: c.key,
        claimPath: c.claimPath,
        heldoutPoolId: c.heldoutPoolId,
        groupIds: c.groupIds,
      })),
      groups: preflight.groups.map((g) => ({
        id: g.id,
        deck: g.deck,
        rep: g.rep,
        heldoutPoolId: g.heldoutPoolId,
        seedPoolsSha256: g.seedPoolsSha256,
        claimKey: g.claimKey,
        rawSeedsCount: g.rawSeedsCount,
        arms: g.arms.map((a) => ({
          arm: a.arm,
          profile: a.profile,
          runDir: a.runDir,
          behaviorId: a.behaviorId,
          selectedPortfolio: a.selectedPortfolio,
          plannedGames: a.plannedGames,
        })),
      })),
    }, null, 2)}\n`,
    "utf-8",
  )

  const ledger = await BudgetLedger.init({
    dir: join(opts.outDir, "budget"),
    maxGames: preflight.totalPlannedGames,
  })

  const claimedAt = new Date().toISOString()
  const claims: Array<{
    readonly key: string
    readonly path: string
    readonly heldoutPoolId: string
    readonly groups: readonly string[]
  }> = []
  for (const uniqueClaim of preflight.uniqueClaims) {
    const res = await claimHeldoutPoolOnce({
      seedPools: uniqueClaim.seedPools,
      heldoutPoolId: uniqueClaim.heldoutPoolId,
      claimedAt,
      claimsRoot: preflight.claimsRoot,
      workspaceRoot: PACKAGE_ROOT,
    })
    claims.push({
      key: res.key,
      path: res.path,
      heldoutPoolId: uniqueClaim.heldoutPoolId,
      groups: uniqueClaim.groupIds,
    })
    console.log(`[CLAIMED H] key=${res.key.slice(0, 12)} groups=[${uniqueClaim.groupIds.join(",")}] -> ${res.path}`)
  }

  const analyzedGroups: HeldoutGroupAnalysis[] = []
  for (const group of preflight.groups) {
    const groupArmsForAnalysis: HeldoutArmInputForAnalysis[] = []
    for (const arm of group.arms) {
      const reservation = await ledger.reserveGames({
        count: arm.plannedGames,
        reason: `heldout-ablation ${group.id}/${arm.arm}`,
      })
      if (!reservation.ok) {
        throw new Error(`BudgetLedger 拒绝预留 ${group.id}/${arm.arm}: ${reservation.reason}: ${reservation.detail}`)
      }
      try {
        console.log(`[RUN] ${group.id}/${arm.arm} (${arm.profile}) plannedGames=${arm.plannedGames}`)
        const result = await runV3Games(arm.gamesRequest, {
          reservationMatches: arm.plannedGames,
        })
        if (result.billedMatches !== arm.plannedGames) {
          throw new Error(`${group.id}/${arm.arm}: billedMatches=${result.billedMatches} ≠ ${arm.plannedGames}`)
        }
        if (result.pairedRows.length * 2 !== arm.plannedGames) {
          throw new Error(`${group.id}/${arm.arm}: pairedRows×2=${result.pairedRows.length * 2} ≠ ${arm.plannedGames}`)
        }
        for (const contest of result.contests) {
          if (contest.slot.pool !== "heldout") {
            throw new Error(`${group.id}/${arm.arm}: contest pool=${contest.slot.pool} ≠ heldout`)
          }
        }
        await ledger.settleGames(reservation.reservationId, result.billedMatches)

        const armOutDir = join(opts.outDir, "arms", group.id)
        await mkdir(armOutDir, { recursive: true })
        const armSlices = summarizePairedRowsBySlice(result.pairedRows)
        await writeFile(
          join(armOutDir, `${arm.arm}.json`),
          `${JSON.stringify({
            groupId: group.id,
            arm: arm.arm,
            profile: arm.profile,
            behaviorId: arm.behaviorId,
            selectedPortfolio: arm.selectedPortfolio,
            billedMatches: result.billedMatches,
            slices: armSlices,
            pairedRows: result.pairedRows,
          }, null, 2)}\n`,
          "utf-8",
        )
        console.log(
          `[DONE] ${group.id}/${arm.arm} all=${armSlices.all?.winRatePct.toFixed(2)}% `
            + `evo=${armSlices.evo?.winRatePct.toFixed(2)}% pub=${armSlices.pub?.winRatePct.toFixed(2)}%`,
        )

        const v5Scores = await readOptionalV5Scores(arm)
        groupArmsForAnalysis.push({
          arm: arm.arm,
          profile: arm.profile,
          behaviorId: arm.behaviorId,
          selectedPortfolio: arm.selectedPortfolio,
          pairedRows: result.pairedRows,
          v5Scores,
        })
      } catch (error) {
        await ledger.releaseGames(reservation.reservationId, `failed: ${group.id}/${arm.arm}`).catch(() => undefined)
        throw error
      }
    }

    analyzedGroups.push(
      analyzeHeldoutGroup({
        id: group.id,
        deck: group.deck,
        rep: group.rep,
        heldoutPoolId: group.heldoutPoolId,
        rawSeedsCount: group.rawSeedsCount,
        arms: groupArmsForAnalysis,
      }),
    )
  }

  const budgetSnapshot = await ledger.snapshot()
  const report: HeldoutReportV1 = {
    schema: HELDOUT_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    outDir: opts.outDir,
    traceSignatures: opts.traceSignatures,
    totalGames: budgetSnapshot.committed.games,
    claims,
    budgetCommitted: {
      games: budgetSnapshot.committed.games,
      calls: budgetSnapshot.committed.calls,
      tokens: budgetSnapshot.committed.tokens,
      cny: budgetSnapshot.committed.cny,
    },
    groups: analyzedGroups,
  }
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  const mdPath = join(opts.outDir, "heldout-report.md")
  await writeFile(mdPath, renderHeldoutReportMarkdown(report), "utf-8")
  console.log(`[REPORT] ${reportPath}`)
  console.log(`[REPORT] ${mdPath}`)
  return { executed: true, preflight, report }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const opts = parseHeldoutAblationArgs(process.argv.slice(2))
    await runHeldoutAblation(opts)
  } catch (error) {
    console.error(`run-v3-strategy-ablation-heldout failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
