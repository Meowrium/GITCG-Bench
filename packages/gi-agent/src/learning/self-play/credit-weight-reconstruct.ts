// Copyright (C) 2026 Meowrium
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
 * 归因 W4.1 — 旧 credit-decay 权重的**一次性 backfill**核心（纯函数，无 IO）。
 *
 * 背景
 * ----
 * `self-play-collector.ts` 的 `buildSampleRecords` 早期版本把 credit decay 的
 * "距终局距离"错算成 `1 - sample.turn / maxTurn`，而 `sample.turn` 是 core 的
 * `state.currentTurn`（`0 | 1` 行动方侧别），于是 `maxTurn` 恒为 1、credit 退化成
 * 侧别常数（side 0 → exp(-1.5) ≈ 0.223，side 1 → 1.0）。修复后 credit 用
 * per-game 行动序数 `ordinal`：
 *
 *     distFromEnd = clamp(1 - ordinal / (totalActions - 1), 0, 1)
 *     credit      = exp(-distFromEnd * 1.5)
 *     weight      = clamp(credit * r1Penalty * roleFactor, 0.2, 1.5)
 *
 * 但 `ordinal` **没有落库**（`SampleRecord` 里没有这一列）——所以已落库的旧权重
 * 只能靠**重建整局行动序列**来修。本模块就是这个权重重建器。
 *
 * 为什么可以重建
 * --------------
 * 1. 落库顺序 = `buildSampleRecords` 的记录顺序 = **先整块 side 0、再整块 side 1**
 *    （`for (const side of args.sides)`），**不是**真实交错顺序
 *    ⇒ `(gameId, rowid)` 推不出 ordinal，直接照 rowid 编号是错的。
 * 2. 但每一侧**块内**的顺序就是该侧行动的时间顺序，且两侧都是完整落库的。
 * 3. 引擎的行动阶段推进规则是确定的（`packages/core/src/game.ts` actionPhase）：
 *    - 一次行动后 `if (!actionInfo.fast) switchTurn()` ⇒ **快速行动不改变行动权**，
 *      慢行动换手；
 *    - 轮到的一方若已 `declaredEnd`（或 `skipNextTurn`）则直接换手，**不产生样本**。
 *    ⇒ 只要知道每一行行动的 `fast` 位与回合起始方，整局交错顺序就唯一确定。
 * 4. `fast` 位**已经落库**：`state_observation.candidate_actions[selected_action_index].is_fast`
 *    （V30 Stage 3 的 StateObservation，schema v2 起就在）。
 * 5. 回合起始方：第 1 回合是自由位（1 bit）；第 r+1 回合 = 第 r 回合**先宣布结束**的
 *    一方（引擎：最后一个 declareEnd 是慢行动 → switchTurn → 落到先结束者）。
 *    第 1 回合的自由位用两个**独立判据**定：
 *      a. `meta.opponent_declared_end` 一致性（首要判据，见下）；
 *      b. StateObservation schema ≥3 的 `is_first_player`；或开局对手视角
 *         "未行动"（pristine）启发式（并列时的 tiebreak）。
 *
 * 首要判据（opponent_declared_end）
 * -------------------------------
 * 每个样本都记录了「这个时点对手是否已宣布结束」。给定候选交错，
 * 我们能机械推出同一回合内对手的 declareEnd 是否已经发生 ⇒ 与落库值逐一比对。
 * 两个候选（R1 起始方 0/1）里通常**只有一个零失配**。这既是判定依据，
 * 也是整个重建的验收口径。
 *
 * 实测验收（`pnpm exec gnx ...` 见 `output/_w41-credit-backfill/`）：
 * 用**修复后**的 collector 现采 11 局 / 171 局，把落库权重（= 真实 ordinal 的
 * 正确权重）与本文重建出的权重逐行比对，**全部逐行相等**。
 */

import { computeCreditDecay } from "./self-play-collector.js"

// ─────────────────────────────────────────────────────────────────────────────
// 权重公式（与 buildSampleRecords 严格同源）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 归因 W4.1 — `buildSampleRecords` 里 weight 公式的**镜像常量**。
 *
 * ⚠️ 保持同步：credit 直接复用 collector 导出的 `computeCreditDecay`（同源，
 * 不复制）。但 `r1Penalty` / `roleFactor` / `clamp` 在 collector 里是
 * `buildSampleRecords` 的**函数体内联**表达式、未导出，故此处按值镜像。
 * 一旦 collector 改动这三个量，本文件的镜像必须同步（单测
 * `credit-weight-reconstruct.test.ts` 用真实 `buildSampleRecords` 逐值对齐钉住）。
 */
export const WEIGHT_FORMULA = {
  /** round === 1 ⇒ 0.6（硬币/先手运气主导，降权） */
  r1Penalty: 0.6,
  /** 赢家角色因子 */
  winnerRoleFactor: 1.0,
  /** 输家角色因子 */
  loserRoleFactor: 0.8,
  /** 下界（旧数据里大量样本被夹到这里） */
  floor: 0.2,
  /** 上界 */
  ceil: 1.5,
  /** 落库前的四舍五入位数（1e-3） */
  precision: 1000,
} as const

/** `buildSampleRecords` 的 `clamp` 镜像。 */
export function clampWeight(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

/**
 * 按修复后的公式重算单个样本的权重（与 `buildSampleRecords` 逐值一致）。
 *
 * `credit` 来自 collector 导出的 `computeCreditDecay`（严格同源）；
 * 其余因子镜像 `WEIGHT_FORMULA`。
 */
export function recomputeCreditWeight(args: {
  ordinal: number
  totalActions: number
  round: number
  isWinner: boolean
}): number {
  const roleFactor = args.isWinner
    ? WEIGHT_FORMULA.winnerRoleFactor
    : WEIGHT_FORMULA.loserRoleFactor
  const credit = computeCreditDecay(args.ordinal, args.totalActions)
  const r1Penalty = args.round === 1 ? WEIGHT_FORMULA.r1Penalty : 1.0
  const weight = clampWeight(
    credit * r1Penalty * roleFactor,
    WEIGHT_FORMULA.floor,
    WEIGHT_FORMULA.ceil,
  )
  return Math.round(weight * WEIGHT_FORMULA.precision) / WEIGHT_FORMULA.precision
}

// ─────────────────────────────────────────────────────────────────────────────
// 重建
// ─────────────────────────────────────────────────────────────────────────────

/** 重建一局所需的单行信息（由 `credit-weight-lake.ts` 从 SQLite 读出）。 */
export interface LakeSampleRow {
  /** `samples.id`（自增主键 = 物理落库顺序） */
  rowId: number
  side: 0 | 1
  round: number
  actionCase: string
  /** 该行动在引擎里是否快行动（`actionInfo.fast`），来自 state_observation */
  isFast: boolean
  /** `meta.opponent_declared_end`：此刻对手是否已宣布结束 */
  opponentDeclaredEnd: boolean
  /** `label === 1`（buildSampleRecords 把赢家侧样本标 1） */
  isWinner: boolean
  /** 落库的旧权重 */
  storedWeight: number
  /**
   * StateObservation schema ≥3 的 `is_first_player`：该样本的**行动方**是否
   * 为第 1 回合先手（collector 在 R1 锁存后整局同值）。旧 schema（v2）为 null。
   */
  isFirstPlayer: boolean | null
  /**
   * 该样本视角下"对手尚未行动"（仅两侧各自的第一行需要，其余为 null）。
   * 用于 `opponent_declared_end` 并列时的 tiebreak。
   */
  opponentPristine: boolean | null
}

/** R1 起始方是怎么定下来的。 */
export type StartSideResolution =
  /** 唯一无失配候选（首要判据） */
  | "declared-end"
  /** schema ≥3 的 is_first_player 直接给出 */
  | "first-player"
  /** 零失配并列，用"对手未行动"启发式 tiebreak */
  | "opponent-pristine"
  /** 零失配并列且 tiebreak 也给不出唯一答案 ⇒ 不写 */
  | "ambiguous"
  /** 两个候选都有失配（数据与模型不符） ⇒ 不写 */
  | "inconsistent"

export interface GameOrderReconstruction {
  /** 真实全局行动顺序（index = ordinal） */
  order: LakeSampleRow[]
  startSide: 0 | 1
  /** 两个候选（startSide 0/1）各自的 opponent_declared_end 失配数 */
  candidateMismatches: [number, number]
  resolution: StartSideResolution
  /** 结构自检发现的问题（非空 ⇒ 不写） */
  structuralIssues: string[]
  /** 是否可安全用于回写 */
  trusted: boolean
}

export interface GameBackfillUpdate {
  rowId: number
  ordinal: number
  from: number
  to: number
}

export interface GameBackfillPlan {
  reconstruction: GameOrderReconstruction
  updates: GameBackfillUpdate[]
  /** 重算后与落库值相同的行（幂等重跑时为全部） */
  unchanged: number
}

/** 按 (side, round) 分组，并保持行内既有顺序（= 物理落库顺序 = 该侧时间顺序）。 */
function groupBySideAndRound(rows: readonly LakeSampleRow[]): {
  rounds: number[]
  perSide: [Map<number, LakeSampleRow[]>, Map<number, LakeSampleRow[]>]
} {
  const rounds = new Set<number>()
  const perSide: [Map<number, LakeSampleRow[]>, Map<number, LakeSampleRow[]>] = [
    new Map(),
    new Map(),
  ]
  for (const row of rows) {
    rounds.add(row.round)
    const map = perSide[row.side]
    let bucket = map.get(row.round)
    if (!bucket) {
      bucket = []
      map.set(row.round, bucket)
    }
    bucket.push(row)
  }
  return { rounds: [...rounds].sort((a, b) => a - b), perSide }
}

/** 结构自检：每侧回合号单调不减；declareEnd 至多一次且必须是该侧该回合的最后一次行动。 */
export function checkRoundStructure(rows: readonly LakeSampleRow[]): string[] {
  const issues: string[] = []
  const { perSide } = groupBySideAndRound(rows)
  for (const side of [0, 1] as const) {
    let lastRound = -Infinity
    for (const row of rows) {
      if (row.side !== side) continue
      if (row.round < lastRound) {
        issues.push(`side ${side}: round ${row.round} 出现在 round ${lastRound} 之后`)
      }
      lastRound = row.round
    }
    for (const [round, bucket] of perSide[side]) {
      bucket.forEach((row, index) => {
        if (row.actionCase === "declareEnd" && index !== bucket.length - 1) {
          issues.push(
            `side ${side} round ${round}: declareEnd 之后仍有 ${bucket.length - 1 - index} 次行动`,
          )
        }
      })
    }
  }
  return issues
}

/**
 * 给定 R1 起始方，机械推出整局行动交错顺序。
 *
 * 规则（= 引擎 actionPhase 的确定性推进）：
 *   - 取当前行动方的下一次行动；`fast` ⇒ 仍归它，否则换手；
 *   - 当前方本回合已无行动 ⇒ 换手（引擎的 declaredEnd / skipNextTurn 空转分支）；
 *   - 下一回合的首手方 = 本回合**先宣布结束**的一方。
 */
function mergeGame(rows: readonly LakeSampleRow[], startSide: 0 | 1): LakeSampleRow[] {
  const { rounds, perSide } = groupBySideAndRound(rows)
  const order: LakeSampleRow[] = []
  let current: 0 | 1 = startSide
  for (const round of rounds) {
    const lists: [LakeSampleRow[], LakeSampleRow[]] = [
      perSide[0].get(round) ?? [],
      perSide[1].get(round) ?? [],
    ]
    const cursor: [number, number] = [0, 0]
    const segment: LakeSampleRow[] = []
    let guard = 0
    while (cursor[0] < lists[0].length || cursor[1] < lists[1].length) {
      if (++guard > 100000) {
        throw new Error("mergeGame: 回合内推进未收敛（数据异常）")
      }
      if (cursor[current] < lists[current].length) {
        const row = lists[current][cursor[current]++]!
        segment.push(row)
        order.push(row)
        current = row.isFast ? current : ((1 - current) as 0 | 1)
      } else {
        current = (1 - current) as 0 | 1
      }
    }
    // 引擎：本回合最后一个 declareEnd 是慢行动 ⇒ switchTurn ⇒ 下一回合首手 = 先结束者
    const firstEnder = segment.find((row) => row.actionCase === "declareEnd")
    if (firstEnder) current = firstEnder.side
  }
  return order
}

/** 候选交错与落库 `opponent_declared_end` 的失配数（0 = 自洽）。 */
export function scoreMerge(order: readonly LakeSampleRow[]): number {
  const declaredEndSeen: [Map<number, boolean>, Map<number, boolean>] = [new Map(), new Map()]
  let mismatches = 0
  for (const row of order) {
    const other = (1 - row.side) as 0 | 1
    const otherEnded = declaredEndSeen[other].get(row.round) === true
    if (otherEnded !== row.opponentDeclaredEnd) mismatches++
    if (row.actionCase === "declareEnd") declaredEndSeen[row.side].set(row.round, true)
  }
  return mismatches
}

/**
 * 重建一局的真实行动顺序。
 *
 * 判定顺序：
 *   1. 两个候选各算一次 `opponent_declared_end` 失配；唯一零失配者胜出。
 *   2. 并列（都 0）：优先用 `is_first_player`（schema ≥3）；否则用两侧首行的
 *      "对手未行动"启发式；仍并列 ⇒ `ambiguous`（不写）。
 *   3. 都不为 0 ⇒ `inconsistent`（不写）。
 * 任何情况下都附带结构自检；`trusted` 为 false 的局**不得**回写。
 */
export function reconstructGameOrder(rows: readonly LakeSampleRow[]): GameOrderReconstruction {
  if (rows.length === 0) {
    throw new Error("reconstructGameOrder: 空样本集")
  }
  const structuralIssues = checkRoundStructure(rows)
  const orders: [LakeSampleRow[], LakeSampleRow[]] = [
    mergeGame(rows, 0),
    mergeGame(rows, 1),
  ]
  const candidateMismatches: [number, number] = [
    scoreMerge(orders[0]),
    scoreMerge(orders[1]),
  ]

  const clean = ([0, 1] as const).filter((side) => candidateMismatches[side] === 0)
  let startSide: 0 | 1
  let resolution: StartSideResolution

  if (clean.length === 1) {
    startSide = clean[0]
    resolution = "declared-end"
  } else if (clean.length === 2) {
    // is_first_player：两侧首行的行动方谁被标为 R1 先手，谁就是起始方
    const firstPlayerFlags = ([0, 1] as const).map((side) => orders[side][0]!.isFirstPlayer)
    const flagged = ([0, 1] as const).filter((side) => firstPlayerFlags[side] === true)
    if (flagged.length === 1) {
      startSide = flagged[0]
      resolution = "first-player"
    } else {
      const pristine = ([0, 1] as const).map((side) => orders[side][0]!.opponentPristine === true)
      const pristineOnly = ([0, 1] as const).filter((side) => pristine[side])
      if (pristineOnly.length === 1) {
        startSide = pristineOnly[0]
        resolution = "opponent-pristine"
      } else {
        startSide = 0
        resolution = "ambiguous"
      }
    }
  } else {
    startSide = candidateMismatches[0] <= candidateMismatches[1] ? 0 : 1
    resolution = "inconsistent"
  }

  const order = orders[startSide]
  const trusted =
    structuralIssues.length === 0 &&
    (resolution === "declared-end" ||
      resolution === "first-player" ||
      resolution === "opponent-pristine")

  return { order, startSide, candidateMismatches, resolution, structuralIssues, trusted }
}

/** 重建一局并给出逐行 UPDATE 计划（不做任何 IO）。 */
export function planGameBackfill(rows: readonly LakeSampleRow[]): GameBackfillPlan {
  const reconstruction = reconstructGameOrder(rows)
  const totalActions = reconstruction.order.length
  const updates: GameBackfillUpdate[] = []
  let unchanged = 0
  reconstruction.order.forEach((row, ordinal) => {
    const to = recomputeCreditWeight({
      ordinal,
      totalActions,
      round: row.round,
      isWinner: row.isWinner,
    })
    if (to === row.storedWeight) {
      unchanged++
    } else {
      updates.push({ rowId: row.rowId, ordinal, from: row.storedWeight, to })
    }
  })
  return { reconstruction, updates, unchanged }
}

// ─────────────────────────────────────────────────────────────────────────────
// 旧权重形态诊断
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 按**修复前**的公式算一份"应有"的 buggy 权重，用来验证落库值确实是旧口径。
 *
 * 旧口径：`distFromEnd = 1 - turn / maxTurn`，`turn` = `state.currentTurn`
 * ∈ {0,1} = 行动方侧别 ⇒ `maxTurn` = 1 ⇒ side 0 → exp(-1.5)、side 1 → 1。
 */
export function buggyCreditWeight(args: {
  side: 0 | 1
  round: number
  isWinner: boolean
}): number {
  const maxTurn = 1
  const distFromEnd = clampWeight(1 - args.side / maxTurn, 0, 1)
  const credit = Math.exp(-distFromEnd * 1.5)
  const r1Penalty = args.round === 1 ? WEIGHT_FORMULA.r1Penalty : 1.0
  const roleFactor = args.isWinner
    ? WEIGHT_FORMULA.winnerRoleFactor
    : WEIGHT_FORMULA.loserRoleFactor
  const weight = clampWeight(
    credit * r1Penalty * roleFactor,
    WEIGHT_FORMULA.floor,
    WEIGHT_FORMULA.ceil,
  )
  return Math.round(weight * WEIGHT_FORMULA.precision) / WEIGHT_FORMULA.precision
}
