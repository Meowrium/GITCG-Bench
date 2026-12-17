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

export type {
  GamePlanV1,
  GamePlanPhaseV1,
  DecisionRuleV1,
  WhenConditionV1,
  SimpleWhenConditionV1,
  AnyOfWhenConditionV1,
  PlanConditionOp,
  ActionSpecV1,
  TuningDiscardSpecV1,
  // L1-3/L1-5 K1b：声明式价值表 + 加权 tie-break 的 schema 面
  ActionScoreFeatureV1,
  ActionScoreWeightsV1,
  PlanValueEntryV1,
  PlanValuesV1,
  ScoreFeatureNameV1,
  // P1-4：可选 roles 职责段
  PlanRolesV1,
  PlanRoleEquipmentV1,
  PlanRoleSwitchTriggerV1,
  PlanRoleSkillStepV1,
  OpeningChooseActiveRuleV1,
  MulliganRuleV1,
  RerollRuleV1,
  PlanFallbackPolicyKind,
} from "./game-plan-v1.js"
export { isAnyOfWhenCondition, simpleWhenConditions, SCORE_FEATURE_NAMES } from "./game-plan-v1.js"
export {
  isKnownPlanField,
  isSequencePlanField,
  resolvePlanField,
  evaluateWhenCondition,
  evaluateWhenAll,
  evaluateWhenAny,
  elementOfCharacterDefId,
  auraNameOf,
  planStateSignature,
  ELEMENT_NAMES,
  DICE_TYPE_BY_ELEMENT,
  PLAN_FLAG_NAME_RE,
  // 字段静态类型（H11 布尔形状表 + 字段类型）：2026-11 从 validate.ts 提炼到 fields.ts，
  // 旧校验器与 `expression/` 组件共用同一份声明（公开只读接口，避免第三份类型镜像）。
  BOOLEAN_FIELD_PATTERNS,
  isBooleanPlanField,
  strictFieldType,
  type PlanFieldContext,
  type PlanFieldKnownOptions,
  type PlanFieldType,
  type PbViewState,
  type SkillTypeName,
} from "./fields.js"
export {
  buildSkillTypeIndex,
  candidateMatchesSpec,
  candidateTieBreakScore,
  // L1-3/L1-5 K1b：加权 tie-break 的分数 + 分解 + 价值表读数（测试/离线复算用纯函数）
  candidateTieBreakBreakdown,
  declaredValueOf,
  costSumOf,
  isScoreFeatureName,
  type TieBreakBreakdown,
  type TieBreakTerm,
  previewDamageVsOpponent,
  previewKillsOpponent,
  previewReactionNames,
  summarizeAction,
  // 2026-09-29 `then.discard`（调和弃牌规格）：判据与名次（纯函数，测试/离线复算用）
  tuningDiscardAllowed,
  tuningDiscardRankOf,
  handCardDefIdOf,
  handCardCountOf,
  type RpcAction,
  type ActionMatchContext,
} from "./action-match.js"
export {
  PlanTraceCollector,
  // 2026-10-26 证据可读性批 / 双口径批：判据与解码原语（证据导出与离线分析共用）
  DICE_TYPE_NAMES,
  diceTypeNameOf,
  isNoDecisionSpace,
  sameDefIdMultiset,
  type DecisionView,
  type DecisionViewCharacter,
  type DiceFaceName,
  type DiceTypeName,
  type MulliganEvidence,
  type PlanTraceEntry,
  type PlanTraceFile,
  type PlanTraceMeta,
  type PlanTraceSeedPoolTag,
  type PlanTraceSummary,
} from "./trace.js"
export {
  // 2026-10-26 证据可读性批：旧产物（stateSignature / infoFlow）与新产物（decisionView /
  // mulligan）的**唯一解码口径** + 逐点导出（人类可读行 / JSON 行）。
  DECISION_EVIDENCE_VISIBILITY,
  DECISION_VIEW_SOURCE_NOTE,
  exportDecisionEvidence,
  formatDecisionEvidenceRow,
  readDecisionView,
  readMulliganEvidence,
  type DecisionEvidenceCharacter,
  type DecisionEvidenceRow,
  type DecisionEvidenceView,
  type EvidenceNameResolver,
  type MulliganEvidenceView,
} from "./decision-evidence.js"
export { PlanPlayerIO, collectPlanReferencedCardDefIds, type PlanPlayerIOOptions } from "./plan-player-io.js"
export {
  validateGamePlan,
  computePlanId,
  autoRepairPlan,
  normalizePlanNumericFields,
  type PlanValidationIssue,
  type PlanValidationResult,
  type PlanValidationContext,
  type PlanValidationOptions,
  type PlanIdInput,
} from "./validate.js"
// ── GamePlanV2 intent 层（策略网统一设计 P0：schema §3.1 + 校验规则 #1–#11）──
export type {
  IntentKindV2,
  IntentEdgeV2,
  PlanIntentV2,
  GamePlanV2,
  AnyGamePlanV1V2,
  IntentTransitionReasonV2,
  IntentVerdictV2,
  // 方案 B P1：意图脚本（宏动作序列）的 schema（§3.2/§3.3；P1 键面 = {steps}，无 after_exhausted）
  PlanScriptV2,
  ScriptStepV2,
  ScriptPolicyV2,
  ScriptEventV2,
  // 方案 B P2：耗尽行为（fallback-to-rules 缺省 / restart 归零重跑）
  AfterExhaustedV2,
} from "./game-plan-v2.js"
export { intentRuleRefOf, intentScriptRuleRefOf, isTautologicalWhen } from "./game-plan-v2.js"
// ── intent 状态机（P1：plan-player-io 与 plan-replay 的唯一构造点，纯函数无 IO）──
export {
  buildIntentIndex,
  sortedIntentEdges,
  emptyIntentSlot,
  stepIntent,
  noteActionConsumed,
  resetIntentSlot,
  // 方案 B P1/P2：D 步的脚本解析（唯一构造点；纯函数，异常由调用方的 try 兜底）
  resolveScriptSteps,
  // 方案 B P2：三个耗尽落点共用的事件构造（游标归零/fixed + exhausted|restart 合一裁定）
  noteScriptExhausted,
  afterExhaustedModeOf,
  type IntentIndex,
  type IntentSlotState,
  type IntentStepOptions,
  type IntentStepResult,
  type ResolveScriptStepsOptions,
  type ScriptResolution,
  type ScriptEventBody,
  type ScriptStepRef,
} from "./intent-machine.js"
// ── mesh-stats：意图网静态可达性 + trace 读数（纯函数；CLI 薄壳与注入段属 P3）──
export {
  collectMeshStatics,
  summarizeMeshStatics,
  aggregateMeshTraces,
  perEntryActionSamples,
  buildMeshStatsReport,
  // 方案 B P2：脚本读数（数据面 + 渲染函数；`scripts:` 子节由装配层前置 MESH_SCRIPTS_HEADER）
  formatMeshScriptLine,
  meshScriptLines,
  MESH_SCRIPTS_HEADER,
  type MeshIntentScript,
  type MeshScriptStepRow,
  type MeshScriptEventCounts,
  type MeshScriptStepEvents,
  type MeshTraceScriptRef,
  type MeshPlanInput,
  type MeshTraceEntry,
  type MeshTraceIntentRef,
  type MeshEdgeSite,
  type MeshStaticModel,
  type MeshStaticSummary,
  type MeshUnknownBucket,
  type MeshStatsReport,
  type MeshStatsReportInput,
  type MeshTraceReadout,
  type MeshIntentTrace,
  type MeshEdgeTraceRow,
  type MeshRuleCounts,
  type MeshRuleCountRow,
  type MeshWriterAvailability,
  type MeshSequenceRefs,
} from "./mesh-stats.js"
// ── mesh-skeleton：GamePlanV2 意图网的机械骨架推导器（P2 §5.2/§5.3；纯函数、零 IO）──
export {
  deriveMeshSkeleton,
  meshSkeletonToPlanIntents,
  // P3 抽取：事实/反应配对的单一来源（script-skeleton 与 mesh-skeleton 共用同一批角色）
  characterFactsOf,
  reactionPairsOf,
  type CharacterFacts,
  type ReactionPairInfo,
  type MeshSkeletonInput,
  type MeshSkeletonIntent,
  type MeshSkeletonEdge,
  type MeshSkeletonOutput,
  type MeshSkeletonSuggestedRule,
} from "./mesh-skeleton.js"
// ── script-skeleton（P3 ①）：有序脚本候选推导器 + `# Script skeleton` 段渲染（纯函数）──
export {
  deriveScriptSkeletons,
  formatScriptSkeletonSection,
  countScriptSkeletons,
  isScarceScriptField,
  isScarceCondition,
  scarceFieldKeysOfConditions,
  scarceFieldKeysOfSteps,
  scarceThenFieldKeys,
  SCRIPT_SKELETON_HEADER,
  type ScriptSkeleton,
  type ScriptSkeletonInput,
  type ScriptSkeletonCandidate,
  type ScriptSkeletonStep,
} from "./script-skeleton.js"
// ── search-gate（路线 A P0）：门控搜索的触发判据 + 配置（纯函数；执行编排在 plan-player-io）──
export {
  shouldTriggerSearch,
  resolveSearchGateConfig,
  DEFAULT_SEARCH_GATE_TRIGGERS,
  DEFAULT_SEARCH_ISMCTS,
  type SearchGateConfig,
  type SearchGateTriggers,
  type SearchGateInput,
  type ResolvedSearchGateConfig,
} from "./search-gate.js"
// ── spend-gate（spend-planner P2）：剩余回合资源规划器的触发判据 + 配置（纯函数；执行编排在 plan-player-io）──
export {
  shouldTriggerSpend,
  resolveSpendGateConfig,
  DEFAULT_SPEND_GATE_TRIGGERS,
  DEFAULT_SPEND_KILL_BONUS,
  DEFAULT_SPEND_MAX_TUNINGS,
  type SpendGateConfig,
  type SpendGateTriggers,
  type SpendGateInput,
  type ResolvedSpendGateConfig,
} from "./spend-gate.js"
// ── spend-planner（spend-planner P1/P2）：确定性剩余回合资源规划器内核（纯函数，零 IO/零随机）──
export {
  planSpend,
  effectiveDamage,
  demandOf,
  payableOf,
  reachableAfterTunings,
  DEFAULT_SPEND_CONFIG,
  DEFAULT_SPEND_MIN_VALUE_FOR_OVERRIDE,
  type SpendCandidate,
  type SpendInput,
  type SpendPlan,
  type SpendReason,
  type SpendConfig,
} from "./spend-planner.js"
// ── script-compile（P3 ②）：comboLines → intent.script 的机械编译器（纯函数）──
export {
  compileComboLines,
  type ComboCompileContext,
  type ComboCompileResult,
  type CompiledComboScript,
} from "./script-compile.js"
// ── patch 修订协议 + 静态回放核验（2026-08-29 迭代动力学对策）──
export {
  parsePlanPatchCommand,
  applyPlanPatch,
  isSyntheticPatchRef,
  type PlanPatchOp,
  type PlanPatchCommand,
  type PatchVerdict,
  type PlanPatchApplyResult,
  type PlanPatchPortfolioApplyResult,
  type PatchPlanTarget,
  type PatchLayerSpec,
  type PatchPosition,
} from "./plan-patch.js"
// ── 谱系双字段口径（2026-10-26，ANALYSIS D10）：parentPlanId = 上一代已发布 / derivedFromPlanId = 直接工作树 ──
export {
  planLineageOf,
  applyPlanLineage,
  applyReflectLineage,
  type PlanLineageAnchor,
  type PlanLineageFields,
  type PlanLineageTree,
} from "./plan-lineage.js"
// ── 通用预注册规则消融（plan:rule-ablation；与 plan:ablate 互补）──
export {
  RULE_ABLATION_PREREG_SCHEMA,
  RULE_ABLATION_REPORT_SCHEMA,
  RULE_ABLATION_CAVEATS,
  parseRuleAblationPrereg,
  validateRuleAblationIdentity,
  ablationArmIdentityErrorsOf,
  resolveAblationRule,
  buildAblationVariant,
  pairAblationGames,
  endpointReadingOf,
  metricValueOf,
  summarizeAblationEffect,
  bootstrapClusterPercentileCiOf,
  correctedAlphaOf,
  renderRuleAblationMarkdown,
  type RuleAblationMechanismMetric,
  type RuleAblationEndpoint,
  type RuleAblationPreregPlanRef,
  type RuleAblationPreregOpponent,
  type RuleAblationPreregRevise,
  type RuleAblationPreregRule,
  type RuleAblationPrereg,
  type RuleAblationIdentity,
  type RuleAblationRuleLocation,
  type RuleAblationResolveResult,
  type RuleAblationBuildContext,
  type RuleAblationVariant,
  type RuleAblationBuildResult,
  type AblationPairedGame,
  type AblationPairing,
  type RuleAblationMetric,
  type RuleAblationUnit,
  type RuleAblationEndpointReading,
  type RuleAblationDirection,
  type RuleAblationResamplingUnit,
  type RuleAblationSignUnit,
  type RuleAblationEffectOptions,
  type RuleAblationEffect,
  type RuleAblationArmIdentity,
  type RuleAblationReportArm,
  type RuleAblationReport,
} from "./rule-ablation.js"
export {
  loadReplayCorpus,
  replayPlan,
  replayPointKeys,
  replayChainPlan,
  replayChainPointKeys,
  replayChainIntentViews,
  replayPortfolio,
  verifyPatchAssertions,
  verifyChainPatchAssertions,
  verifyPortfolioPatchAssertions,
  openingReplayDiff,
  openingLayerPlanOf,
  formatOpeningReplayLine,
  formatPatchVerification,
  formatMatrixSummary,
  // 路径 A：opp.estimate.* 静态回放恒假盲区的诊断面（被闸规则键集 + 报告说明行）
  oppEstimateGatedRuleKeysOf,
  unionOppEstimateGatedRules,
  formatOppEstimateGatedNote,
  whenFieldPathsOf,
  sideFileNames,
  REPLAY_OPENING_METHODS,
  OPENING_SECTION_BY_METHOD,
  type ReplayPoint,
  type ReplayCorpus,
  type ReplayCorpusDiagnostics,
  type OpeningCorpusDiagnostics,
  type OpeningReplayDiff,
  type OpeningSectionReading,
  type OpeningDiffInput,
  type ReplayDecisionMethod,
  type ReplayOpeningMethod,
  type OpeningSectionName,
  type PlanReplayResult,
  type PatchAssertion,
  type ReplayChainInput,
  type ReplayIntentView,
  type PortfolioPlanTarget,
  type PortfolioReplayGroup,
  type PortfolioReplayResult,
} from "./plan-replay.js"
// ── 两层组合链（D1=A 层主序唯一构造点，plan-player-io 与 plan-replay 共用）──
export {
  combinedChain,
  type ChainScopedRule,
  type ChainLayerSpec,
  type ChainOrderedRule,
} from "./rule-chain.js"
// ── 两层决策树（General+Single portfolio）：规则归因键 helper + portfolio manifest ──
export {
  formatRuleKey,
  parseRuleKey,
  collectRuleKeys,
  // 方案 B P1（§5.4 / 附录 B-3 的切分点）：回放/离线侧的声明键集（排除脚本步键）
  collectReplayDeclaredRuleKeys,
  intentScriptStepsOf,
  type IntentScriptStepRef,
  type RuleScope,
  type RuleLayer,
  type ParsedRuleKey,
  type RuleKeyParts,
} from "./rule-key.js"
export {
  computePortfolioId,
  routeSingle,
  loadPortfolioWithValidation,
  type PlanPortfolioV1,
  type PlanPortfolioSingleEntry,
  type PortfolioSingleMode,
  type ResolvedGeneralRoute,
  type ResolvedSingle,
  type ResolvedPortfolio,
  type PortfolioRouting,
} from "./portfolio.js"
export {
  lintPlan,
  lintIssueLines,
  shouldFeedBackLint,
  isAdvisoryLintFinding,
  splitLintFindings,
  lintAdvisoryCounts,
  PLAN_LINT_ADVISORY_REASONS,
  LINT_ISSUE_MAX,
  type PlanLintFinding,
  type PlanLintAdvisoryReason,
  type PlanLintKind,
  type PlanLintContext,
  type PlanLintOptions,
  type LintIssueLineOptions,
} from "./fields-lint.js"
// ── 卡面事实表（@gi-tcg/data builder-DSL 源码静态扫描；卡面校核的数据源之一）──
export {
  buildCardFaceTable,
  type CardFaceTable,
  type CardFaceDef,
  type CardFaceCost,
  type CardFaceDamage,
  type CardFaceKind,
  type CardFaceNameEntry,
  type CardFaceSummonHandle,
} from "./card-face-table.js"
// ── 外部 NN 基线（闭源 clean_genius_AI checkpoint 经 aibridge policy_service 接入，仅 v6.3.0 词表）──
export {
  NnServiceClient,
  type NnServiceConfig,
  type NnDecideResult,
} from "../nn-bridge/nn-service-client.js"
export { NnPlayerIO, type NnPlayerIOOptions } from "../nn-bridge/nn-player-io.js"
// ── 种子池（E/V/H 归属、轮换、碰撞与访问控制；seed-pools/1）──
export {
  SEED_POOLS_SCHEMA,
  SEED_POOL_ROLES,
  SEED_POOL_CONSUMERS,
  SEED_POOL_ACCESS_NOTE,
  SEED_POOLS_LEGACY_NOTE,
  SeedPoolAccessError,
  parseSeedPoolsV1,
  validateSeedPoolsV1,
  findSeedPoolCollisions,
  assertSeedPoolsV1,
  assertSeedPoolReadable,
  assertSeedPoolWritable,
  readSeedPool,
  reflectEvidenceSeedsOf,
  ratingSeedsOf,
  finalAnalysisSeedsOf,
  seedPoolLabelAt,
  seedPoolArtifactTagOf,
  seedPoolModeOf,
  seedPoolReservationErrors,
  allocateRatingBattleSeeds,
  seedPoolBattleCapacityErrors,
  type SeedPoolMode,
  type SeedPoolRole,
  type SeedPoolLabel,
  type SeedPoolConsumer,
  type SeedPoolV1,
  type SeedPoolsRotationV1,
  type SeedPoolsV1,
  type SeedPoolCollisionV1,
  type SeedPoolsValidation,
  type SeedPoolsParseResult,
  type SeedPoolArtifactTag,
  type SeedPoolReservation,
  type SeedPoolBattleAllocation,
  type FinalAnalysisSeedAccess,
} from "./seed-pools.js"
// ── 封存池 H 的一次性预注册最终分析（final-analysis/1）──
export {
  FINAL_ANALYSIS_SCHEMA,
  FINAL_ANALYSIS_CHANGE_KINDS,
  FINAL_ANALYSIS_DISCLOSURE,
  FINAL_ANALYSIS_NOTE,
  FinalAnalysisConsumedError,
  parseFinalAnalysisRecord,
  validateFinalAnalysisRecord,
  createFinalAnalysisRecord,
  assertFinalAnalysisOneShot,
  recordFinalAnalysisAccess,
  recordHeldoutBasedDecision,
  validateFinalAnalysisAgainstSeedPools,
  validateFinalAnalysisRegistry,
  writeFinalAnalysisRecord,
  type FinalAnalysisChangeKind,
  type FinalAnalysisEvent,
  type FinalAnalysisPreregistration,
  type FinalAnalysisRecordV1,
  type FinalAnalysisParseResult,
} from "./final-analysis.js"
// ── G2 替代实现：同一冻结 plan 在 E_r 与 V_r 上独立重跑（frozen-plan-rerun/1）──
export {
  FROZEN_PLAN_RERUN_SCHEMA,
  FROZEN_PLAN_RERUN_REPORT_SCHEMA,
  DEFAULT_FROZEN_RERUN_BOOTSTRAP,
  FROZEN_RERUN_PLAN_SIDES,
  FROZEN_RERUN_POOLS,
  FROZEN_RERUN_LABELS,
  FROZEN_RERUN_CLAIMS,
  FROZEN_RERUN_RESAMPLING_NOTE,
  CRN_SCOPE_NOTE,
  parseFrozenPlanRerunInput,
  validateFrozenPlanRerun,
  computeFrozenPlanRerun,
  assertCrnWithinPool,
  validateFrozenRerunAgainstSeedPools,
  type FrozenRerunPlanSide,
  type FrozenRerunPool,
  type FrozenRerunCell,
  type FrozenRerunRow,
  type FrozenPlanIdentity,
  type FrozenRerunBootstrap,
  type FrozenPlanRerunInput,
  type FrozenRerunValidation,
  type FrozenRerunPoolReadout,
  type FrozenPlanRerunReport,
  type FrozenRerunParseResult,
} from "./frozen-plan-rerun.js"
// ── G2 上游生产者：批次产物（plan:batch summary）→ FrozenRerunRow 行（纯函数）──
export {
  buildFrozenRerunRows,
  frozenRerunCellKeyOf,
  frozenRerunInputOf,
  frozenRerunOutcomeOf,
  type FrozenRerunBatchPlanIdentity,
  type FrozenRerunBatchOpponentIdentity,
  type FrozenRerunBatchSource,
  type FrozenRerunPoolSlices,
  type FrozenRerunRowsBuild,
} from "./frozen-rerun-rows.js"

// ── G1 泛化性读数：条件关联的 split-half 稳定性（plan-generalization-input/1 → plan-generalization-stats/1）──
export {
  GENERALIZATION_INPUT_SCHEMA,
  GENERALIZATION_STATS_SCHEMA,
  GENERALIZATION_READING_CONTRACT,
  DEFAULT_MIN_MATCHED_PER_HALF,
  DEFAULT_MIN_UNMATCHED_PER_HALF,
  DEFAULT_BOOTSTRAP_REPLICATES,
  DEFAULT_PERMUTATIONS,
  DEFAULT_GENERALIZATION_SEED,
  DEFAULT_ALPHA,
  assignSplitHalves,
  computeGeneralizationStats,
  holmAdjustedPValues,
  parseGeneralizationInput,
  type GeneralizationGameRow,
  type GeneralizationInput,
  type GeneralizationStatsInput,
  type GeneralizationStatsOptions,
  type GeneralizationStatsReport,
  type GeneralizationRuleReading,
  type GeneralizationHalfReading,
  type GeneralizationBootstrapCi,
  type GeneralizationIneligibleReason,
  type GeneralizationParseResult,
} from "./generalization-stats.js"
// ── G4 骰面组成位移：描述性 robustness（plan-dice-stratum/1）──
export {
  DICE_STRATUM_SCHEMA,
  DICE_STRATUM_POLICY,
  DICE_FACES,
  USEFUL_COUNT_BUCKETS,
  OMNI_COUNT_BUCKETS,
  DICE_STRATUM_CELL_LABELS,
  DEFAULT_MIN_GAMES_PER_ARM,
  DEFAULT_MIN_GAMES_PER_UNIT,
  diceStratumOf,
  diceIdentityOf,
  computeDiceStratumShift,
  openingDiceOfTrace,
  parseDiceStratumInput,
  type DiceFace,
  type DiceStratum,
  type DiceStratumGameRow,
  type DiceStratumInput,
  type DiceStratumOptions,
  type DiceStratumReport,
  type DiceStratumUnitReading,
  type DiceStratumParseResult,
  type OpeningDiceTraceEntryLike,
  DICE_STRATUM_INPUT_SCHEMA,
} from "./dice-stratum.js"
// ── 泛化读数的输入生产者：既有批次/trace → 逐局输入（G1 逐局二元标签 / G4 首次 roll 骰面）──
export {
  diceStratumInputOf,
  elementSetOfDeckCode,
  findCellDirs,
  generalizationInputOf,
  matchedRuleKeysOfEntries,
  matchupLabelOf,
  pairSegmentOf,
  playersOfMatchupPath,
  scoreOfGame,
  type GeneralizationProducerNotes,
  type GeneralizationSourceSpec,
  type GeneralizationProduceOptions,
  type SkippedGame,
  type SkippedGameReason,
} from "./generalization-input.js"
// ── 开局机制端点的公开读取面（封闭表达式组件与后续 metric 层共用）───────────
// `openingEndpointLastRoundOf` 是"端点 → 回合上界"的**唯一来源**（固定端点与通用端点共用）：
// 任何"该端点读数是否晚于某个回合切片"的判定都必须经它，不得在调用侧另写窗口解释。
export {
  isOpeningEndpointKey,
  openingEndpointValueOf,
  openingEndpointLastRoundOf,
  type OpeningEndpointKey,
  type OpeningGenericMechanicEndpointKey,
  type OpeningLegacyEndpointKey,
} from "./opening-probe.js"

// ── 封闭表达式组件（2026-11，docs/closed-expression-component-plan.md）──────
// 首版范围 = 可导入的 PlanExprV1 JSON AST + 严格校验 + 同步解释执行 + GamePlanV2 只读
// 快照适配。**不接** PlanMetric CLI、锦标赛或 `plan:reflect` 编排，也不改变任何现有运行
// 入口的默认行为（纯新增导出）。
export * from "./expression/index.js"

// ── 回合边界快照 sidecar（opt-in，plan_boundary_snapshots.json）────────────
export {
  PLAN_BOUNDARY_SNAPSHOTS_SCHEMA,
  serializeOpponentEstimate,
  deserializeOpponentEstimate,
  serializeBoundaryRuntimeState,
  validateBoundarySnapshotsFile,
  findBoundarySnapshot,
  reconstructFieldContextFromBoundary,
  type PlanBoundarySliceAt,
  type PlanBoundaryCheckpoint,
  type PlanBoundaryLayerSnapshot,
  type PlanBoundaryOpponentEstimate,
  type PlanBoundaryRuntimeState,
  type PlanBoundarySnapshotEntry,
  type PlanBoundarySnapshotsFile,
  type SerializeBoundaryRuntimeInput,
  type ReconstructBoundaryResult,
} from "./boundary-snapshots.js"

// ── PlanMetricV1 指标 schema、校验、内容寻址与只读求值（Step 1）──────────
export {
  PLAN_METRIC_SCHEMA,
  PLAN_METRIC_SET_SCHEMA,
  PLAN_METRIC_ID_RE,
  validatePlanMetric,
  validatePlanMetricSet,
  planMetricIdOf,
  planMetricSetIdOf,
  metricOutcomeOf,
  extractGameLogSlice,
  projectOmniscientViewState,
  evaluatePlanMetric,
  type PlanMetricView,
  type PlanMetricDirection,
  type PlanMetricV1,
  type PlanMetricSetV1,
  type PlanMetricIssue,
  type PlanMetricDeckContext,
  type PlanMetricValidationOptions,
  type PlanMetricValidationResult,
  type PlanMetricSetValidationResult,
  type PlanMetricUnavailableReason,
  type EvaluatePlanMetricInput,
  type PlanMetricEvaluation,
} from "./metric-plan.js"

// ── PlanMetricV1 逐局统计、聚类 Bootstrap 区间与报告（Step 2）────────────
export {
  PLAN_METRIC_RECORDS_SCHEMA,
  PLAN_METRIC_REPORT_SCHEMA,
  DEFAULT_METRIC_REPORT_ALPHA,
  DEFAULT_METRIC_REPORT_GAMMA,
  DEFAULT_METRIC_REPORT_REPLICATES,
  DEFAULT_METRIC_REPORT_SEED,
  DEFAULT_METRIC_ENTROPY_BINS,
  metricStratumKeyOf,
  computeBinaryRocAuc,
  computeStratifiedRocAuc,
  computeBinnedEntropy,
  computeClusterBootstrapCi,
  computeGroupedIncrementalAuc,
  computeEffectiveRank,
  computeTailOverOptimization,
  computePlanMetricReport,
  formatPlanMetricReportMarkdown,
  type PlanMetricSeedUse,
  type PlanMetricPhase,
  type PlanMetricStatus,
  type PlanMetricMultipleComparisonMethod,
  type PlanMetricWarningCode,
  type PlanMetricBaselineFeatures,
  type PlanMetricGameRecord,
  type PlanMetricRecordsFile,
  type PlanMetricInterventionPair,
  type PlanMetricConfidenceInterval,
  type PlanMetricAucSummary,
  type PlanMetricInterventionSummary,
  type PlanMetricIncrementalAucSummary,
  type PlanMetricDistributionSummary,
  type PlanMetricTailCheckSummary,
  type PlanMetricOutcomeMissingness,
  type PlanMetricReportEntry,
  type PlanMetricEffectiveRankSummary,
  type PlanMetricReportDataMeta,
  type PlanMetricReportV1,
  type ComputePlanMetricReportOptions,
  type ComputePlanMetricReportInput,
} from "./metric-report.js"

export {
  FIXED_R1_MECHANIC_PRESET_ID,
  FIXED_R1_MECHANIC_SPECS,
  createFixedR1MechanicMetricSet,
  type FixedR1MechanicEndpoint,
  type FixedMechanicPresetSpec,
} from "./metric-presets.js"
