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
 * plan:batch — one-shot 计划的批量对局 CLI（核心逻辑在 ../batch-runner.ts）。
 *
 * 用法：pnpm run plan:batch -- <config.json>
 *
 * config:
 * {
 *   "planFile": "path/to/plan.json",          // side 0 执舵的计划
 *   "portfolio": "path/to/portfolio.json",    // 与 planFile 互斥：两层组合模式（General+Single，
 *                                             //   按 opponentDeckCode 路由 single，未命中走 general）
 *   "opponent": { "type": "baseline" }         // | {"type":"mirror"} | {"type":"plan","planFile":"..."}
 *                                             // | {"type":"random"}（均匀随机操作 baseline，无策略）
 *                                             // | {"type":"nn"}
 *   "opponentDeckCode": "...",                 // 可选；mirror/known_deck 可自动推导（portfolio 的
 *                                             //   general 为 unknown_deck，必须显式给出）
 *   "games": 10,
 *   "seedBase": 1000,                          // 第 i 局 seed = seedBase + i
 *   "alternateFirstPlayer": true,              // 可选；奇数局交换执舵侧，消除先手偏差
 *   "seatPairs": true,                         // 可选（缺省不传 = 逐字节不变）；座次成对：
 *                                             //   每个 seed 跑两局（planSide 0 / 1 各一次），games 的
 *                                             //   语义改为**总局数** = 2 × seed 数（必须为偶数，
 *                                             //   seed 梯 = seedBase … seedBase + games/2 − 1）。
 *                                             //   须同时设 alternateFirstPlayer: true（座次由它驱动），
 *                                             //   否则开跑前 fail-fast。逐座次读数落 summary 增量键
 *                                             //   seatPairs / perSeat（旧产物无键 ⇒ 读侧 n/a）。
 *   "concurrency": 4,                          // 可选，默认 1
 *   "outDir": "output/plan-bench/run-xxx",
 *   "traceSignatures": "lean",                 // 可选（默认 "full"）；lean = trace 不内嵌整份
 *                                              //   stateSignature（短哈希指针，消费侧从 state log 反查）
 *   "nnService": {                             // opponent=nn 时可选覆盖；缺省走默认桥接路径
 *     "pythonPath": "...", "bridgeRoot": "...", "device": "cpu"
 *   }
 * }
 *
 * opponent = {"type":"nn"}：外部闭源神经网络基线（clean_genius_AI 冻结 PPO
 * checkpoint，经 aibridge policy_service 接入）。只支持 v6.3.0 词表——本模式
 * 强制 getData("v6.3.0") 开局，plan/对手牌表必须是 v6.3 合法牌表。
 *
 * 入口校验（2026-09-21，P2 工具审计 H1/H2/H3/F9）：**开跑前** fail-fast（exit 1 +
 * 逐条文案），校验单一来源 = ../batch-runner.ts 的 `parsePlanBatchArgs` /
 * `validateBatchRuntimeConfig` / `unknownPlanBatchConfigKeys`：
 * - argv 白名单（`--force` / `--allow-opponent-mismatch`），未知旗标 `unknown flag: --xxx`；
 * - `opponent.type` 闭集（baseline | mirror | plan | random | nn），`plan` 必须带 `planFile`，
 *   缺省 `opponent` 按 `{"type":"baseline"}` 处理并 warning；
 * - `games` 正整数、`seedBase` 整数、`concurrency` 正整数（若给）；
 * - `seatPairs`（若给）布尔；`= true` 时另校验 `alternateFirstPlayer === true` 且 `games` 为偶数
 *   （座次成对的两条前置条件，见 ../batch-runner.ts 的 `expandBatchGameSlots`）；
 * - `gameVersion` 必须过 core VERSIONS 白名单（未知版本串拒绝，不再静默按最新数据开局）；
 * - `outDir` 必填、`planFile`/`portfolio` 互斥且类型正确；
 * - 顶层未知键 → warning 列表（不阻断）。
 */

import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { type Version } from "@gi-tcg/core"
import {
  assertOpponentAlignment,
  loadPlanWithValidation,
  parsePlanBatchArgs,
  resolveBatchGameVersion,
  resolveOpponentDeckCode,
  runPlanBatch,
  unknownPlanBatchConfigKeys,
  validateBatchRuntimeConfig,
  type PlanBatchCliArgs,
  type PlanBatchConfig,
  type PlanBatchSeatRecord,
} from "../batch-runner.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../portfolio.js"
import { loadPlanBatchOpponent } from "./run-plan-batch-opponent.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import type { SearchGateConfig } from "../search-gate.js"
import type { SpendGateConfig } from "../spend-gate.js"
import { NnServiceClient, defaultNnServiceConfig, type NnServiceConfig } from "../../nn-bridge/nn-service-client.js"

interface PlanBatchCliConfig {
  /** side 0 执舵的计划文件；与 portfolio 互斥 */
  planFile?: string
  /** portfolio.json 路径（两层组合模式）；与 planFile 互斥 */
  portfolio?: string
  opponent:
    | { type: "baseline" }
    | { type: "mirror" }
    // planFile = 旧单树兼容路径；portfolio = 两侧对称 portfolio（互斥，由 batch-runner 校验）
    | { type: "plan"; planFile?: string; portfolio?: string }
    | { type: "random" }
    | { type: "nn" }
  opponentDeckCode?: string
  games: number
  seedBase: number
  alternateFirstPlayer?: boolean
  /**
   * 座次成对（可选，缺省不传 = 逐字节不变；2026-10-10 fix④）：每个 seed 跑两局
   * （planSide 0 / 1 各一次），`games` 语义 = 总局数 = 2 × seed 数（必须偶数）。
   * 须同时 `alternateFirstPlayer: true`（座次由该开关驱动）——两条前置条件由
   * `validateBatchRuntimeConfig` 开跑前 fail-fast，运行期 `expandBatchGameSlots` 同口径。
   * 逐座次读数 = summary 的增量键 `seatPairs` / `perSeat`。
   */
  seatPairs?: boolean
  /**
   * 可选；显式 raw seed 清单（种子池路径）。给出时局号 i 的 raw seed = seeds[i]，
   * seedBase 不参与展开；games 必须 = seeds 数（seatPairs 时 2 ×）。
   */
  seeds?: number[]
  /** 可选；种子池标签（写 trace/summary/perGame；须与 seeds 一起给出） */
  seedPool?: PlanBatchConfig["seedPool"]
  outDir: string
  concurrency?: number
  nnService?: Partial<NnServiceConfig>
  /**
   * 对局数据版本（如 "v6.3.0"）。默认 CURRENT_VERSION；opponent=nn 时强制
   * v6.3.0 无需此项。需要被 NN oracle 回算的 baseline/plan 对局也应显式钉到
   * v6.3.0（NN 词表边界）。
   */
  gameVersion?: string
  /**
   * 版本错配时放行（等价于命令行 --force）：config.gameVersion 与
   * plan.context.gameVersion 冲突时以 config 为准并降级为 warning。
   */
  force?: boolean
  /**
   * trace 签名模式（默认 "full"）：lean = trace 条目不内嵌整份 stateSignature
   * （改 16 hex 短哈希指针，单局 trace ~0.7MB → <30KB），消费侧经 sig-backfill.ts
   * 从同局 game_state_log.json 反查回填。缺省 full = 既有产物逐字节不变。
   */
  traceSignatures?: "full" | "lean"
  /**
   * 路线 A（门控搜索）P0：高风险决策点调引擎精确 ISMCTS（`SearchGateConfig`，
   * 缺省关；实验经 config 文件传入）。形状校验只判"是对象"，语义由
   * `resolveSearchGateConfig` 取缺省（2026-09-30 设计文档 §配置通道）。
   */
  searchGate?: SearchGateConfig
  /**
   * 剩余回合资源规划器（spend-planner）P2（`SpendGateConfig`，缺省关；实验经 config 文件
   * 传入）。形状校验只判"是对象"，语义由 `resolveSpendGateConfig` 取缺省
   * （2026-10-03 设计文档 §7）。与 `searchGate` 的优先级见 §5.1（spend 先、弃权才 search）。
   */
  spendGate?: SpendGateConfig
  turnSolver?: PlanBatchConfig["turnSolver"]
  /**
   * EM 归档通道（late-play P0 基建）：**缺省关**（产物逐字节不变）。开启后每局
   * `game_state_log.json` 多出并列字段 `x`（本暂停区间的 ExposedMutation 批）与顶层 `xs`
   * （schema 版本 / 通道 store / 逐 case 计数）。纯只读 tee，不改决策路径——同 seed 同计划的
   * `summary.json` 必须逐值一致（验收判据）。
   */
  emChannel?: boolean
  /** Isolated evaluator only: also fails on policy IO exceptions rather than scoring them as forfeits. */
  captureActionRpcStates?: boolean
  /** Optional boundary snapshot sidecar (`plan_boundary_snapshots.json`, default off). */
  evolutionV3?: boolean
  opponentEvolutionV3?: boolean
  captureBoundarySnapshots?: boolean
}

/** Maps per-side evolutionV3 flags independently so opponentEvolutionV3 never bleeds into side 0. */
export function buildPlanBatchEvolutionFlags(config: {
  evolutionV3?: boolean
  opponentEvolutionV3?: boolean
}): { evolutionV3?: true; opponentEvolutionV3?: true } {
  return {
    ...(config.evolutionV3 ? { evolutionV3: true } : {}),
    ...(config.opponentEvolutionV3 ? { opponentEvolutionV3: true } : {}),
  }
}

/** 装载阶段的产物（无对局、无 NN 服务启动）：CLI main 与窄测试共用同一条路径。 */
export interface PlanBatchRunInputs {
  args: PlanBatchCliArgs
  config: PlanBatchCliConfig
  /** side 0 执舵计划；portfolio 模式下 = general */
  plan: AnyGamePlanV1V2
  portfolio: ResolvedPortfolio | undefined
  opponent: PlanBatchConfig["opponent"]
  opponentDeckCode: string
  gameVersion: Version
  /** config.planFile（单树模式）；portfolio 模式为 undefined */
  planFilePath: string | undefined
}

/**
 * 两侧 portfolio 声明的共同数据版本必须一致（对称对局必须在同一份数据上）。
 * 任一侧未声明 → 用另一侧；两侧都声明且相同 → 通过；不同 → fail-fast，
 * `force` 放行时以 plan 侧为准并降级 warning。
 */
export function resolveSymmetricPortfolioVersion(input: {
  planSide?: Version
  opponentSide?: Version
  force: boolean
}): { version: Version | undefined; warnings: string[] } {
  const { planSide, opponentSide, force } = input
  if (planSide === undefined || opponentSide === undefined || planSide === opponentSide) {
    return { version: planSide ?? opponentSide, warnings: [] }
  }
  const message = `两侧 portfolio 声明的共同数据版本不一致（plan=${planSide}，opponent=${opponentSide}）——对称对局必须在同一份数据上`
  if (!force) throw new Error(`${message}；请统一各层版本，或加 --force / config.force=true 放行`)
  return { version: planSide, warnings: [`${message}；--force 放行，实际版本按 plan 侧 ${planSide} 决定`] }
}

/**
 * plan:batch 装载阶段（唯一实现）：config 读取 → 运行时校验 → 主计划/portfolio →
 * 对手装载（opponent.planFile 旧单树兼容 或 opponent.portfolio 两层组合）→ 对手牌表
 * 推导与起草对齐 → 数据版本解析。
 *
 * 刻意不起对局、不启 NN 服务：CLI 的 `main()` 与窄测试都走本函数，因此
 * `opponent.portfolio` 除“配置解析成功”之外还有“General + ResolvedPortfolio 真的
 * 装载出来”的可验证入口（R6 接口验证）。
 */
export async function loadPlanBatchRunInputs(args: PlanBatchCliArgs): Promise<PlanBatchRunInputs> {
  const configPath = args.configPath
  const parsed: unknown = JSON.parse(await readFile(configPath, "utf-8"))
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`config ${configPath} 必须是 JSON 对象`)
  }
  const raw = parsed as Record<string, unknown>
  const unknownKeys = unknownPlanBatchConfigKeys(raw)
  if (unknownKeys.length > 0) {
    console.warn(`[plan:batch warn] config 顶层未知键（忽略，不阻断）：${unknownKeys.join(", ")}`)
  }
  // H1/H2/H3：运行时校验统一走 batch-runner 的纯函数（单一来源），errors 非空即 fail-fast
  const validation = validateBatchRuntimeConfig(raw)
  for (const w of validation.warnings) console.warn(`[plan:batch warn] ${w}`)
  const extraErrors: string[] = []
  if (raw.planFile !== undefined && (typeof raw.planFile !== "string" || raw.planFile.length === 0)) {
    extraErrors.push(`config.planFile 必须是非空字符串，得到：${JSON.stringify(raw.planFile)}`)
  }
  if (raw.portfolio !== undefined && (typeof raw.portfolio !== "string" || raw.portfolio.length === 0)) {
    extraErrors.push(`config.portfolio 必须是非空字符串，得到：${JSON.stringify(raw.portfolio)}`)
  }
  if (raw.force !== undefined && typeof raw.force !== "boolean") {
    extraErrors.push(`config.force 必须是布尔，得到：${JSON.stringify(raw.force)}`)
  }
  if (raw.nnService !== undefined && (raw.nnService === null || typeof raw.nnService !== "object" || Array.isArray(raw.nnService))) {
    extraErrors.push(`config.nnService 必须是对象，得到：${JSON.stringify(raw.nnService)}`)
  }
  // 路线 A P0：searchGate 形状校验（只判对象；trigger/ismcts 内部值由 search-gate 取缺省）
  if (raw.searchGate !== undefined && (raw.searchGate === null || typeof raw.searchGate !== "object" || Array.isArray(raw.searchGate))) {
    extraErrors.push(`config.searchGate 必须是对象（{ enabled?, triggers?, ismcts?, seed? }），得到：${JSON.stringify(raw.searchGate)}`)
  }
  // spend-planner P2：spendGate 形状校验（只判对象；trigger/killBonus/maxTunings 由 spend-gate 取缺省）
  if (raw.spendGate !== undefined && (raw.spendGate === null || typeof raw.spendGate !== "object" || Array.isArray(raw.spendGate))) {
    extraErrors.push(`config.spendGate 必须是对象（{ enabled?, triggers?, killBonus?, maxTunings? }），得到：${JSON.stringify(raw.spendGate)}`)
  }
  // traceSignatures 封闭校验（缺省 full；非法值 fail-fast 而非静默按 full 跑）
  if (raw.traceSignatures !== undefined && raw.traceSignatures !== "full" && raw.traceSignatures !== "lean") {
    extraErrors.push(`config.traceSignatures 非法：${JSON.stringify(raw.traceSignatures)}（可选 "full" | "lean"，缺省 "full"）`)
  }
  // emChannel（EM 归档通道）只收布尔：缺省关，写错值不得静默按开/关跑
  if (raw.emChannel !== undefined && typeof raw.emChannel !== "boolean") {
    extraErrors.push(`config.emChannel 必须是布尔，得到：${JSON.stringify(raw.emChannel)}`)
  }
  // planFile 与 portfolio 互斥（portfolio 模式下主计划 = general）
  const planFile = raw.planFile as string | undefined
  const portfolioPath = raw.portfolio as string | undefined
  if ((planFile !== undefined) === (portfolioPath !== undefined)) {
    extraErrors.push('config 需且只需提供 "planFile" 或 "portfolio" 之一（互斥）')
  }
  const errors = [...validation.errors, ...extraErrors]
  if (errors.length > 0) {
    // 顶层 catch 统一加 `[plan:batch] ` 前缀，输出与旧 CLI 逐行一致
    throw new Error(`config ${configPath} is INVALID:\n${errors.map((e) => `  - ${e}`).join("\n")}`)
  }
  const config = raw as unknown as PlanBatchCliConfig
  const force = config.force === true || args.force

  let plan: AnyGamePlanV1V2
  let portfolio: ResolvedPortfolio | undefined
  if (portfolioPath !== undefined) {
    const loaded = await loadPortfolioWithValidation(portfolioPath, { force })
    portfolio = loaded.portfolio
    plan = portfolio.general
    for (const w of loaded.warnings) console.warn(`[portfolio warn] ${w}`)
    console.log(
      `[portfolio] id=${portfolio.portfolioId} general=${portfolio.generalId} ` +
      `singles=[${portfolio.singles.map((s) => `${s.label}:${s.planId}`).join(", ") || "（空）"}]`,
    )
  } else {
    // 互斥检查已保证 planFile 存在
    plan = await loadPlanWithValidation(planFile as string)
  }
  // 校验通过 ⇒ validation.opponent 必非 null（errors 为空时不可能落到这条）
  const opponentSpec = validation.opponent
  if (opponentSpec === null) throw new Error("internal: opponent normalization failed despite no validation errors")
  // 对手装载：planFile（旧单树）与 portfolio（两层组合）互斥由 validateBatchRuntimeConfig 保证，
  // 这里只走 loadPlanBatchOpponent 唯一实现 —— portfolio 分支真正解析出
  // General（opponent.plan）+ ResolvedPortfolio（opponent.portfolio），而不是把配置原样透传。
  const loadedOpponent = await loadPlanBatchOpponent(opponentSpec, { force })
  for (const w of loadedOpponent.warnings) console.warn(`[portfolio warn] ${w}`)
  const opponent = loadedOpponent.opponent
  if (opponent.type === "plan" && opponent.portfolio !== undefined) {
    console.log(
      `[portfolio] opponent id=${opponent.portfolio.portfolioId} general=${opponent.portfolio.generalId} ` +
      `singles=[${opponent.portfolio.singles.map((s) => `${s.label}:${s.planId}`).join(", ") || "（空）"}]`,
    )
  }

  // opponent 为计划时，其牌表以该计划自身的 context.deckCode 为准
  // （--unknown 起草的计划没有已知对手，从主计划的 context.opponent 推导不出对手牌表）
  const explicitOppDeck = config.opponentDeckCode
    ?? (opponent.type === "plan" ? opponent.plan.context.deckCode : undefined)
  const oppDeckCode = resolveOpponentDeckCode(plan, explicitOppDeck)

  // 起草-执行对手一致性（对手错位会让按对手起草的防御/威胁包整体失效）；legacy 复现可跳过
  if (!args.allowOpponentMismatch) {
    assertOpponentAlignment(plan, oppDeckCode)
  }

  // 数据版本钉扎（V0）：解析序 config.gameVersion ?? plan/portfolio 声明 ?? CURRENT_VERSION。
  // 错配默认 fail-fast；--force / config.force=true 放行（降级 warning）。
  // portfolio 模式的 plan 来源 = 各层共同版本（portfolio.ts 校验后注入 commonGameVersion）；
  // 两侧都是 portfolio 时两边的共同版本也必须一致（对称对局同一份数据）。
  const planGameVersionMain: Version | undefined = portfolio
    ? portfolio.commonGameVersion
    : (plan.context.gameVersion as Version | undefined)
  const opponentGameVersion: Version | undefined = opponent.type === "plan"
    ? opponent.portfolio?.commonGameVersion
    : undefined
  const symmetric = opponent.type === "nn"
    ? { version: undefined, warnings: [] as string[] } // NN 词表边界：忽略 plan/portfolio 声明
    : resolveSymmetricPortfolioVersion({ planSide: planGameVersionMain, opponentSide: opponentGameVersion, force })
  for (const w of symmetric.warnings) console.warn(`[version warn] ${w}`)
  const planGameVersion: Version | undefined = opponent.type === "nn" ? "v6.3.0" : symmetric.version
  const { gameVersion, warnings: versionWarnings } = resolveBatchGameVersion(
    config.gameVersion as Version | undefined,
    planGameVersion,
    { force, nn: opponent.type === "nn" },
  )
  for (const w of versionWarnings) console.warn(`[version warn] ${w}`)
  console.log(
    `[version] gameVersion=${gameVersion}（config.gameVersion=${config.gameVersion ?? "未设置"}）`
    + (opponent.type === "nn" ? "（nn 强制 v6.3.0）" : ""),
  )

  return {
    args,
    config,
    plan,
    portfolio,
    opponent,
    opponentDeckCode: oppDeckCode,
    gameVersion,
    planFilePath: planFile,
  }
}

async function main() {
  const args = parsePlanBatchArgs(process.argv.slice(2))
  const inputs = await loadPlanBatchRunInputs(args)
  const {
    config,
    plan,
    portfolio,
    opponent,
    opponentDeckCode: oppDeckCode,
    gameVersion,
    planFilePath,
  } = inputs

  // NN 对手：启动外部策略服务；模型只认 v6.3.0 词表，强制 v6.3.0 数据开局
  let nnClient: NnServiceClient | undefined
  if (opponent.type === "nn") {
    console.log("[nn] starting external NN policy service (closed-source clean checkpoint, v6.3.0)...")
    nnClient = await NnServiceClient.start(defaultNnServiceConfig(config.nnService))
    console.log("[nn] service ready")
  }

  try {
    // 座次成对（2026-10-10 fix④）：开跑前给一行说明——games 的语义变成总局数，
    // 否则读日志的人会把 "N 局" 读成 "N 个种子"（缺省不传 ⇒ 本行为零输出，逐字节不变）。
    if (config.seatPairs === true) {
      const seedText = config.seeds !== undefined
        ? `seeds=${config.seeds[0]}..${config.seeds[config.seeds.length - 1]}（${config.seeds.length} 个显式 seed）`
        : `seedBase=${config.seedBase} … ${config.seedBase + config.games / 2 - 1}`
      console.log(
        `[seatPairs] 座次成对：games=${config.games} = 总局数 ⇒ ${config.games / 2} 个 seed`
        + `（${seedText}），每 seed 跑 side0/side1 各一局`,
      )
    }
    const summary = await runPlanBatch({
      plan,
      portfolio,
      ...(planFilePath !== undefined ? { planFilePath } : {}),
      opponent,
      opponentDeckCode: oppDeckCode,
      ...buildPlanBatchEvolutionFlags(config),
      games: config.games,
      seedBase: config.seedBase,
      ...(config.seeds !== undefined ? { seeds: config.seeds } : {}),
      ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
      alternateFirstPlayer: config.alternateFirstPlayer,
      // 缺省不传（`seatPairs` 缺省 ⇒ 产物与旧版逐字节一致）
      ...(config.seatPairs !== undefined ? { seatPairs: config.seatPairs } : {}),
      outDir: config.outDir,
      concurrency: config.concurrency,
      gameVersion,
      nnClient,
      ...(config.traceSignatures !== undefined ? { traceSignatures: config.traceSignatures } : {}),
      ...(config.searchGate !== undefined ? { searchGate: config.searchGate } : {}),
      ...(config.spendGate !== undefined ? { spendGate: config.spendGate } : {}),
      ...(config.turnSolver !== undefined ? { turnSolver: config.turnSolver } : {}),
      // EM 归档通道（缺省不传 ⇒ 产物与旧版逐字节一致）
      ...(config.emChannel !== undefined ? { emChannel: config.emChannel } : {}),
      ...(config.captureActionRpcStates !== undefined ? { captureActionRpcStates: config.captureActionRpcStates } : {}),
      ...(config.captureBoundarySnapshots !== undefined ? { captureBoundarySnapshots: config.captureBoundarySnapshots } : {}),
      onGameDone: (line) => console.log(line),
    })
    console.log(
      `\ndone: ${summary.wins}W/${summary.losses}L/${summary.draws}D ` +
      `winRate=${(summary.winRate * 100).toFixed(1)}% avgRounds=${summary.avgRounds.toFixed(1)} ` +
      `avgCoverage=${(summary.avgCoverage * 100).toFixed(1)}% fallbackRate=${(summary.fallbackRate * 100).toFixed(1)}%`,
    )
    // 增量读数回显（仅 seatPairs；缺省无输出 ⇒ 旧日志逐字不变）
    if (summary.perSeat !== undefined) {
      const fmt = (r: PlanBatchSeatRecord): string => `${r.wins}W/${r.losses}L/${r.draws}D (n=${r.games})`
      console.log(
        `[seatPairs] perSeat: side0=${fmt(summary.perSeat.side0)} side1=${fmt(summary.perSeat.side1)}`,
      )
    }
  } finally {
    await nnClient?.close()
  }
}

// H1/H2/H3/F9：config 与 argv 的问题一律 fail-fast（exit 1）并给可读文案；
// 三类前缀区分：runtime/version 报错走同一通道，config 校验已在 main 内 throw。
const entryArg = process.argv[1]
const entryUrl = fileURLToPath(import.meta.url)
const isEntryPoint = entryArg !== undefined
  && (entryArg === entryUrl
    || resolve(entryArg).toLowerCase() === resolve(entryUrl).toLowerCase())
if (isEntryPoint) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:batch] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
