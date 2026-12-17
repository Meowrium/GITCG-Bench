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
 * tactical-public-engine —— 回合内求解器的**公开信息引擎克隆**（Stage2 的地基，零估值、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * L110-121（模块一：行动权有界的多步确定性斩杀链）与 L169-174（阶段二验收：零全知不变性、
 * 行动权/躲切对照）。提案把求解器定位为「严格玩家公开视图、有界行动权证明、无叶值模型」，
 * 本文件实现这条边界里**唯一需要碰引擎**的那一半：把一手真实引擎状态收敛成一份**只含公开
 * 信息**的观察，再从这份观察重建一个**确定性**引擎克隆，并在克隆上枚举己方 slate / 步进 /
 * 枚举「固定骰色产生之后」的 slate（供 `turn-solver.ts` 与未来的执行层接入使用）。
 *
 * ## 三条不可协商的边界（都可执行验证，见同目录 `tactical-public-engine.test.ts`）
 *
 * 1. **观察类型里没有私有字段**：{@link PublicObservation} 是手写的公开投影——对手手牌只有
 *    张数（`hand` 字段为 `null`，`handCount` 是张数），双方牌堆只有张数（`pileCount`），
 *    随机数种子与游标**根本不存在于类型里**。因此「求解器读了隐藏信息」在类型层就写不出来。
 *    生产入口只消费 `viewObservationOf`。`rawStateObservationOf` 专供离线引擎 fixture。
 * 2. **克隆是确定性的**：`config.randomSeed` 与 `iterators.random` 一律替换为
 *    {@link PUBLIC_CLONE_RNG_CURSOR}（**不读** live 种子/游标），`iterators.id` 由公开 id
 *    下界推出（不读 live 计数器），牌堆/对手手牌置空。同一份观察 ⇒ 逐字节同克隆。
 * 3. **随机与未知一律可见**：步进结果带三类机械读数——{@link PublicStepResult.hazards}
 *    （克隆自身游标是否前进 = 该步是否消费了引擎随机数；是否动到牌堆 = 是否依赖隐藏牌序）、
 *    `uncontrolledChoices`（该步是否弹出「由某一方选择」的 RPC，例如阵亡补位 `chooseActive`）。
 *    任何一项非空都不是「证明」，调用方（`turn-solver.ts`）必须弃权。
 *
 * ## 为什么步进不用 `SimAdapter`
 *
 * `SimAdapter.step` 用 `getCachedLegalActionsWithMeta(state).full` 把调用方的动作对象映射回
 * 引擎下标，而那张表是按 `state.currentTurn` 算的。求解器要处理「轮到的一方已 `declaredEnd`」
 * 的状态（此时引擎先 `switchTurn` 再索要动作，L118 的 `forced_window` 就靠这条语义），
 * 下标映射会算到错的表上。本文件改为**按描述匹配 RPC 实际下发的动作表**
 * （`useSkill.skillDefinitionId` / `playCard.cardId|cardDefinitionId` /
 * `switchActive.characterDefinitionId` / `elementalTuning.removedCardId`），与真实玩家从
 * 候选里挑动作同构；动作表里没有该描述就明确报 `rejected`，绝不猜一个下标塞给引擎。
 */

import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  getVersionBehavior,
  type AttachmentDefinition,
  type AttachmentState,
  type CharacterDefinition,
  type CharacterState,
  type EntityDefinition,
  type EntityState,
  type ExtensionState,
  type GameData,
  type GameState,
  type Notification,
  type PhaseType,
  type PlayerIO,
  type PlayerState,
  type RpcResponse,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity, DiceType, PbEntityArea, type ExposedMutation } from "@gi-tcg/typings"
import type {
  PbCharacterState as PbCharacter,
  PbEntityState as PbEntity,
  PbGameState as PbViewState,
} from "@gi-tcg/typings"
import { checkDice, chooseDice } from "@gi-tcg/utils"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import { getCachedLegalActions, getCachedLegalActionsWithMeta } from "../adapters/legal-actions-cache.js"
import {
  resolveTacticalVersion,
  trustedTacticalAuditOf,
  type TacticalAuditEntry,
  type TacticalAuditPurpose,
} from "./tactical-audit.js"

// ── 常量 ──────────────────────────────────────────────────────────────────

/** 观察面 schema（改动即口径断点） */
export const TACTICAL_PUBLIC_SCHEMA = "tactical-public/2" as const

/**
 * 克隆的**规范**随机游标（`iterators.random` 初值）。
 *
 * 它是常量而不是 live 游标：读 live 游标等于读了「这一局后面会掷出什么」，而求解器只允许
 * 用「未知」。克隆里的随机性由 {@link PublicStepResult.hazards}.random 显式暴露，绝不被
 * 当成已实现的结果。
 */
export const PUBLIC_CLONE_RNG_CURSOR = 20261209

/**
 * 克隆自造实例 id 的基准（`iterators.id` 初值）。与公开 id 的下界取更小者再留一段余量，
 * 避免与既有实体 id 撞号（撞号会让 mutation 的 target 指向错的对象）。
 */
export const PUBLIC_CLONE_ID_BASE = -2_000_000

/**
 * 掷骰面的闭集（与引擎 `(stepRandom % 8) + 1` 同域；不含 `UNSPECIFIED`，也不含 `omni`）。
 *
 * 这里写**数字字面量**而不是 `DiceType.CRYO` 之类的枚举成员：本模块顶层会被若干上层模块
 * 间接引入，而 `@gi-tcg/typings` 的枚举在循环初始化窗口里可能尚未就绪——那样这个数组会在
 * 模块求值期变成 `[undefined × 7]`，产骰枚举随即静默退化成 1 种结果（实测会，且没有任何
 * 报错）。数字与 `DiceType` 的对应关系钉在下面的注释里，并由单测断言 `TACTICAL_DICE_FACES`
 * 逐项等于枚举成员。
 */
export const TACTICAL_DICE_FACES: readonly DiceType[] = [
  1, // DiceType.CRYO
  2, // DiceType.HYDRO
  3, // DiceType.PYRO
  4, // DiceType.ELECTRO
  5, // DiceType.ANEMO
  6, // DiceType.GEO
  7, // DiceType.DENDRO
]

// ── 公开观察（类型层不含私有字段）────────────────────────────────────────

export type TacticalSide = 0 | 1

/** 公开角色（血量/充能/附着/是否存活都在公开面：`variables` 原样，但只对场上角色） */
export interface PublicCharacter {
  readonly entities: readonly PublicEntity[]
  readonly id: number
  readonly defId: number
  readonly variables: Readonly<Record<string, number>>
}

/** 公开实体（附着/召唤物/支援/状态：usages 等 `variables` 是公开读数） */
export interface PublicEntity {
  readonly id: number
  readonly defId: number
  readonly variables: Readonly<Record<string, number>>
  readonly attachments: readonly PublicEntity[]
}

/** 手牌的可公开部分：己方有 id + defId；对手**没有**身份，只有张数 */
export type PublicHandCard = PublicEntity

export interface PublicPlayer {
  readonly who: TacticalSide
  readonly characters: readonly PublicCharacter[]
  readonly activeCharacterId: number
  /**
   * 骰面：己方 = 真实骰面；对手 = `null`（对手骰色不在公开视图里，只有张数）。
   * 重建克隆时对手骰一律按 `omni` 补齐——那是**最坏情况**（对手可支付任意 cost），
   * 只会让证明更保守，不会让证明更强。
   */
  readonly dice: readonly DiceType[] | null
  readonly diceCount: number
  /** 己方手牌（身份公开给本人）；对手 = `null` */
  readonly hand: readonly PublicHandCard[] | null
  readonly handCount: number
  /** 牌堆**只剩张数**：牌序与牌表构成都不是公开信息 */
  readonly pileCount: number
  readonly combatStatuses: readonly PublicEntity[]
  readonly supports: readonly PublicEntity[]
  readonly summons: readonly PublicEntity[]
  readonly declaredEnd: boolean
  readonly legendUsed: boolean
  readonly canCharged: boolean
  readonly canPlunging: boolean
  readonly hasDefeated: boolean
  readonly skipNextTurn: boolean
  readonly defeatedSwitching: boolean
  /** 本回合已使用技能（公开事实：双方都看得见谁放过什么） */
  readonly roundSkillLog: readonly (readonly [number, readonly number[]])[]
}

/** 一份**只含公开信息**的对局观察：随机种子 / 游标 / 隐藏牌序 / 对手手牌身份都不在类型里 */
export interface PublicObservation {
  readonly schema: typeof TACTICAL_PUBLIC_SCHEMA
  /** 观察者（= 求解器服务的执舵侧） */
  readonly side: TacticalSide
  readonly phase: PhaseType
  readonly currentTurn: TacticalSide
  readonly roundNumber: number
  readonly winner: 0 | 1 | null
  readonly players: readonly [PublicPlayer, PublicPlayer]
}

// ── 边界：live state → 公开观察 ───────────────────────────────────────────

function publicCharacterOf(ch: CharacterState): PublicCharacter {
  return { id: ch.id, defId: ch.definition.id, variables: { ...ch.variables }, entities: ch.entities.map(publicEntityOf) }
}

function publicAttachmentOf(a: AttachmentState): PublicEntity {
  return { id: a.id, defId: a.definition.id, variables: { ...a.variables }, attachments: [] }
}

function publicEntityOf(e: EntityState): PublicEntity {
  return {
    id: e.id,
    defId: e.definition.id,
    variables: { ...e.variables },
    attachments: e.attachments.map(publicAttachmentOf),
  }
}

function publicPlayerOf(player: PlayerState, side: TacticalSide): PublicPlayer {
  const isSelf = player.who === side
  return {
    who: player.who,
    characters: player.characters.map(publicCharacterOf),
    activeCharacterId: player.activeCharacterId,
    // 己方骰面公开给本人；对手骰色在公开视图里是 UNSPECIFIED，故只留张数
    dice: isSelf ? [...player.dice] : null,
    diceCount: player.dice.length,
    hand: isSelf ? player.hands.map(publicEntityOf) : null,
    handCount: player.hands.length,
    // 牌堆只留张数（顺序与构成都不是公开信息）
    pileCount: player.pile.length,
    combatStatuses: player.combatStatuses.map(publicEntityOf),
    supports: player.supports.map(publicEntityOf),
    summons: player.summons.map(publicEntityOf),
    declaredEnd: player.declaredEnd,
    legendUsed: player.legendUsed,
    canCharged: player.canCharged,
    canPlunging: player.canPlunging,
    hasDefeated: player.hasDefeated,
    skipNextTurn: player.skipNextTurn,
    defeatedSwitching: player.defeatedSwitching,
    roundSkillLog: [...player.roundSkillLog.entries()].map(
      ([defId, skillIds]) => [defId, [...skillIds]] as const,
    ),
  }
}

/** Offline test fixture adapter only. Unlike a current player view, a fixture directly supplies
 * flags, round skill history and full entity variable bags. Never use in a live player policy. */
export function rawStateObservationOf(input: { state: GameState; side: TacticalSide }): PublicObservation {
  const { state, side } = input
  return {
    schema: TACTICAL_PUBLIC_SCHEMA,
    side,
    phase: state.phase,
    currentTurn: state.currentTurn,
    roundNumber: state.roundNumber,
    winner: state.winner,
    players: [
      publicPlayerOf(state.players[0], side),
      publicPlayerOf(state.players[1], side),
    ] as const,
  }
}

// ── 观察 → 确定性克隆 ────────────────────────────────────────────────────

function characterStateOf(data: GameData, definition: CharacterDefinition, pub: PublicCharacter): CharacterState {
  return {
    [StateSymbol]: "character",
    id: pub.id,
    definition,
    variables: { ...pub.variables } as CharacterState["variables"],
    entities: entitiesOf(data, pub.entities),
  }
}

function attachmentStateOf(definition: AttachmentDefinition, pub: PublicEntity): AttachmentState {
  return {
    [StateSymbol]: "attachment",
    id: pub.id,
    definition,
    variables: { ...pub.variables } as AttachmentState["variables"],
  }
}

function entityStateOf(
  definition: EntityDefinition,
  pub: PublicEntity,
  attachments: ReadonlyMap<number, AttachmentDefinition>,
): EntityState {
  return {
    [StateSymbol]: "entity",
    id: pub.id,
    definition,
    variables: { ...pub.variables } as EntityState["variables"],
    attachments: pub.attachments.map((a) => {
      const def = attachments.get(a.defId)
      if (def === undefined) throw new Error(`[tactical-public-engine] 未知附着定义 ${a.defId}`)
      return attachmentStateOf(def, a)
    }),
  }
}

/**
 * 克隆依赖的静态数据 + **这一局的数据版本**。
 *
 * `version` 必须由调用方按本局实际版本传入（例如配对局是 `v4.0.0` 就传 `"v4.0.0"`）：
 * 用当前版本的数据/versionBehavior 去套旧局会让克隆的结算规则与真实对局不同。
 */
export interface PublicEngineData {
  readonly data?: GameData
  readonly version?: Version
}

function effectiveVersionOf(opts?: PublicEngineData): Version {
  return opts?.version ?? CURRENT_VERSION
}

function dataOf(opts?: PublicEngineData): GameData {
  return opts?.data ?? (getData(effectiveVersionOf(opts)) as unknown as GameData)
}

function entitiesOf(data: GameData, pubs: readonly PublicEntity[]): EntityState[] {
  return pubs.map((pub) => {
    const def = data.entities.get(pub.defId)
    if (def === undefined) throw new Error(`[tactical-public-engine] 未知实体定义 ${pub.defId}`)
    return entityStateOf(def, pub, data.attachments)
  })
}

/**
 * 由公开观察重建一个**确定性**引擎状态。
 *
 * 与 live state 的差异（全部朝「未知信息不猜」的方向）：
 * - `config.randomSeed` / `iterators.random` = {@link PUBLIC_CLONE_RNG_CURSOR}；
 * - `iterators.id` = 由公开 id 下界推出的常量；
 * - 双方 `pile` / `initialPile` 置空（牌序未知）⇒ 任何"抽牌"步都会被
 *   {@link PublicStepResult.hazards}.deckOrder 标记为不可证明，不会被当成已知结果；
 * - 对手 `hands` 置空（身份未知）；对手手牌**张数**只留在观察里，供求解器判断能否覆盖全应对；
 * - 对手骰按 `omni` 补齐 `diceCount`（最坏情况：对手可支付任意 cost）；
 * - `extensions` 取静态初始态（不读 live 扩展状态）；
 * - `removedEntities` / `phaseDamageLog` / `phaseReactionLog` 置空（本阶段证明面不需要它们，
 *   读这些字段的行为不在已认证的读集内；置空本身并不保证任何近似方向）。
 */
export function buildPublicClone(observation: PublicObservation, opts?: PublicEngineData): GameState {
  const data = dataOf(opts)
  if (observation.schema !== TACTICAL_PUBLIC_SCHEMA) {
    throw new Error(`[tactical-public-engine] 未知观察 schema：${String(observation.schema)}`)
  }
  const players = observation.players.map((pub): PlayerState => {
    const characters = pub.characters.map((c) => {
      const def = data.characters.get(c.defId)
      if (def === undefined) throw new Error(`[tactical-public-engine] 未知角色定义 ${c.defId}`)
      return characterStateOf(data, def, c)
    })
    const dice =
      pub.dice === null ? new Array<DiceType>(pub.diceCount).fill(DiceType.Omni) : [...pub.dice]
    const hands = entitiesOf(data, pub.hand ?? [])
    return {
      [StateSymbol]: "player",
      who: pub.who,
      initialPile: [],
      pile: [],
      dice,
      activeCharacterId: pub.activeCharacterId,
      characters,
      combatStatuses: entitiesOf(data, pub.combatStatuses),
      summons: entitiesOf(data, pub.summons),
      supports: entitiesOf(data, pub.supports),
      hands,
      removedEntities: [],
      declaredEnd: pub.declaredEnd,
      canCharged: pub.canCharged,
      canPlunging: pub.canPlunging,
      hasDefeated: pub.hasDefeated,
      legendUsed: pub.legendUsed,
      skipNextTurn: pub.skipNextTurn,
      defeatedSwitching: pub.defeatedSwitching,
      roundSkillLog: new Map(pub.roundSkillLog.map(([defId, skillIds]) => [defId, [...skillIds]])),
      phaseDamageLog: [],
      phaseReactionLog: [],
    } as PlayerState
  })
  const entityIds = (e: PublicEntity): number[] => [e.id, ...e.attachments.flatMap(entityIds)]
  const publicIds = observation.players.flatMap((p) => [
    ...p.characters.flatMap(c => [c.id, ...c.entities.flatMap(entityIds)]),
    ...[...p.summons, ...p.supports, ...p.combatStatuses, ...(p.hand ?? [])].flatMap(entityIds),
  ])
  const minPublicId = publicIds.length > 0 ? Math.min(...publicIds) : PUBLIC_CLONE_ID_BASE
  const idBase = Math.min(PUBLIC_CLONE_ID_BASE, minPublicId - 1_000_000)
  const extensions: ExtensionState[] = data.extensions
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
      // 规范种子：**不是** live 种子（live 种子禁止读，读了就等于预知后面掷出什么）
      randomSeed: PUBLIC_CLONE_RNG_CURSOR,
    },
    versionBehavior: getVersionBehavior(opts?.version ?? CURRENT_VERSION),
    iterators: { random: PUBLIC_CLONE_RNG_CURSOR, id: idBase },
    phase: observation.phase,
    currentTurn: observation.currentTurn,
    extensions,
    roundNumber: observation.roundNumber,
    winner: observation.winner,
    players: [players[0], players[1]],
  } as GameState
}

// ── 克隆句柄 ──────────────────────────────────────────────────────────────

/** 一份克隆：公开观察 + 该观察重建出的确定性引擎状态 + 静态数据 */
export interface PublicClone {
  /** Proof entry has reconciled the complete live action table; all simulated RPCs must also
   * accept exactly the simulated target, speed, price and auto-selected payment. */
  readonly rpcBound?: true
  /** Existential own-action lines only; never use this clone to prove absence of a defense. */
  readonly restrictedActions?: { readonly skills: readonly number[]; readonly cards: readonly number[]; readonly allowSwitch: boolean }
  readonly observation: PublicObservation
  readonly state: GameState
  readonly data: GameData
}

/** Open the offline fixture adapter; production receives only PbViewState. */
export function openPublicClone(input: {
  state: GameState
  side: TacticalSide
  data?: GameData
}): PublicClone {
  const data = dataOf({ data: input.data })
  const observation = rawStateObservationOf({ state: input.state, side: input.side })
  return { observation, state: buildPublicClone(observation, { data }), data }
}

/** 观察的规范串（零全知不变性对账用；键序固定） */
export function observationCanonicalJson(observation: PublicObservation): string {
  const player = (p: PublicPlayer) => ({
    who: p.who,
    activeCharacterId: p.activeCharacterId,
    characters: p.characters,
    dice: p.dice,
    diceCount: p.diceCount,
    hand: p.hand,
    handCount: p.handCount,
    pileCount: p.pileCount,
    combatStatuses: p.combatStatuses,
    supports: p.supports,
    summons: p.summons,
    declaredEnd: p.declaredEnd,
    legendUsed: p.legendUsed,
    canCharged: p.canCharged,
    canPlunging: p.canPlunging,
    hasDefeated: p.hasDefeated,
    skipNextTurn: p.skipNextTurn,
    defeatedSwitching: p.defeatedSwitching,
    roundSkillLog: p.roundSkillLog,
  })
  return JSON.stringify({
    schema: observation.schema,
    side: observation.side,
    phase: observation.phase,
    currentTurn: observation.currentTurn,
    roundNumber: observation.roundNumber,
    winner: observation.winner,
    players: [player(observation.players[0]), player(observation.players[1])],
  })
}

// ── 行动权 ────────────────────────────────────────────────────────────────

/**
 * 当前**实际**该行动的一方。
 *
 * 引擎在 action 相位入口对 `declaredEnd` 的当前回合玩家执行 `switchTurn`
 * （`packages/core/src/game.ts` 的 `actionPhase`），因此「`currentTurn` 已宣布结束」时真正
 * 该行动的是另一方；双方都已结束 ⇒ `null`（引擎会进结束阶段）。
 */
export function effectiveActorOf(state: GameState): TacticalSide | null {
  const cur = state.currentTurn
  if (!state.players[cur].declaredEnd) return cur
  const other: TacticalSide = cur === 0 ? 1 : 0
  if (!state.players[other].declaredEnd) return other
  return null
}

/**
 * 把「轮到的一方已 `declaredEnd`」归一成「实际演员轮次」。
 *
 * 只改 `currentTurn`，其它字段一个不动——这正是引擎 `switchTurn` 唯一的效果
 * （`{ type: "switchTurn" }` 只翻转 `currentTurn`），所以这是**引擎等价重写**而不是伪造状态。
 * `availableActions()` 按 `currentTurn` 取演员，归一是为了让它算到对的那张表。
 */
export function normalizeActorState(state: GameState): { state: GameState; normalized: boolean } {
  const actor = effectiveActorOf(state)
  if (actor === null || actor === state.currentTurn) return { state, normalized: false }
  return { state: { ...state, currentTurn: actor } as GameState, normalized: true }
}

// ── slate ─────────────────────────────────────────────────────────────────

export interface PublicDiceCostEntry {
  readonly type: DiceType
  readonly count: number
}

/** 一个可执行动作的**公开描述**（不含引擎对象引用，可安全跨节点传阅） */
export interface PublicActionRef {
  /** 在枚举它的那张 slate 里的位置（仅诊断用；步进按描述匹配，不按这个下标） */
  readonly index: number
  readonly type: "useSkill" | "playCard" | "switchActive" | "elementalTuning" | "declareEnd"
  /** 技能 defId / 卡牌 defId / 换入角色 defId / 调和弃掉的卡 defId / declareEnd=0 */
  readonly definitionId: number
  /** 动作实例 id（卡牌实体的 `cardId`；非卡牌为 `null`） */
  readonly cardId: number | null
  readonly fast: boolean
  readonly cost: readonly PublicDiceCostEntry[]
  readonly autoSelectedDice: readonly DiceType[]
  readonly targetIds: readonly number[]
}

export interface PublicSlate {
  /** 该 slate 的演员 */
  readonly actor: TacticalSide
  /** 已归一行动权的状态（`availableActions` 就是按它算的） */
  readonly state: GameState
  /** 是否做了行动权归一（原状态轮到已宣布结束的一方） */
  readonly normalized: boolean
  readonly actions: readonly PublicActionRef[]
}

function costEntriesOf(action: ActionInfoWithModification): PublicDiceCostEntry[] {
  const entries: PublicDiceCostEntry[] = []
  for (const [type, count] of action.cost.entries()) {
    if (count > 0) entries.push({ type: type as DiceType, count })
  }
  return entries
}

function refOf(action: ActionInfoWithModification, index: number): PublicActionRef {
  const base = {
    index,
    fast: action.fast,
    cost: costEntriesOf(action),
    autoSelectedDice: [...action.autoSelectedDice],
    targetIds:
      action.type === "useSkill" || action.type === "playCard"
        ? action.targets.map((t) => t.id)
        : [],
  }
  switch (action.type) {
    case "useSkill":
      return { ...base, type: "useSkill", definitionId: action.skill.definition.id, cardId: null }
    case "playCard":
      return {
        ...base,
        type: "playCard",
        definitionId: action.skill.caller.definition.id,
        cardId: action.skill.caller.id,
      }
    case "switchActive":
      // 换人用**角色实例 id** 作为目标（RPC 里叫 `characterId`）：调用方按
      // `ref.targetIds[0] === live characterId` 匹配，不能只看 defId（同名角色会歧义）。
      return {
        ...base,
        type: "switchActive",
        definitionId: action.to.definition.id,
        cardId: null,
        targetIds: [action.to.id],
      }
    case "elementalTuning":
      return {
        ...base,
        type: "elementalTuning",
        definitionId: action.card.definition.id,
        cardId: action.card.id,
      }
    case "declareEnd":
      return { ...base, type: "declareEnd", definitionId: 0, cardId: null }
  }
}

/**
 * 枚举某一状态下的**合法动作**（VALID-only）公开描述。
 *
 * 状态会先做行动权归一（见 {@link normalizeActorState}）——归一不是可选优化：不归一时
 * `availableActions()` 会按错的演员建表。
 */
export async function slateOfActor(state: GameState): Promise<PublicSlate> {
  const actor = effectiveActorOf(state)
  if (actor === null) {
    return { actor: state.currentTurn, state, normalized: false, actions: [] }
  }
  const normalized = normalizeActorState(state)
  const actions = await getCachedLegalActions(normalized.state)
  return {
    actor,
    state: normalized.state,
    normalized: normalized.normalized,
    actions: actions.map((a, index) => refOf(a, index)),
  }
}

/** 己方 slate 的便捷入口：演员不是 `clone.observation.side` 时返回 `null` */
export async function ownSlateOf(clone: PublicClone): Promise<PublicSlate | null> {
  const slate = await slateOfActor(clone.state)
  return slate.actor === clone.observation.side ? slate : null
}

/**
 * 带引擎 `validity` 的动作描述。字段与引擎 `action` RPC 下发的条目一一对应
 * （`action.$case` / `skillDefinitionId` / `cardId` / `characterDefinitionId` /
 * `removedCardId` / `requiredCost` / `autoSelectedDice` / `isFast` / `validity`），
 * 唯一省略的是 `preview` 文本（展示面，决策面不需要）。
 */
export interface RpcActionRef extends PublicActionRef {
  readonly validity: number
}

/** 引擎动作表口径的 slate（含 `NO_DICE` / `NO_ENERGY` 等不可行条目，顺序 = 引擎顺序） */
export interface RpcSlate {
  readonly actor: TacticalSide
  readonly state: GameState
  readonly normalized: boolean
  readonly entries: readonly RpcActionRef[]
  /** VALID 条目的下标（= 引擎会接受的那些） */
  readonly validIndices: readonly number[]
}

/**
 * **给另一模块（影子求值 / 产骰聚合）的推荐接口**：枚举某个克隆状态下的引擎动作表。
 *
 * 与 {@link slateOfActor} 的区别：这里保留**全部**条目（含不可行）与引擎下标，供调用方按
 * 「引擎实际下发的那张表」做影子选择；`slateOfActor` 只给 VALID-only 候选集（求证明用）。
 */
export async function rpcSlateOf(state: GameState): Promise<RpcSlate> {
  const actor = effectiveActorOf(state)
  if (actor === null) {
    return { actor: state.currentTurn, state, normalized: false, entries: [], validIndices: [] }
  }
  const normalized = normalizeActorState(state)
  const { full } = await getCachedLegalActionsWithMeta(normalized.state)
  const entries: RpcActionRef[] = full.map((action, index) => ({
    ...refOf(action, index),
    validity: action.validity,
  }))
  return {
    actor,
    state: normalized.state,
    normalized: normalized.normalized,
    entries,
    validIndices: entries.filter((e) => e.validity === ActionValidity.VALID).map((e) => e.index),
  }
}

/** 一份「假设效果」的公开描述：目前只有骰池增量（产骰牌 / 元素共鸣） */
export interface HypotheticalDiceEffect {
  readonly kind: "dice"
  readonly side: TacticalSide
  readonly dice: readonly DiceType[]
}

/**
 * 把一份**假设**效果落到克隆状态上（纯函数，不跑引擎）。
 *
 * 现有实现只支持 `kind: "dice"`：产骰牌的骰色不可预知，所以骰色不是从随机源取来的观测，
 * 而是调用方枚举出来的假设。允许 `omni`（元素共鸣等可产万能骰）。骰池超过
 * `config.maxDiceCount` 的部分被丢弃（与骰池上限同向，更保守）。
 */
export function applyHypotheticalEffect(state: GameState, effect: HypotheticalDiceEffect): GameState {
  const player = state.players[effect.side]
  const cap = state.config.maxDiceCount
  const dice = [...player.dice, ...effect.dice].slice(0, cap)
  const players = [...state.players] as unknown as [PlayerState, PlayerState]
  players[effect.side] = { ...player, dice } as PlayerState
  return { ...state, players } as GameState
}

/**
 * 根克隆 + 假设产骰效果 ⇒ 合法 RPC slate（另一模块做「影子求值」的最小入口）。
 *
 * ```ts
 * for (const dice of 你的骰色组合) {
 *   const { state, slate } = await rpcSlateAfterDiceEffect(clone.state, side, dice)
 *   // slate.validIndices 里挑动作 = 计划下一拍可消费什么
 * }
 * ```
 */
export async function rpcSlateAfterDiceEffect(
  state: GameState,
  side: TacticalSide,
  dice: readonly DiceType[],
): Promise<{ state: GameState; slate: RpcSlate }> {
  const next = applyHypotheticalEffect(state, { kind: "dice", side, dice })
  return { state: next, slate: await rpcSlateOf(next) }
}

// ── 步进 ──────────────────────────────────────────────────────────────────

/** 克隆步进遇到的**不可控选择**（不是「证明」，出现即必须弃权） */
export type UncontrolledChoice =
  | "chooseActive"
  | "selectCard"
  | "rerollDice"
  | "switchHands"
  | "unexpectedAction"

/** 一步的机械风险读数（任一为 true 都不是可证明的确定步） */
export interface PublicStepHazards {
  /** 该步消费了引擎随机数（克隆游标前进）⇒ 结果依赖掷骰/随机抽签 */
  readonly random: boolean
  /** 该步动到牌堆（抽牌/弃牌/洗回）⇒ 结果依赖隐藏牌序 */
  readonly deckOrder: boolean
}

export type PublicStepRejectReason =
  | "action-not-offered"
  | "invalid-action"
  | "payment-unavailable"
  | "no-post-action-state"
  | "engine-threw"

export interface PublicStepResult {
  readonly status: "ok" | "rejected"
  /**
   * 步进后的克隆状态（`status: "ok"` 时非空）。它以传入状态为 immutable 父本，
   * 绝不以任何方式改写传入状态。
   */
  readonly state: GameState | null
  readonly mutations: readonly ExposedMutation[]
  readonly actor: TacticalSide
  readonly hazards: PublicStepHazards
  readonly uncontrolledChoices: readonly UncontrolledChoice[]
  /** 机械诊断读数（动作表大小 / 收尾时多余的 action 请求数；不进生产归因） */
  readonly diagnostics: PublicStepDiagnostics
  /** `rejected` 的机械原因 */
  readonly reason?: PublicStepRejectReason
  readonly detail?: string
}

interface InnerMutation {
  readonly $case?: string
  readonly value?: unknown
}

function flattenMutation(inner: InnerMutation | undefined): ExposedMutation | null {
  if (!inner) return null
  const { $case, value } = inner
  if (!$case || value === undefined) return null
  return { $case, ...(value as object) } as ExposedMutation
}

function rpcResp(method: string, value: Record<string, unknown>): RpcResponse {
  return { response: { $case: method as never, value: value as never } } as RpcResponse
}

/** 该 mutation 是否动到牌堆（⇒ 依赖隐藏牌序） */
function touchesPile(m: ExposedMutation): boolean {
  const record = m as unknown as Record<string, unknown>
  for (const key of ["where", "from", "to", "fromWhere", "toWhere"] as const) {
    const value = record[key]
    if (value === undefined) continue
    if (value === PbEntityArea.PILE) return true
    const nested = (value as { type?: unknown }).type
    if (nested === PbEntityArea.PILE) return true
  }
  return false
}

/** 骰支付：优先引擎算好的 `autoSelectedDice`，否则 `chooseDice(cost, 骰池)`；都过 `checkDice` 复核 */
function paymentOf(
  cost: ReadonlyMap<DiceType, number>,
  autoSelected: readonly DiceType[],
  availableDice: readonly DiceType[],
): DiceType[] | null {
  if (autoSelected.length > 0) {
    const dice = [...autoSelected]
    return checkDice(cost, dice) ? dice : null
  }
  const mask = chooseDice(cost, availableDice as DiceType[])
  const dice = availableDice.filter((_, index) => mask[index])
  return checkDice(cost, dice) ? dice : null
}

interface RpcActionEntry {
  readonly action?: {
    readonly $case?: string
    readonly value?: {
      readonly targetIds?: readonly number[]
      readonly skillDefinitionId?: number
      readonly cardId?: number
      readonly cardDefinitionId?: number
      readonly characterDefinitionId?: number
      /** 换人的角色**实例** id（`switchActive.characterId`） */
      readonly characterId?: number
      readonly removedCardId?: number
    }
  }
  readonly validity?: number
  readonly isFast?: boolean
  readonly requiredCost?: ReadonlyArray<{ type: number; count: number }>
  readonly autoSelectedDice?: readonly number[]
}

function sameTargets(a: readonly number[] | undefined, b: readonly number[]): boolean {
  return (a?.length ?? 0) === b.length && b.every((id, i) => id === a?.[i])
}

function matchesRef(entry: RpcActionEntry, ref: PublicActionRef): boolean {
  const kind = entry.action?.$case
  if (kind !== ref.type) return false
  const value = entry.action?.value ?? {}
  switch (ref.type) {
    case "useSkill":
      return value.skillDefinitionId === ref.definitionId && sameTargets(value.targetIds, ref.targetIds)
    case "playCard":
      return value.cardDefinitionId === ref.definitionId && value.cardId === ref.cardId && sameTargets(value.targetIds, ref.targetIds)
    case "switchActive":
      // 实例 id 是权威身份：`characterId`（RPC）与 `ref.targetIds[0]` 必须一起对上
      return (
        value.characterDefinitionId === ref.definitionId &&
        value.characterId === ref.targetIds[0]
      )
    case "elementalTuning":
      return ref.cardId !== null && value.removedCardId === ref.cardId
    case "declareEnd":
      return true
  }
}

/** Keep the exact same scope for every ply; card-specific proofs never authorize tuning. */
export function allowedCandidateAction(clone: PublicClone, actor: TacticalSide, ref: PublicActionRef): boolean {
  if (clone.rpcBound && ref.type === "elementalTuning") return false
  const scope = clone.restrictedActions
  if (!scope) return true
  if (actor !== clone.observation.side) return false
  if (ref.type === "useSkill") return scope.skills.includes(ref.definitionId)
  if (ref.type === "playCard") return scope.cards.includes(ref.definitionId)
  return ref.type === "switchActive" && scope.allowSwitch
}

interface StepOptions {
  /** 覆盖起始状态（例如产骰后、或归一后的状态）；缺省 = `clone.state` */
  readonly state?: GameState
}

/** 步进的内部诊断读数（不进生产归因，只用于单测/排查） */
export interface PublicStepDiagnostics {
  /** 引擎实际下发的动作表大小 */
  readonly actionTableSize: number
  /** 「本步已结算完」之后又收到的 action 请求次数（正常收尾点，不是风险） */
  readonly trailingActionRequests: number
}

/**
 * 动作按**描述**在引擎实际下发的动作表里匹配（不按调用方下标）；匹配不到 ⇒ `rejected`，
 * 绝不塞一个猜的下标给引擎（那会静默执行另一个动作）。
 *
 * 动作表在第一次 `action` RPC 到达时才枚举（引擎可能先 `switchTurn`），因此本函数既跑
 * 「我方当前拍」也跑「归一后的一拍」。
 *
 * 骰支付用 `autoSelectedDice` 或 `chooseDice(cost, 骰池)`，并用 `checkDice` 复核；支付不足
 * ⇒ `rejected`（不凭空造万能骰）。
 *
 * **调用方必须自己看风险读数**：`status === "ok"` 只说明「动作被引擎接受并结算过一次」，
 * 不代表这一拍是确定的。`hazards.random`（消费了随机数）/ `hazards.deckOrder`（动到牌堆）/
 * `uncontrolledChoices`（弹出了某一方的选择）任一非空时，这一步不能进证明
 * （唯一例外见 `turn-solver.ts`：目标已被击倒后，补位选择不影响该目标实例的结论）。
 */
export async function stepPublicClone(
  clone: PublicClone,
  ref: PublicActionRef,
  opts?: StepOptions,
): Promise<PublicStepResult> {
  const baseState = opts?.state ?? clone.state
  const startCursor = baseState.iterators.random
  const actor = effectiveActorOf(baseState) ?? baseState.currentTurn
  const game = new Game(baseState)
  const mutations: ExposedMutation[] = []
  const uncontrolledChoices: UncontrolledChoice[] = []
  let choiceBoundary: { state: GameState; mutationsCount: number } | undefined
  let submitted = false
  let matched = false
  let invalid = false
  let paymentFailed = false
  let actionTableSize = 0
  let trailingActionRequests = 0
  let terminated = false
  let engineError = false

  const terminate = () => {
    if (terminated) return
    terminated = true
    try {
      game.terminate()
    } catch {
      /* 已终止 */
    }
  }

  const makeIo = (who: TacticalSide): PlayerIO => ({
    notify: (notification: Notification) => {
      for (const item of notification.mutation ?? []) {
        const flat = flattenMutation(item.mutation as InnerMutation | undefined)
        if (flat !== null) mutations.push(flat)
      }
    },
    rpc: async (request) => {
      const method = request.request?.$case
      if (method === "action") {
        if (submitted) {
          // 本步已经结算完：不再回答第二个动作请求，直接收尾（引擎状态不再变化）
          trailingActionRequests += 1
          terminate()
          return rpcResp("declareEnd", {}) as never
        }
        const entries = ((request.request?.value as { action?: RpcActionEntry[] }).action ??
          []) as RpcActionEntry[]
        actionTableSize = entries.length
        const index = entries.findIndex((entry) => matchesRef(entry, ref))
        if (who !== actor || !allowedCandidateAction(clone, who, ref) || index < 0 ||
          entries.some((e, i) => i !== index && matchesRef(e, ref))) {
          terminate()
          return rpcResp("action", { chosenActionIndex: 0, usedDice: [] }) as never
        }
        const entry = entries[index]
        if (clone.rpcBound) {
          const required = (entry.requiredCost ?? []).filter(item => item.count > 0)
          const expected = ref.cost.filter(item => item.count > 0)
          if (entry.isFast !== ref.fast || required.length !== expected.length ||
              !required.every(({ type, count }) => expected.some(c => c.type === type && c.count === count)) ||
              !sameTargets([...(entry.autoSelectedDice ?? [])].sort(), [...ref.autoSelectedDice].sort())) {
            terminate()
            return rpcResp("action", { chosenActionIndex: index, usedDice: [] }) as never
          }
        }
        matched = true
        if (entry.validity !== ActionValidity.VALID) {
          invalid = true
          terminate()
          return rpcResp("action", { chosenActionIndex: index, usedDice: [] }) as never
        }
        const cost = new Map<DiceType, number>()
        for (const item of entry.requiredCost ?? []) cost.set(item.type as DiceType, item.count)
        const dice = paymentOf(
          cost,
          (entry.autoSelectedDice ?? []) as DiceType[],
          baseState.players[who].dice,
        )
        if (dice === null) {
          paymentFailed = true
          terminate()
          return rpcResp("action", { chosenActionIndex: index, usedDice: [] }) as never
        }
        submitted = true
        return rpcResp("action", { chosenActionIndex: index, usedDice: dice }) as never
      }
      // 任何非动作 RPC 都是「某一方要做选择」：本步不再是确定步
      const choice: UncontrolledChoice =
        method === "chooseActive" ||
        method === "selectCard" ||
        method === "rerollDice" ||
        method === "switchHands"
          ? method
          : "unexpectedAction"
      // Capture the state *before* sending the disposal stub. An unanswered replacement can
      // neither supply a legal next ply nor retroactively change a defeat already recorded here.
      choiceBoundary ??= { state: game.state, mutationsCount: mutations.length }
      uncontrolledChoices.push(choice)
      terminate()
      const value = request.request?.value as
        | { candidateIds?: number[]; candidateDefinitionIds?: number[] }
        | undefined
      switch (choice) {
        case "chooseActive":
          return rpcResp("chooseActive", {
            activeCharacterId: (value?.candidateIds ?? [])[0] ?? 0,
          }) as never
        case "selectCard":
          return rpcResp("selectCard", {
            selectedDefinitionId: (value?.candidateDefinitionIds ?? [])[0] ?? 0,
          }) as never
        case "rerollDice":
          return rpcResp("rerollDice", { diceToReroll: [] }) as never
        case "switchHands":
          return rpcResp("switchHands", { removedHandIds: [] }) as never
        default:
          return rpcResp("declareEnd", {}) as never
      }
    },
  })

  game.players[0].io = makeIo(0)
  game.players[1].io = makeIo(1)
  game.onPause = async () => {
    if (terminated) terminate()
  }
  try {
    await game.start()
  } catch {
    // terminate 的 reject 是正常收尾；没 terminate 就 reject ⇒ 引擎自身出错
    if (!terminated) engineError = true
  }

  const finalState = choiceBoundary?.state ?? game.state
  if (choiceBoundary) mutations.length = choiceBoundary.mutationsCount
  const hazards: PublicStepHazards = {
    random: finalState.iterators.random !== startCursor,
    deckOrder: mutations.some(touchesPile),
  }
  const diagnostics: PublicStepDiagnostics = { actionTableSize, trailingActionRequests }
  const reject = (reason: PublicStepRejectReason): PublicStepResult => ({
    status: "rejected",
    state: null,
    mutations,
    actor,
    hazards,
    uncontrolledChoices,
    diagnostics,
    reason,
  })
  if (clone.restrictedActions?.allowSwitch === false && mutations.some(m => m.$case === "switchActive")) return reject("invalid-action")
  if (engineError) return reject("engine-threw")
  if (!submitted) {
    if (invalid) return reject("invalid-action")
    if (paymentFailed) return reject("payment-unavailable")
    if (!matched) return reject("action-not-offered")
    return reject("engine-threw")
  }
  return {
    status: "ok",
    state: finalState,
    mutations,
    actor,
    hazards,
    uncontrolledChoices,
    diagnostics,
  }
}

// ── 骰色枚举（产骰牌 → 「固定骰色产生之后」的 slate）──────────────────────

/**
 * 产骰的**公开规格**：只写「会产出什么形状的骰子」，不写「实际掷出什么」。
 *
 * - `fixed`：已知固定骰（如元素共鸣产骰），唯一结果；
 * - `distinctBase`：`n` 个**互不相同**的基础元素骰（`磐岩盟契` = 2）；
 * - `sameBase`：`n` 个相同的基础元素骰；
 * - `anyBase`：`n` 个基础元素骰（可重复）。
 *
 * 这四种都不产万能骰：这些牌面写的都是「基础元素骰」。
 */
export type DiceProductionSpec =
  | { readonly kind: "fixed"; readonly dice: readonly DiceType[] }
  | { readonly kind: "distinctBase"; readonly count: number }
  | { readonly kind: "sameBase"; readonly count: number }
  | { readonly kind: "anyBase"; readonly count: number }

/** 一种可能的产骰结果（骰面多重集） */
export interface DiceProduction {
  readonly dice: readonly DiceType[]
  /** 规范键（按 `TACTICAL_DICE_FACES` 顺序的计数串），用于去重/对账 */
  readonly key: string
}

function keyOfDice(dice: readonly DiceType[]): string {
  return TACTICAL_DICE_FACES.map((face) => dice.filter((d) => d === face).length).join(",")
}

function* combinationsWithRepetition(
  count: number,
  distinct: boolean,
  start = 0,
): Generator<DiceType[]> {
  if (count === 0) {
    yield []
    return
  }
  for (let i = start; i < TACTICAL_DICE_FACES.length; i += 1) {
    const nextStart = distinct ? i + 1 : i
    for (const rest of combinationsWithRepetition(count - 1, distinct, nextStart)) {
      yield [TACTICAL_DICE_FACES[i], ...rest]
    }
  }
}

/**
 * 产骰枚举的硬预算：`anyBase` 的 n 枚 = C(n+6, 6)，`distinctBase` = C(7, n)。
 * 超过即抛错（**不**静默抽样：抽样会把「所有骰色」偷换成「部分骰色」）。
 */
export const DICE_PRODUCTION_ENUM_BUDGET = 256

/** 枚举产骰规格的**全部**可能结果（最坏情况聚合的基础） */
export function enumerateDiceProductions(spec: DiceProductionSpec): readonly DiceProduction[] {
  if (spec.kind === "fixed") {
    const dice = [...spec.dice]
    return [{ dice, key: keyOfDice(dice) }]
  }
  const count = spec.count
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`[tactical-public-engine] 产骰枚数必须是非负整数（实为 ${String(count)}）`)
  }
  if (spec.kind === "distinctBase" && count > TACTICAL_DICE_FACES.length) {
    throw new Error(
      `[tactical-public-engine] distinctBase 枚数 ${count} 超过骰面种类 ${TACTICAL_DICE_FACES.length}`,
    )
  }
  if (spec.kind === "sameBase") {
    // n 个**相同**基础元素骰：只有 7 种结果（每种元素各一种），不是"可重复组合"
    return TACTICAL_DICE_FACES.map((face) => {
      const dice = new Array<DiceType>(count).fill(face)
      return { dice, key: keyOfDice(dice) }
    })
  }
  const out: DiceProduction[] = []
  const seen = new Set<string>()
  for (const dice of combinationsWithRepetition(count, spec.kind === "distinctBase")) {
    const key = keyOfDice(dice)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ dice, key })
    if (out.length > DICE_PRODUCTION_ENUM_BUDGET) {
      throw new Error(
        `[tactical-public-engine] 产骰枚举超过预算 ${DICE_PRODUCTION_ENUM_BUDGET}（${spec.kind} ${count} 枚）`,
      )
    }
  }
  return out
}

/**
 * 把一次产骰结加到骰池上（超过 `config.maxDiceCount` 的部分被丢弃 —— 与引擎「骰池上限」
 * 同向，且对"能否被消费"是更保守的一侧）。
 *
 * 这一步**不跑引擎、不掷骰**：骰色是被枚举出来的假设，不是从随机源取来的观测。
 */
export function applyDiceProduction(
  state: GameState,
  side: TacticalSide,
  production: DiceProduction,
): GameState {
  return applyHypotheticalEffect(state, { kind: "dice", side, dice: production.dice })
}

/**
 * **另一模块的推荐接口**：产骰（骰色未知）之后，每一种骰色结果下己方各有哪些可执行动作。
 *
 * 返回按 `production.key` 稳定排序的结果表。调用方拿这张表就能回答「这些骰子在每种骰色下
 * 有没有东西可消费」，而不必自己复制骰色枚举逻辑。
 */
export async function slatesAfterDiceProduction(
  state: GameState,
  side: TacticalSide,
  spec: DiceProductionSpec,
): Promise<readonly { production: DiceProduction; state: GameState; slate: PublicSlate }[]> {
  const out: { production: DiceProduction; state: GameState; slate: PublicSlate }[] = []
  for (const production of enumerateDiceProductions(spec)) {
    const next = applyDiceProduction(state, side, production)
    out.push({ production, state: next, slate: await slateOfActor(next) })
  }
  return out
}

// ── 生产边界：公开视图（PbViewState）→ 观察 → 克隆 ────────────────────────

/**
 * 视图路径的**拒绝原因**（闭集）。任一出现即表示"公开视图给不出这个局面"，
 * 调用方必须弃权，绝不补默认值充当已知。
 */
export type ViewUnsupportedReason =
  | "root-slate-mismatch"
  | "version-rejected"
  /** 相位不是 action（本模块只服务行动相位） */
  | "unknown-phase"
  /** 角色/卡牌/实体定义在静态数据里找不到（版本不匹配） */
  | "unknown-definition"
  /** 己方手牌出现 `definitionId === 0`（本该对本人可见） */
  | "own-hand-hidden"
  /** 对手手牌暴露了 `definitionId !== 0`（引擎语义变了：隐藏面泄漏） */
  | "opponent-hand-leaked"
  /** 某个角色/实体/附着声明了视图暴露不到的变量 ⇒ 当前值不可知 */
  | "unexposed-variables"
  /** 玩家数不是 2 */
  | "player-count"
  /** 结构异常（缺 activeCharacterId / 无角色） */
  | "malformed-view"

/**
 * 视图认证读数。**这是"我们对这份克隆知道多少"的唯一口径**；任何 `"unknown"` 都不许被下游
 * 当成已知。
 */
export interface ViewCertification {
  /** 角色变量：定义声明的变量是否全部来自视图暴露字段 */
  readonly characters: "view" | "uncertified"
  /** 场上实体（召唤物/支援/战斗状态/附着）：变量是否全部可重建 */
  readonly entities: "view" | "uncertified" | "none"
  /** `canCharged` 用骰数奇偶推导（与引擎 `actionPhase` 入口同式） */
  readonly canCharged: "derived"
  /**
   * 其余对局 flag（`canPlunging` / `hasDefeated` / `skipNextTurn` / `defeatedSwitching`）：
   * 视图**不暴露**，克隆里只能置 false。
   */
  readonly flags: "unknown"
  /**
   * `roundSkillLog`（本回合已用技能）视图**不暴露**；它被 `countOfSkill()` 读取
   * （`core/src/builder/context/skill.ts`），所以**任何依赖"本回合用过几次某技能"的**
   * 卡面/技能都不在"可直接信任"的子集内。
   */
  readonly roundSkillLog: "unknown"
  /** `phaseDamageLog` / `phaseReactionLog`（本阶段伤害/反应记录）视图**不暴露** */
  readonly phaseLogs: "unknown"
  /** 视图无法确定 skipNextTurn；即使对手零手零骰，也不能认证下个 RPC 必定发生。 */
  readonly opponentOptions: "complete" | "partial"
  readonly notes: readonly string[]
  /** 只在动作、被动、所有在场实体、手牌和变量均由该版本用途的审计覆盖时成立。 */
  readonly full: boolean
  /** 只证满足逐步限制的存在性行动链；不能用于证明必败或结束阶段。 */
  readonly candidateChains?: true
  /** `full === false` 的具体原因（`full === true` 时为空数组） */
  readonly blockers: readonly string[]
  /** 本次使用的审计面回显（便于对账；`null` ⇒ 没有对应用途的审计表） */
  readonly audit: {
    readonly purpose: TacticalAuditPurpose | null
    readonly version: string | null
    readonly skills: readonly number[]
    readonly cards: readonly number[]
    readonly entities: readonly number[]
  }
}
// 审计面与版本解析统一在 `tactical-audit.ts`（独立文件，按 version × purpose 索引）。
// 本文件不定义审计内容，只消费它的查询口；`TRUSTED_TACTICAL_AUDIT` 等常量由它导出。
export type {
  TacticalAuditEntry,
  TacticalAuditPurpose,
  TacticalAuditTable,
} from "./tactical-audit.js"


export type ViewObservationResult =
  | {
    readonly ok: true
    readonly observation: PublicObservation
    readonly certification: ViewCertification
  }
  | { readonly ok: false; readonly reason: ViewUnsupportedReason; readonly detail?: string }

/** 执舵侧的对侧（0 ⇄ 1） */
function oppSideOf(side: TacticalSide): TacticalSide {
  return side === 0 ? 1 : 0
}

const VIEW_PHASE: Readonly<Record<number, PhaseType>> = {
  0: "initHands",
  1: "initActives",
  2: "roll",
  3: "action",
  4: "end",
  5: "gameEnd",
}

/** 视图暴露的角色变量闭集（`exposeCharacter` 的字段一一对应） */
const VIEW_CHARACTER_VARIABLE_KEYS = [
  "health",
  "maxHealth",
  "energy",
  "maxEnergy",
  "aura",
  "alive",
] as const

const VIEW_CHARACTER_VARIABLE_SET: ReadonlySet<string> = new Set(VIEW_CHARACTER_VARIABLE_KEYS)

function unexposedKeysOf(
  declared: readonly string[],
  exposed: ReadonlySet<string>,
): readonly string[] {
  return declared.filter((key) => !exposed.has(key))
}

function viewCharacterVariables(ch: PbCharacter): Readonly<Record<string, number>> {
  return {
    health: ch.health,
    maxHealth: ch.maxHealth,
    energy: ch.energy,
    maxEnergy: ch.maxEnergy,
    aura: ch.aura,
    alive: ch.defeated ? 0 : 1,
  }
}

/** No semantic variable is filled from its definition's initial value. */
function viewEntityVariables(entity: PbEntity, definition: EntityDefinition, auditedVersion: boolean): {
  variables: Record<string, number>; complete: boolean
} {
  const variables: Record<string, number> = {}
  const read = (name: string, value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value)) variables[name] = value
  }
  const visible = definition.visibleVarName
  if (visible && entity.variableName === visible) read(visible, entity.variableValue)
  let consistent = (entity.variableName ?? null) === (visible ?? null)
  // These dedicated PbEntity fields expose the *current* value, even when a different
  // variable owns the single visible slot. hintIcon can affect damage (e.g. Sucrose).
  for (const name of ["shield", "hintIcon"] as const) {
    if (!(name in definition.varConfigs)) continue
    if (name === visible && entity[name] !== variables[name]) consistent = false
    read(name, entity[name])
  }
  const keys = Object.keys(definition.varConfigs)
  const perRound = keys.filter(k => /^usagePerRound(?:[1-9]|1[0-5])?$/.test(k))
  // exposeEntity computes OR over all per-round counters. False determines *every*
  // counter. True does not give a count except for an audited, single binary counter.
  if (entity.hasUsagePerRound === false) {
    for (const k of perRound) {
      if (k in variables && variables[k] !== 0) consistent = false
      variables[k] = 0
    }
  } else if (entity.hasUsagePerRound === true && auditedVersion && perRound.length === 1 &&
      (definition.id === 113082 || definition.id === 321010) && definition.varConfigs[perRound[0]]?.initialValue === 1) {
    const name = perRound[0]
    if (name in variables && variables[name] !== 1) consistent = false
    variables[name] = 1 // Brilliance/Sumeru: consume once; round-end reset to one.
  }
  if (entity.hasUsagePerRound === true && perRound.every(k => k in variables) && !perRound.some(k => variables[k])) consistent = false
  return { variables, complete: consistent && keys.every(k => Object.hasOwn(variables, k)) }
}

/**
 * **生产边界**：把 `exposeState(side, ...)` 的公开视图（`PbViewState`）收敛成
 * {@link PublicObservation}。
 *
 * 只读白名单字段；给不出的信息一律拒绝（{@link ViewUnsupportedReason}），不补默认值充已知。
 * 认证口径见 {@link ViewCertification}：`full === true` 表示**状态结构**完整可前推。
 */
export function viewObservationOf(
  view: PbViewState,
  side: TacticalSide,
  opts?: {
    readonly data?: GameData
    /**
     * 审计**用途**（不是调用方自证的 skill 列表）。缺省 ⇒ `certification.full` 恒 `false`。
     *
     * 可用性只取决于模块自有的 {@link TRUSTED_TACTICAL_AUDIT}：未覆盖的 defId 会进
     * `blockers`，绝不因为"调用方说它审过了"就放行。
     */
    readonly purpose?: TacticalAuditPurpose
    /** 本局数据版本（配对局必须显式传；缺省 = `CURRENT_VERSION`） */
    readonly gameVersion?: Version
  },
): ViewObservationResult {
  const data = dataOf(opts)
  const resolution = resolveTacticalVersion({ gameVersion: opts?.gameVersion, data })
  if (view.currentTurn !== 0 && view.currentTurn !== 1) return { ok: false, reason: "malformed-view" }
  if (view.player.length !== 2) return { ok: false, reason: "player-count" }
  const phase = VIEW_PHASE[view.phase as unknown as number]
  if (phase === undefined) return { ok: false, reason: "unknown-phase" }
  if (phase !== "action") return { ok: false, reason: "unknown-phase", detail: `phase=${phase}` }

  const notes: string[] = []
  let entitiesCertified = true
  let monaCounterUnknown = false
  const rebuildEntities = (
    pubs: readonly PbEntity[],
    where: string,
  ): PublicEntity[] => {
    const out: PublicEntity[] = []
    for (const entity of pubs) {
      const definition = data.entities.get(entity.definitionId)
      if (definition === undefined) throw new UnknownDefinition(entity.definitionId, where)
      const { variables, complete } = viewEntityVariables(entity, definition, resolution.ok && resolution.audited)
      if (!complete) entitiesCertified = false
      const attachments: PublicEntity[] = []
      for (const attachment of entity.attachment) {
        const attachmentDefinition = data.attachments.get(attachment.definitionId)
        if (attachmentDefinition === undefined) throw new UnknownDefinition(attachment.definitionId, "attachment")
        const attachmentVars = new Set<string>()
        const attachmentVariables: Record<string, number> = {}
        if (typeof attachment.variableName === "string" && attachment.variableName === attachmentDefinition.visibleVarName && Number.isFinite(attachment.variableValue) && typeof attachment.variableValue === "number") {
          attachmentVariables[attachment.variableName] = attachment.variableValue
          attachmentVars.add(attachment.variableName)
        }
        const attachmentDeclared = Object.keys(attachmentDefinition.varConfigs ?? {})
        if (unexposedKeysOf(attachmentDeclared, attachmentVars).length > 0) entitiesCertified = false
        attachments.push({
          id: attachment.id,
          defId: attachment.definitionId,
          variables: attachmentVariables,
          attachments: [],
        })
      }
      out.push({
        id: entity.id,
        defId: entity.definitionId,
        variables,
        attachments,
      })
    }
    return out
  }

  const players: PublicPlayer[] = []
  try {
    for (const [index, player] of view.player.entries()) {
      const who = index as TacticalSide
      const isSelf = who === side
      const characters: PublicCharacter[] = []
      for (const ch of player.character) {
        const definition = data.characters.get(ch.definitionId)
        if (definition === undefined) return { ok: false, reason: "unknown-definition", detail: `character ${ch.definitionId}` }
        const declared = Object.keys(definition.varConfigs ?? {})
        const missing = unexposedKeysOf(declared, VIEW_CHARACTER_VARIABLE_SET)
        if (ch.definitionId === 1203 && missing.length === 1 && missing[0] === "usagePerRound1" && opts?.purpose === "action") {
          monaCounterUnknown = true // Never assign a value, even if a fast switch is presently offered.
        } else if (missing.length > 0) {
          return {
            ok: false,
            reason: "unexposed-variables",
            detail: `character ${ch.definitionId} declares ${missing.join(",")}`,
          }
        }
        if (definition.specialEnergy || ch.specialEnergyName || !Object.values(viewCharacterVariables(ch)).every(Number.isFinite)) {
          return { ok: false, reason: "unexposed-variables", detail: `character ${ch.definitionId} energy/variables` }
        }
        characters.push({ id: ch.id, defId: ch.definitionId, variables: viewCharacterVariables(ch),
          entities: rebuildEntities(ch.entity, `p${index}.character:${ch.id}`) })
      }
      if (characters.length === 0) return { ok: false, reason: "malformed-view" }
      let hand: PublicHandCard[] | null = null
      if (isSelf) {
        const hidden = player.handCard.find((card) => card.definitionId === 0)
        if (hidden !== undefined) return { ok: false, reason: "own-hand-hidden", detail: `card ${hidden.id}` }
        hand = rebuildEntities(player.handCard, `p${index}.hand`)
      } else if (player.handCard.some((card) => card.definitionId !== 0)) {
        // 对手手牌本该隐藏；一旦暴露，说明视图语义变了，不能假装"看不见"
        return { ok: false, reason: "opponent-hand-leaked" }
      }
      const activeCharacterId = player.activeCharacterId
      if (typeof activeCharacterId !== "number" || !characters.some(ch => ch.id === activeCharacterId)) return { ok: false, reason: "malformed-view" }
      const combatStatuses = rebuildEntities(player.combatStatus, `p${index}.combatStatus`)
      const supports = rebuildEntities(player.support, `p${index}.support`)
      const summons = rebuildEntities(player.summon, `p${index}.summon`)
      players.push({
        who,
        characters,
        activeCharacterId,
        dice: isSelf ? player.dice.map((d) => d as unknown as DiceType) : null,
        diceCount: player.dice.length,
        hand,
        handCount: player.handCard.length,
        pileCount: player.pileCard.length,
        combatStatuses,
        supports,
        summons,
        declaredEnd: player.declaredEnd,
        legendUsed: player.legendUsed,
        // 引擎 `actionPhase` 入口按骰数奇偶设 canCharged，可从公开面精确推导
        canCharged: player.dice.length % 2 === 0,
        // 视图不暴露：置 false，并在 certification 标 unknown（不得当已知用）
        canPlunging: false,
        hasDefeated: false,
        skipNextTurn: false,
        defeatedSwitching: false,
        // 视图不暴露：留空，并在 certification.roundSkillLog 标 unknown
        roundSkillLog: [],
      })
    }

  } catch (error) {
    if (error instanceof UnknownDefinition) return { ok: false, reason: "unknown-definition", detail: `${error.where} ${error.definitionId}` }
    return { ok: false, reason: "malformed-view" }
  }
  notes.push("roundSkillLog / phaseDamageLog / phaseReactionLog 视图未暴露：依赖 countOfSkill / hasPhaseDamage 的结论须逐动作另证")
  notes.push("canPlunging / hasDefeated / skipNextTurn / defeatedSwitching 视图未暴露：对手应对面只能按 partial 对待")
  if (!entitiesCertified) {
    notes.push("存在无法从视图重建变量的实体：未观测变量未填充，不得当已知值使用")
  }

  // ── fail-closed 审计门：默认 full=false；只有**版本×用途**表覆盖才可能为 true ──
  const purpose = opts?.purpose ?? null
  // 版本解析 + data 断言：拿错版本的数据 / 不认识的版本 ⇒ 直接进 blockers（不猜、不合并）
  const blockers: string[] = []
  if (monaCounterUnknown) blockers.push("unexposed-mona-switch-counter")
  if (!resolution.ok) {
    blockers.push(`version-rejected:${resolution.reason}`)
  } else if (!resolution.audited) {
    blockers.push(`no-audit-table:${resolution.version}`)
  }
  const entry: TacticalAuditEntry | null =
    purpose === null || !resolution.ok ? null : trustedTacticalAuditOf(resolution.version, purpose)
  const attachmentsPresent = view.player.some((p) => p.character.some((ch) => ch.entity.length > 0))
  if (attachmentsPresent && purpose !== "action") blockers.push("character-attachments-present")
  const boardEntities = (p: PublicPlayer) => [...p.summons, ...p.supports, ...p.combatStatuses, ...p.characters.flatMap(ch => ch.entities)]
  if (players.some(p => [...boardEntities(p), ...(p.hand ?? [])].some(e => e.attachments.length))) blockers.push("unaudited-attachments")
  const fieldEntitiesPresent = players.some(
    (p) => boardEntities(p).length > 0,
  )
  if (!entitiesCertified) blockers.push("uncertified-entity-variables")
  if (purpose === null || entry === null) {
    blockers.push("audit-not-granted")
  } else {
    // 版本比较对**实际解析出来的版本**（`CURRENT_VERSION` 只是缺省解析结果）
    if (resolution.ok && entry.version !== resolution.version) {
      blockers.push(`version-not-audited:${entry.version}!==${resolution.version}`)
    }
    if (purpose === "action") {
      // Unseen listeners and hidden-zone reads need a narrower, per-action audit.
      // In particular, an action certificate must not give an end-phase consumer a truncated deck.
      if (players.some(p => p.pileCount > 0) || players[oppSideOf(side)].handCount > 0) blockers.push("hidden-zones-need-action-scope")
      if (players[oppSideOf(side)].supports.some(e => e.defId === 321010)) blockers.push("opponent-sumeru-hidden-hand-dice")
      // 行动克隆：场上实体**必须在审计集里**（不是 blanket 拒绝）
      const auditedFieldEntities = new Set(entry.entities)
      const unauditedFieldEntities = players.flatMap((p) =>
        boardEntities(p)
          .map((entity) => entity.defId)
          .filter((defId) => !auditedFieldEntities.has(defId)),
      )
      if (unauditedFieldEntities.length > 0) {
        blockers.push(
          `unaudited-field-entities:${[...new Set(unauditedFieldEntities)].sort((a, b) => a - b).join(",")}`,
        )
      }
      // 手牌里每一张都必须在 cards 审计集里（空手则无此项）
      const auditedCards = new Set(entry.cards)
      const unauditedCards = players.flatMap((p) =>
        (p.hand ?? []).map((card) => card.defId).filter((defId) => !auditedCards.has(defId)),
      )
      if (unauditedCards.length > 0) {
        blockers.push(`unaudited-cards:${[...new Set(unauditedCards)].sort((a, b) => a - b).join(",")}`)
      }
      // 角色技能都在 skills 审计集里
      const auditedSkills = new Set(entry.skills)
      const unauditedSkills: number[] = []
      for (const player of players) {
        for (const character of player.characters) {
          const definition = data.characters.get(character.defId)
          if (definition === undefined) continue
          for (const skill of definition.skills ?? []) {
            if (!auditedSkills.has(skill.id)) unauditedSkills.push(skill.id)
          }
        }
      }
      if (unauditedSkills.length > 0) {
        blockers.push(`unaudited-skills:${[...new Set(unauditedSkills)].sort((a, b) => a - b).join(",")}`)
      }
    } else {
      // 结束阶段投影：只审"会在 endPhase 触发"的实体，不审己方主动技能
      const auditedEntities = new Set(entry.entities)
      const unauditedEntities = players.flatMap((p) =>
        boardEntities(p)
          .map((entity) => entity.defId)
          .filter((defId) => !auditedEntities.has(defId)),
      )
      if (unauditedEntities.length > 0) {
        blockers.push(
          `unaudited-endphase-entities:${[...new Set(unauditedEntities)].sort((a, b) => a - b).join(",")}`,
        )
      }
      /*
       * 结束阶段**必然**先 `onEndPhase`，之后引擎固定 `drawCardsPlain(who, 2)`（双向）再
       * `onRoundEnd`、`stepRound`（`core/src/game.ts` endPhase）。因此：
       * - 只要公开牌堆 `pileCard.length > 0`，抽到的牌就取决于隐藏牌序与隐藏牌表 ⇒ 投影不可
       *   当作确定结果（**不能**拿空堆替代，那会把"摸两张"抹成"摸零张"）；
       * - 手牌里的**未审计触发行**（`onDraw` / 手里事件牌的被动）同样会在这段结算里被触发。
       * 两条任一成立 ⇒ fail-closed，绝不为提高覆盖率而放宽。
       */
      const nonEmptyPiles = players.filter((p) => p.pileCount > 0).map((p) => p.who)
      if (nonEmptyPiles.length > 0) {
        blockers.push(`endphase-nonempty-pile:${nonEmptyPiles.join(",")}`)
      }
      const auditedCards = new Set(entry.cards)
      const unauditedHandCards = players.flatMap((p) =>
        (p.hand ?? [])
          .map((card) => card.defId)
          .filter((defId) => !auditedCards.has(defId)),
      )
      if (unauditedHandCards.length > 0) {
        blockers.push(
          `endphase-unaudited-hand:${[...new Set(unauditedHandCards)].sort((a, b) => a - b).join(",")}`,
        )
      }
      /*
       * 对手侧**立本（322008）**：它的 endPhase 吸收读的是**己方骰子**，但"仅己方侧"是审计表
       * 对该 defId 的前提；一旦它出现在**对手**场上，前提不成立 ⇒ 直接拒绝，不用同一张表。
       */
      const opponentLibenPresent = players[oppSideOf(side)].supports.some((entity) => entity.defId === 322008)
      if (opponentLibenPresent) {
        blockers.push("endphase-opponent-liben")
      }
      if (players[oppSideOf(side)].handCount > 0) blockers.push("endphase-hidden-hand")
      /*
       * **关键**：场上没有实体 ≠ 结束阶段可自动证明。
       *
       * 角色自身的**被动/触发技能**（`skillType === null`：endPhase / beforeAction / onDraw /
       * 状态变化等）同样会在结束阶段结算里触发，而它们读的状态我们并不都看得见。因此任何
       * 角色的被动/触发技能只要没被单独审计，就必须进 blockers——不能因为"没有场地实体"
       * 就宣告这一面可信。
       */
      const auditedPassiveSkills = new Set(entry.skills)
      const unauditedPassives: string[] = players.flatMap((p) =>
        p.characters.flatMap((character): string[] => {
          const definition = data.characters.get(character.defId)
          if (definition === undefined) return [`character:${character.defId}`]
          return (definition.skills ?? [])
            .filter((skill) => skill.skillType === null)
            .map((skill) => String(skill.id))
            .filter((skillId) => !auditedPassiveSkills.has(Number(skillId)))
        }),
      )
      if (unauditedPassives.length > 0) {
        blockers.push(
          `unaudited-passives:${[...new Set(unauditedPassives)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join(",")}`,
        )
      }
    }
  }
  if (phase !== "action") blockers.push("phase-not-action")
  const winner = view.winner === undefined ? null : ((view.winner === 1 ? 1 : 0) as 0 | 1)
  if (winner !== null) blockers.push("game-already-decided")

  // Even a zero-dice, empty-handed opponent may have an unexposed pending skipNextTurn.
  // The sole *offered* action would be declareEnd — but the engine might never issue that
  // RPC. Do not infer future initiative from the shape of a hypothetical slate.
  const opponentOptions = "partial" as const

  const certification: ViewCertification = {
    characters: monaCounterUnknown ? "uncertified" : "view",
    entities: entitiesCertified ? (fieldEntitiesPresent ? "view" : "none") : "uncertified",
    canCharged: "derived",
    flags: "unknown",
    roundSkillLog: "unknown",
    phaseLogs: "unknown",
    opponentOptions,
    notes,
    full: blockers.length === 0,
    blockers,
    audit: {
      purpose,
      version: entry?.version ?? null,
      skills: entry?.skills ?? [],
      cards: entry?.cards ?? [],
      entities: entry?.entities ?? [],
    },
  }
  const observation: PublicObservation = {
    schema: TACTICAL_PUBLIC_SCHEMA,
    side,
    phase,
    currentTurn: (view.currentTurn === 1 ? 1 : 0) as TacticalSide,
    roundNumber: view.roundNumber,
    winner,
    players: [players[0], players[1]] as const,
  }
  return { ok: true, observation, certification }
}

class UnknownDefinition extends Error {
  constructor(
    readonly definitionId: number,
    readonly where: string,
  ) {
    super(`[tactical-public-engine] 未知定义 ${definitionId}（${where}）`)
  }
}

export type ViewCloneResult =
  | {
    readonly ok: true
    readonly clone: PublicClone
    readonly certification: ViewCertification
  }
  | { readonly ok: false; readonly reason: ViewUnsupportedReason; readonly detail?: string }

/**
 * **生产的唯一克隆入口**（同步）：公开视图 ⇒ 认证过的 {@link PublicClone}。
 *
 * 与测试用的 `openPublicClone`（raw `GameState`）相比，这里根本拿不到 live state，且给不出
 * 的字段一律拒绝而不是补默认值。调用方**必须**看 `certification`：
 * - `full === true`：状态结构完整，可做前推/投影；
 * - `full === false`：只允许"逐动作另证"的用法（未观测变量未填充）；
 * - `opponentOptions === "partial"`：**不得**宣称"对手全应对覆盖"。
 */
export function openPublicCloneFromView(input: {
  readonly view: PbViewState
  readonly side: TacticalSide
  readonly data?: GameData
  /**
   * 审计用途。**调用方不能自带 skill 列表自证**：可用性只由 `tactical-audit.ts` 的
   * 版本×用途表决定。缺省/未覆盖 ⇒ `full === false`（fail-closed）。
   */
  readonly purpose?: TacticalAuditPurpose
  /**
   * 本局数据版本（配对局必须显式传，例如 `"v4.0.0"`）。缺省 = `CURRENT_VERSION`。
   * 传了 `data` 时还会断言 `data === getData(gameVersion)`，不匹配直接 fail-closed。
   */
  readonly gameVersion?: Version
}): ViewCloneResult {
  const version = resolveTacticalVersion({ data: input.data, gameVersion: input.gameVersion })
  if (!version.ok) return { ok: false, reason: "version-rejected", detail: version.reason }
  const data = version.data
  const observed = viewObservationOf(input.view, input.side, {
    data,
    purpose: input.purpose,
    gameVersion: input.gameVersion,
  })
  if (!observed.ok) return observed
  return {
    ok: true,
    clone: {
      observation: observed.observation,
      state: buildPublicClone(observed.observation, { data, version: input.gameVersion }),
      data,
    },
    certification: observed.certification,
  }
}

/**
 * **生产：行动克隆**（斩杀 / 产骰 / 两步线）。等价于 `openPublicCloneFromView` +
 * `purpose: "action"`，语义上强调"这份克隆只被授权用于行动相位推演"。
 *
 * `full === false` 时仍可拿到 `clone` 与 `certification.blockers`：允许调用方按
 * `blockers` 里的具体 defId 逐动作另证，但**不得**把整份克隆当可信面用。
 */
export function openTrustedActionClone(input: {
  readonly view: PbViewState
  readonly side: TacticalSide
  readonly data?: GameData
  readonly gameVersion?: Version
}): ViewCloneResult {
  return openPublicCloneFromView({ ...input, purpose: "action" })
}

/**
 * **生产：结束阶段投影克隆**。只审计 `endPhase` 相关触发的实体，**不**审己方主动技能
 * （那是行动克隆的面，两者不可互相冒用）。
 */
export function openTrustedEndPhaseClone(input: {
  readonly view: PbViewState
  readonly side: TacticalSide
  readonly data?: GameData
  readonly gameVersion?: Version
}): ViewCloneResult {
  return openPublicCloneFromView({ ...input, purpose: "end-phase" })
}

// ── 诊断 ──────────────────────────────────────────────────────────────────

/** 把克隆的公开面重新投影成观察（「克隆 ↔ 观察」一致性对账用） */
export function observationOfClone(clone: PublicClone): PublicObservation {
  return rawStateObservationOf({ state: clone.state, side: clone.observation.side })
}

/** 动作的紧凑文本（诊断/断言用） */
export function formatActionRef(ref: PublicActionRef): string {
  const cost = ref.cost.map((entry) => `${entry.type}x${entry.count}`).join("+") || "-"
  return `${ref.type}:${ref.definitionId}${ref.fast ? "(fast)" : ""}[${cost}]`
}
