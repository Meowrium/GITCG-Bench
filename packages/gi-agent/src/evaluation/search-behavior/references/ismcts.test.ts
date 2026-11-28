// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * ISMCTS 参照适配层验收测试（真实引擎，固定种子 + 固定工作量）。
 *
 * 覆盖：
 * - ReferenceOutput 必填字段与容器关系（legal ⊇ eligible ⊇ evaluated）；
 * - `scores` 只含已求值动作、`scoreCoverage` 公式、并列集合按 actionKey；
 * - 固定种子 + 固定工作量可复现；
 * - 主运行没有墙钟停止（`truncated=false`），请求预算字段不含 `timeBudgetMs`；
 * - 适配层只输出参照结果（无分类 / 一致率字段）。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../../sandbox/seeded-game.js"
import { selectBestRoot } from "../../../mcts/ismcts.js"
import { PRIMARY_QUEUE, evaluateAgreementPoint } from "../metrics/agreement.js"
import { selectTieSet } from "../action-identity/index.js"
import { compareUtf8 } from "../action-identity/index.js"
import {
  DEFAULT_ISMCTS_REFERENCE_CONFIG,
  ISMCTS_REFERENCE_FAMILY,
  ISMCTS_REFERENCE_VERSION,
  choiceOutcomeOfCandidates,
  qFractionOf,
  runIsmctsReference,
  type ChoiceCandidate,
  type ReferenceOutput,
} from "./ismcts.js"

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
    // expected terminate
  }
  return captured
}

/** 固定工作量 + 全根保留（pwAlpha=1, simulations >= 根宽）。 */
const FROZEN_CONFIG = {
  determinizations: 1,
  simulations: 32,
  roundActionBudget: 1,
  pwAlpha: 1,
}

describe("runIsmctsReference（真实引擎，固定工作量）", () => {
  let state: GameState
  let output: ReferenceOutput

  beforeAll(async () => {
    const reached = await reachActionState(2024)
    if (!reached) throw new Error("failed to reach an action-phase state")
    state = reached
    output = await runIsmctsReference({
      stateId: "state-test-1",
      state,
      who: state.currentTurn,
      config: FROZEN_CONFIG,
      searchSeed: 123456789,
    })
  }, 120000)

  it("必填字段齐全且容器关系成立", () => {
    expect(output.stateId).toBe("state-test-1")
    expect(output.referenceFamily).toBe(ISMCTS_REFERENCE_FAMILY)
    expect(output.implementationName).toBe("current-ismcts-short-rollout-puct-fixed-identity")
    expect(output.implementationVersion).toBe(ISMCTS_REFERENCE_VERSION)
    expect(output.configHash).toMatch(/^[0-9a-f]{64}$/)
    expect(output.legalActionHash).toMatch(/^[0-9a-f]{64}$/)
    expect(output.searchSeed).toBe(123456789)

    expect(output.legalActionKeys.length).toBeGreaterThan(1)
    const legal = new Set(output.legalActionKeys)
    const eligible = new Set(output.eligibleActionKeys)
    for (const key of output.eligibleActionKeys) expect(legal.has(key)).toBe(true)
    for (const key of output.evaluatedActionKeys) expect(eligible.has(key)).toBe(true)
    // pwAlpha=1 且 simulations >= 根宽 ⇒ 主曲线不剪根
    expect(output.eligibleActionKeys).toEqual(output.legalActionKeys)
  })

  it("scores 只含已求值动作，scoreCoverage 按公式", () => {
    const evaluated = new Set(output.evaluatedActionKeys)
    expect(Object.keys(output.scores).sort()).toEqual([...evaluated].sort())
    for (const [key, score] of Object.entries(output.scores)) {
      expect(evaluated.has(key)).toBe(true)
      expect(Number.isFinite(score)).toBe(true)
    }
    expect(output.scoreCoverage).toBeCloseTo(
      output.evaluatedActionKeys.length / output.eligibleActionKeys.length,
    )
    // 未求值动作不得出现在任何分数容器里
    for (const key of output.legalActionKeys) {
      if (!evaluated.has(key)) {
        expect(output.scores[key]).toBeUndefined()
        expect(output.auxiliaryScores.qMean[key]).toBeUndefined()
      }
    }
  })

  it("referenceActionKey 取并列集合的 actionKey 首项，并列集合升序且只含已求值动作", () => {
    expect(output.tieActionKeys.length).toBeGreaterThanOrEqual(1)
    const sorted = output.tieActionKeys.slice().sort()
    expect(output.tieActionKeys).toEqual(sorted)
    expect(output.referenceActionKey).toBe(output.tieActionKeys[0])
    const evaluated = new Set(output.evaluatedActionKeys)
    for (const key of output.tieActionKeys) expect(evaluated.has(key)).toBe(true)
    // 并列集合 = 与最高分在容差内
    const maxScore = Math.max(...Object.values(output.scores))
    for (const key of output.tieActionKeys) {
      expect(Math.abs(output.scores[key] - maxScore)).toBeLessThanOrEqual(
        1e-9 * Math.max(1, Math.abs(output.scores[key]), Math.abs(maxScore)),
      )
    }
  })

  it("固定工作量完整：无截断、无错误、validForPrimary", () => {
    expect(output.truncated).toBe(false)
    expect(output.truncatedReason).toBeNull()
    expect(output.transitionErrors).toEqual([])
    expect(output.crossDeterminizationDiagnostics).toEqual([])
    expect(output.requestedBudget.determinizations).toBe(FROZEN_CONFIG.determinizations)
    expect(output.actualBudget.determinizationsRun).toBe(FROZEN_CONFIG.determinizations)
    expect(output.actualBudget.engineTransitions).toBeGreaterThan(0)
    expect(output.scoreCoverage).toBe(1)
    expect(output.validForPrimary).toBe(true)
    expect(output.invalidReasons).toEqual([])
  })

  it("请求预算不含 wall-clock 字段（主运行没有 timeBudgetMs）", () => {
    expect(Object.keys(output.requestedBudget).sort()).toEqual([
      "determinizations",
      "pwAlpha",
      "rootWidth",
      "roundActionBudget",
      "searchSeed",
      "simulations",
    ])
    expect("timeBudgetMs" in output.requestedBudget).toBe(false)
  })

  it("访问读数：原始求和 / 每确定化均值 / 归一化概率三者自洽", () => {
    const raw = Object.values(output.auxiliaryScores.rawVisitSum)
    const normalized = Object.values(output.auxiliaryScores.visitProbabilityNormalizedByActualTotal)
    const meanPerDet = Object.values(output.auxiliaryScores.visitMeanPerDeterminization)
    const total = raw.reduce((s, v) => s + v, 0)
    expect(total).toBeGreaterThan(0)
    expect(normalized.reduce((s, v) => s + v, 0)).toBeCloseTo(1)
    for (let i = 0; i < raw.length; i++) {
      expect(meanPerDet[i] * output.actualBudget.determinizationsRun).toBeCloseTo(raw[i])
    }
  })

  it("固定种子 + 固定工作量可复现", async () => {
    const again = await runIsmctsReference({
      stateId: "state-test-1",
      state,
      who: state.currentTurn,
      config: FROZEN_CONFIG,
      searchSeed: 123456789,
    })
    expect(again.configHash).toBe(output.configHash)
    expect(again.legalActionHash).toBe(output.legalActionHash)
    expect(again.eligibleActionKeys).toEqual(output.eligibleActionKeys)
    expect(again.evaluatedActionKeys).toEqual(output.evaluatedActionKeys)
    expect(again.scores).toEqual(output.scores)
    expect(again.referenceActionKey).toBe(output.referenceActionKey)
    expect(again.tieActionKeys).toEqual(output.tieActionKeys)
    expect(again.actualBudget.engineTransitions).toBe(output.actualBudget.engineTransitions)
  }, 120000)

  it("不同搜索种子仍是同一动作表（哈希只依赖状态）", async () => {
    const other = await runIsmctsReference({
      stateId: "state-test-1",
      state,
      who: state.currentTurn,
      config: FROZEN_CONFIG,
      searchSeed: 42,
    })
    expect(other.legalActionHash).toBe(output.legalActionHash)
    expect(other.configHash).not.toBe(output.configHash)
  }, 120000)

  it("适配层不做研究分类：输出里没有任何一致率 / 分类字段", () => {
    const keys = Object.keys(output)
    for (const forbidden of ["agreement", "classification", "familyLabel", "exactMatch", "tieAwareMatch"]) {
      expect(keys).not.toContain(forbidden)
    }
    expect(output.referenceFamily).toBe(ISMCTS_REFERENCE_FAMILY)
  })
})

describe("默认参照配置", () => {
  it("pwAlpha=1（主曲线不剪根），且没有 wall-clock 字段", () => {
    expect(DEFAULT_ISMCTS_REFERENCE_CONFIG.pwAlpha).toBe(1)
    expect("timeBudgetMs" in DEFAULT_ISMCTS_REFERENCE_CONFIG).toBe(false)
  })
})

describe("t27：选择与 selectBestRoot 完全一致（选择一分数 = 访问量 + Q 次序）", () => {
  const key = (n: number): string => `k${String(n).padStart(3, "0")}`

  it("同访问量、不同 meanQ ⇒ meanQ 高者胜，并列集合只含同 Q 者", () => {
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: key(1), totalVisits: 10, meanQ: 0.4 },
      { actionKey: key(2), totalVisits: 10, meanQ: 0.7 },
      { actionKey: key(3), totalVisits: 10, meanQ: 0.7 },
    ])
    expect(outcome.referenceActionKey).toBe(key(2))
    expect(outcome.tieActionKeys).toEqual([key(2), key(3)])
    // 访问量不是决定项时，分数仍按 Q 单调
    expect(outcome.scores[key(2)]!).toBeGreaterThan(outcome.scores[key(1)]!)
  })

  it("同访问量、同 meanQ ⇒ 按 actionKey UTF-8 升序裁决", () => {
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: "b", totalVisits: 5, meanQ: 0.5 },
      { actionKey: "a", totalVisits: 5, meanQ: 0.5 },
    ])
    expect(outcome.tieActionKeys).toEqual(["a", "b"])
    expect(outcome.referenceActionKey).toBe("a")
    expect(outcome.scores.a).toBe(outcome.scores.b)
  })

  it("访问量优先于 meanQ（Q 高但访问少的候选不获胜）", () => {
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: key(1), totalVisits: 30, meanQ: 0.1 },
      { actionKey: key(2), totalVisits: 29, meanQ: 0.99 },
    ])
    expect(outcome.referenceActionKey).toBe(key(1))
    expect(outcome.scores[key(1)]!).toBeGreaterThanOrEqual(30)
    expect(outcome.scores[key(2)]!).toBeLessThan(30)
  })

  it("未求值（meanQ 非有限）不参与选择，但仍在 scores 里以有限最差分出现", () => {
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: key(1), totalVisits: 4, meanQ: 0.2 },
      { actionKey: key(2), totalVisits: 0, meanQ: Number.NaN },
    ])
    expect(outcome.referenceActionKey).toBe(key(1))
    expect(outcome.tieActionKeys).toEqual([key(1)])
    expect(Number.isFinite(outcome.scores[key(2)]!)).toBe(true)
    expect(outcome.scores[key(2)]!).toBeLessThan(outcome.scores[key(1)]!)
  })

  it("qFractionOf 严格单调且落在 [0,1)", () => {
    expect(qFractionOf(Number.NaN)).toBe(0)
    expect(qFractionOf(-Infinity)).toBe(0)
    expect(qFractionOf(0)).toBeCloseTo(0.5, 12)
    let previous = -Infinity
    for (const q of [-100, -1, -0.5, 0, 0.5, 1, 100]) {
      const value = qFractionOf(q)
      expect(value).toBeGreaterThanOrEqual(0)
      expect(value).toBeLessThan(1)
      expect(value).toBeGreaterThan(previous)
      previous = value
    }
  })

  it("纯函数与 selectBestRoot 在同一候选集上给出同一胜者（含乱序输入）", () => {
    const candidates: ChoiceCandidate[] = [
      { actionKey: "c", totalVisits: 7, meanQ: 0.3 },
      { actionKey: "a", totalVisits: 7, meanQ: 0.3 },
      { actionKey: "b", totalVisits: 7, meanQ: 0.9 },
      { actionKey: "d", totalVisits: 9, meanQ: 0.0 },
    ]
    for (const ordering of [candidates, candidates.slice().reverse()]) {
      const outcome = choiceOutcomeOfCandidates(ordering)
      const bestIndex = selectBestRoot(ordering, compareUtf8)
      expect(outcome.referenceActionKey).toBe(ordering[bestIndex]!.actionKey)
    }
    // 访问量最高者胜（d），即使它的 meanQ 最低
    expect(choiceOutcomeOfCandidates(candidates).referenceActionKey).toBe("d")
  })

  it("真实搜索：核心胜者属于容差并列集合（不要求等于 UTF-8 首项）", async () => {
    const reached = await reachActionState(2024)
    if (!reached) throw new Error("failed to reach an action-phase state")
    const output = await runIsmctsReference({
      stateId: "state-test-t27",
      state: reached,
      who: reached.currentTurn,
      config: FROZEN_CONFIG,
      searchSeed: 123456789,
    })
    // 没有口径漂移的显式原因
    expect(output.invalidReasons).not.toContain("best-action-index-mismatch")
    // 并列集合与分数自洽：并列成员同分且等于最高分
    const maxScore = Math.max(...Object.values(output.scores))
    for (const actionKey of output.tieActionKeys) {
      expect(output.scores[actionKey]).toBe(maxScore)
    }
    // 未求值动作不进分数/并列
    const evaluated = new Set(output.evaluatedActionKeys)
    for (const actionKey of Object.keys(output.scores)) expect(evaluated.has(actionKey)).toBe(true)
    for (const actionKey of output.tieActionKeys) expect(evaluated.has(actionKey)).toBe(true)
    // 访问概率只作辅助读数：与主分数键集合一致，但不驱动选择
    expect(Object.keys(output.auxiliaryScores.visitProbabilityNormalizedByActualTotal).sort())
      .toEqual(Object.keys(output.scores).sort())
  })
})

describe("t35：并列集合按冻结容差推导，核心胜者只需属于该集合", () => {
  /** 分数 = visits + qFraction(Q)；容差 = 1e-9 * max(1,|a|,|b|)。 */
  const scoreOf = (visits: number, meanQ: number): number => visits + qFractionOf(meanQ)

  it("同访问、近 Q 在容差内 ⇒ 两条都进并列集合，reference 取 UTF-8 首项", () => {
    // 分数差 ≈ 2.5e-9，容差 ≈ 1e-8 ⇒ 容差内
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: "b", totalVisits: 10, meanQ: 0.5 },
      { actionKey: "a", totalVisits: 10, meanQ: 0.5 + 1e-8 },
    ])
    expect(outcome.tieActionKeys).toEqual(["a", "b"])
    // 核心精确胜者是 Q 稍高的 "a"（与首项相同，这里只验证集合）
    expect(outcome.bestActionKey).toBe("a")
    // 分数差确实落在冻结容差内
    const gap = Math.abs(scoreOf(10, 0.5 + 1e-8) - scoreOf(10, 0.5))
    expect(gap).toBeLessThanOrEqual(1e-9 * Math.max(1, scoreOf(10, 0.5), scoreOf(10, 0.5 + 1e-8)))
  })

  it("同访问、近 Q 在容差外 ⇒ 只有高分那条进并列集合", () => {
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: "a", totalVisits: 10, meanQ: 0.5 },
      { actionKey: "b", totalVisits: 10, meanQ: 0.7 },
    ])
    expect(outcome.tieActionKeys).toEqual(["b"])
    expect(outcome.referenceActionKey).toBe("b")
    const gap = Math.abs(scoreOf(10, 0.7) - scoreOf(10, 0.5))
    expect(gap).toBeGreaterThan(1e-9 * Math.max(1, scoreOf(10, 0.5), scoreOf(10, 0.7)))
  })

  it("核心胜者与 UTF-8 首项不同：胜者属集合即合法（不要求等于首项）", () => {
    // "a" 与 "b" 近 Q 落在容差内 ⇒ 集合 ["a","b"]，首项 "a"；
    // 但核心精确比较选 Q 稍高的 "b" ⇒ bestActionKey="b" ≠ referenceActionKey="a"。
    const outcome = choiceOutcomeOfCandidates([
      { actionKey: "a", totalVisits: 10, meanQ: 0.5 },
      { actionKey: "b", totalVisits: 10, meanQ: 0.5 + 1e-8 },
    ])
    expect(outcome.referenceActionKey).toBe("a")
    expect(outcome.bestActionKey).toBe("b")
    expect(outcome.bestActionKey).not.toBe(outcome.referenceActionKey)
    // 判决规则：属于集合即通过
    expect(outcome.tieActionKeys.includes(outcome.bestActionKey!)).toBe(true)
  })

  it("反例复现：t27 的「精确相等」口径会把容差内并列压成单例并误报 mismatch", () => {
    const candidates: ChoiceCandidate[] = [
      { actionKey: "a", totalVisits: 10, meanQ: 0.5 },
      { actionKey: "b", totalVisits: 10, meanQ: 0.5 + 1e-8 },
    ]
    const outcome = choiceOutcomeOfCandidates(candidates)
    const best = candidates.find((candidate) => candidate.actionKey === outcome.bestActionKey)!
    // 旧口径（t27）：并列 = 访问量与 meanQ **精确**相等
    const legacyTie = candidates.filter(
      (candidate) =>
        candidate.totalVisits === best.totalVisits && candidate.meanQ === best.meanQ,
    )
    expect(legacyTie).toHaveLength(1)
    expect(legacyTie[0]!.actionKey).toBe(outcome.bestActionKey)
    // ⇒ 旧口径下 referenceActionKey 只能等于核心胜者，且容差内的 "a" 被丢掉；
    //    新口径把两者都当并列，reference 取 UTF-8 首项 "a"，核心胜者 "b" 只需属于集合。
    expect(outcome.tieActionKeys).toEqual(["a", "b"])
    expect(outcome.referenceActionKey).toBe("a")
    expect(outcome.bestActionKey).toBe("b")
    expect(outcome.tieActionKeys).toContain(outcome.bestActionKey!)
  })

  it("真实搜索：tieActionKeys/referenceActionKey 与 metrics 侧冻结容差自检一致", async () => {
    const reached = await reachActionState(2024)
    if (!reached) throw new Error("failed to reach an action-phase state")
    const output = await runIsmctsReference({
      stateId: "state-test-t35",
      state: reached,
      who: reached.currentTurn,
      config: FROZEN_CONFIG,
      searchSeed: 123456789,
    })
    // 用 metrics 的同一套冻结口径重算，逐项对齐（这就是 metrics 自检做的事）
    const tieEntries = Object.entries(output.scores).map(([actionKey, score]) => ({
      actionKey,
      score,
    }))
    const expectedTie = selectTieSet(tieEntries).map((entry) => entry.actionKey)
    expect(output.tieActionKeys).toEqual(expectedTie)
    expect(output.referenceActionKey).toBe(expectedTie[0])

    // 端到端跑一遍 metrics 的严格校验：不得产出任何自检原因
    const verdict = evaluateAgreementPoint(
      {
        state: {
          stateId: output.stateId,
          lineageId: "lin-a",
          planId: "plan-a",
          gameId: "game-a",
          split: "calibration",
          samplingWeight: 1,
          llmActionKey: output.referenceActionKey,
          alignmentQuality: "exact",
          decisionSource: "rule-native",
          runtimeGate: "none",
          selectedForPrimary: true,
          legalActionKeys: output.legalActionKeys,
        },
        prediction: {
          stateId: output.stateId,
          referenceFamily: output.referenceFamily,
          implementationName: output.implementationName,
          configHash: output.configHash,
          searchSeed: output.searchSeed,
          legalActionKeys: output.legalActionKeys,
          eligibleActionKeys: output.eligibleActionKeys,
          evaluatedActionKeys: output.evaluatedActionKeys,
          scores: output.scores,
          referenceActionKey: output.referenceActionKey,
          tieActionKeys: output.tieActionKeys,
          scoreCoverage: output.scoreCoverage,
          truncated: output.truncated,
          truncatedReason: output.truncatedReason,
          transitionErrors: [],
          crossDeterminizationErrors: [],
        },
      },
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    const selfCheckReasons = verdict.exclusionReasons.filter((reason) =>
      reason.includes("mismatch") || reason.includes("inconsistent"),
    )
    expect(selfCheckReasons).toEqual([])
  })
})
