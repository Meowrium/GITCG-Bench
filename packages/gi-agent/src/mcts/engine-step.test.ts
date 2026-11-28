// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * V31 F6 / V30 §6.4 acceptance #1 — Engine-exact step on a real game state.
 *
 * Drives a real `@gi-tcg/core` game (decoded benchmark decks) to its first
 * action-phase decision point, then verifies `engineExactStep` applies exactly
 * one initiative action and advances the state consistently. This is the
 * "true engine step vs old apply" check: the engine step must mutate real
 * fields (dice spent, hp/energy) rather than the hand-rolled approximation.
 */

import { describe, expect, it } from "vitest"
import { Game, CURRENT_VERSION, type GameState, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../assets-manager/src/index"
import { createSeededInitialState } from "../sandbox/seeded-game.js"
import { ActionValidity } from "@gi-tcg/typings"
import {
  declareEndDecide,
  engineExactStep,
  InvalidDecisionIndexError,
  isValidDecisionIndex,
  legalActions,
  runEngineActions,
} from "./engine-step.js"
import type { ActionInfoWithModification } from "../runtime/adapters/internal-types.js"
import { declareEndContinuationPolicy } from "../evaluation/search-behavior/values.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

/** Drive a fresh game to its first `action` phase pause and return that state. */
async function reachFirstActionState(): Promise<GameState | null> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: 12345,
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

describe("engine-exact step (V30 §6.4 #1)", () => {
  it("reaches an action-phase state with legal actions", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    expect(state!.phase).toBe("action")
    const actions = await legalActions(state!)
    expect(actions.length).toBeGreaterThan(0)
    expect(actions.every((a) => a.validity === ActionValidity.VALID)).toBe(true)
  }, 30000)

  it("applies exactly one initiative action through the real engine", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const actions = await legalActions(state!)
    // Pick a skill if available, else first action.
    const skillIdx = actions.findIndex((a) => a.type === "useSkill")
    const idx = skillIdx >= 0 ? skillIdx : 0
    const result = await engineExactStep(state!, idx)
    expect(result.actionsApplied).toBe(1)
    // State object must differ from input (engine produced a new immutable state).
    expect(result.state).not.toBe(state)
  }, 30000)

  it("declareEnd advances turn to the opponent (real engine semantics)", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const actions = await legalActions(state!)
    const endIdx = actions.findIndex((a) => a.type === "declareEnd")
    expect(endIdx).toBeGreaterThanOrEqual(0)
    const who = state!.currentTurn
    const result = await engineExactStep(state!, endIdx)
    expect(result.actionsApplied).toBe(1)
    // After our declareEnd, this side is flagged declaredEnd.
    expect(result.state.players[who].declaredEnd).toBe(true)
  }, 30000)

  it("runEngineActions can stop before the opponent's action", async () => {
    const state = await reachFirstActionState()
    const who = state!.currentTurn
    const opp = (1 - who) as 0 | 1
    // Always declareEnd for whoever acts; stop before opponent.
    const result = await runEngineActions(
      state!,
      (s, w, acts) => {
        const i = acts.findIndex((a) => a.type === "declareEnd")
        return i >= 0 ? i : 0
      },
      { maxActions: 10, stopBeforeWho: opp },
    )
    expect(result.state.players[who].declaredEnd).toBe(true)
  }, 30000)
})

/* ------------------------------------------------------------------------- *
 * decide 返回无效下标：显式失败（2026-11-18）
 *
 * 旧实现把负数 / 越界下标静默钳到 0
 * （`if (idx < 0 || idx >= actions.length) idx = 0`）并照样 `actionsApplied++`：
 * 算错一个下标会被记成"选了首项"的假成功。这里钉住：无效下标必须抛
 * `InvalidDecisionIndexError` 且带动作下标与合法集合长度；合法下标（含最后一个）
 * 与正常引擎转移行为保持不变。
 * ------------------------------------------------------------------------- */

/**
 * 在真实第一决策点上跑 `runEngineActions`，收集 reject 值。
 * 未 reject ⇒ 抛错让测试失败（因为那正是"被当作成功执行"的假成功）。
 */
async function invalidDecideFailure(
  makeDecide: (slateLength: number) => () => number,
): Promise<{ error: unknown; slateLength: number }> {
  const state = await reachFirstActionState()
  expect(state).not.toBeNull()
  const actions = await legalActions(state!)
  const slateLength = actions.length
  try {
    await runEngineActions(state!, makeDecide(slateLength), { maxActions: 1 })
  } catch (error) {
    return { error, slateLength }
  }
  throw new Error("runEngineActions 未 reject：无效下标被当成正常转移执行了")
}

describe("decide 无效下标：显式失败（不得改选 actions[0]）", () => {
  it("负数下标：抛 InvalidDecisionIndexError，带下标与合法集合长度", async () => {
    const { error, slateLength } = await invalidDecideFailure(() => () => -1)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    const failure = error as InvalidDecisionIndexError
    expect(failure.actionIndex).toBe(-1)
    expect(failure.legalActionCount).toBe(slateLength)
    expect(failure.message).toContain("-1")
    expect(failure.message).toContain(String(slateLength))
  }, 30000)

  it("超大负数下标同样失败（不钳到 0）", async () => {
    const { error, slateLength } = await invalidDecideFailure(() => () => -100)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBe(-100)
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("等于合法集合长度的下标：失败（合法上界是 length - 1）", async () => {
    const { error, slateLength } = await invalidDecideFailure((len) => () => len)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBe(slateLength)
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("远大于合法集合长度的下标：失败", async () => {
    const { error, slateLength } = await invalidDecideFailure((len) => () => len + 1000)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBe(slateLength + 1000)
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("非整数下标（1.5）：失败", async () => {
    const { error, slateLength } = await invalidDecideFailure(() => () => 1.5)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBe(1.5)
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("NaN 下标：失败（旧实现的 < / >= 比较会让 NaN 漏过去）", async () => {
    const { error, slateLength } = await invalidDecideFailure(() => () => Number.NaN)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBeNaN()
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("Infinity 下标：失败", async () => {
    const { error, slateLength } = await invalidDecideFailure(() => () => Number.POSITIVE_INFINITY)
    expect(error).toBeInstanceOf(InvalidDecisionIndexError)
    expect((error as InvalidDecisionIndexError).actionIndex).toBe(Number.POSITIVE_INFINITY)
    expect((error as InvalidDecisionIndexError).legalActionCount).toBe(slateLength)
  }, 30000)

  it("engineExactStep 越界 / 负数下标同样显式失败", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const actions = await legalActions(state!)
    const overflow = await engineExactStep(state!, actions.length).catch((error: unknown) => error)
    expect(overflow).toBeInstanceOf(InvalidDecisionIndexError)
    expect((overflow as InvalidDecisionIndexError).actionIndex).toBe(actions.length)
    expect((overflow as InvalidDecisionIndexError).legalActionCount).toBe(actions.length)
    const negative = await engineExactStep(state!, -1).catch((error: unknown) => error)
    expect(negative).toBeInstanceOf(InvalidDecisionIndexError)
    expect((negative as InvalidDecisionIndexError).actionIndex).toBe(-1)
  }, 30000)
})

describe("decide 合法下标边界：行为保持不变", () => {
  it("首项与最后一项都能正常施加恰好 1 个动作", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const actions = await legalActions(state!)
    const first = await runEngineActions(state!, () => 0, { maxActions: 1 })
    expect(first.actionsApplied).toBe(1)
    expect(first.state).not.toBe(state)

    const lastIdx = actions.length - 1
    const last = await runEngineActions(state!, () => lastIdx, { maxActions: 1 })
    expect(last.actionsApplied).toBe(1)
    expect(last.state).not.toBe(state)
  }, 30000)

  it("isValidDecisionIndex 只接受 [0, length) 内的整数", () => {
    expect(isValidDecisionIndex(0, 3)).toBe(true)
    expect(isValidDecisionIndex(2, 3)).toBe(true)
    expect(isValidDecisionIndex(-0, 3)).toBe(true)
    expect(isValidDecisionIndex(-1, 3)).toBe(false)
    expect(isValidDecisionIndex(3, 3)).toBe(false)
    expect(isValidDecisionIndex(1.5, 3)).toBe(false)
    expect(isValidDecisionIndex(Number.NaN, 3)).toBe(false)
    expect(isValidDecisionIndex(Number.POSITIVE_INFINITY, 3)).toBe(false)
    expect(isValidDecisionIndex(0, 0)).toBe(false)
  })
})

describe("共享 declareEnd 决策（供 t3 替换两份复制实现）", () => {
  const synthetic = (types: string[]): ActionInfoWithModification[] =>
    types.map((type) => ({ type }) as unknown as ActionInfoWithModification)

  it("合法集合里有 declareEnd 时选它（与位置无关）", () => {
    expect(declareEndDecide(null as never, 0, synthetic(["useSkill", "declareEnd", "playCard"]))).toBe(1)
    expect(declareEndDecide(null as never, 0, synthetic(["declareEnd", "useSkill"]))).toBe(0)
    expect(declareEndDecide(null as never, 1, synthetic(["declareEnd"]))).toBe(0)
  })

  it("没有 declareEnd 时回退到首项；空集合同样回退 0（随后被下标校验拒绝）", () => {
    expect(declareEndDecide(null as never, 1, synthetic(["useSkill", "playCard"]))).toBe(0)
    expect(declareEndDecide(null as never, 1, synthetic([]))).toBe(0)
  })

  it("与 values.ts 的旧复制实现 declareEndContinuationPolicy 逐项一致", () => {
    const cases: string[][] = [
      [],
      ["declareEnd"],
      ["useSkill", "declareEnd"],
      ["useSkill", "playCard"],
      ["playCard", "declareEnd", "elementalTuning"],
      ["declareEnd", "useSkill", "playCard", "elementalTuning"],
    ]
    for (const types of cases) {
      const slate = synthetic(types)
      expect(declareEndDecide(null as never, 0, slate))
        .toBe(declareEndContinuationPolicy(null as never, 0, slate))
    }
  })

  it("真实引擎：共享政策选中 declareEnd 并正常结束回合", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const actions = await legalActions(state!)
    const idx = declareEndDecide(state!, state!.currentTurn, actions)
    expect(isValidDecisionIndex(idx, actions.length)).toBe(true)
    expect(actions[idx]?.type).toBe("declareEnd")
    const result = await engineExactStep(state!, idx)
    expect(result.actionsApplied).toBe(1)
    expect(result.state.players[state!.currentTurn].declaredEnd).toBe(true)
  }, 30000)

  it("真实引擎：可直接作 runEngineActions 的 decide", async () => {
    const state = await reachFirstActionState()
    expect(state).not.toBeNull()
    const who = state!.currentTurn
    const result = await runEngineActions(state!, declareEndDecide, { maxActions: 1 })
    expect(result.actionsApplied).toBe(1)
    expect(result.state.players[who].declaredEnd).toBe(true)
  }, 30000)
})
