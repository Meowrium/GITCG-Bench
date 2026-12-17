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
import { DiceType, PbDiceType, createRpcRequest } from "@gi-tcg/typings"
import { cloneMutableState } from "../../mcts/engine-continuation.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { diceProbeAfterDetailed, diceProbeAfterRelaxed, playCardEntryOf } from "./tactical-dice-slate.js"
import type { PlanTraceFile } from "./trace.js"

const VERSION = "v4.0.0" as const
const data = getData(VERSION)
// Raiden / Shenhe / Chongyun deck (characters outside strict audit whitelist; includes 330002, 323004, 322008)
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

function makePlan(rules: DecisionRuleV1[]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "relaxed-guard-test",
    parentPlanId: null,
    context: {
      deckCode: DECK_OWN,
      opponent: { kind: "any" },
      gameVersion: VERSION,
    },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "declare_end" },
    values: { version: "1", weights: { hp: 1 } },
    roles: { version: "1", characters: [] },
    meta: { generatedAt: "2026-12-10T00:00:00Z", generator: "test" },
  } as unknown as GamePlanV1
}

async function runOneChoice(state: GameState, actions: readonly RpcAction[], plan: GamePlanV1, relaxedDiceGuard: boolean) {
  const side = state.currentTurn as 0 | 1
  const io = new PlanPlayerIO({
    side,
    plan,
    gameData: data,
    relaxedDiceGuard,
    trace: { side, planId: plan.planId, parentPlanId: null, opponentPolicy: "test", gameVersion: VERSION },
  })
  const view = exposeState(side, state) as unknown as PbViewState
  io.notify({ state: view } as never)
  const res = await io.rpc(createRpcRequest("action", { action: actions as never }) as never)
  const trace = io.getTraceFile() as PlanTraceFile
  const val = (res.response as { value?: { chosenActionIndex?: number } }).value
  return { chosenIndex: val?.chosenActionIndex ?? -1, entry: trace.entries.at(-1)! }
}

describe("relaxedDiceGuard (zero-omniscience relaxed heuristic dice guard)", () => {
  it("succeeds on un-audited supports/characters where strict formal probe refuses with unproven-side-effect", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1810000001 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1
    const mutated = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [CARD_TREASURE_SEELIE])
    const pt = await captureActionPoint(mutated)
    const view = exposeState(side, pt.state) as unknown as PbViewState
    const played = playCardEntryOf(pt.actions, CARD_LEGEND_ROCK)!
    expect(played).toBeDefined()

    const strictRes = await diceProbeAfterDetailed(view, side, pt.actions, played, [PbDiceType.CRYO, PbDiceType.ELECTRO], data, VERSION)
    expect(strictRes.ok).toBe(false)
    if (!strictRes.ok) expect(strictRes.refusal).toBe("unproven-side-effect")

    const relaxedRes = await diceProbeAfterRelaxed(view, side, pt.actions, played, [PbDiceType.CRYO, PbDiceType.ELECTRO], data, VERSION)
    expect(relaxedRes.ok).toBe(true)
    if (relaxedRes.ok) {
      expect(relaxedRes.surface.state.player[side].dice.length).toBe(2)
      expect(relaxedRes.surface.actions.length).toBeGreaterThan(0)
    }
  })

  it("preserves zero-omniscience: identical output when opponent hidden hand and pile order change", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1810000002 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1
    const opp = (1 - side) as 0 | 1

    const stA = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [CARD_TREASURE_SEELIE])
    const stB = cloneMutableState(stA)
    const oppB = stB.players[opp]
    ;(oppB as unknown as { pile: unknown[] }).pile = [...oppB.pile].reverse()
    const stB2 = forceHand(stB, opp, oppB.hands.map(() => 332004))

    const ptA = await captureActionPoint(stA)
    const ptB = await captureActionPoint(stB2)
    const viewA = exposeState(side, ptA.state) as unknown as PbViewState
    const viewB = exposeState(side, ptB.state) as unknown as PbViewState
    const playedA = playCardEntryOf(ptA.actions, CARD_LEGEND_ROCK)!
    const playedB = playCardEntryOf(ptB.actions, CARD_LEGEND_ROCK)!

    const resA = await diceProbeAfterRelaxed(viewA, side, ptA.actions, playedA, [PbDiceType.CRYO, PbDiceType.ELECTRO], data, VERSION)
    const resB = await diceProbeAfterRelaxed(viewB, side, ptB.actions, playedB, [PbDiceType.CRYO, PbDiceType.ELECTRO], data, VERSION)
    expect(resA.ok).toBe(true)
    expect(resB.ok).toBe(true)
    if (resA.ok && resB.ok) {
      expect(resA.surface.actions.map((a) => ({ c: a.action?.$case, v: a.validity })))
        .toEqual(resB.surface.actions.map((a) => ({ c: a.action?.$case, v: a.validity })))
    }
  })

  it("blocks pointless 330002 without storage, abstains with Liben, allows when dice are spent, and stays silent when off", async () => {
    const { initialState } = createSeededInitialState({ data, decks: [deck0, deck1], rawSeed: 1810000003 })
    const base = await captureActionPoint(initialState)
    const side = base.state.currentTurn as 0 | 1

    const wastePlan = makePlan([
      {
        priority: 10,
        when: [{ field: "dice.total", op: "==", value: 0 }],
        then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK },
        reason: "always play 330002 at 0 dice",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "end round",
      },
    ])

    // 1) No storage, all 21 outcomes end -> blocked when ON; played when OFF (with no diceGuard trace field)
    const noStorage = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [CARD_TREASURE_SEELIE])
    const ptNoStorage = await captureActionPoint(noStorage)
    const offRes = await runOneChoice(ptNoStorage.state, ptNoStorage.actions, wastePlan, false)
    expect(ptNoStorage.actions[offRes.chosenIndex]?.action?.$case).toBe("playCard")
    expect(offRes.entry.diceGuard).toBeUndefined()

    const onRes = await runOneChoice(ptNoStorage.state, ptNoStorage.actions, wastePlan, true)
    expect(ptNoStorage.actions[onRes.chosenIndex]?.action?.$case).toBe("declareEnd")
    expect(onRes.entry.diceGuard).toHaveLength(1)
    expect(onRes.entry.diceGuard?.[0]).toMatchObject({
      cardDefId: CARD_LEGEND_ROCK,
      decision: "block",
      reason: "all-outcomes-stop",
      outcomes: 21,
    })

    // 2) With Liben on board -> abstain (dice-storage) and allow playing 330002
    const withLiben = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK]), side, []), side, [CARD_LIBEN])
    const ptLiben = await captureActionPoint(withLiben)
    const libenRes = await runOneChoice(ptLiben.state, ptLiben.actions, wastePlan, true)
    expect(ptLiben.actions[libenRes.chosenIndex]?.action?.$case).toBe("playCard")
    expect(libenRes.entry.diceGuard?.[0]).toMatchObject({
      cardDefId: CARD_LEGEND_ROCK,
      decision: "abstain",
      reason: "dice-storage",
    })

    // 3) Policy spends generated dice on Treasure-Seeking Seelie (323004, cost 1 unaligned, no hidden draw) -> allow (all-outcomes-spend)
    const spendPlan = makePlan([
      {
        priority: 10,
        when: [{ field: "dice.total", op: "==", value: 0 }],
        then: { action_case: "playCard", card_def_id: CARD_LEGEND_ROCK },
        reason: "play 330002 then seelie",
      },
      {
        priority: 20,
        when: [{ field: "dice.total", op: ">=", value: 1 }],
        then: { action_case: "playCard", card_def_id: CARD_TREASURE_SEELIE },
        reason: "spend generated die on support",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "end round",
      },
    ])
    const withSpend = withSupports(setDice(forceHand(base.state, side, [CARD_LEGEND_ROCK, CARD_TREASURE_SEELIE]), side, []), side, [])
    const ptSpend = await captureActionPoint(withSpend)
    const spendRes = await runOneChoice(ptSpend.state, ptSpend.actions, spendPlan, true)
    expect(ptSpend.actions[spendRes.chosenIndex]?.action?.$case).toBe("playCard")
    expect(spendRes.entry.diceGuard?.[0]).toMatchObject({
      cardDefId: CARD_LEGEND_ROCK,
      decision: "allow",
      reason: "all-outcomes-spend",
      outcomes: 21,
    })
  })
})
