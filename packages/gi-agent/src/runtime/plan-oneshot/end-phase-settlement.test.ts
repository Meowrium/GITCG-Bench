// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `settleCertifiedCloneEndPhase` 单测：确定终局才 `settled`、其余一律 `unknown` + 原因码。
 *
 * 状态在本文件里自建（不借 `engine-fixture` 的对手阵容）：审计表只收录了
 * 凯亚 1103 / 重云 1104 / 烟绯 1308 / 心海 1205 / 可莉 1306 这五个角色的**全量**技能，
 * 且 `end-phase` 用途不收任何角色被动。`engine-fixture` 的默认对手含 1315（自有变量 +
 * 技能不在表内），既过不了审计、也不该为了"过表"去特判它，所以这里只用朴素可信阵容：
 * 双方均为上表角色，结束阶段实体只用奥兹 114011（`end-phase` 表在册、变量可从视图重建）。
 *
 * 入口状态一律由 `endPhaseEntryStateOf` 产出——那是生产侧真正喂进来的形状；
 * 手工另开一局"双方都宣布结束"不是可复制的前置，本文件不那样做。
 */

import { describe, expect, it, vi } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  getVersionBehavior,
  type CharacterState,
  type CharacterVariables,
  type EntityState,
  type GameState,
  type PlayerState,
} from "@gi-tcg/core"
import { DiceType } from "@gi-tcg/core/builder"
import getData from "@gi-tcg/data"
import { endPhaseEntryStateOf } from "./turn-solver.js"
import { EndPhaseSettlementTimeoutError, settleCertifiedCloneEndPhase } from "./end-phase-settlement.js"

const data = getData(CURRENT_VERSION)

let nextEntityId = -8_000_000
const nextId = (): number => nextEntityId--

/** 我方出战角色（第一个）与后台 */
const OWN_CHARACTERS = [1103, 1104, 1308] as const
/** 奥兹：`end-phase` 表在册，结束阶段对敌方出战角色造成 1 点雷伤 */
const OZ = 114011
/** 雷暴云：`end-phase` 面是纯伤害，但 `onChangeVariable`（gainUsage）读对手手牌身份 */
const THUNDERCLOUD = 205
/** 化海月：只在 `action` 表里（可能被技能生成），不在 `end-phase` 表 */
const KOKOMI_SUMMON = 112051
/** 凯亚天赋（装备实体）：公开视图不重建角色附着 */
const KAEYA_TALENT = 211031
/** 岩与契约·生效中：唯一触发是 `onActionPhase`（下一回合行动相位），结束阶段绝不可能跑 */
const DELAYED_MEMBER = 303182
/** 岩与契约本体（事件牌）：不在 `end-phase` 表、也不在点名表 ⇒ 不可作为场上条件成员 */
const DELAYED_CARD = 331802

function characterState(defId: number, hp: number | undefined): CharacterState {
  const definition = data.characters.get(defId)
  if (definition === undefined) throw new Error(`unknown character ${defId}`)
  const variables = Object.fromEntries(
    Object.entries(definition.varConfigs).map(([key, config]) => [key, config.initialValue]),
  ) as CharacterVariables
  return {
    [StateSymbol]: "character",
    id: nextId(),
    definition,
    variables: hp === undefined ? variables : { ...variables, health: hp },
    entities: [],
  }
}

function entityState(defId: number): EntityState {
  const definition = data.entities.get(defId)
  if (definition === undefined) throw new Error(`unknown entity ${defId}`)
  return {
    [StateSymbol]: "entity",
    id: nextId(),
    definition,
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs).map(([key, config]) => [key, config.initialValue]),
    ),
    attachments: [],
  } as EntityState
}

interface SideSpec {
  readonly characters: readonly number[]
  /** 每个角色的血量（下标对齐 `characters`；省略 = 定义初值） */
  readonly hp?: readonly number[]
  readonly summons?: readonly number[]
  readonly combatStatuses?: readonly number[]
}

function playerState(who: 0 | 1, spec: SideSpec, dice: number): PlayerState {
  const characters = spec.characters.map((defId, index) =>
    characterState(defId, spec.hp?.[index]),
  )
  return {
    [StateSymbol]: "player",
    who,
    initialPile: [],
    pile: [],
    dice: Array.from({ length: dice }, () => DiceType.Omni),
    activeCharacterId: characters[0].id,
    characters,
    combatStatuses: (spec.combatStatuses ?? []).map((defId) => entityState(defId)),
    summons: (spec.summons ?? []).map((defId) => entityState(defId)),
    supports: [],
    hands: [],
    removedEntities: [],
    // 双方都已宣布结束（`endPhaseEntryStateOf` 会把这两项清回 false）
    declaredEnd: true,
    canCharged: false,
    canPlunging: false,
    hasDefeated: false,
    legendUsed: false,
    skipNextTurn: false,
    defeatedSwitching: false,
    roundSkillLog: new Map(),
    phaseDamageLog: [],
    phaseReactionLog: [],
  } as PlayerState
}

/** 一份双方均已宣布结束的 action 相位状态 */
function bothEndedActionState(own: SideSpec, enemy: SideSpec): GameState {
  const extensions = data.extensions
    .values()
    .map((definition) => ({
      [StateSymbol]: "extension" as const,
      definition,
      state: definition.initialState,
    }))
    .toArray()
  return {
    [StateSymbol]: "game",
    data,
    config: {
      initialDiceCount: 8,
      initialHandsCount: 5,
      maxDiceCount: 16,
      maxHandsCount: 10,
      maxPileCount: 200,
      maxRoundsCount: 15,
      maxSummonsCount: 4,
      maxSupportsCount: 4,
      randomSeed: 0,
    },
    versionBehavior: getVersionBehavior(CURRENT_VERSION),
    iterators: { random: 0, id: nextId() },
    phase: "action",
    currentTurn: 0,
    extensions,
    roundNumber: 1,
    winner: null,
    players: [playerState(0, own, 8), playerState(1, enemy, 0)],
  } as unknown as GameState
}

/** 生产口径的入口状态：`phase: "end"`、`declaredEnd` 清回 false、`currentTurn` 翻转 */
function entryState(own: SideSpec, enemy: SideSpec): GameState {
  return endPhaseEntryStateOf(bothEndedActionState(own, enemy))
}

/** 就地换掉某一侧的角色列表（用于构造"已全灭""带附着"之类的分支） */
function withCharacters(
  state: GameState,
  side: 0 | 1,
  characters: readonly CharacterState[],
): GameState {
  const players = [state.players[0], state.players[1]] as [
    GameState["players"][0],
    GameState["players"][1],
  ]
  players[side] = {
    ...players[side],
    characters,
    activeCharacterId: characters[0].id,
  } as GameState["players"][0]
  return { ...state, players } as GameState
}

const singleSummon = (defId: number): SideSpec => ({
  characters: OWN_CHARACTERS,
  summons: [defId],
})

describe("settleCertifiedCloneEndPhase：只有确定终局才 settled", () => {
  it("奥兹 114011 打死单敌 1 血 ⇒ settled，死集全量双侧、winner = 本方", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const enemyId = state.players[1].characters[0].id
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: enemyId,
      targetKind: "team",
    })
    // 形状就是求解器的 EndPhaseSettlement：不夹带 proved / 增量死集之类的自造字段
    expect(result).toEqual({ status: "settled", deadInstanceIds: [enemyId], winner: 0 })
    expect(result.deadInstanceIds).not.toContain(state.players[0].characters[0].id)
  }, 30_000)

  it("结算方向反过来（敌方奥兹打死我方唯一角色）⇒ winner = 对手，死集给出我方实例", async () => {
    const state = entryState(
      { characters: [1103], hp: [1] },
      { characters: [1104], summons: [OZ] },
    )
    const ownId = state.players[0].characters[0].id
    const enemyId = state.players[1].characters[0].id
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      // 目标是敌方实例（未被击杀）：结算读数与目标无关，goalReached 由调用方判
      targetId: enemyId,
      targetKind: "character",
    })
    expect(result).toEqual({ status: "settled", deadInstanceIds: [ownId], winner: 1 })
  }, 30_000)

  it("结束阶段没打死人 ⇒ unknown（走到 stepRound 时牌已经抽了，不能拿「没死」当读数）", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [10] })
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: state.players[1].characters[0].id,
      targetKind: "character",
    })
    expect(result).toEqual({ status: "unknown", reason: "draw-entered-without-game-end" })
  }, 30_000)

  it("场上没有 end-phase 实体、也没有任何触发 ⇒ 同样不做「没死」的读数", async () => {
    const state = entryState({ characters: OWN_CHARACTERS }, { characters: [1103] })
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "unknown", reason: "draw-entered-without-game-end" })
  }, 30_000)

  it("只打死出战角色、队伍没全灭 ⇒ 引擎要阵亡补位，本函数不替任何一方选 ⇒ unknown", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103, 1104], hp: [1] })
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: state.players[1].characters[0].id,
      targetKind: "character",
    })
    expect(result).toEqual({ status: "unknown", reason: "rpc:chooseActive" })
  }, 30_000)
})

describe("settleCertifiedCloneEndPhase：入口形状与版本", () => {
  it("action 相位状态直接喂进来 ⇒ unknown（入口必须是 endPhaseEntryStateOf 的产物）", async () => {
    const action = bothEndedActionState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const result = await settleCertifiedCloneEndPhase({
      state: action,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "unknown", reason: "not-end-phase-entry:action" })
  }, 30_000)

  it("已经分出胜负的状态 ⇒ unknown", async () => {
    const base = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const state = { ...base, winner: 0 } as GameState
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "unknown", reason: "game-already-decided" })
  }, 30_000)

  it("入口就有一侧全灭 ⇒ unknown（那不是还在进行的分支）", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const dead = {
      ...state.players[1].characters[0],
      variables: { ...state.players[1].characters[0].variables, alive: 0 },
    } as CharacterState
    const result = await settleCertifiedCloneEndPhase({
      state: withCharacters(state, 1, [dead]),
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "unknown", reason: "entry-team-already-dead" })
  }, 30_000)

  it("目标实例不在敌方 ⇒ unknown/target-not-found", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: -1,
      targetKind: "character",
    })
    expect(result).toEqual({ status: "unknown", reason: "target-not-found" })
  }, 30_000)

  it("该版本没有可信审计表 ⇒ unknown（不拿当前版本的表套旧局）", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const result = await settleCertifiedCloneEndPhase(
      { state, ownSide: 0, targetId: 0, targetKind: "team" },
      "v3.3.0" as never,
    )
    expect(result).toEqual({ status: "unknown", reason: "no-audit-table:v3.3.0" })
  }, 30_000)
})

describe("settleCertifiedCloneEndPhase：墙钟超时边界", () => {
  it("自定义 timeoutMs: 0 ⇒ 保留默认兼容行为，返回 unknown: timeout", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const start = vi.spyOn(Game.prototype, "start").mockImplementation(() => new Promise<0 | 1 | null>(() => {}))
    try {
      const result = await settleCertifiedCloneEndPhase(
        { state, ownSide: 0, targetId: 0, targetKind: "team" },
        CURRENT_VERSION,
        { timeoutMs: 0 },
      )
      expect(result).toEqual({ status: "unknown", reason: "timeout" })
    } finally {
      start.mockRestore()
    }
  })

  it("failOnTimeout: true ⇒ 抛出显式超时错误，不静默按 unknown 决策", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const start = vi.spyOn(Game.prototype, "start").mockImplementation(() => new Promise<0 | 1 | null>(() => {}))
    try {
      const pending = settleCertifiedCloneEndPhase(
        { state, ownSide: 0, targetId: 0, targetKind: "team" },
        CURRENT_VERSION,
        { timeoutMs: 0, failOnTimeout: true },
      )
      await expect(pending).rejects.toBeInstanceOf(EndPhaseSettlementTimeoutError)
      await expect(pending).rejects.toThrow("End-phase settlement timed out after 0 ms")
    } finally {
      start.mockRestore()
    }
  })
})

describe("settleCertifiedCloneEndPhase：当下分支上的独立审计", () => {
  it("角色技能不在 action 表（含其被动）⇒ unknown，且原因码列出全部未审技能", async () => {
    const state = entryState(
      { characters: [1103], summons: [OZ] },
      { characters: [1309], hp: [10] },
    )
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result.status).toBe("unknown")
    expect(result.reason).toMatch(/^unaudited-skills:/)
    // 1309 的被动 13096.01 也在其中：被动不会因为"没主动用"就漏审
    expect(result.reason).toContain("13096.01")
  }, 30_000)

  it("实体不在 end-phase 表（化海月只在 action 表）⇒ unknown", async () => {
    const state = entryState(
      { characters: OWN_CHARACTERS, summons: [KOKOMI_SUMMON] },
      { characters: [1103], hp: [1] },
    )
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "unknown", reason: `unaudited-endphase-entities:${KOKOMI_SUMMON}` })
  }, 30_000)

  it("实体触发面越过 end-phase 面（雷暴云的 gainUsage 读对手手牌）⇒ unknown，不跑引擎", async () => {
    const state = entryState(
      { characters: OWN_CHARACTERS, summons: [THUNDERCLOUD] },
      { characters: [1103], hp: [1] },
    )
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({
      status: "unknown",
      reason: `entity-trigger-not-audited:${THUNDERCLOUD}:onChangeVariable`,
    })
  }, 30_000)

  it("角色附着在场 ⇒ unknown（公开视图不重建附着）", async () => {
    const state = entryState(singleSummon(OZ), { characters: [1103], hp: [1] })
    const active = state.players[0].characters[0]
    const attached = {
      ...active,
      entities: [entityState(KAEYA_TALENT)],
    } as CharacterState
    const result = await settleCertifiedCloneEndPhase({
      state: withCharacters(state, 0, [
        attached,
        ...state.players[0].characters.slice(1),
      ]),
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({
      status: "unknown",
      reason: `character-attachments-present:${attached.definition.id}`,
    })
  }, 30_000)
})

describe("settleCertifiedCloneEndPhase：下一回合才生效的条件成员", () => {
  it("岩与契约·生效中 303182 在场不影响终局读数 ⇒ settled（迟效牌不该把证据打成 unknown）", async () => {
    const state = entryState(
      { characters: OWN_CHARACTERS, summons: [OZ], combatStatuses: [DELAYED_MEMBER] },
      { characters: [1103], hp: [1] },
    )
    const enemyId = state.players[1].characters[0].id
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: enemyId,
      targetKind: "team",
    })
    expect(result).toEqual({ status: "settled", deadInstanceIds: [enemyId], winner: 0 })
  }, 30_000)

  it("结构条件不成立就不放行：同样与迟效牌相关、但未点名且不在表内 ⇒ 仍拒", async () => {
    // 331802 是产出 303182 的事件牌本体：不在 end-phase 表、也不在点名表
    const state = entryState(
      { characters: OWN_CHARACTERS, combatStatuses: [DELAYED_CARD] },
      { characters: [1103], hp: [1] },
    )
    const result = await settleCertifiedCloneEndPhase({
      state,
      ownSide: 0,
      targetId: 0,
      targetKind: "team",
    })
    expect(result).toEqual({
      status: "unknown",
      reason: `unaudited-endphase-entities:${DELAYED_CARD}`,
    })
  }, 30_000)
})
