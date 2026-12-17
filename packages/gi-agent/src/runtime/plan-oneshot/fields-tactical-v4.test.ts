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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 战术谓词（2026-12-09 提案「场上战术谓词补齐」）的**字段层**单测。
 *
 * 四组字段，逐组三条：白名单接受 / 白名单拒绝 `isKnownPlanField`、静态类型 `strictFieldType`
 * （+ 布尔位 `isBooleanPlanField`）、求值 `resolvePlanField`。
 *
 * 另有三条跨组纪律：
 * - **未注入证据源 ⇒ undefined，不是 0**：`endPhase.*` 在无 `ctx.endPhaseFacts` 时求值为
 *   `undefined`，连带 `evaluateWhenCondition` 恒假（与「0 血」可区分）；
 * - **拒收通道**：`--sequence-fields off` 只影响 F1-F3 组，V4 组不受影响（它们不是序列设施）；
 * - **`cryo_dendro` 复合附着不计入任何一个单元素计数**（宁可少说，不把复合附着算成双冻）。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  endPhaseFactsOf,
  FROZEN_STATUS_DEF_ID,
  type EndPhaseEntityEffect,
  type EndPhaseFacts,
} from "./end-phase-projection.js"
import {
  evaluateWhenCondition,
  isBooleanPlanField,
  isKnownPlanField,
  isSequencePlanField,
  resolvePlanField,
  strictFieldType,
  type PlanFieldContext,
  type PbViewState,
} from "./fields.js"

const data = getData(CURRENT_VERSION)

// ── 夹具 ───────────────────────────────────────────────────────────────

interface CharacterOpts {
  id: number
  defId: number
  hp?: number
  aura?: number
  defeated?: boolean
  tags?: number
  entities?: readonly { definitionId: number; shield?: number }[]
}

function character(opts: CharacterOpts) {
  return {
    id: opts.id,
    definitionId: opts.defId,
    health: opts.hp ?? 10,
    maxHealth: 10,
    energy: 0,
    maxEnergy: 2,
    aura: opts.aura ?? 0,
    defeated: opts.defeated ?? false,
    tags: opts.tags ?? 0,
    entity: opts.entities ?? [],
  }
}

interface SideOpts {
  active?: number
  characters: readonly ReturnType<typeof character>[]
  summon?: readonly number[]
  support?: readonly number[]
  combatStatus?: readonly (number | { definitionId: number; shield?: number })[]
  declaredEnd?: boolean
}

function side(opts: SideOpts) {
  return {
    activeCharacterId: opts.active ?? opts.characters[0]?.id,
    character: opts.characters,
    dice: [],
    handCard: [],
    summon: (opts.summon ?? []).map((definitionId, index) => ({ id: -100 - index, definitionId })),
    support: (opts.support ?? []).map((definitionId, index) => ({ id: -200 - index, definitionId })),
    combatStatus: (opts.combatStatus ?? []).map((entry, index) => {
      const { definitionId, shield } = typeof entry === "number" ? { definitionId: entry, shield: 0 } : entry
      return { id: -300 - index, definitionId, shield }
    }),
    declaredEnd: opts.declaredEnd ?? false,
  }
}

function ctxOf(self: ReturnType<typeof side>, opponent: ReturnType<typeof side>, extra: Partial<PlanFieldContext> = {}): PlanFieldContext {
  return {
    state: { roundNumber: 3, currentTurn: 0, player: [self, opponent] } as unknown as PbViewState,
    side: 0,
    phaseId: "action",
    actionsTakenThisTurn: 1,
    gameData: data as unknown as PlanFieldContext["gameData"],
    ...extra,
  }
}

/** 只认识 `table` 里列出的 defId 的证据源（未列出 ⇒ unknown，与真实证据源同向） */
function factsOf(table: Record<number, EndPhaseEntityEffect>): EndPhaseFacts {
  return {
    classify: (defId) => table[defId]
      ?? (defId === FROZEN_STATUS_DEF_ID
        ? { kind: "none", why: "modelled:frozen" }
        : { kind: "unknown", why: `def-unknown:${defId}` }),
    mayReduceIncomingDamage: () => false,
  }
}

const NONE_USER: EndPhaseEntityEffect = { kind: "none", why: "no-damage-literal" }

// ── 组 1：frozen / canAct ─────────────────────────────────────────────

describe("V4 字段组 1：(self|opponent).(active|characters.<defId>).frozen / .canAct", () => {
  const ACCEPTED = [
    "self.active.frozen",
    "self.active.canAct",
    "opponent.active.frozen",
    "opponent.active.canAct",
    "self.characters.1605.frozen",
    "self.characters.1605.canAct",
    "opponent.characters.1308.frozen",
    "opponent.characters.1308.canAct",
  ]

  it("白名单接受八种形态", () => {
    for (const field of ACCEPTED) expect(isKnownPlanField(field)).toBe(true)
  })

  it("白名单拒绝近义拼法（拼错不能静默成死条件）", () => {
    for (const field of [
      "self.active.freeze",
      "self.active.isFrozen",
      "self.active.frozenState",
      "self.active.canAction",
      "self.active.canact",
      "self.frozen",
      "active.frozen",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })

  it("静态类型：两者都是 boolean，且都进布尔位表", () => {
    for (const field of ACCEPTED) {
      expect(strictFieldType(field)).toBe("boolean")
      expect(isBooleanPlanField(field)).toBe(true)
    }
  })

  it("frozen 读 106 号冻结状态；105 一类别的状态不算冻结", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605, entities: [{ definitionId: FROZEN_STATUS_DEF_ID }] })] }),
      side({ characters: [character({ id: -3, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.active.frozen", ctx)).toBe(true)
    expect(resolvePlanField("self.characters.1605.frozen", ctx)).toBe(true)
    expect(resolvePlanField("opponent.active.frozen", ctx)).toBe(false)

    const other = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605, entities: [{ definitionId: 105 }] })] }),
      side({ characters: [character({ id: -3, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.active.frozen", other)).toBe(false)
  })

  it("canAct 读引擎聚合的 disableSkill 位（冻结/眩晕/石化一律为 false）", () => {
    const ctx = ctxOf(
      // 0b100 = CHARACTER_TAG_DISABLE_SKILL
      side({ characters: [character({ id: -1, defId: 1605, tags: 0b100 })] }),
      side({ characters: [character({ id: -3, defId: 1308, tags: 0b001 })] }),
    )
    expect(resolvePlanField("self.active.canAct", ctx)).toBe(false)
    expect(resolvePlanField("self.characters.1605.canAct", ctx)).toBe(false)
    // 只有 SHIELD 位（0b001）不算禁用技能
    expect(resolvePlanField("opponent.active.canAct", ctx)).toBe(true)
  })

  it("引用不存在的角色 ⇒ undefined（不是 false）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({ characters: [character({ id: -3, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.characters.9999.frozen", ctx)).toBeUndefined()
    expect(resolvePlanField("self.characters.9999.canAct", ctx)).toBeUndefined()
  })
})

// ── 组 2：characters.withAura.<element>.count ─────────────────────────

describe("V4 字段组 2：(self|opponent).characters.withAura.<element>.count", () => {
  it("白名单接受七个元素，拒绝非元素槽位", () => {
    for (const element of ["cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro"]) {
      expect(isKnownPlanField(`self.characters.withAura.${element}.count`)).toBe(true)
      expect(isKnownPlanField(`opponent.characters.withAura.${element}.count`)).toBe(true)
    }
    for (const field of [
      "self.characters.withAura.omni.count",
      "self.characters.withAura.ice.count",
      "self.characters.withAura.cryo_dendro.count",
      "self.characters.aura.cryo.count",
      "self.characters.withAura.cryo",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })

  it("静态类型是 number", () => {
    expect(strictFieldType("self.characters.withAura.cryo.count")).toBe("number")
    expect(isBooleanPlanField("self.characters.withAura.cryo.count")).toBe(false)
  })

  it("按附着枚举值计数，跳过阵亡角色", () => {
    const ctx = ctxOf(
      side({
        characters: [
          character({ id: -1, defId: 1605, aura: 1 }),           // cryo
          character({ id: -2, defId: 1606, aura: 1 }),           // cryo
          character({ id: -3, defId: 1607, aura: 1, defeated: true }), // cryo 但已阵亡 ⇒ 不计
          character({ id: -4, defId: 1608, aura: 4 }),           // electro
        ],
      }),
      side({ characters: [character({ id: -9, defId: 1308, aura: 1 })] }),
    )
    expect(resolvePlanField("self.characters.withAura.cryo.count", ctx)).toBe(2)
    expect(resolvePlanField("self.characters.withAura.electro.count", ctx)).toBe(1)
    expect(resolvePlanField("self.characters.withAura.pyro.count", ctx)).toBe(0)
    expect(resolvePlanField("opponent.characters.withAura.cryo.count", ctx)).toBe(1)
  })

  it("风/岩不能构成附着 ⇒ 恒 0（可证的 0，不是未知）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605, aura: 1 })] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.characters.withAura.anemo.count", ctx)).toBe(0)
    expect(resolvePlanField("self.characters.withAura.geo.count", ctx)).toBe(0)
  })

  it("复合附着 113（cryo_dendro = (dendro<<4)|cryo）分别计入 cryo 与 dendro 各一", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605, aura: 113 })] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.characters.withAura.cryo.count", ctx)).toBe(1)
    expect(resolvePlanField("self.characters.withAura.dendro.count", ctx)).toBe(1)
    // 不含的两个元素仍是 0
    expect(resolvePlanField("self.characters.withAura.pyro.count", ctx)).toBe(0)
    expect(resolvePlanField("self.characters.withAura.hydro.count", ctx)).toBe(0)
    // 角色自身的 aura 字段仍如实报 cryo_dendro（单一来源 auraNameOf 不改）
    expect(resolvePlanField("self.active.aura", ctx)).toBe("cryo_dendro")
  })

  it("复合附着 + 单元素混合计数（双附着角色与纯冰角色一起算进 cryo）", () => {
    const ctx = ctxOf(
      side({
        characters: [
          character({ id: -1, defId: 1605, aura: 113 }),
          character({ id: -2, defId: 1606, aura: 1 }),
          character({ id: -3, defId: 1607, aura: 7 }),
          character({ id: -4, defId: 1608, aura: 2 }),
        ],
      }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.characters.withAura.cryo.count", ctx)).toBe(2)   // 113 + 纯冰
    expect(resolvePlanField("self.characters.withAura.dendro.count", ctx)).toBe(2) // 113 + 纯草
    expect(resolvePlanField("self.characters.withAura.hydro.count", ctx)).toBe(1)
  })
})

// ── 组 3：nextActive.* ────────────────────────────────────────────────

describe("V4 字段组 3：(self|opponent).nextActive.(defId|hp|aura|alive)", () => {
  it("白名单接受四个键，拒绝其它键", () => {
    for (const key of ["defId", "hp", "aura", "alive"]) {
      expect(isKnownPlanField(`opponent.nextActive.${key}`)).toBe(true)
      expect(isKnownPlanField(`self.nextActive.${key}`)).toBe(true)
    }
    for (const field of [
      "opponent.nextActive.energy",
      "opponent.nextActive.maxHealth",
      "opponent.next.defId",
      "opponent.nextActive",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })

  it("静态类型：defId/hp 是 number，aura 是 string，alive 是 boolean", () => {
    expect(strictFieldType("opponent.nextActive.defId")).toBe("number")
    expect(strictFieldType("opponent.nextActive.hp")).toBe("number")
    expect(strictFieldType("opponent.nextActive.aura")).toBe("string")
    expect(strictFieldType("opponent.nextActive.alive")).toBe("boolean")
    expect(isBooleanPlanField("opponent.nextActive.alive")).toBe(true)
    expect(isBooleanPlanField("opponent.nextActive.hp")).toBe(false)
  })

  it("顺位 = 出战角色之后的下一个存活角色（跳过阵亡）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({
        active: -11,
        characters: [
          character({ id: -11, defId: 1308 }),
          character({ id: -12, defId: 1315, defeated: true }),
          character({ id: -13, defId: 1205, hp: 6, aura: 3 }),
        ],
      }),
    )
    expect(resolvePlanField("opponent.nextActive.defId", ctx)).toBe(1205)
    expect(resolvePlanField("opponent.nextActive.hp", ctx)).toBe(6)
    expect(resolvePlanField("opponent.nextActive.aura", ctx)).toBe("pyro")
    expect(resolvePlanField("opponent.nextActive.alive", ctx)).toBe(true)
  })

  it("队尾循环回队首（顺位是环，不是线性表）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({
        active: -13,
        characters: [
          character({ id: -11, defId: 1308, hp: 4 }),
          character({ id: -12, defId: 1315, defeated: true }),
          character({ id: -13, defId: 1205 }),
        ],
      }),
    )
    expect(resolvePlanField("opponent.nextActive.defId", ctx)).toBe(1308)
    expect(resolvePlanField("opponent.nextActive.hp", ctx)).toBe(4)
  })

  it("除出战角色外全部阵亡 ⇒ 四个键都是 undefined（不存在「下一名」）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({
        active: -11,
        characters: [
          character({ id: -11, defId: 1308 }),
          character({ id: -12, defId: 1315, defeated: true }),
        ],
      }),
    )
    for (const key of ["defId", "hp", "aura", "alive"]) {
      expect(resolvePlanField(`opponent.nextActive.${key}`, ctx)).toBeUndefined()
    }
  })

  it("只有一名角色（无后台）⇒ undefined", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({ characters: [character({ id: -11, defId: 1308 })] }),
    )
    expect(resolvePlanField("opponent.nextActive.defId", ctx)).toBeUndefined()
  })
})

// ── 组 4：endPhase.ifBothEndNow.* ─────────────────────────────────────

describe("V4 字段组 4：endPhase.ifBothEndNow.*", () => {
  it("白名单：血量字段与支援触发字段接受，拼错拒绝", () => {
    expect(isKnownPlanField("endPhase.ifBothEndNow.opponent.active.projectedHp")).toBe(true)
    expect(isKnownPlanField("endPhase.ifBothEndNow.self.supports.321005.willTrigger")).toBe(true)
    for (const field of [
      "endPhase.ifBothEndNow.self.active.projectedHp",
      "endPhase.ifBothEndNow.opponent.active.projectedHealth",
      "endPhase.ifBothEndNow.opponent.supports.321005.willTrigger",
      "endPhase.ifBothEndNow.self.supports.321005.triggers",
      "endPhase.ifBothEndNow.self.summons.114011.willTrigger",
      "endPhase.opponent.active.projectedHp",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })

  it("静态类型：projectedHp 是 number，willTrigger 是 boolean", () => {
    expect(strictFieldType("endPhase.ifBothEndNow.opponent.active.projectedHp")).toBe("number")
    expect(strictFieldType("endPhase.ifBothEndNow.self.supports.321005.willTrigger")).toBe("boolean")
    expect(isBooleanPlanField("endPhase.ifBothEndNow.self.supports.321005.willTrigger")).toBe(true)
  })

  it("未注入证据源 ⇒ undefined（未知不得当 0），引用它的条件恒假", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], summon: [114011] }),
      side({ characters: [character({ id: -9, defId: 1308, hp: 1 })] }),
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBeUndefined()
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.321005.willTrigger", ctx)).toBeUndefined()
    // 关键：不等于 0 —— 「<= 0」（斩杀闸）在未知时必须判假
    expect(
      evaluateWhenCondition(
        { field: "endPhase.ifBothEndNow.opponent.active.projectedHp", op: "<=", value: 0 },
        ctx,
      ),
    ).toBe(false)
  })

  it("注入真实证据源：奥兹 114011 ⇒ 对手出战角色投影 1 点雷伤", () => {
    const facts = endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION })
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], summon: [114011] }),
      side({ characters: [character({ id: -9, defId: 1308, hp: 1 })] }),
      { endPhaseFacts: facts },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBe(0)
    // 斩杀闸写法（真实数据下必须成立）
    expect(
      evaluateWhenCondition(
        { field: "endPhase.ifBothEndNow.opponent.active.projectedHp", op: "<=", value: 0 },
        ctx,
      ),
    ).toBe(true)
  })

  it("投影弃权（对手有护盾）⇒ undefined，不是「血量不变」的 0 或原血量", () => {
    const facts = endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION })
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], summon: [114011] }),
      side({
        characters: [character({ id: -9, defId: 1308, hp: 3, entities: [{ definitionId: 111, shield: 2 }] })],
      }),
      { endPhaseFacts: facts },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBeUndefined()
  })

  it("willTrigger：支援不在场 ⇒ false（证否）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
      { endPhaseFacts: factsOf({}) },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.321005.willTrigger", ctx)).toBe(false)
  })

  it("willTrigger：定义没有结束阶段触发 ⇒ false（证否）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], support: [321005] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
      { endPhaseFacts: factsOf({ 321005: { kind: "none", why: "no-end-phase-trigger" } }) },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.321005.willTrigger", ctx)).toBe(false)
  })

  it("willTrigger：有结束阶段触发但结算条件不可证 ⇒ undefined（不当成 false）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], support: [322008] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
      { endPhaseFacts: factsOf({ 322008: NONE_USER }) },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.322008.willTrigger", ctx)).toBeUndefined()
    // 真实证据源下立本 322008 同样是 undefined（有结束阶段触发、没有伤害字面量、结算条件靠积累变量）
    const real = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], support: [322008] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
      { endPhaseFacts: endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION }) },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.322008.willTrigger", real)).toBeUndefined()
  })

  it("willTrigger：无条件的结束阶段字面量触发 ⇒ true（证实）", () => {
    const ctx = ctxOf(
      side({ characters: [character({ id: -1, defId: 1605 })], support: [114011] }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
      { endPhaseFacts: factsOf({ 114011: { kind: "damage", damageType: 4, value: 1 } }) },
    )
    expect(resolvePlanField("endPhase.ifBothEndNow.self.supports.114011.willTrigger", ctx)).toBe(true)
  })
})

// ── 跨组纪律 ──────────────────────────────────────────────────────────

describe("V4 字段组的跨组纪律", () => {
  it("V4 组不是序列设施 ⇒ `--sequence-fields off` 不拒收它们", () => {
    const fields = [
      "self.active.frozen",
      "self.active.canAct",
      "self.characters.withAura.cryo.count",
      "opponent.nextActive.defId",
      "endPhase.ifBothEndNow.opponent.active.projectedHp",
    ]
    for (const field of fields) {
      expect(isSequencePlanField(field)).toBe(false)
      expect(isKnownPlanField(field, { sequenceFields: false })).toBe(true)
    }
    // 对照组：真正的序列设施字段仍被整批拒收（口径未被这次扩展稀释）
    expect(isKnownPlanField("self.lastActionCase", { sequenceFields: false })).toBe(false)
    expect(isKnownPlanField("plan.flag.x", { sequenceFields: false })).toBe(false)
  })

  it("既有字段的读数逐字节不变（回归：alive / aura / hp / satied）", () => {
    const ctx = ctxOf(
      side({
        characters: [
          character({
            id: -1, defId: 1605, hp: 7, aura: 3, tags: 0b100,
            entities: [{ definitionId: 303300 }],
          }),
        ],
      }),
      side({ characters: [character({ id: -9, defId: 1308 })] }),
    )
    expect(resolvePlanField("self.active.hp", ctx)).toBe(7)
    expect(resolvePlanField("self.active.aura", ctx)).toBe("pyro")
    expect(resolvePlanField("self.active.alive", ctx)).toBe(true)
    expect(resolvePlanField("self.active.satied", ctx)).toBe(true)
    expect(resolvePlanField("self.active.defId", ctx)).toBe(1605)
    // 1605 的元素位（defId 百位 6）= geo；字段语义「元素编码」本身不变
    expect(resolvePlanField("self.active.element", ctx)).toBe("geo")
  })
})

describe("V4 精度契约：引擎快照（精确）vs 静态证据臂（上界）", () => {
  const baseCtx = (extra: Partial<PlanFieldContext>) => ctxOf(
    side({ characters: [character({ id: -1, defId: 1605 })], summon: [114011] }),
    side({ characters: [character({ id: -9, defId: 1308, hp: 3 })] }),
    extra,
  )

  it("引擎快照 projected ⇒ projectedHp 取快照值，且 projectedHpIsExact = true", () => {
    const ctx = baseCtx({
      endPhaseSnapshot: { status: "projected", opponentActiveProjectedHp: 1, supportFired: [] },
    })
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBe(1)
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHpIsExact", ctx)).toBe(true)
  })

  it("静态证据臂 projected ⇒ projectedHpIsExact = false（上界，不是精确值）", () => {
    const ctx = baseCtx({ endPhaseFacts: endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION }) })
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBe(2)
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHpIsExact", ctx)).toBe(false)
  })

  it("引擎快照 unknown ⇒ 两个字段都是 undefined（不回落静态臂、不当 0）", () => {
    const ctx = baseCtx({
      endPhaseSnapshot: { status: "unknown", reason: "non-action-rpc:rerollDice" },
      endPhaseFacts: endPhaseFactsOf(data, { gameVersion: CURRENT_VERSION }),
    })
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBeUndefined()
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHpIsExact", ctx)).toBeUndefined()
  })

  it("全无注入（旧语料回放）⇒ 两个字段都是 undefined", () => {
    const ctx = baseCtx({})
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHp", ctx)).toBeUndefined()
    expect(resolvePlanField("endPhase.ifBothEndNow.opponent.active.projectedHpIsExact", ctx)).toBeUndefined()
  })

  it("白名单与布尔位：projectedHpIsExact 是已知布尔字段", () => {
    const field = "endPhase.ifBothEndNow.opponent.active.projectedHpIsExact"
    expect(isKnownPlanField(field)).toBe(true)
    expect(isBooleanPlanField(field)).toBe(true)
    expect(strictFieldType(field)).toBe("boolean")
    expect(isKnownPlanField("endPhase.ifBothEndNow.opponent.active.projectedHpExact")).toBe(false)
  })
})
