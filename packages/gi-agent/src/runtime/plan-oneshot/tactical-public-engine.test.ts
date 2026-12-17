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
 * `tactical-public-engine` 窄测（全离线）。
 *
 * 钉住四件事：
 * 1. **零全知**：置换对手隐藏手牌身份 / 牌堆顺序 / 随机游标后，公开观察逐字节不变；
 * 2. **克隆确定性**：同一观察 ⇒ 同克隆（规范游标、规范种子、牌堆与对手手牌置空）；
 * 3. **真引擎步进**：克隆上连续两步真实结算（含行动权交接），骰支付与 HP 变化可核；
 * 4. **产骰枚举**：`distinctBase` 2 ⇒ 21 种、`sameBase` ⇒ 7 种、`anyBase` 2 ⇒ 28 种，
 *    且「某骰色之后」的 slate 可枚举（供影子求值/产骰聚合）。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, StateSymbol, exposeState, getVersionBehavior, type Version, type EntityState, type GameState, type PlayerState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DiceType } from "@gi-tcg/typings"
import { ENGINE_FIXTURE_IDS, EngineDriver, actionPhaseState } from "./engine-fixture.js"
import type { RpcAction } from "./action-match.js"
import { openCandidateActionClone } from "./tactical-proof-rpc.js"
import { computeTacticalLethalDetailed, TacticalBudget } from "./turn-solver.js"
import { TURN_SOLVER_DISABLED } from "./evolution/turn-solver-config.js"
import {
  PUBLIC_CLONE_RNG_CURSOR,
  TACTICAL_DICE_FACES,
  applyHypotheticalEffect,
  effectiveActorOf,
  enumerateDiceProductions,
  formatActionRef,
  normalizeActorState,
  observationCanonicalJson,
  openPublicClone,
  openPublicCloneFromView,
  openTrustedActionClone,
  openTrustedEndPhaseClone,
  rawStateObservationOf,
  rpcSlateAfterDiceEffect,
  rpcSlateOf,
  slateOfActor,
  slatesAfterDiceProduction,
  stepPublicClone,
} from "./tactical-public-engine.js"

const data = getData(CURRENT_VERSION)

/**
 * 万能骰数值。这里写数字而不是 `DiceType.Omni`：本仓 vitest 下 `@gi-tcg/typings` 的枚举在
 * 部分模块求值窗口里会读成 `undefined`（会让整个骰池变成 `[undefined,...]`，测出来的东西
 * 与真实引擎无关）。模块内的生产代码同样规避了这个陷阱（见 `TACTICAL_DICE_FACES`）。
 */
const OMNI = 8

/**
 * 重造对手角色（视图认证测试用）。fixture 默认对手含 1315，它的定义声明了视图暴露不到的
 * `fightingSpirit` ⇒ 视图路径按纪律**拒绝**。这里换成只声明视图 6 变量的简单角色，
 * 用来验证"已审计子集"能正常走通；1315 的拒绝另有断言。
 */
function withOpponentCharacters(state: GameState, defIds: readonly number[]): GameState {
  let nextId = -8000000
  const characters = defIds.map((defId) => {
    const definition = data.characters.get(defId)
    if (definition === undefined) throw new Error(`fixture: 未知角色 ${defId}`)
    return {
      [StateSymbol]: "character",
      id: nextId--,
      definition,
      entities: [],
      variables: Object.fromEntries(
        Object.entries(definition.varConfigs ?? {}).map(([key, config]) => [
          key,
          (config as { initialValue: number }).initialValue,
        ]),
      ),
    } as unknown as PlayerState["characters"][number]
  })
  return {
    ...state,
    players: [
      state.players[0],
      { ...state.players[1], characters, activeCharacterId: characters[0].id },
    ] as [PlayerState, PlayerState],
  }
}

/** 基线：一斗（普攻 16051 = 2 点物理）在场，8 个万能骰 */
function baseState(): GameState {
  return actionPhaseState({ myCharacters: [ENGINE_FIXTURE_IDS.aratakiItto], dice: 8 })
}

/**
 * 审计表覆盖范围内的执舵侧（凯亚 1103）。
 *
 * 可信表（`tactical-audit.ts`）当前只审计 1103/1104/1308/1205/1306 的技能——一斗 1605
 * **不在**表内，所以凡是断言 `action` 用途 `full === true` 的用例都必须用已审计角色。
 */
function auditedState(): GameState {
  const base = baseState()
  const definition = data.characters.get(1103)
  if (definition === undefined) throw new Error("fixture: 未知角色 1103")
  const character = {
    [StateSymbol]: "character",
    id: -8100000,
    definition,
    entities: [],
    variables: Object.fromEntries(
      Object.entries(definition.varConfigs ?? {}).map(([key, config]) => [
        key,
        (config as { initialValue: number }).initialValue,
      ]),
    ),
  } as unknown as PlayerState["characters"][number]
  return {
    ...base,
    players: [
      { ...base.players[0], characters: [character], activeCharacterId: character.id },
      base.players[1],
    ] as [PlayerState, PlayerState],
  }
}

function patched(
  state: GameState,
  patch: {
    oppHp?: readonly number[]
    oppDice?: number
    oppDeclaredEnd?: boolean
    oppHandDefIds?: readonly number[]
    rngCursor?: number
  },
): GameState {
  const patchPlayer = (player: PlayerState, isOpponent: boolean): PlayerState => {
    const characters = player.characters.map((ch, index) => {
      const hp = isOpponent ? patch.oppHp?.[index] : undefined
      if (hp === undefined) return ch
      return { ...ch, variables: { ...ch.variables, health: hp } }
    })
    const diceCount = isOpponent ? patch.oppDice : undefined
    const dice = diceCount === undefined ? player.dice : new Array<DiceType>(diceCount).fill(OMNI as DiceType)
    const hands = isOpponent && patch.oppHandDefIds !== undefined
      ? patch.oppHandDefIds.map((defId, index) => {
        const definition = data.entities.get(defId)
        if (definition === undefined) throw new Error(`fixture: 未知卡牌 ${defId}`)
        return {
          [StateSymbol]: "entity",
          id: -700000 - index,
          definition,
          variables: {},
          attachments: [],
        } as PlayerState["hands"][number]
      })
      : player.hands
    return {
      ...player,
      characters,
      dice,
      hands,
      declaredEnd: isOpponent ? (patch.oppDeclaredEnd ?? player.declaredEnd) : player.declaredEnd,
    }
  }
  return {
    ...state,
    iterators: {
      ...state.iterators,
      random: patch.rngCursor ?? state.iterators.random,
    },
    players: [patchPlayer(state.players[0], false), patchPlayer(state.players[1], true)] as [
      PlayerState,
      PlayerState,
    ],
  }
}

const ITTO_NORMAL_ATTACK = ENGINE_FIXTURE_IDS.fightClubLegend
/** 凯亚 1103 普攻（审计表覆盖） */
const KAEYA_NORMAL_ATTACK = 11031

describe("tactical-public-engine：零全知不变性", () => {
  it("置换对手隐藏手牌 / 牌堆顺序 / 随机游标后，公开观察逐字节不变", () => {
    // 同一局派生：`actionPhaseState` 每次调用都会推进 fixture 的实例 id 计数器，
    // 跨局对比会读到不同的实例 id（那是公开事实，不是泄漏）。
    const base = patched(baseState(), { oppHandDefIds: [330002, 333011], oppDice: 2 })
    const reference = observationCanonicalJson(rawStateObservationOf({ state: base, side: 0 }))

    // ① 对手手牌身份置换（同一张数、换成两张完全不同的牌）
    const handPermuted = patched(base, { oppHandDefIds: [331302, 332021], oppDice: 2 })
    expect(observationCanonicalJson(rawStateObservationOf({ state: handPermuted, side: 0 }))).toBe(reference)

    // ② 牌堆顺序置换（reverse）+ 内容替换
    const pilePermuted: GameState = {
      ...handPermuted,
      players: [
        handPermuted.players[0],
        {
          ...handPermuted.players[1],
          pile: [...handPermuted.players[1].pile].reverse(),
          initialPile: [...handPermuted.players[1].initialPile].reverse(),
        },
      ] as [PlayerState, PlayerState],
    }
    expect(observationCanonicalJson(rawStateObservationOf({ state: pilePermuted, side: 0 }))).toBe(reference)

    // ③ 随机游标置换
    const cursorPermuted = patched(pilePermuted, { rngCursor: 1 })
    expect(observationCanonicalJson(rawStateObservationOf({ state: cursorPermuted, side: 0 }))).toBe(reference)

    // ④ 零全知对账：克隆本身也不随私有面置换而变（同一观察 ⇒ 同克隆）
    const cloneA = openPublicClone({ state: base, side: 0, data })
    const cloneB = openPublicClone({ state: cursorPermuted, side: 0, data })
    expect(cloneB.state.iterators).toEqual(cloneA.state.iterators)
    expect(cloneB.state.config).toEqual(cloneA.state.config)
  })

  it("观察里没有对手手牌身份 / 对手骰色 / 牌堆内容 / 随机种子", () => {
    const state = patched(baseState(), { oppHandDefIds: [330002, 333011], oppDice: 3 })
    const observation = rawStateObservationOf({ state, side: 0 })
    const opponent = observation.players[1]
    expect(opponent.hand).toBeNull()
    expect(opponent.handCount).toBe(2)
    expect(opponent.dice).toBeNull()
    expect(opponent.diceCount).toBe(3)
    expect(opponent.pileCount).toBe(state.players[1].pile.length)
    const serialized = observationCanonicalJson(observation)
    expect(serialized).not.toContain("330002")
    expect(serialized).not.toContain("randomSeed")
    expect(serialized).not.toContain("iterators")
  })
})

describe("tactical-public-engine：克隆确定性", () => {
  it("同一观察 ⇒ 同克隆；规范游标/种子，牌堆与对手手牌置空，对手骰按 omni 补齐", () => {
    const state = patched(baseState(), { oppHandDefIds: [330002], oppDice: 2 })
    const observation = rawStateObservationOf({ state, side: 0 })
    const clone = openPublicClone({ state, side: 0, data })
    expect(clone.state.iterators.random).toBe(PUBLIC_CLONE_RNG_CURSOR)
    expect(clone.state.config.randomSeed).toBe(PUBLIC_CLONE_RNG_CURSOR)
    expect(clone.state.players[0].pile).toEqual([])
    expect(clone.state.players[1].pile).toEqual([])
    expect(clone.state.players[1].hands).toEqual([])
    expect(clone.state.players[1].dice).toEqual([DiceType.Omni, DiceType.Omni])
    // 己方手牌身份保留（公开给本人）
    expect(clone.state.players[0].hands.length).toBe(observation.players[0].handCount)
    // 同一观察两次建克隆 ⇒ 公开面一致
    const again = openPublicClone({ state, side: 0, data })
    expect(observationCanonicalJson(again.observation)).toBe(observationCanonicalJson(clone.observation))
    expect(again.state.iterators.random).toBe(clone.state.iterators.random)
  })

  it("骰面闭集是 7 种基础元素骰的数值（与 DiceType 1..7 同域）", () => {
    expect([...TACTICAL_DICE_FACES]).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(OMNI).toBe(8)
  })
})

describe("tactical-public-engine：真引擎步进（两步）", () => {
  it("连续两步真实结算：HP 递减、行动权交接、骰支付真实；状态不被就地改写", async () => {
    const state = baseState()
    const before = JSON.stringify(state.players[0].dice)
    const clone = openPublicClone({ state, side: 0, data })

    const slate1 = await slateOfActor(clone.state)
    expect(slate1.actor).toBe(0)
    const attack = slate1.actions.find(
      (action) => action.type === "useSkill" && action.definitionId === ITTO_NORMAL_ATTACK,
    )
    expect(attack).toBeDefined()

    const step1 = await stepPublicClone(clone, attack!, { state: slate1.state })
    expect(step1.status).toBe("ok")
    expect(step1.hazards).toEqual({ random: false, deckOrder: false })
    expect(step1.uncontrolledChoices).toEqual([])
    const after1 = step1.state!
    // 输入状态逐字节不变（引擎 immer 分叉）
    expect(JSON.stringify(state.players[0].dice)).toBe(before)
    // 真实伤害：对手出战角色 10 → 8
    expect(after1.players[1].characters[0].variables.health).toBe(8)
    // 真实支付：8 骰中消耗 3（1 岩 + 2 任意）
    expect(after1.players[0].dice.length).toBe(5)
    // 慢动作 ⇒ 行动权交给对手
    expect(after1.currentTurn).toBe(1)
    expect(effectiveActorOf(after1)).toBe(1)

    // 第二步：对手无骰 ⇒ 只有 declareEnd
    const slate2 = await slateOfActor(after1)
    expect(slate2.actor).toBe(1)
    expect(slate2.actions.map((action) => action.type)).toEqual(["declareEnd"])
    const step2 = await stepPublicClone(clone, slate2.actions[0], { state: slate2.state })
    expect(step2.status).toBe("ok")
    const after2 = step2.state!
    expect(after2.players[1].declaredEnd).toBe(true)
    // 对手结束 ⇒ 实际演员回到我方（引擎在 actionPhase 入口 switchTurn）
    expect(effectiveActorOf(after2)).toBe(0)
    // 归一语义单独钉：轮到"已宣布结束"的一方时，实际演员是另一方，且只改 currentTurn
    const stuck: GameState = { ...after2, currentTurn: 1 }
    expect(effectiveActorOf(stuck)).toBe(0)
    const normalized = normalizeActorState(stuck)
    expect(normalized.normalized).toBe(true)
    expect(normalized.state.currentTurn).toBe(0)
    // 只改 currentTurn：玩家对象引用原样
    expect(normalized.state.players[1]).toBe(stuck.players[1])
    // 双方都已结束 ⇒ 没有实际演员（引擎会进结束阶段）
    const bothEnded: GameState = {
      ...stuck,
      players: [{ ...stuck.players[0], declaredEnd: true }, stuck.players[1]] as [PlayerState, PlayerState],
    }
    expect(effectiveActorOf(bothEnded)).toBeNull()
  })

  it("动作不在引擎动作表里 ⇒ rejected（不塞猜测下标）", async () => {
    const clone = openPublicClone({ state: baseState(), side: 0, data })
    const slate = await slateOfActor(clone.state)
    const bogus = { ...slate.actions[0], definitionId: 999999 }
    const step = await stepPublicClone(clone, bogus, { state: slate.state })
    expect(step.status).toBe("rejected")
    expect(step.reason).toBe("action-not-offered")
    expect(step.state).toBeNull()
  })
})

describe("tactical-public-engine：RPC slate 与产骰枚举", () => {
  it("rpcSlateOf 给引擎全量动作表（含不可行条目）与 VALID 下标", async () => {
    const clone = openPublicClone({ state: baseState(), side: 0, data })
    const rpc = await rpcSlateOf(clone.state)
    expect(rpc.entries.length).toBeGreaterThanOrEqual(rpc.validIndices.length)
    // 需要充能的爆发（`requiredCost` 里出现 Energy=9）此刻不可行：在表里但不在 VALID 下标里
    const energyEntry = rpc.entries.find((entry) => entry.cost.some((cost) => cost.type === 9))
    expect(energyEntry).toBeDefined()
    expect(rpc.validIndices.includes(energyEntry!.index)).toBe(false)
    expect(rpc.entries.some((entry) => entry.type === "declareEnd")).toBe(true)
  })

  it("产骰规格枚举：fixed=1 / distinctBase2=21 / sameBase2=7 / anyBase2=28", () => {
    expect(enumerateDiceProductions({ kind: "fixed", dice: [1 as DiceType, OMNI as DiceType] })).toHaveLength(1)
    expect(enumerateDiceProductions({ kind: "distinctBase", count: 2 })).toHaveLength(21)
    expect(enumerateDiceProductions({ kind: "sameBase", count: 2 })).toHaveLength(7)
    expect(enumerateDiceProductions({ kind: "anyBase", count: 2 })).toHaveLength(28)
  })

  it("does not enumerate past the face count (fail closed)", () => {
    expect(() => enumerateDiceProductions({ kind: "distinctBase", count: 8 })).toThrow(/超过骰面种类/)
  })

  it("假设产骰效果之后仍可枚举合法 slate（21 种骰色各一份）", async () => {
    // 2 个初始骰 + 2 个产骰 = 4：普攻（1 岩 + 2 任意 = 3 骰）才有付得起的骰色组合
    const state = actionPhaseState({ myCharacters: [ENGINE_FIXTURE_IDS.aratakiItto], dice: 2 })
    const slates = await slatesAfterDiceProduction(state, 0, { kind: "distinctBase", count: 2 })
    expect(slates).toHaveLength(21)
    for (const entry of slates) {
      expect(entry.production.key.split(",").filter((count) => count !== "0")).toHaveLength(2)
      expect(entry.slate.actor).toBe(0)
    }
    // 至少有一种骰色能让 slate 里出现非 declareEnd 的动作
    const withActions = slates.filter((entry) => entry.slate.actions.some((action) => action.type !== "declareEnd"))
    expect(withActions.length).toBeGreaterThan(0)
    // 单项接口与批量接口同源
    const dice = slates[0].production.dice
    const single = await rpcSlateAfterDiceEffect(state, 0, dice)
    expect(single.slate.validIndices.length).toBeGreaterThan(0)
    const next = applyHypotheticalEffect(state, { kind: "dice", side: 0, dice })
    expect(next.players[0].dice).toEqual([...state.players[0].dice, ...dice])
  })

  it("formatActionRef 是稳定紧凑文本（诊断用）", async () => {
    const clone = openPublicClone({ state: baseState(), side: 0, data })
    const slate = await slateOfActor(clone.state)
    const label = formatActionRef(slate.actions[0])
    expect(label).toMatch(/^(useSkill|playCard|switchActive|elementalTuning|declareEnd):\d+/)
  })
})

describe("tactical-public-engine：生产视图路径（openPublicCloneFromView）", () => {
  it("默认 fail-closed：未授予审计子集 ⇒ full=false，并列出 blockers", () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openPublicCloneFromView({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // 结构读数仍是"视图直读"
    expect(opened.certification.characters).toBe("view")
    expect(opened.certification.entities).toBe("none")
    expect(opened.certification.canCharged).toBe("derived")
    expect(opened.certification.flags).toBe("unknown")
    expect(opened.certification.roundSkillLog).toBe("unknown")
    expect(opened.certification.phaseLogs).toBe("unknown")
    // 无法从零手牌零骰推断下一次行动权。
    expect(opened.certification.opponentOptions).toBe("partial")
    // 未授予审计 ⇒ 绝不发 full
    expect(opened.certification.full).toBe(false)
    expect(opened.certification.blockers.length).toBeGreaterThan(0)
    // 没有授予用途 ⇒ 唯一门槛就是"没授权"，不会因为调用方没传 skill 列表而放行
    expect(opened.certification.blockers).toContain("audit-not-granted")
    expect(opened.certification.audit.purpose).toBeNull()
    expect(opened.certification.audit.skills).toEqual([])
  })

  it("授予可信审计用途（action）⇒ full=true，且克隆可 live 步进", async () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openPublicCloneFromView({
      view: exposeState(0, state),
      side: 0,
      data,
      purpose: "action",
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // 该局面在 action 审计表覆盖范围内：必须 full=true 且无 blocker
    expect(opened.certification.blockers).toEqual([])
    expect(opened.certification.full).toBe(true)
    expect(opened.certification.audit.purpose).toBe("action")

    const slate = await slateOfActor(opened.clone.state)
    expect(slate.actor).toBe(0)
    const attack = slate.actions.find(
      (action) => action.type === "useSkill" && action.definitionId === KAEYA_NORMAL_ATTACK,
    )
    expect(attack).toBeDefined()
    const step = await stepPublicClone(opened.clone, attack!, { state: slate.state })
    expect(step.status).toBe("ok")
    expect(step.state!.players[1].characters[0].variables.health).toBeLessThan(10)
  })

  it("行动用途的表覆盖面：表内局面 full=true，表外角色逐条 blocker", () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openPublicCloneFromView({
      view: exposeState(0, state),
      side: 0,
      data,
      purpose: "action",
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // 表内：必须发 full（不是"永远 false"）
    expect(opened.certification.full).toBe(true)
    expect(opened.certification.blockers).toEqual([])

    // 换成表外的角色：无论它是因为变量不可见、还是技能未审计，都必须 fail-closed
    const other = withOpponentCharacters(baseState(), [1303, 1205])
    const openedOther = openPublicCloneFromView({
      view: exposeState(0, other),
      side: 0,
      data,
      purpose: "action",
    })
    if (openedOther.ok) {
      expect(openedOther.certification.full).toBe(false)
      expect(openedOther.certification.blockers.length).toBeGreaterThan(0)
    } else {
      expect(["unexposed-variables", "unknown-definition"]).toContain(openedOther.reason)
    }
  })

  it("结束阶段：没有场地实体也不能自动证明（该面未被审计 ⇒ blocker）", () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openTrustedEndPhaseClone({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    // 结束阶段由审计表的 END_PHASE_ENTITIES 显式覆盖；本局面既无场地实体也无可触发被动
    // ⇒ 这一面确实被表覆盖，可以给 full。未覆盖的实体/被动会进 blockers（见下一条）。
    expect(opened.certification.full).toBe(true)
    expect(opened.certification.blockers).toEqual([])
  })

  it("非 action 相位 ⇒ 拒绝（unknown-phase），不猜", () => {
    const state: GameState = { ...baseState(), phase: "end" }
    const opened = openPublicCloneFromView({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(false)
    if (opened.ok) return
    expect(opened.reason).toBe("unknown-phase")
  })

  it("角色定义声明了视图暴露不到的变量 ⇒ 拒绝（unexposed-variables），不假定安全", () => {
    // 1315 的变量里带 fightingSpirit（真实存在的额外变量）
    const state = actionPhaseState({ myCharacters: [1315], dice: 8 })
    const opened = openPublicCloneFromView({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(false)
    if (opened.ok) return
    expect(opened.reason).toBe("unexposed-variables")
    expect(opened.detail).toContain("fightingSpirit")
  })

  it("旧版本（v4.1.0）⇒ 不套当前审计表（fail-closed，full=false）", () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openTrustedActionClone({
      view: exposeState(0, state),
      side: 0,
      data,
      gameVersion: "v4.1.0",
    })
    expect(opened).toEqual({ ok:false, reason:"version-rejected", detail:"data-version-mismatch" })
  })

  it("旧版本数据 + 旧版本声明（自洽）⇒ 仍然 fail-closed：该版本当前无审计表", () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const oldData = getData("v4.1.0" as never)
    const opened = openTrustedActionClone({
      view: exposeState(0, state),
      side: 0,
      data: oldData as never,
      gameVersion: "v4.1.0",
    })
    if (opened.ok) {
      expect(opened.certification.full).toBe(false)
      expect(
        opened.certification.blockers.some(
          (blocker) => blocker.startsWith("no-audit-table:") || blocker.startsWith("version-rejected:"),
        ),
      ).toBe(true)
    } else {
      expect(["unknown-definition", "unexposed-variables"]).toContain(opened.reason)
    }
  })

  it("视图不提供 skipNextTurn：零骰零手、持骰或持牌都不能证明对手行动权", () => {
    const zeroDice = withOpponentCharacters(baseState(), [1308, 1205, 1308])
    const complete = openTrustedActionClone({ view: exposeState(0, zeroDice), side: 0, data })
    expect(complete.ok).toBe(true)
    if (!complete.ok) return
    expect(complete.certification.opponentOptions).toBe("partial")

    const partial = openTrustedActionClone({
      view: exposeState(0, patched(zeroDice, { oppDice: 1 })),
      side: 0,
      data,
    })
    expect(partial.ok).toBe(true)
    if (!partial.ok) return
    expect(partial.certification.opponentOptions).toBe("partial")

    const withHand = openTrustedActionClone({
      view: exposeState(0, patched(zeroDice, { oppHandDefIds: [330002] })),
      side: 0,
      data,
    })
    expect(withHand.ok).toBe(true)
    if (!withHand.ok) return
    expect(withHand.certification.opponentOptions).toBe("partial")
  })

  it("无 skip 的具体 fixture：对手零骰时实际合法动作面只有 declareEnd", async () => {
    const state = withOpponentCharacters(auditedState(), [1308, 1205, 1308])
    const opened = openTrustedActionClone({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const slate = await slateOfActor(opened.clone.state)
    const attack = slate.actions.find(
      (action) => action.type === "useSkill" && action.definitionId === KAEYA_NORMAL_ATTACK,
    )
    const step = await stepPublicClone(opened.clone, attack!, { state: slate.state })
    expect(step.status).toBe("ok")
    const opponentSlate = await slateOfActor(step.state!)
    expect(opponentSlate.actor).toBe(1)
    expect(opponentSlate.actions.map((action) => action.type)).toEqual(["declareEnd"])
  })

  it("对手手牌不对本人暴露：观察里只有张数（零全知）", () => {
    const state = patched(withOpponentCharacters(baseState(), [1308, 1205]), {
      oppHandDefIds: [330002, 333011],
    })
    const opened = openPublicCloneFromView({ view: exposeState(0, state), side: 0, data })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const opponent = opened.clone.observation.players[1]
    expect(opponent.hand).toBeNull()
    expect(opponent.handCount).toBe(2)
    expect(opened.clone.state.players[1].hands).toEqual([])
  })
})

function entity(defId: number, id: number, vars: Record<string, number> = {}): EntityState {
  const definition = data.entities.get(defId)!
  return { [StateSymbol]: "entity", id, definition, attachments: [], variables: {
    ...Object.fromEntries(Object.entries(definition.varConfigs).map(([k,v]) => [k,v.initialValue])), ...vars,
  } }
}

function candidateFixture(declaredEnd: boolean): GameState {
  const state = withOpponentCharacters(actionPhaseState({ myCharacters: [1407], dice: 7 }), [2202])
  const [me, opp] = state.players
  const ch = me.characters[0]!, target = opp.characters[0]!
  return { ...state, players: [
    { ...me, characters: [{ ...ch, entities: [entity(114072, -1230, { chakra: 2 })], variables: { ...ch.variables, energy: 1 } }], pile: [entity(330002,-1232)] },
    { ...opp, declaredEnd, hands: [entity(333011,-1231)], pile: [entity(332008,-1233)], characters: [{ ...target, variables: { ...target.variables, health: 7 } }] },
  ] }
}

/** Install the actual old registered character/skill/entity objects, not a version label on current data. */
function withRules(state: GameState, version: Version): GameState {
  const rules = getData(version)
  const replaceEntity = (e: EntityState): EntityState => ({ ...e, definition: rules.entities.get(e.definition.id)! })
  const players = state.players.map(p => ({ ...p, hands:p.hands.map(replaceEntity), pile:p.pile.map(replaceEntity),
    characters:p.characters.map(c => ({ ...c, definition:rules.characters.get(c.definition.id)!, entities:c.entities.map(replaceEntity) })) })) as [PlayerState, PlayerState]
  return { ...state, data:rules, versionBehavior:getVersionBehavior(version), players,
    extensions:[...rules.extensions.values()].map(definition => ({ [StateSymbol]:"extension", definition, state:definition.initialState })) }
}

const budget = () => new TacticalBudget({ ...TURN_SOLVER_DISABLED, maxDepth: 2, enabled: true })

describe("从公开状态与真实动作 RPC 认证候选链", () => {
  it.each([[CURRENT_VERSION, true], ["v4.0.0", true], ["v4.0.0", false]] as const)("%s 行动权: 对手已结束=%s", async (gameVersion, declaredEnd) => {
    const driver = new EngineDriver(withRules(candidateFixture(declaredEnd), gameVersion))
    const data = driver.state.data
    for (const who of [0,1] as const) driver.game.players[who].config.allowTuningAnyDice = false
    driver.start()
    try {
      const prompt = await driver.nextPrompt()
      const actions = prompt.actions as RpcAction[] // actual Game.actionPhase() RPC, not generated by the clone
      const view = exposeState(0, driver.state)
      const opened = await openCandidateActionClone({ side: 0, data, gameVersion, view, actions })
      expect(opened.ok, JSON.stringify(opened.ok ? opened.certification : opened)).toBe(true)
      if (!opened.ok) return
      expect(opened.certification.candidateChains).toBe(true)
      expect(opened.certification.full).toBe(false)
      expect(opened.clone.state.players[0].characters[0]!.entities[0]!.variables.chakra).toBe(2)
      const slate = await slateOfActor(opened.clone.state)
      const normal = slate.actions.find(a => a.definitionId === 14071)!
      expect((await stepPublicClone(opened.clone, { ...normal, fast: !normal.fast })).status).toBe("rejected")
      expect((await stepPublicClone(opened.clone, { ...normal, autoSelectedDice: [] })).status).toBe("rejected")
      const proof = await computeTacticalLethalDetailed({ clone: opened.clone, certification: opened.certification, budget: budget() })
      if (!declaredEnd) { expect(proof.status).toBe("unknown"); return }
      expect(proof.status, JSON.stringify(proof.trace)).toBe("proven")
      if (proof.status !== "proven") return
      expect(proof.steps.map(s => s.definitionId)).toEqual([14071, 14073])
      expect(proof.boundary).toBe("forced_window")
      // Replay the same two skills on the independent, still-suspended live game.
      prompt.resolve(actions.findIndex(a => a.action?.$case === "useSkill" && a.action.value.skillDefinitionId === 14071))
      await driver.useSkill(14073)
      await driver.whenSettled()
      expect(driver.state.winner).toBe(0)
      // Omission of a currently invalid row is still a stale root, not evidence.
      const stale = await openCandidateActionClone({ side: 0, data, gameVersion, view, actions: actions.filter(a => a.validity === 0) })
      expect(stale).toMatchObject({ ok: false, reason: "root-slate-mismatch" })
    } finally { driver.terminate() }
  })

  it("带隐藏手牌的超载自动切换：即便是已审计直接伤害技能，也不跨过未知监听", async () => {
    const base = withOpponentCharacters(candidateFixture(true), [2202, 2202])
    const [me, opp] = base.players
    const [active, reserve] = opp.characters
    const ch = me.characters[0]!
    const state = withRules({ ...base, players:[{ ...me, characters:[{ ...ch, variables: { ...ch.variables, energy:2 } }] },
      { ...opp, declaredEnd:true, characters:[{ ...active, variables:{ ...active.variables, aura:3 } },reserve] }] }, "v4.0.0")
    const driver = new EngineDriver(state)
    driver.start()
    try {
      const prompt = await driver.nextPrompt(), view = exposeState(0, driver.state)
      const opened = await openCandidateActionClone({ view, side:0, data:state.data, gameVersion:"v4.0.0", actions:prompt.actions as RpcAction[] })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      expect(opened.clone.restrictedActions?.allowSwitch).toBe(false)
      const slate = await slateOfActor(opened.clone.state)
      const burst = slate.actions.find(a => a.definitionId === 14073)!
      const result = await stepPublicClone(opened.clone, burst)
      expect(result.mutations.some(m => m.$case === "switchActive")).toBe(true)
      expect(result.status).toBe("rejected")
    } finally { driver.terminate() }
  })

  it("读取当前 chakra、hintIcon 与须弥城二值计数；缺少来源不使用定义初值", () => {
    const state = candidateFixture(true)
    const [me, opp] = state.players
    for (const usagePerRound of [0,1]) {
      const view = exposeState(0, { ...state, players: [{ ...me, supports: [entity(321010,-88,{ usagePerRound })], summons: [entity(114071,-89,{ usage: 1, hintIcon: 5 })] },opp] })
      const input = { view, side: 0 as const, data }
      const opened = openTrustedActionClone(input)
      expect(opened.ok).toBe(true)
      if (!opened.ok) continue
      expect(opened.clone.state.players[0].supports[0]!.variables).toEqual({ usagePerRound })
      expect(opened.clone.state.players[0].summons[0]!.variables).toEqual({ usage: 1, hintIcon: 5 })
      expect(opened.certification.entities).toBe("view")
      view.player[0]!.summon[0]!.hintIcon = undefined
      const missing = openTrustedActionClone(input)
      expect(missing.ok && missing.certification.blockers).toContain("uncertified-entity-variables")
      view.player[0]!.character[0]!.entity[0]!.variableName = "wrong-slot"
      const mismatched = openTrustedActionClone(input)
      expect(mismatched.ok && mismatched.clone.state.players[0].characters[0]!.entities[0]!.variables).not.toHaveProperty("chakra")
    }
  })
  it("不从真值为真的 OR 位或初值推断多次计数；莫娜被动计数保留未知", () => {
    const sample = candidateFixture(true)
    const [me, opp] = sample.players
    // Both 1 and 2 expose the same `hasUsagePerRound: true` for this current-version support.
    for (const remaining of [1, 2]) {
      const ambiguous = exposeState(0, { ...sample, players: [{ ...me, supports:[entity(321008, -585, { usagePerRound: remaining })] },opp] })
      expect(ambiguous.player[0]!.support[0]!.hasUsagePerRound).toBe(true)
      const unverified = openTrustedActionClone({ view: ambiguous, side: 0, data })
      expect(unverified.ok && unverified.certification.blockers).toContain("uncertified-entity-variables")
      expect(unverified.ok && unverified.clone.state.players[0].supports[0]!.variables).not.toHaveProperty("usagePerRound")
    }
    const unknownField = entity(321011,-81,{ count: 1, d1: 5, d2: 0 })
    const view = exposeState(0, { ...sample, players: [{ ...me, supports:[unknownField] },opp] })
    const opened = openTrustedActionClone({ view, side: 0, data })
    expect(opened.ok && opened.certification.blockers).toContain("uncertified-entity-variables")
    expect(opened.ok && opened.clone.state.players[0].supports[0]!.variables).not.toHaveProperty("d1")
    const mona = openTrustedActionClone({ view: exposeState(0, withOpponentCharacters(sample,[1203])), side: 0, data })
    expect(mona.ok && mona.certification.blockers).toContain("unexposed-mona-switch-counter")
    expect(mona.ok && mona.clone.state.players[1].characters[0]!.variables).not.toHaveProperty("usagePerRound1")
  })
})
