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
 * fields-lint 第 4 类（卡面数值校核）测试：合成计划 + 桩 card-face 事实表（零网络）。
 * 同时回归 ①②③ 类 finding 的 kind 标注；末尾一组用真实 @gi-tcg/data 源码事实表
 * （buildCardFaceTable，纯本地扫描）证明费用腿与 damage_min 腿都会触发。
 */

import { describe, expect, it } from "vitest"
import { buildCardFaceTable, cardFaceEffectOf, type CardFaceCostMods, type CardFaceDef, type CardFaceTable } from "./card-face-table.js"
import { lintPlan, lintIssueLines, shouldFeedBackLint, LINT_ISSUE_MAX, REASON_IMMEDIACY_PATTERNS, REASON_IMMEDIACY_FREE_PATTERNS, isTimingAwareField, type PlanLintContext, type PlanLintFinding } from "./fields-lint.js"
import getData from "@gi-tcg/data"
import { probeFlagLatches } from "./pattern-stats.js"
import type { DecisionRuleV1, GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import { validateGamePlan } from "./validate.js"

function stubDef(over: Partial<CardFaceDef> & { defId: number; kind: CardFaceDef["kind"] }): CardFaceDef {
  return {
    sourceFile: "stub.ts",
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

/**
 * 桩表：`costMods` 缺省 = **不实现** `costModsOf`（可选方法；旧测试形态，c2 消费侧按
 * 「查不到」退化）；给出时 `costModsOf` 对未列出的**已知** defId 回三假对象、未知
 * defId 回 undefined（与 `card-face-table.ts` 的表格语义一致）。
 */
function stubTable(defs: CardFaceDef[], costMods?: ReadonlyMap<number, CardFaceCostMods>): CardFaceTable {
  const map = new Map(defs.map((d) => [d.defId, d]))
  const skillsOf = (charDefId: number): CardFaceDef[] => {
    const ch = map.get(charDefId)
    if (!ch || ch.kind !== "character") return []
    return ch.skillIds.map((id) => map.get(id)).filter((d): d is CardFaceDef => d !== undefined)
  }
  const table: CardFaceTable = {
    gameVersion: "v6.6.0",
    size: map.size,
    get: (id) => map.get(id),
    skillsOf,
    skillOfType: (charDefId, skillType) => skillsOf(charDefId).find((d) => d.skillType === skillType),
    baseDamageOf: (id) => {
      const d = map.get(id)
      return d && !d.dynamic ? d.damage[0] : undefined
    },
    effectOf: (id) => {
      const d = map.get(id)
      return d ? cardFaceEffectOf(d) : undefined
    },
  }
  if (costMods) {
    table.costModsOf = (id) => costMods.get(id) ?? (map.has(id) ? NO_MODS : undefined)
  }
  return table
}

/** 三假（查到了、无修正证据）；与 card-face-table.ts 的 NO_COST_MODS 同形 */
const NO_MODS: CardFaceCostMods = { deducts: false, attaches: false, effectless: false }

function plan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "linttest0001",
    parentPlanId: null,
    createdAt: "2026-09-08T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
  }
}

function cardFaceFindings(p: GamePlanV1, ctx: PlanLintContext) {
  return lintPlan(p, ctx).filter((f) => f.kind === "card-face")
}

const ELECTRO_CARD = 312010
const RAIDEN = 1407

/** 合成牌表定义（c2 组测试用同一份定义换不同的 `costModsOf` 实现） */
const STUB_DEFS: CardFaceDef[] = [
  stubDef({ defId: ELECTRO_CARD, kind: "card", costs: [{ element: "electro", count: 3 }] }),
  stubDef({ defId: RAIDEN, kind: "character", health: 10, skillIds: [14073, 14075] }),
  stubDef({ defId: 14073, kind: "skill", skillType: "burst", costs: [{ element: "electro", count: 3 }, { element: "energy", count: 2 }], damage: [{ type: "Electro", value: 3 }] }),
  stubDef({ defId: 14075, kind: "skill", skillType: "normal", dynamic: true, damage: [{ type: "Physical", value: 9 }] }),
  stubDef({ defId: 1602, kind: "character", health: 12, skillIds: [] }),
]

/** 缺省 ctx：表桩**不实现** `costModsOf`（可选方法；c2 的 id 判据按「无证据」退化） */
const ctx: PlanLintContext = { cardFace: stubTable(STUB_DEFS) }

/** useSkill 的技能持有者：从 when 的 self.active.defId 推导；数字 target 是对手侧目标 */
const OWNER = { field: "self.active.defId", op: "==", value: RAIDEN } as const
const OPP_TARGET = 1602

describe("lintPlan 第 4 类：卡面数值校核", () => {
  it("playCard 骰子闸低于卡面费用 → 疑似费用记错（under）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "打出雷楔",
    }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0]")
    expect(f[0].message).toContain("below the card cost 3electro")
    expect(f[0].message).toContain("always misses")
  })

  it("playCard 骰子闸高于卡面费用 → 启发式（over，规格 demo：>=4 vs 3 费）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "dice.electro+omni", op: ">=", value: 4 }],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "打出雷楔",
    }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("above the card cost 3electro (1 extra)")
    expect(f[0].message).toContain("heuristic")
  })

  it("闸值恰好等于费用 → 零发现（不误报）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "dice.electro+omni", op: ">=", value: 3 }],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "打出雷楔",
    }])
    expect(cardFaceFindings(p, ctx)).toHaveLength(0)
  })

  it("dice.total 闸 vs 骰子总费（充能不占骰）", () => {
    const p = plan([
      {
        priority: 1,
        when: [{ field: "dice.total", op: ">=", value: 2 }],
        then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
        reason: "总骰不足",
      },
      {
        priority: 2,
        when: [{ field: "dice.total", op: ">", value: 3 }],
        then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
        reason: "总骰偏高",
      },
    ])
    const f = cardFaceFindings(p, ctx)
    expect(f.map((x) => x.path)).toEqual(["rules[0]", "rules[1]"])
    expect(f[0].message).toContain("below the card cost 3electro")
    expect(f[1].message).toContain("above the card cost 3electro")
  })

  it("useSkill：持有者取自 when 的 self.active.defId，数字 target 是对手侧目标", () => {
    const under = plan([{
      priority: 1,
      when: [OWNER, { field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET },
      reason: "雷神 Q",
    }])
    const over = plan([{
      priority: 1,
      when: [OWNER, { field: "dice.electro+omni", op: ">=", value: 4 }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET },
      reason: "雷神 Q",
    }])
    const exact = plan([{
      priority: 1,
      when: [OWNER, { field: "dice.electro+omni", op: ">=", value: 3 }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET },
      reason: "雷神 Q",
    }])
    expect(cardFaceFindings(under, ctx)[0].message).toContain("skill burst (character 1407)")
    expect(cardFaceFindings(under, ctx)[0].message).toContain("below the card cost 3electro+2energy")
    expect(cardFaceFindings(over, ctx)[0].message).toContain("above the card cost 3electro+2energy")
    expect(cardFaceFindings(exact, ctx)).toHaveLength(0)
  })

  it("useSkill：推不出 self.active.defId 持有者 → 跳过费用校核（不再把 target 当持有者）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "useSkill", skill_type: "burst", target: RAIDEN },
      reason: "缺持有者条件",
    }])
    expect(cardFaceFindings(p, ctx)).toHaveLength(0)
  })

  it("useSkill：未知数字 target 不影响校核（target 只用于对手侧目标匹配）", () => {
    const p = plan([{
      priority: 1,
      when: [OWNER, { field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "useSkill", skill_type: "burst", target: 999999 },
      reason: "对手侧目标未知",
    }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("skill burst (character 1407)")
  })

  it("HP 阈值超过卡面上限 → 恒假；等于上限不报", () => {
    const impossible = plan([{
      priority: 1,
      when: [{ field: "opponent.characters.1602.hp", op: ">=", value: 13 }],
      then: { action_case: "elementalTuning" },
      reason: "诺艾尔 HP13",
    }])
    const ok = plan([{
      priority: 1,
      when: [{ field: "opponent.characters.1602.hp", op: ">=", value: 12 }],
      then: { action_case: "elementalTuning" },
      reason: "诺艾尔 HP12",
    }])
    const f = cardFaceFindings(impossible, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("exceeds this character's card-face HP cap 12")
    expect(cardFaceFindings(ok, ctx)).toHaveLength(0)
  })

  it("damage_min 超过基础伤害 + 2 → 启发式；dynamic 技能落信息级 finding（P1-5 不再静默放行）", () => {
    const tooHigh = plan([{
      priority: 1,
      when: [OWNER],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET, damage_min: 6 },
      reason: "雷神 Q 斩杀线",
    }])
    const headroom = plan([{
      priority: 1,
      when: [OWNER],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET, damage_min: 5 },
      reason: "雷神 Q 斩杀线",
    }])
    const dynamicSkill = plan([{
      priority: 1,
      when: [OWNER],
      then: { action_case: "useSkill", skill_type: "normal_attack", target: OPP_TARGET, damage_min: 99 },
      reason: "动态伤害技能",
    }])
    const f = cardFaceFindings(tooHigh, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("exceeds the skill's base damage 3 + 2")
    expect(f[0].message).toContain("heuristic")
    expect(cardFaceFindings(headroom, ctx)).toHaveLength(0)
    // P1-5：存在 dynamic 变体且断言超出字面量下界时，**不再静默放行**——落一条信息级
    // finding（静态不可验证，不代表断言错；文案自带 informational 标注）
    const dyn = cardFaceFindings(dynamicSkill, ctx)
    expect(dyn).toHaveLength(1)
    expect(dyn[0].message).toContain("cannot be verified statically (informational, not necessarily wrong)")
    expect(dyn[0].message).toContain("skill 14075")
  })

  it("无 ctx → 零 class-4；① ② ③ 类照常运行且 kind 正确", () => {
    const p = plan([
      { priority: 1, when: [{ field: "dice.electro+omni", op: ">=", value: 2 }], then: { action_case: "playCard", card_def_id: ELECTRO_CARD }, reason: "低闸" },
      { priority: 2, when: [{ field: "dice.electro+omni", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "完全重复" },
      { priority: 3, when: [{ field: "self.active.hp", op: ">", value: 5 }, { field: "self.active.hp", op: "<", value: 5 }], then: { action_case: "elementalTuning" }, reason: "空区间" },
    ])
    const withoutCtx = lintPlan(p)
    expect(withoutCtx.filter((f) => f.kind === "card-face")).toHaveLength(0)
    expect(withoutCtx.some((f) => f.kind === "chain")).toBe(true)
    expect(withoutCtx.some((f) => f.kind === "contradiction")).toBe(true)
    expect(lintPlan(p, ctx).filter((f) => f.kind === "card-face")).toHaveLength(1)
  })

  it("仅 cardFace 上下文即可完成费用/HP 校核（无资产数据）", () => {
    const faceOnly: PlanLintContext = {
      cardFace: stubTable([
        stubDef({ defId: ELECTRO_CARD, kind: "card", costs: [{ element: "electro", count: 3 }] }),
        stubDef({ defId: 1602, kind: "character", health: 12, skillIds: [] }),
      ]),
    }
    const p = plan([
      { priority: 1, when: [{ field: "dice.electro+omni", op: ">=", value: 4 }], then: { action_case: "playCard", card_def_id: ELECTRO_CARD }, reason: "高闸" },
      { priority: 2, when: [{ field: "self.characters.1602.hp", op: "==", value: 13 }], then: { action_case: "elementalTuning" }, reason: "HP13" },
    ])
    const f = cardFaceFindings(p, faceOnly)
    expect(f).toHaveLength(2)
    expect(f[0].message).toContain("above the card cost 3electro")
    expect(f[1].message).toContain("card-face HP cap 12")
  })

  it("角色/卡牌不可解析时跳过（存在性归 validate，lint 不重复报）", () => {
    const p = plan([
      { priority: 1, when: [{ field: "dice.electro+omni", op: ">=", value: 9 }], then: { action_case: "playCard", card_def_id: 999999 }, reason: "未知牌" },
      { priority: 2, when: [{ field: "self.active.defId", op: "==", value: 9999 }, { field: "dice.electro+omni", op: ">=", value: 9 }], then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET }, reason: "未知角色" },
      { priority: 3, when: [{ field: "opponent.characters.9999.hp", op: ">=", value: 99 }], then: { action_case: "elementalTuning" }, reason: "未知角色 HP" },
    ])
    expect(cardFaceFindings(p, ctx)).toHaveLength(0)
  })
})

describe("lintPlan 第 4 类 c2：when 点名费用修正来源 → under 降级 / 赋能跳腿（2026-09-19 P3）", () => {
  // 蒂玛乌斯 322003：块内 `e.deductAllCost()` ⇒ costModsOf(322003).deducts = true（c1 同口径）
  const DEDUCT_SUPPORT = 322003
  // 已知但三标志全假的支援（「查到了、无修正证据」）
  const PLAIN_SUPPORT = 332004
  const DEDUCT_MODS: CardFaceCostMods = { deducts: true, attaches: false, effectless: false }
  const UNDER = { field: "dice.electro+omni", op: ">=", value: 2 } as const
  const OVER = { field: "dice.electro+omni", op: ">=", value: 4 } as const

  const withMods = (entries: Array<[number, CardFaceCostMods]>): PlanLintContext => ({
    cardFace: stubTable(STUB_DEFS, new Map(entries)),
  })

  /** 3 雷费的雷楔 + 低于卡面费的闸（under），extra = when 里额外的条件 */
  const underRule = (extra: WhenConditionV1[] = []) =>
    plan([{
      priority: 1,
      when: [UNDER, ...extra],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "减费感知的低闸",
    }])

  it("under 闸 + self.supports.has.<deduct 源> → 降级 informational（无 suspected cost mistake）", () => {
    const p = underRule([{ field: `self.supports.has.${DEDUCT_SUPPORT}`, op: "==", value: true }])
    const f = cardFaceFindings(p, withMods([[DEDUCT_SUPPORT, DEDUCT_MODS]]))
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain(
      "below card-face cost, but the rule names a cost-reduction source — verify the reduction actually covers this action",
    )
    expect(f[0].message).toContain("card-face cost 3electro")
    expect(f[0].message).not.toContain("suspected cost mistake")
  })

  it("under 闸 + hasStatus 形态（出战 / 后台角色）→ 同样降级", () => {
    const byActive = underRule([{ field: `self.active.hasStatus.${DEDUCT_SUPPORT}`, op: "==", value: true }])
    const byCharacter = underRule([{ field: `self.characters.1602.hasStatus.${DEDUCT_SUPPORT}`, op: "==", value: true }])
    for (const p of [byActive, byCharacter]) {
      const f = cardFaceFindings(p, withMods([[DEDUCT_SUPPORT, DEDUCT_MODS]]))
      expect(f).toHaveLength(1)
      expect(f[0].message).toContain("names a cost-reduction source")
      expect(f[0].message).not.toContain("suspected cost mistake")
    }
  })

  it("under 闸 + hand.<card>.attached.202 → 降级（基础 ctx 无 costModsOf ⇒ 附着路径不依赖可选方法）", () => {
    const p = underRule([{ field: `hand.${ELECTRO_CARD}.attached.202`, op: "==", value: true }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("names a cost-reduction source")
    expect(f[0].message).not.toContain("suspected cost mistake")
  })

  it("under 闸 + hand.attached.202（任一手牌）→ 降级", () => {
    const p = underRule([{ field: "hand.attached.202", op: "==", value: true }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).not.toContain("suspected cost mistake")
  })

  it("under 闸 + 无任何减费条件 → 仍报 suspected cost mistake（假阳性防线不变）", () => {
    const f = cardFaceFindings(underRule(), ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("suspected cost mistake")
  })

  it("under 闸 + 实体 id 无 deducts 证据（三假对象 / 表无 costModsOf / 未知 id）→ 仍报", () => {
    const plain = underRule([{ field: `self.supports.has.${PLAIN_SUPPORT}`, op: "==", value: true }])
    // 三假对象：查到了、无证据
    expect(cardFaceFindings(plain, withMods([[PLAIN_SUPPORT, { deducts: false, attaches: true, effectless: false }]]))[0].message)
      .toContain("suspected cost mistake")
    // costModsOf 可选方法未实现的表桩（旧测试形态）：不抛错、按无证据处理
    expect(cardFaceFindings(plain, ctx)[0].message).toContain("suspected cost mistake")
    // 表里没有该 defId（undefined = 查不到）
    expect(cardFaceFindings(plain, withMods([]))[0].message).toContain("suspected cost mistake")
  })

  it("否定形态 / 未覆盖形态不算证据：attached.202 == false、countAttached、对手侧支援、anyOf 组", () => {
    const cases: WhenConditionV1[][] = [
      // 断言「没有」减费来源，不是证据
      [{ field: `hand.${ELECTRO_CARD}.attached.202`, op: "==", value: false }],
      // 数量字段（存在性形态不唯一，方案只列 attached 两形态）
      [{ field: "hand.countAttached.202", op: ">=", value: 1 }],
      // 对手侧支援是**对手的**减费来源，不解释我方费型
      [{ field: `opponent.supports.has.${DEDUCT_SUPPORT}`, op: "==", value: true }],
      // F4：anyOf 组整组跳过（与 ③④ 同分工）
      [{ anyOf: [{ field: `hand.${ELECTRO_CARD}.attached.202`, op: "==", value: true }] }],
    ]
    for (const extra of cases) {
      const f = cardFaceFindings(underRule(extra), withMods([[DEDUCT_SUPPORT, DEDUCT_MODS]]))
      expect(f).toHaveLength(1)
      expect(f[0].message).toContain("suspected cost mistake")
    }
  })

  it("赋能（hand.<card>.attached.206）→ 元素闸整腿跳过（无 finding）", () => {
    const p = underRule([{ field: `hand.${ELECTRO_CARD}.attached.206`, op: "==", value: true }])
    expect(cardFaceFindings(p, ctx)).toHaveLength(0)
    // 弱证据形态 hand.attached.206 同判
    const weak = underRule([{ field: "hand.attached.206", op: "==", value: true }])
    expect(cardFaceFindings(weak, ctx)).toHaveLength(0)
  })

  it("赋能只跳元素闸：dice.total 闸比的是骰子数量（206 保留数量、只作废颜色）→ 仍产出 finding", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "dice.total", op: ">=", value: 2 }, { field: `hand.${ELECTRO_CARD}.attached.206`, op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "总骰闸 + 赋能",
    }])
    const f = cardFaceFindings(p, ctx)
    // 闸没被跳掉（消息仍在讲 dice.total）；206 本身是减费来源 ⇒ under 走降级文案
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("dice.total")
    expect(f[0].message).toContain("names a cost-reduction source")
    expect(f[0].message).not.toContain("suspected cost mistake")
  })

  it("over 判据不回归：减费来源条件不改变 over 文案（预留骰语义仍成立）", () => {
    const p = plan([{
      priority: 1,
      when: [OVER, { field: `hand.${ELECTRO_CARD}.attached.202`, op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "高闸 + 减费来源",
    }])
    const f = cardFaceFindings(p, ctx)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("above the card cost 3electro (1 extra)")
    expect(f[0].message).toContain("heuristic")
    expect(f[0].message).not.toContain("cost-reduction source")
  })

  it("useSkill 分支同样降级（技能费用腿）", () => {
    const p = plan([{
      priority: 1,
      when: [OWNER, UNDER, { field: `self.supports.has.${DEDUCT_SUPPORT}`, op: "==", value: true }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET },
      reason: "雷神 Q 减费低闸",
    }])
    const f = cardFaceFindings(p, withMods([[DEDUCT_SUPPORT, DEDUCT_MODS]]))
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("skill burst (character 1407)")
    expect(f[0].message).toContain("names a cost-reduction source")
    expect(f[0].message).not.toContain("suspected cost mistake")
  })
})

describe("lintPlan 第 4 类 c2：真实 c1 证据表（蒂玛乌斯 deducts / 332004 三假）", () => {
  const real: PlanLintContext = { cardFace: buildCardFaceTable() }

  // 千岩牢固 312010：`.costSame(3)`（3 同色骰）⇒ `dice.total >= 2` 是 under 闸
  const ruleWith = (extra: WhenConditionV1[]) =>
    plan([{
      priority: 1,
      when: [{ field: "dice.total", op: ">=", value: 2 }, ...extra],
      then: { action_case: "playCard", card_def_id: ELECTRO_CARD },
      reason: "减费感知的低闸",
    }])

  it("蒂玛乌斯 322003（deducts=true）→ 降级；332004（三假）→ 仍报", () => {
    const deduct = cardFaceFindings(ruleWith([{ field: "self.supports.has.322003", op: "==", value: true }]), real)
    expect(deduct).toHaveLength(1)
    expect(deduct[0].message).toContain("names a cost-reduction source")
    expect(deduct[0].message).not.toContain("suspected cost mistake")
    const plain = cardFaceFindings(ruleWith([{ field: "self.supports.has.332004", op: "==", value: true }]), real)
    expect(plain).toHaveLength(1)
    expect(plain[0].message).toContain("suspected cost mistake")
  })
})

describe("lintPlan 第 4 类：真实卡面事实表（本地 @gi-tcg/data 源码，零网络）", () => {
  const real: PlanLintContext = { cardFace: buildCardFaceTable() }
  const NAHIDA = 1703
  const OCEANID = 2201
  const NAHIDA_OWNER = { field: "self.active.defId", op: "==", value: NAHIDA } as const

  it("useSkill 费用腿与 damage_min 腿都会触发", () => {
    // 雷电将军爆发 14073：3雷+2充能，字面量基础伤害 3（card-face-table.test.ts 同口径）
    const p = plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: RAIDEN }, { field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET, damage_min: 6 },
      reason: "雷神 Q 斩杀线",
    }])
    const f = cardFaceFindings(p, real)
    // 费用腿（2 < 3 雷）与 damage_min 腿（6 > 3 + 2）各一条
    expect(f.map((x) => x.message)).toEqual([
      expect.stringContaining("below the card cost 3electro+2energy"),
      expect.stringContaining("exceeds the skill's base damage 3 + 2"),
    ])
  })

  it("纳西妲双元素战技（17032 3草 / 17033 5草）：闸 5 能支付 5草 变体 → 不报 over", () => {
    const p = plan([{
      priority: 1,
      when: [NAHIDA_OWNER, { field: "dice.dendro+omni", op: ">=", value: 5 }],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET },
      reason: "所闻遍计·真如",
    }])
    expect(cardFaceFindings(p, real)).toHaveLength(0)
  })

  it("纳西妲：闸 2 连最便宜的 3草 变体都付不起 → 仍报 too-low", () => {
    const p = plan([{
      priority: 1,
      when: [NAHIDA_OWNER, { field: "dice.dendro+omni", op: ">=", value: 2 }],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET },
      reason: "所闻遍计",
    }])
    const f = cardFaceFindings(p, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("below the card cost 3dendro")
  })

  it("纳西妲：闸 6 超过最贵的 5草 变体 → 仍报 over", () => {
    const p = plan([{
      priority: 1,
      when: [NAHIDA_OWNER, { field: "dice.dendro+omni", op: ">=", value: 6 }],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET },
      reason: "所闻遍计·真如",
    }])
    const f = cardFaceFindings(p, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("above the card cost 5dendro (1 extra)")
  })

  it("纳西妲 damage_min：任一字面量变体满足即不报；全部超出才报并列各变体 base", () => {
    const ok = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET, damage_min: 4 },
      reason: "3草变体 base 2 + 2 余量",
    }])
    expect(cardFaceFindings(ok, real)).toHaveLength(0)

    const bad = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET, damage_min: 6 },
      reason: "两个变体都超出",
    }])
    const f = cardFaceFindings(bad, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("exceeds every literal variant's base damage + 2 (card-face bases: 2 (skill 17032) / 3 (skill 17033))")
  })

  it("纯水精灵爆发为 dynamic 伤害：damage_min 断言总值 → 信息级 finding（P1-5）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: OCEANID }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET, damage_min: 6 },
      reason: "潮涌与激流",
    }])
    const f = cardFaceFindings(p, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("cannot be verified statically (informational, not necessarily wrong)")
    expect(f[0].message).toContain("dynamic")
  })

  it("skill_def_id 精确指名：费用腿只看该技能（闸 3 对 17033 的 5草 → too-low）", () => {
    const exact = plan([{
      priority: 1,
      when: [NAHIDA_OWNER, { field: "dice.dendro+omni", op: ">=", value: 3 }],
      then: { action_case: "useSkill", skill_type: "elemental_skill", skill_def_id: 17033, target: OPP_TARGET },
      reason: "指定所闻遍计·真如",
    }])
    const f = cardFaceFindings(exact, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("skill #17033 (character 1703)")
    expect(f[0].message).toContain("below the card cost 5dendro")
    // 不指名时闸 3 能支付 3草 变体 → 不报（最宽松口径）
    const loose = plan([{
      priority: 1,
      when: [NAHIDA_OWNER, { field: "dice.dendro+omni", op: ">=", value: 3 }],
      then: { action_case: "useSkill", skill_type: "elemental_skill", target: OPP_TARGET },
      reason: "任一元素战技",
    }])
    expect(cardFaceFindings(loose, real)).toHaveLength(0)
  })

  it("skill_def_id 精确指名：damage_min 只看该技能基础伤害", () => {
    const ok = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_def_id: 17033, target: OPP_TARGET, damage_min: 5 },
      reason: "真如 base 3 + 2 余量",
    }])
    expect(cardFaceFindings(ok, real)).toHaveLength(0)

    const bad = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_def_id: 17033, target: OPP_TARGET, damage_min: 6 },
      reason: "超出真如 base",
    }])
    const f = cardFaceFindings(bad, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("skill #17033 (character 1703)")
    expect(f[0].message).toContain("exceeds the skill's base damage 3 + 2")
  })

  it("skill_def_id 存在性：不属于己方任一角色的技能 → finding", () => {
    const withDeck: PlanLintContext = { cardFace: buildCardFaceTable(), deck: { characters: [NAHIDA] } }
    const p = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_def_id: 999999, target: OPP_TARGET },
      reason: "未知技能",
    }])
    const f = cardFaceFindings(p, withDeck)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("then.skill_def_id 999999 is not a skill of any character in your deck (deck characters: 1703)")
    // 无 deck 上下文 → 跳过存在性校核（不误报）
    expect(cardFaceFindings(p, real)).toHaveLength(0)
    // 属于己方角色的技能 → 无 finding
    const ok = plan([{
      priority: 1,
      when: [NAHIDA_OWNER],
      then: { action_case: "useSkill", skill_def_id: 17033, target: OPP_TARGET },
      reason: "真如",
    }])
    expect(cardFaceFindings(ok, withDeck)).toHaveLength(0)
  })

  // C-N4（2026-09-20 静态工具审计修复）：卡面事实表为空/缺失 = 降级态，整腿跳过。
  // 修复前 `skillsOf` 恒 [] ⇒ known 恒空 ⇒ 每条 skill_def_id 都被误报「不属于本卡组、
  // 该规则永不命中」，并随 --repair 回注模型（把环境故障读成模型错误）。
  it("降级态：卡面表为空（size 0）→ skill_def_id 存在性校核整体跳过（不误报）", () => {
    const p = plan([
      { priority: 1, when: [NAHIDA_OWNER], then: { action_case: "useSkill", skill_def_id: 17033, target: OPP_TARGET }, reason: "纳西妲真如" },
      { priority: 2, when: [NAHIDA_OWNER], then: { action_case: "useSkill", skill_def_id: 11043, target: OPP_TARGET }, reason: "重云爆发（不在本卡组也不该被误报）" },
    ])
    const empty: PlanLintContext = { cardFace: stubTable([]), deck: { characters: [NAHIDA] } }
    expect(empty.cardFace?.size).toBe(0)
    expect(cardFaceFindings(p, empty)).toHaveLength(0)
    // 同一份计划在正常表下：17033 合法、11043 属于别的角色 ⇒ 只报后者
    const normal: PlanLintContext = { cardFace: buildCardFaceTable(), deck: { characters: [NAHIDA] } }
    const f = cardFaceFindings(p, normal)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("then.skill_def_id 11043")
  })

  it("降级态：只给 deck 不给 cardFace → 同样跳过（此前会因 known 为空而全量误报）", () => {
    const p = plan([{ priority: 1, when: [NAHIDA_OWNER], then: { action_case: "useSkill", skill_def_id: 17033, target: OPP_TARGET }, reason: "真如" }])
    expect(cardFaceFindings(p, { deck: { characters: [NAHIDA] } })).toHaveLength(0)
  })
})

describe("lintPlan 第 5 类：重复模式（repetition，纯结构、无 ctx 也跑）", () => {
  const LIYUE: Pick<DecisionRuleV1, "when" | "then"> = {
    when: [
      { field: "hand.hasCard.322008", op: "==", value: true },
      { field: "self.supports.count", op: "<=", value: 3 },
    ],
    then: { action_case: "playCard", card_def_id: 322008 },
  }

  function repetition(p: GamePlanV1) {
    return lintPlan(p).filter((f) => f.kind === "repetition")
  }

  it("P1 跨 phase 逐字复制 → 单条 finding，path 取首个 ruleRef，措辞给 hoist 建议", () => {
    const p = plan([])
    p.phases = [
      { phaseId: "early_game", when: [], rules: [{ priority: 20, ...LIYUE, reason: "r0" }] },
      { phaseId: "mid_game", when: [], rules: [{ priority: 47, ...LIYUE, reason: "r1" }] },
      { phaseId: "late_game", when: [], rules: [{ priority: 66, ...LIYUE, reason: "r2" }] },
    ]
    const f = repetition(p)
    // 三份副本本身也构成一个克隆家族 + P3b（hasCard 与 card_def_id 同卡）——
    // 这里只钉 P1 那一条
    const crossScope = f.filter((x) => x.message.includes("hoist to ONE global rule"))
    expect(crossScope).toHaveLength(1)
    expect(crossScope[0].path).toBe("phase:early_game:20")
    expect(crossScope[0].message).toContain("byte-identical rule in 3 scopes")
  })

  it("P3a/P3b/P5 → safe to delete 措辞", () => {
    const p = plan([
      {
        priority: 1,
        when: [{ field: "self.active.defId", op: "==", value: 1407 }, { field: "dice.electro+omni", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 14073 },
        reason: "raiden burst",
      },
      {
        priority: 2,
        when: [{ field: "hand.hasCard.312010", op: "==", value: true }],
        then: { action_case: "playCard", card_def_id: 312010 },
        reason: "play the card",
      },
    ])
    p.opening.mulligan = [{ keep: { cardDefId: 322008 }, toss: {}, reason: "empty toss" }]
    const f = repetition(p)
    const messages = f.map((x) => x.message).join("\n")
    expect(messages).toContain("safe to delete")
    expect(f.some((x) => x.message.includes("self.active.defId == X while then.skill_def_id"))).toBe(true)
    expect(f.some((x) => x.message.includes("repeat hand.hasCard.X == true"))).toBe(true)
    expect(f.some((x) => x.message.includes("safe to delete the empty key"))).toBe(true)
    // path 恒为合法 ruleRef 或 opening:0
    for (const x of f) expect(x.path === "opening:0" || /^(global|phase:[^:]+):-?\d+/.test(x.path)).toBe(true)
  })

  it("P2/P4 → review 措辞（不自动判死）", () => {
    const p = plan([
      {
        priority: 1,
        when: [{ field: "hand.hasCard.322006", op: "==", value: true }, { field: "dice.total", op: ">=", value: 5 }],
        then: { action_case: "playCard", card_def_id: 322006 },
        reason: "a",
      },
      {
        priority: 3,
        when: [{ field: "hand.hasCard.321008", op: "==", value: true }, { field: "dice.total", op: ">=", value: 5 }],
        then: { action_case: "playCard", card_def_id: 321008 },
        reason: "b",
      },
      {
        priority: 5,
        when: [{ field: "opp.threat.lethal", op: "==", value: true }, { field: "dice.total", op: ">=", value: 1 }],
        then: { action_case: "switchActive", target: "opponent.active" },
        reason: "defensive switch",
      },
      {
        priority: 7,
        when: [{ field: "dice.electro+omni", op: ">=", value: 2 }, { field: "dice.geo+omni", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: "elemental_skill" },
        reason: "double gate",
      },
    ])
    const f = repetition(p)
    expect(f.some((x) => x.message.includes("clone family of 2 rules") && x.message.includes("review whether the discriminating condition"))).toBe(true)
    expect(f.some((x) => x.message.includes("gate on dice.total >= 1") && x.message.includes("safe to delete"))).toBe(true)
    expect(f.some((x) => x.message.includes("two or more dice gates") && x.message.includes("review"))).toBe(true)
  })

  it("无冗余计划 → 零 repetition finding；① ② ③ 类行为不变", () => {
    const p = plan([
      { priority: 1, when: [{ field: "dice.geo+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "switchActive", target: "opponent.active" }, reason: "b" },
    ])
    expect(repetition(p)).toHaveLength(0)
    const dup = plan([
      { priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "b" },
    ])
    const all = lintPlan(dup)
    expect(all.some((f) => f.kind === "chain")).toBe(true)
    expect(all.some((f) => f.kind === "repetition")).toBe(true)
  })

  it("压缩提示词控制臂（opts.repetition=false）：⑤ 整批不产出，①②③ 类 finding 逐条不变", () => {
    const dup = plan([
      { priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "b" },
    ])
    const on = lintPlan(dup)
    const off = lintPlan(dup, undefined, { repetition: false })
    expect(on.some((f) => f.kind === "repetition")).toBe(true)
    expect(off.some((f) => f.kind === "repetition")).toBe(false)
    // ①②③ 类 finding 与 on 态逐条相等（只有 ⑤ 被关掉）
    const nonRepetition = (fs: PlanLintFinding[]) => fs.filter((f) => f.kind !== "repetition")
    expect(nonRepetition(off)).toEqual(nonRepetition(on))
    // 显式 true 与缺省等价
    expect(lintPlan(dup, undefined, { repetition: true })).toEqual(on)
  })
})

describe("lintPlan 第 6 类：旗标链（sequence，纯结构、无 ctx 也跑；2026-09-15）", () => {
  const sequence = (p: GamePlanV1) => lintPlan(p).filter((f) => f.kind === "sequence")
  /** 5 个既有子类（2026-09-15）：按 message 子串筛，latch（判据 B）单列 */
  const deadEnds = (p: GamePlanV1) => sequence(p).filter((f) => f.message.includes("dead-end flag"))
  const saturation = (p: GamePlanV1) => sequence(p).filter((f) => f.message.includes("resource saturation"))
  const CHAIN_SETUP: DecisionRuleV1 = {
    priority: 1,
    when: [{ field: "round", op: "<=", value: 2 }],
    then: { action_case: "elementalTuning" },
    reason: "set combo",
    sets: ["combo"],
  }
  const CHAIN_READ: DecisionRuleV1 = {
    priority: 2,
    when: [{ field: "plan.flag.combo", op: "==", value: true }],
    then: { action_case: "useSkill", skill_type: "burst" },
    reason: "combo payoff",
  }

  it("(a) dead-end：规则写旗标但全树无读侧 → path = 写侧规则，write-without-read 措辞", () => {
    // 该计划同时命中判据 B（latch：sets 写的 game 旗标不复位）——本用例只看 dead-end
    const f = deadEnds(plan([CHAIN_SETUP]))
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("global:1")
    expect(f[0].message).toBe("flag 'game:combo' is set but never read — dead-end flag (write-without-read)")
    // 回合作用域规范化成 turn: 前缀；写了也有读侧时不报
    const turnOnly = deadEnds(plan([{ ...CHAIN_SETUP, sets: undefined, setsTurn: ["prep"] }]))
    expect(turnOnly[0].message).toContain("flag 'turn:prep' is set but never read")
    expect(deadEnds(plan([CHAIN_SETUP, CHAIN_READ]))).toHaveLength(0)
  })

  it("(b) orphan：规则读旗标但全树无写侧 → path = 读侧规则", () => {
    const f = sequence(plan([{ priority: 3, when: [{ field: "plan.turnFlag.ghost", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "reads a flag nobody sets" }]))
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("global:3")
    expect(f[0].message).toBe("flag 'turn:ghost' is read but never set (orphan read)")
  })

  it("(c) diluted：序列字段引用全在 anyOf 内（plan.flag 与 history.* 各一例）→ path = 规则自身", () => {
    const f = sequence(plan([
      {
        priority: 5,
        when: [{ anyOf: [{ field: "plan.flag.combo", op: "==", value: true }] }, { field: "dice.total", op: ">=", value: 1 }],
        then: { action_case: "declareEnd" },
        reason: "flag read only inside anyOf",
      },
      {
        priority: 6,
        when: [{ anyOf: [{ field: "self.skillUsedThisTurn.burst", op: "==", value: true }, { field: "self.cardPlayedThisTurn.312010", op: "==", value: true }] }],
        then: { action_case: "elementalTuning" },
        reason: "history read only inside anyOf",
      },
    ])).filter((x) => x.message.includes("diluted read"))
    expect(f.map((x) => x.path)).toEqual(["global:5", "global:6"])
    for (const x of f) {
      expect(x.message).toBe("sequence field read only inside anyOf (diluted read) — make it a conjunction so the setup is actually required")
    }
    // 同一条规则里顶层合取另有序列字段引用 → 不算稀释（不报）
    const conjunctive = sequence(plan([
      CHAIN_SETUP,
      {
        priority: 7,
        when: [{ field: "plan.flag.combo", op: "==", value: true }, { anyOf: [{ field: "self.lastActionCase", op: "==", value: "useSkill" }] }],
        then: { action_case: "elementalTuning" },
        reason: "flag required, history merely preferred",
      },
    ])).filter((x) => x.message.includes("diluted read"))
    expect(conjunctive).toHaveLength(0)
  })

  it("(d) inverse pair：then 相同的正反读对 → path = 读 == false 的 fallback 规则，message 指名对照规则", () => {
    const f = sequence(plan([
      CHAIN_SETUP,
      CHAIN_READ,
      { priority: 8, when: [{ field: "plan.flag.combo", op: "==", value: false }, { field: "round", op: ">=", value: 4 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "fallback" },
      { priority: 9, when: [{ field: "plan.flag.combo", op: "==", value: true }, { field: "round", op: "<=", value: 4 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "primary" },
    ])).filter((x) => x.message.includes("inverse-read"))
    // CHAIN_SETUP / CHAIN_READ 已构成正常链 → 只剩正反读对一条
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("global:8")
    expect(f[0].message).toBe("same then as global:9 but reads flag 'game:combo' == false vs its == true (inverse-read fallback shadows the chain's net contribution)")
  })

  it("(e) saturation setup：链 setup 的 when 含能量饱和闸 → path = setup 规则；字面量/其它 op 不报", () => {
    const saturated: DecisionRuleV1 = {
      priority: 3,
      when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }],
      then: { action_case: "elementalTuning" },
      reason: "set burstReady only when energy is full",
      sets: ["burstReady"],
    }
    const payoff: DecisionRuleV1 = { priority: 4, when: [{ field: "plan.flag.burstReady", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst payoff" }
    const f = saturation(plan([saturated, payoff]))
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("global:3")
    expect(f[0].message).toBe('chain setup gated on resource saturation (>= "$self.active.maxEnergy"); this entrance is statistically rare (setup-never-fires failure mode) — prefer an energy-progress interval (e.g. energy >= 1 and energy < max) or a flag-based progress marker')
    // 角色作用域动态引用同样按实际引用渲染 `<ref>`（2026-09-15 第六轮文案：resource saturation）
    const charScoped: DecisionRuleV1 = {
      ...saturated,
      priority: 5,
      when: [{ field: "self.characters.1404.energy", op: ">=", value: "$self.characters.1404.maxEnergy" }],
    }
    const charFindings = saturation(plan([charScoped, { ...payoff, priority: 6 }]))
    expect(charFindings).toHaveLength(1)
    expect(charFindings[0].message).toContain('(>= "$self.characters.1404.maxEnergy")')
    expect(charFindings[0].message).toContain("this entrance is statistically rare")
    // 字面量上界 / 非 >= / 非 .energy 字段 → 都不算饱和闸
    for (const gate of [
      { field: "self.active.energy", op: ">=" as const, value: 3 },
      { field: "self.active.energy", op: ">" as const, value: "$self.active.maxEnergy" },
      { field: "self.active.energy", op: ">=" as const, value: "$self.active.hp" },
      { field: "self.active.hp", op: ">=" as const, value: "$self.active.maxEnergy" },
    ]) {
      expect(saturation(plan([{ ...saturated, when: [gate] }, payoff]))).toHaveLength(0)
    }
  })

  it("反例：合规进度链（写→只读 true、顶层合取）→ 全部 sequence finding 归零", () => {
    const p = plan([
      CHAIN_SETUP,
      CHAIN_READ,
      { priority: 3, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, reason: "closing rule" },
    ])
    // 只读 true 的路线进度标记没有 false 分支死锁，不再按 latch 误报
    expect(sequence(p)).toHaveLength(0)
    // 换成回合作用域（每回合自动复位）⇒ latch 也不报，整类零 finding
    const turnScoped = plan([
      { ...CHAIN_SETUP, sets: undefined, setsTurn: ["combo"] },
      { ...CHAIN_READ, when: [{ field: "plan.turnFlag.combo", op: "==", value: true }] },
      { priority: 3, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, reason: "closing rule" },
    ])
    expect(sequence(turnScoped)).toHaveLength(0)
  })

  it("门控：sequence=false 不产出 ⑥（①②③⑤ 逐条不变）；repetition=false 不影响 ⑥", () => {
    const dirty = plan([CHAIN_SETUP])
    const on = lintPlan(dirty)
    const off = lintPlan(dirty, undefined, { sequence: false })
    expect(on.some((f) => f.kind === "sequence")).toBe(true)
    expect(off.some((f) => f.kind === "sequence")).toBe(false)
    const nonSequence = (fs: PlanLintFinding[]) => fs.filter((f) => f.kind !== "sequence")
    expect(nonSequence(off)).toEqual(nonSequence(on))
    // 显式 true 与缺省等价
    expect(lintPlan(dirty, undefined, { sequence: true })).toEqual(on)
    // ⑤ 的门控与 ⑥ 独立：`--compression-prompt off` 只关 repetition
    const repOff = lintPlan(dirty, undefined, { repetition: false })
    expect(repOff.some((f) => f.kind === "sequence")).toBe(true)
    expect(nonSequence(lintPlan(dirty, undefined, { repetition: false, sequence: false }))).toEqual(nonSequence(on))
    // 回注行形态：`<path> <message>`（英文、无中文）
    const lines = lintIssueLines(on)
    expect(lines[0]).toMatch(/^global:1 flag 'game:combo' is set but never read/)
    for (const l of lines) expect(l).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

describe("lintIssueLines（回注 issue 行；author 侧 lint 回注通道，2026-09-13）", () => {
  const findings: PlanLintFinding[] = [
    { kind: "chain", path: "rules[3]", message: "condition inclusion: when of rules[0]" },
    { kind: "repetition", path: "global:12", message: "3 cross-scope copies of the same rule" },
  ]

  it("逐条渲染为 `<path> <message>`（与 reflect 的校验/核验文本同风格）", () => {
    expect(lintIssueLines(findings)).toEqual([
      "rules[3] condition inclusion: when of rules[0]",
      "global:12 3 cross-scope copies of the same rule",
    ])
  })

  it("截断上限可参数化（默认 20，与 agent-loop feedback 截断一致）", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ kind: "chain" as const, path: `rules[${i}]`, message: "m" }))
    expect(lintIssueLines(many)).toHaveLength(LINT_ISSUE_MAX)
    expect(lintIssueLines(many, 3)).toHaveLength(3)
    expect(lintIssueLines(many, 0)).toEqual([])
  })

  it("空 findings → 空数组；lint 的重复模式 finding 直接可回注（英文、无中文）", () => {
    expect(lintIssueLines([])).toEqual([])
    const dup = plan([
      { priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "b" },
    ])
    const lines = lintIssueLines(lintPlan(dup))
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) {
      expect(l).not.toMatch(/[\u4e00-\u9fff]/)
      expect(l).toMatch(/^\S+ /)
    }
  })

  it("opts.repetition=false（控制臂）下回注行里没有 repetition 类", () => {
    const dup = plan([
      { priority: 1, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "a" },
      { priority: 2, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "b" },
    ])
    const onLines = lintIssueLines(lintPlan(dup))
    const offLines = lintIssueLines(lintPlan(dup, undefined, { repetition: false }))
    expect(offLines.length).toBeLessThan(onLines.length)
    // 关掉 repetition 后只剩 ①②③ 类（这里 = chain 的 when 完全重复/包含）
    expect(offLines.every((l) => l.includes("when") || l.includes("condition"))).toBe(true)
  })
})

describe("shouldFeedBackLint（lint 回注闸：预算内回注、预算耗尽放行；author 三路径共用）", () => {
  const f: PlanLintFinding[] = [{ kind: "chain", path: "rules[1]", message: "m" }]

  it("有 findings 且 attempt < budget → 回注", () => {
    expect(shouldFeedBackLint(f, 0, 2)).toBe(true)
    expect(shouldFeedBackLint(f, 1, 2)).toBe(true)
  })

  it("最后一次 attempt（attempt === budget）→ 放行（lint 是 warning，不阻断落盘）", () => {
    expect(shouldFeedBackLint(f, 2, 2)).toBe(false)
    expect(shouldFeedBackLint(f, 3, 2)).toBe(false)
  })

  it("无 findings / 零预算（--repair 0）→ 不回注", () => {
    expect(shouldFeedBackLint([], 0, 2)).toBe(false)
    expect(shouldFeedBackLint(f, 0, 0)).toBe(false)
    expect(shouldFeedBackLint(f, 0, -1)).toBe(false)
  })

  it("harness 路径的递减记账等价：连续回注次数 ≤ budget", () => {
    let used = 0
    const decisions: boolean[] = []
    for (let turn = 0; turn < 5; turn++) {
      const go = shouldFeedBackLint(f, used, 2)
      decisions.push(go)
      if (go) used++
    }
    expect(decisions).toEqual([true, true, false, false, false])
    expect(used).toBe(2)
  })
})

// ── ⑦ 意图网（P3，设计 §6.3 的 6 个子类）────────────────────────────────

/** V2 包装：基础 V1 计划 + intents（lint 只读 intents 键，不需要 ctx） */
function meshPlan(intents: unknown[]): GamePlanV1 {
  return { ...plan([]), version: "GamePlanV2", intents } as unknown as GamePlanV1
}

const meshFindings = (p: GamePlanV1, opts?: { mesh?: boolean }): PlanLintFinding[] =>
  lintPlan(p, undefined, opts).filter((f) => f.kind === "mesh")

const meshMessages = (p: GamePlanV1): string[] => meshFindings(p).map((f) => f.message)

describe("⑦ 意图网 lint（kind=\"mesh\"；6 个子类，warning 级）", () => {
  const rule = (priority: number) => ({ priority, when: [], then: { action_case: "declareEnd" }, reason: `r${priority}` })
  const entry = [{ field: "round", op: "<=", value: 3 }]

  it("① 孤立意图：无入边且无出边（非唯一意图）⇒ written but not connected", () => {
    const msgs = meshMessages(meshPlan([
      { id: "a", entry_priority: 2, entry_when: entry, rules: [rule(1)] },
      { id: "isolated", entry_priority: 1, entry_when: entry, rules: [rule(2)] },
    ]))
    expect(msgs.some((m) => m.startsWith('intent "isolated" has neither inbound nor outbound edges'))).toBe(true)
    // 两个意图都没有任何边 ⇒ 都是孤立（子类 ① 的判据就是「接不上」）
    expect(msgs.filter((m) => m.includes("neither inbound nor outbound"))).toHaveLength(2)
    // 单个意图不算孤立（终局意图合法；与 mesh-stats 口径同源）
    expect(meshMessages(meshPlan([{ id: "only", entry_priority: 1, entry_when: entry, rules: [rule(1)] }]))).toEqual([])
  })

  it("does not call a non-empty script an empty shell when there are no local rules or edges", () => {
    const intent = { id: "only", entry_priority: 1, entry_when: entry, rules: [] }
    const shell = (i: unknown) => meshMessages(meshPlan([i])).some((m) => m.includes("empty shell"))
    expect(shell({ ...intent, script: { steps: [{ then: { action_case: "useSkill" }, reason: "use a skill" }] } })).toBe(false)
    expect(shell({ ...intent, script: { steps: [] } })).toBe(true)
  })

  it("② 入口遮蔽：恒真入口被更高优先级恒真入口遮蔽 ⇒ make the precedence explicit", () => {
    const msgs = meshMessages(meshPlan([
      { id: "winner", entry_priority: 9, entry_when: [], rules: [rule(1)] },
      { id: "shadowed", entry_priority: 5, entry_when: [], rules: [rule(2)] },
    ]))
    const hit = msgs.find((m) => m.startsWith('intent "shadowed" has an always-true entry_when'))
    expect(hit).toBeDefined()
    expect(hit).toContain('shadowed by the always-true entry of "winner"')
  })

  it("③ 死边：被同源更高优先级恒真边遮蔽 ⇒ the fallback route is already eaten", () => {
    const msgs = meshMessages(meshPlan([
      {
        id: "src",
        entry_priority: 1,
        entry_when: entry,
        rules: [rule(1)],
        next: [
          { condition: [], to: "dst", priority: 10 },
          { condition: [{ field: "round", op: ">=", value: 4 }], to: "dst2", priority: 1 },
        ],
      },
      { id: "dst", entry_priority: 2, entry_when: entry, rules: [rule(2)] },
      { id: "dst2", entry_priority: 3, entry_when: entry, rules: [rule(3)] },
    ]))
    const paths = meshFindings(meshPlan([
      {
        id: "src",
        entry_priority: 1,
        entry_when: entry,
        rules: [rule(1)],
        next: [
          { condition: [], to: "dst", priority: 10 },
          { condition: [{ field: "round", op: ">=", value: 4 }], to: "dst2", priority: 1 },
        ],
      },
      { id: "dst", entry_priority: 2, entry_when: entry, rules: [rule(2)] },
      { id: "dst2", entry_priority: 3, entry_when: entry, rules: [rule(3)] },
    ])).map((f) => f.path)
    expect(paths).toContain("edge:src->dst2@1")
    expect(msgs.some((m) => m.startsWith("edge src->dst2@1 is never evaluated"))).toBe(true)
    // 恒真边自身不报（它没有遮蔽者）
    expect(paths).not.toContain("edge:src->dst@10")
  })

  it("④ 不可达意图：E_eff 之外（被遮蔽恒真入口 + 由它连出的下游）", () => {
    const msgs = meshMessages(meshPlan([
      { id: "winner", entry_priority: 9, entry_when: [], rules: [rule(1)] },
      {
        id: "shadowed",
        entry_priority: 5,
        entry_when: [],
        rules: [rule(2)],
        next: [{ condition: [], to: "tail", priority: 1 }],
      },
      { id: "tail", entry_priority: 3, entry_when: [], rules: [rule(3)] },
    ]))
    const unreachable = msgs.filter((m) => m.includes("is mechanically unreachable"))
    expect(unreachable).toHaveLength(2)
    expect(unreachable.some((m) => m.startsWith('intent "shadowed"'))).toBe(true)
    expect(unreachable.some((m) => m.startsWith('intent "tail"'))).toBe(true)
    // 未被判定条件蕴含的边不产出 finding（unknown 桶不得渲染成死边）
    expect(msgs.some((m) => m.includes("is never evaluated") && m.includes("shadowed->tail"))).toBe(false)
  })

  it("⑤ 空意图：rules=[] 且无出边 ⇒ empty shell", () => {
    const msgs = meshMessages(meshPlan([
      { id: "a", entry_priority: 2, entry_when: entry, rules: [rule(1)] },
      { id: "shell", entry_priority: 1, entry_when: entry, rules: [] },
    ]))
    expect(msgs.some((m) => m.startsWith('intent "shell" is an empty shell'))).toBe(true)
  })

  it("⑥ 意图内稀释：局部规则的序列字段引用全落 anyOf ⇒ 与链级 ③ 同判据/同文案", () => {
    const findings = meshFindings(meshPlan([
      {
        id: "diluted",
        entry_priority: 1,
        entry_when: entry,
        rules: [
          { priority: 4, when: [{ anyOf: [{ field: "plan.flag.x", op: "==", value: true }, { field: "dice.pyro", op: ">=", value: 1 }] }], then: { action_case: "declareEnd" }, reason: "diluted" },
          { priority: 5, when: [{ field: "plan.flag.x", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "conjunction" },
        ],
      },
    ]))
    const diluted = findings.filter((f) => f.message.includes("only inside anyOf"))
    expect(diluted).toHaveLength(1)
    expect(diluted[0].path).toBe("intent:diluted:global:4")
  })

  it("V1 树 / intents=[] / opts.mesh=false ⇒ 零 mesh finding；finding 文案全英文", () => {
    expect(meshFindings(plan([]))).toEqual([])
    expect(meshFindings(meshPlan([]))).toEqual([])
    const dirty = meshPlan([
      { id: "a", entry_priority: 2, entry_when: entry, rules: [rule(1)] },
      { id: "isolated", entry_priority: 1, entry_when: entry, rules: [rule(2)] },
    ])
    expect(meshFindings(dirty, { mesh: false })).toEqual([])
    for (const f of meshFindings(dirty)) {
      expect(f.message).not.toMatch(/[\u4e00-\u9fff]/)
      expect(lintIssueLines([f])[0]).toMatch(/^\S+ /)
    }
    // ⑦ 与 ⑤⑥ 的门控互相独立
    expect(lintPlan(dirty, undefined, { repetition: false, sequence: false }).some((f) => f.kind === "mesh")).toBe(true)
  })
})

// ── F3/F4：链级配对的执行序与跨 scope（2026-09-20）───────────────────────

describe("① ② 执行序配对（F3：priority 升序稳定排序 = 执行期口径）", () => {
  const chainFindings = (p: GamePlanV1) => lintPlan(p).filter((f) => f.kind === "chain")
  const shadowed = (p: GamePlanV1) => chainFindings(p).filter((f) => f.message.includes("only reachable after"))

  it("最小复现（数组降序）：rules=[{p:9,when:[]},{p:1,when:[]}] → 报后执行者 rules[0]，先执行者是 rules[1]", () => {
    const p = plan([
      { priority: 9, when: [], then: { action_case: "declareEnd" }, reason: "priority 9（后执行）" },
      { priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "priority 1（先执行）" },
    ])
    const f = shadowed(p)
    expect(f).toHaveLength(1)
    // 被遮蔽者是**执行序的晚位**（数组下标 0 的 p9），遮蔽者是数组下标 1 的 p1
    expect(f[0].path).toBe("rules[0]")
    expect(f[0].message).toContain("rules[1]")
    expect(f[0].message).toContain("when is always-true for both")
  })

  it("对照（数组升序，常见写法）：报 rules[1]——方向与旧口径一致", () => {
    const p = plan([
      { priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "priority 1（先执行）" },
      { priority: 9, when: [], then: { action_case: "declareEnd" }, reason: "priority 9（后执行）" },
    ])
    const f = shadowed(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[1]")
    expect(f[0].message).toContain("rules[0]")
  })

  it("非空真包含同理：窄条件规则写在前面但 priority 高 → 报它在执行序的晚位", () => {
    const wide = { field: "dice.total", op: ">=", value: 3 } as const
    const narrow = { field: "opponent.active.hp", op: "<=", value: 4 } as const
    const p = plan([
      { priority: 9, when: [wide, narrow], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "窄（写得靠前但后执行）" },
      { priority: 1, when: [wide], then: { action_case: "elementalTuning" }, reason: "宽（先执行）" },
    ])
    const f = shadowed(p)
    expect(f.map((x) => x.path)).toEqual(["rules[0]"])
    expect(f[0].message).toContain("condition inclusion: when of rules[1] (priority 1)")
  })

  it("完全重复同理：同 when 的两条规则按执行序取晚位为被遮蔽者", () => {
    const when: WhenConditionV1[] = [{ field: "dice.geo+omni", op: ">=", value: 3 }]
    const p = plan([
      { priority: 7, when, then: { action_case: "declareEnd" }, reason: "后执行" },
      { priority: 2, when, then: { action_case: "elementalTuning" }, reason: "先执行" },
    ])
    const identical = chainFindings(p).filter((f) => f.message.includes("when is identical"))
    expect(identical).toHaveLength(1)
    expect(identical[0].path).toBe("rules[0]")
    expect(identical[0].message).toContain("when is identical to rules[1] (priority 2; this rule has priority 7)")
  })
})

describe("①c 跨 scope 遮蔽（F4：global 早位 ⊆ phase 晚位，review 级）", () => {
  const cross = (p: GamePlanV1) => lintPlan(p).filter((f) => f.message.includes("cross-scope shadowing"))
  const burstWindow = (rules: DecisionRuleV1[]) => [
    { phaseId: "burst_window", when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }] as WhenConditionV1[], rules },
  ]

  it("最小复现：global 恒真 p1 + phase 恒真 p5 ⇒ 1 条 finding（此前 0 条）", () => {
    const p = plan([{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "global 恒真" }])
    p.phases = burstWindow([{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "phase 恒真" }])
    const f = cross(p)
    expect(f).toHaveLength(1)
    expect(f[0].kind).toBe("chain")
    expect(f[0].path).toBe("phases[0].rules[0]")
    expect(f[0].message).toContain("when of rules[0] is always-true and so is this phase rule's when")
    expect(f[0].message).toContain("warning, not necessarily an error")
  })

  it("包含 / 相同两种形态各报一条；反向（phase 先执行）按保守口径不报", () => {
    const gate = { field: "dice.total", op: ">=", value: 3 } as const
    const hp = { field: "self.active.hp", op: "<=", value: 4 } as const
    const globalFirst = plan([{ priority: 1, when: [gate], then: { action_case: "elementalTuning" }, reason: "global 闸" }])
    globalFirst.phases = burstWindow([
      { priority: 2, when: [gate], then: { action_case: "elementalTuning" }, reason: "同条件" },
      { priority: 3, when: [gate, hp], then: { action_case: "declareEnd" }, reason: "超集（含 global 条件）" },
    ])
    const f = cross(globalFirst)
    expect(f.map((x) => x.path)).toEqual(["phases[0].rules[0]", "phases[0].rules[1]"])
    expect(f[0].message).toContain("is identical to this phase rule's when")
    expect(f[1].message).toContain("condition inclusion: when of rules[0] (priority 1) ⊆ when of this phase rule")

    // 反向：phase 规则 priority 更低（先执行）⇒ 静态无法确认该 phase 会被选为命中阶段，不报
    const phaseFirst = plan([{ priority: 5, when: [gate], then: { action_case: "elementalTuning" }, reason: "global 晚位" }])
    phaseFirst.phases = burstWindow([{ priority: 1, when: [gate], then: { action_case: "declareEnd" }, reason: "phase 早位" }])
    expect(cross(phaseFirst)).toHaveLength(0)

    // 不构成包含（global 的条件不被 phase 规则要求）⇒ 不报
    const unrelated = plan([{ priority: 1, when: [gate], then: { action_case: "elementalTuning" }, reason: "global 闸" }])
    unrelated.phases = burstWindow([{ priority: 2, when: [hp], then: { action_case: "declareEnd" }, reason: "无关条件" }])
    expect(cross(unrelated)).toHaveLength(0)
  })

  it("恒真 global（空 when）早于带条件的 phase 规则 ⇒ 同样报（最强跨 scope 遮蔽；d1 形态）", () => {
    const p = plan([{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "链中段无条件规则" }])
    p.phases = burstWindow([{ priority: 24, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "phase 条件规则" }])
    const f = cross(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("phases[0].rules[0]")
    expect(f[0].message).toContain("when of rules[0] is always-true (empty when) while this phase rule requires conditions")
    // 方向反转（phase 恒真、global 带条件）→ 保守口径不报
    const reversed = plan([{ priority: 24, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "global 条件规则" }])
    reversed.phases = burstWindow([{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "phase 恒真" }])
    expect(cross(reversed)).toHaveLength(0)
  })

  it("同 scope 对不重复报：跨 scope finding 只落在「global 早位 → phase 晚位」上", () => {
    const gate = { field: "dice.total", op: ">=", value: 3 } as const
    const p = plan([
      { priority: 1, when: [gate], then: { action_case: "elementalTuning" }, reason: "global 早" },
      { priority: 6, when: [gate], then: { action_case: "declareEnd" }, reason: "global 晚（同 scope 恒等）" },
    ])
    p.phases = burstWindow([
      { priority: 2, when: [gate], then: { action_case: "elementalTuning" }, reason: "phase 早" },
      { priority: 7, when: [gate], then: { action_case: "declareEnd" }, reason: "phase 晚（同 scope 恒等）" },
    ])
    // 执行序 = [global p1, phase p2, global p6, phase p7] ⇒ 跨 scope 对三条
    // （p1→p2、p1→p7、p6→p7）；phase×phase 与 global×global 对不进跨 scope
    const findings = cross(p)
    expect(findings.map((x) => x.path)).toEqual(["phases[0].rules[0]", "phases[0].rules[1]", "phases[0].rules[1]"])
    for (const f of findings) expect(f.message).toMatch(/when of rules\[\d+\]/)
    // 同 scope 事实仍各由 ① 报一次（global 链 + phase 链）
    const sameScope = lintPlan(p).filter((f) => f.kind === "chain" && f.message.includes("when is identical"))
    expect(sameScope.map((x) => x.path)).toEqual(["rules[1]", "phases[0].rules[1]"])
  })
})

describe("① preview 优先级阶梯豁免（早位 kills/damage_min + 晚位不同动作；T4/T7 公开 feedback 同型）", () => {
  const chain = (p: GamePlanV1) => lintPlan(p).filter((f) => f.kind === "chain")
  const inclusion = (p: GamePlanV1) => chain(p).filter((f) => f.message.includes("condition inclusion"))
  const identicalWhen = (p: GamePlanV1) => chain(p).filter((f) => f.message.includes("when is identical"))
  const cross = (p: GamePlanV1) => chain(p).filter((f) => f.message.includes("cross-scope shadowing"))
  const gate = { field: "dice.total", op: ">=", value: 3 } as const
  const energyFull = { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" } as const
  const hpLow = { field: "self.active.hp", op: "<=", value: 4 } as const

  it("T4 实况同型（同 scope）：kills 早位 ⊆ 晚位 burst / playCard ⇒ 不再报 condition inclusion", () => {
    // 证据：attempt-1 T4 的公开 feedback「rules[2]/rules[9] condition inclusion: when of
    // rules[1] (priority 100) ⊆ when of this rule」——rules[1] = {when:[dice.total>=3],
    // then:{useSkill, kills:true}}。晚位是**另一个动作**（满能爆发 / 打出派蒙），
    // 没有斩杀候选时照常命中，属正常优先级阶梯。
    const p = plan([
      { priority: 100, when: [gate], then: { action_case: "useSkill", kills: true }, reason: "斩杀优先" },
      { priority: 101, when: [gate, energyFull], then: { action_case: "useSkill", skill_type: "burst" }, reason: "满能爆发" },
      { priority: 113, when: [gate, { field: "self.supports.has.322001", op: "==", value: false }], then: { action_case: "playCard", card_def_id: 322001 }, reason: "派蒙" },
    ])
    expect(inclusion(p)).toEqual([])
    // 早位规则本身仍可被其它判据命中（这里不该被 ①b 误报：when 非恒真）
    expect(chain(p).filter((f) => f.message.includes("tautological gate"))).toEqual([])
  })

  it("同 when（identical）+ 不同动作 ⇒ 同样不报「when is identical」伪遮蔽", () => {
    const p = plan([
      { priority: 100, when: [gate], then: { action_case: "useSkill", kills: true }, reason: "斩杀优先" },
      { priority: 105, when: [gate], then: { action_case: "useSkill", skill_type: "burst" }, reason: "同条件爆发" },
    ])
    expect(identicalWhen(p)).toEqual([])
    expect(inclusion(p)).toEqual([])
  })

  it("damage_min 早位 + 不同动作 ⇒ 不报 condition inclusion", () => {
    const p = plan([
      { priority: 100, when: [gate], then: { action_case: "useSkill", damage_min: 5 }, reason: "高伤优先" },
      { priority: 101, when: [gate, hpLow], then: { action_case: "switchActive", target: 1605 }, reason: "转防守" },
    ])
    expect(inclusion(p)).toEqual([])
  })

  it("跨 scope（global kills 早位 ⊆ phase 晚位、不同动作）⇒ 不报 cross-scope shadowing", () => {
    const p = plan([{ priority: 100, when: [gate], then: { action_case: "useSkill", kills: true }, reason: "global 斩杀" }])
    p.phases = [{
      phaseId: "burst_window",
      when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }] as WhenConditionV1[],
      rules: [{ priority: 105, when: [gate, hpLow], then: { action_case: "switchActive", target: 1605 }, reason: "phase 转防守" }],
    }]
    expect(cross(p)).toEqual([])
  })

  it("保留：同过滤 + 同动作（两侧 then 完全相同）⇒ 仍是必然遮蔽 / 真重复", () => {
    const sameThen = { action_case: "useSkill", kills: true } as const
    const subset = plan([
      { priority: 100, when: [gate], then: sameThen, reason: "斩杀（窄）" },
      { priority: 101, when: [gate, hpLow], then: sameThen, reason: "斩杀（超集，但同过滤同动作）" },
    ])
    expect(inclusion(subset)).toHaveLength(1)
    expect(inclusion(subset)[0]!.message).toContain("condition inclusion: when of rules[0] (priority 100)")

    const identicalPair = plan([
      { priority: 100, when: [gate], then: sameThen, reason: "斩杀 A" },
      { priority: 101, when: [gate], then: sameThen, reason: "斩杀 B（同 when 同 then）" },
    ])
    expect(identicalWhen(identicalPair)).toHaveLength(1)
  })

  it("反例（判据未被整体放宽）：早位不带 preview 过滤时，条件包含仍照旧回注", () => {
    const p = plan([
      { priority: 100, when: [gate], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "普攻（无过滤）" },
      { priority: 101, when: [gate, energyFull], then: { action_case: "useSkill", skill_type: "burst" }, reason: "满能爆发" },
    ])
    expect(inclusion(p)).toHaveLength(1)
    expect(inclusion(p)[0]!.message).toContain("condition inclusion: when of rules[0] (priority 100)")
  })
})

describe("①b 判据 A：恒真闸（when 为空 / 全部条件构造性恒真）", () => {
  const tautology = (p: GamePlanV1) => lintPlan(p).filter((f) => f.message.includes("tautological gate"))

  it("空 when 付费技能后无 declareEnd → 真恒真遮蔽仍 finding", () => {
    const p = plan([
      { priority: 4, when: [{ field: "opponent.active.hp", op: "<=", value: 3 }], then: { action_case: "playCard", card_def_id: 312010 }, reason: "先手压制" },
      { priority: 5, when: undefined, then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "无条件（恒真闸）" },
      { priority: 8, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "elementalTuning" }, reason: "后续付费动作" },
    ])
    const f = tautology(p)
    expect(f).toHaveLength(1)
    expect(f[0].kind).toBe("chain")
    expect(f[0].path).toBe("rules[1]")
    expect(f[0].message).toContain("tautological gate — this rule first-matches everywhere it is evaluated and shadows all later rules in the chain")
    expect(f[0].message).toContain("when is always-true: empty when")
  })

  it("白名单命中：round >= 1 / (self|opponent).aliveCount >= 1（审计 d0 / d7 形态）", () => {
    const p = plan([
      { priority: 1, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "d0 global:1" },
      { priority: 2, when: [{ field: "opponent.aliveCount", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "d7 global:31" },
      { priority: 3, when: [{ field: "self.aliveCount", op: ">", value: 0 }], then: { action_case: "declareEnd" }, reason: "等价形态（> 0）" },
    ])
    const f = tautology(p)
    expect(f.map((x) => x.path)).toEqual(["rules[0]", "rules[1]", "rules[2]"])
    expect(f[0].message).toContain("when is always-true: round >= 1")
    expect(f[1].message).toContain("when is always-true: opponent.aliveCount >= 1")
  })

  it("phase 链同样逐条报（path = phases[k].rules[i]）", () => {
    const p = plan([])
    p.phases = [{ phaseId: "early", when: [], rules: [
      { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "phase 恒真" },
      { priority: 2, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "useSkill" }, reason: "链尾条件规则" },
    ] }]
    expect(tautology(p).map((x) => x.path)).toEqual(["phases[0].rules[0]"])
  })

  it("链尾空 when 是合法 catch-all；global 与 phase 均不误报", () => {
    const p = plan([{ priority: 99, when: [], then: { action_case: "useSkill" }, reason: "global catch-all" }])
    p.phases = [{ phaseId: "early", when: [], rules: [{ priority: 99, when: undefined, then: { action_case: "useSkill" }, reason: "phase catch-all" }] }]
    expect(tautology(p)).toEqual([])
  })

  it("preview 硬过滤（kills / damage_min）不是恒真闸：不报伪遮蔽", () => {
    // kills / damage_min 在候选预演上求值：不满足时该拍不产候选，规则自动穿透到后续
    // 规则（action-match.ts 的 thenMiss 四分记 preview-filtered）⇒ 旧实现把它报成
    // "first-matches everywhere ... shadows all later rules" 是假阳性（伪遮蔽）。
    const withDeclareEnd = (then: DecisionRuleV1["then"]) => plan([
      { priority: 5, when: [], then, reason: "空 when + preview 过滤" },
      { priority: 8, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "declareEnd" }, reason: "后手" },
    ])
    expect(tautology(withDeclareEnd({ action_case: "useSkill", skill_type: "normal_attack", kills: true }))).toEqual([])
    expect(tautology(withDeclareEnd({ action_case: "useSkill", skill_type: "normal_attack", damage_min: 5 }))).toEqual([])
    // 普通付费技能在 declareEnd 前同样自动穿透；若后续不是 declareEnd，真遮蔽仍报
    expect(tautology(withDeclareEnd({ action_case: "useSkill", skill_type: "normal_attack" }))).toEqual([])
    const withoutEnd = plan([
      { priority: 5, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "真恒真遮蔽" },
      { priority: 8, when: [{ field: "self.active.hp", op: "<=", value: 4 }], then: { action_case: "elementalTuning" }, reason: "后续付费动作" },
    ])
    expect(tautology(withoutEnd).map((f) => f.path)).toEqual(["rules[0]"])
    // V3 回注分层不复活这条假阳性（advisory 通道同样不产出）
    const v3 = lintPlan(withDeclareEnd({ action_case: "useSkill", skill_type: "normal_attack", kills: true }), undefined, { evolutionV3: true })
      .filter((f) => f.message.includes("tautological gate"))
    expect(v3).toEqual([])
  })

  it("preview 豁免不漏报真重复：同过滤条件 + 同动作仍走 ① 的链级配对通道", () => {
    // ①b 只是「单规则恒真闸」的措辞；**真重复**由 ① 的链级配对报（bothEmpty / identical）。
    // 豁免 ①b 不得把这两支一起关掉——否则同 filters 同动作的死规则会静默消失。
    const sameEmptyWhen = plan([
      { priority: 1, when: [], then: { action_case: "useSkill", skill_type: "normal_attack", kills: true }, reason: "a" },
      { priority: 2, when: [], then: { action_case: "useSkill", skill_type: "normal_attack", kills: true }, reason: "b" },
    ])
    const emptyFindings = lintPlan(sameEmptyWhen)
    expect(emptyFindings.filter((f) => f.message.includes("tautological gate"))).toEqual([])
    expect(emptyFindings.filter((f) => f.message.includes("when is always-true for both this rule and"))).toHaveLength(1)

    const sameTautologicalWhen = plan([
      { priority: 1, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 4 }, reason: "a" },
      { priority: 2, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", skill_type: "elemental_skill", damage_min: 4 }, reason: "b" },
    ])
    const identicalFindings = lintPlan(sameTautologicalWhen)
    expect(identicalFindings.filter((f) => f.message.includes("tautological gate"))).toEqual([])
    expect(identicalFindings.filter((f) => f.message.includes("when is identical to"))).toHaveLength(1)
  })

  it("畸形 when / field / then 不触发 TypeError（validate 应先给具体路径）", () => {
    const malformed = [
      [{ anyOf: [{ allOf: [] }] }],
      [{ field: { anyOf: [] }, op: "==", value: 1 }],
      [null],
    ]
    for (const when of malformed) {
      const p = plan([{ priority: 1, when: when as unknown as WhenConditionV1[], then: { action_case: "useSkill" }, reason: "bad" }])
      expect(() => lintPlan(p)).not.toThrow()
      expect(validateGamePlan(p, { deck: { characters: [], cards: [] } }).issues.length).toBeGreaterThan(0)
    }
    const noThen = plan([{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "bad" }])
    delete (noThen.rules[0] as Partial<DecisionRuleV1>).then
    expect(() => lintPlan(noThen)).not.toThrow()
    expect(validateGamePlan(noThen, { deck: { characters: [], cards: [] } }).issues.some((i) => i.path.startsWith("rules[0]"))).toBe(true)
  })

  it("不误报对照：非恒真档位 / 混合条件 / 含 anyOf 组 → 零 finding", () => {
    const gates: WhenConditionV1[][] = [
      [{ field: "round", op: ">=", value: 3 }],
      [{ field: "round", op: ">", value: 1 }],
      [{ field: "self.aliveCount", op: ">=", value: 2 }],
      [{ field: "opponent.aliveCount", op: "<=", value: 1 }],
      [{ field: "dice.total", op: ">=", value: 1 }],
      [{ anyOf: [{ field: "round", op: ">=", value: 1 }] }],
      [{ field: "round", op: ">=", value: 1 }, { field: "dice.total", op: ">=", value: 3 }],
    ]
    gates.forEach((when, i) => {
      const p = plan([{ priority: i + 1, when, then: { action_case: "declareEnd" }, reason: `gate ${i}` }])
      expect(tautology(p)).toHaveLength(0)
    })
  })
})

describe("⑥f 判据 B：latch（sets 只写不复位；setsTurn 除外）", () => {
  const latches = (p: GamePlanV1) => lintPlan(p).filter((f) => f.message.includes("write-true-without-false"))

  it("最小复现（第八轮 d7）：sets 写 game 旗标、全树无写 false → finding（点名 game:yoimiya_ready）", () => {
    const p = plan([
      { priority: 14, when: [{ field: "dice.pyro+omni", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "置位", sets: ["yoimiya_ready"] },
      { priority: 15, when: [{ field: "plan.flag.yoimiya_ready", op: "==", value: false }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "读侧（fallback）" },
    ])
    const f = latches(p)
    expect(f).toHaveLength(1)
    expect(f[0].kind).toBe("sequence")
    // path = 首个写侧规则（与 dead-end/orphan 同口径）
    expect(f[0].path).toBe("global:14")
    expect(f[0].message).toContain("flag 'game:yoimiya_ready' is latched true but never reset (write-true-without-false)")
    expect(f[0].message).toContain("no reset path")
  })

  it("同名旗标多写侧 → 每旗标一条 finding（去重，path = 首个写侧）", () => {
    const p = plan([
      { priority: 3, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "elementalTuning" }, reason: "写侧 1", sets: ["ready"] },
      { priority: 4, when: [{ field: "dice.total", op: ">=", value: 5 }], then: { action_case: "elementalTuning" }, reason: "写侧 2", sets: ["ready"] },
    ])
    const f = latches(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("global:3")
  })

  it("不误报对照：setsTurn（回合作用域，每回合自动复位）→ 零 finding", () => {
    const p = plan([
      { priority: 1, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, reason: "回合旗标写法", setsTurn: ["prep"] },
      { priority: 2, when: [{ field: "plan.turnFlag.prep", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" },
    ])
    expect(latches(p)).toHaveLength(0)
    // game 与 turn 同名也不混淆：只有 sets 那一个进判据
    const mixed = plan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "game 侧", sets: ["same_name"] },
      { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "turn 侧", setsTurn: ["same_name"] },
    ])
    expect(latches(mixed).map((f) => f.message)).toEqual([expect.stringContaining("flag 'game:same_name' is latched true")])
  })

  it("门控：opts.sequence=false 同时静默 latch（判据属 ⑥ 族）", () => {
    const p = plan([{ priority: 1, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "写侧", sets: ["x"] }])
    expect(latches(p)).toHaveLength(1)
    expect(lintPlan(p, undefined, { sequence: false }).filter((f) => f.message.includes("write-true-without-false"))).toHaveLength(0)
  })
})

describe("⑥f latch 探针（probeFlagLatches：判据 B 的单一事实源，与 ⑥ 同源）", () => {
  it("只有 sets 写过的 game 旗标入选；setsTurn（回合作用域）与无写侧一律不入选", () => {
    const p = plan([
      { priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "game 写侧", sets: ["combo"] },
      { priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "turn 写侧", setsTurn: ["turnPrep"] },
    ])
    expect(probeFlagLatches(p)).toEqual([{ flag: "game:combo", ruleRef: "global:1" }])
    expect(probeFlagLatches(plan([]))).toEqual([])
  })

  it("同名多写侧按旗标去重（ruleRef = 首个写侧）；phase 规则同样入选", () => {
    const p = plan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "w1", sets: ["ready"] },
      { priority: 2, when: [], then: { action_case: "elementalTuning" }, reason: "w2", sets: ["ready", "second"] },
    ])
    p.phases = [{
      phaseId: "late",
      when: [{ field: "round", op: ">=", value: 4 }],
      rules: [{ priority: 3, when: [], then: { action_case: "declareEnd" }, reason: "phase writer", sets: ["phase_flag"] }],
    }]
    expect(probeFlagLatches(p)).toEqual([
      { flag: "game:phase_flag", ruleRef: "phase:late:3" },
      { flag: "game:ready", ruleRef: "global:1" },
      { flag: "game:second", ruleRef: "global:2" },
    ])
  })

  it("只读 true 的路线进度标记不再按 latch 误报", () => {
    const read = plan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "writer", sets: ["x"] },
      { priority: 2, when: [{ field: "plan.flag.x", op: "==", value: true }], then: { action_case: "elementalTuning" }, reason: "reader" },
    ])
    expect(probeFlagLatches(read)).toEqual([])
  })
})

describe("④d 判据 F5：playCard damage_min × 卡面字面伤害", () => {
  const real = buildCardFaceTable()
  /** 只看 damage_min 腿的 card-face finding（表以 ctx.cardFace 传入） */
  const dmg = (p: GamePlanV1, table: CardFaceTable) => lintPlan(p, { cardFace: table }).filter((f) => f.kind === "card-face" && f.message.includes("then.damage_min"))

  it("最小复现：卡面无字面伤害（321006 西风大教堂，heal-only）+ damage_min 5 → finding", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "hand.hasCard.321006", op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: 321006, damage_min: 5 },
      reason: "治疗支援却要求 5 点对敌伤害",
    }])
    const f = dmg(p, real)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0]")
    expect(f[0].message).toContain("action card 321006")
    expect(f[0].message).toContain("card-face damage 0 + 2")
    expect(f[0].message).toContain("no literal damage entry")
  })

  it("真实卡表：332028（Physical 1）+ damage_min 5 → finding；3（1 + 2 余量）→ 不报", () => {
    const at = (damageMin: number) => plan([{
      priority: 1,
      when: [{ field: "hand.hasCard.332028", op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: 332028, damage_min: damageMin },
      reason: "伤害牌",
    }])
    const bad = dmg(at(5), real)
    expect(bad).toHaveLength(1)
    expect(bad[0].message).toContain("exceeds the card's base damage 1 + 2")
    expect(dmg(at(3), real)).toHaveLength(0)
    expect(dmg(at(2), real)).toHaveLength(0)
  })

  it("useSkill 同形（对照腿）仍报；dynamic 卡 → 信息级 finding；未知卡 / card_tag 形态（无 card_def_id）→ 跳过", () => {
    const skill = plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: RAIDEN }],
      then: { action_case: "useSkill", skill_type: "burst", target: OPP_TARGET, damage_min: 6 },
      reason: "雷神 Q 斩杀线",
    }])
    expect(dmg(skill, real)).toHaveLength(1)

    const stub = stubTable([stubDef({ defId: 399999, kind: "card", dynamic: true, damage: [{ type: "Physical", value: 9 }] })])
    const dynamic = plan([{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 399999, damage_min: 99 }, reason: "dynamic 卡" }])
    // P1-5：dynamic 卡不再整类跳过——断言超出字面量下界时落信息级 finding
    const dynF = dmg(dynamic, stub)
    expect(dynF).toHaveLength(1)
    expect(dynF[0].message).toContain("cannot be verified statically (informational, not necessarily wrong)")
    const unknown = plan([{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 999999, damage_min: 99 }, reason: "未知卡" }])
    expect(dmg(unknown, real)).toHaveLength(0)
    const byTag = plan([{ priority: 1, when: [], then: { action_case: "playCard", card_tag: "food", damage_min: 99 }, reason: "按 tag 选牌" }])
    expect(dmg(byTag, real)).toHaveLength(0)
  })

  it("多字面伤害条目：Σ 段 + 2 余量满足即不报（P1-5 多段求和口径）", () => {
    const stub = stubTable([stubDef({
      defId: 399998,
      kind: "card",
      damage: [{ type: "Physical", value: 1 }, { type: "Pyro", value: 4 }],
    })])
    const at = (damageMin: number) => plan([{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 399998, damage_min: damageMin }, reason: "多段" }])
    // Σ 段 = 5（旧口径只取首段 1 ⇒ 6 就被误报）
    expect(dmg(at(6), stub)).toHaveLength(0)
    expect(dmg(at(7), stub)).toHaveLength(0)
    const bad = dmg(at(8), stub)
    expect(bad).toHaveLength(1)
    expect(bad[0].message).toContain("exceeds the card's base damage 5 + 2")
  })
})

// ── P1-5：damage_min 多段求和口径（2026-09-19）────────────────────────────
describe("④d 判据 P1-5：damage_min 多段求和（Σ 段 + 2）", () => {
  const real: PlanLintContext = { cardFace: buildCardFaceTable() }
  const dmgOf = (characterDefId: number, skillType: "burst" | "elemental_skill" | "normal_attack", damageMin: number) => {
    const p = plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: characterDefId }],
      then: { action_case: "useSkill", skill_type: skillType, target: 1602, damage_min: damageMin },
      reason: "P1-5 多段求和",
    }])
    return lintPlan(p, real).filter((f) => f.kind === "card-face" && f.message.includes("then.damage_min"))
  }

  it("提纳里 17023（穿透 1 + 草 4，Σ=5）：4/6 不再误报；8/10 超 Σ+2=7 仍报（附 Σ 口径说明）", () => {
    // 旧口径取 damage[0]=1 ⇒ 阈值 3 ⇒ 4/6/8/10 全被误报（审计 F6 的方向相反激励）
    expect(dmgOf(1702, "burst", 4)).toHaveLength(0)
    expect(dmgOf(1702, "burst", 6)).toHaveLength(0)
    const eight = dmgOf(1702, "burst", 8)
    expect(eight).toHaveLength(1)
    expect(eight[0].message).toContain("exceeds the skill's base damage 5 + 2")
    expect(eight[0].message).toContain("sum of every literal damage segment")
    expect(dmgOf(1702, "burst", 10)).toHaveLength(1)
  }, 30000)

  it("早柚 E 15072（字面量写在 .do() 闭包内）：低值可核查；P2 起 prepared 15074 不再稀释余量", () => {
    // Σ：15072 = 1 anemo，且 P2 起 prepared 15074（Σ=2、dynamic）被排除出同类型变体窗口
    // ⇒ 阈值 = 1 + 2 = 3（旧口径 4 ≤ 2+2 静默放行，见 docs §10.25 断点清单）
    expect(dmgOf(1507, "elemental_skill", 2)).toHaveLength(0)
    const four = dmgOf(1507, "elemental_skill", 4)
    expect(four).toHaveLength(1)
    expect(four[0].message).toContain("exceeds the skill's base damage 1 + 2")
    expect(dmgOf(1507, "elemental_skill", 6)).toHaveLength(1)
    // 显式 skill_def_id 点名 prepared 技能本身仍走它自己的卡面真值（Σ=2 ⇒ 4 不报）
    const prepared = (damageMin: number) => {
      const p = plan([{
        priority: 1,
        when: [{ field: "self.active.defId", op: "==", value: 1507 }],
        then: { action_case: "useSkill", skill_def_id: 15074, target: 1602, damage_min: damageMin },
        reason: "P2 prepared 精确变体",
      }])
      return lintPlan(p, real).filter((f) => f.kind === "card-face" && f.message.includes("then.damage_min"))
    }
    expect(prepared(4)).toHaveLength(0)
    expect(prepared(5)).toHaveLength(1)
  }, 30000)
})

describe("④c 判据 F6：active.hp 阈值 × 卡面 HP 上限", () => {
  const real: PlanLintContext = { cardFace: buildCardFaceTable() }
  const hp = (p: GamePlanV1) => lintPlan(p, real).filter((f) => f.kind === "card-face" && f.message.includes("card-face HP cap"))

  it("最小复现：self.active.defId==1602 + self.active.hp >= 13（上限 12）→ finding；>= 12 → 不报", () => {
    const at = (value: number) => plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: 1602 }, { field: "self.active.hp", op: ">=", value }],
      then: { action_case: "elementalTuning" },
      reason: "诺艾尔出战 HP 闸",
    }])
    const f = hp(at(13))
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0]")
    expect(f[0].message).toContain("field self.active.hp: condition >= 13 exceeds this character's card-face HP cap 12")
    expect(hp(at(12))).toHaveLength(0)
    // characters.<defId>.hp 形态不受影响（回归）
    const byDefId = plan([{ priority: 1, when: [{ field: "self.characters.1602.hp", op: ">", value: 12 }], then: { action_case: "elementalTuning" }, reason: "指定角色 HP" }])
    expect(hp(byDefId)).toHaveLength(1)
  })

  it("opponent 侧用**同侧** defId 推导；缺 defId / 只有 self 的 defId → 跳过（宁漏不误判）", () => {
    const opponent = plan([{
      priority: 1,
      when: [{ field: "opponent.active.defId", op: "==", value: 1602 }, { field: "opponent.active.hp", op: ">=", value: 13 }],
      then: { action_case: "elementalTuning" },
      reason: "对手出战 HP 闸",
    }])
    expect(hp(opponent)).toHaveLength(1)
    expect(hp(opponent)[0].message).toContain("field opponent.active.hp: condition >= 13")
    // 只有 self 的 defId：不得用来解释 opponent.active.hp（两侧出战角色不同）
    const wrongSide = plan([{
      priority: 1,
      when: [{ field: "self.active.defId", op: "==", value: 1602 }, { field: "opponent.active.hp", op: ">=", value: 13 }],
      then: { action_case: "elementalTuning" },
      reason: "只有 self defId",
    }])
    expect(hp(wrongSide)).toHaveLength(0)
    // 缺 defId 条件 → 跳过
    const noOwner = plan([{ priority: 1, when: [{ field: "self.active.hp", op: ">=", value: 13 }], then: { action_case: "elementalTuning" }, reason: "无持有者" }])
    expect(hp(noOwner)).toHaveLength(0)
    // 非 == 的 defId 条件 → 跳过
    const notEq = plan([{ priority: 1, when: [{ field: "self.active.defId", op: "!=", value: 1602 }, { field: "self.active.hp", op: ">=", value: 13 }], then: { action_case: "elementalTuning" }, reason: "非 == 形态" }])
    expect(hp(notEq)).toHaveLength(0)
  })
})

// ── H8（2026-09-20 静态工具审计修复）：意图局部规则对 ⑥ 类序列 lint 可见 ────
//
// 修复前 pattern-stats 的规则池只收 global + phases ⇒ 意图内的 sets 写侧不可见，
// 全局读侧被判 orphan read（与同树 validate 相反）。修复后意图局部规则以 canonical
// `intent:<id>:global:<p>` 入池。

/** V2 包装：V1 计划 + intents（lint 只读该键；GamePlanV1 类型上无之，测试内结构断言） */
function v2Plan(intents: unknown[], rules: DecisionRuleV1[] = []): GamePlanV1 {
  return { ...plan(rules), version: "GamePlanV2", intents } as unknown as GamePlanV1
}

const sequenceMessages = (p: GamePlanV1): string[] =>
  lintPlan(p).filter((f) => f.kind === "sequence").map((f) => f.message)

describe("H8：意图局部规则的旗标写侧对 ⑥ 类可见（orphan read 假阳性回归）", () => {
  const intentWriter = (id: string, priority: number, sets: string[]) =>
    ({ id, entry_priority: 1, rules: [{ priority, when: [], then: { action_case: "elementalTuning" }, reason: "意图内写侧", sets }] })

  it("B6 回归：意图内 sets 写侧 + 全局读侧 ⇒ 不再报 orphan read（也不再报 dead-end）", () => {
    const p = v2Plan([intentWriter("setup", 5, ["z"])], [
      { priority: 1, when: [{ field: "plan.flag.z", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "全局读侧" },
    ])
    const msgs = sequenceMessages(p)
    expect(msgs.some((m) => m.includes("read but never set"))).toBe(false)
    expect(msgs.some((m) => m.includes("is set but never read"))).toBe(false)
    // 只读 true 的进度标记也不构成 false 分支死锁
    expect(msgs.filter((m) => m.includes("write-true-without-false"))).toHaveLength(0)
  })

  it("意图内 sets 写侧进入 ⑥f latch 判据，path = canonical 意图键", () => {
    const latches = lintPlan(v2Plan([intentWriter("setup", 5, ["z"])]))
      .filter((f) => f.kind === "sequence" && f.message.includes("write-true-without-false"))
    expect(latches).toHaveLength(1)
    expect(latches[0].path).toBe("intent:setup:global:5")
    expect(latches[0].message).toContain("flag 'game:z'")
  })

  it("意图内写而无读（setsTurn）⇒ dead-end finding 可见（修复前该树零输出）", () => {
    const p = v2Plan([{ id: "late", entry_priority: 1, rules: [{ priority: 9, when: [], then: { action_case: "elementalTuning" }, reason: "意图内孤立写侧", setsTurn: ["prep"] }] }])
    const dead = lintPlan(p).filter((f) => f.kind === "sequence" && f.message.includes("is set but never read"))
    expect(dead).toHaveLength(1)
    expect(dead[0].path).toBe("intent:late:global:9")
    expect(dead[0].message).toContain("flag 'turn:prep'")
  })

  it("V1 树行为不变：无 intents 键 ⇒ 同一形态零 sequence finding", () => {
    const p = plan([{ priority: 1, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "无序列字段" }])
    expect(sequenceMessages(p)).toEqual([])
    expect(sequenceMessages(v2Plan([]))).toEqual([])
  })

  it("分工无重复：意图局部规则的「anyOf 稀释」只由 ⑦ mesh 报，⑥ sequence 不重复报", () => {
    const p = v2Plan([{
      id: "diluted",
      entry_priority: 1,
      rules: [{ priority: 4, when: [{ anyOf: [{ field: "plan.flag.x", op: "==", value: true }, { field: "dice.pyro", op: ">=", value: 1 }] }], then: { action_case: "declareEnd" }, reason: "diluted" }],
    }])
    const all = lintPlan(p).filter((f) => f.message.includes("only inside anyOf"))
    expect(all.map((f) => f.kind)).toEqual(["mesh"])
    expect(all[0].path).toBe("intent:diluted:global:4")
    // 该分支仍然只读该规则的序列引用（链级稀释判据未受影响）
    const floor = plan([{ priority: 5, when: [{ anyOf: [{ field: "plan.flag.x", op: "==", value: true }] }], then: { action_case: "declareEnd" }, reason: "floor diluted" }])
    expect(lintPlan(floor).filter((f) => f.kind === "sequence" && f.message.includes("only inside anyOf"))).toHaveLength(1)
  })
})

// ── 第 8 类：理由层即时性（reason-immediacy，2026-09-21，advisory）──────────
/**
 * 取证：`output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md`——d7 把野猪公主
 * 332025「装备被弃置时 +1 万能（上限 2）」写成「打出即得 1 万能骰」。本组钉住
 * 三条腿（引用腿 / 触发式事实腿 / 即时词表）与「绝不阻断」的结构性边界。
 */
describe("lintPlan 第 8 类：理由层即时性（advisory）", () => {
  const BOAR_PRINCESS = 332025
  const VANESSA = 332019
  const MASTER_CHEF = 322005
  const stub = stubTable([
    // 触发式产骰（卡面真值：打出只生成状态，产骰在 .toCombatStatus 之后的触发链上）
    stubDef({ defId: BOAR_PRINCESS, kind: "card", producesDice: 1, triggerDerived: { dice: true } }),
    // 打出即得（对照：同样有 dice 事实但没有 triggerDerived）
    stubDef({ defId: VANESSA, kind: "card", producesDice: 4 }),
    // 触发式产骰 + 抓牌
    stubDef({ defId: MASTER_CHEF, kind: "card", draws: 1, producesDice: 1, triggerDerived: { draws: true, dice: true } }),
  ])
  const immediacyCtx: PlanLintContext = { cardFace: stub }
  const immediacy = (p: GamePlanV1, ctx: PlanLintContext = immediacyCtx) =>
    lintPlan(p, ctx).filter((f) => f.kind === "reason-immediacy")

  it("① 词表常量：tier A 中英两组独立命中 + tier B（free + 产出动词）；裸 free 与中性句不命中", () => {
    const a = (s: string): boolean => REASON_IMMEDIACY_PATTERNS.some((p) => p.test(s))
    const b = (s: string): boolean => REASON_IMMEDIACY_FREE_PATTERNS.some((p) => p.test(s))
    // tier A：中文「立即/白拿」与英文「immediately」
    expect(a("野猪公主0费立即生成1个万能骰")).toBe(true)
    expect(a("前期白拿骰子")).toBe(true)
    expect(a("this card immediately generates 1 omni die")).toBe(true)
    // tier A 反例（且不得被 tier B 收走）
    expect(a("打出这张牌需要 1 个火元素骰")).toBe(false)
    expect(a("打料理后生成 1 随机基础骰并检索料理")).toBe(false)
    expect(b("打出这张牌需要 1 个火元素骰")).toBe(false)
    expect(b("打料理后生成 1 随机基础骰并检索料理")).toBe(false)
    // tier B：free 与产出动词同句相邻 ⇒ 即时性主张
    expect(b("it gives us 2 free dice")).toBe(true)
    expect(b("2 free cards drawn now")).toBe(true)
    // tier B 反例（实测 d5/d6 的 5 条误报句；裸 free = 「不花骰」不是即时性）
    expect(b("a free artifact equip every round afterwards")).toBe(false)
    expect(b("free card generation that spends none of the die budget")).toBe(false)
    expect(b("turns end phases into extra cards for free")).toBe(false)
    expect(b("立本 is free ramp: 3 collected dice convert into 2 cards plus 2 omni dice")).toBe(false)
    // 同句边界（. ; : ! ?）不得跨越
    expect(b("free. it gains 2 dice")).toBe(false)
  })

  it("② 正例（then.card_def_id + 中文「立即」）⇒ 报一条，path 落到该条目的 reason", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "self.lastActionCase", op: "==", value: "none" }],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "野猪公主0费立即生成1万能骰，作为回合第一个快行动打出最划算",
    }])
    const f = immediacy(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].reason")
    expect(f[0].message).toContain(`card ${BOAR_PRINCESS}`)
    expect(f[0].message).toContain("trigger-derived")
    expect(f[0].message).toContain("dice")
    expect(f[0].message).toContain("advisory")
  })

  it("③ 正例：when 的 hand.hasCard.<defId> 引用腿 + 英文即时词（immediately / free）", () => {
    const viaHasCard = plan([{
      priority: 1,
      when: [{ field: "hand.hasCard.322005", op: "==", value: true }],
      then: { action_case: "playCard", card_tag: "ally" },
      reason: "Master Chef immediately gives a free die now",
    }])
    const f = immediacy(viaHasCard)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain(`card ${MASTER_CHEF}`)
    expect(f[0].message).toContain("dice/draws")
  })

  it("④ 反例：同一张触发式卡 + 中性理由 ⇒ 零 finding（文本腿不命中）", () => {
    const p = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "野猪公主：我方装备被弃置时获得 1 万能元素，最多 2 次",
    }])
    expect(immediacy(p)).toEqual([])
  })

  it("⑤ 反例：同一句即时理由 + 打出即得的卡（无 triggerDerived）⇒ 零 finding（事实腿不命中）", () => {
    const p = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: VANESSA },
      reason: "温妮莎传奇立即生成 4 个万能骰",
    }])
    expect(immediacy(p)).toEqual([])
  })

  it("⑥ 无机械引用（只有 card_tag）⇒ 零 finding（引用腿不命中，不做模糊匹配）", () => {
    const p = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_tag: "talent" },
      reason: "天赋牌立即上场",
    }])
    expect(immediacy(p)).toEqual([])
  })

  it("⑦ opening.mulligan 的 keep/toss 同样是引用腿（path = opening.mulligan[i].reason）", () => {
    const keep = plan([])
    keep.opening = {
      chooseActive: [],
      mulligan: [{ keep: { cardDefId: BOAR_PRINCESS }, reason: "野猪公主0费立即生成1个万能骰，前期白拿骰子" }],
      reroll: [],
    }
    const fKeep = immediacy(keep)
    expect(fKeep).toHaveLength(1)
    expect(fKeep[0].path).toBe("opening.mulligan[0].reason")
    const toss = plan([])
    toss.opening = {
      chooseActive: [],
      mulligan: [{ toss: { cardDefId: BOAR_PRINCESS }, reason: "立即弃掉野猪公主" }],
      reroll: [],
    }
    expect(immediacy(toss)).toHaveLength(1)
  })

  it("⑧ selectCard 的 choose.cardDefId 也校核（同一 advisory 口径）", () => {
    const p = plan([])
    p.selectCard = [{ choose: { cardDefId: MASTER_CHEF }, reason: "free draw from the chef" }]
    const f = immediacy(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("selectCard[0].reason")
  })

  it("⑨ 降级态：ctx 缺省 / 卡面表缺省 / 空表 ⇒ 整类静默（环境故障不得读成模型错误）", () => {
    const p = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "立即白拿万能骰",
    }])
    expect(immediacy(p, {})).toEqual([])
    expect(immediacy(p, { cardFace: stubTable([]) })).toEqual([])
  })

  it("⑩ opts.reasonImmediacy=false ⇒ 单独静默本类（其余类不受影响）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "hand.hasCard.321006", op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "立即白拿万能骰",
    }])
    const on = lintPlan(p, immediacyCtx)
    const off = lintPlan(p, immediacyCtx, { reasonImmediacy: false })
    expect(on.filter((f) => f.kind === "reason-immediacy")).toHaveLength(1)
    expect(off.filter((f) => f.kind === "reason-immediacy")).toEqual([])
    // 只静默本类：其余类逐条不变（同一条 finding 序列减去本类）
    expect(off).toEqual(on.filter((f) => f.kind !== "reason-immediacy"))
  })

  it("⑪ 绝不阻断：同一条理由在 validateGamePlan 下仍 ok（只走回注通道，不进 hard issue）", () => {
    const p = plan([{
      priority: 1,
      when: [{ field: "hand.hasCard.332025", op: "==", value: true }],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "野猪公主0费立即生成1个万能骰，前期白拿骰子",
    }])
    expect(immediacy(p)).toHaveLength(1)
    const v = validateGamePlan(p, { deck: { characters: [], cards: [BOAR_PRINCESS] } })
    expect(v.ok).toBe(true)
    expect(v.issues).toEqual([])
  })

  it("⑫ 真实卡面表端到端：332025 命中、332019（打出即得）不命中", () => {
    const real: PlanLintContext = { cardFace: buildCardFaceTable() }
    const boar = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: BOAR_PRINCESS },
      reason: "野猪公主0费立即生成1个万能骰，前期白拿骰子",
    }])
    expect(immediacy(boar, real)).toHaveLength(1)
    const vanessa = plan([{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: VANESSA },
      reason: "温妮莎传奇立即生成 4 个万能骰",
    }])
    expect(immediacy(vanessa, real)).toEqual([])
  })
})

// ── 第 9 类：调和弃牌（tuning，2026-09-29，advisory）────────────────────────
/**
 * 取证：`output/attribution-testdata/_audit-infra/INFRA-DIAGNOSIS.md` R2——`_iter-3`
 * 6 局 10 次调和全部弃 `hand[0]`，其中 2 次弃掉 `311502 祭礼剑`（同一棵树 p54 就是
 * "装武器"规则）、1 次弃掉 `213031 冒险憧憬`（锚点 combo 的 requiredCardDefIds）。
 * 本组钉住两条子判据与「绝不阻断 + 可关」的结构性边界。
 */
describe("lintPlan 第 9 类：调和弃牌（advisory）", () => {
  const SAC_SWORD = 311502
  const DRAW_CARD = 332004
  const stub = stubTable([
    stubDef({ defId: SAC_SWORD, kind: "card", tags: ["weapon"] }),
    stubDef({ defId: DRAW_CARD, kind: "card", tags: ["item"] }),
  ])
  const tuningCtx: PlanLintContext = { cardFace: stub }
  const tuning = (p: GamePlanV1) => lintPlan(p, tuningCtx).filter((f) => f.kind === "tuning")

  const tuningRule = (then: DecisionRuleV1["then"], priority = 45): DecisionRuleV1 => ({
    priority,
    when: [{ field: "hand.count", op: ">=", value: 6 }],
    then,
    reason: "tune when the hand is flooded",
  })

  it("a) 无 discard 约束 ⇒ 报「弃牌对象 = 手牌序第 1 张」，并点名本树依赖的牌", () => {
    const p = plan([
      tuningRule({ action_case: "elementalTuning" }),
      { priority: 54, when: [], then: { action_case: "playCard", card_def_id: SAC_SWORD }, reason: "equip the sword" },
    ])
    const f = tuning(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].then")
    expect(f[0].message).toContain("without a discard selector")
    expect(f[0].message).toContain("hand slot 1")
    expect(f[0].message).toContain(String(SAC_SWORD))
    expect(f[0].message).toContain("rules[1].then.card_def_id")
  })

  it("a) 只有 when 引用的牌也算依赖（hand.hasCard.<defId>）", () => {
    const p = plan([
      tuningRule({ action_case: "elementalTuning" }),
      { priority: 54, when: [{ field: `hand.hasCard.${SAC_SWORD}`, op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "r" },
    ])
    expect(tuning(p)[0].message).toContain("rules[1].when[0]")
  })

  it("b) 有约束但仍允许弃掉链上要用的牌 ⇒ 报具体 defId + 依赖位置", () => {
    const p = plan([
      tuningRule({ action_case: "elementalTuning", discard: { allow_def_ids: [SAC_SWORD] } }),
      { priority: 54, when: [], then: { action_case: "playCard", card_def_id: SAC_SWORD }, reason: "r" },
    ])
    const f = tuning(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].then.discard")
    expect(f[0].message).toContain("forbid_def_ids")
    expect(f[0].message).toContain(String(SAC_SWORD))
  })

  it("b) forbid_tags 或 duplicates_only 收口后不再报（宁漏不误判）", () => {
    const target = { priority: 54, when: [], then: { action_case: "playCard", card_def_id: SAC_SWORD }, reason: "r" } as DecisionRuleV1
    const byTag = plan([tuningRule({ action_case: "elementalTuning", discard: { forbid_tags: ["weapon"] } }), target])
    expect(tuning(byTag)).toEqual([])
    const dup = plan([tuningRule({ action_case: "elementalTuning", discard: { duplicates_only: true } }), target])
    expect(tuning(dup)).toEqual([])
    // 白名单只放行"另一张牌"时，也不报
    const narrowed = plan([tuningRule({ action_case: "elementalTuning", discard: { allow_def_ids: [DRAW_CARD] } }), target])
    expect(tuning(narrowed)).toEqual([])
  })

  it("结构性边界：无调和规则 ⇒ 零 finding；opts.tuning=false 整体静默；findings 不改 ok", () => {
    const withoutTuning = plan([{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "r" }])
    expect(tuning(withoutTuning)).toEqual([])
    const p = plan([tuningRule({ action_case: "elementalTuning" })])
    const off = lintPlan(p, tuningCtx, { tuning: false }).filter((f) => f.kind === "tuning")
    expect(off).toEqual([])
    const on = lintPlan(p, tuningCtx).filter((f) => f.kind === "tuning")
    expect(on).toHaveLength(1)
  })

  it("无 ctx.cardFace 时仍报 a（结构判据），但不会凭标签冤枉（tag 腿需真值）", () => {
    const p = plan([tuningRule({ action_case: "elementalTuning" })])
    const f = lintPlan(p).filter((x) => x.kind === "tuning")
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("without a discard selector")
  })


  it('⑨c 每回合配额闸：自闩 turnFlag 与 lastActionCase != tuning 两种指纹都报，且不误伤"顺序"写法', () => {
    const discarded = { action_case: 'elementalTuning', discard: { duplicates_only: true } } as const
    const quotaByFlag = plan([{
      priority: 45,
      when: [
        { field: 'hand.count', op: '>=', value: 6 },
        { field: 'plan.turnFlag.tuned', op: '==', value: false },
      ],
      then: discarded,
      reason: 'tune at most once per turn',
      setsTurn: ['tuned'],
    }])
    const f1 = tuning(quotaByFlag)
    expect(f1).toHaveLength(1)
    expect(f1[0].path).toBe('rules[0].when')
    expect(f1[0].message).toContain('per-turn quota gate on elemental tuning')
    expect(f1[0].message).toContain('plan.turnFlag.tuned == false')

    const quotaByHistory = plan([{
      priority: 45,
      when: [{ field: 'self.lastActionCase', op: '!=', value: 'elementalTuning' }],
      then: discarded,
      reason: 'do not tune twice in a row',
    }])
    const f2 = tuning(quotaByHistory)
    expect(f2).toHaveLength(1)
    expect(f2[0].message).toContain('lastActionCase')

    // 析取组里的配额闸同样命中（anyOf 成员要扫）
    const quotaInAnyOf = plan([{
      priority: 45,
      when: [{ anyOf: [{ field: 'plan.turnFlag.tuned', op: '==', value: false }, { field: 'hand.count', op: '>=', value: 9 }] }],
      then: discarded,
      reason: 'r',
      setsTurn: ['tuned'],
    }])
    expect(tuning(quotaInAnyOf)).toHaveLength(1)

    // 合法"同窗口顺序"写法：调和规则只 setsTurn，**别的规则**读 == true ⇒ 不报
    const sequencing = plan([
      { priority: 10, when: [{ field: 'plan.turnFlag.tuned', op: '==', value: true }], then: { action_case: 'useSkill', skill_type: 'elemental_skill' }, reason: 'payoff' },
      { priority: 45, when: [{ field: 'hand.count', op: '>=', value: 6 }], then: discarded, reason: 'setup', setsTurn: ['tuned'] },
    ])
    expect(tuning(sequencing)).toEqual([])

    // 他人置位的同名旗标不算"自闩"（只有调和规则的 setsTurn 会进指纹集）
    const foreignFlag = plan([
      { priority: 5, when: [], then: { action_case: 'declareEnd' }, reason: 'r', setsTurn: ['foo'] },
      { priority: 45, when: [{ field: 'plan.turnFlag.foo', op: '==', value: false }], then: discarded, reason: 'r' },
    ])
    expect(tuning(foreignFlag)).toEqual([])
  })
  it("selectCard / mulligan keep 引用的牌同样进依赖面", () => {
    const p = plan([tuningRule({ action_case: "elementalTuning" })])
    p.selectCard = [{ when: [], choose: { cardDefId: SAC_SWORD }, reason: "take the sword" }]
    p.opening.mulligan = [{ when: [], keep: { cardDefId: SAC_SWORD }, reason: "keep the sword" }]
    const msg = tuning(p)[0].message
    expect(msg).toMatch(/selectCard\[0\]\.choose\.cardDefId|opening\.mulligan\[0\]\.keep\.cardDefId/)
  })
})

// ── 方案 B P2：第 ⑩ 类「意图脚本」（advisory；子类 b/c，子类 a 整类跳过）──────
describe("⑩ 意图脚本 lint（kind=\"script\"；子类 b/c，warning 级）", () => {
  const scriptPlan = (script: unknown, horizon?: unknown): GamePlanV1 => v2Plan([{
    id: "S",
    entry_priority: 1,
    rules: [{ priority: 7, then: { action_case: "declareEnd" }, reason: "兜底" }],
    ...(horizon !== undefined ? { horizon } : {}),
    script,
  }])

  const scriptFindings = (p: GamePlanV1, opts?: { script?: boolean }): PlanLintFinding[] =>
    lintPlan(p, undefined, { chain: false, contradiction: false, cardFace: false, repetition: false, sequence: false, mesh: false, reasonImmediacy: false, tuning: false, ...opts } as never)
      .filter((f) => f.kind === "script")

  it("子类 c：steps.length > ceil(horizon.max) ⇒ 尾部有跑不到的风险 finding（与 validate #20a 同判据）", () => {
    const steps = [
      { id: "a", checkpoint: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "一" },
      { id: "b", checkpoint: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, reason: "二" },
    ]
    const hit = scriptFindings(scriptPlan({ steps }, { max: 1 }))
    expect(hit.map((f) => f.path)).toEqual(["intent:S.script.steps"])
    expect(hit[0].message).toContain("script has 2 steps but horizon.max is 1")
    expect(hit[0].message).toContain("soft finding")
    // 文案是条件式：只在「每步都落地」时说尾部跑不到，并给出可达出路
    expect(hit[0].message).toContain("caps the actions consumed while this intent is active")
    expect(hit[0].message).toContain("if every step lands as an action the last 1 step(s) can never run")
    expect(hit[0].message).toContain("raise horizon.max to at least 2")
    expect(hit[0].message).not.toContain("force-exits before the tail can run")
    // horizon.max 足够 / 缺省 ⇒ 不报
    expect(scriptFindings(scriptPlan({ steps }, { max: 2 }))).toEqual([])
    expect(scriptFindings(scriptPlan({ steps }))).toEqual([])
    // 非整数 max：动作数是整数、运行时判 actionsSinceEntry >= max ⇒ 实际硬顶 = ceil(max)
    expect(scriptFindings(scriptPlan({ steps }, { max: 2.5 }))).toEqual([])
    const four = [...steps, { id: "c", then: { action_case: "declareEnd" }, reason: "三" }, { id: "d", then: { action_case: "declareEnd" }, reason: "四" }]
    expect(scriptFindings(scriptPlan({ steps: four }, { max: 2.5 }))[0].message).toContain("the last 1 step(s) can never run")
  })

  it("子类 b：显式空 checkpoint（≡ 省略形态）⇒ 冗余 finding；省略/非空 checkpoint 不报", () => {
    const hit = scriptFindings(scriptPlan({ steps: [
      { id: "a", checkpoint: [], then: { action_case: "elementalTuning" }, reason: "空 checkpoint" },
      { id: "b", checkpoint: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "真 checkpoint" },
      { id: "c", then: { action_case: "declareEnd" }, reason: "省略 checkpoint（合法恒真）" },
    ] }))
    expect(hit.map((f) => f.path)).toEqual(["intent:S:script:0.checkpoint"])
    expect(hit[0].message).toContain("empty array")
    expect(hit[0].message).toContain("always true")
  })

  it("子类 a（脚本步 then 与局部规则重复）**整类跳过**：规定写法不误报", () => {
    // §8.4 的推荐写法：脚本步先试、局部规则接管 —— then 相同是**正确**的兜底结构
    const sameThen = { action_case: "declareEnd" }
    const plan = v2Plan([{
      id: "S",
      entry_priority: 1,
      rules: [{ priority: 7, then: sameThen, reason: "接管同一动作" }],
      script: { steps: [{ id: "a", then: sameThen, reason: "先试" }] },
    }])
    expect(scriptFindings(plan)).toEqual([])
  })

  it("opts.script === false 单独静默本类；V1 树（无 intents）恒零 finding", () => {
    const withEmpty = scriptPlan({ steps: [{ id: "a", checkpoint: [], then: { action_case: "declareEnd" }, reason: "空" }] })
    expect(scriptFindings(withEmpty)).toHaveLength(1)
    expect(scriptFindings(withEmpty, { script: false })).toEqual([])
    expect(scriptFindings(v2Plan(undefined as never))).toEqual([])
    expect(scriptFindings({ ...withEmpty, version: "GamePlanV1", intents: undefined } as unknown as GamePlanV1)).toEqual([])
  })

  it("脚本类不影响 validateGamePlan 的 ok 判定（advisory 纪律）", () => {
    const plan = scriptPlan({ steps: [{ id: "a", checkpoint: [], then: { action_case: "declareEnd" }, reason: "空" }] }, { max: 1 })
    const v = validateGamePlan(plan as never, { deck: { characters: [], cards: [] } })
    expect(v.ok).toBe(true)
    expect(scriptFindings(plan)).toHaveLength(1)
  })
})

// ── 方案 B P3：⑩ 类的两个探针反面教材判据（(e) 入口自锁 / (f) checkpoint 空转）──
describe("⑩ 脚本 lint P3 子类：(e) 入口自锁 / (f) checkpoint 空转", () => {
  const step = (over: Record<string, unknown>) => ({ reason: "r", ...over })
  const scriptPlan = (entryWhen: unknown[], steps: unknown[]): GamePlanV1 => v2Plan([{
    id: "S",
    entry_priority: 1,
    entry_when: entryWhen,
    rules: [{ priority: 7, then: { action_case: "declareEnd" }, reason: "兜底" }],
    script: { steps },
  }])
  const lintScript = (p: GamePlanV1): PlanLintFinding[] => lintPlan(p, undefined, {
    chain: false, contradiction: false, cardFace: false, repetition: false, sequence: false, mesh: false, reasonImmediacy: false, tuning: false,
  } as never).filter((f) => f.kind === "script")

  it("(e) qm/d0 形态：入口 4 重合取且与脚本步共享 ≥2 个稀缺字段 ⇒ warning", () => {
    // 入口：在场 ∧ 能量满 ∧ 手牌有 311303 ∧ 骰色闸；脚本：playCard 311303 → burst（checkpoint 能量满）
    const plan = scriptPlan(
      [
        { field: "self.active.defId", op: "==", value: 1104 },
        { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" },
        { field: "hand.hasCard.311303", op: "==", value: true },
        { field: "dice.cryo+omni", op: ">=", value: 3 },
      ],
      [
        step({ then: { action_case: "playCard", card_def_id: 311303 }, on_step_miss: "fallback-to-rules" }),
        step({ checkpoint: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }], then: { action_case: "useSkill", skill_def_id: 11012 }, on_step_miss: "fallback-to-rules", on_checkpoint_fail: "fallback-to-rules" }),
      ],
    )
    const hit = lintScript(plan)
    const entry = hit.find((f) => f.message.includes("entry_when repeats the script's scarce payoff conditions"))
    expect(entry).toBeDefined()
    expect(entry!.path).toBe("intent:S.entry_when")
    expect(entry!.message).toContain("hand.hasCard.311303")
    expect(entry!.message).toContain("self.active.energy")
    expect(entry!.message).toContain("qm/d0")
  })

  it("(e) 反例：高命中入口（在场 + 窗口）⇒ 不报；只共享 1 个稀缺字段 ⇒ 不报", () => {
    const healthy = scriptPlan(
      [{ field: "self.active.defId", op: "==", value: 1104 }],
      [
        step({ then: { action_case: "playCard", card_def_id: 311303 }, on_step_miss: "fallback-to-rules" }),
        step({ checkpoint: [{ field: "opponent.active.aura", op: "==", value: "pyro" }], then: { action_case: "useSkill", skill_def_id: 11012 }, on_step_miss: "fallback-to-rules" }),
      ],
    )
    expect(lintScript(healthy)).toEqual([])
    // 只共享 1 个稀缺字段（手牌）⇒ 宁漏不误判，不报
    const oneShared = scriptPlan(
      [{ field: "hand.hasCard.311303", op: "==", value: true }],
      [step({ then: { action_case: "playCard", card_def_id: 311303 }, on_step_miss: "fallback-to-rules" })],
    )
    expect(lintScript(oneShared)).toEqual([])
  })

  it("(f) ds/d7 形态：单步 checkpoint 合取 ≥3 条且含稀缺字段 ⇒ warning", () => {
    const plan = scriptPlan(
      [{ field: "self.active.defId", op: "==", value: 1209 }],
      [
        step({
          checkpoint: [
            { field: "hand.hasCard.311303", op: "==", value: true },
            { field: "dice.cryo+omni", op: ">=", value: 3 },
            { field: "self.active.energy", op: ">=", value: 3 },
          ],
          then: { action_case: "useSkill", skill_def_id: 12092 },
          on_step_miss: "fallback-to-rules",
          on_checkpoint_fail: "fallback-to-rules",
        }),
      ],
    )
    const hit = lintScript(plan)
    const cp = hit.find((f) => f.message.includes("checkpoint stacks"))
    expect(cp).toBeDefined()
    expect(cp!.path).toBe("intent:S:script:0.checkpoint")
    expect(cp!.message).toContain("hand.hasCard.311303")
    expect(cp!.message).toContain("ds/d7")
    // (e) 不因单条入口而误报（入口只有在场）
    expect(hit.some((f) => f.message.includes("entry_when repeats"))).toBe(false)
  })

  it("(f) 反例：3 条但从宽全是高命中 / 2 条含稀缺 ⇒ 都不报", () => {
    const wideAllHighHit = scriptPlan(
      [{ field: "self.active.defId", op: "==", value: 1209 }],
      [step({
        checkpoint: [
          { field: "self.active.defId", op: "==", value: 1209 },
          { field: "opponent.active.aura", op: "==", value: "pyro" },
          { field: "round", op: ">=", value: 2 },
        ],
        then: { action_case: "useSkill", skill_def_id: 12092 },
        on_step_miss: "fallback-to-rules",
      })],
    )
    expect(lintScript(wideAllHighHit)).toEqual([])
    const twoConjuncts = scriptPlan(
      [{ field: "self.active.defId", op: "==", value: 1209 }],
      [step({
        checkpoint: [
          { field: "hand.hasCard.311303", op: "==", value: true },
          { field: "dice.cryo+omni", op: ">=", value: 3 },
        ],
        then: { action_case: "useSkill", skill_def_id: 12092 },
        on_step_miss: "fallback-to-rules",
      })],
    )
    expect(lintScript(twoConjuncts)).toEqual([])
  })

  it("无脚本计划零 finding 回归（V1 / V2 无 script）", () => {
    expect(lintScript(v2Plan(undefined as never))).toEqual([])
    expect(lintScript(v2Plan([{ id: "A", entry_priority: 1, rules: [], entry_when: [{ field: "hand.hasCard.1", op: "==", value: true }] }]))).toEqual([])
  })
})

// ── 第 ⑪ 类：defId↔reason 一致性（reason-defid，2026-10-05，advisory）──────────
/**
 * 取证：`output/opp-estimate-plan-ab-20261004/REPORT.md` §5.2——4.6 闸写
 * `opp.estimate.holdP.332037`（噔噔！）而 reason 说「热诚之火」（真身 331302），
 * 两张都 ×2 故闸照点、守错了牌，现有 ①–⑩ 类校核与锚点机检全不覆盖。
 *
 * 本组钉住 5 条要求（事故复现 / 正确例 / reason 不提卡名 / reason 同时提两张卡 /
 * then.card_def_id 版本各一例）+ 词表的歧义/长度/最长名边界 + 门控 + 降级 + 不阻断。
 */
describe("lintPlan 第 ⑪ 类：defId↔reason 一致性（advisory）", () => {
  const DENGDENG = 332037
  const RESONANCE_PYRO = 331302
  const LOTUS_CRISP = 333003
  const PLANNER = 332004

  /**
   * ⑪ 的表桩：在既有 `stubTable` 上补 `nameOf` / `faceNames`（⑪ 的词表取数面）。
   * 桩里 `faceNames` 只给 card 类别条目（与真实表的 kind 语义一致）。
   */
  function nameTable(cards: Array<[number, string]>): CardFaceTable {
    const base = stubTable(cards.map(([defId]) => stubDef({ defId, kind: "card" })))
    return {
      ...base,
      nameOf: (defId) => cards.find(([id]) => id === defId)?.[1],
      faceNames: () => cards.map(([defId, name]) => ({ defId, kind: "card" as const, name })),
    }
  }

  const NAMES: Array<[number, string]> = [
    [DENGDENG, "噔噔！"],
    // 数据包 JSDoc 真名带「元素共鸣：」类别前缀，LLM 在 reason 里写的是真名那半（事故现场）
    [RESONANCE_PYRO, "元素共鸣：热诚之火"],
    [LOTUS_CRISP, "莲花酥"],
    [PLANNER, "运筹帷幄"],
  ]
  const ctx: PlanLintContext = { cardFace: nameTable(NAMES) }
  const reasonDefId = (p: GamePlanV1, c: PlanLintContext = ctx) =>
    lintPlan(p, c).filter((f) => f.kind === "reason-defid")

  /** 事故现场原句（`plans/shuizao.est.json` 规则 4.6 的 reason 逐字） */
  const ACCIDENT_REASON = "对手爆发就绪且可能握热诚之火(332037,增伤不在 threat 上界内)、我方出战残血时预防性吃莲花酥(-3)。"

  it("① 事故复现：holdP.332037 + reason「热诚之火」⇒ 命中，消息含 331302/332037 两 id", () => {
    const p = plan([{
      priority: 46,
      when: [
        { field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 },
        { field: "hand.hasCard.333003", op: "==", value: true },
      ],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    const f = reasonDefId(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].reason")
    // 两个 id 都在文案里：被引用的 332037 与 reason 真正说的 331302
    expect(f[0].message).toContain(String(DENGDENG))
    expect(f[0].message).toContain(String(RESONANCE_PYRO))
    expect(f[0].message).toContain("热诚之火")
    // 引用槽位的可定位 path（holdP 在 when 上、不是 then.card_def_id）
    expect(f[0].message).toContain("rules[0].when[0]")
    expect(f[0].message).toContain("advisory")
  })

  it("② 正确例：holdP.331302 + reason「热诚之火」⇒ 不报（引用卡被 reason 命名）", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.331302", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: "opponent may hold 热诚之火, eat 莲花酥 proactively",
    }])
    expect(reasonDefId(p)).toEqual([])
  })

  it("③ reason 不提卡名 ⇒ 不报", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: "opponent burst is ready and our active is low, play a proactive heal",
    }])
    expect(reasonDefId(p)).toEqual([])
  })

  it("④ reason 同时提到两张卡（含被引用卡自己）⇒ 不报（宁漏）", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "declareEnd" },
      reason: "握有噔噔！时若对手可能握热诚之火，就吃莲花酥防一手",
    }])
    // 命中面非空（热诚之火/莲花酥 都不是被引用卡），但 reason 命名了被引用卡 332037 ⇒ 一致，不报
    expect(reasonDefId(p)).toEqual([])
  })

  it("⑤ then.card_def_id 版本：默认**只进引用集、不单独成案**（零误报收窄）；显式开 reasonDefIdThenCard 才成案", () => {
    const p = plan([{
      priority: 46,
      when: [],
      then: { action_case: "playCard", card_def_id: DENGDENG },
      reason: "吃莲花酥防热诚之火",
    }])
    // 默认口径：then 不是可成案侧 ⇒ 零 finding（实测 952 份真实归档计划里，把 then 当可成案
    // 侧会出 193 条 finding 且全是"reason 用别的卡解释这次行动"的假阳，见文件头 ⑪）
    expect(reasonDefId(p)).toEqual([])
    // 原始信号留作取证面：显式开才报一条，消息含两个 id 与命中卡名
    const on = lintPlan(p, ctx, { reasonDefIdThenCard: true }).filter((f) => f.kind === "reason-defid")
    expect(on).toHaveLength(1)
    expect(on[0].path).toBe("rules[0].reason")
    expect(on[0].message).toContain(String(DENGDENG))
    expect(on[0].message).toContain(String(RESONANCE_PYRO))
    expect(on[0].message).toContain("莲花酥")
    expect(on[0].message).toContain("rules[0].then.card_def_id")
    // 反例（同一开关下）：reason 命名了打出的那张牌 ⇒ 一致，不报
    const right = plan([{
      priority: 46,
      when: [],
      then: { action_case: "playCard", card_def_id: DENGDENG },
      reason: "打出噔噔！抓两张牌",
    }])
    expect(reasonDefId(right)).toEqual([])
    expect(lintPlan(right, ctx, { reasonDefIdThenCard: true }).filter((f) => f.kind === "reason-defid")).toEqual([])
  })

  it("⑤b then.card_def_id 始终参与引用集：事故现场的 莲花酥 不会被列成「另一张卡」（默认同一条 finding）", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    const f = reasonDefId(p)
    expect(f).toHaveLength(1)
    // 即使显式打开 then 侧，333003 也被引用集排除 ⇒ 仍然只有 holdP 那一条，且不指控 莲花酥
    const on = lintPlan(p, ctx, { reasonDefIdThenCard: true }).filter((x) => x.kind === "reason-defid")
    expect(on).toHaveLength(1)
    expect(on[0].message).not.toContain(String(LOTUS_CRISP))
  })

  it("⑤c 全树级抑制：reason 提到的是树里本来就在用的牌 ⇒ 不报（宁漏；纯收窄）", () => {
    const p = plan([
      {
        priority: 10,
        when: [{ field: "hand.hasCard.332004", op: "==", value: true }],
        then: { action_case: "playCard", card_def_id: PLANNER },
        reason: "打出运筹帷幄补两张牌",
      },
      {
        priority: 46,
        when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
        then: { action_case: "declareEnd" },
        // 「运筹帷幄」被本树另一条规则引用 ⇒ 视为正常上下文，不构成 332037 的错标证据
        reason: "对手可能握噔噔！前先用运筹帷幄把手牌补起来",
      },
    ])
    // 注：本条 reason 也点名了被引用卡 332037 本身，故双重不报；再给一条只提 运筹帷幄 的
    expect(reasonDefId(p)).toEqual([])
    const onlyOther = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "declareEnd" },
      reason: "先把运筹帷幄兑现，再看对手爆发",
    }, {
      priority: 50,
      when: [],
      then: { action_case: "playCard", card_def_id: PLANNER },
      reason: "dig for answers with 运筹帷幄",
    }])
    expect(reasonDefId(onlyOther)).toEqual([])
  })

  it("⑤d 词表不收 `X·Y` 的尾段（`鼓舞/宁静/疗愈` 一类通用词是最大误报源）", () => {
    const composite = nameTable([
      [DENGDENG, "噔噔！"],
      [333026, "奇瑰之汤·鼓舞"],
      [333024, "奇瑰之汤·宁静"],
    ])
    const p = plan([{
      priority: 1,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "declareEnd" },
      // 「鼓舞领域」是战斗状态名（班尼特天赋生成），不是卡 333026
      reason: "let the 鼓舞领域 stack, ignore the 宁静 tail",
    }])
    expect(reasonDefId(p, { cardFace: composite })).toEqual([])
  })

  it("⑥ 词表边界：歧义名（同名多 defId）/ 长度 < 2 的名字都不产生 finding（宁漏不误判）", () => {
    const ambiguous = nameTable([
      [DENGDENG, "噔噔！"],
      [300001, "千岩牢固"],
      [300002, "千岩牢固"],
      [300003, "火"],
      [LOTUS_CRISP, "莲花酥"],
    ])
    const p = plan([{
      priority: 1,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "declareEnd" },
      // 歧义名 + 单字名都在 reason 里，但都不该被读成「另一张卡」
      reason: "千岩牢固 与 火 都在考虑范围内",
    }])
    expect(reasonDefId(p, { cardFace: ambiguous })).toEqual([])
  })

  it("⑦ 最长名优先：命中名是另一个命中名的真子串时只按最长名报（不额外指控前缀卡）", () => {
    const composite = nameTable([
      // 「超导祝佑·极寒」的真名含「超导祝佑」，后者又是「元素幻变：超导祝佑」的尾段别名
      [DENGDENG, "噔噔！"],
      [303041, "超导祝佑·极寒"],
      [331004, "元素幻变：超导祝佑"],
    ])
    const p = plan([{
      priority: 1,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "declareEnd" },
      reason: "plan around 超导祝佑·极寒 this round",
    }])
    const f = reasonDefId(p, { cardFace: composite })
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("303041")
    // 「超导祝佑」（331004）是命中串的真子串 ⇒ 不额外指控
    expect(f[0].message).not.toContain("331004")
  })

  it("⑧ 门控：opts.reasonDefId=false ⇒ 单独静默本类（其余类逐条不变）", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    const on = lintPlan(p, ctx)
    const off = lintPlan(p, ctx, { reasonDefId: false })
    expect(on.filter((f) => f.kind === "reason-defid")).toHaveLength(1)
    expect(off.filter((f) => f.kind === "reason-defid")).toEqual([])
    expect(off).toEqual(on.filter((f) => f.kind !== "reason-defid"))
  })

  it("⑨ 降级态：ctx 缺省 / 卡面表缺省 / 空表 / 表不提供 faceNames ⇒ 整类静默", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    expect(reasonDefId(p, {})).toEqual([])
    expect(reasonDefId(p, { cardFace: stubTable([]) })).toEqual([])
    // 旧表桩（无 faceNames，只有 get）⇒ 词表不可用
    expect(reasonDefId(p, { cardFace: stubTable(NAMES.map(([defId]) => stubDef({ defId, kind: "card" }))) })).toEqual([])
  })

  it("⑩ 绝不阻断：同一棵树在 validateGamePlan 下仍 ok（只走回注通道，不进 hard issue）", () => {
    const p = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    expect(reasonDefId(p)).toHaveLength(1)
    const v = validateGamePlan(p, { deck: { characters: [], cards: [DENGDENG, LOTUS_CRISP, RESONANCE_PYRO] } })
    expect(v.ok).toBe(true)
    expect(v.issues).toEqual([])
  })

  it("⑪ 真实卡面表端到端：estimate 闸错标 332037/正确 331302 各一例（零网络、源码扫描）", () => {
    const real: PlanLintContext = { cardFace: buildCardFaceTable() }
    const wrong = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.332037", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON,
    }])
    const f = reasonDefId(wrong, real)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("331302")
    expect(f[0].message).toContain("332037")
    const right = plan([{
      priority: 46,
      when: [{ field: "opp.estimate.holdP.331302", op: ">=", value: 0.2 }],
      then: { action_case: "playCard", card_def_id: LOTUS_CRISP },
      reason: ACCIDENT_REASON.replace("(332037,增伤不在 threat 上界内)", ""),
    }])
    expect(reasonDefId(right, real)).toEqual([])
  })
})

// ── 第 ⑫ 类：estimate 盲区（estimate-blindspot，2026-10-05，advisory）────────────
/**
 * 取证：`output/opp-estimate-plan-ab-20261004/updated-chain/REPORT-shuizao.md`「## Round 4」
 * §R4.3/§R4.4/§R4.8-5 与 `updated-chain-huosai/REPORT-huosai.md`「# Round 4」§R4.0/§R4.7——
 * 四轮提示词加码把 `opp.estimate.*` 采用率钉在 0，而模型反复写出
 * 「`opp.threat.lethal == false` ∧ `opp.threat.burstReady` ⇒ 防守」的中段闸却省略 estimate 腿
 * （教科书例 = shuizao r4s2 `global:36`：`burstReady == true ∧ ¬satied ∧ lethal == false`
 * ⇒ 莲花酥 333003）。本类把「合取项省略」做成起草期内可回注的 finding。
 *
 * 注意与 ⑪ 的口径差：⑫ **期望在零采用树上命中**（起草期推动器），故本组只钉判据形态与
 * 豁免边界，不追求「不报」。
 */
describe("lintPlan 第 ⑫ 类：estimate 盲区（advisory）", () => {
  const LOTUS_CRISP = 333003
  const HEAL_FOOD = 333005
  const WEAPON = 311303
  const NON_FOOD = 332006

  const faceStub = stubTable([
    stubDef({ defId: LOTUS_CRISP, kind: "card", tags: ["barrier", "food"] }),
    stubDef({ defId: HEAL_FOOD, kind: "card", tags: ["food"], heal: [1] }),
    stubDef({ defId: WEAPON, kind: "card", tags: ["weapon"] }),
    stubDef({ defId: NON_FOOD, kind: "card", tags: ["item"] }),
  ])

  /** ⑫ 的 opponent 维度：缺省 known_deck（estimate 可用）；unknown_deck 走豁免 */
  const planFor = (rules: DecisionRuleV1[], kind: "unknown_deck" | "known_deck" | "mirror" = "known_deck"): GamePlanV1 => ({
    ...plan(rules),
    context: {
      deckCode: "ABC",
      opponent: kind === "known_deck" ? { kind: "known_deck", deckCode: "OPP" } : { kind },
    },
  })

  const blind = (p: GamePlanV1, opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, { cardFace: faceStub }, opts).filter((f) => f.kind === "estimate-blindspot")

  /** 教科书例（shuizao r4s2 global:36 逐字形态）：burstReady ∧ ¬satied ∧ lethal==false ⇒ 莲花酥 */
  const textbook = (extra: WhenConditionV1[] = [], then: DecisionRuleV1["then"] = { action_case: "playCard", card_def_id: LOTUS_CRISP }) =>
    planFor([{
      priority: 36,
      when: [
        { field: "opp.threat.burstReady", op: "==", value: true },
        { field: "self.active.satied", op: "==", value: false },
        { field: "opp.threat.lethal", op: "==", value: false },
        ...extra,
      ],
      then,
      reason: "opponent burst is ready and the upper bound says not lethal: eat 莲花酥 proactively",
    }])

  it("① 教科书例命中（lethal==false + burstReady + 防守 then，无 estimate）", () => {
    const f = blind(textbook())
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].when")
    expect(f[0].message).toContain("opp.threat.lethal == false")
    expect(f[0].message).toContain("opp.threat.burstReady")
    expect(f[0].message).toContain("opp.estimate.holdP")
    expect(f[0].message).toContain("opp.estimate.response.burst")
    expect(f[0].message).toContain("advisory")
  })

  it("② 含 estimate 腿 ⇒ 不报（field 形态与 `$` 动态引用形态都算已有腿）", () => {
    expect(blind(textbook([{ field: "opp.estimate.holdP.331302", op: ">=", value: 0.2 }]))).toEqual([])
    expect(blind(textbook([{ field: "self.active.hp", op: "<=", value: "$opp.estimate.response.burst" }]))).toEqual([])
    // anyOf 组内的 estimate 腿同样算已有（递归扫描）
    expect(blind(textbook([{ anyOf: [{ field: "opp.estimate.response.heal", op: ">=", value: 0.3 }] }]))).toEqual([])
  })

  it("③ unknown_deck ⇒ 豁免不报（estimate 恒 undefined，结构上不可用）；mirror/known_deck 报", () => {
    const rules: DecisionRuleV1[] = [{
      priority: 36,
      when: [
        { field: "opp.threat.burstReady", op: "==", value: true },
        { field: "opp.threat.lethal", op: "==", value: false },
      ],
      then: { action_case: "switchActive", target: 1104 },
      reason: "keep the active alive",
    }]
    expect(blind(planFor(rules, "unknown_deck"))).toEqual([])
    expect(blind(planFor(rules, "mirror"))).toHaveLength(1)
    expect(blind(planFor(rules, "known_deck"))).toHaveLength(1)
  })

  it("④ 纯进攻规则（无 threat 族字段）⇒ 不报", () => {
    const p = planFor([{
      priority: 5,
      when: [
        { field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" },
        { field: "opponent.active.aura", op: "==", value: "pyro" },
      ],
      then: { action_case: "useSkill", skill_type: "burst" },
      reason: "burst window",
    }])
    expect(blind(p)).toEqual([])
  })

  it("⑤ anyOf 组内的 threat 信号同样命中（递归扫描）", () => {
    const p = planFor([{
      priority: 20,
      when: [
        { anyOf: [
          { field: "opp.threat.burstP", op: ">=", value: 0.5 },
          { field: "round", op: ">=", value: 4 },
        ] },
        { field: "self.active.satied", op: "==", value: false },
      ],
      then: { action_case: "switchActive", target: 1104 },
      reason: "mid-game defense",
    }])
    const f = blind(p)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("opp.threat.burstP")
  })

  it("⑥ 门控：opts.estimateBlindspot=false ⇒ 单独静默本类（其余类逐条不变）", () => {
    const p = textbook()
    const on = lintPlan(p, { cardFace: faceStub })
    const off = lintPlan(p, { cardFace: faceStub }, { estimateBlindspot: false })
    expect(on.filter((f) => f.kind === "estimate-blindspot")).toHaveLength(1)
    expect(off.filter((f) => f.kind === "estimate-blindspot")).toEqual([])
    expect(off).toEqual(on.filter((f) => f.kind !== "estimate-blindspot"))
  })

  it("⑦ 防守型 then 判据：switchActive / 料理·治疗牌（tag 或字面 heal）命中，其余不命中", () => {
    // switchActive
    expect(blind(textbook([], { action_case: "switchActive", target: 1104 }))).toHaveLength(1)
    // playCard + card_tag=food（不依赖卡面表）
    expect(blind(textbook([], { action_case: "playCard", card_tag: "food" }))).toHaveLength(1)
    // playCard + 字面 heal 的料理
    expect(blind(textbook([], { action_case: "playCard", card_def_id: HEAL_FOOD }))).toHaveLength(1)
    // 非料理（武器）/ 非 playCard / 查不到的 defId ⇒ 不算防守，不报
    expect(blind(textbook([], { action_case: "playCard", card_def_id: WEAPON }))).toEqual([])
    expect(blind(textbook([], { action_case: "playCard", card_def_id: NON_FOOD }))).toEqual([])
    expect(blind(textbook([], { action_case: "useSkill", skill_type: "elemental_skill" }))).toEqual([])
    expect(blind(textbook([], { action_case: "playCard", card_def_id: 999999 }))).toEqual([])
    // 表缺失 ⇒ 只影响 card_def_id 料理腿（switchActive / card_tag=food 不依赖表）
    const noFace = lintPlan(textbook([], { action_case: "playCard", card_def_id: LOTUS_CRISP }), {}).filter((f) => f.kind === "estimate-blindspot")
    expect(noFace).toEqual([])
    expect(lintPlan(textbook([], { action_case: "switchActive", target: 1104 }), {}).filter((f) => f.kind === "estimate-blindspot")).toHaveLength(1)
  })

  it("⑧ 绝不阻断：同一条规则在 validateGamePlan 下仍 ok（只走回注通道，不进 hard issue）", () => {
    const p = textbook()
    expect(blind(p)).toHaveLength(1)
    const v = validateGamePlan(p, { deck: { characters: [1104], cards: [LOTUS_CRISP] } })
    expect(v.ok).toBe(true)
    expect(v.issues).toEqual([])
  })

  it("⑨ 真实卡面表端到端：莲花酥（barrier+food，无字面 heal）仍判为料理 ⇒ 命中", () => {
    const real: PlanLintContext = { cardFace: buildCardFaceTable() }
    const p = textbook()
    const f = lintPlan(p, real).filter((x) => x.kind === "estimate-blindspot")
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("opp.estimate.holdP")
  })
})

// ── 第 ⑬ 类：estimate 腿真 0（estimate-leg-true-zero，2026-10-05，advisory）──────
/**
 * 取证：`output/opp-estimate-plan-ab-20261004/updated-chain-huosai/REPORT-huosai.md`
 * 「# Round 5」§R5.5——r5s2 写 `opp.estimate.response.burst >= 0.3`，而对手（水早）牌表的
 * burst 桶 = **真 0**（0 张直充牌）：trace 全量 1,061/1,061 条恒 0、批次实测 **0/352 命中**
 * = 结构性死规则。本组用**真实归档牌表**（`DEFAULT_ASSETS_MANAGER.decode`，纯本地）钉住
 * 三支判据（response 桶 / remaining 类别 / holdP defId）、方向闸、豁免与门控。
 *
 * 牌表档案（实测读数）：
 * - 水早 `FZDhyUAN…`：burst 0 / diceFix 0 / heal 1 / swap 4；类别 food 1、resonance 0；
 *   含 311303×2、333003×1，不含 331302；
 * - `ASBg2xwO…`：burst 1 / diceFix 1 / heal 3（同桶对照 = 桶非空）；
 * - `EUBx0XAN…`：food 0 / resonance 0 / heal 0（类别真 0 对照）。
 */
describe("lintPlan 第 ⑬ 类：estimate 腿真 0（advisory）", () => {
  const SHUIZAO = "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA"
  const BURST_DECK = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
  const NO_FOOD_DECK = "EUBx0XANARHAlKMZCkExOkgPFECB9IEPGGEQA7MQCzExTIUUGMFQisIYDKEglcQZDGAA"
  const LOTUS_CRISP = 333003
  const BOOSTER_IN_SHUZAO = 311303 // 狼的末路：水早牌表内 ×2
  const BOOSTER_NOT_IN_SHUZAO = 331302 // 热诚之火：水早牌表内 0 张

  const planVs = (
    rules: DecisionRuleV1[],
    opponent: { kind: "known_deck"; deckCode: string } | { kind: "unknown_deck" } | { kind: "mirror" },
    ownDeck: string = SHUIZAO,
  ): GamePlanV1 => ({ ...plan(rules), context: { deckCode: ownDeck, opponent } })

  const trueZero = (p: GamePlanV1, opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, {}, opts).filter((f) => f.kind === "estimate-leg-true-zero")

  /** 中段防守闸（教科书形态：`lethal == false` ∧ estimate 腿 ⇒ 莲花酥） */
  const defensiveRule = (estimate: WhenConditionV1[], priority = 15): DecisionRuleV1 => ({
    priority,
    when: [
      { field: "opp.threat.lethal", op: "==", value: false },
      ...estimate,
      { field: "self.active.satied", op: "==", value: false },
    ],
    then: { action_case: "playCard", card_def_id: LOTUS_CRISP, card_tag: "food" },
    reason: "mid-ground defense",
  })

  it("① response.burst >= 0.3 + 对手牌表 burst 桶真 0（水早）⇒ 命中，且判为顶层合取项（整条规则死）", () => {
    const p = planVs([defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])], { kind: "known_deck", deckCode: SHUIZAO })
    const f = trueZero(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].when[1]")
    expect(f[0].message).toContain("response.burst")
    expect(f[0].message).toContain("0 cards")
    expect(f[0].message).toContain("top-level conjunct")
    expect(f[0].message).toContain("advisory")
  })

  it("② 同桶但对手牌表有 burst 卡 ⇒ 不报（同桶对照，证明不是「凡 burst 都报」）", () => {
    const p = planVs([defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])], { kind: "known_deck", deckCode: BURST_DECK })
    expect(trueZero(p)).toEqual([])
  })

  it("③ holdP.<不在对手牌表的 defId> ⇒ 命中；④ holdP.<在对手牌表> ⇒ 不报", () => {
    const dead = planVs([defensiveRule([{ field: `opp.estimate.holdP.${BOOSTER_NOT_IN_SHUZAO}`, op: ">=", value: 0.2 }])], { kind: "known_deck", deckCode: SHUIZAO })
    const f = trueZero(dead)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain(String(BOOSTER_NOT_IN_SHUZAO))
    expect(f[0].message).toContain("not in their deck list")
    const alive = planVs([defensiveRule([{ field: `opp.estimate.holdP.${BOOSTER_IN_SHUZAO}`, op: ">=", value: 0.2 }])], { kind: "known_deck", deckCode: SHUIZAO })
    expect(trueZero(alive)).toEqual([])
  })

  it("⑤ remaining.<cat> 对「该类别 0 张」的牌表 ⇒ 命中；类别非空 ⇒ 不报", () => {
    const deadFood = planVs([defensiveRule([{ field: "opp.estimate.remaining.food", op: ">=", value: 1 }])], { kind: "known_deck", deckCode: NO_FOOD_DECK })
    const f = trueZero(deadFood)
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("remaining.food")
    expect(f[0].message).toContain('0 "food" cards')
    // 水早牌表 food = 1 张 ⇒ 活；resonance = 0 张 ⇒ 死
    expect(trueZero(planVs([defensiveRule([{ field: "opp.estimate.remaining.food", op: ">=", value: 1 }])], { kind: "known_deck", deckCode: SHUIZAO }))).toEqual([])
    expect(trueZero(planVs([defensiveRule([{ field: "opp.estimate.remaining.resonance", op: ">=", value: 1 }])], { kind: "known_deck", deckCode: SHUIZAO }))).toHaveLength(1)
  })

  it("⑥ 方向闸：只有「要求值 > 0」才算（>= 0 / <= / < / == 0 / != x 不算；> 0 / != 0 算；$ 动态值不判）", () => {
    const at = (op: string, value: unknown) => planVs([defensiveRule([{ field: "opp.estimate.response.burst", op, value } as WhenConditionV1])], { kind: "known_deck", deckCode: SHUIZAO })
    // 恒真 / 「期待为零」/ 被 0 满足 ⇒ 不算
    expect(trueZero(at(">=", 0))).toEqual([])
    expect(trueZero(at(">", 0.3))).toHaveLength(1)
    expect(trueZero(at("<=", 0.5))).toEqual([])
    expect(trueZero(at("<", 1))).toEqual([])
    expect(trueZero(at("==", 0))).toEqual([])
    expect(trueZero(at("==", 0.3))).toHaveLength(1)
    expect(trueZero(at("!=", 0))).toHaveLength(1)
    expect(trueZero(at("!=", 0.3))).toEqual([])
    // `$` 动态值 / 非数值 ⇒ 方向不可判，不报（宁漏）
    expect(trueZero(at(">=", "$self.active.hp"))).toEqual([])
    expect(trueZero(at(">=", "0.3"))).toEqual([])
  })

  it("⑦ unknown_deck / 缺 deckCode / 畸形 deckCode ⇒ 整类静默（无真值不判）", () => {
    const rule = () => [defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])]
    expect(trueZero(planVs(rule(), { kind: "unknown_deck" }))).toEqual([])
    expect(trueZero(planVs(rule(), { kind: "known_deck", deckCode: "" }))).toEqual([])
    expect(trueZero(planVs(rule(), { kind: "known_deck", deckCode: "NOT-A-DECK-CODE" }))).toEqual([])
  })

  it("⑧ 绝不阻断：同一条规则在 validateGamePlan 下仍 ok（只走回注通道，不进 hard issue）", () => {
    const p = planVs([defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])], { kind: "known_deck", deckCode: SHUIZAO })
    expect(trueZero(p)).toHaveLength(1)
    const v = validateGamePlan(p, { deck: { characters: [], cards: [LOTUS_CRISP] } })
    expect(v.ok).toBe(true)
    expect(v.issues).toEqual([])
  })

  it("⑨ mirror：对手牌表 = 己方 deckCode（同码 ⇒ 同判定）", () => {
    const rule = [defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])]
    expect(trueZero(planVs(rule, { kind: "mirror" }, SHUIZAO))).toHaveLength(1)
    expect(trueZero(planVs(rule, { kind: "mirror" }, BURST_DECK))).toEqual([])
  })

  it("⑩ anyOf 组内的真 0 腿：措辞降级为「该析取项永假」，不宣称整条规则死", () => {
    const p = planVs([{
      priority: 38,
      when: [
        { field: "opp.threat.lethal", op: "==", value: false },
        { anyOf: [
          { field: `opp.estimate.holdP.${BOOSTER_IN_SHUZAO}`, op: ">=", value: 0.2 },
          { field: "opp.estimate.response.burst", op: ">=", value: 0.3 },
        ] },
      ],
      then: { action_case: "switchActive", target: 1404 },
      reason: "offensive rotation",
    }], { kind: "known_deck", deckCode: SHUIZAO })
    const f = trueZero(p)
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0].when[1].anyOf[1]")
    expect(f[0].message).toContain("disjunct")
    expect(f[0].message).not.toContain("top-level conjunct")
  })

  it("⑪ 门控：opts.estimateLegTrueZero=false ⇒ 单独静默本类（其余类逐条不变）", () => {
    const p = planVs([defensiveRule([{ field: "opp.estimate.response.burst", op: ">=", value: 0.3 }])], { kind: "known_deck", deckCode: SHUIZAO })
    const on = lintPlan(p, {})
    const off = lintPlan(p, {}, { estimateLegTrueZero: false })
    expect(on.filter((f) => f.kind === "estimate-leg-true-zero")).toHaveLength(1)
    expect(off.filter((f) => f.kind === "estimate-leg-true-zero")).toEqual([])
    expect(off).toEqual(on.filter((f) => f.kind !== "estimate-leg-true-zero"))
  })
})

// ── 第 ⑭ 类：打出时机（play-timing，2026-10-20）────────────────────────────
//
// 判据三条腿 = playCard + 引擎类型 eventCard + when 里无时机感知原子。本组钉五件事：
// ① 正例命中（文案锚点）；② 持续物（support/equipment）**一律不报**——提案 §1 的合法反例列；
// ③ 词表的边界（`plan.flag.*` 对局 latch / `hand.hasCard.*` 持有事实不算时机闸）；
// ④ anyOf 组的析取语义（全时机成员 = 闸；混入非时机成员 = 不算闸）；
// ⑤ 降级态与门控（无 cardKindOf / 空表 ⇒ 静默；opts.playTiming=false 只静默本类）。
describe("lintPlan 第 14 类：打出时机（play-timing）", () => {
  /** 事件牌（引擎类型 eventCard；stub 表里的卡面 `kind` 恒 "card"，见 ctx.cardKindOf 的注释） */
  const EVENT_CARD = 333003
  /** 持续物：支援 */
  const SUPPORT_CARD = 321011
  /** 持续物：装备 */
  const EQUIP_CARD = 311303
  /** 事件牌 B（用于同一条链上的两条规则） */
  const EVENT_CARD_B = 332004

  const PLAY_TIMING_DEFS: CardFaceDef[] = [
    stubDef({ defId: EVENT_CARD, kind: "card" }),
    stubDef({ defId: EVENT_CARD_B, kind: "card" }),
    stubDef({ defId: SUPPORT_CARD, kind: "card", creates: ["support"] }),
    stubDef({ defId: EQUIP_CARD, kind: "card", creates: ["attachment"] }),
  ]
  const PLAY_TIMING_TABLE = stubTable(PLAY_TIMING_DEFS)
  const ENGINE_KINDS: Record<number, string> = {
    [EVENT_CARD]: "eventCard",
    [EVENT_CARD_B]: "eventCard",
    [SUPPORT_CARD]: "support",
    [EQUIP_CARD]: "equipment",
  }
  const timingCtx = (): PlanLintContext => ({ cardFace: PLAY_TIMING_TABLE, cardKindOf: (id) => ENGINE_KINDS[id] ?? null })
  const timing = (p: GamePlanV1, c: PlanLintContext = timingCtx(), opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, c, opts).filter((f) => f.kind === "play-timing")

  const playRule = (defId: number, when: WhenConditionV1[] = [], priority = 10): DecisionRuleV1 => ({
    priority,
    when,
    then: { action_case: "playCard", card_def_id: defId },
    reason: "play the card",
  })

  it("① 正例：事件牌规则、when 无任何时机感知原子 ⇒ 报一条（文案锚点 + 一句正例）", () => {
    const f = timing(plan([playRule(EVENT_CARD, [{ field: "self.active.defId", op: "==", value: 1407 }])]))
    expect(f).toHaveLength(1)
    expect(f[0].path).toBe("rules[0]")
    expect(f[0].message).toContain("event card rule without timing gate")
    // 一句正例（措辞锚点：可照抄的时机闸形态 + 持续物豁免的口径）
    expect(f[0].message).toContain('"field": "opponent.declaredEnd"')
    expect(f[0].message).toContain("persistent card")
    // advisory 纪律：不进 hard issue
    expect(f[0].message).toContain("never blocks the plan")
  })

  it("② 反例（持续物豁免）：support / equipment 规则同形 ⇒ 一律不报", () => {
    const p = plan([
      playRule(SUPPORT_CARD, [{ field: "self.active.defId", op: "==", value: 1407 }], 10),
      playRule(EQUIP_CARD, [], 11),
    ])
    expect(timing(p)).toEqual([])
  })

  it("③ 反例（时机闸各原子逐一成立）：declaredEnd / dice.* / hand.count* / turnFlag / 动作史 / round", () => {
    const gates: WhenConditionV1[][] = [
      [{ field: "opponent.declaredEnd", op: "==", value: true }],
      [{ field: "self.declaredEnd", op: "==", value: false }],
      [{ field: "dice.pyro+omni", op: ">=", value: 3 }],
      [{ field: "dice.total", op: ">=", value: 4 }],
      [{ field: "hand.count", op: ">=", value: 2 }],
      [{ field: "hand.countWithTag.food", op: ">=", value: 1 }],
      [{ field: "plan.turnFlag.spent", op: "==", value: true }],
      [{ field: "self.lastActionCase", op: "==", value: "switchActive" }],
      [{ field: `self.cardPlayedThisTurn.${EVENT_CARD_B}`, op: "==", value: true }],
      [{ field: "self.diceSpentThisTurn", op: ">=", value: 3 }],
      [{ field: "round", op: ">=", value: 3 }],
    ]
    for (const when of gates) {
      expect(timing(plan([playRule(EVENT_CARD, when)]))).toEqual([])
    }
  })

  it("③b 词表边界：`plan.flag.*`（对局 latch）与 `hand.hasCard.*`（持有事实）**不算**时机闸", () => {
    const latch = plan([playRule(EVENT_CARD, [{ field: "plan.flag.once", op: "==", value: true }])])
    expect(timing(latch)).toHaveLength(1)
    const holding = plan([playRule(EVENT_CARD, [{ field: `hand.hasCard.${EVENT_CARD}`, op: "==", value: true }])])
    expect(timing(holding)).toHaveLength(1)
    // 与词表常量同源（单点判定，避免测试与实现各写一套）
    expect(isTimingAwareField("plan.flag.once")).toBe(false)
    expect(isTimingAwareField("plan.turnFlag.once")).toBe(true)
    expect(isTimingAwareField("hand.hasCard.333003")).toBe(false)
    expect(isTimingAwareField("hand.count")).toBe(true)
    expect(isTimingAwareField("round")).toBe(true)
    expect(isTimingAwareField("opponent.dice.total")).toBe(true)
  })

  it("④ anyOf：全部成员时机感知 ⇒ 算闸（不报）；混入非时机成员 ⇒ 不算闸（报）", () => {
    const allTiming = plan([playRule(EVENT_CARD, [{
      anyOf: [
        { field: "opponent.declaredEnd", op: "==", value: true },
        { field: "dice.pyro+omni", op: ">=", value: 3 },
      ],
    }])])
    expect(timing(allTiming)).toEqual([])
    const mixed = plan([playRule(EVENT_CARD, [{
      anyOf: [
        { field: "opponent.declaredEnd", op: "==", value: true },
        { field: "self.supports.count", op: ">=", value: 2 },
      ],
    }])])
    expect(timing(mixed)).toHaveLength(1)
    // 组内全非时机 ⇒ 同样不算闸
    const none = plan([playRule(EVENT_CARD, [{
      anyOf: [
        { field: "self.active.hp", op: "<=", value: 3 },
        { field: "self.supports.count", op: ">=", value: 2 },
      ],
    }])])
    expect(timing(none)).toHaveLength(1)
  })

  it("⑤ 降级态：未注入 cardKindOf / 空卡面表 ⇒ 整类静默（宁漏不误判）", () => {
    const p = plan([playRule(EVENT_CARD, [{ field: "self.active.defId", op: "==", value: 1407 }])])
    expect(timing(p, { cardFace: PLAY_TIMING_TABLE })).toEqual([])
    const empty: PlanLintContext = { cardFace: stubTable([]), cardKindOf: () => "eventCard" }
    expect(timing(p, empty)).toEqual([])
    // 引擎查不到该 defId（未定义牌）⇒ 不判
    expect(timing(p, { cardFace: PLAY_TIMING_TABLE, cardKindOf: () => null })).toEqual([])
  })

  it("⑤b 非 playCard / 无 card_def_id ⇒ 不报", () => {
    const useSkill = plan([{ priority: 10, when: [], then: { action_case: "useSkill", skill_def_id: 14073 }, reason: "r" } as DecisionRuleV1])
    expect(timing(useSkill)).toEqual([])
    const noDefId = plan([{ priority: 10, when: [], then: { action_case: "playCard" }, reason: "r" } as DecisionRuleV1])
    expect(timing(noDefId)).toEqual([])
  })

  it("⑥ 门控：opts.playTiming=false ⇒ 单独静默本类（其余类逐条不变）", () => {
    const p = plan([playRule(EVENT_CARD, [{ field: "self.active.defId", op: "==", value: 1407 }])])
    const on = lintPlan(p, timingCtx())
    const off = lintPlan(p, timingCtx(), { playTiming: false })
    expect(on.filter((f) => f.kind === "play-timing")).toHaveLength(1)
    expect(off.filter((f) => f.kind === "play-timing")).toEqual([])
    expect(off).toEqual(on.filter((f) => f.kind !== "play-timing"))
  })

  it("⑦ 绝不阻断：命中本类的树在 validateGamePlan 下仍 ok", () => {
    const p = plan([playRule(EVENT_CARD, [{ field: "self.active.defId", op: "==", value: 1407 }])])
    expect(timing(p)).toHaveLength(1)
    const v = validateGamePlan(p, { deck: { characters: [1407], cards: [EVENT_CARD] } })
    expect(v.ok).toBe(true)
    expect(v.issues).toEqual([])
  })

  it("⑧ 真实数据：引擎类型判据在 @gi-tcg/data 上成立（eventCard 报 / support 不报）", () => {
    // 真值来自 `getData(CURRENT_VERSION).entities.get(defId).type`——与 author/reflect
    // 装配点注入的 `cardKindOf` 同一来源（本组不复刻数据表，只复用同一函数）。
    const data = getData()
    const realCtx: PlanLintContext = {
      cardFace: buildCardFaceTable({}),
      cardKindOf: (id) => data.entities.get(id)?.type ?? null,
      deck: { characters: [] },
    }
    const real = (defId: number) => lintPlan(plan([playRule(defId, [{ field: "self.active.defId", op: "==", value: 1407 }])]), realCtx)
      .filter((f) => f.kind === "play-timing")
    // 333003 莲花酥 = 事件牌（料理）；321011 桓那兰那 = 支援（持续物）
    expect(data.entities.get(333003)?.type).toBe("eventCard")
    expect(data.entities.get(321011)?.type).toBe("support")
    expect(real(333003)).toHaveLength(1)
    expect(real(321011)).toEqual([])
  })
})

// ── ⑮ 能量可行性（energy-feasibility，2026-11-03 P0-3）──────────────────

describe("lintPlan 第 ⑮ 类：energy-feasibility（技能侧能量上限 + 前置攒能时序）", () => {
  // 合成角色：单技能 6 骰费 ⇒ 每回合 floor(8/6) = 1 次，2 回合技能侧上限 = 2 能
  const ENERGY_CHAR = 1510
  const ENERGY_SKILL = 15101
  const ENERGY_DEFS: CardFaceDef[] = [
    stubDef({ defId: ENERGY_CHAR, kind: "character", health: 10, energy: 3, skillIds: [ENERGY_SKILL] }),
    stubDef({
      defId: ENERGY_SKILL,
      kind: "skill",
      skillType: "elemental",
      costs: [{ element: "pyro", count: 6 }],
      damage: [{ type: "Pyro", value: 2 }],
    }),
  ]
  const energyCtx: PlanLintContext = { cardFace: stubTable(ENERGY_DEFS) }

  const energyRule = (value: number | string): DecisionRuleV1 => ({
    priority: 1,
    when: [
      { field: "round", op: "<=", value: 2 },
      { field: "self.active.defId", op: "==", value: ENERGY_CHAR },
      { field: "self.active.energy", op: ">=", value },
    ],
    then: { action_case: "useSkill", skill_def_id: ENERGY_SKILL },
    reason: "synthetic energy rule",
  })
  const energyFindings = (p: GamePlanV1, opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, energyCtx, opts).filter((f) => f.kind === "energy-feasibility")

  it("正例：round<=2 要求 3 能而上限只有 2 ⇒ warning，文案含算式与 ruleRef", () => {
    const found = energyFindings(plan([energyRule(3)]))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("rules[0]")
    expect(found[0]!.message).toContain("2 round(s) × 1 skill use(s)/round × 1 energy/use = 2")
    expect(found[0]!.message).toContain("static arithmetic, not a feasibility proof")
  })

  it("反例：要求 2 能而技能侧上限 = 2 ⇒ 不产出（上界够不误报）", () => {
    expect(energyFindings(plan([energyRule(2)]))).toEqual([])
  })

  it("动态能量阈值 $self.active.maxEnergy 按角色 maxEnergy 解析（同一算式）", () => {
    const found = energyFindings(plan([energyRule("$self.active.maxEnergy")]))
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toContain("< the 3 this rule requires")
  })

  it("降级：无 ctx.cardFace ⇒ 整类静默；显式 energyFeasibility:false 同样静默", () => {
    expect(lintPlan(plan([energyRule(3)])).filter((f) => f.kind === "energy-feasibility")).toEqual([])
    expect(energyFindings(plan([energyRule(3)]), { energyFeasibility: false })).toEqual([])
  })

  // 爆发时序腿：爆发角色 1520 / 攒能技能 15201 / 爆发技能 15203
  const BURST_CHAR = 1520
  const CHARGE_SKILL = 15201
  const BURST_SKILL = 15203
  const BURST_DEFS: CardFaceDef[] = [
    stubDef({ defId: BURST_CHAR, kind: "character", health: 10, energy: 3, skillIds: [CHARGE_SKILL, BURST_SKILL] }),
    stubDef({ defId: CHARGE_SKILL, kind: "skill", skillType: "normal", costs: [{ element: "pyro", count: 3 }] }),
    stubDef({ defId: BURST_SKILL, kind: "skill", skillType: "burst", costs: [{ element: "pyro", count: 3 }, { element: "energy", count: 3 }] }),
  ]
  const burstCtx: PlanLintContext = { cardFace: stubTable(BURST_DEFS) }
  const burstFindings = (p: GamePlanV1) => lintPlan(p, burstCtx).filter((f) => f.kind === "energy-feasibility")

  const burstRule = (): DecisionRuleV1 => ({
    priority: 1,
    when: [
      { field: "round", op: "<=", value: 2 },
      { field: "self.active.defId", op: "==", value: BURST_CHAR },
    ],
    then: { action_case: "useSkill", skill_type: "burst", skill_def_id: BURST_SKILL },
    reason: "synthetic burst at R2",
  })
  const chargeRule = (rounds: number): DecisionRuleV1 => ({
    priority: 0,
    when: [
      { field: "round", op: "<=", value: rounds },
      { field: "self.active.defId", op: "==", value: BURST_CHAR },
    ],
    then: { action_case: "useSkill", skill_def_id: CHARGE_SKILL },
    reason: "synthetic charge",
  })

  it("正例：第 R 回合开爆发但没有任何 round 有界的前置攒能动作 ⇒ warning", () => {
    const found = burstFindings(plan([burstRule()]))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("rules[0]")
    expect(found[0]!.message).toContain("burst-timing")
    expect(found[0]!.message).toContain("no other rule declares a round-bounded charging action")
  })

  it("反例：声明 round<=1 的前置攒能技能 ⇒ 不产出", () => {
    expect(burstFindings(plan([chargeRule(1), burstRule()]))).toEqual([])
  })

  it("无 round 上界的 useSkill（如 round>=1）不算前置时机声明 ⇒ 仍 warning", () => {
    const unbounded: DecisionRuleV1 = {
      priority: 0,
      when: [{ field: "round", op: ">=", value: 1 }],
      then: { action_case: "useSkill", skill_def_id: CHARGE_SKILL },
      reason: "synthetic unbounded charge",
    }
    const found = burstFindings(plan([unbounded, burstRule()]))
    // 爆发规则本身命中；另一条无 round 上界，不构成"在哪个回合攒能"
    expect(found.some((f) => f.message.includes("burst-timing"))).toBe(true)
  })
})

describe("lintPlan 第 ⑮ 类：energy-feasibility 的保守降级", () => {
  const CHAR = 1530
  const SKILL = 15301
  const DEFS: CardFaceDef[] = [
    stubDef({ defId: CHAR, kind: "character", health: 10, energy: 3, skillIds: [SKILL] }),
    stubDef({ defId: SKILL, kind: "skill", skillType: "elemental", costs: [{ element: "pyro", count: 6 }] }),
  ]
  const ctx: PlanLintContext = { cardFace: stubTable(DEFS) }
  const ruleAtRound = (op: "<=" | "==" | "<", value: number): DecisionRuleV1 => ({
    priority: 1,
    when: [
      { field: "round", op, value },
      { field: "self.active.defId", op: "==", value: CHAR },
      { field: "self.active.energy", op: ">=", value: 3 },
    ],
    then: { action_case: "useSkill", skill_def_id: SKILL },
    reason: "synthetic",
  })

  it("round<=1 不核算（单回合调和/多次出招使基础骰不构成上界）", () => {
    const found = lintPlan(plan([ruleAtRound("<=" , 1)]), ctx).filter((f) => f.kind === "energy-feasibility")
    expect(found).toEqual([])
  })

  it("round<=2 核算（上限 2 < 3 ⇒ warning）；round<3 等价于 <=2 同样核算", () => {
    const two = lintPlan(plan([ruleAtRound("<=" , 2)]), ctx).filter((f) => f.kind === "energy-feasibility")
    expect(two).toHaveLength(1)
    const lt3 = lintPlan(plan([ruleAtRound("<", 3)]), ctx).filter((f) => f.kind === "energy-feasibility")
    expect(lt3).toHaveLength(1)
    expect(lt3[0]!.message).toContain("2 round(s)")
  })

  it("round==2 只在上界 2 上核算；round==3 上界 3 × 1 use = 3 ≥ 3 ⇒ 不产出", () => {
    const eq2 = lintPlan(plan([ruleAtRound("==", 2)]), ctx).filter((f) => f.kind === "energy-feasibility")
    expect(eq2).toHaveLength(1)
    const eq3 = lintPlan(plan([ruleAtRound("==", 3)]), ctx).filter((f) => f.kind === "energy-feasibility")
    expect(eq3).toEqual([])
  })
})

// ── ⑯ 角色职责（roles，2026-11-03 P1-4）────────────────────────────────

describe("lintPlan 第 ⑯ 类：roles（opening 归属 / 装备目标 / 技能链 P0-3 / 反旁路）", () => {
  const EQUIP_CARD = 311303
  const CARRY_CHAR = 1507
  const OTHER_CHAR = 1104
  const ROLE_DEFS: CardFaceDef[] = [
    stubDef({ defId: EQUIP_CARD, kind: "card", tags: ["weapon"] }),
    stubDef({ defId: CARRY_CHAR, kind: "character", health: 10 }),
    stubDef({ defId: OTHER_CHAR, kind: "character", health: 10 }),
  ]
  const roleCtx: PlanLintContext = {
    cardFace: stubTable(ROLE_DEFS),
    cardKindOf: (id) => (id === EQUIP_CARD ? "equipment" : null),
  }
  const equipmentRule: DecisionRuleV1 = {
    priority: 1,
    when: [],
    then: { action_case: "playCard", card_def_id: EQUIP_CARD, target: CARRY_CHAR },
    reason: "equip the declared carry",
  }
  const withRoles = (roles: unknown, rules: DecisionRuleV1[] = [equipmentRule]): GamePlanV1 => {
    const p = plan(rules)
    ;(p as unknown as Record<string, unknown>).roles = roles
    return p
  }
  const roleFindings = (p: GamePlanV1, ctx: PlanLintContext | undefined = roleCtx, opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, ctx, opts).filter((f) => f.kind === "roles")

  it("装备目标正例：target 在 roles.carry 内 ⇒ 不产出", () => {
    expect(roleFindings(withRoles({ carry: [CARRY_CHAR, OTHER_CHAR] }))).toEqual([])
  })

  it("装备目标反例：装备规则的数字 target 不在 carry 内 ⇒ 指出目标未声明（带规则 path）", () => {
    const found = roleFindings(withRoles({ carry: [OTHER_CHAR] }))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("rules[0].then.target")
    expect(found[0]!.message).toContain("not a declared carry")
  })

  it("装备目标：cardKindOf 缺省时回退卡面 tags（weapon / artifact / talent），不误判非装备牌", () => {
    const noKind: PlanLintContext = { cardFace: stubTable(ROLE_DEFS) }
    expect(roleFindings(withRoles({ carry: [OTHER_CHAR] }), noKind)).toHaveLength(1)
    const nonEquipment = plan([{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 333003, target: OTHER_CHAR }, reason: "food" }])
    ;(nonEquipment as unknown as Record<string, unknown>).roles = { carry: [CARRY_CHAR] }
    expect(roleFindings(nonEquipment, noKind)).toEqual([])
  })

  it("装备目标：roles.equipment 声明没有对应 playCard 规则 ⇒ 旁路描述 finding", () => {
    const found = roleFindings(withRoles({ carry: [CARRY_CHAR], equipment: [{ cardDefId: EQUIP_CARD, target: CARRY_CHAR }] }, []))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("roles.equipment[0]")
    expect(found[0]!.message).toContain("no playCard rule")
  })

  it("装备目标：roles.equipment 声明存在且规则兑现 ⇒ 不产出", () => {
    expect(roleFindings(withRoles({ carry: [CARRY_CHAR], equipment: [{ cardDefId: EQUIP_CARD, target: CARRY_CHAR }] }))).toEqual([])
  })

  it("声明可由意图局部规则兑现（rules / phases / intents 同一扫描面）", () => {
    const p = plan([])
    ;(p as unknown as Record<string, unknown>).intents = [{ id: "equip_intent", entry_priority: 1, rules: [equipmentRule] }]
    ;(p as unknown as Record<string, unknown>).roles = { carry: [OTHER_CHAR] }
    const found = roleFindings(p, roleCtx, { mesh: false, sequence: false, repetition: false, script: false })
    expect(found.map((f) => f.path)).toContain("intents[0].rules[0].then.target")
  })

  const openingPlan = (chooseActive: Array<{ characterDefId: number; reason: string }>, roles: unknown): GamePlanV1 => {
    const p = plan([])
    p.opening.chooseActive = chooseActive
    ;(p as unknown as Record<string, unknown>).roles = roles
    return p
  }

  it("opening 归属正例：全部 chooseActive 条目都指向 roles.opening ⇒ 不产出", () => {
    expect(roleFindings(openingPlan([{ characterDefId: CARRY_CHAR, reason: "a" }], { opening: CARRY_CHAR }))).toEqual([])
  })

  it("opening 归属反例：后续条件条目换掉首发 ⇒ 指出未落在声明 opening 位", () => {
    const found = roleFindings(openingPlan([
      { characterDefId: CARRY_CHAR, reason: "a" },
      { characterDefId: OTHER_CHAR, reason: "b" },
    ], { opening: CARRY_CHAR }))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("opening.chooseActive[1].characterDefId")
    expect(found[0]!.message).toContain("first active must land on the declared opening slot")
  })

  it("opening 归属：声明了 opening 位但没有任何 chooseActive 规则 ⇒ 指出声明未兑现", () => {
    const found = roleFindings(openingPlan([], { opening: CARRY_CHAR }))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("roles.opening")
    expect(found[0]!.message).toContain("not realised")
  })

  // 技能链：单技能 6 骰费 ⇒ 每回合 floor(8/6) = 1 次，R2 技能侧上限 = 2 能；R4 封顶 maxEnergy 3
  const SKILL_CHAR = 1540
  const BURST_SKILL = 15401
  const CHARGE_SKILL = 15402
  const OTHER_SKILL_CHAR = 1541
  const OTHER_BURST_SKILL = 15411
  const SKILL_DEFS: CardFaceDef[] = [
    stubDef({ defId: SKILL_CHAR, kind: "character", health: 10, energy: 3, skillIds: [BURST_SKILL, CHARGE_SKILL] }),
    stubDef({ defId: BURST_SKILL, kind: "skill", skillType: "burst", costs: [{ element: "pyro", count: 6 }, { element: "energy", count: 3 }] }),
    stubDef({ defId: CHARGE_SKILL, kind: "skill", skillType: "normal", costs: [{ element: "pyro", count: 6 }] }),
    stubDef({ defId: OTHER_SKILL_CHAR, kind: "character", health: 10, energy: 3, skillIds: [OTHER_BURST_SKILL] }),
    stubDef({ defId: OTHER_BURST_SKILL, kind: "skill", skillType: "burst", costs: [{ element: "pyro", count: 6 }, { element: "energy", count: 3 }] }),
  ]
  const skillCtx: PlanLintContext = {
    cardFace: stubTable(SKILL_DEFS),
    deck: { characters: [SKILL_CHAR, OTHER_SKILL_CHAR] },
  }
  const burstRule: DecisionRuleV1 = {
    priority: 1,
    when: [{ field: "round", op: "<=", value: 4 }],
    then: { action_case: "useSkill", skill_def_id: BURST_SKILL },
    reason: "synthetic burst",
  }
  const chargeRule: DecisionRuleV1 = {
    priority: 2,
    when: [{ field: "round", op: "<=", value: 1 }],
    then: { action_case: "useSkill", skill_def_id: CHARGE_SKILL },
    reason: "synthetic charge",
  }
  const otherBurstRule: DecisionRuleV1 = {
    priority: 3,
    when: [{ field: "self.active.defId", op: "==", value: OTHER_SKILL_CHAR }],
    then: { action_case: "useSkill", skill_def_id: OTHER_BURST_SKILL },
    reason: "other character's burst",
  }
  const chainPlan = (skillChain: unknown[], rules: DecisionRuleV1[] = [burstRule, chargeRule]): GamePlanV1 => {
    const p = plan(rules)
    ;(p as unknown as Record<string, unknown>).roles = { skillChain }
    return p
  }
  const chainFindings = (p: GamePlanV1, ctx: PlanLintContext | undefined = skillCtx, opts?: Parameters<typeof lintPlan>[2]) =>
    lintPlan(p, ctx, opts).filter((f) => f.kind === "roles")

  it("技能链反例：R2 爆发 + 无前置攒能 ⇒ 同时报 P0-3 能量与时序两条", () => {
    const found = chainFindings(chainPlan([{ round: 2, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R2" }], [burstRule]))
    expect(found.some((f) => f.message.includes("P0-3 energy check"))).toBe(true)
    expect(found.some((f) => f.message.includes("P0-3 timing check"))).toBe(true)
    expect(found.every((f) => f.path === "roles.skillChain[0]")).toBe(true)
  })

  it("技能链：链内声明 R1 攒能步后时序腿通过，但 R2 能量上界仍不足 ⇒ 只剩能量 finding", () => {
    const found = chainFindings(chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillDefId: CHARGE_SKILL, reason: "charge R1" },
      { round: 2, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R2" },
    ]))
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toContain("P0-3 energy check")
    expect(found[0]!.message).not.toContain("P0-3 timing check")
  })

  it("技能链正例：R4 爆发 + R1 攒能 ⇒ 能量上限封顶 3 ≥ 3、时序有前置 ⇒ 不产出", () => {
    expect(chainFindings(chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillDefId: CHARGE_SKILL, reason: "charge R1" },
      { round: 4, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R4" },
    ]))).toEqual([])
  })

  it("技能链：没有 useSkill 规则兑现 ⇒ 反旁路 finding", () => {
    const found = chainFindings(chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillDefId: CHARGE_SKILL, reason: "charge R1" },
      { round: 4, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R4" },
    ], [chargeRule]))
    expect(found).toHaveLength(1)
    expect(found[0]!.message).toContain("no useSkill rule")
  })

  it("技能链：A 声明 burst，只有 B 的 burst 规则兑现 ⇒ 不得跨角色兑现（所有者必须 == 声明角色）", () => {
    const found = chainFindings(chainPlan([
      { round: 4, characterDefId: SKILL_CHAR, skillType: "burst", reason: "A burst" },
    ], [otherBurstRule]))
    expect(found.some((f) => f.message.includes("no useSkill rule"))).toBe(true)
  })

  it("时序腿：R1 burst + R2 burst ⇒ R1 不是攒能动作，必须报 timing", () => {
    const found = chainFindings(chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R1" },
      { round: 2, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R2" },
    ], [burstRule]))
    expect(found.some((f) => f.message.includes("P0-3 timing check"))).toBe(true)
    expect(found.some((f) => f.message.includes("P0-3 energy check"))).toBe(true)
  })

  it("时序腿：R1 的同 burst 规则不能救 R2（规则腿也排除 burst / 耗能实现）", () => {
    const r1BurstRule: DecisionRuleV1 = {
      priority: 9,
      when: [{ field: "round", op: "<=", value: 1 }],
      then: { action_case: "useSkill", skill_def_id: BURST_SKILL },
      reason: "burst R1 only",
    }
    const found = chainFindings(chainPlan([
      { round: 2, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R2" },
    ], [burstRule, r1BurstRule]))
    expect(found.some((f) => f.message.includes("P0-3 timing check"))).toBe(true)
  })

  it("技能链：skillType 用计划词表（normal_attack / elemental_skill）匹配卡面源码短名（normal / elemental）", () => {
    expect(chainFindings(chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillType: "normal_attack", reason: "charge R1" },
    ], [chargeRule]))).toEqual([])
  })

  it("换人触发：没有 switchActive 规则兑现 ⇒ 反旁路 finding", () => {
    const found = roleFindings(withRoles({ switchTriggers: [{ to: CARRY_CHAR, reason: "rotate" }] }))
    expect(found).toHaveLength(1)
    expect(found[0]!.path).toBe("roles.switchTriggers[0]")
    expect(found[0]!.message).toContain("no switchActive rule")
  })

  it("降级：无 roles 键 / roles:false 静默；缺卡面时技能所有者不可解析 ⇒ 按不匹配给 warning", () => {
    expect(lintPlan(plan([equipmentRule]), roleCtx).filter((f) => f.kind === "roles")).toEqual([])
    const noFace = chainPlan([
      { round: 1, characterDefId: SKILL_CHAR, skillDefId: CHARGE_SKILL, reason: "charge R1" },
      { round: 4, characterDefId: SKILL_CHAR, skillDefId: BURST_SKILL, reason: "burst R4" },
    ])
    const missing = chainFindings(noFace, {})
    expect(missing.some((f) => f.message.includes("no useSkill rule"))).toBe(true)
    expect(roleFindings(withRoles({ carry: [OTHER_CHAR] }), roleCtx, { roles: false })).toEqual([])
  })
})

describe("lintPlan ③b：self.canActAgainThisTurn 的跨字段矛盾（D1）", () => {
  const CAN_ACT = { field: "self.canActAgainThisTurn", op: "==", value: true } as const
  function contradictions(p: GamePlanV1) {
    return lintPlan(p).filter((f) => f.kind === "contradiction" && f.message.includes("canActAgainThisTurn"))
  }

  it("canActAgainThisTurn == true ∧ opponent.declaredEnd == true ⇒ contradiction", () => {
    const p = plan([
      {
        priority: 1,
        when: [CAN_ACT, { field: "opponent.declaredEnd", op: "==", value: true }],
        then: { action_case: "declareEnd" },
        reason: "canAct ∧ opp ended",
      },
    ])
    const findings = contradictions(p)
    expect(findings).toHaveLength(1)
    expect(findings[0]!.message).toContain("opponent.declaredEnd")
  })

  it("canActAgainThisTurn == true ∧ dice.total == 0 ⇒ contradiction（余骰腿）", () => {
    const p = plan([
      {
        priority: 1,
        when: [CAN_ACT, { field: "dice.total", op: "==", value: 0 }],
        then: { action_case: "declareEnd" },
        reason: "canAct ∧ no dice",
      },
    ])
    expect(contradictions(p)).toHaveLength(1)
  })

  it("只要求 canActAgainThisTurn（无冲突项）⇒ 不报", () => {
    const p = plan([
      { priority: 1, when: [CAN_ACT], then: { action_case: "declareEnd" }, reason: "canAct only" },
    ])
    expect(contradictions(p)).toHaveLength(0)
  })

  it("要求它为假（== false）时不做推断 ⇒ 不报", () => {
    const p = plan([
      {
        priority: 1,
        when: [{ field: "self.canActAgainThisTurn", op: "==", value: false }, { field: "self.declaredEnd", op: "==", value: true }],
        then: { action_case: "declareEnd" },
        reason: "negated canAct",
      },
    ])
    expect(contradictions(p)).toHaveLength(0)
  })
})

describe("reachability 静态护栏（>=7 合取 / 点等值 HP 闸）", () => {
  it("检测 >=7 个合取项与 1<HP<10 的点等值闸，且支持 opts.reachability=false 关闭", () => {
    const conds = Array.from({ length: 7 }, (_, i) => ({
      field: i === 0 ? "self.active.hp" : "dice.total",
      op: (i === 0 ? "==" : ">=") as "==" | ">=",
      value: i === 0 ? 6 : i,
    }))
    const p = {
      ...plan([
        { priority: 1, when: conds, then: { action_case: "declareEnd" }, reason: "too narrow" },
        {
          priority: 2,
          when: [
            { field: "self.active.hp", op: "<=", value: 6 },
            { field: "opponent.active.hp", op: "==", value: 10 },
          ],
          then: { action_case: "declareEnd" },
          reason: "ok range and full hp",
        },
      ]),
      context: { deckCode: "D", opponent: { kind: "known_deck" as const, deckCode: "O" } },
    }
    const findings = lintPlan(p).filter((f) => f.kind === "reachability")
    expect(findings).toHaveLength(2)
    expect(findings.some((f) => f.message.includes("7 conjuncts >= 7") && f.message.includes("insertBefore"))).toBe(true)
    expect(findings.some((f) => f.message.includes("self.active.hp == 6"))).toBe(true)
    expect(lintPlan(p, undefined, { reachability: false }).filter((f) => f.kind === "reachability")).toHaveLength(0)
  })

  it("检测未查敌方可执行威胁的 opponent.active.energy 防守门控与缺血量下限的 switchActive", () => {
    const face = stubTable([
      stubDef({ defId: 333003, kind: "card", tags: ["food", "barrier"] }),
    ])
    const pBad = plan([
      {
        priority: 1,
        when: [
          { field: "opponent.active.energy", op: ">=", value: "$opponent.active.maxEnergy" },
          { field: "opponent.dice.total", op: ">=", value: 3 },
        ],
        then: { action_case: "playCard", card_def_id: 333003, target: 2201 },
        reason: "unchecked enemy energy only",
      },
      {
        priority: 2,
        when: [
          { field: "self.characters.2201.alive", op: "==", value: true },
        ],
        then: { action_case: "switchActive", target: 2201 },
        reason: "proactive swap without hp floor",
      },
    ])
    const badFindings = lintPlan(pBad, { cardFace: face }).filter((f) => f.kind === "reachability")
    expect(badFindings).toHaveLength(2)
    expect(badFindings.some((f) => f.message.includes("unchecked enemy-burst defensive gate"))).toBe(true)
    expect(badFindings.some((f) => f.message.includes("proactive switchActive to 2201"))).toBe(true)

    const pGood = plan([
      {
        priority: 1,
        when: [
          { field: "opponent.active.defId", op: "==", value: 1104 },
          { field: "opponent.active.energy", op: ">=", value: "$opponent.active.maxEnergy" },
          { field: "opp.threat.burstReady", op: "==", value: true },
        ],
        then: { action_case: "playCard", card_def_id: 333003, target: 2201 },
        reason: "checked burstReady",
      },
      {
        priority: 2,
        when: [
          { field: "self.characters.2201.hp", op: ">=", value: 5 },
        ],
        then: { action_case: "switchActive", target: 2201 },
        reason: "proactive swap with hp floor",
      },
      {
        priority: 3,
        when: [
          { field: "self.characters.2201.alive", op: "==", value: true },
          { field: "opp.threat.lethal", op: "==", value: true },
        ],
        then: { action_case: "switchActive", target: 2201 },
        reason: "lethal sac swap exempt",
      },
    ])
    expect(lintPlan(pGood, { cardFace: face }).filter((f) => f.kind === "reachability")).toHaveLength(0)
  })

  it("V2：检测 intents[].rules[] 与 intents[].entry_when 中的 reachability 护栏（且不误提示 insertBefore）", () => {
    const face = stubTable([
      stubDef({ defId: 333003, kind: "card", tags: ["food", "barrier"] }),
    ])
    const manyConjuncts = Array.from({ length: 7 }, (_, i) => ({
      field: i === 0 ? "self.active.hp" : "dice.total",
      op: (i === 0 ? "==" : ">=") as "==" | ">=",
      value: i === 0 ? 6 : i,
    }))
    const pV2 = {
      ...plan([]),
      version: "GamePlanV2" as const,
      context: { deckCode: "D", opponent: { kind: "known_deck" as const, deckCode: "O" } },
      intents: [
        {
          id: "setup_oz",
          priority: 1,
          entry_when: manyConjuncts,
          rules: [
            {
              priority: 1,
              when: [
                { field: "opponent.active.energy", op: ">=", value: "$opponent.active.maxEnergy" },
              ],
              then: { action_case: "playCard" as const, card_def_id: 333003, target: 2201 },
              reason: "v2 intent food",
            },
            {
              priority: 2,
              when: manyConjuncts,
              then: { action_case: "switchActive" as const, target: 2201 },
              reason: "v2 intent over-constrained",
            },
          ],
          edges: [],
        },
      ],
    } as unknown as GamePlanV1
    const findings = lintPlan(pV2, { cardFace: face }).filter((f) => f.kind === "reachability")
    expect(findings.some((f) => f.path === "intents[0].entry_when" && f.message.includes("7 conjuncts >= 7"))).toBe(true)
    expect(findings.some((f) => f.path === "intents[0].entry_when" && f.message.includes("self.active.hp == 6"))).toBe(true)
    expect(findings.some((f) => f.path === "intents[0].rules[0].when" && f.message.includes("unchecked enemy-burst defensive gate"))).toBe(true)
    expect(findings.some((f) => f.path === "intents[0].rules[1]" && !f.message.includes("insertBefore"))).toBe(true)
  })
})

// ── 方向五：cand.exists.* 不误报（lint 识别为合法时机字段、不产死规则/未知字段）──
describe("cand.exists.* 在 fields-lint 中的识别", () => {
  it("isTimingAwareField 识别只读候选谓词", () => {
    for (const field of [
      "cand.exists.skill.11031", "cand.exists.skill.11031.kills", "cand.exists.skill.11031.killsActive",
      "cand.exists.card.332004", "cand.exists.switch.1404", "cand.exists.anyKills", "cand.exists.anyKillsActive",
    ]) expect(isTimingAwareField(field)).toBe(true)
    expect(isTimingAwareField("self.active.hp")).toBe(false)
  })
  it("含 cand.exists.* 的规则不产 unknown-field 类 finding（lint 不重复 validate 存在性）", () => {
    const plan: GamePlanV1 = {
      version: "GamePlanV1",
      planId: "candlint001",
      parentPlanId: null,
      createdAt: "2026-12-23T00:00:00.000Z",
      author: "test",
      context: { deckCode: "code", opponent: { kind: "mirror" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [
        { priority: 1, when: [{ field: "cand.exists.skill.11031.killsActive", op: "==", value: true }], then: { action_case: "useSkill", skill_def_id: 11031 }, reason: "cand kill" },
        { priority: 2, when: [{ field: "cand.exists.anyKills", op: "==", value: true }], then: { action_case: "useSkill", kills: true }, reason: "any kill" },
        { priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "end" },
      ],
      fallback: { policy: "conservative" },
    }
    const findings = lintPlan(plan)
    expect(findings.some((f) => f.message.includes("cand.exists") && f.message.includes("unknown"))).toBe(false)
    expect(findings.some((f) => f.message.includes("dead rule") || f.message.includes("can never match"))).toBe(false)
  })
})

describe("thenFallbacks 卡面动作静态检查（方向一）", () => {
  it("备选 then 同样检查动作费用、skill_def_id 与 damage_min", () => {
    const fallbackCtx: PlanLintContext = { cardFace: ctx.cardFace, deck: { characters: [RAIDEN] } }
    const p = plan([{
      priority: 1,
      when: [OWNER],
      then: { action_case: "declareEnd" },
      thenFallbacks: [
        { then: { action_case: "playCard", card_def_id: ELECTRO_CARD } },
        { then: { action_case: "useSkill", skill_def_id: 999999 } },
        { then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 14073, target: OPP_TARGET, damage_min: 99 } },
      ],
      reason: "带备选链的规则",
    }])
    const findings = cardFaceFindings(p, fallbackCtx)
    // 费用腿：when 没有骰子闸时不会触发 under；这里补一条带闸的备选规则再验费用
    const costPlan = plan([{
      priority: 2,
      when: [{ field: "dice.electro+omni", op: ">=", value: 2 }],
      then: { action_case: "declareEnd" },
      thenFallbacks: [{ then: { action_case: "playCard", card_def_id: ELECTRO_CARD } }],
      reason: "备选费用闸低于卡面费用",
    }])
    const costFindings = cardFaceFindings(costPlan, fallbackCtx)
    expect(costFindings.some((f) => f.path === "rules[0].thenFallbacks[0]" && f.message.includes("below the card cost 3electro"))).toBe(true)
    expect(findings.some((f) => f.path === "rules[0].thenFallbacks[1]" && f.message.includes("then.skill_def_id 999999"))).toBe(true)
    expect(findings.some((f) => f.path === "rules[0].thenFallbacks[2]" && f.message.includes("damage_min=99"))).toBe(true)
  })
})
