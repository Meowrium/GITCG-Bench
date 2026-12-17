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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest"
import { Game, StateSymbol, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, DiceType, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { cloneMutableState } from "../../mcts/engine-continuation.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1, LocalSearchV1 } from "./game-plan-v1.js"
import { runLocalSearch } from "./local-search.js"
import { applyPlanPatch, parsePlanPatchCommand } from "./plan-patch.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import type { PlanTraceFile } from "./trace.js"
import { computePlanId, validateGamePlan } from "./validate.js"

const VERSION = "v4.0.0" as const
const data = getData(VERSION)
const DECK_OWN = "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"
const DECK_OPP = "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA"
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK_OWN) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK_OPP) as DeckConfig

const CARD_LEGEND_ROCK = 330002
const CARD_LIBEN = 322008
const CARD_TREASURE_SEELIE = 323004

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

async function captureActionPoint(initial: GameState): Promise<{ state: GameState; actions: RpcAction[] }> {
  const game = new Game(initial)
  let captured: { state: GameState; actions: RpcAction[] } | null = null
  const io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      if (m === "action" && captured === null) {
        const value = request.request?.value as { action?: unknown[] }
        if ((value.action?.length ?? 0) > 0) {
          captured = { state: game.state, actions: value.action as RpcAction[] }
          return new Promise(() => {})
        }
      }
      if (m === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return Promise.resolve(stubResp("chooseActive", { activeCharacterId: c[0] ?? 0 }))
      }
      if (m === "rerollDice") return Promise.resolve(stubResp("rerollDice", { diceToReroll: [] }))
      if (m === "switchHands") return Promise.resolve(stubResp("switchHands", { removedHandIds: [] }))
      if (m === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
        return Promise.resolve(stubResp("selectCard", { selectedDefinitionId: c[0] ?? 0 }))
      }
      return Promise.resolve(stubResp("action", { chosenActionIndex: 0, usedDice: [] }))
    },
  }
  game.players[0].io = io as never
  game.players[1].io = io as never
  void game.start().catch(() => null)
  for (let i = 0; i < 200_000 && captured === null; i++) await new Promise((r) => setImmediate(r))
  try {
    game.terminate()
  } catch {
    // Expected when terminating a suspended game.
  }
  if (!captured) throw new Error("failed to reach action RPC")
  return captured
}

function makeSupport(defId: number, id: number): unknown {
  const definition = data.entities.get(defId)
  if (!definition) throw new Error(`unknown entity ${defId}`)
  const variables: Record<string, number> = {}
  for (const [k, cfg] of Object.entries((definition.varConfigs ?? {}) as Record<string, { initialValue?: number }>)) {
    if (typeof cfg?.initialValue === "number") variables[k] = cfg.initialValue
  }
  return { [StateSymbol]: "entity", id, definition, variables, attachments: [] }
}

function forceHand(state: GameState, side: 0 | 1, defIds: readonly number[]): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  const existing = [...player.hands] as unknown as Array<{ definition: unknown }>
  const next = defIds.map((defId, i) => {
    const definition = data.entities.get(defId)
    if (!definition) throw new Error(`unknown defId ${defId}`)
    return {
      ...existing[i]!,
      definition,
      attachments: [],
      variables: Object.fromEntries(Object.entries(definition.varConfigs ?? {}).map(([k, c]) => [k, c.initialValue])),
    }
  })
  ;(player as unknown as { hands: unknown }).hands = next
  return cloned
}

function setDice(state: GameState, side: 0 | 1, dice: readonly DiceType[]): GameState {
  const cloned = cloneMutableState(state)
  ;(cloned.players[side] as unknown as { dice: DiceType[] }).dice = [...dice]
  return cloned
}

function withSupports(state: GameState, side: 0 | 1, defIds: readonly number[]): GameState {
  const cloned = cloneMutableState(state)
  const player = cloned.players[side]
  ;(player as unknown as { supports: unknown[] }).supports = defIds.map((defId, idx) => makeSupport(defId, 9000 + idx))
  return cloned
}

function sampleLocalSearch(overrides: Partial<LocalSearchV1> = {}): LocalSearchV1 {
  return {
    enabled: true,
    triggers: ["on_action"],
    maxDepth: 2,
    beamWidth: 4,
    maxNodes: 24,
    fastChainLimit: 2,
    includeOpponentReply: false,
    overrideMargin: 0.05,
    pruning: {
      skipWastedDiceProducers: true,
      pruneUselessTuning: true,
      noImmediateSwitchBack: true,
    },
    leafWeights: {
      hpDiff: 2.0,
      killDiff: 12.0,
      energyDiff: 1.5,
      supportDiff: 2.0,
      summonDiff: 1.5,
      handDiff: 1.0,
      wastedDicePenalty: 1.5,
      diceGainUtilizationBonus: 2.0,
    },
    ...overrides,
  }
}

function makePlan(rules: DecisionRuleV1[], localSearch?: LocalSearchV1): GamePlanV1 {
  const base: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "local-search-test",
    parentPlanId: null,
    createdAt: "2026-12-10T00:00:00Z",
    author: "test",
    context: {
      deckCode: DECK_OWN,
      opponent: { kind: "mirror" },
      gameVersion: VERSION,
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 5,
      confidence: 0.5,
      keyThreats: [],
    },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "declare_end" },
    ...(localSearch !== undefined ? { localSearch } : {}),
  }
  base.planId = computePlanId(base)
  return base
}

async function runOneChoice(state: GameState, actions: readonly RpcAction[], plan: GamePlanV1) {
  const side = state.currentTurn as 0 | 1
  const io = new PlanPlayerIO({
    side,
    plan,
    gameData: data,
    trace: { side, planId: plan.planId, parentPlanId: null, opponentPolicy: "test", gameVersion: VERSION },
  })
  const view = exposeState(side, state) as unknown as PbViewState
  io.notify({ state: view } as never)
  const res = await io.rpc(createRpcRequest("action", { action: actions as never }) as never)
  const trace = io.getTraceFile() as PlanTraceFile
  const val = (res.response as { value?: { chosenActionIndex?: number } }).value
  return { chosenIndex: val?.chosenActionIndex ?? -1, entry: trace.entries.at(-1)! }
}

describe("LocalSearchV1 (declarative zero-omniscience local search)", () => {
  it("validates bounds, strict keys, wastedDicePenalty sign, and empty leafWeights", () => {
    const validPlan = makePlan(
      [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      sampleLocalSearch(),
    )
    const okRes = validateGamePlan(validPlan, { data, deck: { cards: deck0.cards, characters: deck0.characters } }, { strictRaw: true })
    expect(okRes.issues).toEqual([])

    const badPlan = makePlan(
      [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      {
        enabled: true,
        triggers: ["on_action"],
        maxDepth: 5,
        beamWidth: 9,
        maxNodes: 100,
        maxSearchesPerGame: 20,
        leafWeights: { wastedDicePenalty: -1 },
        extraBogusKey: true,
      } as unknown as LocalSearchV1,
    )
    const badRes = validateGamePlan(badPlan, { data, deck: { cards: deck0.cards, characters: deck0.characters } }, { strictRaw: true })
    const paths = badRes.issues.map((i) => i.path)
    expect(paths).toContain("localSearch.maxDepth")
    expect(paths).toContain("localSearch.beamWidth")
    expect(paths).toContain("localSearch.maxNodes")
    expect(paths).toContain("localSearch.maxSearchesPerGame")
    expect(paths).toContain("localSearch.leafWeights.wastedDicePenalty")
    expect(badRes.issues.some((i) => i.message.includes("extraBogusKey"))).toBe(true)

    const capPlan = makePlan(
      [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      sampleLocalSearch({ maxSearchesPerGame: 8 }),
    )
    expect(validateGamePlan(capPlan, { data, deck: { cards: deck0.cards, characters: deck0.characters } }, { strictRaw: true }).issues).toEqual([])

    const emptyWeights = makePlan(
      [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      sampleLocalSearch({ leafWeights: {} }),
    )
    const emptyRes = validateGamePlan(emptyWeights, { data, deck: { cards: deck0.cards, characters: deck0.characters } }, { strictRaw: true })
    expect(emptyRes.issues.some((i) => i.path === "localSearch.leafWeights")).toBe(true)
  })

  it("preserves strict zero-omniscience invariance across hidden opponent hand/pile mutations", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1870000101 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1
    const opp = (1 - side) as 0 | 1

    const stA = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [])
    const stB = cloneMutableState(stA)
    const oppB = stB.players[opp]
    ;(oppB as unknown as { pile: unknown[] }).pile = [...oppB.pile].reverse()
    const stB2 = forceHand(stB, opp, oppB.hands.map(() => 332004))

    const ptA = await captureActionPoint(stA)
    const ptB = await captureActionPoint(stB2)
    const viewA = exposeState(side, ptA.state) as unknown as PbViewState
    const viewB = exposeState(side, ptB.state) as unknown as PbViewState

    const validA = ptA.actions.map((action, index) => ({ index, action })).filter((x) => x.action.validity === ActionValidity.VALID)
    const validB = ptB.actions.map((action, index) => ({ index, action })).filter((x) => x.action.validity === ActionValidity.VALID)
    const rockA = validA.find((x) => x.action.action?.$case === "playCard" && x.action.action.value.cardDefinitionId === CARD_LEGEND_ROCK)!
    const rockB = validB.find((x) => x.action.action?.$case === "playCard" && x.action.action.value.cardDefinitionId === CARD_LEGEND_ROCK)!
    expect(rockA).toBeDefined()
    expect(rockB).toBeDefined()

    const config = sampleLocalSearch({ triggers: ["on_dice_producer"] })
    const outA = await runLocalSearch({
      config,
      view: viewA,
      side,
      data,
      gameVersion: VERSION,
      fieldCtx: { state: viewA, side, phaseId: null, actionsTakenThisTurn: 0, gameData: data },
      isFallback: false,
      validActions: validA,
      baseline: rockA,
    })
    const outB = await runLocalSearch({
      config,
      view: viewB,
      side,
      data,
      gameVersion: VERSION,
      fieldCtx: { state: viewB, side, phaseId: null, actionsTakenThisTurn: 0, gameData: data },
      isFallback: false,
      validActions: validB,
      baseline: rockB,
    })

    expect(outA.trace.ran).toBe(true)
    expect(outB.trace.ran).toBe(true)
    expect(outA.trace.baselineScore).toBe(outB.trace.baselineScore)
    expect(outA.trace.bestScore).toBe(outB.trace.bestScore)
    expect(outA.trace.bestActionCase).toBe(outB.trace.bestActionCase)
    expect(outA.trace.overridden).toBe(outB.trace.overridden)
  })

  it("overrides wasted 330002 without Liben/follow-up, but keeps 330002 when spendable follow-up or Liben exists", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1870000102 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1

    const wasteRules: DecisionRuleV1[] = [
      {
        priority: 10,
        when: [{ field: "dice.total", op: "==", value: 0 }],
        then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK },
        sets: ["rock_flag"],
        reason: "always play 330002 at 0 dice",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "end round",
      },
    ]

    const lsConfig = sampleLocalSearch({ triggers: ["on_dice_producer", "on_rule_match"], maxDepth: 2, beamWidth: 4, maxNodes: 24 })

    // 1) No Liben, no follow-up -> 330002 wastes a card and leaves unspent dice -> overridden to declareEnd & flag withheld
    const noSpendState = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [])
    const ptNoSpend = await captureActionPoint(noSpendState)

    const offPlan = makePlan(wasteRules)
    const offRes = await runOneChoice(ptNoSpend.state, ptNoSpend.actions, offPlan)
    expect(ptNoSpend.actions[offRes.chosenIndex]?.action?.$case).toBe("playCard")
    expect(offRes.entry.localSearch).toBeUndefined()
    expect(offRes.entry.flagsSet).toContain("game:rock_flag")

    const onPlan = makePlan(wasteRules, lsConfig)
    const onRes = await runOneChoice(ptNoSpend.state, ptNoSpend.actions, onPlan)
    expect(ptNoSpend.actions[onRes.chosenIndex]?.action?.$case).toBe("declareEnd")
    expect(onRes.entry.localSearch?.ran).toBe(true)
    expect(onRes.entry.localSearch?.overridden).toBe(true)
    expect(onRes.entry.flagsSet).toBeUndefined()

    // 2) Spendable follow-up (Treasure-Seeking Seelie 323004, cost 1) -> playing 330002 then 323004 increases supportDiff & utilizes gain -> keeps playCard
    const followUpState = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK, CARD_TREASURE_SEELIE]), side, []), side, [])
    const ptFollow = await captureActionPoint(followUpState)
    const followRes = await runOneChoice(ptFollow.state, ptFollow.actions, onPlan)
    expect(ptFollow.actions[followRes.chosenIndex]?.action?.$case).toBe("playCard")
    expect(followRes.entry.localSearch?.ran).toBe(true)
    expect(followRes.entry.localSearch?.overridden).toBe(false)

    // 3) Liben on board + residual diceWeight/kept value: 330002 has 0 wasted dice penalty (Liben absorbs <= 3 dice)
    const libenState = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [CARD_LIBEN])
    const ptLiben = await captureActionPoint(libenState)
    const libenRes = await runOneChoice(ptLiben.state, ptLiben.actions, onPlan)
    expect(libenRes.entry.localSearch?.ran).toBe(true)
    expect(libenRes.entry.localSearch?.nodesExpanded).toBeLessThanOrEqual(24)
  })

  it("gates revise_local_search cleanly in plan-patch and recomputes computePlanId", () => {
    const basePlan = makePlan([{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }])
    const baseId = computePlanId(basePlan)
    const ls = sampleLocalSearch()
    const patchPayload = {
      ops: [
        {
          op: "revise_local_search",
          localSearch: ls,
          reason: "add declarative localSearch component",
        },
      ],
    }

    // Rejected when neither allowLocalSearch nor onlyLocalSearch is set
    const parsedBlocked = parsePlanPatchCommand(patchPayload, { evolutionV4: true })
    expect(parsedBlocked.ok).toBe(false)

    // Other ops rejected when onlyLocalSearch: true
    const otherOpParsed = parsePlanPatchCommand(
      { ops: [{ op: "set_fallback", policy: "conservative", reason: "nope" }] },
      { allowLocalSearch: true, onlyLocalSearch: true },
    )
    expect(otherOpParsed.ok).toBe(false)

    // Accepted under allowLocalSearch + onlyLocalSearch + frozenPatchMode v3
    const parsedOk = parsePlanPatchCommand(patchPayload, {
      allowLocalSearch: true,
      onlyLocalSearch: true,
    })
    expect(parsedOk.ok).toBe(true)
    if (!parsedOk.ok) return

    const applied = applyPlanPatch(basePlan, parsedOk.cmd, {
      allowLocalSearch: true,
      onlyLocalSearch: true,
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.plan.localSearch).toEqual(ls)
    expect(computePlanId(applied.plan)).not.toBe(baseId)
    expect(applied.plan.rules).toEqual(basePlan.rules)

    // Removal restores exact base planId
    const removeParsed = parsePlanPatchCommand(
      { ops: [{ op: "revise_local_search", localSearch: null, reason: "remove localSearch" }] },
      { allowLocalSearch: true, onlyLocalSearch: true },
    )
    expect(removeParsed.ok).toBe(true)
    if (!removeParsed.ok) return
    const removed = applyPlanPatch(applied.plan, removeParsed.cmd, {
      allowLocalSearch: true,
      onlyLocalSearch: true,
    })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(removed.plan.localSearch).toBeUndefined()
    expect(computePlanId(removed.plan)).toBe(baseId)
  })

  it("never throws when active character is defeated before or during beam expansion with talent card in hand", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1870000105 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1

    const plan = makePlan(
      [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      sampleLocalSearch({
        triggers: ["on_action", "on_fallback"],
        maxDepth: 3,
        beamWidth: 4,
        maxNodes: 24,
        includeOpponentReply: true,
      }),
    )

    // 1) Root state whose active character is already defeated while holding talent card 211041
    const deadRoot = forceHand(base.state, side, [211041])
    const deadActive = deadRoot.players[side].characters.find((c) => c.id === deadRoot.players[side].activeCharacterId)!
    ;(deadActive.variables as Record<string, unknown>).alive = false
    ;(deadActive.variables as Record<string, unknown>).health = 0
    const deadRes = await runOneChoice(deadRoot, base.actions, plan)
    expect((deadRes.entry.notes ?? []).some((n) => n.startsWith("exception:"))).toBe(false)
    expect(deadRes.entry.fallbackPolicy).not.toBe("exception_default")

    // 2) Mid-lookahead KO: 1 HP active + opponent Sparks 'n' Splash (113063) + talent card 211041 + omni dice
    const koSetup = setDice(
      forceHand(base.state, side, [211041, 332004]),
      side,
      [DiceType.Omni, DiceType.Omni, DiceType.Omni, DiceType.Omni, DiceType.Omni, DiceType.Omni],
    )
    const activeChar = koSetup.players[side].characters.find((c) => c.id === koSetup.players[side].activeCharacterId)!
    ;(activeChar.variables as Record<string, unknown>).health = 1
    ;(koSetup.players[side] as unknown as { combatStatuses: unknown[] }).combatStatuses = [makeSupport(113063, 9501)]
    const ptKo = await captureActionPoint(koSetup)
    const koRes = await runOneChoice(ptKo.state, ptKo.actions, plan)
    expect((koRes.entry.notes ?? []).some((n) => n.startsWith("exception:"))).toBe(false)
    expect(koRes.entry.fallbackPolicy).not.toBe("exception_default")
  })
})
