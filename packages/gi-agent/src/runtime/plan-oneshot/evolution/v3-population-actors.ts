// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * **V3 种群演员（General-only）**：WP3。
 *
 * 与 `v3-actors.ts` 的分工：那边是"一次演化修订 = 整棵 portfolio（General + 全部 Singles）"，
 * 这边是**种群**视角——个体持有的是**只有 General 的 portfolio**：
 *
 * - `authorGeneral`：N0 独立 General 起草（真 `plan:author --unknown`），可带**已用机制排除表**
 *   （`previousMechanisms`）逼出结构差异，不做"候选纸面择一"；
 * - `mutate`：**单亲** mutation，复用真 `plan:reflect --patch`（General-only 树），要求
 *   **机制真的变了**（结构指纹不同）且模型给出 **2–4 句 `mutationSummary`**（独立文件）；
 * - `refreshSingles`：Singles 只在**周期/终局**并行刷新（一个 General 对多 Singles 并行），
 *   刷新结果并进同一棵 portfolio 供发布。
 *
 * 三条纪律与 `v3-actors.ts` 一致，这里再钉一次：
 * 1. **不接受旧产物**：产物目录必须不存在（stage 自己 reserve），产物用 `wx` 落盘；
 * 2. **不把旧模型/指标 V/H 喂进模型面**：本模块只把"机制排除表"（纯结构字符串）交给模型，
 *    argv 里不出现参照树、不出现上一代读数；
 * 3. **每个子进程都走预算**：开跑前必须 `BudgetLedger.open(budgetDir)` 成功，否则一个子进程
 *    都不起。
 *
 * 与调度/算子的协调面（`dd232…` 算子、`0a55…` 调度、上级）就是下面三个端口签名 +
 * `V3PopArtifact` 形状；本文件不内嵌任何调度策略。
 */

import { readFile, stat, writeFile, mkdir } from "node:fs/promises"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { existsSync, readFileSync } from "node:fs"
import { BudgetLedger } from "./v3-budget.js"
import {
  buildV3ChildEnv,
  spawnV3Command,
  redactV3Secrets,
  v3ActorModelOf,
  v3ActorOpponentsOf,
  v3AuthorCliArgs,
  v3AuthorTurnsOf,
  v3FastTurnsOf,
  v3SandboxFlagsForArm,
  v3TelemetryFlagsForConfig,
  V3_ACTOR_DEFAULT_MAX_TOKENS,
  V3_ACTOR_SIDE,
  V3_DEFAULT_TIMEOUTS,
  V3ActorError,
  type V3ActorModel,
  type V3Command,
  type V3CommandResult,
  type V3CommandTransport,
} from "./v3-actors.js"
import { populationExpressionIssues } from "./v4-population-gate.js"
import { v3ConfigRunIdentityOf, type V3ConfigV1 } from "./v3-config.js"
import { v4ExpressibilityFlagsOf } from "./v4-launch-plan.js"
import { behaviorIdOf, type V4RunConfigV1 } from "./v4-behavior-id.js"
import {
  measureWordsOf,
  V3_THOUGHT_SUMMARY_MIN_WORDS,
  V3_THOUGHT_SUMMARY_MAX_WORDS,
} from "./v3-population-history.js"
import { mechanismSummaryOf } from "./v3-population-selection.js"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  buildPopulationAuthorNote,
  buildStratifiedDiversityGuidance,
  populationAuthorNoteIssues,
} from "../cli/population-author-note.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../portfolio.js"
import { portfolioPlanPaths, writePortfolioManifest, type WorkingPortfolio } from "../cli/reflect-portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

// ── 落盘闸旁档的判据常数 ──────────────────────────────────────────────────

/**
 * `agent-loop.ts` 里**固定文本的轮次耗尽原因**（正向 allowlist，逐字精确匹配）。
 *
 * 只有这两条：
 * - `strict reflect requires an accepted final (turn cap reached)`（agent-loop.ts:2056，
 *   reflect/patch 的 strictCandidate 分支）；
 * - `轮次耗尽且无任何通过校验的 draft`（agent-loop.ts:2062，普通轮次耗尽分支）。
 *
 * 语义："模型把轮次用完了、仍没有一份通过校验的 draft"——**内容侧耗尽**（含"每轮都是
 * 协议错误命令 / 零 draft"这种极端情形），换一次模型调用有意义 ⇒ 可恢复。
 *
 * 为什么必须是**正向 allowlist**而不是"排除某个 LLM 失败前缀"：`terminatedBy: "failed"`
 * 的 `error` 是自由文本，`drafts > 0` 也不能证明失败发生在内容侧——模型出过稿之后仍可能
 * 遇到模块/预算/基础设施故障（那类 error 文本是别的形态）。否定式判据会把"未知的新错误"
 * 默认当成内容问题重试，等于拿基础设施故障烧钱。**只认这两条逐字相等的文本，其余一律 fatal。**
 *
 * 这两条文本是**跨模块契约**：理想形态是 `agent-loop.ts` 导出结构化 failure kind，
 * 但那文件正由其他成员改动中，本模块先用常量 + 逐字守卫（测试读源码断言两条文本存在），
 * 待 `agent-loop.ts` 的 owner 落地共享常量后替换为 import。
 */
export const V3_HARNESS_TURN_CAP_REASONS = [
  "strict reflect requires an accepted final (turn cap reached)",
  "轮次耗尽且无任何通过校验的 draft",
] as const

// ── 产物形状（调度/算子共用契约）────────────────────────────────────────────

/**
 * 一个**种群个体**的可采纳产物。
 *
 * - `portfolio`：**真实可装载路径**（`portfolio.<tag>.json`），调用方直接
 *   `loadPortfolioWithValidation(portfolio)` 即可；
 * - `dir`：该代的目录（manifest 与 `plans/` 都在里面）；
 * - `mechanism`：**结构指纹**（见 `v3PopulationMechanismOf`），mutation 的"机制必须变"判据
 *   与下一次 `previousMechanisms` 排除表都用它；
 * - `summary` / `mutationSummary`：模型自述（可选；`mutate` 必填 `mutationSummary`）。
 */
export interface V3PopArtifact {
  readonly behaviorId: string
  readonly dir: string
  /** 真实可装载的 manifest 绝对路径 */
  readonly portfolio: string
  /** **已装载**的 General 计划（native V2；与 dd facade 一致，调用方不再自己读盘） */
  readonly plan: GamePlanV1
  /** 公共设计说明（TH）：200–300 计量词，可公开复用 */
  readonly thoughtSummary: string
  /** 机制摘要（`mechanismSummaryOf().summaryLine`；纯读数，不作 mutation 判据） */
  readonly mechanism: string
  /** 仅 mutation 有：2–4 句的"这次改了什么" */
  readonly mutationSummary?: string
}

/** 下游（mutate / refreshSingles）只需"怎么找到父代"，不依赖任何摘要字段 */
export type V3PopRef = Pick<V3PopArtifact, "dir" | "portfolio" | "behaviorId">

/** N0 独立起草的入参 */
export interface V3PopAuthorInput {
  readonly generation: number
  /** 本代内的个体序号（用于目录与 stage 位区分） */
  readonly index: number
  /** 已用机制指纹（**只传结构字符串**，不传任何读数/参照树）；空数组 = 无排除 */
  readonly previousMechanisms: readonly string[]
  /** Opt-in：启用领域无关 `g0` 分层多样性提示（缺省 false ⇒ 零改动） */
  readonly stratifiedDiversity?: boolean
  /** 仅 `stratifiedDiversity: true` 时使用：先前候选已覆盖的首发角色 ID */
  readonly previousOpeners?: readonly number[]
  /** 本个体的产物目录（必须不存在） */
  readonly outDir: string
}

/** 单亲 mutation 的入参 */
export interface V3PopMutateInput {
  readonly generation: number
  /** 本代证据轮次（`E_neRound`；透传给 reflect 的 `--round`） */
  readonly neRound: number
  readonly parent: V3PopRef
  /** 当轮证据池 E_r 的批跑目录（`--run-dir`） */
  readonly trainingDirs: readonly string[]
  readonly outDir: string
}

/** Singles 刷新的入参（周期 / 终局） */
export interface V3PopRefreshSinglesInput {
  readonly generation: number
  /** 要刷新的 General（其 portfolio 只含 general 层） */
  readonly general: V3PopRef
  readonly outDir: string
}

export interface V3PopulationActors {
  authorGeneral(input: V3PopAuthorInput): Promise<V3PopArtifact>
  mutate(input: V3PopMutateInput): Promise<V3PopArtifact>
  /** 自描述 path + hash 让 cycle 缺省复用生产 evaluate 做发布前同种子验证。 */
  refreshSingles(input: V3PopRefreshSinglesInput): Promise<V3PopPublishedArtifact>
}

export type V3PopPublishedArtifact = V3PopArtifact & { readonly path: string; readonly hash: string }

// ── 结构指纹（机制 = 可机械比较的结构轴）─────────────────────────────────────

/**
 * 机制指纹 = **`mechanismSummaryOf` 的 `summaryLine`**（唯一机制来源）。
 *
 * 为什么不自己再算一套：机制摘要进 TH / 报告 / 选择器，多一套口径就会出现"调度认为异构、
 * 演员认为同构"的分裂。该函数只看首发顺序 + 意图拓扑集合（`intents[].id`），对其"只比
 * id 名称、不含 entry/next 路由"的宽松处，由上级与该模块 owner 统一收紧，本模块**不另立
 * 判断**（否则分歧更糟）。
 *
 * 用途分工（重要）：
 * - **初代个体互异**：比 `topologyHash`（冷启动只有拓扑可比）；
 * - **mutation 是否真的变了**：比 `v3BehaviorId`（语义哈希，覆盖 revise_budget / values /
 *   阈值等非拓扑改动）——用拓扑判 mutation 会误杀真实变异。
 */
export function v3PopulationMechanismOf(plan: unknown): string {
  return mechanismSummaryOf(plan as GamePlanV1).summaryLine
}

/** 初代互异判据用的拓扑哈希（与 `mechanismSummaryOf` 同源） */
export function v3PopulationTopologyOf(plan: unknown): string {
  return mechanismSummaryOf(plan as GamePlanV1).topologyHash
}

// ── 模型自述的旁档（独立文件 + 句数校验）─────────────────────────────────────

export const V3_POPULATION_AUTHOR_NOTE = "population.author.json" as const
export const V3_POPULATION_MUTATION_NOTE = "population.mutation.json" as const
export const V3_POPULATION_SINGLES_NOTE = "population.singles.json" as const

/** 2–4 句：句末标点计数（中英文都算，排除标识符/小数/版本号内的点号），并拒绝空串/单句 */
export function countSentences(text: string): number {
  const trimmed = text.trim()
  if (trimmed.length === 0) return 0
  const terminators = trimmed.match(/(?:\.(?![A-Za-z0-9_])|[!?。！？])+/g)
  const count = terminators === null ? 0 : terminators.length
  // 没有任何句末标点 ⇒ 视为 1 句（"半句话"不是摘要）
  return Math.max(1, count)
}

/** `mutationSummary` 的硬约束：2–4 句（模型自述，独立文件，不从 argv/读数反推） */
export function v3MutationSummaryIssues(text: unknown): string[] {
  if (typeof text !== "string" || text.trim().length < 20) {
    return ["mutationSummary 必须是模型给出的完整句子（至少 20 字符）"]
  }
  const sentences = countSentences(text)
  if (sentences < 2 || sentences > 4) {
    return [`mutationSummary 必须是 2–4 句（实为 ${sentences} 句）`]
  }
  return []
}

/** 公共设计说明（TH/`summary`）的计量词范围校验：口径 = `measureWordsOf`（2.65 中文系数） */
export function v3PublicSummaryIssues(text: unknown): string[] {
  if (typeof text !== "string" || text.trim().length === 0) {
    return ["summary（公共设计说明）缺失：TH 需要一段可公开复用的设计理由"]
  }
  const words = measureWordsOf(text)
  if (words < V3_THOUGHT_SUMMARY_MIN_WORDS || words > V3_THOUGHT_SUMMARY_MAX_WORDS) {
    return [
      `summary（公共设计说明）计量词数 ${words} 不在 ${V3_THOUGHT_SUMMARY_MIN_WORDS}–${V3_THOUGHT_SUMMARY_MAX_WORDS} 之间`
        + "（口径 = measureWordsOf：ASCII 词数 + 中文字符数 ÷ 2.65）",
    ]
  }
  return []
}

// ── 工厂 ──────────────────────────────────────────────────────────────────

export interface CreateV3PopulationActorsOptions {
  readonly strictV3Control?: boolean
  readonly config: V3ConfigV1
  /** 配置里相对路径的根（`seedPoolsPath` / `metrics.setPath`） */
  readonly workspaceRoot: string
  /** 预算台账目录（必须已 `BudgetLedger.init`） */
  readonly budgetDir: string
  /** 本 run 的根目录（各代产物在 `outDir` 里自行指定） */
  readonly runDir: string
  /** 命令传输（缺省 = 真子进程；测试注入 mock） */
  readonly transport?: V3CommandTransport
  readonly gnxPath?: string
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  /** `config.models[*].provider` → 显式端点（不给就让 CLI 猜端点，本模块不接受） */
  readonly providers?: Readonly<Record<string, { baseUrl: string; apiKeyEnv: string }>>
  readonly timeouts?: { readonly authorMs?: number; readonly reflectMs?: number }
}

interface V3PopContext {
  readonly strictV3Control: boolean
  readonly config: V3ConfigV1
  readonly workspaceRoot: string
  readonly budgetDir: string
  readonly runDir: string
  readonly transport: V3CommandTransport
  readonly env: NodeJS.ProcessEnv
  readonly timeouts: { authorMs: number; reflectMs: number }
  readonly cwd: string
  readonly gnxPath: string
  readonly providers: Readonly<Record<string, { baseUrl: string; apiKeyEnv: string }>> | undefined
}

let cachedPopPackageRoot: string | null = null

function popPackageRootOf(): string {
  if (cachedPopPackageRoot !== null) return cachedPopPackageRoot
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(dir, "package.json")
    if (existsSync(candidate)) {
      try {
        const name = (JSON.parse(readFileSync(candidate, "utf-8")) as { name?: unknown }).name
        if (name === "@gi-tcg/agent") {
          cachedPopPackageRoot = dir
          return dir
        }
      } catch {
        // 非 JSON / 读不到 ⇒ 继续向上
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new V3ActorError("runtime-layout", `定位不到 @gi-tcg/agent 包根（从 ${fileURLToPath(import.meta.url)} 向上）`)
}

function popCliPathOf(name: "run-plan-author" | "run-plan-reflect"): string {
  const ext = extname(fileURLToPath(import.meta.url)) || ".ts"
  return fileURLToPath(new URL(`../cli/${name}${ext}`, import.meta.url))
}

function requireNonEmpty(value: unknown, name: string): string {
  const trimmed = typeof value === "string" ? value.trim() : ""
  if (trimmed.length === 0) throw new V3ActorError("invalid-input", `${name} 必须是非空字符串`)
  return trimmed
}

function requireNonNegativeInt(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new V3ActorError("invalid-input", `${name} 必须是 ≥0 的整数（实为 ${JSON.stringify(value)}）`)
  }
  return value as number
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") return false
    throw error
  }
}

async function assertAbsent(path: string, what: string): Promise<void> {
  if (await pathExists(path)) {
    throw new V3ActorError("stale-output", `${what} 已存在（${path}）：种群试验区必须干净，绝不读也不覆盖旧产物`)
  }
}

async function readJson(path: string, what: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, "utf-8")
  } catch (error) {
    throw new V3ActorError("missing-artifact", `缺 ${what}（${path}）`, { cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new V3ActorError("invalid-artifact", `${what} 不是合法 JSON（${path}）`, { cause: error })
  }
}

/**
 * 生产适配器工厂（零 IO：只做校验与路径推导；目录一律由调用方的 stage 预留）。
 */
export function createV3PopulationActors(options: CreateV3PopulationActorsOptions): V3PopulationActors {
  const config = options.config
  if (typeof config !== "object" || config === null) {
    throw new V3ActorError("invalid-input", "config 必填（V3ConfigV1）")
  }
  requireNonEmpty(config.deckCode, "config.deckCode")
  requireNonEmpty(config.gameVersion, "config.gameVersion")
  // 两个角色在构造期就解析（配置错得早报，不等第一次付费调用）
  v3ActorModelOf(config, "author")
  v3ActorModelOf(config, "reflect")
  v3ActorOpponentsOf(config)
  const ctx: V3PopContext = {
    strictV3Control: options.strictV3Control === true,
    config,
    workspaceRoot: resolve(requireNonEmpty(options.workspaceRoot, "workspaceRoot")),
    budgetDir: resolve(requireNonEmpty(options.budgetDir, "budgetDir")),
    runDir: resolve(requireNonEmpty(options.runDir, "runDir")),
    transport: options.transport ?? spawnV3Command(),
    env: options.env ?? process.env,
    timeouts: {
      authorMs: options.timeouts?.authorMs ?? V3_DEFAULT_TIMEOUTS.authorMs,
      reflectMs: options.timeouts?.reflectMs ?? V3_DEFAULT_TIMEOUTS.reflectMs,
    },
    cwd: options.cwd !== undefined ? requireNonEmpty(options.cwd, "cwd") : popPackageRootOf(),
    gnxPath: options.gnxPath !== undefined
      ? requireNonEmpty(options.gnxPath, "gnxPath")
      : resolve(popPackageRootOf(), "..", "config", "bin", "gnx.mjs"),
    providers: options.providers,
  }
  return {
    authorGeneral: (input) => runAuthorGeneral(ctx, input),
    mutate: (input) => runMutate(ctx, input),
    refreshSingles: (input) => runRefreshSingles(ctx, input),
  }
}

/** 阶段前置：预算台账已初始化 + 子进程 env 可构造 */
async function preflight(ctx: V3PopContext, role: V3ActorModel["role"]): Promise<{ model: V3ActorModel; env: NodeJS.ProcessEnv }> {
  const model = v3ActorModelOf(ctx.config, role)
  try {
    await BudgetLedger.open(ctx.budgetDir)
  } catch (error) {
    throw new V3ActorError(
      "budget-not-initialized",
      `预算台账未初始化（${ctx.budgetDir}）：种群演员的每个子进程都必须走预算，`
        + "请先 BudgetLedger.init({ dir: budgetDir, … })",
      { cause: error },
    )
  }
  return {
    model,
    env: buildV3ChildEnv({
      baseEnv: ctx.env,
      budgetDir: ctx.budgetDir,
      model,
      ...(ctx.providers !== undefined ? { providers: ctx.providers } : {}),
    }),
  }
}

async function runCommand(
  ctx: V3PopContext,
  input: {
    stage: "author-general" | "author-single" | "reflect"
    cli: string
    flags: readonly string[]
    env: NodeJS.ProcessEnv
    timeoutMs: number
    /**
     * 落盘闸旁档路径（可选）。**只在非零退出时**用来区分"内容不合格"与"原因未知"：
     * 子进程的退出码本身分不出 429/额度/网络与内容拒绝，而旁档是 CLI 自己写的结构证据。
     * 不给 ⇒ 非零退出一律 `command-failed`（fatal）。
     */
    rejectionSidecars?: readonly string[]
  },
): Promise<void> {
  const telemetryEnabled = ctx.config.telemetryTool === true || ctx.config.telemetryPush === true
  const telemetryFlags = input.stage === "reflect"
    ? v3TelemetryFlagsForConfig(ctx.config)
    : (input.stage === "author-general" || input.stage === "author-single") && telemetryEnabled
      ? ["--v3-telemetry-prompt"]
      : []
  const args = [ctx.gnxPath, input.cli, "--", ...input.flags, ...v3SandboxFlagsForArm(ctx.config.arm), ...telemetryFlags]
  const command: V3Command = {
    stage: input.stage,
    file: process.execPath,
    args,
    cwd: ctx.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
  }
  let result: V3CommandResult
  try {
    result = await ctx.transport(command)
  } catch (error) {
    throw new V3ActorError("spawn-failed", `${input.stage}：子进程起不来`, { stage: input.stage, cause: error })
  }
  if (result.timedOut === true) {
    throw new V3ActorError("command-timeout", `${input.stage}：超时 ${input.timeoutMs}ms`, { stage: input.stage })
  }
  if (result.code !== 0) {
    // stderr 全文**不进 message**：它可能带 provider 诊断、宿主路径、私有提示词片段，而
    // message 会流向共享历史的 ERR。尾部只作为结构化诊断挂 `cause.stderrTail`（人看日志
    // 时仍可拿到，ERR 侧只拿码）。
    const stderrTail = redactV3Secrets((result.stderr || result.stdout || "").trim(), input.env).split(/\r?\n/).slice(-20).join("\n").slice(-2400)
    const cause = { exitCode: result.code, ...(stderrTail.length > 0 ? { stderrTail } : {}) }
    // 非零退出的原因**从外面看不出来**（429 / 5xx / ECONNRESET / 额度 / loader 崩溃都可能）。
    // 唯一例外是 CLI 落盘闸自己写的旁档明确说"本次产出被判内容不合格"（结构证据，不是 stderr）；
    // 那种情况才降级为 `candidate-rejected`（可恢复）。缺旁档 / 旁档坏 / 字段不全 ⇒ fatal。
    const rejection = input.rejectionSidecars !== undefined && input.rejectionSidecars.length > 0
      ? await rejectionSignalOf(input.rejectionSidecars)
      : null
    if (rejection !== null) {
      throw new V3ActorError("candidate-rejected", `${input.stage}：${rejection}`, { stage: input.stage, cause })
    }
    throw new V3ActorError(
      "command-failed",
      `${input.stage}：退出码 ${result.code}（原因未知，按 fail closed 处理；stderr 尾部见 cause.stderrTail）`,
      { stage: input.stage, cause },
    )
  }
}

/**
 * 落盘闸旁档 → **"本次产出的内容被判不合格"** 的可信信号（纯读）。
 *
 * 为什么是旁档而不是退出码：`plan-landing` 只在"没产出"分支把 `landing.exitCode` 交给
 * `process.exitCode`，author 侧的质量门拒绝还会把产物清掉并走 exit 1（原因未知），
 * reflect 侧 salvage 则 exit 0——退出码在两臂上**都分不出**"内容不合格"与"链路坏了"。
 * 而 CLI 的落盘闸会把判定写进自己的 harness 旁档（`planWritten` / `admissible` /
 * `terminatedBy` / `drafts` / `finalAttempts` / `error`），旁档由 CLI 自己写、模型看不到、
 * 也不经过 stderr ⇒ 是可信结构证据。
 *
 * 判据（都要**同时**满足结构字段，缺字段就不算信号）：
 * - ① `planWritten === true && admissible === false`：产出了候选但不准入（salvage /
 *   轮次耗尽 / near-degenerate）——也覆盖"计划已落盘但只许诊断"，这类产物**不得进种群**；
 * - ② 仅接受 final 或 turn_cap_draft 两种已知完成状态；未写计划且明确不准入表示被判不合格
 *   后清理掉（author 的质量门路径）；
 * - ③ **模型内容耗尽**：`terminatedBy === "failed"` 且 `error` **逐字等于**
 *   `V3_HARNESS_TURN_CAP_REASONS` 里的某一条（`agent-loop.ts` 的两条固定轮次耗尽原因）。
 *   这是**正向 allowlist**：只认这两条固定文本，其余 error 一律 fatal——包括"模型已出过稿、
 *   之后遇到模块/预算/基础设施故障"的未知新错误（`drafts > 0` 也不能证明失败在内容侧）。
 *   零 draft 但每轮都是错误命令、最终轮次耗尽，同样命中这两条文本 ⇒ 也算内容耗尽。
 *
 * 缺旁档 / 旁档坏 / 字段不全 / error 不在 allowlist ⇒ 返回 null（调用方按 fatal 处理）。
 * 绝不因为"看起来像"就降级：宁可少重试一次，也不能把网络/账本故障当内容问题。
 */
async function rejectionSignalOf(sidecarPaths: readonly string[]): Promise<string | null> {
  for (const path of sidecarPaths) {
    if (!(await pathExists(path))) continue
    let raw: unknown
    try {
      raw = await readJson(path, "落盘闸旁档")
    } catch {
      // 旁档损坏：按"无信号"处理（fatal），不让坏证据换来一次重试
      continue
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue
    const facts = raw as {
      planWritten?: unknown
      admissible?: unknown
      terminatedBy?: unknown
      drafts?: unknown
      finalAttempts?: unknown
      error?: unknown
    }
    const completedDraft = facts.terminatedBy === "final" || facts.terminatedBy === "turn_cap_draft"
    if (completedDraft && facts.planWritten === true && facts.admissible === false) {
      return `落盘闸判定内容不准入（terminatedBy=${String(facts.terminatedBy)}）`
    }
    if (completedDraft && facts.planWritten === false && facts.admissible === false) {
      return `产出的草稿被判不合格后清理（terminatedBy=${facts.terminatedBy}）`
    }
    if (facts.planWritten === false && facts.terminatedBy === "failed" && typeof facts.error === "string") {
      // 逐字相等（不是前缀、不是包含、不看 drafts 数）：只有 agent-loop 的两条固定耗尽原因
      const turnCapReason = (V3_HARNESS_TURN_CAP_REASONS as readonly string[]).find((reason) => facts.error === reason)
      if (turnCapReason !== undefined) {
        return `模型内容耗尽（${turnCapReason}）`
      }
    }
  }
  return null
}

/**
 * 草稿层检查（版本 / 己方牌组 / 版本钉扎 / planId / 对手假设）。
 *
 * **编码为 `candidate-rejected`**：本函数只服务**本次新产出**的草稿（General / Single
 * 各一处调用点），判定的是"这一稿的内容不合格"——换一稿可能好，属唯一可重试面。
 * 外部父代 / loader / 前置 IO 的问题不得走本函数，仍是 `invalid-artifact` 等 fatal 面。
 */
function assertDraftLayer(
  raw: unknown,
  input: { stage: string; what: string; deckCode: string; gameVersion: string; opponentKind: "unknown_deck" | "known_deck"; opponentDeckCode?: string },
): GamePlanV1 {
  // 显式函数类型注解是 TS 把 `reject()` 调用当作断言（never）的必要条件
  const reject: (reason: string) => never = (reason) => {
    throw new V3ActorError("candidate-rejected", `${input.stage}：${input.what} 内容不合格——${reason}`)
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) reject("不是 JSON 对象")
  const plan = raw as GamePlanV1
  if ((plan as { version?: unknown }).version !== "GamePlanV2") reject("不是 GamePlanV2（V3 只采纳 V2）")
  const context = plan.context as { deckCode?: unknown; gameVersion?: unknown; opponent?: { kind?: unknown; deckCode?: unknown } } | undefined
  if (context === undefined || context === null || typeof context !== "object") reject("缺 context")
  if (context.deckCode !== input.deckCode) reject("deckCode 不是本臂卡组")
  if (context.gameVersion !== input.gameVersion) reject("gameVersion 不是钉住版本")
  if (context.opponent?.kind !== input.opponentKind) reject(`对手假设不是 ${input.opponentKind}`)
  if (input.opponentKind === "known_deck" && context.opponent?.deckCode !== input.opponentDeckCode) reject("对手牌组不匹配")
  return plan
}

function assertExpressionLayer(plan: GamePlanV1, ctx: V3PopContext, general = true): void {
  const issues = populationExpressionIssues(plan, ctx.config, ctx.strictV3Control, general)
  if (issues.length) throw new V3ActorError("candidate-rejected", issues.join("; "))
}

function assertExpressionParent(plan: GamePlanV1, expectedId: string, ctx: V3PopContext): void {
  if (!ctx.strictV3Control && ctx.config.arm !== "v4-me-mental") return
  const issues = populationExpressionIssues(plan, ctx.config, ctx.strictV3Control)
  if (issues.length || behaviorIdOf([{ route: "general", plan }], v3ConfigRunIdentityOf(ctx.config)) !== expectedId) {
    throw new V3ActorError("invalid-artifact", `parent does not match the registered expression arm: ${issues.join("; ")}`)
  }
}

/** 读模型自述旁档（可选；给出才校验形状） */
async function readNote(path: string, kind: "author" | "mutation" | "singles"): Promise<{ mechanism?: string; summary?: string; mutationSummary?: string } | null> {
  if (!(await pathExists(path))) return null
  const raw = await readJson(path, `${kind} 自述旁档`)
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new V3ActorError("invalid-artifact", `${kind} 自述旁档不是对象（${path}）`)
  }
  const record = raw as { mechanism?: unknown; summary?: unknown; mutationSummary?: unknown }
  const out: { mechanism?: string; summary?: string; mutationSummary?: string } = {}
  if (typeof record.mechanism === "string") out.mechanism = record.mechanism
  if (typeof record.summary === "string") out.summary = record.summary
  if (typeof record.mutationSummary === "string") out.mutationSummary = record.mutationSummary
  return out
}

/** 把 General +（可选）Singles 写成可装载 portfolio，并返回 artifact */
async function publishGeneralOnly(input: {
  outDir: string
  tag: string
  general: GamePlanV1
  singles: WorkingPortfolio["singles"]
  thoughtSummary: string
  mutationSummary?: string
  /** 本臂受信运行配置（`null` / 缺省 = V3 基线）；身份与 post-freeze 重算同源 */
  identity?: V4RunConfigV1 | null
}): Promise<V3PopArtifact> {
  const dir = resolve(input.outDir)
  const paths = portfolioPlanPaths({ outDir: dir, tag: input.tag, singleLabels: input.singles.map((single: { label: string }) => single.label) })
  await mkdir(dirname(paths.general.abs), { recursive: true })
  await writeFile(paths.general.abs, `${JSON.stringify(input.general, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
  for (const single of input.singles) {
    const path = paths.singles.find((entry: { label: string }) => entry.label === single.label)
    if (path === undefined) throw new V3ActorError("invalid-input", `singles 路径缺 ${single.label}`)
    await mkdir(dirname(path.abs), { recursive: true })
    await writeFile(path.abs, `${JSON.stringify(single.plan, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
  }
  const working: WorkingPortfolio = { general: input.general, singles: input.singles }
  await writePortfolioManifest({ outDir: dir, tag: input.tag, working })
  const manifestPath = join(dir, `portfolio.${input.tag}.json`)
  // 真实 loader 验收（可装载性就是契约）
  const loaded: ResolvedPortfolio = (await loadPortfolioWithValidation(manifestPath)).portfolio
  const layers = [
    { route: "general", plan: loaded.general as object },
    ...loaded.singles.map((single) => ({ route: `single:${single.label}`, plan: single.plan as object })),
  ]
  const artifact: V3PopArtifact = {
    behaviorId: behaviorIdOf(layers, input.identity ?? null),
    dir,
    portfolio: manifestPath,
    plan: loaded.general as GamePlanV1,
    thoughtSummary: input.thoughtSummary,
    mechanism: v3PopulationMechanismOf(loaded.general),
    ...(input.mutationSummary !== undefined ? { mutationSummary: input.mutationSummary } : {}),
  }
  return artifact
}

// ── ① N0 独立 General 起草 ────────────────────────────────────────────────

/**
 * N0：真 `plan:author --unknown` 起草一个**只有 General** 的个体。
 *
 * - **排除表**：`previousMechanisms` 写成 `population.exclude.json` 交给 CLI（纯结构字符串，
 *   不含任何读数）；本代要用不同结构轴 ⇒ 不重复上一代的机制；
 * - **不做候选纸面择一**：一次调用直接产出**一个**可采纳个体（不写"candidates"清单，
 *   也不在多个草稿里挑），这正是种群多样性靠"各自独立起草 + 排除表"而不是靠打分筛的做法；
 * - 模型自述（`summary`）若 CLI 侧写了 `population.author.json` 就采纳，否则留空。
 */
async function runAuthorGeneral(ctx: V3PopContext, input: V3PopAuthorInput): Promise<V3PopArtifact> {
  if (input === null || typeof input !== "object") {
    throw new V3ActorError("invalid-input", "authorGeneral 需要 { generation, index, previousMechanisms, outDir }")
  }
  const generation = requireNonNegativeInt(input.generation, "generation")
  const index = requireNonNegativeInt(input.index, "index")
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  if (!Array.isArray(input.previousMechanisms)) {
    throw new V3ActorError("invalid-input", "previousMechanisms 必须是字符串数组（可为空）")
  }
  const previousMechanisms = input.previousMechanisms.map((entry, i) => requireNonEmpty(entry, `previousMechanisms[${i}]`))
  await assertAbsent(outDir, "authorGeneral 的 outDir")

  const { model, env } = await preflight(ctx, "author")
  const tag = `g${generation}i${index}`
  const stageDir = join(outDir, "stages", "general")
  const draftPath = join(stageDir, "draft.json")
  await mkdir(dirname(stageDir), { recursive: true })
  // 排除表：单独文件交给 CLI（argv 里只出现路径，不把字符串塞进命令行）
  const excludePath = join(outDir, "population.exclude.json")
  await mkdir(dirname(excludePath), { recursive: true })
  const excludePayload: {
    version: "V3PopulationExcludeV1"
    mechanisms: string[]
    stratifiedGuidance?: string
  } = { version: "V3PopulationExcludeV1", mechanisms: previousMechanisms }
  if (input.stratifiedDiversity === true) {
    const deck = DEFAULT_ASSETS_MANAGER.decode(ctx.config.deckCode)
    excludePayload.stratifiedGuidance = buildStratifiedDiversityGuidance({
      slotIndex: index,
      totalSlots: ctx.config.population?.n0 ?? Math.max(index + 1, 1),
      characterIds: deck.characters,
      previousMechanisms,
      ...(input.previousOpeners !== undefined ? { previousOpeners: input.previousOpeners } : {}),
    })
  }
  await writeFile(
    excludePath,
    `${JSON.stringify(excludePayload, null, 2)}\n`,
    "utf-8",
  )

  const flags = [
    ...v3AuthorCliArgs({
      deckCode: ctx.config.deckCode,
      gameVersion: ctx.config.gameVersion,
      model,
      outPath: draftPath,
      authorTurns: v3AuthorTurnsOf(ctx.config),
      identity: v3ConfigRunIdentityOf(ctx.config),
    }),
    // 显式 WP3 flag：机制排除表（只有本模块传；旧臂不传 ⇒ 旧行为不变）
    "--population-exclude", excludePath,
    // 显式 WP3 flag：TH 旁档目标（**CLI 自己写**：只认被采纳 final 的 thoughtSummary，
    // 200–300 计量词 / 非 CoT / 无 V/H；本模块不复述、不代写）
    "--population-author-note", join(outDir, V3_POPULATION_AUTHOR_NOTE),
  ]
  await runCommand(ctx, {
    stage: "author-general",
    cli: popCliPathOf("run-plan-author"),
    flags,
    env,
    timeoutMs: ctx.timeouts.authorMs,
    rejectionSidecars: [`${draftPath}.harness.json`],
  })
  // 内容判定的**可信来源**（旁档由 CLI 落盘闸自己写；非零退出码本身分不出原因，
  // 因此必须在这里补判，见 `rejectionSignalOf` 的注释）。放在读草稿之前：被质量门清理掉的
  // 草稿此时已不存在，先读会误报 missing-artifact（fatal），把可恢复失败误升级。
  const authorRejection = await rejectionSignalOf([`${draftPath}.harness.json`])
  if (authorRejection !== null) {
    throw new V3ActorError("candidate-rejected", `authorGeneral：${authorRejection}`, { stage: "author-general" })
  }
  const general = assertDraftLayer(await readJson(draftPath, "General 草稿"), {
    stage: "author-general",
    what: "General 草稿",
    deckCode: ctx.config.deckCode,
    gameVersion: ctx.config.gameVersion,
    opponentKind: "unknown_deck",
  })
  assertExpressionLayer(general, ctx)
  const notePath = join(outDir, V3_POPULATION_AUTHOR_NOTE)
  const note = await readNote(notePath, "author")
  // TH/公共说明：200–300 计量词（口径同 `measureWordsOf`）；缺或不达标 ⇒ 拒（TH 是公共产物）
  const summaryIssues = v3PublicSummaryIssues(note?.summary)
  if (summaryIssues.length > 0) {
    throw new V3ActorError(
      "candidate-rejected",
      `authorGeneral 必须带公共设计说明 summary（独立文件 ${V3_POPULATION_AUTHOR_NOTE}）：${summaryIssues.join("；")}`,
      { stage: "author-general" },
    )
  }
  // 生产 CLI 写的旁档带 `version` + `planId` + `measuredWords`：带 version 时按完整 schema
  // 验收（防串档 / 防自证读数脱钩）。只带 `summary` 的形态留给注入传输的桩测试。
  const rawNote = await readJson(notePath, "author TH 旁档")
  if (typeof (rawNote as { version?: unknown }).version === "string") {
    const noteIssues = populationAuthorNoteIssues(rawNote, { planId: general.planId })
    if ((rawNote as { carriedForwardFrom?: unknown }).carriedForwardFrom !== undefined) {
      noteIssues.push("authorGeneral 的 TH 旁档不得是 carried-forward：General 起草必须给本轮 final 的公共说明")
    }
    if (noteIssues.length > 0) {
      throw new V3ActorError(
        "candidate-rejected",
        `authorGeneral 的 TH 旁档不合格（${notePath}）：${noteIssues.join("；")}`,
        { stage: "author-general" },
      )
    }
  }
  const artifact = await publishGeneralOnly({
    outDir,
    tag,
    general,
    singles: [],
    thoughtSummary: note?.summary as string,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  // 初代互异：比 **拓扑**（cold start 只有拓扑可比；mutation 才用 behaviorId）
  const topology = v3PopulationTopologyOf(general)
  if (previousMechanisms.includes(artifact.mechanism) || previousMechanisms.includes(topology)) {
    throw new V3ActorError(
      "candidate-rejected",
      `authorGeneral：新手结构与排除表里的机制完全相同（${artifact.mechanism}）——`
        + "排除表要求换一条结构轴，重复起草等于种群退化",
      { stage: "author-general" },
    )
  }
  return artifact
}

// ── ② 单亲 mutation（复用真 reflect --patch，General-only）────────────────

/**
 * 单亲 mutation：真 `plan:reflect --patch` 在**只有 General** 的树上做局部修补。
 *
 * 四条硬约束：
 * 1. 父代必须可装载（真实 loader 过一遍），且必须是 **General-only**（不偷偷扩成双层）；
 * 2. 子代必须**机制真的变了**（结构指纹不同）——"必须有机制改动"这条在这里落实，
 *    不做"改了措辞就算变异"的自欺；
 * 3. `mutationSummary` 必须存在且是 **2–4 句**（模型自述，独立文件
 *    `population.mutation.json`；不从 argv / 读数反推）；
 * 4. `--out` 必须不存在（stage 单独 reserve），产物 `wx` 落盘。
 */
async function runMutate(ctx: V3PopContext, input: V3PopMutateInput): Promise<V3PopArtifact> {
  if (input === null || typeof input !== "object") {
    throw new V3ActorError("invalid-input", "mutate 需要 { generation, neRound, parent, trainingDirs, outDir }")
  }
  const generation = requireNonNegativeInt(input.generation, "generation")
  // 签名保留 `neRound`（NE 子代序号，调度侧同步口径），但 **`--round` 取 generation**：
  // 证据池是 E_g，传 neRound 会让证据与代次错位。
  requireNonNegativeInt(input.neRound, "neRound")
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parentManifest = resolve(requireNonEmpty(input.parent?.portfolio, "parent.portfolio"))
  if (!Array.isArray(input.trainingDirs) || input.trainingDirs.length === 0) {
    throw new V3ActorError("invalid-input", "trainingDirs 不能为空：V3 的证据只来自当轮证据池 E_r")
  }
  const runDirs = input.trainingDirs.map((dir, i) => {
    const value = requireNonEmpty(dir, `trainingDirs[${i}]`)
    if (value.includes(",")) {
      throw new V3ActorError("invalid-input", `trainingDirs[${i}] 含逗号：--run-dir 用逗号分隔目录`)
    }
    return value
  })
  await assertAbsent(outDir, "mutate 的 outDir")

  // ① 父代验收：必须可装载，且只能是 General-only
  const parentLoaded = await loadPortfolioWithValidation(parentManifest)
  if (parentLoaded.portfolio.singles.length > 0) {
    throw new V3ActorError(
      "invalid-input",
      `mutate 的父代必须是 General-only portfolio（实为 ${parentLoaded.portfolio.singles.length} 个 Single）：`
        + "Singles 只在周期/终局用 refreshSingles 刷新，不进 mutation 面",
    )
  }
  // 父代身份**从实树推导**（不依赖调用方传入的摘要字段：V3PopPorts 只保证
  // Pick{dir, portfolio, behaviorId}）
  const parentPlan = parentLoaded.portfolio.general
  assertExpressionParent(parentPlan, input.parent.behaviorId, ctx)

  const { model, env } = await preflight(ctx, "reflect")
  const seedPoolsPath = resolve(ctx.workspaceRoot, requireNonEmpty(ctx.config.seedPoolsPath, "config.seedPoolsPath"))
  const metricSetPath = resolve(ctx.workspaceRoot, requireNonEmpty(ctx.config.metrics?.setPath, "config.metrics.setPath"))
  const metricIds = ctx.config.metrics?.metricIds
  if (!Array.isArray(metricIds) || metricIds.length === 0) {
    throw new V3ActorError("invalid-input", "config.metrics.metricIds 不能为空")
  }
  const tag = `r${generation}` // reflect portfolio mode names the accepted manifest by --round
  // mutate 复用 run-plan-reflect：概率检查点由 reflect 在 `--v3-prob-tool` 下从
  // 系统提示词注入（`v3ProbCheckpointSection`），不再走 V3 永久关闭的 `--note-file`。
  const flags = [
    "--run-dir", runDirs.join(","),
    "--side", String(V3_ACTOR_SIDE),
    // `--round` 选的是证据池 **E_g**（本代 generation），不是 NE 子代序号：
    // 传 neRound 会让证据池与代次错位（E_r 指向不存在的代）。
    "--round", String(generation),
    "--out", outDir,
    "--portfolio", parentManifest,
    "--patch",
    "--turns", String(v3FastTurnsOf(ctx.config)),
    "--evidence", "engine-only",
    "--sequence-fields", "on",
    "--option-sequences", "off",
    "--evolution-v3",
    "--stream",
    "--seed-pools", seedPoolsPath,
    "--metric-set", metricSetPath,
    "--metric-ids", metricIds.join(","),
    "--model", model.model,
    "--max-tokens", String(model.maxTokens ?? V3_ACTOR_DEFAULT_MAX_TOKENS),
    // 显式 WP3 flag：模型自述旁档写到哪（只有本模块传；旧臂不传 ⇒ 旧行为不变）
    "--population-mutation-note", join(outDir, V3_POPULATION_MUTATION_NOTE),
  ]
  // V4 表达力：mutation 面走 `plan:reflect`（已接线 `--evolution-v4`）。能力表若回退，这里
  // 在 spawn 之前抛错——预检已在 runV3PopulationExperiment 入口拦一次，这里是纵深防御。
  const launch = v4ExpressibilityFlagsOf("reflect", v3ConfigRunIdentityOf(ctx.config))
  if (launch.errors.length > 0) throw new V3ActorError("invalid-input", launch.errors.join("\n"))
  flags.push(...launch.args)
  await runCommand(ctx, {
    stage: "reflect",
    cli: popCliPathOf("run-plan-reflect"),
    flags,
    env,
    timeoutMs: ctx.timeouts.reflectMs,
    rejectionSidecars: [join(outDir, "reflect.harness.json")],
  })
  // 同一条可信判据（portfolio 模式的旁档名固定为 `<outDir>/reflect.harness.json`）：
  // salvage / 轮次耗尽 / near-degenerate 的树**不得进种群**，但它是内容问题（可重试）。
  const mutateRejection = await rejectionSignalOf([join(outDir, "reflect.harness.json")])
  if (mutateRejection !== null) {
    throw new V3ActorError("candidate-rejected", `mutate：${mutateRejection}`, { stage: "reflect" })
  }

  // ② 子代验收：可装载 + 仍 General-only + 同牌组/版本
  const childManifest = join(outDir, `portfolio.${tag}.json`)
  const childLoaded = await loadPortfolioWithValidation(childManifest)
  const child = childLoaded.portfolio
  if (child.singles.length > 0) {
    throw new V3ActorError("candidate-rejected", `mutate 的子代出现了 ${child.singles.length} 个 Single：mutation 面只允许 General`)
  }
  if (child.general.context.deckCode !== ctx.config.deckCode) {
    throw new V3ActorError("candidate-rejected", "mutate 的子代不是本臂卡组")
  }
  if (child.general.context.gameVersion !== ctx.config.gameVersion) {
    throw new V3ActorError("candidate-rejected", "mutate 的子代版本钉扎被改动")
  }

  // ③ 机制必须真的变了：用 `v3BehaviorId`（语义层哈希，已忽略 reason/label，但覆盖
  // revise_budget / values / 阈值 / 动作族等一切可执行字段）。**不能**用冷启动的粗 topology
  // 判定——mutation 合法地改预算/阈值而不动意图拓扑，用 topology 会误杀真实变异。
  assertExpressionLayer(child.general, ctx)
  const identity = v3ConfigRunIdentityOf(ctx.config)
  const parentBehaviorId = behaviorIdOf([{ route: "general", plan: parentPlan as object }], identity)
  const childBehaviorId = behaviorIdOf([{ route: "general", plan: child.general as object }], identity)
  const childMechanism = v3PopulationMechanismOf(child.general)
  if (childBehaviorId === parentBehaviorId) {
    throw new V3ActorError(
      "candidate-rejected",
      "mutate 的子代 behaviorId 与父代完全相同：零语义改动（只改了 reason/label 不算变异），拒绝采纳",
      { stage: "reflect" },
    )
  }

  // ④ mutationSummary：模型自述，2–4 句，独立文件
  const note = await readNote(join(outDir, V3_POPULATION_MUTATION_NOTE), "mutation")
  const mutationSummary = note?.mutationSummary
  const summaryIssues = [
    ...v3PublicSummaryIssues(note?.summary),
    ...v3MutationSummaryIssues(mutationSummary),
  ]
  if (summaryIssues.length > 0) {
    throw new V3ActorError(
      "candidate-rejected",
      `mutate 必须带模型的公共说明 summary 与 mutationSummary（独立文件 ${V3_POPULATION_MUTATION_NOTE}）：${summaryIssues.join("；")}`,
      { stage: "reflect" },
    )
  }
  if (note?.mechanism !== undefined && note.mechanism !== childMechanism) {
    throw new V3ActorError(
      "candidate-rejected",
      `mutate 自述旁档的 mechanism（${note.mechanism}）与子代实际结构（${childMechanism}）不一致：自述不得与实际脱钩`,
      { stage: "reflect" },
    )
  }

  return {
    behaviorId: childBehaviorId,
    dir: outDir,
    portfolio: childManifest,
    mechanism: childMechanism,
    plan: child.general as GamePlanV1,
    thoughtSummary: note?.summary as string,
    mutationSummary: mutationSummary as string,
  }
}

// ── ③ Singles 周期/终局刷新（一个 General 对多 Singles 并行）────────────────

/**
 * 父代 artifact 里 **已采纳的公共设计说明（TH）** 的候选文件名。
 *
 * 四种来源都可能当父代：算子（`population.operator.json`，crossover / ME2 的已采纳
 * General）、`authorGeneral`（`population.author.json`）、`mutate`
 * （`population.mutation.json`，reflect 侧写）、刷新自身（`population.singles.json`）。
 * 顺序固定 = 先看当前这棵树自己写的旁档（算子 > 作者），再看 mutation，最后看刷新继承档。
 */
const V3_POP_TH_NOTE_CANDIDATES = [
  "population.operator.json", // crossover / ME2 accepted General
  V3_POPULATION_AUTHOR_NOTE,
  V3_POPULATION_MUTATION_NOTE,
  V3_POPULATION_SINGLES_NOTE,
] as const

/**
 * 从**已落盘的父代 artifact 目录**取已采纳的 TH（refresh 的唯一 TH 来源）。
 *
 * 为什么从磁盘取而不是要调用方传：`V3PopRef` 只保证 `{ dir, portfolio, behaviorId }`，
 * 且 TH 是**被采纳产物的一部分**——重新问模型或让调用方另存一份都会让"这棵树的公共说明"
 * 与"实际这棵树"脱钩。这里只做三步：读旁档 → 判 TH 达标（口径同 CLI）→ 绑 `planId`
 * （旁档必须属于这棵树；内容寻址 ⇒ 同内容同 id，不同树不同 id）。
 *
 * **绝不合成**：三个候选都不可用时直接报错，不拿空串 / 占位文本 / 旧摘要顶替。
 */
async function acceptedThoughtSummaryOf(input: {
  readonly dir: string
  readonly planId: string
}): Promise<{ summary: string; path: string }> {
  const rejected: string[] = []
  for (const name of V3_POP_TH_NOTE_CANDIDATES) {
    const path = join(input.dir, name)
    if (!(await pathExists(path))) continue
    let raw: unknown
    try {
      raw = await readJson(path, `${name} 旁档`)
    } catch (error) {
      rejected.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const record = raw as { summary?: unknown; planId?: unknown }
    const issues = v3PublicSummaryIssues(record.summary)
    if (issues.length > 0) {
      rejected.push(`${name}: ${issues.join("；")}`)
      continue
    }
    if (typeof record.planId === "string" && record.planId !== input.planId) {
      rejected.push(`${name}: planId=${record.planId} 与父代 ${input.planId} 不一致（串档）`)
      continue
    }
    return { summary: record.summary as string, path }
  }
  throw new V3ActorError(
    "missing-artifact",
    `父代目录 ${input.dir} 里没有可用的已采纳 TH 旁档（候选 ${V3_POP_TH_NOTE_CANDIDATES.join(" / ")}）：`
      + "刷新只继承已采纳的公共说明，绝不由代码代写或用草稿顶替"
      + (rejected.length > 0 ? `；不达标者：${rejected.join(" | ")}` : ""),
    { stage: "author-single" },
  )
}

/**
 * manifest 里 general 层的**真实文件路径**（`--general-plan` 要的是计划 JSON，不是 manifest）。
 *
 * `PlanPortfolioV1.generalPlan` 是**相对 manifest 所在目录**的引用（`portfolio.ts` 的装载
 * 口径）；这里按同一口径解析成绝对路径。此前直接把 manifest 路径当 `--general-plan` 传给
 * CLI，CLI 会以 "expected GamePlanV1/GamePlanV2, got PlanPortfolioV1" 拒绝——真实子进程下
 * 这条腿根本跑不通。
 */
function generalPlanPathOf(manifestPath: string, manifest: { generalPlan: string }): string {
  return resolve(dirname(manifestPath), manifest.generalPlan)
}

/**
 * Singles 刷新：以某个 General 为 `--general-plan`，对**每个对手牌组并行**起草 Single，
 * 然后把 General + 全部 Singles 写成**一棵可发布 portfolio**。
 *
 * 纪律：
 * - **只在周期/终局调用**（调度决定节奏，本模块不内嵌策略）；
 * - 并行度 = 对手数（同一份冻结事实：己方牌组 / 版本 / 已定稿 General）；
 * - 任一 Single 失败 ⇒ 整次刷新失败（不发布"少一层"的树：少一层会让路由静默落到 General，
 *   等于悄悄换了被测对象）；
 * - **不重新问、也不重写 General 的 TH**：刷新只继承父代已采纳的那一份（候选见
 *   `V3_POP_TH_NOTE_CANDIDATES`），并把出处（`carriedForwardFrom`）与 `planId` 写进
 *   `population.singles.json`。Single 的起草调用**不传** `--population-author-note`
 *   （传了就等于向模型要一份 General TH），只传 `--population-th-forward` 把既有 TH 摆明；
 * - **父子谱系**：发布树的 general 层必须仍是父代那一棵（planId 相同），刷新不改变
 *   General 身份，只补 Singles。
 */
async function runRefreshSingles(ctx: V3PopContext, input: V3PopRefreshSinglesInput): Promise<V3PopPublishedArtifact> {
  if (input === null || typeof input !== "object") {
    throw new V3ActorError("invalid-input", "refreshSingles 需要 { generation, general, outDir }")
  }
  const generation = requireNonNegativeInt(input.generation, "generation")
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const generalPortfolio = resolve(requireNonEmpty(input.general?.portfolio, "general.portfolio"))
  const generalDir = resolve(requireNonEmpty(input.general?.dir, "general.dir"))
  await assertAbsent(outDir, "refreshSingles 的 outDir")

  // General 必须可装载且确实是 General-only（刷新不改变 General 身份）
  const loaded = await loadPortfolioWithValidation(generalPortfolio)
  if (loaded.portfolio.singles.length > 0) {
    throw new V3ActorError(
      "invalid-input",
      "refreshSingles 的 general 必须是 General-only portfolio（Singles 由本次刷新产生）",
    )
  }
  const generalPlan = loaded.portfolio.general
  assertExpressionParent(generalPlan, input.general.behaviorId, ctx)
  // General 身份从实树推导（输入只保证 Pick{dir, portfolio, behaviorId}）
  const generalPlanId = loaded.portfolio.generalId
  // `--general-plan` 要计划文件，不是 manifest（manifest 会被 CLI 的版本判别直接拒）
  const generalPlanFile = generalPlanPathOf(generalPortfolio, loaded.portfolio.manifest)
  // TH：只继承父代已采纳的那一份（读盘 + 判达标 + 绑 planId），不向模型再要一次
  const carriedTh = await acceptedThoughtSummaryOf({ dir: generalDir, planId: generalPlanId })

  const { model, env } = await preflight(ctx, "author")
  const opponents = v3ActorOpponentsOf(ctx.config)
  if (opponents.length === 0) {
    throw new V3ActorError("invalid-input", "config 没有对手牌组：Singles 刷新无从进行")
  }
  const tag = `g${generation}s`
  const stageRoot = join(outDir, "stages")
  // 只建 stage 的**父目录**：`--evolution-v3` 的 `reserveV3Output` 要求 `--out` 所在目录
  // 不存在（它自己 mkdir），预建同名目录会让 CLI 以 EEXIST 失败。
  await mkdir(stageRoot, { recursive: true })
  const settled = await Promise.allSettled(
    opponents.map(async (opponent) => {
      const stageDir = join(stageRoot, `single-${opponent.label}`)
      await runCommand(ctx, {
        stage: "author-single",
        cli: popCliPathOf("run-plan-author"),
        flags: [
          ...v3AuthorCliArgs({
            deckCode: ctx.config.deckCode,
            gameVersion: ctx.config.gameVersion,
            model,
            outPath: join(stageDir, "draft.json"),
            authorTurns: v3AuthorTurnsOf(ctx.config),
            generalPlanPath: generalPlanFile,
            opponentDeckCode: opponent.deckCode,
            identity: v3ConfigRunIdentityOf(ctx.config),
          }),
          // TH 继承（显式 flag）：Single 侧只做对手特化，不重写 General 公共说明
          "--population-th-forward", carriedTh.path,
        ],
        env,
        timeoutMs: ctx.timeouts.authorMs,
      })
      const plan = assertDraftLayer(await readJson(join(stageDir, "draft.json"), `Single ${opponent.label} 草稿`), {
        stage: "author-single",
        what: `Single ${opponent.label} 草稿`,
        deckCode: ctx.config.deckCode,
        gameVersion: ctx.config.gameVersion,
        opponentKind: "known_deck",
        opponentDeckCode: opponent.deckCode,
      })
      assertExpressionLayer(plan, ctx, false)
      return { label: opponent.label, opponentDeckCode: opponent.deckCode, plan }
    }),
  )
  const failures = settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []))
  if (failures.length > 0) {
    const detail = failures.map((error) => (error instanceof Error ? error.message : String(error))).join("\n")
    throw new V3ActorError(
      "command-failed",
      `refreshSingles：${failures.length}/${opponents.length} 个 Single 刷新失败（不发布少层的树）\n${detail}`,
      { stage: "author-single" },
    )
  }
  const singles: WorkingPortfolio["singles"] = settled.map((outcome) => {
    const value = (outcome as PromiseFulfilledResult<WorkingPortfolio["singles"][number]>).value
    return { label: value.label, opponentDeckCode: value.opponentDeckCode, plan: value.plan }
  })
  // TH 旁档：**继承**记录（文本来自已采纳的父代旁档，出处与 planId 一起留痕；
  // 代码不生成 TH 正文）。
  const note = buildPopulationAuthorNote({
    summary: carriedTh.summary,
    planId: generalPlanId,
    carriedForwardFrom: carriedTh.path,
  })
  try {
    await writeFile(join(outDir, V3_POPULATION_SINGLES_NOTE), `${JSON.stringify(note, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
  } catch (error) {
    throw new V3ActorError(
      "stale-output",
      `refreshSingles 无法写 TH 旁档 ${join(outDir, V3_POPULATION_SINGLES_NOTE)}（不覆盖旧产物）：`
        + `${error instanceof Error ? error.message : String(error)}`,
      { stage: "author-single", cause: error },
    )
  }
  const published = await publishGeneralOnly({
    outDir,
    tag,
    general: generalPlan,
    singles,
    thoughtSummary: carriedTh.summary,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  // 谱系：发布树的 general 层必须仍是父代那一棵（刷新只补 Singles，不改 General 身份）
  if (published.plan.planId !== generalPlan.planId) {
    throw new V3ActorError(
      "layer-mismatch",
      `refreshSingles 发布树的 general.planId=${published.plan.planId} 与父代 ${generalPlan.planId} 不一致：刷新不得换 General`,
      { stage: "author-single" },
    )
  }
  return { ...published, path: published.portfolio, hash: published.behaviorId }
}
