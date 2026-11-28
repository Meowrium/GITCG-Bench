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
 * action-identity/types — 动作身份的唯一 schema（t10 冻结接口）。
 *
 * 三个概念严格分开，不能互相代替：
 *
 * 1. `CapturedActionIdentityV1`（schema `search-behavior-action/1`）
 *    采集面对象：trace 的 `chosen.actionIdentity` 与引擎候选都能落成它。字段名沿用
 *    RPC action 的名字（`skillDefinitionId` / `cardId` / `targetIds` …），便于采集侧
 *    直接投影，不另写一套键规则。
 *
 * 2. `ActionIdentityV1`（schema `search-behavior-action-key/1`）
 *    规范化身份：所有字段显式写出（缺失 = `null` / `[]`，**永不省略键**），数组按引擎
 *    顺序保留、保留重复项。它的稳定 JSON 字符串是 `actionKey` 的哈希输入。
 *
 * 3. `crossDeterminizationKey`
 *    跨确定化键：只含在各确定化间保持不变的公开身份（不含实例 id、隐藏定义 id）。它与
 *    `ActionIdentityV1` 分字段保存，不得混用（见 `cross-determinization.ts`）。
 *
 * 口径要点（本轮冻结，改动须走契约审定）：
 * - `actionKey = sha256(canonicalIdentityJson)` 全 64 位 hex；禁止截断哈希充当唯一身份。
 * - 目标数组保留引擎顺序与重复项；只有转移等价测试证明顺序无影响时才允许排序，且证明
 *   夹具哈希须写入 manifest（本轮不做合并）。
 * - `requiredCost` 按骰面数值升序规范化（保留各面计数）。
 * - 同一动作表中出现重复 `actionKey` ⇒ `ambiguous-action-identity`，不得任取一个。
 */

/** 采集面 schema（trace 的 `chosen.actionIdentity`）。 */
export const ACTION_IDENTITY_SCHEMA = "search-behavior-action/1" as const
/** 规范化身份的 schema（`actionKey` 的哈希输入）。 */
export const ACTION_KEY_SCHEMA = "search-behavior-action-key/1" as const
/** 规范化合法动作表的 schema。 */
export const ACTION_TABLE_SCHEMA = "search-behavior-legal-actions/1" as const
/** 跨确定化键的 schema（与 `actionKey` 分字段保存）。 */
export const CROSS_DETERMINIZATION_KEY_SCHEMA = "search-behavior-cross-det/1" as const
/** 本模块接口版本（写入参照输出的 `implementationVersion` 依据之一）。 */
export const ACTION_IDENTITY_MODULE_VERSION = "1.0.0" as const

/**
 * 动作种类闭集。与引擎 `ActionInfoBase` 的五类一一对应；`chooseActive` /
 * `switchHands` / `rerollDice` / `selectCard` 不在本实验动作空间内。
 */
export type ActionKind =
  | "useSkill"
  | "playCard"
  | "switchActive"
  | "elementalTuning"
  | "declareEnd"

/** 目标实体种类（与 `AnyState` 三种载体一一对应）。 */
export type TargetEntityType = "character" | "entity" | "attachment"

/**
 * 实体所在区域。`position` 是该实体在该区域数组里的下标（角色 = 出战位序），
 * 用于构造不含实例 id 的公开身份。
 */
export type TargetArea =
  | "characters"
  | "hands"
  | "pile"
  | "combatStatuses"
  | "supports"
  | "summons"
  | "removedEntities"
  | "attachments"

/** 费用构成的一项（骰面数值 + 计数）。 */
export interface DiceRequirementEntry {
  type: number
  count: number
}

/**
 * 采集面动作身份（`search-behavior-action/1`）。
 *
 * 由 trace 采集器写入 `chosen.actionIdentity`，也可由引擎候选投影得到（
 * `capturedIdentityFromEngineAction`）。**采集面只保存原始读数**：目标只存实 id，
 * 定义 id / 实体种类 / 区域由恢复状态解析（见 `resolve.ts`），不由采集器补猜。
 */
export interface CapturedActionIdentityV1 {
  schemaVersion: "search-behavior-action/1"
  actionKind: ActionKind
  /** useSkill：技能定义 id。 */
  skillDefinitionId?: number | null
  /** playCard：卡牌定义 id。 */
  cardDefinitionId?: number | null
  /** playCard：手牌实体 id（= 引擎候选的 skill.caller.id）。 */
  cardId?: number | null
  /** useSkill：技能发起角色实体 id（引擎侧直接给；采集侧缺省由状态解析出战角色）。 */
  callerEntityId?: number | null
  /** useSkill / playCard：引擎候选序，保留重复项。 */
  targetEntityIds?: readonly number[]
  /** useSkill：主伤害目标角色实体 id。 */
  mainDamageTargetId?: number | null
  /** switchActive：换入角色实体 id。 */
  characterId?: number | null
  /** switchActive：换入角色定义 id（与状态解析结果交叉校验用）。 */
  characterDefinitionId?: number | null
  /** elementalTuning：被调和弃掉的手牌实体 id。 */
  removedCardId?: number | null
  /** elementalTuning：目标骰面（`DiceType` 数值）。 */
  targetDice?: number | null
  /** 完整费用构成（引擎候选序或 RPC 顺序均可；规范化时排序）。 */
  requiredCost?: readonly DiceRequirementEntry[]
  /** 自动选骰（引擎/RPC 原样保存）。 */
  autoSelectedDice?: readonly number[]
  /** 快速行动标记。 */
  isFast?: boolean | null
  /** 无效化牌标记（playCard 才有）。 */
  willBeEffectless?: boolean | null
}

/** 规范化后的目标身份。 */
export interface TargetIdentityV1 {
  /** 实体实例 id（状态内唯一；跨状态不可比）。 */
  entityId: number
  /** 定义 id（由状态解析）。 */
  definitionId: number
  /** 实体种类（由状态解析）。 */
  entityType: TargetEntityType
  /** 所属玩家侧（由状态解析）。 */
  side: 0 | 1
  /** 所在区域（由状态解析）。 */
  area: TargetArea
  /** 区域数组下标（角色 = 出战位序）。 */
  position: number
}

/**
 * 规范化动作身份（`search-behavior-action-key/1`）。哈希输入；所有键恒在。
 *
 * 刻意**不包含**以下引擎派生参数（由状态唯一决定，不是可选动作维度，采集面也无法
 * 表达；把它们放进键会让采集侧必须重实现引擎派生规则，契约禁止）：
 * 技能 `charged` / `plunging` / `prepared` / `requestBy`、换人动作的 `from` /
 * `fromReaction`。同一候选表中同技能定义的这些派生量恒定。
 */
export interface ActionIdentityV1 {
  schemaVersion: "search-behavior-action-key/1"
  actionKind: ActionKind
  /** useSkill：技能定义 id；其余为 null。 */
  skillDefinitionId: number | null
  /** playCard：卡牌定义 id；其余为 null。 */
  cardDefinitionId: number | null
  /**
   * 调用实体 id：useSkill = 发起技能的角色；playCard = 手牌实例（= `cardId`）。
   * 其余动作为 null。实例身份是"同定义不同实体行为不同"时的必要区分量。
   */
  callerEntityId: number | null
  /** 全部目标（引擎顺序，保留重复项）。 */
  targets: TargetIdentityV1[]
  /** useSkill 主伤害目标实体 id；其余为 null。 */
  mainDamageTargetId: number | null
  /** switchActive 换入角色实体 id；其余为 null。 */
  switchToCharacterId: number | null
  /** elementalTuning 被弃手牌实例 id；其余为 null。 */
  tuningRemovedCardId: number | null
  /** elementalTuning 目标骰面数值；其余为 null。 */
  tuningTargetDice: number | null
  /** 完整费用构成，按骰面数值升序。 */
  requiredCost: DiceRequirementEntry[]
  /** 自动选骰，原样保存。 */
  autoSelectedDice: number[]
  /** 快速行动；未知为 null。 */
  isFast: boolean | null
  /** 无效化标记；非 playCard 或未知为 null。 */
  willBeEffectless: boolean | null
}

/** 动作身份相关诊断码（封闭集）。 */
export type ActionIdentityDiagnosticCode =
  | "missing-action-identity"
  | "inconsistent-action-identity"
  | "unresolved-target-identity"
  | "ambiguous-action-identity"
  | "cross-determinization-unmapped"

export interface ActionIdentityDiagnostic {
  code: ActionIdentityDiagnosticCode
  severity: "error" | "warning"
  module: "action-identity"
  message: string
  /** 能定位到具体动作时填写。 */
  actionKey?: string
  /** 引擎动作表下标（仅在动作表语境下有值）。 */
  originalIndex?: number
  detail?: Record<string, unknown>
}

/** 解析结果：成功给身份，失败给诊断（绝不返回"猜出来的"身份）。 */
export type ActionIdentityResolution =
  | { ok: true; identity: ActionIdentityV1 }
  | { ok: false; diagnostics: ActionIdentityDiagnostic[] }
