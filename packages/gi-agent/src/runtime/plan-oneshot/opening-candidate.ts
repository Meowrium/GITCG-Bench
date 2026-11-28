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
 * opening-candidate — opening 候选的**内容摘要**（纯函数、零 IO）。
 *
 * 用途：把「受测的候选」与「实际提交的 `revise_opening`」用同一把钥匙对起来。
 * `plan:opening-probe` 在报告里为每个候选写 `entries` + `entriesSha256`；
 * `route-audit` 在首改闸上重算提交的 `entries` 摘要，与受权候选逐字节比对
 * （section 相等 + 摘要相等）。摘要不相等 = 提交的不是受测候选 ⇒ 拒绝。
 *
 * 规范形（**canonical JSON**）：对象键按字典序排序、`undefined` 值键省略、
 * 数组保持顺序、标量走 `JSON.stringify`。这样「同一份 entries 的键序不同」不会
 * 产生不同摘要，而「任一条目/字段的取值不同」一定产生不同摘要。
 *
 * 摘要算法固定 `sha256` + 小写 hex（64 字符）。算法与格式都属于现行口径，
 * 改动即口径断点（旧旁档的 `entriesSha256` 将不再匹配）。
 */

import { createHash } from "node:crypto"

/** 摘要的合法形态（`route-audit` 只接受这种形态的候选绑定） */
export const OPENING_CANDIDATE_DIGEST_RE = /^[0-9a-f]{64}$/

/** 纯函数：值 → canonical JSON（键序稳定、`undefined` 省略、数组保序） */
export function canonicalJsonOf(value: unknown): string {
  if (value === undefined) return "null"
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJsonOf(item)).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonOf(record[key])}`).join(",")}}`
}

/**
 * 纯函数：`revise_opening.entries`（或报告里的候选内容）→ sha256(canonical JSON)。
 * `undefined` / `null`（清空该节）同样有稳定摘要，但没有任何受测候选会与之相等。
 */
export function openingEntriesSha256Of(entries: unknown): string {
  return createHash("sha256").update(canonicalJsonOf(entries)).digest("hex")
}

/** 纯函数：摘要是否是合法形态（缺省/旧旁档 = false） */
export function isOpeningCandidateDigest(raw: unknown): raw is string {
  return typeof raw === "string" && OPENING_CANDIDATE_DIGEST_RE.test(raw)
}
