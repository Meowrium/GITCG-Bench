import { expect, test } from "vitest"
import { buildObservationV1FromVisibleState } from "./observation-exporter.js"
import { createVisibleStateFixture } from "./test-fixtures.js"

test("buildObservationV1FromVisibleState keeps self hand visible and hides opponent cards in policy_public", () => {
  const observation = buildObservationV1FromVisibleState(createVisibleStateFixture(), 0, {
    gameId: "game-1",
    episodeId: "episode-1",
    decisionPointId: "dp-1",
    actorWho: 0,
    viewKind: "policy_public",
    knownOpponentDeckDefinitionIds: Array.from({ length: 30 }, (_, index) => 8000 + index),
    knownOpponentRevealedDefinitionIds: [333021, 333022],
  })

  expect(observation.source.view_kind).toBe("policy_public")
  expect(observation.self.hand.visible_cards).toHaveLength(1)
  expect(observation.opponent.hand.visible_cards).toHaveLength(0)
  expect(observation.hidden_estimate?.hidden_hand_count).toBe(2)
  expect(observation.hidden_estimate?.remaining_deck_count).toBe(26)
  expect(observation.derived.self_resource_score).toBeGreaterThan(
    observation.derived.opp_resource_score,
  )
})

test("buildObservationV1FromVisibleState fills hidden_estimate via estimator by default (§18.3 P3)", () => {
  const observation = buildObservationV1FromVisibleState(createVisibleStateFixture(), 0, {
    gameId: "game-1",
    episodeId: "episode-1",
    decisionPointId: "dp-1",
    actorWho: 0,
    viewKind: "policy_public",
    knownOpponentDeckDefinitionIds: Array.from({ length: 30 }, (_, index) => 8000 + index),
    knownOpponentRevealedDefinitionIds: [333021, 333022],
  })

  const estimate = observation.hidden_estimate
  expect(estimate).not.toBeNull()
  // 两张已揭示卡均为料理牌（333021/333022 鲜味迷汤）：typical food 4 − 2 = 2
  expect(estimate?.expected_type_counts.event).toBe(10)
  expect(estimate?.expected_type_counts.equipment).toBe(8)
  expect(estimate?.expected_type_counts.support).toBe(6)
  expect(estimate?.expected_type_counts.food).toBe(2)
  expect(estimate?.expected_type_counts.resonance).toBe(2)
  // N = pile(1) + hand(2) = 3, h = 2, k = 2 ⇒ P(至少一张关键回应牌) 上界 = 1
  expect(estimate?.expected_response_buckets.heal_like).toBe(1)
  expect(estimate?.expected_response_buckets.dice_fix_like).toBe(1)
  expect(estimate?.expected_response_buckets.swap_like).toBe(1)
  expect(estimate?.expected_response_buckets.burst_enable_like).toBe(1)
})

test("buildObservationV1FromVisibleState placeholder mode keeps legacy zero buckets (A/B control arm)", () => {
  const observation = buildObservationV1FromVisibleState(createVisibleStateFixture(), 0, {
    gameId: "game-1",
    episodeId: "episode-1",
    decisionPointId: "dp-1",
    actorWho: 0,
    viewKind: "policy_public",
    hiddenEstimateMode: "placeholder",
    knownOpponentDeckDefinitionIds: Array.from({ length: 30 }, (_, index) => 8000 + index),
    knownOpponentRevealedDefinitionIds: [333021, 333022],
  })

  const estimate = observation.hidden_estimate
  expect(estimate).not.toBeNull()
  expect(estimate?.expected_type_counts).toEqual({
    event: 0,
    equipment: 0,
    support: 0,
    food: 0,
    resonance: 0,
  })
  expect(estimate?.expected_response_buckets).toEqual({
    heal_like: 0,
    dice_fix_like: 0,
    swap_like: 0,
    burst_enable_like: 0,
  })
  // 基础字段两种模式一致
  expect(estimate?.hidden_hand_count).toBe(2)
  expect(estimate?.remaining_deck_count).toBe(26)
  expect(estimate?.known_revealed_definition_ids).toEqual([333021, 333022])
})
