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
 * opp.estimate.* 字段：对手手牌隐藏信息估计（hidden-info-estimator 的
 * plan-oneshot 决策树管线实装；组件归属裁定见
 * output/hidden-estimate-ab-20261004/REPORT.md §5 勘误）。
 *
 * 与 learning/rl/hidden-info-estimator.ts（RL 观测导出版）的差异——
 * 四处按 2026-10-04 审计缺陷清单修正（_analysis/SUMMARY.md）：
 * ① 类别先验 = **按对手明牌表逐张分类扣减**（弃用硬编码 TYPICAL_TYPE_RATIO）；
 * ② 揭示计数**逐副本**（弃用 Set 去重口径，第二张副本被打出会再次扣减）；
 * ③ 揭示跟踪**只计牌表内 defId**（技能生成物如刻晴雷楔 114031 不再误计）；
 * ④ 回应牌桶 = 全局回应牌组 **∩ 对手牌表剩余副本**（弃用全局卡池 ⇒
 *    四桶不再恒共线，且「对手牌表没有该类回应牌」时桶值 = 0 是真值）。
 *
 * 语义纪律（写进 field-reference 的同一口径）：
 * - 赛前明牌表赛制：对手 30 张牌表公开（batch-runner 注入 opponentDeckCards）。
 * - 揭示 = 对手从手牌**公开**打出/装备/放置的牌（引擎 exposeMutation 对
 *   旁观玩家暴露真实 defId）；**调和弃牌、爆牌溢出、起手换牌的内容物理不可见**
 *   （defId 恒 0），故 remaining 是「未被公开见证的牌表剩余」的上界口径——
 *   对手暗中弃掉的牌不会被扣减，估计向「对手仍可能持有」方向偏。
 * - 概率字段 = 超几何 P(手牌 h 张中持有 ≥1 张 | 未见池 U = h + 牌库剩余，
 *   该卡剩余 k 张) = 1 − C(U−k,h)/C(U,h)（dice-prior.ts probHoldAtLeastOne，
 *   与 opp.hand.hasCardP 同公式，区别仅在 k 随揭示扣减）。
 * - 数据不可得（未注入对手牌表 / 静态回放无跟踪状态）一律 undefined
 *   （条件恒假），与 fields.ts 的未知字段惯例一致；绝不抛错。
 */

import type { Notification } from "@gi-tcg/typings"
import { PbEntityArea } from "@gi-tcg/typings"
import { probHoldAtLeastOne } from "./dice-prior.js"
import {
  buildKeyResponseCardDefinitionIds,
  classifyCardCategoryFromStaticPriors,
  type KeyResponseCardDefinitionIds,
} from "../../learning/rl/static-priors.js"

export type EstimateCardCategory = "event" | "equipment" | "support" | "food" | "resonance"

export const ESTIMATE_CATEGORIES: readonly EstimateCardCategory[] = [
  "event", "equipment", "support", "food", "resonance",
]

export type ResponseBucketName = "heal" | "diceFix" | "swap" | "burst"

export const RESPONSE_BUCKETS: readonly ResponseBucketName[] = ["heal", "diceFix", "swap", "burst"]

/** opp.estimate.* 字段的求值快照（decision 时刻现算，纯数据） */
export interface OpponentEstimateSnapshot {
  /** 未见证池（对手手牌+牌库合计）中各类别剩余张数（牌表精确扣减口径） */
  remaining: Record<EstimateCardCategory, number>
  /** 四类关键回应牌「对手手牌至少持有一张」的概率（0..1，千分位取整） */
  response: Record<ResponseBucketName, number>
  /** 对手已公开揭示的牌表卡副本总数 */
  revealed: number
  /** 未见证池大小 = 对手手牌数 + 牌库剩余 */
  unseen: number
  /**
   * 逐 defId 剩余副本（deckCopies − revealed，clamp 0）——`opp.estimate.holdP.<defId>`
   * 的求值底数。**只进求值上下文，不进 trace 快照**（trace 落 compact 形态）。
   */
  remainingCopies: ReadonlyMap<number, number>
}

/** 纯函数内核（单测直接驱动；tracker 只是它的有状态封装） */
export function computeOpponentEstimate(args: {
  deckCards: ReadonlyMap<number, number>
  revealedCopies: ReadonlyMap<number, number>
  handCount: number
  pileCount: number
  classify?: (defId: number) => EstimateCardCategory | null
  keyResponse?: KeyResponseCardDefinitionIds
}): OpponentEstimateSnapshot {
  const classify = args.classify ?? classifyCardCategoryFromStaticPriors
  const keyResponse = args.keyResponse ?? buildKeyResponseCardDefinitionIds()
  const remaining: Record<EstimateCardCategory, number> = {
    event: 0, equipment: 0, support: 0, food: 0, resonance: 0,
  }
  const remainingCopies = new Map<number, number>()
  let revealedTotal = 0
  for (const [defId, copies] of args.deckCards) {
    const revealed = args.revealedCopies.get(defId) ?? 0
    revealedTotal += revealed
    const left = Math.max(0, copies - revealed)
    remainingCopies.set(defId, left)
    const cat = classify(defId)
    if (cat !== null) remaining[cat] += left
  }
  const unseen = args.handCount + args.pileCount
  const bucketOf = (cards: readonly number[]): number => {
    let best = 0
    for (const defId of cards) {
      const k = remainingCopies.get(defId) ?? 0 // ∩ 牌表剩余副本（不在牌表 = 0）
      if (k <= 0) continue
      const p = probHoldAtLeastOne(unseen, args.handCount, k)
      if (p > best) best = p
    }
    return Math.round(best * 1000) / 1000
  }
  return {
    remaining,
    response: {
      heal: bucketOf(keyResponse.healCards),
      diceFix: bucketOf(keyResponse.diceFixCards),
      swap: bucketOf(keyResponse.swapCards),
      burst: bucketOf(keyResponse.burstEnableCards),
    },
    revealed: revealedTotal,
    unseen,
    remainingCopies,
  }
}

/** Pb mutation 信封的最小结构（与 Notification["mutation"] 元素兼容的 duck type） */
type MutationEnvelope = NonNullable<Notification["mutation"]>[number]

/**
 * 对手揭示跟踪器：每局一个实例，由 PlanPlayerIO 在 notify() 里喂 mutation 流。
 *
 * 只认两条揭示通道（与 learning/rl/self-play-recorder.ts 同一判定，另加
 * 牌表成员过滤）：
 * - removeEntity(who=对手, where=HAND, defId>0)：事件/料理等从手牌打出结算；
 * - moveEntity(fromWho=对手, fromWhere=HAND, defId>0)：装备/支援从手牌落到场上。
 * 调和/爆牌/起手换牌经 exposeMutation 脱敏为 defId=0，天然不计（见头注口径）。
 */
export class OpponentEstimateTracker {
  private readonly revealedCopies = new Map<number, number>()

  constructor(
    private readonly deckCards: ReadonlyMap<number, number>,
    private readonly deps?: {
      classify?: (defId: number) => EstimateCardCategory | null
      keyResponse?: KeyResponseCardDefinitionIds
    },
  ) {}

  copy(): OpponentEstimateTracker {
    const copy = new OpponentEstimateTracker(this.deckCards, this.deps)
    for (const [id, n] of this.revealedCopies) copy.revealedCopies.set(id, n)
    return copy
  }

  /** 对手座位号（0|1）由调用方按本局席位传入 */
  track(mutations: readonly MutationEnvelope[] | undefined, opponentSeat: 0 | 1): void {
    if (!mutations || mutations.length === 0) return
    try {
      for (const em of mutations) {
        const m = em?.mutation
        if (!m) continue
        if (m.$case === "removeEntity") {
          const v = m.value
          if (v.who === opponentSeat && v.where === PbEntityArea.HAND && v.entity && v.entity.definitionId > 0) {
            this.markRevealed(v.entity.definitionId)
          }
        } else if (m.$case === "moveEntity") {
          const v = m.value
          if (
            v.fromWho === opponentSeat && v.fromWhere === PbEntityArea.HAND &&
            v.entity && v.entity.definitionId > 0
          ) {
            this.markRevealed(v.entity.definitionId)
          }
        }
      }
    } catch {
      // never-throw：估计是旁路读数，失败不得影响决策与确定性
    }
  }

  private markRevealed(defId: number): void {
    if (!this.deckCards.has(defId)) return // ③ 牌表外 defId（技能生成物等）不计
    this.revealedCopies.set(defId, (this.revealedCopies.get(defId) ?? 0) + 1)
  }

  /** 决策时刻快照（h/pile 均玩家视角可见量） */
  snapshot(handCount: number, pileCount: number): OpponentEstimateSnapshot {
    return computeOpponentEstimate({
      deckCards: this.deckCards,
      revealedCopies: this.revealedCopies,
      handCount,
      pileCount,
      classify: this.deps?.classify,
      keyResponse: this.deps?.keyResponse,
    })
  }

  /** `opp.estimate.holdP.<defId>`：该卡剩余副本口径的手牌持有概率；不在牌表 = undefined */
  holdP(defId: number, handCount: number, pileCount: number): number | undefined {
    const copies = this.deckCards.get(defId)
    if (copies === undefined) return undefined
    const left = Math.max(0, copies - (this.revealedCopies.get(defId) ?? 0))
    const p = probHoldAtLeastOne(handCount + pileCount, handCount, left)
    return Math.round(p * 1000) / 1000
  }
}

/** trace 落盘的 compact 形态（剥掉 remainingCopies 映射；消费侧按可选键处理） */
export function compactEstimateSnapshot(
  s: OpponentEstimateSnapshot,
): Omit<OpponentEstimateSnapshot, "remainingCopies"> {
  const { remainingCopies: _drop, ...rest } = s
  return rest
}

