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
 * state-loader/types — 状态库的字段与封闭取值（t12 冻结口径）。
 *
 * 对应 `DECISION.md` §9 的 `states.jsonl` 每行字段：`stateId`、`lineageId`、`planId`、
 * `planContentHash`、`gameId`、`split`、`strata`、`samplingWeight`、`stateSignature`、
 * `legalActionHash`、`llmActionKey`、`alignmentQuality`、`decisionSource`、`runtimeGate`、
 * `chanceApplied`、`fallbackPolicy`、`exclusionReason`、`exclusionReasons`、
 * `selectedForPrimary`。
 *
 * 三条硬约束：
 * 1. `decisionSource` 是**互斥**四值；运行时门（search / spend）不占第五值，另记在
 *    `runtimeGate`（B8 裁定）；
 * 2. `exclusionReasons` 是**可多条**的封闭集：一个状态可能同时踩中多个排除条件，
 *    产物必须全列，不能只留第一条（第一条只用于稳定排序与报表主因）；
 * 3. 任何"猜出来的"结果都不合法：签名对不上、身份歧义、决策来源无法判定一律进
 *    `unknown` + 排除原因，禁止宽松匹配或取首项。
 */

/** 决策来源（互斥四值）。 */
export type DecisionSource = "rule-native" | "chance-applied" | "fallback" | "unknown"

/** 运行时接管组件（与 `decisionSource` 正交；`none` = 未被接管）。 */
export type RuntimeGate = "none" | "search" | "spend"

/** 动作对齐质量。`partial` 一律排除出主结果。 */
export type AlignmentQuality = "exact" | "partial"

/** 状态库划分（与 `search-behavior-seeds/1` 的角色闭集一致）。 */
export type SplitName = "pilot" | "calibration" | "validation" | "test"

/**
 * 排除原因封闭集。
 *
 * 顺序即报表主因的优先序（`exclusionReasons[0]`）；新增取值必须同时更新本文档注释与
 * `state-loader.test.ts` 的封闭集断言。
 */
export type ExclusionReason =
  /** trace 条目的 method 不是 `action`（chooseActive / switchHands / rerollDice / selectCard）。 */
  | "non-action-method"
  /** state log 暂停点不是可续打（`canResume !== true`）。 */
  | "not-resumable"
  /** state log 暂停点 phase 不是 `action`。 */
  | "non-action-phase"
  /** 条目没有 `stateSignature`（旧格式，且 lean 回填失败）。 */
  | "no-signature"
  /** 签名在 state log 里找不到对应暂停点。 */
  | "signature-unmatched"
  /** 同一签名在两侧各出现多次，无法唯一配对（禁止 FIFO 猜）。 */
  | "ambiguous-signature"
  /** trace 声明的 gameVersion 与 state log 的 `gv` 不一致。 */
  | "version-mismatch"
  /** trace 的 planId 与归档执行计划不一致。 */
  | "plan-id-mismatch"
  /** 执行计划身份证据不闭合（谱系无法机证）。 */
  | "lineage-unproven"
  /** 计划身份在该 split 的 seed pool 里查不到归属，或跨 split 泄漏。 */
  | "split-leakage"
  /** 决策来源判定所需的字段缺失或组合矛盾。 */
  | "missing-decision-fields"
  /** `chosen === null`（无实际选择）。 */
  | "chosen-null"
  /** 计划声明了 chance，但无法判断是否采用。 */
  | "chance-declaration-unknown"
  /** 运行时 gate 接管（按 B8：不进主结果）。 */
  | "runtime-gate-applied"
  /** 只有一个合法动作（无决策空间）。 */
  | "single-candidate"
  /** 采集面缺 `chosen.actionIdentity`（旧产物）。 */
  | "action-identity-missing"
  /** 身份解析失败（目标解析不出 / 调用者歧义）。 */
  | "identity-unresolved"
  /** 该 `actionKey` 在动作表里重复（歧义身份），不能作为唯一身份。 */
  | "ambiguous-action-identity"
  /** 被测动作无法精确映射到唯一 `actionKey`。 */
  | "llm-action-unmapped"
  /** 同一 `stateSignature` 在语料里出现多次（跨 split 重复初始/决策状态）。 */
  | "duplicate-state-signature"
  /**
   * 批次声明开启 action RPC sidecar 采集，但该局缺 `game_action_state_log.json`。
   *
   * F1-LOG-DECISION §6 末段：声明开启却缺 sidecar 的**新批次整批**不得进入对齐通过率
   * 计算或正式 split。单点这里只做行级排除，批次级判定见 `CorpusLoadResult.corpusEligible`。
   */
  | "sidecar-missing"
  /**
   * sidecar 结构不合法：schemaVersion / gameVersion / coreVersion 不符、帧数与序列化
   * 状态数不一致、或反序列化失败。结构错误属**整批输入错误**，绝不回退旧暂停日志。
   */
  | "sidecar-invalid"
  /** 当前 side 的 `actionOrdinal` 没有覆盖 `0..actionCount-1`（缺帧或额外帧）。 */
  | "sidecar-ordinal-missing"
  /** 当前 side 的 `actionOrdinal` 不唯一（重复帧）。 */
  | "sidecar-ordinal-duplicate"
  /** sidecar 帧的 `side` 与 trace 的 `side` 不一致（串侧）。 */
  | "sidecar-side-mismatch"
  /** 权威状态的 `planStateSignature(exposeState(side, state))` 与条目签名/sigHash 不符。 */
  | "sidecar-signature-mismatch"
  /** 权威快照的 `phase` 不是 `action`（不允许当决策点用）。 */
  | "sidecar-illegal-phase"

/**
 * 状态来源（F1-LOG-DECISION §6.8）。
 *
 * - `pause-log`：旧的 `game_state_log.json` 暂停点 + 签名队列（历史工程产物）。
 * - `action-rpc-sidecar`：`game_action_state_log.json` 的权威 action RPC 快照，按
 *   `(side, actionOrdinal)` 精确取状态。整局只用这一种，不与旧暂停逐点混用。
 */
export type StateSourceKind = "pause-log" | "action-rpc-sidecar"

/** 分层字段（`states.jsonl.strata`）。 */
export interface StateStrata {
  round: number
  turn: number
  /** 规范化合法动作表里非歧义动作数。 */
  legalActionCount: number
  /** 是否能斩杀（`chosen` 或 trace 的 threat 读数；缺读数 = null，不猜 false）。 */
  lethalAvailable: boolean | null
  /** 是否受威胁（trace `threat` 读数）。 */
  underThreat: boolean | null
  /** 是否资源紧张（trace `budget` 读数命中）。 */
  resourceTight: boolean | null
  matchedRule: boolean
  fallbackUsed: boolean
  thenMiss: boolean
  chanceBranch: boolean
  chanceProvided: boolean
  lineageId: string
  planId: string
  gameId: string
  seed: number | null
  side: 0 | 1
  deckCodes: readonly string[] | null
  opponentPolicy: string | null
  gameVersion: string
}

/**
 * 状态库一行（`states.jsonl`）。
 *
 * 与 `metrics` 侧的 `StateRecordInput` 区分：那是指标层输入，这是**加载产物**，
 * 多出恢复路径、排除原因与对齐质量。
 */
export interface LoadedStateRow {
  stateId: string
  lineageId: string
  planId: string
  planContentHash: string
  gameId: string
  split: SplitName
  strata: StateStrata
  /** 固定抽样权重（1 = 未加权；按 game 上限抽样时由调用方给）。 */
  samplingWeight: number
  stateSignature: string
  legalActionHash: string
  /** 被测动作的实例级 `actionKey`；无法映射时 null（并带排除原因）。 */
  llmActionKey: string | null
  alignmentQuality: AlignmentQuality
  decisionSource: DecisionSource
  runtimeGate: RuntimeGate
  chanceApplied: boolean
  fallbackPolicy: string | null
  /** 主因（= `exclusionReasons[0]`，无排除时 null）。 */
  exclusionReason: ExclusionReason | null
  exclusionReasons: ExclusionReason[]
  selectedForPrimary: boolean
  /** 恢复出的状态（进程内使用；落盘时必须剔除）。 */
  state?: unknown
  /** 该行来源（诊断用，落盘可保留）。 */
  source: StateSourceRef
}

/** 行来源定位（诊断与复核用）。 */
export interface StateSourceRef {
  gameDir: string
  traceSeq: number
  /** state log 中对应暂停点的下标；`action-rpc-sidecar` 来源恒 `-1`。 */
  stateLogIndex: number
  traceSignatures: "full" | "lean"
  /** lean 回填统计（full 模式恒 0；sidecar 来源也恒 0——不从旧暂停回填）。 */
  backfill: { attempted: number; restored: number; missed: number }
  /**
   * 本行状态的来源（F1-LOG-DECISION §6.8）。
   *
   * `action-rpc-sidecar` ⇒ `stateLogIndex === -1` 且 `actionStateOrdinal` 有值。
   * `pause-log` ⇒ `actionStateOrdinal` 缺省。
   */
  stateSource: StateSourceKind
  /** sidecar 来源：trace 该 side 的第 n 个 action 条目对应的 `actionOrdinal`。 */
  actionStateOrdinal?: number
  /** sidecar 来源：`search-behavior-action-rpc-states/1`。 */
  sidecarSchemaVersion?: string
}

/** 单状态的加载诊断。 */
export interface StateLoadDiagnostic {
  code: ExclusionReason | "corpus-error" | "seed-leakage" | "lineage-excluded"
  severity: "error" | "warning"
  module: "state-loader"
  message: string
  stateId?: string
  gameDir?: string
  planId?: string
  cause?: string
  detail?: Record<string, unknown>
}

/** 单局加载结果。 */
export interface GameLoadResult {
  gameDir: string
  planId: string | null
  side: 0 | 1 | null
  rows: LoadedStateRow[]
  diagnostics: StateLoadDiagnostic[]
  /** 逐原因的排除计数（含未产出行的条目）。 */
  exclusionCounts: Partial<Record<ExclusionReason, number>>
  /** trace 条目总数与其中 action 条目数（覆盖率分母）。 */
  traceEntries: number
  actionEntries: number
  /** 本局实际使用的状态来源（整局单一来源，不混用）。 */
  stateSource: StateSourceKind
  /** 调用方是否声明该批开启了 sidecar 采集。 */
  sidecarExpected: boolean
  /** 本局是否真的读到了 `game_action_state_log.json`。 */
  sidecarPresent: boolean
  /**
   * 声明开启却缺 sidecar（或 sidecar 结构不合法）⇒ 本局不得进入对齐率或 split。
   *
   * 注意：这与 `rows[].selectedForPrimary` 是两件事——前者是**批次/对局级**判定，
   * 后者是**状态级**判定。缺 sidecar 时行级也都会被排除（`sidecar-missing`），
   * 但批次判定由 `CorpusLoadResult.corpusEligible` 汇总。
   */
  sidecarIneligible: boolean
}
