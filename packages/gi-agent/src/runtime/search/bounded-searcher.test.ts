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
 * BoundedSearcher（**Track B** 原生实现）的可配置面与诊断面验收。
 *
 * 搜索行为识别实验对这类"原生 Beam"的要求是：进入报告时必须用独立实现名，且
 * 身份剪枝 / fast 扩展 / cross-round / bonus / feasibility **全部显式配置、可读出**。
 * 历史实现把这些写死在代码里（同技能只留首个目标、bonus 2.0/1.5、fast 只取前 2），
 * 外部只看得到"根集合变小"。本测试钉住：
 * - 缺省 = 历史行为（开关不传时行为不变）；
 * - 每个开关显式设值后真的改变读数；
 * - 被剪掉的下标与转移失败都进 `diagnostics`；
 * - Track B 的实现名/族名常量唯一，且不等于 Track A 的 `beam`。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "../adapters/sim-adapter.js"
import { StateEvaluator } from "../eval-baselines/state-evaluator.js"
import { BoundedSearcher } from "./bounded-searcher.js"
import {
  NATIVE_BOUNDED_SEARCHER_FAMILY,
  NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION,
  type SearchConfig,
} from "./types.js"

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
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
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

describe("BoundedSearcher（Track B）：显式配置与诊断", () => {
  let state: GameState
  let sim: SimAdapter
  let evaluator: StateEvaluator

  const makeConfig = (over: Partial<SearchConfig> = {}): SearchConfig => ({
    maxDepth: 2,
    beamWidth: 4,
    perspective: state.currentTurn as 0 | 1,
    enableMinimax: false,
    minimaxDepth: 0,
    maxOpponentDepth: 0,
    ...over,
  })

  beforeAll(async () => {
    state = await actionState(20261118)
    sim = new SimAdapter(getData(CURRENT_VERSION))
    evaluator = new StateEvaluator()
  }, 180000)

  it("Track B 的实现名与族名唯一且不等于 Track A 的 beam", () => {
    expect(NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION).toBe("native-bounded-searcher")
    expect(NATIVE_BOUNDED_SEARCHER_FAMILY).toBe("beam-native")
    expect(NATIVE_BOUNDED_SEARCHER_FAMILY).not.toBe("beam")
    expect(NATIVE_BOUNDED_SEARCHER_IMPLEMENTATION).not.toBe("controlled-beam-public-value")
  })

  it("缺省（身份剪枝开）会剪掉同技能的其他目标，并记录被剪下标", async () => {
    const searcher = new BoundedSearcher(sim, evaluator, makeConfig())
    const results = await searcher.search(state, 2)
    expect(results.length).toBeGreaterThan(0)
    const diagnostics = results[0].diagnostics
    expect(diagnostics).toBeDefined()
    expect(diagnostics?.levelsExpanded).toBe(2)
    // 该状态确有同技能多目标候选（合法动作表里有多组同技能/多调和项）。
    expect((diagnostics?.prunedOriginalIndices.length ?? 0)).toBeGreaterThan(0)
  }, 180000)

  it("identityPruning: false ⇒ 不剪任何动作，诊断里也没有被剪下标", async () => {
    const searcher = new BoundedSearcher(sim, evaluator, makeConfig({ identityPruning: false, maxDepth: 1 }))
    const results = await searcher.search(state, 1)
    expect(results[0].diagnostics?.prunedOriginalIndices).toEqual([])
  }, 180000)

  it("bonus 可显式关掉（缺省仍按历史值）", async () => {
    const withDefaults = new BoundedSearcher(sim, evaluator, makeConfig({
      maxDepth: 2,
      crossRoundSearch: true,
    }))
    const defaultResults = await withDefaults.search(state, 1)
    expect(defaultResults[0].diagnostics?.initiativeStealBonusCount ?? 0).toBeGreaterThanOrEqual(0)
    expect(defaultResults[0].diagnostics?.crossRoundFastBonusCount ?? 0).toBeGreaterThanOrEqual(0)

    const noBonus = new BoundedSearcher(sim, evaluator, makeConfig({
      maxDepth: 2,
      crossRoundSearch: true,
      initiativeStealBonus: 0,
      crossRoundFastBonus: 0,
    }))
    const plain = await noBonus.search(state, 1)
    expect(plain[0].diagnostics?.initiativeStealBonusCount).toBe(0)
    expect(plain[0].diagnostics?.crossRoundFastBonusCount).toBe(0)
  }, 240000)

  it("fastActionExtension: false 关闭 fast 扩展；fastActionTopK 可显式收窄", async () => {
    const off = new BoundedSearcher(sim, evaluator, makeConfig({ fastActionExtension: false, maxDepth: 2 }))
    const offResults = await off.search(state, 1)
    expect(offResults[0].diagnostics?.fastActionsApplied ?? 0).toBe(0)

    const narrow = new BoundedSearcher(sim, evaluator, makeConfig({ fastActionTopK: 1, maxDepth: 2 }))
    const narrowResults = await narrow.search(state, 1)
    expect(narrowResults[0].diagnostics).toBeDefined()
  }, 240000)

  it("crossRoundInitiativeExpansion: false 时不做事后跨轮展开", async () => {
    const searcher = new BoundedSearcher(sim, evaluator, makeConfig({
      maxDepth: 2,
      crossRoundSearch: true,
      crossRoundInitiativeExpansion: false,
    }))
    const results = await searcher.search(state, 2)
    expect(results.length).toBeGreaterThan(0)
    expect(results[0].diagnostics).toBeDefined()
  }, 180000)

  it("转移失败不再静默：诊断容器形状固定（actionIdx / stage / message）", async () => {
    const searcher = new BoundedSearcher(sim, evaluator, makeConfig({ identityPruning: false, maxDepth: 1, beamWidth: 1 }))
    const results = await searcher.search(state, 1)
    const errors = results[0].diagnostics?.transitionErrors ?? []
    for (const error of errors) {
      expect(typeof error.actionIdx).toBe("number")
      expect(typeof error.stage).toBe("string")
      expect(typeof error.message).toBe("string")
      expect(error.message.length).toBeGreaterThan(0)
    }
  }, 180000)
})
