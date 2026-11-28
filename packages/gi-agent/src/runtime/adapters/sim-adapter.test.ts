// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * Tests for the SimAdapter.step index-space mapping (Bug 3).
 *
 * `sim.legalActions(state)` hands callers the VALID-only subset of the
 * engine slate, while the engine indexes `chosenActionIndex` into the *full*
 * slate (VALID + INVALID, e.g. NO_DICE / NO_ENERGY bursts). Whenever an
 * invalid entry precedes a valid one the two index spaces diverge, so a
 * caller-side index submitted verbatim makes the engine play a *different*
 * action (silently, or as a bogus GiTcgIoError loss).
 *
 * Verifies:
 *  1. The fixture really exercises the divergence (full slate longer than
 *     the valid slate, at least one valid action at a shifted position).
 *  2. `step(state, validIndex, validSlate)` executes the action the caller
 *     named: its outcome is byte-identical to `step(state, fullIndex, fullSlate)`.
 *  3. The pre-fix submission (valid index straight into the full slate)
 *     lands somewhere else — i.e. the mapping is not a no-op here.
 *  4. A slate belonging to another state fails fast instead of submitting
 *     an arbitrary index to the engine.
 */

import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import {
  Game,
  CURRENT_VERSION,
  serializeGameStateLog,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "./sim-adapter.js"
import {
  getCachedLegalActions,
  getCachedLegalActionsWithMeta,
} from "./legal-actions-cache.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

async function reachFirstActionState(seed: number): Promise<GameState | null> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  }).initialState
  const game = new Game(initial)
  let captured: GameState | null = null
  game.players[0].io = stubIo()
  game.players[1].io = stubIo()
  game.onPause = async (state: GameState) => {
    if (state.phase === "action" && captured === null) {
      captured = state
      game.terminate()
    }
  }
  try {
    await game.start()
  } catch {
    // termination rejects — expected
  }
  return captured
}

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (m: string, v: Record<string, unknown>) => ({
        response: { $case: m as never, value: v as never },
      })
      switch (method) {
        case "action":
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
        case "chooseActive": {
          const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return resp("chooseActive", { activeCharacterId: c[0] ?? 0 })
        }
        case "rerollDice":
          return resp("rerollDice", { diceToReroll: [] })
        case "switchHands":
          return resp("switchHands", { removedHandIds: [] })
        case "selectCard": {
          const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
          return resp("selectCard", { selectedDefinitionId: c[0] ?? 0 })
        }
        default:
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
      }
    },
  } as never
}

/**
 * Stable, comparable rendering of a rollout result. Hashed so assertion
 * failures stay readable (a raw GameState dump is tens of kilobytes).
 */
function signature(state: GameState): string {
  const json = JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))
  return createHash("sha1").update(json).digest("hex")
}

/** Positions of the valid-subset actions inside the engine's full slate. */
function fullIndices(valid: readonly unknown[], full: readonly unknown[]): number[] {
  return valid.map((a) => full.indexOf(a))
}

describe("SimAdapter.step index mapping (Bug 3)", () => {
  it("fixture: the opening slate has invalid entries, so the two index spaces diverge", async () => {
    const state = await reachFirstActionState(12345)
    expect(state).not.toBeNull()
    const valid = await getCachedLegalActions(state!)
    const { full } = await getCachedLegalActionsWithMeta(state!)

    // Bursts start uncharged → NO_ENERGY entries pad the full slate.
    expect(full.length).toBeGreaterThan(valid.length)

    const idx = fullIndices(valid, full)
    // Every valid action is a member of the full slate (same references).
    expect(idx.every((i) => i >= 0)).toBe(true)
    // ...but not at the same position: the mismatch is real for this fixture.
    expect(idx.some((i, v) => i !== v)).toBe(true)

    // `declareEnd` is always VALID and always last, so it exposes the
    // largest offset (valid.length - 1 vs full.length - 1).
    expect(valid[valid.length - 1]!.type).toBe("declareEnd")
    expect(full[full.length - 1]!.type).toBe("declareEnd")
  }, 30000)

  it("executes the action the caller named: valid-indexed step == full-indexed step", async () => {
    const state = await reachFirstActionState(12345)
    expect(state).not.toBeNull()
    const valid = await getCachedLegalActions(state!)
    const { full } = await getCachedLegalActionsWithMeta(state!)
    const sim = new SimAdapter(getData(CURRENT_VERSION))

    const shifted = valid
      .map((a, v) => ({ v, f: full.indexOf(a) }))
      .filter((x) => x.f >= 0 && x.f !== x.v)
      .slice(0, 3)
    expect(shifted.length).toBeGreaterThan(0)

    const outcomes: string[] = []
    for (const { v, f } of shifted) {
      // Caller-side call (valid index into the valid slate).
      const viaValid = await sim.step(state!, v, valid)
      // Ground truth (engine-side index into the full slate).
      const viaFull = await sim.step(state!, f, full)
      expect(signature(viaValid.newState)).toBe(signature(viaFull.newState))
      outcomes.push(signature(viaValid.newState))
    }

    // Guard against a vacuous test: the pre-fix behaviour (submitting the
    // valid index unchanged, now interpreted against the full slate) really
    // does land on a different action for these shifted entries.
    const firstShifted = shifted[0]!
    const naive = await sim.step(state!, firstShifted.v, full)
    expect(signature(naive.newState)).not.toBe(outcomes[0]!)
  }, 120000)

  it("reaches the engine's declareEnd through stepByDescription", async () => {
    const state = await reachFirstActionState(12345)
    expect(state).not.toBeNull()
    const who = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const { full } = await getCachedLegalActionsWithMeta(state!)
    const sim = new SimAdapter(getData(CURRENT_VERSION))

    const validIdx = valid.length - 1
    const fullIdx = full.length - 1
    expect(fullIdx).not.toBe(validIdx)

    // `sim-adapter.ts`'s findMatchingAction matches declareEnd by type alone,
    // so definitionId / isFast are placeholders here.
    const stepped = await sim.stepByDescription(state!, {
      type: "declareEnd",
      definitionId: 0,
      isFast: false,
    })
    const control = await sim.step(state!, fullIdx, full)
    expect(signature(stepped.newState)).toBe(signature(control.newState))
    // The *intended* action really ran: the acting player ended the round.
    // A pre-fix submission (validIdx into the full slate) hits an uncharged
    // burst instead, trips GiTcgIoError and lands in gameEnd.
    expect(stepped.newState.players[who].declaredEnd).toBe(true)
    expect(stepped.newState.phase).not.toBe("gameEnd")
  }, 120000)

  it("fails fast when the passed action is not in the slate for the given state", async () => {
    const stateA = await reachFirstActionState(11111)
    const stateB = await reachFirstActionState(22222)
    expect(stateA).not.toBeNull()
    expect(stateB).not.toBeNull()
    expect(stateA).not.toBe(stateB)

    const validB = await getCachedLegalActions(stateB!)
    expect(validB.length).toBeGreaterThan(0)

    const sim = new SimAdapter(getData(CURRENT_VERSION))
    // A slate enumerated from another state is stale w.r.t. `stateA`: its
    // action objects are absent from `stateA`'s engine slate.
    await expect(sim.step(stateA!, 0, validB)).rejects.toThrow(
      /not found in the engine slate/,
    )
  }, 60000)
})
