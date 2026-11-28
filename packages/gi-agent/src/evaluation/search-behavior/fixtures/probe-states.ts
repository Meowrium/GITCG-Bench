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
 * 探针夹具：P1 / P2 / P6 各给"通过"与"不通过"两套最小定义与观测。
 *
 * 这些定义本身满足各自的机检前置条件（P2 的最优动作确实在即时 Top-k 之外；
 * P6 有两个 PUCT 档位与三个搜索种子），所以能直接喂给评估函数。
 * 测试在需要"违规定义"时会现改字段，不在这里留半合法夹具。
 */

import type { P1Definition, P1Observation } from "../probes/p1-immediate-gain.js"
import type { P2Definition, P2Observation } from "../probes/p2-pruning.js"
import type { P6Definition, P6Observation } from "../probes/p6-budget-seed.js"

export const P1_IMMEDIATE = "act-immediate-gain"
export const P1_DELAYED = "act-delayed-gain"

/** P1 通过：浅层配置选即时收益动作，深层配置选延迟收益动作，与冻结预期一致。 */
export function p1PassingDefinition(): P1Definition {
  return {
    probeStateId: "probe-p1",
    immediateActionKey: P1_IMMEDIATE,
    delayedActionKey: P1_DELAYED,
    engineLegalityValidated: true,
    expectations: [
      { referenceConfigHash: "cfg-greedy-d1", expectedActionKey: P1_IMMEDIATE },
      { referenceConfigHash: "cfg-beam-d3", expectedActionKey: P1_DELAYED },
    ],
  }
}

export function p1PassingObservations(): P1Observation[] {
  return [
    { referenceConfigHash: "cfg-greedy-d1", observedActionKey: P1_IMMEDIATE },
    { referenceConfigHash: "cfg-beam-d3", observedActionKey: P1_DELAYED },
  ]
}

/** P1 不通过：深层配置实际选了即时收益动作。 */
export function p1FailingObservations(): P1Observation[] {
  return [
    { referenceConfigHash: "cfg-greedy-d1", observedActionKey: P1_IMMEDIATE },
    { referenceConfigHash: "cfg-beam-d3", observedActionKey: P1_IMMEDIATE },
  ]
}

export const P2_BEST = "act-best-but-late"
export const P2_FAST_1 = "act-fast-1"
export const P2_FAST_2 = "act-fast-2"

/** P2 定义：即时排名前 2 都不是真正最优动作，k = 2。 */
export function p2Definition(): P2Definition {
  return {
    probeStateId: "probe-p2",
    bestActionKey: P2_BEST,
    immediateRanking: [P2_FAST_1, P2_FAST_2, P2_BEST],
    k: 2,
    engineLegalityValidated: true,
    constructionParameters: { identityPruning: false },
    expectations: [
      {
        referenceConfigHash: "cfg-beam-w8",
        width: 8,
        expectedBestRetained: true,
        expectedSelectedActionKey: P2_BEST,
      },
      {
        referenceConfigHash: "cfg-beam-w1",
        width: 1,
        expectedBestRetained: false,
        expectedSelectedActionKey: P2_FAST_1,
      },
    ],
  }
}

export function p2PassingObservations(): P2Observation[] {
  return [
    {
      referenceConfigHash: "cfg-beam-w8",
      retainedRootActionKeys: [P2_FAST_1, P2_FAST_2, P2_BEST],
      selectedActionKey: P2_BEST,
    },
    {
      referenceConfigHash: "cfg-beam-w1",
      retainedRootActionKeys: [P2_FAST_1],
      selectedActionKey: P2_FAST_1,
    },
  ]
}

/** P2 不通过：窄配置声称保留集合缺失之外的"选中了最优"，与预期相反。 */
export function p2FailingObservations(): P2Observation[] {
  return [
    {
      referenceConfigHash: "cfg-beam-w8",
      retainedRootActionKeys: [P2_FAST_1, P2_FAST_2],
      selectedActionKey: P2_FAST_1,
    },
    {
      referenceConfigHash: "cfg-beam-w1",
      retainedRootActionKeys: [P2_FAST_1],
      selectedActionKey: P2_FAST_1,
    },
  ]
}

/** P2 缺少根保留集合 ⇒ inconclusive（不能断言被剪掉）。 */
export function p2MissingRetainedObservations(): P2Observation[] {
  return [
    {
      referenceConfigHash: "cfg-beam-w8",
      retainedRootActionKeys: null,
      selectedActionKey: P2_BEST,
    },
    {
      referenceConfigHash: "cfg-beam-w1",
      retainedRootActionKeys: [P2_FAST_1],
      selectedActionKey: P2_FAST_1,
    },
  ]
}

export const P6_SUBJECT = "act-subject"
export const P6_OTHER = "act-other"

/** P6 定义：2 个 PUCT 档位 × 3 个搜索 seed，固定根集合与确定化数。 */
export function p6Definition(): P6Definition {
  return {
    probeStateId: "probe-p6",
    referenceConfigHash: "cfg-ismcts-s128",
    subjectActionKey: P6_SUBJECT,
    puctLevels: [32, 128],
    searchSeeds: [11, 22, 33],
    rootRetainedActionKeys: [P6_SUBJECT, P6_OTHER],
    determinizations: 4,
    engineLegalityValidated: true,
    frozen: { minAgreement: 1, maxFlipRate: 0, expectedStableActionKey: P6_SUBJECT },
  }
}

/** P6 通过：全部格点都选被测动作，翻转率 0。 */
export function p6PassingObservation(): P6Observation {
  const cells = []
  for (const puct of [32, 128]) {
    for (const searchSeed of [11, 22, 33]) {
      cells.push({
        puct,
        searchSeed,
        selectedActionKey: P6_SUBJECT,
        visitReadout: { [P6_SUBJECT]: 100, [P6_OTHER]: 28 },
      })
    }
  }
  return { cells }
}

/** P6 不通过：高价档位上有一个 seed 翻转。 */
export function p6FlippingObservation(): P6Observation {
  return {
    cells: [
      { puct: 32, searchSeed: 11, selectedActionKey: P6_SUBJECT },
      { puct: 32, searchSeed: 22, selectedActionKey: P6_SUBJECT },
      { puct: 32, searchSeed: 33, selectedActionKey: P6_SUBJECT },
      { puct: 128, searchSeed: 11, selectedActionKey: P6_SUBJECT },
      { puct: 128, searchSeed: 22, selectedActionKey: P6_OTHER },
      { puct: 128, searchSeed: 33, selectedActionKey: P6_SUBJECT },
    ],
  }
}

/** P6 网格不完整：少了一个 seed 的格点 ⇒ inconclusive。 */
export function p6IncompleteObservation(): P6Observation {
  return {
    cells: [
      { puct: 32, searchSeed: 11, selectedActionKey: P6_SUBJECT },
      { puct: 32, searchSeed: 22, selectedActionKey: P6_SUBJECT },
      { puct: 128, searchSeed: 11, selectedActionKey: P6_SUBJECT },
    ],
  }
}
