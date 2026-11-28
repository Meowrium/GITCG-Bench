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
 * `route_compare` 的动作身份来源判定 + 后台技能判据 + **final plan 保留**（纯静态）。
 *
 * 数据 fixture 全部取自随包 v6.3.0 静态数据，零模拟器 / 零网络 / 零真实作者。
 * 锚定的真实事实（不是编造的例子）：
 * - 雷楔 `114031` 是 undiscoverable 的 `eventCard`，由刻晴星斗归位 `14032` 生成进手牌；
 *   打出它会把刻晴换上场并立刻使用星斗归位（**代放**：前序牌可能强制换人 + 自动用技）。
 * - `14032` 是刻晴 `1403` 的主动技能。
 *
 * 因此本文件同时钉住三件事：
 * ① 真实 `114031` 路线**接受**（标 known-action-card / 来源未验证），假 id **拒绝**；
 * ② 错误的后台对照（无切换却用后台角色的普通主动技能）**拒绝**，而 `playCard` 之后的
 *    技能步**不武断拒绝**（代放可能换人）；
 * ③ `final` 计划里 exact `playCard card_def_id = 114031` 经 prepare（auto-repair）与
 *    validate **保留**，而假 id 仍被删除/拒绝。
 */

import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { describe, expect, it } from "vitest"
import { VERSION_UNKNOWN_TAG as VERSION_UNKNOWN_TAG_FOR_TEST, buildSkillOwnerIndex, type CardVocabulary } from "../action-ref-provenance.js"
import { autoRepairPlan, validateGamePlan, type PlanValidationContext } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { validateRouteCompareCommand, type RouteCompareValidationOptions } from "./v2-route-compare.js"
import type { RouteCompareValidation } from "./v2-route-compare.js"

const V630 = getData("v6.3.0" as never)
const VOCAB: CardVocabulary = { entities: V630.entities, versionLabel: "v6.3.0", versionUnknown: false }

/** 雷楔：由星斗归位生成、可打出、带「换入刻晴 + 立刻使用星斗归位」效果（代放的真实例子） */
const STILETTO = 114031
const STELLAR_RESTORATION = 14032
const NORMAL_ATTACK = 14031
const KEQING = 1403
/** 另一名角色（用真实 id；只用于「后台」对照） */
const OTHER_CHARACTER = 1208
const OTHER_SKILL = 12081
/** 明确不存在的 id */
const BOGUS = 999999

/** 本副牌：刻晴 + 另一名角色；卡表故意**不含**雷楔 */
const DECK_CARDS = [330002, 330003]
const DOMAIN: RouteCompareValidationOptions = {
  characterDefIds: [KEQING, OTHER_CHARACTER],
  cardDefIds: DECK_CARDS,
  cardVocabulary: VOCAB,
  skillOwner: buildSkillOwnerIndex(V630),
}

function proposal(over: { id?: string; firstCharacter?: number; actions?: unknown[] } = {}): Record<string, unknown> {
  return {
    id: over.id ?? "route_a",
    firstCharacter: over.firstCharacter ?? KEQING,
    actions: over.actions ?? [{ kind: "useSkill", defId: STELLAR_RESTORATION }],
    rationale: "r",
    tradeoff: "t",
  }
}

function payload(a: Record<string, unknown>, b: Record<string, unknown>, selected = "route_a"): unknown {
  return { proposals: [a, b], selectedRoute: selected }
}

function issuesText(r: RouteCompareValidation): string {
  return r.issues.join("\n")
}

describe("route_compare：卡来源（真实雷楔 vs 假 id）", () => {
  it("真实 114031（不在本副牌）⇒ 接受，标 known-action-card + 未验证 advisory", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "switchActive", defId: KEQING }, { kind: "playCard", defId: STILETTO }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(true)
    const action = r.submission?.proposals[0]?.actions[1]
    expect(action).toMatchObject({ kind: "playCard", defId: STILETTO, cardSource: "known-action-card" })
    expect(r.submission?.advisories.join("\n")).toContain("source unverified")
    expect(r.submission?.advisories.join("\n")).toContain("NOT an executable play")
  })

  it("本副牌的卡 ⇒ cardSource = deck（来源确定），不产生 advisory", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "switchActive", defId: KEQING }, { kind: "playCard", defId: DECK_CARDS[0]! }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.submission?.proposals[0]?.actions[1]).toMatchObject({ cardSource: "deck" })
    expect(r.submission?.advisories).toEqual([])
  })

  it("假 id 999999 ⇒ 拒绝（绝不放行明确不存在的 ID）", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "playCard", defId: BOGUS }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(false)
    expect(r.submission).toBeNull()
    expect(issuesText(r)).toContain("does not exist")
  })

  it("表内但非行动牌（状态 114032）⇒ 拒绝（打不出来）", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "playCard", defId: 114032 }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(false)
    expect(issuesText(r)).toContain("not an action card")
  })

  it("没有版本卡表 ⇒ 维持旧判据（不在本副牌即拒绝）", () => {
    const legacy: RouteCompareValidationOptions = { characterDefIds: [KEQING, OTHER_CHARACTER], cardDefIds: DECK_CARDS, skillDefIds: [STELLAR_RESTORATION, NORMAL_ATTACK, OTHER_SKILL] }
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "playCard", defId: STILETTO }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: OTHER_SKILL }] }),
    ), legacy)
    expect(r.ok).toBe(false)
    expect(issuesText(r)).toContain("is not one of your deck's card defIds")
  })
})

describe("route_compare：后台角色普通主动技能（只在能确证时拒绝）", () => {
  it("首发是他人、无切换却用刻晴的主动技能 ⇒ 拒绝", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: OTHER_SKILL }] }),
    ), DOMAIN)
    expect(r.ok).toBe(false)
    expect(issuesText(r)).toContain("normal active skill of character")
    expect(issuesText(r)).toContain("cannot be used without switching in first")
  })

  it("显式 switch 到他人后立刻用刻晴技能 ⇒ 拒绝（switch 后的第一个技能同判）", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "switchActive", defId: OTHER_CHARACTER }, { kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(false)
    expect(issuesText(r)).toContain("normal active skill of character")
  })

  it("首发就是该角色 ⇒ 不拒绝", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ actions: [{ kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", actions: [{ kind: "useSkill", defId: NORMAL_ATTACK }] }),
    ), DOMAIN)
    expect(r.ok).toBe(true)
  })

  it("先显式 switch 入该角色，再用它的技能 ⇒ 不拒绝", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ firstCharacter: OTHER_CHARACTER, actions: [{ kind: "switchActive", defId: KEQING }, { kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: OTHER_SKILL }] }),
    ), DOMAIN)
    expect(r.ok).toBe(true)
  })

  it("**代放**：先打出雷楔（会换入刻晴并自动使用星斗归位）再用该技能 ⇒ 不武断拒绝", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ firstCharacter: OTHER_CHARACTER, actions: [{ kind: "playCard", defId: STILETTO }, { kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: OTHER_SKILL }] }),
    ), DOMAIN)
    expect(r.ok).toBe(true)
    expect(r.submission?.advisories.join("\n")).toContain("may have switched characters or auto-used a skill")
  })

  it("技能归属不在本副牌 ⇒ 拒绝（不属于后台判据，走归属判据）", () => {
    const r = validateRouteCompareCommand(payload(
      proposal({ firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: STELLAR_RESTORATION }] }),
      proposal({ id: "route_b", firstCharacter: OTHER_CHARACTER, actions: [{ kind: "useSkill", defId: 150901 }] }),
    ), { ...DOMAIN, characterDefIds: [OTHER_CHARACTER] })
    expect(r.ok).toBe(false)
    expect(issuesText(r)).toContain("which is not in your deck")
  })
})

// ── final plan：exact generated playCard 经 prepare / validate 保留 ──────────────

function basePlan(cardDefId: number): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 1,
        when: [],
        then: { action_case: "playCard", card_def_id: cardDefId },
        reason: "t",
      },
    ],
    fallback: { policy: "conservative" },
  }
}

const DECK = { characters: [KEQING, OTHER_CHARACTER], cards: DECK_CARDS }
const CTX: PlanValidationContext = { deck: DECK, cardVocabulary: VOCAB }
/** 控制臂：没有版本卡表（旧行为，兼容性隔离） */
const CTX_LEGACY: PlanValidationContext = { deck: DECK }

describe("final plan：prepare（auto-repair）与 validate 保留 exact generated playCard", () => {
  it("114031 规则被保留，且只产生劝告性 warning（不是 issue）", () => {
    const plan = basePlan(STILETTO)
    const repaired = autoRepairPlan(plan, CTX)
    expect(repaired.plan.rules).toHaveLength(1)
    expect(repaired.plan.rules[0]?.then).toMatchObject({ card_def_id: STILETTO })
    expect(repaired.dropped).toEqual([])
    expect(repaired.advisories.join("\n")).toContain("source unverified")

    const validation = validateGamePlan(repaired.plan, CTX)
    expect(validation.issues.filter((i) => i.path.includes("card_def_id"))).toEqual([])
    const warning = validation.warnings.find((w) => w.path.includes("card_def_id"))
    expect(warning).toBeDefined()
    expect(warning?.message).toContain("not one of your deck's cards")
    expect(warning?.message).toContain("unverified")
  })

  it("假 id 999999 仍被 prepare 删除、被 validate 拒绝", () => {
    const repaired = autoRepairPlan(basePlan(BOGUS), CTX)
    expect(repaired.plan.rules).toEqual([])
    expect(repaired.dropped.join("\n")).toContain("card_def_id 999999 not in deck")

    const validation = validateGamePlan(basePlan(BOGUS), CTX)
    const issue = validation.issues.find((i) => i.path.includes("card_def_id"))
    expect(issue?.message).toContain("does not exist")
  })

  it("兼容性隔离：没有版本卡表 ⇒ 维持旧行为（规则被删 / 报 issue）", () => {
    const repaired = autoRepairPlan(basePlan(STILETTO), CTX_LEGACY)
    expect(repaired.plan.rules).toEqual([])
    expect(repaired.dropped.join("\n")).toContain("not in deck")
    const validation = validateGamePlan(basePlan(STILETTO), CTX_LEGACY)
    expect(validation.issues.find((i) => i.path.includes("card_def_id"))?.message).toContain("not in deck")
  })

  it("V2 意图局部规则同判据（intents[].rules 里的雷楔规则也保留）", () => {
    const plan = {
      ...basePlan(STILETTO),
      version: "GamePlanV2" as const,
      intents: [
        { id: "i1", rules: [{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: STILETTO }, reason: "t" }] },
      ],
    } as unknown as GamePlanV1
    const repaired = autoRepairPlan(plan, CTX)
    const intents = (repaired.plan as unknown as { intents: Array<{ rules: unknown[] }> }).intents
    expect(intents[0]?.rules).toHaveLength(1)
    expect(repaired.advisories.join("\n")).toContain("intent(i1)")
  })
})

describe("共享 validator/autoRepair 的词表解析（不逐个硬编码接线）", () => {
  it("ctx.cardVocabulary 优先（无 data 也放行，标未验证）", () => {
    const plan = basePlan(STILETTO)
    plan.context = { ...plan.context, gameVersion: "v6.3.0" }
    const repaired = autoRepairPlan(plan, { deck: DECK, cardVocabulary: VOCAB })
    expect(repaired.plan.rules).toHaveLength(1)
    expect(repaired.dropped).toEqual([])
  })

  it("无 cardVocabulary 时由 ctx.data + 计划声明的 gameVersion 派生（独立 plan:validate 走这条）", () => {
    const plan = basePlan(STILETTO)
    plan.context = { ...plan.context, gameVersion: "v6.3.0" }
    const ctx: PlanValidationContext = { deck: DECK, data: V630 }
    const repaired = autoRepairPlan(plan, ctx)
    expect(repaired.plan.rules).toHaveLength(1)
    expect(repaired.dropped).toEqual([])
    expect(repaired.advisories.join("\n")).toContain("source unverified")
    const validation = validateGamePlan(repaired.plan, ctx)
    expect(validation.issues.filter((i) => i.path.includes("card_def_id"))).toEqual([])
  })

  it("派生时计划未声明版本 ⇒ 保留但标注版本不明", () => {
    const plan = basePlan(STILETTO)
    const repaired = autoRepairPlan(plan, { deck: DECK, data: V630 })
    expect(repaired.plan.rules).toHaveLength(1)
    expect(repaired.advisories.join("\n")).toContain(VERSION_UNKNOWN_TAG_FOR_TEST)
  })

  it("派生后假 id 仍被拒绝（data 证伪）", () => {
    const plan = basePlan(BOGUS)
    plan.context = { ...plan.context, gameVersion: "v6.3.0" }
    const ctx: PlanValidationContext = { deck: DECK, data: V630 }
    expect(autoRepairPlan(plan, ctx).plan.rules).toEqual([])
    expect(validateGamePlan(basePlan(BOGUS), ctx).issues.find((i) => i.path.includes("card_def_id"))?.message).toContain("does not exist")
  })

  it("既无 cardVocabulary 也无 data ⇒ 维持旧拒绝", () => {
    const plan = basePlan(STILETTO)
    plan.context = { ...plan.context, gameVersion: "v6.3.0" }
    expect(autoRepairPlan(plan, { deck: DECK }).plan.rules).toEqual([])
  })
})

describe("数据锚定（防 fixture 漂移）", () => {
  it("v6.3.0：雷楔是 undiscoverable 的 eventCard，且星斗归位是刻晴的主动技能", () => {
    const stiletto = V630.entities.get(STILETTO)
    expect(stiletto?.type).toBe("eventCard")
    expect(stiletto?.obtainable).toBe(false)
    const owner = buildSkillOwnerIndex(V630).get(STELLAR_RESTORATION)
    expect(owner).toEqual({ kind: "character", ownerDefId: KEQING })
    expect(CURRENT_VERSION).toBeTruthy()
  })
})
