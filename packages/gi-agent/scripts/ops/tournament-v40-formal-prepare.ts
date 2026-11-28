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
 * tournament-v40-formal-prepare — 方案 A 正式矩阵的冻结配置生成器（不跑 LLM/引擎）。
 *
 * 规模（用户 2026-11-05 批准）：
 * - 环境 v4.0/v4.0.0；8 套中文名卡组（文件序 d0 水债 … d7 雷狼）。
 * - 5 模型 deepseek/qwen/glm/mimo/minimax；r0 author + r1..r4 reflect；rounds=4。
 * - 环内：r0 1560 批、r1..r4 各 1880 批 = 9080 批 / 36,320 局。
 * - 环外 balanced-v1：4460 格 × 14 局 = 62,440 局；H 31,220 raw seed（首 seed 92,000,000）。
 * - 种子池：V0 6240、V1..V4 各 7520、H 31220；E_r = V_{r-1}（副本，不重复算碰撞）。
 *
 * 种子生成：H 固定为 balanced-v1 分配出的连续 raw seed；V0..V4 按升序贪心接受，
 * 跳过任何与已接受集合（H 或前序 V）发生六路派生碰撞的 raw seed。这样全套 raw+derived
 * 碰撞审计为零，且 measure 的每格 7 seed 分配不变。
 *
 * 幂等：所有冻结文件用 wx 写入；已存在且内容不同则拒绝（不覆盖他人产物）。
 */

import { existsSync } from "node:fs"
import { mkdir, readFile, statfs, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveGameSeeds, derivedSeedEntries, type Version } from "@gi-tcg/core"
import { seedPoolReservationErrors, type SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { auxiliarySeedReservationsOf } from "./model-tournament.js"
import type { ResolvedTournament, TournamentConfig } from "./tournament-config.js"
import { loadDotEnvFallback } from "../../src/runtime/plan-oneshot/cli/llm.js"
import { createFinalAnalysisRecord } from "../../src/runtime/plan-oneshot/final-analysis.js"
import { enumerateSchedule } from "./tournament-schedule.js"
import { enumerateBalancedMeasureCells } from "./tournament-measure.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT_REL = "output/tournament-v40-flash-r4-20261105"
const OUT = resolve(GI_ROOT, OUT_REL)
const FROZEN_AT = "2026-11-04T16:58:00.000Z"

const MODELS = [
  { name: "deepseek-flash", urlEnv: "DEEPSEEK_URL", keyEnv: "DEEPSEEK_API_KEY", maxTokens: 65536, reflectMaxTokens: 65536, thinkingEffort: "max", concurrency: 2 },
  { name: "qwen3.8-flash", urlEnv: "QWEN_URL", keyEnv: "QWEN_API_KEY", maxTokens: 128000, reflectMaxTokens: 65536, thinkingEffort: "max", concurrency: 2 },
  { name: "glm-5.3-flash", urlEnv: "GLM_URL", keyEnv: "GLM_API_KEY", maxTokens: 65536, reflectMaxTokens: 65536, thinkingEffort: "max", concurrency: 3 },
  { name: "mimo-v2.6-flash", urlEnv: "MIMO_URL", keyEnv: "MIMO_API_FEY", maxTokens: 65536, reflectMaxTokens: 65536, thinkingEffort: "max", concurrency: 3 },
  { name: "minimax-m3.1-flash", urlEnv: "MINIMAX_URL", keyEnv: "MINIMAX_API_KEY", maxTokens: 65536, reflectMaxTokens: 65536, thinkingEffort: "max", concurrency: 2 },
] as const

const DECK_NAMES = ["水债", "一斗", "雷鹤", "火刻", "莫皇草", "水皇草", "水凝", "雷狼"] as const
const ROUNDS = 4
const V0_COUNT = 6_240
const V_COUNT = 7_520
const H_FIRST = 92_000_000
const H_COUNT = 31_220
const V_STARTS = [30_000_000, 30_100_000, 30_200_000, 30_300_000, 30_400_000]

interface DeckSource {
  decks: Array<{ deckName?: string; deckCode: string; characters: string[] }>
}

interface DerivedPool {
  id: string
  role: "rating" | "evidence" | "heldout"
  round: number | null
  rawSeeds: number[]
  visibleArtifacts: string[]
  derivedSeeds: ReturnType<typeof deriveGameSeeds>[]
}

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

function poolOf(id: string, role: DerivedPool["role"], round: number | null, rawSeeds: number[]): DerivedPool {
  return {
    id,
    role,
    round,
    rawSeeds,
    visibleArtifacts: [],
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
  }
}

function derivedValuesOf(pool: DerivedPool): number[] {
  return pool.derivedSeeds.flatMap((derivation) => derivedSeedEntries(derivation).map((entry) => entry.value))
}

/**
 * 贪心生成无碰撞 raw seed 列表：保持升序；跳过与 `used` 任一六路派生值冲突的候选。
 * H 先生成并占用 used，随后 V0..V4 依次避让（跨池/池内六路派生零碰撞）。
 */
function collisionFreeSeeds(first: number, count: number, used: Set<number>): number[] {
  const accepted: number[] = []
  let candidate = first
  let skipped = 0
  while (accepted.length < count) {
    const derivation = deriveGameSeeds(candidate)
    const values = derivedSeedEntries(derivation).map((entry) => entry.value)
    if (values.some((value) => used.has(value))) {
      skipped++
      candidate++
      continue
    }
    for (const value of values) used.add(value)
    accepted.push(candidate)
    candidate++
  }
  if (skipped > 0) console.log(`[formal-prepare] ${first}: 跳过 ${skipped} 个派生碰撞候选（贪心避让）`)
  return accepted
}

async function writeFrozen(relativePath: string, value: unknown): Promise<void> {
  const path = join(OUT, relativePath)
  const text = `${JSON.stringify(value, null, 2)}\n`
  await mkdir(dirname(path), { recursive: true })
  if (existsSync(path)) {
    const previous = await readFile(path, "utf-8")
    if (previous !== text) throw new Error(`冻结文件已存在且内容不同：${path}（不覆盖他人产物）`)
    return
  }
  await writeFile(path, text, { encoding: "utf-8", flag: "wx" })
}

async function freeGiBOf(path: string): Promise<number> {
  try {
    const stats = await statfs(path)
    return (stats.bavail * stats.bsize) / 1024 ** 3
  } catch {
    return Number.NaN
  }
}

async function main(): Promise<void> {
  loadDotEnvFallback()

  const sourcePath = resolve(GI_ROOT, "../benchmark/tree-bench/summoners-decks/4.0.json")
  const source = JSON.parse(await readFile(sourcePath, "utf-8")) as DeckSource
  const decks = source.decks.filter((deck) => typeof deck.deckName === "string" && deck.deckName.length > 0).slice(0, 8)
  if (decks.length !== 8) throw new Error(`4.0 中文名卡组不足 8 套（实为 ${decks.length}）`)
  const names = decks.map((deck) => deck.deckName!)
  if (JSON.stringify(names) !== JSON.stringify([...DECK_NAMES])) {
    throw new Error(`卡组顺序/名称与预注册不符：${JSON.stringify(names)}`)
  }

  const models = MODELS.map((model) => {
    const baseUrl = process.env[model.urlEnv]
    if (!baseUrl) throw new Error(`缺少 ${model.urlEnv}（packages/gi-agent/.env）`)
    return {
      name: model.name,
      baseUrl,
      model: model.name,
      apiKeyEnv: model.keyEnv,
      maxTokens: model.maxTokens,
      reflectMaxTokens: model.reflectMaxTokens,
      thinkingEffort: model.thinkingEffort,
      concurrency: model.concurrency,
    }
  })

  // 1) H：balanced-v1 精确分配（7 seed/格）。H 的 raw 区间必须内部六路派生零碰撞；
  //    因为 measure 的种子是「首 seed 起连续 7×4460」，这里搜索一个可用的首 seed
  //    （步进 1,000,000；期望 ~50 次内命中），再按同一 firstSeed 枚举 cells。
  let hFirst = H_FIRST
  let hSeeds: number[] = []
  for (let attempt = 0; attempt < 500; attempt++) {
    const candidate = range(hFirst, H_COUNT)
    const seen = new Set<number>()
    let collision = false
    for (const seed of candidate) {
      for (const { value } of derivedSeedEntries(deriveGameSeeds(seed))) {
        if (seen.has(value)) {
          collision = true
          break
        }
        seen.add(value)
      }
      if (collision) break
    }
    if (!collision) {
      hSeeds = candidate
      break
    }
    hFirst += 1_000_000
  }
  if (hSeeds.length !== H_COUNT) throw new Error(`H 首 seed 搜索失败（已试 500 次）`)
  console.log(`[formal-prepare] H 首 seed=${hFirst}（内部六路派生零碰撞）`)
  const measureCells = enumerateBalancedMeasureCells(models.map((m) => m.name), 8, ROUNDS, 14, hFirst)
  const cellSeeds = measureCells.flatMap((cell) => cell.seeds ?? [])
  if (measureCells.length !== 4_460 || cellSeeds.length !== 31_220 || new Set(cellSeeds).size !== cellSeeds.length) {
    throw new Error(`balanced-v1 规模不符：cells=${measureCells.length}，H=${cellSeeds.length}`)
  }
  if (cellSeeds[0] !== hFirst || cellSeeds.at(-1) !== hFirst + H_COUNT - 1) {
    throw new Error("balanced-v1 的 H seed 分配不是从首 seed 连续编号")
  }
  const hPool = poolOf("H1", "heldout", null, hSeeds)
  const used = new Set<number>(derivedValuesOf(hPool))

  // 2) V0..V4：升序贪心避让 H + 前序 V
  const vPools: DerivedPool[] = []
  for (let r = 0; r <= ROUNDS; r++) {
    const rawSeeds = collisionFreeSeeds(V_STARTS[r]!, r === 0 ? V0_COUNT : V_COUNT, used)
    vPools.push(poolOf(`V${r}`, "rating", r, rawSeeds))
  }

  // 3) E_r = V_{r-1} 副本（同 raw + 同 derived；轮换对由审计跳过碰撞）
  const ePools: DerivedPool[] = []
  for (let r = 1; r <= ROUNDS; r++) {
    const v = vPools[r - 1]!
    ePools.push(poolOf(`E${r}`, "evidence", r, [...v.rawSeeds]))
  }

  // 4) 池清单顺序：V0,E1,V1,E2,...,V4,H1
  const pools: DerivedPool[] = [vPools[0]!]
  for (let r = 1; r <= ROUNDS; r++) {
    pools.push(ePools[r - 1]!)
    pools.push(vPools[r]!)
  }
  pools.push(hPool)

  const rotation = Array.from({ length: ROUNDS }, (_, i) => ({
    round: i + 1,
    evidencePoolId: `E${i + 1}`,
    ratingPoolId: `V${i}`,
  }))

  const seedPools = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: FROZEN_AT,
    pools: pools.map((pool) => ({
      id: pool.id,
      role: pool.role,
      round: pool.round,
      rawSeeds: pool.rawSeeds,
      visibleArtifacts: pool.visibleArtifacts,
      derivedSeeds: pool.derivedSeeds,
    })),
    rotation,
  }

  // seedClusters：唯一 raw seed（V0..V4 + H；E 是 V 的副本，不重复列）
  const clusterSeeds = [...vPools.flatMap((pool) => pool.rawSeeds), ...hSeeds]
  if (new Set(clusterSeeds).size !== clusterSeeds.length) throw new Error("seed cluster raw seed 重复")
  const seedClusters = {
    schema: "seed-clusters/1",
    clusters: clusterSeeds.map((seed) => ({ id: `seed:${seed}`, seeds: [seed] })),
  }

  // 5) 赛程规模（复用编排器同一枚举）
  const scheduleSpecs = enumerateSchedule({
    models: models.map((m) => m.name),
    envs: [{ label: "v4.0", deckCount: 8 }],
    rounds: ROUNDS,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
  })
  const byRound = new Map<number, number>()
  for (const spec of scheduleSpecs) byRound.set(spec.round, (byRound.get(spec.round) ?? 0) + 1)
  const inLoopGames = scheduleSpecs.length * 4
  const expectedR0 = 1_560
  const expectedLater = 1_880
  if (scheduleSpecs.length !== expectedR0 + ROUNDS * expectedLater || byRound.get(0) !== expectedR0
    || [1, 2, 3, 4].some((r) => byRound.get(r) !== expectedLater)) {
    throw new Error(`环内赛程规模不符：total=${scheduleSpecs.length} byRound=${JSON.stringify([...byRound])}`)
  }
  if (inLoopGames !== 36_320) throw new Error(`环内局数不符：${inLoopGames}`)

  const tournament = {
    models,
    environments: [{ label: "v4.0", gameVersion: "v4.0.0", decks: decks.map((deck) => deck.deckCode) }],
    gamesPerCell: 2,
    rounds: ROUNDS,
    evidenceScope: "own-generations",
    seedBase: 20261105,
    outRoot: OUT_REL,
    gameArchive: { stateLogSample: 1.0 },
    concurrency: 4,
    llmConcurrency: 3,
    composeTurns: 8,
    singleTurns: 6,
    reflectTurns: 10,
    // B1（P1-5 多候选强制，t31 收尾）：正式路径显式要求每单元 2 个机制上有差异的候选包。
    // 显式写入而不是依赖运行期缺省（缺省也是 2，但正式配置必须自证口径）。
    // 代价：author 子进程的 LLM 调用约 ×候选数（候选模式固定 one-shot，harness 轮次关闭）。
    authorCandidates: 2,
    traceSignatures: "lean",
    evidenceMaxGroups: 4,
    evidenceMaxGamesPerGroup: 12,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
    seedPoolsFile: `${OUT_REL}/seed-pools.json`,
    seedClusterFile: `${OUT_REL}/seed-clusters.json`,
    measureFirstSeed: hFirst,
  }

  // 预留种子（author/compose/reflect 的 base+retry、analyze）必须与 E/V/H 的 raw 与
  // 六路派生值都不相交。固定 seedBase 偶发撞池（本规模约 1/3 概率无碰撞），
  // 这里按 +1 顺序找第一个无碰撞的 seedBase，并把结果写进 tournament.json。
  const envsForReservation = [{
    label: "v4.0",
    gameVersion: "v4.0.0" as Version,
    decks: decks.map((deck) => deck.deckCode),
    deckSummaries: [],
  }] as ResolvedTournament["envs"]
  let seedBase = 20261105
  let reservationErrors: string[] = []
  for (let attempt = 0; attempt < 200; attempt++) {
    const candidate = { ...tournament, seedBase } as TournamentConfig
    reservationErrors = seedPoolReservationErrors(
      seedPools as unknown as SeedPoolsV1,
      auxiliarySeedReservationsOf(candidate, envsForReservation),
    )
    if (reservationErrors.length === 0) break
    seedBase++
  }
  if (reservationErrors.length > 0) {
    throw new Error(`预留种子搜索失败（200 次）：${reservationErrors.slice(0, 3).join("; ")}`)
  }
  tournament.seedBase = seedBase
  console.log(`[formal-prepare] seedBase=${seedBase}（预留种子与 E/V/H 零冲突）`)

  const finalAnalysis = createFinalAnalysisRecord({
    analysisId: "tournament-v40-flash-r4-20261105",
    heldoutPoolId: "H1",
    deriveVersion: 1,
    heldoutFrozenAt: FROZEN_AT,
    preregisteredAt: FROZEN_AT,
    preregistered: {
      question: "V4.0 五模型 × 八中文名卡组 × r0→r4 方案 A 的环内测量与 balanced-v1 环外测量是否完整、身份正确、存储与吞吐可核算？",
      planIds: [],
      models: models.map((m) => m.name),
      analysis: "balanced-v1：同 seed 两座位为同一 cluster；环内 own-generations；只做身份/覆盖/存储/吞吐口径核对，不作模型强度结论",
      decisionRule: "全部预注册批完成且身份/座位/种子/导出字段审计通过才判正式矩阵完成；缺失和失败保持 missing，不按零胜处理；H 只在 r4 全部冻结且分析预注册后访问一次",
    },
    visibleArtifacts: [
      `${OUT_REL}/measure/measure.manifest.json`,
      `${OUT_REL}/measure/measure.json`,
      `${OUT_REL}/measure/results.symmetric.json`,
      `${OUT_REL}/measure/results.anchor.json`,
    ],
  })

  const freeGiB = await freeGiBOf(GI_ROOT)
  // 冒烟实测单局逻辑字节（smoke SMOKE-REPORT）：环内 0.6854 MiB、环外 0.6920 MiB。
  const perGameInLoopMiB = 0.685406781733036
  const perGameHeldoutMiB = 0.6919696841921125
  const projectionGiB = (perGameInLoopMiB * 36_320 + perGameHeldoutMiB * 62_440) / 1024
  const formalPlan = {
    schema: "tournament-formal-plan/1",
    analysisId: "tournament-v40-flash-r4-20261105",
    frozenAt: FROZEN_AT,
    authorizedBy: "user-explicit-approval-2026-11-05",
    environment: { label: "v4.0", gameVersion: "v4.0.0", decks: 8, deckNames: names },
    models: models.map((m) => ({ name: m.name, apiKeyEnv: m.apiKeyEnv, concurrency: m.concurrency })),
    rounds: ROUNDS,
    inLoop: {
      r0Batches: expectedR0,
      laterRoundBatches: expectedLater,
      totalBatches: scheduleSpecs.length,
      gamesPerBatch: 4,
      games: inLoopGames,
    },
    heldout: {
      design: "balanced-v1",
      cells: measureCells.length,
      byFamily: {
        sameGeneration: measureCells.filter((c) => c.family === "sameGeneration").length,
        sameModelGeneration: measureCells.filter((c) => c.family === "sameModelGeneration").length,
        crossModelEndpoint: measureCells.filter((c) => c.family === "crossModelEndpoint").length,
      },
      gamesPerCell: 14,
      seedPairsPerCell: 7,
      games: measureCells.reduce((sum, c) => sum + c.games, 0),
      rawSeeds: hSeeds.length,
      firstSeed: hFirst,
    },
    llm: {
      authorUnits: models.length * 8 * (1 + 8),
      composeUnits: models.length * 8,
      reflectUnits: models.length * 8 * ROUNDS,
      composeTurns: 8,
      singleTurns: 6,
      reflectTurns: 10,
      authorAttempts: 3,
      composeAttempts: 3,
      reflectAttempts: 2,
    },
    seedPools: {
      V0: vPools[0]!.rawSeeds.length,
      V: vPools.slice(1).map((pool) => pool.rawSeeds.length),
      H: hSeeds.length,
      uniqueRawSeeds: clusterSeeds.length,
      rotation: "E_r = V_{r-1}",
    },
    storage: {
      perGameInLoopMiB,
      perGameHeldoutMiB,
      projectionGiB: Number(projectionGiB.toFixed(2)),
      recommendedGiB: [85, 100],
      freeGiBAtFreeze: Number.isFinite(freeGiB) ? Number(freeGiB.toFixed(1)) : null,
      note: "线性外推不含 NTFS 分配粒度、正式新增计划/证据/临时文件；不得通过删证据解决空间不足",
    },
    formalMatrixAuthorized: true,
  }

  const deckLabels = decks.map((deck, index) => ({ index, deckName: deck.deckName, characters: deck.characters }))

  await writeFrozen("tournament.json", tournament)
  await writeFrozen("seed-pools.json", seedPools)
  await writeFrozen("seed-clusters.json", seedClusters)
  await writeFrozen("final-analysis.json", finalAnalysis)
  await writeFrozen("deck-labels.json", deckLabels)
  await writeFrozen("formal-plan.json", formalPlan)
  await writeFrozen("capacity-estimate.json", formalPlan.storage)

  console.log(`[formal-prepare] ${OUT}`)
  console.log(`[formal-prepare] 环内 ${scheduleSpecs.length} 批 / ${inLoopGames} 局（r0=${byRound.get(0)}，r1..r4=${[1, 2, 3, 4].map((r) => byRound.get(r)).join("/")}）`)
  console.log(`[formal-prepare] 环外 ${measureCells.length} 格 / ${formalPlan.heldout.games} 局；H=${hSeeds.length}；unique raw=${clusterSeeds.length}`)
  console.log(`[formal-prepare] LLM author=${formalPlan.llm.authorUnits} compose=${formalPlan.llm.composeUnits} reflect=${formalPlan.llm.reflectUnits}`)
  console.log(`[formal-prepare] 存储外推 ${formalPlan.storage.projectionGiB} GiB；冻结时磁盘可用 ${formalPlan.storage.freeGiBAtFreeze ?? "?"} GiB；建议预留 ${formalPlan.storage.recommendedGiB.join("-")} GiB`)
}

await main()
