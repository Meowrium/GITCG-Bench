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
 * action-identity/cross-determinization — 跨确定化键与"保留根 → 单确定化动作表"映射。
 *
 * 键只用**在各确定化间保持不变、且对搜索者可见**的身份：
 * - 动作类型；
 * - 技能 / 卡牌定义 id（搜索者自己的手牌与场上技能定义都是可见的）；
 * - 目标 / 主伤害目标 / 换入角色的公开 token（种类 + 侧 + 区域 + 区域位序 + 定义 id）；
 * - 调和目标骰面与被弃牌定义 id；
 * - 快速行动 / 无效化标记。
 *
 * **刻意不含**实例 id：确定化实现可以重建实体实例（本仓库当前只搬运既有
 * `EntityState`，但那不是契约的一部分）。实例 id 只用作映射的**细化判别**，不进入键：
 * 公开键在目标表里重复时，才用两侧的实例签名做唯一化；仍不唯一即报
 * `cross-determinization-unmapped`，绝不取首个同键动作（旧实现 `findBySignature`
 * 的取首项行为明确禁止）。
 */

import type { GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import type {
  ActionIdentityDiagnostic,
  ActionIdentityV1,
  TargetIdentityV1,
} from "./types.js"
import { resolveEngineActionIdentity, resolveEntity } from "./resolve.js"

/** 跨确定化键前缀（版本化；格式改动须换前缀）。 */
export const CROSS_DETERMINIZATION_KEY_PREFIX = "sbx1"

/** 公开目标 token：种类:侧:区域:位序:定义 id（无实例 id）。 */
export function publicTargetToken(target: TargetIdentityV1): string {
  return [
    target.entityType,
    String(target.side),
    target.area,
    String(target.position),
    String(target.definitionId),
  ].join(":")
}

function flagText(v: boolean | null): string {
  return v === null ? "-" : v ? "1" : "0"
}

function numText(v: number | null): string {
  return v === null ? "-" : String(v)
}

function tokenOfEntityId(state: GameState, entityId: number | null): string | null {
  if (entityId === null) return null
  const target = resolveEntity(state, entityId)
  return target ? publicTargetToken(target) : null
}

export type CrossDeterminizationKeyResult =
  | { ok: true; crossDeterminizationKey: string }
  | { ok: false; diagnostics: ActionIdentityDiagnostic[] }

/**
 * 由已解析身份 + 观察状态计算跨确定化键。
 *
 * 主伤害目标（可不在 `targets` 里，例如自动选取伤害目标的技能）也按公开 token 表达；
 * 解析不出即失败（不退回实例 id）。
 */
export function crossDeterminizationKeyOfIdentity(
  identity: ActionIdentityV1,
  state: GameState,
): CrossDeterminizationKeyResult {
  const diagnostics: ActionIdentityDiagnostic[] = []
  const targetTokens: string[] = []
  for (const target of identity.targets) {
    targetTokens.push(publicTargetToken(target))
  }
  const mainToken = tokenOfEntityId(state, identity.mainDamageTargetId)
  if (identity.mainDamageTargetId !== null && mainToken === null) {
    diagnostics.push({
      code: "cross-determinization-unmapped",
      severity: "error",
      module: "action-identity",
      message: `cannot resolve public identity of main damage target ${String(identity.mainDamageTargetId)}`,
      detail: { reason: "unresolved-main-damage-target", entityId: identity.mainDamageTargetId },
    })
  }
  const switchToken = tokenOfEntityId(state, identity.switchToCharacterId)
  if (identity.switchToCharacterId !== null && switchToken === null) {
    diagnostics.push({
      code: "cross-determinization-unmapped",
      severity: "error",
      module: "action-identity",
      message: `cannot resolve public identity of switch target ${String(identity.switchToCharacterId)}`,
      detail: { reason: "unresolved-switch-target", entityId: identity.switchToCharacterId },
    })
  }
  // 调和被弃牌的**定义 id**（搜索者自己的手牌，可见且不随确定化变化）；实例 id 不入键。
  let tuningCardDefId: number | null = null
  if (identity.tuningRemovedCardId !== null) {
    tuningCardDefId = resolveEntity(state, identity.tuningRemovedCardId)?.definitionId ?? null
    if (tuningCardDefId === null) {
      diagnostics.push({
        code: "cross-determinization-unmapped",
        severity: "error",
        module: "action-identity",
        message: `cannot resolve public definition id of tuned card ${String(identity.tuningRemovedCardId)}`,
        detail: { reason: "unresolved-tuning-card", entityId: identity.tuningRemovedCardId },
      })
    }
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics }

  const key = [
    CROSS_DETERMINIZATION_KEY_PREFIX,
    identity.actionKind,
    `sk=${numText(identity.skillDefinitionId)}`,
    `cd=${numText(identity.cardDefinitionId)}`,
    `tg=${targetTokens.length > 0 ? targetTokens.join(",") : "-"}`,
    `md=${mainToken ?? "-"}`,
    `sw=${switchToken ?? "-"}`,
    `tn=${numText(identity.tuningTargetDice)}`,
    `tcd=${numText(tuningCardDefId)}`,
    `fast=${flagText(identity.isFast)}`,
    `eff=${flagText(identity.willBeEffectless)}`,
  ].join("|")
  return { ok: true, crossDeterminizationKey: key }
}

/** 引擎候选 + 状态 → 跨确定化键（确定化动作表侧调用）。 */
export function crossDeterminizationKeyOfEngineAction(
  action: ActionInfoWithModification,
  state: GameState,
): CrossDeterminizationKeyResult {
  const resolved = resolveEngineActionIdentity(action, { state })
  if (!resolved.ok) return { ok: false, diagnostics: resolved.diagnostics }
  return crossDeterminizationKeyOfIdentity(resolved.identity, state)
}

/**
 * 实例签名（**只用于映射细化**，不进入任何对外键）。
 *
 * 公开键重复时（例如手里两张同名牌、多个调和不区分弃牌的公开身份），两侧实例签名
 * 相同才算唯一映射；仍不唯一 ⇒ 该确定化判定为 unmapped。
 */
export function actionInstanceSignature(action: ActionInfoWithModification): string {
  switch (action.type) {
    case "useSkill":
      return `useSkill|${String(action.skill.caller.id)}|${action.targets.map((t) => t.id).join(",")}`
    case "playCard":
      return `playCard|${String(action.skill.caller.id)}|${action.targets.map((t) => t.id).join(",")}`
    case "switchActive":
      return `switchActive|${String(action.to.id)}`
    case "elementalTuning":
      return `elementalTuning|${String(action.card.id)}|${String(action.result)}`
    case "declareEnd":
      return "declareEnd"
    default:
      return `unknown|${String((action as { type?: unknown }).type)}`
  }
}

export interface DeterminizationMappingInput {
  /** 保留根的 actionKey（用于诊断定位；不参与匹配）。 */
  rootActionKeys: readonly string[]
  /** 保留根的跨确定化键（观察状态侧）。 */
  rootPublicKeys: readonly string[]
  /** 保留根的实例签名（观察状态侧）。 */
  rootInstanceSignatures: readonly string[]
  /** 本确定化动作表的公开键（逐候选）。 */
  detPublicKeys: readonly string[]
  /** 本确定化动作表的实例签名（逐候选）。 */
  detInstanceSignatures: readonly string[]
  /** 确定化序号（仅诊断用）。 */
  determinizationIndex: number
}

export interface DeterminizationMappingResult {
  /** 逐保留根：命中的本确定化动作下标，或 null（未映射）。 */
  localIndices: (number | null)[]
  /** 本确定化实际被占用的动作下标（一一对应校验用）。 */
  mappedLocalIndices: number[]
  diagnostics: ActionIdentityDiagnostic[]
}

/**
 * 保留根 → 单个确定化动作表的映射。
 *
 * 规则（缺一不可）：
 * 1. 公开键无候选 ⇒ `cross-determinization-unmapped`（reason=missing），不取首项；
 * 2. 公开键唯一候选 ⇒ 直接命中；
 * 3. 公开键多候选 ⇒ 用实例签名唯一化；仍不唯一 ⇒ unmapped（reason=duplicate）；
 * 4. 两个保留根命中同一确定化下标 ⇒ 两者都判 unmapped（reason=inconsistent）。
 */
export function mapRetainedRootsToDeterminization(
  input: DeterminizationMappingInput,
): DeterminizationMappingResult {
  const diagnostics: ActionIdentityDiagnostic[] = []
  const byPublicKey = new Map<string, number[]>()
  for (let i = 0; i < input.detPublicKeys.length; i++) {
    const key = input.detPublicKeys[i]
    const list = byPublicKey.get(key)
    if (list) list.push(i)
    else byPublicKey.set(key, [i])
  }

  const localIndices: (number | null)[] = input.rootPublicKeys.map(() => null)

  for (let r = 0; r < input.rootPublicKeys.length; r++) {
    const candidates = byPublicKey.get(input.rootPublicKeys[r]) ?? []
    if (candidates.length === 0) {
      diagnostics.push(unmapped(input, r, "missing", 0))
      continue
    }
    if (candidates.length === 1) {
      localIndices[r] = candidates[0]
      continue
    }
    const exact = candidates.filter(
      (i) => input.detInstanceSignatures[i] === input.rootInstanceSignatures[r],
    )
    if (exact.length === 1) {
      localIndices[r] = exact[0]
      continue
    }
    diagnostics.push(unmapped(input, r, "duplicate", candidates.length))
  }

  // 一一对应校验：两个保留根不能落到同一确定化动作上。
  const owners = new Map<number, number[]>()
  for (let r = 0; r < localIndices.length; r++) {
    const idx = localIndices[r]
    if (idx === null) continue
    const list = owners.get(idx)
    if (list) list.push(r)
    else owners.set(idx, [r])
  }
  for (const [idx, roots] of owners) {
    if (roots.length <= 1) continue
    for (const r of roots) {
      localIndices[r] = null
      diagnostics.push(unmapped(input, r, "inconsistent", roots.length, idx))
    }
  }

  const mappedLocalIndices: number[] = []
  for (const idx of localIndices) {
    if (idx !== null && !mappedLocalIndices.includes(idx)) mappedLocalIndices.push(idx)
  }
  return { localIndices, mappedLocalIndices, diagnostics }
}

function unmapped(
  input: DeterminizationMappingInput,
  rootIndex: number,
  reason: "missing" | "duplicate" | "inconsistent",
  candidateCount: number,
  localIndex?: number,
): ActionIdentityDiagnostic {
  return {
    code: "cross-determinization-unmapped",
    severity: "error",
    module: "action-identity",
    message: `retained root ${String(rootIndex)} has no unique action in determinization ${String(input.determinizationIndex)} (${reason})`,
    actionKey: input.rootActionKeys[rootIndex],
    detail: {
      reason,
      determinizationIndex: input.determinizationIndex,
      rootIndex,
      candidateCount,
      localIndex: localIndex ?? null,
      crossDeterminizationKey: input.rootPublicKeys[rootIndex],
    },
  }
}
