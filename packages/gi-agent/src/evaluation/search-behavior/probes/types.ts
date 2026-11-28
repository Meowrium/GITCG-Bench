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
 * 反事实探针的公共类型（DECISION.md §12、requirements.json `probes`）。
 *
 * 四态闭集：`passed | failed | inconclusive | not-tested`。
 * `not-tested` 不进入通过率分母（它表示探针从未建立前提，不是"没通过"）。
 *
 * 每条记录都显式写明证据等级：`conditional-prediction-only` 且
 * `familySignatureClaim: false`。探针通过只表示"被测行为与这一份冻结配置的
 * 条件性预测一致"，不表示其他族不可能产生同样行为，也不构成族唯一签名。
 */

/** 本版只做 P1 / P2 / P6；P4 不在范围（`chance-applied` 空层不能证明 chance 机制）。 */
export type ProbeId = "P1" | "P2" | "P6"

export type ProbeStatus = "passed" | "failed" | "inconclusive" | "not-tested"

export const PROBE_STATUSES: readonly ProbeStatus[] = [
  "passed",
  "failed",
  "inconclusive",
  "not-tested",
]

/** 探针定义违规：参数自相矛盾时抛出，不静默降级成 inconclusive。 */
export class ProbeDefinitionError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "ProbeDefinitionError"
    this.code = code
  }
}

/**
 * `probe-results.jsonl` 的一行。
 *
 * 字段顺序与 requirements.json `records["probe-results.jsonl"]` 一致：
 * probeId、构造参数、参照配置哈希、冻结预期、实际观测、状态、不可判定原因。
 */
export interface ProbeResultRecord {
  probeId: ProbeId
  probeStateId: string
  constructionParameters: Readonly<Record<string, unknown>>
  referenceConfigHash: string
  frozenExpectation: Readonly<Record<string, unknown>>
  actualObservation: Readonly<Record<string, unknown>>
  status: ProbeStatus
  /** `inconclusive` / `not-tested` 的原因；其余为 null。 */
  inconclusiveReason: string | null
  evidenceClass: "conditional-prediction-only"
  familySignatureClaim: false
}

/** 探针状态判定的输入（各探针共用）。 */
export interface ProbeStatusInput {
  /** 探针是否实际执行过。 */
  run: boolean
  /** 探针状态是否经真实引擎校验合法性。 */
  engineLegalityValidated: boolean
  /** 是否存在冻结预期。 */
  hasExpectation: boolean
  /** 每个期望配置的观测：是否缺失、是否与冻结预期一致。 */
  cells: readonly { referenceConfigHash: string; hasObservation: boolean; matched: boolean }[]
  /** 非 cells 维度的额外失败原因（例如网格不完整）。 */
  additionalReasons?: readonly string[]
}

export interface ProbeStatusDecision {
  status: ProbeStatus
  reason: string | null
}
