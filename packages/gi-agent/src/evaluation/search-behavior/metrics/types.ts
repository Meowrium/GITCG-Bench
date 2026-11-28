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
 * 搜索行为识别实验：metrics / statistics / probes 三层共用的词表与输入类型。
 *
 * 本文件只声明**结构化**输入（structural typing），不 import t10/t12 的具体实现类型：
 * 上游产出（`states.jsonl` / `predictions.jsonl`）在 requirements.json 的
 * `records` 段冻结了字段名，这里按那些字段名声明 metrics 需要的最小子集。
 * 集成时上游记录只要带这些字段即可直接传入，多出来的字段不参与计算。
 *
 * 三条硬口径（见 DECISION.md §10–§11 与 requirements.json `metrics`）：
 * - `exact-match` 是主口径，`tie-aware-match` 只作敏感性分析；
 * - 并列集合只由**已求值**且有限的有效分数、按冻结容差确定；
 *   未求值动作、零 visit、默认 Q 都不得进入并列集合；
 * - 缺失读数不得补默认值，只能变成显式排除原因。
 */

/** 数据划分闭集（experiment 侧 `search-behavior-seeds/1` 的 role）。 */
export type SplitName = "pilot" | "calibration" | "validation" | "test"

/** 决策来源闭集（DECISION.md §3）。 */
export type DecisionSource = "rule-native" | "chance-applied" | "fallback" | "unknown"

/** 运行时接管闭集（DECISION.md §3，优先级 spend > search > none）。 */
export type RuntimeGate = "none" | "search" | "spend"

/** 被测动作对齐质量；`partial` 一律排除主结果。 */
export type AlignmentQuality = "exact" | "partial"

/** 主口径与敏感性口径。 */
export type AgreementMode = "exact-match" | "tie-aware-match"

/** 两个冻结估计量；主估计量固定为 `plan-macro`。 */
export type EstimatorId = "plan-macro" | "state-micro"

/** 本版 Track A 参照族名（configHash 冻结具体配置）。 */
export const REFERENCE_FAMILIES = [
  "uniform-random",
  "greedy-public-value",
  "controlled-beam-public-value",
  "current-ismcts-short-rollout-puct-fixed-identity",
] as const

/**
 * 参照族名：闭集给出补全提示，同时允许字符串，避免集成期新增族时被迫改本文件。
 * 族名不承载配置信息，唯一配置身份是 `configHash`。
 */
export type ReferenceFamily = (typeof REFERENCE_FAMILIES)[number] | (string & {})

/** 参照身份键：族 + 实现名 + 配置哈希。估计量按它分组。 */
export function referenceKeyOf(input: {
  referenceFamily: string
  implementationName?: string | null
  configHash: string
}): string {
  return `${input.referenceFamily}|${input.implementationName ?? "?"}|${input.configHash}`
}

/**
 * `states.jsonl` 中 metrics 需要的最小字段集（t12 state loader 产出）。
 *
 * `exclusionReasons` 是 loader 已经判定的状态级排除原因；metrics 只用不改，
 * 并在 `primary` 队列里要求它为空。
 */
export interface StateRecordInput {
  stateId: string
  lineageId: string
  planId: string
  gameId: string
  split: SplitName
  /** 固定抽样权重：该层合格数 / 实际选取数。 */
  samplingWeight: number
  /** 被测计划在该状态选择的动作键；缺失时为 null。 */
  llmActionKey: string | null
  alignmentQuality: AlignmentQuality | null
  decisionSource: DecisionSource
  runtimeGate: RuntimeGate
  selectedForPrimary: boolean
  exclusionReasons?: readonly string[]
  /** 规范化合法动作表（actionKey 列表），用于一致性检查。 */
  legalActionKeys?: readonly string[]
  strata?: Readonly<Record<string, string>>
}

/**
 * ISMCTS（以及任何带访问统计的参照）的 visit 读数。
 *
 * 三个字段分字段保存（DECISION.md §7）：原始访问求和、每确定化均值、
 * 按实际总访问量规范化的概率。metrics 优先用规范化概率；缺失时由
 * `rawVisitSum` 现算，并在结果里注明来源。
 */
export interface VisitReadout {
  rawVisitSum?: Readonly<Record<string, number>>
  visitMeanPerDeterminization?: Readonly<Record<string, number>>
  visitProbabilityNormalizedByActualTotal?: Readonly<Record<string, number>>
  /** 参照内部实际完成的访问总数（用于诊断，不参与归一化）。 */
  totalVisits?: number | null
  truncated?: boolean
}

/**
 * `predictions.jsonl` 中 metrics 需要的最小字段集（t10/t12 产出）。
 *
 * `scores` 只含**已求值**动作；`tieActionKeys` 由参照自己按冻结容差算出。
 * 两者都给时 metrics 用 `scores` 重算并列集合并检查一致性；只给
 * `tieActionKeys` 时直接采用（来源记录为 `tieActionKeys`）。
 */
export interface ReferenceOutputInput {
  stateId: string
  referenceFamily: ReferenceFamily
  implementationName: string
  configHash: string
  searchSeed: number
  legalActionKeys: readonly string[]
  eligibleActionKeys: readonly string[]
  evaluatedActionKeys: readonly string[]
  scores?: Readonly<Record<string, number>>
  referenceActionKey?: string | null
  tieActionKeys?: readonly string[]
  scoreCoverage?: number
  truncated: boolean
  truncatedReason?: string | null
  transitionErrors?: readonly string[]
  crossDeterminizationErrors?: readonly string[]
  /** 请求/实际预算读数；预算曲线按轴取层值。 */
  requestedBudget?: Readonly<Record<string, number | string | null>>
  actualBudget?: Readonly<Record<string, number | string | null>>
  /** 实际保留的根动作集合（预算曲线判"是否同时改变根剪枝"用）。 */
  rootRetainedActionKeys?: readonly string[]
  visits?: VisitReadout
  implementationVersion?: string
  /**
   * 分数语义（由参照族自己声明，不由 metrics 猜测）：
   * - `probability`：`scores` 是**概率分布**（当前只有 Uniform Random）；
   * - `value`：`scores` 是动作价值（Greedy / Beam / ISMCTS）。
   *
   * chance-agreement（随机机会读数）只对 `probability` 生效；缺省 = 未知，
   * 一律按"不适用"处理，绝不对价值型分数计算概率质量。
   */
  scoreKind?: "probability" | "value"
}

/** state 与某一参照输出组成的一个可评分点。 */
export interface MetricsPointInput {
  state: StateRecordInput
  prediction: ReferenceOutputInput
}

/** 一条"已求值动作 + 有效分数"记录（按 `actionKey` 字节序存放）。 */
export interface ScoredActionLike {
  actionKey: string
  score: number
}

/**
 * 一条参照输出的有效性判定结果。
 *
 * `tieSet` 是下游**唯一**允许使用的并列集合来源；`reasons` 非空即退出主结果。
 */
export interface PredictionDiagnostics {
  evaluatedActionKeys: string[]
  eligibleActionKeys: string[]
  /** 有效分数条目；`scores` 缺失时为 null（此时并列集合只能来自 `tieActionKeys`）。 */
  scored: ScoredActionLike[] | null
  /** 非有限分数键：它们是 `invalid-numeric-score`，不进并列集合。 */
  invalidScoreKeys: string[]
  tieSet: string[]
  tieSetSource: "scores" | "tieActionKeys" | "none"
  scoreCoverage: number
  reasons: string[]
  truncatedReason: string | null
}

/** 状态级排除原因码（与 requirements.json `errors.stateExclusion` 对齐）。 */
export const STATE_EXCLUSION_CODES = {
  nonActionDecision: "non-action-decision",
  notResumable: "not-resumable",
  versionMismatch: "version-mismatch",
  runtimeGateApplied: "runtime-gate-applied",
  decisionSourceUnknown: "decision-source-unknown",
  traceStateUnaligned: "trace-state-unaligned",
  ambiguousStateAlignment: "ambiguous-state-alignment",
  missingActionIdentity: "missing-action-identity",
  ambiguousActionIdentity: "ambiguous-action-identity",
  singleLegalAction: "single-legal-action",
  samplingCap: "sampling-cap",
} as const

/** 预测级失效原因码（与 requirements.json `errors.predictionInvalid` 对齐）。 */
export const PREDICTION_INVALID_CODES = {
  crossDeterminizationUnmapped: "cross-determinization-unmapped",
  transitionFailed: "transition-failed",
  timeBudgetExceeded: "time-budget-exceeded",
  externalTimeout: "external-timeout",
  noEvaluatedAction: "no-evaluated-action",
  partialEvaluation: "partial-evaluation",
  emptyDistribution: "empty-distribution",
  invalidNumericScore: "invalid-numeric-score",
  /** metrics 额外自检码：只有本层能发现，loader 不会产出。 */
  scoreKeyMismatch: "score-key-mismatch",
  evaluatedNotSubsetOfEligible: "evaluated-not-subset-of-eligible",
  tieActionKeysMismatch: "tie-action-keys-mismatch",
  referenceActionKeyMismatch: "reference-action-key-mismatch",
  legalActionTableMismatch: "legal-action-table-mismatch",
  llmActionNotLegal: "llm-action-not-legal",
} as const

/** 任何一处排除都会使该点退出主结果。 */
export type ExclusionReason = string
