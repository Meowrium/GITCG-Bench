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
 * tournament-measure — 锦标赛的**环路外对称测量**（不进 own-generations 证据）。
 *
 * 4.8 单模型实验的测量族（M0/M0b/M1）当时只在 `.tmp/measure-48-flash.mjs` 里，
 * 未入仓；本文件按它的批配置形态（见 `output/tournament-48-flash/measure/configs/`）
 * 与 `measure-report.md` 的口径重建一个可复用 CLI。
 *
 * 三族（两侧均用 portfolio，保持完整策略组合对称；种子独立、写
 * `<outRoot>/measure/`、不进 `battles/` ⇒ `collectXBatches` 永远扫不到）：
 * - `symmetric`（M0）：每代 r、每有序模型对 X≠Y、每有序卡组对 (di,dj)：
 *   X@r 持 di（为对手 dj 起草的树） vs Y@r 持 dj（为对手 di 起草的树）。
 *   覆盖跨模型镜像格（di=dj）与双向执舵。
 * - `sameModel`（M0s）：每代 r、每模型 X、每 di≠dj：同模型跨卡组；
 *   与 M0 合起来 = 每代 5×8=40 名选手的全部 1,560 个有序对（每对 2 局，先后手各一）。
 * - `anchor`（M1）：r=1..rounds，X@r 持 di vs X@r0 持 dj（全部 64 格），
 *   读「相对冻结 r0 锚」的绝对轨迹。
 *
 * 用法（gi-agent 包目录内）：
 *   pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> gen
 *   pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> run [--concurrency 6] [--force]
 *   pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> status
 *   pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> export
 *   pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> report
 *
 * 之后用 tree-bench 结算：
 *   cd packages/benchmark
 *   pnpm analyze --input <outRoot>/measure/results.symmetric.json --out <outRoot>/measure/ratings --bootstrap 200 --seed <seed>
 *   （逐代稠密池：--input results.symmetric.r<r>.json --out ratings/r<r>）
 *
 * 口径：M0/M0s 的每一对都是同代两名选手，两侧均按对手卡组路由各自 portfolio；
 * M1 只读轨迹，不参与代际裁决（裁决仍按
 * docs/contracts/strength-measurement.md §in-loop vs 对称测量）。
 */

import { spawnPnpmAsync, runPool } from "./async-pool.js"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { mapWinner } from "./tournament-export.js"
import { tournamentPortfolioManifestPath } from "./tournament-config.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"

// ── 类型 ─────────────────────────────────────────────────────────────────

export type MeasureFamily = "symmetric" | "sameModel" | "anchor"
  | "sameGeneration" | "sameModelGeneration" | "crossModelEndpoint"

export type MeasureDesign = "legacy" | "balanced-v1"

export interface MeasureCell {
  family: MeasureFamily
  /** 计划侧代数 */
  round: number
  /** 对手侧代数（symmetric/sameModel = round；anchor = 0） */
  oppRound: number
  planModel: string
  planDeck: number
  oppModel: string
  oppDeck: number
  games: number
  seedBase: number
  /** balanced-v1：每个 raw seed 在同格内交换两侧各跑一局；跨格不重复 */
  seeds?: number[]
  /** 路径/文件安全的唯一键 */
  key: string
}

export interface MeasureGames {
  symmetric: number
  sameModel: number
  anchor: number
}

export interface MeasureSeedBases {
  symmetric: number
  sameModel: number
  anchor: number
}

export interface MeasurePlanBatchConfig {
  portfolio: string
  opponent: { type: "plan"; portfolio: string }
  opponentDeckCode: string
  games: number
  seedBase: number
  seeds?: number[]
  alternateFirstPlayer: true
  seatPairs?: true
  concurrency: 1
  outDir: string
  gameVersion: string
  traceSignatures: "lean"
}

export interface MeasureRow {
  p1: string
  p2: string
  winner: "p1" | "p2" | "draw"
  period: number
  family: MeasureFamily
  seed: number
  seedCluster: string
  matchup: string
  planSide: 0 | 1
}

/** tournament.resolved.json 的最小子集（只读测量需要的字段） */
export interface ResolvedForMeasure {
  models: Array<{ name: string }>
  environments: Array<{
    label: string
    gameVersion: string
    decks: Array<{ index: number; deckCode: string; characters?: string[] }>
  }>
  rounds: number
  seedBase: number
  /** balanced-v1 的首个 H raw seed（缺省 91_000_000 = 冒烟/历史口径）。 */
  measureFirstSeed?: number
}

export const MEASURE_DEFAULTS: { games: MeasureGames; seeds: MeasureSeedBases } = {
  // 每格 14 局 = 7 先 + 7 后（alternateFirstPlayer 按 planSide 均分）；2026-10-24 用户口径。
  games: { symmetric: 14, sameModel: 14, anchor: 14 },
  // 与 in-loop（seedBase + fnv < 100k）、4.8 measure（73/74M）都不重叠
  seeds: { symmetric: 81_000_000, sameModel: 82_000_000, anchor: 83_000_000 },
}

// ── 纯逻辑：赛程枚举 ─────────────────────────────────────────────────────

export function enumerateMeasureCells(
  models: readonly string[],
  deckCount: number,
  rounds: number,
  games: MeasureGames = MEASURE_DEFAULTS.games,
  seeds: MeasureSeedBases = MEASURE_DEFAULTS.seeds,
): MeasureCell[] {
  if (models.length === 0) throw new Error("measure：models 为空")
  if (deckCount < 1) throw new Error("measure：deckCount 必须 ≥1")
  const cells: MeasureCell[] = []
  const push = (
    family: MeasureFamily,
    round: number,
    oppRound: number,
    planModel: string,
    planDeck: number,
    oppModel: string,
    oppDeck: number,
    seedBase: number,
  ): void => {
    const key = `${family}__r${round}__${planModel}__d${planDeck}__vs__${oppModel}__d${oppDeck}__o${oppRound}`
    cells.push({ family, round, oppRound, planModel, planDeck, oppModel, oppDeck, games: games[family], seedBase, key })
  }
  // M0：跨模型 × 跨卡组（含 di=dj 镜像格），每代
  let idx = 0
  for (let r = 0; r <= rounds; r++) {
    for (const x of models) {
      for (const y of models) {
        if (x === y) continue
        for (let di = 0; di < deckCount; di++) {
          for (let dj = 0; dj < deckCount; dj++) {
            push("symmetric", r, r, x, di, y, dj, seeds.symmetric + idx++)
          }
        }
      }
    }
  }
  // M0s：同模型 × 跨卡组（di≠dj），每代
  idx = 0
  for (let r = 0; r <= rounds; r++) {
    for (const x of models) {
      for (let di = 0; di < deckCount; di++) {
        for (let dj = 0; dj < deckCount; dj++) {
          if (di === dj) continue
          push("sameModel", r, r, x, di, x, dj, seeds.sameModel + idx++)
        }
      }
    }
  }
  // M1：X@r 持 di vs X@r0 持 dj（r≥1，全部 64 格）
  idx = 0
  for (let r = 1; r <= rounds; r++) {
    for (const x of models) {
      for (let di = 0; di < deckCount; di++) {
        for (let dj = 0; dj < deckCount; dj++) {
          push("anchor", r, 0, x, di, x, dj, seeds.anchor + idx++)
        }
      }
    }
  }
  return cells
}

/**
 * balanced-v1：无序选手对 + 同 seed 换侧，避免有序方向与座位重复展开。
 * 同代覆盖全部 model×deck 选手两两对局；跨代用同模型同卡组全代际对，
 * 再以同卡组 r0↔r4 的跨模型端点补足三维交叉。所有 raw seed 跨格唯一。
 */
export function enumerateBalancedMeasureCells(
  models: readonly string[],
  deckCount: number,
  rounds: number,
  gamesPerCell = 14,
  firstSeed = 91_000_000,
): MeasureCell[] {
  if (models.length === 0) throw new Error("balanced measure：models 为空")
  if (deckCount < 1 || rounds < 1) throw new Error("balanced measure：deckCount ≥1 且 rounds ≥1")
  if (!Number.isInteger(gamesPerCell) || gamesPerCell < 2 || gamesPerCell % 2 !== 0) {
    throw new Error("balanced measure：gamesPerCell 必须是 ≥2 的偶数")
  }
  const cells: MeasureCell[] = []
  let nextSeed = firstSeed
  const push = (
    family: MeasureFamily,
    round: number,
    oppRound: number,
    planModel: string,
    planDeck: number,
    oppModel: string,
    oppDeck: number,
  ): void => {
    const seeds = Array.from({ length: gamesPerCell / 2 }, (_, i) => nextSeed + i)
    nextSeed += seeds.length
    const key = `${family}__r${round}__${planModel}__d${planDeck}__vs__${oppModel}__d${oppDeck}__o${oppRound}`
    cells.push({
      family, round, oppRound, planModel, planDeck, oppModel, oppDeck,
      games: gamesPerCell, seedBase: seeds[0]!, seeds, key,
    })
  }

  const players = models.flatMap((model) =>
    Array.from({ length: deckCount }, (_, deck) => ({ model, deck })),
  )
  for (let r = 0; r <= rounds; r++) {
    for (let a = 0; a < players.length; a++) {
      for (let b = a + 1; b < players.length; b++) {
        const p1 = players[a]!
        const p2 = players[b]!
        push("sameGeneration", r, r, p1.model, p1.deck, p2.model, p2.deck)
      }
    }
  }
  for (const model of models) {
    for (let deck = 0; deck < deckCount; deck++) {
      for (let older = 0; older < rounds; older++) {
        for (let newer = older + 1; newer <= rounds; newer++) {
          push("sameModelGeneration", newer, older, model, deck, model, deck)
        }
      }
    }
  }
  for (let x = 0; x < models.length; x++) {
    for (let y = x + 1; y < models.length; y++) {
      for (let deck = 0; deck < deckCount; deck++) {
        push("crossModelEndpoint", rounds, 0, models[x]!, deck, models[y]!, deck)
        push("crossModelEndpoint", rounds, 0, models[y]!, deck, models[x]!, deck)
      }
    }
  }
  return cells
}

// ── 纯逻辑：路径与批配置 ─────────────────────────────────────────────────

/**
 * P6（2026-11-05）：measure 的每一侧都**必须**绑定该代不可变快照 `portfolio.r<round>.json`。
 * 旧实现会在快照缺失时回退到动态 `portfolio.json`——正式矩阵中 evolve 推进指针后，
 * r0 格会错用 r1 计划（冒烟发现）。现在缺快照即 fail-fast，绝不回退。
 * 跨代 cell 由调用方分别传 own round / opp round（newer/older）各查一次。
 */
export function measurePortfolioManifestPath(
  outRoot: string,
  model: string,
  envLabel: string,
  ownDeck: number,
  round: number,
): string {
  const immutable = tournamentPortfolioManifestPath(outRoot, model, envLabel, ownDeck, round)
  if (!existsSync(immutable)) {
    throw new Error(
      `measure：缺少不可变 portfolio 快照 ${immutable}（${model}/${envLabel}/d${ownDeck}@r${round}）；`
      + "禁止回退动态 portfolio.json——先跑完该代 evolve 或检查 round 配置",
    )
  }
  return immutable
}

export function measureCellDir(outRoot: string, cell: MeasureCell): string {
  const family = cell.family === "anchor" ? "anchor" : cell.family
  // sameModelGeneration 在同一 (model, deck, r) 下有多个对手代 o（0≤o<r）：
  // 目录必须带 oppRound，否则不同 o 的 cell 会写入同一目录并互相覆盖
  // （2026-11-09 冲突修复）。仅该家族追加后缀，其余家族路径保持逐字节不变，
  // 已完成的 4060 个 cell 产物继续有效。
  const oTag = cell.family === "sameModelGeneration" ? `__o${cell.oppRound}` : ""
  return join(
    outRoot,
    "measure",
    `r${cell.round}`,
    family,
    `${cell.planModel}__d${cell.planDeck}__vs__${cell.oppModel}__d${cell.oppDeck}${oTag}`,
  )
}

export function measureConfigPath(outRoot: string, cell: MeasureCell): string {
  return join(outRoot, "measure", "configs", `${cell.key}.json`)
}

export function measureBatchConfigOf(
  outRoot: string,
  envLabel: string,
  gameVersion: string,
  decks: ReadonlyArray<{ deckCode: string }>,
  cell: MeasureCell,
): MeasurePlanBatchConfig {
  const planDeckCode = decks[cell.planDeck]?.deckCode
  const oppDeckCode = decks[cell.oppDeck]?.deckCode
  if (!planDeckCode) throw new Error(`measure：decks[${cell.planDeck}] 不存在`)
  if (!oppDeckCode) throw new Error(`measure：decks[${cell.oppDeck}] 不存在`)
  return {
    portfolio: measurePortfolioManifestPath(outRoot, cell.planModel, envLabel, cell.planDeck, cell.round),
    opponent: {
      type: "plan",
      portfolio: measurePortfolioManifestPath(outRoot, cell.oppModel, envLabel, cell.oppDeck, cell.oppRound),
    },
    opponentDeckCode: oppDeckCode,
    games: cell.games,
    seedBase: cell.seedBase,
    ...(cell.seeds !== undefined ? { seeds: [...cell.seeds], seatPairs: true as const } : {}),
    alternateFirstPlayer: true,
    concurrency: 1,
    outDir: measureCellDir(outRoot, cell),
    gameVersion,
    traceSignatures: "lean",
  }
}

// ── 纯逻辑：结果聚合 ─────────────────────────────────────────────────────

export interface MeasurePortfolioIdentity {
  portfolioId: string
  planIds: string[]
}

export function measurePortfolioIdentityOf(portfolio: ResolvedPortfolio): MeasurePortfolioIdentity {
  return {
    portfolioId: portfolio.portfolioId,
    planIds: [...new Set([portfolio.generalId, ...portfolio.singles.map((s) => s.planId)])],
  }
}

export function assertMeasureTraceIdentity(
  trace: { planId?: string; portfolioId?: string },
  expected: MeasurePortfolioIdentity,
  where: string,
): void {
  if (trace.portfolioId !== expected.portfolioId) {
    throw new Error(`measure：${where} portfolioId=${trace.portfolioId ?? "<missing>"}，期望 ${expected.portfolioId}`)
  }
  if (trace.planId === undefined || !expected.planIds.includes(trace.planId)) {
    throw new Error(`measure：${where} planId=${trace.planId ?? "<missing>"} 不在该代 portfolio 层集合中`)
  }
}

export interface MeasureGameSummary {
  perGame: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null; gameDir?: string }>
}

async function validateMeasureCellIdentities(
  outRoot: string,
  envLabel: string,
  cell: MeasureCell,
  summary: MeasureGameSummary,
  cache: Map<string, Promise<ResolvedPortfolio>>,
): Promise<void> {
  const load = (path: string): Promise<ResolvedPortfolio> => {
    let pending = cache.get(path)
    if (!pending) {
      pending = loadPortfolioWithValidation(path).then((x) => x.portfolio)
      cache.set(path, pending)
    }
    return pending
  }
  const [plan, opponent] = await Promise.all([
    load(measurePortfolioManifestPath(outRoot, cell.planModel, envLabel, cell.planDeck, cell.round)),
    load(measurePortfolioManifestPath(outRoot, cell.oppModel, envLabel, cell.oppDeck, cell.oppRound)),
  ])
  const expected = [measurePortfolioIdentityOf(plan), measurePortfolioIdentityOf(opponent)] as const
  for (const game of summary.perGame) {
    if (!game.gameDir) throw new Error(`measure：${cell.key} 有 perGame 缺 gameDir，无法校验代次身份`)
    for (const side of [0, 1] as const) {
      const traceName = side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
      const tracePath = join(measureCellDir(outRoot, cell), game.gameDir, traceName)
      const trace = JSON.parse(await readFile(tracePath, "utf-8")) as { planId?: string; portfolioId?: string }
      assertMeasureTraceIdentity(trace, expected[side], `${cell.key}/${game.gameDir}/${traceName}（cell r${cell.round}/r${cell.oppRound}）`)
    }
  }
}

export function playerIdOf(model: string, deck: number, round: number): string {
  return `${model}/d${deck}@r${round}`
}

export function modelIdOf(model: string, round: number): string {
  return `${model}@r${round}`
}

/** 单个批 summary → 相对 p1（计划侧选手）的行 */
export function rowsOfSummary(cell: MeasureCell, summary: MeasureGameSummary): MeasureRow[] {
  const p1 = playerIdOf(cell.planModel, cell.planDeck, cell.round)
  const p2 = playerIdOf(cell.oppModel, cell.oppDeck, cell.oppRound)
  return summary.perGame.map((g) => ({
    p1,
    p2,
    winner: mapWinner(g.winner, g.planSide),
    period: cell.round,
    family: cell.family,
    seed: g.seed,
    seedCluster: `seed:${g.seed}`,
    matchup: `${cell.planDeck}-vs-${cell.oppDeck}`,
    planSide: g.planSide,
  }))
}

/** by-model 视图：同代同模型自对局剔除；保留跨代身份及全部 seed 字段。 */
export function byModelRowsOf(rows: readonly MeasureRow[]): MeasureRow[] {
  const out: MeasureRow[] = []
  const asModel = (player: string): { id: string; round: number } | null => {
    const match = /^(.*)\/d\d+@r(\d+)$/.exec(player)
    return match ? { id: modelIdOf(match[1]!, Number(match[2])), round: Number(match[2]) } : null
  }
  for (const row of rows) {
    const a = asModel(row.p1)
    const b = asModel(row.p2)
    if (!a || !b || a.id === b.id) continue
    out.push({ ...row, p1: a.id, p2: b.id })
  }
  return out
}

// ── 文件侧 ───────────────────────────────────────────────────────────────

const GI_AGENT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

async function readResolved(outRoot: string): Promise<ResolvedForMeasure> {
  const p = join(outRoot, "tournament.resolved.json")
  if (!existsSync(p)) {
    throw new Error(`缺少 ${p}（先跑一次 model-tournament 让 resolved 落盘）`)
  }
  const raw = JSON.parse(await readFile(p, "utf-8")) as ResolvedForMeasure
  if (!Array.isArray(raw.models) || raw.models.length === 0) throw new Error("resolved：models 为空")
  const env = raw.environments?.[0]
  if (!env) throw new Error("resolved：environments 为空")
  if (!Array.isArray(env.decks) || env.decks.length === 0) throw new Error("resolved：decks 为空")
  return raw
}

function measureContext(resolved: ResolvedForMeasure): {
  models: string[]
  envLabel: string
  gameVersion: string
  decks: Array<{ deckCode: string }>
  deckCount: number
  rounds: number
  firstSeed: number
} {
  const env = resolved.environments[0]!
  return {
    models: resolved.models.map((m) => m.name),
    envLabel: env.label,
    gameVersion: String(env.gameVersion),
    decks: env.decks.map((d) => ({ deckCode: d.deckCode })),
    deckCount: env.decks.length,
    rounds: resolved.rounds,
    firstSeed: resolved.measureFirstSeed ?? 91_000_000,
  }
}

function measureCellsOf(
  ctx: ReturnType<typeof measureContext>,
  design: MeasureDesign,
): MeasureCell[] {
  return design === "balanced-v1"
    ? enumerateBalancedMeasureCells(ctx.models, ctx.deckCount, ctx.rounds, 14, ctx.firstSeed)
    : enumerateMeasureCells(ctx.models, ctx.deckCount, ctx.rounds)
}

async function cmdGen(outRoot: string, design: MeasureDesign): Promise<void> {
  const resolved = await readResolved(outRoot)
  const ctx = measureContext(resolved)
  const cells = measureCellsOf(ctx, design)
  const cfgDir = join(outRoot, "measure", "configs")
  await mkdir(cfgDir, { recursive: true })
  for (const cell of cells) {
    const cfg = measureBatchConfigOf(outRoot, ctx.envLabel, ctx.gameVersion, ctx.decks, cell)
    await writeFile(measureConfigPath(outRoot, cell), `${JSON.stringify(cfg, null, 2)}\n`, "utf-8")
  }
  const byFamily = Object.fromEntries(
    [...new Set(cells.map((c) => c.family))].map((family) => [family, cells.filter((c) => c.family === family).length]),
  )
  const manifest = {
    design,
    env: ctx.envLabel,
    gameVersion: ctx.gameVersion,
    models: ctx.models,
    deckCount: ctx.deckCount,
    rounds: ctx.rounds,
    seeds: design === "balanced-v1"
      ? { first: cells[0]?.seeds?.[0] ?? null, last: cells.at(-1)?.seeds?.at(-1) ?? null, uniqueAcrossCells: true }
      : MEASURE_DEFAULTS.seeds,
    games: design === "balanced-v1" ? { perCell: cells[0]?.games ?? 0 } : MEASURE_DEFAULTS.games,
    seatPairs: design === "balanced-v1",
    cells: cells.length,
    byFamily,
    gamesTotal: cells.reduce((sum, c) => sum + c.games, 0),
  }
  await writeFile(join(outRoot, "measure", "measure.manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8")
  console.log(
    `[measure] gen：design=${design}，${cells.length} 个批（${Object.entries(byFamily).map(([k, v]) => `${k}=${v}`).join(" ")}），共 ${manifest.gamesTotal} 局`,
  )
}

async function cmdStatus(outRoot: string, design: MeasureDesign): Promise<void> {
  const resolved = await readResolved(outRoot)
  const ctx = measureContext(resolved)
  const cells = measureCellsOf(ctx, design)
  let done = 0
  for (const cell of cells) {
    if (existsSync(join(measureCellDir(outRoot, cell), "summary.json"))) done++
  }
  console.log(`[measure] status：done ${done}/${cells.length}，pending ${cells.length - done}`)
  for (const family of [...new Set(cells.map((c) => c.family))]) {
    const list = cells.filter((c) => c.family === family)
    const d = list.filter((c) => existsSync(join(measureCellDir(outRoot, c), "summary.json"))).length
    console.log(`  - ${family}: ${d}/${list.length}`)
  }
}

async function cmdRun(outRoot: string, concurrency: number, force: boolean, design: MeasureDesign): Promise<void> {
  const resolved = await readResolved(outRoot)
  const ctx = measureContext(resolved)
  const cells = measureCellsOf(ctx, design)
  const pending = cells.filter((c) => force || !existsSync(join(measureCellDir(outRoot, c), "summary.json")))
  console.log(`[measure] run：${pending.length}/${cells.length} 个批待跑（concurrency=${concurrency}）`)
  const failures: Array<{ key: string; error: string }> = []
  let finished = 0
  await runPool(pending, concurrency, async (cell) => {
    const cfgPath = measureConfigPath(outRoot, cell)
    if (!existsSync(cfgPath)) {
      failures.push({ key: cell.key, error: `缺批配置 ${cfgPath}（先跑 gen）` })
      return
    }
    const res = await spawnPnpmAsync(["run", "plan:batch", cfgPath], {
      cwd: GI_AGENT_DIR,
      env: process.env,
      timeoutMs: 30 * 60_000,
    })
    finished++
    if (!res.ok) {
      failures.push({ key: cell.key, error: res.output.split("\n").slice(-8).join("\n") })
      console.error(`[measure] ✗ ${cell.key}（${finished}/${pending.length}）`)
    } else if (finished % 20 === 0 || finished === pending.length) {
      console.log(`[measure] ✓ ${finished}/${pending.length}（最近 ${cell.key}）`)
    }
  })
  if (failures.length > 0) {
    await writeFile(join(outRoot, "measure", "failures.json"), `${JSON.stringify(failures, null, 2)}\n`, "utf-8")
    console.error(`[measure] ${failures.length} 个批失败（可重跑 run 只补缺）`)
    process.exit(1)
  }
  console.log(`[measure] run 完成：${finished} 个批`)
}

async function cmdExport(outRoot: string, design: MeasureDesign): Promise<void> {
  const resolved = await readResolved(outRoot)
  const ctx = measureContext(resolved)
  const cells = measureCellsOf(ctx, design)
  const rows: MeasureRow[] = []
  const anchorRows: MeasureRow[] = []
  const portfolioCache = new Map<string, Promise<ResolvedPortfolio>>()
  let missing = 0
  for (const cell of cells) {
    const summaryPath = join(measureCellDir(outRoot, cell), "summary.json")
    if (!existsSync(summaryPath)) {
      missing++
      continue
    }
    const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as MeasureGameSummary
    if (!Array.isArray(summary.perGame)) {
      missing++
      continue
    }
    await validateMeasureCellIdentities(outRoot, ctx.envLabel, cell, summary, portfolioCache)
    const cellRows = rowsOfSummary(cell, summary)
    if (["anchor", "sameModelGeneration", "crossModelEndpoint"].includes(cell.family)) anchorRows.push(...cellRows)
    else rows.push(...cellRows)
  }
  const writeResults = async (path: string, list: readonly MeasureRow[]): Promise<void> => {
    await writeFile(path, `${JSON.stringify(list, null, 2)}\n`, "utf-8")
  }
  const symRows = rows
  await writeResults(join(outRoot, "measure", "results.symmetric.json"), symRows)
  for (let r = 0; r <= ctx.rounds; r++) {
    await writeResults(join(outRoot, "measure", `results.symmetric.r${r}.json`), symRows.filter((x) => x.period === r))
  }
  await writeResults(join(outRoot, "measure", "results.anchor.json"), anchorRows)
  await writeResults(join(outRoot, "measure", "results.symmetric.by-model.json"), byModelRowsOf(symRows))

  // 汇总读数（不含 rating；rating 交给 tree-bench analyze）
  const summarise = (list: readonly MeasureRow[]): Record<string, unknown> => {
    const byPeriod: Record<number, { games: number; p1: number; p2: number; draw: number }> = {}
    for (const row of list) {
      const b = (byPeriod[row.period] ??= { games: 0, p1: 0, p2: 0, draw: 0 })
      b.games++
      if (row.winner === "p1") b.p1++
      else if (row.winner === "p2") b.p2++
      else b.draw++
    }
    return byPeriod
  }
  const report = {
    env: ctx.envLabel,
    gameVersion: ctx.gameVersion,
    cells: cells.length,
    missingCells: missing,
    games: rows.length + anchorRows.length,
    symmetricGames: rows.length,
    anchorGames: anchorRows.length,
    symmetricByPeriod: summarise(rows),
    anchorByPeriod: summarise(anchorRows),
  }
  await writeFile(join(outRoot, "measure", "measure.json"), `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  console.log(`[measure] export：symmetric=${rows.length} 局，anchor=${anchorRows.length} 局，缺 ${missing} 个批`)
  if (missing > 0) console.warn("[measure] 有批未完成；补跑 run 后再 export（不要用不完整的结果结算评级）")
}

async function cmdReport(outRoot: string, design: MeasureDesign): Promise<void> {
  await cmdExport(outRoot, design)
  const resolved = await readResolved(outRoot)
  const ctx = measureContext(resolved)
  const sym = JSON.parse(await readFile(join(outRoot, "measure", "results.symmetric.json"), "utf-8")) as MeasureRow[]
  const anchor = existsSync(join(outRoot, "measure", "results.anchor.json"))
    ? (JSON.parse(await readFile(join(outRoot, "measure", "results.anchor.json"), "utf-8")) as MeasureRow[])
    : []
  const byModel = byModelRowsOf(sym)
  const rate = (wins: number, games: number): string => (games === 0 ? "n/a" : `${(100 * wins / games).toFixed(1)}%`)
  const lines: string[] = []
  lines.push(design === "balanced-v1" ? "# 环路外对称测量（balanced-v1）" : "# 环路外对称测量（M0/M0s/M1）")
  lines.push("")
  lines.push(`- 环境：\`${ctx.envLabel}\` / \`${ctx.gameVersion}\`；模型 ${ctx.models.length} 家 × ${ctx.deckCount} 副卡组 × ${ctx.rounds + 1} 代`)
  lines.push(design === "balanced-v1"
    ? "- 口径：无序选手对 + 同 seed 换侧；同代完全 round-robin、同模型同卡组跨代、同卡组跨模型 r0↔末代；全部 portfolio-vs-portfolio"
    : "- 口径：M0 跨模型跨卡组 + M0s 同模型跨卡组（portfolio-vs-portfolio，独立种子，先后手交替）；M1 对冻结 r0 锚")
  lines.push(`- 产物：\`measure/results.symmetric*.json\`（tree-bench 输入）、\`measure/results.anchor.json\`、\`measure/measure.json\``)
  lines.push("")
  lines.push("## 1. 代际 × 模型（M0 跨模型，平局计 0.5）")
  lines.push("")
  lines.push(`| 代 | ${ctx.models.map((m) => m).join(" | ")} |`)
  lines.push(`|---|${ctx.models.map(() => "---").join("|")}|`)
  for (let r = 0; r <= ctx.rounds; r++) {
    const cells: string[] = []
    for (const m of ctx.models) {
      const games = byModel.filter((x) => x.period === r && (x.p1 === modelIdOf(m, r) || x.p2 === modelIdOf(m, r)))
      let score = 0
      for (const g of games) {
        if (g.p1 === modelIdOf(m, r)) score += g.winner === "p1" ? 1 : g.winner === "draw" ? 0.5 : 0
        else score += g.winner === "p2" ? 1 : g.winner === "draw" ? 0.5 : 0
      }
      cells.push(`${rate(score, games.length)} (n=${games.length})`)
    }
    lines.push(`| r${r} | ${cells.join(" | ")} |`)
  }
  lines.push("")
  lines.push("## 2. 代际 × 卡组（M0+M0s，平局计 0.5）")
  lines.push("")
  lines.push(`| 卡组 | ${Array.from({ length: ctx.rounds + 1 }, (_, r) => `r${r}`).join(" | ")} |`)
  lines.push(`|---|${Array.from({ length: ctx.rounds + 1 }, () => "---").join("|")}|`)
  for (let d = 0; d < ctx.deckCount; d++) {
    const cells: string[] = []
    for (let r = 0; r <= ctx.rounds; r++) {
      const games = sym.filter((x) => x.period === r && (x.p1.endsWith(`/d${d}@r${r}`) || x.p2.endsWith(`/d${d}@r${r}`)))
      let score = 0
      for (const g of games) {
        if (g.p1.endsWith(`/d${d}@r${r}`)) score += g.winner === "p1" ? 1 : g.winner === "draw" ? 0.5 : 0
        else score += g.winner === "p2" ? 1 : g.winner === "draw" ? 0.5 : 0
      }
      cells.push(`${rate(score, games.length)} (n=${games.length})`)
    }
    lines.push(`| d${d} | ${cells.join(" | ")} |`)
  }
  lines.push("")
  lines.push(design === "balanced-v1" ? "## 3. 跨代测量（新代计划侧视角）" : "## 3. 对 r0 锚（M1，同模型）")
  lines.push("")
  lines.push("| 模型 | 代 | 胜率（平局 0.5） | n |")
  lines.push("|---|---|---|---|")
  for (const m of ctx.models) {
    for (let r = 1; r <= ctx.rounds; r++) {
      const games = anchor.filter((x) => x.period === r && x.p1.startsWith(`${m}/`))
      let score = 0
      for (const g of games) score += g.winner === "p1" ? 1 : g.winner === "draw" ? 0.5 : 0
      lines.push(`| ${m} | r${r} | ${rate(score, games.length)} | ${games.length} |`)
    }
  }
  lines.push("")
  lines.push(design === "balanced-v1"
    ? "> 判读护栏：单格只作描述；按 seed cluster 聚合与重采样，不能把同 seed 的两个座位当成独立样本。跨代读数与同代 round-robin 分表报告，不混合解释。"
    : "> 判读护栏：M1 的对手是冻结 r0 锚；单格读数低于 ±15pp 噪声底，不得据此裁决强度。代际裁决以 M0/M0s 的池化读数为准（见 docs/contracts/strength-measurement.md）。")
  await writeFile(join(outRoot, "measure", "report.md"), `${lines.join("\n")}\n`, "utf-8")
  console.log(`[measure] report：${join(outRoot, "measure", "report.md")}`)
}

// ── CLI ─────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const positional = argv.filter((a) => !a.startsWith("--"))
  const outRootArg = positional[0]
  const cmd = positional[1]
  const valid = ["gen", "run", "status", "export", "report"]
  if (!outRootArg || !cmd || !valid.includes(cmd)) {
    console.error("用法：pnpm exec gnx scripts/ops/tournament-measure.ts <outRoot> <gen|run|status|export|report> [--concurrency N] [--force] [--design=legacy|balanced-v1]")
    process.exit(1)
  }
  const outRoot = resolve(outRootArg)
  const concurrencyArg = argv.find((a) => a.startsWith("--concurrency="))?.split("=")[1]
    ?? (argv.includes("--concurrency") ? argv[argv.indexOf("--concurrency") + 1] : undefined)
  const concurrency = concurrencyArg ? Number(concurrencyArg) : 6
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    console.error(`--concurrency 必须是 ≥1 的整数（实为 ${JSON.stringify(concurrencyArg)}）`)
    process.exit(1)
  }
  const force = argv.includes("--force")
  const designArg = argv.find((a) => a.startsWith("--design="))?.split("=")[1] ?? "legacy"
  if (designArg !== "legacy" && designArg !== "balanced-v1") {
    console.error(`--design 仅支持 legacy|balanced-v1（实为 ${JSON.stringify(designArg)}）`)
    process.exit(1)
  }
  const design: MeasureDesign = designArg
  switch (cmd) {
    case "gen": await cmdGen(outRoot, design); break
    case "run": await cmdRun(outRoot, concurrency, force, design); break
    case "status": await cmdStatus(outRoot, design); break
    case "export": await cmdExport(outRoot, design); break
    case "report": await cmdReport(outRoot, design); break
  }
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  await main()
}
