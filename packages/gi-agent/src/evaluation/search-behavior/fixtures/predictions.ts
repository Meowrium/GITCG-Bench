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
 * 参照输出夹具：覆盖六种在真实拼装中会出现的形态。
 *
 * 每个 state 的注释写明该 fixture 想钉住什么：
 * - `s-basic`：正常满覆盖；Random 用"全部并列"体现 chance-level 参照；
 * - `s-tie`：多项并列 ⇒ `exact-match` 记 0、`tie-aware-match` 记 1；
 * - `s-partial`：参照只求值了 2/3 候选 ⇒ 覆盖不足，必须排除而不是按 2 个算；
 * - `s-truncated`：ISMCTS 被墙钟截断 ⇒ 排除；
 * - `s-pruned`：被测动作被参照剪掉（不在 eligible）⇒ 记 0，不是排除。
 *
 * 夹具只提供输入，不预设 metrics 输出：输出在测试里现算。
 */

import type {
  MetricsPointInput,
  ReferenceOutputInput,
  StateRecordInput,
} from "../metrics/types.js"

export interface PredictionFixture {
  state: StateRecordInput
  predictions: ReferenceOutputInput[]
}

const K1 = "k1"
const K2 = "k2"
const K3 = "k3"

function state(overrides: Partial<StateRecordInput> & Pick<StateRecordInput, "stateId" | "lineageId" | "gameId" | "llmActionKey">): StateRecordInput {
  return {
    planId: `plan-${overrides.stateId}`,
    split: "validation",
    samplingWeight: 1,
    alignmentQuality: "exact",
    decisionSource: "rule-native",
    runtimeGate: "none",
    selectedForPrimary: true,
    ...overrides,
  }
}

function prediction(
  overrides: Partial<ReferenceOutputInput> &
    Pick<ReferenceOutputInput, "stateId" | "referenceFamily" | "implementationName" | "configHash">,
): ReferenceOutputInput {
  return {
    searchSeed: 1,
    legalActionKeys: [K1, K2, K3],
    eligibleActionKeys: [K1, K2, K3],
    evaluatedActionKeys: [K1, K2, K3],
    truncated: false,
    transitionErrors: [],
    crossDeterminizationErrors: [],
    implementationVersion: "test/1",
    ...overrides,
  }
}

/** 全部夹具点（state 与参照输出成对）。 */
export function predictionFixtures(): PredictionFixture[] {
  const basic = state({ stateId: "s-basic", lineageId: "lin-a", gameId: "game-a1", llmActionKey: K2 })
  const tie = state({ stateId: "s-tie", lineageId: "lin-a", gameId: "game-a1", llmActionKey: K1 })
  const partial = state({ stateId: "s-partial", lineageId: "lin-b", gameId: "game-b1", llmActionKey: K2 })
  const truncated = state({ stateId: "s-truncated", lineageId: "lin-b", gameId: "game-b1", llmActionKey: K1 })
  const pruned = state({ stateId: "s-pruned", lineageId: "lin-c", gameId: "game-c1", llmActionKey: K2 })

  return [
    {
      state: basic,
      predictions: [
        prediction({
          stateId: basic.stateId,
          referenceFamily: "greedy-public-value",
          implementationName: "test-greedy",
          configHash: "cfg-greedy",
          scores: { [K1]: 0.5, [K2]: 0.9, [K3]: 0.2 },
          referenceActionKey: K2,
          tieActionKeys: [K2],
        }),
        prediction({
          stateId: basic.stateId,
          referenceFamily: "controlled-beam-public-value",
          implementationName: "test-beam",
          configHash: "cfg-beam-w2",
          scores: { [K1]: 0.9, [K2]: 0.5, [K3]: 0.2 },
          referenceActionKey: K1,
          tieActionKeys: [K1],
          requestedBudget: { width: 2, depth: 2 },
        }),
        prediction({
          stateId: basic.stateId,
          referenceFamily: "uniform-random",
          implementationName: "test-random",
          configHash: "cfg-random",
          scores: undefined,
          tieActionKeys: [K1, K2, K3],
        }),
        prediction({
          stateId: basic.stateId,
          referenceFamily: "current-ismcts-short-rollout-puct-fixed-identity",
          implementationName: "test-ismcts",
          configHash: "cfg-ismcts-s128",
          scores: { [K1]: 0.6, [K2]: 0.8, [K3]: 0.3 },
          referenceActionKey: K2,
          tieActionKeys: [K2],
          requestedBudget: { simulations: 128, determinizations: 4 },
          rootRetainedActionKeys: [K1, K2, K3],
          visits: { rawVisitSum: { [K1]: 15, [K2]: 80, [K3]: 5 } },
        }),
      ],
    },
    {
      state: tie,
      predictions: [
        prediction({
          stateId: tie.stateId,
          referenceFamily: "greedy-public-value",
          implementationName: "test-greedy",
          configHash: "cfg-greedy",
          scores: { [K1]: 0.7, [K2]: 0.7, [K3]: 0.1 },
          referenceActionKey: K1,
          tieActionKeys: [K1, K2],
        }),
      ],
    },
    {
      state: partial,
      predictions: [
        prediction({
          stateId: partial.stateId,
          referenceFamily: "controlled-beam-public-value",
          implementationName: "test-beam",
          configHash: "cfg-beam-w1",
          evaluatedActionKeys: [K1, K2],
          scores: { [K1]: 0.9, [K2]: 0.4 },
          referenceActionKey: K1,
          tieActionKeys: [K1],
          scoreCoverage: 2 / 3,
        }),
      ],
    },
    {
      state: truncated,
      predictions: [
        prediction({
          stateId: truncated.stateId,
          referenceFamily: "current-ismcts-short-rollout-puct-fixed-identity",
          implementationName: "test-ismcts",
          configHash: "cfg-ismcts-truncated",
          legalActionKeys: [K1, K2],
          eligibleActionKeys: [K1, K2],
          evaluatedActionKeys: [K1],
          scores: { [K1]: 0.5 },
          tieActionKeys: [K1],
          truncated: true,
          truncatedReason: "time-budget-exceeded",
        }),
      ],
    },
    {
      state: pruned,
      predictions: [
        prediction({
          stateId: pruned.stateId,
          referenceFamily: "controlled-beam-public-value",
          implementationName: "test-beam",
          configHash: "cfg-beam-pruned",
          legalActionKeys: [K1, K2],
          eligibleActionKeys: [K1],
          evaluatedActionKeys: [K1],
          scores: { [K1]: 0.9 },
          referenceActionKey: K1,
          tieActionKeys: [K1],
        }),
      ],
    },
  ]
}

/** 拍平成 `MetricsPointInput[]`，便于批量跑 agreement。 */
export function predictionFixturePoints(): MetricsPointInput[] {
  return predictionFixtures().flatMap((fixture) =>
    fixture.predictions.map((entry) => ({ state: fixture.state, prediction: entry })),
  )
}
