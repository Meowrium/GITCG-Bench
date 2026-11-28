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
 * 归因 W4.1 — credit-decay 权重 backfill 核心的回归。
 *
 * 两条主线：
 *   1. **公式同源**：`recomputeCreditWeight` 必须与 `buildSampleRecords`
 *      逐值一致（后者是唯一权威；本测试用真实的 buildSampleRecords 输出反查，
 *      一旦 collector 改了 r1Penalty / roleFactor / clamp，这里先红）。
 *   2. **重建正确性**：给定"快速行动不改变行动权 + 先宣布结束者下回合先手"的引擎规则
 *      造出的行动序列，`reconstructGameOrder` 必须还原出同一顺序；判定不唯一 /
 *      数据与模型不符时必须是 `trusted === false`（回填侧据此跳过，绝不猜）。
 */

import { describe, expect, test } from "vitest"
import { buildSampleRecords, type PendingSample } from "./self-play-collector.js"
import {
  buggyCreditWeight,
  checkRoundStructure,
  planGameBackfill,
  recomputeCreditWeight,
  reconstructGameOrder,
  WEIGHT_FORMULA,
  type LakeSampleRow,
} from "./credit-weight-reconstruct.js"

function pending(ordinal: number, round: number, turn: 0 | 1): PendingSample {
  return { round, turn, ordinal, actionCase: "useSkill", features: [0] }
}

describe("recomputeCreditWeight 与 buildSampleRecords 同源", () => {
  test("交错双方样本：逐行权重与 collector 输出完全一致", () => {
    const sides = [
      { side: 0 as const, samples: [pending(0, 2, 0), pending(2, 2, 0), pending(4, 1, 0)] },
      { side: 1 as const, samples: [pending(1, 2, 1), pending(3, 2, 1), pending(5, 1, 1)] },
    ]
    const records = buildSampleRecords({
      gameId: "g-sync",
      winner: 0,
      sides,
      source: "self_play",
    })
    // buildSampleRecords 的记录顺序 = 先整块 side 0、再整块 side 1（块内保持入参顺序）
    const flat = sides.flatMap((entry) =>
      entry.samples.map((sample) => ({ sample, side: entry.side })),
    )
    const totalActions = flat.length
    expect(records).toHaveLength(totalActions)
    flat.forEach(({ sample, side }, index) => {
      const record = records[index]!
      expect(record.player).toBe(side)
      expect(record.weight).toBe(
        recomputeCreditWeight({
          ordinal: sample.ordinal,
          totalActions,
          round: sample.round,
          isWinner: side === 0,
        }),
      )
    })
  })

  test("极端序数（0 / 末位 / 越界 / 非有限）不产生 NaN 且与 collector 边界一致", () => {
    expect(recomputeCreditWeight({ ordinal: 0, totalActions: 5, round: 2, isWinner: true })).toBe(
      Math.round(Math.exp(-1.5) * 1000) / 1000,
    )
    expect(recomputeCreditWeight({ ordinal: 4, totalActions: 5, round: 2, isWinner: true })).toBe(1)
    expect(
      recomputeCreditWeight({ ordinal: 99, totalActions: 5, round: 2, isWinner: true }),
    ).toBe(1)
    expect(
      recomputeCreditWeight({ ordinal: Number.NaN, totalActions: 5, round: 2, isWinner: true }),
    ).toBe(1)
    expect(recomputeCreditWeight({ ordinal: 0, totalActions: 1, round: 2, isWinner: true })).toBe(1)
    // 下界夹取：R1 输家 ordinal 0 → 0.223 × 0.6 × 0.8 = 0.107 → 0.2
    expect(recomputeCreditWeight({ ordinal: 0, totalActions: 9, round: 1, isWinner: false })).toBe(
      WEIGHT_FORMULA.floor,
    )
  })

  test("旧口径闭式解（诊断用）：side1 = 1.0 / side0 ≈ 0.223，R1 与角色因子照乘", () => {
    expect(buggyCreditWeight({ side: 1, round: 2, isWinner: true })).toBe(1)
    expect(buggyCreditWeight({ side: 1, round: 2, isWinner: false })).toBe(0.8)
    expect(buggyCreditWeight({ side: 1, round: 1, isWinner: true })).toBe(0.6)
    expect(buggyCreditWeight({ side: 1, round: 1, isWinner: false })).toBe(0.48)
    expect(buggyCreditWeight({ side: 0, round: 2, isWinner: true })).toBe(0.223)
    // 0.223 × 0.8 = 0.178 → 下界 0.2；R1 一律 0.2
    expect(buggyCreditWeight({ side: 0, round: 2, isWinner: false })).toBe(0.2)
    expect(buggyCreditWeight({ side: 0, round: 1, isWinner: true })).toBe(0.2)
  })
})

// ── 合成一局：按引擎规则生成"真实"行动序列，再摊成落库形态 ──

interface Step {
  side: 0 | 1
  round: number
  actionCase: string
  isFast: boolean
}

/**
 * 由真实序列摊出落库行：物理顺序 = 先整块 side 0、再整块 side 1
 * （与 `buildSampleRecords` 的记录顺序一致），`opponentDeclaredEnd` 按真实
 * 时序推出，权重用**正确**公式。
 */
function toLakeRows(spec: readonly Step[], winner: 0 | 1 = 0): LakeSampleRow[] {
  const declaredEndSeen: [Map<number, boolean>, Map<number, boolean>] = [new Map(), new Map()]
  const totalActions = spec.length
  const byOrdinal: LakeSampleRow[] = spec.map((step, ordinal) => {
    const other = (1 - step.side) as 0 | 1
    const row: LakeSampleRow = {
      rowId: ordinal + 1,
      side: step.side,
      round: step.round,
      actionCase: step.actionCase,
      isFast: step.isFast,
      opponentDeclaredEnd: declaredEndSeen[other].get(step.round) === true,
      isWinner: step.side === winner,
      storedWeight: recomputeCreditWeight({
        ordinal,
        totalActions,
        round: step.round,
        isWinner: step.side === winner,
      }),
      isFirstPlayer: null,
      opponentPristine: null,
    }
    if (step.actionCase === "declareEnd") declaredEndSeen[step.side].set(step.round, true)
    return row
  })
  // 落库物理顺序：side 0 块 + side 1 块，块内保持时间顺序
  const ordered = [...byOrdinal.filter((row) => row.side === 0), ...byOrdinal.filter((row) => row.side === 1)]
  return ordered.map((row, index) => ({ ...row, rowId: index + 1 }))
}

const ROUND_1: Step[] = [
  { side: 1, round: 1, actionCase: "useSkill", isFast: false },
  { side: 0, round: 1, actionCase: "playCard", isFast: true },
  { side: 0, round: 1, actionCase: "useSkill", isFast: false },
  { side: 1, round: 1, actionCase: "elementalTuning", isFast: true },
  { side: 1, round: 1, actionCase: "declareEnd", isFast: false },
  { side: 0, round: 1, actionCase: "useSkill", isFast: false },
  { side: 0, round: 1, actionCase: "declareEnd", isFast: false },
]

const ROUND_2: Step[] = [
  // 上一回合先宣布结束的是 side 1 ⇒ 本回合 side 1 先手
  { side: 1, round: 2, actionCase: "useSkill", isFast: false },
  { side: 0, round: 2, actionCase: "playCard", isFast: true },
  { side: 0, round: 2, actionCase: "playCard", isFast: true },
  { side: 0, round: 2, actionCase: "declareEnd", isFast: false },
  { side: 1, round: 2, actionCase: "useSkill", isFast: false },
  { side: 1, round: 2, actionCase: "declareEnd", isFast: false },
]

describe("reconstructGameOrder：重建真实行动序", () => {
  test("单回合：快速行动不改变行动权 + 先结束者下回合先手 ⇒ 顺序被唯一还原", () => {
    const rows = toLakeRows(ROUND_1)
    const result = reconstructGameOrder(rows)
    expect(result.trusted).toBe(true)
    expect(result.resolution).toBe("declared-end")
    // 还原出的顺序 = 真实序列的 (side, round, actionCase)
    expect(result.order.map((row) => [row.side, row.actionCase])).toEqual(
      ROUND_1.map((step) => [step.side, step.actionCase]),
    )
    expect(result.candidateMismatches).toEqual([expect.any(Number), expect.any(Number)])
  })

  test("跨回合：下一回合首手 = 上一回合先宣布结束的一方", () => {
    const rows = toLakeRows([...ROUND_1, ...ROUND_2])
    const result = reconstructGameOrder(rows)
    expect(result.trusted).toBe(true)
    expect(result.order.map((row) => [row.side, row.round, row.actionCase])).toEqual(
      [...ROUND_1, ...ROUND_2].map((step) => [step.side, step.round, step.actionCase]),
    )
  })

  test("planGameBackfill：改写行数 = 旧权重与正确权重不同的行数，且逐行 ordinal 正确", () => {
    const rows = toLakeRows([...ROUND_1, ...ROUND_2])
    // 把落库权重换成旧 buggy 值，模拟待回填的库
    const legacy = rows.map((row) => ({
      ...row,
      storedWeight: buggyCreditWeight({
        side: row.side,
        round: row.round,
        isWinner: row.isWinner,
      }),
    }))
    const plan = planGameBackfill(legacy)
    expect(plan.reconstruction.trusted).toBe(true)
    const ordinalByRow = new Map(plan.reconstruction.order.map((row, ordinal) => [row.rowId, ordinal]))
    for (const update of plan.updates) {
      expect(update.ordinal).toBe(ordinalByRow.get(update.rowId))
      const row = legacy.find((candidate) => candidate.rowId === update.rowId)!
      expect(update.to).toBe(
        recomputeCreditWeight({
          ordinal: update.ordinal,
          totalActions: legacy.length,
          round: row.round,
          isWinner: row.isWinner,
        }),
      )
    }
    // 幂等：用回填后的权重再跑一次 ⇒ 零变更
    const repaired = legacy.map((row) => {
      const update = plan.updates.find((candidate) => candidate.rowId === row.rowId)
      return update ? { ...row, storedWeight: update.to } : row
    })
    const second = planGameBackfill(repaired)
    expect(second.updates).toHaveLength(0)
    expect(second.unchanged).toBe(repaired.length)
  })

  test("并列：is_first_player 给出唯一解 ⇒ trusted（resolution = first-player）", () => {
    // 全快行动、无 declareEnd ⇒ 两个候选的 opponent_declared_end 都是全 false，首要判据并列
    const spec: Step[] = [
      { side: 1, round: 1, actionCase: "elementalTuning", isFast: true },
      { side: 0, round: 1, actionCase: "elementalTuning", isFast: true },
      { side: 1, round: 1, actionCase: "elementalTuning", isFast: true },
    ]
    const rows = toLakeRows(spec).map((row) => ({
      ...row,
      // collector 在 R1 锁存 firstPlayer 后整局同值 ⇒ 先手侧标记为 true
      isFirstPlayer: row.side === 1,
    }))
    const result = reconstructGameOrder(rows)
    expect(result.candidateMismatches).toEqual([0, 0])
    expect(result.resolution).toBe("first-player")
    expect(result.startSide).toBe(1)
    expect(result.trusted).toBe(true)
  })

  test("并列且无 first-player / pristine 证据 ⇒ ambiguous 且不 trusted", () => {
    const spec: Step[] = [
      { side: 1, round: 1, actionCase: "elementalTuning", isFast: true },
      { side: 0, round: 1, actionCase: "elementalTuning", isFast: true },
    ]
    const result = reconstructGameOrder(toLakeRows(spec))
    expect(result.resolution).toBe("ambiguous")
    expect(result.trusted).toBe(false)
  })

  test("数据与引擎模型不符 ⇒ inconsistent 且不 trusted", () => {
    // 慢行动后同一侧又行动，且没有任何 declareEnd 解释这次换手
    const spec: Step[] = [
      { side: 0, round: 1, actionCase: "useSkill", isFast: false },
      { side: 0, round: 1, actionCase: "useSkill", isFast: false },
      { side: 1, round: 1, actionCase: "useSkill", isFast: false },
    ]
    const rows = toLakeRows(spec)
    // 破坏 opponent_declared_end 与顺序的一致性：把中段标成"对手已结束"
    rows[1]!.opponentDeclaredEnd = true
    const result = reconstructGameOrder(rows)
    expect(result.resolution).toBe("inconsistent")
    expect(result.trusted).toBe(false)
  })
})

describe("checkRoundStructure", () => {
  test("declareEnd 之后仍有同侧行动 ⇒ 报结构问题", () => {
    const rows = toLakeRows([
      { side: 0, round: 1, actionCase: "declareEnd", isFast: false },
      { side: 0, round: 1, actionCase: "useSkill", isFast: false },
      { side: 1, round: 1, actionCase: "declareEnd", isFast: false },
    ])
    expect(checkRoundStructure(rows).length).toBeGreaterThan(0)
  })

  test("正常序列无结构问题", () => {
    expect(checkRoundStructure(toLakeRows([...ROUND_1, ...ROUND_2]))).toEqual([])
  })
})
