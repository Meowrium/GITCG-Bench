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
 * evolution/v3-games-ports — 把生产对局适配器（`./v3-games.js`）包成
 * `v3-cycle.ts` 的 `V3CyclePorts` 三件套：`evidence` / `compare` / `rate`。
 *
 * 分块边界（本模块只说这三件事）：
 * - `author` / `revise` / `usage` 不在这里（起草与修订是模型侧端口，`v3-evolution-loader.ts`
 *   那一侧负责）；本模块也不实现 gate 判决——只产出 gate 的**输入**。
 * - **H 没有入口**：本工厂只暴露 evidence（E_r）与 rate（V_r）两个跑批端口；
 *   传入 `role === "heldout"` 的池一律抛错，不存在"顺手读一下 H"的旁路。
 *
 * ## 每 pool 的种子与局数
 *
 * `crn.gamesPerOpponentPerRound` 是**每个对手每轮的实际对局数**（偶数 ≥2），一个 raw
 * seed 产出两座（`V3_SEATS_PER_SEED = 2`），故每个对手取池内**前**
 * `gamesPerOpponentPerRound / 2` 个 raw seed。取"首 K 个"而不是抽样：池清单本身已冻结，
 * 前 K 个是确定的，同一 pool + 同一配置 ⇒ 同一批 seed（可复现，且 gate 的 CRN 配对成立）。
 *
 * ## trainingDirs 只含演化对手
 *
 * `evidence()` 对所有对手（evolution ∪ public）跑批，但返回的 `trainingDirs` **只含
 * evolution 侧 run 目录**——公共参照是评估面，不能作为"学过什么"的证据回灌给 revise。
 * 全部对手的 run 目录仍按 `runsByOpponent[opponentId]` 提供（诊断/切片用），二者不混。
 *
 * ## compare 的输出形状
 *
 * 直接复用 `v3-gate.ts` 的 `V3GatePoolInput` 与其 `pairs: GateSeedPair[]`——配对类型
 * 来自 **`../plan-gate.js` 的 `GateSeedPair`**（本模块不定义同名类型，避免两套口径）。
 * 每个对手一个池条目，`label` = 该对手的**唯一 id**，`kind` = evolution / public-ref。
 */

import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import type { Version } from "@gi-tcg/core"
import type { PlanBatchSummary } from "../batch-runner.js"
import { pairedReadingOf, seedPairOf, type GatePairedReading, type GateSeedPair, type GateSeedPairReading } from "../plan-gate.js"
import { loadPortfolioWithValidation } from "../portfolio.js"
import type { SeedPoolV1, SeedPoolsV1 } from "../seed-pools.js"
import type { V3Artifact, V3CyclePorts, V3EvidenceSlice } from "./v3-cycle.js"
import { v3ConfigRunIdentityOf, type V3ConfigV1, type V3OpponentV1 } from "./v3-config.js"
import { turnSolverOfRunConfig } from "./v4-launch-plan.js"

/**
 * 每个 raw seed 的座位数（两座一对）= `v3-config.ts` 的 `V3_SEATS_PER_SEED`。
 *
 * 这里用本地常量而不是值导入，是为了让**运行时**不依赖 v3-config 模块（该文件在
 * 并行开发期曾短暂出现重复导出而不可加载）；口径仍以 config 侧为唯一真源，
 * 类型层由 `V3ConfigV1.crn` 的字段语义保证。config 侧改口径时本常量必须同步。
 */
const SEATS_PER_SEED = 2
import type { V3GatePoolInput } from "./v3-gate.js"
import {
  pairedRowsOf,
  runV3Games,
  type V3ContestSlot,
  type V3GamesResult,
  type V3OpponentSpec,
  type V3PairedTerminalRow,
  type V3ScheduleEntry,
} from "./v3-games.js"

/** `evidence` 返回的证据批：训练目录只含 evolution，全部 run 目录按对手 id 索引 */
export interface V3EvidenceBatch {
  trainingDirs: readonly string[]
  /** opponentId → run 目录（evolution ∪ public；诊断/切片用，不等于训练面） */
  runsByOpponent: Readonly<Record<string, string>>
  evolutionOpponentIds: readonly string[]
  publicOpponentIds: readonly string[]
  /** 逐对手后的终局行（已按 seed 成对） */
  pairedRows: readonly V3PairedTerminalRow[]
  /** 本次实际消耗的场数（计费单位） */
  matches: number
}

/**
 * 一次对局预留的**结算句柄**（训练账务的唯一入口）。
 *
 * 为什么不是 `reserve(games): Promise<void>`：那样调用方只能在开跑**前**把整批记成
 * 已打的局（旧实现就是这样 `reserveGames` 后立刻 `settleGames(full)`），批次随后失败时
 * 台账会把"没打的局"报成 actual。这里要求外层返回句柄，由本模块在**知道结果之后**决定：
 *
 * - `settlePlayed(played)`：成功收尾时按**实际完成/开局**的场数核销（差额记为未使用释放）；
 * - `holdFailed(reason)`：失败时**保守 hold**——不结算、不释放，预留保持 open（`committed`
 *   按上界计入）。绝不 release：批量是并发跑的，失败瞬间仍有局在飞，释放会把它们一起退掉。
 *
 * 两者都允许实现方幂等处理（句柄只应被调用一次）。
 */
export interface V3GamesReservation {
  /** 预留的场数（上界） */
  readonly reserved: number
  /** 成功：按实际打过的场数核销（`0 ≤ played ≤ reserved`） */
  settlePlayed(played: number): Promise<void>
  /** 失败：保守 hold（不结算、不释放；预留保持 open 计入上界） */
  holdFailed(reason: string): Promise<void>
}

/**
 * 外层计费钩子：**调用前**预留，返回可结算的句柄。
 *
 * 兼容：返回 `void` 视为"无账本"的旧夹具（离线/无预算路径）——本模块照常跑，只是不结算。
 */
export type V3GamesReserve = (games: number) => Promise<V3GamesReservation | void>

/** 句柄是否可结算（旧夹具返回 void ⇒ 跳过结算，不伪造账目） */
function settleable(reservation: V3GamesReservation | void | undefined): reservation is V3GamesReservation {
  return reservation !== undefined && reservation !== null && typeof (reservation as V3GamesReservation).settlePlayed === "function"
}

/**
 * 成功路径：按实际场数核销。旧夹具（void）跳过。
 *
 * 结算失败必须上抛：账本是唯一额度事实源，写不进去就不该让调用方以为这批已经记好账。
 */
export async function settleReservationOf(
  reservation: V3GamesReservation | void | undefined,
  played: number,
): Promise<void> {
  if (!settleable(reservation)) return
  await reservation.settlePlayed(played)
}

/**
 * 失败路径：保守 hold。**绝不 release**，也绝不把未打的局记成 actual。
 *
 * hold 自身失败不掩盖原始错误（原始错误才是调用方要看到的因），但会留下台账里仍然 open
 * 的预留——那正是"保守 hold 到上界"的可见形态。
 */
export async function holdReservationOf(
  reservation: V3GamesReservation | void | undefined,
  reason: string,
): Promise<void> {
  if (!settleable(reservation)) return
  try {
    await reservation.holdFailed(reason)
  } catch {
    // 保守口径下"没 hold 成"等价于"预留继续 open"，账目不会变成 actual；原始错误优先
  }
}

/** 失败原因的短描述（进 hold 理由；不夹带整段栈） */
export function reasonOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split("\n")[0]!.slice(0, 200)
}

export interface V3GamePortsInput {
  config: V3ConfigV1
  /** 配置里的相对路径（planPath / 候选 portfolio）以此为根 */
  workspaceRoot: string
  seedPools: SeedPoolsV1
  /**
   * **调用前**预留对局数的外层计费钩子（单位 = 场）。两个跑批端口都会先 await 它，
   * 抛错即整批不跑；跑完由本模块按实际场数结算 / 失败时保守 hold。
   */
  reserve: V3GamesReserve
  /** trace 签名模式覆写（缺省取 `config.traceSignatures`，均未设时为 `"full"`） */
  traceSignatures?: "full" | "lean"
}

/** `r0` 冷启动 General-only 对照读数（同一 `E_0` 种子 + 同双座，只在训练对手上测组合相对纯 General 的净贡献） */
export interface V3GeneralControlReport {
  readonly schema: "v3-general-control/1"
  readonly poolId: string
  readonly portfolioId: string
  readonly generalId: string
  readonly clusterBySeed: boolean
  readonly matches: number
  readonly perOpponent: Readonly<Record<string, GatePairedReading>>
  readonly merged: GatePairedReading
}

/** 按指定 raw `seed` 列表切分证据批（不改原始 batch；用于两阶段 E_r 第 1 阶段与 base 齐平对比） */
export function sliceV3EvidenceBatchBySeeds(batch: V3EvidenceBatch, seeds: readonly number[]): V3EvidenceBatch {
  const seedSet = new Set(seeds)
  const pairedRows = batch.pairedRows.filter((row) => seedSet.has(row.seed))
  return {
    trainingDirs: [...batch.trainingDirs],
    runsByOpponent: { ...batch.runsByOpponent },
    evolutionOpponentIds: [...batch.evolutionOpponentIds],
    publicOpponentIds: [...batch.publicOpponentIds],
    pairedRows,
    matches: pairedRows.length * SEATS_PER_SEED,
  }
}

/** 合并两段不相交种子的证据批（Stage 1 + Stage 2 ⇒ 完整 E_r 证据批） */
export function mergeV3EvidenceBatches(first: V3EvidenceBatch, second: V3EvidenceBatch): V3EvidenceBatch {
  const seen = new Set(first.pairedRows.map((row) => `${row.opponentId}|${row.seed}`))
  for (const row of second.pairedRows) {
    const key = `${row.opponentId}|${row.seed}`
    if (seen.has(key)) {
      throw new Error(`mergeV3EvidenceBatches：检测到重复 (opponentId, seed)=${key}`)
    }
    seen.add(key)
  }
  const mergedTrainingDirs = [...first.trainingDirs]
  for (const dir of second.trainingDirs) {
    if (!mergedTrainingDirs.includes(dir)) mergedTrainingDirs.push(dir)
  }
  return {
    trainingDirs: mergedTrainingDirs,
    runsByOpponent: { ...first.runsByOpponent, ...second.runsByOpponent },
    evolutionOpponentIds: [...first.evolutionOpponentIds],
    publicOpponentIds: [...first.publicOpponentIds],
    pairedRows: [...first.pairedRows, ...second.pairedRows],
    matches: first.matches + second.matches,
  }
}

/** 本工厂提供的端口（`author` / `revise` / `usage` 由别的模块提供） */
export type V3GamePorts = Pick<V3CyclePorts<V3EvidenceBatch>, "evidence" | "compare" | "rate"> & {
  loadEvidence(pool: SeedPoolV1, dir: string, slice?: V3EvidenceSlice): Promise<V3EvidenceBatch | null>
  sliceEvidence(batch: V3EvidenceBatch, seeds: readonly number[]): V3EvidenceBatch
  mergeEvidence(first: V3EvidenceBatch, second: V3EvidenceBatch): V3EvidenceBatch
  opponentWinRates(batch: V3EvidenceBatch): Readonly<Record<string, number>>
  generalControl(
    artifact: V3Artifact,
    comboEvidence: V3EvidenceBatch,
    pool: SeedPoolV1,
    dir: string,
    opts?: { clusterBySeed?: boolean },
  ): Promise<V3GeneralControlReport>
}

/** 池角色 → 端口：H 没有端口 */
function assertRunnablePool(pool: SeedPoolV1, port: "evidence" | "rate"): void {
  if (pool.role === "heldout") {
    throw new Error(`H 池（${pool.id}）没有 ${port} 端口——留出池只服务一次性最终分析，不得进入演化或评级通道`)
  }
  if (port === "evidence" && pool.role !== "evidence") {
    throw new Error(`evidence() 只接受证据池（E_r），收到 ${pool.id}（${pool.role}）`)
  }
  if (port === "rate" && pool.role !== "rating") {
    throw new Error(`rate() 只接受评级池（V_r），收到 ${pool.id}（${pool.role}）`)
  }
}

function flattenOpponents(config: V3ConfigV1): {
  evolution: V3OpponentV1[]
  publicRefs: V3OpponentV1[]
} {
  const evolution: V3OpponentV1[] = []
  for (const group of config.evolutionOpponents) evolution.push(...group.opponents)
  return { evolution, publicRefs: [...config.publicOpponents] }
}

function specOf(opponent: V3OpponentV1, workspaceRoot: string): V3OpponentSpec {
  return {
    id: opponent.id,
    deckCode: opponent.deckCode,
    planPath: resolve(workspaceRoot, opponent.planPath),
    planId: opponent.planId,
    ...(opponent.planSha256 !== undefined ? { planSha256: opponent.planSha256 } : {}),
  }
}

/**
 * 把 `V3PairedTerminalRow` 摊成 gate 的配对不对：一行 = 同 seed 两座 ⇒ 两条
 * `(seed, planSide)` 记录。摊平而不是让 gate 反解，是因为 `(seed, planSide)` 是
 * `V3GatePoolInput.pairs` 的唯一键契约。
 */
function pairsOfRows(rows: readonly V3PairedTerminalRow[], arm: "base" | "revised"): Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null; rounds: number }> {
  const out: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null; rounds: number }> = []
  for (const row of rows) {
    for (const seat of [row.side0, row.side1]) {
      out.push({ seed: row.seed, planSide: seat.planSide, winner: seat.winner, rounds: seat.rounds })
    }
  }
  void arm
  return out
}

function keyOf(entry: { seed: number; planSide: 0 | 1 }): string {
  return `${entry.seed}|${entry.planSide}`
}

export function createV3GamePorts(input: V3GamePortsInput): V3GamePorts {
  const { config, workspaceRoot, seedPools, reserve } = input
  const traceSignatures = input.traceSignatures ?? config.traceSignatures
  const perOpponentSeeds = config.crn.gamesPerOpponentPerRound / SEATS_PER_SEED
  if (!Number.isSafeInteger(perOpponentSeeds) || perOpponentSeeds < 1) {
    throw new Error(
      `crn.gamesPerOpponentPerRound 必须是 ≥2 的偶数（每对手实际局数；除以 ${SEATS_PER_SEED} 得到每对手 raw seed 数），`
      + `实为 ${config.crn.gamesPerOpponentPerRound}`,
    )
  }
  const { evolution, publicRefs } = flattenOpponents(config)
  const evolutionIds = evolution.map((opponent) => opponent.id)
  const publicIds = publicRefs.map((opponent) => opponent.id)

  /**
   * 跑一个池：对全部对手各建一格，格子 id = 对手 id（唯一），池根 = 该端口目录下的
   * `runs`（每次调用一个独立目录，E/V 天然分开）。
   */
  async function playPool(
    artifact: { portfolio: string },
    pool: SeedPoolV1,
    dir: string,
    port: "evidence" | "rate",
    slice?: V3EvidenceSlice,
    rosterFilter: "all" | "evolution" = "all",
  ): Promise<V3GamesResult> {
    assertRunnablePool(pool, port)
    const start = slice?.startSeedIndex ?? 0
    const count = slice?.seedCount ?? perOpponentSeeds
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 1) {
      throw new Error(`evidence slice 非法：start=${start}, count=${count}`)
    }
    const seeds = pool.rawSeeds.slice(start, start + count)
    if (seeds.length < count) {
      throw new Error(
        `池 ${pool.id}（${pool.role}）从位置 ${start} 起只有 ${seeds.length} 个 raw seed，`
        + `不足每对手所需的 ${count} 个`,
      )
    }
    const schedule: V3ScheduleEntry[] = [
      ...evolution.map((opponent) => ({
        groupId: opponent.id,
        roster: "evolution" as const,
        opponentId: opponent.id,
        poolId: pool.id,
        rawSeeds: seeds,
      })),
      ...(rosterFilter === "all"
        ? publicRefs.map((opponent) => ({
            groupId: opponent.id,
            roster: "public" as const,
            opponentId: opponent.id,
            poolId: pool.id,
            rawSeeds: seeds,
          }))
        : []),
    ]
    const matches = schedule.length * seeds.length * SEATS_PER_SEED
    // 外层计费：先预留（reserve 抛错则一场都不跑），**跑完再按实际场数结算**
    const reservation = await reserve(matches)
    try {
      const result = await runV3Games(
        {
          candidate: { id: "candidate", portfolioPath: resolve(workspaceRoot, artifact.portfolio) },
          evolutionOpponents: evolution.map((opponent) => specOf(opponent, workspaceRoot)),
          publicOpponents: rosterFilter === "all" ? publicRefs.map((opponent) => specOf(opponent, workspaceRoot)) : [],
          schedule,
          seedPools,
          poolRoots: { [pool.id]: join(dir, "runs") },
          gameVersion: config.gameVersion as Version,
          deckCode: config.deckCode,
          turnSolver: turnSolverOfRunConfig(v3ConfigRunIdentityOf(config)),
          ...(traceSignatures !== undefined ? { traceSignatures } : {}),
        },
        { reservationMatches: matches },
      )
      await settleReservationOf(reservation, result.billedMatches)
      return result
    } catch (error) {
      // 失败：保守 hold 到预留上界（并发失败时仍有局在飞，绝不释放）
      await holdReservationOf(reservation, reasonOf(error))
      throw error
    }
  }

  function batchOf(result: V3GamesResult, rosterFilter: "all" | "evolution" = "all"): V3EvidenceBatch {
    const runsByOpponent: Record<string, string> = {}
    for (const contest of result.contests) runsByOpponent[contest.slot.opponentId] = contest.runDir
    const trainingDirs = evolutionIds.filter((id) => runsByOpponent[id] !== undefined).map((id) => runsByOpponent[id]!)
    return {
      trainingDirs,
      runsByOpponent,
      evolutionOpponentIds: [...evolutionIds],
      publicOpponentIds: rosterFilter === "evolution" ? [] : [...publicIds],
      pairedRows: [...result.pairedRows],
      matches: result.billedMatches,
    }
  }

  const compareBatches: V3GamePorts["compare"] = (base, child) => {
      const rowsByOpponent = (batch: V3EvidenceBatch) => {
        const map = new Map<string, V3PairedTerminalRow[]>()
        for (const row of batch.pairedRows) {
          const bucket = map.get(row.opponentId) ?? []
          bucket.push(row)
          map.set(row.opponentId, bucket)
        }
        return map
      }
      const baseByOpponent = rowsByOpponent(base)
      const childByOpponent = rowsByOpponent(child)
      const kinds = new Map<string, "evolution" | "public-ref">()
      for (const id of base.evolutionOpponentIds) kinds.set(id, "evolution")
      for (const id of base.publicOpponentIds) kinds.set(id, "public-ref")

      const pools: V3GatePoolInput[] = []
      for (const [opponentId, kind] of kinds) {
        const baseRows = baseByOpponent.get(opponentId)
        const childRows = childByOpponent.get(opponentId)
        if (baseRows === undefined || childRows === undefined) {
          throw new Error(`compare：对手 ${opponentId} 只在单侧有对局（base=${baseRows !== undefined}，child=${childRows !== undefined}）`)
        }
        const basePairs = new Map(pairsOfRows(baseRows, "base").map((entry) => [keyOf(entry), entry]))
        const childPairs = new Map(pairsOfRows(childRows, "revised").map((entry) => [keyOf(entry), entry]))
        const missingInChild = [...basePairs.keys()].filter((key) => !childPairs.has(key))
        const missingInBase = [...childPairs.keys()].filter((key) => !basePairs.has(key))
        if (missingInChild.length > 0 || missingInBase.length > 0) {
          throw new Error(
            `compare：对手 ${opponentId} 两臂 CRN 键集不一致（child 缺 [${missingInChild.join(", ")}]；base 缺 [${missingInBase.join(", ")}]）`,
          )
        }
        const pairs: GateSeedPair[] = [...basePairs.keys()].sort().map((key) => {
          const basePair = basePairs.get(key)!
          const childPair = childPairs.get(key)!
          return {
            seed: basePair.seed,
            planSide: basePair.planSide,
            baseWinner: basePair.winner,
            revisedWinner: childPair.winner,
            baseRounds: basePair.rounds,
            revisedRounds: childPair.rounds,
          }
        })
        pools.push({ label: opponentId, kind, pairs })
      }
      return pools
    }

  return {
    async evidence(artifact, pool, dir, slice) {
      return batchOf(await playPool(artifact, pool, dir, "evidence", slice))
    },

    async loadEvidence(pool, dir, slice) {
      assertRunnablePool(pool, "evidence")
      const start = slice?.startSeedIndex ?? 0
      const count = slice?.seedCount ?? perOpponentSeeds
      const seeds = pool.rawSeeds.slice(start, start + count)
      const entries: Array<{ opponent: V3OpponentV1; roster: "evolution" | "public" }> = [
        ...evolution.map((opponent) => ({ opponent, roster: "evolution" as const })),
        ...publicRefs.map((opponent) => ({ opponent, roster: "public" as const })),
      ]
      try {
        const pairedRows: V3PairedTerminalRow[] = []
        const runsByOpponent: Record<string, string> = {}
        for (const { opponent, roster } of entries) {
          const runDir = join(dir, "runs", opponent.id)
          const summaryPath = join(runDir, "summary.json")
          await access(summaryPath)
          const summary = JSON.parse(await readFile(summaryPath, "utf8")) as PlanBatchSummary
          if (!summary.seedPool || summary.seedPool.poolId !== pool.id) return null
          const slot: V3ContestSlot = {
            contestId: opponent.id,
            groupId: opponent.id,
            roster,
            opponentId: opponent.id,
            poolId: pool.id,
            pool: pool.role,
            outDir: runDir,
            seeds,
            games: seeds.length * SEATS_PER_SEED,
            seedPoolTag: summary.seedPool,
            opponentDeckCode: opponent.deckCode,
            candidateId: "candidate",
          }
          pairedRows.push(...pairedRowsOf(summary, slot))
          runsByOpponent[opponent.id] = runDir
        }
        return {
          trainingDirs: evolutionIds.map((id) => runsByOpponent[id]!),
          runsByOpponent,
          evolutionOpponentIds: [...evolutionIds],
          publicOpponentIds: [...publicIds],
          pairedRows,
          matches: pairedRows.length * SEATS_PER_SEED,
        }
      } catch {
        return null
      }
    },

    compare: compareBatches,

    sliceEvidence: sliceV3EvidenceBatchBySeeds,

    mergeEvidence: mergeV3EvidenceBatches,

    opponentWinRates(batch) {
      const accum = new Map<string, { score: number; games: number }>()
      for (const id of batch.evolutionOpponentIds) {
        accum.set(id, { score: 0, games: 0 })
      }
      for (const row of batch.pairedRows) {
        if (row.roster !== "evolution") continue
        const cur = accum.get(row.opponentId) ?? { score: 0, games: 0 }
        cur.score += row.candidateWins + 0.5 * row.draws
        cur.games += row.candidateWins + row.candidateLosses + row.draws
        accum.set(row.opponentId, cur)
      }
      const out: Record<string, number> = {}
      for (const [id, entry] of accum.entries()) {
        out[id] = entry.games === 0 ? 0 : entry.score / entry.games
      }
      return out
    },

    async generalControl(artifact, comboEvidence, pool, dir, opts) {
      const manifestAbs = resolve(workspaceRoot, artifact.portfolio)
      const loaded = await loadPortfolioWithValidation(manifestAbs)
      const resolved = loaded.portfolio
      const absDir = resolve(dir)
      await mkdir(absDir, { recursive: true })
      const generalAbs = resolve(dirname(manifestAbs), resolved.manifest.generalPlan)
      const relGeneralPath = relative(absDir, generalAbs).split(sep).join("/")
      const generalOnlyManifestPath = join(absDir, "general-only-portfolio.json")
      await writeFile(
        generalOnlyManifestPath,
        `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: relGeneralPath, singles: [] }, null, 2)}\n`,
        "utf-8",
      )
      const generalBatch = batchOf(
        await playPool({ portfolio: generalOnlyManifestPath }, pool, dir, "evidence", undefined, "evolution"),
        "evolution",
      )
      const pools = compareBatches(generalBatch, comboEvidence)
      const clusterBySeed = opts?.clusterBySeed === true
      const readOpts = clusterBySeed ? { clusterBySeed: true } : {}
      const perOpponent: Record<string, GatePairedReading> = {}
      const allReadings: GateSeedPairReading[] = []
      for (const entry of pools) {
        const readings = entry.pairs.map((pair) =>
          seedPairOf(
            { seed: pair.seed, planSide: pair.planSide, winner: pair.baseWinner, rounds: pair.baseRounds },
            { seed: pair.seed, planSide: pair.planSide, winner: pair.revisedWinner, rounds: pair.revisedRounds },
          ),
        )
        perOpponent[entry.label] = pairedReadingOf(readings, readOpts)
        allReadings.push(...readings)
      }
      return {
        schema: "v3-general-control/1",
        poolId: pool.id,
        portfolioId: resolved.portfolioId,
        generalId: resolved.generalId,
        clusterBySeed,
        matches: generalBatch.matches,
        perOpponent,
        merged: pairedReadingOf(allReadings, readOpts),
      }
    },

    /**
     * 评级：只返回 void——V_r 的读数**不回灌**给演化（也不进 trainingDirs）。
     * 终局账落在该端口自己的目录（`rating-ledger.json`），不污染证据批。
     */
    async rate(artifact, pool, dir) {
      const result = await playPool(artifact, pool, dir, "rate")
      await mkdir(dir, { recursive: true })
      const ledger = {
        schema: "v3-rating-ledger/1",
        poolId: pool.id,
        pool: pool.role,
        artifact: { ...artifact },
        matches: result.billedMatches,
        rows: result.pairedRows.map((row) => ({
          opponentId: row.opponentId,
          seed: row.seed,
          candidateWins: row.candidateWins,
          candidateLosses: row.candidateLosses,
          draws: row.draws,
        })),
      }
      await writeFile(join(dir, "rating-ledger.json"), `${JSON.stringify(ledger, null, 2)}\n`, "utf-8")
    },
  }
}
