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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * v3-population-selection — V3-Me 小种群**父代池选择**（纯函数、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * §「小种群参数与双层作用域」第 4 条（`K=3` 父代池 = Top-2 终局得分 + 1 个异构保护槽）。
 *
 * 本模块只做**排名与选池**，不跑对局、不写文件、不调模型。**评分只有一份实现**：两个入口
 * 的差异只在"读数怎么喂进来"——
 * - `rankV3Candidates` / `selectV3Population`：吃 `v3-games.ts` 的成对终局
 *   （`V3PairedTerminalRow[]`，已含 slot/pool 元数据）；
 * - `rankV3Population` / `selectV3PopulationParents`：吃调度器
 *   （`v3-population-cycle.ts`）的**扁平逐座终局**（`V3PopGame[]`），内部先按
 *   `(对手, seed)` 配对再走同一条核心。
 * 两个入口的排序、校验、阈值完全一致，不存在"调度器口径更松"。
 *
 * 判据纪律（每条都 fail closed）：
 * 1. **Top-2 只看真实终局**：得分 = 两座胜负（胜 1 / 平 0.5 / 负 0）÷ 总场数。自主中间指标、
 *    边界快照、trace **一律不进 Top-2 判据**（只能用于第 3 槽排序）。
 * 2. **可比性按「对手」判，不按整份赛程判**：每个 `(对手, seed)` 两座齐（`planSide` 0/1）、
 *    不得重复；**同一对手**在各候选之间的 seed 列表必须逐项相同（父与子在该对手上打同一批
 *    种子）。**跨对手不要求相等**——例如 16 场分给 3 个对手就是 3/3/2 对，各对手的 seed 数
 *    本来就不一样；把"各对手 seed 集必须一致"当判据会误杀这种合法赛程。
 * 3. **父与子必须同 schedule**：所有候选的演进池签名（对手集 × seed 集）逐项相同。
 * 4. **Q 与 C 不混**：一次排名只允许同一 phase 的读数；且训练 roster **总场**必须落在该阶段
 *    区间——**Q = 16 场、C = 32–48 场**（每候选、训练 roster 合计，**公共参照另计**）。
 * 5. **禁 H**：任何 heldout 池读数一律拒绝（H 只在最终分析用一次）。
 * 6. **新子代不得绕过公共参照**：给了冠军 `h*` 时，非冠军候选必须带公共参照读数，且
 *    **每参照 ≥4 个 `(seed,seat)` 行**（= 本模块 ≥2 个 seed）、**参照数 ≥2**——两条下限与
 *    `v3-gate.ts` **同源导入**，不可放宽。
 * 7. **第 3 槽 = 异构保护槽**：在 Top-2 之外挑**首发/意图拓扑与 Top-2 都不同**的候选，这组里
 *    按**早期指标**优先、再按终局得分排序；没有真异构时退化为"与之一不同"/"最高分"并留痕。
 */

import { createHash } from "node:crypto"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { V3PairedTerminalRow } from "./v3-games.js"
// 公参硬下限与闸**同源**（不在本模块另写一套阈值，避免两处漂移）
import { MIN_PUBLIC_REFS_FLOOR, V3_GATE_DEFAULTS } from "./v3-gate.js"

/** 选择结果的 schema（改动即口径断点） */
export const V3_SELECTION_SCHEMA = "plan-evolution-v3-selection/1" as const

/** 阶段：快筛（Q）/ 确认（C）。**同一次排名只允许一个阶段** */
export const V3_SELECTION_PHASES = ["quick", "confirm"] as const
export type V3SelectionPhase = (typeof V3_SELECTION_PHASES)[number]

/** 父代池最小规模：`K ≥ 3` 才装得下"Top-2 + 1 个异构保护槽" */
export const V3_MIN_POPULATION_K = 3

/** 得分口径（与 `plan-gate.ts` 的 0.5 记分制同源：胜 1 / 平 0.5 / 负 0） */
export const V3_SCORE_WIN = 1
export const V3_SCORE_DRAW = 0.5

/** 快筛（Q）的**每候选训练 roster 总实际场** */
export const V3_QUICK_TOTAL_GAMES = 16
/** 确认（C）的每候选训练 roster 总实际场下限 */
export const V3_CONFIRM_TOTAL_GAMES_MIN = 32
/** 确认（C）的每候选训练 roster 总实际场上限 */
export const V3_CONFIRM_TOTAL_GAMES_MAX = 48

/**
 * 公共参照的**不可放宽**硬下限（与 `v3-gate.ts` 同源）：每参照 ≥
 * `V3_GATE_DEFAULTS.minPublicRefPairs` 个 `(seed, seat)` 行、参照数 ≥
 * `MIN_PUBLIC_REFS_FLOOR`。本模块一行成对读数 = 同一 seed 的两座 = gate 的 2 行，故每参照
 * 至少 `ceil(minPublicRefPairs / 2)` 个 seed。
 */
export const V3_MIN_PUBLIC_REF_GATE_ROWS = V3_GATE_DEFAULTS.minPublicRefPairs
export const V3_MIN_PUBLIC_REF_SEEDS = Math.ceil(V3_MIN_PUBLIC_REF_GATE_ROWS / 2)
export const V3_MIN_PUBLIC_REFS = MIN_PUBLIC_REFS_FLOOR

/** 阶段 → 训练 roster 总场区间（含端点；公参不计入） */
export function quickConfirmGamesRangeOf(phase: V3SelectionPhase): { min: number; max: number } {
  return phase === "quick"
    ? { min: V3_QUICK_TOTAL_GAMES, max: V3_QUICK_TOTAL_GAMES }
    : { min: V3_CONFIRM_TOTAL_GAMES_MIN, max: V3_CONFIRM_TOTAL_GAMES_MAX }
}

// ── 机制结构摘要 ──────────────────────────────────────────────────────

/**
 * 机制结构摘要（第 3 槽的"拓扑不同"判据；也是报告与 TH 的共同语言）。
 *
 * **判据是结构拓扑，不是名字**：`topologyHash` 只吃「首发顺序 + 每个 intent 的
 * 入口 / 出边 / 规则动作 + 顶层规则动作」，**不含** intent id、`reason`、阈值数值。
 * 于是：重命名意图（同构）不改变 hash；真的改了开局、意图网或动作集才改变 hash。
 */
export interface V3MechanismSummary {
  planVersion: string
  /** 首发轴：`opening.chooseActive` 的 characterDefId 顺序（有语义，保序） */
  openerDefIds: readonly number[]
  /** 意图 id 的排序集合（**只作人读**；不进指纹——重命名同构不算新机制） */
  intentIds: readonly string[]
  /** 顶层规则条数（只作摘要读数，不参与判据） */
  ruleCount: number
  /** 意图条数 / 出边条数 / 规则动作键条数（摘要读数） */
  intentCount: number
  edgeCount: number
  actionCount: number
  /** 结构拓扑指纹（sha256 前 12 hex）：首发顺序 × 入口 × 出边 × 动作集 */
  topologyHash: string
  /** 人读一行（进报告与 TH 的公共说明；**不含 id**，避免重命名污染指纹） */
  summaryLine: string
}

function sortedUnique<T extends string | number>(values: readonly T[]): T[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function sha12(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12)
}

/** 动作身份键：case + 技能/卡牌指认 + 目标；**排除** reason / 软偏好 / 阈值 */
function actionSignatureOf(spec: unknown): string {
  if (spec === null || typeof spec !== "object") return "none"
  const raw = spec as Record<string, unknown>
  const caseName = typeof raw.action_case === "string" ? raw.action_case : "?"
  const parts: string[] = [caseName]
  if (typeof raw.skill_type === "string") parts.push(`type=${raw.skill_type}`)
  if (typeof raw.skill_def_id === "number") parts.push(`skill=${raw.skill_def_id}`)
  if (typeof raw.card_def_id === "number") parts.push(`card=${raw.card_def_id}`)
  if (typeof raw.card_tag === "string") parts.push(`tag=${raw.card_tag}`)
  if (typeof raw.target === "number" || typeof raw.target === "string") parts.push(`target=${String(raw.target)}`)
  return parts.join("|")
}

/**
 * 条件骨架：只留「字段 + 算子 + 逻辑结构」，**丢数值**。
 * 这样「同一字段只调阈值」不会改变拓扑（阈值精修属于快环），
 * 但「有没有这道门」「门的字段/算子变了」会改变拓扑。
 */
function conditionSkeletonOf(when: unknown): string {
  if (!Array.isArray(when) || when.length === 0) return ""
  const atoms = when.map((item) => {
    if (item === null || typeof item !== "object") return "?"
    const raw = item as Record<string, unknown>
    if (Array.isArray(raw.anyOf)) {
      return `any(${(raw.anyOf as unknown[]).map((member) => conditionSkeletonOf([member])).join("&")})`
    }
    const field = typeof raw.field === "string" ? raw.field : "?"
    const op = typeof raw.op === "string" ? raw.op : "?"
    return `${field}${op}`
  })
  return sortedUnique(atoms).join("&")
}

function edgesOfIntent(raw: Record<string, unknown>): string[] {
  const next = Array.isArray(raw.next) ? (raw.next as unknown[]) : []
  return sortedUnique(next.map((edge) => {
    if (edge === null || typeof edge !== "object") return "?"
    const item = edge as Record<string, unknown>
    const to = typeof item.to === "string" ? item.to : "?"
    const priority = typeof item.priority === "number" ? item.priority : 0
    return `${to}#${priority}[${conditionSkeletonOf(item.condition)}]`
  }))
}

/** 一个 intent 的结构（**不含 id**：重命名同构 ⇒ 同键） */
function intentTopologyKeyOf(raw: unknown): string {
  if (raw === null || typeof raw !== "object") return "?"
  const item = raw as Record<string, unknown>
  const entry = conditionSkeletonOf(item.entry_when)
  const entryPriority = typeof item.entry_priority === "number" ? item.entry_priority : 0
  const rules = Array.isArray(item.rules)
    ? sortedUnique((item.rules as unknown[]).map((rule) => {
      if (rule === null || typeof rule !== "object") return "?"
      const r = rule as Record<string, unknown>
      return `${actionSignatureOf(r.then)}[${conditionSkeletonOf(r.when)}]`
    }))
    : []
  const script = item.script !== null && typeof item.script === "object"
    ? ((item.script as Record<string, unknown>).steps as unknown[] | undefined ?? []).map((step) => {
      if (step === null || typeof step !== "object") return "?"
      const s = step as Record<string, unknown>
      return `${actionSignatureOf(s.then)}[${conditionSkeletonOf(s.checkpoint)}]`
    })
    : []
  return JSON.stringify({
    entry,
    entryPriority,
    next: edgesOfIntent(item),
    rules,
    script,
  })
}

/** 由结构拓扑构造摘要 */
function mechanismOfTopology(input: {
  planVersion: string
  openerDefIds: readonly number[]
  intentIds: readonly string[]
  ruleCount: number
  intentTopology: readonly string[]
  ruleActions: readonly string[]
}): V3MechanismSummary {
  const intents = sortedUnique(input.intentIds)
  // 意图**保留重数**：多加一个（哪怕结构相同）也是结构事实；但 id 不参与，故重命名仍不变
  const topology = [...input.intentTopology].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const actions = sortedUnique(input.ruleActions)
  const edgeCount = topology.reduce((sum, key) => {
    const parsed = JSON.parse(key) as { next?: readonly string[] }
    return sum + (parsed.next?.length ?? 0)
  }, 0)
  const topologyHash = sha12(JSON.stringify({
    v: input.planVersion,
    opener: input.openerDefIds,
    intents: topology,
    rules: actions,
  }))
  return {
    planVersion: input.planVersion,
    openerDefIds: [...input.openerDefIds],
    intentIds: intents,
    ruleCount: input.ruleCount,
    intentCount: topology.length,
    edgeCount,
    actionCount: actions.length,
    topologyHash,
    // 人读行不含 intent id / reason：它们都不是结构
    summaryLine:
      `${input.planVersion}: opener=[${input.openerDefIds.join(",") || "-"}] `
      + `intents=${topology.length} edges=${edgeCount} rules=${actions.length} topology=${topologyHash}`,
  }
}

/**
 * 从计划里**机械**提取机制结构摘要。
 *
 * 两轴口径已被拓扑口径取代（本函数是唯一来源）：
 * - 首发顺序（`opening.chooseActive`）保序参与；
 * - 意图层：入口骨架、入口优先级、出边（目标 + 边序 + 条件骨架）、局部规则动作集、
 *   脚本步动作序；
 * - 顶层规则动作集；
 * - **排除**：intent id、`reason`、阈值数值、预算、软偏好。
 */
export function mechanismSummaryOf(plan: GamePlanV1): V3MechanismSummary {
  const opening = (plan as unknown as { opening?: { chooseActive?: readonly { characterDefId?: unknown }[] } }).opening
  const openerDefIds = (opening?.chooseActive ?? [])
    .map((item) => item?.characterDefId)
    .filter((id): id is number => typeof id === "number" && Number.isSafeInteger(id))
  const intents = ((plan as unknown as { intents?: readonly unknown[] }).intents ?? [])
  const intentIds = intents
    .map((intent) => (intent !== null && typeof intent === "object" ? (intent as { id?: unknown }).id : undefined))
    .filter((id): id is string => typeof id === "string")
  const rules = (plan.rules ?? []) as unknown[]
  return mechanismOfTopology({
    planVersion: String((plan as unknown as { version?: unknown }).version ?? "unknown"),
    openerDefIds,
    intentIds,
    ruleCount: rules.length,
    intentTopology: intents.map((intent) => intentTopologyKeyOf(intent)),
    ruleActions: rules.map((rule) => {
      if (rule === null || typeof rule !== "object") return "?"
      return actionSignatureOf((rule as Record<string, unknown>).then)
    }),
  })
}

/**
 * 兜底构造：只有「版本 + 首发 + 意图 id + 规则数」时的摘要。
 *
 * **哈希只吃 `planVersion + opener`**（意图 id 不影响指纹——重命名同构不是新机制）；
 * `intentIds` 仅原样带出供人读/报告。仅用于上游没给结构化摘要的降级路径，
 * 正常路径一律走 `mechanismSummaryOf(plan)`。
 */
export function mechanismSummaryFromParts(input: {
  planVersion: string
  openerDefIds: readonly number[]
  intentIds: readonly string[]
  ruleCount: number
}): V3MechanismSummary {
  const intents = sortedUnique(input.intentIds)
  const topologyHash = sha12(JSON.stringify({ v: input.planVersion, opener: input.openerDefIds }))
  return {
    planVersion: input.planVersion,
    openerDefIds: [...input.openerDefIds],
    intentIds: intents,
    ruleCount: input.ruleCount,
    intentCount: intents.length,
    edgeCount: 0,
    actionCount: 0,
    topologyHash,
    summaryLine:
      `${input.planVersion}: opener=[${input.openerDefIds.join(",") || "-"}] `
      + `intents=${intents.length} rules=${input.ruleCount} topology=${topologyHash}`,
  }
}

// ── 归一化视图（两个入口共用） ────────────────────────────────────────

/** 一座终局的终局事实（两个入口都归一到这里） */
interface SeatFact {
  planSide: 0 | 1
  rounds: number
  /** 候选侧是否赢下这一座 */
  candidateWon: boolean
  /** 是否平局（`winner === null`）；平局不算胜也不算负 */
  draw: boolean
}

/** 一个 (roster, 对手, seed) 的成对视图 */
interface PairView {
  roster: "evolution" | "public"
  opponentId: string
  seed: number
  /** 来自 heldout 池（禁） */
  heldout: boolean
  seats: readonly SeatFact[]
}

/** 一个候选的归一化读数 */
interface CandidateViews {
  candidateId: string
  phase?: V3SelectionPhase
  plan?: GamePlanV1
  mechanism?: V3MechanismSummary
  earlyMetrics: Readonly<Record<string, number>>
  views: readonly PairView[]
}

/** 调度器的一座终局（`v3-population-cycle.ts` 的 `V3PopGame`） */
export interface V3PopGame {
  opponentId: string
  seed: number
  planSide: 0 | 1
  /** **座位号**（0/1）；`null` = 平局。候选视角胜 = `winner === planSide` */
  winner: 0 | 1 | null
  rounds: number
}

function seatOfPopGame(game: V3PopGame): SeatFact {
  return {
    planSide: game.planSide,
    rounds: game.rounds,
    candidateWon: game.winner !== null && game.winner === game.planSide,
    draw: game.winner === null,
  }
}

/** `v3-games` 的成对终局 → 视图（不校验，校验在核心） */
function viewsFromRows(rows: readonly V3PairedTerminalRow[]): PairView[] {
  return rows.map((row) => ({
    roster: row.roster,
    opponentId: row.opponentId,
    seed: row.seed,
    heldout: row.pool === "heldout",
    seats: [
      {
        planSide: row.side0.planSide,
        rounds: row.side0.rounds,
        candidateWon: row.side0.candidateWon,
        draw: row.side0.winner === null,
      },
      {
        planSide: row.side1.planSide,
        rounds: row.side1.rounds,
        candidateWon: row.side1.candidateWon,
        draw: row.side1.winner === null,
      },
    ],
  }))
}

/** 扁平逐座终局 → 视图：按 (对手, seed) 配对（配对/重复判据在核心，与 rows 入口共用） */
export function viewsFromPopGames(
  games: readonly V3PopGame[],
  roster: "evolution" | "public" = "evolution",
): { views: PairView[]; errors: string[] } {
  const errors: string[] = []
  const cells = new Map<string, { opponentId: string; seed: number; seats: SeatFact[] }>()
  for (const game of games) {
    if (game.planSide !== 0 && game.planSide !== 1) {
      errors.push(`V3PopGame.planSide 必须是 0/1（实为 ${JSON.stringify(game.planSide)}）`)
      continue
    }
    if (!Number.isSafeInteger(game.seed)) {
      errors.push(`V3PopGame.seed 必须是安全整数（实为 ${JSON.stringify(game.seed)}）`)
      continue
    }
    const key = `${game.opponentId}|${game.seed}`
    const cell = cells.get(key) ?? { opponentId: game.opponentId, seed: game.seed, seats: [] }
    cell.seats.push(seatOfPopGame(game))
    cells.set(key, cell)
  }
  return {
    views: [...cells.values()].map((cell) => ({
      roster,
      opponentId: cell.opponentId,
      seed: cell.seed,
      heldout: false,
      seats: cell.seats,
    })),
    errors,
  }
}

// ── 核心：校验 + 评分（唯一实现） ──────────────────────────────────────

/**
 * 一个 roster 的赛程签名。
 *
 * **关键口径（易错）**：seed 是**逐对手**记录的 —— 同一个候选在不同对手上用不同的
 * seed 数/种子是**合法**的（16 场分给 3 个对手就是 3/3/2 对，各对手的 seed 集必然不同）。
 * 可比性要求的是**同一对手跨候选**的种子与座位严格一致（父与子在同一对手上打同一批种子），
 * 而不是"同一候选内各对手的种子相同"。
 */
export interface V3ScheduleSignature {
  roster: "evolution" | "public"
  /** 出现过的对手（排序后） */
  opponentIds: readonly string[]
  /** 逐对手的 seed 列表（各自升序）；跨对手**不要求**相等 */
  seedsByOpponent: Readonly<Record<string, readonly number[]>>
  /** 两座配对数 = Σ 各对手 seed 数 */
  pairs: number
  /** 总场数 = 2 × pairs */
  games: number
}

export interface V3RankedCandidate {
  candidateId: string
  /** 1-based 名次（按终局得分降序） */
  rank: number
  /** 演进池配对得分（0..1；胜 1 / 平 0.5 / 负 0） */
  score: number
  wins: number
  losses: number
  draws: number
  games: number
  pairs: number
  evolution: V3ScheduleSignature
  /** 公共参照读数（没给 ⇒ null） */
  publicRefs: V3ScheduleSignature | null
  mechanism: V3MechanismSummary
  earlyMetrics: Readonly<Record<string, number>>
}

/**
 * 由「对手 → seed 集」得到签名。
 *
 * 只做结构登记：**不**比较各对手之间的 seed 集（那是错的判据——16 场分 3 个对手必然是
 * 3/3/2）。跨候选的可比性由 {@link sameSignature} 逐对手比对。
 */
function signatureOf(
  roster: "evolution" | "public",
  seedsByOpponent: Map<string, Set<number>>,
  errors: string[],
  at: string,
): V3ScheduleSignature | null {
  if (seedsByOpponent.size === 0) return null
  const opponentIds = [...seedsByOpponent.keys()].sort()
  const seedsRecord: Record<string, readonly number[]> = {}
  let pairs = 0
  for (const opponentId of opponentIds) {
    const seeds = [...seedsByOpponent.get(opponentId)!].sort((a, b) => a - b)
    if (seeds.length === 0) {
      errors.push(`${at} 的 ${roster} 读数在对手 ${opponentId} 上没有 seed`)
      return null
    }
    seedsRecord[opponentId] = seeds
    pairs += seeds.length
  }
  return { roster, opponentIds, seedsByOpponent: seedsRecord, pairs, games: pairs * 2 }
}

/** 单候选：结构校验 + 胜负统计（一遍扫完，胜/平/负三类互斥） */
function evaluateViews(
  candidate: CandidateViews,
  errors: string[],
): {
  evolution: V3ScheduleSignature
  publicRefs: V3ScheduleSignature | null
  wins: number
  losses: number
  draws: number
  games: number
  pairs: number
} | null {
  const at = `candidates(${candidate.candidateId})`
  const before = errors.length
  if (candidate.views.length === 0) {
    errors.push(`${at} 没有终局读数：不参与排名`)
    return null
  }
  const seen = new Set<string>()
  const evolutionSeeds = new Map<string, Set<number>>()
  const publicSeeds = new Map<string, Set<number>>()
  let wins = 0
  let losses = 0
  let draws = 0
  for (const view of candidate.views) {
    const key = `${view.roster}|${view.opponentId}|${view.seed}`
    if (seen.has(key)) {
      errors.push(`${at} 重复的配对键 ${key}（同一对手同一 seed 只能一条）`)
      continue
    }
    seen.add(key)
    if (view.heldout) {
      errors.push(
        `${at} 含 heldout 池读数（对手 ${view.opponentId} / seed ${view.seed}）`
          + "——H 只在最终分析用一次，禁止进选择",
      )
    }
    if (view.roster !== "evolution" && view.roster !== "public") {
      errors.push(`${at} 未知 roster：${String(view.roster)}`)
    }
    const sides = new Set(view.seats.map((seat) => seat.planSide))
    if (!sides.has(0) || !sides.has(1) || view.seats.length !== 2) {
      errors.push(`${at} 成对读数必须两座齐（planSide 0 与 1 各一；对手 ${view.opponentId} / seed ${view.seed}）`)
      continue
    }
    for (const seat of view.seats) {
      if (!Number.isSafeInteger(seat.rounds) || seat.rounds < 1) {
        errors.push(`${at} 存在不足 1 回合的终局（对手 ${view.opponentId} / seed ${view.seed}）：不是真实终局`)
      }
    }
    const bucketByOpponent = view.roster === "evolution" ? evolutionSeeds : publicSeeds
    const bucket = bucketByOpponent.get(view.opponentId) ?? new Set<number>()
    bucket.add(view.seed)
    bucketByOpponent.set(view.opponentId, bucket)
    if (view.roster !== "evolution") continue
    for (const seat of view.seats) {
      if (seat.draw) draws++
      else if (seat.candidateWon) wins++
      else losses++
    }
  }
  if (errors.length > before) return null

  const evolution = signatureOf("evolution", evolutionSeeds, errors, at)
  const publicRefs = signatureOf("public", publicSeeds, errors, at)
  if (evolution === null) return null
  const games = wins + losses + draws
  if (games !== evolution.games) {
    errors.push(`${at} 终局计数与配对结构不符：胜+负+平=${games}，两座场数=${evolution.games}`)
    return null
  }
  return { evolution, publicRefs, wins, losses, draws, games, pairs: evolution.pairs }
}

/**
 * 可比性判据：**同一对手**的种子列表必须逐项相同（父与子在同一对手上打同一批种子），
 * 且对手集必须相同。跨对手**不**要求相等（3/3/2 的分布是合法的）。
 */
function sameSignature(a: V3ScheduleSignature, b: V3ScheduleSignature): boolean {
  if (a.opponentIds.length !== b.opponentIds.length) return false
  for (let i = 0; i < a.opponentIds.length; i++) {
    const opponentId = a.opponentIds[i]!
    if (opponentId !== b.opponentIds[i]) return false
    const left = a.seedsByOpponent[opponentId] ?? []
    const right = b.seedsByOpponent[opponentId] ?? []
    if (left.length !== right.length || left.some((seed, k) => seed !== right[k])) return false
  }
  return true
}

function signatureLabel(sig: V3ScheduleSignature): string {
  const perOpponent = sig.opponentIds.map((id) => `${id}:${(sig.seedsByOpponent[id] ?? []).length}`).join(",")
  return `${sig.roster}{${perOpponent}} games=${sig.games}`
}

function scoreOf(ranking: { wins: number; draws: number; games: number }): number {
  if (ranking.games === 0) return 0
  return (ranking.wins * V3_SCORE_WIN + ranking.draws * V3_SCORE_DRAW) / ranking.games
}

export interface V3RankRequest {
  phase: V3SelectionPhase
  /** 当前冠军 `h*`：给出时非冠军候选必须带公共参照读数（纪律 6） */
  championId?: string
  /** 父代池规模 `K`（≥3；池长度最多 K） */
  k: number
  /** 早期指标的优先键（按序比较，越大越好）；缺省 = 候选自报键的字典序 */
  earlyMetricKeys?: readonly string[]
}

function rankCore(
  input: V3RankRequest,
  candidates: readonly CandidateViews[],
): { errors: string[]; notes: string[]; rankings: V3RankedCandidate[] } {
  const errors: string[] = []
  const notes: string[] = []
  if (!(V3_SELECTION_PHASES as readonly string[]).includes(input.phase)) {
    errors.push(`phase 必须是 ${V3_SELECTION_PHASES.join(" / ")} 之一（实为 ${JSON.stringify(input.phase)}）`)
  }
  if (!Number.isSafeInteger(input.k) || input.k < V3_MIN_POPULATION_K) {
    errors.push(`k 必须是 ≥${V3_MIN_POPULATION_K} 的整数（父代池要容纳 Top-2 + 异构槽；实为 ${JSON.stringify(input.k)}）`)
  }
  if (candidates.length === 0) errors.push("candidates 不能为空")
  const ids = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.candidateId.trim() === "") {
      errors.push("candidateId 不能为空")
      continue
    }
    if (ids.has(candidate.candidateId)) errors.push(`candidateId 重复：${candidate.candidateId}`)
    else ids.add(candidate.candidateId)
  }
  if (input.championId !== undefined && !ids.has(input.championId)) {
    errors.push(`championId=${input.championId} 不在候选清单里（冠军必须参与本次排名）`)
  }

  const evaluated: Array<{
    candidate: CandidateViews
    evolution: V3ScheduleSignature
    publicRefs: V3ScheduleSignature | null
    wins: number
    losses: number
    draws: number
    games: number
    pairs: number
  }> = []
  for (const candidate of candidates) {
    if (candidate.candidateId.trim() === "") continue
    if (candidate.phase !== undefined && candidate.phase !== input.phase) {
      errors.push(
        `candidates(${candidate.candidateId}).phase=${candidate.phase} 与本次排名 phase=${input.phase} 不一致——`
          + "快筛(Q)与确认(C)的样本量不同，混在一起排名等于用不同分母比大小",
      )
      continue
    }
    const read = evaluateViews(candidate, errors)
    if (read !== null) evaluated.push({ candidate, ...read })
  }

  // 纪律 4b：Q/C 的训练 roster 总场必须落在该阶段区间（公参另计）
  const range = quickConfirmGamesRangeOf(input.phase)
  for (const item of evaluated) {
    const games = item.evolution.games
    if (!(games >= range.min && games <= range.max && games % 2 === 0)) {
      errors.push(
        `候选 ${item.candidate.candidateId} 的训练 roster 总场 = ${games}`
          + `（${signatureLabel(item.evolution)}），不在 ${input.phase} 阶段的 `
          + `${range.min === range.max ? `${range.min}` : `${range.min}–${range.max}`} 场区间内——`
          + "Q=16 / C=32–48 是**每候选训练 roster 合计**（公共参照另计）",
      )
    }
  }

  // 纪律 6b：公共参照硬下限（与 v3-gate 同源，不可放宽）
  for (const item of evaluated) {
    const publicRefs = item.publicRefs
    if (publicRefs === null) continue
    if (publicRefs.opponentIds.length < V3_MIN_PUBLIC_REFS) {
      errors.push(
        `候选 ${item.candidate.candidateId} 的公共参照只有 ${publicRefs.opponentIds.length} 个，`
          + `低于硬下限 ${V3_MIN_PUBLIC_REFS}（异构参照才能防过拟合）`,
      )
    }
    // **逐参照**校验（不是全局 seed 数）：每个公共参照要各自凑够
    // `V3_MIN_PUBLIC_REF_SEEDS` 个 seed（= gate 的 4 个 (seed,seat) 行）
    for (const opponentId of publicRefs.opponentIds) {
      const seeds = publicRefs.seedsByOpponent[opponentId] ?? []
      if (seeds.length < V3_MIN_PUBLIC_REF_SEEDS) {
        errors.push(
          `候选 ${item.candidate.candidateId} 的公共参照 ${opponentId} 只有 ${seeds.length} 个 seed，`
            + `低于硬下限 ${V3_MIN_PUBLIC_REF_SEEDS}（= gate 的 ${V3_MIN_PUBLIC_REF_GATE_ROWS} 个 `
            + "(seed, seat) 行；该下限不可放宽)",
        )
      }
    }
  }

  // 纪律 3：所有候选的演进池签名必须相同（父与子同 schedule）
  const first = evaluated[0]
  if (first !== undefined) {
    for (const item of evaluated.slice(1)) {
      if (!sameSignature(item.evolution, first.evolution)) {
        errors.push(
          `候选 ${item.candidate.candidateId} 的演进池赛程与 ${first.candidate.candidateId} 不同：`
            + `${signatureLabel(item.evolution)} vs ${signatureLabel(first.evolution)}——`
            + "父与子必须同 schedule（同对手集、同 seed 集）才能比较终局",
        )
      }
    }
  }

  // 纪律 6：给了冠军时，非冠军候选必须有公共参照读数（不得绕过公共参照）
  if (input.championId !== undefined) {
    const champion = evaluated.find((item) => item.candidate.candidateId === input.championId)
    if (champion !== undefined && champion.publicRefs === null) {
      notes.push(`冠军 ${input.championId} 缺公共参照读数（冠军本身不作挑战者，不阻断选择，但请在报告中留痕）`)
    }
    for (const item of evaluated) {
      if (item.candidate.candidateId === input.championId) continue
      if (item.publicRefs === null) {
        errors.push(
          `候选 ${item.candidate.candidateId} 缺公共参照读数：新子代相对当前冠军 ${input.championId} `
            + "必须在公共参照矩阵上也被测量，不得绕过公共参照",
        )
      }
    }
    const withPublic = evaluated.filter((item) => item.publicRefs !== null)
    const publicFirst = withPublic[0]?.publicRefs
    if (publicFirst !== null && publicFirst !== undefined) {
      for (const item of withPublic.slice(1)) {
        if (!sameSignature(item.publicRefs!, publicFirst)) {
          errors.push(
            `候选 ${item.candidate.candidateId} 的公共参照赛程与 ${withPublic[0]!.candidate.candidateId} 不同——`
              + "公共参照读数必须逐项同 schedule（同对手、同 seed）",
          )
        }
      }
    }
  }

  if (errors.length > 0) return { errors, notes, rankings: [] }

  const rankings: V3RankedCandidate[] = evaluated
    .map((item) => ({
      candidateId: item.candidate.candidateId,
      rank: 0,
      score: scoreOf(item),
      wins: item.wins,
      losses: item.losses,
      draws: item.draws,
      games: item.games,
      pairs: item.pairs,
      evolution: item.evolution,
      publicRefs: item.publicRefs,
      mechanism: item.candidate.mechanism
        ?? (item.candidate.plan !== undefined
          ? mechanismSummaryOf(item.candidate.plan)
          : mechanismSummaryFromParts({ planVersion: "unknown", openerDefIds: [], intentIds: [], ruleCount: 0 })),
      earlyMetrics: { ...(item.candidate.earlyMetrics ?? {}) },
    }))
    // 稳定排序：得分降序 → 胜场降序 → id 升序（同输入必得同输出）
    .sort((a, b) => b.score - a.score || b.wins - a.wins || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0))
    .map((item, index) => ({ ...item, rank: index + 1 }))
  return { errors: [], notes, rankings }
}

// ── 入口 A：v3-games 的成对终局 ──────────────────────────────────────

export interface V3SelectionCandidate {
  candidateId: string
  parentId?: string
  plan: GamePlanV1
  rows: readonly V3PairedTerminalRow[]
  /** 该批读数属于哪个阶段（给了就必须与 `input.phase` 一致） */
  phase?: V3SelectionPhase
  earlyMetrics?: Readonly<Record<string, number>>
}

export interface V3SelectionInput extends V3RankRequest {
  candidates: readonly V3SelectionCandidate[]
}

/** 只做**排名**（不含选池）；`errors` 非空 ⇒ `rankings` 不可用 */
export function rankV3Candidates(input: V3SelectionInput): {
  errors: string[]
  notes: string[]
  rankings: V3RankedCandidate[]
} {
  return rankCore(input, input.candidates.map((candidate) => ({
    candidateId: candidate.candidateId,
    ...(candidate.phase !== undefined ? { phase: candidate.phase } : {}),
    plan: candidate.plan,
    earlyMetrics: candidate.earlyMetrics ?? {},
    views: viewsFromRows(candidate.rows),
  })))
}

// ── 入口 B：调度器的扁平逐座终局（v3-population-cycle.ts） ────────────

/** 调度器侧候选读数（`V3PopArtifact` + 该候选的 `V3PopResult`） */
export interface V3PopRankingCandidate {
  behaviorId: string
  /** 该批读数属于哪个阶段（须与 `input.phase` 一致） */
  stage: V3SelectionPhase
  /** 训练 roster 的逐座终局 */
  games: readonly V3PopGame[]
  /** 公共参照的逐座终局（另计；给了才校验硬下限） */
  publicGames?: readonly V3PopGame[]
  /** 早期指标（第 3 槽排序键） */
  metrics?: Readonly<Record<string, number>>
  /** 候选计划（给了才能自动提机制摘要；否则用 `mechanism`） */
  plan?: GamePlanV1
  /** 调度器侧已算好的机制摘要（只取两轴） */
  mechanism?: {
    openerDefIds?: readonly number[]
    intentIds?: readonly string[]
    planVersion?: string
    ruleCount?: number
  }
}

export interface V3PopRankingInput extends V3RankRequest {
  candidates: readonly V3PopRankingCandidate[]
}

/** 排名（调度器入口；扁平逐座终局先配对再走同一条核心） */
export function rankV3Population(input: V3PopRankingInput): {
  errors: string[]
  notes: string[]
  rankings: V3RankedCandidate[]
} {
  const errors: string[] = []
  const candidates: CandidateViews[] = []
  for (const candidate of input.candidates) {
    const evolution = viewsFromPopGames(candidate.games, "evolution")
    const publicRefs = viewsFromPopGames(candidate.publicGames ?? [], "public")
    for (const error of [...evolution.errors, ...publicRefs.errors]) {
      errors.push(`candidates(${candidate.behaviorId}): ${error}`)
    }
    candidates.push({
      candidateId: candidate.behaviorId,
      phase: candidate.stage,
      ...(candidate.plan !== undefined ? { plan: candidate.plan } : {}),
      ...(candidate.mechanism !== undefined
        ? {
          mechanism: mechanismSummaryFromParts({
            planVersion: candidate.mechanism.planVersion ?? "unknown",
            openerDefIds: candidate.mechanism.openerDefIds ?? [],
            intentIds: candidate.mechanism.intentIds ?? [],
            ruleCount: candidate.mechanism.ruleCount ?? 0,
          }),
        }
        : {}),
      earlyMetrics: candidate.metrics ?? {},
      views: [...evolution.views, ...publicRefs.views],
    })
  }
  if (errors.length > 0) return { errors, notes: [], rankings: [] }
  return rankCore(input, candidates)
}

// ── 选池（两个入口共用同一实现） ──────────────────────────────────────

export interface V3HeterogeneityChoice {
  candidateId: string | null
  reason: string
  differsFrom: Readonly<Record<string, { opener: boolean; intents: boolean }>>
}

export interface V3SelectionResult {
  ok: boolean
  errors: string[]
  notes: string[]
  rankings: readonly V3RankedCandidate[]
  /** Top-2（按终局得分；长度 ≤2） */
  top2: readonly string[]
  heterogeneity: V3HeterogeneityChoice
  /** 父代池 = Top-2 + 异构槽（去重、保序、长度 ≤ K） */
  pool: readonly string[]
}

/** 早期指标比较（>0 表示 a 更好；缺键跳过） */
function compareEarlyMetrics(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>,
  keys: readonly string[],
): number {
  for (const key of keys) {
    const left = a[key]
    const right = b[key]
    if (typeof left !== "number" || typeof right !== "number") continue
    if (left !== right) return left > right ? 1 : -1
  }
  return 0
}

function selectCore(
  ranked: { errors: string[]; notes: string[]; rankings: V3RankedCandidate[] },
  input: V3RankRequest,
): V3SelectionResult {
  if (ranked.errors.length > 0) {
    return {
      ok: false,
      errors: ranked.errors,
      notes: ranked.notes,
      rankings: [],
      top2: [],
      heterogeneity: { candidateId: null, reason: "结构校验未通过，未做选择", differsFrom: {} },
      pool: [],
    }
  }
  const notes = [...ranked.notes]
  const rankings = [...ranked.rankings]
  const top2 = rankings.slice(0, 2).map((item) => item.candidateId)
  const rest = rankings.slice(2)
  const mechanismOf = new Map(rankings.map((item) => [item.candidateId, item.mechanism]))
  const annotate = (candidateId: string): Record<string, { opener: boolean; intents: boolean }> => {
    const out: Record<string, { opener: boolean; intents: boolean }> = {}
    const mine = mechanismOf.get(candidateId)!
    for (const id of top2) {
      const other = mechanismOf.get(id)!
      out[id] = {
        opener: mine.openerDefIds.join(",") !== other.openerDefIds.join(","),
        intents: mine.intentIds.join(",") !== other.intentIds.join(","),
      }
    }
    return out
  }
  const distinctFromAll = (candidateId: string, top: readonly string[]): boolean => {
    const mine = mechanismOf.get(candidateId)!
    return top.every((id) => mine.topologyHash !== mechanismOf.get(id)!.topologyHash)
  }

  const keys = input.earlyMetricKeys ?? sortedUnique(rest.flatMap((item) => Object.keys(item.earlyMetrics)))

  let heterogeneity: V3HeterogeneityChoice
  let slot: string | null = null
  if (rest.length === 0) {
    heterogeneity = { candidateId: null, reason: "Top-2 之外没有候选，异构槽空缺", differsFrom: {} }
    notes.push("父代池只有 Top-2：候选数不足 K，异构槽空缺")
  } else {
    // 第 3 槽只分两档，避免"与 Top-2 之一完全同拓扑"的候选冒充异构：
    // - **真异构**：与 Top-2 两者的拓扑都不同 ⇒ 这组里按早期指标优先、再按终局得分；
    // - 否则：取剩余最高分并**明确留痕**"本代没有真正的异构候选"（不伪造异构）。
    const trulyDistinct = rest.filter((item) => distinctFromAll(item.candidateId, top2))
    const keysOrdered = (items: readonly V3RankedCandidate[]): V3RankedCandidate[] =>
      [...items].sort((a, b) =>
        compareEarlyMetrics(b.earlyMetrics, a.earlyMetrics, keys)
        || b.score - a.score
        || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0))
    const chosen = trulyDistinct.length > 0
      ? keysOrdered(trulyDistinct)[0]!
      : [...rest].sort(
        (a, b) => b.score - a.score || (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0),
      )[0]!
    slot = chosen.candidateId
    heterogeneity = {
      candidateId: slot,
      reason:
        `${trulyDistinct.length > 0 ? "与 Top-2 均不同" : "退化为最高分（无真异构候选）"}：`
        + `${chosen.mechanism.summaryLine}；早期指标优先键 [${keys.join(",") || "-"}]，`
        + `终局得分 ${chosen.score.toFixed(4)}`,
      differsFrom: annotate(slot),
    }
    if (trulyDistinct.length === 0) {
      notes.push(`异构槽 ${slot} 与 Top-2 的拓扑并非全都不同——本代没有真正的异构候选（不伪造异构）`)
    }
  }

  const pool = [...top2, ...(slot === null ? [] : [slot])].slice(0, input.k)
  return { ok: true, errors: [], notes, rankings, top2, heterogeneity, pool }
}

/** 选父代池（v3-games 成对终局入口） */
export function selectV3Population(input: V3SelectionInput): V3SelectionResult {
  return selectCore(rankV3Candidates(input), input)
}

/** 选父代池（调度器扁平终局入口；与 `selectV3Population` 同一核心） */
export function selectV3PopulationParents(input: V3PopRankingInput): V3SelectionResult {
  return selectCore(rankV3Population(input), input)
}
