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
 * frozen-rerun-rows —— **上游生产者**：把 plan:batch 的批次产物（summary.json）转成
 * `frozen-plan-rerun/1` 的 `FrozenRerunRow` 行（纯函数、零 IO）。
 *
 * 存在理由（backlog A4）：`frozen-plan-rerun` 的计算器、校验与两池独立 cluster bootstrap
 * 早已齐备，但没有任何东西把「跑完的对局」变成它的输入行，导致
 * `seed-pools rerun --input` 只能人工手写 JSON。本模块补上这一段，并且把**身份与矩阵**
 * 的硬约束前置到行生成阶段（错配不会拖到 `validateFrozenPlanRerun` 才发现）：
 *
 * - 每行 plan 身份（planId / planSha256 / planRound）来自**实际喂给 plan:batch 的计划文件**，
 *   并与该批 summary 声明的 `planId` 逐批核对（防跨代计划混入）；
 * - 池归属只由 seed 的显式归属决定（E 池 / V 池清单来自 `seed-pools/1`），
 *   一个 seed 必须属于且只属于一个池；两池重叠或某 seed 不在任何池都 fail-fast；
 * - 矩阵格 = (matchup, planSide, seat, opponentModel, opponentRound, opponentPlanId, gameVersion)，
 *   同一池同 seed 同格出现多行即重复；
 * - 平局（winner=null）按 0.5 记，与 `plan:gate`/`plan:rule-ablation` 的 0/0.5/1 口径一致。
 *
 * 本模块不跑引擎、不读盘、不写盘：CLI 在 `scripts/ops/frozen-rerun-rows.ts`。
 */

import type { FrozenRerunCell, FrozenPlanIdentity, FrozenRerunRow } from "./frozen-plan-rerun.js"

/** 一批对局的冻结计划身份（来自实际使用的计划文件与代次） */
export interface FrozenRerunBatchPlanIdentity {
  planId: string
  planSha256: string
  model: string
  round: number
}

/** 一批对局的对手计划身份（同一矩阵两池必须一致） */
export interface FrozenRerunBatchOpponentIdentity {
  model: string
  round: number
  planId: string
}

/** 一个批次产物来源（plan:batch 的一个 runDir 的 summary + 身份） */
export interface FrozenRerunBatchSource {
  /** 人可读标签（只进错误/警告文案，不参与行身份） */
  label: string
  /** plan:batch 的 summary.json 内容（主计划侧视角） */
  summary: unknown
  /** 冻结计划身份 */
  plan: FrozenRerunBatchPlanIdentity
  /** 对手计划身份 */
  opponent: FrozenRerunBatchOpponentIdentity
  /** 矩阵 matchup 标签（如 `d0-vs-d0`），两池必须一致 */
  matchup: string
}

/** 两池的显式 seed 归属（来自 seed-pools/1 的 rawSeeds） */
export interface FrozenRerunPoolSlices {
  evidencePoolId: string
  ratingPoolId: string
  evidenceSeeds: readonly number[]
  ratingSeeds: readonly number[]
}

/** 行生成结果 */
export interface FrozenRerunRowsBuild {
  rows: FrozenRerunRow[]
  errors: string[]
  warnings: string[]
  stats: {
    batches: number
    evidenceGames: number
    ratingGames: number
    evidenceSeeds: number
    ratingSeeds: number
    cells: number
    gamesPerCell: Record<string, number>
  }
}

/** 矩阵格 → 稳定键（与 frozen-plan-rerun 的 cellKeyOf 同构：只用于查重/统计） */
export function frozenRerunCellKeyOf(cell: FrozenRerunCell): string {
  return [
    cell.matchup,
    cell.planSide,
    String(cell.seat),
    cell.opponentModel,
    String(cell.opponentRound),
    cell.opponentPlanId,
    cell.gameVersion,
  ].join("\u0000")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isSafeSeed(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
}

/** 单批 summary 的最小结构（plan:batch 的 summary.json 是它的超集） */
interface ParsedSummary {
  planId: string | null
  gameVersion: string
  perGame: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null }>
}

function parseSummaryOf(
  raw: unknown,
  where: string,
  errors: string[],
): ParsedSummary | null {
  if (!isRecord(raw)) {
    errors.push(`${where}.summary: 必须是对象（plan:batch 的 summary.json）`)
    return null
  }
  const planId = typeof raw.planId === "string" ? raw.planId : null
  const gameVersion = typeof raw.gameVersion === "string" ? raw.gameVersion : ""
  if (gameVersion.length === 0) errors.push(`${where}.summary.gameVersion: 必须是非空字符串`)
  if (!Array.isArray(raw.perGame)) {
    errors.push(`${where}.summary.perGame: 必须是数组`)
    return null
  }
  const perGame: ParsedSummary["perGame"] = []
  for (const [index, entry] of (raw.perGame as unknown[]).entries()) {
    if (!isRecord(entry)) {
      errors.push(`${where}.summary.perGame[${index}]: 必须是对象`)
      continue
    }
    if (!isSafeSeed(entry.seed)) {
      errors.push(`${where}.summary.perGame[${index}].seed: 必须是安全整数`)
      continue
    }
    if (entry.planSide !== 0 && entry.planSide !== 1) {
      errors.push(`${where}.summary.perGame[${index}].planSide: 只接受 0|1`)
      continue
    }
    const winner = entry.winner
    if (!(winner === null || winner === 0 || winner === 1)) {
      errors.push(`${where}.summary.perGame[${index}].winner: 只接受 0|1|null`)
      continue
    }
    perGame.push({ seed: entry.seed, planSide: entry.planSide, winner })
  }
  return { planId, gameVersion, perGame }
}

/** 平局半分记分（与 plan:gate / plan:rule-ablation 同口径） */
export function frozenRerunOutcomeOf(winner: 0 | 1 | null, planSide: 0 | 1): 0 | 0.5 | 1 {
  if (winner === null) return 0.5
  return winner === planSide ? 1 : 0
}

/**
 * 把若干批次产物转成两池的冻结重跑行。
 *
 * 失败条件（一次列全，不产生半成品行集）：
 * - 批 summary 结构非法 / gameVersion 缺失；
 * - 批 summary 声明的 planId 与该批冻结计划身份不一致（跨代计划混入）；
 * - 对手身份不完整（model 为空或 planId 为空）；
 * - 某个 seed 同时出现在两池，或不在任何池；
 * - 同池同 seed 同矩阵格出现多行。
 */
export function buildFrozenRerunRows(
  batches: readonly FrozenRerunBatchSource[],
  pools: FrozenRerunPoolSlices,
): FrozenRerunRowsBuild {
  const errors: string[] = []
  const warnings: string[] = []
  const rows: FrozenRerunRow[] = []

  if (batches.length === 0) errors.push("batches: 至少要给一个批次产物")
  if (pools.evidencePoolId === pools.ratingPoolId) {
    errors.push("evidencePoolId 与 ratingPoolId 不能相同（两池必须是独立的种子集合）")
  }
  const evidenceSeeds = new Set(pools.evidenceSeeds)
  const ratingSeeds = new Set(pools.ratingSeeds)
  const both = [...evidenceSeeds].filter((seed) => ratingSeeds.has(seed))
  if (both.length > 0) {
    errors.push(`两池 seed 清单重叠（${both.length} 个，如 ${both.slice(0, 5).join(",")}）：两池必须不相交`)
  }
  if (evidenceSeeds.size === 0) errors.push(`证据池 ${pools.evidencePoolId} 的 seed 清单为空`)
  if (ratingSeeds.size === 0) errors.push(`评级池 ${pools.ratingPoolId} 的 seed 清单为空`)

  const seen = new Set<string>()
  const cellCounts = new Map<string, { pool: "evidence" | "rating"; count: number }>()
  let evidenceGames = 0
  let ratingGames = 0
  const observedEvidenceSeeds = new Set<number>()
  const observedRatingSeeds = new Set<number>()

  for (const [batchIndex, batch] of batches.entries()) {
    const where = `batches[${batchIndex}]（${batch.label}）`
    const plan = batch.plan
    if (typeof plan?.planId !== "string" || plan.planId.length === 0) {
      errors.push(`${where}.plan.planId: 必须是非空字符串`)
      continue
    }
    if (typeof plan.planSha256 !== "string" || plan.planSha256.length === 0) {
      errors.push(`${where}.plan.planSha256: 必须是非空字符串`)
      continue
    }
    if (!Number.isInteger(plan.round) || plan.round < 0) {
      errors.push(`${where}.plan.round: 必须是 ≥0 的整数`)
      continue
    }
    const opponent = batch.opponent
    if (typeof opponent?.model !== "string" || opponent.model.length === 0) {
      errors.push(`${where}.opponent.model: 必须是非空字符串`)
      continue
    }
    if (typeof opponent.planId !== "string" || opponent.planId.length === 0) {
      errors.push(`${where}.opponent.planId: 必须是非空字符串`)
      continue
    }
    if (!Number.isInteger(opponent.round) || opponent.round < 0) {
      errors.push(`${where}.opponent.round: 必须是 ≥0 的整数`)
      continue
    }
    if (typeof batch.matchup !== "string" || batch.matchup.length === 0) {
      errors.push(`${where}.matchup: 必须是非空字符串`)
      continue
    }
    const summary = parseSummaryOf(batch.summary, where, errors)
    if (summary === null) continue
    if (summary.planId !== null && summary.planId !== plan.planId) {
      errors.push(
        `${where}: summary 声明的 planId=${summary.planId} 与冻结计划 ${plan.planId} 不一致（跨代计划混入）`,
      )
      continue
    }
    if (summary.gameVersion.length === 0) continue

    for (const [gameIndex, game] of summary.perGame.entries()) {
      const at = `${where}.perGame[${gameIndex}]`
      const inEvidence = evidenceSeeds.has(game.seed)
      const inRating = ratingSeeds.has(game.seed)
      if (inEvidence && inRating) {
        errors.push(`${at}.seed=${game.seed} 同时属于证据池与评级池`)
        continue
      }
      if (!inEvidence && !inRating) {
        errors.push(
          `${at}.seed=${game.seed} 不在任何池清单中（证据池 ${pools.evidencePoolId} / 评级池 ${pools.ratingPoolId}）`,
        )
        continue
      }
      const pool: "evidence" | "rating" = inEvidence ? "evidence" : "rating"
      const cell: FrozenRerunCell = {
        matchup: batch.matchup,
        planSide: game.planSide === 0 ? "side0" : "side1",
        seat: game.planSide,
        opponentModel: opponent.model,
        opponentRound: opponent.round,
        opponentPlanId: opponent.planId,
        gameVersion: summary.gameVersion,
      }
      const cellKey = frozenRerunCellKeyOf(cell)
      const rowKey = `${pool}\u0000${game.seed}\u0000${cellKey}`
      if (seen.has(rowKey)) {
        errors.push(`${at}: 重复行（池 ${pool} / seed ${game.seed} / 格 ${batch.matchup}-${cell.planSide}）`)
        continue
      }
      seen.add(rowKey)
      rows.push({
        pool,
        seed: game.seed,
        planId: plan.planId,
        planSha256: plan.planSha256,
        planRound: plan.round,
        cell,
        outcome: frozenRerunOutcomeOf(game.winner, game.planSide),
      })
      const bucket = cellCounts.get(cellKey)
      if (bucket === undefined) cellCounts.set(cellKey, { pool, count: 1 })
      else bucket.count += 1
      if (pool === "evidence") {
        evidenceGames += 1
        observedEvidenceSeeds.add(game.seed)
      } else {
        ratingGames += 1
        observedRatingSeeds.add(game.seed)
      }
    }
  }

  // 池覆盖提示：声明了但一局没跑到的 seed 只是警告（不补 0、不推断）
  const missingEvidence = [...evidenceSeeds].filter((seed) => !observedEvidenceSeeds.has(seed))
  const missingRating = [...ratingSeeds].filter((seed) => !observedRatingSeeds.has(seed))
  if (missingEvidence.length > 0) {
    warnings.push(
      `证据池有 ${missingEvidence.length} 个声明 seed 没跑到（如 ${missingEvidence.slice(0, 5).join(",")}）；不补 0`,
    )
  }
  if (missingRating.length > 0) {
    warnings.push(
      `评级池有 ${missingRating.length} 个声明 seed 没跑到（如 ${missingRating.slice(0, 5).join(",")}）；不补 0`,
    )
  }
  if (observedEvidenceSeeds.size < 2) warnings.push("证据池 seed 簇 <2：cluster bootstrap 区间会退化")
  if (observedRatingSeeds.size < 2) warnings.push("评级池 seed 簇 <2：cluster bootstrap 区间会退化")

  const gamesPerCell: Record<string, number> = {}
  for (const [key, bucket] of cellCounts) {
    const cell = rows.find((row) => row.pool === bucket.pool && frozenRerunCellKeyOf(row.cell) === key)?.cell
    const label = cell === undefined ? key : `${cell.matchup}/${cell.planSide}/seat${cell.seat}/${cell.opponentModel}@r${cell.opponentRound}/${cell.gameVersion}`
    gamesPerCell[label] = (gamesPerCell[label] ?? 0) + bucket.count
  }

  if (rows.length === 0 && errors.length === 0) errors.push("没有产生任何对局行")

  return {
    rows,
    errors,
    warnings,
    stats: {
      batches: batches.length,
      evidenceGames,
      ratingGames,
      evidenceSeeds: observedEvidenceSeeds.size,
      ratingSeeds: observedRatingSeeds.size,
      cells: cellCounts.size,
      gamesPerCell,
    },
  }
}

/** 把行集装成 `frozen-plan-rerun/1` 输入（不校验；调用方应接着跑 validateFrozenPlanRerun） */
export function frozenRerunInputOf(
  build: Pick<FrozenRerunRowsBuild, "rows">,
  input: {
    frozenPlan: FrozenPlanIdentity
    evidencePoolId: string
    ratingPoolId: string
    bootstrap?: { replicates?: number; seed?: number; confidence?: number }
  },
): {
  schema: "frozen-plan-rerun/1"
  frozenPlan: FrozenPlanIdentity
  evidencePoolId: string
  ratingPoolId: string
  rows: FrozenRerunRow[]
  bootstrap?: { replicates: number; seed: number; confidence: number }
} {
  return {
    schema: "frozen-plan-rerun/1",
    frozenPlan: input.frozenPlan,
    evidencePoolId: input.evidencePoolId,
    ratingPoolId: input.ratingPoolId,
    rows: build.rows,
    ...(input.bootstrap === undefined
      ? {}
      : {
          bootstrap: {
            ...(input.bootstrap.replicates === undefined ? {} : { replicates: input.bootstrap.replicates }),
            ...(input.bootstrap.seed === undefined ? {} : { seed: input.bootstrap.seed }),
            ...(input.bootstrap.confidence === undefined ? {} : { confidence: input.bootstrap.confidence }),
          } as { replicates: number; seed: number; confidence: number },
        }),
  }
}
