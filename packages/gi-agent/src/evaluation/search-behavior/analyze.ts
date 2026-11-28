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
 * search-behavior/analyze — 集成层（t3）。
 *
 * 职责边界：把三个独立模块**装配**成一条可复核的链路，不重写任何子模块口径。
 *
 * ```
 * states.jsonl ─┐
 *               ├─ metrics（agreement / 状态值 / 共同状态集）
 * predictions ──┘        │
 *                        ├─ statistics（bootstrap / 同时区间 / 判定 / delta / 敏感性）
 *                        │        │
 *                        │        └─ 分类前置闸门（candidateOnly）
 *                        └─ reconciliation（同一份合法动作表 / 决策来源 / 实际预算）
 *                                 │
 *                                 └─ metrics.json（无最终研究标签）
 * ```
 *
 * 三条硬纪律：
 * 1. **不产出最终研究标签**：`assessment.candidateOnly` 恒 true、`labelAuthority` 恒
 *    `decision-owner`；`engineeringOnly` 时闸门不通过 ⇒ 两个候选都为 null。
 * 2. **不重算 delta**：`delta` 由调用方（非 test 数据上的 `determineDelta`）冻结后传入；
 *    本模块只检查它 > 0。
 * 3. **不在 test 上做任何选择**：正式实验未批准时，任何 `split = test` 的行直接
 *    `test-access-violation` 抛错（整批失败，不是排除该行）。
 */

import type { GameState } from "@gi-tcg/core"
import {
  PRIMARY_QUEUE,
  evaluateChanceAgreementPoints,
  summarizeChanceAgreement,
  type AgreementMode,
  type AgreementPointResult,
  type AgreementSummary,
  type DecisionSource,
  type MetricsPointInput,
  type ReferenceOutputInput,
  type StateRecordInput,
  decisionSourceQueue,
  evaluateAgreementPoints,
  summarizeAgreement,
} from "./metrics/index.js"
import {
  buildChanceReferenceStateValues,
  buildReferenceStateValues,
  toValueTable,
  type ReferenceStateValue,
  type StateMeta,
} from "./metrics/index.js"
import { AnalysisError } from "./statistics/index.js"
import {
  assessClassification,
  bonferroniIntervals,
  bootstrapPairedValues,
  decideVerdict,
  leaveOneLineageOut,
  pairedDifferences,
  type AssessmentResult,
  type BootstrapResult,
  type LeaveOneLineageOutResult,
  type LineageCounts,
  type MultipleComparisonResult,
  type PairedVerdict,
} from "./statistics/index.js"
import {
  IntegrationError,
  type AnalyzeConfig,
  type MetricsDocument,
  type PredictionRowRecord,
  type ReconciliationReport,
  type StateRowRecord,
} from "./types.js"

/** `analyze` 的输入。 */
export interface AnalyzeInput {
  states: readonly StateRowRecord[]
  predictions: readonly PredictionRowRecord[]
  config: AnalyzeConfig
}

/** `analyze` 的输出（= `metrics.json` + 便于测试直接读取的中间读数）。 */
export interface AnalyzeResult {
  document: MetricsDocument
  /** 主队列逐点读数（供集成测试核对决策来源与排除原因）。 */
  primaryPoints: readonly AgreementPointResult[]
}

function assertConfig(config: AnalyzeConfig): void {
  if (!Number.isFinite(config.delta) || config.delta <= 0) {
    throw new IntegrationError("invalid-config", `delta must be a positive finite number, got ${String(config.delta)}`)
  }
  if (config.comparisons.length === 0) {
    throw new IntegrationError("invalid-config", "frozen comparison set must not be empty")
  }
  for (const pair of config.comparisons) {
    if (pair.length !== 2 || pair[0] === pair[1]) {
      throw new IntegrationError(
        "invalid-config",
        `each comparison must be two distinct reference keys, got ${JSON.stringify(pair)}`,
      )
    }
  }
  if (config.seedKey.length === 0) {
    throw new IntegrationError("invalid-config", "seedKey must not be empty")
  }
  if (!Number.isInteger(config.minimumCommonValidStates) || config.minimumCommonValidStates < 1) {
    throw new IntegrationError("invalid-config", "minimumCommonValidStates must be a positive integer")
  }
  if (config.primaryMode === config.sensitivityMode) {
    throw new IntegrationError(
      "invalid-config",
      "primaryMode and sensitivityMode must differ (sensitivity analysis must be a second reading)",
    )
  }
}

/**
 * test 行闸门：正式实验未批准时拒绝任何 test 行。
 *
 * 与 `statistics/delta.ts` 的 `assertNonTestRowsForTuning` 同纪律：整批失败，
 * 不把违规行"排除后继续"——那等于用 test 数据跑了分析又假装没跑。
 */
function assertNoTestRowsUnlessApproved(
  states: readonly StateRowRecord[],
  config: AnalyzeConfig,
): void {
  if (config.formalExperimentApproved === true) return
  const offender = states.find((state) => state.split === "test")
  if (offender !== undefined) {
    throw new AnalysisError(
      "test-access-violation",
      `analyze: formal experiment is not approved; refusing to read test state ${offender.stateId} ` +
        `(lineage ${offender.lineageId}). Set formalExperimentApproved only after the freeze is signed off.`,
    )
  }
}

/**
 * `predictions.jsonl` 行 → 参照键（与 `metrics/referenceKeyOf` 同一公式）。
 *
 * 只用于把行的语义声明（`scoreKind`）映射到参照身份；公式必须与 metrics 层一致，
 * 否则 chanceAgreement 的键会和估计量的键对不上。
 */
function referenceKeyOfInput(input: {
  referenceFamily: string
  implementationName: string
  configHash: string
}): string {
  return `${input.referenceFamily}|${input.implementationName}|${input.configHash}`
}

/** 状态行 → metrics 的结构化输入（多出来的字段不参与计算）。 */
function stateInputOf(row: StateRowRecord): StateRecordInput {
  return {
    stateId: row.stateId,
    lineageId: row.lineageId,
    planId: row.planId,
    gameId: row.gameId,
    split: row.split,
    samplingWeight: row.samplingWeight,
    llmActionKey: row.llmActionKey,
    alignmentQuality: row.alignmentQuality,
    decisionSource: row.decisionSource,
    runtimeGate: row.runtimeGate,
    selectedForPrimary: row.selectedForPrimary,
    exclusionReasons: row.exclusionReasons,
    strata: row.strata,
  }
}

function stateMetaOf(row: StateRowRecord): StateMeta {
  return {
    stateId: row.stateId,
    lineageId: row.lineageId,
    planId: row.planId,
    gameId: row.gameId,
    split: row.split,
    samplingWeight: row.samplingWeight,
    strata: row.strata,
  }
}

/** 逐参照族汇总请求/实际预算出现过的键（并集，缺字段要看得见）。 */
function budgetKeysOf(
  predictions: readonly PredictionRowRecord[],
  field: "requestedBudget" | "actualBudget",
): Record<string, string[]> {
  const out: Record<string, Set<string>> = {}
  for (const prediction of predictions) {
    const budget = prediction[field]
    if (budget === undefined) continue
    const bucket = (out[prediction.referenceFamily] ??= new Set<string>())
    for (const key of Object.keys(budget)) bucket.add(key)
  }
  const result: Record<string, string[]> = {}
  for (const family of Object.keys(out).sort()) {
    result[family] = [...out[family]!].sort()
  }
  return result
}

/**
 * 机器产物对账：证明四类参照真的共享同一份合法动作表、决策来源与预算读数真的被传递。
 *
 * 只做**账目**，不判研究结论：哈希不一致会让主结果不可用，但那是下游闸门的事。
 */
export function reconcile(
  states: readonly StateRowRecord[],
  predictions: readonly PredictionRowRecord[],
): ReconciliationReport {
  const notes: string[] = []
  const byState = new Map<string, Set<string>>()
  const stateIdsWithPrediction = new Set<string>()
  for (const prediction of predictions) {
    stateIdsWithPrediction.add(prediction.stateId)
    const bucket = byState.get(prediction.stateId) ?? new Set<string>()
    bucket.add(prediction.legalActionHash)
    byState.set(prediction.stateId, bucket)
  }
  const legalActionHashByState: Record<string, string | null> = {}
  const legalActionHashMismatchStateIds: string[] = []
  for (const stateId of [...byState.keys()].sort()) {
    const hashes = [...byState.get(stateId)!].sort()
    legalActionHashByState[stateId] =
      hashes.length === 1 ? hashes[0]! : null
    if (hashes.length !== 1) legalActionHashMismatchStateIds.push(stateId)
  }
  if (legalActionHashMismatchStateIds.length > 0) {
    notes.push(
      `${legalActionHashMismatchStateIds.length} 个状态上的参照没有共用同一份合法动作表（legalActionHash 不一致）`,
    )
  }
  const statesWithoutPrediction = states
    .map((state) => state.stateId)
    .filter((stateId) => !stateIdsWithPrediction.has(stateId))
  if (statesWithoutPrediction.length > 0) {
    notes.push(`${statesWithoutPrediction.length} 个状态没有任何参照输出（不进入共同有效状态集）`)
  }

  const rowsByReferenceFamily: Record<string, number> = {}
  const familiesWithActualBudget = new Set<string>()
  for (const prediction of predictions) {
    const identity = `${prediction.referenceFamily}|${prediction.implementationName}|${prediction.configHash}`
    rowsByReferenceFamily[identity] = (rowsByReferenceFamily[identity] ?? 0) + 1
    if (prediction.actualBudget !== undefined) familiesWithActualBudget.add(prediction.referenceFamily)
  }
  for (const family of ["random", "greedy", "beam", "ismcts"]) {
    if (familiesWithActualBudget.has(family)) continue
    if (Object.keys(rowsByReferenceFamily).some((key) => key.startsWith(`${family}|`))) {
      notes.push(`${family} 参照没有 actualBudget 读数`)
    }
  }

  const decisionSourceCounts: Record<string, number> = {}
  const runtimeGateCounts: Record<string, number> = {}
  const alignmentQualityCounts: Record<string, number> = {}
  let primaryEligibleStateCount = 0
  let excludedStateCount = 0
  for (const state of states) {
    decisionSourceCounts[state.decisionSource] = (decisionSourceCounts[state.decisionSource] ?? 0) + 1
    runtimeGateCounts[state.runtimeGate] = (runtimeGateCounts[state.runtimeGate] ?? 0) + 1
    alignmentQualityCounts[state.alignmentQuality] =
      (alignmentQualityCounts[state.alignmentQuality] ?? 0) + 1
    if (state.exclusionReasons.length > 0) excludedStateCount += 1
    if (state.selectedForPrimary) primaryEligibleStateCount += 1
  }

  return {
    legalActionHashByState,
    legalActionHashMismatchStateIds,
    rowsByReferenceFamily,
    requestedBudgetKeysByFamily: budgetKeysOf(predictions, "requestedBudget"),
    actualBudgetKeysByFamily: budgetKeysOf(predictions, "actualBudget"),
    familiesWithActualBudget: [...familiesWithActualBudget].sort(),
    decisionSourceCounts,
    runtimeGateCounts,
    alignmentQualityCounts,
    primaryEligibleStateCount,
    excludedStateCount,
    notes,
  }
}

/** 每类 split 的谱系数（评估闸门用）。 */
function lineageCountsOf(rows: readonly { lineageId: string; split: StateRowRecord["split"] }[]): LineageCounts {
  const bySplit: Record<string, Set<string>> = {}
  for (const row of rows) {
    const bucket = (bySplit[row.split] ??= new Set<string>())
    bucket.add(row.lineageId)
  }
  return {
    calibration: bySplit.calibration?.size ?? 0,
    validation: bySplit.validation?.size ?? 0,
    test: bySplit.test?.size ?? 0,
  }
}

function pointsFor(
  states: readonly StateRowRecord[],
  predictions: readonly PredictionRowRecord[],
): MetricsPointInput[] {
  const byState = new Map<string, PredictionRowRecord[]>()
  for (const prediction of predictions) {
    const bucket = byState.get(prediction.stateId) ?? []
    bucket.push(prediction)
    byState.set(prediction.stateId, bucket)
  }
  const points: MetricsPointInput[] = []
  for (const row of states) {
    const bucket = byState.get(row.stateId)
    if (bucket === undefined) continue
    const state = stateInputOf(row)
    for (const prediction of bucket) {
      points.push({ state, prediction: prediction satisfies ReferenceOutputInput })
    }
  }
  return points
}

/**
 * 跑完整链路，产出 `metrics.json`。
 *
 * 不抛"研究结论"错误：样本不足、replicate 不足、区间过宽都是**返回值里的**
 * `insufficientReasons` / `blockingReasons`；只有输入/配置违规与 test 行越界才抛。
 */
export async function analyze(input: AnalyzeInput): Promise<AnalyzeResult> {
  const { states, predictions, config } = input
  assertConfig(config)
  assertNoTestRowsUnlessApproved(states, config)

  const reconciliation = reconcile(states, predictions)
  const points = pointsFor(states, predictions)
  if (points.length === 0) {
    throw new AnalysisError("empty-rows", "analyze: no (state, prediction) point could be assembled")
  }

  // ── metrics：主口径 + 敏感性口径 + 决策来源分列 + 预登记分层 ──────────────
  const primaryPoints = evaluateAgreementPoints(points, { mode: config.primaryMode, queue: PRIMARY_QUEUE })
  const primary = summarizeAgreement(primaryPoints, config.primaryMode)
  const sensitivityPoints = evaluateAgreementPoints(points, {
    mode: config.sensitivityMode,
    queue: PRIMARY_QUEUE,
  })
  const sensitivity = summarizeAgreement(sensitivityPoints, config.sensitivityMode)

  const decisionSources: Record<string, AgreementSummary> = {}
  for (const source of ["chance-applied", "fallback"] satisfies DecisionSource[]) {
    const results = evaluateAgreementPoints(points, {
      mode: config.primaryMode,
      queue: decisionSourceQueue(source),
    })
    decisionSources[source] = summarizeAgreement(results, config.primaryMode)
  }

  const strata: Record<string, AgreementSummary> = {}
  for (const [key, allowed] of Object.entries(config.registeredStrata ?? {})) {
    for (const value of allowed) {
      const filtered = points.filter((point) => point.state.strata?.[key] === value)
      if (filtered.length === 0) continue
      const results = evaluateAgreementPoints(filtered, { mode: config.primaryMode, queue: PRIMARY_QUEUE })
      strata[`${key}=${value}`] = summarizeAgreement(results, config.primaryMode)
    }
  }

  // ── 概率型参照的随机机会读数（F2）────────────────────────────────────────
  // 只对声明 `scoreKind === "probability"` 的参照计算；确定算法的 exact / tie-aware
  // 口径不被本块影响（它们不进这个表）。
  const probabilityReferenceKeys = [
    ...new Set(
      predictions
        .filter((prediction) => prediction.scoreKind === "probability")
        .map((prediction) => referenceKeyOfInput(prediction)),
    ),
  ].sort()
  const chanceAgreement: MetricsDocument["chanceAgreement"] = {}
  // 概率型参照的逐点结果留作**状态值**输入（t27 F1）：估计量用的是状态内 seed 均值的
  // chanceMass，不是这个 summary 里的总平均。
  const chancePointResults: Record<string, ReturnType<typeof evaluateChanceAgreementPoints>> = {}
  for (const referenceKey of probabilityReferenceKeys) {
    const familyPoints = points.filter(
      (point) => referenceKeyOfInput(point.prediction) === referenceKey,
    )
    if (familyPoints.length === 0) continue
    const results = evaluateChanceAgreementPoints(familyPoints, {
      mode: config.primaryMode,
      queue: PRIMARY_QUEUE,
    })
    chancePointResults[referenceKey] = results
    const summary = summarizeChanceAgreement(results)
    chanceAgreement[referenceKey] = {
      referenceKey: summary.referenceKey,
      notApplicablePoints: summary.notApplicablePoints,
      scoredPoints: summary.scoredPoints,
      excludedPoints: summary.excludedPoints,
      meanMass: summary.meanMass,
      meanSupportSize: summary.meanSupportSize,
      exclusionCounts: summary.exclusionCounts,
    }
  }

  // ── 状态值 → 共同有效状态集 → 估计量 ──────────────────────────────────────
  const stateMeta = new Map(states.map((row) => [row.stateId, stateMetaOf(row)]))
  // 值表的语义分工（t27 F1）：确定算法用 exact-match 0/1 均值；概率型参照用
  // 状态内 chanceMass 均值。两者拼进**同一张**共同状态值表后，所有层级估计量、
  // 配对差与区间都按同一层级结构计算（禁止用逐点 meanMass 替代）。
  const probabilityKeySet = new Set(probabilityReferenceKeys)
  const agreementPointsOnly = primaryPoints.filter(
    (point) => !probabilityKeySet.has(point.referenceKey),
  )
  const built = buildReferenceStateValues({ results: agreementPointsOnly, states: stateMeta })
  const chanceValues: ReferenceStateValue[] = []
  const chanceValueDiagnostics: { stateId: string; referenceKey: string; reasons: string[] }[] = []
  for (const referenceKey of probabilityReferenceKeys) {
    const results = chancePointResults[referenceKey]
    if (results === undefined) continue
    const chanceBuilt = buildChanceReferenceStateValues({ results, states: stateMeta })
    chanceValues.push(...chanceBuilt.values)
    chanceValueDiagnostics.push(...chanceBuilt.diagnostics)
  }
  const valueTable = toValueTable([...built.values, ...chanceValues])
  if (valueTable.referenceKeys.length === 0) {
    throw new AnalysisError("empty-rows", "analyze: no reference produced a usable state value")
  }
  // random-advantage / 分类候选只能基于 chance-mass 值：配置里的随机参照必须真的是
  // 概率型参照，否则整批输入违规（不静默降级成 exact/tie-aware）。
  if (!probabilityKeySet.has(config.randomReferenceKey)) {
    throw new AnalysisError(
      "invalid-config",
      `analyze: randomReferenceKey ${config.randomReferenceKey} 不是概率型参照（` +
        `scoreKind!=="probability"）⇒ 无法得到 chanceMass 值；random-advantage 不得改用 exact/tie-aware`,
    )
  }

  const requestedEstimator = config.primaryEstimator
  const secondaryEstimator = requestedEstimator === "plan-macro" ? "state-micro" : "plan-macro"

  const bootstrap: BootstrapResult = bootstrapPairedValues({
    rows: valueTable.rows,
    values: valueTable.values,
    options: {
      ...(config.replicates !== undefined ? { replicates: config.replicates } : {}),
      ...(config.minimumValidReplicates !== undefined
        ? { minimumValidReplicates: config.minimumValidReplicates }
        : {}),
      seedKey: config.seedKey,
    },
  })

  // 冻结比较集合：每个参照键都必须有值，否则配置与产物不匹配（配置违规，整批失败）。
  const missing = config.comparisons
    .flat()
    .filter((key) => bootstrap.pointEstimates[key] === undefined)
  if (missing.length > 0) {
    throw new IntegrationError(
      "invalid-config",
      `frozen comparisons reference unknown reference keys: ${missing.join(", ")}; ` +
        `known keys: ${Object.keys(bootstrap.pointEstimates).join(", ") || "(none)"}`,
    )
  }
  const samples = config.comparisons.map(([a, b]) =>
    pairedDifferences(bootstrap, a, b, requestedEstimator, `${a}~${b}`),
  )
  const intervals: MultipleComparisonResult = bonferroniIntervals({
    samples,
    ...(config.m !== undefined ? { m: config.m } : {}),
    ...(config.familyWiseAlpha !== undefined ? { familyWiseAlpha: config.familyWiseAlpha } : {}),
    ...(config.minimumValidReplicates !== undefined
      ? { minimumValidReplicates: config.minimumValidReplicates }
      : {}),
  })
  const verdicts: PairedVerdict[] = intervals.intervals.map((interval) =>
    decideVerdict({
      comparisonId: interval.comparisonId,
      referenceA: interval.referenceA,
      referenceB: interval.referenceB,
      estimator: requestedEstimator,
      pointEstimate: interval.pointEstimate,
      interval: interval.interval,
      delta: config.delta,
    }),
  )

  // 逐一排除谱系：焦点 = 点估计最高者（随机参照不参与领取标签，但仍是读数）。
  const pointEstimates: Record<string, number> = {}
  for (const [key, pair] of Object.entries(bootstrap.pointEstimates)) {
    pointEstimates[key] = requestedEstimator === "plan-macro" ? pair.planMacro : pair.stateMicro
  }
  const ranked = Object.entries(pointEstimates)
    .filter(([key]) => key !== config.randomReferenceKey)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
  let leaveOneLineageOutResult: LeaveOneLineageOutResult | null = null
  // 逐一排除谱系只在**≥2 个谱系**时有定义：只有一个谱系时排除它就没有行了，
  // 上游会直接抛 empty-rows。这里显式降级为 null（并由 notes 说明），不吞错。
  const lineageIdCount = new Set(valueTable.rows.map((row) => row.lineageId)).size
  if (ranked.length > 0 && valueTable.rows.length > 0 && lineageIdCount >= 2) {
    leaveOneLineageOutResult = leaveOneLineageOut({
      rows: valueTable.rows,
      values: valueTable.values,
      estimator: requestedEstimator,
      focalKey: ranked[0]![0],
      delta: config.delta,
    })
  }

  // ── 分类前置闸门（candidateOnly；本函数不签发标签） ────────────────────────
  const engineeringOnly = config.formalExperimentApproved !== true
  const assessment: AssessmentResult = assessClassification({
    estimator: requestedEstimator,
    track: config.track,
    delta: config.delta,
    pointEstimates,
    verdicts,
    randomReferenceKey: config.randomReferenceKey,
    // 随机参照的点估计来自 chance-mass 状态值（上面保证 randomReferenceKey 必为概率型）
    randomValueKind: "chance-mass" as const,
    replicatesValid: bootstrap.replicatesValid,
    minimumValidReplicates: config.minimumValidReplicates ?? 1900,
    commonValidStates: valueTable.rows.length,
    minimumCommonValidStates: config.minimumCommonValidStates,
    lineageCounts: lineageCountsOf(valueTable.rows),
    minimumLineages: config.minimumLineages,
    probeGate: {
      complete: false,
      reasons: ["probe-results-not-attached-in-this-version"],
    },
    equivalenceGate: { unresolvedClasses: 0 },
    ...(leaveOneLineageOutResult !== null ? { leaveOneLineageOut: leaveOneLineageOutResult } : {}),
    ...(config.tieSet !== undefined ? { tieSet: config.tieSet } : {}),
    ...(config.freezeAttestation !== undefined ? { freezeAttestation: config.freezeAttestation } : {}),
    frozenPrimaryEstimator: requestedEstimator,
    engineeringOnly,
  })

  // ── 参照账目 ──────────────────────────────────────────────────────────────
  const references = valueTable.referenceKeys.map((referenceKey) => {
    const rows = predictions.filter(
      (prediction) =>
        `${prediction.referenceFamily}|${prediction.implementationName}|${prediction.configHash}` ===
        referenceKey,
    )
    const sample = rows[0]
    const scored = primaryPoints.filter((point) => point.referenceKey === referenceKey && point.status === "scored")
    const excluded = primaryPoints.filter(
      (point) => point.referenceKey === referenceKey && point.status === "excluded",
    )
    const present = new Set(
      [...built.values, ...chanceValues]
        .filter((value) => value.referenceKey === referenceKey)
        .map((value) => value.stateId),
    )
    return {
      referenceKey,
      referenceFamily: sample?.referenceFamily ?? "unknown",
      implementationName: sample?.implementationName ?? "unknown",
      configHash: sample?.configHash ?? "unknown",
      predictionRows: rows.length,
      scoredPoints: scored.length,
      excludedPoints: excluded.length,
      commonValidStates: valueTable.rows.filter((row) => present.has(row.stateId)).length,
    }
  })

  const notes: string[] = []
  if (engineeringOnly) {
    notes.push("formalExperimentApproved=false ⇒ 本次分析只作工程链路核对，不给研究标签")
  }
  if (reconciliation.legalActionHashMismatchStateIds.length > 0) {
    notes.push("合法动作表不一致 ⇒ 共同有效状态集不可用于正式比较")
  }
  if (valueTable.droppedStateIds.length > 0) {
    notes.push(`${valueTable.droppedStateIds.length} 个状态只在部分参照里有值，已退出共同有效状态集`)
  }
  if (lineageIdCount < 2) {
    notes.push(`共同有效状态集只有 ${String(lineageIdCount)} 个谱系，逐一排除谱系读数不可定义（leaveOneLineageOut=null）`)
  }
  notes.push(`主估计量 = ${requestedEstimator}；敏感性口径 = ${config.sensitivityMode}`)
  if (Object.keys(chanceAgreement).length > 0) {
    notes.push(
      "概率型参照的状态值 = 状态内 chanceMass 均值（先聚合 seed，再进共同状态值表）；" +
        `点估计、配对差与区间都用它（randomReferenceKey=${config.randomReferenceKey}）`,
    )
    notes.push(
      "该族的 exact / tie-aware 只作展示读数（均匀分布 tie 集合退化的口径假值），" +
        "不进入 random-advantage 或任何分类候选",
    )
  }
  if (chanceValueDiagnostics.length > 0) {
    notes.push(
      `${String(chanceValueDiagnostics.length)} 个 (概率型参照, 状态) 组合没有可用状态值（见 excludedPoints / 排除原因）`,
    )
  }

  const document: MetricsDocument = {
    schemaVersion: "search-behavior-metrics/1",
    engineeringOnly,
    primary,
    sensitivity,
    decisionSources,
    strata,
    chanceAgreement,
    references,
    statistics: {
      estimator: requestedEstimator,
      secondaryEstimator,
      delta: { frozen: config.delta },
      bootstrap,
      intervals,
      verdicts,
      leaveOneLineageOut: leaveOneLineageOutResult,
    },
    assessment,
    reconciliation,
    commonValidStates: valueTable.rows.length,
    droppedStateIds: valueTable.droppedStateIds,
    notes,
  }
  return { document, primaryPoints }
}

/**
 * 参照输出 → `predictions.jsonl` 行（唯一适配点）。
 *
 * 只做**字段改名与形状收拢**，不重算任何读数：并列集合、覆盖率、预算都照抄各参照
 * 自己的产出（口径唯一来源在各参照族 / t10 适配层）。
 */
export interface ReferenceOutputLike {
  stateId: string
  referenceFamily: string
  implementationName: string
  implementationVersion: string
  configHash: string
  searchSeed: number
  /**
   * 预算块。各参照族用**具名 interface** 给出（没有字符串索引签名），因此这里只要求
   * `object`，由 {@link budgetRecordOf} 收拢成 `Record<string, …>` 落盘。
   */
  requestedBudget: object
  actualBudget: object
  legalActionKeys: readonly string[]
  legalActionHash: string
  eligibleActionKeys: readonly string[]
  evaluatedActionKeys: readonly string[]
  scores: Readonly<Record<string, number>>
  referenceActionKey: string | null
  tieActionKeys: readonly string[]
  scoreCoverage: number
  truncated: boolean
  truncatedReason: string | null
  transitionErrors: readonly unknown[]
  elapsedMs: number
  validForPrimary: boolean
  invalidReasons: readonly string[]
  /** ISMCTS 的访问读数（按 actionKey）。 */
  auxiliaryScores?: {
    rawVisitSum: Record<string, number>
    visitMeanPerDeterminization: Record<string, number>
    visitProbabilityNormalizedByActualTotal: Record<string, number>
  }
  /** 分数语义（`probability` = Uniform Random；其余为价值型）。 */
  scoreKind?: "probability" | "value"
  /** 实际被展开/保留的根（Beam 用 `rootKeysAfterPruning`）。 */
  rootRetainedActionKeys?: readonly string[]
  rootKeysAfterPruning?: readonly string[]
  crossDeterminizationDiagnostics?: readonly { message: string }[]
}

/** 预算块 → 可落盘的扁平记录（只保留标量；嵌套结构按 JSON 文本保留）。 */
function budgetRecordOf(value: object): Record<string, number | string | null> {
  const out: Record<string, number | string | null> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (raw === null || typeof raw === "number" || typeof raw === "string") {
      out[key] = raw
      continue
    }
    if (typeof raw === "boolean") {
      out[key] = raw ? "true" : "false"
      continue
    }
    if (raw !== undefined) out[key] = JSON.stringify(raw)
  }
  return out
}

function errorTextOf(error: unknown): string {
  if (typeof error === "string") return error
  if (error !== null && typeof error === "object") {
    const record = error as Record<string, unknown>
    const phase = typeof record.phase === "string" ? record.phase : null
    const message = typeof record.message === "string" ? record.message : JSON.stringify(record)
    return phase === null ? message : `${phase}: ${message}`
  }
  return String(error)
}

export function predictionRowOf(output: ReferenceOutputLike): PredictionRowRecord {
  const rootKeys = output.rootRetainedActionKeys ?? output.rootKeysAfterPruning
  const visits =
    output.auxiliaryScores === undefined
      ? undefined
      : {
          rawVisitSum: output.auxiliaryScores.rawVisitSum,
          visitMeanPerDeterminization: output.auxiliaryScores.visitMeanPerDeterminization,
          visitProbabilityNormalizedByActualTotal:
            output.auxiliaryScores.visitProbabilityNormalizedByActualTotal,
          truncated: output.truncated,
        }
  return {
    schemaVersion: "search-behavior-predictions/1",
    stateId: output.stateId,
    referenceFamily: output.referenceFamily,
    implementationName: output.implementationName,
    implementationVersion: output.implementationVersion,
    configHash: output.configHash,
    searchSeed: output.searchSeed,
    requestedBudget: budgetRecordOf(output.requestedBudget),
    actualBudget: budgetRecordOf(output.actualBudget),
    legalActionKeys: [...output.legalActionKeys],
    legalActionHash: output.legalActionHash,
    eligibleActionKeys: [...output.eligibleActionKeys],
    evaluatedActionKeys: [...output.evaluatedActionKeys],
    scores: { ...output.scores },
    referenceActionKey: output.referenceActionKey,
    tieActionKeys: [...output.tieActionKeys],
    scoreCoverage: output.scoreCoverage,
    truncated: output.truncated,
    truncatedReason: output.truncatedReason,
    transitionErrors: output.transitionErrors.map(errorTextOf),
    crossDeterminizationErrors: (output.crossDeterminizationDiagnostics ?? []).map(
      (diagnostic) => diagnostic.message,
    ),
    elapsedMs: output.elapsedMs,
    validForPrimary: output.validForPrimary,
    invalidReasons: [...output.invalidReasons],
    ...(output.scoreKind !== undefined ? { scoreKind: output.scoreKind } : {}),
    ...(rootKeys !== undefined ? { rootRetainedActionKeys: [...rootKeys] } : {}),
    ...(visits !== undefined ? { visits } : {}),
  }
}

/**
 * 从一批状态记录直接跑参照族的装配助手签名（端到端夹具与 CLI 共用）。
 *
 * 只做"把恢复状态喂给已有 runner"，不实现任何搜索：
 * `runners` 是三个 Track A 族的 `run*Reference` 与 ISMCTS 适配层。
 */
export interface ReferenceRunInput {
  stateId: string
  state: GameState
  who: 0 | 1
  searchSeed: number
}

export type ReferenceRunner = (input: ReferenceRunInput) => Promise<PredictionRowRecord>

export function stateRowOfLoaded(row: {
  stateId: string
  lineageId: string
  planId: string
  planContentHash: string
  gameId: string
  split: StateRowRecord["split"]
  strata: Readonly<Record<string, string>>
  samplingWeight: number
  stateSignature: string
  legalActionHash: string
  llmActionKey: string | null
  alignmentQuality: StateRowRecord["alignmentQuality"]
  decisionSource: StateRowRecord["decisionSource"]
  runtimeGate: StateRowRecord["runtimeGate"]
  chanceApplied: boolean
  fallbackPolicy: string | null
  exclusionReason: string | null
  exclusionReasons: readonly string[]
  selectedForPrimary: boolean
  source?: StateRowRecord["source"]
}): StateRowRecord {
  return {
    schemaVersion: "search-behavior-states/1",
    stateId: row.stateId,
    lineageId: row.lineageId,
    planId: row.planId,
    planContentHash: row.planContentHash,
    gameId: row.gameId,
    split: row.split,
    strata: row.strata,
    samplingWeight: row.samplingWeight,
    stateSignature: row.stateSignature,
    legalActionHash: row.legalActionHash,
    llmActionKey: row.llmActionKey,
    alignmentQuality: row.alignmentQuality,
    decisionSource: row.decisionSource,
    runtimeGate: row.runtimeGate,
    chanceApplied: row.chanceApplied,
    fallbackPolicy: row.fallbackPolicy,
    exclusionReason: row.exclusionReason,
    exclusionReasons: [...row.exclusionReasons],
    selectedForPrimary: row.selectedForPrimary,
    ...(row.source !== undefined ? { source: row.source } : {}),
  }
}
