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
 * action-identity/canonical — 规范化序列化、哈希与并列裁决。
 *
 * 规范化 JSON **手写**（不依赖 `JSON.stringify` 的对象键序），因此：
 * - 键序由本文件固定，跨运行时/跨版本稳定；
 * - 缺失值一律显式写 `null` 或 `[]`，不做"省略键"处理；
 * - 数组顺序原样保留（目标顺序、重复项都进入哈希）。
 *
 * 排序口径一律是 **UTF-8 字节序**（不是 JS 字符串的 UTF-16 code unit 序）。
 */

import { createHash } from "node:crypto"
import type { ActionIdentityV1, DiceRequirementEntry } from "./types.js"

/** 完整 sha256（64 位小写 hex）。 */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function numOrNull(v: number | null): string {
  return v === null ? "null" : String(v)
}

function boolOrNull(v: boolean | null): string {
  return v === null ? "null" : v ? "true" : "false"
}

function stringOrNull(v: string | null): string {
  return v === null ? "null" : JSON.stringify(v)
}

function numberArray(xs: readonly number[]): string {
  return `[${xs.map((x) => String(x)).join(",")}]`
}

function costArray(xs: readonly DiceRequirementEntry[]): string {
  return `[${xs.map((x) => `{"type":${String(x.type)},"count":${String(x.count)}}`).join(",")}]`
}

/**
 * 规范化动作身份的稳定 JSON（`actionKey` 的哈希输入，同时作为可读身份保存）。
 *
 * 键序 = 本函数写死的顺序；任何字段缺失都写显式 null / 空数组。
 */
export function canonicalIdentityJson(identity: ActionIdentityV1): string {
  const targets = identity.targets.map((t) =>
    `{"entityId":${String(t.entityId)},` +
    `"definitionId":${String(t.definitionId)},` +
    `"entityType":${stringOrNull(t.entityType)},` +
    `"side":${String(t.side)},` +
    `"area":${stringOrNull(t.area)},` +
    `"position":${String(t.position)}}`,
  )
  return (
    `{"schemaVersion":${stringOrNull(identity.schemaVersion)},` +
    `"actionKind":${stringOrNull(identity.actionKind)},` +
    `"skillDefinitionId":${numOrNull(identity.skillDefinitionId)},` +
    `"cardDefinitionId":${numOrNull(identity.cardDefinitionId)},` +
    `"callerEntityId":${numOrNull(identity.callerEntityId)},` +
    `"targets":[${targets.join(",")}],` +
    `"mainDamageTargetId":${numOrNull(identity.mainDamageTargetId)},` +
    `"switchToCharacterId":${numOrNull(identity.switchToCharacterId)},` +
    `"tuningRemovedCardId":${numOrNull(identity.tuningRemovedCardId)},` +
    `"tuningTargetDice":${numOrNull(identity.tuningTargetDice)},` +
    `"requiredCost":${costArray(identity.requiredCost)},` +
    `"autoSelectedDice":${numberArray(identity.autoSelectedDice)},` +
    `"isFast":${boolOrNull(identity.isFast)},` +
    `"willBeEffectless":${boolOrNull(identity.willBeEffectless)}}`
  )
}

/**
 * 通用规范化 JSON（对象键递归升序）：只用于配置哈希等由本模块产出的普通 JSON 值，
 * 不用于动作身份（动作身份走 `canonicalIdentityJson` 的固定键序）。
 */
export function canonicalJsonOfValue(value: unknown): string {
  if (value === null || value === undefined) return "null"
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "null"
  }
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "string") return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonOfValue(v)).join(",")}]`
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareUtf8(a, b))
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonOfValue(v)}`)
      .join(",")}}`
  }
  return "null"
}

/** UTF-8 字节序比较（`Buffer.compare` 与 byte-lexicographic 等价）。 */
export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
}

/** 按 UTF-8 字节序排序的 `actionKey` 列表（返回新数组，不改入参）。 */
export function sortActionKeys(keys: readonly string[]): string[] {
  return keys.slice().sort(compareUtf8)
}

/** 冻结的分数并列容差：`1e-9 * max(1, |a|, |b|)`。 */
export function scoreTieTolerance(a: number, b: number): number {
  return 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
}

/** 两分数是否在冻结容差内并列（非有限值一律不并列）。 */
export function areScoresTied(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(a - b) <= scoreTieTolerance(a, b)
}

/**
 * 在**已求值**条目中取最大分数，返回容差内的并列集合（按 `actionKey` UTF-8 升序）。
 *
 * 调用方必须先滤掉未求值动作（`score` 非有限值一律忽略，不会进入并列集合）。
 */
export function selectTieSet<T extends { actionKey: string; score: number }>(
  entries: readonly T[],
): T[] {
  const evaluated = entries.filter((e) => Number.isFinite(e.score))
  if (evaluated.length === 0) return []
  let best = -Infinity
  for (const e of evaluated) if (e.score > best) best = e.score
  return evaluated
    .filter((e) => areScoresTied(e.score, best) || e.score === best)
    .sort((a, b) => compareUtf8(a.actionKey, b.actionKey))
}

/**
 * 并列裁决：按 `actionKey` 升序取首项（仅用于稳定输出）。
 *
 * 空集合 ⇒ null；调用方不得用引擎下标顺序代替本裁决。
 */
export function canonicalTieBreak<T extends { actionKey: string }>(
  entries: readonly T[],
): T | null {
  if (entries.length === 0) return null
  return entries.slice().sort((a, b) => compareUtf8(a.actionKey, b.actionKey))[0]
}
