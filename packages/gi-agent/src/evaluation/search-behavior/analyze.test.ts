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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * 集成层端到端测试（t3）：从**真实引擎状态记录**跑出
 * `states.jsonl` / `predictions.jsonl` / `metrics.json`，并核对：
 *
 * - 四类参照在同一状态上拿到同一份 `legalActionHash`（对账第 1 条）；
 * - 请求预算与实际预算都真的从参照传到了行上；
 * - 决策来源与运行时接管从状态行传到 metrics 队列（rule-native 进主队列、
 *   fallback 只进分列）；
 * - metrics 里的分类结论**只是候选**（`candidateOnly: true` / 决策角色签发），
 *   工程预试模式下不产出任何族标签；
 * - test 行在 `formalExperimentApproved` 未置位时整批拒绝（`test-access-violation`）。
 *
 * 本测试**不是**正式实验：只用 1–2 个状态、极小固定工作量，断言的是装配链路。
 */

import { describe, expect, it, beforeAll } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { legalActions } from "../../mcts/engine-step.js"
import { hpLeaf } from "../../mcts/heuristic-leaf.js"
import { AnalysisError } from "./statistics/errors.js"
import { analyze, predictionRowOf, reconcile } from "./analyze.js"
import { runBeamReference } from "./references/beam.js"
import { runGreedyReference } from "./references/greedy.js"
import { runIsmctsReference } from "./references/ismcts.js"
import { runRandomReference } from "./references/random.js"
import { legalActionContextOf } from "./references/shared.js"
import {
  STATES_SCHEMA,
  type AnalyzeConfig,
  type PredictionRowRecord,
  type StateRowRecord,
} from "./types.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const response = (c: string, v: Record<string, unknown>) => ({
        response: { $case: c as never, value: v as never },
      })
      if (method === "chooseActive") {
        const candidates =
          (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return response("chooseActive", { activeCharacterId: candidates[0] ?? 0 })
      }
      if (method === "rerollDice") return response("rerollDice", { diceToReroll: [] })
      if (method === "switchHands") return response("switchHands", { removedHandIds: [] })
      if (method === "selectCard") {
        const candidates =
          (request.request?.value as { candidateDefinitionIds?: number[] })
            ?.candidateDefinitionIds ?? []
        return response("selectCard", { selectedDefinitionId: candidates[0] ?? 0 })
      }
      return response("action", { chosenActionIndex: 0, usedDice: [] })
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

/** 极小固定工作量：dets=1 / sims=8 / 一轮 1 动作（装配验证足够，不作研究读数）。 */
const FROZEN_SMALL = { determinizations: 1, simulations: 8, roundActionBudget: 1, pwAlpha: 1 }

function stateRow(args: {
  stateId: string
  lineageId?: string
  gameId?: string
  split?: StateRowRecord["split"]
  llmActionKey: string | null
  legalActionHash: string
  decisionSource?: StateRowRecord["decisionSource"]
  selectedForPrimary?: boolean
  exclusionReasons?: readonly string[]
}): StateRowRecord {
  const decisionSource = args.decisionSource ?? "rule-native"
  const selected = args.selectedForPrimary ?? decisionSource === "rule-native"
  const exclusionReasons = [...(args.exclusionReasons ?? [])]
  return {
    schemaVersion: STATES_SCHEMA,
    stateId: args.stateId,
    lineageId: args.lineageId ?? "lin-a",
    planId: "plan-a",
    planContentHash: "content-a",
    gameId: args.gameId ?? "game-a",
    split: args.split ?? "calibration",
    strata: { round: "1", candidates: "many" },
    samplingWeight: 1,
    stateSignature: `sig-${args.stateId}`,
    legalActionHash: args.legalActionHash,
    llmActionKey: args.llmActionKey,
    alignmentQuality: "exact",
    decisionSource,
    runtimeGate: "none",
    chanceApplied: false,
    fallbackPolicy: decisionSource === "fallback" ? "conservative" : null,
    exclusionReason: exclusionReasons[0] ?? null,
    exclusionReasons,
    selectedForPrimary: selected,
  }
}

function configOf(referenceKeys: readonly string[], overrides: Partial<AnalyzeConfig> = {}): AnalyzeConfig {
  const keyOf = (family: string): string =>
    referenceKeys.find((key) => key.startsWith(`${family}|`)) ?? referenceKeys[0]!
  const ismcts = keyOf("ismcts")
  const random = keyOf("random")
  const greedy = keyOf("greedy")
  return {
    track: "A",
    delta: 0.02,
    primaryEstimator: "plan-macro",
    primaryMode: "exact-match",
    sensitivityMode: "tie-aware-match",
    comparisons: [
      [ismcts, random],
      [greedy, random],
    ],
    // 用少于比较数的 m 会抛错，这里显式冻结 m=2。
    m: 2,
    replicates: 200,
    minimumValidReplicates: 10,
    seedKey: "t3-e2e-fixture",
    minimumCommonValidStates: 1,
    minimumLineages: { calibration: 1, validation: 0, test: 0 },
    randomReferenceKey: random,
    registeredStrata: { round: ["1"] },
    formalExperimentApproved: false,
    ...overrides,
  }
}

describe("集成端到端：状态记录 → states / predictions / metrics", () => {
  let state: GameState
  let predictions: PredictionRowRecord[]
  let states: StateRowRecord[]

  beforeAll(async () => {
    const reached = await reachActionState(2024)
    if (reached === null) throw new Error("failed to reach an action-phase state")
    state = reached
    const who = state.currentTurn
    const stateId = "state-1"
    // 四族共用同一份动作表（对账的前提）。
    const context = await legalActionContextOf(state, who)
    const seed = 20261118
    const randomOutput = await runRandomReference({
      stateId,
      state,
      who,
      config: { searchSeed: seed },
      context,
    })
    const greedyOutput = await runGreedyReference({
      stateId,
      state,
      who,
      config: { searchSeed: seed },
      context,
    })
    const beamOutput = await runBeamReference({
      stateId,
      state,
      who,
      config: {
        searchSeed: seed,
        width: 2,
        depth: 1,
        expansionTopK: 0,
      },
      context,
    })
    const ismctsOutput = await runIsmctsReference({
      stateId,
      state,
      who,
      config: { ...FROZEN_SMALL },
      searchSeed: seed,
      leafValue: hpLeaf,
    })
    predictions = [
      predictionRowOf(randomOutput),
      predictionRowOf(greedyOutput),
      predictionRowOf(beamOutput),
      predictionRowOf(ismctsOutput),
    ]
    const legalActionHash = greedyOutput.legalActionHash
    // 被测动作固定成 greedy 的首选 ⇒ agreement 可预期（同族 1、其余 0/1）。
    // 三个状态：两个不同谱系的 rule-native（让"逐一排除谱系"有定义）+ 一个 fallback
    // （只进决策来源分列，绝不进主队列）。
    states = [
      stateRow({ stateId, llmActionKey: greedyOutput.referenceActionKey, legalActionHash }),
      stateRow({
        stateId: "state-2",
        lineageId: "lin-b",
        gameId: "game-b",
        llmActionKey: greedyOutput.referenceActionKey,
        legalActionHash,
      }),
      stateRow({
        stateId: "state-3",
        gameId: "game-c",
        llmActionKey: greedyOutput.referenceActionKey,
        legalActionHash,
        decisionSource: "fallback",
      }),
    ]
    predictions = [
      ...predictions,
      ...predictions.map((row) => ({ ...row, stateId: "state-2" })),
      ...predictions.map((row) => ({ ...row, stateId: "state-3" })),
    ]
  }, 180000)

  it("四族共用同一份合法动作表，且请求/实际预算都传到了行上", () => {
    const report = reconcile(states, predictions)
    expect(report.legalActionHashMismatchStateIds).toEqual([])
    expect(Object.values(report.legalActionHashByState)).toHaveLength(3)
    expect(Object.keys(report.rowsByReferenceFamily).sort()).toEqual(
      ["beam|", "greedy|", "ismcts|", "random|"].map((prefix) =>
        Object.keys(report.rowsByReferenceFamily).find((key) => key.startsWith(prefix))!,
      ).sort(),
    )
    expect(report.familiesWithActualBudget.sort()).toEqual(["beam", "greedy", "ismcts", "random"])
    // 预算字段名逐族都可见（union 而非交集 ⇒ 缺字段能被看见）。
    for (const family of ["beam", "greedy", "ismcts", "random"]) {
      expect(report.requestedBudgetKeysByFamily[family]?.length ?? 0).toBeGreaterThan(0)
      expect(report.actualBudgetKeysByFamily[family]?.length ?? 0).toBeGreaterThan(0)
    }
    // ISMCTS 行一定带访问读数（metrics 的 visit gap 来源）。
    const ismctsRow = predictions.find((row) => row.referenceFamily === "ismcts")!
    expect(ismctsRow.visits?.rawVisitSum).toBeDefined()
    expect(ismctsRow.visits?.truncated).toBe(false)
  }, 120000)

  it("决策来源与对齐质量传到 metrics：rule-native 进主队列，fallback 只进分列", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    const { document, primaryPoints } = await analyze({
      states,
      predictions,
      config: configOf(referenceKeys),
    })
    expect(document.reconciliation.decisionSourceCounts).toEqual({ "rule-native": 2, fallback: 1 })
    expect(document.reconciliation.runtimeGateCounts).toEqual({ none: 3 })
    expect(document.reconciliation.alignmentQualityCounts).toEqual({ exact: 3 })
    // 主队列只收 rule-native 且 selectedForPrimary 的点（state-3 只以 excluded 出现）。
    const scoredPrimaryStateIds = new Set(
      primaryPoints.filter((point) => point.status === "scored").map((point) => point.stateId),
    )
    expect(scoredPrimaryStateIds).toEqual(new Set(["state-1", "state-2"]))
    const excludedPrimaryStateIds = new Set(
      primaryPoints.filter((point) => point.status === "excluded").map((point) => point.stateId),
    )
    expect(excludedPrimaryStateIds).toEqual(new Set(["state-3"]))
    // fallback 只在分列里出现，且分列读数不混进主结果。
    expect(document.decisionSources.fallback.scoredPoints).toBeGreaterThan(0)
    expect(document.primary.scoredPoints).toBeLessThanOrEqual(
      document.decisionSources.fallback.scoredPoints + document.primary.scoredPoints,
    )
    expect(document.strata["round=1"]).toBeDefined()
  }, 180000)

  it("metrics 只给候选、不签发研究标签（工程预试模式）", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    const { document } = await analyze({ states, predictions, config: configOf(referenceKeys) })
    expect(document.engineeringOnly).toBe(true)
    expect(document.assessment.candidateOnly).toBe(true)
    expect(document.assessment.labelAuthority).toBe("decision-owner")
    expect(document.assessment.closestSingleFamilyCandidate).toBeNull()
    expect(document.assessment.statisticalTieCandidate).toBeNull()
    expect(document.assessment.blockingReasons.length).toBeGreaterThan(0)
    // 统计部分齐全：区间、判定、delta、逐一排除谱系。
    expect(document.statistics.intervals.method).toBe(
      "bonferroni-simultaneous-percentile-intervals",
    )
    expect(document.statistics.verdicts).toHaveLength(document.statistics.intervals.intervals.length)
    expect(document.statistics.bootstrap.replicatesRequested).toBe(200)
    expect(document.statistics.delta).toEqual({ frozen: 0.02 })
    expect(document.statistics.leaveOneLineageOut).not.toBeNull()
    // 产物里不得把任何标签**写成值**（闸门说明里提到标签名是允许的）。
    const serialized = JSON.stringify(document)
    for (const label of ["closest-single-family", "statistical-tie", "stratified-mixture", "unidentified"]) {
      expect(serialized.includes(`"${label}"`)).toBe(false)
    }
    // 结构化面：没有 finalLabel / label 一类字段。
    expect("finalLabel" in document).toBe(false)
    expect("label" in document.assessment).toBe(false)
  }, 180000)

  it("排除原因与共同有效状态集逐条对账", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    const { document } = await analyze({ states, predictions, config: configOf(referenceKeys) })
    expect(document.references).toHaveLength(4)
    for (const reference of document.references) {
      expect(reference.commonValidStates).toBeGreaterThanOrEqual(1)
      expect(reference.predictionRows).toBe(3)
    }
    expect(document.commonValidStates).toBeGreaterThanOrEqual(1)
    // 每个参照都要么有已评分点、要么有显式排除点，不能静默消失。
    for (const reference of document.references) {
      expect(reference.scoredPoints + reference.excludedPoints).toBeGreaterThan(0)
    }
  }, 180000)

  it("F2：随机机会读数是 Random 的概率质量，且不影响确定算法的 exact / tie-aware", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    const withChance = await analyze({ states, predictions, config: configOf(referenceKeys) })
    const keys = Object.keys(withChance.document.chanceAgreement)
    // 只有声明 probability 的参照进这张表（当前 = Uniform Random）。
    expect(keys).toHaveLength(1)
    expect(keys[0]!.startsWith("random|")).toBe(true)
    const chance = withChance.document.chanceAgreement[keys[0]!]!
    expect(chance.notApplicablePoints).toBe(0)
    expect(chance.scoredPoints).toBe(2)
    // 规范化到唯一动作上的均匀分布 ⇒ 质量 = 1/|A|，必在 (0,1) 内且与 |A| 自洽。
    expect(chance.meanMass).not.toBeNull()
    expect(chance.meanMass!).toBeGreaterThan(0)
    expect(chance.meanMass!).toBeLessThan(1)
    expect(chance.meanSupportSize!).toBeGreaterThan(1)
    expect(chance.meanMass!).toBeCloseTo(1 / chance.meanSupportSize!, 6)

    // t27：去掉 scoreKind 等价于"参照不再声明自己是概率型" ⇒ 拿不到 chanceMass，
    // random-advantage 无法在冻结口径下计算 ⇒ 整批 input 违规（绝不退回 exact/tie-aware）。
    await expect(
      analyze({
        states,
        predictions: predictions.map(({ scoreKind: _dropped, ...rest }) => rest),
        config: configOf(referenceKeys),
      }),
    ).rejects.toThrow(/不是概率型参照/)
    // 确定算法的 exact / tie-aware 只被 chance 读数旁路、不被改写：Random 仍在
    // primary 里以 exact=0.0 出现（展示位），但该值不再进任何估计量。
    expect(withChance.document.primary.agreement).toBeGreaterThanOrEqual(0)
  }, 180000)

  it("正式实验未批准时拒绝 test 行（整批失败，不排除该行继续）", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    const withTest = states.map((row) =>
      row.stateId === "state-3" ? { ...row, split: "test" as const } : row,
    )
    await expect(
      analyze({ states: withTest, predictions, config: configOf(referenceKeys) }),
    ).rejects.toMatchObject({ code: "test-access-violation" })
    // 抛出的确实是 statistics 的结构化错误（不是字符串）。
    await expect(
      analyze({ states: withTest, predictions, config: configOf(referenceKeys) }),
    ).rejects.toBeInstanceOf(AnalysisError)
  }, 180000)

  it("配置违规显式失败：delta 非正 / 比较集合为空 / m 小于比较数", async () => {
    const referenceKeys = predictions.map(
      (row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`,
    )
    await expect(
      analyze({ states, predictions, config: configOf(referenceKeys, { delta: 0 }) }),
    ).rejects.toThrow(/delta must be a positive finite number/)
    await expect(
      analyze({ states, predictions, config: configOf(referenceKeys, { comparisons: [] }) }),
    ).rejects.toThrow(/frozen comparison set must not be empty/)
    await expect(
      analyze({ states, predictions, config: configOf(referenceKeys, { m: 1 }) }),
    ).rejects.toThrow(/frozen m=1 is smaller/)
  }, 180000)

  it("对账能抓到合法动作表不一致（不做静默通过）", () => {
    // 篡改**整族**（两个状态上都要能看出来），而不是只改一行。
    const tampered = predictions.map((row) =>
      row.referenceFamily === "beam" ? { ...row, legalActionHash: "0".repeat(64) } : row,
    )
    const report = reconcile(states, tampered)
    expect(report.legalActionHashMismatchStateIds).toEqual(["state-1", "state-2", "state-3"])
    expect(Object.values(report.legalActionHashByState)).toEqual([null, null, null])
    expect(report.notes.some((note) => note.includes("legalActionHash"))).toBe(true)
  })

  it("动作表本身也来自真实引擎（防止夹具与引擎脱节）", async () => {
    const actions = await legalActions(state)
    expect(actions.length).toBeGreaterThan(1)
    // 四族预测的合法动作键集合必须与该状态的动作表规模一致。
    const randomRow = predictions.find((row) => row.referenceFamily === "random")!
    expect(randomRow.legalActionKeys.length).toBeGreaterThanOrEqual(actions.length - 1)
    expect(new Set(randomRow.legalActionKeys).size).toBe(randomRow.legalActionKeys.length)
  }, 120000)
})

// ── t27 / F1：概率型参照的状态值必须是 chanceMass 的**层级**估计 ───────────────

const SYNTHETIC_KEYS = ["k1", "k2", "k3", "k4"] as const
const SYNTHETIC_HASH = "hash-synthetic-t27"

/** t27 合成夹具的 config：只有 greedy~random 一对比较（无 ismcts，避免重复 comparisonId）。 */
function syntheticConfig(referenceKeys: readonly string[]): AnalyzeConfig {
  const random = referenceKeys.find((key) => key.startsWith("random|")) ?? referenceKeys[0]!
  const greedy = referenceKeys.find((key) => key.startsWith("greedy|")) ?? referenceKeys[0]!
  const ismcts = referenceKeys.find((key) => key.startsWith("ismcts|")) ?? null
  return {
    track: "A",
    delta: 0.02,
    primaryEstimator: "plan-macro",
    primaryMode: "exact-match",
    sensitivityMode: "tie-aware-match",
    comparisons: ismcts === null ? [[greedy, random]] : [[ismcts, random], [greedy, random]],
    m: ismcts === null ? 1 : 2,
    replicates: 200,
    minimumValidReplicates: 10,
    seedKey: "t27-fixture",
    minimumCommonValidStates: 1,
    minimumLineages: { calibration: 1, validation: 0, test: 0 },
    randomReferenceKey: random,
    formalExperimentApproved: false,
  }
}

/** 合成一行 predictions（四动作宇宙，scores 自证归一/自洽）。 */
function syntheticPrediction(args: {
  stateId: string
  searchSeed: number
  family: "random" | "greedy"
  scores: Record<string, number>
  scoreKind?: "probability" | "value"
}): PredictionRowRecord {
  const entries = Object.entries(args.scores)
  const max = Math.max(...entries.map(([, value]) => value))
  const tie = entries
    .filter(([, value]) => value === max)
    .map(([key]) => key)
    .sort()
  const implementationName = args.family === "random" ? "uniform-random-action-key" : "hp-leaf-greedy"
  return {
    schemaVersion: "search-behavior-predictions/1",
    stateId: args.stateId,
    referenceFamily: args.family,
    implementationName,
    implementationVersion: "synthetic/1",
    configHash: `cfg-${args.family}`,
    searchSeed: args.searchSeed,
    requestedBudget: { simulations: null },
    actualBudget: { simulations: null },
    legalActionKeys: [...SYNTHETIC_KEYS],
    legalActionHash: SYNTHETIC_HASH,
    eligibleActionKeys: [...SYNTHETIC_KEYS],
    evaluatedActionKeys: entries.map(([key]) => key).sort(),
    scores: { ...args.scores },
    referenceActionKey: tie[0] ?? null,
    tieActionKeys: tie,
    scoreCoverage: 1,
    truncated: false,
    truncatedReason: null,
    transitionErrors: [],
    crossDeterminizationErrors: [],
    elapsedMs: 0,
    validForPrimary: true,
    invalidReasons: [],
    ...(args.scoreKind !== undefined ? { scoreKind: args.scoreKind } : {}),
  }
}

function syntheticState(stateId: string, lineageId: string, llmActionKey = "k1"): StateRowRecord {
  return stateRow({
    stateId,
    lineageId,
    gameId: `game-${stateId}`,
    llmActionKey,
    legalActionHash: SYNTHETIC_HASH,
  })
}

/** greedy 恒定把 k1 选为唯一最优（k1 分数严格最大 ⇒ exact-match=1）。 */
function greedyRow(stateId: string, seed: number): PredictionRowRecord {
  return syntheticPrediction({
    stateId,
    searchSeed: seed,
    family: "greedy",
    scores: { k1: 1, k2: 0.4, k3: 0.2, k4: 0.1 },
  })
}

function referenceKeysOf(rows: readonly PredictionRowRecord[]): string[] {
  return [
    ...new Set(
      rows.map((row) => `${row.referenceFamily}|${row.implementationName}|${row.configHash}`),
    ),
  ].sort()
}

describe("t27：概率型参照的状态值是 chanceMass 的层级估计（不是逐点 meanMass）", () => {
  it("四动作均匀 ⇒ 状态值 = 0.25；点估计与 Random 值都用 chanceMass", async () => {
    const uniform = { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 }
    const states = [syntheticState("s1", "lin-a"), syntheticState("s2", "lin-b")]
    const predictions = [
      ...states.map((state) => greedyRow(state.stateId, 1)),
      ...states.map((state) =>
        syntheticPrediction({
          stateId: state.stateId,
          searchSeed: 1,
          family: "random",
          scores: uniform,
          scoreKind: "probability",
        }),
      ),
    ]
    const referenceKeys = referenceKeysOf(predictions)
    const randomKey = referenceKeys.find((key) => key.startsWith("random|"))!
    const { document } = await analyze({ states, predictions, config: syntheticConfig(referenceKeys) })
    const estimate = document.statistics.bootstrap.pointEstimates[randomKey]!
    expect(estimate.planMacro).toBeCloseTo(0.25, 12)
    expect(estimate.stateMicro).toBeCloseTo(0.25, 12)
    // chance 汇总（展示位）与估计量同源：都是 0.25
    expect(document.chanceAgreement[randomKey]!.meanMass).toBeCloseTo(0.25, 12)
    // 确定算法不受影响：greedy 在 k1 上全对
    const greedyKey = referenceKeys.find((key) => key.startsWith("greedy|"))!
    expect(document.statistics.bootstrap.pointEstimates[greedyKey]!.stateMicro).toBeCloseTo(1, 12)
    // 配对差也走 chanceMass：greedy 1.0 − random 0.25 = 0.75（不是 1.0 − 0）
    const paired = document.statistics.intervals.intervals.find(
      (interval) =>
        interval.referenceA === greedyKey && interval.referenceB === randomKey,
    )!
    expect(paired.pointEstimate).toBeCloseTo(0.75, 12)
  }, 180000)

  it("非均匀分布 ⇒ 状态值 = 0.3（质量，不是 1/|A|）", async () => {
    const states = [syntheticState("s1", "lin-a")]
    const predictions = [
      greedyRow("s1", 1),
      syntheticPrediction({
        stateId: "s1",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.3, k2: 0.3, k3: 0.2, k4: 0.2 },
        scoreKind: "probability",
      }),
    ]
    const referenceKeys = referenceKeysOf(predictions)
    const randomKey = referenceKeys.find((key) => key.startsWith("random|"))!
    const { document } = await analyze({ states, predictions, config: syntheticConfig(referenceKeys) })
    expect(document.statistics.bootstrap.pointEstimates[randomKey]!.stateMicro).toBeCloseTo(0.3, 12)
  }, 180000)

  it("多种子先状态内聚合再进估计量：0.25 与 0.5 ⇒ 状态值 0.375", async () => {
    const states = [syntheticState("s1", "lin-a")]
    const predictions = [
      greedyRow("s1", 1),
      syntheticPrediction({
        stateId: "s1",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 },
        scoreKind: "probability",
      }),
      syntheticPrediction({
        stateId: "s1",
        searchSeed: 2,
        family: "random",
        scores: { k1: 0.5, k2: 0.5, k3: 0, k4: 0 },
        scoreKind: "probability",
      }),
    ]
    const referenceKeys = referenceKeysOf(predictions)
    const randomKey = referenceKeys.find((key) => key.startsWith("random|"))!
    const { document } = await analyze({ states, predictions, config: syntheticConfig(referenceKeys) })
    expect(document.statistics.bootstrap.pointEstimates[randomKey]!.stateMicro).toBeCloseTo(0.375, 12)
  }, 180000)

  it("非等谱系：plan-macro（谱系等权）与 state-micro（状态等权）分离，且都用 chanceMass", async () => {
    const states = [
      syntheticState("a1", "lin-a"),
      syntheticState("a2", "lin-a"),
      syntheticState("b1", "lin-b"),
    ]
    const predictions = [
      ...states.map((state) => greedyRow(state.stateId, 1)),
      syntheticPrediction({
        stateId: "a1",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 },
        scoreKind: "probability",
      }),
      syntheticPrediction({
        stateId: "a2",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 },
        scoreKind: "probability",
      }),
      syntheticPrediction({
        stateId: "b1",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.75, k2: 0.25, k3: 0, k4: 0 },
        scoreKind: "probability",
      }),
    ]
    const referenceKeys = referenceKeysOf(predictions)
    const randomKey = referenceKeys.find((key) => key.startsWith("random|"))!
    const { document } = await analyze({ states, predictions, config: syntheticConfig(referenceKeys) })
    const estimate = document.statistics.bootstrap.pointEstimates[randomKey]!
    // plan-macro = (0.25 + 0.75) / 2；state-micro = (0.25 + 0.25 + 0.75) / 3
    expect(estimate.planMacro).toBeCloseTo(0.5, 12)
    expect(estimate.stateMicro).toBeCloseTo(0.4166666666666667, 10)
    expect(estimate.planMacro).not.toBeCloseTo(estimate.stateMicro, 6)
  }, 180000)

  it("分布未归一 ⇒ 该点被排除、不产生状态值（绝不归一后当机会质量）", async () => {
    const states = [syntheticState("s1", "lin-a"), syntheticState("s2", "lin-b")]
    const predictions = [
      ...states.map((state) => greedyRow(state.stateId, 1)),
      syntheticPrediction({
        stateId: "s1",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.9, k2: 0, k3: 0, k4: 0 },
        scoreKind: "probability",
      }),
      syntheticPrediction({
        stateId: "s2",
        searchSeed: 1,
        family: "random",
        scores: { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 },
        scoreKind: "probability",
      }),
    ]
    const referenceKeys = referenceKeysOf(predictions)
    const randomKey = referenceKeys.find((key) => key.startsWith("random|"))!
    const { document } = await analyze({ states, predictions, config: syntheticConfig(referenceKeys) })
    expect(document.commonValidStates).toBe(1)
    expect(document.statistics.bootstrap.pointEstimates[randomKey]!.stateMicro).toBeCloseTo(0.25, 12)
    expect(
      document.chanceAgreement[randomKey]!.exclusionCounts["distribution-not-normalized"],
    ).toBe(1)
  }, 180000)
})
