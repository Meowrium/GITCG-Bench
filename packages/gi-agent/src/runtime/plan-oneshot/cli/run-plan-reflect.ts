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
 * plan:reflect — 赛后（元）反思（设计文档组件 E 最小实现）。
 *
 * 用法：pnpm run plan:reflect -- --run-dir <batch输出目录>[,<目录2>...] --side 0 --out <修订计划路径>
 *
 * 输入：plan.side<N>.json + summary.json + 本侧的 plan_eval_summary（可选；side1 为 plan_eval_summary.side1.json）
 * 输出：修订后的 GamePlanV1（--out）与反思记录（<out>.reflection.json）。
 * 统计数字全部由本地计算注入（权威统计，LLM 不做口算——findings §10.7.2）。
 *
 * --evidence engine-only（2026-08-30 无 oracle 自进化臂）：NN/oracle 产物不进反思环路——
 * 启动时断言各 run 目录无 plan_eval*.json（含 game-* 子目录，存在即 fail-fast）；
 * evidence-extract / modules / plan-replay 的 eval 读取整体门控；prompt 用 oracle-free
 * 变体；新增 thenMiss/fallback/威胁读数/零命中告警等机械指标锚点。--eval-suffix 与该模式互斥。
 *
 * --evidence oracle-lite（2026-10-09，L1-4 解决方案 3「自进化臂恢复 oracle 读数」，可选臂）：
 * **只读聚合读数、逐点明细一律不读**（泄漏面 = 逐点）。③ 分支口径：
 * ① 启动断言按模式分支（`checkEvidenceHygiene`）：engine-only 保持现状（任何 plan_eval* ⇒
 *    fail-fast）；oracle-lite 放行聚合产物（`plan_eval_summary<.suffix>[.side1].json` /
 *    离线聚合旁档 `plan_eval_summary.oracle-lite[.side1].json`），逐点明细只列一行审计
 *    （存在但不读——`plan:eval` 必然写逐点明细，若按存在即拒则该臂在任何真实证据目录都
 *    起不来；保证 = 代码路径不可达，见 evidence-extract.ts 头注）；oracle 不变；
 * ② 逐点面渲染 ≡ engine-only（digest / blunder / threat 行逐字节相同），oracle 侧唯一
 *    通道 = 首轮 user 消息的 `# Oracle aggregate readout` 段（`extractOracleLiteReadout` +
 *    `formatOracleLiteAggregateSection`；无聚合产物 ⇒ 一行降级，不阻断）；
 * ③ 下游只认两值的组件（modules / plan-replay）经 `downstreamPointwiseMode` 翻译为
 *    engine-only（子组件零改动、零泄漏面）；系统提示词经 `promptVariantMode` 取 **oracle
 *    家族**（oracle-free 变体的"本轮无外部强评"与本臂不符）⇒ `prompts/*.md` 与既有 14 条
 *    sha 基线零变化；`--eval-suffix` 与该模式**兼容**（选聚合产物后缀）。
 *    与 `--strength-gate on` 正交（两臂互不引用），组合不拦。
 * --run-dir 接受逗号分隔多目录（交叉对手证据包，§3）：各目录计划必须同 planId，
 * 统计与证据按对手组（目录 basename）分节注入，避免多数派对手稀释少数派信号。
 *
 * --turns N（N>1）进入 harness 有界 agent 循环模式（2026-08-28 harness 设计文档）：
 * 首轮证据包与 one-shot 完全相同，此后 LLM 可经 request_modules 钻取原始决策点
 * （decision_detail / rule_drilldown / fallback_detail / game_summary / plan_simulate）、
 * draft 提交修订稿校验、final 定稿。效率统计落 <out>.harness.json。
 *
 * 口径注记（2026-09 确认）：one-shot 修复循环（--turns 1）刻意不做 harness 路径的
 * lintPlan（死规则/遮蔽链 lint）与 ruleRefWarnings（ruleRef 封闭集合劝告）两道检查——
 * 对照臂保持最小干预，与 harness 臂的辅助强度对等比较；代价是修订稿可能带遮蔽链/
 * 幻觉 ruleRef 通过验收。后续若调整实验方案想给对照臂补齐，在下方 attempt 修复循环
 * 加调 lintPlan / ruleRefWarnings 即可。
 *
 * --patch（2026-08-29 patch 修订模式）：在 harness 模式上启用受限补丁协议——
 * LLM 提交 ops 由服务端合并进当前决策树（plan-patch.ts，未触及规则默认 keep），
 * 每次合并后以静态回放核验（plan-replay.ts：命中矩阵 diff + 逐 op 断言）回注；
 * 裸 final 以累计 patch 为产出。授权边界：ops 只作用于本侧当前决策树，语料
 * 只读本侧 trace/eval 文件，对手计划内容不可达。全量 draft/final 会整体覆盖
 * 已合并的 patch 成果：存在累计 patch 时要求产物携带 "overwritePatches": true
 * 显式确认（防静默丢弃 patch 成果），确认后允许直接覆盖，覆盖后 patch 计数归零。
 *
 * --population-mutation-note <path>（WP3 mutation 面；**V3-only**，需要 --evolution-v3 +
 * --patch）：把这次变异的两段**模型自述**收成一份独立旁档（`population.mutation.json`，
 * 消费者 = `evolution/v3-population-actors.ts#runMutate`）。语义与纪律见
 * `cli/reflect-population-note.ts` 文件头与 ReflectArgs.populationMutationNote；一句话：
 * 系统提示词末尾追加自述要求段（**不改 prompts/*.md**，故不传本旗标的臂提示词逐字节不变）、
 * 每个 final 先过自述采纳闸（不达标当轮打回）、只在 `terminatedBy === "final"` 且产物可用时
 * 以 `wx` 落旁档（`{ summary, mutationSummary, mechanism }`；salvage 不写）。
 *
 * 替代路线参考 + switch_route（2026-09-08 多候选换轴）：run 目录存在
 * plan.side<N>.alternates.json（plan:author --candidates 旁档）时，首轮 user 消息
 * 注入「替代路线参考」段（候选 index/archetype/评审短评/已嫁接单元 + 形状摘要，
 * 不注入整棵树）；--patch harness 模式下 LLM 可用 switch_route 命令做单元级嫁接
 * （opening / fallback / rules / phase:<phaseId> / intent:<intentId>，单次 ≤2 个、本 run 累计 ≤2 个，
 * 来源限 alternates 候选、不得选已落地候选；plan-graft.ts 纯函数）。嫁接后
 * finalizeMerged → validate → lint → 静态回放 diff（基准 = 嫁接前工作树）→
 * 合成 ruleVerdicts（ruleRef = 链锚点，接消融臂）→ 换轴审计记录落
 * `<out>.reflection.json` 的 routeSwitches（run 目录只读，不就地改写旁档）。
 *
 * --portfolio <manifest>（Phase 3b，两层组合 G5）：装载 PlanPortfolioV1 manifest
 * 并以 portfolio 模式反思——workingPlan 换为 workingPortfolio（general + singles
 * 分层树），applyPlanPatch 走 portfolio 重载（ops 带层前缀 general:… /
 * single:<label>:…）；逐组 run 目录读 portfolio.side0.json 做 portfolioId 组间
 * 一致性断言（组↔manifest 重算值不符即拒绝，防旧代 run 修订新 portfolio）；
 * 各组按 trace.deckCodes 判定路由 single 填 RunDirGroup.singleLabel；stats 文本
 * 追加 D6 层路由建议（buildLayerRoutingAdvice）；finalGate 零修订判断改比
 * computePortfolioId；产物 --out 解释为目录（plans/general.<tag>.json +
 * plans/single.<label>.<tag>.json + 更新 portfolio.json，--round N → tag r<N>，
 * 缺省沿用 manifest 的 generalPlan 文件名 tag；sidecar 落 out 目录根部）。
 * legacy 回退：未传 --portfolio 且组内无 portfolio.side0.json → 维持单树流程，
 * 旧 roundS 行为逐字节不变。
 *
 * 谱系双字段（2026-10-26，ANALYSIS D10；单一实现 = plan-lineage.ts 的 applyReflectLineage）：
 * - `parentPlanId` 恒指**上一代已发布计划**——portfolio 逐层取初始 manifest 的层树，单树取
 *   `--plan`；不再写「本 run 的最后一次工作树」（旧口径的多轮 patch 父链）。
 * - `derivedFromPlanId`（增量可选）只在本次定稿前经过**无文件的中间工作树**时写
 *   （= 该中间树的 planId）；单轮直接修订 / 未触及的层 / 零内容修订都不写。
 * - 未触及的 Single **原样写回**（不重算 planId、不写谱系）；零内容修订继承上代谱系
 *   （不制造「指向自己」的父链）。两个字段都不进 `computePlanId` 内容寻址。
 *
 * --strength-gate on 的 portfolio 层化形态（②a，2026-10-09 收尾批）：portfolio 分支的
 * portfolioId 零修订检查**之后**追加同一条配对强度闸——**逐组 × 逐层**（general + 本组
 * 路由命中的 single 层；base = 该层证据归档树、revised = 本轮该层树；零修订层不测），
 * 登记 rejected ⇒ 拒（共用 gatedFinals 预算）/ inconclusive ⇒ 放行 + **逐层**产物
 * `sampling.adoptionNote` / supported ⇒ 放行不落键（口径见 cli/strength-gate.ts 文件头）。
 * 单树分支的既有行为逐字节不变（off 臂连请求都不构造）。
 *
 * oracle-lite 聚合读数段的 portfolio 形态（②b，同日）：`--evidence oracle-lite` +
 * `--portfolio` 时聚合段按**逐组分节 + 逐层归组**装配（perRule 键按 rule-key 的
 * general:/single:<label>: 前缀归层，形制对齐 `# Intent mesh` 的逐层分节）；
 * 单树臂不传 options ⇒ 渲染逐字节不变（口径见 cli/evidence-extract.ts 的
 * `formatOracleLiteAggregateSection`）。
 *
 * 重复模式统计段（2026-09-11）：首轮 user 消息在 `# Card-face checks` 之后注入
 * `# Repetition stats`（pattern-stats.ts 的 P1..P6 纯机械结构计数，文案见
 * cli/repetition-section.ts；同通道、不占模块预算、不落模块 kind）。portfolio
 * 模式逐层统计、段内按层分节、ruleRefs 带层前缀；--patch 时追加"一个家族 =
 * 1 add + N remove ops"的预算提示。
 *
 * 意图网证据段（2026-09-15 P3，设计 §7.1；泛化自第六轮 item ① 的 `# Flag chains` 段）：
 * 首轮 user 消息紧随 `# Repetition stats`（该段因压缩控制臂缺席时紧随 `# Card-face checks`）
 * 注入 `# Intent mesh`——对**本侧各组证据 run 目录**用 cli/mesh-stats-io.ts 装载
 * （复用 chain-stats-io 的 run 目录解析）+ mesh-stats.ts 的静态/trace 读数，逐意图
 * （entries/actions 三分/verdicts/局部规则命中与 thenMiss 三分）、逐边（fires/fireRate/
 * shadowed）、拓扑（unreachable/orphan/entry shadowed）行；**旗标链读数作为子节
 * `chains:` 逐字段不变**（同一 chain-stats 行渲染器）。纯机械、零网络、**不跑 CLI
 * 子进程**、不占模块预算；渲染器纯函数在 cli/intent-mesh-section.ts，装配与
 * `plan:mesh-stats` CLI **同一入口**（段行 ≡ CLI report.md 的逐字段同源）。portfolio
 * 逐组按层分节；装载失败降级一行不阻断启动。与 `--compression-prompt` 正交
 * （序列/意图设施的证据面，不属压缩文案）；chains 子节仍是链级 ruleVerdicts 的合法名字面。
 *
 * 2026-09-19 修复批（cf-clause-ab-20260919 审计；均不改变正常路径语义）：
 * - F9：未知旗标 fail-fast（`unknown flag: --xxx`，exit 1）+ 数值旗标校验
 *   （`--turns` 正整数 / `--max-tokens` 正整数 / `--temperature` 有限数；旧行为分别
 *   静默退化成 one-shot、把 `max_tokens: null` 发给端点、把 `temperature: null` 发给端点）；
 * - M12：`--patch` 与 `--turns ≤ 1` 组合启动即拦截（one-shot 路径接不住 patch 命令，
 *   旧行为会让模型被「Revision mode」段诱导输出 patch，然后两次 missing revisedPlan 落空）；
 * - M2：`overwritePatches` 覆盖确认闸标 `freeRetry`（agent-loop 回注但不推进轮次）——
 *   「协议要求先问一句」不该吃掉有限轮次；免费额度每 run 1 次（有界）。
 * - B10：patch 兜底不再硬写 `adoptedDraftTurn`（无 draft 采纳时该键必须缺省；
 *   d0-cf 实测 drafts=0 却被写成「第 4 轮 draft 被采纳」）；
 * - M1：零命中清单拆两类——`shadowedZeroHit`（when 可满足但恒被高优先级遮蔽，
 *   容忍 thenmiss-split 侧字段缺失 = 旧行为）单列一行，不与 "when 从未为真" 混读；
 * - M9：portfolio patch 路径的分层 validate warnings 与单树同口径回注
 *   （`; advisory warnings: …`；此前该分支把 warnings 整体丢弃）。
 *
 * --reflect-context on|off（P1-6，**缺省 on**）：
 * on = ① 首轮 user 消息在 `# Base plan` 之后注入 `# Deck and referenced card faces`
 * （本侧牌表 roster + **只**展开计划实际引用的 defId 的卡面/技能；引用集 =
 * `collectOpeningMechanicPlanRefs`，有界；牌表/资产不可用 ⇒ 一行降级说明，不编造；
 * 实现 = `cli/reflect-context-section.ts`）；② 每个 trace 派生读数段（Battle stats 的
 * Sample 行、decision digest / fallback / threat 的 `##` 段头、默认模块段头）标注
 * `retained x/y traces` 与 full batch 两个分母（`summary.games` 是 batch，磁盘上实际
 * 存在的 trace 数才是 reflect 能读到的样本）；③ `# Decision-point evidence` 段头给合计。
 * off = 上述段与行全部不注入/不添加，旧 prompt 逐字节不变（旧 evidence 重渲染与对照臂）。
 */

import { reserveV3Output } from "../v3-output.js"
import { appendFile, readFile, writeFile, mkdir } from "node:fs/promises"
import { appendFileSync, existsSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
// 冷启动纪律：`@gi-tcg/data` 必须先于 `@gi-tcg/core` 的**包入口**求值。data 会先加载
// `core/builder`（它按安全顺序求值 base 模块）；若 core 入口先行，源码模式
// （NODE_ENV=development）下 esbuild 的 `__name` 助手尚未就绪，冷进程会以
// `TypeError: __name is not a function` 直接崩掉（本批不改 core，仅调整入口顺序）。
import getData from "@gi-tcg/data"
import { type Version } from "@gi-tcg/core"
import type { GameData } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { chatCompletion, extractJson, loadDotEnvFallback, parseFiniteNumberFlag, parsePositiveIntFlag, resolveMaxTokensDetail, type MaxTokensSource } from "./llm.js"
import { portfolioCrossLayerIssues } from "../rule-chain.js"
import { v4StageGateIssues } from "../v4-stage-gate.js"
import { stage1PatchFlagIssue, v4OptInIssue } from "./plan-v4-flags.js"
import { compactPatchLayerIssues, compactReflectPatchSystem, frozenPatchEnvelopeIssue } from "./compact-reflect-patch.js"
import { applyV3PromptFixes, buildReflectSystemPrompt, parseCompressionPromptMode, parseDecisionClauses, parseOptionSequencesMode, parseSequenceFieldsMode, reflectSystemPrompt, type CompressionPromptMode, type DecisionClause, type OptionSequencesMode, type SequenceFieldsMode } from "./plan-prompts.js"
import {
  checkEvidenceHygiene,
  downstreamPointwiseMode,
  extractDecisionEvidence,
  extractFullDigest,
  extractOracleLiteReadout,
  formatOracleLiteAggregateSection,
  promptVariantMode,
} from "./evidence-extract.js"
import type { EvidenceMode, ReflectEvidenceMode } from "./evidence-extract.js"
import { recountArtifactCounters, runAgentLoop, verdictRuleRefWarnings } from "./agent-loop.js"
import type { AgentLoopTurnPosition, PayloadCheck, RouteSwitchCommand, VerdictRuleRefScope } from "./agent-loop.js"
import {
  V3_SANDBOX_EXTENDED_RULE_COR_MAX,
  assertV3ProbToolGate,
  assertV3SandboxGate,
  assertV3TelemetryGate,
  createV3SandboxCorrection,
  v3ProbToolSystemSection,
  v3ProbCheckpointSection,
  v3TelemetryToolSystemSection,
  v3TelemetryCheckpointSection,
  v3TelemetryPushGuidanceSection,
  v3SandboxCorrectionEnabled,
  v3SandboxSystemSection,
  v4SandboxScenarioSection,
  layeredDraftOf,
} from "./v3-sandbox-correction.js"
import { formatV3TelemetryPush } from "../v3-telemetry.js"
import { loadTemporalTelemetryGames } from "../temporal-telemetry-io.js"
import type { TemporalTelemetryGame } from "../temporal-telemetry.js"
import { parseP1Flags } from "./reflect-p1-options.js"
import { parseP2Flags } from "./reflect-p2-options.js"
import {
  assertPopulationMutationNoteAbsent,
  composePopulationMutationSystem,
  extractPopulationMutationNote,
  parsePopulationMutationNotePath,
  writePopulationMutationNote,
  V3_MUTATION_DEFAULT_TURNS,
  type AcceptedPopulationMutationNote,
} from "./reflect-population-note.js"
import { checkReflectV4Inputs, claimReflectOutput, ReflectRawStrict, strictReflectFlags } from "./reflect-raw-strict.js"
import { patchBurnGate } from "./patch-burn-gate.js"
import { createModuleResolver, formatReflectPerMethodLine, loadMergedCorpus } from "./modules.js"
import { validateGamePlan, computePlanId, normalizePlanNumericFields, autoRepairPlan, autoRepairNote } from "../validate.js"
import type { PlanValidationResult } from "../validate.js"
import type { PlanValidationContext } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { planSamplingMetaOf } from "../game-plan-v1.js"
import { MAX_ATOMIC_SET_OPS, parsePlanPatchCommand, applyPlanPatch, atomicSetCommitOf, patchOpsSha256Of, isSyntheticPatchRef, patchAnchorIndexOf } from "../plan-patch.js"
import { acceptedPatchSetPathFor, acceptedPatchSetSidecarOf, writeAcceptedPatchSetSidecar } from "./accepted-patchset.js"
import type { PatchVerdict, AtomicPatchSetRecord, PatchAnchorIndex } from "../plan-patch.js"
import { applyReflectLineage } from "../plan-lineage.js"
import type { PlanLineageAnchor } from "../plan-lineage.js"
import { collectReplayDeclaredRuleKeys, collectRuleKeys } from "../rule-key.js"
import { replayPlan, replayPlanWhenTrueRefs, replayPortfolio, replayWhenTrueRefs, verifyPatchAssertions, verifyPortfolioPatchAssertions, formatPatchVerification, loadReplayCorpus, openingReplayDiff, openingLayerPlanOf, portfolioChainInputOf, diagnoseZeroHitConjuncts, formatZeroHitDiagnostics, oppEstimateGatedRuleKeysOf } from "../plan-replay.js"
import type { ReplayCorpus, PlanReplayResult, PortfolioReplayGroupInput, PortfolioReplayResult, OpeningDiffInput } from "../plan-replay.js"
import { lintPlan, splitLintFindings, checkDiscardBurn, shouldFeedBackDiscardBurn, DISCARD_BURN_RETRY_BUDGET } from "../fields-lint.js"
import type { PlanLintContext, PlanLintFinding, PlanLintOptions } from "../fields-lint.js"
import { collectPlanPatternStats } from "../pattern-stats.js"
import { splitThenMiss, zeroHitBuckets } from "./thenmiss-split.js"
import { formatOfficialCombinedStats, formatScopedVerdictDebtEntries, formatScopedVerdictDebtNote, officialCombinedStats, pendingScopedReviewEntries, pendingScopedReviewRefs, ruleVerdictCoverageIssues, scopedReviewCoverage, v3EvidenceRuleRefsOf } from "./reflect-integrity.js"
import type { RuleVerdictLike } from "./reflect-integrity.js"
import { assessArtifactQuality } from "./artifact-quality.js"
// L1-FIX1（2026-10-10）：budget 归因读数的**逐局 trace 回落腿**复用 run 目录枚举的单一来源
// （`listGameDirs` / `traceFileNameOf`，与 plan:chain-stats 同口径）。
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"
import { reflectStatsSection } from "./reflect-stats.js"
import {
  formatRoundEconomyReflectSection,
  isRoundEconomyPanelEnabled,
  loadRoundEconomyGroups,
} from "./reflect-round-economy.js"
import { formatRepetitionSection, type RepetitionLayer } from "./repetition-section.js"
// P1-6（reflect 信息质量，2026-11-03）：首轮 user 消息的牌表/引用卡面段与 trace 分母标注。
// `--reflect-context off` = 旧 prompt 逐字节不变（不注入段、不加分母行）。
import {
  countRetainedTraceGames,
  formatDeckContextDegradedSection,
  formatDeckContextSection,
  formatTraceRetentionLine,
  formatTraceRetentionLines,
  parseReflectContextMode,
  traceScopedSuffix,
  type ReflectContextMode,
  type TraceRetentionReading,
} from "./reflect-context-section.js"
import { createDeckContext, type DeckContext } from "@gi-tcg/llm-deck-analyzer"
import {
  countFailedMeshGroups,
  countMeshEdges,
  countMeshFiredEdges,
  countMeshIntents,
  countZeroIntentGroups,
  formatIntentMeshSection,
  loadIntentMeshGroups,
} from "./intent-mesh-section.js"
import { evaluateMeshClaims, formatMeshClaimNote, resultReadingOfGate, type MeshClaimContext } from "../mesh-claims.js"
import { cfClaimCountersOf, type CfClaimEval } from "../cf-claim.js"
import { cfClaimPatchSuffixOf } from "./cf-claim-io.js"
import {
  countDegradedOpeningProbeGroups,
  countOpeningProbeCandidates,
  countOpeningProbeFlags,
  formatOpeningProbeSection,
  loadOpeningProbeGroups,
} from "./opening-probe-section.js"
// 路线级反思分支（2026-10-27，`--route-audit on`；判据/渲染在 cli/route-audit.ts，
// 证据装配在 cli/route-audit-evidence.ts）。off（缺省）时这些模块的产物一律不装载
// ⇒ 既有路径逐字节不变（不注入段、不注册命令、不写审计键）。
import {
  formatRouteAuditEvidenceSection,
  formatRouteAuditSummary,
  keepBranchPlanIdIssues,
  parseRouteAuditMode,
  routeAuditGate,
  routeAuditPatchAttemptOf,
  validateRouteAuditCommand,
  type RouteAuditCommand,
  type RouteAuditEvidence,
  type RouteAuditMode,
  type RouteAuditRuntimeState,
} from "./route-audit.js"
import { buildRouteAuditEvidence, loadAnchorRefsForRouteAudit } from "./route-audit-evidence.js"
import { buildDecisionValueReflectSections } from "./decision-value-reflect.js"
import { adoptionFeedbackOf, currentTreeOf, type CurrentTree, type PlanLike } from "./decision-value-adoption.js"
import {
  createAdoptionFeedbackResolver,
  witnessContextLoaderOf,
  type WitnessPointOf,
} from "./decision-value-witness-replay.js"
import type { DecisionValueInstance } from "../decision-value.js"
import type { RouteComparisonRecord } from "./decision-value-section.js"
import { formalPortfolioGateIssues } from "./formal-portfolio-gate.js"
import { closingNudgeText } from "./closing-nudge.js"
import {
  formatMetricReportReflectSection,
  loadMetricReportEvidenceForReflect,
  type LoadedMetricReportEvidence,
} from "./metric-report-section.js"
// WP1（V3 输入隔离）：V3 的四个输入面判据集中在 `v3-evidence-input.ts`（纯函数、零 IO）：
// 参数面（必填 --seed-pools/--round + 关闭通道逐旗标点名）、池面（用 seed-pools/1 既有
// machinery 取 E_r，含 r=0 的 E_0）、证据面（逐组审核池标签与逐局身份）、段/模块面
// （关闭 opening-probe / branch-Q / route / 估值段，拒开执行模拟模块）。
// 本文件只做装配（读盘/打印/接线），判据不在此重写。
import {
  auditV3Evidence,
  v3ClosedChannelNotes,
  v3DeniedModuleKinds,
  v3EvidencePoolOf,
  v3FlagErrors,
  v3SectionEnabled,
  type V3EvidenceAudit,
} from "./v3-evidence-input.js"
// V3 外传逐局记录的核对器：与**同一次** loader 调用重算出的 `evolution.records` 做完整
// 多集合比对（缺行/注入/重数/数值/plan 身份篡改一律拒）。旧口径 `auditV3MetricBinding`
// 只审身份、且把「同一局的不同指标」误判为重复，已从 V3 production 路径停用（WP1 纯函数保留）。
import { compareV3MetricRecords, readSuppliedMetricRecords, v3MetricIdsFlagProblems } from "./v3-metric-records.js"
// WP1 输出面：V3 的 patch 回注只含「实际应用的 op 数 + 静态阻断诊断」，不回注 base→next
// 静态回放/断言/预测（反事实读数只进离线 replay-report）。非 V3 不调用。
import { formatV3PatchFeedback } from "./v3-patch-feedback.js"
// WP2：两个 CLI 共用的 E-only 指标/切片装配入口（冻结指标集 + id 选择 → 重算报告 + 切片 + 公开事件条件）
import { loadV3EvolutionEvidence } from "../evolution/v3-evolution-loader.js"
// W1.4（2026-09-26）：branch-Q 扫描读数段（归因管线 W1「branch-Q 产品化」，补价值模型路径
// 退役后的逐决策点价值读数位）。渲染器/装载器落在 attribution 侧
// （`learning/attribution/branch-q-scan-section.ts`），此处只做装配——与 `# Opening probe`
// 同形态：无旁档 ⇒ 段为空串（旧路径 prompt 逐字节不变）；装载失败 ⇒ 一行英文降级说明；
// portfolio 模式跳过。接线提案：`output/attribution-testdata/W1.4-reflect-wiring-proposal.md`。
import {
  countBranchQScanBlunders,
  countBranchQScanPoints,
  countDegradedBranchQScanGroups,
  formatBranchQScanSection,
  loadBranchQScanGroups,
} from "../../../learning/attribution/branch-q-scan-section.js"
import { buildCardFaceTable } from "../card-face-table.js"
import {
  countDegradedLatePlayGroups,
  countLatePlayPoints,
  formatLatePlaySection,
  loadLatePlayGroups,
} from "./late-play-section.js"
import type { CardFaceTable } from "../card-face-table.js"
import {
  checkAnchorAssertions,
  type AnchorAssertionsSidecar,
  type AnchorCheckResult,
  type AnchorComboLineAssertion,
  type AnchorKillMathAssertion,
} from "./author-anchor-check.js"
import { loadPortfolioWithValidation, computePortfolioId, type ResolvedPortfolio } from "../portfolio.js"
import { adoptedUnitMap, applyRouteGraft, checkGraftUnits, planShapeSummary, type PlanAlternatesSidecar } from "../plan-graft.js"
import { assetsManagerForVersion, checkRunDirVersions, resolveDeclaredPlanVersion } from "../version.js"
import { RepositoryAuthorAssets } from "../repository-author-assets.js"
import { bareFinalHasAccumulatedRevision, classifyFinalAdoption, corpusDiagnosticsRecord, createReplayReport, finalOpeningReplayDegradedLine, finalOpeningReplayOf, formatFinalOpeningReplayLine, hasOpeningReplayBasis, portfolioCorpusDiagnosticsRecord, recordFinalOpeningReplay, recordOverwriteCoverage, recordPatchReplay, recordResultClaims, writeReplayReport, type ReplayReport } from "./replay-report.js"
import {
  assertPortfolioGroupIds,
  buildLayerRoutingAdvice,
  formatPortfolioPatchVerification,
  landPortfolioOutputs,
  portfolioInputPlanPaths,
  portfolioPlanPaths,
  portfolioPlanProducts,
  portfolioTagOf,
  readPortfolioRunArchive,
  resolveGroupSingleLabel,
  workingFromLanded,
  writePortfolioManifest,
  type WorkingPortfolio,
} from "./reflect-portfolio.js"
import {
  discardBurnRiskWarningLine,
  failWithoutArtifacts,
  landPlanArtifacts,
  landReflectAgenticPlan,
  markDiscardBurnRiskPlan,
  type LandingProduct,
  type PlanLandingResult,
} from "./plan-landing.js"
// L1-4 解决方案 1「接强度闸」（--strength-gate off|on，**缺省 off**）：finalGate 通过 planId
// 检查之后追加一次**配对强度闸**（`plan:gate` 逐组跑 + 汇总；判据纯函数、执行器可注入）。
// ②a（2026-10-09 收尾批）：portfolio 分支按**逐组 × 逐层**跑同一判据（general + 本组路由
// 命中的 single 层；零修订层不测）。
import {
  appendGateReport,
  gateFinalPass,
  parseStrengthGateMode,
  readGateOpponentDeck,
  strengthGatePortfolioRequestsOf,
  strengthGateRequestsOf,
  STRENGTH_GATE_DEFAULTS,
  type StrengthGateDecision,
  type StrengthGateEvidenceGroup,
  type StrengthGateLayerEvidence,
  type StrengthGateMode,
  type StrengthGatePortfolioGroupEvidence,
} from "./strength-gate.js"

interface ReflectArgs extends ReturnType<typeof parseP2Flags>, ReturnType<typeof parseP1Flags> {
  reflectStrictValidation: boolean
  reflectRepairOnce: boolean
  /** 证据 run 目录列表（逗号分隔多目录 = 交叉对手证据包，同 planId 断言） */
  runDirs: string[]
  side: 0 | 1
  out: string
  thinking: boolean
  temperature: number
  seed: number | undefined
  /** 覆盖 OPENAI_MODEL（如通道上某模型被限流时切换） */
  model: string | undefined
  /** oracle 回算产物后缀（如 "nn" → plan_eval_summary.nn.json / plan_eval.nn.json）；缺省读 ISMCTS 口径 */
  evalSuffix: string | undefined
  /**
   * 证据口径：oracle（默认，既有行为）/ engine-only（无 oracle 自进化臂，eval 全门控）/
   * oracle-lite（2026-10-09：只读聚合读数，逐点明细一律不读——口径见文件头注）
   */
  evidence: ReflectEvidenceMode
  /** harness 模式轮次上限：1 = one-shot（默认）；>1 = 有界 agent 循环 */
  turns: number
  moduleBudget: number
  perTurnModules: number
  /** patch 修订模式（受限 ops + 服务端合并 + 静态回放核验） */
  patch: boolean
  /** 单条 patch 命令 op 上限 */
  maxPatchOps: number
  /** SSE 流式接收（GLM 等慢推理模型防网关 300s 流超时掐断；llm.ts LlmCallOptions） */
  stream: boolean
  /** 单次 LLM 调用 max_tokens 上限（默认 32768；GLM 长推理建议调大） */
  maxTokens: number
  /** `maxTokens` 的取值出处（`cli` / `env` / `fallback`；CG-L5-06，写 `sampling.maxTokensSource`） */
  maxTokensSource: MaxTokensSource
  /** 思考强度档（reasoning_effort 透传，如 low/high/max；缺省不发） */
  thinkingEffort?: string
  /** 两层组合（portfolio）模式：PlanPortfolioV1 manifest 路径；设置即 portfolio 模式（Phase 3b） */
  portfolio: string | undefined
  /** 产物轮次 tag（--round N → `r<N>`）；缺省沿用 manifest generalPlan 文件名 tag（原位修订） */
  round: number | undefined
  /** 版本错配放行：run 目录版本断言失败降级 warning（V1 版本钉扎） */
  force: boolean
  /** 外部注记文件（UTF-8 文本，原文注入首轮 user 消息的 Operator-injected notes 段；实验性外部知识通道，如 A2 跨代归因结论） */
  noteFile: string | undefined
  /**
   * 压缩提示词开关（--compression-prompt on|off，reflect 默认 off；on = 压缩改造后的
   * prompt）：off = 控制臂——与处理臂同代码、仅提示词/注入回注不带去重压缩要求
   * ① reflect 两变体 Discipline 去重三条 + `# Repetition stats` 说明段不拼；
   * ② `# Repetition stats` 注入段不注入；③ fields-lint 第 5 类 repetition 不回注
   *  （lint 纯函数 collectPlanPatternStats 保留，可随时复算）；**第 6 类 sequence
   *  （2026-09-15）不属压缩改造增量、不受本开关门控**。
   */
  compressionPrompt: CompressionPromptMode
  /**
   * 序列设施开关（--sequence-fields on|off，默认 on）：① 提示词拼接（F6 两片段）；
   * ② 校验——off 时 validateGamePlan 的 sequenceFields=false 把 F1/F2/F3 新字段、
   * sets/setsTurn 键、anyOf 形状按未知字段/未知键拒收（与 author 路径同口径）。
   * 本轮实验不用该旗标，但协议完整性要求 reflect 侧同样接线。
   */
  sequenceFields: SequenceFieldsMode
  /**
   * intent script 宏动作序列开关（`--option-sequences on|off`，**默认 off**；方案 B P1/P2 §6.2）。
   *
   * reflect 侧的提示词面 = **P2 的 ⑫ 片段**（`prompts/reflect-script-readout.md`：怎么读
   * `intent:<id>:script:<k>` 键 + 压缩版 script schema + `revise_script` op 形态），
   * 装配进 reflect 两变体的 `# Decision-point evidence` 节末尾；门控只判本旗标
   * （reflect 恒 `strategyForm = "v1"`，无 strategy-form 维度）⇒ off 时占位行连同行尾删除，
   * 既有 reflect sha 基线逐字节不变。
   * 校验侧同旗标：off 时 `validateGamePlan` 把 `intent.script` 按未知键拒收
   * （与 author / plan:validate 同口径），on 时放行含脚本的树做修订。
   */
  optionSequences: OptionSequencesMode
  evolutionV3?: boolean
  /**
   * `--evolution-v4`（V4 独立 opt-in；**必须同时给 `--evolution-v3`**）：阶段三在反思侧的
   * 两件事，缺省 false ⇒ 提示词与产物逐字节不变：
   * ① 系统提示词叠 V4 覆盖（shared 基座的 `phaseClass` 段 + 末尾 `# V4 full-cycle diagnosis`
   *    两分诊断段：阶段覆盖缺口 vs 意图内选错动作）；
   * ② `--v3-sandbox` 同时开启时，沙盒命令额外接受 `scenario`（中盘转换 / 斩杀声明盘面），
   *    提示词追加 `## Declared position` 段。
   *
   * 解析与拒绝逻辑在纯函数 `reflectEvolutionV4Issues`（可单测；`parseArgs` 只调用它）。
   */
  evolutionV4?: boolean
  /** Independent patch-only arm; no full-cycle stage gate or solver. */
  v4Stage1Patch?: boolean
  /**
   * `--v3-sandbox`（WP4，生产 Tool 臂专用，**必须同时给 `--evolution-v3` 且 `--patch`**）：
   * 在修错回合里开放确定性规则沙盒（`dry_run_opening` / `simulate_line`）。
   * 缺省 undefined ⇒ 与改动前逐字节相同（协议无 sandbox 命令、提示词无本段、
   * harness 无 sandbox 键）；Mental 臂因此拿不到任何沙盒读数。
   */
  v3Sandbox?: boolean
  /** `--v3-prob-tool`（需要 `--evolution-v3` + `--v3-sandbox`）：开放拆池精确概率计算工具 */
  v3ProbTool?: boolean
  /** `--v3-cand-predicates`（opt-in，需 `--evolution-v3`）：系统提示词追加只读 `cand.exists.*` 谓词文档 */
  v3CandPredicates?: boolean
  /** `--v3-then-fallbacks`（opt-in，需 `--evolution-v3`）：系统提示词追加规则内 `thenFallbacks` 动作备选链文档 */
  v3ThenFallbacks?: boolean
  /** `--v3-telemetry-tool`：E_r 只读 Pull 查询池（独立 telemetryCalls<=2） */
  v3TelemetryTool?: boolean
  /** `--v3-telemetry-push`：首轮注入经显著性过滤的 E_r 摘要（<6000 chars） */
  v3TelemetryPush?: boolean
  /** `--v3-telemetry-require-query`（opt-in，需 `--v3-telemetry-tool`）：首次 `final` 且 telemetryCallsUsed===0 时退回一次要求先跑 query_* */
  v3TelemetryRequireQuery?: boolean
  /** `--v3-sandbox-max-calls <1..4>`（需要 `--evolution-v3` + `--v3-sandbox`）：匹配对照臂放宽 ruleCOR 上限 */
  v3SandboxMaxCalls?: number
  /** 臂 B/C/D opt-in：定向修复 V3 系统提示词自相矛盾条款 */
  v3PromptFix?: boolean
  /** 臂 C opt-in：允许 Single 层 `opening.chooseActive` 无 `when` 默认首发覆盖 */
  v3DefaultOpener?: boolean
  /**
   * V3 证据池配置（`--seed-pools <seed-pools/1.json>`）：**仅 V3 必填**，缺省 undefined。
   *
   * 语义 = 「本臂只读当代证据池 E_r」的唯一来源：`--round` 选代次、本旗标选池配置，
   * 两者一起交给 `seed-pools.ts` 既有 machinery 取 E_r（含 r=0 的初始 E_0），
   * 再用它审核每个 `--run-dir` 的逐局身份（判据见 `cli/v3-evidence-input.ts`）。
   * 非 V3 传了也不读 ⇒ 默认路径零变。
   */
  seedPoolsPath: string | undefined
  /**
   * 决策纪律条款集（`--decision-discipline`，默认 off = 今日形态逐字节不变）。
   * **实验开关，不建议默认开启**；默认 off 的语义 = 旧捆绑包全关（连字节都不动）。
   * 与 author 同一旗标；reflect 侧片段（fallback 位置=覆盖空洞 / 重复命中检查 /
   * 修订预算排序）在条款集含 endchk 或 idem 时拼入，否则不拼。
   *
   * 逐条款实测结论（2026-09-17 P2-2 定案；读数见 output/decision-discipline-{ab,split}-20260917）：
   * `econ,phases` 唯一不伤任一侧但未证明收益 / `endchk` 在 d7 有害 / `idem` 单独无效 /
   * `candsem`、`layers` 单独无收益 / 无条款复现 bundle 的行为修复。完整清单见
   * AGENTS.md 的 plan:author 行与 PIPELINE-LIMITS-DISPOSITION.md P2-2。
   */
  decisionClauses: DecisionClause[]
  /**
   * 强度闸（`--strength-gate off|on`，**缺省 off**；L1-4 解决方案 1）。
   *
   * off（默认）= 今日形态**逐字节不变**（跨代可比性纪律）：不构造证据请求、不调闸执行器、
   * 不改 finalGate 报告、不写任何产物键。
   *
   * on = finalGate 的 `planId` 检查通过之后，追加一次**配对强度闸**：逐证据组跑
   * `plan:gate` 等价判定（`cli/strength-gate.ts` 的 `createPlanGateExecutor`，逐组 = 一个
   * `--run-dir` 证据目录；复用 `ablate-criteria.ts` 的 N≥20 纪律与 `plan-gate.ts` 的
   * bootstrap 百分位 CI），再汇总成一个 verdict：
   * - `supported`（全组 adopt）⇒ 放行；
   * - `rejected`（任一组 reject / no-op）⇒ **finalGate 拒**（模型再修订；第 3 次 final 仍是
   *   既有语义的强制放行——闸的打回次数与既有 finalGate 共用 `gatedFinals` 预算）；
   * - `inconclusive`（含 0 组 / 执行失败 / N<20 / CI 跨阈）⇒ 放行 + 把 verdict 写进产物
   *   `plan.sampling.adoptionNote`（与 `plan:gate` 的"实用档放行但留痕"同纪律）。
   *
   * 与 `--patch` 绑定：闸只接在 finalGate 单树分支上（one-shot 路径无 finalGate ⇒ 启动即拦截；
   * portfolio 层化闸是清单里的已知边界，本批不接，on + portfolio 只打一行告警）。
   */
  strengthGate: StrengthGateMode
  /**
   * 路线级反思分支（`--route-audit off|on`，**缺省 off**；设计 = cli/route-audit.ts）。
   *
   * off（默认）= 今日形态**逐字节不变**：不注入 route_audit 片段与 `# Route audit evidence`
   * 段、不注册命令、不装载 portfolio opening probe、不新增任何产物键。
   *
   * on = 在**任何工作树修改之前**强制一条 `route_audit`（opening / resourceAxis /
   * winCondition 三轴 + 五分支之一 + 证据引用），服务端按本轮**实际装载**的证据集合校验，
   * 之后逐命令按分支放行（keep / local_revision / opening_rewrite / route_switch /
   * full_reauthor）。只与 `--patch` 组合（patch 协议 + `--turns ≥ 3`：审计本身要占一轮）。
   * 审计记录落 `reflect.reflection.json` 的 `routeAudit`，**不进计划、不进 planId**。
   */
  routeAudit: RouteAuditMode
  /**
   * 首轮 prompt 信息上下文（`--reflect-context on|off`，**缺省 on**；P1-6）。
   *
   * on = 注入「本侧牌表 + 规则实际引用的卡面/技能」段，并给每个 trace 派生读数段标注
   * `retained x/y traces` 与 full batch 两个分母。
   * off = 旧行为**逐字节不变**（不注入段、不加分母行），供旧 evidence 重渲染/对照臂。
   */
  reflectContext: ReflectContextMode
  /**
   * 受控恢复（2026-11-06 用户批准 B；默认 off = legacy 逐字节不变）：patch 合并 / draft /
   * final 在向模型报告 passed 之前，追加一次与 tournament 正式门相同的
   * `loadPortfolioWithValidation`（含 card_tag 闭集、版本数据），把精确字段路径作为
   * issues 回注，让模型在剩余轮次自行修正。只由 tournament 对 RECOVERY sidecar 声明的
   * r1 缺失单元传入；不自动替换非法值、不放宽任何硬门、salvage 仍拒绝。
   */
  formalGateFeedback: boolean
  /**
   * 受控恢复（2026-11-06 用户批准 B3；默认 off）：剩余轮次 ≤2 且工作树已通过正式门时，
   * 在反馈中追加“下一次提交 bare final”的收尾提示（最后一轮更强）。只改反馈文本：
   * 不自动 final、不代替模型裁决、不修改计划、不放宽硬门（salvage 仍拒绝）。
   * 依赖 --formal-gate-feedback on（否则无法判断工作树是否通过正式门）。
   */
  finalClosingNudge: boolean
  /**
   * 收益读数证据段（--decision-value-evidence on|off，**缺省 off**）。
   *
   * 实验合同 = output/decision-value-counterfactual-20261110/EXPERIMENT-PROTOCOL.md §6 + §8.4：
   * on = 在 reflect prompt 里插入两段（# Decision-value readouts / # Route comparison），
   * 内容由 decision-value-io.ts 从**同一批证据 run 目录**算出（与离线 process-readouts/ 同源，
   * 零第二份计算）。off = 不注入、不计算，prompt 逐字节等于现行为。
   */
  decisionValueEvidence: boolean
  /**
   * 采纳反馈（--decision-value-adoption on|off，**缺省 off**）。
   *
   * on = 两类**反馈文本**增强（都不改执行期行为、不加轮次）：
   * 1. draft/final 的反馈里加阻断/提示两类：只阻断**机械可证明**的浪费实例
   *    （generatedButUnusedDice / unconsumedBuff 的 not_observed 且 witness 完整、无例外、
   *    ruleKey 明确），不可判定项只作 advisory（decision-value-adoption.ts，协议 §7）；
   * 2. patch 被拒绝时的**锚点反馈**（2026-11-11 t1）：解析/合并前用当前 general/single
   *    工作树重建有效引用索引（`patchAnchorIndexOf`），失效 ruleRef 或插入锚点的错误文案
   *    追加同层可用键 + 该规则的 `then` 动作/卡 + 最近候选（协议 §15.6）。只诊断、不替模型
   *    选规则/补层前缀，也不改变整批拒绝的原子性。
   * off = 两条通道的反馈逐字节不变（索引根本不构建）。本开关**不改变执行期选点**，也不启用 E 层接管。
   */
  reflectStats: boolean
  reflectMetrics: boolean
  roundEconomyPanel: boolean
  decisionValueAdoption: boolean
  /**
   * 冻结指标集配置（`--metric-set <plan-metric-set/1.json>`）与 id 子集（`--metric-ids a,b`）。
   * **V3 生产路径必填**（指标必须来自配置文件 + id 选择，不由模型生成）；非 V3 不读。
   */
  metricSetPath: string | undefined
  /** `--metric-ids` 的逗号分隔子集；缺省 = 全集（仍只取该冻结集里存在的 id） */
  metricIds: string[] | undefined
  /** 可选冻结机制指标报告（`--metric-report <path>`）与逐局记录（`--metric-records <path>`）；缺省 undefined = 零读取/零注入 */
  metricReportPath: string | undefined
  metricRecordsPath: string | undefined
  /**
   * **WP3 mutation 面的自述旁档**（`--population-mutation-note <path>`；**V3-only**）。
   *
   * 只在 `--evolution-v3` + `--patch` 组合下接受（其余组合启动即报错：旧臂零影响，
   * 不会因为"传了但没读"而静默变成另一条口径）。给了它之后：
   *
   * 1. 系统提示词末尾追加一段「Mutation self-report」（**不改任何 `prompts/*.md`**，
   *    故不传本旗标的旧臂提示词逐字节不变）——要求 final 在 `result` 里自带
   *    `summary`（200–300 计量词公共设计说明，非 CoT、无 V/H）与 `mutationSummary`（2–4 句）；
   * 2. 每个 final 先过这两段的采纳闸（不达标 ⇒ 当轮打回重来，**不由代码代写/截断**）；
   * 3. 只当 `terminatedBy === "final"` 且落盘闸判定产物可用时，把被采纳 final 的自述
   *    连同**实树的机制指纹**写成旁档（`wx`：目标已存在即失败，启动预检也会先拒一次）。
   *
   * 消费者 = `evolution/v3-population-actors.ts#runMutate`（读 `summary` / `mutationSummary` /
   * `mechanism` 三个键；见 `cli/reflect-population-note.ts` 文件头）。salvage（轮次耗尽 /
   * patch 兜底）**不写**旁档：那类产物不该被下游当成一次正式变异。
   */
  populationMutationNote: string | undefined
}

/**
 * F9（2026-09-19）：本 CLI 认识的旗标全集（**含布尔旗标**）。任何 `--xxx` 不在此集合
 * 即启动报错（exit 1），不再静默忽略——typo 会退化成「默认 one-shot」或「usage」，
 * 两种都让一次实验在无提示的情况下换了口径。新增旗标时**必须**同步本集合。
 */
const KNOWN_REFLECT_FLAGS: ReadonlySet<string> = new Set([
  "--reflect-strict-validation", "--reflect-repair-once",
  "--run-dir", "--side", "--out", "--portfolio", "--round", "--evidence", "--temperature", "--seed",
  "--model", "--eval-suffix", "--turns", "--module-budget", "--per-turn-modules", "--patch",
  "--max-patch-ops", "--stream", "--max-tokens", "--thinking-effort", "--force", "--no-thinking",
  "--note-file", "--compression-prompt", "--sequence-fields", "--decision-discipline",
  "--option-sequences", "--strength-gate", "--route-audit", "--reflect-context",
  "--digest-mode", "--digest-k", "--digest-scope", "--reflect-two-stage",
  "--evidence-owner-model", "--evidence-owner-deck-index",
  "--replay-search", "--replay-search-scope", "--replay-manifest", "--max-unique-games-read",
  "--reflect-stats", "--reflect-metrics", "--formal-gate-feedback", "--final-closing-nudge", "--decision-value-evidence", "--decision-value-adoption",
  "--metric-report", "--metric-records", "--evolution-v3",
  // V4 独立 opt-in（阶段三）：reflect 侧的 V4 条款覆盖 + 末尾诊断段；必须同时给 --evolution-v3
  "--evolution-v4", "--v4-stage1-patch",
  "--seed-pools", "--metric-set", "--metric-ids",
  // WP4 修错回合沙盒（V3-only、布尔；缺省不出现 ⇒ 协议/提示词/产物逐字节不变）
  "--v3-sandbox",
  "--v3-prob-tool",
  "--v3-telemetry-tool", "--v3-telemetry-push",
  "--v3-telemetry-require-query",
  "--v3-sandbox-max-calls",
  "--v3-cand-predicates",
  "--v3-then-fallbacks",
  // V3 策略改进消融实验旗标（V3-only、布尔）
  "--v3-prompt-fix", "--v3-default-opener",
  // WP3 mutation 面（V3-only；见 ReflectArgs.populationMutationNote）
  "--population-mutation-note",
  // Opt-in round-by-round dice economy & R2+ execution panel
  "--round-economy-panel",
])

function parseArgs(): ReflectArgs {
  const args = process.argv.slice(2).filter((a) => a !== "--")
  // F9（2026-09-19）：未知旗标 fail-fast。旧行为是静默忽略——`--turns` 打成 `--turn`
  // 会退化成 one-shot（`--patch` 也随之失效），`--run-dirr` 只会得到 usage 而不点名 typo。
  const unknownFlags = args.filter((a) => a.startsWith("--") && !KNOWN_REFLECT_FLAGS.has(a))
  if (unknownFlags.length > 0) {
    console.error(`unknown flag: ${unknownFlags[0]}（可用旗标见 usage）`)
    process.exit(1)
  }
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const runDirs = (get("run-dir") ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0)
  const out = get("out")
  const side = Number(get("side") ?? "0")
  const evolutionV3 = args.includes("--evolution-v3")
  // --evolution-v4（V4 独立 opt-in）：闸在纯函数里（可单测），这里只报错退出
  const evolutionV4Issue = stage1PatchFlagIssue(args) ?? v4OptInIssue(args, "reflect")
  if (evolutionV4Issue !== null) {
    console.error(evolutionV4Issue)
    process.exit(1)
  }
  const evolutionV4 = args.includes("--evolution-v4")
  // --v3-sandbox（WP4）：生产 Tool 臂的修错回合沙盒。只在 --evolution-v3 下成立——
  // 没有 Mental 对照臂时静默降级会让四臂对照的归因作废，所以启动即拒（不静默忽略）。
  const v3Sandbox = args.includes("--v3-sandbox")
  const v3ProbTool = args.includes("--v3-prob-tool")
  const v3CandPredicates = args.includes("--v3-cand-predicates")
  if (v3CandPredicates && !evolutionV3) {
    console.error("--v3-cand-predicates requires --evolution-v3")
    process.exit(1)
  }
  const v3ThenFallbacks = args.includes("--v3-then-fallbacks")
  if (v3ThenFallbacks && !evolutionV3) {
    console.error("--v3-then-fallbacks requires --evolution-v3")
    process.exit(1)
  }
  const v3TelemetryTool = args.includes("--v3-telemetry-tool")
  const v3TelemetryPush = args.includes("--v3-telemetry-push")
  const v3TelemetryRequireQuery = args.includes("--v3-telemetry-require-query")
  const v3SandboxMaxCallsRaw = get("v3-sandbox-max-calls")
  let v3SandboxMaxCalls: number | undefined
  try {
    assertV3SandboxGate({ v3Sandbox, evolutionV3 })
    assertV3ProbToolGate({ v3ProbTool, v3Sandbox, evolutionV3 })
    assertV3TelemetryGate({ v3TelemetryTool, v3TelemetryPush, v3TelemetryRequireQuery, v3Sandbox, evolutionV3 })
    if (v3SandboxMaxCallsRaw !== undefined) {
      if (!v3Sandbox || !evolutionV3) {
        throw new Error("--v3-sandbox-max-calls requires --evolution-v3 and --v3-sandbox")
      }
      const parsedMax = Number(v3SandboxMaxCallsRaw)
      if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > V3_SANDBOX_EXTENDED_RULE_COR_MAX) {
        throw new Error(`--v3-sandbox-max-calls must be an integer in 1..${V3_SANDBOX_EXTENDED_RULE_COR_MAX} (got ${JSON.stringify(v3SandboxMaxCallsRaw)})`)
      }
      v3SandboxMaxCalls = parsedMax
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  }
  const v3PromptFix = args.includes("--v3-prompt-fix")
  const v3DefaultOpener = args.includes("--v3-default-opener")
  if ((v3PromptFix || v3DefaultOpener) && !evolutionV3) {
    console.error("--v3-prompt-fix / --v3-default-opener require --evolution-v3")
    process.exit(1)
  }
  const evidenceRaw = get("evidence") ?? (evolutionV3 ? "engine-only" : "oracle")
  const portfolio = get("portfolio")
  const roundRaw = get("round")
  if (runDirs.length === 0 || !out || (side !== 0 && side !== 1) || (evidenceRaw !== "oracle" && evidenceRaw !== "oracle-lite" && evidenceRaw !== "engine-only")) {
    console.error("usage: plan:reflect -- --run-dir <dir>[,<dir2>...] --side <0|1> --out <revised-plan.json|portfolio-out-dir> [--portfolio <portfolio.json>] [--round <N>] [--evidence oracle|oracle-lite|engine-only] [--reflect-stats on|off (default off; v4.0.0 engine-only)] [--temperature 0.2] [--seed N] [--model <name>] [--eval-suffix nn] [--turns 1] [--module-budget 12] [--per-turn-modules 4] --patch (requires --turns >= 2) [--max-patch-ops 8] [--stream] [--max-tokens 65536] [--thinking-effort <level>] [--force] [--no-thinking] [--note-file <path>] [--compression-prompt on|off (default off)] [--sequence-fields on|off] [--decision-discipline off|on|<clause,clause> (experimental; off by default)] [--option-sequences on|off (default off; validation-side only for reflect)] [--strength-gate off|on (default off; requires --patch; paired plan:gate over every evidence dir)] [--route-audit off|on (default off; requires --patch and --turns >= 3; mandatory route_audit before the first patch/switch_route/draft/final)] [--reflect-context on|off (default on; injects the own-deck + rule-referenced card-face section and labels every trace-derived readout with retained x/y traces vs the full batch; off = legacy prompt bytes)] [--formal-gate-feedback off|on (default off; recovery-only: run the tournament's formal loadPortfolioWithValidation on the candidate portfolio before reporting patch/draft/final passed, and feed the exact field paths back)] [--final-closing-nudge off|on (default off; recovery-only: when the working tree passes the formal gate and <=2 turns remain, require a bare final next turn)] [--metric-report <metric-report.json>] [--metric-records <metric-records.json>] [--evolution-v4 (requires --evolution-v3; full-cycle diagnosis + declared-position sandbox)] [--evolution-v3 --seed-pools <seed-pools.json> (V3 input isolation: evidence must be audited against E_r)] [--population-mutation-note <path> (V3-only, requires --evolution-v3 --patch: the accepted final must carry result.summary (200-300 measured words, no raw CoT / V-H) and result.mutationSummary (2-4 sentences); the note {summary, mutationSummary, mechanism} is written with wx only on a successful final)")
    process.exit(1)
  }
  // --compression-prompt（压缩提示词 A/B，2026-09-13）：reflect 缺省 off；非法值启动报错（不静默兜底）
  const rawCompressionPrompt = get("compression-prompt")
  let compressionPrompt: CompressionPromptMode
  try {
    compressionPrompt = rawCompressionPrompt === undefined ? "off" : parseCompressionPromptMode(rawCompressionPrompt)
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --sequence-fields（序列设施 A/B，2026-09-14）：缺省 on；非法值启动报错（不静默兜底）
  let sequenceFields: SequenceFieldsMode
  try {
    sequenceFields = parseSequenceFieldsMode(get("sequence-fields"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --decision-discipline（决策纪律条款 A/B）：缺省 off；非法条款启动报错（不静默兜底）
  let decisionClauses: DecisionClause[]
  try {
    decisionClauses = parseDecisionClauses(get("decision-discipline"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --option-sequences（intent script 宏动作序列 A/B，方案 B P1）：**缺省 off**；非法值启动报错。
  // reflect 侧只进校验选项（提示词恒无脚本片段——reflect 恒 v1，见 ReflectArgs 的注释）。
  let optionSequences: OptionSequencesMode
  try {
    optionSequences = parseOptionSequencesMode(get("option-sequences"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --strength-gate（强度闸 A/B，L1-4 解决方案 1）：**缺省 off**（off = 今日形态逐字节不变）；
  // 非法值启动报错（不静默兜底，与既有两个 mode 解析同形态）。
  let strengthGate: StrengthGateMode
  try {
    strengthGate = parseStrengthGateMode(get("strength-gate"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --route-audit（路线级反思分支）：**缺省 off**（off = 今日形态逐字节不变）；
  // 非法值启动报错（不静默兜底，与既有两个 mode 解析同形态）。
  let routeAudit: RouteAuditMode
  try {
    routeAudit = parseRouteAuditMode(get("route-audit"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --reflect-context（P1-6 首轮信息上下文）：缺省 on；非法值启动报错（不静默兜底）。
  let reflectContext: ReflectContextMode
  try {
    reflectContext = parseReflectContextMode(get("reflect-context"))
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  // --formal-gate-feedback（受控恢复，2026-11-06）：缺省 off（逐字节不变）；非法值启动报错。
  const formalGateRaw = get("formal-gate-feedback")
  if (formalGateRaw !== undefined && formalGateRaw !== "on" && formalGateRaw !== "off") {
    console.error(`--formal-gate-feedback 只接受 on|off（收到 ${formalGateRaw}）`)
    process.exit(1)
  }
  const formalGateFeedback = formalGateRaw === "on"
  if (formalGateRaw === "on" && !args.includes("--patch")) {
    console.error("--formal-gate-feedback on 需要 --patch（patch 合并/draft/final 的正式门同款校验接在 patch harness 上）")
    process.exit(1)
  }
  // --final-closing-nudge（受控恢复 B3）：缺省 off；on 需要 --formal-gate-feedback on。
  const closingNudgeRaw = get("final-closing-nudge")
  if (closingNudgeRaw !== undefined && closingNudgeRaw !== "on" && closingNudgeRaw !== "off") {
    console.error(`--final-closing-nudge 只接受 on|off（收到 ${closingNudgeRaw}）`)
    process.exit(1)
  }
  const finalClosingNudge = closingNudgeRaw === "on"
  if (finalClosingNudge && !(formalGateFeedback && args.includes("--patch"))) {
    console.error("--final-closing-nudge on 需要 --formal-gate-feedback on + --patch（收尾提示只在能判断正式门通过时启用）")
    process.exit(1)
  }
  // --decision-value-evidence / --decision-value-adoption（提案 A-D 实验开关；缺省 off = 逐字节不变）。
  const decisionValueEvidenceRaw = get("decision-value-evidence")
  if (decisionValueEvidenceRaw !== undefined && decisionValueEvidenceRaw !== "on" && decisionValueEvidenceRaw !== "off") {
    console.error(`--decision-value-evidence 只接受 on|off（收到 ${decisionValueEvidenceRaw}）`)
    process.exit(1)
  }
  const decisionValueAdoptionRaw = get("decision-value-adoption")
  if (decisionValueAdoptionRaw !== undefined && decisionValueAdoptionRaw !== "on" && decisionValueAdoptionRaw !== "off") {
    console.error(`--decision-value-adoption 只接受 on|off（收到 ${decisionValueAdoptionRaw}）`)
    process.exit(1)
  }
  const decisionValueEvidence = decisionValueEvidenceRaw === "on"
  const decisionValueAdoption = decisionValueAdoptionRaw === "on"
  if (roundRaw !== undefined && (Number.isNaN(Number(roundRaw)) || !Number.isInteger(Number(roundRaw)) || Number(roundRaw) < 0)) {
    console.error("--round 必须是 ≥0 的整数")
    process.exit(1)
  }
  // F9（2026-09-19）：数值旗标校验。旧行为：`--turns abc` → NaN → for(0 < NaN) 一次都不
  // 进循环 ⇒ 静默退化成「轮次耗尽且无 draft」的 failed；`--max-tokens abc` → NaN →
  // `max_tokens: null` 发给端点；`--temperature abc` → JSON `null`。三者都是不可解释产物。
  let temperature = 0.2
  let turns = 1
  let maxTokens = DEFAULT_REFLECT_MAX_TOKENS
  let maxTokensSource: MaxTokensSource = "fallback"
  try {
    temperature = parseFiniteNumberFlag("--temperature", get("temperature"), 0.2)
    turns = parsePositiveIntFlag("--turns", get("turns"), 1)
    // CG-L5-06（2026-10-23）：上限与其出处一起解析，后者写 `sampling.maxTokensSource`
    const maxTokensDetail = resolveMaxTokensDetail(get("max-tokens"), get("model"), DEFAULT_REFLECT_MAX_TOKENS)
    maxTokens = maxTokensDetail.value
    maxTokensSource = maxTokensDetail.source
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }
  const patch = args.includes("--patch")
  if (evolutionV3 && (evidenceRaw !== "engine-only" || optionSequences !== "off" || sequenceFields !== "on" || !patch)) {
    throw new Error("--evolution-v3 requires --patch, engine-only evidence, sequence fields on and option sequences off")
  }
  // ── WP3 mutation 面（`--population-mutation-note`；**ONLY v3 reflect --patch**）─────────
  // 判定顺序刻意在 `--patch requires --turns >= 2` 之前：本旗标的**唯一**调用方
  // （`v3-population-actors.ts#runMutate`）按既成 argv 不携带 `--turns`，而 mutation 的最小
  // 路径必须先有 2 轮可用（patch/draft → final）。缺省时抬到 `V3_MUTATION_DEFAULT_TURNS`；
  // 显式给了 `--turns` 就完全按调用方预算（`--turns 1` 仍按既有判据拦截，不做静默放宽）。
  let populationMutationNote: string | undefined
  if (args.includes("--population-mutation-note")) {
    if (!evolutionV3 || !patch) {
      console.error(
        "--population-mutation-note 只在 V3 mutation 面开放（需要 --evolution-v3 + --patch）："
          + "该旁档是种群演员 mutate 的读取契约，其余臂传了也无处消费（旧行为逐字节不变）",
      )
      process.exit(1)
    }
    try {
      populationMutationNote = parsePopulationMutationNotePath(get("population-mutation-note"))
      assertPopulationMutationNoteAbsent(populationMutationNote)
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e))
      process.exit(1)
    }
    if (!args.includes("--turns")) turns = Math.max(turns, V3_MUTATION_DEFAULT_TURNS)
  }
  // M12（2026-09-19）：`--patch` 只在 agentic harness（--turns > 1）里可达。one-shot 路径
  // 既不给 patch 协议章节、也只接受 `revisedPlan`，但首轮 user 消息仍会被加上
  // 「# Revision mode … Output the first JSON command (patch / request_modules)」⇒ 模型被
  // 诱导输出 patch 命令、harness 两次 missing revisedPlan 后 failWithoutArtifacts 不落盘。
  // 启动即拦截，别把「工具不支持的组合」留到模型身上。
  if (patch && turns <= 1) {
    console.error(`--patch 需要 --turns ≥ 2（本次 --turns ${turns}）：patch 修订协议只在 agentic harness 里有服务端合并与核验回注，one-shot 路径只接受完整 revisedPlan`)
    process.exit(1)
  }
  // 路线审计（`--route-audit on`）只接在 patch harness 上，且**审计本身要占一轮**：
  // 5 轮里先 route_audit、再首个修订、再收尾，3 轮是能同时容纳「审计 + 至少一次修订 +
  // final」的下限。组合不成立就 startup 拦截（F9 精神：不做静默 no-op）。
  if (routeAudit === "on" && !patch) {
    console.error("--route-audit on 需要 --patch（+ --turns ≥ 3）：路线审计是 patch 修订协议的前置步骤（先固定路线结论与证据，再改树）；one-shot 路径没有命令循环，接不住 route_audit")
    process.exit(1)
  }
  if (routeAudit === "on" && turns < 3) {
    console.error(`--route-audit on 需要 --turns ≥ 3（本次 --turns ${turns}）：audit 自身占一轮，之后至少还要一轮修订与一轮 final`)
    process.exit(1)
  }
  // 强度闸只接在 finalGate 单树分支上（`--patch` harness）。`on` 而没开 `--patch` ⇒ 启动即
  // 拦截（F9 精神：不做静默 no-op——否则实验臂会以为闸在跑，实际一局都没跑）。
  if (strengthGate === "on" && !patch) {
    console.error(`--strength-gate on 需要 --patch（+ --turns ≥ 2）：强度闸接在 reflect 的 finalGate 单树分支上，one-shot 路径没有 finalGate（闸一局都不会跑）；请改用「reflect 落盘后另调 plan:gate」的编排脚本层接法`)
    process.exit(1)
  }
  const p2 = parseP2Flags(args)
  const p1 = parseP1Flags(args,p2.replaySearch)
  if (p2.replaySearch && !p1.sourceAuthority) throw new Error("P2 requires --evidence-owner-model, --evidence-owner-deck-index and --round")
  if (p2.replaySearch || p1.reflectTwoStage || p1.digestMode === "stratified_coherent") {
    if (args.includes("--v4-stage1-patch")) throw new Error("--v4-stage1-patch cannot run the alternative P1/P2 stage driver")
    if (!portfolio || !patch || evidenceRaw !== "engine-only" || turns < (p1.reflectTwoStage ? 3 : 2)) throw new Error(`P1 requires --portfolio --patch --evidence engine-only and --turns >= ${p1.reflectTwoStage ? 3 : 2}`)
    if (!Number.isSafeInteger(turns) || !Number.isSafeInteger(Number(get("max-patch-ops") ?? 8)) || Number(get("max-patch-ops") ?? 8) < 1) throw new Error("P1 requires finite positive integral budgets")
    if (routeAudit === "on" || strengthGate === "on" || formalGateFeedback || finalClosingNudge || decisionValueEvidence || decisionValueAdoption || get("note-file") !== undefined || args.includes("--force")) throw new Error("P1 does not accept external notes, force, recovery, route audit, strength gate or adoption modules")
  }
  const stats = get("reflect-stats")
  if (args.includes("--reflect-stats") && stats !== "on" && stats !== "off") throw new Error("--reflect-stats requires on|off")
  if (stats === "on" && evidenceRaw !== "engine-only") throw new Error("--reflect-stats on requires --evidence engine-only")
  const metrics = get("reflect-metrics")
  if (args.includes("--reflect-metrics") && metrics !== "on" && metrics !== "off") throw new Error("--reflect-metrics requires on|off")
  if (metrics === "on" && (!portfolio || evidenceRaw !== "engine-only" || !patch)) throw new Error("--reflect-metrics on requires an engine-only portfolio patch run")
  const evidence = evidenceRaw as ReflectEvidenceMode
  // --eval-suffix：engine-only 互斥（不读任何 eval）；oracle-lite **兼容**（= 选聚合产物后缀）
  if (evidence === "engine-only" && get("eval-suffix") !== undefined) {
    console.error("--evidence engine-only 与 --eval-suffix 互斥（engine-only 不读任何 eval 产物）")
    process.exit(1)
  }
  const metricReportFlagPresent = args.includes("--metric-report")
  const metricReportPath = get("metric-report")
  if (metricReportFlagPresent && (!metricReportPath || metricReportPath.trim().length === 0 || metricReportPath.startsWith("--"))) {
    console.error("--metric-report 需要文件路径参数（例如 --metric-report path/to/metric-report.json）")
    process.exit(1)
  }
  const metricRecordsFlagPresent = args.includes("--metric-records")
  const metricRecordsPath = get("metric-records")
  if (metricRecordsFlagPresent && (!metricRecordsPath || metricRecordsPath.trim().length === 0 || metricRecordsPath.startsWith("--"))) {
    console.error("--metric-records 需要文件路径参数（例如 --metric-records path/to/metric-records.json）")
    process.exit(1)
  }
  if (metricRecordsPath !== undefined && metricReportPath === undefined) {
    console.error("--metric-records 不能单独使用，必须与 --metric-report 配对")
    process.exit(1)
  }
  // ── V3 证据池配置（`--seed-pools <seed-pools/1.json>`；仅 V3 生效）──────────────
  // 语义 = 「本臂只读 E_r」的唯一来源：非 V3 传了也不读（默认路径零变），
  // V3 缺它就由 v3-evidence-input 的必填项判据拒（不做 header 自证）。
  const metricSetFlagPresent = args.includes("--metric-set")
  const metricSetPath = get("metric-set")
  if (metricSetFlagPresent && (!metricSetPath || metricSetPath.trim().length === 0 || metricSetPath.startsWith("--"))) {
    console.error("--metric-set 需要文件路径参数（例如 --metric-set path/to/metric-set.json）")
    process.exit(1)
  }
  const metricIdsRaw = get("metric-ids")
  if (args.includes("--metric-ids") && (metricIdsRaw === undefined || metricIdsRaw.trim().length === 0 || metricIdsRaw.startsWith("--"))) {
    console.error("--metric-ids 需要逗号分隔的指标 id 列表（例如 --metric-ids hp_adv_r1,intent_cover_r1）")
    process.exit(1)
  }
  const metricIds = metricIdsRaw === undefined
    ? undefined
    : metricIdsRaw.split(",").map((id) => id.trim()).filter((id) => id.length > 0)
  const seedPoolsPath = get("seed-pools")
  if (seedPoolsPath !== undefined && (seedPoolsPath.trim().length === 0 || seedPoolsPath.startsWith("--"))) {
    console.error("--seed-pools 需要文件路径参数（例如 --seed-pools path/to/seed-pools.json）")
    process.exit(1)
  }
  // ── V3 参数面判定（判据集中在 cli/v3-evidence-input.ts；非 V3 恒零拒绝）────────
  // 放在所有旗标都解析完之后：一个启动只报一次、一次列全（不做静默 no-op）。
  const strictReflectFlagsResult = strictReflectFlags(args, portfolio, patch, evidence)
  const v3FlagProblems = [
    ...v3FlagErrors({
      evolutionV3,
      seedPoolsPath: evolutionV3 ? seedPoolsPath : undefined,
      metricSetPath: evolutionV3 ? metricSetPath : undefined,
      round: roundRaw !== undefined ? Number(roundRaw) : undefined,
      evidence: evidenceRaw,
      noteFile: get("note-file"),
      evalSuffix: get("eval-suffix"),
      strengthGate,
      routeAudit,
      formalGateFeedback,
      finalClosingNudge,
      decisionValueEvidence: decisionValueEvidenceRaw === "on",
      decisionValueAdoption: decisionValueAdoptionRaw === "on",
      reflectStats: stats === "on",
      reflectMetrics: metrics === "on",
      reflectStrictValidation: strictReflectFlagsResult.reflectStrictValidation,
      reflectRepairOnce: strictReflectFlagsResult.reflectRepairOnce,
      patch,
    }),
    // V3 的 `--metric-ids` 必填（与 plan:rewrite 的 V3 参数面逐字对齐）：指标子集必须显式，
    // 否则快慢两环的读数面不可复原。判据在 record-helper 里，仍汇入同一份错误清单。
    ...(evolutionV3 ? v3MetricIdsFlagProblems({ metricIds }) : []),
  ]
  if (v3FlagProblems.length > 0) {
    console.error("--evolution-v3 输入隔离校验失败：")
    for (const problem of v3FlagProblems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  for (const note of v3ClosedChannelNotes(evolutionV3)) console.log(note)
  return {
    runDirs,
    out,
    side: side as 0 | 1,
    thinking: args.includes("--no-thinking") ? false : true,
    temperature,
    seed: get("seed") !== undefined ? Number(get("seed")) : undefined,
    model: get("model"),
    evalSuffix: get("eval-suffix"),
    evidence,
    turns,
    moduleBudget: Number(get("module-budget") ?? 12),
    perTurnModules: Number(get("per-turn-modules") ?? 4),
    patch,
    maxPatchOps: Number(get("max-patch-ops") ?? 8),
    stream: args.includes("--stream"),
    maxTokens,
    maxTokensSource,
    thinkingEffort: get("thinking-effort"),
    portfolio,
    round: roundRaw !== undefined ? Number(roundRaw) : undefined,
    force: args.includes("--force"),
    noteFile: get("note-file"),
    compressionPrompt,
    sequenceFields,
    optionSequences,
    ...(evolutionV3 ? { evolutionV3 } : {}),
    ...(evolutionV4 ? { evolutionV4 } : {}),
    ...(args.includes("--v4-stage1-patch") ? { v4Stage1Patch: true } : {}),
    seedPoolsPath: evolutionV3 ? seedPoolsPath : undefined,
    metricSetPath,
    metricIds,
    decisionClauses,
    strengthGate,
    routeAudit,
    reflectContext,
    formalGateFeedback,
    finalClosingNudge,
    decisionValueEvidence,
    decisionValueAdoption,
    ...p1,...p2,
    ...strictReflectFlagsResult,
    reflectStats: stats === "on",
    reflectMetrics: metrics === "on",
    roundEconomyPanel: isRoundEconomyPanelEnabled(args.includes("--round-economy-panel")),
    metricReportPath,
    metricRecordsPath,
    populationMutationNote,
    ...(v3Sandbox ? { v3Sandbox } : {}),
    ...(v3ProbTool ? { v3ProbTool } : {}),
    ...(v3CandPredicates ? { v3CandPredicates } : {}),
    ...(v3ThenFallbacks ? { v3ThenFallbacks } : {}),
    ...(v3TelemetryTool ? { v3TelemetryTool } : {}),
    ...(v3TelemetryPush ? { v3TelemetryPush } : {}),
    ...(v3TelemetryRequireQuery ? { v3TelemetryRequireQuery } : {}),
    ...(v3SandboxMaxCalls !== undefined ? { v3SandboxMaxCalls } : {}),
    ...(v3PromptFix ? { v3PromptFix } : {}),
    ...(v3DefaultOpener ? { v3DefaultOpener } : {}),
  }
}

/**
 * reflect 单次 LLM 调用的默认输出预算。2026-09-13 由 32768 提到 65536——
 * 实验依据 compression-ab-20260911 报告 §5 问题 2：deepseek-flash 的反思轮
 * reasoning 常态 14k–33k tokens，默认 32768 使 **2/15 轮撞上限被截断**
 * （d0 r2 turn2 整轮 244,721 prompt tokens 作废，reasoning-only 抢救 1 例）。
 * `--max-tokens` 仍可覆盖（tournament config 的 per-model maxTokens 走同一旗标）。
 */
const DEFAULT_REFLECT_MAX_TOKENS = 65536

/** one-shot 路径的系统提示词按证据口径 + 压缩提示词 / 序列设施 / intent script 开关选取（harness 路径走 buildReflectSystemPrompt） */
function oneShotSystemPrompt(evidence: EvidenceMode, compressionPrompt: CompressionPromptMode, sequenceFields: SequenceFieldsMode, decisionClauses: readonly DecisionClause[] = [], optionSequences: OptionSequencesMode = "off", evolutionV3 = false, evolutionV4 = false, telemetryPrompt = false, candPredicates = false, thenFallbacks = false): string {
  return reflectSystemPrompt(evidence, compressionPrompt, sequenceFields, decisionClauses, optionSequences, evolutionV3, evolutionV4, telemetryPrompt, candPredicates, thenFallbacks)
}

/**
 * reflect 路径的校验入口（F5 + 方案 B P1）：`--sequence-fields off` 时新字段 /
 * sets/setsTurn / anyOf 形状按未知字段/未知键拒收；`--option-sequences off`（缺省）时
 * `intent.script` 按未知键拒收（与 author 路径同口径）。所有 validateGamePlan
 * 调用点（one-shot / harness / patch 合并 / portfolio 逐层）统一走这里。
 */
function validateWithSequence(
  plan: GamePlanV1,
  ctx: PlanValidationContext,
  sequenceFields: SequenceFieldsMode,
  optionSequences: OptionSequencesMode,
  evolutionV3 = false,
  v4General = false,
): PlanValidationResult {
  if (evolutionV3 && String(plan.version) !== "GamePlanV2") {
    return { ok: false, warnings: [], issues: [{ path: "version", repairable: false, message: "V3 requires GamePlanV2" }] }
  }
  const validation = validateGamePlan(plan, ctx, {
    ...(evolutionV3 ? { intentsRequireV2: true, strictV2IntentGuards: true } : {}),
    sequenceFields: sequenceFields === "on",
    // P1：off（缺省）⇒ `intent.script` 按未知键拒收（#21），on ⇒ 放行含脚本的树
    optionSequences: optionSequences === "on",
  })
  if (!v4General || !validation.ok) return validation
  const issues = v4StageGateIssues(plan, true).map(i => ({ ...i, repairable: false }))
  return issues.length ? { ...validation, ok: false, issues } : validation
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T
  } catch {
    return null
  }
}

interface ReflectResult {
  basePlanId?: string
  predictionPostmortem?: string
  ruleVerdicts?: Array<{ ruleRef?: string; verdict?: string; justification?: string; falsifiableClaim?: string | null }>
  revisedPlan?: GamePlanV1
  revisedPredictions?: GamePlanV1["predictions"]
  /** 由 harness 按实际范围生成；模型不需要为未涉及规则伪造 keep */
  reviewCoverage?: ReturnType<typeof scopedReviewCoverage>
  /** patch 模式下全量稿覆盖已合并 patch 的显式确认（存在累计 patch 时缺省会被打回一次） */
  overwritePatches?: boolean
  /**
   * `--route-audit on` 的 portfolio 目标层（`"general"` / `"single:<label>"`）。
   * 只在 full_reauthor 分支被消费（校验 branch 与 targetLayer 的一致性）；非 portfolio
   * 或其它分支给该键会被拒。**不进计划内容**（它只是本稿的意图声明）。
   */
  targetLayer?: string
}

export interface ReflectCandidate {
  result: ReflectResult
  revised: GamePlanV1
  /** 劝告性警告（ruleRef 不在原计划等；不阻断验收，与 one-shot 口径一致） */
  warnings: string[]
  /** portfolio 模式：合并后的分层工作计划（general + singles；legacy 缺省） */
  workingPortfolio?: WorkingPortfolio
}

/**
 * 从 base plan 收集**回放/零命中侧的声明键集**（global + phases + opening；拼键统一走 rule-key.ts）。
 *
 * 方案 B P1（附录 B-3 切分点，§5.4）：必须走 `collectReplayDeclaredRuleKeys`（= 排除脚本步键
 * `intent:<id>:script:<k>`）。理由：静态回放没有候选列表 ⇒ 脚本游标不可静态重推 ⇒ 每个脚本步
 * 都会读成 `hits=0 / thenMiss=0` 的"死脚本"假信号，把模型引向删脚本（§6.3 第 4 条的反条款）。
 * trace / verdict 白名单侧（`cli/agent-loop.ts` 的 `valid.add`）**保持** `collectRuleKeys`
 * （含脚本键），两侧刻意分用两个函数。
 */
function collectRuleRefs(plan: GamePlanV1): Set<string> {
  return collectReplayDeclaredRuleKeys(plan)
}

/**
 * 合并产物收尾（one-shot 修复循环 / harness draft / patch 合并共用）：
 *  系统字段接管 → auto-repair 死规则 → sampling → 谱系 + planId。
 *
 * 谱系口径（2026-10-26，ANALYSIS D10；单一实现 = plan-lineage.ts）：
 * - `lineage` 给定时按它写：`publishedPlan` = **上一代已发布计划**（装载自文件的层树），
 *   `workingTreePlanId` = 本次定稿所依据的**直接工作树**。于是 `parentPlanId` 恒指上代
 *   文件，只有"定稿前还经过了无文件的中间工作树"时才写 `derivedFromPlanId`；
 * - 缺省（one-shot 等无中间树路径）= `{ publishedPlan: basePlan }`：`parentPlanId = basePlan.planId`、
 *   不写 derivedFrom（与旧行为逐字段一致）；
 * - 零内容修订 / legacy 自指归一 / 未触及层不重写，全部由 plan-lineage.ts 决定。
 */
function finalizeMerged(
  raw: GamePlanV1,
  basePlan: GamePlanV1,
  args: ReflectArgs,
  validCtx: PlanValidationContext,
  predictionsOverride?: GamePlanV1["predictions"],
  lineage?: PlanLineageAnchor,
): { plan: GamePlanV1; dropped: string[] } {
  const keepRaw = args.reflectStrictValidation || args.v4Stage1Patch
  const candidate = keepRaw ? structuredClone(raw) : normalizePlanNumericFields(raw)
  if (predictionsOverride) candidate.predictions = predictionsOverride
  candidate.createdAt = new Date().toISOString()
  // 授权边界（纵深防御）：context 永远接管自原计划——即便上游解析漏了越界键也写不进来
  candidate.context = basePlan.context
  const repaired = keepRaw ? { plan: candidate, dropped: [] } : autoRepairPlan(candidate, validCtx)
  // 采样元数据（唯一写入点；键集见 game-plan-v1.ts 的 planSamplingMetaOf）。CG-L5-06/L5-07：
  // 上限与出处、实际模型名、流式开关（stream 恒写）一并自证。`sampling` 不进 planId（H12）。
  repaired.plan.sampling = planSamplingMetaOf({ ...args, model: args.model ?? process.env.OPENAI_MODEL })
  // 谱系 + 内容寻址 planId（同一入口：先按内容算 planId，再按「上代 vs 直接工作树」写字段；
  // 两者都不进哈希 ⇒ 写谱系不改 planId）。旧口径在这里硬写 `parentPlanId = basePlan.planId`，
  // portfolio 路径的 basePlan 是**工作树**，于是父链落在无文件的中间树上（D10）。
  applyReflectLineage(repaired.plan, lineage ?? { publishedPlan: basePlan })
  return repaired
}

function validCtxOf(plan: GamePlanV1): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const opp = plan.context.opponent
  const opponentDeck = opp.kind === "mirror" ? deck
    : opp.kind === "known_deck" ? DEFAULT_ASSETS_MANAGER.decode(opp.deckCode)
    : undefined
  return { deck, opponentDeck }
}

/**
 * ③ 弃牌自相残杀留痕（2026-10-10，落盘前检查点）：逐树跑 `checkDiscardBurn`（判据内核
 * 与 ⑨b advisory **同源**）；命中 ⇒ `sampling.discardBurnRisk` + 中文警告行 + 明细行，
 * 未命中 ⇒ **原树返回**（零行为差、零新键）。
 *
 * 触发面 = 本函数只在**落盘前**调用（agentic 单树 / portfolio 逐层 / one-shot 单树与
 * portfolio）：回注（`shouldFeedBackDiscardBurn`）已在 `check` 回调里做过，走到这里就
 * 意味着「预算用尽或已无下一次尝试，按现状落盘」——此时产物必须自证风险（只留 console
 * 会在下游档案里丢失）。`sampling` 不进内容寻址 ⇒ 不改 planId。
 */
function markDiscardBurnRisk(plan: GamePlanV1, lintCtx: PlanLintContext): GamePlanV1 {
  const burn = checkDiscardBurn(plan, lintCtx)
  if (burn.defIds.length === 0) return plan
  console.warn(discardBurnRiskWarningLine(burn.defIds))
  for (const issue of burn.issues.slice(0, 5)) console.warn(`  - ${issue}`)
  return markDiscardBurnRiskPlan(plan, burn.defIds)
}

/** portfolio 形态的逐层留痕（判据/留痕同单树；逐层各自判定，不跨层并集——干净层不背假账） */
function markDiscardBurnRiskPortfolio(working: WorkingPortfolio, lintCtx: PlanLintContext): WorkingPortfolio {
  return {
    general: markDiscardBurnRisk(working.general, lintCtx),
    singles: working.singles.map((s) => ({ ...s, plan: markDiscardBurnRisk(s.plan, lintCtx) })),
    ...(working.generalRoutes !== undefined ? { generalRoutes: working.generalRoutes } : {}),
  }
}

/**
 * 修订计划制备（one-shot 修复循环与 harness 校验回调共用）。
 * 返回 null 表示 revisedPlan 缺失/非对象。
 */
function prepareRevised(
  result: ReflectResult,
  basePlan: GamePlanV1,
  args: ReflectArgs,
  validCtx: PlanValidationContext,
  lineage?: PlanLineageAnchor,
): { revised: GamePlanV1; dropped: string[] } | null {
  if (!result.revisedPlan || typeof result.revisedPlan !== "object" || Array.isArray(result.revisedPlan)) {
    return null
  }
  const repaired = finalizeMerged(result.revisedPlan, basePlan, args, validCtx, result.revisedPredictions, lineage)
  return { revised: repaired.plan, dropped: repaired.dropped }
}

/**
 * 劝告性检查（调用侧薄壳，判据纯函数在 `agent-loop.ts` 的 `verdictRuleRefWarnings`）：
 * ruleVerdicts 的 ruleRef 必须存在于 basePlan（封闭集合，设计文档 §6）；
 * patch 模式放行合成 ref（add:* / fallback）。
 * portfolio 模式（portfolio 参数非空）：合法键 = 各层树按层展开的并集
 * （general 层无前缀→general:*，singles 带 single:<label>: 前缀）。
 *
 * 链级 ref（`chain:turn:<name>` / `chain:game:<name>`，2026-09-15 第六轮 item ①）：
 * 合法集合 = **当前工作树**（`current`，patch 合并后）经 probeSequenceChains 解得到的
 * 旗标键并集——patch 会新增/删除链，故必须按工作树而非初始树判定；解不到走同一
 * warnings 通道（不阻断验收）。闭集仍按初始计划（`basePlan` / `portfolio`）。
 */
function ruleRefWarnings(
  result: ReflectResult,
  basePlan: GamePlanV1,
  patchMode: boolean,
  portfolio?: ResolvedPortfolio,
  current?: { general: GamePlanV1; singles: readonly { label: string; plan: GamePlanV1 }[] },
  evolutionV3 = false,
): string[] {
  const currentSingleOf = (label: string): GamePlanV1 | undefined =>
    current?.singles.find((s) => s.label === label)?.plan
  const scopes: VerdictRuleRefScope[] = portfolio
    ? [
        { basePlan: portfolio.general, currentPlan: current?.general ?? portfolio.general, layer: { kind: "general" } },
        ...portfolio.singles.map((s): VerdictRuleRefScope => ({
          basePlan: s.plan,
          currentPlan: currentSingleOf(s.label) ?? s.plan,
          layer: { kind: "single", label: s.label },
        })),
      ]
    : [{ basePlan, currentPlan: current?.general ?? basePlan }]
  return verdictRuleRefWarnings(result.ruleVerdicts, { scopes, patchMode, evolutionV3, isSyntheticRef: isSyntheticPatchRef })
}

/** run 目录分组（交叉对手证据包）：label = 目录 basename */
interface RunGroup {
  dir: string
  label: string
  plan: GamePlanV1
  summary: Record<string, unknown>
  /** engine-only / oracle-lite 恒 null（eval 读取门控；oracle-lite 走聚合段） */
  evalSummary: Record<string, unknown> | null
  opponentNote: string
}

/**
 * L1-FIX1（2026-10-10）：本组 **budget 归因**读数的取数（`perRuleThenMissBudget`，口径与判据见
 * trace.ts 的 PlanTraceEntry.thenMissBudget）。
 *
 * 取数纪律（与其它 thenMiss 子集同形，但**多一条 trace 回落腿**）：summary.json 有
 * `perRuleThenMissBudget` 映射 ⇒ 直接用（未来批跑的聚合）；**缺该映射 ⇒ 回落逐局 trace** 现场
 * 汇总。回落腿是**必需**的：`plan:batch` 的 summary 聚合目前不含本键（batch-runner 属他人改动
 * 域），没有它则本读数在任何既有产物上都恒为空 ⇒ 整个修复在反思侧不可见。
 *
 * 任何 IO / 解析异常 ⇒ 返回 undefined（该组不落该行，行为与改动前**逐字节一致**；本读数是
 * 增量叠加读数，绝不因取数失败而中断反思）。
 * 返回 `{}` = 本组确实没有 budget 归因（含义与 undefined 在渲染上等价，都不落行）。
 */
async function thenMissBudgetByRuleOf(
  dir: string,
  side: 0 | 1,
  summary: Record<string, unknown>,
): Promise<Record<string, number> | undefined> {
  const fromSummary = summary.perRuleThenMissBudget
  if (fromSummary !== null && typeof fromSummary === "object") {
    return fromSummary as Record<string, number>
  }
  try {
    const byRule: Record<string, number> = {}
    for (const game of await listGameDirs(dir)) {
      let raw: string
      try {
        raw = await readFile(join(dir, game, traceFileNameOf(side)), "utf-8")
      } catch {
        continue // 缺该局 trace：按局跳过（与 chain-stats 的读数口径一致，不静默当零以外的推断）
      }
      const trace = JSON.parse(raw) as { entries?: Array<{ thenMissBudget?: string[] }> }
      for (const e of trace.entries ?? []) {
        for (const key of e.thenMissBudget ?? []) byRule[key] = (byRule[key] ?? 0) + 1
      }
    }
    return byRule
  } catch {
    return undefined
  }
}

/** 对手组标注：尽量解码对手牌表角色名（对侧计划 > context.opponent > 镜像兜底） */
async function opponentNoteOf(dir: string, side: 0 | 1, plan: GamePlanV1): Promise<string> {
  const charsOf = (code: string): string | null => {
    try {
      const d = DEFAULT_ASSETS_MANAGER.decode(code)
      return d.characters.map((c) => DEFAULT_ASSETS_MANAGER.getNameSync(c) ?? String(c)).join("/")
    } catch {
      return null
    }
  }
  const oppPlan = await readJson<GamePlanV1>(join(dir, `plan.side${side === 0 ? 1 : 0}.json`))
  if (oppPlan) {
    const chars = charsOf(oppPlan.context.deckCode)
    if (chars) return `(opponent plan ${oppPlan.planId}: ${chars})`
  }
  const opp = plan.context.opponent
  if (opp.kind === "mirror") return "(mirror)"
  if (opp.kind === "known_deck") {
    const chars = charsOf(opp.deckCode)
    if (chars) return `(opponent deck ${chars})`
  }
  return ""
}

/** portfolio 回放的聚合 fallback 率（totalFallback / totalPoints；空语料为 0） */
function portfolioFallbackRate(r: PortfolioReplayResult): number {
  return r.totalPoints > 0 ? r.totalFallback / r.totalPoints : 0
}

/** 卡面校核段（进首轮 user 消息；不占模块预算、不落模块 kind） */
function formatCardFaceSection(lines: readonly string[], version: string): string {
  const header = `# Card-face checks (pure mechanical static comparison; source: @gi-tcg/data source fact table, local static scan, no network; version ${version})`
  if (lines.length === 0) {
    return `${header}\n\nNo cost / HP-cap / base-damage inconsistencies found.`
  }
  const shown = lines.slice(0, 20)
  const omitted = lines.length - shown.length
  return [
    header,
    "",
    ...shown.map((l) => `- ${l}`),
    ...(omitted > 0 ? [`- …${omitted} more findings of the same kind omitted by the line limit`] : []),
    "",
    "Note: a dice gate below the card cost means the rule's then cannot fire when the dice just meet the gate (suspected cost mistake); above the cost it may be a mistake or dice reserved for follow-up actions (heuristic). Dynamic damage, reaction-bonus arithmetic and effect semantics are out of scope. Gates written against a cost modified by an on-board source (hand attachments 202/206, or a deduct effect from a support or status named in the rule's own when) are downgraded to informational findings, not cost mistakes.",
  ].join("\n")
}

/** 锚点断言旁档路径（author 产物 <out>.anchor-assertions.json 随主计划归档到 run 目录） */
function anchorSidecarPath(dir: string, side: 0 | 1): string {
  return join(dir, `plan.side${side}.anchor-assertions.json`)
}

const ANCHOR_STATUS_LABELS: Record<string, string> = { ok: "ok", issue: "issue", unchecked: "unchecked" }

function anchorStatusLabel(status: string): string {
  return ANCHOR_STATUS_LABELS[status] ?? status
}

/**
 * 逐条断言的单行描述。2026-09-19 A 组增渲染：`skillDefId`（P5 精确变体）、`killsHp`
 * （P9 斩杀线）、三腿状态（P7；旧旁档无 `legs` ⇒ 不渲染任何新片段）与受控 prereq 的
 * 核对读数（P3：反应名 / 所需附着 / 期望加成 / 可达性）。**旧旁档渲染逐字节不变**。
 */
function describeKillMathAssertion(a: AnchorKillMathAssertion): string {
  const parts: string[] = []
  if (a.characterDefId !== null) parts.push(`character ${a.characterDefId}`)
  if (a.source !== null) parts.push(`"${a.source}"`)
  parts.push(a.damage !== null ? `damage=${a.damage}` : "damage missing")
  if (a.skillType !== null) parts.push(`skillType=${a.skillType}`)
  if (a.skillDefId !== undefined && a.skillDefId !== null) parts.push(`skillDefId=${a.skillDefId}`)
  if (a.killsHp !== undefined && a.killsHp !== null) parts.push(`killsHp=${a.killsHp}`)
  if (a.costAssertion !== null) parts.push(`costAssertion="${a.costAssertion}"`)
  if (a.reactionPrereq !== null) parts.push(`reaction prerequisite "${a.reactionPrereq}"`)
  if (a.legs !== undefined) parts.push(`legs[cost=${a.legs.cost} damage=${a.legs.damage} prereq=${a.legs.prereq}]`)
  if (a.prereq !== undefined) {
    const bits: string[] = [a.prereq.controlled ? `controlled ${a.prereq.reaction ?? "family"}` : "free text"]
    if (a.prereq.auraOnTarget !== null) bits.push(`needs ${a.prereq.auraOnTarget} aura`)
    if (a.prereq.expectedBonus !== null) bits.push(`expected +${a.prereq.expectedBonus}/instance`)
    // 生成实测（2026-09-19 二轮）新增两段：declared 与推导值不同时点名声明值，
    // 反应可达上界高于推导值时点名上界——两档判据（issue / warning）自解释，
    // 旧旁档无 bonusUpperBound（undefined）⇒ 不渲染任何新片段。
    if (a.prereq.bonusPerInstance !== null && a.prereq.bonusPerInstance !== a.prereq.expectedBonus) {
      bits.push(`declared +${a.prereq.bonusPerInstance}/instance`)
    }
    if (a.prereq.bonusUpperBound !== undefined && a.prereq.bonusUpperBound !== null && a.prereq.bonusUpperBound !== a.prereq.expectedBonus) {
      bits.push(`reaction max +${a.prereq.bonusUpperBound}/instance`)
    }
    if (a.prereq.reachable === false) bits.push("no aura source in own deck")
    parts.push(`prereq check: ${bits.join("; ")}`)
  }
  // 第二波（P1/P2/P8）增量渲染：旧旁档无这些键 ⇒ 不渲染任何新片段（逐字节不变）
  if (a.damageBreakdown !== undefined) {
    const b = a.damageBreakdown
    const bits: string[] = [`base ${b.base ?? "?"}`, `instances ${b.instances ?? "?"}`]
    if (b.reaction !== null) {
      bits.push(`reaction ${b.reaction.reaction ?? "family"} +${b.reaction.bonusPerInstance ?? b.reaction.expectedBonus ?? 0}/instance`)
    }
    for (const s of b.sources) {
      bits.push(`${s.source} ${s.defId} +${s.bonusPerInstance}/instance${s.generatedBy !== undefined && s.generatedBy !== null ? ` (generated by ${s.generatedBy})` : ""}`)
    }
    if (b.total !== null) bits.push(`total ${b.total}`)
    if (b.range !== null && b.range.min !== b.range.max) bits.push(`reachable ${b.range.min}…${b.range.max}`)
    parts.push(`breakdown: ${bits.join("; ")}`)
  }
  if (a.damageRange !== undefined) parts.push(`damageRange [${a.damageRange.min}, ${a.damageRange.max}]`)
  if (a.damageScope !== undefined && a.damageScope !== "thisAction") parts.push(`damageScope=${a.damageScope}`)
  if (a.preparedFollowUp !== undefined) {
    parts.push(`preparedFollowUp #${a.preparedFollowUp.skillDefId}${a.preparedFollowUp.damage !== null ? ` damage=${a.preparedFollowUp.damage}` : ""}`)
  }
  return parts.join(" ")
}

function describeComboLineAssertion(a: AnchorComboLineAssertion): string {
  const parts = [`"${a.name}"`, `requiredCardDefIds=[${a.requiredCardDefIds.join(", ")}]`]
  if (a.earliestRound !== null) parts.push(`earliest round ${a.earliestRound}`)
  if (a.diceNeeded !== null) parts.push(`diceNeeded="${a.diceNeeded}"`)
  // 第二波（P4）增量渲染：旧旁档无这些键 ⇒ 不渲染任何新片段
  if (a.diceCost !== undefined && a.diceCost !== null) parts.push(`diceCost="${a.diceCost}"`)
  if (a.energyNeeded !== undefined && a.energyNeeded !== null) parts.push(`energyNeeded=${a.energyNeeded}`)
  if (a.steps !== undefined && a.steps.length > 0) {
    const steps = a.steps.map((s) => `${s.action}${s.cardDefId !== null ? ` card ${s.cardDefId}` : ""}${s.skillDefId !== null ? ` skill ${s.skillDefId}` : ""}${s.discountSourceDefIds.length > 0 ? ` (discount ${s.discountSourceDefIds.join("/")})` : ""}`)
    parts.push(`steps[${steps.join(" → ")}]`)
  }
  return parts.join(" ")
}

/** 断言 × author 时检查 × 当前版本重算（逐条一行） */
function anchorAssertionLines(
  sidecar: AnchorAssertionsSidecar,
  recomputed: AnchorCheckResult,
  prefix: string,
): { lines: string[]; unchecked: string[]; warnings: string[] } {
  const line = (storedStatus: string, now: { status: string; detail: string } | undefined): string => {
    const nowText = now === undefined
      ? "missing"
      : `${anchorStatusLabel(now.status)}${now.detail !== "" ? `: ${now.detail}` : ""}`
    return `at author time ${anchorStatusLabel(storedStatus)}; recomputed at current version ${nowText}`
  }
  const lines: string[] = []
  sidecar.killMath.forEach((stored, i) => {
    lines.push(`${prefix}killMath[${i}] ${describeKillMathAssertion(stored)} —— ${line(stored.status, recomputed.killMath[i])}`)
  })
  sidecar.comboLines.forEach((stored, i) => {
    lines.push(`${prefix}comboLines[${i}] ${describeComboLineAssertion(stored)} —— ${line(stored.status, recomputed.comboLines[i])}`)
  })
  return {
    lines,
    unchecked: recomputed.unchecked.map((u) => `${prefix}${u}`),
    // P5/P3 非阻断警告（覆盖度 / source 对名 / 反应不可达）：与 unchecked 同通道展示
    warnings: recomputed.warnings.map((w) => `${prefix}${w.path}: ${w.message}`),
  }
}

/** 锚点断言校核段（进首轮 user 消息；与卡面校核同通道，不占模块预算） */
function formatAnchorAssertionsSection(
  lines: readonly string[],
  unchecked: readonly string[],
  warnings: readonly string[],
  meta: { authorVersion: string | undefined; version: string },
): string {
  const header = `# Anchor assertion checks (author anchor numeric assertions × current-version card-face ground truth recomputation; sources: author anchor sidecar + @gi-tcg/data source fact table; author version ${meta.authorVersion ?? "unpinned"} / current version ${meta.version})`
  const shown = lines.slice(0, 20)
  const omitted = lines.length - shown.length
  const shownUnchecked = unchecked.slice(0, 8)
  const omittedUnchecked = unchecked.length - shownUnchecked.length
  const shownWarnings = warnings.slice(0, 6)
  const omittedWarnings = warnings.length - shownWarnings.length
  return [
    header,
    "",
    ...(shown.length > 0 ? shown.map((l) => `- ${l}`) : ["- (the sidecar has no killMath/comboLines assertion entries)"]),
    ...(omitted > 0 ? [`- …${omitted} more assertions omitted by the line limit`] : []),
    ...(shownUnchecked.length > 0
      ? ["", `Unchecked (current-version recomputation; ${unchecked.length} total):`, ...shownUnchecked.map((u) => `  - ${u}`), ...(omittedUnchecked > 0 ? [`  - …${omittedUnchecked} more omitted`] : [])]
      : []),
    ...(shownWarnings.length > 0
      ? ["", `Warnings (non-blocking coverage / naming / reaction-reachability readouts; ${warnings.length} total):`, ...shownWarnings.map((w) => `  - ${w}`), ...(omittedWarnings > 0 ? [`  - …${omittedWarnings} more omitted`] : [])]
      : []),
    "",
    "Note: costAssertion is compared against the skill's card-face cost in the deck-detail cost format (e.g. \"3electro+2energy\"): dice total / energy / element composition; damage is compared against the skill's literal base damage + 2 (reaction/buff allowance) and anything above it is flagged for review; damage must be a positive JSON number, and `killsHp` (if written) must not exceed it. Only a **controlled** `reactionPrereq` object (reaction name from the game vocabulary + per-instance bonus + aura reachability) exempts an over-allowance total as unchecked — free text does not. Coverage gaps (a character's elemental skill / burst missing from killMath), `source` names that do not match the card-face skill name, and reactions whose required aura no deck card can apply are reported as warnings. Dynamic damage and effect semantics are out of scope. These assertions produce no engine-side mechanical signal (thenMiss/fallback cannot see them), so check them first when revising. The \"live match\" leg is a v1 extension point (perRuleHits on kills rules already implies a kill count).",
  ].join("\n")
}

/**
 * 逐组读锚点断言旁档并按当前版本（planVersion）重算——纯机械、无 LLM。
 * portfolio 模式不适用（锚点树为单树产物，分层 portfolio 无锚点旁档）。
 */
async function buildAnchorAssertionsSection(
  groups: readonly RunGroup[],
  side: 0 | 1,
  plan: GamePlanV1,
  table: CardFaceTable,
  version: string,
): Promise<string> {
  const loaded: Array<{ label: string; sidecar: AnchorAssertionsSidecar }> = []
  for (const g of groups) {
    const sidecar = await readJson<AnchorAssertionsSidecar>(anchorSidecarPath(g.dir, side))
    if (sidecar) loaded.push({ label: g.label, sidecar })
  }
  if (loaded.length === 0) {
    return plan.sampling?.anchor === true
      ? `# Anchor assertion checks\n\nNo anchor-assertion sidecar (this plan was authored with --anchor, but the run directory did not archive plan.side${side}.anchor-assertions.json — old artifact or missing sidecar; anchor numeric assertions cannot be checked this time).`
      : ""
  }
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const lines: string[] = []
  const unchecked: string[] = []
  const warnings: string[] = []
  let authorVersion: string | undefined
  for (const { label, sidecar } of loaded) {
    const recomputed = checkAnchorAssertions(sidecar, deck, table)
    if (authorVersion === undefined) authorVersion = sidecar.gameVersion
    const prefix = groups.length > 1 ? `[${label}] ` : ""
    const r = anchorAssertionLines(sidecar, recomputed, prefix)
    lines.push(...r.lines)
    unchecked.push(...r.unchecked)
    warnings.push(...r.warnings)
  }
  return formatAnchorAssertionsSection(lines, unchecked, warnings, { authorVersion, version })
}

// ── 替代路线参考（--candidates 旁档；reflect 换轴素材）──────────────────────

/** alternates 旁档路径（author 产物 <out>.alternates.json 随主计划归档到 run 目录） */
function alternatesSidecarPath(dir: string, side: 0 | 1): string {
  return join(dir, `plan.side${side}.alternates.json`)
}

interface LoadedAlternates {
  /** 旁档来源组 label（多对手组时标注） */
  groupLabel: string
  sidecar: PlanAlternatesSidecar
}

/** 逐组读 alternates 旁档；取首个命中，多组候选集不一致时告警并以首个为准 */
async function loadAlternatesForRun(groups: readonly RunGroup[], side: 0 | 1): Promise<LoadedAlternates | null> {
  let found: LoadedAlternates | null = null
  for (const g of groups) {
    const sidecar = await readJson<PlanAlternatesSidecar>(alternatesSidecarPath(g.dir, side))
    if (sidecar === null || !Array.isArray(sidecar.candidates)) continue
    if (found === null) {
      found = { groupLabel: g.label, sidecar }
      continue
    }
    const a = found.sidecar.candidates.map((c) => `${c.index}:${c.plan?.planId}`).join(",")
    const b = sidecar.candidates.map((c) => `${c.index}:${c.plan?.planId}`).join(",")
    if (a !== b || found.sidecar.chosenIndex !== sidecar.chosenIndex) {
      console.warn(`[alternates] 组 ${g.label} 的候选集与 ${found.groupLabel} 不一致——换轴以 ${found.groupLabel} 为准`)
    }
  }
  return found
}

/** 替代路线参考段（进首轮 user 消息；只给形状摘要与评审短评，不注入整棵树） */
function formatAlternatesSection(loaded: LoadedAlternates, multi: boolean): string {
  const { sidecar } = loaded
  const header = `# Alternative routes (r0 multi-candidate artifacts${multi ? `; source group ${loaded.groupLabel}` : ""})`
  const lines = sidecar.candidates.map((c) => {
    const chosen = c.index === sidecar.chosenIndex ? " | **adopted in this run**" : ""
    const note = c.reviewNote !== "" ? ` | review: ${c.reviewNote}` : ""
    const adopted = c.adoptedUnits.length > 0 ? ` | grafted: ${c.adoptedUnits.join("+")}` : ""
    return `- candidate ${c.index} | archetype=${c.archetype}${chosen}${note}${adopted}\n  ${planShapeSummary(c.plan)}`
  })
  return [
    header,
    "",
    ...lines,
    "",
    `Note: candidate ${sidecar.chosenIndex} is the source of the current plan; the other candidates are only referenceable at the route level. Switching routes must go through the \`switch_route\` command, which performs **unit-level grafting** (opening / fallback / rules / phase:<phaseId> / intent:<intentId>; at most 2 units per call and 2 per run) and is only available in \`--patch\` harness mode; a graft is re-checked by validate + static lint + static replay and must state a falsifiableClaim that the ablation pipeline can verify.`,
  ].join("\n")
}

/**
 * 失败路径的清理回报行（P2-4；落盘闸结论 → stderr）。文案与 author 侧
 * `failWithoutArtifacts` 同口径：删了什么 / 删失败告警 / 因是输入而保留的告警。
 */
function reportLandingCleanup(landing: PlanLandingResult): void {
  for (const p of landing.removedPaths) {
    console.error(`  已删除该路径上遗留的 plan 产物（非本次产出，勿采信）：${p}`)
  }
  for (const e of landing.removeErrors) {
    console.error(`  ⚠️ 清理遗留产物失败（${e.path}：${e.message}）：该路径上可能存在非本次产物，勿采信`)
  }
  for (const p of landing.keptInputPaths) {
    console.error(`  ⚠️ ${p} 同时是本 run 的输入（manifest 引用），按输入保留未清理：该文件存在不代表本次成功`)
  }
}

/**
 * one-shot（`--turns 1`）路径的产物清单（P2-4）：成功写出清单与失败清理清单**同源**。
 * - legacy 单文件：`<out>` 一条；
 * - portfolio 目录：逐层 `plans/general.<tag>.json` + `plans/single.<label>.<tag>.json`
 *   （`portfolio.json` 不在清单内——它是本 run 的输入 manifest）；
 * - `working === null` = 失败路径（只算路径，不产出内容）。
 */
function oneShotProducts(opts: {
  working: WorkingPortfolio | null
  portfolio: ResolvedPortfolio | null
  out: string
  tag: string | null
  portfolioPath: string | undefined
}): LandingProduct[] {
  if (opts.portfolio === null) {
    return [{ path: opts.out, ...(opts.working !== null ? { plan: opts.working.general } : {}) }]
  }
  if (opts.tag === null || opts.portfolioPath === undefined) {
    throw new Error("内部错误：portfolio 模式缺产物 tag 或 manifest 路径（产物路径不可解析）")
  }
  return portfolioPlanProducts({
    outDir: opts.out,
    tag: opts.tag,
    singleLabels: opts.portfolio.singles.map((s) => s.label),
    working: opts.working,
    inputPlanPaths: portfolioInputPlanPaths(opts.portfolioPath, opts.portfolio.manifest),
  })
}

async function main() {
  loadDotEnvFallback()
  const args = parseArgs()
  const v3 = args.evolutionV3 ? { evolutionV3: true } : {}
  const crossLayerV3 = args.evolutionV3
    ? { evolutionV3: true, ...(args.v3DefaultOpener ? { allowSingleDefaultOpener: true } : {}) }
    : {}
  let metricReportEvidence: LoadedMetricReportEvidence | null = null
  let metricReportSection = ""
  let telemetryGames: TemporalTelemetryGame[] = []
  let telemetryPushSection = ""
  let roundEconomySection = ""
  if (args.metricReportPath !== undefined) {
    try {
      metricReportEvidence = await loadMetricReportEvidenceForReflect({
        reportPath: args.metricReportPath,
        ...(args.metricRecordsPath !== undefined ? { recordsPath: args.metricRecordsPath } : {}),
      })
    } catch (e) {
      console.error(`[metric-report] 拒绝装载冻结指标报告：${e instanceof Error ? e.message : String(e)}`)
      process.exit(1)
    }
    metricReportSection = formatMetricReportReflectSection(metricReportEvidence)
    console.log(
      `[metric-report] 注入冻结指标报告段（metricSetId=${metricReportEvidence.report.metricSetId}，`
      + `seedUse=${metricReportEvidence.report.data.seedUse}，phase=${metricReportEvidence.report.data.phase}，`
      + `metrics=${metricReportEvidence.report.metrics.length}，`
      + `slices=${metricReportEvidence.sidecarMeta.sliceCount}，${metricReportSection.length} 字符）`,
    )
  }
  if (args.replaySearch || args.reflectTwoStage || args.digestMode === "stratified_coherent") {
    const { runReflectStages } = await import("./reflect-stage-driver.js")
    await runReflectStages(args)
    return
  }
  const engineOnly = args.evidence === "engine-only"
  // L1-4 解决方案 3：oracle-lite = 只读聚合读数（逐点明细一律不读；逐点面渲染 ≡ engine-only）
  const oracleLite = args.evidence === "oracle-lite"
  // 下游只认两值的组件（modules / plan-replay）的逐点口径：oracle-lite → engine-only
  // （翻译点唯一，见 evidence-extract.ts 的 downstreamPointwiseMode 注释）
  const pointwiseEvidence = downstreamPointwiseMode(args.evidence)

  // ── 载入各 run 目录（泄漏断言按 evidence 模式分支：不允许依赖"文件恰好不存在"的隐式卫生）──
  const groups: RunGroup[] = []
  for (const dir of args.runDirs) {
    const hygiene = await checkEvidenceHygiene(dir, args.evidence)
    if (hygiene.kind === "leak") {
      console.error(`--evidence engine-only 泄漏断言失败：${dir} 内存在 oracle 回算产物（${hygiene.artifacts.length} 个）：`)
      for (const l of hygiene.artifacts.slice(0, 10)) console.error(`  ${l}`)
      console.error("先移除这些文件（或换干净 run 目录）再反思——reflect 必须物理不可见 oracle 产物。")
      process.exitCode = 1
      return
    }
    if (hygiene.kind === "aggregate-ok" && hygiene.detailArtifacts.length > 0) {
      // oracle-lite：逐点明细**存在但不读**。审计一行（不 fail-fast 的理由见文件头注 ③）。
      console.log(`[oracle-lite] ${dir}：逐点 eval 明细 ${hygiene.detailArtifacts.length} 个存在但本臂一律不读（可读面 = plan_eval_summary* 聚合；泄漏面 = 逐点）`)
    }
    const planPath = join(dir, `plan.side${args.side}.json`)
    const gPlan = await readJson<GamePlanV1>(planPath)
    if (!gPlan) {
      console.error(`找不到计划文件：${planPath}`)
      process.exitCode = 1
      return
    }
    // 批跑 summary 与 oracle 汇总都按侧读取（修复后的批跑按计划聚合：side0 →
    // summary.json / plan_eval_summary.json，side1 → summary.side1.json /
    // plan_eval_summary.side1.json，均为该计划口径，无需胜率反转）
    const summaryName = args.side === 0 ? "summary.json" : "summary.side1.json"
    const summary = await readJson<Record<string, unknown>>(join(dir, summaryName))
    if (!summary) {
      console.error(`找不到本侧批跑 summary：${join(dir, summaryName)}（旧版批跑只有 side0 口径 summary.json——请用修复后的 plan:batch 重跑基线）`)
      process.exitCode = 1
      return
    }
    const evalSuffix = args.evalSuffix ? `.${args.evalSuffix}` : ""
    const evalSummaryName = args.side === 0 ? `plan_eval_summary${evalSuffix}.json` : `plan_eval_summary${evalSuffix}.side1.json`
    // oracle-lite 的 oracle 侧读数走 `# Oracle aggregate readout` 段（evidence-extract），
    // 不走这里 ⇒ 与 engine-only 同样不装载 run 级 eval 汇总（单点读取通道，避免双读）。
    const evalSummary = args.evidence === "oracle" ? await readJson<Record<string, unknown>>(join(dir, evalSummaryName)) : null
    groups.push({ dir, label: basename(dir), plan: gPlan, summary, evalSummary, opponentNote: await opponentNoteOf(dir, args.side, gPlan) })
  }

  // ── WP1：V3 证据审核（只读当代证据池 E_r；判据全在 cli/v3-evidence-input.ts）──────
  // 顺序固定在「run 目录装载完、任何证据段装配之前」：审核不过就一局都不读，避免
  // 「先把 V/H 旁档读进内存再报错」的假隔离。非 V3（evolutionV3 未设）恒跳过 ⇒ 默认
  // 路径零读取、零打印、零行为变化。
  let v3Evidence: V3EvidenceAudit | null = null
  const v3ExtremeGameDirs = new Set<string>()
  if (args.evolutionV3 === true) {
    if (args.seedPoolsPath === undefined || args.round === undefined) {
      // parseArgs 的必填项判据已经拦过；这里保留显式断路，防止后续改动绕过参数面。
      console.error("[v3] 内部错误：V3 证据池配置或代次缺失（应由参数面提前拦截）")
      process.exitCode = 1
      return
    }
    let rawSeedPools: unknown
    try {
      rawSeedPools = JSON.parse(await readFile(args.seedPoolsPath, "utf-8")) as unknown
    } catch (e) {
      console.error(`[v3] 读取 --seed-pools 失败（${args.seedPoolsPath}）：${e instanceof Error ? e.message : String(e)}`)
      process.exitCode = 1
      return
    }
    const resolved = v3EvidencePoolOf(rawSeedPools, args.round)
    if (resolved.pool === null || resolved.config === null) {
      console.error(`[v3] 证据池解析失败（--seed-pools ${args.seedPoolsPath}，--round ${args.round}）：`)
      for (const problem of resolved.errors) console.error(`  - ${problem}`)
      process.exitCode = 1
      return
    }
    v3Evidence = auditV3Evidence({
      pool: resolved.pool,
      deriveVersion: resolved.config.deriveVersion,
      frozenAt: resolved.config.frozenAt,
      groups: groups.map((g) => ({
        label: g.label,
        dir: g.dir,
        summary: g.summary,
        plan: {
          ...(typeof g.plan.planId === "string" ? { planId: g.plan.planId } : {}),
          ...(typeof g.plan.version === "string" ? { version: g.plan.version } : {}),
        },
      })),
    })
    if (!v3Evidence.ok) {
      console.error(
        `[v3] 证据身份审核失败（${resolved.pool.id}，E_${String(resolved.pool.round)}，`
        + `${v3Evidence.errors.length} 项）：以下 run 目录不能用作本轮反思证据`,
      )
      for (const problem of v3Evidence.errors) console.error(`  - ${problem}`)
      console.error("先按 E_r 重新跑证据批（plan:batch 写 seeds + seedPool），再反思——V3 不接受自证身份的证据目录。")
      process.exitCode = 1
      return
    }
    for (const note of v3Evidence.notes) console.log(note)

    // ── WP2：V3 冻结指标生产路径（指标来自 --metric-set 配置 + --metric-ids 子集，不由模型生成）──
    // 判据集中在上面的参数面（V3 必须给 --metric-set）；这里只装配 + fail closed。
    // `--metric-report` / `--metric-records` 在 V3 下**只作核对输入**：loader 会用审核 run
    // 重算报告，再逐字段比对；不一致即 errors 非空 ⇒ 不注入、退出。
    if (args.metricSetPath === undefined) {
      console.error("[v3] 内部错误：V3 指标集缺失（应由参数面提前拦截）")
      process.exitCode = 1
      return
    }
    let suppliedMetricReport: unknown
    if (args.metricReportPath !== undefined) {
      try {
        suppliedMetricReport = JSON.parse(await readFile(args.metricReportPath, "utf-8")) as unknown
      } catch (e) {
        console.error(`[v3] 读取 --metric-report 失败（${args.metricReportPath}）：${e instanceof Error ? e.message : String(e)}`)
        process.exitCode = 1
        return
      }
    }
    const evolution = await loadV3EvolutionEvidence({
      runDirs: groups.map((g) => g.dir),
      side: args.side,
      round: args.round,
      ...(args.seedPoolsPath !== undefined ? { seedPoolsPath: args.seedPoolsPath } : {}),
      metricSetPath: args.metricSetPath,
      ...(args.metricIds !== undefined ? { metricIds: args.metricIds } : {}),
      ...(suppliedMetricReport !== undefined ? { suppliedReport: suppliedMetricReport } : {}),
    })
    for (const warning of evolution.warnings) console.warn(`[v3-metrics warn] ${warning}`)
    if (evolution.errors.length > 0) {
      console.error(`[v3] 冻结指标生产/核对失败（${evolution.errors.length} 项）：V3 不采用自报数值，也不注入未核实报告`)
      for (const problem of evolution.errors) console.error(`  - ${problem}`)
      process.exitCode = 1
      return
    }
    metricReportSection = evolution.promptSection
    for (const slice of evolution.slices) v3ExtremeGameDirs.add(slice.gameDir)
    console.log(
      `[v3-metrics] 重算并注入冻结指标段（metricSetId=${evolution.metricSetId}，pool=${evolution.poolId ?? "(unpooled)"}，`
        + `r=${args.round}，records=${evolution.records.length}，slices=${evolution.slices.length}，`
        + `publicEvents=${evolution.publicEvents.length}，${metricReportSection.length} 字符`
        + `${evolution.suppliedReportCheck !== null ? `；外传报告核对=${evolution.suppliedReportCheck.ok ? "一致" : "不一致"}` : "；无外传报告"})`,
    )

    // ── WP2：外传报告 / 逐局记录在 V3 下**只作核对**，且一律不进提示词 ──────────────
    // 报告：loader 已用本轮审核 run 重算并逐字段比对（不一致 ⇒ `evolution.errors` 非空，
    // 上面已 fail closed）；指标段只取 `evolution.promptSection`（重算结果），外传报告文本与
    // 旧代 extreme slices 的措辞**不进模型**。
    // 逐局记录：旧口径（`auditV3MetricBinding`）只审身份、且把 `(dir,seed,planSide,gameDir)`
    // 认领一次 ⇒ 既比不了数值/plan 身份，又把「同一局的不同指标（一行一指标）」误判成重复。
    // 这里改成与**同一次** loader 调用重算出的 `evolution.records` 做完整多集合比对。
    if (metricReportEvidence !== null) {
      if (metricReportEvidence.recordsPath === null) {
        console.log("[v3] 外传 --metric-report 只做报告级核对（未给 --metric-records）：逐局记录以本轮重算为准")
      } else {
        const supplied = await readSuppliedMetricRecords(metricReportEvidence.recordsPath)
        if (supplied.records === null) {
          console.error(`[v3] 无法核对 --metric-records：${supplied.error ?? "(未知原因)"}——V3 不猜，按失败处理`)
          process.exitCode = 1
          return
        }
        const check = compareV3MetricRecords({ supplied: supplied.records, recomputed: evolution.records })
        if (!check.ok) {
          console.error(
            `[v3] 外传逐局记录与本轮重算不一致（${check.diffs.length} 项；supplied=${check.suppliedCount} 行，`
            + `recomputed=${check.recomputedCount} 行，一致 ${check.matched} 行）：V3 不采用外传读数，`
            + "请用本轮审核 run + 同一冻结指标集重算记录",
          )
          for (const problem of check.diffs) console.error(`  - ${problem}`)
          process.exitCode = 1
          return
        }
        console.log(
          `[v3] 外传逐局记录核对通过：${check.matched}/${check.recomputedCount} 行与重算逐字节一致`
            + `（supplied=${check.suppliedCount}）`,
        )
      }
    }
  }

  // ── portfolio 模式（Phase 3b）：装载 manifest + 逐组 portfolio.side0.json 断言 ──
  let portfolio: ResolvedPortfolio | null = null
  if (args.portfolio) {
    const loaded = await loadPortfolioWithValidation(args.portfolio, args.reflectStrictValidation
      ? { strict: { gameVersion: "v4.0.0", deckCode: groups[0]!.plan.context.deckCode } }
      : undefined)
    portfolio = loaded.portfolio
    for (const w of loaded.warnings) console.warn(`[portfolio warn] ${w}`)
    console.log(`[portfolio] id=${portfolio.portfolioId} general=${portfolio.generalId} singles=[${portfolio.singles.map((s) => `${s.label}:${s.planId}`).join(", ") || "（空）"}]`)
  }
  // L1-4 强度闸的 portfolio 层化形态（②a，2026-10-09 收尾批）：已接线——闸在 finalGate 的
  // **portfolio 分支**逐组 × 逐层跑（general + 本组路由命中的 single），零修订层不测；
  // 口径见 cli/strength-gate.ts 文件头的「portfolio 层化形态」节。
  // 这里不再有「portfolio 未接强度闸」的告警（旧告警已随本批接线删除）。
  // 本侧主计划：portfolio 模式 = manifest 的 general（组内 plan.sideN.json 仍各自读，用于 legacy 断言/告警）
  const plan = portfolio ? portfolio.general : groups[0].plan
  if (args.evolutionV3) {
    if ([plan, ...(portfolio?.singles.map(s => s.plan) ?? [])].some(p => String(p.version) !== "GamePlanV2")) throw new Error("--evolution-v3 requires GamePlanV2 in every evolving layer")
    await reserveV3Output(args.out, portfolio ? "directory" : "file")
  }
  const v4OptIn = args.reflectStats || args.reflectMetrics || args.reflectStrictValidation || args.reflectRepairOnce
  if (v4OptIn) checkReflectV4Inputs(groups, portfolio)

  // 产物 tag（--round N → r<N>，缺省沿用 manifest generalPlan 文件名 tag）。
  // 提前计算：replay-report 文件名（P0-3）在失败路径也要落盘，不能等 finalGate 之后。
  const portfolioTag = portfolio !== null
    ? portfolioTagOf({ round: args.round, portfolioPath: args.portfolio! }, portfolio.manifest)
    : null

  // 版本钉扎（V1）：反思版本 = portfolio 各层共同版本 ?? 计划声明 ?? CURRENT_VERSION；
  // 证据 run 目录的 summary gameVersion 与之断言（旧产物未标注 → warning；错配 → 中断，--force 降级）
  let planVersion: Version
  try {
    planVersion = portfolio?.commonGameVersion ?? resolveDeclaredPlanVersion(plan)
  } catch (e) {
    console.error(`[version] ${e instanceof Error ? e.message : e}`)
    process.exitCode = 1
    return
  }
  {
    const check = checkRunDirVersions(
      groups.map((g) => ({ dir: g.dir, version: (g.summary as { gameVersion?: string }).gameVersion })),
      planVersion,
      { force: args.force },
    )
    for (const w of check.warnings) console.warn(`[version warn] ${w}`)
    if (check.errors.length > 0) {
      for (const e of check.errors) console.error(`[version] ${e}`)
      console.error("run 目录与计划版本错配——请统一版本后重试，或加 --force 放行（降级 warning）。")
      process.exitCode = 1
      return
    }
    console.log(`[version] reflect gameVersion=${planVersion}（静态求值/回放数据按此版本；--force=${args.force}）`)
  }

  // ── 卡面校核（2026-09-08）：一次构建、run 内复用 ──
  // 真值全部来自 @gi-tcg/data 源码事实表（纯本地静态扫描、零网络；费用/HP/基础伤害
  // 同源，含 `.since`/`.until` 版本变体）。校核结果注入首轮 user 消息（不占模块预算）
  // 并进 lint。
  const cardFace = buildCardFaceTable({ gameVersion: planVersion })
  // assets 仅供 harness 模块取数（card_detail/character_detail）——第 4 类校核已不消费资产数据
  const assets = assetsManagerForVersion(planVersion)
  const moduleAssets = process.env.GI_TCG_AUTHOR_ASSETS === "repository" && planVersion === "v4.0.0"
    ? new RepositoryAuthorAssets(planVersion)
    : assets
  // deck 供 then.skill_def_id 存在性校核（decode 为静态映射，零网络）
  //
  // ⑭ 打出时机（2026-10-20）：卡类真值面 = 引擎权威类型（`getData(gv).entities`）。
  // `getData` 无进程内缓存（每次重建整表，实测 ~2ms），故在此惰性记忆化一份——
  // 只在该类真的问价时才付出，且与下方 `ensureGameData` 的懒加载**互不覆盖**（两者
  // 同版本、同来源，各自持有引用不影响语义）。
  let lintGameData: GameData | null = null
  const playTimingKindOf = (defId: number): string | null => {
    lintGameData ??= getData(planVersion)
    return lintGameData.entities.get(defId)?.type ?? null
  }
  const lintCtx: PlanLintContext = {
    cardFace,
    deck: DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode),
    cardKindOf: playTimingKindOf,
  }
  // 压缩提示词 A/B（2026-09-13，④ 项）：off（控制臂）时 fields-lint 第 5 类 repetition
  // 不产出 finding —— 既不进 draft/patch/final 回注（不触发重试），也不进 counters；
  // lint 的纯函数计算（collectPlanPatternStats）保留，随时可离线复算。
  // ⑥ 旗标链（2026-09-15）**不受该门控**：它是序列设施（F1/F2）的探针、非压缩文案，
  // 恒默认产出（要单独静默只有 PlanLintOptions.sequence，v1 无 CLI 旗标接线）。
  const lintOpts: PlanLintOptions = {
    ...(args.evolutionV3 ? { evolutionV3: true } : {}),
    repetition: args.compressionPrompt === "on",
    discardBurnAdvisory: DISCARD_BURN_RETRY_BUDGET > 0,
  }

  const cardFaceLinesOf = (p: GamePlanV1, prefix = ""): string[] =>
    lintPlan(p, lintCtx, lintOpts)
      .filter((f) => f.kind === "card-face" && !f.advisory)
      .map((f) => `${prefix}${f.path} ${f.message}`)
  const cardFaceLines: string[] = portfolio !== null
    ? [
        ...cardFaceLinesOf(portfolio.general),
        ...portfolio.singles.flatMap((s) => cardFaceLinesOf(s.plan, `single:${s.label} `)),
      ]
    : cardFaceLinesOf(plan)

  if (portfolio) {
    // 组断言：全部组必须有 portfolio.side0.json 且 portfolioId 组间相等 + 与 manifest 重算值一致
    const groupArchives = []
    for (const g of groups) {
      const archive = v4OptIn && args.side === 1
        ? await readJson<{ portfolioId?: string }>(join(g.dir, "portfolio.side1.json"))
        : await readPortfolioRunArchive(g.dir)
      if (v4OptIn && archive?.portfolioId !== portfolio.portfolioId) throw new Error(`reflect v4 preflight: ${g.dir} portfolio.side${args.side}.portfolioId: expected parent portfolioId`)
      groupArchives.push({ label: g.label, archive })
    }
    const errors = assertPortfolioGroupIds(groupArchives, portfolio.portfolioId)
    if (errors.length > 0) {
      for (const e of errors) console.error(e)
      process.exitCode = 1
      return
    }
  } else {
    // legacy：维持 planId 断言（旧 roundS 流程逐行不变）
    for (const g of groups.slice(1)) {
      if (g.plan.planId !== plan.planId) {
        console.error(`交叉对手证据包要求同一计划：${groups[0].label} planId=${plan.planId}，但 ${g.label} planId=${g.plan.planId}`)
        process.exitCode = 1
        return
      }
    }
  }

  // Reserve before extracting evidence, resolving modules, or writing any prompt / sidecar.
  if (v4OptIn) await claimReflectOutput(args.out, portfolio !== null)

  // ── 组 → Single 路由判定（D6 素材与 plan_simulate 分层矩阵的组形态）──
  const singleLabelByGroup = new Map<string, string>()
  if (portfolio) {
    for (const g of groups) {
      const label = await resolveGroupSingleLabel(g.dir, args.side, portfolio)
      if (label) singleLabelByGroup.set(g.label, label)
    }
  }

  // ── 逐组证据提取（先于统计文本：engine-only 的 declareEnd 监控要用 digest 计数）──
  const multi = groups.length > 1
  // 多对手合并时全量摘要按组均分行数预算（防 prompt 体量随组数膨胀）
  const fullBatchStats = args.reflectStats ? await reflectStatsSection(groups, args.side) : null
  const digestBudget = args.evolutionV3 === true
    ? Math.max(32, Math.floor(64 / groups.length))
    : Math.max(80, Math.floor(420 / groups.length))
  const evidences = await Promise.all(groups.map((g) => extractDecisionEvidence(g.dir, args.side, {
    evalSuffix: args.evalSuffix,
    evidence: args.evidence,
    label: multi ? g.label : undefined,
  })))
  const digests = await Promise.all(groups.map((g) => extractFullDigest(g.dir, args.side, {
    evalSuffix: args.evalSuffix,
    evidence: args.evidence,
    label: multi ? g.label : undefined,
    maxLines: args.evolutionV3 === true || multi ? digestBudget : undefined,
    ...(args.evolutionV3 === true ? { v3Compact: { extremeGameDirs: v3ExtremeGameDirs } } : {}),
  })))

  // ── 模块解析上下文（惰性资源的构造依赖）──
  // M1（2026-09-21）说明：本定义与下方的惰性资源原先都在 harness 分支内（即统计文本
  // **之后**），而 engine-only 的零命中分桶需要静态回放的 `whenTrueRefs` 证据，故两者一起
  // 上移到统计装配之前。harness 分支的既有使用者（resolveModules / applyPatch /
  // applySwitchRoute / check / finalGate）作用域不变，只是声明点提前；惰性语义保留
  // （未被任何路径真正需要时不会装载语料/GameData）。
  const moduleCtxBase = () => ({
    evolutionV4: args.evolutionV4,
    runDir: groups[0].dir,
    // portfolio 模式：即使单组也带 runDirs（组 label + singleLabel 供分层矩阵/fallback_report 用）
    runDirs: (multi || portfolio !== null)
      ? groups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: singleLabelByGroup.get(g.label) }))
      : undefined,
    side: args.side,
    evalSuffix: args.evalSuffix,
    // modules 只认两值：oracle-lite 在这里被翻译成 engine-only ⇒ 模块层零泄漏面
    evidence: pointwiseEvidence,
    assets: moduleAssets,
    // fewshot_plan 同牌组闸（shared 模块，与 author 同一判据）：被修订计划各层的
    // 己方牌表。portfolio 的 general 与 singles 可能各自不同 ⇒ 全带上，任一命中即拒送
    // （判据见 cli/fewshot-plan-deck.ts；不传 ⇒ 模块层按「无法核对」不送）。
    ownDeckCodes: [plan.context?.deckCode, ...(portfolio?.singles.map((s) => s.plan.context?.deckCode) ?? [])],
    ...(portfolio !== null ? { portfolio } : {}),
  })
  /**
   * 模块解析器的开放限制（WP1）：V3 拒开 `plan_simulate` / `cf_simulate`（执行模拟/外部估值），
   * 其余 kind 保留（只读 E_r 已执行 trace，且已被 engine-only 门控住 eval 分支）。
   * 非 V3 ⇒ `denyKinds` 为空数组，`createModuleResolver` 行为与旧实现逐字节一致。
   * 判据集中来源：`cli/v3-evidence-input.ts` 的 `v3DeniedModuleKinds`。
   */
  const moduleResolverOptsOf = () => {
    const denyKinds = v3DeniedModuleKinds(args.evolutionV3 === true)
    return denyKinds.length === 0
      ? {}
      : {
          denyKinds,
          denyNote: "V3 反思臂不开放执行模拟或外部估值模块；本臂只读已审核 E_r 的已执行动作轨迹",
        }
  }
  // ── 惰性资源：GameData（静态求值用）与本侧回放语料（授权边界：plan-replay.ts）──
  // 版本按被修订计划解析（V1 版本钉扎）；plan_simulate / verifyPatchAssertions / M1 的
  // 遮蔽证据（whenTrueRefs）等回放数据注入点全部经 ensureGameData / ensureCorpus 同口径取数
  let gameDataPromise: Promise<GameData> | null = null
  const ensureGameData = (): Promise<GameData> => (gameDataPromise ??= Promise.resolve(getData(planVersion)))
  let corpusPromise: Promise<ReplayCorpus> | null = null
  // 多对手证据包：语料为各组并集（loadMergedCorpus 内部给 game 名加组名前缀）
  const ensureCorpus = (): Promise<ReplayCorpus> => (corpusPromise ??= loadMergedCorpus(moduleCtxBase()))

  if (args.v3TelemetryTool === true || args.v3TelemetryPush === true) {
    const loaded = await loadTemporalTelemetryGames({
      groups: groups.map((group) => ({
        dir: group.dir,
        label: group.label,
        plan: group.plan,
        summary: group.summary,
        allowedGameDirs: new Set(v3Evidence?.groups.find((reading) => reading.label === group.label)?.gameIdentities.map((identity) => identity.gameDir) ?? []),
      })),
      side: args.side,
      gameData: await ensureGameData(),
    })
    if (loaded.errors.length > 0) {
      console.error(`[v3-telemetry] E_r replay loading failed (${loaded.errors.length} problem(s)):`)
      for (const issue of loaded.errors) console.error(`  - ${issue}`)
      process.exitCode = 1
      return
    }
    telemetryGames = loaded.games
    if (args.v3TelemetryPush === true) {
      telemetryPushSection = `# Temporal telemetry (filtered E_r summary; read-only, no search or E_test)\n\n${formatV3TelemetryPush(telemetryGames)}\n${v3TelemetryPushGuidanceSection(true)}`
    }
    console.log(`[v3-telemetry] loaded ${telemetryGames.length} audited E_r games; pull=${args.v3TelemetryTool === true}; push=${args.v3TelemetryPush === true}`)
  }
  if (args.roundEconomyPanel) {
    const econGroups = await loadRoundEconomyGroups(
      groups.map((group) => ({
        dir: group.dir,
        label: group.label,
        ...(args.evolutionV3 && v3Evidence
          ? { allowedGameDirs: new Set(v3Evidence.groups.find((reading) => reading.label === group.label)?.gameIdentities.map((identity) => identity.gameDir) ?? []) }
          : {}),
      })),
      args.side,
      await ensureGameData(),
    )
    roundEconomySection = formatRoundEconomyReflectSection(econGroups)
    console.log(`[round-economy] 注入逐回合骰子去向与 R2+ 执行诊断段（${econGroups.filter((g) => g.summary !== null).length}/${econGroups.length} 组，${roundEconomySection.length} 字符）`)
  }
  // portfolio 模式：逐组语料（分层矩阵 / 跨组断言需要 per-group corpus）
  let groupCorporaPromise: Promise<Map<string, ReplayCorpus>> | null = null
  const ensureGroupCorpora = (): Promise<Map<string, ReplayCorpus>> =>
    (groupCorporaPromise ??= Promise.all(groups.map(async (g) => [
      g.label,
      await loadReplayCorpus(g.dir, args.side, { evalSuffix: args.evalSuffix, evidence: pointwiseEvidence }),
    ] as const)).then((es) => new Map(es)))
  let baseReplayPromise: Promise<PlanReplayResult> | null = null
  const ensureBaseReplay = async (corpus: ReplayCorpus, gd: GameData): Promise<PlanReplayResult> =>
    (baseReplayPromise ??= Promise.resolve(replayPlan(plan, corpus, gd)))

  // ── L1-4 强度闸的证据组与写入边界（`--strength-gate on`）───────────────────
  // 与 reflect 的证据链同源：**逐 `--run-dir` 一个组**（本臂 vs 本臂、本臂 vs 对臂都是独立的
  // 批目录）⇒ 闸逐组跑 `plan:gate`（组内 side/对手/版本由该目录推导）再汇总。
  // seedBase 取该组批跑 summary 的值（闸与证据同一 seed 梯；缺省回落闸的默认梯）。
  // 写入边界 = reflect 的产物命名空间（单树 `<out>.strength-gate/`；portfolio
  // `<out>/strength-gate/`）。
  const strengthGateGroupsOf = async (): Promise<StrengthGateEvidenceGroup[]> =>
    Promise.all(groups.map(async (g) => {
      const raw = (g.summary as { seedBase?: unknown }).seedBase
      // 对手牌表：`deriveGateEvidence` 只在证据目录有**对手计划归档**时才推得出，而
      // `opponent={type:"baseline"}` 的批目录只有 `plan.side0.json` ⇒ 必须由本侧先解析并显式传
      // （2026-10-10 基建缺陷修复，口径 = `strength-gate.ts` 文件头 ①c；读不出 ⇒ 不传 ⇒ 闸照既有
      // 语义 fail-fast 成 inconclusive + gateVerdict=error 留痕）。
      const deck = await readGateOpponentDeck({ runDir: g.dir, side: args.side, basePlanId: g.plan.planId })
      return {
        label: g.label,
        dir: g.dir,
        plan: g.plan,
        seedBase: typeof raw === "number" ? raw : null,
        ...(deck.deckCode !== null ? { opponentDeckCode: deck.deckCode } : {}),
      }
    }))
  /**
   * **portfolio 层化**强度闸的逐组 × 逐层证据（②a；口径见 `cli/strength-gate.ts` 文件头）。
   *
   * - general 层：base = 该组 run 目录**归档**的 general 树（`plan.side<N>.json` = `g.plan`）
   *   × revised = 本轮 `working.general`；**每组都测**（general 是 D1=A 组合链的前链，组组参与）。
   * - single 层：**只对本组路由命中**的 label 构造（`singleLabelByGroup`）——未命中的组里该层
   *   根本没执舵，拿该组对局测它等于拿错对手测量（`plan:gate` 的对手一致性断言也会 fail-fast）。
   *   base = manifest 解析出的该层树：batch-runner **不归档** single 树，而 `assertPortfolioGroupIds`
   *   已机械断言每组归档 `portfolioId` == manifest 重算值（该 id 含 `singles[label].planId` 映射）
   *   ⇒ 归档侧与 manifest 的 single 树**同 planId（同内容）**，manifest 侧即该层归档树的等价来源。
   * - 零修订层不进 `layers` 的测量面：由 `strengthGatePortfolioRequestsOf` 逐层判 planId 后
   *   丢进 `unchanged`（`plan:gate` 对零修订恒 `no-op ⇒ rejected`，送去测会把"只改了一层"的
   *   合法修订一票否决 ⇒ 闸退化成全冻结）。
   */
  const strengthGatePortfolioGroupsOf = async (working: WorkingPortfolio): Promise<StrengthGatePortfolioGroupEvidence[]> =>
    Promise.all(groups.map(async (g) => {
      const singleLabel = singleLabelByGroup.get(g.label)
      const layers: StrengthGateLayerEvidence[] = [
        { layer: "general", basePlan: g.plan, revisedPlan: working.general },
      ]
      if (singleLabel !== undefined) {
        const base = portfolio?.singles.find((s) => s.label === singleLabel)?.plan
        const revised = working.singles.find((s) => s.label === singleLabel)?.plan
        if (base !== undefined && revised !== undefined) {
          layers.push({ layer: `single:${singleLabel}`, basePlan: base, revisedPlan: revised })
        }
      }
      const raw = (g.summary as { seedBase?: unknown }).seedBase
      // 对手牌表解析同单树分支（见 `strengthGateGroupsOf` 的注记）
      const deck = await readGateOpponentDeck({ runDir: g.dir, side: args.side, basePlanId: g.plan.planId })
      return {
        label: g.label,
        dir: g.dir,
        seedBase: typeof raw === "number" ? raw : null,
        routedLayer: singleLabel === undefined ? "general" : `single:${singleLabel}`,
        ...(deck.deckCode !== null ? { opponentDeckCode: deck.deckCode } : {}),
        layers,
      }
    }))
  const strengthGateOutDirRoot = portfolio !== null ? join(args.out, "strength-gate") : `${args.out}.strength-gate`
  /** 闸结论一行（中文 console；逐组读数，与产物 `adoptionNote` 同源） */
  const gateSummaryLine = (decision: StrengthGateDecision | null): string =>
    decision === null
      ? "未跑闸"
      : decision.groups.map((g) => `${g.label}=${g.verdict}${g.pairs === null ? "" : `(n=${g.pairs})`}`).join(", ")

  // ── M1（2026-09-21）：零命中的「遮蔽」证据（when 曾在某个决策点为真）──
  // 只在**本次 run 本来就会跑静态回放**的 agentic 臂（--turns > 1）且 engine-only /
  // oracle-lite（两者同一条"不读逐点"路径）上取：一-shot / oracle 臂不为此新增语料装载
  // ⇒ 缺省 undefined ⇒ zeroHitBuckets 回落旧口径（零命中无 thenMiss 的规则全部归
  // neverMatched，判据与文案逐字节不变）。装载/求值失败一律降级（不臆造证据、不阻断启动）。
  const whenTrueRefsByGroup: Array<ReadonlySet<string> | undefined> = groups.map(() => undefined)
  const replayCorpusByGroup: Array<ReplayCorpus | undefined> = groups.map(() => undefined)
  let cachedGameData: GameData | undefined
  if ((engineOnly || oracleLite) && args.turns > 1) {
    try {
      const gd = await ensureGameData()
      cachedGameData = gd
      if (portfolio === null) {
        // legacy：各组用同一棵树（planId 断言已保证）⇒ 按 planId 缓存一次求值；
        // 语料 = 各组并集（多组时是"任一组里 when 曾为真"的上界近似，文案本就要求
        // 消费侧核对优先级、不得判死）。
        const corpus = await ensureCorpus()
        const refsByPlanId = new Map<string, ReadonlySet<string>>()
        for (const [i, g] of groups.entries()) {
          let refs = refsByPlanId.get(g.plan.planId)
          if (refs === undefined) {
            refs = replayPlanWhenTrueRefs(g.plan, corpus, gd)
            refsByPlanId.set(g.plan.planId, refs)
          }
          whenTrueRefsByGroup[i] = refs
          replayCorpusByGroup[i] = corpus
        }
      } else {
        // portfolio：零命中 refs 是 general 层层化键 ⇒ 链形状必须带 `layered: true`
        // （调用方约束，见 plan-replay.replayWhenTrueRefs 的 JSDoc），否则键面不一致、
        // 桶恒空（静默失效）。
        const corpora = await ensureGroupCorpora()
        for (const [i, g] of groups.entries()) {
          const corpus = corpora.get(g.label)
          if (corpus === undefined) continue
          const singleLabel = singleLabelByGroup.get(g.label)
          const singleEntry = singleLabel !== undefined
            ? portfolio.singles.find((s) => s.label === singleLabel)
            : undefined
          whenTrueRefsByGroup[i] = replayWhenTrueRefs({
            general: g.plan,
            ...(singleLabel !== undefined && singleEntry !== undefined
              ? { single: { plan: singleEntry.plan, label: singleLabel, ...(singleEntry.mode !== undefined ? { mode: singleEntry.mode } : {}) } }
              : {}),
            layered: true, ...v3,
          }, corpus, gd)
          replayCorpusByGroup[i] = corpus
        }
      }
      console.log(`[zero-hit] 遮蔽证据（whenTrueRefs）已求值：${whenTrueRefsByGroup.filter((s) => s !== undefined).length}/${groups.length} 组`)
    } catch (e) {
      console.warn(`[zero-hit] 遮蔽证据（whenTrueRefs）求值失败，回落旧口径（零命中无 thenMiss 的记录全部归 neverMatched）：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // ── trace 保留分母（P1-6）：summary 的 N 是 batch 局数，reflect 的逐点证据只读到
  // 磁盘上实际存在的 trace（storage 固定抽样，常见 2/8）。off 臂不读目录、不注行 ⇒
  // 旧 prompt 逐字节不变。──
  const traceRetentions: TraceRetentionReading[] = args.reflectContext === "on"
    ? await Promise.all(groups.map(async (g) => ({
        label: multi ? g.label : "this evidence run directory",
        retained: await countRetainedTraceGames(g.dir, args.side),
        batch: (g.summary.games as number) ?? 0,
      })))
    : []
  const retentionOfGroup = (i: number): TraceRetentionReading | undefined => traceRetentions[i]
  const retentionSuffixOfGroup = (i: number): string => {
    const reading = retentionOfGroup(i)
    return reading === undefined ? "" : ` — ${traceScopedSuffix(reading)}`
  }

  // ── 权威统计文本（单目录 oracle 口径与历史版逐字节一致）──
  const statsParts: string[] = fullBatchStats === null ? [] : [fullBatchStats]
  // L1-FIX1（2026-10-10）：budget 归因读数的取数（叠加读数；见下方 thenMissBudgetByRuleOf）。
  // 逐组装载；任何一组装载失败 ⇒ 该组 undefined ⇒ 该组不落该行（旧行为逐字节不变）。
  const thenMissBudgetByGroup = await Promise.all(
    groups.map((g) => thenMissBudgetByRuleOf(g.dir, args.side, g.summary)),
  )
  if (multi) {
    const totalN = groups.reduce((s, g) => s + ((g.summary.games as number) ?? 0), 0)
    statsParts.push(`Total sample N=${totalN} games across ${groups.length} opponent groups (per-group stats below; read them per group and do not merge away minority signals):`)
    statsParts.push(formatOfficialCombinedStats(officialCombinedStats(
      groups.map((g) => ({
        games: (g.summary.games as number) ?? 0,
        wins: (g.summary.wins as number) ?? 0,
        avgRounds: (g.summary.avgRounds as number) ?? 0,
      })),
      digests,
    )))
  }
  const zeroHitWarningRefs = new Set<string>()
  const evidenceRuleRefs = new Set<string>()
  const collectEvidenceKeys = (value: unknown): void => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return
    for (const ref of Object.keys(value)) evidenceRuleRefs.add(ref)
  }
  groups.forEach((g, i) => {
    const summary = g.summary
    // 只收集规则键；对手代次仍留在各组 summary / opponentNote 中，不在此合并统计。
    if (args.evolutionV3 !== true) {
      collectEvidenceKeys(summary.perRuleHits)
      collectEvidenceKeys(summary.perRuleThenMiss)
      collectEvidenceKeys(summary.perRuleThenMissAvailability)
      collectEvidenceKeys(summary.perRuleThenMissPreviewFiltered)
      collectEvidenceKeys(summary.perRuleThenMissDisabled)
      collectEvidenceKeys(thenMissBudgetByGroup[i])
      collectEvidenceKeys(g.evalSummary?.perRule)
    }
    const n = (summary.games as number) ?? 0
    const thenMiss = summary.perRuleThenMiss as Record<string, number> | undefined
    // 2026-09-13 实验修正：thenMiss 三分。availability-miss = 候选集里根本没有该动作
    // 种类/卡/技能（引擎可用性过滤所致、良性）；preview-filtered-miss = then 带
    // kills/damage_min，去掉后同类候选能命中（那一刻的预览不满足，良性/预期）；
    // constraint-miss = 同种类候选存在但被规则自身过滤条件筛光（真正的死规则信号）。
    // 旧产物缺新字段 → 两个子集全 0，constraint 回落旧口径（= 全部 thenMiss），不做推断。
    // 换算纯函数在 thenmiss-split.ts。
    const split = splitThenMiss(
      thenMiss,
      summary.perRuleThenMissAvailability as Record<string, number> | undefined,
      summary.perRuleThenMissPreviewFiltered as Record<string, number> | undefined,
      // L1-FIX1：第 4 个输入是**叠加读数**（不参与三分换算；见 thenmiss-split.ts / trace.ts）
      thenMissBudgetByGroup[i],
    )
    if (args.evolutionV3 === true) {
      // V3 快环只复核 constraint 异常与本次改动。总 thenMiss 中的良性子集不得进入必填域。
      for (const ref of v3EvidenceRuleRefsOf({
        constraintByRule: split.constraintByRule,
        perRuleThenMissDisabled: summary.perRuleThenMissDisabled,
        thenMissBudget: thenMissBudgetByGroup[i],
        evalPerRule: g.evalSummary?.perRule,
      })) evidenceRuleRefs.add(ref)
    }
    // availability 读数：只给总量 + Top-N（行数预算；全集可从 trace 复算）
    const availabilityEntries = Object.entries(split.availabilityByRule).sort((a, b) => b[1] - a[1])
    const availabilityTop = Object.fromEntries(availabilityEntries.slice(0, 10))
    const availabilitySuffix = availabilityEntries.length > 10 ? `, +${availabilityEntries.length - 10} more rules` : ""
    // preview-filtered 读数：同形态（总量 + Top-10）
    const previewFilteredEntries = Object.entries(split.previewFilteredByRule).sort((a, b) => b[1] - a[1])
    const previewFilteredTop = Object.fromEntries(previewFilteredEntries.slice(0, 10))
    const previewFilteredSuffix = previewFilteredEntries.length > 10 ? `, +${previewFilteredEntries.length - 10} more rules` : ""
    const thenMissSourceNote = split.source === "missing"
      ? " [summary subsets missing: availability/preview-filtered are shown as 0 and constraint-miss falls back to thenMiss]"
      : ""
    // 双口径批（2026-10-26）：首选口径 = 剔除引擎代选（selectCard）与无选择空间点后的
    // choiceCoverage 均值。旧 run 的 summary.json 没有该键 ⇒ 本行不出现（旧文本逐字节不变）。
    const avgChoiceCoverage = summary.avgChoiceCoverage
    const choiceCoverageGames = typeof summary.choiceCoverageGames === "number" ? summary.choiceCoverageGames : 0
    const noDecisionSpaceDecisions = typeof summary.noDecisionSpaceDecisions === "number"
      ? summary.noDecisionSpaceDecisions
      : 0
    const choiceCoverageLine = typeof avgChoiceCoverage === "number"
      ? `Rule coverage (choice points only) avgChoiceCoverage=${(avgChoiceCoverage * 100).toFixed(1)}% over ${choiceCoverageGames} game(s)${noDecisionSpaceDecisions > 0 ? `; ${noDecisionSpaceDecisions} forced chooseActive point(s) excluded` : ""}`
      : null
    const block: string[] = []
    if (multi) block.push(`### Opponent group ${g.label}${g.opponentNote}`)
    const retention = retentionOfGroup(i)
    block.push(
      `Sample N=${n} games${retention !== undefined ? " (batch denominator; the trace retention line below is a separate denominator)" : ""}`,
      `Win rate ${((summary.winRate as number) * 100).toFixed(1)}% (${summary.wins}W/${summary.losses}L/${summary.draws}D)`,
      ...(retention !== undefined ? [formatTraceRetentionLine(retention)] : []),
      `Average rounds ${(summary.avgRounds as number).toFixed(1)}`,
      `Rule coverage avgCoverage=${((summary.avgCoverage as number) * 100).toFixed(1)}%, fallback rate=${((summary.fallbackRate as number) * 100).toFixed(1)}%`,
      ...(choiceCoverageLine !== null ? [choiceCoverageLine] : []),
      // P1-4（2026-09-20）：per-method 分解行（行文本单一来源 = modules.ts 的
      // formatReflectPerMethodLine，离线可测）。口径 = 逐方法**原始**条目计数，
      // 与上方两个顶层读数（已剔除 selectCard 引擎代选点）不可直接相加；
      // 旧 run 的 summary.json 无 perMethod ⇒ 该函数给显式降级行（不静默省略）。
      // 读侧：summary 来自批跑 summary.json（perMethod / selectCardDecisions 均为本批新键）。
      formatReflectPerMethodLine({
        perMethod: summary.perMethod as Record<string, { total: number; ruleMatched: number; fallback: number }> | undefined,
        selectCardDecisions: summary.selectCardDecisions as number | undefined,
      }),
      `Rule-hit heatmap: ${JSON.stringify(summary.perRuleHits)}`,
      `when matched but then zero-hit (perRuleThenMiss, total; the mechanism split is on the three lines below): ${JSON.stringify(thenMiss ?? {})}`,
      `- availability-miss (benign, NOT a dead-rule signal: the decision point's valid candidates contain no action of the named kind / no such card in hand / no such skill for the active character / no card carrying the named tag — this is the engine's own availability filter, so the rule is behaviour-equivalent, not broken; do NOT re-add availability gates such as hand.hasCard.X == true or self.active.defId == merely to suppress this count; the **disabled** sub-case — every same-kind candidate carried ActionValidity.DISABLED because our active character was under a disable-skill control effect such as freeze / petrify / bubble — is equally benign and is counted **inside this same availability total** (it is an availability sub-reading, not a separate bucket), so it is not a dead rule either and must not be "fixed" by adding control-state gates): ${split.availabilityTotal} total across ${availabilityEntries.length} rules, top: ${JSON.stringify(availabilityTop)}${availabilitySuffix}${thenMissSourceNote}`,
      `- preview-filtered-miss (benign/expected, NOT a dead-rule signal either: the then carried a preview-based filter — kills: true / damage_min — and dropping just those two conditions makes a same-kind candidate match, so the only reason for the zero-hit is that the preview (lethal / damage) was not satisfied at that moment; this is a timing/expressiveness artefact, do NOT tighten the when or raise damage_min to suppress it): ${split.previewFilteredTotal} total across ${previewFilteredEntries.length} rules, top: ${JSON.stringify(previewFilteredTop)}${previewFilteredSuffix}${thenMissSourceNote}`,
      `- constraint-miss (the real dead-rule signal: a candidate of the same kind existed, but this rule's own filters — target or similar — excluded every one, so the action mapping is wrong): ${JSON.stringify(split.constraintByRule)}${thenMissSourceNote}`,
    )
    // L1-FIX1（2026-10-10）：budget 归因**增量行**（既有行字节不变；仅在读数为非空时落行）。
    // 动机：三分的候选面是"已被预算硬闸滤过的池"⇒ 预算饥饿被洗成良性的 availability，
    // 反思会把"规则完全没问题、只是被顶层 budget 掐死"读成"规则健康"。本行把它区分出来。
    if (split.budgetTotal > 0) {
      const budgetEntries = Object.entries(split.budgetByRule).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      const budgetTop = Object.fromEntries(budgetEntries.slice(0, 10))
      const budgetSuffix = budgetEntries.length > 10 ? `, +${budgetEntries.length - 10} more rules` : ""
      block.push(`- budget-filtered then-miss (orthogonal attribution, NEW 2026-10-10 — NOT a fourth bucket and NOT part of the three-way split above: for these rules the \`when\` was true AND at least one matching candidate existed on the **unfiltered** candidate surface, but every matching candidate was removed by the plan's execution-time dice-budget hard gate (\`budget.perTurn[]\`) before rule matching ran. The three buckets above are still computed on the budget-filtered pool, so these misses are currently booked as availability — they are NOT an availability / expressiveness problem of the tree: do NOT "fix" them by adding availability gates or tightening the \`when\`, the actionable lever is the top-level \`budget\` itself. Read-only overlay: never subtract it in the constraint formula): ${split.budgetTotal} total across ${budgetEntries.length} rules, top: ${JSON.stringify(budgetTop)}${budgetSuffix}`)
    }
    if (summary.keyStyles !== undefined) {
      block.push(`Evidence key styles by source batch: ${JSON.stringify(summary.keyStyles)}; prefixedGames + legacyGames = ${n}; legacy source keys are resolved only through the loaded portfolio general/singles planId, and unresolvable keys retain the legacy: prefix. Per-game source provenance is included below.`)
    }
    block.push(
      `Per game: ${JSON.stringify(summary.perGame)}`,
    )
    // evalSummary 注入：仅 oracle 臂（engine-only 整体跳过 = 泄漏通道 §1.1；
    // oracle-lite 的 oracle 侧读数统一走 `# Oracle aggregate readout` 段，不在此重复）
    if (args.evidence === "oracle") {
      block.push(g.evalSummary
        ? `oracle re-evaluation (${args.evalSuffix ? args.evalSuffix.toUpperCase() : "ISMCTS"}): blunderRate=${((g.evalSummary.blunderRate as number) * 100).toFixed(1)}% (${g.evalSummary.totalAlignmentMisses ?? 0} alignment-miss points excluded), per-rule attribution: ${JSON.stringify(g.evalSummary.perRule)}`
        : "oracle re-evaluation: not run")
    }
    if (engineOnly || oracleLite) {
      // 护栏（§4）：perRuleHits=0 告警（"改没了"检测）+ declareEnd 占比（龟缩化代际监控）
      // portfolio 模式：组内 perRuleHits 键带层前缀（batch-runner 层化），零命中检测用
      // 本组 general 层的层化键（general:*），legacy 无层键照旧。
      // 2026-09-13 实验修正：告警改用 **constraint-miss** 口径——perRuleHits=0 且
      // constraint-miss>0 才算死规则；只吃 availability-miss 或 preview-filtered-miss
      // 的零命中规则不告警（compression-ab-20260911 报告 §5 问题 1：删可用性闸 ⇒
      // thenMiss 膨胀 30~90 倍，若仍按 thenMiss 总量告警，修订预算会被"加回闸"吸走；
      // compression-ab2-20260913 报告 §4.4 问题 2：kills/damage_min 的 preview 落空
      // 同属良性）。分桶纯函数见 thenmiss-split.ts。
      // 方案 B P1（附录 B-3 切分点）：回放/零命中声明键集必须**排除**脚本步键
      // （`collectReplayDeclaredRuleKeys` = collectRuleKeys 的 scriptSteps:false 形态）；
      // trace/verdict 白名单侧仍走 collectRuleKeys（含脚本键，见 rule-key.ts 的切分点注记）。
      const singleLabel = portfolio !== null ? singleLabelByGroup.get(g.label) : undefined
      const singlePlan = singleLabel !== undefined
        ? portfolio?.singles.find((s) => s.label === singleLabel)?.plan
        : undefined
      const refs = portfolio !== null
        ? [...collectReplayDeclaredRuleKeys(g.plan, { kind: "general" }, v3)]
        : [...collectRuleRefs(g.plan)]
      if (portfolio !== null && singleLabel !== undefined && singlePlan !== undefined) {
        refs.push(...collectReplayDeclaredRuleKeys(singlePlan, { kind: "single", label: singleLabel }, v3))
      }
      const buckets = zeroHitBuckets(
        refs,
        summary.perRuleHits as Record<string, number> | undefined,
        split,
        // M1：遮蔽证据（当且仅当本次 run 跑了静态回放，见 whenTrueRefsByGroup 的装配注释）
        whenTrueRefsByGroup[i] !== undefined ? { whenTrueRefs: whenTrueRefsByGroup[i] } : undefined,
      )
      // M1（2026-09-19）：零命中拆两类。`shadowedZeroHit`（when 在某决策点可满足、但恒被
      // 更高优先级规则遮蔽）由 thenmiss-split 的 `opts.whenTrueRefs` 推出；证据缺席
      // （一-shot / oracle / 装载失败）或字段缺失（旧 thenmiss-split）时读作空数组 ⇒
      // 行为逐字节回到旧口径（这些规则仍留在 neverMatched 里）。
      // 判据（"when 从未为真"）与渲染（"do NOT treat as dead"）必须分开：遮蔽型零命中
      // 的 when 是真的为真过，把它们混进 "removed by revision" 会误导删除动作。
      const shadowedZeroHit: string[] = (buckets as { shadowedZeroHit?: string[] }).shadowedZeroHit ?? []
      const shadowedSet = new Set(shadowedZeroHit)
      const nonShadowedNeverMatched = buckets.neverMatched.filter((ref) => !shadowedSet.has(ref))
      const estimateGatedSet = new Set(
        oppEstimateGatedRuleKeysOf(
          portfolio !== null
            ? {
              general: g.plan,
              ...(singleLabel !== undefined && singlePlan !== undefined ? { single: { plan: singlePlan, label: singleLabel } } : {}),
              layered: true, ...v3,
            }
            : { general: g.plan },
        ),
      )
      const estimateGatedNeverMatched = nonShadowedNeverMatched.filter((ref) => estimateGatedSet.has(ref))
      const neverMatched = nonShadowedNeverMatched.filter((ref) => !estimateGatedSet.has(ref))
      for (const ref of buckets.deadByConstraint.map((b) => b.ref)) zeroHitWarningRefs.add(ref)
      for (const ref of neverMatched) zeroHitWarningRefs.add(ref)
      for (const ref of shadowedZeroHit) zeroHitWarningRefs.add(ref)
      const smallSampleSingleNote = portfolio !== null && n <= 16
        ? " — note: in small opponent groups (N<=16), situational single:<label>:* rules may legitimately stay keep as insufficient-sample; do NOT delete them solely for 0 hits"
        : ""
      block.push(`Zero-hit rule warning (perRuleHits=0 AND constraint-miss > 0 — when matched and same-kind candidates existed, but this rule's own filters excluded every candidate: the genuine dead-rule signal, fix these first): ${JSON.stringify(Object.fromEntries(buckets.deadByConstraint.map((b) => [b.ref, b.constraint])))}`)
      block.push(`Zero-hit rule warning (perRuleHits=0 with no then-miss record at all — when never became true${smallSampleSingleNote}): ${JSON.stringify(neverMatched)}`)
      if (estimateGatedNeverMatched.length > 0) {
        block.push(`Zero-hit rules gated by opp.estimate.* (NOT observable in static replay — archived state signatures omit reveal tracking, so 0-hit / cum 0 is a measurement blind spot, NOT a dead rule; do NOT delete or tighten these rules on this reading alone): ${JSON.stringify(estimateGatedNeverMatched)}`)
      }
      if (neverMatched.length > 0 && replayCorpusByGroup[i] !== undefined && cachedGameData !== undefined) {
        const diags = diagnoseZeroHitConjuncts(
          portfolio !== null
            ? {
              general: g.plan,
              ...(singleLabel !== undefined && singlePlan !== undefined ? { single: { plan: singlePlan, label: singleLabel } } : {}),
              layered: true, ...v3,
            }
            : { general: g.plan },
          new Set(neverMatched),
          replayCorpusByGroup[i]!,
          cachedGameData,
        )
        const diagLines = formatZeroHitDiagnostics(diags)
        if (diagLines.length > 0) {
          block.push(`Never-matched conjunct reachability (per-conjunct true / cumulative across ${replayCorpusByGroup[i]!.points.length} replay points):\n${diagLines.join("\n")}`)
        }
      }
      if (shadowedZeroHit.length > 0) {
        // M1 文案（跨组契约）：引导查优先级/重复、**不得**按死规则删；并显式标注静态求值的
        // 高估方向（读 `plan.flag.X == false` 一类序列设施字段的规则在静态回放里恒按
        // "未置位"求值 ⇒ when 可能假阳）——宁标不杀。
        block.push(`Zero-hit rule warning (when satisfiable but always outranked by higher-priority rules (review priority or merge — do NOT treat as dead); note static evaluation can over-count rules that read plan.flag.X == false (those fields are evaluated as unset), so verify before deleting): ${JSON.stringify(shadowedZeroHit)}`)
      }
      if (buckets.benignZeroHit.length > 0) {
        block.push(`Zero-hit rules explained by benign availability / preview-filtered misses only (perRuleHits=0 but every miss was availability-miss or preview-filtered-miss — behaviour-equivalent / timing artefacts, NOT defects, do not "fix" them by re-adding availability gates or tightening the preview conditions): ${JSON.stringify(buckets.benignZeroHit)}`)
      }
      const dg = digests[i]
      if (dg.totalPoints > 0) {
        block.push(`declareEnd decision share=${((dg.declareEnds / dg.totalPoints) * 100).toFixed(1)}% (${dg.declareEnds}/${dg.totalPoints}; rising across generations = turtling signal)`)
      }
    }
    statsParts.push(block.join("\n"))
  })
  statsParts.push(`Pre-game predictions: ${JSON.stringify(plan.predictions)}`)
  // ── D6 层路由建议（portfolio 模式；k=2：证据键跨组共性 → General，单组 → 该组 Single）──
  if (portfolio) {
    const advice = buildLayerRoutingAdvice(groups.map((g) => ({
      label: g.label,
      ...v3,
      singleLabel: singleLabelByGroup.get(g.label),
      perRuleThenMiss: g.summary.perRuleThenMiss as Record<string, unknown> | undefined,
      perRuleHits: g.summary.perRuleHits as Record<string, unknown> | undefined,
      perRuleEval: (g.evalSummary?.perRule as Record<string, unknown> | undefined) ?? undefined,
    })))
    if (advice.length > 0) {
      statsParts.push(`# D6 layer-routing advice (evidence keys across groups, k=2 rule: ≥2 groups → revise General; exactly 1 group → revise that group's Single; Single known-dead rules excepted). Hint only, not binding:\n${advice.join("\n")}`)
    }
  }
  const statsText = statsParts.join(multi ? "\n\n" : "\n")

  // ── 局面级证据文本（engine-only：无 blunder 段，另产斩杀威胁点；行格式降级为引擎侧列）──
  const evidenceParts: string[] = []
  groups.forEach((g, i) => {
    const evidence = evidences[i]
    const fullDigest = digests[i]
    const hdr = multi ? ` (opponent group ${g.label})` : ""
    // blunder 段只可能来自逐点明细 ⇒ 只有 oracle 臂（oracle-lite 的 blunderLines 恒空）
    const traceDenominator = retentionSuffixOfGroup(i)
    if (args.evidence === "oracle" && evidence.blunderLines.length > 0) {
      evidenceParts.push(`## High-blunder decision points (oracle clearly prefers another action)${hdr}${traceDenominator}\n${evidence.blunderLines.map((l) => `- ${l}`).join("\n")}`)
    }
    if (evidence.fallbackLines.length > 0) {
      evidenceParts.push(`## fallback (no rule matched) positions${hdr}${traceDenominator}\n${evidence.fallbackLines.map((l) => `- ${l}`).join("\n")}`)
    }
    if ((engineOnly || oracleLite) && evidence.threatLines.length > 0) {
      evidenceParts.push(`## Lethal-threat points (opp.threat.lethal=true or lethalP≥0.5; high threat left undefended = direct evidence of a defensive gap)${hdr}${traceDenominator}\n${evidence.threatLines.map((l) => `- ${l}`).join("\n")}`)
    }
    if (fullDigest.lines.length > 0) {
      // P1-4：行集合含 switchHands / selectCard 两类放行行（不进 totalPoints 旧读数），
      // 头部点数与 legend 同步说明，避免"行数 > 点数"被读成截断异常。
      const extraRows = [
        (fullDigest.switchHandsPoints ?? 0) > 0 ? `${fullDigest.switchHandsPoints} opening switchHands rows` : "",
        (fullDigest.selectCardPoints ?? 0) > 0 ? `${fullDigest.selectCardPoints} engine-delegated selectCard rows` : "",
      ].filter(Boolean)
      const head = `${fullDigest.totalPoints} action points${extraRows.length > 0 ? ` + ${extraRows.join(" + ")}` : ""}`
      const legend = engineOnly || oracleLite
        ? `<fallback>=no rule matched, engine fallback used; <engine-pick>=selectCard always takes candidate #1 (engine-delegated, excluded from coverage/fallback stats — not a coverage gap); thenMiss=when all true but then zero-hit${args.evolutionV3 === true ? `; ${fullDigest.omittedPoints ?? 0} points omitted by V3 compact retention; use request_modules for targeted evidence` : fullDigest.omittedAligned > 0 ? `; ${fullDigest.omittedAligned} more regular lines omitted by the line limit` : ""}`
        : `✗ blunder=${fullDigest.blunders}, ~ divergence=${fullDigest.divergences}, ✓=matches oracle, <fallback>=no rule matched, engine fallback used, <engine-pick>=selectCard always takes candidate #1 (engine-delegated, excluded from coverage/fallback stats)${fullDigest.omittedAligned > 0 ? `; ${fullDigest.omittedAligned} more ✓ points omitted by the line limit` : ""}`
      evidenceParts.push(`## Full decision-point digest${hdr}${traceDenominator} (${head}: ${legend})\n${fullDigest.lines.join("\n")}`)
    }
  })
  const evidenceText = evidenceParts.join("\n\n")

  // ── S-M3：engine-only 臂默认注入 fallback_detail 模块全文（round23 §5 C 级遗留项；
  //  one-shot 证据包已有 fallback top-N 摘要，默认注入只在 harness 模式追加）──
  // ── 覆盖率护栏（2026-09-03）：双臂默认注入 fallback_report 聚类聚合报告，
  //  把 fallback 缺口按（出战角色 × 回合）聚类呈现，供 LLM 判断是否针对性修正 ──
  let defaultModulesText = ""
  if (args.turns > 1) {
    const kinds = engineOnly || oracleLite
      ? [{ kind: "fallback_report" }, { kind: "fallback_detail" }]
      : [{ kind: "fallback_report" }]
    // 默认注入面同样走本臂的模块开放限制（V3 拒开的 kind 在这里也不会被注入；
    // 非 V3 时 denyKinds 为空数组 ⇒ 行为与旧实现逐字节一致）
    const served = await createModuleResolver("reflect", moduleCtxBase(), moduleResolverOptsOf())(kinds)
    defaultModulesText = `# Default injected modules${args.reflectContext === "on" && traceRetentions.length > 0 ? ` (trace-scoped; ${formatTraceRetentionLines(traceRetentions)} The "in total" counts inside are over these retained traces only, NOT the full batch.)` : ""}\n\n${served.map((m) => `## ${m.key}\n${m.content}`).join("\n\n")}\n\n`
  }

  // WP1：V3 只回注「实际应用的 op 数 + 静态阻断诊断」，不再回注 base→next 的静态回放核验
  // （那是未实打候选行为的预测）。首轮引导文案必须与真实回注一致——承诺了却不给，模型会
  // 反复等待/自行脑补读数。非 V3 仍用原句，逐字节不变。
  const patchFeedbackPromise = args.evolutionV3 === true
    ? "feeds back the applied op count and the blocking static diagnostics"
    : "feeds back static-replay verification"
  const patchIntro = args.patch
    ? portfolio !== null
      ? `\n\n# Revision mode\n\nThis round enables **patch revision mode (two-layer portfolio)**: do not resend the full plan — in the restricted ops, revise/remove ruleRefs must carry the layer prefix (\`general:…\` / \`single:<label>:…\`), and add/set_fallback must carry the \`layer\` key (see the system prompt's patch revision protocol and two-layer discipline). For Single-layer **floor** rules (\`rules[]\` / \`phases[].rules[]\`, NOT \`intents[].rules[]\`), \`add\` and \`revise\` ops also support optional \`"insertBefore": "global:<priority>"\`, \`"phase:<phaseId>:<priority>"\`, or \`"intent:<intentId>:<priority>"\` (\`"insertBefore": null\` on \`revise\` removes it) so a Single rule splices before a specific General rule instead of preempting the entire General chain. The harness merges per layer server-side and ${patchFeedbackPromise}. Untouched rules are kept by default.`
      : `\n\n# Revision mode\n\nThis round enables **patch revision mode**: do not resend the full plan — submit restricted ops (see the system prompt's patch revision protocol); the harness merges them server-side and ${patchFeedbackPromise}. Untouched rules are kept by default.`
    : ""
  // 计划 JSON 用紧凑格式（缩减 prompt 体量，长推理请求对 token 数敏感）
  // portfolio 模式：原计划 = 两层结构（general + singles 各层树，LLM 需看到全部层才能写层化 ruleRef）
  const planSection = portfolio !== null
    ? `# Two-layer portfolio (portfolioId=${portfolio.portfolioId})\n\n## General (planId=${portfolio.general.planId})\n\n\`\`\`json\n${JSON.stringify(portfolio.general)}\n\`\`\`\n\n${portfolio.singles.map((s) => `## Single: ${s.label} (opponent ${s.opponentDeckCode}, planId=${s.planId})\n\n\`\`\`json\n${JSON.stringify(s.plan)}\n\`\`\``).join("\n\n")}`
    : `# Base plan\n\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``
  // ── 首轮信息上下文（P1-6 第一项）：本侧牌表 + 计划实际引用的卡面/技能。──
  // 为什么在 reflect 首轮补：审计报告 §2.3 记录 8 个 reflect 会话的 prompt 里
  // `Your deck|Characters:|Cards (with copy counts)` 匹配 0、moduleRequests.total = 0，
  // 模型只能按规则文本猜卡面。段内容 = 牌表 roster（整副牌、紧凑）+ 只展开计划
  // **实际引用**的 defId（`collectOpeningMechanicPlanRefs`）⇒ 有界，不整副展开散文。
  // 牌表/资产不可用 ⇒ 一行降级说明（不编造）；`--reflect-context off` ⇒ 空串（旧字节）。
  let deckContextSection = ""
  if (args.reflectContext === "on") {
    const deckCode = portfolio !== null ? portfolio.general.context.deckCode : plan.context.deckCode
    // portfolio：各层共用同一副牌，引用集取三层规则的并集（漏掉 Single 专属牌会让
    // 它的 then.card_def_id 在首轮无卡面）。
    const planForRefs: unknown = portfolio !== null
      ? {
          rules: [
            ...(portfolio.general.rules ?? []),
            ...portfolio.singles.flatMap((s) => s.plan.rules ?? []),
          ],
          phases: [
            ...(portfolio.general.phases ?? []),
            ...portfolio.singles.flatMap((s) => s.plan.phases ?? []),
          ],
          opening: portfolio.general.opening,
          selectCard: [
            ...(portfolio.general.selectCard ?? []),
            ...portfolio.singles.flatMap((s) => s.plan.selectCard ?? []),
          ],
        }
      : plan
    try {
      const deckCtx = process.env.GI_TCG_AUTHOR_ASSETS === "repository" && planVersion === "v4.0.0"
        ? (new RepositoryAuthorAssets(planVersion).deckDetail(deckCode).ctx as unknown as DeckContext)
        : await createDeckContext(deckCode, assets)
      deckContextSection = formatDeckContextSection({
        deckCode,
        gameVersion: planVersion,
        deck: deckCtx,
        plan: planForRefs,
        face: cardFace,
      })
      console.log(`[reflect-context] 注入本侧牌表 + 引用卡面段（${deckContextSection.length} 字符）`)
    } catch (e) {
      deckContextSection = formatDeckContextDegradedSection(e instanceof Error ? e.message : String(e))
      console.warn(`[reflect-context] 牌表上下文不可用，降级为一行说明（不阻断）：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const cardFaceSection = formatCardFaceSection(cardFaceLines, planVersion)
  // ── 重复模式统计段（2026-09-11）：pattern-stats 纯机械结构计数，与卡面校核同通道
  //  （不占模块预算、不落模块 kind）。portfolio 模式逐层统计、段内按层分节，
  //  ruleRefs 带层前缀（general:… / single:<label>:…）。──
  // 压缩提示词 A/B（2026-09-13）：--compression-prompt off（控制臂）时该段整体不注入
  //  （③ 项）；lint 回注同步关闭（④ 项，见下方 lintPlan 调用点）。
  const compressionOn = !args.evolutionV3 && args.compressionPrompt === "on"
  const repetitionLayers: RepetitionLayer[] = !compressionOn
    ? []
    : portfolio !== null
      ? [
          { label: "general", stats: collectPlanPatternStats(portfolio.general, { kind: "general" }) },
          ...portfolio.singles.map((s) => ({
            label: s.label,
            stats: collectPlanPatternStats(s.plan, { kind: "single", label: s.label }),
          })),
        ]
      : [{ label: null, stats: collectPlanPatternStats(plan) }]
  const repetitionSection = compressionOn ? formatRepetitionSection(repetitionLayers, { patch: args.patch }) : ""
  if (compressionOn) {
    const dup = repetitionLayers.reduce((s, l) => s + l.stats.crossScopeDup.groups, 0)
    const fams = repetitionLayers.reduce((s, l) => s + l.stats.cloneFamilies.count, 0)
    const chars = repetitionLayers.reduce((s, l) => s + l.stats.reason.totalChars, 0)
    console.log(`[repetition] 注入重复模式统计段（${repetitionLayers.length} 层，跨 scope 重复 ${dup} 组 / 克隆家族 ${fams} 个 / reason ${chars} 字符，${repetitionSection.length} 字符）`)
  }
  // ── 意图网证据段（2026-09-15 P3，设计 §7.1）：`# Flag chains` 段**泛化为** `# Intent mesh`
  //  ——旗标链读数作为子节 `chains:` 逐字段保留（同一 chain-stats 行渲染器），新增逐意图
  //  （entries/actions 三分/verdicts/局部规则命中与 thenMiss 三分）、逐边（fires/fireRate/
  //  shadowed）、拓扑（unreachable/orphan/entry shadowed）与零态/降级行。数据源与
  //  `plan:mesh-stats` CLI **同一装配点**（cli/mesh-stats-io.ts 的 buildMeshReportOf），
  //  段行与 CLI 的 report.md 逐字段同源。纯机械、零网络、不跑 CLI 子进程、不占模块预算、
  //  不落模块 kind。位置紧随 `# Repetition stats`（压缩 off 时该段缺席 → 紧随
  //  `# Card-face checks`）。portfolio 模式逐组装载并按层分节；装载失败只降级一行，不阻断。──
  const meshGroups = await loadIntentMeshGroups(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)
  const intentMeshSection = formatIntentMeshSection(meshGroups)
  console.log(`[intent-mesh] 注入意图网段（${meshGroups.length} 组，意图 ${countMeshIntents(meshGroups)} 个 / 边 ${countMeshEdges(meshGroups)} 条（已触发 ${countMeshFiredEdges(meshGroups)} 条），零意图组 ${countZeroIntentGroups(meshGroups)}${countFailedMeshGroups(meshGroups) > 0 ? `，降级 ${countFailedMeshGroups(meshGroups)} 组` : ""}，${intentMeshSection.length} 字符）`)
  // P3 交付物 ④：mesh claim 的求值上下文（与注入段**同一批读数**——模型看到的数字就是判据）
  const meshClaimContexts: MeshClaimContext[] = meshGroups
    .filter((g): g is typeof g & { report: NonNullable<typeof g.report> } => g.report !== null)
    .map((g) => ({
      label: g.label,
      static: g.report.static,
      trace: g.report.trace,
      authorAttemptedMesh: g.report.counters.intents >= 1 && g.report.counters.intentEdges >= 1,
    }))
  // ── opening 正证据段（2026-09-21，设计 OPENING-EVIDENCE-DESIGN.md §3.3 L2）──
  //  本侧各组证据 run 目录的 `plan.side<N>.opening-probe.json` 旁档（`plan:opening-probe`
  //  产物：L0 结局剖面 + L1 同种子配对的机制端点）⇒ 首轮 user 消息注入 `# Opening probe`。
  //  位置紧随 `# Intent mesh`（同为纯机械证据段、不占模块预算、不跑 CLI 子进程）。
  //  **无旁档 ⇒ 段为空串**（旧路径逐字节不变）；装载失败 ⇒ 一行英文降级说明，不阻断。
  //  portfolio 模式跳过（旁档是单树产物；分层 portfolio 的 opening 归 Single 层，
  //  逐层分节为扩展点——与 `# Anchor assertion checks` 同策）。──
  let openingProbeSection = ""
  // route-audit on 时的装载结果（opening 候选 = 证据闭集的一部分；off ⇒ 恒 null）
  let openingProbeGroupsForAudit: Awaited<ReturnType<typeof loadOpeningProbeGroups>> | null = null
  if (!v3SectionEnabled("opening-probe", args.evolutionV3 === true)) {
    // WP1：V3 关闭该段。opening-probe 是 run 目录旁档，没有逐局身份可与 E_r 对齐
    // ⇒ 历史代/另一棵树的旁档会借道进入本轮反思。判据见 cli/v3-evidence-input.ts。
    console.log("[v3] opening-probe 段关闭：旁档无逐局身份，无法核对是否属于本轮 E_r")
  } else if (portfolio !== null && args.routeAudit !== "on") {
    console.log("[opening-probe] portfolio 模式：跳过 opening 正证据段（旁档为单树产物，逐层分节为扩展点）")
  } else if (portfolio !== null) {
    // ── portfolio × route-audit（2026-10-27，路线级反思批的消费侧最小接线）──────────
    // 逐组按**生效层**校验：报告 planId 必须等于该组路由生效层（D2：single 路由组 = 该
    // Single 层，general-only 组 = General）的当前 planId。错层/旧代 ⇒ 该组只落降级行，
    // 候选**不得**进入 route-audit 的证据集合（禁止拿 General 报告冒充 Single 对照）。
    // 缺文件 ⇒ 不注入；坏 JSON/version ⇒ 沿用既有降级。单树路径不传 layer ⇒ 文本不变。
    const layerExpectationOf = (label: string) => {
      const singleLabel = singleLabelByGroup.get(label)
      if (singleLabel === undefined) return { layer: "general" as const, planId: plan!.planId }
      const single = portfolio!.singles.find((x) => x.label === singleLabel)
      return { layer: `single:${singleLabel}`, planId: (single?.plan ?? plan!).planId }
    }
    openingProbeGroupsForAudit = await loadOpeningProbeGroups(
      groups.map((g) => ({ label: g.label, dir: g.dir, layer: layerExpectationOf(g.label) })),
      args.side,
    )
    openingProbeSection = formatOpeningProbeSection(openingProbeGroupsForAudit)
    const okGroups = openingProbeGroupsForAudit.filter((g) => g.report !== null).length
    const mismatched = openingProbeGroupsForAudit.filter((g) => g.layerMismatch !== undefined).length
    if (openingProbeSection === "") {
      console.log("[opening-probe] portfolio × route-audit：本侧证据目录无 opening-probe 旁档：不注入（无候选可引用）")
    } else {
      console.log(
        `[opening-probe] portfolio × route-audit：注入 opening 正证据段（${okGroups} 组合法，`
        + `候选 ${countOpeningProbeCandidates(openingProbeGroupsForAudit)} 个（mechanism-* ${countOpeningProbeFlags(openingProbeGroupsForAudit)}）`
        + `${mismatched > 0 ? `，错层降级 ${mismatched} 组` : ""}`
        + `${countDegradedOpeningProbeGroups(openingProbeGroupsForAudit) - mismatched > 0 ? `，其它降级 ${countDegradedOpeningProbeGroups(openingProbeGroupsForAudit) - mismatched} 组` : ""}，`
        + `${openingProbeSection.length} 字符）`,
      )
    }
  } else {
    // 单树同样校验报告归属：raw evidence 里的旧代/错树 sidecar（planId 不符）不得借壳。
    // 与 portfolio 的生效层闸同语义，只是判据从「层 planId」换成「本轮 plan.planId」。
    openingProbeGroupsForAudit = await loadOpeningProbeGroups(
      groups.map((g) => ({ label: g.label, dir: g.dir, planId: plan.planId })),
      args.side,
    )
    openingProbeSection = formatOpeningProbeSection(openingProbeGroupsForAudit)
    if (openingProbeSection === "") {
      console.log("[opening-probe] 本侧证据目录无 opening-probe 旁档：不注入（旧路径逐字节不变）")
    } else {
      console.log(
        `[opening-probe] 注入 opening 正证据段（${openingProbeGroupsForAudit.filter((g) => g.report !== null).length} 组，`
        + `候选 ${countOpeningProbeCandidates(openingProbeGroupsForAudit)} 个（mechanism-* ${countOpeningProbeFlags(openingProbeGroupsForAudit)}）`
        + `${countDegradedOpeningProbeGroups(openingProbeGroupsForAudit) > 0 ? `，降级 ${countDegradedOpeningProbeGroups(openingProbeGroupsForAudit)} 组` : ""}，`
        + `${openingProbeSection.length} 字符）`,
      )
    }
  }
  // ── branch-Q 扫描读数段（W1.4，2026-09-26；接线提案 W1.4-reflect-wiring-proposal.md）──
  //  本侧各组证据 run 目录的 `<dir>/branch-q-scan/branch-q-scan.json`（W1.1 `run-branch-q-scan.ts`
  //  的默认产物）⇒ 首轮 user 消息注入 `# Branch-Q scan`。位置紧随 `# Opening probe`
  //  （同为纯机械证据段、不占模块预算、不跑 CLI 子进程、不跑引擎）。
  //  **无旁档 ⇒ 段为空串**（旧路径 prompt 逐字节不变）；装载失败 ⇒ 一行英文降级说明，不阻断。
  //  纪律：段内明写归因读数是读数、不是强度证据（强度裁决只走 plan:gate / plan:arena）；
  //  候选截断点的 regret 是下界；噪声内点标 n/a。portfolio 模式跳过（单树产物）。
  let branchQScanSection = ""
  if (!v3SectionEnabled("branch-q-scan", args.evolutionV3 === true)) {
    // WP1：V3 关闭该段。branch-Q 扫描是逐决策点的价值读数（价值模型路径产物）=预测估值，
    // 不是 E_r 已执行动作的读数。
    console.log("[v3] branch-Q 扫描段关闭：逐决策点价值读数属预测估值，不由已执行动作直接读出")
  } else if (portfolio !== null) {
    console.log("[branch-q-scan] portfolio 模式：跳过 branch-Q 扫描段（旁档为单树产物，逐层分节为扩展点）")
  } else {
    const branchQScanGroups = await loadBranchQScanGroups(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)
    branchQScanSection = formatBranchQScanSection(branchQScanGroups)
    if (branchQScanSection === "") {
      console.log("[branch-q-scan] 本侧证据目录无 branch-q-scan 旁档：不注入（旧路径逐字节不变）")
    } else {
      console.log(
        `[branch-q-scan] 注入 branch-Q 扫描段（${branchQScanGroups.filter((g) => g.scan !== null).length} 组，`
        + `实测点 ${countBranchQScanPoints(branchQScanGroups)} 个 / blunder ${countBranchQScanBlunders(branchQScanGroups)} 条`
        + `${countDegradedBranchQScanGroups(branchQScanGroups) > 0 ? `，降级 ${countDegradedBranchQScanGroups(branchQScanGroups)} 组` : ""}，`
        + `${branchQScanSection.length} 字符）`,
      )
    }
  }
  // ── late-play 读数段（2026-10-20，P2/P4 批；提案 §8 的落地）────────────────
  //  本侧各组证据 run 目录 → 用 `late-play.ts` 的 `analyzeLatePlay` 重算同一份 P0 读数
  //  （与 `scripts/analysis/late-play/feasibility.ts` **同一调用**，段里数字 = CLI 产物），
  //  逐规则 Top-N（points / B₁ / C₁ / E / W_em=0）+ 合计行 + 口径警句 + 引用引导。
  //  位置紧随 `# Branch-Q scan`（同为纯机械证据段、不占模块预算、不跑 CLI 子进程、零网络）。
  //  **无证据目录/无对局 ⇒ 段为空串**（旧路径 prompt 逐字节不变）；装载失败 ⇒ 一行英文
  //  降级说明，不阻断。portfolio 模式跳过（B₁ 按「一条树的锚点依赖集」定义，逐层归属是
  //  扩展点——与 `# Opening probe` / `# Anchor assertion checks` 同策）。
  //  代价：每组证据目录重算一遍 late-play 读数（实测 10 局 ≈ 3.5s，纯本地读盘）。
  let latePlaySection = ""
  if (portfolio !== null) {
    console.log("[late-play] portfolio 模式：跳过 late-play 读数段（B₁ 按单树锚点依赖集定义，逐层分节为扩展点）")
  } else {
    const latePlayGroups = await loadLatePlayGroups(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)
    latePlaySection = formatLatePlaySection(latePlayGroups)
    if (latePlaySection === "") {
      console.log("[late-play] 本侧证据目录无可用 run 目录：不注入（旧路径逐字节不变）")
    } else {
      console.log(
        `[late-play] 注入 late-play 读数段（${latePlayGroups.filter((g) => g.report !== null).length} 组，`
        + `playCard 点 ${countLatePlayPoints(latePlayGroups)} 个`
        + `${countDegradedLatePlayGroups(latePlayGroups) > 0 ? `，降级 ${countDegradedLatePlayGroups(latePlayGroups)} 组` : ""}，`
        + `${latePlaySection.length} 字符）`,
      )
    }
  }
  // ── 收益读数证据段 + 采纳反馈（提案 A-D 实验开关；两个开关均缺省 off）──────────
  // 合同：output/decision-value-counterfactual-20261110/EXPERIMENT-PROTOCOL.md §6–§7、§8.4。
  // off（默认）时**不计算、不注入、不改反馈** ⇒ prompt 与反馈逐字节等于现行为；
  // on 时两段由 decision-value-reflect.ts 用**同一批证据 run 目录**算出（与离线
  // process-readouts/ 同源），采纳反馈由 decision-value-adoption.ts 按机械可证明性分类。
  let decisionValueSection = ""
  // t15：D 层反馈不再在启动时定稿——每个 draft/final 轮次用**当前工作树**重算（见下方
  // `adoptionFeedbackForTree`），从而让「本轮已删除规则」立即关闭历史 stale finding。
  let decisionValueAdoptionInstances: DecisionValueInstance[] | null = null
  let decisionValueAdoptionRoutes: RouteComparisonRecord[] = []
  if (v3SectionEnabled("decision-value", args.evolutionV3 === true) && (args.decisionValueEvidence || args.decisionValueAdoption)) {
    const decisionValue = await buildDecisionValueReflectSections({
      runDirs: groups.map((g) => g.dir),
      side: args.side,
      routes: args.decisionValueEvidence,
      arm: null,
      cell: null,
    })
    decisionValueSection = args.decisionValueEvidence ? decisionValue.combined : ""
    if (args.decisionValueEvidence) {
      console.log(
        `[decision-value] 注入读数段（${decisionValue.instances.length} 实例，`
        + `${decisionValue.routes.length} 个路线比较点，${decisionValueSection.length} 字符）`,
      )
    }
    if (args.decisionValueAdoption) {
      decisionValueAdoptionInstances = [...decisionValue.instances]
      decisionValueAdoptionRoutes = [...decisionValue.routes]
      console.log(
        `[decision-value] 采纳反馈已装载：候选 ${decisionValue.instances.length} 实例 / `
        + `${decisionValue.routes.length} 个路线点（每轮按当前工作树重算 blockade）`,
      )
    }
    for (const warning of decisionValue.warnings) console.log(`[decision-value] warning: ${warning}`)
  }
  /**
   * D 层采纳反馈（t15 / t2）：每次 draft/final 用**候选工作树**重算。
   *
   * - 开关 off / 未装载读数 ⇒ null（行为与旧实现逐字等同，且不触发任何装载）；
   * - 传 `currentTree` ⇒ 历史 finding 先过「规则是否仍在 / 是否仍产出被指控动作」；
   *   关闭的进 `resolved`（advisory 区），未关闭的继续阻断。
   * - 仍有阻断候选时再挂上 **witness replay 上下文**（t2）：逐条 finding 在自己的原始决策点
   *   上对修订后 `when` 做三态求值，只有明确 `false` 且无 `unknown` 才按
   *   `condition-excludes-witness` 关闭；缺语料 / 对齐失败 / 不可判 ⇒ 保持阻断（同旧行为）。
   *
   * 实现（t9）= `decision-value-witness-replay.ts` 的 `createAdoptionFeedbackResolver`：
   * 缓存/降级/日志都在那里，本文件只注入「语料从哪来」与日志出口。这样 off / 恰好装载一次 /
   * 装载抛错退化 / 逐条证明日志都能在 `run-plan-reflect-wiring.test.ts` 里可执行地钉住
   * （本文件顶层 `await main()`，不能被单测 import）。
   */
  const adoptionFeedbackForTree = createAdoptionFeedbackResolver({
    enabled: args.decisionValueAdoption,
    // WP1：V3 下把这条**估值侧路反馈**的输入面清空（采纳反馈会用估值结论改写 patch 判定）。
    // 注意关闭的只是「反馈」，不是 patch 本身：patch 的合并/累加（原子 patchSet、
    // workingPlan / workingPortfolio）完全走另一条路径，不读本 resolver ⇒ 已累计的
    // patch 不会因为关掉反馈而丢失；静态回放核验（formatPatchVerification，读的是
    // E_r 已执行动作轨迹）照旧回注。非 V3 时本表达式恒等于 `decisionValueAdoptionInstances`
    // ⇒ 默认路径零变。
    instances: v3SectionEnabled("decision-value", args.evolutionV3 === true) ? decisionValueAdoptionInstances : null,
    routes: decisionValueAdoptionRoutes,
    feedbackOf: adoptionFeedbackOf,
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
    /**
     * witness replay 上下文（t2）：只在**真有阻断候选**时才被调用，且 resolver 只调用一次。
     *
     * 取数面 = `ensureGameData()` + `ensureGroupCorpora()`（都是缓存 Promise）：portfolio 臂的
     * zero-hit 证据路径本来就用同一个 `ensureGroupCorpora` 装载同一批 run 目录；单树臂用的是
     * 合并语料 `ensureCorpus`，这里是同一批 run 目录的按组只读读取。装载失败 ⇒ 降级为无上下文，
     * 反馈逐字节保持不变（等价于只给 `currentTree` 的旧行为）。
     * 索引键 = `decisionPointKeyOf(run, game, side, seq)`，`run` = run 目录名（与 D 层实例
     * 的 `run` 同源）；单侧口径 = `args.side` 的语料（与 D 层读数同一侧文件）。
     */
    loadWitnessContext: async (): Promise<WitnessPointOf | null> => {
      const [gameData, corpora] = await Promise.all([ensureGameData(), ensureGroupCorpora()])
      return witnessContextLoaderOf({
        groups: groups.map((group) => ({ label: group.label, dir: group.dir })),
        gameData,
        loadCorpus: async (group) => corpora.get(group.label) ?? null,
      })
    },
  })

  /** 候选 portfolio → `CurrentTree`（general 与各 single 分层；不串层） */
  const currentTreeOfPortfolio = (
    general: unknown,
    singles: ReadonlyArray<{ label: string; plan: unknown }>,
  ): CurrentTree => currentTreeOf({
    general: general as PlanLike,
    singles: singles.map((single) => ({ label: single.label, plan: single.plan as PlanLike })),
  })
  // ── 锚点断言校核（2026-09-08）：author 锚点旁档 × 当前版本重算（同通道注入）──
  let anchorAssertionSection = ""
  if (portfolio !== null) {
    console.log("[anchor-assertions] portfolio 模式：跳过锚点断言校核（锚点树为单树产物，分层 portfolio 无锚点旁档）")
  } else {
    anchorAssertionSection = await buildAnchorAssertionsSection(groups, args.side, plan, cardFace, planVersion)
    if (anchorAssertionSection !== "") console.log(`[anchor-assertions] 注入锚点断言校核段（${anchorAssertionSection.length} 字符）`)
  }
  // ── 替代路线参考（--candidates 旁档；switch_route 换轴素材）──
  // WP1：V3 不装载该旁档（连读都不读）。alternates 是 plan:author 的候选旁档，等同换轴
  // 材料，而 V3 不开放 switch_route；更关键的是旁档没有逐局身份可与 E_r 对齐。
  const alternates = v3SectionEnabled("alternates", args.evolutionV3 === true)
    ? await loadAlternatesForRun(groups, args.side)
    : null
  let alternatesSection = ""
  if (v3SectionEnabled("alternates", args.evolutionV3 === true) === false) {
    console.log("[v3] 替代路线参考段与 switch_route 关闭：候选旁档无逐局身份，且 V3 不开放换轴")
  } else if (portfolio !== null) {
    if (alternates !== null) console.log("[alternates] portfolio 模式：跳过替代路线参考段与 switch_route（单树产物）")
  } else if (alternates !== null) {
    alternatesSection = formatAlternatesSection(alternates, groups.length > 1)
    console.log(`[alternates] 注入替代路线参考段（${alternates.sidecar.candidates.length} 个候选，来源组 ${alternates.groupLabel}）`)
  }
  // ── 外部注记（--note-file；实验性外部知识段，如 A2 跨代归因结论——建议性证据，非权威统计）──
  let noteSection = ""
  if (args.noteFile !== undefined) {
    const noteText = (await readFile(args.noteFile, "utf-8")).trim()
    if (noteText !== "") {
      noteSection = `# Operator-injected notes (external knowledge from the operator — advisory, cross-generational; the authoritative stats for THIS evidence remain the Battle stats section above)\n\n${noteText}`
      console.log(`[note-file] 注入外部注记段（${noteText.length} 字符，来源 ${args.noteFile}）`)
    }
  }
  // ── oracle-lite 聚合读数段（L1-4 解决方案 3，2026-10-09）──────────────────────
  //  本臂**唯一可见**的 oracle 侧通道 = 聚合产物（`plan_eval_summary<.suffix>[.side1].json`
  //  或离线聚合旁档 `plan_eval_summary.oracle-lite[.side1].json`）；逐点 eval 明细一律不读
  //  （口径见 evidence-extract.ts 头注）。非 oracle-lite 臂恒不装配 ⇒ oracle / engine-only
  //  的首轮 user 消息逐字节不变。缺聚合产物 / 装载失败 ⇒ 段内一行降级说明，不阻断。
  let oracleLiteReadouts: Array<Awaited<ReturnType<typeof extractOracleLiteReadout>>> = []
  let oracleLiteSection = ""
  if (oracleLite) {
    oracleLiteReadouts = await Promise.all(groups.map((g) => extractOracleLiteReadout(g.dir, args.side, {
      evalSuffix: args.evalSuffix,
      label: multi ? g.label : undefined,
    })))
    // ②b（同日收尾批）：portfolio 臂的聚合段按**逐组分节 + 逐层归组**装配——组内参与的层
    // = general + 本组路由命中的 single（与 `strengthGatePortfolioGroupsOf`、D6/D2 层路由
    // 同源判据：未命中的 single 层在该 run 里根本没执舵，不该出现在该组的层清单里）。
    // 单树臂**不传 options** ⇒ 渲染逐字节不变。
    const oracleLitePortfolio = portfolio !== null
      ? {
          layersByLabel: new Map(groups.map((g) => {
            const singleLabel = singleLabelByGroup.get(g.label)
            return [g.label, singleLabel !== undefined ? ["general", `single:${singleLabel}`] : ["general"]] as const
          })),
          routedLayerByLabel: new Map(groups.map((g) => {
            const singleLabel = singleLabelByGroup.get(g.label)
            return [g.label, singleLabel !== undefined ? `single:${singleLabel}` : "general"] as const
          })),
        }
      : undefined
    oracleLiteSection = formatOracleLiteAggregateSection(
      oracleLiteReadouts,
      oracleLitePortfolio !== undefined ? { portfolio: oracleLitePortfolio } : undefined,
    )
    console.log(`[oracle-lite] 注入聚合读数段（${oracleLiteReadouts.filter((r) => r.aggregate !== null).length}/${groups.length} 组有聚合产物，逐点明细不读 ${oracleLiteReadouts.reduce((s2, r) => s2 + r.detailCount, 0)} 个${oracleLitePortfolio !== undefined ? "，portfolio 形态逐层归组" : ""}，${oracleLiteSection.length} 字符）`)
  }
  // ── 路线级反思分支的证据集合 + 注入段（`--route-audit on`）────────────────────────
  // 证据集合 = 本轮**实际装载**的引用（规则键来自 hit/thenMiss/budget/oracle 归因；stat 指标
  // 只看该组真有读数的行；opening 候选只来自生效层匹配的合法报告；anchor 只收侧档真实下标；
  // alternate 只收旁档真实候选）。校验时只认这里列出的引用 ⇒「不存在/跨组/错层」引用一律在
  // 工作树修改**之前**被拒。off（缺省）⇒ 不装载、不注入、不构造（零行为差）。
  let routeAuditEvidenceSection = ""
  let routeAuditEvidence: RouteAuditEvidence | null = null
  // WP1：V3 下该分支不可达——`--route-audit on` 在参数面即被拒（见 v3-evidence-input 的
  // 关闭通道表：route 证据依赖 alternates 与 opening 候选，两者在 V3 都不可用）。这里保留
  // 原门控形态，闭合由参数面强制执行（不重复实现第二套判据）。
  if (args.routeAudit === "on") {
    // WP1：V3 关闭 route 证据段（判据同源：v3-evidence-input 的关闭段表）。该段由
    // alternates + opening 候选拼成，两者在 V3 都不可用；`--route-audit on` 本身也在
    // 参数面被拒，这里是第二道结构性闸（保持「不注入」不依赖单一判据）。
    if (!v3SectionEnabled("route-audit-evidence", args.evolutionV3 === true)) {
      console.log("[v3] route 证据段关闭：该段由 alternates 与 opening 候选拼成，两者在 V3 都不可用")
    } else {
      // R3：证据闭集必须与本轮**实际注入的正文**一致。
      // - 锚点断言段在 portfolio 明确跳过（锚点树是单树产物）⇒ 不读侧档、不产 anchor refs；
      // - 替代路线段在 portfolio 明确跳过（`alternatesSection` 恒空、switch_route 被拒）⇒
      //   alternates 传 null，alternate refs 一律不可引用。
      // 单树路径保持原样（anchor / alternates 正文与引用都可装载）。
      const anchorRefsByGroup = portfolio === null
        ? await loadAnchorRefsForRouteAudit(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)
        : null
      const layers = portfolio !== null ? ["general", ...portfolio.singles.map((s) => `single:${s.label}`)] : undefined
      routeAuditEvidence = buildRouteAuditEvidence({
        portfolio: portfolio !== null,
        groups: groups.map((g, i) => ({
          label: g.label,
          summary: g.summary,
          digest: digests[i] !== undefined ? { totalPoints: digests[i].totalPoints, declareEnds: digests[i].declareEnds } : undefined,
          ...(thenMissBudgetByGroup[i] !== undefined ? { thenMissBudget: thenMissBudgetByGroup[i] } : {}),
          // 闭集 = 本轮证据键 ∪ 零命中告警键。后者同样在 scoped verdict 必填域里
          // （verdictCoverageInputOf 的 zeroHitRefs），若不可引用则模型无法用本轮最硬的
          // 缺陷证据（死规则）论证分支：实测 A.on k1/k2/k3 各因此被拒 1 轮（global:45）。
          // 两者都是本文件同轮机械派生，并入不扩大"只有本轮真实证据键可引用"的口径。
          ruleRefs: [...evidenceRuleRefs, ...zeroHitWarningRefs],
          ...(openingProbeGroupsForAudit !== null ? { openingProbe: openingProbeGroupsForAudit.find((x) => x.label === g.label) } : {}),
          ...(anchorRefsByGroup !== null ? { anchorRefs: anchorRefsByGroup.get(g.label) ?? [] } : {}),
        })),
        ...(layers !== undefined ? { layers } : {}),
        alternates: portfolio === null && alternates !== null
          ? alternates.sidecar.candidates.map((c) => ({ index: c.index, chosen: c.index === alternates.sidecar.chosenIndex }))
          : null,
        // P1-7：复合提交的整包绑定必须从**被替换计划**分叉（binding.parentPlanId = 基线 planId）。
        // 审计在改树前提交，故基线 = 装载自文件的计划（portfolio 逐层）。缺该键 ⇒ 复合分支不授权。
        ...(portfolio === null
          ? {
            basePlanId: plan.planId,
            // D4：声明 id 与内容寻址 id 必须一致；不一致 ⇒ 复合分支拒绝并提示重寻址。
            basePlanIdComputed: computePlanId(plan),
          }
          : {
            layerBasePlanIds: Object.fromEntries([
              ["general", portfolio.general.planId] as const,
              ...portfolio.singles.map((s) => [`single:${s.label}`, s.plan.planId] as const),
            ]),
            layerBasePlanIdComputed: Object.fromEntries([
              ["general", computePlanId(portfolio.general)] as const,
              ...portfolio.singles.map((s) => [`single:${s.label}`, computePlanId(s.plan)] as const),
            ]),
          }),
      })
      routeAuditEvidenceSection = formatRouteAuditEvidenceSection(routeAuditEvidence)
      console.log(
        `[route-audit] 注入路线审计证据段（${groups.length} 组；规则键 ${routeAuditEvidence.ruleRefs.size} 个；`
        + `opening 候选 ${routeAuditEvidence.groups.reduce((n, g) => n + g.openingCandidates.length, 0)} 个；`
        + `anchor refs ${routeAuditEvidence.anchorRefs.size} 个；alternates ${routeAuditEvidence.alternates?.length ?? 0} 个；${routeAuditEvidenceSection.length} 字符`
        + `${portfolio !== null ? "；portfolio 未注入锚点/替代路线正文 ⇒ 这两类引用不进闭集" : ""}）`,
      )
    }
  }
  // 压缩提示词 off（控制臂）时 repetitionSection 为空串——按条件段渲染，不留多余空行。
  // 意图网段恒注入（恒非空）：有 `# Repetition stats` 时紧随其后，否则紧随 `# Card-face checks`。
  const user = args.v4Stage1Patch
    ? `${planSection}\n\nObserved evidence: ${JSON.stringify(groups.map((g, i) => ({ group: g.label, games: g.summary.games, wins: g.summary.wins, avgRounds: g.summary.avgRounds, fallbackExamples: evidences[i]!.fallbackLines.slice(0, 2), threatExamples: evidences[i]!.threatLines.slice(0, 2) })))}\nInclude a short predictionPostmortem with your patch. After a successful patch reply with {"action":"final"}; if the harness requests outstanding reviews, put ruleVerdicts in final.result. Never resend a plan.`
    : `${planSection}\n\n${deckContextSection !== "" ? `${deckContextSection}\n\n` : ""}# Battle stats (authoritative; treat these as ground truth)\n\n${statsText}\n\n${oracleLiteSection !== "" ? `${oracleLiteSection}\n\n` : ""}${evidenceText ? `# Decision-point evidence (position-level diagnostic material${args.reflectContext === "on" && traceRetentions.length > 0 ? `; trace-scoped — ${formatTraceRetentionLines(traceRetentions)}` : ""})\n\n${evidenceText}\n\n` : ""}${cardFaceSection}\n\n${repetitionSection !== "" ? `${repetitionSection}\n\n` : ""}${intentMeshSection}\n\n${openingProbeSection !== "" ? `${openingProbeSection}\n\n` : ""}${branchQScanSection !== "" ? `${branchQScanSection}\n\n` : ""}${latePlaySection !== "" ? `${latePlaySection}\n\n` : ""}${decisionValueSection !== "" ? `${decisionValueSection}\n\n` : ""}${metricReportSection !== "" ? `${metricReportSection}\n\n` : ""}${roundEconomySection !== "" ? `${roundEconomySection}\n\n` : ""}${telemetryPushSection !== "" ? `${telemetryPushSection}\n\n` : ""}${anchorAssertionSection !== "" ? `${anchorAssertionSection}\n\n` : ""}${alternatesSection !== "" ? `${alternatesSection}\n\n` : ""}${routeAuditEvidenceSection !== "" ? `${routeAuditEvidenceSection}\n\n` : ""}${noteSection !== "" ? `${noteSection}\n\n` : ""}${defaultModulesText}${patchIntro ? `${patchIntro}\n\n` : ""}Output ${args.patch ? `the first JSON command (${args.routeAudit === "on" ? "route_audit" : "patch"} / request_modules${alternatesSection !== "" && args.routeAudit !== "on" ? " / switch_route" : ""})` : "the ReflectPlanResultV1 JSON"}.`

  const totalN = groups.reduce((s, g) => s + ((g.summary.games as number) ?? 0), 0)
  const totalBlunders = evidences.reduce((s, e) => s + e.blunderLines.length, 0)
  const totalFallbacks = evidences.reduce((s, e) => s + e.fallbackLines.length, 0)
  const digestLines = digests.reduce((s, d) => s + d.lines.length, 0)
  const digestPoints = digests.reduce((s, d) => s + d.totalPoints, 0)
  console.log(`reflecting on ${groups.map((g) => join(g.dir, `plan.side${args.side}.json`)).join(",")} (evidence=${args.evidence}, N=${totalN}, eval=${groups.some((g) => g.evalSummary) ? "yes" : "no"}${oracleLite ? ` (oracle-lite aggregate=${oracleLiteReadouts.filter((r) => r.aggregate !== null).length}/${groups.length} groups)` : ""}, evidence: blunders=${totalBlunders} fallbacks=${totalFallbacks} threats=${evidences.reduce((s, e) => s + e.threatLines.length, 0)}, fullDigest=${digestLines}/${digestPoints}, cardFace=${cardFaceLines.length}, turns=${args.turns}${args.patch ? ", patch" : ""})…`)

  const validCtx = validCtxOf(plan)

  // harness 有界 agent 循环路径（--turns N>1）
  if (args.turns > 1) {
    // 惰性资源（GameData / 回放语料 / 基准回放）与 moduleCtxBase 定义在统计装配之前
    // （M1 需要 whenTrueRefs）；此处直接复用，不再重复声明。

    // ── 修订状态（闭包持有；模型永不重发完整树）──
    let workingPlan: GamePlanV1 = plan
    // portfolio 模式：分层工作闭包（初始 = 装载的 ResolvedPortfolio 结构；legacy 恒 null）
    let workingPortfolio: WorkingPortfolio | null = portfolio !== null
      ? {
          general: portfolio.general,
          singles: portfolio.singles.map((s) => ({
            label: s.label,
            opponentDeckCode: s.opponentDeckCode,
            plan: s.plan,
            ...(s.mode !== undefined ? { mode: s.mode } : {}),
          })),
          ...(portfolio.generalRoutes !== undefined ? { generalRoutes: portfolio.generalRoutes } : {}),
        }
      : null
    // 受控恢复 B3：工作树是否通过正式门（基树按定义通过；每次 gate 结果更新）
    let formalGatePassed = true
    // portfolio 模式的初始快照（patch 前的原 tree——diff/断言基准恒为它，blame 键来自原 run）
    const strict = args.reflectStrictValidation ? new ReflectRawStrict(args.out, { gameVersion: planVersion, deckCode: plan.context.deckCode }) : null
    const initialPortfolio: WorkingPortfolio | null = workingPortfolio
    const initialPortfolioId = portfolio !== null ? portfolio.portfolioId : undefined
    /**
     * 谱系根（2026-10-26，ANALYSIS D10）：某层**上一代已发布计划**的树——恒取装载自 manifest 的
     * 初始 portfolio，**不**随本 run 的工作树推进。finalizeMerged 的 `publishedPlan` 只能来自
     * 这里：旧口径误用工作树（`workingPortfolio.<层>`），多轮 patch 后父链落在无文件的中间树上。
     *
     * 单树模式（portfolio === null）恒不会被 portfolio 分支调用（那两支互斥），故抛错即可；
     * 层缺失同理（工作闭包由初始 portfolio 构造，缺层是本模块的内部不一致）。
     */
    const publishedLayerPlan = (layer: "general" | `single:${string}`): GamePlanV1 => {
      if (portfolio === null) throw new Error(`internal: no published portfolio root for layer ${layer}`)
      if (layer === "general") return portfolio.general
      const label = layer.slice("single:".length)
      const single = portfolio.singles.find((s) => s.label === label)
      if (single === undefined) throw new Error(`internal: published portfolio has no single layer "${label}"`)
      return single.plan
    }
    let patchVerdicts: PatchVerdict[] = []
    let postmortem: string | undefined
    let predictionsOverride: GamePlanV1["predictions"] | undefined
    let lastPatchNote: string | undefined
    let appliedPatchOps = 0
    // ── B3（2026-09-21）：全量稿覆盖累计 patch 的**增量账** ──────────────────
    // 旧口径只把 `appliedPatchOps` 归零（后续确认闸与产出口径正确），但没有任何键记录
    // 「覆盖了多少条 op」⇒ harness.json / replay-report 的 `totalAppliedOps` 仍含被覆盖者，
    // 计数 ≠ 落盘树构成（iter 批 d0 r2 实测覆盖 13 条）。这里累计被覆盖量并在收尾把
    // `overwrittenAppliedOps` / `finalSource` 写进两处产物（既有 `totalAppliedOps` 保留不动）。
    // ── B4 勘误（2026-09-21）──
    // 上面这套账最初把**裸 final**（payload 缺失、以累计 patch 为产出）与显式全量稿同路
    // 处理 ⇒ 裸 final 收尾的 run 被记成 `finalSource = "overwriteDraft"` 且
    // `overwrittenAppliedOps = totalAppliedOps`（skillboost-ab-20260924 实测 ctrl 臂 26/27
    // 单元「100% overwriteDraft」，而落盘树仍带此前各条 patch 的修订内容）。现在两者由
    // `classifyFinalAdoption` 单点判定：只有显式全量稿记账，裸 final 记 "patches" 且不记账。
    let overwrittenPatchOps = 0
    let finalSource: "overwriteDraft" | "patches" | undefined
    // ── L1-4 强度闸留痕（`--strength-gate on`）──────────────────────────────
    // finalGate 单树分支裁决后写入（仅 inconclusive ⇒ 非 null）；off / supported / 未走
    // finalGate（patch 兜底落盘、one-shot 路径）⇒ 恒 null ⇒ 落盘闸不写
    // `plan.sampling.adoptionNote`（增量可选键缺省 = 旧产物形态，读侧按 n/a）。
    // `rejected` 不写键（字面口径：拒就是拒）——该次裁决的全文仍在 `<out>.transcript.jsonl`
    // 的 finalGate feedback 里可审计。
    let strengthGateAdoptionNote: string | null = null
    // ── L1-4 解决方案 2（结果指标 claim 的第二层求值，2026-10-09）──────────────
    // 过程指标 claim 在 patch 合并处即时求值；结果指标 claim（plan.winRate /
    // plan.avgRounds）读的是**配对判据**，静态回放给不出、也不能在合并热路径上跑 20 局
    // ⇒ 合并时只登记为 `deferred`，落盘前用**配对闸裁决读数**回填（`recordResultClaims`）。
    // 陈旧性闸：读数只在该裁决所测的 planId 与落盘树一致时采用（闸之后又被全量稿/补丁
    // 重塑过树 ⇒ 读数作废、条目保持 `deferred`，不落假账）。
    let strengthGateDecision: StrengthGateDecision | null = null
    let strengthGateMeasuredPlanId: string | null = null
    // ── ③ 弃牌自相残杀（2026-10-10）────────────────────────────────────────
    // `burnRetries` = 本 run 已用掉的独立回注次数（预算 = DISCARD_BURN_RETRY_BUDGET，
    // 不占 lint / finalGate 预算）。留痕不记账在这里：落盘前对**最终树**重算差集
    // （`markDiscardBurnRisk`；patch 兜底等其他成型路径也一并覆盖）。
    let burnRetries = 0
    /**
     * ③ patch 合并路径的回注闸（修复批 fix3b，2026-10-10）：对**合并成功后的工作树**
     * 跑 `checkDiscardBurn`（判据内核与 ⑨b advisory / 落盘点同源，见 `patch-burn-gate.ts`），
     * 命中且「独立预算未尽 + `pos.remaining > 0`」⇒ 返回回注行（由 agent-loop 的 patch
     * feedback 通道送回模型）并烧掉这一次独立预算；否则返回空数组（⇒ merge feedback
     * 逐字节不变）。
     *
     * 为什么接在 patch 路径（round2 RUN-LOG §7.3）：原来 ③ 只接在全量稿 / final 载荷
     * 路径，而真机是「patch-only 模型 + 轮次用满 ⇒ 唯一一次载荷检查落在裸 final 的
     * `remaining = 0`」⇒ 回注臂拿不到机会（实测 `burnRetries = 0`，风险 13→12→9 一路
     * 无人回注，随后 9 个 defId 被实跑烧 17 次）。**不撤销已合并的 ops**：回滚比带风险
     * 前进更坏（模型下一轮还能改，落盘点既有留痕会兜住）。
     */
    const patchBurnAdvisoryOf = (trees: ReadonlyArray<{ label?: string; plan: GamePlanV1 }>, pos: AgentLoopTurnPosition | undefined): string[] => {
      const gate = patchBurnGate({ trees, ctx: lintCtx, pos, used: burnRetries })
      if (gate.advisory.length === 0) return []
      burnRetries = gate.used
      if (gate.log !== null) console.log(gate.log)
      return gate.advisory
    }
    // ── switch_route 换轴状态（2026-09-08；仅 --patch harness + alternates 旁档）──
    // routeVerdicts：换轴合成的 ruleVerdicts（进最终 reflection 与消融臂）；
    // graftedThisRun：本 run 已嫁接单元（run 级 ≤2 上限，与候选无关，防路线横跳）；
    // adoptedByCandidate：逐候选已采纳单元（初值取旁档 adoptedUnits）；
    // routeSwitchRecords：换轴审计记录（落 <out>.reflection.json 的 routeSwitches）。
    let routeVerdicts: PatchVerdict[] = []
    const graftedThisRun = new Set<string>()
    const adoptedByCandidate = alternates !== null ? adoptedUnitMap(alternates.sidecar) : new Map<number, Set<string>>()
    const routeSwitchRecords: Array<{ candidateIndex: number; units: string[]; reason: string; falsifiableClaim: string; planId: string; adoptedUnits: string[] }> = []
    /**
     * 原子提交记录（P1-7）：每条成功落地的 `atomicSet` patch 一条。落 reflection sidecar 的
     * `patchSets`（含 `patchSetId` / 整包绑定 / basePlanId / 目标层）；无原子提交 ⇒ 不写键
     * （旧 sidecar 形状逐字节不变）。
     */
    const atomicPatchSets: AtomicPatchSetRecord[] = []
    /** sidecar 的顶层便捷键：最近一次原子提交的 patchSetId（无 ⇒ 不写） */
    const latestPatchSetIdOf = (): string | undefined => atomicPatchSets.at(-1)?.patchSetId
    /** reflection sidecar 的原子提交键组（portfolio / 单树两条落盘路径共用；无 ⇒ 空对象） */
    const atomicPatchSetSidecarKeys = (): { patchSetId?: string; patchSets?: AtomicPatchSetRecord[] } => {
      const latest = latestPatchSetIdOf()
      return atomicPatchSets.length === 0
        ? {}
        : { patchSetId: latest as string, patchSets: atomicPatchSets.map((record) => structuredClone(record)) }
    }
    // ── 路线级反思分支状态（`--route-audit on`；off ⇒ 恒 null ⇒ 零行为差）────────────
    // routeAuditState.audit = 已通过的审计（null = 还没提交）；firstChangeDone 在**第一次真的
    // 修改工作树之前**由各命令路径置位（patch 合并 / 换轴嫁接 / 全量稿被采纳）。
    // routeAuditEvidence 只在本轮确实装载了证据时构造（on 且非 one-shot，见下方装配点）。
    const routeAuditState: RouteAuditRuntimeState | null = args.routeAudit === "on" ? { audit: null, firstChangeDone: false } : null
    /** 审计 + 分支 → 该命令是否允许（在**修改工作树之前**调用；返回 issue 列表供回注） */
    const routeAuditGateOf = (attempt: Parameters<typeof routeAuditGate>[1]): string[] => {
      if (routeAuditState === null) return []
      const gate = routeAuditGate(routeAuditState, attempt)
      return gate.ok ? [] : gate.issues
    }
    /**
     * exact-package 锁拒绝的统一回执：`freeRetry` 让模型在同一 run 的同一轮改交 bare final。
     * 计数器由 agent-loop 的 `maxFreeRetries` 统一约束（与 check 的 freeRetry 共用，有界）。
     * 非 exact 锁 ⇒ 空对象（普通拒绝行为逐字节不变）。
     */
    const exactLockFreeRetry = (): { freeRetry?: true } =>
      routeAuditState?.exactPackageAccepted === true ? { freeRetry: true } : {}
    /**
     * P1-7 复核 2：accepted 的原子提交必须**立即**独立留痕（不能只等最终 reflection——
     * turn-cap salvage 会重写 reflection 的最终结果块，accepted patchSet 可能在落盘产物里丢失）。
     * 每次 atomicSet 成功推进工作树后写一次；后续 salvage / final 都不会删它。
     */
    const acceptedPatchSetPath = acceptedPatchSetPathFor(args.out, portfolio !== null)
    const writeAcceptedPatchSetSidecarOf = async (): Promise<void> => {
      if (atomicPatchSets.length === 0) return
      try {
        const binding = routeAuditState?.audit?.candidatePlanBinding
        await writeAcceptedPatchSetSidecar(
          acceptedPatchSetPath,
          acceptedPatchSetSidecarOf({
            records: atomicPatchSets,
            ...(binding !== undefined ? { binding } : {}),
          }),
        )
      } catch (e) {
        // 已接受的原子提交不回滚（工作树已推进）；sidecar 写入失败必须显式上屏，便于事后补档。
        console.warn(`[accepted-patchset] sidecar 写入失败（已接受的原子提交不回滚）：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    /** exact-package 锁：useCandidateOps 接受后的 accepted planId / 目标层（final 必须保持它） */
    let exactPackageAcceptedRecord: { planId: string; layer?: string } | null = null
    // P0-3：replay-report 累计器——patch 合并处的静态回放核验（逐 op 断言 + fallback 率）
    // 由 transcript 文本升级为结构化落盘；--patch 关闭时恒 null（不落盘）
    const replayReport: ReplayReport | null = args.patch
      ? createReplayReport(plan.planId, portfolio !== null ? portfolio.portfolioId : undefined)
      : null
    /**
     * cf 断言（反事实方案 §4.1）：patch 命令的可选 `counterfactualClaim` → 引擎单步裁决 →
     * 回注一行 statsNote。断言**不阻断**合并（与 falsifiableClaim 同纪律）；读数收进本数组，
     * run 结束时由 cfClaimCountersOf 一次性写进 HarnessStats.counters（cfClaims = 四态之和）。
     *
     * 装配：run 目录（多对手组按 label 前缀）+ args.side + 版本化 GameData（懒加载）。
     * 任何装配/求值异常落 `unparsable` 桶——不静默丢断言，也不把异常当成 no-target。
     */
    const cfClaimEvals: CfClaimEval[] = []
    const cfClaimNoteSuffixOf = async (raw: unknown): Promise<string> => {
      // Retrospective simulator outcomes are not an input to either V3 arm.
      if (args.evolutionV3) return ""
      // 装配与裁决在 cli/cf-claim-io.ts 的 cfClaimPatchSuffixOf（可单测的端到端边界；本处只收集）
      const result = await cfClaimPatchSuffixOf({
        claim: raw,
        groups: groups.length > 0
          ? groups.map((group) => ({ label: group.label, dir: group.dir }))
          : args.runDirs.map((dir) => ({ label: "", dir })),
        side: args.side,
        loadGameData: () => ensureGameData(),
      })
      if (result.evaluation !== undefined) cfClaimEvals.push(result.evaluation)
      return result.suffix
    }
    /**
     * L1-4 解决方案 2：落盘前的结果指标 claim 回填（两处 landing 的 `writeExtraSidecars` 调用）。
     *
     * 读数 = 强度闸裁决（`--strength-gate on`；`off` ⇒ `null` ⇒ 保持 `deferred`），且只在
     * 「裁决所测 planId == 落盘树 planId」时采用（陈旧性闸：闸之后又被全量稿/补丁重塑过树
     * ⇒ 读数作废）。无结果指标 claim ⇒ `recordResultClaims` 不写键（旧产物逐字节不变）。
     */
    const backfillResultClaimsOf = (landedPlanId: string | null): void => {
      if (replayReport === null) return
      const fresh = strengthGateMeasuredPlanId !== null && strengthGateMeasuredPlanId === landedPlanId
      recordResultClaims(replayReport, fresh ? resultReadingOfGate(strengthGateDecision) : null)
    }

    // 提示词家族只认两值：oracle-lite → oracle 家族（见 evidence-extract.promptVariantMode）
    const buildSystem = args.v4Stage1Patch ? compactReflectPatchSystem(true, args.maxPatchOps) : buildReflectSystemPrompt(true, {
      maxTurns: args.turns,
      moduleBudget: args.moduleBudget,
      perTurnModules: args.perTurnModules,
      maxPatchOps: args.maxPatchOps,
    }, args.patch, promptVariantMode(args.evidence), args.compressionPrompt, args.sequenceFields, args.decisionClauses, args.optionSequences, args.routeAudit, args.evolutionV3, args.evolutionV4 === true, args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)

    // WP3 mutation 面：只在本旗标在场时把自述要求段拼到系统提示词**末尾**。
    // 为什么不改 `prompts/*.md`：那些模板有 sha 基线，且不传本旗标的旧臂必须逐字节不变
    // （拼装判据在 `composePopulationMutationSystem` 里，双分支由单测按数据钉住）。
    const rawReflectSystem = composePopulationMutationSystem(buildSystem, args.populationMutationNote)
    const independentLabels = portfolio !== null
      ? portfolio.singles.filter((s) => s.mode === "independent").map((s) => `single:${s.label}`)
      : []
    const allIndependentSingles = portfolio !== null && portfolio.singles.length > 0 && portfolio.singles.every((s) => s.mode === "independent")
    const fixedReflectSystem = args.v3PromptFix || args.v3DefaultOpener || allIndependentSingles
      ? applyV3PromptFixes(rawReflectSystem, {
          defaultOpener: args.v3DefaultOpener === true,
          independentSingle: allIndependentSingles,
        })
      : rawReflectSystem
    const reflectSystem = independentLabels.length > 0 && !allIndependentSingles
      ? `${fixedReflectSystem}\n\n# Independent Single routing notice\n\n- These Singles run in standalone \`mode: "independent"\` (no General fallback, no \`insertBefore\`, require non-empty \`opening.chooseActive\`): ${independentLabels.join(", ")}.`
      : fixedReflectSystem

    // prompt 落盘：泄漏审计可机检（S-M1 验收：engine-only 全程无 oracle 字样进入 prompt）
    const promptOut = portfolio !== null ? join(args.out, "reflect.prompt.txt") : `${args.out}.prompt.txt`
    await mkdir(portfolio !== null ? args.out : dirname(args.out), { recursive: true })
    await writeFile(promptOut, `# SYSTEM\n\n${reflectSystem}\n\n# USER（首轮）\n\n${user}\n`, "utf-8")

    // ── route_audit 命令（`--route-audit on`）：只做校验与保存，**不改工作树** ──────────
    // 校验顺序 = 严格 schema（未知键）→ 证据闭集（存在 / 跨组 / 错层）→ 五分支条件；
    // 任何一条失败 ⇒ 整命令拒绝（没有部分保存）。通过后 `routeAuditState.audit` 定型，
    // 后续每个改动工作树的命令都先过 `routeAuditGateOf`（拒绝时工作树不动）。
    const applyRouteAuditCmd = async (raw: unknown): Promise<{ ok: boolean; issues: string[]; statsNote?: string }> => {
      if (routeAuditState === null) return { ok: false, issues: ["--route-audit was not enabled for this run"] }
      if (routeAuditEvidence === null) return { ok: false, issues: ["internal: route-audit evidence set is not assembled for this run"] }
      if (routeAuditState.audit !== null) {
        return {
          ok: false,
          issues: [`a route_audit was already accepted this run (branch=${routeAuditState.audit.branch}) and the audit is a one-time first step; continue with the change it authorises or final`],
        }
      }
      const checked = validateRouteAuditCommand(raw, routeAuditEvidence)
      if (!checked.ok) return { ok: false, issues: checked.issues }
      routeAuditState.audit = checked.audit
      const summary = formatRouteAuditSummary(checked.audit)
      // 惰性字段（targetLayer / openingSections）被忽略时回注明细：审计仍被接受、分支不变，
      // 但模型下一轮不该再重复写（本轮实测每重复一次就白吃一轮）。
      const advisory = checked.warnings ?? []
      if (advisory.length > 0) console.log(`[route-audit] audit accepted with ignored fields: ${advisory.join(" | ")}`)
      console.log(`[route-audit] audit accepted: ${summary}`)
      return {
        ok: true,
        issues: [],
        statsNote: advisory.length > 0 ? `${summary} (advisory — ${advisory.join("; ")})` : summary,
      }
    }

    const patchOperatorAudit = {
      splitRuleCalls: 0,
      splitRuleValidated: 0,
      demoteToIntentCalls: 0,
      demoteToIntentValidated: 0,
    }
    const notePatchOperators = (cmd: unknown, validated: boolean): void => {
      if (cmd === null || typeof cmd !== "object" || Array.isArray(cmd)) return
      const ops = (cmd as { ops?: unknown }).ops
      if (!Array.isArray(ops)) return
      for (const op of ops) {
        if (op === null || typeof op !== "object" || Array.isArray(op)) continue
        const name = (op as { op?: unknown }).op
        if (name === "split_rule") {
          patchOperatorAudit.splitRuleCalls += 1
          if (validated) patchOperatorAudit.splitRuleValidated += 1
        } else if (name === "demote_to_intent") {
          patchOperatorAudit.demoteToIntentCalls += 1
          if (validated) patchOperatorAudit.demoteToIntentValidated += 1
        }
      }
    }

    const applyPatchCmd = async (cmd: unknown, pos?: AgentLoopTurnPosition): Promise<{ ok: boolean; issues: string[]; freeRetry?: boolean; statsNote?: string; advisoryIssues?: string[]; lintFindings?: PlanLintFinding[] }> => {
      notePatchOperators(cmd, false)
      /**
       * t1：**当前 general/single 工作树的有效引用索引**（`patchAnchorIndexOf`）。
       *
       * - 每次解析都从活的工作树重建 ⇒ 每次成功 patch 之后用的必然是合并后的新树（新增/
       *   删除规则后的键漂移自动反映），不存在「缓存副本过期」这类必须靠多点同步维持的
       *   失效模式；
       * - 只在 `--decision-value-adoption on`（treatment 臂的 D 层开关）时构建：off ⇒
       *   `undefined` ⇒ parse/apply 的**全部错误文案与旧实现逐字节相同**（control 臂零变化）。
       * - 索引只用于**被拒绝时**的错误文案（给同层可用键 + 动作/卡 + 最近候选）；成功路径、
       *   原子性、轮次、采样参数一律不受影响。
       */
      const patchAnchorIndex: PatchAnchorIndex | undefined = args.decisionValueAdoption || args.evolutionV3
        ? patchAnchorIndexOf(workingPortfolio ?? workingPlan, v3)
        : undefined
      /** 合并侧的同源选项（同一索引对象；off ⇒ 空对象 ⇒ applyPlanPatch 的旧文案逐字节不变） */
      const patchFlags = { ...v3, ...(args.evolutionV4 ? { evolutionV4: true } : {}), ...(args.v4Stage1Patch ? { frozenPatchMode: "stage1" as const } : {}) }
      const patchAnchorOpts = {
        ...patchFlags,
        ...(patchAnchorIndex !== undefined ? { anchorIndex: patchAnchorIndex } : {}),
        ...(strict || args.v4Stage1Patch ? { preserveRawFields: true } : {}),
      }
      const parsed = parsePlanPatchCommand(cmd, {
        ...patchFlags,
        maxOps: args.maxPatchOps,
        ...(patchAnchorIndex !== undefined ? { anchorIndex: patchAnchorIndex } : {}),
      })
      if (!parsed.ok) return strict && workingPortfolio
        ? strict.reject("patch", cmd, workingPortfolio, parsed.errors, false)
        : { ok: false, issues: parsed.errors }
      /**
       * P1-7 服务端候选 payload（`atomicSet.useCandidateOps=true`）：模型不得传 ops（parse 已拒），
       * 由 harness 从审计绑定的受测候选里取出 canonical ops + predictions 构造**服务端所有
       * payload** 的有效命令。模型自己的 predictions 仍原样留给 gate 做冲突检测（不同值即拒）。
       * 旧手写 ops 模式（无 useCandidateOps）完全不受影响。
       */
      let effectiveCmd = parsed.cmd
      if (parsed.cmd.atomicSet?.useCandidateOps === true) {
        const binding = routeAuditState?.audit?.branch === "composite_rewrite"
          ? routeAuditState.audit.candidatePlanBinding
          : undefined
        if (binding?.ops === undefined || binding.opsSha256 === undefined) {
          return { ok: false, issues: ["atomicSet.useCandidateOps=true but this audit carries no canonical candidate payload (ops + opsSha256) — re-run plan:opening-probe for this candidate, or use the hand-written ops mode; nothing was changed"] }
        }
        const audited = parsePlanPatchCommand(
          {
            ops: binding.ops,
            ...(binding.predictions !== undefined ? { predictions: binding.predictions as never } : {}),
          },
          { maxOps: MAX_ATOMIC_SET_OPS, ...(args.evolutionV4 ? patchFlags : {}) },
        )
        if (!audited.ok) {
          return { ok: false, issues: audited.errors.map((issue) => `audited candidate payload was rejected by the patch parser: ${issue}`) }
        }
        const auditedSha = patchOpsSha256Of(audited.cmd.ops)
        if (auditedSha !== binding.opsSha256) {
          return { ok: false, issues: [`audited candidate payload recomputes to ops sha256 ${auditedSha}, but the audit binding records ${binding.opsSha256} — refusing to apply a drifted payload; nothing was changed`] }
        }
        effectiveCmd = {
          ...parsed.cmd,
          ops: audited.cmd.ops,
          ...(audited.cmd.predictions !== undefined ? { predictions: audited.cmd.predictions } : {}),
        }
      }
      // 路线审计一致性闸（**在合并之前**）：patch 路径的 op 面（含 revise_opening 的
      // section / layer、以及 P1-7 的 atomicSet 整包绑定与候选 payload）必须与审计分支相符；
      // 不符 ⇒ 整命令拒绝、工作树不动。
      if (routeAuditState !== null) {
        // `entries` / `atomicSet` 必须一起递进闸：opening_rewrite 的首改闸按 section +
        // entries 摘要复现被引用候选的内容；composite_rewrite 的首改闸按 atomicSet 的
        // planId + candidatePlan 复现审计派生的整包绑定。
        // ops = 服务端有效 ops（payload 模式下是审计组）；predictions = **模型原值**，供闸检测冲突。
        const gateIssues = routeAuditGateOf(routeAuditPatchAttemptOf(effectiveCmd.ops, parsed.cmd.atomicSet, parsed.cmd.predictions))
        if (gateIssues.length > 0) return { ok: false, issues: gateIssues, ...exactLockFreeRetry() }
      }
      /**
       * P1-7：原子提交的 predictions 参与合并（只在带 `atomicSet` 的命令上）。
       * 普通 patch 的 `predictions` 仍只经 `predictionsOverride` 在裸 final 时应用（旧行为
       * 逐字节不变）；原子提交声明的是**合并后整包**，受测候选的 predictions 必须能复现，
       * 否则合并结果的 planId 必然对不上。
       */
      const atomicPredictionsOf = (basePredictions: GamePlanV1["predictions"] | undefined): GamePlanV1["predictions"] | undefined =>
        parsed.cmd.atomicSet !== undefined && effectiveCmd.predictions !== undefined
          ? ({ ...basePredictions, ...effectiveCmd.predictions } as GamePlanV1["predictions"])
          : undefined
      if (workingPortfolio !== null) {
        // ── portfolio 目标：分层合并（plan-patch.ts 新重载；ops 带层前缀 general:… / single:<label>:…）──
        const applied = applyPlanPatch(workingPortfolio, effectiveCmd, patchAnchorOpts)
        if (!applied.ok) return strict ? strict.reject("patch", cmd, workingPortfolio, applied.errors, false) : { ok: false, issues: applied.errors }
        if (args.v4Stage1Patch) {
          const data = await ensureGameData()
          const issues = [{ label: "general", plan: applied.portfolio.general }, ...applied.portfolio.singles]
            .flatMap(({ label, plan }) => compactPatchLayerIssues(plan, { ...validCtxOf(plan), data }, args.sequenceFields === "on").map(i => `${label} ${i}`))
          if (issues.length) return { ok: false, issues }
        }
        if (strict) {
          const overrides = effectiveCmd.predictions
          const general = applied.portfolio.general
          const raw = {
            general: overrides === undefined ? general : { ...general, predictions: { ...plan.predictions, ...overrides } },
            singles: applied.portfolio.singles.map((s, i) => ({
              ...s, opponentDeckCode: workingPortfolio!.singles[i]!.opponentDeckCode,
              ...(overrides && parsed.cmd.atomicSet && applied.touchedLayers.includes(`single:${s.label}`)
                ? { plan: { ...s.plan, predictions: { ...s.plan.predictions, ...overrides } } } : {}),
            })),
          }
          if (overrides !== undefined && (!overrides || typeof overrides !== "object" || Array.isArray(overrides))) {
            return strict.reject("patch", cmd, { ...raw, general: { ...general, predictions: overrides } }, ["patch.predictions: expected an object"], true)
          }
          const rejected = await strict.check("patch", cmd, raw)
          if (rejected) return rejected
        }
        // 逐层 finalize：context 接管 + 死规则 auto-repair + sampling + 谱系/planId（每层各自的
        // base/validCtx；predictions 同 legacy：合并进 predictionsOverride 闭包，裸 final 时经
        // revisedPredictions 应用）。
        // 谱系口径（D10）：`publishedPlan` = 上一代已发布层树（publishedLayerPlan，恒取初始
        // portfolio），`workingTreePlanId` = 本次合并前的该层工作树。只有被本命令**触及**的层
        // 才重算/写谱系；未触及层原样保留（旧口径对未触及层也跑 finalize，把它的
        // parentPlanId 写成了自己的 planId——自指链）。
        const touchedLayers = new Set(applied.touchedLayers)
        const genFinal = touchedLayers.has("general")
          ? finalizeMerged(applied.portfolio.general, workingPortfolio.general, args, validCtxOf(workingPortfolio.general), atomicPredictionsOf(workingPortfolio.general.predictions), {
            publishedPlan: publishedLayerPlan("general"),
            workingTreePlanId: workingPortfolio.general.planId,
          })
          : { plan: applied.portfolio.general, dropped: [] as string[] }
        const singlesByLabel = new Map(workingPortfolio.singles.map((s) => [s.label, s]))
        const nextSingles: WorkingPortfolio["singles"] = []
        const issues: string[] = []
        const droppedAll: string[] = []
        // M9（2026-09-19）：分层核验的 warnings 与单树路径同口径回注（legacy 的
        // `; advisory warnings: …`，见本函数 legacy 分支）；此前 portfolio 分支把
        // validate 的 warnings 整体丢弃（成功路径也不上屏）。
        const validationWarnings: string[] = []
        for (const s of applied.portfolio.singles) {
          const old = singlesByLabel.get(s.label)
          if (!old) {
            issues.push(`merged result contains an unknown single layer: ${s.label}`)
            continue
          }
          // 未触及的 Single：**原样写回**（不重算 planId、不写谱系）——manifest 的 lineage
          // 与上代同一 id 正是「本层本轮没变」的读数；重算反而会伪造一代。
          const fin = touchedLayers.has(`single:${s.label}`)
            ? finalizeMerged(s.plan, old.plan, args, validCtxOf(old.plan), atomicPredictionsOf(old.plan.predictions), {
              publishedPlan: publishedLayerPlan(`single:${s.label}`),
              workingTreePlanId: old.plan.planId,
            })
            : { plan: s.plan, dropped: [] as string[] }
          nextSingles.push({ label: s.label, opponentDeckCode: old.opponentDeckCode, plan: fin.plan, ...(old.mode !== undefined ? { mode: old.mode } : {}) })
          droppedAll.push(...fin.dropped)
          const v = validateWithSequence(fin.plan, validCtxOf(fin.plan), args.sequenceFields, args.optionSequences, args.evolutionV3)
          if (!v.ok) issues.push(...v.issues.map((i) => `single:${s.label} ${i.path}: ${i.message}`))
          validationWarnings.push(...v.warnings.map((w) => `single:${s.label} ${w.path} ${w.message}`))
        }
        // ── P1-7 原子提交：整组 op 一次落地 + 声明合并后 planId ─────────────
        // 原子提交只寻址一棵树：portfolio 下必须恰好触及一层，且合并收尾后的 planId 必须
        // 等于声明值；不符 ⇒ 整组拒绝（此时工作树尚未赋值，不产生任何部分应用）。
        let atomicRecord: AtomicPatchSetRecord | null = null
        if (parsed.cmd.atomicSet !== undefined) {
          const touched = [...touchedLayers]
          if (touched.length !== 1) {
            return { ok: false, issues: [`atomicSet commits exactly one tree (one portfolio layer), but this command touches ${touched.length}: [${touched.join(", ")}] — a planId addresses one tree; commit each layer as its own atomic set`] }
          }
          const layerKey = touched[0] as string
          const baseLayerPlan = layerKey === "general"
            ? workingPortfolio.general
            : workingPortfolio.singles.find((s) => `single:${s.label}` === layerKey)?.plan
          const mergedLayerPlan = layerKey === "general"
            ? genFinal.plan
            : nextSingles.find((s) => `single:${s.label}` === layerKey)?.plan
          if (baseLayerPlan === undefined || mergedLayerPlan === undefined) {
            return { ok: false, issues: [`atomicSet: touched layer ${layerKey} could not be resolved to a merged tree (internal inconsistency); nothing was applied`] }
          }
          const commit = atomicSetCommitOf({
            atomicSet: parsed.cmd.atomicSet,
            basePlanId: baseLayerPlan.planId,
            mergedPlanId: mergedLayerPlan.planId,
            ops: effectiveCmd.ops,
            layer: layerKey,
          })
          if (!commit.ok) return { ok: false, issues: commit.errors }
          atomicRecord = commit.record
        }
        const gv = validateWithSequence(genFinal.plan, validCtxOf(genFinal.plan), args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
        if (args.evolutionV3) issues.push(...portfolioCrossLayerIssues({ general: genFinal.plan, singles: nextSingles }, crossLayerV3).map(i => `${i.layerLabel} ${i.path}: ${i.message}`))
        if (!gv.ok) issues.push(...gv.issues.map((i) => `general ${i.path}: ${i.message}`))
        validationWarnings.push(...gv.warnings.map((w) => `general ${w.path} ${w.message}`))
        // 受控恢复（--formal-gate-feedback on）：合并后的候选 portfolio 先过一遍与 tournament
        // 正式门相同的 loadPortfolioWithValidation（card_tag 闭集/版本数据），错误作为 issues
        // 回注；缺省 off 时整段不执行（legacy 逐字节不变）。
        if (args.formalGateFeedback) {
          const formalIssues = await formalPortfolioGateIssues({ general: genFinal.plan, singles: nextSingles })
          formalGatePassed = formalIssues.length === 0
          if (formalIssues.length > 0) return { ok: false, issues: formalIssues }
        }
        if (issues.length > 0) return { ok: false, issues }
        const lint = [
          ...lintPlan(genFinal.plan, lintCtx, lintOpts),
          ...nextSingles.flatMap((s) => lintPlan(s.plan, lintCtx, lintOpts).map((f) => ({ ...f, path: `single:${s.label} ${f.path}` }))),
        ]
        // 静态回放核验：分层矩阵（base = 初始 portfolio，blame 键来自原 run 的 eval 归因）
        const corpora = await ensureGroupCorpora()
        const gd = await ensureGameData()
        const groupInputs: PortfolioReplayGroupInput[] = groups.map((g) => ({
          label: g.label,
          ...v3,
          singleLabel: singleLabelByGroup.get(g.label),
          corpus: corpora.get(g.label)!,
        }))
        const nextPortfolio: WorkingPortfolio = {
          general: genFinal.plan,
          singles: nextSingles,
          ...(workingPortfolio.generalRoutes !== undefined ? { generalRoutes: workingPortfolio.generalRoutes } : {}),
        }
        const baseReplay = replayPortfolio(initialPortfolio!, groupInputs, gd)
        const nextReplay = replayPortfolio(nextPortfolio, groupInputs, gd)
        const assertions = verifyPortfolioPatchAssertions(applied.appliedOps, groupInputs, initialPortfolio!, nextPortfolio, gd)
        // 波 2：opening 命中面 diff（逐组按 D2 的生效层取树；语料 = 该组 opening 点）
        const openingDiff = openingReplayDiff(groupInputs.map((gi) => ({
          corpus: gi.corpus,
          basePlan: openingLayerPlanOf(initialPortfolio!, gi),
          nextPlan: openingLayerPlanOf(nextPortfolio, gi),
          baseChain: portfolioChainInputOf(initialPortfolio!, gi),
          nextChain: portfolioChainInputOf(nextPortfolio, gi),
          label: `${gi.label}:`,
        })), gd)
        // P3 交付物 ④：mesh claim 的机械求值（trace/静态读数；与 `# Intent mesh` 段同源）
        const meshClaims = evaluateMeshClaims(applied.appliedOps.map((o) => o.falsifiableClaim), meshClaimContexts)
        // P0-3：本条 patch 命令的核验记录进 replay-report（聚合 + 逐对手组 fallback 率）
        replayReport && recordPatchReplay(replayReport, {
          opsCount: applied.appliedOps.length,
          assertions,
          meshClaims,
          fallbackRate: { base: portfolioFallbackRate(baseReplay), next: portfolioFallbackRate(nextReplay) },
          groups: groups.map((g) => ({
            label: g.label,
            fallbackRate: {
              base: baseReplay.perGroup[g.label]?.replay.fallbackRate ?? 0,
              next: nextReplay.perGroup[g.label]?.replay.fallbackRate ?? 0,
            },
          })),
          // M10：逐组语料缺口透传（文本侧 formatCorpusGapNote 的机器可读版本）
          corpusDiagnostics: portfolioCorpusDiagnosticsRecord(groups.map((g) => ({
            label: g.label,
            base: baseReplay.perGroup[g.label]?.replay.corpusDiagnostics,
            next: nextReplay.perGroup[g.label]?.replay.corpusDiagnostics,
          }))),
          // 波 2：opening 命中面读数（文本侧同一读数的机器可读版本）
          openingReplay: openingDiff,
        })
        // WP1：V3 只回注「实际应用的 op 数 + 静态阻断诊断」。base→next 静态回放、逐 op
        // 断言、opening 命中面差值都是**未实打候选行为的预测（反事实）**，不得进模型输入；
        // 它们仍完整写进上面的 replayReport（离线审计面），patch 累计也照旧。
        lastPatchNote = args.evolutionV3 === true
          ? formatV3PatchFeedback({
            appliedOps: applied.appliedOps.length,
            blocking: splitLintFindings(lint).blocking,
          })
          : formatPortfolioPatchVerification({ opsCount: applied.appliedOps.length, assertions, base: baseReplay, next: nextReplay, lintFindings: splitLintFindings(lint).blocking, openingDiff })
            + `\n\n${formatMeshClaimNote(meshClaims)}`
            + await cfClaimNoteSuffixOf(parsed.cmd.counterfactualClaim)
        workingPortfolio = nextPortfolio
        // 原子提交成功：记录 patchSetId（落 reflection sidecar；不进计划 / planId），并**立即**
        // 写独立 accepted-patchset sidecar（salvage 不得覆盖/丢失）。
        if (atomicRecord !== null) {
          atomicPatchSets.push(atomicRecord)
          await writeAcceptedPatchSetSidecarOf()
          // 锁的是**受测整包**：useCandidateOps 或手写 atomicSet.candidatePlan 都算；
          // 裸 atomicSet（无 candidatePlan）只是原子性机制，不锁。
          if (parsed.cmd.atomicSet?.candidatePlan !== undefined) {
            if (routeAuditState !== null) routeAuditState.exactPackageAccepted = true
            exactPackageAcceptedRecord = { planId: atomicRecord.planId, ...(atomicRecord.layer !== undefined ? { layer: atomicRecord.layer } : {}) }
          }
        }
        // 工作树已改：route-audit 的「首次变更」闸从此只放行后续局部 op
        if (routeAuditState !== null) routeAuditState.firstChangeDone = true
        patchVerdicts.push(...applied.verdicts)
        appliedPatchOps += applied.appliedOps.length
        notePatchOperators({ ops: applied.appliedOps }, true)
        // B3：本条 patch 是最近一次塑造工作树的操作 ⇒ 落盘来源记 patches（覆盖后重 patch 亦然）
        finalSource = "patches"
        if (parsed.cmd.predictionPostmortem) postmortem = parsed.cmd.predictionPostmortem
        if (effectiveCmd.predictions) predictionsOverride = { ...plan.predictions, ...effectiveCmd.predictions }
        const droppedNote = droppedAll.length > 0
          ? `note: ${autoRepairNote(droppedAll)}`
          : ""
        const warnNote = validationWarnings.length > 0 ? `; advisory warnings: ${validationWarnings.join("; ")}` : ""
        // ③ patch 合并路径的弃牌自相残杀回注（修复批 fix3b）：判定对象 = 合并后的**工作树**
        // （general + 各 single 层逐层判定；行前缀与 merge 期 lint 同形）。命中且还有下一次
        // 机会 ⇒ 并入本轮回注（`advisoryIssues`）并烧掉一次独立预算；**不改 `ok`**（ops 不回滚）。
        const burnAdvisory = patchBurnAdvisoryOf([
          { label: "general", plan: genFinal.plan },
          ...nextSingles.map((s) => ({ label: `single:${s.label}`, plan: s.plan })),
        ], pos)
        const debtNote = scopedVerdictDebtNote()
        return {
          ok: true,
          issues: [],
          lintFindings: lint,
          ...(burnAdvisory.length > 0 ? { advisoryIssues: burnAdvisory } : {}),
          statsNote: `merged general rules=${genFinal.plan.rules?.length ?? 0}, phases=${genFinal.plan.phases?.length ?? 0}, fallback=${genFinal.plan.fallback?.policy}, planId=${genFinal.plan.planId}; singles=${nextSingles.map((s) => `${s.label}:${s.plan.planId}`).join(",") || "(empty)"}${droppedNote ? `; ${droppedNote}` : ""}${warnNote}\n\n${lastPatchNote}${debtNote !== null ? `\n\n${debtNote}` : ""}`,
        }
      }
      // legacy 单树路径（逐字节不变）
      const applied = applyPlanPatch(workingPlan, effectiveCmd, patchAnchorOpts)
      if (!applied.ok) return { ok: false, issues: applied.errors }
      if (args.v4Stage1Patch) {
        const issues = compactPatchLayerIssues(applied.plan, { ...validCtx, data: await ensureGameData() }, args.sequenceFields === "on")
        if (issues.length) return { ok: false, issues }
      }
      // 授权边界收尾：parent/createdAt/context 强制接管 + 死规则 auto-repair + planId
      // 谱系（D10）：published = 初始装载的计划（`plan`）；直接工作树 = 本次合并前的 workingPlan
      //（首条 patch 时它就是上代文件本身 ⇒ 不写 derivedFrom；后续 patch 时它是无文件的中间树 ⇒
      // derivedFrom = 它的 planId，parentPlanId 仍恒指上代文件）。
      const finalized = finalizeMerged(applied.plan, plan, args, validCtx, atomicPredictionsOf(plan.predictions), {
        publishedPlan: plan,
        workingTreePlanId: workingPlan.planId,
      })
      // ── P1-7 原子提交（单树）：声明合并后 planId 必须等于收尾后按内容寻址重算的值；
      // 不符 ⇒ 整组拒绝（`workingPlan` 尚未赋值 ⇒ 工作树不动、无部分应用）。
      let atomicRecord: AtomicPatchSetRecord | null = null
      if (parsed.cmd.atomicSet !== undefined) {
        const commit = atomicSetCommitOf({
          atomicSet: parsed.cmd.atomicSet,
          basePlanId: workingPlan.planId,
          mergedPlanId: finalized.plan.planId,
          ops: effectiveCmd.ops,
        })
        if (!commit.ok) return { ok: false, issues: commit.errors }
        atomicRecord = commit.record
      }
      const validation = validateWithSequence(finalized.plan, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
      if (!validation.ok) {
        return { ok: false, issues: validation.issues.map((i) => `${i.path}: ${i.message}`) }
      }
      const lint = lintPlan(finalized.plan, lintCtx, lintOpts)
      // 静态回放核验：diff 基准恒为原计划（blame 键来自原 run 的 eval 归因）
      const corpus = await ensureCorpus()
      const gd = await ensureGameData()
      const baseReplay = await ensureBaseReplay(corpus, gd)
      const nextReplay = replayPlan(finalized.plan, corpus, gd)
      const assertions = verifyPatchAssertions(applied.appliedOps, corpus, plan, finalized.plan, gd)
      // 波 2：opening 命中面 diff（base = 原计划 / next = 合并后树；语料 = 本侧 opening 点）
      const openingDiff = openingReplayDiff([{ corpus, basePlan: plan, nextPlan: finalized.plan }], gd)
      // P3 交付物 ④：mesh claim 的机械求值（trace/静态读数；与 `# Intent mesh` 段同源）
      const meshClaims = evaluateMeshClaims(applied.appliedOps.map((o) => o.falsifiableClaim), meshClaimContexts)
      // P0-3：本条 patch 命令的核验记录进 replay-report（schema 见 cli/replay-report.ts）
      replayReport && recordPatchReplay(replayReport, {
        opsCount: applied.appliedOps.length,
        assertions,
        meshClaims,
        fallbackRate: { base: baseReplay.fallbackRate, next: nextReplay.fallbackRate },
        // M10：语料缺口透传（文本侧 formatCorpusGapNote 的机器可读版本）
        corpusDiagnostics: corpusDiagnosticsRecord(baseReplay.corpusDiagnostics, nextReplay.corpusDiagnostics),
        // 波 2：opening 命中面读数
        openingReplay: openingDiff,
      })
      // WP1：V3 只回注「实际应用的 op 数 + 静态阻断诊断」（同 portfolio 分支的判据；
      // 反事实回放/断言/opening 差值只进离线 replayReport，不进模型输入）。
      lastPatchNote = args.evolutionV3 === true
        ? formatV3PatchFeedback({
          appliedOps: applied.appliedOps.length,
          blocking: splitLintFindings(lint).blocking,
        })
        : formatPatchVerification({ opsCount: applied.appliedOps.length, assertions, base: baseReplay, next: nextReplay, lintFindings: splitLintFindings(lint).blocking, openingDiff })
          + `\n\n${formatMeshClaimNote(meshClaims)}`
          + await cfClaimNoteSuffixOf(parsed.cmd.counterfactualClaim)
      workingPlan = finalized.plan
      // 原子提交成功：记录 patchSetId（落 reflection sidecar；不进计划 / planId），并**立即**
      // 写独立 accepted-patchset sidecar（salvage 不得覆盖/丢失）。
      if (atomicRecord !== null) {
        atomicPatchSets.push(atomicRecord)
        await writeAcceptedPatchSetSidecarOf()
        // 锁的是**受测整包**：useCandidateOps 或手写 atomicSet.candidatePlan 都算；
        // 裸 atomicSet（无 candidatePlan）只是原子性机制，不锁。
        if (parsed.cmd.atomicSet?.candidatePlan !== undefined) {
          if (routeAuditState !== null) routeAuditState.exactPackageAccepted = true
          exactPackageAcceptedRecord = { planId: atomicRecord.planId }
        }
      }
      if (routeAuditState !== null) routeAuditState.firstChangeDone = true
      patchVerdicts.push(...applied.verdicts)
      appliedPatchOps += applied.appliedOps.length
      notePatchOperators({ ops: applied.appliedOps }, true)
      // B3：本条 patch 是最近一次塑造工作树的操作 ⇒ 落盘来源记 patches（覆盖后重 patch 亦然）
      finalSource = "patches"
      if (parsed.cmd.predictionPostmortem) postmortem = parsed.cmd.predictionPostmortem
      if (effectiveCmd.predictions) predictionsOverride = { ...plan.predictions, ...effectiveCmd.predictions }
      const droppedNote = finalized.dropped.length > 0
        ? `note: ${autoRepairNote(finalized.dropped)}`
        : ""
      const warnNote = validation.warnings.length > 0
        ? `; advisory warnings: ${validation.warnings.map((w) => `${w.path} ${w.message}`).join("; ")}`
        : ""
      // ③ patch 合并路径的弃牌自相残杀回注（修复批 fix3b；判据/预算/留痕分工见
      // `patch-burn-gate.ts` 与 `patchBurnAdvisoryOf` 的注释）。单树 ⇒ 无层前缀，回注行
      // 逐字节等于 `checkDiscardBurn` 的 issues；无风险 ⇒ 返回空数组、本对象逐字节不变。
      const burnAdvisory = patchBurnAdvisoryOf([{ plan: finalized.plan }], pos)
      const debtNote = scopedVerdictDebtNote()
      return {
        ok: true,
        issues: [],
        lintFindings: lint,
        ...(burnAdvisory.length > 0 ? { advisoryIssues: burnAdvisory } : {}),
        statsNote: `merged rules=${workingPlan.rules?.length ?? 0}, phases=${workingPlan.phases?.length ?? 0}, fallback=${workingPlan.fallback?.policy}, planId=${workingPlan.planId}${droppedNote ? `; ${droppedNote}` : ""}${warnNote}\n\n${lastPatchNote}${debtNote !== null ? `\n\n${debtNote}` : ""}`,
      }
    }

    // ── switch_route：换轴单元级嫁接（决定稿 2026-09-08；仅 legacy 单树 + alternates 旁档）──
    const applyRouteSwitchCmd = async (cmd: RouteSwitchCommand): Promise<{ ok: boolean; issues: string[]; freeRetry?: boolean; statsNote?: string; lintFindings?: PlanLintFinding[] }> => {
      if (alternates === null) {
        return { ok: false, issues: ["this run has no alternates sidecar (plan.side<N>.alternates.json); switch_route is unavailable"] }
      }
      // 路线审计一致性闸（**在嫁接之前**）：route_switch 分支要求首次变更恰为审计里
      // 承诺的 candidateIndex + units；其它分支一律拒绝换轴。不符 ⇒ 工作树不动。
      if (routeAuditState !== null) {
        const gateIssues = routeAuditGateOf({
          kind: "switch_route",
          candidateIndex: Number(cmd.candidateIndex),
          units: Array.isArray(cmd.units) ? (cmd.units as unknown[]).map(String) : [],
        })
        if (gateIssues.length > 0) return { ok: false, issues: gateIssues, ...exactLockFreeRetry() }
      }
      const sidecar = alternates.sidecar
      const candidateIndex = Number(cmd.candidateIndex)
      const candidate = sidecar.candidates.find((c) => c.index === candidateIndex)
      if (!Number.isInteger(candidateIndex) || candidate === undefined) {
        return { ok: false, issues: [`candidateIndex ${JSON.stringify(cmd.candidateIndex)} is not a valid candidate (available: ${sidecar.candidates.map((c) => c.index).join("/")})`] }
      }
      if (candidateIndex === sidecar.chosenIndex) {
        return { ok: false, issues: [`candidateIndex=${candidateIndex} is the tree already adopted by this run (chosenIndex) — pick another candidate to switch routes`] }
      }
      const reason = typeof cmd.reason === "string" ? cmd.reason.trim() : ""
      if (reason === "") return { ok: false, issues: ["switch_route is missing reason (must cite concrete evidence / route argument)"] }
      const claim = typeof cmd.falsifiableClaim === "string" ? cmd.falsifiableClaim.trim() : ""
      if (claim === "") return { ok: false, issues: ["switch_route is missing falsifiableClaim (a route switch is a single-variable arm; the ablation pipeline must be able to verify it)"] }
      const guard = checkGraftUnits(candidate.plan, cmd.units, {
        adopted: adoptedByCandidate.get(candidateIndex),
        graftedThisRun,
        maxUnits: 2,
        // GamePlanV2：intent:<id> 嫁接的边闭合性核验需要工作树（§4.6）
        working: workingPlan,
      })
      if (!guard.ok) return { ok: false, issues: guard.errors }
      const { plan: grafted, applied } = applyRouteGraft(workingPlan, candidate.plan, guard.units)
      if (applied.length === 0) {
        return { ok: false, issues: ["units produced no graft (check the unit syntax and the phaseIds in the candidate tree)"] }
      }
      // 收尾：context/谱系接管 + 死规则 auto-repair + sampling + planId
      const finalized = finalizeMerged(grafted, plan, args, validCtx, undefined, {
        publishedPlan: plan,
        workingTreePlanId: workingPlan.planId,
      })
      const validation = validateWithSequence(finalized.plan, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
      if (!validation.ok) {
        return { ok: false, issues: validation.issues.map((i) => `${i.path}: ${i.message}`) }
      }
      const lint = lintPlan(finalized.plan, lintCtx, lintOpts)
      // 静态回放：diff 基准 = 嫁接前工作树（连续嫁接时逐次可比，而非恒对原始 plan）
      const corpus = await ensureCorpus()
      const gd = await ensureGameData()
      const baseReplay = replayPlan(workingPlan, corpus, gd)
      const nextReplay = replayPlan(finalized.plan, corpus, gd)
      // 波 2：换轴嫁接也可能动 opening 单元（plan-graft 的 opening 单元）⇒ 同一读数
      const openingDiff = openingReplayDiff([{ corpus, basePlan: workingPlan, nextPlan: finalized.plan }], gd)
      if (replayReport) {
        recordPatchReplay(replayReport, {
          opsCount: applied.length,
          assertions: [],
          fallbackRate: { base: baseReplay.fallbackRate, next: nextReplay.fallbackRate },
          // M10：换轴核验同样透传语料缺口（基准 = 嫁接前工作树）
          corpusDiagnostics: corpusDiagnosticsRecord(baseReplay.corpusDiagnostics, nextReplay.corpusDiagnostics),
          openingReplay: openingDiff,
        })
      }
      // WP1：V3 下换轴（switch_route）本身已不可达（alternates 段与 --route-audit 都关闭），
      // 这里仍按同一口径只回注 op 数与静态阻断诊断，避免将来重开换轴时把反事实回放带回来。
      const verification = args.evolutionV3 === true
        ? formatV3PatchFeedback({ appliedOps: applied.length, blocking: splitLintFindings(lint).blocking })
        : formatPatchVerification({ opsCount: applied.length, assertions: [], base: baseReplay, next: nextReplay, lintFindings: splitLintFindings(lint).blocking, openingDiff })
      // verdict 合成：换轴进 ruleVerdicts（ruleRef = 链锚点；opening/fallback 的消融臂为扩展点）
      for (const unit of applied) {
        const ruleRef = unit === "opening" ? "opening" : unit === "fallback" ? "fallback" : unit === "rules" ? "global" : unit
        routeVerdicts.push({
          ruleRef,
          verdict: "revise",
          justification: `route switch (candidate ${candidateIndex} | ${candidate.archetype}): ${reason}`,
          falsifiableClaim: claim,
          source: "patch",
        })
      }
      workingPlan = finalized.plan
      if (routeAuditState !== null) routeAuditState.firstChangeDone = true
      // B3：换轴嫁接同样让产物脱离「纯全量稿」口径 ⇒ 落盘来源记 patches（累计修订）
      finalSource = "patches"
      for (const unit of applied) {
        graftedThisRun.add(unit)
        const adopted = adoptedByCandidate.get(candidateIndex) ?? new Set<string>()
        adopted.add(unit)
        adoptedByCandidate.set(candidateIndex, adopted)
      }
      routeSwitchRecords.push({
        candidateIndex,
        units: [...applied],
        reason,
        falsifiableClaim: claim,
        planId: finalized.plan.planId,
        adoptedUnits: [...(adoptedByCandidate.get(candidateIndex) ?? [])],
      })
      const graftNote = `route graft: candidate ${candidateIndex} (${candidate.archetype}) units [${applied.join(" / ")}] → planId=${finalized.plan.planId} (parent=${plan.planId}; ${graftedThisRun.size}/2 units used this run)`
      const droppedNote = finalized.dropped.length > 0
        ? `note: ${autoRepairNote(finalized.dropped)}`
        : ""
      lastPatchNote = `${graftNote}${droppedNote ? `\n${droppedNote}` : ""}\n\n${verification}`
      // 换轴嫁接同样是"改树"：route_switch 分支的首次变更就是嫁接，之后模型可能直接
      // final 不再 patch —— 不在这里回注，该分支就一次都看不到欠账清单（审查 F2）。
      const debtNote = scopedVerdictDebtNote()
      return {
        ok: true,
        issues: [],
        lintFindings: lint,
        statsNote: debtNote !== null ? `${lastPatchNote}\n\n${debtNote}` : lastPatchNote,
      }
    }

    const declaredVerdictRefs = workingPortfolio !== null
      ? new Set<string>([
          ...collectRuleKeys(workingPortfolio.general, { kind: "general" }, v3),
          ...workingPortfolio.singles.flatMap((s) => [...collectRuleKeys(s.plan, { kind: "single", label: s.label }, v3)]),
        ])
      : collectRuleKeys(plan)
    const verdictCoverageInputOf = (result: ReflectResult) => {
      const changedRefs = new Set<string>([
        ...patchVerdicts.filter((v) => v.verdict !== "keep").map((v) => v.ruleRef),
        ...routeVerdicts.map((v) => v.ruleRef),
        ...(result.ruleVerdicts ?? []).filter((v) => v.verdict !== "keep").map((v) => String(v.ruleRef ?? "")).filter((ref) => ref.length > 0),
      ])
      return {
        declaredRefs: declaredVerdictRefs,
        changedRefs,
        zeroHitRefs: zeroHitWarningRefs,
        evidenceRefs: evidenceRuleRefs,
      }
    }
    const verdictCoverageIssuesOf = (result: ReflectResult): string[] =>
      ruleVerdictCoverageIssues(result.ruleVerdicts, verdictCoverageInputOf(result))

    /**
     * 改树后 / final 前回注「结束前还缺哪些 scoped verdict」。
     *
     * 动机（2026-10-29 收敛修复，2026-11-11 t2 扩到 treatment 臂）：欠账只在最后一轮 final
     * 被拒时才暴露，此时已无轮次可修，运行以 turn_cap_draft 结束并判为 salvage、不可采纳。
     * A 卡组 30 条规则全部有读数，必填域 31 条，模型每次都只交它改过的那些。把欠账摊到每次
     * 改树之后与每次 draft/final 被拒时回注，模型就能在还有轮次时补齐。
     *
     * 两条渲染通道（**同一判据** `coverageProblemsOf`）：
     * - `--route-audit on` ⇒ 旧文案 `formatScopedVerdictDebtNote`（截断 12 条 + 指向
     *   `# Route audit evidence` 段），**逐字节不变**；
     * - `--decision-value-adoption on`（treatment 臂；D 层）⇒ `formatScopedVerdictDebtEntries`：
     *   逐条列出**全部**必填键 + 来源（changed / zero-hit / evidence / 显式复核）+ 仍缺什么；
     *   该臂没有 route-audit 证据段可指，所以不做「只列前 12 条 + 去别处看」的截断。
     *
     * 两个开关都 off（control 臂）恒返回 null ⇒ 反馈文本逐字节不变。
     * 判据与 `ruleVerdictCoverageIssues` 完全同源（`pendingScopedReview*` 共用
     * `coverageProblemsOf`），因此"欠账为空"等价于收尾覆盖检查不会报缺失；提前显示**不放宽**它。
     *
     * @param extraVerdicts 本稿随 draft/final 提交的 verdicts（final 前路径用；合并进判定与
     *   changedRefs ⇒ 与收尾那一次覆盖检查的输入一致）。patch 成功路径不传。
     */
    const scopedVerdictDebtNote = (extraVerdicts: readonly RuleVerdictLike[] = []): string | null => {
      if (routeAuditState === null && !args.decisionValueAdoption && args.evolutionV3 !== true) return null
      const verdicts = [...patchVerdicts, ...routeVerdicts, ...extraVerdicts]
      const changedRefs = new Set<string>([
        ...patchVerdicts.filter((v) => v.verdict !== "keep").map((v) => v.ruleRef),
        ...routeVerdicts.map((v) => v.ruleRef),
        ...extraVerdicts
          .filter((v) => v.verdict !== "keep")
          .map((v) => (typeof v.ruleRef === "string" ? v.ruleRef : ""))
          .filter((ref) => ref.length > 0),
      ])
      const input = {
        declaredRefs: declaredVerdictRefs,
        changedRefs,
        zeroHitRefs: zeroHitWarningRefs,
        evidenceRefs: evidenceRuleRefs,
      }
      if (args.decisionValueAdoption || args.evolutionV3 === true) {
        return formatScopedVerdictDebtEntries(pendingScopedReviewEntries(verdicts, input), { changedRefs: [...changedRefs] })
      }
      return formatScopedVerdictDebtNote(pendingScopedReviewRefs(verdicts, input))
    }

    /** 本稿随 draft/final 提交的 ruleVerdicts（畸形载荷 ⇒ 空数组；不抛） */
    const submittedRuleVerdictsOf = (payload: unknown): RuleVerdictLike[] => {
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return []
      const list = (payload as { ruleVerdicts?: unknown }).ruleVerdicts
      return Array.isArray(list) ? (list as RuleVerdictLike[]) : []
    }

    /**
     * final 前路径（t2）：draft/final 被拒时把**当前仍欠的 scoped verdict**一并回注。
     *
     * 只在 `--decision-value-adoption on` 时包裹（route-audit 臂的拒绝文案逐字节不变）。
     * 判定输入 = 累计 patch/换轴判定 + **本稿提交的判定** ⇒ 与收尾覆盖检查看到的是同一批输入。
     * 只追加文本：`ok` 不变（仍由同一判据拒绝）、轮次不变、不放宽任何硬门。
     */
    const withScopedVerdictDebtOf = (
      inner: (action: "draft" | "final", payload: unknown, pos?: AgentLoopTurnPosition) => Promise<PayloadCheck<ReflectCandidate>>,
    ) => async (action: "draft" | "final", payload: unknown, pos?: AgentLoopTurnPosition): Promise<PayloadCheck<ReflectCandidate>> => {
      const checked = await inner(action, payload, pos)
      if (checked.ok || (!args.decisionValueAdoption && args.evolutionV3 !== true)) return checked
      const debt = scopedVerdictDebtNote(submittedRuleVerdictsOf(payload))
      if (debt === null) return checked
      return { ...checked, issues: [...checked.issues, debt] }
    }

    /**
     * keep 分支的 `planId` 不变闸（`--route-audit on`）：keep 允许带「原计划」的完整 final，
     * 但 planId 必须与基线一致（= 内容逐字段相同，s 不参与寻址）。有偏差 ⇒ 本稿不是
     * "keep"，模型要么改成 `local_revision`（下一轮不可能重审 → 鼓励先审对），要么把稿
     * 改回原计划。portfolio 模式只判 general 层（本稿 = general 层修订）。
     */
    const keepAuditIssues = (revisedPlanId: string): string[] => {
      if (routeAuditState?.audit?.branch !== "keep") return []
      // 判据 = **内容寻址**的 planId（`computePlanId`）而不是文件里声明的值：旧归档产物的
      // 声明 planId 可能与内容不一致（validate 的 B8 只给 warning），若按声明值比对，
      // 「原样照抄的 keep 稿」会被误判成有修订。判定本身在 route-audit.ts 的纯函数里
      // （F 的单测位）：这里只负责求基线 planId（单树 = 工作树，portfolio = General 层）。
      const baselineContentId = workingPortfolio !== null
        ? computePlanId(workingPortfolio.general)
        : computePlanId(plan)
      return keepBranchPlanIdIssues("keep", baselineContentId, revisedPlanId)
    }

    const requestsFile = join(args.out, "reflect.requests.jsonl")
    if (args.reflectMetrics) await writeFile(requestsFile, "", { flag: "wx" })

    /**
     * WP3 mutation 面（`--population-mutation-note`）：final 采纳的**最后一道闸**。
     *
     * 位置刻意在 `check` **最外层**（`withScopedVerdictDebtOf` 之外）：内层先跑完所有既有硬门
     * （schema / validate / lint / 覆盖 / 换轴 / 形式门…），只有它全过了才看自述——这样回注给
     * 模型的错误清单里不会混进"树还没修好就先被问文案"的噪音，也不改变任何既有判定的顺序。
     *
     * 语义：自述不达标 ⇒ 本 final 打回（`ok:false` + issues），模型在同一 run 的剩余轮次里
     * 重发（COR 式修错，与静态修错同形）；**绝不**由代码代写、截断或从早期草稿捡一份。
     * 达标 ⇒ 记下两段文本，等落盘闸确认这次 run 真的以 `final` 收尾（且产物可用）才写旁档。
     *
     * `ok===false` / draft 一律原样透传：draft 里的自述不算数（只认被采纳的 final）。
     */
    let acceptedPopulationNote: AcceptedPopulationMutationNote | null = null
    const withPopulationMutationNoteOf = (
      inner: (
        action: "draft" | "final",
        payload: unknown,
        pos?: AgentLoopTurnPosition,
        thoughtSummary?: unknown,
      ) => Promise<PayloadCheck<ReflectCandidate>>,
    ) => async (
      action: "draft" | "final",
      payload: unknown,
      pos?: AgentLoopTurnPosition,
      thoughtSummary?: unknown,
    ): Promise<PayloadCheck<ReflectCandidate>> => {
      const checked = await inner(action, payload, pos, thoughtSummary)
      if (args.populationMutationNote === undefined) return checked
      if (!checked.ok || action !== "final") return checked
      const extracted = extractPopulationMutationNote(payload, thoughtSummary)
      if (!extracted.ok) return { ok: false, issues: extracted.issues }
      acceptedPopulationNote = extracted.note
      return checked
    }

    /**
     * WP4 修错回合沙盒（`--v3-sandbox`，生产 Tool 臂专用）。
     *
     * 缺省 `null` ⇒ 协议不注册 `applySandbox`、提示词不追加沙盒段、harness 无
     * `sandbox` 键 ⇒ Mental 臂的提示词与产物**逐字节不变**。
     *
     * `draft` 闭包喂**当前工作树**（patch 合并后的最新版）：这才是模型此刻在改的那棵
     * 树；portfolio 模式取 general 层的卡组码（单树取自身 context）。
     */
    const sandboxHandler = v3SandboxCorrectionEnabled({ v3Sandbox: args.v3Sandbox === true, evolutionV3: args.evolutionV3 === true })
      ? createV3SandboxCorrection({
        deckCode: workingPortfolio === null ? workingPlan.context.deckCode : workingPortfolio.general.context.deckCode,
        gameVersion: workingPlan.context.gameVersion ?? "",
        // V4 声明盘面（中盘转换 / 斩杀）：只有 `--evolution-v4` 才放行 `scenario` 命令键
        v4Scenarios: args.evolutionV4 === true,
        ...(args.v3ProbTool === true ? { probTools: true } : {}),
        ...(args.v3TelemetryTool === true ? { telemetryTools: true, telemetryGames } : {}),
        ...(args.v3SandboxMaxCalls !== undefined ? { maxCalls: args.v3SandboxMaxCalls, allowExtendedRuleMax: true } : {}),
        ...(workingPlan.context.opponent.kind === "known_deck" ? { opponentDeckCode: workingPlan.context.opponent.deckCode } : {}),
        draft: () => workingPlan,
        // portfolio（两层）模式：reflect 的**当前目标**若是 Single 层，喂有效组合
        // General + 该层 Single（`opening.chooseActive: []` 继承 General 首发才是真语义）。
        // 单树模式没有 General ⇒ 不喂组合，走单树语义（不冒充）。
        ...(workingPortfolio === null
          ? {}
          : {
              layeredDraft: () => layeredDraftOf({
                general: workingPortfolio!.general,
                singles: workingPortfolio!.singles.map((single) => single.plan),
                current: workingPlan,
              }),
            }),
      })
      : null
    if (sandboxHandler !== null) {
      console.log(`[reflect harness] 修错回合沙盒已启用（COR<=${sandboxHandler.maxCalls}：每次受理的调用追加 1 轮${sandboxHandler.probMaxCalls > 0 ? `，概率池 <= ${sandboxHandler.probMaxCalls}` : ""}）`)
    }
    let telemetryFinalRedirects = 0
    const outcome = await runAgentLoop<ReflectCandidate>({
      label: "reflect",
      ...(args.v4Stage1Patch ? { commandEnvelopeIssue: (raw: unknown) => frozenPatchEnvelopeIssue(raw, true) } : {}),
      ...(strict ? { strictCandidate: { repairOnce: args.reflectRepairOnce, claimRepair: () => strict.claimRepair() }, maxFreeRetries: 0 } : {}),
      // Tool 臂：沙盒段只在这里追加（Mental 臂根本不会走到这一行）
      system: sandboxHandler === null ? reflectSystem : `${reflectSystem}\n\n${v3SandboxSystemSection()}${v4SandboxScenarioSection(args.evolutionV4 === true)}${v3ProbToolSystemSection(args.v3ProbTool === true)}${v3ProbCheckpointSection(args.v3ProbTool === true)}${v3TelemetryToolSystemSection(args.v3TelemetryTool === true)}${v3TelemetryCheckpointSection(args.v3TelemetryTool === true, args.v3TelemetryRequireQuery === true)}`,
      ...(sandboxHandler === null
        ? {}
        : {
            applySandbox: (payload: unknown, pos?: AgentLoopTurnPosition) => sandboxHandler.apply(payload, pos),
            ...(args.v3ProbTool === true || args.v3TelemetryTool === true || args.v3SandboxMaxCalls !== undefined
              ? {
                  sandboxCorrection: {
                    max: sandboxHandler.maxCalls,
                    ...(sandboxHandler.probMaxCalls > 0 ? { probMax: sandboxHandler.probMaxCalls } : {}),
                    ...(sandboxHandler.telemetryMaxCalls > 0 ? { telemetryMax: sandboxHandler.telemetryMaxCalls } : {}),
                    ...(args.v3SandboxMaxCalls !== undefined ? { allowExtendedRuleMax: true } : {}),
                  },
                }
              : { sandboxCorrection: { max: sandboxHandler.maxCalls } }),
          }),
      initialUser: user,
      maxTurns: args.turns,
      showTurnBudget: true,
      disallowFinalTurnModuleRequests: true,
      moduleBudget: args.moduleBudget,
      perTurnModuleLimit: args.perTurnModules,
      llm: {
        ...(strict ? { singleRequest: true } : {}),
        ...(args.reflectMetrics ? { onRequest: () => appendFileSync(requestsFile, `${JSON.stringify({ at: Date.now() })}\n`) } : {}),
        model: args.model ?? process.env.OPENAI_MODEL,
        maxTokens: args.maxTokens,
        reasoningEffort: args.thinkingEffort,
        temperature: args.temperature,
        seed: args.seed,
        thinking: args.thinking,
        stream: args.stream,
      },
      resolveModules: async (requests) => {
        // plan_simulate 需要 GameData（静态求值）；card_detail 亦复用数据管理器——统一惰性预取
        const gd = await ensureGameData()
        // portfolio 模式：plan_simulate 分层矩阵应预览**当前工作闭包**（patch 合并后）而非初始装载——
        // 构造当前 ResolvedPortfolio 形状（manifest/planRef 沿用，general/singles 取 workingPortfolio）
        const currentCtxPortfolio: ResolvedPortfolio | undefined = workingPortfolio !== null && portfolio !== null
          ? {
              manifest: portfolio.manifest,
              general: workingPortfolio.general,
              generalId: workingPortfolio.general.planId,
              singles: workingPortfolio.singles.map((s) => ({
                label: s.label,
                opponentDeckCode: s.opponentDeckCode,
                planRef: portfolio.singles.find((x) => x.label === s.label)?.planRef ?? s.label,
                plan: s.plan,
                planId: s.plan.planId,
                ...(s.mode !== undefined ? { mode: s.mode } : {}),
              })),
              ...(workingPortfolio.generalRoutes !== undefined ? { generalRoutes: workingPortfolio.generalRoutes } : {}),
              portfolioId: computePortfolioId({
                generalId: workingPortfolio.general.planId,
                singles: workingPortfolio.singles.map((s) => ({
                  label: s.label,
                  opponentDeckCode: s.opponentDeckCode,
                  planId: s.plan.planId,
                  ...(s.mode !== undefined ? { mode: s.mode } : {}),
                })),
                ...(workingPortfolio.generalRoutes !== undefined ? { generalRoutes: workingPortfolio.generalRoutes } : {}),
              }),
            }
          : undefined
        return createModuleResolver("reflect", {
          ...moduleCtxBase(),
          ...(currentCtxPortfolio !== undefined ? { portfolio: currentCtxPortfolio } : {}),
          currentPlan: () => (workingPortfolio !== null ? workingPortfolio.general : workingPlan),
          basePlan: plan,
          loadCorpus: () => ensureCorpus(),
          gameData: gd,
          // 卡面事实表（与 fields-lint 第 4 类同源）：character_detail 技能行 base dmg 标记
          cardFace,
        }, moduleResolverOptsOf())(requests)
      },
      applyPatch: args.patch ? applyPatchCmd : undefined,
      applySwitchRoute: !args.v4Stage1Patch && args.patch && alternates !== null && portfolio === null ? applyRouteSwitchCmd : undefined,
      applyRouteAudit: args.routeAudit === "on" ? applyRouteAuditCmd : undefined,
      // final 前路径（t2）：draft/final 被拒时追加当前欠账清单（仅 --decision-value-adoption on；
      // 包裹器只加文本，`ok` / 轮次 / 硬门全部不变）。
      check: withPopulationMutationNoteOf(withScopedVerdictDebtOf(async (_action, payload, pos) => {
        let result = payload as ReflectResult | null
        let barePatchFinal = false
        const hasResultObject = result !== null && typeof result === "object" && !Array.isArray(result)
        const hasAccumulatedRevision = bareFinalHasAccumulatedRevision({
          appliedPatchOps,
          patchVerdicts: patchVerdicts.length,
          routeSwitchUnits: routeVerdicts.length,
        })
        if (strict && workingPortfolio) {
          if (payload !== null && !hasResultObject) return strict.reject(_action, payload, workingPortfolio, ["result: expected a ReflectPlanResultV1 object"], false)
          if (hasResultObject) {
            const allowed = ["version", "basePlanId", "predictionPostmortem", "ruleVerdicts", "revisedPlan", "revisedPredictions", "targetLayer", "overwritePatches"]
            const unknown = Object.keys(result!).filter(k => !allowed.includes(k))
            if (unknown.length) return strict.reject(_action, payload, workingPortfolio, unknown.map(k => `result.${k}: unexpected property`), false)
          }
          const rawPlan = hasResultObject && result!.revisedPlan !== undefined ? result!.revisedPlan
            : hasAccumulatedRevision ? workingPortfolio.general : undefined
          const revisedPredictions = hasResultObject && result!.revisedPredictions !== undefined ? result!.revisedPredictions
            : rawPlan === workingPortfolio.general ? predictionsOverride : undefined
          const raw = { ...workingPortfolio, general: rawPlan && typeof rawPlan === "object" && !Array.isArray(rawPlan) && revisedPredictions !== undefined
            ? { ...rawPlan, predictions: revisedPredictions } : rawPlan }
          // revisedPredictions is a separately proposed field. It must not mask invalid
          // predictions in a submitted full tree, even if the effective overlay is valid.
          if (hasResultObject && result!.revisedPlan !== undefined && revisedPredictions !== undefined) {
            const original = await strict.check(_action, payload, { ...workingPortfolio, general: rawPlan })
            if (original) return original
          }
          const rejected = await strict.check(_action, payload, raw)
          if (rejected) return rejected
        }
        // patch 收尾允许完全裸 final，也允许只携带 scoped verdict / predictions 的 partial result；
        // 两者都沿用累计工作树，不要求重发 revisedPlan。全量 revisedPlan 仍走覆盖确认闸。
        if (args.patch && hasAccumulatedRevision && (!hasResultObject || result!.revisedPlan === undefined)) {
          barePatchFinal = true
          const partial = hasResultObject ? result! : {}
          const finalPostmortem = partial.predictionPostmortem ?? postmortem
          if (!finalPostmortem) {
            return { ok: false, issues: ["patch final is missing predictionPostmortem (provide it with any patch or in the final result)"] }
          }
          result = {
            ...partial,
            basePlanId: partial.basePlanId ?? plan.planId,
            predictionPostmortem: finalPostmortem,
            ruleVerdicts: [...patchVerdicts, ...routeVerdicts, ...(partial.ruleVerdicts ?? [])],
            revisedPlan: workingPortfolio !== null ? workingPortfolio.general : workingPlan,
            revisedPredictions: partial.revisedPredictions ?? predictionsOverride,
          }
        } else if (!hasResultObject) {
          return { ok: false, issues: [args.patch
            ? "the output is not a ReflectPlanResultV1 object and this round has no accumulated patch/switch_route to serve as the artifact (submit a patch first, or let the final carry a full result)"
            : "the output is not a ReflectPlanResultV1 object"] }
        }
        if (result === null) {
          return { ok: false, issues: ["patch final could not construct a result from the accumulated artifact"] }
        }
        // 路线审计一致性闸（**在采纳本稿之前**）：
        // - 裸 final 放行（keep / local_revision / opening_rewrite / route_switch 的收尾 =
        //   以累计修订为产出，不改树）；
        // - 全量 draft/final 只在 full_reauthor 的**首次**变更放行（portfolio 只允许
        //   targetLayer=general）；其它分支一律拒绝，工作树不动。
        if (routeAuditState !== null) {
          const gateIssues = routeAuditGateOf(barePatchFinal
            ? { kind: "bare_final" }
            : {
                kind: "full_final",
                portfolio: workingPortfolio !== null,
                ...(typeof result.targetLayer === "string" ? { targetLayer: result.targetLayer } : {}),
              })
          if (gateIssues.length > 0) return { ok: false, issues: gateIssues, ...exactLockFreeRetry() }
        }
        // keep 分支的 planId 不变闸：keep 允许带「原计划」的完整 final，但不允许借 final
        // 夹带内容修订（planId 由内容寻址决定 ⇒ 准备好后比对）。在此之前的覆盖确认闸
        // 已经放过；这里的检查发生在 prepareRevised 之后（见下方两处 `keepPlanIdIssues`）。
        // 全量稿将整体覆盖已合并的 patch/换轴成果：要求显式确认（确认后允许直接覆盖）；
        // 裸 patch final 以累计修订为产出，不经此闸
        if (!barePatchFinal && args.patch && (appliedPatchOps > 0 || routeVerdicts.length > 0) && result.overwritePatches !== true) {
          const covered = [
            ...(appliedPatchOps > 0 ? [`${appliedPatchOps} patch ops`] : []),
            ...(routeVerdicts.length > 0 ? [`${routeVerdicts.length} route-switch units`] : []),
          ].join(" and ")
          // M2（2026-09-19）：确认闸是「协议要求先问一句」，问这一句不该吃掉有限轮次。
          // freeRetry ⇒ agent-loop 回注本轮但不推进 turnIndex（每 run 免费 1 次，见
          // AgentLoopOptions.maxFreeRetries）；模型原地重发（带 overwritePatches:true）
          // 就能在同一轮里落地，或改为继续用 patch ops（路径二选一都写在 issues 里）。
          return { ok: false, freeRetry: true, issues: [
            `this draft is a full draft/final: adopting it overwrites the previously merged ${covered} (revisions not folded into this draft are lost).`
            + ` To confirm the overwrite, resubmit with "overwritePatches": true at the top level of result; otherwise continue revising the current merged plan with patch / switch_route commands`,
          ] }
        }
        if (workingPortfolio !== null) {
          // ── portfolio 模式：全量稿 = general 层修订（revisedPlan 单树表达不了分层；singles 走 patch）──
          const base = workingPortfolio.general
          const ctx = validCtxOf(base)
          // 谱系（D10）：全量稿也只以**上一代已发布** general 层为父，直接来源 = 本稿之前的
          // 工作树（存在中间 patch 时它没有文件 ⇒ 记 derivedFromPlanId）。
          const prepared = prepareRevised(result, base, args, ctx, {
            publishedPlan: publishedLayerPlan("general"),
            workingTreePlanId: base.planId,
          })
          if (!prepared) {
            return { ok: false, issues: ["missing revisedPlan (in portfolio mode submit layered revisions via patch, or let the final carry a full general draft)"] }
          }
          const warnings = ruleRefWarnings(result, base, args.patch, portfolio ?? undefined, workingPortfolio ?? undefined, args.evolutionV3)
          const lint = lintPlan(prepared.revised, lintCtx, lintOpts)
          const validation = validateWithSequence(prepared.revised, ctx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
          if (!validation.ok) {
            const issues = validation.issues.map((i) => `${i.path}: ${i.message}`)
            if (prepared.dropped.length > 0) {
              issues.unshift(`(${autoRepairNote(prepared.dropped)})`)
            }
            issues.push(...warnings)
            return { ok: false, issues, lintFindings: lint }
          }
          const coverageIssues = verdictCoverageIssuesOf(result)
          if (coverageIssues.length > 0) return { ok: false, issues: coverageIssues, lintFindings: lint }
          // D 层采纳反馈（--decision-value-adoption on）：只阻断机械可证明的浪费实例，
          // 不可判定项随 advisoryIssues 提示。t15：用**本稿候选树**重算，历史 finding 若
          // 对应的 general/single 规则已被本稿删除（或不再产出被指控动作）⇒ 关闭不再阻断；
          // t2：规则仍在时，若修订后 `when` 在该条原始决策点明确为假（无 unknown）⇒ 亦关闭。
          {
            const feedback = await adoptionFeedbackForTree(currentTreeOfPortfolio(
              prepared.revised,
              workingPortfolio.singles.map((single) => ({ label: single.label, plan: single.plan })),
            ))
            if (feedback !== null) {
              if (feedback.blocking.length > 0) {
                return { ok: false, issues: [...feedback.blocking], advisoryIssues: feedback.advisory, lintFindings: lint }
              }
            }
          }
          // 全量稿被采纳：general 层替换，singles 保持（后续 patch 继续基于该稿）
          const nextPortfolio: WorkingPortfolio = {
            general: prepared.revised,
            singles: workingPortfolio.singles,
            ...(workingPortfolio.generalRoutes !== undefined ? { generalRoutes: workingPortfolio.generalRoutes } : {}),
          }
          if (args.evolutionV3) {
            const issues = portfolioCrossLayerIssues(nextPortfolio, crossLayerV3)
            if (issues.length) return { ok: false, issues: issues.map(i => `${i.layerLabel} ${i.path}: ${i.message}`) }
          }
          if (exactPackageAcceptedRecord !== null) {
            const accepted = exactPackageAcceptedRecord
            const acceptedPlan = accepted.layer === "general"
              ? nextPortfolio.general
              : nextPortfolio.singles.find((s) => `single:${s.label}` === accepted.layer)?.plan
            if (acceptedPlan === undefined || acceptedPlan.planId !== accepted.planId) {
              return {
                ok: false,
                ...exactLockFreeRetry(),
                issues: [`the exact-package commit is final: its accepted planId is ${accepted.planId}${accepted.layer !== undefined ? ` (layer ${accepted.layer})` : ""}, but this final would land ${acceptedPlan?.planId ?? "(missing layer)"} — submit a bare final (no revisedPlan / revisedPredictions) to keep the accepted tree; any further change requires a new pre-registration; nothing was changed`],
              }
            }
          }
          if (_action === "final") {
            const quality = assessArtifactQuality({
              portfolio: {
                general: nextPortfolio.general,
                singles: nextPortfolio.singles.map((s) => ({ label: s.label, plan: s.plan })),
              },
              terminatedBy: "final",
              scopeComplete: true,
            })
            if (!quality.admissible) return { ok: false, issues: quality.issues, lintFindings: lint }
          }
          // 受控恢复（--formal-gate-feedback on）：draft/final 在向模型报告 passed 之前，
          // 追加与 tournament 正式门相同的 loadPortfolioWithValidation（general + singles），
          // 把精确字段路径回注；不通过则本稿不采纳、不写正式产物。缺省 off 时不执行。
          if (args.formalGateFeedback) {
            const formalIssues = await formalPortfolioGateIssues(nextPortfolio)
            formalGatePassed = formalIssues.length === 0
            if (formalIssues.length > 0) return { ok: false, issues: formalIssues, lintFindings: lint }
          }
          const keepIssues = keepAuditIssues(prepared.revised.planId)
          if (keepIssues.length > 0) return { ok: false, issues: keepIssues, lintFindings: lint }
          workingPortfolio = nextPortfolio
          if (routeAuditState !== null && !barePatchFinal && routeAuditState.audit?.branch !== "keep") routeAuditState.firstChangeDone = true
          // B3：归零前记账（该量此后不在 appliedPatchOps 里，但仍在 totalAppliedOps 里）。
          // B4 勘误（2026-09-21）：只有**显式全量稿**才走覆盖账——裸 final 的产物就是累计
          // patch 合并树本身（判定单点 = replay-report.ts 的 classifyFinalAdoption），
          // 旧口径把它与全量稿同路处理，使 finalSource 谎报 "overwriteDraft" 且
          // overwrittenAppliedOps 虚高到 totalAppliedOps（ctrl 臂 26/27 单元实测）。
          const adoption = classifyFinalAdoption(barePatchFinal, appliedPatchOps)
          if (adoption.kind === "overwriteDraft") {
            overwrittenPatchOps += adoption.coveredAppliedOps
            finalSource = "overwriteDraft"
            appliedPatchOps = 0 // patch 成果已被全量稿接管/覆盖：计数归零（与产出口径一致，后续全量稿不再需确认）
          }
          patchVerdicts = (result.ruleVerdicts ?? []).map((v) => ({
            ruleRef: String(v?.ruleRef ?? "?"),
            verdict: (v?.verdict === "remove" ? "remove" : v?.verdict === "revise" ? "revise" : "keep") as PatchVerdict["verdict"],
            justification: String(v?.justification ?? ""),
            falsifiableClaim: v?.falsifiableClaim ?? undefined,
            source: "draft" as const,
          }))
          if (result.predictionPostmortem) postmortem = result.predictionPostmortem
          if (result.revisedPredictions) predictionsOverride = result.revisedPredictions
          // ③ 弃牌自相残杀（只判本稿的 general 层——singles 不在本稿里，其风险由各自的
          // patch/落盘检查点负责）：命中且还有下一次尝试机会 ⇒ 独立预算回注一次；
          // 预算/机会用尽 ⇒ 放行并把风险记进落盘账（无风险 ⇒ 清空/不写键）。
          const burn = checkDiscardBurn(prepared.revised, lintCtx)
          if (burn.defIds.length > 0 && shouldFeedBackDiscardBurn(burn, burnRetries) && (pos?.remaining ?? 0) > 0) {
            burnRetries++
            console.log(`[reflect] 弃牌自相残杀校验命中 general 层 ${burn.defIds.length} 个 defId（${burn.defIds.join(", ")}）→ 回注重试（独立预算 ${burnRetries}/${DISCARD_BURN_RETRY_BUDGET}）`)
            return { ok: false, issues: [], advisoryIssues: burn.issues, lintFindings: lint }
          }
          const feedback = splitLintFindings(lint).blocking
          const lintNote = feedback.length > 0 ? `; static lint ${feedback.length} findings: ${feedback.slice(0, 4).map((f) => `${f.path} ${f.message}`).join("; ")}` : ""
          const statsNote = `general rules=${prepared.revised.rules?.length ?? 0}, phases=${prepared.revised.phases?.length ?? 0}, fallback=${prepared.revised.fallback?.policy}, planId=${prepared.revised.planId}; singles=${workingPortfolio.singles.map((s) => `${s.label}:${s.plan.planId}`).join(",") || "(empty)"}, verdicts=${result.ruleVerdicts?.length ?? 0}`
            + (prepared.dropped.length > 0 ? `; ${autoRepairNote(prepared.dropped)}` : "")
            + (warnings.length > 0 ? `; advisory warnings: ${warnings.join("; ")}` : "")
            + (validation.warnings.length > 0 ? `; validation warnings: ${validation.warnings.map((w) => `${w.path} ${w.message}`).join("; ")}` : "")
            + (burn.defIds.length > 0 ? `; discard-burn risk general(=${burn.defIds.join(",")}), recorded as sampling.discardBurnRisk` : "")
            + lintNote
          return { ok: true, issues: [], result: { result, revised: prepared.revised, warnings, workingPortfolio: nextPortfolio }, statsNote, lintFindings: lint }
        }
        const prepared = prepareRevised(result, plan, args, validCtx, {
          publishedPlan: plan,
          workingTreePlanId: workingPlan.planId,
        })
        if (!prepared) {
          return { ok: false, issues: ["missing revisedPlan"] }
        }
        if (exactPackageAcceptedRecord !== null && prepared.revised.planId !== exactPackageAcceptedRecord.planId) {
          return {
            ok: false,
            ...exactLockFreeRetry(),
            issues: [`the exact-package commit is final: its accepted planId is ${exactPackageAcceptedRecord.planId}, but this final would land ${prepared.revised.planId} — submit a bare final (no revisedPlan / revisedPredictions) to keep the accepted tree; any further change requires a new pre-registration; nothing was changed`],
          }
        }
        // 链级 ruleRef 按当前工作树（workingPlan，patch 合并后）解析；闭集仍按初始 plan
        const warnings = ruleRefWarnings(result, plan, args.patch, undefined, { general: workingPlan, singles: [] }, args.evolutionV3)
        const lint = lintPlan(prepared.revised, lintCtx, lintOpts)
        const validation = validateWithSequence(prepared.revised, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
        if (!validation.ok) {
          const issues = validation.issues.map((i) => `${i.path}: ${i.message}`)
          if (prepared.dropped.length > 0) {
            issues.unshift(`(${autoRepairNote(prepared.dropped)})`)
          }
          issues.push(...warnings)
          return { ok: false, issues, lintFindings: lint }
        }
        const coverageIssues = verdictCoverageIssuesOf(result)
        if (coverageIssues.length > 0) return { ok: false, issues: coverageIssues, lintFindings: lint }
        // D 层采纳反馈（--decision-value-adoption on；同 portfolio 分支口径）。
        // t15：按**本稿单树**重算；规则已删/不再产出被指控动作的历史 finding 关闭。
        // t2：规则仍在时按该条原始决策点的修订后 `when` 三态求值（明确假才关闭）。
        {
          const feedback = await adoptionFeedbackForTree(currentTreeOf({ plan: prepared.revised as PlanLike }))
          if (feedback !== null) {
            if (feedback.blocking.length > 0) {
              return { ok: false, issues: [...feedback.blocking], advisoryIssues: feedback.advisory, lintFindings: lint }
            }
          }
        }
        if (_action === "final") {
          const quality = assessArtifactQuality({ plan: prepared.revised, terminatedBy: "final", scopeComplete: true })
          if (!quality.admissible) return { ok: false, issues: quality.issues, lintFindings: lint }
        }
        const keepIssues = keepAuditIssues(prepared.revised.planId)
        if (keepIssues.length > 0) return { ok: false, issues: keepIssues, lintFindings: lint }
        // 全量稿被采纳：接管修订状态（后续 patch 基于该稿继续）
        workingPlan = prepared.revised
        if (routeAuditState !== null && !barePatchFinal && routeAuditState.audit?.branch !== "keep") routeAuditState.firstChangeDone = true
        // B3：归零前记账（同 portfolio 分支；见上面 overwrittenPatchOps 的声明处）。
        // B4 勘误（2026-09-21）：裸 final（产物 = 累计 patch 合并树）**不覆盖任何东西** ⇒
        // 判定函数返回 "patches"：不记账、不归零、来源键保持 patch 合并处所置。
        const adoption = classifyFinalAdoption(barePatchFinal, appliedPatchOps)
        if (adoption.kind === "overwriteDraft") {
          overwrittenPatchOps += adoption.coveredAppliedOps
          finalSource = "overwriteDraft"
          appliedPatchOps = 0 // patch 成果已被全量稿接管/覆盖：计数归零（与产出口径一致，后续全量稿不再需确认）
        }
        // 换轴成果同样被全量稿覆盖：verdict 与 run 级已嫁接集合归零（审计记录 routeSwitchRecords 保留）
        routeVerdicts = []
        graftedThisRun.clear()
        patchVerdicts = (result.ruleVerdicts ?? []).map((v) => ({
          ruleRef: String(v?.ruleRef ?? "?"),
          verdict: (v?.verdict === "remove" ? "remove" : v?.verdict === "revise" ? "revise" : "keep") as PatchVerdict["verdict"],
          justification: String(v?.justification ?? ""),
          falsifiableClaim: v?.falsifiableClaim ?? undefined,
          source: "draft" as const,
        }))
        if (result.predictionPostmortem) postmortem = result.predictionPostmortem
        if (result.revisedPredictions) predictionsOverride = result.revisedPredictions
        // ③ 弃牌自相残杀（单树）：命中且还有下一次尝试机会 ⇒ 独立预算回注一次；
        // 预算/机会用尽 ⇒ 放行并把风险记进落盘账（见 `markDiscardBurnRisk`）。
        const burn = checkDiscardBurn(prepared.revised, lintCtx)
        if (burn.defIds.length > 0 && shouldFeedBackDiscardBurn(burn, burnRetries) && (pos?.remaining ?? 0) > 0) {
          burnRetries++
          console.log(`[reflect] 弃牌自相残杀校验命中 ${burn.defIds.length} 个 defId（${burn.defIds.join(", ")}）→ 回注重试（独立预算 ${burnRetries}/${DISCARD_BURN_RETRY_BUDGET}）`)
          return { ok: false, issues: [], advisoryIssues: burn.issues, lintFindings: lint }
        }
        const feedback = splitLintFindings(lint).blocking
        const lintNote = feedback.length > 0 ? `; static lint ${feedback.length} findings: ${feedback.slice(0, 4).map((f) => `${f.path} ${f.message}`).join("; ")}` : ""
        const statsNote = `revisedPlan rules=${prepared.revised.rules?.length ?? 0}, phases=${prepared.revised.phases?.length ?? 0}, fallback=${prepared.revised.fallback?.policy}, verdicts=${result.ruleVerdicts?.length ?? 0}`
          + (prepared.dropped.length > 0 ? `; ${autoRepairNote(prepared.dropped)}` : "")
          + (warnings.length > 0 ? `; advisory warnings: ${warnings.join("; ")}` : "")
          + (validation.warnings.length > 0 ? `; validation warnings: ${validation.warnings.map((w) => `${w.path} ${w.message}`).join("; ")}` : "")
          + (burn.defIds.length > 0 ? `; discard-burn risk ${burn.defIds.join(", ")} (accepted, recorded as sampling.discardBurnRisk)` : "")
          + lintNote
        return { ok: true, issues: [], result: { result, revised: prepared.revised, warnings }, statsNote, lintFindings: lint }
      })),
      finalGate: args.patch
        ? async (candidate, pos) => {
            // Opt-in `--v3-telemetry-require-query`: bounce the first final exactly once when no
            // telemetry query has been executed yet and turns remain (the query buys +1 turn).
            if (
              args.v3TelemetryTool === true
              && args.v3TelemetryRequireQuery === true
              && telemetryFinalRedirects === 0
              && (sandboxHandler?.snapshot().telemetryCallsUsed ?? 0) === 0
              && (pos?.remaining ?? 0) >= 1
            ) {
              telemetryFinalRedirects += 1
              return {
                passed: false,
                report: "telemetry query required once before finalizing (telemetryCallsUsed=0)",
                redirectMessage: "Finalization paused once: no E_r telemetry query has been executed yet (telemetryCallsUsed=0/2). Before finalizing, run at least one read-only telemetry query (`query_temporal_aliasing`, `query_shadowing_and_oscillation`, or `query_subtree_conflicts`) via `{\"action\":\"sandbox\",\"tool\":\"...\"}` — each accepted call grants +1 extra turn and does not spend `ruleCOR` or `probCalls`. If the query reveals temporal aliasing or priority shadowing on an existing rule, consider `split_rule` or `demote_to_intent` before submitting `final`.",
              }
            }
            if (workingPortfolio !== null) {
              // portfolio 模式零修订判断：workingPortfolio 重算 portfolioId vs 初始
              const current = candidate.workingPortfolio ?? workingPortfolio
              const currentId = computePortfolioId({
                generalId: current.general.planId,
                singles: current.singles.map((s) => ({
                  label: s.label,
                  opponentDeckCode: s.opponentDeckCode,
                  planId: s.plan.planId,
                  ...(s.mode !== undefined ? { mode: s.mode } : {}),
                })),
                ...(current.generalRoutes !== undefined ? { generalRoutes: current.generalRoutes } : {}),
              })
              if (currentId === initialPortfolioId) {
                // route-audit 的 keep 分支：本次「无修订」是**审计授权的结论**，不是未完成
                // 工作 ⇒ 跳过「无修订请再 final」的一次打回（强度测量同样不跑：没有测量对象）。
                if (routeAuditState?.audit?.branch === "keep") {
                  return { passed: true, report: `route-audit branch=keep: the merged portfolio is identical to the original manifest (portfolioId=${initialPortfolioId}) — the audit explicitly kept the route, so this is the expected outcome and no strength measurement applies.` }
                }
                return {
                  passed: false,
                  report: `the merged portfolio is identical to the original manifest (portfolioId=${initialPortfolioId}) — this round produced no revision. If this keep-all is intentional, final again to force it through.`,
                }
              }
              const corpora = await ensureGroupCorpora()
              const gd = await ensureGameData()
              const groupInputs: PortfolioReplayGroupInput[] = groups.map((g) => ({
                label: g.label,
                ...v3,
                singleLabel: singleLabelByGroup.get(g.label),
                corpus: corpora.get(g.label)!,
              }))
              // ── L1-4 ① ②a「portfolio 层化强度闸」（`--strength-gate on`）──────────────
              // 位置 = portfolioId 零修订检查**之后**（无修订则无测量对象）、静态回放**之前**，
              // 与单树分支同序。逐组 × 逐层请求（general + 本组路由命中的 single；零修订层
              // 不测），汇总规则与单树**同一条**（rejected 支配 ＞ 全 supported ⇒ supported ＞
              // 其余 inconclusive）。裁决：rejected ⇒ 本 final 打回（共用 `gatedFinals` 预算）；
              // inconclusive ⇒ 放行 + `adoptionNote`（落盘闸写到**每一层**产物）；
              // supported ⇒ 放行不落键。off（缺省）⇒ 连请求都不构造 ⇒ report 逐字节不变。
              const portfolioGate = args.strengthGate === "on"
                ? strengthGatePortfolioRequestsOf({
                    groups: await strengthGatePortfolioGroupsOf(current),
                    side: args.side,
                    outDirRoot: strengthGateOutDirRoot,
                    force: args.force,
                  })
                : null
              const strength = portfolioGate !== null
                ? await gateFinalPass({ mode: "on", requests: portfolioGate.requests, unchanged: portfolioGate.unchanged })
                : await gateFinalPass({ mode: "off", requests: [] })
              strengthGateAdoptionNote = strength.adoptionNote ?? null
              strengthGateDecision = strength.decision
              strengthGateMeasuredPlanId = strength.decision === null ? null : candidate.revised.planId
              if (args.strengthGate === "on") {
                const unchangedLayers = portfolioGate === null ? 0 : portfolioGate.unchanged.length
                console.log(`[strength-gate] portfolio 层化：verdict=${strength.decision?.verdict ?? "off"}（N≥${STRENGTH_GATE_DEFAULTS.minPairs} 纪律，${strength.decision?.groups.length ?? 0} 组（组×层）：${gateSummaryLine(strength.decision)}${unchangedLayers > 0 ? `；零修订层不测 ${unchangedLayers} 个` : ""}）`)
              }
              const baseReplay = replayPortfolio(initialPortfolio!, groupInputs, gd)
              const nextReplay = replayPortfolio(current, groupInputs, gd)
              const report = appendGateReport([
                lastPatchNote ?? "(full draft; no patch-level verification)",
                // WP1：V3 下不回注 base→next 的静态回放核验（未实打候选行为的预测）。
                // 该分支在 V3 不可达（--strength-gate 在参数面被拒），只兜住将来重开强度闸。
                ...(args.evolutionV3 === true
                  ? []
                  : [formatPortfolioPatchVerification({ opsCount: appliedPatchOps, assertions: [], base: baseReplay, next: nextReplay })]),
              ].join("\n"), strength.lines)
              if (!strength.pass) return { passed: false, report }
              return { passed: true, report }
            }
            const noRevision = candidate.revised.planId === plan.planId
            if (noRevision) {
              // route-audit 的 keep 分支：无修订是审计授权的结论 ⇒ 跳过一次打回、不跑强度测量。
              if (routeAuditState?.audit?.branch === "keep") {
                return { passed: true, report: `route-audit branch=keep: the merged plan is identical to the base plan (planId=${plan.planId}) — the audit explicitly kept the route, so this is the expected outcome and no strength measurement applies.` }
              }
              return {
                passed: false,
                report: `the merged plan is identical to the base plan (planId=${plan.planId}) — this round produced no revision. If this keep-all is intentional, final again to force it through.`,
              }
            }
            // ── L1-4 解决方案 1「接强度闸」（`--strength-gate on`）────────────────────
            // 位置 = planId 检查**之后**、静态回放**之前**：零修订先被上面拦掉（无测量对象），
            // 有修订才逐组跑配对闸。裁决：
            //  · supported（全组 adopt 且每组 n≥20）⇒ 放行；
            //  · rejected（任一组 CI 上界 ≤ 0 / no-op）⇒ 本 final 打回（与既有 finalGate 共用
            //    `gatedFinals` 打回预算：第 3 次 final 仍是既有语义的强制放行；该次裁决全文进
            //    transcript 的 finalGate feedback，可审计）；
            //  · inconclusive（含 0 组 / 执行失败 / n<20 / CI 跨阈）⇒ 放行 + `adoptionNote` 落产物
            //    （与 plan:gate 的"实用档放行但留痕"同纪律）。
            // off（缺省）⇒ **连请求都不构造**：`gateFinalPass` 返回 `{ pass: true, lines: [] }`
            // ⇒ report 与产物逐字节不变（跨代可比性硬约束）。
            const strength = args.strengthGate === "on"
              ? await gateFinalPass({
                  mode: "on",
                  requests: strengthGateRequestsOf({
                    groups: await strengthGateGroupsOf(),
                    revisedPlan: candidate.revised,
                    side: args.side,
                    outDirRoot: strengthGateOutDirRoot,
                    force: args.force,
                  }),
                })
              : await gateFinalPass({ mode: "off", requests: [] })
            strengthGateAdoptionNote = strength.adoptionNote ?? null
            strengthGateDecision = strength.decision
            strengthGateMeasuredPlanId = strength.decision === null ? null : candidate.revised.planId
            if (args.strengthGate === "on") {
              console.log(`[strength-gate] verdict=${strength.decision?.verdict ?? "off"}（N≥${STRENGTH_GATE_DEFAULTS.minPairs} 纪律，${strength.decision?.groups.length ?? 0} 组：${gateSummaryLine(strength.decision)}）`)
            }
            const corpus = await ensureCorpus()
            const gd = await ensureGameData()
            const baseReplay = await ensureBaseReplay(corpus, gd)
            const nextReplay = replayPlan(candidate.revised, corpus, gd)
            const report = appendGateReport([
              lastPatchNote ?? "(full draft; no patch-level verification)",
              // WP1：V3 下不回注 base→next 的 fallback 率差值（静态回放 = 未实打候选行为的预测）。
              // 该分支在 V3 不可达（--strength-gate 在参数面被拒），此处只兜住将来重开强度闸。
              ...(args.evolutionV3 === true
                ? []
                : [`Final verification: fallback rate ${(baseReplay.fallbackRate * 100).toFixed(1)}% → ${(nextReplay.fallbackRate * 100).toFixed(1)}% (static replay).`]),
            ].join("\n"), strength.lines)
            if (!strength.pass) return { passed: false, report }
            return { passed: true, report }
          }
        : undefined,
      // 受控恢复 B3：只追加收尾提示（不自动 final、不放宽硬门）
      ...(args.finalClosingNudge
        ? { closingNudge: ({ remaining }: { remaining: number }) => closingNudgeText({ remaining, formalGatePassed }) }
        : {}),
    })

    if (strict) await strict.finish(outcome.status === "final", outcome.stats.error)

    if (args.v3TelemetryTool === true || args.v3TelemetryPush === true) {
      outcome.stats.telemetry = {
        calls: sandboxHandler?.snapshot().telemetryCallsUsed ?? 0,
        ...patchOperatorAudit,
        ...(args.v3TelemetryRequireQuery === true ? { finalRedirects: telemetryFinalRedirects } : {}),
      }
    }

    // cf 计数族（§4.1）：把本次 run 已裁决的反事实断言一次性写进 HarnessStats.counters
    // （cfClaims = cfHit + cfMiss + cfNoTarget + cfUnparsable；无断言 ⇒ 全 0，旧产物形状不变）
    if (cfClaimEvals.length > 0) {
      outcome.stats.counters = { ...outcome.stats.counters, ...cfClaimCountersOf(cfClaimEvals) }
    }

    // patch 模式轮次耗尽（或有 patch/换轴后被 turn_cap 回退到旧 draft）：以当前合并结果兜底产出
    let finalResult = outcome.result
    if (!args.v4Stage1Patch && !strict && args.patch && outcome.status !== "final" && (appliedPatchOps > 0 || patchVerdicts.length > 0 || routeVerdicts.length > 0)) {
      const synthesized: ReflectResult = {
        basePlanId: plan.planId,
        predictionPostmortem: postmortem ?? "(turn cap reached; no postmortem provided and no full rule review completed)",
        // 保留 applyPlanPatch 已从 op.reason 合成的最小判定；不重复、不用空兜底覆盖。
        ruleVerdicts: [...patchVerdicts, ...routeVerdicts],
        revisedPlan: workingPortfolio !== null ? workingPortfolio.general : workingPlan,
        revisedPredictions: predictionsOverride,
      }
      if (workingPortfolio !== null) {
        // portfolio 模式：以分层闭包整体兜底（分层树已逐层 finalize，无需再 prepareRevised）
        finalResult = { result: synthesized, revised: workingPortfolio.general, warnings: [], workingPortfolio }
        outcome.stats.error = undefined
        outcome.stats.terminatedBy = "turn_cap_draft"
      } else {
        const prepared = prepareRevised(synthesized, plan, args, validCtx, {
          publishedPlan: plan,
          workingTreePlanId: workingPlan.planId,
        })
        const validation = prepared ? validateWithSequence(prepared.revised, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4) : { ok: false, issues: [] }
        if (prepared && validation.ok) {
          finalResult = { result: synthesized, revised: prepared.revised, warnings: [] }
          outcome.stats.error = undefined
          outcome.stats.terminatedBy = "turn_cap_draft"
        }
      }
      // B10（2026-09-19）：**不得**硬写 adoptedDraftTurn。`finish()` 只在真的采纳了某个
      // 通过校验的 draft 时才写该键（agent-loop.ts 的 lastValidDraft 分支）；本兜底是
      // 「轮次耗尽 → 累计 patch 落盘」，此时产物里没有 draft（d0-cf 实测 drafts=0），
      // 硬写 `= stats.turns` 会让 sidecar 谎报「第 4 轮的 draft 被采纳」——trend /
      // aggregate 一类消费方会照读。保持 draft 路径原有的值，patch 兜底则缺省该键。
    }

    if (finalResult !== undefined && outcome.stats.terminatedBy !== "failed") {
      finalResult.result.reviewCoverage = scopedReviewCoverage(
        finalResult.result.ruleVerdicts,
        verdictCoverageInputOf(finalResult.result),
        outcome.stats.terminatedBy === "final" ? "scoped-complete" : "turn-cap-patch-salvage",
      )
    }

    // D1 修复（设计 §6.3）：上面的 turn_cap 兜底会**替换**循环内的定稿产物（被冻结的
    // draft / 最近通过校验的稿），而计数器已在 runAgentLoop 的 finish() 处按旧产物冻结。
    // 这里（sidecar 落盘前、产物唯一成型点）按落地树重算，sidecar 才会与真值同真值——
    // d2s1-r2 形态：draft 零链（旧值 1）、兜底补丁补出链（真值 0）。portfolio 与 legacy
    // 两路都经过本行；未触发兜底时 finalResult === outcome.result，重算结果不变。
    recountArtifactCounters(outcome.stats, finalResult)

    // ── B3（2026-09-21）：全量稿覆盖账写进两处产物（`<out>.harness.json` 与
    // `<out>.replay-report.json`），既有 `totalAppliedOps` / `stats.patches` 一律不动 ──
    // 语义：`totalAppliedOps` = 本 run 过程累计合并的 op 数（含被覆盖者）；落盘树构成 =
    // `totalAppliedOps - overwrittenAppliedOps`。`finalSource` 区分「产物来自**显式全量稿**
    // 覆盖」（"overwriteDraft"）与「产物 = 基树 + 累计 patch/换轴修订」（"patches"；**裸 final
    // 收尾落此值**，B4 勘误——裸 final 的产物就是累计 patch 合并树，不存在覆盖）。
    // 只在 patch 模式（replayReport !== null）且确有修订动作时落键（增量可选键纪律）。
    if (replayReport !== null && finalSource !== undefined) {
      recordOverwriteCoverage(replayReport, overwrittenPatchOps, finalSource)
      outcome.stats.overwrittenAppliedOps = overwrittenPatchOps
      outcome.stats.finalSource = finalSource
    }

    // ── 收尾统一回放（2026-09-21）：opening 变化的**收尾层**度量 ────────────────
    // 动机（iter4models 实测）：23/24 次 reflect 以 `overwriteDraft` 收尾 ⇒ `patches[].
    // openingReplay` 只覆盖「基树 → 该条 patch 合并后」这一窗口，全量 final 接管之后
    // opening 三节到底变没变**没有任何机械读数**（qf.d0 r2 的 revise_opening 机械生效
    // 后被同 run 的全量 final 接管，只留 patch 期审计档）。
    // 修法 = **不新造口径**：最终树确定之后（finalResult 已定型、落盘闸之前），对
    // 「最终树 vs 基线树」用**同一个** `openingReplayDiff` 再跑一次，落 replay-report 顶层
    // 增量键 `finalOpeningReplay`（同 schema + `finalSource` 回引）。单树一条；portfolio
    // 逐组按 D2 的 opening 生效层取树（`openingLayerPlanOf`，与 patch 期同判据）。
    // 边界：语料装载失败 / 无 opening 语料 ⇒ 一行中文降级、**不阻断**、不落键；
    // 两树逐字节相同 ⇒ `changed 0/N` 照常落档（可核验的 no-op 也是信息）。
    if (replayReport !== null && finalSource !== undefined) {
      try {
        const gd = await ensureGameData()
        let inputs: OpeningDiffInput[] | null = null
        let basisNote = ""
        if (portfolio !== null) {
          const finalPortfolio = finalResult?.workingPortfolio
          if (finalPortfolio === undefined || initialPortfolio === null) {
            basisNote = "portfolio 最终分层树不可用（本 run 未产出分层闭包）"
          } else {
            const corpora = await ensureGroupCorpora()
            inputs = groups.map((g) => {
              const groupInput: PortfolioReplayGroupInput = {
                label: g.label,
                ...v3,
                singleLabel: singleLabelByGroup.get(g.label),
                corpus: corpora.get(g.label)!,
              }
              return {
                corpus: groupInput.corpus,
                basePlan: openingLayerPlanOf(initialPortfolio, groupInput),
                nextPlan: openingLayerPlanOf(finalPortfolio, groupInput),
                baseChain: portfolioChainInputOf(initialPortfolio, groupInput),
                nextChain: portfolioChainInputOf(finalPortfolio, groupInput),
                label: `${g.label}:`,
              }
            })
          }
        } else if (finalResult?.revised === undefined) {
          basisNote = "最终修订树不可用（本 run 未产出定稿树）"
        } else {
          inputs = [{ corpus: await ensureCorpus(), basePlan: plan, nextPlan: finalResult.revised }]
        }
        if (inputs === null) {
          console.log(finalOpeningReplayDegradedLine(basisNote))
        } else {
          const finalDiff = finalOpeningReplayOf(inputs, gd, finalSource)
          if (hasOpeningReplayBasis(finalDiff)) {
            recordFinalOpeningReplay(replayReport, finalDiff)
            console.log(formatFinalOpeningReplayLine(finalDiff))
          } else {
            console.log(finalOpeningReplayDegradedLine("语料里没有 opening 决策点（该 run 未记录 chooseActive/switchHands/rerollDice 条目，或全部无 state 签名）"))
          }
        }
      } catch (e) {
        console.log(finalOpeningReplayDegradedLine(`语料装载失败：${e instanceof Error ? e.message : String(e)}`))
      }
    }

    // ── WP3 mutation 面的自述旁档（`--population-mutation-note`；V3-only）──────────────
    // 落盘条件 = **三个都成立**：① 本 run 以 `final` 收尾（salvage / failed 不写——旁档是
    // 「这次变异被采纳」的自述凭据，写给未采纳的树等于替演员撒谎）；② 落盘闸判定产物可用
    // （`afterWrite` 只在 `quality.admissible` 时被调用）；③ 被采纳 final 的自述已过采纳闸。
    // 与正式产物**同点收尾**：两处 landing 的 `afterWrite` 是成功路径的最后一步（portfolio
    // 那处还要推进 manifest），所以「有旁档 ⇔ 有可用产物」不会脱钩。
    // 写失败（wx 命中已存在 / 权限 / 磁盘）不改判产物本身，但必须让本进程以非零退出：
    // 少一份旁档的 mutation 对下游（演员读三键）等于没产物，静默成功只会推迟失败。
    let populationNoteWriteFailed = false
    const writePopulationNoteForLanded = async (landedPlan: GamePlanV1): Promise<void> => {
      if (args.populationMutationNote === undefined) return
      if (outcome.stats.terminatedBy !== "final") return
      if (acceptedPopulationNote === null) {
        // 采纳闸本该拦住「final 无自述」；真走到这里说明闸被绕过 —— 宁可报错也不写半份旁档
        populationNoteWriteFailed = true
        console.error("[population-mutation-note] final 已采纳但自述缺失（内部不一致）：拒绝写 mutation 旁档")
        return
      }
      try {
        await writePopulationMutationNote({
          notePath: args.populationMutationNote,
          summary: acceptedPopulationNote.summary,
          mutationSummary: acceptedPopulationNote.mutationSummary,
          plan: landedPlan,
        })
        console.log(`[population-mutation-note] 已写 ${args.populationMutationNote}（wx；summary ${acceptedPopulationNote.summary.length} 字符 / mutationSummary ${acceptedPopulationNote.mutationSummary.length} 字符）`)
      } catch (e) {
        populationNoteWriteFailed = true
        const message = e instanceof Error ? e.message : String(e)
        console.error(`[population-mutation-note] 旁档落盘失败：${message}`)
        console.error(`  目标：${args.populationMutationNote}（wx 落盘，已存在即失败；本 run 的正式产物仍在 ${args.out}）`)
      }
    }

    // ── 产物落盘闸（P2-4，口径与 author 侧 P2-3 同一实现 plan-landing.ts）：failed ⇒ 不落盘
    // + 按产物清单清理；turn_cap_draft（含上面 patch 兜底强制改状态那条路）⇒ 落盘 + 双点标
    // salvage（plan.sampling.salvage + harness.json）并按标注后内容重算 planId。
    // portfolio 模式 --out 为目录（plans/*.json + portfolio.json + reflect.* sidecar 落根部）。 ──
    if (portfolio !== null) {
      const tag = portfolioTag!
      // ③ 弃牌自相残杀留痕（落盘前检查点，逐层）：命中层写 `sampling.discardBurnRisk` +
      // 中文警告行；无风险层原样（零 delta）。`failed` ⇒ 不落盘，故不标注（避免留假账）。
      const landedWorkingPortfolio = outcome.stats.terminatedBy === "failed" || finalResult?.workingPortfolio === undefined
        ? finalResult?.workingPortfolio ?? null
        : markDiscardBurnRiskPortfolio(finalResult.workingPortfolio, lintCtx)
      const { landing, planFiles } = await landPortfolioOutputs({
        outDir: args.out,
        tag,
        outcome,
        working: landedWorkingPortfolio,
        singleLabels: portfolio.singles.map((s) => s.label),
        inputPlanPaths: portfolioInputPlanPaths(args.portfolio!, portfolio.manifest),
        // L1-4 强度闸留痕（②a portfolio 层化）：仅 inconclusive 放行时有值 ⇒ 由落盘闸
        // `markAdoptionNotePlan` 写到**每一层**计划文件的 `sampling.adoptionNote`
        // （增量可选键；`sampling` 不进内容寻址 ⇒ 逐层 planId 不变）。rejected 恒不落键。
        ...(strengthGateAdoptionNote !== null ? { adoptionNote: strengthGateAdoptionNote } : {}),
        // P0-3：replay-report 每代一份，文件名带产物 tag（r<N>）——失败路径同样落盘（累计的 patch 核验可审计）
        ...(replayReport !== null
          ? {
            writeExtraSidecars: () => {
              // L1-4 解决方案 2：结果指标 claim 的第二层求值（②a 起 portfolio 层化闸也产读数）
              // 陈旧性闸同单树：裁决所测 planId == 落盘 general 层 planId 才采用（否则保持
              // deferred）；off 臂 / 未走 finalGate 的兜底落盘 ⇒ 读数 null。
              backfillResultClaimsOf(finalResult?.workingPortfolio?.general.planId ?? null)
              return writeReplayReport(join(args.out, `reflect.replay-report.${tag}.json`), replayReport)
            },
          }
          : {}),
        afterWrite: async () => {
          // 路线审计（`--route-audit on`）随 reflection sidecar 落 `routeAudit`（不进计划/planId；
          // off ⇒ 不写键）。portfolio 的审计记录同样只在通过后才存在。
          const auditRecord = routeAuditState?.audit
          // P1-7：原子提交的 `patchSetId` / `patchSets`（含整包绑定）随 reflection 落盘；
          // 无原子提交 ⇒ 不写键 ⇒ 旧产物形状逐字节不变。
          const reflectionOut = {
            ...finalResult!.result,
            ...atomicPatchSetSidecarKeys(),
            ...(auditRecord !== null && auditRecord !== undefined ? { routeAudit: auditRecord } : {}),
            ...(metricReportEvidence !== null ? { metricReport: metricReportEvidence.sidecarMeta } : {}),
          }
          await writeFile(join(args.out, "reflect.reflection.json"), `${JSON.stringify(reflectionOut, null, 2)}\n`, "utf-8")
          // WP3：mutation 自述旁档与正式产物同点收尾（general 层 = 被采纳的 General 树）
          const landedGeneral = landedWorkingPortfolio?.general ?? finalResult?.workingPortfolio?.general
          if (landedGeneral === undefined) {
            populationNoteWriteFailed = true
            console.error("[population-mutation-note] portfolio 的 general 层不可用：拒绝写 mutation 旁档")
          } else {
            await writePopulationNoteForLanded(landedGeneral)
          }
        },
      })
      if (!landing.planWritten) {
        console.error(`reflect failed (agentic): ${outcome.stats.error ?? outcome.stats.terminatedBy}`)
        console.error(`未落盘 ${args.out}/plans（失败即不落盘；planWritten=false 已记入 ${args.out}/reflect.harness.json，sidecar 作为诊断证据保留）`)
        reportLandingCleanup(landing)
        process.exitCode = landing.exitCode
        return
      }
      if (populationNoteWriteFailed) {
        console.error("reflect：计划已落盘，但 mutation 自述旁档未能写出 —— 本 run 不构成可采纳的 mutation 产物（非零退出）")
        process.exitCode = 1
        return
      }
      const landed = landedWorkingPortfolio!
      const s = outcome.stats
      console.log(`OK: portfolio → ${args.out}（agentic${args.patch ? "+patch" : ""}，terminatedBy=${s.terminatedBy}，turns=${s.turns}，modules=${s.moduleRequests.total}，drafts=${s.drafts}，patches=${s.patches}，salvaged=${s.salvaged}）`)
      console.log(`portfolioId=${portfolio.portfolioId} → ${planFiles.join(", ")}；general planId=${landed.general.planId}；singles=${landed.singles.map((x) => `${x.label}:${x.plan.planId}`).join(",") || "（空）"}`)
      if (landing.salvage) {
        console.log(`注意：轮次耗尽/patch 兜底落盘（terminatedBy=${s.terminatedBy}）——已逐层标注 salvage=true（各层 plan.sampling.salvage 与 ${args.out}/reflect.harness.json 双点同步，逐层 planId 按标注后内容重算）`)
      }
      return
    }
    // ③ 弃牌自相残杀留痕（落盘前检查点，单树）：`failed` ⇒ 不落盘，故不标注（不留假账）；
    // 否则按**最终树**重算差集，命中 ⇒ `sampling.discardBurnRisk` + 中文警告行
    // （无风险 ⇒ 原树原样，零 delta）。判据内核与 ⑨b advisory 同源。
    if (finalResult !== undefined && outcome.stats.terminatedBy !== "failed") {
      finalResult.revised = markDiscardBurnRisk(finalResult.revised, lintCtx)
    }
    const landing = await landReflectAgenticPlan(args.out, {
      outcome,
      ...(finalResult !== undefined ? { revised: finalResult.revised } : {}),
      // L1-4 强度闸留痕：仅 inconclusive 放行时有值 ⇒ 落 `plan.sampling.adoptionNote`
      // （增量可选键；sampling 不参与内容寻址 ⇒ planId 不变）。
      ...(strengthGateAdoptionNote !== null ? { adoptionNote: strengthGateAdoptionNote } : {}),
      // P0-3：legacy 单树的 replay-report（失败路径同样落盘，累计 patch 核验可审计）
      ...(replayReport !== null
        ? {
          writeExtraSidecars: () => {
            // L1-4 解决方案 2：结果指标 claim 的第二层求值（读数 = strength gate 裁决；
            // 陈旧性闸 = 裁决所测 planId 必须等于落盘树 planId）
            backfillResultClaimsOf(finalResult?.revised.planId ?? null)
            return writeReplayReport(`${args.out}.replay-report.json`, replayReport)
          },
        }
        : {}),
      afterWrite: async () => {
        const { result } = finalResult!
        // 换轴审计记录随反思 sidecar 落盘（run 目录为只读证据，不就地改写 alternates 旁档）
        // 路线审计（`--route-audit on`）：通过的那条命令原样落 `routeAudit`（**不进计划、
        // 不进 planId**；off ⇒ 不写键 ⇒ 旧产物形状逐字节不变）。旧产物无该键 ⇒ 读侧按未记录。
        const reflectionOut = {
          ...result,
          ...(routeSwitchRecords.length > 0 ? { routeSwitches: routeSwitchRecords } : {}),
          // P1-7：原子提交的 `patchSetId` / `patchSets`（含整包绑定）；无 ⇒ 不写键。
          ...atomicPatchSetSidecarKeys(),
          ...(routeAuditState?.audit !== null && routeAuditState?.audit !== undefined ? { routeAudit: routeAuditState.audit } : {}),
          ...(metricReportEvidence !== null ? { metricReport: metricReportEvidence.sidecarMeta } : {}),
        }
        await writeFile(`${args.out}.reflection.json`, `${JSON.stringify(reflectionOut, null, 2)}\n`, "utf-8")
        // WP3：mutation 自述旁档与正式产物同点收尾（单树 = 落盘的最终树）
        await writePopulationNoteForLanded(finalResult!.revised)
      },
    })
    if (!landing.planWritten) {
      console.error(`reflect failed (agentic): ${outcome.stats.error ?? outcome.stats.terminatedBy}`)
      console.error(`未落盘 ${args.out}（失败即不落盘；planWritten=false 已记入 ${args.out}.harness.json，sidecar 作为诊断证据保留）`)
      reportLandingCleanup(landing)
      process.exitCode = landing.exitCode
      return
    }
    if (populationNoteWriteFailed) {
      console.error("reflect：计划已落盘，但 mutation 自述旁档未能写出 —— 本 run 不构成可采纳的 mutation 产物（非零退出）")
      process.exitCode = 1
      return
    }
    const revised = landing.plan!
    const { result } = finalResult!
    const s = outcome.stats
    console.log(`OK: revised plan → ${args.out}（agentic${args.patch ? "+patch" : ""}，terminatedBy=${s.terminatedBy}，turns=${s.turns}，modules=${s.moduleRequests.total}，drafts=${s.drafts}，patches=${s.patches}，routeSwitches=${s.routeSwitches}，salvaged=${s.salvaged}）`)
    console.log(`planId=${revised.planId} (parent=${plan.planId}) rules=${revised.rules?.length ?? 0} verdicts=${result.ruleVerdicts?.length ?? 0}${routeSwitchRecords.length > 0 ? `（含换轴合成 ${routeSwitchRecords.length} 条）` : ""}`)
    if (landing.salvage) {
      console.log(`注意：轮次耗尽/patch 兜底落盘（terminatedBy=${s.terminatedBy}）——已标注 salvage=true（plan.sampling.salvage 与 ${args.out}.harness.json 双点同步，planId 按标注后内容重算）`)
    }
    return
  }

  // 一次 LLM 反思 + 至多一次携校验错误的修复重试（与 author 同策略）
  // prompt 落盘：泄漏审计可机检（S-M1 验收：engine-only 全程无 oracle 字样进入 prompt）
  const rawOneShotSystem = oneShotSystemPrompt(promptVariantMode(args.evidence), args.compressionPrompt, args.sequenceFields, args.decisionClauses, args.optionSequences, args.evolutionV3, args.evolutionV4 === true, args.v3TelemetryTool === true || args.v3TelemetryPush === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true)
  const oneShotAllIndependent = portfolio !== null && portfolio.singles.length > 0 && portfolio.singles.every((s) => s.mode === "independent")
  const oneShotSystem = args.v3PromptFix || args.v3DefaultOpener || oneShotAllIndependent
    ? applyV3PromptFixes(rawOneShotSystem, {
        defaultOpener: args.v3DefaultOpener === true,
        independentSingle: oneShotAllIndependent,
      })
    : rawOneShotSystem
  const oneShotPromptOut = portfolio !== null ? join(args.out, "reflect.prompt.txt") : `${args.out}.prompt.txt`
  await mkdir(portfolio !== null ? args.out : dirname(args.out), { recursive: true })
  await writeFile(oneShotPromptOut, `# SYSTEM\n\n${oneShotSystem}\n\n# USER（首轮）\n\n${user}\n`, "utf-8")
  let result: ReflectResult | null = null
  let revised: GamePlanV1 | null = null
  let lastIssues: string[] = []
  const oneShotDeclaredRefs = portfolio !== null
    ? new Set<string>([
        ...collectRuleKeys(portfolio.general, { kind: "general" }, v3),
        ...portfolio.singles.flatMap((s) => [...collectRuleKeys(s.plan, { kind: "single", label: s.label }, v3)]),
      ])
    : collectRuleKeys(plan)
  const oneShotCoverageInputOf = (candidate: ReflectResult) => ({
    declaredRefs: oneShotDeclaredRefs,
    changedRefs: new Set((candidate.ruleVerdicts ?? [])
      .filter((v) => v.verdict !== "keep")
      .map((v) => String(v.ruleRef ?? ""))
      .filter((ref) => ref.length > 0)),
    zeroHitRefs: zeroHitWarningRefs,
    evidenceRefs: evidenceRuleRefs,
  })
  // ③ 弃牌自相残杀回注次数（独立预算 = DISCARD_BURN_RETRY_BUDGET；本路径无 lint 回注腿）
  let oneShotBurnRetries = 0
  for (let attempt = 0; attempt <= 1; attempt++) {
    const attemptUser = attempt === 0
      ? user
      : `${user}\n\n# The previous revised plan failed validation; fix the issues below and output the full ReflectPlanResultV1 JSON again:\n${lastIssues.map((s) => `- ${s}`).join("\n")}`
    const resp = await chatCompletion({
      system: oneShotSystem,
      user: attemptUser,
      thinking: args.thinking,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      stream: args.stream,
      // 修复重试必须打破采样确定性：同 seed + 同 prompt 会复现同一份坏输出
      seed: args.seed !== undefined ? args.seed + attempt : undefined,
      model: args.model,
    })
    // 思维链另行落档（2026-09-21，与 harness `<out>.reasoning.jsonl` 同口径、不影响
    // 当前管线）：one-shot 无 transcript，逐 attempt 追加一行（纯落档零判定变化）
    if (resp.reasoningContent) {
      const reasoningOut = portfolio !== null ? join(args.out, "reflect.reasoning.jsonl") : `${args.out}.reasoning.jsonl`
      await appendFile(reasoningOut, `${JSON.stringify({ attempt, reasoningChars: resp.reasoningContent.length, ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}), reasoning: resp.reasoningContent })}\n`, "utf-8")
    }
    try {
      result = extractJson(resp.content || (resp.reasoningContent ?? "")) as ReflectResult
    } catch {
      lastIssues = ["output is not valid JSON"]
      const raw = resp.content || (resp.reasoningContent ?? "")
      console.log(`attempt ${attempt}: 输出无法解析为 JSON（content ${resp.content.length} 字符 / reasoning ${(resp.reasoningContent ?? "").length} 字符）`)
      console.log(`  tail: …${raw.slice(-300).replace(/\s+/g, " ")}`)
      continue
    }
    const prepared = prepareRevised(result, plan, args, validCtx)
    if (!prepared) {
      lastIssues = ["missing revisedPlan"]
      console.log(`attempt ${attempt}: 输出缺少 revisedPlan`)
      continue
    }
    if (prepared.dropped.length > 0) {
      console.log(`auto-repair: 移除 ${prepared.dropped.length} 个死规则/条目`)
      for (const d of prepared.dropped) console.log(`  - ${d}`)
    }

    const validation = validateWithSequence(prepared.revised, validCtx, args.sequenceFields, args.optionSequences, args.evolutionV3, args.evolutionV4)
    if (validation.ok) {
      const coverageIssues = ruleVerdictCoverageIssues(result.ruleVerdicts, oneShotCoverageInputOf(result))
      if (coverageIssues.length > 0) {
        lastIssues = coverageIssues
        console.log("attempt " + attempt + ": 范围化复核缺 " + coverageIssues.length + " 项")
        continue
      }
      const quality = assessArtifactQuality({
        ...(portfolio !== null
          ? {
              portfolio: {
                general: prepared.revised,
                singles: portfolio.singles.map((s) => ({ label: s.label, plan: s.plan })),
              },
            }
          : { plan: prepared.revised }),
        terminatedBy: "final",
        scopeComplete: true,
      })
      if (!quality.admissible) {
        lastIssues = quality.issues
        console.log("attempt " + attempt + ": 产物质量门拒绝：" + quality.issues.join("; "))
        continue
      }
      // ③ 弃牌自相残杀（one-shot：本路径**没有** lint 回注腿，故它是唯一的机械闸）：
      // 命中且还有第 2 次尝试（`attempt === 0`，独立预算 1）⇒ 回注一次；
      // 末次尝试仍命中 ⇒ 落盘 + 留痕（见下方两处 landing 前的 `markDiscardBurnRisk`）。
      const burn = checkDiscardBurn(prepared.revised, lintCtx)
      if (burn.defIds.length > 0 && shouldFeedBackDiscardBurn(burn, oneShotBurnRetries) && attempt === 0) {
        oneShotBurnRetries++
        lastIssues = burn.issues
        console.log(`attempt ${attempt}: 弃牌自相残杀校验命中 ${burn.defIds.length} 个 defId（${burn.defIds.join(", ")}）→ 回注重试（独立预算 ${oneShotBurnRetries}/${DISCARD_BURN_RETRY_BUDGET}；one-shot 无 lint 回注腿）`)
        for (const issue of burn.issues.slice(0, 10)) console.log(`  - ${issue}`)
        continue
      }
      revised = prepared.revised
      break
    }
    lastIssues = validation.issues.map((i) => `${i.path}: ${i.message}`)
    console.log(`attempt ${attempt}: 修订计划 ${validation.issues.length} 个校验问题`)
    for (const issue of validation.issues.slice(0, 10)) {
      console.log(`  ${issue.path}: ${issue.message}`)
    }
  }
  if (!revised || !result) {
    // one-shot 失败（校验/修复用尽）⇒ 与 author one-shot 同口径（P2-4）：不落盘 + 清该路径
    // 遗留产物；portfolio 模式 --out 为目录 ⇒ 按产物清单清理（portfolio.json 是输入 manifest，
    // 从不删；manifest 引用的输入计划文件同样按 isInput 跳过）。sidecar（prompt.txt）保留为证据。
    await failWithoutArtifacts({
      products: oneShotProducts({ working: null, portfolio, out: args.out, tag: portfolioTag, portfolioPath: args.portfolio }),
      reason: "reflect failed: 校验未通过且修复次数用尽",
      notes: [`sidecar（${oneShotPromptOut}）作为诊断证据保留`],
    })
    return
  }

  result.reviewCoverage = scopedReviewCoverage(result.ruleVerdicts, oneShotCoverageInputOf(result), "scoped-complete")

  if (portfolio !== null) {
    // one-shot portfolio 模式：LLM 的 revisedPlan = 新 general 层，singles 保留原样；产物目录式
    const working: WorkingPortfolio = {
      general: revised,
      singles: portfolio.singles.map((s) => ({
        label: s.label,
        opponentDeckCode: s.opponentDeckCode,
        plan: s.plan,
        ...(s.mode !== undefined ? { mode: s.mode } : {}),
      })),
      ...(portfolio.generalRoutes !== undefined ? { generalRoutes: portfolio.generalRoutes } : {}),
    }
    const tag = portfolioTag!
    // ③ 弃牌自相残杀留痕（落盘前检查点，逐层）：命中层写 `sampling.discardBurnRisk` + 警告行
    const landedWorking = markDiscardBurnRiskPortfolio(working, lintCtx)
    // one-shot 无轮次兜底语义（只有一次修复重试）⇒ 不标 salvage；写出点与 agentic 路径同一实现
    const landing = await landPlanArtifacts({
      products: oneShotProducts({ working: landedWorking, portfolio, out: args.out, tag, portfolioPath: args.portfolio }),
      salvage: false,
      afterWrite: async (written) => {
        // manifest 按落盘后的树写出（lineage 与文件内容同源；one-shot 不标 salvage，二者本应一致）
        await writePortfolioManifest({ outDir: args.out, tag, working: workingFromLanded({ working: landedWorking, outDir: args.out, tag, written }) })
        const reflectionOut = metricReportEvidence !== null
          ? { ...result, metricReport: metricReportEvidence.sidecarMeta }
          : result
        await writeFile(join(args.out, "reflect.reflection.json"), `${JSON.stringify(reflectionOut, null, 2)}\n`, "utf-8")
      },
    })
    if (!landing.planWritten) {
      // 防御：revised 非空 ⇒ 理论上恒落盘；走到此处说明产物清单与工作闭包脱节
      console.error(`reflect failed: portfolio 产物清单与工作闭包不一致（未落盘任何计划层）`)
      reportLandingCleanup(landing)
      process.exitCode = landing.exitCode
      return
    }
    const planFiles = portfolioPlanPaths({ outDir: args.out, tag, singleLabels: portfolio.singles.map((s) => s.label) }).all.map((p) => p.rel)
    console.log(`OK: portfolio → ${args.out}（one-shot，general planId=${revised.planId} parent=${plan.planId}；plans: ${planFiles.join(", ")}）`)
    console.log(`portfolioId=${portfolio.portfolioId} → singles=${landedWorking.singles.map((s) => `${s.label}:${s.plan.planId}`).join(",") || "（空）"}`)
    return
  }
  // ③ 弃牌自相残杀留痕（落盘前检查点，单树）：无风险 ⇒ 原树（逐字节不变）
  const landedRevised = markDiscardBurnRisk(revised, lintCtx)
  const single = await landPlanArtifacts({
    products: [{ path: args.out, plan: landedRevised }],
    salvage: false,
    afterWrite: async () => {
      const reflectionOut = metricReportEvidence !== null
        ? { ...result, metricReport: metricReportEvidence.sidecarMeta }
        : result
      await writeFile(`${args.out}.reflection.json`, `${JSON.stringify(reflectionOut, null, 2)}\n`, "utf-8")
    },
  })
  if (!single.planWritten) {
    console.error(`reflect failed: 未落盘 ${args.out}（one-shot 产物清单为空）`)
    reportLandingCleanup(single)
    process.exitCode = single.exitCode
    return
  }
  console.log(`OK: revised plan → ${args.out}`)
  console.log(`planId=${revised.planId} (parent=${plan.planId}) rules=${revised.rules?.length ?? 0} verdicts=${result.ruleVerdicts?.length ?? 0}`)
}

await main()
