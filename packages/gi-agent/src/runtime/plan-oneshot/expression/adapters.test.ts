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
 * 读取适配层：`resolvePlanField` / `openingEndpointValueOf` 的只读注入、视角守卫、
 * 缺上下文时的"不可读"回落（不伪造默认值）。
 */

import { describe, expect, it } from "vitest"
import type { PlanFieldContext, PbViewState } from "../fields.js"
import type { OpeningMechanicFacts, OpeningOutcomeRow } from "../opening-outcome.js"
import {
  PlanExprContextError,
  createIntentReader,
  createOpeningMechanicReader,
  createOmniscientFieldView,
  createPlanExprContext,
  createPlanFieldReader,
  createPlayerFieldView,
} from "./adapters.js"
import { evaluatePlanExpr, evaluatePlanExprDetailed, playerPerspectiveResultOf } from "./evaluate.js"
import { createIntentExprSnapshot } from "./v2-context.js"
import type { PlanIntentV2 } from "../game-plan-v2.js"

function fieldContextOf(): PlanFieldContext {
  const state = {
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: -500000,
        character: [
          { id: -500000, definitionId: 1209, health: 9, energy: 2, maxEnergy: 3, aura: 0, defeated: false, entity: [] },
        ],
        dice: [2, 2, 8],
        handCard: [{}, {}, {}],
        summon: [],
        support: [],
        declaredEnd: false,
      },
      { character: [], dice: [0], handCard: [{}], summon: [], support: [], declaredEnd: true },
    ],
  } as unknown as PbViewState
  return { state, side: 0, phaseId: "action", actionsTakenThisTurn: 2, gameData: {} as PlanFieldContext["gameData"] }
}

const FACTS: OpeningMechanicFacts = {
  maxRound: 3,
  damageEventsSeen: 1,
  reactionEventsSeen: 1,
  skillUses: [{ characterDefId: 1209, skillId: 12091, count: 2, firstRound: 1, byRound: { 1: 1, 2: 1 } }],
  attachedEntities: [{ characterDefId: 1209, entityDefId: 311303, firstRound: 4 }],
  reactions: [{ reactionType: 106, targetSide: "opponent", count: 1, byRound: { 2: 1 } }],
  damage: [{ defId: 1209, credit: "attribution", total: 5, byRound: { 1: 3, 2: 2 } }],
  combatStatusAtRoundStart: { 1: [111041], 2: [] },
}

function outcomeRowOf(overrides: Partial<OpeningOutcomeRow> = {}): OpeningOutcomeRow {
  const base = {
    side: 0 as const,
    firstActiveDefId: 1209,
    firstActiveEntityId: -500000,
    hurtR1: 2,
    dealtR1: 3,
    actHpEndR1: 8,
    actDefEndR1: 1209,
    diceLeftR1: 1,
    diceUsableR1: 2,
    diceFacesR1: [2, 8],
    leftFieldRound: null,
    defeatedRound: null,
    keptCardsPlayedR1: 1,
    mulliganTossedDefIds: [],
    mulliganTossedCount: 0,
    actionsR1: 3,
    winner: 0 as const,
    rounds: 3,
    basis: "mutations" as const,
    mechanics: {
      dealtThroughR3: 7,
      dealtByRound: [3, 2, 2],
      chongyunEInR2: null,
      frostFieldAtR3Start: 0,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 0,
      freezeR2R3: 1,
      yelanBurstByT2End: 1,
      facts: FACTS,
    },
  }
  return { ...base, ...overrides } as OpeningOutcomeRow
}

describe("adapters: 字段读取", () => {
  it("createPlanFieldReader 直接复用 resolvePlanField", () => {
    const fieldContext = fieldContextOf()
    const readField = createPlanFieldReader(fieldContext)
    expect(readField("round")).toBe(3)
    expect(readField("self.active.hp")).toBe(9)
    expect(readField("phase")).toBe("action")
    expect(readField("opponent.declaredEnd")).toBe(true)
    // 未注册 / 读不到的字段 ⇒ undefined（不补 0/false）
    expect(readField("self.firstMoverThisRound")).toBeUndefined()
  })

  it("缺字段上下文 ⇒ 字段节点不可读", () => {
    const ctx = createPlanExprContext({ perspective: "player" })
    expect(evaluatePlanExpr({ kind: "field", field: "round" }, ctx)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "field-unavailable",
      path: "",
    })
  })
})

describe("adapters: 机制端点读取", () => {
  it("createOpeningMechanicReader 直接复用 openingEndpointValueOf", () => {
    const readMechanic = createOpeningMechanicReader(outcomeRowOf())
    expect(readMechanic("dealtR1")).toBe(3)
    expect(readMechanic("winner")).toBe(1)
    expect(readMechanic("freezeR2R3")).toBe(1)
    // 通用端点走 mechanics.facts
    expect(readMechanic("skillUses:1209:12091:1-2")).toBe(2)
    expect(readMechanic("damage:1209:1-2")).toBe(5)
    expect(readMechanic("reaction:106:opp:1-2")).toBe(1)
    expect(readMechanic("combatStatus:111041:1")).toBe(1)
    expect(readMechanic("equipmentBefore:1209:311303:3")).toBe(0)
    // 窗口超出到达回合 ⇒ null（insufficient，不是 0）
    expect(readMechanic("damage:1209:1-4")).toBeNull()
  })

  it("缺 mechanicsRow ⇒ 机制节点机制不可读（不补 0）", () => {
    const ctx = createPlanExprContext({ fieldView: createPlayerFieldView(fieldContextOf()) })
    expect(evaluatePlanExpr({ kind: "mechanic", endpoint: "dealtR1" }, ctx)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "mechanic-unavailable",
      path: "",
    })
  })

  it("表达式只能拿到数值：端点读取器不返回 row 的其余字段", () => {
    const row = outcomeRowOf()
    const readMechanic = createOpeningMechanicReader(row)
    const probe = readMechanic("dealtR1") as unknown
    expect(typeof probe).toBe("number")
    expect(probe).not.toBe(row)
    expect(Object.keys(row as object)).toContain("mulliganTossedDefIds") // row 本身仍有隐私字段
  })
})

describe("adapters: 上下文组装与视角守卫", () => {
  it("perspective 必填且必须是 player / omniscient", () => {
    expect(createPlanExprContext({ perspective: "player" }).perspective).toBe("player")
    expect(createPlanExprContext({ perspective: "omniscient" }).perspective).toBe("omniscient")
    expect(() => createPlanExprContext({ perspective: "god" as never })).toThrow(PlanExprContextError)
    expect(() => createPlanExprContext({} as never)).toThrow(PlanExprContextError)
  })

  it("PlanExprContextError 是 GiTcgError（AGPL 包的统一错误风格）", () => {
    const error = new PlanExprContextError("boom")
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain("boom")
    expect(createIntentReader(undefined)()).toBeUndefined()
  })

  it("上下文原样暴露 fieldContext / intentLayer（legacy-when 与双层隔离的入参）", () => {
    const fieldContext = fieldContextOf()
    const intent: PlanIntentV2 = { id: "burst", entry_priority: 1, rules: [] }
    const snapshot = createIntentExprSnapshot({
      layer: "single:main",
      slot: { currentIntentId: "burst", actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false },
      intents: [intent],
    })
    const ctx = createPlanExprContext({
      fieldView: createPlayerFieldView(fieldContext),
      intent: snapshot,
      intentLayer: "single:main",
    })
    expect(ctx.fieldContext).toBe(fieldContext)
    expect(ctx.intentLayer).toBe("single:main")
    expect(ctx.readIntent?.()).toBe(snapshot)
    const minimal = createPlanExprContext({ perspective: "player" })
    expect(minimal.fieldContext).toBeUndefined()
    expect(minimal.intentLayer).toBeUndefined()
    expect(minimal.readIntent?.()).toBeUndefined()
  })

  it("适配器不改动传入的字段上下文 / 快照", () => {
    const fieldContext = fieldContextOf()
    const before = structuredClone(fieldContext.state)
    const ctx = createPlanExprContext({
      fieldView: createPlayerFieldView(fieldContext),
      mechanicsRow: outcomeRowOf(),
    })
    expect(evaluatePlanExpr({ kind: "field", field: "round" }, ctx)).toMatchObject({ status: "ok", value: 3 })
    expect(evaluatePlanExpr({ kind: "mechanic", endpoint: "dealtR1" }, ctx)).toMatchObject({ status: "ok", value: 3 })
    expect(fieldContext.state).toEqual(before)
  })
})

// ── 本轮新增：字段视图（视角与上下文绑定）──────────────────────────────

describe("adapters: 字段视图与视角绑定", () => {
  it("createPlayerFieldView / createOmniscientFieldView 固定视角并冻结视图", () => {
    const player = createPlayerFieldView(fieldContextOf())
    expect(player.perspective).toBe("player")
    expect(Object.isFrozen(player)).toBe(true)
    const omniscient = createOmniscientFieldView(fieldContextOf())
    expect(omniscient.perspective).toBe("omniscient")
    expect(Object.isFrozen(omniscient)).toBe(true)
  })

  it("有 fieldView 时视角从视图派生；显式 perspective 不一致 ⇒ 抛 PlanExprContextError", () => {
    const view = createPlayerFieldView(fieldContextOf())
    expect(createPlanExprContext({ fieldView: view }).perspective).toBe("player")
    // 一致时允许（冗余声明不报错）
    expect(createPlanExprContext({ fieldView: view, perspective: "player" }).perspective).toBe("player")
    // 不一致必须拒绝：不允许"声明一个视角、读另一份数据"
    expect(() => createPlanExprContext({ fieldView: view, perspective: "omniscient" })).toThrow(PlanExprContextError)
    const omni = createOmniscientFieldView(fieldContextOf())
    expect(() => createPlanExprContext({ fieldView: omni, perspective: "player" })).toThrow(PlanExprContextError)
  })

  it("无 fieldView 时仍可显式给 perspective（纯 literal 指标）", () => {
    expect(createPlanExprContext({ perspective: "player" }).perspective).toBe("player")
    expect(createPlanExprContext({ perspective: "omniscient" }).perspective).toBe("omniscient")
    expect(createPlanExprContext({ perspective: "player" }).fieldContext).toBeUndefined()
  })

  it("玩家视角拒绝原始 GameState 形态（players[]）", () => {
    const rawState = {
      players: [
        { dice: [6], hands: [], pile: [], characters: [], activeCharacterId: -1 },
        { dice: [7], hands: [], pile: [], characters: [], activeCharacterId: -1 },
      ],
      roundNumber: 1,
      currentTurn: 0,
    } as unknown as PbViewState
    const context = { state: rawState, side: 0, phaseId: null, actionsTakenThisTurn: 0, gameData: {} } as PlanFieldContext
    expect(() => createPlayerFieldView(context)).toThrow(/raw GameState/)
    expect(() => createPlanExprContext({ fieldView: { perspective: "player", context } })).toThrow(PlanExprContextError)
  })

  it("全知视角同样拒绝原始 GameState 形态（players[]）", () => {
    const rawState = {
      players: [
        { dice: [6], hands: [], pile: [], characters: [], activeCharacterId: -1 },
        { dice: [7], hands: [], pile: [], characters: [], activeCharacterId: -1 },
      ],
      roundNumber: 1,
      currentTurn: 0,
    } as unknown as PbViewState
    const context = { state: rawState, side: 0, phaseId: null, actionsTakenThisTurn: 0, gameData: {} } as PlanFieldContext
    expect(() => createOmniscientFieldView(context)).toThrow(/raw GameState/)
  })

  it("玩家视角拒绝未脱敏形态：对手骰面 / 对手手牌 / 牌堆", () => {
    const base = fieldContextOf()
    const withState = (mutate: (state: { player: Record<string, unknown>[] }) => void): PlanFieldContext => {
      const state = JSON.parse(JSON.stringify(base.state)) as { player: Record<string, unknown>[] }
      mutate(state)
      return { ...base, state: state as unknown as PbViewState }
    }
    // 对手骰面可见
    expect(() => createPlayerFieldView(withState((state) => { (state.player[1] as { dice: number[] }).dice = [6, 6] }))).toThrow(
      /opponent dice/,
    )
    // 对手手牌可见
    expect(() =>
      createPlayerFieldView(withState((state) => { (state.player[1] as { handCard: unknown[] }).handCard = [{ definitionId: 321006 }] })),
    ).toThrow(/opponent hand/)
    // 牌堆可见
    expect(() => createPlayerFieldView(withState((state) => { (state.player[0] as { pileCard: unknown[] }).pileCard = [{ definitionId: 321006 }] }))).toThrow(
      /pile/,
    )
    // 原始实体（带 definition 对象）
    expect(() =>
      createPlayerFieldView(withState((state) => { (state.player[1] as { handCard: unknown[] }).handCard = [{ definition: { id: 321006 } }] })),
    ).toThrow(/raw entity|definition/)
  })

  it("playerPerspectiveResultOf 同时要求 perspective=player 且 transferable=true", () => {
    const playerResult = evaluatePlanExpr({ kind: "literal", value: 1 }, createPlanExprContext({ fieldView: createPlayerFieldView(fieldContextOf()) }))
    expect(playerPerspectiveResultOf(playerResult)).toEqual(playerResult)
    const omniscientResult = evaluatePlanExpr({ kind: "literal", value: 1 }, createPlanExprContext({ fieldView: createOmniscientFieldView(fieldContextOf()) }))
    expect(omniscientResult.transferable).toBe(false)
    expect(playerPerspectiveResultOf(omniscientResult)).toBeUndefined()
    // 手工构造"视角写 player 但 transferable=false"的伪结果 ⇒ 拒绝
    const forged = { ...playerResult, transferable: false } as typeof playerResult
    expect(playerPerspectiveResultOf(forged)).toBeUndefined()
  })

  it("提供 intent 时 intentLayer 必填（缺省抛错，不默认选层）", () => {
    const snapshot = createIntentExprSnapshot({
      layer: "general",
      slot: { currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false },
      intents: [{ id: "burst", entry_priority: 1, rules: [] }],
    })
    expect(() => createPlanExprContext({ perspective: "player", intent: snapshot })).toThrow(PlanExprContextError)
    expect(() => createPlanExprContext({ perspective: "player", intent: snapshot })).toThrow(/intentLayer/)
    // 给出层后正常
    const ctx = createPlanExprContext({ perspective: "player", intent: snapshot, intentLayer: "general" })
    expect(ctx.intentLayer).toBe("general")
    expect(ctx.readIntent?.()).toBe(snapshot)
  })

  it("玩家视角视图的 omniscient 结果不可用于玩家路径（transferable 透传到 detailed）", () => {
    const detailed = evaluatePlanExprDetailed(
      { kind: "literal", value: 1 },
      createPlanExprContext({ fieldView: createOmniscientFieldView(fieldContextOf()) }),
    )
    expect(detailed.perspective).toBe("omniscient")
    expect(detailed.transferable).toBe(false)
    expect(detailed.result.transferable).toBe(false)
  })
})
