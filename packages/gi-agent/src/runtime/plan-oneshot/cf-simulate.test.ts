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
 * cf-simulate 单测（C1）。
 *
 * 两层：
 * 1. **纯函数层**（无引擎、毫秒级）：候选解析 / 可行性 / delta 口径（含 noop-cast 三量复用、
 *    killsActive、summonsCreated、auraApplied 的边界），用最小视角对象构造，不读盘。
 * 2. **引擎层**（真实 `Game` + `SimAdapter.step`）：可行干预真的单步推进、deltas 与前后状态差异
 *    一致、输入 state 不被修改、同干预可复跑；不可行 / 无目标干预**不调用 step**；
 *    `slate="full"` 缺 `allActions` 时显式报错（不静默降级成"无目标"）。
 */

import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import {
  CURRENT_VERSION,
  Game,
  exposeState,
  serializeGameStateLog,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  ActionValidity,
  PbAuraType,
  PbEntityArea,
  type ExposedMutation,
} from "@gi-tcg/typings"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "../adapters/sim-adapter.js"
import {
  getCachedLegalActions,
  getCachedLegalActionsWithMeta,
} from "../adapters/legal-actions-cache.js"
import type { ActionType } from "../search/types.js"
import {
  isZeroEffectCast,
  viewBoardCount,
  viewTotalHp,
} from "./noop-cast.js"
import {
  cfActionMatches,
  cfCandidateFeasibility,
  cfDeltasOf,
  killsActiveOf,
  resolveCfCandidate,
  simulateCounterfactual,
  summonsCreatedOf,
  type CfActionDescription,
  type CfCharacterView,
  type CfEngine,
  type CfPlayerView,
  type CfStateView,
} from "./cf-simulate.js"

// ── 最小视角对象（纯函数层夹具，不依赖引擎）──────────────────────────

function char(
  id: number,
  opts?: { hp?: number; energy?: number; aura?: number; entities?: number },
): CfCharacterView {
  return {
    id,
    health: opts?.hp ?? 10,
    energy: opts?.energy ?? 0,
    aura: opts?.aura ?? 0,
    entity: Array.from({ length: opts?.entities ?? 0 }, () => ({})),
  }
}

function playerView(opts: {
  active: number | null
  characters: CfCharacterView[]
  summons?: number
}): CfPlayerView {
  return {
    activeCharacterId: opts.active,
    character: opts.characters,
    summon: Array.from({ length: opts.summons ?? 0 }, () => ({})),
    support: [],
    combatStatus: [],
  }
}

function view(players: [CfPlayerView, CfPlayerView]): CfStateView {
  return { player: players }
}

function damage(targetId: number, causeDefeated: boolean): ExposedMutation {
  return {
    $case: "damage",
    damageType: 0,
    value: 1,
    targetId,
    targetDefinitionId: 0,
    sourceId: 0,
    sourceDefinitionId: 0,
    isSkillMainDamage: true,
    reactionType: 0,
    causeDefeated,
    oldAura: 0,
    newAura: 0,
    oldHealth: 1,
    newHealth: 0,
    healKind: 0,
  } as unknown as ExposedMutation
}

function createEntity(who: number, where: PbEntityArea): ExposedMutation {
  return { $case: "createEntity", who, where } as unknown as ExposedMutation
}

// ── 纯函数层：delta 口径 ─────────────────────────────────────────────

describe("cfDeltasOf（纯函数）", () => {
  /** 经典场景：本侧用技能打掉对方出战 4 点血并击杀，召唤 +1、充能 +1、附着冰 */
  const before = view([
    playerView({ active: 11, characters: [char(11, { hp: 10, energy: 1 }), char(12, { hp: 8 })] }),
    playerView({ active: 21, characters: [char(21, { hp: 9 }), char(22, { hp: 10 })] }),
  ])
  const after = view([
    playerView({
      active: 11,
      characters: [char(11, { hp: 10, energy: 2, entities: 1 }), char(12, { hp: 8 })],
      summons: 1,
    }),
    playerView({
      active: 22,
      characters: [char(21, { hp: 0 }), char(22, { hp: 10, aura: PbAuraType.CRYO })],
    }),
  ])
  const mutations: ExposedMutation[] = [
    damage(21, true),
    createEntity(0, PbEntityArea.SUMMON),
    createEntity(1, PbEntityArea.SUMMON),
  ]

  it("三项与 noop-cast 同源，另四项给出引擎事实", () => {
    const deltas = cfDeltasOf(before, after, mutations, 0)
    // oppHpDelta：对手总血量 19 → 10，掉血为负（符号铁律）
    expect(deltas.oppHpDelta).toBe(-9)
    // selfHpDelta：本侧 18 → 18
    expect(deltas.selfHpDelta).toBe(0)
    // boardDelta：本侧 0 → 2（角色附着 1 + 召唤物 1）
    expect(deltas.boardDelta).toBe(2)
    // energyDelta：决策前出战角色 11 的充能 1 → 2
    expect(deltas.energyDelta).toBe(1)
    // killsActive：damage.causeDefeated 命中决策前对方出战 21
    expect(deltas.killsActive).toBe(true)
    // summonsCreated：只数本侧（who=0）的召唤物；对手那条不计
    expect(deltas.summonsCreated).toBe(1)
    // auraApplied：对方 22 号新出现冰附着
    expect(deltas.auraApplied).toBe(PbAuraType.CRYO)
  })

  it("三项与 noop-cast 的 isZeroEffectCast 判据可直接互操作（不造第四代口径）", () => {
    const deltas = cfDeltasOf(before, after, mutations, 0)
    expect(isZeroEffectCast(deltas)).toBe(false)

    const idle = cfDeltasOf(before, before, [], 0)
    expect(idle).toEqual({
      oppHpDelta: 0,
      selfHpDelta: 0,
      energyDelta: 0,
      boardDelta: 0,
      killsActive: false,
      summonsCreated: 0,
      auraApplied: null,
    })
    expect(isZeroEffectCast(idle)).toBe(true)
  })

  it("side=1 时按对方视角取三量（同一份快照换视角，读数随之翻转）", () => {
    const deltas = cfDeltasOf(before, after, mutations, 1)
    // 从 side=1 看：opp = side 0
    expect(deltas.oppHpDelta).toBe(0)
    expect(deltas.selfHpDelta).toBe(-9)
    // 本侧（side 1）场面：0 → 0（对手的附着与召唤物不算本侧）
    expect(deltas.boardDelta).toBe(0)
    // 决策前本侧出战角色 21 在 after 里仍是 0 号充能角色（无充能字段变化）
    expect(deltas.energyDelta).toBe(0)
    // killsActive：决策前对方（side 0）出战 = 11，没被打死
    expect(deltas.killsActive).toBe(false)
    // summonsCreated：who=1 的那条
    expect(deltas.summonsCreated).toBe(1)
    // auraApplied：side=0 的角色没有新增附着
    expect(deltas.auraApplied).toBeNull()
  })

  it("充能不可测（决策前无出战角色）⇒ energyDelta 为 null，不是 0", () => {
    const noActive = view([
      playerView({ active: null, characters: [char(11, { hp: 10, energy: 1 })] }),
      playerView({ active: 21, characters: [char(21, { hp: 9 })] }),
    ])
    const afterNoActive = view([
      playerView({ active: null, characters: [char(11, { hp: 10, energy: 3 })] }),
      playerView({ active: 21, characters: [char(21, { hp: 9 })] }),
    ])
    expect(cfDeltasOf(noActive, afterNoActive, [], 0).energyDelta).toBeNull()
  })

  it("killsActive 只认「决策前对方出战」+ causeDefeated 两条同时成立", () => {
    // 命中后备角色（22）不算击杀出战
    expect(killsActiveOf(before, [damage(22, true)], 0)).toBe(false)
    // 命中出战角色但 causeDefeated=false（未致死）不算
    expect(killsActiveOf(before, [damage(21, false)], 0)).toBe(false)
    // 两条同时成立才算
    expect(killsActiveOf(before, [damage(21, true)], 0)).toBe(true)
    // 决策前没有对方出战角色 ⇒ 不可判，一律 false
    const noOppActive = view([
      playerView({ active: 11, characters: [char(11)] }),
      playerView({ active: null, characters: [char(21)] }),
    ])
    expect(killsActiveOf(noOppActive, [damage(21, true)], 0)).toBe(false)
  })

  it("summonsCreated 只数本侧 SUMMON（支援/装备与对手召唤物都不计）", () => {
    const mixed: ExposedMutation[] = [
      createEntity(0, PbEntityArea.SUMMON),
      createEntity(0, PbEntityArea.SUPPORT),
      createEntity(0, PbEntityArea.CHARACTER),
      createEntity(1, PbEntityArea.SUMMON),
    ]
    expect(summonsCreatedOf(mixed, 0)).toBe(1)
    expect(summonsCreatedOf(mixed, 1)).toBe(1)
    expect(summonsCreatedOf([], 0)).toBe(0)
  })

  it("auraApplied 只报「新增」：同值不变、清零成 None 都记 null", () => {
    const withCryo = view([
      playerView({ active: 11, characters: [char(11)] }),
      playerView({ active: 21, characters: [char(21, { aura: PbAuraType.CRYO })] }),
    ])
    // 同值不变
    expect(cfDeltasOf(withCryo, withCryo, [], 0).auraApplied).toBeNull()
    // 从冰清零成 None（消化掉了）：不是"新增"，记 null
    const cleared = view([
      playerView({ active: 11, characters: [char(11)] }),
      playerView({ active: 21, characters: [char(21, { aura: PbAuraType.NONE })] }),
    ])
    expect(cfDeltasOf(withCryo, cleared, [], 0).auraApplied).toBeNull()
    // 从无到有
    const bare = view([
      playerView({ active: 11, characters: [char(11)] }),
      playerView({ active: 21, characters: [char(21)] }),
    ])
    expect(cfDeltasOf(bare, withCryo, [], 0).auraApplied).toBe(PbAuraType.CRYO)
    // 决策前不存在的角色（新登场）自带附着：不是本步施加的，记 null
    const newcomer = view([
      playerView({ active: 11, characters: [char(11)] }),
      playerView({ active: 23, characters: [char(23, { aura: PbAuraType.PYRO })] }),
    ])
    expect(cfDeltasOf(bare, newcomer, [], 0).auraApplied).toBeNull()
  })
})

// ── 纯函数层：候选解析与可行性 ───────────────────────────────────────

function fakeAction(
  type: ActionType,
  definitionId: number,
  validity: ActionValidity = ActionValidity.VALID,
): never {
  const base = {
    type,
    who: 0,
    validity,
    cost: new Map(),
    fast: false,
    autoSelectedDice: [],
    targets: [],
  }
  switch (type) {
    case "useSkill":
      return { ...base, skill: { definition: { id: definitionId } } } as never
    case "playCard":
      return { ...base, skill: { caller: { definition: { id: definitionId } } } } as never
    case "switchActive":
      return { ...base, to: { definition: { id: definitionId } }, from: null, fromReaction: false } as never
    case "elementalTuning":
      return { ...base, card: { definition: { id: definitionId } }, result: 1 } as never
    case "declareEnd":
      return { ...base } as never
  }
}

const SKILL_A = fakeAction("useSkill", 101)
const SKILL_B = fakeAction("useSkill", 102)
const CARD = fakeAction("playCard", 201)
const SWITCH = fakeAction("switchActive", 301)
const TUNING = fakeAction("elementalTuning", 401)
const END = fakeAction("declareEnd", 0)

describe("resolveCfCandidate（纯函数）", () => {
  const slate = [SKILL_A, SKILL_B, CARD, SWITCH, TUNING, END]

  it("actionIndex：命中返回该下标与动作", () => {
    const r = resolveCfCandidate(slate, { kind: "actionIndex", actionIndex: 2 })
    expect(r.resolved).toBe(true)
    if (r.resolved) {
      expect(r.index).toBe(2)
      expect(r.action).toBe(CARD)
    }
  })

  it("actionIndex：越界 / 负数 / 非整数 ⇒ no-target（无目标，不模拟）", () => {
    for (const actionIndex of [6, 99, -1, 1.5, Number.NaN]) {
      expect(resolveCfCandidate(slate, { kind: "actionIndex", actionIndex }))
        .toEqual({ resolved: false, reason: "no-target" })
    }
  })

  it("actionIndex：空候选集（非 action 阶段 / 无候选）一律 no-target", () => {
    expect(resolveCfCandidate([], { kind: "actionIndex", actionIndex: 0 }))
      .toEqual({ resolved: false, reason: "no-target" })
  })

  it("actionDescription：按类型 + defId 命中（不按位置）", () => {
    const r = resolveCfCandidate(slate, {
      kind: "actionDescription",
      action: { type: "useSkill", definitionId: 102 },
    })
    expect(r.resolved).toBe(true)
    if (r.resolved) {
      expect(r.index).toBe(1)
      expect(r.action).toBe(SKILL_B)
    }
  })

  it("actionDescription：卡不在手 / 技能不属于该角色 ⇒ no-target", () => {
    const missing: CfActionDescription[] = [
      { type: "useSkill", definitionId: 999 },
      { type: "playCard", definitionId: 999 },
      { type: "switchActive", definitionId: 999 },
      { type: "elementalTuning", definitionId: 999 },
    ]
    for (const action of missing) {
      expect(resolveCfCandidate(slate, { kind: "actionDescription", action }))
        .toEqual({ resolved: false, reason: "no-target" })
    }
  })

  it("actionDescription：elementalTuning 接受 tuningCardDefinitionId 写法；declareEnd 按类型命中", () => {
    expect(cfActionMatches(TUNING, { type: "elementalTuning", definitionId: 0, tuningCardDefinitionId: 401 })).toBe(true)
    expect(cfActionMatches(TUNING, { type: "elementalTuning", definitionId: 401 })).toBe(true)
    expect(cfActionMatches(TUNING, { type: "elementalTuning", definitionId: 402 })).toBe(false)
    const end = resolveCfCandidate(slate, {
      kind: "actionDescription",
      action: { type: "declareEnd", definitionId: 12345 },
    })
    expect(end.resolved).toBe(true)
    if (end.resolved) expect(end.index).toBe(5)
    // 类型不同不当命中（useSkill 的 defId 恰好等于卡 defId 也不算）
    expect(cfActionMatches(CARD, { type: "useSkill", definitionId: 201 })).toBe(false)
  })

  it("cfCandidateFeasibility：VALID 可行，其余把 validity 原样带出（费用/充能闸）", () => {
    expect(cfCandidateFeasibility(SKILL_A)).toEqual({ feasible: true })

    const noDice = fakeAction("useSkill", 101, ActionValidity.NO_DICE)
    expect(cfCandidateFeasibility(noDice))
      .toEqual({ feasible: false, reason: "invalid", validity: ActionValidity.NO_DICE })

    const noEnergy = fakeAction("useSkill", 101, ActionValidity.NO_ENERGY)
    expect(cfCandidateFeasibility(noEnergy))
      .toEqual({ feasible: false, reason: "invalid", validity: ActionValidity.NO_ENERGY })
  })
})

// ── 引擎层：真实 Game + SimAdapter.step ──────────────────────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (m: string, v: Record<string, unknown>) => ({
        response: { $case: m as never, value: v as never },
      })
      switch (method) {
        case "action":
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
        case "chooseActive": {
          const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return resp("chooseActive", { activeCharacterId: c[0] ?? 0 })
        }
        case "rerollDice":
          return resp("rerollDice", { diceToReroll: [] })
        case "switchHands":
          return resp("switchHands", { removedHandIds: [] })
        case "selectCard": {
          const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
          return resp("selectCard", { selectedDefinitionId: c[0] ?? 0 })
        }
        default:
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
      }
    },
  } as never
}

async function reachFirstActionState(seed: number): Promise<GameState | null> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  }).initialState
  const game = new Game(initial)
  let captured: GameState | null = null
  game.players[0].io = stubIo()
  game.players[1].io = stubIo()
  game.onPause = async (state: GameState) => {
    if (state.phase === "action" && captured === null) {
      captured = state
      game.terminate()
    }
  }
  try {
    await game.start()
  } catch {
    // termination rejects — expected
  }
  return captured
}

/** 稳定签名（断言失败时可读；原始 GameState 是几十 KB） */
function signature(state: GameState): string {
  const json = JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))
  return createHash("sha1").update(json).digest("hex")
}

/** 一局的对局状态只跑一次（引擎路径是秒级，跨用例复用同一 state 引用） */
let actionStatePromise: Promise<GameState | null> | null = null
function firstActionState(): Promise<GameState | null> {
  actionStatePromise ??= reachFirstActionState(12345)
  return actionStatePromise
}

/** SimAdapter → CfEngine；`withFullSlate` 时额外接上引擎完整动作表 */
function simEngine(sim: SimAdapter, withFullSlate: boolean): CfEngine {
  return {
    legalActions: (state) => sim.legalActions(state),
    ...(withFullSlate
      ? { allActions: async (state: GameState) => (await getCachedLegalActionsWithMeta(state)).full }
      : {}),
    step: (state, actionIndex, actions) => sim.step(state, actionIndex, actions),
  }
}

/** 包一层计数器：用来证明"不可行 / 无目标 ⇒ 未调用 step" */
function countingEngine(inner: CfEngine): { engine: CfEngine; steps: () => number } {
  let steps = 0
  const allActions = inner.allActions
  const engine: CfEngine = {
    legalActions: (state) => inner.legalActions(state),
    ...(allActions ? { allActions: (state: GameState) => allActions(state) } : {}),
    step: async (state, actionIndex, actions) => {
      steps++
      return inner.step(state, actionIndex, actions)
    },
  }
  return { engine, steps: () => steps }
}

describe("simulateCounterfactual（引擎层）", () => {
  it("可行干预：单步推进 + deltas 与前后状态差异一致 + 输入 state 不可变", async () => {
    const state = await firstActionState()
    expect(state).not.toBeNull()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const skillIndex = valid.findIndex((a) => a.type === "useSkill")
    expect(skillIndex).toBeGreaterThanOrEqual(0)

    const beforeSig = signature(state!)
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const outcome = await simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionIndex", actionIndex: skillIndex },
      simEngine(sim, false),
    )

    expect(outcome.feasible).toBe(true)
    expect(outcome.reason).toBeUndefined()
    expect(outcome.validity).toBeUndefined()
    expect(outcome.postState).not.toBeNull()
    expect(outcome.deltas).not.toBeNull()
    expect(outcome.mutations.length).toBeGreaterThan(0)

    // 状态差异：deltas 必须等于用 postState 独立重算的前后差异（不是"零差异"占位）
    const beforeView = exposeState(side, state!)
    const afterView = exposeState(side, outcome.postState!)
    const oppSide = side === 0 ? 1 : 0
    expect(outcome.deltas!.oppHpDelta)
      .toBe(viewTotalHp(afterView, oppSide) - viewTotalHp(beforeView, oppSide))
    expect(outcome.deltas!.selfHpDelta)
      .toBe(viewTotalHp(afterView, side) - viewTotalHp(beforeView, side))
    expect(outcome.deltas!.boardDelta)
      .toBe(viewBoardCount(afterView, side) - viewBoardCount(beforeView, side))
    expect(outcome.deltas!.summonsCreated).toBe(summonsCreatedOf(outcome.mutations, side))
    expect(outcome.deltas!.killsActive).toBe(killsActiveOf(beforeView, outcome.mutations, side))

    // 真的推进了状态
    expect(signature(outcome.postState!)).not.toBe(beforeSig)
    // 不可变：输入 state 逐字节不变（引擎 immer 分叉）
    expect(signature(state!)).toBe(beforeSig)
  }, 180000)

  it("确定性：同 (state, actionIndex) 重复推演 ⇒ 同 postState / 同 deltas", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const skillIndex = valid.findIndex((a) => a.type === "useSkill")
    expect(skillIndex).toBeGreaterThanOrEqual(0)

    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const intervention = { kind: "actionIndex" as const, actionIndex: skillIndex }
    const first = await simulateCounterfactual({ entry: { seq: 0 }, state: state!, side }, intervention, simEngine(sim, false))
    const second = await simulateCounterfactual({ entry: { seq: 0 }, state: state!, side }, intervention, simEngine(sim, false))

    expect(signature(first.postState!)).toBe(signature(second.postState!))
    expect(first.deltas).toEqual(second.deltas)
    expect(first.mutations.length).toBe(second.mutations.length)
  }, 180000)

  it("不可行干预：引擎完整动作表里的 NO_DICE / NO_ENERGY 条目 ⇒ invalid，且不调用 step", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const { full } = await getCachedLegalActionsWithMeta(state!)
    const valid = await getCachedLegalActions(state!)
    // 夹具前提：开局有未充能爆发 / 骰子不足的条目（full 比 valid 长）
    expect(full.length).toBeGreaterThan(valid.length)

    const invalidIndex = full.findIndex((a) => a.validity !== ActionValidity.VALID)
    expect(invalidIndex).toBeGreaterThanOrEqual(0)
    const invalidValidity = full[invalidIndex]!.validity

    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const { engine, steps } = countingEngine(simEngine(sim, true))
    const outcome = await simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionIndex", actionIndex: invalidIndex, slate: "full" },
      engine,
    )

    expect(outcome.feasible).toBe(false)
    expect(outcome.reason).toBe("invalid")
    expect(outcome.validity).toBe(invalidValidity)
    expect(outcome.deltas).toBeNull()
    expect(outcome.postState).toBeNull()
    expect(outcome.mutations).toEqual([])
    // 可行性先行：没有跑引擎
    expect(steps()).toBe(0)
  }, 120000)

  it("无目标干预：下标越界 / 候选集里没有该动作 ⇒ no-target，且不调用 step", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const { engine, steps } = countingEngine(simEngine(sim, false))

    const outOfRange = await simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionIndex", actionIndex: 9999 },
      engine,
    )
    expect(outOfRange).toMatchObject({
      feasible: false,
      reason: "no-target",
      mutations: [],
      deltas: null,
      postState: null,
    })

    const missingAction = await simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionDescription", action: { type: "playCard", definitionId: 999999 } },
      engine,
    )
    expect(missingAction).toMatchObject({
      feasible: false,
      reason: "no-target",
      mutations: [],
      deltas: null,
      postState: null,
    })

    expect(steps()).toBe(0)
  }, 120000)

  it('slate="full" 但引擎没给 allActions ⇒ 显式报错（不静默降级成"无目标"）', async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    await expect(simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionIndex", actionIndex: 0, slate: "full" },
      simEngine(sim, false),
    )).rejects.toThrow(/allActions/)
  }, 120000)
})
