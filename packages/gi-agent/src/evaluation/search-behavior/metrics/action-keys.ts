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
 * `actionKey` 的规范排序与冻结容差（DECISION.md §6、§10）。
 *
 * 排序口径：`actionKey` 的 UTF-8 字节序。参照输出、并列集合首项、最终同分裁决
 * 全部走这一个比较器，避免各模块各写一套导致"最终选择随引擎返回顺序变化"。
 *
 * 容差口径：`1e-9 * max(1, |a|, |b|)`，在校准前固定，不作为 test 调参项。
 */

import type { ScoredActionLike } from "./types.js"

const encoder = new TextEncoder()

/** UTF-8 字节序比较器（与 Buffer.compare 同序，且不依赖 Node 全局）。 */
export function compareActionKeys(a: string, b: string): number {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  const shared = Math.min(left.length, right.length)
  for (let i = 0; i < shared; i++) {
    const diff = left[i]! - right[i]!
    if (diff !== 0) return diff
  }
  return left.length - right.length
}

/** 返回按 UTF-8 字节序排序的新数组。 */
export function sortActionKeys(keys: readonly string[]): string[] {
  return [...keys].sort(compareActionKeys)
}

/** 按 keyOf 抽取的字节序排序（稳定输出用）。 */
export function sortByActionKey<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => compareActionKeys(keyOf(a), keyOf(b)))
}

/** 冻结容差系数：见 DECISION.md §10。 */
export const TIE_TOLERANCE_FACTOR = 1e-9

/** `1e-9 * max(1, |a|, |b|)`。 */
export function tieTolerance(a: number, b: number): number {
  return TIE_TOLERANCE_FACTOR * Math.max(1, Math.abs(a), Math.abs(b))
}

/** 两个有效分数是否并列。 */
export function scoresTie(a: number, b: number): boolean {
  return Math.abs(a - b) <= tieTolerance(a, b)
}

/** 一条"已求值动作 + 有效分数"记录（与 types.ts 的 `ScoredActionLike` 同一形状）。 */
export type ScoredAction = ScoredActionLike

/**
 * 把 `scores` 记录规范化成按 `actionKey` 字节序排列的数组。
 *
 * 非有限分数（NaN / ±Infinity）直接抛出：它们是 `invalid-numeric-score`，
 * 必须由调用方转成显式排除原因，不能进入并列集合。
 */
export function canonicalScoredActions(scores: Readonly<Record<string, number>>): ScoredAction[] {
  const entries: ScoredAction[] = []
  for (const actionKey of Object.keys(scores)) {
    const score = scores[actionKey]!
    if (!Number.isFinite(score)) {
      throw new Error(`canonicalScoredActions: non-finite score for ${actionKey}: ${String(score)}`)
    }
    entries.push({ actionKey, score })
  }
  return sortByActionKey(entries, (entry) => entry.actionKey)
}

/** 最高有效分数；空数组返回 null（表示没有可用的有效分数）。 */
export function bestScore(scored: readonly ScoredAction[]): number | null {
  let best: number | null = null
  for (const entry of scored) {
    if (best === null || entry.score > best) best = entry.score
  }
  return best
}

/**
 * 由有效分数导出的并列集合：分数与最高分并列（在冻结容差内）的**已求值**动作。
 *
 * 返回按 `actionKey` 字节序排序的数组，首项即 `referenceActionKey` 的稳定输出。
 * 空输入返回空数组（调用方按 `no-evaluated-action` 处理）。
 */
export function deriveTieSet(scored: readonly ScoredAction[]): string[] {
  const best = bestScore(scored)
  if (best === null) return []
  const tie = scored.filter((entry) => scoresTie(entry.score, best))
  return sortActionKeys(tie.map((entry) => entry.actionKey))
}

/** 一个状态内"最高分动作"，同分时取 `actionKey` 字节序首项。 */
export function topScoredAction(scored: readonly ScoredAction[]): ScoredAction | null {
  const best = bestScore(scored)
  if (best === null) return null
  const tied = sortByActionKey(
    scored.filter((entry) => scoresTie(entry.score, best)),
    (entry) => entry.actionKey,
  )
  return tied[0] ?? null
}
