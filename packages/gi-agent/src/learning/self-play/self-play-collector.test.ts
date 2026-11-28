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

import { expect, test } from "vitest"
import {
  buildSampleRecords,
  computeCreditDecay,
  type PendingSample,
} from "./self-play-collector.js"

// ── 归因 W4.1 — credit decay 回归 ──
//
// 修复前：`distFromEnd = 1 - sample.turn / maxTurn`，而 `sample.turn` 来自
// `digest.turn` = core 的 `state.currentTurn`（类型 `0 | 1`，是**行动方侧别**
// 而不是回合计数）⇒ `maxTurn` 恒为 1，credit 退化成侧别偏置
// （side 0 → exp(-1.5) ≈ 0.223，side 1 → 1.0），且**同一侧内所有样本权重恒等**
// （毫无"距终局远近"的区分）。这些测试钉住修复后的口径：credit 只是
// 「整局行动序数 / 整局样本数」的函数，与侧别无关。

function sample(ordinal: number, round: number, turn: number): PendingSample {
  return {
    round,
    turn,
    ordinal,
    actionCase: "useSkill",
    features: [0],
  }
}

test("computeCreditDecay: 序数越靠后权重越高，末日行动 = 1", () => {
  const total = 5
  // ordinal 4 = 整局最后一次行动 ⇒ distFromEnd = 0 ⇒ credit = 1
  expect(computeCreditDecay(4, total)).toBeCloseTo(1, 12)
  // ordinal 0 = 开局第一次行动 ⇒ distFromEnd = 1 ⇒ credit = exp(-1.5)
  expect(computeCreditDecay(0, total)).toBeCloseTo(Math.exp(-1.5), 12)
  // 中点：ordinal 2 ⇒ distFromEnd = 0.5 ⇒ exp(-0.75)
  expect(computeCreditDecay(2, total)).toBeCloseTo(Math.exp(-0.75), 12)
  // 单调递增
  const credits = [0, 1, 2, 3, 4].map((o) => computeCreditDecay(o, total))
  for (let i = 1; i < credits.length; i++) {
    expect(credits[i]).toBeGreaterThan(credits[i - 1])
  }
})

test("computeCreditDecay: 边界（单样本 / 空局 / 越界 / 非有限值）不产生 NaN", () => {
  expect(computeCreditDecay(0, 1)).toBe(1)
  expect(computeCreditDecay(0, 0)).toBe(1)
  expect(computeCreditDecay(99, 5)).toBeCloseTo(1, 12)
  expect(computeCreditDecay(-3, 5)).toBeCloseTo(Math.exp(-1.5), 12)
  expect(computeCreditDecay(Number.NaN, 5)).toBe(1)
})

test("buildSampleRecords: credit 按整局行动序数衰减，不再退化成侧别偏置", () => {
  // 双方交错行动，round 2（避开 R1 penalty，隔离 credit）：
  //   side 0 → ordinal 0, 2   side 1 → ordinal 1, 3   共 4 个样本
  const records = buildSampleRecords({
    gameId: "g1",
    winner: 0,
    sides: [
      { side: 0, samples: [sample(0, 2, 0), sample(2, 2, 0)] },
      { side: 1, samples: [sample(1, 2, 1), sample(3, 2, 1)] },
    ],
    source: "self_play",
  })

  expect(records).toHaveLength(4)
  // records 按 args.sides 顺序追加：前两条 side 0，后两条 side 1。
  const s0a = records[0]!
  const s0b = records[1]!
  const s1a = records[2]!
  const s1b = records[3]!
  expect(s0a.player).toBe(0)
  expect(s1a.player).toBe(1)

  // 修复后的期望值（roleFactor：赢家 side 0 = 1.0，输家 side 1 = 0.8；
  // r1Penalty = 1；权重四舍五入到 1e-3）：
  //   ordinal 0 → dist 1.000 → 0.2231 × 1.0 = 0.223
  //   ordinal 2 → dist 0.333 → 0.6065 × 1.0 = 0.607
  //   ordinal 1 → dist 0.667 → 0.3679 × 0.8 = 0.294
  //   ordinal 3 → dist 0.000 → 1.0000 × 0.8 = 0.800
  expect(s0a.weight).toBeCloseTo(0.223, 2)
  expect(s0b.weight).toBeCloseTo(0.607, 2)
  expect(s1a.weight).toBeCloseTo(0.294, 2)
  expect(s1b.weight).toBeCloseTo(0.8, 2)

  // 回归核心：修复前 `maxTurn` 恒为 1 ⇒ 同一侧内权重恒等
  // （side 0 全 0.223、side 1 全 0.8）。修复后同侧内必须随序数递增。
  expect(s0b.weight!).toBeGreaterThan(s0a.weight!)
  expect(s1b.weight!).toBeGreaterThan(s1a.weight!)

  // credit 与 side 解耦：同序数在不同 side 上必须得到同一 credit
  // （此处用权重反推 credit，容差吸收 1e-3 舍入与 roleFactor）。
  expect(s0b.weight! / 1.0).toBeCloseTo(computeCreditDecay(2, 4), 2)
  expect(s1b.weight! / 0.8).toBeCloseTo(computeCreditDecay(3, 4), 2)
})

test("buildSampleRecords: winner=null 不产出样本（口径不变）", () => {
  expect(
    buildSampleRecords({
      gameId: "g1",
      winner: null,
      sides: [{ side: 0, samples: [sample(0, 1, 0)] }],
      source: "self_play",
    }),
  ).toEqual([])
})
