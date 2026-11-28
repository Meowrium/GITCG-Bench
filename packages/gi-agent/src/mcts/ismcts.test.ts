// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * ISMCTS（研究参照修订版）验收测试。
 *
 * 覆盖 t10 验收：
 * - 完整动作身份进入搜索内部：保留根按 `actionKey` 唯一、跨确定化键单独保存；
 * - 固定种子 + 固定工作量可复现；主运行无墙钟停止；
 * - 截断 / 部分求值有标记，未求值动作不给默认分（0.5 也不给）；
 * - `rootRetainedOriginalIndices` / `evaluatedOriginalIndices` / `truncated` /
 *   `transitionErrors` 显式区分；访问读数三种口径自洽；
 * - 最终并列与 PUCT 同分裁决按 `actionKey`（纯函数直接验证）；
 * - 打乱引擎动作顺序不改变规范化表与哈希。
 *
 * 使用 HP-ratio 启发式叶值（无需训练权重），因此测试是自足的。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../assets-manager/src/index"
import { createSeededInitialState } from "../sandbox/seeded-game.js"
import { cloneMutableState } from "./engine-continuation.js"
import {
  InvalidDecisionIndexError,
  legalActions,
  runEngineActions,
} from "./engine-step.js"
import {
  DEFAULT_ISMCTS_CONFIG,
  ISMCTS_IMPLEMENTATION_NAME,
  evaluateIsmctsValidity,
  ismctsSearch,
  resolveRootDecisionIndex,
  selectBestRoot,
  type IsmctsResult,
} from "./ismcts.js"
import { buildCanonicalActionTable } from "../evaluation/search-behavior/action-identity/index.js"
import type { ActionInfoWithModification } from "../runtime/adapters/internal-types.js"
import { classifyAction } from "./action-grouping.js"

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

async function reachActionState(seed: number): Promise<GameState | null> {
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
    // expected
  }
  return captured
}

/** Reduce the opponent active character's HP to `hp` (synthetic lethal setup). */
function setOpponentActiveHp(state: GameState, hp: number): GameState {
  const cloned = cloneMutableState(state)
  const who = cloned.currentTurn
  const opp = (1 - who) as 0 | 1
  const oppPlayer = cloned.players[opp]
  const active = oppPlayer.characters.find((c) => c.id === oppPlayer.activeCharacterId)
    ?? oppPlayer.characters[0]
  if (active) {
    ;(active.variables as { health: number }).health = hp
  }
  return cloned
}

const hpLeaf = (state: GameState, who: 0 | 1): number => {
  const me = state.players[who]
  const opp = state.players[(1 - who) as 0 | 1]
  const aliveOpp = opp.characters.filter((c) => c.variables.alive).length
  if (aliveOpp === 0) return 1
  const aliveMe = me.characters.filter((c) => c.variables.alive).length
  if (aliveMe === 0) return 0
  const sum = (p: typeof me) => p.characters.reduce(
    (s, c) => s + (c.variables.alive ? (c.variables.health ?? 0) : 0),
    0,
  )
  const total = sum(me) + sum(opp)
  return total > 0 ? sum(me) / total : 0.5
}

// 研究口径：固定工作量 ⇒ 显式关闭墙钟（默认配置仍保留 500ms 兼容既有调用方）。
const FROZEN = {
  determinizations: 2,
  simulations: 8,
  roundActionBudget: 1,
  timeBudgetMs: undefined,
}

function assertScoreContainers(result: IsmctsResult): void {
  const evaluated = new Set(result.evaluatedOriginalIndices)
  const retained = new Set(result.rootRetainedOriginalIndices)
  expect(new Set(result.rootRetainedActionKeys).size).toBe(result.rootRetainedActionKeys.length)
  expect(new Set(result.evaluatedActionKeys).size).toBe(result.evaluatedActionKeys.length)
  for (const idx of result.rootRetainedOriginalIndices) {
    expect(idx).toBeGreaterThanOrEqual(0)
    expect(idx).toBeLessThan(result.rootActions.length)
  }
  for (const idx of result.evaluatedOriginalIndices) {
    expect(retained.has(idx)).toBe(true)
  }
  for (let i = 0; i < result.rootActions.length; i++) {
    if (evaluated.has(i)) {
      expect(result.scores[i]).not.toBeNull()
      expect(Number.isFinite(result.scores[i])).toBe(true)
      expect(Number.isFinite(result.meanQ[i])).toBe(true)
    } else {
      // 未求值：没有默认分（尤其不是 0 / 0.5），Q 也不参与
      expect(result.scores[i]).toBeNull()
      expect(Number.isNaN(result.meanQ[i])).toBe(true)
      expect(result.visitDistribution[i]).toBe(0)
    }
  }
}

describe("ISMCTS 固定工作量与诊断（真实引擎）", () => {
  it("默认配置保留墙钟（兼容非实验调用方），实验路径显式传 undefined", () => {
    // t3 兼容性钉扎：既有调用方（plan-player-io 门控搜索 / plan:eval / mcts CLI）
    // 都显式传自己的 timeBudgetMs；默认值保持 500ms 不改变它们的语义。
    expect(DEFAULT_ISMCTS_CONFIG.timeBudgetMs).toBe(500)
    // 研究路径的冻结配置必须显式写 undefined（见 references/ismcts.ts 与 FROZEN）。
    expect(FROZEN.timeBudgetMs).toBeUndefined()
  })

  it("单动作早退：兼容历史零开销路径，但不给任何分数", async () => {
    const state = await reachActionState(2024)
    expect(state).not.toBeNull()
    const who = state!.currentTurn
    const actions = await legalActions(state!)
    expect(actions.length).toBeGreaterThan(1)
    const onlyOne = [actions[0]!]
    const result = await ismctsSearch(state!, who, hpLeaf, {
      config: { ...FROZEN, seed: 99 },
      rootActions: onlyOne,
    })
    // 历史行为：不跑确定化、访问分布为 [1]、直接返回唯一动作。
    expect(result.earlyReturn).toBe("single-legal-action")
    expect(result.determinizationsRun).toBe(0)
    expect(result.engineTransitions).toBe(0)
    expect(result.bestActionIndex).toBe(0)
    expect(result.visitDistribution).toEqual([1])
    // 诚实读数：没有任何"求值分"，也不进主指标。
    expect(result.scores).toEqual([null])
    expect(Number.isNaN(result.meanQ[0])).toBe(true)
    expect(result.evaluatedOriginalIndices).toEqual([])
    expect(result.validForPrimary).toBe(false)
    expect(result.primaryInvalidReasons).toContain("single-legal-action")
  }, 120000)

  it("固定种子 + 固定工作量可复现，且预算/集合读数完整", async () => {
    const state = await reachActionState(2024)
    expect(state).not.toBeNull()
    const who = state!.currentTurn
    const opts = { config: { ...FROZEN, seed: 987654321, pwAlpha: 1 } }
    const first = await ismctsSearch(state!, who, hpLeaf, opts)
    const second = await ismctsSearch(state!, who, hpLeaf, opts)

    expect(first.implementationName).toBe(ISMCTS_IMPLEMENTATION_NAME)
    expect(first.truncated).toBe(false)
    expect(first.truncatedReason).toBeNull()
    expect(first.determinizationsRun).toBe(FROZEN.determinizations)
    expect(first.actualBudget.determinizationsRun).toBe(first.determinizationsRun)
    expect(first.actualBudget.engineTransitions).toBeGreaterThan(0)
    expect(first.requestedBudget.searchSeed).toBe(987654321)
    expect(first.actualBudget.searchSeed).toBe(987654321)
    expect(first.requestedBudget.simulations).toBe(FROZEN.simulations)
    expect(first.requestedBudget.determinizations).toBe(FROZEN.determinizations)
    expect(first.requestedBudget.roundActionBudget).toBe(FROZEN.roundActionBudget)
    expect(first.requestedBudget.pwAlpha).toBe(1)
    expect(first.requestedBudget.rootWidth).toBe(first.rootRetainedOriginalIndices.length)

    expect(second.evaluatedActionKeys).toEqual(first.evaluatedActionKeys)
    expect(second.visitDistribution).toEqual(first.visitDistribution)
    expect(second.bestActionIndex).toBe(first.bestActionIndex)
    expect(second.legalActionHash).toBe(first.legalActionHash)
    expect(second.crossDeterminizationDiagnostics).toEqual(first.crossDeterminizationDiagnostics)
    expect(second.transitionErrors).toEqual(first.transitionErrors)

    assertScoreContainers(first)
    expect(first.validForPrimary).toBe(true)
    expect(first.primaryInvalidReasons).toEqual([])
    expect(first.scoreCoverage).toBe(1)
  }, 120000)

  it("墙钟截断：标记 truncated、未求值动作不给默认分、不进入主指标", async () => {
    const state = await reachActionState(2024)
    const who = state!.currentTurn
    const result = await ismctsSearch(state!, who, hpLeaf, {
      config: { ...FROZEN, determinizations: 8, seed: 555, pwAlpha: 1, timeBudgetMs: 1 },
    })
    expect(result.truncated).toBe(true)
    expect(result.truncatedReason).toBe("time-budget-exceeded")
    expect(result.validForPrimary).toBe(false)
    expect(result.primaryInvalidReasons).toContain("time-budget-exceeded")
    expect(result.determinizationsRun).toBeLessThan(8)
    // 截断后仍不得用 0.5 或 0 冒充未求值的动作
    assertScoreContainers(result)
    if (result.evaluatedOriginalIndices.length === 0) {
      expect(result.scores.every((s) => s === null)).toBe(true)
      expect(result.bestActionIndex).toBe(-1)
      expect(result.bestAction).toBeNull()
    }
  }, 120000)

  it("打乱引擎动作顺序不改变搜索结果（最终选择按 actionKey）", async () => {
    const state = await reachActionState(2024)
    const who = state!.currentTurn
    const actions = await legalActions(state!)
    const config = { ...FROZEN, seed: 24680, pwAlpha: 1 }
    const forward = await ismctsSearch(state!, who, hpLeaf, { config, rootActions: actions })
    const reversed = await ismctsSearch(state!, who, hpLeaf, {
      config,
      rootActions: actions.slice().reverse(),
    })
    const keyByIndex = (result: IsmctsResult, index: number): string | undefined =>
      result.canonicalActionTable.entries.find((e) => e.originalIndex === index)?.actionKey
    expect(keyByIndex(reversed, reversed.bestActionIndex))
      .toBe(keyByIndex(forward, forward.bestActionIndex))
    expect(reversed.legalActionHash).toBe(forward.legalActionHash)
    expect(reversed.evaluatedActionKeys).toEqual(forward.evaluatedActionKeys)
    expect(reversed.rootRetainedActionKeys).toEqual(forward.rootRetainedActionKeys)
    // 按 actionKey 对齐后，访问量与 Q 逐项一致
    const alignedVisits = (result: IsmctsResult): Record<string, number> => {
      const out: Record<string, number> = {}
      for (const entry of result.canonicalActionTable.entries) {
        out[entry.actionKey] = result.rawVisitSum[entry.originalIndex] ?? 0
      }
      return out
    }
    expect(alignedVisits(reversed)).toEqual(alignedVisits(forward))
  }, 120000)

  it("转移/叶值失败写 transitionErrors，不用确定化叶值冒充已求值", async () => {
    const state = await reachActionState(2024)
    const who = state!.currentTurn
    const result = await ismctsSearch(state!, who, () => {
      throw new Error("synthetic leaf failure")
    }, {
      config: { ...FROZEN, seed: 13579, pwAlpha: 1 },
    })
    expect(result.transitionErrors.length).toBeGreaterThan(0)
    expect(result.transitionErrors[0].message).toContain("synthetic leaf failure")
    expect(result.transitionErrors[0].phase).toBe("leaf")
    expect(result.evaluatedOriginalIndices).toEqual([])
    expect(result.scores.every((s) => s === null)).toBe(true)
    expect(result.meanQ.every((q) => Number.isNaN(q))).toBe(true)
    expect(result.validForPrimary).toBe(false)
    expect(result.primaryInvalidReasons).toContain("transition-failed")
    expect(result.primaryInvalidReasons).toContain("no-evaluated-action")
  }, 120000)

  it("访问读数三种口径自洽，且保留根只含唯一 actionKey", async () => {
    const state = await reachActionState(2024)
    const result = await ismctsSearch(state!, state!.currentTurn, hpLeaf, {
      config: { ...FROZEN, seed: 11, pwAlpha: 1 },
    })
    const total = result.rawVisitSum.reduce((s, v) => s + v, 0)
    expect(total).toBeGreaterThan(0)
    expect(result.visitProbabilityNormalizedByActualTotal.reduce((s, v) => s + v, 0))
      .toBeCloseTo(1)
    expect(result.rawVisitSum).toEqual(result.visitDistribution)
    for (let i = 0; i < result.rawVisitSum.length; i++) {
      expect(result.visitMeanPerDeterminization[i] * result.actualBudget.determinizationsRun)
        .toBeCloseTo(result.rawVisitSum[i])
    }
    // 保留根键必须都在合法动作表里
    expect(new Set(result.rootRetainedActionKeys).size).toBe(result.rootRetainedActionKeys.length)
    const legal = new Set(result.legalActionKeys)
    for (const key of result.rootRetainedActionKeys) expect(legal.has(key)).toBe(true)
  }, 120000)

  it("同技能不同目标在搜索内部不合并：两个保留根、两个键，映射失败不取首项", async () => {
    const state = await reachActionState(2024)
    const who = state!.currentTurn
    const actions = await legalActions(state!)
    const base = actions.find((a) => a.type === "useSkill")
    expect(base).toBeDefined()
    const characters = [...state!.players[0].characters, ...state!.players[1].characters]
    const occupied = new Set(base!.type === "useSkill" ? base!.targets.map((t) => t.id) : [])
    const freeTargets = characters.filter((c) => !occupied.has(c.id))
    expect(freeTargets.length).toBeGreaterThanOrEqual(2)
    // 同一技能、两个不同角色目标：引擎侧的"同技能多目标"形态。
    const cloneWith = (targetId: number): ActionInfoWithModification => {
      const target = characters.find((c) => c.id === targetId)!
      return { ...base!, targets: [target] } as ActionInfoWithModification
    }
    const pair = [cloneWith(freeTargets[0].id), cloneWith(freeTargets[1].id)]
    const config = {
      determinizations: 1,
      simulations: 8,
      roundActionBudget: 0,
      pwAlpha: 1,
      seed: 4242,
    }

    const forward = await ismctsSearch(state!, who, hpLeaf, {
      config: { ...config, timeBudgetMs: undefined },
      rootActions: pair,
    })
    const reversed = await ismctsSearch(state!, who, hpLeaf, {
      config: { ...config, timeBudgetMs: undefined },
      rootActions: [pair[1], pair[0]],
    })

    // 1) 目标不同 ⇒ 两个不同的 actionKey，且都不是歧义键（不合并）
    expect(forward.canonicalActionTable.entries.length).toBe(2)
    expect(forward.canonicalActionTable.ambiguousActionKeys).toEqual([])
    expect(forward.canonicalActionTable.duplicates).toEqual([])
    expect(new Set(forward.rootRetainedActionKeys).size).toBe(2)
    expect(forward.rootRetainedOriginalIndices.slice().sort()).toEqual([0, 1])
    // 2) 跨确定化键也不同（不在公开身份上退化成同一个）
    expect(new Set(forward.canonicalActionTable.entries.map((e) => e.crossDeterminizationKey)).size)
      .toBe(2)
    // 3) 每个保留根要么真的求值，要么留下映射诊断：不取首项、不拿 det 叶值冒充已求值
    for (const key of forward.rootRetainedActionKeys) {
      const evaluated = forward.evaluatedActionKeys.includes(key)
      const diagnosed = forward.crossDeterminizationDiagnostics.some(
        (d) => d.actionKey === key && d.code === "cross-determinization-unmapped",
      )
      expect(evaluated || diagnosed).toBe(true)
    }
    // 4) 倒序输入同一组候选 ⇒ 同一张表、同一保留集合（最终裁决按 actionKey）
    expect(reversed.legalActionHash).toBe(forward.legalActionHash)
    expect([...reversed.rootRetainedActionKeys].sort())
      .toEqual([...forward.rootRetainedActionKeys].sort())
    expect(reversed.canonicalActionTable.ambiguousActionKeys).toEqual([])
  }, 120000)

  it("打乱引擎动作顺序不改变规范化表与 legalActionHash", async () => {
    const state = await reachActionState(2024)
    const actions = await legalActions(state!)
    const table = buildCanonicalActionTable(actions, { state: state!, who: state!.currentTurn })
    const shuffled = actions.slice().reverse()
    const shuffledTable = buildCanonicalActionTable(shuffled, {
      state: state!,
      who: state!.currentTurn,
    })
    expect(shuffledTable.legalActionHash).toBe(table.legalActionHash)
    expect(shuffledTable.actionKeys).toEqual(table.actionKeys)
    expect(shuffledTable.entries.map((e) => e.readableIdentityJson))
      .toEqual(table.entries.map((e) => e.readableIdentityJson))
  }, 120000)

  it("斩杀位：固定工作量下仍选中斩杀动作且 Q 反映胜势", async () => {
    const seeds = [101, 202, 303, 404]
    let lethalHits = 0
    for (const seed of seeds) {
      const base = await reachActionState(seed)
      if (!base) continue
      const lethal = setOpponentActiveHp(base, 1)
      const actions = await legalActions(lethal)
      const hasLethalFamily = actions.some(
        (a) => a.type === "useSkill" && classifyAction(a) !== "energy_build",
      ) || actions.some((a) => a.type === "useSkill")
      if (!hasLethalFamily) continue

      const res = await ismctsSearch(lethal, lethal.currentTurn, hpLeaf, {
        // 研究口径：固定工作量 ⇒ 显式关闭墙钟（默认 500ms 会截断到 1–2 个确定化，
        // 令 Q 读数偏弱；这不是搜索本身的行为）。
        config: {
          determinizations: 4,
          simulations: 64,
          roundActionBudget: 1,
          pwAlpha: 1,
          seed: 7,
          timeBudgetMs: undefined,
        },
      })
      const chosen = res.bestAction
      const bestScore = res.scores[res.bestActionIndex]
      if (
        chosen && chosen.type === "useSkill" &&
        bestScore !== null && bestScore !== undefined && bestScore >= 0.6
      ) {
        lethalHits++
      }
    }
    expect(lethalHits).toBeGreaterThanOrEqual(3)
  }, 180000)
})

describe("根动作下标校验（不自钳位）", () => {
  it("合法下标原值返回；越界 / 负数 / 非整数一律 -1", () => {
    expect(resolveRootDecisionIndex(0, 3)).toBe(0)
    expect(resolveRootDecisionIndex(2, 3)).toBe(2)
    expect(resolveRootDecisionIndex(3, 3)).toBe(-1)
    expect(resolveRootDecisionIndex(-1, 3)).toBe(-1)
    expect(resolveRootDecisionIndex(Number.NaN, 3)).toBe(-1)
    expect(resolveRootDecisionIndex(1.5, 3)).toBe(-1)
    expect(resolveRootDecisionIndex(0, 0)).toBe(-1)
  })

  it("-1 传给引擎会显式抛错，绝不改选首项", async () => {
    const state = await reachActionState(2024)
    expect(state).not.toBeNull()
    // 用 -1 当根下标：`runEngineActions` 必须抛 InvalidDecisionIndexError。
    await expect(
      runEngineActions(state!, () => resolveRootDecisionIndex(99, 2), { maxActions: 1 }),
    ).rejects.toBeInstanceOf(InvalidDecisionIndexError)
  }, 120000)
})

describe("纯函数裁决", () => {
  it("最终根选择：访问量 → 平均 Q → actionKey 升序", () => {
    expect(selectBestRoot([
      { actionKey: "bb", totalVisits: 10, meanQ: 0.5 },
      { actionKey: "aa", totalVisits: 10, meanQ: 0.5 },
    ])).toBe(1)
    expect(selectBestRoot([
      { actionKey: "aa", totalVisits: 9, meanQ: 0.9 },
      { actionKey: "bb", totalVisits: 10, meanQ: 0.1 },
    ])).toBe(1)
    expect(selectBestRoot([
      { actionKey: "aa", totalVisits: 10, meanQ: 0.7 },
      { actionKey: "bb", totalVisits: 10, meanQ: 0.6 },
    ])).toBe(0)
    // 未求值动作不参与（只有已求值动作可被选中）
    expect(selectBestRoot([
      { actionKey: "aa", totalVisits: 100, meanQ: Number.NaN },
      { actionKey: "bb", totalVisits: 1, meanQ: 0.1 },
    ])).toBe(1)
    expect(selectBestRoot([{ actionKey: "aa", totalVisits: 0, meanQ: Number.NaN }])).toBe(-1)
  })

  it("可用性判定：任一失败条件都不得进入主指标", () => {
    const complete = {
      truncated: false,
      transitionErrorCount: 0,
      crossDeterminizationDiagnosticCount: 0,
      determinizationsRun: 4,
      requestedDeterminizations: 4,
      evaluatedCount: 5,
      retainedCount: 5,
      ambiguousActionKeyCount: 0,
      failedIdentityCount: 0,
    }
    expect(evaluateIsmctsValidity(complete)).toEqual({ validForPrimary: true, invalidReasons: [] })
    expect(evaluateIsmctsValidity({ ...complete, truncated: true }).validForPrimary).toBe(false)
    expect(evaluateIsmctsValidity({ ...complete, transitionErrorCount: 1 }).invalidReasons)
      .toContain("transition-failed")
    expect(evaluateIsmctsValidity({ ...complete, crossDeterminizationDiagnosticCount: 1 }).invalidReasons)
      .toContain("cross-determinization-unmapped")
    expect(evaluateIsmctsValidity({ ...complete, determinizationsRun: 3 }).invalidReasons)
      .toContain("partial-evaluation")
    expect(evaluateIsmctsValidity({ ...complete, evaluatedCount: 4 }).invalidReasons)
      .toContain("partial-evaluation")
    expect(evaluateIsmctsValidity({ ...complete, evaluatedCount: 0, retainedCount: 0 }).invalidReasons)
      .toContain("no-evaluated-action")
    expect(evaluateIsmctsValidity({ ...complete, ambiguousActionKeyCount: 1 }).invalidReasons)
      .toContain("ambiguous-action-identity")
    expect(evaluateIsmctsValidity({ ...complete, failedIdentityCount: 1 }).invalidReasons)
      .toContain("missing-action-identity")
  })
})
