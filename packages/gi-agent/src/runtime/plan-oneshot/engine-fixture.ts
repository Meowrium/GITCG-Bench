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
 * 引擎层 fixture：**不经过 Flash / 不读 output/ 大产物**，直接用 `@gi-tcg/core` 的
 * `Game` + `@gi-tcg/data` 的真实定义搭一个最小 action 相位对局，然后按技能 id 出招。
 *
 * 为什么需要它：卡面表的「互斥分支不相加」「条件段不算保底」是本模块的核心口径，但
 * 卡面表只是**静态读数**——只有让真引擎跑一次，才能证明读数与规则一致（一斗普攻是 2 点
 * 而不是 2+3=5；迪希雅首 E 不造成伤害、领域在场后的 E 才造成 1 点火伤并挂火）。
 *
 * 状态形状照 `packages/test/src/setup.ts` 的 `emptyPlayerState` / `State` 构造（同一
 * `GameState` 契约），但只保留本 fixture 需要的字段，避免引入 `@gi-tcg/test` 依赖。
 */

import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  getVersionBehavior,
  type CharacterState,
  type CharacterVariables,
  type EntityState,
  type ExtensionState,
  type GameState,
  type PlayerState,
} from "@gi-tcg/core"
import { Aura, DiceType } from "@gi-tcg/core/builder"
import getData from "@gi-tcg/data"

const data = getData(CURRENT_VERSION)

/** 右侧（对手）固定用的三个角色：只作血量靶子，不参与断言 */
const TARGET_CHARACTERS = [1308, 1315, 1205] as const

let nextEntityId = -9000000
function nextId(): number {
  return nextEntityId--
}

function characterState(defId: number): CharacterState {
  const definition = data.characters.get(defId)
  if (definition === undefined) throw new Error(`unknown character ${defId}`)
  return {
    [StateSymbol]: "character",
    id: nextId(),
    definition,
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs).map(([k, v]) => [k, v.initialValue]),
    ) as CharacterVariables,
    entities: [],
  }
}

function playerState(who: 0 | 1, characterDefIds: readonly number[], dice: number): PlayerState {
  const characters = characterDefIds.map(characterState)
  return {
    [StateSymbol]: "player",
    who,
    initialPile: [],
    pile: [],
    dice: Array.from({ length: dice }, () => DiceType.Omni),
    activeCharacterId: characters[0].id,
    characters,
    combatStatuses: [],
    summons: [],
    supports: [],
    hands: [],
    removedEntities: [],
    declaredEnd: false,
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

/** 一个已站在场上的召唤物（如迪希雅的净焰剑狱 113093） */
function summonState(defId: number, fromPlayer: 0 | 1): EntityState {
  const definition = data.entities.get(defId)
  if (definition === undefined) throw new Error(`unknown entity ${defId}`)
  return {
    [StateSymbol]: "entity",
    id: nextId(),
    definition,
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs).map(([k, v]) => [k, v.initialValue]),
    ),
    attachments: [],
  } as EntityState
}

export interface DeckLikeStateOptions {
  /** 我方角色 defId 列表（第一个 = 出战角色） */
  myCharacters: readonly number[]
  /** 我方已有的召唤物 defId */
  mySummons?: readonly number[]
  /** 骰子数量（恒为 omni；`alwaysOmni` 让元素费也能用 omni 支付） */
  dice?: number
}

/** 搭一个 `phase: "action"`、`currentTurn: 0`、第 1 轮的对局状态 */
export function actionPhaseState(opts: DeckLikeStateOptions): GameState {
  const extensions = data.extensions
    .values()
    .map((v): ExtensionState => ({ [StateSymbol]: "extension", definition: v, state: v.initialState }))
    .toArray()
  const base = playerState(0, opts.myCharacters, opts.dice ?? 8)
  // `summons` 在 PlayerState 上是 readonly，故用展开重建（不就地 push）
  const me: PlayerState = {
    ...base,
    summons: (opts.mySummons ?? []).map((defId) => summonState(defId, 0)),
  }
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
    players: [me, playerState(1, TARGET_CHARACTERS, 0)],
  } as GameState
}

/** RPC 响应壳（与 `packages/test/src/controller.ts` 的 `createRpcResponse` 同形） */
function rpcResponse(method: string, value: Record<string, unknown>) {
  return { response: { $case: method, value: value as never } } as never
}

interface ActionPrompt {
  who: 0 | 1
  actions: Array<{
    action?: { $case?: string; value?: { skillDefinitionId?: number; cardId?: number; targetIds?: number[] } }
    validity?: number
    requiredCost?: Array<{ type: number; count: number }>
  }>
  resolve: (index: number) => void
}

/**
 * 极小的对局驱动器：把 engine 的 `action` RPC 挂起，交给测试用 `nextPrompt()` 取回，
 * 再按技能 defId 选动作（费用一律用 omni 支付，`requiredCost` 里的 Energy 不计骰）。
 *
 * 其余 RPC（chooseActive / rerollDice / switchHands / selectCard）一律给"最省事的"
 * 固定答复——本 fixture 只关心出招后的伤害与附着。
 */
export class EngineDriver {
  readonly game: Game
  private pending: ActionPrompt | null = null
  private waiter: ((prompt: ActionPrompt) => void) | null = null
  private finished = false
  private eventWaiters: Array<() => void> = []
  /** 对局异常（`Game.start()` 的 reject 不算：terminate 是正常收尾） */
  startRejection: unknown = null

  constructor(state: GameState) {
    this.game = new Game(state)
    const config = { allowTuningAnyDice: true, alwaysOmni: true }
    this.game.players[0].config = config
    this.game.players[1].config = config
    for (const who of [0, 1] as const) {
      this.game.players[who].io.rpc = async (request: unknown) => {
        const req = request as { request?: { $case?: string; value?: Record<string, unknown> } }
        const method = req.request?.$case ?? ""
        const value = req.request?.value ?? {}
        switch (method) {
          case "rerollDice":
            return rpcResponse("rerollDice", { diceToReroll: [] })
          case "switchHands":
            return rpcResponse("switchHands", { removedHandIds: [] })
          case "chooseActive": {
            const ids = (value.candidateIds as number[] | undefined) ?? []
            return rpcResponse("chooseActive", { activeCharacterId: ids[0] ?? 0 })
          }
          case "selectCard": {
            const ids = (value.candidateDefinitionIds as number[] | undefined) ?? []
            return rpcResponse("selectCard", { selectedDefinitionId: ids[0] ?? 0 })
          }
          case "action":
            return new Promise((resolveResponse) => {
              const prompt: ActionPrompt = {
                who,
                actions: (value.action as ActionPrompt["actions"]) ?? [],
                resolve: (index: number) => {
                  const chosen = prompt.actions[index]
                  // 费用全额用 omni 支付（Energy 不是骰子）
                  const diceCount = (chosen?.requiredCost ?? []).reduce(
                    (sum, cost) => sum + (cost.type === DiceType.Energy ? 0 : cost.count),
                    0,
                  )
                  resolveResponse(
                    rpcResponse("action", {
                      chosenActionIndex: index,
                      usedDice: Array.from({ length: diceCount }, () => DiceType.Omni),
                    }) as never,
                  )
                },
              }
              if (this.waiter !== null) {
                const waiter = this.waiter
                this.waiter = null
                waiter(prompt)
              } else {
                this.pending = prompt
              }
              this.emit()
            })
          default:
            return rpcResponse(method, {})
        }
      }
    }
  }

  /** 唤醒所有 `whenSettled()` 的等待者（有新决策点 / 对局收尾） */
  private emit(): void {
    for (const resolve of this.eventWaiters.splice(0)) resolve()
  }

  start(): void {
    void this.game.start().then(
      () => {
        this.finished = true
        const waiter = this.waiter
        if (waiter !== null) {
          this.waiter = null
          waiter({ who: 0, actions: [], resolve: () => {} })
        }
        this.emit()
      },
      (e: unknown) => {
        this.startRejection = e
        this.finished = true
        const waiter = this.waiter
        if (waiter !== null) {
          this.waiter = null
          waiter({ who: 0, actions: [], resolve: () => {} })
        }
        this.emit()
      },
    )
  }

  /** 等下一次 `action` 决策点 */
  nextPrompt(): Promise<ActionPrompt> {
    if (this.pending !== null) {
      const prompt = this.pending
      this.pending = null
      return Promise.resolve(prompt)
    }
    return new Promise((resolve) => {
      this.waiter = resolve
    })
  }

  /**
   * 等**上一次动作结算完**：下一个决策点到达、对局收尾、或循环异常终止，三者任一即返回。
   * 断言只看此刻的 `state`（技能结算已经落盘）。
   *
   * 为什么要容下第三类事件：部分数据定义在「枚举下一个动作」阶段会抛内部错误
   * （`query @self found noncharacter entities`，与本次断言的伤害/附着无关），
   * 那同样表示「当前动作已结算完毕」——把它当成超时会让用例无谓地挂 30 秒。
   */
  async whenSettled(): Promise<void> {
    if (this.pending !== null || this.finished) return
    await new Promise<void>((resolve) => this.eventWaiters.push(resolve))
  }

  /**
   * 出招：等下一个我方决策点，选中 `skillDefinitionId` 对应的**有效**动作。
   * 返回该决策点的完整动作表（断言用：可确认技能确实在候选里）。
   */
  async useSkill(skillDefinitionId: number): Promise<ActionPrompt["actions"]> {
    const prompt = await this.nextPrompt()
    if (prompt.who !== 0) throw new Error(`expected my action prompt, got player ${prompt.who}`)
    const index = prompt.actions.findIndex(
      (a) => a.action?.$case === "useSkill" && a.action.value?.skillDefinitionId === skillDefinitionId,
    )
    if (index < 0) {
      throw new Error(
        `skill ${skillDefinitionId} is not an available action (offered: ${prompt.actions
          .map((a) => a.action?.value?.skillDefinitionId ?? a.action?.$case)
          .join(", ")})`,
      )
    }
    prompt.resolve(index)
    return prompt.actions
  }

  /** 结束回合（declaredEnd） */
  async declareEnd(): Promise<void> {
    const prompt = await this.nextPrompt()
    const index = prompt.actions.findIndex((a) => a.action?.$case === "declareEnd")
    if (index < 0) throw new Error("declareEnd is not available")
    prompt.resolve(index)
  }

  terminate(): void {
    try {
      this.game.terminate()
    } catch { /* 已终止 */ }
  }

  get state(): GameState {
    return this.game.state
  }
}

/** 我方出战角色 */
export function myActive(driver: EngineDriver): CharacterState {
  const me = driver.state.players[0]
  const ch = me.characters.find((c) => c.id === me.activeCharacterId)
  if (ch === undefined) throw new Error("no active character")
  return ch
}

/** 对手出战角色 */
export function oppActive(driver: EngineDriver): CharacterState {
  const opp = driver.state.players[1]
  const ch = opp.characters.find((c) => c.id === opp.activeCharacterId)
  if (ch === undefined) throw new Error("no opponent active character")
  return ch
}

export function healthOf(character: CharacterState): number {
  return Number((character.variables as Record<string, number>).health)
}

/**
 * 角色身上的元素附着（`CharacterState.variables.aura`，值是 `Aura` 枚举）。
 * 返回枚举**名**（`"pyro"` / `"none"` …），便于断言可读。
 */
export function auraOf(character: CharacterState): string {
  const value = Number((character.variables as Record<string, number>).aura ?? 0)
  const entry = Object.entries(Aura).find(([, v]) => v === value)
  return entry === undefined ? `unknown(${value})` : String(entry[0]).toLowerCase()
}

/** 便于测试引用真实角色/技能 defId（避免在测试里散落魔数） */
export const ENGINE_FIXTURE_IDS = {
  /** 迪希雅 */
  dehya: 1309,
  /** 熔铁流狱（元素战技 13092）：无净焰剑狱领域时**不造成伤害、不挂火** */
  moltenInferno: 13092,
  /** 净焰剑狱（召唤物 113093）：13092 的前置领域 */
  fierySanctumField: 113093,
  /** 荒泷一斗 */
  aratakiItto: 1605,
  /** 喧哗屋传说（普通攻击 16051）：2 或 3 点物理，**不是** 2+3=5 */
  fightClubLegend: 16051,
} as const
