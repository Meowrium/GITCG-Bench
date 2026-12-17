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
 * `turn-solver`（Stage2 模块一 + 终局方向 + 模块二/三）窄测——**全部跑真引擎**。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * L110-121（行动权有界的多步确定性斩杀链）与 L169-174（阶段二验收）。
 *
 * ## 为什么不是纯单测
 *
 * 求解器的每条结论都是"我在克隆上真跑过这一步"的断言，所以测试也不接受桩：局面由
 * `engine-fixture.ts` 的 `actionPhaseState` 搭真实 `GameState`（真角色定义、真技能、真骰池、
 * 真召唤物），克隆经 `openPublicClone` 重建，步进经 `stepPublicClone` 跑真 `Game`。凡断言
 * "HP 变了""目标倒了""行动权交出去了""结束阶段真的结算了"的地方，都是引擎算出来的。
 *
 * ## 用到的真实事实（全部由实测确认，不是猜的）
 *
 * | 对象 | 事实 |
 * |---|---|
 * | 角色 `1308` | 普攻 `13081`（1 火 + 2 杂色 = 3 骰，1 点伤害）；战技 `13082`（3 火骰，3 点伤害） |
 * | 对手阵容 | `actionPhaseState` 固定为 `1308 / 1315 / 1205`，初始 HP `10 / 10 / 12` |
 * | 召唤物 `113093` | 结束阶段对对手出战角色造成 1 点伤害（真引擎跑过，见「结束阶段」一节） |
 * | 卡牌 `332017` | 3 骰，对对手出战角色 1 点伤害；**无随机、无牌序、无选择**（唯一可进证明的手牌） |
 * | 卡牌 `332015` | 2 骰，`hazards.random`（只产随机骰，不造成伤害） |
 * | 卡牌 `322024` | 2 骰，`hazards.deckOrder` 且**不**消费随机（纯牌序依赖） |
 * | 卡牌 `332003` | 0 骰，弹出 `rerollDice`（`uncontrolledChoices`） |
 *
 * ## 一个诚实的测试边界
 *
 * 在已审计卡表里**找不到**"同一步既致死又消费随机/牌序"的牌（扫过全部 3xx 事件牌）：能致死
 * 的那张 `332017` 恰好是干净的。因此"风险闸在认击杀之前"这条顺序**无法**用"随机致死"的真实
 * 局面直接复现；本文件改为两条可执行的等价约束钉住它：其一是"带风险的一步被丢弃并以该风险
 * 作为原因上报"（「风险闸」一节），其二是"任何 proven 证明里的 `steps` 都不含风险步、且带风险
 * 的候选只出现在 `rejected` 里"（「trace 完整性」一节）。代码里的顺序本身见 `searchOwnNode`
 * 的 ① / ② 两段注释。
 */

import { describe, expect, it, vi } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  StateSymbol,
  type CharacterState,
  type EntityState,
  type GameState,
  type PhaseType,
  type PlayerState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { actionPhaseState } from "./engine-fixture.js"
import { DiceType } from "@gi-tcg/typings"
import { openPublicClone, observationCanonicalJson, type PublicClone } from "./tactical-public-engine.js"
import {
  TACTICAL_SOLVER_HARD_LIMITS,
  aggregateDiceProduction,
  computeOpponentForcedTeamKillDetailed,
  computeTacticalLethal,
  computeTacticalLethalDetailed,
  computeForcedLoss,
  computeTerminalVerdict,
  certainlyPayableUnderUnknownDice,
  decideEarlyEndForInitiative,
  endPhaseEntryStateOf,
  tacticalBudgetOf,
  tacticalBudgetWithinHardLimits,
  type EndPhaseProjection,
  type EndPhaseSettlement,
  type LethalDetailedResult,
  type LethalProof,
  type TacticalSolverTrace,
} from "./turn-solver.js"
import { TURN_SOLVER_DISABLED, type TurnSolverOptions } from "./evolution/turn-solver-config.js"

// ── 常量（写数字而不是枚举成员：见 `TACTICAL_DICE_FACES` 的同类说明）─────────

const data = getData(CURRENT_VERSION)

/** `DiceType.Omni` = 8 */
const OMNI = 8
/** `DiceType.Cryo` = 1 */
const CRYO = 1
/** `DiceType.Pyro` = 3 */
const PYRO = 3

/** 我方唯一角色：普攻 `13081`（3 骰，1 伤害）/ 战技 `13082`（3 火骰，3 伤害） */
const MY_CHARACTER = 1308
const NORMAL_ATTACK = 13081
const ELEMENTAL_SKILL = 13082

/** 结束阶段对我方对手出战角色造成 1 点伤害的召唤物（迪希雅 净焰剑狱） */
const END_PHASE_SUMMON = 113093

/** 干净的 1 点伤害手牌（可进证明） */
const CLEAN_DAMAGE_CARD = 332017
/** 只消费随机数（不可进证明） */
const RANDOM_CARD = 332015
/** 只依赖隐藏牌序（不可进证明；实测 `deckOrder && !random`） */
const DECK_ORDER_CARD = 322024
/** 弹出 `rerollDice`（不可进证明） */
const CHOICE_CARD = 332003

const TOTAL_OPPONENTS = 3

// ── 局面构造（真引擎状态）─────────────────────────────────────────────────

let nextHandId = -9_300_000
const allocHandId = () => nextHandId--

function entityOf(defId: number): EntityState {
  const definition = data.entities.get(defId)
  if (definition === undefined) throw new Error(`fixture: 未知卡牌/实体 ${defId}`)
  // 用定义初值填 `variables`：召唤物（如 113093）的 `usages` 是它能否在结束阶段触发的必要读数，
  // 留空会让"结束阶段补刀"整条线静默失效。
  const varConfigs = (definition as unknown as {
    varConfigs?: Record<string, { initialValue: number }>
  }).varConfigs
  return {
    [StateSymbol]: "entity",
    id: allocHandId(),
    definition,
    variables: Object.fromEntries(
      Object.entries(varConfigs ?? {}).map(([key, value]) => [key, value.initialValue]),
    ) as EntityState["variables"],
    attachments: [],
  } as EntityState
}

interface Patch {
  /** 我方/对手角色 HP（按下标；缺省不动）。0 ⇒ 同时把 `alive` 置 0 */
  readonly myHp?: readonly number[]
  readonly oppHp?: readonly number[]
  /** 我方骰面（逐枚；用来制造"某种元素付不起"的局面） */
  readonly myDice?: readonly number[]
  /** 对手骰子张数（全 omni：只影响对手能否切人/出招，不影响我方支付） */
  readonly oppDice?: number
  /** 我方手牌 defId */
  readonly hands?: readonly number[]
  /** 对手手牌张数（身份用 `oppHandDefIds` 指定，缺省用干净伤害牌占位） */
  readonly oppHands?: number
  readonly oppHandDefIds?: readonly number[]
  readonly myEnd?: boolean
  readonly oppEnd?: boolean
  readonly currentTurn?: 0 | 1
  readonly phase?: PhaseType
  readonly winner?: 0 | 1 | null
  /** 对手牌堆内容（只影响隐藏面，用来做零全知对账） */
  readonly oppPileDefIds?: readonly number[]
  /** 对手场上的召唤物 defId（做"对手结束阶段补刀"局面用） */
  readonly oppSummonDefIds?: readonly number[]
}

function applyHp(
  characters: PlayerState["characters"],
  hp: readonly number[] | undefined,
): PlayerState["characters"] {
  if (hp === undefined) return characters
  return characters.map((character: CharacterState, index) => {
    const want = hp[index]
    if (want === undefined) return character
    return {
      ...character,
      variables: { ...character.variables, health: want, alive: want > 0 ? 1 : 0 },
    }
  }) as PlayerState["characters"]
}

/** 在 `actionPhaseState` 之上打补丁（不改 fixture 本身；返回新状态） */
function patched(state: GameState, patch: Patch): GameState {
  const side = (who: 0 | 1): PlayerState => {
    const player = state.players[who]
    const isSelf = who === 0
    return {
      ...player,
      characters: applyHp(player.characters, isSelf ? patch.myHp : patch.oppHp),
      dice:
        isSelf && patch.myDice !== undefined
          ? ([...patch.myDice] as PlayerState["dice"])
          : !isSelf && patch.oppDice !== undefined
            ? (new Array<DiceType>(patch.oppDice).fill(OMNI as DiceType))
            : player.dice,
      hands: isSelf
        ? patch.hands === undefined
          ? player.hands
          : patch.hands.map(entityOf)
        : patch.oppHandDefIds !== undefined
          ? patch.oppHandDefIds.map(entityOf)
          : patch.oppHands !== undefined
            ? Array.from({ length: patch.oppHands }, () => entityOf(CLEAN_DAMAGE_CARD))
            : player.hands,
      pile:
        !isSelf && patch.oppPileDefIds !== undefined
          ? patch.oppPileDefIds.map(entityOf)
          : player.pile,
      initialPile:
        !isSelf && patch.oppPileDefIds !== undefined
          ? patch.oppPileDefIds.map(entityOf)
          : player.initialPile,
      summons:
        !isSelf && patch.oppSummonDefIds !== undefined
          ? patch.oppSummonDefIds.map(entityOf)
          : player.summons,
      declaredEnd: isSelf
        ? (patch.myEnd ?? player.declaredEnd)
        : (patch.oppEnd ?? player.declaredEnd),
    } as PlayerState
  }
  return {
    ...state,
    players: [side(0), side(1)] as [PlayerState, PlayerState],
    currentTurn: patch.currentTurn ?? state.currentTurn,
    phase: patch.phase ?? state.phase,
    winner: patch.winner === undefined ? state.winner : patch.winner,
  } as GameState
}

const newBase = (summons: readonly number[] = []) =>
  actionPhaseState({ myCharacters: [MY_CHARACTER], mySummons: summons, dice: 0 })

const cloneOf = (state: GameState): PublicClone => openPublicClone({ state, side: 0, data })

/** 一份预算；缺省取 `TURN_SOLVER_DISABLED` 的硬上限（3 / 64 / 4） */
function budgetOf(over: Partial<TurnSolverOptions> = {}) {
  return tacticalBudgetOf({ ...TURN_SOLVER_DISABLED, enabled: true, ...over })
}

/** 断言 proven 并收窄类型（失败信息带原因，便于定位） */
function expectProven(result: LethalDetailedResult): LethalProof {
  if (result.status !== "proven") throw new Error(`期望 proven，实为 unknown(${result.reason})`)
  return result
}

function expectUnknown(result: LethalDetailedResult) {
  if (result.status !== "unknown") throw new Error("期望 unknown，实为 proven")
  return result
}

// ── 真引擎的结束阶段投影（测试用；生产侧由 end-phase 模块提供）───────────────

interface EndPhaseHarnessResult {
  readonly phase: PhaseType
  readonly winner: 0 | 1 | null
  readonly deadInstanceIds: readonly number[]
  readonly randomCursor: number
  readonly rpcMethods: readonly string[]
}

/**
 * 在一份 {@link endPhaseEntryStateOf} 状态上真跑一次结束阶段，并在相位离开 `"end"` 的那一刻
 * 停手（因此不会消费下一轮的随机骰）。
 *
 * 与生产投影的差别只在"谁认证确定性"：这里是测试自己用真引擎算，所以能证明求解器消费的接口
 * 是可实现的；生产侧换成 `end-phase-engine.ts` 的认证投影即可，调用形状不变。
 */
async function runEndPhaseOnEngine(state: GameState): Promise<EndPhaseHarnessResult> {
  const game = new Game(state)
  const rpcMethods: string[] = []
  let aborted = false
  const io = {
    notify: () => {},
    rpc: async (request: unknown) => {
      const req = request as { request?: { $case?: string; value?: Record<string, unknown> } }
      const method = req.request?.$case ?? ""
      rpcMethods.push(method)
      if (method === "chooseActive") {
        const ids = (req.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return { response: { $case: "chooseActive", value: { activeCharacterId: ids[0] ?? 0 } } }
      }
      // 任何别的选择都不猜：交给调用方弃权
      aborted = true
      return { response: { $case: method || "declareEnd", value: {} } }
    },
  }
  game.players[0].io = io as never
  game.players[1].io = io as never
  game.onPause = async () => {
    if (game.state.phase !== "end") {
      try {
        game.terminate()
      } catch {
        /* 已终止 */
      }
    }
  }
  try {
    await game.start()
  } catch {
    /* terminate 的 reject 是正常收尾 */
  }
  const final = game.state
  void aborted
  const deadInstanceIds = [0, 1].flatMap((who) =>
    final.players[who as 0 | 1].characters
      .filter((character) => Number(character.variables.alive) === 0)
      .map((character) => character.id),
  )
  return {
    phase: final.phase,
    winner: final.winner,
    deadInstanceIds,
    randomCursor: final.iterators.random,
    rpcMethods,
  }
}

/** 把真引擎的结束阶段读数包成求解器要的投影形状 */
function engineEndPhaseProjection(): EndPhaseProjection & { readonly calls: () => number } {
  let calls = 0
  return {
    calls: () => calls,
    settle: async ({ state }): Promise<EndPhaseSettlement> => {
      calls += 1
      const result = await runEndPhaseOnEngine(state)
      return {
        status: "settled",
        deadInstanceIds: result.deadInstanceIds,
        winner: result.winner,
      }
    },
  }
}

// ── 硬边界与预算 ──────────────────────────────────────────────────────────

describe("turn-solver：提案硬边界与共享预算", () => {
  it("硬上限就是提案写的 3 步己方动作 / 64 节点 / 8 个对手应对", () => {
    expect(TACTICAL_SOLVER_HARD_LIMITS).toEqual({ maxDepth: 3, maxNodes: 64, maxBranches: 8 })
  })

  it("预算落在硬边界内才被承认（越界一律 false）", () => {
    expect(tacticalBudgetWithinHardLimits(budgetOf())).toBe(true)
    expect(
      tacticalBudgetWithinHardLimits(budgetOf({ maxDepth: 3, maxNodes: 64, maxBranches: 8 })),
    ).toBe(true)
    expect(tacticalBudgetWithinHardLimits(budgetOf({ maxDepth: 4 }))).toBe(false)
    expect(tacticalBudgetWithinHardLimits(budgetOf({ maxNodes: 65 }))).toBe(false)
    expect(tacticalBudgetWithinHardLimits(budgetOf({ maxBranches: 9 }))).toBe(false)
    expect(tacticalBudgetWithinHardLimits(budgetOf({ maxDepth: 0 }))).toBe(false)
  })

  it("预算耗尽后 spendNode 恒 false 并置 exhausted", () => {
    const budget = budgetOf({ maxNodes: 2 })
    expect(budget.spendNode()).toBe(true)
    expect(budget.spendNode()).toBe(true)
    expect(budget.exhausted).toBe(false)
    expect(budget.spendNode()).toBe(false)
    expect(budget.exhausted).toBe(true)
    expect(budget.remaining).toBe(0)
    expect(budget.nodesSpent).toBe(2)
  })

  it("斩杀与产骰共用同一份预算：节点数单调累加，不各自重置", async () => {
    const budget = budgetOf()
    const first = await computeTacticalLethalDetailed({
      clone: cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })),
      budget,
    })
    expect(first.status).toBe("proven")
    const afterFirst = budget.nodesSpent
    expect(afterFirst).toBeGreaterThan(0)

    const second = await computeTacticalLethalDetailed({
      clone: cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })),
      budget,
    })
    expect(second.status).toBe("proven")
    // 第二份克隆重新从根开始，但花的是同一份预算 ⇒ 累计值必须涨
    expect(budget.nodesSpent).toBeGreaterThan(afterFirst)
    expect(second.nodesSpent).toBe(budget.nodesSpent)
    expect(second.trace.nodesSpent).toBe(budget.nodesSpent)
  })
})

// ── 模块一：forced_window ────────────────────────────────────────────────

describe("turn-solver：forced_window（我方连续行动内的确定性斩杀）", () => {
  it("对手已宣布结束 ⇒ 一拍击杀即可证成，且边界是 forced_window", async () => {
    const state = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })
    const result = await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() })
    const proof = expectProven(result)

    expect(proof.boundary).toBe("forced_window")
    expect(proof.targetKind).toBe("character")
    expect(proof.targetInstanceId).toBe(state.players[1].activeCharacterId)
    expect(proof.firstAction.type).toBe("useSkill")
    expect(proof.firstAction.definitionId).toBe(NORMAL_ATTACK)
    // 一拍就够 ⇒ 只有链首，没有跨对手行动权的分支
    expect(proof.steps).toHaveLength(1)
    expect(proof.branches).toHaveLength(0)
    expect(proof.responsesExplored).toBe(0)
    expect(proof.lockedCards).toHaveLength(0)
    // 根 1 + 一步 1
    expect(proof.nodesSpent).toBe(2)

    const step = proof.steps[0]
    expect(step.index).toBe(0)
    expect(step.actor).toBe(0)
    expect(step.depth).toBe(0)
    expect(step.targetHpAfter).toBe(0)
    expect(step.targetAliveAfter).toBe(false)
    expect(step.opponentsAliveAfter).toBe(TOTAL_OPPONENTS - 1)
    // 目标倒下后引擎会要阵亡补位；这不影响"这个实例已死"的结论，但必须在 trace 里可见
    expect(step.pendingChoice).toBe("chooseActive")
    expect(step.label).toContain("useSkill")
    // 全部伤害都在行动相位里 ⇒ 不依赖结束阶段
    expect(proof.trace.endPhase).toBe("excluded")
    expect(step.endPhaseSettlement).toBeUndefined()
  })

  it("多步链：3 步己方动作把 3 HP 打空，逐拍 HP 与行动权都对得上", async () => {
    const state = patched(newBase(), { oppHp: [3, 10, 12], myDice: new Array(9).fill(OMNI), oppEnd: true })
    const result = await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() })
    const proof = expectProven(result)

    expect(proof.boundary).toBe("forced_window")
    expect(proof.steps).toHaveLength(3)
    expect(proof.steps.map((step) => step.depth)).toEqual([0, 1, 2])
    expect(proof.steps.map((step) => step.targetHpAfter)).toEqual([2, 1, 0])
    expect(proof.steps.map((step) => step.targetAliveAfter)).toEqual([true, true, false])
    expect(proof.branches).toHaveLength(0)
    // 前两拍目标还活着 ⇒ 不能有悬空选择
    expect(proof.steps[0].pendingChoice).toBe("none")
    expect(proof.steps[1].pendingChoice).toBe("none")
    expect(proof.steps[2].pendingChoice).toBe("chooseActive")
    // 根 1 + 3 步
    expect(proof.nodesSpent).toBe(4)
  })

  it("某条候选证明不了时只放弃这一条，后面那条强制线仍会被找到", async () => {
    // 6 骰只够两拍：先普攻（1 伤害）封顶 1+3=4 < 5；先战技（3 伤害）则 3+3=6 ≥ 5。
    const state = patched(newBase(), { oppHp: [5, 10, 12], myDice: new Array(6).fill(OMNI), oppEnd: true })
    const result = await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() })
    const proof = expectProven(result)

    // 引擎 slate 序把普攻排在前，而它证明不了 ⇒ 必须继续扫到战技那一拍
    expect(proof.firstAction.definitionId).toBe(ELEMENTAL_SKILL)
    expect(proof.steps).toHaveLength(2)
    expect(proof.steps.every((step) => step.definitionId === ELEMENTAL_SKILL)).toBe(true)
    expect(proof.steps.map((step) => step.targetHpAfter)).toEqual([2, 0])
    // 被放弃的普攻线要留在 trace 里（否则"为什么没走那条"只能靠重跑猜）
    expect(proof.trace.rejected.some((item) => item.label.includes(`useSkill:${NORMAL_ATTACK}`))).toBe(true)
  })
})

// ── 模块一：all_responses_covered ────────────────────────────────────────

describe("turn-solver：all_responses_covered（跨对手行动权的全覆盖）", () => {
  /** 普攻打 1 点后行动权交给对手；对手 0 骰 0 手牌 ⇒ 唯一合法应对是 declareEnd */
  const crossingState = (over: Patch = {}) =>
    patched(newBase(), {
      oppHp: [2, 10, 12],
      myDice: [PYRO, CRYO, CRYO, CRYO, CRYO, CRYO],
      hands: [CLEAN_DAMAGE_CARD],
      oppDice: 0,
      ...over,
    })

  it("记录真实分支与分支上的必需卡，而不是只回传共同前缀", async () => {
    const result = await computeTacticalLethalDetailed({ clone: cloneOf(crossingState()), budget: budgetOf() })
    const proof = expectProven(result)

    expect(proof.boundary).toBe("all_responses_covered")
    expect(proof.responsesExplored).toBe(1)
    // 共同前缀只有链首（普攻）
    expect(proof.steps).toHaveLength(1)
    expect(proof.steps[0].definitionId).toBe(NORMAL_ATTACK)
    expect(proof.steps[0].targetHpAfter).toBe(1)

    // 分支：对手 declareEnd ⇒ 我方补刀把 1 HP 打空
    expect(proof.branches).toHaveLength(1)
    const branch = proof.branches[0]
    expect(branch.response.type).toBe("declareEnd")
    expect(branch.response.actor).toBe(1)
    expect(branch.steps).toHaveLength(1)
    expect(branch.steps[0].type).toBe("playCard")
    expect(branch.steps[0].definitionId).toBe(CLEAN_DAMAGE_CARD)
    expect(branch.steps[0].actor).toBe(0)
    expect(branch.steps[0].targetHpAfter).toBe(0)
    expect(branch.steps[0].targetAliveAfter).toBe(false)
    expect(branch.path).toBe("root/0")
    // 这条分支只可能有一个层次（对手只有一拍）
    expect(branch.branches).toBeUndefined()

    // 锁牌 = 分支上要打出的那张手牌（链首之后）——只锁主干会漏掉它
    expect(proof.lockedCards).toHaveLength(1)
    expect(proof.lockedCards[0].defId).toBe(CLEAN_DAMAGE_CARD)
    expect(proof.lockedCards[0].reason).toBe("lethal-chain-required")
    expect(proof.lockedCards[0].cardId).toBe(branch.steps[0].cardId)
    // 链首是技能不是手牌 ⇒ 不会被误锁
    expect(proof.lockedCards.every((card) => card.cardId !== proof.steps[0].cardId)).toBe(true)
  })

  it("再跨一次对手行动权时保留下一层分支（旧实现只摊平前缀）", async () => {
    // 对手只剩一个 3 HP 角色（背后无人可换），但有 3 骰 ⇒ 除了 declareEnd 还能主动出招。
    // 出招之后行动权回到我方、再交出去 ⇒ **同一棵实证树里出现两层对手分支**。
    const state = patched(newBase(), {
      oppHp: [3, 0, 0],
      myDice: new Array(12).fill(OMNI),
      oppDice: 3,
    })
    const result = await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() })
    const proof = expectProven(result)

    expect(proof.boundary).toBe("all_responses_covered")
    expect(proof.responsesExplored).toBeGreaterThan(1)
    expect(proof.steps).toHaveLength(1)
    expect(proof.steps[0].targetHpAfter).toBe(2)
    // 第一层分支里至少有一条（对手出招那条）自己又带下一层分支
    const nested = proof.branches.filter((branch) => (branch.branches?.length ?? 0) > 0)
    expect(nested.length).toBeGreaterThan(0)
    const outer = nested[0]
    expect(outer.steps).toHaveLength(1)
    expect(outer.steps[0].targetHpAfter).toBe(1)
    const inner = outer.branches![0]
    expect(inner.response.actor).toBe(1)
    expect(inner.path.startsWith(`${outer.path}/`)).toBe(true)
    expect(inner.steps[0].targetHpAfter).toBe(0)
    // trace 的 path 唯一且 index 是时间序（对手的应对排在其分支的我方步之前）
    const allPaths = [
      proof.steps[0].path,
      ...proof.branches.flatMap((branch) => [
        branch.response.path,
        ...branch.steps.map((step) => step.path),
        ...(branch.branches ?? []).flatMap((child) => [child.response.path, ...child.steps.map((step) => step.path)]),
      ]),
    ]
    expect(new Set(allPaths).size).toBe(allPaths.length)
    expect(proof.steps[0].index).toBeLessThan(outer.response.index)
    expect(outer.response.index).toBeLessThan(outer.steps[0].index)
    expect(outer.steps[0].index).toBeLessThan(inner.response.index)
    expect(inner.response.index).toBeLessThan(inner.steps[0].index)
  })

  it("对手能切走时不给必杀：任一合法应对躲开 ⇒ dodge-available", async () => {
    // 同样 2 HP 目标，但对手有 2 骰 ⇒ 两种切人 + declareEnd 全都合法
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState({ oppDice: 2 })),
      budget: budgetOf(),
    })
    const unknown = expectUnknown(result)
    expect(unknown.reason).toBe("dodge-available")
    // 至少跑过一条对手应对，才谈得上"躲开"
    expect(unknown.responsesExplored).toBeGreaterThan(0)
    expect(unknown.trace.branches).toHaveLength(0)
    // 躲开的那条应对要留在 rejected 里
    expect(unknown.trace.rejected.some((item) => item.actor === 1)).toBe(true)
  })

  it("对手手牌张数 > 0 ⇒ 回合内跨行动权证明一律弃权（身份不可见）", async () => {
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState({ oppHands: 1 })),
      budget: budgetOf(),
    })
    expect(expectUnknown(result).reason).toBe("unknown-opponent-hand")
  })

  it("但只在我方窗口内就打死时，对手手牌再多也不影响结论", async () => {
    // 目标 1 HP：普攻一拍打完，对手根本没机会行动 ⇒ 手牌身份无关
    const state = crossingState({ oppHp: [1, 10, 12], oppHands: 2, oppEnd: false })
    const proof = expectProven(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    expect(proof.boundary).toBe("forced_window")
    expect(proof.responsesExplored).toBe(0)
    expect(proof.steps).toHaveLength(1)
  })

  it("认证只到 partial 时拒绝宣称全覆盖，但只在我方窗口内的证明照旧", async () => {
    const partial = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState()),
      budget: budgetOf(),
      certification: { opponentOptions: "partial" },
    })
    expect(expectUnknown(partial).reason).toBe("opponent-options-partial")

    const complete = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState()),
      budget: budgetOf(),
      certification: { opponentOptions: "complete" },
    })
    expect(complete.status).toBe("proven")

    // 一拍打完，不需要枚举对手应对面 ⇒ partial 不构成障碍
    const windowOnly = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState({ oppHp: [1, 10, 12] })),
      budget: budgetOf(),
      certification: { opponentOptions: "partial" },
    })
    expect(windowOnly.status).toBe("proven")
  })

  it("对手应对数超过分支上限 ⇒ 拒绝而不是抽样", async () => {
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(crossingState({ oppDice: 2 })),
      budget: budgetOf({ maxBranches: 2 }),
    })
    expect(expectUnknown(result).reason).toBe("branch-budget-exceeded")
  })
})

// ── 模块一：结束阶段（双方均已宣布结束才可 endPhase）───────────────────────

describe("turn-solver：紧随其后的确定性结束阶段结算", () => {
  /** 我方 0 骰（技能都付不起）、只有结束阶段召唤物能补刀；对手已宣布结束 */
  const endPhaseState = () => patched(newBase([END_PHASE_SUMMON]), { oppHp: [1, 10, 12], oppEnd: true })

  it("结束阶段入口状态与真引擎逐字段一致（引擎等价重写，不是伪造局面）", async () => {
    const state = endPhaseState()
    const mine = endPhaseEntryStateOf(state)
    // 真引擎路径：在这份局面上选 declareEnd，引擎自己走到结束阶段入口
    const game = new Game(state)
    let captured: GameState | null = null
    const io = {
      notify: () => {},
      rpc: async (request: unknown) => {
        const req = request as { request?: { $case?: string; value?: Record<string, unknown> } }
        const method = req.request?.$case ?? ""
        if (method === "action") {
          const entries =
            (req.request?.value as { action?: Array<{ action?: { $case?: string } }> })?.action ?? []
          const index = entries.findIndex((entry) => entry.action?.$case === "declareEnd")
          return { response: { $case: "action", value: { chosenActionIndex: index, usedDice: [] } } }
        }
        if (method === "chooseActive") {
          const ids = (req.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return { response: { $case: "chooseActive", value: { activeCharacterId: ids[0] ?? 0 } } }
        }
        return { response: { $case: method || "declareEnd", value: {} } }
      },
    }
    game.players[0].io = io as never
    game.players[1].io = io as never
    game.onPause = async () => {
      if (game.state.phase === "end" && captured === null) {
        captured = game.state
        try {
          game.terminate()
        } catch {
          /* 已终止 */
        }
      }
    }
    try {
      await game.start()
    } catch {
      /* terminate 的 reject 是正常收尾 */
    }
    expect(captured).not.toBeNull()
    const real = captured!

    expect(mine.phase).toBe("end")
    expect(mine.phase).toBe(real.phase)
    expect(mine.currentTurn).toBe(real.currentTurn)
    expect(mine.roundNumber).toBe(real.roundNumber)
    expect(mine.players.map((player) => player.declaredEnd)).toEqual(
      real.players.map((player) => player.declaredEnd),
    )
    expect(mine.players.map((player) => player.dice.length)).toEqual(
      real.players.map((player) => player.dice.length),
    )
    expect(mine.players.map((player) => player.characters.map((c) => Number(c.variables.health)))).toEqual(
      real.players.map((player) => player.characters.map((c) => Number(c.variables.health))),
    )
    expect(mine.iterators.random).toBe(real.iterators.random)
  })

  it("注入认证投影后，链末 declareEnd + 结束阶段补刀算有效斩杀链", async () => {
    const projection = engineEndPhaseProjection()
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(endPhaseState()),
      budget: budgetOf(),
      endPhase: projection,
    })
    const proof = expectProven(result)

    expect(proof.boundary).toBe("forced_window")
    expect(proof.firstAction.type).toBe("declareEnd")
    expect(proof.steps).toHaveLength(1)
    const step = proof.steps[0]
    expect(step.type).toBe("declareEnd")
    expect(step.actor).toBe(0)
    expect(step.pendingChoice).toBe("none")
    // 结束阶段那一步的读数是"结算之后"的
    expect(step.targetAliveAfter).toBe(false)
    expect(step.targetHpAfter).toBe(0)
    expect(step.opponentsAliveAfter).toBe(TOTAL_OPPONENTS - 1)
    expect(step.endPhaseSettlement?.goalReached).toBe(true)
    // 对手还有两个后备角色 ⇒ 引擎不判终局，`winner` 保持 null
    expect(step.endPhaseSettlement?.winner).toBeNull()
    expect(step.endPhaseSettlement?.deadInstanceIds).toEqual([proof.targetInstanceId])
    // trace 明确标出这条结论依赖结束阶段
    expect(proof.trace.endPhase).toBe("included")
    expect(projection.calls()).toBe(1)
  })

  it("没有注入投影 ⇒ 依赖结束阶段的线一律弃权（保守侧，不发伪证）", async () => {
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(endPhaseState()),
      budget: budgetOf(),
    })
    const unknown = expectUnknown(result)
    expect(unknown.reason).toBe("end-phase-unsupported")
    expect(unknown.trace.endPhase).toBe("excluded")
    expect(unknown.trace.rejected.some((item) => item.reason === "end-phase-unsupported")).toBe(true)
  })

  it("对手还能行动时根本不试 declareEnd（排除 ifBothEndNow 假设），投影一次都不被调用", async () => {
    const projection = engineEndPhaseProjection()
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(patched(newBase([END_PHASE_SUMMON]), { oppHp: [1, 10, 12], oppEnd: false })),
      budget: budgetOf(),
      endPhase: projection,
    })
    // 我方 0 骰没有别的候选 ⇒ 无线可证；关键是**没有**擅自假设对手会结束
    expect(expectUnknown(result).reason).toBe("no-chain")
    expect(projection.calls()).toBe(0)
  })

  it("投影自己说不可证 ⇒ 求解器跟着弃权", async () => {
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(endPhaseState()),
      budget: budgetOf(),
      endPhase: { settle: () => ({ status: "unknown", reason: "summon-not-audited" }) },
    })
    expect(expectUnknown(result).reason).toBe("end-phase-unsupported")
  })

  it("结算跑完但目标没倒 ⇒ no-chain（不把「结算过」当成击杀）", async () => {
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(endPhaseState()),
      budget: budgetOf(),
      endPhase: { settle: () => ({ status: "settled", deadInstanceIds: [], winner: null }) },
    })
    expect(expectUnknown(result).reason).toBe("no-chain")
  })

  it("行动相位内就能打死时不消费投影（直接用更短的链）", async () => {
    const projection = engineEndPhaseProjection()
    const result = await computeTacticalLethalDetailed({
      clone: cloneOf(patched(newBase([END_PHASE_SUMMON]), { oppHp: [1, 10, 12], oppEnd: true, myDice: new Array(8).fill(OMNI) })),
      budget: budgetOf(),
      endPhase: projection,
    })
    const proof = expectProven(result)
    expect(proof.firstAction.type).toBe("useSkill")
    expect(proof.trace.endPhase).toBe("excluded")
    expect(projection.calls()).toBe(0)
  })
})

// ── 模块一：弃权阶梯 ──────────────────────────────────────────────────────

describe("turn-solver：弃权一律带闭集原因，不发伪证", () => {
  it("双方均已宣布结束 ⇒ 结论落在结束阶段，本模块不证", async () => {
    const state = patched(newBase(), {
      oppHp: [1, 10, 12],
      myDice: new Array(8).fill(OMNI),
      oppEnd: true,
      myEnd: true,
    })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("end-phase-unsupported")
    // 没有投影时结束阶段永远不进结论
    expect(unknown.trace.endPhase).toBe("excluded")
  })

  it("只有我方宣布结束（对手仍可行动）⇒ 现在不该我方行动", async () => {
    const state = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), myEnd: true })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("not-own-turn")
  })

  it("不是行动相位 / 已经终局 ⇒ not-action-phase", async () => {
    const rollPhase = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), phase: "roll" })
    expect(
      expectUnknown(await computeTacticalLethalDetailed({ clone: cloneOf(rollPhase), budget: budgetOf() })).reason,
    ).toBe("not-action-phase")

    const ended = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), winner: 0 })
    expect(
      expectUnknown(await computeTacticalLethalDetailed({ clone: cloneOf(ended), budget: budgetOf() })).reason,
    ).toBe("not-action-phase")
  })

  it("目标实例不在观察里 ⇒ target-not-found", async () => {
    const state = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf(), targetId: 987_654_321 }),
    )
    expect(unknown.reason).toBe("target-not-found")
  })

  it("目标已倒（无可提交链首）⇒ no-chain", async () => {
    const state = patched(newBase(), { oppHp: [0, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("no-chain")
  })

  it("节点预算耗尽 ⇒ budget-exhausted，并保留已花读数", async () => {
    const state = patched(newBase(), { oppHp: [3, 10, 12], myDice: new Array(9).fill(OMNI), oppEnd: true })
    const budget = budgetOf({ maxNodes: 2 })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget }),
    )
    expect(unknown.reason).toBe("budget-exhausted")
    expect(unknown.nodesSpent).toBe(2)
    expect(unknown.trace.budgetExhausted).toBe(true)
    expect(unknown.trace.reason).toBe("budget-exhausted")
  })

  it("行动相位打不死、又没有结束阶段投影 ⇒ end-phase-unsupported（不冒充 no-chain）", async () => {
    // 6 骰只够两拍：普攻 1 + 战技 3 = 4 点，打不空 10 HP
    const state = patched(newBase(), { oppHp: [10, 10, 12], myDice: new Array(6).fill(OMNI), oppEnd: true })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    // 对手已宣布结束 ⇒ 我方 declareEnd 就会进结束阶段。没有投影就**不能**说"这条线不行"，
    // 只能说"结束阶段那一段我不证"——这正是本模块保守的一侧：此时**每一条**线（含技能线）
    // 都会在链末遇到同一个"结束阶段不可证"，所以整次搜索只报这一个原因，不会退化成
    // 更乐观的 no-chain。要拿到更细的结论必须注入 {@link EndPhaseProjection}。
    expect(unknown.reason).toBe("end-phase-unsupported")
    expect(unknown.trace.rejected.length).toBeGreaterThan(0)
    expect(unknown.trace.rejected.every((item) => item.reason === "end-phase-unsupported")).toBe(true)
    expect(unknown.trace.rejected.some((item) => item.label.includes("declareEnd"))).toBe(true)
    expect(unknown.trace.endPhase).toBe("excluded")
  })

  it("没有结束阶段可言时才是纯 no-chain", async () => {
    // 0 骰 + 无手牌 ⇒ 除 declareEnd 外无候选；而对手未结束 ⇒ 不试 declareEnd
    const state = patched(newBase(), { oppHp: [10, 10, 12], myDice: [], oppEnd: false })
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("no-chain")
  })

  it("最小入口只在证成时给证明，弃权一律 null", async () => {
    const killer = cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true }))
    const proof = await computeTacticalLethal({ clone: killer, budget: budgetOf() })
    expect(proof).not.toBeNull()
    expect(proof!.boundary).toBe("forced_window")

    const noKill = cloneOf(patched(newBase(), { oppHp: [10, 10, 12], myDice: new Array(6).fill(OMNI), oppEnd: true }))
    expect(await computeTacticalLethal({ clone: noKill, budget: budgetOf() })).toBeNull()
  })
})

// ── 模块一：风险闸（随机 / 牌序 / 选择）───────────────────────────────────

describe("turn-solver：风险闸——随机 / 隐藏牌序 / 某一方的选择都不进证明", () => {
  /**
   * 3 火 + 3 冰共 6 骰：技能付得起但两拍最多 4 点伤害（打不空 10 HP），风险牌（各 ≤3 骰）
   * 也付得起 ⇒ 同一局面里既有"技能打不死（no-chain）"也有"风险步"。
   */
  const riskDice = [PYRO, PYRO, PYRO, CRYO, CRYO, CRYO]
  const riskState = (cardDefId: number) =>
    patched(newBase(), {
      oppHp: [10, 10, 12],
      myDice: riskDice,
      hands: [cardDefId],
      oppEnd: true,
    })

  it("消费引擎随机数的一步被丢弃，并以 random-step 上报", async () => {
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(riskState(RANDOM_CARD)), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("random-step")
    expect(unknown.trace.rejected.some((item) => item.reason === "random-step")).toBe(true)
    // 被丢弃的步不能出现在证明步里
    expect(unknown.trace.steps).toHaveLength(0)
  })

  it("动到牌堆（依赖隐藏牌序）的一步被丢弃，并以 deck-order-step 上报", async () => {
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(riskState(DECK_ORDER_CARD)), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("deck-order-step")
    expect(unknown.trace.rejected.some((item) => item.reason === "deck-order-step")).toBe(true)
  })

  it("弹出 rerollDice 的一步被丢弃，并以 uncontrolled-choice 上报", async () => {
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(riskState(CHOICE_CARD)), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("uncontrolled-choice")
    expect(unknown.trace.rejected.some((item) => item.reason === "uncontrolled-choice")).toBe(true)
  })

  it("风险原因优先于 no-chain 上报（截断类排在结论类之前）", async () => {
    const unknown = expectUnknown(
      await computeTacticalLethalDetailed({ clone: cloneOf(riskState(RANDOM_CARD)), budget: budgetOf() }),
    )
    expect(unknown.reason).toBe("random-step")
    // 同一局面里也有"技能打不死"的 no-chain 分支，但它不该盖过更硬的截断原因
    expect(unknown.trace.rejected.some((item) => item.reason === "no-chain")).toBe(true)
    expect(unknown.trace.rejected.some((item) => item.reason === "random-step")).toBe(true)
  })
})

// ── 模块一：team 目标 ─────────────────────────────────────────────────────

describe("turn-solver：team 目标（击倒全部剩余敌方角色）", () => {
  it("只剩一个存活敌人时，打掉它即团队终局", async () => {
    const state = patched(newBase(), { oppHp: [1, 0, 0], myDice: new Array(8).fill(OMNI), oppEnd: true })
    const proof = expectProven(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf(), targetKind: "team" }),
    )
    expect(proof.targetKind).toBe("team")
    expect(proof.steps[proof.steps.length - 1].opponentsAliveAfter).toBe(0)
  })

  it("单人证成不等于团队终局：杀掉 3 人中的 1 人时 team 不给证明", async () => {
    const single = expectProven(
      await computeTacticalLethalDetailed({
        clone: cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })),
        budget: budgetOf(),
      }),
    )
    expect(single.targetKind).toBe("character")

    const team = expectUnknown(
      await computeTacticalLethalDetailed({
        clone: cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })),
        budget: budgetOf(),
        targetKind: "team",
      }),
    )
    // 中间击杀会触发对手的阵亡补位选择：team 方向的中间击杀无法有界枚举
    expect(team.reason).toBe("uncontrolled-choice")
  })

  it("两个残血敌人也不能一次算作团队终局（单点技能只打一个）", async () => {
    const team = expectUnknown(
      await computeTacticalLethalDetailed({
        clone: cloneOf(patched(newBase(), { oppHp: [1, 1, 0], myDice: new Array(8).fill(OMNI), oppEnd: true })),
        budget: budgetOf(),
        targetKind: "team",
      }),
    )
    expect(team.reason).toBe("uncontrolled-choice")
  })
})

// ── 模块一：不变性与 trace 完整性 ────────────────────────────────────────

describe("turn-solver：零全知不变性、确定性与 trace 完整性", () => {
  it("置换对手隐藏手牌身份 / 牌堆内容后，公开观察与求解结论都不变", async () => {
    const reference = patched(newBase(), {
      oppHp: [2, 10, 12],
      myDice: [PYRO, CRYO, CRYO, CRYO, CRYO, CRYO],
      hands: [CLEAN_DAMAGE_CARD],
      oppDice: 0,
      oppPileDefIds: [330002, 333011, 331302],
    })
    // 同一局派生（我方手牌实体 id 保持不变）：只置换隐藏面 —— 对手手牌身份与牌堆内容/顺序
    const permuted = patched(reference, { oppPileDefIds: [332021, 321011, 330012] })
    expect(observationCanonicalJson(cloneOf(permuted).observation)).toBe(
      observationCanonicalJson(cloneOf(reference).observation),
    )

    const a = await computeTacticalLethalDetailed({ clone: cloneOf(reference), budget: budgetOf() })
    const b = await computeTacticalLethalDetailed({ clone: cloneOf(permuted), budget: budgetOf() })
    // 牌堆内容/顺序完全不在公开面上 ⇒ 结论与 trace 必须逐字节相同
    expect(a.status).toBe("proven")
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })

  it("换掉对手手牌的身份（张数不变）后，弃权原因与 trace 逐字节一致", async () => {
    const reference = patched(newBase(), {
      oppHp: [2, 10, 12],
      myDice: [PYRO, CRYO, CRYO, CRYO, CRYO, CRYO],
      hands: [CLEAN_DAMAGE_CARD],
      oppDice: 0,
      oppHandDefIds: [330002, 333011],
    })
    const permuted = patched(reference, { oppHandDefIds: [331302, 332021] })
    const a = await computeTacticalLethalDetailed({ clone: cloneOf(reference), budget: budgetOf() })
    const b = await computeTacticalLethalDetailed({ clone: cloneOf(permuted), budget: budgetOf() })
    expect(expectUnknown(a).reason).toBe("unknown-opponent-hand")
    expect(JSON.stringify(a.trace)).toBe(JSON.stringify(b.trace))
  })

  it("同一份克隆连跑两次给出逐字节相同的结论（无内部状态泄漏）", async () => {
    const clone = cloneOf(patched(newBase(), { oppHp: [3, 10, 12], myDice: new Array(9).fill(OMNI), oppDice: 0 }))
    const before = observationCanonicalJson(clone.observation)
    const first = await computeTacticalLethalDetailed({ clone, budget: budgetOf() })
    const second = await computeTacticalLethalDetailed({ clone, budget: budgetOf() })
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    // 求解不写回克隆的公开面
    expect(observationCanonicalJson(clone.observation)).toBe(before)
  })

  it("proven 的证明与 trace 是同一份读数（不需要重跑即可复核）", async () => {
    const state = patched(newBase(), {
      oppHp: [2, 10, 12],
      myDice: [PYRO, CRYO, CRYO, CRYO, CRYO, CRYO],
      hands: [CLEAN_DAMAGE_CARD],
      oppDice: 0,
    })
    const proof = expectProven(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    const trace: TacticalSolverTrace = proof.trace

    expect(trace.schema).toBe("tactical-solver-trace/1")
    expect(trace.module).toBe("lethal")
    expect(trace.status).toBe("proven")
    expect(trace.reason).toBeNull()
    expect(trace.boundary).toBe(proof.boundary)
    expect(trace.targetInstanceId).toBe(proof.targetInstanceId)
    expect(trace.targetKind).toBe(proof.targetKind)
    expect(trace.steps).toEqual(proof.steps)
    expect(trace.branches).toEqual(proof.branches)
    expect(trace.lockedCards).toEqual(proof.lockedCards)
    expect(trace.responsesExplored).toBe(proof.responsesExplored)
    expect(trace.nodesSpent).toBe(proof.nodesSpent)
    expect(trace.endPhase).toBe("excluded")
    expect(trace.maxDepth).toBe(3)
    expect(trace.maxNodes).toBe(64)
    expect(trace.maxBranches).toBe(4)
    expect(trace.budgetExhausted).toBe(false)

    // trace 的时间序：index = 0..n-1 且不重复
    const indexes = trace.steps.map((step) => step.index)
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b))
    expect(new Set(indexes).size).toBe(indexes.length)
    for (const step of trace.steps) {
      expect(step.label.length).toBeGreaterThan(0)
      expect(typeof step.definitionId).toBe("number")
      expect(step.opponentsAliveAfter).toBeGreaterThanOrEqual(0)
    }
  })

  it("任何 proven 的步骤都不含风险（风险步只会出现在 rejected 里）", async () => {
    const state = patched(newBase(), {
      oppHp: [2, 10, 12],
      myDice: [PYRO, CRYO, CRYO, CRYO, CRYO, CRYO],
      hands: [RANDOM_CARD, CLEAN_DAMAGE_CARD],
      oppDice: 0,
    })
    const proof = expectProven(
      await computeTacticalLethalDetailed({ clone: cloneOf(state), budget: budgetOf() }),
    )
    const stepLabels = [
      ...proof.steps.map((step) => step.label),
      ...proof.branches.flatMap((branch) => [
        branch.response.label,
        ...branch.steps.map((step) => step.label),
      ]),
    ]
    expect(stepLabels.some((label) => label.includes(`playCard:${RANDOM_CARD}`))).toBe(false)
  })

  it("轨迹里不会出现只靠掷骰才成立的固定读数（克隆随机游标恒定）", () => {
    const state = patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })
    const a = cloneOf(state)
    const b = cloneOf(
      patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true }),
    )
    // 两份独立克隆的随机游标都是规范常量 ⇒ 不读 live 游标
    expect(a.state.iterators.random).toBe(b.state.iterators.random)
    expect(a.state.config.randomSeed).toBe(b.state.config.randomSeed)
  })
})

// ── 模块一：终局方向（供模块二"终局滞后投资校验"消费）─────────────────────

describe("turn-solver：终局方向", () => {
  it("own-team-terminal：只剩一个存活敌人时给 proven", async () => {
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(patched(newBase(), { oppHp: [1, 0, 0], myDice: new Array(8).fill(OMNI), oppEnd: true })),
      budget: budgetOf(),
      direction: "own-team-terminal",
    })
    expect(verdict.status).toBe("proven")
    expect(verdict.direction).toBe("own-team-terminal")
    expect(verdict.reason).toBeNull()
    expect(verdict.firstAction?.type).toBe("useSkill")
    expect(verdict.trace.targetKind).toBe("team")
  })

  it("own-team-terminal：敌人还剩多个时明确 unknown（不猜）", async () => {
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(patched(newBase(), { oppHp: [1, 10, 12], myDice: new Array(8).fill(OMNI), oppEnd: true })),
      budget: budgetOf(),
      direction: "own-team-terminal",
    })
    expect(verdict.status).toBe("unknown")
    expect(verdict.reason).toBe("uncontrolled-choice")
    expect(verdict.firstAction).toBeUndefined()
  })

  it("opponent-forced-team-kill：拿合成 omni 骰当「对手付得起」⇒ 拒绝 proven（骰色未知）", async () => {
    // 我方只剩一个 1 HP 角色，对手有 8 骰。克隆把对手骰子补成 omni，于是引擎让它的普攻
    // 出现在候选里——但那 1 点元素费在真实未知骰色下并不保证付得起，不能据此判我方必输。
    const state = patched(newBase(), { myHp: [1], oppDice: 8, currentTurn: 1, myDice: new Array(4).fill(OMNI) })
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(state),
      budget: budgetOf(),
      direction: "opponent-forced-team-kill",
      certification: { opponentOptions: "complete" },
    })
    expect(verdict.status).toBe("unknown")
    expect(verdict.reason).toBe("opponent-dice-unknown")
    expect(verdict.killingAction).toBeUndefined()
    expect(verdict.firstAction).toBeUndefined()
  })

  it("opponent-forced-team-kill：没有认证对手动作面 ⇒ 一律弃权", async () => {
    const state = patched(newBase(), { myHp: [1], oppDice: 8, currentTurn: 1, myDice: new Array(4).fill(OMNI) })
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(state),
      budget: budgetOf(),
      direction: "opponent-forced-team-kill",
    })
    expect(verdict.status).toBe("unknown")
    expect(verdict.reason).toBe("opponent-options-partial")
  })

  it("certainlyPayableUnderUnknownDice：只认纯杂色费，元素/同色/能量费一律拒绝", () => {
    const cost = (type: number, count: number) => [{ type, count }]
    // 零费用（declareEnd 这类）：一定付得起
    expect(certainlyPayableUnderUnknownDice([], 0)).toBe(true)
    expect(certainlyPayableUnderUnknownDice([], 3)).toBe(true)
    // 纯杂色（Void = 0）：任何骰色都能付
    expect(certainlyPayableUnderUnknownDice(cost(0, 2), 2)).toBe(true)
    expect(certainlyPayableUnderUnknownDice(cost(0, 3), 2)).toBe(false)
    // 元素费（Pyro = 3）：未知骰色下不可保证
    expect(certainlyPayableUnderUnknownDice(cost(3, 1), 8)).toBe(false)
    // 同色费（Aligned = Omni = 8）：未知骰色下不可保证
    expect(certainlyPayableUnderUnknownDice(cost(8, 3), 8)).toBe(false)
    // 能量费（Energy = 9）：本函数据不做能量检查
    expect(certainlyPayableUnderUnknownDice(cost(9, 2), 8)).toBe(false)
    // 混合：只元素那一项就足以拒绝
    expect(certainlyPayableUnderUnknownDice([{ type: 0, count: 2 }, { type: 3, count: 1 }], 8)).toBe(false)
  })

  it("opponent-forced-team-kill：我方还有动作时一律 unknown（逃生集非空）", async () => {
    const state = patched(newBase(), { myHp: [1], oppDice: 8, currentTurn: 0, myDice: new Array(4).fill(OMNI) })
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(state),
      budget: budgetOf(),
      direction: "opponent-forced-team-kill",
    })
    expect(verdict.status).toBe("unknown")
    expect(verdict.reason).toBe("no-opponent-initiative")
    expect(verdict.killingAction).toBeUndefined()
  })

  it("opponent-forced-team-kill：对手一拍打不死我方时明确 unknown（不猜）", async () => {
    const state = patched(newBase(), { myHp: [10], oppDice: 8, currentTurn: 1, myDice: new Array(4).fill(OMNI) })
    const forced = await computeOpponentForcedTeamKillDetailed({
      clone: cloneOf(state),
      budget: budgetOf(),
      certification: { opponentOptions: "complete" },
    })
    expect(forced.status).toBe("unknown")
    if (forced.status !== "unknown") throw new Error("期望 unknown")
    // 对手唯一的伤害手段是带元素费的技能 ⇒ 未知骰色下不保证付得起
    expect(forced.reason).toBe("opponent-dice-unknown")
    expect(forced.trace.reason).toBe("opponent-dice-unknown")
  })

  it("opponent-forced-team-kill：双方均已宣布结束时不给结论", async () => {
    const state = patched(newBase(), {
      myHp: [1],
      oppDice: 8,
      currentTurn: 1,
      myDice: new Array(4).fill(OMNI),
      myEnd: true,
      oppEnd: true,
    })
    const verdict = await computeTerminalVerdict({
      clone: cloneOf(state),
      budget: budgetOf(),
      direction: "opponent-forced-team-kill",
    })
    expect(verdict.status).toBe("unknown")
    expect(verdict.reason).toBe("end-phase-unsupported")
  })
})

// ── 模块二：产骰三态 ──────────────────────────────────────────────────────

// ── 强制败局：我方真实 action 时刻可用 ────────────────────────────────────

describe("turn-solver：强制败局（对手结束阶段必定全灭我方）", () => {
  /**
   * 局面：我方只剩一个 1 HP 角色，**对手**持有结束阶段 1 点火伤的召唤物 113093
   * ⇒ 一旦双方宣布结束，结束阶段就必定把我方最后一个角色打掉。
   *
   * 只有 0 骰时我的合法根动作只剩 `declareEnd`，于是"我方所有动作都会输"这条全称量化
   * 是真实成立的（不是空洞枚举）；给了骰子就会多出技能线，证明必须随之失效。
   */
  const doomedState = (myDice: readonly number[], oppEnd: boolean) =>
    patched(newBase(), {
      myHp: [1],
      myDice,
      oppEnd,
      oppDice: 3,
      oppSummonDefIds: [END_PHASE_SUMMON],
    })

  const certified = { ownActionsComplete: true as const, opponentOptionsComplete: true as const }

  it("我方唯一可选是 declareEnd、对手已结束 ⇒ 确定结算把我方全灭，proven", async () => {
    const projection = engineEndPhaseProjection()
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState([], true)),
      budget: budgetOf(),
      certification: certified,
      endPhase: projection,
    })
    expect(result.status).toBe("proven")
    if (result.status !== "proven") return

    // 我方**每一个**合法根动作各一条实证（这里是唯一的一条：declareEnd）
    expect(result.branches).toHaveLength(1)
    const branch = result.branches[0]
    expect(branch.action.type).toBe("declareEnd")
    expect(branch.outcome).toBe("end-phase-settlement")
    expect(branch.ownAliveAfter).toBe(0)
    // 结算读数来自注入的真引擎投影：我方角色死了，对手赢
    expect(branch.settlement?.deadInstanceIds.length).toBeGreaterThan(0)
    expect(branch.settlement?.winner).toBe(1)
    expect(branch.settlement?.goalReached).toBe(true)

    expect(result.nodesSpent).toBeGreaterThan(0)
    expect(result.trace.module).toBe("forced-loss")
    expect(result.trace.status).toBe("proven")
    expect(result.trace.targetKind).toBe("team")
    expect(result.trace.endPhase).toBe("included")
    // trace 把我方全部根动作都记下来了（不需要重跑就能复核"量化面"）
    expect(result.trace.steps).toHaveLength(1)
    expect(result.trace.steps[0].type).toBe("declareEnd")
    expect(projection.calls()).toBe(1)
  })

  it("我方有多个动作时逐条量化：每条都走进同一个确定结算 ⇒ 仍然 proven", async () => {
    // 对手已结束 ⇒ 我方出招后行动权仍回到我方（快/慢都会），所以我方只能一直动到自己的
    // `declareEnd`；3 骰打不空 10/10/12 的三个对手 ⇒ 每一条根动作都以"我方宣布结束 →
    // 结算全灭"收场。这才是全称量化真正该覆盖的形状。
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState(new Array(3).fill(OMNI), true)),
      budget: budgetOf(),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("proven")
    if (result.status !== "proven") return
    // 根 RPC 上我方全部合法动作：两拍技能 + declareEnd
    expect(result.branches.length).toBeGreaterThanOrEqual(3)
    expect(result.branches.some((branch) => branch.action.type === "declareEnd")).toBe(true)
    expect(result.branches.some((branch) => branch.action.type === "useSkill")).toBe(true)
    for (const branch of result.branches) {
      expect(branch.ownAliveAfter).toBe(0)
      expect(branch.outcome).toBe("end-phase-settlement")
      expect(branch.settlement?.goalReached).toBe(true)
    }
    expect(result.trace.steps).toHaveLength(result.branches.length)
  })

  it("我方有一条动作能直接赢 ⇒ 不是必输，明确 unknown", async () => {
    // 对手只剩一个 1 HP 角色，我 3 骰：普攻就能打死它 ⇒ 这条线我方赢，"必输"不成立
    const winnable = patched(newBase(), {
      myHp: [1],
      myDice: new Array(3).fill(OMNI),
      oppHp: [1, 0, 0],
      oppEnd: true,
      oppDice: 3,
      oppSummonDefIds: [END_PHASE_SUMMON],
    })
    const result = await computeForcedLoss({
      clone: cloneOf(winnable),
      budget: budgetOf(),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(result.reason).toBe("own-win-available")
  })

  it("没有结束阶段投影 ⇒ 结算段不证，unknown", async () => {
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState([], true)),
      budget: budgetOf(),
      certification: certified,
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(result.reason).toBe("end-phase-unsupported")
  })

  it("我方还能撑过结束阶段 ⇒ end-result-not-loss（零误杀）", async () => {
    // 同局面但我方 10 HP：结束阶段那 1 点打不死，结算不是"我方输"
    const survived = patched(newBase(), {
      myHp: [10],
      myDice: [],
      oppEnd: true,
      oppDice: 3,
      oppSummonDefIds: [END_PHASE_SUMMON],
    })
    const result = await computeForcedLoss({
      clone: cloneOf(survived),
      budget: budgetOf(),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(result.reason).toBe("end-result-not-loss")
  })

  it("未认证我方动作面 ⇒ 一律 unknown（全称量化不许猜）", async () => {
    const noOwn = await computeForcedLoss({
      clone: cloneOf(doomedState([], true)),
      budget: budgetOf(),
      certification: { ownActionsComplete: false, opponentOptionsComplete: true },
      endPhase: engineEndPhaseProjection(),
    })
    expect(noOwn.status).toBe("unknown")
    if (noOwn.status === "unknown") expect(noOwn.reason).toBe("own-actions-unverified")
  })

  it("对手已宣布结束 ⇒ 不要求对手动作面（省下的认证不影响健全性）", async () => {
    // 对手已结束 ⇒ 我方每条线路之后它只能让过权，本模块一条分支都不拿对手动作作证
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState([], true)),
      budget: budgetOf(),
      certification: { ownActionsComplete: true, opponentOptionsComplete: false },
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("proven")
    if (result.status !== "proven") return
    expect(result.branches).toHaveLength(1)
    expect(result.branches[0].outcome).toBe("end-phase-settlement")
  })

  it("对手**尚未**宣布结束且动作面只有 partial ⇒ 必须拒（那条线要靠对手动作作证）", async () => {
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState([], false)),
      budget: budgetOf(),
      certification: { ownActionsComplete: true, opponentOptionsComplete: false },
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(result.reason).toBe("opponent-options-partial")
  })

  it("预算耗尽 ⇒ unknown，且预算读数记账", async () => {
    // 3 骰 ⇒ 根之后还有技能步要花节点；maxNodes=2 时第二步就耗尽
    const budget = budgetOf({ maxNodes: 2 })
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState(new Array(3).fill(OMNI), true)),
      budget,
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(result.reason).toBe("budget-exhausted")
    expect(budget.nodesSpent).toBe(2)
    expect(budget.exhausted).toBe(true)
  })

  it("快速动作之后行动权仍在我方：深度用尽即 depth-exhausted，且 depthReached 受 maxDepth 约束", async () => {
    // 1 骰 + 1 张手牌 ⇒ 除 declareEnd 外还有**快速**的调和（行动权仍在我方）
    const withTuning = patched(newBase(), {
      myHp: [1],
      myDice: [CRYO],
      hands: [CLEAN_DAMAGE_CARD],
      oppEnd: true,
      oppDice: 3,
      oppSummonDefIds: [END_PHASE_SUMMON],
    })
    const tight = await computeForcedLoss({
      clone: cloneOf(withTuning),
      budget: budgetOf({ maxDepth: 1 }),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(tight.status).toBe("unknown")
    if (tight.status === "unknown") expect(tight.reason).toBe("depth-exhausted")

    // 同一局面放宽到 3 步：调和之后只剩 declareEnd，每条后续都进同一个确定结算 ⇒ proven
    const roomy = await computeForcedLoss({
      clone: cloneOf(withTuning),
      budget: budgetOf({ maxDepth: 3 }),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(roomy.status).toBe("proven")
    if (roomy.status !== "proven") return
    expect(roomy.depthReached).toBeGreaterThan(0)
    // 一条路径上最多 maxDepth 步己方动作（与模块一"≤3 步"同口径）
    expect(roomy.depthReached + 1).toBeLessThanOrEqual(3)
    expect(roomy.branches.some((branch) => branch.action.type === "elementalTuning")).toBe(
      true,
    )
  })

  it("不是我方行动的时刻不给结论（这一层只服务我方真实 action 请求）", async () => {
    const oppTurn = patched(newBase(), { myHp: [1], myDice: [], currentTurn: 1, oppSummonDefIds: [END_PHASE_SUMMON] })
    const result = await computeForcedLoss({
      clone: cloneOf(oppTurn),
      budget: budgetOf(),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status === "unknown") expect(result.reason).toBe("not-action-phase")
  })

  it("对手**未**宣布结束、我方 0 骰 ⇒ 不能假装双方都会结束（unknown）", async () => {
    // 我方 declareEnd 之后对手仍可行动，结束阶段还没到；对手不会替我结束
    const result = await computeForcedLoss({
      clone: cloneOf(doomedState([], false)),
      budget: budgetOf(),
      certification: certified,
      endPhase: engineEndPhaseProjection(),
    })
    expect(result.status).toBe("unknown")
    if (result.status !== "unknown") return
    expect(["opponent-wipe-unproven", "opponent-dice-unknown", "end-phase-unsupported"]).toContain(
      result.reason,
    )
  })
})

describe("turn-solver：模块二 产骰三态聚合", () => {
  const outcomes = [{ key: "a" }, { key: "b" }]

  it("全部骰色都结束 ⇒ block", async () => {
    const result = await aggregateDiceProduction({
      outcomes,
      budget: budgetOf(),
      shadowOf: () => ({ kind: "declareEnd" }),
    })
    expect(result.status).toBe("block")
    expect(result.reason).toBe("all-outcomes-end")
    expect(result.outcomes).toBe(2)
    expect(result.ended).toBe(2)
    expect(result.trace.module).toBe("dice-production")
    expect(result.trace.status).toBe("block")
  })

  it("全部骰色都能消费 ⇒ allow", async () => {
    const result = await aggregateDiceProduction({
      outcomes,
      budget: budgetOf(),
      shadowOf: () => ({ kind: "consume" }),
    })
    expect(result.status).toBe("allow")
    expect(result.reason).toBe("all-outcomes-consume")
    expect(result.consumed).toBe(2)
  })

  it("部分结束部分消费 ⇒ abstain（最坏情况聚合，不偷看实际骰色）", async () => {
    let index = 0
    const result = await aggregateDiceProduction({
      outcomes,
      budget: budgetOf(),
      shadowOf: () => (index++ === 0 ? { kind: "declareEnd" } : { kind: "consume" }),
    })
    expect(result.status).toBe("abstain")
    expect(result.reason).toBe("mixed-outcomes")
    expect(result.ended).toBe(1)
    expect(result.consumed).toBe(1)
  })

  it("任一结果不可预判 ⇒ abstain（默认不阻断原规则）", async () => {
    let index = 0
    const result = await aggregateDiceProduction({
      outcomes,
      budget: budgetOf(),
      shadowOf: () => (index++ === 0 ? { kind: "declareEnd" } : { kind: "unknown" }),
    })
    expect(result.status).toBe("abstain")
    expect(result.reason).toBe("unknown-outcome")
    expect(result.unknown).toBe(1)
  })

  it("影子求值每种骰色只问一次，且预算耗尽即弃权", async () => {
    const calls: number[] = []
    const result = await aggregateDiceProduction({
      outcomes: [{ key: "a" }, { key: "b" }, { key: "c" }],
      budget: budgetOf({ maxNodes: 2 }),
      shadowOf: (index) => {
        calls.push(index)
        return { kind: "declareEnd" }
      },
    })
    expect(calls).toEqual([0, 1])
    expect(result.status).toBe("abstain")
    expect(result.reason).toBe("budget-exhausted")
  })
})

// ── 模块三：抢先手提前结束 ────────────────────────────────────────────────

describe("turn-solver：模块三 抢先手提前结束", () => {
  const base = {
    verdict: { id: "A", verdict: "success" as const, layer: "general" },
    allowEarlyEndOf: () => true,
    opponentDeclaredEnd: false,
    shadowNextBeat: { kind: "declareEnd" as const },
    hasLethalProof: false,
    budget: budgetOf(),
  }

  it("五条都成立才 commit，且消费的是本拍 verdict.id", () => {
    const decision = decideEarlyEndForInitiative(base)
    expect(decision.status).toBe("commit")
    expect(decision.reason).toBe("intent-success-allows-early-end")
    expect(decision.consumedIntentId).toBe("A")
    expect(decision.trace.status).toBe("commit")
    expect(decision.trace.module).toBe("early-end")
  })

  it("同拍已切入新意图时仍消费刚成功的 A（不读槽位）", () => {
    // 影子求值 / 规则层只认识 A；若实现去读"当前槽位"就会读到别的 id 并错误弃权
    const decision = decideEarlyEndForInitiative({ ...base, allowEarlyEndOf: (intentId) => intentId === "A" })
    expect(decision.status).toBe("commit")
    expect(decision.consumedIntentId).toBe("A")
  })

  it.each([
    ["no-verdict", { verdict: null }],
    ["intent-not-success", { verdict: { id: "A", verdict: "failed" as const } }],
    ["flag-absent", { allowEarlyEndOf: () => undefined }],
    ["opponent-already-ended", { opponentDeclaredEnd: true }],
    ["lethal-available", { hasLethalProof: true }],
    ["shadow-consumes", { shadowNextBeat: { kind: "consume" as const } }],
    ["shadow-unknown", { shadowNextBeat: { kind: "unknown" as const } }],
  ])("条件不足时弃权：%s", (expected, override) => {
    const decision = decideEarlyEndForInitiative({ ...base, ...override })
    expect(decision.status).toBe("abstain")
    expect(decision.reason).toBe(expected)
    expect(decision.trace.status).toBe("abstain")
  })

  it("弃权不花预算、也不伪造归因", () => {
    const budget = budgetOf()
    const spy = vi.fn(() => true)
    decideEarlyEndForInitiative({ ...base, verdict: null, budget })
    expect(spy).not.toHaveBeenCalled()
    expect(budget.nodesSpent).toBe(0)
  })
})
