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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * deck-detail 渲染单测：技能行带 `#<skill defId>`（同类型多变体各自指名），
 * 名字对不上时退化渲染不误配（纯函数，零网络）；结构化标记（数据派生）与
 * `skillIdsByCore` 的 core 顶层技能过滤（同名被动/子技能不得顶替真技能）。
 */

import { describe, expect, it } from "vitest"
import getData from "@gi-tcg/data"
import type { GameData } from "@gi-tcg/core"
import { buildCardFaceTable } from "../card-face-table.js"
import {
  cardMarkers,
  characterMarkers,
  preparedNotes,
  renderDeckDetail,
  skillIdsByCore,
  skillMarkers,
  type DeckDetailContext,
  type SkillFaceLike,
  type SkillFaceLookup,
} from "./deck-detail.js"

const gameData = { entities: new Map() } as unknown as GameData

function nahidaCtx(): DeckDetailContext {
  return {
    characterFullInfo: [{
      id: 1703,
      name: "纳西妲",
      elements: ["dendro"],
      weapon: "catalyst",
      nations: ["sumeru"],
      hp: 10,
      maxEnergy: 3,
      skills: [
        { name: "行相", type: "普通攻击", description: "造成1点草元素伤害。", playCost: [{ type: "GCG_COST_DICE_DENDRO", count: 1 }, { type: "GCG_COST_DICE_VOID", count: 2 }], hidden: false },
        { name: "所闻遍计", type: "元素战技", description: "造成2点草元素伤害。", playCost: [{ type: "GCG_COST_DICE_DENDRO", count: 3 }], hidden: false },
        { name: "所闻遍计·真如", type: "元素战技", description: "造成3点草元素伤害。", playCost: [{ type: "GCG_COST_DICE_DENDRO", count: 5 }], hidden: false },
      ],
    }],
    cards: [],
    entityDescriptions: new Map(),
    generatedHandCardDescriptions: new Map(),
  }
}

const SKILL_IDS = new Map<string, number>([
  ["行相", 17031],
  ["所闻遍计", 17032],
  ["所闻遍计·真如", 17033],
])

describe("renderDeckDetail", () => {
  it("renders conditional and alternative literal damage as a range in the author's actual table", () => {
    const face = { get: (id: number) => id === 17031 ? { damage: [{ type: 'Physical', value: 3 }, { type: 'Physical', value: 2 }], damageMax: 3, damageGuaranteed: 2 } : { damage: [{ type: 'Pyro', value: 1 }], damageGuaranteed: 0 } }
    const out = renderDeckDetail(nahidaCtx(), gameData, () => SKILL_IDS, true, face)
    expect(out).toContain('base dmg 2–3 physical (conditional literal damage, not additive; see card text)')
    expect(out).toContain('base dmg 0–1 pyro (conditional literal damage, not additive; see card text)')
    expect(out).not.toContain('3 physical + 2 physical')
  })
  it("技能行渲染 `#<defId>`：同类型多变体各自指名", () => {
    const out = renderDeckDetail(nahidaCtx(), gameData, () => SKILL_IDS)
    expect(out).toContain('    - normal_attack #17031 "行相" cost 1dendro+2void:')
    expect(out).toContain('    - elemental_skill #17032 "所闻遍计" cost 3dendro:')
    expect(out).toContain('    - elemental_skill #17033 "所闻遍计·真如" cost 5dendro:')
  })

  it("名字对不上（id 表缺项）时退化渲染不带 id，不误配", () => {
    const out = renderDeckDetail(nahidaCtx(), gameData, () => new Map([["行相", 17031]]))
    expect(out).toContain('    - elemental_skill "所闻遍计" cost 3dendro:')
    expect(out).not.toContain("#17032")
    expect(out).not.toContain("#17033")
  })

  it("markers=false 时与旧版逐字节一致（无任何标记段）", () => {
    const out = renderDeckDetail(nahidaCtx(), gameData, () => SKILL_IDS, false)
    expect(out).not.toMatch(/ \[/)
  })
})

describe("skillIdsByCore（core 顶层技能过滤）", () => {
  // 莱欧斯利：资产里 11116（被动）与真爆发 11113 同名「黑金狼噬」；core 顶层只有 11113
  const lesleyAssets = [
    { id: 11111, name: "迅烈倾霜拳", type: "GCG_SKILL_TAG_A" },
    { id: 11112, name: "冰牙突驰", type: "GCG_SKILL_TAG_E" },
    { id: 11113, name: "黑金狼噬", type: "GCG_SKILL_TAG_Q" },
    { id: 11116, name: "黑金狼噬", type: "GCG_SKILL_TAG_PASSIVE" },
  ]
  it("同名被动条目不得顶替真技能（core 过滤挡掉 11116）", () => {
    const map = skillIdsByCore([11111, 11112, 11113, "11116.01", "11116.02"], lesleyAssets)
    expect(map.get("黑金狼噬")).toBe(11113)
  })

  it("同 tag 同名子技能被 core 过滤（夏沃蕾 13132 保留、13135 丢弃）", () => {
    const map = skillIdsByCore(
      [13131, 13132, 13133, "13134.01", "13135.01"],
      [
        { id: 13131, name: "线列枪刺·改" },
        { id: 13132, name: "近迫式急促拦射" },
        { id: 13135, name: "近迫式急促拦射" },
      ],
    )
    expect(map.get("近迫式急促拦射")).toBe(13132)
  })

  it("core 表为空 ⇒ 空映射（退化不带 id，不误配）", () => {
    expect(skillIdsByCore([], lesleyAssets).size).toBe(0)
  })
})

describe("数据派生标记", () => {
  const markerData = {
    characters: new Map([
      [1305, { tags: ["pyro", "bow", "inazuma"], specialEnergy: null }],
      [9001, { tags: ["pyro"], specialEnergy: { variableName: "nightsoul", slotSize: 2 } }],
    ]),
    entities: new Map([
      [312004, { tags: ["artifact"], varConfigs: { usage: { initialValue: 3 } }, disableTuning: false }],
      [322005, {
        tags: ["ally"],
        disposeWhenUsageIsZero: true,
        disposeOnMasterDefeated: true,
        varConfigs: { usage: { initialValue: 1 }, usagePerRound: { initialValue: 1 } },
      }],
      [321017, { tags: ["place"], disposeWhenUsageIsZero: true, varConfigs: { usage: { initialValue: 3 }, usagePerRound: { initialValue: 1 } } }],
    ]),
  } as unknown as GameData

  it("角色标记：core tag 词表 + specialEnergy（非空才标注）", () => {
    expect(characterMarkers(markerData, 1305)).toEqual(["tags: pyro/bow/inazuma"])
    expect(characterMarkers(markerData, 9001)).toEqual(["tags: pyro", "special energy: nightsoul (2/slot)"])
  })

  it("卡牌标记：每回合上限与随宿主弃置（旧口径漏掉的两类）", () => {
    expect(cardMarkers(markerData, 312004)).toEqual(["fast action", "usage 3"])
    expect(cardMarkers(markerData, 322005)).toEqual([
      "fast action",
      "usage 1 · removed when it reaches 0",
      "at most 1/round",
      "discarded when the holder is defeated",
    ])
    expect(cardMarkers(markerData, 321017)).toEqual([
      "fast action",
      "usage 3 · removed when it reaches 0",
      "at most 1/round",
    ])
  })

  it("fast/slow 判据：引擎 playCard 技能 shouldFast 优先、实体 tags 兜底（天赋牌标反修复）", () => {
    const data = {
      entities: new Map<number, unknown>([
        // 213051 长野原龙势流星群：v4.8.0 真值 tags=["talent"]（card.ts 的 equipment() 未继承
        // CardBuilder 的 _tags），而同实体的 playCard 技能 shouldFast=false（卡面写「战斗行动：」）
        [213051, { tags: ["talent"], varConfigs: {}, skills: [{ skillType: "playCard", initiativeSkillConfig: { shouldFast: false } }] }],
        // 反向钉子：event 332025（野猪公主）shouldFast=true ⇒ 仍是 fast action（不受修复影响）
        [332025, { tags: [], varConfigs: {}, skills: [{ skillType: "playCard", initiativeSkillConfig: { shouldFast: true } }] }],
        // 同为 talent 标签但 shouldFast=true（222031 暗流涌动）⇒ 不得被一刀切成 slow
        [222031, { tags: ["talent"], varConfigs: {}, skills: [{ skillType: "playCard", initiativeSkillConfig: { shouldFast: true } }] }],
      ]),
    } as unknown as GameData
    expect(cardMarkers(data, 213051)).toEqual(["slow · combat action"])
    expect(cardMarkers(data, 332025)).toEqual(["fast action"])
    expect(cardMarkers(data, 222031)).toEqual(["fast action"])
  })

  it("fast/slow 退化：shouldFast 取不到（测试桩/结构子集）⇒ 回落 tags 判据，逐字节不变", () => {
    const data = {
      entities: new Map<number, unknown>([
        [9001, { tags: ["action"], varConfigs: {} }],
        [9002, { tags: ["talent"], varConfigs: {} }],
        // 非 playCard 技能（skillType 缺失/其他）⇒ 不参与判据
        [9003, { tags: ["talent"], varConfigs: {}, skills: [{ skillType: null }, { skillType: "passive" }] }],
      ]),
    } as unknown as GameData
    expect(cardMarkers(data, 9001)).toEqual(["slow · combat action"])
    expect(cardMarkers(data, 9002)).toEqual(["fast action"])
    expect(cardMarkers(data, 9003)).toEqual(["fast action"])
  })

  it("fast/slow 真实引擎数据（v4.8.0 entities）：213051 ⇒ slow，332025 ⇒ fast", () => {
    const real = getData("v4.8.0") as unknown as GameData
    expect(cardMarkers(real, 213051)).toContain("slow · combat action")
    expect(cardMarkers(real, 332025)).toContain("fast action")
  })

  it("技能标记：无卡面表时只有能量/隐藏标记；给表后补基础伤害", () => {
    const data = {
      characters: new Map([
        [1305, {
          skills: [
            { id: 13051, skillType: "normal", initiativeSkillConfig: { gainEnergy: true } },
            { id: 13052, skillType: "elemental", initiativeSkillConfig: { gainEnergy: false } },
          ],
        }],
      ]),
    } as unknown as GameData
    expect(skillMarkers(data, 1305, 13051)).toEqual(["energy +1"])
    expect(skillMarkers(data, 1305, 13052)).toEqual(["energy +0 · this skill grants no energy"])
    const face: SkillFaceLookup = {
      get: (id) => (id === 13051
        ? { damage: [{ type: "Physical", value: 2 }], heal: [], dynamic: false }
        : id === 13052
          ? { damage: [], heal: [], dynamic: false }
          : undefined),
    }
    expect(skillMarkers(data, 1305, 13051, face)).toEqual(["energy +1", "base dmg 2 physical"])
    expect(skillMarkers(data, 1305, 13052, face)).toEqual([
      "energy +0 · this skill grants no energy",
      "no direct damage · utility only",
    ])
    expect(skillMarkers(data, 1305, 13052, { get: () => ({ damage: [], heal: [], dynamic: true }) }))
      .toEqual(["energy +0 · this skill grants no energy", "base dmg dynamic · not statically known"])
  })

  it("缺数据 ⇒ 空标记（渲染逐字节退化）", () => {
    const empty = { entities: new Map() } as unknown as GameData
    expect(cardMarkers(empty, 312004)).toEqual([])
    expect(characterMarkers(empty, 1305)).toEqual([])
    expect(skillMarkers(empty, 1305, 13051)).toEqual([])
    expect(skillMarkers(undefined, 1305, 13051)).toEqual([])
  })
})

// ── P2-4：伤害标记覆盖卡牌行（Tier 0 直伤/治疗、Tier 1 召唤物）────
describe("卡牌行伤害标记（P2-4）", () => {
  /** 实体侧数据（tag/usage 仍走 gameData；卡面事实走 lookup） */
  const p24Data = {
    entities: new Map<number, unknown>([
      [321034, { tags: [], varConfigs: {} }],
      [332028, { tags: [], varConfigs: {} }],
      [333001, { tags: [], varConfigs: {} }],
      [333003, { tags: [], varConfigs: {} }],
      [311303, { tags: ["weapon"], varConfigs: {} }],
      [114011, { name: "奥兹", tags: [], varConfigs: {} }],
      [555001, { tags: [], varConfigs: {} }],
    ]),
  } as unknown as GameData

  const faces: Record<number, SkillFaceLike> = {
    332028: { damage: [{ type: "Physical", value: 1 }], heal: [], dynamic: false },
    333001: { damage: [], heal: [2], dynamic: false },
    333003: { damage: [], heal: [], dynamic: true },
    // 纯辅助装备（312101 破冰踏雪的回音一类）：无字面量伤害、无 dynamic
    311303: { damage: [], heal: [], dynamic: false },
    321034: { damage: [], heal: [], dynamic: false },
  }
  const summonFaces: Record<number, SkillFaceLike> = {
    301041: { damage: [{ type: "Piercing", value: 2, endPhase: true }], heal: [], dynamic: false, usage: 3 },
    114011: { damage: [{ type: "Electro", value: 1, endPhase: true }], heal: [], dynamic: false, usage: 2 },
    114012: { damage: [{ type: "Electro", value: 1, endPhase: true }, { type: "Electro", value: 2 }], heal: [], dynamic: false, usage: 2 },
  }
  const lookup: SkillFaceLookup = {
    get: (id) => faces[id],
    summonFaceOf: (id) => summonFaces[id],
    resolveSummonHandles: (id) =>
      id === 321034 ? [{ handle: "TideTurningSacredLord", defId: 301041 }]
        : id === 14012 ? [{ handle: "Oz01", defId: 114012 }, { handle: "Oz", defId: 114011 }]
          : id === 22012 ? [{ handle: "target" }]
            : [],
  }

  it("Tier 0：卡牌自身的字面量伤害/治疗（旧口径只标技能行）", () => {
    expect(cardMarkers(p24Data, 332028, lookup)).toEqual(["fast action", "base dmg 1 physical"])
    expect(cardMarkers(p24Data, 333001, lookup)).toEqual(["fast action", "heal 2"])
    expect(cardMarkers(p24Data, 333003, lookup)).toEqual(["fast action", "base dmg dynamic · not statically known"])
  })

  it("纯辅助装备（无字面量伤害、无 dynamic）⇒ 不出任何伤害标记（Tier 2 已按裁定删除）", () => {
    const out = cardMarkers(p24Data, 311303, lookup)
    expect(out).toEqual(["fast action"])
    expect(out.join(" · ")).not.toContain("utility only")
    expect(out.join(" · ")).not.toContain("attachment")
  })

  it("dynamic 装备（狼的末路一类）⇒ 只由 Tier 0 如实覆盖 dynamic，不另标附属", () => {
    const dynamicWeapon: SkillFaceLookup = { ...lookup, get: () => ({ damage: [], heal: [], dynamic: true }) }
    expect(cardMarkers(p24Data, 311303, dynamicWeapon)).toEqual(["fast action", "base dmg dynamic · not statically known"])
  })

  it("有字面量伤害的装备牌 ⇒ 只标伤害（Tier 0 口径与卡牌类别无关）", () => {
    const withDamage: SkillFaceLookup = { ...lookup, get: () => ({ damage: [{ type: "Physical", value: 2 }], heal: [], dynamic: false }) }
    expect(cardMarkers(p24Data, 311303, withDamage)).toEqual(["fast action", "base dmg 2 physical"])
  })

  it("Tier 1：卡牌行标召唤物（逐次触发伤害 + usage，绝不加总）", () => {
    expect(cardMarkers(p24Data, 321034, lookup)).toEqual([
      "fast action",
      "summons: TideTurningSacredLord [end-phase 2 piercing · usage 3]",
    ])
  })

  it("Tier 1：技能行同口径（菲谢尔 14012 的两个句柄各自一支）", () => {
    const marks = skillMarkers(p24Data, 1401, 14012, lookup)
    expect(marks).toEqual([
      "summons: Oz01 [1 electro + 2 electro · usage 2]",
      "summons: 奥兹 [end-phase 1 electro · usage 2]",
    ])
    // 两段字面量伤害是**两次触发**（结束阶段 1 + 响应式 2），不得加总成 3
    expect(marks[0]).toContain("1 electro + 2 electro")
    expect(marks[0]).not.toContain("3 electro")
  })

  it("Tier 1：mixed 时序 ⇒ 不加 end-phase 前缀（静态不可分，宁可少说不误标）", () => {
    const mixed = skillMarkers(p24Data, 1401, 14012, lookup)[0]
    expect(mixed).toContain("[1 electro + 2 electro")
    expect(mixed).not.toContain("end-phase")
  })

  it("句柄解析不出召唤物 ⇒ 不渲染（闭包内变量不是实体名），也不抛错", () => {
    expect(skillMarkers(undefined, 2201, 22012, lookup)).toEqual([])
    expect(cardMarkers(p24Data, 555001, lookup)).toEqual(["fast action"])
  })

  it("召唤物 def 查不到卡面 ⇒ 只写句柄名（无中括号标记）", () => {
    const nameOnly: SkillFaceLookup = {
      get: () => undefined,
      summonFaceOf: () => undefined,
      resolveSummonHandles: (id) => (id === 555001 ? [{ handle: "GhostSummon", defId: 777777 }] : []),
    }
    expect(cardMarkers(p24Data, 555001, nameOnly)).toEqual(["fast action", "summons: GhostSummon"])
  })

  it("无卡面表 ⇒ 与旧版逐字节相同（cardMarkers 的第三参可省）", () => {
    for (const id of [321034, 332028, 333001, 333003, 311303, 555001]) {
      expect(cardMarkers(p24Data, id)).toEqual(cardMarkers(p24Data, id, undefined))
      expect(cardMarkers(p24Data, id)).toEqual(cardMarkers(p24Data, id, { get: () => undefined }))
    }
  })
})

describe("renderDeckDetail × 卡面表（P2-4 透传）", () => {
  const data = {
    entities: new Map<number, unknown>([
      [321034, { tags: [], varConfigs: {} }],
      [332028, { tags: [], varConfigs: {} }],
      [311303, { tags: ["weapon"], varConfigs: {} }],
      [312101, { tags: ["artifact"], varConfigs: {} }],
    ]),
    characters: new Map<number, unknown>([
      [1401, { skills: [{ id: 14012, skillType: "elemental", initiativeSkillConfig: { gainEnergy: true } }] }],
    ]),
  } as unknown as GameData

  function ctx(): DeckDetailContext {
    return {
      characterFullInfo: [{
        id: 1401,
        name: "菲谢尔",
        elements: ["electro"],
        weapon: "bow",
        nations: ["mondstadt"],
        hp: 10,
        maxEnergy: 3,
        skills: [
          { name: "夜巡影翼", type: "元素战技", description: "造成1点雷元素伤害，召唤奥兹。", playCost: [{ type: "GCG_COST_DICE_ELECTRO", count: 3 }], hidden: false },
        ],
      }],
      cards: [
        { id: 321034, name: "天蛇船", type: "event", subtype: "other", tags: [], playCost: [], description: "召唤回天的圣主。" },
        { id: 332028, name: "机械装配线", type: "event", subtype: "other", tags: [], playCost: [], description: "造成1点物理伤害。" },
        { id: 311303, name: "狼的末路", type: "equipment", subtype: "weapon", tags: [], playCost: [], description: "装备。" },
        { id: 312101, name: "破冰踏雪的回音", type: "equipment", subtype: "artifact", tags: [], playCost: [], description: "少花费1个冰元素骰。" },
      ],
      entityDescriptions: new Map(),
      generatedHandCardDescriptions: new Map(),
    } as unknown as DeckDetailContext
  }

  const lookup: SkillFaceLookup = {
    get: (id) => (id === 332028 ? { damage: [{ type: "Physical", value: 1 }], heal: [], dynamic: false }
      // 狼的末路：伤害在触发式效果里 ⇒ dynamic；312101：纯辅助圣遗物 ⇒ 无任何伤害事实
      : id === 311303 ? { damage: [], heal: [], dynamic: true }
        : id === 312101 ? { damage: [], heal: [], dynamic: false }
          : id === 14012 ? { damage: [{ type: "Electro", value: 1 }], heal: [], dynamic: false }
            : undefined),
    summonFaceOf: (id) => (id === 301041
      ? { damage: [{ type: "Piercing", value: 2, endPhase: true }], heal: [], dynamic: false, usage: 3 }
      : id === 114011
        ? { damage: [{ type: "Electro", value: 1, endPhase: true }], heal: [], dynamic: false, usage: 2 }
        : undefined),
    resolveSummonHandles: (id) => (id === 321034 ? [{ handle: "TideTurningSacredLord", defId: 301041 }] : id === 14012 ? [{ handle: "Oz", defId: 114011 }] : []),
  }

  it("技能行/卡牌行按行渲染标记（快照）", () => {
    const out = renderDeckDetail(ctx(), data, () => new Map([["夜巡影翼", 14012]]), true, lookup)
    expect(out).toContain('    - elemental_skill #14012 "夜巡影翼" cost 3electro [energy +1 · base dmg 1 electro · summons: Oz [end-phase 1 electro · usage 2]]: 造成1点雷元素伤害，召唤奥兹。')
    expect(out).toContain("  321034 天蛇船 ×1 | event/other | cost 0 [fast action · summons: TideTurningSacredLord [end-phase 2 piercing · usage 3]]: 召唤回天的圣主。")
    expect(out).toContain("  332028 机械装配线 ×1 | event/other | cost 0 [fast action · base dmg 1 physical]: 造成1点物理伤害。")
    expect(out).toContain("  311303 狼的末路 ×1 | equipment/weapon | cost 0 | tags: weapon [fast action · base dmg dynamic · not statically known]: 装备。")
    // pure support equipment: no damage marker at all
    expect(out).toContain("  312101 破冰踏雪的回音 ×1 | equipment/artifact | cost 0 | tags: artifact [fast action]: 少花费1个冰元素骰。")
  })

  it("markers=off ⇒ 与未注入卡面表逐字节一致（A/B 控制臂不漂移）", () => {
    expect(renderDeckDetail(ctx(), data, () => new Map(), false, lookup))
      .toBe(renderDeckDetail(ctx(), data, () => new Map(), false))
  })

  it("卡面表缺该牌/无句柄 ⇒ 与不给表逐字节一致（数据缺失退化，不抛错）", () => {
    const emptyTable: SkillFaceLookup = { get: () => undefined, summonFaceOf: () => undefined, resolveSummonHandles: () => [] }
    expect(renderDeckDetail(ctx(), data, () => new Map(), true, emptyTable))
      .toBe(renderDeckDetail(ctx(), data, () => new Map(), true))
  })
})

// ── P0-2：卡面资源/战斗/变形事实标记（只用于卡牌行）────────────────────────
describe("卡牌行事实标记（P0-2）", () => {
  const data = {
    entities: new Map<number, unknown>([
      [332004, { tags: [], varConfigs: {} }],
      [322003, { tags: ["ally"], varConfigs: {} }],
      [312101, { tags: ["artifact"], varConfigs: {} }],
      [332028, { tags: [], varConfigs: {} }],
    ]),
  } as unknown as GameData

  /** 全事实面：顺序与 cardFaceFactsMarkers 的冻结序一致 */
  const richFace: SkillFaceLike = {
    damage: [], heal: [], dynamic: false,
    draws: 2, tutorTag: "artifact", createsHandCard: true, producesDice: 2,
    fixesDice: true, convertsDice: true, absorbsDice: true,
    grantsEnergy: 1, drainsEnergy: 1, bonusDamage: 3, reducesDamageTaken: 2,
    shieldPoints: 2, transforms: true, transformsTo: [6301],
  }

  it("标记序：draws / tutors / creates a hand card / dice / roll / energy / dmg / shield / transforms", () => {
    expect(cardMarkers(data, 332004, { get: () => richFace })).toEqual([
      "fast action",
      "draws 2",
      "tutors: artifact",
      "creates a hand card",
      "dice: +2",
      "roll: fixes dice",
      "energy: +1",
      "energy: -1 (opponent)",
      // P1-4：增伤标记带**作用域**（每个伤害实例各结算一次）
      "dmg +3 (per damage instance)",
      "dmg taken -2",
      "shield 2",
      "transforms",
    ])
  })

  it("P1-4：增伤字面量集合 ⇒ `dmg +1 … +3 (per damage instance)`（条件分支不再压成单值）", () => {
    const out = cardMarkers(data, 332004, { get: () => ({ ...richFace, bonusDamage: undefined, bonusDamages: [3, 1, 1] }) })
    expect(out).toContain("dmg +1 … +3 (per damage instance)")
    expect(out.filter((m) => m.includes("per damage instance"))).toHaveLength(1)
  })

  it("P1-4：纯增益源（modifierOnly）⇒ 不出 `base dmg dynamic · not statically known` 伪标记", () => {
    // 狼的末路 311303 的真实形态：只有 `.increaseDamage(...)`、没有任何 damage/heal 调用
    const weaponData = {
      entities: new Map<number, unknown>([[311303, { tags: ["weapon"], varConfigs: {} }]]),
    } as unknown as GameData
    const out = cardMarkers(weaponData, 311303, {
      get: () => ({ damage: [], heal: [], dynamic: true, modifierOnly: true, bonusDamages: [1, 3] }),
    })
    expect(out).toEqual(["fast action", "dmg +1 … +3 (per damage instance)"])
    expect(out.join(" · ")).not.toContain("base dmg")
  })

  it("convertsDice/absorbsDice 有扫描键但不出标记（标记集按 P0-2 规格冻结）", () => {
    const out = cardMarkers(data, 332004, { get: () => ({ ...richFace, convertsDice: true, absorbsDice: true }) })
    expect(out.join(" · ")).not.toContain("convert")
    expect(out.join(" · ")).not.toContain("absorb")
  })

  it("真实卡面（322003 蒂玛乌斯）：draws/tutors 由 card-face-table 落键", () => {
    const table = buildCardFaceTable()
    expect(cardMarkers(data, 322003, table)).toEqual(["fast action", "draws 1", "tutors: artifact"])
  })

  it("真实卡面（332004 运筹帷幄）：draws 2", () => {
    const table = buildCardFaceTable()
    expect(cardMarkers(data, 332004, table)).toEqual(["fast action", "draws 2"])
  })

  it("退化：无新事实的卡/无表/表缺项 ⇒ 与旧版逐字节一致（旧输出原样）", () => {
    // 旧输出（P0-2 之前）：纯辅助圣遗物只有 fast action（无伤害事实也不出新标记）
    expect(cardMarkers(data, 312101, { get: () => ({ damage: [], heal: [], dynamic: false }) })).toEqual(["fast action"])
    expect(cardMarkers(data, 312101, { get: () => ({}) })).toEqual(["fast action"])
    expect(cardMarkers(data, 312101)).toEqual(["fast action"])
    expect(cardMarkers(data, 312101, { get: () => undefined })).toEqual(["fast action"])
    // 有伤害事实的卡：只多不多——旧标记序列（fast action + base dmg）保持不变
    expect(cardMarkers(data, 332028, { get: () => ({ damage: [{ type: "Physical", value: 1 }], heal: [], dynamic: false }) }))
      .toEqual(["fast action", "base dmg 1 physical"])
  })

  it("仅卡牌行：技能行不因 grantsEnergy/draws 等事实出新标记（避免与 energy +1 双标）", () => {
    const skillData = {
      characters: new Map([
        [1305, { skills: [{ id: 13051, skillType: "normal", initiativeSkillConfig: { gainEnergy: true } }] }],
      ]),
    } as unknown as GameData
    const hasFacts: SkillFaceLookup = { get: () => richFace }
    const marks = skillMarkers(skillData, 1305, 13051, hasFacts)
    expect(marks).toContain("energy +1")
    expect(marks.join(" · ")).not.toContain("draws")
    expect(marks.join(" · ")).not.toContain("shield")
    expect(marks.join(" · ")).not.toContain("tutors")
    expect(marks.join(" · ")).not.toContain("transforms")
  })
})

// ── P0-2：角色行夜魂加持标记 ─────────────────────────────────────────────
describe("角色行 nightsoulsBlessing 标记（P0-2）", () => {
  const data = {
    characters: new Map<number, unknown>([
      [1315, {
        tags: ["pyro", "claymore", "natlan"],
        specialEnergy: { variableName: "fightingSpirit", slotSize: 3 },
        associatedNightsoulsBlessing: {
          id: 115131,
          varConfigs: { nightsoul: { recreateBehavior: { type: "append", appendLimit: 2, appendValue: 0 } } },
        },
      }],
      // max 不可得（测试桩 / 旧产物形态）：只标 defId
      [9002, { tags: ["cryo"], specialEnergy: null, associatedNightsoulsBlessing: { id: 115111 } }],
      // 无夜魂：旧形态
      [1305, { tags: ["pyro", "bow", "inazuma"], specialEnergy: null, associatedNightsoulsBlessing: null }],
    ]),
  } as unknown as GameData

  it("玛薇卡 1315（真实形态）：special energy + nightsoulsBlessing + max", () => {
    expect(characterMarkers(data, 1315)).toEqual([
      "tags: pyro/claymore/natlan",
      "special energy: fightingSpirit (3/slot)",
      "nightsoulsBlessing: 115131 (max 2)",
    ])
  })

  it("max 不可得 ⇒ 只标 defId", () => {
    expect(characterMarkers(data, 9002)).toEqual(["tags: cryo", "nightsoulsBlessing: 115111"])
  })

  it("无夜魂角色 ⇒ 与旧版逐字节一致", () => {
    expect(characterMarkers(data, 1305)).toEqual(["tags: pyro/bow/inazuma"])
  })
})

// ── P0-2：实体段 / 生成卡段的 `#<defId>` ────────────────────────────────
describe("实体段/生成卡段带 defId（P0-2）", () => {
  const gameData = { entities: new Map() } as unknown as GameData

  function ctx(): DeckDetailContext {
    return {
      characterFullInfo: [],
      cards: [],
      entityDescriptions: new Map([
        ["回天的圣主", "回天的圣主（召唤物）: 结束阶段：造成2点穿透伤害。"],
        ["奥兹", "奥兹（召唤物）: 结束阶段：造成1点雷元素伤害。"],
      ]),
      generatedHandCardDescriptions: new Map([
        ["青鲤跃水", "青鲤跃水（1水）: 造成2点水元素伤害。"],
      ]),
    }
  }

  it("拿得到 defId ⇒ 名字前加 `#<defId>`；拿不到（歧义/类别不符/缺表）⇒ 旧形态", () => {
    const lookup: SkillFaceLookup = {
      get: () => undefined,
      defIdByName: (name, kinds) =>
        kinds?.includes("summon") && name === "回天的圣主" ? 301041
          : kinds?.includes("card") && name === "青鲤跃水" ? 999001
            : undefined,
    }
    const out = renderDeckDetail(ctx(), gameData, () => new Map(), true, lookup)
    expect(out).toContain("  - #301041 回天的圣主: 回天的圣主（召唤物）: 结束阶段：造成2点穿透伤害。")
    // 「奥兹」是歧义名（114011/114012）——真实表在此返回 undefined
    expect(out).toContain("  - 奥兹: 奥兹（召唤物）: 结束阶段：造成1点雷元素伤害。")
    expect(out).toContain("  - #999001 青鲤跃水: 青鲤跃水（1水）: 造成2点水元素伤害。")
  })

  it("类别收窄：实体段只认实体类，生成卡段只认 card（跨段不误配）", () => {
    const lookup: SkillFaceLookup = {
      get: () => undefined,
      // 「回天的圣主」只按 card 类别可解析 ⇒ 实体段拿不到；「青鲤跃水」只按 summon ⇒ 生成卡段拿不到
      defIdByName: (name, kinds) =>
        kinds?.includes("card") && name === "回天的圣主" ? 301041
          : kinds?.includes("summon") && name === "青鲤跃水" ? 999001
            : undefined,
    }
    const out = renderDeckDetail(ctx(), gameData, () => new Map(), true, lookup)
    expect(out).toContain("  - 回天的圣主: ")
    expect(out).toContain("  - 青鲤跃水: ")
    expect(out).not.toContain("#301041")
    expect(out).not.toContain("#999001")
  })

  it("markers=false ⇒ 两段逐字节退化（A/B 控制臂）", () => {
    const lookup: SkillFaceLookup = { get: () => undefined, defIdByName: () => 301041 }
    const off = renderDeckDetail(ctx(), gameData, () => new Map(), false, lookup)
    expect(off).not.toContain("#301041")
    expect(off).toContain("  - 回天的圣主: 回天的圣主（召唤物）: 结束阶段：造成2点穿透伤害。")
    expect(off).toBe(renderDeckDetail(ctx(), gameData, () => new Map(), false))
  })

  it("表无 defIdByName（测试桩/结构子集）⇒ 与不给表逐字节一致", () => {
    const stub: SkillFaceLookup = { get: () => undefined }
    expect(renderDeckDetail(ctx(), gameData, () => new Map(), true, stub))
      .toBe(renderDeckDetail(ctx(), gameData, () => new Map(), true))
  })

  it("真实卡面表端到端：回天的圣主 301041 命中；歧义名「奥兹」弃键保持旧形态", () => {
    const table = buildCardFaceTable()
    expect(table.defIdByName?.("回天的圣主", ["summon"])).toBe(301041)
    expect(table.defIdByName?.("奥兹", ["summon"])).toBeUndefined()
    const out = renderDeckDetail(ctx(), gameData, () => new Map(), true, table)
    expect(out).toContain("  - #301041 回天的圣主: ")
    expect(out).toContain("  - 奥兹: ")
  })
})

// ── P0-2：准备关系（`.prepared()` 技能的续接事实）─────────────────────────
describe("prepared 注记（P0-2）", () => {
  const gameData = { entities: new Map() } as unknown as GameData

  const lookup: SkillFaceLookup = {
    get: (id) => (id === 15074
      ? { damage: [{ type: "Anemo", value: 2 }], heal: [], dynamic: true, costs: [], prepared: true }
      : id === 22035
        ? { damage: [{ type: "Hydro", value: 1 }], heal: [], dynamic: false, costs: [{ element: "hydro", count: 3 }], prepared: true }
        : undefined),
    preparedSkillIdsOf: (id) => (id === 15072 ? [15074] : id === 22032 ? [22035] : []),
    nameOf: (id) => (id === 15074 ? "风风轮舞踢" : id === 22035 ? "涟锋旋刃" : undefined),
  }

  it("源技能 → 后续技能名/defId/数值/免费/自动结算/不产能量", () => {
    expect(preparedNotes(gameData, 15072, lookup)).toEqual([
      "prepared: 风风轮舞踢 #15074 [base dmg 2 anemo (+ dynamic bonus) · no dice · resolves on this character's next action · no energy]",
    ])
  })

  it("后续技能有骰费 ⇒ 不出 `no dice`；nameOf 缺省 ⇒ 只写 defId", () => {
    expect(preparedNotes(gameData, 22032, lookup)).toEqual([
      "prepared: 涟锋旋刃 #22035 [base dmg 1 hydro · resolves on this character's next action · no energy]",
    ])
    const noName: SkillFaceLookup = { ...lookup, nameOf: () => undefined }
    expect(preparedNotes(gameData, 15072, noName)[0]).toContain("prepared: #15074")
  })

  it("无准备关系 / 无卡面 / 无 preparedSkillIdsOf（测试桩）⇒ 空数组（宁可缺，不可错）", () => {
    expect(preparedNotes(gameData, 15071, lookup)).toEqual([])
    expect(preparedNotes(gameData, undefined, lookup)).toEqual([])
    expect(preparedNotes(gameData, 15072, { get: () => undefined })).toEqual([])
    expect(preparedNotes(gameData, 15072, { get: () => undefined, preparedSkillIdsOf: () => [15074] })).toEqual([])
  })

  it("真实卡面表端到端：15072 → 15074（早柚 E 的两段）", () => {
    const table = buildCardFaceTable()
    expect(table.preparedSkillIdsOf?.(15072)).toEqual([15074])
    expect(table.preparedSkillIdsOf?.(22032)).toEqual([22035])
    expect(table.nameOf?.(15074)).toBe("风风轮舞踢")
    const notes = preparedNotes(gameData, 15072, table)
    expect(notes).toHaveLength(1)
    // The fixed Anemo branch is conditional; the other branch uses a dynamic element.
    expect(notes[0]).toContain("prepared: 风风轮舞踢 #15074 [base dmg 0–2 anemo")
    expect(notes[0]).toContain("other damage or element is dynamic")
    expect(notes[0]).toContain("resolves on this character's next action")
  })

  it("renderDeckDetail：续行缩进在源技能行下方；markers=off ⇒ 不出现", () => {
    const ctx = {
      characterFullInfo: [{
        id: 1507, name: "早柚", elements: ["anemo"], weapon: "claymore", nations: ["inazuma"], hp: 10, maxEnergy: 2,
        skills: [{ name: "呜呼流·风隐急进", type: "元素战技", description: "造成1点风元素伤害。", playCost: [{ type: "GCG_COST_DICE_ANEMO", count: 3 }], hidden: false }],
      }],
      cards: [],
      entityDescriptions: new Map(),
      generatedHandCardDescriptions: new Map(),
    } as unknown as DeckDetailContext
    const data = {
      characters: new Map([[1507, { skills: [{ id: 15072, skillType: "elemental", initiativeSkillConfig: { gainEnergy: true } }] }]]),
    } as unknown as GameData
    const out = renderDeckDetail(ctx, data, () => new Map([["呜呼流·风隐急进", 15072]]), true, lookup)
    expect(out).toContain("      prepared: 风风轮舞踢 #15074 [")
    const off = renderDeckDetail(ctx, data, () => new Map([["呜呼流·风隐急进", 15072]]), false, lookup)
    expect(off).not.toContain("prepared:")
  })
})

// ── B2（2026-09-21）：卡行 `grants status: usage N · lasts N round(s)` ──────────
//
// 取证：`output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md` —— 野猪公主 332025 的
// `usage 2` / `oneDuration()` 写在 `.toCombatStatus(303225)` **之后的状态链**上，卡牌 def
// 自身 `varConfigs` 为空 ⇒ 旧口径只读本卡 def，卡面真值「可用 2 次、持续 1 回合」整条漏渲。
describe("B2：卡行 grants status 标记（本卡链级创建的状态的 usage/lasts）", () => {
  it("真实数据端到端：332025 卡行补 `grants status: usage 2 · lasts 1 round(s)`", () => {
    const table = buildCardFaceTable()
    expect(table.get(332025)?.grantsStatusIds).toEqual([303225])
    const markers = cardMarkers(getData(), 332025, table)
    expect(markers).toContain("grants status: usage 2 · lasts 1 round(s)")
    // 为什么必须读**运行时** varConfigs 而不是卡面表的 `usage` 字段：后者是**块内静态扫描**
    // （`intField(b, /\.usage\((\d+)/)`）⇒ 把 `.toCombatStatus(303225)` 之后的 `.usage(2)`
    // 也算在 332025 头上（此处确为 2），无法区分「卡自身的使用次数」与「它生成的状态的使用
    // 次数」；卡牌 def 的**运行时** `varConfigs` 才是空的（宿主是状态定义 303225）。
    expect(table.get(332025)?.usage).toBe(2)
    // 链级句柄解析：`.toStatus(<id>, target)` 同样入列（332027 的状态无 usage/lasts ⇒ 不渲染）
    expect(table.get(332027)?.grantsStatusIds).toEqual([303227])
    expect(markers.filter((m) => m.startsWith("grants status:"))).toHaveLength(1)
  })

  it("范围闸：全表只有 5 张卡会新增该标记（料理/传说卡的附着状态不补渲）", () => {
    const table = buildCardFaceTable()
    const data = getData()
    const withMarker: number[] = []
    for (const [id] of data.entities) {
      const face = table.get(id)
      if (face?.kind !== "card") continue
      if (cardMarkers(data, id, table).some((m) => m.startsWith("grants status:"))) withMarker.push(id)
    }
    expect(withMarker.sort((a, b) => a - b)).toEqual([331802, 332023, 332025, 332037, 332050])
    // 反向钉子：333001 绝云锅巴（`.toStatus(303301).oneDuration()`，状态带 duration 1）
    // 是「链级创建了带 lasts 的状态」但**产出不挂在状态上**（`increaseDamage` 不是
    // triggerDerived 的产出口）⇒ 不补渲（否则全表 39 张卡都会多一行无信息量的 lasts）。
    expect(table.get(333001)?.grantsStatusIds).toEqual([303301])
    expect(cardMarkers(data, 333001, table).some((m) => m.startsWith("grants status:"))).toBe(false)
  })

  it("退化：无卡面表 / 无 triggerDerived / 状态定义取不到 ⇒ 不渲染（逐字节回旧形态）", () => {
    const data = {
      entities: new Map<number, unknown>([
        [9001, { tags: [], varConfigs: {} }],
        [9002, { tags: [], varConfigs: {} }],
        [9003, { tags: [], varConfigs: { usage: { initialValue: 3 } } }],
      ]),
    } as unknown as GameData
    // 无卡面表 ⇒ 无取数面
    expect(cardMarkers(data, 9001)).toEqual(["fast action"])
    // 有链级状态但缺 triggerDerived（旧形状 / 结构子集）⇒ 不渲染
    expect(cardMarkers(data, 9001, { get: () => ({ grantsStatusIds: [9901] }) })).toEqual(["fast action"])
    // triggerDerived 在、状态 def 不在 gameData.entities ⇒ 取不到就不渲染
    expect(cardMarkers(data, 9002, { get: () => ({ triggerDerived: { dice: true }, grantsStatusIds: [9902] }) }))
      .toEqual(["fast action"])
    // 有自己的 usage ⇒ 不重复渲染该项（同一事实只说一次）；缺 lasts 时仍可补
    const face: SkillFaceLookup = {
      get: (id) => (id === 9003 ? { triggerDerived: { dice: true }, grantsStatusIds: [9904] } : undefined),
    }
    const withStatus = {
      entities: new Map<number, unknown>([
        [9003, { tags: [], varConfigs: { usage: { initialValue: 3 } } }],
        [9904, { varConfigs: { usage: { initialValue: 2 }, duration: { initialValue: 1 } } }],
      ]),
    } as unknown as GameData
    expect(cardMarkers(withStatus, 9003, face)).toEqual(["fast action", "usage 3", "grants status: lasts 1 round(s)"])
  })
})
