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
 * 手算层级数据夹具：3 个谱系 × 2 个 game × 若干 state，权重刻意不对称。
 *
 * 用途：钉住两个估计量的**权重口径**。数据规模小到可以纸笔核对，
 * 且两个估计量给出不同答案，避免"两个公式写成同一个"也能通过测试。
 *
 * 手算过程（`ref-greedy` 的 agreement 值）：
 *
 * | 谱系 | game | state | 权重 | 值 |
 * |---|---|---|---|---|
 * | lin-a | game-a1 | a1s1 | 1 | 1 |
 * | lin-a | game-a1 | a1s2 | 3 | 0 |
 * | lin-a | game-a2 | a2s1 | 2 | 1 |
 * | lin-b | game-b1 | b1s1 | 1 | 0 |
 * | lin-b | game-b1 | b1s2 | 1 | 1 |
 * | lin-c | game-c1 | c1s1 | 1 | 1 |
 * | lin-c | game-c2 | c2s1 | 4 | 0 |
 * | lin-c | game-c2 | c2s2 | 1 | 1 |
 *
 * - 谱系内加权：A = (1·1 + 3·0 + 2·1)/6 = 3/6 = 0.5；
 *   B = (1·0 + 1·1)/2 = 0.5；C = (1·1 + 4·0 + 1·1)/6 = 2/6 = 1/3。
 * - plan-macro = (0.5 + 0.5 + 1/3)/3 = **4/9 ≈ 0.4444**。
 * - state-micro = (1+0+2+0+1+1+0+1)/(1+3+2+1+1+1+4+1) = 6/14 = **3/7 ≈ 0.4286**。
 *
 * `ref-beam` 取逐状态互补值（`1 - greedy`）：
 * - 谱系内：A = 0.5；B = 0.5；C = 4/6 = 2/3。
 * - plan-macro = (0.5 + 0.5 + 2/3)/3 = **5/9 ≈ 0.5556**；state-micro = 8/14 = **4/7 ≈ 0.5714**。
 */

import type { HierarchyRow } from "../statistics/types.js"

export interface HandComputedState {
  lineageId: string
  gameId: string
  stateId: string
  samplingWeight: number
  greedy: number
  beam: number
}

export const HAND_COMPUTED_STATES: readonly HandComputedState[] = [
  { lineageId: "lin-a", gameId: "game-a1", stateId: "a1s1", samplingWeight: 1, greedy: 1, beam: 0 },
  { lineageId: "lin-a", gameId: "game-a1", stateId: "a1s2", samplingWeight: 3, greedy: 0, beam: 1 },
  { lineageId: "lin-a", gameId: "game-a2", stateId: "a2s1", samplingWeight: 2, greedy: 1, beam: 0 },
  { lineageId: "lin-b", gameId: "game-b1", stateId: "b1s1", samplingWeight: 1, greedy: 0, beam: 1 },
  { lineageId: "lin-b", gameId: "game-b1", stateId: "b1s2", samplingWeight: 1, greedy: 1, beam: 0 },
  { lineageId: "lin-c", gameId: "game-c1", stateId: "c1s1", samplingWeight: 1, greedy: 1, beam: 0 },
  { lineageId: "lin-c", gameId: "game-c2", stateId: "c2s1", samplingWeight: 4, greedy: 0, beam: 1 },
  { lineageId: "lin-c", gameId: "game-c2", stateId: "c2s2", samplingWeight: 1, greedy: 1, beam: 0 },
]

/** 手算层级数据的完整夹具。 */
export interface HandComputedHierarchy {
  rows: HierarchyRow[]
  values: Record<string, number[]>
  expected: {
    planMacro: Record<string, number>
    stateMicro: Record<string, number>
    lineageValues: Record<string, { lineageId: string; value: number }[]>
    totalWeight: number
    weightedValueSum: Record<string, number>
  }
}

/** 参照键常量（与 metrics 侧 `referenceKeyOf` 同形状，便于直接拼装）。 */
export const GREEDY_KEY = "greedy-public-value|test-impl|cfg-greedy"
export const BEAM_KEY = "controlled-beam-public-value|test-impl|cfg-beam"

export function handComputedHierarchy(): HandComputedHierarchy {
  const rows: HierarchyRow[] = HAND_COMPUTED_STATES.map((state) => ({
    lineageId: state.lineageId,
    gameId: state.gameId,
    stateId: state.stateId,
    samplingWeight: state.samplingWeight,
    split: "validation",
  }))
  const values: Record<string, number[]> = {
    [GREEDY_KEY]: HAND_COMPUTED_STATES.map((state) => state.greedy),
    [BEAM_KEY]: HAND_COMPUTED_STATES.map((state) => state.beam),
  }
  return {
    rows,
    values,
    expected: {
      planMacro: { [GREEDY_KEY]: 4 / 9, [BEAM_KEY]: 5 / 9 },
      stateMicro: { [GREEDY_KEY]: 3 / 7, [BEAM_KEY]: 4 / 7 },
      lineageValues: {
        [GREEDY_KEY]: [
          { lineageId: "lin-a", value: 0.5 },
          { lineageId: "lin-b", value: 0.5 },
          { lineageId: "lin-c", value: 1 / 3 },
        ],
        [BEAM_KEY]: [
          { lineageId: "lin-a", value: 0.5 },
          { lineageId: "lin-b", value: 0.5 },
          { lineageId: "lin-c", value: 2 / 3 },
        ],
      },
      totalWeight: 14,
      weightedValueSum: { [GREEDY_KEY]: 6, [BEAM_KEY]: 8 },
    },
  }
}

/**
 * 单一谱系主导的夹具：`lin-big` 占 6 个状态、`lin-small` 只有 1 个。
 *
 * 用于"逐一排除谱系后结论改变"的敏感性测试：state-micro 里 `lin-big` 会把
 * 均值拉向自己，plan-macro 里两个谱系等权；排除 `lin-big` 会显著改变读数。
 */
export interface DominantLineageFixture {
  rows: HierarchyRow[]
  values: Record<string, number[]>
}

export function dominantLineageFixture(): DominantLineageFixture {
  const rows: HierarchyRow[] = []
  const values: Record<string, number[]> = { "greedy-public-value|test-impl|cfg-greedy": [] }
  const greedy: number[] = values["greedy-public-value|test-impl|cfg-greedy"]!
  let index = 0
  for (const lineageId of ["lin-big", "lin-small"]) {
    const states = lineageId === "lin-big" ? 6 : 1
    for (let i = 0; i < states; i++) {
      rows.push({
        lineageId,
        gameId: `${lineageId}-g${i % 2}`,
        stateId: `${lineageId}-s${index}`,
        samplingWeight: 1,
        split: "test",
      })
      greedy.push(lineageId === "lin-big" ? 1 : 0)
      index += 1
    }
  }
  return { rows, values }
}
