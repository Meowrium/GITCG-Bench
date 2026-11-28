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
 * 锚点断言机检测试：牌表存在性 / 费用断言 vs 卡面费用 / damage vs **Σ 伤害段 + 2**
 * （P1-5）/ dynamic → unchecked / 干净通过；含真实 @gi-tcg/data 事实表的雷神爆发、
 * 提纳里多段爆发与早柚多段回归用例。
 * 另覆盖首轮合规账：issue 机械归类（categorizeAnchorIssue）与旁档增量字段
 * （attempts / firstAttemptIssues）序列化；以及 d1 分类细化
 * （cost-mismatch-reducible：卡面费 −1 + 减费证据，文案/路径不变只变 category）。
 */

import { describe, expect, it } from "vitest"
import { buildCardFaceTable, cardFaceEffectOf, type CardFaceCostMods, type CardFaceDef, type CardFaceTable } from "../card-face-table.js"
import {
  ANCHOR_ASSERTIONS_VERSION,
  buildAnchorAssertionsSidecar,
  categorizeAnchorIssue,
  checkAnchorAssertions,
  parseCostAssertion,
  type AnchorCheckDeck,
} from "./author-anchor-check.js"

const DECK: AnchorCheckDeck = { characters: [1407], cards: [214071, 214072] }

function skill(over: Partial<CardFaceDef> & Pick<CardFaceDef, "defId" | "skillType">): CardFaceDef {
  return {
    kind: "skill",
    sourceFile: "characters/electro/raiden_shogun.ts",
    costs: [],
    damage: [],
    heal: [],
    dynamic: false,
    skillIds: [],
    creates: [],
    tags: [],
    summonHandles: [],
    ...over,
  }
}

/** 桩表：1407 的 burst = 3雷+2充能 / 基础 3 雷伤；elemental = 2雷 / 基础 2；normal 动态 */
function stubTable(): CardFaceTable {
  const burst = skill({ defId: 14073, skillType: "burst", costs: [{ element: "electro", count: 3 }, { element: "energy", count: 2 }], damage: [{ type: "Electro", value: 3 }] })
  const elemental = skill({ defId: 14072, skillType: "elemental", costs: [{ element: "electro", count: 2 }], damage: [{ type: "Electro", value: 2 }] })
  const normal = skill({ defId: 14071, skillType: "normal", costs: [{ element: "electro", count: 1 }, { element: "void", count: 1 }], dynamic: true })
  const byType: Record<string, CardFaceDef> = { burst, elemental, normal }
  return {
    gameVersion: "v6.6.0",
    size: 3,
    get: (id) => [burst, elemental, normal].find((d) => d.defId === id),
    skillsOf: () => [normal, elemental, burst],
    skillOfType: (_char, type) => byType[type],
    baseDamageOf: (id) => {
      const d = byType[Object.keys(byType).find((k) => byType[k].defId === id) ?? ""]
      return d && !d.dynamic ? d.damage[0] : undefined
    },
    effectOf: (id) => {
      const d = [burst, elemental, normal].find((x) => x.defId === id)
      return d ? cardFaceEffectOf(d) : undefined
    },
  }
}

describe("parseCostAssertion（牌表费用原样格式）", () => {
  it("解析 3雷 / 2无色+1充能 / 全角与顿号分隔", () => {
    expect(parseCostAssertion("3雷")).toMatchObject({ diceTotal: 3, energy: 0, text: "3electro" })
    expect(parseCostAssertion("2无色+1充能")).toMatchObject({ diceTotal: 2, energy: 1, text: "2void+1energy" })
    expect(parseCostAssertion("2 雷＋1充能")).toMatchObject({ diceTotal: 2, energy: 1 })
    expect(parseCostAssertion("3雷、2充能")).toMatchObject({ diceTotal: 3, energy: 2 })
    expect(parseCostAssertion("3electro+2energy")).toMatchObject({ diceTotal: 3, energy: 2 })
  })

  it("零费形态 0费 / 0 可解析（空费用展示），与零费技能一致", () => {
    expect(parseCostAssertion("0费")).toMatchObject({ diceTotal: 0, energy: 0, text: "0" })
    expect(parseCostAssertion("0")).toMatchObject({ diceTotal: 0, energy: 0, text: "0" })
    const table = stubTable()
    const zero: CardFaceTable = {
      ...table,
      skillsOf: () => [skill({ defId: 99002, skillType: "burst", costs: [], damage: [{ type: "Electro", value: 1 }] })],
    }
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "被动", damage: 1, skillType: "burst", costAssertion: "0费" }],
    }, DECK, zero)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("ok")
  })

  it("无法解析：未知标签 / 缺数字 / 空串", () => {
    expect(parseCostAssertion("四个雷")).toBeNull()
    expect(parseCostAssertion("雷")).toBeNull()
    expect(parseCostAssertion("")).toBeNull()
    expect(parseCostAssertion("3骰子")).toBeNull()
  })
})

describe("checkAnchorAssertions", () => {
  it("牌表外引用：combo 前提卡牌与 killMath 角色均报 issue（#18 类前提缺失）", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1602, source: "大扫除", damage: 4 }],
      comboLines: [{ name: "奥兹追击", sequence: ["菲谢尔 E"], requiredCardDefIds: [113021], diceNeeded: "3雷" }],
    }, DECK, stubTable())
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].characterDefId", "comboLines[0].requiredCardDefIds[0]"])
    expect(r.issues[0].message).toContain("is not in the deck's characters")
    expect(r.issues[1].message).toContain("is not in the deck (deck cards")
    expect(r.killMath[0].status).toBe("issue")
    expect(r.comboLines[0].status).toBe("issue")
  })

  it("费用断言不一致：4雷 vs 卡面 3雷+2充能 → issue（雷神 Q 记错费用的回归用例）", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "奥义·梦想真说", damage: 3, skillType: "burst", costAssertion: "4雷" }],
    }, DECK, stubTable())
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].path).toBe("killMath[0].costAssertion")
    expect(r.issues[0].message).toContain("dice total 4 ≠ card-face 3")
    expect(r.issues[0].message).toContain("energy cost 0 ≠ card-face 2")
  })

  it("费用断言一致（含充能）与等价写法（2雷+1无色 ≈ 3雷）都放行", () => {
    const ok = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 5, skillType: "burst", costAssertion: "3雷+2充能" }],
    }, DECK, stubTable())
    expect(ok.issues).toEqual([])
    expect(ok.killMath[0].status).toBe("ok")

    const equivalent = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "E", damage: 4, skillType: "elemental", costAssertion: "1雷+1无色" }],
    }, DECK, stubTable())
    expect(equivalent.issues).toEqual([])
  })

  it("元素构成错误：2雷 无法支付卡面 1雷+1冰 → issue", () => {
    const special = skill({ defId: 99001, skillType: "burst", costs: [{ element: "electro", count: 1 }, { element: "cryo", count: 1 }], damage: [{ type: "Electro", value: 2 }] })
    const patched: CardFaceTable = {
      ...stubTable(),
      skillsOf: () => [special],
      baseDamageOf: () => ({ type: "Electro", value: 2 }),
    }
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 2, skillType: "burst", costAssertion: "2雷" }],
    }, DECK, patched)
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].message).toContain("cryo dice insufficient")
  })

  it("damage 超过基础伤害 +2 → issue；等于 +2 放行", () => {
    const over = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 6, skillType: "burst", costAssertion: "3雷+2充能" }],
    }, DECK, stubTable())
    expect(over.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(over.issues[0].message).toContain("exceeds the skill's base damage 3 + 2")

    const edge = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 5, skillType: "burst", costAssertion: "3雷+2充能" }],
    }, DECK, stubTable())
    expect(edge.issues).toEqual([])
    expect(edge.killMath[0].status).toBe("ok")
  })

  it("dynamic 技能：基础伤害不可静态判定 → 不报 issue，记 unchecked", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "普攻", damage: 9, skillType: "normal", costAssertion: "2雷" }],
    }, DECK, stubTable())
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("ok")
    expect(r.unchecked.join("\n")).toContain("damage is dynamic")
  })

  it("缺 skillType / 缺 costAssertion / 缺 requiredCardDefIds → unchecked 而非 issue", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 3 }],
      comboLines: [{ name: "combo" }],
    }, DECK, stubTable())
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("unchecked")
    expect(r.comboLines[0].status).toBe("unchecked")
    expect(r.unchecked.some((u) => u.includes("no skillType provided"))).toBe(true)
    expect(r.unchecked.some((u) => u.includes("no requiredCardDefIds provided"))).toBe(true)
  })

  it("技能无法解析（角色不在牌表/事实表无此技能）→ unchecked，不误报费用/伤害", () => {
    const empty: CardFaceTable = {
      gameVersion: "v6.6.0",
      size: 0,
      get: () => undefined,
      skillsOf: () => [],
      skillOfType: () => undefined,
      baseDamageOf: () => undefined,
      effectOf: () => undefined,
    }
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 5, skillType: "burst", costAssertion: "4雷" }],
    }, DECK, empty)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("unchecked")
    expect(r.unchecked.some((u) => u.includes("card-face table is empty"))).toBe(true)
  })

  it("无法解析的 costAssertion 与非法 skillType → issue（格式可修）", () => {
    const r = checkAnchorAssertions({
      killMath: [
        { characterDefId: 1407, source: "Q", damage: 3, skillType: "burst", costAssertion: "四个雷" },
        { characterDefId: 1407, source: "E", damage: 2, skillType: "被动" },
      ],
    }, DECK, stubTable())
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].costAssertion", "killMath[1].skillType"])
    expect(r.issues[0].message).toContain("cannot be parsed")
  })

  it("skillType 接受新三值（normal_attack|elemental_skill|burst）与旧两值（normal|elemental）", () => {
    const cases: Array<{ skillType: string; costAssertion: string }> = [
      { skillType: "burst", costAssertion: "3雷+2充能" },
      { skillType: "elemental_skill", costAssertion: "2雷" },
      { skillType: "elemental", costAssertion: "2雷" },
      { skillType: "normal_attack", costAssertion: "1雷+1无色" },
    ]
    for (const c of cases) {
      const r = checkAnchorAssertions({ killMath: [{ characterDefId: 1407, source: "s", damage: 1, ...c }] }, DECK, stubTable())
      expect(r.issues, c.skillType).toEqual([])
    }
    const bad = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "s", damage: 1, skillType: "normalAttack" }],
    }, DECK, stubTable())
    expect(bad.issues.map((i) => i.path)).toEqual(["killMath[0].skillType"])
  })

  it("killMath 不是数组 → issue；comboLines 缺席不报错", () => {
    const r = checkAnchorAssertions({ killMath: "3雷" }, DECK, stubTable())
    expect(r.issues.map((i) => i.path)).toEqual(["killMath"])
    expect(r.comboLines).toEqual([])
  })

  it("旁档可直接回喂（归一化断言再校核幂等）", () => {
    const first = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "Q", damage: 3, skillType: "burst", costAssertion: "4雷" }],
      comboLines: [{ name: "combo", requiredCardDefIds: [214071] }],
    }, DECK, stubTable())
    const sidecar = buildAnchorAssertionsSidecar({ check: first, deckCode: "deck-code", checkedAt: "2026-09-08T00:00:00.000Z" })
    expect(sidecar.version).toBe(ANCHOR_ASSERTIONS_VERSION)
    const second = checkAnchorAssertions(sidecar, DECK, stubTable())
    expect(second.issues.map((i) => i.path)).toEqual(first.issues.map((i) => i.path))
    expect(second.killMath[0].status).toBe("issue")
    expect(second.comboLines[0].status).toBe("ok")
  })
})

describe("checkAnchorAssertions（真实 @gi-tcg/data 事实表）", () => {
  const table = buildCardFaceTable()
  const deck: AnchorCheckDeck = { characters: [1407], cards: [214071] }
  const variantDeck: AnchorCheckDeck = { characters: [1407, 1703, 2201, 1401], cards: [214071] }

  it("雷神爆发：costAssertion 3雷+2充能 通过，4雷 报不一致", () => {
    const ok = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "奥义·梦想真说", damage: 3, skillType: "burst", costAssertion: "3雷+2充能" }],
    }, deck, table)
    expect(ok.issues).toEqual([])

    const bad = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "奥义·梦想真说", damage: 3, skillType: "burst", costAssertion: "4雷" }],
    }, deck, table)
    expect(bad.issues).toHaveLength(1)
    expect(bad.issues[0].path).toBe("killMath[0].costAssertion")
    expect(bad.issues[0].message).toContain('card-face cost "3electro+2energy"')
    expect(bad.killMath[0].status).toBe("issue")
  })

  it("纳西妲两个元素战技（17032 3草 / 17033 5草）：任一变体匹配即通过", () => {
    const tathata = checkAnchorAssertions({
      killMath: [{ characterDefId: 1703, source: "所闻遍计·真如", damage: 3, skillType: "elemental_skill", costAssertion: "5草" }],
    }, variantDeck, table)
    expect(tathata.issues).toEqual([])
    expect(tathata.killMath[0].status).toBe("ok")

    // 旧两值写法同样放行
    const legacy = checkAnchorAssertions({
      killMath: [{ characterDefId: 1703, source: "所闻遍计·真如", damage: 3, skillType: "elemental", costAssertion: "5草" }],
    }, variantDeck, table)
    expect(legacy.issues).toEqual([])

    // 命中另一变体（3草）也放行
    const base = checkAnchorAssertions({
      killMath: [{ characterDefId: 1703, source: "所闻遍计", damage: 2, skillType: "elemental_skill", costAssertion: "3草" }],
    }, variantDeck, table)
    expect(base.issues).toEqual([])

    // 纯水精灵两个水战技（22012 3水 / 22013 5水）同口径
    const hydro = checkAnchorAssertions({
      killMath: [{ characterDefId: 2201, source: "纯水精灵元素战技", damage: 2, skillType: "elemental_skill", costAssertion: "5水" }],
    }, variantDeck, table)
    expect(hydro.issues).toEqual([])
  })

  it("纳西妲：7草 全部变体都不匹配 → issue，文案列出各变体费用", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1703, source: "所闻遍计·真如", damage: 3, skillType: "elemental_skill", costAssertion: "7草" }],
    }, variantDeck, table)
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].path).toBe("killMath[0].costAssertion")
    expect(r.issues[0].message).toContain("card-face costs: 3dendro (skill 17032) / 5dendro (skill 17033)")
    expect(r.killMath[0].status).toBe("issue")
  })

  it("纯水精灵爆发为动态伤害：断言总值不拦截（unchecked + detail 注明 dynamic）", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 2201, source: "潮涌与激流", damage: 6, skillType: "burst" }],
    }, variantDeck, table)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("unchecked")
    expect(r.killMath[0].detail).toContain("dynamic")
    expect(r.unchecked.join("\n")).toContain("damage is dynamic")
  })

  it("菲谢尔普攻 base 2：damage=5 无 reactionPrereq → 仍 issue", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1401, source: "夜巡影翼", damage: 5, skillType: "normal_attack" }],
    }, variantDeck, table)
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(r.killMath[0].status).toBe("issue")
  })

  it("菲谢尔普攻 base 2：damage=5 带 reactionPrereq → 不报，unchecked 且 detail 含原文", () => {
    const r = checkAnchorAssertions({
      killMath: [{
        characterDefId: 1401,
        source: "夜巡影翼",
        damage: 5,
        skillType: "normal_attack",
        reactionPrereq: "quicken +1, Oz +2",
      }],
    }, variantDeck, table)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("unchecked")
    expect(r.killMath[0].detail).toContain("asserted with reactionPrereq (quicken +1, Oz +2); boosted total not statically verifiable")
    expect(r.killMath[0].reactionPrereq).toBe("quicken +1, Oz +2")
  })
})

describe("categorizeAnchorIssue（首轮合规率机械归类）", () => {
  it("机检文案 → 五类（含 damage 非数值这类纪律问题，不做兜底）", () => {
    const cases: Array<[string, string, string]> = [
      ["killMath[0].damage", "damage is missing or not a number", "missing-number"],
      ["killMath[0].characterDefId", "characterDefId is missing or not a number", "missing-number"],
      ["killMath[0].costAssertion", 'costAssertion "4electro" does not match the card-face cost "3electro+2energy": dice total 4 ≠ card-face 3; energy cost 0 ≠ card-face 2', "cost-mismatch"],
      ["killMath[0].costAssertion", 'costAssertion "四个雷" cannot be parsed — copy the deck-detail cost verbatim (number + element, e.g. "3electro" / "2void+1energy", terms joined with +)', "cost-mismatch"],
      ["killMath[0].damage", "damage=6 exceeds the skill's base damage 3 + 2 (reaction/buff allowance) — if it relies on a specific reaction/equipment bonus, state that in reactionPrereq", "damage-over-allowance"],
      ["killMath[1].damage", "damage=6 exceeds the base damage + 2 of every literal variant of this burst skill (card-face bases: 3 (skill 14073)) — …", "damage-over-allowance"],
      ["killMath[0].characterDefId", "character 1602 is not in the deck's characters (deck characters: 1407) — the anchor premise references a character the deck does not have", "not-in-deck"],
      ["comboLines[0].requiredCardDefIds[0]", "defId 113021 is not in the deck (deck cards: 214071) — the combo premise references a card the deck does not have", "not-in-deck"],
      ["killMath[0].skillType", 'skillType "normalAttack" is invalid (allowed: normal_attack|elemental_skill|burst)', "other"],
      ["", "output is not valid JSON", "other"],
    ]
    for (const [path, message, category] of cases) {
      expect(categorizeAnchorIssue(path, message), `${path}: ${message}`).toBe(category)
    }
  })

  it("归类只看固定措辞，不看 path 语义（costAssertion 之外的 damage 超量优先 damage 类）", () => {
    expect(categorizeAnchorIssue("killMath[0].damage", "damage=6 exceeds the base damage + 2")).toBe("damage-over-allowance")
    expect(categorizeAnchorIssue("killMath[0].damage", "no literal ground truth")).toBe("other")
  })

  it("cost-mismatch-reducible 不经文案通道产生（措辞与 cost-mismatch 完全同形）", () => {
    const message = 'costAssertion "2electro+2energy" does not match the card-face cost "3electro+2energy": dice total 2 ≠ card-face 3'
    expect(categorizeAnchorIssue("killMath[0].costAssertion", message)).toBe("cost-mismatch")
  })
})

describe("d1 可减费分类细化（cost-mismatch-reducible）", () => {
  const NO_MODS: CardFaceCostMods = { deducts: false, attaches: false, effectless: false }
  /** 蒂玛乌斯类 deductAllCost 支援牌 defId（桩里只需它是牌组中的减费源） */
  const DEDUCT_CARD = 322003
  const deductDeck: AnchorCheckDeck = { characters: [1407], cards: [214071, DEDUCT_CARD] }

  /** 牌表扫描面存在：仅 DEDUCT_CARD 带 deducts 证据（其余 = 查到、无证据） */
  function deductTable(): CardFaceTable {
    return {
      ...stubTable(),
      costModsOf: (id) => (id === DEDUCT_CARD ? { deducts: true, attaches: false, effectless: false } : NO_MODS),
    }
  }

  /** 牌表扫描面存在且全无减费证据 */
  function cleanTable(): CardFaceTable {
    return { ...stubTable(), costModsOf: () => NO_MODS }
  }

  /** 卡面 burst = 3雷+2充能：2雷+2充能 = 恰 −1 枚骰 */
  function costIssue(costAssertion: string, deck: AnchorCheckDeck, table: CardFaceTable) {
    return checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "奥义·梦想真说", damage: 3, skillType: "burst", costAssertion }],
    }, deck, table)
  }

  it("卡面费 −1 且有减费证据 → category=cost-mismatch-reducible；文案/路径/阻断不变", () => {
    const r = costIssue("2雷+2充能", deductDeck, deductTable())
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].path).toBe("killMath[0].costAssertion")
    expect(r.issues[0].category).toBe("cost-mismatch-reducible")
    // issue 本身不变：与无证据臂的文案逐字节一致，status 仍是 issue（不进 unchecked、不放行）
    const plain = costIssue("2雷+2充能", DECK, cleanTable())
    expect(r.issues[0].message).toBe(plain.issues[0].message)
    expect(r.killMath[0].status).toBe("issue")
  })

  it("卡面费 −1 但牌表无减费证据 → 仍 cost-mismatch", () => {
    const r = costIssue("2雷+2充能", DECK, cleanTable())
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].category).toBeUndefined()
    expect(categorizeAnchorIssue(r.issues[0].path, r.issues[0].message)).toBe("cost-mismatch")
  })

  it("其他差值（−2 / +1）即便有减费证据 → 仍 cost-mismatch", () => {
    for (const cost of ["1雷+2充能", "4雷+2充能"]) {
      const r = costIssue(cost, deductDeck, deductTable())
      expect(r.issues[0].category, cost).toBeUndefined()
      expect(categorizeAnchorIssue(r.issues[0].path, r.issues[0].message), cost).toBe("cost-mismatch")
    }
  })

  it("总数少 1 但元素构不成卡面 −1（卡面 2雷 断言 1冰）→ 不细化", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1407, source: "E", damage: 2, skillType: "elemental_skill", costAssertion: "1冰" }],
    }, deductDeck, deductTable())
    expect(r.issues).toHaveLength(1)
    expect(r.issues[0].category).toBeUndefined()
  })

  it("无牌表扫描面（costModsOf 缺省）→ 退化路径含 commons 202 ⇒ 偏宽归入可减费（口径见源码注释）", () => {
    const r = costIssue("2雷+2充能", deductDeck, stubTable())
    expect(r.issues[0].category).toBe("cost-mismatch-reducible")
  })

  it("首轮合规账通道落新类别（firstAttemptIssues 逐条归类）", () => {
    const failed = costIssue("2雷+2充能", deductDeck, deductTable())
    const sidecar = buildAnchorAssertionsSidecar({
      check: costIssue("2雷+2充能", deductDeck, cleanTable()),
      deckCode: "deck-code",
      attempts: 2,
      firstAttemptIssues: failed.issues,
      checkedAt: "2026-09-19T00:00:00.000Z",
    })
    expect(sidecar.firstAttemptIssues).toEqual([
      { path: "killMath[0].costAssertion", category: "cost-mismatch-reducible", message: failed.issues[0].message },
    ])
    // 无显式归类的旧通道行为不变（path+message 机械归类）
    expect(sidecar.killMath[0].status).toBe("issue")
  })
})

describe("buildAnchorAssertionsSidecar（首轮合规字段，增量 schema）", () => {
  const OK_ANCHOR = {
    killMath: [{ characterDefId: 1407, source: "Q", damage: 5, skillType: "burst", costAssertion: "3雷+2充能" }],
  }

  it("首轮即过：attempts=1，firstAttemptIssues 为空数组（JSON 往返不丢键）", () => {
    const check = checkAnchorAssertions(OK_ANCHOR, DECK, stubTable())
    expect(check.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check, deckCode: "deck-code", checkedAt: "2026-09-09T00:00:00.000Z" })
    expect(sidecar.attempts).toBe(1)
    expect(sidecar.firstAttemptIssues).toEqual([])
    const roundTripped = JSON.parse(JSON.stringify(sidecar)) as { attempts?: number; firstAttemptIssues?: unknown[] }
    expect(roundTripped.attempts).toBe(1)
    expect(roundTripped.firstAttemptIssues).toEqual([])
  })

  it("首轮失败：attempts=2，firstAttemptIssues 带 path/category/message 且逐条归类", () => {
    const failed = checkAnchorAssertions({
      killMath: [
        { characterDefId: 1602, source: "大扫除", damage: 4, skillType: "burst" },
        { characterDefId: 1407, source: "Q", damage: "很多", skillType: "burst", costAssertion: "4雷" },
      ],
    }, DECK, stubTable())
    expect(failed.issues.map((i) => i.path)).toEqual([
      "killMath[0].characterDefId",
      "killMath[1].costAssertion",
      "killMath[1].damage",
    ])
    const sidecar = buildAnchorAssertionsSidecar({
      check: checkAnchorAssertions(OK_ANCHOR, DECK, stubTable()),
      deckCode: "deck-code",
      attempts: 2,
      firstAttemptIssues: failed.issues,
      checkedAt: "2026-09-09T00:00:00.000Z",
    })
    expect(sidecar.attempts).toBe(2)
    // 2026-09-19 A 组 P6：damage「存在但非 JSON number」（"很多"）从 missing-number 细分为
    // invalid-number（`damage` 缺失仍是 missing-number；两键都在聚合口径内）
    expect(sidecar.firstAttemptIssues?.map((i) => i.category)).toEqual(["not-in-deck", "cost-mismatch", "invalid-number"])
    expect(sidecar.firstAttemptIssues?.[0]).toMatchObject({ path: "killMath[0].characterDefId", category: "not-in-deck" })
    expect(sidecar.firstAttemptIssues?.[2].message).toContain("must be a JSON number")
  })

  it("旧旁档（无 attempts/firstAttemptIssues 键）仍可回喂重算，新字段不影响判定", () => {
    const legacy = {
      version: ANCHOR_ASSERTIONS_VERSION,
      deckCode: "deck-code",
      killMath: [{ index: 0, characterDefId: 1407, source: "Q", damage: 6, skillType: "burst", costAssertion: "3雷+2充能", reactionPrereq: null, status: "issue", detail: "" }],
      comboLines: [],
      unchecked: [],
      checkedAt: "2026-09-08T00:00:00.000Z",
    }
    expect("attempts" in legacy).toBe(false)
    expect("firstAttemptIssues" in legacy).toBe(false)
    const r = checkAnchorAssertions(legacy, DECK, stubTable())
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(categorizeAnchorIssue(r.issues[0].path, r.issues[0].message)).toBe("damage-over-allowance")
  })
})

// ── P1-5：damage 阈值改 Σ 段口径（多段求和；2026-09-19）─────────────────────
describe("checkAnchorAssertions：damage 阈值多段求和（P1-5）", () => {
  const real = buildCardFaceTable()
  const TIGHNARI: AnchorCheckDeck = { characters: [1702], cards: [] }
  const SAYU: AnchorCheckDeck = { characters: [1507], cards: [311303] }

  function check(deck: AnchorCheckDeck, damage: number, skillType: string, extra: Record<string, unknown> = {}) {
    return checkAnchorAssertions(
      { killMath: [{ characterDefId: deck.characters[0], skillType, damage, ...extra }], comboLines: [] },
      deck,
      real,
    )
  }

  it("提纳里 17023（后台穿透 1 + 出战草伤 4，Σ=5）：4/6 不再误报；Σ+2=7 以上才报", () => {
    // 旧口径 damage[0]=1 ⇒ 阈值 3 ⇒ 4/6/8/10 全被误报（审计 F6）
    expect(check(TIGHNARI, 4, "burst").issues).toEqual([])
    expect(check(TIGHNARI, 6, "burst").issues).toEqual([])
    const eight = check(TIGHNARI, 8, "burst")
    expect(eight.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(eight.issues[0].message).toContain("exceeds the skill's base damage 5 + 2")
    expect(eight.issues[0].message).toContain("sum of every literal damage segment")
  }, 30000)

  it("早柚 E 15072（字面量 1 anemo）：P2 起变体集排除 prepared 15074 ⇒ 超余量被拦（旧口径被 dynamic 变体稀释成 unchecked）", () => {
    // 旧口径 baseDamageOf(15072) = undefined（dynamic）⇒ literal 为空 ⇒ 整腿 unchecked；
    // P1-5 起 Σ 收录闭包内字面量（15072 Σ=1）⇒ damage=2 落在 Σ+2 内，进 damageChecked 分支
    const ok2 = check(SAYU, 2, "elemental_skill")
    expect(ok2.issues).toEqual([])
    expect(ok2.killMath[0].status).toBe("ok")
    expect(ok2.killMath[0].detail).not.toContain("no literal ground truth")
    // P2（断点）：15074（prepared=true、dynamic、Σ=2）是**另一个 defId**（准备状态自动结算），
    // 不再进入源技能的余量窗口 ⇒ damage=5 不再被稀释成 unchecked，而是实打实超余量
    expect(ok2.killMath[0].basis?.variantDefIds).toEqual([15072])
    expect(ok2.killMath[0].basis?.threshold).toBe(3)
    const five = check(SAYU, 5, "elemental_skill")
    expect(five.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(five.issues[0].category).toBe("damage-over-allowance")
    expect(five.unchecked.join(" ")).not.toContain("damage is dynamic")
    // 声明式出口（第二波 P1）：把 5 拆成分量即可核查 —— 1 字面量 + 狼的末路 3（每实例一次）
    const declared = check(SAYU, 4, "elemental_skill", {
      damageBreakdown: { base: 1, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 3 }] },
    })
    expect(declared.issues).toEqual([])
    expect(declared.killMath[0].basis?.verdict).toBe("breakdown")
  }, 30000)

  it("早柚普攻 15071（Σ=2 physical）：3 放行；装备加成的 5 需**受控**前提才旁路", () => {
    expect(check(SAYU, 2, "normal_attack").issues).toEqual([])
    expect(check(SAYU, 3, "normal_attack").issues).toEqual([])
    // 2 + 3（狼的末路，每段各一次）= 5 ⇒ 超出 Σ+2：静态不可验证的总伤必须声明前提
    const five = check(SAYU, 5, "normal_attack")
    expect(five.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(five.issues[0].message).toContain("exceeds the skill's base damage 2 + 2")
    // 2026-09-19 A 组 P3：**自由文本不再旁路**——纯装备前提要么写受控对象、要么按超标处理
    const freeText = check(SAYU, 5, "normal_attack", { reactionPrereq: "狼的末路 +3（每个伤害实例各结算一次）" })
    expect(freeText.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(freeText.issues[0].message).toContain("is free text and no longer bypasses")
    expect(freeText.killMath[0].legs?.prereq).toBe("free-text")
    // 受控的**装备型**前提（无反应，只点名牌组里的 defId）仍可旁路
    const declared = check(SAYU, 5, "normal_attack", { reactionPrereq: { extraConditions: [311303], bonusPerInstance: 3 } })
    expect(declared.issues).toEqual([])
    expect(declared.unchecked.join(" ")).toContain("boosted total not statically verifiable")
    expect(declared.killMath[0].legs?.prereq).toBe("controlled")
    expect(declared.killMath[0].prereq?.note).toContain("controlled equipment/field prerequisites [311303]")
  }, 30000)
})


// ── 2026-09-19 A 组（P5/P6/P7/P9/P3；设计见 output/sayu-fix-verify-20260919/SCHEMA-PROPOSALS.md）──
describe("A 组 P6：数值域与类型纪律", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203, 1305], cards: [311303] }
  const one = (spec: Record<string, unknown>) =>
    checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", ...spec }], comboLines: [] }, D, real)

  it("数字串 / 负数 / 有伤害技能的 0 → invalid-number（缺失仍是 missing-number）", () => {
    const str = one({ damage: "9" })
    expect(str.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(str.issues[0].category).toBe("invalid-number")
    expect(str.issues[0].message).toContain("must be a JSON number")
    expect(str.killMath[0].damage).toBeNull()

    const neg = one({ damage: -1 })
    expect(neg.issues[0].category).toBe("invalid-number")
    expect(neg.issues[0].message).toContain("must be a positive number")

    const zero = one({ damage: 0 })
    expect(zero.issues[0].category).toBe("invalid-number")
    expect(zero.issues[0].message).toContain("deals damage")

    const missing = one({})
    expect(missing.issues[0].category).toBe("missing-number")
    expect(missing.issues[0].message).toContain("missing or not a number")
  }, 30000)

  it('skillDefId 写成 "#11043"（模型照抄卡面行的 # 前缀）→ invalid-number，回注文案点名「去 # 只留数字」', () => {
    const hash = one({ damage: 9, skillDefId: "#11043" })
    expect(hash.issues.map((i) => i.path)).toEqual(["killMath[0].skillDefId"])
    expect(hash.issues[0].category).toBe("invalid-number")
    expect(hash.issues[0].message).toContain("#11043")
    expect(hash.issues[0].message).toContain("write 11043")
    // 去 # 后的裸数字串仍是形状错误（严格数值通道不变，不做数字串兜底）
    const bare = one({ damage: 9, skillDefId: "11043" })
    expect(bare.issues.map((i) => i.path)).toEqual(["killMath[0].skillDefId"])
    expect(bare.issues[0].category).toBe("invalid-number")
  }, 30000)

  it("无伤害技能（宵宫元素战技 13052，卡面 damage[] 为空）写 0 是事实 → 放行", () => {
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1305, skillType: "elemental_skill", damage: 0, costAssertion: "1pyro" }],
      comboLines: [],
    }, D, real)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("ok")
    expect(r.killMath[0].legs?.damage).toBe("ok")
  }, 30000)
})

describe("A 组 P5：覆盖度 / source 对名 / skillDefId 精确变体", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303] }

  it("覆盖度腿：缺某角色的元素战技/爆发 → coverage-missing warning（不阻断）", () => {
    const r = checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9 }], comboLines: [] }, D, real)
    expect(r.issues).toEqual([])
    expect(r.killMath[0].status).toBe("ok")
    expect(r.warnings.filter((w) => w.category === "coverage-missing")).toHaveLength(3)
  }, 30000)

  it("P2 断点：按 skillType 展开时排除 prepared 变体 ⇒ 1507 E 写 4 在「松散」与「精确」两条路径上都被拦", () => {
    // 旧口径：松散路径把 prepared 15074（Σ=2）也算进余量 ⇒ 4 ≤ 2+2 放行
    const loose = checkAnchorAssertions({ killMath: [{ characterDefId: 1507, skillType: "elemental_skill", damage: 4 }], comboLines: [] }, D, real)
    expect(loose.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(loose.killMath[0].basis?.variantDefIds).toEqual([15072])
    expect(loose.killMath[0].basis?.threshold).toBe(3)
    const exact = checkAnchorAssertions({ killMath: [{ characterDefId: 1507, skillType: "elemental_skill", skillDefId: 15072, damage: 4 }], comboLines: [] }, D, real)
    expect(exact.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(exact.killMath[0].basis?.variantDefIds).toEqual([15072])
    expect(exact.killMath[0].basis?.threshold).toBe(3)
    // 显式点名 prepared 技能本身仍然合法（它有自己的卡面真值）
    const prepared = checkAnchorAssertions({ killMath: [{ characterDefId: 1507, skillType: "elemental_skill", skillDefId: 15074, damage: 3 }], comboLines: [] }, D, real)
    expect(prepared.issues).toEqual([])
    expect(prepared.killMath[0].basis?.variantDefIds).toEqual([15074])
  }, 30000)

  it("skillDefId 不属于该角色 / 与 skillType 矛盾 → skill-def-id-mismatch", () => {
    const r = checkAnchorAssertions({ killMath: [{ characterDefId: 1507, skillType: "elemental_skill", skillDefId: 11043, damage: 2 }], comboLines: [] }, D, real)
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].skillDefId"])
    expect(r.issues[0].category).toBe("skill-def-id-mismatch")
    const conflict = checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", skillDefId: 11041, damage: 2 }], comboLines: [] }, D, real)
    expect(conflict.issues[0].category).toBe("skill-def-id-mismatch")
    expect(conflict.issues[0].message).toContain("contradicts the declared skillType")
  }, 30000)

  it("source 与卡面技能名对名：不符 → source-mismatch warning；相符 → 无警告", () => {
    const bad = checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9, costAssertion: "3cryo+3energy", source: "完全不存在的技能" }], comboLines: [] }, D, real)
    expect(bad.issues).toEqual([])
    expect(bad.warnings.some((w) => w.category === "source-mismatch")).toBe(true)
    const good = checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9, costAssertion: "3cryo+3energy", source: "云开星落" }], comboLines: [] }, D, real)
    expect(good.warnings.some((w) => w.category === "source-mismatch")).toBe(false)
  }, 30000)
})

describe("A 组 P9：killsHp", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303] }
  const run = (spec: Record<string, unknown>) =>
    checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9, costAssertion: "3cryo+3energy", ...spec }], comboLines: [] }, D, real)

  it("killsHp > damage → kills-hp-unreachable；killsHp == damage 放行", () => {
    const over = run({ killsHp: 12 })
    expect(over.issues.map((i) => i.path)).toEqual(["killMath[0].killsHp"])
    expect(over.issues[0].category).toBe("kills-hp-unreachable")
    const ok = run({ killsHp: 9 })
    expect(ok.issues).toEqual([])
    expect(ok.killMath[0].killsHp).toBe(9)
  }, 30000)

  it("killsHp 非正整数（0 / 小数 / 数字串）→ invalid-number", () => {
    for (const bad of [0, 2.5, "9"]) {
      const r = run({ killsHp: bad })
      expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].killsHp"])
      expect(r.issues[0].category).toBe("invalid-number")
    }
  }, 30000)
})

describe("A 组 P7：per-leg status + basis 快照", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1507], cards: [311303] }
  const sayu = (spec: Record<string, unknown> = {}) => checkAnchorAssertions({
    killMath: [{ characterDefId: 1507, skillType: "elemental_skill", damage: 2, costAssertion: "3anemo", reactionPrereq: "requires swirl", ...spec }],
    comboLines: [],
  }, D, real)

  it("三腿各自成键（cost/damage/prereq），条目级 status 语义不变", () => {
    const r = sayu()
    expect(r.killMath[0].status).toBe("ok")
    expect(r.killMath[0].legs).toEqual({ cost: "ok", damage: "ok", prereq: "controlled" })
    expect(r.killMath[0].basis?.verdict).toBe("literal")
    // P2（断点）：prepared 15074 被排除 ⇒ 变体集只剩余源技能 15072（Σ=1、1 实例）
    expect(r.killMath[0].basis?.variantDefIds).toEqual([15072])
    expect(r.killMath[0].basis?.baseSums).toEqual([1])
    expect(r.killMath[0].basis?.threshold).toBe(3)
  }, 30000)

  it("成本腿缺失仍可让 damage 腿 ok（legs 解耦旧 status 混装）", () => {
    const r = checkAnchorAssertions({ killMath: [{ characterDefId: 1507, skillType: "elemental_skill", damage: 2 }], comboLines: [] }, D, real)
    expect(r.killMath[0].status).toBe("ok")
    expect(r.killMath[0].legs?.cost).toBe("unchecked")
    expect(r.killMath[0].legs?.damage).toBe("ok")
  }, 30000)

  it("旁档带 legs/basis/prereq（增量可选键），旧旁档回喂仍可重算", () => {
    const check = sayu()
    const sidecar = buildAnchorAssertionsSidecar({ check, deckCode: "deck", checkedAt: "2026-09-19T00:00:00.000Z" })
    expect(sidecar.killMath[0].legs).toEqual({ cost: "ok", damage: "ok", prereq: "controlled" })
    expect(sidecar.killMath[0].prereq?.controlled).toBe(true)
    const roundTripped = JSON.parse(JSON.stringify(sidecar)) as typeof sidecar
    const again = checkAnchorAssertions(roundTripped, D, real)
    expect(again.issues).toEqual([])
    expect(again.killMath[0].legs).toEqual(sidecar.killMath[0].legs)
  }, 30000)

  it("warnings 落旁档（覆盖度）：check.warnings 非空时 sidecar.warnings 存在且逐条带 category", () => {
    const check = checkAnchorAssertions({ killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9 }], comboLines: [] },
      { characters: [1104, 1507, 2203], cards: [311303] }, real)
    const sidecar = buildAnchorAssertionsSidecar({ check, deckCode: "deck", checkedAt: "2026-09-19T00:00:00.000Z" })
    expect(sidecar.warnings?.length).toBeGreaterThan(0)
    expect(sidecar.warnings?.every((w) => typeof w.category === "string")).toBe(true)
    expect(sidecar.firstAttemptIssues).toEqual([])
  }, 30000)
})

describe("A 组 P3：reactionPrereq 受控化与旁路收窄", () => {
  const real = buildCardFaceTable()
  const CRYO_HYDRO_ANEMO: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303] }
  const WITH_PYRO: AnchorCheckDeck = { characters: [1104, 1305], cards: [311303] }
  const entry = (prereq: unknown, deck: AnchorCheckDeck, spec: Record<string, unknown> = {}) => checkAnchorAssertions({
    killMath: [{ characterDefId: 1104, skillType: "burst", damage: 9, costAssertion: "3cryo+3energy", reactionPrereq: prereq, ...spec }],
    comboLines: [],
  }, deck, real)

  it("垃圾自由文本不再旁路（旧口径 damage=99 + 任意非空字符串全放行）", () => {
    const r = entry("zzz", CRYO_HYDRO_ANEMO, { damage: 99 })
    expect(r.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(r.killMath[0].legs?.prereq).toBe("free-text")
  }, 30000)

  it("受控反应前提：牌组可解释范围内的加成总伤仍旁路；超出上界（damage=99）⇒ issue", () => {
    // 7 基础 + 融化 2 = 9；damage=11 超过 Σ+2=9 但仍在牌组可解释上界内（7 + 1×(2 + 牌组字面增伤和)）⇒ 旁路
    const r = entry("requires melt (pyro aura on target)", CRYO_HYDRO_ANEMO, { damage: 11 })
    expect(r.issues).toEqual([])
    // 条目级 status 沿用旧公式（cost 腿通过即 ok）——被旁路的伤害腿要看 legs.damage（P7 的解耦点）
    expect(r.killMath[0].status).toBe("ok")
    expect(r.killMath[0].legs?.damage).toBe("unchecked")
    expect(r.killMath[0].legs?.prereq).toBe("controlled")
    expect(r.killMath[0].prereq).toMatchObject({ controlled: true, reaction: "melt", auraOnTarget: "pyro", expectedBonus: 2, reachable: false })
    expect(r.killMath[0].detail).toContain("boosted total not statically verifiable")
    // 第二波（缺口①收口）：damage=99 连「同时装备本牌组全部增伤源」都解释不了 ⇒ 旁路失效
    const wild = entry("requires melt (pyro aura on target)", CRYO_HYDRO_ANEMO, { damage: 99 })
    expect(wild.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(wild.issues[0].category).toBe("damage-over-allowance")
    expect(wild.issues[0].message).toContain("exceeds every total this deck can explain")
  }, 30000)

  it("damage-unexplained warning：落在旧 Σ+2 余量内但无声明的幅值（生成实测缺口①）", () => {
    // 1104 普攻 11041 Σ=2、damage=4（余量内 ⇒ 无 issue），但声明只解释 2 ⇒ 读数级 warning
    const r = checkAnchorAssertions({
      killMath: [{ characterDefId: 1104, skillType: "normal_attack", damage: 4, costAssertion: "1cryo+2void" }],
      comboLines: [],
    }, CRYO_HYDRO_ANEMO, real)
    expect(r.issues).toEqual([])
    const warn = r.warnings.find((w) => w.category === "damage-unexplained")
    expect(warn?.path).toBe("killMath[0].damage")
    expect(warn?.message).toContain("exceeds the 2 explained")
    // 声明分量后该读数消失（damage=4 = 2 基础 + 领域 1 + 冻结 1）
    const declared = checkAnchorAssertions({
      killMath: [{
        characterDefId: 1104, skillType: "normal_attack", damage: 4, costAssertion: "1cryo+2void",
        reactionPrereq: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 1 },
        damageBreakdown: { base: 2, instances: 1, sources: [{ source: "field", defId: 111042, bonusPerInstance: 1, generatedBy: 11042 }] },
      }],
      comboLines: [],
    }, CRYO_HYDRO_ANEMO, real)
    expect(declared.issues).toEqual([])
    expect(declared.warnings.some((w) => w.category === "damage-unexplained")).toBe(false)
    expect(declared.killMath[0].basis?.verdict).toBe("breakdown")
  }, 30000)

  it("附着可达性：无火源牌组报 reaction-unreachable warning；带火源角色则不报", () => {
    const noPyro = entry({ reaction: "melt" }, CRYO_HYDRO_ANEMO)
    expect(noPyro.warnings.some((w) => w.category === "reaction-unreachable")).toBe(true)
    expect(noPyro.killMath[0].prereq?.reachable).toBe(false)
    const withPyro = entry({ reaction: "melt" }, WITH_PYRO)
    expect(withPyro.warnings.some((w) => w.category === "reaction-unreachable")).toBe(false)
    expect(withPyro.killMath[0].prereq?.reachable).toBe(true)
  }, 30000)

  it("bonusPerInstance 两档判据：超反应可达上界 → issue；区间内但与卡面元素推导不符 → warning", () => {
    // 真错：融化永不 +3、扩散主目标恒 +0
    const impossible = entry({ reaction: "melt", bonusPerInstance: 3 }, WITH_PYRO)
    expect(impossible.issues.map((i) => i.path)).toEqual(["killMath[0].reactionPrereq"])
    expect(impossible.issues[0].category).toBe("reaction-bonus-mismatch")
    expect(impossible.issues[0].message).toContain("not achievable")
    const swirlUp = entry({ reaction: "swirl", bonusPerInstance: 1 }, CRYO_HYDRO_ANEMO)
    expect(swirlUp.issues.map((i) => i.category)).toEqual(["reaction-bonus-mismatch"])
    // 区间内但不等于「按本技能卡面伤害元素现算」的值：换元素效果可让其成立 ⇒ 只报读数
    const lower = entry({ reaction: "melt", bonusPerInstance: 1 }, WITH_PYRO)
    expect(lower.issues).toEqual([])
    expect(lower.warnings.map((w) => w.category)).toContain("reaction-bonus-unverified")
    expect(lower.warnings.find((w) => w.category === "reaction-bonus-unverified")?.message).toContain("element-conversion")
    const ok = entry({ reaction: "melt", bonusPerInstance: 2 }, WITH_PYRO)
    expect(ok.issues).toEqual([])
    expect(ok.warnings.some((w) => w.category === "reaction-bonus-unverified")).toBe(false)
    const swirl = entry({ reaction: "swirl" }, CRYO_HYDRO_ANEMO)
    expect(swirl.killMath[0].prereq?.expectedBonus).toBe(0)
    expect(swirl.killMath[0].prereq?.bonusUpperBound).toBe(0)
  }, 30000)

  it("换元素效果实例（生成实测）：物理普攻声明 frozen +1 → warning 而非 issue（重华叠霜领域把物理变冰元素）", () => {
    // 1507 / 1104 的普通攻击卡面是物理；带重华叠霜领域时真的按冰元素结算 ⇒ 冻结 +1 成立，
    // 但静态推导只认卡面元素（physical → +0）。旧口径（exact match）会把正确数字判错。
    const r = checkAnchorAssertions({
      killMath: [{
        characterDefId: 1507, skillType: "normal_attack", damage: 4, costAssertion: "1anemo+2void",
        reactionPrereq: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 1 },
      }],
      comboLines: [],
    }, CRYO_HYDRO_ANEMO, real)
    expect(r.issues).toEqual([])
    const warn = r.warnings.find((w) => w.category === "reaction-bonus-unverified")
    expect(warn?.path).toBe("killMath[0].reactionPrereq")
    expect(warn?.message).toContain("+0")
    expect(warn?.message).toContain("physical")
    expect(r.killMath[0].prereq).toMatchObject({ bonusPerInstance: 1, expectedBonus: 0, bonusUpperBound: 1 })
    // 同一形状换成超上界的 +2 仍是 issue（冻结不可能 +2）
    const bad = checkAnchorAssertions({
      killMath: [{
        characterDefId: 1507, skillType: "normal_attack", damage: 4, costAssertion: "1anemo+2void",
        reactionPrereq: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 2 },
      }],
      comboLines: [],
    }, CRYO_HYDRO_ANEMO, real)
    expect(bad.issues.map((i) => i.category)).toEqual(["reaction-bonus-mismatch"])
  }, 30000)

  it("未受控反应名 / extraConditions 牌表外 / 形状非法 → 各自类别", () => {
    const unknown = entry({ reaction: "sneeze" }, CRYO_HYDRO_ANEMO)
    expect(unknown.issues.map((i) => i.category)).toEqual(["reaction-unknown"])
    const outside = entry({ extraConditions: [999999] }, CRYO_HYDRO_ANEMO)
    expect(outside.issues.map((i) => i.category)).toEqual(["not-in-deck"])
    const empty = entry({ bonusPerInstance: 2 }, CRYO_HYDRO_ANEMO)
    expect(empty.issues.map((i) => i.category)).toEqual(["invalid-type"])
    const arr = entry([1, 2], CRYO_HYDRO_ANEMO)
    expect(arr.issues.map((i) => i.category)).toEqual(["invalid-type"])
  }, 30000)

  it("缺口②：extraConditions 接受**技能生成物**域（重华叠霜领域 111042 不再 not-in-deck）", () => {
    const field = entry({ reaction: "frozen", auraOnTarget: "hydro", extraConditions: [111042] }, CRYO_HYDRO_ANEMO)
    expect(field.issues).toEqual([])
    const alien = entry({ reaction: "frozen", auraOnTarget: "hydro", extraConditions: [111041], }, CRYO_HYDRO_ANEMO)
    // 111041 也是 11042 生成的重华叠霜领域（另一版本块）⇒ 合法
    expect(alien.issues).toEqual([])
    const unknown = entry({ reaction: "frozen", auraOnTarget: "hydro", extraConditions: [999999] }, CRYO_HYDRO_ANEMO)
    expect(unknown.issues.map((i) => i.category)).toEqual(["not-in-deck"])
  }, 30000)
})

// ── 第二波 P1/P8：damageBreakdown / damageRange（2026-09-19）──────────────
describe("第二波 P1/P8：killMath 伤害分量与分支区间", () => {
  const real = buildCardFaceTable()
  // d0 同族：1104（重云）生成重华叠霜领域 111042，牌组带狼的末路 311303
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303] }
  const km = (spec: Record<string, unknown>, deck: AnchorCheckDeck = D) =>
    checkAnchorAssertions({ killMath: [spec], comboLines: [] }, deck, real)
  const sayuNormal = (spec: Record<string, unknown> = {}) =>
    km({ characterDefId: 1507, skillType: "normal_attack", damage: 5, costAssertion: "1anemo+2void", ...spec })

  it("正向回归（docs §10.25 的「未做的口径取舍」）：1507 普攻 5 = 2 基础 + 狼末 3（每实例一次）", () => {
    const without = sayuNormal()
    // 无 breakdown：旧的 Σ+2 = 4 拦不住 5 ⇒ issue（这是本项要收口的那类误报）
    expect(without.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    const withBreakdown = sayuNormal({
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 3 }] },
    })
    expect(withBreakdown.issues).toEqual([])
    expect(withBreakdown.killMath[0].legs?.damage).toBe("ok")
    expect(withBreakdown.killMath[0].basis?.verdict).toBe("breakdown")
    expect(withBreakdown.killMath[0].damageBreakdown).toMatchObject({ base: 2, instances: 1, total: 5 })
    expect(withBreakdown.warnings.some((w) => w.category === "damage-unexplained")).toBe(false)
  }, 30000)

  it("反向：damage=99 + 任意 breakdown 声明被拦（分量算术对不上）", () => {
    const wild = sayuNormal({
      damage: 99,
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 3 }] },
    })
    expect(wild.issues.map((i) => i.path)).toEqual(["killMath[0].damage"])
    expect(wild.issues[0].category).toBe("breakdown-mismatch")
    expect(wild.issues[0].message).toContain("does not match damageBreakdown")
  }, 30000)

  it("base / instances 必须匹配某个候选变体（等号核对 Σ 段 × 段数）", () => {
    const wrongBase = sayuNormal({ damageBreakdown: { base: 3, instances: 1 } })
    expect(wrongBase.issues.map((i) => i.category)).toEqual(["breakdown-mismatch"])
    expect(wrongBase.issues[0].message).toContain("matches none of the candidate variants")
    const wrongInstances = sayuNormal({ damageBreakdown: { base: 2, instances: 2 } })
    expect(wrongInstances.issues.map((i) => i.category)).toEqual(["breakdown-mismatch"])
    const missing = sayuNormal({ damageBreakdown: { base: 2 } })
    expect(missing.issues.map((i) => i.category)).toEqual(["invalid-number"])
  }, 30000)

  it("equipment 分量对 bonusDamages 字面量集合核对（狼末 = [1, 3]）", () => {
    const ok1 = sayuNormal({ damage: 3, damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 1 }] } })
    expect(ok1.issues).toEqual([])
    const bad = sayuNormal({ damage: 4, damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 2 }] } })
    expect(bad.issues.map((i) => i.category)).toEqual(["breakdown-source-bonus-mismatch"])
    expect(bad.issues[0].message).toContain("literal bonusDamages")
    expect(bad.issues[0].message).toContain("[1, 3]")
    // 牌组里没有的卡 ⇒ 来源域外
    const outside = sayuNormal({ damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 312004, bonusPerInstance: 1 }] } })
    expect(outside.issues.map((i) => i.category)).toEqual(["breakdown-source-unknown"])
    expect(outside.issues[0].message).toContain("neither a deck card nor generated")
  }, 30000)

  it("缺口②：field 分量走「技能生成物」域（111042 由 11042 生成，+1 每实例）", () => {
    const ok = km({
      characterDefId: 1104, skillType: "normal_attack", damage: 4, costAssertion: "1cryo+2void",
      reactionPrereq: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 1 },
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "field", defId: 111042, bonusPerInstance: 1, generatedBy: 11042 }] },
    })
    expect(ok.issues).toEqual([])
    expect(ok.killMath[0].basis?.verdict).toBe("breakdown")
    expect(ok.killMath[0].damageBreakdown?.reaction?.reaction).toBe("frozen")
    // 生成者不符
    const wrongGen = km({
      characterDefId: 1104, skillType: "normal_attack", damage: 4,
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "field", defId: 111042, bonusPerInstance: 1, generatedBy: 15072 }] },
    })
    expect(wrongGen.issues.map((i) => i.category)).toEqual(["breakdown-source-unknown"])
    // kind 不符（summon vs field）
    const wrongKind = km({
      characterDefId: 1104, skillType: "normal_attack", damage: 4,
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "summon", defId: 111042, bonusPerInstance: 1 }] },
    })
    expect(wrongKind.issues.map((i) => i.category)).toEqual(["breakdown-source-unknown"])
    // 非本牌组生成物（表外 defId）⇒ 来源域外
    const alien = km({
      characterDefId: 1104, skillType: "normal_attack", damage: 4,
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "field", defId: 999999, bonusPerInstance: 1 }] },
    })
    expect(alien.issues.map((i) => i.category)).toEqual(["breakdown-source-unknown"])
  }, 30000)

  it("reaction 分量复用受控 prereq（缺省继承条目级；显式给出时走同一两档判据）", () => {
    const inherited = km({
      characterDefId: 1507, skillType: "normal_attack", damage: 3, costAssertion: "1anemo+2void",
      reactionPrereq: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 1 },
      damageBreakdown: { base: 2, instances: 1, sources: [] },
    })
    // 物理普攻 + 冻结：声明 1 在可达区间内（0…1）⇒ 身份核过（warning 提示换元素效果）
    expect(inherited.issues).toEqual([])
    expect(inherited.killMath[0].basis?.verdict).toBe("breakdown")
    expect(inherited.killMath[0].damageBreakdown?.reaction?.bonusPerInstance).toBe(1)
    expect(inherited.warnings.map((w) => w.category)).toContain("reaction-bonus-unverified")
    // 显式声明超上界的 +2 ⇒ issue（冻结不可能 +2）；总量按声明算 ⇒ 不再叠算术 issue
    const bad = km({
      characterDefId: 1507, skillType: "normal_attack", damage: 4,
      damageBreakdown: { base: 2, instances: 1, reaction: { reaction: "frozen", auraOnTarget: "hydro", bonusPerInstance: 2 } },
    })
    expect(bad.issues.map((i) => i.category)).toEqual(["reaction-bonus-mismatch"])
    expect(bad.killMath[0].basis?.verdict).toBe("breakdown-invalid")
  }, 30000)

  it("P8 damageRange：双界 = 分量集合 min/max 推出的区间，damage 必须落在界内", () => {
    const base = { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 1 }] }
    const ok = sayuNormal({ damage: 3, damageBreakdown: base, damageRange: { min: 3, max: 5 } })
    expect(ok.issues).toEqual([])
    expect(ok.killMath[0].damageBreakdown?.range).toEqual({ min: 3, max: 5 })
    const okMax = sayuNormal({ damage: 5, damageBreakdown: { ...base, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 3 }] }, damageRange: { min: 3, max: 5 } })
    expect(okMax.issues).toEqual([])
    const outside = sayuNormal({ damage: 6, damageBreakdown: base, damageRange: { min: 3, max: 5 } })
    expect(outside.issues.map((i) => i.category)).toContain("breakdown-mismatch")
    expect(outside.issues.some((i) => i.message.includes("outside the declared damageRange"))).toBe(true)
    const wrongBounds = sayuNormal({ damage: 4, damageBreakdown: base, damageRange: { min: 4, max: 5 } })
    expect(wrongBounds.issues.some((i) => i.message.includes("does not equal the interval implied"))).toBe(true)
    // 没有 breakdown 的 range：静态不可推 ⇒ warning（不阻断）
    const unverified = sayuNormal({ damage: 3, damageRange: { min: 3, max: 5 } })
    expect(unverified.issues).toEqual([])
    expect(unverified.warnings.map((w) => w.category)).toContain("range-unverified")
  }, 30000)

  it("P2 preparedFollowUp：必须在准备关系内；跨行动 scope 把总量拆成两段", () => {
    const ok = km({
      characterDefId: 1507, skillType: "elemental_skill", damage: 1, costAssertion: "3anemo",
      damageBreakdown: { base: 1, instances: 1, sources: [] },
      preparedFollowUp: { skillDefId: 15074, damage: 2 },
    })
    expect(ok.issues).toEqual([])
    expect(ok.killMath[0].preparedFollowUp).toEqual({ skillDefId: 15074, damage: 2 })
    // 不是本技能准备的后续（11043 是重云爆发）
    const wrong = km({
      characterDefId: 1507, skillType: "elemental_skill", damage: 3,
      preparedFollowUp: { skillDefId: 11043, damage: 2 },
    })
    expect(wrong.issues.map((i) => i.category)).toContain("prepared-follow-up-mismatch")
    // scope=includesPreparedFollowUp 时总量 = breakdown + follow-up
    const scoped = km({
      characterDefId: 1507, skillType: "elemental_skill", damage: 3, costAssertion: "3anemo",
      damageScope: "includesPreparedFollowUp",
      damageBreakdown: { base: 1, instances: 1, sources: [] },
      preparedFollowUp: { skillDefId: 15074, damage: 2 },
    })
    expect(scoped.issues).toEqual([])
    const scopedMismatch = km({
      characterDefId: 1507, skillType: "elemental_skill", damage: 4, costAssertion: "3anemo",
      damageScope: "includesPreparedFollowUp",
      damageBreakdown: { base: 1, instances: 1, sources: [] },
      preparedFollowUp: { skillDefId: 15074, damage: 2 },
    })
    expect(scopedMismatch.issues.map((i) => i.category)).toEqual(["breakdown-mismatch"])
    // scope 要配套 follow-up
    const missing = km({ characterDefId: 1507, skillType: "elemental_skill", damage: 1, damageScope: "includesPreparedFollowUp" })
    expect(missing.issues.map((i) => i.category)).toContain("prepared-follow-up-mismatch")
    // 后续技能自身的 damage 超上界（15074 卡面 Σ=2 且 dynamic ⇒ 只记 unchecked，不判死）
    const dynamic = km({
      characterDefId: 1507, skillType: "elemental_skill", damage: 1,
      damageBreakdown: { base: 1, instances: 1, sources: [] },
      preparedFollowUp: { skillDefId: 15074, damage: 9 },
    })
    expect(dynamic.issues).toEqual([])
    expect(dynamic.unchecked.join(" ")).toContain("has a dynamic damage component")
  }, 30000)

  it("旁档回喂幂等：带 damageBreakdown/damageRange/preparedFollowUp 的条目重算逐条一致", () => {
    const first = km({
      characterDefId: 1507, skillType: "normal_attack", damage: 5, costAssertion: "1anemo+2void",
      damageBreakdown: { base: 2, instances: 1, sources: [{ source: "equipment", defId: 311303, bonusPerInstance: 3 }] },
      damageRange: { min: 3, max: 5 },
    })
    expect(first.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check: first, deckCode: "deck", checkedAt: "2026-09-19T00:00:00.000Z" })
    expect(sidecar.killMath[0].damageBreakdown?.total).toBe(5)
    const again = checkAnchorAssertions(JSON.parse(JSON.stringify(sidecar)), D, real)
    expect(again.issues).toEqual([])
    expect(again.killMath[0].status).toBe(first.killMath[0].status)
    expect(again.killMath[0].basis?.verdict).toBe("breakdown")
  }, 30000)
})

// ── 第二波 P4：comboLines 结构化（2026-09-19）────────────────────────────
describe("第二波 P4：comboLines 数值断言接入机检", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303, 321013] }
  const combo = (spec: Record<string, unknown>) =>
    checkAnchorAssertions({ killMath: [], comboLines: [{ name: "c", requiredCardDefIds: [311303], ...spec }] }, D, real)

  it("earliestRound 数值域：负数 / 0 / 小数 ⇒ combo-round-invalid；正整数放行（显式 null 视为未填）", () => {
    for (const bad of [-3, 0, 2.5]) {
      const r = combo({ earliestRound: bad })
      expect(r.issues.map((i) => i.category)).toEqual(["combo-round-invalid"])
      expect(r.comboLines[0].status).toBe("issue")
    }
    expect(combo({ earliestRound: 1 }).issues).toEqual([])
    expect(combo({ earliestRound: null }).issues).toEqual([])
    expect(combo({}).issues).toEqual([])
  }, 30000)

  it("diceCost 复用 parseCostAssertion：不可解析 ⇒ combo-cost-mismatch", () => {
    const bad = combo({ diceCost: "约2same" })
    expect(bad.issues.map((i) => i.category)).toEqual(["combo-cost-mismatch"])
    expect(bad.issues[0].message).toContain("cannot be parsed")
    const ok = combo({ earliestRound: 1, diceCost: "3same" })
    expect(ok.issues).toEqual([])
    expect(ok.comboLines[0].diceCost).toBe("3same")
    const wrongType = combo({ diceCost: 3 })
    expect(wrongType.issues.map((i) => i.category)).toEqual(["invalid-type"])
  }, 30000)

  it("diceCost × steps：预算不得超过所列动作的卡面费用和；减费需在 steps 里点名", () => {
    const over = combo({ earliestRound: 1, diceCost: "4same", steps: [{ action: "playCard", cardDefId: 311303 }] })
    // 狼的末路卡面 3 骰（3same）⇒ 预算 4 超界
    expect(over.issues.map((i) => i.category)).toEqual(["combo-cost-mismatch"])
    expect(over.issues[0].message).toContain("at card-face prices")
    const ok = combo({ earliestRound: 1, diceCost: "3same", steps: [{ action: "playCard", cardDefId: 311303 }] })
    expect(ok.issues).toEqual([])
    // 低于卡面价：有减费源声明即放行（321013 在牌组内）
    const discounted = combo({
      earliestRound: 1, diceCost: "2same",
      steps: [{ action: "playCard", cardDefId: 311303, discountSourceDefIds: [321013] }],
    })
    expect(discounted.issues).toEqual([])
    expect(discounted.comboLines[0].steps?.[0].discountSourceDefIds).toEqual([321013])
  }, 30000)

  it("steps 的 defId 存在性与归属：牌组外卡 ⇒ not-in-deck；不属于本牌组任何角色的技能 ⇒ combo-step-unknown", () => {
    const outsideCard = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 999999 }] })
    expect(outsideCard.issues.map((i) => i.category)).toEqual(["not-in-deck"])
    const outsideSkill = combo({ earliestRound: 1, steps: [{ action: "useSkill", skillDefId: 13052 }] })
    expect(outsideSkill.issues.map((i) => i.category)).toEqual(["combo-step-unknown"])
    expect(outsideSkill.issues[0].message).toContain("not a skill of any of your characters")
    const okSkill = combo({ earliestRound: 1, steps: [{ action: "useSkill", skillDefId: 11042 }] })
    expect(okSkill.issues).toEqual([])
    const shape = combo({ earliestRound: 1, steps: [{ action: "playCard" }] })
    expect(shape.issues.map((i) => i.category)).toEqual(["invalid-type"])
  }, 30000)

  it("energyNeeded ≤ 所涉爆发技能的卡面 energy；与 diceCost 的 energy 项一致", () => {
    const over = combo({ earliestRound: 1, energyNeeded: 5, steps: [{ action: "useSkill", skillDefId: 11043 }] })
    expect(over.issues.map((i) => i.category)).toEqual(["combo-cost-mismatch"])
    expect(over.issues[0].message).toContain("exceeds the card-face energy")
    const ok = combo({ earliestRound: 1, energyNeeded: 3, steps: [{ action: "useSkill", skillDefId: 11043 }] })
    expect(ok.issues).toEqual([])
    const clash = combo({ earliestRound: 1, energyNeeded: 2, diceCost: "3cryo+3energy" })
    expect(clash.issues.map((i) => i.category)).toEqual(["combo-cost-mismatch"])
    expect(clash.issues[0].message).toContain("does not match the energy term of diceCost")
    const negative = combo({ earliestRound: 1, energyNeeded: -1 })
    expect(negative.issues.map((i) => i.category)).toEqual(["invalid-number"])
  }, 30000)

  it("requiredCardDefIds × steps 一致性 / 重复 ⇒ combo-cards-inconsistent warning（不阻断）", () => {
    const dup = combo({ earliestRound: 1, requiredCardDefIds: [311303, 311303] })
    expect(dup.issues).toEqual([])
    expect(dup.warnings.map((w) => w.category)).toContain("combo-cards-inconsistent")
    const unlisted = combo({
      earliestRound: 1, requiredCardDefIds: [311303],
      steps: [{ action: "playCard", cardDefId: 321013 }],
    })
    expect(unlisted.issues).toEqual([])
    expect(unlisted.warnings.map((w) => w.category)).toContain("combo-cards-inconsistent")
    expect(unlisted.warnings.find((w) => w.category === "combo-cards-inconsistent")?.message).toContain("321013")
  }, 30000)

  it("旁档回喂幂等：带 diceCost/steps/energyNeeded 的 comboLines 重算一致", () => {
    const first = combo({
      earliestRound: 2, diceCost: "3same", energyNeeded: 3,
      steps: [{ action: "playCard", cardDefId: 311303 }, { action: "useSkill", skillDefId: 11043 }],
      requiredCardDefIds: [311303],
    })
    expect(first.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check: first, deckCode: "deck", checkedAt: "2026-09-19T00:00:00.000Z" })
    expect(sidecar.comboLines[0].steps).toHaveLength(2)
    const again = checkAnchorAssertions(JSON.parse(JSON.stringify(sidecar)), D, real)
    expect(again.issues).toEqual([])
    expect(again.comboLines[0].status).toBe(first.comboLines[0].status)
  }, 30000)
})

// ── P-A（2026-09-27，W3.3 前置）：comboLine steps[] 的 milestone 谓词 ─────────
//
// 提案 `output/attribution-testdata/W3.3-anchor-milestone-schema-proposal.md` §3.1/§4。
// 分流纪律：形状/词表 = issue（进重试预算），语义（defId 归属 / 对账）= warning。
describe("P-A：comboLines 的 milestone 谓词（2026-09-27）", () => {
  const real = buildCardFaceTable()
  const D: AnchorCheckDeck = { characters: [1104, 1507, 2203], cards: [311303, 321013] }
  const combo = (spec: Record<string, unknown>) =>
    checkAnchorAssertions({ killMath: [], comboLines: [{ name: "c", requiredCardDefIds: [311303], ...spec }] }, D, real)
  /** 只看 milestone 语义腿的 warning（killMath 为空的 coverage-missing 与本批无关） */
  const milestoneWarnings = (r: ReturnType<typeof combo>) =>
    r.warnings.filter((w) => w.category === "milestone-not-in-deck" || w.category === "milestone-inconsistent")

  it("正例 A：milestone.when=[self.active.energy == 3] ⇒ 落键、无 issue / 无 warning", () => {
    const r = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.energy", op: "==", value: 3 }] } }],
    })
    expect(r.issues).toEqual([])
    expect(milestoneWarnings(r)).toEqual([])
    expect(r.comboLines[0].status).toBe("ok")
    expect(r.comboLines[0].steps?.[0].milestone).toEqual({
      when: [{ field: "self.active.energy", op: "==", value: 3 }],
      at: "after",
    })
  }, 30000)

  it("正例 B：hand.hasCard.<defId> == true + completeWhen + completionWindow:2 ⇒ 三个键都落旁档", () => {
    const r = combo({
      earliestRound: 2, completionWindow: 2,
      completeWhen: [{ field: "self.active.energy", op: ">=", value: 2 }],
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "hand.hasCard.311303", op: "==", value: true }], at: "before" } }],
    })
    expect(r.issues).toEqual([])
    expect(milestoneWarnings(r)).toEqual([])
    expect(r.comboLines[0].completeWhen).toEqual([{ field: "self.active.energy", op: ">=", value: 2 }])
    expect(r.comboLines[0].completionWindow).toBe(2)
    expect(r.comboLines[0].steps?.[0].milestone).toEqual({
      when: [{ field: "hand.hasCard.311303", op: "==", value: true }],
      at: "before",
    })
    // 旁档回喂幂等：归一化形态再过一遍形状闸与原判定一致
    const sidecar = buildAnchorAssertionsSidecar({ check: r, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    const again = checkAnchorAssertions(JSON.parse(JSON.stringify(sidecar)), D, real)
    expect(again.issues).toEqual([])
    expect(milestoneWarnings(again)).toEqual([])
    expect(again.comboLines[0].steps?.[0].milestone).toEqual(r.comboLines[0].steps?.[0].milestone)
    expect(again.comboLines[0].completionWindow).toBe(2)
  }, 30000)

  it("反例 A：白名单外字段 ⇒ milestone-unknown-field（issue，不阻断语义腿）", () => {
    const r = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.mana", op: "==", value: 3 }] } }],
    })
    expect(r.issues.map((i) => i.category)).toEqual(["milestone-unknown-field"])
    expect(r.issues[0].path).toBe("comboLines[0].steps[0].milestone.when[0].field")
    expect(r.comboLines[0].status).toBe("issue")
    // `$field` 动态引用同域：未知引用也按 unknown-field 报
    const ref = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.energy", op: ">=", value: "$self.active.mana" }] } }],
    })
    expect(ref.issues.map((i) => i.category)).toEqual(["milestone-unknown-field"])
  }, 30000)

  it("反例 B：禁用字段族 ⇒ milestone-forbidden-field（plan.flag / 动作史 / 对手手牌内容）", () => {
    const cases: Array<Record<string, unknown>> = [
      { field: "plan.flag.setup_done", op: "==", value: true },
      { field: "plan.turnFlag.tuned", op: "==", value: true },
      { field: "self.lastActionCase", op: "==", value: "useSkill" },
      { field: "self.skillUsedThisTurn.elemental_skill", op: "==", value: true },
      { field: "self.cardPlayedThisTurn.311303", op: "==", value: true },
      { field: "opp.hand.hasCardP.311303", op: ">=", value: 0.5 },
    ]
    for (const when of cases) {
      const r = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [when] } }] })
      expect(r.issues.map((i) => i.category), JSON.stringify(when)).toEqual(["milestone-forbidden-field"])
      expect(r.comboLines[0].status, JSON.stringify(when)).toBe("issue")
    }
    // 对手手牌**计数**是可见事实，不在禁用域内
    const count = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "opponent.hand.count", op: "<=", value: 3 }] } }],
    })
    expect(count.issues).toEqual([])
  }, 30000)

  it("反例 C：嵌套 anyOf ⇒ milestone-invalid；形状/算子/value/completionWindow 同族", () => {
    const nested = combo({
      earliestRound: 1,
      steps: [{
        action: "playCard", cardDefId: 311303,
        milestone: { when: [{ anyOf: [{ anyOf: [{ field: "self.active.energy", op: ">=", value: 2 }] }] }] },
      }],
    })
    expect(nested.issues.map((i) => i.category)).toEqual(["milestone-invalid"])
    expect(nested.issues[0].message).toContain("nested anyOf")
    expect(nested.comboLines[0].status).toBe("issue")

    const shape = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: 5 }] })
    expect(shape.issues.map((i) => i.category)).toEqual(["milestone-invalid"])
    expect(shape.issues[0].message).toContain("must be an object")

    // **修订（2026-09-27 W3.4-c 案①）**：`milestone.when: []` 原判 `milestone-invalid`，
    // 现为**合法显式占位**（`{when: [], at: "after"}`）⇒ 原断言已移入下一节「空占位」正例①。
    // 这里改为钉住该口径**不对称**的另一半：`completeWhen: []` 仍是 issue
    // （链完成谓词的空数组 = 恒真，语义与「链完成」相反；要缺省请整个省略该键）。
    const emptyCompleteWhen = combo({ earliestRound: 1, completeWhen: [] })
    expect(emptyCompleteWhen.issues.map((i) => i.category)).toEqual(["milestone-invalid"])
    expect(emptyCompleteWhen.issues[0].message).toContain("non-empty array")

    const badOp = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.energy", op: "~=", value: 2 }] } }] })
    expect(badOp.issues.map((i) => i.category)).toEqual(["milestone-invalid"])

    const badAt = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.energy", op: ">=", value: 2 }], at: "during" } }] })
    expect(badAt.issues.map((i) => i.category)).toEqual(["milestone-invalid"])

    const badValue = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.active.energy", op: "==", value: { nested: 1 } }] } }] })
    expect(badValue.issues.map((i) => i.category)).toEqual(["milestone-invalid"])

    const badWindow = combo({ earliestRound: 1, completionWindow: 0 })
    expect(badWindow.issues.map((i) => i.category)).toEqual(["milestone-invalid"])
    const badCompleteWhen = combo({ earliestRound: 1, completeWhen: "self.active.energy >= 2" })
    expect(badCompleteWhen.issues.map((i) => i.category)).toEqual(["milestone-invalid"])

    // 合法 anyOf（非嵌套）放行
    const anyOf = combo({
      earliestRound: 1,
      steps: [{
        action: "playCard", cardDefId: 311303,
        milestone: { when: [{ anyOf: [{ field: "self.active.energy", op: ">=", value: 2 }, { field: "hand.hasCard.311303", op: "==", value: true }] }] },
      }],
    })
    expect(anyOf.issues).toEqual([])
    expect(anyOf.comboLines[0].steps?.[0].milestone?.when).toHaveLength(1)
  }, 30000)

  it("语义腿（warning 级，不阻断）：牌表外 defId ⇒ milestone-not-in-deck；与 requiredCardDefIds 对账 ⇒ milestone-inconsistent", () => {
    const outside = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "hand.hasCard.999999", op: "==", value: true }] } }],
    })
    expect(outside.issues).toEqual([])
    expect(milestoneWarnings(outside).map((w) => w.category)).toEqual(["milestone-not-in-deck", "milestone-inconsistent"])
    expect(outside.comboLines[0].status).toBe("ok")

    const outsideChar = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [{ field: "self.characters.9999.energy", op: ">=", value: 2 }] } }],
    })
    expect(milestoneWarnings(outsideChar).map((w) => w.category)).toEqual(["milestone-not-in-deck"])
    expect(milestoneWarnings(outsideChar)[0].message).toContain("9999")

    const unlisted = combo({
      earliestRound: 1, completeWhen: [{ field: "hand.hasCard.321013", op: "==", value: true }],
      steps: [{ action: "playCard", cardDefId: 311303 }],
    })
    expect(unlisted.issues).toEqual([])
    expect(milestoneWarnings(unlisted).map((w) => w.category)).toEqual(["milestone-inconsistent"])
    expect(milestoneWarnings(unlisted)[0].message).toContain("321013")

    // 技能生成物（召唤/战斗状态）不属牌表域 ⇒ 不报 not-in-deck（宁漏勿误判）
    const generated = combo({
      earliestRound: 1,
      steps: [{ action: "useSkill", skillDefId: 11042, milestone: { when: [{ field: "self.summons.has.303225", op: "==", value: true }] } }],
    })
    expect(generated.issues).toEqual([])
    expect(milestoneWarnings(generated)).toEqual([])
  }, 30000)

  // ── 2026-09-27 W3.4-c 案①（P-A 侧）/ W3.4-d：空谓词 = 合法显式占位 ──────────
  //
  // 动机（W3.3.5-A 实测）：LLM 的 3/3 条链末步（playCard）都没有谓词，而 P-B 装载门
  // 是 all-or-nothing ⇒ 整链 skip。案①让作者侧能写「本步无里程碑」的**显式**占位，
  // 消费端按 per-step n/a 处理、不牵连全链。
  it("空占位 ①：milestone.when=[] ⇒ 零 issue、零语义 warning；at 缺省归一化为 after", () => {
    const r = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [] } }],
    })
    expect(r.issues).toEqual([])
    expect(milestoneWarnings(r)).toEqual([])
    expect(r.comboLines[0].status).toBe("ok")
    // 显式占位原样落键：`when: []` + 归一化 `at`
    expect(r.comboLines[0].steps?.[0].milestone).toEqual({ when: [], at: "after" })
    // `at` 显式写成 "before" 也合法：占位语义来自空 `when`，此时 `at` 无实际语义
    // （消费端按空谓词判 n/a），归一化照旧原样保留，不额外报 issue。
    const before = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [], at: "before" } }],
    })
    expect(before.issues).toEqual([])
    expect(before.comboLines[0].steps?.[0].milestone).toEqual({ when: [], at: "before" })
    // 相邻口径仍非法：`milestone: {}`（缺 `when` 键 ≠ 写空）⇔ 与反例 C 同族
    const noWhen = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303, milestone: {} }] })
    expect(noWhen.issues.map((i) => i.category)).toEqual(["milestone-invalid"])
    expect(noWhen.issues[0].message).toContain("must be an array")
  }, 30000)

  it("空占位 ②：占位落旁档的键结构逐字节锁定（`when: []` 原样、at 归一化）", () => {
    const r = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [] } }],
    })
    expect(r.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check: r, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    // 键序与取值逐字节锁定：milestone 键落 `steps[0]` 尾部，`when` 是空数组、`at` 归一化
    expect(JSON.stringify(sidecar.comboLines[0])).toBe(
      "{\"index\":0,\"name\":\"c\",\"earliestRound\":1,\"requiredCardDefIds\":[311303],\"diceNeeded\":null,\"status\":\"ok\",\"detail\":\"\","
      + "\"steps\":[{\"action\":\"playCard\",\"cardDefId\":311303,\"skillDefId\":null,\"discountSourceDefIds\":[],\"milestone\":{\"when\":[],\"at\":\"after\"}}]}",
    )
  }, 30000)

  it("空占位 ③：显式占位 vs 未写 milestone 的键差异（双向、逐字节）", () => {
    const withPlaceholder = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303, milestone: { when: [] } }],
    })
    const withoutKey = combo({ earliestRound: 1, steps: [{ action: "playCard", cardDefId: 311303 }] })
    expect(withPlaceholder.issues).toEqual([])
    expect(withoutKey.issues).toEqual([])
    // ① 占位 ⇒ 落 milestone 键（`when: []`）
    expect(withPlaceholder.comboLines[0].steps?.[0]).toHaveProperty("milestone")
    // ② 未写 ⇒ **不落**该键（旧旁档逐字节兼容的根基；下方「幂等」条钉住完整字节形态）
    expect(withoutKey.comboLines[0].steps?.[0]).not.toHaveProperty("milestone")
    const a = buildAnchorAssertionsSidecar({ check: withPlaceholder, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    const b = buildAnchorAssertionsSidecar({ check: withoutKey, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    expect(JSON.stringify(a.comboLines[0])).not.toBe(JSON.stringify(b.comboLines[0]))
    expect(JSON.stringify(b.comboLines[0])).toBe(
      "{\"index\":0,\"name\":\"c\",\"earliestRound\":1,\"requiredCardDefIds\":[311303],\"diceNeeded\":null,\"status\":\"ok\",\"detail\":\"\","
      + "\"steps\":[{\"action\":\"playCard\",\"cardDefId\":311303,\"skillDefId\":null,\"discountSourceDefIds\":[]}]}",
    )
  }, 30000)

  it("空占位 ④：占位旁档回喂幂等（重算零 issue、milestone 逐字节一致）", () => {
    const first = combo({
      earliestRound: 1,
      steps: [
        { action: "playCard", cardDefId: 311303, milestone: { when: [] } },
        { action: "useSkill", skillDefId: 11042, milestone: { when: [{ field: "self.summons.has.303225", op: "==", value: true }] } },
      ],
    })
    expect(first.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check: first, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    expect(sidecar.comboLines[0].steps?.[0].milestone).toEqual({ when: [], at: "after" })
    const again = checkAnchorAssertions(JSON.parse(JSON.stringify(sidecar)), D, real)
    expect(again.issues).toEqual([])
    expect(milestoneWarnings(again)).toEqual(milestoneWarnings(first))
    expect(JSON.stringify(again.comboLines[0])).toBe(JSON.stringify(sidecar.comboLines[0]))
  }, 30000)

  it("空占位 ⑤：占位不吞同链其它步的非空谓词校验（零回归）", () => {
    const mixed = combo({
      earliestRound: 1,
      steps: [
        { action: "playCard", cardDefId: 311303, milestone: { when: [] } },
        { action: "useSkill", skillDefId: 11042, milestone: { when: [{ field: "self.active.mana", op: "==", value: 1 }] } },
      ],
    })
    // 只有第 2 步的未知字段报 issue；第 1 步的占位照常落键
    expect(mixed.issues.map((i) => i.category)).toEqual(["milestone-unknown-field"])
    expect(mixed.issues[0].path).toBe("comboLines[0].steps[1].milestone.when[0].field")
    expect(mixed.comboLines[0].steps?.[0].milestone).toEqual({ when: [], at: "after" })
    expect(mixed.comboLines[0].steps?.[1].milestone).toEqual({ when: [], at: "after" })
  }, 30000)

  it("幂等：无 milestone/completeWhen 键的 comboLine ⇒ 旁档条目逐字节不变", () => {
    const withSteps = combo({
      earliestRound: 1,
      steps: [{ action: "playCard", cardDefId: 311303 }],
    })
    expect(withSteps.issues).toEqual([])
    const sidecar = buildAnchorAssertionsSidecar({ check: withSteps, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    // P-A 之前的条目形状（键序与取值）逐字节锁定：无 milestone 键 ⇒ 不落任何新键
    expect(JSON.stringify(sidecar.comboLines[0])).toBe(
      "{\"index\":0,\"name\":\"c\",\"earliestRound\":1,\"requiredCardDefIds\":[311303],\"diceNeeded\":null,\"status\":\"ok\",\"detail\":\"\","
      + "\"steps\":[{\"action\":\"playCard\",\"cardDefId\":311303,\"skillDefId\":null,\"discountSourceDefIds\":[]}]}",
    )
    const bare = combo({ earliestRound: 1 })
    const bareSidecar = buildAnchorAssertionsSidecar({ check: bare, deckCode: "deck", checkedAt: "2026-09-27T00:00:00.000Z" })
    expect(JSON.stringify(bareSidecar.comboLines[0])).toBe(
      "{\"index\":0,\"name\":\"c\",\"earliestRound\":1,\"requiredCardDefIds\":[311303],\"diceNeeded\":null,\"status\":\"ok\",\"detail\":\"\"}",
    )
    // 回归：无 milestone 的旁档回喂与原判定一致
    const again = checkAnchorAssertions(JSON.parse(JSON.stringify(sidecar)), D, real)
    expect(again.issues).toEqual([])
    expect(JSON.stringify(again.comboLines[0])).toBe(JSON.stringify(sidecar.comboLines[0]))
  }, 30000)
})
