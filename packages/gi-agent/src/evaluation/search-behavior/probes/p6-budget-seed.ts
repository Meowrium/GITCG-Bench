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
 * P6 搜索预算与搜索种子（修订稿探针表末行、DECISION.md §12）。
 *
 * 构造：在**固定根保留集合与固定确定化集合**上，改变 ISMCTS 的 PUCT 次数并重复
 * 预定的搜索 seed；观测被测动作与参照的一致率、动作翻转率和方差。
 *
 * 冻结下限（机检，不靠人工）：至少两个 PUCT 档位、至少三个搜索 seed。
 * 冻结预期：`agreement ≥ minAgreement`、`flipRate ≤ maxFlipRate`，
 * 可选 `expectedStableActionKey`（要求所有格点都选它）。
 *
 * visit/Q 只出现在 `actualObservation.diagnostics` 里，标 `diagnostic-only`：
 * 它们描述参照自身，不参与四态判定，也不能证明被测计划有 visit/Q。
 */

import { decideProbeStatus, probeEvidenceScope } from "./evaluate.js"
import { ProbeDefinitionError, type ProbeResultRecord } from "./types.js"

export interface P6FrozenExpectation {
  /** 全部格点上"参照选中被测动作"的最低比例。 */
  minAgreement: number
  /** 动作翻转率上限（`1 - 多数类占比`）。 */
  maxFlipRate: number
  /** 非 null 时要求所有格点都选这个动作。 */
  expectedStableActionKey: string | null
}

export interface P6Definition {
  probeStateId: string
  /** 冻结的 ISMCTS 参照配置哈希。 */
  referenceConfigHash: string
  /** 被测计划在该状态选的动作。 */
  subjectActionKey: string
  puctLevels: readonly number[]
  searchSeeds: readonly number[]
  /** 固定不变的根保留集合。 */
  rootRetainedActionKeys: readonly string[]
  /** 固定不变的确定化数。 */
  determinizations: number
  frozen: P6FrozenExpectation
  engineLegalityValidated: boolean
  run?: boolean
  constructionParameters?: Readonly<Record<string, unknown>>
}

export interface P6CellObservation {
  puct: number
  searchSeed: number
  selectedActionKey: string | null
  /** visit/Q 读数：只作参照诊断，不参与判定。 */
  visitReadout?: Readonly<Record<string, number>> | null
}

export interface P6Observation {
  cells: readonly P6CellObservation[]
}

function validateDefinition(definition: P6Definition): void {
  const uniquePuct = new Set(definition.puctLevels)
  if (uniquePuct.size < 2) {
    throw new ProbeDefinitionError("invalid-p6-definition", "P6: need at least two PUCT levels")
  }
  const uniqueSeeds = new Set(definition.searchSeeds)
  if (uniqueSeeds.size < 3) {
    throw new ProbeDefinitionError("invalid-p6-definition", "P6: need at least three search seeds")
  }
  for (const level of uniquePuct) {
    if (!Number.isInteger(level) || level < 1) {
      throw new ProbeDefinitionError(
        "invalid-p6-definition",
        `P6: PUCT level must be a positive integer, got ${String(level)}`,
      )
    }
  }
  if (!Number.isInteger(definition.determinizations) || definition.determinizations < 1) {
    throw new ProbeDefinitionError(
      "invalid-p6-definition",
      "P6: determinizations must be a positive integer",
    )
  }
  if (definition.rootRetainedActionKeys.length === 0) {
    throw new ProbeDefinitionError("invalid-p6-definition", "P6: empty root retained set")
  }
  const { minAgreement, maxFlipRate } = definition.frozen
  if (!(minAgreement >= 0 && minAgreement <= 1)) {
    throw new ProbeDefinitionError("invalid-p6-definition", "P6: minAgreement must be in [0, 1]")
  }
  if (!(maxFlipRate >= 0 && maxFlipRate <= 0.5)) {
    throw new ProbeDefinitionError("invalid-p6-definition", "P6: maxFlipRate must be in [0, 0.5]")
  }
}

/**
 * 评估 P6。
 *
 * 网格不完整（缺 (puct, seed) 格点）→ `inconclusive`；
 * 一致率或翻转率不满足冻结预期 → `failed`；
 * 全部满足 → `passed`。一个探针只产出一条记录（单一冻结配置）。
 */
export function evaluateP6(
  definition: P6Definition,
  observation: P6Observation,
): ProbeResultRecord {
  validateDefinition(definition)
  const expectedCells = new Set<string>()
  for (const puct of definition.puctLevels) {
    for (const seed of definition.searchSeeds) expectedCells.add(`${puct}\u0000${seed}`)
  }
  const cells = observation.cells.filter((cell) => expectedCells.has(`${cell.puct}\u0000${cell.searchSeed}`))
  const missingCells = expectedCells.size - new Set(cells.map((cell) => `${cell.puct}\u0000${cell.searchSeed}`)).size
  const observed = cells.filter((cell) => cell.selectedActionKey !== null)
  const agreements = observed.map((cell) =>
    cell.selectedActionKey === definition.subjectActionKey ? 1 : 0,
  )
  const ones = agreements.filter((value) => value === 1).length
  const total = agreements.length
  const agreement = total === 0 ? null : ones / total
  const flipRate = total === 0 ? null : 1 - Math.max(ones, total - ones) / total
  const stabilityOk =
    definition.frozen.expectedStableActionKey === null ||
    (total > 0 &&
      observed.every(
        (cell) => cell.selectedActionKey === definition.frozen.expectedStableActionKey,
      ))

  const additionalReasons: string[] = []
  if (missingCells > 0 || total < expectedCells.size) {
    additionalReasons.push(`incomplete-p6-grid:${missingCells}`)
  }
  const matched =
    additionalReasons.length === 0 &&
    agreement !== null &&
    flipRate !== null &&
    agreement >= definition.frozen.minAgreement &&
    flipRate <= definition.frozen.maxFlipRate &&
    stabilityOk

  const decision = decideProbeStatus({
    run: definition.run ?? true,
    engineLegalityValidated: definition.engineLegalityValidated,
    hasExpectation: true,
    additionalReasons,
    cells: [
      { referenceConfigHash: definition.referenceConfigHash, hasObservation: true, matched },
    ],
  })

  return {
    ...probeEvidenceScope("P6"),
    probeStateId: definition.probeStateId,
    constructionParameters: {
      puctLevels: [...definition.puctLevels],
      searchSeeds: [...definition.searchSeeds],
      rootRetainedActionKeys: [...definition.rootRetainedActionKeys],
      determinizations: definition.determinizations,
      ...definition.constructionParameters,
    },
    referenceConfigHash: definition.referenceConfigHash,
    frozenExpectation: {
      subjectActionKey: definition.subjectActionKey,
      minAgreement: definition.frozen.minAgreement,
      maxFlipRate: definition.frozen.maxFlipRate,
      expectedStableActionKey: definition.frozen.expectedStableActionKey,
    },
    actualObservation: {
      agreement,
      flipRate,
      cellCount: total,
      expectedCellCount: expectedCells.size,
      selectedActionKeys: observed.map((cell) => ({
        puct: cell.puct,
        searchSeed: cell.searchSeed,
        selectedActionKey: cell.selectedActionKey,
      })),
      diagnostics: {
        visitQRole: "diagnostic-only",
        visitReadout: observed
          .filter((cell) => cell.visitReadout != null)
          .map((cell) => ({
            puct: cell.puct,
            searchSeed: cell.searchSeed,
            visitReadout: cell.visitReadout,
          })),
      },
    },
    status: decision.status,
    inconclusiveReason: decision.reason,
  }
}
