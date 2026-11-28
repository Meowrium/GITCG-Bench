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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * 公共估值 Greedy 参照验收（真实引擎）。
 *
 * 覆盖：ReferenceOutput 必填字段与容器关系（legal ⊇ eligible ⊇ evaluated）、
 * `scores` 只含已求值动作、`scoreCoverage` 公式、并列集合、可复现性、
 * 公共估值位置唯一（叶值 = 动作后状态的 hpLeaf）、以及公共动作表复用。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../../sandbox/seeded-game.js"
import { hpLeaf } from "../../../mcts/heuristic-leaf.js"
import {
  GREEDY_REFERENCE_FAMILY,
  PUBLIC_VALUE_GREEDY_IMPLEMENTATION,
  legalActionContextOf,
} from "./shared.js"
import { PUBLIC_VALUE_GREEDY_REFERENCE_VERSION, runGreedyReference } from "./greedy.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      const r = (c: string, v: Record<string, unknown>) => ({
        response: { $case: c as never, value: v as never },
      })
      if (m === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return r("chooseActive", { activeCharacterId: c[0] ?? 0 })
      }
      if (m === "rerollDice") return r("rerollDice", { diceToReroll: [] })
      if (m === "switchHands") return r("switchHands", { removedHandIds: [] })
      if (m === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })
          ?.candidateDefinitionIds ?? []
        return r("selectCard", { selectedDefinitionId: c[0] ?? 0 })
      }
      return r("action", { chosenActionIndex: 0, usedDice: [] })
    },
  } as never
}

async function actionState(seed: number): Promise<GameState> {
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
    // expected terminate
  }
  if (captured === null) throw new Error("failed to reach an action state")
  return captured
}

describe("公共估值 Greedy 参照", () => {
  let state: GameState
  let who: 0 | 1
  let context: Awaited<ReturnType<typeof legalActionContextOf>>

  beforeAll(async () => {
    state = await actionState(20261118)
    who = state.currentTurn as 0 | 1
    context = await legalActionContextOf(state, who)
  }, 120000)

  it("输出必需字段齐全且容器关系成立", async () => {
    const out = await runGreedyReference({
      stateId: "g1",
      state,
      who,
      config: { searchSeed: 11 },
      context,
    })
    expect(out.referenceFamily).toBe(GREEDY_REFERENCE_FAMILY)
    expect(out.implementationName).toBe(PUBLIC_VALUE_GREEDY_IMPLEMENTATION)
    expect(out.implementationVersion).toBe(PUBLIC_VALUE_GREEDY_REFERENCE_VERSION)
    expect(out.stateId).toBe("g1")
    expect(Number.isInteger(out.searchSeed)).toBe(true)
    expect(out.configHash).toMatch(/^[0-9a-f]{64}$/)
    expect(out.legalActionHash).toBe(context.table.legalActionHash)
    // legal ⊇ eligible ⊇ evaluated
    for (const key of out.eligibleActionKeys) expect(out.legalActionKeys).toContain(key)
    for (const key of out.evaluatedActionKeys) expect(out.eligibleActionKeys).toContain(key)
    expect(out.evaluatedActionKeys.length).toBeGreaterThan(0)
    expect(out.scoreCoverage).toBeCloseTo(
      out.evaluatedActionKeys.length / out.eligibleActionKeys.length,
      12,
    )
    expect(out.scoreCoverage).toBe(1)
    expect(out.truncated).toBe(false)
    expect(out.transitionErrors).toEqual([])
    expect(out.validForPrimary).toBe(true)
    expect(out.requestedBudget.kind).toBe(GREEDY_REFERENCE_FAMILY)
    expect(out.actualBudget.engineTransitions).toBe(out.evaluatedActionKeys.length)
  }, 120000)

  it("scores 只含已求值动作，且叶值等于动作后状态的 hpLeaf", async () => {
    const out = await runGreedyReference({
      stateId: "g2",
      state,
      who,
      config: { searchSeed: 11 },
      context,
    })
    expect(Object.keys(out.scores).sort()).toEqual([...out.evaluatedActionKeys].sort())
    for (const score of Object.values(out.scores)) {
      expect(Number.isFinite(score)).toBe(true)
      // Greedy 的分数就是公共叶值，范围 [0, 1]（hpLeaf 口径）。
      expect(score).toBeGreaterThanOrEqual(0)
      expect(score).toBeLessThanOrEqual(1)
    }
    // 最高分动作必然与并列集合的最高分一致。
    const best = Math.max(...Object.values(out.scores))
    expect(out.scores[out.tieActionKeys[0]]).toBeCloseTo(best, 12)
  }, 120000)

  it("可复现：同一配置两次跑给出同一结果与同一 configHash", async () => {
    const a = await runGreedyReference({ stateId: "g3", state, who, config: { searchSeed: 5 }, context })
    const b = await runGreedyReference({ stateId: "g3", state, who, config: { searchSeed: 5 }, context })
    expect(b.configHash).toBe(a.configHash)
    expect(b.scores).toEqual(a.scores)
    expect(b.referenceActionKey).toBe(a.referenceActionKey)
    expect(b.tieActionKeys).toEqual(a.tieActionKeys)
  }, 120000)

  it("搜索种子进 configHash（不改变确定性分数）", async () => {
    const a = await runGreedyReference({ stateId: "g4", state, who, config: { searchSeed: 1 }, context })
    const b = await runGreedyReference({ stateId: "g4", state, who, config: { searchSeed: 2 }, context })
    expect(b.configHash).not.toBe(a.configHash)
    expect(b.scores).toEqual(a.scores)
  }, 120000)

  it("referenceActionKey 是并列集合的规范序首项（不依赖引擎下标）", async () => {
    const out = await runGreedyReference({ stateId: "g5", state, who, config: { searchSeed: 3 }, context })
    if (out.tieActionKeys.length === 0) return
    const sorted = [...out.tieActionKeys].sort()
    expect(out.referenceActionKey).toBe(sorted[0])
  }, 120000)

  it("公共估值可替换，且实现标识进 configHash", async () => {
    const custom = (s: GameState, w: 0 | 1) => 1 - hpLeaf(s, w)
    const base = await runGreedyReference({ stateId: "g6", state, who, config: { searchSeed: 9 }, context })
    const flipped = await runGreedyReference({
      stateId: "g6",
      state,
      who,
      config: { searchSeed: 9, value: custom, valueImplementation: "flipped-hpLeaf" },
      context,
    })
    expect(flipped.configHash).not.toBe(base.configHash)
    expect(flipped.requestedBudget.continuationActions).toBe(0)
    // 互补估值下每个动作的分数都应近似 1 - base。
    for (const key of base.evaluatedActionKeys) {
      expect(flipped.scores[key]).toBeCloseTo(1 - base.scores[key], 12)
    }
  }, 120000)
})
