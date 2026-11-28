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
import type { GameData } from "@gi-tcg/core"
import type { SourceDamageInfo } from "../../knowledge/character-profiles/source-parser.js"
import {
  MAX_THREAT_ACTIONS,
  reactionBonusOnMainTarget,
  buildThreatProfile,
  resolveThreatField,
  visibleDeductAdjust,
  visibleBonusDamage,
  loadSkillDamageMap,
} from "./threat.js"
import type { CardFaceCostMods, CardFaceDef, CardFaceTable } from "./card-face-table.js"
import { isKnownPlanField, isSequencePlanField, type PbViewState } from "./fields.js"
import { binomialTail, P_ELEMENT_OR_OMNI } from "./dice-prior.js"
import { computeOpponentEstimate, type OpponentEstimateSnapshot } from "./opp-estimate.js"

type PbViewPlayer = PbViewState["player"][number]

// ── 假数据：1602 诺艾尔（geo，出战）/ 1605 一斗（geo，后台） ────────────

const fakeGameData = {
  characters: new Map([
    [1602, {
      id: 1602,
      skills: [
        // 普攻：1 岩 + 2 无色，物理 2
        { id: 16021, skillType: "normal", initiativeSkillConfig: { requiredCost: new Map([[6, 1], [0, 2]]) } },
        // 战技：3 岩，岩伤 3
        { id: 16022, skillType: "elemental", initiativeSkillConfig: { requiredCost: new Map([[6, 3]]) } },
        // 爆发：4 岩 + 2 能量，岩伤 4 + 附加 1
        { id: 16023, skillType: "burst", initiativeSkillConfig: { requiredCost: new Map([[6, 4], [9, 2]]) } },
      ],
    }],
    [1605, {
      id: 1605,
      skills: [
        // 战技：3 岩，岩伤 6（后台高威胁）
        { id: 16052, skillType: "elemental", initiativeSkillConfig: { requiredCost: new Map([[6, 3]]) } },
      ],
    }],
  ]),
} as unknown as GameData

const fakeDamageMap = new Map<number, SourceDamageInfo>([
  [16021, { mainDamageType: 0, mainDamageValue: 2, additionalDamage: [], createsSummon: false, createsStatus: false }],
  [16022, { mainDamageType: 6, mainDamageValue: 3, additionalDamage: [], createsSummon: false, createsStatus: false }],
  [16023, { mainDamageType: 6, mainDamageValue: 4, additionalDamage: [{ type: 0, value: 1 }], createsSummon: false, createsStatus: false }],
  [16052, { mainDamageType: 6, mainDamageValue: 6, additionalDamage: [], createsSummon: false, createsStatus: false }],
])

// ── e2 用假数据：1607 混合费（1 岩 + 2 无色，爆发总费 3 / 元素费 1）────────
// 备来钉「总费门槛随修正下降、元素费要求不动」的口径：diceTotal=2 时
// 基线不可付（3 > 2）⇒ burstP=0；修正 1 后总费门槛 3 ≤ 3 ⇒ 尾概率 0.4375。

const mixedGameData = {
  characters: new Map([
    [1607, {
      id: 1607,
      skills: [
        // 爆发：1 岩 + 2 无色 + 2 能量，岩伤 4
        { id: 16071, skillType: "burst", initiativeSkillConfig: { requiredCost: new Map([[6, 1], [0, 2], [9, 2]]) } },
      ],
    }],
  ]),
} as unknown as GameData

const mixedDamageMap = new Map<number, SourceDamageInfo>([
  [16071, { mainDamageType: 6, mainDamageValue: 4, additionalDamage: [], createsSummon: false, createsStatus: false }],
])

// ── e2 卡面表桩 ────────────────────────────────────────────────────────

interface StubDef {
  deducts?: boolean
  attaches?: boolean
  effectless?: boolean
  /** `.usage(N)` 次数池 */
  usage?: number
  /** P1-6：`.increaseDamage(N)` 字面量上界（非字面量 ⇒ 不落键 ⇒ undefined） */
  bonusDamage?: number
  /** P2-6：卡面字面量伤害段（伤害实例数来源；缺省 = 空段 ⇒ 回落源码伤害表形态） */
  damage?: { type: string; value: number; endPhase?: boolean }[]
}

/**
 * e2 卡面事实表桩：只实现 `get` / `costModsOf` 两个消费面。
 * `withoutCostModsOf = true` 模拟旧形态局部查找面（可选方法整体缺省）——
 * 消费侧必须按「查不到」退化，行为与 e1 旧口径逐字节一致。
 * `withoutBonusDamage = true` 模拟 P1-6 之前的证据面（无 `bonusDamage` 键，
 * 含非字面量 `.increaseDamage(<表达式>)` 的静态不可得形态）——消费侧必须恒 0。
 */
function stubFaceTable(
  defs: ReadonlyMap<number, StubDef>,
  withoutCostModsOf = false,
  withoutBonusDamage = false,
): CardFaceTable {
  const table = {
    gameVersion: "test",
    size: defs.size,
    get: (defId: number): CardFaceDef | undefined => {
      const d = defs.get(defId)
      if (!d) return undefined
      const def: Record<string, unknown> = {
        defId, kind: "card", sourceFile: "test", costs: [], damage: d.damage ?? [], heal: [],
        dynamic: false, skillIds: [], creates: [], tags: [], summonHandles: [],
      }
      if (d.usage !== undefined) def.usage = d.usage
      if (!withoutBonusDamage && d.bonusDamage !== undefined) def.bonusDamage = d.bonusDamage
      return def as unknown as CardFaceDef
    },
    skillsOf: () => [],
    skillOfType: () => undefined,
    baseDamageOf: () => undefined,
    effectOf: () => undefined,
  } as unknown as CardFaceTable
  if (!withoutCostModsOf) {
    table.costModsOf = (defId: number): CardFaceCostMods | undefined => {
      const d = defs.get(defId)
      return d === undefined
        ? undefined
        : { deducts: d.deducts === true, attaches: d.attaches === true, effectless: d.effectless === true }
    }
  }
  return table
}

/** e2 的可见减费源桩：area 决定落在哪个可见实体面；其余字段对齐 pb 真实语义 */
interface StubSource {
  area: "support" | "combatStatus" | "activeEntity"
  defId: number
  /** 可见变量名（材料/进度/层数池）——`.variable()` 默认可见 */
  variableName?: string
  /** core io.ts 自报「本回合限次仍有次数」；真实 pb 恒为布尔（缺省 = 未耗尽形态） */
  hasUsagePerRound?: boolean
}

function stubEntity(s: StubSource, index: number): Record<string, unknown> {
  return {
    id: -300 - index,
    definitionId: s.defId,
    variableName: s.variableName,
    hasUsagePerRound: s.hasUsagePerRound ?? false,
  }
}

function makeSelf(overrides: {
  activeHp?: number
  activeAura?: number
  activeShield?: number
  combatShield?: number
}): PbViewPlayer {
  return {
    activeCharacterId: -100,
    character: [
      {
        id: -100,
        definitionId: 1701,
        health: overrides.activeHp ?? 10,
        energy: 0,
        maxEnergy: 2,
        aura: overrides.activeAura ?? 0,
        defeated: false,
        entity: overrides.activeShield
          ? [{ id: -1, definitionId: 301001, shield: overrides.activeShield }]
          : [],
      },
    ],
    combatStatus: overrides.combatShield
      ? [{ id: -2, definitionId: 301011, shield: overrides.combatShield }]
      : [],
    dice: [],
    handCard: [],
    summon: [],
    support: [],
    declaredEnd: false,
  } as unknown as PbViewPlayer
}

function makeOpponent(overrides: {
  activeEnergy?: number
  activeDefId?: number
  diceTotal?: number
  benchedAlive?: boolean
  /** e2：对手可见板面实体（支援 / 战斗状态 / 出战角色附着实体） */
  visibleSources?: StubSource[]
  /** e2：阵亡角色身上的附着实体（不应计入来源面） */
  defeatedEntityDefIds?: number[]
}): PbViewPlayer {
  const sources = overrides.visibleSources ?? []
  const support = sources.filter((s) => s.area === "support").map(stubEntity)
  const combatStatus = sources.filter((s) => s.area === "combatStatus").map(stubEntity)
  const activeEntity = sources.filter((s) => s.area === "activeEntity").map(stubEntity)
  return {
    activeCharacterId: -200,
    character: [
      {
        id: -200,
        definitionId: overrides.activeDefId ?? 1602,
        health: 10,
        energy: overrides.activeEnergy ?? 0,
        maxEnergy: 2,
        aura: 0,
        defeated: false,
        entity: activeEntity,
      },
      {
        id: -201,
        definitionId: 1605,
        health: 10,
        energy: 0,
        maxEnergy: 3,
        aura: 0,
        defeated: !(overrides.benchedAlive ?? true),
        entity: (overrides.defeatedEntityDefIds ?? []).map((defId, i) => stubEntity({ area: "activeEntity", defId }, i)),
      },
    ],
    combatStatus,
    dice: Array(overrides.diceTotal ?? 8).fill(0), // 牌面脱敏
    handCard: [],
    summon: [],
    support,
    declaredEnd: false,
  } as unknown as PbViewPlayer
}

function threat(
  name: string,
  self: PbViewPlayer,
  opponent: PbViewPlayer,
  table?: CardFaceTable,
) {
  return resolveThreatField(name, self, opponent, fakeGameData, fakeDamageMap, table)
}

describe("threat: 反应加成表（转写自 core base/reaction.ts + base/skill.ts）", () => {
  it("融化/蒸发/超载 +2，超导/结晶/绽放等 +1，扩散主目标与无反应 0", () => {
    expect(reactionBonusOnMainTarget(1, 3)).toBe(2) // 火打冰附着：融化
    expect(reactionBonusOnMainTarget(2, 3)).toBe(2) // 火打水附着：蒸发
    expect(reactionBonusOnMainTarget(4, 3)).toBe(2) // 火打雷附着：超载
    expect(reactionBonusOnMainTarget(1, 4)).toBe(1) // 雷打冰附着：超导
    expect(reactionBonusOnMainTarget(2, 6)).toBe(1) // 岩打水附着：结晶
    expect(reactionBonusOnMainTarget(7, 2)).toBe(1) // 水打草附着：绽放
    expect(reactionBonusOnMainTarget(3, 5)).toBe(0) // 风打火附着：扩散主目标不加
    expect(reactionBonusOnMainTarget(0, 3)).toBe(0) // 无附着
    expect(reactionBonusOnMainTarget(3, 0)).toBe(0) // 物理无反应
    expect(reactionBonusOnMainTarget(7, 1)).toBe(0) // 冰打草附着：无反应（冰草共存）
    expect(reactionBonusOnMainTarget(113, 3)).toBe(2) // 火打冰草复合附着：融化
  })
})

describe("threat: buildThreatProfile", () => {
  it("成本拆分为元素/总数/能量，伤害含 additionalDamage 上界", () => {
    const p = buildThreatProfile(fakeGameData, fakeDamageMap, 1602)
    expect(p).toBeDefined()
    const burst = p!.find((s) => s.skillType === "burst")!
    expect(burst.elementDice).toBe(4)
    expect(burst.totalDice).toBe(4)
    expect(burst.energyCost).toBe(2)
    expect(burst.damage).toBe(5) // 4 + 1 附加
    const normal = p!.find((s) => s.skillType === "normal")!
    expect(normal.totalDice).toBe(3) // 1 元素 + 2 无色
    expect(normal.elementDice).toBe(1)
  })

  it("角色不在 GameData 中时返回 undefined", () => {
    expect(buildThreatProfile(fakeGameData, fakeDamageMap, 9999)).toBeUndefined()
  })
})

describe("threat: opp.threat.* 字段求值", () => {
  it("maxDamage：可支付技能中取最大（含反应加成）", () => {
    // 8 骰全可用上界：爆发 5 可付（4 费 + 能量 2）
    expect(threat("maxDamage", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(5)
    // 3 骰：爆发（4 费）付不起，战技 3 为最大
    expect(threat("maxDamage", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 3 }))).toBe(3)
    // 能量不满：爆发被排除
    expect(threat("maxDamage", makeSelf({}), makeOpponent({ activeEnergy: 1, diceTotal: 8 }))).toBe(3)
    // 我方出战带冰附着：岩伤触发结晶 +1
    expect(threat("maxDamage", makeSelf({ activeAura: 1 }), makeOpponent({ activeEnergy: 2, diceTotal: 3 }))).toBe(4)
  })

  it("lethal：maxDamage ≥ HP + 可见护盾（角色实体 + 战斗状态）", () => {
    expect(threat("lethal", makeSelf({ activeHp: 5 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(true)
    expect(threat("lethal", makeSelf({ activeHp: 6 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(false)
    // 护盾计入：5 血 + 1 盾 = 6 > 5 伤害
    expect(threat("lethal", makeSelf({ activeHp: 5, activeShield: 1 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(false)
    // 战斗状态里的护盾（结晶盾）同样计入
    expect(threat("lethal", makeSelf({ activeHp: 5, combatShield: 1 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(false)
  })

  it("burstReady：能量满且骰数够爆发费", () => {
    expect(threat("burstReady", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 4 }))).toBe(true)
    expect(threat("burstReady", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 3 }))).toBe(false)
    expect(threat("burstReady", makeSelf({}), makeOpponent({ activeEnergy: 1, diceTotal: 8 }))).toBe(false)
  })

  it("burstP：骰面隐藏时的支付概率（元素+万能二项尾）", () => {
    // 8 骰付 4 元素费：P(Binom(8, 1/4) >= 4) ≈ 0.114
    expect(threat("burstP", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBeCloseTo(0.114, 2)
    // 4 骰付 4 元素费：全中元素/万能 0.25^4 ≈ 0.004
    expect(threat("burstP", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 4 }))).toBeCloseTo(0.004, 3)
    // 骰数低于总费用或能量不满 → 0
    expect(threat("burstP", makeSelf({}), makeOpponent({ activeEnergy: 2, diceTotal: 3 }))).toBe(0)
    expect(threat("burstP", makeSelf({}), makeOpponent({ activeEnergy: 1, diceTotal: 8 }))).toBe(0)
  })

  it("maxDamageAfterSwitch：切人（1 骰）+ 技能两动上界，取后台最大值", () => {
    // 8 骰 → 预算 7：一斗战技 6 伤可付
    expect(threat("maxDamageAfterSwitch", makeSelf({}), makeOpponent({ activeEnergy: 0, diceTotal: 8 }))).toBe(6)
    // 3 骰 → 预算 2：一斗 3 费战技付不起
    expect(threat("maxDamageAfterSwitch", makeSelf({}), makeOpponent({ activeEnergy: 0, diceTotal: 3 }))).toBe(0)
    // 后台全灭 → 0
    expect(threat("maxDamageAfterSwitch", makeSelf({}), makeOpponent({ activeEnergy: 0, diceTotal: 8, benchedAlive: false }))).toBe(0)
  })

  it("lethalP：达标斩杀技能的骰子支付概率取最大（同 burstP 口径）", () => {
    // hp5：仅爆发 5 伤达标（4 岩费，8 骰）→ P(Binom(8, 1/4) >= 4) ≈ 0.114
    expect(threat("lethalP", makeSelf({ activeHp: 5 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBeCloseTo(0.114, 2)
    // hp3：战技 3 伤也达标（3 岩费 ≈ 0.321），与爆发（≈ 0.114）取最大
    expect(threat("lethalP", makeSelf({ activeHp: 3 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBeCloseTo(0.321, 3)
    // 无达标技能 → 0（不是 undefined）
    expect(threat("lethalP", makeSelf({ activeHp: 10 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(0)
    // 能量不足：爆发被排除，战技 3 < 5 → 0
    expect(threat("lethalP", makeSelf({ activeHp: 5 }), makeOpponent({ activeEnergy: 1, diceTotal: 8 }))).toBe(0)
    // 护盾计入斩杀线：5 血 + 1 盾 = 6 > 爆发 5 → 0
    expect(threat("lethalP", makeSelf({ activeHp: 5, activeShield: 1 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBe(0)
    // 反应加成入斩杀线：hp4 + 冰附着 → 战技 3+结晶1=4 达标
    expect(threat("lethalP", makeSelf({ activeHp: 4, activeAura: 1 }), makeOpponent({ activeEnergy: 2, diceTotal: 8 }))).toBeCloseTo(0.321, 3)
    // 骰数不足总费用 → 0（爆发 4 费 > 3 骰）
    expect(threat("lethalP", makeSelf({ activeHp: 5 }), makeOpponent({ activeEnergy: 2, diceTotal: 3 }))).toBe(0)
  })

  it("降级：伤害表为空时伤害类字段 undefined，费用类字段仍可用", () => {
    const empty = new Map<number, SourceDamageInfo>()
    const self = makeSelf({})
    const opp = makeOpponent({ activeEnergy: 2, diceTotal: 8 })
    expect(resolveThreatField("maxDamage", self, opp, fakeGameData, empty)).toBeUndefined()
    expect(resolveThreatField("lethal", self, opp, fakeGameData, empty)).toBeUndefined()
    expect(resolveThreatField("lethalP", self, opp, fakeGameData, empty)).toBeUndefined()
    expect(resolveThreatField("burstReady", self, opp, fakeGameData, empty)).toBe(true)
    expect(resolveThreatField("burstP", self, opp, fakeGameData, empty)).toBeCloseTo(0.114, 2)
  })

  it("未知字段名与缺失角色 → undefined", () => {
    expect(threat("foo", makeSelf({}), makeOpponent({}))).toBeUndefined()
    const noChar = { ...makeOpponent({}), character: [] } as unknown as PbViewPlayer
    expect(threat("maxDamage", makeSelf({}), noChar)).toBeUndefined()
  })
})

describe("threat: e2 对手可见减费源下界修正（2026-09-19 P4）", () => {
  const table = stubFaceTable(new Map<number, StubDef>([
    [9001, { deducts: true }], // 恒常 deduct 支援
    [9002, { deducts: true, usage: 2 }], // 次数池（`.usage(2)`）
    [9003, { attaches: true }], // 仅附着类修正（非 deduct）
    [9004, { effectless: true }], // 无效化（非 deduct）
    [9005, { deducts: true }], // 第二个恒常源（叠加用）
  ]))

  it("visibleDeductAdjust：可见支援 / 战斗状态 / 出战附着实体各算 1，多源线性叠加", () => {
    expect(visibleDeductAdjust(makeOpponent({}), table)).toBe(0)
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9001 }] }), table,
    )).toBe(1)
    expect(visibleDeductAdjust(makeOpponent({
      visibleSources: [
        { area: "support", defId: 9001 },
        { area: "combatStatus", defId: 9005 },
        { area: "activeEntity", defId: 9001 },
      ],
    }), table)).toBe(3)
  })

  it("条件性 / 非 deduct 源一律不计（次数池 / 可见变量池 / 每回合限次 / attaches-only / effectless）", () => {
    // `.usage(N)` 次数池（打一次少一次）
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9002 }] }), table,
    )).toBe(0)
    // 可见变量池（材料 / 进度 / 层数）——蒂玛乌斯 material、花散里 progress 一类
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9001, variableName: "material" }] }), table,
    )).toBe(0)
    // 每回合限次的正证据（hasUsagePerRound = 本回合仍有次数）
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 9001, hasUsagePerRound: true }] }), table,
    )).toBe(0)
    // attaches-only / effectless（`deducts !== true`）
    expect(visibleDeductAdjust(makeOpponent({
      visibleSources: [{ area: "support", defId: 9003 }, { area: "combatStatus", defId: 9004 }],
    }), table)).toBe(0)
    // 表里查不到的 defId
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 12345 }] }), table,
    )).toBe(0)
    // 阵亡角色的附着实体不进来源面
    expect(visibleDeductAdjust(
      makeOpponent({ benchedAlive: false, defeatedEntityDefIds: [9001] }), table,
    )).toBe(0)
  })

  it("无证据（表桩未实现可选方法 costModsOf）→ 修正恒 0，读数与旧口径逐字段一致", () => {
    const legacy = stubFaceTable(new Map<number, StubDef>([[9001, { deducts: true }]]), true)
    const withSources = makeOpponent({
      activeEnergy: 2, diceTotal: 3, visibleSources: [{ area: "support", defId: 9001 }],
    })
    const without = makeOpponent({ activeEnergy: 2, diceTotal: 3 })
    expect(visibleDeductAdjust(withSources, legacy)).toBe(0)
    for (const name of ["maxDamage", "lethal", "lethalP", "burstReady", "burstP", "maxDamageAfterSwitch"]) {
      expect(threat(name, makeSelf({ activeHp: 5 }), withSources, legacy))
        .toStrictEqual(threat(name, makeSelf({ activeHp: 5 }), without, legacy))
    }
  })

  it("预算 −1：原本差 1 费不可付的爆发翻为可付（burstReady / lethal / maxDamage 上界）", () => {
    const self = makeSelf({ activeHp: 5 })
    const before = makeOpponent({ activeEnergy: 2, diceTotal: 3 })
    const after = makeOpponent({
      activeEnergy: 2, diceTotal: 3, visibleSources: [{ area: "support", defId: 9001 }],
    })
    // 爆发 4 岩费：3 骰基线不可付
    expect(threat("burstReady", self, before, table)).toBe(false)
    expect(threat("burstReady", self, after, table)).toBe(true)
    // maxDamage：3（战技）→ 5（爆发 4 + 附加 1）
    expect(threat("maxDamage", self, before, table)).toBe(3)
    expect(threat("maxDamage", self, after, table)).toBe(5)
    // lethal：5 ≥ 5 血
    expect(threat("lethal", self, before, table)).toBe(false)
    expect(threat("lethal", self, after, table)).toBe(true)
    // maxDamageAfterSwitch：切人后预算 3 - 1 + 1 = 3 ⇒ 一斗战技 6 可付（基线预算 2 不可付）
    const noEnergy = { activeEnergy: 0, diceTotal: 3 }
    expect(threat("maxDamageAfterSwitch", self, makeOpponent(noEnergy), table)).toBe(0)
    expect(threat("maxDamageAfterSwitch", self, makeOpponent({
      ...noEnergy, visibleSources: [{ area: "combatStatus", defId: 9005 }],
    }), table)).toBe(6)
  })

  it("lethalP / burstP：总费门槛随修正下降，元素费要求不动（新可付但元素骰不足仍为 0）", () => {
    // hp2 / 2 骰 / 无能量：普攻 3 费（1 岩 + 2 无色）基线不可付 → 0；
    // 修正后总费 3 ≤ 预算 3 可付，元素费 1 ≤ 2 ⇒ 尾概率 P(Binom(2, 1/4) ≥ 1) = 0.4375
    const self = makeSelf({ activeHp: 2 })
    const before = makeOpponent({ activeEnergy: 0, diceTotal: 2 })
    const after = makeOpponent({
      activeEnergy: 0, diceTotal: 2, visibleSources: [{ area: "support", defId: 9001 }],
    })
    expect(threat("lethalP", self, before, table)).toBe(0)
    expect(threat("lethalP", self, after, table)).toBeCloseTo(0.438, 3)
    // 元素费不下调：爆发 4 岩费 / 3 骰 + 修正后总费门槛已可付，但元素骰需求 4 > 3 → 0
    const self5 = makeSelf({ activeHp: 5 })
    const bossAfter = makeOpponent({
      activeEnergy: 2, diceTotal: 3, visibleSources: [{ area: "support", defId: 9001 }],
    })
    expect(threat("burstP", self5, bossAfter, table)).toBe(0)
    // 混合费（1 岩 + 2 无色，总 3 / 元素 1）：门槛下降本身即可见（2 骰 → 0.4375）
    const mixedBefore = makeOpponent({ activeDefId: 1607, activeEnergy: 2, diceTotal: 2 })
    const mixedAfter = makeOpponent({
      activeDefId: 1607, activeEnergy: 2, diceTotal: 2,
      visibleSources: [{ area: "support", defId: 9001 }],
    })
    expect(resolveThreatField("burstP", makeSelf({}), mixedBefore, mixedGameData, mixedDamageMap, table)).toBe(0)
    expect(resolveThreatField("burstP", makeSelf({}), mixedAfter, mixedGameData, mixedDamageMap, table))
      .toBeCloseTo(0.438, 3)
  })

  it("真实卡面表集成：恒常源计入；每回合限次正证据 / 材料池 / 次数池 / 非减费 defId 不计", async () => {
    const { buildCardFaceTable } = await import("./card-face-table.js")
    const real = buildCardFaceTable()
    // 312101 破冰踏雪的回音（圣遗物，`.usagePerRound(1)` 减冰骰）：pb 报 hasUsagePerRound=false
    // （引擎不区分「无计数器」与「本回合已耗尽」）⇒ 按恒常计入（已知外溢，见 threat.ts 头注 ③）
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 312101 }] }), real,
    )).toBe(1)
    // 同一实体报 true（本回合仍有次数）⇒ 存在每回合限次正证据 ⇒ 不计（方案「每回合 1 次」排除）
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 312101, hasUsagePerRound: true }] }), real,
    )).toBe(0)
    // 322003 蒂玛乌斯（deductAllCost 类）：带可见变量 material（材料池）⇒ 不计
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 322003, variableName: "material" }] }), real,
    )).toBe(0)
    // 111111（莱欧斯利状态，带 `.usage(1)` 次数池）⇒ 不计
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 111111 }] }), real,
    )).toBe(0)
    // 表里查不到的 defId（旧产物/桩 defId）⇒ 不计
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9001 }] }), real,
    )).toBe(0)
  }, 30000)
})

describe("threat: P1-6 对手可见增伤源上界修正（2026-09-19，方向与 e2 相反）", () => {
  const table = stubFaceTable(new Map<number, StubDef>([
    [9101, { bonusDamage: 2 }], // 恒常增伤源（116 草原核同类）
    [9102, { bonusDamage: 1, usage: 2 }], // 次数池源：上界口径**仍计入**
    [9103, {}], // 卡面表命中但块内无 `.increaseDamage` 字面量
    [9104, { bonusDamage: 3 }],
    [9105, { bonusDamage: 1, deducts: true }], // 同时是减费源（两个修正互不干扰）
  ]))

  it("visibleBonusDamage：可见支援 / 战斗状态 / 出战附着实体各按幅度累计，多源线性叠加", () => {
    expect(visibleBonusDamage(makeOpponent({}), table)).toBe(0)
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9101 }] }), table,
    )).toBe(2)
    expect(visibleBonusDamage(makeOpponent({
      visibleSources: [
        { area: "support", defId: 9101 }, // +2
        { area: "combatStatus", defId: 9104 }, // +3
        { area: "activeEntity", defId: 9105 }, // +1
      ],
    }), table)).toBe(6)
    // 同一 defId 两份实体各计一次（两个草原核确实各 +2）
    expect(visibleBonusDamage(makeOpponent({
      visibleSources: [
        { area: "combatStatus", defId: 9101 },
        { area: "support", defId: 9101 },
      ],
    }), table)).toBe(4)
  })

  it("判据与 e2 相反：条件性源（次数池 / 可见变量池 / 每回合限次）一律计入上界", () => {
    // `.usage(N)` 次数池（e2 不计，本项计入）
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "combatStatus", defId: 9102 }] }), table,
    )).toBe(1)
    // 可见变量池（材料 / 进度 / 层数）
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9101, variableName: "layer" }] }), table,
    )).toBe(2)
    // 每回合限次的正证据（hasUsagePerRound = 本回合仍有次数）
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 9101, hasUsagePerRound: true }] }), table,
    )).toBe(2)
    // 对照：同一实体在 e2 一律不计 —— 两个方向的判据是刻意相反的
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "combatStatus", defId: 9102 }] }), table,
    )).toBe(0)
    // 同时是减费源的实体：两个修正各自独立生效
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9105 }] }), table,
    )).toBe(1)
    expect(visibleDeductAdjust(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9105 }] }), table,
    )).toBe(1)
  })

  it("P2-6：增伤按**伤害实例**计入上界（多段技能不再只加一次 bonus）", () => {
    // 16023 卡面两段（4 + 1）⇒ 实例数 2；bonus +2 应各结算一次
    const multi = stubFaceTable(new Map<number, StubDef>([
      [9101, { bonusDamage: 2 }],
      [16023, { damage: [{ type: "Geo", value: 4 }, { type: "Geo", value: 1 }] }],
    ]))
    const self = makeSelf({})
    const opp = makeOpponent({ activeEnergy: 2, diceTotal: 8 })
    // 无增伤源：maxDamage = Σ段 = 5（爆发 4+1 超过战技 3 / 普攻 2）
    expect(threat("maxDamage", self, opp, multi)).toBe(5)
    // 增伤 +2 按 2 个实例各一次 ⇒ 5 + 2×2 = 9（旧口径只加一次 = 7）
    const boosted = makeOpponent({ activeEnergy: 2, diceTotal: 8, visibleSources: [{ area: "support", defId: 9101 }] })
    expect(threat("maxDamage", self, boosted, multi)).toBe(9)
    // lethal / lethalP 与 maxDamage 同 helper，同步抬高
    expect(threat("lethal", makeSelf({ activeHp: 9 }), opp, multi)).toBe(false)
    expect(threat("lethal", makeSelf({ activeHp: 9 }), boosted, multi)).toBe(true)
    // 单段技能（无能量 ⇒ 爆发不可用；战技 16022 一段 3）仍只加一次：3 + 2 = 5
    const noEnergy = makeOpponent({ activeEnergy: 0, diceTotal: 3, visibleSources: [{ area: "support", defId: 9101 }] })
    expect(threat("maxDamage", makeSelf({}), noEnergy, multi)).toBe(5)
  })

  it("无增伤字面量（未落键）/ 未知 defId / 阵亡角色附着一律不计", () => {
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9103 }] }), table,
    )).toBe(0)
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 12345 }] }), table,
    )).toBe(0)
    // 阵亡角色的附着实体已随角色离场
    expect(visibleBonusDamage(
      makeOpponent({ benchedAlive: false, defeatedEntityDefIds: [9104] }), table,
    )).toBe(0)
    // 同一次调用里：阵亡附着剔除、存活角色附着照计
    expect(visibleBonusDamage(makeOpponent({
      visibleSources: [{ area: "activeEntity", defId: 9101 }],
      benchedAlive: false,
      defeatedEntityDefIds: [9104],
    }), table)).toBe(2)
    // 对照：后台角色存活时，其附着实体照计（`defeatedEntityDefIds` 只是「后台身上的实体」）
    expect(visibleBonusDamage(makeOpponent({
      visibleSources: [{ area: "activeEntity", defId: 9101 }],
      defeatedEntityDefIds: [9104],
    }), table)).toBe(5)
  })

  it("无表 / 空表 / 无证据（表桩不含 bonusDamage 键）→ 修正恒 0，读数与旧口径逐字段一致", () => {
    const noEvidence = stubFaceTable(new Map<number, StubDef>([[9101, { bonusDamage: 2 }]]), false, true)
    const empty = stubFaceTable(new Map<number, StubDef>())
    const withSources = makeOpponent({
      activeEnergy: 2, diceTotal: 3, visibleSources: [{ area: "support", defId: 9101 }],
    })
    const without = makeOpponent({ activeEnergy: 2, diceTotal: 3 })
    const self = makeSelf({ activeHp: 5 })
    expect(visibleBonusDamage(withSources, noEvidence)).toBe(0)
    expect(visibleBonusDamage(withSources, empty)).toBe(0)
    for (const t of [noEvidence, empty]) {
      for (const name of ["maxDamage", "lethal", "lethalP", "burstReady", "burstP", "maxDamageAfterSwitch"]) {
        expect(threat(name, self, withSources, t)).toStrictEqual(threat(name, self, without, t))
      }
    }
  })

  it("伤害读数随增伤源抬高：maxDamage / lethal / lethalP / maxDamageAfterSwitch（lethal 翻转）", () => {
    const self = makeSelf({ activeHp: 5 })
    const before = makeOpponent({ activeEnergy: 2, diceTotal: 3 })
    const after = makeOpponent({
      activeEnergy: 2, diceTotal: 3,
      visibleSources: [{ area: "combatStatus", defId: 9101 }], // +2
    })
    // maxDamage：3（战技岩伤 3）→ 5（3 + 2）
    expect(threat("maxDamage", self, before, table)).toBe(3)
    expect(threat("maxDamage", self, after, table)).toBe(5)
    // lethal：3 < 5 → false；3 + 2 ≥ 5 → true（语义变化是预期，见 threat.ts 头注）
    expect(threat("lethal", self, before, table)).toBe(false)
    expect(threat("lethal", self, after, table)).toBe(true)
    // lethalP：达标技能从无到战技（3+2=5）⇒ P(Binom(3, 1/4) ≥ 3) = 0.015625
    expect(threat("lethalP", self, before, table)).toBe(0)
    expect(threat("lethalP", self, after, table)).toBeCloseTo(0.0156, 3)
    // maxDamageAfterSwitch：后台一斗战技 6 → 8（+2；增伤源与谁出战无关）
    const noEnergy = { activeEnergy: 0, diceTotal: 8 }
    expect(threat("maxDamageAfterSwitch", makeSelf({}), makeOpponent(noEnergy), table)).toBe(6)
    expect(threat("maxDamageAfterSwitch", makeSelf({}), makeOpponent({
      ...noEnergy, visibleSources: [{ area: "support", defId: 9101 }],
    }), table)).toBe(8)
  })

  it("支付类字段（burstReady / burstP）不受增伤源影响——修正只作用于伤害读数", () => {
    const self = makeSelf({ activeHp: 5 })
    const before = makeOpponent({ activeEnergy: 2, diceTotal: 8 })
    const after = makeOpponent({
      activeEnergy: 2, diceTotal: 8,
      visibleSources: [{ area: "combatStatus", defId: 9101 }],
    })
    expect(threat("burstReady", self, before, table)).toBe(true)
    expect(threat("burstReady", self, after, table)).toBe(true)
    expect(threat("burstP", self, before, table)).toBeCloseTo(0.114, 2)
    expect(threat("burstP", self, after, table)).toBeCloseTo(0.114, 2)
  })

  it("真实卡面表集成：116 草原核 +2 / 117 激化领域 +1 / 311303 狼的末路 +3 计入；非字面量与未知 defId 不计", async () => {
    const { buildCardFaceTable } = await import("./card-face-table.js")
    const real = buildCardFaceTable()
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "combatStatus", defId: 116 }] }), real,
    )).toBe(2)
    expect(visibleBonusDamage(
      makeOpponent({
        visibleSources: [
          { area: "combatStatus", defId: 116 },
          { area: "combatStatus", defId: 117 },
        ],
      }), real,
    )).toBe(3)
    // 武器（角色附着实体）：狼的末路 311303 条件分支 3/1 ⇒ 取上界 3
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 311303 }] }), real,
    )).toBe(3)
    // 111111 寒烈的惩裁（`.usage(2)` + `.increaseDamage(1)`）：e2 不计、P1-6 计入 ——
    // 同一实体上两个修正方向相反是设计意图（宁高估伤害、不高估资源）
    const wrio = makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 111111 }] })
    expect(visibleBonusDamage(wrio, real)).toBe(1)
    expect(visibleDeductAdjust(wrio, real)).toBe(0)
    // 301206 失冕的宝冠（生效中）：`.increaseDamage(c.getVariable("layer"))` 非字面量 ⇒ 不落键
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "activeEntity", defId: 301206 }] }), real,
    )).toBe(0)
    // 表里查不到的 defId（旧产物 / 桩 defId）
    expect(visibleBonusDamage(
      makeOpponent({ visibleSources: [{ area: "support", defId: 9001 }] }), real,
    )).toBe(0)
    // 端到端：8 骰 / 满能量的爆发上界 5 + 草原核 2 = 7（粗粒度：不区分增伤只对火/雷）
    expect(threat("maxDamage", makeSelf({}), makeOpponent({
      activeEnergy: 2, diceTotal: 8,
      visibleSources: [{ area: "combatStatus", defId: 116 }],
    }), real)).toBe(7)
  }, 30000)
})

describe("threat: 源码伤害表懒加载（真实 @gi-tcg/data 源码）", () => {
  it("能解析出非空伤害表（repo 内运行）", () => {
    const map = loadSkillDamageMap()
    expect(map.size).toBeGreaterThan(100)
    // 抽查：诺艾尔战技 16022 存在且伤害为数字
    const noelle = map.get(16022)
    expect(noelle).toBeDefined()
    expect(typeof noelle!.mainDamageValue).toBe("number")
  })
})

describe("threat: 真实 GameData 集成（回归：skillType 在技能顶层而非 initiativeSkillConfig 内）", () => {
  it("buildThreatProfile 对真实角色产出非空画像，且 burstP 链路可用", async () => {
    const { default: getData } = await import("@gi-tcg/data")
    const gd = getData() as unknown as GameData
    const map = loadSkillDamageMap()
    // 一斗 1605：普攻/战技/爆发三技能都应入画像（roundT2 全零根因的回归钉）
    const p = buildThreatProfile(gd, map, 1605)
    expect(p).toBeDefined()
    expect(p!.length).toBeGreaterThanOrEqual(3)
    expect(p!.some((s) => s.skillType === "burst")).toBe(true)
    // 战技直伤低（真实伤害在召唤物），普攻上界 5：满骰时 maxDamage 应 > 0（回归值 = 0）
    const self = makeSelf({})
    const opp = makeOpponent({ activeDefId: 1605, activeEnergy: 0, diceTotal: 8 })
    expect(resolveThreatField("maxDamage", self, opp, gd, map)).toBeGreaterThan(0)
    // 能量满 + 8 骰：burstReady=true、burstP>0
    const oppFull = makeOpponent({ activeDefId: 1605, activeEnergy: 3, diceTotal: 8 })
    expect(resolveThreatField("burstReady", self, oppFull, gd, map)).toBe(true)
    expect(resolveThreatField("burstP", self, oppFull, gd, map)).toBeGreaterThan(0)
  }, 20000) // 导入完整 data 包 + 全量源码伤害表解析，默认 5s 超时在负载下不够
})

// ── L1-8：多步威胁上界（maxDamageWithinActions.<N>） ────────────────────

/**
 * 多步上界专用假数据：1801（出战，爆发 9 伤 / 4 岩骰 / 2 能量）+ 1802（后台，战技 4 伤 / 3 岩骰）。
 * 用途 = 让"三步上界 > 两步上界"可判：出战角色的高伤爆发只有在「换出去再换回来」后才可达
 * （两步只够一次换人 ⇒ 落点被限在后台角色），这是 N=3 相对 N=2 的唯一新增可达面。
 */
const multistepGameData = {
  characters: new Map([
    [1801, {
      id: 1801,
      skills: [{ id: 18011, skillType: "burst", initiativeSkillConfig: { requiredCost: new Map([[6, 4], [9, 2]]) } }],
    }],
    [1802, {
      id: 1802,
      skills: [{ id: 18021, skillType: "elemental", initiativeSkillConfig: { requiredCost: new Map([[6, 3]]) } }],
    }],
  ]),
} as unknown as GameData

const multistepDamageMap = new Map<number, SourceDamageInfo>([
  [18011, { mainDamageType: 6, mainDamageValue: 9, additionalDamage: [], createsSummon: false, createsStatus: false }],
  [18021, { mainDamageType: 6, mainDamageValue: 4, additionalDamage: [], createsSummon: false, createsStatus: false }],
])

function makeMultistepOpponent(over: {
  diceTotal?: number
  activeEnergy?: number
  benchedAlive?: boolean
}): PbViewPlayer {
  return {
    activeCharacterId: -200,
    character: [
      {
        id: -200, definitionId: 1801, health: 10, energy: over.activeEnergy ?? 2,
        maxEnergy: 2, aura: 0, defeated: false, entity: [],
      },
      {
        id: -201, definitionId: 1802, health: 10, energy: 0,
        maxEnergy: 2, aura: 0, defeated: !(over.benchedAlive ?? true), entity: [],
      },
    ],
    combatStatus: [],
    dice: Array(over.diceTotal ?? 8).fill(0),
    handCard: [],
    summon: [],
    support: [],
    declaredEnd: false,
  } as unknown as PbViewPlayer
}

function within(n: number, self: PbViewPlayer, opponent: PbViewPlayer): number | boolean | undefined {
  return resolveThreatField(`maxDamageWithinActions.${n}`, self, opponent, multistepGameData, multistepDamageMap)
}

describe("threat: L1-8 多步上界 opp.threat.maxDamageWithinActions.<N>", () => {
  it("N=1/N=2 与既有单步/两动字段逐位相等，N=3 放开到全部存活角色", () => {
    const self = makeSelf({})
    const opp = makeOpponent({ activeEnergy: 2, diceTotal: 8 })
    expect(threat("maxDamage", self, opp)).toBe(5)
    expect(threat("maxDamageWithinActions.1", self, opp)).toBe(threat("maxDamage", self, opp))
    expect(threat("maxDamageWithinActions.2", self, opp)).toBe(threat("maxDamageAfterSwitch", self, opp))
    // 三步（换人×2 + 技能）：行动者面 = 全部存活，取 6（后台一斗战技）
    expect(threat("maxDamageWithinActions.3", self, opp)).toBe(6)
    // 出战角色的爆发（9）只有两次换人后才可达 ⇒ 只在 N=3 出现（两步落点被限在后台角色）
    const msSelf = makeSelf({})
    const msOpp = makeMultistepOpponent({})
    expect(within(1, msSelf, msOpp)).toBe(9)
    expect(within(2, msSelf, msOpp)).toBe(4)
    expect(within(3, msSelf, msOpp)).toBe(9)
  })

  it("N=3 的骰预算扣掉两次换人（各 1 骰慢速行动）", () => {
    const self = makeSelf({})
    expect(within(1, self, makeMultistepOpponent({ diceTotal: 5 }))).toBe(9) // 预算 5：爆发 4 费可付
    expect(within(2, self, makeMultistepOpponent({ diceTotal: 5 }))).toBe(4) // 预算 4：后台 3 费战技
    // 预算 3：出战爆发（4 费）付不起，后台 3 费战技仍可付 ⇒ 4（换人成本如实扣减）
    expect(within(3, self, makeMultistepOpponent({ diceTotal: 5 }))).toBe(4)
  })

  it("能量不足 / 后台全灭 / 域外 N / 无伤害数据", () => {
    const self = makeSelf({})
    // 能量不足：爆发被排除 ⇒ N=3 回落到后台战技
    expect(within(3, self, makeMultistepOpponent({ activeEnergy: 0 }))).toBe(4)
    // 后台全灭：N=3 的候选面 = 只剩出战角色（仍可用两次换人换出去再换回来）
    expect(within(3, self, makeMultistepOpponent({ benchedAlive: false }))).toBe(9)
    // 域外 N（白名单已在该通道拒收；求值侧防御性复检）
    expect(within(0, self, makeMultistepOpponent({}))).toBeUndefined()
    expect(within(4, self, makeMultistepOpponent({}))).toBeUndefined()
    expect(threat("maxDamageWithinActions.3.1", self, makeOpponent({}))).toBeUndefined()
    // 伤害表空（静态不可得）⇒ 与 maxDamage / maxDamageAfterSwitch 同口径 undefined
    const empty = new Map<number, SourceDamageInfo>()
    expect(resolveThreatField("maxDamageWithinActions.3", self, makeMultistepOpponent({}), multistepGameData, empty))
      .toBeUndefined()
  })

  it("白名单：N 域 = 1..MAX_THREAT_ACTIONS；新字段不是序列设施（--sequence-fields off 仍可用）", () => {
    expect(MAX_THREAT_ACTIONS).toBe(3)
    for (const n of [1, 2, 3]) {
      expect(isKnownPlanField(`opp.threat.maxDamageWithinActions.${n}`)).toBe(true)
    }
    expect(isKnownPlanField("opp.threat.maxDamageWithinActions.0")).toBe(false)
    expect(isKnownPlanField("opp.threat.maxDamageWithinActions.4")).toBe(false)
    expect(isKnownPlanField("opp.threat.lethalPPost")).toBe(true)
    expect(isKnownPlanField("opp.threat.burstPPost")).toBe(true)
    for (const f of ["opp.threat.lethalPPost", "opp.threat.burstPPost", "opp.threat.maxDamageWithinActions.3"]) {
      expect(isSequencePlanField(f)).toBe(false)
      expect(isKnownPlanField(f, { sequenceFields: false })).toBe(true)
    }
  })
})

// ── L1-8：手牌后验腿（lethalPPost / burstPPost） ────────────────────────

/** 与 threat.ts 的 round3 同口径（千分位取整） */
function r3(p: number): number {
  return Math.round(p * 1000) / 1000
}

/** 桩：改骰/产骰牌 defId（response.diceFix 的候选面） */
const DICE_FIX_ID = 900001
/** 桩：手牌增伤牌 defId（lethalPPost 伤害腿的候选面：牌表 ∩ 卡面 bonusDamage） */
const BOOSTER_ID = 900002

/** opp.estimate 快照桩：走纯函数内核，classify / keyResponse 全注入（离线确定） */
function snapOf(args: {
  deckCards: Array<[number, number]>
  hand: number
  pile: number
  diceFixCards?: number[]
}): OpponentEstimateSnapshot {
  return computeOpponentEstimate({
    deckCards: new Map(args.deckCards),
    revealedCopies: new Map(),
    handCount: args.hand,
    pileCount: args.pile,
    classify: () => null,
    keyResponse: {
      healCards: [],
      diceFixCards: args.diceFixCards ?? [],
      swapCards: [],
      burstEnableCards: [],
    },
  })
}

/** 给对手挂上手牌/牌库**数量**（内容脱敏，威胁族只读长度） */
function withHand(p: PbViewPlayer, hand: number, pile: number): PbViewPlayer {
  return {
    ...(p as unknown as Record<string, unknown>),
    handCard: Array(hand).fill({ definitionId: 0 }),
    pileCard: Array(pile).fill({ definitionId: 0 }),
  } as unknown as PbViewPlayer
}

describe("threat: L1-8 手牌后验腿（lethalPPost / burstPPost）", () => {
  // 手牌 1 张 / 牌库 3 张（未见池 4）；1 副本改骰牌 ⇒ response.diceFix = 0.25
  const oppHand = withHand(makeOpponent({ activeEnergy: 2, diceTotal: 8 }), 1, 3)
  const postDiceFix = snapOf({ deckCards: [[DICE_FIX_ID, 1]], hand: 1, pile: 3, diceFixCards: [DICE_FIX_ID] })
  // 只有增伤牌的牌表（无改骰牌 ⇒ diceFix = 0）
  const postBooster = snapOf({ deckCards: [[BOOSTER_ID, 1]], hand: 1, pile: 3 })

  it("burstPPost：支付腿 = pay ⊕ diceFix = pay + (1−pay)·diceFix（只上调）", () => {
    expect(postDiceFix.response.diceFix).toBe(0.25)
    const self = makeSelf({})
    const base = threat("burstP", self, oppHand) as number
    expect(base).toBeCloseTo(0.114, 2)
    const post = resolveThreatField("burstPPost", self, oppHand, fakeGameData, fakeDamageMap, undefined, postDiceFix) as number
    // 融合用**未取整**的静态支付概率（round3 只在输出端一次）
    const pay = binomialTail(8, P_ELEMENT_OR_OMNI, 4)
    expect(post).toBe(r3(pay + (1 - pay) * 0.25))
    expect(post).toBeGreaterThan(base)
  })

  it("lethalPPost：支付腿同样上调，且不超过 1", () => {
    const self = makeSelf({ activeHp: 5 })
    const base = threat("lethalP", self, oppHand) as number
    expect(base).toBeCloseTo(0.114, 2)
    const post = resolveThreatField("lethalPPost", self, oppHand, fakeGameData, fakeDamageMap, undefined, postDiceFix) as number
    const pay = binomialTail(8, P_ELEMENT_OR_OMNI, 4)
    expect(post).toBe(r3(pay + (1 - pay) * 0.25))
    expect(post).toBeLessThanOrEqual(1)
  })

  it("lethalPPost 伤害腿：静态不达标但「伤害 + 实例数 × 手牌增伤幅度」可达标的技能按后验概率加权计入", () => {
    const self = makeSelf({ activeHp: 6 })
    const table = stubFaceTable(new Map([[BOOSTER_ID, { bonusDamage: 2 }]]))
    // 静态：爆发 5 < 6、战技 3 < 6 ⇒ 0
    expect(resolveThreatField("lethalP", self, oppHand, fakeGameData, fakeDamageMap, table)).toBe(0)
    const post = resolveThreatField("lethalPPost", self, oppHand, fakeGameData, fakeDamageMap, table, postBooster) as number
    // 放宽后爆发 5 + 1 实例 × 2 = 7 ≥ 6 ⇒ 权重 = P(握有增伤牌) = 0.25，支付概率照旧
    expect(post).toBe(r3(0.25 * binomialTail(8, P_ELEMENT_OR_OMNI, 4)))
    expect(post).toBeGreaterThan(0)
  })

  it("lethalPPost 伤害腿按**伤害实例数**放宽（P2-6 同口径）", () => {
    const self = makeSelf({ activeHp: 8 })
    const oneSeg = stubFaceTable(new Map([
      [BOOSTER_ID, { bonusDamage: 2 }],
      [16023, { damage: [{ type: "geo", value: 5 }] }],
    ]))
    const twoSeg = stubFaceTable(new Map([
      [BOOSTER_ID, { bonusDamage: 2 }],
      [16023, { damage: [{ type: "geo", value: 4 }, { type: "geo", value: 1 }] }],
    ]))
    // 单实例：5 + 2 = 7 < 8 ⇒ 不放宽
    expect(resolveThreatField("lethalPPost", self, oppHand, fakeGameData, fakeDamageMap, oneSeg, postBooster)).toBe(0)
    // 双实例：5 + 2×2 = 9 ≥ 8 ⇒ 权重 0.25
    expect(resolveThreatField("lethalPPost", self, oppHand, fakeGameData, fakeDamageMap, twoSeg, postBooster))
      .toBe(r3(0.25 * binomialTail(8, P_ELEMENT_OR_OMNI, 4)))
  })

  it("后验不可得 / 后验腿为 0 ⇒ 新字段**逐位**等于静态值", () => {
    const self = makeSelf({})
    const self5 = makeSelf({ activeHp: 5 })
    // ① 完全没传快照（未注入对手牌表 / 旧语料静态回放）
    expect(resolveThreatField("burstPPost", self, oppHand, fakeGameData, fakeDamageMap))
      .toBe(threat("burstP", self, oppHand))
    expect(resolveThreatField("lethalPPost", self5, oppHand, fakeGameData, fakeDamageMap))
      .toBe(threat("lethalP", self5, oppHand))
    // ② 有快照但后验腿为 0（牌表里没有改骰牌 / 没有增伤牌）
    const postZero = snapOf({ deckCards: [[DICE_FIX_ID, 1]], hand: 1, pile: 3 })
    expect(postZero.response.diceFix).toBe(0)
    expect(resolveThreatField("burstPPost", self, oppHand, fakeGameData, fakeDamageMap, undefined, postZero))
      .toBe(threat("burstP", self, oppHand))
    expect(resolveThreatField("lethalPPost", self5, oppHand, fakeGameData, fakeDamageMap, undefined, postZero))
      .toBe(threat("lethalP", self5, oppHand))
  })

  it("硬闸不被后验解除（能量/总骰数门槛与静态字段逐字相同）", () => {
    const self = makeSelf({})
    const oppSmall = withHand(makeOpponent({ activeEnergy: 2, diceTotal: 3 }), 1, 3)
    expect(threat("burstP", self, oppSmall)).toBe(0)
    expect(resolveThreatField("burstPPost", self, oppSmall, fakeGameData, fakeDamageMap, undefined, postDiceFix)).toBe(0)
    const oppLowEnergy = withHand(makeOpponent({ activeEnergy: 1, diceTotal: 8 }), 1, 3)
    expect(resolveThreatField("burstPPost", self, oppLowEnergy, fakeGameData, fakeDamageMap, undefined, postDiceFix)).toBe(0)
  })

  it("旧字段逐位不受 posterior 入参影响（跨代可比性硬约束）", () => {
    const self = makeSelf({ activeHp: 5 })
    const table = stubFaceTable(new Map([[BOOSTER_ID, { bonusDamage: 2 }]]))
    for (const f of [
      "maxDamage", "lethal", "lethalP", "burstP", "burstReady", "maxDamageAfterSwitch",
      "maxDamageWithinActions.1", "maxDamageWithinActions.2", "maxDamageWithinActions.3",
    ]) {
      expect(resolveThreatField(f, self, oppHand, fakeGameData, fakeDamageMap, table, postDiceFix))
        .toBe(resolveThreatField(f, self, oppHand, fakeGameData, fakeDamageMap, table))
    }
  })

  it("无伤害数据：lethalPPost 与 lethalP 同为 undefined；burstPPost 不看伤害表（与 burstP 同源）", () => {
    const self = makeSelf({})
    const empty = new Map<number, SourceDamageInfo>()
    expect(resolveThreatField("lethalPPost", self, oppHand, fakeGameData, empty, undefined, postDiceFix)).toBeUndefined()
    // burstP 本来就不读伤害表 ⇒ 后验腿照常生效（与静态同值只在后验腿为 0 时）
    const pay = binomialTail(8, P_ELEMENT_OR_OMNI, 4)
    expect(resolveThreatField("burstPPost", self, oppHand, fakeGameData, empty, undefined, postDiceFix))
      .toBe(r3(pay + (1 - pay) * 0.25))
    expect(resolveThreatField("burstPPost", self, oppHand, fakeGameData, empty))
      .toBe(resolveThreatField("burstP", self, oppHand, fakeGameData, empty))
  })
})
