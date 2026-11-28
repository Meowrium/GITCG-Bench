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
 * 探针汇总与"必要探针一致性"闸门（DECISION.md §11 末、§12）。
 *
 * 通过率分母 = `passed + failed + inconclusive`：`not-tested` 不算分母，
 * 因为它表示前提没建立（探针没跑 / 引擎合法性没校验 / 没有冻结预期），
 * 既不是通过也不是失败。
 *
 * `requiredProbesAllPassed` 的口径更严：每个必要探针都必须**有记录**且
 * 全部 `passed`。缺记录、`inconclusive`、`failed`、`not-tested` 都算不一致，
 * 并各自给出原因，供分类闸门直接使用。
 */

import type { ProbeId, ProbeResultRecord, ProbeStatus } from "./types.js"

export interface ProbeStatusCounts {
  passed: number
  failed: number
  inconclusive: number
  notTested: number
  /** `passed / (passed + failed + inconclusive)`；分母为 0 时 null。 */
  passRate: number | null
}

export interface ProbeSummary {
  perProbe: Record<string, ProbeStatusCounts>
  requiredProbes: ProbeId[]
  requiredProbesAllPassed: boolean
  /** 必要探针不一致的具体原因（可直接进分类闸门）。 */
  reasons: string[]
  /** 全部记录数（含 not-tested）。 */
  recordCount: number
}

const EMPTY_COUNTS: ProbeStatusCounts = {
  passed: 0,
  failed: 0,
  inconclusive: 0,
  notTested: 0,
  passRate: null,
}

function countStatus(counts: ProbeStatusCounts, status: ProbeStatus): void {
  switch (status) {
    case "passed":
      counts.passed += 1
      break
    case "failed":
      counts.failed += 1
      break
    case "inconclusive":
      counts.inconclusive += 1
      break
    case "not-tested":
      counts.notTested += 1
      break
  }
}

function finalizeRate(counts: ProbeStatusCounts): void {
  const denominator = counts.passed + counts.failed + counts.inconclusive
  counts.passRate = denominator === 0 ? null : counts.passed / denominator
}

/** 汇总探针记录并判定必要探针是否全部通过。 */
export function summarizeProbeResults(
  records: readonly ProbeResultRecord[],
  requiredProbes: readonly ProbeId[] = ["P1", "P2", "P6"],
): ProbeSummary {
  const perProbe: Record<string, ProbeStatusCounts> = {}
  for (const record of records) {
    const counts = perProbe[record.probeId] ?? { ...EMPTY_COUNTS }
    countStatus(counts, record.status)
    perProbe[record.probeId] = counts
  }
  for (const counts of Object.values(perProbe)) finalizeRate(counts)

  const reasons: string[] = []
  for (const probeId of requiredProbes) {
    const counts = perProbe[probeId]
    if (!counts) {
      reasons.push(`probe-missing:${probeId}`)
      continue
    }
    if (counts.failed > 0) reasons.push(`probe-failed:${probeId}`)
    if (counts.inconclusive > 0) reasons.push(`probe-inconclusive:${probeId}`)
    if (counts.notTested > 0) reasons.push(`probe-not-tested:${probeId}`)
    if (counts.passed === 0) reasons.push(`probe-not-passed:${probeId}`)
  }

  return {
    perProbe,
    requiredProbes: [...requiredProbes],
    requiredProbesAllPassed: reasons.length === 0,
    reasons,
    recordCount: records.length,
  }
}
