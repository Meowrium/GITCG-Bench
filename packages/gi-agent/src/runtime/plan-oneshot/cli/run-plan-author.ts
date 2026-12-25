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
 * plan:author — one-shot 决策树生成（设计文档 §7 author CLI）。
 *
 * 用法：
 *   pnpm run plan:author -- --deck <code> (--opponent-deck <code> | --mirror | --unknown | --opponent-set <file>) --out <plan.json>
 *
 * 一次性调用 LLM 生成 GamePlanV1，本地校验；不合法则携带错误列表做
 * 修复重试（repair 次数可用 --repair N 调整，默认 2）。
 *
 * --opponent-set <file>（G2，Phase 4，General 起草模式）：文件接受 JSON 数组
 * ["<deckCode>",...] / { "opponents": [...] } / 换行文本（每行一个 deckCode，
 * 空行与 # 注释忽略）；与 --opponent-deck / --mirror / --unknown 互斥；与 --anchor
 * 同用 → 启动报错（MVP 不支持跨对手锚点）。user prompt 注入全部对手牌表详情 +
 * 稳健性写作纪律段落；context.opponent 无论 LLM 输出什么都被强制 unknown_deck
 * （prepareCandidate 归一化覆盖 + 校验保证，D3）。
 *
 * --turns N（N>1）进入 harness 有界 agent 循环模式（2026-08-28 harness 设计文档）：
 * 首轮提示词与 one-shot 完全相同（全量注入），此后 LLM 可经 request_modules
 * 按需索取补充模块、draft 提交草稿校验、final 定稿，至多 N 轮。
 * 效率统计落 <out>.harness.json，逐轮原文落 <out>.transcript.jsonl。
 *
 * **失败路径语义（P2-3，2026-09-17；实现见 cli/plan-landing.ts）**：三条起草路径
 * （one-shot / --candidates / --turns>1）失败一律**不落盘**，并删除 `--out` 路径上
 * 遗留的旧产物——消费方以文件存在为成功闸（`output/` 各实验目录 run.sh 的 `[ -f ]`），残留产物
 * 会与失败记录混读被误采信（`mon d7 t1` 实测：`terminatedBy=failed` + exit 1 却留下
 * 可用 plan）。`--turns>1` 另在 `<out>.harness.json` 标 `planWritten: false`；
 * `terminatedBy=turn_cap_draft`（轮次耗尽采用最后通过校验的 draft）允许落盘但双点标注
 * `salvage: true`（plan 的 `sampling.salvage` + harness.json）；落盘前按标注后内容重算
 * planId（H12 后 sampling 不进内容寻址 ⇒ 该重算对行为内容是恒等操作，只归一手改/旧口径产物）。
 *
 * --candidates N（2..4，v1 仅 --turns 1）进入 r0 多候选起草模式（决定稿 2026-09-08）：
 * 同一条输入在**同一对话**里分 N 轮依次起草，每轮产出一个自标注 archetype 的路线
 * 候选（第 k 轮可见前 k-1 个候选的完整 JSON，须显式拉开路线距离）；随后同模型
 * +1 次「即时评审」凭锚点层论证择一落地。全部候选落 `<out>.alternates.json`
 * （reflect 换轴素材），评审原文落 `<out>.candidate-review.json`。
 * 与 --anchor 兼容（N 个候选共享同一锚点）；与 --turns>1 互斥（harness 组合为扩展点）。
 *
 * --prompt-prefix <text>（临时趣味 A/B 注入通道，非正式实验口径）：把 `<text>` + 一个
 * 换行拼到**计划起草提示词的最开头**，其余 prompt 内容逐字节不变。只落在首条 user
 * 消息：one-shot 修复重试（attempt>0）、harness 后续轮、candidates 第 k 轮都不重复
 * 注入；两侧对照臂除该旗标外全部参数逐字节相同（见 cli/prompt-prefix.ts）。
 * 已知边界：与 `--anchor` 同用时前缀落在 **plan-drafting** 提示词（锚点阶段提示词
 * 不加前缀）——锚点模式此前缀语义未定义，不要在该模式下比较。
 */

import { reserveV3Output } from "../v3-output.js"
// 只取**零 import** 的预算缺省：作者 CLI 的冷启动不能经由 v3-config 提前拉进
// `@gi-tcg/core`（源码模式下会把 esbuild `__name` 助手的初始化顺序打坏）。
import { V3_AUTHOR_TURNS_DEFAULT, V3_AUTHOR_TURNS_MIN } from "../evolution/v3-budget-defaults.js"
import { appendFile, writeFile, mkdir, readFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { DEFAULT_ASSETS_MANAGER, type AssetsManager } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import type { GameData, Version } from "@gi-tcg/core"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { createDeckContext } from "@gi-tcg/llm-deck-analyzer"
import { chatCompletion, extractJson, loadDotEnvFallback, resolveMaxTokensDetail, parsePositiveIntFlag, parseFiniteNumberFlag, type MaxTokensSource } from "./llm.js"
import { portfolioCrossLayerIssues } from "../rule-chain.js"
import { ANCHOR_SYSTEM_PROMPT, applyV3PromptFixes, applyV4AuthorOverlay, authorSystemPrompt, authorSystemPromptFor, buildCandidateReviewSystemPrompt, formatPromptSidecar, parseCompressionPromptMode, parseDecisionClauses, parseOptionSequencesMode, parseSequenceFieldsMode, parseStrategyForm, type CompressionPromptMode, type DecisionClause, type OptionSequencesMode, type SequenceFieldsMode, type StrategyFormMode } from "./plan-prompts.js"
import { runAgentLoop } from "./agent-loop.js"
import type { AgentLoopTurnPosition } from "./agent-loop.js"
import { failAuthorWithoutArtifact, landAgenticPlan, markDiscardBurnRiskPlan, discardBurnRiskWarningLine, writeHarnessSidecars } from "./plan-landing.js"
import { createModuleResolver, oneLine } from "./modules.js"
import { v3DeniedModuleKinds } from "./v3-evidence-input.js"
import { assessArtifactQuality, type ArtifactQualityAssessment, type ArtifactQualityTermination } from "./artifact-quality.js"
import { renderDeckDetail, skillIdsByCore } from "./deck-detail.js"
import { runCandidateSession } from "./candidate-session.js"
import { buildCardFaceTable, type CardFaceTable } from "../card-face-table.js"
import { buildAnchorAssertionsSidecar, checkAnchorAssertions, type AnchorCheckIssue, type AnchorCheckResult } from "./author-anchor-check.js"
import { attachAnchorLinkage } from "./anchor-plan-linkage.js"
import { cardCountMapOf } from "../fields.js"
import { buildSkillOwnerIndex, type CardVocabulary, type SkillOwnerIndex } from "../action-ref-provenance.js"
import { validateGamePlan, computePlanId, autoRepairPlan, normalizePlanNumericFields, autoRepairCounts, autoRepairNote } from "../validate.js"
import { applyFirstGenerationLineage } from "../plan-lineage.js"
import { v4StageGateIssues } from "../v4-stage-gate.js"
export { v4StageGateIssues } from "../v4-stage-gate.js"
import { v4OptInEnabled, v4OptInIssue } from "./plan-v4-flags.js"
import type { PlanValidationOptions } from "../validate.js"
import type { PlanValidationContext } from "../validate.js"
import { lintPlan, lintIssueLines, shouldFeedBackLint, checkDiscardBurn, shouldFeedBackDiscardBurn, DISCARD_BURN_RETRY_BUDGET, type DiscardBurnCheck, type PlanLintContext, type PlanLintFinding, type PlanLintOptions } from "../fields-lint.js"
import { planSamplingMetaOf } from "../game-plan-v1.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { buildOpponentSetPromptSections, parseOpponentSetFile } from "./author-opponent-set.js"
import { assetsManagerForVersion, applyAuthorGameVersion, parseGameVersion } from "../version.js"
import { RepositoryAuthorAssets } from "../repository-author-assets.js"
import { buildAlternatesSidecar } from "../plan-graft.js"
import { candidateMechanismDiffOf, PLAN_MECHANISM_AXES, isPlanMechanismAxis, type CandidateMechanismDiff } from "../plan-diff.js"
import { applyPromptPrefix, readPromptPrefix } from "./prompt-prefix.js"
import {
  buildPopulationAuthorNote,
  formatPopulationExcludeSection,
  formatPopulationThoughtSummarySection,
  formatPopulationThForwardSection,
  parsePopulationExclude,
  parsePopulationExcludeEnvelope,
  parsePopulationThForward,
  populationThoughtSummaryIssues,
} from "./population-author-note.js"
import { deriveMeshSkeleton, type MeshSkeletonInput, type MeshSkeletonOutput } from "../mesh-skeleton.js"
import { countMeshSkeleton, formatMeshSkeletonSection } from "./mesh-skeleton-section.js"
import { anchorWithComboLines, buildScriptSkeleton, countScriptSkeletonAssembly } from "./script-skeleton-section.js"
import { deriveScriptSkeletons } from "../script-skeleton.js"
import { compileComboLines } from "../script-compile.js"
import { loadCharacterSkillProfiles } from "../../../knowledge/character-skill-profiles.js"
import { ROUTE_COMPARE_V3_CONTRACT, ROUTE_R1_START_DICE, buildRouteCompareFollowUp, buildRouteCompareRecord, buildRouteCompareStage, buildRouteCompareV3FollowUp, buildRouteCompareV3Record, buildRouteCompareV3Stage, isV2RouteCompareStageEnabled, isV3RouteCompareStageEnabled, routeCompareAdmission, validateRouteCompareCommand, validateRouteCompareV3Command, type RouteCompareAnyStage, type RouteCompareSubmission, type RouteCompareV3Submission } from "./v2-route-compare.js"
import {
  V3_SANDBOX_EXTENDED_RULE_COR_MAX,
  assertV3ProbToolGate,
  assertV3SandboxGate,
  createV3SandboxCorrection,
  v3ProbToolSystemSection,
  v3SandboxCorrectionEnabled,
  v3SandboxSystemSection,
  v4SandboxScenarioSection,
} from "./v3-sandbox-correction.js"

export interface AuthorArgs {
  evolutionV3?: boolean
  /**
   * `--evolution-v4`（V4 独立 opt-in；**必须同时给 `--evolution-v3`**）。
   *
   * 只做两件阶段三的事，缺省（undefined/false）⇒ 旧臂逐字节不变：
   * ① **提示词**：系统提示词叠加 V4 条款（`phaseClass` 三类阶段词表 + 四条结构要求，并反转
   *    V3 的「意图不得复刻阶段切换」那句），见 `plan-prompts.ts` 的 `applyV4AuthorOverlay`；
   * ② **结构校验**：接收边界（one-shot / harness / candidates 三条路径）在 `validateGamePlan`
   *    通过后，再跑独立的 `v4-stage-gate`（Opening/Convert/Close 覆盖 + 跨阶段出边 +
   *    拒绝仅 `round == 1`），issue 走**同一条 `--repair` 回注通道**。
   *
   * 不碰 `validate.ts`（通用字段校验由另一条工作线扩展），也不改 `plan-player-io.ts` /
   * `batch-runner.ts` / postfreeze：本旗标只影响起草期的提示词与接收校验。
   */
  evolutionV4?: boolean
  /**
   * `--v3-sandbox`（生产 Tool 臂专用，**必须同时给 `--evolution-v3`**）：
   * 在 harness 的修错回合里开放确定性规则沙盒（`dry_run_opening` / `simulate_line`）。
   * 缺省 undefined ⇒ 与改动前逐字节相同（协议无 sandbox 命令、提示词无本段、harness 无
   * sandbox 键）；Mental 臂因此拿不到任何沙盒读数。
   */
  v3Sandbox?: boolean
  /** `--v3-prob-tool`（需要 `--evolution-v3` + `--v3-sandbox`）：开放拆池精确概率计算工具 */
  v3ProbTool?: boolean
  /** `--v3-telemetry-prompt`（需要 `--evolution-v3`）：opt-in 注入 Tier 0 `reflexRules` 与 2B 新字段说明 */
  v3TelemetryPrompt?: boolean
  /** `--v3-cand-predicates`（需要 `--evolution-v3`）：opt-in 注入只读公开候选谓词 `cand.exists.*` 文档 */
  v3CandPredicates?: boolean
  /** `--v3-then-fallbacks`（需要 `--evolution-v3`）：opt-in 注入规则内 `thenFallbacks` 动作备选链文档 */
  v3ThenFallbacks?: boolean
  /** `--v3-sandbox-max-calls <1..4>`（需要 `--evolution-v3` + `--v3-sandbox`）：匹配对照臂放宽 ruleCOR 上限 */
  v3SandboxMaxCalls?: number
  /** 臂 B/C/D opt-in：定向修复 V3 系统提示词自相矛盾条款 */
  v3PromptFix?: boolean
  /** 臂 C opt-in：允许 Single 层 `opening.chooseActive` 无 `when` 默认首发覆盖 */
  v3DefaultOpener?: boolean
  /** 臂 D opt-in：Single 层作为独立自包含 `GamePlanV2`（不继承 General、禁用 `insertBefore`） */
  v3IndependentSingle?: boolean
  deck: string
  opponent: { kind: "mirror" } | { kind: "known_deck"; deckCode: string } | { kind: "unknown_deck" }
  /**
   * General 起草模式（--opponent-set <file>，G2）：对手集合文件路径；
   * 设置后 opponent 固定 unknown_deck（D3），prompt 注入全部对手详情 + 稳健性纪律。
   * 与 --opponent-deck/--mirror/--unknown 互斥；与 --anchor 同用 → 启动报错（MVP 不支持跨对手锚点）。
   */
  opponentSetFile?: string
  /** 解析后的对手集合（main() 读文件后填充；供 buildUserPrompt 分支） */
  opponentSetCodes?: string[]
  /** Single 专用：已定稿 General 的路径（--general-plan；与 --opponent-set 互斥） */
  generalPlanFile?: string
  /** main() 读取并校验后的 General 及完整原文；不改变 author 产物的落盘 schema */
  generalPlan?: GamePlanV1
  generalPlanText?: string
  out: string
  author: string
  repair: number
  /** 开推理（scnet DeepSeek 等推理可靠的通道用） */
  thinking: boolean
  temperature: number
  seed: number | undefined
  /** 覆盖 OPENAI_MODEL（如通道上某模型被限流时切换） */
  model: string | undefined
  /** 两阶段起草：先产出策略锚点 JSON，再携带锚点起草计划（消融臂） */
  anchor: boolean
  /** 输出 token 预算：长推理模型（MiniMax-M3 reasoning 可达 ~10 万字符）需调大 */
  maxTokens: number
  /** `maxTokens` 的取值出处（`cli` / `env` / `fallback`；CG-L5-06，写 `sampling.maxTokensSource`） */
  maxTokensSource: MaxTokensSource
  /** 思考强度档（reasoning_effort 透传，如 low/high/max；缺省不发） */
  thinkingEffort?: string
  /** SSE 流式接收：大预算长推理请求必须（否则网关 300s 流超时掐断） */
  stream: boolean
  /** harness 模式轮次上限：1 = one-shot（默认，对照臂）；>1 = 有界 agent 循环 */
  turns: number
  /** harness 全程模块送达预算 */
  moduleBudget: number
  /** harness 单轮最多送达模块数 */
  perTurnModules: number
  /**
   * r0 多候选起草（--candidates N，2..4；v1 仅 one-shot --turns 1）：
   * 同一对话 N 轮顺序起草（各带 --repair 预算；重复候选回注重出）→ 同模型即时评审择一 → 全部候选落
   * `<out>.alternates.json`（含被选中者）供 reflect 换轴，评审原文落
   * `<out>.candidate-review.json`。与 --anchor 兼容（候选共享同一锚点）。
   */
  candidates?: number
  /**
   * 多候选**机制化差异**判据（`--candidate-differentiation on|off`，**默认 off = 旧路径逐字节不变**）：
   * on 时每个候选必须声明 `mechanisms`（封闭词表：opening/rules/phases/selectCard/values/budget/fallback），
   * 且新候选与每个已收录候选都要满足 `plan-diff` 的最小差异判据
   * （opening ≥1 + 规则/时序 ≥1 条实质叶，全部落在声明机制内；只改 reason/planId 不算不同）。
   * 判据不通过时把 issues 回注（计入 `--repair` 预算），不静默收录。
   */
  candidateDifferentiation: boolean
  /**
   * 游戏版本钉扎（--game-version <v>，V1）：显式指定时 prompt 卡面数据按该版本
   * （versioned AssetsManager，§2.2 实测静态 API 支持引擎版本串），产物写
   * context.gameVersion，校验用该版本数据做存在性检查；缺省不写（未钉版本，
   * 保持旧产物形态，prompt 数据源仍为 latest）。
   */
  gameVersion?: Version
  /**
   * 提示词开头注入文本（--prompt-prefix，临时趣味 A/B 注入通道）：拼到首条
   * **计划起草** user 消息最开头（`<text>` + `\n` + 原文），修复重试与后续轮不重复。
   * 缺省/空串 = 不注入（对照臂零改动）。实现见 cli/prompt-prefix.ts。
   */
  promptPrefix?: string
  /**
   * 压缩提示词开关（--compression-prompt on|off，默认 on = 2026-09-11 压缩改造后的
   * prompt）：off = 控制臂——与处理臂同代码、仅提示词回到压缩改造前形态（author 的
   * `# Rule economy` 节不拼）。见 plan-prompts.ts 的片段装配。
   */
  compressionPrompt: CompressionPromptMode
  /**
   * 序列设施开关（--sequence-fields on|off，默认 on = F1/F2/F3/F4 新设施可见）：
   * ① 提示词——on 时拼 sequence-fields / sequence-advice 两个条件片段；
   * ② author 路径校验——off 时 validateGamePlan 的 sequenceFields=false 把新字段 /
   *    sets/setsTurn / anyOf 形状按未知字段/未知键拒收，问题计入 --repair 预算回注。
   * off 的系统提示词逐字节等于序列设施改动前（plan-prompts.ts 的片段装配）。
   */
  sequenceFields: SequenceFieldsMode
  /**
   * 起草形态（`--strategy-form v1|v2`，默认 v1 = 今日形态；策略网统一设计 P2 §5.1）：
   * v2 = 系统提示词拼 `mesh-v2-spec`（GamePlanV2 意图层 spec）+ `mesh-authoring`
   * （§5.1 三条纪律 + §5.4 边界），首轮 user 消息注入 `# Intent mesh skeleton`
   * 机械骨架段（不占模块预算），并落 `<out>.mesh-skeleton.json` 旁档（推导器输出逐字）。
   * v1 = 全部占位行删除 ⇒ 提示词逐字节等于改动前（plan-prompts.test.ts 的 sha 基线）。
   */
  strategyForm: StrategyFormMode
  /**
   * intent script 宏动作序列开关（`--option-sequences on|off`，**默认 off = 今日形态逐字节不变**；
   * 方案 B P1，规格 §6.1/§6.2）：
   * ① 提示词——on **且** `--strategy-form v2` 时拼两个条件片段（`intent-script.md` 嵌在
   *    `mesh-v2-spec.md` 末尾的 `@@INTENT_SCRIPT@@`；`intent-script-advice.md` 续写
   *    author-system 的 Planning advice）；v1 或 off 时两个占位行连同行尾删除；
   * ② author 路径校验——off 时 `validateGamePlan` 的 `optionSequences=false` 把 `intent.script`
   *    按**未知键**拒收（与序列设施同一条 issue 通道），问题计入 `--repair` 预算回注。
   */
  optionSequences: OptionSequencesMode
  /**
   * 牌表结构化标记（`--deck-detail-markers on|off`，默认 on）：在 skill/card 行注入
   * 数据派生的标记——技能能量获取（`energy +1` / `energy +0 · this skill grants no
   * energy`，来自引擎 `initiativeSkillConfig.gainEnergy`，宵宫 13052 是实测反例）、
   * 隐藏技能、卡牌快/慢动作（`fast action` / `slow · combat action`，与引擎
   * `shouldFast = !tags.includes("action")` 同判据）、可用次数/持续回合/不可调和。
   * off = 渲染逐字节回到补齐前（A/B 控制臂）。
   */
  deckDetailMarkers: boolean
  /**
   * 决策纪律条款集（`--decision-discipline`，默认 off = 今日形态逐字节不变）。
   * **实验开关，不建议默认开启**；默认 off 的语义 = 旧捆绑包全关（连字节都不动）。
   * `on` = 198 号 bundle 五条（endchk,idem,candsem,econ,layers）；也接受逗号分隔子集
   * （单变量 A/B），条款 id 见 plan-prompts.ts 的 DecisionClause。off = 占位行删除
   * ⇒ 提示词与改动前逐字节一致（plan-prompts.test.ts 的六 sha 基线不变）。
   *
   * 逐条款实测结论（2026-09-17 P2-2 定案；读数见 output/decision-discipline-{ab,split}-20260917）：
   * - `econ,phases`：**唯一不伤任何一侧**的组合（d1 +6.3pp / d7 ±0.0pp），但**未证明收益**；
   * - `endchk`：在 d7 **有害**（相对 null −46.9/−68.8pp）；
   * - `idem`：单独**无效**（13052 零效果施放反而 76→311）；`candsem`/`layers` 单独无收益；
   * - 无任何条款复现 bundle 的行为修复；bundle `on` 在 d1 稳健受害（−18.8/−18.7/−28.1pp）。
   */
  decisionClauses: DecisionClause[]
  /**
   * WP3 种群起草（**三个旗标都 V3-only**：缺 `--evolution-v3` 启动报错；缺省 ⇒ 提示词、
   * 校验、落盘与改动前逐字节一致）。
   *
   * - `--population-exclude <file>`：机制排除表路径（`V3PopulationExcludeV1`，纯结构字符串）。
   *   只是**提示词**输入：本代个体必须换一条结构轴，不参与任何读数。
   * - `--population-author-note <path>`：TH 旁档目标路径。给了它 ⇒ 最终稿必须自带顶层
   *   `thoughtSummary`（200–300 计量词、非 CoT、无 V/H），校验通过后**只**为被采纳的 final
   *   落这份旁档；draft 里的 TH 一律忽略。
   * - `--population-th-forward <file>`：把**已采纳**的 TH 原样带过来（refresh 的 Single 起草）。
   *   给了它 ⇒ 不向模型要 General TH（提示词明说不许重写），TH 文本只来自这份文件。
   */
  populationExcludeFile?: string
  /** `main()` 读入并校验后的机制排除表（空数组 = 初代无排除，仍然照常回注结构差异段） */
  populationExclude?: string[]
  /** 可选：来自 `population.exclude.json` 的分层多样性引导（缺省 undefined，提示词逐字节不变） */
  populationStratifiedGuidance?: string
  populationAuthorNote?: string
  populationThForwardFile?: string
  /** `main()` 读入并校验后的 TH 正文（只有 `--population-th-forward` 路径有值） */
  populationThForward?: string
}

/**
 * author 单次 LLM 调用的默认输出预算。2026-09-13 由 32768 提到 65536（与
 * DEFAULT_REFLECT_MAX_TOKENS 对齐）——mulligan-probe-20260913 实测 deepseek-flash
 * 起草 reasoning 吃满 32768 → JSON 截断、one-shot 无 salvage，deck d0 连失败两次
 * 浪费 7 次调用。解析优先级：--max-tokens > env（OPENAI_MAX_TOKENS / 供应商变量，
 * 见 llm.ts resolveMaxTokens）> 本默认值。
 */
const DEFAULT_AUTHOR_MAX_TOKENS = 65536

/**
 * plan:author 的**已知旗标全集**（F9，2026-09-20）：未知旗标一律报错退出，不再静默忽略
 * （拼错的实验开关会让"处理臂"静默跑成控制臂——与 plan:gate / plan:select 的严格解析同口径）。
 * 布尔旗标（--mirror/--unknown/--anchor/--no-thinking/--stream）在 `AUTHOR_BOOLEAN_FLAGS`。
 */
const KNOWN_AUTHOR_FLAGS: ReadonlySet<string> = new Set([
  "--deck", "--out",
  "--opponent-deck", "--mirror", "--unknown", "--opponent-set", "--general-plan",
  "--anchor", "--candidates", "--author", "--model", "--repair",
  "--temperature", "--seed", "--max-tokens", "--thinking-effort",
  "--stream", "--no-thinking", "--turns", "--module-budget", "--per-turn-modules",
  "--game-version", "--prompt-prefix", "--compression-prompt", "--sequence-fields",
  "--strategy-form", "--decision-discipline", "--deck-detail-markers", "--option-sequences",
  "--candidate-differentiation", "--evolution-v3",
  // V4 独立 opt-in（阶段三：全周期状态机提示词 + 结构闸；必须同时给 --evolution-v3）
  "--evolution-v4",
  // WP4 修错回合沙盒（V3-only、布尔；缺省不出现 ⇒ 协议/提示词/产物逐字节不变）
  "--v3-sandbox",
  "--v3-prob-tool",
  "--v3-telemetry-prompt",
  "--v3-cand-predicates",
  "--v3-then-fallbacks",
  "--v3-sandbox-max-calls",
  // V3 策略改进消融实验旗标（V3-only、布尔；缺省不出现 ⇒ 提示词/校验/产物逐字节不变）
  "--v3-prompt-fix", "--v3-default-opener", "--v3-independent-single",
  // WP3 种群起草（V3-only；缺省不出现 ⇒ 提示词/校验/落盘逐字节不变）
  "--population-exclude", "--population-author-note", "--population-th-forward",
])
/** 不接值的布尔旗标（其余已知旗标都吃一个值——值可合法地以 `--` 开头，如 `--prompt-prefix "--x"`） */
const AUTHOR_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--mirror", "--unknown", "--anchor", "--no-thinking", "--stream", "--evolution-v3", "--evolution-v4", "--v3-sandbox", "--v3-prob-tool", "--v3-telemetry-prompt", "--v3-cand-predicates", "--v3-then-fallbacks", "--v3-prompt-fix", "--v3-default-opener", "--v3-independent-single",
])

/**
 * 路径类旗标的值：给出就必须是**非空路径**（空串/纯空白 ⇒ 启动报错，不静默当缺省）。
 * 只做形态检查，不碰文件系统（读文件在 `main()`，那里才有 async IO 与明确错误面）。
 */
function readOptionalPathFlag(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new Error(`${flag} 需要非空的文件路径`)
  return trimmed
}

/**
 * 纯函数：解析 plan:author 的 argv（默认取 `process.argv`）。
 * **所有错误路径改为抛错**（此前直接 `console.error` + `process.exit(1)`——不可单测，
 * 且会让"未知旗标"这类形态静默通过）；调用方 `main()` 统一 catch → stderr + exit 1。
 */
export function parseArgs(argv: readonly string[] = process.argv.slice(2)): AuthorArgs {
  const args = argv.filter((a) => a !== "--")
  // F9：未知旗标 / 多余位置参数一律报错（值一律跟在已知旗标之后；值本身可含 `--` 前缀）
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith("--")) throw new Error(`unexpected positional argument: ${a}`)
    if (!KNOWN_AUTHOR_FLAGS.has(a)) throw new Error(`unknown flag: ${a}`)
    if (!AUTHOR_BOOLEAN_FLAGS.has(a)) i++ // 跳过该旗标的值
  }
  const get = (name: string): string | undefined => {
    const i = args.indexOf(`--${name}`)
    return i >= 0 ? args[i + 1] : undefined
  }
  const deck = get("deck")
  const out = get("out")
  if (!deck || !out) {
    throw new Error("usage: plan:author -- --deck <code> (--opponent-deck <code> | --mirror | --unknown | --opponent-set <file>) [--general-plan <general.json> (Single only, excludes --opponent-set)] --out <plan.json> [--anchor] [--candidates 3] [--candidate-differentiation on|off] [--author <name>] [--repair N] [--temperature 0.2] [--seed N] [--model <name>] [--max-tokens 65536] [--thinking-effort <level>] [--stream] [--turns 1] [--module-budget 12] [--per-turn-modules 4] [--game-version v6.6.0] [--no-thinking] [--prompt-prefix <text>] [--compression-prompt on|off] [--sequence-fields on|off] [--strategy-form v1|v2] [--decision-discipline off|on|<clause,clause> (experimental; off by default)] [--option-sequences on|off (default off; only affects --strategy-form v2)] [--deck-detail-markers on|off] [--evolution-v3] [--evolution-v4 (requires --evolution-v3; full-cycle stage prompt + stage gate)] [--population-exclude <file>] [--population-author-note <path>] [--population-th-forward <file>] (the three --population-* flags are V3-only)")
  }
  // --compression-prompt（压缩提示词 A/B，2026-09-13）：缺省 on；非法值启动报错（不静默兜底）
  const compressionPrompt = parseCompressionPromptMode(get("compression-prompt"))
  // --sequence-fields（序列设施 A/B，2026-09-14）：缺省 on；非法值启动报错（不静默兜底）
  const sequenceFields = parseSequenceFieldsMode(get("sequence-fields"))
  // --strategy-form（起草形态 V1/V2，P2）：缺省 v1；非法值启动报错（不静默兜底）
  const evolutionV3 = args.includes("--evolution-v3")
  // --v3-sandbox（WP4）：生产 Tool 臂的修错回合沙盒。只在 --evolution-v3 下成立——
  // 没有 Mental 对照臂时静默降级会让四臂对照的归因作废，所以启动即拒（不静默忽略）。
  const v3Sandbox = args.includes("--v3-sandbox")
  assertV3SandboxGate({ v3Sandbox, evolutionV3 })
  const v3ProbTool = args.includes("--v3-prob-tool")
  assertV3ProbToolGate({ v3ProbTool, v3Sandbox, evolutionV3 })
  const v3TelemetryPrompt = args.includes("--v3-telemetry-prompt")
  if (v3TelemetryPrompt && !evolutionV3) {
    throw new Error("--v3-telemetry-prompt requires --evolution-v3")
  }
  const v3CandPredicates = args.includes("--v3-cand-predicates")
  if (v3CandPredicates && !evolutionV3) {
    throw new Error("--v3-cand-predicates requires --evolution-v3")
  }
  const v3ThenFallbacks = args.includes("--v3-then-fallbacks")
  if (v3ThenFallbacks && !evolutionV3) {
    throw new Error("--v3-then-fallbacks requires --evolution-v3")
  }
  const v3SandboxMaxCallsRaw = get("v3-sandbox-max-calls")
  let v3SandboxMaxCalls: number | undefined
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
  const v3PromptFix = args.includes("--v3-prompt-fix")
  const v3DefaultOpener = args.includes("--v3-default-opener")
  const v3IndependentSingle = args.includes("--v3-independent-single")
  if ((v3PromptFix || v3DefaultOpener || v3IndependentSingle) && !evolutionV3) {
    throw new Error("--v3-prompt-fix / --v3-default-opener / --v3-independent-single require --evolution-v3")
  }
  // --evolution-v4（V4 独立 opt-in；阶段三）：V4 是 **V3 之上的增量**（V4 条款的锚点住在
  // V3 的产物里、结构闸判的是 V3 的 GamePlanV2 意图图），所以缺 V3 时启动即拒——不能让
  // "V4 臂"悄悄跑成 V3 臂，也不能让 V4 闸套在 V1 计划上。
  const evolutionV4 = v4OptInEnabled(args)
  const evolutionV4Issue = v4OptInIssue(args, "author")
  if (evolutionV4Issue !== null) throw new Error(evolutionV4Issue)
  const strategyForm = parseStrategyForm(get("strategy-form") ?? (evolutionV3 ? "v2" : undefined))
  // --deck-detail-markers（牌表结构化标记）：缺省 on；非法值启动报错（不静默兜底）
  const deckDetailMarkersRaw = get("deck-detail-markers")
  if (deckDetailMarkersRaw !== undefined && deckDetailMarkersRaw !== "on" && deckDetailMarkersRaw !== "off") {
    throw new Error(`--deck-detail-markers 只接受 on|off（本次 ${JSON.stringify(deckDetailMarkersRaw)}）`)
  }
  const deckDetailMarkers = deckDetailMarkersRaw !== "off"
  // --decision-discipline（决策纪律条款 A/B）：缺省 off；非法条款启动报错（不静默兜底）
  const decisionClauses = parseDecisionClauses(get("decision-discipline"))
  // --option-sequences（intent script 宏动作序列 A/B，方案 B P1）：**缺省 off**（今日形态逐字节
  // 不变）；非法值启动报错（不静默兜底）。只在 `--strategy-form v2` 下才改变提示词（嵌套门控）。
  const optionSequences = parseOptionSequencesMode(get("option-sequences"))
  if (evolutionV3 && (strategyForm !== "v2" || optionSequences !== "off" || sequenceFields !== "on")) {
    throw new Error("--evolution-v3 requires V2, --sequence-fields on and --option-sequences off")
  }
  // --prompt-prefix（临时趣味注入通道）：拼到计划起草提示词最开头；缺省/空串 = 不注入
  const promptPrefix = readPromptPrefix(args)
  if (evolutionV3 && (args.includes("--anchor") || promptPrefix !== undefined || decisionClauses.length > 0)) {
    throw new Error("--evolution-v3 excludes legacy anchor, free prompt prefixes and decision-discipline variants")
  }
  // ── WP3 种群起草（三个旗标都 V3-only；缺省 ⇒ 后面一切分支都不进）──────────────────
  //
  // 为什么强制 V3：机制排除表 / TH 旁档 / TH 继承都是**种群**概念，只对
  // `--evolution-v3`（GamePlanV2 + 三轮协议）成立。让旧臂带上它们会造出"看起来是种群、
  // 实际没跑种群协议"的产物——宁可在 argv 层直接拒。
  const populationExcludeFile = readOptionalPathFlag(get("population-exclude"), "--population-exclude")
  const populationAuthorNote = readOptionalPathFlag(get("population-author-note"), "--population-author-note")
  const populationThForwardFile = readOptionalPathFlag(get("population-th-forward"), "--population-th-forward")
  const populationFlagsPresent = populationExcludeFile !== undefined
    || populationAuthorNote !== undefined
    || populationThForwardFile !== undefined
  if (populationFlagsPresent && !evolutionV3) {
    throw new Error(
      "--population-exclude / --population-author-note / --population-th-forward 都是 --evolution-v3 专用旗标："
        + "种群起草只在 V3（GamePlanV2 + 三轮协议）成立，旧臂请去掉这些旗标",
    )
  }
  // r0 多候选起草：2..4 的整数；v1 仅 one-shot（harness 组合为扩展点）
  const candidateDifferentiationRaw = get("candidate-differentiation")
  if (candidateDifferentiationRaw !== undefined && candidateDifferentiationRaw !== "on" && candidateDifferentiationRaw !== "off") {
    throw new Error(`--candidate-differentiation 只接受 on|off（本次 ${JSON.stringify(candidateDifferentiationRaw)}）`)
  }
  const candidateDifferentiation = candidateDifferentiationRaw === "on"
  const candidatesRaw = get("candidates")
  let candidates: number | undefined
  if (candidatesRaw !== undefined) {
    const n = Number(candidatesRaw)
    if (!Number.isInteger(n) || n < 2 || n > 4) {
      throw new Error(`--candidates 必须是 2..4 的整数（本次 ${candidatesRaw}）`)
    }
    candidates = n
  }
  // F9 数值旗标边界（2026-09-20；2026-09-21 与 `cli/llm.ts` 的共享助手统一，文案同源）：
  //  · 正整数 ⇒ `parsePositiveIntFlag`；  · 有限数 ⇒ `parseFiniteNumberFlag`；
  //  · 共享助手不含的额外腿（≥0 整数 / ≥0 有限数 / 整数）就地断言，文案自述其约束。
  // 此前 `Number(get(...))` 无校验：`--turns abc` → NaN ⇒ `NaN > 1` 为假 ⇒ **静默退回 one-shot**。
  // `--evolution-v3` 的缺省轮次是 9（不是 3）：三轮只够"声明→草稿→定稿"各一次，任何一次
  // 被拒就没有纠正余地；官方 Flash 实战在默认 3 轮下交不出合格草稿。下限仍是 3。
  const turns = parsePositiveIntFlag("--turns", get("turns"), evolutionV3 ? V3_AUTHOR_TURNS_DEFAULT : 1)
  if (evolutionV3 && turns < V3_AUTHOR_TURNS_MIN) throw new Error(`--evolution-v3 requires --turns >= ${V3_AUTHOR_TURNS_MIN} for route_compare`)
  // 修错回合只在 harness 循环里存在：one-shot 没有"可以花掉一次工具调用的下一轮"，
  // 配了也只是静默无效果，所以启动即拒（与 --evolution-v3 的 turns 闸同口径）。
  if (v3Sandbox && turns < 2) {
    throw new Error("--v3-sandbox requires the harness loop (--turns > 1): a one-shot run has no correction turn to spend a sandbox call on")
  }
  const repairRaw = get("repair")
  const repair = parseFiniteNumberFlag("--repair", repairRaw, 2)
  if (repairRaw !== undefined && (!Number.isInteger(repair) || repair < 0)) {
    throw new Error(`--repair 必须是 ≥0 的整数（本次 ${JSON.stringify(repairRaw)}）`)
  }
  const moduleBudgetRaw = get("module-budget")
  const moduleBudget = parseFiniteNumberFlag("--module-budget", moduleBudgetRaw, 12)
  if (moduleBudgetRaw !== undefined && (!Number.isInteger(moduleBudget) || moduleBudget < 0)) {
    throw new Error(`--module-budget 必须是 ≥0 的整数（本次 ${JSON.stringify(moduleBudgetRaw)}）`)
  }
  const perTurnModules = parsePositiveIntFlag("--per-turn-modules", get("per-turn-modules"), 4)
  const temperatureRaw = get("temperature")
  const temperature = parseFiniteNumberFlag("--temperature", temperatureRaw, 0.2)
  if (temperatureRaw !== undefined && temperature < 0) {
    throw new Error(`--temperature 必须 ≥ 0（本次 ${JSON.stringify(temperatureRaw)}）`)
  }
  const seedRaw = get("seed")
  const seed = seedRaw !== undefined ? parseFiniteNumberFlag("--seed", seedRaw, 0) : undefined
  if (seedRaw !== undefined && seed !== undefined && !Number.isInteger(seed)) {
    throw new Error(`--seed 必须是整数（本次 ${JSON.stringify(seedRaw)}）`)
  }
  if (get("max-tokens") !== undefined) parsePositiveIntFlag("--max-tokens", get("max-tokens"), 1)
  if (candidates !== undefined && turns > 1) {
    throw new Error("--candidates 与 --turns>1（agentic harness）暂不兼容：v1 多候选仅支持 one-shot（--turns 1），harness 组合为后续扩展点。请去掉其一。")
  }
  // V1 版本钉扎：--game-version 封闭校验（非法版本串 → 启动报错并列出可用版本）
  let gameVersion: Version | undefined
  try {
    gameVersion = parseGameVersion(get("game-version"))
  } catch (e) {
    throw new Error(`--game-version 非法：${e instanceof Error ? e.message : e}`)
  }
  const opponentSetFile = get("opponent-set")
  const generalPlanFile = get("general-plan")
  if (generalPlanFile !== undefined && generalPlanFile.trim() === "") {
    throw new Error("--general-plan 需要一个文件路径（已定稿 General 的 JSON）")
  }
  if (opponentSetFile !== undefined && generalPlanFile !== undefined) {
    throw new Error("--general-plan 与 --opponent-set 互斥：General 产物是 Single 的输入，不能再用于 General 起草")
  }
  if (generalPlanFile !== undefined && !args.includes("--opponent-deck")) {
    throw new Error("--general-plan 仅用于 Single 起草，必须同时指定 --opponent-deck")
  }
  if (v3IndependentSingle && generalPlanFile !== undefined) {
    throw new Error("--v3-independent-single 与 --general-plan 互斥：independent Single 不继承 General")
  }
  if (v3IndependentSingle && !args.includes("--opponent-deck")) {
    throw new Error("--v3-independent-single 仅用于 Single 起草，必须指定 --opponent-deck")
  }
  // 种群旗标的模式归属（**按语义**而不是按方便）：
  // - `--population-exclude` 是"本代个体换一条结构轴"，只对 General 起草成立——Single 是
  //   对手特化，不该被种群排除表约束；带进 Single 只会让提示词自相矛盾；
  // - `--population-th-forward` 是"已有被采纳的 General TH 原样带过来"，只对 Single 起草成立
  //   （General 起草要么自己给 TH，要么走 mutate 的 reflect 面）；
  // - `--population-author-note` 两条都成立：Single 侧就是"per-Single 显式说明"那条通道。
  if (populationExcludeFile !== undefined && generalPlanFile !== undefined) {
    throw new Error("--population-exclude 只用于 General 起草：Single 是对手特化，不受种群机制排除表约束")
  }
  if (populationThForwardFile !== undefined && generalPlanFile === undefined) {
    throw new Error("--population-th-forward 只用于 Single 起草（--general-plan）：带过来的 General TH 是 Single 的既有输入")
  }
  // 输出上限的取值与出处（CG-L5-06，2026-10-23；`resolveMaxTokens` 的薄封装同判据）：
  // 两者都写进 sampling（`maxTokens` / `maxTokensSource`），产物自证"这份计划在多大
  // 上限下写的、上限从哪条通道来"。解析只做一次，两个 return 分支共用。
  const maxTokensDetail = resolveMaxTokensDetail(get("max-tokens"), get("model"), DEFAULT_AUTHOR_MAX_TOKENS)
  // 种群旗标（只在场时出现；缺省对象为空 ⇒ return 形状与改动前逐字节一致）
  const populationArgs = {
    ...(populationExcludeFile !== undefined ? { populationExcludeFile } : {}),
    ...(populationAuthorNote !== undefined ? { populationAuthorNote } : {}),
    ...(populationThForwardFile !== undefined ? { populationThForwardFile } : {}),
  }
  if (opponentSetFile !== undefined) {
    // G2：General 起草模式与单对手参数互斥；MVP 不支持 --anchor 跨对手锚点
    if (args.includes("--opponent-deck") || args.includes("--mirror") || args.includes("--unknown")) {
      throw new Error("--opponent-set（General）与 --opponent-deck / --mirror / --unknown 互斥（一次起草只有一个对手假设）")
    }
    if (args.includes("--anchor")) {
      throw new Error("--anchor 与 --opponent-set 同用暂不支持：锚点阶段（赛前策略分析）面向单一对手，跨对手版留待后续版本。请去掉 --anchor 或改用单对手模式。")
    }
    return {
      ...(evolutionV3 ? { evolutionV3 } : {}),
      ...(evolutionV4 ? { evolutionV4 } : {}),
      ...(v3Sandbox ? { v3Sandbox } : {}),
      ...(v3ProbTool ? { v3ProbTool } : {}),
      ...(v3TelemetryPrompt ? { v3TelemetryPrompt } : {}),
      ...(v3CandPredicates ? { v3CandPredicates } : {}),
      ...(v3ThenFallbacks ? { v3ThenFallbacks } : {}),
      ...(v3SandboxMaxCalls !== undefined ? { v3SandboxMaxCalls } : {}),
      ...(v3PromptFix ? { v3PromptFix } : {}),
      ...(v3DefaultOpener ? { v3DefaultOpener } : {}),
      ...(v3IndependentSingle ? { v3IndependentSingle } : {}),
      deck,
      opponent: { kind: "unknown_deck" }, // D3：General 计划声明 unknown_deck（prepareCandidate 强制覆盖）
      opponentSetFile,
      out,
      author: get("author") ?? get("model") ?? process.env.OPENAI_MODEL ?? "unknown",
      repair,
      thinking: args.includes("--no-thinking") ? false : true,
      temperature,
      seed,
      model: get("model"),
      anchor: args.includes("--anchor"),
      maxTokens: maxTokensDetail.value,
      maxTokensSource: maxTokensDetail.source,
      thinkingEffort: get("thinking-effort"),
      stream: args.includes("--stream"),
      turns,
      moduleBudget,
      perTurnModules,
      ...(gameVersion !== undefined ? { gameVersion } : {}),
      ...(candidates !== undefined ? { candidates } : {}),
      candidateDifferentiation,
      ...(promptPrefix !== undefined ? { promptPrefix } : {}),
      compressionPrompt,
      sequenceFields,
      strategyForm,
      decisionClauses,
      optionSequences,
      deckDetailMarkers,
      ...populationArgs,
    }
  }
  let opponent: AuthorArgs["opponent"]
  if (args.includes("--mirror")) opponent = { kind: "mirror" }
  else if (args.includes("--unknown")) opponent = { kind: "unknown_deck" }
  else {
    const oppCode = get("opponent-deck")
    if (!oppCode) {
      throw new Error("需要 --opponent-deck / --mirror / --unknown / --opponent-set 之一")
    }
    opponent = { kind: "known_deck", deckCode: oppCode }
  }
  return {
    ...(evolutionV3 ? { evolutionV3 } : {}),
    ...(evolutionV4 ? { evolutionV4 } : {}),
    ...(v3Sandbox ? { v3Sandbox } : {}),
    ...(v3ProbTool ? { v3ProbTool } : {}),
    ...(v3TelemetryPrompt ? { v3TelemetryPrompt } : {}),
    ...(v3CandPredicates ? { v3CandPredicates } : {}),
    ...(v3ThenFallbacks ? { v3ThenFallbacks } : {}),
    ...(v3SandboxMaxCalls !== undefined ? { v3SandboxMaxCalls } : {}),
    ...(v3PromptFix ? { v3PromptFix } : {}),
    ...(v3DefaultOpener ? { v3DefaultOpener } : {}),
    ...(v3IndependentSingle ? { v3IndependentSingle } : {}),
    deck,
    opponent,
    ...(generalPlanFile !== undefined ? { generalPlanFile } : {}),
    out,
    author: get("author") ?? get("model") ?? process.env.OPENAI_MODEL ?? "unknown",
    repair,
    thinking: args.includes("--no-thinking") ? false : true,
    temperature,
    seed,
    model: get("model"),
    anchor: args.includes("--anchor"),
    maxTokens: maxTokensDetail.value,
    maxTokensSource: maxTokensDetail.source,
    thinkingEffort: get("thinking-effort"),
    stream: args.includes("--stream"),
    turns,
    moduleBudget,
    perTurnModules,
    ...(gameVersion !== undefined ? { gameVersion } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
    candidateDifferentiation,
    ...(promptPrefix !== undefined ? { promptPrefix } : {}),
    compressionPrompt,
    sequenceFields,
    strategyForm,
    decisionClauses,
    optionSequences,
    deckDetailMarkers,
    ...populationArgs,
  }
}

/**
 * 版本化 GameData（tag 渲染真值源）。`getData` 每次调用都会重建整表
 * （core Registry.resolve 无缓存），这里按版本记忆化。
 */
let gameDataCache: { version: Version | undefined; data: GameData } | null = null
function gameDataOf(version: Version | undefined): GameData {
  if (gameDataCache === null || gameDataCache.version !== version) {
    gameDataCache = { version, data: getData(version) }
  }
  return gameDataCache.data
}

/**
 * 卡面事实表（按版本记忆化）：技能行 `base dmg` / `no direct damage · utility only` 标记的
 * 静态真值源（与 fields-lint 第 4 类、锚点断言同一张表 —— 三处口径同源）。
 */
let cardFaceCache: { version: string | undefined; table: CardFaceTable } | null = null
function cardFaceOf(version: string | undefined): CardFaceTable {
  if (cardFaceCache === null || cardFaceCache.version !== version) {
    cardFaceCache = { version, table: buildCardFaceTable({ gameVersion: version }) }
  }
  return cardFaceCache.table
}

/**
 * 版本卡表（`route_compare` 的卡来源判定与 `autoRepairPlan` / `validateGamePlan` 共用）。
 *
 * `--game-version` 缺省时取随包 latest，并**显式标注版本不明**：存在性只作参考，不得
 * 当成"本 run 钉死版本的权威词表"。纯静态查询，不跑模拟器、不读局面。
 */
function cardVocabularyOf(version: Version | undefined): CardVocabulary {
  const data = gameDataOf(version)
  const pinned = version !== undefined
  return {
    entities: data.entities,
    versionLabel: pinned ? String(version) : `${CURRENT_VERSION} (bundled latest)`,
    versionUnknown: !pinned,
  }
}

/** 技能的版本归属索引（与 `validate.ts` 的 `skillOwner` 同一判据，见 action-ref-provenance） */
function skillOwnerOf(version: Version | undefined): SkillOwnerIndex {
  return buildSkillOwnerIndex(gameDataOf(version))
}

/**
 * 本次牌组角色的**技能 defId 全集**（V2 首段路线对照的 `useSkill` 合法域）。
 *
 * 真值源 = `gameData.characters.get(id).skills[].id`（与 `assetSkillIdsOf` 同一处
 * 引擎静态数据）；纯静态查询，不跑模拟器、不读局面。数据缺角色 ⇒ 该角色贡献 0 个 id
 * （域为空时校验侧跳过该项，不会静默放行错误 id）。
 */
function deckSkillDefIdsOf(deck: { characters: readonly number[] }, gameData: GameData): number[] {
  const ids: number[] = []
  for (const charDefId of deck.characters) {
    for (const skill of gameData.characters.get(charDefId)?.skills ?? []) {
      if (typeof skill.id === "number" && !ids.includes(skill.id)) ids.push(skill.id)
    }
  }
  return ids
}

/**
 * 资产技能记录 name → skill defId（与 deck-context 的 `skills[].name` 同源）。
 *
 * **必须按 core 的顶层技能表过滤，不能只用名字**：资产 `skills[]` 里带同名但不可作独立
 * 行动的条目（如莱欧斯利 11116 是被动、真爆发是 11113；夏沃蕾 13132 与 13135 同名同 tag），
 * 旧口径「后写覆盖」会让 prompt 里的 `#<skill defId>` 指向错技能——而错 id 恰好存在，
 * validate 的存在性检查抓不住，作者写出的 then.skill_def_id 就静默打偏。
 * 真值源 = `gameData.characters.get(id).skills[].id`（引擎认可的顶层技能，含 `<base>.01`
 * 形态的子技能）；资产条目 id 不在其中即丢弃。数据未就绪时返回空表（技能行退化不带 id）。
 */
type AuthorAssets = AssetsManager | RepositoryAuthorAssets

export function authorAssetsForVersion(version: Version | undefined, source = process.env.GI_TCG_AUTHOR_ASSETS): AuthorAssets {
  if (source === undefined) return assetsManagerForVersion(version)
  if (source !== "repository" || version === undefined) throw new Error("GI_TCG_AUTHOR_ASSETS requires repository and an explicit --game-version")
  return new RepositoryAuthorAssets(version)
}

function assetSkillIdsOf(assets: AuthorAssets, charDefId: number, gameData: GameData): ReadonlyMap<string, number> {
  const coreSkillIds = (gameData.characters?.get(charDefId)?.skills ?? []).map((s) => s.id)
  try {
    const data = assets.getDataSync(charDefId) as { skills?: Array<{ id?: unknown; name?: unknown }> }
    return skillIdsByCore(coreSkillIds, data.skills ?? [])
  } catch {
    return new Map()
  }
}

/** 牌表详情：角色技能（含 `#<skill defId>`，写 then.skill_def_id 的取数来源）+ 卡牌
 * （效果/费用/core 短名 tag）+ 衍生物说明——写规则的数值依据。
 * assets 支持 --game-version 传入版本化实例（缺省 latest）。
 * gameData 提供卡牌 core 实体短名 tag 真值（与 fields.ts hand.countWithTag 运行时比较同源）。 */
async function describeDeckDetail(
  code: string,
  assets: AuthorAssets,
  gameData: GameData,
  markers: boolean,
  /** 卡面事实表（技能行 `base dmg` / `no direct damage` 标记；缺省 = 不打伤害标记） */
  cardFace?: CardFaceTable,
): Promise<string> {
  if (assets instanceof RepositoryAuthorAssets) {
    const { ctx, sha256 } = assets.deckDetail(code)
    const text = renderDeckDetail(ctx, assets.data, id => assetSkillIdsOf(assets, id, assets.data), markers, assets.table)
    return `Source: packages/data/src (CHS JSDoc and version-selected engine definitions, ${assets.version}); deck projection SHA-256 ${sha256}. Derived entries are limited to resolved DSL references; this is not an official localized-text snapshot.
${text}`
  }
  const ctx = await createDeckContext(code, assets)
  return renderDeckDetail(ctx, gameData, (charDefId) => assetSkillIdsOf(assets, charDefId, gameData), markers, cardFace)
}

/** Population rewrites use the same version-pinned own deck faces as authoring. */
export async function v3OwnDeckFaces(deckCode: string, version: Version): Promise<string> {
  return describeDeckDetail(deckCode, authorAssetsForVersion(version), gameDataOf(version), true, cardFaceOf(version))
}

/** 对手信息文本（含已知牌表的详情）；镜像复用己方详情，未知不给数据 */
async function describeOpponent(args: AuthorArgs, assets: AuthorAssets): Promise<string> {
  if (args.opponent.kind === "known_deck") {
    return `# Opponent deck (known, ${args.opponent.deckCode})\n\n${await describeDeckDetail(args.opponent.deckCode, assets, gameDataOf(args.gameVersion), args.deckDetailMarkers, cardFaceOf(args.gameVersion))}`
  }
  if (args.opponent.kind === "mirror") {
    return "# Opponent deck\n\nMirror match: the opponent runs exactly your deck (details as in your deck section above)."
  }
  return "# Opponent deck\n\nUnknown: write a policy that stays robust against any deck."
}

/** 版本钉扎提示（V1）：显式 --game-version 时告知 LLM 卡面数据版本 */
function gameVersionNote(args: AuthorArgs): string {
  return args.gameVersion !== undefined
    ? `\n\n# Game version\n\nCard-face data version: **${args.gameVersion}**. The deck table and every value above follow that version; numeric assertions in your rules (HP/damage/cost) must match it.`
    : ""
}

/**
 * 计划起草指令尾段（版本感知；P2）：
 * v1 = 逐字节等于今日形态（`Write a GamePlanV1 …`）；v2 = 指名 `GamePlanV2` 与
 * `intents` 数组，并把 authoring 纪律的载体指到系统提示词的 `# Intent mesh authoring` 节。
 */
function planInstruction(args: AuthorArgs, scope: "this matchup" | "the matchups above"): string {
  if (args.strategyForm === "v1") {
    return `Write a GamePlanV1 for ${scope}. Set context.deckCode to "${args.deck}" and context.opponent to ${JSON.stringify(args.opponent)}.`
  }
  return `Write a GamePlanV2 for ${scope}: set "version": "GamePlanV2" and fill the "intents" array (see the GamePlanV2 intent layer spec and the # Intent mesh authoring section in the system prompt). Set context.deckCode to "${args.deck}" and context.opponent to ${JSON.stringify(args.opponent)}.`
}

function outputInstruction(args: AuthorArgs): string {
  return args.turns > 1
    ? "Output exactly one JSON command per turn according to the multi-round drafting protocol in the system prompt; do not output a bare plan."
    : "Output JSON only."
}

const V1_TARGET_GUIDE = `# GamePlanV1 action targets

A condition may read self.active.hp or self.active.defId. A then.target is not a field expression: "self.active" and "$self.active.defId" are invalid targets. Its only strings are "opponent.active" and "opponent.benched"; otherwise use an unquoted numeric definition id, never a runtime id. Match the action's actual candidates:
- A damage skill may use {"action_case":"useSkill","target":"opponent.active"}. A bench selector needs an actual bench target, not incidental splash. Omit target if no target filter is intended.
- A switch to a specific teammate needs their own character id, e.g. {"action_case":"switchActive","target":1404} only if 1404 is in your deck. For a card offering individual targets use an eligible recipient, e.g. {"action_case":"playCard","card_def_id":333003,"target":1404} only if that card and recipient are available. To feed precisely your active character, gate on self.active.defId == 1404 and self.active.satied == false for that recipient; use separate verified ids as needed. Omitting target does not select your active character.
- Omit target for a targetless card (e.g. {"action_case":"playCard","card_def_id":332004} for Strategize), declareEnd and elementalTuning. A support replacement target is the outgoing support definition id, only in a full support zone. Example ids illustrate syntax; choose from the actual deck and candidates.`

const V1_SINGLE_INCREMENT = `For each Single action rule, use its existing reason to name the closest General rule (phase:<phaseId>:<priority> or global:<priority>; say "new" only if none applies). Check the actual parent rule, not just its index. Briefly identify a reachable situation and what this Single does differently there: a different trigger, action, target, or a phase/priority change that changes which legal branch wins. Ground the matchup-specific condition or action choice in an observable board fact or the known opposing deck; an opponent id in every when is not required. A copy, a reason-only rewrite, a priority renumbering with the same winning branch, or a broader condition without a matchup reason is not an increment. Omit a rule with no real difference, including common catch-alls.

Cross-layer ordering (\`insertBefore\`): by default, Single rules are evaluated before ALL General rules (including General's kills, lethal defenses, and bursts). To avoid preempting higher-priority General rules without adding defensive guard conjuncts, you may declare an optional \`"insertBefore": "global:<priority>"\` (or \`"phase:<phaseId>:<priority>"\`) field on a Single rule so it splices immediately before that General rule in the combined chain (rules without \`insertBefore\` stay at the top). Strongly prefer \`insertBefore\` for mid-chain or situational overrides so you do NOT need defensive guard conjuncts (\`opp.threat.lethal == false\`, \`self.active.energy < maxEnergy\`, \`opponent.active.hp >= 4\`, or extra \`dice.total\` buffers) just to stay out of General's way. Keep \`when\` concise and reachable (typically 2–5 high-signal conjuncts; avoid stacking 7+ conjuncts or exact point-equality HP gates like \`hp == 6\` that drive joint reachability to zero). Avoid under-constrained triggers: pin \`opp.threat.burstReady == true\` and \`opponent.active.defId\` / \`opponent.characters.<id>.alive == true\` when guarding a specific enemy threat (never rely on \`opponent.active.energy\` alone), and gate proactive \`switchActive\` to a named teammate on \`self.characters.<id>.hp >= N\`.

For a specialized opening or selectCard entry, use its reason to compare the corresponding General section and entry (or say "new") and explain the changed choice. For unchanged choices, use empty opening arrays or omit optional selectCard to descend to General; retain required opening and fallback fields.`

const V2_SINGLE_INCREMENT = `V2 two-layer execution & cross-layer ordering (\`insertBefore\`):
- At each decision point, layers run in order: active Single intent (script steps -> local \`intents[].rules[]\`) -> unanchored Single floor (\`rules[]\` / \`phases[].rules[]\`) -> active General intent -> General floor. Write ONLY the opponent-specific specialization in Single; do not duplicate General intents or floor rules.
- Optional \`"insertBefore"\` on Single **floor** rules (\`rules[]\` / \`phases[].rules[]\`): declare \`"insertBefore": "global:<priority>"\`, \`"phase:<phaseId>:<priority>"\`, or \`"intent:<intentId>:<priority>"\` so a Single floor rule splices immediately before that target General rule (instead of preempting General's kills, lethal defenses, or active intent rules). Do NOT put \`insertBefore\` on \`intents[].rules[]\` (intent local rules already run local-first while their intent is active).
- Keep \`when\` and \`entry_when\` concise and reachable (2–5 high-signal conjuncts; avoid stacking 7+ conjuncts or point-equality HP gates like \`hp == 6\`). Avoid under-constrained triggers: pin \`opp.threat.burstReady == true\` and \`opponent.active.defId\` / \`opponent.characters.<id>.alive == true\` when guarding a specific enemy threat (never rely on \`opponent.active.energy\` alone), and gate proactive \`switchActive\` to a named teammate on \`self.characters.<id>.hp >= N\`.`

/** General→Single：紧凑规则索引 + 非 action 公共段全文；one-shot 另附完整 General。 */
export function generalPlanPromptSection(plan: GamePlanV1, fullText?: string, strategyForm: StrategyFormMode = "v1", evolutionV3 = false, opts?: { v3PromptFix?: boolean; v3DefaultOpener?: boolean }): string {
  const globalPriorities = (plan.rules ?? []).map((r) => r.priority)
  const phaseLines = (plan.phases ?? []).map((p) => `- phase ${p.phaseId}: ${p.rules.length} rule(s), priorities [${p.rules.map((r) => r.priority).join(", ")}], phase when ${JSON.stringify(p.when ?? [])}`)
  const intents = (plan as unknown as { intents?: ReadonlyArray<{ id?: unknown; intentId?: unknown; entry_when?: unknown; rules?: ReadonlyArray<{ priority?: unknown }> }> }).intents
  const intentLine = Array.isArray(intents)
    ? `- intents: ${intents.length}${intents.length > 0 ? ` (entry_when present on ${intents.filter((i) => i?.entry_when !== undefined).length}, rules total ${intents.reduce((n, i) => n + (Array.isArray(i?.rules) ? i.rules.length : 0), 0)})` : ""}`
    : undefined
  const perIntentLines = Array.isArray(intents) && intents.length > 0
    ? intents.map((intent) => {
        const id = typeof intent?.id === "string" ? intent.id : typeof intent?.intentId === "string" ? intent.intentId : "?"
        const rules = Array.isArray(intent?.rules) ? (intent.rules as ReadonlyArray<{ priority?: unknown }>) : []
        const priorities = rules.map((r) => r?.priority).filter((p: unknown): p is number => typeof p === "number")
        return `  - intent ${id}: ${rules.length} rule(s), priorities [${priorities.join(", ")}]`
      })
    : []
  const common = {
    opening: plan.opening,
    selectCard: plan.selectCard ?? [],
    fallback: plan.fallback,
  }
  const full = fullText === undefined
    ? "The complete General JSON is available through the general_plan module: omit id for the directory and segment 1, then request numbered segments until N."
    : `## Complete General JSON (one-shot delivery)\n\n\`\`\`json\n${fullText.trim()}\n\`\`\``
  const incrementGuide = strategyForm === "v1"
    ? `\n\n${V1_SINGLE_INCREMENT}`
    : evolutionV3
      ? (opts?.v3DefaultOpener === true
          ? "\n\nUse independent V2 intents for matchup-specific branches. Anchor Single floor rules with insertBefore; override opening.chooseActive with a counterfactual: reason naming one General opener characterDefId (you may omit when for an unconditional default opener override or use an observable board/hand condition)."
          : "\n\nUse independent V2 intents for matchup-specific branches. Anchor Single floor rules with insertBefore; leave chooseActive empty unless a concrete opening counterfactual justifies an override.")
      : `\n\n${V2_SINGLE_INCREMENT}`
  const intentBlock = intentLine !== undefined
    ? `${intentLine}\n${perIntentLines.length > 0 ? `${perIntentLines.join("\n")}\n` : ""}`
    : ""
  const executionDesc = evolutionV3 && opts?.v3PromptFix === true
    ? "At execution, Single intents/unanchored floor run as [single.head, general.head, single.floor(unanchored), general.floor], while floor rules with insertBefore splice before the named General rule."
    : "Every action and non-action decision tries Single first and descends to General when unmatched."
  return `# Finalized General layer (planId=${plan.planId})

The General layer is already finalized. Write only the specialized increment for this exact opponent; keep common rules in General and do not duplicate them. ${executionDesc}${incrementGuide}

## General structure index

- global: ${globalPriorities.length} rule(s), priorities [${globalPriorities.join(", ")}]
${intentBlock}${phaseLines.length > 0 ? phaseLines.join("\n") : "- no phases"}
- opening.chooseActive: ${plan.opening.chooseActive.length}; opening.mulligan: ${plan.opening.mulligan.length}; opening.reroll: ${plan.opening.reroll.length}; selectCard: ${(plan.selectCard ?? []).length}

## General opening / reroll / selectCard / fallback (full JSON)

\`\`\`json
${JSON.stringify(common, null, 2)}
\`\`\`

${full}`
}

/**
 * 解析并校验 `--general-plan` 装入的**已定稿 General**（纯函数；读文件留给 CLI）。
 *
 * 五条校验腿（任一条失败 ⇒ 抛错，CLI 以 exit 1 结束且不落任何产物）：
 * ① 文本是 JSON 对象；② `version` 是 GamePlanV1 / GamePlanV2；③ `context.deckCode`
 * 与本次 `--deck` 相同（Single 只能读同一副牌写出的 General）；④ `context.opponent`
 * 是 `unknown_deck`（General 层按 unknown 起草，known_deck 的树是 Single 产物）；
 * ⑤ `opening` 与 `fallback` 齐备（Single 执行时的公共下探面；缺了等于没有 General）。
 * 本函数**不改写**计划：装载进来的原文同时供提示词索引与 `general_plan` 模块分段读取。
 */
export function parseFinalizedGeneralPlan(text: string, deck: string, evolutionV3 = false): GamePlanV1 {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (e) {
    throw new Error(`not valid JSON (${e instanceof Error ? e.message : String(e)})`)
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("expected a JSON object (a single GamePlanV1/V2 tree)")
  }
  const plan = parsed as GamePlanV1
  const version = (parsed as { version?: unknown }).version
  if (version !== "GamePlanV1" && version !== "GamePlanV2") {
    throw new Error(`expected GamePlanV1/GamePlanV2, got ${String(version)}`)
  }
  if (evolutionV3 && version !== "GamePlanV2") throw new Error("--evolution-v3 requires a finalized GamePlanV2 General as input to Single authoring")
  if (plan.context?.deckCode !== deck) {
    throw new Error("General context.deckCode 与本次 --deck 不一致：Single 只能读取同一副牌写出的 General")
  }
  if (plan.context?.opponent?.kind !== "unknown_deck") {
    throw new Error("General context.opponent 必须是 unknown_deck：known_deck 的树是 Single 产物，不能当作 General 输入")
  }
  if (plan.opening === undefined || plan.opening === null || plan.fallback === undefined || plan.fallback === null) {
    throw new Error("General 缺少 opening 或 fallback（Single 的公共下探面依赖这两段）")
  }
  return plan
}

async function rejectAuthorArtifact(out: string, quality: ArtifactQualityAssessment): Promise<void> {
  await failAuthorWithoutArtifact(out, `authoring failed: artifact quality ${quality.status} (${quality.issues.join("; ")})`)
}

export function assessAuthorArtifact(plan: GamePlanV1, terminatedBy: ArtifactQualityTermination): ArtifactQualityAssessment {
  const quality = assessArtifactQuality({ plan, terminatedBy, scopeComplete: terminatedBy === "final" })
  for (const warning of quality.warnings) console.warn(`[author quality warning] ${warning}`)
  return quality
}

/**
 * WP3 种群提示词段（**只在旗标在场时拼**；缺省返回空数组 ⇒ 提示词逐字节不变）。
 *
 * 三段互不依赖、各由自己的旗标门控：
 * - 排除表（`--population-exclude`）：只给结构指纹，逼出结构差异；
 * - TH 要求（`--population-author-note` 且**不是** carry-forward）：要求 final 自带公共说明；
 * - TH 继承（`--population-th-forward`）：把已采纳的 General TH 原样交给 Single，明说不要重写。
 *
 * 纪律：这些段落里**不出现**任何参照树、任何读数（V/H）——排除表是纯结构字符串，
 * TH 是已采纳的公共说明，两者都在 `main()` 里先校验过。
 */
export function populationPromptSections(args: AuthorArgs): string[] {
  const sections: string[] = []
  if (args.populationExclude !== undefined) {
    sections.push(formatPopulationExcludeSection(args.populationExclude, args.populationStratifiedGuidance))
  }
  if (args.populationThForward !== undefined) {
    sections.push(formatPopulationThForwardSection(args.populationThForward))
  } else if (args.populationAuthorNote !== undefined) {
    sections.push(formatPopulationThoughtSummarySection(args.populationAuthorNote))
  }
  return sections
}

export async function buildUserPrompt(args: AuthorArgs, anchorJson: string | null, assets: AuthorAssets, meshSection: string, scriptSection: string): Promise<string> {
  if (args.evolutionV3 && (anchorJson !== null || meshSection !== "" || scriptSection !== "")) {
    throw new Error("--evolution-v3 excludes anchors and mechanical skeletons in the author prompt")
  }
  const parts: string[] = []
  parts.push(`# Your deck (share code ${args.deck})\n\n${await describeDeckDetail(args.deck, assets, gameDataOf(args.gameVersion), args.deckDetailMarkers, cardFaceOf(args.gameVersion))}`)
  if (args.opponentSetCodes) {
    // G2-1：General 模式——注入全部对手牌表详情 + 稳健性写作纪律；opponent 强制 unknown_deck
    const detailByCode = new Map<string, string>()
    for (const code of args.opponentSetCodes) {
      detailByCode.set(code, await describeDeckDetail(code, assets, gameDataOf(args.gameVersion), args.deckDetailMarkers, cardFaceOf(args.gameVersion)))
    }
    parts.push(...buildOpponentSetPromptSections(args.opponentSetCodes, (code) => detailByCode.get(code) ?? ""))
    if (args.strategyForm === "v1") parts.push(V1_TARGET_GUIDE)
    // ── 机械骨架段（仅 v2；与 `# Flag chains` 同通道：纯机械、零网络、不占模块预算）──
    if (meshSection !== "") parts.push(meshSection)
    // ── 脚本骨架段（P3；仅 v2 && --option-sequences on；紧跟 mesh skeleton 之后）──
    if (scriptSection !== "") parts.push(scriptSection)
    // 2026-10-04 晚 ③批（L461 收窄）：原句「rules/opening may only reference … your own deck table」
    // 被模型读成「`when` 里禁止引用对手 defId」并据此放弃 opp.estimate.* 整族（火赛 r3s2；
    // 探针证明 opp.estimate.holdP.<对手 defId> / opp.hand.hasCardP.<对手 defId> 全 PASS）。
    // 现按真实约束收窄：只约束 then/opening 的**动作 id**；when 字段不受此限。
    // General 层例外仍由紧邻上方的稳健性纪律承担（when 保持对手无关）。
    parts.push(`${planInstruction(args, "the matchups above")}

Important: the deck-table id restriction applies only to the **action ids you write in \`then\` / \`opening\`** (\`card_def_id\`, \`skill_def_id\`, switch/mulligan/selectCard targets): those must come from this game version and be ids your deck can actually reach. Characters / skills / switch / mulligan targets must appear in **your own** deck table above. The one exception is \`card_def_id\`: it may also name an **existing action card outside your deck list** when your own cards or skills can generate it into hand (for example a card a character skill creates) — that rule is accepted, but its source is **unverified**: it is a declared intent, not a proven executable play, so do not claim this deck can obtain it. An invented id, or an id that is not an action card, fails validation. It does **not** restrict \`when\` condition fields — but in this General layer the robustness discipline above still governs \`when\` (keep it opponent-agnostic; referencing one opponent's defIds is that opponent's Single layer's job). ${outputInstruction(args)}${gameVersionNote(args)}`)
    // --prompt-prefix：拼到计划起草提示词最开头（仅此处一次；重试/后续轮复用同一条已注入文本）
    // WP3 种群段（排除表 / TH 要求 / TH 继承）：只有对应旗标在场才非空
    parts.push(...populationPromptSections(args))
    return applyPromptPrefix(parts.join("\n\n"), args.promptPrefix)
  }
  parts.push(await describeOpponent(args, assets))
  if (args.generalPlan !== undefined) {
    parts.push(generalPlanPromptSection(
      args.generalPlan,
      args.turns === 1 ? args.generalPlanText : undefined,
      args.strategyForm,
      args.evolutionV3,
      args.v3PromptFix || args.v3DefaultOpener ? { v3PromptFix: args.v3PromptFix, v3DefaultOpener: args.v3DefaultOpener } : undefined,
    ))
    if (args.strategyForm === "v1") parts.push(V1_TARGET_GUIDE)
  } else if (args.v3IndependentSingle) {
    parts.push("# Independent Single mode (`mode: \"independent\"`)\n\nDraft a **complete, self-contained `GamePlanV2`** specifically for this opponent. Do NOT assume any General fallback, do NOT emit `insertBefore` on any rule, and you MUST provide a non-empty `opening.chooseActive` plus complete `intents`, `rules`, and `fallback`.")
  }
  // ── 机械骨架段（仅 v2；位置 = 对手信息之后、锚点/指令之前）──
  if (meshSection !== "") parts.push(meshSection)
  // ── 脚本骨架段（P3；仅 v2 && --option-sequences on；紧跟 mesh skeleton 之后、锚点之前）──
  if (scriptSection !== "") parts.push(scriptSection)
  if (anchorJson !== null) {
    parts.push(`# Pre-game strategy anchor (pre-game analysis artifact)

Turn the anchor into rules: transcribe comboLines / riskTriggers into concrete when→then rules, take kill-line numbers from killMath, map opening to the three opening sections and prioritySkeleton to the priority ordering. The anchor is not the rules themselves — do not copy its text verbatim.

\`\`\`json
${anchorJson}
\`\`\``)
  }
  // 2026-10-04 晚 ③批（L461 收窄，火赛 r3s2 的误读句本体 = 本条）：只约束 then/opening 的
  // 动作 id；`when` 条件字段可以且应当引用**对手牌表**的 defId（opp.estimate.holdP.<defId> /
  // opp.hand.hasCardP.<defId> / opponent.characters.<defId>.* 均已由 plan:validate 探针证明 PASS）。
  parts.push(`${planInstruction(args, "this matchup")}

Important: the deck-table id restriction applies only to the **action ids you write in \`then\` / \`opening\`** (\`card_def_id\`, \`skill_def_id\`, switch/mulligan/selectCard targets): those must come from this game version and be ids your deck can actually reach. Characters / skills / switch / mulligan targets must appear in your deck table above. The one exception is \`card_def_id\`: it may also name an **existing action card outside your deck list** when your own cards or skills can generate it into hand — that rule is accepted, but its source is **unverified**: a declared intent, not a proven executable play, and never a claim that this deck can obtain it. An invented id, or an id that is not an action card, fails validation. It does **not** restrict \`when\` condition fields — \`when\` ${args.generalPlan !== undefined && args.strategyForm === "v1" ? "may reference a defId when supported by the matchup, taken" : "may and should reference defIds"} from the **opponent** deck table above, e.g. \`opp.estimate.holdP.<opponent card defId>\`, \`opp.hand.hasCardP.<opponent card defId>\`, \`opponent.characters.<opponent character defId>.hp\`. ${outputInstruction(args)}${gameVersionNote(args)}`)
  // --prompt-prefix：拼到计划起草提示词最开头（仅此处一次）
  // WP3 种群段（排除表 / TH 要求 / TH 继承）：只有对应旗标在场才非空
  parts.push(...populationPromptSections(args))
  return applyPromptPrefix(parts.join("\n\n"), args.promptPrefix)
}

/** 锚点阶段的用户提示：牌表详情 + 对手信息，无计划指令 */
async function buildAnchorUserPrompt(args: AuthorArgs, assets: AuthorAssets): Promise<string> {
  const parts: string[] = []
  parts.push(`# Your deck (share code ${args.deck})\n\n${await describeDeckDetail(args.deck, assets, gameDataOf(args.gameVersion), args.deckDetailMarkers, cardFaceOf(args.gameVersion))}`)
  parts.push(await describeOpponent(args, assets))
  parts.push(`Produce the strategy-anchor JSON. Every defId and number must come from the deck details above. Output JSON only.${gameVersionNote(args)}`)
  return parts.join("\n\n")
}

/**
 * 锚点阶段单次 attempt 的落档记录（P11，2026-09-19；形态对齐 harness 的
 * `HarnessTurnRecord`，见 `cli/agent-loop.ts`）。
 *
 * 动机：锚点阶段的 system + user prompt 此前只在内存里用掉，改锚点 prompt 的效果
 * 无法逐字节归因，也无法直接证实/证伪「deck-detail 的 `prepared:` 续行是否被锚点
 * 模型看见」（`SUMMARY.md` 只能用计划 prompt 里的出现次数作代理变量）。本记录是
 * 纯落档，不参与任何判定。
 */
export interface AnchorTurnRecord {
  /** 第几次 attempt（0 基：0 = 首轮，1 = 机检/解析失败后的修复轮） */
  attempt: number
  /** 本轮实发的 user prompt 全文（首轮 = `buildAnchorUserPrompt` 原样；修复轮 = 追加回注头） */
  prompt: string
  /** assistant 原始输出（`content`；content 为空时回退 `reasoningContent` 原文） */
  raw: string
  /** content 为空、答案落在思考链（与 agent-loop 的 reasoning 抢救同判据） */
  reasoningFallback: boolean
  usage?: Record<string, unknown>
  latencyMs: number
  /** H7 同源：本轮 API 响应的 `finish_reason`（截断 vs 格式错误的唯一区分依据） */
  finishReason?: string
  /** 本轮结论（判定本身仍由既有代码给出，此处只是分类落档） */
  status: "ok" | "parse-error" | "shape-error" | "check-failed" | "request-error"
  /** `status === "check-failed"` 时的机检 issue 列表（与 `firstAttemptIssues` 同源） */
  issues?: AnchorCheckIssue[]
  /** 失败原因一行（解析/形状/机检/请求异常） */
  error?: string
  /**
   * 思维链另行落档（2026-09-21，与 harness 同口径、**不影响当前管线**）：本轮完整
   * `reasoningContent`（非空时）。**不进 transcript**（`writeAnchorSidecars` 剥除，
   * 字节形态不变），另写 `<out>.anchor.reasoning.jsonl`；纯落档零判定变化。
   */
  reasoning?: string
}

/**
 * 锚点阶段旁档落盘（P11）：`<out>.anchor.prompt.txt`（SYSTEM + 首轮 USER，形态 = 起草
 * 阶段的 `formatPromptSidecar` 逐字节同形）+ `<out>.anchor.transcript.jsonl`（逐 attempt
 * 一行 JSON，形态 = harness 的 `<out>.transcript.jsonl`）。
 *
 * 失败路径同样落（与 plan-landing 的 sidecar 语义一致：失败是诊断证据，只有主产物
 * `<out>` 会在 failed 时被删除）；`authorAnchor` 抛错时不写主产物、但这两个旁档保留。
 * `turns` 为空（首轮 prompt 已落、尚未发起调用）⇒ transcript 落空文件（不制造空行）。
 *
 * 导出仅供 colocated 测试直接校验落档形态（`run-plan-author-anchor-sidecar.test.ts`）。
 */
export async function writeAnchorSidecars(
  out: string,
  system: string,
  user: string,
  turns: readonly AnchorTurnRecord[],
): Promise<void> {
  await mkdir(dirname(out), { recursive: true })
  await writeFile(`${out}.anchor.prompt.txt`, formatPromptSidecar(system, user), "utf-8")
  // 思维链另行落档：剥除 `reasoning` 键后 transcript 逐字节同形；有则另写
  // `<out>.anchor.reasoning.jsonl`（剥掉 raw 原文——transcript 已有，只留元数据 + 思维链）
  const reasoningLines: string[] = []
  const body = turns.length === 0
    ? ""
    : `${turns.map((t) => {
        if (typeof t.reasoning !== "string" || t.reasoning === "") return JSON.stringify(t)
        const { reasoning, ...rest } = t
        reasoningLines.push(JSON.stringify({ ...rest, raw: undefined, reasoningChars: reasoning.length, reasoning }))
        return JSON.stringify(rest)
      }).join("\n")}\n`
  await writeFile(`${out}.anchor.transcript.jsonl`, body, "utf-8")
  if (reasoningLines.length > 0) {
    await writeFile(`${out}.anchor.reasoning.jsonl`, `${reasoningLines.join("\n")}\n`, "utf-8")
  }
}

/**
 * 第一阶段：策略锚点分析（--anchor）。产出格式化 JSON 文本；解析失败/机检未通过重试一次。
 * 同时记首轮合规账（`attempts` = 总尝试次数，`firstAttemptIssues` = 首轮失败 issue）——
 * 机检失败不做类型转换兜底，纪律问题以可聚合指标落旁档。
 *
 * P11（2026-09-19）：本阶段的 prompt 与逐 attempt 原始输出落
 * `<out>.anchor.prompt.txt` / `<out>.anchor.transcript.jsonl`（**纯落档**：解析、形状闸、
 * 机检、重试语义与 issue 回注一律不变；首轮 prompt 在发起调用前先落，失败样本不丢）。
 */
async function authorAnchor(
  args: AuthorArgs,
  assets: AuthorAssets,
  deck: { characters: readonly number[]; cards: readonly number[] },
): Promise<{ json: string; check: AnchorCheckResult; attempts: number; firstAttemptIssues: AnchorCheckIssue[] }> {
  const user = await buildAnchorUserPrompt(args, assets)
  // 卡面事实表：锚点数值断言（技能费用/基础伤害）的静态真值源（版本按 --game-version）
  const cardFace = buildCardFaceTable({ gameVersion: args.gameVersion })
  // P11：先把 SYSTEM + 首轮 USER 落档（调用失败时也已有 prompt 可复核），再逐 attempt 追加 JSONL
  const turns: AnchorTurnRecord[] = []
  await writeAnchorSidecars(args.out, ANCHOR_SYSTEM_PROMPT, user, turns)
  let lastErr = "output is not valid JSON"
  let attempts = 0
  let firstAttemptIssues: AnchorCheckIssue[] = []
  for (let attempt = 0; attempt < 2; attempt++) {
    attempts += 1
    const prompt = attempt === 0
      ? user
      : `${user}\n\n# The previous output failed the check; fix it and output the anchor JSON only:\n${lastErr}`
    const startedAt = Date.now()
    let resp: Awaited<ReturnType<typeof chatCompletion>>
    try {
      resp = await chatCompletion({
        system: ANCHOR_SYSTEM_PROMPT,
        user: prompt,
        thinking: args.thinking,
        maxTokens: args.maxTokens,
        reasoningEffort: args.thinkingEffort,
        temperature: args.temperature,
        stream: args.stream,
        // 与计划起草的 seed 错开，避免同 prompt 复现同一份坏输出
        seed: args.seed !== undefined ? args.seed + 100 + attempt : undefined,
        model: args.model,
      })
    } catch (e) {
      // 请求层异常（网络/凭据/超时）：同样留档后原样抛出（行为不变）
      const error = e instanceof Error ? e.message : String(e)
      turns.push({ attempt, prompt, raw: "", reasoningFallback: false, latencyMs: Date.now() - startedAt, status: "request-error", error })
      await writeAnchorSidecars(args.out, ANCHOR_SYSTEM_PROMPT, user, turns)
      throw e
    }
    const latencyMs = Date.now() - startedAt
    const raw = resp.content || (resp.reasoningContent ?? "")
    const reasoningFallback = !resp.content && (resp.reasoningContent ?? "") !== ""
    let status: AnchorTurnRecord["status"] = "parse-error"
    let turnIssues: AnchorCheckIssue[] | undefined
    try {
      const parsed = extractJson(raw) as Record<string, unknown>
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        status = "shape-error"
        throw new Error("not an anchor object")
      }
      // 形状闸：只解析出片段（如 {"error": ...}）也判失败，防止把退化锚点注入计划起草
      if (typeof parsed.archetype !== "string" || !Array.isArray(parsed.killMath) || !Array.isArray(parsed.riskTriggers)) {
        status = "shape-error"
        throw new Error("anchor is missing the required archetype/killMath/riskTriggers fields")
      }
      // 数值闸：killMath/comboLines 的断言 × 牌表存在性 × 卡面事实表（费用/基础伤害）
      const check = checkAnchorAssertions(parsed, deck, cardFace)
      if (check.issues.length > 0) {
        status = "check-failed"
        turnIssues = check.issues
        console.log(`anchor 数值校核 ${check.issues.length} 条问题：`)
        for (const issue of check.issues.slice(0, 10)) console.log(`  ${issue.path}: ${issue.message}`)
        if (attempt === 0) firstAttemptIssues = check.issues
        throw new Error(`anchor numeric check failed (${check.issues.length} issues): ${check.issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`)
      }
      turns.push({
        attempt, prompt, raw, reasoningFallback, latencyMs, status: "ok",
        ...(resp.usage !== undefined ? { usage: resp.usage } : {}),
        ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
        ...(resp.reasoningContent ? { reasoning: resp.reasoningContent } : {}),
      })
      await writeAnchorSidecars(args.out, ANCHOR_SYSTEM_PROMPT, user, turns)
      return { json: JSON.stringify(parsed, null, 2), check, attempts, firstAttemptIssues }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e)
      // 非机检失败（JSON 解析 / 形状闸）无 path：按 path="" 记一条 other，首轮失败不丢样本
      if (attempt === 0 && firstAttemptIssues.length === 0) firstAttemptIssues = [{ path: "", message: lastErr }]
      console.log(`anchor attempt ${attempt}: 未通过（${oneLine(lastErr)}）`)
      turns.push({
        attempt, prompt, raw, reasoningFallback, latencyMs, status, error: lastErr,
        ...(turnIssues !== undefined ? { issues: turnIssues } : {}),
        ...(resp.usage !== undefined ? { usage: resp.usage } : {}),
        ...(resp.finishReason !== undefined ? { finishReason: resp.finishReason } : {}),
        ...(resp.reasoningContent ? { reasoning: resp.reasoningContent } : {}),
      })
      await writeAnchorSidecars(args.out, ANCHOR_SYSTEM_PROMPT, user, turns)
    }
  }
  throw new Error("anchor 阶段失败：两次输出均未通过解析/校核")
}

/**
 * 候选计划制备（one-shot 修复循环、harness 校验回调与多候选共用）：
 * normalize → 系统字段覆盖（含**首代谱系接管**）→ auto-repair 死规则 → sampling → planId。
 * 不抛结构错误以外的异常；校验留给 validateGamePlan。
 */
export function prepareCandidate(parsed: unknown, args: AuthorArgs, validCtx: PlanValidationContext): { plan: GamePlanV1; dropped: string[]; advisories: string[] } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("not a plan object")
  }
  if (args.evolutionV3 && (parsed as { version?: unknown }).version !== "GamePlanV2") {
    throw new Error("--evolution-v3 requires a GamePlanV2 draft")
  }
  const plan = normalizePlanNumericFields(parsed as GamePlanV1)
  // 系统字段覆盖（LLM 可能漏掉 context 等对象，先补壳再覆盖，交给校验兜底）
  plan.createdAt = new Date().toISOString()
  plan.author = args.author
  // 首代谱系由管线接管：author 产出没有上一代、也没有中间工作树，模型在 draft/final 里
  // 自写的 parentPlanId（例如从注入的 General 全文抄回的 planId）与 derivedFromPlanId
  // 一律清除。General→Single 的跨层关系由 portfolio 的 generalId / routing / manifest 表达。
  applyFirstGenerationLineage(plan)
  plan.context = { ...(plan.context ?? {}), deckCode: args.deck, opponent: args.opponent } as GamePlanV1["context"]
  // V1 版本钉扎：显式 --game-version 才写 context.gameVersion；缺省剥离（契约见 version.ts）
  applyAuthorGameVersion(plan.context, args.gameVersion)
  // 先机械修复死规则（引用非牌表 defId），再走校验
  const repaired = autoRepairPlan(plan, validCtx)
  const out = repaired.plan
  if (args.evolutionV3 && args.generalPlan) {
    const issues = portfolioCrossLayerIssues(
      { general: args.generalPlan, singles: [{ label: "matchup", plan: out }] },
      { evolutionV3: true, allowSingleDefaultOpener: args.v3DefaultOpener === true },
    )
    if (issues.length) throw new Error(issues.map(i => `${i.path}: ${i.message}`).join("; "))
  }
  if (args.evolutionV3 && args.v3IndependentSingle) {
    const intentsList = ((out as unknown as { intents?: ReadonlyArray<{ rules?: ReadonlyArray<{ insertBefore?: unknown }> }> }).intents ?? [])
    const hasInsertBefore = [
      ...(out.rules ?? []),
      ...(out.phases ?? []).flatMap((p) => p.rules),
      ...intentsList.flatMap((intent) => intent.rules ?? []),
    ].some((r) => typeof (r as { insertBefore?: unknown }).insertBefore === "string")
    if (hasInsertBefore) {
      throw new Error("rules.insertBefore: --v3-independent-single forbids insertBefore on independent Single rules")
    }
    if (!out.opening?.chooseActive || out.opening.chooseActive.length === 0) {
      throw new Error("opening.chooseActive: --v3-independent-single requires non-empty opening.chooseActive")
    }
  }
  // 采样元数据（唯一写入点；键集见 game-plan-v1.ts 的 planSamplingMetaOf）。CG-L5-06/L5-07：
  // 除 temperature/seed/anchor/reasoningEffort 外，同时自证本次生效的输出上限与出处、
  // 实际模型名、流式开关（stream 恒写，false 也写）。`sampling` 不进 planId（H12）。
  out.sampling = planSamplingMetaOf({ ...args, model: args.model ?? process.env.OPENAI_MODEL })
  out.planId = computePlanId(out)
  return { plan: out, dropped: repaired.dropped, advisories: repaired.advisories }
}

function planStatsNote(plan: GamePlanV1): string {
  // V2（P2）：console 读数补意图/边计数（只改日志，不改产物与提示词）
  const v2 = plan as GamePlanV1 & { intents?: Array<{ next?: unknown[] }> }
  const meshNote = Array.isArray(v2.intents)
    ? `, intents=${v2.intents.length}, intentEdges=${v2.intents.reduce((n, i) => n + (Array.isArray(i.next) ? i.next.length : 0), 0)}`
    : ""
  const opening = plan.opening
  const openingCount = (opening?.chooseActive?.length ?? 0) + (opening?.mulligan?.length ?? 0) + (opening?.reroll?.length ?? 0)
  return `rules=${plan.rules?.length ?? 0}, phases=${plan.phases?.length ?? 0}, opening=${openingCount}, fallback=${plan.fallback?.policy}, predictions(winRate=${plan.predictions?.winRateEstimate}, rounds=${plan.predictions?.expectedRounds})${meshNote}`
}

// ── author 侧静态 lint 回注（2026-09-13，设计文档 §2.2）─────────────────
//
// reflect 路径一直在 draft/final/patch 合并后跑 lintPlan 并把 findings 交给 LLM
// （经 statsNote / patch 核验文本），author 路径此前完全不跑 lint —— repetition
// findings 在 author 侧不回注。这里把 lintPlan 接进 author 的三条路径：
//   · one-shot：validate 通过后跑 lint（**带 ctx**，见下），findings 以英文 issue 行回注
//     重试，**计入 --repair 预算**；
//   · candidates：每候选同口径（候选会话自带 repair 预算）；
//   · harness（--turns>1）：draft/final 校验回调同口径，另用 advisoryIssues 通道
//     回注（进 feedback + droppedAttempts，但**不经 classifyIssueText 分类**——
//     同一 finding 已由 lintFindings 计进 issueHistogram.lint / cardFace / repetition /
//     sequence，再分类一次即双计，见 agent-loop.ts 的 PayloadCheck.advisoryIssues）。
//
// 卡面 ctx 接线（2026-09-20）：三条路径此前一律 `lintPlan(plan, undefined, …)` ⇒
// fields-lint 第 4 类（骰子闸 vs 费用 / HP 阈值 vs 上限 / damage_min vs 卡面字面伤害）
// 在 author 阶段**整类不跑**——facility-ab 实验 r0 的 4/3/2/1 条费用闸 finding 因此
// 从未回注。现在与 reflect 同口径在 main() 构造一次、三条路径共用：
// `cardFace` = 版本化卡面事实表 `cardFaceOf(args.gameVersion)`（与 prompt 标记 / 锚点
// 断言同一张表）；`deck` = **整对象** `DEFAULT_ASSETS_MANAGER.decode(args.deck)`（供
// then.skill_def_id 存在性校核）。
// 勘误（C-N8，2026-09-20）：此处旧注释称"不能只传 `{characters:[...]}`，否则
// `checkSkillDefId` 的 `deck.characters.flatMap` 会抛 `flatMap is not a function`"——
// 与实际类型矛盾：`PlanLintContext.deck` 的类型就是 `{ characters: readonly number[] }`
// （fields-lint.ts:122），而只读数组**有** flatMap，`{characters:[...]}` 编译与运行都成立。
// 传整对象只是与 reflect 路径同形（同一 decode 结果，避免两条路径取数分叉）。
// 行为变化：author 侧新增 card-face findings（费用 / HP / damage_min / skill_def_id
// 归属），在 --repair 预算内触发回注重试；预算耗尽仍按现状落盘（lint 是 warning）。
//
// 纪律 ①：lint 是**warning 不是 error**——回注预算用尽后一律按现状落盘/定稿并记录，
// 不阻断产物（one-shot 最后一次 attempt、candidates 最后一次 attempt、harness 预算耗尽
// 后的 check 全部走"接受"分支）。
// 纪律 ②：`--compression-prompt off`（控制臂）时 repetition findings 不产出（门控在
// PlanLintOptions.repetition），因此也不回注；⑥ sequence 是表达力补丁探针、**不受该
// 旗标门控**（见 fields-lint.ts 的 PlanLintOptions.sequence）。

/**
 * auto-repair 的中文 console 记账行（M3b，2026-09-21）：计数与英文版同源
 * （`validate.ts` 的 `autoRepairCounts`），措辞区分「真删除」与「原样保留的畸形成员」——
 * 混在一个数里会把"保留"读成"删除"（repo 约定：console 中文、prompt/issue 英文）。
 */
function autoRepairNoteZh(dropped: readonly string[]): string {
  const { removed, malformed } = autoRepairCounts(dropped)
  const kept = malformed > 0 ? `，保留 ${malformed} 个畸形成员（交 validateGamePlan 报 issue）` : ""
  return `auto-repair: 移除 ${removed} 个死规则/条目${kept}`
}

/** author 侧 lint 选项（② 压缩提示词控制臂只门控 repetition；口径同 reflect 路径） */
function authorLintOptions(compressionPrompt: "on" | "off", evolutionV3 = false): PlanLintOptions {
  return { repetition: compressionPrompt === "on", ...(evolutionV3 ? { evolutionV3 } : {}) }
}

/**
 * author 路径的校验选项（F5 + 方案 B P1）：`--sequence-fields off` 时按未知字段/未知键拒收
 * 序列设施三批形状；`--option-sequences off`（缺省）时 `intent.script` 按未知键拒收
 * （与 sets/anyOf 同一条 issue 通道与措辞风格）。问题经既有 repair 预算回注重试
 * （与 validate 的其它可修复项同通道）。
 *
 * M4（2026-11-23，起草 V2 的版本契约）：`--strategy-form v2` 时打开
 * `intentsRequireV2` —— `version: "GamePlanV1"` 携带 `intents` 键的稿子会被
 * version 判别键静默忽略（执行退化为 V1 却看起来有 mesh），故按 hard issue 回注重试。
 * **有因退化仍然允许**：骨架零候选时作者可以按 zero-state 行写 V1——不带 `intents`
 * 键的 V1 计划照常通过（判据只看 version，不锁臂）。
 */
export function authorValidationOptions(args: AuthorArgs): PlanValidationOptions {
  return {
    sequenceFields: args.sequenceFields === "on",
    // P1：off（缺省）⇒ `intent.script` 按未知键拒收（与 sets / anyOf 同一条 issue 通道）
    optionSequences: args.optionSequences === "on",
    // 起草 V2：`intents` 只能挂在 GamePlanV2 上（M4；v1 臂不传 ⇒ 旧行为逐字节不变）
    intentsRequireV2: args.strategyForm === "v2",
    // Strategy 1：仅 V2 起草开启严格意图/局部规则护栏（归档装载与 V1 不受影响）
    strictV2IntentGuards: args.strategyForm === "v2",
  }
}

// ── r0 多候选起草（--candidates N，2026-09-08 决定稿：自由生成 + 自标注 + 即时评审）──

/**
 * 候选两两机制差异（P1-5 复核修复）：author 的 differentiation 钩子与
 * `<out>.candidate-review.json` 的 `diffs` 共用这一个口径。
 *
 * 两条规则与"和 base 的差异"不同，必须分开：
 * - 声明只取**新候选自己的** `mechanisms`：两侧并集会掩盖"新候选没声明它改的轴"；
 * - 不要求"声明了的轴在两者之间都变"：两个候选都声明、但在它们之间未变的轴是合法的共享轴
 *   （声明与自身 diff 的一致性由 base 参照路径的 `enforceDeclaredChanges` 默认值负责）。
 */
export function candidatePairwiseMechanismDiffOf(
  prior: { plan: unknown; mechanisms?: readonly string[] },
  next: { plan: unknown; mechanisms?: readonly string[] },
): CandidateMechanismDiff {
  return candidateMechanismDiffOf({
    reference: prior.plan,
    candidate: next.plan,
    declaredMechanisms: next.mechanisms ?? [],
    enforceDeclaredChanges: false,
  })
}

/** 候选起草产物（index 与评审 choice 同域） */
interface AuthorCandidate {
  index: number
  archetype: string
  /**
   * 候选声明的机制轴（P1-5；`--candidate-differentiation on` 时必填）。
   * 封闭词表 = `PLAN_MECHANISM_AXES`；差异必须落在这些轴上（`candidateMechanismDiffOf` 校核）。
   */
  mechanisms?: readonly string[]
  plan: GamePlanV1
}

/** 候选 `mechanisms` 声明的解析结果（失败文案可直接回注给模型） */
export type CandidateMechanismsParse =
  | { ok: true; mechanisms: string[] }
  | { ok: false; issue: string }

/**
 * 纯函数：解析候选载荷里的 `mechanisms`（P1-5）。
 * 缺省（键不存在）⇒ 空数组（判据在 check 回调里按 `--candidate-differentiation` 决定是否必填）；
 * 形态非法 / 词表外的轴 ⇒ 一条可回注 issue（不静默忽略拼错的机制名）。
 */
export function parseCandidateMechanisms(raw: unknown): CandidateMechanismsParse {
  if (raw === undefined) return { ok: true, mechanisms: [] }
  if (!Array.isArray(raw)) {
    return { ok: false, issue: `mechanisms must be an array of mechanism axes (${PLAN_MECHANISM_AXES.join("/")})` }
  }
  const mechanisms: string[] = []
  for (const [index, item] of raw.entries()) {
    if (!isPlanMechanismAxis(item)) {
      return {
        ok: false,
        issue: `mechanisms[${index}]=${JSON.stringify(item)} is not one of the mechanism axes (${PLAN_MECHANISM_AXES.join("/")})`,
      }
    }
    if (!mechanisms.includes(item)) mechanisms.push(item)
  }
  return { ok: true, mechanisms }
}

const CANDIDATE_REVIEW_VERSION = "CandidateReviewV1"

/** `<out>.candidate-review.json`（评审原文 + 候选身份映射，自描述） */
interface CandidateReviewSidecar {
  version: typeof CANDIDATE_REVIEW_VERSION
  deckCode: string
  gameVersion?: string
  candidateCount: number
  choice: number
  rationale: string
  notes: string[]
  candidates: Array<{
    index: number
    archetype: string
    planId: string
    /** `--candidate-differentiation on` 时落：候选声明的机制轴（P1-5） */
    mechanisms?: readonly string[]
    /** `--candidate-differentiation on` 时落：与每个前序候选的机制化差异汇总 */
    diffs?: Array<{ against: number; ok: boolean; opening: number; rules: number; issues: readonly string[] }>
  }>
  /** `--candidate-differentiation on` 时落：判据口径一行（off 时不写该键） */
  differentiation?: string
  createdAt: string
}

interface CandidateReviewVerdict {
  choice: number
  rationale: string
  notes: string[]
}

/**
 * 候选路径的抢救状态（B1：合法稿兜底 + 逐 attempt 原始输出旁档）。
 *
 * 候选路径的修复循环在 `candidate-session.ts`（通用、零 I/O），故抢救账本挂在**本文件的
 * check 回调**上：`valid` = 每候选最近一份过 `validateGamePlan` 的稿（含 archetype 与
 * lint 快照），`logDraft` = 与 one-shot 同一份 `<out>.drafts.jsonl` 落档器（记录带
 * `candidate` 序号）。
 */
interface CandidateSalvageState {
  valid: Map<number, { plan: GamePlanV1; archetype: string; mechanisms: readonly string[]; attempt: number; lintFindings: string[] }>
  logDraft: (record: AuthorDraftRecord) => Promise<void>
}

/** 候选路径的兜底原因文案（英文；与 one-shot 的 `FELL_BACK_REASON` 同族、可分别聚合） */
const CANDIDATE_FELL_BACK_REASON =
  "repair budget exhausted with an invalid final draft; landed the last draft of this candidate that passed validateGamePlan"

/**
 * 单候选一稿的解析 + 制备 + 校验（单对话会话的 check 回调；每轮调用一次）。
 * 载荷契约：{"archetype": 自标注路线标签, "plan": GamePlanV1}。
 *
 * B1（2026-09-21）：本函数是「候选路径」的抢救闸——底层判定失败**且**已到本候选的最后
 * 一次尝试时，若该候选曾有过合法稿则**兜底接受**（换 `sampling` 溯源键），把整格从
 * 「全有全无」的失败转为可用的兜底产物（与 one-shot 的 `runOneShotDrafting` 同口径）。
 * 边界：候选重复（identity 相同）在 `candidate-session.ts` 判定，发生在本回调**之后**
 * ⇒ 兜底稿若与已收录候选逐字节相同仍会被判重复（该边界不在本闸可达范围内）。
 */
async function checkCandidateDraft(
  resp: { content: string; reasoningContent?: string },
  ctx: { index: number; attempt: number },
  args: AuthorArgs,
  validCtx: PlanValidationContext,
  lintCtx: PlanLintContext,
  state: CandidateSalvageState,
): Promise<{ ok: true; candidate: AuthorCandidate } | { ok: false; issues: string[] }> {
  const outcome = await evaluateCandidateDraft(resp, ctx, args, validCtx, lintCtx, state)
  if (outcome.ok) return outcome
  const prior = state.valid.get(ctx.index)
  const fellBack = fellBackPlanOf(prior, { attempt: ctx.attempt, repair: args.repair, reason: CANDIDATE_FELL_BACK_REASON })
  if (prior !== undefined && fellBack !== undefined) {
    console.log(`[candidate ${ctx.index}] 兜底：修复预算耗尽（attempt ${ctx.attempt} 不合法），落盘第 ${prior.attempt + 1} 次尝试的合法稿（sampling.fellBackToAttempt=${prior.attempt} / salvage=true）`)
    return { ok: true, candidate: { index: ctx.index, archetype: prior.archetype, mechanisms: prior.mechanisms, plan: fellBack } }
  }
  return outcome
}

async function evaluateCandidateDraft(
  resp: { content: string; reasoningContent?: string },
  ctx: { index: number; attempt: number },
  args: AuthorArgs,
  validCtx: PlanValidationContext,
  lintCtx: PlanLintContext,
  state: CandidateSalvageState,
): Promise<{ ok: true; candidate: AuthorCandidate } | { ok: false; issues: string[] }> {
  const raw = resp.content || (resp.reasoningContent ?? "")
  const record = (validateIssues: string[], lintFindings: string[]): Promise<void> =>
    state.logDraft({ attempt: ctx.attempt, raw, validateIssues, lintFindings, candidate: ctx.index })
  let parsed: unknown
  try {
    parsed = extractJson(raw)
  } catch (e) {
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: 输出无法解析为 JSON`)
    console.log(`  tail: …${raw.slice(-300).replace(/\s+/g, " ")}`)
    if (resp.reasoningContent) {
      const dbgPath = `${args.out}.candidate${ctx.index}.attempt${ctx.attempt}.reasoning.txt`
      await mkdir(dirname(args.out), { recursive: true })
      await writeFile(dbgPath, resp.reasoningContent, "utf-8")
      console.log(`  reasoning dump: ${dbgPath}`)
    }
    const issues = [`output is not valid JSON: ${e instanceof Error ? e.message : String(e)}`]
    await record(issues, [])
    return { ok: false, issues }
  }
  const wrapped = parsed as Record<string, unknown> | null
  const archetype = typeof wrapped?.archetype === "string" && wrapped.archetype.trim() !== "" ? wrapped.archetype.trim() : null
  if (archetype === null) {
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: 缺少 archetype 自标注`)
    const issues = ['missing archetype self-label (candidate mode requires {"archetype": "...", "plan": {...}})']
    await record(issues, [])
    return { ok: false, issues }
  }
  const mechanismsParsed = parseCandidateMechanisms(wrapped?.mechanisms)
  if (!mechanismsParsed.ok) {
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${mechanismsParsed.issue}`)
    await record([mechanismsParsed.issue], [])
    return { ok: false, issues: [mechanismsParsed.issue] }
  }
  const mechanisms = mechanismsParsed.mechanisms
  if (args.candidateDifferentiation && mechanisms.length === 0) {
    const issue = `missing mechanisms declaration: with --candidate-differentiation on, every candidate must declare the mechanism axes it changes (${PLAN_MECHANISM_AXES.join("/")}) and the tree must differ from every previous candidate on opening (>= 1 leaf) and rules/timing (>= 1 leaf)`
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${issue}`)
    await record([issue], [])
    return { ok: false, issues: [issue] }
  }
  const payload = wrapped?.plan
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: 缺少 plan 载荷`)
    const issues = ['missing plan (candidate mode requires {"archetype": "...", "plan": {...}})']
    await record(issues, [])
    return { ok: false, issues }
  }
  let plan: GamePlanV1
  let dropped: string[]
  try {
    const prepared = prepareCandidate(payload, args, validCtx)
    plan = prepared.plan
    dropped = prepared.dropped
  } catch (e) {
    const message = `plan is not valid GamePlanV1 JSON: ${e instanceof Error ? e.message : String(e)}`
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${message}`)
    await record([message], [])
    return { ok: false, issues: [message] }
  }
  const validation = validateGamePlan(plan, validCtx, authorValidationOptions(args))
  // V4 结构闸（`--evolution-v4` 独有）：先于 lint 回注，与 validate 走同一条 --repair 通道
  const stageIssues = v4StageGateIssues(plan, args.evolutionV4 && args.generalPlanFile === undefined)
  if (stageIssues.length > 0) {
    const issues = stageIssues.map((i) => `${i.path}: ${i.message}`)
    console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${issues.length} 个 V4 阶段结构问题（回注重试）`)
    for (const issue of issues.slice(0, 10)) console.log(`  - ${issue}`)
    await record(issues, [])
    return { ok: false, issues }
  }
  if (validation.ok) {
    // 静态 lint 回注（2026-09-13）：候选路径与 one-shot / harness 同口径；lint 是
    // warning——最后一次 attempt 一律接受（预算耗尽后放行，不阻断候选产出）。
    // 卡面 ctx（2026-09-20）：与 one-shot / harness 共用同一份（含 cardFace + deck）。
    const lint = lintPlan(plan, lintCtx, authorLintOptions(args.compressionPrompt, args.evolutionV3))
    const lintIssues = lintIssueLines(lint)
    // B1：合法稿先记兜底账（含 lint 快照），再决定是否回注——回注的正是这份稿
    state.valid.set(ctx.index, { plan, archetype, mechanisms, attempt: ctx.attempt, lintFindings: lintIssues })
    await record([], lintIssues)
    if (shouldFeedBackLint(lint, ctx.attempt, args.repair) && ctx.attempt < args.repair) {
      console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${lintIssues.length} 个静态 lint 问题（回注重试）`)
      for (const issue of lintIssues.slice(0, 10)) console.log(`  - ${issue}`)
      return { ok: false, issues: lintIssues }
    }
    if (dropped.length > 0) console.log(`[candidate ${ctx.index}] ${autoRepairNoteZh(dropped)}`)
    if (lintIssues.length > 0) console.log(`[candidate ${ctx.index}] 注意：lint 仍有 ${lintIssues.length} 条提示（回注预算用尽，按现状接受）`)
    console.log(`[candidate ${ctx.index}] ${archetype}：planId=${plan.planId} ${planStatsNote(plan)}`)
    return { ok: true, candidate: { index: ctx.index, archetype, mechanisms, plan } }
  }
  console.log(`[candidate ${ctx.index}] attempt ${ctx.attempt}: ${validation.issues.length} 个校验问题`)
  for (const issue of validation.issues.slice(0, 10)) console.log(`  ${issue.path}: ${issue.message}`)
  const issues = validation.issues.map((i) => `${i.path}: ${i.message}`)
  await record(issues, [])
  return { ok: false, issues }
}

/** 即时评审（同模型 +1 次调用）：凭锚点层论证择一；不合法重试一次后失败 */
async function reviewCandidates(
  args: AuthorArgs,
  anchorJson: string | null,
  candidates: readonly AuthorCandidate[],
): Promise<CandidateReviewVerdict | null> {
  const system = buildCandidateReviewSystemPrompt(candidates.length, args.evolutionV4)
  const parts: string[] = []
  if (anchorJson !== null) {
    parts.push(`# Pre-game strategy anchor (review basis)\n\n\`\`\`json\n${anchorJson}\n\`\`\``)
  }
  parts.push(`# Candidate list (${candidates.length}; the index is in each section heading)\n\n${candidates.map((c) => `## Candidate index=${c.index} | archetype=${c.archetype}\n\n\`\`\`json\n${JSON.stringify(c.plan)}\n\`\`\``).join("\n\n")}`)
  const base = `${parts.join("\n\n")}\n\nOutput the review JSON (choice / rationale / notes). Output JSON only.`
  let lastErr = "output is not valid JSON"
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = attempt === 0
      ? base
      : `${base}\n\n# The previous review output failed: ${lastErr}\nFix it and output the review JSON only.`
    const resp = await chatCompletion({
      system,
      user: prompt,
      thinking: args.thinking,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      stream: args.stream,
      // 与起草阶段错开 seed 段位（900+），避免与候选输出相关性
      seed: args.seed !== undefined ? args.seed + 900 + attempt : undefined,
      model: args.model,
    })
    try {
      const parsed = extractJson(resp.content || (resp.reasoningContent ?? "")) as Record<string, unknown>
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
      const choice = Number(parsed.choice)
      if (!Number.isInteger(choice) || !candidates.some((c) => c.index === choice)) {
        throw new Error(`choice ${JSON.stringify(parsed.choice)} is not one of the candidate indices (available: ${candidates.map((c) => c.index).join("/")})`)
      }
      const rationale = typeof parsed.rationale === "string" && parsed.rationale.trim() !== "" ? parsed.rationale.trim() : null
      if (rationale === null) throw new Error("missing non-empty rationale")
      if (parsed.notes !== undefined && !Array.isArray(parsed.notes)) throw new Error("notes must be an array of strings")
      const notes = Array.isArray(parsed.notes) ? parsed.notes.map((n) => (typeof n === "string" ? n : "")) : []
      return { choice, rationale, notes }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e)
      console.log(`review attempt ${attempt}: 未通过（${oneLine(lastErr)}）`)
    }
  }
  console.error("候选评审失败：两次输出均不合法")
  return null
}

/**
 * 多候选起草主流程（--candidates N）：**同一对话**分 N 轮依次起草（第 k 轮可见前
 * k-1 个候选的完整 JSON）→ 即时评审 → 选中者写 `<out>`，全部候选落
 * `<out>.alternates.json`（reflect 换轴素材），评审原文落
 * `<out>.candidate-review.json`。任一候选失败或评审失败 → 整轮失败（exit 1）。
 */
async function mainCandidates(
  args: AuthorArgs,
  validCtx: PlanValidationContext,
  baseUser: string,
  anchorJson: string | null,
  system: string,
  lintCtx: PlanLintContext,
): Promise<void> {
  const count = args.candidates!
  console.log(`[candidates] 多候选起草：${count} 个候选同对话顺序起草（repair 预算 ${args.repair}${args.anchor ? "，共享同一锚点" : ""}）`)
  // B1：候选路径的抢救账本（合法稿兜底）+ 与 one-shot 同一份 `<out>.drafts.jsonl`
  const salvage: CandidateSalvageState = { valid: new Map(), logDraft: createDraftLogger(args.out) }
  const outcome = await runCandidateSession<AuthorCandidate>({
    count,
    system,
    baseUser,
    repair: args.repair,
    seedBase: args.seed,
    chat: (req) => chatCompletion({
      messages: req.messages,
      thinking: args.thinking,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      stream: args.stream,
      seed: req.seed,
      model: args.model,
    }),
    check: (resp, ctx) => checkCandidateDraft(resp, ctx, args, validCtx, lintCtx, salvage),
    // P1-5：机制化差异判据（缺省 off ⇒ 不传，旧路径只比 identity/planId）
    ...(args.candidateDifferentiation
      ? {
          differentiation: (prior: AuthorCandidate, next: AuthorCandidate) =>
            candidatePairwiseMechanismDiffOf(prior, next),
        }
      : {}),
    // planId 是内容哈希（computePlanId 剔除 planId/parent/createdAt/sampling）——同 planId 即同内容，
    // 等价于「与已收录候选逐字节相同」
    identity: (c) => c.plan.planId,
    log: (msg) => console.log(msg),
  })
  if (!outcome.ok) {
    // 失败即不落盘 + 清掉该路径上的旧产物（口径同 P2-3；文件存在 = 本次成功）
    await failAuthorWithoutArtifact(args.out, `authoring failed: 候选 ${outcome.failedIndex} 未能产出合法计划`)
    return
  }
  const candidates = outcome.candidates
  // P1-5：逐对机制化差异汇总（on 时落旁档；off 不计算、不写键 ⇒ 旧产物逐字节不变）
  const pairwiseDiffs = args.candidateDifferentiation
    ? candidates.map((candidate, index) => ({
        index,
        diffs: candidates.slice(0, index).map((prior, priorIndex) => {
          const diff = candidatePairwiseMechanismDiffOf(prior, candidate)
          return { against: priorIndex, ok: diff.ok, opening: diff.opening, rules: diff.rules, issues: diff.issues }
        }),
      }))
    : []
  if (args.candidateDifferentiation) {
    for (const entry of pairwiseDiffs) {
      if (entry.diffs.length === 0) continue
      console.log(
        `[candidates] 候选 ${entry.index} 机制差异：`
        + entry.diffs.map((diff) => `vs ${diff.against} ${diff.ok ? "ok" : "REJECTED"}（opening ${diff.opening}，规则/时序 ${diff.rules}）`).join(" · "),
      )
    }
  }
  const review = await reviewCandidates(args, anchorJson, candidates)
  if (review === null) {
    await failAuthorWithoutArtifact(args.out, "authoring failed: 候选评审两次输出均不合法")
    return
  }
  const chosen = candidates.find((c) => c.index === review.choice)!
  const chosenTermination: ArtifactQualityTermination = chosen.plan.sampling?.fellBackToAttempt !== undefined ? "turn_cap_draft" : "final"
  const chosenQuality = assessAuthorArtifact(chosen.plan, chosenTermination)
  if (!chosenQuality.admissible) {
    await rejectAuthorArtifact(args.out, chosenQuality)
    return
  }
  await mkdir(dirname(args.out), { recursive: true })
  // ③ 弃牌自相残杀留痕（落盘前检查点；候选路径的 check 循环在 candidate-session.ts，
  // 故此处只做**差集校验 + 留痕**，不新增回注面）：命中 ⇒ 产物键 + 中文警告行；
  // 无风险 ⇒ 逐字节不变。
  const chosenBurn = checkDiscardBurn(chosen.plan, lintCtx)
  const chosenLanded = chosenBurn.defIds.length > 0 ? markDiscardBurnRiskPlan(chosen.plan, chosenBurn.defIds) : chosen.plan
  if (chosenBurn.defIds.length > 0) console.warn(discardBurnRiskWarningLine(chosenBurn.defIds))
  await writeFile(args.out, `${JSON.stringify(chosenLanded, null, 2)}\n`, "utf-8")
  const alternates = buildAlternatesSidecar({
    deckCode: args.deck,
    chosenIndex: chosen.index,
    candidates: candidates.map((c) => ({
      index: c.index,
      archetype: c.archetype,
      reviewNote: review.notes[c.index] ?? "",
      adoptedUnits: [],
      plan: c.plan,
    })),
    ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
  })
  await writeFile(`${args.out}.alternates.json`, `${JSON.stringify(alternates, null, 2)}\n`, "utf-8")
  const reviewSidecar: CandidateReviewSidecar = {
    version: CANDIDATE_REVIEW_VERSION,
    deckCode: args.deck,
    ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
    candidateCount: count,
    choice: review.choice,
    rationale: review.rationale,
    notes: review.notes,
    candidates: candidates.map((c) => ({
      index: c.index,
      archetype: c.archetype,
      planId: c.plan.planId,
      ...(args.candidateDifferentiation ? { mechanisms: c.mechanisms ?? [] } : {}),
      ...(args.candidateDifferentiation
        ? { diffs: pairwiseDiffs.find((entry) => entry.index === c.index)?.diffs ?? [] }
        : {}),
    })),
    ...(args.candidateDifferentiation
      ? {
          differentiation:
            "candidate bundles must differ mechanically: opening >= 1 substantive leaf AND rules/timing >= 1 substantive leaf, "
            + "all inside the declared mechanism axes (plan-diff); renaming, reason edits or a new planId are NOT a different candidate",
        }
      : {}),
    createdAt: new Date().toISOString(),
  }
  await writeFile(`${args.out}.candidate-review.json`, `${JSON.stringify(reviewSidecar, null, 2)}\n`, "utf-8")
  console.log(`OK: plan written to ${args.out}（candidates=${count}，choice=${chosen.index}｜${chosen.archetype}）`)
  console.log(`planId=${chosen.plan.planId} ${planStatsNote(chosen.plan)}`)
  console.log(`评审理由：${oneLine(review.rationale)}`)
  console.log(`alternates written to ${args.out}.alternates.json（${count} 个候选）`)
  console.log(`candidate review written to ${args.out}.candidate-review.json`)
}

/** harness 有界 agent 循环路径（--turns N>1） */
async function mainAgentic(args: AuthorArgs, validCtx: PlanValidationContext, user: string, assets: AuthorAssets, system: string, lintCtx: PlanLintContext, routeCompare: RouteCompareAnyStage | null, routeCompareFollowUp: string): Promise<void> {
  // lint 回注预算（2026-09-13）：与 one-shot 的 --repair 同源（回注闸 = shouldFeedBackLint）。
  // lint 是 warning，只能在预算内触发重试；用尽后一律放行（不阻断 final / 落盘）。
  let lintFeedbackUsed = 0
  // ③ 弃牌自相残杀的回注次数（独立预算 = DISCARD_BURN_RETRY_BUDGET）与本稿风险 defId
  let burnRetries = 0
  let landedBurnRisk: number[] = []
  // 首段路线对照（stage ≠ null = 门控成立）：被受理的提交留在闭包里，落盘前与定稿
  // 一起写旁档 / harness 摘要。未受理 ⇒ null（旁档记录 status=missing/skipped）。
  // V2 = 多提案择一（proposals），V3 = 条件多轴（共用前手 + 主轴 + 关键牌分支）——两套
  // 提交形态分开存，按 stage.contract 分派，互不影响（V2 路径逐字节不变）。
  let routeCompareSubmission: RouteCompareSubmission | null = null
  let routeCompareV3Submission: RouteCompareV3Submission | null = null
  /**
   * WP3：**被采纳 final** 自带的公共设计说明（`--population-author-note` 那条腿）。
   *
   * 只在 `check` 里、且只在 final 通过全部计划校验后才赋值；draft 的 TH 永远不进这里。
   * 落盘前还要再过两道闸（route_compare 准入 + 落盘/质量门），所以"有值"只代表
   * "final 交了一份合格 TH"，不等于这份 TH 会被写出去。
   */
  let acceptedThoughtSummary: string | undefined
  /**
   * WP4 修错回合沙盒（`--v3-sandbox`，生产 Tool 臂专用）。
   *
   * 缺省 `null` ⇒ 协议里不注册 `applySandbox`、提示词不追加沙盒段、harness 无
   * `sandbox` 键 ⇒ Mental 臂的产物与提示词**逐字节不变**。
   *
   * `draft` 闭包给引擎喂**最近一次模型提交的草稿原文**：它是模型此刻在改的那份稿，
   * 引擎能装载就做影子跑（`draftUsed=true`），装不上就退化为"只验线"——不猜、不补。
   */
  let lastSubmittedDraft: unknown = null
  let acceptedSandboxCalls = 0
  let acceptedProbCalls = 0
  const sandboxHandler = v3SandboxCorrectionEnabled({ v3Sandbox: args.v3Sandbox === true, evolutionV3: args.evolutionV3 === true })
    ? createV3SandboxCorrection({
      deckCode: args.deck,
      gameVersion: args.gameVersion ?? "",
      // V4 声明盘面（中盘转换 / 斩杀）：只有 `--evolution-v4` 才放行 `scenario` 命令键
      v4Scenarios: args.evolutionV4 === true,
      ...(args.v3ProbTool === true ? { probTools: true } : {}),
      ...(args.v3SandboxMaxCalls !== undefined ? { maxCalls: args.v3SandboxMaxCalls, allowExtendedRuleMax: true } : {}),
      ...(args.opponent.kind === "known_deck" ? { opponentDeckCode: args.opponent.deckCode } : {}),
      draft: () => lastSubmittedDraft,
      // Single 层（--general-plan 在场）：喂**有效组合** General + Single，否则单树的
      // `opening.chooseActive: []` 无从解释（继承真实 General 首发，不是牌表首位冒充）。
      // General 不是本轮产物 ⇒ 只读引用已校验定稿，不改写、不落盘。
      ...(args.generalPlan !== undefined
        ? { layeredDraft: () => (lastSubmittedDraft === null ? null : { general: args.generalPlan, single: lastSubmittedDraft }) }
        : {}),
    })
    : null
  if (sandboxHandler !== null) {
    console.log(`[author harness] 修错回合沙盒已启用（COR<=${sandboxHandler.maxCalls}：每次受理的调用追加 1 轮${sandboxHandler.probMaxCalls > 0 ? `，概率池 <= ${sandboxHandler.probMaxCalls}` : ""}）`)
  }
  const outcome = await runAgentLoop<GamePlanV1>({
    label: "author",
    // Tool 臂：沙盒段只在这里追加（Mental 臂根本不会走到这一行）
    system: sandboxHandler === null ? system : `${system}\n\n${v3SandboxSystemSection()}${v4SandboxScenarioSection(args.evolutionV4 === true)}${v3ProbToolSystemSection(args.v3ProbTool === true)}`,
    initialUser: user,
    maxTurns: args.turns,
    moduleBudget: args.moduleBudget,
    perTurnModuleLimit: args.perTurnModules,
    // 修错回合沙盒（`--v3-sandbox`，生产 Tool 臂）。缺省 ⇒ 两个键都不出现，
    // harness 的 `action:"sandbox"` 直接按 unknown action 拒绝、产物无 sandbox 段。
    ...(sandboxHandler === null
      ? {}
      : {
          applySandbox: async (payload: unknown, pos?: AgentLoopTurnPosition) => {
            const applied = await sandboxHandler.apply(payload, pos)
            if (applied.ok) {
              if (applied.pool === "prob") acceptedProbCalls += 1
              else acceptedSandboxCalls += 1
            }
            return applied
          },
          sandboxCorrection: {
            max: sandboxHandler.maxCalls,
            ...(sandboxHandler.probMaxCalls > 0 ? { probMax: sandboxHandler.probMaxCalls } : {}),
            ...(args.v3SandboxMaxCalls !== undefined ? { allowExtendedRuleMax: true } : {}),
          },
        }),
    llm: {
      model: args.model ?? process.env.OPENAI_MODEL,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      seed: args.seed,
      thinking: args.thinking,
      stream: args.stream,
    },
    // 首段路线对照：只在门控成立时注册命令（v1 / 短 run / --candidates ⇒ 缺省 ⇒
    // 命令不存在、提示词无本段、harness 无本键，逐字节保持改动前形态）。
    // schema 校验是纯静态（不调模拟器 / 不调模型），判据在 cli/v2-route-compare.ts；
    // 域集来自本次 --deck（角色 / 卡）+ 引擎静态技能表（useSkill）。
    // 两条契约共用同一命令名与同一轮次纪律，按 stage.contract 分派：
    // - V2：多提案择一（`selectedRoute`），骨架段延后到受理后释放；
    // - V3（--evolution-v3，显式 opt-in）：条件多轴声明（共用前手 + 主轴 + 关键牌分支 +
    //   R1 骰费总账 + 末能量），**四臂统一无骨架**——受理反馈只回放已受理的声明。
    ...(routeCompare !== null
      ? {
        applyRouteCompare: async (payload: unknown) => {
          if (routeCompare.contract === ROUTE_COMPARE_V3_CONTRACT) {
            const v = validateRouteCompareV3Command(payload, {
              characterDefIds: routeCompare.characterDefIds,
              cardDefIds: routeCompare.cardDefIds,
              skillDefIds: routeCompare.skillDefIds,
              ...(routeCompare.cardVocabulary !== undefined ? { cardVocabulary: routeCompare.cardVocabulary } : {}),
              ...(routeCompare.skillOwner !== undefined ? { skillOwner: routeCompare.skillOwner } : {}),
              ...(routeCompare.characterEnergyMax !== undefined ? { characterEnergyMax: routeCompare.characterEnergyMax } : {}),
            })
            if (!v.ok || v.submission === null) return { ok: false, issues: v.issues }
            routeCompareV3Submission = v.submission
            return {
              ok: true,
              issues: [],
              statsNote: `${v.submission.axes} axes (1 main + ${v.submission.branches.length} key-card branches), main axis ${v.submission.mainAxis.id}, round-1 ledger ${v.submission.mainAxis.r1Dice.totalSpent} dice on the main axis${v.submission.advisories.length > 0 ? `, ${v.submission.advisories.length} unverified-source note(s)` : ""}`,
              // harness 摘要沿用 stats.routeCompare 的既有键（形状不新增，读侧无需分支）：
              // `selectedRoute` 在 V3 里没有「择一」语义，装**主轴 id**；`proposals` 装**轴数**。
              summary: { selectedRoute: v.submission.mainAxis.id, proposals: v.submission.axes, distinctStructures: v.submission.distinctStructures },
              // 四臂无骨架：受理反馈 = 已受理声明的回放（轴 / 账本 / 末能量），不释放任何骨架段。
              followUp: `${buildRouteCompareV3FollowUp(v.submission)}${sandboxHandler === null ? "" : `\n\nRequired before final on this Tool arm: complete at least one accepted sandbox dry run. Recommended: call dry_run_opening on one accepted opening branch to verify action order, real dice payment and matched rule keys. An accepted call grants one extra request beyond the base turn budget (COR<=${sandboxHandler.maxCalls}), so it does not consume the base draft/final turns. If final is submitted before any accepted dry run and turns remain, the harness returns a fillable sandbox command instead of accepting final; the last turn follows the original final gate.${sandboxHandler.probMaxCalls > 0 ? ` Also required before final when probability calculators are enabled (separate probCalls<=2 pool; works BEFORE submitting a draft and grants 1 extra turn per accepted call without consuming ruleCOR): run at least one accepted probability calculation (calc_dice_feasibility, calc_draw_feasibility, or calc_opp_hold_prob) to ground your opening/mulligan/tuning or opponent-hand thresholds. 注意，每一个事件的概率都可能会被庞大的状态空间稀释 — verify exact probabilities before finalizing and reflect the verified numbers in your draft/final JSON (e.g., avoid setting always-open opp.estimate thresholds or over-committing to low-probability 4-color/combo lines).${args.opponent.kind === "known_deck" ? " When writing any opp.estimate.holdP.* or opp.estimate.response.* gate against a known opponent deck, spend your second probCall on calc_opp_hold_prob to pick a selective threshold instead of a near-always-open floor." : ""}` : ""}`}`,
            }
          }
          const v = validateRouteCompareCommand(payload, {
            characterDefIds: routeCompare.characterDefIds,
            cardDefIds: routeCompare.cardDefIds,
            skillDefIds: routeCompare.skillDefIds,
            ...(routeCompare.cardVocabulary !== undefined ? { cardVocabulary: routeCompare.cardVocabulary } : {}),
            ...(routeCompare.skillOwner !== undefined ? { skillOwner: routeCompare.skillOwner } : {}),
          })
          if (!v.ok || v.submission === null) return { ok: false, issues: v.issues }
          routeCompareSubmission = v.submission
          return {
            ok: true,
            issues: [],
            statsNote: `${v.submission.proposals.length} proposals (${v.submission.distinctStructures} distinct structures), selected ${v.submission.selectedRoute}${v.submission.advisories.length > 0 ? `, ${v.submission.advisories.length} unverified-source note(s)` : ""}`,
            summary: { selectedRoute: v.submission.selectedRoute, proposals: v.submission.proposals.length, distinctStructures: v.submission.distinctStructures },
            // 复审收口 ④：骨架段延后到受理后释放（首轮只有原始牌面），整段原样送达。
            ...(routeCompareFollowUp.length > 0 ? { followUp: routeCompareFollowUp } : {}),
          }
        },
      }
      : {}),
    // ownDeckCodes：本次 --deck。fewshot_plan 据此核对示例是不是同一副牌（同牌即拒送，
    // 见 modules.ts 的 serveFewshotPlan 与 cli/fewshot-plan-deck.ts）。
    resolveModules: createModuleResolver("author", { evolutionV4: args.evolutionV4, assets, gameData: gameDataOf(args.gameVersion), cardFace: cardFaceOf(args.gameVersion), deckDetailMarkers: args.deckDetailMarkers, ownDeckCodes: [args.deck], ...(args.generalPlanText !== undefined ? { generalPlanText: args.generalPlanText } : {}) }, args.evolutionV3 ? { denyKinds: v3DeniedModuleKinds(true) } : undefined),
    check: (action, payload, pos, thoughtSummary) => {
      try {
        // 沙盒的 `draft` 闭包吃这一格：模型此刻在改的稿 = 本轮提交原文（连非法稿也记，
        // 因为那正是它下一步要修的东西）。引擎自己判"装不装得上"，这里不做判断。
        lastSubmittedDraft = payload
        const { plan, dropped } = prepareCandidate(payload, args, validCtx)
        // 先结构校验再 lint：非法 when/then 必须在进入 lint 前按具体路径回注。
        const validation = validateGamePlan(plan, validCtx, authorValidationOptions(args))
        if (!validation.ok) {
          const issues = validation.issues.map((i) => `${i.path}: ${i.message}`)
          if (dropped.length > 0) {
            issues.unshift(`(${autoRepairNote(dropped)})`)
          }
          return { ok: false, issues, lintFindings: [] }
        }
        // V4 结构闸（`--evolution-v4` 独有）：validate 通过后再判一次全周期意图图；
        // issue 与 validate 同一通道回注，未开 V4 时恒为空数组（旧臂零变化）
        const stageIssues = v4StageGateIssues(plan, args.evolutionV4 && args.generalPlanFile === undefined)
        if (stageIssues.length > 0) {
          const issues = stageIssues.map((i) => `${i.path}: ${i.message}`)
          if (dropped.length > 0) issues.unshift(`(${autoRepairNote(dropped)})`)
          return { ok: false, issues, lintFindings: [] }
        }
        if (action === "final" && sandboxHandler !== null && acceptedSandboxCalls === 0 && (pos?.remaining ?? 0) > 0) {
          return {
            ok: false,
            issues: [
              "Before final, complete one accepted sandbox dry run. Recommended command: "
                + '{"action":"sandbox","tool":"dry_run_opening","opening":[{"action_case":"useSkill","skill_type":"elemental_skill"}],"ownHand":[<card defId from your declared opening>],"ownDice":[8,8,8,8,8,8,8,8],"rounds":1,"reason":"Verify one declared opening axis before final"}. '
                + "An accepted call grants one extra request beyond the base turn budget (COR<=2).",
            ],
            lintFindings: [],
          }
        }
        if (action === "final" && sandboxHandler !== null && sandboxHandler.probMaxCalls > 0 && acceptedProbCalls === 0 && (pos?.remaining ?? 0) > 0) {
          const oppHint = args.opponent.kind === "known_deck"
            ? ' or {"action":"sandbox","tool":"calc_opp_hold_prob","targets":[{"kind":"card","defId":<opponent key card defId>},{"kind":"bucket","bucket":"heal"}]}'
            : ' or {"action":"sandbox","tool":"calc_draw_feasibility","groups":[{"name":"key","defIds":[<card defId from your deck>],"need":1}],"openingDraw":5,"mulligan":true}'
          return {
            ok: false,
            issues: [
              "Before final on this prob-tool arm, complete at least one accepted probability calculation (separate probCalls<=2 pool; grants 1 extra turn without consuming ruleCOR). "
                + 'Example: {"action":"sandbox","tool":"calc_dice_feasibility","diceCount":8,"rerolls":1,"requirements":[{"kind":"specific","element":"cryo","count":4}],"maxTunings":3}'
                + oppHint
                + ". 注意，每一个事件的概率都可能会被庞大的状态空间稀释 — use the returned exact probabilities to verify or adjust your opening, mulligan, tuning, or opp.estimate thresholds before submitting final.",
            ],
            lintFindings: [],
          }
        }
        const lint = lintPlan(plan, lintCtx, authorLintOptions(args.compressionPrompt, args.evolutionV3))
        const lintIssues = lintIssueLines(lint)
        // ③ 弃牌自相残杀（2026-10-10）：判据内核与 ⑨b advisory 同源；命中即**独立于**
        // lint 回注预算回注一次（"计划自相残杀"比 advisory 严重），但必须还有下一次尝试
        // 机会（`remaining > 0`）——否则打回后再无轮次，`lastValidDraft` 为空会让整个 run
        // 不落盘，比带着提示落盘更坏。预算/机会用尽 ⇒ 放行 + 落盘前留痕。
        const burn = checkDiscardBurn(plan, lintCtx)
        if (burn.defIds.length > 0 && shouldFeedBackDiscardBurn(burn, burnRetries) && (pos?.remaining ?? 0) > 0) {
          burnRetries++
          console.log(`[author harness] 弃牌自相残杀校验命中 ${burn.defIds.length} 个 defId（${burn.defIds.join(", ")}）→ 回注重试（独立预算 ${burnRetries}/${DISCARD_BURN_RETRY_BUDGET}，不占 --repair 的 lint 预算）`)
          return { ok: false, issues: [], advisoryIssues: burn.issues, lintFindings: lint }
        }
        // lint 回注（advisoryIssues：进 feedback + droppedAttempts，但不进
        // issueHistogram 语义分类桶——同一 finding 已由 lintFindings 计 lint）
        // 末轮保护：`remaining > 0` 才回注——否则最后一轮会把一份**已过 validate** 的
        // 稿打回成"轮次耗尽且无任何通过校验的 draft"（本 run 实测 deepseek 0-vs-0 /
        // minimax 0-vs-0 均因此整轮不落盘）。lint 是 warning，末轮一律放行并留痕。
        if (shouldFeedBackLint(lint, lintFeedbackUsed, args.repair) && (pos?.remaining ?? 0) > 0) {
          lintFeedbackUsed++
          console.log(`[author harness] 静态 lint ${lintIssues.length} 条 → 回注重试（剩余预算 ${args.repair - lintFeedbackUsed}）`)
          return { ok: false, issues: [], advisoryIssues: lintIssues, lintFindings: lint }
        }
        // 本稿被采纳 ⇒ 记下它的弃牌风险（落盘前写 sampling.discardBurnRisk；清洁稿清空）
        landedBurnRisk = burn.defIds
        // ── WP3 TH 采纳闸（**只认 final**）────────────────────────────────────
        //
        // 判据三条同时成立才进闸：给了 `--population-author-note`、不是 carry-forward、
        // 本命令是 final。draft 里带的 TH 一律忽略（"早期草稿不算数"）——它既不会被缓存，
        // 也不会在 final 缺失时被捡来顶替（宁可打回重试，也不拿草稿冒充定稿的公共说明）。
        // 判据本身在 `population-author-note.ts`（与 v3-population-history 同源）：
        // 200–300 计量词、拒收原始思维链标记、拒收 V/H 池痕迹。
        if (action === "final" && args.populationAuthorNote !== undefined && args.populationThForward === undefined) {
          const thIssues = populationThoughtSummaryIssues(thoughtSummary)
          if (thIssues.length > 0) {
            console.log(`[population] final 的公共设计说明不达标（${thIssues.length} 项）→ 回注重试`)
            return {
              ok: false,
              issues: thIssues.map((issue) => `thoughtSummary: ${issue}`),
              lintFindings: lint,
            }
          }
          acceptedThoughtSummary = thoughtSummary as string
        }
        const statsNote = planStatsNote(plan)
          + (dropped.length > 0 ? `; note: ${autoRepairNote(dropped)}` : "")
          + (validation.warnings.length > 0 ? `; advisory warnings: ${validation.warnings.map((w) => `${w.path} ${w.message}`).join("; ")}` : "")
          + (burn.defIds.length > 0
            ? `; discard-burn risk ${burn.defIds.join(", ")} (retry budget/attempts exhausted; accepted, recorded as sampling.discardBurnRisk)`
            : "")
          + (lintIssues.length > 0
            ? `; static lint ${lintIssues.length} findings (retry budget exhausted; accepted as warnings, not blocking): ${lintIssues.slice(0, 4).join("; ")}`
            : "")
        return { ok: true, issues: [], result: plan, statsNote, lintFindings: lint }
      } catch (e) {
        return { ok: false, issues: [`output is not valid GamePlanV1 JSON: ${e instanceof Error ? e.message : String(e)}`] }
      }
    },
  })
  // ── 首段路线对照落档 + 准入闸（stage=null ⇒ 整段不执行）────────────────────────
  //
  // 落档时机 = 循环结束、落盘闸之前：旁档是最完整的提交原文（含理由/放弃项），harness
  // 摘要随最终落盘/失败形态一起写。两条契约共用同一路径与同一准入闸：
  // - V2：buildRouteCompareRecord → checkRouteOpener（选中路线 vs 定稿；只比唯一可判定的
  //   声明首发角色，多条件候选记 null，不猜，动作序列显式不可比较）；
  // - V3：buildRouteCompareV3Record → checkRouteV3Opener（主轴 vs 定稿；首步不钉人时
  //   记 `opening-not-pinned`，同样不猜）。两者都绝不宣称机械等价。
  //
  // 准入（复审收口 ③）：**没有受理过首段对照的 run 不算本次发现**。这里在落盘闸前
  // 直接按诊断失败处理（不写主产物；harness / transcript / 旁档保留），并把原因写进
  // harness 的 `routeCompare` 与 stderr —— 不把「跳过必做对照」的计划记成正常发现。
  const isV3RouteCompare = routeCompare !== null && routeCompare.contract === ROUTE_COMPARE_V3_CONTRACT
  if (routeCompare !== null) {
    const rcStats = outcome.stats.routeCompare ?? { submitted: 0, rejected: 0, earlyDrafts: 0, lateRefusals: 0, accepted: false, admitted: false, status: "missing" as const }
    const admission = routeCompareAdmission(rcStats)
    const record = routeCompare.contract === ROUTE_COMPARE_V3_CONTRACT
      ? buildRouteCompareV3Record({ turns: args.turns, stats: rcStats, submission: routeCompareV3Submission, plan: outcome.result, planLanded: admission.admitted })
      : buildRouteCompareRecord({ turns: args.turns, stats: rcStats, submission: routeCompareSubmission, plan: outcome.result, planLanded: admission.admitted })
    if (outcome.stats.routeCompare !== undefined) {
      outcome.stats.routeCompare.openerFirstCharacterMatch = record.opener === null ? null : record.opener.firstCharacterMatches
      outcome.stats.routeCompare.admitted = admission.admitted
    }
    await mkdir(dirname(args.out), { recursive: true })
    await writeFile(`${args.out}.route-compare.json`, `${JSON.stringify(record, null, 2)}\n`, "utf-8")
    // V2 与 V3 的旁档主体字段不同：日志按契约取各自的计数字段（V2 的日志文本逐字不变）。
    const submissionNote = record.submission === null
      ? "proposals=0 selected=-"
      : "proposals" in record.submission
        ? `proposals=${record.submission.proposals.length} selected=${record.submission.selectedRoute}`
        : `axes=${record.submission.axes} main=${record.submission.mainAxis.id}`
    console.log(`[route-compare] status=${record.status} admitted=${record.admitted} submitted=${record.counts.submitted} rejected=${record.counts.rejected} earlyDrafts=${record.counts.earlyDrafts} lateRefusals=${record.counts.lateRefusals} ${submissionNote} opener=${record.opener === null ? "n/a" : record.opener.ambiguity}（旁档 ${args.out}.route-compare.json；opener 只比可判定的声明首发角色，不宣称机械等价）`)
    if (!admission.admitted) {
      // 诊断失败：harness + transcript 先落（准入原因写进 stats，读侧可归因），主产物不写。
      // `error` 追加而非覆盖：循环自身的失败原因（如轮次耗尽无合法稿）也要保留。
      const notAdmitted = `not admitted: ${admission.reason ?? "no accepted first-stage route comparison"}`
      outcome.stats.planWritten = false
      outcome.stats.salvage = false
      outcome.stats.admissible = false
      outcome.stats.diagnosticOnly = true
      outcome.stats.error = outcome.stats.error === undefined ? notAdmitted : `${outcome.stats.error}; ${notAdmitted}`
      await writeHarnessSidecars(args.out, outcome)
      console.error(`[route-compare] 本次 run 不获准入：${admission.reason ?? "无受理的首段路线对照"}`)
      console.error(`  harness / transcript / ${args.out}.route-compare.json 作为诊断证据保留；主产物不写（无对照的 run 不算本次发现）`)
      await failAuthorWithoutArtifact(args.out, `authoring failed: not admitted (${isV3RouteCompare ? "V3 conditional multi-axis" : "V2 first-stage"} route comparison missing)`)
      return
    }
  }
  // ── 产物落盘闸（P2-3）：failed ⇒ 不落盘 + 清掉该路径遗留产物；turn_cap_draft ⇒
  // 落盘并双点标 salvage（plan.sampling.salvage + harness.json）且按标注重算 planId ──
  // ③ 弃牌自相残杀留痕（落盘前检查点）：命中且已放行 ⇒ 产物键 + 中文警告行（无风险 ⇒ 零 delta）
  if (outcome.status !== "failed" && outcome.result !== undefined && landedBurnRisk.length > 0) {
    outcome.result = markDiscardBurnRiskPlan(outcome.result, landedBurnRisk)
    console.warn(discardBurnRiskWarningLine(landedBurnRisk))
  }
  const landing = await landAgenticPlan(args.out, outcome)
  if (!landing.planWritten) {
    console.error(`authoring failed (agentic): ${outcome.stats.error ?? outcome.status}`)
    console.error(`未落盘 ${args.out}（失败即不落盘；planWritten=false 已记入 ${args.out}.harness.json，sidecar 作为诊断证据保留）`)
    if (landing.removedPriorArtifact) {
      console.error(`  已删除该路径上遗留的 plan 产物（非本次产出，避免与失败记录混读被误采信）`)
    }
    if (landing.removeError !== undefined) {
      console.error(`  ⚠️ 清理该路径既有产物失败（${landing.removeError}）：该路径上可能存在非本次产物，勿采信`)
    }
    process.exitCode = landing.exitCode
    return
  }
  const plan = landing.plan!
  const quality = assessAuthorArtifact(plan, outcome.status === "turn_cap_draft" ? "turn_cap_draft" : "final")
  if (!quality.admissible) {
    // 质量门拒绝 ⇒ 产物按"失败即不落盘"清理（diagnostic 证据留在 harness / transcript /
    // drafts 旁档）。落盘闸此前已按 turn-cap 形态写出 plan 与 sidecar，这里把结论改回
    // `planWritten=false` 并同步 quality，避免 sidecar 与磁盘上的文件互相矛盾。
    await rejectAuthorArtifact(args.out, quality)
    outcome.stats.planWritten = false
    outcome.stats.salvage = false
    outcome.stats.admissible = false
    outcome.stats.diagnosticOnly = true
    outcome.stats.artifactQuality = quality
    await writeFile(`${args.out}.harness.json`, `${JSON.stringify(outcome.stats, null, 2)}\n`, "utf-8")
    return
  }
  const s = outcome.stats
  // ── WP3 TH 旁档（**只写被采纳的 final**）────────────────────────────────────
  //
  // 三道事实同时成立才写：① 计划真的落盘且过质量门（上面两段早返回）；② 有合格 TH
  // （`--population-author-note` 腿在 `check` 里已判过，或 `--population-th-forward` 带过来）；
  // ③ `terminatedBy === "final"`——turn-cap 兜底的 draft 不是定稿，**不写旁档**，
  //    并且按"失败即不落盘"处理：宁可不产出，也不让下游拿一份没有公共说明的树。
  if (args.populationAuthorNote !== undefined) {
    const carried = args.populationThForward
    const summary = carried ?? acceptedThoughtSummary
    const thReady = summary !== undefined && (carried !== undefined || outcome.status === "final")
    if (!thReady) {
      outcome.stats.planWritten = false
      outcome.stats.salvage = false
      outcome.stats.admissible = false
      outcome.stats.diagnosticOnly = true
      await writeFile(`${args.out}.harness.json`, `${JSON.stringify(outcome.stats, null, 2)}\n`, "utf-8")
      await failAuthorWithoutArtifact(
        args.out,
        "authoring failed: population TH requires an accepted final (terminatedBy="
          + `${outcome.status}); refusing to write an artifact without its public design note`,
      )
      return
    }
    try {
      const note = buildPopulationAuthorNote({
        summary,
        planId: plan.planId,
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.populationThForwardFile !== undefined && carried !== undefined
          ? { carriedForwardFrom: args.populationThForwardFile }
          : {}),
      })
      await mkdir(dirname(args.populationAuthorNote), { recursive: true })
      // `wx`：旁档是本次被采纳 final 的产物，绝不覆盖（启动时已查过一次，这里兜住竞态）
      await writeFile(args.populationAuthorNote, `${JSON.stringify(note, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
      console.log(
        `[population] TH 旁档已写：${args.populationAuthorNote}`
          + `（${note.measuredWords} 计量词，planId=${plan.planId}`
          + `${carried !== undefined ? "，carried-forward" : "，来自本轮 final"}）`,
      )
    } catch (e) {
      outcome.stats.planWritten = false
      outcome.stats.admissible = false
      outcome.stats.diagnosticOnly = true
      outcome.stats.error = `population note write failed: ${e instanceof Error ? e.message : String(e)}`
      await writeFile(`${args.out}.harness.json`, `${JSON.stringify(outcome.stats, null, 2)}\n`, "utf-8")
      await failAuthorWithoutArtifact(
        args.out,
        `authoring failed: population note write failed (${e instanceof Error ? e.message : String(e)})`,
      )
      return
    }
  }
  console.log(`OK: plan written to ${args.out}（agentic，terminatedBy=${outcome.status}，turns=${s.turns}，modules=${s.moduleRequests.total}，drafts=${s.drafts}，finalAttempts=${s.finalAttempts}）`)
  console.log(`planId=${plan.planId} ${planStatsNote(plan)}`)
  if (landing.salvage) {
    console.log(`注意：轮次耗尽，采用第 ${s.adoptedDraftTurn ?? "?"} 轮通过校验的 draft（已标注 salvage=true：plan.sampling.salvage 与 ${args.out}.harness.json 双点同步；planId 按行为内容重算——sampling 不进内容寻址）`)
  }
}

// ── B1（2026-09-21）：合法稿兜底 + 逐 attempt 原始输出旁档 ──────────────────
//
// 取证：`output/opening-candidates-20260921/qwen-ab/QWEN-AB-REPORT.md` §6.1 —— qwen
// max.d7 首跑 attempt 0/1 **都过了 validate**（lint 由 12 条收敛到 9 条），attempt 2 在
// lint 回注下写出非法字段 `opp.active.hp`（正确词表是 `opponent.active.*`）⇒ 6 条 validate
// issue ⇒ `--repair` 预算耗尽 ⇒ 落盘闸按失败处置 ⇒ **两份合法树一起作废**。这不是模型能力
// 问题而是流程风险：回注预算的最后一次尝试承担了「必须仍然合法」的责任，而它看到的提示
// 全是 lint 项、没有任何「保持字段词表」的提醒。此前 one-shot 路径**不落任何 draft 原文**，
// 事后连抢救的原料都没有。
//
// 本批给 one-shot 起草补两条常规通道：
// ① **合法稿兜底**（`markFellBackPlan` + `runOneShotDrafting` 的收尾分支）：预算耗尽且末稿
//    不合法时，若本轮存在更早**过 `validateGamePlan`** 的稿 ⇒ 落盘该稿原文，并在
//    `plan.sampling` 写溯源键 `fellBackToAttempt` / `fellBackReason`（+ `salvage: true`）。
//    语义纪律：「合法稿」= **仅过 validateGamePlan**（lint 是 warning、不参与放行判定，
//    与既有口径一致）；落盘内容 = 该稿原文（`sampling` 是生成侧元数据，H12 起不进内容
//    寻址 ⇒ planId 机检按内容算的结果不变）。
// ② **逐 attempt 原始输出旁档** `<out>.drafts.jsonl`（`{attempt, raw, validateIssues,
//    lintFindings}`；**失败稿也留**）：抢救通道（离线可从 raw 复原合法树）+ 事后归因
//    （哪一轮写了什么、当时被回注了什么）。与 `.reasoning.txt` / `.prompt.txt` 同族，
//    是**纯增量旁档**——失败路径照旧保留（P2-3：只有主产物 `<out>` 会被删）。
//
// 边界与不变量：
// - **末稿合法**（原本就成功的路径）⇒ 主产物内容、console 行、退出码与改动前逐字节不变，
//   不写任何兜底键（`drafts.jsonl` 是新增旁档，不改变主产物语义）；
// - 兜底落盘 = **本次成功**（exit 0、`<out>` 存在）——消费方以文件存在为成功闸的口径下，
//   兜底产物与正常产物同等可信，差异由 `sampling` 溯源键自证；
// - 无任何合法稿 ⇒ 仍走 `failAuthorWithoutArtifact`（不落盘 + 清残留），`drafts.jsonl`
//   作为诊断证据保留。

/** 合法稿兜底的 `sampling.fellBackReason` 文案（英文；判读脚本可按它聚合） */
const FELL_BACK_REASON =
  "repair budget exhausted with an invalid final draft; landed the last draft that passed validateGamePlan"

/**
 * one-shot 起草逐 attempt 的原始输出记录（`<out>.drafts.jsonl` 每行一条）。
 *
 * **纯落档**：不参与任何判定（不进回注、不进 exit code）。`candidate` 是
 * `--candidates` 路径的增量可选键（该路径同一 `--out` 共享一份旁档）。
 */
export interface AuthorDraftRecord {
  /** 会话内第几次 attempt（0 基；候选路径按该候选内部计数） */
  attempt: number
  /** 本轮 assistant 原始输出（`content` 为空时回退思考链原文，与回注判定同判据） */
  raw: string
  /** 本轮 `validateGamePlan` 的 issue 行（`path: message`；解析失败时为一句英文） */
  validateIssues: string[]
  /** 本轮 lint finding 行快照（未跑到 lint ⇒ 空数组） */
  lintFindings: string[]
  /** `--candidates` 路径：候选序号（0 基）；one-shot 路径不落该键 */
  candidate?: number
}

/**
 * `<out>.drafts.jsonl` 落档器：**首次调用覆盖写、其后追加**（同一 `--out` 路径上的旧
 * 旁档不与本次混读——与 `.prompt.txt` 的「本次 run 覆盖写」同口径，同时保证进程中途
 * 失败时已产出的 attempt 不丢）。返回的写入函数可多次调用（顺序即 append 顺序）。
 */
export function createDraftLogger(out: string): (record: AuthorDraftRecord) => Promise<void> {
  let first = true
  return async (record) => {
    await mkdir(dirname(out), { recursive: true })
    const line = `${JSON.stringify(record)}\n`
    if (first) {
      await writeFile(`${out}.drafts.jsonl`, line, "utf-8")
      first = false
      return
    }
    await appendFile(`${out}.drafts.jsonl`, line, "utf-8")
  }
}

/**
 * 合法稿兜底标注：把「落盘的是第 `attempt` 次尝试的合法稿（不是末稿）」写进 `sampling`
 * 溯源键，并按标注后内容重算 planId。
 *
 * 重算是**恒等操作**（H12：`sampling` 不进 `computePlanId` 的内容寻址），保留它是为了
 * 「文件内 planId 与行为内容一致」这条不变量与 `plan-landing.ts` 的 `markSalvagePlan`
 * 同口径。`sampling` 必然存在（`prepareCandidate` 无条件写 temperature）；缺省分支只为
 * legacy / 测试桩形态防守（此时只补溯源键，**不伪造** temperature）。
 */
export function markFellBackPlan(plan: GamePlanV1, attempt: number, reason: string): GamePlanV1 {
  const sampling = plan.sampling ?? ({} as NonNullable<GamePlanV1["sampling"]>)
  const marked: GamePlanV1 = {
    ...plan,
    sampling: { ...sampling, salvage: true, fellBackToAttempt: attempt, fellBackReason: reason },
  }
  marked.planId = computePlanId(marked)
  return marked
}

/**
 * 合法稿兜底闸（纯函数；one-shot 与 `--candidates` 两条路径共用同一判据）。
 *
 * 判据三条同时成立才兜底：① 末稿不合法（调用方只在判定失败时问本函数）；② 已到预算的
 * 最后一次尝试（`attempt >= repair`，`repair` = `--repair`）；③ 存在更早的合法稿
 * （`prior`；其 `attempt` 是那一稿的 0 基序号）。否则返回 undefined —— 调用方按既有
 * 失败处置（P2-3：不落盘 + 清残留）。
 */
export function fellBackPlanOf(
  prior: { plan: GamePlanV1; attempt: number } | undefined,
  opts: { attempt: number; repair: number; reason: string },
): GamePlanV1 | undefined {
  if (prior === undefined || opts.attempt < opts.repair) return undefined
  return markFellBackPlan(prior.plan, prior.attempt, opts.reason)
}

/** `runOneShotDrafting` 的注入面（LLM 调用与三条判定腿由调用方提供，便于离线单测） */
export interface OneShotDraftingDeps {
  /** 产物路径（`<out>` 与 `<out>.drafts.jsonl` / `<out>.attemptN.reasoning.txt` 的基名） */
  out: string
  /** 修复预算（`--repair`）：总尝试次数 = repair + 1 */
  repair: number
  /** 系统提示词（与实发调用同一构造） */
  system: string
  /** 首轮 user 提示词（`buildUserPrompt` 的成品；已含 `--prompt-prefix`） */
  user: string
  /** 采样 seed 基值（第 k 次尝试 = seed + k，与改动前同公式） */
  seed: number | undefined
  /** 单次 LLM 调用（返回 `content` / `reasoningContent`） */
  chat: (req: { system: string; user: string; seed: number | undefined }) => Promise<{ content: string; reasoningContent?: string }>
  /** 解析 + 制备（`prepareCandidate`；抛错 = 不是合法计划对象） */
  prepare: (parsed: unknown) => { plan: GamePlanV1; dropped: string[] }
  /** 机检（`validateGamePlan`；**合法稿的唯一判据**） */
  validate: (plan: GamePlanV1) => { ok: boolean; issues: ReadonlyArray<{ path: string; message: string }> }
  /** 静态 lint（`lintPlan` 的原始 findings；回注闸与行渲染在循环内，与既有口径同源） */
  lint: (plan: GamePlanV1) => readonly PlanLintFinding[]
  /**
   * 落盘前「弃牌自相残杀」校验（③，2026-10-10；`checkDiscardBurn`）。
   * **缺省 = 关闭该腿** ⇒ 与改动前逐字节一致（既有单测只注入 `lint`）。
   * 给了且命中 ⇒ 独立于 `--repair` / lint 预算触发一次回注（见 `shouldFeedBackDiscardBurn`），
   * 预算用尽仍要落盘时按 `markDiscardBurnRiskPlan` 留痕。
   */
  burn?: (plan: GamePlanV1) => DiscardBurnCheck
  /** 可选弃牌自残回注预算覆写（默认 `DISCARD_BURN_RETRY_BUDGET`） */
  burnBudget?: number
}

export interface OneShotDraftingOutcome {
  /** 本次落盘的产物（正常定稿或合法稿兜底；全部尝试都不合法时缺省） */
  plan?: GamePlanV1
  /** 合法稿兜底时 = 被采用那一稿的 attempt 序号（0 基）；正常定稿缺省 */
  fellBackToAttempt?: number
  /** 逐 attempt 原始输出（与 `<out>.drafts.jsonl` 同源同序） */
  drafts: AuthorDraftRecord[]
}

/**
 * one-shot 修复循环（author 路径的唯一实现）。逐 attempt：LLM → 解析 → 制备 → validate
 * →（过）lint 回注闸 → 落盘；任一环失败按既有措辞回注重试，全部尝试耗尽时按 B1 口径
 * 兜底落盘更早的合法稿，否则不落盘（交调用方走 `failAuthorWithoutArtifact`）。
 *
 * console 行与产物字节与「B1 之前」的实现逐字对应（末稿合法路径）。
 */
export async function runOneShotDrafting(deps: OneShotDraftingDeps): Promise<OneShotDraftingOutcome> {
  const logDraft = createDraftLogger(deps.out)
  const drafts: AuthorDraftRecord[] = []
  const record = async (r: AuthorDraftRecord): Promise<void> => {
    drafts.push(r)
    await logDraft(r)
  }
  /**
   * 过 `validateGamePlan` 的最近一稿（含其 lint findings / 弃牌风险快照）——兜底落盘的唯一来源。
   * `burnRisk` = 该稿落盘前差集校验的风险 defId（`burn` 缺省恒 `[]`）。
   */
  let lastValid: { plan: GamePlanV1; attempt: number; lintFindings: string[]; burnRisk: number[] } | null = null
  let lastIssues: string[] = []
  let targetRepair = ""
  // ③ 弃牌自相残杀的回注次数（独立预算 DISCARD_BURN_RETRY_BUDGET；不占 --repair 的 lint 回注预算）
  let burnRetries = 0
  // 回注提示头（lint 回注与 validate 回注共用同一机制，仅措辞不同）
  let lastIssuesHeader = "# The previous draft failed validation; fix the issues below and output the full JSON again:"
  for (let attempt = 0; attempt <= deps.repair; attempt++) {
    const prompt = attempt === 0
      ? deps.user
      : `${deps.user}\n\n${lastIssuesHeader}\n${lastIssues.map((s) => `- ${s}`).join("\n")}${targetRepair}`
    targetRepair = ""
    const resp = await deps.chat({
      system: deps.system,
      user: prompt,
      // 修复重试必须打破采样确定性：同 seed + 同 prompt 会复现同一份坏输出
      seed: deps.seed !== undefined ? deps.seed + attempt : undefined,
    })
    const raw = resp.content || (resp.reasoningContent ?? "")
    let parsed: unknown
    try {
      parsed = extractJson(raw)
    } catch (e) {
      lastIssues = ["output is not valid JSON"]
      console.log(`attempt ${attempt}: 输出无法解析为 JSON（content ${resp.content.length} 字符 / reasoning ${(resp.reasoningContent ?? "").length} 字符）: ${e instanceof Error ? e.message : e}`)
      console.log(`  tail: …${raw.slice(-300).replace(/\s+/g, " ")}`)
      // 推理失控诊断（已知模型 bug：答案落在 reasoning_content 而正文为空）——保存原文供人工/脚本 salvage
      if (resp.reasoningContent) {
        const dbgPath = `${deps.out}.attempt${attempt}.reasoning.txt`
        await mkdir(dirname(deps.out), { recursive: true })
        await writeFile(dbgPath, resp.reasoningContent, "utf-8")
        console.log(`  reasoning dump: ${dbgPath}`)
      }
      await record({ attempt, raw, validateIssues: [...lastIssues], lintFindings: [] })
      continue
    }
    let plan: GamePlanV1
    let dropped: string[]
    try {
      const prepared = deps.prepare(parsed)
      plan = prepared.plan
      dropped = prepared.dropped
    } catch (e) {
      lastIssues = [`output is not valid GamePlanV1 JSON: ${e instanceof Error ? e.message : String(e)}`]
      console.log(`attempt ${attempt}: ${lastIssues[0]}`)
      await record({ attempt, raw, validateIssues: [...lastIssues], lintFindings: [] })
      continue
    }
    if (dropped.length > 0) {
      console.log(autoRepairNoteZh(dropped))
      for (const d of dropped) console.log(`  - ${d}`)
    }

    const validation = deps.validate(plan)
    if (validation.ok) {
      // 静态 lint 回注（2026-09-13）：validate 通过后再跑 lint（带卡面 ctx，2026-09-20）；
      // findings 以英文 issue 行回注重试并计入 --repair 预算。lint 是 warning
      // 不是 error —— 最后一次 attempt 一律落盘（"回注预算耗尽后按现状落盘并记录"）。
      const lint = deps.lint(plan)
      const lintIssues = lintIssueLines(lint)
      // ③ 落盘前「弃牌自相残杀」校验（2026-10-10）：判据内核与 ⑨b advisory 同源
      // （`checkDiscardBurn`）；命中即**独立于 lint 预算**回注一次（见
      // shouldFeedBackDiscardBurn），但必须有下一次尝试机会（attempt < repair）——
      // 否则打回后循环直接结束，末稿不合法时反而可能连产物都没有（比带提示落盘更坏）。
      const burn = deps.burn?.(plan) ?? { defIds: [], byRule: [], issues: [] }
      const burnRisk = burn.defIds
      // B1：合法稿先记兜底账（含 lint / 弃牌风险快照），再决定是否回注——回注的正是这份稿，
      // 若后续 attempt 写坏，它必须仍可被抢救（含其留痕键，见下方兜底落盘点）。
      lastValid = { plan, attempt, lintFindings: lintIssues, burnRisk }
      const burnBudget = deps.burnBudget ?? DISCARD_BURN_RETRY_BUDGET
      if (burnRisk.length > 0 && shouldFeedBackDiscardBurn(burn, burnRetries, burnBudget) && attempt < deps.repair) {
        burnRetries++
        lastIssues = burn.issues
        lastIssuesHeader = "# The previous draft passed validation, but its own elemental-tuning discard selector can throw away cards this same plan depends on (self-sabotage); fix the selector as described below and output the full JSON again:"
        console.log(`attempt ${attempt}: 弃牌自相残杀校验命中 ${burnRisk.length} 个 defId（${burnRisk.join(", ")}）→ 回注重试（独立预算 ${burnRetries}/${burnBudget}，不占 --repair 的 lint 预算）`)
        for (const issue of burn.issues.slice(0, 10)) console.log(`  - ${issue}`)
        await record({ attempt, raw, validateIssues: [], lintFindings: lintIssues })
        continue
      }
      if (shouldFeedBackLint(lint, attempt, deps.repair)) {
        lastIssues = lintIssues
        lastIssuesHeader = "# The previous draft passed validation but static lint reported the issues below; fix them and output the full JSON again:"
        console.log(`attempt ${attempt}: ${lintIssues.length} 个静态 lint 问题（回注重试，仍用 --repair 预算）`)
        for (const issue of lintIssues.slice(0, 10)) console.log(`  - ${issue}`)
        await record({ attempt, raw, validateIssues: [], lintFindings: lintIssues })
        continue
      }
      await mkdir(dirname(deps.out), { recursive: true })
      // ③ 留痕（预算/机会用尽仍要落盘）：产物键 + 同一处的中文警告行（`sampling` 不进
      // 内容寻址 ⇒ planId 不变；无风险 ⇒ 原样写出，逐字节不变）。
      const landed = burnRisk.length > 0 ? markDiscardBurnRiskPlan(plan, burnRisk) : plan
      if (burnRisk.length > 0) console.warn(discardBurnRiskWarningLine(burnRisk))
      await writeFile(deps.out, `${JSON.stringify(landed, null, 2)}\n`, "utf-8")
      console.log(`OK: plan written to ${deps.out}`)
      if (lintIssues.length > 0) {
        console.log(`注意：lint 仍有 ${lintIssues.length} 条提示（回注预算用尽，按现状落盘；lint 为 warning，不阻断产物）`)
        for (const issue of lintIssues.slice(0, 10)) console.log(`  - ${issue}`)
      }
      console.log(`planId=${plan.planId} rules=${plan.rules?.length ?? 0} phases=${plan.phases?.length ?? 0} fallback=${plan.fallback?.policy}`)
      console.log(`predictions: winRate=${plan.predictions.winRateEstimate} rounds=${plan.predictions.expectedRounds} confidence=${plan.predictions.confidence}`)
      await record({ attempt, raw, validateIssues: [], lintFindings: lintIssues })
      return { plan, drafts }
    }
    lastIssues = validation.issues.map((i) => `${i.path}: ${i.message}`)
    if (plan.version === "GamePlanV1" && validation.issues.some((i) => i.path.endsWith(".then.target"))) {
      targetRepair = `\n\n${V1_TARGET_GUIDE}\n\nCheck then.target in every phase and global rule against its action and available candidates. Check related when fields, card/skill ids and opening characterDefId separately; do not replace self.active everywhere or remove a target if that would pick a different recipient. Fix the listed issues, preserve unrelated decisions, and return the complete corrected GamePlanV1 JSON, not a patch.\n\nPrevious draft to correct:\n${JSON.stringify(parsed)}`
    }
    lastIssuesHeader = "# The previous draft failed validation; fix the issues below and output the full JSON again:"
    console.log(`attempt ${attempt}: ${validation.issues.length} 个校验问题`)
    for (const issue of validation.issues.slice(0, 10)) {
      console.log(`  ${issue.path}: ${issue.message}`)
    }
    await record({ attempt, raw, validateIssues: [...lastIssues], lintFindings: [] })
  }
  // ── 修复预算耗尽：末稿不合法 ────────────────────────────────────────────
  // B1：存在合法稿 ⇒ 兜底落盘（本次成功、exit 0），溯源键自证「不是末稿定稿」；
  // 无任何合法稿 ⇒ 交调用方按 P2-3 失败处置（不落盘 + 清残留）。
  if (lastValid !== null) {
    // ③ 兜底稿同样过留痕（它可能正是被 burn 回注打回、随后被写坏稿挤到兜底位的那一份）：
    // 先 markDiscardBurnRiskPlan 再 markFellBackPlan（两者都只改 `sampling`、各自重算
    // planId，而 `sampling` 不进内容寻址 ⇒ 顺序不影响结果）。
    const withBurn = lastValid.burnRisk.length > 0 ? markDiscardBurnRiskPlan(lastValid.plan, lastValid.burnRisk) : lastValid.plan
    if (lastValid.burnRisk.length > 0) console.warn(discardBurnRiskWarningLine(lastValid.burnRisk))
    const marked = markFellBackPlan(withBurn, lastValid.attempt, FELL_BACK_REASON)
    await mkdir(dirname(deps.out), { recursive: true })
    await writeFile(deps.out, `${JSON.stringify(marked, null, 2)}\n`, "utf-8")
    console.log(`OK: plan written to ${deps.out}（兜底：修复预算耗尽且末稿不合法，落盘第 ${lastValid.attempt + 1} 次尝试的合法稿；sampling.fellBackToAttempt=${lastValid.attempt} / salvage=true，原稿 ${drafts.length} 次尝试逐条留档 ${deps.out}.drafts.jsonl）`)
    if (lastValid.lintFindings.length > 0) {
      console.log(`注意：兜底稿仍有 ${lastValid.lintFindings.length} 条 lint 提示（lint 为 warning，不阻断产物）`)
      for (const issue of lastValid.lintFindings.slice(0, 10)) console.log(`  - ${issue}`)
    }
    console.log(`planId=${marked.planId} rules=${marked.rules?.length ?? 0} phases=${marked.phases?.length ?? 0} fallback=${marked.fallback?.policy}`)
    console.log(`predictions: winRate=${marked.predictions.winRateEstimate} rounds=${marked.predictions.expectedRounds} confidence=${marked.predictions.confidence}`)
    return { plan: marked, fellBackToAttempt: lastValid.attempt, drafts }
  }
  return { drafts }
}

async function main() {
  loadDotEnvFallback()
  // F9：旗标解析错误统一出口（parseArgs 全部错误路径抛错——stderr + exit 1，语义与改动前一致）
  let args: AuthorArgs
  try {
    args = parseArgs()
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  }

  // G2：General 起草模式——读取并解析对手集合文件（三种格式 + 垃圾输入校验）
  if (args.opponentSetFile !== undefined) {
    let text: string
    try {
      text = await readFile(args.opponentSetFile, "utf-8")
    } catch (e) {
      console.error(`--opponent-set 文件读取失败：${args.opponentSetFile}（${e instanceof Error ? e.message : String(e)}）`)
      process.exitCode = 1
      return
    }
    const parsed = parseOpponentSetFile(text)
    if (!parsed.ok) {
      console.error(`--opponent-set 解析失败：${parsed.error}`)
      process.exitCode = 1
      return
    }
    args.opponentSetCodes = parsed.codes
    console.log(`[General] 对手集合 ${parsed.codes.length} 个（${parsed.codes.map((c) => c.slice(0, 8)).join(", ")}…）；context.opponent 固定 unknown_deck（D3）`)
  }

  if (args.generalPlanFile !== undefined) {
    try {
      const text = await readFile(args.generalPlanFile, "utf-8")
      const parsed = parseFinalizedGeneralPlan(text, args.deck, args.evolutionV3)
      args.generalPlan = parsed
      args.generalPlanText = text
      console.log(`[Single] 已装载定稿 General：${args.generalPlanFile}（planId=${parsed.planId}）`)
    } catch (e) {
      console.error(`--general-plan 读取或校验失败：${args.generalPlanFile}（${e instanceof Error ? e.message : String(e)}）`)
      process.exitCode = 1
      return
    }
  }

  // ── WP3 种群旗标的读入与前置校验（**任何 LLM 调用之前**）────────────────────────
  //
  // 三条都在这里 fail closed：
  // ① 排除表 / 带过来的 TH 必须能读、能解析、能过 TH 判据（文本只搬不改）；
  // ② TH 旁档目标**必须不存在**——旁档是本次被采纳 final 的产物，不覆盖、也不采信别处
  //    预先写好的文件（防"先放一份 TH 再让流程跳过校验"）；
  // ③ 种群旗标只对三轮以上协议成立（`--evolution-v3` 已强制 turns>=3，这里再钉一次，
  //    避免将来放宽那条前置条件时悄悄退化）。
  if (args.populationExcludeFile !== undefined) {
    try {
      const envelope = parsePopulationExcludeEnvelope(await readFile(args.populationExcludeFile, "utf-8"))
      args.populationExclude = envelope.mechanisms
      if (envelope.stratifiedGuidance !== undefined) {
        args.populationStratifiedGuidance = envelope.stratifiedGuidance
      }
      console.log(`[population] 机制排除表 ${args.populationExclude.length} 条（${args.populationExcludeFile}）`)
    } catch (e) {
      console.error(`--population-exclude 读取或解析失败：${args.populationExcludeFile}（${e instanceof Error ? e.message : String(e)}）`)
      process.exitCode = 1
      return
    }
  }
  if (args.populationThForwardFile !== undefined) {
    try {
      const text = await readFile(args.populationThForwardFile, "utf-8")
      const carried = parsePopulationThForward(text)
      const issues = populationThoughtSummaryIssues(carried)
      if (issues.length > 0) {
        throw new Error(`带过来的 TH 不达标：${issues.join("；")}`)
      }
      args.populationThForward = carried
      console.log(`[population] 继承已采纳 TH（${args.populationThForwardFile}，${carried.length} 字符）：Single 只做对手特化，不重写 General TH`)
    } catch (e) {
      console.error(`--population-th-forward 读取或校验失败：${args.populationThForwardFile}（${e instanceof Error ? e.message : String(e)}）`)
      process.exitCode = 1
      return
    }
  }
  // ③ 三轮以上协议：`--evolution-v3` 已强制 turns>=3，这里按"有任一 population 旗标"
  //    再钉一次（将来若放宽那条前置条件，短 run 也不许悄悄退化——TH 只认被采纳的 final）。
  const populationFlagsPresent = args.populationExcludeFile !== undefined
    || args.populationThForwardFile !== undefined
    || args.populationAuthorNote !== undefined
  if (populationFlagsPresent && args.turns < 3) {
    console.error("种群旗标要求 --turns >= 3（TH 只认被采纳的 final，短 run 没有 final 可认）")
    process.exitCode = 1
    return
  }
  if (args.populationAuthorNote !== undefined) {
    if (existsSync(args.populationAuthorNote)) {
      console.error(
        `--population-author-note 目标已存在：${args.populationAuthorNote}`
          + "（TH 旁档只写本次被采纳的 final；不覆盖、也不采信预置文件）",
      )
      process.exitCode = 1
      return
    }
  }

  if (args.evolutionV3) await reserveV3Output(args.out, "file")
  const selfDeck = DEFAULT_ASSETS_MANAGER.decode(args.deck)
  const opponentDeck = args.opponent.kind === "mirror"
    ? selfDeck
    : args.opponent.kind === "known_deck"
      ? DEFAULT_ASSETS_MANAGER.decode(args.opponent.deckCode)
      : undefined
  // V1 版本钉扎：显式 --game-version 时校验上下文附带该版本数据（LLM 引用该版本
  // 不存在的卡/角色会在校验/修复循环里被拦下）；缺省不带（现状）
  const validCtx: PlanValidationContext = {
    deck: selfDeck,
    opponentDeck,
    ...(args.gameVersion !== undefined ? { data: gameDataOf(args.gameVersion) } : {}),
    // 卡来源判定的版本卡表：与 `data` 解耦（给这一项**不**启用 data 的其它 existence checks；
    // 兼容性隔离）。`--game-version` 缺省 ⇒ 随包 latest + 显式「版本不明」标注，见 cardVocabularyOf。
    cardVocabulary: cardVocabularyOf(args.gameVersion),
  }
  // author 三条路径共用的 lint ctx（2026-09-20）：卡面事实表（与 prompt 标记 / 锚点断言
  // 同一张表）+ **整对象** 牌表（`DEFAULT_ASSETS_MANAGER.decode` 的返回值；只取
  // `{characters}` 会让 checkSkillDefId 的 `deck.characters.flatMap` 抛错）。此前三条
  // 路径都传 undefined ⇒ 第 4 类卡面校核在 author 阶段整类不跑。
  const lintCtx: PlanLintContext = {
    cardFace: cardFaceOf(args.gameVersion),
    deck: selfDeck,
    // ⑭ 打出时机的卡类真值面（2026-10-20）：引擎权威类型（`getData(gv).entities`），与
    // `scripts/analysis/late-play/feasibility.ts` 的 `cardKind` 同一判据源。
    cardKindOf: (defId) => gameDataOf(args.gameVersion).entities.get(defId)?.type ?? null,
  }
  // prompt 数据源版本化：显式版本 → 版本化 AssetsManager（该版本卡面文本）；
  // 缺省 → DEFAULT_ASSETS_MANAGER（"latest"，现状）。deck decode 与版本无关（静态映射）
  const assets = authorAssetsForVersion(args.gameVersion)

  // ③ 消融臂：先产出策略锚点（落 sidecar 供谱系追踪），再携带锚点起草
  let anchorJson: string | null = null
  if (args.anchor) {
    const authored = await authorAnchor(args, assets, selfDeck)
    anchorJson = authored.json
    await mkdir(dirname(args.out), { recursive: true })
    await writeFile(`${args.out}.anchor.json`, `${anchorJson}\n`, "utf-8")
    console.log(`anchor written to ${args.out}.anchor.json (${anchorJson.length} chars)`)
    // 锚点数值断言的机检结果落旁档（reflect 按计划版本重算并注入；plan:batch 随主计划归档）
    const sidecar = buildAnchorAssertionsSidecar({
      check: authored.check,
      deckCode: args.deck,
      attempts: authored.attempts,
      firstAttemptIssues: authored.firstAttemptIssues,
      ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
    })
    await writeFile(`${args.out}.anchor-assertions.json`, `${JSON.stringify(sidecar, null, 2)}\n`, "utf-8")
    console.log(`anchor assertions written to ${args.out}.anchor-assertions.json（attempts=${sidecar.attempts}，firstAttemptIssues=${sidecar.firstAttemptIssues?.length ?? 0}，killMath=${sidecar.killMath.length}，comboLines=${sidecar.comboLines.length}，unchecked=${sidecar.unchecked.length}）`)
  }
  // ── 起草形态 V2（`--strategy-form v2`，P2 §5.1/§5.2）：机械骨架推导 → 段注入 + 旁档 ──
  //
  // 推导器是纯函数（事实只来自卡面事实表 + 牌组构成 + 角色剖面 openingPriority 的排序键），
  // 骨架段与 `# Flag chains` 同通道（纯机械、零网络、不占模块预算）；旁档
  // `<out>.mesh-skeleton.json` 落**推导器输出逐字**，供离线做「建议 vs 采纳」对照。
  // v1 臂不推导、不落旁档、不注入（提示词逐字节等于改动前）。
  let meshSection = ""
  let meshInput: MeshSkeletonInput | null = null
  if (!args.evolutionV3 && args.strategyForm === "v2") {
    meshInput = {
      deckCode: args.deck,
      opponent: args.opponent,
      ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
      table: buildCardFaceTable({ gameVersion: args.gameVersion }),
      deckCounts: cardCountMapOf(selfDeck.cards),
      characterDefIds: selfDeck.characters,
      openingPriorities: new Map([...loadCharacterSkillProfiles()].map(([id, p]) => [id, p.openingPriority])),
    }
    const meshOutput: MeshSkeletonOutput = deriveMeshSkeleton(meshInput)
    meshSection = formatMeshSkeletonSection(meshOutput)
    const counts = countMeshSkeleton(meshOutput)
    await mkdir(dirname(args.out), { recursive: true })
    await writeFile(`${args.out}.mesh-skeleton.json`, `${JSON.stringify(meshOutput, null, 2)}\n`, "utf-8")
    console.log(`[mesh-skeleton] 机械骨架：候选意图 ${counts.intents} 个 / 声明边 ${counts.edges} 条 / 建议规则 ${counts.rules} 条 / notes ${meshOutput.notes.length} 条（段 ${meshSection.length} 字符，落 ${args.out}.mesh-skeleton.json）`)
  }
  // ── 脚本骨架段（P3 §9-P3；`--strategy-form v2` **且** `--option-sequences on` 双重门控）──
  //
  // 与 mesh skeleton 同通道（纯机械、零网络、不占模块预算、不落模块 kind），位置 = 紧随
  // `# Intent mesh skeleton` 之后。两条来源（**判据/渲染全在核心侧纯函数**）：
  //   ① `deriveScriptSkeletons(meshInput)`（与 mesh skeleton **同一输入对象**）；
  //   ② `--anchor` 路径的 `comboLines` 经 `compileComboLines(anchor, ctx)` 机械编译
  //      （标 `source: comboLines`）；无 anchor / 无 comboLines ⇒ **不调编译器**、不落键（静默）。
  // 零候选 ⇒ 段为空串（逐字节退化）；旁档 `<out>.script-skeleton.json` 落推导器输出逐字 +
  // （有编译产物时）`compiled` 键。**骨架不自动采纳**（建议）。
  let scriptSection = ""
  if (!args.evolutionV3 && args.strategyForm === "v2" && args.optionSequences === "on") {
    const derived = deriveScriptSkeletons(meshInput!)
    const anchor = anchorWithComboLines(anchorJson)
    const compiled = anchor !== null
      ? compileComboLines(anchor.anchor, {
        deck: selfDeck,
        ...(args.gameVersion !== undefined ? { data: gameDataOf(args.gameVersion) } : {}),
      })
      : null
    const assembly = buildScriptSkeleton({ derived, compiled })
    scriptSection = assembly.section
    if (assembly.sidecar !== null) {
      await mkdir(dirname(args.out), { recursive: true })
      await writeFile(`${args.out}.script-skeleton.json`, `${JSON.stringify(assembly.sidecar, null, 2)}\n`, "utf-8")
    }
    const counts = countScriptSkeletonAssembly({ derived, compiled })
    console.log(`[script-skeleton] 注入脚本骨架段（推导候选 ${counts.candidates} 个 / ${counts.steps} 步 / comboLines 编译 ${counts.compiled} 个 / notes ${derived.notes.length} 条，段 ${scriptSection.length} 字符${assembly.sidecar !== null ? `，落 ${args.out}.script-skeleton.json` : "，零候选 ⇒ 不落旁档"}）`)
  }
  // ── 首段路线对照（author-only；两条互斥门控，缺省路径不变）────────────────────────
  //
  // - V2（缺省）：`v2 && turns>=3 && 非 --candidates`，多提案择一（`selectedRoute`）；
  // - V3（显式 opt-in）：`--evolution-v3` 且 `turns>=3` 且非 --candidates，把「择一」换成
  //   **单树内条件多轴声明**（共用前手 + 无权主轴 + 关键牌分支 + 各轴 R1 骰费总账 + 末能量）。
  //   V3 同时是**四臂统一关闭机械骨架**的契约：stage 不携带骨架文本，受理反馈只回放声明。
  //
  // 复审收口（④，V2 口径）：**首轮只给原始牌面**——intent-mesh / script 两个骨架段在对照
  // 受理后才经 `buildRouteCompareFollowUp` 释放（mainAgentic 的 applyRouteCompare 返回
  // `followUp`，agent-loop 原样追加进受理轮 feedback）。因此 stage 非 null 时
  // `buildUserPrompt` 收到的是空骨架串 ⇒ “冻结档”里的首轮 user 与真实首轮一致。
  //
  // 额外上下文（anchor / 定稿 General）如实标注进用户段：有它们就**不声称盲测**。
  /** 两条契约共用的域集/上下文输入（惰性：只在门控成立时求值，v1 / 短 run 零开销） */
  const routeCompareSharedInput = () => ({
    characterDefIds: selfDeck.characters,
    cardDefIds: selfDeck.cards,
    skillDefIds: deckSkillDefIdsOf(selfDeck, gameDataOf(args.gameVersion)),
    cardVocabulary: cardVocabularyOf(args.gameVersion),
    skillOwner: skillOwnerOf(args.gameVersion),
    extraContext: [
      ...(args.anchor ? ["the pre-game strategy anchor"] : []),
      ...(args.generalPlan !== undefined ? ["the finalized General plan"] : []),
      ...(args.promptPrefix !== undefined && args.promptPrefix.trim().length > 0 ? ["an injected prompt prefix"] : []),
    ],
  })
  const routeCompareStage: RouteCompareAnyStage | null = args.evolutionV3
    ? (isV3RouteCompareStageEnabled({ evolutionV3: true, turns: args.turns, candidates: args.candidates })
      ? buildRouteCompareV3Stage({
        ...routeCompareSharedInput(),
        // 末能量上限（引擎静态数据 maxEnergy.initialValue）；缺数据 ⇒ 该角色只查非负整数。
        // 可选链是**防御性**的：角色定义若缺 varConfigs/maxEnergy，宁可不设上限也不炸整轮起草。
        characterEnergyMax: new Map(selfDeck.characters.flatMap((id) => {
          const max = gameDataOf(args.gameVersion).characters.get(id)?.varConfigs?.maxEnergy?.initialValue
          return typeof max === "number" ? [[id, max] as const] : []
        })),
      })
      : null)
    : (isV2RouteCompareStageEnabled({ strategyForm: args.strategyForm, turns: args.turns, candidates: args.candidates })
      ? buildRouteCompareStage(routeCompareSharedInput())
      : null)
  const user = await buildUserPrompt(
    args,
    anchorJson,
    assets,
    routeCompareStage === null ? meshSection : "",
    routeCompareStage === null ? scriptSection : "",
  )
  // 骨架段：V2 对照模式下延后到受理 feedback；V3 **四臂统一无骨架** ⇒ 恒空串
  // （V3 的受理反馈由 applyRouteCompare 按已受理声明现算，见 buildRouteCompareV3FollowUp）。
  const routeCompareFollowUp = routeCompareStage === null || routeCompareStage.contract === ROUTE_COMPARE_V3_CONTRACT
    ? ""
    : buildRouteCompareFollowUp([meshSection, scriptSection])
  const vsNote = args.opponentSetCodes
    ? `General(opponent-set ${args.opponentSetCodes.length})`
    : args.opponent.kind
  console.log(`authoring plan for deck ${args.deck.slice(0, 12)}… vs ${vsNote} (author=${args.author}, anchor=${args.anchor}, candidates=${args.candidates ?? 1}, turns=${args.turns}, gameVersion=${args.gameVersion ?? "latest(默认)"}, promptPrefix=${args.promptPrefix !== undefined ? JSON.stringify(args.promptPrefix) : "（无）"}, compressionPrompt=${args.compressionPrompt}, sequenceFields=${args.sequenceFields}, strategyForm=${args.strategyForm}, optionSequences=${args.optionSequences})`)

  // 本次调用的系统提示词（与各路径的实际 chat 调用**同一构造**：作者系统提示词里
  // `# Rule economy` 等压缩片段的载体）。在落旁档前算一次并按路径透传下去，
  // 保证旁档与实发提示词逐字节一致。
  const baseSystem = authorSystemPromptFor({
    evolutionV3: args.evolutionV3,
    evolutionV4: args.evolutionV4,
    candidates: args.candidates,
    turns: args.turns,
    moduleBudget: args.moduleBudget,
    perTurnModules: args.perTurnModules,
    compressionPrompt: args.compressionPrompt,
    sequenceFields: args.sequenceFields,
    strategyForm: args.strategyForm,
    decisionClauses: args.decisionClauses,
    optionSequences: args.optionSequences,
    ...(args.v3TelemetryPrompt === true ? { telemetryPrompt: true } : {}),
    ...(args.v3CandPredicates === true ? { candPredicates: true } : {}),
    ...(args.v3ThenFallbacks === true ? { thenFallbacks: true } : {}),
  })
  const system = args.v3PromptFix || args.v3DefaultOpener || args.v3IndependentSingle
    ? applyV3PromptFixes(baseSystem, {
        defaultOpener: args.v3DefaultOpener === true,
        independentSingle: args.v3IndependentSingle === true,
      })
    : baseSystem

  // 动态系统/用户组合：系统段是**静态** schema + 纪律（不含任何牌组 id，也不预填动作
  // 序列），用户段给本次牌组的角色 id / 额外上下文标注与用法。门控不成立 ⇒ 不拼、
  // 不落、不注册命令 ⇒ 提示词与产物逐字节等于改动前。放在落 `<out>.prompt.txt`
  // 之前 ⇒ 冻结档与实发首轮同源（且首轮不含骨架段）。
  const systemWithStage = routeCompareStage === null ? system : `${system}\n\n${routeCompareStage.systemSection}`
  const userWithStage = routeCompareStage === null ? user : `${user}\n\n${routeCompareStage.userSection}`
  if (routeCompareStage !== null) {
    if (routeCompareStage.contract === ROUTE_COMPARE_V3_CONTRACT) {
      console.log(`[route-compare] V3 条件多轴声明启用（turns=${args.turns}，角色域 ${routeCompareStage.characterDefIds.length} / 卡域 ${routeCompareStage.cardDefIds.length} / 技能域 ${routeCompareStage.skillDefIds.length}；四臂统一：机械骨架全程扣留（${routeCompareStage.skeletonPolicy}），受理反馈只回放已受理声明；R1 账本 start=${ROUTE_R1_START_DICE}；系统段 ${routeCompareStage.systemSection.length} 字符 / 用户段 ${routeCompareStage.userSection.length} 字符；静态校验，无模拟器）`)
    } else {
      console.log(`[route-compare] V2 首段路线对照启用（turns=${args.turns}，角色域 ${routeCompareStage.characterDefIds.length} / 卡域 ${routeCompareStage.cardDefIds.length} / 技能域 ${routeCompareStage.skillDefIds.length}；首轮 hold back 骨架 ${routeCompareFollowUp.length} 字符，受理后释放；系统段 ${routeCompareStage.systemSection.length} 字符 / 用户段 ${routeCompareStage.userSection.length} 字符；静态校验，无模拟器）`)
    }
  }

  // 首轮 SYSTEM + USER 全文落旁档（与 reflect 的 `<out>.prompt.txt` 同形态，
  // 2026-09-13 修订）：author 侧实验复盘的机检面 = 系统提示词（`# Rule economy` /
  // candidates 章节 / harness 协议），此前只落 user 段导致只能靠重算两态验证
  // （见 output/compression-ab2-20260913/reports/summary.md §4.4 问题 1）。
  // 多轮路径（--candidates / --turns>1）的逐轮原文照旧在 `<out>.transcript.jsonl`，
  // 本文件只落首轮（形态不破坏）。
  await mkdir(dirname(args.out), { recursive: true })
  await writeFile(`${args.out}.prompt.txt`, formatPromptSidecar(systemWithStage, userWithStage), "utf-8")

  // r0 多候选起草（--candidates N）：同一对话顺序起草 N 轮 → 即时评审择一 → 落 alternates sidecar
  if (args.candidates !== undefined) {
    await mainCandidates(args, validCtx, user, anchorJson, system, lintCtx)
    // P10 第一阶段：计划落盘后把锚点↔树联动读数追加进锚点旁档（纯读数；失败/未用 --anchor ⇒ 静默 no-op）
    await attachAnchorLinkage(args.out)
    return
  }

  if (args.turns > 1) {
    // routeCompareStage 只在 v2 && turns>=3 && 非 --candidates 时非 null；
    // turns===2（短 run）恒 null ⇒ V1 行为不变。
    await mainAgentic(args, validCtx, userWithStage, assets, systemWithStage, lintCtx, routeCompareStage, routeCompareFollowUp)
    await attachAnchorLinkage(args.out)
    return
  }

  // one-shot 修复循环（B1 起收在 `runOneShotDrafting`：合法稿兜底 + drafts 旁档；
  // 末稿合法路径的产物字节与 console 行与改动前逐字节一致）
  const rawOneShotSystem = applyV4AuthorOverlay(authorSystemPrompt(args.compressionPrompt, args.sequenceFields, args.strategyForm, args.decisionClauses, args.optionSequences, args.evolutionV3, args.v3TelemetryPrompt === true, args.v3CandPredicates === true, args.v3ThenFallbacks === true), args.evolutionV4 === true)
  const oneShotSystem = args.v3PromptFix || args.v3DefaultOpener || args.v3IndependentSingle
    ? applyV3PromptFixes(rawOneShotSystem, {
        defaultOpener: args.v3DefaultOpener === true,
        independentSingle: args.v3IndependentSingle === true,
      })
    : rawOneShotSystem
  const oneShot = await runOneShotDrafting({
    out: args.out,
    repair: args.repair,
    // 2026-09-30 修复（P2 顺带；P1 报告 §6-f 记录的既有缺陷）：此处**必须**传
    // `args.decisionClauses`——此前固定只传 3 个形参（decisionClauses 缺省 = []），而落盘旁档
    // `<out>.prompt.txt` 用的是带条款的 `authorSystemPromptFor`，于是 `--decision-discipline on`
    // 时**旁档与实发提示词不一致**（实发缺条款 ⇒ 处理臂静默跑成控制臂）。
    // 影响面：仅 `--decision-discipline <非空>` + one-shot 路径的**实发**字节变化（正是该 bug
    // 的修复面）；缺省 off（[]）与既有 sha 基线逐字节不变（该调用点此前无 sha 基线覆盖，见报告）。
    // V4 opt-in：叠加 V4 条款（关掉时原样返回同一字符串 ⇒ 旧臂逐字节不变）
    system: oneShotSystem,
    user,
    seed: args.seed,
    chat: (req) => chatCompletion({
      system: req.system,
      user: req.user,
      thinking: args.thinking,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      stream: args.stream,
      seed: req.seed,
      model: args.model,
    }),
    prepare: (parsed) => prepareCandidate(parsed, args, validCtx),
    validate: (plan) => {
      const validation = validateGamePlan(plan, validCtx, authorValidationOptions(args))
      if (!validation.ok) return validation
      // V4 结构闸（`--evolution-v4` 独有）：validate 通过后追加；关闭时 returns [] ⇒ 旧臂不变
      const stageIssues = v4StageGateIssues(plan, args.evolutionV4 && args.generalPlanFile === undefined)
      return stageIssues.length > 0 ? { ok: false, issues: stageIssues } : validation
    },
    lint: (plan) => lintPlan(plan, lintCtx, authorLintOptions(args.compressionPrompt, args.evolutionV3)),
    // ③ 落盘前差集校验（判据内核与 ⑨b 同源；命中即独立预算回注一次，预算用尽则留痕落盘）
    burn: (plan) => checkDiscardBurn(plan, lintCtx),
  })
  if (oneShot.plan !== undefined) {
    const quality = assessAuthorArtifact(oneShot.plan, oneShot.fellBackToAttempt !== undefined ? "turn_cap_draft" : "final")
    if (!quality.admissible) {
      await rejectAuthorArtifact(args.out, quality)
      return
    }
    // P10 第一阶段：计划已落盘 ⇒ 追加锚点↔树联动读数进锚点旁档（纯读数，零判定变化）
    await attachAnchorLinkage(args.out)
    return
  }
  // 失败即不落盘 + 清掉该路径上的旧产物（P2-3 口径，三条起草路径一致）
  await failAuthorWithoutArtifact(args.out, "authoring failed: 校验未通过且修复次数用尽")
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 与 `run-plan-gate.ts` / `run-plan-select.ts` / `run-plan-arena.ts` 同一守卫写法。
 */
const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  await main()
}
