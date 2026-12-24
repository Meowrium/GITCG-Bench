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

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, StateSymbol, exposeState, type EntityState, type GameState, type PlayerState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  BOOLEAN_FIELD_PATTERNS,
  isBooleanPlanField,
  isKnownPlanField,
  resolvePlanField,
  strictFieldType,
  type PlanFieldContext,
  type PbViewState,
} from "./fields.js"
import { evaluateWhenAll, evaluateWhenCondition } from "./fields.js"
import type { SimpleWhenConditionV1, WhenConditionV1 } from "./game-plan-v1.js"
import { actionPhaseState, EngineDriver } from "./engine-fixture.js"

function ctxWithSatiety(entityDefIds: number[]): PlanFieldContext {
  const state = {
    roundNumber: 3,
    currentTurn: 0,
    player: [
      {
        activeCharacterId: -500000,
        character: [
          {
            id: -500000,
            definitionId: 1602,
            health: 5,
            energy: 1,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            entity: entityDefIds.map((definitionId, i) => ({ id: -100 - i, definitionId })),
          },
        ],
        dice: [],
        handCard: [],
        summon: [],
        support: [],
        declaredEnd: false,
      },
      {
        character: [],
        dice: [0, 0, 0, 0],
        handCard: [{}, {}, {}],
        summon: [],
        support: [],
        declaredEnd: true,
      },
    ],
  } as unknown as PbViewState
  return { state, side: 0, phaseId: null, actionsTakenThisTurn: 1, gameData: {} as PlanFieldContext["gameData"] }
}

describe("plan field: satied（饱腹）", () => {
  it("白名单接受 active/characters 的 satied，拒绝未知拼法", () => {
    expect(isKnownPlanField("self.active.satied")).toBe(true)
    expect(isKnownPlanField("self.characters.1602.satied")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1309.satied")).toBe(true)
    expect(isKnownPlanField("self.characters.1602.satiated")).toBe(false)
  })

  it("角色身上有 303300（饱腹）状态时为 true", () => {
    const ctx = ctxWithSatiety([303300])
    expect(resolvePlanField("self.characters.1602.satied", ctx)).toBe(true)
    expect(resolvePlanField("self.active.satied", ctx)).toBe(true)
  })

  it("无状态或仅有其他状态时为 false（本回合还能吃）", () => {
    expect(resolvePlanField("self.characters.1602.satied", ctxWithSatiety([]))).toBe(false)
    expect(resolvePlanField("self.characters.1602.satied", ctxWithSatiety([311305]))).toBe(false)
  })

  it("对手节奏事实：declaredEnd / 骰数 / 手牌数（内容脱敏）", () => {
    expect(isKnownPlanField("opponent.declaredEnd")).toBe(true)
    expect(isKnownPlanField("self.declaredEnd")).toBe(true)
    expect(isKnownPlanField("opponent.dice.total")).toBe(true)
    expect(isKnownPlanField("opponent.hand.count")).toBe(true)
    const ctx = ctxWithSatiety([])
    expect(resolvePlanField("opponent.declaredEnd", ctx)).toBe(true)
    expect(resolvePlanField("self.declaredEnd", ctx)).toBe(false)
    expect(resolvePlanField("opponent.dice.total", ctx)).toBe(4)
    expect(resolvePlanField("opponent.hand.count", ctx)).toBe(3)
  })

  it("dice.<元素>+omni：万能可抵的元素支付能力", () => {
    expect(isKnownPlanField("dice.geo+omni")).toBe(true)
    expect(isKnownPlanField("dice.pyro+omni")).toBe(true)
    expect(isKnownPlanField("dice.geo+dice.omni")).toBe(false)
    // state: 2 geo + 5 omni（r4 反思发现的 geo0/omni5 局面）
    const ctx = ctxWithSatiety([])
    ctx.state.player[0].dice = [6, 6, 8, 8, 8, 8, 8]
    expect(resolvePlanField("dice.geo", ctx)).toBe(2)
    expect(resolvePlanField("dice.omni", ctx)).toBe(5)
    expect(resolvePlanField("dice.geo+omni", ctx)).toBe(7)
  })

  it("opp.threat.* 白名单与降级（无 GameData 时 undefined 恒假）", () => {
    expect(isKnownPlanField("opp.threat.maxDamage")).toBe(true)
    expect(isKnownPlanField("opp.threat.lethal")).toBe(true)
    expect(isKnownPlanField("opp.threat.burstReady")).toBe(true)
    expect(isKnownPlanField("opp.threat.burstP")).toBe(true)
    expect(isKnownPlanField("opp.threat.maxDamageAfterSwitch")).toBe(true)
    expect(isKnownPlanField("opp.threat.foo")).toBe(false)
    expect(isKnownPlanField("opponent.threat.maxDamage")).toBe(false)
    // gameData 为空对象（无 characters）：对手出战角色查不到画像 → undefined
    const ctx = ctxWithSatiety([])
    ctx.state.player[1].activeCharacterId = -1
    ctx.state.player[1].character = [
      { id: -1, definitionId: 1602, health: 10, energy: 2, maxEnergy: 2, aura: 0, defeated: false, entity: [] },
    ] as unknown as PbViewState["player"][number]["character"]
    expect(resolvePlanField("opp.threat.maxDamage", ctx)).toBeUndefined()
    expect(resolvePlanField("opp.threat.burstReady", ctx)).toBeUndefined()
  })

  it("opp.hand.hasCardP.<defId>：明牌先验的超几何估牌", () => {
    // 白名单
    expect(isKnownPlanField("opp.hand.hasCardP.332001")).toBe(true)
    expect(isKnownPlanField("opp.hand.hasCardP.foo")).toBe(false)
    expect(isKnownPlanField("opponent.hand.hasCardP.332001")).toBe(false)
    expect(isKnownPlanField("opp.hand.hasCard.332001")).toBe(false)

    const ctx = ctxWithSatiety([])
    // 对手：手牌 3 + 牌库 27 = 未见 30；该卡携带 2 张 → P = 1 − C(28,3)/C(30,3) ≈ 0.193
    ctx.state.player[1].pileCard = Array(27).fill({}) as never
    ctx.opponentDeckCards = new Map([[332001, 2]])
    expect(resolvePlanField("opp.hand.hasCardP.332001", ctx)).toBeCloseTo(0.193, 3)

    // 牌库字段缺失时按 0 计：U = h = 3，k = 2 → U−k = 1 < h → 鸽笼必含
    const ctxNoPile = ctxWithSatiety([])
    ctxNoPile.opponentDeckCards = new Map([[332001, 2]])
    expect(resolvePlanField("opp.hand.hasCardP.332001", ctxNoPile)).toBe(1)

    // 卡不在对手牌表 → undefined（条件恒假）；未注入牌表 → undefined
    expect(resolvePlanField("opp.hand.hasCardP.300000", ctx)).toBeUndefined()
    expect(resolvePlanField("opp.hand.hasCardP.332001", ctxWithSatiety([]))).toBeUndefined()
  })

  it("opp.estimate.* 白名单与求值（opp-estimate.ts 快照注入口径）", () => {
    // 白名单
    expect(isKnownPlanField("opp.estimate.revealed")).toBe(true)
    expect(isKnownPlanField("opp.estimate.unseen")).toBe(true)
    expect(isKnownPlanField("opp.estimate.remaining.event")).toBe(true)
    expect(isKnownPlanField("opp.estimate.remaining.resonance")).toBe(true)
    expect(isKnownPlanField("opp.estimate.remaining.foo")).toBe(false)
    expect(isKnownPlanField("opp.estimate.response.heal")).toBe(true)
    expect(isKnownPlanField("opp.estimate.response.burst")).toBe(true)
    expect(isKnownPlanField("opp.estimate.response.foo")).toBe(false)
    expect(isKnownPlanField("opp.estimate.holdP.332001")).toBe(true)
    expect(isKnownPlanField("opp.estimate.holdP.foo")).toBe(false)
    expect(isKnownPlanField("opponent.estimate.revealed")).toBe(false)

    const ctx = ctxWithSatiety([])
    // 对手手牌 3（夹具缺省）+ 牌库 27
    ctx.state.player[1].pileCard = Array(27).fill({}) as never
    ctx.opponentEstimate = {
      remaining: { event: 10, equipment: 8, support: 6, food: 4, resonance: 2 },
      response: { heal: 0.31, diceFix: 0.31, swap: 0.31, burst: 0.31 },
      revealed: 2,
      unseen: 30,
      remainingCopies: new Map([[332001, 2]]),
    }
    expect(resolvePlanField("opp.estimate.revealed", ctx)).toBe(2)
    expect(resolvePlanField("opp.estimate.unseen", ctx)).toBe(30)
    expect(resolvePlanField("opp.estimate.remaining.event", ctx)).toBe(10)
    expect(resolvePlanField("opp.estimate.remaining.resonance", ctx)).toBe(2)
    expect(resolvePlanField("opp.estimate.response.heal", ctx)).toBe(0.31)
    // holdP：k=2, U=30, h=3 → 与 opp.hand.hasCardP 同公式（0.193）
    expect(resolvePlanField("opp.estimate.holdP.332001", ctx)).toBeCloseTo(0.193, 3)
    // 卡不在牌表（remainingCopies 无此键）→ undefined
    expect(resolvePlanField("opp.estimate.holdP.300000", ctx)).toBeUndefined()

    // 未注入快照 ⇒ 全组 undefined（条件恒假）
    const bare = ctxWithSatiety([])
    expect(resolvePlanField("opp.estimate.revealed", bare)).toBeUndefined()
    expect(resolvePlanField("opp.estimate.remaining.event", bare)).toBeUndefined()
    expect(resolvePlanField("opp.estimate.response.heal", bare)).toBeUndefined()
    expect(resolvePlanField("opp.estimate.holdP.332001", bare)).toBeUndefined()
  })
})

describe("plan field: characters.<defId>.aura（后台角色附着）", () => {
  it("白名单接受 self/opponent.characters.<defId>.aura，拒绝未知拼法", () => {
    expect(isKnownPlanField("self.characters.1602.aura")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1309.aura")).toBe(true)
    expect(isKnownPlanField("self.characters.1602.aura2")).toBe(false)
    expect(isKnownPlanField("self.characters.1602.aural")).toBe(false)
  })

  it("后台角色 aura 求值：0 → none，3 → pyro（与 active.aura 同口径）", () => {
    const ctx = ctxWithSatiety([])
    expect(resolvePlanField("self.characters.1602.aura", ctx)).toBe("none")
    ;(ctx.state.player[0].character[0] as { aura: number }).aura = 3
    expect(resolvePlanField("self.characters.1602.aura", ctx)).toBe("pyro")
  })
})

// ── 序列设施字段（F1/F2/F3/F4）─────────────────────────────────────────────

/** 一条原子条件（简写） */
const atom = (field: string, op: SimpleWhenConditionV1["op"], value: number | string | boolean): SimpleWhenConditionV1 =>
  ({ field, op, value })

/** 带序列设施状态的合成 ctx（角色实体/召唤物/支援/战斗状态 + flag 与动作史） */
function seqCtx(overrides: Partial<PlanFieldContext> = {}): PlanFieldContext {
  const state = {
    roundNumber: 3,
    currentTurn: 0,
    player: [
      {
        activeCharacterId: -500000,
        character: [
          {
            id: -500000,
            definitionId: 1602,
            health: 5,
            energy: 1,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            // 两条附着实体：状态 303300（饱腹，无 shield）+ 装备 311305（weapon tag + shield 2）
            entity: [
              { id: -100, definitionId: 303300 },
              { id: -101, definitionId: 311305, shield: 2 },
            ],
          },
          {
            id: -500001,
            definitionId: 1605,
            health: 8,
            energy: 0,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            entity: [{ id: -102, definitionId: 311305, shield: 4 }],
          },
        ],
        dice: [],
        handCard: [],
        summon: [{ id: -200, definitionId: 303210 }],
        support: [{ id: -201, definitionId: 321001 }],
        combatStatus: [{ id: -300, definitionId: 111031, shield: 3 }],
        declaredEnd: false,
      },
      {
        activeCharacterId: -600000,
        character: [
          {
            id: -600000,
            definitionId: 1103,
            health: 9,
            energy: 0,
            maxEnergy: 3,
            aura: 1,
            defeated: false,
            entity: [{ id: -400, definitionId: 311305, shield: 5 }],
          },
        ],
        dice: [0, 0],
        handCard: [],
        summon: [{ id: -500, definitionId: 303210 }],
        support: [],
        combatStatus: [],
        declaredEnd: false,
      },
    ],
  } as unknown as PbViewState
  const gameData = {
    entities: new Map([
      [311305, { tags: ["weapon"] }],
      [211031, { tags: ["talent"] }],
    ]),
  } as unknown as PlanFieldContext["gameData"]
  return { state, side: 0, phaseId: null, actionsTakenThisTurn: 1, gameData, ...overrides }
}

describe("plan field: F1 计划侧 flag（plan.flag / plan.turnFlag）", () => {
  it("白名单：接受合法 charset，拒绝非法名与未知拼法（on 态）", () => {
    expect(isKnownPlanField("plan.flag.foo")).toBe(true)
    expect(isKnownPlanField("plan.turnFlag.buff_fed")).toBe(true)
    expect(isKnownPlanField("plan.flag.A_1")).toBe(true)
    expect(isKnownPlanField("plan.flag.1bad")).toBe(false)
    expect(isKnownPlanField(`plan.flag.${"a".repeat(40)}`)).toBe(false)
    expect(isKnownPlanField("plan.flags.foo")).toBe(false)
    expect(isKnownPlanField("flag.foo")).toBe(false)
    // off 态（F5 控制臂）：整批按未知字段
    expect(isKnownPlanField("plan.flag.foo", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("self.lastActionCase", { sequenceFields: false })).toBe(false)
  })

  it("未设置 = false；game/turn 两域独立；ctx 缺省集合同样落 false", () => {
    const ctx = seqCtx({ gameFlags: new Set(["combo_ready"]), turnFlags: new Set(["buff_fed"]) })
    expect(resolvePlanField("plan.flag.combo_ready", ctx)).toBe(true)
    expect(resolvePlanField("plan.flag.never_set", ctx)).toBe(false)
    expect(resolvePlanField("plan.turnFlag.buff_fed", ctx)).toBe(true)
    // 分域：game flag 不会让同名 turnFlag 为真，反之亦然
    expect(resolvePlanField("plan.turnFlag.combo_ready", ctx)).toBe(false)
    expect(resolvePlanField("plan.flag.buff_fed", ctx)).toBe(false)
    // 静态回放等场景不注入集合 → 恒 false（下界口径）
    const bare = seqCtx()
    expect(resolvePlanField("plan.flag.combo_ready", bare)).toBe(false)
    expect(resolvePlanField("plan.turnFlag.buff_fed", bare)).toBe(false)
  })
})

describe("plan field: F2 回合内动作史", () => {
  it("lastActionCase：缺省 'none'（回合首动），设置后为动作种类", () => {
    expect(isKnownPlanField("self.lastActionCase")).toBe(true)
    expect(isKnownPlanField("self.lastActionCase2")).toBe(false)
    expect(resolvePlanField("self.lastActionCase", seqCtx())).toBe("none")
    expect(resolvePlanField("self.lastActionCase", seqCtx({ lastActionCase: "useSkill" }))).toBe("useSkill")
  })

  it("skillUsedThisTurn.<type>：三类型白名单 + 集合求值", () => {
    expect(isKnownPlanField("self.skillUsedThisTurn.normal_attack")).toBe(true)
    expect(isKnownPlanField("self.skillUsedThisTurn.elemental_skill")).toBe(true)
    expect(isKnownPlanField("self.skillUsedThisTurn.burst")).toBe(true)
    expect(isKnownPlanField("self.skillUsedThisTurn.technique")).toBe(false)
    expect(isKnownPlanField("self.skillUsedThisTurn.normal")).toBe(false)
    const ctx = seqCtx({ skillUsedThisTurn: new Set(["normal_attack"]) })
    expect(resolvePlanField("self.skillUsedThisTurn.normal_attack", ctx)).toBe(true)
    expect(resolvePlanField("self.skillUsedThisTurn.burst", ctx)).toBe(false)
    expect(resolvePlanField("self.skillUsedThisTurn.normal_attack", seqCtx())).toBe(false)
  })

  it("cardPlayedThisTurn.<defId>：本回合是否打过该卡", () => {
    expect(isKnownPlanField("self.cardPlayedThisTurn.332001")).toBe(true)
    expect(isKnownPlanField("self.cardPlayedThisTurn.foo")).toBe(false)
    const ctx = seqCtx({ cardPlayedThisTurn: new Set([332001]) })
    expect(resolvePlanField("self.cardPlayedThisTurn.332001", ctx)).toBe(true)
    expect(resolvePlanField("self.cardPlayedThisTurn.332002", ctx)).toBe(false)
    expect(resolvePlanField("self.cardPlayedThisTurn.332001", seqCtx())).toBe(false)
  })
})

describe("plan field: hand.countCard.<defId>（同名手牌精确计数）", () => {
  it("与 hand.hasCard 同构且属基础字段；静态类型为 number", () => {
    expect(isKnownPlanField("hand.countCard.332001")).toBe(true)
    expect(isKnownPlanField("hand.countCard.332001", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.hand.countCard.332001")).toBe(false)
    expect(isKnownPlanField("opponent.hand.countCard.332001")).toBe(false)
    expect(isKnownPlanField("hand.countCard.foo")).toBe(false)
    expect(strictFieldType("hand.countCard.332001")).toBe("number")
    expect(isBooleanPlanField("hand.countCard.332001")).toBe(false)
  })

  it("0 / 1 / 2 张同名手牌精确返回，只读己方当前手牌", () => {
    const ctx = seqCtx()
    expect(resolvePlanField("hand.countCard.332001", ctx)).toBe(0)
    ctx.state.player[0].handCard = [
      { id: -700, definitionId: 332001 },
    ] as PbViewState["player"][number]["handCard"]
    expect(resolvePlanField("hand.countCard.332001", ctx)).toBe(1)
    ctx.state.player[0].handCard = [
      { id: -700, definitionId: 332001 },
      { id: -701, definitionId: 312004 },
      { id: -702, definitionId: 332001 },
    ] as PbViewState["player"][number]["handCard"]
    ctx.state.player[1].handCard = [
      { id: -800, definitionId: 332001 },
    ] as PbViewState["player"][number]["handCard"]
    expect(resolvePlanField("hand.countCard.332001", ctx)).toBe(2)
    expect(resolvePlanField("hand.countCard.312004", ctx)).toBe(1)
    expect(evaluateWhenAll([atom("hand.countCard.332001", ">=", 2)], ctx)).toBe(true)
  })
})

describe("plan field: F3 实体可观察性", () => {
  it("hasStatus：出战/后台、己方/对手两侧", () => {
    expect(isKnownPlanField("self.active.hasStatus.303300")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1103.hasStatus.303300")).toBe(true)
    expect(isKnownPlanField("self.active.hasStatus.foo")).toBe(false)
    const ctx = seqCtx()
    expect(resolvePlanField("self.active.hasStatus.303300", ctx)).toBe(true)
    expect(resolvePlanField("self.active.hasStatus.999999", ctx)).toBe(false)
    expect(resolvePlanField("self.characters.1605.hasStatus.303300", ctx)).toBe(false)
    expect(resolvePlanField("opponent.characters.1103.hasStatus.303300", ctx)).toBe(false)
    // 引用不存在的角色 → false（不是 undefined；存在性闸在 validate 侧）
    expect(resolvePlanField("self.characters.9999.hasStatus.303300", ctx)).toBe(false)
  })

  it("summons.has / supports.has：身份（而非数量）", () => {
    expect(isKnownPlanField("self.summons.has.303210")).toBe(true)
    expect(isKnownPlanField("opponent.supports.has.321001")).toBe(true)
    expect(isKnownPlanField("self.summons.has.foo")).toBe(false)
    const ctx = seqCtx()
    expect(resolvePlanField("self.summons.has.303210", ctx)).toBe(true)
    expect(resolvePlanField("self.summons.has.303211", ctx)).toBe(false)
    expect(resolvePlanField("opponent.summons.has.303210", ctx)).toBe(true)
    expect(resolvePlanField("self.supports.has.321001", ctx)).toBe(true)
    expect(resolvePlanField("opponent.supports.has.321001", ctx)).toBe(false)
  })

  it("equipped.<tag>：附着实体的 definition tags（与 hand.countWithTag 同源）", () => {
    expect(isKnownPlanField("self.active.equipped.weapon")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1103.equipped.weapon")).toBe(true)
    expect(isKnownPlanField("self.active.equipped.Weapon")).toBe(false)
    const ctx = seqCtx()
    expect(resolvePlanField("self.active.equipped.weapon", ctx)).toBe(true)
    expect(resolvePlanField("self.active.equipped.talent", ctx)).toBe(false)
    expect(resolvePlanField("self.characters.1605.equipped.weapon", ctx)).toBe(true)
    expect(resolvePlanField("opponent.characters.1103.equipped.weapon", ctx)).toBe(true)
    // 卡面无该实体（缺 gameData.entities 条目）→ false，不抛错
    expect(resolvePlanField("self.active.equipped.food", ctx)).toBe(false)
  })

  it("shield：出战 = 角色实体 + 己方战斗状态；后台 = 仅角色实体", () => {
    expect(isKnownPlanField("self.active.shield")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1103.shield")).toBe(true)
    expect(isKnownPlanField("self.active.shields")).toBe(false)
    const ctx = seqCtx()
    // 出战：311305 的 2 加上 combatStatus 111031 的 3 = 5
    expect(resolvePlanField("self.active.shield", ctx)).toBe(5)
    // 后台：仅 311305 的 4（不含 combatStatus）
    expect(resolvePlanField("self.characters.1605.shield", ctx)).toBe(4)
    // 无 shield 变量的角色 → 0
    expect(resolvePlanField("self.characters.9999.shield", ctx)).toBe(0)
    expect(resolvePlanField("opponent.active.shield", ctx)).toBe(5)
    expect(resolvePlanField("opponent.characters.1103.shield", ctx)).toBe(5)
  })
})

describe("plan field: F3 手牌附着可观察性（handCard[].attachment，仅己方）", () => {
  /** 己方手牌：332001 带 202（两张拷贝中一张）、312010 带 206+208；对手手牌也带 202（不该被读到） */
  function attachCtx(): PlanFieldContext {
    const ctx = seqCtx()
    ctx.state.player[0].handCard = [
      { id: -700, definitionId: 332001, attachment: [{ id: -710, definitionId: 202 }] },
      { id: -701, definitionId: 332001, attachment: [] },
      { id: -702, definitionId: 312010, attachment: [{ id: -720, definitionId: 206 }, { id: -721, definitionId: 208 }] },
    ] as unknown as PbViewState["player"][number]["handCard"]
    ctx.state.player[1].handCard = [
      { id: -800, definitionId: 312010, attachment: [{ id: -810, definitionId: 202 }] },
    ] as unknown as PbViewState["player"][number]["handCard"]
    return ctx
  }

  it("白名单：三个新形态入 SEQUENCE 组（--sequence-fields off 整批拒收）", () => {
    expect(isKnownPlanField("hand.attached.202")).toBe(true)
    expect(isKnownPlanField("hand.312010.attached.206")).toBe(true)
    expect(isKnownPlanField("hand.countAttached.208")).toBe(true)
    expect(isKnownPlanField("hand.attached.202", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("hand.312010.attached.206", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("hand.countAttached.208", { sequenceFields: false })).toBe(false)
    // 反例：非数字 defId / 缺段 / 语序错 / 对手侧形态（hide=true 物理不可见，不提供）
    expect(isKnownPlanField("hand.attached.foo")).toBe(false)
    expect(isKnownPlanField("hand.attached")).toBe(false)
    expect(isKnownPlanField("hand.attached.202.count")).toBe(false)
    expect(isKnownPlanField("hand.countAttached.202.1")).toBe(false)
    expect(isKnownPlanField("hand.312010.attached")).toBe(false)
    expect(isKnownPlanField("hand.attached.202.312010")).toBe(false)
    expect(isKnownPlanField("opponent.hand.attached.202")).toBe(false)
    expect(isKnownPlanField("opp.hand.countAttached.202")).toBe(false)
  })

  it("hand.attached.<defId>：己方任一手牌带该附着", () => {
    const ctx = attachCtx()
    expect(resolvePlanField("hand.attached.202", ctx)).toBe(true)
    expect(resolvePlanField("hand.attached.208", ctx)).toBe(true)
    expect(resolvePlanField("hand.attached.201", ctx)).toBe(false)
  })

  it("hand.<cardDefId>.attached.<defId>：指定卡的某张拷贝带该附着", () => {
    const ctx = attachCtx()
    // 332001 有两张拷贝，只有一张带 202 → 按「任一张带即真」
    expect(resolvePlanField("hand.332001.attached.202", ctx)).toBe(true)
    expect(resolvePlanField("hand.312010.attached.206", ctx)).toBe(true)
    expect(resolvePlanField("hand.312010.attached.208", ctx)).toBe(true)
    // 同卡的其他附着 / 该卡不存在 → false（不是 undefined）
    expect(resolvePlanField("hand.332001.attached.208", ctx)).toBe(false)
    expect(resolvePlanField("hand.999999.attached.202", ctx)).toBe(false)
    // 对手手牌里 312010 带 202，但己方同卡不带 → 仍是 false（只读己方 handCard）
    expect(resolvePlanField("hand.312010.attached.202", ctx)).toBe(false)
  })

  it("hand.countAttached.<defId>：按牌计数（不暴露层数）", () => {
    const ctx = attachCtx()
    expect(resolvePlanField("hand.countAttached.202", ctx)).toBe(1)
    expect(resolvePlanField("hand.countAttached.206", ctx)).toBe(1)
    expect(resolvePlanField("hand.countAttached.208", ctx)).toBe(1)
    expect(resolvePlanField("hand.countAttached.201", ctx)).toBe(0)
  })

  it("无附着 / 手牌为空 / attachment 键缺失 = false / 0", () => {
    expect(resolvePlanField("hand.attached.202", seqCtx())).toBe(false)
    expect(resolvePlanField("hand.332001.attached.202", seqCtx())).toBe(false)
    expect(resolvePlanField("hand.countAttached.202", seqCtx())).toBe(0)
    const ctx = attachCtx()
    // attachment 键整体缺失（旧/精简 state、测试桩）→ 按无附着计，不抛错
    ctx.state.player[0].handCard = [
      { id: -700, definitionId: 332001 },
    ] as unknown as PbViewState["player"][number]["handCard"]
    expect(resolvePlanField("hand.attached.202", ctx)).toBe(false)
    expect(resolvePlanField("hand.332001.attached.202", ctx)).toBe(false)
    expect(resolvePlanField("hand.countAttached.202", ctx)).toBe(0)
  })

  it("减费感知闸端到端：附着条件 + 较低骰闸（when 合取）", () => {
    const ctx = attachCtx()
    ctx.state.player[0].dice = [6, 6, 8]
    expect(evaluateWhenAll([
      atom("hand.332001.attached.202", "==", true),
      atom("dice.geo+omni", ">=", 2),
    ], ctx)).toBe(true)
    expect(evaluateWhenAll([
      atom("hand.312010.attached.202", "==", true),
      atom("dice.geo+omni", ">=", 2),
    ], ctx)).toBe(false)
    // 无附着时条件恒假（静态回放同口径：直接读 state，无需降级）
    expect(evaluateWhenAll([
      atom("hand.332001.attached.202", "==", true),
      atom("dice.geo+omni", ">=", 2),
    ], seqCtx())).toBe(false)
  })
})

describe("plan field: F4 anyOf 析取求值", () => {
  it("anyOf：组内任一真即真；全假为假；外层仍是合取", () => {
    const ctx = seqCtx({ gameFlags: new Set(["combo_ready"]) })
    const group: WhenConditionV1 = {
      anyOf: [atom("plan.flag.never_set", "==", true), atom("plan.flag.combo_ready", "==", true)],
    }
    expect(evaluateWhenCondition(group, ctx)).toBe(true)
    const allFalse: WhenConditionV1 = {
      anyOf: [atom("plan.flag.never_set", "==", true), atom("plan.turnFlag.never_set", "==", true)],
    }
    expect(evaluateWhenCondition(allFalse, ctx)).toBe(false)
    // 外层合取：任一顶层原子为假 → 整条 when 为假
    expect(evaluateWhenAll([atom("round", ">=", 1), group], ctx)).toBe(true)
    expect(evaluateWhenAll([atom("round", ">=", 99), group], ctx)).toBe(false)
    expect(evaluateWhenAll([group, allFalse], ctx)).toBe(false)
    // 空 when 仍恒真
    expect(evaluateWhenAll([], ctx)).toBe(true)
    expect(evaluateWhenAll(undefined, ctx)).toBe(true)
  })

  it("$ 动态引用不受 anyOf 影响（组内成员同样支持）", () => {
    const ctx = seqCtx()
    const group: WhenConditionV1 = {
      anyOf: [
        atom("self.active.defId", "==", "$self.characters.1605.defId"),
        atom("round", ">=", 99),
      ],
    }
    expect(evaluateWhenCondition(group, ctx)).toBe(false)
    expect(evaluateWhenCondition({ anyOf: [atom("self.active.defId", "==", 1602)] }, ctx)).toBe(true)
    // 顶层原子 + $ 引用照旧
    expect(evaluateWhenCondition(atom("self.active.defId", "==", "$self.characters.1602.defId"), ctx)).toBe(true)
  })

  it("undefined 边界：未设置字段参与的析取组按 false 计，不污染其他成员", () => {
    const ctx = seqCtx()
    // opponentDeckCards 未注入 → opp.hand.hasCardP 恒 undefined → false；另一成员为真
    const group: WhenConditionV1 = {
      anyOf: [atom("opp.hand.hasCardP.332001", ">=", 0.5), atom("round", "==", 3)],
    }
    expect(evaluateWhenCondition(group, ctx)).toBe(true)
    expect(evaluateWhenCondition({ anyOf: [atom("opp.hand.hasCardP.332001", ">=", 0.5)] }, ctx)).toBe(false)
  })
})

// ── P0-3：实体变量比较 / 夜魂快捷域 / maxHealth / combatStatus 存在性 ─────────

/**
 * P0-3 桩 PbView（数值与真实 @gi-tcg/data 定义一致，见各条注释）：
 * - 己方出战 1602（Noelle，maxHealth 12）：entity[] 带 112141 夜魂加持（nightsoul=3）
 *   与 311305 装备（shield 2）；己方后台 1707 无夜魂加持（entity 只有 303300 饱腹）。
 * - 己方 summon：[114081 杀生樱]（真实可见变量 = usage，因为 usageCanAppend 在
 *   variable("atk") 之后声明且 visible 默认 true ⇒ 覆盖 visibleVarName；
 *   atk 是多变量实体的**非暴露**变量，正是"单 visible 变量"限制的样本）。
 * - 己方 support：[322003 蒂玛乌斯]（visible 变量 = material，入场 2；其
 *   usagePerRound 是 visible:false 的内部变量，不覆盖 visibleVarName）。
 * - 己方 combatStatus：[111031]；对手出战 1103 带 nightsoul=1，对手 support 322003 为 0。
 */
function p03Ctx(): PlanFieldContext {
  const state = {
    roundNumber: 3,
    currentTurn: 0,
    player: [
      {
        activeCharacterId: -500000,
        character: [
          {
            id: -500000,
            definitionId: 1602,
            health: 5,
            maxHealth: 12,
            energy: 1,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            entity: [
              { id: -100, definitionId: 112141, variableName: "nightsoul", variableValue: 3 },
              { id: -101, definitionId: 311305, shield: 2 },
            ],
          },
          {
            id: -500001,
            definitionId: 1707,
            health: 8,
            maxHealth: 10,
            energy: 0,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            entity: [{ id: -102, definitionId: 303300 }],
          },
        ],
        dice: [],
        handCard: [],
        summon: [{ id: -200, definitionId: 114081, variableName: "usage", variableValue: 3 }],
        support: [{ id: -201, definitionId: 322003, variableName: "material", variableValue: 2 }],
        combatStatus: [{ id: -300, definitionId: 111031, shield: 3 }],
        declaredEnd: false,
      },
      {
        activeCharacterId: -600000,
        character: [
          {
            id: -600000,
            definitionId: 1103,
            health: 9,
            maxHealth: 10,
            energy: 0,
            maxEnergy: 3,
            aura: 1,
            defeated: false,
            entity: [{ id: -400, definitionId: 112141, variableName: "nightsoul", variableValue: 1 }],
          },
        ],
        dice: [0, 0],
        handCard: [],
        summon: [],
        support: [{ id: -601, definitionId: 322003, variableName: "material", variableValue: 0 }],
        combatStatus: [],
        declaredEnd: false,
      },
    ],
  } as unknown as PbViewState
  return { state, side: 0, phaseId: null, actionsTakenThisTurn: 1, gameData: {} as PlanFieldContext["gameData"] }
}

describe("plan field: P0-3 实体变量比较（(self|opponent).(summons|supports).<defId>.var.<name>）", () => {
  it("白名单：四个新形态入 SEQUENCE 组（off 态整批拒收），非法拼法仍拒收", () => {
    expect(isKnownPlanField("self.supports.322003.var.material")).toBe(true)
    expect(isKnownPlanField("opponent.summons.114081.var.usage")).toBe(true)
    expect(isKnownPlanField("self.summons.114081.var.usagePerRound12")).toBe(true)
    expect(isKnownPlanField("self.supports.322003.var.material", { sequenceFields: false })).toBe(false)
    // 非法拼法（语序 / 缺段 / 变量名 charset / 区名）
    expect(isKnownPlanField("self.supports.322003.var")).toBe(false)
    expect(isKnownPlanField("self.supports.322003.var.material.1")).toBe(false)
    expect(isKnownPlanField("self.supports.var.material")).toBe(false)
    expect(isKnownPlanField("self.supports.322003.variable.material")).toBe(false)
    expect(isKnownPlanField("self.supports.322003.var.1material")).toBe(false)
    expect(isKnownPlanField("self.supports.322003.var.material-2")).toBe(false)
    expect(isKnownPlanField("self.support.322003.var.material")).toBe(false)
    expect(isKnownPlanField("self.characters.1602.var.material")).toBe(false)
  })

  it("蒂玛乌斯：variableName === 'material' 时取值（真实可见变量）", () => {
    const ctx = p03Ctx()
    expect(resolvePlanField("self.supports.322003.var.material", ctx)).toBe(2)
    expect(resolvePlanField("opponent.supports.322003.var.material", ctx)).toBe(0)
    // 阈值形态（P0-3 的动机样例）
    expect(evaluateWhenAll([atom("self.supports.322003.var.material", ">=", 2)], ctx)).toBe(true)
    expect(evaluateWhenAll([atom("self.supports.322003.var.material", ">=", 3)], ctx)).toBe(false)
  })

  it("变量名不匹配 / 实体不存在 ⇒ undefined（条件恒假，不是 0）", () => {
    const ctx = p03Ctx()
    // 322003 的暴露变量是 material：按其他名字读 → undefined
    expect(resolvePlanField("self.supports.322003.var.usage", ctx)).toBeUndefined()
    expect(resolvePlanField("self.supports.322003.var.progress", ctx)).toBeUndefined()
    // 实体不在场 → undefined
    expect(resolvePlanField("self.supports.999999.var.material", ctx)).toBeUndefined()
    expect(resolvePlanField("self.summons.322003.var.material", ctx)).toBeUndefined()
    // undefined 在 when 里落 false（不是"缺失即 0"的字段）
    expect(evaluateWhenAll([atom("self.supports.322003.var.usage", ">=", 0)], ctx)).toBe(false)
  })

  it("单 visible 变量限制（引擎口径）：杀生樱 atk 读不到，usage 可读", () => {
    const ctx = p03Ctx()
    // 114081 = 杀生樱：`.variable("atk", 1)` 之后 `.usageCanAppend(3, 6)`（visible 默认 true）
    // ⇒ visibleVarName = "usage"（io.ts:524-527 只暴露这一个变量）
    expect(resolvePlanField("self.summons.114081.var.usage", ctx)).toBe(3)
    expect(evaluateWhenAll([atom("self.summons.114081.var.usage", ">=", 3)], ctx)).toBe(true)
    // atk 虽是真实变量，但不是暴露变量 ⇒ undefined（引擎口径，非 bug）
    expect(resolvePlanField("self.summons.114081.var.atk", ctx)).toBeUndefined()
  })

  it("$ 动态引用可指向实体变量字段", () => {
    const ctx = p03Ctx()
    expect(evaluateWhenCondition(atom("self.summons.114081.var.usage", "==", "$self.supports.322003.var.material"), ctx)).toBe(false)
    ctx.state.player[0].support[0].variableValue = 3
    expect(evaluateWhenCondition(atom("self.summons.114081.var.usage", "==", "$self.supports.322003.var.material"), ctx)).toBe(true)
  })
})

const FIELD_DATA = getData(CURRENT_VERSION)

function realEntity(defId: number, id: number, overrides: Record<string, number> = {}): EntityState {
  const definition = FIELD_DATA.entities.get(defId)
  if (!definition) throw new Error(`test fixture missing entity ${defId}`)
  return {
    [StateSymbol]: "entity",
    id,
    definition,
    variables: {
      ...Object.fromEntries(Object.entries(definition.varConfigs).map(([name, config]) => [name, config.initialValue])),
      ...overrides,
    },
    attachments: [],
  } as EntityState
}

/** 真实 data 定义 → GameState → exposeState，验证字段读取的就是引擎前端公开视图。 */
function engineEntityVarCtx(overrides: { gamblerUsage?: number; chakra?: number; icyQuillUsage?: number } = {}): PlanFieldContext {
  const base = actionPhaseState({ myCharacters: [1407, 1104, 1303], dice: 0 })
  const me = base.players[0]
  const active = me.characters[0]
  const characters = [
    {
      ...active,
      entities: [
        realEntity(312004, -7100, { usage: overrides.gamblerUsage ?? 3 }),
        realEntity(114072, -7101, { chakra: overrides.chakra ?? 2 }),
        // 与 summons/supports .var 一致：同 defId 多层附着读取列表首项。
        realEntity(114072, -7102, { chakra: 3 }),
      ],
    },
    ...me.characters.slice(1),
  ] as PlayerState["characters"]
  const players = [
    {
      ...me,
      characters,
      combatStatuses: [
        realEntity(111071, -7200, { usage: overrides.icyQuillUsage ?? 2 }),
        realEntity(111041, -7201),
        realEntity(113031, -7202),
        realEntity(113032, -7203),
      ],
    },
    {
      ...base.players[1],
      combatStatuses: [realEntity(111041, -7204, { duration: 1 })],
    },
  ] as [PlayerState, PlayerState]
  const state = { ...base, players } as GameState
  return {
    state: exposeState(0, state) as PbViewState,
    side: 0,
    phaseId: null,
    actionsTakenThisTurn: 0,
    gameData: FIELD_DATA,
  }
}

describe("plan field: 角色附着与战斗状态 .var（真实引擎公开视图）", () => {
  it("白名单接受 active/characters/combatStatus 三族字段，off 态拒收且非法语序仍拒收", () => {
    const fields = [
      "self.active.status.312004.var.usage",
      "opponent.active.status.114072.var.chakra",
      "self.characters.1407.status.114072.var.chakra",
      "opponent.combatStatus.111041.var.duration",
    ]
    for (const field of fields) {
      expect(isKnownPlanField(field)).toBe(true)
      expect(isKnownPlanField(field, { sequenceFields: false })).toBe(false)
      expect(strictFieldType(field)).toBe("number")
    }
    expect(isKnownPlanField("self.active.hasStatus.312004.var.usage")).toBe(false)
    expect(isKnownPlanField("self.characters.1407.hasStatus.114072.var.chakra")).toBe(false)
    expect(isKnownPlanField("self.combatStatus.has.111041.var.duration")).toBe(false)
    expect(isKnownPlanField("self.active.status.312004.var.1usage")).toBe(false)
  })

  it("赌徒耳环、诸愿百眼之轮、冰翎与领域读数匹配真实 visibleVarName 和变量变化", () => {
    expect(FIELD_DATA.entities.get(312004)?.visibleVarName).toBe("usage")
    expect(FIELD_DATA.entities.get(114072)?.visibleVarName).toBe("chakra")
    expect(FIELD_DATA.entities.get(111071)?.visibleVarName).toBe("usage")
    expect(FIELD_DATA.entities.get(111041)?.visibleVarName).toBe("duration")
    expect(FIELD_DATA.entities.get(113031)?.visibleVarName).toBe("duration")
    expect(FIELD_DATA.entities.get(113032)?.visibleVarName).toBe("duration")

    const ctx = engineEntityVarCtx()
    expect(resolvePlanField("self.active.status.312004.var.usage", ctx)).toBe(3)
    expect(resolvePlanField("self.active.status.114072.var.chakra", ctx)).toBe(2)
    expect(resolvePlanField("self.characters.1407.status.114072.var.chakra", ctx)).toBe(2)
    expect(resolvePlanField("self.combatStatus.111071.var.usage", ctx)).toBe(2)
    expect(resolvePlanField("self.combatStatus.111041.var.duration", ctx)).toBe(2)
    expect(resolvePlanField("self.combatStatus.113031.var.duration", ctx)).toBe(2)
    expect(resolvePlanField("self.combatStatus.113032.var.duration", ctx)).toBe(2)
    expect(resolvePlanField("opponent.combatStatus.111041.var.duration", ctx)).toBe(1)

    const changed = engineEntityVarCtx({ gamblerUsage: 2, chakra: 1, icyQuillUsage: 1 })
    expect(resolvePlanField("self.active.status.312004.var.usage", changed)).toBe(2)
    expect(resolvePlanField("self.characters.1407.status.114072.var.chakra", changed)).toBe(1)
    expect(resolvePlanField("self.combatStatus.111071.var.usage", changed)).toBe(1)
  })

  it("无附着、角色不存在或变量名不匹配均返回 undefined，不伪造 0", () => {
    const bare = engineEntityVarCtx()
    bare.state.player[0].character[0].entity = []
    bare.state.player[0].combatStatus = []
    expect(resolvePlanField("self.active.status.312004.var.usage", bare)).toBeUndefined()
    expect(resolvePlanField("self.characters.9999.status.114072.var.chakra", bare)).toBeUndefined()
    expect(resolvePlanField("self.combatStatus.111071.var.usage", bare)).toBeUndefined()

    const ctx = engineEntityVarCtx()
    expect(resolvePlanField("self.active.status.312004.var.duration", ctx)).toBeUndefined()
    expect(resolvePlanField("self.characters.1407.status.114072.var.usage", ctx)).toBeUndefined()
    expect(resolvePlanField("self.combatStatus.111041.var.usage", ctx)).toBeUndefined()
    expect(evaluateWhenAll([atom("self.active.status.312004.var.duration", ">=", 0)], ctx)).toBe(false)
  })

  it("真实 Game 技能结算生成冰翎 / 重华叠霜领域后，公开视图读数立即可见", async () => {
    const cases = [
      { character: 1107, skill: 11072, field: "self.combatStatus.111071.var.usage" },
      { character: 1104, skill: 11042, field: "self.combatStatus.111041.var.duration" },
    ] as const
    for (const testCase of cases) {
      const driver = new EngineDriver(actionPhaseState({ myCharacters: [testCase.character], dice: 8 }))
      try {
        driver.start()
        await driver.useSkill(testCase.skill)
        await driver.whenSettled()
        const ctx: PlanFieldContext = {
          state: exposeState(0, driver.state) as PbViewState,
          side: 0,
          phaseId: null,
          actionsTakenThisTurn: 1,
          gameData: FIELD_DATA,
        }
        expect(resolvePlanField(testCase.field, ctx)).toBe(2)
      } finally {
        driver.terminate()
      }
    }
  })
})

describe("plan field: P0-3 夜魂快捷域（nightsoul）", () => {
  it("白名单：active/characters 两形态、双方；off 态拒收；拼错拒收", () => {
    expect(isKnownPlanField("self.active.nightsoul")).toBe(true)
    expect(isKnownPlanField("self.characters.1602.nightsoul")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1103.nightsoul")).toBe(true)
    expect(isKnownPlanField("self.active.nightsoul", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("opponent.characters.1103.nightsoul", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("self.nightsoul")).toBe(false)
    expect(isKnownPlanField("self.active.nightsouls")).toBe(false)
    expect(isKnownPlanField("self.active.nightsoul.1")).toBe(false)
    expect(isKnownPlanField("self.supports.322003.nightsoul")).toBe(false)
  })

  it("出战/后台、己方/对手：取 entity[] 里 variableName === 'nightsoul' 的值", () => {
    const ctx = p03Ctx()
    expect(resolvePlanField("self.active.nightsoul", ctx)).toBe(3)
    expect(resolvePlanField("self.characters.1602.nightsoul", ctx)).toBe(3)
    expect(resolvePlanField("opponent.active.nightsoul", ctx)).toBe(1)
    expect(resolvePlanField("opponent.characters.1103.nightsoul", ctx)).toBe(1)
    // 后台角色不带夜魂加持
    expect(resolvePlanField("self.characters.1707.nightsoul", ctx)).toBe(0)
  })

  it("夜魂加持不在场 = 0（不是 undefined）：语义安全，可直接写阈值", () => {
    const ctx = p03Ctx()
    // 引用不存在的角色 / 对手无夜魂加持的角色 → 0
    expect(resolvePlanField("self.characters.9999.nightsoul", ctx)).toBe(0)
    // 夜魂加持离场（entity 里删掉）→ 0
    ctx.state.player[0].character[0].entity = [{ id: -101, definitionId: 311305, shield: 2 }] as never
    expect(resolvePlanField("self.active.nightsoul", ctx)).toBe(0)
    expect(evaluateWhenAll([atom("self.active.nightsoul", ">=", 2)], ctx)).toBe(false)
  })
})

describe("plan field: P0-3 maxHealth（角色 HP 上限）", () => {
  it("白名单：两条角色正则都收 maxHealth；且属基础组（--sequence-fields off 仍合法）", () => {
    expect(isKnownPlanField("self.active.maxHealth")).toBe(true)
    expect(isKnownPlanField("opponent.active.maxHealth")).toBe(true)
    expect(isKnownPlanField("self.characters.1602.maxHealth")).toBe(true)
    expect(isKnownPlanField("opponent.characters.1103.maxHealth")).toBe(true)
    expect(isKnownPlanField("self.active.maxHealth", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.characters.1602.maxHealth", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.active.maxhealth")).toBe(false)
    expect(isKnownPlanField("self.active.maxHp")).toBe(false)
    expect(isKnownPlanField("self.characters.1602.health")).toBe(false)
  })

  it("求值：读 c.maxHealth（出战 / 后台 / 双方）", () => {
    const ctx = p03Ctx()
    expect(resolvePlanField("self.active.maxHealth", ctx)).toBe(12)
    expect(resolvePlanField("self.characters.1602.maxHealth", ctx)).toBe(12)
    expect(resolvePlanField("self.characters.1707.maxHealth", ctx)).toBe(10)
    expect(resolvePlanField("opponent.active.maxHealth", ctx)).toBe(10)
    expect(resolvePlanField("opponent.characters.1103.maxHealth", ctx)).toBe(10)
    // 引用不存在的角色 → undefined（与其余角色字段同口径）
    expect(resolvePlanField("self.characters.9999.maxHealth", ctx)).toBeUndefined()
    // 常见的"按上限比例判断危险"写法
    expect(evaluateWhenAll([
      atom("self.active.hp", "<=", 6),
      atom("self.active.maxHealth", ">=", 11),
    ], ctx)).toBe(true)
  })
})

describe("plan field: P0-3 combatStatus 存在性谓词", () => {
  it("白名单：与 summons/supports.has 同构；off 态拒收；区名拼错拒收", () => {
    expect(isKnownPlanField("self.combatStatus.has.111031")).toBe(true)
    expect(isKnownPlanField("opponent.combatStatus.has.111031")).toBe(true)
    expect(isKnownPlanField("self.combatStatus.has.111031", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("self.combatStatus.has.foo")).toBe(false)
    expect(isKnownPlanField("self.combatStatuses.has.111031")).toBe(false)
    expect(isKnownPlanField("self.combatStatus.has")).toBe(false)
    expect(isKnownPlanField("self.combatStatus.111031")).toBe(false)
  })

  it("求值：该侧 combatStatuses 区是否有该 defId（双方）", () => {
    const ctx = p03Ctx()
    expect(resolvePlanField("self.combatStatus.has.111031", ctx)).toBe(true)
    expect(resolvePlanField("self.combatStatus.has.999999", ctx)).toBe(false)
    expect(resolvePlanField("opponent.combatStatus.has.111031", ctx)).toBe(false)
    // combatStatus 区缺失（精简 state / 测试桩）→ false，不抛错
    delete (ctx.state.player[0] as { combatStatus?: unknown }).combatStatus
    expect(resolvePlanField("self.combatStatus.has.111031", ctx)).toBe(false)
  })
})



describe("plan field: self.canActAgainThisTurn（D1 行动窗口下界）", () => {
  function ctxWithTempo(input: { dice: number[]; selfEnded: boolean; oppEnded: boolean }) {
    const ctx = ctxWithSatiety([])
    const state = ctx.state as unknown as { player: Array<{ dice: number[]; declaredEnd: boolean }> }
    state.player[0]!.dice = input.dice
    state.player[0]!.declaredEnd = input.selfEnded
    state.player[1]!.declaredEnd = input.oppEnded
    return ctx
  }

  it("白名单接受该字段；静态字段不受 --sequence-fields off 影响；拼错仍拒收", () => {
    expect(isKnownPlanField("self.canActAgainThisTurn")).toBe(true)
    expect(isKnownPlanField("self.canActAgainThisTurn", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.canActAgain")).toBe(false)
    expect(isKnownPlanField("canActAgainThisTurn")).toBe(false)
  })

  it("双方未宣布结束且骰池非空 ⇒ true", () => {
    const ctx = ctxWithTempo({ dice: [3], selfEnded: false, oppEnded: false })
    expect(resolvePlanField("self.canActAgainThisTurn", ctx)).toBe(true)
  })

  it("我方已宣布结束 ⇒ false（回合已关）", () => {
    const ctx = ctxWithTempo({ dice: [3], selfEnded: true, oppEnded: false })
    expect(resolvePlanField("self.canActAgainThisTurn", ctx)).toBe(false)
  })

  it("对手已宣布结束 ⇒ false（本回合不再轮到我）", () => {
    const ctx = ctxWithTempo({ dice: [3], selfEnded: false, oppEnded: true })
    expect(resolvePlanField("self.canActAgainThisTurn", ctx)).toBe(false)
  })

  it("骰池为空 ⇒ false（余骰可达性下界）", () => {
    const ctx = ctxWithTempo({ dice: [], selfEnded: false, oppEnded: false })
    expect(resolvePlanField("self.canActAgainThisTurn", ctx)).toBe(false)
  })
})

describe("字段类型公开接口（2026-11 从 validate.ts 提炼）", () => {
  it("BOOLEAN_FIELD_PATTERNS 冻结：同进程 push/splice 不能改变旧校验器与新组件的行为", () => {
    expect(Object.isFrozen(BOOLEAN_FIELD_PATTERNS)).toBe(true)
    const before = BOOLEAN_FIELD_PATTERNS.length
    expect(() => {
      ;(BOOLEAN_FIELD_PATTERNS as unknown as RegExp[]).push(/^self\.active\.hp$/)
    }).toThrow(TypeError)
    expect(() => {
      ;(BOOLEAN_FIELD_PATTERNS as unknown as RegExp[]).splice(0, 1)
    }).toThrow(TypeError)
    expect(BOOLEAN_FIELD_PATTERNS).toHaveLength(before)
    // 表本身不受污染：hp 仍是 number，而不是被"加进去"的 boolean
    expect(isBooleanPlanField("self.active.hp")).toBe(false)
    expect(strictFieldType("self.active.hp")).toBe("number")
  })

  it("strictFieldType 覆盖三类字段（boolean / number / string）", () => {
    expect(strictFieldType("round")).toBe("number")
    expect(strictFieldType("dice.total")).toBe("number")
    expect(strictFieldType("self.characters.1602.hp")).toBe("number")
    expect(strictFieldType("self.characters.1602.alive")).toBe("boolean")
    expect(strictFieldType("hand.hasCard.321006")).toBe("boolean")
    expect(strictFieldType("plan.flag.charged")).toBe("boolean")
    expect(strictFieldType("self.firstMoverThisRound")).toBe("boolean")
    expect(strictFieldType("self.canActAgainThisTurn")).toBe("boolean")
    expect(strictFieldType("self.canAfford.12091.withinTunings.2")).toBe("boolean")
    expect(strictFieldType("phase")).toBe("string")
    expect(strictFieldType("self.lastActionCase")).toBe("string")
    expect(strictFieldType("self.active.aura")).toBe("string")
    expect(strictFieldType("opponent.active.element")).toBe("string")
  })
})

// ── 方向五：只读候选存在性谓词 cand.exists.* ───────────────────────────
import type { RpcAction } from "./action-match.js"
import { ActionValidity } from "@gi-tcg/typings"

function candCtx(candidates: readonly RpcAction[] | undefined): PlanFieldContext {
  const state = {
    roundNumber: 2,
    currentTurn: 0,
    player: [
      { activeCharacterId: 11, character: [{ id: 11, definitionId: 1404, defeated: false, health: 10, energy: 2 }], dice: [], handCard: [] },
      {
        activeCharacterId: 21,
        character: [
          { id: 21, definitionId: 1204, defeated: false, health: 3, energy: 0 },
          { id: 22, definitionId: 1308, defeated: false, health: 2, energy: 0 },
          { id: 23, definitionId: 1505, defeated: false, health: 1, energy: 0 },
        ],
        dice: [], handCard: [],
      },
    ],
  } as unknown as PbViewState
  return {
    state, side: 0, phaseId: null, actionsTakenThisTurn: 1,
    gameData: {} as PlanFieldContext["gameData"],
    ...(candidates !== undefined ? { publicCandidates: candidates } : {}),
  }
}

const candSkill = (skillDefinitionId: number, defeatedTargetIds: number[] = [], validity = ActionValidity.VALID): RpcAction => ({
  action: { $case: "useSkill", value: { skillDefinitionId, targetIds: [] } },
  preview: defeatedTargetIds.map((targetId) => ({ mutation: { $case: "damage", value: { targetId, value: 3, causeDefeated: true, damageType: 1, reactionType: 0, oldAura: 0, newAura: 0 } } })),
  requiredCost: [], autoSelectedDice: [], validity, isFast: false,
}) as unknown as RpcAction

const candCard = (cardDefinitionId: number): RpcAction => ({
  action: { $case: "playCard", value: { cardId: 1, cardDefinitionId, targetIds: [], willBeEffectless: false } },
  preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
}) as unknown as RpcAction

const candSwitch = (characterDefinitionId: number): RpcAction => ({
  action: { $case: "switchActive", value: { characterId: 12, characterDefinitionId } },
  preview: [], requiredCost: [], autoSelectedDice: [], validity: ActionValidity.VALID, isFast: false,
}) as unknown as RpcAction

const allSevenFields = [
  "cand.exists.skill.11031",
  "cand.exists.skill.11031.kills",
  "cand.exists.skill.11031.killsActive",
  "cand.exists.card.332004",
  "cand.exists.switch.1404",
  "cand.exists.anyKills",
  "cand.exists.anyKillsActive",
]

describe("cand.exists.* 字段类型与白名单", () => {
  it("七形态均为已知布尔字段", () => {
    for (const field of allSevenFields) {
      expect(isKnownPlanField(field)).toBe(true)
      expect(isBooleanPlanField(field)).toBe(true)
      expect(strictFieldType(field)).toBe("boolean")
    }
  })
  it("未列出的形态被拒（未知字段）", () => {
    for (const field of [
      "cand.exists", "cand.exists.skill", "cand.exists.skill.abc", "cand.exists.skill.11031.other",
      "cand.exists.card", "cand.exists.switch", "cand.exists.skill.11031.kills.active", "cand.exists.any",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })
})

describe("cand.exists.* 求值：七形态与前后台绑定", () => {
  it("缺候选（undefined）一律返回 undefined（不可评估，绝不 false）", () => {
    const ctx = candCtx(undefined)
    for (const field of allSevenFields) {
      expect(resolvePlanField(field, ctx)).toBeUndefined()
      expect(evaluateWhenAll([{ field, op: "==", value: false }] as WhenConditionV1[], ctx)).toBe(false)
    }
  })

  it("空候选（有 publicCandidates 但无匹配）才返回 false", () => {
    const ctx = candCtx([])
    for (const field of allSevenFields) expect(resolvePlanField(field, ctx)).toBe(false)
  })

  it("skill 形态：仅 useSkill 且 skillDefinitionId 相等；非 VALID 候选不计", () => {
    const ctx = candCtx([candSkill(11031), candSkill(11032, [21]), candSkill(11031, [21], ActionValidity.NO_DICE)])
    expect(resolvePlanField("cand.exists.skill.11031", ctx)).toBe(true)
    expect(resolvePlanField("cand.exists.skill.11032", ctx)).toBe(true)
    expect(resolvePlanField("cand.exists.skill.11033", ctx)).toBe(false)
    expect(resolvePlanField("cand.exists.skill.11031.kills", ctx)).toBe(false)
    expect(resolvePlanField("cand.exists.skill.11032.kills", ctx)).toBe(true)
  })

  it("kills 认后台击倒；killsActive 只认敌方当前出战角色（实体 id 21）", () => {
    const benchOnly = candCtx([candSkill(11031, [22])])
    expect(resolvePlanField("cand.exists.skill.11031.kills", benchOnly)).toBe(true)
    expect(resolvePlanField("cand.exists.skill.11031.killsActive", benchOnly)).toBe(false)
    expect(resolvePlanField("cand.exists.anyKills", benchOnly)).toBe(true)
    expect(resolvePlanField("cand.exists.anyKillsActive", benchOnly)).toBe(false)

    const active = candCtx([candSkill(11031, [21])])
    expect(resolvePlanField("cand.exists.skill.11031.killsActive", active)).toBe(true)
    expect(resolvePlanField("cand.exists.anyKillsActive", active)).toBe(true)
  })

  it("击杀绑定同一动作实例：同技能另一候选的击倒不计入", () => {
    const ctx = candCtx([candSkill(11031), candSkill(11031, [21])])
    expect(resolvePlanField("cand.exists.skill.11031.killsActive", ctx)).toBe(true)
    const otherOnly = candCtx([candSkill(11031), candSkill(11032, [21])])
    expect(resolvePlanField("cand.exists.skill.11031.killsActive", otherOnly)).toBe(false)
    expect(resolvePlanField("cand.exists.skill.11031.kills", otherOnly)).toBe(false)
  })

  it("card 与 switch 形态", () => {
    const ctx = candCtx([candCard(332004), candSwitch(1404)])
    expect(resolvePlanField("cand.exists.card.332004", ctx)).toBe(true)
    expect(resolvePlanField("cand.exists.card.332005", ctx)).toBe(false)
    expect(resolvePlanField("cand.exists.switch.1404", ctx)).toBe(true)
    expect(resolvePlanField("cand.exists.switch.1405", ctx)).toBe(false)
  })
})
