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
 * 端到端夹具：6 个状态 × 2 个参照，从 agreement 一路走到配对读数。
 *
 * 数据（`greedy` 与 `beam` 在同一 state 上都只选一个动作）：
 *
 * | 状态 | 谱系 | 被测动作 | greedy 预测 | beam 预测 |
 * |---|---|---|---|---|
 * | a1 | lin-a | k2 | k2（命中） | k1（未命中） |
 * | a2 | lin-a | k1 | k1（命中） | k3（未命中） |
 * | b1 | lin-b | k2 | k2（命中） | k3（未命中） |
 * | b2 | lin-b | k2 | k1（未命中） | k2（命中） |
 * | c1 | lin-c | k1 | k2（未命中） | k1（命中） |
 * | c2 | lin-c | k2 | k2（命中） | k1（未命中） |
 *
 * 手算：greedy 4/6，beam 2/6；谱系内（等权状态，权重都是 1）：
 * greedy A=1、B=0.5、C=0.5 ⇒ plan-macro = 2/3；beam A=0、B=0.5、C=0.5 ⇒ 1/3。
 *
 * 这个夹具只用于验证"装配链路正确"，不足以做分类：3 个谱系、6 个状态都远低于
 * 正式门槛，测试里也不允许据此断言 `closest-single-family`。
 */

import type {
  MetricsPointInput,
  ReferenceOutputInput,
  StateRecordInput,
} from "../metrics/types.js"

const ACTIONS = ["k1", "k2", "k3"] as const

interface Row {
  stateId: string
  lineageId: string
  gameId: string
  llm: string
  greedy: string
  beam: string
}

const ROWS: readonly Row[] = [
  { stateId: "a1", lineageId: "lin-a", gameId: "game-a1", llm: "k2", greedy: "k2", beam: "k1" },
  { stateId: "a2", lineageId: "lin-a", gameId: "game-a2", llm: "k1", greedy: "k1", beam: "k3" },
  { stateId: "b1", lineageId: "lin-b", gameId: "game-b1", llm: "k2", greedy: "k2", beam: "k3" },
  { stateId: "b2", lineageId: "lin-b", gameId: "game-b2", llm: "k2", greedy: "k1", beam: "k2" },
  { stateId: "c1", lineageId: "lin-c", gameId: "game-c1", llm: "k1", greedy: "k2", beam: "k1" },
  { stateId: "c2", lineageId: "lin-c", gameId: "game-c2", llm: "k2", greedy: "k2", beam: "k1" },
]

function stateRow(row: Row): StateRecordInput {
  return {
    stateId: row.stateId,
    lineageId: row.lineageId,
    planId: `plan-${row.lineageId}`,
    gameId: row.gameId,
    split: "validation",
    samplingWeight: 1,
    llmActionKey: row.llm,
    alignmentQuality: "exact",
    decisionSource: "rule-native",
    runtimeGate: "none",
    selectedForPrimary: true,
    legalActionKeys: [...ACTIONS],
  }
}

function predictionOf(
  row: Row,
  referenceFamily: string,
  implementationName: string,
  configHash: string,
  chosen: string,
): ReferenceOutputInput {
  const scores: Record<string, number> = {}
  for (const actionKey of ACTIONS) {
    scores[actionKey] = actionKey === chosen ? 0.9 : 0.1
  }
  return {
    stateId: row.stateId,
    referenceFamily,
    implementationName,
    configHash,
    searchSeed: 1,
    legalActionKeys: [...ACTIONS],
    eligibleActionKeys: [...ACTIONS],
    evaluatedActionKeys: [...ACTIONS],
    scores,
    referenceActionKey: chosen,
    tieActionKeys: [chosen],
    truncated: false,
    transitionErrors: [],
    crossDeterminizationErrors: [],
    implementationVersion: "test/1",
  }
}

/** 端到端夹具的点集。 */
export function endToEndPoints(): MetricsPointInput[] {
  const points: MetricsPointInput[] = []
  for (const row of ROWS) {
    points.push({
      state: stateRow(row),
      prediction: predictionOf(row, "greedy-public-value", "test-greedy", "cfg-greedy", row.greedy),
    })
    points.push({
      state: stateRow(row),
      prediction: predictionOf(
        row,
        "controlled-beam-public-value",
        "test-beam",
        "cfg-beam",
        row.beam,
      ),
    })
  }
  return points
}

/** 手算的逐状态命中（`参考键 → stateId → 0|1`）。 */
export const END_TO_END_EXPECTED = {
  greedyKey: "greedy-public-value|test-greedy|cfg-greedy",
  beamKey: "controlled-beam-public-value|test-beam|cfg-beam",
  stateCount: ROWS.length,
  hits: {
    "greedy-public-value|test-greedy|cfg-greedy": {
      a1: 1,
      a2: 1,
      b1: 1,
      b2: 0,
      c1: 0,
      c2: 1,
    } as Record<string, 0 | 1>,
    "controlled-beam-public-value|test-beam|cfg-beam": {
      a1: 0,
      a2: 0,
      b1: 0,
      b2: 1,
      c1: 1,
      c2: 0,
    } as Record<string, 0 | 1>,
  },
  planMacro: {
    "greedy-public-value|test-greedy|cfg-greedy": 2 / 3,
    "controlled-beam-public-value|test-beam|cfg-beam": 1 / 3,
  },
  stateMicro: {
    "greedy-public-value|test-greedy|cfg-greedy": 4 / 6,
    "controlled-beam-public-value|test-beam|cfg-beam": 2 / 6,
  },
} as const
