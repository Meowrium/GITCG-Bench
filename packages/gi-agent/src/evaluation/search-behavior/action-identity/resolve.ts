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
 * action-identity/resolve — 采集面字段 ↔ 引擎候选 → 规范化身份。
 *
 * 三条入口共用同一个规范化规则（`buildIdentity`），因此采集侧与引擎侧不会各写一套键：
 * - `capturedIdentityFromEngineAction`：引擎候选 → 采集面字段（引擎侧投影）；
 * - `resolveActionIdentity`：采集面字段 + 恢复状态 → 规范化身份（采集侧主路径）；
 * - `resolveEngineActionIdentity`：引擎候选 + 观察状态 → 规范化身份（参照侧主路径）。
 *
 * 目标定义 id / 实体种类 / 区域 / 位序一律**由状态解析**，解析不出即报
 * `unresolved-target-identity` 并让该动作不可用——绝不退回"定义 id 补猜"或"取首项"。
 *
 * 刻意不进入身份的引擎派生量（`charged` / `plunging` / `prepared` / `requestBy` /
 * 换人 `from` / `fromReaction`）：它们由状态唯一决定、不是可选动作维度，而采集面无法
 * 表达；把它们放进键会迫使采集侧重实现引擎派生规则（契约禁止）。
 */

import type { AnyState, GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import type {
  ActionIdentityDiagnostic,
  ActionIdentityResolution,
  ActionIdentityV1,
  ActionKind,
  CapturedActionIdentityV1,
  DiceRequirementEntry,
  TargetArea,
  TargetEntityType,
  TargetIdentityV1,
} from "./types.js"
import { ACTION_IDENTITY_SCHEMA, ACTION_KEY_SCHEMA } from "./types.js"

const ACTION_KINDS: readonly ActionKind[] = [
  "useSkill",
  "playCard",
  "switchActive",
  "elementalTuning",
  "declareEnd",
]

export interface ResolveActionIdentityOptions {
  /**
   * 做出本动作的玩家侧。缺省 = `state.currentTurn`。
   * 采集侧应显式传入 trace 的 `side`，避免状态与条目来自不同决策点时读错出战角色。
   */
  who?: 0 | 1
}

/**
 * 引擎动作候选 → 采集面字段（`chosen.actionIdentity` 的同形对象）。
 *
 * 五类动作之外（`chooseActive` 等，不属于本实验动作空间）返回 `null`，由调用方按
 * `missing-action-identity` 排除——**不猜**成任何一类。
 */
export function capturedIdentityFromEngineAction(
  action: ActionInfoWithModification,
): CapturedActionIdentityV1 | null {
  // 五类之外的动作（chooseActive 等）可能连 autoSelectedDice 都没有：先安全取值，
  // 再按 action type 分派；不猜任何一类。
  const autoSelectedDice = Array.isArray(action.autoSelectedDice)
    ? [...action.autoSelectedDice]
    : []
  const base = {
    schemaVersion: ACTION_IDENTITY_SCHEMA,
    requiredCost: costEntriesOf(action.cost),
    autoSelectedDice,
    isFast: typeof action.fast === "boolean" ? action.fast : null,
  } as const
  switch (action.type) {
    case "useSkill":
      return {
        ...base,
        actionKind: "useSkill",
        skillDefinitionId: action.skill.definition.id,
        callerEntityId: action.skill.caller.id,
        targetEntityIds: action.targets.map((t) => t.id),
        mainDamageTargetId: action.mainDamageTargetId ?? null,
      }
    case "playCard":
      return {
        ...base,
        actionKind: "playCard",
        cardDefinitionId: action.skill.caller.definition.id,
        cardId: action.skill.caller.id,
        callerEntityId: action.skill.caller.id,
        targetEntityIds: action.targets.map((t) => t.id),
        willBeEffectless: action.willBeEffectless,
      }
    case "switchActive":
      return {
        ...base,
        actionKind: "switchActive",
        characterId: action.to.id,
        characterDefinitionId: action.to.definition.id,
      }
    case "elementalTuning":
      return {
        ...base,
        actionKind: "elementalTuning",
        removedCardId: action.card.id,
        targetDice: action.result as number,
      }
    case "declareEnd":
      return {
        ...base,
        actionKind: "declareEnd",
      }
    default:
      return null
  }
}

function costEntriesOf(
  cost: ActionInfoWithModification["cost"] | undefined,
): DiceRequirementEntry[] {
  const out: DiceRequirementEntry[] = []
  if (!cost || typeof (cost as { entries?: unknown }).entries !== "function") {
    return out
  }
  for (const [type, count] of cost as Iterable<[number, number]>) {
    out.push({ type, count })
  }
  return out
}

/** 引擎候选 + （可选）观察状态 → 规范化身份。 */
export function resolveEngineActionIdentity(
  action: ActionInfoWithModification,
  opts: { state?: GameState; who?: 0 | 1 } = {},
): ActionIdentityResolution {
  const captured = capturedIdentityFromEngineAction(action)
  if (!captured) {
    return {
      ok: false,
      diagnostics: [{
        code: "missing-action-identity",
        severity: "error",
        module: "action-identity",
        message: `action type "${String((action as { type?: unknown }).type)}" is outside the search-behavior action space`,
        detail: { actionType: (action as { type?: unknown }).type },
      }],
    }
  }
  if (opts.state) {
    return resolveActionIdentity(captured, opts.state, { who: opts.who })
  }
  // 没有状态时仍可构造身份（引擎候选自带定义 id / 实例 id），但目标没有实体种类、
  // 区域与位序 ⇒ 只允许在不需要跨确定化映射的场景使用（如单元测试）。
  return buildIdentity(captured, null, opts.who ?? null)
}

/**
 * 采集面字段 + 恢复状态 → 规范化身份。
 *
 * 解析失败返回 `{ ok: false, diagnostics }`（可多条）；绝不返回部分猜出的身份。
 */
export function resolveActionIdentity(
  fields: CapturedActionIdentityV1,
  state: GameState,
  opts: ResolveActionIdentityOptions = {},
): ActionIdentityResolution {
  const who = opts.who ?? state.currentTurn
  return buildIdentity(fields, state, who)
}

function buildIdentity(
  fields: CapturedActionIdentityV1,
  state: GameState | null,
  who: 0 | 1 | null,
): ActionIdentityResolution {
  const diagnostics: ActionIdentityDiagnostic[] = []
  const fail = (message: string, detail?: Record<string, unknown>): void => {
    diagnostics.push({
      code: "missing-action-identity",
      severity: "error",
      module: "action-identity",
      message,
      detail,
    })
  }

  if (fields.schemaVersion !== ACTION_IDENTITY_SCHEMA) {
    fail(
      `unsupported action identity schema: ${String(fields.schemaVersion)}`,
      { expected: ACTION_IDENTITY_SCHEMA, received: fields.schemaVersion },
    )
    return { ok: false, diagnostics }
  }
  if (!ACTION_KINDS.includes(fields.actionKind)) {
    fail(`unsupported action kind: ${String(fields.actionKind)}`)
    return { ok: false, diagnostics }
  }

  const requiredCost = normaliseCost(fields.requiredCost ?? [])
  const autoSelectedDice = (fields.autoSelectedDice ?? []).map((x) => Number(x))

  const targetIds = fields.targetEntityIds ?? []
  const targets: TargetIdentityV1[] = []
  for (const id of targetIds) {
    const resolved = state ? resolveEntity(state, id) : null
    if (!resolved) {
      diagnostics.push(unresolvedTarget(id, "target"))
      continue
    }
    targets.push(resolved)
  }

  let skillDefinitionId: number | null = null
  let cardDefinitionId: number | null = null
  let callerEntityId: number | null = null
  let mainDamageTargetId: number | null = null
  let switchToCharacterId: number | null = null
  let tuningRemovedCardId: number | null = null
  let tuningTargetDice: number | null = null
  let willBeEffectless: boolean | null = null

  switch (fields.actionKind) {
    case "useSkill": {
      skillDefinitionId = intOrNull(fields.skillDefinitionId)
      if (skillDefinitionId === null) {
        fail("useSkill identity requires skillDefinitionId")
      }
      callerEntityId = intOrNull(fields.callerEntityId)
      if (callerEntityId === null && state !== null && skillDefinitionId !== null) {
        // 采集面没有 caller 字段 ⇒ 按恢复状态解析"谁提供这个技能"。引擎的合法技能
        // 来自出战角色本身**以及它身上的实体**（例如授予技能的状态/装备），所以不能
        // 一律当成出战角色：唯一命中才采用，0 个或多个命中都是显式失败。
        const caller = resolveUseSkillCaller(state, who, skillDefinitionId)
        if (caller.kind === "unique") {
          callerEntityId = caller.entityId
        } else if (caller.kind === "ambiguous") {
          diagnostics.push({
            code: "ambiguous-action-identity",
            severity: "error",
            module: "action-identity",
            message: `skill definition ${String(skillDefinitionId)} is offered by ${String(caller.entityIds.length)} callers; cannot pin the caller`,
            detail: { skillDefinitionId, callerEntityIds: caller.entityIds },
          })
        } else {
          fail(
            `cannot resolve useSkill caller for skill definition ${String(skillDefinitionId)} in the given state`,
            { reason: "caller-unresolved", skillDefinitionId },
          )
        }
      }
      if (fields.mainDamageTargetId !== undefined && fields.mainDamageTargetId !== null) {
        const mainId = intOrNull(fields.mainDamageTargetId)
        if (mainId === null || (state !== null && resolveEntity(state, mainId) === null)) {
          diagnostics.push(unresolvedTarget(mainId ?? -1, "mainDamageTarget", fields.mainDamageTargetId))
        } else {
          mainDamageTargetId = mainId
        }
      }
      break
    }
    case "playCard": {
      cardDefinitionId = intOrNull(fields.cardDefinitionId)
      const cardId = intOrNull(fields.cardId)
      if (cardId !== null && state !== null) {
        const resolved = resolveEntity(state, cardId)
        if (!resolved) {
          diagnostics.push(unresolvedTarget(cardId, "cardId"))
        } else if (cardDefinitionId !== null && resolved.definitionId !== cardDefinitionId) {
          diagnostics.push({
            code: "inconsistent-action-identity",
            severity: "error",
            module: "action-identity",
            message: `playCard cardDefinitionId ${String(cardDefinitionId)} does not match state definition ${String(resolved.definitionId)}`,
            detail: { cardId, cardDefinitionId, resolvedDefinitionId: resolved.definitionId },
          })
        } else {
          cardDefinitionId = resolved.definitionId
        }
      }
      if (cardDefinitionId === null) {
        fail("playCard identity requires cardId or cardDefinitionId")
      }
      callerEntityId = cardId ?? intOrNull(fields.callerEntityId)
      // 采集契约：`willBeEffectless` 只在 true 时落键（旧 trace 的 `effectless: true`
      // 同义），因此缺省 = false；引擎侧恒为 boolean，两侧不会因缺键而错位。
      willBeEffectless = fields.willBeEffectless === undefined || fields.willBeEffectless === null
        ? false
        : boolOrNull(fields.willBeEffectless)
      break
    }
    case "switchActive": {
      switchToCharacterId = intOrNull(fields.characterId)
      if (switchToCharacterId === null) {
        fail("switchActive identity requires characterId")
      } else if (state !== null) {
        const resolved = resolveEntity(state, switchToCharacterId)
        if (!resolved) {
          diagnostics.push(unresolvedTarget(switchToCharacterId, "characterId"))
        } else if (resolved.entityType !== "character") {
          diagnostics.push({
            code: "inconsistent-action-identity",
            severity: "error",
            module: "action-identity",
            message: `switchActive target ${String(switchToCharacterId)} is a ${resolved.entityType}, not a character`,
            detail: { characterId: switchToCharacterId, entityType: resolved.entityType },
          })
        }
        const declaredDef = intOrNull(fields.characterDefinitionId)
        if (declaredDef !== null && resolved && declaredDef !== resolved.definitionId) {
          diagnostics.push({
            code: "inconsistent-action-identity",
            severity: "error",
            module: "action-identity",
            message: `switchActive characterDefinitionId ${String(declaredDef)} does not match state definition ${String(resolved.definitionId)}`,
            detail: { characterId: switchToCharacterId, characterDefinitionId: declaredDef },
          })
        }
      }
      break
    }
    case "elementalTuning": {
      tuningRemovedCardId = intOrNull(fields.removedCardId)
      if (tuningRemovedCardId === null) {
        fail("elementalTuning identity requires removedCardId")
      } else if (state !== null && resolveEntity(state, tuningRemovedCardId) === null) {
        diagnostics.push(unresolvedTarget(tuningRemovedCardId, "removedCardId"))
      }
      tuningTargetDice = intOrNull(fields.targetDice)
      if (tuningTargetDice === null) {
        fail("elementalTuning identity requires targetDice")
      }
      break
    }
    case "declareEnd":
      break
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics }
  }

  const identity: ActionIdentityV1 = {
    schemaVersion: ACTION_KEY_SCHEMA,
    actionKind: fields.actionKind,
    skillDefinitionId,
    cardDefinitionId,
    callerEntityId,
    targets,
    mainDamageTargetId,
    switchToCharacterId,
    tuningRemovedCardId,
    tuningTargetDice,
    requiredCost,
    autoSelectedDice,
    isFast: boolOrNull(fields.isFast),
    willBeEffectless,
  }
  return { ok: true, identity }
}

function intOrNull(v: number | null | undefined): number | null {
  if (v === null || v === undefined) return null
  return Number.isInteger(v) ? v : null
}

function boolOrNull(v: boolean | null | undefined): boolean | null {
  return typeof v === "boolean" ? v : null
}

function normaliseCost(entries: readonly DiceRequirementEntry[]): DiceRequirementEntry[] {
  return entries
    .filter((e) => Number.isFinite(e.type) && Number.isFinite(e.count))
    .map((e) => ({ type: e.type, count: e.count }))
    .sort((a, b) => a.type - b.type)
}

function unresolvedTarget(
  entityId: number,
  role: string,
  raw?: unknown,
): ActionIdentityDiagnostic {
  return {
    code: "unresolved-target-identity",
    severity: "error",
    module: "action-identity",
    message: `cannot resolve ${role} entity id ${String(entityId)} in the given state`,
    detail: { role, entityId, raw: raw ?? entityId },
  }
}

type CallerResolution =
  | { kind: "unique"; entityId: number }
  | { kind: "ambiguous"; entityIds: number[] }
  | { kind: "none" }

/**
 * 在恢复状态里找提供某个 initiative 技能的调用实体（与引擎 `availableActions`
 * 的枚举面一致：出战角色身上的实体技能 + 出战角色自身技能）。
 *
 * 这是**查表**，不是派生规则：只读公开的技能定义字段，不重算费用/目标/充能等。
 */
function resolveUseSkillCaller(
  state: GameState,
  who: 0 | 1 | null,
  skillDefinitionId: number,
): CallerResolution {
  if (who === null) return { kind: "none" }
  const player = state.players[who]
  if (!player) return { kind: "none" }
  const active = player.characters.find((c) => c.id === player.activeCharacterId)
    ?? player.characters[0]
  if (!active) return { kind: "none" }
  const matches: number[] = []
  for (const entity of active.entities) {
    const skills = (entity.definition as { skills?: readonly SkillDefinitionLike[] }).skills ?? []
    for (const skill of skills) {
      if (isInitiativeSelectableSkill(skill) && skill.id === skillDefinitionId) {
        matches.push(entity.id)
      }
    }
  }
  const characterSkills = (active.definition as { skills?: readonly SkillDefinitionLike[] }).skills ?? []
  for (const skill of characterSkills) {
    if (skill.id === skillDefinitionId && skill.initiativeSkillConfig?.hidden !== true) {
      matches.push(active.id)
    }
  }
  const unique = Array.from(new Set(matches))
  if (unique.length === 1) return { kind: "unique", entityId: unique[0] }
  if (unique.length > 1) return { kind: "ambiguous", entityIds: unique }
  return { kind: "none" }
}

interface SkillDefinitionLike {
  readonly id: number
  readonly triggerOn?: string
  readonly skillType?: string
  readonly initiativeSkillConfig?: { readonly hidden?: boolean }
}

function isInitiativeSelectableSkill(skill: SkillDefinitionLike): boolean {
  return skill.triggerOn === "initiative" &&
    skill.skillType !== "playCard" &&
    skill.initiativeSkillConfig?.hidden !== true
}

/** 在状态里按实体 id 解析种类 / 定义 id / 区域 / 位序（解析不出返回 null）。 */
export function resolveEntity(
  state: GameState,
  entityId: number,
): TargetIdentityV1 | null {
  for (let side = 0; side < 2; side++) {
    const player = state.players[side as 0 | 1]
    if (!player) continue
    const areas: Array<[TargetArea, readonly AnyState[]]> = [
      ["characters", player.characters],
      ["hands", player.hands],
      ["pile", player.pile],
      ["combatStatuses", player.combatStatuses],
      ["supports", player.supports],
      ["summons", player.summons],
      ["removedEntities", player.removedEntities],
    ]
    for (const [area, list] of areas) {
      for (let position = 0; position < list.length; position++) {
        const item = list[position]
        if (item.id !== entityId) continue
        const entityType = stateKindOf(item)
        if (!entityType) continue
        return {
          entityId,
          definitionId: item.definition.id,
          entityType,
          side: side as 0 | 1,
          area,
          position,
        }
      }
    }
    // 角色身上的附着物（AttachmentState 只在 characters[i].entities 里可见）。
    for (let charPos = 0; charPos < player.characters.length; charPos++) {
      const character = player.characters[charPos]
      for (let attPos = 0; attPos < character.entities.length; attPos++) {
        const att = character.entities[attPos]
        if (att.id !== entityId) continue
        return {
          entityId,
          definitionId: att.definition.id,
          entityType: "attachment",
          side: side as 0 | 1,
          area: "attachments",
          position: attPos,
        }
      }
    }
  }
  return null
}

function stateKindOf(value: AnyState): TargetEntityType | null {
  const tag = (value.definition as { __definition?: string }).__definition
  if (tag === "characters") return "character"
  if (tag === "entities") return "entity"
  if (tag === "attachments") return "attachment"
  return null
}

/** 便于测试与调试：实体查找结果按 (side, area, position) 的稳定 token。 */
export function targetLookupToken(target: TargetIdentityV1): string {
  return `${target.entityType}:${String(target.side)}:${target.area}:${String(target.position)}:${String(target.definitionId)}`
}
