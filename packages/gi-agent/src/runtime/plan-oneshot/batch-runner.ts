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
 * one-shot 计划批量对局核心（可复用；CLI 在 cli/run-plan-batch.ts）。
 *
 * 每局落盘 game-NNNN/plan_trace.json（主计划）+ game_state_log.json（双方均为
 * 计划时对手的 trace 记为 plan_trace.side1.json）；run 根目录归档计划文件并写
 * summary.json（主计划统计）与 summary.side1.json（对手计划统计，存在时）。
 * 并发经工作池实现；逐局 (seed, planSide) 由 `expandBatchGameSlots` 展开
 * （缺省 seed = seedBase + i；见该函数与 `seatPairs`）。
 *
 * alternateFirstPlayer：引擎先手固定为玩家 0（stepRound 只递增回合数，
 * currentTurn 只在 switchTurn 翻转）。开启后奇数局交换两侧执舵位，
 * 消除"主计划永远先手"的系统性偏差；每局实际执舵侧记录在 perGame.planSide，
 * trace 文件内部的 side 字段始终是实际执舵侧。
 *
 * seatPairs（2026-10-10，fix④；动因见 output/l1-integration-battles-20261010/
 * OBSERVATIONS.md §4.2）：`alternateFirstPlayer` 下 planSide 是 seed 的确定性函数
 * （seed 奇偶 ⇒ 座次），**座次效应与种子效应完全混淆**，"同种子跨座次对"在设计上
 * 不存在，无法做座次控制的对照分析。`seatPairs: true` 后**每个 seed 跑两局**
 * （planSide 0 / 1 各一次），`games` 的语义改为**总局数**（= 2 × seed 数 ⇒ 必须为偶数，
 * seed 梯 = seedBase + 0 … seedBase + games/2 − 1）。单局内容只由 (seed, planSide)
 * 决定（局号只进产物目录名与 NN 会话名）⇒ **同一 (seed, side) 组合在新旧模式下产出
 * 同一条对局**（逐字节复现，见 batch-runner-seatpairs.test.ts 与 fix4 真机抽查）。
 * 缺省不传 = 逐字节不变（旧 config / 旧产物不受任何影响）。
 */

import { reserveV3Output } from "./v3-output.js"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CURRENT_VERSION, deriveGameSeeds, type DeckConfig, type GameData, type GameSeedDerivation, type PlayerIO, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../../sandbox/runner.js"
import type { SearchGateConfig } from "./search-gate.js"
import type { SpendGateConfig } from "./spend-gate.js"
import { parseTurnSolverOptions, type TurnSolverOptions } from "./evolution/turn-solver-config.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { RandomPlayerIO } from "../io/random-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { cardCountMapOf } from "./fields.js"
import { validateGamePlan, normalizePlanNumericFields } from "./validate.js"
import { chanceCoverageIssues, planChancePathOf } from "./chance-node.js"
import { routeSingle, type PortfolioRouting, type ResolvedPortfolio } from "./portfolio.js"
import type { AnyGamePlanV1V2 } from "./game-plan-v2.js"
import type { PlanDecisionMethodCounts, PlanTraceFile, PlanTraceSeedPoolTag } from "./trace.js"
import type { NnServiceClient } from "../nn-bridge/nn-service-client.js"
import { NnPlayerIO } from "../nn-bridge/nn-player-io.js"
import { parseGameVersion } from "./version.js"

export interface PlanBatchConfig {
  evolutionV3?: boolean
  opponentEvolutionV3?: boolean
  /** side 0 执舵的计划（alternateFirstPlayer 开启时奇数局执舵 side 1）；portfolio 模式下 = general 计划 */
  plan: AnyGamePlanV1V2
  /**
   * 两层组合模式（General+Single portfolio，D1=A）：设置后 plan 字段 =
   * portfolio.general；run 级路由一次——对手 deckCode 命中 singles → 组合链
   * （Single 前置），未命中 → General-only；trace meta 记 routing 与 portfolioId
   */
  portfolio?: ResolvedPortfolio
  /**
   * 主计划文件路径（CLI 载入的 config.planFile）。用于把主计划的旁档随计划归档：
   * `<planFile>.anchor-assertions.json` → `plan.side0.anchor-assertions.json`、
   * `<planFile>.anchor.prompt.txt` → `plan.side0.anchor.prompt.txt`（P11）、
   * `<planFile>.anchor.transcript.jsonl` → `plan.side0.anchor.transcript.jsonl`（P11）、
   * `<planFile>.alternates.json` → `plan.side0.alternates.json`（存在才拷，缺失静默跳过）。
   * portfolio 模式无单文件主计划，不设置。
   */
  planFilePath?: string
  /**
   * 对局数据版本（缺省 CURRENT_VERSION）。调用方（CLI 层）把
   * config.gameVersion ?? plan/portfolio 声明的版本 ?? CURRENT_VERSION 的
   * 解析结果写入本字段；它同时驱动开局 versionBehavior（机制行为与数据同版本）、
   * state log 的 gv 标签与 trace/summary 的 gameVersion 记录。
   * opponent.type === "nn" 时由 CLI 锁定 "v6.3.0"（NN 词表边界）。
   */
  gameVersion?: Version
  opponent:
    | { type: "baseline" }
    | { type: "mirror" }
    | { type: "plan"; plan: AnyGamePlanV1V2; portfolio?: ResolvedPortfolio }
    | { type: "random" }
    | { type: "nn" }
  opponentDeckCode: string
  games: number
  /**
   * 种子梯的起点：逐局 `seed = seedBase + i` 只是 **raw seed**（局身份），
   * 真正的引擎种子经 `deriveGameSeeds(raw seed)` 按域派生并写进 trace/summary。
   * `seedBase` 本身可以是任意安全整数，不必落在引擎合法区间内。
   */
  seedBase: number
  /**
   * 显式 raw seed 清单（可选；与 seedBase 梯二选一语义）：给出时局号 i 的 raw seed =
   * `seeds[i]`；`seatPairs` 时每个 seed 两局（i ⇒ `seeds[⌊i/2⌋]`）。`games` 必须等于
   * `seeds.length`（seatPairs 时为 2 ×）。`seedBase` 仅作旧字段保留，不参与展开。
   * 种子池（`seedPool`）启用时由编排器从 E_r/V_r 的显式清单分配。
   */
  seeds?: readonly number[]
  /**
   * 种子池标签（可选；只写 trace/summary，不改对局内容）。`deriveVersion` 与池配置一致，
   * `frozenAt` 是池冻结时点。旧批不传 = 产物不落该键（逐字节不变）。
   */
  seedPool?: PlanTraceSeedPoolTag
  outDir: string
  /**
   * 路线 A（门控搜索）P0（2026-09-30，设计文档 `docs/plans/2026-09-30-route-a-gated-search.md`）：
   * 高风险决策点调引擎精确 ISMCTS 并让搜索结果接管。**缺省不传 = 完全关闭**（trace 逐字节不变）。
   * 只装配到**主计划侧**（side 由 planSide 决定）的 PlanPlayerIO；plan 型对手侧不接
   * （对照实验里对手面必须保持不变）。
   */
  searchGate?: SearchGateConfig
  /**
   * 剩余回合资源规划器（spend-planner）P2（2026-10-03，设计文档
   * `docs/plans/2026-10-03-spend-planner.md` §7）：只在"树/兜底选了零值收尾动作而本拍另有
   * 正值可付动作"的窄决策点上接管该拍花费。**缺省不传 = 完全关闭**（trace 逐字节不变）。
   * 只装配到**主计划侧**（与 `searchGate` 同口径：对照实验里对手面必须保持不变）。
   */
  spendGate?: SpendGateConfig
  turnSolver?: TurnSolverOptions
  /** Opt-in relaxed public-view immediate dice-producer guard (main side only, default false). */
  relaxedDiceGuard?: boolean
  /** 奇数局交换两侧执舵位，消除先手偏差（默认 false，与旧数据可比） */
  alternateFirstPlayer?: boolean
  /**
   * 座次成对（seat pairs，2026-10-10 fix④）：开启后**每个 seed 跑两局**
   * （planSide 0 / 1 各一次），`games` 的语义改为**总局数** = 2 × seed 数
   * （⇒ 必须为偶数，seed 梯 = seedBase + 0 … seedBase + games/2 − 1）。
   *
   * 展开式（单一来源 = `expandBatchGameSlots`）：局号 i ⇒ seed = seedBase + ⌊i/2⌋、
   * planSide = i % 2（与 `alternateFirstPlayer` 的奇偶公式同形）⇒ **须同时开
   * `alternateFirstPlayer: true`**（否则没有座次可切；CLI 的 config 校验与
   * `expandBatchGameSlots` 都 fail-fast，不静默退化）。
   *
   * 单局内容只由 (seed, planSide) 决定 ⇒ 同一组合在新旧模式下是**同一条对局**
   * （逐字节复现）。逐座次读数落 summary 的增量键 `seatPairs` / `perSeat`。
   * **缺省不传 = 逐字节不变**（config 校验、产物键、对局内容全不受影响）。
   */
  seatPairs?: boolean
  /** 并发对局数（默认 1；引擎对局为内存计算，4 并发实测安全） */
  concurrency?: number
  /**
   * opponent.type === "nn" 时必传：外部 NN policy 服务客户端（闭源
   * clean_genius_AI checkpoint，仅支持 v6.3.0 词表；调用方负责用
   * getData("v6.3.0") 开局并提供 v6.3 合法牌表）。
   * 生命周期由调用方管理（CLI 启动/关闭），batch 内每局建/析服务端会话。
   */
  nnClient?: NnServiceClient
  onGameDone?: (line: string) => void
  /**
   * trace 签名模式（默认 "full"，逐字节不变）：lean = plan_trace.json /
   * plan_trace.side1.json 条目不内嵌整份 stateSignature（改 16 hex 短哈希指针，
   * trace.ts sigHashOf），单局 trace 从 ~0.7MB 降到 <30KB；消费侧经
   * sig-backfill.ts 从同局 game_state_log.json 反查回填（organize-export / reflect
   * / eval 均已适配）。锦标赛编排层显式 opt-in（impl-spec-1 件 1）。
   */
  traceSignatures?: "full" | "lean"
  /**
   * EM 归档通道（late-play P0 基建）：**缺省关**（产物逐字节不变）。开启后
   * `SandboxRunner.runOne` 只读 tee 0 号侧的 `PlayerIO.notify`，把 `ExposedMutation`
   * 流按暂停点切段写进 `game_state_log.json` 的并列字段 `x`（+ 顶层 `xs`：schema 版本 /
   * 通道 store / 逐 case 计数）。纯观察、不改决策路径——同 seed 同计划的 `summary.json`
   * 必须逐值一致。口径见 `packages/gi-agent/src/sandbox/em-channel.ts`。
   */
  emChannel?: boolean
  /**
   * F1 日志方案 E（F1-LOG-DECISION，**缺省关**）：开启后每局额外落盘一份
   * `game_action_state_log.json`（`search-behavior-action-rpc-states/1`）——在转发每个
   * action RPC 前记录的**权威** `game.state`，供 search-behavior loader 精确对齐 reroll
   * 边界（旧 `game_state_log.json` 的暂停发生在回合初始化之前，不含该状态）。
   *
   * 纪律：不调用 notify/pause、不产生 mutation/随机数/规则求值、不改变 latestState、
   * 动作序列或旧 `game_state_log.json`（逐字节不变）。关闭时不包装 IO、不创建该文件，
   * 返回形状与旧产物逐字节一致；开启时只允许墙钟耗时与新增 sidecar 不同。
   */
  captureActionRpcStates?: boolean
  /**
   * 回合边界快照 sidecar（`plan_boundary_snapshots.json`，**缺省关**）：开启后在每局落盘
   * `plan_boundary_snapshots.json`（及对手侧 `plan_boundary_snapshots.side1.json`），记录
   * `round-end` / `round-action-start` 的玩家视角状态签名、运行期只读状态与 V2 意图快照。
   * 仅作只读观察通道；关闭时产物与既有 run 逐字节一致。
   */
  captureBoundarySnapshots?: boolean
}

/** summary `perGame` 的逐局行（字段口径见各键注释） */
export interface PlanBatchGameRow {
  gameDir: string
  seed: number
  /** 本局该计划实际执舵侧（交替开启时奇数局为 1） */
  planSide: 0 | 1
  winner: 0 | 1 | null
  rounds: number
  coverage: number
  ruleMatched: number
  fallback: number
  total: number
  /** P1-4 增量可选键：本局被剔除出 coverage 分母/fallback 数的引擎代选点数（仅 > 0 时落键） */
  selectCard?: number
  /**
   * 双口径批（2026-10-26）增量可选键：本局 `trace.summary.choiceCoverage`（分母 =
   * total − selectCard − noDecisionSpace；无定义时为 null）。旧 trace 无该键 ⇒ 本行不落键，
   * 消费侧按"该局不参与 avgChoiceCoverage"处理（不推断）。
   */
  choiceCoverage?: number | null
  /** 双口径批增量可选键：本局无选择空间点数（= `decisionCounts.noDecisionSpace`，仅 > 0 时落键） */
  noDecisionSpace?: number
  /**
   * 种子派生契约版本与本局完整派生清单（增量可选键；旧 trace 无该键 ⇒ 本行不落键）。
   * 据此可逐局核对 dice / 两副牌 shuffle / search / policy 的实际取值，并确认
   * 整批产物用的是同一 `deriveVersion`。
   */
  deriveVersion?: number
  derivedSeeds?: GameSeedDerivation
  /** 种子池标签（增量可选键；与 trace 同源，旧产物不落键） */
  seedPool?: PlanTraceSeedPoolTag
}

/** 单座次胜负分桶（`perSeat` 的桶值；口径见 `PlanBatchSummary.perSeat`） */
export interface PlanBatchSeatRecord {
  /** 该座次的对局数（`seatPairs` 下恒 = seed 数） */
  games: number
  /** 胜 = `winner === planSide` */
  wins: number
  /** 负 = `winner !== null && winner !== planSide` */
  losses: number
  /** 平 = `winner === null` */
  draws: number
}

/** `perSeat` 读数（**增量可选键**，仅 `seatPairs` 时落键） */
export interface PlanBatchSeatReading {
  side0: PlanBatchSeatRecord
  side1: PlanBatchSeatRecord
}

export interface PlanBatchSummary {
  planId: string
  /** 对局数据版本（与每局 state log 的 gv、plan_trace.gameVersion 一致） */
  gameVersion: Version
  games: number
  seedBase: number
  /**
   * 种子派生契约版本（增量可选键；旧产物无此键 ⇒ 读侧视为未记录）。
   * 与每局 trace/perGame 的 `deriveVersion` 同源；同批恒为同一值。
   * 版本变化 = 开局边界变化：同 raw seed 的骰流与牌序不再与旧批一致。
   */
  deriveVersion?: number
  /** 本批显式 raw seed 清单（增量可选键；仅 config.seeds 给出时落键） */
  seeds?: number[]
  /** 本批种子池标签（增量可选键；仅 config.seedPool 给出时落键） */
  seedPool?: PlanTraceSeedPoolTag
  alternateFirstPlayer: boolean
  /**
   * 座次成对模式（**增量可选键**，仅 `config.seatPairs === true` 时落 `true`；
   * 旧产物无此键 ⇒ 读侧 n/a，缺省语义 = 每 seed 一局、planSide 由 seed 奇偶决定）。
   * 开启时 `games` = 总局数 = 2 × seed 数，`perGame` 里每个 seed 出现两次
   * （side0 / side1 各一次，逐字节可比同一 (seed, side) 的旧产物）。
   *
   * **读数口径**：`wins/losses/draws/winRate/avgRounds/avgCoverage/fallbackRate` 的分母
   * 仍是 `games` = 总局数（每 seed 贡献两局）⇒ ① 同 `games` 的 seatPairs 臂与缺省臂
   * **覆盖的 seed 数不同**（seatPairs 只有 `games/2` 个 seed，seed 梯取前半段）⇒ 两者不可
   * 直接比值；② 座次效应的同种子对照请读 `perGame` 的 (seed, planSide) 对 / `perSeat`。
   */
  seatPairs?: true
  wins: number
  losses: number
  draws: number
  /**
   * 逐座次胜负读数（**增量可选键**，仅 `seatPairs` 时落键；旧产物无此键 ⇒ 读侧 n/a）。
   * 口径 = `perGame` 按 planSide 分桶（胜 = `winner === planSide`、`winner === null`
   * 记 draws），两侧 `games` 之和 = 本 summary 的总局数。座次效应的**同种子对照**
   * 仍须读 `perGame` 的 (seed, planSide) 对（`perSeat` 是纯聚合读数）。
   */
  perSeat?: PlanBatchSeatReading
  winRate: number
  avgRounds: number
  /**
   * 逐局 `trace.summary.coverage` 的均值（口径随 trace 侧 P1-4：分母 = 总条目 − selectCard）。
   * 旧产物（无 selectCard 键）⇒ 分母就是全部条目，数值与旧版一致。
   */
  avgCoverage: number
  /**
   * 逐局 `trace.summary.choiceCoverage` 的均值（双口径批，2026-10-26；**首选覆盖率读数**）。
   * 口径与 trace 侧一致：分母 = total − selectCard − noDecisionSpace（新产物）。
   *
   * **落键与分母纪律**：只统计 `choiceCoverage` 为 number 的局（`null` = 该局无定义，
   * 旧 trace 无该键 = 未识别）⇒ 混合新旧产物时均值只覆盖新产物局，`choiceCoverageGames`
   * 给出贡献局数（可解释性）。全部局都无该键（纯旧产物）⇒ 本键**不落**（消费侧按缺失
   * 处理，仍可读 `avgCoverage`）；不做任何"用 avgCoverage 顶替"的推断。
   */
  avgChoiceCoverage?: number
  /** `avgChoiceCoverage` 的贡献局数（增量可选键；仅 avgChoiceCoverage 存在时落键） */
  choiceCoverageGames?: number
  /**
   * 双口径批：Σ 逐局无选择空间点数（= Σ `decisionCounts.noDecisionSpace`，仅 > 0 时落键）。
   * 用途 = 解释 `avgCoverage` 与 `avgChoiceCoverage` 的差值（哪些局被"强制换人"压低了旧口径）。
   */
  noDecisionSpaceDecisions?: number
  /**
   * 兜底率 = fallback / (total − selectCard)（P1-4 读数修复，2026-09-20）。
   * 分子 = 逐局 `decisionCounts.fallback`（trace 侧已剔除 selectCard 引擎代选点）；
   * 分母同步剔除 selectCard（`decisionCounts.selectCard`，旧产物缺键 ⇒ 按 0 = 旧口径
   * 恒等）。旧公式（fallback / total）混入了恒兜底的引擎代选点 ⇒ 结构性抬高兜底率。
   * 混合新旧 trace（部分局产物无 selectCard 键）时按"已知量扣减"近似，见 accumulate。
   */
  fallbackRate: number
  /**
   * selectCard 引擎代选点总数（**增量可选键**，仅 > 0 时落键；旧产物无此键 ⇒ 消费侧按 0）。
   * = Σ `trace.summary.decisionCounts.selectCard`。恒等式（同批产物）：
   * **旧口径 Σfallback = decisionCounts.fallback 之和 + selectCardDecisions**。
   */
  selectCardDecisions?: number
  /**
   * 逐方法原始计数聚合（**增量可选键**，仅非空时落键；各局 `trace.summary.perMethod` 求和）。
   * 口径与 trace 侧一致 = **逐方法原始条目数**（selectCard 桶内 fallback 照数，不剔除）
   * ⇒ 不得用它反推顶层 fallbackRate（换算见 trace.ts 的 PlanTraceSummary.perMethod 注释）。
   * 反思 Battle stats 段的 per-method 分解行读本键（cli/modules.ts 的 formatReflectPerMethodLine）。
   */
  perMethod?: Record<string, PlanDecisionMethodCounts>
  /** action-only 读数；旧 trace 无法拆分时缺省，不用混合 fallbackRate 反推 */
  actionDecisionCounts?: PlanDecisionMethodCounts
  actionFallbackRate?: number
  /** 非 action 各方法的原始计数；selectCard 的引擎代选单独保留 */
  nonActionDecisionCounts?: Record<string, PlanDecisionMethodCounts>
  perRuleHits: Record<string, number>
  perRuleThenMiss: Record<string, number>
  /** perRuleThenMiss 的 availability 子集（2026-09-13 thenMiss 二分；口径见 docs/oracle-free-harness-metrics.md §3.2/§3.3） */
  perRuleThenMissAvailability: Record<string, number>
  /** perRuleThenMiss 的 preview-filtered 子集（2026-09-13 thenMiss 三分；旧产物缺字段 → 按 0） */
  perRuleThenMissPreviewFiltered: Record<string, number>
  /**
   * perRuleThenMiss 的 **disabled 子集聚合**（P1-5，2026-09-20；与 perRuleThenMissAvailability
   * 同一聚合路径——逐局 `trace.summary.perRuleThenMissDisabled` 求和）。
   *
   * **红线**：disabled 嵌套在 availability 内（trace 侧落键纪律）⇒ 既有换算
   * `constraint = perRuleThenMiss − perRuleThenMissAvailability − perRuleThenMissPreviewFiltered`
   * 逐字节不变；本键**只作细分展示**（本侧被控 ⇒ 主动技能全废的可诊断时点），
   * 消费侧**不得**在 constraint 减除式里再减一次。旧产物缺该字段 → 按 0（= `{}`）。
   * 落键纪律：`finalizeSummary` 恒落本键（与两个既有子集同形）；类型标可选只为
   * 避免既有 summary 字面量构造点被迫补键。
   */
  perRuleThenMissDisabled?: Record<string, number>
  /**
   * perRuleThenMiss 的 budget 归因聚合（叠加读数，不参与 constraint 减除式）。
   * 与 trace 侧一致：仅非空时落键；旧产物或无 budget 段时缺省。
   */
  perRuleThenMissBudget?: Record<string, number>
  perGame: PlanBatchGameRow[]
}

export interface ResolveBatchVersionOptions {
  /** --force / config.force：版本来源冲突时放行（不抛错；nn 模式仍以 v6.3.0 为准） */
  force?: boolean
  /** opponent.type === "nn"：计划来源被 NN 词表边界锁 v6.3.0，冲突消息说明该限制 */
  nn?: boolean
}

export interface ResolvedBatchVersion {
  /** 最终生效的数据版本 */
  gameVersion: Version
  warnings: string[]
}

/**
 * 批量对局数据版本解析（V0 钉扎）。解析序：config ?? plan ?? CURRENT_VERSION。
 * - config 与 plan 都显式设置且不同 → 抛错（版本错配 fail-fast）；force 放行
 *   降级为 warning 并以 config 为准；plan 未声明时以 config 为准（不算错配）。
 * - NN 对手（opts.nn）：忽略 plan 声明、锁定 v6.3.0（词表边界）；config 给了
 *   别的值按错配处理，force 放行后仍强制 v6.3.0（NN 无法用其他版本词表）。
 * - portfolio 模式的 plan 来源 = 各层共同版本（portfolio.ts 校验后注入），
 *   本函数不感知 portfolio 内部结构。
 */
export function resolveBatchGameVersion(
  configGameVersion: Version | undefined,
  planGameVersion: Version | undefined,
  opts: ResolveBatchVersionOptions = {},
): ResolvedBatchVersion {
  const warnings: string[] = []
  if (opts.nn) {
    if (configGameVersion !== undefined && configGameVersion !== "v6.3.0") {
      const message = `config.gameVersion=${configGameVersion} 与 NN 对手词表锁定的 v6.3.0 不兼容（NN 只支持 v6.3.0 词表）`
      if (!opts.force) {
        throw new Error(`${message}；请将 config.gameVersion 改为 "v6.3.0"，或加 --force / config.force=true 放行`)
      }
      warnings.push(`${message}；--force 放行，实际仍强制使用 v6.3.0`)
    }
    return { gameVersion: "v6.3.0", warnings }
  }
  if (
    configGameVersion !== undefined
    && planGameVersion !== undefined
    && configGameVersion !== planGameVersion
  ) {
    const message = `config.gameVersion=${configGameVersion} 与 plan.context.gameVersion=${planGameVersion} 冲突（计划按 ${planGameVersion} 起草/校验，可能含对应版本词表）`
    if (!opts.force) {
      throw new Error(`${message}；请统一版本，或加 --force / config.force=true 以 config 为准放行`)
    }
    warnings.push(`${message}；--force 放行，实际使用 config 的 ${configGameVersion}`)
  }
  return { gameVersion: configGameVersion ?? planGameVersion ?? CURRENT_VERSION, warnings }
}

/**
 * `opponent.type` 闭集 = `runBatchImpl` 实际分派的全集（baseline / mirror / plan / random / nn）。
 * `{ "type": "baseline" }` 即"基线缺省形态"（不传对手计划时的 PolicyPlayerIO 分支）。
 */
export const BATCH_OPPONENT_TYPES = ["baseline", "mirror", "plan", "random", "nn"] as const
export type BatchOpponentType = (typeof BATCH_OPPONENT_TYPES)[number]

/** `validateBatchRuntimeConfig` 的输入面（CLI config 的原始值，未做类型收窄） */
export interface BatchRuntimeConfigFields {
  evolutionV3?: unknown
  opponentEvolutionV3?: unknown
  searchGate?: unknown
  spendGate?: unknown
  turnSolver?: unknown
  relaxedDiceGuard?: unknown
  opponent?: unknown
  games?: unknown
  seedBase?: unknown
  concurrency?: unknown
  gameVersion?: unknown
  alternateFirstPlayer?: unknown
  seatPairs?: unknown
  seeds?: unknown
  seedPool?: unknown
  opponentDeckCode?: unknown
  captureActionRpcStates?: unknown
  captureBoundarySnapshots?: unknown
  outDir?: unknown
}

export interface BatchConfigValidation {
  /** 必须 fail-fast 的问题（非空 ⇒ CLI exit 1，不跑任何对局、不建 run 目录） */
  errors: string[]
  /** 仅提示（不阻断） */
  warnings: string[]
  /** 归一化结果供调用方使用（`opponent` 缺省 → baseline；其余原样） */
  opponent: NormalizedBatchOpponent | null
}

/** 归一化后的对手声明（`plan` 分支保证 planFile 非空，供消费侧安全取用） */
export type NormalizedBatchOpponent =
  | { type: "plan"; planFile?: string; portfolio?: string }
  | { type: Exclude<BatchOpponentType, "plan"> }

/**
 * H1/H2/H3（2026-09-21）`plan:batch` config 的**运行时校验单一来源**（纯函数、无 IO）。
 *
 * 动因：此前这些字段全靠下游隐式行为——`opponent.type` 拼错会静默落到 baseline 分支
 * （`runBatchImpl` 的最后一个 else：`opponentPlan === null` 且非 nn/random ⇒ 用
 * BaselinePolicy 打满批而不报错）；`games`/`seedBase` 缺失或非数 ⇒ NaN 参与种子派生；
 * `gameVersion` 写错 ⇒ 静默按最新数据开局（版本读数与计划起草版本不再是同一份数据）。
 * 全部改为**开跑前**给出可读文案。
 *
 * 口径：
 * - `opponent` 缺省 ⇒ 归一为 `{"type":"baseline"}` + warning（"基线缺省形态"）；显式
 *   给出但 `type` 缺失/不在闭集 ⇒ error；
 * - `type === "plan"` 必须有非空字符串 `planFile`（CLI 侧；程序化调用方传的是
 *   `opponent.plan` 对象，不经本函数）；
 * - `games` 正整数；`seedBase` 整数；`concurrency`（若给）正整数；
 * - `gameVersion`（若给）必须是**字符串且过 core VERSIONS 白名单**（复用 version.ts 的
 *   `parseGameVersion`，与计划侧同一份白名单）；非法串直接拒绝，不回落最新数据；
 * - `alternateFirstPlayer`（若给）布尔；`opponentDeckCode`（若给）非空字符串；
 * - `seatPairs`（若给）布尔；`= true` 时另做**互斥前置校验**：`alternateFirstPlayer`
 *   必须为 `true`（座次由该开关驱动，否则每 seed 两局都是 side 0 ⇒ 与键语义矛盾）、
 *   `games`（当已过正整数校验）必须为偶数（= 2 × seed 数）；两条都是 error（fail-fast），
 *   与 `expandBatchGameSlots` 的运行期 preconditions 同口径（CLI 与程序化调用方一致）；
 * - `outDir` 必填非空字符串。
 */
export function validateBatchRuntimeConfig(raw: BatchRuntimeConfigFields): BatchConfigValidation {
  const errors: string[] = []
  const warnings: string[] = []
  // ── opponent ──
  let opponent: NormalizedBatchOpponent | null = null
  if (raw.opponent === undefined || raw.opponent === null) {
    warnings.push(`config.opponent 缺省：按 {"type":"baseline"} 处理（基线对手）`)
    opponent = { type: "baseline" }
  } else if (typeof raw.opponent !== "object" || Array.isArray(raw.opponent)) {
    errors.push(`config.opponent 必须是对象（如 {"type":"mirror"}），得到：${JSON.stringify(raw.opponent)}`)
  } else {
    const type = (raw.opponent as { type?: unknown }).type
    if (typeof type !== "string" || !(BATCH_OPPONENT_TYPES as readonly string[]).includes(type)) {
      errors.push(`config.opponent.type 非法："${String(type)}"；可选：${BATCH_OPPONENT_TYPES.join(" | ")}`)
    } else if (type === "plan") {
      const spec = raw.opponent as { planFile?: unknown; portfolio?: unknown }
      const planFile = spec.planFile
      const portfolio = spec.portfolio
      if (planFile !== undefined && (typeof planFile !== "string" || planFile.length === 0)) {
        errors.push(`config.opponent.planFile 必须是非空字符串，得到：${JSON.stringify(planFile)}`)
      }
      if (portfolio !== undefined && (typeof portfolio !== "string" || portfolio.length === 0)) {
        errors.push(`config.opponent.portfolio 必须是非空字符串，得到：${JSON.stringify(portfolio)}`)
      }
      const hasPlanFile = typeof planFile === "string" && planFile.length > 0
      const hasPortfolio = typeof portfolio === "string" && portfolio.length > 0
      if (hasPlanFile === hasPortfolio) {
        errors.push(`config.opponent.type="plan" 需且只需提供 planFile 或 portfolio 之一（互斥）`)
      } else {
        opponent = { type, ...(hasPlanFile ? { planFile: planFile as string } : { portfolio: portfolio as string }) }
      }
    } else {
      opponent = { type: type as Exclude<BatchOpponentType, "plan"> }
    }
  }
  // ── games / seedBase / concurrency ──
  if (typeof raw.games !== "number" || !Number.isInteger(raw.games) || raw.games < 1) {
    errors.push(`config.games 必须是正整数（≥ 1），得到：${JSON.stringify(raw.games)}`)
  }
  if (typeof raw.seedBase !== "number" || !Number.isInteger(raw.seedBase)) {
    errors.push(`config.seedBase 必须是整数（第 i 局 seed = seedBase + i），得到：${JSON.stringify(raw.seedBase)}`)
  }
  // ── seeds / seedPool（种子池显式清单；旧 config 不给 = 不启用） ──
  let seedsLength: number | null = null
  if (raw.seeds !== undefined) {
    if (!Array.isArray(raw.seeds) || raw.seeds.length === 0) {
      errors.push(`config.seeds 若给出必须是非空数组，得到：${JSON.stringify(raw.seeds)}`)
    } else if (!raw.seeds.every((seed) => typeof seed === "number" && Number.isSafeInteger(seed))) {
      errors.push(`config.seeds 的每个 raw seed 必须是安全整数，得到：${JSON.stringify(raw.seeds)}`)
    } else if (new Set(raw.seeds).size !== raw.seeds.length) {
      errors.push(`config.seeds 不能有重复 raw seed（得到 ${raw.seeds.length} 项，去重后 ${new Set(raw.seeds).size} 项）`)
    } else {
      seedsLength = raw.seeds.length
    }
  }
  if (raw.seedPool !== undefined) {
    if (raw.seeds === undefined) {
      errors.push("config.seedPool 需要同时给出 config.seeds（池标签必须绑定显式 seed 清单）")
    }
    const tag = raw.seedPool
    if (typeof tag !== "object" || tag === null || Array.isArray(tag)) {
      errors.push(`config.seedPool 必须是对象，得到：${JSON.stringify(tag)}`)
    } else {
      const t = tag as Record<string, unknown>
      if (typeof t.poolId !== "string" || t.poolId.length === 0) {
        errors.push(`config.seedPool.poolId 必须是非空字符串，得到：${JSON.stringify(t.poolId)}`)
      }
      if (t.pool !== "evidence" && t.pool !== "rating" && t.pool !== "heldout") {
        errors.push(`config.seedPool.pool 只接受 evidence|rating|heldout，得到：${JSON.stringify(t.pool)}`)
      }
      if (typeof t.deriveVersion !== "number" || !Number.isInteger(t.deriveVersion) || t.deriveVersion < 1) {
        errors.push(`config.seedPool.deriveVersion 必须是正整数，得到：${JSON.stringify(t.deriveVersion)}`)
      }
      if (typeof t.frozenAt !== "string" || t.frozenAt.length === 0 || Number.isNaN(Date.parse(t.frozenAt))) {
        errors.push(`config.seedPool.frozenAt 必须是 ISO 8601 时点，得到：${JSON.stringify(t.frozenAt)}`)
      }
    }
  }
  if (seedsLength !== null && typeof raw.games === "number" && Number.isInteger(raw.games) && raw.games >= 1) {
    const expected = raw.seatPairs === true ? 2 * seedsLength : seedsLength
    if (raw.games !== expected) {
      errors.push(
        `config.seeds 给出时 config.games 必须 = ${raw.seatPairs === true ? "2 × " : ""}seeds 数（${expected}），得到：${raw.games}`,
      )
    }
  }
  if (raw.concurrency !== undefined && (typeof raw.concurrency !== "number" || !Number.isInteger(raw.concurrency) || raw.concurrency < 1)) {
    errors.push(`config.concurrency 若给出必须是正整数（≥ 1），得到：${JSON.stringify(raw.concurrency)}`)
  }
  // ── gameVersion（V0 版本钉扎：白名单外的串必须拒绝，绝不静默回落最新） ──
  if (raw.gameVersion !== undefined) {
    if (typeof raw.gameVersion !== "string") {
      errors.push(`config.gameVersion 必须是版本串（如 "v4.8.0"），得到：${JSON.stringify(raw.gameVersion)}`)
    } else {
      try {
        parseGameVersion(raw.gameVersion)
      } catch (e) {
        errors.push(`config.gameVersion 非法：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }
  // ── 其余可选项 ──
  if (raw.alternateFirstPlayer !== undefined && typeof raw.alternateFirstPlayer !== "boolean") {
    errors.push(`config.alternateFirstPlayer 必须是布尔，得到：${JSON.stringify(raw.alternateFirstPlayer)}`)
  }
  // ── seatPairs（2026-10-10 fix④：座次成对，每 seed 两局） ──
  // 展开式 = expandBatchGameSlots：局号 i ⇒ seed = seedBase + ⌊i/2⌋、planSide = i%2。
  // 两条前置条件在此 fail-fast（与运行期同口径，不静默退化）：
  //   ① 座次由 alternateFirstPlayer 驱动 ⇒ 必须为 true（否则每 seed 两局都落 side 0）；
  //   ② games = 总局数 = 2 × seed 数 ⇒ 必须为偶数（奇数会悬空出一个只跑单座次的 seed）。
  if (raw.seatPairs !== undefined && typeof raw.seatPairs !== "boolean") {
    errors.push(`config.seatPairs 必须是布尔，得到：${JSON.stringify(raw.seatPairs)}`)
  } else if (raw.seatPairs === true) {
    if (raw.alternateFirstPlayer !== true) {
      errors.push(
        `config.seatPairs = true 需要同时设 config.alternateFirstPlayer = true`
        + `（座次交替由该开关驱动；否则每个 seed 的两局都会落在 side 0，"planSide 各一次"不成立）`,
      )
    }
    if (typeof raw.games === "number" && Number.isInteger(raw.games) && raw.games >= 1 && raw.games % 2 !== 0) {
      errors.push(
        `config.seatPairs = true 时 config.games 必须是偶数（语义 = 总局数 = 2 × seed 数），得到：${raw.games}`,
      )
    }
  }
  if (raw.opponentDeckCode !== undefined && (typeof raw.opponentDeckCode !== "string" || raw.opponentDeckCode.length === 0)) {
    errors.push(`config.opponentDeckCode 若给出必须是非空字符串，得到：${JSON.stringify(raw.opponentDeckCode)}`)
  }
  if (raw.captureActionRpcStates !== undefined && typeof raw.captureActionRpcStates !== "boolean") {
    errors.push("config.captureActionRpcStates must be a boolean")
  }
  if (raw.captureBoundarySnapshots !== undefined && typeof raw.captureBoundarySnapshots !== "boolean") {
    errors.push("config.captureBoundarySnapshots must be a boolean")
  }
  if (typeof raw.outDir !== "string" || raw.outDir.length === 0) {
    errors.push(`config.outDir 必填且为非空字符串（run 目录），得到：${JSON.stringify(raw.outDir)}`)
  }
  if (raw.relaxedDiceGuard !== undefined && typeof raw.relaxedDiceGuard !== "boolean") {
    errors.push("config.relaxedDiceGuard must be a boolean")
  }
  if (raw.turnSolver !== undefined) {
    const parsed = parseTurnSolverOptions(raw.turnSolver)
    errors.push(...parsed.errors)
    if (parsed.options?.enabled && (raw.searchGate !== undefined || raw.spendGate !== undefined || raw.relaxedDiceGuard === true)) {
      errors.push("turnSolver excludes searchGate, spendGate and relaxedDiceGuard")
    }
  }
  for (const key of ["evolutionV3", "opponentEvolutionV3"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") errors.push(`config.${key} must be boolean`)
  }
  if ((raw.evolutionV3 || raw.opponentEvolutionV3) && (raw.searchGate !== undefined || raw.spendGate !== undefined || opponent?.type === "nn")) {
    errors.push("V3 comparison excludes searchGate, spendGate and NN opponents")
  }
  return { errors, warnings, opponent }
}

// ── plan:batch CLI 契约（H1/F9；纯函数，供 CLI 薄壳与单测共用） ──────────────

export const PLAN_BATCH_CLI_USAGE = "usage: pnpm run plan:batch -- <config.json> [--force] [--allow-opponent-mismatch]"

/** 合法旗标闭集（F9：未知旗标一律报错退出，不再静默忽略） */
export const PLAN_BATCH_CLI_FLAGS = ["--force", "--allow-opponent-mismatch"] as const

/** config 顶层合法键（多出来的键给 warning 列表，不阻断——旧脚本可能带注释性键） */
export const PLAN_BATCH_CONFIG_KEYS = [
  "planFile", "portfolio", "opponent", "opponentDeckCode", "games", "seedBase",
  "alternateFirstPlayer", "seatPairs", "seeds", "seedPool", "outDir", "concurrency", "nnService", "gameVersion",
  "force", "traceSignatures", "searchGate", "spendGate", "turnSolver", "relaxedDiceGuard", "emChannel",
  "captureActionRpcStates", "captureBoundarySnapshots", "evolutionV3", "opponentEvolutionV3",
] as const

export interface PlanBatchCliArgs {
  configPath: string
  force: boolean
  allowOpponentMismatch: boolean
}

/**
 * F9（2026-09-21）argv 解析（纯函数）：未知旗标 ⇒ `unknown flag: --xxx`，多余位置参数
 * ⇒ 报错，缺 config 路径 ⇒ usage。CLI 捕获后统一 `[plan:batch] <message>` + exit 1。
 */
export function parsePlanBatchArgs(argv: readonly string[]): PlanBatchCliArgs {
  // pnpm run <script> -- <args> 会带一个裸 "--"：既不是旗标也不是位置参数，过滤掉
  const args = argv.filter((a) => a !== "--")
  let configPath: string | null = null
  let force = false
  let allowOpponentMismatch = false
  for (const a of args) {
    if ((PLAN_BATCH_CLI_FLAGS as readonly string[]).includes(a)) {
      if (a === "--force") force = true
      else allowOpponentMismatch = true
      continue
    }
    if (a.startsWith("--")) throw new Error(`unknown flag: ${a}\n${PLAN_BATCH_CLI_USAGE}`)
    if (configPath !== null) throw new Error(`unexpected extra positional argument: ${a}\n${PLAN_BATCH_CLI_USAGE}`)
    configPath = a
  }
  if (configPath === null) throw new Error(PLAN_BATCH_CLI_USAGE)
  return { configPath, force, allowOpponentMismatch }
}

/** 顶层未知键列表（保持文件内出现顺序，便于对账） */
export function unknownPlanBatchConfigKeys(raw: Record<string, unknown>): string[] {
  return Object.keys(raw).filter((k) => !(PLAN_BATCH_CONFIG_KEYS as readonly string[]).includes(k))
}

/** 单局槽位：局号 → (seed, planSide)。局号同时决定产物目录名 `game-{index+1}` 与 NN 会话名 */
export interface BatchGameSlot {
  /** 局号（0 基） */
  index: number
  seed: number
  planSide: 0 | 1
}

/** `expandBatchGameSlots` 的配置面（只读这四个键，与 batch-runner 其余参数无关） */
export type BatchSlotConfig = Pick<
  PlanBatchConfig,
  "games" | "seedBase" | "alternateFirstPlayer" | "seatPairs" | "seeds"
>

/**
 * 逐局 (seed, planSide) 展开（**纯函数，无 IO / 无引擎**；批次内唯一的座位分派来源）。
 *
 * ① 缺省（`seatPairs !== true`）——与历史行为**逐字节一致**：
 *    `seed = seedBase + i`、`planSide = alternateFirstPlayer === true && i % 2 === 1 ? 1 : 0`
 *    （i = 局号 0 基）。
 * ② `seatPairs === true`（2026-10-10 fix④）——每个 seed 两局、座次各一次：
 *    `seed = seedBase + ⌊i/2⌋`、`planSide = i % 2`。`games` = **总局数** = 2 × seed 数
 *    ⇒ seed 梯 = seedBase + 0 … seedBase + games/2 − 1。
 *    座次公式与 ① 的奇偶式同形，故 `(seed, side)` 的字面对（`i=2s` → side0、`i=2s+1` → side1）
 *    在两模式中由同一表达式给出 ⇒ 单局内容可逐字节复现。
 *
 * 运行期先决条件（与 `validateBatchRuntimeConfig` 的 config 校验同口径；CLI 已在开跑前
 * 拦下，程序化调用方在此 fail-fast，**不静默退化**）：
 * - `alternateFirstPlayer === true`（座次交替由该开关驱动）；
 * - `games` 为正偶数。
 */
export function expandBatchGameSlots(config: BatchSlotConfig): BatchGameSlot[] {
  const { games, seedBase, alternateFirstPlayer, seatPairs, seeds } = config
  // ③ 显式 raw seed 清单（种子池）：seedBase 不参与；games 必须与清单长度匹配。
  if (seeds !== undefined) {
    if (!Array.isArray(seeds) || seeds.length === 0) {
      throw new Error("config.seeds 给出时必须是非空数组")
    }
    if (!seeds.every((seed) => Number.isSafeInteger(seed))) {
      throw new Error("config.seeds 的每个 raw seed 必须是安全整数")
    }
    if (new Set(seeds).size !== seeds.length) {
      throw new Error("config.seeds 不能有重复 raw seed（同一 seed 的复跑请用 seatPairs 而不是重复项）")
    }
    if (seatPairs === true) {
      if (alternateFirstPlayer !== true) {
        throw new Error("config.seatPairs = true 需要同时设 alternateFirstPlayer = true（座次交替由该开关驱动）")
      }
      if (games !== 2 * seeds.length) {
        throw new Error(
          `config.seatPairs = true 时 games 必须 = 2 × seeds 数（${2 * seeds.length}），得到：${JSON.stringify(games)}`,
        )
      }
      return Array.from({ length: games }, (_, i) => ({
        index: i,
        seed: seeds[Math.floor(i / 2)]!,
        planSide: (i % 2 === 1 ? 1 : 0) as 0 | 1,
      }))
    }
    if (games !== seeds.length) {
      throw new Error(
        `给出 config.seeds 时 games 必须 = seeds 数（${seeds.length}），得到：${JSON.stringify(games)}`,
      )
    }
    return Array.from({ length: games }, (_, i) => ({
      index: i,
      seed: seeds[i]!,
      planSide: (alternateFirstPlayer === true && i % 2 === 1 ? 1 : 0) as 0 | 1,
    }))
  }
  if (seatPairs === true) {
    if (alternateFirstPlayer !== true) {
      throw new Error(
        "config.seatPairs = true 需要同时设 alternateFirstPlayer = true"
        + "（座次交替由该开关驱动；否则每个 seed 的两局都会落在 side 0）",
      )
    }
    if (!Number.isInteger(games) || games < 1 || games % 2 !== 0) {
      throw new Error(
        `config.seatPairs = true 时 games 必须是正偶数（语义 = 总局数 = 2 × seed 数），得到：${JSON.stringify(games)}`,
      )
    }
    return Array.from({ length: games }, (_, i) => ({
      index: i,
      // 每 seed 两局：i = 2s ⇒ seedBase + s（side0）、i = 2s + 1 ⇒ seedBase + s（side1）
      seed: seedBase + (i - (i % 2)) / 2,
      planSide: (i % 2 === 1 ? 1 : 0) as 0 | 1,
    }))
  }
  return Array.from({ length: games }, (_, i) => ({
    index: i,
    seed: seedBase + i,
    planSide: (alternateFirstPlayer === true && i % 2 === 1 ? 1 : 0) as 0 | 1,
  }))
}

/** B8 座位字段名（契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md） */
export const SEAT_FIELDS = ["self.side", "self.firstMoverThisRound"] as const

/**
 * 递归收集规则与意图的条件字段（包括进入、退出、转移、脚本检查点）。
 *
 * 只读条件里的字段名和右值字段引用（含 anyOf 成员），不扫 reason / 自由文本——后者提到字段名
 * 不应触发拒收。非对象/数组的垃圾输入直接忽略（本函数只做判定，不做校验）。
 */
export function whenFieldsOfPlan(plan: unknown): Set<string> {
  const found = new Set<string>()
  const visitCondition = (condition: unknown): void => {
    if (typeof condition !== "object" || condition === null) return
    const record = condition as Record<string, unknown>
    if (Array.isArray(record.anyOf)) {
      for (const member of record.anyOf) visitCondition(member)
      return
    }
    if (typeof record.field === "string") {
      found.add(record.field)
      if (typeof record.value === "string" && record.value.startsWith("$")) found.add(record.value.slice(1))
    }
  }
  const carriers = ["when", "entry_when", "condition", "success_when", "fail_when", "interrupt_when", "checkpoint"]
  const visit = (node: unknown, depth: number): void => {
    if (depth > 32 || typeof node !== "object" || node === null) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    const record = node as Record<string, unknown>
    for (const key of carriers) {
      const conditions = record[key]
      if (Array.isArray(conditions)) for (const condition of conditions) visitCondition(condition)
    }
    for (const value of Object.values(record)) visit(value, depth + 1)
  }
  visit(plan, 0)
  return found
}

/** 计划（任意层）是否引用 B8 座位字段 */
export function planReferencesSeatFields(plan: unknown): boolean {
  const fields = whenFieldsOfPlan(plan)
  return SEAT_FIELDS.some((field) => fields.has(field))
}

/**
 * B11：计划的 `chance` 段分支覆盖问题（批次边界用；纯函数、零副作用、never-throw）。
 *
 * 只跑**覆盖腿**（每个 chance 节点末尾的唯一无条件兜底、条件分支在其之前），不重复装载期
 * 的概率/闭集/叶子检查：
 * 批次拿到的计划对象已经过 `validateGamePlan`（`loadPlanWithValidation` /
 * `loadPortfolioWithValidation`），这里的职责只是**不给程序化调用方留旁路**——
 * 与 B8 的 `planReferencesSeatFields` 同一位置纪律、同一理由。
 */
export function chanceCoverageProblemsOfPlan(plan: unknown): string[] {
  if (plan === null || typeof plan !== "object") return []
  const chance = (plan as { chance?: unknown }).chance
  if (chance === undefined || chance === null) return []
  return chanceCoverageIssues(chance).map((issue) => planChancePathOf(issue.path) + ": " + issue.message)
}

/**
 * 座次成对完整性（B8 契约「批次完成后，采用座位的计划只有在每个 raw seed 都恰好具有
 * side 0 与 side 1 各一条**有效**结果时，才可进入强度采用判断」）。
 *
 * 纯函数：输入是本批的逐局结果（至少 `{ seed, planSide }`，失败局另行给出 seed）——
 * 不读盘、不推断缺失侧。三种不完整一律使该 seed 出局：
 * 1. **缺侧**：该 seed 只有一侧结果；
 * 2. **重复侧**：同一 (seed, side) 出现多次（重跑叠加 / 批配置错）；
 * 3. **失败局**：该 seed 的任一侧失败（`failures` 里的 seed 整条剔除，不用剩余单侧顶替）。
 *
 * `complete` 的判据是 **全部** seed 都成对且无失败；调用方据此阻止采用（gate/select 侧）。
 */
export interface SeatPairRowLike {
  seed: number
  planSide: 0 | 1
}

export interface SeatPairCompleteness {
  complete: boolean
  /** 本批出现过的 seed（升序） */
  seeds: number[]
  /** 成对且无失败的 seed（升序） */
  completeSeeds: number[]
  /** 缺侧：seed → 缺哪一侧 */
  missingSides: Array<{ seed: number; missing: 0 | 1 }>
  /** 重复侧：seed/side → 出现次数 */
  duplicateSides: Array<{ seed: number; side: 0 | 1; count: number }>
  /** 失败局涉及的 seed（升序） */
  failedSeeds: number[]
}

export function seatPairCompletenessOf(
  rows: readonly SeatPairRowLike[],
  opts?: { failures?: readonly number[] },
): SeatPairCompleteness {
  const bySeed = new Map<number, Map<0 | 1, number>>()
  for (const row of rows) {
    const sides = bySeed.get(row.seed) ?? new Map<0 | 1, number>()
    sides.set(row.planSide, (sides.get(row.planSide) ?? 0) + 1)
    bySeed.set(row.seed, sides)
  }
  const failedSeeds = [...new Set(opts?.failures ?? [])].sort((a, b) => a - b)
  const seeds = [...bySeed.keys()].sort((a, b) => a - b)
  const missingSides: SeatPairCompleteness["missingSides"] = []
  const duplicateSides: SeatPairCompleteness["duplicateSides"] = []
  const completeSeeds: number[] = []
  for (const seed of seeds) {
    const sides = bySeed.get(seed)!
    const count0 = sides.get(0) ?? 0
    const count1 = sides.get(1) ?? 0
    if (count0 === 0) missingSides.push({ seed, missing: 0 })
    if (count1 === 0) missingSides.push({ seed, missing: 1 })
    if (count0 > 1) duplicateSides.push({ seed, side: 0, count: count0 })
    if (count1 > 1) duplicateSides.push({ seed, side: 1, count: count1 })
    if (count0 === 1 && count1 === 1 && !failedSeeds.includes(seed)) completeSeeds.push(seed)
  }
  return {
    complete: seeds.length > 0
      && missingSides.length === 0
      && duplicateSides.length === 0
      && failedSeeds.length === 0
      && completeSeeds.length === seeds.length,
    seeds,
    completeSeeds,
    missingSides,
    duplicateSides,
    failedSeeds,
  }
}

/** 人读一行（报告/守卫文案用；纯函数） */
export function formatSeatPairCompleteness(completeness: SeatPairCompleteness): string {
  if (completeness.seeds.length === 0) return "seat-pair completeness: 本批没有可用的逐局结果"
  if (completeness.complete) return "seat-pair completeness: 全部 " + String(completeness.seeds.length) + " 个 seed 均成对（side0 + side1 各 1 条、无失败）"
  const parts: string[] = []
  if (completeness.missingSides.length > 0) {
    parts.push("缺侧 " + completeness.missingSides
      .map((entry) => "seed " + String(entry.seed) + " 缺 side" + String(entry.missing)).join("、"))
  }
  if (completeness.duplicateSides.length > 0) {
    parts.push("重复侧 " + completeness.duplicateSides
      .map((entry) => "seed " + String(entry.seed) + " side" + String(entry.side) + " ×" + String(entry.count)).join("、"))
  }
  if (completeness.failedSeeds.length > 0) {
    parts.push("失败局 seed " + completeness.failedSeeds.map((seed) => String(seed)).join("、"))
  }
  return "seat-pair completeness: 不完整（" + String(completeness.completeSeeds.length) + "/"
    + String(completeness.seeds.length) + " 成对）——" + parts.join("；")
}

export async function runPlanBatch(config: PlanBatchConfig, data?: GameData): Promise<PlanBatchSummary> {
  if ((config.evolutionV3 || config.opponentEvolutionV3) && (config.searchGate !== undefined || config.spendGate !== undefined || config.opponent.type === "nn")) {
    throw new Error("V3 comparison excludes searchGate, spendGate and NN opponents")
  }
  const gameVersion = config.gameVersion ?? CURRENT_VERSION
  const gameData = data ?? getData(gameVersion)
  const opponentPlan = config.opponent.type === "plan"
    ? config.opponent.plan
    : config.opponent.type === "mirror"
      ? config.plan
      : null
  // B8 批次边界（计划与对手全部装载后、0 局之前）：引用座位字段就必须同 seed 跨座成对。
  // 缺 seatPairs / alternateFirstPlayer 直接拒收（**不是 warning**）：否则座位与 seed 奇偶
  // 混在一起，读出来的"按座位分化的策略质量"无法与测量偏差分离。
  const seatAwarePlans: string[] = []
  if (planReferencesSeatFields(config.plan)) seatAwarePlans.push("plan")
  if (opponentPlan !== null && planReferencesSeatFields(opponentPlan)) seatAwarePlans.push("opponent")
  // ② portfolio 层（general + 每个 single）与对手 portfolio：实时装载入口不止 config.plan。
  // portfolio 模式下 config.plan = general（上面已查），此处补 singles + 对手 portfolio。
  const portfolio = (config as { portfolio?: { general?: unknown; singles?: Record<string, { plan?: unknown }> | unknown[] } }).portfolio
  if (portfolio !== undefined) {
    if (portfolio.general !== undefined && planReferencesSeatFields(portfolio.general)) seatAwarePlans.push("portfolio.general")
    const singles = portfolio.singles
    if (Array.isArray(singles)) {
      singles.forEach((single, index) => {
        if (planReferencesSeatFields((single as { plan?: unknown })?.plan ?? single)) {
          seatAwarePlans.push("portfolio.singles[" + String(index) + "]")
        }
      })
    } else if (singles !== undefined && typeof singles === "object") {
      for (const [label, single] of Object.entries(singles)) {
        if (planReferencesSeatFields((single as { plan?: unknown })?.plan ?? single)) {
          seatAwarePlans.push("portfolio.single:" + label)
        }
      }
    }
  }
  const opponentPortfolio = (config.opponent as { portfolio?: { general?: unknown; singles?: Record<string, { plan?: unknown }> | unknown[] } }).portfolio
  if (opponentPortfolio !== undefined) {
    if (opponentPortfolio.general !== undefined && planReferencesSeatFields(opponentPortfolio.general)) {
      seatAwarePlans.push("opponent.portfolio.general")
    }
    const singles = opponentPortfolio.singles
    const list: unknown[] = Array.isArray(singles)
      ? singles
      : singles !== undefined && typeof singles === "object"
        ? Object.values(singles)
        : []
    list.forEach((single, index) => {
      if (planReferencesSeatFields((single as { plan?: unknown })?.plan ?? single)) {
        seatAwarePlans.push("opponent.portfolio.singles[" + String(index) + "]")
      }
    })
  }
  if (seatAwarePlans.length > 0
    && (config.seatPairs !== true || config.alternateFirstPlayer !== true)) {
    throw new Error(
      "[plan:batch] 计划引用座位字段（" + SEAT_FIELDS.join(" / ") + "；来源：" + seatAwarePlans.join("+") + "）时"
        + "必须同时开启 seatPairs=true 与 alternateFirstPlayer=true（同 seed 跨座成对）；"
        + "当前 seatPairs=" + String(config.seatPairs) + " alternateFirstPlayer=" + String(config.alternateFirstPlayer)
        + "。契约见 docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md",
    )
  }
  // B11 批次边界（与座位检查同一位置：计划与对手全部装载后、0 局之前）：chance 段的分支
  // 覆盖不合法 ⇒ 直接拒收，不跑第一局。合法计划（末尾唯一无条件兜底）逐字节不受影响；
  // 无 `chance` 段的计划根本不进这条腿。
  const chanceProblems: string[] = []
  const collectChanceProblems = (source: string, plan: unknown): void => {
    for (const problem of chanceCoverageProblemsOfPlan(plan)) chanceProblems.push(source + " → " + problem)
  }
  collectChanceProblems("plan", config.plan)
  if (opponentPlan !== null) collectChanceProblems("opponent", opponentPlan)
  if (portfolio !== undefined) {
    if (portfolio.general !== undefined) collectChanceProblems("portfolio.general", portfolio.general)
    const singles = portfolio.singles
    if (Array.isArray(singles)) {
      singles.forEach((single, index) => {
        collectChanceProblems("portfolio.singles[" + String(index) + "]", (single as { plan?: unknown })?.plan ?? single)
      })
    } else if (singles !== undefined && typeof singles === "object") {
      for (const [label, single] of Object.entries(singles)) {
        collectChanceProblems("portfolio.singles[" + label + "]", (single as { plan?: unknown })?.plan ?? single)
      }
    }
  }
  if (opponentPortfolio !== undefined) {
    if (opponentPortfolio.general !== undefined) {
      collectChanceProblems("opponent.portfolio.general", opponentPortfolio.general)
    }
    const singles = opponentPortfolio.singles
    const list: unknown[] = Array.isArray(singles)
      ? singles
      : singles !== undefined && typeof singles === "object"
        ? Object.values(singles)
        : []
    list.forEach((single, index) => {
      collectChanceProblems("opponent.portfolio.singles[" + String(index) + "]", (single as { plan?: unknown })?.plan ?? single)
    })
  }
  if (chanceProblems.length > 0) {
    throw new Error(
      "[plan:batch] 计划的 chance 段不满足分支覆盖契约（0 局之前拒收）：\n"
        + chanceProblems.map((problem) => "  " + problem).join("\n")
        + "\n  契约：每个 chance 节点必须在末尾有唯一、无条件的兜底分支，条件分支全部在它之前"
        + "（docs/chance-branching.md「分支覆盖」）",
    )
  }
  return runBatchImpl(config, opponentPlan, gameData, gameVersion)
}

function decodeDeckOf(plan: AnyGamePlanV1V2): DeckConfig {
  return DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode) as DeckConfig
}

/** 加载计划文件：数值规范化 + 完整校验（含对手牌表语义检查），不合法则抛错。
 * 计划声明 context.gameVersion 时用该版本数据做存在性校验（V1：旧版本没有的
 * 角色/卡 → 校验失败）；版本串非法（不在 VERSIONS）→ 抛错列出可用版本。 */
export async function loadPlanWithValidation(path: string): Promise<AnyGamePlanV1V2> {
  // V1/V2 同通道：判别键 = version 字段；normalize 保型（P1 起对 intents 做增量规范化）
  const plan = normalizePlanNumericFields(JSON.parse(await readFile(path, "utf-8")) as AnyGamePlanV1V2)
  const deck = decodeDeckOf(plan)
  const opp = plan.context.opponent
  const opponentDeck = opp.kind === "mirror" ? deck
    : opp.kind === "known_deck"
      ? (DEFAULT_ASSETS_MANAGER.decode(opp.deckCode) as DeckConfig)
      : undefined
  const declaredVersion = parseGameVersion(plan.context.gameVersion)
  const data = declaredVersion === undefined ? undefined : getData(declaredVersion)
  const validation = validateGamePlan(plan, {
    deck,
    opponentDeck,
    ...(data !== undefined ? { data } : {}),
  })
  if (!validation.ok) {
    const detail = validation.issues.map((i) => `  ${i.path}: ${i.message}`).join("\n")
    throw new Error(`plan ${path} is INVALID:\n${detail}`)
  }
  // P2-4 收尾：salvage 产物（turn_cap_draft 兜底落盘，非模型定稿）被消费时给一行
  // 提示——不阻断（兜底产物可以批跑），但让"这是什么"在日志里可见。口径见
  // docs/oracle-free-harness-metrics.md §7.1（planWritten/salvage）。
  if ((plan as { sampling?: { salvage?: boolean } }).sampling?.salvage === true) {
    console.error(`⚠️ ${path}: sampling.salvage=true —— 该计划是 turn_cap_draft 兜底落盘产物（非模型定稿），消费其读数时请注意口径`)
  }
  return plan
}

/** 推导对手牌表分享码：显式 > mirror/known_deck；unknown_deck 必须显式给出 */
export function resolveOpponentDeckCode(plan: AnyGamePlanV1V2, explicit?: string): string {
  if (explicit) return explicit
  const opp = plan.context.opponent
  if (opp.kind === "mirror") return plan.context.deckCode
  if (opp.kind === "known_deck") return opp.deckCode
  throw new Error("opponent.kind = unknown_deck 时必须显式提供 opponentDeckCode")
}

/**
 * 起草-执行对手一致性断言：known_deck/mirror 计划的威胁模型与防御包都按
 * plan.context.opponent 的牌表起草，批跑对手牌表若与起草假设不一致，
 * 这部分规则整体错配（round23 两侧计划均按雷鹤起草、实际打红牛镜像，防守包全失效）。
 * 默认 fail-fast；legacy 复现用 --allow-opponent-mismatch 跳过。
 */
export function assertOpponentAlignment(plan: AnyGamePlanV1V2, actualOppDeckCode: string): void {
  const opp = plan.context.opponent
  if (opp.kind === "unknown_deck") return
  const assumed = opp.kind === "mirror" ? plan.context.deckCode : opp.deckCode
  if (assumed !== actualOppDeckCode) {
    throw new Error(
      `对手错位：计划按 ${opp.kind}（${assumed}）起草，但批跑对手牌表是 ${actualOppDeckCode}。`
      + `请以与执行一致的对手重新起草，或在 legacy 复现时加 --allow-opponent-mismatch`,
    )
  }
}

/** 单计划跨局聚合（主计划与对手计划各一份） */
interface SideAccumulator {
  wins: number
  losses: number
  draws: number
  roundsSum: number
  coverageSum: number
  /** 双口径批：Σ 逐局 choiceCoverage（只累加非 null 的局）与其贡献局数 */
  choiceCoverageSum: number
  choiceCoverageGames: number
  /** 双口径批：Σ 逐局无选择空间点数 */
  noDecisionSpace: number
  ruleMatched: number
  fallback: number
  total: number
  /** P1-4：Σ selectCard 引擎代选点（旧 trace 无该键 ⇒ 不增 = 旧口径） */
  selectCard: number
  /** P1-4：逐方法原始计数聚合（各局 trace.summary.perMethod 求和） */
  perMethod: Record<string, PlanDecisionMethodCounts>
  actionDecisionCounts: PlanDecisionMethodCounts
  actionStatsKnown: boolean
  nonActionDecisionCounts: Record<string, PlanDecisionMethodCounts>
  nonActionStatsKnown: boolean
  perRuleHits: Record<string, number>
  perRuleThenMiss: Record<string, number>
  perRuleThenMissAvailability: Record<string, number>
  perRuleThenMissPreviewFiltered: Record<string, number>
  /** P1-5：disabled 子集聚合（availability 的嵌套子读；只作细分展示，不进 constraint） */
  perRuleThenMissDisabled: Record<string, number>
  /** budget 归因子读；只作叠加展示，不进 constraint */
  perRuleThenMissBudget: Record<string, number>
  /** 本批 trace 记录的种子派生版本（旧 trace 无该键 ⇒ undefined） */
  deriveVersion: number | undefined
  perGame: PlanBatchSummary["perGame"]
}

function newAccumulator(): SideAccumulator {
  return {
    wins: 0, losses: 0, draws: 0, roundsSum: 0, coverageSum: 0,
    choiceCoverageSum: 0, choiceCoverageGames: 0, noDecisionSpace: 0,
    ruleMatched: 0, fallback: 0, total: 0, selectCard: 0, perMethod: {},
    actionDecisionCounts: { total: 0, ruleMatched: 0, fallback: 0 }, actionStatsKnown: false,
    nonActionDecisionCounts: {}, nonActionStatsKnown: false,
    perRuleHits: {}, perRuleThenMiss: {}, perRuleThenMissAvailability: {}, perRuleThenMissPreviewFiltered: {}, perRuleThenMissDisabled: {}, perRuleThenMissBudget: {}, deriveVersion: undefined, perGame: [],
  }
}

function accumulate(acc: SideAccumulator, trace: PlanTraceFile, gameDir: string, seed: number, planSide: 0 | 1, winner: 0 | 1 | null): void {
  if (winner === planSide) acc.wins++
  else if (winner === null) acc.draws++
  else acc.losses++
  // 种子派生版本：本批取首条记录值；混合新旧 trace 时旧局无键、不参与断言
  if (acc.deriveVersion === undefined && trace.deriveVersion !== undefined) {
    acc.deriveVersion = trace.deriveVersion
  }
  acc.roundsSum += trace.summary.rounds
  acc.coverageSum += trace.summary.coverage
  // 双口径批：每局 choiceCoverage 取真值（null = 该局无定义；旧 trace 缺键 = 未识别，两者都不进均值）
  const choiceCoverage = trace.summary.choiceCoverage
  if (typeof choiceCoverage === "number") {
    acc.choiceCoverageSum += choiceCoverage
    acc.choiceCoverageGames++
  }
  const noDecisionSpace = trace.summary.decisionCounts.noDecisionSpace ?? 0
  acc.noDecisionSpace += noDecisionSpace
  acc.ruleMatched += trace.summary.decisionCounts.ruleMatched
  acc.fallback += trace.summary.decisionCounts.fallback
  acc.total += trace.summary.decisionCounts.total
  // P1-4：引擎代选点数（旧 trace 无该键 ⇒ 0 = 旧口径恒等）
  const selectCard = trace.summary.decisionCounts.selectCard ?? 0
  acc.selectCard += selectCard
  // P1-4：逐方法原始计数聚合（旧 trace 无 perMethod ⇒ 不增）
  for (const [method, bucket] of Object.entries(trace.summary.perMethod ?? {})) {
    const agg = (acc.perMethod[method] ??= { total: 0, ruleMatched: 0, fallback: 0 })
    agg.total += bucket.total
    agg.ruleMatched += bucket.ruleMatched
    agg.fallback += bucket.fallback
  }
  const addCounts = (target: PlanDecisionMethodCounts, source: PlanDecisionMethodCounts): void => {
    target.total += source.total
    target.ruleMatched += source.ruleMatched
    target.fallback += source.fallback
  }
  const actionCounts = trace.summary.actionDecisionCounts ?? trace.summary.perMethod?.action
  if (actionCounts) {
    acc.actionStatsKnown = true
    addCounts(acc.actionDecisionCounts, actionCounts)
  }
  const nonActionCounts = trace.summary.nonActionDecisionCounts
    ?? (trace.summary.perMethod
      ? Object.fromEntries(Object.entries(trace.summary.perMethod).filter(([method]) => method !== "action"))
      : undefined)
  if (nonActionCounts) {
    acc.nonActionStatsKnown = true
    for (const [method, bucket] of Object.entries(nonActionCounts)) {
      const agg = (acc.nonActionDecisionCounts[method] ??= { total: 0, ruleMatched: 0, fallback: 0 })
      addCounts(agg, bucket)
    }
  }
  for (const [k, v] of Object.entries(trace.summary.perRuleHits)) {
    acc.perRuleHits[k] = (acc.perRuleHits[k] ?? 0) + v
  }
  for (const [k, v] of Object.entries(trace.summary.perRuleThenMiss ?? {})) {
    acc.perRuleThenMiss[k] = (acc.perRuleThenMiss[k] ?? 0) + v
  }
  // thenMiss 二分：availability 子集并列累加（旧 trace 无该字段 → 不增 = 全部归 constraint 的旧口径）
  for (const [k, v] of Object.entries(trace.summary.perRuleThenMissAvailability ?? {})) {
    acc.perRuleThenMissAvailability[k] = (acc.perRuleThenMissAvailability[k] ?? 0) + v
  }
  // thenMiss 三分（2026-09-13）：preview-filtered 子集同口径并列累加（旧 trace 无该字段 → 不增）
  for (const [k, v] of Object.entries(trace.summary.perRuleThenMissPreviewFiltered ?? {})) {
    acc.perRuleThenMissPreviewFiltered[k] = (acc.perRuleThenMissPreviewFiltered[k] ?? 0) + v
  }
  // disabled 子集（P1-5）同口径并列累加；它是 availability 的嵌套子读，不参与 constraint 换算
  for (const [k, v] of Object.entries(trace.summary.perRuleThenMissDisabled ?? {})) {
    acc.perRuleThenMissDisabled[k] = (acc.perRuleThenMissDisabled[k] ?? 0) + v
  }
  // budget 归因同路径并列累加；它是叠加读数，不参与 constraint 换算。
  for (const [k, v] of Object.entries(trace.summary.perRuleThenMissBudget ?? {})) {
    acc.perRuleThenMissBudget[k] = (acc.perRuleThenMissBudget[k] ?? 0) + v
  }
  acc.perGame.push({
    gameDir,
    seed,
    planSide,
    winner,
    rounds: trace.summary.rounds,
    coverage: trace.summary.coverage,
    ruleMatched: trace.summary.decisionCounts.ruleMatched,
    fallback: trace.summary.decisionCounts.fallback,
    total: trace.summary.decisionCounts.total,
    // P1-4 增量可选键（旧形态对局不落键，JSON 逐字节兼容）
    ...(selectCard > 0 ? { selectCard } : {}),
    // 双口径批增量可选键（旧形态对局不落键，JSON 逐字节兼容）
    ...(typeof choiceCoverage === "number" || choiceCoverage === null ? { choiceCoverage } : {}),
    ...(noDecisionSpace > 0 ? { noDecisionSpace } : {}),
    // 种子派生清单（旧 trace 无该键 ⇒ 旧 perGame 行形状不变）
    ...(trace.deriveVersion !== undefined ? { deriveVersion: trace.deriveVersion } : {}),
    ...(trace.derivedSeeds !== undefined ? { derivedSeeds: trace.derivedSeeds } : {}),
    ...(trace.seedPool !== undefined ? { seedPool: trace.seedPool } : {}),
  })
}

/**
 * H6（2026-09-21）确定序规则映射：按**码位**升序（不用 localeCompare——它与宿主
 * locale 绑定，跨机器可给出不同次序，正是本修复要消除的不确定性来源）。
 */
function sortedCountRecord(source: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const key of Object.keys(source).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[key] = source[key]
  }
  return out
}

/** H6：perMethod 桶的确定序映射（同一码位序） */
function sortedPerMethod(
  source: Record<string, PlanDecisionMethodCounts>,
): Record<string, PlanDecisionMethodCounts> {
  const out: Record<string, PlanDecisionMethodCounts> = {}
  for (const key of Object.keys(source).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[key] = source[key]
  }
  return out
}

/**
 * 逐座次胜负分桶（`perSeat` 读数；口径见 `PlanBatchSummary.perSeat`）。
 * 只读 `perGame` 行的 (planSide, winner) ⇒ 与 `wins/losses/draws` 恒同源
 * （同批产物恒等式：`perSeat.side0.wins + perSeat.side1.wins === wins`，平/负同理；
 * `perSeat.side0.games + perSeat.side1.games === games`）。
 */
function perSeatOf(perGame: readonly PlanBatchGameRow[]): PlanBatchSeatReading {
  const side0: PlanBatchSeatRecord = { games: 0, wins: 0, losses: 0, draws: 0 }
  const side1: PlanBatchSeatRecord = { games: 0, wins: 0, losses: 0, draws: 0 }
  for (const g of perGame) {
    const bucket = g.planSide === 0 ? side0 : side1
    bucket.games++
    if (g.winner === null) bucket.draws++
    else if (g.winner === g.planSide) bucket.wins++
    else bucket.losses++
  }
  return { side0, side1 }
}

function finalizeSummary(
  planId: string,
  config: Pick<PlanBatchConfig, "games" | "seedBase" | "alternateFirstPlayer" | "seatPairs" | "seeds" | "seedPool">,
  acc: SideAccumulator,
  gameVersion: Version,
): PlanBatchSummary {
  const n = Math.max(1, config.games)
  // P1-4 读数修复：兜底率分母同步剔除引擎代选点（trace 侧 summary.fallback 已剔除代选点；
  // 旧产物 selectCard 恒 0 ⇒ 分母 = total = 旧公式，数值逐字节兼容）。
  // 混合新旧 trace：只有带 selectCard 键的局贡献扣减（分子/分母同源，近似但方向正确）。
  const fallbackDenominator = acc.total - acc.selectCard
  // perGame 按 gameDir 码位序（原为 localeCompare：同一 locale 假设下等价，但换 locale
  // 会给出不同次序；H6 一并改为码位序，gameDir 是零填充名 ⇒ 次序不变）。
  const perGame = [...acc.perGame].sort((a, b) => (a.gameDir < b.gameDir ? -1 : a.gameDir > b.gameDir ? 1 : 0))
  return {
    planId,
    gameVersion,
    games: config.games,
    seedBase: config.seedBase,
    // 种子派生版本（旧 trace 未记录 ⇒ 不落键）；与 perGame[].deriveVersion 同源
    ...(acc.deriveVersion !== undefined ? { deriveVersion: acc.deriveVersion } : {}),
    // 显式 seed 清单 / 池标签（仅种子池路径落键；旧批形状不变）
    ...(config.seeds !== undefined ? { seeds: [...config.seeds] } : {}),
    ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
    alternateFirstPlayer: config.alternateFirstPlayer === true,
    // 2026-10-10 fix④ 增量可选键：**仅 seatPairs 开启时落键**（展开式见 expandBatchGameSlots）
    ...(config.seatPairs === true ? { seatPairs: true as const, perSeat: perSeatOf(perGame) } : {}),
    wins: acc.wins,
    losses: acc.losses,
    draws: acc.draws,
    winRate: acc.wins / n,
    avgRounds: acc.roundsSum / n,
    avgCoverage: acc.coverageSum / n,
    // 双口径批：均值分母 = 贡献局数（只含带真值 choiceCoverage 的局）；0 局贡献 ⇒ 不落键
    ...(acc.choiceCoverageGames > 0 ? {
      avgChoiceCoverage: acc.choiceCoverageSum / acc.choiceCoverageGames,
      choiceCoverageGames: acc.choiceCoverageGames,
    } : {}),
    ...(acc.noDecisionSpace > 0 ? { noDecisionSpaceDecisions: acc.noDecisionSpace } : {}),
    fallbackRate: fallbackDenominator > 0 ? acc.fallback / fallbackDenominator : 0,
    ...(acc.actionStatsKnown ? {
      actionDecisionCounts: acc.actionDecisionCounts,
      actionFallbackRate: acc.actionDecisionCounts.total > 0 ? acc.actionDecisionCounts.fallback / acc.actionDecisionCounts.total : 0,
    } : {}),
    ...(acc.nonActionStatsKnown ? { nonActionDecisionCounts: sortedPerMethod(acc.nonActionDecisionCounts) } : {}),
    // P1-4 增量键：无代选点 / 无 perMethod 聚合时不落键（旧产物形状不变）
    ...(acc.selectCard > 0 ? { selectCardDecisions: acc.selectCard } : {}),
    // H6（2026-09-21）：全部逐键聚合映射按**确定序**落盘——accumulate 的键插入顺序 =
    // 各局 trace 的到达顺序 = 并发池的完成顺序（并发 > 1 时非确定），会让同一 config
    // 同 seedBase 的 summary.json 字节漂移，进而漂移 reflect prompt（run-plan-reflect
    // 直接 JSON.stringify 这些映射，Top-N 的并列项也继承该次序）。
    ...(Object.keys(acc.perMethod).length > 0 ? { perMethod: sortedPerMethod(acc.perMethod) } : {}),
    perRuleHits: sortedCountRecord(acc.perRuleHits),
    perRuleThenMiss: sortedCountRecord(acc.perRuleThenMiss),
    perRuleThenMissAvailability: sortedCountRecord(acc.perRuleThenMissAvailability),
    perRuleThenMissPreviewFiltered: sortedCountRecord(acc.perRuleThenMissPreviewFiltered),
    perRuleThenMissDisabled: sortedCountRecord(acc.perRuleThenMissDisabled),
    ...(Object.keys(acc.perRuleThenMissBudget).length > 0 ? { perRuleThenMissBudget: sortedCountRecord(acc.perRuleThenMissBudget) } : {}),
    perGame,
  }
}

/**
 * 测试缝（纯函数，无 IO / 无引擎）：把一组已落盘 trace 的 **summary** 走与 `runBatchImpl`
 * **完全相同的聚合路径**（newAccumulator → accumulate → finalizeSummary），用于离线钉扎
 * P1-4 批跑聚合口径：fallbackRate 分母剔除 selectCard、selectCardDecisions / perMethod /
 * perGame.selectCard 增量键、以及旧产物（无新键）的数值逐字节兼容。
 * gameDir/seed 仅为占位（perGame 排序用），winner 恒 null（本函数不关心胜负）。
 * `seatPairs` 透传只为离线钉扎增量键（落键形态 = 全 side0、全平局的 perSeat）。
 */
export function aggregateTraceSummaries(
  traces: readonly PlanTraceFile[],
  opts: {
    planId: string
    games: number
    seedBase: number
    gameVersion: Version
    alternateFirstPlayer?: boolean
    seatPairs?: boolean
  },
): PlanBatchSummary {
  const acc = newAccumulator()
  traces.forEach((trace, i) => {
    accumulate(acc, trace, `game-${String(i + 1).padStart(4, "0")}`, opts.seedBase + i, 0, null)
  })
  return finalizeSummary(opts.planId, opts, acc, opts.gameVersion)
}

async function runBatchImpl(
  config: PlanBatchConfig,
  opponentPlan: AnyGamePlanV1V2 | null,
  data: GameData,
  gameVersion: Version,
): Promise<PlanBatchSummary> {
  const { plan } = config
  const planDeck = decodeDeckOf(plan)
  const oppDeck = DEFAULT_ASSETS_MANAGER.decode(config.opponentDeckCode) as DeckConfig
  // 明牌表赛制：双方牌表互为先验信息（opp.hand.hasCardP.* 的 k 来源）。
  // 按本局实际使用的牌表注入，与对手类型无关——对手就是拿这副牌在打。
  const planDeckCards = cardCountMapOf(planDeck.cards)
  const oppDeckCards = cardCountMapOf(oppDeck.cards)
  // 惯例：decks[side] 即该侧牌表。交替局交换两者。
  const decksBySide: [DeckConfig, DeckConfig] = [planDeck, oppDeck]
  if (config.opponent.type === "nn" && !config.nnClient) {
    throw new Error("opponent.type = nn 需要 config.nnClient（NnServiceClient）")
  }
  // 组合模式：路由在 run 级解析一次（路由粒度契约）；命中 single 时防御性
  // 断言其绑定与本 run 实际对手一致（routeSingle 已按 deckCode 匹配）
  const routed = config.portfolio ? routeSingle(config.portfolio, config.opponentDeckCode) : null
  if (routed) assertOpponentAlignment(routed.plan, config.opponentDeckCode)
  const routing: PortfolioRouting | undefined = config.portfolio
    ? routed
      ? `single:${routed.label}`
      : "general-only"
    : undefined
  // 对手 portfolio 的路由方向相反：它针对的是主计划所持卡组，不能复用主侧 routing。
  const opponentPortfolio = config.opponent.type === "plan" ? config.opponent.portfolio : undefined
  const opponentRouted = opponentPortfolio ? routeSingle(opponentPortfolio, plan.context.deckCode) : null
  if (opponentRouted) assertOpponentAlignment(opponentRouted.plan, plan.context.deckCode)
  const opponentRouting: PortfolioRouting | undefined = opponentPortfolio
    ? opponentRouted
      ? `single:${opponentRouted.label}`
      : "general-only"
    : undefined
  // D-8（2026-09-21）对手策略标签的**单一形态**：镜像局两侧 trace 此前写成
  // `mirror:<主计划id>`（主计划侧）/ `plan:<主计划id>`（对手侧），同一关系两种标签，
  // 消费侧按字符串过滤对手类型时会漏一半。现在两侧都走本函数：
  // - 对手侧视角的"对手"= 主计划（其类型见 config.opponent.type）⇒ 传 plan 即可，
  //   镜像局两侧得到同一个 `mirror:<planId>`，非镜像局得到 `plan:<主计划id>`（信息不丢）。
  const opponentPolicyLabelOf = (opp: AnyGamePlanV1V2 | null): string => config.opponent.type === "baseline"
    ? "baseline"
    : config.opponent.type === "random"
      ? "random" // 均匀随机操作 baseline（RandomPlayerIO，无策略/无搜索）
      : config.opponent.type === "nn"
        ? "nn:clean_ppo" // 闭源 clean_genius_AI 冻结 checkpoint（v6.3.0 词表）
        : `${config.opponent.type}:${opp?.planId ?? "?"}`
  const opponentLabel = opponentPolicyLabelOf(opponentPlan)

  if (config.evolutionV3 || config.opponentEvolutionV3) await reserveV3Output(config.outDir, "directory")
  else await mkdir(config.outDir, { recursive: true })
  // 归档本臂使用的计划文件，保证 run 目录自包含（reflect/oracle/消融可溯源）。
  // 命名按"计划身份"（side0 = 主计划）而非实际执舵侧——执舵侧见 perGame.planSide 与 trace.side。
  await writeFile(join(config.outDir, "plan.side0.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf-8")
  // 旁档随主计划归档（存在则原样拷贝，供 reflect 重算/换轴；旧产物无旁档 → 静默跳过）
  if (config.planFilePath !== undefined) {
    const archiveSidecar = async (suffix: string, name: string): Promise<void> => {
      try {
        await writeFile(join(config.outDir, name), await readFile(`${config.planFilePath}.${suffix}`, "utf-8"), "utf-8")
      } catch { /* 旁档不存在：静默跳过 */ }
    }
    // 锚点断言旁档（--anchor）：reflect 按计划版本重算并注入「锚点断言校核」段
    await archiveSidecar("anchor-assertions.json", "plan.side0.anchor-assertions.json")
    // 锚点阶段自身的 prompt / 逐 attempt 原文（P11，2026-09-19）：让改锚点 prompt 的效果
    // 可逐字节归因（含「`prepared:` 行是否被锚点模型看见」这类问题）；只读证据、不参与判定
    await archiveSidecar("anchor.prompt.txt", "plan.side0.anchor.prompt.txt")
    await archiveSidecar("anchor.transcript.jsonl", "plan.side0.anchor.transcript.jsonl")
    // 多候选旁档（--candidates）：reflect「替代路线参考」段与 switch_route 换轴素材
    await archiveSidecar("alternates.json", "plan.side0.alternates.json")
    // opening 正证据旁档（`plan:opening-probe --sidecar <planFile>.opening-probe.json`）：
    // reflect 据此注入 `# Opening probe` 段（L0 结局剖面 + L1 同种子配对机制端点）；
    // 无旁档 ⇒ 静默跳过，reflect 旧路径逐字节不变
    await archiveSidecar("opening-probe.json", "plan.side0.opening-probe.json")
  }
  if (config.portfolio && routing) {
    // 组合模式：另归档 portfolio 快照（manifest 字段 + 解析后 planId 清单 + 本 run routing）；
    // plan.side0.json 继续写 general 计划（旧工具链可读）
    const p = config.portfolio
    const archive = {
      ...p.manifest,
      portfolioId: p.portfolioId,
      resolved: {
        generalId: p.generalId,
        singles: Object.fromEntries(
          p.singles.map((s) => [s.label, { opponentDeckCode: s.opponentDeckCode, planId: s.planId }]),
        ),
      },
      ...(routed?.mode !== undefined && routed.mode !== "overlay" ? { routingMode: routed.mode } : {}),
      routing,
    }
    await writeFile(join(config.outDir, "portfolio.side0.json"), `${JSON.stringify(archive, null, 2)}\n`, "utf-8")
  }
  if (opponentPlan && opponentPlan !== plan) {
    await writeFile(join(config.outDir, "plan.side1.json"), `${JSON.stringify(opponentPlan, null, 2)}\n`, "utf-8")
  }

  if (opponentPortfolio && opponentRouting) {
    const archive = {
      ...opponentPortfolio.manifest,
      portfolioId: opponentPortfolio.portfolioId,
      resolved: {
        generalId: opponentPortfolio.generalId,
        singles: Object.fromEntries(
          opponentPortfolio.singles.map((s) => [s.label, { opponentDeckCode: s.opponentDeckCode, planId: s.planId }]),
        ),
      },
      routing: opponentRouting,
    }
    await writeFile(join(config.outDir, "portfolio.side1.json"), `${JSON.stringify(archive, null, 2)}\n`, "utf-8")
  }

  const runner = new SandboxRunner()
  const planAcc = newAccumulator()
  const oppAcc = newAccumulator()
  // 座位分派唯一来源（缺省 = 历史逐字节行为；seatPairs 时每 seed 两局）——见 expandBatchGameSlots。
  // seatPairs 的先决条件（alternateFirstPlayer / 偶数 games）在此 fail-fast：CLI 的 config 校验
  // 已在开跑前拦下，本行兜住程序化调用方（runPlanBatch 不经过 validateBatchRuntimeConfig）。
  const slots = expandBatchGameSlots(config)

  const runGame = async (i: number) => {
    const { seed, planSide } = slots[i]
    // 本局完整派生清单（单一来源 = core `deriveGameSeeds`）：dice / 两副牌 shuffle /
    // search / policy。raw seed 只作身份，不直接喂引擎，也不再做 seed+1/+2。
    // 同 (seed, deriveVersion) ⇒ 同清单 ⇒ 同开局（骰流与两副牌序逐字节一致）。
    const derivation = deriveGameSeeds(seed)
    // 先手固定为玩家 0：交替局让主计划执舵 side 1
    // H5（2026-09-21）本局**实际座位**的牌表序（decks[side] 即该侧牌表；交替局交换两侧）。
    // 两侧 trace 必须写同一个数组——此前对手侧写死 `[主计划牌表, 对手牌表]`，
    // 交替局（planSide=1）两侧座位互换后该序与实际座位不符（eval-game-nn 按座位喂 NN
    // oracle / reflect-portfolio 按 trace.side 反推对手牌表都会读到错的那一副）。
    const gameDeckCodes: [string, string] = planSide === 0
      ? [plan.context.deckCode, config.opponentDeckCode]
      : [config.opponentDeckCode, plan.context.deckCode]
    // ── WP2 / V3 opt-in 的观察通道（**只对 V3 臂生效**，off 路径逐字节不变）──
    //
    // 边界 sidecar 原本要显式开 `captureBoundarySnapshots`；V3 臂必须自带它，否则
    // `ownHandObservation`（seen 证据的唯一载体）无处落盘、V3 只能全记 unknown。
    // 这里把"V3 opt-in"作为**隐含开启**：`evolutionV3 === true` ⇒ 该侧落边界 sidecar
    // 并启用己方手牌轨迹。非 V3 臂（两个开关都 false 且未显式开 captureBoundarySnapshots）
    // 的条件与改动前逐字面一致 ⇒ 产物逐字节不变。
    const planIoCapsBoundary = config.captureBoundarySnapshots === true || config.evolutionV3 === true
    const planIoObservesHand = config.evolutionV3 === true
    const opponentIoCapsBoundary = config.captureBoundarySnapshots === true || config.opponentEvolutionV3 === true
    const opponentIoObservesHand = config.opponentEvolutionV3 === true
    const planIo = new PlanPlayerIO({
      side: planSide,
      plan,
      // 组合模式：路由命中 single → 组合链（overlay 为 Single 前置 + General 兜底；independent 仅 Single）
      ...(routed ? { single: { plan: routed.plan, label: routed.label, ...(routed.mode !== undefined && routed.mode !== "overlay" ? { mode: routed.mode } : {}) } } : {}),
      // 任务 0 口径：portfolio 模式恒层化——general-only 路由的条目也带
      // layer="general"（键 general:*），D6 跨组计数才能归并同一条 general 规则
      layered: config.portfolio !== undefined,
      ...(config.evolutionV3 ? { evolutionV3: true } : {}),
      gameData: data,
      opponentDeckCards: oppDeckCards,
      ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
      // 路线 A P0：门控搜索（缺省关；只装主计划侧）
      ...(config.searchGate !== undefined ? { searchGate: config.searchGate } : {}),
      // 搜索随机源走独立 search 域，不再读骰流当前值
      searchSeed: derivation.seeds.search,
      // spend-planner P2：剩余回合资源规划器（缺省关；只装主计划侧，对手面不变）
      ...(config.spendGate !== undefined ? { spendGate: config.spendGate } : {}),
      ...(config.turnSolver !== undefined ? { turnSolver: config.turnSolver } : {}),
      ...(config.relaxedDiceGuard ? { relaxedDiceGuard: true } : {}),
      ...(planIoCapsBoundary ? { captureBoundarySnapshots: true } : {}),
      ...(planIoObservesHand ? { captureOwnHandObservation: true } : {}),
      trace: {
        planId: plan.planId,
        parentPlanId: plan.parentPlanId,
        side: planSide,
        opponentPolicy: opponentLabel,
        seed,
        deriveVersion: derivation.deriveVersion,
        derivedSeeds: derivation,
        ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
        deckCodes: gameDeckCodes,
        ...(routing !== undefined ? { routing } : {}),
        ...(config.portfolio ? {
          portfolioId: config.portfolio.portfolioId,
          executedLayer: routed ? "single" as const : "general" as const,
          executedPlanId: routed?.planId ?? config.portfolio.generalId,
        } : {}),
        gameVersion,
        ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
      },
    })
    let opponentIo: PlayerIO
    let opponentPlanIo: PlanPlayerIO | null = null
    let opponentNnIo: NnPlayerIO | null = null
    if (config.opponent.type === "nn") {
      const oppSide = (1 - planSide) as 0 | 1
      // decks 顺序须与本局实际 side 一致（交替局交换后）
      const gameDecksForNn: [DeckConfig, DeckConfig] = planSide === 0
        ? decksBySide
        : [decksBySide[1], decksBySide[0]]
      opponentNnIo = new NnPlayerIO({
        side: oppSide,
        client: config.nnClient!,
        // 会话名带局号（唯一即可）：seatPairs 下同一 (seed, side) 的局号与缺省模式可能不同，
        // 但会话名只是标识——NN 的随机流由 policySeed 决定 ⇒ 不影响对局内容。
        gameId: `${plan.planId}:g${i}:s${oppSide}`,
        decks: [gameDecksForNn[0].cards, gameDecksForNn[1].cards],
        // policy 域按物理侧派生：不与对局 raw seed（更不与骰流）共用随机源
        policySeed: derivation.seeds.policy[oppSide],
        onError: (msg) => config.onGameDone?.(`  [nn warn] game${i}: ${msg}`),
      })
      opponentIo = opponentNnIo
    } else if (config.opponent.type === "random") {
      // 均匀随机 baseline：使用本侧 policy 域派生种子（不与骰流 / 对手面共享 raw seed），
      // 同 seed 复跑逐字节一致
      opponentIo = new RandomPlayerIO({
        side: (1 - planSide) as 0 | 1,
        seed: derivation.seeds.policy[(1 - planSide) as 0 | 1],
      })
    } else if (opponentPlan) {
      const oppSide = (1 - planSide) as 0 | 1
      opponentPlanIo = new PlanPlayerIO({
        side: oppSide,
        plan: opponentPlan,
        ...(opponentRouted ? { single: { plan: opponentRouted.plan, label: opponentRouted.label, ...(opponentRouted.mode !== undefined && opponentRouted.mode !== "overlay" ? { mode: opponentRouted.mode } : {}) } } : {}),
        layered: opponentPortfolio !== undefined,
        ...(config.opponentEvolutionV3 ? { evolutionV3: true } : {}),
        gameData: data,
        opponentDeckCards: planDeckCards,
        ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
        ...(opponentIoCapsBoundary ? { captureBoundarySnapshots: true } : {}),
        ...(opponentIoObservesHand ? { captureOwnHandObservation: true } : {}),
        trace: {
          planId: opponentPlan.planId,
          parentPlanId: opponentPlan.parentPlanId,
          side: oppSide,
          // D-8：对手侧视角的"对手"= 主计划（其对手类型 = config.opponent.type）
          opponentPolicy: opponentPolicyLabelOf(plan),
          seed,
          deriveVersion: derivation.deriveVersion,
          derivedSeeds: derivation,
          ...(config.seedPool !== undefined ? { seedPool: config.seedPool } : {}),
          // H5：与主计划侧同一数组（实际座位序），不再写死 [主计划, 对手计划]
          deckCodes: gameDeckCodes,
          ...(opponentRouting !== undefined ? { routing: opponentRouting } : {}),
          ...(opponentPortfolio ? {
            portfolioId: opponentPortfolio.portfolioId,
            executedLayer: opponentRouted ? "single" as const : "general" as const,
            executedPlanId: opponentRouted?.planId ?? opponentPortfolio.generalId,
          } : {}),
          gameVersion,
          ...(config.traceSignatures === "lean" ? { traceSignatures: "lean" as const } : {}),
        },
      })
      opponentIo = opponentPlanIo
    } else {
      opponentIo = new PolicyPlayerIO({
        side: (1 - planSide) as 0 | 1,
        policy: new BaselinePolicy(),
        searchOptions: { enabled: false },
        // 基线对手也走种子契约：PolicyPlayerIO 按本侧注入 policySeed
        // （temperature / candidate_id 兜底不再用 Math.random）
        seedDerivation: derivation,
      })
    }
    const ios: [PlayerIO, PlayerIO] = planSide === 0 ? [planIo, opponentIo] : [opponentIo, planIo]
    const gameDecks: [DeckConfig, DeckConfig] = planSide === 0 ? decksBySide : [decksBySide[1], decksBySide[0]]

    const gameDirName = `game-${String(i + 1).padStart(4, "0")}`
    const gameDir = join(config.outDir, gameDirName)
    await mkdir(gameDir, { recursive: true })

    const result = await runner.runOne(gameDecks, data, ios, {
      captureReplay: true,
      seed,
      // 复用同一次派生结果（trace 已记录），避免 runner 侧重算造成记录值与实际值漂移
      seedDerivation: derivation,
      // 数据版本与机制行为同源：state log 的 gv 标签 = 开局 versionBehavior = 实际数据版本
      replayVersion: gameVersion,
      versionBehavior: gameVersion,
      // EM 归档通道（可选，缺省关）：只读 tee，产物多出 `x` / `xs` 两个 additive 字段
      ...(config.emChannel === true ? { captureEmChannel: true } : {}),
      // F1 日志方案 E（缺省关）：开启后另落 game_action_state_log.json
      ...(config.captureActionRpcStates === true ? { captureActionRpcStates: true } : {}),
    })

    const trace = planIo.getTraceFile()
    await writeFile(join(gameDir, "plan_trace.json"), `${JSON.stringify(trace, null, 2)}\n`, "utf-8")
    if (result.replayLogJson) {
      await writeFile(join(gameDir, "game_state_log.json"), `${JSON.stringify(result.replayLogJson)}\n`, "utf-8")
    }
    // F1 日志方案 E：sidecar 是独立文件，不附加进 replayLogJson（旧读取器零变化）
    if (result.actionRpcStatesJson) {
      await writeFile(
        join(gameDir, "game_action_state_log.json"),
        `${JSON.stringify(result.actionRpcStatesJson)}\n`,
        "utf-8",
      )
    }
    if (opponentPlanIo) {
      await writeFile(join(gameDir, "plan_trace.side1.json"), `${JSON.stringify(opponentPlanIo.getTraceFile(), null, 2)}\n`, "utf-8")
    }
    // 边界 sidecar 落盘（V3 臂隐含开启：见 planIoCapsBoundary / opponentIoCapsBoundary）
    if (planIoCapsBoundary || opponentIoCapsBoundary) {
      const side0Boundary = planIo.getBoundarySnapshotsFile()
      if (side0Boundary !== null) {
        await writeFile(join(gameDir, "plan_boundary_snapshots.json"), `${JSON.stringify(side0Boundary, null, 2)}\n`, "utf-8")
      }
      if (opponentPlanIo) {
        const side1Boundary = opponentPlanIo.getBoundarySnapshotsFile()
        if (side1Boundary !== null) {
          await writeFile(join(gameDir, "plan_boundary_snapshots.side1.json"), `${JSON.stringify(side1Boundary, null, 2)}\n`, "utf-8")
        }
      }
    }

    const winner = result.winner
    accumulate(planAcc, trace, gameDirName, seed, planSide, winner)
    if (opponentPlanIo) {
      accumulate(oppAcc, opponentPlanIo.getTraceFile(), gameDirName, seed, (1 - planSide) as 0 | 1, winner)
    }
    const { decisionCounts, coverage } = trace.summary
    const nnNote = opponentNnIo
      ? ` nnErrors=${opponentNnIo.errorCount} nnModel=${opponentNnIo.modelDecisionCount}/${opponentNnIo.actionDecisionCount}`
      : ""
    // P1-4：进度行分母与 coverage 同源（剔除引擎代选点），否则显示的分母大于
    // coverage 的实际分母（旧产物 selectCard 缺省 0 ⇒ 括号与旧版逐字一致）
    const enginePoints = decisionCounts.total - (decisionCounts.selectCard ?? 0)
    const scNote = (decisionCounts.selectCard ?? 0) > 0 ? ` selectCard=${decisionCounts.selectCard}(excluded)` : ""
    // 双口径批：进度行并列给 choiceCoverage（分母再剔 noDecisionSpace）；旧 trace 无该键 ⇒ 逐字不变
    const choiceCoverage = trace.summary.choiceCoverage
    const choicePoints = enginePoints - (decisionCounts.noDecisionSpace ?? 0)
    const ndsNote = (decisionCounts.noDecisionSpace ?? 0) > 0 ? ` noDecisionSpace=${decisionCounts.noDecisionSpace}(excluded)` : ""
    const choiceNote = typeof choiceCoverage === "number"
      ? ` choice=${(choiceCoverage * 100).toFixed(1)}% (${decisionCounts.ruleMatched}/${choicePoints}${ndsNote})`
      : ""
    config.onGameDone?.(
      `[${i + 1}/${config.games}] seed=${seed} planSide=${planSide} winner=${winner ?? "draw"} rounds=${result.rounds} ` +
      `coverage=${(coverage * 100).toFixed(1)}% (${decisionCounts.ruleMatched}/${enginePoints}${scNote})${choiceNote} ${result.elapsedMs}ms${nnNote}`,
    )
    if (opponentNnIo) {
      await opponentNnIo.dispose()
    }
  }

  // 并发工作池：每局 IO 独立创建，seed 固定，无共享可变状态
  const concurrency = Math.max(1, config.concurrency ?? 1)
  let nextGame = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, config.games) }, async () => {
      while (nextGame < config.games) {
        const i = nextGame++
        await runGame(i)
      }
    }),
  )

  const summary = finalizeSummary(plan.planId, config, planAcc, gameVersion)
  await writeFile(join(config.outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf-8")
  // 对手计划统计（reflect --side 1 按侧读取；含镜像局——镜像局双侧同一计划分开统计）
  if (opponentPlan) {
    const oppSummary = finalizeSummary(opponentPlan.planId, config, oppAcc, gameVersion)
    await writeFile(join(config.outDir, "summary.side1.json"), `${JSON.stringify(oppSummary, null, 2)}\n`, "utf-8")
  }
  return summary
}
