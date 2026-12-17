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
 * model-tournament — 四模型小型锦标赛编排（WP1，impl-spec-1）。八子命令：
 *
 *   author   r0 起草：逐 model × env × di 的 single 逐格 + general（--opponent-set）
 *            + portfolio manifest 组装（plan:author 子进程，逐模型 env 注入，失败隔离）；
 *            manifest 组装内联在每个 (model, env, di) 的 D+1 个调用全部结束时触发
 *   evolve   r ≥ 1 反思：own-generations 证据组装（tournament-evidence.ts）→
 *            plan:reflect --portfolio --patch --evidence engine-only（失败隔离）
 *   battle   引擎批跑（零 LLM）：默认赛程 = 同代跨模型全矩阵 + 同模型相邻代链批；
 *            config.schedule 可加跨模型跨代（vs-previous）与隔代链（chainGap>1）——
 *            枚举纯逻辑在 tournament-schedule.ts；
 *            幂等续跑（state.json 完成位图）；版本钉扎 fail-fast；state log 按抽样率归档
 *   pipeline 「生成即赛」（2026-09-05 追加，§4.7）：LLM producer（r0=author /
 *            r≥1=evolve）与 battle 调度器并发——调度器把「依赖已就绪」的批持续跑掉，
 *            消除 producer 阶段的引擎空转；producer 结束后 drain，仍依赖未就绪的批
 *            如实记失败（不阻塞后续 invocation 重试）。r≥1 前置校验上一代 battle 全 done
 *   export   summary → tree-bench results 双视角（by-model / by-model-deck）+ mirror-only；
 *            winner 映射：引擎玩家位 0|1|null →（按 perGame.planSide 换算）"p1"|"p2"|"draw"
 *   analyze  逐 results 调 tree-bench analyze + matplotlib 五图（uv run）
 *   status   读 state.json 打印完成位图、失败清单、建议的下一步
 *   archive  冷代次压缩归档（核心在 tournament-archive.ts）：r ≤ --through 的 pair 级
 *            game-* 明细打包 archive/round-<r>/<pair>.tar.gz（tar -tzf 条目校验一致
 *            后才删原目录；链批默认保留，--include-chain 才归档；上游 evolve 未 done
 *            的代跳过；不改 state 位图）。恢复 = tar -xzf <tarball> -C battles/<pair>
 *
 * 用法（gi-agent 包目录内）：
 *   pnpm exec gnx scripts/ops/model-tournament.ts <config.json> <子命令> [--round <N>] [--dense-subset <N>]
 *   pnpm exec gnx scripts/ops/model-tournament.ts <config.json> archive --through <N> [--include-chain] [--dry-run]
 *
 * --round <N>：evolve/battle/pipeline 只处理该代（pipeline 缺省自动判定最小未完成代）；
 *   --dense-subset 透传 analyze。
 * config.llmConcurrency：author/evolve 的 LLM 单元并发**全局上限**（可选，默认 3，正整数 ≥1）；
 *   config.models[].concurrency 可选，按模型分桶——每模型一个独立有界池（上限 = 该字段
 *   ?? 全局 llmConcurrency，正整数 ≥1），各桶并行 drain，慢供应商不队头阻塞其余模型；
 *   不设该字段时行为与全局池逐一致（增量兼容，旧 config 不改）。不设全局总闸。
 * config.concurrency：battle 批进程并发（可选，默认 4，正整数 ≥1；批内引擎并发恒 1——
 *   引擎在单 node 进程内是单线程，批间进程级并行才有效）。
 *   pipeline 资源预算：LLM 单元（网络等待型，默认全局 3）与 battle 批进程（CPU 型，默认 4）
 *   天然互补，无需联动节流。
 *   单元 = 独立凭据注入/独立 out/独立 state key，state.json 落盘经互斥串行化——
 *   见 scripts/ops/async-pool.ts。
 *
 * 设计纪律（impl-spec-0 §2）：
 * - 只编排子进程（plan:author / plan:batch / plan:reflect / tree-bench analyze / plots），
 *   不重新实现任何批跑/反思逻辑；全部中间产物写 outRoot 下 JSON，不依赖内存状态跨调用；
 * - LLM 失败不中断批任务（记录 + 继续 + 末尾汇总 exit 1）；引擎侧一致性错误
 *   （版本错配、对手对齐）fail-fast；
 * - tournament.json 只写 apiKeyEnv 名，key 值从进程 env 注入子进程；任何文件不落盘 key 值；
 * - pair 目录名 = plan 侧选手在前（见 tournament-config.ts 命名约定）；
 * - 链批（同模型跨代）state log 恒全量保留（organizer 试点需要）；跨模型批按
 *   gameArchive.stateLogSample 以 seed 确定性抽样。
 */

import { spawnSync, execFile } from "node:child_process"
import { promisify } from "node:util"
import { runReflectRound } from "./tournament-reflect-round.js"
import { issueReplayManifest } from "./tournament-replay-authority.js"
import { validateChampionConfig, type ChampionBatchRunner } from "./tournament-champion.js"
import { reflectOptions } from "./tournament-reflect-options.js"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readFile, writeFile, rename, rm, unlink } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { Version } from "@gi-tcg/core"
import { loadPortfolioWithValidation, validateStrictPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
// B1：多候选机制化差异判据（与 plan:author 的 --candidate-differentiation 同一函数）
import { candidateMechanismDiffOf } from "../../src/runtime/plan-oneshot/plan-diff.js"
import {
  allocateRatingBattleSeeds,
  parseSeedPoolsV1,
  reflectEvidenceSeedsOf,
  ratingSeedsOf,
  seedPoolBattleCapacityErrors,
  seedPoolReservationErrors,
  validateSeedPoolsV1,
  type SeedPoolsV1,
  type SeedPoolReservation,
} from "../../src/runtime/plan-oneshot/seed-pools.js"
import type { PlanTraceSeedPoolTag } from "../../src/runtime/plan-oneshot/trace.js"
import { createFixedR1MechanicMetricSet } from "../../src/runtime/plan-oneshot/metric-presets.js"
import { buildPlayerGraph, buildPlayerGraphsByPeriod, formatComponents } from "./results-connectivity.js"
import {
  resolveTournamentConfig,
  playerIdOf,
  pairDirOf,
  cellDirOf,
  deriveSeed,
  injectedEnvOf,
  type ResolvedTournament,
  type TournamentModel,
  type TournamentConfig,
} from "./tournament-config.js"
import {
  clearFailure,
  loadState,
  saveState,
  isDone,
  markDone,
  recordFailure,
  countDone,
  type TournamentState,
} from "./tournament-state.js"
import { buildEvidenceGroups, selectEvidenceGroups } from "./tournament-evidence.js"
import {
  keepParentArtifactValid,
  keepParentKeyOf,
  keepParentUnitOf,
  materializeKeepParent,
  parseKeepParentRecovery,
  type KeepParentRecovery,
} from "./tournament-keep-parent.js"
import {
  collectResults,
  parseSeedClusterManifest,
  type SeedClusterManifestV1,
} from "./tournament-export.js"
import { enumerateSchedule, type BatchSpec } from "./tournament-schedule.js"
import { archiveColdRounds, countArchivedTarballs } from "./tournament-archive.js"
import { createSerializedSaver, resolveBucketConcurrency, runBucketedPool, runPool, spawnPnpmAsync } from "./async-pool.js"
import { assessArtifactQuality } from "../../src/runtime/plan-oneshot/cli/artifact-quality.js"
import { incompleteBattleRounds, portfolioManifestFileName } from "../../src/runtime/plan-oneshot/cli/portfolio-compose/quality.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import {
  battleKey,
  installWake,
  runBattleScheduler,
  type WakeSignal,
} from "./tournament-scheduler.js"
import {
  carryForwardParentPortfolio,
  evaluateAcceptanceGate,
  publishStagedPortfolio,
  resolveAcceptanceGateConfig,
  type AcceptanceGateBatchRunner,
  type AcceptanceGateOpponent,
  type AcceptanceGateVerdict,
} from "./tournament-acceptance-gate.js"

// ── 常量 ─────────────────────────────────────────────────────────────────

/** author/reflect 单次子进程超时（harness 4 轮 × 长推理模型单轮 20-40 分钟实测，4h 余量） */
const LLM_TIMEOUT_MS = 4 * 60 * 60 * 1000
/** battle 单批超时（引擎零 LLM；30 局分钟级，留 2h 余量） */
const BATTLE_TIMEOUT_MS = 2 * 60 * 60 * 1000
const AUTHOR_ATTEMPTS = 3
const REFLECT_ATTEMPTS = 2
const ANALYZE_BOOTSTRAP = 200

/**
 * P2/P3（2026-11-05）：compose/reflect 的 harness 轮次上限，唯一读取点。
 * 缺省 4 = legacy；正式矩阵 compose=6、reflect=10（配置冻结在 tournament.json）。
 * 这里返回的是要传进子进程 argv 的 `["--turns", N]` 片段——测试直接断言该片段。
 */
export function harnessTurnsArgsOf(config: TournamentConfig, kind: "single" | "compose" | "reflect"): string[] {
  const turns = kind === "single"
    ? (config.singleTurns ?? 4)
    : kind === "compose" ? (config.composeTurns ?? 4) : (config.reflectTurns ?? 4)
  return ["--turns", String(turns)]
}

/**
 * 受控恢复通道（2026-11-06 用户批准，范围仅限 r1 缺失/失败的 reflect 单元）：
 * `<outRoot>/RECOVERY-reflect-turns.json` 显式声明单代恢复轮次预算。约束：
 * - 只对声明 round 的未完成单元生效；已通过单元与其它代际（r2–r4 仍用 config.reflectTurns）不受影响；
 * - 必须携带 tournament.json 的 sha256；配置被改动时 fail-fast，不得静默放宽；
 * - attempts / 种子派生 / 温度 / 证据 / 卡组 / 赛程 / final·admissible·scopeComplete·planWritten 硬门不变，
 *   salvage 继续拒绝（恢复预算差异须在 CONFIG-CHANGE / 报告中标注，不用于跨模型强度公平比较）。
 */
export interface ReflectTurnsRecovery {
  schema: "recovery-reflect-turns/1"
  approvedAt: string
  approvedBy: string
  /** 显式允许的代际（1..config.rounds，升序去重）；只有这些代际的**缺失**单元用 turns。 */
  rounds: number[]
  turns: number
  scope: "missing-only"
  configSha256Before: string
  note: string
}

/** 该代是否用恢复轮次：recovery 未启用 / 该代不在显式 rounds 内 ⇒ undefined（走 config.reflectTurns）。 */
export function reflectRecoveryTurnsOf(recovery: ReflectTurnsRecovery | undefined, round: number): number | undefined {
  if (recovery === undefined) return undefined
  return recovery.rounds.includes(round) ? recovery.turns : undefined
}

export function parseReflectTurnsRecovery(
  raw: unknown,
  configSha256: string,
  config: TournamentConfig,
): { recovery?: ReflectTurnsRecovery; errors: string[] } {
  const errors: string[] = []
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["RECOVERY-reflect-turns.json 必须是 JSON 对象"] }
  }
  const o = raw as Record<string, unknown>
  if (o.schema !== "recovery-reflect-turns/1") errors.push(`schema 必须是 recovery-reflect-turns/1（实际 ${String(o.schema)}）`)
  if (typeof o.approvedAt !== "string" || Number.isNaN(Date.parse(o.approvedAt))) errors.push("approvedAt 缺失或不可解析")
  if (typeof o.approvedBy !== "string" || o.approvedBy.length === 0) errors.push("approvedBy 缺失")
  // rounds 显式数组（推荐）；兼容旧的单值 `round`。两者都没有 ⇒ 错误。
  let roundsInput: unknown[] | null = null
  if (Array.isArray(o.rounds)) roundsInput = o.rounds
  else if (Number.isInteger(o.round)) roundsInput = [o.round]
  if (roundsInput === null) {
    errors.push("rounds 必须是整数数组（1..config.rounds；兼容旧字段 round）")
  } else {
    const bad = roundsInput.filter((x) => !Number.isInteger(x) || (x as number) < 1 || (x as number) > config.rounds)
    if (bad.length > 0) errors.push(`rounds 含非法代际：${JSON.stringify(bad)}（允许 1..${String(config.rounds)}）`)
    if (new Set(roundsInput).size !== roundsInput.length) errors.push("rounds 不得重复")
    if (roundsInput.length === 0) errors.push("rounds 不得为空")
  }
  if (!Number.isInteger(o.turns) || (o.turns as number) < 1 || (o.turns as number) > 20) {
    errors.push(`turns 必须是 1..20 的整数（实际 ${String(o.turns)}）`)
  }
  if (o.scope !== "missing-only") errors.push('scope 必须是 "missing-only"（已通过单元不得重跑）')
  if (o.configSha256Before !== configSha256) {
    errors.push(`configSha256Before 与当前 tournament.json sha256 不一致（${String(o.configSha256Before)} ≠ ${configSha256}）`)
  }
  if (typeof o.note !== "string" || o.note.length === 0) errors.push("note 缺失（须说明批准范围与不变项）")
  if (errors.length > 0) return { errors }
  const rounds = [...new Set(roundsInput as number[])].sort((a, b) => a - b)
  return {
    recovery: {
      schema: "recovery-reflect-turns/1",
      approvedAt: o.approvedAt as string,
      approvedBy: o.approvedBy as string,
      rounds,
      turns: o.turns as number,
      scope: "missing-only",
      configSha256Before: o.configSha256Before as string,
      note: o.note as string,
    },
    errors,
  }
}

/**
 * P5（2026-11-05）：整代成功后清除合成失败 `generation|r<r>`。
 * 返回被清除的 key（便于日志/测试）；不触碰未完成代。纯函数（complete 谓词注入）。
 */
export function reconcileGenerationFailures(
  state: TournamentState,
  rounds: number,
  isComplete: (round: number) => boolean,
): string[] {
  const cleared: string[] = []
  for (let r = 1; r <= rounds; r++) {
    const key = `generation|r${r}`
    if (!isComplete(r)) continue
    if (!state.failures.some((failure) => failure.key === key)) continue
    clearFailure(state, key)
    cleared.push(key)
  }
  return cleared
}

/** LLM 重试的 seed 偏移质数（唯一派生规则，预留审计与 args 改写共用） */
export const LLM_ATTEMPT_SEED_PRIME = 1009

/**
 * 纯函数：第 `attempt` 次 LLM 调用的 seed。attempt 1 = base（可复现），
 * attempt ≥2 = base + attempt × 1009（同 base+prompt 的确定性端点不会原样重放）。
 * 这是重试 seed 的**唯一**派生点；`auxiliarySeedReservationsOf` 与调用前检查共用。
 */
export function llmAttemptSeedOf(baseSeed: number, attempt: number): number {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`LLM attempt 必须是 ≥1 的整数（实为 ${JSON.stringify(attempt)}）`)
  }
  if (!Number.isFinite(baseSeed)) {
    throw new Error(`LLM baseSeed 必须是有限数（实为 ${JSON.stringify(baseSeed)}）`)
  }
  return attempt === 1 ? baseSeed : baseSeed + attempt * LLM_ATTEMPT_SEED_PRIME
}

/**
 * 纯函数：按 attempt 改写 `--seed` 参数（attempt 1 原样返回；无 `--seed`/非数字时原样返回）。
 * 与 `llmAttemptSeedOf` 同源；导出供窄测试固定重试规则。
 */
export function retryArgsForAttempt(args: readonly string[], attempt: number): string[] {
  if (attempt === 1) return [...args]
  const index = args.indexOf("--seed")
  if (index < 0 || index + 1 >= args.length) return [...args]
  const baseSeed = Number(args[index + 1])
  if (!Number.isFinite(baseSeed)) return [...args]
  const next = [...args]
  next[index + 1] = String(llmAttemptSeedOf(baseSeed, attempt))
  return next
}

/** LLM 调用最多会用的重试次数（author/compose=3、reflect=2 ⇒ 预留审计覆盖到 3） */
const MAX_LLM_ATTEMPTS = Math.max(AUTHOR_ATTEMPTS, REFLECT_ATTEMPTS)

// ── 运行上下文 ───────────────────────────────────────────────────────────

interface Ctx {
  config: TournamentConfig
  resolved: ResolvedTournament
  configPath: string
  outRoot: string
  statePath: string
  state: TournamentState
  /** gi-agent 包目录（子进程 cwd） */
  giRoot: string
  benchmarkRoot: string
  treeBenchRoot: string
  roundFilter: number | undefined
  denseSubset: number | undefined
  /** 可选：导出时写入每局 seedCluster 的显式清单 */
  seedClusters?: SeedClusterManifestV1
  /**
   * 可选：seed-pools/1（显式 E/V/H 清单）。给出时每代评级批从 V_r 的 raw seed 分配对局、
   * 逐批写 seedPool 标签，reflect 证据按 E_r 校验；缺省 = legacy（seedBase 梯不变）。
   */
  seedPools?: SeedPoolsV1
  /** 可选：受控恢复的 reflect 轮次覆盖（RECOVERY-reflect-turns.json；只对声明 round 的缺失单元生效） */
  reflectTurnsRecovery?: ReflectTurnsRecovery
  /** 可选：显式批准保留 r0 的降级单元；不写入 state.done，不计入正常 reflect 通过数 */
  keepParentRecovery?: KeepParentRecovery
  /** battle 调度器唤醒钩子（pipeline 模式由 battleScheduler 安装；producer markDone 后
   *  经 notifyStateChange 触发重扫；缺省未安装时为 no-op） */
  wakeScheduler?: () => void
}

function fail(message: string): never {
  console.error(`[fatal] ${message}`)
  process.exit(1)
}

/** state.json 落盘互斥：并行 LLM worker 对内存对象 markDone/recordFailure 后排队整体落盘 */
const saveStateSerialized = createSerializedSaver((ctx: Ctx) => saveState(ctx.statePath, ctx.state))

/** producer 状态变更后唤醒 battle 调度器（未安装时 no-op——独立子命令模式） */
function notifyStateChange(ctx: Ctx): void {
  ctx.wakeScheduler?.()
}

/** LLM 单元并发度全局上限（config.llmConcurrency，缺省 3，正整数 ≥1） */
function llmConcurrencyOf(config: TournamentConfig): number {
  return resolveBucketConcurrency(config.llmConcurrency, 3)
}

/**
 * 逐模型分桶上限：model.concurrency ?? 全局 llmConcurrency（正整数 ≥1）。
 * 缺省（旧 config 无该字段）→ 每模型上限 = 全局值（等价于全局池行为，增量兼容）。
 */
function modelLimitsOf(config: TournamentConfig): Map<string, number> {
  const global = llmConcurrencyOf(config)
  return new Map(config.models.map((m) => [m.name, resolveBucketConcurrency(m.concurrency, global)]))
}

/** 分桶日志（中文简洁）：`name=上限` 列表 */
function formatModelLimits(limits: Map<string, number>): string {
  return [...limits].map(([name, n]) => `${name}=${n}`).join("，")
}

/** battle 批进程并发度（config.concurrency，缺省 4，正整数 ≥1——不再钳 8，便于高核数 ECS 扩展） */
export function battleConcurrencyOf(config: TournamentConfig): number {
  const n = config.concurrency
  if (!Number.isInteger(n) || (n as number) < 1) return 4
  return n as number
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await readFile(path)
    return true
  } catch {
    return false
  }
}

/** 原子 JSON 写盘（临时文件 + rename，失败兜底直写） */
async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${path}.tmp`
  try {
    await writeFile(tmp, text, "utf-8")
    await rename(tmp, path)
  } catch {
    await writeFile(path, text, "utf-8")
  }
}

/** 子进程统一封装（Windows 下 pnpm 是 .cmd——shell: true） */
function spawnPnpm(
  args: string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): { ok: boolean; output: string; timedOut: boolean } {
  const res = spawnSync("pnpm", args, {
    cwd: opts.cwd,
    // 逐模型凭据注入（impl-spec-1 §4.1）：opts.env 必须真正传给子进程——
    // 否则 author/reflect 子进程永远拿不到 OPENAI_API_KEY/OPENAI_BASE_URL/OPENAI_MODEL
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    shell: true,
    encoding: "utf-8",
    timeout: opts.timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim()
  const timedOut = res.error !== undefined && "code" in res.error && (res.error as { code?: string }).code === "ETIMEDOUT"
  return { ok: res.status === 0, output, timedOut }
}

function tail(text: string, lines = 10): string {
  return text.trim().split("\n").slice(-lines).join("\n")
}

/** 引擎侧一致性错误（版本错配/对手对齐）检测——命中即 fail-fast（impl-spec-0 §2.5） */
function isEngineConsistencyError(output: string): boolean {
  return output.includes("对手错位") || (output.includes("gameVersion") && output.includes("冲突"))
}

// ── 路径约定（outRoot 下；impl-spec-1 §3）────────────────────────────────

const plansDir = (ctx: Ctx, model: string, env: string): string => join(ctx.outRoot, "plans", model, env)
const portfolioDir = (ctx: Ctx, model: string, env: string, di: number): string =>
  join(ctx.outRoot, "portfolios", model, env, String(di))
const versionedPortfolioManifestPath = (ctx: Ctx, model: string, env: string, di: number, round: number): string =>
  join(portfolioDir(ctx, model, env, di), portfolioManifestFileName(round))
const battlesCellDir = (ctx: Ctx, pairName: string, env: string, di: number, dj: number): string =>
  join(ctx.outRoot, "battles", pairName, env, cellDirOf(di, dj))

/** 环境元素（label → resolved envs 条目） */
function envOf(ctx: Ctx, envLabel: string): ResolvedTournament["envs"][number] {
  const e = ctx.resolved.envs.find((x) => x.label === envLabel)
  if (!e) fail(`环境 ${envLabel} 不在 config 中`)
  return e
}

// ── 初始化 ───────────────────────────────────────────────────────────────

async function initCtx(configPath: string, roundFilter?: number, denseSubset?: number): Promise<Ctx> {
  const raw = JSON.parse(await readFile(configPath, "utf-8")) as unknown
  const resolved = resolveConfigOrDie(raw)
  const giRoot = process.cwd()
  const outRoot = resolve(giRoot, resolved.config.outRoot)
  // seed-pools/1（可选）：旧 config 不给该键 = legacy，以下整段跳过、行为逐字节不变。
  // 给出时在创建/运行任何批之前 fail-fast：显式 raw/derived 清单、跨池碰撞、
  // E_r = V_{r-1} 轮换与访问标签全部校验；并检查每代评级批容量、reflect E_r 覆盖，
  // 以及 author/reflect/analyze 的 seedBase 派生值与池 raw+派生的预留冲突。
  let seedPools: SeedPoolsV1 | undefined
  if (resolved.config.seedPoolsFile !== undefined) {
    const seedPoolsPath = resolve(giRoot, resolved.config.seedPoolsFile)
    let rawSeedPools: unknown
    try {
      rawSeedPools = JSON.parse(await readFile(seedPoolsPath, "utf-8")) as unknown
    } catch (error) {
      fail(`seedPoolsFile 读取失败：${seedPoolsPath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    const parsedSeedPools = parseSeedPoolsV1(rawSeedPools)
    if (!parsedSeedPools.config) {
      fail(
        `seed-pools/1 校验失败（${parsedSeedPools.errors.length} 项）：\n`
          + parsedSeedPools.errors.map((error) => `  - ${error}`).join("\n"),
      )
    }
    const seedPoolsValidation = validateSeedPoolsV1(parsedSeedPools.config)
    if (!seedPoolsValidation.ok) {
      fail(
        `seed-pools/1 校验失败（${seedPoolsValidation.errors.length} 项）：\n`
          + seedPoolsValidation.errors.map((error) => `  - ${error}`).join("\n"),
      )
    }
    seedPools = parsedSeedPools.config
    const batches = enumerateSchedule({
      models: resolved.config.models.map((model) => model.name),
      envs: resolved.envs.map((env) => ({ label: env.label, deckCount: env.decks.length })),
      rounds: resolved.config.rounds,
      ...(resolved.config.schedule !== undefined ? { schedule: resolved.config.schedule } : {}),
    })
    const batchCountByRound = new Map<number, number>()
    for (const spec of batches) {
      batchCountByRound.set(spec.round, (batchCountByRound.get(spec.round) ?? 0) + 1)
    }
    const poolErrors = seedPoolsScheduleErrors({
      seedPools,
      config: resolved.config,
      envs: resolved.envs,
      batchCountByRound,
    })
    if (poolErrors.length > 0) {
      fail(
        `seed-pools 与锦标赛赛程/预留种子对账失败（${poolErrors.length} 项）：\n`
          + poolErrors.map((error) => `  - ${error}`).join("\n"),
      )
    }
  }
  if (resolved.config.champion) {
    const all = enumerateSchedule({ models: resolved.config.models.map(m => m.name), envs: resolved.envs.map(e => ({label:e.label,deckCount:e.decks.length})), rounds:resolved.config.rounds, schedule:resolved.config.schedule })
    const excluded = seedPools ? seedPools.pools.flatMap(p => [...p.rawSeeds]) : all.flatMap(spec => {
      const pair = pairDirOf(playerIdOf(spec.planModel,spec.planRound),playerIdOf(spec.oppModel,spec.oppRound))
      const base = deriveSeed(resolved.config.seedBase,["battle",pair,spec.envLabel,spec.di,spec.dj,spec.round])
      return Array.from({length:2*resolved.config.gamesPerCell},(_,j)=>base+j)
    })
    validateChampionConfig(resolved.config.champion,excluded)
  }
  // seed-clusters/1（可选）：导出时给每局写显式 seedCluster。清单内容错误 fail-fast；
  // 缺省 = 每局 `seed:<seed>` 单例簇，仍不按局号推断。
  let seedClusters: SeedClusterManifestV1 | undefined
  if (resolved.config.seedClusterFile !== undefined) {
    const seedClusterPath = resolve(giRoot, resolved.config.seedClusterFile)
    let rawSeedClusters: unknown
    try {
      rawSeedClusters = JSON.parse(await readFile(seedClusterPath, "utf-8")) as unknown
    } catch (error) {
      fail(`seedClusterFile 读取失败：${seedClusterPath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    const parsedSeedClusters = parseSeedClusterManifest(rawSeedClusters)
    if (!parsedSeedClusters.manifest) {
      fail(
        `seed-clusters/1 校验失败（${parsedSeedClusters.errors.length} 项）：\n`
          + parsedSeedClusters.errors.map((error) => `  - ${error}`).join("\n"),
      )
    }
    seedClusters = parsedSeedClusters.manifest
  }
  await mkdir(outRoot, { recursive: true })
  // 受控恢复通道（可选）：RECOVERY-reflect-turns.json 单代轮次预算；校验失败 fail-fast，
  // 不允许静默放宽；缺省（文件不存在）= 行为不变。
  const configSha256 = createHash("sha256").update(await readFile(configPath)).digest("hex")
  let reflectTurnsRecovery: ReflectTurnsRecovery | undefined
  const recoveryPath = join(outRoot, "RECOVERY-reflect-turns.json")
  if (existsSync(recoveryPath)) {
    let rawRecovery: unknown
    try {
      rawRecovery = JSON.parse(await readFile(recoveryPath, "utf-8")) as unknown
    } catch (error) {
      fail(`RECOVERY-reflect-turns.json 不可解析：${recoveryPath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    const parsedRecovery = parseReflectTurnsRecovery(rawRecovery, configSha256, resolved.config)
    if (!parsedRecovery.recovery) {
      fail(
        "RECOVERY-reflect-turns.json 校验失败（" + parsedRecovery.errors.length + " 项）：\n"
          + parsedRecovery.errors.map((error) => "  - " + error).join("\n"),
      )
    }
    reflectTurnsRecovery = parsedRecovery.recovery
    console.log(
      `[recovery] reflect 轮次恢复：rounds=[${reflectTurnsRecovery.rounds.join(",")}] turns=${String(reflectTurnsRecovery.turns)}`
      + `（scope=missing-only，approvedAt=${reflectTurnsRecovery.approvedAt}；其余代际仍用 config.reflectTurns）`,
    )
  }
  let keepParentRecovery: KeepParentRecovery | undefined
  const keepParentPath = join(outRoot, "RECOVERY-keep-parent.json")
  if (existsSync(keepParentPath)) {
    let rawKeepParent: unknown
    try {
      rawKeepParent = JSON.parse(await readFile(keepParentPath, "utf-8")) as unknown
    } catch (error) {
      fail(`RECOVERY-keep-parent.json 不可解析：${keepParentPath}（${error instanceof Error ? error.message : String(error)}）`)
    }
    const parsedKeepParent = parseKeepParentRecovery(rawKeepParent, configSha256, resolved.config, resolved.envs)
    if (!parsedKeepParent.recovery) {
      fail(`RECOVERY-keep-parent.json 校验失败（${parsedKeepParent.errors.length} 项）：\n`
        + parsedKeepParent.errors.map((error) => `  - ${error}`).join("\n"))
    }
    keepParentRecovery = parsedKeepParent.recovery
    console.log(`[recovery] keep-parent：rounds=[${keepParentRecovery.rounds.join(",")}] units=${keepParentRecovery.units.length}`
      + "（仅显式清单；不计入正常 reflect 通过数）")
  }
  await writeJson(join(outRoot, "tournament.resolved.json"), resolvedSnapshotOf(resolved, configPath, new Date().toISOString()))
  const statePath = join(outRoot, "state.json")
  const state = await loadState(statePath, configPath)
  return {
    config: resolved.config,
    resolved,
    configPath,
    outRoot,
    statePath,
    state,
    giRoot,
    benchmarkRoot: resolve(giRoot, "../benchmark"),
    treeBenchRoot: resolve(giRoot, "../benchmark/tree-bench"),
    roundFilter,
    denseSubset,
    ...(reflectTurnsRecovery !== undefined ? { reflectTurnsRecovery } : {}),
    ...(keepParentRecovery !== undefined ? { keepParentRecovery } : {}),
    ...(seedClusters !== undefined ? { seedClusters } : {}),
    ...(seedPools !== undefined ? { seedPools } : {}),
  }
}

/** 一个对战批的种子分配（seed-pools 启用时来自 V_r；legacy 返回 null） */
export interface BattleBatchSeedAssignment {
  /** 显式 raw seed 清单（本批局数 = seeds.length） */
  seeds: number[]
  /** 旧 summary 字段；= seeds[0]（不参与展开） */
  seedBase: number
  /** 写入 trace/summary 的池标签 */
  seedPool: PlanTraceSeedPoolTag
}

/**
 * 纯函数：锦标赛一个对战批的种子分配。seed-pools 启用时从 V_r 的显式清单按批 key 码位序
 * 切片（`allocateRatingBattleSeeds`），**不再使用 seedBase 梯**；缺省 legacy 返回 null，
 * 由调用方回退旧 `deriveSeed(seedBase, ["battle", ...])`。
 * 导出为纯函数：窄测试用它证明“对局实际拿到的是池 seed，不是 seedBase 派生值”。
 */
export function battleBatchSeedsOf(input: {
  seedPools?: SeedPoolsV1
  round: number
  batchKey: string
  roundBatchKeys: readonly string[]
  gamesPerCell: number
}): BattleBatchSeedAssignment | null {
  if (input.seedPools === undefined) return null
  const allocation = allocateRatingBattleSeeds(input.seedPools, {
    round: input.round,
    batchKey: input.batchKey,
    roundBatchKeys: input.roundBatchKeys,
    seedsPerBatch: 2 * input.gamesPerCell,
  })
  return {
    seeds: allocation.seeds,
    seedBase: allocation.seedBase,
    seedPool: {
      poolId: allocation.poolId,
      pool: allocation.pool,
      deriveVersion: allocation.deriveVersion,
      frozenAt: allocation.frozenAt,
    },
  }
}

/**
 * seed-pools 启用时的赛程/预留静态审计（initCtx 在开跑前调用）：
 * - 每代评级批容量（V_r 是否够 all batches × 2K）；
 * - 每代 reflect 是否有 E_r；
 * - author/reflect/portfolio-compose/analyze 的 seedBase 派生值与池 raw+六路派生值的预留冲突。
 * 导出为纯函数供窄测试；旧输入不调用。
 */
export function seedPoolsScheduleErrors(input: {
  seedPools: SeedPoolsV1
  config: TournamentConfig
  envs: ResolvedTournament["envs"]
  batchCountByRound: ReadonlyMap<number, number>
}): string[] {
  const errors: string[] = []
  const { seedPools } = input
  for (const [round, batchCount] of [...input.batchCountByRound.entries()].sort((a, b) => a[0] - b[0])) {
    errors.push(...seedPoolBattleCapacityErrors(seedPools, {
      round,
      batchCount,
      seedsPerBatch: 2 * input.config.gamesPerCell,
    }))
  }
  for (let round = 1; round <= input.config.rounds; round++) {
    if (!seedPools.pools.some((pool) => pool.role === "evidence" && pool.round === round)) {
      errors.push(`seed-pools 启用后第 ${round} 代 reflect 需要 E_${round}（池配置缺该代次）`)
    }
  }
  errors.push(...seedPoolReservationErrors(seedPools, auxiliarySeedReservationsOf(input.config, input.envs)))
  return errors
}

/**
 * 锦标赛自身的 seedBase 派生值（不是对局 raw seed）：author（general/single）、
 * portfolio-compose、reflect、analyze 的种子。seed-pools 启用时这些值与池 raw/派生值
 * 审计（`seedPoolReservationErrors`），避免编排侧随机源与对局种子池重叠。
 * 导出为纯函数供窄测试；旧输入不调用。
 */
export function auxiliarySeedReservationsOf(
  config: TournamentConfig,
  envs: ResolvedTournament["envs"],
): SeedPoolReservation[] {
  const reservations: SeedPoolReservation[] = [
    { label: "analyze:seed", seeds: [config.seedBase] },
  ]
  /** 把 base seed 的全部重试 attempt 都登记（与 runLlmSubprocess 的改写同源）。 */
  const pushAttempts = (label: string, baseSeed: number): void => {
    for (let attempt = 1; attempt <= MAX_LLM_ATTEMPTS; attempt++) {
      reservations.push({
        label: `${label}/attempt-${attempt}`,
        seeds: [llmAttemptSeedOf(baseSeed, attempt)],
      })
    }
  }
  for (const model of config.models) {
    for (const env of envs) {
      for (let di = 0; di < env.decks.length; di++) {
        pushAttempts(
          `author:${model.name}/${env.label}/d${di}/general`,
          deriveSeed(config.seedBase, ["author", model.name, env.label, di, "general"]),
        )
        for (let dj = 0; dj < env.decks.length; dj++) {
          pushAttempts(
            `author:${model.name}/${env.label}/d${di}/vs-d${dj}`,
            deriveSeed(config.seedBase, ["author", model.name, env.label, di, dj]),
          )
        }
        pushAttempts(
          `portfolio-compose:${model.name}/${env.label}/d${di}`,
          deriveSeed(config.seedBase, ["portfolio-compose", model.name, env.label, di]),
        )
        for (let round = 1; round <= config.rounds; round++) {
          pushAttempts(
            `reflect:${model.name}/${env.label}/d${di}/r${round}`,
            deriveSeed(config.seedBase, ["reflect", model.name, env.label, di, round]),
          )
        }
      }
    }
  }
  return reservations
}

function resolveConfigOrDie(raw: unknown): ResolvedTournament {
  try {
    return resolveTournamentConfig(raw)
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
  }
}

// ── 通用 LLM 子进程（author / reflect；失败隔离 + 重试）──────────────────

async function runLlmSubprocess(
  ctx: Ctx,
  model: TournamentModel,
  envInjection: NodeJS.ProcessEnv,
  key: string,
  script: "plan:author" | "plan:reflect" | "plan:compose",
  args: string[],
  attempts: number,
  validateArtifact?: () => Promise<void>,
  retryDelayMs = 5000,
): Promise<boolean> {
  let lastOutput = ""
  // 逐 attempt 变 seed：同 seed + 同 prompt 的确定性端点会把失败原样重放，外层 3 次
  // 重试等于白跑（本 run 实测 deepseek/minimax 镜像单元 3 次 attempt 的 --seed 完全相同）。
  // 首个 attempt 保持配置里的 seed（可复现），后续 attempt 加质数偏移换取不同采样；
  // 规则唯一来源 = retryArgsForAttempt / llmAttemptSeedOf（预留审计共用）。
  for (let attempt = 1; attempt <= attempts; attempt++) {
    console.log(`[${script}] ${key}（attempt ${attempt}/${attempts}）`)
    const attemptArgs = retryArgsForAttempt(args, attempt)
    // seed-pools 启用时：改 seed 前用同一预留检查兜住重试 seed（不仅靠静态审计覆盖 attempt）。
    if (ctx.seedPools !== undefined && attempt > 1) {
      const seedIndex = args.indexOf("--seed")
      const baseSeed = seedIndex >= 0 && seedIndex + 1 < args.length ? Number(args[seedIndex + 1]) : Number.NaN
      if (Number.isFinite(baseSeed)) {
        const errors = seedPoolReservationErrors(ctx.seedPools, [{
          label: `llm-retry:${script}:${key}:attempt-${attempt}`,
          seeds: [llmAttemptSeedOf(baseSeed, attempt)],
        }])
        if (errors.length > 0) {
          fail(`LLM 重试 seed 与种子池冲突（${script}/${key}/attempt-${attempt}）：\n`
            + errors.map((error) => `  - ${error}`).join("\n"))
        }
      }
    }
    const r = await spawnPnpmAsync(["run", script, "--", ...attemptArgs], {
      cwd: ctx.giRoot,
      env: envInjection,
      timeoutMs: LLM_TIMEOUT_MS,
    })
    if (r.ok) {
      try {
        await validateArtifact?.()
        markDone(ctx.state, key)
        await saveStateSerialized(ctx)
        notifyStateChange(ctx)
        return true
      } catch (e) {
        lastOutput = e instanceof Error ? e.message : String(e)
        console.error(`[${script}] ${key} attempt ${attempt} 产物准入失败：${lastOutput}`)
        if (attempt < attempts) await sleep(retryDelayMs)
        continue
      }
    }
    lastOutput = r.output
    console.error(`[${script}] ${key} attempt ${attempt} 失败${r.timedOut ? "（超时）" : ""}：\n${tail(r.output)}`)
    if (attempt < attempts) await sleep(retryDelayMs)
  }
  recordFailure(ctx.state, key, script === "plan:reflect" ? "evolve" : "author", lastOutput || "未知错误（无输出）")
  await saveStateSerialized(ctx)
  notifyStateChange(ctx)
  return false
}

async function finishWithFailureCheck(ctx: Ctx, subcommand: string): Promise<void> {
  await saveState(ctx.statePath, ctx.state)
  const failures = ctx.state.failures.filter((f) => f.subcommand === subcommand)
  if (failures.length > 0) {
    console.error(`\n[${subcommand}] ${failures.length} 个失败（可重跑本子命令只补缺）：`)
    for (const f of failures) console.error(`  - ${f.key}：${f.error.split("\n")[0]?.slice(0, 200)}`)
    process.exit(1)
  }
}

// ── author（r0；唯一大 LLM 阶段；impl-spec-1 §4.1）────────────────────────

async function cmdAuthor(ctx: Ctx): Promise<void> {
  await authorProducer(ctx)
  await finishWithFailureCheck(ctx, "author")
}

/** 窄测试用的 Ctx 形状（不执行任何子进程时需要构造的字段全集）。 */
export type AuthorContext = Ctx

/**
 * author 编排的子进程注入点：缺省 = 真实 pnpm 子进程；测试可注入假实现，
 * 从而在不调用付费 LLM 的前提下验证完整十会话编排（General → 8×Single → compose）。
 */
export type AuthorRunLlm = (
  ctx: Ctx,
  model: TournamentModel,
  envInjection: NodeJS.ProcessEnv,
  key: string,
  script: "plan:author" | "plan:reflect" | "plan:compose",
  args: string[],
  attempts: number,
  validateArtifact?: () => Promise<void>,
) => Promise<boolean>

export interface AuthorProducerDeps {
  /** 覆盖 plan:author / plan:compose 的子进程执行（缺省真实子进程） */
  runLlm?: AuthorRunLlm
  /** 单元失败重试间隔（缺省 5000ms；测试可置 0） */
  retryDelayMs?: number
}

/** author 生产者：General → Singles → compose，共 1 + D + 1 个独立会话/portfolio（D = 本方卡组数，主实验 8）。 */
export async function authorProducer(ctx: Ctx, deps: AuthorProducerDeps = {}): Promise<void> {
  const runLlm: AuthorRunLlm = deps.runLlm
    ?? ((c, m, e, k, s, a, n, v) => runLlmSubprocess(c, m, e, k, s, a, n, v, deps.retryDelayMs))
  const { config } = ctx
  const concurrency = llmConcurrencyOf(config)
  const modelLimits = modelLimitsOf(config)
  // B1（P1-5 多候选强制，2026-11-09；2026-11-09 t31 收尾把缺省从 1 提到 2）：
  // 缺省 = 2 = **正式路径**（不得缺省退化为「单稿即成」）；显式 1 = legacy 单稿（仅复现历史批次）。
  // ≥2 时 author 子进程走 plan:author 的 `--candidates N --candidate-differentiation on` 路径；
  // 该路径 v1 只支持 one-shot（CLI 显式拒收 --candidates 与 --turns>1 的组合），故 author 阶段的
  // harness 轮次被关掉并显式打日志；reflect / compose 的 harness 轮次不受影响。
  const candidateCount = authorCandidateCountOf(config)
  // 两条路必须一眼分清（正式 vs 显式 legacy），所以两种模式都打日志，不只在多候选时打
  if (candidateCount >= 2) {
    console.log(
      `[author] 模式 = 多候选强制（B1 正式路径）：tiers=--candidates ${String(candidateCount)} --candidate-differentiation on --turns 1 --repair 1；`
      + "单稿 / 无机制差异的候选由产物准入拒收（plan:author 的候选模式 v1 仅支持 one-shot ⇒ author 阶段 harness 轮次关闭）",
    )
    if (config.strategyForm === "v2") {
      console.log(
        "[author] 注意：strategyForm=v2 与 authorCandidates>=2 同时启用时，--turns 1 会关闭 V2 route_compare；"
        + "若需启用 V2 harness + route_compare，请将 authorCandidates 设为 1",
      )
    }
  } else {
    console.log(
      "[author] 模式 = legacy 单稿（authorCandidates=" + String(candidateCount) + "）：单稿即成、author 跑 harness 轮次、"
      + "产物无 candidate-review 旁档；该模式只用于复现历史批次，正式锦标赛必须 authorCandidates>=2",
    )
  }
  if (config.strategyForm !== undefined || config.optionSequences !== undefined) {
    console.log(
      `[author] V2 策略参数：strategyForm=${config.strategyForm ?? "default(v1)"}，optionSequences=${config.optionSequences ?? "default(off)"}`,
    )
  }
  const authorFormArgs = [
    ...(config.strategyForm !== undefined ? ["--strategy-form", config.strategyForm] : []),
    ...(config.optionSequences !== undefined ? ["--option-sequences", config.optionSequences] : []),
  ]
  interface AuthorUnit {
    model: TournamentModel
    env: ResolvedTournament["envs"][number]
    envInjection: NodeJS.ProcessEnv | null
    di: number
  }
  const units: AuthorUnit[] = []
  for (const env of ctx.resolved.envs) {
    for (const model of config.models) {
      let envInjection: NodeJS.ProcessEnv | null = null
      try {
        envInjection = injectedEnvOf(model)
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e)
        recordFailure(ctx.state, `author|${model.name}|${env.label}|credentials`, "author", reason)
        console.error(`[author] 模型 ${model.name}（${env.label}）全部跳过：${reason}`)
      }
      const mPlans = plansDir(ctx, model.name, env.label)
      await mkdir(mPlans, { recursive: true })
      const opponentSetPath = join(mPlans, "opponent-set.txt")
      if (!(await pathExists(opponentSetPath))) await writeFile(opponentSetPath, `${env.decks.join("\n")}\n`, "utf-8")
      for (let di = 0; di < env.decks.length; di++) units.push({ model, env, envInjection, di })
    }
  }

  // 1) General 先生成并独立验收；未合格的 di 不生成任何 Single。
  await runBucketedPool(units, (u) => u.model.name, (name) => modelLimits.get(name) ?? concurrency, async (u) => {
    if (u.envInjection === null) return
    const { model, env, di } = u
    const key = `author|${model.name}|${env.label}|general|${di}`
    const outFile = join(plansDir(ctx, model.name, env.label), `general.${di}.r0.json`)
    if (await adoptExistingPlan(ctx, key, outFile, "general")) return
    const seed = deriveSeed(config.seedBase, ["author", model.name, env.label, di, "general"])
    const args = [
      "--deck", env.decks[di]!,
      "--opponent-set", join(plansDir(ctx, model.name, env.label), "opponent-set.txt"),
      "--game-version", env.gameVersion,
      "--out", outFile,
      "--seed", String(seed),
      "--temperature", String(model.temperature ?? 0.2),
      "--model", model.model,
      ...(model.thinkingEffort !== undefined ? ["--thinking-effort", model.thinkingEffort] : []),
      // B1：candidate 模式固定 one-shot（见上方 candidateCount 注释）。
      "--turns", candidateCount >= 2 ? "1" : "4",
      "--repair", candidateCount >= 2 ? "1" : "0",
      ...(candidateCount >= 2 ? ["--candidates", String(candidateCount), "--candidate-differentiation", "on"] : []),
      ...authorFormArgs,
      "--stream",
      ...(model.maxTokens !== undefined ? ["--max-tokens", String(model.maxTokens)] : []),
    ]
    await runLlm(ctx, model, u.envInjection, key, "plan:author", args, AUTHOR_ATTEMPTS,
      () => assertAuthorArtifact(ctx, outFile, "general"))
  })

  // 2) 每个 Single 都读取已合格 General；只写该对位专精增量。
  interface SingleTask extends AuthorUnit { dj: number }
  const singleTasks: SingleTask[] = []
  for (const u of units) {
    const generalKey = `author|${u.model.name}|${u.env.label}|general|${u.di}`
    if (!isDone(ctx.state, generalKey)) continue
    for (let dj = 0; dj < u.env.decks.length; dj++) singleTasks.push({ ...u, dj })
  }
  await runBucketedPool(singleTasks, (u) => u.model.name, (name) => modelLimits.get(name) ?? concurrency, async (u) => {
    if (u.envInjection === null) return
    const { model, env, di, dj } = u
    const key = `author|${model.name}|${env.label}|single|${di}-vs-${dj}`
    const outFile = join(plansDir(ctx, model.name, env.label), `single.${di}-vs-${dj}.r0.json`)
    if (await adoptExistingPlan(ctx, key, outFile, "single")) return
    const generalPath = join(plansDir(ctx, model.name, env.label), `general.${di}.r0.json`)
    const seed = deriveSeed(config.seedBase, ["author", model.name, env.label, di, dj])
    const args = [
      "--deck", env.decks[di]!,
      "--opponent-deck", env.decks[dj]!,
      "--general-plan", generalPath,
      "--game-version", env.gameVersion,
      "--out", outFile,
      "--seed", String(seed),
      "--temperature", String(model.temperature ?? 0.2),
      "--model", model.model,
      ...(model.thinkingEffort !== undefined ? ["--thinking-effort", model.thinkingEffort] : []),
      // 2026-11-06 恢复试验：Single 轮次可配置（legacy 4；恢复预算 6）。
      // B1：candidate 模式固定 one-shot（同 General），不传 harness 轮次。
      ...(candidateCount >= 2 ? ["--turns", "1"] : harnessTurnsArgsOf(config, "single")),
      "--repair", candidateCount >= 2 ? "1" : "0",
      ...(candidateCount >= 2 ? ["--candidates", String(candidateCount), "--candidate-differentiation", "on"] : []),
      ...authorFormArgs,
      "--stream",
      ...(model.maxTokens !== undefined ? ["--max-tokens", String(model.maxTokens)] : []),
    ]
    await runLlm(ctx, model, u.envInjection, key, "plan:author", args, AUTHOR_ATTEMPTS,
      () => assertAuthorArtifact(ctx, outFile, "single"))
  })

  // 3) 第 10 个会话：组合审查。草稿与正式 manifest 严格分离。
  await runBucketedPool(units, (u) => u.model.name, (name) => modelLimits.get(name) ?? concurrency, async (u) => {
    const { model, env, di } = u
    const manifestKey = `author|${model.name}|${env.label}|manifest|${di}`
    const pDir = portfolioDir(ctx, model.name, env.label, di)
    if (isDone(ctx.state, manifestKey)) {
      try {
        await assertComposeArtifact(pDir)
        return
      } catch {
        delete ctx.state.done[manifestKey]
      }
    }
    const prerequisites = [
      `author|${model.name}|${env.label}|general|${di}`,
      ...env.decks.map((_, dj) => `author|${model.name}|${env.label}|single|${di}-vs-${dj}`),
    ]
    const missing = prerequisites.filter((key) => !isDone(ctx.state, key))
    if (u.envInjection === null || missing.length > 0) {
      recordFailure(ctx.state, manifestKey, "author",
        u.envInjection === null ? "模型凭据不可用" : `General/Single 未全部合格：${missing.join(", ")}`)
      await saveStateSerialized(ctx)
      notifyStateChange(ctx)
      return
    }
    delete ctx.state.done[manifestKey]
    try {
      await assembleR0DraftManifest(ctx, model.name, env.label, env, di)
    } catch (e) {
      recordFailure(ctx.state, manifestKey, "author", e instanceof Error ? e.message : String(e))
      await saveStateSerialized(ctx)
      notifyStateChange(ctx)
      return
    }
    const composeKey = `author|${model.name}|${env.label}|compose|${di}`
    if (!isDone(ctx.state, composeKey)) {
      const seed = deriveSeed(config.seedBase, ["portfolio-compose", model.name, env.label, di])
      const reflectMax = model.reflectMaxTokens ?? model.maxTokens
      const args = [
        "--portfolio", join(pDir, "portfolio.draft.json"),
        "--out", pDir,
        // P3：compose 轮次可配置（缺省 4 = legacy；正式 6）。
        ...harnessTurnsArgsOf(config, "compose"),
        "--seed", String(seed),
        "--temperature", String(model.temperature ?? 0.2),
        "--model", model.model,
        ...(model.thinkingEffort !== undefined ? ["--thinking-effort", model.thinkingEffort] : []),
        "--stream",
        ...(reflectMax !== undefined ? ["--max-tokens", String(reflectMax)] : []),
      ]
      const ok = await runLlm(ctx, model, u.envInjection, composeKey, "plan:compose", args, AUTHOR_ATTEMPTS,
        () => assertComposeArtifact(pDir))
      if (!ok) {
        recordFailure(ctx.state, manifestKey, "author", `compose 未通过正式准入：${composeKey}`)
        await saveStateSerialized(ctx)
        notifyStateChange(ctx)
        return
      }
    }
    try {
      await assertComposeArtifact(pDir)
      markDone(ctx.state, manifestKey)
    } catch (e) {
      recordFailure(ctx.state, manifestKey, "author", e instanceof Error ? e.message : String(e))
    }
    await saveStateSerialized(ctx)
    notifyStateChange(ctx)
  })
  await saveState(ctx.statePath, ctx.state)
  console.log(`[author] producer 完成：每 portfolio = 1 General + ${ctx.resolved.envs[0]?.decks.length ?? 0} Singles + 1 compose`)
}

interface HarnessArtifactView {
  terminatedBy?: "final" | "turn_cap_draft" | "failed"
  planWritten?: boolean
  salvage?: boolean
}

async function readJsonStrict<T>(path: string, what: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T
  } catch (e) {
    throw new Error(`${what} 缺失或不可解析：${path}（${e instanceof Error ? e.message : String(e)}）`)
  }
}

function assertHarnessTransport(harness: HarnessArtifactView, what: string): void {
  if (harness.planWritten !== true) throw new Error(`${what} planWritten 不是 true`)
  if (harness.salvage === true) throw new Error(`${what} 是 salvage 产物`)
}

/**
 * B1（P1-5 多候选强制）：author 每个单元的候选数。
 *
 * **缺省 = 2（正式路径）**：正式锦标赛不得在缺省下退化成「单稿即成」（B1 要解决的原始问题）。
 * 显式 `"authorCandidates": 1` = **legacy 单稿**，只用于复现历史批次（此时 author 仍跑
 * harness 轮次、产物无候选旁档）；两条路必须能一眼分清 ⇒ author 阶段启动即打一行模式日志。
 */
export function authorCandidateCountOf(config: TournamentConfig): number {
  return config.authorCandidates ?? 2
}

/**
 * B1 多候选硬门（纯函数）：校验 `<out>.candidate-review.json`（plan:author 的
 * `--candidates N --candidate-differentiation on` 路径产物）。返回 issue 列表，空 = 通过。
 *
 * 要求（缺一即拒收 ⇒「单稿即成」不再可能）：
 * 1. `candidateCount === expectedCount`，候选条目恰好 expectedCount 个、index 为 0..N-1；
 * 2. 至少 2 个互不相同的 `planId`（同内容重复不算另一个候选）；
 * 3. `choice` 属于候选集合（评审确实选中了其中一个）；
 * 4. 每个候选都声明了非空 `mechanisms`（differentiation on 的必填面）；
 * 5. 除 0 号外，每个候选对**每一个前序候选**都有 `ok=true` 的机制化差异记录
 *    （判据 = plan-diff 的 `candidateMechanismDiffOf`：opening ≥1 且 规则/时序 ≥1 条实质差异）。
 */
export function candidateReviewIssues(sidecar: unknown, expectedCount: number): string[] {
  const issues: string[] = []
  if (!Number.isInteger(expectedCount) || expectedCount < 2) {
    issues.push(`authorCandidates 必须 ≥2 才会启用多候选硬门（本次 ${JSON.stringify(expectedCount)}）`)
  }
  if (sidecar === null || typeof sidecar !== "object" || Array.isArray(sidecar)) {
    return [...issues, "candidate-review 旁档必须是 JSON 对象"]
  }
  const s = sidecar as Record<string, unknown>
  if (s.version !== "CandidateReviewV1") issues.push(`version 必须是 CandidateReviewV1（实际 ${JSON.stringify(s.version)}）`)
  if (s.candidateCount !== expectedCount) {
    issues.push(`candidateCount=${JSON.stringify(s.candidateCount)} ≠ 配置的 authorCandidates=${String(expectedCount)}`)
  }
  const candidates = Array.isArray(s.candidates) ? (s.candidates as Array<Record<string, unknown>>) : null
  if (candidates === null) return [...issues, "candidates 必须是数组"]
  if (candidates.length !== expectedCount) {
    issues.push(`candidates 条目 ${String(candidates.length)} 个 ≠ authorCandidates ${String(expectedCount)}`)
  }
  const indices = candidates.map((c) => c.index)
  const expectedIndices = Array.from({ length: expectedCount }, (_, i) => i)
  if (JSON.stringify(indices) !== JSON.stringify(expectedIndices)) {
    issues.push(`candidates.index 必须是升序 0..${String(expectedCount - 1)}（实际 ${JSON.stringify(indices)}）`)
  }
  const planIds = candidates.map((c) => (typeof c.planId === "string" ? c.planId : ""))
  if (planIds.some((id) => id.length === 0)) issues.push("每个候选都必须带非空 planId")
  if (new Set(planIds.filter((id) => id.length > 0)).size < 2) {
    issues.push("候选 planId 必须至少 2 个互不相同（同内容重复不算另一个候选）")
  }
  if (!indices.includes(s.choice as number)) {
    issues.push(`choice=${JSON.stringify(s.choice)} 不在候选 index 集合里（评审未选中任何一个候选）`)
  }
  for (const [k, c] of candidates.entries()) {
    const mechanisms = Array.isArray(c.mechanisms) ? (c.mechanisms as unknown[]) : null
    if (mechanisms === null || mechanisms.length === 0) {
      issues.push(`候选 ${String(k)} 未声明 mechanisms（--candidate-differentiation on 时必填）`)
    }
    const diffs = Array.isArray(c.diffs) ? (c.diffs as Array<Record<string, unknown>>) : []
    const against = diffs.map((d) => d.against)
    const expectedAgainst = Array.from({ length: k }, (_, i) => i)
    if (JSON.stringify(against) !== JSON.stringify(expectedAgainst)) {
      issues.push(`候选 ${String(k)} 的 diffs 必须逐个覆盖 index 0..${String(k - 1)}（实际 ${JSON.stringify(against)}）`)
    }
    for (const d of diffs) {
      if (d.ok !== true) {
        issues.push(`候选 ${String(k)} vs ${JSON.stringify(d.against)} 的机制化差异未通过（${JSON.stringify(d.issues ?? [])}）`)
      }
    }
  }
  return issues
}

/**
 * B1：多候选形态的完整产物准入。除 candidate-review 旁档外，还要求
 * `<out>.alternates.json` 里确实躺着 N 份**整份计划**（候选包本体，
 * reflect 换轴素材同源），且 planId 序列与旁档一致。
 */
async function assertAuthorCandidates(outFile: string, kind: "general" | "single", expectedCount: number): Promise<void> {
  const review = await readJsonStrict<unknown>(`${outFile}.candidate-review.json`, `${kind} 候选评审旁档`)
  const issues = candidateReviewIssues(review, expectedCount)
  if (issues.length > 0) {
    throw new Error(`${kind} 候选集不合格（authorCandidates=${String(expectedCount)}）：${issues.join("; ")}`)
  }
  const reviewCandidates = (review as { candidates: Array<{ planId: string }> }).candidates
  const alternates = await readJsonStrict<{ chosenIndex?: unknown; candidates?: Array<{ plan?: { planId?: unknown } }> }>(
    `${outFile}.alternates.json`,
    `${kind} 候选包`,
  )
  const plans = alternates.candidates ?? []
  if (plans.length !== expectedCount) {
    throw new Error(`${kind} 候选包数量不符：alternates 有 ${String(plans.length)} 份，authorCandidates=${String(expectedCount)}`)
  }
  const alternateIds = plans.map((entry) => (typeof entry.plan?.planId === "string" ? entry.plan.planId : ""))
  if (new Set(alternateIds.filter((id) => id.length > 0)).size < 2) {
    throw new Error(`${kind} 候选包 planId 不足 2 个互不相同（候选包须是整份计划，不能是同一份换名）`)
  }
  if (JSON.stringify(alternateIds) !== JSON.stringify(reviewCandidates.map((c) => c.planId))) {
    throw new Error(`${kind} 候选包与候选评审旁档的 planId 序不一致（alternates vs candidate-review）`)
  }
  if (alternates.chosenIndex !== (review as { choice?: unknown }).choice) {
    throw new Error(`${kind} 候选包的 chosenIndex 与评审 choice 不一致`)
  }
  // 不只看旁档自报的 ok：用**同一判据**（plan-diff 的 candidateMechanismDiffOf）从
  // alternates 里的整份计划重算逐对差异。旁档被改写/候选实为同一份换名时这里会红，
  // 因此「至少两个有差异的候选包」是重算事实，不是自报读数。
  const plansForDiff = plans.map((entry) => entry.plan)
  for (let next = 1; next < plansForDiff.length; next++) {
    for (let prior = 0; prior < next; prior++) {
      const diff = candidateMechanismDiffOf({ reference: plansForDiff[prior], candidate: plansForDiff[next] })
      if (!diff.ok) {
        throw new Error(
          `${kind} 候选 ${String(next)} vs ${String(prior)} 机制化差异重算未通过`
          + `（opening ${String(diff.opening)} / 规则或时序 ${String(diff.rules)} / 未归类 ${String(diff.undeclared)}）：`
          + diff.issues.join("; "),
        )
      }
    }
  }
}

/** General 与 Single 共用 R5 质量门；Single 允许是增量树，因此只覆盖 General 的初始行为判定。 */
async function assertAuthorArtifact(ctx: Ctx, outFile: string, kind: "general" | "single"): Promise<void> {
  const plan = await readJsonStrict<AnyGamePlanV1V2>(outFile, `${kind} 计划`)
  const candidateCount = authorCandidateCountOf(ctx.config)
  // B1：candidate 模式跑的是 one-shot（`--candidates` 与 `--turns>1` 互斥），而
  // plan:author 只有 harness 路径会写 `<out>.harness.json`。因此该模式下缺少 harness
  // sidecar 是**预期形态**，落盘证据改由「plan 存在 + 无 salvage 标注 + 质量判定」承担；
  // legacy（candidateCount < 2）仍要求 harness sidecar，旧闸语义逐字节不变。
  const harnessPath = `${outFile}.harness.json`
  let terminatedBy: HarnessArtifactView["terminatedBy"]
  if (candidateCount >= 2 && !(await pathExists(harnessPath))) {
    if (plan.sampling?.salvage === true) throw new Error(`${kind} 带 sampling.salvage=true`)
    terminatedBy = "final"
  } else {
    const harness = await readJsonStrict<HarnessArtifactView>(harnessPath, `${kind} harness`)
    assertHarnessTransport(harness, kind)
    terminatedBy = harness.terminatedBy
  }
  if (plan.sampling?.salvage === true) throw new Error(`${kind} 带 sampling.salvage=true`)
  const assessment = assessArtifactQuality({
    plan,
    terminatedBy,
    scopeComplete: true,
    ...(kind === "single" ? { initialActionExecutable: true } : {}),
  })
  if (!assessment.admissible) throw new Error(`${kind} 质量不合格：${assessment.issues.join("; ")}`)
  // B1：多候选强制。开启时单稿/无差异候选一律拒收（adoptExistingPlan 走同一闸 ⇒
  // 旧的单稿产物不会被静默采纳）。
  if (candidateCount >= 2) await assertAuthorCandidates(outFile, kind, candidateCount)
}

async function assertComposeArtifact(pDir: string): Promise<void> {
  const harness = await readJsonStrict<HarnessArtifactView>(join(pDir, "compose.harness.json"), "compose harness")
  assertHarnessTransport(harness, "compose")
  const versionedPath = join(pDir, portfolioManifestFileName(0))
  const loaded = await loadPortfolioWithValidation(versionedPath)
  const assessment = assessArtifactQuality({
    portfolio: {
      general: loaded.portfolio.general,
      singles: loaded.portfolio.singles.map((single) => ({ label: single.label, plan: single.plan })),
    },
    terminatedBy: harness.terminatedBy,
    scopeComplete: true,
  })
  if (!assessment.admissible) throw new Error(`compose 质量不合格：${assessment.issues.join("; ")}`)
  const saved = await readJsonStrict<{ admissible?: boolean }>(join(pDir, "compose.assessment.json"), "compose assessment")
  if (saved.admissible !== true) throw new Error("compose.assessment.json 未确认 admissible=true")
  const current = await readFile(join(pDir, "portfolio.json"), "utf-8")
  const versioned = await readFile(versionedPath, "utf-8")
  if (JSON.stringify(JSON.parse(current)) !== JSON.stringify(JSON.parse(versioned))) {
    throw new Error("portfolio.json 与 portfolio.r0.json 内容不一致")
  }
}

async function assertReflectArtifact(pDir: string, round: number, qualityDir = pDir): Promise<void> {
  const harness = await readJsonStrict<HarnessArtifactView>(join(qualityDir, "reflect.harness.json"), "reflect harness")
  assertHarnessTransport(harness, "reflect")
  const reflection = await readJsonStrict<{
    reviewCoverage?: { status?: string; complete?: boolean } | null
  }>(join(qualityDir, "reflect.reflection.json"), "reflect reflection")
  const scopeStatus = reflection.reviewCoverage?.status
  const scopeComplete = reflection.reviewCoverage?.complete !== false
    && scopeStatus !== "turn-cap-patch-salvage"
    && scopeStatus !== "scope-incomplete"
  const versionedPath = join(pDir, portfolioManifestFileName(round))
  const loaded = await loadPortfolioWithValidation(versionedPath)
  const assessment = assessArtifactQuality({
    portfolio: {
      general: loaded.portfolio.general,
      singles: loaded.portfolio.singles.map((single) => ({ label: single.label, plan: single.plan })),
    },
    terminatedBy: harness.terminatedBy,
    scopeComplete,
  })
  if (!assessment.admissible) throw new Error(`reflect 质量不合格：${assessment.issues.join("; ")}`)
  if (manifestRoundTag(join(pDir, "portfolio.json")) !== round) {
    throw new Error(`reflect 未把当前指针推进到 r${round}`)
  }
  const current = await readFile(join(pDir, "portfolio.json"), "utf-8")
  const versioned = await readFile(versionedPath, "utf-8")
  if (JSON.stringify(JSON.parse(current)) !== JSON.stringify(JSON.parse(versioned))) {
    throw new Error(`portfolio.json 与 portfolio.r${round}.json 内容不一致`)
  }
}

/** 产物已存在且通过正常 final/质量门才允许续跑采纳；旧 salvage 不会被 state.done 掩盖。 */
async function adoptExistingPlan(ctx: Ctx, key: string, outFile: string, kind: "general" | "single"): Promise<boolean> {
  try {
    await assertAuthorArtifact(ctx, outFile, kind)
    if (!isDone(ctx.state, key)) {
      markDone(ctx.state, key)
      await saveStateSerialized(ctx)
      notifyStateChange(ctx)
    }
    console.log(`[adopt] ${key}：正式产物有效，跳过起草`)
    return true
  } catch {
    if (isDone(ctx.state, key)) delete ctx.state.done[key]
    return false
  }
}

async function readPlanFileStrict(path: string, what: string): Promise<GamePlanV1> {
  if (!(await pathExists(path))) throw new Error(`${what}计划缺失：${path}（先补齐 author 调用）`)
  return readJsonStrict<GamePlanV1>(path, `${what}计划`)
}

/** 只组装诊断草稿；compose 成功前绝不写 portfolio.r0.json / portfolio.json。 */
async function assembleR0DraftManifest(
  ctx: Ctx,
  modelName: string,
  envLabel: string,
  env: ResolvedTournament["envs"][number],
  di: number,
): Promise<void> {
  const mPlans = plansDir(ctx, modelName, envLabel)
  const pDir = portfolioDir(ctx, modelName, envLabel, di)
  const pPlans = join(pDir, "plans")
  await mkdir(pPlans, { recursive: true })
  const generalSrc = join(mPlans, `general.${di}.r0.json`)
  await assertAuthorArtifact(ctx, generalSrc, "general")
  const general = await readPlanFileStrict(generalSrc, "general")
  await writeFile(join(pPlans, "general.draft.json"), `${JSON.stringify(general, null, 2)}\n`, "utf-8")
  const singles: Array<{ opponentDeckCode: string; label: string; planRef: string }> = []
  const singleIds: Record<string, string> = {}
  for (let dj = 0; dj < env.decks.length; dj++) {
    const src = join(mPlans, `single.${di}-vs-${dj}.r0.json`)
    await assertAuthorArtifact(ctx, src, "single")
    const plan = await readPlanFileStrict(src, "single")
    await writeFile(join(pPlans, `single.${dj}.draft.json`), `${JSON.stringify(plan, null, 2)}\n`, "utf-8")
    singles.push({ opponentDeckCode: env.decks[dj]!, label: String(dj), planRef: `plans/single.${dj}.draft.json` })
    singleIds[String(dj)] = plan.planId
  }
  const draftPath = join(pDir, "portfolio.draft.json")
  await writeJson(draftPath, {
    version: "PlanPortfolioV1",
    generalPlan: "plans/general.draft.json",
    singles,
    lineage: { generalId: general.planId, singles: singleIds },
  })
  await loadPortfolioWithValidation(draftPath)
  console.log(`[author] draft manifest ${modelName}/${envLabel}/${di} OK（等待 compose）`)
}

// ── evolve（r ≥ 1；impl-spec-1 §4.2）─────────────────────────────────────

async function cmdEvolve(ctx: Ctx): Promise<void> {
  await evolveProducer(ctx)
  await finishWithFailureCheck(ctx, "evolve")
}

/** evolve 生产者（cmdEvolve 的工件部分；pipeline 模式与 battleScheduler 并发跑） */
interface EvolveDeps {
  evidence?: typeof buildEvidenceGroups
  runBatch?: ChampionBatchRunner
  command?: (entry: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<boolean>
  injectEnv?: typeof injectedEnvOf
  acceptanceBatchRunner?: AcceptanceGateBatchRunner
}

function replaceCliFlagValue(args: readonly string[], flag: string, value: string): string[] {
  const next = [...args]
  const idx = next.indexOf(flag)
  if (idx >= 0 && idx + 1 < next.length) next[idx + 1] = value
  return next
}

async function runReflectWithAcceptanceGate(input: {
  ctx: Ctx
  model: TournamentModel
  env: ResolvedTournament["envs"][number]
  di: number
  round: number
  key: string
  manifestPath: string
  baseArgs: readonly string[]
  envInjection: NodeJS.ProcessEnv
  runBatch?: AcceptanceGateBatchRunner
}): Promise<void> {
  const { ctx, model, env, di, round, key, manifestPath, baseArgs, envInjection, runBatch } = input
  const resolvedGate = resolveAcceptanceGateConfig(ctx.config.acceptanceGate)
  const pDir = portfolioDir(ctx, model.name, env.label, di)
  const gateDir = join(pDir, "acceptance-gate", `r${round}`)
  await mkdir(gateDir, { recursive: true })

  const opponents: AcceptanceGateOpponent[] = []
  for (let dj = 0; dj < env.decks.length; dj++) {
    if (dj === di) continue
    const oppPath = versionedPortfolioManifestPath(ctx, model.name, env.label, dj, round - 1)
    if (existsSync(oppPath)) {
      opponents.push({ deckIndex: dj, deckCode: env.decks[dj]!, portfolioPath: oppPath })
    }
  }

  interface GateAttemptRecord {
    gateAttempt: number
    stageDir: string
    status: "accepted" | "rejected" | "error"
    error?: string
    verdict?: AcceptanceGateVerdict
  }

  const attemptRecords: GateAttemptRecord[] = []
  let feedbackPath: string | null = null
  let anyCandidateEvaluated = false
  let latestStageDir: string | undefined
  let lastError = ""

  for (let gateAttempt = 1; gateAttempt <= 1 + resolvedGate.maxRetries; gateAttempt++) {
    const stageDir = join(gateDir, `attempt-${gateAttempt}`)
    const gateSeed = deriveSeed(ctx.config.seedBase, ["reflect", model.name, env.label, di, round, "gate", gateAttempt])
    let attemptArgs = replaceCliFlagValue(baseArgs, "--out", stageDir)
    attemptArgs = replaceCliFlagValue(attemptArgs, "--seed", String(gateSeed))
    if (gateAttempt >= 2 && feedbackPath !== null && !attemptArgs.includes("--note-file")) {
      attemptArgs.push("--note-file", feedbackPath)
    }

    let candidateReady = false
    for (let llmTry = 1; llmTry <= REFLECT_ATTEMPTS; llmTry++) {
      await rm(stageDir, { recursive: true, force: true })
      await mkdir(stageDir, { recursive: true })
      console.log(`[plan:reflect] ${key}（gate ${gateAttempt}/${1 + resolvedGate.maxRetries}, attempt ${llmTry}/${REFLECT_ATTEMPTS}）`)
      const llmArgs = retryArgsForAttempt(attemptArgs, llmTry)
      const res = await spawnPnpmAsync(["run", "plan:reflect", "--", ...llmArgs], {
        cwd: ctx.giRoot,
        env: envInjection,
        timeoutMs: LLM_TIMEOUT_MS,
      })
      if (!res.ok) {
        lastError = res.output || "plan:reflect failed"
        console.error(`[plan:reflect] ${key} gate ${gateAttempt} attempt ${llmTry} 失败${res.timedOut ? "（超时）" : ""}：\n${tail(res.output)}`)
        continue
      }
      try {
        await assertReflectArtifact(stageDir, round)
        candidateReady = true
        break
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
        console.error(`[plan:reflect] ${key} gate ${gateAttempt} attempt ${llmTry} 产物准入失败：${lastError}`)
      }
    }

    if (!candidateReady) {
      attemptRecords.push({ gateAttempt, stageDir, status: "error", error: lastError })
      continue
    }

    anyCandidateEvaluated = true
    latestStageDir = stageDir
    let verdict: AcceptanceGateVerdict
    try {
      verdict = await evaluateAcceptanceGate(
        {
          candidatePortfolio: join(stageDir, portfolioManifestFileName(round)),
          parentPortfolio: manifestPath,
          ownDeckCode: env.decks[di]!,
          deckIndex: di,
          round,
          attempt: gateAttempt,
          envLabel: env.label,
          gameVersion: env.gameVersion,
          seedBase: ctx.config.seedBase,
          giRoot: ctx.giRoot,
          gateDir,
          config: resolvedGate,
          opponents,
        },
        ...(runBatch !== undefined ? [{ runBatch }] : []),
      )
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e)
      attemptRecords.push({ gateAttempt, stageDir, status: "error", error: lastError })
      continue
    }

    const crossText = verdict.meanCrossDelta === null
      ? "n/a"
      : `${verdict.meanCrossDelta >= 0 ? "+" : ""}${(verdict.meanCrossDelta * 100).toFixed(1)}pp`
    console.log(
      `[accept-gate] ${key} attempt ${gateAttempt}/${1 + resolvedGate.maxRetries}: ${verdict.accepted ? "ACCEPT" : "REJECT"} `
      + `(mirror=${(verdict.mirrorScoreRate * 100).toFixed(1)}%, crossΔ=${crossText}, combined=${(verdict.combinedScoreRate * 100).toFixed(1)}%)`,
    )
    attemptRecords.push({ gateAttempt, stageDir, status: verdict.accepted ? "accepted" : "rejected", verdict })

    if (verdict.accepted) {
      await publishStagedPortfolio({ stageDir, portfolioDir: pDir, round })
      await assertReflectArtifact(pDir, round)
      await writeJson(join(pDir, `gate-report.r${round}.json`), {
        round,
        decision: "accepted",
        acceptedAttempt: gateAttempt,
        attempts: attemptRecords,
      })
      clearFailure(ctx.state, key)
      markDone(ctx.state, key)
      await saveStateSerialized(ctx)
      notifyStateChange(ctx)
      return
    }

    if (gateAttempt <= resolvedGate.maxRetries) {
      feedbackPath = join(gateDir, `feedback-attempt-${gateAttempt}.md`)
      await writeFile(feedbackPath, verdict.feedbackText, "utf-8")
    }
  }

  if (!anyCandidateEvaluated) {
    recordFailure(ctx.state, key, "evolve", lastError || "acceptance gate failed without a valid candidate")
    await saveStateSerialized(ctx)
    notifyStateChange(ctx)
    return
  }

  await carryForwardParentPortfolio({
    portfolioDir: pDir,
    parentManifestPath: manifestPath,
    round,
    ...(latestStageDir !== undefined ? { latestStageDir } : {}),
  })
  await writeJson(join(pDir, `gate-report.r${round}.json`), {
    round,
    decision: "keep-parent",
    acceptedAttempt: null,
    attempts: attemptRecords,
  })
  console.log(`[accept-gate] ${key}: all attempts rejected by gate → keep-parent carried forward to r${round}`)
  clearFailure(ctx.state, key)
  markDone(ctx.state, key)
  await saveStateSerialized(ctx)
  notifyStateChange(ctx)
}
async function prepareUnitMetricReport(input: {
  readonly ctx: Ctx
  readonly model: TournamentModel
  readonly envLabel: string
  readonly di: number
  readonly round: number
  readonly manifestPath: string
  readonly groups: readonly { readonly dir: string }[]
  readonly envInjection: NodeJS.ProcessEnv
  readonly evidencePoolId?: string
}): Promise<string> {
  const { ctx, model, envLabel, di, round, manifestPath, groups, envInjection, evidencePoolId } = input
  const mode = ctx.config.metricMode
  if (mode !== "fixed" && mode !== "autonomous") {
    throw new Error(`prepareUnitMetricReport requires fixed or autonomous metricMode (got ${String(mode)})`)
  }
  const metricDir = join(ctx.outRoot, "metrics", model.name, envLabel, String(di), `r${round}`)
  const metricSetPath = join(metricDir, "metric-set.json")
  const reportDir = join(metricDir, "report")
  const reportPath = join(reportDir, "metric-report.json")
  await mkdir(metricDir, { recursive: true })

  if (mode === "fixed") {
    const fixedSet = createFixedR1MechanicMetricSet({
      planVersion: ctx.config.strategyForm === "v2" ? "GamePlanV2" : "GamePlanV1",
      layer: "general",
    })
    await writeJson(metricSetPath, fixedSet)
  } else if (!existsSync(metricSetPath)) {
    const proposeSeed = deriveSeed(ctx.config.seedBase, ["metric-propose", model.name, envLabel, di, round])
    const proposeMax = model.reflectMaxTokens ?? model.maxTokens
    const proposeArgs = [
      "--run-dir", groups.map((g) => g.dir).join(","),
      "--side", "0",
      "--portfolio", manifestPath,
      "--layer", "general",
      "--out", metricSetPath,
      "--model", model.model,
      "--seed", String(proposeSeed),
      ...(model.temperature !== undefined ? ["--temperature", String(model.temperature)] : []),
      "--stream",
      ...(model.thinkingEffort !== undefined ? ["--thinking-effort", model.thinkingEffort] : []),
      ...(proposeMax !== undefined ? ["--max-tokens", String(proposeMax)] : []),
    ]
    const proposeRes = await spawnPnpmAsync(["run", "plan:metric-propose", "--", ...proposeArgs], {
      cwd: ctx.giRoot,
      env: envInjection,
      timeoutMs: LLM_TIMEOUT_MS,
    })
    if (!proposeRes.ok) {
      throw new Error(`plan:metric-propose 失败：${proposeRes.timedOut ? "超时；" : ""}${tail(proposeRes.output, 14)}`)
    }
  }

  const reportArgs = [
    "--run-dir", groups.map((g) => g.dir).join(","),
    "--metrics", metricSetPath,
    "--out-dir", reportDir,
    "--side", "0",
    "--phase", "exploratory",
    "--seed-use", "evidence",
    "--generation", String(round),
    "--model", model.name,
    ...(evidencePoolId !== undefined ? ["--pool-id", evidencePoolId] : []),
    ...(ctx.config.seedPoolsFile !== undefined ? ["--seed-pools", resolve(ctx.giRoot, ctx.config.seedPoolsFile)] : []),
    ...(ctx.config.seedClusterFile !== undefined
      ? ["--seed-cluster-file", resolve(ctx.giRoot, ctx.config.seedClusterFile)]
      : ["--cluster-by-seed"]),
  ]
  const reportRes = await spawnPnpmAsync(["run", "plan:metric-report", "--", ...reportArgs], {
    cwd: ctx.giRoot,
    timeoutMs: BATTLE_TIMEOUT_MS,
  })
  if (!reportRes.ok) {
    throw new Error(`plan:metric-report 失败：${reportRes.timedOut ? "超时；" : ""}${tail(reportRes.output, 14)}`)
  }
  return reportPath
}

async function runReflectProcess(entry: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await promisify(execFile)(process.execPath,["--import",import.meta.resolve("@gi-tcg/config/preload"),
      ...(process.env.NODE_ENV ? [`--conditions=${process.env.NODE_ENV}`] : []),`src/runtime/plan-oneshot/cli/${entry}.ts`,...args],
      {cwd,env,timeout:LLM_TIMEOUT_MS,killSignal:"SIGKILL",windowsHide:true,maxBuffer:64*1024*1024})
    return true
  } catch (error) { console.error(`[evolve] ${entry} exited unsuccessfully (${(error as NodeJS.ErrnoException).code ?? "unknown status"})`); return false }
}
export async function evolveProducer(ctx: Ctx, deps: EvolveDeps = {}): Promise<void> {
  const { config } = ctx
  const p1ReflectPath = config.digestMode === "stratified_coherent" || config.reflectTwoStage === true
  const publicEvidence = p1ReflectPath || config.replaySearch === true
  const newReflectPath = publicEvidence || config.evidenceGroupSelectMode === "deck_dedup_rotate" || !!(config.reflectStats || config.reflectMetrics || config.reflectStrictValidation || config.championSelection)
  const concurrency = llmConcurrencyOf(config)
  const modelLimits = modelLimitsOf(config)
  console.log(`[evolve] LLM 单元逐模型分桶并发：${formatModelLimits(modelLimits)}`)
  const rounds = ctx.roundFilter !== undefined ? [ctx.roundFilter] : range(1, config.rounds)
  for (const r of rounds) {
    const recoveryTurns = reflectRecoveryTurnsOf(ctx.reflectTurnsRecovery, r)
    if (config.reflectTwoStage && (recoveryTurns ?? config.reflectTurns ?? 4) < 3) {
      throw new Error(`reflectTwoStage requires at least 3 turns for round ${r}`)
    }
    if (!generationUnitsComplete(ctx, r - 1) || !generationBattlesComplete(ctx, r - 1)) {
      fail(`evolve r${r} 前置失败：r${r - 1} 的正式 portfolio 或 battle 尚不完整；不得启动下一代`)
    }
    // On the opt-in path only completed scheduled cells from the previous
    // official generation can be opened. Ignore any other local batch tree,
    // even if its directory happens to name a plausible model and generation.
    const completed = newReflectPath ? enumerateBatches({...ctx,roundFilter:r-1}).filter(spec=>isDone(ctx.state,battleKey(spec))) : undefined
    const batchDir = (spec:BatchSpec) => battlesCellDir(ctx,pairDirOf(playerIdOf(spec.planModel,spec.planRound),playerIdOf(spec.oppModel,spec.oppRound)),spec.envLabel,spec.di,spec.dj)
    const allowedBatchDirs = completed ? new Set(completed.map(batchDir)) : undefined
    // Replay grants cannot be narrowed after group assembly: even probing an excluded
    // trace is too late. Use the schedule, never disk metadata, for sizes and seed slots.
    let replaySchedule: { scheduledBatchGames:Map<string,number>; scheduledBatchSeeds:Map<string,readonly number[]> } | undefined
    if (config.replaySearch) {
      if (!ctx.seedPools || !completed) throw new Error("replaySearch requires the frozen E pool and completed schedule")
      const previous = ratingSeedsOf(ctx.seedPools,r-1), evidence = reflectEvidenceSeedsOf(ctx.seedPools,r)
      if (previous.id!==`V${r-1}` || evidence.id!==`E${r}` || !previous.rawSeeds.length || previous.rawSeeds.length!==evidence.rawSeeds.length || previous.rawSeeds.some((s,k)=>s!==evidence.rawSeeds[k])) throw new Error("replaySearch requires exact frozen V-to-E seed rotation")
      const keys = completed.map(battleKey).sort()
      replaySchedule = {scheduledBatchGames:new Map(),scheduledBatchSeeds:new Map()}
      for (const spec of completed) {
        const dir=batchDir(spec), allocation=allocateRatingBattleSeeds(ctx.seedPools,{round:r-1,batchKey:battleKey(spec),roundBatchKeys:keys,seedsPerBatch:2*config.gamesPerCell})
        replaySchedule.scheduledBatchGames.set(dir,allocation.seeds.length)
        replaySchedule.scheduledBatchSeeds.set(dir,allocation.seeds)
      }
    }
    for (const env of ctx.resolved.envs) {
      const { label: envLabel, gameVersion } = env
      // 同代同环境内各 portfolio（model × 本方卡组）相互独立 → 逐模型分桶的有界池并行
      // （每模型一个独立池，上限 = model.concurrency ?? 全局值；桶间不共享槽位）；
      // 跨代严格串行（r 的 manifest tag 必须停在 r-1，r-1 反思完成后才轮到 r）。
      interface EvolveTask { model: TournamentModel; di: number }
      const tasks: EvolveTask[] = []
      for (const model of config.models) {
        for (let di = 0; di < env.decks.length; di++) {
          tasks.push({ model, di })
        }
      }
      await runBucketedPool(tasks, (t) => t.model.name, (name) => modelLimits.get(name) ?? concurrency, async (t) => {
        const { model, di } = t
        const manifestPath = versionedPortfolioManifestPath(ctx, model.name, envLabel, di, r - 1)
        if (!(await pathExists(manifestPath))) return // 上一代尚未形成不可变 manifest
        const currentTag = manifestRoundTag(manifestPath)
        if (currentTag === null || currentTag !== r - 1) return // 不在该代（已进化或未到）
        const key = `evolve|${model.name}|${envLabel}|${di}|r${r}`
        if (isDone(ctx.state, key)) return
        const keepParentUnit = keepParentUnitOf(ctx.keepParentRecovery, model.name, envLabel, di, r)
        if (keepParentUnit !== undefined) {
          await materializeKeepParent({
            portfolioDir: portfolioDir(ctx, model.name, envLabel, di),
            targetRound: r,
            unit: keepParentUnit,
            approvedAt: ctx.keepParentRecovery!.approvedAt,
            approvedBy: ctx.keepParentRecovery!.approvedBy,
          })
          // 降级只清除活动失败并留下独立审计文件；正常 evolve done 绝不增加。
          clearFailure(ctx.state, key)
          await saveStateSerialized(ctx)
          notifyStateChange(ctx)
          console.log(`[recovery] ${key}：keep-parent 使用 r0，正常 reflect 通过数不变`)
          return
        }
        // 凭据检查（失败隔离）
        let envInjection: NodeJS.ProcessEnv
        try {
          envInjection = (deps.injectEnv ?? injectedEnvOf)(model)
        } catch (e) {
          recordFailure(ctx.state, key, "evolve", e instanceof Error ? e.message : String(e))
          notifyStateChange(ctx)
          return
        }
        console.log(`[evolve] ${model.name}/${envLabel}/${di} r${r - 1} → r${r}`)
        // own-generations 证据组装（引擎侧一致性错误 fail-fast——buildEvidenceGroups 抛错即中断）
        // seed-pools 启用时：证据 = E_r 的显式种子（= V_{r-1}），逐局核对，组 summary 标 evidence 池标签。
        const seedPools = ctx.seedPools
        const evidencePool = seedPools !== undefined ? reflectEvidenceSeedsOf(seedPools, r) : undefined
        if (config.replaySearch && (!evidencePool || evidencePool.id !== `E${r}` || !allowedBatchDirs)) {
          throw new Error("replaySearch requires the frozen E pool and completed schedule for this round")
        }
        const evidence = await (deps.evidence ?? buildEvidenceGroups)({
          // seed-pools 只允许 E_r = V_(r-1)：即使 r 的链批已先完成，也不得读取当代对手。
          // 不附带 allowedBatchDirs 的旧 reflect 路径同样受此限制，避免调度先后改变证据集合。
          ...(allowedBatchDirs !== undefined || seedPools !== undefined ? { excludeFutureOpponents: true } : {}),
          ...(allowedBatchDirs !== undefined ? { allowedBatchDirs } : {}),
          ...(replaySchedule ? {...replaySchedule, maxGroups:config.evidenceMaxGroups, groupSelectMode:config.evidenceGroupSelectMode} : {}),
          ...(publicEvidence ? {regularTraceFiles:true} : {}),
          ...(config.reflectStats ? {reflectStats:true} : {}),
          outRoot: ctx.outRoot,
          envLabel,
          gameVersion,
          deckCodes: env.decks,
          model: model.name,
          holdIndex: di,
          round: r,
          manifestPath,
          ...(config.evidenceMaxGamesPerGroup !== undefined
            ? { maxGamesPerGroup: config.evidenceMaxGamesPerGroup }
            : {}),
          ...(evidencePool !== undefined && seedPools !== undefined
            ? {
              expectedSeeds: evidencePool.rawSeeds,
              expectedSeedPool: {
                poolId: evidencePool.id,
                pool: "evidence" as const,
                deriveVersion: seedPools.deriveVersion,
                frozenAt: seedPools.frozenAt,
              },
            }
            : {}),
        }).catch((e: unknown) => fail(`evolve 证据组装失败（${model.name}/${envLabel}/${di}/r${r}）：${e instanceof Error ? e.message : String(e)}`))
        if (evidence.groups.length === 0) {
          console.warn(`[evolve] ${key}：无 r${r - 1} 对局证据（先跑 battle）——跳过`)
          return
        }
        // 证据组上限（config.evidenceMaxGroups；0/缺省 = 全量）。存在的理由：单模型跨卡组
        // 实验的 own-generations 证据是 D-1 个对手组，而 evidence-extract 对 fallback/thenMiss
        // 行按设计「全量保留、不抽样」——7 组 × 16 局实测反思 prompt ≈1.76M chars
        // (≈1.0M tokens)，直接撞模型上下文上限（1,048,576）。按 di 轮换取前 N 组：
        // 每个 portfolio 看 N 个对手，跨 portfolio 的并集仍覆盖全部对手（组目录不删，
        // 证据包原样留在 evidence/ 供分析），代价是单个 portfolio 的对手宽度降为 N。
        if (config.champion) {
          const evidenceSeeds: number[] = []
          for (const group of evidence.groups) {
            const summary = await readJsonStrict<{ games:number; perGame?: {seed:number}[] }>(join(group.dir,"summary.json"),"champion evidence check")
            if (!summary.perGame || summary.perGame.length !== summary.games || summary.perGame.some(g=>!Number.isSafeInteger(g.seed))) throw new Error("champion selection requires all evidence game seeds")
            evidenceSeeds.push(...summary.perGame.map(g=>g.seed))
          }
          validateChampionConfig(config.champion,evidenceSeeds)
        }
        const maxGroups = config.evidenceMaxGroups ?? 0
        const groups = replaySchedule ? evidence.groups : selectEvidenceGroups(evidence.groups, {mode:config.evidenceGroupSelectMode,maxGroups,holdIndex:di,generation:r})
        const selectedGames = groups.reduce((sum, g) => sum + g.gameCount, 0)
        console.log(
          `[evolve] ${key}：证据 ${groups.length}/${evidence.groups.length} 组 / ${selectedGames} 局` +
          `（跳过重建 ${groups.filter((g) => g.skipped).length} 组${maxGroups > 0 && evidence.groups.length > maxGroups ? `，轮换上限 evidenceMaxGroups=${maxGroups}` : ""}）`,
        )
        const seed = deriveSeed(config.seedBase, ["reflect", model.name, envLabel, di, r])
        // 受控恢复：仅声明 round 的缺失单元使用恢复轮次；其余单元/代际走 harnessTurnsArgsOf（10）。
        if (recoveryTurns !== undefined) {
          console.log(
            `[evolve] ${key}：受控恢复预算 reflectTurns=${String(recoveryTurns)}`
            + `（仅 r${String(r)} 缺失单元；RECOVERY-reflect-turns.json）`,
          )
        }
        let metricReportPath: string | undefined
        if (config.metricMode === "fixed" || config.metricMode === "autonomous") {
          try {
            metricReportPath = await prepareUnitMetricReport({
              ctx,
              model,
              envLabel,
              di,
              round: r,
              manifestPath,
              groups,
              envInjection,
              ...(evidencePool !== undefined ? { evidencePoolId: evidencePool.id } : {}),
            })
          } catch (e) {
            recordFailure(ctx.state, key, "evolve", e instanceof Error ? e.message : String(e))
            await saveStateSerialized(ctx)
            notifyStateChange(ctx)
            return
          }
        }
        const args = [
          ...(metricReportPath !== undefined ? ["--metric-report", metricReportPath] : []),
          ...(config.digestMode === "stratified_coherent" ? ["--digest-mode",config.digestMode,
            "--digest-k",String(config.digestK ?? 4),"--digest-scope",config.digestScope ?? "across_groups"] : []),
          ...(config.reflectTwoStage ? ["--reflect-two-stage","on"] : []),
          // Bind P1 evidence to the scheduled unit and --round below, not to archive fields or the champion's age.
          ...(publicEvidence ? ["--evidence-owner-model",model.name,"--evidence-owner-deck-index",String(di)] : []),
          ...(config.reflectStats ? ["--reflect-stats","on"] : []),
          ...(config.reflectMetrics ? ["--reflect-metrics","on"] : []),
          ...(config.reflectStrictValidation ? ["--reflect-strict-validation","on"] : []),
          ...(config.reflectRepairOnce ? ["--reflect-repair-once","on"] : []),
          "--run-dir", groups.map((g) => g.dir).join(","),
          "--side", "0",
          "--portfolio", manifestPath,
          "--round", String(r),
          "--evidence", "engine-only",
          "--compression-prompt", config.reflectCompressionPrompt ?? "off",
          ...(config.optionSequences !== undefined ? ["--option-sequences", config.optionSequences] : []),
          "--patch",
          // patch 修订协议只存在于 harness 多轮模式（run-plan-reflect.ts：--patch
          // 在 harness 模式上启用；turns=1 的 one-shot 路径整体忽略 --patch，且
          // one-shot portfolio 模式 singles 恒原样保留——singles 层将无法被修订）。
          // P2：reflect 轮次可配置（缺省 4 = legacy；正式统一 10）。
          // 受控恢复（用户批准、单代、只补缺失）覆盖本轮；否则用冻结配置。
          ...(recoveryTurns !== undefined
            ? ["--turns", String(recoveryTurns), "--formal-gate-feedback", "on", "--final-closing-nudge", "on"]
            : harnessTurnsArgsOf(ctx.config, "reflect")),
          "--out", portfolioDir(ctx, model.name, envLabel, di),
          "--seed", String(seed),
          "--temperature", String(model.temperature ?? 0.2),
          "--model", model.model,
          ...(model.thinkingEffort !== undefined ? ["--thinking-effort", model.thinkingEffort] : []),
          "--stream",
          // 输出上限（qwen 侧发 max_completion_tokens，见 llm.ts）：reflect 专用值优先
          // （reflectMaxTokens；多对手组证据 ~740k-911k tokens 顶满上下文时，completion
          // 预留必须小于窗口余量——沿用 author 的 384000 会 400），缺省回退 maxTokens，
          // 再缺省走 CLI 65536。
          ...(() => {
            const reflectMax = model.reflectMaxTokens ?? model.maxTokens
            return reflectMax !== undefined ? ["--max-tokens", String(reflectMax)] : []
          })(),
        ]
        if (newReflectPath) {
          const root = portfolioDir(ctx,model.name,envLabel,di), command = deps.command ?? runReflectProcess
          try {
            await runReflectRound({root,round:r,previous:manifestPath,deckCode:env.decks[di]!,sources:groups,config,
              ...(config.championSelection && config.champion ? {champion:{initialPortfolio:manifestPath,giRoot:ctx.giRoot,
                config:config.champion,deckCode:env.decks[di]!,storeDir:join(root,"champion-selection"),budgetDir:join(ctx.outRoot,"champion-budget")}} : {}),
            }, {
              reflect:async (parent,outDir,attempt) => {
                const a = retryArgsForAttempt(args,attempt)
                a[a.indexOf("--portfolio")+1] = parent
                a[a.indexOf("--out")+1] = outDir
                if (config.replaySearch) {
                  const manifest = await issueReplayManifest({outRoot:ctx.outRoot, model:model.name, envLabel, deckIndex:di, deckCodes:env.decks,
                    round:r,parentPath:parent,groups,allowedBatchDirs:allowedBatchDirs!,seeds:evidencePool!.rawSeeds,
                    pool:{poolId:evidencePool!.id,pool:"evidence",deriveVersion:seedPools!.deriveVersion,frozenAt:seedPools!.frozenAt},
                    ...(config.replayManifest ? {supplement:resolve(ctx.giRoot,config.replayManifest)} : {}),
                    ...(config.replayHistoryDir ? {historyBase:resolve(ctx.giRoot,config.replayHistoryDir)} : {})})
                  a.push("--replay-search","on","--replay-search-scope",config.replaySearchScope ?? "same_model",
                    "--max-unique-games-read",String(config.maxUniqueGamesRead ?? 4),"--replay-manifest",manifest)
                }
                return command("run-plan-reflect",a,ctx.giRoot,envInjection)
              },
              repair:(candidate,parent,outDir,issuesFile) => command("reflect-strict-repair",[
                "--candidate-manifest",candidate,"--parent-manifest",parent,"--out-dir",outDir,"--round",String(r),
                "--issues-file",issuesFile,"--model",model.model,"--max-tokens",String(model.reflectMaxTokens ?? model.maxTokens ?? 65536),"--seed",String(seed),
              ],ctx.giRoot,envInjection),
              assess:(dir,qualityDir)=>assertReflectArtifact(dir,r,qualityDir),runBatch:deps.runBatch,
            })
            markDone(ctx.state,key)
          } catch (e) { recordFailure(ctx.state,key,"evolve",e instanceof Error ? e.message : String(e)) }
          notifyStateChange(ctx)
        } else if (config.acceptanceGate?.mode === "on") {
          await runReflectWithAcceptanceGate({
            ctx,
            model,
            env,
            di,
            round: r,
            key,
            manifestPath,
            baseArgs: args,
            envInjection,
            ...(deps.acceptanceBatchRunner !== undefined ? { runBatch: deps.acceptanceBatchRunner } : {}),
          })
        } else {
          await runLlmSubprocess(ctx, model, envInjection, key, "plan:reflect", args, REFLECT_ATTEMPTS,
            () => assertReflectArtifact(portfolioDir(ctx, model.name, envLabel, di), r))
        }
        await saveStateSerialized(ctx)
      })
    }
    // 整代准入闸（r 循环内）：任一 portfolio 未通过 reflect 质量门 → 整代 incomplete，
    // 不推进当前指针、不启动下一代（失败单元仍可诊断，其余单元已各自落盘）。
    if (!generationUnitsComplete(ctx, r)) {
      recordFailure(ctx.state, `generation|r${r}`, "evolve", `r${r} 存在未通过准入的 reflect 单元；整代 incomplete，停止后续代际`)
      break
    }
  }
  // P5：按当前磁盘状态对账所有代——完整代清除合成 generation|r 失败（含 --round 只跑单代的情况）。
  reconcileGenerationFailures(ctx.state, ctx.config.rounds, (r) => generationUnitsComplete(ctx, r))
  await saveState(ctx.statePath, ctx.state)
  console.log(`[evolve] producer 完成（rounds=${rounds.join(",")}）`)
}

/** manifest 当代号（generalPlan 文件名 tag plans/general.r<N>.json → N）；解析失败 null。
 *  同步读（小 JSON）：供 batchReady 的就绪判定使用（扫描路径上每批一次）。 */
function manifestRoundTag(manifestPath: string): number | null {
  try {
    const m = JSON.parse(readFileSync(manifestPath, "utf-8")) as { generalPlan?: string }
    const match = /general\.r(\d+)\.json$/.exec(m.generalPlan ?? "")
    return match ? Number(match[1]!) : null
  } catch {
    return null
  }
}

function range(from: number, to: number): number[] {
  const out: number[] = []
  for (let i = from; i <= to; i++) out.push(i)
  return out
}

// ── battle（引擎批跑，零 LLM；impl-spec-1 §4.3）──────────────────────────

/** 赛程枚举（纯逻辑在 tournament-schedule.ts；此处只做 Ctx → 入参映射） */
function enumerateBatches(ctx: Ctx): BatchSpec[] {
  return enumerateSchedule({
    models: ctx.config.models.map((m) => m.name),
    envs: ctx.resolved.envs.map((e) => ({ label: e.label, deckCount: e.decks.length })),
    rounds: ctx.config.rounds,
    ...(ctx.roundFilter !== undefined ? { roundFilter: ctx.roundFilter } : {}),
    ...(ctx.config.schedule !== undefined ? { schedule: ctx.config.schedule } : {}),
  })
}

function portfolioUnitKey(model: string, env: string, di: number, round: number): string {
  return round === 0
    ? `author|${model}|${env}|manifest|${di}`
    : `evolve|${model}|${env}|${di}|r${round}`
}

function portfolioRoundReady(ctx: Ctx, model: string, env: string, di: number, round: number): boolean {
  if (isDone(ctx.state, portfolioUnitKey(model, env, di, round))
    && existsSync(versionedPortfolioManifestPath(ctx, model, env, di, round))) return true
  const unit = keepParentUnitOf(ctx.keepParentRecovery, model, env, di, round)
  return unit !== undefined && keepParentArtifactValid(
    portfolioDir(ctx, model, env, di),
    round,
    keepParentKeyOf(model, env, di, round),
  )
}

function generationUnitsComplete(ctx: Ctx, round: number): boolean {
  return ctx.config.models.every((model) => ctx.resolved.envs.every((env) =>
    env.decks.every((_, di) => portfolioRoundReady(ctx, model.name, env.label, di, round))))
}

function generationBattlesComplete(ctx: Ctx, round: number): boolean {
  return enumerateBatches({ ...ctx, roundFilter: round }).every((spec) => isDone(ctx.state, battleKey(spec)))
}

function batchReady(ctx: Ctx, spec: BatchSpec): boolean {
  return portfolioRoundReady(ctx, spec.planModel, spec.envLabel, spec.di, spec.planRound)
    && portfolioRoundReady(ctx, spec.oppModel, spec.envLabel, spec.dj, spec.oppRound)
}

/** 单批执行（cmdBattle 与 battleScheduler 共用）：版本钉扎断言 → batchConfig 写盘 →
 *  plan:batch 子进程 → 失败隔离（引擎一致性错误 fail-fast）→ state log 抽样归档 */
async function runBattleBatch(
  ctx: Ctx,
  spec: BatchSpec,
  env: ResolvedTournament["envs"][number],
  configsDir: string,
): Promise<void> {
  const key = battleKey(spec)
  // 版本钉扎断言（fail-fast，报错含两版本名；不放行 --force）
  // 注意：plan 侧断言目标是 portfolio 的 **general 计划树**（manifest 本身无
  // context.gameVersion——直接对 manifest 断言会在首个批恒 fail-fast）。
  // 树文件损坏（非法 JSON）≠ 版本错配：隔离记失败继续其余批（版本错配仍 fail-fast）
  try {
    if (ctx.config.reflectStrictValidation) {
      await validateStrictPortfolio(versionedPortfolioManifestPath(ctx,spec.planModel,spec.envLabel,spec.di,spec.planRound),{gameVersion:env.gameVersion,deckCode:env.decks[spec.di]!})
      await validateStrictPortfolio(versionedPortfolioManifestPath(ctx,spec.oppModel,spec.envLabel,spec.dj,spec.oppRound),{gameVersion:env.gameVersion,deckCode:env.decks[spec.dj]!})
    }
    await assertTreeVersion(await portfolioGeneralTreePath(versionedPortfolioManifestPath(ctx, spec.planModel, spec.envLabel, spec.di, spec.planRound)), "plan 侧 portfolio general", env.gameVersion)
    await assertTreeVersion(await portfolioGeneralTreePath(versionedPortfolioManifestPath(ctx, spec.oppModel, spec.envLabel, spec.dj, spec.oppRound)), "opponent 侧 portfolio general", env.gameVersion)
  } catch (e) {
    // assertTreeVersion 的版本错配路径走 fail()（进程即刻退出，不会到这里）——
    // 能被 catch 的只有文件缺失/损坏（ENOENT、非法 JSON）→ 隔离记失败继续其余批
    recordFailure(ctx.state, key, "battle", `树断言失败：${e instanceof Error ? e.message : String(e)}`)
    await saveStateSerialized(ctx)
    console.error(`[battle] ${key} 树断言失败（已记录，继续其余批）`)
    return
  }
  const pairName = pairDirOf(playerIdOf(spec.planModel, spec.planRound), playerIdOf(spec.oppModel, spec.oppRound))
  // seed-pools 启用时：本批 raw seed 来自当轮评级池 V_r 的显式清单（按批 key 码位序切片），
  // 不再使用 seedBase 梯；seedBase 只作旧字段/日志。缺省 legacy 仍走原派生。
  const seedsPerBatch = 2 * ctx.config.gamesPerCell
  const assignment = battleBatchSeedsOf({
    ...(ctx.seedPools !== undefined ? { seedPools: ctx.seedPools } : {}),
    round: spec.round,
    batchKey: key,
    roundBatchKeys: enumerateBatches({ ...ctx, roundFilter: spec.round }).map(battleKey).sort(),
    gamesPerCell: ctx.config.gamesPerCell,
  })
  const seedBase = assignment !== null
    ? assignment.seedBase
    : deriveSeed(ctx.config.seedBase, ["battle", pairName, spec.envLabel, spec.di, spec.dj, spec.round])
  const outDir = battlesCellDir(ctx, pairName, spec.envLabel, spec.di, spec.dj)
  const batchConfig = {
    portfolio: versionedPortfolioManifestPath(ctx, spec.planModel, spec.envLabel, spec.di, spec.planRound),
    opponent: { type: "plan", portfolio: versionedPortfolioManifestPath(ctx, spec.oppModel, spec.envLabel, spec.dj, spec.oppRound) },
    opponentDeckCode: env.decks[spec.dj]!,
    games: assignment !== null ? assignment.seeds.length : seedsPerBatch,
    seedBase,
    ...(assignment !== null
      ? { seeds: assignment.seeds, seedPool: assignment.seedPool }
      : {}),
    alternateFirstPlayer: true,
    // 批内固定 1：引擎在单 node 进程内是单线程（批内 >1 只重叠 I/O，冒烟实测
    // wall≈引擎串行时间）；并行度来自批间进程池（config.concurrency，默认 4 核对齐）
    concurrency: 1,
    outDir,
    gameVersion: env.gameVersion,
    // trace 签名 lean 化（impl-spec-1 件 1）：单局产物 1.87MB → ≤0.45MB（签名改
    // 短哈希指针，消费侧从 state log 反查）。tournament.json traceSignatures 可覆盖。
    traceSignatures: ctx.config.traceSignatures ?? "lean",
    ...(ctx.config.metricMode === "fixed" || ctx.config.metricMode === "autonomous"
      ? { captureBoundarySnapshots: true }
      : {}),
  }
  const configPath = join(configsDir, `${sanitizeKey(key)}.json`)
  await writeJson(configPath, batchConfig)
  const seedNote = assignment !== null
    ? `seeds=${assignment.seeds[0]}..${assignment.seeds[assignment.seeds.length - 1]}（${assignment.seedPool.poolId}，共 ${assignment.seeds.length}）`
    : `seedBase=${seedBase}`
  console.log(`[battle] ${key}（${batchConfig.games} 局，${seedNote}${spec.isChain ? "，链批" : ""}）`)
  const r = await spawnPnpmAsync(["run", "plan:batch", "--", configPath], { cwd: ctx.giRoot, timeoutMs: BATTLE_TIMEOUT_MS })
  if (!r.ok) {
    if (isEngineConsistencyError(r.output)) {
      fail(`battle 引擎一致性断言失败（${key}）——fail-fast：\n${tail(r.output, 20)}`)
    }
    recordFailure(ctx.state, key, "battle", `${r.timedOut ? "超时；" : ""}${tail(r.output, 14)}`)
    await saveStateSerialized(ctx)
    console.error(`[battle] ${key} 失败（已记录，继续其余批）`)
    return
  }
  markDone(ctx.state, key)
  await saveStateSerialized(ctx)
  // state log 归档：链批恒全量（organizer 试点）；跨模型批按 seed 确定性抽样
  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf-8")) as { perGame?: Array<{ gameDir: string; seed: number }> }
  await sampleStateLogs(ctx, outDir, summary.perGame ?? [], spec.isChain)
}

async function cmdBattle(ctx: Ctx): Promise<void> {
  const configsDir = join(ctx.outRoot, "configs")
  await mkdir(configsDir, { recursive: true })
  const battleConcurrency = battleConcurrencyOf(ctx.config) // 批进程并发（默认 4，对齐设备核数）
  const specs = enumerateBatches(ctx).filter((s) => ctx.roundFilter === undefined || s.round === ctx.roundFilter)
  interface BattleTask { spec: BatchSpec; env: ResolvedTournament["envs"][number] }
  const tasks: BattleTask[] = []
  for (const spec of specs) {
    if (isDone(ctx.state, battleKey(spec))) continue
    if (!(await batchReady(ctx, spec))) continue // 依赖未就绪（author/evolve 未完成），下次再跑
    tasks.push({ spec, env: envOf(ctx, spec.envLabel) })
  }
  let attempted = 0
  console.log(`[battle] 待跑批 ${tasks.length}（批进程并发 ${battleConcurrency}，批内 1 局在飞）`)
  await runPool(tasks, battleConcurrency, async (t) => {
    attempted++
    await runBattleBatch(ctx, t.spec, t.env, configsDir)
  })
  await saveState(ctx.statePath, ctx.state)
  if (attempted === 0) console.log("[battle] 无待跑批（全部完成或依赖未就绪）")
  await finishWithFailureCheck(ctx, "battle")
}

// ── battle 调度器（pipeline「生成即赛」；impl-spec-1 §4.7）────────────────

/**
 * battle 调度器：与 LLM producer 并发，持续把「依赖已就绪」的批跑掉。
 * - 生产者 markDone 后经 ctx.wakeScheduler 唤醒（事件驱动）+ 10s 重扫兜底；
 * - producer 结束后 drain：把仍就绪的批跑完；仍 not-ready 的批 recordFailure
 *   「依赖未就绪」（不写 done 位图——后续 invocation 重试不受阻）；
 * - 同一 invocation 内已尝试（含失败）的批不重试（runBattleScheduler 内 attempted 集）。
 */
async function battleScheduler(ctx: Ctx, round: number, producerDone: Promise<void>, wakeup?: WakeSignal): Promise<void> {
  const configsDir = join(ctx.outRoot, "configs")
  await mkdir(configsDir, { recursive: true })
  const signal = wakeup ?? installWake(ctx)
  const specs = enumerateBatches({ ...ctx, roundFilter: round })
  const battleConcurrency = battleConcurrencyOf(ctx.config)
  console.log(`[battle] 调度器启动（round ${round}，赛程 ${specs.length} 批，批进程并发 ${battleConcurrency}；producer 结束前每 10s 重扫兜底）`)
  const result = await runBattleScheduler<BatchSpec>({
    specs,
    keyOf: battleKey,
    isDone: (key) => isDone(ctx.state, key),
    isReady: (spec) => batchReady(ctx, spec),
    runBatch: (spec) => runBattleBatch(ctx, spec, envOf(ctx, spec.envLabel), configsDir),
    onNotReady: (spec, key) => {
      recordFailure(ctx.state, key, "battle", `依赖未就绪（上游 author/evolve 失败或未生成）：${missingDepDesc(ctx, spec)}`)
    },
    producerDone,
    wakeup: signal,
    concurrency: battleConcurrency,
  })
  await saveStateSerialized(ctx)
  console.log(`[battle] 调度器结束：派发 ${result.dispatched} 批，依赖未就绪 ${result.notReady} 批${result.notReady > 0 ? "（已记录失败；recordFailure 不写 done 位图，后续 invocation 重试不受阻）" : ""}`)
}

/** 依赖未就绪的具体缺口（plan manifest / opponent manifest / 对手格树）——失败信息可操作性 */
function missingDepDesc(ctx: Ctx, spec: BatchSpec): string {
  if (!portfolioRoundReady(ctx, spec.planModel, spec.envLabel, spec.di, spec.planRound)) {
    return `plan 侧 r${spec.planRound} portfolio 未通过准入（${spec.planModel}/${spec.envLabel}/${spec.di}）`
  }
  if (!portfolioRoundReady(ctx, spec.oppModel, spec.envLabel, spec.dj, spec.oppRound)) {
    return `opponent 侧 r${spec.oppRound} portfolio 未通过准入（${spec.oppModel}/${spec.envLabel}/${spec.dj}）`
  }
  return "两侧 portfolio 均已就绪"
}

// ── pipeline（「生成即赛」；impl-spec-1 §4.7）────────────────────────────

/**
 * 最小未完成代自动判定：
 * - 存在未 done 的 r0 battle 批 → 0；
 * - 否则最小 r（1..rounds）使该代有 evolve 或 battle 未 done；
 * - 全部完成 → null（无事可做）。
 */
function decidePipelineRound(ctx: Ctx): number | null {
  if (enumerateBatches({ ...ctx, roundFilter: 0 }).some((s) => !isDone(ctx.state, battleKey(s)))) return 0
  for (let r = 1; r <= ctx.config.rounds; r++) {
    const evolveUndone = ctx.config.models.some((m) =>
      ctx.resolved.envs.some((e) => e.decks.some((_, di) => !portfolioRoundReady(ctx, m.name, e.label, di, r))))
    if (evolveUndone) return r
    if (enumerateBatches({ ...ctx, roundFilter: r }).some((s) => !isDone(ctx.state, battleKey(s)))) return r
  }
  return null
}

/** pipeline 末尾失败汇总（与 finishWithFailureCheck 同语义：重跑补缺成功后不残留） */
async function finishPipeline(ctx: Ctx, subcommands: string[]): Promise<void> {
  await saveState(ctx.statePath, ctx.state)
  const failures = ctx.state.failures.filter((f) => subcommands.includes(f.subcommand))
  if (failures.length > 0) {
    console.error(`\n[pipeline] ${failures.length} 个失败（可重跑 pipeline / battle 只补缺）：`)
    for (const f of failures) console.error(`  - [${f.subcommand}] ${f.key}：${f.error.split("\n")[0]?.slice(0, 200)}`)
    process.exit(1)
  }
}

/**
 * pipeline「生成即赛」：LLM producer（r0=author / r≥1=evolve）与 battle 调度器并发。
 * - 无 --round：自动判定最小未完成代（decidePipelineRound）；
 * - r≥1 前置校验：第 r-1 代全部 battle done（own-generations 证据依赖），否则报错退出；
 * - r≥1 各代之间仍串行（own-generations：evolve r+1 消费 r 的全部对局）——单次
 *   pipeline 只推进一代，多代由多次调用或外层循环衔接；
 * - 资源预算：LLM 单元（逐模型分桶，上限 = model.concurrency ?? llmConcurrencyOf，默认 3）
 *   是网络等待型、battle 批进程（battleConcurrencyOf，默认 4）是 CPU 型，二者天然互补，
 *   无需联动节流；
 * - 不自动跑 export/analyze（饱和判定是人肉环节）。
 */
async function cmdPipeline(ctx: Ctx): Promise<void> {
  const round = ctx.roundFilter ?? decidePipelineRound(ctx)
  if (round === null) {
    console.log("[pipeline] 全部代的 battle/evolve 单元已完成——无事可做（export/analyze 仍需手动跑）")
    return
  }
  if (round > ctx.config.rounds) {
    fail(`--round ${round} 超出 config.rounds=${ctx.config.rounds}`)
  }
  console.log(`[pipeline] 本轮目标：round ${round}（LLM producer 逐模型分桶并发〔全局上限 ${llmConcurrencyOf(ctx.config)}；网络等待型〕与 battle ${battleConcurrencyOf(ctx.config)} 批进程〔CPU 型〕并发，天然互补无需联动节流）`)
  if (round >= 1) {
    // 前置校验：第 r-1 代全部 battle done（evolve r 的 own-generations 证据依赖它）
    const prev = enumerateBatches({ ...ctx, roundFilter: round - 1 })
    const undone = prev.filter((s) => !isDone(ctx.state, battleKey(s)))
    if (undone.length > 0 || !generationUnitsComplete(ctx, round - 1)) {
      fail(
        `pipeline r${round} 前置校验失败：第 ${round - 1} 代 incomplete`
        + `（未完成的 battle=${undone.length}；先补齐全部正式 portfolio 与对局，不得启动下一代）`,
      )
    }
  }
  const wakeup = installWake(ctx)
  const producer = round === 0 ? authorProducer(ctx) : evolveProducer({ ...ctx, roundFilter: round })
  // Champion Q/C uses the engine too. Do not overlap it with the official battle pool.
  if (ctx.config.championSelection) await producer
  const scheduler = battleScheduler(ctx, round, producer, wakeup)
  await Promise.all([producer, scheduler])
  await finishPipeline(ctx, round === 0 ? ["author", "battle"] : ["evolve", "battle"])
}

/** manifest → 其 general 计划树路径（manifest JSON 本身无 context.gameVersion，不能直接断言） */
async function portfolioGeneralTreePath(manifestPath: string): Promise<string> {
  const m = JSON.parse(await readFile(manifestPath, "utf-8")) as { generalPlan?: string }
  return join(dirname(manifestPath), m.generalPlan ?? "plans/general.r0.json")
}

/** 树的 context.gameVersion 断言：缺失或不等 → fail-fast（报错含两版本名） */
async function assertTreeVersion(planPath: string, what: string, expected: Version): Promise<void> {  const plan = JSON.parse(await readFile(planPath, "utf-8")) as { context?: { gameVersion?: string } }
  const actual = plan.context?.gameVersion
  if (actual === undefined) {
    fail(`${what}（${planPath}）未声明 context.gameVersion（期望 ${expected}）——树必须按环境版本起草`)
  }
  if (actual !== expected) {
    fail(`${what}（${planPath}）版本 ${actual} 与环境版本 ${expected} 不一致——版本错配 fail-fast`)
  }
}

function sanitizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9._-]/g, "__")
}

/** state log 抽样归档（seed 确定性）：keep = (seed % 10000)/10000 < rate；链批/率 ≥1 全量保留 */
async function sampleStateLogs(
  ctx: Ctx,
  batchDir: string,
  perGame: Array<{ gameDir: string; seed: number }>,
  isChain: boolean,
): Promise<void> {
  const rate = ctx.config.gameArchive.stateLogSample
  if (isChain || rate >= 1) return
  for (const g of perGame) {
    const logPath = join(batchDir, g.gameDir, "game_state_log.json")
    if (!existsSync(logPath)) continue
    if ((g.seed % 10000) / 10000 < rate) continue
    try {
      await unlink(logPath)
    } catch {
      // 抽样删除失败不阻断（幂等重跑会再试）
    }
  }
}

// ── archive（冷代次压缩归档；impl-spec-1 §4.6，核心在 tournament-archive.ts）──

async function cmdArchive(ctx: Ctx, through: number, includeChain: boolean, dryRun: boolean): Promise<void> {
  // 全量赛程（无视 --round：冷判定需要跨代完整视图——pair 代数取自 BatchSpec，
  // 赛程外 cell 识别需要全部代的 spec；archive 不接受 --round）
  const specs = enumerateBatches({ ...ctx, roundFilter: undefined })
  try {
    await archiveColdRounds({
      outRoot: ctx.outRoot,
      rounds: ctx.config.rounds,
      specs,
      isBattleDone: (key) => isDone(ctx.state, key),
      isEvolveDone: (key) => isDone(ctx.state, key),
      through,
      includeChain,
      dryRun,
    })
  } catch (e) {
    // 打包/校验任何不过 → fail-fast 退出码非 0（已归档 pair 保持幂等，重跑续补）
    fail(e instanceof Error ? e.message : String(e))
  }
}

// ── export（impl-spec-1 §4.4；行收集纯函数在 tournament-export.ts）───────

function assertOfficialResultsComplete(ctx: Ctx): void {
  const specs = enumerateBatches(ctx).map((spec) => ({ round: spec.round, key: battleKey(spec) }))
  const incomplete = incompleteBattleRounds(specs, (key) => isDone(ctx.state, key))
  if (incomplete.length > 0) {
    throw new Error(`以下代已有部分 battle 结果但整代未完成，禁止正式 export/analyze：${incomplete.map((r) => `r${r}`).join(", ")}`)
  }
  const activeRounds = new Set(specs.filter((spec) => isDone(ctx.state, spec.key)).map((spec) => spec.round))
  for (const round of activeRounds) {
    if (!generationUnitsComplete(ctx, round)) throw new Error(`r${round} 有未通过准入的 portfolio，禁止正式 export/analyze`)
  }
}

async function cmdExport(ctx: Ctx): Promise<void> {
  assertOfficialResultsComplete(ctx)
  const views = await collectResults(join(ctx.outRoot, "battles"), ctx.resolved.envs.map((e) => e.label), {
    ...(ctx.seedClusters !== undefined ? { seedClusters: ctx.seedClusters } : {}),
  })
  const resultsDir = join(ctx.outRoot, "results")
  await mkdir(resultsDir, { recursive: true })
  await writeJson(join(resultsDir, "results.by-model.json"), views.byModel)
  await writeJson(join(resultsDir, "results.by-model-deck.json"), views.byModelDeck)
  if (views.byModelMirror.length > 0) {
    await writeJson(join(resultsDir, "results.by-model.mirror.json"), views.byModelMirror)
    await writeJson(join(resultsDir, "results.by-model-deck.mirror.json"), views.byModelDeckMirror)
  }
  console.log(`[export] by-model=${views.byModel.length} 局（mirror=${views.byModelMirror.length}）；by-model-deck=${views.byModelDeck.length} 局 → ${resultsDir}`)
}

// ── analyze / status（impl-spec-1 §4.5）──────────────────────────────────

async function cmdAnalyze(ctx: Ctx): Promise<void> {
  assertOfficialResultsComplete(ctx)
  const resultsDir = join(ctx.outRoot, "results")
  const views: Array<{ file: string; view: string }> = [
    { file: "results.by-model.json", view: "by-model" },
    { file: "results.by-model.mirror.json", view: "by-model-mirror" },
    { file: "results.by-model-deck.json", view: "by-model-deck" },
    { file: "results.by-model-deck.mirror.json", view: "by-model-deck-mirror" },
  ]
  for (const { file, view } of views) {
    const input = join(resultsDir, file)
    if (!(await pathExists(input))) continue
    // 空视图跳过（单模型 selfCross 下 by-model 恒空——selfCross 批按设计只进卡组级视图；
    // tree-bench analyze 对 0 条记录 fail-fast「没有可用的对局记录」，不应连坐其余视角）
    try {
      const rows = JSON.parse(await readFile(input, "utf-8")) as unknown
      if (Array.isArray(rows) && rows.length === 0) {
        console.warn(`[analyze] ${view}：0 条对局记录——跳过（tree-bench 拒绝空池）`)
        continue
      }
    } catch {
      // 解析失败留给 tree-bench 报错（保持原有 fail 语义）
    }
    await warnDisconnectedPool(view, input)
    const outDir = join(ctx.outRoot, "ratings", view)
    await mkdir(outDir, { recursive: true })
    const args = ["analyze", "--input", input, "--out", outDir, "--bootstrap", String(ANALYZE_BOOTSTRAP), "--seed", String(ctx.config.seedBase)]
    if (ctx.denseSubset !== undefined && ctx.denseSubset > 0) args.push("--dense-subset", String(ctx.denseSubset))
    console.log(`[analyze] ${view}（tree-bench）`)
    const r = spawnPnpm(args, { cwd: ctx.benchmarkRoot, timeoutMs: 30 * 60 * 1000 })
    if (!r.ok) {
      fail(`tree-bench analyze 失败（${view}）：\n${tail(r.output, 20)}`)
    }
    markDone(ctx.state, `analyze|${view}`)
    await saveState(ctx.statePath, ctx.state)
  }
  await runPlots(ctx)
  console.log(`[analyze] 完成：ratings/<视角>/ + plots/ → ${ctx.outRoot}`)
}

/**
 * Glicko-2 池连通性预检（results-connectivity.ts）：断连分量各自结算、分数互不可比
 * （heatmap 对无对局格填 0.5、spin-top 自动缩稠密子块，都不显式暴露池裂开）。
 * 只告警不阻断——tree-bench 仍照跑，读数由调用方按分量注记。
 * 两层：整体图（全代累积池）+ 逐 period 当期图（每期更新是否可比）。
 */
async function warnDisconnectedPool(view: string, input: string): Promise<void> {
  let rows: unknown
  try {
    rows = JSON.parse(await readFile(input, "utf-8"))
  } catch (e) {
    console.warn(`[analyze] ${view}：results 解析失败，跳过连通性预检（${e instanceof Error ? e.message : String(e)}）`)
    return
  }
  if (!Array.isArray(rows)) {
    console.warn(`[analyze] ${view}：results 不是数组，跳过连通性预检`)
    return
  }
  const games = rows as Array<{ p1: string; p2: string; winner?: string; period?: number }>
  const overall = buildPlayerGraph(games)
  const playerCount = overall.components.reduce((a, c) => a + c.length, 0)
  console.log(
    `[analyze] ${view}：连通分量 ${overall.componentCount}（选手 ${playerCount}`
    + `，已交手对 ${overall.pairsPlayed}/${overall.pairsTotal}`
    + `${overall.isolatedPlayers.length > 0 ? `，孤立选手 ${overall.isolatedPlayers.join(",")}` : ""}）`,
  )
  if (overall.componentCount > 1) {
    console.warn(`[analyze] ${view} WARNING：Glicko-2 池不连通（${overall.componentCount} 个分量，分量间评分不可比）：`)
    for (const comp of overall.components) console.warn(`  - {${comp.join(", ")}}`)
  }
  const disconnectedPeriods = buildPlayerGraphsByPeriod(games).filter((g) => g.componentCount > 1)
  if (disconnectedPeriods.length > 0) {
    console.warn(`[analyze] ${view} WARNING：以下 rating period 的当期对局图不连通（期内分量间不可比）：`)
    for (const g of disconnectedPeriods) {
      console.warn(`  - r${g.period}（${g.componentCount} 个分量）：${formatComponents(g.components)}`)
    }
  }
}

/** matplotlib 五图（WP3 交付的 plots/plot_*.py；uv run；缺 uv 打警告跳过） */
async function runPlots(ctx: Ctx): Promise<void> {
  const uvCheck = spawnSync("uv", ["--version"], { shell: true, encoding: "utf-8" })
  if (uvCheck.status !== 0) {
    console.warn("[plots] 未检测到 uv（`uv --version` 失败）——跳过绘图；请安装 uv 后重跑 analyze")
    return
  }
  const ratingsDir = join(ctx.outRoot, "ratings")
  const resultsDir = join(ctx.outRoot, "results")
  const plotsDir = join(ctx.outRoot, "plots")
  await mkdir(plotsDir, { recursive: true })
  const jobs: Array<{ script: string; args: string[] }> = [
    { script: "plot_trajectory.py", args: ["--data", join(ratingsDir, "by-model", "ratings-history.json"), "--out", plotsDir] },
    {
      script: "plot_improvement.py",
      args: ["--data", join(resultsDir, "results.by-model.json"), "--ratings-history", join(ratingsDir, "by-model", "ratings-history.json"), "--out", plotsDir],
    },
    { script: "plot_heatmap.py", args: ["--data", join(ratingsDir, "by-model", "heatmap.json"), "--out", plotsDir] },
    { script: "plot_heatmap_deck.py", args: ["--data", join(ratingsDir, "by-model-deck", "heatmap.json"), "--out", plotsDir] },
    { script: "plot_spintop.py", args: ["--data", join(ratingsDir, "by-model", "spin-top.json"), "--out", plotsDir] },
  ]
  for (const job of jobs) {
    const dataPath = job.args[job.args.indexOf("--data") + 1] ?? ""
    if (!(await pathExists(dataPath))) {
      console.warn(`[plots] 缺输入 ${dataPath}——跳过 ${job.script}`)
      continue
    }
    const r = spawnSync("uv", ["run", join(ctx.treeBenchRoot, "plots", job.script), ...job.args], {
      cwd: ctx.treeBenchRoot,
      shell: true,
      encoding: "utf-8",
      timeout: 10 * 60 * 1000,
    })
    if (r.status !== 0) {
      console.warn(`[plots] ${job.script} 失败：\n${tail(`${r.stdout ?? ""}\n${r.stderr ?? ""}`, 8)}`)
    } else {
      console.log(`[plots] ${job.script} OK`)
    }
  }
}

async function cmdStatus(ctx: Ctx): Promise<void> {
  const s = ctx.state
  console.log(`状态（${ctx.statePath}）`)
  const authorTotal = countDone(s, "author|")
  const evolveTotal = countDone(s, "evolve|")
  const battleTotal = countDone(s, "battle|")
  const analyzeTotal = countDone(s, "analyze|")
  console.log(`  author 完成 ${authorTotal} 单元；evolve 完成 ${evolveTotal}；battle 完成 ${battleTotal} 批；analyze 完成 ${analyzeTotal} 视角`)
  const keepParentReady = ctx.keepParentRecovery === undefined ? 0 : ctx.keepParentRecovery.units.reduce((total, unit) => {
    const rounds = ctx.keepParentRecovery!.rounds.filter((round) => keepParentArtifactValid(
      portfolioDir(ctx, unit.model, unit.envLabel, unit.deckIndex),
      round,
      keepParentKeyOf(unit.model, unit.envLabel, unit.deckIndex, round),
    )).length
    return total + rounds
  }, 0)
  if (keepParentReady > 0) console.log(`  keep-parent 就绪 ${keepParentReady} 个代际单元（不计入 evolve 完成数）`)
  const battlePending = enumerateBatches(ctx).filter((spec) => !isDone(s, battleKey(spec)) && batchReady(ctx, spec)).length
  console.log(`  battle 可跑未跑批：${battlePending}`)
  const archived = await countArchivedTarballs(ctx.outRoot)
  console.log(
    `  已归档 pair：${archived.total}${archived.byRound.length > 0 ? `（${archived.byRound.map((x) => `r${x.round}×${x.count}`).join("，")}）` : ""}`,
  )
  if (s.failures.length > 0) {
    console.log(`  失败清单（${s.failures.length}）：`)
    for (const f of s.failures.slice(-20)) {
      console.log(`    - [${f.subcommand}] ${f.key}（${f.at}）：${f.error.split("\n")[0]?.slice(0, 160)}`)
    }
  } else {
    console.log("  失败清单：无")
  }
  const suggestion = !allAuthorDone(ctx)
    ? "author"
    : battlePending > 0
      ? "battle"
      : !allEvolveReady(ctx)
        ? "evolve（跑完 battle 后）"
        : "export → analyze"
  console.log(`  建议下一步：${suggestion}`)
}

function allEvolveReady(ctx: Ctx): boolean {
  for (let round = 1; round <= ctx.config.rounds; round++) {
    for (const model of ctx.config.models) {
      for (const env of ctx.resolved.envs) {
        for (let di = 0; di < env.decks.length; di++) {
          if (!portfolioRoundReady(ctx, model.name, env.label, di, round)) return false
        }
      }
    }
  }
  return true
}

function allAuthorDone(ctx: Ctx): boolean {
  for (const env of ctx.resolved.envs) {
    for (const model of ctx.config.models) {
      for (let di = 0; di < env.decks.length; di++) {
        for (let dj = 0; dj < env.decks.length; dj++) {
          if (!isDone(ctx.state, `author|${model.name}|${env.label}|single|${di}-vs-${dj}`)) return false
        }
        if (!isDone(ctx.state, `author|${model.name}|${env.label}|general|${di}`)) return false
        if (!isDone(ctx.state, `author|${model.name}|${env.label}|manifest|${di}`)) return false
      }
    }
  }
  return true
}

function estimateEvolveTotal(ctx: Ctx): number {
  const D = ctx.resolved.envs.reduce((acc, e) => acc + e.decks.length, 0)
  return ctx.config.models.length * D * ctx.config.rounds
}

/**
 * tournament.resolved.json 的快照（展开后的运行时 config：含解析 deck 摘要、无 key）。
 * 纯函数：H 首 seed（measureFirstSeed）等字段必须从此处透传，缺失会让 measure CLI 回退默认值。
 */
export function resolvedSnapshotOf(
  resolved: ResolvedTournament,
  configPath: string,
  resolvedAt: string,
): Record<string, unknown> {
  return {
    resolvedAt,
    configPath,
    ...reflectOptions({...resolved.config},resolved.envs.map(e => e.gameVersion)),
    ...(resolved.config.composeTurns !== undefined ? { composeTurns: resolved.config.composeTurns } : {}),
    ...(resolved.config.singleTurns !== undefined ? { singleTurns: resolved.config.singleTurns } : {}),
    // B1：多候选强制是本 run 的口径决定，落 resolved 快照（缺省不写 ⇒ 旧快照形状不变）
    ...(resolved.config.authorCandidates !== undefined ? { authorCandidates: resolved.config.authorCandidates } : {}),
    ...(resolved.config.reflectTurns !== undefined ? { reflectTurns: resolved.config.reflectTurns } : {}),
    ...(resolved.config.strategyForm !== undefined ? { strategyForm: resolved.config.strategyForm } : {}),
    ...(resolved.config.optionSequences !== undefined ? { optionSequences: resolved.config.optionSequences } : {}),
    ...(resolved.config.metricMode !== undefined ? { metricMode: resolved.config.metricMode } : {}),
    ...(resolved.config.reflectCompressionPrompt !== undefined ? { reflectCompressionPrompt: resolved.config.reflectCompressionPrompt } : {}),
    models: resolved.config.models,
    environments: resolved.envs.map((e) => ({
      label: e.label,
      gameVersion: e.gameVersion,
      decks: e.deckSummaries,
    })),
    gamesPerCell: resolved.config.gamesPerCell,
    rounds: resolved.config.rounds,
    evidenceScope: resolved.config.evidenceScope,
    seedBase: resolved.config.seedBase,
    gameArchive: resolved.config.gameArchive,
    concurrency: resolved.config.concurrency ?? 4,
    ...(resolved.config.seedPoolsFile !== undefined ? { seedPoolsFile: resolved.config.seedPoolsFile } : {}),
    ...(resolved.config.seedClusterFile !== undefined ? { seedClusterFile: resolved.config.seedClusterFile } : {}),
    // H（环路外平衡测量）的首个 raw seed：measure CLI 从 resolved 读取后不再回退 91_000_000 默认值。
    // 缺省写回 config.measureFirstSeed，保证预注册的首 seed 与 gen 产出的 configs 一致。
    ...(resolved.config.measureFirstSeed !== undefined ? { measureFirstSeed: resolved.config.measureFirstSeed } : {}),
  }
}

async function main(): Promise<void> {
  const handlers = { author:cmdAuthor, evolve:cmdEvolve, battle:cmdBattle, pipeline:cmdPipeline, export:cmdExport, analyze:cmdAnalyze, status:cmdStatus }
  const [configPath,cmd,...flags] = process.argv.slice(2).filter(s=>s !== "--")
  if (!configPath || !cmd || !(Object.hasOwn(handlers,cmd) || cmd === "archive")) {
    fail("usage: model-tournament <config.json> <author|evolve|battle|pipeline|export|analyze|status|archive> [--round N] [--dense-subset N]; archive --through N [--include-chain] [--dry-run]")
  }
  const numeric = new Map<string,number>()
  for (let i=0; i<flags.length; i++) {
    const name = flags[i]!
    if (cmd === "archive" && (name === "--dry-run" || name === "--include-chain")) continue
    if (!["--round","--dense-subset","--through"].includes(name) || numeric.has(name) || !/^\d+$/.test(flags[i+1] ?? "")) fail(`invalid option: ${name}`)
    const n = Number(flags[++i]); if (!Number.isSafeInteger(n)) fail(`invalid integer: ${name}`)
    numeric.set(name,n)
  }
  if (cmd === "archive" && !numeric.has("--through")) fail("archive requires --through N")
  const ctx = await initCtx(configPath,numeric.get("--round"),numeric.get("--dense-subset"))
  if (cmd === "archive") await cmdArchive(ctx,numeric.get("--through")!,flags.includes("--include-chain"),flags.includes("--dry-run"))
  else await handlers[cmd as keyof typeof handlers](ctx)
}

// 入口守卫：只有被当作脚本直接执行时才跑 main()；被测试 import 时保持纯模块。
// gnx 通过 node + 脚本路径启动，argv[1] 可能是相对路径 ⇒ 归一化后比较（大小写不敏感，Windows）。
const entryArg = process.argv[1]
const entryUrl = fileURLToPath(import.meta.url)
const isEntryPoint = entryArg !== undefined
  && (entryArg === entryUrl
    || resolve(entryArg).toLowerCase() === resolve(entryUrl).toLowerCase())
if (isEntryPoint) await main()
