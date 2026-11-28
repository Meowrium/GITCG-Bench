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
 * tournament-v40-formal-config-audit — 正式冻结配置的离线审计（零 LLM、零引擎）。
 * 重算赛程/测量格数、种子池碰撞与轮换、预留种子、seed-clusters 覆盖、final-analysis
 * 预注册、模型/卡组身份与容量；写 formal-config-audit.json（含冻结文件 sha256）。
 */

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, statfs, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { deriveGameSeeds, derivedSeedEntries } from "@gi-tcg/core"
import {
  parseSeedPoolsV1,
  seedPoolReservationErrors,
  validateSeedPoolsV1,
} from "../../src/runtime/plan-oneshot/seed-pools.js"
import { parseFinalAnalysisRecord } from "../../src/runtime/plan-oneshot/final-analysis.js"
import { enumerateSchedule } from "./tournament-schedule.js"
import { enumerateBalancedMeasureCells } from "./tournament-measure.js"
import { auxiliarySeedReservationsOf } from "./model-tournament.js"
import type { ResolvedTournament, TournamentConfig } from "./tournament-config.js"

const GI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const OUT_REL = "output/tournament-v40-flash-r4-20261105"
const OUT = resolve(GI_ROOT, OUT_REL)

const EXPECTED_MODELS = [
  { name: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY", concurrency: 2 },
  { name: "qwen3.8-flash", apiKeyEnv: "QWEN_API_KEY", concurrency: 2 },
  { name: "glm-5.3-flash", apiKeyEnv: "GLM_API_KEY", concurrency: 3 },
  { name: "mimo-v2.6-flash", apiKeyEnv: "MIMO_API_FEY", concurrency: 3 },
  { name: "minimax-m3.1-flash", apiKeyEnv: "MINIMAX_API_KEY", concurrency: 2 },
] as const
const EXPECTED_DECKS = ["水债", "一斗", "雷鹤", "火刻", "莫皇草", "水皇草", "水凝", "雷狼"] as const

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function range(first: number, count: number): number[] {
  return Array.from({ length: count }, (_, i) => first + i)
}

async function main(): Promise<void> {
  const errors: string[] = []
  const at = (name: string) => join(OUT, name)
  const readJson = async <T>(name: string): Promise<T> => JSON.parse(await readFile(at(name), "utf-8")) as T

  const tournament = await readJson<Record<string, unknown>>("tournament.json")
  const formalPlan = await readJson<Record<string, any>>("formal-plan.json")
  const deckLabels = await readJson<Array<{ index: number; deckName: string; characters: string[] }>>("deck-labels.json")
  const seedPoolsRaw = await readJson<Record<string, unknown>>("seed-pools.json")
  const seedClusters = await readJson<{ clusters: Array<{ id: string; seeds: number[] }> }>("seed-clusters.json")
  const finalAnalysisRaw = await readJson<Record<string, unknown>>("final-analysis.json")

  // 1) 模型 / 卡组 / 标量
  const models = tournament.models as Array<Record<string, unknown>>
  if (!Array.isArray(models) || models.length !== 5) errors.push(`models=${Array.isArray(models) ? models.length : "非数组"}，期望 5`)
  else {
    for (const [i, expected] of EXPECTED_MODELS.entries()) {
      const model = models[i]!
      if (model.name !== expected.name) errors.push(`models[${i}].name=${String(model.name)}，期望 ${expected.name}`)
      if (model.apiKeyEnv !== expected.apiKeyEnv) errors.push(`models[${i}].apiKeyEnv=${String(model.apiKeyEnv)}，期望 ${expected.apiKeyEnv}`)
      if (model.concurrency !== expected.concurrency) errors.push(`models[${i}].concurrency=${String(model.concurrency)}，期望 ${expected.concurrency}`)
      if (typeof model.baseUrl !== "string" || !model.baseUrl.startsWith("https://")) errors.push(`models[${i}].baseUrl 不是 https URL`)
    }
  }
  const env = (tournament.environments as Array<Record<string, unknown>>)[0]!
  const decks = env.decks as string[]
  if (env.label !== "v4.0" || env.gameVersion !== "v4.0.0") errors.push("environment 不是 v4.0/v4.0.0")
  if (decks.length !== 8) errors.push(`decks=${decks.length}，期望 8`)
  const source = JSON.parse(await readFile(resolve(GI_ROOT, "../benchmark/tree-bench/summoners-decks/4.0.json"), "utf-8")) as {
    decks: Array<{ deckName?: string; deckCode: string }>
  }
  const named = source.decks.filter((deck) => typeof deck.deckName === "string" && deck.deckName.length > 0)
  if (named.length !== 8) errors.push(`源卡组文件带 deckName 的套数=${named.length}，期望 8`)
  if (JSON.stringify(deckLabels.map((label) => label.deckName)) !== JSON.stringify([...EXPECTED_DECKS])) {
    errors.push(`deck-labels 顺序/名称不符：${JSON.stringify(deckLabels.map((label) => label.deckName))}`)
  }
  for (let i = 0; i < 8; i++) {
    if (decks[i] !== named[i]?.deckCode) errors.push(`decks[${i}] 与源文件顺序不一致`)
  }
  const scalarChecks: Array<[string, unknown, unknown]> = [
    ["rounds", tournament.rounds, 4],
    ["gamesPerCell", tournament.gamesPerCell, 2],
    ["reflectTurns", tournament.reflectTurns, 10],
    ["composeTurns", tournament.composeTurns, 8],
    ["singleTurns", tournament.singleTurns, 6],
    ["traceSignatures", tournament.traceSignatures, "lean"],
    ["evidenceMaxGroups", tournament.evidenceMaxGroups, 4],
    ["evidenceMaxGamesPerGroup", tournament.evidenceMaxGamesPerGroup, 12],
    ["concurrency", tournament.concurrency, 4],
    ["llmConcurrency", tournament.llmConcurrency, 3],
    ["seedPoolsFile", tournament.seedPoolsFile, `${OUT_REL}/seed-pools.json`],
    ["seedClusterFile", tournament.seedClusterFile, `${OUT_REL}/seed-clusters.json`],
  ]
  for (const [key, actual, expected] of scalarChecks) {
    if (actual !== expected) errors.push(`${key}=${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`)
  }
  const schedule = tournament.schedule as Record<string, unknown>
  if (schedule.crossGeneration !== "none" || schedule.chainGap !== 1 || schedule.selfCross !== true) {
    errors.push(`schedule 不符：${JSON.stringify(schedule)}`)
  }
  const measureFirstSeed = tournament.measureFirstSeed as number
  if (!Number.isInteger(measureFirstSeed)) errors.push("measureFirstSeed 缺失")

  // 2) 赛程规模
  const specs = enumerateSchedule({
    models: EXPECTED_MODELS.map((m) => m.name),
    envs: [{ label: "v4.0", deckCount: 8 }],
    rounds: 4,
    schedule: { crossGeneration: "none", chainGap: 1, selfCross: true },
  })
  const byRound = new Map<number, number>()
  for (const spec of specs) byRound.set(spec.round, (byRound.get(spec.round) ?? 0) + 1)
  if (specs.length !== 9_080) errors.push(`环内批=${specs.length}，期望 9080`)
  if (byRound.get(0) !== 1_560) errors.push(`r0 批=${byRound.get(0)}，期望 1560`)
  for (const r of [1, 2, 3, 4]) if (byRound.get(r) !== 1_880) errors.push(`r${r} 批=${byRound.get(r)}，期望 1880`)
  if (specs.length * 4 !== 36_320) errors.push(`环内局=${specs.length * 4}，期望 36320`)

  // 3) 环外格数与 H seed 分配
  const cells = enumerateBalancedMeasureCells(EXPECTED_MODELS.map((m) => m.name), 8, 4, 14, measureFirstSeed)
  const cellSeeds = cells.flatMap((cell) => cell.seeds ?? [])
  const familyCount = (family: string): number => cells.filter((cell) => cell.family === family).length
  if (cells.length !== 4_460) errors.push(`measure cells=${cells.length}，期望 4460`)
  if (familyCount("sameGeneration") !== 3_900) errors.push(`sameGeneration=${familyCount("sameGeneration")}，期望 3900`)
  if (familyCount("sameModelGeneration") !== 400) errors.push(`sameModelGeneration=${familyCount("sameModelGeneration")}，期望 400`)
  if (familyCount("crossModelEndpoint") !== 160) errors.push(`crossModelEndpoint=${familyCount("crossModelEndpoint")}，期望 160`)
  if (cells.reduce((sum, cell) => sum + cell.games, 0) !== 62_440) errors.push("measure games != 62440")
  if (cellSeeds.length !== 31_220 || new Set(cellSeeds).size !== cellSeeds.length) errors.push(`H seed 数/唯一性不符：${cellSeeds.length}`)
  if (cellSeeds[0] !== measureFirstSeed || cellSeeds.at(-1) !== measureFirstSeed + 31_219) errors.push("H seed 不是连续分配")

  // 4) 种子池结构 / 碰撞 / 轮换 / 预留
  const parsedPools = parseSeedPoolsV1(seedPoolsRaw)
  if (!parsedPools.config) errors.push(`seed-pools 解析失败：${parsedPools.errors.slice(0, 2).join("; ")}`)
  else {
    const validation = validateSeedPoolsV1(parsedPools.config)
    if (!validation.ok) errors.push(`seed-pools 校验失败：${validation.errors.slice(0, 3).join("; ")}`)
    if (validation.collisions.length !== 0) errors.push(`seed-pools 碰撞=${validation.collisions.length}，期望 0`)
    const pools = parsedPools.config.pools
    const poolOf = (id: string) => pools.find((pool) => pool.id === id)
    const vCounts = [6_240, 7_520, 7_520, 7_520, 7_520]
    for (let r = 0; r <= 4; r++) {
      const v = poolOf(`V${r}`)
      if (!v) errors.push(`缺池 V${r}`)
      else if (v.rawSeeds.length !== vCounts[r]) errors.push(`V${r} raw=${v.rawSeeds.length}，期望 ${vCounts[r]}`)
      if (r >= 1) {
        const e = poolOf(`E${r}`)
        if (!e) errors.push(`缺池 E${r}`)
        else if (JSON.stringify(e.rawSeeds) !== JSON.stringify(poolOf(`V${r - 1}`)?.rawSeeds)) errors.push(`E${r} != V${r - 1}`)
      }
    }
    const h = poolOf("H1")
    if (!h) errors.push("缺池 H1")
    else {
      if (h.rawSeeds.length !== 31_220) errors.push(`H raw=${h.rawSeeds.length}，期望 31220`)
      if (JSON.stringify(h.rawSeeds) !== JSON.stringify(cellSeeds)) errors.push("H 池 raw seeds 与 balanced-v1 cell 分配不一致")
      const seen = new Set<number>()
      let internalCollision = false
      for (const seed of h.rawSeeds) {
        for (const { value } of derivedSeedEntries(deriveGameSeeds(seed))) {
          if (seen.has(value)) internalCollision = true
          seen.add(value)
        }
      }
      if (internalCollision) errors.push("H 池内部六路派生仍有碰撞")
    }
    const rotations = parsedPools.config.rotation
    if (rotations.length !== 4) errors.push(`rotation=${rotations.length}，期望 4`)
    const envsForReservation = [{
      label: "v4.0",
      gameVersion: "v4.0.0" as never,
      decks,
      deckSummaries: [],
    }] as ResolvedTournament["envs"]
    const reservations = auxiliarySeedReservationsOf(tournament as unknown as TournamentConfig, envsForReservation)
    const reservationErrors = seedPoolReservationErrors(parsedPools.config, reservations)
    if (reservationErrors.length > 0) errors.push(`预留种子冲突 ${reservationErrors.length}：${reservationErrors[0]?.slice(0, 120)}`)
    // seed-clusters 覆盖
    const clusterSeeds = seedClusters.clusters.flatMap((cluster) => cluster.seeds)
    const expectedClusterSeeds = [...parsedPools.config.pools.filter((pool) => pool.role !== "evidence").flatMap((pool) => pool.rawSeeds)]
    if (clusterSeeds.length !== expectedClusterSeeds.length) errors.push(`seed-clusters=${clusterSeeds.length}，期望 ${expectedClusterSeeds.length}`)
    if (new Set(clusterSeeds).size !== clusterSeeds.length) errors.push("seed-clusters 含重复 raw seed")
    const clusterSet = new Set(clusterSeeds)
    if (expectedClusterSeeds.some((seed) => !clusterSet.has(seed))) errors.push("seed-clusters 未覆盖全部 V/H raw seed")
  }

  // 5) final-analysis 预注册
  const parsedRecord = parseFinalAnalysisRecord(finalAnalysisRaw)
  if (!parsedRecord.record) errors.push(`final-analysis 解析失败：${parsedRecord.errors.slice(0, 2).join("; ")}`)
  else {
    const record = parsedRecord.record
    if (record.heldoutPoolId !== "H1") errors.push(`heldoutPoolId=${record.heldoutPoolId}，期望 H1`)
    if (record.consumed) errors.push("final-analysis 已 consumed（正式运行前应为 false）")
    if (record.accesses.length !== 0) errors.push(`final-analysis accesses=${record.accesses.length}，期望 0`)
    if (record.visibleArtifacts.length !== 4) errors.push(`visibleArtifacts=${record.visibleArtifacts.length}，期望 4`)
    if (record.visibleArtifacts.some((artifact) => !artifact.startsWith(OUT_REL))) errors.push("visibleArtifacts 不在正式 output root")
    if (record.preregistered.planIds.length !== 0) errors.push("预注册 planIds 应为空（运行时由 plan 产物补齐）")
  }

  // 6) formal-plan 与容量
  if (formalPlan.inLoop?.games !== 36_320) errors.push("formal-plan.inLoop.games != 36320")
  if (formalPlan.heldout?.games !== 62_440) errors.push("formal-plan.heldout.games != 62440")
  if (formalPlan.heldout?.rawSeeds !== 31_220) errors.push("formal-plan.heldout.rawSeeds != 31220")
  if (formalPlan.llm?.authorUnits !== 360) errors.push("formal-plan.llm.authorUnits != 360")
  if (formalPlan.llm?.reflectUnits !== 160) errors.push("formal-plan.llm.reflectUnits != 160")
  if (formalPlan.llm?.reflectTurns !== 10 || formalPlan.llm?.composeTurns !== 8 || formalPlan.llm?.singleTurns !== 6) errors.push("formal-plan LLM turns 不是 10/8/6")
  const stats = await statfs(GI_ROOT)
  const freeGiB = (stats.bavail * stats.bsize) / 1024 ** 3
  if (!(freeGiB >= 85)) errors.push(`磁盘可用 ${freeGiB.toFixed(1)} GiB < 建议下限 85 GiB`)

  // 7) 冻结文件哈希
  const frozenFiles = ["tournament.json", "seed-pools.json", "seed-clusters.json", "final-analysis.json", "formal-plan.json", "capacity-estimate.json", "deck-labels.json"]
  const hashes: Record<string, string> = {}
  for (const file of frozenFiles) {
    if (!existsSync(at(file))) {
      errors.push(`缺冻结文件 ${file}`)
      continue
    }
    hashes[file] = sha256(await readFile(at(file), "utf-8"))
  }

  const report = {
    schema: "tournament-v40-formal-config-audit/1",
    auditedAt: new Date().toISOString(),
    outputRoot: OUT_REL,
    ok: errors.length === 0,
    errors,
    counts: {
      models: models.length,
      decks: decks.length,
      inLoop: { batches: specs.length, games: specs.length * 4, r0: byRound.get(0), later: [1, 2, 3, 4].map((r) => byRound.get(r)) },
      heldout: { cells: cells.length, games: 62_440, rawSeeds: cellSeeds.length, byFamily: { sameGeneration: familyCount("sameGeneration"), sameModelGeneration: familyCount("sameModelGeneration"), crossModelEndpoint: familyCount("crossModelEndpoint") } },
      seedPools: { V0: 6_240, V: [7_520, 7_520, 7_520, 7_520], H: 31_220, uniqueRaw: seedClusters.clusters.length },
      llm: formalPlan.llm,
    },
    disk: { freeGiB: Number(freeGiB.toFixed(1)), recommendedGiB: [85, 100] },
    sha256: hashes,
  }
  await mkdir(OUT, { recursive: true })
  await writeFile(at("formal-config-audit.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  console.log(`[formal-config-audit] ok=${report.ok} errors=${errors.length}`)
  if (errors.length > 0) {
    for (const error of errors) console.error(`- ${error}`)
    process.exit(1)
  }
  console.log(`[formal-config-audit] 环内 ${specs.length} 批/${specs.length * 4} 局；环外 ${cells.length} 格/62440 局；H=${cellSeeds.length}；磁盘可用 ${freeGiB.toFixed(1)} GiB`)
  console.log(`[formal-config-audit] sha256 ${hashes["tournament.json"]}（tournament.json）`)
}

await main()
