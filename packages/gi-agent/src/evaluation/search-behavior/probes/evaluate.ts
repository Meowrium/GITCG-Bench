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
 * 四态判定的公共逻辑（DECISION.md §12）。
 *
 * 判定顺序固定，避免"哪个条件先满足就先算"的隐式歧义：
 * 1. 没有冻结预期 → `not-tested`（`no-frozen-expectation`）；
 * 2. 探针没跑 → `not-tested`（`probe-not-run`）；
 * 3. 引擎合法性未校验 → `not-tested`（`engine-legality-unverified`）：
 *    前提从未建立，不该进通过率分母；
 * 4. 有期望的配置缺观测 → `inconclusive`（`missing-observation`）；
 * 5. 任一配置与预期不符 → `failed`（`expectation-mismatch`）；
 * 6. 其余 → `passed`。
 */

import type { ProbeId, ProbeStatusDecision, ProbeStatusInput } from "./types.js"

/** 统一的四态判定。 */
export function decideProbeStatus(input: ProbeStatusInput): ProbeStatusDecision {
  if (!input.hasExpectation) {
    return { status: "not-tested", reason: "no-frozen-expectation" }
  }
  if (!input.run) {
    return { status: "not-tested", reason: "probe-not-run" }
  }
  if (!input.engineLegalityValidated) {
    return { status: "not-tested", reason: "engine-legality-unverified" }
  }
  if (input.additionalReasons && input.additionalReasons.length > 0) {
    return { status: "inconclusive", reason: input.additionalReasons.join(",") }
  }
  const missing = input.cells.filter((cell) => !cell.hasObservation)
  if (missing.length > 0) {
    return {
      status: "inconclusive",
      reason: `missing-observation:${missing.map((cell) => cell.referenceConfigHash).join(",")}`,
    }
  }
  const mismatched = input.cells.filter((cell) => !cell.matched)
  if (mismatched.length > 0) {
    return {
      status: "failed",
      reason: `expectation-mismatch:${mismatched
        .map((cell) => cell.referenceConfigHash)
        .join(",")}`,
    }
  }
  return { status: "passed", reason: null }
}

/** 探针记录的公共尾巴（证据等级固定，防止上层忘记标注）。 */
export function probeEvidenceScope(probeId: ProbeId): {
  probeId: ProbeId
  evidenceClass: "conditional-prediction-only"
  familySignatureClaim: false
} {
  return { probeId, evidenceClass: "conditional-prediction-only", familySignatureClaim: false }
}
