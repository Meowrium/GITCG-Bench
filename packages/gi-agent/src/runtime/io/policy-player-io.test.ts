import { expect, test } from "vitest"
import { ActionValidity } from "@gi-tcg/typings"
import { chooseSearchGuidedActionIndex, PolicyPlayerIO } from "./policy-player-io.js"
import type { PolicyDecision, PolicyDecisionContext } from "../policy/types.js"
import type { SearchResult } from "../search/types.js"

test("chooseSearchGuidedActionIndex lets strong search guidance overturn a short-sighted local rank", () => {
  const validActions = [
    {
      index: 0,
      action: {
        type: "useSkill",
        skill: {
          definition: { id: 13061 },
        },
      },
    },
    {
      index: 1,
      action: {
        type: "playCard",
        skill: {
          definition: { id: 0 },
          caller: { definition: { id: 321010 } },
        },
      },
    },
  ]
  const decision: PolicyDecision = {
    selectedCandidateId: "0",
    ranked: [
      {
        candidateId: "0",
        actionCase: "useSkill",
        heuristicScore: 2,
        finalScore: 2,
        reasons: [],
        candidate: { candidate_id: "0", action_case: "useSkill" },
      },
      {
        candidateId: "1",
        actionCase: "playCard",
        heuristicScore: 1.2,
        finalScore: 1.2,
        reasons: [],
        candidate: { candidate_id: "1", action_case: "playCard" },
      },
    ],
    macroPlanState: null,
    guidanceNotes: [],
  }
  const searchResults: SearchResult[] = [
    {
      path: [{ type: "playCard", definitionId: 321010, isFast: false }],
      stateAfter: {} as never,
      score: 10,
      deltas: [],
      feasibility: 1,
    },
    {
      path: [{ type: "useSkill", definitionId: 13061, isFast: false }],
      stateAfter: {} as never,
      score: 1,
      deltas: [],
      feasibility: 1,
    },
  ]

  const chosen = chooseSearchGuidedActionIndex(validActions, decision, searchResults, 1.2)

  expect(chosen).toBe(1)
})

test("chooseSearchGuidedActionIndex matches elemental tuning by sacrificed card and target dice", () => {
  const validActions = [
    {
      index: 0,
      action: {
        type: "elementalTuning",
        card: {
          definition: { id: 331302 },
        },
        result: 3,
      },
    },
    {
      index: 1,
      action: {
        type: "useSkill",
        skill: {
          definition: { id: 13061 },
        },
      },
    },
  ]
  const decision: PolicyDecision = {
    selectedCandidateId: "1",
    ranked: [
      {
        candidateId: "1",
        actionCase: "useSkill",
        heuristicScore: 1.5,
        finalScore: 1.5,
        reasons: [],
        candidate: { candidate_id: "1", action_case: "useSkill" },
      },
      {
        candidateId: "0",
        actionCase: "elementalTuning",
        heuristicScore: 1.1,
        finalScore: 1.1,
        reasons: [],
        candidate: { candidate_id: "0", action_case: "elementalTuning" },
      },
    ],
    macroPlanState: null,
    guidanceNotes: [],
  }
  const searchResults: SearchResult[] = [
    {
      path: [{
        type: "elementalTuning",
        definitionId: 3,
        tuningCardDefinitionId: 331302,
        isFast: true,
      }],
      stateAfter: {} as never,
      score: 8,
      deltas: [],
      feasibility: 1,
    },
  ]

  const chosen = chooseSearchGuidedActionIndex(validActions, decision, searchResults, 1)

  expect(chosen).toBe(0)
})

test("PolicyPlayerIO switchHands returns empty mulligan list when gameData.entities is absent (P1-2a)", async () => {
  const io = new PolicyPlayerIO({
    side: 0,
    policy: { choose: () => ({ selectedCandidateId: null, ranked: [], macroPlanState: null, guidanceNotes: [] }) },
  })
  const resp = await io.rpc({
    request: {
      $case: "switchHands",
      value: {
        handCardDefinitionIds: [332001, 332002],
        handCardEntityIds: [101, 102],
      },
    },
  } as never)
  expect(resp.response).toEqual({
    $case: "switchHands",
    value: { removedHandIds: [] },
  })
})

function makeMinimalState(roundNumber: number, handDefIds: number[]) {
  return {
    roundNumber,
    currentTurn: 0,
    phase: 2,
    player: [
      {
        activeCharacterId: 10,
        dice: [6, 6, 6, 6, 6, 6, 6, 6], // Geo dice (neutral to both Pyro Diluc and Cryo Ganyu)
        handCard: handDefIds.map((definitionId, idx) => ({ id: 500 + idx, definitionId })),
        pileCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        legendUsed: false,
        character: [
          {
            id: 10,
            definitionId: 1301, // Diluc (pyro)
            health: 8,
            maxHealth: 10,
            energy: 1,
            maxEnergy: 3,
            defeated: false,
            aura: 0,
            entity: [],
          },
          {
            id: 11,
            definitionId: 1101, // Ganyu (cryo)
            health: 8,
            maxHealth: 10,
            energy: 1,
            maxEnergy: 3,
            defeated: false,
            aura: 0,
            entity: [],
          },
        ],
      },
      {
        activeCharacterId: 20,
        dice: [1, 1, 1, 1],
        handCard: [],
        pileCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        legendUsed: false,
        character: [
          {
            id: 20,
            definitionId: 1203, // Mona (hydro)
            health: 10,
            maxHealth: 10,
            energy: 0,
            maxEnergy: 3,
            defeated: false,
            aura: 2,
            entity: [],
          },
        ],
      },
    ],
  }
}

test("PolicyPlayerIO chooseActive talent matching: v1 stays off, v2 selects Ganyu 1101 for talent 211011 (P0-5)", async () => {
  const noopPolicy = { choose: () => ({ selectedCandidateId: null, ranked: [] }) }
  const state = makeMinimalState(2, [211011])

  const ioV1 = new PolicyPlayerIO({ side: 0, policy: noopPolicy, searchOptions: { enabled: false } })
  ioV1.notify({ state } as never)
  const respV1 = await ioV1.rpc({
    request: { $case: "chooseActive", value: { candidateIds: [10, 11] } },
  } as never)
  // Equal HP/energy/matching-dice -> tie stays on first candidate (10 = Diluc)
  expect(respV1.response).toEqual({
    $case: "chooseActive",
    value: { activeCharacterId: 10 },
  })

  const ioV2 = new PolicyPlayerIO({
    side: 0,
    policy: noopPolicy,
    searchOptions: { enabled: false },
    heuristicsVersion: "v2",
  })
  ioV2.notify({ state } as never)
  const respV2 = await ioV2.rpc({
    request: { $case: "chooseActive", value: { candidateIds: [10, 11] } },
  } as never)
  // Talent 211011 matches Cryo element (1) -> +1.5 selects Ganyu (11)
  expect(respV2.response).toEqual({
    $case: "chooseActive",
    value: { activeCharacterId: 11 },
  })
})

test("PolicyPlayerIO actionCountInRound & turnPlan persistence: v1 stays 0, v2 tracks per-round and resets (P1-2b)", async () => {
  const actionReq = {
    request: {
      $case: "action",
      value: {
        action: [
          {
            validity: ActionValidity.VALID,
            autoSelectedDice: [],
            requiredCost: [],
            preview: [],
            isFast: false,
            action: { $case: "declareEnd", value: {} },
          },
        ],
      },
    },
  } as never

  const v1Contexts: Array<PolicyDecisionContext | undefined> = []
  const ioV1 = new PolicyPlayerIO({
    side: 0,
    searchOptions: { enabled: false },
    policy: {
      choose: (_digest, ctx) => {
        v1Contexts.push(ctx)
        return { selectedCandidateId: "0", ranked: [] }
      },
    },
  })
  ioV1.notify({ state: makeMinimalState(1, []) } as never)
  await ioV1.rpc(actionReq)
  await ioV1.rpc(actionReq)
  expect(v1Contexts[0]?.observation?.point.action_count_in_round).toBe(0)
  expect(v1Contexts[1]?.observation?.point.action_count_in_round).toBe(0)
  expect(v1Contexts[0]?.turnPlan).toBeUndefined()
  expect(v1Contexts[1]?.turnPlan).toBeUndefined()
  expect(v1Contexts[0]?.observation?.derived.opp_reaction_bonus_now).toBe(0)

  const v2Contexts: Array<PolicyDecisionContext | undefined> = []
  const ioV2 = new PolicyPlayerIO({
    side: 0,
    searchOptions: { enabled: false },
    heuristicsVersion: "v2",
    policy: {
      choose: (_digest, ctx) => {
        v2Contexts.push(ctx)
        return { selectedCandidateId: "0", ranked: [] }
      },
    },
  })
  ioV2.notify({ state: makeMinimalState(1, []) } as never)
  await ioV2.rpc(actionReq)
  await ioV2.rpc(actionReq)
  ioV2.notify({ state: makeMinimalState(2, []) } as never)
  await ioV2.rpc(actionReq)

  expect(v2Contexts[0]?.observation?.point.action_count_in_round).toBe(0)
  expect(v2Contexts[1]?.observation?.point.action_count_in_round).toBe(1)
  expect(v2Contexts[2]?.observation?.point.action_count_in_round).toBe(0)
  expect(v2Contexts[0]?.turnPlan).toBeTruthy()
  expect(v2Contexts[1]?.turnPlan).toBe(v2Contexts[0]?.turnPlan)
  expect(v2Contexts[1]?.diceReservation).toBe(v2Contexts[0]?.diceReservation)
  expect(v2Contexts[2]?.turnPlan).not.toBe(v2Contexts[0]?.turnPlan)
})

test("PolicyPlayerIO switchHands mulligan cost lookup: v1 keeps all, v2 discards cost >= 3 via initiativeSkillConfig", async () => {
  const noopPolicy = { choose: () => ({ selectedCandidateId: null, ranked: [] }) }
  const fakeData = {
    entities: new Map([
      [332014, { skills: [{ initiativeSkillConfig: { computed$diceCostSize: 3 } }] }],
      [333006, { skills: [{ initiativeSkillConfig: { computed$diceCostSize: 1 } }] }],
    ]),
  } as never
  const switchReq = {
    request: {
      $case: "switchHands",
      value: {
        handCardDefinitionIds: [332014, 333006],
        handCardEntityIds: [101, 102],
      },
    },
  } as never

  const ioV1 = new PolicyPlayerIO({ side: 0, policy: noopPolicy, searchOptions: { enabled: false } })
  ioV1.attachGameContext({ data: fakeData, stateProvider: () => ({} as never) })
  const respV1 = await ioV1.rpc(switchReq)
  expect(respV1.response).toEqual({
    $case: "switchHands",
    value: { removedHandIds: [] },
  })

  const ioV2 = new PolicyPlayerIO({
    side: 0,
    policy: noopPolicy,
    searchOptions: { enabled: false },
    heuristicsVersion: "v2",
  })
  ioV2.attachGameContext({ data: fakeData, stateProvider: () => ({} as never) })
  const respV2 = await ioV2.rpc(switchReq)
  expect(respV2.response).toEqual({
    $case: "switchHands",
    value: { removedHandIds: [101] },
  })
})
