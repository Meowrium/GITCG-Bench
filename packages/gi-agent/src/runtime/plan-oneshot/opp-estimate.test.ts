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
import { PbEntityArea } from "@gi-tcg/typings"
import {
  computeOpponentEstimate,
  OpponentEstimateTracker,
  type EstimateCardCategory,
  type OpponentEstimateSnapshot,
} from "./opp-estimate.js"
import { probHoldAtLeastOne } from "./dice-prior.js"
import type { KeyResponseCardDefinitionIds } from "../../learning/rl/static-priors.js"

// ── 测试夹具：10 张牌的小牌表（真实分类器无关，全部走注入 deps）──────────
// 1=事件×2, 2=装备×2, 3=支援×2, 4=料理×1, 5=共鸣×1, 6=事件×2（回应 heal）, 7=回应 swap×2
const DECK = new Map<number, number>([
  [1, 2], [2, 2], [3, 2], [4, 1], [5, 1], [6, 2], [7, 2],
])
const CLASSIFY = (id: number): EstimateCardCategory | null => {
  switch (id) {
    case 1: case 6: return "event"
    case 2: return "equipment"
    case 3: return "support"
    case 4: return "food"
    case 5: return "resonance"
    case 7: return "event"
    default: return null
  }
}
const KEY_RESPONSE: KeyResponseCardDefinitionIds = {
  healCards: [6, 100],
  diceFixCards: [101],
  swapCards: [7],
  burstEnableCards: [102],
}

function estimate(revealed: ReadonlyMap<number, number>, hand: number, pile: number): OpponentEstimateSnapshot {
  return computeOpponentEstimate({
    deckCards: DECK,
    revealedCopies: revealed,
    handCount: hand,
    pileCount: pile,
    classify: CLASSIFY,
    keyResponse: KEY_RESPONSE,
  })
}

describe("opp-estimate: computeOpponentEstimate（牌表精确口径）", () => {
  it("开局无揭示：remaining = 牌表实际构成（非硬编码配比）", () => {
    const s = estimate(new Map(), 5, 7) // 12 张牌的小牌表，手5堆7
    expect(s.remaining).toEqual({ event: 6, equipment: 2, support: 2, food: 1, resonance: 1 })
    expect(s.revealed).toBe(0)
    expect(s.unseen).toBe(12)
    expect(s.remainingCopies.get(6)).toBe(2)
  })

  it("揭示逐副本扣减：同一 defId 打两张扣两张", () => {
    const s = estimate(new Map([[3, 1], [6, 2]]), 4, 5)
    expect(s.remaining.support).toBe(1) // 2 - 1
    expect(s.remaining.event).toBe(4) // 1×2 + 6×0 + 7×2 = 4（6 的两张都打出）
    expect(s.revealed).toBe(3)
    expect(s.remainingCopies.get(6)).toBe(0)
  })

  it("揭示超过携带数 clamp 到 0（异常流入不爆炸）", () => {
    const s = estimate(new Map([[4, 5]]), 3, 3)
    expect(s.remaining.food).toBe(0)
    expect(s.revealed).toBe(5)
  })

  it("回应桶 = 全局回应组 ∩ 牌表剩余：牌表没有该类回应牌时桶值 = 0", () => {
    const s = estimate(new Map(), 5, 7)
    // heal: 6 在牌表（k=2）→ P = 1 − C(10,5)/C(12,5)；diceFix: 101 不在牌表 → 0
    expect(s.response.heal).toBeCloseTo(Math.round(probHoldAtLeastOne(12, 5, 2) * 1000) / 1000, 6)
    expect(s.response.diceFix).toBe(0)
    expect(s.response.swap).toBeCloseTo(Math.round(probHoldAtLeastOne(12, 5, 2) * 1000) / 1000, 6)
    expect(s.response.burst).toBe(0)
  })

  it("回应桶随揭示归零：桶内牌全部打出后 P = 0（真值，不再是全局池近似）", () => {
    const s = estimate(new Map([[6, 2]]), 4, 6)
    expect(s.response.heal).toBe(0)
    expect(s.response.swap).toBeGreaterThan(0)
  })

  it("桶值取桶内逐卡 max（k 不同 ⇒ 取大者）", () => {
    // heal 桶 = [6(k=2), 100(不在牌表)]；若 6 被打出一张 k=1
    const s = estimate(new Map([[6, 1]]), 5, 7)
    expect(s.response.heal).toBeCloseTo(Math.round(probHoldAtLeastOne(12, 5, 1) * 1000) / 1000, 6)
  })

  it("手牌为 0 ⇒ 所有桶 = 0", () => {
    const s = estimate(new Map(), 0, 12)
    expect(s.response.heal).toBe(0)
    expect(s.response.swap).toBe(0)
  })
})

// ── 跟踪器：mutation 流 → 揭示计数 ──────────────────────────────────────

function removeFromHand(who: number, defId: number) {
  return ({
    mutation: {
      $case: "removeEntity" as const,
      value: { who, where: PbEntityArea.HAND, entity: { definitionId: defId }, reason: 1 },
    },
  }) as never
}
function moveFromHand(fromWho: number, defId: number) {
  return ({
    mutation: {
      $case: "moveEntity" as const,
      value: {
        fromWho, fromWhere: PbEntityArea.HAND, toWho: fromWho, toWhere: PbEntityArea.SUPPORT,
        entity: { definitionId: defId }, reason: 7,
      },
    },
  }) as never
}
function drawToHand(who: number) {
  // 抽牌：PILE→HAND 且 defId 脱敏为 0
  return ({
    mutation: {
      $case: "moveEntity" as const,
      value: {
        fromWho: who, fromWhere: PbEntityArea.PILE, toWho: who, toWhere: PbEntityArea.HAND,
        entity: { definitionId: 0 }, reason: 2,
      },
    },
  }) as never
}

describe("opp-estimate: OpponentEstimateTracker 揭示跟踪", () => {
  it("removeEntity(对手,HAND,defId>0) 计揭示；逐副本", () => {
    const t = new OpponentEstimateTracker(DECK, { classify: CLASSIFY, keyResponse: KEY_RESPONSE })
    t.track([removeFromHand(1, 6)], 1)
    t.track([removeFromHand(1, 6), moveFromHand(1, 3)], 1)
    const s = t.snapshot(4, 6)
    expect(s.revealed).toBe(3)
    expect(s.remaining.event).toBe(4) // 6 两张打出：6 − 2 = 4
    expect(s.remaining.support).toBe(1)
  })

  it("牌表外 defId（技能生成物）不计", () => {
    const t = new OpponentEstimateTracker(DECK, { classify: CLASSIFY, keyResponse: KEY_RESPONSE })
    t.track([removeFromHand(1, 114031)], 1)
    expect(t.snapshot(5, 7).revealed).toBe(0)
  })

  it("己方动作与 defId=0（调和/抽牌脱敏）不计", () => {
    const t = new OpponentEstimateTracker(DECK, { classify: CLASSIFY, keyResponse: KEY_RESPONSE })
    t.track([removeFromHand(0, 6), removeFromHand(1, 0), drawToHand(1)], 1)
    expect(t.snapshot(5, 7).revealed).toBe(0)
  })

  it("畸形输入 never-throw", () => {
    const t = new OpponentEstimateTracker(DECK, { classify: CLASSIFY, keyResponse: KEY_RESPONSE })
    expect(() => t.track(undefined, 1)).not.toThrow()
    expect(() => t.track([{ mutation: undefined } as never, { mutation: { $case: "damage", value: {} } } as never], 1)).not.toThrow()
    expect(t.snapshot(5, 7).revealed).toBe(0)
  })

  it("holdP：牌表外 undefined；揭示后概率按剩余副本下降", () => {
    const t = new OpponentEstimateTracker(DECK, { classify: CLASSIFY, keyResponse: KEY_RESPONSE })
    const p0 = t.holdP(6, 5, 7)!
    expect(p0).toBeCloseTo(Math.round(probHoldAtLeastOne(12, 5, 2) * 1000) / 1000, 6)
    t.track([removeFromHand(1, 6)], 1)
    const p1 = t.holdP(6, 5, 7)!
    expect(p1).toBeCloseTo(Math.round(probHoldAtLeastOne(12, 5, 1) * 1000) / 1000, 6)
    expect(p1).toBeLessThan(p0)
    expect(t.holdP(999, 5, 7)).toBeUndefined()
  })
})

describe("opp-estimate: 真实数据回归（static-priors 分类器 + 回应组）", () => {
  it("水早牌表（v4.8.0）：构成与审计基准一致", () => {
    // 水早 30 张（FZDhyUA... decode 结果，见 output/hidden-estimate-ab-v48-20261004/REPORT.md §4.1）
    const shuizao = new Map<number, number>()
    for (const id of [222031, 311303, 311303, 312004, 312018, 312018, 312021, 312021, 312025,
      321013, 321013, 322003, 322003, 322008, 322008, 322016, 322016, 323001, 323005,
      330001, 332004, 332004, 332006, 332024, 332024, 332025, 332025, 332032, 332032, 333003]) {
      shuizao.set(id, (shuizao.get(id) ?? 0) + 1)
    }
    const s = computeOpponentEstimate({
      deckCards: shuizao, revealedCopies: new Map(), handCount: 5, pileCount: 25,
    })
    // 与 classify-v48-decks 实测一致：event 10 / equipment 9 / support 10 / food 1 / resonance 0
    expect(s.remaining).toEqual({ event: 10, equipment: 9, support: 10, food: 1, resonance: 0 })
    // 水早无 diceFix/burst 回应牌 ⇒ 桶 = 0；heal 仅 333003（k=1）；swap 有 4 张（k=2）
    expect(s.response.diceFix).toBe(0)
    expect(s.response.burst).toBe(0)
    expect(s.response.heal).toBeCloseTo(Math.round(probHoldAtLeastOne(30, 5, 1) * 1000) / 1000, 6)
    expect(s.response.swap).toBeCloseTo(Math.round(probHoldAtLeastOne(30, 5, 2) * 1000) / 1000, 6)
    // 四桶不再恒共线（修复缺陷④）
    expect(s.response.heal).not.toBe(s.response.swap)
  })
})
