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
 * spend-planner 的单测（方案 `docs/plans/2026-10-03-spend-planner.md` §8 P1 清单）。
 *
 * 四组机械化判据：
 * 1. **价值**：溢出 clamp / 多击同目标递减 / 斩杀加 `killBonus` / 无 preview ⇒ 0；
 * 2. **需求与可付性**：ENERGY 不进 demand、LEGEND 丢弃、ALIGNED 同色费经 `chooseDice`
 *    正反例（并显式钉住"用 `checkDice` 传整池会假阴性"这个坑）、0 费动作可付；
 * 3. **选择**：`V* > 0` 取 max → 同分取骰少 → 再同分取 index 小；调和解锁臂；
 *    弃权三态（`end_justified` / `end_unjustified` / `abstain_no_objective`）；
 * 4. **纪律**：`effectless` 永不入选、never-throw（空 slate / `activeElement === null` /
 *    畸形候选与 `requiredCost`）、纯函数（同输入两次全等 + 冻结输入不抛不改）。
 *
 * 夹具口径对齐引擎：`elementalTuning` 的 `cost` = `VOID_1_DICE_REQUIREMENT`
 * （`core/src/game.ts:1095`），调和候选自带 `removedCardId` + `targetDice`。
 */

import { describe, expect, it } from "vitest"
import type { GameData } from "@gi-tcg/core"
import { DiceType } from "@gi-tcg/typings"
import { checkDice } from "@gi-tcg/utils"
import type { ActionMatchContext, RpcAction } from "./action-match.js"
import {
  DEFAULT_SPEND_CONFIG,
  DEFAULT_SPEND_KILL_BONUS,
  demandOf,
  effectiveDamage,
  payableOf,
  planSpend,
  reachableAfterTunings,
  type SpendCandidate,
  type SpendConfig,
  type SpendInput,
} from "./spend-planner.js"

// ── 夹具 ─────────────────────────────────────────────────────────────────

/** proto `DiceRequirement`：`{ type: DiceRequirementType, count }`（数值与 DiceType 对齐） */
const req = (type: number, count: number) => ({ type, count })

/** 伤害 preview（`DamageEM` 七字段；`damagePreviewsOf` 只读其中四个） */
function damagePreview(value: number, targetId: number, causeDefeated = false) {
  return {
    mutation: {
      $case: "damage",
      value: {
        value,
        targetId,
        causeDefeated,
        reactionType: 0,
        damageType: 0,
        oldAura: 0,
        newAura: 0,
      },
    },
  }
}

function actionOf(opts: {
  actionCase?: string
  requiredCost?: Array<{ type: number; count: number }>
  preview?: unknown[]
  willBeEffectless?: boolean
} = {}): RpcAction {
  const actionCase = opts.actionCase ?? "useSkill"
  const value =
    actionCase === "playCard"
      ? { cardId: 1, cardDefinitionId: 2, targetIds: [], willBeEffectless: opts.willBeEffectless === true }
      : actionCase === "elementalTuning"
        ? { removedCardId: 7, targetDice: DiceType.Cryo }
        : actionCase === "declareEnd"
          ? {}
          : actionCase === "switchActive"
            ? { characterId: 3, characterDefinitionId: 4 }
            : { skillDefinitionId: 5, targetIds: [], mainDamageTargetId: undefined }
  return {
    action: { $case: actionCase, value },
    preview: opts.preview ?? [],
    requiredCost: opts.requiredCost ?? [],
    autoSelectedDice: [],
    validity: 0,
    isFast: false,
  } as unknown as RpcAction
}

function ctxOf(opponentCharacterIds: readonly number[]): ActionMatchContext {
  return {
    gameData: {} as GameData,
    opponentCharacterIds: new Set(opponentCharacterIds),
    opponentActiveId: undefined,
    defIdByEntityId: new Map<number, number>(),
    selfHandCardDefIds: new Map<number, number>(),
  }
}

const hpOf = (entries: Array<[number, number]>) => new Map<number, number>(entries)
const demandOfEntries = (entries: Array<[DiceType, number]>) => new Map<DiceType, number>(entries)

function candidateOf(
  index: number,
  opts: {
    actionCase?: string
    value?: number
    kills?: boolean
    effectless?: boolean
    demand?: ReadonlyMap<DiceType, number>
    action?: RpcAction
    /** P3：调和候选弃的那张手牌的 defId（弃牌三优先级②③的判据） */
    discardDefId?: number
  } = {},
): SpendCandidate {
  const actionCase = opts.actionCase ?? "useSkill"
  return {
    index,
    action: opts.action ?? actionOf({ actionCase }),
    actionCase,
    demand: opts.demand ?? new Map<DiceType, number>(),
    energy: 0,
    value: opts.value ?? 0,
    kills: opts.kills ?? false,
    effectless: opts.effectless ?? false,
    ...(opts.discardDefId !== undefined ? { discardDefId: opts.discardDefId } : {}),
  }
}

function inputOf(overrides: Partial<SpendInput> & { slate: readonly SpendCandidate[] }): SpendInput {
  return {
    selfDice: [],
    selfHandDefIds: [],
    activeElement: null,
    opponentHp: new Map<number, number>(),
    treeChoiceIndex: -1,
    ...overrides,
  }
}

// ── 1. 有效价值（§4.2）─────────────────────────────────────────────────────

describe("effectiveDamage（有效伤害：按目标分次 clamp 到剩余 HP + 斩杀项）", () => {
  it("溢出 clamp：5 伤打 2 血只记 2（且该目标死亡）", () => {
    const ctx = ctxOf([100])
    const action = actionOf({ preview: [damagePreview(5, 100)] })
    // killBonus = 0 ⇒ 读到的就是纯有效伤害（没有裸求和的 5）
    expect(effectiveDamage(action, hpOf([[100, 2]]), ctx, 0)).toEqual({ value: 2, kills: true })
  })

  it("多击同目标递减：4+3 打 10 血记 7（未斩杀）；4+4+4 打 10 血记 10（累计斩杀）", () => {
    const ctx = ctxOf([100])
    const two = actionOf({ preview: [damagePreview(4, 100), damagePreview(3, 100)] })
    expect(effectiveDamage(two, hpOf([[100, 10]]), ctx, 3)).toEqual({ value: 7, kills: false })

    const three = actionOf({
      preview: [damagePreview(4, 100), damagePreview(4, 100), damagePreview(4, 100)],
    })
    // 第三击只兑现剩余的 2 ⇒ 10 有效伤害 + killBonus 3
    expect(effectiveDamage(three, hpOf([[100, 10]]), ctx, 3)).toEqual({ value: 13, kills: true })
  })

  it("斩杀加 killBonus；死后的同目标后续伤害记 0（bonus 只加一次）", () => {
    const ctx = ctxOf([100])
    const action = actionOf({ preview: [damagePreview(3, 100), damagePreview(3, 100)] })
    expect(effectiveDamage(action, hpOf([[100, 2]]), ctx, 3)).toEqual({ value: 5, kills: true })
    expect(effectiveDamage(action, hpOf([[100, 2]]), ctx, 0)).toEqual({ value: 2, kills: true })
  })

  it("preview.causeDefeated 即使伤害不足也计斩杀（0 伤也加 killBonus）", () => {
    const ctx = ctxOf([100])
    const partial = actionOf({ preview: [damagePreview(3, 100, true)] })
    expect(effectiveDamage(partial, hpOf([[100, 8]]), ctx, 3)).toEqual({ value: 6, kills: true })

    const zero = actionOf({ preview: [damagePreview(0, 100, true)] })
    expect(effectiveDamage(zero, hpOf([[100, 8]]), ctx, 3)).toEqual({ value: 3, kills: true })
  })

  it("多目标各自独立 clamp，斩杀按任一目标死亡计", () => {
    const ctx = ctxOf([100, 200])
    const action = actionOf({
      preview: [damagePreview(5, 100), damagePreview(2, 200), damagePreview(6, 200)],
    })
    // 100：5 → clamp 到 3（死）；200：2+6=8（活）⇒ 3 + 8 + killBonus 3 = 14
    expect(effectiveDamage(action, hpOf([[100, 3], [200, 10]]), ctx, 3)).toEqual({ value: 14, kills: true })
  })

  it("只算对手角色：打非对手目标的 preview 一律不计", () => {
    const ctx = ctxOf([100])
    const onlyOther = actionOf({ preview: [damagePreview(5, 200)] })
    expect(effectiveDamage(onlyOther, hpOf([[200, 10]]), ctx, 3)).toEqual({ value: 0, kills: false })

    const mixed = actionOf({ preview: [damagePreview(5, 200), damagePreview(4, 100)] })
    expect(effectiveDamage(mixed, hpOf([[100, 10], [200, 10]]), ctx, 3)).toEqual({ value: 4, kills: false })
  })

  it("无伤害 preview / 空 preview ⇒ 0", () => {
    const ctx = ctxOf([100])
    expect(effectiveDamage(actionOf({ preview: [] }), hpOf([[100, 5]]), ctx, 3)).toEqual({ value: 0, kills: false })
    expect(effectiveDamage(actionOf({}), hpOf([[100, 5]]), ctx, 3)).toEqual({ value: 0, kills: false })
  })

  it("HP 缺失 ⇒ 不 clamp（退化裸求和）且不虚增斩杀；HP ≤ 0 ⇒ 整条不计", () => {
    const ctx = ctxOf([100])
    const action = actionOf({ preview: [damagePreview(5, 100)] })
    expect(effectiveDamage(action, hpOf([]), ctx, 3)).toEqual({ value: 5, kills: false })
    expect(effectiveDamage(action, hpOf([[100, 0]]), ctx, 3)).toEqual({ value: 0, kills: false })
  })

  it("never-throw：preview 缺失 / ctx 畸形 ⇒ { 0, false }", () => {
    const ctx = ctxOf([100])
    expect(effectiveDamage({} as RpcAction, hpOf([[100, 5]]), ctx, 3)).toEqual({ value: 0, kills: false })
    expect(
      effectiveDamage(actionOf({ preview: [damagePreview(5, 100)] }), hpOf([[100, 5]]), {} as ActionMatchContext, 3),
    ).toEqual({ value: 0, kills: false })
  })
})

// ── 2. 需求与可付性 ────────────────────────────────────────────────────────

describe("demandOf（剔 ENERGY / LEGEND 的骰子需求 + 单独充能）", () => {
  it("ENERGY 累加进 energy、LEGEND 整个丢弃、同色需求累加", () => {
    const action = actionOf({
      requiredCost: [
        req(DiceType.Void, 1),
        req(DiceType.Energy, 2),
        req(DiceType.Cryo, 1),
        req(DiceType.Cryo, 1),
        req(DiceType.Legend, 1),
      ],
    })
    const { demand, energy } = demandOf(action)
    expect(energy).toBe(2)
    expect([...demand.entries()]).toEqual([[DiceType.Void, 1], [DiceType.Cryo, 2]])
    expect(demand.has(DiceType.Energy)).toBe(false)
    expect(demand.has(DiceType.Legend)).toBe(false)
  })

  it("0 费动作 ⇒ 空 demand / 0 充能", () => {
    expect(demandOf(actionOf({ actionCase: "declareEnd" }))).toEqual({
      demand: new Map<DiceType, number>(),
      energy: 0,
    })
  })

  it("never-throw：requiredCost 缺失 / 条目畸形 / count 非有限正数一律安全", () => {
    expect(demandOf({} as RpcAction)).toEqual({ demand: new Map<DiceType, number>(), energy: 0 })
    expect(demandOf({ requiredCost: undefined } as unknown as RpcAction)).toEqual({
      demand: new Map<DiceType, number>(),
      energy: 0,
    })
    const malformed = {
      requiredCost: [null, req(DiceType.Energy, Number.NaN), req(DiceType.Pyro, -1), req(DiceType.Hydro, 2)],
    } as unknown as RpcAction
    const { demand, energy } = demandOf(malformed)
    expect(energy).toBe(0)
    expect([...demand.entries()]).toEqual([[DiceType.Hydro, 2]])
  })
})

describe("payableOf（一律用 chooseDice 判整池）", () => {
  it("0 费动作可付（chooseDice 对空需求返回全 false ⇒ 必须特判）", () => {
    expect(payableOf(new Map<DiceType, number>(), [])).toBe(true)
    expect(payableOf(new Map<DiceType, number>(), [DiceType.Pyro])).toBe(true)
    expect(payableOf(demandOfEntries([[DiceType.Void, 0]]), [])).toBe(true)
  })

  it("ALIGNED 同色费：杂色池凑够才算可付（同色 + 万能）", () => {
    const demand = demandOfEntries([[DiceType.Aligned, 2]])
    expect(payableOf(demand, [DiceType.Pyro, DiceType.Pyro, DiceType.Hydro])).toBe(true)
    expect(payableOf(demand, [DiceType.Omni, DiceType.Pyro])).toBe(true)
    expect(payableOf(demand, [DiceType.Pyro, DiceType.Hydro])).toBe(false)
    expect(payableOf(demand, [DiceType.Omni])).toBe(false)
    expect(payableOf(demand, [])).toBe(false)

    // 坑的显式钉子：同样输入喂给 checkDice（= 规划器**不该**用的判据）会假阴性
    expect(checkDice(demand, [DiceType.Pyro, DiceType.Pyro, DiceType.Hydro])).toBe(false)
  })

  it("杂色 / 无色：对应色或万能，无色任意骰", () => {
    expect(payableOf(demandOfEntries([[DiceType.Pyro, 1]]), [DiceType.Hydro])).toBe(false)
    expect(payableOf(demandOfEntries([[DiceType.Pyro, 1]]), [DiceType.Omni])).toBe(true)
    expect(payableOf(demandOfEntries([[DiceType.Pyro, 1]]), [DiceType.Hydro, DiceType.Pyro])).toBe(true)
    expect(payableOf(demandOfEntries([[DiceType.Void, 2]]), [DiceType.Pyro, DiceType.Hydro])).toBe(true)
    expect(payableOf(demandOfEntries([[DiceType.Void, 2]]), [DiceType.Pyro])).toBe(false)
  })

  it("never-throw：畸形 demand / dice 一律判不可付（保守方向）", () => {
    expect(payableOf(undefined as unknown as ReadonlyMap<DiceType, number>, [DiceType.Pyro])).toBe(false)
    expect(payableOf(demandOfEntries([[DiceType.Pyro, 1]]), undefined as unknown as DiceType[])).toBe(false)
    expect(payableOf(demandOfEntries([[DiceType.Pyro, Number.NaN]]), [DiceType.Pyro])).toBe(false)
  })
})

describe("reachableAfterTunings（照引擎口径模拟调和）", () => {
  it("优先消耗最靠后的非目标元素、非万能面；总骰数不变", () => {
    const before: DiceType[] = [DiceType.Cryo, DiceType.Pyro, DiceType.Omni]
    const after = reachableAfterTunings(before, 1, DiceType.Cryo, 5)
    expect(after).toEqual([DiceType.Cryo, DiceType.Cryo, DiceType.Omni])
    expect(after).toHaveLength(before.length)
    // 不修改入参
    expect(before).toEqual([DiceType.Cryo, DiceType.Pyro, DiceType.Omni])
  })

  it("连续调和：每次吃掉一枚不同的可调面；调不够 ⇒ null", () => {
    expect(reachableAfterTunings([DiceType.Pyro, DiceType.Hydro], 2, DiceType.Cryo, 2)).toEqual([
      DiceType.Cryo,
      DiceType.Cryo,
    ])
    // 只剩目标元素与万能面 ⇒ 第 2 次找不到
    expect(reachableAfterTunings([DiceType.Cryo, DiceType.Pyro, DiceType.Omni], 2, DiceType.Cryo, 5)).toBeNull()
    expect(reachableAfterTunings([DiceType.Cryo, DiceType.Cryo], 1, DiceType.Cryo, 5)).toBeNull()
    expect(reachableAfterTunings([], 1, DiceType.Cryo, 5)).toBeNull()
  })

  it("手牌预算与畸形入参：k > handCount / 非整数 k / 非数组 ⇒ null；k = 0 ⇒ 原池", () => {
    expect(reachableAfterTunings([DiceType.Pyro, DiceType.Hydro], 3, DiceType.Cryo, 2)).toBeNull()
    expect(reachableAfterTunings([DiceType.Pyro, DiceType.Hydro], 1.5, DiceType.Cryo, 5)).toBeNull()
    expect(reachableAfterTunings(undefined as unknown as DiceType[], 1, DiceType.Cryo, 5)).toBeNull()
    expect(reachableAfterTunings([DiceType.Pyro, DiceType.Hydro], 0, DiceType.Cryo, 0)).toEqual([
      DiceType.Pyro,
      DiceType.Hydro,
    ])
  })
})

// ── 3. 选择（§3.2 四步）───────────────────────────────────────────────────

describe("planSpend — Step 3 第一条（payable_positive_value）", () => {
  it("V* > 0：取 value 最大的候选", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        slate: [
          candidateOf(0, { value: 1, demand: demandOfEntries([[DiceType.Void, 1]]) }),
          candidateOf(1, { value: 5, demand: demandOfEntries([[DiceType.Void, 1]]) }),
        ],
      }),
    )
    expect(plan).toEqual({
      choiceIndex: 1,
      reason: "payable_positive_value",
      targetIndex: 1,
      bestPayableValue: 5,
      tuningsNeeded: 0,
      handCost: 0,
      diagnostics: { payableCount: 2, slateCount: 2, excluded: { effectless: 0, unpayable: 0, zeroValue: 0 } },
    })
  })

  it("同分取 demand 骰数最少者（骰数优先于 index）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro, DiceType.Pyro],
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Void, 2]]) }),
          candidateOf(1, { value: 3, demand: demandOfEntries([[DiceType.Void, 1]]) }),
        ],
      }),
    )
    expect(plan.choiceIndex).toBe(1)
    expect(plan.bestPayableValue).toBe(3)
  })

  it("再同分取 index 升序（不是 slate 顺序）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro, DiceType.Pyro],
        slate: [
          candidateOf(9, { value: 3, demand: demandOfEntries([[DiceType.Void, 1]]) }),
          candidateOf(4, { value: 3, demand: demandOfEntries([[DiceType.Void, 1]]) }),
          candidateOf(7, { value: 3, demand: demandOfEntries([[DiceType.Void, 1]]) }),
        ],
      }),
    )
    expect(plan.choiceIndex).toBe(4)
  })

  it("不可付与 effectless 都不进 P；诊断计数如实（value 0 的可付候计入 zeroValue）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Electro, 1]]) }), // 不可付
          candidateOf(1, { value: 9, effectless: true }), // effectless
          candidateOf(2, { value: 0, demand: demandOfEntries([[DiceType.Void, 1]]) }), // 可付零值
          candidateOf(3, { value: 4, demand: demandOfEntries([[DiceType.Void, 1]]) }), // 可付正值
        ],
      }),
    )
    expect(plan.choiceIndex).toBe(3)
    expect(plan.diagnostics).toEqual({
      payableCount: 2,
      slateCount: 4,
      excluded: { effectless: 1, unpayable: 1, zeroValue: 1 },
    })
  })
})

describe("planSpend — Step 3 第二条（tuning_unlocks_target）", () => {
  /**
   * **P3 口径变更（2026-10-03，方案 §8-P3）**：调和候选必须**有一张有资格弃的手牌**
   * （② tree 未引用的牌 / ③ 手牌副本 ≥2）才会被接管——"index 最小"不再是选择依据
   * （`pickTuningCandidate` 只在**同一优先级内**按 index 升序并列打破）。
   *
   * 本块是 P1 的原有用例：除在候选上补 `discardDefId` 并用②腿（`planReferencedDefIds`
   * 里只有 22、没有 11）给出资格外，**逐字不变**。
   */
  it("用 1 次调和解锁一个现在付不起的正值技能：choiceIndex = 调和候选，targetIndex = 被解锁者", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([22]),
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) }), // 现在付不起
          candidateOf(1, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11, // P3：弃的是树未引用的 11 ⇒ ②腿有资格
          }),
        ],
        treeChoiceIndex: 1,
      }),
    )
    expect(plan).toEqual({
      choiceIndex: 1,
      reason: "tuning_unlocks_target",
      targetIndex: 0,
      bestPayableValue: 0,
      tuningsNeeded: 1,
      handCost: 1,
      diagnostics: { payableCount: 1, slateCount: 2, excluded: { effectless: 0, unpayable: 1, zeroValue: 1 } },
    })
  })

  it("需要 2 次调和才解锁 ⇒ tuningsNeeded = handCost = 2", () => {
    const slate = [
      candidateOf(0, { value: 5, demand: demandOfEntries([[DiceType.Cryo, 2]]) }),
      candidateOf(1, {
        actionCase: "elementalTuning",
        value: 0,
        demand: demandOfEntries([[DiceType.Void, 1]]),
        discardDefId: 11,
      }),
    ]
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Hydro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([22]),
        slate,
        treeChoiceIndex: 1,
      }),
    )
    expect(plan.reason).toBe("tuning_unlocks_target")
    expect(plan.tuningsNeeded).toBe(2)
    expect(plan.handCost).toBe(2)
    expect(plan.targetIndex).toBe(0)

    // K 不够（maxTunings = 1）⇒ 弃权归因落到"树选了调和"这一病态形态
    // （P3 起：树选调和 + V* == 0 + **已证明**解锁不了 ⇒ 有资格改写，但 slate 里没有
    //  declareEnd 候选 ⇒ choiceIndex 仍为 null，见下方 Step 4 的改写用例）
    const capped = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Hydro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([22]),
        slate,
        treeChoiceIndex: 1,
      }),
      { maxTunings: 1 },
    )
    expect(capped.choiceIndex).toBeNull()
    expect(capped.reason).toBe("end_unjustified")
  })

  it("同一优先级内多个调和候选 ⇒ 取 index 升序（不再是全局 index 最小，见 P3 块）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([22]), // 11 未引用 ⇒ 两个候选都在②腿上
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) }),
          candidateOf(6, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
          candidateOf(2, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
        ],
        treeChoiceIndex: 6,
      }),
    )
    expect(plan.choiceIndex).toBe(2)
    expect(plan.reason).toBe("tuning_unlocks_target")
  })

  it("activeElement === null ⇒ 不走调和臂（弃权）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11],
        activeElement: null,
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) }),
          candidateOf(1, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
        ],
        treeChoiceIndex: 1,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
  })
})

// ── 3b. P3：调和臂的弃牌三优先级 + `end_unjustified` 改写（§8-P3）───────────

describe("planSpend — P3 调和弃牌三优先级（②树未引用 ⇒ ③副本 ≥2 ⇒ 弃权）", () => {
  /** 被 1 次调和解锁的正值技能（锁定"调和臂确实解锁成功"这一前提） */
  const unlockedSkill = candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) })
  const tuningDemand = demandOfEntries([[DiceType.Void, 1]])

  it("②优先于③：小 index 的候选弃的是**树引用的**牌，大 index 的弃未引用牌 ⇒ 取后者", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        // 两张牌都有副本（都满足③）⇒ 只有②能把它们分开
        selfHandDefIds: [11, 11, 22, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([11]), // 11 是树依赖的牌、22 不是
        slate: [
          unlockedSkill,
          candidateOf(4, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
          candidateOf(9, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 22 }),
        ],
        treeChoiceIndex: 4,
      }),
    )
    expect(plan.choiceIndex).toBe(9)
    expect(plan.reason).toBe("tuning_unlocks_target")
    expect(plan.tuningsNeeded).toBe(1)
    expect(plan.handCost).toBe(1)
  })

  it("②多个并列 ⇒ index 升序（与候选在 slate 里的位置无关）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set<number>(),
        slate: [
          unlockedSkill,
          candidateOf(7, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 22 }),
          candidateOf(3, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
        ],
        treeChoiceIndex: 7,
      }),
    )
    expect(plan.choiceIndex).toBe(3)
  })

  it("②选不出（全被树引用）⇒ 走③：副本 ≥2 的那张胜出（副本 1 的落选）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22, 22], // 11 唯一、22 有副本
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([11, 22]), // 两张都被引用 ⇒ ②无候选
        slate: [
          unlockedSkill,
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
          candidateOf(8, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 22 }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBe(8)
    expect(plan.reason).toBe("tuning_unlocks_target")
    expect(plan.handCost).toBe(1)
  })

  it("②③都选不出 ⇒ **弃权、不猜**（且**不**执行 declareEnd 改写：这次调和并非\"没用\"）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22], // 两张都是唯一副本
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([11, 22]), // 两张都被树引用
        slate: [
          unlockedSkill,
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
          candidateOf(8, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 22 }),
          candidateOf(9, { actionCase: "declareEnd" }), // 有得改写也**不许**改写
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified") // 归因沿用 Step 4 口径
    // 解锁事实仍落诊断值（便于事后对账"弃牌资格"与"解锁可达性"是两件事）
    expect(plan.targetIndex).toBe(0)
    expect(plan.tuningsNeeded).toBe(1)
    expect(plan.handCost).toBe(0)
  })

  it("`discardDefId` 解析不出（undefined）⇒ ②③都不适用 ⇒ 弃权不猜", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 11],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set<number>(),
        slate: [
          unlockedSkill,
          // 实体 id → defId 映射缺失（接线层查不到）⇒ 弃的是哪张牌不可知
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: tuningDemand }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
    expect(plan.tuningsNeeded).toBe(1)
  })

  it("未提供 planReferencedDefIds ⇒ 跳过②只走③：有副本 ⇒ 接管", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22, 22],
        activeElement: DiceType.Cryo,
        // 不给 planReferencedDefIds：22 并"没有"被证明未引用，但它在手牌里有副本 ⇒ ③
        slate: [
          unlockedSkill,
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
          candidateOf(8, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 22 }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBe(8)
    expect(plan.reason).toBe("tuning_unlocks_target")
  })

  it("未提供 planReferencedDefIds ⇒ 跳过②只走③：全是唯一副本 ⇒ 弃权（不把\"未知\"当\"未引用\"）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        slate: [
          unlockedSkill,
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: tuningDemand, discardDefId: 11 }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
  })
})

describe("planSpend — P3 `end_unjustified` 的改写动作（树选调和 ⇒ declareEnd）", () => {
  it("树选调和、V* == 0、任何 k 都解锁不了、slate 里有 declareEnd ⇒ choiceIndex = declareEnd 下标", () => {
    const plan = planSpend(
      inputOf({
        // 骰池里没有可调的面（全为出战元素）⇒ 调和解锁不了任何目标
        selfDice: [DiceType.Cryo, DiceType.Cryo],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set<number>(),
        slate: [
          candidateOf(2, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
          candidateOf(5, { value: 3, demand: demandOfEntries([[DiceType.Electro, 1]]) }), // 现在与调和后都付不起
          candidateOf(7, { actionCase: "declareEnd" }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan).toEqual({
      choiceIndex: 7,
      reason: "end_unjustified",
      targetIndex: 7,
      bestPayableValue: 0,
      tuningsNeeded: 0,
      handCost: 0,
      diagnostics: { payableCount: 2, slateCount: 3, excluded: { effectless: 0, unpayable: 1, zeroValue: 2 } },
    })
  })

  it("同上但 slate 里**没有** declareEnd ⇒ choiceIndex 仍为 null（reason 仍是 end_unjustified）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Cryo, DiceType.Cryo],
        selfHandDefIds: [11],
        activeElement: DiceType.Cryo,
        slate: [
          candidateOf(2, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
  })

  it("end_justified（树选 declareEnd）**不受影响**：choiceIndex 仍为 null，不被改写成自己", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Cryo, DiceType.Cryo],
        selfHandDefIds: [11],
        activeElement: DiceType.Cryo,
        slate: [
          candidateOf(2, { actionCase: "declareEnd" }),
          candidateOf(5, { value: 3, demand: demandOfEntries([[DiceType.Electro, 1]]) }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_justified")
  })

  it("树选调和但调和臂**没跑**（activeElement === null）⇒ 不判\"没用\"⇒ 不改写", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Cryo, DiceType.Cryo],
        selfHandDefIds: [11],
        activeElement: null,
        slate: [
          candidateOf(2, {
            actionCase: "elementalTuning",
            value: 0,
            demand: demandOfEntries([[DiceType.Void, 1]]),
            discardDefId: 11,
          }),
          candidateOf(7, { actionCase: "declareEnd" }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
  })
})

describe("planSpend — Step 4 弃权归因（三态）", () => {
  it("end_justified：无正值可付动作且树选了 declareEnd", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        activeElement: DiceType.Cryo,
        slate: [
          candidateOf(3, { actionCase: "declareEnd" }),
          candidateOf(5, { value: 0, demand: demandOfEntries([[DiceType.Void, 1]]) }),
        ],
        treeChoiceIndex: 3,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_justified")
    expect(plan.bestPayableValue).toBe(0)
    expect(plan.diagnostics.payableCount).toBe(2)
  })

  it("end_unjustified：无正值可付动作、调和也解不开、树却选了 elementalTuning", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Cryo, DiceType.Cryo],
        selfHandDefIds: [11, 22],
        activeElement: DiceType.Cryo,
        slate: [
          candidateOf(2, { actionCase: "elementalTuning", value: 0, demand: demandOfEntries([[DiceType.Void, 1]]) }),
          candidateOf(5, { value: 3, demand: demandOfEntries([[DiceType.Electro, 1]]) }),
        ],
        treeChoiceIndex: 2,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_unjustified")
    expect(plan.tuningsNeeded).toBe(0)
  })

  it("abstain_no_objective：树选的是普通技能（或 treeChoiceIndex 根本不在 slate 里）", () => {
    const slate = [
      candidateOf(5, { value: 3, demand: demandOfEntries([[DiceType.Electro, 1]]) }),
      candidateOf(6, { value: 0, demand: demandOfEntries([[DiceType.Electro, 1]]) }),
    ]
    const skillChosen = planSpend(
      inputOf({ selfDice: [DiceType.Cryo], activeElement: DiceType.Cryo, slate, treeChoiceIndex: 5 }),
    )
    expect(skillChosen.choiceIndex).toBeNull()
    expect(skillChosen.reason).toBe("abstain_no_objective")

    const missing = planSpend(
      inputOf({ selfDice: [DiceType.Cryo], activeElement: DiceType.Cryo, slate, treeChoiceIndex: 99 }),
    )
    expect(missing.reason).toBe("abstain_no_objective")
  })

  it("空 slate ⇒ 弃权（abstain_no_objective）+ slateCount 0", () => {
    const plan = planSpend(inputOf({ selfDice: [DiceType.Pyro], slate: [], treeChoiceIndex: 0 }))
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("abstain_no_objective")
    expect(plan.diagnostics).toEqual({
      payableCount: 0,
      slateCount: 0,
      excluded: { effectless: 0, unpayable: 0, zeroValue: 0 },
    })
  })
})

// ── 4. 纪律：effectless / never-throw / 纯函数 ──────────────────────────────

describe("planSpend — effectless 永不入选", () => {
  it("value 最高但 effectless ⇒ 不进 P（否则会被选中）", () => {
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        slate: [
          candidateOf(0, { actionCase: "playCard", value: 9, effectless: true }),
          candidateOf(1, { actionCase: "declareEnd" }),
        ],
        treeChoiceIndex: 1,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("end_justified")
    expect(plan.diagnostics.excluded.effectless).toBe(1)
    expect(plan.bestPayableValue).toBe(0)
  })

  it("防御性：字段漏标但 action 是 willBeEffectless 的 playCard ⇒ 同样不入选", () => {
    const action = actionOf({ actionCase: "playCard", willBeEffectless: true })
    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        slate: [
          candidateOf(0, { actionCase: "playCard", value: 9, effectless: false, action }),
          candidateOf(1, { actionCase: "declareEnd" }),
        ],
        treeChoiceIndex: 1,
      }),
    )
    expect(plan.choiceIndex).toBeNull()
    expect(plan.diagnostics.excluded.effectless).toBe(1)
  })
})

describe("planSpend — never-throw", () => {
  it("缺参 / 空对象 / 空 slate / activeElement null 都不抛错", () => {
    expect(planSpend(undefined as unknown as SpendInput).reason).toBe("abstain_no_objective")
    expect(planSpend({} as SpendInput).choiceIndex).toBeNull()
    expect(
      planSpend(inputOf({ selfDice: [], slate: [], activeElement: null, treeChoiceIndex: 0 })).choiceIndex,
    ).toBeNull()
  })

  it("畸形候选（index NaN / action 缺失 / demand undefined / value undefined）不抛错", () => {
    const malformed = [
      { index: Number.NaN, actionCase: "useSkill", action: {}, demand: new Map(), energy: 0, value: 4, kills: false, effectless: false },
      null,
      { index: 1, action: undefined, actionCase: undefined, demand: undefined, energy: 0, value: undefined, kills: false, effectless: false },
    ] as unknown as SpendCandidate[]
    const plan = planSpend(inputOf({ selfDice: [DiceType.Pyro], slate: malformed, treeChoiceIndex: 0 }))
    expect(plan.choiceIndex).toBeNull()
    expect(plan.reason).toBe("abstain_no_objective")
    expect(plan.diagnostics.excluded.unpayable).toBe(3)
  })

  it("畸形 config（NaN / 负数 / null）不抛错，且回退到默认或安全值", () => {
    const slate = [
      candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) }),
      candidateOf(1, {
        actionCase: "elementalTuning",
        value: 0,
        demand: demandOfEntries([[DiceType.Void, 1]]),
        // P3：调和候选要有一张有资格弃的牌才会被接管（这里走③的副本腿：
        // 11 在手牌里出现两次）——本用例只关心 config 畸形，与弃牌选择无关。
        discardDefId: 11,
      }),
    ]
    // 正值可付（骰池里有一枚 Cryo）⇒ NaN 参数回退默认，照常接管
    const payableNow = inputOf({
      selfDice: [DiceType.Cryo, DiceType.Pyro],
      selfHandDefIds: [11],
      activeElement: DiceType.Cryo,
      slate,
      treeChoiceIndex: 1,
    })
    expect(planSpend(payableNow, { killBonus: Number.NaN, minValueForOverride: Number.NaN }).choiceIndex).toBe(0)

    // 只能靠调和解锁：null config ⇒ 默认 K = 2 ⇒ 解锁；maxTunings = -1 ⇒ 夹到 0 ⇒ 弃权
    const needsTuning = inputOf({
      selfDice: [DiceType.Pyro, DiceType.Pyro],
      selfHandDefIds: [11, 11], // 11 有副本 ⇒ ③腿有弃牌资格（P3）
      activeElement: DiceType.Cryo,
      slate,
      treeChoiceIndex: 1,
    })
    expect(planSpend(needsTuning, null as unknown as SpendConfig).reason).toBe("tuning_unlocks_target")
    expect(planSpend(needsTuning, { maxTunings: -1 }).choiceIndex).toBeNull()
    // 2026-11-09（t40 / late-play §5 两项价值扩展）：缺省值新增三个权重，
    // 取值理由见 SpendConfig 各字段注释（handFloor=1 = 只在「烧掉最后一张手牌」时计价）。
    expect(DEFAULT_SPEND_CONFIG).toEqual({
      killBonus: 3,
      maxTunings: 2,
      minValueForOverride: 1,
      handFloor: 1,
      tuningHandPenalty: 1,
      latePlayPenalty: 1,
    })
  })
})

describe("planSpend — 纯函数 / 确定性", () => {
  const frozenInput: SpendInput = Object.freeze({
    selfDice: Object.freeze([DiceType.Pyro, DiceType.Pyro]) as readonly DiceType[],
    selfHandDefIds: Object.freeze([11, 11]) as readonly number[],
    activeElement: DiceType.Cryo,
    opponentHp: Object.freeze(hpOf([[100, 5]])) as ReadonlyMap<number, number>,
    slate: Object.freeze([
      Object.freeze(candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) })),
      // P3：11 有副本（上面 selfHandDefIds 两份）⇒ ③腿有弃牌资格
      Object.freeze(candidateOf(1, {
        actionCase: "elementalTuning",
        value: 0,
        demand: demandOfEntries([[DiceType.Void, 1]]),
        discardDefId: 11,
      })),
    ]) as readonly SpendCandidate[],
    treeChoiceIndex: 1,
  })

  it("同输入两次调用结果深全等，且不共享返回对象", () => {
    const first = planSpend(frozenInput)
    const second = planSpend(frozenInput)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second.reason).toBe("tuning_unlocks_target")
  })

  it("冻结输入下不抛错、无副作用（入参逐字段不变）", () => {
    expect(() => planSpend(frozenInput)).not.toThrow()
    expect(frozenInput.selfDice).toEqual([DiceType.Pyro, DiceType.Pyro])
    expect(frozenInput.selfHandDefIds).toEqual([11, 11])
    expect(frozenInput.treeChoiceIndex).toBe(1)
    expect([...frozenInput.opponentHp.keys()]).toEqual([100])
    expect(frozenInput.slate.map((c) => c.index)).toEqual([0, 1])
  })

  it("与 effectiveDamage / demandOf 组合：value 直接来自有效伤害（含 killBonus）", () => {
    const ctx = ctxOf([100])
    const action = actionOf({
      actionCase: "useSkill",
      requiredCost: [req(DiceType.Void, 1)],
      preview: [damagePreview(5, 100)],
    })
    const { value, kills } = effectiveDamage(action, hpOf([[100, 2]]), ctx, DEFAULT_SPEND_KILL_BONUS)
    const { demand, energy } = demandOf(action)
    expect(value).toBe(5) // 2 有效伤害 + 3 killBonus
    expect(kills).toBe(true)
    expect(energy).toBe(0)

    const plan = planSpend(
      inputOf({
        selfDice: [DiceType.Pyro],
        slate: [
          {
            index: 0,
            action,
            actionCase: "useSkill",
            demand,
            energy,
            value,
            kills,
            effectless: false,
          },
        ],
      }),
    )
    expect(plan.choiceIndex).toBe(0)
    expect(plan.bestPayableValue).toBe(5)
    expect(plan.reason).toBe("payable_positive_value")
  })
})

describe("late-play §5 两项价值扩展（t40 / D2）", () => {
  /** A 类：0 值 playCard（引擎认为有效果、但本回合 0 有效伤害） */
  const zeroPlayCard = (index: number, demand: Array<[DiceType, number]> = []) =>
    candidateOf(index, { actionCase: "playCard", value: 0, demand: demandOfEntries(demand) })
  const declareEnd = (index: number) => candidateOf(index, { actionCase: "declareEnd", value: 0, demand: demandOfEntries([]) })

  describe("A 类本回合收益项（latePlayPenalty）", () => {
    it("minValueForOverride = 0 时，0 值 playCard 记负值 ⇒ declareEnd 胜出（§5 的排序语义）", () => {
      const plan = planSpend(
        inputOf({
          selfDice: [DiceType.Pyro],
          selfHandDefIds: [],
          activeElement: DiceType.Pyro,
          slate: [zeroPlayCard(0), declareEnd(1)],
          treeChoiceIndex: 1,
        }),
        { minValueForOverride: 0 },
      )
      expect(plan.choiceIndex).toBe(1)
      expect(plan.reason).toBe("payable_positive_value")
      // 诊断如实计数：被记负值的可付 playCard 有 1 个
      expect(plan.diagnostics.latePlay?.zeroValuePlayCards).toBe(1)
    })

    it("显式 latePlayPenalty = 0（持续物豁免通道）⇒ 0 值 playCard 按原值 0 参与并列打破", () => {
      const plan = planSpend(
        inputOf({
          selfDice: [DiceType.Pyro],
          selfHandDefIds: [],
          activeElement: DiceType.Pyro,
          slate: [zeroPlayCard(0), declareEnd(1)],
          treeChoiceIndex: 1,
        }),
        { minValueForOverride: 0, latePlayPenalty: 0 },
      )
      // 两者都是 0 值、需求骰数都是 0 ⇒ 并列打破取 index 最小者（playCard 下标 0）
      expect(plan.choiceIndex).toBe(0)
    })

    it("缺省阈值 1 下行为不变：0 值 playCard 本来就不入选（与本项无关）", () => {
      const plan = planSpend(
        inputOf({
          selfDice: [DiceType.Pyro],
          selfHandDefIds: [],
          activeElement: DiceType.Pyro,
          slate: [zeroPlayCard(0), declareEnd(1)],
          treeChoiceIndex: 1,
        }),
      )
      expect(plan.choiceIndex).toBeNull()
      expect(plan.reason).toBe("end_justified")
    })
  })

  describe("调和机会成本项（handFloor / tuningHandPenalty）", () => {
    /** 手牌低 + 未付得起的正值技能 + 可弃的手牌 ⇒ 基准场景 */
    const scenario = (selfHandDefIds: number[]) =>
      inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds,
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set([22]),
        slate: [
          candidateOf(0, { value: 3, demand: demandOfEntries([[DiceType.Cryo, 1]]) }),
          candidateOf(1, { actionCase: "elementalTuning", value: 0, demand: demandOfEntries([[DiceType.Void, 1]]), discardDefId: 11 }),
          declareEnd(2),
        ],
        treeChoiceIndex: 1,
      })

    it("手牌 2 张、调和 1 张后仍剩 1 张（≥ 地板）⇒ 不罚，调和照常接管", () => {
      const plan = planSpend(scenario([11, 22]))
      expect(plan.reason).toBe("tuning_unlocks_target")
      expect(plan.choiceIndex).toBe(1)
      expect(plan.diagnostics.latePlay?.tuningHandPenalty ?? 0).toBe(0)
    })

    it("烧掉最后一张手牌（手牌 1 张、k = 1 ⇒ 归零）⇒ 施加 1 点收益门槛", () => {
      // 手牌只有 1 张、k = 1 ⇒ 调和后手牌 0 < handFloor(1) ⇒ 触发机会成本
      const plan = planSpend(scenario([11]))
      // 解锁值 3 − 门槛 1 = 2 ≥ minValueForOverride(1) ⇒ 仍然值得，但诊断记下门槛
      expect(plan.reason).toBe("tuning_unlocks_target")
      expect(plan.diagnostics.latePlay?.tuningHandPenalty).toBe(1)
    })

    it("门槛清不过（解锁值仅 1 点）⇒ 按「解锁不成立」处理，改走 declareEnd 改写", () => {
      const input = inputOf({
        selfDice: [DiceType.Pyro, DiceType.Pyro],
        selfHandDefIds: [11],
        activeElement: DiceType.Cryo,
        planReferencedDefIds: new Set(),
        slate: [
          candidateOf(0, { value: 1, demand: demandOfEntries([[DiceType.Cryo, 1]]) }),
          candidateOf(1, { actionCase: "elementalTuning", value: 0, demand: demandOfEntries([[DiceType.Void, 1]]), discardDefId: 11 }),
          declareEnd(2),
        ],
        treeChoiceIndex: 1,
      })
      const withCost = planSpend(input)
      expect(withCost.reason).toBe("end_unjustified")
      expect(withCost.choiceIndex).toBe(2)
      // 关掉机会成本 ⇒ 同一条调和重新变得值得（证明是这一项在起作用，不是别处）
      const withoutCost = planSpend(input, { tuningHandPenalty: 0 })
      expect(withoutCost.reason).toBe("tuning_unlocks_target")
      expect(withoutCost.choiceIndex).toBe(1)
    })

    it("没有未付得起的正值需求 ⇒ 不罚（机会成本的前提②不成立）", () => {
      const plan = planSpend(
        inputOf({
          selfDice: [DiceType.Pyro, DiceType.Pyro],
          selfHandDefIds: [11],
          activeElement: DiceType.Cryo,
          planReferencedDefIds: new Set(),
          slate: [
            candidateOf(1, { actionCase: "elementalTuning", value: 0, demand: demandOfEntries([[DiceType.Void, 1]]), discardDefId: 11 }),
          ],
          treeChoiceIndex: 1,
        }),
      )
      expect(plan.diagnostics.latePlay?.tuningHandPenalty ?? 0).toBe(0)
    })
  })
})
