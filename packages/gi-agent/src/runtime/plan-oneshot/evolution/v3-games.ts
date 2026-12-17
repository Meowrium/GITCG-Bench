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
 * evolution/v3-games — V3 演化管线的**生产对局适配器**（唯一实现，不另起引擎）。
 *
 * 每格 = 「候选 × 一个冻结参照 × 一个种子池 × 显式 raw seed 清单」，本模块把它翻译成
 * 一份 `PlanBatchConfig` 交给既有的 `runPlanBatch`（= `plan:batch` 的同一入口），
 * 因此 seat pairs / 种子池标签 / boundary 快照 / player trace 全部走生产通道。
 *
 * ## 计费单位（与 config/gate 对齐）
 *
 * **计费单位是「场」（= 一局引擎对局，绑定座次），不是 seed 数。** 一个 raw seed 在
 * `seatPairs` 下跑两场（planSide 0 / 1），所以 `reservedMatches = Σ 2 × |rawSeeds|`。
 * 调度器必须在调用前按该值预留；本适配器拒绝「先跑再算账」，也拒绝预留不足。
 * `caps.games` 是同一单位的天花板（`calls` / `tokens` 不在本模块消耗，原样回传）。
 *
 * ## 契约
 *
 * 1. **CRN 两座**：每格恒 `seatPairs: true` + `alternateFirstPlayer: true`，
 *    `games = 2 × |rawSeeds|`；同 seed 的 planSide 0/1 由 `pairedRowsOf` 成对返回。
 * 2. **候选演化 / 参照冻结**：候选侧 `evolutionV3: true`，参照侧
 *    `opponentEvolutionV3: false` —— 参照的键面与链序逐字节等于旧实现，不随被测臂漂移。
 * 3. **真实观测面**：`captureBoundarySnapshots: true` + `traceSignatures`（缺省 `"full"`，
 *    可选 `"lean"` 以短哈希指针压缩 trace 体积，消费侧经 `sig-backfill.ts` 回填）；
 *    逐局核验 `plan_boundary_snapshots*.json` 与 player trace 真的落盘，再回传路径。
 * 4. **准确池标签**：逐 seed 标签取自 `seedPoolArtifactTagOf`（pool / deriveVersion /
 *    frozenAt 与池配置同源，`atRound` 支持 V_r 轮换后按 evidence 记名）；同格标签必须
 *    一致，写进 batch 的 `seedPool` 因此不是手填值。
 * 5. **E/V/H 不互读**：每池独立产物根，两池同根或互相嵌套即 fail-fast；格目录恒为
 *    `<poolRoot>/<contestId>`，contestId 限 `[A-Za-z0-9._-]`，不存在跨池路径。
 * 6. **冻结参照身份**：`planId`（与文件内容比对）与可选 `planSha256`（文件字节哈希）
 *    都对上才开跑 —— 「异构冻结参照」不能靠文件名相信。
 *
 * ## 不做什么
 *
 * - 不生成赛程（代次/池/种子由调度器显式给出）、不做胜负裁决与淘汰；
 * - 不做 seed 预留与池容量审计（归 `seed-pools.ts`）；本模块只保证「用的 seed 真的
 *   属于所声明的池」；
 * - 不新增第二套引擎或第二套计费口径。
 */

import { createHash } from "node:crypto"
import { access, readFile } from "node:fs/promises"
import { isAbsolute, join, resolve, sep } from "node:path"
import type { GameData, Version } from "@gi-tcg/core"
import {
  loadPlanWithValidation,
  runPlanBatch,
  type PlanBatchConfig,
  type PlanBatchGameRow,
  type PlanBatchSummary,
} from "../batch-runner.js"
import type { TurnSolverOptions } from "./turn-solver-config.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../portfolio.js"
import { sideFileNames } from "../plan-replay.js"
import { seedPoolArtifactTagOf, type SeedPoolLabel, type SeedPoolsV1 } from "../seed-pools.js"
import type { PlanTraceSeedPoolTag } from "../trace.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"

/** 产物与调度的 schema 标签（下游报告引用它，不自己拼字符串） */
export const V3_GAMES_SCHEMA = "plan-evolution-v3-games/1" as const

/** contestId / 参赛方 id 进目录名与报告键：禁止分隔符与空白 */
const ID_RE = /^[A-Za-z0-9._-]+$/

/**
 * 目录名用的 id 校验：除字符集外还必须**不是** `.` / `..`——两者都能通过 ID_RE，
 * 但 `resolve(root, ".")` = root 本身、`resolve(root, "..")` = 父目录，会让 run 目录
 * 穿透到池根或池外。导出给 ports / config 侧复用同一条判据。
 */
export function isSafeDirId(id: unknown): id is string {
  return typeof id === "string" && ID_RE.test(id) && id !== "." && id !== ".."
}

/**
 * config 侧给出的冻结对手（`evolutionOpponents` / `publicOpponents` 的元素）。
 * `planPath` 是**唯一**计划来源：参照恒为单计划文件（portfolio 只属于候选/父路径）。
 */
export interface V3OpponentSpec {
  id: string
  /** 该对手自己的牌表分享码（同时作 batch 的 opponentDeckCode / 候选 single 的路由键） */
  deckCode: string
  planPath: string
  /** 身份：必须等于装载后计划的 `planId` */
  planId: string
  /** 可选身份：计划文件字节的 sha256（给出则逐字节核对） */
  planSha256?: string
}

/** 外部计费上限（本模块只消耗 `games`；`calls` / `tokens` 原样回传） */
export interface V3GamesCaps {
  games: number
  calls: number
  tokens: number
}

/** 候选/父路径：单计划文件，或 General+Singles portfolio manifest（二选一） */
export interface V3CandidateSource {
  id: string
  planPath?: string
  portfolioPath?: string
  /** 谱系标注（仅回传，不参与对局）：该候选来自哪个父代 */
  parentId?: string
}

/** 赛程的一项：一个分组 × 一个冻结对手 × 一个池 × 显式 raw seed 清单 */
export interface V3ScheduleEntry {
  /** 分组 id（唯一；作 run 目录名 ⇒ 只允许 `[A-Za-z0-9._-]`） */
  groupId: string
  /** 对手来自哪个 roster（演化臂对手 / 公共冻结参照） */
  roster: "evolution" | "public"
  opponentId: string
  /** 该组所属种子池 id（必须存在于 `seedPools.pools`） */
  poolId: string
  /** 显式 raw seed 清单（无重复；必须全部属于 `poolId` 的 rawSeeds） */
  rawSeeds: readonly number[]
}

export interface V3GamesRequest {
  candidate: V3CandidateSource
  /** config.evolutionOpponents */
  evolutionOpponents: readonly V3OpponentSpec[]
  /** config.publicOpponents */
  publicOpponents: readonly V3OpponentSpec[]
  schedule: readonly V3ScheduleEntry[]
  seedPools: SeedPoolsV1
  /** 逐池产物根（池 id → 目录）；E/V/H 必须分开，重叠即 fail-fast */
  poolRoots: Readonly<Record<string, string>>
  /** config.caps（给出时 `games` 必须 ≥ reservedMatches） */
  caps?: V3GamesCaps
  /** config.gameVersion */
  gameVersion?: Version
  /** config.deckCode：候选牌表；给出时校验候选计划/portfolio 的 `context.deckCode` */
  deckCode?: string
  concurrency?: number
  /** 池标签判读时点（缺省 = 各池自身代次） */
  atRound?: number
  /**
   * 本臂的求解器运行配置（**来自受信 runConfig**，见 `turnSolverOfRunConfig`）。
   *
   * 传给 `PlanBatchConfig.turnSolver` 后对局才按同一份开关/预算执行；不传 = 关闭态。
   * 身份里写了 `enabled: true` 却漏传，会让开启态身份实际按关闭态打（错分），所以调用方
   * 一律经 `turnSolverOfRunConfig` 取值而不是各自读配置。
   */
  turnSolver?: TurnSolverOptions
  /** trace 签名模式（缺省 `"full"`；`"lean"` = 16-hex 短哈希指针，消费侧经 `sig-backfill.ts` 回填） */
  traceSignatures?: "full" | "lean"
}

/** 一格的可执行计划（纯计算，零 IO） */
export interface V3ContestSlot {
  contestId: string
  groupId: string
  roster: "evolution" | "public"
  opponentId: string
  poolId: string
  /** 该格在 `atRound` 时点的池标签（取自 `seedPoolArtifactTagOf`） */
  pool: SeedPoolLabel
  /** run 目录 = `<poolRoot>/<groupId>`（独立、互不覆盖） */
  outDir: string
  seeds: readonly number[]
  /** 场数 = 2 × |seeds|（seat pairs；计费单位是场，不是 seed） */
  games: number
  /** 写进 batch 的精确池标签（pool/deriveVersion/frozenAt 与池配置同源） */
  seedPoolTag: PlanTraceSeedPoolTag
  opponentDeckCode: string
  /** 装载顺序无关的参战方 id（回传用） */
  candidateId: string
  candidateParentId?: string
}

export interface V3GamesPlan {
  schema: typeof V3_GAMES_SCHEMA
  slots: readonly V3ContestSlot[]
  /** **计费单位 = 场**：Σ 2 × |rawSeeds|（不含重试/预热；本适配器不产生额外场） */
  reservedMatches: number
  errors: readonly string[]
}

/** 单场 terminal 读数（只取终局事实） */
export interface V3SeatTerminal {
  planSide: 0 | 1
  winner: 0 | 1 | null
  rounds: number
  gameDir: string
  /** 候选侧是否赢下这场（平局 false） */
  candidateWon: boolean
}

/** 同一 raw seed 的两场（CRN 成对） */
export interface V3PairedTerminalRow {
  schema: typeof V3_GAMES_SCHEMA
  contestId: string
  groupId: string
  roster: "evolution" | "public"
  opponentId: string
  poolId: string
  pool: SeedPoolLabel
  seed: number
  side0: V3SeatTerminal
  side1: V3SeatTerminal
  /** 两场合计（候选视角） */
  candidateWins: number
  candidateLosses: number
  draws: number
}

export interface V3ContestResult {
  slot: V3ContestSlot
  runDir: string
  summary: PlanBatchSummary
  pairedRows: readonly V3PairedTerminalRow[]
  /** 已核实存在的 boundary 快照文件（side0 / side1） */
  boundarySnapshotFiles: readonly string[]
  /** 已核实存在的**候选侧** player trace 文件（逐局核对文件内 `side === planSide`） */
  traceFiles: readonly string[]
  /** 对手侧 trace 留痕（不参与证据链；跨座审计用） */
  opponentArtifacts: readonly string[]
}

export interface V3GamesResult {
  schema: typeof V3_GAMES_SCHEMA
  contests: readonly V3ContestResult[]
  /** 全部成对读数（按赛程声明序、seed 升序） */
  pairedRows: readonly V3PairedTerminalRow[]
  /** 实际消耗的**场**数（= Σ summary.games；逐格恒等于该格预留值） */
  billedMatches: number
  /** 调用方预留的场数（必须 ≥ `planV3Games().reservedMatches`） */
  reservedMatches: number
  /** 原样回传的 caps（本模块不消耗 calls/tokens） */
  caps?: V3GamesCaps
}

// ── 纯规划 ──────────────────────────────────────────────────────────────

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function slotDirOf(root: string, id: string): string | null {
  if (!isSafeDirId(id)) return null
  const base = resolve(root)
  const dir = resolve(base, id)
  return dir === base || dir.startsWith(`${base}${sep}`) ? dir : null
}

function isInsideOrEqual(outer: string, inner: string): boolean {
  const o = resolve(outer)
  const i = resolve(inner)
  return i === o || i.startsWith(`${o}${sep}`)
}

/** E/V/H 产物根互不重叠的机械判据（导出给 config/gate 侧复用同一条） */
export function poolRootErrors(poolRoots: Readonly<Record<string, string>>): string[] {
  const errors: string[] = []
  const entries = Object.entries(poolRoots)
  for (const [poolId, root] of entries) {
    if (typeof root !== "string" || root.trim().length === 0) errors.push(`池 ${poolId} 缺少产物根（poolRoots）`)
  }
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [aId, aRoot] = entries[i]!
      const [bId, bRoot] = entries[j]!
      if (typeof aRoot !== "string" || typeof bRoot !== "string") continue
      if (aRoot.trim().length === 0 || bRoot.trim().length === 0) continue
      if (isInsideOrEqual(aRoot, bRoot) || isInsideOrEqual(bRoot, aRoot)) {
        errors.push(
          `池 ${aId} 与池 ${bId} 的产物根重叠（${aRoot} / ${bRoot}）——`
          + "E/V/H 产物必须分开存放，否则读侧无法凭路径判归属",
        )
      }
    }
  }
  return errors
}

function opponentRosterOf(request: V3GamesRequest): Map<string, V3OpponentSpec> {
  const byId = new Map<string, V3OpponentSpec>()
  for (const spec of request.evolutionOpponents) byId.set(spec.id, spec)
  // 两个 roster 的 id 必须互不相同（否则 schedule 的 roster 字段失去意义）
  for (const spec of request.publicOpponents) byId.set(spec.id, spec)
  return byId
}

/**
 * 规划：零 IO，先把「能跑几场、跑在哪个目录、写什么标签、参照是谁」全部算清并校验。
 * 调度器在调用前按 `reservedMatches` 预留（单位 = 场）。
 */
export function planV3Games(request: V3GamesRequest): V3GamesPlan {
  const errors: string[] = []
  const candidate = request.candidate

  if (!isSafeDirId(candidate.id)) {
    errors.push(`候选 id 非法：${JSON.stringify(candidate.id)}（只允许 [A-Za-z0-9._-]）`)
  }
  if ((candidate.planPath === undefined) === (candidate.portfolioPath === undefined)) {
    errors.push(`候选 ${candidate.id} 必须且只能给出 planPath 或 portfolioPath 之一`)
  }
  if (request.traceSignatures !== undefined && request.traceSignatures !== "full" && request.traceSignatures !== "lean") {
    errors.push(`traceSignatures 必须是 "full" | "lean"（实为 ${JSON.stringify(request.traceSignatures)}）`)
  }

  // 两个 roster 的 id 空间不相交
  const evolutionIds = new Set<string>()
  const publicIds = new Set<string>()
  for (const spec of request.evolutionOpponents) {
    if (!isSafeDirId(spec.id)) errors.push(`演化对手 id 非法：${JSON.stringify(spec.id)}`)
    if (evolutionIds.has(spec.id)) errors.push(`演化对手 id 重复：${spec.id}`)
    evolutionIds.add(spec.id)
    if (typeof spec.planPath !== "string" || spec.planPath.length === 0) errors.push(`演化对手 ${spec.id}：planPath 必填`)
    if (typeof spec.planId !== "string" || spec.planId.length === 0) errors.push(`演化对手 ${spec.id}：planId 必填（冻结参照的身份）`)
    if (typeof spec.deckCode !== "string" || spec.deckCode.length === 0) errors.push(`演化对手 ${spec.id}：deckCode 必填`)
  }
  for (const spec of request.publicOpponents) {
    if (!isSafeDirId(spec.id)) errors.push(`公共参照 id 非法：${JSON.stringify(spec.id)}`)
    if (publicIds.has(spec.id)) errors.push(`公共参照 id 重复：${spec.id}`)
    publicIds.add(spec.id)
    if (evolutionIds.has(spec.id)) errors.push(`对手 id ${spec.id} 同时出现在 evolutionOpponents 与 publicOpponents`)
    if (typeof spec.planPath !== "string" || spec.planPath.length === 0) errors.push(`公共参照 ${spec.id}：planPath 必填`)
    if (typeof spec.planId !== "string" || spec.planId.length === 0) errors.push(`公共参照 ${spec.id}：planId 必填（冻结参照的身份）`)
    if (typeof spec.deckCode !== "string" || spec.deckCode.length === 0) errors.push(`公共参照 ${spec.id}：deckCode 必填`)
  }
  const rosterOf = opponentRosterOf(request)
  const isPublicId = (id: string) => publicIds.has(id)

  const poolById = new Map(request.seedPools.pools.map((pool) => [pool.id, pool]))
  const usedPoolIds = new Set<string>()
  const slots: V3ContestSlot[] = []
  const seenGroupIds = new Set<string>()

  for (const entry of request.schedule) {
    if (!isSafeDirId(entry.groupId)) {
      errors.push(`分组 id 非法：${JSON.stringify(entry.groupId)}（只允许 [A-Za-z0-9._-]，它是 run 目录名）`)
      continue
    }
    if (seenGroupIds.has(entry.groupId)) {
      errors.push(`分组 id 重复：${entry.groupId}`)
      continue
    }
    seenGroupIds.add(entry.groupId)

    const spec = rosterOf.get(entry.opponentId)
    if (spec === undefined) {
      errors.push(`分组 ${entry.groupId}：对手 ${entry.opponentId} 不在任一 roster 中`)
      continue
    }
    // roster 归属必须与 config 的分区一致（public 参照不会被写进演化臂目录）
    const actualRoster = isPublicId(entry.opponentId) ? "public" : "evolution"
    if (entry.roster !== actualRoster) {
      errors.push(`分组 ${entry.groupId}：对手 ${entry.opponentId} 属于 ${actualRoster}，但赛程声明为 ${entry.roster}`)
      continue
    }

    const pool = poolById.get(entry.poolId)
    if (pool === undefined) {
      errors.push(`分组 ${entry.groupId}：种子池 ${entry.poolId} 不在 seedPools.pools 中`)
      continue
    }
    usedPoolIds.add(pool.id)

    const rawSeeds = [...entry.rawSeeds]
    if (rawSeeds.length === 0) {
      errors.push(`分组 ${entry.groupId}：rawSeeds 为空——每格必须声明显式种子`)
      continue
    }
    if (new Set(rawSeeds).size !== rawSeeds.length) {
      errors.push(`分组 ${entry.groupId}：rawSeeds 有重复`)
      continue
    }
    if (!rawSeeds.every((seed) => Number.isSafeInteger(seed))) {
      errors.push(`分组 ${entry.groupId}：rawSeeds 必须全是安全整数`)
      continue
    }
    const poolSeeds = new Set(pool.rawSeeds)
    const foreign = rawSeeds.filter((seed) => !poolSeeds.has(seed))
    if (foreign.length > 0) {
      errors.push(
        `分组 ${entry.groupId}：raw seed [${foreign.join(", ")}] 不在池 ${pool.id}（${pool.role}）的显式清单中`
        + "——池标签不能手填，必须由池成员推出",
      )
      continue
    }

    const root = request.poolRoots[pool.id]
    if (typeof root !== "string" || root.trim().length === 0) {
      errors.push(`分组 ${entry.groupId}：池 ${pool.id} 缺少产物根（poolRoots）`)
      continue
    }
    const outDir = slotDirOf(root, entry.groupId)
    if (outDir === null) {
      errors.push(`分组 ${entry.groupId}：无法在池根下解出 run 目录`)
      continue
    }

    const tags = rawSeeds.map((seed) => seedPoolArtifactTagOf(request.seedPools, pool.id, seed, request.atRound))
    const tag = tags[0]!
    const inconsistent = tags.find(
      (item) => item.poolId !== tag.poolId || item.pool !== tag.pool || item.deriveVersion !== tag.deriveVersion || item.frozenAt !== tag.frozenAt,
    )
    if (inconsistent !== undefined) {
      errors.push(`分组 ${entry.groupId}：同格 seed 的池标签不一致（${tag.poolId}/${tag.pool} vs ${inconsistent.poolId}/${inconsistent.pool}）`)
      continue
    }

    slots.push({
      contestId: entry.groupId,
      groupId: entry.groupId,
      roster: entry.roster,
      opponentId: entry.opponentId,
      poolId: pool.id,
      pool: tag.pool,
      outDir,
      seeds: rawSeeds,
      games: rawSeeds.length * 2,
      seedPoolTag: {
        poolId: tag.poolId,
        pool: tag.pool,
        deriveVersion: tag.deriveVersion,
        frozenAt: tag.frozenAt,
      },
      opponentDeckCode: spec.deckCode,
      candidateId: candidate.id,
      ...(candidate.parentId !== undefined ? { candidateParentId: candidate.parentId } : {}),
    })
  }

  errors.push(...poolRootErrors(request.poolRoots))
  for (const poolId of usedPoolIds) {
    if (!request.poolRoots[poolId]) {
      const message = `池 ${poolId} 缺少产物根（poolRoots）`
      if (!errors.includes(message)) errors.push(message)
    }
  }

  const reservedMatches = slots.reduce((sum, slot) => sum + slot.games, 0)
  if (request.caps !== undefined) {
    if (!isSafeCount(request.caps.games)) {
      errors.push(`caps.games 必须是安全非负整数（实为 ${JSON.stringify(request.caps.games)}）`)
    } else if (reservedMatches > request.caps.games) {
      errors.push(`赛程需要 ${reservedMatches} 场 > caps.games ${request.caps.games}——请缩减赛程或提高 caps`)
    }
  }

  return { schema: V3_GAMES_SCHEMA, slots, reservedMatches, errors: [...new Set(errors)] }
}

// ── 成对读数 ────────────────────────────────────────────────────────────

function seatTerminalOf(row: PlanBatchGameRow): V3SeatTerminal {
  return {
    planSide: row.planSide,
    winner: row.winner,
    rounds: row.rounds,
    gameDir: row.gameDir,
    candidateWon: row.winner !== null && row.winner === row.planSide,
  }
}

/**
 * 逐局行 → 同 seed 的成对读数。缺座次 / 重复座次 / 座位数不为 2 一律抛错：
 * 成对读数的前提是 seat pairs 真的生效，静默退化会把「没做座次对照」读成「座次无差异」。
 */
export function pairedRowsOf(summary: PlanBatchSummary, slot: V3ContestSlot): V3PairedTerminalRow[] {
  if (summary.seatPairs !== true) {
    throw new Error(`分组 ${slot.contestId}：summary 未声明 seatPairs —— CRN 两座没有真正生效`)
  }
  const bySeed = new Map<number, PlanBatchGameRow[]>()
  for (const row of summary.perGame) {
    const bucket = bySeed.get(row.seed) ?? []
    bucket.push(row)
    bySeed.set(row.seed, bucket)
  }
  const rows: V3PairedTerminalRow[] = []
  for (const seed of [...bySeed.keys()].sort((a, b) => a - b)) {
    const games = bySeed.get(seed)!
    if (games.length !== 2) {
      throw new Error(`分组 ${slot.contestId} seed ${seed}：期望 2 场（seat pairs），实为 ${games.length}`)
    }
    const side0 = games.find((row) => row.planSide === 0)
    const side1 = games.find((row) => row.planSide === 1)
    if (side0 === undefined || side1 === undefined) {
      throw new Error(`分组 ${slot.contestId} seed ${seed}：座次不是 0/1 各一场`)
    }
    const seats = [seatTerminalOf(side0), seatTerminalOf(side1)]
    const candidateWins = seats.filter((seat) => seat.candidateWon).length
    const draws = seats.filter((seat) => seat.winner === null).length
    rows.push({
      schema: V3_GAMES_SCHEMA,
      contestId: slot.contestId,
      groupId: slot.groupId,
      roster: slot.roster,
      opponentId: slot.opponentId,
      poolId: slot.poolId,
      pool: slot.pool,
      seed,
      side0: seats[0]!,
      side1: seats[1]!,
      candidateWins,
      candidateLosses: seats.length - candidateWins - draws,
      draws,
    })
  }
  const missing = slot.seeds.filter((seed) => !bySeed.has(seed))
  if (missing.length > 0) {
    throw new Error(`分组 ${slot.contestId}：声明了却没跑到的 seed [${missing.join(", ")}]`)
  }
  return rows
}

// ── gate / Me 的配对面（base = parent，revised = child） ────────────────

/** gate 的一对：同一 (group, seed, seat) 上 parent 与 child 的终局对读 */
export interface GateSeedPair {
  schema: typeof V3_GAMES_SCHEMA
  groupId: string
  seed: number
  seat: 0 | 1
  pool: SeedPoolLabel
  base: { candidateId: string; candidateWon: boolean; winner: 0 | 1 | null; rounds: number }
  revised: { candidateId: string; candidateWon: boolean; winner: 0 | 1 | null; rounds: number }
  /** revised − base 的配对记分（+1 胜 / 0 平 / −1 负），gate 统计的唯一输入 */
  scoreDelta: number
}

export interface GateScore {
  schema: typeof V3_GAMES_SCHEMA
  /** 按 group 聚合（顺序 = 去重后的首次出现序） */
  groups: ReadonlyArray<{ groupId: string; pairs: number; wins: number; losses: number; draws: number; scoreDelta: number }>
  pairs: number
  wins: number
  losses: number
  draws: number
  scoreDelta: number
}

function seatKeyOfPair(row: V3PairedTerminalRow): Array<{ key: string; seat: 0 | 1; terminal: V3SeatTerminal }> {
  return [
    { key: `${row.groupId}|${row.seed}|0`, seat: 0, terminal: row.side0 },
    { key: `${row.groupId}|${row.seed}|1`, seat: 1, terminal: row.side1 },
  ]
}

/**
 * 把两臂（base = parent，revised = child）的成对读数按 (group, seed, seat) 对齐。
 * CRN 的前提是两侧跑**同一份赛程**：键集不等、或同一键出现多次，一律抛错（不静默取子集）。
 * 这就是 gate 需要的 `GateSeedPair[]`（per-group、两座）。
 */
export function gateSeedPairsOf(input: { base: V3GamesResult; revised: V3GamesResult }): GateSeedPair[] {
  const index = (result: V3GamesResult, arm: string): Map<string, { seat: 0 | 1; row: V3PairedTerminalRow; terminal: V3SeatTerminal }> => {
    const map = new Map<string, { seat: 0 | 1; row: V3PairedTerminalRow; terminal: V3SeatTerminal }>()
    for (const row of result.pairedRows) {
      for (const item of seatKeyOfPair(row)) {
        if (map.has(item.key)) throw new Error(`gate：${arm} 臂的键重复 ${item.key}`)
        map.set(item.key, { seat: item.seat, row, terminal: item.terminal })
      }
    }
    return map
  }
  const base = index(input.base, "base")
  const revised = index(input.revised, "revised")
  const missingInRevised = [...base.keys()].filter((key) => !revised.has(key))
  const missingInBase = [...revised.keys()].filter((key) => !base.has(key))
  if (missingInRevised.length > 0 || missingInBase.length > 0) {
    throw new Error(
      "gate：两臂赛程不一致（CRN 不成立）——"
      + `revised 缺 [${missingInRevised.slice(0, 5).join(", ")}${missingInRevised.length > 5 ? " …" : ""}]；`
      + `base 缺 [${missingInBase.slice(0, 5).join(", ")}${missingInBase.length > 5 ? " …" : ""}]`,
    )
  }
  const pairs: GateSeedPair[] = []
  for (const [key, item] of base) {
    const other = revised.get(key)!
    const baseWon = item.terminal.candidateWon
    const revisedWon = other.terminal.candidateWon
    const scoreDelta = (revisedWon ? 1 : 0) - (baseWon ? 1 : 0)
    pairs.push({
      schema: V3_GAMES_SCHEMA,
      groupId: item.row.groupId,
      seed: item.row.seed,
      seat: item.seat,
      pool: item.row.pool,
      base: {
        candidateId: input.base.contests[0]?.slot.candidateId ?? "base",
        candidateWon: baseWon,
        winner: item.terminal.winner,
        rounds: item.terminal.rounds,
      },
      revised: {
        candidateId: input.revised.contests[0]?.slot.candidateId ?? "revised",
        candidateWon: revisedWon,
        winner: other.terminal.winner,
        rounds: other.terminal.rounds,
      },
      scoreDelta,
    })
  }
  return pairs
}

/** gate 的聚合读数（per-group + 合计；`scoreDelta` 是配对增量之和） */
export function gateScoreOf(pairs: readonly GateSeedPair[]): GateScore {
  const order: string[] = []
  const byGroup = new Map<string, { pairs: number; wins: number; losses: number; draws: number; scoreDelta: number }>()
  let wins = 0
  let losses = 0
  let draws = 0
  let scoreDelta = 0
  for (const pair of pairs) {
    if (!byGroup.has(pair.groupId)) order.push(pair.groupId)
    const bucket = byGroup.get(pair.groupId) ?? { pairs: 0, wins: 0, losses: 0, draws: 0, scoreDelta: 0 }
    bucket.pairs++
    if (pair.scoreDelta > 0) bucket.wins++
    else if (pair.scoreDelta < 0) bucket.losses++
    else bucket.draws++
    bucket.scoreDelta += pair.scoreDelta
    byGroup.set(pair.groupId, bucket)
    if (pair.scoreDelta > 0) wins++
    else if (pair.scoreDelta < 0) losses++
    else draws++
    scoreDelta += pair.scoreDelta
  }
  return {
    schema: V3_GAMES_SCHEMA,
    groups: order.map((groupId) => ({ groupId, ...byGroup.get(groupId)! })),
    pairs: pairs.length,
    wins,
    losses,
    draws,
    scoreDelta,
  }
}

// ── 执行 ────────────────────────────────────────────────────────────────

type LoadedContestant = { plan: AnyGamePlanV1V2; portfolio?: ResolvedPortfolio; planFile?: string }

async function loadCandidate(source: V3CandidateSource): Promise<LoadedContestant> {
  if (source.portfolioPath !== undefined) {
    const loaded = await loadPortfolioWithValidation(source.portfolioPath)
    return { plan: loaded.portfolio.general, portfolio: loaded.portfolio }
  }
  const planFile = source.planPath!
  return { plan: await loadPlanWithValidation(planFile), planFile }
}

/** 冻结参照装载：`planId` 必对，`planSha256` 给出则逐字节核对（身份不能靠文件名相信） */
async function loadFrozenOpponent(spec: V3OpponentSpec): Promise<{ plan: AnyGamePlanV1V2; planFile: string }> {
  if (spec.planSha256 !== undefined) {
    const sha = createHash("sha256").update(await readFile(spec.planPath)).digest("hex")
    if (sha !== spec.planSha256) {
      throw new Error(`冻结参照 ${spec.id}：planSha256 不匹配（声明 ${spec.planSha256}，实际 ${sha}）——参照已漂移`)
    }
  }
  const plan = await loadPlanWithValidation(spec.planPath)
  if (plan.planId !== spec.planId) {
    throw new Error(`冻结参照 ${spec.id}：planId 不匹配（声明 ${spec.planId}，文件 ${plan.planId}）`)
  }
  if (plan.context.deckCode !== spec.deckCode) {
    throw new Error(`冻结参照 ${spec.id}：deckCode 不匹配（声明 ${spec.deckCode}，计划 ${plan.context.deckCode}）`)
  }
  return { plan, planFile: spec.planPath }
}

/**
 * `summary.perGame[].gameDir` 是**相对**目录名（`game-0001`，见 batch-runner 的
 * `accumulate(..., gameDirName, ...)`），所以落盘路径必须回到该格的 run 目录再拼。
 * 绝对路径也接受（旧产物/测试桩），避免双重拼接。
 */
function gameDirOf(slot: V3ContestSlot, row: PlanBatchGameRow): string {
  return isAbsolute(row.gameDir) ? row.gameDir : join(slot.outDir, row.gameDir)
}


/**
 * 跨座审计：确认每局的**候选侧**文件确实来自候选而不是对手。
 *
 * 文件命名是角色制（`plan_trace.json` = 候选侧 IO，`plan_trace.side1.json` = 对手侧
 * IO），与本局候选执舵位（`planSide`）无关。因此在 planSide=1 的局里，候选的 trace
 * 仍写在 `plan_trace.json` 内、其 `side` 字段 = 1。判据 = **文件内 `side` 必须等于该局
 * 的 planSide**；不等即抛错（错把对手当候选会让证据方向整体反转，比缺文件更危险）。
 *
 * 返回候选侧（已验证）与对手侧的观测文件路径；对手侧只作留痕，不进证据链。
 */
export async function auditCandidateSideArtifacts(
  summary: PlanBatchSummary,
  slot: V3ContestSlot,
): Promise<{ traceFiles: string[]; boundarySnapshotFiles: string[]; opponentArtifacts: string[] }> {
  const traceFiles: string[] = []
  const boundarySnapshotFiles: string[] = []
  const opponentArtifacts: string[] = []
  for (const row of summary.perGame) {
    const gameDir = gameDirOf(slot, row)
    const candidateTrace = join(gameDir, "plan_trace.json")
    const candidateBoundary = join(gameDir, "plan_boundary_snapshots.json")
    const opponentTrace = join(gameDir, "plan_trace.side1.json")

    if (!(await exists(candidateTrace))) {
      throw new Error(`分组 ${slot.contestId} seed ${row.seed} side ${row.planSide}：候选 trace 缺失（${candidateTrace}）`)
    }
    const trace = JSON.parse(await readFile(candidateTrace, "utf-8")) as { side?: unknown }
    if (trace.side !== row.planSide) {
      throw new Error(
        `分组 ${slot.contestId} seed ${row.seed}：候选 trace 的 side=${JSON.stringify(trace.side)} ≠ 本局 planSide=${row.planSide}`
        + `（${candidateTrace}）——跨座时把对手文件当成候选证据会让证据方向反转`,
      )
    }
    traceFiles.push(candidateTrace)

    if (await exists(candidateBoundary)) {
      const boundary = JSON.parse(await readFile(candidateBoundary, "utf-8")) as { side?: unknown }
      if (boundary.side !== row.planSide) {
        throw new Error(
          `分组 ${slot.contestId} seed ${row.seed}：候选 boundary 的 side=${JSON.stringify(boundary.side)} ≠ 本局 planSide=${row.planSide}（${candidateBoundary}）`,
        )
      }
      boundarySnapshotFiles.push(candidateBoundary)
    }
    if (await exists(opponentTrace)) opponentArtifacts.push(opponentTrace)
  }
  if (boundarySnapshotFiles.length === 0) {
    throw new Error(`分组 ${slot.contestId}：captureBoundarySnapshots 开着却没有任何候选侧 plan_boundary_snapshots.json（run dir ${slot.outDir}）`)
  }
  return { traceFiles, boundarySnapshotFiles, opponentArtifacts }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export interface RunV3GamesOptions {
  /**
   * **调用前**由调度器预留的场数（单位 = 场，不是 seed 数）。
   * 必填：缺省或小于 `planV3Games().reservedMatches` ⇒ 一场都不跑，直接抛错。
   */
  reservationMatches: number
  data?: GameData
  onGameDone?: (line: string) => void
}

/**
 * 执行全部格：装载（含冻结参照身份核验）→ `runPlanBatch`（生产通道）→ 核验场数 /
 * 池标签 / 观测面文件 → 返回独立 run 目录与成对 terminal 读数。
 * fail-fast 顺序保证不会留下「跑了一半却算错账」的产物：规划 → 预留 → 装载 → 跑批 → 核验。
 */
/**
 * A batch failed after it was already billed for some games.
 *
 * The scheduler must not lose that number: on the failure path the caller settles **nothing**
 * (conservative hold), but the run report and the operator still need to see how many games
 * really ran ("started/completed") versus how many were reserved.
 */
export class V3GamesBatchFailure extends Error {
  /** 已经真正打完并记账的场数（跨已完成分组；含失败分组里已完成的局） */
  readonly gamesCompleted: number
  /** 本次调用预留的场数（上界） */
  readonly reservationMatches: number
  readonly cause: unknown

  constructor(input: { gamesCompleted: number; reservationMatches: number; cause: unknown }) {
    const detail = input.cause instanceof Error ? input.cause.message : String(input.cause)
    super(
      `v3-games 批次失败：已打 ${input.gamesCompleted}/${input.reservationMatches} 场（未打的按保守 hold 计入上界，不释放）
${detail}`,
    )
    this.name = "V3GamesBatchFailure"
    this.gamesCompleted = input.gamesCompleted
    this.reservationMatches = input.reservationMatches
    this.cause = input.cause
  }
}

export async function runV3Games(request: V3GamesRequest, options: RunV3GamesOptions): Promise<V3GamesResult> {
  const plan = planV3Games(request)
  if (plan.errors.length > 0) {
    throw new Error(`v3-games 规划失败（${plan.errors.length} 项）：\n${plan.errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const reservationMatches = options?.reservationMatches
  if (!isSafeCount(reservationMatches)) {
    throw new Error("v3-games：必须在调用前给出 reservationMatches（安全非负整数）——计费单位是场，不允许先跑再补账")
  }
  if (reservationMatches < plan.reservedMatches) {
    throw new Error(
      `v3-games：预留不足（预留 ${reservationMatches} 场 < 计划 ${plan.reservedMatches} 场）——`
      + "调度器必须先按 planV3Games().reservedMatches 预留，否则会在跑到一半时超支",
    )
  }

  const candidate = await loadCandidate(request.candidate)
  if (request.deckCode !== undefined) {
    const deckCode = candidate.portfolio !== undefined ? candidate.plan.context.deckCode : candidate.plan.context.deckCode
    if (deckCode !== request.deckCode) {
      throw new Error(`候选 ${request.candidate.id}：牌表与 config.deckCode 不一致（config ${request.deckCode}，候选 ${deckCode}）`)
    }
  }
  const opponents = new Map<string, { plan: AnyGamePlanV1V2; planFile: string }>()
  for (const spec of [...request.evolutionOpponents, ...request.publicOpponents]) {
    if (opponents.has(spec.id)) continue
    opponents.set(spec.id, await loadFrozenOpponent(spec))
  }

  const contests: V3ContestResult[] = []
  const allPairedRows: V3PairedTerminalRow[] = []
  let billedMatches = 0
  /**
   * 失败分组里"已经跑完"的局数：`runPlanBatch` 是并发跑批，分组边界上 `summary` 还没写，
   * 所以用逐局完成的回调自己数（`onGameDone` 每完成一局触发一次）。
   */
  let completedInFlightSlot = 0
  const countGame = (line: string): void => {
    completedInFlightSlot += 1
    options.onGameDone?.(line)
  }

  try {
  for (const slot of plan.slots) {
    const reference = opponents.get(slot.opponentId)!
    const config: PlanBatchConfig = {
      plan: candidate.plan,
      ...(request.gameVersion !== undefined ? { gameVersion: request.gameVersion } : {}),
      ...(request.turnSolver !== undefined ? { turnSolver: request.turnSolver } : {}),
      ...(candidate.portfolio !== undefined ? { portfolio: candidate.portfolio } : {}),
      ...(candidate.portfolio === undefined && candidate.planFile !== undefined ? { planFilePath: candidate.planFile } : {}),
      opponent: { type: "plan", plan: reference.plan },
      opponentDeckCode: slot.opponentDeckCode,
      games: slot.games,
      seedBase: slot.seeds[0]!,
      seeds: slot.seeds,
      seedPool: slot.seedPoolTag,
      outDir: slot.outDir,
      // 候选侧演化 / 参照侧冻结
      evolutionV3: true,
      opponentEvolutionV3: false,
      // CRN 两座
      seatPairs: true,
      alternateFirstPlayer: true,
      // 真实观测面
      captureBoundarySnapshots: true,
      traceSignatures: request.traceSignatures ?? "full",
      ...(request.concurrency !== undefined ? { concurrency: request.concurrency } : {}),
      // 逐局完成回调（顺便为失败路径保留"已打几场"）
      onGameDone: countGame,
    }
    completedInFlightSlot = 0
    const summary = await runPlanBatch(config, options.data)

    if (request.gameVersion !== undefined && summary.gameVersion !== request.gameVersion) throw new Error(`run ruleset mismatch: ${summary.gameVersion} != ${request.gameVersion}`)
    if (summary.games !== slot.games) {
      throw new Error(`分组 ${slot.contestId}：实际 ${summary.games} 场 ≠ 计划 ${slot.games} 场（run dir ${slot.outDir}）`)
    }
    if (summary.seatPairs !== true) {
      throw new Error(`分组 ${slot.contestId}：summary 未落 seatPairs（run dir ${slot.outDir}）`)
    }
    const tag = summary.seedPool
    if (tag === undefined) {
      throw new Error(`分组 ${slot.contestId}：summary 未落 seedPool 标签（run dir ${slot.outDir}）`)
    }
    if (tag.poolId !== slot.seedPoolTag.poolId || tag.pool !== slot.seedPoolTag.pool || tag.deriveVersion !== slot.seedPoolTag.deriveVersion) {
      throw new Error(
        `分组 ${slot.contestId}：summary.seedPool 与计划标签不一致`
        + `（${tag.poolId}/${tag.pool}/${tag.deriveVersion} vs ${slot.seedPoolTag.poolId}/${slot.seedPoolTag.pool}/${slot.seedPoolTag.deriveVersion}）`,
      )
    }

    const pairedRows = pairedRowsOf(summary, slot)

    // 观测面审计（跨座必查）：`plan_trace.json` / `plan_boundary_snapshots.json` 是
    // **角色命名**（plan = 候选，side1 = 对手），不是座位命名。planSide=1 的局里候选执
    // seat1，但候选的 trace 仍在 `plan_trace.json` —— 所以真正能证明"这份 trace 属于
    // 候选"的是文件内的 `side` 字段，必须逐局等于该局的 planSide。只收这些已验证的
    // 候选侧文件，避免下游把对手 trace 当候选证据。
    const audited = await auditCandidateSideArtifacts(summary, slot)
    const boundarySnapshotFiles = audited.boundarySnapshotFiles
    const traceFiles = audited.traceFiles
    const opponentArtifacts = audited.opponentArtifacts

    billedMatches += summary.games
    allPairedRows.push(...pairedRows)
    contests.push({
      slot,
      runDir: slot.outDir,
      summary,
      pairedRows,
      boundarySnapshotFiles: [...new Set(boundarySnapshotFiles)].sort(),
      traceFiles: [...new Set(traceFiles)].sort(),
      opponentArtifacts: [...new Set(opponentArtifacts)].sort(),
    })
  }

  } catch (error) {
    // 失败：把"已打过多少场"保住（调度侧不结算，但读数要能对账）
    throw new V3GamesBatchFailure({
      gamesCompleted: billedMatches + completedInFlightSlot,
      reservationMatches,
      cause: error,
    })
  }

  return {
    schema: V3_GAMES_SCHEMA,
    contests,
    pairedRows: allPairedRows,
    billedMatches,
    reservedMatches: reservationMatches,
    ...(request.caps !== undefined ? { caps: request.caps } : {}),
  }
}
