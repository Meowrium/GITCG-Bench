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
 * opening-candidate-plan —— 单字段 `chooseActive` 候选的**计划级物化**（纯函数、零 IO）。
 *
 * 预注册候选只写 `chooseActive:<defId>`，没有独立计划文件。T2/T3 的 held-out 需要把
 * "受测的候选"作为一份完整的计划交给 `plan:batch`，因此这里把同一构造物化成计划字节：
 *
 * - `chooseActiveEntriesOf` = 复制基线首条、只换 `characterDefId`、其余条目原样保留
 *   （**与 `plan:opening-probe` 的候选构造逐字段相同**，含 `reason` 文案 ⇒ 同内容同 planId）；
 * - `chooseActiveCandidatePlanOf` = 整份计划 + 重算 `planId`（`planId` 不进内容寻址）。
 *
 * 这样 T1 测的候选与 T2 held-out 跑的计划是同一个对象，不是"另一个近似物"。
 */

import { computePlanId } from "./validate.js"

interface OpeningChooseActiveEntry {
  characterDefId?: number
  reason?: string
  when?: unknown
  [key: string]: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/** 纯函数：JSON 深拷贝（候选内容不得与基线对象共享引用） */
export function clonePlanJsonOf<T>(value: T): T {
  return cloneJson(value)
}

/**
 * 纯函数：chooseActive 候选的整节替换内容（复制基线首条、只换 `characterDefId`，保留其 `when`；
 * 其余条目原样保留）。`opening` 缺失或不是数组 ⇒ null。
 *
 * 机械枚举与 `--candidate` 预注册指定**共用**这一构造 ⇒ 两条路径的候选内容逐字段相同
 * （同内容 ⇒ 同 planId），报告里的 entries + sha256 因此可比。
 */
export function chooseActiveEntriesOf(plan: Record<string, unknown>, defId: number): unknown[] | null {
  const opening = isRecord(plan.opening) ? plan.opening : null
  if (opening === null) return null
  const base = Array.isArray(opening.chooseActive) ? (opening.chooseActive as OpeningChooseActiveEntry[]) : []
  if (base.length === 0) return null
  const head = base[0]
  const tail = base.slice(1).map((entry) => cloneJson(entry))
  const entry: OpeningChooseActiveEntry = head === undefined
    ? { characterDefId: defId, reason: "" }
    : { ...cloneJson(head), characterDefId: defId }
  entry.reason = `(plan:opening-probe candidate) first active = ${defId}; mechanically enumerated from the deck roster, no LLM`
  return [entry, ...tail.map((fallback) => cloneJson(fallback))]
}

/**
 * 纯函数：单字段候选 → 完整计划（`opening.chooseActive[0].characterDefId = defId`）。
 *
 * 返回 `planId` = 物化后内容重算值；`opening`/`chooseActive` 缺失或空数组 ⇒ null。
 * 其余节点（rules/phases/opening 的 fallback 条目）逐字段保留——候选只改预注册字段。
 */
export function chooseActiveCandidatePlanOf(
  plan: Record<string, unknown>,
  defId: number,
): { plan: Record<string, unknown>; planId: string } | null {
  const entries = chooseActiveEntriesOf(plan, defId)
  if (entries === null) return null
  const opening = isRecord(plan.opening) ? plan.opening : {}
  const next: Record<string, unknown> = {
    ...cloneJson(plan),
    opening: { ...cloneJson(opening), chooseActive: entries },
  }
  const planId = computePlanId(next as never)
  next.planId = planId
  return { plan: next, planId }
}
