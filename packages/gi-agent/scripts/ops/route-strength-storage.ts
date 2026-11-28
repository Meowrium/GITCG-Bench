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
 * route-strength-storage — 独立重复强度实验的存证、抽样与磁盘闸。
 *
 * evidence 批固定保留 index {0,1}，held-out/r0 批固定保留 index {0,14,28,42,57,71,85,99}；
 * 每个幸存目录完整保留 plan_trace.json、plan_trace.side1.json 和 game_state_log.json。
 * 两阶段都先给全部局写哈希清单再裁剪；固定索引与胜负无关，不能按结果挑局。
 * 批级 summary、side1 summary 和全部 perGame 行始终保留。全实验共 984 局完整 trace，8GiB 硬帽。
 *
 * 本模块不会清扫旧 output：只有显式对某个新实验批调用 archiveHeldOutBatch 才会删除该批
 * 非抽中 game-* 目录。所有删除都发生在 storage-manifest.json 临时清单落盘之后；重复调用
 * 可从中断处续作，并复核幸存文件的 SHA-256。
 */

import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const ROUTE_STORAGE_SCHEMA_VERSION = 1
export const ROUTE_STORAGE_MANIFEST = "storage-manifest.json"
export const REQUIRED_GAME_FILES = ["plan_trace.json", "plan_trace.side1.json", "game_state_log.json"] as const
export const EVIDENCE_SAMPLE_INDICES = [0, 1] as const
/** 原契约 {0,14,28,42,56,70,84,98} 在 planSide=i%2 下全落 side0；后四项改为奇数索引，固定 4/4。 */
export const HELDOUT_SAMPLE_INDICES = [0, 14, 28, 42, 57, 71, 85, 99] as const

export interface RouteBatchGameRow {
  gameDir: string
  seed: number
  planSide: 0 | 1
  winner: 0 | 1 | null
}

export interface RouteBatchSummary {
  planId: string
  gameVersion: string
  games: number
  seedBase: number
  alternateFirstPlayer: boolean
  seatPairs?: true
  wins: number
  losses: number
  draws: number
  perGame: RouteBatchGameRow[]
}

export interface StoredFileDigest {
  bytes: number
  sha256: string
}

export interface StoredGameRecord {
  gameDir: string
  seed: number
  planSide: 0 | 1
  retained: boolean
  files: Record<string, StoredFileDigest>
}

export interface RouteStorageManifest {
  schemaVersion: 1
  kind: "evidence" | "heldout"
  complete: boolean
  pruned: boolean
  planId: string
  opponentPlanId: string
  gameVersion: string
  games: number
  seedBase: number
  summarySha256: string
  opponentSummarySha256: string
  sampling: {
    algorithm: "fixed-indices-v1"
    indices: number[]
    selectedGameDirs: string[]
    selectedSeeds: number[]
  }
  perGame: StoredGameRecord[]
  retainedBytes: number
}

export interface ArchiveBatchOptions {
  batchDir: string
  planId: string
  opponentPlanId: string
  expectedGames: number
  /** 兼容 driver 传入的预注册命名空间；固定索引选择不读取该值。 */
  sampleKey?: string
}

async function hashFile(path: string): Promise<StoredFileDigest> {
  const bytes = await readFile(path)
  return { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf-8")) as T
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
  await rename(tmp, path)
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertBatchSummary(summary: RouteBatchSummary, opts: ArchiveBatchOptions): void {
  const prefix = `storage ${opts.batchDir}`
  if (summary.planId !== opts.planId) throw new Error(`${prefix}: summary.planId=${summary.planId} != ${opts.planId}`)
  if (summary.games !== opts.expectedGames || summary.perGame.length !== opts.expectedGames) {
    throw new Error(`${prefix}: plan-level 数据不完整，games/perGame=${summary.games}/${summary.perGame.length}，应为 ${opts.expectedGames}`)
  }
  if (summary.alternateFirstPlayer !== true || summary.seatPairs === true) {
    throw new Error(`${prefix}: 必须 alternateFirstPlayer=true 且 seatPairs=false`)
  }
  if (!Number.isInteger(summary.seedBase)) throw new Error(`${prefix}: seedBase 非整数`)
  const dirs = new Set<string>()
  let wins = 0
  let losses = 0
  let draws = 0
  summary.perGame.forEach((g, i) => {
    if (dirs.has(g.gameDir)) throw new Error(`${prefix}: 重复 gameDir=${g.gameDir}`)
    dirs.add(g.gameDir)
    if (g.seed !== summary.seedBase + i) throw new Error(`${prefix}: ${g.gameDir} seed=${g.seed}，应为 ${summary.seedBase + i}`)
    const expectedSide = i % 2 === 1 ? 1 : 0
    if (g.planSide !== expectedSide) throw new Error(`${prefix}: ${g.gameDir} planSide=${g.planSide}，应为 ${expectedSide}`)
    if (g.winner === null) draws++
    else if (g.winner === g.planSide) wins++
    else losses++
  })
  if (summary.wins !== wins || summary.losses !== losses || summary.draws !== draws) {
    throw new Error(`${prefix}: 胜负聚合与 perGame 不一致`)
  }
}

/** 同格两臂必须逐 seed、逐执舵侧配对；胜负和 planId 刻意不参与配对键。 */
export function assertPairedBatchSummaries(a: RouteBatchSummary, b: RouteBatchSummary): void {
  if (a.games !== b.games || a.seedBase !== b.seedBase || a.gameVersion !== b.gameVersion) {
    throw new Error("storage pairing: games/seedBase/gameVersion 不一致")
  }
  if (a.perGame.length !== b.perGame.length) throw new Error("storage pairing: perGame 长度不一致")
  for (let i = 0; i < a.perGame.length; i++) {
    const x = a.perGame[i]!
    const y = b.perGame[i]!
    if (x.seed !== y.seed || x.planSide !== y.planSide) {
      throw new Error(`storage pairing: 第 ${i} 局 seed/planSide 不一致`)
    }
  }
}

/** t1 冻结的固定索引抽样；只读 perGame 位置，不读胜负。 */
export function selectGamesAtFixedIndices(summary: RouteBatchSummary, kind: "evidence" | "heldout"): RouteBatchGameRow[] {
  const indices = kind === "evidence" ? EVIDENCE_SAMPLE_INDICES : HELDOUT_SAMPLE_INDICES
  const expectedGames = kind === "evidence" ? 8 : 100
  if (summary.games !== expectedGames || summary.perGame.length !== expectedGames) {
    throw new Error(`storage sampling: ${kind} 必须 ${expectedGames} 局，实际 ${summary.games}/${summary.perGame.length}`)
  }
  const selected = indices.map((index) => summary.perGame[index]!)
  if (kind === "heldout") {
    const side0 = selected.filter((g) => g.planSide === 0).length
    const side1 = selected.filter((g) => g.planSide === 1).length
    if (side0 !== 4 || side1 !== 4) throw new Error(`storage sampling: held-out 座次必须 4/4，实际 ${side0}/${side1}`)
  }
  return selected
}

async function directGameFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  if (entries.some((e) => e.isSymbolicLink())) throw new Error(`storage: 拒绝 game 目录符号链接 ${dir}`)
  return entries.filter((e) => e.isFile()).map((e) => e.name).sort(compareText)
}

async function oldManifestOf(batchDir: string): Promise<RouteStorageManifest | null> {
  const path = join(batchDir, ROUTE_STORAGE_MANIFEST)
  if (!existsSync(path)) return null
  const old = await readJson<RouteStorageManifest>(path)
  if (old.schemaVersion !== ROUTE_STORAGE_SCHEMA_VERSION) throw new Error(`storage: 不支持 ${path} 的 schemaVersion`)
  return old
}

function retainedBytesOf(records: readonly StoredGameRecord[]): number {
  return records.filter((g) => g.retained)
    .reduce((sum, g) => sum + Object.values(g.files).reduce((n, f) => n + f.bytes, 0), 0)
}

async function archiveBatch(kind: "evidence" | "heldout", opts: ArchiveBatchOptions): Promise<RouteStorageManifest> {
  const batchDir = resolve(opts.batchDir)
  const summaryPath = join(batchDir, "summary.json")
  const opponentSummaryPath = join(batchDir, "summary.side1.json")
  const summary = await readJson<RouteBatchSummary>(summaryPath)
  assertBatchSummary(summary, opts)
  const opponentSummary = await readJson<RouteBatchSummary>(opponentSummaryPath)
  if (opponentSummary.planId !== opts.opponentPlanId) {
    throw new Error(`storage ${batchDir}: 对手 planId=${opponentSummary.planId} != ${opts.opponentPlanId}`)
  }
  if (opponentSummary.games !== summary.games || opponentSummary.seedBase !== summary.seedBase
    || opponentSummary.gameVersion !== summary.gameVersion || opponentSummary.perGame.length !== summary.perGame.length) {
    throw new Error(`storage ${batchDir}: 对手 summary 的 games/seedBase/gameVersion/perGame 不配对`)
  }
  for (let i = 0; i < summary.perGame.length; i++) {
    const a = summary.perGame[i]!
    const b = opponentSummary.perGame[i]!
    if (a.seed !== b.seed || b.planSide !== (1 - a.planSide)) {
      throw new Error(`storage ${batchDir}: 对手第 ${i} 局 seed/执舵侧不配对`)
    }
  }
  const selected = selectGamesAtFixedIndices(summary, kind)
  const selectedDirs = new Set(selected.map((g) => g.gameDir))
  const old = await oldManifestOf(batchDir)
  if (old && (old.kind !== kind || old.planId !== opts.planId || old.opponentPlanId !== opts.opponentPlanId
    || old.games !== opts.expectedGames || old.seedBase !== summary.seedBase)) {
    throw new Error(`storage ${batchDir}: 已有清单身份不匹配，拒绝覆盖`)
  }
  const oldGames = new Map(old?.perGame.map((g) => [g.gameDir, g]) ?? [])
  const actualDirs = (await readdir(batchDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-")).map((e) => e.name)
  const expectedDirs = new Set(summary.perGame.map((g) => g.gameDir))
  const extra = actualDirs.filter((d) => !expectedDirs.has(d))
  if (extra.length > 0) throw new Error(`storage ${batchDir}: summary 外 game 目录 ${extra.join(",")}`)

  const records: StoredGameRecord[] = []
  for (const g of summary.perGame) {
    const retained = selectedDirs.has(g.gameDir)
    const dir = join(batchDir, g.gameDir)
    const names = existsSync(dir) ? await directGameFiles(dir) : []
    const missingRequired = REQUIRED_GAME_FILES.filter((name) => !names.includes(name))
    const previous = oldGames.get(g.gameDir)
    if (retained && missingRequired.length > 0) {
      throw new Error(`storage ${batchDir}: ${g.gameDir} 缺 ${missingRequired.join(",")}，未删除任何文件`)
    }
    if (!retained && names.length === 0 && previous) {
      // 中断恢复：非抽中局已在上一轮落清单后删除，沿用其原始哈希。
      records.push({ ...previous, retained: false })
      continue
    }
    if (missingRequired.length > 0) throw new Error(`storage ${batchDir}: ${g.gameDir} 缺 ${missingRequired.join(",")}`)
    const files: Record<string, StoredFileDigest> = {}
    for (const name of names) files[name] = await hashFile(join(dir, name))
    records.push({ gameDir: g.gameDir, seed: g.seed, planSide: g.planSide, retained, files })
  }
  const base = {
    schemaVersion: ROUTE_STORAGE_SCHEMA_VERSION,
    kind,
    planId: opts.planId,
    opponentPlanId: opts.opponentPlanId,
    gameVersion: summary.gameVersion,
    games: summary.games,
    seedBase: summary.seedBase,
    summarySha256: (await hashFile(summaryPath)).sha256,
    opponentSummarySha256: (await hashFile(opponentSummaryPath)).sha256,
    sampling: {
      algorithm: "fixed-indices-v1" as const,
      indices: [...(kind === "evidence" ? EVIDENCE_SAMPLE_INDICES : HELDOUT_SAMPLE_INDICES)],
      selectedGameDirs: selected.map((g) => g.gameDir),
      selectedSeeds: selected.map((g) => g.seed),
    },
    perGame: records,
    retainedBytes: retainedBytesOf(records),
  }
  const manifestPath = join(batchDir, ROUTE_STORAGE_MANIFEST)
  // 先持久化全部哈希，再删除；崩溃后可用上面的 previous 分支恢复。
  await writeJsonAtomic(manifestPath, { ...base, complete: false, pruned: false })
  for (const g of records) {
    if (!g.retained && existsSync(join(batchDir, g.gameDir))) await rm(join(batchDir, g.gameDir), { recursive: true, force: true })
  }
  const manifest: RouteStorageManifest = { ...base, complete: true, pruned: true }
  await writeJsonAtomic(manifestPath, manifest)
  await verifyStoredBatch(batchDir)
  return manifest
}

export async function archiveEvidenceBatch(opts: ArchiveBatchOptions): Promise<RouteStorageManifest> {
  return archiveBatch("evidence", opts)
}

export async function archiveHeldOutBatch(opts: ArchiveBatchOptions): Promise<RouteStorageManifest> {
  return archiveBatch("heldout", opts)
}

export async function verifyStoredBatch(batchDir: string): Promise<RouteStorageManifest> {
  const manifest = await readJson<RouteStorageManifest>(join(batchDir, ROUTE_STORAGE_MANIFEST))
  if (!manifest.complete || manifest.schemaVersion !== ROUTE_STORAGE_SCHEMA_VERSION) throw new Error("storage verify: 清单未完成或版本不符")
  const summaryPath = join(batchDir, "summary.json")
  const opponentSummaryPath = join(batchDir, "summary.side1.json")
  if ((await hashFile(summaryPath)).sha256 !== manifest.summarySha256
    || (await hashFile(opponentSummaryPath)).sha256 !== manifest.opponentSummarySha256) {
    throw new Error("storage verify: summary 哈希变化")
  }
  const summary = await readJson<RouteBatchSummary>(summaryPath)
  const expectedSelected = selectGamesAtFixedIndices(summary, manifest.kind).map((g) => g.gameDir)
  if (JSON.stringify(expectedSelected) !== JSON.stringify(manifest.sampling.selectedGameDirs)) {
    throw new Error("storage verify: 固定索引抽样不可恢复")
  }
  const retained = manifest.perGame.filter((g) => g.retained)
  if (retained.length !== expectedSelected.length) throw new Error("storage verify: 留存局数违反策略")
  for (const g of manifest.perGame) {
    const dir = join(batchDir, g.gameDir)
    if (!g.retained) {
      if (existsSync(dir)) throw new Error(`storage verify: 非抽中目录仍存在 ${g.gameDir}`)
      continue
    }
    const names = await directGameFiles(dir)
    for (const required of REQUIRED_GAME_FILES) if (!names.includes(required)) throw new Error(`storage verify: ${g.gameDir} 缺 ${required}`)
    for (const [name, expected] of Object.entries(g.files)) {
      const actual = await hashFile(join(dir, name))
      if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw new Error(`storage verify: ${g.gameDir}/${name} 哈希不符`)
    }
  }
  return manifest
}

export interface RouteLineagePlan {
  planId: string
  parentPlanId: string | null
  context: { deckCode: string; gameVersion: string }
}

export interface RouteLineageUnit {
  chainId: string
  generation: 1 | 2 | 3
  rootPlanId: string
  plan: RouteLineagePlan
}

/** 校验代内父指针、链内继承，以及三个外部对手不与任何实验链相交。 */
export function assertRouteLineage(input: {
  roots: RouteLineagePlan[]
  units: RouteLineageUnit[]
  opponents: RouteLineagePlan[]
  expectedRoots?: number
  expectedUnits?: number
}): void {
  const expectedRoots = input.expectedRoots ?? 2
  const expectedUnits = input.expectedUnits ?? 36
  if (input.roots.length !== expectedRoots || input.opponents.length !== 3 || input.units.length !== expectedUnits) {
    throw new Error(`lineage: exact matrix 应为 ${expectedRoots} r0 + 3 外部对手 + ${expectedUnits} units，实际 ${input.roots.length}/${input.opponents.length}/${input.units.length}`)
  }
  const roots = new Map(input.roots.map((p) => [p.planId, p]))
  if (roots.size !== input.roots.length) throw new Error("lineage: 重复 r0 planId")
  for (const root of input.roots) if (root.parentPlanId !== null) throw new Error(`lineage: r0 ${root.planId} parent 非 null`)
  const externalIds = new Set(input.opponents.map((p) => p.planId))
  if (externalIds.size !== input.opponents.length) throw new Error("lineage: 重复外部 planId")
  for (const p of input.opponents) {
    if (p.parentPlanId !== null) throw new Error(`lineage: 外部对手 ${p.planId} 不是独立根`)
    if (roots.has(p.planId)) throw new Error(`lineage: 外部对手 ${p.planId} 与 r0 重合`)
    if (input.roots.some((r) => r.context.deckCode === p.context.deckCode)) throw new Error(`lineage: 外部对手 ${p.planId} 与 r0 deck 根重合`)
  }
  const byChain = new Map<string, RouteLineageUnit[]>()
  for (const unit of input.units) {
    const list = byChain.get(unit.chainId) ?? []
    list.push(unit)
    byChain.set(unit.chainId, list)
    if (!roots.has(unit.rootPlanId)) throw new Error(`lineage: ${unit.chainId} 引用了未知 r0`)
    if (externalIds.has(unit.plan.planId)) throw new Error(`lineage: 实验计划 ${unit.plan.planId} 与外部对手重合`)
    if (unit.plan.parentPlanId === unit.plan.planId) throw new Error(`lineage: ${unit.chainId}.r${unit.generation} 不得自指`)
  }
  for (const [chainId, list] of byChain) {
    list.sort((a, b) => a.generation - b.generation)
    if (list.length !== 3 || list.some((u, i) => u.generation !== i + 1)) throw new Error(`lineage: ${chainId} 必须恰有 r1/r2/r3`)
    for (let i = 0; i < list.length; i++) {
      const unit = list[i]!
      const root = roots.get(unit.rootPlanId)!
      const previous = i === 0 ? null : list[i - 1]!.plan
      const expected = previous?.planId ?? unit.rootPlanId
      if (unit.plan.planId === expected) {
        // keep: 内容寻址 ID 不变，不能令 parentPlanId=planId 自指；继承上一已发布计划的父指针。
        const inherited = previous?.parentPlanId ?? root.parentPlanId
        if (unit.plan.parentPlanId !== inherited) {
          throw new Error(`lineage: ${chainId}.r${i + 1} keep 代应继承父指针 ${String(inherited)}`)
        }
      } else if (unit.plan.parentPlanId !== expected) {
        throw new Error(`lineage: ${chainId}.r${i + 1} 父代应为 ${expected}`)
      }
      if (unit.plan.context.deckCode !== root.context.deckCode || unit.plan.context.gameVersion !== root.context.gameVersion) {
        throw new Error(`lineage: ${chainId}.r${i + 1} deck/gameVersion 偏离本链 r0`)
      }
      if (externalIds.has(expected)) throw new Error(`lineage: ${chainId} 从外部对手继承`)
    }
  }
}

export const ROUTE_FROZEN_OPPONENTS = [
  { label: "O1", planId: "af4c6f14aaac", deckCode: "ATCQ4x0OGECw5FkPBQCR8JIPGUAg9JcPCWBw9r0YE6FhijYZDGGQlskQFrFwC90RDjAA",
    sha256: "75d6eb9cc33ef29c3a2f555ec85e2ef44d7e41c99c07e251c072513433b1011b", relativePath: "output/tournament-48-flash/plans/deepseek-flash/v4.8/general.1.r0.json" },
  { label: "O2", planId: "aa68cb9b0aad", deckCode: "E2HxNl8MAUDQxFkMFpAhyWIOCTBw45wOCUDA5J0PCUDR9DQPC2Bg9rYYC6HQC70QE7AA",
    sha256: "e236cc65df2bbdc20afeead7a4a47245a835d988796fb89cfc40d2b74a0d14d4", relativePath: "output/tournament-48-flash/plans/deepseek-flash/v4.8/general.2.r0.json" },
  { label: "O3", planId: "a3ae39a9eac0", deckCode: "AECQySoMAJGgOkYOBxDQ4pwOCSDA9J0PCUDR9jQPE2BA+bYPC5FgEb0RFUGATcQUDNAA",
    sha256: "4625742e2232a4f3e1a1a99106dc215538090d60735b65f8754f7f210c89282e", relativePath: "output/tournament-48-flash/plans/deepseek-flash/v4.8/general.5.r0.json" },
] as const

/** 只读复核冻结对手的文件哈希与独立根身份；不修改历史 tournament 产物。 */
export async function verifyFrozenExternalOpponents(packageRoot: string): Promise<RouteLineagePlan[]> {
  const plans: RouteLineagePlan[] = []
  for (const expected of ROUTE_FROZEN_OPPONENTS) {
    const path = join(packageRoot, expected.relativePath)
    const digest = await hashFile(path)
    if (digest.sha256 !== expected.sha256) throw new Error(`external ${expected.label}: 文件 SHA-256 不符 ${path}`)
    const plan = await readJson<RouteLineagePlan & { version?: string; author?: string }>(path)
    if (plan.version !== "GamePlanV1" || plan.author !== "deepseek-flash" || plan.parentPlanId !== null
      || plan.planId !== expected.planId || plan.context.deckCode !== expected.deckCode
      || plan.context.gameVersion !== "v4.8.0") {
      throw new Error(`external ${expected.label}: 计划身份/deck/version/独立根校验失败`)
    }
    plans.push(plan)
  }
  const rootIds = new Set(["dd4e7337bba8", "04522c0e62b5"])
  const rootDecks = new Set([
    "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA",
    "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA",
  ])
  if (plans.some((p) => rootIds.has(p.planId) || rootDecks.has(p.context.deckCode))) {
    throw new Error("external: 对手与 A/B r0 谱系根重合")
  }
  return plans
}

export const ROUTE_DISK_DEFAULTS = {
  evidenceGames: 36 * 8,
  evidenceSamples: 36 * 2,
  heldOutPlans: 36 + 2,
  opponents: 3,
  heldOutGamesPerPlanOpponent: 100,
  heldOutSamplesPerBatch: 8,
  evidenceBytesPerGame: 2 * 1024 ** 2,
  sampleBytesPerGame: 2 * 1024 ** 2,
  summaryBytesPerBatch: 2 * 1024 ** 2,
  planBytesEach: 1024 ** 2,
  metadataBytes: 64 * 1024 ** 2,
  hardLimitBytes: 8 * 1024 ** 3,
} as const

export function estimateRouteDiskBudget(overrides: Partial<typeof ROUTE_DISK_DEFAULTS> = {}) {
  const c = { ...ROUTE_DISK_DEFAULTS, ...overrides }
  const batches = c.heldOutPlans * c.opponents
  const evidenceBytes = c.evidenceSamples * c.evidenceBytesPerGame
  const sampleBytes = batches * c.heldOutSamplesPerBatch * c.sampleBytesPerGame
  const summaryBytes = batches * c.summaryBytesPerBatch
  const planBytes = c.heldOutPlans * c.planBytesEach
  const estimatedBytes = evidenceBytes + sampleBytes + summaryBytes + planBytes + c.metadataBytes
  return { ...c, batches, heldOutGames: batches * c.heldOutGamesPerPlanOpponent,
    retainedTraceGames: c.evidenceSamples + batches * c.heldOutSamplesPerBatch,
    evidenceBytes, sampleBytes, summaryBytes, planBytes, estimatedBytes,
    withinHardLimit: estimatedBytes <= c.hardLimitBytes }
}

export async function measureTreeBytes(root: string): Promise<number> {
  let total = 0
  async function walk(dir: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, e.name)
      if (e.isSymbolicLink()) throw new Error(`storage budget: 拒绝符号链接 ${path}`)
      if (e.isDirectory()) await walk(path)
      else if (e.isFile()) total += (await stat(path)).size
    }
  }
  await walk(root)
  return total
}

export async function assertRouteDiskLimit(root: string, hardLimitBytes = ROUTE_DISK_DEFAULTS.hardLimitBytes): Promise<number> {
  const bytes = await measureTreeBytes(root)
  if (bytes > hardLimitBytes) throw new Error(`storage budget: ${bytes} bytes 超过硬上限 ${hardLimitBytes}`)
  return bytes
}

interface DiskCharge { type: "reserve" | "release"; chargeId: string; bytes: number }

async function withBudgetLock<T>(logsDir: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(logsDir, { recursive: true })
  // Share the driver's budget/state mutex, but keep the different disk-charge schema in its own
  // ledger. Two independent locks must never guard overlapping writes to logs/charges.jsonl.
  const lock = join(logsDir, "shared.lock")
  let handle: Awaited<ReturnType<typeof open>> | null = null
  for (let i = 0; i < 200 && !handle; i++) {
    try { handle = await open(lock, "wx") } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  if (!handle) throw new Error(`storage budget: 跨分片锁超时 ${lock}；崩溃残留需人工确认后清理`)
  try { return await fn() } finally { await handle.close(); await rm(lock, { force: true }) }
}

async function activeDiskCharges(logsDir: string): Promise<Map<string, number>> {
  const path = join(logsDir, "disk-charges.jsonl")
  const active = new Map<string, number>()
  if (!existsSync(path)) return active
  for (const line of (await readFile(path, "utf-8")).split(/\r?\n/).filter(Boolean)) {
    const charge = JSON.parse(line) as DiskCharge
    if (charge.type === "reserve") active.set(charge.chargeId, charge.bytes)
    else if (charge.type === "release") active.delete(charge.chargeId)
  }
  return active
}

/** A/B 分片共用的预算闸；原始批裁剪前先预约，完成/失败后都释放。 */
export async function withRouteDiskCharge<T>(opts: {
  outRoot: string
  chargeId: string
  bytes: number
  hardLimitBytes?: number
  /** driver 的 deck 锁已排除同批并发；崩溃后同一 attempt 可续作并清理旧活动预约。 */
  resumeExisting?: boolean
}, fn: () => Promise<T>): Promise<T> {
  if (!opts.chargeId || !Number.isSafeInteger(opts.bytes) || opts.bytes <= 0) throw new Error("storage budget: 非法 chargeId/bytes")
  const logsDir = join(opts.outRoot, "logs")
  await withBudgetLock(logsDir, async () => {
    const active = await activeDiskCharges(logsDir)
    if (active.has(opts.chargeId)) {
      if (opts.resumeExisting === true) return
      throw new Error(`storage budget: 重复活动 chargeId=${opts.chargeId}`)
    }
    const used = [...active.values()].reduce((a, b) => a + b, 0)
    const cap = opts.hardLimitBytes ?? ROUTE_DISK_DEFAULTS.hardLimitBytes
    if (used + opts.bytes > cap) throw new Error(`storage budget: 预约 ${used}+${opts.bytes} 超过硬上限 ${cap}`)
    await appendFile(join(logsDir, "disk-charges.jsonl"), `${JSON.stringify({ type: "reserve", chargeId: opts.chargeId, bytes: opts.bytes })}\n`, "utf-8")
  })
  try { return await fn() } finally {
    await withBudgetLock(logsDir, async () => {
      const active = await activeDiskCharges(logsDir)
      if (active.has(opts.chargeId)) {
        await appendFile(join(logsDir, "disk-charges.jsonl"), `${JSON.stringify({ type: "release", chargeId: opts.chargeId, bytes: opts.bytes })}\n`, "utf-8")
      }
    })
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args[0] === "--") args.shift()
  const command = args[0] ?? "budget"
  const value = (name: string): string | undefined => args[args.indexOf(name) + 1]
  if (command === "budget") {
    const report = estimateRouteDiskBudget()
    console.log(JSON.stringify(report, null, 2))
    if (value("--root")) console.log(JSON.stringify({ actualBytes: await assertRouteDiskLimit(value("--root")!) }, null, 2))
    return
  }
  if (command === "verify") {
    console.log(JSON.stringify(await verifyStoredBatch(value("--batch")!), null, 2))
    return
  }
  if (command === "evidence" || command === "heldout") {
    const opts: ArchiveBatchOptions = {
      batchDir: value("--batch")!,
      planId: value("--plan-id")!,
      opponentPlanId: value("--opponent-plan-id")!,
      expectedGames: Number(value("--games") ?? (command === "evidence" ? 8 : 100)),
      ...(value("--sample-key") ? { sampleKey: value("--sample-key") } : {}),
    }
    const result = command === "evidence" ? await archiveEvidenceBatch(opts) : await archiveHeldOutBatch(opts)
    console.log(JSON.stringify({ kind: result.kind, games: result.games, retainedBytes: result.retainedBytes,
      selectedGameDirs: result.sampling.selectedGameDirs }, null, 2))
    return
  }
  throw new Error("usage: route-strength-storage.ts budget [--root DIR] | verify --batch DIR | evidence|heldout --batch DIR --plan-id ID --opponent-plan-id ID [--games N] [--sample-key KEY]")
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
