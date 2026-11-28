// 冻结的 v6.3.0 卡牌类别真值（回归数据，勿手改）。
//
// 来源与生成方式：
//  * 类别真值 kind：@gi-tcg/core 的 v6.3.0 注册表（`getData("v6.3.0")` → EntityDefinition.type，
//    eventCard 归一为 event）。与 assets-manager 的牌表无关，故能独立判定映射对错。
//  * 副类型真值 subtype：同一份 core 定义的 tags 按官方标签语义展开（talent/weapon/artifact、
//    ally/place/item、resonance/food/legend）。
//  * 记录本体：static-data 的 v6.3.0 `/data/v6.3.0/CHS/all` 载荷原文（行动牌在该接口里带
//    `category: "entities"`——正是这次回归要钉住的形状），只保留与本回归相关的字段；
//    角色记录省略 skills（本回归不测技能文本）。
//  * 覆盖范围：红牛（HongNiu）、水八（ShuiBa）与 -06 对局对手 FreezeAggro 三份牌表，
//    合计 9 名角色 + 35 张不重复行动牌（红牛/水八各 17 行、对手 20 行，两两成对即 37 行）。
//
// 数值口径（与 -06 prompt 对齐）：
//  * 红牛 17 行 + 对手 20 行 = 37 行，其中 13 行是装备/支援（曾被全部印成 event/事件）。
//  * 水八 17 行 + 对手 20 行 = 37 行，其中 15 行是装备/支援。

import type { DeckCardKind } from "../../src/deck-context"

export interface V630CardTruth {
  kind: DeckCardKind
  subtype: string
}

export const V630_VERSION = "v6.3.0"

export const V630_DECK_CODES = {
  "HongNiu": "ApDg6RkOAqCw6ogPCECA9J0PCWDQ/cIPDNEgAsYQDKFgC8kQDLGQDtEQDeEQD9sQDvAA",
  "ShuiBa": "AJBw2QINALDA3z4NCPAw4IMOCADg9I4PCUBw9ZcPC1HABrwQC2HwCr8QDLGQC8kQDeAA",
  "Opponent": "A0BQ9CEPA1Bw9ZUPCWCw+MIPDIBg/cYQDCGQCskQDaEQC9EQDbEgDt0QD+EQD/IQD/AA"
} as const

/** 三份牌表的角色记录（`/all` 载荷原文，已裁剪） */
export const V630_CHARACTERS = [
  {
    "id": 1102,
    "category": "characters",
    "shareId": 2,
    "sinceVersion": "v3.3.0",
    "name": "迪奥娜",
    "tags": [
      "GCG_TAG_ELEMENT_CRYO",
      "GCG_TAG_WEAPON_BOW",
      "GCG_TAG_NATION_MONDSTADT"
    ],
    "hp": 12,
    "maxEnergy": 3
  },
  {
    "id": 1107,
    "category": "characters",
    "shareId": 7,
    "sinceVersion": "v3.7.0",
    "name": "申鹤",
    "tags": [
      "GCG_TAG_ELEMENT_CRYO",
      "GCG_TAG_WEAPON_POLE",
      "GCG_TAG_NATION_LIYUE"
    ],
    "hp": 10,
    "maxEnergy": 2
  },
  {
    "id": 1204,
    "category": "characters",
    "shareId": 12,
    "sinceVersion": "v3.7.0",
    "name": "达达利亚",
    "tags": [
      "GCG_TAG_ELEMENT_HYDRO",
      "GCG_TAG_WEAPON_BOW",
      "GCG_TAG_CAMP_FATUI"
    ],
    "hp": 10,
    "maxEnergy": 3
  },
  {
    "id": 1309,
    "category": "characters",
    "shareId": 25,
    "sinceVersion": "v4.1.0",
    "name": "迪希雅",
    "tags": [
      "GCG_TAG_ELEMENT_PYRO",
      "GCG_TAG_WEAPON_CLAYMORE",
      "GCG_TAG_NATION_SUMERU",
      "GCG_TAG_CAMP_EREMITE"
    ],
    "hp": 10,
    "maxEnergy": 2
  },
  {
    "id": 1408,
    "category": "characters",
    "shareId": 33,
    "sinceVersion": "v3.7.0",
    "name": "八重神子",
    "tags": [
      "GCG_TAG_ELEMENT_ELECTRO",
      "GCG_TAG_WEAPON_CATALYST",
      "GCG_TAG_NATION_INAZUMA"
    ],
    "hp": 10,
    "maxEnergy": 2
  },
  {
    "id": 1602,
    "category": "characters",
    "shareId": 43,
    "sinceVersion": "v3.3.0",
    "name": "诺艾尔",
    "tags": [
      "GCG_TAG_ELEMENT_GEO",
      "GCG_TAG_WEAPON_CLAYMORE",
      "GCG_TAG_NATION_MONDSTADT"
    ],
    "hp": 12,
    "maxEnergy": 2
  },
  {
    "id": 1605,
    "category": "characters",
    "shareId": 46,
    "sinceVersion": "v3.6.0",
    "name": "荒泷一斗",
    "tags": [
      "GCG_TAG_ELEMENT_GEO",
      "GCG_TAG_WEAPON_CLAYMORE",
      "GCG_TAG_NATION_INAZUMA"
    ],
    "hp": 10,
    "maxEnergy": 3
  },
  {
    "id": 2201,
    "category": "characters",
    "shareId": 53,
    "sinceVersion": "v3.3.0",
    "name": "纯水精灵·洛蒂娅",
    "tags": [
      "GCG_TAG_ELEMENT_HYDRO",
      "GCG_TAG_WEAPON_NONE",
      "GCG_TAG_CAMP_MONSTER"
    ],
    "hp": 11,
    "maxEnergy": 3
  },
  {
    "id": 2301,
    "category": "characters",
    "shareId": 55,
    "sinceVersion": "v3.3.0",
    "name": "愚人众·火之债务处理人",
    "tags": [
      "GCG_TAG_ELEMENT_PYRO",
      "GCG_TAG_WEAPON_NONE",
      "GCG_TAG_CAMP_FATUI"
    ],
    "hp": 9,
    "maxEnergy": 2
  }
]

/** 37 张行动牌的记录（`/all` 载荷原文：category 为 "entities"）*/
export const V630_ACTION_CARDS = [
  {
    "id": 211021,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 62,
    "sinceVersion": "v3.3.0",
    "name": "猫爪冰摇",
    "tags": [
      "GCG_TAG_TALENT",
      "GCG_TAG_SLOWLY"
    ],
    "description": "战斗行动：我方出战角色为迪奥娜时，装备此牌。\n迪奥娜装备此牌后，立刻使用一次猫爪冻冻。\n装备有此牌的迪奥娜生成的猫爪护盾，所提供的护盾值+1。\n（牌组中包含迪奥娜，才能加入牌组）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_CRYO",
        "count": 3
      }
    ],
    "relatedCharacterId": 1102,
    "relatedCharacterTags": []
  },
  {
    "id": 311206,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 131,
    "sinceVersion": "v4.0.0",
    "name": "王下近侍",
    "tags": [
      "GCG_TAG_WEAPON",
      "GCG_TAG_WEAPON_BOW"
    ],
    "description": "角色造成的伤害+1。\n入场时：在本回合中，下次对角色打出「天赋」或角色使用「元素战技」时，少花费2个元素骰。\n（「弓」角色才能装备。角色最多装备1件「武器」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 3
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 311305,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 136,
    "sinceVersion": "v3.7.0",
    "name": "钟剑",
    "tags": [
      "GCG_TAG_WEAPON",
      "GCG_TAG_WEAPON_CLAYMORE"
    ],
    "description": "角色造成的伤害+1。\n角色使用技能后：为我方出战角色提供1点护盾。（每回合1次，可叠加到2点）\n（「双手剑」角色才能装备。角色最多装备1件「武器」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 3
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 311406,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 142,
    "sinceVersion": "v4.1.0",
    "name": "贯月矢",
    "tags": [
      "GCG_TAG_WEAPON",
      "GCG_TAG_WEAPON_POLE"
    ],
    "description": "角色造成的伤害+1。\n入场时：在本回合中，下次对角色打出「天赋」或角色使用「元素战技」时，少花费2个元素骰。\n（「长柄武器」角色才能装备。角色最多装备1件「武器」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 3
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 312002,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 149,
    "sinceVersion": "v3.3.0",
    "name": "幸运儿银冠",
    "tags": [
      "GCG_TAG_ARTIFACT"
    ],
    "description": "角色使用「元素战技」后：治疗自身2点。（每回合1次）\n（角色最多装备1件「圣遗物」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_VOID",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 312004,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 151,
    "sinceVersion": "v3.3.0",
    "name": "赌徒的耳环",
    "tags": [
      "GCG_TAG_ARTIFACT"
    ],
    "description": "敌方角色被击倒后：如果所附属角色为「出战角色」，则生成2个万能元素。（整场牌局限制3次）\n（角色最多装备1件「圣遗物」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 312008,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 155,
    "sinceVersion": "v3.7.0",
    "name": "绝缘之旗印",
    "tags": [
      "GCG_TAG_ARTIFACT"
    ],
    "description": "其他我方角色使用「元素爆发」后：所附属角色获得1点充能。\n角色使用「元素爆发」造成的伤害+2。（每回合1次）\n（角色最多装备1件「圣遗物」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 312010,
    "category": "entities",
    "type": "GCG_CARD_MODIFY",
    "shareId": 157,
    "sinceVersion": "v3.7.0",
    "name": "千岩牢固",
    "tags": [
      "GCG_TAG_ARTIFACT"
    ],
    "description": "行动阶段开始时：为角色附属「重嶂不移」。（提供2点护盾，保护该角色。）\n角色受到伤害后：如果所附属角色为「出战角色」，则生成1个此角色元素类型的元素骰。（每回合1次）\n（角色最多装备1件「圣遗物」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 3
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 321010,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 188,
    "sinceVersion": "v3.7.0",
    "name": "须弥城",
    "tags": [
      "GCG_TAG_PLACE"
    ],
    "description": "我方打出「天赋」牌或我方角色使用技能时：如果我方元素骰数量不多于手牌数量，则少花费1个元素骰。（每回合1次）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 321013,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 191,
    "sinceVersion": "v4.0.0",
    "name": "黄金屋",
    "tags": [
      "GCG_TAG_PLACE"
    ],
    "description": "我方打出原本元素骰费用至少为3的「武器」或「圣遗物」手牌时：少花费1个元素骰。（每回合1次）\n可用次数：2",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 322001,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 194,
    "sinceVersion": "v3.3.0",
    "name": "派蒙",
    "tags": [
      "GCG_TAG_ALLY"
    ],
    "description": "行动阶段开始时：生成2点万能元素。\n可用次数：2",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 3
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 322005,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 198,
    "sinceVersion": "v3.3.0",
    "name": "卯师傅",
    "tags": [
      "GCG_TAG_ALLY"
    ],
    "description": "打出「料理」事件牌后：生成1个随机基础元素骰。（每回合1次）\n打出「料理」事件牌后：从牌组中随机抽取1张「料理」事件牌。（整场牌局限制1次）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 322008,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 201,
    "sinceVersion": "v3.3.0",
    "name": "立本",
    "tags": [
      "GCG_TAG_ALLY"
    ],
    "description": "结束阶段：收集我方未使用的元素骰（每种最多1个）。\n行动阶段开始时：如果此牌已收集3个元素骰，则抓2张牌，生成2点万能元素，然后弃置此牌。",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 322016,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 209,
    "sinceVersion": "v3.7.0",
    "name": "迪娜泽黛",
    "tags": [
      "GCG_TAG_ALLY"
    ],
    "description": "打出「伙伴」支援牌时：少花费1个元素骰。（每回合1次）\n打出「伙伴」支援牌后：从牌组中随机抽取1张「伙伴」支援牌。（整场牌局限制1次）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 322017,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 210,
    "sinceVersion": "v3.7.0",
    "name": "拉娜",
    "tags": [
      "GCG_TAG_ALLY"
    ],
    "description": "我方角色使用「元素战技」后：生成1个我方下一个后台角色类型的元素骰。（每回合1次）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 323004,
    "category": "entities",
    "type": "GCG_CARD_ASSIST",
    "shareId": 217,
    "sinceVersion": "v3.7.0",
    "name": "寻宝仙灵",
    "tags": [
      "GCG_TAG_ITEM"
    ],
    "description": "我方角色使用技能后：此牌累积1个「寻宝线索」。如果此牌已累积3个「寻宝线索」，则弃置此牌并抓3张牌。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 330002,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 219,
    "sinceVersion": "v3.8.0",
    "name": "磐岩盟契",
    "tags": [
      "GCG_TAG_LEGEND"
    ],
    "description": "我方剩余元素骰数量为0时，才能打出：生成2个不同的基础元素骰。\n（整局游戏只能打出一张「秘传」卡牌；这张牌一定在你的起始手牌中）",
    "playCost": [
      {
        "type": "GCG_COST_LEGEND",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 330004,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 221,
    "sinceVersion": "v4.1.0",
    "name": "自由的新风",
    "tags": [
      "GCG_TAG_LEGEND"
    ],
    "description": "本回合中，轮到我方行动期间有对方角色被击倒时：本次行动结束后，我方可以再连续行动一次。\n可用次数：1\n（整局游戏只能打出一张「秘传」卡牌；这张牌一定在你的起始手牌中）",
    "playCost": [
      {
        "type": "GCG_COST_LEGEND",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 331101,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 223,
    "sinceVersion": "v3.3.0",
    "name": "元素共鸣：交织之冰",
    "tags": [
      "GCG_TAG_RESONANCE"
    ],
    "description": "生成1个冰元素骰。\n（牌组包含至少2个冰元素角色，才能加入牌组）",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": [
      "GCG_TAG_ELEMENT_CRYO",
      "GCG_TAG_ELEMENT_CRYO"
    ]
  },
  {
    "id": 331102,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 224,
    "sinceVersion": "v3.3.0",
    "name": "元素共鸣：粉碎之冰",
    "tags": [
      "GCG_TAG_RESONANCE"
    ],
    "description": "本回合中，我方当前出战角色下一次造成的伤害+2。\n（牌组包含至少2个冰元素角色，才能加入牌组）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_CRYO",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": [
      "GCG_TAG_ELEMENT_CRYO",
      "GCG_TAG_ELEMENT_CRYO"
    ]
  },
  {
    "id": 331601,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 233,
    "sinceVersion": "v3.3.0",
    "name": "元素共鸣：交织之岩",
    "tags": [
      "GCG_TAG_RESONANCE"
    ],
    "description": "生成1个岩元素骰。\n（牌组包含至少2个岩元素角色，才能加入牌组）",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": [
      "GCG_TAG_ELEMENT_GEO",
      "GCG_TAG_ELEMENT_GEO"
    ]
  },
  {
    "id": 331602,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 234,
    "sinceVersion": "v3.3.0",
    "name": "元素共鸣：坚定之岩",
    "tags": [
      "GCG_TAG_RESONANCE"
    ],
    "description": "为我方出战角色提供3点护盾。\n（牌组包含至少2个岩元素角色，才能加入牌组）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_GEO",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": [
      "GCG_TAG_ELEMENT_GEO",
      "GCG_TAG_ELEMENT_GEO"
    ]
  },
  {
    "id": 332001,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 241,
    "sinceVersion": "v3.3.0",
    "name": "最好的伙伴！",
    "tags": [],
    "description": "生成2个万能元素。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_VOID",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332002,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 242,
    "sinceVersion": "v3.3.0",
    "name": "换班时间",
    "tags": [],
    "description": "我方下次执行「切换角色」行动时：少花费1个元素骰。",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332004,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 244,
    "sinceVersion": "v3.3.0",
    "name": "运筹帷幄",
    "tags": [],
    "description": "抓2张牌。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332005,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 245,
    "sinceVersion": "v3.3.0",
    "name": "本大爷还没有输！",
    "tags": [],
    "description": "本回合有我方角色被击倒，才能打出：生成1个万能元素，我方当前出战角色获得1点充能。（每回合中，最多只能打出1张「本大爷还没有输！」。）",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332006,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 246,
    "sinceVersion": "v3.3.0",
    "name": "交给我吧！",
    "tags": [],
    "description": "我方下次执行「切换角色」行动时：将此次切换视为「快速行动」而非「战斗行动」。",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332008,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 248,
    "sinceVersion": "v3.3.0",
    "name": "星天之兆",
    "tags": [],
    "description": "我方当前出战角色获得1点充能。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_VOID",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332013,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 253,
    "sinceVersion": "v3.3.0",
    "name": "送你一程",
    "tags": [],
    "description": "选择一个敌方「召唤物」，使其「可用次数」-2。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332018,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 258,
    "sinceVersion": "v3.7.0",
    "name": "重攻击",
    "tags": [],
    "description": "本回合中，当前我方出战角色下次「普通攻击」造成的伤害+1。\n此次「普通攻击」为重击时：伤害额外+1。",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 332022,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 262,
    "sinceVersion": "v4.0.0",
    "name": "藏锋何处",
    "tags": [],
    "description": "将一个我方角色所装备的「武器」返回手牌。\n本回合中，我方下次打出「武器」手牌时：少花费2个元素骰。",
    "playCost": [],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 333002,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 266,
    "sinceVersion": "v3.3.0",
    "name": "仙跳墙",
    "tags": [
      "GCG_TAG_FOOD"
    ],
    "description": "本回合中，目标角色下一次「元素爆发」造成的伤害+3。\n（每回合每个角色最多食用1次「料理」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_VOID",
        "count": 2
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 333003,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 267,
    "sinceVersion": "v3.3.0",
    "name": "莲花酥",
    "tags": [
      "GCG_TAG_FOOD"
    ],
    "description": "本回合中，目标角色下次受到的伤害-3。\n（每回合中每个角色最多食用1次「料理」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 333006,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 270,
    "sinceVersion": "v3.3.0",
    "name": "蒙德土豆饼",
    "tags": [
      "GCG_TAG_FOOD"
    ],
    "description": "治疗目标角色2点。\n（每回合每个角色最多食用1次「料理」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  },
  {
    "id": 333007,
    "category": "entities",
    "type": "GCG_CARD_EVENT",
    "shareId": 271,
    "sinceVersion": "v3.3.0",
    "name": "烤蘑菇披萨",
    "tags": [
      "GCG_TAG_FOOD"
    ],
    "description": "治疗目标角色1点，两回合内结束阶段再治疗此角色1点。\n（每回合每个角色最多食用1次「料理」）",
    "playCost": [
      {
        "type": "GCG_COST_DICE_SAME",
        "count": 1
      }
    ],
    "relatedCharacterId": null,
    "relatedCharacterTags": []
  }
]

/** id → v6.3.0 真值类别/副类型 */
export const V630_CARD_TRUTH: Record<number, V630CardTruth> = {
  "211021": {
    "kind": "equipment",
    "subtype": "天赋"
  },
  "311206": {
    "kind": "equipment",
    "subtype": "武器"
  },
  "311305": {
    "kind": "equipment",
    "subtype": "武器"
  },
  "311406": {
    "kind": "equipment",
    "subtype": "武器"
  },
  "312002": {
    "kind": "equipment",
    "subtype": "圣遗物"
  },
  "312004": {
    "kind": "equipment",
    "subtype": "圣遗物"
  },
  "312008": {
    "kind": "equipment",
    "subtype": "圣遗物"
  },
  "312010": {
    "kind": "equipment",
    "subtype": "圣遗物"
  },
  "321010": {
    "kind": "support",
    "subtype": "场地"
  },
  "321013": {
    "kind": "support",
    "subtype": "场地"
  },
  "322001": {
    "kind": "support",
    "subtype": "伙伴"
  },
  "322005": {
    "kind": "support",
    "subtype": "伙伴"
  },
  "322008": {
    "kind": "support",
    "subtype": "伙伴"
  },
  "322016": {
    "kind": "support",
    "subtype": "伙伴"
  },
  "322017": {
    "kind": "support",
    "subtype": "伙伴"
  },
  "323004": {
    "kind": "support",
    "subtype": "道具"
  },
  "330002": {
    "kind": "event",
    "subtype": "秘传"
  },
  "330004": {
    "kind": "event",
    "subtype": "秘传"
  },
  "331101": {
    "kind": "event",
    "subtype": "元素共鸣"
  },
  "331102": {
    "kind": "event",
    "subtype": "元素共鸣"
  },
  "331601": {
    "kind": "event",
    "subtype": "元素共鸣"
  },
  "331602": {
    "kind": "event",
    "subtype": "元素共鸣"
  },
  "332001": {
    "kind": "event",
    "subtype": "事件"
  },
  "332002": {
    "kind": "event",
    "subtype": "事件"
  },
  "332004": {
    "kind": "event",
    "subtype": "事件"
  },
  "332005": {
    "kind": "event",
    "subtype": "事件"
  },
  "332006": {
    "kind": "event",
    "subtype": "事件"
  },
  "332008": {
    "kind": "event",
    "subtype": "事件"
  },
  "332013": {
    "kind": "event",
    "subtype": "事件"
  },
  "332018": {
    "kind": "event",
    "subtype": "事件"
  },
  "332022": {
    "kind": "event",
    "subtype": "事件"
  },
  "333002": {
    "kind": "event",
    "subtype": "料理"
  },
  "333003": {
    "kind": "event",
    "subtype": "料理"
  },
  "333006": {
    "kind": "event",
    "subtype": "料理"
  },
  "333007": {
    "kind": "event",
    "subtype": "料理"
  }
}
