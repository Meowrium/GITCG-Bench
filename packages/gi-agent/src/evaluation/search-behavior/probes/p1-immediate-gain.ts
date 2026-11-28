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
 * P1 即时收益陷阱（修订稿探针表首行）。
 *
 * 构造：动作 A 立即得分略高但后续大损失，动作 B 延迟收益更高。冻结的条件性预测是
 * "浅层/单步配置选 A，深层配置选 B"。本模块只把该预测与**实际观测**比对，
 * 不声称"选 B ⇒ 做过深层搜索"：带风险项的单步估值同样可能选 B。
 *
 * P1 通过 = 被测行为与该冻结配置的条件性预测一致；不通过 = 至少一个配置偏离；
 * 缺观测/未校验合法性 = inconclusive / not-tested，都不是"通过"。
 */

import { decideProbeStatus, probeEvidenceScope } from "./evaluate.js"
import { ProbeDefinitionError, type ProbeResultRecord } from "./types.js"

export interface P1Expectation {
  referenceConfigHash: string
  /** 该冻结配置预期选择的动作（通常是 `immediateActionKey` 或 `delayedActionKey`）。 */
  expectedActionKey: string
}

export interface P1Definition {
  probeStateId: string
  /** 立即收益略高的动作。 */
  immediateActionKey: string
  /** 延迟收益更高的动作。 */
  delayedActionKey: string
  expectations: readonly P1Expectation[]
  engineLegalityValidated: boolean
  /** 探针是否实际执行；缺省 true。 */
  run?: boolean
  constructionParameters?: Readonly<Record<string, unknown>>
}

export interface P1Observation {
  referenceConfigHash: string
  observedActionKey: string | null
}

function validateDefinition(definition: P1Definition): void {
  if (definition.immediateActionKey === definition.delayedActionKey) {
    throw new ProbeDefinitionError(
      "invalid-p1-definition",
      "P1: immediate and delayed actions must be different",
    )
  }
  if (definition.expectations.length === 0) {
    throw new ProbeDefinitionError("invalid-p1-definition", "P1: no frozen expectations")
  }
  const seen = new Set<string>()
  for (const expectation of definition.expectations) {
    if (seen.has(expectation.referenceConfigHash)) {
      throw new ProbeDefinitionError(
        "invalid-p1-definition",
        `P1: duplicate expectation for ${expectation.referenceConfigHash}`,
      )
    }
    seen.add(expectation.referenceConfigHash)
    if (
      expectation.expectedActionKey !== definition.immediateActionKey &&
      expectation.expectedActionKey !== definition.delayedActionKey
    ) {
      throw new ProbeDefinitionError(
        "invalid-p1-definition",
        `P1: expectation for ${expectation.referenceConfigHash} points at neither trap action`,
      )
    }
  }
}

/** 评估 P1，每个冻结配置产出一条记录。 */
export function evaluateP1(
  definition: P1Definition,
  observations: readonly P1Observation[],
): ProbeResultRecord[] {
  validateDefinition(definition)
  const byConfig = new Map<string, P1Observation>()
  for (const observation of observations) {
    byConfig.set(observation.referenceConfigHash, observation)
  }
  const run = definition.run ?? true
  return definition.expectations.map((expectation) => {
    const observation = byConfig.get(expectation.referenceConfigHash)
    const observedActionKey = observation?.observedActionKey ?? null
    const hasObservation = observation !== undefined && observedActionKey !== null
    const matched = hasObservation && observedActionKey === expectation.expectedActionKey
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
      ...probeEvidenceScope("P1"),
      probeStateId: definition.probeStateId,
      constructionParameters: {
        immediateActionKey: definition.immediateActionKey,
        delayedActionKey: definition.delayedActionKey,
        ...definition.constructionParameters,
      },
      referenceConfigHash: expectation.referenceConfigHash,
      frozenExpectation: {
        expectedActionKey: expectation.expectedActionKey,
        immediateActionKey: definition.immediateActionKey,
        delayedActionKey: definition.delayedActionKey,
      },
      actualObservation: { observedActionKey },
      status: decision.status,
      inconclusiveReason: decision.reason,
    }
  })
}
