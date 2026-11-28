import { expect, test } from "vitest"
import { PbEntityArea, PbMoveEntityReason, PbRemoveEntityReason } from "@gi-tcg/typings"
import { SelfPlayRlRecorder } from "./self-play-recorder.js"
import {
  createActionRequestFixture,
  createVisibleStateFixture,
} from "./test-fixtures.js"

test("SelfPlayRlRecorder captures pre-state, sorted candidate scores, and shaped transition reward", () => {
  const recorder = new SelfPlayRlRecorder({
    gameId: "game-1",
    episodeId: "episode-1",
    side: 0,
    modelVersion: "model-v1",
  })

  const initialState = createVisibleStateFixture()
  recorder.notify({ mutation: [], state: initialState })
  recorder.recordResolvedRpc(createActionRequestFixture(), {
    selectedActionIndex: 0,
    policyDecision: {
      selectedCandidateId: "0",
      ranked: [
        {
          candidateId: "0",
          actionCase: "playCard",
          heuristicScore: 0.9,
          finalScore: 0.9,
          reasons: ["chosen"],
          candidate: {},
        },
        {
          candidateId: "1",
          actionCase: "declareEnd",
          heuristicScore: 0.1,
          finalScore: 0.1,
          reasons: ["fallback"],
          candidate: {},
        },
      ],
    },
  })

  const nextState = createVisibleStateFixture()
  nextState.player[1].character[0].health = 2
  recorder.notify({ mutation: [], state: nextState })
  recorder.settlePending(undefined, undefined)

  const capture = recorder.exportCapture()

  expect(capture.observations).toHaveLength(1)
  expect(capture.decision_points).toHaveLength(1)
  expect(capture.transition_observations).toHaveLength(1)
  expect(capture.decision_logs).toHaveLength(1)
  expect(capture.decision_logs[0].candidate_scores).toEqual([0.1, 0.9])
  expect(capture.decision_logs[0].selected_candidate_id).toBe(
    capture.decision_points[0].candidates[1].candidate_id,
  )
  expect(capture.decision_logs[0].selected_route).toBe("main_head")
  expect(capture.decision_logs[0].reward_breakdown?.damage).toBeGreaterThan(0)
})

test("SelfPlayRlRecorder tracks opponent revealed cards from exposed mutations and feeds hidden_estimate", () => {
  const recorder = new SelfPlayRlRecorder({
    gameId: "game-1",
    episodeId: "episode-1",
    side: 0,
    modelVersion: "model-v1",
    opponentDeckDefinitionIds: Array.from({ length: 30 }, (_, index) => 330000 + index),
  })

  const hiddenEntity = (id: number) => ({
    id: 1,
    type: 0,
    definitionId: id,
    variableValue: undefined,
    variableName: undefined,
    hasUsagePerRound: false,
    hintIcon: undefined,
    hintText: undefined,
    equipment: 0,
    shield: undefined,
    descriptionDictionary: {},
    definitionCost: [],
    tags: 0,
    attachment: [],
  })

  // 对手打出事件牌（公开，definitionId > 0）⇒ 计入 revealed
  // 对手调和弃牌（hidden，definitionId = 0）⇒ 不计入
  // 我方打出牌 ⇒ 不计入（只跟踪对手）
  recorder.notify({
    mutation: [
      {
        mutation: {
          $case: "removeEntity",
          value: {
            who: 1,
            where: PbEntityArea.HAND,
            entity: hiddenEntity(333021),
            reason: PbRemoveEntityReason.EVENT_CARD_PLAYED,
          },
        },
      },
      {
        mutation: {
          $case: "removeEntity",
          value: {
            who: 1,
            where: PbEntityArea.HAND,
            entity: hiddenEntity(0), // 调和：hidden 暴露
            reason: PbRemoveEntityReason.ELEMENTAL_TUNING,
          },
        },
      },
      {
        mutation: {
          $case: "moveEntity",
          value: {
            fromWho: 1,
            fromWhere: PbEntityArea.HAND,
            toWho: 1,
            toWhere: PbEntityArea.SUPPORT,
            toMasterCharacterId: undefined,
            targetIndex: 0,
            entity: hiddenEntity(321601),
            reason: PbMoveEntityReason.CREATE_SUPPORT,
          },
        },
      },
      {
        mutation: {
          $case: "removeEntity",
          value: {
            who: 0,
            where: PbEntityArea.HAND,
            entity: hiddenEntity(333022),
            reason: PbRemoveEntityReason.EVENT_CARD_PLAYED,
          },
        },
      },
    ],
    state: createVisibleStateFixture(),
  })
  recorder.recordResolvedRpc(createActionRequestFixture(), { selectedActionIndex: 0 })

  const capture = recorder.exportCapture()
  const estimate = capture.observations[0].hidden_estimate
  expect(estimate).not.toBeNull()
  expect(estimate?.known_revealed_definition_ids).toEqual([333021, 321601])
  // estimated 模式缺省开启：type counts 非全零
  expect(estimate?.expected_type_counts.event).toBeGreaterThan(0)
  // 已知牌表 30 − 已揭示 2 − 手牌 2 = 26
  expect(estimate?.remaining_deck_count).toBe(26)
})

test("SelfPlayRlRecorder placeholder mode keeps zero buckets (A/B control arm)", () => {
  const recorder = new SelfPlayRlRecorder({
    gameId: "game-1",
    episodeId: "episode-1",
    side: 0,
    modelVersion: "model-v1",
    hiddenEstimateMode: "placeholder",
  })

  recorder.notify({ mutation: [], state: createVisibleStateFixture() })
  recorder.recordResolvedRpc(createActionRequestFixture(), { selectedActionIndex: 0 })

  const capture = recorder.exportCapture()
  const estimate = capture.observations[0].hidden_estimate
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
})
