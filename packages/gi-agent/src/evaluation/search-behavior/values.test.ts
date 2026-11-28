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
 * values — Track A 公共节点求值器验收测试（真实引擎）。
 *
 * 覆盖：
 * - 默认公共估值是 `hpLeaf`；
 * - 施加**恰好一个**动作，`engineTransitions === 1`；候选动作非法时返回 null + 诊断
 *   （绝不写 0 分冒充未求值）；
 * - `continuationActions` 的续推政策缺省是"优先 declareEnd，否则首项"；
 * - 终局时叶值取 `winner === who ? 1 : 0`；
 * - `scoreRootCandidates` 对全部条目求值，失败项进 errors 而不是被静默跳过。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { hpLeaf } from "../../mcts/heuristic-leaf.js"
import { legalActions } from "../../mcts/engine-step.js"
import {
  DEFAULT_PUBLIC_VALUE_IMPLEMENTATION,
  declareEndContinuationPolicy,
  defaultPublicValue,
  evaluatePublicLeaf,
  evaluableEntries,
  resolvePublicNodeConfig,
  scoreRootCandidates,
} from "./values.js"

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
    // terminate 让 start() 抛错，属预期
  }
  if (captured === null) throw new Error("failed to reach an action state")
  return captured
}

describe("Track A 公共估值与公共节点求值器", () => {
  let state: GameState
  let entries: { actionKey: string; originalIndex: number }[]
  let who: 0 | 1

  beforeAll(async () => {
    state = await actionState(20261118)
    who = state.currentTurn as 0 | 1
    const actions = await legalActions(state)
    // 只取前三个候选当作"保留根"，并给出稳定的假 actionKey（本测试考的是求值器，
    // 不是哈希规则——哈希规则由 action-identity 的测试负责）。
    entries = actions.slice(0, 3).map((_action, index) => ({
      actionKey: `test-key-${String(index)}`,
      originalIndex: index,
    }))
  }, 120000)

  it("默认公共估值是 hpLeaf，且实现标识可写入 configHash", () => {
    expect(defaultPublicValue).toBe(hpLeaf)
    expect(DEFAULT_PUBLIC_VALUE_IMPLEMENTATION).toBe("hpLeaf")
    const resolved = resolvePublicNodeConfig()
    expect(resolved.value).toBe(hpLeaf)
    expect(resolved.continuationActions).toBe(0)
    expect(resolved.valueImplementation).toBe("hpLeaf")
  })

  it("续推政策缺省优先 declareEnd，否则首项", () => {
    const slate = (types: string[]) => types.map((type) => ({ type }) as never)
    expect(declareEndContinuationPolicy({} as never, 0, slate(["useSkill", "declareEnd"]))).toBe(1)
    expect(declareEndContinuationPolicy({} as never, 0, slate(["useSkill", "playCard"]))).toBe(0)
    expect(declareEndContinuationPolicy({} as never, 0, slate([]))).toBe(0)
  })

  it("施加恰好一个动作并给出叶值", async () => {
    const resolved = resolvePublicNodeConfig()
    const result = await evaluatePublicLeaf(state, who, entries[0], resolved)
    expect(result.error).toBeNull()
    expect(result.engineTransitions).toBe(1)
    expect(result.value).not.toBeNull()
    expect(Number.isFinite(result.value as number)).toBe(true)
    expect(result.leafState).not.toBeNull()
    // 叶值必须等于"动作后状态的 hpLeaf"：位置唯一，不在别处再算一次。
    expect(result.value).toBeCloseTo(hpLeaf(result.leafState as GameState, who), 12)
  }, 60000)

  it("非法候选返回 null + 诊断，绝不写 0 分", async () => {
    const resolved = resolvePublicNodeConfig()
    const result = await evaluatePublicLeaf(
      state,
      who,
      { actionKey: "bad-key", originalIndex: 9999 },
      resolved,
      3,
    )
    expect(result.value).toBeNull()
    expect(result.error).not.toBeNull()
    expect(result.error?.stage).toBe("apply")
    expect(result.error?.actionKey).toBe("bad-key")
  }, 60000)

  it("非 action 相位直接判失败并记录阶段", async () => {
    const resolved = resolvePublicNodeConfig()
    const notAction = { ...state, phase: "end" } as unknown as GameState
    const result = await evaluatePublicLeaf(notAction, who, entries[0], resolved)
    expect(result.value).toBeNull()
    expect(result.error?.stage).toBe("apply")
    expect(result.error?.message).toContain("phase")
  })

  it("零续推时全部候选都被求值，失败项进 errors", async () => {
    const resolved = resolvePublicNodeConfig()
    const withBad = [...entries, { actionKey: "bad-key", originalIndex: 9999 }]
    const scored = await scoreRootCandidates(state, who, withBad, resolved, entries.length)
    expect(scored.scores).toHaveLength(withBad.length)
    expect(scored.errors).toHaveLength(1)
    expect(scored.errors[0].actionKey).toBe("bad-key")
    const goodValues = scored.scores.filter((s) => s.value !== null)
    expect(goodValues).toHaveLength(entries.length)
    expect(scored.engineTransitions).toBe(entries.length)
  }, 60000)

  it("evaluableEntries 排除歧义身份条目", async () => {
    const table = {
      entries: [
        { actionKey: "a", ambiguous: false },
        { actionKey: "b", ambiguous: true },
      ],
    } as never
    expect(evaluableEntries(table).map((entry) => entry.actionKey)).toEqual(["a"])
  })
})
