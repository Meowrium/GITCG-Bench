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
 * L1-6「反事实 / 可回滚的段规划」单测 = **调和可达性字段**（解决方案 1；方案 2 的引擎级
 * undo 明确不做）：
 *
 *   self.canAfford.<skill_def_id>.withinTunings.<K>   (boolean)
 *   dice.canReach.<element>Omni.withinTunings.<K>     (number)
 *
 * 语义核心 = 把 spend-planner 已经写好的可达性（引擎 findLast 口径的调和模拟 +
 * `chooseDice` 精确支付）暴露成 `when` 字段 ⇒ 脚本步/规则能把"收益动作**实际**可达"
 * 写成硬闸，段只在走得完时才提交（没有"调和之后才发现骰面不对"的中途失败）。
 *
 * 覆盖（与 `_audit-infra/L1-CHECKLISTS.md` L1-6 的关闭判据一一对应）：
 * ① 字段词表（`--sequence-fields off` 整批拒收）+ 求值：骰面够 / 不够 / 调和 K 次后够 /
 *    K+1 次才够判 false / 手牌预算夹紧 / **ENERGY 费用单列**（不算骰子重量，另按归属角色
 *    充能判）/ 缺 ctx 的下界（无出战元素 ⇒ 只判 k=0；无 gameData ⇒ undefined）；
 * ② validate：K 整数域（0..16，**含 0**）+ 技能 defId 存在性与归属（角色技能硬闸 /
 *    牌技能劝告性 warning）+ H11 布尔字段的字符串字面量；
 * ③ **执行期 ↔ 静态回放逐点一致**：执行期产出的真 trace 直接喂回放，同点同判定；
 * ④ **回放可求值性 = 与 F2/F6 同族（**无降级**）**：手工构造"旧语料"点（只有 state，无
 *    chosenAction / oppRevealed 等增量键）时，新字段仍按真实值求值——这正是它与纯历史
 *    字段（F1/F2/F6 在回放里按"从未发生"退化）的本质差别（签名含完整 Pb state）。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import {
  evaluateWhenCondition, isKnownPlanField, resolvePlanField, type PbViewState, type PlanFieldContext,
} from "./fields.js"
import { loadReplayCorpus, replayPlan, sideFileNames, type ReplayCorpus } from "./plan-replay.js"
import { validateGamePlan } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"

const data = getData(CURRENT_VERSION)
const DECK = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const deck = DEFAULT_ASSETS_MANAGER.decode(DECK) as DeckConfig
/** 我方三个角色（1306 火 · 1403 雷 · 1303 火）——与牌表一致 */
const PYRO_CHAR = 1306
const ELECTRO_CHAR = 1403
const PYRO_CHAR_B = 1303
/** 技能 defId（来源 = 上面三个角色 `skills` 的 `#<id>`；费用见下方常量） */
const SKILL = {
  /** 1306 元素战技：3 火（`{Pyro: 3}`） */
  pyro3: 13062,
  /** 1306 爆发：3 火 + 3 ENERGY */
  pyroBurst3: 13063,
  /** 1403 元素战技：3 雷 */
  electro3: 14032,
} as const

// ── 合成 fixture ───────────────────────────────────────────────────────

interface ViewOpts {
  dice?: number[]
  hand?: number
  activeDefId?: number
  /** 出战角色充能（ENERGY 腿用） */
  energy?: number
  round?: number
  turn?: number
  /** 省略出战角色（无出战 ⇒ 调和无法模拟的下界用例） */
  dropActive?: boolean
}

function mkChar(definitionId: number, id: number, energy = 0) {
  return {
    id, definitionId, health: 10, maxHealth: 10, energy, maxEnergy: 3, aura: 0, defeated: false, entity: [],
  }
}

function viewState(opts: ViewOpts = {}): PbViewState {
  const activeDefId = opts.activeDefId ?? PYRO_CHAR
  const self = {
    activeCharacterId: 11,
    character: [
      mkChar(activeDefId, 11, opts.energy ?? 0),
      mkChar(ELECTRO_CHAR, 12),
      mkChar(PYRO_CHAR_B, 13),
    ],
    dice: opts.dice ?? [],
    handCard: Array.from({ length: opts.hand ?? 0 }, (_, i) => ({ id: -1 - i, definitionId: 332001 })),
    summon: [], support: [], pileCard: [], declaredEnd: false,
  }
  if (opts.dropActive) {
    // 出战角色缺失（activeCharacterId 指向不存在的 id）：调和的目标面不可知
    self.activeCharacterId = 99
  }
  return {
    roundNumber: opts.round ?? 1,
    currentTurn: opts.turn ?? 0,
    player: [
      self,
      { activeCharacterId: 21, character: [mkChar(ELECTRO_CHAR, 21)], dice: [], handCard: [], summon: [], support: [], pileCard: [], declaredEnd: false },
    ],
  } as unknown as PbViewState
}

const ctxOf = (state: PbViewState): PlanFieldContext =>
  ({ state, side: 0, phaseId: null, actionsTakenThisTurn: 1, gameData: data })

/** DiceType 常量（读 arrays 时用可读名） */
const D = { A: PbDiceType.CRYO, B: PbDiceType.HYDRO, C: PbDiceType.PYRO, D: PbDiceType.ELECTRO, OMNI: PbDiceType.OMNI }

/** canAfford 求值的缩写 */
const canAfford = (skillDefId: number, k: number, opts: ViewOpts) =>
  resolvePlanField(`self.canAfford.${skillDefId}.withinTunings.${k}`, ctxOf(viewState(opts)))

// ── ① 词表 + 求值 ───────────────────────────────────────────────────────

describe("L1-6 调和可达性字段：词表与求值", () => {
  it("两个形态在词表内，且属序列设施（--sequence-fields off 整批拒收）", () => {
    for (const field of [
      `self.canAfford.${SKILL.pyro3}.withinTunings.0`,
      `self.canAfford.${SKILL.pyro3}.withinTunings.3`,
      "dice.canReach.pyroOmni.withinTunings.2",
      "dice.canReach.dendroOmni.withinTunings.16",
    ]) {
      expect(isKnownPlanField(field)).toBe(true)
      expect(isKnownPlanField(field, { sequenceFields: false })).toBe(false)
    }
    // 形态腿：缺段 / 多余段 / 非数字 / 非法元素 / `+omni` 拼法 / 大写元素一律非法
    for (const field of [
      `self.canAfford.${SKILL.pyro3}`,
      `self.canAfford.${SKILL.pyro3}.withinTunings`,
      "self.canAfford.x.withinTunings.1",
      `self.canAfford.${SKILL.pyro3}.withintunings.1`,
      `self.canAfford.${SKILL.pyro3}.withinTunings.1.0`,
      "self.canAfford.13062.withinTunings.1.0",
      "self.canAfford.13062.withinTunings.-1",
      "self.canAfford.13062.withinTunings.1e1",
      "dice.canReach.omniOmni.withinTunings.1",
      "dice.canReach.pyro+omni.withinTunings.1",
      "dice.canReach.PyroOmni.withinTunings.1",
      "dice.canReach.pyroOmni",
      "self.tuningsThisGame.withinTunings.1",
    ]) {
      expect(isKnownPlanField(field)).toBe(false)
    }
  })

  it("骰面够 ⇒ true；不够 ⇒ false（精确支付：同色费按 chooseDice 判，不看骰数总和）", () => {
    // 13062 = 3 火。 [火, 火, 万能] 恰好够（万能可抵）
    expect(canAfford(SKILL.pyro3, 0, { dice: [D.C, D.C, D.OMNI] })).toBe(true)
    // [火, 万能, 水]：火+万能只有 2 枚 ⇒ 不够（"骰数总和 ≥ 3" 会误判为够）
    expect(canAfford(SKILL.pyro3, 0, { dice: [D.C, D.OMNI, D.B] })).toBe(false)
    expect(canAfford(SKILL.pyro3, 0, { dice: [D.C, D.B, D.A] })).toBe(false)
  })

  it("调和 K 次后够 ⇒ true；K 次不够而 K+1 次才够 ⇒ K 档判 false（手牌预算同时夹紧）", () => {
    // 出战 = 1306（火）⇒ 每次调和把"最靠后的非火、非万能"换成火。 [水,水,水] → 2 次得 [水,火,火]（火仅 2），3 次才够
    expect(canAfford(SKILL.pyro3, 0, { dice: [D.B, D.B, D.B], hand: 3 })).toBe(false)
    expect(canAfford(SKILL.pyro3, 2, { dice: [D.B, D.B, D.B], hand: 3 })).toBe(false)
    expect(canAfford(SKILL.pyro3, 3, { dice: [D.B, D.B, D.B], hand: 3 })).toBe(true)
    // 手牌是调和份数的硬上界：K=9 但只有 2 张手牌 ⇒ 只能调 2 次
    expect(canAfford(SKILL.pyro3, 9, { dice: [D.B, D.B, D.B], hand: 2 })).toBe(false)
    expect(canAfford(SKILL.pyro3, 9, { dice: [D.B, D.B, D.B], hand: 3 })).toBe(true)
    // 已调无可调（全是万能/目标元素）⇒ 提前收手，不虚增
    expect(canAfford(SKILL.pyro3, 2, { dice: [D.OMNI, D.OMNI], hand: 4 })).toBe(false)
  })

  it("ENERGY 费用单列：不算骰子重量，只按归属角色的充能判（缺充能 ⇒ false）", () => {
    // 13063 = 3 火 + 3 ENERGY；骰子够但充能不足 ⇒ false
    expect(canAfford(SKILL.pyroBurst3, 0, { dice: [D.C, D.C, D.C], energy: 2 })).toBe(false)
    expect(canAfford(SKILL.pyroBurst3, 0, { dice: [D.C, D.C, D.C], energy: 3 })).toBe(true)
    // 充能够但骰子不够 ⇒ 仍 false（两条腿独立）
    expect(canAfford(SKILL.pyroBurst3, 0, { dice: [D.C, D.C], energy: 3 })).toBe(false)
    // 非 ENERGY 技能不吃充能：0 充能也能付
    expect(canAfford(SKILL.pyro3, 0, { dice: [D.C, D.C, D.C], energy: 0 })).toBe(true)
  })

  it("缺 ctx 的下界：无出战元素 ⇒ 只判 k=0（不乐观假设调和）；无 gameData / 未知技能 ⇒ undefined", () => {
    // 出战角色缺失 ⇒ 调和目标面不可知 ⇒ 只判当前骰面（[水,水,水] 火 0 枚 ⇒ false）
    expect(canAfford(SKILL.pyro3, 3, { dice: [D.B, D.B, D.B], hand: 3, dropActive: true })).toBe(false)
    expect(canAfford(SKILL.pyro3, 3, { dice: [D.C, D.C, D.C], hand: 3, dropActive: true })).toBe(true)
    // 未注入 gameData（旧 ctx / 测试桩）⇒ 读不到技能费用表 ⇒ undefined（条件恒假）
    expect(resolvePlanField(
      `self.canAfford.${SKILL.pyro3}.withinTunings.1`,
      { ...ctxOf(viewState({ dice: [D.C, D.C, D.C] })), gameData: {} as never },
    )).toBeUndefined()
    // 技能 defId 不在技能表里 ⇒ undefined（不是 false：validate 侧是有版本数据时的硬 issue）
    expect(canAfford(987654, 1, { dice: [D.C, D.C, D.C] })).toBeUndefined()
    // 对手角色的技能不在我方 ⇒ false（"我方不可用"是可判的假，不是"读不到"）
    const xiao = [...data.characters.keys()].find((id) => !deck.characters.includes(id))!
    const skill = data.characters.get(xiao)!.skills
      .find((s) => (s as { initiativeSkillConfig?: unknown }).initiativeSkillConfig !== undefined)
    expect(skill).toBeDefined()
    expect(canAfford(skill!.id, 3, { dice: [D.C, D.C, D.C], hand: 5 })).toBe(false)
  })

  it("dice.canReach.<element>Omni.withinTunings.<K>：≤K 次调和内可达到的元素+万能最大枚数", () => {
    const reach = (element: string, k: number, opts: ViewOpts) =>
      resolvePlanField(`dice.canReach.${element}Omni.withinTunings.${k}`, ctxOf(viewState(opts)))
    const dice = [D.B, D.B, D.B, D.OMNI]
    // 当前 [水,水,水,万能]（火+万能 = 1）→ 2 次调和（出战火）得 [水,火,火,万能] ⇒ 3
    expect(reach("pyro", 0, { dice, hand: 3 })).toBe(1)
    expect(reach("pyro", 1, { dice, hand: 3 })).toBe(2)
    expect(reach("pyro", 2, { dice, hand: 3 })).toBe(3)
    // 3 次调和把最后一张水也换掉 ⇒ [火,火,火,万能] = 4；K 再大也只有 4（骰数守恒）
    expect(reach("pyro", 3, { dice, hand: 3 })).toBe(4)
    expect(reach("pyro", 9, { dice, hand: 3 })).toBe(4)
    // 手牌不足 ⇒ 调不动（读数回落到 k=0 的下界）
    expect(reach("pyro", 2, { dice, hand: 0 })).toBe(1)
    // 非出战元素：调和不产生该元素 ⇒ 取 max 后 = 当前枚数（诚实读数）
    expect(reach("electro", 2, { dice, hand: 3 })).toBe(1)
    // 无出战元素 ⇒ 只报当前枚数（下界）
    expect(reach("pyro", 3, { dice, hand: 3, dropActive: true })).toBe(1)
    // 总是数字（不 undefined）：畸形 state（无 dice / 无 handCard）⇒ 0
    expect(reach("pyro", 1, {})).toBe(0)
  })

  it("when 形态接线：`>=` / `==` 比较按既有 compare 语义工作（数字字段 vs 布尔字段）", () => {
    const k2 = ctxOf(viewState({ dice: [D.B, D.B, D.B, D.OMNI], hand: 3 }))
    expect(evaluateWhenCondition({ field: "dice.canReach.pyroOmni.withinTunings.2", op: ">=", value: 3 }, k2)).toBe(true)
    expect(evaluateWhenCondition({ field: "dice.canReach.pyroOmni.withinTunings.2", op: ">=", value: 4 }, k2)).toBe(false)
    // 布尔字段必须写裸 boolean（字符串 "true" 恒假 —— 由 H11 在校验期拦下，见下一节）
    const afford = ctxOf(viewState({ dice: [D.C, D.C, D.C] }))
    expect(evaluateWhenCondition({ field: `self.canAfford.${SKILL.pyro3}.withinTunings.0`, op: "==", value: true }, afford)).toBe(true)
    expect(evaluateWhenCondition({ field: `self.canAfford.${SKILL.pyro3}.withinTunings.0`, op: "==", value: "true" }, afford)).toBe(false)
  })
})

// ── ② validate：槽位腿 ─────────────────────────────────────────────────

function makePlan(when: GamePlanV1["rules"][number]["when"]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "l16000000001",
    parentPlanId: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    author: "test",
    context: { deckCode: DECK, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when, then: { action_case: "declareEnd" }, reason: "t" }],
    fallback: { policy: "conservative" },
  }
}

const baseCtx = { deck: { characters: deck.characters, cards: deck.cards } }

describe("L1-6 调和可达性字段：validate 槽位腿", () => {
  it("on 放行 / off 按未知字段拒收（与 F1/F2/F6 同一条通道、同一措辞）", () => {
    for (const field of [
      `self.canAfford.${SKILL.pyro3}.withinTunings.2`,
      "dice.canReach.pyroOmni.withinTunings.2",
    ]) {
      const plan = makePlan([{ field, op: field.startsWith("dice") ? ">=" : "==", value: field.startsWith("dice") ? 3 : true }])
      expect(validateGamePlan(plan, { ...baseCtx, data }).ok).toBe(true)
      const off = validateGamePlan(plan, { ...baseCtx, data }, { sequenceFields: false })
      expect(off.ok).toBe(false)
      expect(off.issues.find((i) => i.path.endsWith(".field"))?.message).toBe(`unknown field: ${field}`)
    }
  })

  it("K 槽位域：0 与 16 合法，超出上界落 issue（词表无关 ⇒ 无版本数据时同样判）", () => {
    for (const k of [0, 1, 16]) {
      const plan = makePlan([{ field: `self.canAfford.${SKILL.pyro3}.withinTunings.${k}`, op: "==", value: true }])
      expect(validateGamePlan(plan, baseCtx).ok).toBe(true)
    }
    for (const field of [
      `self.canAfford.${SKILL.pyro3}.withinTunings.17`,
      "dice.canReach.pyroOmni.withinTunings.99",
    ]) {
      const plan = makePlan([{ field, op: field.startsWith("dice") ? ">=" : "==", value: field.startsWith("dice") ? 3 : true }])
      // 无 data / 无 version 数据也判（不依赖词表）
      const result = validateGamePlan(plan, baseCtx)
      expect(result.ok).toBe(false)
      const issue = result.issues.find((i) => i.path.endsWith(".field"))
      expect(issue?.message).toContain("K must be an integer in 0..16")
    }
  })

  it("技能 defId 存在性与归属：不存在 ⇒ 硬 issue；他方角色技能 ⇒ 硬 issue；牌表外牌技能 ⇒ warning", () => {
    const bogus = 987654
    const bogusResult = validateGamePlan(
      makePlan([{ field: `self.canAfford.${bogus}.withinTunings.1`, op: "==", value: true }]),
      { ...baseCtx, data },
    )
    expect(bogusResult.ok).toBe(false)
    expect(bogusResult.issues.some((i) => i.path.endsWith("field") && i.message.includes(`skill ${bogus} is not a playable skill definition`))).toBe(true)

    // 归属角色不在我方牌表：挑一个牌表外角色的技能
    const foreignChar = [...data.characters.keys()].find((id) => !deck.characters.includes(id))!
    const foreignSkill = data.characters.get(foreignChar)!.skills
      .find((s) => (s as { initiativeSkillConfig?: unknown }).initiativeSkillConfig !== undefined)!
    const foreignResult = validateGamePlan(
      makePlan([{ field: `self.canAfford.${foreignSkill.id}.withinTunings.1`, op: "==", value: true }]),
      { ...baseCtx, data },
    )
    expect(foreignResult.ok).toBe(false)
    expect(foreignResult.issues.some((i) => i.message.includes(`belongs to character ${foreignChar}`))).toBe(true)

    // 牌技能（playCard）：归属牌不在牌表 ⇒ 劝告性 warning（引擎造牌仍可能进手牌）
    const deckCards = new Set(deck.cards)
    // 技能 id 全局唯一；只取**整数 id 且不归属任何角色**的牌技能（`100.01` 一类内部嵌套
    // 技能 id 无法被字段语法引用；与角色技能重名的按 characters 先到先得处理）
    /** 只取"有费用配置 + 整数 id"的技能（与 fields.ts / validate.ts 的索引口径同源） */
    interface SkillShape { id: number; initiativeSkillConfig?: unknown }
    const playable = (s: SkillShape) => s.initiativeSkillConfig !== undefined && Number.isInteger(s.id)
    const skillsOf = (definition: unknown): SkillShape[] =>
      ((definition as { skills?: SkillShape[] } | null | undefined)?.skills ?? [])
    const characterSkillIds = new Set(
      [...data.characters.values()].flatMap((c) => skillsOf(c).filter(playable).map((s) => s.id)),
    )
    const foreignCard = [...data.entities.entries()].find(([defId, def]) =>
      !deckCards.has(defId)
      && skillsOf(def).some((s) => playable(s) && !characterSkillIds.has(s.id)))
    expect(foreignCard).toBeDefined()
    const cardSkillId = skillsOf(foreignCard![1])
      .find((s) => playable(s) && !characterSkillIds.has(s.id))!.id
    const cardPlan = makePlan([{ field: `self.canAfford.${cardSkillId}.withinTunings.1`, op: "==", value: true }])
    const cardResult = validateGamePlan(cardPlan, { ...baseCtx, data })
    expect(cardResult.ok).toBe(true)
    expect(cardResult.warnings.some((w) => w.message.includes("suspected dead rule"))).toBe(true)

    // 无版本数据（旧产物未声明 gameVersion）⇒ 存在性腿整批跳过（宁漏不误判）
    expect(validateGamePlan(
      makePlan([{ field: `self.canAfford.${bogus}.withinTunings.1`, op: "==", value: true }]),
      baseCtx,
    ).ok).toBe(true)
  })

  it("H11：布尔字段不接受字符串 true/false（`dice.canReach` 是数字字段，不在该范围）", () => {
    const boolResult = validateGamePlan(
      makePlan([{ field: `self.canAfford.${SKILL.pyro3}.withinTunings.1`, op: "==", value: "true" }]),
      { ...baseCtx, data },
    )
    expect(boolResult.ok).toBe(false)
    expect(boolResult.issues.some((i) => i.path.endsWith(".value") && i.message.includes("is a boolean field"))).toBe(true)

    const numResult = validateGamePlan(
      makePlan([{ field: "dice.canReach.pyroOmni.withinTunings.2", op: "==", value: "true" }]),
      { ...baseCtx, data },
    )
    expect(numResult.issues.some((i) => i.message.includes("is a boolean field"))).toBe(false)
  })
})

// ── ③④ 执行期 / 回放 ───────────────────────────────────────────────────

/** 观察点：闸规则（新字段）+ 兜底规则（恒真，priority 更大） */
const GATE_PRIORITY = 1
const FALLBACK_PRIORITY = 10

function reachabilityPlan(): GamePlanV1 {
  return {
    ...makePlan([
      { field: `self.canAfford.${SKILL.pyro3}.withinTunings.2`, op: "==", value: true },
    ]),
    rules: [
      {
        priority: GATE_PRIORITY,
        when: [
          { field: `self.canAfford.${SKILL.pyro3}.withinTunings.2`, op: "==", value: true },
          { field: "dice.canReach.pyroOmni.withinTunings.2", op: ">=", value: 3 },
        ],
        then: { action_case: "declareEnd" },
        reason: "段的前置可达性硬闸：两次调和内凑得出 3 火，且该技能精确可付时才提交本段",
      },
      { priority: FALLBACK_PRIORITY, when: [{ field: "hand.count", op: ">=", value: 0 }], then: { action_case: "declareEnd" }, reason: "兜底" },
    ],
  }
}

const CANDIDATE_ORDER = ["declareEnd", "elementalTuning"] as const
const candidateOf = (c: (typeof CANDIDATE_ORDER)[number]) => ({
  action: c === "elementalTuning"
    ? { $case: "elementalTuning" as const, value: { removedCardId: -1, targetDice: PbDiceType.OMNI } }
    : { $case: "declareEnd" as const, value: {} },
  preview: [],
  requiredCost: [],
  autoSelectedDice: [],
  validity: ActionValidity.VALID,
  isFast: false,
})

interface Leg {
  name: string
  steps: Array<{ state: PbViewState; expect: number }>
}

const LEGS: Leg[] = [
  {
    // 现在够（3 火）⇒ 闸命中
    name: "当前骰面即可精确支付 ⇒ 闸命中",
    steps: [{ state: viewState({ dice: [D.C, D.C, D.C], hand: 2 }), expect: GATE_PRIORITY }],
  },
  {
    // 现在不够、2 次调和后够 ⇒ 闸命中（"先调和再爆发"的段被允许提交）
    name: "2 次调和内可达 ⇒ 闸命中",
    steps: [{ state: viewState({ dice: [D.B, D.B, D.OMNI], hand: 3 }), expect: GATE_PRIORITY }],
  },
  {
    // 3 次调和才够（K=2 不够）⇒ 闸落空，走兜底
    name: "3 次调和才可达（K=2）⇒ 闸落空",
    steps: [{ state: viewState({ dice: [D.B, D.B, D.B], hand: 3 }), expect: FALLBACK_PRIORITY }],
  },
  {
    // 手牌不够调和 ⇒ 闸落空
    name: "手牌不足 ⇒ 闸落空",
    steps: [{ state: viewState({ dice: [D.B, D.B, D.B], hand: 1 }), expect: FALLBACK_PRIORITY }],
  },
  {
    // 回合/回合键变化不影响该字段（它只看当前 state）⇒ 逐点独立判定
    name: "逐点独立判定（round/turn 变化不改变读数）",
    steps: [
      { state: viewState({ dice: [D.B, D.B, D.OMNI], hand: 3 }), expect: GATE_PRIORITY },
      { state: viewState({ dice: [D.B, D.B, D.B], hand: 2, round: 3, turn: 1 }), expect: FALLBACK_PRIORITY },
    ],
  },
]

async function runLegRuntime(plan: GamePlanV1, leg: Leg) {
  const io = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    trace: { planId: plan.planId, parentPlanId: null, side: 0, opponentPolicy: "baseline" },
  })
  for (const step of leg.steps) {
    io.notify({ state: step.state } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: CANDIDATE_ORDER.map(candidateOf) }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
  }
  const trace = io.getTraceFile()
  const fired = trace.entries
    .filter((e) => e.method === "action")
    .map((e) => e.matchedRule?.priority ?? null)
  return { trace, fired }
}

async function corpusOfRuntimeTrace(trace: unknown): Promise<{ corpus: ReplayCorpus; cleanup: () => void }> {
  const runDir = mkdtempSync(join(tmpdir(), "plan-canafford-"))
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  writeFileSync(join(gameDir, sideFileNames(0).traceName), JSON.stringify(trace))
  const corpus = await loadReplayCorpus(runDir, 0)
  return { corpus, cleanup: () => rmSync(runDir, { recursive: true, force: true }) }
}

describe("L1-6 调和可达性字段：执行期求值（合成 rpc）", () => {
  for (const leg of LEGS) {
    it(leg.name, async () => {
      const { fired } = await runLegRuntime(reachabilityPlan(), leg)
      expect(fired).toEqual(leg.steps.map((s) => s.expect))
    })
  }
})

describe("L1-6 调和可达性字段：执行期与静态回放逐点一致", () => {
  for (const leg of LEGS) {
    it(leg.name, async () => {
      const plan = reachabilityPlan()
      const { trace, fired } = await runLegRuntime(plan, leg)
      const { corpus, cleanup } = await corpusOfRuntimeTrace(trace)
      try {
        expect(corpus.points).toHaveLength(leg.steps.length)
        const result = replayPlan(plan, corpus, data)
        const replayed = result.pointKeys.map((k) => (k === null ? null : Number(k.split(":").pop())))
        expect(replayed).toEqual(fired)
        expect(result.fallbackRate).toBe(0)
      } finally {
        cleanup()
      }
    })
  }
})

describe("L1-6 调和可达性字段：回放可求值性（与 F2/F6 不同族，无降级）", () => {
  /** 手写"旧形态"语料点：只有 state（无 chosenAction / oppRevealedCardDefIds 等增量键） */
  const legacyPoint = (state: PbViewState, seq: number) =>
    ({ game: "game-0001", seq, round: 1, turn: 0, state, traceRule: null })

  it("旧语料点上仍按**真实值**求值（不像 F1/F2/F6 那样退化成 false/0）", () => {
    const affordable = viewState({ dice: [D.C, D.C, D.C], hand: 2 })
    const corpus: ReplayCorpus = {
      side: 0, gameCount: 1, hasEval: false,
      points: [legacyPoint(affordable, 0), legacyPoint(viewState({ dice: [D.B, D.B, D.B], hand: 3 }), 1)],
    }
    expect(resolvePlanField(`self.canAfford.${SKILL.pyro3}.withinTunings.2`, ctxOf(affordable))).toBe(true)
    const result = replayPlan(reachabilityPlan(), corpus, data)
    // 第 0 点：闸命中（不是"下界"的兜底）；第 1 点：K=2 不可达 ⇒ 兜底
    expect(result.pointKeys).toEqual([`global:${GATE_PRIORITY}`, `global:${FALLBACK_PRIORITY}`])

    // 对照：同一语料点上 F1 旗标字段仍是"从未设置"的下界（该族的确降级）
    const flagPlan: GamePlanV1 = {
      ...reachabilityPlan(),
      rules: [
        { priority: GATE_PRIORITY, when: [{ field: "plan.flag.never_set", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "F1 旗标（回放侧恒 false）" },
        { priority: FALLBACK_PRIORITY, when: [{ field: "hand.count", op: ">=", value: 0 }], then: { action_case: "declareEnd" }, reason: "兜底" },
      ],
    }
    expect(replayPlan(flagPlan, corpus, data).pointKeys).toEqual([`global:${FALLBACK_PRIORITY}`, `global:${FALLBACK_PRIORITY}`])
  })

  it("不引用新字段的计划读数与语料形状无关（零扰动）", () => {
    const plain: GamePlanV1 = {
      ...reachabilityPlan(),
      rules: [{ priority: FALLBACK_PRIORITY, when: [{ field: "hand.count", op: ">=", value: 0 }], then: { action_case: "declareEnd" }, reason: "不引用新字段" }],
    }
    const legacy: ReplayCorpus = {
      side: 0, gameCount: 1, hasEval: false,
      points: [legacyPoint(viewState({ dice: [D.C, D.C, D.C], hand: 2 }), 0)],
    }
    const withKeys: ReplayCorpus = {
      ...legacy,
      points: legacy.points.map((p) => ({ ...p, chosenAction: { actionCase: "elementalTuning" }, oppRevealedCardDefIds: [332001] })),
    }
    expect(JSON.stringify(replayPlan(plain, withKeys, data))).toBe(JSON.stringify(replayPlan(plain, legacy, data)))
  })
})
