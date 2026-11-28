// Copyright (C) 2026 Meowrium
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

import { expect, test } from "vitest"
import type { OpponentHiddenEstimateV1 } from "@gi-tcg/ml/contracts"
import {
  batchCardProbabilities,
  buildEnhancedHiddenEstimate,
  cardInHandProbabilityUpperBound,
  classifyCardCategory,
  type OpponentDeckProfile,
} from "./hidden-info-estimator.js"

function makeProfile(overrides: Partial<OpponentDeckProfile> = {}): OpponentDeckProfile {
  return {
    initialDeckSize: 30,
    revealedDefinitionIds: [],
    handCount: 4,
    pileCount: 16,
    maxCopiesPerCard: 2,
    ...overrides,
  }
}

test("cardInHandProbabilityUpperBound matches hypergeometric upper bound", () => {
  // N = 20, h = 4, k = 2:
  // P(手中无此卡) = C(18,4)/C(20,4) = (18·17·16·15)/(20·19·18·17) = 3060/4845 ≈ 0.6316
  // P(至少一张) ≈ 0.3684
  const p = cardInHandProbabilityUpperBound(makeProfile(), 331801)
  expect(p).toBeCloseTo(1 - 3060 / 4845, 4)
})

test("cardInHandProbabilityUpperBound returns 0 when all copies revealed", () => {
  const profile = makeProfile({ revealedDefinitionIds: [331801, 331801] })
  expect(cardInHandProbabilityUpperBound(profile, 331801)).toBe(0)
})

test("cardInHandProbabilityUpperBound reduces remaining copies by revealed count", () => {
  // 已打出 1 张 ⇒ k = 1：P = 1 - C(19,4)/C(20,4) = 1 - 3876/4845 = 0.2
  const profile = makeProfile({ revealedDefinitionIds: [331801] })
  expect(cardInHandProbabilityUpperBound(profile, 331801)).toBeCloseTo(0.2, 4)
})

test("cardInHandProbabilityUpperBound is 1 when hand exceeds non-target cards", () => {
  // N = 3, k = 2, h = 2 ⇒ h > N - k = 1 ⇒ 必有
  const profile = makeProfile({ pileCount: 1, handCount: 2 })
  expect(cardInHandProbabilityUpperBound(profile, 331801)).toBe(1)
})

test("cardInHandProbabilityUpperBound is 0 with empty hand", () => {
  const profile = makeProfile({ handCount: 0 })
  expect(cardInHandProbabilityUpperBound(profile, 331801)).toBe(0)
})

test("batchCardProbabilities maps every requested id", () => {
  const result = batchCardProbabilities(makeProfile(), [331801, 332001])
  expect(result.size).toBe(2)
  expect(result.get(331801)).toBeCloseTo(1 - 3060 / 4845, 4)
})

test("classifyCardCategory follows @gi-tcg/data id prefixes", () => {
  expect(classifyCardCategory(311501)).toBe("equipment") // 31xxxx 装备
  expect(classifyCardCategory(312001)).toBe("equipment")
  expect(classifyCardCategory(321101)).toBe("support") // 32xxxx 支援
  expect(classifyCardCategory(331801)).toBe("event") // 33xxxx 事件
  expect(classifyCardCategory(333001)).toBe("event")
})

function makeBaseEstimate(): OpponentHiddenEstimateV1 {
  return {
    hidden_hand_count: 4,
    remaining_deck_count: 16,
    known_revealed_definition_ids: [],
    expected_type_counts: { event: 0, equipment: 0, support: 0, food: 0, resonance: 0 },
    expected_response_buckets: {
      heal_like: 0,
      dice_fix_like: 0,
      swap_like: 0,
      burst_enable_like: 0,
    },
  }
}

test("buildEnhancedHiddenEstimate fills expected_type_counts from typical ratio minus revealed", () => {
  const estimate = buildEnhancedHiddenEstimate(
    makeBaseEstimate(),
    makeProfile({ revealedDefinitionIds: [311501, 321101] }),
  )
  // typical: event 10 / equipment 8 / support 6 / food 4 / resonance 2
  // revealed: 1 equipment + 1 support
  expect(estimate.expected_type_counts).toEqual({
    event: 10,
    equipment: 7,
    support: 5,
    food: 4,
    resonance: 2,
  })
  expect(estimate.remaining_deck_count).toBe(16)
})

test("buildEnhancedHiddenEstimate supports injected data-driven classifier", () => {
  const estimate = buildEnhancedHiddenEstimate(
    makeBaseEstimate(),
    makeProfile({ revealedDefinitionIds: [999001, 999002] }),
    undefined,
    // 注入分类器：999001 → food，其余 → event
    (id) => (id === 999001 ? "food" : "event"),
  )
  expect(estimate.expected_type_counts.food).toBe(3) // 4 − 1
  expect(estimate.expected_type_counts.event).toBe(9) // 10 − 1
})

test("buildEnhancedHiddenEstimate fills response buckets with per-card max upper bound", () => {
  const estimate = buildEnhancedHiddenEstimate(
    makeBaseEstimate(),
    makeProfile(),
    {
      healCards: [333003], // 莲花酥
      diceFixCards: [],
      swapCards: [331801, 331802],
      burstEnableCards: [331901],
    },
  )
  const expected = cardInHandProbabilityUpperBound(makeProfile(), 333003)
  expect(estimate.expected_response_buckets.heal_like).toBeCloseTo(expected, 6)
  expect(estimate.expected_response_buckets.dice_fix_like).toBe(0) // 空列表
  expect(estimate.expected_response_buckets.swap_like).toBeCloseTo(expected, 6)
  expect(estimate.expected_response_buckets.burst_enable_like).toBeCloseTo(expected, 6)
})

test("buildEnhancedHiddenEstimate zeroes type counts when no cards remain", () => {
  const estimate = buildEnhancedHiddenEstimate(
    makeBaseEstimate(),
    makeProfile({ pileCount: 0, handCount: 0, revealedDefinitionIds: [311501] }),
  )
  expect(estimate.expected_type_counts).toEqual({
    event: 0,
    equipment: 0,
    support: 0,
    food: 0,
    resonance: 0,
  })
})
