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
 * action-identity 单元测试（纯逻辑，不跑引擎）。
 *
 * 覆盖 t10 验收：
 * - 同技能 / 同卡不同目标不合并；角色目标与非角色目标、目标顺序、重复项、
 *   调和弃牌与目标骰面、费用构成、实例身份都可区分；
 * - 打乱引擎动作顺序后：规范化表、`legalActionHash`、按 `actionKey` 的并列裁决不变；
 * - 重复 `actionKey` ⇒ ambiguous，不任取一个；
 * - 跨确定化键不含实例 id、按公开身份对齐；映射失败不取首项、写诊断。
 */

import { describe, expect, it } from "vitest"
import { StateSymbol, type AnyState, type GameState } from "@gi-tcg/core"
import type { ActionInfoWithModification } from "../../../runtime/adapters/internal-types.js"
import {
  actionInstanceSignature,
  actionKeyOfIdentity,
  areScoresTied,
  buildCanonicalActionTable,
  canonicalIdentityJson,
  canonicalTieBreak,
  capturedIdentityFromEngineAction,
  compareUtf8,
  crossDeterminizationKeyOfEngineAction,
  crossDeterminizationKeyOfIdentity,
  legalActionHashOfEntries,
  mapRetainedRootsToDeterminization,
  resolveActionIdentity,
  resolveEngineActionIdentity,
  resolveEntity,
  scoreTieTolerance,
  selectTieSet,
  sha256Hex,
  sortActionKeys,
} from "./index.js"

// ---------------------------------------------------------------------------
// 假状态：只含身份生成需要的字段（角色 / 手牌 / 支援 / 召唤 / 状态 / 附着物）。
// ---------------------------------------------------------------------------

function fakeCharacter(
  id: number,
  definitionId: number,
  entities: AnyState[] = [],
  skills: Array<{ id: number; hidden?: boolean }> = [],
): AnyState {
  return {
    [StateSymbol]: "character",
    id,
    definition: {
      __definition: "characters",
      id: definitionId,
      skills: skills.map((skill) => ({
        id: skill.id,
        triggerOn: "initiative",
        skillType: "normal",
        initiativeSkillConfig: { hidden: skill.hidden === true },
      })),
    },
    entities,
    variables: {},
  } as unknown as AnyState
}

function fakeEntity(id: number, definitionId: number, type = "support"): AnyState {
  return {
    [StateSymbol]: "entity",
    id,
    definition: { __definition: "entities", id: definitionId, type },
    variables: {},
    attachments: [],
  } as unknown as AnyState
}

function fakeAttachment(id: number, definitionId: number): AnyState {
  return {
    [StateSymbol]: "attachment",
    id,
    definition: { __definition: "attachments", id: definitionId },
    variables: {},
  } as unknown as AnyState
}

interface PlayerParts {
  characters?: AnyState[]
  hands?: AnyState[]
  pile?: AnyState[]
  supports?: AnyState[]
  summons?: AnyState[]
  combatStatuses?: AnyState[]
  removedEntities?: AnyState[]
}

function fakePlayer(who: 0 | 1, parts: PlayerParts): never {
  const characters = parts.characters ?? []
  return {
    [StateSymbol]: "player",
    who,
    characters,
    activeCharacterId: characters[0]?.id ?? -1,
    hands: parts.hands ?? [],
    pile: parts.pile ?? [],
    supports: parts.supports ?? [],
    summons: parts.summons ?? [],
    combatStatuses: parts.combatStatuses ?? [],
    removedEntities: parts.removedEntities ?? [],
    dice: [],
  } as never
}

function fakeState(
  self: PlayerParts,
  opp: PlayerParts = {},
  currentTurn: 0 | 1 = 0,
): GameState {
  return {
    [StateSymbol]: "game",
    currentTurn,
    players: [fakePlayer(0, self), fakePlayer(1, opp)],
  } as unknown as GameState
}

function findStateObject(state: GameState, entityId: number): AnyState {
  for (const player of state.players) {
    const lists = [
      player.characters,
      player.hands,
      player.pile,
      player.combatStatuses,
      player.supports,
      player.summons,
      player.removedEntities,
    ] as ReadonlyArray<readonly AnyState[]>
    for (const list of lists) {
      for (const item of list) {
        if (item.id === entityId) return item
        for (const att of (item as { entities?: AnyState[] }).entities ?? []) {
          if (att.id === entityId) return att
        }
      }
    }
  }
  throw new Error(`entity ${entityId} not found in fake state`)
}

// ---------------------------------------------------------------------------
// 假动作：字段形状与引擎候选一致（只填身份生成用到的部分）。
// ---------------------------------------------------------------------------

function fakeUseSkill(args: {
  skillDefinitionId: number
  callerId: number
  targetIds?: number[]
  mainDamageTargetId?: number
  cost?: Array<[number, number]>
  autoSelectedDice?: number[]
  fast?: boolean
  state: GameState
}): ActionInfoWithModification {
  return {
    type: "useSkill",
    who: 0,
    skill: {
      caller: findStateObject(args.state, args.callerId),
      definition: { id: args.skillDefinitionId },
    },
    targets: (args.targetIds ?? []).map((id) => findStateObject(args.state, id)),
    ...(args.mainDamageTargetId !== undefined
      ? { mainDamageTargetId: args.mainDamageTargetId }
      : {}),
    fast: args.fast ?? false,
    validity: 0,
    cost: new Map(args.cost ?? []),
    autoSelectedDice: args.autoSelectedDice ?? [],
  } as unknown as ActionInfoWithModification
}

function fakePlayCard(args: {
  cardDefinitionId: number
  cardId: number
  targetIds?: number[]
  cost?: Array<[number, number]>
  fast?: boolean
  willBeEffectless?: boolean
  state: GameState
}): ActionInfoWithModification {
  return {
    type: "playCard",
    who: 0,
    skill: {
      caller: findStateObject(args.state, args.cardId),
      definition: { id: args.cardDefinitionId },
    },
    targets: (args.targetIds ?? []).map((id) => findStateObject(args.state, id)),
    fast: args.fast ?? false,
    willBeEffectless: args.willBeEffectless ?? false,
    validity: 0,
    cost: new Map(args.cost ?? []),
    autoSelectedDice: [],
  } as unknown as ActionInfoWithModification
}

function fakeSwitch(args: { toId: number; state: GameState }): ActionInfoWithModification {
  return {
    type: "switchActive",
    who: 0,
    from: null,
    to: findStateObject(args.state, args.toId),
    fromReaction: false,
    fast: true,
    validity: 0,
    cost: new Map(),
    autoSelectedDice: [],
  } as unknown as ActionInfoWithModification
}

function fakeTuning(args: {
  cardId: number
  targetDice: number
  state: GameState
}): ActionInfoWithModification {
  return {
    type: "elementalTuning",
    who: 0,
    card: findStateObject(args.state, args.cardId),
    result: args.targetDice,
    fast: true,
    validity: 0,
    cost: new Map([[0, 1]]),
    autoSelectedDice: [],
  } as unknown as ActionInfoWithModification
}

function fakeDeclareEnd(): ActionInfoWithModification {
  return {
    type: "declareEnd",
    who: 0,
    fast: true,
    validity: 0,
    cost: new Map(),
    autoSelectedDice: [],
  } as unknown as ActionInfoWithModification
}

// ---------------------------------------------------------------------------
// 标准夹具：己方角色 -11/-12/-13，对方角色 -21/-22/-23，手牌 -31/-32（同定义）。
// ---------------------------------------------------------------------------

function standardState(instanceShift = 0): GameState {
  const s = instanceShift
  return fakeState(
    {
      characters: [
        fakeCharacter(-11 - s, 1102, [], [{ id: 11011 }, { id: 11012 }]),
        fakeCharacter(-12 - s, 1104),
        fakeCharacter(-13 - s, 1106),
      ],
      hands: [fakeEntity(-31 - s, 312001, "eventCard"), fakeEntity(-32 - s, 312001, "eventCard")],
      supports: [fakeEntity(-41 - s, 300001)],
      summons: [fakeEntity(-51 - s, 301001, "summon")],
    },
    {
      characters: [
        fakeCharacter(-21 - s, 1202),
        fakeCharacter(-22 - s, 1204),
        fakeCharacter(-23 - s, 1206),
      ],
      supports: [fakeEntity(-42 - s, 300002)],
    },
  )
}

function idsOf(instanceShift = 0) {
  const sh = (base: number): number => base - instanceShift
  return {
    selfActive: sh(-11),
    selfBench: sh(-12),
    selfBench2: sh(-13),
    oppActive: sh(-21),
    oppBench: sh(-22),
    handA: sh(-31),
    handB: sh(-32),
    selfSupport: sh(-41),
    selfSummon: sh(-51),
    oppSupport: sh(-42),
  }
}

function keyOfUseSkill(
  state: GameState,
  args: { skillDefinitionId?: number; targetIds?: number[]; mainDamageTargetId?: number; callerId?: number; cost?: Array<[number, number]> },
): string {
  const ids = idsOf()
  const action = fakeUseSkill({
    state,
    skillDefinitionId: args.skillDefinitionId ?? 11011,
    callerId: args.callerId ?? ids.selfActive,
    targetIds: args.targetIds,
    mainDamageTargetId: args.mainDamageTargetId,
    cost: args.cost,
  })
  const resolved = resolveEngineActionIdentity(action, { state })
  if (!resolved.ok) throw new Error(`identity failed: ${JSON.stringify(resolved.diagnostics)}`)
  return actionKeyOfIdentity(resolved.identity).actionKey
}

// ---------------------------------------------------------------------------

describe("actionKey：状态内完整身份", () => {
  it("同技能不同角色目标 ⇒ 不同 actionKey", () => {
    const state = standardState()
    const ids = idsOf()
    const a = keyOfUseSkill(state, { targetIds: [ids.oppActive], mainDamageTargetId: ids.oppActive })
    const b = keyOfUseSkill(state, { targetIds: [ids.oppBench], mainDamageTargetId: ids.oppBench })
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it("目标顺序与重复项进入键（不排序、不去重）", () => {
    const state = standardState()
    const ids = idsOf()
    const ab = keyOfUseSkill(state, { targetIds: [ids.oppActive, ids.selfBench] })
    const ba = keyOfUseSkill(state, { targetIds: [ids.selfBench, ids.oppActive] })
    const aab = keyOfUseSkill(state, { targetIds: [ids.oppActive, ids.oppActive] })
    const a = keyOfUseSkill(state, { targetIds: [ids.oppActive] })
    expect(ab).not.toBe(ba)
    expect(aab).not.toBe(a)
  })

  it("角色目标与非角色目标可区分（同定义 id 也不合并）", () => {
    // 构造一个角色与一个支援实体共用定义 id 100，确保区分来自实体种类而非定义 id。
    const state = fakeState(
      {
        characters: [fakeCharacter(-11, 100)],
        supports: [fakeEntity(-41, 100)],
      },
      { characters: [fakeCharacter(-21, 200)] },
    )
    const asCharacter = keyOfUseSkill(state, { targetIds: [-11] })
    const asSupport = keyOfUseSkill(state, { targetIds: [-41] })
    expect(asCharacter).not.toBe(asSupport)
    const resolvedChar = resolveEngineActionIdentity(
      fakeUseSkill({ state, skillDefinitionId: 11011, callerId: -11, targetIds: [-11] }),
      { state },
    )
    const resolvedSupport = resolveEngineActionIdentity(
      fakeUseSkill({ state, skillDefinitionId: 11011, callerId: -11, targetIds: [-41] }),
      { state },
    )
    if (!resolvedChar.ok || !resolvedSupport.ok) throw new Error("identity failed")
    expect(resolvedChar.identity.targets[0].entityType).toBe("character")
    expect(resolvedSupport.identity.targets[0].entityType).toBe("entity")
  })

  it("主伤害目标（不在 targets 里的自动目标）可区分", () => {
    const state = standardState()
    const ids = idsOf()
    const a = keyOfUseSkill(state, { mainDamageTargetId: ids.oppActive })
    const b = keyOfUseSkill(state, { mainDamageTargetId: ids.oppBench })
    expect(a).not.toBe(b)
  })

  it("调和弃牌实例与目标骰面都可区分", () => {
    const state = standardState()
    const ids = idsOf()
    const resolveTuning = (cardId: number, dice: number) =>
      resolveEngineActionIdentity(
        fakeTuning({ state, cardId, targetDice: dice }),
        { state },
      )
    const r1 = resolveTuning(ids.handA, 3)
    const r2 = resolveTuning(ids.handB, 3)
    const r3 = resolveTuning(ids.handA, 5)
    if (!r1.ok || !r2.ok || !r3.ok) throw new Error("tuning identity failed")
    // 两张同定义手牌是不同的实例（身份必须能区分实例，不按定义 id 合并）
    expect(actionKeyOfIdentity(r1.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(r2.identity).actionKey)
    expect(actionKeyOfIdentity(r1.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(r3.identity).actionKey)
  })

  it("费用构成按骰面数值规范化：插入顺序无关，计数与骰面进入键", () => {
    const state = standardState()
    const ids = idsOf()
    const forward = keyOfUseSkill(state, {
      targetIds: [ids.oppActive],
      cost: [[3, 2], [1, 1]],
    })
    const reversed = keyOfUseSkill(state, {
      targetIds: [ids.oppActive],
      cost: [[1, 1], [3, 2]],
    })
    const differentCount = keyOfUseSkill(state, {
      targetIds: [ids.oppActive],
      cost: [[3, 3], [1, 1]],
    })
    expect(forward).toBe(reversed)
    expect(forward).not.toBe(differentCount)
  })

  it("不同动作类型 / 技能定义 / 卡牌定义都可区分", () => {
    const state = standardState()
    const ids = idsOf()
    const skillA = keyOfUseSkill(state, { skillDefinitionId: 11011, targetIds: [ids.oppActive] })
    const skillB = keyOfUseSkill(state, { skillDefinitionId: 11012, targetIds: [ids.oppActive] })
    // 卡牌定义由恢复状态解析 ⇒ 换定义必须换状态（同状态下不允许两个定义）。
    const stateA = fakeState(
      { characters: [fakeCharacter(-11, 1102)], hands: [fakeEntity(-31, 312001, "eventCard")] },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const stateB = fakeState(
      { characters: [fakeCharacter(-11, 1102)], hands: [fakeEntity(-31, 312002, "eventCard")] },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const resolveCard = (cardState: GameState) =>
      resolveEngineActionIdentity(
        fakePlayCard({ state: cardState, cardDefinitionId: 0, cardId: -31, targetIds: [-11] }),
        { state: cardState },
      )
    const cardA = resolveCard(stateA)
    const cardB = resolveCard(stateB)
    if (!cardA.ok || !cardB.ok) throw new Error("card identity failed")
    expect(skillA).not.toBe(skillB)
    expect(cardA.identity.cardDefinitionId).toBe(312001)
    expect(cardB.identity.cardDefinitionId).toBe(312002)
    expect(actionKeyOfIdentity(cardA.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(cardB.identity).actionKey)
  })

  it("同卡不同目标、同卡不同手牌实例都可区分（playCard）", () => {
    const state = standardState()
    const ids = idsOf()
    const resolveCard = (cardId: number, targetId: number) =>
      resolveEngineActionIdentity(
        fakePlayCard({ state, cardDefinitionId: 0, cardId, targetIds: [targetId] }),
        { state },
      )
    const toActive = resolveCard(ids.handA, ids.selfActive)
    const toBench = resolveCard(ids.handA, ids.selfBench)
    const otherCopy = resolveCard(ids.handB, ids.selfActive)
    if (!toActive.ok || !toBench.ok || !otherCopy.ok) throw new Error("card identity failed")
    // 同一张手牌、不同目标 ⇒ 两个身份（不得按卡牌定义合并）
    expect(actionKeyOfIdentity(toActive.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(toBench.identity).actionKey)
    expect(toActive.identity.targets[0].entityId).toBe(ids.selfActive)
    expect(toBench.identity.targets[0].entityId).toBe(ids.selfBench)
    // 同一张牌的两个手牌实例 ⇒ 两个身份（实例身份进入键）
    expect(actionKeyOfIdentity(toActive.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(otherCopy.identity).actionKey)
    expect(toActive.identity.cardDefinitionId).toBe(otherCopy.identity.cardDefinitionId)
  })

  it("换人动作按换入角色区分", () => {
    const state = standardState()
    const ids = idsOf()
    const r1 = resolveEngineActionIdentity(fakeSwitch({ state, toId: ids.selfBench }), { state })
    const r2 = resolveEngineActionIdentity(fakeSwitch({ state, toId: ids.selfBench2 }), { state })
    if (!r1.ok || !r2.ok) throw new Error("switch identity failed")
    expect(actionKeyOfIdentity(r1.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(r2.identity).actionKey)
  })

  it("声明结束动作：单键、可复现", () => {
    const state = standardState()
    const r = resolveEngineActionIdentity(fakeDeclareEnd(), { state })
    if (!r.ok) throw new Error("declareEnd identity failed")
    expect(actionKeyOfIdentity(r.identity).actionKey)
      .toBe(actionKeyOfIdentity(r.identity).actionKey)
    expect(r.identity.targets).toEqual([])
  })
})

describe("resolve：采集面与引擎侧同一规则", () => {
  it("采集面字段 → 身份与引擎侧逐字节一致", () => {
    const state = standardState()
    const ids = idsOf()
    const action = fakeUseSkill({
      state,
      skillDefinitionId: 11011,
      callerId: ids.selfActive,
      targetIds: [ids.oppActive],
      mainDamageTargetId: ids.oppActive,
      cost: [[1, 2]],
    })
    const captured = capturedIdentityFromEngineAction(action)
    if (!captured) throw new Error("captured identity missing")
    const fromCapture = resolveActionIdentity(captured, state, { who: 0 })
    const fromEngine = resolveEngineActionIdentity(action, { state, who: 0 })
    if (!fromCapture.ok || !fromEngine.ok) throw new Error("identity failed")
    expect(canonicalIdentityJson(fromCapture.identity))
      .toBe(canonicalIdentityJson(fromEngine.identity))
  })

  it("采集面缺 callerEntityId 时由状态解析出战角色", () => {
    const state = standardState()
    const ids = idsOf()
    const captured = {
      schemaVersion: "search-behavior-action/1" as const,
      actionKind: "useSkill" as const,
      skillDefinitionId: 11011,
      targetEntityIds: [ids.oppActive],
      requiredCost: [],
      autoSelectedDice: [],
      isFast: false,
    }
    const resolved = resolveActionIdentity(captured, state, { who: 0 })
    if (!resolved.ok) throw new Error("identity failed")
    expect(resolved.identity.callerEntityId).toBe(ids.selfActive)
  })

  it("目标解析不出 ⇒ unresolved-target-identity，且不产出身份", () => {
    const state = standardState()
    const resolved = resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "useSkill",
        skillDefinitionId: 11011,
        targetEntityIds: [-999],
        requiredCost: [],
        autoSelectedDice: [],
      },
      state,
    )
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.diagnostics.map((d) => d.code)).toContain("unresolved-target-identity")
  })

  it("必要字段缺失 ⇒ missing-action-identity（不猜）", () => {
    const state = standardState()
    const noSkill = resolveActionIdentity(
      { schemaVersion: "search-behavior-action/1", actionKind: "useSkill" },
      state,
    )
    const noDice = resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "elementalTuning",
        removedCardId: -31,
      },
      state,
    )
    expect(noSkill.ok).toBe(false)
    expect(noDice.ok).toBe(false)
    if (noSkill.ok || noDice.ok) return
    expect(noSkill.diagnostics[0].code).toBe("missing-action-identity")
    expect(noDice.diagnostics[0].code).toBe("missing-action-identity")
  })

  it("playCard 的 cardDefinitionId 与状态不一致 ⇒ inconsistent-action-identity", () => {
    const state = standardState()
    const resolved = resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "playCard",
        cardId: idsOf().handA,
        cardDefinitionId: 999999,
      },
      state,
    )
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.diagnostics.map((d) => d.code)).toContain("inconsistent-action-identity")
  })

  it("五类之外的动作 ⇒ missing-action-identity", () => {
    const state = standardState()
    const resolved = resolveEngineActionIdentity(
      { type: "chooseActive" } as unknown as ActionInfoWithModification,
      { state },
    )
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.diagnostics[0].code).toBe("missing-action-identity")
  })

  it("实体授予的技能按状态解析 caller（不一律当成出战角色）", () => {
    const state = fakeState(
      {
        characters: [({
          [StateSymbol]: "character",
          id: -11,
          definition: {
            __definition: "characters",
            id: 1102,
            skills: [{
              id: 11011,
              triggerOn: "initiative",
              skillType: "normal",
              initiativeSkillConfig: { hidden: false },
            }],
          },
          entities: [{
            [StateSymbol]: "entity",
            id: -61,
            definition: {
              __definition: "entities",
              id: 300001,
              type: "status",
              skills: [{
                id: 22011,
                triggerOn: "initiative",
                skillType: "normal",
                initiativeSkillConfig: { hidden: false },
              }],
            },
            variables: {},
            attachments: [],
          }],
          variables: {},
        } as unknown) as AnyState],
      },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const capture = (skillDefinitionId: number) => resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "useSkill",
        skillDefinitionId,
        targetEntityIds: [],
        requiredCost: [],
        autoSelectedDice: [],
        isFast: false,
      },
      state,
      { who: 0 },
    )
    const entitySkill = capture(22011)
    const characterSkill = capture(11011)
    if (!entitySkill.ok || !characterSkill.ok) throw new Error("caller resolution failed")
    expect(entitySkill.identity.callerEntityId).toBe(-61)
    expect(characterSkill.identity.callerEntityId).toBe(-11)
  })

  it("同一技能定义被多个实体提供 ⇒ ambiguous-action-identity（不任取一个）", () => {
    const granted = (entityId: number): AnyState => ({
      [StateSymbol]: "entity",
      id: entityId,
      definition: {
        __definition: "entities",
        id: 300000 + entityId * -1,
        type: "status",
        skills: [{
          id: 22011,
          triggerOn: "initiative",
          skillType: "normal",
          initiativeSkillConfig: { hidden: false },
        }],
      },
      variables: {},
      attachments: [],
    } as unknown as AnyState)
    const state = fakeState(
      {
        characters: [{
          [StateSymbol]: "character",
          id: -11,
          definition: { __definition: "characters", id: 1102, skills: [] },
          entities: [granted(-61), granted(-62)],
          variables: {},
        } as unknown as AnyState],
      },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const resolved = resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "useSkill",
        skillDefinitionId: 22011,
        targetEntityIds: [],
        requiredCost: [],
        autoSelectedDice: [],
        isFast: false,
      },
      state,
      { who: 0 },
    )
    expect(resolved.ok).toBe(false)
    if (resolved.ok) return
    expect(resolved.diagnostics.map((d) => d.code)).toContain("ambiguous-action-identity")
  })

  it("playCard 缺 willBeEffectless 时按采集契约视为 false，与引擎侧一致", () => {
    const state = fakeState(
      {
        characters: [fakeCharacter(-11, 1102)],
        hands: [fakeEntity(-31, 312001, "eventCard")],
      },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const engine = resolveEngineActionIdentity(
      fakePlayCard({
        state,
        cardDefinitionId: 312001,
        cardId: -31,
        targetIds: [-11],
        willBeEffectless: false,
      }),
      { state },
    )
    const capture = resolveActionIdentity(
      {
        schemaVersion: "search-behavior-action/1",
        actionKind: "playCard",
        cardId: -31,
        cardDefinitionId: 312001,
        targetEntityIds: [-11],
        requiredCost: [],
        autoSelectedDice: [],
        isFast: false,
      },
      state,
      { who: 0 },
    )
    if (!engine.ok || !capture.ok) throw new Error("playCard identity failed")
    expect(canonicalIdentityJson(capture.identity)).toBe(canonicalIdentityJson(engine.identity))
  })

  it("附着物目标解析为 attachment 类型", () => {
    const state = fakeState(
      { characters: [fakeCharacter(-11, 1102, [fakeAttachment(-61, 208)])] },
      { characters: [fakeCharacter(-21, 1202)] },
    )
    const resolved = resolveEntity(state, -61)
    expect(resolved?.entityType).toBe("attachment")
    expect(resolved?.definitionId).toBe(208)
  })
})

describe("canonicalActionTable：顺序无关与歧义", () => {
  function slate(state: GameState): ActionInfoWithModification[] {
    const ids = idsOf()
    return [
      fakeUseSkill({ state, skillDefinitionId: 11011, callerId: ids.selfActive, targetIds: [ids.oppActive], mainDamageTargetId: ids.oppActive }),
      fakeUseSkill({ state, skillDefinitionId: 11011, callerId: ids.selfActive, targetIds: [ids.oppBench], mainDamageTargetId: ids.oppBench }),
      fakeUseSkill({ state, skillDefinitionId: 11012, callerId: ids.selfActive, targetIds: [ids.oppActive] }),
      fakePlayCard({ state, cardDefinitionId: 312001, cardId: ids.handA, targetIds: [ids.selfActive] }),
      fakePlayCard({ state, cardDefinitionId: 312001, cardId: ids.handB, targetIds: [ids.selfActive] }),
      fakeSwitch({ state, toId: ids.selfBench }),
      fakeTuning({ state, cardId: ids.handA, targetDice: 3 }),
      fakeTuning({ state, cardId: ids.handB, targetDice: 3 }),
      fakeDeclareEnd(),
    ]
  }

  it("打乱引擎动作顺序不改变表、哈希与并列裁决", () => {
    const state = standardState()
    const actions = slate(state)
    const table = buildCanonicalActionTable(actions, { state })
    const shuffled = [8, 3, 0, 7, 1, 5, 2, 6, 4].map((i) => actions[i])
    const tableShuffled = buildCanonicalActionTable(shuffled, { state })

    expect(tableShuffled.actionKeys).toEqual(table.actionKeys)
    expect(tableShuffled.legalActionHash).toBe(table.legalActionHash)
    expect(tableShuffled.entries.map((e) => e.readableIdentityJson))
      .toEqual(table.entries.map((e) => e.readableIdentityJson))
    // 原始下标映射随之改变，但可回填
    expect(tableShuffled.entries.map((e) => e.originalIndex))
      .not.toEqual(table.entries.map((e) => e.originalIndex))
    for (const entry of tableShuffled.entries) {
      const original = shuffled[entry.originalIndex]
      const originalEntry = buildCanonicalActionTable([original], { state }).entries[0]
      expect(entry.actionKey).toBe(originalEntry.actionKey)
    }
    // 按 actionKey 的并列裁决在两种顺序下相同
    const scores = table.entries.map(() => 1)
    const permutedScores = tableShuffled.actionKeys.map(() => 1)
    expect(
      canonicalTieBreak(table.entries.map((e, i) => ({ actionKey: e.actionKey, score: scores[i] })))?.actionKey,
    ).toBe(
      canonicalTieBreak(tableShuffled.actionKeys.map((key, i) => ({ actionKey: key, score: permutedScores[i] })))?.actionKey,
    )
  })

  it("表中条目按 actionKey UTF-8 升序", () => {
    const state = standardState()
    const table = buildCanonicalActionTable(slate(state), { state })
    expect(table.actionKeys).toEqual(sortActionKeys(table.actionKeys))
    for (let i = 1; i < table.actionKeys.length; i++) {
      expect(compareUtf8(table.actionKeys[i - 1], table.actionKeys[i])).toBeLessThanOrEqual(0)
    }
  })

  it("重复 actionKey ⇒ ambiguous-action-identity，且不进入 eligible 集合", () => {
    const state = standardState()
    const ids = idsOf()
    const duplicate = fakeUseSkill({
      state,
      skillDefinitionId: 11011,
      callerId: ids.selfActive,
      targetIds: [ids.oppActive],
    })
    const table = buildCanonicalActionTable([duplicate, fakeDeclareEnd(), { ...duplicate } as ActionInfoWithModification], { state })
    expect(table.ambiguousActionKeys).toHaveLength(1)
    expect(table.duplicates[0].originalIndices).toEqual([0, 2])
    expect(table.eligibleActionKeys).not.toContain(table.ambiguousActionKeys[0])
    expect(table.diagnostics.some((d) => d.code === "ambiguous-action-identity")).toBe(true)
    const ambiguousEntries = table.entries.filter((e) => e.ambiguous)
    expect(ambiguousEntries).toHaveLength(2)
  })

  it("legalActionHash 只依赖规范化表（不含引擎下标）", () => {
    const state = standardState()
    const table = buildCanonicalActionTable(slate(state), { state })
    const reordered = table.entries.slice().reverse()
    expect(legalActionHashOfEntries(reordered)).toBe(table.legalActionHash)
  })

  it("identity 失败的动作记 failedOriginalIndices 且不进入表", () => {
    const state = standardState()
    const broken = {
      type: "chooseActive",
    } as unknown as ActionInfoWithModification
    const table = buildCanonicalActionTable([broken, fakeDeclareEnd()], { state })
    expect(table.failedOriginalIndices).toEqual([0])
    expect(table.entries).toHaveLength(1)
    expect(table.diagnostics[0].originalIndex).toBe(0)
  })
})

describe("canonical：哈希与并列", () => {
  it("actionKey = sha256(规范化 JSON) 全 64 位", () => {
    const state = standardState()
    const ids = idsOf()
    const resolved = resolveEngineActionIdentity(
      fakeUseSkill({ state, skillDefinitionId: 11011, callerId: ids.selfActive, targetIds: [ids.oppActive] }),
      { state },
    )
    if (!resolved.ok) throw new Error("identity failed")
    const json = canonicalIdentityJson(resolved.identity)
    const { actionKey, readableIdentityJson } = actionKeyOfIdentity(resolved.identity)
    expect(readableIdentityJson).toBe(json)
    expect(actionKey).toBe(sha256Hex(json))
    expect(actionKey).toHaveLength(64)
  })

  it("规范化 JSON 显式写 null / 空数组，不省略键", () => {
    const state = standardState()
    const resolved = resolveEngineActionIdentity(fakeDeclareEnd(), { state })
    if (!resolved.ok) throw new Error("identity failed")
    const json = canonicalIdentityJson(resolved.identity)
    expect(json).toContain('"skillDefinitionId":null')
    expect(json).toContain('"targets":[]')
    expect(json).toContain('"requiredCost":[]')
    expect(Object.keys(JSON.parse(json))).toHaveLength(14)
  })

  it("并列容差 = 1e-9 * max(1, |a|, |b|)，并列集合按 actionKey 排序", () => {
    expect(scoreTieTolerance(0.5, 0.5)).toBeCloseTo(1e-9)
    expect(scoreTieTolerance(1e6, 0)).toBeCloseTo(1e-3)
    expect(areScoresTied(0.5, 0.5 + 1e-10)).toBe(true)
    expect(areScoresTied(0.5, 0.5001)).toBe(false)
    const entries = [
      { actionKey: "ff", score: 2 },
      { actionKey: "aa", score: 2 },
      { actionKey: "00", score: 1 },
    ]
    expect(selectTieSet(entries).map((e) => e.actionKey)).toEqual(["aa", "ff"])
    expect(canonicalTieBreak(selectTieSet(entries))?.actionKey).toBe("aa")
    expect(selectTieSet([{ actionKey: "x", score: Number.NaN }])).toEqual([])
  })
})

describe("crossDeterminizationKey：公开身份与映射", () => {
  it("不含实例 id：实例编号整体平移后键不变", () => {
    const a = standardState(0)
    const b = standardState(1000)
    const idsA = idsOf(0)
    const idsB = idsOf(1000)
    const actionA = fakeUseSkill({
      state: a,
      skillDefinitionId: 11011,
      callerId: idsA.selfActive,
      targetIds: [idsA.oppActive, idsA.selfBench],
      mainDamageTargetId: idsA.oppActive,
    })
    const actionB = fakeUseSkill({
      state: b,
      skillDefinitionId: 11011,
      callerId: idsB.selfActive,
      targetIds: [idsB.oppActive, idsB.selfBench],
      mainDamageTargetId: idsB.oppActive,
    })
    const keyA = crossDeterminizationKeyOfEngineAction(actionA, a)
    const keyB = crossDeterminizationKeyOfEngineAction(actionB, b)
    if (!keyA.ok || !keyB.ok) throw new Error("cross key failed")
    expect(keyA.crossDeterminizationKey).toBe(keyB.crossDeterminizationKey)
    expect(keyA.crossDeterminizationKey).not.toContain(String(idsA.oppActive))
    // actionKey 反而必须随实例 id 改变（状态内完整身份）
    const idA = resolveEngineActionIdentity(actionA, { state: a })
    const idB = resolveEngineActionIdentity(actionB, { state: b })
    if (!idA.ok || !idB.ok) throw new Error("identity failed")
    expect(actionKeyOfIdentity(idA.identity).actionKey)
      .not.toBe(actionKeyOfIdentity(idB.identity).actionKey)
  })

  it("目标不同 / 目标顺序不同 / 主伤害目标不同 ⇒ 跨确定化键不同", () => {
    const state = standardState()
    const ids = idsOf()
    const key = (args: { targetIds?: number[]; mainDamageTargetId?: number }) => {
      const r = crossDeterminizationKeyOfEngineAction(
        fakeUseSkill({
          state,
          skillDefinitionId: 11011,
          callerId: ids.selfActive,
          targetIds: args.targetIds,
          mainDamageTargetId: args.mainDamageTargetId,
        }),
        state,
      )
      if (!r.ok) throw new Error("cross key failed")
      return r.crossDeterminizationKey
    }
    expect(key({ targetIds: [ids.oppActive] })).not.toBe(key({ targetIds: [ids.oppBench] }))
    expect(key({ targetIds: [ids.oppActive, ids.selfBench] }))
      .not.toBe(key({ targetIds: [ids.selfBench, ids.oppActive] }))
    expect(key({ mainDamageTargetId: ids.oppActive })).not.toBe(key({ mainDamageTargetId: ids.oppBench }))
  })

  it("同技能不同目标在跨确定化键上也不合并", () => {
    const state = standardState()
    const ids = idsOf()
    const keys = [ids.oppActive, ids.oppBench].map((targetId) => {
      const r = crossDeterminizationKeyOfEngineAction(
        fakeUseSkill({ state, skillDefinitionId: 11011, callerId: ids.selfActive, targetIds: [targetId] }),
        state,
      )
      if (!r.ok) throw new Error("cross key failed")
      return r.crossDeterminizationKey
    })
    expect(new Set(keys).size).toBe(2)
  })

  it("映射：缺失 ⇒ 诊断且不取首项", () => {
    const result = mapRetainedRootsToDeterminization({
      rootActionKeys: ["ak0", "ak1"],
      rootPublicKeys: ["k0", "k1"],
      rootInstanceSignatures: ["s0", "s1"],
      detPublicKeys: ["k0"],
      detInstanceSignatures: ["s0"],
      determinizationIndex: 3,
    })
    expect(result.localIndices).toEqual([0, null])
    expect(result.diagnostics).toHaveLength(1)
    expect(result.diagnostics[0].code).toBe("cross-determinization-unmapped")
    expect(result.diagnostics[0].detail?.reason).toBe("missing")
    expect(result.diagnostics[0].detail?.determinizationIndex).toBe(3)
  })

  it("映射：公开键重复时用实例签名唯一化；不唯一 ⇒ unmapped（不取首项）", () => {
    const unique = mapRetainedRootsToDeterminization({
      rootActionKeys: ["ak0", "ak1"],
      rootPublicKeys: ["k", "k"],
      rootInstanceSignatures: ["a", "b"],
      detPublicKeys: ["k", "k"],
      detInstanceSignatures: ["b", "a"],
      determinizationIndex: 0,
    })
    expect(unique.localIndices).toEqual([1, 0])

    const ambiguous = mapRetainedRootsToDeterminization({
      rootActionKeys: ["ak0", "ak1"],
      rootPublicKeys: ["k", "k"],
      rootInstanceSignatures: ["x", "y"],
      detPublicKeys: ["k", "k"],
      detInstanceSignatures: ["a", "b"],
      determinizationIndex: 0,
    })
    expect(ambiguous.localIndices).toEqual([null, null])
    expect(ambiguous.diagnostics.map((d) => d.detail?.reason)).toEqual(["duplicate", "duplicate"])
  })

  it("映射：两个保留根落到同一确定化动作 ⇒ 两者都 unmapped（inconsistent）", () => {
    const result = mapRetainedRootsToDeterminization({
      rootActionKeys: ["ak0", "ak1"],
      rootPublicKeys: ["k", "k"],
      rootInstanceSignatures: ["s", "s"],
      detPublicKeys: ["k"],
      detInstanceSignatures: ["s"],
      determinizationIndex: 1,
    })
    expect(result.localIndices).toEqual([null, null])
    expect(result.mappedLocalIndices).toEqual([])
    expect(result.diagnostics.map((d) => d.detail?.reason)).toContain("inconsistent")
  })
})
