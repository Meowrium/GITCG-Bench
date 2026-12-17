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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `tactical-dice-slate` 的验收单测：**真引擎当 oracle**。
 *
 * 口径：本模块的全部承诺是「产骰之后引擎会下发的那张表」。所以这里不接受"我认为应该是"——
 * 每个用例都拿真 `Game` 走一遍 io 边界（首个 `action` RPC，立即停）抄下整张表，与本模块的
 * 返回值逐条比对（含 `preview`，因为陈旧预览正是要拦的失败模式）。
 */

import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  exposeState,
  getVersionBehavior,
  type CharacterState,
  type CharacterVariables,
  type EntityState,
  type ExtensionState,
  type GameState,
  type Mutation,
  type PlayerState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity, PbDiceType, type DiceType } from "@gi-tcg/typings"
import type { RpcAction } from "./action-match.js"
import {
  AUDITED_DICE_PRODUCERS,
  BASE_DICE_FACES,
  DICE_SLATE_SCHEMA,
  EXTENSION_PATH_TRIGGERS,
  PATH_TRIGGERS,
  diceProbeAfter,
  diceProbeAfterDetailed,
  isAuditedDiceProducer,
  hasInertHiddenCardListeners,
  samePublicRpcSlate,
  validCountOf,
} from "./tactical-dice-slate.js"

const data = getData(CURRENT_VERSION)

/**
 * 两侧都用"变量全部可由视图重建"的角色：`openPublicCloneFromView` 对声明了视图暴露不到
 * 的变量的角色会拒绝（`unexposed-variables`），那是它的正确行为，fixture 必须避开。
 */
const MY_CHARACTERS = [1208, 1511, 2502] as const
const OPPONENT_CHARACTERS = [1104, 1110, 1501] as const

const PANKRATION = 330002
const WOVEN_ICE = 331101
const PANKRATION_8_DICE = 332023

// ── 真引擎状态（R1 / action 相位 / 自定手牌与骰池）──────────────────────

/**
 * 实体 id 的发号起点（`nextEntityId--` 从这里往下走）。
 *
 * 引擎里 id 迭代器与实体 id **同源同向**：`initPlayerState` 先把双方实体发完，再把
 * `iterators.id` 写成剩下的那个游标（`packages/core/src/game.ts`），所以迭代器恒在**所有既有
 * id 之下**。fixture 必须照这个关系摆，否则引擎新造的实体 id 会与既有实体撞号
 * （preview 里就会出现"新建的实体 id 等于某个角色的 id"），那样测出来的 oracle 本身就是错局面。
 */
let nextEntityId = -8_000_000

/** 引擎自己的 id 迭代器：**低于**全部既有实体 id */
const ENGINE_ID_ITERATOR = -8_500_000

function characterStateOf(defId: number): CharacterState {
  const definition = data.characters.get(defId)
  if (definition === undefined) throw new Error(`unknown character ${defId}`)
  return {
    [StateSymbol]: "character",
    id: nextEntityId--,
    definition,
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs).map(([key, config]) => [key, config.initialValue]),
    ) as CharacterVariables,
    entities: [],
  }
}

function handEntity(defId: number): EntityState {
  const definition = data.entities.get(defId)
  if (definition === undefined) throw new Error(`unknown card ${defId}`)
  return {
    [StateSymbol]: "entity",
    id: nextEntityId--,
    definition,
    variables: {},
    attachments: [],
  } as EntityState
}

function playerStateOf(
  who: 0 | 1,
  characterDefIds: readonly number[],
  dice: readonly DiceType[],
  cards: readonly number[],
  supports: readonly number[] = [],
): PlayerState {
  const characters = characterDefIds.map(characterStateOf)
  return {
    [StateSymbol]: "player",
    who,
    initialPile: [],
    pile: [],
    dice: [...dice],
    activeCharacterId: characters[0].id,
    characters,
    combatStatuses: [],
    summons: [],
    supports: supports.map((defId) => handEntity(defId)) as never,
    hands: cards.map(handEntity),
    removedEntities: [],
    declaredEnd: false,
    // `canCharged` 由引擎在 `actionPhase` 入口按骰数奇偶设置（`packages/core/src/game.ts`），
    // 视图不重建它，所以 fixture 按同一式子预置，两个入口才可比。
    canCharged: dice.length % 2 === 0,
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

/** R1、`action` 相位、`currentTurn = 0` 的真实局面 */
function gameStateOf(
  cards: readonly number[],
  dice: readonly DiceType[],
  supports: readonly number[] = [],
): GameState {
  const extensions = data.extensions
    .values()
    .map((definition): ExtensionState => ({
      [StateSymbol]: "extension",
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
    iterators: { random: 0, id: ENGINE_ID_ITERATOR },
    phase: "action",
    currentTurn: 0,
    extensions,
    roundNumber: 1,
    winner: null,
    players: [
      playerStateOf(0, MY_CHARACTERS, dice, cards, supports),
      playerStateOf(1, OPPONENT_CHARACTERS, [], []),
    ],
  } as GameState
}

// ── 引擎自己的动作表（io 边界，独立于本模块的序列化）──────────────────────

/** 跑到「首个 `action` RPC」抄下整张表并立刻停：这是真引擎产物，可当 oracle */
async function captureActionTable(state: GameState): Promise<RpcAction[]> {
  const game = new Game(state)
  let captured: RpcAction[] | null = null
  for (const who of [0, 1] as const) {
    game.players[who].io.rpc = async (request: unknown) => {
      const req = request as { request?: { $case?: string; value?: { action?: RpcAction[] } } }
      if ((req.request?.$case ?? "") === "action" && captured === null) {
        captured = req.request?.value?.action ?? []
      }
      game.terminate()
      return { response: { $case: "declareEnd", value: {} } } as never
    }
  }
  try {
    await game.start()
  } catch {
    /* terminate 的 reject 是正常收尾 */
  }
  if (captured === null) throw new Error("engine produced no action RPC")
  return captured
}

/**
 * 真引擎口径的「产骰之后」：付骰 ⇒ 加骰（`resetDice` 由引擎 `sortDice` 规范化）⇒ 扣牌 ⇒ 秘传置位。
 *
 * 骰池必须是 `出牌前骰池 − 本动作支付的骰 + 本次产出`：直接写 `added` 会把这局原本的骰子
 * 丢掉，那样得到的"oracle"本身就是错的局面。
 */
/**
 * 给某侧角色挂一个装备/状态实体（照 `EntityState` 形状）。
 *
 * 用途：钉住"审计必须走原始视图"——克隆里角色装备是空的（`view → PublicCharacter` 不带
 * entities），只扫克隆会漏掉它。
 */
function withCharacterEntity(state: GameState, definitionId: number, who: 0 | 1 = 1): GameState {
  const statistics = data.entities.get(definitionId)
  if (statistics === undefined) throw new Error(`unknown entity ${definitionId}`)
  const entity: EntityState = {
    [StateSymbol]: "entity",
    id: nextEntityId--,
    definition: statistics,
    variables: { usage: 2 },
    attachments: [],
  } as EntityState
  const players = [...state.players] as unknown as [PlayerState, PlayerState]
  const player = state.players[who]
  const characters = [...player.characters]
  characters[0] = { ...characters[0], entities: [entity] } as typeof characters[0]
  players[who] = { ...player, characters } as PlayerState
  return { ...state, players } as GameState
}

function playedForReal(
  state: GameState,
  cardId: number,
  paid: readonly PbDiceType[],
  added: readonly PbDiceType[],
  legend: boolean,
): GameState {
  const remaining = [...(state.players[0].dice as unknown as PbDiceType[])]
  for (const face of paid) {
    const index = remaining.indexOf(face)
    if (index < 0) throw new Error(`oracle: paid face ${face} not in pool`)
    remaining.splice(index, 1)
  }
  const game = new Game(state)
  try {
    const mutation: Mutation = {
      type: "resetDice",
      who: 0,
      value: [...remaining, ...added] as unknown as DiceType[],
      reason: "generate",
    }
    game.mutate(mutation)
    const mutated = game.state
    const players = [...mutated.players] as unknown as [PlayerState, PlayerState]
    const self = mutated.players[0]
    players[0] = {
      ...self,
      hands: self.hands.filter((card) => card.id !== cardId),
      legendUsed: legend ? true : self.legendUsed,
    }
    return { ...mutated, players } as GameState
  } finally {
    game.terminate()
  }
}

/** 根动作打出的手牌实体 id（先窄化 `$case`，proto 的 oneof 不是可选字段） */
function playedCardIdOf(action: RpcAction): number {
  const inner = action.action
  if (inner?.$case !== "playCard") throw new Error("root action is not a playCard")
  return inner.value.cardId
}

/** 根动作实际支付的骰面（引擎自动选骰；调用方提交的就是它） */
const paidOf = (action: RpcAction): PbDiceType[] => [...((action.autoSelectedDice ?? []) as PbDiceType[])]

const cardOf = (actions: readonly RpcAction[], cardDefId: number) =>
  actions.find(
    (action) => action.action?.$case === "playCard" && action.action.value.cardDefinitionId === cardDefId,
  )

const twentyOnePairs: PbDiceType[][] = BASE_DICE_FACES.flatMap((a, index) =>
  BASE_DICE_FACES.slice(index + 1).map((b) => [a, b]),
)

/**
 * 预览中新造实体（EntityState 形状）的 id 由各自 id 迭代器发号，克隆与 live 必然不同，
 * 不承载语义 ⇒ 比对时剥掉。
 */
function previewKey(preview: readonly unknown[] | undefined): unknown {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip)
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>
      const isEntity = "definitionId" in record && "id" in record
      const out: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(record)) {
        if (isEntity && key === "id") continue
        out[key] = strip(entry)
      }
      return out
    }
    return value
  }
  return strip(preview ?? [])
}

/** 一条动作的完整指纹（**含 `preview`**：陈旧预览正是要拦的失败模式） */
const fingerprint = (action: RpcAction) =>
  JSON.stringify({
    inner: action.action,
    cost: [...(action.requiredCost ?? [])].map((entry) => `${entry.type}:${entry.count}`),
    dice: [...(action.autoSelectedDice ?? [])],
    validity: action.validity,
    fast: action.isFast,
    preview: previewKey(action.preview),
  })

const OMNI = PbDiceType.OMNI

// ── 审计表 ────────────────────────────────────────────────────────────────

describe("audited dice producers", () => {
  it.each(["v4.0.0", CURRENT_VERSION] as const)("%s: no hidden play-card / generate-dice listeners; other phases remain unknown", v => {
    const d = getData(v)
    expect(hasInertHiddenCardListeners(d, v, PATH_TRIGGERS)).toBe(true)
    expect(hasInertHiddenCardListeners(d, v, new Set(["onGenerateDice", "onBeforePlayCard", "onPlayCard"]))).toBe(true)
    expect(hasInertHiddenCardListeners(d, v, new Set(["onSwitchActive"]))).toBe(false) // 111161, if its owner switches
    expect(hasInertHiddenCardListeners(d, v, new Set(["onEndPhase"]))).toBe(false) // hidden attachment 204
    const foreign = new Map(d.entities)
    const base = foreign.get(111161)!
    foreign.set(base.id, { ...base, skills: base.skills.map(s => s.triggerOn === "onActionPhase" ? { ...s, triggerOn: "onGenerateDice" } as typeof s : s) })
    expect(hasInertHiddenCardListeners({ ...d, entities: foreign }, v, PATH_TRIGGERS)).toBe(false)
  })

  it("rejects any exposed hand attachment, independently of hidden registry certification", async () => {
    const state = gameStateOf([PANKRATION], [])
    const view = exposeState(0, state)
    const actions = await captureActionTable(state)
    view.player[0].handCard[0]!.attachment.push({ id: -99999, definitionId: 204 } as never)
    expect(await diceProbeAfterDetailed(view, 0, actions, cardOf(actions,PANKRATION)!, twentyOnePairs[0]!, data)).toMatchObject({ok:false, refusal:"hand-attachments-present"})
  })

  it("strict public slate only renames created IDs: main target, existing instance and mutation order matter", async () => {
    const state = gameStateOf([PANKRATION], [])
    const view = exposeState(0, state)
    const actions = await captureActionTable(state)
    const normal = actions.find(a => a.action?.$case === "useSkill" && a.action.value.mainDamageTargetId != null)!
    const wrong = structuredClone(normal)
    if (wrong.action?.$case !== "useSkill") throw Error("fixture needs skill damage")
    wrong.action.value.mainDamageTargetId = view.player[1].character[1]!.id
    expect(samePublicRpcSlate(view,[normal],[wrong])).toBe(false)
    const base = { ...normal, preview: [] } as RpcAction
    const created = (id:number, referred:number) => ({...base, preview:[{mutation:{$case:"createEntity",value:{entity:{id, definitionId:114071}}}},{mutation:{$case:"modifyEntityVar",value:{entityId:referred}}}]}) as unknown as RpcAction
    expect(samePublicRpcSlate(view,[created(-100,-100)],[created(-200,-200)])).toBe(true)
    expect(samePublicRpcSlate(view,[created(-100,-300)],[created(-100,-300)])).toBe(false)
    expect(samePublicRpcSlate(view,[normal,base],[base,normal])).toBe(false)
  })
  it("pins 330002 to two distinct base dice and the seven woven cards to one fixed face", () => {
    expect(DICE_SLATE_SCHEMA).toBe("tactical-dice-slate/1")
    expect(AUDITED_DICE_PRODUCERS.get(PANKRATION)).toEqual({ kind: "distinct", count: 2 })
    for (let index = 0; index < BASE_DICE_FACES.length; index++) {
      expect(AUDITED_DICE_PRODUCERS.get(331101 + 100 * index)).toEqual({
        kind: "fixed",
        face: BASE_DICE_FACES[index],
        count: 1,
      })
    }
    // 岩与契约（331802）是"下回合开始产骰"，不进本表。
    expect(isAuditedDiceProducer(331802)).toBe(false)
  })

  /**
   * 钉住"触发集合里每个名字都真实存在、且必须覆盖 `game.ts` 在本路径上必然触发的那些"。
   *
   * 存在理由：旧实现把 `afterAction` / `addDice` / `onDrawCard` / `addCard` / `modifyAction` /
   * `beforeAction` / `onHandCardChanged` 这些 **`EVENT_MAP` 里根本不存在**的名字写进集合，
   * 于是那条审计恒为假 = 静默漏报（该弃权却放行）。用引擎自己的 `EVENT_MAP` 当 oracle。
   */
  it("keeps every audited trigger name real and covers the root play path", async () => {
    // This test-only oracle is source-only. A static import also loads core's private global
    // declarations into gi-agent's TypeScript program alongside the public declaration bundle.
    const sourceOnlyOracle: string = "@gi-tcg/core/builder/internal"
    const oracle: unknown = await import(sourceOnlyOracle)
    if (!oracle || typeof oracle !== "object" || !("EVENT_MAP" in oracle) || !oracle.EVENT_MAP || typeof oracle.EVENT_MAP !== "object") {
      throw new Error("core event registry unavailable")
    }
    const realNames = new Set(Object.keys(oracle.EVENT_MAP))
    for (const name of PATH_TRIGGERS) {
      expect(realNames.has(name), `${name} 不是真实 EventNames`).toBe(true)
    }
    for (const name of EXTENSION_PATH_TRIGGERS) {
      expect(realNames.has(name), `${name} 不是真实 EventNames`).toBe(true)
    }
    // `core/src/game.ts` 在根 play 路径上必然触发的三处：
    // L736 进入行动相位（下一个真实 RPC 之前）、L773–777 动作执行、L923 动作结算完成。
    for (const required of [
      "onBeforeAction",
      "modifyAction0",
      "modifyAction1",
      "modifyAction2",
      "modifyAction3",
      "modifyAction4",
      "onAction",
      "onBeforePlayCard",
      "onPlayCard",
      "onGenerateDice",
      "onDispose",
    ]) {
      expect(PATH_TRIGGERS.has(required), `PATH_TRIGGERS 漏了 ${required}`).toBe(true)
      // 产骰事件不改写 extension 状态，其余都会落在路径上。
      if (required !== "onGenerateDice") {
        expect(EXTENSION_PATH_TRIGGERS.has(required), `EXTENSION_PATH_TRIGGERS 漏了 ${required}`).toBe(true)
      }
    }
  })
})

// ── 核心：R1 空骰打出磐岩盟契（真引擎 oracle）─────────────────────────────

describe("330002 on an empty pool", () => {
  it("reproduces the engine's own next RPC for all 21 dice outcomes", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE, PANKRATION_8_DICE], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    // 空骰局面下磐岩盟契可打出（"仅当剩余骰数为 0"那条过滤成立）。
    expect(root.validity).toBe(ActionValidity.VALID)
    const view = exposeState(0, pre)

    for (const added of twentyOnePairs) {
      const expected = await captureActionTable(
        playedForReal(pre, playedCardIdOf(root), paidOf(root), added, true),
      )
      const probe = await diceProbeAfter(view, 0, preTable, root, added, data)
      expect(probe, `added=${added.join(",")}`).not.toBeNull()
      expect(probe!.actions.map(fingerprint), `added=${added.join(",")}`).toEqual(
        expected.map(fingerprint),
      )
    }
  }, 180_000)

  it("expands the surface instead of reusing the empty-pool VALID subset", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE, PANKRATION_8_DICE], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const probe = (await diceProbeAfter(
      exposeState(0, pre),
      0,
      preTable,
      root,
      [PbDiceType.PYRO, PbDiceType.HYDRO],
      data,
    ))!
    // 0 骰那张表的 VALID 面很小。
    expect(validCountOf(preTable)).toBeLessThan(4)
    // 产骰之后 1 费交织牌 / 换人 / 调和 / 1 费技能都必须真的转为可执行。
    expect(validCountOf(probe.actions)).toBeGreaterThan(validCountOf(preTable) + 2)
    const woven = cardOf(probe.actions, WOVEN_ICE)!
    expect(woven.validity).toBe(ActionValidity.VALID)
    // 交织牌本身 0 费（`autoSelectedDice` 为空是正确的）；要付骰的条目必须由引擎指定了支付面。
    const switcher = probe.actions.find(
      (action) => action.action?.$case === "switchActive" && action.validity === ActionValidity.VALID,
    )!
    expect([...(switcher.autoSelectedDice ?? [])]).toHaveLength(1)
    // 由 NO_DICE 转 VALID 的条目必须带引擎**现算**的 preview（陈旧/空壳预览正是要拦的失败模式）。
    expect(switcher.preview?.length ?? 0).toBeGreaterThan(0)
    // 磐岩盟契自己的 playCard 条目随扣牌消失。
    expect(cardOf(probe.actions, PANKRATION)).toBeUndefined()
  }, 60_000)

  it("reports the post-payment pool and the three state deltas", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const view = exposeState(0, pre)
    const added = [PbDiceType.PYRO, PbDiceType.HYDRO]
    const probe = (await diceProbeAfter(view, 0, preTable, root, added, data))!

    expect(probe.priorDice).toEqual([])
    expect(probe.state.player[0].legendUsed).toBe(true)
    expect(probe.state.player[0].handCard.map((card) => card.definitionId)).toEqual([WOVEN_ICE])
    // 骰序 = 引擎 `sortDice` 规范化之后的结果，与真引擎状态逐项相同。
    expect(probe.state.player[0].dice).toEqual(
      playedForReal(pre, playedCardIdOf(root), paidOf(root), added, true).players[0].dice,
    )
    // 对手一侧一个字段都不动（视图是逐侧投影）。
    expect(probe.state.player[1]).toEqual(view.player[1])
  }, 60_000)
})

// ── 单元素交织 ────────────────────────────────────────────────────────────

describe("woven resonance (single element)", () => {
  it("pays the root cost first, so priorDice is the post-payment pool", async () => {
    const pre = gameStateOf([WOVEN_ICE], [OMNI, OMNI, OMNI])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, WOVEN_ICE)!
    const view = exposeState(0, pre)
    const paid = [...((root.autoSelectedDice ?? []) as PbDiceType[])]
    const probe = (await diceProbeAfter(view, 0, preTable, root, [PbDiceType.CRYO], data))!

    expect(probe.priorDice).toHaveLength(view.player[0].dice.length - paid.length)
    expect(probe.state.player[0].legendUsed).toBe(false)
    const expected = await captureActionTable(
      playedForReal(pre, playedCardIdOf(root), paid, [PbDiceType.CRYO], false),
    )
    expect(probe.actions.map(fingerprint)).toEqual(expected.map(fingerprint))
  }, 60_000)

  it("rejects a face that is not the card's own element", async () => {
    const pre = gameStateOf([WOVEN_ICE], [OMNI, OMNI, OMNI])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, WOVEN_ICE)!
    const view = exposeState(0, pre)
    expect(await diceProbeAfter(view, 0, preTable, root, [PbDiceType.HYDRO], data)).toBeNull()
    expect(await diceProbeAfter(view, 0, preTable, root, [], data)).toBeNull()
    expect(await diceProbeAfter(view, 0, preTable, root, [PbDiceType.CRYO, PbDiceType.CRYO], data)).toBeNull()
  }, 60_000)
})

// ── 弃权面 ────────────────────────────────────────────────────────────────

describe("abstains instead of guessing", () => {
  it("rejects a VALID-subset table (the empty-pool trap)", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const subset = preTable.filter((action) => action.validity === ActionValidity.VALID)
    expect(
      await diceProbeAfter(exposeState(0, pre), 0, subset, root, [PbDiceType.PYRO, PbDiceType.HYDRO], data),
    ).toBeNull()
  }, 60_000)

  it("rejects a table from another moment", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const view = exposeState(0, pre)
    // 掉一条 declareEnd：不是引擎那张整表。
    expect(
      await diceProbeAfter(
        view,
        0,
        preTable.filter((action) => action.action?.$case !== "declareEnd"),
        root,
        [PbDiceType.PYRO, PbDiceType.HYDRO],
        data,
      ),
    ).toBeNull()
    // 视图里的手牌与表不一致（例如传进来的是产骰之后的状态）。
    const withoutCard = {
      ...view,
      player: [
        { ...view.player[0], handCard: view.player[0].handCard.filter((card) => card.id !== playedCardIdOf(root)) },
        view.player[1],
      ],
    } as typeof view
    expect(
      await diceProbeAfter(withoutCard, 0, preTable, root, [PbDiceType.PYRO, PbDiceType.HYDRO], data),
    ).toBeNull()
  }, 60_000)

  it("rejects roots outside the audited set or with targets/effectless", async () => {
    const pre = gameStateOf([PANKRATION], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const view = exposeState(0, pre)
    const added = [PbDiceType.PYRO, PbDiceType.HYDRO]

    const asSkill = {
      ...root,
      action: { $case: "useSkill", value: { skillDefinitionId: 12081, targetIds: [] } },
    } as RpcAction
    expect(await diceProbeAfter(view, 0, preTable, asSkill, added, data)).toBeNull()

    const notAudited = {
      ...root,
      action: { $case: "playCard", value: { ...root.action!.value, cardDefinitionId: 331802 } },
    } as RpcAction
    expect(await diceProbeAfter(view, 0, preTable, notAudited, added, data)).toBeNull()

    const targeted = {
      ...root,
      action: { $case: "playCard", value: { ...root.action!.value, targetIds: [1] } },
    } as RpcAction
    expect(await diceProbeAfter(view, 0, preTable, targeted, added, data)).toBeNull()

    const lowValidity = { ...root, validity: ActionValidity.NO_DICE } as RpcAction
    expect(await diceProbeAfter(view, 0, preTable, lowValidity, added, data)).toBeNull()
  }, 60_000)

  it("abstains when an on-field entity reacts to card play or dice generation", async () => {
    // 322005 = 打出事件牌时触发的支援：它会让"产骰之后"多出本模块看不见的副作用。
    const pre = gameStateOf([PANKRATION], [], [322005])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    expect(
      await diceProbeAfter(exposeState(0, pre), 0, preTable, root, [PbDiceType.PYRO, PbDiceType.HYDRO], data),
    ).toBeNull()
    // 同样局面、没有任何监听实体的场 ⇒ 可证。
    const clean = gameStateOf([PANKRATION], [])
    const cleanTable = await captureActionTable(clean)
    expect(
      await diceProbeAfter(
        exposeState(0, clean), 0, cleanTable, cardOf(cleanTable, PANKRATION)!, [PbDiceType.PYRO, PbDiceType.HYDRO], data,
      ),
    ).not.toBeNull()
  }, 60_000)

  it("Sumeru City excludes the non-talent root but still modifies actual post-slate costs", async () => {
    const pre = gameStateOf([PANKRATION, WOVEN_ICE, WOVEN_ICE], [], [321010])
    const actions = await captureActionTable(pre)
    const root = cardOf(actions,PANKRATION)!
    const added = [PbDiceType.PYRO,PbDiceType.HYDRO]
    const result = await diceProbeAfterDetailed(exposeState(0,pre), 0, actions, root, added, data)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const real = playedForReal(pre, playedCardIdOf(root), paidOf(root), added, true)
    expect(samePublicRpcSlate(exposeState(0,real),await captureActionTable(real),result.surface.actions)).toBe(true)
  })

  it("abstains when an on-field entity consumes extension state the path mutates", async () => {
    /*
     * 323006 留念镜是 `.mutateWhen("onAction", …)` 的 extension，而 `onAction` 在根 play 之后
     * 必然触发（`game.ts` L923）⇒ 影子拿到的 extension 状态（克隆里只有定义初值）与真引擎
     * **已经分叉**。出牌前表对账证明不了这一点，所以必须弃权。
     *
     * 实测这道门对它其实由**更早**的实体触发检查命中（它自己也监听 `modifyAction2`），
     * 两条都指向弃权，能走到那条分支就说明它没有本路径触发器。这里断言实际命中的标签。
     */
    const pre = gameStateOf([PANKRATION], [], [323006])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const result = await diceProbeAfterDetailed(
      exposeState(0, pre),
      0,
      preTable,
      root,
      [PbDiceType.PYRO, PbDiceType.HYDRO],
      data,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.refusal).toBe("unproven-side-effect")
    expect(result.detail).toBe("323006:modifyAction2")
  }, 60_000)

  it("rejects an unaudited character attachment even if its variables could be rebuilt", async () => {
    const base = gameStateOf([PANKRATION], [])
    const state = withCharacterEntity(base, 321010)
    const preTable = await captureActionTable(state)
    const root = cardOf(preTable, PANKRATION)!
    const result = await diceProbeAfterDetailed(
      exposeState(0, state),
      0,
      preTable,
      root,
      [PbDiceType.PYRO, PbDiceType.HYDRO],
      data,
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.refusal).toBe("unproven-side-effect")
    expect(result.detail).toBe("unaudited character equipment/status:321010")
  }, 60_000)

  it("rejects a spec mismatch and a used legend", async () => {
    const pre = gameStateOf([PANKRATION], [])
    const preTable = await captureActionTable(pre)
    const root = cardOf(preTable, PANKRATION)!
    const view = exposeState(0, pre)
    expect(await diceProbeAfter(view, 0, preTable, root, [PbDiceType.PYRO], data)).toBeNull()
    expect(await diceProbeAfter(view, 0, preTable, root, [PbDiceType.PYRO, PbDiceType.PYRO], data)).toBeNull()
    expect(await diceProbeAfter(view, 0, preTable, root, [PbDiceType.PYRO, PbDiceType.OMNI], data)).toBeNull()
    const legendUsed = {
      ...view,
      player: [{ ...view.player[0], legendUsed: true }, view.player[1]],
    } as typeof view
    expect(
      await diceProbeAfter(legendUsed, 0, preTable, root, [PbDiceType.PYRO, PbDiceType.HYDRO], data),
    ).toBeNull()
  }, 60_000)
})
