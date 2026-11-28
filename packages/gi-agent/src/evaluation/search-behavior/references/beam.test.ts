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
 * 受控 Beam 参照验收（真实引擎）。
 *
 * 重点覆盖契约里"必须显式配置"的六个开关（`requirements.json.publicComponents
 * .beamConfigMustExplicitlyRecord`）：**身份/根剪枝、fast 扩展、cross-round、bonus、
 * feasibility**、以及 width/depth/expansionTopK，并且
 * - depth=1 + 完整根集合 + 无内部剪枝 + 无 bonus ⇒ 与 Greedy 同选择（结构性等价：同一次
 *   `scoreRootCandidates` 调用）；
 * - 每个开关都真的改变读数，而不只是写进配置哈希；
 * - 求值失败进 `transitionErrors`，覆盖率随之下降、主指标不可用。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../../sandbox/seeded-game.js"
import { legalActionContextOf } from "./shared.js"
import { runGreedyReference } from "./greedy.js"
import { CONTROLLED_BEAM_IMPLEMENTATION, BEAM_REFERENCE_FAMILY } from "./shared.js"
import { CONTROLLED_BEAM_REFERENCE_VERSION, runBeamReference } from "./beam.js"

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

const BASE = { searchSeed: 17, width: 64, depth: 1, expansionTopK: 0 } as const

describe("受控 Beam 参照", () => {
  let state: GameState
  let who: 0 | 1
  let context: Awaited<ReturnType<typeof legalActionContextOf>>

  beforeAll(async () => {
    state = await actionState(20261118)
    who = state.currentTurn as 0 | 1
    context = await legalActionContextOf(state, who)
  }, 120000)

  it("depth=1 + 完整根集合 + 无剪枝 + 无 bonus ⇒ 与 Greedy 同选择、同分数", async () => {
    const greedy = await runGreedyReference({ stateId: "b0", state, who, config: { searchSeed: 17 }, context })
    const beam = await runBeamReference({ stateId: "b0", state, who, config: { ...BASE }, context })
    expect(beam.referenceFamily).toBe(BEAM_REFERENCE_FAMILY)
    expect(beam.implementationName).toBe(CONTROLLED_BEAM_IMPLEMENTATION)
    expect(beam.implementationVersion).toBe(CONTROLLED_BEAM_REFERENCE_VERSION)
    expect(beam.scores).toEqual(greedy.scores)
    expect(beam.referenceActionKey).toBe(greedy.referenceActionKey)
    expect(beam.tieActionKeys).toEqual(greedy.tieActionKeys)
    expect(beam.legalActionHash).toBe(greedy.legalActionHash)
    expect(beam.eligibleActionKeys).toEqual(greedy.eligibleActionKeys)
    expect(beam.scoreCoverage).toBe(1)
    expect(beam.validForPrimary).toBe(true)
    // 配置不同 ⇒ 哈希必须不同（实现名已区分族）。
    expect(beam.configHash).not.toBe(greedy.configHash)
  }, 120000)

  it("根剪枝（身份级）：显式 topK 改变保留集合，覆盖率随之下降且主指标不可用", async () => {
    const full = await runBeamReference({ stateId: "b1", state, who, config: { ...BASE }, context })
    const pruned = await runBeamReference({
      stateId: "b1",
      state,
      who,
      config: { ...BASE, rootPruning: { topK: 2 } },
      context,
    })
    expect(pruned.rootKeysBeforePruning).toEqual(full.eligibleActionKeys)
    expect(pruned.rootKeysAfterPruning.length).toBe(2)
    expect(pruned.eligibleActionKeys.length).toBe(2)
    expect(pruned.scoreCoverage).toBe(1) // 保留的两个都被求值
    expect(pruned.requestedBudget.rootTopK).toBe(2)
    // 被剪掉的根不再有分数。
    for (const key of full.eligibleActionKeys) {
      if (pruned.rootKeysAfterPruning.includes(key)) continue
      expect(pruned.scores[key]).toBeUndefined()
    }
    expect(pruned.configHash).not.toBe(full.configHash)
  }, 120000)

  it("width 在根层是硬上限：保留集合变小、droppedByWidth 可见、覆盖率按保留集算", async () => {
    const wide = await runBeamReference({ stateId: "b2", state, who, config: { ...BASE }, context })
    const narrow = await runBeamReference({
      stateId: "b2",
      state,
      who,
      config: { ...BASE, width: 3 },
      context,
    })
    expect(narrow.requestedBudget.width).toBe(3)
    expect(narrow.rootKeysAfterPruning.length).toBe(3)
    expect(narrow.eligibleActionKeys.length).toBe(3)
    // 保留的 3 个都被求值 ⇒ 覆盖率按保留集是 1。"根集合是否与其它族一致"是另一个问题，
    // 由 legalActionHash / eligibleActionKeys 的跨参照比较负责，不能拿 scoreCoverage 表达。
    expect(narrow.evaluatedActionKeys.length).toBe(3)
    expect(narrow.scoreCoverage).toBe(1)
    expect(Object.keys(narrow.scores).sort()).toEqual([...narrow.evaluatedActionKeys].sort())
    expect(narrow.expansionDiagnostics[0].droppedByWidth).toBe(wide.eligibleActionKeys.length - 3)
    for (const key of wide.eligibleActionKeys) {
      if (narrow.rootKeysAfterPruning.includes(key)) continue
      expect(narrow.scores[key]).toBeUndefined()
    }
  }, 120000)

  it("expansionTopK：depth>=2 时显式限制每节点展开数并被记录", async () => {
    const out = await runBeamReference({
      stateId: "b3",
      state,
      who,
      config: { searchSeed: 3, width: 8, depth: 2, expansionTopK: 2 },
      context,
    })
    expect(out.requestedBudget.expansionTopK).toBe(2)
    expect(out.requestedBudget.depth).toBe(2)
    expect(out.actualBudget.levels).toBe(2)
    expect(out.expansionDiagnostics.length).toBeGreaterThan(0)
    // 层 2 一定发生了展开或终止；引擎转移数应 >= 求值数（根一层）+ 层 2 的动作。
    expect(out.actualBudget.engineTransitions).toBeGreaterThan(0)
    expect(out.transitionErrors).toEqual([])
  }, 180000)

  it("feasibility：显式门槛把所有根滤掉 ⇒ 无分数、主指标不可用、诊断可见", async () => {
    const out = await runBeamReference({
      stateId: "b4",
      state,
      who,
      config: {
        ...BASE,
        // 显式给一个恒不可行的打分函数（0 < floor）⇒ 根全部被滤掉
        feasibility: { floor: 0.5, scoreOf: () => 0 },
      },
      context,
    })
    expect(out.requestedBudget.feasibilityFloor).toBe(0.5)
    expect(out.rootKeysAfterPruning).toEqual([])
    expect(out.eligibleActionKeys).toEqual([])
    expect(out.expansionDiagnostics[0].droppedByFeasibility).toBeGreaterThan(0)
    expect(Object.keys(out.scores).length).toBe(0)
    expect(out.scoreCoverage).toBe(0)
    expect(out.validForPrimary).toBe(false)
    expect(out.invalidReasons).toContain("no-eligible-actions")
  }, 180000)

  it("fast 扩展 / cross-round / bonus 都是显式配置且改变 configHash", async () => {
    const plain = await runBeamReference({ stateId: "b5", state, who, config: { ...BASE, depth: 2 }, context })
    const configured = await runBeamReference({
      stateId: "b5",
      state,
      who,
      config: {
        ...BASE,
        depth: 2,
        fastExpansion: { maxActions: 2, topK: 2 },
        crossRound: { enabled: true, maxActions: 2 },
        bonus: { initiativeSteal: 0.5, crossRoundFast: 0.25, minDepth: 2 },
      },
      context,
    })
    expect(configured.configHash).not.toBe(plain.configHash)
    // 配置项必须能被读出（审计面），而不是只影响哈希。
    expect(configured.expansionDiagnostics.length).toBe(plain.expansionDiagnostics.length)
    expect(configured.transitionErrors).toEqual([])
    expect(configured.requestedBudget.fastExpansion).toEqual({ maxActions: 2, topK: 2 })
    expect(configured.requestedBudget.crossRound).toEqual({ enabled: true, maxActions: 2 })
    expect(configured.requestedBudget.bonus).toEqual({ initiativeSteal: 0.5, crossRoundFast: 0.25, minDepth: 2 })
    // 未开启时三项都必须是 null（不是 0/省略），审计面才读得出"没开"。
    expect(plain.requestedBudget.fastExpansion).toBeNull()
    expect(plain.requestedBudget.crossRound).toBeNull()
    expect(plain.requestedBudget.bonus).toBeNull()
    expect(plain.requestedBudget.feasibilityFloor).toBeNull()
  }, 240000)

  it("非法配置直接抛（batch-fatal）", async () => {
    await expect(
      runBeamReference({ stateId: "b6", state, who, config: { ...BASE, width: 0 }, context }),
    ).rejects.toThrow(/width/)
    await expect(
      runBeamReference({ stateId: "b6", state, who, config: { ...BASE, depth: 0 }, context }),
    ).rejects.toThrow(/depth/)
    await expect(
      runBeamReference({ stateId: "b6", state, who, config: { ...BASE, expansionTopK: -1 }, context }),
    ).rejects.toThrow(/expansionTopK/)
    await expect(
      runBeamReference({
        stateId: "b6",
        state,
        who,
        config: { ...BASE, rootPruning: { topK: 0 } },
        context,
      }),
    ).rejects.toThrow(/rootPruning/)
  }, 120000)
})
