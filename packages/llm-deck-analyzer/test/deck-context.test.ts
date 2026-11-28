// Copyright (C) 2024-2025 Guyutongxue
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

import { afterEach, describe, expect, test, vi } from "vitest"
import { AssetsManager } from "@gi-tcg/assets-manager"
import { createDeckContext } from "../src/deck-context"

/**
 * 回归用例：技能 rawDescription 里的结构化 C 引用（`$[C<id>]`）。
 *
 * 用一份最小的冻结数据在 fetch 层打桩，走真实的 AssetsManager / createDeckContext
 * 代码路径，因此不依赖网络与数据版本。角色、技能、实体文本取自真实数据（CHS），
 * 保证断言的字符串就是线上会出现的字符串。
 */

/** 4.107：流浪者 1506 / 莫娜 1203 / 优菈 1106 */
const DECK_CODE = "AhCQ3QsPACBg9IYPCUBw9ZgPCVCA9r0PDGAg+cIPDJFgAskQDKGQC8oQDLGgDNEQDcAA"

const WINDFAVORED_DESC =
  "所附属角色进行「普通攻击」时：造成的伤害+2；如果敌方存在后台角色，则此技能改为对下一个敌方后台角色造成伤害。\n可用次数：2"
const GRIMHEART_DESC = "所附属角色使用冰潮的涡旋时：移除此状态，使本次伤害+3。"
const FAVONIUS_BLADE_DESC = "优菈使用「普通攻击」或「元素战技」时：此卡牌累积2点「能量层数」，但是优菈不会获得充能。\n结束阶段：弃置此牌，造成4点物理伤害；每有1点「能量层数」，都使此伤害+1。"
const BUBBLE_DESC = "我方造成技能伤害时：移除此状态，使本次伤害加倍。"

const ENTITY_WINDFAVORED = {
  id: 115061,
  type: "GCG_CARD_STATE",
  name: "优风倾姿",
  tags: [],
  rawDescription:
    "<color=#FFFFFFFF>所附属角色进行「普通攻击」时：</color>造成的伤害+2；如果敌方存在后台角色，则此技能改为对下一个敌方后台角色造成伤害。\\n<color=#FFFFFFFF>$[K3]：2</color>",
  description: WINDFAVORED_DESC,
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

const ENTITY_GRIMHEART = {
  id: 111061,
  type: "GCG_CARD_STATE",
  name: "冷酷之心",
  tags: [],
  rawDescription:
    "<color=#FFFFFFFF>所附属角色使用$[S11062]时：</color>移除此状态，使本次伤害+3。",
  description: GRIMHEART_DESC,
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

const ENTITY_FAVONIUS_BLADE = {
  id: 111062,
  type: "GCG_CARD_SUMMON",
  name: "光降之剑",
  tags: [],
  description: FAVONIUS_BLADE_DESC,
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

const ENTITY_BUBBLE = {
  id: 112032,
  type: "GCG_CARD_ONSTAGE",
  name: "泡影",
  tags: [],
  description: BUBBLE_DESC,
  hidden: false,
  remainAfterDie: false,
  buffType: "GCG_STATE_BUFF_HYDRO",
  hintType: "GCG_HINT_VOID",
  category: "entities",
}

/** 仅出现在隐藏被动技能里的状态：用来确认引用来源覆盖全部技能 */
const ENTITY_HIDDEN_ONLY = {
  id: 123456,
  type: "GCG_CARD_STATE",
  name: "隐没之形",
  tags: [],
  description: "隐藏被动技能附属的状态。",
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

/**
 * 同名不同 ID 的两条数据：结构引用指向 500122，名字表里「生命之契」指向 122。
 * 122 的描述更长——如果实现按“描述更长者胜”而不是“结构引用优先”，断言会失败。
 */
const ENTITY_SAME_NAME_STRUCTURAL = {
  id: 500122,
  type: "GCG_CARD_STATE",
  name: "生命之契",
  tags: [],
  description: "结构引用：生命之契的效果说明。",
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

const ENTITY_SAME_NAME_FROM_NAMES_TABLE = {
  id: 122,
  type: "GCG_CARD_STATE",
  name: "生命之契",
  tags: [],
  description:
    "名字表版本：这条更长的说明只是同名的另一条数据，不该顶替结构引用给出的那一份。",
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

/** 有 ID 但没有描述：不能凭空造出一条事实 */
const ENTITY_WITHOUT_DESCRIPTION = {
  id: 778,
  type: "GCG_CARD_STATE",
  name: "空描述状态",
  tags: [],
  description: "",
  hidden: false,
  remainAfterDie: false,
  category: "entities",
}

/** 被 C 引用但类别是行动牌：不是状态/召唤物，必须忽略 */
const CARD_REFERENCED_BY_C_ID = {
  id: 777,
  type: "GCG_CARD_EVENT",
  name: "测试行动牌",
  tags: ["GCG_TAG_NON_DISCOVERABLE"],
  description: "行动牌不是状态，也不是召唤物。",
  category: "action_cards",
}

/** 牌组里真实存在的一张牌：用来触发旧的“描述里出现名字”回退路径 */
const CARD_TRIGGERING_NAME_FALLBACK = {
  id: 312005,
  type: "GCG_CARD_EVENT",
  name: "交给我吧！",
  tags: [],
  description: "抽到此牌后，若「生命之契」或「泡影」在场，则本回合结束阶段各触发一次。",
  category: "action_cards",
}

const CHARACTER_WANDERER = {
  id: 1506,
  shareId: 8,
  name: "流浪者",
  tags: ["GCG_TAG_ELEMENT_ANEMO", "GCG_TAG_WEAPON_CATALYST", "GCG_TAG_NATION_SUMERU"],
  hp: 10,
  maxEnergy: 3,
  category: "characters",
  skills: [
    {
      id: 15061,
      type: "GCG_SKILL_TAG_A",
      name: "普通攻击·行幡鸣弦",
      rawDescription: "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]。",
      description: "造成2点物理伤害。",
      playCost: [{ type: "GCG_COST_DICE_VOID", count: 1 }],
      hidden: false,
    },
    {
      id: 15062,
      type: "GCG_SKILL_TAG_E",
      name: "羽画·风姿华歌",
      rawDescription:
        "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]，本角色附属<color=#FFFFFFFF>$[C115061]</color>。",
      description: "造成2点风元素伤害，本角色附属优风倾姿。",
      playCost: [{ type: "GCG_COST_DICE_ANEMO", count: 3 }],
      hidden: false,
    },
    {
      id: 15063,
      type: "GCG_SKILL_TAG_Q",
      name: "狂言·式乐五番",
      rawDescription:
        "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]；如果角色附属有<color=#FFFFFFFF>$[C115061]</color>，则将其移除并使此伤害+1。",
      description: "造成7点风元素伤害；如果角色附属有优风倾姿，则将其移除并使此伤害+1。",
      playCost: [{ type: "GCG_COST_DICE_ANEMO", count: 3 }],
      hidden: false,
    },
    {
      // 隐藏被动：不进入 prompt 的技能列表，但它附属的状态同样是技能直接引用的事实
      id: 15069,
      type: "GCG_SKILL_TAG_PASSIVE",
      name: "拾玉得花",
      rawDescription: "本角色附属<color=#FFFFFFFF>$[C123456]</color>。",
      description: "本角色附属隐没之形。",
      playCost: [],
      hidden: true,
    },
  ],
}

const CHARACTER_EULA = {
  id: 1106,
  shareId: 33,
  name: "优菈",
  tags: ["GCG_TAG_ELEMENT_CRYO", "GCG_TAG_WEAPON_CLAYMORE", "GCG_TAG_NATION_MONDSTADT"],
  hp: 10,
  maxEnergy: 3,
  category: "characters",
  skills: [
    {
      id: 11061,
      type: "GCG_SKILL_TAG_A",
      name: "西风剑术·宗室",
      rawDescription: "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]。",
      description: "造成2点物理伤害。",
      playCost: [{ type: "GCG_COST_DICE_VOID", count: 1 }],
      hidden: false,
    },
    {
      id: 11062,
      type: "GCG_SKILL_TAG_E",
      name: "冰潮的涡旋",
      // 同一个 ID 在一次技能里出现两次：必须在上下文层面去重
      rawDescription:
        "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]，如果本角色未附属<color=#FFFFFFFF>$[C111061]</color>，则使其附属<color=#FFFFFFFF>$[C111061]</color>。",
      description: "造成2点冰元素伤害，如果本角色未附属冷酷之心，则使其附属冷酷之心。",
      playCost: [{ type: "GCG_COST_DICE_CRYO", count: 3 }],
      hidden: false,
    },
    {
      id: 11063,
      type: "GCG_SKILL_TAG_Q",
      name: "凝浪之光剑",
      rawDescription:
        "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]，召唤<color=#FFFFFFFF>$[C111062]</color>。",
      description: "造成5点冰元素伤害，召唤光降之剑。",
      playCost: [{ type: "GCG_COST_DICE_CRYO", count: 3 }],
      hidden: false,
    },
  ],
}

const CHARACTER_MONA = {
  id: 1203,
  shareId: 44,
  name: "莫娜",
  tags: ["GCG_TAG_ELEMENT_HYDRO", "GCG_TAG_WEAPON_CATALYST", "GCG_TAG_NATION_MONDSTADT"],
  hp: 10,
  maxEnergy: 3,
  category: "characters",
  skills: [
    {
      id: 12031,
      type: "GCG_SKILL_TAG_A",
      name: "因果点破",
      rawDescription: "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]。",
      description: "造成1点水元素伤害。",
      playCost: [{ type: "GCG_COST_DICE_HYDRO", count: 1 }],
      hidden: false,
    },
    {
      // 坏引用：不存在的 ID、类别不对的 ID、无描述的 ID、以及不成形的引用
      id: 12032,
      type: "GCG_SKILL_TAG_E",
      name: "水中幻愿",
      rawDescription:
        "造成$[D__KEY__DAMAGE]点$[D__KEY__ELEMENT]；$[C999999999]与$[C777]与$[C778]都不是状态；" +
        "$[C]与$[Cabc]与$[C-5]与$[C 115061]都不是引用；本角色附属<color=#FFFFFFFF>$[C500122]</color>。",
      description: "造成1点水元素伤害。",
      playCost: [{ type: "GCG_COST_DICE_HYDRO", count: 3 }],
      hidden: false,
    },
  ],
}

const FIXTURE_DATA = [
  CHARACTER_WANDERER,
  CHARACTER_EULA,
  CHARACTER_MONA,
  ENTITY_WINDFAVORED,
  ENTITY_GRIMHEART,
  ENTITY_FAVONIUS_BLADE,
  ENTITY_BUBBLE,
  ENTITY_HIDDEN_ONLY,
  ENTITY_SAME_NAME_STRUCTURAL,
  ENTITY_SAME_NAME_FROM_NAMES_TABLE,
  ENTITY_WITHOUT_DESCRIPTION,
  CARD_REFERENCED_BY_C_ID,
  CARD_TRIGGERING_NAME_FALLBACK,
]

/**
 * 用真实的 AssetsManager，只在网络边界打桩：
 * prepareForSync 会从假的 /data/<version>/<lang>/all 拿到上面这份冻结数据，
 * 之后 decode / getDeckData / getDataSync 全部走真实实现。
 */
function createFixtureManager(): AssetsManager {
  const fetchStub = vi.fn(async () =>
    new Response(JSON.stringify({ data: FIXTURE_DATA }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  )
  vi.stubGlobal("fetch", fetchStub)
  // 这份冻结数据只含本文件断言用的条目，牌组里其余真实卡牌必然落到 unknown 并告警；
  // 「拿不到类型时必须告警、不得按事件兜底」由 card-kinds-v630.test.ts 覆盖，这里只防刷屏。
  vi.spyOn(console, "warn").mockImplementation(() => {})
  return new AssetsManager({ language: "CHS" })
}

function buildContext() {
  return createDeckContext(DECK_CODE, createFixtureManager())
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("牌组输入构造完成后不遗留数据准备超时计时器", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  try {
    const context = await buildContext()
    expect(context.characters).toHaveLength(3)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

describe("createDeckContext: 技能结构化 C 引用", () => {
  test("补全技能直接引用的状态与召唤物（含 115061 优风倾姿、111061 冷酷之心）", async () => {
    const context = await buildContext()

    expect(context.characters.map((character) => character.id)).toEqual([1506, 1203, 1106])

    expect(context.entityDescriptions.get("优风倾姿")).toBe(
      `优风倾姿（状态）: ${WINDFAVORED_DESC}`,
    )
    expect(context.entityDescriptions.get("冷酷之心")).toBe(
      `冷酷之心（状态）: ${GRIMHEART_DESC}`,
    )
    // 召唤物用与旧回退路径一致的标签
    expect(context.entityDescriptions.get("光降之剑")).toBe(
      `光降之剑（召唤物）: ${FAVONIUS_BLADE_DESC}`,
    )
  })

  test("同一 ID 重复引用只产出一条事实", async () => {
    const context = await buildContext()

    // 优菈 E 的 rawDescription 里 C111061 出现两次；流浪者的 E/Q 各引用一次 C115061
    const keys = [...context.entityDescriptions.keys()]
    expect(keys.filter((key) => key === "冷酷之心")).toHaveLength(1)
    expect(keys.filter((key) => key === "优风倾姿")).toHaveLength(1)
    const duplicatedText = [...context.entityDescriptions.values()].filter((text) =>
      text.includes(GRIMHEART_DESC),
    )
    expect(duplicatedText).toHaveLength(1)
  })

  test("缺失/错类别/无描述/不成形的 C 引用被跳过，不影响其它事实", async () => {
    const context = await buildContext()

    // 999999999 不存在；777 是行动牌；778 没有描述；`$[C]`、`$[Cabc]`、`$[C-5]`、`$[C 115061]` 不成形
    expect(context.entityDescriptions.has("测试行动牌")).toBe(false)
    expect(context.entityDescriptions.has("空描述状态")).toBe(false)
    expect(context.generatedHandCardDescriptions.has("测试行动牌")).toBe(false)
    // 行动牌即便带“不可发现”标签也不该被 C 引用补进生成手牌（本次范围只到状态/召唤物）
    expect(context.generatedHandCardDescriptions.size).toBe(0)
    // 坏引用旁边的正常引用照常生效
    expect(context.entityDescriptions.has("优风倾姿")).toBe(true)
    expect(context.entityDescriptions.has("冷酷之心")).toBe(true)
  })

  test("同名不同 ID：结构引用给出的那份不被名字表版本顶替", async () => {
    const context = await buildContext()

    const sameNameKeys = [...context.entityDescriptions.keys()].filter((key) => key === "生命之契")
    expect(sameNameKeys).toHaveLength(1)
    // 结构引用指向 500122；名字表里「生命之契」指向 122，且 122 的描述更长。
    // 这里必须是结构引用的那一份，说明是“结构引用优先”，不是“描述更长者胜”。
    expect(context.entityDescriptions.get("生命之契")).toBe(
      "生命之契（状态）: 结构引用：生命之契的效果说明。",
    )
    expect(
      [...context.entityDescriptions.values()].some((text) =>
        text.includes(ENTITY_SAME_NAME_FROM_NAMES_TABLE.description),
      ),
    ).toBe(false)
  })

  test("旧回退保留：描述里提到的名字仍能被补齐", async () => {
    const context = await buildContext()

    // 牌 312005 的描述里出现「泡影」，走旧的“名字 → 名字表 → ID”路径
    expect(context.entityDescriptions.get("泡影")).toBe(
      `泡影（战斗状态）: ${BUBBLE_DESC}`,
    )
  })

  test("引用取自全部技能：隐藏被动不展示，但它附属的状态照样补全", async () => {
    const context = await buildContext()

    const wanderer = context.characterFullInfo.find((character) => character.id === 1506)
    expect(wanderer).toBeDefined()
    const skillNames = wanderer!.skills.map((skill) => skill.name)
    expect(skillNames).not.toContain("拾玉得花")
    expect(context.entityDescriptions.get("隐没之形")).toBe(
      "隐没之形（状态）: 隐藏被动技能附属的状态。",
    )
  })

  test("每条事实只出现一次，且不掺入非本次范围的条目", async () => {
    const context = await buildContext()

    expect([...context.entityDescriptions.keys()].sort()).toEqual(
      ["优风倾姿", "光降之剑", "冷酷之心", "生命之契", "泡影", "隐没之形"].sort(),
    )
    for (const text of context.entityDescriptions.values()) {
      expect(text).not.toContain("D__KEY__")
    }
  })
})
