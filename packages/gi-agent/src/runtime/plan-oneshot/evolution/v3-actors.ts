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
 * v3-actors —— V3 演化环的**生产端口实现**（`author` / `revise`），把
 * `v3-cycle.ts` 的 `V3CyclePorts` 里需要真起 CLI 的两条腿接到既有入口上：
 *
 * - `author()`：`plan:author --unknown --evolution-v3`（General）+ 按**唯一对手牌组**
 *   并行 `plan:author --general-plan … --opponent-deck …`（Singles），装配
 *   `PlanPortfolioV1` manifest，用生产 loader 验收后给出 `V3Artifact`；
 * - `revise({ parent, path, … })`：慢环 `plan:rewrite --evolution-v3`、快环
 *   `plan:reflect --evolution-v3 --patch`，两侧都落 `portfolio.r<N>.json`。
 *
 * ## 纪律（每条都有测试，改动前先读这一节）
 *
 * 1. **只认验收过的产物**：命令退出码非 0 / 超时 / 缺产物 / 任一层不是 `GamePlanV2` /
 *    文件内 `planId` 与内容不一致 / 层集合或牌组绑定与父代不同 ⇒ 抛错，**绝不返回半成品**。
 *    验收走生产 loader（`loadPortfolioWithValidation`），不自己重写校验。
 * 2. **试验区绝不读旧产物**：每个 author stage 目录、`plans/*` 可采纳产物、代际 manifest 与
 *    `portfolio.json` 指针，以及 `revise` 的 `--out` 都必须**不存在**（已存在 ⇒ `stale-output`），
 *    跑完只读本次写出的那份 manifest。CLI 侧的 `reserveV3Output`（author 对 `--out` 的父目录、
 *    rewrite/reflect 对 `--out` 目录本身）用的是同一个 EEXIST 口径。
 * 3. **目录由 stage 预留、本模块不预创建**：工厂函数**零 IO**；不建 `budgetDir`、不建
 *    `runDir`、不建任何 stage 目录——author 的每个 stage 目录由 CLI 自己 mkdir-exclusive
 *    预留，`plans/` 由本模块在**验证后** `wx` 落盘时建。本轮没有目录恰恰是"这块是干净的"
 *    的证据。
 * 4. **所有请求走预算**：每个子进程都只拿到 `GI_V3_BUDGET_DIR=<budgetDir>`，且**台账必须
 *    已初始化**（`BudgetLedger.open` 失败即拒），不静默放开额度。
 * 5. **不把父进程配置/池身份/参照路径送给模型**：命令行里只出现己方与对手**牌组分享码**、
 *    本次 General 路径、证据目录与冻结配置路径；`publicOpponents` / `evolutionOpponents`
 *    的冻结树路径（`planPath`）、配置文件路径、池 id 一律不进 argv（有测试逐项断言）。
 * 6. **保守模型设置**：每个角色都显式给 `--model` 与 `--max-tokens`；子进程 env 里把
 *    `OPENAI_MODEL` 钉成同一模型，并要求 `OPENAI_BASE_URL` / `OPENAI_API_KEY`（或显式
 *    `providers` 映射的凭据变量）在**父进程 env 里已存在**——否则 CLI 的 `.env` 兜底会让
 *    端点/模型在背后换供应商。缺凭据 ⇒ `implicit-provider` 报错。
 * 7. **无 shell、逐字传参、跨平台**：`spawn(process.execPath, [gnxPath, cliFile, "--", …])`
 *    （`shell: false`），cwd = `@gi-tcg/agent` 包根；参数里不会有需要 shell 解析的东西，
 *    Windows 与 POSIX 走同一条路径。日志里的凭据值一律打码（`redactV3Secrets`）。
 *
 * ## 与生产 CLI 的契约（改旗标前先读对应 CLI 的 `KNOWN_*_FLAGS`）
 *
 * | 阶段 | 入口 | 关键旗标 | 落盘 |
 * |---|---|---|---|
 * | author-general | `plan:author` | `--unknown --evolution-v3 --deck --game-version --model --max-tokens --turns <authorTurns>（缺省 9，`authorTurns` 可覆盖）--out` | 草稿 `stages/general/draft.json` → 验收后 `plans/general.r0.json` |
 * | author-single | `plan:author` | `--general-plan --opponent-deck … 同上` | 草稿 `stages/single-<label>/draft.json` → 验收后 `plans/single-<label>.r0.json` |
 * | revise-slow | `plan:rewrite` | `--evolution-v3 --portfolio --out --tag r<N> --run-dir … --round <N> --seed-pools --metric-set [--metric-ids] --side 0` | `portfolio.r<N>.json` |
 * | revise-fast | `plan:reflect` | `--evolution-v3 --patch --turns <fastTurns>（默认 8）--evidence engine-only --sequence-fields on --option-sequences off … 同上` | `portfolio.r<N>.json` |
 *
 * ⚠️ **一调用一目录**：`plan:author --evolution-v3` 会 `reserveV3Output(--out, "file")`，即对
 * `dirname(--out)` 做 mkdir-exclusive（`cli/v3-contract-flags.test.ts` 钉了 EEXIST 语义）。
 * 因此 General 与各 Single **不能共用** `plans/`：每个 stage 写进自己独占的
 * `stages/{general,single-<label>}/draft.json`，`plans/` 只放验收后 `wx` 复制出的可采纳产物。
 * 同理 `plan:rewrite` / `plan:reflect`（portfolio 模式）对 `--out` 目录本身做 mkdir-exclusive
 * ⇒ `revise` 的 `--out` 必须是干净且不存在的目录（测试用真 `reserveV3Output` 复核）。
 *
 * ## WP3 复用面
 *
 * 「只起草/刷新 General」「只刷新若干 Single」「只验收一份 manifest」都不需要构造整个
 * actors：`v3ActorOpponentsOf` / `v3ActorModelOf` / `buildV3ChildEnv` /
 * `v3AuthorCliArgs` / `v3SlowReviseCliArgs` / `v3FastReviseCliArgs` /
 * `v3GenerationManifestPath` / `acceptV3PortfolioArtifact` 都是独立小函数。
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  portfolioPlanPaths,
  portfolioTagOf,
  writePortfolioManifest,
  type WorkingPortfolio,
} from "../cli/reflect-portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { loadPortfolioWithValidation, type PlanPortfolioV1, type PortfolioSingleMode, type ResolvedPortfolio } from "../portfolio.js"
import { computePlanId, type PlanIdInput } from "../validate.js"
import { BUDGET_LEDGER_FILENAME, BudgetLedger, V3_BUDGET_DIR_ENV } from "./v3-budget.js"
import {
  V3_AUTHOR_TURNS_DEFAULT,
  V3_AUTHOR_TURNS_MIN,
  V3_FAST_TURNS_DEFAULT,
  V3_REWRITE_TURNS_DEFAULT,
  V3_REWRITE_TURNS_MIN,
  V3_MODEL_DEFAULT_MAX_TOKENS,
  v3EffectiveAuthorTurnsOf,
  v3EffectiveFastTurnsOf,
  v3EffectiveRewriteTurnsOf,
} from "./v3-budget-defaults.js"
// 只留**类型**导入：演员模块的运行时依赖不应包含 v3-config（它会拉进 @gi-tcg/core），
// 否则任何 import 演员模块的冷启动 CLI 都会继承源码模式的 `__name` 冷启动故障。
import { v3ConfigRunIdentityOf, type V3Arm, type V3ConfigV1, type V3ModelRefV1, type V3StrategyProfile } from "./v3-config.js"
import { behaviorIdOf, type V4RunConfigV1 } from "./v4-behavior-id.js"
import { v4ExpressibilityFlagsOf, v4LaunchPreflightErrors } from "./v4-launch-plan.js"
import type { V3Artifact, V3Path, V3PortfolioLayerDiff } from "./v3-cycle.js"

// ── 错误 ──────────────────────────────────────────────────────────────────

/** 失败面（测试与编排器按这个分支，不看文案） */
export type V3ActorErrorCode =
  /** 入参/配置不自洽（缺必填、牌组为空、轮次非法…） */
  | "invalid-input"
  /** 预算台账未初始化（绝不在无预算的情况下起子进程） */
  | "budget-not-initialized"
  /** 端点/模型会由 `.env` 兜底隐式换供应商 */
  | "implicit-provider"
  /** `config.models[*].provider` 没有对应的显式端点映射 */
  | "provider-not-configured"
  /** provider 映射指向的凭据环境变量为空 */
  | "missing-credential"
  /** 定位不到 `@gi-tcg/agent` 包根或仓库 gnx 入口 */
  | "runtime-layout"
  /** 子进程起不来（ENOENT 等） */
  | "spawn-failed"
  /** 子进程退出码非 0（**原因未知**：429/额度/网络/loader 都可能 ⇒ 调用方必须 fail closed） */
  | "command-failed"
  /**
   * **本次产出的候选被内容判据判为不合格**（唯一可重试的 actor 失败面）。
   *
   * 只有三个可信来源，且都**不靠嗅探 stderr**：
   * 1. CLI 落盘闸自己写的 harness 旁档（`planWritten`/`admissible`/`terminatedBy`）表明
   *    "本次产出了候选但被判内容不准入"（含 salvage / 轮次耗尽 / near-degenerate）；
   * 2. 本进程对**本次新产出**的草稿做确定性层检查（`assertDraftLayer`）。
   *
   * （非零退出码**不是**可信来源：429 / 额度 / ECONNRESET / loader 故障与内容拒绝在
   * 进程边界上不可区分，一律 `command-failed` = fatal。）
   *
   * 外部父代 / loader / 前置 IO 的问题**不得**用本码（那属于 `invalid-artifact` 等 fatal 面）。
   */
  | "candidate-rejected"
  /** 子进程超时被杀 */
  | "command-timeout"
  /** 预期产物不存在（"缺产物绝不采纳"） */
  | "missing-artifact"
  /** 试验区里已有旧产物（绝不读、绝不覆盖） */
  | "stale-output"
  /** 产物装载/校验失败（loader 报错） */
  | "invalid-artifact"
  /** 产物里有非 `GamePlanV2` 的层（V1 绝不采纳） */
  | "plan-version"
  /** 层集合 / 牌组绑定与预期不一致（换层、掉层、换绑定） */
  | "layer-mismatch"
  /** 文件内 `planId` 与内容不一致（产物自相矛盾） */
  | "planid-mismatch"

export interface V3ActorErrorOptions {
  /** 出错的阶段（便于编排器定位是哪个子进程） */
  readonly stage?: V3ActorStage
  readonly cause?: unknown
}

/** V3 actor 的唯一错误类型：`code` 是判据，`message` 只给人看 */
export class V3ActorError extends Error {
  readonly code: V3ActorErrorCode
  readonly stage: V3ActorStage | undefined

  constructor(code: V3ActorErrorCode, message: string, options: V3ActorErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = "V3ActorError"
    this.code = code
    this.stage = options.stage
  }
}

// ── 常量 ──────────────────────────────────────────────────────────────────

/** 起草阶段在 run 目录下的直属目录名（`<runDir>/author`） */
export const V3_AUTHOR_STAGE_DIRNAME = "author" as const
/** r0 的产物 tag（与 `portfolioTagOf` 同形：`r<round>`） */
export const V3_AUTHOR_TAG = "r0" as const
/** 本臂固定只反思/重写一侧（V3 的单臂设定：己方 = side 0） */
export const V3_ACTOR_SIDE = 0 as const
/**
 * 缺省单次输出上限。与三个 CLI 的缺省值同源（`V3_MODEL_DEFAULT_MAX_TOKENS` = 65536），
 * 这里保留一个 actor 侧名字是为了"每次调用都显式给上限"，不依赖 CLI 侧缺省值漂移。
 * 思考 token 计入输出上限 ⇒ 不要为了省 token 把它压低（长推理会以 `length` 截断）。
 */
export const V3_ACTOR_DEFAULT_MAX_TOKENS = V3_MODEL_DEFAULT_MAX_TOKENS
/**
 * 起草 harness 的**缺省**轮次（配置 `authorTurns` 未写时生效）。
 *
 * 下限仍是 3（`route_compare → draft → final`）；缺省给 9 是给格式纠正留余量
 * （实测默认 3 轮交不出合格草稿）。同组各臂由 `v3ComparisonErrors` 强制同一生效值。
 */
export const V3_AUTHOR_TURNS = V3_AUTHOR_TURNS_DEFAULT
/** 快环 patch 与种群 mutation 的默认轮次。 */
export const V3_FAST_TURNS = V3_FAST_TURNS_DEFAULT
/** 慢环 rewrite 的默认轮次。 */
export const V3_REWRITE_TURNS = V3_REWRITE_TURNS_DEFAULT

/** 生效的慢环轮次；非法配置在启动子进程前拒绝。 */
export function v3RewriteTurnsOf(config: V3ConfigV1): number {
  try {
    return v3EffectiveRewriteTurnsOf(config)
  } catch (error) {
    throw new V3ActorError("invalid-input", error instanceof Error ? error.message : String(error))
  }
}

/** 生效的快环轮次；非法配置在启动子进程前拒绝。 */
export function v3FastTurnsOf(config: V3ConfigV1): number {
  try {
    return v3EffectiveFastTurnsOf(config)
  } catch (error) {
    throw new V3ActorError("invalid-input", error instanceof Error ? error.message : String(error))
  }
}

/**
 * 生效的 author 起草轮次：`config.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT`。
 *
 * **fail closed**：手工构造的配置可能绕过 `parseV3Config`，这里再挡一次；下限 3 是
 * 协议硬要求，不是建议值。
 */
export function v3AuthorTurnsOf(config: V3ConfigV1): number {
  try {
    return v3EffectiveAuthorTurnsOf(config)
  } catch (error) {
    throw new V3ActorError("invalid-input", error instanceof Error ? error.message : String(error))
  }
}

/** 缺省超时（实测长推理单轮可达 20-40 分钟；起草/重写要跑多轮） */
export const V3_DEFAULT_TIMEOUTS = {
  authorMs: 4 * 60 * 60 * 1000,
  rewriteMs: 6 * 60 * 60 * 1000,
  reflectMs: 3 * 60 * 60 * 1000,
} as const

/** 失败日志只留尾部若干行（避免把整份 transcript 抛进编排器日志） */
const OUTPUT_TAIL_LINES = 40

// ── 命令传输（真 spawn / 测试 mock 共用同一份规格）─────────────────────────

/** 阶段名（错误定位与 mock 分支用） */
export type V3ActorStage = "author-general" | "author-single" | "rewrite" | "reflect"

/** 一次子进程调用的**完整规格**：可执行文件、逐字 argv、cwd、env、超时 */
export interface V3Command {
  readonly stage: V3ActorStage
  /** 可执行文件（生产路径恒为 `process.execPath`，即"node + 仓库 gnx"里的 node） */
  readonly file: string
  /** 逐字传递的 argv（`shell: false`） */
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}

export interface V3CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  /** 超时被杀的进程：`code` 无意义 */
  readonly timedOut?: boolean
}

/** 命令传输端口（缺省 = 真子进程；测试注入 mock 记录 argv 并就地写产物） */
export type V3CommandTransport = (command: V3Command) => Promise<V3CommandResult>

// ── 模型与对手 ────────────────────────────────────────────────────────────

/** 一个角色实际会用的模型解析结果（provider 是显式路由，不是提示词内容） */
export interface V3ActorModel {
  /** 五个角色与 `V3ModelsV1` 的键一一对应（`reflect`/`rewrite`/`metaInsight`/`crossover` 缺省回退 `author`） */
  readonly role: "author" | "reflect" | "rewrite" | "metaInsight" | "crossover"
  readonly model: string
  readonly maxTokens: number
  readonly provider?: string
}

/**
 * 角色 → 实际模型（`reflect` / `rewrite` 缺省回退 `author`，与 `V3ModelsV1` 同义）。
 *
 * **fail closed**：模型名必须非空；`maxTokens` 若不合法就报错（不静默取 0）。
 */
export function v3ActorModelOf(config: V3ConfigV1, role: V3ActorModel["role"]): V3ActorModel {
  const fallback = config.models?.author
  const ref: V3ModelRefV1 | undefined = config.models?.[role] ?? fallback
  if (ref === undefined) {
    throw new V3ActorError("invalid-input", `config.models.author 必填（角色 ${role} 无可用模型）`)
  }
  const model = typeof ref.model === "string" ? ref.model.trim() : ""
  if (model.length === 0) {
    throw new V3ActorError("invalid-input", `config.models.${role}.model 必须是非空字符串`)
  }
  const maxTokens = ref.maxTokens ?? V3_ACTOR_DEFAULT_MAX_TOKENS
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new V3ActorError("invalid-input", `config.models.${role}.maxTokens 必须是 ≥1 的整数（实为 ${JSON.stringify(ref.maxTokens)}）`)
  }
  const provider = typeof ref.provider === "string" ? ref.provider.trim() : ""
  return {
    role,
    model,
    maxTokens,
    ...(provider.length > 0 ? { provider } : {}),
  }
}

/** 一个**唯一对手牌组**（多组对手里同牌组只起草一棵 Single） */
export interface V3ActorOpponent {
  /** portfolio 层键（= 该牌组第一个对手的 id；非空、不含 ':'、全局唯一） */
  readonly label: string
  readonly deckCode: string
  /** 共用该牌组的对手 ref id（按配置顺序；审计用） */
  readonly opponentIds: readonly string[]
}

/**
 * `config.evolutionOpponents`（多组）→ **按唯一对手牌组**去重的起草清单。
 *
 * 为什么按牌组去重：Single 层是"针对某个对手牌组的专属树"，同一牌组多棵冻结树只是
 * 同一路由键下的重复用例，起草两次会得到两份 planRef 争同一个 `opponentDeckCode`
 * （manifest 里就是非法绑定）。label 取该牌组**第一个**对手的 id（配置顺序确定），
 * 保证 `plans/single.<label>.r0.json` 与 `single:<label>` 层前缀稳定可复现。
 */
export function v3ActorOpponentsOf(config: V3ConfigV1): readonly V3ActorOpponent[] {
  const groups = config.evolutionOpponents ?? []
  if (groups.length === 0) {
    throw new V3ActorError("invalid-input", "config.evolutionOpponents 必须至少有一组对手（Single 层没有对手牌组可起草）")
  }
  const byDeck = new Map<string, { label: string; opponentIds: string[] }>()
  for (const group of groups) {
    for (const opponent of group.opponents ?? []) {
      const deck = typeof opponent?.deckCode === "string" ? opponent.deckCode.trim() : ""
      const id = typeof opponent?.id === "string" ? opponent.id.trim() : ""
      if (deck.length === 0 || id.length === 0) {
        throw new V3ActorError("invalid-input", `config.evolutionOpponents(${group.id}) 的对手必须有非空 id 与 deckCode`)
      }
      if (id.includes(":") || id.length === 0) {
        throw new V3ActorError("invalid-input", `对手 id ${JSON.stringify(id)} 不能为空也不能含 ':'（要进 ruleRef 层前缀）`)
      }
      const existing = byDeck.get(deck)
      if (existing === undefined) byDeck.set(deck, { label: id, opponentIds: [id] })
      else existing.opponentIds.push(id)
    }
  }
  if (byDeck.size === 0) {
    throw new V3ActorError("invalid-input", "config.evolutionOpponents 里没有任何对手（Single 层无从起草）")
  }
  const labels = new Set<string>()
  const out: V3ActorOpponent[] = []
  for (const [deckCode, entry] of byDeck) {
    if (labels.has(entry.label)) {
      throw new V3ActorError("invalid-input", `Single 层 label ${JSON.stringify(entry.label)} 重复（label 要唯一，否则 manifest 层键冲突）`)
    }
    labels.add(entry.label)
    out.push({ label: entry.label, deckCode, opponentIds: [...entry.opponentIds] })
  }
  return out
}

/** 训练/守卫对手的牌组（审计用；与 `config.evolutionOpponents` 同源） */
export function v3ActorEvolutionDeckCodesOf(config: V3ConfigV1): readonly string[] {
  return (config.evolutionOpponents ?? []).flatMap((group) => (group.opponents ?? []).map((opponent) => opponent.deckCode))
}

// ── 子进程环境（预算 + 显式模型 + 关掉隐式换供应商）───────────────────────

/** `config.models[*].provider` 的显式端点映射（缺省 = 用父进程 env 的端点） */
export interface V3ProviderEndpoint {
  readonly baseUrl: string
  /** 该 provider 的 API key 环境变量名（值从父进程 env 读，不进 argv、不进日志） */
  readonly apiKeyEnv: string
}

export interface V3ChildEnvInput {
  /** 父进程 env（缺省 `process.env`） */
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly budgetDir: string
  readonly model: V3ActorModel
  readonly providers?: Readonly<Record<string, V3ProviderEndpoint>>
}

function nonEmptyEnvValue(env: NodeJS.ProcessEnv, name: string): string | null {
  const raw = env[name]
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * 子进程 env：继承父进程 + `GI_V3_BUDGET_DIR` + 钉死 `OPENAI_MODEL`，并按 provider 解析端点。
 *
 * 三条硬口径：
 * 1. **预算**：`GI_V3_BUDGET_DIR` 由本函数写入（调用方不许自己拼 env 绕过）；
 * 2. **显式模型**：`OPENAI_MODEL` = 角色模型（CLI 里 `author` / `?? OPENAI_MODEL` 那些
 *    兜底分支因此不再可能指向别的模型）；
 * 3. **关掉隐式换供应商**：`OPENAI_BASE_URL` 与 `OPENAI_API_KEY` 必须在**父进程 env** 里
 *    已存在（或由 `providers[provider]` 明确给出），否则 CLI 的 `loadDotEnvFallback()`
 *    会从 `packages/gi-agent/.env` 补齐另一套端点——那等于背着实验换供应商，直接拒。
 */
export function buildV3ChildEnv(input: V3ChildEnvInput): NodeJS.ProcessEnv {
  const base = input.baseEnv ?? process.env
  const budgetDir = typeof input.budgetDir === "string" ? input.budgetDir.trim() : ""
  if (budgetDir.length === 0) {
    throw new V3ActorError("invalid-input", "budgetDir 必须是非空字符串（每个子进程都要拿到 GI_V3_BUDGET_DIR）")
  }
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string") env[key] = value
  }
  env[V3_BUDGET_DIR_ENV] = resolve(budgetDir)
  env.OPENAI_MODEL = input.model.model

  const provider = input.model.provider
  if (provider !== undefined) {
    const endpoint = input.providers?.[provider]
    if (endpoint === undefined) {
      throw new V3ActorError(
        "provider-not-configured",
        `config.models.${input.model.role}.provider=${JSON.stringify(provider)} 没有显式端点映射：`
          + "请在 createV3Actors 的 providers 里给出 { baseUrl, apiKeyEnv }（不接受让 CLI 自己猜端点）",
      )
    }
    const apiKey = nonEmptyEnvValue(base, endpoint.apiKeyEnv)
    if (apiKey === null) {
      throw new V3ActorError(
        "missing-credential",
        `provider ${JSON.stringify(provider)} 需要环境变量 ${endpoint.apiKeyEnv}，但父进程 env 里没有它（值不打印）`,
      )
    }
    env.OPENAI_BASE_URL = endpoint.baseUrl
    env.OPENAI_API_KEY = apiKey
    return env
  }

  if (nonEmptyEnvValue(base, "OPENAI_BASE_URL") === null || nonEmptyEnvValue(base, "OPENAI_API_KEY") === null) {
    throw new V3ActorError(
      "implicit-provider",
      "OPENAI_BASE_URL / OPENAI_API_KEY 未在父进程 env 里显式给出：CLI 会回落到 packages/gi-agent/.env 的"
        + "另一套端点（隐式换供应商）。请在编排器里显式设置这两个变量，或用 config.models[*].provider + providers 映射",
    )
  }
  return env
}

/** 凭据打码：把 env 里看起来像密钥的值从任意文本中抹掉（日志/错误消息一律经它） */
export function redactV3Secrets(text: string, env: NodeJS.ProcessEnv): string {
  let out = text
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || value.length < 8) continue
    if (!/(API_KEY|_KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    out = out.split(value).join(`[redacted:${key}]`)
  }
  return out
}

function tailOf(text: string, lines = OUTPUT_TAIL_LINES): string {
  const trimmed = text.replace(/\r\n/g, "\n").trim()
  if (trimmed.length === 0) return "（空）"
  return trimmed.split("\n").slice(-lines).join("\n")
}

// ── 路径与 argv 构造（纯函数；WP3 复用）────────────────────────────────────

/** 一次 CLI 调用的 argv（不含 gnx/CLI 前缀；`v3SpawnArgsOf` 负责拼） */
export interface V3AuthorCommandInput {
  readonly deckCode: string
  readonly gameVersion: string
  readonly model: V3ActorModel
  /** `--out <plan.json>` */
  readonly outPath: string
  /** `--turns`：缺省用 `V3_AUTHOR_TURNS_DEFAULT`（9），配置 `authorTurns` 覆盖；下限 3 */
  readonly authorTurns?: number
  /** 给了就是 Single 起草（`--general-plan` + `--opponent-deck`），否则是 General 起草（`--unknown`） */
  readonly generalPlanPath?: string
  readonly opponentDeckCode?: string
  /** 臂 B/C/D：启用 V3 提示词矛盾条款修正 */
  readonly v3PromptFix?: boolean
  /** 臂 C：允许 Single 层 `opening.chooseActive` 无 `when` 默认首发覆盖 */
  readonly v3DefaultOpener?: boolean
  /** 臂 D：Single 层以自包含独立 `GamePlanV2` 起草（`--v3-independent-single`，禁用 `--general-plan`） */
  readonly independentSingle?: boolean
  /**
   * 本臂受信运行配置（`null` / 缺省 = V3 基线）。
   *
   * 声明了 V4 静态能力 ⇒ 追加 `--evolution-v4`（三段命令均已接线）。`v4-launch-plan` 的
   * 能力表若回退，则**在 spawn 之前**抛错——不允许"提示词还是旧口径"却按 V4 身份记账。
   */
  readonly identity?: V4RunConfigV1 | null
}

/**
 * `plan:author --evolution-v3` 的 argv（General 与 Single 共用一个构造器，避免两处漂移）。
 *
 * 为什么不把 `publicOpponents` / `evolutionOpponents` 的 `planPath` 传进去：V3 的起草
 * 只允许看到**己方卡组**与**对手牌组**；对手冻结树是测量参照，泄露给模型等于把评分树
 * 喂进候选生成（口径污染）。
 */
export function v3AuthorCliArgs(input: V3AuthorCommandInput): string[] {
  const deckCode = requireNonEmpty(input.deckCode, "deckCode")
  const gameVersion = requireNonEmpty(input.gameVersion, "gameVersion")
  const outPath = requireNonEmpty(input.outPath, "outPath")
  const authorTurns = input.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT
  if (!Number.isInteger(authorTurns) || authorTurns < V3_AUTHOR_TURNS_MIN) {
    throw new V3ActorError(
      "invalid-input",
      `authorTurns 必须是 ≥${V3_AUTHOR_TURNS_MIN} 的整数（实为 ${JSON.stringify(input.authorTurns)}）：`
        + "route_compare → draft → final 至少三轮",
    )
  }
  const args = ["--deck", deckCode]
  if (input.independentSingle === true) {
    if (input.generalPlanPath !== undefined) {
      throw new V3ActorError("invalid-input", "independentSingle 模式下不得传 generalPlanPath")
    }
    args.push("--opponent-deck", requireNonEmpty(input.opponentDeckCode ?? "", "opponentDeckCode"))
    args.push("--v3-independent-single")
  } else if (input.generalPlanPath !== undefined || input.opponentDeckCode !== undefined) {
    args.push("--general-plan", requireNonEmpty(input.generalPlanPath ?? "", "generalPlanPath"))
    args.push("--opponent-deck", requireNonEmpty(input.opponentDeckCode ?? "", "opponentDeckCode"))
  } else {
    args.push("--unknown")
  }
  args.push(
    "--evolution-v3",
    "--stream",
    // 与 CLI 的 evolution-v3 前置条件逐项显式对齐（不依赖缺省值）
    "--sequence-fields", "on",
    "--option-sequences", "off",
    "--turns", String(authorTurns),
    "--game-version", gameVersion,
    "--model", input.model.model,
    "--max-tokens", String(input.model.maxTokens),
    "--out", outPath,
  )
  if (input.v3PromptFix === true) args.push("--v3-prompt-fix")
  if (input.v3DefaultOpener === true && input.independentSingle !== true) args.push("--v3-default-opener")
  const launch = v4ExpressibilityFlagsOf("author", input.identity ?? null)
  if (launch.errors.length > 0) throw new V3ActorError("invalid-input", launch.errors.join("\n"))
  args.push(...launch.args)
  return args
}

/** 一次演化修订调用的 argv 输入（快慢两环共用同一批冻结事实） */
export interface V3ReviseCommandInput {
  /** 父代 manifest（`--portfolio`；loader 会按 manifest 所在目录解析相对 planRef） */
  readonly parentManifestPath: string
  /** 本次产物目录（`--out`；必须不存在） */
  readonly outDir: string
  /** 产物 tag（`r<N>`；两层都写 `portfolio.<tag>.json`） */
  readonly tag: string
  readonly round: number
  readonly runDirs: readonly string[]
  readonly seedPoolsPath: string
  readonly metricSetPath: string
  readonly metricIds: readonly string[]
  readonly model: V3ActorModel
  /** 快环轮次；慢环忽略。未写时使用生产默认值。 */
  readonly fastTurns?: number
  /** 慢环轮次；快环忽略。未写时使用与 author 一致的默认值。 */
  readonly rewriteTurns?: number
  /** 臂 B/C/D：启用 V3 提示词矛盾条款修正 */
  readonly v3PromptFix?: boolean
  /** 臂 C：允许 Single 层 `opening.chooseActive` 无 `when` 默认首发覆盖 */
  readonly v3DefaultOpener?: boolean
  /** 本臂受信运行配置（`null` / 缺省 = V3 基线）；声明了 V4 能力而命令未接线 ⇒ spawn 前抛错 */
  readonly identity?: V4RunConfigV1 | null
}

function revisionFlagTail(input: V3ReviseCommandInput): string[] {
  const args = ["--evolution-v3", "--stream"]
  if (input.v3PromptFix === true) args.push("--v3-prompt-fix")
  if (input.v3DefaultOpener === true) args.push("--v3-default-opener")
  args.push("--seed-pools", requireNonEmpty(input.seedPoolsPath, "seedPoolsPath"))
  args.push("--metric-set", requireNonEmpty(input.metricSetPath, "metricSetPath"))
  if (input.metricIds.length > 0) args.push("--metric-ids", input.metricIds.join(","))
  args.push("--model", input.model.model, "--max-tokens", String(input.model.maxTokens))
  return args
}

function revisionCommonFlags(input: V3ReviseCommandInput): string[] {
  const runDirs = normaliseRunDirs(input.runDirs)
  return [
    "--run-dir", runDirs.join(","),
    "--side", String(V3_ACTOR_SIDE),
    "--round", String(requireRound(input.round)),
    "--out", requireNonEmpty(input.outDir, "outDir"),
  ]
}

/**
 * 慢环（`plan:rewrite --evolution-v3`）的 argv：分层全量重写，落 `portfolio.r<N>.json`。
 *
 * `--tag r<N>` 与 `--round N` 必须同时给：前者定产物名（`writePortfolioManifest` 的
 * `portfolio.<tag>.json`），后者定证据池 `E_N` 与 lineage 代次。
 */
export function v3SlowReviseCliArgs(input: V3ReviseCommandInput): string[] {
  const args = revisionCommonFlags(input)
  args.push("--portfolio", requireNonEmpty(input.parentManifestPath, "parentManifestPath"))
  args.push("--tag", requireNonEmpty(input.tag, "tag"))
  const rewriteTurns = input.rewriteTurns ?? V3_REWRITE_TURNS_DEFAULT
  if (!Number.isInteger(rewriteTurns) || rewriteTurns < V3_REWRITE_TURNS_MIN) {
    throw new V3ActorError("invalid-input", `rewriteTurns 必须是 ≥${V3_REWRITE_TURNS_MIN} 的整数（实为 ${JSON.stringify(input.rewriteTurns)}）`)
  }
  args.push("--turns", String(rewriteTurns))
  args.push(...revisionFlagTail(input))
  const launch = v4ExpressibilityFlagsOf("rewrite", input.identity ?? null)
  if (launch.errors.length > 0) throw new V3ActorError("invalid-input", launch.errors.join("\n"))
  args.push(...launch.args)
  return args
}

/**
 * 快环（`plan:reflect --evolution-v3 --patch`）的 argv：局部修补，同样落
 * `portfolio.r<N>.json`（生产 `writePortfolioManifest` 按 `--round` 推出的 tag）。
 *
 * `--evidence engine-only` / `--sequence-fields on` / `--option-sequences off` 是
 * `--evolution-v3` 的前置条件，显式写出来而不是依赖 reflect 的缺省值（reflect 的
 * `--sequence-fields` 缺省是 **off**，跟 author 不同）。
 */
export function v3FastReviseCliArgs(input: V3ReviseCommandInput): string[] {
  const args = revisionCommonFlags(input)
  const fastTurns = input.fastTurns ?? V3_FAST_TURNS_DEFAULT
  if (!Number.isInteger(fastTurns) || fastTurns < 3) throw new V3ActorError("invalid-input", `fastTurns 必须是 ≥3 的整数（实为 ${JSON.stringify(input.fastTurns)}）`)
  args.push("--portfolio", requireNonEmpty(input.parentManifestPath, "parentManifestPath"))
  args.push(
    "--patch",
    "--turns", String(fastTurns),
    "--evidence", "engine-only",
    "--sequence-fields", "on",
    "--option-sequences", "off",
  )
  args.push(...revisionFlagTail(input))
  const launch = v4ExpressibilityFlagsOf("reflect", input.identity ?? null)
  if (launch.errors.length > 0) throw new V3ActorError("invalid-input", launch.errors.join("\n"))
  args.push(...launch.args)
  return args
}

/** 产物 manifest 路径（与 `writePortfolioManifest` 的代际文件名逐字节一致） */
export function v3GenerationManifestPath(outDir: string, tag: string): string {
  return join(requireNonEmpty(outDir, "outDir"), `portfolio.${requireNonEmpty(tag, "tag")}.json`)
}

/** 当前代 portfolio 指针（`portfolio.json`；生产侧由 `writePortfolioManifest` 覆写） */
export function v3PortfolioPointerPath(outDir: string): string {
  return join(requireNonEmpty(outDir, "outDir"), "portfolio.json")
}

/** 起草草稿的文件名（每个 stage 目录里只有一个） */
export const V3_AUTHOR_DRAFT_FILENAME = "draft.json" as const

/**
 * 一次 `plan:author` 调用的**独占输出位**。
 *
 * ⚠️ 为什么必须一调用一个目录：`plan:author` 在 `--evolution-v3` 下会
 * `reserveV3Output(args.out, "file")`，即对 **`dirname(--out)` 做 mkdir-exclusive**
 * （已存在 ⇒ EEXIST，见 `cli/v3-contract-flags.test.ts`）。General 与各 Single 若共用
 * 同一个目录，General 成功之后每个 Single 都必失败——所以每个 stage 位独占
 * `<authorDir>/stages/{general,single-<label>}/draft.json`，目录仍由 CLI 自己 reserve
 * （本模块不预创建），`--out` 文件的**直属目录**恰恰就是那个独占目录。
 */
export interface V3AuthorStageSlot {
  /** `null` = General 起草 */
  readonly label: string | null
  /** 该 stage 独占的目录（由 CLI `reserveV3Output(dirname(out), …)` 预留） */
  readonly dir: string
  /** `--out <dir>/draft.json` */
  readonly out: string
}

/** 各 stage 的独占输出位（General 在前，Singles 按给定 label 顺序） */
export function v3AuthorStageSlotsOf(authorDir: string, labels: readonly string[]): {
  readonly general: V3AuthorStageSlot
  readonly singles: readonly V3AuthorStageSlot[]
  readonly all: readonly V3AuthorStageSlot[]
} {
  const root = join(requireNonEmpty(authorDir, "authorDir"), "stages")
  const general: V3AuthorStageSlot = {
    label: null,
    dir: join(root, "general"),
    out: join(root, "general", V3_AUTHOR_DRAFT_FILENAME),
  }
  const singles = labels.map((label) => {
    const safe = requireFilesystemSafeLabel(label)
    const dir = join(root, `single-${safe}`)
    return { label, dir, out: join(dir, V3_AUTHOR_DRAFT_FILENAME) }
  })
  return { general, singles, all: [general, ...singles] }
}

/** label 要进目录名 ⇒ 只接受 V3 id 形态（不夹带分隔符 / 上跳 / 控制字符） */
function requireFilesystemSafeLabel(label: string): string {
  const value = requireNonEmpty(label, "single label")
  const hasControl = [...value].some((char) => (char.codePointAt(0) ?? 0) < 0x20)
  if (value.includes(":") || /[\\/]/.test(value) || value === "." || value === ".." || hasControl) {
    throw new V3ActorError("invalid-input", `single label ${JSON.stringify(value)} 不能进目录名（含分隔符/上跳/控制字符或 ':'）`)
  }
  return value
}


function requireNonEmpty(value: string, name: string): string {
  const trimmed = typeof value === "string" ? value.trim() : ""
  if (trimmed.length === 0) throw new V3ActorError("invalid-input", `${name} 必须是非空字符串`)
  return trimmed
}

function requireRound(round: number): number {
  if (!Number.isSafeInteger(round) || round < 0) {
    throw new V3ActorError("invalid-input", `round 必须是 ≥0 的整数（实为 ${JSON.stringify(round)}）`)
  }
  return round
}

/**
 * 证据目录列表（`--run-dir a,b`）。
 *
 * 逗号是 CLI 的分隔符 ⇒ 任何一段自带逗号都会被静默切成两个不存在的目录（证据审核失败，
 * 但错误信息指向"目录为空"而不是"路径里有逗号"）。这里直接拒，不做兜底。
 */
function normaliseRunDirs(runDirs: readonly string[]): string[] {
  if (!Array.isArray(runDirs) || runDirs.length === 0) {
    throw new V3ActorError("invalid-input", "trainingDirs 不能为空：V3 的证据只来自当轮证据池 E_r 的批跑产物")
  }
  return runDirs.map((dir, index) => {
    const value = requireNonEmpty(dir, `trainingDirs[${index}]`)
    if (value.includes(",")) {
      throw new V3ActorError("invalid-input", `trainingDirs[${index}] 含逗号：--run-dir 用逗号分隔目录，路径里不能有逗号（${value}）`)
    }
    return value
  })
}

// ── 产物验收（WP3 复用）───────────────────────────────────────────────────

/** 一份被验收过的 portfolio：来源路径 + 可追溯 id + 交给 cycle 的 artifact */
export interface V3AcceptedPortfolio {
  readonly manifestPath: string
  readonly manifest: PlanPortfolioV1
  readonly portfolioId: string
  readonly generalId: string
  readonly labels: readonly string[]
  /** label → 绑定对手牌组（manifest 原文） */
  readonly decks: Readonly<Record<string, string>>
  /** label → 该层 planId */
  readonly planIds: Readonly<Record<string, string>>
  /** label → Single 路由模式 */
  readonly modes: Readonly<Record<string, PortfolioSingleMode>>
  readonly commonGameVersion: string
  readonly artifact: V3Artifact
}

export interface V3AcceptPortfolioInput {
  readonly manifestPath: string
  readonly expectedGameVersion: string
  /** 期望的层集合（缺省 = 只做自洽校验，不比对层） */
  readonly expectedLabels?: readonly string[]
  /** 期望的牌组绑定（缺省 = 不比对） */
  readonly expectedDecks?: Readonly<Record<string, string>>
  /** 期望的 Single 路由模式映射（缺省 = 不比对） */
  readonly expectedModes?: Readonly<Record<string, PortfolioSingleMode>>
  /**
   * 本臂的受信运行配置（`null` / 缺省 = V3 基线）。
   *
   * 验收产出的 `behaviorId` 必须与 post-freeze 重算同源：两边都经 `behaviorIdOf(layers, …)`。
   * 传了配置就按它算；不传而树里带 V4 字段时自动按字段推导（仍不回退 V3 身份）。
   */
  readonly identity?: V4RunConfigV1 | null
}

/** `v3BehaviorId` 的输入层：General + 各 `single:<label>`（独立模式标 `:independent`，顺序不影响 id） */
export function v3PortfolioLayersOf(portfolio: ResolvedPortfolio): { route: string; plan: object }[] {
  return [
    { route: "general", plan: portfolio.general },
    ...portfolio.singles.map((single) => ({
      route: single.mode === "independent" ? `single:${single.label}:independent` : `single:${single.label}`,
      plan: single.plan,
    })),
    ...(portfolio.generalRoutes ?? []).map((route) => ({ route: `general-route:${route.label}`, plan: {} })),
  ]
}

function planVersionOf(plan: unknown): string {
  if (typeof plan !== "object" || plan === null) return ""
  const version = (plan as { version?: unknown }).version
  return typeof version === "string" ? version : ""
}

function planIdOf(plan: unknown): string {
  if (typeof plan !== "object" || plan === null) return ""
  const planId = (plan as { planId?: unknown }).planId
  return typeof planId === "string" ? planId.trim() : ""
}

/**
 * 验收一份已落盘的 portfolio（**唯一的采纳入口**）。
 *
 * 六道闸，任一不过就抛错（错误码见 `V3ActorErrorCode`）：
 * 1. manifest 存在（缺 ⇒ `missing-artifact`）；
 * 2. 生产 loader 装载 + 逐层校验（失败 ⇒ `invalid-artifact`；planRef 按 manifest 所在目录解析）；
 * 3. 每一层都是 `GamePlanV2`（V1 ⇒ `plan-version`：V3 的双层状态机只存在于 V2 形态）；
 * 4. 文件内 `planId` 与内容一致（`computePlanId`，不一致 ⇒ `planid-mismatch`）；
 * 5. 层集合与牌组绑定与预期一致（换层/掉层/换绑定 ⇒ `layer-mismatch`）；
 * 6. 各层 `context.gameVersion` 共同版本 === 本臂钉住的版本（不一致 ⇒ `invalid-artifact`）。
 *
 * 通过后 `v3BehaviorId` 由**装载后的语义层**算出（不是文件文本），与 cycle 的
 * 「同 behaviorId 不比较」判据同源。
 */
export async function acceptV3PortfolioArtifact(input: V3AcceptPortfolioInput): Promise<V3AcceptedPortfolio> {
  const manifestPath = requireNonEmpty(input.manifestPath, "manifestPath")
  const expectedGameVersion = requireNonEmpty(input.expectedGameVersion, "expectedGameVersion")

  try {
    await readFile(manifestPath, "utf-8")
  } catch (error) {
    throw new V3ActorError("missing-artifact", `缺产物：${manifestPath}（本阶段没有写出可采纳的 portfolio）`, { cause: error })
  }

  let resolved: ResolvedPortfolio
  try {
    const loaded = await loadPortfolioWithValidation(manifestPath)
    resolved = loaded.portfolio
  } catch (error) {
    throw new V3ActorError(
      "invalid-artifact",
      `产物验收失败：${manifestPath} 未通过 portfolio loader（${error instanceof Error ? error.message : String(error)}）`,
      { cause: error },
    )
  }

  const layers = v3PortfolioLayersOf(resolved)
  for (const layer of layers) {
    if (layer.route.startsWith("general-route:")) continue
    const version = planVersionOf(layer.plan)
    if (version !== "GamePlanV2") {
      throw new V3ActorError(
        "plan-version",
        `产物层 ${layer.route} 的 version 是 ${JSON.stringify(version || null)}：V3 只采纳 GamePlanV2（V1 绝不采纳）`,
      )
    }
    const declared = planIdOf(layer.plan)
    if (declared.length === 0) {
      throw new V3ActorError("planid-mismatch", `产物层 ${layer.route} 缺 planId`)
    }
    let computed: string
    try {
      computed = computePlanId(layer.plan as PlanIdInput)
    } catch (error) {
      throw new V3ActorError("planid-mismatch", `产物层 ${layer.route} 的 planId 无法复算`, { cause: error })
    }
    if (computed !== declared) {
      throw new V3ActorError(
        "planid-mismatch",
        `产物层 ${layer.route} 的 planId（${declared}）与内容复算（${computed}）不一致——文件自相矛盾，不采纳`,
      )
    }
  }

  const labels = resolved.singles.map((single) => single.label)
  const decks: Record<string, string> = {}
  const planIds: Record<string, string> = {}
  const modes: Record<string, PortfolioSingleMode> = {}
  for (const single of resolved.singles) {
    decks[single.label] = single.opponentDeckCode
    planIds[single.label] = single.planId
    modes[single.label] = single.mode ?? "overlay"
  }
  for (const route of resolved.generalRoutes ?? []) {
    labels.push(route.label)
    decks[route.label] = route.opponentDeckCode
    modes[route.label] = "general"
  }

  if (input.expectedLabels !== undefined) {
    const expected = [...input.expectedLabels].sort()
    const actual = [...labels].sort()
    if (expected.length !== actual.length || expected.some((label, index) => label !== actual[index])) {
      throw new V3ActorError(
        "layer-mismatch",
        `产物的 Single 层集合（${actual.join(",") || "（空）"}）与预期（${expected.join(",") || "（空）"}）不一致`
          + "（换层/掉层都不可采纳：父代与子代必须在同一组层上比较）",
      )
    }
  }
  if (input.expectedDecks !== undefined) {
    for (const [label, deck] of Object.entries(input.expectedDecks)) {
      if (decks[label] !== deck) {
        throw new V3ActorError(
          "layer-mismatch",
          `产物层 single:${label} 绑定的对手牌组（${decks[label] ?? "（缺层）"}）与预期（${deck}）不一致`,
        )
      }
    }
  }
  if (input.expectedModes !== undefined) {
    for (const [label, mode] of Object.entries(input.expectedModes)) {
      if (modes[label] !== mode) {
        throw new V3ActorError(
          "layer-mismatch",
          `产物层 single:${label} 的路由模式（${modes[label] ?? "（缺层）"}）与预期（${mode}）不一致`,
        )
      }
    }
  }

  const commonGameVersion = resolved.commonGameVersion ?? ""
  if (commonGameVersion !== expectedGameVersion) {
    throw new V3ActorError(
      "invalid-artifact",
      `产物各层共同 gameVersion 是 ${JSON.stringify(commonGameVersion || null)}，本臂钉住 ${JSON.stringify(expectedGameVersion)}`
        + "（版本没钉住的产物不接受：词表会漂移）",
    )
  }

  return {
    manifestPath,
    manifest: resolved.manifest,
    portfolioId: resolved.portfolioId,
    generalId: resolved.generalId,
    labels,
    decks,
    planIds,
    modes,
    commonGameVersion,
    artifact: { portfolio: manifestPath, behaviorId: behaviorIdOf(layers, input.identity ?? null) },
  }
}

// ── 子进程实现 ────────────────────────────────────────────────────────────

/** 默认传输：`spawn(command.file, argv)`（`shell: false`），超时即杀 */
export function spawnV3Command(): V3CommandTransport {
  return (command) =>
    new Promise<V3CommandResult>((done) => {
      let child
      try {
        child = spawn(command.file, [...command.args], {
          cwd: command.cwd,
          env: command.env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        })
      } catch (error) {
        done({ code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) })
        return
      }
      let stdout = ""
      let stderr = ""
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, command.timeoutMs)
      child.stdout?.on("data", (chunk: Buffer) => { stdout += String(chunk) })
      child.stderr?.on("data", (chunk: Buffer) => { stderr += String(chunk) })
      child.on("error", (error) => {
        clearTimeout(timer)
        done({ code: -1, stdout, stderr: `${stderr}${error.message}`, timedOut })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        done({ code: code ?? -1, stdout, stderr, timedOut })
      })
    })
}

// ── 工厂 ──────────────────────────────────────────────────────────────────

export interface CreateV3ActorsOptions {
  readonly config: V3ConfigV1
  /** 配置里所有相对路径的根（`planPath` / `seedPoolsPath` / `metrics.setPath`） */
  readonly workspaceRoot: string
  /** 预算台账目录（必须已由 stage `BudgetLedger.init` 初始化） */
  readonly budgetDir: string
  /** 本 run 的目录（author 阶段直属目录 = `<runDir>/author`） */
  readonly runDir: string
  /** 命令传输（缺省 = 真子进程；测试注入 mock） */
  readonly transport?: V3CommandTransport
  /** 仓库 gnx 入口（缺省 = `<packages/config>/bin/gnx.mjs`） */
  readonly gnxPath?: string
  /** 子进程 cwd（缺省 = `@gi-tcg/agent` 包根） */
  readonly cwd?: string
  /** author 阶段直属目录（缺省 = `<runDir>/author`） */
  readonly authorDir?: string
  /** `config.models[*].provider` → 显式端点（缺省 = 用父进程 env 的端点） */
  readonly providers?: Readonly<Record<string, V3ProviderEndpoint>>
  /** 父进程 env（缺省 `process.env`；测试注入） */
  readonly env?: NodeJS.ProcessEnv
  readonly timeouts?: {
    readonly authorMs?: number
    readonly rewriteMs?: number
    readonly reflectMs?: number
  }
}

/** `v3-cycle.ts` 的 `revise()` 入参（结构上即 `V3CyclePorts["revise"]` 的参数） */
export interface V3ReviseInput {
  readonly parent: V3Artifact
  readonly path: V3Path
  readonly round: number
  readonly trainingDirs: readonly string[]
  readonly outDir: string
}

/** `v3-cycle.ts` 的 `promoteSingle()` 入参（将单个非独立路由按指定对手升级为独立 Single） */
export interface V3PromoteInput {
  readonly parent: V3Artifact
  readonly targetLabel: string
  readonly round: number
  readonly trainingDirs: readonly string[]
  readonly outDir: string
}

/** 生产端口：与 `V3CyclePorts` 的 `author` / `revise` / `loadRevised` / `applyGeneralFallback` / 逐路由组装 / D4 升级同签名 */
export interface V3Actors {
  author(): Promise<V3Artifact>
  revise(input: V3ReviseInput): Promise<V3Artifact>
  loadRevised?(input: { parent: V3Artifact; round: number; outDir: string }): Promise<V3Artifact | null>
  promoteSingle?(input: V3PromoteInput): Promise<V3Artifact>
  loadPromotedSingle?(input: { parent: V3Artifact; targetLabel: string; round: number; outDir: string }): Promise<V3Artifact | null>
  nonIndependentLabels?(artifact: V3Artifact): Promise<readonly string[]>
  applyGeneralFallback?(input: { artifact: V3Artifact; fallbackLabels: readonly string[]; outDir: string }): Promise<V3Artifact>
  inspectPortfolioDiff?(parent: V3Artifact, child: V3Artifact): Promise<V3PortfolioLayerDiff>
  assemblePortfolio?(input: { parent: V3Artifact; child: V3Artifact; adoptGeneral: boolean; adoptSingles: readonly string[]; round: number; outDir: string }): Promise<V3Artifact>
}

interface V3ActorContext {
  readonly config: V3ConfigV1
  readonly workspaceRoot: string
  readonly budgetDir: string
  readonly runDir: string
  readonly authorDir: string
  readonly transport: V3CommandTransport
  readonly env: NodeJS.ProcessEnv
  readonly providers: Readonly<Record<string, V3ProviderEndpoint>> | undefined
  readonly timeouts: { authorMs: number; rewriteMs: number; reflectMs: number }
  readonly cwd: string | null
  readonly gnxPath: string | null
}

/**
 * 生产适配器工厂。
 *
 * **零 IO**：这里只做纯校验与路径推导，不建目录、不读台账、不 spawn——"舞台目录由 stage
 * 预留"这条纪律从工厂第一行就成立（`budgetDir`/`runDir` 是否存在由各阶段开跑前的
 * `preflight` 决定，而不是构造期）。
 */
export function createV3Actors(options: CreateV3ActorsOptions): V3Actors {
  const config = options.config
  if (typeof config !== "object" || config === null) {
    throw new V3ActorError("invalid-input", "config 必填（V3ConfigV1）")
  }
  const workspaceRoot = requireNonEmpty(options.workspaceRoot, "workspaceRoot")
  const budgetDir = requireNonEmpty(options.budgetDir, "budgetDir")
  const runDir = requireNonEmpty(options.runDir, "runDir")
  requireNonEmpty(config.deckCode, "config.deckCode")
  requireNonEmpty(config.gameVersion, "config.gameVersion")
  // 三个角色的模型在构造期就解析（配置错得早报，不要等第一次付费调用前才发现）
  v3ActorModelOf(config, "author")
  v3ActorOpponentsOf(config)
  // 配置 → 实际命令的能力预检：声明的 V4 能力若无命令能承载，**在任何付费调用之前**拒绝
  // （当前 author/reflect/rewrite 都已接线，本闸只兜能力表的回退）。
  const launchErrors = v4LaunchPreflightErrors(v3ConfigRunIdentityOf(config))
  if (launchErrors.length > 0) throw new V3ActorError("invalid-input", launchErrors.join("\n"))
  const authorDir = options.authorDir !== undefined
    ? requireNonEmpty(options.authorDir, "authorDir")
    : resolve(runDir, V3_AUTHOR_STAGE_DIRNAME)
  const ctx: V3ActorContext = {
    config,
    workspaceRoot,
    budgetDir: resolve(budgetDir),
    runDir: resolve(runDir),
    authorDir: resolve(authorDir),
    transport: options.transport ?? spawnV3Command(),
    env: options.env ?? process.env,
    providers: options.providers,
    timeouts: {
      authorMs: positiveTimeout(options.timeouts?.authorMs, V3_DEFAULT_TIMEOUTS.authorMs, "authorMs"),
      rewriteMs: positiveTimeout(options.timeouts?.rewriteMs, V3_DEFAULT_TIMEOUTS.rewriteMs, "rewriteMs"),
      reflectMs: positiveTimeout(options.timeouts?.reflectMs, V3_DEFAULT_TIMEOUTS.reflectMs, "reflectMs"),
    },
    cwd: options.cwd !== undefined ? requireNonEmpty(options.cwd, "cwd") : null,
    gnxPath: options.gnxPath !== undefined ? requireNonEmpty(options.gnxPath, "gnxPath") : null,
  }
  return {
    author: () => runAuthor(ctx),
    revise: (input) => runRevise(ctx, input),
    loadRevised: (input) => loadExistingRevised(ctx, input),
    promoteSingle: (input) => runPromoteSingle(ctx, input),
    loadPromotedSingle: (input) => loadExistingPromotedSingle(ctx, input),
    nonIndependentLabels: (artifact) => listNonIndependentLabels(ctx, artifact),
    applyGeneralFallback: (input) => applyGeneralFallback(ctx, input),
    inspectPortfolioDiff: (parent, child) => inspectPortfolioDiff(ctx, parent, child),
    assemblePortfolio: (input) => assemblePortfolio(ctx, input),
  }
}

function positiveTimeout(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value <= 0) {
    throw new V3ActorError("invalid-input", `timeouts.${name} 必须是正整数毫秒（实为 ${JSON.stringify(value)}）`)
  }
  return value
}

// ── 运行期辅助 ────────────────────────────────────────────────────────────

/** 仓库运行时布局：cwd（包根）+ gnx 入口 + 三个 CLI 的绝对路径 */
interface V3CliLayout {
  readonly cwd: string
  readonly gnxPath: string
  readonly authorCli: string
  readonly rewriteCli: string
  readonly reflectCli: string
}

let cachedPackageRoot: string | null = null

function packageRootOf(): string {
  if (cachedPackageRoot !== null) return cachedPackageRoot
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    const candidate = join(dir, "package.json")
    if (existsSync(candidate)) {
      try {
        const name = (JSON.parse(readFileSync(candidate, "utf-8")) as { name?: unknown }).name
        if (name === "@gi-tcg/agent") {
          cachedPackageRoot = dir
          return dir
        }
      } catch {
        // 非 JSON / 读不到 ⇒ 继续往上找
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new V3ActorError("runtime-layout", `定位不到 @gi-tcg/agent 包根（从 ${fileURLToPath(import.meta.url)} 向上没找到 package.json）`)
}

function cliPathOf(name: "run-plan-author" | "run-plan-rewrite" | "run-plan-reflect"): string {
  // 与本模块同布局：src 下是 .ts，构建产物里是 .js；跟着自己的扩展名走
  const ext = extname(fileURLToPath(import.meta.url)) || ".ts"
  return fileURLToPath(new URL(`../cli/${name}${ext}`, import.meta.url))
}

function cliLayoutOf(ctx: V3ActorContext): V3CliLayout {
  const cwd = ctx.cwd ?? packageRootOf()
  let gnxPath = ctx.gnxPath
  if (gnxPath === null) {
    gnxPath = resolve(packageRootOf(), "..", "config", "bin", "gnx.mjs")
    if (!existsSync(gnxPath)) {
      throw new V3ActorError("runtime-layout", `找不到仓库 gnx 入口：${gnxPath}（可用 createV3Actors({ gnxPath }) 指定）`)
    }
  }
  return {
    cwd,
    gnxPath,
    authorCli: cliPathOf("run-plan-author"),
    rewriteCli: cliPathOf("run-plan-rewrite"),
    reflectCli: cliPathOf("run-plan-reflect"),
  }
}

/** 组装真实 spawn 的 argv：`[gnx, <cli>, "--", ...flags]`（`--` 之后的参数由 CLI 自己解析） */
function v3SpawnArgsOf(layout: V3CliLayout, cli: string, flags: readonly string[]): string[] {
  return [layout.gnxPath, cli, "--", ...flags]
}

/**
 * 阶段开跑前的公共前置：预算台账已初始化 + 角色模型可解析 + 子进程 env 可构造。
 *
 * 台账检查是「所有请求必须走预算」的落实点：没有 `ledger.json` 就一个子进程都不起
 * （否则 CLI 里的 `budgetLedgerFromEnv()` 会拿到未初始化目录、在第一次派发时才报错，
 * 而那时代价已经有一部分花出去了）。
 */
async function preflight(ctx: V3ActorContext, role: V3ActorModel["role"]): Promise<{ model: V3ActorModel; env: NodeJS.ProcessEnv }> {
  const model = v3ActorModelOf(ctx.config, role)
  const env = buildV3ChildEnv({
    baseEnv: ctx.env,
    budgetDir: ctx.budgetDir,
    model,
    ...(ctx.providers !== undefined ? { providers: ctx.providers } : {}),
  })
  try {
    await BudgetLedger.open(ctx.budgetDir)
  } catch (error) {
    throw new V3ActorError(
      "budget-not-initialized",
      `预算台账未初始化（${join(ctx.budgetDir, BUDGET_LEDGER_FILENAME)}）：V3 的每个子进程都必须走预算，`
        + "请由 stage 先 BudgetLedger.init({ dir: budgetDir, … }) 再调用 actors",
      { cause: error },
    )
  }
  return { model, env }
}

/** 产物路径必须都还不存在（试验区绝不读旧产物） */
async function assertV3OutputsFresh(paths: readonly string[], stage: V3ActorStage, what: string): Promise<void> {
  for (const path of paths) {
    if (await pathExists(path)) {
      throw new V3ActorError(
        "stale-output",
        `${stage}：${what} 已存在（${path}）——V3 的试验区必须干净，绝不读也不覆盖旧产物；请换一个产物目录`,
        { stage },
      )
    }
  }
}

/** 目录必须不存在（`plan:rewrite` 自己也会 `reserveV3Output(out,"directory")` 拒掉已存在目录） */
async function assertV3AbsentDir(path: string, stage: V3ActorStage): Promise<void> {
  if (await pathExists(path)) {
    throw new V3ActorError(
      "stale-output",
      `${stage}：--out 目录已存在（${path}）——目录由 stage 单独 reserve，本次不得复用（否则会读到上一轮的产物）`,
      { stage },
    )
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function readJsonFile(path: string, stage: V3ActorStage, what: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, "utf-8")
  } catch (error) {
    if (isMissing(error)) {
      throw new V3ActorError("missing-artifact", `${stage}：缺产物 ${what}（${path}）`, { stage, cause: error })
    }
    throw new V3ActorError("invalid-artifact", `${stage}：读不到 ${what}（${path}）`, { stage, cause: error })
  }
  try {
    return JSON.parse(text) as unknown
  } catch (error) {
    throw new V3ActorError("invalid-artifact", `${stage}：${what} 不是合法 JSON（${path}）`, { stage, cause: error })
  }
}

/**
 * 写一份**可采纳产物**：`wx`（已存在即拒，绝不覆盖）+ 建自己的父目录。
 *
 * 只用于把**验证过的草稿**转成生产落盘名（`plans/*.json`）。父目录（`plans/`）是本模块
 * 自己的产物约定目录：stage 目录归 CLI reserve，`plans/` 归这里建，两者不混。
 */
async function writeJsonExclusive(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf-8", flag: "wx" })
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EEXIST") {
      throw new V3ActorError("stale-output", `可采纳产物已存在（${path}）：V3 绝不覆盖已落盘的产物`, { cause: error })
    }
    throw error
  }
}

async function assertV3SeedConfigPresent(ctx: V3ActorContext, stage: V3ActorStage): Promise<{ seedPoolsPath: string; metricSetPath: string }> {  const seedPoolsPath = resolve(ctx.workspaceRoot, requireNonEmpty(ctx.config.seedPoolsPath, "config.seedPoolsPath"))
  const metricSetPath = resolve(ctx.workspaceRoot, requireNonEmpty(ctx.config.metrics?.setPath, "config.metrics.setPath"))
  for (const [name, path] of [["config.seedPoolsPath", seedPoolsPath], ["config.metrics.setPath", metricSetPath]] as const) {
    if (!(await pathExists(path))) {
      throw new V3ActorError("invalid-input", `${stage}：${name} 指向的文件不存在（${path}）`, { stage })
    }
  }
  const metricIds = ctx.config.metrics?.metricIds
  if (!Array.isArray(metricIds) || metricIds.length === 0) {
    throw new V3ActorError("invalid-input", `${stage}：config.metrics.metricIds 不能为空（指标必须来自冻结集 + 显式 id 选择）`, { stage })
  }
  return { seedPoolsPath, metricSetPath }
}

/**
 * 跑一次 CLI 子进程并按"非成功绝不采纳"归口：
 * 退出码非 0 ⇒ `command-failed`；超时 ⇒ `command-timeout`；传输抛错 ⇒ `spawn-failed`。
 * 错误消息只带**打码后的尾部日志**，不带 env、不带完整 transcript。
 */
/** Pure mapping from V3Arm to CLI sandbox flags (zero runtime import from v3-config). */
export function v3SandboxFlagsForArm(arm: V3Arm | undefined): string[] {
  if (arm === undefined) return []
  if (arm === "v3-tool-prob" || arm === "v3-me-tool-prob") return ["--v3-sandbox", "--v3-prob-tool"]
  if (arm === "v3-tool-matched" || arm === "v3-me-tool-matched") return ["--v3-sandbox", "--v3-sandbox-max-calls", "4"]
  if (arm === "v3-tool" || arm === "v3-me-tool") return ["--v3-sandbox"]
  return []
}

export function v3TelemetryFlagsForConfig(config: Pick<V3ConfigV1, "telemetryTool" | "telemetryPush">): string[] {
  return [
    ...(config.telemetryTool === true ? ["--v3-telemetry-tool"] : []),
    ...(config.telemetryPush === true ? ["--v3-telemetry-push"] : []),
  ]
}

async function runV3Command(
  ctx: V3ActorContext,
  input: { stage: V3ActorStage; cli: string; flags: readonly string[]; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<void> {
  const layout = cliLayoutOf(ctx)
  const sandboxFlags = [
    ...v3SandboxFlagsForArm(ctx.config.arm),
    ...(input.stage === "reflect" ? v3TelemetryFlagsForConfig(ctx.config) : []),
  ]
  const command: V3Command = {
    stage: input.stage,
    file: process.execPath,
    args: v3SpawnArgsOf(layout, input.cli, sandboxFlags.length > 0 ? [...input.flags, ...sandboxFlags] : input.flags),
    cwd: layout.cwd,
    env: input.env,
    timeoutMs: input.timeoutMs,
  }
  let result: V3CommandResult
  try {
    result = await ctx.transport(command)
  } catch (error) {
    throw new V3ActorError(
      "spawn-failed",
      `${input.stage}：子进程起不来（${redactV3Secrets(error instanceof Error ? error.message : String(error), input.env)}）`,
      { stage: input.stage, cause: error },
    )
  }
  if (result.timedOut === true) {
    throw new V3ActorError(
      "command-timeout",
      `${input.stage}：超时 ${input.timeoutMs}ms 被终止\n${redactV3Secrets(tailOf(`${result.stdout}\n${result.stderr}`), input.env)}`,
      { stage: input.stage },
    )
  }
  if (result.code !== 0) {
    throw new V3ActorError(
      "command-failed",
      `${input.stage}：退出码 ${result.code}\n${redactV3Secrets(tailOf(`${result.stdout}\n${result.stderr}`), input.env)}`,
      { stage: input.stage },
    )
  }
}

/**
 * 起草期只做**便宜且关键**的层检查（版本 / 己方牌组 / 版本钉扎 / 对手假设），
 * 用来在花掉 Singles 的调用之前就把 V1 或错绑定的 General 拦下来；完整校验仍由
 * 收尾的 `acceptV3PortfolioArtifact`（生产 loader）负责。
 */
function assertV3DraftLayer(
  raw: unknown,
  input: { stage: V3ActorStage; what: string; deckCode: string; gameVersion: string; opponentKind: "unknown_deck" | "known_deck"; opponentDeckCode?: string },
): GamePlanV1 {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new V3ActorError("invalid-artifact", `${input.stage}：${input.what} 不是 JSON 对象`, { stage: input.stage })
  }
  const plan = raw as GamePlanV1
  const version = planVersionOf(plan)
  if (version !== "GamePlanV2") {
    throw new V3ActorError(
      "plan-version",
      `${input.stage}：${input.what} 的 version 是 ${JSON.stringify(version || null)}：V3 只采纳 GamePlanV2（V1 绝不采纳）`,
      { stage: input.stage },
    )
  }
  const context = plan.context as GamePlanV1["context"] | undefined
  if (context === undefined || context === null || typeof context !== "object") {
    throw new V3ActorError("invalid-artifact", `${input.stage}：${input.what} 缺 context`, { stage: input.stage })
  }
  if (context.deckCode !== input.deckCode) {
    throw new V3ActorError(
      "invalid-artifact",
      `${input.stage}：${input.what} 的 context.deckCode 与 config.deckCode 不一致（产物不是本臂的己方卡组）`,
      { stage: input.stage },
    )
  }
  if (context.gameVersion !== input.gameVersion) {
    throw new V3ActorError(
      "invalid-artifact",
      `${input.stage}：${input.what} 的 context.gameVersion 是 ${JSON.stringify(context.gameVersion ?? null)}，`
        + `本臂钉住 ${JSON.stringify(input.gameVersion)}`,
      { stage: input.stage },
    )
  }
  const opponent = context.opponent as { kind?: unknown; deckCode?: unknown } | undefined
  if (opponent?.kind !== input.opponentKind) {
    throw new V3ActorError(
      "invalid-artifact",
      `${input.stage}：${input.what} 的 context.opponent.kind 是 ${JSON.stringify(opponent?.kind ?? null)}，预期 ${input.opponentKind}`,
      { stage: input.stage },
    )
  }
  if (input.opponentKind === "known_deck" && opponent?.deckCode !== input.opponentDeckCode) {
    throw new V3ActorError(
      "invalid-artifact",
      `${input.stage}：${input.what} 的对手牌组与请求的 --opponent-deck 不一致`,
      { stage: input.stage },
    )
  }
  const planId = planIdOf(plan)
  if (planId.length === 0) {
    throw new V3ActorError("planid-mismatch", `${input.stage}：${input.what} 缺 planId`, { stage: input.stage })
  }
  if (computePlanId(plan as PlanIdInput) !== planId) {
    throw new V3ActorError("planid-mismatch", `${input.stage}：${input.what} 的 planId 与内容复算不一致`, { stage: input.stage })
  }
  return plan
}

// ── author ────────────────────────────────────────────────────────────────

/**
 * r0 起草：General（`--unknown`）+ 按唯一对手牌组并行的 Singles，装配并验收 portfolio。
 *
 * 两步落盘（关键，别把两张皮合成一张）：
 * 1. **草稿**：每个 CLI 调用写进**自己独占**的 stage 目录（`stages/{general,single-<label>}/draft.json`）。
 *    `plan:author --evolution-v3` 会对 `dirname(--out)` 做 mkdir-exclusive，共用目录必然
 *    EEXIST ⇒ 一调用一目录是硬约束，不是风格；
 * 2. **可采纳产物**：草稿逐层过版本/牌组/版本钉扎/planId 检查后，用 `wx` 复制到生产的
 *    `plans/general.r0.json` / `plans/single-<label>.r0.json`，再由生产 `writePortfolioManifest`
 *    写 `portfolio.r0.json`（代际不可变）+ `portfolio.json`（当前指针）。manifest 的 planRef
 *    是相对路径，与 `plan:rewrite` / `plan:reflect` 的落盘名逐字节一致。
 *
 * 顺序：先 General 再 Singles（Single 的 `--general-plan` 必须是**已定稿**的 V2 General）；
 * General 跑完立刻做层检查，不合格就在还没花 Single 调用前失败。
 */
function v3StrategyFlagsOf(profile?: V3StrategyProfile): {
  promptFix: boolean
  defaultOpener: boolean
  independentSingle: boolean
} {
  switch (profile) {
    case "v3_prompt_fix":
      return { promptFix: true, defaultOpener: false, independentSingle: false }
    case "v3_default_opener":
    case "v3_staged_independent_single":
      return { promptFix: true, defaultOpener: true, independentSingle: false }
    case "v3_independent_single":
    case "v3_independent_single_fallback":
    case "v3_independent_single_per_opponent_gate":
      return { promptFix: true, defaultOpener: false, independentSingle: true }
    default:
      return { promptFix: false, defaultOpener: false, independentSingle: false }
  }
}

async function runAuthor(ctx: V3ActorContext): Promise<V3Artifact> {
  const { model, env } = await preflight(ctx, "author")
  const strategy = v3StrategyFlagsOf(ctx.config.strategyConfig?.profile)
  const opponents = v3ActorOpponentsOf(ctx.config)
  const layout = cliLayoutOf(ctx)
  const tag = V3_AUTHOR_TAG
  const slots = v3AuthorStageSlotsOf(ctx.authorDir, opponents.map((opponent) => opponent.label))
  const plans = portfolioPlanPaths({
    outDir: ctx.authorDir,
    tag,
    singleLabels: opponents.map((opponent) => opponent.label),
  })
  const manifestPath = v3GenerationManifestPath(ctx.authorDir, tag)

  // 试验区干净性：每个 stage 目录（CLI 会 mkdir-exclusive）与每个可采纳产物都必须不存在
  await assertV3OutputsFresh(
    [
      ...slots.all.map((slot) => slot.dir),
      plans.general.abs,
      ...plans.singles.map((single) => single.abs),
      manifestPath,
      v3PortfolioPointerPath(ctx.authorDir),
    ],
    "author-general",
    "r0 产物",
  )

  await runV3Command(ctx, {
    stage: "author-general",
    cli: layout.authorCli,
    flags: v3AuthorCliArgs({
      deckCode: ctx.config.deckCode,
      gameVersion: ctx.config.gameVersion,
      model,
      outPath: slots.general.out,
      authorTurns: v3AuthorTurnsOf(ctx.config),
      ...(strategy.promptFix ? { v3PromptFix: true } : {}),
      ...(strategy.defaultOpener ? { v3DefaultOpener: true } : {}),
      identity: v3ConfigRunIdentityOf(ctx.config),
    }),
    env,
    timeoutMs: ctx.timeouts.authorMs,
  })
  const generalPlan = assertV3DraftLayer(await readJsonFile(slots.general.out, "author-general", "General 草稿"), {
    stage: "author-general",
    what: "General 草稿",
    deckCode: ctx.config.deckCode,
    gameVersion: ctx.config.gameVersion,
    opponentKind: "unknown_deck",
  })

  // Singles 并行：同一份冻结事实（己方牌组 / 版本 / General），只有对手牌组与 stage 目录不同。
  const settled = await Promise.allSettled(
    opponents.map(async (opponent, index) => {
      await runV3Command(ctx, {
        stage: "author-single",
        cli: layout.authorCli,
        flags: v3AuthorCliArgs({
          deckCode: ctx.config.deckCode,
          gameVersion: ctx.config.gameVersion,
          model,
          outPath: slots.singles[index]!.out,
          authorTurns: v3AuthorTurnsOf(ctx.config),
          ...(strategy.independentSingle
            ? { independentSingle: true }
            : { generalPlanPath: slots.general.out }),
          opponentDeckCode: opponent.deckCode,
          ...(strategy.promptFix ? { v3PromptFix: true } : {}),
          ...(strategy.defaultOpener && !strategy.independentSingle ? { v3DefaultOpener: true } : {}),
          identity: v3ConfigRunIdentityOf(ctx.config),
        }),
        env,
        timeoutMs: ctx.timeouts.authorMs,
      })
      return opponent
    }),
  )
  const failures = settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []))
  if (failures.length > 0) {
    const detail = failures.map((error) => (error instanceof Error ? error.message : String(error))).join("\n")
    // 多个 Single 并发失败时保留**可归因的单一码**（全同时用它，混杂才降级为 command-failed）
    const codes = new Set(failures.map((error) => (error instanceof V3ActorError ? error.code : "command-failed")))
    const code: V3ActorErrorCode = codes.size === 1 ? ([...codes][0] as V3ActorErrorCode) : "command-failed"
    throw new V3ActorError(code, `author-single：${failures.length}/${opponents.length} 个 Single 起草失败\n${detail}`, { stage: "author-single" })
  }

  const singles: WorkingPortfolio["singles"] = []
  for (const [index, opponent] of opponents.entries()) {
    const plan = assertV3DraftLayer(await readJsonFile(slots.singles[index]!.out, "author-single", `Single ${opponent.label} 草稿`), {
      stage: "author-single",
      what: `Single ${opponent.label} 草稿`,
      deckCode: ctx.config.deckCode,
      gameVersion: ctx.config.gameVersion,
      opponentKind: "known_deck",
      opponentDeckCode: opponent.deckCode,
    })
    singles.push({
      label: opponent.label,
      opponentDeckCode: opponent.deckCode,
      ...(strategy.independentSingle ? { mode: "independent" as const } : {}),
      plan,
    })
  }

  // 验证过的草稿 → 生产落盘名（`wx`：已存在即拒，绝不覆盖）。planId 是内容寻址，重写字节
  // 不改语义，逐层 `planId === computePlanId(content)` 的不变量仍成立（收尾验收会再算一次）。
  await writeJsonExclusive(plans.general.abs, generalPlan)
  for (const [index, single] of singles.entries()) {
    await writeJsonExclusive(plans.singles[index]!.abs, single.plan)
  }

  // manifest 用**生产**写出器（`portfolio.r0.json` 代际不可变 + `portfolio.json` 当前指针），
  // 相对 planRef 与 `portfolioPlanPaths` 同源，落盘名与 `plan:rewrite` / `plan:reflect` 一致。
  await writePortfolioManifest({ outDir: ctx.authorDir, tag, working: { general: generalPlan, singles } })

  const expectedModes = Object.fromEntries(
    opponents.map((opponent) => [opponent.label, strategy.independentSingle ? "independent" as const : "overlay" as const]),
  )
  const accepted = await acceptV3PortfolioArtifact({
    manifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    expectedLabels: opponents.map((opponent) => opponent.label),
    expectedDecks: Object.fromEntries(opponents.map((opponent) => [opponent.label, opponent.deckCode])),
    ...(strategy.independentSingle ? { expectedModes } : {}),
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  return accepted.artifact
}

// ── revise ────────────────────────────────────────────────────────────────

const CONTENT_EXHAUSTION_RE = /轮次耗尽.*(?:无.*(?:合格|通过校验)|无可用候选)|no (?:admissible|valid) (?:draft|candidate)/i
const FATAL_FAILURE_RE = /(?:cny|calls?|tokens?|games?)-limit|pricing-missing|budget|endpoint-(?:insecure|not-allowed)|missing-credential|provider-not-configured|command-timeout|spawn-failed|runtime-layout|model-(?:mismatch|not-authorized|unverifiable)|LLM API|HTTP\s*\d|ECONN[A-Z]+|ETIMEDOUT|EAI_AGAIN|fetch failed|network|rate limit|预算|授权|凭据|超时|网络|基建|infrastructure/i

function contentFailureSummaryOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.error !== "string" || !CONTENT_EXHAUSTION_RE.test(record.error)) return null
  const harnessProof = record.terminatedBy === "failed"
  const rewriteProof = record.version === "RewriteV3FailureV1" && record.adoptable === false
  return harnessProof || rewriteProof ? record.error.split(/\r?\n/)[0]!.slice(0, 240) : null
}

/** 非零修订只允许由本次旁档明确证明的内容耗尽转换为 candidate-rejected。 */
export async function v3VerifiedContentRejectionOf(input: {
  readonly outDir: string
  readonly stage: "rewrite" | "reflect"
  readonly error: unknown
}): Promise<string | null> {
  const original = input.error instanceof Error ? input.error.message : String(input.error)
  if (FATAL_FAILURE_RE.test(original)) return null
  let names: string[]
  try {
    names = (await readdir(input.outDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name)
  } catch {
    return null
  }
  const proofs: string[] = []
  for (const name of names) {
    if (!name.endsWith(".harness.json") && name !== "rewrite.v3.failed.json") continue
    let parsed: unknown
    try {
      parsed = JSON.parse(await readFile(join(input.outDir, name), "utf8"))
    } catch {
      return null
    }
    if (FATAL_FAILURE_RE.test(JSON.stringify(parsed))) return null
    const proof = contentFailureSummaryOf(parsed)
    if (proof !== null) proofs.push(proof)
  }
  return proofs.length > 0 ? [...new Set(proofs)].join("; ") : null
}

/**
 * r<N> 修订：慢环 = 分层全量重写，快环 = patch 局部修补；两侧都落 `portfolio.r<N>.json`。
 *
 * 六条硬约束：
 * 1. 父代先按同一口径验收（父代本身不合法就直接拒，不拿半成品当起点）；
 * 2. `--out` 必须不存在（目录由 stage 单独 reserve；快慢两环都不复用旧目录）；
 * 3. `trainingDirs` 原样传给 `--run-dir`（透传而不是自己解析：证据目录的语义归 stage）；
 * 4. 冻结事实（seed-pools / metric-set / metric-ids / round / side）只来自 config；
 * 5. 子进程非 0 / 超时 / 缺 `portfolio.r<N>.json` / 层不是 V2 / 层集合与牌组绑定变了 ⇒ 拒；
 * 6. 返回的 `behaviorId` 由装载后的语义层算出（与 cycle 的"同 behaviorId 不比较"同源）。
 */
async function runRevise(ctx: V3ActorContext, input: V3ReviseInput): Promise<V3Artifact> {
  if (input === null || typeof input !== "object") {
    throw new V3ActorError("invalid-input", "revise 需要 { parent, path, round, trainingDirs, outDir }")
  }
  if (input.path !== "fast" && input.path !== "slow") {
    throw new V3ActorError("invalid-input", `revise.path 只接受 "fast" | "slow"（实为 ${JSON.stringify(input.path)}）`)
  }
  const round = requireRound(input.round)
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parentManifestPath = requireNonEmpty(input.parent?.portfolio ?? "", "parent.portfolio")
  const runDirs = normaliseRunDirs(input.trainingDirs)
  const stage: V3ActorStage = input.path === "slow" ? "rewrite" : "reflect"
  const role: V3ActorModel["role"] = input.path === "slow" ? "rewrite" : "reflect"

  const { model, env } = await preflight(ctx, role)
  const { seedPoolsPath, metricSetPath } = await assertV3SeedConfigPresent(ctx, stage)
  const layout = cliLayoutOf(ctx)

  // ① 父代验收（同一口径；父代不合法就不该再花任何调用）
  const parent = await acceptV3PortfolioArtifact({
    manifestPath: resolve(parentManifestPath),
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })

  // ② 试验区必须是干净的：目录不存在 + 预期产物不存在
  await assertV3AbsentDir(outDir, stage)
  const tag = portfolioTagOf({ round, portfolioPath: parent.manifestPath }, parent.manifest)
  const manifestPath = v3GenerationManifestPath(outDir, tag)
  await assertV3OutputsFresh([manifestPath], stage, "产物 manifest")

  const strategy = v3StrategyFlagsOf(ctx.config.strategyConfig?.profile)
  const commandInput: V3ReviseCommandInput = {
    parentManifestPath: parent.manifestPath,
    outDir,
    tag,
    round,
    runDirs,
    seedPoolsPath,
    metricSetPath,
    metricIds: [...ctx.config.metrics.metricIds],
    model,
    fastTurns: v3FastTurnsOf(ctx.config),
    rewriteTurns: v3RewriteTurnsOf(ctx.config),
    ...(strategy.promptFix ? { v3PromptFix: true } : {}),
    ...(strategy.defaultOpener ? { v3DefaultOpener: true } : {}),
    identity: v3ConfigRunIdentityOf(ctx.config),
  }
  try {
    await runV3Command(ctx, {
      stage,
      cli: input.path === "slow" ? layout.rewriteCli : layout.reflectCli,
      flags: input.path === "slow" ? v3SlowReviseCliArgs(commandInput) : v3FastReviseCliArgs(commandInput),
      env,
      timeoutMs: input.path === "slow" ? ctx.timeouts.rewriteMs : ctx.timeouts.reflectMs,
    })
  } catch (error) {
    if (error instanceof V3ActorError && error.code === "command-failed") {
      const proof = await v3VerifiedContentRejectionOf({ outDir, stage, error })
      if (proof !== null) throw new V3ActorError("candidate-rejected", proof, { stage, cause: error })
    }
    throw error
  }

  // ③ 子代验收：层集合与牌组绑定必须与父代一致（掉层/换层/换绑定都不采纳）
  const accepted = await acceptV3PortfolioArtifact({
    manifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    expectedLabels: parent.labels,
    expectedDecks: parent.decks,
    expectedModes: parent.modes,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  return accepted.artifact
}

async function loadExistingRevised(
  ctx: V3ActorContext,
  input: { parent: V3Artifact; round: number; outDir: string },
): Promise<V3Artifact | null> {
  const round = requireRound(input.round)
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parentManifestPath = resolve(requireNonEmpty(input.parent?.portfolio ?? "", "parent.portfolio"))
  const parent = await acceptV3PortfolioArtifact({
    manifestPath: parentManifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  const tag = portfolioTagOf({ round, portfolioPath: parent.manifestPath }, parent.manifest)
  const manifestPath = v3GenerationManifestPath(outDir, tag)
  if (!(await pathExists(manifestPath))) return null
  try {
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath,
      expectedGameVersion: ctx.config.gameVersion,
      expectedLabels: parent.labels,
      expectedDecks: parent.decks,
      expectedModes: parent.modes,
      identity: v3ConfigRunIdentityOf(ctx.config),
    })
    return accepted.artifact
  } catch (error) {
    if (error instanceof V3ActorError) return null
    throw error
  }
}

async function applyGeneralFallback(
  ctx: V3ActorContext,
  input: { artifact: V3Artifact; fallbackLabels: readonly string[]; outDir: string },
): Promise<V3Artifact> {
  const parentManifestPath = resolve(requireNonEmpty(input.artifact.portfolio, "artifact.portfolio"))
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parent = await acceptV3PortfolioArtifact({
    manifestPath: parentManifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  const loaded = await loadPortfolioWithValidation(parentManifestPath)
  const resolved = loaded.portfolio
  await assertV3AbsentDir(outDir, "author-single")

  const fallbackSet = new Set(input.fallbackLabels)
  const existingGeneralLabels = new Set((resolved.generalRoutes ?? []).map((route) => route.label))
  const singleByLabel = new Map(resolved.singles.map((single) => [single.label, single]))
  for (const label of fallbackSet) {
    if (!singleByLabel.has(label) && !existingGeneralLabels.has(label)) {
      throw new V3ActorError("invalid-input", `applyGeneralFallback：未知对手标签 ${JSON.stringify(label)}`)
    }
  }

  const keptSingles = resolved.singles.filter((single) => !fallbackSet.has(single.label))
  const addedGeneralRoutes = resolved.singles
    .filter((single) => fallbackSet.has(single.label))
    .map((single) => ({ label: single.label, opponentDeckCode: single.opponentDeckCode }))
  const working: WorkingPortfolio = {
    general: resolved.general,
    singles: keptSingles.map((single) => ({
      label: single.label,
      opponentDeckCode: single.opponentDeckCode,
      ...(single.mode !== undefined ? { mode: single.mode } : {}),
      plan: single.plan,
    })),
    generalRoutes: [...(resolved.generalRoutes ?? []), ...addedGeneralRoutes],
  }

  const tag = "r0-fb"
  const plans = portfolioPlanPaths({ outDir, tag, singleLabels: working.singles.map((single) => single.label) })
  await writeJsonExclusive(plans.general.abs, working.general)
  for (const [index, single] of working.singles.entries()) {
    await writeJsonExclusive(plans.singles[index]!.abs, single.plan)
  }
  await writePortfolioManifest({ outDir, tag, working })

  const expectedModes: Record<string, PortfolioSingleMode> = { ...parent.modes }
  for (const label of fallbackSet) {
    expectedModes[label] = "general"
  }
  const accepted = await acceptV3PortfolioArtifact({
    manifestPath: v3GenerationManifestPath(outDir, tag),
    expectedGameVersion: ctx.config.gameVersion,
    expectedLabels: parent.labels,
    expectedDecks: parent.decks,
    expectedModes,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  return accepted.artifact
}

async function listNonIndependentLabels(ctx: V3ActorContext, artifact: V3Artifact): Promise<readonly string[]> {
  const manifestPath = resolve(requireNonEmpty(artifact.portfolio, "artifact.portfolio"))
  const accepted = await acceptV3PortfolioArtifact({
    manifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  return accepted.labels.filter((label) => accepted.modes[label] !== "independent").sort()
}

async function runPromoteSingle(ctx: V3ActorContext, input: V3PromoteInput): Promise<V3Artifact> {
  if (input === null || typeof input !== "object") {
    throw new V3ActorError("invalid-input", "promoteSingle 需要 { parent, targetLabel, round, trainingDirs, outDir }")
  }
  const targetLabel = requireNonEmpty(input.targetLabel, "targetLabel")
  const round = requireRound(input.round)
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parentManifestPath = requireNonEmpty(input.parent?.portfolio ?? "", "parent.portfolio")
  const runDirs = normaliseRunDirs(input.trainingDirs)

  const { model, env } = await preflight(ctx, "rewrite")
  const { seedPoolsPath, metricSetPath } = await assertV3SeedConfigPresent(ctx, "rewrite")
  const layout = cliLayoutOf(ctx)

  const parent = await acceptV3PortfolioArtifact({
    manifestPath: resolve(parentManifestPath),
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  if (parent.modes[targetLabel] === undefined) {
    throw new V3ActorError("invalid-input", `promoteSingle：未知对手标签 ${JSON.stringify(targetLabel)}`)
  }
  if (parent.modes[targetLabel] === "independent") {
    throw new V3ActorError("invalid-input", `promoteSingle：${JSON.stringify(targetLabel)} 已经是 independent 模式`)
  }

  await assertV3AbsentDir(outDir, "rewrite")
  const tag = portfolioTagOf({ round, portfolioPath: parent.manifestPath }, parent.manifest)
  const manifestPath = v3GenerationManifestPath(outDir, tag)
  await assertV3OutputsFresh([manifestPath], "rewrite", "产物 manifest")

  const strategy = v3StrategyFlagsOf(ctx.config.strategyConfig?.profile)
  const commandInput: V3ReviseCommandInput = {
    parentManifestPath: parent.manifestPath,
    outDir,
    tag,
    round,
    runDirs,
    seedPoolsPath,
    metricSetPath,
    metricIds: [...ctx.config.metrics.metricIds],
    model,
    fastTurns: v3FastTurnsOf(ctx.config),
    rewriteTurns: v3RewriteTurnsOf(ctx.config),
    ...(strategy.promptFix ? { v3PromptFix: true } : {}),
    ...(strategy.defaultOpener ? { v3DefaultOpener: true } : {}),
    identity: v3ConfigRunIdentityOf(ctx.config),
  }
  const flags = [...v3SlowReviseCliArgs(commandInput), "--promote-independent", targetLabel]
  try {
    await runV3Command(ctx, {
      stage: "rewrite",
      cli: layout.rewriteCli,
      flags,
      env,
      timeoutMs: ctx.timeouts.rewriteMs,
    })
  } catch (error) {
    if (error instanceof V3ActorError && error.code === "command-failed") {
      const proof = await v3VerifiedContentRejectionOf({ outDir, stage: "rewrite", error })
      if (proof !== null) throw new V3ActorError("candidate-rejected", proof, { stage: "rewrite", cause: error })
    }
    throw error
  }

  const expectedModes: Record<string, PortfolioSingleMode> = { ...parent.modes, [targetLabel]: "independent" }
  const accepted = await acceptV3PortfolioArtifact({
    manifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    expectedLabels: parent.labels,
    expectedDecks: parent.decks,
    expectedModes,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  return accepted.artifact
}

async function loadExistingPromotedSingle(
  ctx: V3ActorContext,
  input: { parent: V3Artifact; targetLabel: string; round: number; outDir: string },
): Promise<V3Artifact | null> {
  const targetLabel = requireNonEmpty(input.targetLabel, "targetLabel")
  const round = requireRound(input.round)
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const parentManifestPath = resolve(requireNonEmpty(input.parent?.portfolio ?? "", "parent.portfolio"))
  const parent = await acceptV3PortfolioArtifact({
    manifestPath: parentManifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    identity: v3ConfigRunIdentityOf(ctx.config),
  })
  const tag = portfolioTagOf({ round, portfolioPath: parent.manifestPath }, parent.manifest)
  const manifestPath = v3GenerationManifestPath(outDir, tag)
  if (!(await pathExists(manifestPath))) return null
  const expectedModes: Record<string, PortfolioSingleMode> = { ...parent.modes, [targetLabel]: "independent" }
  try {
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath,
      expectedGameVersion: ctx.config.gameVersion,
      expectedLabels: parent.labels,
      expectedDecks: parent.decks,
      expectedModes,
      identity: v3ConfigRunIdentityOf(ctx.config),
    })
    return accepted.artifact
  } catch (error) {
    if (error instanceof V3ActorError) return null
    throw error
  }
}

async function inspectPortfolioDiff(
  ctx: V3ActorContext,
  parent: V3Artifact,
  child: V3Artifact,
): Promise<V3PortfolioLayerDiff> {
  const identity = v3ConfigRunIdentityOf(ctx.config)
  const parentResolved = (await loadPortfolioWithValidation(resolve(requireNonEmpty(parent.portfolio, "parent.portfolio")))).portfolio
  const childResolved = (await loadPortfolioWithValidation(resolve(requireNonEmpty(child.portfolio, "child.portfolio")))).portfolio
  const generalParentId = behaviorIdOf([{ route: "general", plan: parentResolved.general }], identity)
  const generalChildId = behaviorIdOf([{ route: "general", plan: childResolved.general }], identity)
  const parentSingleByLabel = new Map(parentResolved.singles.map((s) => [s.label, s]))
  const childSingleByLabel = new Map(childResolved.singles.map((s) => [s.label, s]))
  const childIndependentLabels = new Set(
    childResolved.singles.filter((s) => s.mode === "independent").map((s) => s.label),
  )

  const generalRouteLabelSet = new Set<string>()
  for (const r of parentResolved.generalRoutes ?? []) {
    if (!childIndependentLabels.has(r.label)) generalRouteLabelSet.add(r.label)
  }
  for (const s of parentResolved.singles) {
    if (s.mode !== "independent" && !childIndependentLabels.has(s.label)) {
      generalRouteLabelSet.add(s.label)
    }
  }
  const generalRouteLabels = [...generalRouteLabelSet].sort()

  let overlayChanged = false
  for (const label of generalRouteLabels) {
    const pSingle = parentSingleByLabel.get(label)
    const cSingle = childSingleByLabel.get(label)
    if (pSingle === undefined && cSingle === undefined) continue
    if (pSingle === undefined || cSingle === undefined) {
      overlayChanged = true
      continue
    }
    const pId = behaviorIdOf([{ route: `single:${label}`, plan: pSingle.plan }], identity)
    const cId = behaviorIdOf([{ route: `single:${label}`, plan: cSingle.plan }], identity)
    if (pId !== cId) overlayChanged = true
  }

  const independentSingles = childResolved.singles
    .filter((s) => s.mode === "independent")
    .map((s) => {
      const indRoute = `single:${s.label}:independent`
      const childBehaviorId = behaviorIdOf([{ route: indRoute, plan: s.plan }], identity)
      const pSingle = parentSingleByLabel.get(s.label)
      const parentBehaviorId = pSingle?.mode === "independent"
        ? behaviorIdOf([{ route: indRoute, plan: pSingle.plan }], identity)
        : behaviorIdOf(
            [
              { route: "general", plan: parentResolved.general },
              ...(pSingle !== undefined ? [{ route: `single:${s.label}`, plan: pSingle.plan }] : []),
            ],
            identity,
          )
      return {
        label: s.label,
        changed: parentBehaviorId !== childBehaviorId,
        parentBehaviorId,
        childBehaviorId,
      }
    })
  return {
    generalChanged: generalParentId !== generalChildId || overlayChanged,
    generalParentId,
    generalChildId,
    generalRouteLabels,
    independentSingles,
  }
}

async function assemblePortfolio(
  ctx: V3ActorContext,
  input: { parent: V3Artifact; child: V3Artifact; adoptGeneral: boolean; adoptSingles: readonly string[]; round: number; outDir: string },
): Promise<V3Artifact> {
  const identity = v3ConfigRunIdentityOf(ctx.config)
  const parentManifestPath = resolve(requireNonEmpty(input.parent.portfolio, "parent.portfolio"))
  const childManifestPath = resolve(requireNonEmpty(input.child.portfolio, "child.portfolio"))
  const outDir = resolve(requireNonEmpty(input.outDir, "outDir"))
  const round = requireRound(input.round)
  const parentAccepted = await acceptV3PortfolioArtifact({
    manifestPath: parentManifestPath,
    expectedGameVersion: ctx.config.gameVersion,
    identity,
  })
  const parentResolved = (await loadPortfolioWithValidation(parentManifestPath)).portfolio
  const childResolved = (await loadPortfolioWithValidation(childManifestPath)).portfolio
  await assertV3AbsentDir(outDir, "reflect")

  const adoptSet = new Set(input.adoptSingles)
  const parentSingleByLabel = new Map(parentResolved.singles.map((s) => [s.label, s]))
  const childSingleByLabel = new Map(childResolved.singles.map((s) => [s.label, s]))
  const parentGeneralByLabel = new Map((parentResolved.generalRoutes ?? []).map((r) => [r.label, r]))
  const childGeneralByLabel = new Map((childResolved.generalRoutes ?? []).map((r) => [r.label, r]))

  const assembledSingles: WorkingPortfolio["singles"] = []
  const assembledGeneralRoutes: Array<{ label: string; opponentDeckCode: string }> = []
  const expectedModes: Record<string, PortfolioSingleMode> = {}

  for (const label of parentAccepted.labels) {
    const pSingle = parentSingleByLabel.get(label)
    const cSingle = childSingleByLabel.get(label)
    const pGen = parentGeneralByLabel.get(label)
    const cGen = childGeneralByLabel.get(label)
    const isChildIndependent = cSingle?.mode === "independent"
    if (isChildIndependent) {
      if (adoptSet.has(label)) {
        assembledSingles.push({
          label,
          opponentDeckCode: cSingle.opponentDeckCode,
          mode: "independent",
          plan: cSingle.plan,
        })
        expectedModes[label] = "independent"
      } else if (pSingle !== undefined) {
        assembledSingles.push({
          label,
          opponentDeckCode: pSingle.opponentDeckCode,
          ...(pSingle.mode !== undefined ? { mode: pSingle.mode } : {}),
          plan: pSingle.plan,
        })
        expectedModes[label] = pSingle.mode ?? "overlay"
      } else if (pGen !== undefined) {
        assembledGeneralRoutes.push({ label: pGen.label, opponentDeckCode: pGen.opponentDeckCode })
        expectedModes[label] = "general"
      }
      continue
    }

    const pickedSingle = input.adoptGeneral ? cSingle : pSingle
    const pickedGeneral = input.adoptGeneral ? (cGen ?? pGen) : (pGen ?? cGen)
    if (pickedSingle !== undefined) {
      assembledSingles.push({
        label,
        opponentDeckCode: pickedSingle.opponentDeckCode,
        ...(pickedSingle.mode !== undefined ? { mode: pickedSingle.mode } : {}),
        plan: pickedSingle.plan,
      })
      expectedModes[label] = pickedSingle.mode ?? "overlay"
    } else if (pickedGeneral !== undefined) {
      assembledGeneralRoutes.push({ label: pickedGeneral.label, opponentDeckCode: pickedGeneral.opponentDeckCode })
      expectedModes[label] = "general"
    }
  }

  const working: WorkingPortfolio = {
    general: input.adoptGeneral ? childResolved.general : parentResolved.general,
    singles: assembledSingles,
    ...(assembledGeneralRoutes.length > 0 ? { generalRoutes: assembledGeneralRoutes } : {}),
  }

  const tag = `r${round}-asm`
  const plans = portfolioPlanPaths({ outDir, tag, singleLabels: working.singles.map((s) => s.label) })
  await writeJsonExclusive(plans.general.abs, working.general)
  for (const [index, single] of working.singles.entries()) {
    await writeJsonExclusive(plans.singles[index]!.abs, single.plan)
  }
  await writePortfolioManifest({ outDir, tag, working })

  const accepted = await acceptV3PortfolioArtifact({
    manifestPath: v3GenerationManifestPath(outDir, tag),
    expectedGameVersion: ctx.config.gameVersion,
    expectedLabels: parentAccepted.labels,
    expectedDecks: parentAccepted.decks,
    expectedModes,
    identity,
  })
  return accepted.artifact
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
}
