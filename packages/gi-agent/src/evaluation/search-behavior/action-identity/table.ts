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
 * action-identity/table — 规范化合法动作表（同一状态内唯一真源）。
 *
 * 口径（冻结）：
 * - `actionKey = sha256(canonicalIdentityJson)`；可读 JSON 与完整哈希同时保存；
 * - 表按 `actionKey` 的 UTF-8 字节序排序（重复键按原始引擎下标升序，保证确定性）；
 * - `legalActionHash` 对**不含引擎下标**的规范化完整表计算；
 * - 原始引擎下标映射单独保存在每个条目上（`originalIndex`）；
 * - 重复 `actionKey` ⇒ `ambiguous-action-identity`，两个都不可作为唯一身份使用。
 *
 * 因此打乱引擎动作顺序后：条目集合、排序、`legalActionHash`、以及任何按
 * `actionKey` 的并列裁决都不变（引擎下标映射会跟着变，这是它唯一的用途）。
 */

import type { GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import type {
  ActionIdentityDiagnostic,
  ActionIdentityV1,
} from "./types.js"
import { ACTION_TABLE_SCHEMA } from "./types.js"
import { canonicalIdentityJson, compareUtf8, sha256Hex } from "./canonical.js"
import { resolveEngineActionIdentity } from "./resolve.js"
import {
  crossDeterminizationKeyOfIdentity,
} from "./cross-determinization.js"

export interface CanonicalActionEntry {
  /** 完整 sha256 hex（64 位）；本状态内的动作身份键。 */
  actionKey: string
  /** 规范化身份的稳定 JSON（可读身份，随动作键一起保存）。 */
  readableIdentityJson: string
  identity: ActionIdentityV1
  /** 跨确定化公开键（与本字段 `actionKey` 分开保存，不得混用）。 */
  crossDeterminizationKey: string
  /** 原始引擎动作表下标（唯一用途 = 回填引擎选择）。 */
  originalIndex: number
  /** 同一 `actionKey` 在表内出现多次 ⇒ 本条目身份歧义。 */
  ambiguous: boolean
}

export interface DuplicateActionKey {
  actionKey: string
  originalIndices: number[]
}

export interface CanonicalActionTable {
  schemaVersion: "search-behavior-legal-actions/1"
  /** 按 `actionKey` UTF-8 升序；重复键按 `originalIndex` 升序。 */
  entries: CanonicalActionEntry[]
  /** 表内全部条目键（含重复项），规范序。 */
  actionKeys: string[]
  /** 唯一可用的动作键（歧义键已排除），规范序。 */
  eligibleActionKeys: string[]
  ambiguousActionKeys: string[]
  duplicates: DuplicateActionKey[]
  /** 身份解析失败 / 跨确定化键失败的引擎下标。 */
  failedOriginalIndices: number[]
  legalActionHash: string
  diagnostics: ActionIdentityDiagnostic[]
}

/** 动作身份的键与可读 JSON（唯一哈希规则入口）。 */
export function actionKeyOfIdentity(identity: ActionIdentityV1): {
  actionKey: string
  readableIdentityJson: string
} {
  const readableIdentityJson = canonicalIdentityJson(identity)
  return { actionKey: sha256Hex(readableIdentityJson), readableIdentityJson }
}

/**
 * 构建规范化合法动作表。
 *
 * `state` 必填：目标区域/位序与主伤害目标的公开身份都需要观察状态；缺状态时无法保证
 * 跨确定化键正确，本函数不提供"降级键"。
 */
export function buildCanonicalActionTable(
  actions: readonly ActionInfoWithModification[],
  args: { state: GameState; who?: 0 | 1 },
): CanonicalActionTable {
  const diagnostics: ActionIdentityDiagnostic[] = []
  const failedOriginalIndices: number[] = []
  const entries: CanonicalActionEntry[] = []

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]
    const resolved = resolveEngineActionIdentity(action, {
      state: args.state,
      who: args.who,
    })
    if (!resolved.ok) {
      failedOriginalIndices.push(i)
      for (const diagnostic of resolved.diagnostics) {
        diagnostics.push({ ...diagnostic, originalIndex: i })
      }
      continue
    }
    const { actionKey, readableIdentityJson } = actionKeyOfIdentity(resolved.identity)
    const crossResult = crossDeterminizationKeyOfIdentity(resolved.identity, args.state)
    if (!crossResult.ok) {
      failedOriginalIndices.push(i)
      for (const diagnostic of crossResult.diagnostics) {
        diagnostics.push({ ...diagnostic, actionKey, originalIndex: i })
      }
      continue
    }
    entries.push({
      actionKey,
      readableIdentityJson,
      identity: resolved.identity,
      crossDeterminizationKey: crossResult.crossDeterminizationKey,
      originalIndex: i,
      ambiguous: false,
    })
  }

  entries.sort(
    (a, b) => compareUtf8(a.actionKey, b.actionKey) || a.originalIndex - b.originalIndex,
  )

  // 重复键 ⇒ 歧义身份：两个都标 ambiguous，并从 eligible 集合里去掉。
  const indexByKey = new Map<string, number[]>()
  for (let i = 0; i < entries.length; i++) {
    const key = entries[i].actionKey
    const list = indexByKey.get(key)
    if (list) list.push(i)
    else indexByKey.set(key, [i])
  }
  const duplicates: DuplicateActionKey[] = []
  const ambiguousActionKeys: string[] = []
  for (const [actionKey, indexes] of indexByKey) {
    if (indexes.length <= 1) continue
    ambiguousActionKeys.push(actionKey)
    const originalIndices = indexes.map((i) => entries[i].originalIndex)
    duplicates.push({ actionKey, originalIndices })
    for (const i of indexes) entries[i].ambiguous = true
    diagnostics.push({
      code: "ambiguous-action-identity",
      severity: "error",
      module: "action-identity",
      message: `actionKey ${actionKey} appears ${String(indexes.length)} times in one action table`,
      actionKey,
      originalIndex: originalIndices[0],
      detail: { originalIndices },
    })
  }
  ambiguousActionKeys.sort(compareUtf8)
  duplicates.sort((a, b) => compareUtf8(a.actionKey, b.actionKey))

  const actionKeys = entries.map((e) => e.actionKey)
  const eligibleActionKeys = actionKeys.filter((k) => !ambiguousActionKeys.includes(k))

  return {
    schemaVersion: ACTION_TABLE_SCHEMA,
    entries,
    actionKeys,
    eligibleActionKeys,
    ambiguousActionKeys,
    duplicates,
    failedOriginalIndices: failedOriginalIndices.sort((a, b) => a - b),
    legalActionHash: legalActionHashOfEntries(entries),
    diagnostics,
  }
}

/**
 * 规范化动作表哈希：输入不含引擎下标，因此与引擎动作顺序无关。
 *
 * 输入 = `{schemaVersion, actions:[{actionKey, identity}]}`，动作按 `actionKey` 规范序；
 * 同一 `actionKey` 的多个条目各自一行（歧义在表诊断里体现，不在这里消解）。
 */
export function legalActionHashOfEntries(
  entries: readonly CanonicalActionEntry[],
): string {
  const rows = entries
    .slice()
    .sort((a, b) => compareUtf8(a.actionKey, b.actionKey))
    .map(
      (e) =>
        `{"actionKey":${JSON.stringify(e.actionKey)},` +
        `"identity":${JSON.stringify(e.readableIdentityJson)}}`,
    )
  return sha256Hex(
    `{"schemaVersion":${JSON.stringify(ACTION_TABLE_SCHEMA)},"actions":[${rows.join(",")}]}`,
  )
}

/** 按 `actionKey` 查条目（歧义键返回多条；调用方必须检查长度）。 */
export function entriesByActionKey(
  table: CanonicalActionTable,
): Map<string, CanonicalActionEntry[]> {
  const map = new Map<string, CanonicalActionEntry[]>()
  for (const entry of table.entries) {
    const list = map.get(entry.actionKey)
    if (list) list.push(entry)
    else map.set(entry.actionKey, [entry])
  }
  return map
}
