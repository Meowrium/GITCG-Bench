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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * harness-grouping — 把 reflect 的 harness sidecar 分成**正常 final / turn-cap / 近退化**三组（B4 第 5 步）。
 *
 * 为什么需要分组：`terminatedBy` 只区分「正常定稿 / 轮次耗尽 / 失败」，而**近退化**产物是
 * `terminatedBy === "final"` 却几乎没有选择面的一类（一条规则，或全部无条件同一种动作）。
 * 把它与真正的正常 final 混在一个分母里，任何「通过率」「质量率」都会被抬高。
 *
 * **口径边界（必须与读数一起讲）**：
 * - 只读**留存下来的** sidecar。v40 现场只有 40 份（5 模型 × 8 卡组，全是 r4 最后一次落盘），
 *   r1–r3 的 120 份被固定路径覆盖销毁，**不可恢复**；本模块不做任何插值或反推。
 * - 40 份全为 `final` 是**幸存者读数**：它不证明「这些代从未发生 turn-cap」，只证明
 *   「最后一代落盘的那些里没有 turn-cap」。分母必须写成「有留存记录的代次」，不是「跑过的代次」。
 * - 旧 sidecar 无 `generation` / `round` / `artifactQuality` ⇒ 归入 `unknown-generation`，
 *   不按 run 目录名猜代次（猜错会把不同代的读数混成一组）。
 */

import type { ArtifactQualityAssessment } from "./artifact-quality.js"

/** 三组 + 两个「读不出来的」桶 */
export const HARNESS_GROUPS = [
  "normal-final",
  "turncap-salvage",
  "near-degenerate",
  "failed",
  "unknown",
] as const
export type HarnessGroup = (typeof HARNESS_GROUPS)[number]

/** 分组所需的最小 sidecar 形状（`reflect.harness.json` 的 stats 子集） */
export interface HarnessSidecarFacts {
  terminatedBy?: unknown
  artifactQuality?: ArtifactQualityAssessment
  admissible?: unknown
  diagnosticOnly?: unknown
  generation?: unknown
  round?: unknown
  attempt?: unknown
  /** 文件名（仅用于诊断输出；不参与分组） */
  file?: string
}

/**
 * 纯函数：单份 sidecar → 分组。判据顺序 = 终止形态优先，其次质量判定。
 *
 * 1. `terminatedBy === "failed"` ⇒ `failed`（没有产物可谈）；
 * 2. `terminatedBy === "turn_cap_draft"` ⇒ `turncap-salvage`（诊断产物）；
 * 3. 有 `artifactQuality` 且 `status === "near-degenerate"`（或 `nearDegenerate === true`）⇒ `near-degenerate`；
 * 4. `final` 且有 `admissible === false`（其它拒绝原因：scope 不全 / 初始不可执行）⇒ 归 `near-degenerate`？**不**，
 *    那是另一类问题，单独放 `unknown` 会误导；所以这里只把「有质量判定且被拒」的 final 放进 `near-degenerate` 之外的
 *    `unknown` 会让读者以为没读到 ⇒ 故用 `near-degenerate` 仅指近退化、其余被拒 final 记 `unknown` 并在 `notes` 里点名。
 * 5. 其余 `final`（含无质量判定的旧 sidecar）⇒ `normal-final`；无 `terminatedBy` ⇒ `unknown`。
 */
export function harnessGroupOf(facts: HarnessSidecarFacts): HarnessGroup {
  const terminatedBy = facts.terminatedBy
  if (terminatedBy === "failed") return "failed"
  if (terminatedBy === "turn_cap_draft") return "turncap-salvage"
  const quality = facts.artifactQuality
  if (quality !== undefined && (quality.status === "near-degenerate" || quality.nearDegenerate === true)) {
    return "near-degenerate"
  }
  if (terminatedBy === "final") {
    if (quality !== undefined && quality.admissible === false) return "unknown"
    return "normal-final"
  }
  return "unknown"
}

export interface HarnessGroupingReport {
  /** 参与分组的 sidecar 数（= 有留存记录的份数，不是「跑过的代次」） */
  total: number
  groups: Record<HarnessGroup, number>
  /** 逐代（能读出 generation 的）分组计数；读不出 ⇒ 落在 `unknownGeneration` */
  byGeneration: Record<string, Record<HarnessGroup, number>>
  unknownGeneration: number
  /** 读数口径声明（与数字一同输出，避免被当成跑过的代次） */
  notes: string[]
}

const emptyGroupCount = (): Record<HarnessGroup, number> =>
  Object.fromEntries(HARNESS_GROUPS.map((group) => [group, 0])) as Record<HarnessGroup, number>

/**
 * 纯函数：一组 sidecar 事实 → 分组报告。
 *
 * 不做：不插值、不按目录名猜代次、不把「无留存」当 0。缺代次的份数单独计数（`unknownGeneration`）。
 */
export function groupHarnessSidecarsOf(facts: readonly HarnessSidecarFacts[]): HarnessGroupingReport {
  const groups = emptyGroupCount()
  const byGeneration: Record<string, Record<HarnessGroup, number>> = {}
  let unknownGeneration = 0
  for (const fact of facts) {
    const group = harnessGroupOf(fact)
    groups[group] += 1
    const generation = typeof fact.generation === "number" && Number.isFinite(fact.generation)
      ? String(fact.generation)
      : null
    if (generation === null) {
      unknownGeneration += 1
      continue
    }
    const bucket = byGeneration[generation] ?? emptyGroupCount()
    bucket[group] += 1
    byGeneration[generation] = bucket
  }
  const notes = [
    "分母是「有留存 sidecar 的代次」，不是「跑过的代次」：固定路径覆盖期的记录已不可恢复，不做插值或反推。",
    "幸存者读数：留存文件全为 final 只说明「最后落盘的这些没有 turn-cap」，不能读成「从未发生 turn-cap」。",
    "近退化 = 过了零规则校验但决策面几乎不存在（1 条规则，或全部无条件同一动作）；它与正常 final 必须分桶。",
    "无 generation 键的旧 sidecar 记入 unknownGeneration，不按目录名猜代次。",
  ]
  return { total: facts.length, groups, byGeneration, unknownGeneration, notes }
}
