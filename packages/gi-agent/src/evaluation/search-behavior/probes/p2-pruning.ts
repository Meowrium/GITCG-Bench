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
 * P2 剪枝陷阱（修订稿探针表第二行）。
 *
 * 构造：最优动作位于**即时评分 Top-k 之外**。冻结的条件性预测是"宽度足够、
 * 不做根剪枝的配置保留并选中它；宽度不足或按 k 剪枝的配置把它剪掉"。
 *
 * 硬要求：
 * - 必须比对**实际根保留集合**（`retainedRootActionKeys`），缺失即 inconclusive，
 *   不能用"选中了别的动作"倒推"被剪掉了"；
 * - 定义本身要先机检"最优动作确实在 top-k 之外"，否则这个探针不成立；
 * - 永久身份剪枝（按 actionKey/定义 ID 的固定白名单）会污染结论，构造参数里记录
 *   `identityPruning` 标记，报告时不得把它算作通用 Beam 行为。
 */

import { decideProbeStatus, probeEvidenceScope } from "./evaluate.js"
import { ProbeDefinitionError, type ProbeResultRecord } from "./types.js"

export interface P2ConfigExpectation {
  referenceConfigHash: string
  /** 该配置实际使用的 Beam 宽度 / 根宽度。 */
  width: number
  /** 期望该配置的根保留集合**是否**包含最优动作。 */
  expectedBestRetained: boolean
  /** 期望选中的动作；null 表示只要求"不选最优动作"，不指定具体动作。 */
  expectedSelectedActionKey: string | null
}

export interface P2Definition {
  probeStateId: string
  /** 即时评分 Top-k 之外的真正最优动作。 */
  bestActionKey: string
  /** 即时评分降序动作表（用于机检 best 在 top-k 之外）。 */
  immediateRanking: readonly string[]
  k: number
  expectations: readonly P2ConfigExpectation[]
  engineLegalityValidated: boolean
  run?: boolean
  constructionParameters?: Readonly<Record<string, unknown>>
}

export interface P2Observation {
  referenceConfigHash: string
  /** 实际根保留集合；缺失表示参照没有输出该读数。 */
  retainedRootActionKeys: readonly string[] | null
  selectedActionKey: string | null
}

function validateDefinition(definition: P2Definition): void {
  if (!Number.isInteger(definition.k) || definition.k < 1) {
    throw new ProbeDefinitionError("invalid-p2-definition", "P2: k must be a positive integer")
  }
  const position = definition.immediateRanking.indexOf(definition.bestActionKey)
  if (position < 0) {
    throw new ProbeDefinitionError(
      "invalid-p2-definition",
      "P2: bestActionKey missing from immediateRanking",
    )
  }
  if (position < definition.k) {
    throw new ProbeDefinitionError(
      "invalid-p2-definition",
      `P2: best action rank ${position} is inside immediate top-${definition.k}; not a pruning trap`,
    )
  }
  if (definition.expectations.length === 0) {
    throw new ProbeDefinitionError("invalid-p2-definition", "P2: no frozen expectations")
  }
  const seen = new Set<string>()
  for (const expectation of definition.expectations) {
    if (seen.has(expectation.referenceConfigHash)) {
      throw new ProbeDefinitionError(
        "invalid-p2-definition",
        `P2: duplicate expectation for ${expectation.referenceConfigHash}`,
      )
    }
    seen.add(expectation.referenceConfigHash)
  }
}

/** 评估 P2，每个冻结配置产出一条记录。 */
export function evaluateP2(
  definition: P2Definition,
  observations: readonly P2Observation[],
): ProbeResultRecord[] {
  validateDefinition(definition)
  const byConfig = new Map<string, P2Observation>()
  for (const observation of observations) {
    byConfig.set(observation.referenceConfigHash, observation)
  }
  const run = definition.run ?? true
  return definition.expectations.map((expectation) => {
    const observation = byConfig.get(expectation.referenceConfigHash)
    const retained = observation?.retainedRootActionKeys ?? null
    const selectedActionKey = observation?.selectedActionKey ?? null
    const hasObservation = retained !== null && selectedActionKey !== null
    const bestRetained = retained !== null && retained.includes(definition.bestActionKey)
    const retainedMatches = retained !== null && bestRetained === expectation.expectedBestRetained
    const selectionMatches =
      selectedActionKey !== null &&
      (expectation.expectedSelectedActionKey === null
        ? selectedActionKey !== definition.bestActionKey
        : selectedActionKey === expectation.expectedSelectedActionKey)
    const matched = hasObservation && retainedMatches && selectionMatches
    const decision = decideProbeStatus({
      run,
      engineLegalityValidated: definition.engineLegalityValidated,
      hasExpectation: true,
      cells: [
        {
          referenceConfigHash: expectation.referenceConfigHash,
          hasObservation,
          matched,
        },
      ],
    })
    return {
      ...probeEvidenceScope("P2"),
      probeStateId: definition.probeStateId,
      constructionParameters: {
        bestActionKey: definition.bestActionKey,
        immediateRanking: [...definition.immediateRanking],
        k: definition.k,
        width: expectation.width,
        identityPruning: definition.constructionParameters?.["identityPruning"] ?? null,
        ...definition.constructionParameters,
      },
      referenceConfigHash: expectation.referenceConfigHash,
      frozenExpectation: {
        expectedBestRetained: expectation.expectedBestRetained,
        expectedSelectedActionKey: expectation.expectedSelectedActionKey,
        bestActionKey: definition.bestActionKey,
        k: definition.k,
        width: expectation.width,
      },
      actualObservation: {
        retainedRootActionKeys: retained,
        bestRetained,
        selectedActionKey,
      },
      status: decision.status,
      inconclusiveReason: decision.reason,
    }
  })
}
