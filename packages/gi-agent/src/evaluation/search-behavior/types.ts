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
 * search-behavior/types — 集成层的**产物 schema**（t3 冻结）。
 *
 * 这一层只做两件事：
 * 1. 把 requirements.json `records` 段冻结的字段名写成 TypeScript 类型，供 CLI 落盘与
 *    端到端夹具对账；
 * 2. 给出 `分析配置`（冻结项）与 `对账报告` 的结构。
 *
 * 它**不定义**任何子模块的内部类型：`states.jsonl` 的行直接复用 state-loader 的
 * `LoadedStateRow`（去掉进程内 `state` 后序列化），`predictions.jsonl` 的行直接复用各
 * 参照族的 `ReferenceOutputBase`（再加可选的访问读数与根保留集合）。子模块的口径与
 * 计算公式**不在这里重写**——本目录不做第二份实现。
 */

import type {
  ReferenceOutputInput,
  SplitName,
  StateRecordInput,
  VisitReadout,
} from "./metrics/types.js"
import type { AssessmentResult } from "./statistics/assess.js"
import type { BootstrapResult } from "./statistics/bootstrap.js"
import type { DeltaDetermination } from "./statistics/delta.js"
import type { MultipleComparisonResult } from "./statistics/multiple-comparisons.js"
import type { PairedVerdict } from "./statistics/verdicts.js"
import type { AgreementSummary } from "./metrics/agreement.js"
import type { LeaveOneLineageOutResult } from "./statistics/sensitivity.js"
import type { LineageCounts } from "./statistics/assess.js"

/** 产物 schema 版本（任一行形状变化都必须递增）。 */
export const STATES_SCHEMA = "search-behavior-states/1" as const
export const PREDICTIONS_SCHEMA = "search-behavior-predictions/1" as const
export const DIAGNOSTICS_SCHEMA = "search-behavior-diagnostics/1" as const
export const PROBE_RESULTS_SCHEMA = "search-behavior-probe-results/1" as const
export const METRICS_SCHEMA = "search-behavior-metrics/1" as const

/**
 * `states.jsonl` 的一行（requirements.json `records.states.jsonl`）。
 *
 * 与 state-loader 的 `LoadedStateRow` 同形，但**不含**进程内 `state`
 * （恢复出的 `GameState` 只在本进程里用，绝不写入产物）。
 */
export interface StateRowRecord {
  schemaVersion: typeof STATES_SCHEMA
  stateId: string
  lineageId: string
  planId: string
  planContentHash: string
  gameId: string
  split: SplitName
  strata: Readonly<Record<string, string>>
  samplingWeight: number
  stateSignature: string
  legalActionHash: string
  llmActionKey: string | null
  alignmentQuality: "exact" | "partial"
  decisionSource: StateRecordInput["decisionSource"]
  runtimeGate: StateRecordInput["runtimeGate"]
  chanceApplied: boolean
  fallbackPolicy: string | null
  exclusionReason: string | null
  exclusionReasons: string[]
  selectedForPrimary: boolean
  /**
   * 行来源（复核用；不含状态本体）。
   *
   * F1-LOG-DECISION §6.8：`stateSource` 必须逐行落盘——`action-rpc-sidecar` 的行
   * `stateLogIndex` 恒 `-1` 且带 `actionStateOrdinal`；`pause-log` 的行沿用旧下标。
   * 缺这两个字段的分析无法区分"权威 RPC 状态"与"旧暂停点状态"，而这两者的可恢复性
   * 与缺陷记录完全不同（旧失败点永久保留，不补写成功）。
   */
  source?: {
    gameDir: string
    traceSeq: number
    stateLogIndex: number
    traceSignatures: "full" | "lean"
    backfill: { attempted: number; restored: number; missed: number }
    /** 状态来源；缺省按 `pause-log` 读（旧产物没有该键）。 */
    stateSource?: "pause-log" | "action-rpc-sidecar"
    /** sidecar 来源：trace 该 side 的第 n 个 action 条目对应的 `actionOrdinal`。 */
    actionStateOrdinal?: number
    /** sidecar 来源：`search-behavior-action-rpc-states/1`。 */
    sidecarSchemaVersion?: string
  }
}

/**
 * `predictions.jsonl` 的一行。
 *
 * = 参照族的 `ReferenceOutputBase`（字段名已冻结）+ 两个**可选**集成补充：
 * - `visits`：带访问统计的参照（ISMCTS）的三口径读数，供 metrics 的 visit gap / 曲线；
 * - `rootRetainedActionKeys`：实际保留的根集合，供预算曲线判"是否同时改变根剪枝"。
 */
export interface PredictionRowRecord extends ReferenceOutputInput {
  schemaVersion: typeof PREDICTIONS_SCHEMA
  /**
   * 规范化合法动作表哈希（四类参照在同一状态上必须相同）。
   *
   * `ReferenceOutputInput` 只声明了 metrics 需要的最小字段，不含本键；集成层把它
   * 提升为**必填**，因为"四类参照是否真的共用同一份表"是对账的第一条。
   */
  legalActionHash: string
  /** 参照实现版本（`ReferenceOutputBase.implementationVersion` 的落盘位）。 */
  implementationVersion: string
  elapsedMs: number
  /** 该参照的最终可用性判定（参照族自己给出；metrics 会再独立校验一遍）。 */
  validForPrimary: boolean
  invalidReasons: readonly string[]
  transitionErrors?: readonly string[]
  crossDeterminizationErrors?: readonly string[]
  rootRetainedActionKeys?: readonly string[]
  visits?: VisitReadout
  /**
   * 分数语义由参照族声明（`probability` / `value`）。chance-agreement 只对
   * `probability` 生效；缺省按"不适用"处理，绝不对价值型分数算概率质量。
   */
  scoreKind?: "probability" | "value"
}

/** `diagnostics.jsonl` 的一行（排除 / 转移 / 自检失败的统一诊断面）。 */
export interface DiagnosticRowRecord {
  schemaVersion: typeof DIAGNOSTICS_SCHEMA
  code: string
  severity: "error" | "warning"
  module: string
  message: string
  stateId?: string
  actionKey?: string
  referenceFamily?: string
  cause?: string
}

/** `probe-results.jsonl` 的一行（P1 / P2 / P6）。 */
export interface ProbeResultRecord {
  schemaVersion: typeof PROBE_RESULTS_SCHEMA
  probeId: string
  constructionParameters: Readonly<Record<string, unknown>>
  referenceConfigHash: string
  frozenExpectation: Readonly<Record<string, unknown>>
  actualObservation: Readonly<Record<string, unknown>>
  status: "passed" | "failed" | "inconclusive" | "not-tested"
  inconclusiveReason: string | null
}

/**
 * 分析配置（冻结项）。本结构只承载**已经在别处定好**的数值：
 * `delta` 必须来自非 test 数据（`statistics/delta.ts` 的 `determineDelta`），
 * 主估计量、主口径与比较集合都必须在 test 前冻结。
 */
export interface AnalyzeConfig {
  track: "A" | "B"
  /** 冻结 `delta`（>0）。本函数**不**重新计算它。 */
  delta: number
  /** 主估计量；DECISION §11 冻结为 `plan-macro`。 */
  primaryEstimator: "plan-macro" | "state-micro"
  /** 主 agreement 口径；冻结为 `exact-match`。 */
  primaryMode: "exact-match" | "tie-aware-match"
  /** 敏感性口径；冻结为 `tie-aware-match`。 */
  sensitivityMode: "exact-match" | "tie-aware-match"
  /**
   * 冻结的确认性比较集合：每项是 `[referenceA, referenceB]` 的参照键
   * （`referenceKeyOf` 的产出）。顺序即 `comparisonId` 顺序。
   */
  comparisons: readonly (readonly [string, string])[]
  /** Bonferroni 的冻结比较数量 `m`（必须 ≥ 实际比较数）。 */
  m?: number
  familyWiseAlpha?: number
  replicates?: number
  minimumValidReplicates?: number
  /** bootstrap 抽签种子键（同一键必须复现同一组索引）。 */
  seedKey: string
  /** 共同有效状态数下限（正式实验 1000）。 */
  minimumCommonValidStates: number
  /** 各类 split 的最少谱系数（正式实验 calibration≥1 / validation≥1 / test≥3）。 */
  minimumLineages: LineageCounts
  /** 随机机会参照的键（不领取族标签）。 */
  randomReferenceKey: string
  /** 预先登记的并列集合（validation 上登记；未登记则不给并列结论）。 */
  tieSet?: { referenceKeys: readonly string[]; preregistered: boolean }
  /** 冻结证明（delta 在 test 前确定）。缺失 ⇒ assessment 只给 notes。 */
  freezeAttestation?: { testFrozen: boolean; deltaFrozenBeforeTest: boolean }
  /** 预登记的分层（`strata` 的键 → 允许值）；只报这些，不做事后分层。 */
  registeredStrata?: Readonly<Record<string, readonly string[]>>
  /**
   * 正式实验已批准标记。**默认 false**：未批准时本模块拒绝任何 test 行、
   * 且 `assessment.engineeringOnly = true`（不给候选结论）。
   */
  formalExperimentApproved?: boolean
}

/** 输入违规（配置缺冻结项、test 行越界等）直接抛这个错误。 */
export class IntegrationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(`[${code}] ${message}`)
    this.name = "IntegrationError"
    this.code = code
  }
}

/** 机器产物对账报告：证明四类参照真的吃同一份表、同一套来源与预算。 */
export interface ReconciliationReport {
  /** 每个状态上全部参照的 `legalActionHash` 是否一致。 */
  legalActionHashByState: Record<string, string | null>
  /** 哈希不一致的状态（非空 ⇒ 主结果不可用）。 */
  legalActionHashMismatchStateIds: string[]
  /** 每个参照族出现的行数。 */
  rowsByReferenceFamily: Record<string, number>
  /** 请求预算字段的并集（逐参照族；union 而非交集，缺字段要看得见）。 */
  requestedBudgetKeysByFamily: Record<string, string[]>
  /** 实际预算字段的并集。 */
  actualBudgetKeysByFamily: Record<string, string[]>
  /** 哪些参照族给了实际预算读数（`actualBudget` 非空）。 */
  familiesWithActualBudget: string[]
  /** 决策来源传递账目（states.jsonl 里的计数，按 `decisionSource`）。 */
  decisionSourceCounts: Record<string, number>
  /** 运行时接管传递账目。 */
  runtimeGateCounts: Record<string, number>
  /** 对齐质量计数。 */
  alignmentQualityCounts: Record<string, number>
  /** 主队列可用状态数（`selectedForPrimary` 且 rule-native 且 gate=none）。 */
  primaryEligibleStateCount: number
  /** 有排除原因的状态数。 */
  excludedStateCount: number
  notes: string[]
}

/** `metrics.json`（= `analyze` 的产物）。**不含**最终研究标签。 */
export interface MetricsDocument {
  schemaVersion: typeof METRICS_SCHEMA
  /** 本次分析是否只用于工程预试（正式实验未批准时为 true）。 */
  engineeringOnly: boolean
  /** 主估计量 / 主口径的读数。 */
  primary: AgreementSummary
  /** 敏感性口径（同一批点、另一种裁决）。 */
  sensitivity: AgreementSummary
  /** 决策来源分列（chance-applied / fallback 各自单独报）。 */
  decisionSources: Record<string, AgreementSummary>
  /** 预登记分层的读数（未登记的分层不出现）。 */
  strata: Record<string, AgreementSummary>
  /**
   * 概率型参照（当前只有 Uniform Random）的随机机会读数（t4 发现 F2）。
   *
   * 口径 = 参照分配给被测动作的**概率质量**（规范化到唯一动作上通常 = 1/|A|）。
   * 与 `primary` / `sensitivity` 互相独立：确定算法的 exact / tie-aware 不变。
   */
  chanceAgreement: Record<
    string,
    {
      referenceKey: string
      notApplicablePoints: number
      scoredPoints: number
      excludedPoints: number
      meanMass: number | null
      meanSupportSize: number | null
      exclusionCounts: Record<string, number>
    }
  >
  /** 每个参照的身份与样本账目。 */
  references: {
    referenceKey: string
    referenceFamily: string
    implementationName: string
    configHash: string
    predictionRows: number
    scoredPoints: number
    excludedPoints: number
    commonValidStates: number
  }[]
  statistics: {
    estimator: string
    secondaryEstimator: string
    delta: DeltaDetermination | { frozen: number }
    bootstrap: BootstrapResult
    intervals: MultipleComparisonResult
    verdicts: PairedVerdict[]
    leaveOneLineageOut: LeaveOneLineageOutResult | null
  }
  /** 分类前置闸门 + 候选复算（`candidateOnly: true`，标签权在决策角色）。 */
  assessment: AssessmentResult
  /** 排除与对账账目。 */
  reconciliation: ReconciliationReport
  /** 共同有效状态数（全部参照都有值的状态）。 */
  commonValidStates: number
  /** 被丢弃的非共同状态（只在部分参照里有值）。 */
  droppedStateIds: string[]
  /** 不构成研究标签的说明与阻断原因（与 assessment.blockingReasons 互补）。 */
  notes: string[]
}
