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
 * plan:rewrite — 基于历史决策树与 engine-only 对战记录的分层全量重写（两阶段：General → Singles）。
 *
 * 用法：
 *   pnpm run plan:rewrite -- --portfolio <manifest.json> --run-dir <dir1[,dir2...]> --out <outDir>
 *     [--side 0] [--tag rw0] [--turns 6] [--module-budget 12] [--per-turn-modules 4]
 *     [--single-concurrency 2] [--model <name>] [--max-tokens 65536] [--thinking-effort <level>]
 *     [--temperature 0.2] [--seed N] [--stream] [--no-thinking] [--game-version <v>] [--note-file <path>]
 */

import { readFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_ASSETS_MANAGER, type AssetsManager } from "@gi-tcg/assets-manager"
import getData from "@gi-tcg/data"
import type { GameData, Version } from "@gi-tcg/core"
import { createDeckContext } from "@gi-tcg/llm-deck-analyzer"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { planSamplingMetaOf } from "../game-plan-v1.js"
import { buildCardFaceTable, type CardFaceTable } from "../card-face-table.js"
import { lintPlan, type PlanLintContext } from "../fields-lint.js"
import { applyReflectLineage } from "../plan-lineage.js"
import {
  loadReplayCorpus,
  replayChainPlan,
  replayPlan,
  type PlanReplayResult,
  type ReplayCorpus,
} from "../plan-replay.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../portfolio.js"
import { generalStageCoverageIssues } from "../v4-stage-gate.js"
import { v4OptInEnabled, v4OptInIssue } from "./plan-v4-flags.js"
import {
  autoRepairPlan,
  computePlanId,
  normalizePlanNumericFields,
  validateGamePlan,
  type PlanIdInput,
  type PlanValidationContext,
} from "../validate.js"
import { assetsManagerForVersion, parseGameVersion, resolveDeclaredPlanVersion } from "../version.js"
import { RepositoryAuthorAssets } from "../repository-author-assets.js"
import {
  runAgentLoop,
  type AgentLoopOptions,
  type AgentLoopTurnPosition,
  type HarnessStats,
  type SandboxApplyResult,
  type ServedModule,
} from "./agent-loop.js"
import {
  V3_SANDBOX_COR_MAX,
  V3_SANDBOX_EXTENDED_RULE_COR_MAX,
  assertV3ProbToolGate,
  assertV3SandboxGate,
  createV3SandboxCorrection,
  v3ProbToolSystemSection,
  v3SandboxCorrectionEnabled,
  v3SandboxSystemSection,
  v4SandboxScenarioSection,
  layeredDraftOf,
} from "./v3-sandbox-correction.js"
import { assessArtifactQuality } from "./artifact-quality.js"
import { renderDeckDetail, skillIdsByCore } from "./deck-detail.js"
import {
  checkEvidenceHygiene,
  extractDecisionEvidence,
  extractFullDigest,
} from "./evidence-extract.js"
import {
  loadDotEnvFallback,
  parseFiniteNumberFlag,
  parsePositiveIntFlag,
  resolveMaxTokensDetail,
  type MaxTokensSource,
} from "./llm.js"
import { createModuleResolver, formatReflectPerMethodLine, loadMergedCorpus } from "./modules.js"
import {
  markSalvagePlan,
  writeHarnessSidecars,
} from "./plan-landing.js"
import {
  applyV3PromptFixes,
  formatPromptSidecar,
  GAME_RULES,
  PLAN_SCHEMA_SPEC,
  planSchemaSpec,
  substNumber,
  substPlaceholder,
  task9PromptText,
  V4_REWRITE_APPENDIX,
} from "./plan-prompts.js"
import {
  portfolioPlanPaths,
  resolveGroupOpponentDeckCode,
  resolveGroupSingleLabel,
  writePortfolioManifest,
  type WorkingPortfolio,
} from "./reflect-portfolio.js"
import { splitThenMiss } from "./thenmiss-split.js"
import {
  V3_ADOPTED_SUBDIR,
  V3_FAILURE_ARTIFACT,
  acceptV3EvolutionEvidence,
  auditOpeningAxisDiagnosis,
  auditV3FinalizedPlan,
  finalizeNativeV2Plan,
  parseMetricIds,
  planVersionOf,
  reserveV3RewriteOutDir,
  v3FailureRecordJson,
  auditV3PortfolioAssembly,
  auditV3RunDirParentIdentity,
  v3RewriteLintDecisionOf,
  v3RewriteArtifactNames,
  v3RewriteFlagErrors,
  v3StatsNote,
} from "./rewrite-v3.js"
import { loadV3EvolutionEvidence } from "../evolution/v3-evolution-loader.js"
import { v3DeniedModuleKinds } from "./v3-evidence-input.js"

const DEFAULT_REWRITE_MAX_TOKENS = 65536
const DEFAULT_REWRITE_TURNS = 6
const DEFAULT_MODULE_BUDGET = 12
const DEFAULT_PER_TURN_MODULES = 4
const DEFAULT_SINGLE_CONCURRENCY = 2
const REWRITE_AUTHOR_NAME = "plan-rewrite"

const KNOWN_REWRITE_FLAGS: ReadonlySet<string> = new Set([
  "--portfolio",
  "--run-dir",
  "--out",
  "--side",
  "--tag",
  "--turns",
  "--module-budget",
  "--per-turn-modules",
  "--single-concurrency",
  "--model",
  "--max-tokens",
  "--thinking-effort",
  "--temperature",
  "--seed",
  "--stream",
  "--no-thinking",
  "--game-version",
  "--note-file",
  "--evolution-v3",
  // V4 独立 opt-in（阶段三）：定向重写的阶段网契约段 + 结构闸；必须同时给 --evolution-v3
  "--evolution-v4",
  "--seed-pools",
  "--round",
  "--metric-set",
  "--metric-ids",
  "--metric-report",
  // WP4 修错回合沙盒（V3-only、布尔；缺省不出现 ⇒ 协议/提示词/产物逐字节不变）
  "--v3-sandbox",
  "--v3-prob-tool",
  "--v3-sandbox-max-calls",
  // V3 策略改进消融实验旗标（V3-only、布尔）
  "--v3-prompt-fix",
  "--v3-default-opener",
  // V3 D4：只将指定非独立对手路由升级为 mode="independent" Single（跳过 General 与其余层）
  "--promote-independent",
])

const REWRITE_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--stream",
  "--no-thinking",
  "--evolution-v3",
  "--evolution-v4",
  "--v3-sandbox",
  "--v3-prob-tool",
  "--v3-prompt-fix",
  "--v3-default-opener",
])

export interface RewriteArgs {
  portfolio: string
  runDirs: string[]
  out: string
  side: 0 | 1
  tag: string
  turns: number
  moduleBudget: number
  perTurnModules: number
  singleConcurrency: number
  model: string | undefined
  maxTokens: number
  maxTokensSource: MaxTokensSource
  thinkingEffort: string | undefined
  temperature: number
  seed: number | undefined
  stream: boolean
  thinking: boolean
  gameVersion: Version | undefined
  noteFile: string | undefined
  /** `--evolution-v3`：V2 原生慢环（缺省 false ⇒ 旧 V1 臂，字节不变） */
  evolutionV3: boolean
  /**
   * `--evolution-v4`（V4 独立 opt-in；**必须同时给 `--evolution-v3`**）：阶段三在定向重写侧的两件事，
   * 缺省 false ⇒ 旧臂逐字节不变：
   * ① 系统提示词末尾追加 `prompts/v4-rewrite-stages.md`（阶段网契约 + 意图局部修补口径）；
   * ② General 层的接收边界（`makeV3RewriteCheck`）在 V3 闸之后追加独立的
   *    `v4-stage-gate`（opening/convert/close 覆盖 + 跨阶段出边 + 拒绝仅 `round == 1`），
   *    issue 走同一条回注通道。Single 层不受该闸约束（闸判的是通用层）。
   */
  evolutionV4: boolean
  /**
   * `--v3-sandbox`（WP4，生产 Tool 臂专用，**必须同时给 `--evolution-v3`**）：
   * 在修错回合里开放确定性规则沙盒（`dry_run_opening` / `simulate_line`）。
   * 缺省 undefined ⇒ 与改动前逐字节相同；Mental 臂拿不到任何沙盒读数。
   */
  v3Sandbox?: boolean
  /** 确定性精确概率计算工具（--v3-prob-tool；需同时开启 --evolution-v3 与 --v3-sandbox） */
  v3ProbTool?: boolean
  /** matched 控制臂可选：覆盖 rule-sandbox 最大 COR 次数（--v3-sandbox-max-calls 1..4） */
  v3SandboxMaxCalls?: number
  /** 臂 B/C/D opt-in：定向修复 V3 系统提示词自相矛盾条款 */
  v3PromptFix?: boolean
  /** 臂 C opt-in：允许 Single 层 `opening.chooseActive` 无 `when` 默认首发覆盖 */
  v3DefaultOpener?: boolean
  /** D4 opt-in：将指定目标对手路由从 General/overlay 单向升级为独立 Single */
  promoteIndependent?: string
  /** `--seed-pools <seed-pools/1.json>`（V3 必填：当代证据池 E_r） */
  seedPoolsPath: string | undefined
  /** `--round <N>`（V3 必填：E_r 代次；N=0 = E_0） */
  round: number | undefined
  /** `--metric-set <plan-metric-set/1.json>`（V3 必填：指标定义，重算 E_r 读数用） */
  metricSetPath: string | undefined
  /** `--metric-ids <id1,id2,...>`（V3 必填：冻结 metric set 的显式子集） */
  metricIds: string[] | undefined
  /** `--metric-report <report.json>`（V3 可选：外传报告，逐字段核对后才采用） */
  metricReportPath: string | undefined
}

export interface CounterfactualDiagnosisItem {
  evidenceRef: string
  observedAction: string
  counterfactualAction: string
  expectedMechanismShift: string
  structuralChange: string
  /**
   * V3（`--evolution-v3`）专用：轴类别。
   * `opening` = 开局轴/首发角色级反事实（General 阶段必填一条，见 `auditOpeningAxisDiagnosis`）；
   * `decision` = 历史决策点级反事实（旧口径）。旧 V1 臂不写该字段 ⇒ 字节与判据均不变。
   */
  axisKind?: "opening" | "decision"
  /** V3 开局轴条目：候选首发角色 defId 清单 */
  candidateOpenerDefIds?: number[]
  /** V3 开局轴条目：换首发后 R1–R2 的骰/充能账预期 */
  expectedOpeningLedger?: string
}

export interface RewritePayloadResult {
  version: "RewritePlanResultV1"
  targetLayer: string
  basePlanId: string
  counterfactualDiagnosis: CounterfactualDiagnosisItem[]
  architectureSummary: string
  revisedPlan: Record<string, unknown>
  predictions?: {
    winRateEstimate?: number
    expectedRounds?: number
    confidence?: number
    keyThreats?: string[]
  }
}

export interface RewriteReplayDiff {
  totalPoints: number
  changedPoints: number
  changeRate: number
  baseFallbackRate: number
  nextFallbackRate: number
  openingSummary: string
}

interface RewriteCandidate {
  payload: RewritePayloadResult
  plan: GamePlanV1
  warnings: string[]
  replayDiff: RewriteReplayDiff | null
}

interface RewriteRunGroup {
  dir: string
  label: string
  plan: GamePlanV1
  summary: Record<string, unknown>
  singleLabel: string | undefined
  opponentLabel: string
}

export function parseRewriteArgs(argv: readonly string[] = process.argv.slice(2)): RewriteArgs {
  const args = argv.filter((a) => a !== "--")
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (!a.startsWith("--")) throw new Error(`unexpected positional argument: ${a}`)
    if (!KNOWN_REWRITE_FLAGS.has(a)) throw new Error(`unknown flag: ${a}`)
    if (!REWRITE_BOOLEAN_FLAGS.has(a)) {
      if (i + 1 >= args.length) throw new Error(`flag ${a} expects a value`)
      i++
    }
  }
  const get = (name: string): string | undefined => {
    const idx = args.indexOf(`--${name}`)
    return idx >= 0 ? args[idx + 1] : undefined
  }
  // --v3-sandbox（WP4）：生产 Tool 臂的修错回合沙盒，只在 --evolution-v3 下成立——
  // 没有 Mental 对照臂时静默降级会让四臂对照的归因作废，所以启动即拒。
  const v3Sandbox = args.includes("--v3-sandbox")
  assertV3SandboxGate({ v3Sandbox, evolutionV3: args.includes("--evolution-v3") })
  const v3ProbTool = args.includes("--v3-prob-tool")
  assertV3ProbToolGate({ v3ProbTool, v3Sandbox, evolutionV3: args.includes("--evolution-v3") })
  const v3SandboxMaxCallsRaw = get("v3-sandbox-max-calls")
  let v3SandboxMaxCalls: number | undefined
  if (v3SandboxMaxCallsRaw !== undefined) {
    if (!v3Sandbox || !args.includes("--evolution-v3")) {
      throw new Error("--v3-sandbox-max-calls requires --evolution-v3 and --v3-sandbox")
    }
    const parsedMax = Number(v3SandboxMaxCallsRaw)
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > V3_SANDBOX_EXTENDED_RULE_COR_MAX) {
      throw new Error(`--v3-sandbox-max-calls must be an integer in 1..${V3_SANDBOX_EXTENDED_RULE_COR_MAX} (got ${JSON.stringify(v3SandboxMaxCallsRaw)})`)
    }
    v3SandboxMaxCalls = parsedMax
  }
  // --evolution-v4（V4 独立 opt-in）：V4 是 V3 之上的增量（契约段的基座是 V3 的原生 V2 定稿，
  // 结构闸判的是 GamePlanV2 意图图）⇒ 缺 V3 启动即拒，不让"V4 臂"静默跑成 V3 臂。
  const v3PromptFix = args.includes("--v3-prompt-fix")
  const v3DefaultOpener = args.includes("--v3-default-opener")
  const promoteIndependent = get("promote-independent")?.trim()
  if ((v3PromptFix || v3DefaultOpener || promoteIndependent !== undefined) && !args.includes("--evolution-v3")) {
    throw new Error("--v3-prompt-fix / --v3-default-opener / --promote-independent require --evolution-v3")
  }
  if (promoteIndependent !== undefined && promoteIndependent.length === 0) {
    throw new Error("--promote-independent requires a non-empty opponent label")
  }
  const evolutionV4Issue = v4OptInIssue(args, "rewrite")
  if (evolutionV4Issue !== null) throw new Error(evolutionV4Issue)
  const portfolio = get("portfolio")
  const runDirs = (get("run-dir") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const out = get("out")
  if (!portfolio || runDirs.length === 0 || !out) {
    throw new Error(
      "usage: plan:rewrite -- --portfolio <portfolio.json> --run-dir <dir1[,dir2...]> --out <outDir> "
      + "[--side 0|1] [--tag rw0] [--turns 6] [--module-budget 12] [--per-turn-modules 4] "
      + "[--single-concurrency 2] [--model <name>] [--max-tokens 65536] [--thinking-effort <level>] "
      + "[--temperature 0.2] [--seed N] [--stream] [--no-thinking] [--game-version <v>] [--note-file <path>]",
    )
  }
  const sideRaw = Number(get("side") ?? "0")
  if (sideRaw !== 0 && sideRaw !== 1) {
    throw new Error(`--side must be 0 or 1, got ${JSON.stringify(get("side"))}`)
  }
  const tag = get("tag") ?? "rw0"
  if (!/^[A-Za-z0-9._-]+$/.test(tag)) {
    throw new Error(`--tag contains unsupported characters: ${JSON.stringify(tag)}`)
  }
  const turns = parsePositiveIntFlag("--turns", get("turns"), DEFAULT_REWRITE_TURNS)
  if (turns < 2) {
    throw new Error(`--turns must be >= 2 for interactive rewrite, got ${turns}`)
  }
  const moduleBudget = parsePositiveIntFlag("--module-budget", get("module-budget"), DEFAULT_MODULE_BUDGET)
  const perTurnModules = parsePositiveIntFlag("--per-turn-modules", get("per-turn-modules"), DEFAULT_PER_TURN_MODULES)
  const singleConcurrency = parsePositiveIntFlag("--single-concurrency", get("single-concurrency"), DEFAULT_SINGLE_CONCURRENCY)
  const temperature = parseFiniteNumberFlag("--temperature", get("temperature"), 0.2)
  const seedRaw = get("seed")
  const seed = seedRaw !== undefined ? Number(seedRaw) : undefined
  if (seed !== undefined && !Number.isFinite(seed)) {
    throw new Error(`--seed must be a finite number, got ${JSON.stringify(seedRaw)}`)
  }
  const model = get("model")
  const maxTokensDetail = resolveMaxTokensDetail(get("max-tokens"), model, DEFAULT_REWRITE_MAX_TOKENS)
  const gvRaw = get("game-version")
  const gameVersion = gvRaw !== undefined ? parseGameVersion(gvRaw) : undefined
  const roundRaw = get("round")
  const round = roundRaw !== undefined ? Number(roundRaw) : undefined
  if (round !== undefined && (!Number.isSafeInteger(round) || round < 0)) {
    throw new Error(`--round must be a non-negative integer, got ${JSON.stringify(roundRaw)}`)
  }
  return {
    portfolio,
    runDirs,
    out,
    side: sideRaw as 0 | 1,
    tag,
    turns,
    moduleBudget,
    perTurnModules,
    singleConcurrency,
    model,
    maxTokens: maxTokensDetail.value,
    maxTokensSource: maxTokensDetail.source,
    thinkingEffort: get("thinking-effort"),
    temperature,
    seed,
    stream: args.includes("--stream"),
    thinking: !args.includes("--no-thinking"),
    gameVersion,
    noteFile: get("note-file"),
    evolutionV3: args.includes("--evolution-v3"),
    evolutionV4: v4OptInEnabled(args),
    ...(v3Sandbox ? { v3Sandbox: true } : {}),
    ...(v3ProbTool ? { v3ProbTool: true } : {}),
    ...(v3SandboxMaxCalls !== undefined ? { v3SandboxMaxCalls } : {}),
    ...(v3PromptFix ? { v3PromptFix } : {}),
    ...(v3DefaultOpener ? { v3DefaultOpener } : {}),
    ...(promoteIndependent !== undefined ? { promoteIndependent } : {}),
    seedPoolsPath: get("seed-pools"),
    round,
    metricSetPath: get("metric-set"),
    metricIds: parseMetricIds(get("metric-ids")),
    metricReportPath: get("metric-report"),
  }
}

const REWRITE_SYSTEM_TEMPLATE = readFileSync(
  fileURLToPath(new URL("../prompts/rewrite-system.md", import.meta.url)),
  "utf-8",
).replace(/\r\n/g, "\n")

export function buildRewriteSystemPrompt(opts: {
  maxTurns: number
  moduleBudget: number
  perTurnModules: number
}): string {
  const withSpec = substPlaceholder(
    substPlaceholder(REWRITE_SYSTEM_TEMPLATE, "{{PLAN_SCHEMA_SPEC}}", PLAN_SCHEMA_SPEC),
    "{{GAME_RULES}}",
    GAME_RULES,
  )
  const filled = substNumber(
    substNumber(
      substNumber(withSpec, "{{MAX_TURNS}}", opts.maxTurns),
      "{{MODULE_BUDGET}}",
      opts.moduleBudget,
    ),
    "{{PER_TURN_MODULES}}",
    opts.perTurnModules,
  )
  return task9PromptText(filled, false)
}

/**
 * 通用 rewrite 提示词里**与 V3 冲突**的措辞（V3-only 覆盖；旧臂字节不变）。
 *
 * 冲突点：基础模板把 `opp.estimate.*` / `opp.hand.hasCardP.*` 当作 Single 层"可选读数"，
 * 甚至在 `chooseActive` 那一项里点名它们。V3 的机械判据（`portfolioCrossLayerIssues` 的
 * `single-first-move-hidden-information`）**禁止**用这些字段做开局条件——不覆盖的话，提示词
 * 会持续把模型推向一个必被拒绝的形态。
 *
 * 只改这两句：规则 `when` 里用 `opp.estimate.*` 做防守估计**仍然允许**（那是既有能力，
 * 与"开局条件不得藏在估计里"是两件事），所以第三处（defense calibration 那句）保持原样。
 */
const V3_REWRITE_PROMPT_OVERRIDES: ReadonlyArray<{ from: string; to: string }> = [
  {
    from: "`opp.estimate.*` / `opponent.characters.*` reads, and priority overrides",
    to: "`opponent.characters.*` / public-board reads for the opening axis (**not** `opp.hand.*` / `opp.estimate.*` — V3 rejects an opener whose condition rests on them), and priority overrides",
  },
  {
    from: "`when` may reference opponent `defId`s via `opp.estimate.*` / `opp.hand.hasCardP.*` / `opponent.*` in `single:<label>` layers.",
    to: "`when` may reference opponent `defId`s via `opponent.*` in `single:<label>` layers. `opp.estimate.*` / `opp.hand.*` are estimate-class reads: they may inform a defensive rule's `when`, but they must **not** condition a Single `opening.chooseActive` entry — an opening condition has to rest on our own hand or public opponent state.",
  },
]

/** 应用 V3-only 的提示词覆盖（纯字符串替换；命中数由测试钉住，锚点漂移即红） */
function applyV3PromptOverrides(template: string): string {
  let out = template
  for (const { from, to } of V3_REWRITE_PROMPT_OVERRIDES) out = out.split(from).join(to)
  return out
}

/** 覆盖锚点是否仍逐字节存在于基础模板（测试用的漂移诊断） */
export function v3PromptOverrideDrift(): readonly string[] {
  return V3_REWRITE_PROMPT_OVERRIDES.filter(({ from }) => !REWRITE_SYSTEM_TEMPLATE.includes(from)).map(({ from }) => from)
}

const REWRITE_SYSTEM_V3_APPENDIX = readFileSync(
  fileURLToPath(new URL("../prompts/rewrite-system-v3.md", import.meta.url)),
  "utf-8",
).replace(/\r\n/g, "\n").trim()

/**
 * V3 慢环的系统提示词：与旧臂**同一份模板**，只换三件事——
 * ① `{{PLAN_SCHEMA_SPEC}}` 用 **v2 形态**（`planSchemaSpec("on","v2","off")`，含 GamePlanV2
 *   意图层 spec；旧臂用 v1 形态 ⇒ 旧臂字节零变化）；
 * ② 预算数值占位同口径替换；
 * ③ 末尾追加 V3 契约段（`prompts/rewrite-system-v3.md`：原生 V2 形态、开局轴反事实、
 *   跨层契约/有效首发、E_r 证据纪律、失败无可采纳产物）。
 */
export function buildRewriteSystemPromptV3(opts: {
  maxTurns: number
  moduleBudget: number
  perTurnModules: number
  /**
   * `--evolution-v4`（V4 独立 opt-in）：末尾再追加 `prompts/v4-rewrite-stages.md`
   * （阶段网契约四条 + 意图局部修补口径）。缺省 false ⇒ 与改动前逐字节相同。
   */
  evolutionV4?: boolean
  v3PromptFix?: boolean
  v3DefaultOpener?: boolean
  independentSingle?: boolean
  /** Opt-in deck-neutral task-9 wording; legacy false preserves frozen prompt bytes. */
  telemetryPrompt?: boolean
}): string {
  const withSpec = substPlaceholder(
    substPlaceholder(
      applyV3PromptOverrides(REWRITE_SYSTEM_TEMPLATE),
      "{{PLAN_SCHEMA_SPEC}}",
      planSchemaSpec("on", "v2", "off"),
    ),
    "{{GAME_RULES}}",
    GAME_RULES,
  )
  const filled = substNumber(
    substNumber(
      substNumber(withSpec, "{{MAX_TURNS}}", opts.maxTurns),
      "{{MODULE_BUDGET}}",
      opts.moduleBudget,
    ),
    "{{PER_TURN_MODULES}}",
    opts.perTurnModules,
  )
  const v3prefix = `${filled}\n\n${REWRITE_SYSTEM_V3_APPENDIX}`
  // V4 只在**末尾追加**一段（不重写 V3 正文）⇒ 缺省 false 时返回同一字符串
  const raw = opts.evolutionV4 === true ? `${v3prefix}\n\n${V4_REWRITE_APPENDIX}` : v3prefix
  const result = opts.v3PromptFix || opts.v3DefaultOpener || opts.independentSingle
    ? applyV3PromptFixes(raw, {
        defaultOpener: opts.v3DefaultOpener === true,
        independentSingle: opts.independentSingle === true,
      })
    : raw
  return task9PromptText(result, opts.telemetryPrompt === true)
}

/**
 * 校验 `RewritePlanResultV1` 载荷。
 *
 * `opts.evolutionV3 === true` 时**额外保留并校验**开局轴字段
 * （`axisKind` / `candidateOpenerDefIds` / `expectedOpeningLedger`）——V3 的 General 阶段靠
 * 它们过 `auditOpeningAxisDiagnosis`。缺省（旧臂）**逐字段剥掉**这三个键：旧臂的载荷形状与
 * 校验行为逐字节不变（此前这里无条件重映射，导致 V3 的三个字段被静默丢弃、
 * 开局轴诊断永远拿不到数据而被拒——2026-12-05 修复）。
 */
export function validateRewritePayload(
  raw: unknown,
  expectedLayer: string,
  opts?: { evolutionV3?: boolean },
): { ok: true; payload: RewritePayloadResult } | { ok: false; issues: string[] } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: ["result must be a JSON object matching RewritePlanResultV1"] }
  }
  const obj = raw as Record<string, unknown>
  const issues: string[] = []
  if (obj.version !== undefined && obj.version !== "RewritePlanResultV1") {
    issues.push(`result.version must be "RewritePlanResultV1", got ${JSON.stringify(obj.version)}`)
  }
  if (obj.targetLayer !== undefined && obj.targetLayer !== expectedLayer) {
    issues.push(`result.targetLayer must be ${JSON.stringify(expectedLayer)}, got ${JSON.stringify(obj.targetLayer)}`)
  }
  if (typeof obj.architectureSummary !== "string" || obj.architectureSummary.trim().length < 20) {
    issues.push("result.architectureSummary must be a non-empty summary (>= 20 chars) of the redesigned strategy")
  }
  const diagRaw = obj.counterfactualDiagnosis
  if (!Array.isArray(diagRaw) || diagRaw.length < 2) {
    issues.push("result.counterfactualDiagnosis must be an array with at least 2 concrete counterfactual diagnosis items")
  } else {
    diagRaw.forEach((item, idx) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        issues.push(`result.counterfactualDiagnosis[${idx}] must be an object`)
        return
      }
      const rec = item as Record<string, unknown>
      for (const field of [
        "evidenceRef",
        "observedAction",
        "counterfactualAction",
        "expectedMechanismShift",
        "structuralChange",
      ] as const) {
        if (typeof rec[field] !== "string" || rec[field].trim().length === 0) {
          issues.push(`result.counterfactualDiagnosis[${idx}].${field} must be a non-empty string`)
        }
      }
      // V3 专属：开局轴字段（只在给了才校验；缺失由 auditOpeningAxisDiagnosis 单独判）
      if (opts?.evolutionV3 === true) {
        if (rec.axisKind !== undefined && rec.axisKind !== "opening" && rec.axisKind !== "decision") {
          issues.push(
            `result.counterfactualDiagnosis[${idx}].axisKind must be "opening" or "decision", got ${JSON.stringify(rec.axisKind)}`,
          )
        }
        if (rec.candidateOpenerDefIds !== undefined) {
          const ids = rec.candidateOpenerDefIds
          if (!Array.isArray(ids) || !ids.every((id) => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) {
            issues.push(
              `result.counterfactualDiagnosis[${idx}].candidateOpenerDefIds must be an array of positive character defIds`,
            )
          }
        }
        if (rec.expectedOpeningLedger !== undefined
          && (typeof rec.expectedOpeningLedger !== "string" || rec.expectedOpeningLedger.trim().length === 0)) {
          issues.push(`result.counterfactualDiagnosis[${idx}].expectedOpeningLedger must be a non-empty string`)
        }
      }
    })
  }
  const rawRevisedPlan = obj.revisedPlan ?? obj.rewrittenPlan
  if (rawRevisedPlan === null || typeof rawRevisedPlan !== "object" || Array.isArray(rawRevisedPlan)) {
    issues.push("result.revisedPlan must be a complete GamePlanV1 object")
  }
  if (issues.length > 0) return { ok: false, issues }

  const payload: RewritePayloadResult = {
    version: "RewritePlanResultV1",
    targetLayer: expectedLayer,
    basePlanId: typeof obj.basePlanId === "string" ? obj.basePlanId : "",
    counterfactualDiagnosis: (obj.counterfactualDiagnosis as CounterfactualDiagnosisItem[]).map((item) => {
      const base = {
        evidenceRef: item.evidenceRef.trim(),
        observedAction: item.observedAction.trim(),
        counterfactualAction: item.counterfactualAction.trim(),
        expectedMechanismShift: item.expectedMechanismShift.trim(),
        structuralChange: item.structuralChange.trim(),
      }
      // 旧臂：只留五个旧字段（与改动前逐字段一致）；V3：额外保留开局轴三字段
      if (opts?.evolutionV3 !== true) return base
      return {
        ...base,
        ...(item.axisKind !== undefined ? { axisKind: item.axisKind } : {}),
        ...(item.candidateOpenerDefIds !== undefined
          ? { candidateOpenerDefIds: [...new Set(item.candidateOpenerDefIds)] }
          : {}),
        ...(item.expectedOpeningLedger !== undefined
          ? { expectedOpeningLedger: item.expectedOpeningLedger.trim() }
          : {}),
      }
    }),
    architectureSummary: (obj.architectureSummary as string).trim(),
    revisedPlan: rawRevisedPlan as Record<string, unknown>,
    ...(obj.predictions !== undefined && typeof obj.predictions === "object" && obj.predictions !== null
      ? { predictions: obj.predictions as RewritePayloadResult["predictions"] }
      : {}),
  }
  return { ok: true, payload }
}

function charsLabelOfDeck(deckCode: string): string {
  try {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(deckCode)
    return decoded.characters.map((c) => DEFAULT_ASSETS_MANAGER.getNameSync(c) ?? String(c)).join("/")
  } catch {
    return deckCode.slice(0, 12)
  }
}

function assetSkillIdsOf(assets: AssetsManager, charDefId: number, gameData: GameData): ReadonlyMap<string, number> {
  const coreSkillIds = (gameData.characters?.get(charDefId)?.skills ?? []).map((s) => s.id)
  try {
    const data = assets.getDataSync(charDefId) as { skills?: Array<{ id?: unknown; name?: unknown }> }
    return skillIdsByCore(coreSkillIds, data.skills ?? [])
  } catch {
    return new Map()
  }
}

async function describeDeckFull(
  code: string,
  assets: AssetsManager,
  gameData: GameData,
  cardFace: CardFaceTable | undefined,
  gameVersion: Version,
): Promise<string> {
  if (gameVersion === "v4.0.0") {
    try {
      const repoAssets = new RepositoryAuthorAssets(gameVersion)
      const { ctx } = repoAssets.deckDetail(code)
      return renderDeckDetail(
        ctx,
        repoAssets.data,
        (charDefId) => {
          const coreSkillIds = (repoAssets.data.characters.get(charDefId)?.skills ?? []).map((s) => s.id)
          try {
            const data = repoAssets.getDataSync(charDefId) as { skills?: Array<{ id?: unknown; name?: unknown }> }
            return skillIdsByCore(coreSkillIds, data.skills ?? [])
          } catch {
            return new Map()
          }
        },
        true,
        repoAssets.table,
      )
    } catch {
      // fall through to assets manager / compact fallback
    }
  }
  try {
    const ctx = await createDeckContext(code, assets)
    return renderDeckDetail(
      ctx,
      gameData,
      (charDefId) => assetSkillIdsOf(assets, charDefId, gameData),
      true,
      cardFace,
    )
  } catch (err) {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(code)
    const charLines = decoded.characters.map((cid) => {
      const cname = DEFAULT_ASSETS_MANAGER.getNameSync(cid) ?? String(cid)
      const skills = (gameData.characters.get(cid)?.skills ?? []).map((s) => `#${s.id} ${DEFAULT_ASSETS_MANAGER.getNameSync(s.id) ?? s.type}`).join(", ")
      return `- ${cname} (${cid}): ${skills || "skills in gameData"}`
    })
    const cardCounts = new Map<number, number>()
    for (const c of decoded.cards) cardCounts.set(c, (cardCounts.get(c) ?? 0) + 1)
    const cardLines = [...cardCounts.entries()].map(
      ([cid, n]) => `- ${DEFAULT_ASSETS_MANAGER.getNameSync(cid) ?? String(cid)} (${cid}) ×${n}`,
    )
    return [
      `(fallback compact deck detail due to asset loader note: ${err instanceof Error ? err.message : String(err)})`,
      "Characters:",
      ...charLines,
      "Cards:",
      ...cardLines,
    ].join("\n")
  }
}

function summarizePlanShape(plan: GamePlanV1): string {
  const globalCount = plan.rules?.length ?? 0
  const phaseSummary = (plan.phases ?? []).map((p) => `${p.phaseId}:${p.rules.length}`).join(", ") || "none"
  const activeOrder = plan.opening?.chooseActive?.map((r) => String(r.characterDefId)).join(" > ") || "default"
  return `planId=${plan.planId}, globalRules=${globalCount}, phases=[${phaseSummary}], chooseActive=[${activeOrder}], mulligan=${plan.opening?.mulligan?.length ?? 0}, reroll=${plan.opening?.reroll?.length ?? 0}, selectCard=${plan.selectCard?.length ?? 0}, fallback=${plan.fallback?.policy ?? "?"}`
}

function summarizeOpening(plan: GamePlanV1): string {
  const act = plan.opening?.chooseActive?.map((r) => String(r.characterDefId)).join(">") || "-"
  return `chooseActive=[${act}] mulligan=${plan.opening?.mulligan?.length ?? 0} reroll=${plan.opening?.reroll?.length ?? 0}`
}

function countWhenPredicates(plan: GamePlanV1): number {
  let count = 0
  const walk = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    const rec = node as Record<string, unknown>
    if (Array.isArray(rec.anyOf)) return walk(rec.anyOf)
    if (Array.isArray(rec.any)) return walk(rec.any)
    if (Array.isArray(rec.all)) return walk(rec.all)
    if (rec.not && typeof rec.not === "object") return walk(rec.not)
    count++
  }
  for (const r of plan.rules ?? []) walk(r.when)
  for (const p of plan.phases ?? []) {
    walk(p.when)
    for (const r of p.rules) walk(r.when)
  }
  return count
}

function computeReplayDiff(
  baseReplay: PlanReplayResult,
  nextReplay: PlanReplayResult,
  basePlan: GamePlanV1,
  nextPlan: GamePlanV1,
): RewriteReplayDiff {
  const totalPoints = Math.min(baseReplay.pointKeys.length, nextReplay.pointKeys.length)
  let changedPoints = 0
  for (let i = 0; i < totalPoints; i++) {
    if (baseReplay.pointKeys[i] !== nextReplay.pointKeys[i]) changedPoints++
  }
  const oBase = summarizeOpening(basePlan)
  const oNext = summarizeOpening(nextPlan)
  const openingSummary = oBase === oNext ? `opening unchanged (${oNext})` : `opening shifted: ${oBase} -> ${oNext}`
  return {
    totalPoints,
    changedPoints,
    changeRate: totalPoints > 0 ? changedPoints / totalPoints : 0,
    baseFallbackRate: baseReplay.fallbackRate,
    nextFallbackRate: nextReplay.fallbackRate,
    openingSummary,
  }
}

function formatGroupBattleStatsBlock(g: RewriteRunGroup, includeHeader: boolean): string {
  const s = g.summary
  const n = typeof s.games === "number" ? s.games : 0
  const wins = typeof s.wins === "number" ? s.wins : 0
  const losses = typeof s.losses === "number" ? s.losses : 0
  const draws = typeof s.draws === "number" ? s.draws : 0
  const winRate = typeof s.winRate === "number" ? `${(s.winRate * 100).toFixed(1)}%` : "n/a"
  const avgRounds = typeof s.avgRounds === "number" ? s.avgRounds.toFixed(2) : "n/a"
  const avgCoverage = typeof s.avgCoverage === "number" ? `${(s.avgCoverage * 100).toFixed(1)}%` : "n/a"
  const fallbackRate = typeof s.fallbackRate === "number" ? `${(s.fallbackRate * 100).toFixed(1)}%` : "n/a"
  const thenMiss = s.perRuleThenMiss as Record<string, number> | undefined
  const split = splitThenMiss(
    thenMiss,
    s.perRuleThenMissAvailability as Record<string, number> | undefined,
    s.perRuleThenMissPreviewFiltered as Record<string, number> | undefined,
    undefined,
  )
  const lines: string[] = []
  if (includeHeader) {
    lines.push(`### Opponent group ${g.label} (${g.opponentLabel}${g.singleLabel ? `, single:${g.singleLabel}` : ""})`)
  }
  lines.push(
    `Sample N=${n} games | WinRate=${winRate} (${wins}W/${losses}L/${draws}D) | AvgRounds=${avgRounds} | Coverage=${avgCoverage} | FallbackRate=${fallbackRate}`,
    formatReflectPerMethodLine({
      perMethod: s.perMethod as Record<string, { total: number; ruleMatched: number; fallback: number }> | undefined,
      selectCardDecisions: s.selectCardDecisions as number | undefined,
    }),
    `Rule-hit heatmap: ${JSON.stringify(s.perRuleHits ?? {})}`,
    `thenMiss splits: availability(benign)=${split.availabilityTotal}, previewFiltered(benign)=${split.previewFilteredTotal}, constraint(real defect)=${JSON.stringify(split.constraintByRule)}`,
    `Per game: ${JSON.stringify(s.perGame ?? [])}`,
  )
  return lines.join("\n")
}

async function runPoolConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
}

function finalizeRewrittenPlan(input: {
  rawPlan: Record<string, unknown>
  basePlan: GamePlanV1
  predictions?: RewritePayloadResult["predictions"]
  validCtx: PlanValidationContext
  gameVersion: Version
  args: RewriteArgs
}): { plan: GamePlanV1; dropped: string[] } {
  const cloned = normalizePlanNumericFields(structuredClone(input.rawPlan) as unknown as GamePlanV1)
  cloned.version = "GamePlanV1"
  cloned.author = REWRITE_AUTHOR_NAME
  cloned.createdAt = new Date().toISOString()
  cloned.context = { ...input.basePlan.context, gameVersion: input.gameVersion }
  if (input.predictions) {
    cloned.predictions = {
      ...input.basePlan.predictions,
      winRateEstimate:
        typeof input.predictions.winRateEstimate === "number"
          ? input.predictions.winRateEstimate
          : input.basePlan.predictions?.winRateEstimate ?? 0.5,
      expectedRounds:
        typeof input.predictions.expectedRounds === "number"
          ? input.predictions.expectedRounds
          : input.basePlan.predictions?.expectedRounds ?? 6,
      confidence:
        typeof input.predictions.confidence === "number" && Number.isFinite(input.predictions.confidence)
          ? Math.max(0, Math.min(1, input.predictions.confidence))
          : input.basePlan.predictions?.confidence ?? 0.5,
      keyThreats: Array.isArray(input.predictions.keyThreats)
        ? input.predictions.keyThreats.map(String)
        : input.basePlan.predictions?.keyThreats ?? [],
    }
  } else if (!cloned.predictions) {
    cloned.predictions = input.basePlan.predictions
  }
  const repaired = autoRepairPlan(cloned, input.validCtx)
  repaired.plan.sampling = planSamplingMetaOf({
    temperature: input.args.temperature,
    ...(input.args.seed !== undefined ? { seed: input.args.seed } : {}),
    maxTokens: input.args.maxTokens,
    maxTokensSource: input.args.maxTokensSource,
    thinkingEffort: input.args.thinkingEffort,
    stream: input.args.stream,
    model: input.args.model ?? process.env.OPENAI_MODEL,
  })
  applyReflectLineage(repaired.plan, { publishedPlan: input.basePlan })
  return repaired
}

function buildValidCtx(plan: GamePlanV1, data?: GameData): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
  const opp = plan.context.opponent
  const opponentDeck =
    opp.kind === "mirror"
      ? deck
      : opp.kind === "known_deck"
        ? DEFAULT_ASSETS_MANAGER.decode(opp.deckCode)
        : undefined
  return { deck, opponentDeck, ...(data !== undefined ? { data } : {}) }
}

export interface PortfolioRewriteDeps {
  responder?: AgentLoopOptions<RewriteCandidate>["responder"]
}

export interface PortfolioRewriteLayerSummary {
  layer: string
  oldPlanId: string
  newPlanId: string
  salvaged: boolean
  oldRules: number
  newRules: number
  oldPhases: number
  newPhases: number
  oldWhenPreds: number
  newWhenPreds: number
  diagnosisCount: number
  turns: number
  tokens: HarnessStats["tokens"]
  replayDiff: RewriteReplayDiff | null
}

export interface PortfolioRewriteSummary {
  generatedAt: string
  portfolioIn: string
  outDir: string
  tag: string
  gameVersion: Version
  basePortfolioId: string
  layers: PortfolioRewriteLayerSummary[]
  manifestPath: string
}

export async function runPortfolioRewrite(
  args: RewriteArgs,
  deps: PortfolioRewriteDeps = {},
): Promise<PortfolioRewriteSummary> {
  const loaded = await loadPortfolioWithValidation(args.portfolio)
  const portfolio: ResolvedPortfolio = loaded.portfolio
  const gameVersion: Version = args.gameVersion ?? portfolio.commonGameVersion ?? resolveDeclaredPlanVersion(portfolio.general)
  const gd = getData(gameVersion)
  const assets = assetsManagerForVersion(gameVersion)
  const moduleAssets: AssetsManager | RepositoryAuthorAssets =
    process.env.GI_TCG_AUTHOR_ASSETS === "repository" && gameVersion === "v4.0.0"
      ? new RepositoryAuthorAssets(gameVersion)
      : assets
  let cardFace: CardFaceTable | undefined
  try {
    cardFace = buildCardFaceTable({ gameVersion })
  } catch {
    cardFace = undefined
  }
  const ownDeckCode = portfolio.general.context.deckCode
  const ownDeckDecoded = DEFAULT_ASSETS_MANAGER.decode(ownDeckCode)
  const lintCtx: PlanLintContext = {
    ...(cardFace !== undefined ? { cardFace } : {}),
    deck: ownDeckDecoded,
    cardKindOf: (defId: number) => gd.entities.get(defId)?.type ?? null,
  }

  const groups: RewriteRunGroup[] = []
  for (const dir of args.runDirs) {
    const hygiene = await checkEvidenceHygiene(dir, "engine-only")
    if (hygiene.kind === "leak") {
      throw new Error(`--run-dir ${dir} contains oracle eval artifacts (${hygiene.artifacts.length}), forbidden in engine-only rewrite`)
    }
    const planPath = join(dir, `plan.side${args.side}.json`)
    const summaryName = args.side === 0 ? "summary.json" : "summary.side1.json"
    const summaryPath = join(dir, summaryName)
    const gPlan = JSON.parse(await readFile(planPath, "utf-8")) as GamePlanV1
    const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as Record<string, unknown>
    const singleLabel = await resolveGroupSingleLabel(dir, args.side, portfolio)
    const singleEntry = singleLabel ? portfolio.singles.find((s) => s.label === singleLabel) : undefined
    const oppLabel = singleEntry
      ? `single:${singleEntry.label} (${charsLabelOfDeck(singleEntry.opponentDeckCode)})`
      : "opponent"
    groups.push({
      dir,
      label: basename(dir),
      plan: gPlan,
      summary,
      singleLabel,
      opponentLabel: oppLabel,
    })
  }

  const noteText = args.noteFile ? (await readFile(args.noteFile, "utf-8")).trim() : ""
  const systemPrompt = buildRewriteSystemPrompt({
    maxTurns: args.turns,
    moduleBudget: args.moduleBudget,
    perTurnModules: args.perTurnModules,
  })

  // Render full card faces for own deck and every opponent deck in the portfolio
  const ownDeckDetail = await describeDeckFull(ownDeckCode, assets, gd, cardFace, gameVersion)
  const oppDetailByLabel = new Map<string, string>()
  for (const s of portfolio.singles) {
    oppDetailByLabel.set(s.label, await describeDeckFull(s.opponentDeckCode, assets, gd, cardFace, gameVersion))
  }

  // Extract battle evidence & compact digests per group
  const evidences = await Promise.all(
    groups.map((g) =>
      extractDecisionEvidence(g.dir, args.side, {
        evidence: "engine-only",
        label: groups.length > 1 ? g.label : undefined,
      }),
    ),
  )
  const digestBudget = Math.max(70, Math.floor(320 / Math.max(1, groups.length)))
  const digests = await Promise.all(
    groups.map((g) =>
      extractFullDigest(g.dir, args.side, {
        evidence: "engine-only",
        label: groups.length > 1 ? g.label : undefined,
        maxLines: digestBudget,
      }),
    ),
  )

  const formatEvidenceForGroups = (groupIndices: readonly number[]): string => {
    const parts: string[] = []
    for (const idx of groupIndices) {
      const g = groups[idx]!
      const ev = evidences[idx]!
      const dg = digests[idx]!
      const hdr = groups.length > 1 ? ` (${g.label})` : ""
      if (ev.fallbackLines.length > 0) {
        parts.push(`## Fallback positions${hdr}\n${ev.fallbackLines.slice(0, 12).map((l) => `- ${l}`).join("\n")}`)
      }
      if (ev.threatLines.length > 0) {
        parts.push(`## Lethal / burst threat points${hdr}\n${ev.threatLines.slice(0, 12).map((l) => `- ${l}`).join("\n")}`)
      }
      if (dg.lines.length > 0) {
        parts.push(`## Compact decision-point digest${hdr} (${dg.totalPoints} action pts)\n${dg.lines.join("\n")}`)
      }
    }
    return parts.join("\n\n")
  }

  const runModuleResolver = (targetGroups: readonly RewriteRunGroup[], currentPlanFn: () => GamePlanV1, basePlan: GamePlanV1, currentPortfolioFn?: () => ResolvedPortfolio) =>
    createModuleResolver("reflect", {
      runDir: targetGroups[0]!.dir,
      runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
      side: args.side,
      evidence: "engine-only",
      assets: moduleAssets,
      ownDeckCodes: [ownDeckCode],
      ...(currentPortfolioFn !== undefined ? { portfolio: currentPortfolioFn() } : { portfolio }),
      currentPlan: currentPlanFn,
      basePlan,
      loadCorpus: () =>
        targetGroups.length === 1
          ? loadReplayCorpus(targetGroups[0]!.dir, args.side, { evidence: "engine-only" })
          : loadMergedCorpus({
              runDir: targetGroups[0]!.dir,
              runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
              side: args.side,
              evidence: "engine-only",
              assets: moduleAssets,
              ownDeckCodes: [ownDeckCode],
            }),
      gameData: gd,
      cardFace,
    })

  await mkdir(args.out, { recursive: true })
  const allIndices = groups.map((_, i) => i)

  const makeRewriteCheck = (opts: {
    targetLayer: string
    basePlan: GamePlanV1
    validCtx: PlanValidationContext
    ensureCorpus: () => Promise<ReplayCorpus>
    computeReplays: (candidate: GamePlanV1, corpus: ReplayCorpus) => { baseReplay: PlanReplayResult; nextReplay: PlanReplayResult }
    onValid: (plan: GamePlanV1) => void
  }): AgentLoopOptions<RewriteCandidate>["check"] => async (action, rawPayload) => {
    const checked = validateRewritePayload(rawPayload, opts.targetLayer)
    if (!checked.ok) return { ok: false, issues: checked.issues }
    const { payload } = checked
    const finalized = finalizeRewrittenPlan({
      rawPlan: payload.revisedPlan,
      basePlan: opts.basePlan,
      predictions: payload.predictions,
      validCtx: opts.validCtx,
      gameVersion,
      args,
    })
    const validation = validateGamePlan(finalized.plan, opts.validCtx, {
      sequenceFields: true,
      optionSequences: false,
    })
    if (!validation.ok) {
      return { ok: false, issues: validation.issues.map((i) => `${i.path}: ${i.message}`) }
    }
    const lint = lintPlan(finalized.plan, lintCtx, {
      repetition: false,
      discardBurnAdvisory: false,
    })
    if (action === "final") {
      const quality = assessArtifactQuality({ plan: finalized.plan, terminatedBy: "final", scopeComplete: true })
      if (!quality.admissible) {
        return { ok: false, issues: quality.issues, lintFindings: lint }
      }
    }
    let replayDiff: RewriteReplayDiff | null = null
    try {
      const corpus = await opts.ensureCorpus()
      if (corpus.points.length > 0) {
        const { baseReplay, nextReplay } = opts.computeReplays(finalized.plan, corpus)
        replayDiff = computeReplayDiff(baseReplay, nextReplay, opts.basePlan, finalized.plan)
      }
    } catch {
      replayDiff = null
    }
    opts.onValid(finalized.plan)
    const warnings = lint.map((f) => `${f.path}: ${f.message}`)
    const diffText = replayDiff
      ? ` | static replay action-change ${replayDiff.changedPoints}/${replayDiff.totalPoints} (${(replayDiff.changeRate * 100).toFixed(1)}%), fallback ${(replayDiff.baseFallbackRate * 100).toFixed(1)}%->${(replayDiff.nextFallbackRate * 100).toFixed(1)}%, ${replayDiff.openingSummary}`
      : ""
    return {
      ok: true,
      issues: [],
      lintFindings: lint,
      result: { payload, plan: finalized.plan, warnings, replayDiff },
      statsNote: `${opts.targetLayer} rewritten (${summarizePlanShape(finalized.plan)})${diffText}${warnings.length > 0 ? `; advisory lint=${warnings.slice(0, 4).join("; ")}` : ""}`,
    }
  }

  // ── Stage A: Rewrite General ────────────────────────────────────────────────
  let mergedCorpusPromise: Promise<ReplayCorpus> | null = null
  const ensureMergedCorpus = () =>
    (mergedCorpusPromise ??= loadMergedCorpus({
      runDir: groups[0]!.dir,
      runDirs: groups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
      side: args.side,
      evidence: "engine-only",
      assets,
      ownDeckCodes: [ownDeckCode],
    }))

  const generalUserSections: string[] = [
    `# Target layer: general (unknown_deck; shared core across all opponents)`,
    `# Historical General plan (planId=${portfolio.general.planId})\n\n\`\`\`json\n${JSON.stringify(portfolio.general)}\n\`\`\``,
    `# Historical Single layers summary\n\n${portfolio.singles.map((s) => `- single:${s.label} (${charsLabelOfDeck(s.opponentDeckCode)}): ${summarizePlanShape(s.plan)}`).join("\n")}`,
    `# Own deck full card details (${ownDeckCode}; ${charsLabelOfDeck(ownDeckCode)})\n\n${ownDeckDetail}`,
    `# Opponent decks in portfolio\n\n${portfolio.singles.map((s) => `## Opponent single:${s.label} (${s.opponentDeckCode}; ${charsLabelOfDeck(s.opponentDeckCode)})\n\n${oppDetailByLabel.get(s.label) ?? ""}`).join("\n\n")}`,
    `# Battle stats (authoritative; engine-only)\n\n${groups.map((g) => formatGroupBattleStatsBlock(g, true)).join("\n\n")}`,
    `# Decision-point evidence\n\n${formatEvidenceForGroups(allIndices)}`,
    ...(noteText !== "" ? [`# Extra guidance (--note-file)\n\n${noteText}`] : []),
    `Output JSON only according to the Interactive Harness Protocol ({"action": "request_modules" | "draft" | "final", ...}). Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"unknown_deck"}.`,
  ]
  const generalUserPrompt = generalUserSections.join("\n\n")
  await writeFile(join(args.out, "rewrite.general.prompt.txt"), formatPromptSidecar(systemPrompt, generalUserPrompt), "utf-8")

  const generalValidCtx = buildValidCtx(portfolio.general, gd)
  let currentGeneralPreview: GamePlanV1 = portfolio.general
  const generalResolve = runModuleResolver(groups, () => currentGeneralPreview, portfolio.general)

  const defaultGeneralModules: ServedModule[] = await generalResolve([{ kind: "fallback_report" }])
  const generalInitialUser = `${generalUserPrompt}\n\n# Default module: fallback_report\n\n${defaultGeneralModules.map((m) => m.content).join("\n\n")}`

  const generalOutcome = await runAgentLoop<RewriteCandidate>({
    label: "reflect",
    system: systemPrompt,
    initialUser: generalInitialUser,
    maxTurns: args.turns,
    showTurnBudget: true,
    disallowFinalTurnModuleRequests: true,
    moduleBudget: args.moduleBudget,
    perTurnModuleLimit: args.perTurnModules,
    llm: {
      model: args.model ?? process.env.OPENAI_MODEL,
      maxTokens: args.maxTokens,
      reasoningEffort: args.thinkingEffort,
      temperature: args.temperature,
      seed: args.seed,
      thinking: args.thinking,
      stream: args.stream,
    },
    resolveModules: generalResolve,
    responder: deps.responder,
    check: makeRewriteCheck({
      targetLayer: "general",
      basePlan: portfolio.general,
      validCtx: generalValidCtx,
      ensureCorpus: ensureMergedCorpus,
      computeReplays: (candidate, corpus) => ({
        baseReplay: replayPlan(portfolio.general, corpus, gd),
        nextReplay: replayPlan(candidate, corpus, gd),
      }),
      onValid: (plan) => {
        currentGeneralPreview = plan
      },
    }),
  })

  await writeHarnessSidecars(args.out, generalOutcome, { base: join(args.out, "rewrite.general") })
  if (!generalOutcome.result || generalOutcome.stats.terminatedBy === "failed") {
    throw new Error(`rewrite:general failed (${generalOutcome.stats.error ?? generalOutcome.stats.terminatedBy})`)
  }
  const generalSalvaged = generalOutcome.stats.terminatedBy === "turn_cap_draft"
  const rewrittenGeneral = generalSalvaged
    ? markSalvagePlan(generalOutcome.result.plan)
    : generalOutcome.result.plan

  await writeFile(
    join(args.out, "rewrite.general.result.json"),
    `${JSON.stringify({
      targetLayer: "general",
      basePlanId: portfolio.general.planId,
      newPlanId: rewrittenGeneral.planId,
      salvaged: generalSalvaged,
      counterfactualDiagnosis: generalOutcome.result.payload.counterfactualDiagnosis,
      architectureSummary: generalOutcome.result.payload.architectureSummary,
      replayDiff: generalOutcome.result.replayDiff,
      warnings: generalOutcome.result.warnings,
    }, null, 2)}\n`,
    "utf-8",
  )

  // ── Stage B: Rewrite each Single layer conditioned on rewrittenGeneral ──────
  const rewrittenSingles: Array<{
    label: string
    opponentDeckCode: string
    plan: GamePlanV1
    summary: PortfolioRewriteLayerSummary
  }> = []

  await runPoolConcurrent(portfolio.singles, args.singleConcurrency, async (single) => {
    const matchedIndices = groups
      .map((g, i) => (g.singleLabel === single.label ? i : -1))
      .filter((i) => i >= 0)
    const targetIndices = matchedIndices.length > 0 ? matchedIndices : allIndices
    const targetGroups = targetIndices.map((i) => groups[i]!)
    const targetLayerName = `single:${single.label}`

    const oppDetail = oppDetailByLabel.get(single.label) ?? ""
    const singleUserSections: string[] = [
      `# Target layer: ${targetLayerName} (known_deck=${single.opponentDeckCode}; ${charsLabelOfDeck(single.opponentDeckCode)})`,
      `# Newly rewritten General plan (already finalized; engine checks ${targetLayerName} first and falls through to General)\n\n\`\`\`json\n${JSON.stringify(rewrittenGeneral)}\n\`\`\``,
      `# Historical ${targetLayerName} plan (planId=${single.plan.planId})\n\n\`\`\`json\n${JSON.stringify(single.plan)}\n\`\`\``,
      `# Own deck full card details (${ownDeckCode}; ${charsLabelOfDeck(ownDeckCode)})\n\n${ownDeckDetail}`,
      `# Target opponent deck details (${single.opponentDeckCode}; ${charsLabelOfDeck(single.opponentDeckCode)})\n\n${oppDetail}`,
      `# Battle stats vs this opponent${matchedIndices.length === 0 ? " (fallback to all groups — no exact single group matched)" : ""}\n\n${targetGroups.map((g) => formatGroupBattleStatsBlock(g, targetGroups.length > 1)).join("\n\n")}`,
      `# Decision-point evidence\n\n${formatEvidenceForGroups(targetIndices)}`,
      ...(noteText !== "" ? [`# Extra guidance (--note-file)\n\n${noteText}`] : []),
      `Output JSON only according to the Interactive Harness Protocol ({"action": "request_modules" | "draft" | "final", ...}). Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"known_deck","deckCode":"${single.opponentDeckCode}"}. Focus ${targetLayerName} on matchup-specific adaptations that complement the newly rewritten General plan above.`,
    ]
    const singleUserPrompt = singleUserSections.join("\n\n")
    await writeFile(
      join(args.out, `rewrite.single.${single.label}.prompt.txt`),
      formatPromptSidecar(systemPrompt, singleUserPrompt),
      "utf-8",
    )

    let singleCorpusPromise: Promise<ReplayCorpus> | null = null
    const ensureSingleCorpus = () =>
      (singleCorpusPromise ??= targetGroups.length === 1
        ? loadReplayCorpus(targetGroups[0]!.dir, args.side, { evidence: "engine-only" })
        : loadMergedCorpus({
            runDir: targetGroups[0]!.dir,
            runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
            side: args.side,
            evidence: "engine-only",
            assets: moduleAssets,
            ownDeckCodes: [ownDeckCode],
          }))

    const singleValidCtx = buildValidCtx(single.plan, gd)
    let currentSinglePreview: GamePlanV1 = single.plan
    const singleIdx = portfolio.singles.findIndex((s) => s.label === single.label)
    const singleResolve = runModuleResolver(
      targetGroups,
      () => currentSinglePreview,
      single.plan,
      () => ({
        ...portfolio,
        general: rewrittenGeneral,
        generalId: rewrittenGeneral.planId,
      }),
    )

    const singleSeed = args.seed !== undefined ? args.seed + (singleIdx + 1) * 1000 : undefined
    const singleOutcome = await runAgentLoop<RewriteCandidate>({
      label: "reflect",
      system: systemPrompt,
      initialUser: singleUserPrompt,
      maxTurns: args.turns,
      showTurnBudget: true,
      disallowFinalTurnModuleRequests: true,
      moduleBudget: args.moduleBudget,
      perTurnModuleLimit: args.perTurnModules,
      llm: {
        model: args.model ?? process.env.OPENAI_MODEL,
        maxTokens: args.maxTokens,
        reasoningEffort: args.thinkingEffort,
        temperature: args.temperature,
        seed: singleSeed,
        thinking: args.thinking,
        stream: args.stream,
      },
      resolveModules: singleResolve,
      responder: deps.responder,
      check: makeRewriteCheck({
        targetLayer: targetLayerName,
        basePlan: single.plan,
        validCtx: singleValidCtx,
        ensureCorpus: ensureSingleCorpus,
        computeReplays: (candidate, corpus) => ({
          baseReplay: replayChainPlan(
            { general: portfolio.general, single: { label: single.label, plan: single.plan }, layered: true },
            corpus,
            gd,
          ),
          nextReplay: replayChainPlan(
            { general: rewrittenGeneral, single: { label: single.label, plan: candidate }, layered: true },
            corpus,
            gd,
          ),
        }),
        onValid: (plan) => {
          currentSinglePreview = plan
        },
      }),
    })

    await writeHarnessSidecars(args.out, singleOutcome, {
      base: join(args.out, `rewrite.single.${single.label}`),
    })
    if (!singleOutcome.result || singleOutcome.stats.terminatedBy === "failed") {
      throw new Error(`rewrite:${targetLayerName} failed (${singleOutcome.stats.error ?? singleOutcome.stats.terminatedBy})`)
    }
    const salvaged = singleOutcome.stats.terminatedBy === "turn_cap_draft"
    const rewrittenSingle = salvaged ? markSalvagePlan(singleOutcome.result.plan) : singleOutcome.result.plan

    await writeFile(
      join(args.out, `rewrite.single.${single.label}.result.json`),
      `${JSON.stringify({
        targetLayer: targetLayerName,
        basePlanId: single.plan.planId,
        newPlanId: rewrittenSingle.planId,
        salvaged,
        counterfactualDiagnosis: singleOutcome.result.payload.counterfactualDiagnosis,
        architectureSummary: singleOutcome.result.payload.architectureSummary,
        replayDiff: singleOutcome.result.replayDiff,
        warnings: singleOutcome.result.warnings,
      }, null, 2)}\n`,
      "utf-8",
    )

    const countRulesOf = (p: GamePlanV1) => (p.rules?.length ?? 0) + (p.phases ?? []).reduce((s, ph) => s + ph.rules.length, 0)
    rewrittenSingles.push({
      label: single.label,
      opponentDeckCode: single.opponentDeckCode,
      plan: rewrittenSingle,
      summary: {
        layer: targetLayerName,
        oldPlanId: single.plan.planId,
        newPlanId: rewrittenSingle.planId,
        salvaged,
        oldRules: countRulesOf(single.plan),
        newRules: countRulesOf(rewrittenSingle),
        oldPhases: single.plan.phases?.length ?? 0,
        newPhases: rewrittenSingle.phases?.length ?? 0,
        oldWhenPreds: countWhenPredicates(single.plan),
        newWhenPreds: countWhenPredicates(rewrittenSingle),
        diagnosisCount: singleOutcome.result.payload.counterfactualDiagnosis.length,
        turns: singleOutcome.stats.turns,
        tokens: singleOutcome.stats.tokens,
        replayDiff: singleOutcome.result.replayDiff,
      },
    })
  })

  // Keep manifest single order identical to input portfolio
  rewrittenSingles.sort(
    (a, b) =>
      portfolio.singles.findIndex((s) => s.label === a.label) -
      portfolio.singles.findIndex((s) => s.label === b.label),
  )

  const working: WorkingPortfolio = {
    general: rewrittenGeneral,
    singles: rewrittenSingles.map((s) => ({
      label: s.label,
      opponentDeckCode: s.opponentDeckCode,
      plan: s.plan,
    })),
  }

  const paths = portfolioPlanPaths({
    outDir: args.out,
    tag: args.tag,
    singleLabels: working.singles.map((s) => s.label),
  })
  await mkdir(dirname(paths.general.abs), { recursive: true })
  await writeFile(paths.general.abs, `${JSON.stringify(working.general, null, 2)}\n`, "utf-8")
  for (const s of paths.singles) {
    const singlePlan = working.singles.find((x) => x.label === s.label)!.plan
    await mkdir(dirname(s.abs), { recursive: true })
    await writeFile(s.abs, `${JSON.stringify(singlePlan, null, 2)}\n`, "utf-8")
  }
  await writePortfolioManifest({
    outDir: args.out,
    tag: args.tag,
    working,
  })
  const tagManifestPath = join(args.out, `portfolio.${args.tag}.json`)
  await loadPortfolioWithValidation(tagManifestPath)

  const countRules = (p: GamePlanV1) => (p.rules?.length ?? 0) + (p.phases ?? []).reduce((s, ph) => s + ph.rules.length, 0)
  const generalLayerSummary: PortfolioRewriteLayerSummary = {
    layer: "general",
    oldPlanId: portfolio.general.planId,
    newPlanId: rewrittenGeneral.planId,
    salvaged: generalSalvaged,
    oldRules: countRules(portfolio.general),
    newRules: countRules(rewrittenGeneral),
    oldPhases: portfolio.general.phases?.length ?? 0,
    newPhases: rewrittenGeneral.phases?.length ?? 0,
    oldWhenPreds: countWhenPredicates(portfolio.general),
    newWhenPreds: countWhenPredicates(rewrittenGeneral),
    diagnosisCount: generalOutcome.result.payload.counterfactualDiagnosis.length,
    turns: generalOutcome.stats.turns,
    tokens: generalOutcome.stats.tokens,
    replayDiff: generalOutcome.result.replayDiff,
  }

  const summary: PortfolioRewriteSummary = {
    generatedAt: new Date().toISOString(),
    portfolioIn: resolve(args.portfolio),
    outDir: resolve(args.out),
    tag: args.tag,
    gameVersion,
    basePortfolioId: portfolio.portfolioId,
    layers: [generalLayerSummary, ...rewrittenSingles.map((s) => s.summary)],
    manifestPath: tagManifestPath,
  }
  await writeFile(join(args.out, "rewrite.summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf-8")
  console.log(
    `OK: plan:rewrite landed ${tagManifestPath} (general=${rewrittenGeneral.planId}, singles=${rewrittenSingles.map((s) => `${s.label}:${s.plan.planId}`).join(",")})`,
  )
  return summary
}

// ── V3 慢环（原生 V2；`--evolution-v3`）──────────────────────────────────────
//
// 与旧 V1 臂并列的第二个编排：同样的两阶段（General → 并行 Singles），差别在
// ① 原生 V2 定稿（保 version=GamePlanV2、禁 script）；② General 阶段强制开局轴/首发反事实；
// ③ 单层受跨层契约约束（有效首发 + insertBefore 锚点必须落在已定稿 General）；
// ④ 证据面只吃 `loadV3EvolutionEvidence` 的统一产出（不手抄装配）；
// ⑤ 失败只留诊断、可采纳产物为零（plans/ 与 portfolio manifest 只在全绿后写）。

export interface V3RewriteSummary extends PortfolioRewriteSummary {
  evolutionV3: true
  round: number
  metricSetId: string
  metricIds: readonly string[]
  poolId: string | null
  reportCheck: { ok: boolean; diffs: readonly string[] } | null
  records: number
  slices: number
  contract: { general: readonly string[]; singles: Record<string, readonly string[]> }
}

/**
 * V3 慢环编排。**旧臂（`runPortfolioRewrite`）一行未改**：本函数只在 `--evolution-v3` 时进入。
 *
 * 失败语义：`--out` 已在开始时被 `reserveV3Output` 预留（已存在即拒），失败路径只写
 * `rewrite.v3.failed.json` 与已写下的 prompt/result 诊断，**不写** `plans/` 与
 * `portfolio.<tag>.json` —— orchestrator 没有可装载的半成品。
 */
export async function runPortfolioRewriteV3(
  args: RewriteArgs,
  deps: PortfolioRewriteDeps = {},
): Promise<V3RewriteSummary> {
  const flagErrors = v3RewriteFlagErrors({
    portfolio: args.portfolio,
    runDirs: args.runDirs,
    out: args.out,
    seedPoolsPath: args.seedPoolsPath,
    round: args.round,
    metricSetPath: args.metricSetPath,
    metricIds: args.metricIds,
    metricReportPath: args.metricReportPath,
    noteFile: args.noteFile,
  })
  if (flagErrors.length > 0) {
    throw new Error(`--evolution-v3 参数面不通过：\n${flagErrors.map((e) => `  - ${e}`).join("\n")}`)
  }
  // 独立新输出目录：已存在（**包括空目录**）即拒，与 batch-runner / author / reflect 同判据
  await reserveV3RewriteOutDir(args.out)

  const names = v3RewriteArtifactNames()
  const round = args.round as number
  const metricSetPath = args.metricSetPath as string
  const metricIds = (args.metricIds ?? []) as readonly string[]

  const NL = String.fromCharCode(10)
  let stage = "init"
  let poolId: string | null = null
  let metricSetId: string | undefined
  try {
    const loadedPortfolio = await loadPortfolioWithValidation(args.portfolio)
    const portfolio: ResolvedPortfolio = loadedPortfolio.portfolio
    const gameVersion: Version = args.gameVersion ?? portfolio.commonGameVersion ?? resolveDeclaredPlanVersion(portfolio.general)
    const gd = getData(gameVersion)
    const assets = assetsManagerForVersion(gameVersion)
    const moduleAssets: AssetsManager | RepositoryAuthorAssets =
      process.env.GI_TCG_AUTHOR_ASSETS === "repository" && gameVersion === "v4.0.0"
        ? new RepositoryAuthorAssets(gameVersion)
        : assets
    let cardFace: CardFaceTable | undefined
    try {
      cardFace = buildCardFaceTable({ gameVersion })
    } catch {
      cardFace = undefined
    }
    const ownDeckCode = portfolio.general.context.deckCode
    const ownDeckDecoded = DEFAULT_ASSETS_MANAGER.decode(ownDeckCode)
    const lintCtx: PlanLintContext = {
      ...(cardFace !== undefined ? { cardFace } : {}),
      deck: ownDeckDecoded,
      cardKindOf: (defId: number) => gd.entities.get(defId)?.type ?? null,
    }

    /**
     * WP4 修错回合沙盒（`--v3-sandbox`，生产 Tool 臂专用）。
     *
     * 缺省 ⇒ 每次 `sandboxFor` 都返回 null：协议不注册 `applySandbox`、提示词不追加
     * 沙盒段、harness 无 `sandbox` 键 ⇒ Mental 臂的提示词与产物**逐字节不变**。
     * 逐层各建一个 handler：每层的 COR 预算独立（general 与每个 single 都是一次
     * 独立的起草会话，共用预算会让后跑的层拿不到工具）。
     */
    const sandboxEnabled = v3SandboxCorrectionEnabled({ v3Sandbox: args.v3Sandbox === true, evolutionV3: true })
    const sandboxFor = (
      currentDraft: () => unknown,
      layeredDraft?: () => { general: unknown; single: unknown } | null,
      opponentDeckCode?: string,
    ) => sandboxEnabled
      ? createV3SandboxCorrection({
        deckCode: ownDeckCode,
        gameVersion,
        // V4 声明盘面（中盘转换 / 斩杀）：只有 `--evolution-v4` 才放行 `scenario` 命令键
        v4Scenarios: args.evolutionV4 === true,
        probTools: args.v3ProbTool === true,
        ...(opponentDeckCode !== undefined ? { opponentDeckCode } : {}),
        ...(args.v3SandboxMaxCalls !== undefined ? { maxCalls: args.v3SandboxMaxCalls, allowExtendedRuleMax: true } : {}),
        draft: currentDraft,
        ...(layeredDraft !== undefined ? { layeredDraft } : {}),
      })
      : null
    if (sandboxEnabled) {
      const ruleMax = args.v3SandboxMaxCalls ?? V3_SANDBOX_COR_MAX
      const probNote = args.v3ProbTool === true ? "；概率工具已启用（probCalls<=2）" : ""
      console.log(`[rewrite v3] 修错回合沙盒已启用（ruleCOR<=${ruleMax}${probNote}：每次受理的调用追加 1 轮，逐层各自记账）`)
    }
    /** Tool 臂的系统提示词（Mental 臂原样返回，不做字符串拼接） */
    const systemWithSandbox = (handler: { maxCalls: number } | null, promptText: string = systemPrompt): string =>
      handler === null ? promptText : `${promptText}\n\n${v3SandboxSystemSection()}${v4SandboxScenarioSection(args.evolutionV4 === true)}${v3ProbToolSystemSection(args.v3ProbTool === true)}`
    /** Tool 臂的 loop 选项（缺省返回空对象 ⇒ 逐字节不变） */
    const sandboxOptions = (handler: ReturnType<typeof sandboxFor>): Partial<AgentLoopOptions<RewriteCandidate>> =>
      handler === null
        ? {}
        : {
            applySandbox: (payload: unknown, pos?: AgentLoopTurnPosition): Promise<SandboxApplyResult> => handler.apply(payload, pos),
            sandboxCorrection: (args.v3ProbTool === true || args.v3SandboxMaxCalls !== undefined)
              ? {
                  max: handler.maxCalls,
                  ...(handler.probMaxCalls > 0 ? { probMax: handler.probMaxCalls } : {}),
                  ...(args.v3SandboxMaxCalls !== undefined ? { allowExtendedRuleMax: true } : {}),
                }
              : { max: handler.maxCalls },
          }

    stage = "evidence"
    // 统一 loader：指标集/切片/公开事件/外传报告核对都在里面（本文件不自己装配）
    const suppliedReport = args.metricReportPath !== undefined
      ? (JSON.parse(await readFile(args.metricReportPath, "utf-8")) as unknown)
      : undefined
    const loadedEvidence = await loadV3EvolutionEvidence({
      runDirs: args.runDirs,
      side: args.side,
      round,
      seedPoolsPath: args.seedPoolsPath,
      metricSetPath,
      metricIds,
      maxSlicesPerSide: 2,
      model: args.model ?? null,
      ...(suppliedReport !== undefined ? { suppliedReport } : {}),
    })
    const evidence = acceptV3EvolutionEvidence(loadedEvidence)
    poolId = evidence.poolId
    metricSetId = evidence.metricSetId
    for (const warning of evidence.warnings) console.log(`[rewrite:v3] evidence warning: ${warning}`)

    stage = "groups"
    let promoteTarget: {
      label: string
      opponentDeckCode: string
      previousOverlay: ResolvedPortfolio["singles"][number] | null
      seedPlan: GamePlanV1
    } | null = null
    if (args.promoteIndependent !== undefined) {
      const targetLabel = args.promoteIndependent
      const existingSingle = portfolio.singles.find((s) => s.label === targetLabel) ?? null
      const existingGeneralRoute = (portfolio.generalRoutes ?? []).find((r) => r.label === targetLabel) ?? null
      if (existingSingle === null && existingGeneralRoute === null) {
        throw new Error(`--promote-independent 找不到目标路由 ${JSON.stringify(targetLabel)}`)
      }
      if (existingSingle?.mode === "independent") {
        throw new Error(`--promote-independent 目标 ${JSON.stringify(targetLabel)} 已经是 mode="independent"`)
      }
      const opponentDeckCode = existingSingle?.opponentDeckCode ?? existingGeneralRoute!.opponentDeckCode
      const cloned = structuredClone(portfolio.general) as GamePlanV1 & { planId: string; parentPlanId?: string | null }
      cloned.context = {
        ...cloned.context,
        gameVersion,
        opponent: { kind: "known_deck", deckCode: opponentDeckCode },
      }
      cloned.parentPlanId = portfolio.general.planId
      cloned.planId = computePlanId(cloned as unknown as PlanIdInput)
      promoteTarget = {
        label: targetLabel,
        opponentDeckCode,
        previousOverlay: existingSingle,
        seedPlan: cloned,
      }
    }

    const groups: RewriteRunGroup[] = []
    for (const dir of args.runDirs) {
      const hygiene = await checkEvidenceHygiene(dir, "engine-only")
      if (hygiene.kind === "leak") {
        throw new Error(`--run-dir ${dir} 含 oracle 评估产物（${hygiene.artifacts.length} 个），V3 只接受 engine-only 证据`)
      }
      const planPath = join(dir, `plan.side${args.side}.json`)
      const summaryName = args.side === 0 ? "summary.json" : "summary.side1.json"
      const summaryPath = join(dir, summaryName)
      const gPlan = JSON.parse(await readFile(planPath, "utf-8")) as GamePlanV1
      const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as Record<string, unknown>
      let singleLabel = await resolveGroupSingleLabel(dir, args.side, portfolio)
      let oppDeckCode: string | undefined
      if (singleLabel === undefined && (portfolio.generalRoutes?.length ?? 0) > 0) {
        oppDeckCode = await resolveGroupOpponentDeckCode(dir, args.side)
        const generalRoute = oppDeckCode
          ? (portfolio.generalRoutes ?? []).find((r) => r.opponentDeckCode === oppDeckCode)
          : undefined
        if (generalRoute !== undefined) singleLabel = generalRoute.label
      }
      const singleEntry = singleLabel ? portfolio.singles.find((s) => s.label === singleLabel) : undefined
      const routeEntry = !singleEntry && singleLabel
        ? (portfolio.generalRoutes ?? []).find((r) => r.label === singleLabel)
        : undefined
      const resolvedOppDeck = singleEntry?.opponentDeckCode ?? routeEntry?.opponentDeckCode
      const oppLabel = singleLabel && resolvedOppDeck
        ? `single:${singleLabel} (${charsLabelOfDeck(resolvedOppDeck)})`
        : "opponent"
      groups.push({ dir, label: basename(dir), plan: gPlan, summary, singleLabel, opponentLabel: oppLabel })
    }

    stage = "identity"
    // "不接受别的 arm 的 E"：这批 run dirs 必须是**当前父 portfolio** 打出来的。
    // 逐局全量核对（用各组 summary.perGame 行定位局目录，不抽样）。
    const perGameByRunDir: Record<string, readonly unknown[]> = {}
    for (const group of groups) {
      const rows = (group.summary as { perGame?: unknown }).perGame
      if (Array.isArray(rows)) perGameByRunDir[group.dir] = rows
    }
    const identityIssues = await auditV3RunDirParentIdentity({
      runDirs: args.runDirs,
      side: args.side,
      expectedPortfolioId: portfolio.portfolioId,
      perGameByRunDir,
    })
    if (identityIssues.length > 0) {
      throw new Error(`--run-dir 与当前父 portfolio 身份不一致：${NL}${identityIssues.map((e) => `  - ${e}`).join(NL)}`)
    }

    stage = "prompt"
    const singleOfLabel = new Map(portfolio.singles.map((s) => [s.label, s]))
    const allGroupsRouteIndependent = groups.length > 0
      && groups.every((g) => g.singleLabel !== undefined && singleOfLabel.get(g.singleLabel)?.mode === "independent")
    const systemPrompt = buildRewriteSystemPromptV3({
      evolutionV4: args.evolutionV4,
      maxTurns: args.turns,
      moduleBudget: args.moduleBudget,
      perTurnModules: args.perTurnModules,
      ...(args.v3PromptFix ? { v3PromptFix: true } : {}),
      ...(args.v3DefaultOpener ? { v3DefaultOpener: true } : {}),
    })
    const ownDeckDetail = await describeDeckFull(ownDeckCode, assets, gd, cardFace, gameVersion)
    const oppDetailByLabel = new Map<string, string>()
    for (const s of portfolio.singles) {
      oppDetailByLabel.set(s.label, await describeDeckFull(s.opponentDeckCode, assets, gd, cardFace, gameVersion))
    }
    for (const route of portfolio.generalRoutes ?? []) {
      if (!oppDetailByLabel.has(route.label)) {
        oppDetailByLabel.set(route.label, await describeDeckFull(route.opponentDeckCode, assets, gd, cardFace, gameVersion))
      }
    }
    const evidences = await Promise.all(
      groups.map((g) =>
        extractDecisionEvidence(g.dir, args.side, {
          evidence: "engine-only",
          label: groups.length > 1 ? g.label : undefined,
        }),
      ),
    )
    const digestBudget = Math.max(32, Math.floor(64 / Math.max(1, groups.length)))
    const extremeGameDirs = new Set(loadedEvidence.slices.map((slice) => slice.gameDir))
    const digests = await Promise.all(
      groups.map((g) =>
        extractFullDigest(g.dir, args.side, {
          evidence: "engine-only",
          label: groups.length > 1 ? g.label : undefined,
          maxLines: digestBudget,
          v3Compact: { extremeGameDirs },
        }),
      ),
    )
    const formatEvidenceForGroups = (groupIndices: readonly number[]): string => {
      const parts: string[] = []
      for (const idx of groupIndices) {
        const g = groups[idx]!
        const ev = evidences[idx]!
        const dg = digests[idx]!
        const hdr = groups.length > 1 ? ` (${g.label})` : ""
        if (ev.fallbackLines.length > 0) {
          parts.push(`## Fallback positions${hdr}\n${ev.fallbackLines.slice(0, 12).map((l) => `- ${l}`).join("\n")}`)
        }
        if (ev.threatLines.length > 0) {
          parts.push(`## Lethal / burst threat points${hdr}\n${ev.threatLines.slice(0, 12).map((l) => `- ${l}`).join("\n")}`)
        }
        if (dg.lines.length > 0) {
          parts.push(`## Compact decision-point digest${hdr} (${dg.totalPoints} action pts; ${dg.omittedPoints ?? 0} omitted by V3 compact retention; use request_modules for targeted evidence)\n${dg.lines.join("\n")}`)
        }
      }
      return parts.join("\n\n")
    }

    // V3 的模块面：拒绝执行模拟类（plan_simulate / cf_simulate），其余与 reflect 同源
    const runModuleResolver = (
      targetGroups: readonly RewriteRunGroup[],
      currentPlanFn: () => GamePlanV1,
      basePlan: GamePlanV1,
      currentPortfolioFn?: () => ResolvedPortfolio,
    ) =>
      createModuleResolver(
        "reflect",
        {
          evolutionV4: args.evolutionV4,
          runDir: targetGroups[0]!.dir,
          runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
          side: args.side,
          evidence: "engine-only",
          assets: moduleAssets,
          ownDeckCodes: [ownDeckCode],
          ...(currentPortfolioFn !== undefined ? { portfolio: currentPortfolioFn() } : { portfolio }),
          currentPlan: currentPlanFn,
          basePlan,
          loadCorpus: () =>
            targetGroups.length === 1
              ? loadReplayCorpus(targetGroups[0]!.dir, args.side, { evidence: "engine-only" })
              : loadMergedCorpus({
                  runDir: targetGroups[0]!.dir,
                  runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
                  side: args.side,
                  evidence: "engine-only",
                  assets: moduleAssets,
                  ownDeckCodes: [ownDeckCode],
                }),
          gameData: gd,
          cardFace,
        },
        { denyKinds: v3DeniedModuleKinds(true), denyNote: "V3 不开执行模拟（只认 E_r 已发生的对局）" },
      )

    // 每层至多一次 lint 回注；最后一轮或预算耗尽后，合法计划不得再被 lint 阻断。
    const lintFeedbackUsed = new Map<string, number>()
    const makeV3RewriteCheck = (opts: {
      targetLayer: string
      basePlan: GamePlanV1
      validCtx: PlanValidationContext
      ensureCorpus: () => Promise<ReplayCorpus>
      computeReplays: (candidate: GamePlanV1, corpus: ReplayCorpus) => { baseReplay: PlanReplayResult; nextReplay: PlanReplayResult }
      onValid: (plan: GamePlanV1) => void
      isGeneral: boolean
      generalForContract?: () => unknown
      singleLabel?: string
      singleMode?: "overlay" | "independent"
    }): AgentLoopOptions<RewriteCandidate>["check"] => async (action, rawPayload, position) => {
      const checked = validateRewritePayload(rawPayload, opts.targetLayer, { evolutionV3: true })
      if (!checked.ok) return { ok: false, issues: checked.issues }
      const { payload } = checked
      if (opts.isGeneral) {
        const axisIssues = auditOpeningAxisDiagnosis(payload.counterfactualDiagnosis)
        if (axisIssues.length > 0) return { ok: false, issues: axisIssues }
      }
      const finalized = finalizeNativeV2Plan({
        rawPlan: payload.revisedPlan,
        basePlan: opts.basePlan,
        predictions: payload.predictions,
        validCtx: opts.validCtx,
        gameVersion,
        args,
      })
      const gateIssues = auditV3FinalizedPlan({
        candidate: finalized,
        validCtx: opts.validCtx,
        ...(opts.generalForContract !== undefined && opts.singleLabel !== undefined
          ? {
              general: opts.generalForContract(),
              singleLabel: opts.singleLabel,
              ...(opts.singleMode !== undefined ? { singleMode: opts.singleMode } : {}),
              ...(args.v3DefaultOpener ? { allowSingleDefaultOpener: true } : {}),
            }
          : {}),
      })
      if (gateIssues.length > 0) return { ok: false, issues: gateIssues }
      // V4 结构闸（`--evolution-v4` 独有；只判**通用层**）：V3 闸之后追加全周期意图图检查
      // （opening/convert/close 覆盖 + 跨阶段出边 + 拒绝仅 `round == 1`）。未开 V4 ⇒ 恒空数组，
      // 旧臂的 issue 序列逐字节不变。
      const stageIssues = args.evolutionV4 === true && opts.isGeneral
        ? generalStageCoverageIssues(finalized.plan)
        : []
      if (stageIssues.length > 0) {
        return { ok: false, issues: stageIssues.map((i) => `${i.path}: ${i.message}`) }
      }
      // V3 的 lint 回注口径：`evolutionV3: true` 让风格观测进 advisory 桶（fields-lint ⑰），
      // 模型面**只回注 blocking**；advisory 只进 lintFindings 旁档与 counters。
      const lint = lintPlan(finalized.plan, lintCtx, {
        evolutionV3: true,
        repetition: false,
        discardBurnAdvisory: false,
      })
      const used = lintFeedbackUsed.get(opts.targetLayer) ?? 0
      const lintDecision = v3RewriteLintDecisionOf({ lint, used, remaining: position?.remaining ?? 0 })
      if (lintDecision.reject) {
        lintFeedbackUsed.set(opts.targetLayer, used + 1)
        return { ok: false, issues: [...lintDecision.issues], lintFindings: lint }
      }
      if (action === "final") {
        const quality = assessArtifactQuality({ plan: finalized.plan, terminatedBy: "final", scopeComplete: true })
        if (!quality.admissible) return { ok: false, issues: quality.issues, lintFindings: lint }
      }
      // 离线回放只作**旁档读数**：绝不进 statsNote / 任何模型可见文本（Mental 不接收模拟）。
      let replayDiff: RewriteReplayDiff | null = null
      try {
        const corpus = await opts.ensureCorpus()
        if (corpus.points.length > 0) {
          const { baseReplay, nextReplay } = opts.computeReplays(finalized.plan, corpus)
          replayDiff = computeReplayDiff(baseReplay, nextReplay, opts.basePlan, finalized.plan)
        }
      } catch {
        replayDiff = null
      }
      opts.onValid(finalized.plan)
      const warnings = lint.map((f) => `${f.path}: ${f.message}`)
      const plan = finalized.plan
      const ruleCount = (plan.rules?.length ?? 0) + (plan.phases ?? []).reduce((n, ph) => n + ph.rules.length, 0)
      return {
        ok: true,
        issues: [],
        lintFindings: lint,
        result: { payload, plan, warnings, replayDiff },
        // 仅静态信息（形态 + 计数）；无 replayDiff、无 lint 文案、无证据数字
        statsNote: v3StatsNote({
          targetLayer: opts.targetLayer,
          planVersion: planVersionOf(plan),
          rules: ruleCount,
          phases: plan.phases?.length ?? 0,
          intents: Array.isArray((plan as unknown as { intents?: unknown[] }).intents)
            ? (plan as unknown as { intents: unknown[] }).intents.length
            : 0,
        }),
      }
    }

    // ── Stage A: General（含开局轴/首发反事实的强制诊断；全员 independent 时跳过）────
    stage = "general"
    let mergedCorpusPromise: Promise<ReplayCorpus> | null = null
    const ensureMergedCorpus = () =>
      (mergedCorpusPromise ??= loadMergedCorpus({
        runDir: groups[0]!.dir,
        runDirs: groups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
        side: args.side,
        evidence: "engine-only",
        assets: moduleAssets,
        ownDeckCodes: [ownDeckCode],
      }))
    const allIndices = groups.map((_, i) => i)
    let rewrittenGeneral: GamePlanV1 = portfolio.general
    let generalSalvaged = false
    let generalLayerSummary: PortfolioRewriteLayerSummary | null = null
    if (!allGroupsRouteIndependent && promoteTarget === null) {
      const generalUserSections: string[] = [
        `# Target layer: general (unknown_deck; shared core across all opponents)`,
        `# Historical General plan (planId=${portfolio.general.planId})\n\n\`\`\`json\n${JSON.stringify(portfolio.general)}\n\`\`\``,
        `# Historical Single layers summary\n\n${portfolio.singles.map((s) => `- single:${s.label} (${charsLabelOfDeck(s.opponentDeckCode)}): ${summarizePlanShape(s.plan)}`).join("\n")}`,
        `# Own deck full card details (${ownDeckCode}; ${charsLabelOfDeck(ownDeckCode)})\n\n${ownDeckDetail}`,
        `# Opponent decks in portfolio\n\n${portfolio.singles.map((s) => `## Opponent single:${s.label} (${s.opponentDeckCode}; ${charsLabelOfDeck(s.opponentDeckCode)})\n\n${oppDetailByLabel.get(s.label) ?? ""}`).join("\n\n")}`,
        `# Battle stats (authoritative; engine-only)\n\n${groups.map((g) => formatGroupBattleStatsBlock(g, true)).join("\n\n")}`,
        `# Decision-point evidence\n\n${formatEvidenceForGroups(allIndices)}`,
        evidence.promptSection,
        `Output JSON only according to the Interactive Harness Protocol ({"action": "request_modules" | "draft" | "final", ...}). Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"unknown_deck"}. **V3**: revisedPlan must be native GamePlanV2 with a non-empty intents mesh and no script; counterfactualDiagnosis must include an axisKind="opening" item (candidateOpenerDefIds + expectedOpeningLedger).`,
      ]
      const generalUserPrompt = generalUserSections.join("\n\n")
      await writeFile(join(args.out, names.generalPrompt), formatPromptSidecar(systemPrompt, generalUserPrompt), "utf-8")

      const generalValidCtx = buildValidCtx(portfolio.general, gd)
      let currentGeneralPreview: GamePlanV1 = portfolio.general
      const generalResolve = runModuleResolver(groups, () => currentGeneralPreview, portfolio.general)
      const defaultGeneralModules: ServedModule[] = await generalResolve([{ kind: "fallback_report" }])
      const generalInitialUser = `${generalUserPrompt}\n\n# Default module: fallback_report\n\n${defaultGeneralModules.map((m) => m.content).join("\n\n")}`
      // 沙盒按层现取：`draft` 闭包每次读当前 general 工作稿（patch 合并后的最新版）
      const generalSandbox = sandboxFor(() => currentGeneralPreview)

      const generalOutcome = await runAgentLoop<RewriteCandidate>({
        label: "reflect",
        system: systemWithSandbox(generalSandbox),
        ...sandboxOptions(generalSandbox),
        initialUser: generalInitialUser,
        maxTurns: args.turns,
        showTurnBudget: true,
        disallowFinalTurnModuleRequests: true,
        moduleBudget: args.moduleBudget,
        perTurnModuleLimit: args.perTurnModules,
        llm: {
          model: args.model ?? process.env.OPENAI_MODEL,
          maxTokens: args.maxTokens,
          reasoningEffort: args.thinkingEffort,
          temperature: args.temperature,
          seed: args.seed,
          thinking: args.thinking,
          stream: args.stream,
        },
        resolveModules: generalResolve,
        responder: deps.responder,
        check: makeV3RewriteCheck({
          targetLayer: "general",
          basePlan: portfolio.general,
          validCtx: generalValidCtx,
          ensureCorpus: ensureMergedCorpus,
          computeReplays: (candidate, corpus) => ({
            baseReplay: replayPlan(portfolio.general, corpus, gd),
            nextReplay: replayPlan(candidate, corpus, gd),
          }),
          onValid: (plan) => {
            currentGeneralPreview = plan
          },
          isGeneral: true,
        }),
      })
      await writeHarnessSidecars(args.out, generalOutcome, { base: join(args.out, names.generalHarnessBase) })
      if (!generalOutcome.result || generalOutcome.stats.terminatedBy === "failed") {
        throw new Error(`rewrite:general failed (${generalOutcome.stats.error ?? generalOutcome.stats.terminatedBy})`)
      }
      generalSalvaged = generalOutcome.stats.terminatedBy === "turn_cap_draft"
      rewrittenGeneral = generalSalvaged ? markSalvagePlan(generalOutcome.result.plan) : generalOutcome.result.plan
      await writeFile(
        join(args.out, names.generalResult),
        `${JSON.stringify({
          targetLayer: "general",
          basePlanId: portfolio.general.planId,
          newPlanId: rewrittenGeneral.planId,
          planVersion: planVersionOf(rewrittenGeneral),
          salvaged: generalSalvaged,
          counterfactualDiagnosis: generalOutcome.result.payload.counterfactualDiagnosis,
          architectureSummary: generalOutcome.result.payload.architectureSummary,
          replayDiff: generalOutcome.result.replayDiff,
          warnings: generalOutcome.result.warnings,
        }, null, 2)}\n`,
        "utf-8",
      )
      const countGeneralRules = (p: GamePlanV1) => (p.rules?.length ?? 0) + (p.phases ?? []).reduce((n, ph) => n + ph.rules.length, 0)
      generalLayerSummary = {
        layer: "general",
        oldPlanId: portfolio.general.planId,
        newPlanId: rewrittenGeneral.planId,
        salvaged: generalSalvaged,
        oldRules: countGeneralRules(portfolio.general),
        newRules: countGeneralRules(rewrittenGeneral),
        oldPhases: portfolio.general.phases?.length ?? 0,
        newPhases: rewrittenGeneral.phases?.length ?? 0,
        oldWhenPreds: countWhenPredicates(portfolio.general),
        newWhenPreds: countWhenPredicates(rewrittenGeneral),
        diagnosisCount: generalOutcome.result.payload.counterfactualDiagnosis.length,
        turns: generalOutcome.stats.turns,
        tokens: generalOutcome.stats.tokens,
        replayDiff: generalOutcome.result.replayDiff,
      }
    }

    // ── Stage B: 并行 Singles（受跨层契约约束，以已定稿 General 为锚；independent 单层独立重写）────
    stage = "singles"
    const rewrittenSingles: Array<{
      label: string
      opponentDeckCode: string
      mode?: "overlay" | "independent"
      plan: GamePlanV1
      summary: PortfolioRewriteLayerSummary
    }> = []
    const singleContract: Record<string, readonly string[]> = {}
    const untouchedSingles = promoteTarget !== null
      ? portfolio.singles.filter((s) => s.label !== promoteTarget.label)
      : []
    for (const untouched of untouchedSingles) {
      rewrittenSingles.push({
        label: untouched.label,
        opponentDeckCode: untouched.opponentDeckCode,
        ...(untouched.mode !== undefined ? { mode: untouched.mode } : {}),
        plan: untouched.plan,
        summary: {
          layer: `single:${untouched.label}`,
          oldPlanId: untouched.plan.planId,
          newPlanId: untouched.plan.planId,
          salvaged: false,
          oldRules: (untouched.plan.rules?.length ?? 0) + (untouched.plan.phases ?? []).reduce((n, ph) => n + ph.rules.length, 0),
          newRules: (untouched.plan.rules?.length ?? 0) + (untouched.plan.phases ?? []).reduce((n, ph) => n + ph.rules.length, 0),
          oldPhases: untouched.plan.phases?.length ?? 0,
          newPhases: untouched.plan.phases?.length ?? 0,
          oldWhenPreds: countWhenPredicates(untouched.plan),
          newWhenPreds: countWhenPredicates(untouched.plan),
          diagnosisCount: 0,
          turns: 0,
          tokens: {
            prompt: 0,
            completion: 0,
            reasoning: 0,
            cached: 0,
            available: false,
            unknown: { responses: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0 },
          },
          replayDiff: null,
        },
      })
    }

    const stageBSingles: Array<{
      label: string
      opponentDeckCode: string
      mode?: "overlay" | "independent"
      plan: GamePlanV1
      promoting?: boolean
      previousOverlayPlan?: GamePlanV1
    }> = promoteTarget !== null
      ? [{
          label: promoteTarget.label,
          opponentDeckCode: promoteTarget.opponentDeckCode,
          mode: "independent",
          plan: promoteTarget.seedPlan,
          promoting: true,
          ...(promoteTarget.previousOverlay !== null ? { previousOverlayPlan: promoteTarget.previousOverlay.plan } : {}),
        }]
      : portfolio.singles

    await runPoolConcurrent(stageBSingles, args.singleConcurrency, async (single) => {
      const matchedIndices = groups.map((g, i) => (g.singleLabel === single.label ? i : -1)).filter((i) => i >= 0)
      const targetIndices = matchedIndices.length > 0 ? matchedIndices : allIndices
      const targetGroups = targetIndices.map((i) => groups[i]!)
      const targetLayerName = `single:${single.label}`
      const oppDetail = oppDetailByLabel.get(single.label) ?? ""
      const isIndependent = single.mode === "independent"
      const singleSystemPrompt = isIndependent
        ? buildRewriteSystemPromptV3({
            evolutionV4: args.evolutionV4,
            maxTurns: args.turns,
            moduleBudget: args.moduleBudget,
            perTurnModules: args.perTurnModules,
            ...(args.v3PromptFix ? { v3PromptFix: true } : {}),
            ...(args.v3DefaultOpener ? { v3DefaultOpener: true } : {}),
            independentSingle: true,
          })
        : systemPrompt
      const generalLayerSection = single.promoting
        ? [
            `# Staged promotion from General/overlay to standalone \`mode="independent"\``,
            ``,
            `- Current validated General (used as starting template \`planId=${portfolio.general.planId}\`) remains unchanged for General/unknown matchups.`,
            `- Rewrite this tree as a self-contained standalone \`mode="independent"\` Single specifically for ${single.opponentDeckCode} (no General fallback, no \`insertBefore\`, provide a tailored non-empty \`opening.chooseActive\`).`,
            ...(single.previousOverlayPlan
              ? [``, `## Previous overlay single for reference (planId=${single.previousOverlayPlan.planId})`, `\`\`\`json\n${JSON.stringify(single.previousOverlayPlan)}\n\`\`\``]
              : []),
          ].join("\n")
        : isIndependent
          ? `# Standalone independent Single mode (mode="independent")\n\nThis tree runs standalone against ${single.opponentDeckCode} without delegating to or splicing into General.`
          : args.v3PromptFix
            ? `# Newly rewritten General plan (already finalized; engine executes [single.head, general.head, single.floor(unanchored), general.floor] and splices insertBefore rules into General)\n\n\`\`\`json\n${JSON.stringify(rewrittenGeneral)}\n\`\`\``
            : `# Newly rewritten General plan (already finalized; engine checks ${targetLayerName} first and falls through to General)\n\n\`\`\`json\n${JSON.stringify(rewrittenGeneral)}\n\`\`\``
      const singleContractInstruction = isIndependent
        ? `Output JSON only according to the Interactive Harness Protocol. Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"known_deck","deckCode":"${single.opponentDeckCode}"}. **V3 independent Single contract**: this tree runs standalone (no General fallback, no \`insertBefore\`); provide a non-empty \`opening.chooseActive\`, and \`revisedPlan\` must be self-contained native GamePlanV2 (non-empty intents, no script).`
        : args.v3DefaultOpener
          ? `Output JSON only according to the Interactive Harness Protocol. Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"known_deck","deckCode":"${single.opponentDeckCode}"}. **V3 cross-layer contract**: the effective opener is the General \`opening.chooseActive\`; a differing first character may carry a real opening condition in \`when\` (no opponent hidden-hand fields) OR omit \`when\` for an unconditional default opener override, plus a \`reason\` starting with \`counterfactual:\` that names one General opener defId; Single floor rules default to an explicit \`insertBefore\` anchor that must exist in the finalized General (or omit \`insertBefore\` to run after General head and before General floor). \`revisedPlan\` must be native GamePlanV2 (non-empty intents, no script).`
          : args.v3PromptFix
            ? `Output JSON only according to the Interactive Harness Protocol. Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"known_deck","deckCode":"${single.opponentDeckCode}"}. **V3 cross-layer contract**: the effective opener is the General \`opening.chooseActive\`; a differing first character needs a non-empty \`when\` (real opening condition, no opponent hidden-hand fields) plus a \`reason\` starting with \`counterfactual:\` that names one General opener defId; Single floor rules default to an explicit \`insertBefore\` anchor that must exist in the finalized General (or omit \`insertBefore\` to run after General head and before General floor). \`revisedPlan\` must be native GamePlanV2 (non-empty intents, no script).`
            : `Output JSON only according to the Interactive Harness Protocol. Target context.deckCode="${ownDeckCode}", context.opponent={"kind":"known_deck","deckCode":"${single.opponentDeckCode}"}. **V3 cross-layer contract**: the effective opener is the General \`opening.chooseActive\`; a differing first character needs a non-empty \`when\` (real opening condition, no opponent hidden-hand fields) plus a \`reason\` starting with \`counterfactual:\` that names one General opener defId; Single floor rules default to an explicit \`insertBefore\` anchor that must exist in the finalized General. \`revisedPlan\` must be native GamePlanV2 (non-empty intents, no script).`
      const singleUserSections: string[] = [
        `# Target layer: ${targetLayerName} (known_deck=${single.opponentDeckCode}; ${charsLabelOfDeck(single.opponentDeckCode)})`,
        generalLayerSection,
        `# ${single.promoting ? "Starting template" : "Historical"} ${targetLayerName} plan (planId=${single.plan.planId})\n\n\`\`\`json\n${JSON.stringify(single.plan)}\n\`\`\``,
        `# Own deck full card details (${ownDeckCode}; ${charsLabelOfDeck(ownDeckCode)})\n\n${ownDeckDetail}`,
        `# Target opponent deck details (${single.opponentDeckCode}; ${charsLabelOfDeck(single.opponentDeckCode)})\n\n${oppDetail}`,
        `# Battle stats vs this opponent${matchedIndices.length === 0 ? " (fallback to all groups — no exact single group matched)" : ""}\n\n${targetGroups.map((g) => formatGroupBattleStatsBlock(g, targetGroups.length > 1)).join("\n\n")}`,
        `# Decision-point evidence\n\n${formatEvidenceForGroups(targetIndices)}`,
        evidence.promptSection,
        singleContractInstruction,
      ]
      const singleUserPrompt = singleUserSections.join("\n\n")
      await writeFile(join(args.out, names.singlePrompt(single.label)), formatPromptSidecar(singleSystemPrompt, singleUserPrompt), "utf-8")

      let singleCorpusPromise: Promise<ReplayCorpus> | null = null
      const ensureSingleCorpus = () =>
        (singleCorpusPromise ??= targetGroups.length === 1
          ? loadReplayCorpus(targetGroups[0]!.dir, args.side, { evidence: "engine-only" })
          : loadMergedCorpus({
              runDir: targetGroups[0]!.dir,
              runDirs: targetGroups.map((g) => ({ label: g.label, dir: g.dir, singleLabel: g.singleLabel })),
              side: args.side,
              evidence: "engine-only",
              assets: moduleAssets,
              ownDeckCodes: [ownDeckCode],
            }))
      const singleValidCtx = buildValidCtx(single.plan, gd)
      let currentSinglePreview: GamePlanV1 = single.plan
      const rawIdx = portfolio.singles.findIndex((s) => s.label === single.label)
      const singleIdx = rawIdx >= 0 ? rawIdx : portfolio.singles.length
      const singleResolve = runModuleResolver(
        targetGroups,
        () => currentSinglePreview,
        single.plan,
        () => ({ ...portfolio, general: rewrittenGeneral, generalId: rewrittenGeneral.planId }),
      )
      const singleSeed = args.seed !== undefined ? args.seed + (singleIdx + 1) * 1000 : undefined
      // 沙盒按层现取：每个 single 自己的 COR 预算，`draft` 读该层当前工作稿；
      // overlay Single 层喂**有效组合** = 已定稿的 General + 该层 Single；independent 则单树运行。
      const singleSandbox = sandboxFor(
        () => currentSinglePreview,
        isIndependent ? undefined : () => ({ general: rewrittenGeneral, single: currentSinglePreview }),
        single.opponentDeckCode,
      )
      const singleOutcome = await runAgentLoop<RewriteCandidate>({
        label: "reflect",
        system: systemWithSandbox(singleSandbox, singleSystemPrompt),
        ...sandboxOptions(singleSandbox),
        initialUser: singleUserPrompt,
        maxTurns: args.turns,
        showTurnBudget: true,
        disallowFinalTurnModuleRequests: true,
        moduleBudget: args.moduleBudget,
        perTurnModuleLimit: args.perTurnModules,
        llm: {
          model: args.model ?? process.env.OPENAI_MODEL,
          maxTokens: args.maxTokens,
          reasoningEffort: args.thinkingEffort,
          temperature: args.temperature,
          seed: singleSeed,
          thinking: args.thinking,
          stream: args.stream,
        },
        resolveModules: singleResolve,
        responder: deps.responder,
        check: makeV3RewriteCheck({
          targetLayer: targetLayerName,
          basePlan: single.plan,
          validCtx: singleValidCtx,
          ensureCorpus: ensureSingleCorpus,
          computeReplays: (candidate, corpus) => ({
            baseReplay: single.promoting && single.previousOverlayPlan === undefined
              ? replayPlan(portfolio.general, corpus, gd)
              : replayChainPlan(
                  {
                    general: portfolio.general,
                    single: {
                      label: single.label,
                      plan: single.previousOverlayPlan ?? single.plan,
                      mode: single.previousOverlayPlan ? "overlay" : (single.mode ?? "overlay"),
                    },
                    layered: true,
                  },
                  corpus,
                  gd,
                ),
            nextReplay: replayChainPlan(
              { general: rewrittenGeneral, single: { label: single.label, plan: candidate, ...(single.mode !== undefined ? { mode: single.mode } : {}) }, layered: true },
              corpus,
              gd,
            ),
          }),
          onValid: (plan) => {
            currentSinglePreview = plan
          },
          isGeneral: false,
          generalForContract: () => rewrittenGeneral,
          singleLabel: targetLayerName,
          ...(single.mode !== undefined ? { singleMode: single.mode } : {}),
        }),
      })
      await writeHarnessSidecars(args.out, singleOutcome, { base: join(args.out, names.singleHarnessBase(single.label)) })
      if (!singleOutcome.result || singleOutcome.stats.terminatedBy === "failed") {
        throw new Error(`rewrite:${targetLayerName} failed (${singleOutcome.stats.error ?? singleOutcome.stats.terminatedBy})`)
      }
      const salvaged = singleOutcome.stats.terminatedBy === "turn_cap_draft"
      const rewrittenSingle = salvaged ? markSalvagePlan(singleOutcome.result.plan) : singleOutcome.result.plan
      singleContract[targetLayerName] = auditV3FinalizedPlan({
        candidate: { plan: rewrittenSingle, dropped: [], advisories: [] },
        validCtx: singleValidCtx,
        general: rewrittenGeneral,
        singleLabel: targetLayerName,
        ...(single.mode !== undefined ? { singleMode: single.mode } : {}),
        ...(args.v3DefaultOpener ? { allowSingleDefaultOpener: true } : {}),
      })
      await writeFile(
        join(args.out, names.singleResult(single.label)),
        `${JSON.stringify({
          targetLayer: targetLayerName,
          basePlanId: single.plan.planId,
          newPlanId: rewrittenSingle.planId,
          planVersion: planVersionOf(rewrittenSingle),
          salvaged,
          counterfactualDiagnosis: singleOutcome.result.payload.counterfactualDiagnosis,
          architectureSummary: singleOutcome.result.payload.architectureSummary,
          replayDiff: singleOutcome.result.replayDiff,
          warnings: singleOutcome.result.warnings,
          crossLayerContract: singleContract[targetLayerName],
        }, null, 2)}\n`,
        "utf-8",
      )
      const countRulesOf = (p: GamePlanV1) => (p.rules?.length ?? 0) + (p.phases ?? []).reduce((n, ph) => n + ph.rules.length, 0)
      rewrittenSingles.push({
        label: single.label,
        opponentDeckCode: single.opponentDeckCode,
        ...(single.mode !== undefined ? { mode: single.mode } : {}),
        plan: rewrittenSingle,
        summary: {
          layer: targetLayerName,
          oldPlanId: single.plan.planId,
          newPlanId: rewrittenSingle.planId,
          salvaged,
          oldRules: countRulesOf(single.plan),
          newRules: countRulesOf(rewrittenSingle),
          oldPhases: single.plan.phases?.length ?? 0,
          newPhases: rewrittenSingle.phases?.length ?? 0,
          oldWhenPreds: countWhenPredicates(single.plan),
          newWhenPreds: countWhenPredicates(rewrittenSingle),
          diagnosisCount: singleOutcome.result.payload.counterfactualDiagnosis.length,
          turns: singleOutcome.stats.turns,
          tokens: singleOutcome.stats.tokens,
          replayDiff: singleOutcome.result.replayDiff,
        },
      })
    })

    // ── 全部层通过 ⇒ 到这里才写可采纳产物（plans/ + manifest + summary）──────
    stage = "publish"
    // 发布前整树自检：全层原生 V2 + 同 deck/version + 父链指向本次输入
    const acceptableParentsByLayer: Record<string, readonly (string | null)[]> = {
      general: [portfolio.general.planId, portfolio.general.parentPlanId ?? null],
      ...Object.fromEntries(
        portfolio.singles.map((s) => [`single:${s.label}`, [s.plan.planId, s.plan.parentPlanId ?? null]]),
      ),
    }
    if (promoteTarget !== null) {
      acceptableParentsByLayer[`single:${promoteTarget.label}`] = [
        promoteTarget.seedPlan.planId,
        portfolio.general.planId,
        ...(promoteTarget.previousOverlay !== null
          ? [promoteTarget.previousOverlay.plan.planId, promoteTarget.previousOverlay.plan.parentPlanId ?? null]
          : []),
        null,
      ]
    }
    const assemblyIssues = auditV3PortfolioAssembly({
      general: rewrittenGeneral,
      singles: rewrittenSingles.map((s) => ({ label: s.label, plan: s.plan })),
      expectedDeckCode: ownDeckCode,
      expectedGameVersion: gameVersion,
      acceptableParentsByLayer,
    })
    if (assemblyIssues.length > 0) {
      throw new Error(`发布前整树自检不通过：${NL}${assemblyIssues.map((e) => `  - ${e}`).join(NL)}`)
    }
    rewrittenSingles.sort((a, b) => {
      const ia = portfolio.singles.findIndex((s) => s.label === a.label)
      const ib = portfolio.singles.findIndex((s) => s.label === b.label)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return a.label < b.label ? -1 : a.label > b.label ? 1 : 0
    })
    const remainingGeneralRoutes = promoteTarget !== null
      ? (portfolio.generalRoutes ?? []).filter((r) => r.label !== promoteTarget.label)
      : (portfolio.generalRoutes ?? [])
    const working: WorkingPortfolio = {
      general: rewrittenGeneral,
      singles: rewrittenSingles.map((s) => ({
        label: s.label,
        opponentDeckCode: s.opponentDeckCode,
        ...(s.mode !== undefined ? { mode: s.mode } : {}),
        plan: s.plan,
      })),
      ...(remainingGeneralRoutes.length > 0 ? { generalRoutes: remainingGeneralRoutes } : {}),
    }
    await mkdir(join(args.out, V3_ADOPTED_SUBDIR), { recursive: true })
    const paths = portfolioPlanPaths({ outDir: args.out, tag: args.tag, singleLabels: working.singles.map((s) => s.label) })
    await mkdir(dirname(paths.general.abs), { recursive: true })
    await writeFile(paths.general.abs, `${JSON.stringify(working.general, null, 2)}\n`, "utf-8")
    for (const s of paths.singles) {
      const singlePlan = working.singles.find((x) => x.label === s.label)!.plan
      await mkdir(dirname(s.abs), { recursive: true })
      await writeFile(s.abs, `${JSON.stringify(singlePlan, null, 2)}\n`, "utf-8")
    }
    await writePortfolioManifest({ outDir: args.out, tag: args.tag, working })
    const tagManifestPath = join(args.out, `portfolio.${args.tag}.json`)
    await loadPortfolioWithValidation(tagManifestPath)

    const summary: V3RewriteSummary = {
      generatedAt: new Date().toISOString(),
      portfolioIn: resolve(args.portfolio),
      outDir: resolve(args.out),
      tag: args.tag,
      gameVersion,
      basePortfolioId: portfolio.portfolioId,
      layers: [...(generalLayerSummary !== null ? [generalLayerSummary] : []), ...rewrittenSingles.map((s) => s.summary)],
      manifestPath: tagManifestPath,
      evolutionV3: true,
      round,
      metricSetId: evidence.metricSetId,
      metricIds,
      poolId: evidence.poolId,
      reportCheck: evidence.reportCheck,
      records: evidence.recordsCount,
      slices: evidence.slicesCount,
      contract: { general: [], singles: singleContract },
    }
    await writeFile(join(args.out, names.summary), `${JSON.stringify(summary, null, 2)}\n`, "utf-8")
    console.log(
      `OK: plan:rewrite --evolution-v3 landed ${tagManifestPath} `
        + `(E_r=${evidence.poolId ?? "unpooled"}, round=${round}, metrics=${metricIds.length}, records=${evidence.recordsCount}, slices=${evidence.slicesCount}; `
        + `general=${rewrittenGeneral.planId}, singles=${rewrittenSingles.map((s) => `${s.label}:${s.plan.planId}`).join(",")})`,
    )
    return summary
  } catch (error) {
    // 失败：只留诊断，可采纳产物为零（plans/ 与 manifest 都还没写）
    const message = error instanceof Error ? error.message : String(error)
    try {
      await writeFile(
        join(args.out, V3_FAILURE_ARTIFACT),
        v3FailureRecordJson({
          stage,
          error: message,
          ...(poolId !== null ? { poolId } : {}),
          round,
          ...(metricSetId !== undefined ? { metricSetId } : {}),
          partial: { metricIds },
        }),
        "utf-8",
      )
    } catch {
      // 留痕失败不改变主错误
    }
    throw error
  }
}

async function main(): Promise<void> {
  loadDotEnvFallback()
  const args = parseRewriteArgs()
  // V3（`--evolution-v3`）：原生 GamePlanV2 慢环；缺省仍是旧 V1 臂（逐字节不变）
  if (args.evolutionV3) {
    await runPortfolioRewriteV3(args)
    return
  }
  await runPortfolioRewrite(args)
}

const isCliEntry = process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isCliEntry) {
  main().catch((err) => {
    console.error(`plan:rewrite failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
