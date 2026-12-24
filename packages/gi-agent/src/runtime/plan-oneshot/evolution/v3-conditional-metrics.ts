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
 * evolution/v3-conditional-metrics — 关键牌 × 实际分支的**条件切片统计**。
 *
 * 此前证据侧只把「按组事件」与「逐指标读数」分开列；本模块做的是它们的**交叉表**：
 * 按「关键牌三态（true / false / unknown）× 实际走过的层 + 意图分支」分组，逐指标给出
 * 合格测量数、缺失数、读数（布尔指标给真率、其余给均值）以及该组终局 W/D/L 与得分。
 *
 * ## 纪律（每条都对应一种会把读数读歪的写法）
 *
 * 1. **严格去重**：一局的同一 `(runDirLabel, gameDir, planSide, layer, metricId)` 只计一次
 *    （重复记录常见于同目录被多次装载）。丢弃数进 `notes`，不静默。
 * 2. **不跨层**：分组键含 layer，且指标声明的 layer 必须等于行 layer；不符的行**不计入**
 *    该指标（进 `crossLayerSkipped`），绝不把 single 的读数算进 general。
 * 3. **缺值不补 0**：`status !== "measured"` 或 `value === null` 只进 `missing`，不进分子
 *    也不进分母。真率的分母是**已测量**条数，不是全组条数。
 * 4. **三态不塌缩**：`unknown` 是独立分组，绝不计入 `false`（观测不完整时"没看见"不是
 *    "没有"）。`false` 只可能来自观察完整的关键牌观测，本模块只做透传+分组，不自己推断。
 * 5. **布尔口径**：`PlanMetricV1` 没有类型标记，故按**值域**机械判定——该指标在本结果内
 *    所有已测量值 ∈ {0, 1} 且至少一条 ⇒ 视为布尔，给 `trueRate`；否则给 `mean`。
 *    判定写在 `booleanMetrics` 里，供渲染与审计核对（不是隐式假设）。
 * 6. **体积受限**：组数、极端切片条数、每切片附带的 R1/R2 明细条数都有上限；被裁掉的
 *    数量逐项写进 `notes`，不假装完整。
 *
 * ## 与 loader 的关系
 *
 * 输入全部复用 loader / evidence / metric-plan 已导出的 shape（`V3SliceJoinRow`、
 * `V3SliceCell`、`PlanMetricV1`），本模块不定义平行类型。loader 侧只需把
 * `formatV3ConditionalMetricsSection` 的字符串追加到 `formatV3MetricPromptSection` 之后。
 */

import type { PlanExprLayerKey } from "../expression/types.js"
import { validatePlanMetric, type PlanMetricV1 } from "../metric-plan.js"
import type { PlanMetricGameRecord } from "../metric-report.js"
import type { V3SliceCell, V3SliceJoinRow } from "./v3-evidence.js"

/** 关键牌三态（`unknown` 与 `false` 语义不同，不得合并） */
export type V3KeyCardSeenState = "true" | "false" | "unknown"

/** 一局的终局（`winner === null` = 平局；`score` 用 0.5 记分制与 gate 同源） */
export interface V3ConditionalOutcome {
  runDirLabel: string
  gameDir: string
  planSide: 0 | 1
  winner: 0 | 1 | null
}

/** 一条关键牌观测（三态 + 实际走过的层与分支） */
export interface V3KeyCardObservation {
  runDirLabel: string
  gameDir: string
  planSide: 0 | 1
  /** `null` = 本批无关键牌（按实际 branch 单独成组，不虚造牌 id） */
  keyCardDefId: number | null
  /** 三态判定：`false` 只应来自观察完整；本模块不校验该前提，按输入分组 */
  seen: V3KeyCardSeenState
  observationComplete: boolean
  /** 实际走过的层（与 join 行的 layer 同一维度） */
  layer: PlanExprLayerKey
  /** 实际意图分支 id；`null` = 该层无真实转移记录（单独成桶，不猜） */
  branch: string | null
}

export interface V3ConditionalMetricsInput {
  readonly join: readonly V3SliceJoinRow[]
  /** 同一批冻结指标集（判布尔口径与层归属） */
  readonly metrics: readonly PlanMetricV1[]
  readonly keyCardObservations: readonly V3KeyCardObservation[]
  readonly outcomes: readonly V3ConditionalOutcome[]
  readonly limits?: {
    /** 最多输出多少组（按样本数降序保留） */
    readonly maxGroups?: number
    /** 最多输出多少条极端切片 */
    readonly maxExtremeSlices?: number
    /** 每条极端切片最多带多少条 R1/R2 明细 */
    readonly maxCellsPerSlice?: number
  }
}

/** 单指标的组内读数（布尔给 trueRate，其余给 mean） */
export interface V3ConditionalMetricReading {
  metricId: string
  /** 合格测量数（去重后、状态 measured 且 value 非 null） */
  measured: number
  /** 缺失数（去重后不可用；含 null 值） */
  missing: number
  /** 布尔指标的真率；非布尔指标恒 null */
  trueRate: number | null
  /** 非布尔指标的均值；布尔指标恒 null */
  mean: number | null
  readonly booleanMetric: boolean
  /** 其中来自差分声明点（`deltaSlices`）的已测量格数 */
  readonly deltaMeasured: number
  readonly min: number | null
  readonly max: number | null
}

/** 一个条件组：关键牌三态 × 层 × 分支 */
export interface V3ConditionalGroup {
  keyCardDefId: number | null
  seen: V3KeyCardSeenState
  layer: PlanExprLayerKey
  /** `null` = 该层无真实意图转移读数（桶标签渲染成 `(no-branch)`） */
  branch: string | null
  /** 本组去重后的局数 */
  games: number
  metrics: readonly V3ConditionalMetricReading[]
  /** 本组终局：W/D/L（候选视角）与 0.5 记分制得分 */
  wins: number
  draws: number
  losses: number
  /** 0.5 记分；**无终局读数时为 null**（渲染 n/a，不是 0） */
  score: number | null
  /** 关键牌观察完整率（`false` 的组尤其要看这个） */
  observationCompleteGames: number
}

/** 极端切片：把该组最偏离的局逐条摊开，缺失显式 */
export interface V3ConditionalExtremeSlice {
  group: {
    keyCardDefId: number | null
    seen: V3KeyCardSeenState
    layer: PlanExprLayerKey
    branch: string | null
  }
  metricId: string
  /** 该指标在组内的偏离量（布尔指标 = |真率−0.5|×2；数值 = |值−组均值| 归一） */
  deviation: number
  cells: readonly V3ConditionalExtremeCell[]
}

export interface V3ConditionalExtremeCell {
  runDirLabel: string
  gameDir: string
  planSide: 0 | 1
  r1: V3SliceCell
  r2: V3SliceCell
  /** 本切片实际归属的 cell（R1 或 R2；与 `slice.metricId` 同一个） */
  cell: V3SliceCell
  intentTransition: V3SliceJoinRow["intentTransition"]
  scriptEvent: V3SliceJoinRow["scriptEvent"]
  status: V3SliceJoinRow["status"]
  /** 缺失原因原样透传（`joined` 时为空数组） */
  missingReasons: readonly string[]
  outcome: { winner: 0 | 1 | null; score: number | null }
}

export interface V3ConditionalMetricsResult {
  groups: readonly V3ConditionalGroup[]
  extremeSlices: readonly V3ConditionalExtremeSlice[]
  /** 布尔口径判定（审计用：不是隐式假设） */
  booleanMetrics: readonly string[]
  /** 裁剪/丢弃/缺失说明（逐条机器可读，不静默） */
  notes: readonly string[]
}

const DEFAULT_MAX_GROUPS = 24
const DEFAULT_MAX_EXTREME_SLICES = 6
const DEFAULT_MAX_CELLS_PER_SLICE = 3

function cellsKey(prefix: string, row: V3SliceJoinRow): string {
  return `${prefix}|${row.runDirLabel}|${row.gameDir}|${row.planSide}|${row.layer}|${row.metricId}`
}

function gameKey(runDirLabel: string, gameDir: string, planSide: 0 | 1): string {
  return `${runDirLabel}|${gameDir}|${planSide}`
}

/** 0.5 记分制（与 `plan-gate.ts` 的 `gateScoreOf` 同口径） */
/**
 * 该指标在**这一局**真正预注册的槽位（fix 1 的核心）。
 *
 * 判据只看指标定义，不看 join 行里有没有格：
 * - `deltaSlices` 已声明 ⇒ 只数 `otherSlices` 里 `fromDelta === true` 的格（差分声明点）；
 *   **不**把 `r1`/`r2` 当它的槽位，也不把 delta 当 R2 用；
 * - 声明单个 `checkpoint` ⇒ 只在 `r1` / `r2` / `otherSlices` 里找 `checkpoint` **相等且
 *   `fromDelta === false`** 的格；R1 指标因此不会被算 R2 缺失，反之亦然；
 * - 两者都没声明 ⇒ 指标定义不合法（校验期已拒），返回空并在上层记 note。
 *
 * 声明了槽位但那一局没有对应记录 ⇒ 返回一个**合成的 missing 槽位**（原因写清），
 * 这样"缺测"只在该指标真的预注册了那个点时出现。
 */
function slotsOfMetric(
  metric: PlanMetricV1,
  row: V3SliceJoinRow,
): Array<{ cell: V3SliceCell; fromDelta: boolean }> {
  if (metric.deltaSlices !== undefined) {
    const deltas = row.otherSlices.filter((cell) => cell.fromDelta)
    if (deltas.length > 0) return deltas.map((cell) => ({ cell, fromDelta: true }))
    return [{
      cell: {
        checkpoint: metric.deltaSlices[1],
        fromDelta: true,
        status: "missing",
        metricId: metric.id,
        recordMetricId: null,
        expressionId: row.expressionId,
        value: null,
        reason: "delta-not-reached",
      },
      fromDelta: true,
    }]
  }
  const checkpoint = metric.checkpoint
  if (checkpoint === undefined) return []
  const same = (cell: V3SliceCell): boolean => !cell.fromDelta
    && cell.checkpoint.round === checkpoint.round
    && cell.checkpoint.at === checkpoint.at
  const matches = [row.r1, row.r2, ...row.otherSlices].filter(same)
  if (matches.length > 0) return matches.map((cell) => ({ cell, fromDelta: false }))
  return [{
    cell: {
      checkpoint,
      fromDelta: false,
      status: "missing",
      metricId: metric.id,
      recordMetricId: null,
      expressionId: row.expressionId,
      value: null,
      reason: "checkpoint-not-recorded",
    },
    fromDelta: false,
  }]
}

export function conditionalScoreOf(winner: 0 | 1 | null, planSide: 0 | 1): number {
  if (winner === null) return 0.5
  return winner === planSide ? 1 : 0
}

/**
 * 交叉统计入口。纯函数：无 IO、无随机、按输入顺序稳定（同输入逐位相同）。
 */
export function computeV3ConditionalMetrics(input: V3ConditionalMetricsInput): V3ConditionalMetricsResult {
  const notes: string[] = []
  const maxGroups = input.limits?.maxGroups ?? DEFAULT_MAX_GROUPS
  const maxExtreme = input.limits?.maxExtremeSlices ?? DEFAULT_MAX_EXTREME_SLICES
  const maxCells = input.limits?.maxCellsPerSlice ?? DEFAULT_MAX_CELLS_PER_SLICE

  const metricById = new Map<string, PlanMetricV1>(input.metrics.map((metric) => [metric.id, metric]))

  // ── 终局索引：`(runDirLabel, gameDir, planSide)` → winner ──
  const outcomeByGame = new Map<string, { winner: 0 | 1 | null }>()
  for (const outcome of input.outcomes) {
    const key = gameKey(outcome.runDirLabel, outcome.gameDir, outcome.planSide)
    if (outcomeByGame.has(key)) {
      notes.push(`duplicate outcome ignored: ${key}`)
      continue
    }
    outcomeByGame.set(key, { winner: outcome.winner })
  }

  // ── 关键牌观测索引：同一局同一张牌重复 ⇒ 只留第一条（严格去重）──
  const observationByGameCard = new Map<string, V3KeyCardObservation>()
  let duplicateObservations = 0
  for (const observation of input.keyCardObservations) {
    // 唯一键 = (局, 牌, 层, branch)：**不含** layer/branch 的旧键会把另一层
    // 或另一 branch 的合法观测误判成 duplicate。
    const key = `${gameKey(observation.runDirLabel, observation.gameDir, observation.planSide)}|${observation.keyCardDefId ?? "none"}|${observation.layer}|${observation.branch ?? "(no-branch)"}`
    if (observationByGameCard.has(key)) {
      duplicateObservations++
      continue
    }
    observationByGameCard.set(key, observation)
  }
  if (duplicateObservations > 0) notes.push(`duplicate key-card observations dropped: ${duplicateObservations}`)

  // ── join 行去重（同一层同一指标同一局只计一次）──
  const dedupedJoin: V3SliceJoinRow[] = []
  const seenJoin = new Set<string>()
  let duplicateRows = 0
  for (const row of input.join) {
    const key = cellsKey("join", row)
    if (seenJoin.has(key)) {
      duplicateRows++
      continue
    }
    seenJoin.add(key)
    dedupedJoin.push(row)
  }
  if (duplicateRows > 0) notes.push(`duplicate join rows dropped: ${duplicateRows}`)

  // ── 布尔口径：真实 typed AST（`validatePlanMetric().valueType`）──
  //
  // **不能**用"观测值全为 0/1"来判布尔：整数指标取 0/1 是合法值（回合数、计数类）。
  // 这里只认指标定义的类型；定义校验失败（issues 非空或无 valueType）⇒ 该指标**不判布尔**
  // （走均值），并记一条 note —— 宁可给均值，也不把整数指标伪装成真率。
  const booleanMetrics = new Set<string>()
  for (const metric of input.metrics) {
    const validation = validatePlanMetric(metric)
    if (validation.issues.length > 0 || validation.metric === undefined) {
      notes.push(`metric ${metric.id}: metric definition did not validate ⇒ mean, not true-rate`)
      continue
    }
    // 指标顶层**恒为 number**（布尔条件必须用 `indicator` 显式转 0/1），所以
    // 「布尔语义」的判据是 typed AST 顶层节点是否 `indicator`——不是 `valueType`
    // （它恒为 "number"），更不是观测值域（整数取 0/1 很常见）。
    // delta 指标即使是 indicator 也是**差值**（−1/0/+1），不能当真率读
    if (validation.metric.expression.kind === "indicator" && validation.metric.deltaSlices === undefined) {
      booleanMetrics.add(metric.id)
    }
  }

  // ── 分组：关键牌三态 × 层 × 分支（**组键不含 metricId**）──
  //
  // 一行 = 一个预注册指标（`record.id`，见 join 的新分桶），所以归属直接用 `row.metricId`。
  // **组键刻意不含 metricId**：否则 5 个指标会把同一个条件切片拆成 5 个组、挤占
  // `maxGroups`，让"同组 5 指标"这类生产读数根本显示不出来。指标在 `group.metrics[]`
  // 里分列（一行一指标），组只由 (关键牌三态, 层, 分支) 决定。
  interface GroupAccumulator {
    group: { keyCardDefId: number | null; seen: V3KeyCardSeenState; layer: PlanExprLayerKey; branch: string | null }
    games: Set<string>
    observationCompleteGames: Set<string>
    cells: Array<{ metricId: string; cell: V3SliceCell; row: V3SliceJoinRow; fromDelta: boolean }>
  }
  const groups = new Map<string, GroupAccumulator>()
  let rowsWithoutObservation = 0
  let metricsWithoutSlots = 0

  for (const row of dedupedJoin) {
    const gameKeyOfRow = gameKey(row.runDirLabel, row.gameDir, row.planSide)
    const observations = [...observationByGameCard.values()].filter(
      (observation) => gameKey(observation.runDirLabel, observation.gameDir, observation.planSide) === gameKeyOfRow
        && observation.layer === row.layer,
    )
    if (observations.length === 0) {
      // 没有该层的关键牌观测 ⇒ 无法归组（**不**造 unknown 组：那会把"没观测"伪装成读数）
      rowsWithoutObservation++
      continue
    }
    const metric = metricById.get(row.metricId)
    if (metric === undefined) {
      notes.push(`join row for unknown metric ignored: ${row.metricId}`)
      continue
    }
    // 不跨层：指标声明层必须等于行层
    if (metric.layer !== row.layer) {
      notes.push(`cross-layer row skipped: metric ${metric.id} layer ${metric.layer} ≠ row layer ${row.layer}`)
      continue
    }
    const slots = slotsOfMetric(metric, row)
    if (slots.length === 0) {
      metricsWithoutSlots++
      continue
    }
    for (const observation of observations) {
      const branch = observation.branch
      const key = `${observation.keyCardDefId ?? "none"}|${observation.seen}|${row.layer}|${branch ?? "(no-branch)"}`
      const accumulator = groups.get(key) ?? {
        group: { keyCardDefId: observation.keyCardDefId, seen: observation.seen, layer: row.layer, branch },
        games: new Set<string>(),
        observationCompleteGames: new Set<string>(),
        cells: [],
      }
      accumulator.games.add(gameKeyOfRow)
      if (observation.observationComplete) accumulator.observationCompleteGames.add(gameKeyOfRow)
      for (const slot of slots) {
        accumulator.cells.push({ metricId: row.metricId, cell: slot.cell, row, fromDelta: slot.fromDelta })
      }
      groups.set(key, accumulator)
    }
  }
  if (rowsWithoutObservation > 0) notes.push(`join rows without a matching layer/key-card observation (not grouped): ${rowsWithoutObservation}`)
  if (metricsWithoutSlots > 0) notes.push(`rows whose metric declares neither checkpoint nor deltaSlices (not counted): ${metricsWithoutSlots}`)

  // ── 每组逐指标汇总（缺值不补 0；delta 不给真率）──
  const allGroups: V3ConditionalGroup[] = []
  const groupGames = new Map<V3ConditionalGroup, ReadonlySet<string>>()
  const groupCells = new Map<V3ConditionalGroup, readonly { metricId: string; cell: V3SliceCell; row: V3SliceJoinRow }[]>()
  for (const accumulator of groups.values()) {
    const byMetric = new Map<string, { measured: number; missing: number; values: number[]; deltas: number }>()
    for (const unit of accumulator.cells) {
      const bucket = byMetric.get(unit.metricId) ?? { measured: 0, missing: 0, values: [], deltas: 0 }
      if (unit.cell.status !== "measured" || unit.cell.value === null) {
        bucket.missing++
      } else {
        bucket.measured++
        bucket.values.push(unit.cell.value)
        if (unit.fromDelta) bucket.deltas++
      }
      byMetric.set(unit.metricId, bucket)
    }
    const metrics: V3ConditionalMetricReading[] = [...byMetric.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([metricId, bucket]) => {
        const isBoolean = booleanMetrics.has(metricId)
        const sum = bucket.values.reduce((acc, value) => acc + value, 0)
        return {
          metricId,
          measured: bucket.measured,
          missing: bucket.missing,
          trueRate: isBoolean && bucket.values.length > 0 ? sum / bucket.values.length : null,
          mean: !isBoolean && bucket.values.length > 0 ? sum / bucket.values.length : null,
          booleanMetric: isBoolean,
          /** 其中来自差分声明点的已测量格数（delta 指标的读数全部来自这里） */
          deltaMeasured: bucket.deltas,
          min: bucket.values.length > 0 ? Math.min(...bucket.values) : null,
          max: bucket.values.length > 0 ? Math.max(...bucket.values) : null,
        }
      })

    let wins = 0
    let draws = 0
    let losses = 0
    let scored = 0
    for (const key of accumulator.games) {
      const outcome = outcomeByGame.get(key)
      if (outcome === undefined) continue
      scored++
      if (outcome.winner === null) draws++
      else {
        const planSide = Number(key.split("|")[2]) as 0 | 1
        if (outcome.winner === planSide) wins++
        else losses++
      }
    }
    const built: V3ConditionalGroup = {
      keyCardDefId: accumulator.group.keyCardDefId,
      seen: accumulator.group.seen,
      layer: accumulator.group.layer,
      branch: accumulator.group.branch,
      games: accumulator.games.size,
      metrics,
      wins,
      draws,
      losses,
      // 无终局读数 ⇒ null（渲染 n/a），**不是** 0：0 会被读成"全败"
      score: scored > 0 ? (wins + 0.5 * draws) / scored : null,
      observationCompleteGames: accumulator.observationCompleteGames.size,
    }
    groupGames.set(built, accumulator.games)
    groupCells.set(built, accumulator.cells)
    allGroups.push(built)
  }

  const gamesWithoutOutcome = allGroups.reduce((sum, group) => sum + (group.wins + group.draws + group.losses === 0 ? group.games : 0), 0)
  if (gamesWithoutOutcome > 0) notes.push(`group games without a terminal outcome (score = n/a, not 0): ${gamesWithoutOutcome}`)

  // ── 体积限制：按样本数降序保留 ──
  const cardOrder = (a: V3ConditionalGroup, b: V3ConditionalGroup): number => {
    if (a.keyCardDefId === b.keyCardDefId) return 0
    if (a.keyCardDefId === null) return -1
    if (b.keyCardDefId === null) return 1
    return a.keyCardDefId - b.keyCardDefId
  }
  const sortedGroups = [...allGroups].sort((a, b) => (b.games - a.games) || cardOrder(a, b)
    || (a.seen < b.seen ? -1 : a.seen > b.seen ? 1 : 0) || (a.layer < b.layer ? -1 : a.layer > b.layer ? 1 : 0)
    || ((a.branch ?? "") < (b.branch ?? "") ? -1 : (a.branch ?? "") > (b.branch ?? "") ? 1 : 0))
  const groups_out = sortedGroups.slice(0, maxGroups)
  if (sortedGroups.length > groups_out.length) {
    notes.push(`groups truncated: ${sortedGroups.length - groups_out.length} of ${sortedGroups.length} dropped (maxGroups=${maxGroups})`)
  }

  // ── 极端切片：组内偏离最大的指标 + 该组最极端的局 ──
  const extremeSlices: V3ConditionalExtremeSlice[] = []
  for (const group of groups_out) {
    if (extremeSlices.length >= maxExtreme) break
    for (const reading of group.metrics) {
      if (extremeSlices.length >= maxExtreme) break
      if (reading.measured === 0) continue
      const deviation = reading.booleanMetric
        ? Math.abs((reading.trueRate ?? 0) - 0.5) * 2
        : Math.abs(((reading.mean ?? 0) - ((reading.max ?? 0) + (reading.min ?? 0)) / 2))
      if (!Number.isFinite(deviation) || deviation === 0) continue
      const cells: V3ConditionalExtremeCell[] = accumulatorCellsFor(
        groupCells.get(group)!,
        reading.metricId,
        outcomeByGame,
        maxCells,
      )
      if (cells.length === 0) continue
      extremeSlices.push({
        group: { keyCardDefId: group.keyCardDefId, seen: group.seen, layer: group.layer, branch: group.branch },
        metricId: reading.metricId,
        deviation,
        cells,
      })
    }
  }

  return {
    groups: groups_out,
    extremeSlices,
    booleanMetrics: [...booleanMetrics].sort(),
    notes: [...new Set(notes)],
  }
}

/** 取该组该指标最极端的若干局（缺值优先显式暴露，不用别的局补） */
function accumulatorCellsFor(
  units: readonly { metricId: string; cell: V3SliceCell; row: V3SliceJoinRow }[],
  metricId: string,
  outcomeByGame: Map<string, { winner: 0 | 1 | null }>,
  maxCells: number,
): V3ConditionalExtremeCell[] {
  // 归属判据 = 组内切片单元（cell 级 metricId），不回退到 join 行、也不重算分组
  const scoped = units.filter((unit) => unit.metricId === metricId)
  const scored = scoped.map((unit) => {
    const row = unit.row
    const cell = unit.cell
    const outcome = outcomeByGame.get(gameKey(row.runDirLabel, row.gameDir, row.planSide))
    const missing = cell.status !== "measured" || cell.value === null
    return {
      row,
      cell,
      missing,
      outcome,
      score: outcome === undefined ? null : conditionalScoreOf(outcome.winner, row.planSide),
    }
  })
  // 缺失先行（显式暴露），其后按分数升序（最差局优先）
  scored.sort((a, b) => {
    if (a.missing !== b.missing) return a.missing ? -1 : 1
    return (a.score ?? 1) - (b.score ?? 1)
  })
  return scored.slice(0, maxCells).map(({ row, cell, outcome, score }) => ({
    runDirLabel: row.runDirLabel,
    gameDir: row.gameDir,
    planSide: row.planSide,
    r1: row.r1,
    r2: row.r2,
    /** 该切片实际归属的 cell（r1 或 r2） */
    cell,
    intentTransition: row.intentTransition,
    scriptEvent: row.scriptEvent,
    status: row.status,
    missingReasons: row.missingReasons,
    outcome: { winner: outcome?.winner ?? null, score },
  }))
}

/**
 * 渲染成一小段可追加进 `formatV3MetricPromptSection` 之后的文本。
 *
 * 体积控制：组行只给一行摘要；极端切片逐条给 R1/R2 值 + intent transition + script event，
 * 缺失用 `missing`/`null` 显式写出（不留空、不写 0）。
 */
export function formatV3ConditionalMetricsSection(
  result: V3ConditionalMetricsResult,
  options: { maxGroups?: number; maxExtremeSlices?: number } = {},
): string {
  const maxGroups = options.maxGroups ?? DEFAULT_MAX_GROUPS
  const maxExtreme = options.maxExtremeSlices ?? DEFAULT_MAX_EXTREME_SLICES
  const lines: string[] = []
  lines.push(`conditional metrics (key card × layer × branch; unknown ≠ false, missing ≠ 0):`)
  if (result.booleanMetrics.length > 0) lines.push(`- boolean metrics (true-rate): ${result.booleanMetrics.join(", ")}`)
  for (const group of result.groups.slice(0, maxGroups)) {
    const branch = group.branch ?? "(no-branch)"
    const head = `- card=${group.keyCardDefId} seen=${group.seen} layer=${group.layer} branch=${branch}`
      + ` games=${group.games} obsComplete=${group.observationCompleteGames}`
      + ` W/D/L=${group.wins}/${group.draws}/${group.losses}`
      + ` score=${group.score === null ? "n/a" : group.score.toFixed(3)}`
    lines.push(head)
    for (const metric of group.metrics) {
      const reading = metric.booleanMetric
        ? `trueRate=${metric.trueRate === null ? "n/a" : metric.trueRate.toFixed(3)}`
        : `mean=${metric.mean === null ? "n/a" : metric.mean.toFixed(3)}`
      lines.push(`    ${metric.metricId}: measured=${metric.measured} missing=${metric.missing} ${reading}`)
    }
  }
  if (result.extremeSlices.length > 0) {
    lines.push(`extreme slices (per-game R1/R2 + real intent/script events; missing explicit):`)
    for (const slice of result.extremeSlices.slice(0, maxExtreme)) {
      const g = slice.group
      lines.push(`- card=${g.keyCardDefId} seen=${g.seen} layer=${g.layer} branch=${g.branch ?? "(no-branch)"} metric=${slice.metricId} dev=${slice.deviation.toFixed(3)}`)
      for (const cell of slice.cells) {
        const r1 = cell.r1.status === "measured" && cell.r1.value !== null ? cell.r1.value.toFixed(3) : `missing(${cell.r1.reason ?? "no-value"})`
        const r2 = cell.r2.status === "measured" && cell.r2.value !== null ? cell.r2.value.toFixed(3) : `missing(${cell.r2.reason ?? "no-value"})`
        const intent = cell.intentTransition === null
          ? "intent=missing"
          : `intent=${cell.intentTransition.from ?? "?"}->${cell.intentTransition.to ?? "?"}`
            + ` via=${cell.intentTransition.transition ?? "?"} actions=${cell.intentTransition.actions ?? "?"}`
        const script = cell.scriptEvent === null ? "script=missing" : `script=${cell.scriptEvent.event} step=${cell.scriptEvent.step ?? "?"}`
        const outcome = cell.outcome.score === null ? "outcome=missing" : `winner=${cell.outcome.winner === null ? "draw" : cell.outcome.winner} score=${cell.outcome.score.toFixed(1)}`
        lines.push(
          `    ${cell.runDirLabel}/${cell.gameDir} side=${cell.planSide} r1=${r1} r2=${r2} ${intent} ${script} ${outcome}`
          + (cell.missingReasons.length > 0 ? ` why=${cell.missingReasons.join(";")}` : ""),
        )
      }
    }
  }
  for (const note of result.notes) lines.push(`note: ${note}`)
  return `${lines.join("\n")}\n`
}

// ── loader 的一行接入口 ────────────────────────────────────────────────

/**
 * `bridge` 的输入：全部是 loader 已经核实过的产物（**不重复校验、不重新装载**）。
 *
 * - `rows`：`joinV3Slices` 的输出（含逐层 intent/script 与缺失原因）；
 * - `records`：已核 `PlanMetricGameRecord[]`（自带 `outcome: 0 | 0.5 | 1`，
 *   与 `runDir` / `gameDir` / `planSide` —— 终局因此不需要再传一遍）；
 * - `metrics`：同批冻结指标定义（布尔口径由定义的类型决定）；
 * - `publicEvents`：`V3PublicEventCondition[]`；只取 `own-key-card-seen-r1`
 *   （`subject = "<runDir>/<gameDir>:<defId>"`）作为关键牌三态来源。
 */
export interface V3ConditionalBridgeInput {
  readonly rows: readonly V3SliceJoinRow[]
  readonly records: readonly PlanMetricGameRecord[]
  readonly metrics: readonly PlanMetricV1[]
  readonly publicEvents: readonly {
    readonly kind: string
    readonly subject: string
    readonly status: "true" | "false" | "unknown"
    readonly observationComplete: boolean
  }[]
  /** 已审核目录（规范化路径）→ 短标签的权威映射；缺省按路径末段推导。 */
  readonly groupLabelByDir?: ReadonlyMap<string, string>
  readonly limits?: V3ConditionalMetricsInput["limits"]
}

function canonicalDirOf(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "")
  return normalized.length === 0 && path.length > 0 ? "/" : normalized
}

/** `subject` 解析结果（`<runDir>/<gameDir>:<defId>`；兼容 `\` 与 `/` 分隔符） */
function parseSubject(subject: string): { runDir: string; gameDir: string; keyCardDefId: number } | null {
  const colon = subject.lastIndexOf(":")
  if (colon <= 0) return null
  const defId = Number(subject.slice(colon + 1))
  if (!Number.isSafeInteger(defId)) return null
  const path = subject.slice(0, colon).replaceAll("\\", "/")
  const slash = path.lastIndexOf("/")
  if (slash <= 0 || slash === path.length - 1) return null
  return { runDir: path.slice(0, slash), gameDir: path.slice(slash + 1), keyCardDefId: defId }
}

const basenameOf = (path: string): string => canonicalDirOf(path).split("/").filter(Boolean).pop() ?? path

/**
 * 一行接线：把 loader 的四个产物接成条件统计，再渲染成可直接追加的文本。
 *
 * 关键判据（都是这一层必须做的，否则统计会串）：
 * 1. **runDir 身份以 records 中的真实目录为准**（优先走 `groupLabelByDir` 映射，
 *    否则按归一后路径末段取标签）。只有真实目录参与重名检查；事件若带完整路径，
 *    必须指向同标签对应的同一真实目录，否则抛错拒绝误连。
 * 2. **终局取自 records 的 `outcome`**（0 = 候选负 / 0.5 = 平 / 1 = 候选胜），按
 *    `planSide` 折回 winner，再交给 0.5 记分口径；不另传终局表。
 * 3. **无关键牌时按实际 branch 单独成组**：`keyCardDefId = null`，不虚造牌 id、
 *    也不把「没有关键牌」写成 `unknown` 三态。
 * 4. **切片每侧最多 2 条**，且每个组只取一个指标（不把不相干指标的样本堆进来）。
 */
export function bridge(input: V3ConditionalBridgeInput): {
  result: V3ConditionalMetricsResult
  section: string
} {
  const resolveLabel = (rawDir: string): { canon: string; label: string } => {
    const canon = canonicalDirOf(rawDir)
    const label = input.groupLabelByDir?.get(canon) ?? basenameOf(canon)
    return { canon, label }
  }

  // ── runDir 身份：仅以真实目录参与重名检查（混用 `/` 与 `\` 视作同一目录）──
  const realDirsByLabel = new Map<string, Set<string>>()
  const noteRealDir = (label: string, canon: string): void => {
    const bucket = realDirsByLabel.get(label) ?? new Set<string>()
    bucket.add(canon)
    realDirsByLabel.set(label, bucket)
  }
  for (const record of input.records) {
    const { canon, label } = resolveLabel(record.runDir)
    noteRealDir(label, canon)
  }
  for (const [label, dirs] of realDirsByLabel) {
    if (dirs.size > 1) {
      throw new Error(
        `bridge: run 目录 basename 重名（${label} ← ${[...dirs].join(" | ")}）——`
        + "join 行只有 basename，重名会把不同组误连；请改用唯一目录名或先分组再分别调用",
      )
    }
  }

  // 校验事件中的目录身份：短标签直接匹配；完整路径必须命中同标签对应的唯一真实目录
  const eventDirsByLabel = new Map<string, Set<string>>()
  for (const event of input.publicEvents) {
    const parsed = parseSubject(event.subject)
    if (parsed === null) continue
    const { canon: eventCanon, label: eventLabel } = resolveLabel(parsed.runDir)
    const realDirs = realDirsByLabel.get(eventLabel)
    if (realDirs !== undefined) {
      if (eventCanon !== eventLabel && !realDirs.has(eventCanon)) {
        throw new Error(
          `bridge: run 目录 basename 重名（${eventLabel} ← ${[...realDirs, eventCanon].join(" | ")}）——`
          + "事件路径与记录目录不一致，拒绝误连",
        )
      }
      continue
    }
    if (eventCanon !== eventLabel) {
      const bucket = eventDirsByLabel.get(eventLabel) ?? new Set<string>()
      bucket.add(eventCanon)
      eventDirsByLabel.set(eventLabel, bucket)
    }
  }
  for (const [label, dirs] of eventDirsByLabel) {
    if (dirs.size > 1) {
      throw new Error(
        `bridge: run 目录 basename 重名（${label} ← ${[...dirs].join(" | ")}）——`
        + "事件目录不唯一，拒绝误连",
      )
    }
  }

  // ── 终局：records 自带 outcome（0 | 0.5 | 1，候选视角）──
  const outcomes = new Map<string, V3ConditionalOutcome>()
  for (const record of input.records) {
    const { label } = resolveLabel(record.runDir)
    const key = gameKey(label, record.gameDir, record.planSide)
    if (outcomes.has(key)) continue
    const winner: 0 | 1 | null = record.outcome === 0.5
      ? null
      : record.outcome === 1
        ? record.planSide
        : (1 - record.planSide) as 0 | 1
    outcomes.set(key, {
      runDirLabel: label,
      gameDir: record.gameDir,
      planSide: record.planSide,
      winner,
    })
  }

  // ── 关键牌观测：publicEvents(seen) × join 行的**逐层**读数 ──
  const layersByGame = new Map<string, Set<PlanExprLayerKey>>()
  const branchByGameLayer = new Map<string, string | null>()
  for (const row of input.rows) {
    const key = gameKey(row.runDirLabel, row.gameDir, row.planSide)
    const layers = layersByGame.get(key) ?? new Set<PlanExprLayerKey>()
    layers.add(row.layer)
    layersByGame.set(key, layers)
    // 分支只认该层自己的真实转移（`intentTransition.to`）；无读数 ⇒ null 桶
    const branch = row.intentTransition?.to ?? null
    branchByGameLayer.set(`${key}|${row.layer}`, branch)
  }
  const seenEvents = input.publicEvents.filter((event) => event.kind === "own-key-card-seen-r1")
  const observations: V3KeyCardObservation[] = []
  for (const event of seenEvents) {
    const parsed = parseSubject(event.subject)
    if (parsed === null) continue
    const { label } = resolveLabel(parsed.runDir)
    for (const planSide of [0, 1] as const) {
      const key = gameKey(label, parsed.gameDir, planSide)
      const layers = layersByGame.get(key)
      if (layers === undefined) continue
      for (const layer of layers) {
        observations.push({
          runDirLabel: label,
          gameDir: parsed.gameDir,
          planSide,
          keyCardDefId: parsed.keyCardDefId,
          seen: event.status,
          observationComplete: event.observationComplete,
          layer,
          branch: branchByGameLayer.get(`${key}|${layer}`) ?? null,
        })
      }
    }
  }
  // 无关键牌（没有 seen 事件）⇒ 按实际 branch 单独成组：每 (局, 层) 一条 null-card 观测
  if (seenEvents.length === 0) {
    for (const [key, layers] of layersByGame) {
      const [label, gameDir, planSideRaw] = key.split("|") as [string, string, string]
      const planSide = planSideRaw === "1" ? 1 : 0
      for (const layer of layers) {
        observations.push({
          runDirLabel: label,
          gameDir,
          planSide,
          keyCardDefId: null,
          seen: "unknown",
          observationComplete: false,
          layer,
          branch: branchByGameLayer.get(`${key}|${layer}`) ?? null,
        })
      }
    }
  }

  const result = computeV3ConditionalMetrics({
    join: input.rows,
    metrics: input.metrics,
    keyCardObservations: observations,
    outcomes: [...outcomes.values()],
    ...(input.limits !== undefined ? { limits: input.limits } : {}),
  })

  // 每侧最多 2 条切片；每组只保留一个指标（不堆不相干指标的样本）
  const seenGroups = new Set<string>()
  const trimmed = result.extremeSlices
    .filter((slice) => {
      const key = `${slice.group.keyCardDefId ?? "none"}|${slice.group.seen}|${slice.group.layer}|${slice.group.branch ?? ""}`
      if (seenGroups.has(key)) return false
      seenGroups.add(key)
      return true
    })
    .map((slice) => ({
      ...slice,
      cells: perSideCap(slice.cells, 2),
    }))
    .filter((slice) => slice.cells.length > 0)

  return {
    result: { ...result, extremeSlices: trimmed },
    section: formatV3ConditionalMetricsSection({ ...result, extremeSlices: trimmed }),
  }
}

/** 每侧（planSide 0 / 1）最多保留 `perSide` 条切片 */
function perSideCap(
  cells: readonly V3ConditionalExtremeCell[],
  perSide: number,
): V3ConditionalExtremeCell[] {
  const counts = new Map<0 | 1, number>()
  const out: V3ConditionalExtremeCell[] = []
  for (const cell of cells) {
    const count = counts.get(cell.planSide) ?? 0
    if (count >= perSide) continue
    counts.set(cell.planSide, count + 1)
    out.push(cell)
  }
  return out
}
