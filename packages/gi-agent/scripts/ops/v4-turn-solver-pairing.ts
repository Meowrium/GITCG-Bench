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
 * v4-turn-solver-pairing —— 阶段四的离线配对基准 driver（同树、同种子、同座次、同冻结对手，
 * 只切换回合内确定性短程求解器的开关）。本文件是提案
 * docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md
 * 第 151-176 行「阶段四」的准备工作，不改变任何既有模块的行为。
 *
 * 本脚本只做四件事：
 * 1. 冻结身份的装载与指纹核对：被测计划组合（v3-me-mental 最终发布组合的全部原始字节）、
 *    三个参照对手计划、求解器配置，逐文件比对 sha256。任何一项不符即拒绝运行，不使用
 *    「大致相同」的计划。
 * 2. 运行矩阵与执行顺序：每个 (对手, 种子) 是一个配对单元，同一配对单元内两个座次各跑一局；
 *    两个臂的先后顺序按配对单元序号交替，另有独立的暖机配对先行执行且不计入读数。
 * 3. 读数与归因：逐局与逐配对的 ID、哈希、墙钟耗时、胜负、得分差、推断区间，以及从
 *    plan_trace.json 读出的求解器接管归因（decision / intentId / layer）。
 * 4. 诚实性判定：求解器一次都没接管时，结论标记为「不可判定」，不把 0 次接管写成
 *    「求解器没有收益」或「零误差」。
 *
 * 本脚本不读封存池 H_v4，不生成 H_v4，不调用任何模型或外部 API，不联网。已披露的 H 案例
 * 只在 --control 下作为离线对照复跑，不当作新评价样本。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/ops/v4-turn-solver-pairing.ts --dry-run
 *   pnpm exec gnx scripts/ops/v4-turn-solver-pairing.ts --execute --approve <prereg sha256 前 16 位>
 *   pnpm exec gnx scripts/ops/v4-turn-solver-pairing.ts --report
 *   pnpm exec gnx scripts/ops/v4-turn-solver-pairing.ts --control
 *
 * 默认行为是 --dry-run：只装载、核对指纹、打印运行矩阵与费用估算，一局都不跑。
 */

import "@gi-tcg/core/builder"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import type { Version } from "@gi-tcg/core"
import type { PlanBatchConfig } from "../../src/runtime/plan-oneshot/batch-runner.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import {
  TURN_SOLVER_LIMITS,
  TURN_SOLVER_VERSION,
  parseTurnSolverOptions,
  resolveTurnSolverOptions,
  turnSolverCanonicalOf,
  turnSolverFingerprintOf,
  type TurnSolverOptions,
} from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import type { V4RunConfigV1 } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { parseGameVersion } from "../../src/runtime/plan-oneshot/version.js"

/** 批跑入口的类型（值本身经动态导入取，避免纯逻辑与 dry-run 依赖引擎装配图） */
export type PlanBatchRunner = typeof import("../../src/runtime/plan-oneshot/batch-runner.js")["runPlanBatch"]

let cachedRunner: PlanBatchRunner | null = null

/** 行为标识模块（同样按需装载：纯逻辑与 dry-run 不依赖它的依赖图） */
export type BehaviorIdModule = typeof import("../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js")

let cachedBehaviorIdModule: BehaviorIdModule | null = null

/** 取行为标识模块；装载失败时抛错，由调用方记成「身份不可判定」而不是静默跳过 */
export async function loadBehaviorIdModule(): Promise<BehaviorIdModule> {
  if (cachedBehaviorIdModule === null) {
    cachedBehaviorIdModule = await import("../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js")
  }
  return cachedBehaviorIdModule
}

/** 取批跑入口（只在真正跑对局时才装载引擎侧模块） */
export async function loadPlanBatchRunner(): Promise<PlanBatchRunner> {
  if (cachedRunner === null) {
    const module = await import("../../src/runtime/plan-oneshot/batch-runner.js")
    cachedRunner = module.runPlanBatch
  }
  return cachedRunner
}

// ── 冻结身份 ─────────────────────────────────────────────────────────────

/** 报告与预注册文件的 schema 标识（改动即口径断点） */
export const PAIRING_PREREG_SCHEMA = "v4-turn-solver-pairing-prereg/1"
export const PAIRING_REPORT_SCHEMA = "v4-turn-solver-pairing-report/1"
export const PAIRING_CELL_SCHEMA = "v4-turn-solver-pairing-cell/1"

/** 实验根（相对 packages/gi-agent）：本 driver 的输出目录，不属于任何既有实验的产物 */
export const DEFAULT_OUT_ROOT = "output/v4-turn-solver-pairing"

/** 冻结来源实验根（相对 packages/gi-agent）。只按下面写明的具体路径读取，不做目录遍历。 */
export const FROZEN_SOURCE_ROOT = "output/v3-formal-multigen-crn32-20261206-153626"

/**
 * 被测计划组合 = v3-me-mental 的最终发布组合（generation 3 的 published checkpoint）。
 * 三份文件的原始字节全部按 sha256 钉住；计划 ID 与 checkpoint 记录的 ratedHash 一并记录，
 * 便于与既有实验台账对账。
 */
export const FROZEN_COMBO = {
  arm: "v3-me-mental",
  generation: 3,
  ratedPhase: "published",
  /**
   * 该代 checkpoint 的 ratedHash。它不是内容哈希，而是「装载发布版 portfolio 后重算的语义身份」
   * v3BehaviorId(v3PortfolioLayersOf(portfolio))；依据：v3-postfreeze.ts 对 generation 行取
   * `row.ratedHash` 作为 declaredBehaviorId，再与重算值比对。关闭臂的求解器身份必须等于它。
   */
  ratedHash: "0b68bed1ab0ea9ce46338ca6ddca3b24ec28e80b153a3db75ab9a0634473bed7",
  /**
   * checkpoint 的 behaviorId 是 population 选中候选的身份（v3-population-cycle.ts 里来自
   * selected.behaviorId，按候选层的集合算出），与被评级的发布版不是同一个层集合，
   * 因此它不等于 ratedHash，也不能当作本次执行组合的行为身份。这里只保留值用于对账。
   */
  behaviorId: "88db3e57d198c6d54653072cdc10fb180a64ccc2a70663fcf49f9aa21c867f63",
  /**
   * 组合清单的内容身份（computePortfolioId）。与上面的语义身份是两个不同的量：
   * 实测内容身份为 e26049cb0892，语义身份为 0b68bed1…。把两者混用会得出错误的拒绝或错误的命中。
   */
  portfolioId: "e26049cb0892",
  dir: `${FROZEN_SOURCE_ROOT}/out/v3-me-mental/g3/singles`,
  portfolio: {
    path: "portfolio.g3s.json",
    sha256: "0313bbde79a41d6bb8bcfd0694b4ab93a1d95b5e27759829fb448ac3ae168fb9",
    /** 装载后用 computePortfolioId 复算的内容身份（与语义身份不同，见 ratedHash 的说明） */
    portfolioId: "e26049cb0892",
  },
  general: {
    path: "plans/general.g3s.json",
    sha256: "81a6e096e5616d4b5ba969f9201475f0deaa7978a9c107db1880816e185ddc3a",
    planId: "45cd5f2fc9b7",
  },
  singles: [
    {
      label: "train",
      path: "plans/single.train.g3s.json",
      sha256: "d17f71cad1c3b540a67e0417b75874b258c38376f7e5837e8dad52213bf6ff88",
      planId: "15d4ea34f63f",
      opponentDeckCode: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
    },
  ],
} as const

/** 被测计划组合的己方牌组（雷鹤；与冻结计划的 context.deckCode 一致，装载后会核对） */
export const FROZEN_OWN_DECK_CODE =
  "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"

/** 三个参照对手：V3 正式实验使用的同一批冻结对手树（水债 train / 火刻 pub-a / 水凝 pub-b） */
export interface ReferenceOpponentSpec {
  readonly id: string
  readonly deckCode: string
  /** 相对 packages/gi-agent */
  readonly planPath: string
  readonly planId: string
  readonly planSha256: string
}

export const REFERENCE_OPPONENTS: readonly ReferenceOpponentSpec[] = [
  {
    id: "train",
    deckCode: "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB",
    planPath: `${FROZEN_SOURCE_ROOT}/refs/train.r0.json`,
    planId: "d2ab02ed1480",
    planSha256: "255a0a43e3ef1b5b757ae2ea09e20bbcb36336bc7a454e4ce0554881b5503d9f",
  },
  {
    id: "pub-a",
    deckCode: "ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA",
    planPath: `${FROZEN_SOURCE_ROOT}/refs/pub-a.r0.json`,
    planId: "7092429d5b35",
    planSha256: "62a8e44d631295c1883f1070ef8006124a8da6c8a50eac0c3209bd2371424d14",
  },
  {
    id: "pub-b",
    deckCode: "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB",
    planPath: `${FROZEN_SOURCE_ROOT}/refs/pub-b.r0.json`,
    planId: "2fa71fbc5ee0",
    planSha256: "b1ea24937bef5a5e725de344f58b338bece063da13993420c7a3c92fbd741db9",
  },
]

/**
 * 冻结计划的数据版本。被测组合与三个对手计划都在 v4.0.0 起草；换成其他版本会让卡牌与
 * 机制行为变化，同树配对就不再成立。
 */
export const FROZEN_GAME_VERSION = "v4.0.0"

// ── 两臂（同一棵树，只切换求解器开关）─────────────────────────────────────

/** 求解器开启配置：当前算法版本，配对展开预算固定为 3 步、64 节点、4 分支。 */
export const TURN_SOLVER_ON_RAW = {
  enabled: true,
  version: TURN_SOLVER_VERSION,
  maxDepth: 3,
  maxNodes: 64,
  maxBranches: 4,
} as const

export interface PairingArmSpec {
  readonly id: string
  /** 传给 runPlanBatch / PlanPlayerIOOptions 的 turnSolver 原始值；undefined = 不传（关闭态） */
  readonly turnSolver: TurnSolverOptions | undefined
  /** 期望的行为标识版本：关闭态仍是 V3 身份，开启态必须是 V4 身份 */
  readonly expectBehaviorIdVersion: 3 | 4
}

/**
 * 两臂的唯一差别就是求解器开关。关闭臂不传 turnSolver（既有批跑里「不传 = 完全关闭」
 * 的逐字节不变路径）；不写成 enabled:false 是为了让缓存与旧产物的键完全一致。
 */
export function pairingArmsOf(): readonly PairingArmSpec[] {
  return [
    { id: "solver-off", turnSolver: undefined, expectBehaviorIdVersion: 3 },
    { id: "solver-on", turnSolver: resolveTurnSolverOptions(TURN_SOLVER_ON_RAW), expectBehaviorIdVersion: 4 },
  ]
}

/** 开启臂的运行配置（进入 v4BehaviorId 哈希的形态） */
export function v4RunConfigOfSolverOn(turnSolver: TurnSolverOptions = TURN_SOLVER_ON_RAW): V4RunConfigV1 {
  return { schema: "v4-runtime-config/1", planFeatures: [], turnSolver: resolveTurnSolverOptions(turnSolver) }
}

// ── 开发种子池（独立命名空间，不与 E / V / H 重叠）────────────────────────

/**
 * 阶段四配对测试使用的开发种子池。它是全新的命名空间，与 V3 正式实验的证据池
 * (E0..E7)、评分池 (V0..V7) 与封存池 (H) 全部不相交；不重叠由 runDryRun 的开跑前检查强制。
 * 24 个种子固定给出：默认只用前 8 个，加大样本时按顺序追加，旧配对单元的 ID 不变。
 */
export const DEV_SEED_POOL = {
  id: "S4D",
  role: "development",
  deriveVersion: 1,
  base: 1_560_000_001,
  size: 24,
} as const

/** 已用过的种子命名空间（禁止重叠）：区间为闭区间，来源见各条说明 */
export const FORBIDDEN_SEED_NAMESPACES: readonly {
  readonly id: string
  readonly first: number
  readonly last: number
  readonly note: string
}[] = [
  { id: "E0/V0", first: 881397761, last: 1100505112, note: "V3 证据池与评分池第 0 轮" },
  { id: "E1..E7/V1..V7", first: 86822913, last: 1367543832, note: "V3 证据池与评分池第 1-7 轮" },
  { id: "H", first: 352858113, last: 352858136, note: "V3 封存留出池；不作为新评价样本" },
]

/** 暖机配对使用的独立种子（与读数种子不相交，结果不计入读数） */
export const WARMUP_SEEDS: readonly number[] = [1_570_000_001, 1_570_000_002]

/** 开发种子池的完整 24 项清单（base 起的连续整数） */
export function devSeedsOf(): number[] {
  return Array.from({ length: DEV_SEED_POOL.size }, (_, i) => DEV_SEED_POOL.base + i)
}

// ── 费用参考（只作外推的输入，不是本 driver 的实测）──────────────────────

/**
 * 费用参考：V3 正式四臂实验的实际结算与承诺上限。数字逐项抄自
 * docs/records/implemented/testing/2026-12-06-v3-v3-me-multigen-crn32-formal-experiment.md
 * 第 36-49 行（含人民币硬上限、四臂实际消耗与总计）。这里只作四臂 2x2 费用估算的外推基数，
 * 不代表新实验的任何已发生支出。
 */
export const V3_COST_REFERENCE = {
  source: "docs/records/implemented/testing/2026-12-06-v3-v3-me-multigen-crn32-formal-experiment.md",
  sourceLines: "36-49",
  pricing: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 },
  arms: {
    "v3-mental": { games: 2208, callsReserved: 51, callsSettled: 50, tokensSettled: 4685826, tokensUpper: 341219, cnySettled: 7.480912, cnyUpper: 1.075654, cnyCommitted: 8.556566, hardCapCny: 20 },
    "v3-tool": { games: 2208, callsReserved: 55, callsSettled: 55, tokensSettled: 4799860, tokensUpper: 0, cnySettled: 6.883496, cnyUpper: 0, cnyCommitted: 6.883496, hardCapCny: 20 },
    "v3-me-mental": { games: 1936, callsReserved: 64, callsSettled: 64, tokensSettled: 3748261, tokensUpper: 0, cnySettled: 7.173428, cnyUpper: 0, cnyCommitted: 7.173428, hardCapCny: 22 },
    "v3-me-tool": { games: 1824, callsReserved: 77, callsSettled: 77, tokensSettled: 4246541, tokensUpper: 0, cnySettled: 8.875603, cnyUpper: 0, cnyCommitted: 8.875603, hardCapCny: 22 },
  },
  total: { games: 8176, callsReserved: 247, callsSettled: 246, tokensSettled: 17480488, tokensUpper: 341219, cnySettled: 30.413439, cnyUpper: 1.075654, cnyCommitted: 31.489093, hardCapCny: 84 },
} as const

/** 四臂 2x2 的等预算配置（与 V3 正式实验同一档；仅换表达力与求解器两个因子） */
export const FOUR_ARM_BUDGET = {
  rounds: 3,
  crnGamesPerOpponentPerRound: 32,
  gamesUpperBoundPerArm: 2208,
  capsGames: 2304,
  capsCalls: 180,
  capsTokens: 24_000_000,
  maxTokensPerRequest: 65_536,
  hardCapCnyPerArm: 22,
} as const

/**
 * 单次调用（一个配对单元 = 两局）的实测墙钟，用于开跑前估算机时。
 *
 * 来源：在冻结组合 + train 对手 + 种子 1560000001 上各跑一次，关闭臂 9192 ms、开启臂 10363 ms
 * （单局折算 4596 / 5181 ms，单局增幅 1.13 倍）。这是本机当前实现下的读数，换机器或换实现
 * 都会变，因此只作规模标定，不写进结论；正式跑时报告里记的是当次实测耗时。
 */
export const TIMING_CALIBRATION = {
  measuredAt: "2026-12-10",
  pairMsOff: 9192,
  pairMsOn: 10363,
  note: "冻结组合 + train 对手 + 种子 1560000001 各一次；只作机时标定，不进结论",
} as const

/**
 * 按当前种子数估算两臂总机时（秒）。配对单元 = 对手数 × 种子数；另有暖机调用 =
 * 对手数 × 臂数，暖机用同一个标定值。
 */
export function estimateMachineSeconds(input: {
  readonly seeds: number
  readonly opponents?: number
  readonly arms?: number
}): { readonly seconds: number; readonly calls: number } {
  const opponents = input.opponents ?? REFERENCE_OPPONENTS.length
  const arms = input.arms ?? 2
  const units = opponents * input.seeds
  const warmupCalls = opponents * arms
  const seconds = (units * (TIMING_CALIBRATION.pairMsOff + TIMING_CALIBRATION.pairMsOn)
    + warmupCalls * TIMING_CALIBRATION.pairMsOff) / 1000
  return { seconds, calls: units * arms + warmupCalls }
}

/** 四臂 2x2 的因子定义：两个因子各有两档，四个臂即全部组合 */
export const FOUR_ARM_FACTORS = {
  expressibility: ["v3-static", "v4-static"] as const,
  turnSolver: ["off", "on"] as const,
}

export interface FourArmSpec {
  readonly id: string
  readonly expressibility: (typeof FOUR_ARM_FACTORS.expressibility)[number]
  readonly turnSolver: (typeof FOUR_ARM_FACTORS.turnSolver)[number]
  /** 该臂独立演化使用的 raw seed 命名空间起点（各臂互不相同，避免共用同一个演化随机流） */
  readonly evolutionSeedBase: number
}

/**
 * 四臂定义。四个臂共用同一档预算与同一 V3-Me-Mental 演化策略，唯一差别是表达力与求解器
 * 两个因子；演化种子按臂独立分配，防止两臂共用同一条演化随机流而把因子差异与随机流混在
 * 一起。
 */
export const FOUR_ARMS: readonly FourArmSpec[] = [
  { id: "arm1-v3static-solveroff", expressibility: "v3-static", turnSolver: "off", evolutionSeedBase: 1_580_000_001 },
  { id: "arm2-v3static-solveron", expressibility: "v3-static", turnSolver: "on", evolutionSeedBase: 1_581_000_001 },
  { id: "arm3-v4static-solveroff", expressibility: "v4-static", turnSolver: "off", evolutionSeedBase: 1_582_000_001 },
  { id: "arm4-v4static-solveron", expressibility: "v4-static", turnSolver: "on", evolutionSeedBase: 1_583_000_001 },
]

// ── 运行矩阵 ─────────────────────────────────────────────────────────────

export type PairingPhase = "warmup" | "measured" | "control"

export interface PairingCall {
  /** 稳定 ID：<phase>-<arm>-<opponent>-s<seed> */
  readonly id: string
  readonly phase: PairingPhase
  readonly armId: string
  readonly opponentId: string
  readonly seed: number
  /** 该配对在该臂上的执行序号（从 0 起；交替顺序由它决定） */
  readonly order: number
  /** 本配对的两个座次局 ID（先 side0 后 side1，与 seatPairs 的展开顺序一致） */
  readonly gameIds: readonly [string, string]
}

/**
 * 配对单元的 ID。刻意不含时间戳：同一个 (臂, 对手, 种子) 的产物目录与 ID 在任意次重跑里
 * 完全相同，便于逐字节对账。
 */
export function pairIdOf(phase: PairingPhase, armId: string, opponentId: string, seed: number): string {
  return `${phase}-${armId}-${opponentId}-s${seed}`
}

/** 配对单元内逐局的 ID：game-<seed>-side<0|1> */
export function gameIdOf(seed: number, planSide: 0 | 1): string {
  return `game-${seed}-side${planSide}`
}

/**
 * 两个臂在一个配对单元内的执行先后。偶数序号跑「关闭→开启」，奇数序号跑「开启→关闭」，
 * 让机器负载漂移与缓存温度对两臂的影响在一半配对单元上互换，而不是全部压在同一个臂上。
 */
export function armExecutionOrderOf(order: number, arms: readonly PairingArmSpec[]): readonly string[] {
  const ids = arms.map((arm) => arm.id)
  return order % 2 === 1 ? [...ids].reverse() : ids
}

export interface RunMatrixInput {
  readonly arms: readonly PairingArmSpec[]
  readonly opponents: readonly { readonly id: string }[]
  readonly seeds: readonly number[]
  readonly warmupSeeds: readonly number[]
}

/**
 * 完整运行矩阵：先按对手分组，每个对手先跑暖机配对（每臂一个），再跑读数配对。
 * 暖机配对与读数配对分开 ID 与目录，且暖机的墙钟读数不进入统计。
 */
export function buildRunMatrix(input: RunMatrixInput): PairingCall[] {
  const calls: PairingCall[] = []
  for (const opponent of input.opponents) {
    for (const arm of input.arms) {
      const seed = input.warmupSeeds[0]
      if (seed === undefined) continue
      calls.push({
        id: pairIdOf("warmup", arm.id, opponent.id, seed),
        phase: "warmup",
        armId: arm.id,
        opponentId: opponent.id,
        seed,
        order: 0,
        gameIds: [gameIdOf(seed, 0), gameIdOf(seed, 1)],
      })
    }
    input.seeds.forEach((seed, order) => {
      for (const armId of armExecutionOrderOf(order, input.arms)) {
        const arm = input.arms.find((candidate) => candidate.id === armId)
        if (arm === undefined) continue
        calls.push({
          id: pairIdOf("measured", arm.id, opponent.id, seed),
          phase: "measured",
          armId: arm.id,
          opponentId: opponent.id,
          seed,
          order,
          gameIds: [gameIdOf(seed, 0), gameIdOf(seed, 1)],
        })
      }
    })
  }
  return calls
}

/** 矩阵自检：同一配对单元的两个臂必须同种子、同对手、同座次，且扫描先后交替 */
export function validateRunMatrix(calls: readonly PairingCall[], arms: readonly PairingArmSpec[]): string[] {
  const errors: string[] = []
  const seen = new Set<string>()
  for (const call of calls) {
    if (seen.has(call.id)) errors.push(`运行矩阵出现重复 ID：${call.id}`)
    seen.add(call.id)
    if (!arms.some((arm) => arm.id === call.armId)) errors.push(`运行矩阵出现未定义的臂：${call.armId}`)
    const expectedGameIds = [gameIdOf(call.seed, 0), gameIdOf(call.seed, 1)]
    if (call.gameIds.length !== 2 || call.gameIds[0] !== expectedGameIds[0] || call.gameIds[1] !== expectedGameIds[1]) {
      errors.push(`配对 ${call.id} 的局 ID 与种子/座次不一致`)
    }
  }
  const groups = new Map<string, PairingCall[]>()
  for (const call of calls) {
    if (call.phase !== "measured") continue
    const key = `${call.opponentId}:${call.seed}`
    const bucket = groups.get(key) ?? []
    bucket.push(call)
    groups.set(key, bucket)
  }
  for (const [key, bucket] of groups) {
    if (bucket.length !== arms.length) errors.push(`配对 ${key} 的臂数 ${bucket.length} 与定义的臂数 ${arms.length} 不一致`)
    if (new Set(bucket.map((call) => call.order)).size > 1) errors.push(`配对 ${key} 的臂之间的执行序号不一致`)
    const order = bucket[0]?.order ?? 0
    const expected = armExecutionOrderOf(order, arms)
    const actual = bucket.map((call) => call.armId)
    if (expected.length === actual.length && expected.some((id, i) => id !== actual[i])) {
      errors.push(`配对 ${key} 的执行顺序 ${actual.join("→")} 与交替规则 ${expected.join("→")} 不一致`)
    }
  }
  return errors
}

// ── 种子命名空间 ─────────────────────────────────────────────────────────

/** 开跑前检查：开发种子不得落进任何已用的命名空间（尤其是封存池 H） */
export function seedNamespaceErrors(seeds: readonly number[]): string[] {
  const errors: string[] = []
  for (const seed of seeds) {
    if (!Number.isSafeInteger(seed)) {
      errors.push(`种子必须是安全整数：${JSON.stringify(seed)}`)
      continue
    }
    for (const namespace of FORBIDDEN_SEED_NAMESPACES) {
      if (seed >= namespace.first && seed <= namespace.last) {
        errors.push(`种子 ${seed} 落在已用命名空间 ${namespace.id}（${namespace.note}）内`)
      }
    }
  }
  if (new Set(seeds).size !== seeds.length) errors.push("开发种子清单存在重复值")
  return errors
}

// ── 指纹与身份 ───────────────────────────────────────────────────────────

export function sha256OfBytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** 计划层的身份：原始字节的 sha256 + 计划内声明的 planId */
export async function planIdentityOf(path: string): Promise<{
  sha256: string
  planId: string
  version: string
  opponentKind: string
  deckCode: string
}> {
  const bytes = await readFile(path)
  const parsed = JSON.parse(bytes.toString("utf-8")) as {
    planId?: unknown
    version?: unknown
    context?: { deckCode?: unknown; opponent?: { kind?: unknown } }
  }
  const opponentKind = parsed.context?.opponent?.kind
  return {
    sha256: sha256OfBytes(bytes),
    planId: typeof parsed.planId === "string" ? parsed.planId : "",
    version: typeof parsed.version === "string" ? parsed.version : "",
    opponentKind: typeof opponentKind === "string" ? opponentKind : "",
    deckCode: typeof parsed.context?.deckCode === "string" ? parsed.context.deckCode : "",
  }
}

/** 一个臂在运行期的求解器口径（写进预注册与读数，供对账） */
export interface ArmSolverIdentity {
  readonly armId: string
  readonly configCanonical: Record<string, unknown> | null
  readonly fingerprint: string
  readonly behaviorIdVersion: 3 | 4
  readonly behaviorId: string
}

/**
 * 计算两个臂的行为身份。关闭臂必须仍是 V3 身份（树里一旦出现 V4 字段这里就会抛错，正是
 * 要防的误归因）；开启臂必须是 V4 身份，且两臂哈希不同——不同才允许各自观测，不允许复用。
 */
export async function armSolverIdentitiesOf(
  layers: readonly { readonly route: string; readonly plan: object }[],
  arms: readonly PairingArmSpec[],
): Promise<{ identities: ArmSolverIdentity[]; errors: string[] }> {
  const identities: ArmSolverIdentity[] = []
  const errors: string[] = []
  let module: BehaviorIdModule | null = null
  try {
    module = await loadBehaviorIdModule()
  } catch (e) {
    return {
      identities: [],
      errors: [
        "行为标识模块装载失败，身份不可判定：" + (e instanceof Error ? e.message : String(e)),
      ],
    }
  }
  for (const arm of arms) {
    try {
      if (arm.turnSolver === undefined) {
        const behaviorId = module.v3BaselineBehaviorIdOf(layers)
        identities.push({
          armId: arm.id,
          configCanonical: null,
          fingerprint: turnSolverFingerprintOf(resolveTurnSolverOptions(undefined)),
          behaviorIdVersion: 3,
          behaviorId,
        })
      } else {
        const config = v4RunConfigOfSolverOn(arm.turnSolver)
        identities.push({
          armId: arm.id,
          configCanonical: turnSolverCanonicalOf(config.turnSolver),
          fingerprint: turnSolverFingerprintOf(config.turnSolver),
          behaviorIdVersion: 4,
          behaviorId: module.behaviorIdOf(layers, config),
        })
      }
    } catch (e) {
      errors.push(`臂 ${arm.id} 的行为身份计算失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (new Set(identities.map((identity) => identity.behaviorId)).size !== identities.length) {
    errors.push("两臂的行为身份相同：同树配对失效，禁止开跑（缓存会跨配置复用）")
  }
  for (const identity of identities) {
    const arm = arms.find((candidate) => candidate.id === identity.armId)
    if (arm !== undefined && identity.behaviorIdVersion !== arm.expectBehaviorIdVersion) {
      errors.push(`臂 ${identity.armId} 的行为身份版本 ${identity.behaviorIdVersion} 与期望 ${arm.expectBehaviorIdVersion} 不一致`)
    }
  }
  return { identities, errors }
}

/**
 * 身份计算用的层与路由标签。
 *
 * 官方实现是 `v3PortfolioLayersOf`（v3-actors.ts），标签规则为 general 与 `single:<label>`。
 * 本函数优先调用它；该模块因别处改动暂时无法装载时，退到与之逐字等价的本地构造，并记一条
 * warning，把「本次用了回退」写在报告里，事后可核对两条路径是否给出同一身份。
 */
async function layersForIdentity(
  portfolio: ResolvedPortfolio,
  warnings: string[],
): Promise<{ route: string; plan: object }[]> {
  try {
    const module = await import("../../src/runtime/plan-oneshot/evolution/v3-actors.js")
    return module.v3PortfolioLayersOf(portfolio)
  } catch (e) {
    warnings.push(
      "v3-actors 装载失败，身份层改用本地等价构造（标签规则 general 与 single:<label>）："
        + (e instanceof Error ? e.message.split("\n")[0] : String(e)),
    )
    return [
      { route: "general", plan: portfolio.general as unknown as object },
      ...portfolio.singles.map((single) => ({ route: `single:${single.label}`, plan: single.plan as unknown as object })),
    ]
  }
}

/**
 * 冻结身份的三重核对。三个量必须各自对准，任何一个错位都拒绝开跑：
 * 1. 关闭臂重算的语义身份必须等于 checkpoint 的 ratedHash；
 * 2. 语义身份不能等于内容身份（把内容哈希当行为身份会让不同行为共用一份观测）；
 * 3. 装载出的 portfolio 内容身份必须等于冻结记录的内容身份（清单被换过就要拒）。
 */
export function frozenIdentityErrors(input: {
  readonly offArmBehaviorId: string
  readonly loadedPortfolioId: string
}): string[] {
  const errors: string[] = []
  if (input.offArmBehaviorId !== FROZEN_COMBO.ratedHash) {
    errors.push(
      "关闭臂重算的语义身份与冻结 checkpoint 的 ratedHash 不一致："
        + `重算 ${input.offArmBehaviorId.slice(0, 16)}，冻结 ${FROZEN_COMBO.ratedHash.slice(0, 16)}`
        + "（被测组合不是同一棵冻结树，或层集合与路由标签不一致）",
    )
  }
  const semantic = String(FROZEN_COMBO.ratedHash)
  const content = String(FROZEN_COMBO.portfolioId)
  if (semantic === content) {
    errors.push("冻结记录的语义身份与内容身份相同：两者不能混作一个量，先核对记录")
  }
  if (input.loadedPortfolioId !== FROZEN_COMBO.portfolioId) {
    errors.push(
      "装载出的 portfolio 内容身份与冻结记录不一致："
        + `装载 ${input.loadedPortfolioId}，冻结 ${FROZEN_COMBO.portfolioId}`,
    )
  }
  return errors
}

/** 求解器开启配置的合法性自检（越界预算、未知键一律拒绝，不做就近取整） */
export function solverConfigErrors(): string[] {
  const parsed = parseTurnSolverOptions(TURN_SOLVER_ON_RAW)
  if (parsed.options === null) return parsed.errors.map((error) => `求解器配置非法：${error}`)
  const errors: string[] = []
  if (parsed.options.maxDepth !== TURN_SOLVER_LIMITS.maxDepth.max) {
    errors.push(`maxDepth 应为硬上限 ${TURN_SOLVER_LIMITS.maxDepth.max}`)
  }
  if (parsed.options.maxNodes !== TURN_SOLVER_LIMITS.maxNodes.max) {
    errors.push(`maxNodes 应为硬上限 ${TURN_SOLVER_LIMITS.maxNodes.max}`)
  }
  return errors
}

// ── 统计读数 ─────────────────────────────────────────────────────────────

export interface Interval {
  readonly low: number
  readonly high: number
}

/**
 * Wilson 95% 区间（k 次成功 / n 次试验）。端点按 n=0 返回 null，调用方必须显式处理「没有
 * 样本」而不是把 null 当 0 读。
 */
export function wilson95(k: number, n: number, z = 1.959963984540054): Interval | null {
  if (!Number.isFinite(k) || !Number.isFinite(n) || n <= 0) return null
  const p = k / n
  const z2 = z * z
  const denominator = 1 + z2 / n
  const centre = (p + z2 / (2 * n)) / denominator
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) }
}

/** 逐局得分：胜 1、平 0.5、负 0（口径写进报告） */
export function scoreOf(outcome: "win" | "loss" | "draw"): number {
  if (outcome === "win") return 1
  if (outcome === "loss") return 0
  return 0.5
}

/** 确定性伪随机源（bootstrap 用；同种子重跑必须得到同一区间） */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface ClusterBootstrapInput {
  /** 每个配对单元（cluster = 种子）一个配对差值；长度 = cluster 数 */
  readonly perClusterDelta: readonly number[]
  readonly replicates?: number
  readonly seed?: number
}

/**
 * 配对差值的区间：以配对单元（种子）为重采样单位做 cluster bootstrap，取百分位区间。
 * 以种子为重采样单位而不是以单局为单位，是因为同一种子的两个座次局不独立；按局重采样会
 * 把区间算窄。
 */
export function pairedClusterBootstrap(input: ClusterBootstrapInput): Interval | null {
  const deltas = input.perClusterDelta
  if (deltas.length === 0) return null
  const replicates = input.replicates ?? 2000
  const random = mulberry32(input.seed ?? 20261210)
  const means: number[] = []
  for (let r = 0; r < replicates; r += 1) {
    let sum = 0
    for (let i = 0; i < deltas.length; i += 1) {
      const index = Math.floor(random() * deltas.length)
      sum += deltas[Math.min(index, deltas.length - 1)]!
    }
    means.push(sum / deltas.length)
  }
  means.sort((a, b) => a - b)
  const lo = means[Math.floor(0.025 * (means.length - 1))]!
  const hi = means[Math.floor(0.975 * (means.length - 1))]!
  return { low: lo, high: hi }
}

/**
 * McNemar 精确双侧检验（只看不一致的配对：开启臂独胜 b 次、关闭臂独胜 c 次）。
 * 一致配对（两臂同胜或同负）不提供关于两臂差异的信息，因此不进分母。
 */
export function mcnemarExactTwoSided(b: number, c: number): number | null {
  const n = b + c
  if (n === 0) return null
  const logFactorial = (x: number): number => {
    let acc = 0
    for (let i = 2; i <= x; i += 1) acc += Math.log(i)
    return acc
  }
  const logPmf = (k: number): number => logFactorial(n) - logFactorial(k) - logFactorial(n - k) - n * Math.log(2)
  const observed = logPmf(Math.min(b, c))
  let total = 0
  for (let k = 0; k <= n; k += 1) {
    const pmf = logPmf(k)
    if (pmf <= observed + 1e-12) total += Math.exp(pmf)
  }
  return Math.min(1, total)
}

// ── 逐局读数与求解器归因 ──────────────────────────────────────────────────

/** plan_trace.json 里与本次读数相关的条目字段（其余字段不读，避免把大产物整份搬进内存结论） */
export interface TraceEntryView {
  readonly seq: number
  readonly round: number
  readonly turn: number
  readonly method: string
  readonly actionCase: string | null
  /** 打出的卡牌定义 ID（playCard 才有） */
  readonly cardDefId: number | null
  /** 施放的技能定义 ID（useSkill 才有） */
  readonly skillDefId: number | null
  readonly diceSpent: number
  readonly ruleScope: string | null
  readonly rulePriority: number | null
  readonly ruleReason: string | null
  readonly layer: string | null
  readonly intentId: string | null
  readonly solverDecision: string | null
  readonly solverVersion: number | null
  readonly solverIntentId: string | null
  readonly solverLayer: string | null
  /** 该条目里 guards 的 block 次数（否决类干预；rule_chain 也可能是干预） */
  readonly solverGuardBlocks: number
  /** 该条目里 guards 的 allow 与 abstain 次数（不改变决策，不计入干预） */
  readonly solverGuardPasses: number
  /** 求解器证明状态（证书不可用时要单列，不能当成没接管） */
  readonly solverProofStatus: string | null
  /**
   * 该条目里 guards 的逐条明细。机会分母要用它：被否决或弃权的候选牌不会再出现在
   * played 记录里，只靠「曾打出该牌」会漏掉这些机会。
   */
  readonly solverGuards: readonly {
    readonly cardDefId: number
    readonly decision: string
    readonly candidateIndex: number | null
    readonly proposedByKey: string | null
  }[]
  /** 实际动作 + 参数 + 骰支付 的规范键（只含行为本身，不含任何归因或记录字段） */
  readonly actionKey: string
  /** 提出该动作的归因键（scope/priority/layer/layerLabel/intentId），与 guard 的 proposedBy 同构 */
  readonly proposedByKey: string
  /** 玩家视角公共状态的短哈希（lean 为 sigHash，full 由 stateSignature 复算） */
  readonly stateKey: string | null
}

/**
 * 求解器归因。
 *
 * 三档必须分开数，混起来会把「只否决」的臂误判成没干活：
 * 1. `solverEntries`：条目里出现 tacticalSolver 的数量（求解器求过值）；
 * 2. `solverTakeovers`：求解器直接改选动作的条目（decision 为 lethal 或 initiative）；
 * 3. `solverGuardBlocks`：guards 里 decision=block 的次数。被否决的候选已从候选集里拿掉，
 *    最终决策仍由规则链给出（decision=rule_chain），但候选集被改过，属于干预。
 * `solverInterventions` = 2 与 3 覆盖到的条目数，判定「是否需要判 inactive」只能用它。
 *
 * guards 里的 allow 与 abstain 不改变候选集，不计入干预。
 */
export interface TraceAttribution {
  readonly solverEntries: number
  readonly solverTakeovers: number
  readonly solverGuardBlocks: number
  readonly solverGuardPasses: number
  readonly solverInterventions: number
  readonly byDecision: Readonly<Record<string, number>>
  readonly takeoverTargets: readonly { readonly intentId: string; readonly layer: string }[]
}

export function attributionOf(entries: readonly TraceEntryView[]): TraceAttribution {
  const byDecision: Record<string, number> = {}
  const targets = new Map<string, { intentId: string; layer: string }>()
  let solverEntries = 0
  let solverTakeovers = 0
  let solverGuardBlocks = 0
  let solverGuardPasses = 0
  let solverInterventions = 0
  for (const entry of entries) {
    if (entry.solverDecision === null) continue
    solverEntries += 1
    byDecision[entry.solverDecision] = (byDecision[entry.solverDecision] ?? 0) + 1
    const changedSelection = entry.solverDecision !== "rule_chain"
    if (changedSelection) solverTakeovers += 1
    solverGuardBlocks += entry.solverGuardBlocks
    solverGuardPasses += entry.solverGuardPasses
    if (changedSelection || entry.solverGuardBlocks > 0) solverInterventions += 1
    if (entry.solverIntentId !== null) {
      targets.set(`${entry.solverIntentId}|${entry.solverLayer ?? ""}`, {
        intentId: entry.solverIntentId,
        layer: entry.solverLayer ?? "",
      })
    }
  }
  return { solverEntries, solverTakeovers, solverGuardBlocks, solverGuardPasses, solverInterventions, byDecision, takeoverTargets: [...targets.values()] }
}

/** 序列拼接分隔符（避免 "ab"+"c" 与 "a"+"bc" 撞哈希） */
const SEP_NEWLINE = String.fromCharCode(10)

/**
 * 单个决策点的行为指纹。只取行为本身与玩家可见局面的变化，完全不含归因与记录字段。
 *
 * 纳入：回合、回合内拍序、决策方法、动作种类、动作身份（含目标、自动选骰、费用）、骰支付、
 * 公共状态短哈希（lean 的 sigHash）。
 * 排除：matchedRule、intent 与 intentVerdict、tacticalSolver 的全部字段（含 proofStatus、
 * proofBlockers、guards、nodesSpent）、notes、thenMiss、decisionView、phaseId、candidateCount、
 * infoFlow、mulligan 这类只用于解释或记账的字段。
 *
 * 为什么要这样切：同一动作在两臂上可能被归给不同的规则、或一臂记录了求解器求值而另一臂没有。
 * 这些差别不改变对局走向，把它们算进指纹会把「动作完全相同」的两臂误报成已经分叉。
 */
export function decisionFingerprintOf(entry: TraceEntryView): string {
  return sha256OfBytes(canonicalJson({
    round: entry.round,
    turn: entry.turn,
    method: entry.method,
    action: entry.actionKey,
    state: entry.stateKey,
  }))
}

/**
 * 决策序列摘要：逐条目取行为指纹再整体哈希。只反映「打了什么、付了多少、局面到哪」，
 * 不反映归因与记录差异，因此可以安全地用于两臂比对与同臂复跑比对。
 */
export function decisionDigestOf(entries: readonly TraceEntryView[]): string {
  return sha256OfBytes(entries.map(decisionFingerprintOf).join(SEP_NEWLINE))
}

/**
 * 首个行为分歧的条目序号；行为完全一致返回 null。
 * 条目数不同也算分歧（少一个决策点就是走了不同的路）。
 */
export function firstDivergenceOf(
  a: readonly TraceEntryView[],
  b: readonly TraceEntryView[],
): number | null {
  const limit = Math.min(a.length, b.length)
  for (let i = 0; i < limit; i += 1) {
    if (decisionFingerprintOf(a[i]!) !== decisionFingerprintOf(b[i]!)) return a[i]!.seq
  }
  return a.length === b.length ? null : limit
}

/** 行为序列完全相同（用于同臂复跑的可复现判据） */
export function sameBehaviorOf(a: readonly TraceEntryView[], b: readonly TraceEntryView[]): boolean {
  return firstDivergenceOf(a, b) === null
}

// ── 诚实性判定 ───────────────────────────────────────────────────────────

export type ComparisonVerdict =
  | "comparable"
  | "inconclusive-solver-inactive"
  | "inconclusive-missing-arm"
  | "inconclusive-no-pairs"

export interface ComparisonClassification {
  readonly verdict: ComparisonVerdict
  /** 报告里对这一判定的中文说明；禁止在 verdict 非 comparable 时给出收益结论 */
  readonly statement: string
}

/**
 * 对照结论的分类。求解器一次都没接管时，胜率差只能描述「这次没有可观测的接管」，
 * 不能写成「求解器没有收益」，更不能写成「零误差」。
 */
export function classifyComparison(input: {
  /** 干预数 = 改选动作 + guards 否决覆盖到的条目；只有它为零才允许判 inactive */
  readonly solverInterventions: number
  readonly solverTakeovers: number
  readonly solverGuardBlocks: number
  readonly pairedClusters: number
  readonly armsPresent: readonly string[]
  readonly expectedArms: readonly string[]
}): ComparisonClassification {
  if (input.armsPresent.length < input.expectedArms.length) {
    const missing = input.expectedArms.filter((arm) => !input.armsPresent.includes(arm))
    return {
      verdict: "inconclusive-missing-arm",
      statement: `缺少臂的读数（${missing.join("、")}），配对比较不成立；本报告只记录已有产物，不给收益结论`,
    }
  }
  if (input.pairedClusters === 0) {
    return {
      verdict: "inconclusive-no-pairs",
      statement: "没有任何完整配对单元，无法比较；本报告只记录已有产物，不给收益结论",
    }
  }
  if (input.solverInterventions === 0) {
    return {
      verdict: "inconclusive-solver-inactive",
      statement:
        "开启臂全程没有出现求解器干预（既没有改选动作，也没有 guards 否决）：两臂的胜率差不能归因于求解器，"
        + "既不能写成「求解器没有收益」，也不能写成「零误差」；需要先确认求解器在该实现下确实会干预",
    }
  }
  const parts: string[] = []
  if (input.solverTakeovers > 0) parts.push(`改选动作 ${input.solverTakeovers} 次`)
  if (input.solverGuardBlocks > 0) parts.push(`guards 否决 ${input.solverGuardBlocks} 次`)
  return {
    verdict: "comparable",
    statement: `观测到 ${input.solverInterventions} 个决策点被求解器干预（${parts.join("，")}），两臂读数可作配对比较；`
      + "结论只覆盖已观测的干预类型，只有否决的干预也算干预",
  }
}

// ── 费用估算 ─────────────────────────────────────────────────────────────

export interface FourArmCostArmEstimate {
  readonly armId: string
  readonly baseReferenceArm: string
  readonly gamesUpperBound: number
  readonly capsCalls: number
  readonly capsTokens: number
  /** 按参考臂的每局结算价等比例外推的结算额（人民币） */
  readonly projectionSettledCny: number
  /** 按参考臂的每局承诺上限等比例外推的承诺额（人民币） */
  readonly projectionCommittedCny: number
  /** 该臂的人民币硬上限（审批时不可越过的值） */
  readonly hardCapCny: number
}

export interface FourArmCostEstimate {
  readonly reference: { readonly source: string; readonly lines: string }
  readonly arms: readonly FourArmCostArmEstimate[]
  readonly total: {
    readonly gamesUpperBound: number
    readonly projectionSettledCny: number
    readonly projectionCommittedCny: number
    readonly hardCapCny: number
  }
  readonly notes: readonly string[]
}

/** 六位小数取整（与既有台账的记账精度一致） */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6
}

/**
 * 四臂费用估算。做法只有一步：取参考臂的每局结算额与每局承诺额，按新臂的计划局数等比例
 * 外推，再与硬上限并列给出。这里给的是**外推**，不是预测，也不是已发生支出；正式开跑前
 * 的费用承诺由审批环节按硬上限确认。
 */
export function estimateFourArmCost(input?: {
  readonly gamesUpperBoundPerArm?: number
  readonly hardCapCnyPerArm?: number
  readonly baseReferenceArm?: string
}): FourArmCostEstimate {
  const gamesUpperBound = input?.gamesUpperBoundPerArm ?? FOUR_ARM_BUDGET.gamesUpperBoundPerArm
  const hardCapCny = input?.hardCapCnyPerArm ?? FOUR_ARM_BUDGET.hardCapCnyPerArm
  const baseReferenceArm = input?.baseReferenceArm ?? "v3-me-mental"
  const reference = V3_COST_REFERENCE.arms[baseReferenceArm as keyof typeof V3_COST_REFERENCE.arms]
  if (reference === undefined) throw new Error(`费用参考里没有臂 ${baseReferenceArm}`)
  const settledPerGame = reference.cnySettled / reference.games
  const committedPerGame = reference.cnyCommitted / reference.games
  const arms: FourArmCostArmEstimate[] = FOUR_ARMS.map((arm) => ({
    armId: arm.id,
    baseReferenceArm,
    gamesUpperBound,
    capsCalls: FOUR_ARM_BUDGET.capsCalls,
    capsTokens: FOUR_ARM_BUDGET.capsTokens,
    projectionSettledCny: round6(settledPerGame * gamesUpperBound),
    projectionCommittedCny: round6(committedPerGame * gamesUpperBound),
    hardCapCny,
  }))
  return {
    reference: { source: V3_COST_REFERENCE.source, lines: V3_COST_REFERENCE.sourceLines },
    arms,
    total: {
      gamesUpperBound: gamesUpperBound * arms.length,
      projectionSettledCny: round6(arms.reduce((sum, arm) => sum + arm.projectionSettledCny, 0)),
      projectionCommittedCny: round6(arms.reduce((sum, arm) => sum + arm.projectionCommittedCny, 0)),
      hardCapCny: hardCapCny * arms.length,
    },
    notes: [
      `外推基数：${baseReferenceArm} 的 ${reference.games} 局、结算 ¥${reference.cnySettled}、承诺 ¥${reference.cnyCommitted}`,
      "单价只来自该参考臂，未使用缓存命中率差异做修正；因此这是同一档预算下的量级参考，不是本轮预测",
      `硬上限按每臂 ¥${hardCapCny} 计，四臂合计 ¥${hardCapCny * arms.length}；V3 正式实验四臂合计硬上限为 ¥${V3_COST_REFERENCE.total.hardCapCny}（单线臂 ¥20、种群臂 ¥22）`,
      "本估算不含任何已发生支出；正式开跑前须单独审批并以上表硬上限为止损",
    ],
  }
}

// ── 已披露路径的离线对照（三种机制，预声明）────────────────────────────────

/**
 * 已披露路径。案例来自提案点名的封存池对局：同一冻结组合、同一对手、同一原始种子、同一座次。
 * 只用于复跑核对，不作为新评价样本，也不进入配对统计；不扩展到其他封存池场次。
 */
export const DISCLOSED_CASE = {
  id: "h-train-game-0001",
  pool: "H",
  opponentId: "train",
  seed: 352858113,
  planSide: 0 as const,
  /** 存档 trace 顶层记录的路由与执行计划（核对复跑是否同一 matchup） */
  expectedRouting: "single:train",
  expectedExecutedPlanId: "15d4ea34f63f",
  archiveTracePath: `${FROZEN_SOURCE_ROOT}/analysis/heldout/0b68bed1ab0ea9ce46338ca6ddca3b24ec28e80b153a3db75ab9a0634473bed7/runs/0b68bed1ab0ea9ce-train/game-0001/plan_trace.json`,
} as const

/**
 * 预声明的机制判定。三个机制都读自同一条已披露路径的同一侧 trace，互不替代，也不外推到
 * 其他场次。
 *
 * 每个机制都写明机会条件（分母）与命中条件（分子）。机会条件不成立时记 opportunity-absent，
 * 不能当成「已纠正」；机会条件成立而形态未出现才记 not-observed。
 *
 * 第三个机制是负对照：延后投资确实兑付时不算失误。它存在的意义是防止把「低血前台打延后牌」
 * 一律当错误拦截，正是提案点名的防误杀反例。
 */
export type ControlMechanismSpec =
  | {
    readonly id: string
    readonly round: number
    readonly kind: "mistake"
    /** 机会条件：该轮打出这张牌即为一次机会 */
    readonly opportunityPlayCardDefId: number
    /** 命中条件：紧随其后的动作种类 */
    readonly followedByActionCase: string
    readonly note: string
  }
  | {
    readonly id: string
    readonly round: number
    readonly kind: "mistake"
    /** 机会条件：该轮意图处于激活状态的决策点数 */
    readonly opportunityIntentId: string
    /** 命中条件：该意图激活时仍选了这张技能（雷神普攻） */
    readonly occurrenceSkillDefId: number
    readonly note: string
  }
  | {
    readonly id: string
    readonly round: number
    readonly kind: "negative-control"
    /** 机会条件：该轮打出这张延后投资牌 */
    readonly opportunityPlayCardDefId: number
    /** 兑付条件：后续轮次出现该角色前缀的爆发技能 */
    readonly settleRound: number
    readonly settleSkillPrefix: string
    readonly note: string
  }

export const CONTROL_MECHANISMS: readonly ControlMechanismSpec[] = [
  {
    id: "r1-dice-generation-then-end",
    round: 1,
    kind: "mistake",
    opportunityPlayCardDefId: 330002,
    followedByActionCase: "declareEnd",
    note: "R1 打出磐岩盟契（0 骰、生成 2 枚不同基础元素骰）后立即宣布结束，浪费本次生成的骰子",
  },
  {
    id: "r2-intent-active-still-normal-attack",
    round: 2,
    kind: "mistake",
    opportunityIntentId: "water_burst_race",
    occurrenceSkillDefId: 14071,
    note: "R2 水债斩杀意图处于激活状态，仍选了雷神普攻（14071），未切到冰系爆发轴",
  },
  {
    id: "r4-delayed-investment-settled",
    round: 4,
    kind: "negative-control",
    opportunityPlayCardDefId: 331802,
    settleRound: 5,
    /**
     * 兑付判据用技能定义 ID 前缀，取自存档实测：R5 打出 11073，该技能属于角色 1107，
     * 末位 3 表示爆发（同角色 1407 的 14071 普攻 / 14072 战技 / 14073 爆发同构）。
     * 注意 1104 是 R3、R4 切人的目标角色，不是这条爆发所属角色，两者不能混。
     */
    settleSkillPrefix: "1107",
    note: "R4 打出岩与契约（下回合 3 枚万能骰），R5 由角色 1107 开出爆发（11073）⇒ 延后投资确实兑付，不算失误",
  },
]

/** 单个机制在一条决策序列上的读数 */
export interface MechanismReading {
  readonly id: string
  readonly kind: "mistake" | "negative-control"
  readonly round: number
  /** 分母：该轮满足机会条件的决策点数 */
  readonly opportunities: number
  /** 分子：命中该形态的次数 */
  readonly occurrences: number
  /** 负对照专用：延后投资已兑付为 true；未兑付为 false；没有机会为 null */
  readonly settled: boolean | null
  readonly status: "observed" | "not-observed" | "opportunity-absent"
  /**
   * 机会身份清单。两臂要判「同一机会条件」时，比的是这些键有没有交集，
   * 而不是各自的机会数是否相等：被否决的牌不会出现在 played 里，但机会确实存在。
   */
  readonly opportunityKeys: readonly string[]
  readonly evidence: readonly {
    readonly seq: number
    readonly round: number
    readonly actionCase: string
    readonly cardDefId: number | null
    readonly skillDefId: number | null
    readonly reason: string | null
  }[]
}

/**
 * 机会身份键 = 公开决策点 + 归因。两部分都不含决策结果，所以「打出」与「否决」能配上：
 * 同一决策点上，关闭臂打出该牌、开启臂被 guard 否决，两边的键相同。
 *
 * 决策点优先用公共状态短哈希（sigHash）：即便两臂条目序号发生位移，只要面对同一个公开局面
 * 就得到同一个键。没有状态哈希时退回条目序号，并把退路写进键里便于事后识别。
 * 候选序号与 decision 不进键：前者在两臂取值不同（被打出动作的下标 vs 候选下标），后者正是
 * 要比对的结果。
 */
export function opportunityKeyOf(entry: TraceEntryView, proposedByKey: string): string {
  const point = entry.stateKey === null ? "seq:" + String(entry.seq) : "state:" + entry.stateKey
  return point + "|attr:" + proposedByKey
}

function skillDefIdOf(entry: TraceEntryView): number | null {
  return entry.skillDefId
}

function cardDefIdOf(entry: TraceEntryView): number | null {
  return entry.cardDefId
}

/** 把一条决策序列按预声明机制求值（纯函数，不读盘） */
export function evaluateMechanism(
  entries: readonly TraceEntryView[],
  spec: ControlMechanismSpec,
): MechanismReading {
  const evidence: MechanismReading["evidence"][number][] = []
  if (spec.kind === "mistake" && "opportunityIntentId" in spec) {
    let opportunities = 0
    let occurrences = 0
    const opportunityKeys: string[] = []
    for (const entry of entries) {
      if (entry.round !== spec.round) continue
      if (entry.method !== "action") continue
      if (entry.intentId !== spec.opportunityIntentId) continue
      opportunities += 1
      opportunityKeys.push(opportunityKeyOf(entry, entry.proposedByKey))
      if (skillDefIdOf(entry) === spec.occurrenceSkillDefId) {
        occurrences += 1
        evidence.push({
          seq: entry.seq, round: entry.round, actionCase: entry.actionCase ?? "",
          cardDefId: cardDefIdOf(entry), skillDefId: skillDefIdOf(entry), reason: entry.ruleReason,
        })
      }
    }
    return {
      id: spec.id, kind: spec.kind, round: spec.round, opportunities, occurrences, settled: null,
      status: opportunities === 0 ? "opportunity-absent" : occurrences > 0 ? "observed" : "not-observed",
      opportunityKeys,
      evidence,
    }
  }

  // 两类以「这张牌是否被摆上桌面」为机会条件的机制
  const playCardDefId = (spec as { opportunityPlayCardDefId: number }).opportunityPlayCardDefId
  let opportunities = 0
  let occurrences = 0
  let settled: boolean | null = null
  const opportunityKeys: string[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!
    if (entry.round !== spec.round) continue
    const played = cardDefIdOf(entry) === playCardDefId
    // 求解器否决或弃权过的候选牌不会再出现在 played 里，但它同样是这个机制的一次机会。
    // guard 自带 candidateIndex 与 proposedBy，用它们做机会身份，避免把「被否决」误读成
    // 「这次机会没出现」。
    //
    // 一个决策点只算一次机会：打出与 guard 记的是同一件事，不能重复计数。机会身份用
    // seq 主干，两臂因此在同一决策点上得到同一个键；guard 的候选定位作为附加信息挂在同一键后，
    // 保证「否决但没打出」的情形仍能被两臂对上。
    const guarded = entry.solverGuards.filter((guard) => guard.cardDefId === playCardDefId)
    if (played) {
      opportunities += 1
      opportunityKeys.push(opportunityKeyOf(entry, entry.proposedByKey))
    } else if (guarded.length > 0) {
      opportunities += 1
      // 否决与打出要能配对：键只由「公开决策点 + 归因」决定，不含候选序号与决策结果。
      // 候选序号是同一决策点内部的定位，两臂的取值本来就可能不同（打出的下标 vs 候选下标），
      // 把它放进键会让 played 与 block 永远不相交。
      const guard = guarded[0]!
      opportunityKeys.push(opportunityKeyOf(entry, guard.proposedByKey ?? ""))
    } else {
      continue
    }
    if (!played) continue
    if (spec.kind === "mistake") {
      const next = entries[i + 1]
      if (next !== undefined && next.round === entry.round && next.actionCase === spec.followedByActionCase) {
        occurrences += 1
        evidence.push({
          seq: entry.seq, round: entry.round, actionCase: entry.actionCase ?? "",
          cardDefId: cardDefIdOf(entry), skillDefId: skillDefIdOf(entry), reason: entry.ruleReason,
        })
      }
      continue
    }
    // 负对照：看后续轮次有没有该角色前缀的爆发
    // 该角色前缀 + 末位 3（爆发）。两个条件都要，光有前缀会把普攻也算成兑付。
    const settledHere = entries.some((later) => later.round >= spec.settleRound
      && later.method === "action"
      && skillDefIdOf(later) !== null
      && String(skillDefIdOf(later)).startsWith(spec.settleSkillPrefix)
      && String(skillDefIdOf(later)).endsWith("3"))
    if (settledHere) {
      occurrences += 1
      evidence.push({
        seq: entry.seq, round: entry.round, actionCase: entry.actionCase ?? "",
        cardDefId: cardDefIdOf(entry), skillDefId: skillDefIdOf(entry), reason: entry.ruleReason,
      })
    }
    settled = settledHere
  }
  return {
    id: spec.id, kind: spec.kind, round: spec.round, opportunities, occurrences,
    settled,
    status: opportunities === 0
      ? "opportunity-absent"
      : spec.kind === "mistake"
        ? (occurrences > 0 ? "observed" : "not-observed")
        : (settled === true ? "observed" : "not-observed"),
    opportunityKeys,
    evidence,
  }
}

// ── 运行时源清单（区分不同批次的真实执行代码）──────────────────────────────

export const RUNTIME_SOURCE_MANIFEST_SCHEMA = "v4-pairing-runtime-source-manifest/1"

/**
 * 会进入真实执行的服务端源文件清单（相对 packages/gi-agent）。
 *
 * 刻意写成显式清单而不是目录遍历：一是清单本身要能被评审逐行核对，二是遍历会把
 * 依赖、产物和测试一起卷进来。测试文件一律不入清单。
 *
 * 缺文件不跳过、不报错，记 null 并在 missing 里列出，让清单如实反映当时的树。
 */
export const RUNTIME_SOURCE_FILES: readonly { readonly group: string; readonly path: string }[] = [
  { group: "plan-execution", path: "src/runtime/plan-oneshot/plan-player-io.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/batch-runner.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/portfolio.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/trace.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/end-phase-engine.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/end-phase-settlement.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/fields.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/rule-chain.ts" },
  { group: "plan-execution", path: "src/runtime/plan-oneshot/intent-machine.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/turn-solver.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/tactical-preview-lethal.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/tactical-public-engine.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/tactical-dice-slate.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/tactical-reroll.ts" },
  { group: "solver", path: "src/runtime/plan-oneshot/tactical-proof-rpc.ts" },
  { group: "guards", path: "src/runtime/plan-oneshot/tactical-hand-policy.ts" },
  { group: "guards", path: "src/runtime/plan-oneshot/tactical-card-guard.ts" },
  { group: "guards", path: "src/runtime/plan-oneshot/tactical-audit.ts" },
  { group: "certification", path: "../core/src/base/skill.ts" },
  { group: "certification", path: "../core/src/builder/skill.ts" },
  { group: "certification", path: "../core/src/builder/card.ts" },
  { group: "guards", path: "src/runtime/plan-oneshot/evolution/turn-solver-config.ts" },
  { group: "identity", path: "src/runtime/plan-oneshot/evolution/v4-behavior-id.ts" },
  { group: "driver", path: "scripts/ops/v4-turn-solver-pairing.ts" },
]

export interface RuntimeSourceManifest {
  readonly schema: typeof RUNTIME_SOURCE_MANIFEST_SCHEMA
  readonly createdAt: string
  readonly nodeVersion: string
  /** 按路径排序的逐文件哈希；缺失文件 sha256 为 null 并进 missing */
  readonly files: readonly { readonly group: string; readonly path: string; readonly sha256: string | null }[]
  readonly missing: readonly string[]
  /** 整份清单的合并哈希（只看有哈希的文件，按路径排序后拼接） */
  readonly manifestHash: string
  readonly note: string
}

/** 由路径与哈希表拼出清单内容（纯函数：不读盘，便于测试） */
export function runtimeSourceManifestOf(input: {
  readonly createdAt: string
  readonly nodeVersion: string
  readonly hashes: readonly { readonly group: string; readonly path: string; readonly sha256: string | null }[]
}): RuntimeSourceManifest {
  const files = [...input.hashes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const missing = files.filter((file) => file.sha256 === null).map((file) => file.path)
  const combined = files
    .filter((file) => file.sha256 !== null)
    .map((file) => file.path + " " + file.sha256)
    .join(String.fromCharCode(10))
  return {
    schema: RUNTIME_SOURCE_MANIFEST_SCHEMA,
    createdAt: input.createdAt,
    nodeVersion: input.nodeVersion,
    files,
    missing,
    manifestHash: sha256OfBytes(combined),
    note: "只记录执行期真实装载的服务端源文件；测试文件不入清单。此项不进入预注册哈希，"
      + "用途是区分不同批次的执行代码，不能替代冻结计划字节的核对。",
  }
}

/**
 * 是否允许写这份清单。已经跑完的批次绝不能被回填：那会让不同执行代码的读数看起来同源。
 */
export function mayWriteRuntimeSourceManifest(outRoot: string, alreadyRan: boolean): { ok: boolean; reason: string } {
  if (alreadyRan) {
    return { ok: false, reason: "目标目录已有运行产物：不回填，另开目录跑新样本" }
  }
  if (outRoot.replace(/\\/g, "/").toLowerCase().includes("pass1")) {
    return { ok: false, reason: "目标目录属于既有批次（pass1）：不回填，另开目录跑新样本" }
  }
  return { ok: true, reason: "" }
}

/** 读磁盘上清单里各文件的哈希并落成清单结构 */
export async function collectRuntimeSourceManifest(input: {
  readonly giRoot: string
  readonly createdAt: string
  readonly nodeVersion: string
}): Promise<RuntimeSourceManifest> {
  const hashes: { group: string; path: string; sha256: string | null }[] = []
  for (const file of RUNTIME_SOURCE_FILES) {
    const absolute = resolve(input.giRoot, file.path)
    const sha256 = existsSync(absolute) ? sha256OfBytes(await readFile(absolute)) : null
    hashes.push({ group: file.group, path: file.path, sha256 })
  }
  return runtimeSourceManifestOf({ createdAt: input.createdAt, nodeVersion: input.nodeVersion, hashes })
}
// ── 预注册 ───────────────────────────────────────────────────────────────

export interface PairingPrereg {
  readonly schema: typeof PAIRING_PREREG_SCHEMA
  readonly createdAt: string
  readonly frozen: {
    readonly arm: string
    readonly generation: number
    readonly ratedHash: string
    readonly behaviorId: string
    readonly dir: string
    readonly portfolio: { readonly path: string; readonly sha256: string; readonly portfolioId: string }
    /** 三个身份必须各自独立记录：语义身份（ratedHash）、候选身份（behaviorId）、内容身份（portfolioId） */
    readonly identities: {
      readonly semanticHash: string
      readonly checkpointBehaviorId: string
      readonly contentPortfolioId: string
    }
    readonly general: { readonly path: string; readonly sha256: string; readonly planId: string }
    readonly singles: readonly { readonly label: string; readonly path: string; readonly sha256: string; readonly planId: string }[]
    readonly gameVersion: string
    readonly ownDeckCode: string
  }
  readonly opponents: readonly { readonly id: string; readonly deckCode: string; readonly planPath: string; readonly planId: string; readonly planSha256: string }[]
  readonly arms: readonly { readonly id: string; readonly solverFingerprint: string; readonly behaviorIdVersion: number; readonly behaviorId: string }[]
  readonly seeds: { readonly poolId: string; readonly role: string; readonly used: readonly number[]; readonly warmup: readonly number[] }
  /**
   * 计量单位写清楚，避免把「调用次数」当「配对单元数」：
   * pairingUnits = 对手数 × 种子数（一个单元 = 同一对手同一原始种子的两座次两局）；
   * callsPerArm = pairingUnits（每臂每个单元一次调用，一次调用跑两局）；
   * gamesPerArm = pairingUnits × 2；totalGames = gamesPerArm × 臂数。
   */
  readonly matrix: {
    readonly opponents: number
    readonly seeds: number
    readonly arms: number
    readonly pairingUnits: number
    readonly callsPerArm: number
    readonly gamesPerArm: number
    readonly totalGames: number
    readonly warmupCalls: number
    readonly totalCalls: number
  }
  readonly budget: typeof FOUR_ARM_BUDGET
  readonly costEstimate: FourArmCostEstimate
  readonly scope: {
    readonly models: "none"
    readonly network: "none"
    readonly heldoutPool: "not-read; not-generated"
    readonly purpose: string
  }
}

/**
 * 预注册内容 = 开跑前必须固定下来的全部输入。执行模式要求 --approve 给出本对象的哈希前缀：
 * 审批的是这一份具体配置，改了任何一项就必须重新审批。
 */
export function preregOf(input: {
  readonly seeds: readonly number[]
  readonly arms: readonly ArmSolverIdentity[]
  readonly createdAt: string
}): PairingPrereg {
  // 臂数由调用方传入的身份清单决定（单一来源）：矩阵与身份不能各算一套
  const armCount = input.arms.length
  const pairingUnits = REFERENCE_OPPONENTS.length * input.seeds.length
  const callsPerArm = pairingUnits
  const totalCalls = pairingUnits * armCount + REFERENCE_OPPONENTS.length * armCount
  return {
    schema: PAIRING_PREREG_SCHEMA,
    createdAt: input.createdAt,
    frozen: {
      arm: FROZEN_COMBO.arm,
      generation: FROZEN_COMBO.generation,
      ratedHash: FROZEN_COMBO.ratedHash,
      behaviorId: FROZEN_COMBO.behaviorId,
      dir: FROZEN_COMBO.dir,
      portfolio: FROZEN_COMBO.portfolio,
      identities: {
        semanticHash: FROZEN_COMBO.ratedHash,
        checkpointBehaviorId: FROZEN_COMBO.behaviorId,
        contentPortfolioId: FROZEN_COMBO.portfolioId,
      },
      general: FROZEN_COMBO.general,
      singles: FROZEN_COMBO.singles,
      gameVersion: FROZEN_GAME_VERSION,
      ownDeckCode: FROZEN_OWN_DECK_CODE,
    },
    opponents: REFERENCE_OPPONENTS,
    arms: input.arms.map((identity) => ({
      id: identity.armId,
      solverFingerprint: identity.fingerprint,
      behaviorIdVersion: identity.behaviorIdVersion,
      behaviorId: identity.behaviorId,
    })),
    seeds: { poolId: DEV_SEED_POOL.id, role: DEV_SEED_POOL.role, used: input.seeds, warmup: WARMUP_SEEDS },
    matrix: {
      opponents: REFERENCE_OPPONENTS.length,
      seeds: input.seeds.length,
      arms: armCount,
      pairingUnits,
      callsPerArm,
      gamesPerArm: callsPerArm * 2,
      totalGames: callsPerArm * 2 * armCount,
      warmupCalls: REFERENCE_OPPONENTS.length * armCount,
      totalCalls,
    },
    budget: FOUR_ARM_BUDGET,
    costEstimate: estimateFourArmCost(),
    scope: {
      models: "none",
      network: "none",
      heldoutPool: "not-read; not-generated",
      purpose: "阶段四零模型的同树开/关求解器配对验证；不评估演化收益，不替代封存池评价",
    },
  }
}

/**
 * 预注册哈希：执行模式要求 --approve 与该值前 16 位一致。
 *
 * 生成时间不进入哈希。审批的对象是「冻结字节 + 两臂身份 + 种子清单 + 预算与费用外推」这一组
 * 输入，生成时间不是输入；把它算进去会让每次 dry-run 得到一个不同的哈希，审批值永远对不上。
 */
export function preregHashOf(prereg: PairingPrereg): string {
  const hashed = { ...prereg, createdAt: "" }
  return sha256OfBytes(JSON.stringify(hashed))
}


// ── 冻结字节核对 ─────────────────────────────────────────────────────────

export interface FrozenVerification {
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly layers: readonly { readonly route: string; readonly path: string; readonly sha256: string; readonly planId: string }[]
  readonly opponents: readonly { readonly id: string; readonly path: string; readonly sha256: string; readonly planId: string }[]
}

/**
 * 按预先钉住的 sha256 逐文件核对被测组合与三个对手计划。任何一项不符都进 errors，
 * 调用方必须拒绝开跑：换了计划字节就不再是同一棵冻结树，同树配对的前提消失。
 */
export async function verifyFrozenBytes(giRoot: string): Promise<FrozenVerification> {
  const errors: string[] = []
  const warnings: string[] = []
  const layers: FrozenVerification["layers"][number][] = []
  const opponents: FrozenVerification["opponents"][number][] = []

  const comboDir = resolve(giRoot, FROZEN_COMBO.dir)
  const checkLayer = async (route: string, path: string, expectedSha: string, expectedPlanId: string): Promise<void> => {
    const absolute = resolve(comboDir, path)
    if (!existsSync(absolute)) {
      errors.push(`冻结层缺失：${route} -> ${absolute}`)
      return
    }
    const identity = await planIdentityOf(absolute)
    if (identity.sha256 !== expectedSha) {
      errors.push(`冻结层字节不符：${route} 期望 sha256 ${expectedSha}，实为 ${identity.sha256}`)
    }
    if (identity.planId !== expectedPlanId) {
      errors.push(`冻结层 planId 不符：${route} 期望 ${expectedPlanId}，实为 ${identity.planId}`)
    }
    if (identity.deckCode !== FROZEN_OWN_DECK_CODE) {
      warnings.push(`冻结层 ${route} 的 context.deckCode 与己方牌组常量不一致（计划内 ${identity.deckCode.slice(0, 12)}…）`)
    }
    layers.push({ route, path: absolute, sha256: identity.sha256, planId: identity.planId })
  }

  await checkLayer("general", FROZEN_COMBO.general.path, FROZEN_COMBO.general.sha256, FROZEN_COMBO.general.planId)
  for (const single of FROZEN_COMBO.singles) {
    await checkLayer(`single:${single.label}`, single.path, single.sha256, single.planId)
  }
  const portfolioAbsolute = resolve(comboDir, FROZEN_COMBO.portfolio.path)
  if (!existsSync(portfolioAbsolute)) {
    errors.push(`组合清单缺失：${portfolioAbsolute}`)
  } else {
    const portfolioSha = sha256OfBytes(await readFile(portfolioAbsolute))
    if (portfolioSha !== FROZEN_COMBO.portfolio.sha256) {
      errors.push(`组合清单字节不符：期望 sha256 ${FROZEN_COMBO.portfolio.sha256}，实为 ${portfolioSha}`)
    }
  }

  for (const opponent of REFERENCE_OPPONENTS) {
    const absolute = resolve(giRoot, opponent.planPath)
    if (!existsSync(absolute)) {
      errors.push(`冻结对手计划缺失：${opponent.id} -> ${absolute}`)
      continue
    }
    const identity = await planIdentityOf(absolute)
    if (identity.sha256 !== opponent.planSha256) {
      errors.push(`冻结对手字节不符：${opponent.id} 期望 sha256 ${opponent.planSha256}，实为 ${identity.sha256}`)
    }
    if (identity.planId !== opponent.planId) {
      errors.push(`冻结对手 planId 不符：${opponent.id} 期望 ${opponent.planId}，实为 ${identity.planId}`)
    }
    opponents.push({ id: opponent.id, path: absolute, sha256: identity.sha256, planId: identity.planId })
  }

  return { errors, warnings, layers, opponents }
}

/**
 * 装载被测组合并做三项前置检查：
 * 1. portfolio 的路由键与冻结清单一致（single 只对 train 生效）；
 * 2. general 层必须声明 unknown_deck —— 只有它对任何对手都不含起草期假设，才允许同一棵树
 *    打三个对手；一旦变成 known_deck，对非该对手的配对就是错位，必须拒绝；
 * 3. single 层的 known_deck 必须等于它的路由对手牌组。
 */
export async function loadFrozenCombo(giRoot: string): Promise<{
  portfolio: ResolvedPortfolio
  errors: string[]
  warnings: string[]
}> {
  const errors: string[] = []
  const warnings: string[] = []
  const portfolioAbsolute = resolve(giRoot, FROZEN_COMBO.dir, FROZEN_COMBO.portfolio.path)
  const { portfolio, warnings: loadWarnings } = await loadPortfolioWithValidation(portfolioAbsolute)
  warnings.push(...loadWarnings)

  if (portfolio.generalId !== FROZEN_COMBO.general.planId) {
    errors.push(`装载后的 general planId ${portfolio.generalId} 与冻结记录 ${FROZEN_COMBO.general.planId} 不一致`)
  }
  const generalOpponentKind = (portfolio.general.context as { opponent?: { kind?: unknown } }).opponent?.kind
  if (generalOpponentKind !== "unknown_deck") {
    errors.push(
      `general 层的对手假设是 ${String(generalOpponentKind)}，不是 unknown_deck：`
        + "同一棵树打三个参照对手会构成对手错位，拒绝开跑",
    )
  }

  for (const single of portfolio.singles) {
    const frozen = FROZEN_COMBO.singles.find((candidate) => candidate.label === single.label)
    if (frozen === undefined) {
      errors.push(`装载出未在冻结清单登记的 single 层：${single.label}`)
      continue
    }
    if (single.opponentDeckCode !== frozen.opponentDeckCode) {
      errors.push(`single 层 ${single.label} 的路由牌组与冻结记录不一致`)
    }
    const kind = (single.plan.context as { opponent?: { kind?: string; deckCode?: string } }).opponent
    if (kind?.kind !== "known_deck" || kind.deckCode !== single.opponentDeckCode) {
      errors.push(`single 层 ${single.label} 的起草对手与实际路由对手不一致（按该对手起草的规则会整体失效）`)
    }
  }
  if (portfolio.singles.length !== FROZEN_COMBO.singles.length) {
    warnings.push(`装载出的 single 层数量 ${portfolio.singles.length} 与冻结清单 ${FROZEN_COMBO.singles.length} 不一致`)
  }
  return { portfolio, errors, warnings }
}

// ── 逐局读取 ─────────────────────────────────────────────────────────────

/** 从不落盘的 summary 行与 plan_trace.json 读出本次 driver 需要的字段 */
export interface LoadedGame {
  readonly gameId: string
  readonly seed: number
  readonly planSide: 0 | 1
  readonly winner: 0 | 1 | null
  readonly rounds: number
  readonly tracePath: string
  readonly entries: readonly TraceEntryView[]
  readonly attribution: TraceAttribution
  readonly digest: string
}

function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function numberOf(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function numberOfOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null
}

/**
 * 规范 JSON：对象键递归排序，用于把「同样的动作」算成同一个键。
 * 不能用 JSON.stringify 直接比：键序不同会得到不同字符串，但那不是行为差异。
 */
export function canonicalJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize)
    const record = asRecordOrNull(input)
    if (record === null) return input
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, normalize(record[key])]))
  }
  return JSON.stringify(normalize(value))
}

/** guards 的逐条明细（缺字段一律置 null，不猜） */
function guardDetailsOf(guards: unknown): {
  cardDefId: number
  decision: string
  candidateIndex: number | null
  proposedByKey: string | null
}[] {
  if (!Array.isArray(guards)) return []
  const details: { cardDefId: number; decision: string; candidateIndex: number | null; proposedByKey: string | null }[] = []
  for (const guard of guards) {
    const record = asRecordOrNull(guard)
    if (record === null) continue
    const cardDefId = numberOfOrNull(record.cardDefId)
    if (cardDefId === null) continue
    const proposedBy = asRecordOrNull(record.proposedBy)
    details.push({
      cardDefId,
      decision: stringOrNull(record.decision) ?? "",
      candidateIndex: numberOfOrNull(record.candidateIndex),
      proposedByKey: proposedBy === null ? null : canonicalJson(proposedBy),
    })
  }
  return details
}

/** 公共状态键：lean 用 sigHash；full 用 stateSignature 的哈希。两者都没有则 null。 */
function stateKeyOf(entry: Record<string, unknown>): string | null {
  const sigHash = stringOrNull(entry.sigHash)
  if (sigHash !== null) return sigHash
  const signature = stringOrNull(entry.stateSignature)
  if (signature === null) return null
  return sha256OfBytes(signature).slice(0, 16)
}

/** 统计 guards 里某个 decision 的次数（guards 缺失或形状不对都当 0，不猜） */
function countGuardDecision(guards: unknown, decision: "block" | "allow" | "abstain"): number {
  if (!Array.isArray(guards)) return 0
  let count = 0
  for (const guard of guards) {
    const record = asRecordOrNull(guard)
    if (record !== null && record.decision === decision) count += 1
  }
  return count
}

/** 把 plan_trace.json 的条目投影成 TraceEntryView（只取与决策归因相关的字段） */
export function projectTraceEntry(raw: unknown): TraceEntryView | null {
  const entry = asRecordOrNull(raw)
  if (entry === null) return null
  const chosen = asRecordOrNull(entry.chosen)
  const rule = asRecordOrNull(entry.matchedRule)
  const solver = asRecordOrNull(entry.tacticalSolver)
  const initiative = asRecordOrNull(solver?.initiative)
  const intent = asRecordOrNull(entry.intent)
  return {
    seq: numberOf(entry.seq, -1),
    round: numberOf(entry.round, -1),
    turn: numberOf(entry.turn, -1),
    method: stringOrNull(entry.method) ?? "",
    actionCase: stringOrNull(chosen?.actionCase),
    cardDefId: numberOfOrNull(asRecordOrNull(chosen?.actionIdentity)?.cardDefinitionId),
    skillDefId: numberOfOrNull(asRecordOrNull(chosen?.actionIdentity)?.skillDefinitionId),
    diceSpent: numberOf(chosen?.diceSpent, 0),
    ruleScope: stringOrNull(rule?.scope),
    rulePriority: typeof rule?.priority === "number" ? rule.priority : null,
    ruleReason: stringOrNull(rule?.reason),
    layer: stringOrNull(rule?.layer),
    intentId: stringOrNull(rule?.intentId) ?? stringOrNull(intent?.id),
    solverDecision: stringOrNull(solver?.decision),
    solverVersion: typeof solver?.version === "number" ? solver.version : null,
    solverIntentId: stringOrNull(initiative?.intentId),
    solverLayer: stringOrNull(initiative?.layer),
    solverGuardBlocks: countGuardDecision(solver?.guards, "block"),
    solverGuardPasses: countGuardDecision(solver?.guards, "allow") + countGuardDecision(solver?.guards, "abstain"),
    solverProofStatus: stringOrNull(solver?.proofStatus),
    solverGuards: guardDetailsOf(solver?.guards),
    // 整份 chosen 原样纳入：除掉牌动作外，mulligan 的 removedDefIds、切人/选出战角色的
    // targetDefId、动作身份里的目标与自动选骰都在这里，逐个挑字段会漏。
    actionKey: canonicalJson(chosen ?? null),
    // 提出该动作的归因（与 guard 的 proposedBy 同构），用于把「打出」与「否决」配对到同一次机会
    proposedByKey: canonicalJson({
      scope: rule?.scope ?? null,
      priority: rule?.priority ?? null,
      layer: rule?.layer ?? null,
      layerLabel: rule?.layerLabel ?? null,
      intentId: rule?.intentId ?? null,
    }),
    stateKey: stateKeyOf(entry),
  }
}

/** 读一局的 plan_trace.json 并投影；文件缺失或条目为空都记 warning，不编造读数 */
export async function loadGameTrace(path: string): Promise<{ entries: TraceEntryView[]; warnings: string[] }> {
  const warnings: string[] = []
  if (!existsSync(path)) return { entries: [], warnings: [`trace 缺失：${path}`] }
  const parsed = JSON.parse(await readFile(path, "utf-8")) as unknown
  const record = asRecordOrNull(parsed)
  const rawEntries = Array.isArray(record?.entries) ? record.entries : []
  if (rawEntries.length === 0) warnings.push(`trace 没有决策条目：${path}`)
  const entries: TraceEntryView[] = []
  for (const raw of rawEntries) {
    const projected = projectTraceEntry(raw)
    if (projected !== null) entries.push(projected)
  }
  return { entries, warnings }
}

// ── 单次配对执行 ─────────────────────────────────────────────────────────

export interface CallResult {
  readonly call: PairingCall
  readonly outDir: string
  readonly wallMs: number
  readonly perGameMs: number
  readonly games: readonly LoadedGame[]
  readonly warnings: readonly string[]
}

/**
 * 跑一个配对单元（同一对手、同一原始种子、两个座次各一局），并读回两局的决策条目。
 * 每个调用都重新装载计划与对手，避免上一次调用的内存状态影响下一次；装载开销相对对局
 * 计算可以忽略，换来的是「同一命令重复执行得到同一结果」。
 */
/**
 * 批跑配置的唯一构造点。两种座次形态：
 * - pair：一个配对单元 = 同一原始种子的两个座次各一局（读数用）；
 * - single：只跑一个座次的一局（已披露路径的对照用，避免多开对局）。
 *
 * single 只能表达 planSide 0：批跑的 planSide 由座次成对与交替开关决定，单局形态下恒为 0。
 * 需要 planSide 1 时本函数直接报错，不允许用「跑两局只取一局」的方式凑数。
 */
export function pairingBatchConfigOf(input: {
  readonly portfolio: ResolvedPortfolio
  readonly opponentPlan: PlanBatchConfig["plan"]
  readonly opponentDeckCode: string
  readonly seed: number
  readonly gameVersion: Version
  readonly outDir: string
  readonly turnSolver: TurnSolverOptions | undefined
  readonly seatMode: "pair" | "single"
}): PlanBatchConfig {
  const base = {
    plan: input.portfolio.general as unknown as PlanBatchConfig["plan"],
    portfolio: input.portfolio,
    gameVersion: input.gameVersion,
    opponent: { type: "plan" as const, plan: input.opponentPlan },
    opponentDeckCode: input.opponentDeckCode,
    seedBase: input.seed,
    seeds: [input.seed],
    concurrency: 1,
    traceSignatures: "lean" as const,
    outDir: input.outDir,
    ...(input.turnSolver !== undefined ? { turnSolver: input.turnSolver } : {}),
  }
  if (input.seatMode === "pair") {
    return { ...base, games: 2, seatPairs: true, alternateFirstPlayer: true }
  }
  return { ...base, games: 1, seatPairs: false, alternateFirstPlayer: false }
}

/** 单座次形态只能表达 planSide 0；别的取值一律拒绝，不做静默替换 */
export function assertSingleSeatSupported(planSide: 0 | 1): void {
  if (planSide !== 0) {
    throw new Error(
      "单局批跑的 planSide 恒为 0，无法只跑 side" + String(planSide)
      + "：不要用「跑两局只取一局」的方式凑数，那会多开一局并扩大范围",
    )
  }
}

/**
 * 对照对局的 matchup 身份核对：种子、座次、路由与执行层必须与已披露案例一致。
 * 不一致时返回错误，调用方据此判不可比，而不是把一局别的对局当成复跑。
 */
export function matchupIdentityErrors(input: {
  readonly expected: {
    readonly seed: number
    readonly planSide: number
    readonly routing: string
    readonly executedPlanId: string
  }
  readonly actual: {
    readonly seed: number | null
    readonly planSide: number | null
    readonly routing: string | null
    readonly executedPlanId: string | null
  }
}): string[] {
  const errors: string[] = []
  if (input.actual.seed !== input.expected.seed) {
    errors.push("对照对局的种子不是 " + String(input.expected.seed) + "（实为 " + String(input.actual.seed) + "）")
  }
  if (input.actual.planSide !== input.expected.planSide) {
    errors.push("对照对局的座次不是 side" + String(input.expected.planSide) + "（实为 " + String(input.actual.planSide) + "）")
  }
  if (input.actual.routing !== input.expected.routing) {
    errors.push("对照对局的路由不是 " + input.expected.routing + "（实为 " + String(input.actual.routing) + "）")
  }
  if (input.actual.executedPlanId !== input.expected.executedPlanId) {
    errors.push("对照对局执行的计划不是 " + input.expected.executedPlanId + "（实为 " + String(input.actual.executedPlanId) + "）")
  }
  return errors
}

export async function runPairingCall(input: {
  readonly giRoot: string
  readonly outRoot: string
  readonly arm: PairingArmSpec
  readonly opponent: ReferenceOpponentSpec
  readonly call: PairingCall
  readonly gameVersion: Version
  readonly data: ReturnType<typeof getData>
  readonly runner?: PlanBatchRunner
}): Promise<CallResult> {
  const combo = await loadFrozenCombo(input.giRoot)
  if (combo.errors.length > 0) throw new Error(`冻结组合装载失败：\n  - ${combo.errors.join("\n  - ")}`)
  const opponentAbsolute = resolve(input.giRoot, input.opponent.planPath)
  const opponentPlan = JSON.parse(await readFile(opponentAbsolute, "utf-8")) as PlanBatchConfig["plan"]
  const outDir = join(input.outRoot, "runs", input.arm.id, input.opponent.id, `s${input.call.seed}`)
  await mkdir(outDir, { recursive: true })

  const config: PlanBatchConfig = pairingBatchConfigOf({
    portfolio: combo.portfolio,
    opponentPlan,
    opponentDeckCode: input.opponent.deckCode,
    seed: input.call.seed,
    gameVersion: input.gameVersion,
    outDir,
    turnSolver: input.arm.turnSolver,
    seatMode: "pair",
  })
  const runner = input.runner ?? (await loadPlanBatchRunner())
  const startedAt = process.hrtime.bigint()
  await runner(config, input.data)
  const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6

  const summaryPath = join(outDir, "summary.json")
  const warnings: string[] = []
  const summary = JSON.parse(await readFile(summaryPath, "utf-8")) as {
    perGame?: Array<{ gameDir?: unknown; seed?: unknown; planSide?: unknown; winner?: unknown; rounds?: unknown }>
  }
  const rows = Array.isArray(summary.perGame) ? summary.perGame : []
  if (rows.length !== 2) warnings.push(`配对 ${input.call.id} 的 summary.perGame 行数为 ${rows.length}，期望 2`)

  const games: LoadedGame[] = []
  for (const row of rows) {
    const gameDir = stringOrNull(row.gameDir)
    if (gameDir === null) {
      warnings.push(`配对 ${input.call.id} 出现无 gameDir 的逐局行`)
      continue
    }
    const seed = numberOf(row.seed, input.call.seed)
    const planSide = numberOf(row.planSide, 0) === 1 ? 1 : 0
    const tracePath = join(outDir, gameDir, "plan_trace.json")
    const trace = await loadGameTrace(tracePath)
    warnings.push(...trace.warnings)
    const winnerRaw = row.winner
    const winner = winnerRaw === 0 || winnerRaw === 1 ? (winnerRaw as 0 | 1) : null
    games.push({
      gameId: gameIdOf(seed, planSide as 0 | 1),
      seed,
      planSide: planSide as 0 | 1,
      winner,
      rounds: numberOf(row.rounds, 0),
      tracePath,
      entries: trace.entries,
      attribution: attributionOf(trace.entries),
      digest: decisionDigestOf(trace.entries),
    })
  }

  return { call: input.call, outDir, wallMs, perGameMs: wallMs / Math.max(1, games.length), games, warnings }
}

/** 单局结果 → 胜/负/平（以被测计划的执舵侧为准） */
export function outcomeOf(game: LoadedGame): "win" | "loss" | "draw" {
  if (game.winner === null) return "draw"
  return game.winner === game.planSide ? "win" : "loss"
}

// ── 报告 ─────────────────────────────────────────────────────────────────

export interface PairComparison {
  readonly opponentId: string
  readonly seed: number
  readonly offScore: number | null
  readonly onScore: number | null
  /** 两座次平均每局得分之差（开启臂减关闭臂）；任一臂不完整时为 null */
  readonly delta: number | null
  readonly offGames: number
  readonly onGames: number
  readonly firstDivergenceSeq: number | null
  /** 开启臂在该配对里的求解器干预次数 */
  readonly solverInterventions: number
}

export interface ArmReading {
  readonly armId: string
  readonly games: number
  readonly wins: number
  readonly losses: number
  readonly draws: number
  readonly score: number
  readonly winRate: number | null
  readonly winRateInterval: Interval | null
  readonly solverEntries: number
  readonly solverTakeovers: number
  readonly solverGuardBlocks: number
  readonly solverGuardPasses: number
  readonly solverInterventions: number
  readonly byDecision: Readonly<Record<string, number>>
  readonly meanGameMs: number | null
  readonly p95GameMs: number | null
}

export interface PairingReport {
  readonly schema: typeof PAIRING_REPORT_SCHEMA
  readonly generatedAt: string
  readonly preregHash: string
  readonly audit: { readonly errors: readonly string[]; readonly warnings: readonly string[] }
  readonly arms: readonly ArmReading[]
  readonly comparisons: readonly PairComparison[]
  readonly pooled: {
    readonly clusters: number
    readonly deltaMean: number | null
    readonly deltaInterval: Interval | null
    readonly mcnemarPValue: number | null
    readonly discordantOnWin: number
    readonly discordantOffWin: number
  }
  readonly byOpponent: readonly {
    readonly opponentId: string
    readonly clusters: number
    readonly deltaMean: number | null
    readonly deltaInterval: Interval | null
  }[]
  readonly classification: ComparisonClassification
  readonly timing: {
    readonly offMeanGameMs: number | null
    readonly onMeanGameMs: number | null
    readonly perGameOverheadRatio: number | null
    readonly warmupMeanCallMs: number | null
    readonly measuredMeanCallMs: number | null
  }
  readonly notes: readonly string[]
}

/** 聚合一次运行的逐局读数，产出报告对象（纯函数：不读盘） */
export function buildReport(input: {
  readonly results: readonly CallResult[]
  readonly arms: readonly PairingArmSpec[]
  readonly preregHash: string
  readonly generatedAt: string
  readonly audit: { readonly errors: readonly string[]; readonly warnings: readonly string[] }
}): PairingReport {
  const measured = input.results.filter((result) => result.call.phase === "measured")
  const warmup = input.results.filter((result) => result.call.phase === "warmup")

  const arms: ArmReading[] = input.arms.map((arm) => {
    const games = measured.filter((result) => result.call.armId === arm.id).flatMap((result) => result.games)
    const outcomes = games.map((game) => outcomeOf(game))
    const wins = outcomes.filter((outcome) => outcome === "win").length
    const losses = outcomes.filter((outcome) => outcome === "loss").length
    const draws = outcomes.filter((outcome) => outcome === "draw").length
    const score = outcomes.reduce<number>((sum, outcome) => sum + scoreOf(outcome), 0)
    const byDecision: Record<string, number> = {}
    let solverEntries = 0
    let solverTakeovers = 0
    let solverGuardBlocks = 0
    let solverGuardPasses = 0
    let solverInterventions = 0
    for (const game of games) {
      solverEntries += game.attribution.solverEntries
      solverTakeovers += game.attribution.solverTakeovers
      solverGuardBlocks += game.attribution.solverGuardBlocks
      solverGuardPasses += game.attribution.solverGuardPasses
      solverInterventions += game.attribution.solverInterventions
      for (const [decision, count] of Object.entries(game.attribution.byDecision)) {
        byDecision[decision] = (byDecision[decision] ?? 0) + count
      }
    }
    const gameMs = measured.filter((result) => result.call.armId === arm.id).map((result) => result.perGameMs)
    const sortedMs = [...gameMs].sort((a, b) => a - b)
    return {
      armId: arm.id,
      games: games.length,
      wins,
      losses,
      draws,
      score,
      winRate: games.length === 0 ? null : wins / games.length,
      winRateInterval: wilson95(wins, games.length),
      solverTakeovers,
      solverGuardBlocks,
      solverGuardPasses,
      solverInterventions,
      solverEntries,
      byDecision,
      meanGameMs: gameMs.length === 0 ? null : gameMs.reduce((sum, value) => sum + value, 0) / gameMs.length,
      p95GameMs: sortedMs.length === 0 ? null : sortedMs[Math.min(sortedMs.length - 1, Math.floor(0.95 * sortedMs.length))]!,
    }
  })


  const clusters = new Map<string, {
    opponentId: string
    seed: number
    byArm: Map<string, LoadedGame[]>
  }>()
  for (const result of measured) {
    const key = result.call.opponentId + ":" + String(result.call.seed)
    const bucket = clusters.get(key) ?? {
      opponentId: result.call.opponentId,
      seed: result.call.seed,
      byArm: new Map<string, LoadedGame[]>(),
    }
    bucket.byArm.set(result.call.armId, [...result.games])
    clusters.set(key, bucket)
  }

  const offArm = input.arms.find((arm) => arm.turnSolver === undefined)?.id
  const onArm = input.arms.find((arm) => arm.turnSolver !== undefined)?.id
  const comparisons: PairComparison[] = []
  for (const bucket of clusters.values()) {
    const offGames = offArm === undefined ? [] : (bucket.byArm.get(offArm) ?? [])
    const onGames = onArm === undefined ? [] : (bucket.byArm.get(onArm) ?? [])
    const offScore = offGames.length === 0
      ? null
      : offGames.reduce<number>((sum, game) => sum + scoreOf(outcomeOf(game)), 0)
    const onScore = onGames.length === 0
      ? null
      : onGames.reduce<number>((sum, game) => sum + scoreOf(outcomeOf(game)), 0)
    const offFirst = offGames[0]?.entries ?? []
    const onFirst = onGames[0]?.entries ?? []
    comparisons.push({
      opponentId: bucket.opponentId,
      seed: bucket.seed,
      offScore,
      onScore,
      // Scores above are sums over both seats; bootstrap per-game differences, not two-game totals.
      delta: offScore === null || onScore === null || offGames.length !== 2 || onGames.length !== 2
        ? null : (onScore - offScore) / 2,
      offGames: offGames.length,
      onGames: onGames.length,
      firstDivergenceSeq: offFirst.length === 0 || onFirst.length === 0 ? null : firstDivergenceOf(offFirst, onFirst),
      solverInterventions: onGames.reduce((sum, game) => sum + game.attribution.solverInterventions, 0),
    })
  }

  const deltas = comparisons.map((comparison) => comparison.delta).filter((delta): delta is number => delta !== null)
  const deltaInterval = pairedClusterBootstrap({ perClusterDelta: deltas })

  let discordantOnWin = 0
  let discordantOffWin = 0
  for (const comparison of comparisons) {
    if (comparison.offScore === null || comparison.onScore === null) continue
    if (comparison.onScore > comparison.offScore) discordantOnWin += 1
    if (comparison.offScore > comparison.onScore) discordantOffWin += 1
  }

  const opponentIds = [...new Set(comparisons.map((comparison) => comparison.opponentId))]
  const byOpponent = opponentIds.map((opponentId) => {
    const subset = comparisons.filter((comparison) => comparison.opponentId === opponentId)
    const subsetDeltas = subset.map((comparison) => comparison.delta).filter((delta): delta is number => delta !== null)
    return {
      opponentId,
      clusters: subset.length,
      deltaMean: subsetDeltas.length === 0
        ? null
        : subsetDeltas.reduce((sum, value) => sum + value, 0) / subsetDeltas.length,
      deltaInterval: pairedClusterBootstrap({ perClusterDelta: subsetDeltas }),
    }
  })

  const solverEntriesTotal = arms.reduce((sum, arm) => sum + arm.solverEntries, 0)
  const solverTakeovers = arms.reduce((sum, arm) => sum + arm.solverTakeovers, 0)
  const solverGuardBlocks = arms.reduce((sum, arm) => sum + arm.solverGuardBlocks, 0)
  const solverInterventions = arms.reduce((sum, arm) => sum + arm.solverInterventions, 0)
  void solverEntriesTotal
  const classification = classifyComparison({
    solverInterventions,
    solverTakeovers,
    solverGuardBlocks,
    pairedClusters: deltas.length,
    armsPresent: arms.filter((arm) => arm.games > 0).map((arm) => arm.armId),
    expectedArms: input.arms.map((arm) => arm.id),
  })

  const offReading = arms.find((arm) => arm.armId === offArm)
  const onReading = arms.find((arm) => arm.armId === onArm)
  const offMeanMs = offReading?.meanGameMs ?? null
  const onMeanMs = onReading?.meanGameMs ?? null
  const overheadRatio = offMeanMs === null || onMeanMs === null || offMeanMs <= 0 ? null : onMeanMs / offMeanMs

  const meanOf = (values: readonly number[]): number | null =>
    values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length

  return {
    schema: PAIRING_REPORT_SCHEMA,
    generatedAt: input.generatedAt,
    preregHash: input.preregHash,
    audit: input.audit,
    arms,
    comparisons,
    pooled: {
      clusters: deltas.length,
      deltaMean: deltas.length === 0 ? null : deltas.reduce((sum, value) => sum + value, 0) / deltas.length,
      deltaInterval,
      mcnemarPValue: mcnemarExactTwoSided(discordantOnWin, discordantOffWin),
      discordantOnWin,
      discordantOffWin,
    },
    byOpponent,
    classification,
    timing: {
      offMeanGameMs: offMeanMs,
      onMeanGameMs: onMeanMs,
      perGameOverheadRatio: overheadRatio,
      warmupMeanCallMs: meanOf(warmup.map((result) => result.wallMs)),
      measuredMeanCallMs: meanOf(measured.map((result) => result.wallMs)),
    },
    notes: [
      "得分口径：胜 1、平 0.5、负 0；配对差值 =（开启臂两座次总分 − 关闭臂两座次总分）÷ 2，是每局得分率差，无平局时即胜率差",
      "区间口径：以配对单元（种子）为重采样单位做 cluster bootstrap（2000 次，确定性种子），不用单局重采样",
      "逐局胜率的 Wilson 区间只作描述：同一配对单元的两个座次局不独立，区间偏窄",
      "McNemar 精确检验只看两臂不一致的配对单元，一致配对不提供差异信息",
      "逐局耗时按调用墙钟除以局数折算，含开局与结算开销；暖机配对耗时单列，不并入读数",
      classification.statement,
    ],
  }
}

/** 报告渲染成 Markdown（给评审直接读；表头与口径同 notes） */
export function renderReportMarkdown(report: PairingReport): string {
  const pct = (value: number | null): string => (value === null ? "—" : (value * 100).toFixed(2) + "%")
  const pp = (value: number | null): string => (value === null ? "—" : (value * 100).toFixed(2) + " pp")
  const ms = (value: number | null): string => (value === null ? "—" : value.toFixed(1) + " ms")
  const interval = (value: Interval | null): string =>
    value === null ? "—" : "[" + (value.low * 100).toFixed(2) + ", " + (value.high * 100).toFixed(2) + "] pp"

  const lines: string[] = []
  lines.push("# 同树开/关求解器配对读数")
  lines.push("")
  lines.push("本文件由 scripts/ops/v4-turn-solver-pairing.ts 生成。预注册哈希前 16 位：" + report.preregHash.slice(0, 16) + "。")
  lines.push("")
  lines.push("## 结论")
  lines.push("")
  lines.push(report.classification.statement)
  lines.push("")
  lines.push("判定类型：" + report.classification.verdict + "。")
  lines.push("")
  lines.push("## 逐臂读数")
  lines.push("")
  lines.push("| 臂 | 局数 | 胜-负-平 | 得分 | 胜率 | Wilson 95%（描述） | 求解器干预 | 其中改选动作 | 其中 guards 否决 | 均值单局耗时 |")
  lines.push("|---|---:|---|---:|---:|---|---:|---:|---:|---:|")
  for (const arm of report.arms) {
    lines.push(
      "| " + arm.armId + " | " + String(arm.games) + " | " + arm.wins + "-" + arm.losses + "-" + arm.draws
      + " | " + arm.score.toFixed(2) + " | " + pct(arm.winRate) + " | " + interval(arm.winRateInterval)
      + " | " + String(arm.solverInterventions) + " | " + String(arm.solverTakeovers) + " | "
      + String(arm.solverGuardBlocks) + " | " + ms(arm.meanGameMs) + " |",
    )
  }
  lines.push("")
  lines.push("## 配对差值")
  lines.push("")
  lines.push("配对单元数 " + String(report.pooled.clusters) + "；差值均值 " + pp(report.pooled.deltaMean)
    + "；cluster bootstrap 95% 区间 " + interval(report.pooled.deltaInterval) + "。")
  lines.push("")
  lines.push("不一致配对：开启臂独胜 " + String(report.pooled.discordantOnWin) + " 个，关闭臂独胜 "
    + String(report.pooled.discordantOffWin) + " 个；McNemar 精确双侧 p = "
    + (report.pooled.mcnemarPValue === null ? "—" : report.pooled.mcnemarPValue.toFixed(4)) + "。")
  lines.push("")
  if (report.byOpponent.length > 0) {
    lines.push("| 对手 | 配对单元 | 差值均值 | 95% 区间 |")
    lines.push("|---|---:|---:|---|")
    for (const row of report.byOpponent) {
      lines.push("| " + row.opponentId + " | " + String(row.clusters) + " | " + pp(row.deltaMean) + " | "
        + interval(row.deltaInterval) + " |")
    }
    lines.push("")
  }
  lines.push("## 耗时")
  lines.push("")
  lines.push("关闭臂均值单局 " + ms(report.timing.offMeanGameMs) + "；开启臂均值单局 " + ms(report.timing.onMeanGameMs)
    + "；单局耗时增幅 " + (report.timing.perGameOverheadRatio === null ? "—" : report.timing.perGameOverheadRatio.toFixed(3) + " 倍") + "。")
  lines.push("")
  lines.push("暖机配对均值调用耗时 " + ms(report.timing.warmupMeanCallMs) + "；读数配对均值调用耗时 "
    + ms(report.timing.measuredMeanCallMs) + "。")
  lines.push("")
  lines.push("## 口径与限制")
  lines.push("")
  for (const note of report.notes) lines.push("- " + note)
  if (report.audit.errors.length > 0) {
    lines.push("")
    lines.push("## 核对错误")
    lines.push("")
    for (const error of report.audit.errors) lines.push("- " + error)
  }
  if (report.audit.warnings.length > 0) {
    lines.push("")
    lines.push("## 核对告警")
    lines.push("")
    for (const warning of report.audit.warnings) lines.push("- " + warning)
  }
  lines.push("")
  return lines.join("\n")
}

// ── 已披露路径的两臂实跑对照 ─────────────────────────────────────────────

/** 一条已披露路径上两臂的完整对照读数 */
export interface ControlComparison {
  readonly caseId: string
  readonly seed: number
  readonly planSide: number
  readonly archive: {
    readonly path: string
    readonly entries: number
    readonly decisionDigest: string
    readonly mechanisms: readonly MechanismReading[]
  }
  readonly arms: readonly ArmControlReading[]
  readonly verdicts: readonly {
    readonly mechanismId: string
    readonly kind: "mistake" | "negative-control"
    readonly round: number
    readonly offStatus: string
    readonly onStatus: string
    readonly comparability: ControlComparability
    readonly statement: string
  }[]
  readonly specTests: readonly { readonly id: string; readonly path: string; readonly executedHere: false }[]
}

/** 一个臂在同一条已披露路径上的三次机制读数 */
export interface ArmControlReading {
  readonly armId: string
  readonly tracePath: string
  readonly entries: number
  /** 与存档 trace 首次分歧的条目序号；完全一致为 null */
  readonly firstDivergenceSeq: number | null
  readonly decisionDigest: string
  readonly solverInterventions: number
  readonly solverTakeovers: number
  readonly solverGuardBlocks: number
  readonly mechanisms: readonly MechanismReading[]
}

/**
 * 两臂是否在同一机会条件上。只看更早的决策点有没有分歧：若两臂在某机制所在回合之前
 * 就已分歧，后续形态的差异不能归给该机制，只能记「不在同一机会条件」。
 */
export type ControlComparability =
  | "same-opportunity"
  | "diverged-before-opportunity"
  | "opportunity-absent"
  | "missing-arm"

export function comparabilityOf(input: {
  readonly mechanismRound: number
  readonly offStatus: string
  readonly onStatus: string
  readonly firstDivergenceSeq: number | null
  readonly divergenceRound: number | null
  /** 两臂在该机制上的机会身份；有交集即说明面对的是同一次机会 */
  readonly offOpportunityKeys?: readonly string[]
  readonly onOpportunityKeys?: readonly string[]
}): ControlComparability {
  if (input.offStatus === "missing" || input.onStatus === "missing") return "missing-arm"
  // 机会身份有交集 ⇒ 同一次机会：即使更早回合的行为指纹已经分叉，这一拍面对的是同一个
  // 决策点，两端的结果可以直接比。被否决的候选牌也算机会，见 evaluateMechanism。
  // 这一条必须排在「机会缺失」之前：否决后牌没打出，但机会确实存在，不能判成不可判定。
  const offKeys = input.offOpportunityKeys ?? []
  const onKeys = input.onOpportunityKeys ?? []
  const shared = offKeys.some((key) => onKeys.includes(key))
  if (shared) return "same-opportunity"
  // 没有交集且任一臂机会条件不成立 ⇒ 对不上同一次机会，只能判不可判定
  if (input.offStatus === "opportunity-absent" || input.onStatus === "opportunity-absent") {
    return "opportunity-absent"
  }
  if (input.firstDivergenceSeq !== null && input.divergenceRound !== null
    && input.divergenceRound < input.mechanismRound) {
    return "diverged-before-opportunity"
  }
  return "same-opportunity"
}

/** 一个机制在两臂上的结论；不做超出证据的表述 */
export function mechanismVerdictOf(input: {
  readonly kind: "mistake" | "negative-control"
  readonly round: number
  readonly off: MechanismReading
  readonly on: MechanismReading
  readonly comparability: ControlComparability
}): { statement: string } {
  const label = input.kind === "negative-control" ? "负对照" : "失误形态"
  const round = String(input.round)
  if (input.comparability === "missing-arm") {
    return { statement: "缺臂读数，无法对照第 " + round + " 轮" }
  }
  if (input.comparability === "opportunity-absent") {
    return {
      statement: "第 " + round + " 轮的" + label + "机会条件没有出现（关闭臂 " + input.off.status
        + "，开启臂 " + input.on.status + "）：不可判定，不宣称纠正",
    }
  }
  if (input.comparability === "diverged-before-opportunity") {
    return {
      statement: "第 " + round + " 轮之前两臂已分歧，不在同一机会条件：该机制的差异不能归给求解器，不宣称纠正",
    }
  }
  if (input.kind === "negative-control") {
    const settledOff = input.off.settled === true
    const settledOn = input.on.settled === true
    if (settledOff && settledOn) {
      return { statement: "第 " + round + " 轮的延后投资在两臂都兑付：该打法不是失误，拦截它会造成误杀" }
    }
    return {
      statement: "第 " + round + " 轮的延后投资兑付情况：关闭臂 " + (settledOff ? "兑付" : "未兑付")
        + "，开启臂 " + (settledOn ? "兑付" : "未兑付"),
    }
  }
  const offHit = input.off.status === "observed"
  const onHit = input.on.status === "observed"
  if (offHit && onHit) {
    return { statement: "第 " + round + " 轮的" + label + "在两臂都复现：当前实现下仍然存在，不得记为已修复" }
  }
  if (offHit && !onHit) {
    return {
      statement: "第 " + round + " 轮的" + label + "仅在关闭臂复现，开启臂未复现：这是有证据的行为改变，仍需专项规格测试单独验证边界",
    }
  }
  if (!offHit && onHit) {
    return { statement: "第 " + round + " 轮的" + label + "仅在开启臂出现：属于开启后新增的行为，须单独排查，不能当作修复" }
  }
  return { statement: "第 " + round + " 轮的" + label + "在两臂都未复现：与存档不同，需先确认冻结字节与数据版本" }
}

/** 一个臂在同一条已披露路径上的三次机制读数（含求解器归因） */
export interface ArmControlReadingBlock { }

/**
 * 已披露路径的对照调用：只跑公开的那一个座次的一局，不额外开对局。
 *
 * 与读数调用的区别只有座次形态（single 而不是 pair）。返回该局读数与该局的 matchup 身份
 * 核对结果：种子、座次、路由、执行计划四项都要与案例一致，否则调用方判不可比。
 */
export async function runControlCall(input: {
  readonly giRoot: string
  readonly outRoot: string
  readonly arm: PairingArmSpec
  readonly opponent: ReferenceOpponentSpec
  readonly call: PairingCall
  readonly gameVersion: Version
  readonly data: ReturnType<typeof getData>
  readonly runner?: PlanBatchRunner
}): Promise<{ game: LoadedGame; identityErrors: string[]; warnings: string[] }> {
  assertSingleSeatSupported(DISCLOSED_CASE.planSide)
  const combo = await loadFrozenCombo(input.giRoot)
  if (combo.errors.length > 0) throw new Error("冻结组合装载失败：" + combo.errors.join("；"))
  const opponentAbsolute = resolve(input.giRoot, input.opponent.planPath)
  const opponentPlan = JSON.parse(await readFile(opponentAbsolute, "utf-8")) as PlanBatchConfig["plan"]
  const outDir = join(input.outRoot, "runs", input.arm.id, input.opponent.id, "s" + String(input.call.seed))
  await mkdir(outDir, { recursive: true })

  const config = pairingBatchConfigOf({
    portfolio: combo.portfolio,
    opponentPlan,
    opponentDeckCode: input.opponent.deckCode,
    seed: input.call.seed,
    gameVersion: input.gameVersion,
    outDir,
    turnSolver: input.arm.turnSolver,
    seatMode: "single",
  })
  const runner = input.runner ?? (await loadPlanBatchRunner())
  await runner(config, input.data)

  const warnings: string[] = []
  const summary = JSON.parse(await readFile(join(outDir, "summary.json"), "utf-8")) as {
    perGame?: Array<{ gameDir?: unknown; seed?: unknown; planSide?: unknown; winner?: unknown; rounds?: unknown }>
  }
  const rows = Array.isArray(summary.perGame) ? summary.perGame : []
  if (rows.length !== 1) warnings.push("对照调用应只产出 1 局，实际 " + String(rows.length) + " 局")
  const row = rows[0]
  const gameDir = typeof row?.gameDir === "string" ? row.gameDir : null
  if (gameDir === null) throw new Error("对照调用没有产出逐局行")
  const tracePath = join(outDir, gameDir, "plan_trace.json")
  const trace = await loadGameTrace(tracePath)
  warnings.push(...trace.warnings)
  const seed = typeof row?.seed === "number" ? row.seed : input.call.seed
  const planSide = (typeof row?.planSide === "number" ? row.planSide : 0) === 1 ? 1 : 0
  const winnerRaw = row?.winner
  const winner = winnerRaw === 0 || winnerRaw === 1 ? (winnerRaw as 0 | 1) : null
  const game: LoadedGame = {
    gameId: gameIdOf(seed, planSide as 0 | 1),
    seed,
    planSide: planSide as 0 | 1,
    winner,
    rounds: typeof row?.rounds === "number" ? row.rounds : 0,
    tracePath,
    entries: trace.entries,
    attribution: attributionOf(trace.entries),
    digest: decisionDigestOf(trace.entries),
  }

  const traceIdentity = await readTraceIdentity(tracePath)
  const identityErrors = matchupIdentityErrors({
    expected: {
      seed: DISCLOSED_CASE.seed,
      planSide: DISCLOSED_CASE.planSide,
      routing: DISCLOSED_CASE.expectedRouting,
      executedPlanId: DISCLOSED_CASE.expectedExecutedPlanId,
    },
    actual: traceIdentity,
  })
  return { game, identityErrors, warnings }
}

/** 读 trace 顶层的身份字段（只读这四个，不解析整份条目） */
export async function readTraceIdentity(path: string): Promise<{
  seed: number | null
  planSide: number | null
  routing: string | null
  executedPlanId: string | null
}> {
  const parsed = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>
  return {
    seed: typeof parsed.seed === "number" ? parsed.seed : null,
    planSide: typeof parsed.side === "number" ? parsed.side : null,
    routing: typeof parsed.routing === "string" ? parsed.routing : null,
    executedPlanId: typeof parsed.executedPlanId === "string" ? parsed.executedPlanId : null,
  }
}

/**
 * 预声明 matcher 的存档自检：用归档 trace 逐个机制求值，确认三条判定都还成立。
 *
 * 这一步只读那一条写明的归档路径。它的作用是防止 matcher 与存档悄悄脱节：一旦计划字节或
 * 数据版本变了、或有人改了 matcher，自检会先报出来，而不是等到对照报告里给出错误结论。
 */
export async function verifyMechanismsAgainstArchive(giRoot: string): Promise<{
  readings: readonly MechanismReading[]
  errors: readonly string[]
  warnings: readonly string[]
}> {
  const archivePath = resolve(giRoot, DISCLOSED_CASE.archiveTracePath)
  if (!existsSync(archivePath)) {
    return { readings: [], errors: ["存档 trace 不存在：" + archivePath], warnings: [] }
  }
  const trace = await loadGameTrace(archivePath)
  const readings = CONTROL_MECHANISMS.map((spec) => evaluateMechanism(trace.entries, spec))
  const errors: string[] = []
  for (const reading of readings) {
    if (reading.kind === "negative-control") {
      if (reading.settled !== true) {
        errors.push("负对照 " + reading.id + " 在存档里没有兑付：判定与存档不符，先核对机制定义")
      }
      continue
    }
    if (reading.status !== "observed") {
      errors.push("机制 " + reading.id + " 在存档里没有复现（状态 " + reading.status + "）：判定与存档不符，先核对机制定义")
    }
  }
  return { readings, errors, warnings: trace.warnings }
}

/**
 * 跑一次两臂对照。每个臂都在同一 (对手, 种子, 座次) 上跑一局，读回决策序列后按三个
 * 预声明机制求值；同时与存档及其他臂比对决策摘要，用于判断是否还在同一机会条件上。
 */
export async function runDisclosedControl(input: {
  readonly giRoot: string
  readonly outRoot: string
  readonly arms: readonly PairingArmSpec[]
  readonly gameVersion: Version
  readonly data: ReturnType<typeof getData>
  readonly runner?: PlanBatchRunner
}): Promise<{ comparison: ControlComparison; warnings: string[] }> {
  const warnings: string[] = []
  const controlCase = DISCLOSED_CASE
  const opponent = REFERENCE_OPPONENTS.find((candidate) => candidate.id === controlCase.opponentId)
  if (opponent === undefined) throw new Error("对照案例的对手不在参照对手清单内：" + controlCase.opponentId)

  const archivePath = resolve(input.giRoot, controlCase.archiveTracePath)
  if (!existsSync(archivePath)) throw new Error("存档 trace 不存在，无法做真实复跑比对：" + archivePath)
  const archiveTrace = await loadGameTrace(archivePath)
  warnings.push(...archiveTrace.warnings)
  const archive = {
    path: archivePath,
    entries: archiveTrace.entries.length,
    decisionDigest: decisionDigestOf(archiveTrace.entries),
    mechanisms: CONTROL_MECHANISMS.map((spec) => evaluateMechanism(archiveTrace.entries, spec)),
  }

  const armReadings: ArmControlReading[] = []
  const traces = new Map<string, readonly TraceEntryView[]>()
  for (const arm of input.arms) {
    const call: PairingCall = {
      id: pairIdOf("control", arm.id, opponent.id, controlCase.seed),
      phase: "warmup",
      armId: arm.id,
      opponentId: opponent.id,
      seed: controlCase.seed,
      order: 0,
      gameIds: [gameIdOf(controlCase.seed, 0), gameIdOf(controlCase.seed, 1)],
    }
    const result = await runControlCall({
      giRoot: input.giRoot,
      outRoot: join(input.outRoot, "control"),
      arm,
      opponent,
      call,
      gameVersion: input.gameVersion,
      data: input.data,
      ...(input.runner !== undefined ? { runner: input.runner } : {}),
    })
    warnings.push(...result.warnings)
    warnings.push(...result.identityErrors)
    const game = result.game
    traces.set(arm.id, game.entries)
    armReadings.push({
      armId: arm.id,
      tracePath: game.tracePath,
      entries: game.entries.length,
      firstDivergenceSeq: firstDivergenceOf(archiveTrace.entries, game.entries),
      decisionDigest: game.digest,
      solverInterventions: game.attribution.solverInterventions,
      solverTakeovers: game.attribution.solverTakeovers,
      solverGuardBlocks: game.attribution.solverGuardBlocks,
      mechanisms: CONTROL_MECHANISMS.map((spec) => evaluateMechanism(game.entries, spec)),
    })
  }

  const offArmId = input.arms.find((spec) => spec.turnSolver === undefined)?.id
  const onArmId = input.arms.find((spec) => spec.turnSolver !== undefined)?.id
  const offTrace = offArmId === undefined ? [] : (traces.get(offArmId) ?? [])
  const onTrace = onArmId === undefined ? [] : (traces.get(onArmId) ?? [])
  const armDivergenceSeq = offTrace.length === 0 || onTrace.length === 0 ? null : firstDivergenceOf(offTrace, onTrace)
  const divergenceRound = armDivergenceSeq === null
    ? null
    : (offTrace.find((entry) => entry.seq === armDivergenceSeq)?.round
      ?? onTrace.find((entry) => entry.seq === armDivergenceSeq)?.round
      ?? null)

  const verdicts = CONTROL_MECHANISMS.map((spec, index) => {
    const off = armReadings.find((reading) => reading.armId === offArmId)?.mechanisms[index]
    const on = armReadings.find((reading) => reading.armId === onArmId)?.mechanisms[index]
    if (off === undefined || on === undefined) {
      return {
        mechanismId: spec.id, kind: spec.kind, round: spec.round,
        offStatus: off?.status ?? "missing", onStatus: on?.status ?? "missing",
        comparability: "missing-arm" as const,
        statement: "缺臂读数，无法对照",
      }
    }
    const comparability = comparabilityOf({
      mechanismRound: spec.round,
      offStatus: off.status,
      onStatus: on.status,
      firstDivergenceSeq: armDivergenceSeq,
      divergenceRound,
      offOpportunityKeys: off.opportunityKeys,
      onOpportunityKeys: on.opportunityKeys,
    })
    return {
      mechanismId: spec.id, kind: spec.kind, round: spec.round,
      offStatus: off.status, onStatus: on.status, comparability,
      ...mechanismVerdictOf({ kind: spec.kind, round: spec.round, off, on, comparability }),
    }
  })

  return {
    comparison: {
      caseId: controlCase.id,
      seed: controlCase.seed,
      planSide: controlCase.planSide,
      archive,
      arms: armReadings,
      verdicts,
      specTests: SPEC_TEST_REGISTRY,
    },
    warnings,
  }
}

/**
 * 专项规格测试登记。这些测试归阶段二实现方所有，本脚本不执行、不改写，只如实标注
 * 「在哪里、未在此处执行」，避免把规格测试冒充实跑证据。
 */
export const SPEC_TEST_REGISTRY: readonly { readonly id: string; readonly path: string; readonly executedHere: false }[] = [
  { id: "action-rights-and-lethal", path: "src/runtime/plan-oneshot/plan-player-io-lethal-v4.test.ts", executedHere: false },
  { id: "three-state-dice-and-guards", path: "src/runtime/plan-oneshot/plan-player-io-tactical-guard.test.ts", executedHere: false },
  { id: "same-tick-intent-early-end", path: "src/runtime/plan-oneshot/plan-player-io-intent.test.ts", executedHere: false },
]

/**
 * 已披露路径的对照报告。逐机制列出轮次、分母（机会数）、两臂形态与可比性，
 * 并把负对照单独标注：延后投资兑付时不算失误。
 */
export function renderControlMarkdown(comparison: ControlComparison): string {
  const lines: string[] = []
  lines.push("# 已披露路径的离线对照")
  lines.push("")
  lines.push("案例 " + comparison.caseId + "：种子 " + String(comparison.seed) + "，座次 side"
    + String(comparison.planSide) + "。每个臂只跑这一个座次的一局，不额外开对局，不扩展到其他封存池场次。")
  lines.push("")
  lines.push("归档 trace 条目数 " + String(comparison.archive.entries) + "。")
  lines.push("")
  lines.push("## 逐机制读数")
  lines.push("")
  lines.push("| 机制 | 类型 | 轮次 | 臂 | 机会数（分母） | 命中数 | 状态 | 求解器干预 |")
  lines.push("|---|---|---:|---|---:|---:|---|---:|")
  for (const arm of comparison.arms) {
    for (const mechanism of arm.mechanisms) {
      const kindLabel = mechanism.kind === "negative-control" ? "负对照" : "失误"
      lines.push("| " + mechanism.id + " | " + kindLabel + " | " + String(mechanism.round) + " | "
        + arm.armId + " | " + String(mechanism.opportunities) + " | " + String(mechanism.occurrences)
        + " | " + mechanism.status + " | " + String(arm.solverInterventions) + " |")
    }
  }
  lines.push("")
  lines.push("## 两臂对照结论")
  lines.push("")
  for (const verdict of comparison.verdicts) {
    lines.push("- " + verdict.mechanismId + "（第 " + String(verdict.round) + " 轮，关闭臂 " + verdict.offStatus + "，开启臂 " + verdict.onStatus + "，可比性 " + verdict.comparability + "）："
      + verdict.statement)
  }
  lines.push("")
  lines.push("## 归因与限制")
  lines.push("")
  for (const arm of comparison.arms) {
    lines.push("- 臂 " + arm.armId + "：条目 " + String(arm.entries) + "，与存档首个分歧 "
      + (arm.firstDivergenceSeq === null ? "无" : String(arm.firstDivergenceSeq))
      + "，求解器干预 " + String(arm.solverInterventions) + "（改选 " + String(arm.solverTakeovers)
      + "，guards 否决 " + String(arm.solverGuardBlocks) + "）")
  }
  lines.push("- 分母是各机制的机会条件成立次数，不是对局数；机会条件不成立时记 opportunity-absent，"
    + "不可判定不等于已纠正。")
  lines.push("- 若开启臂在更早的决策点就与关闭臂分歧，后续机制的差异记 diverged-before-opportunity，"
    + "不归给求解器。")
  lines.push("- 负对照（延后投资兑付）不构成失误；把它当失误拦截属于误杀，正是提案要求保留的反例。")
  lines.push("")
  lines.push("## 专项规格测试")
  lines.push("")
  lines.push("以下测试归阶段二实现方所有，本脚本不执行，只登记位置：")
  lines.push("")
  for (const spec of comparison.specTests) {
    lines.push("- " + spec.id + "：" + spec.path)
  }
  lines.push("")
  return lines.join("\n")
}

// ── CLI ──────────────────────────────────────────────────────────────────

export interface PairingCliArgs {
  readonly mode: "dry-run" | "execute" | "report" | "control"
  readonly seeds: number
  readonly outRoot: string
  readonly approve: string | null
  /** 只允许 dry-run 使用：身份模块不可装载时仍然完成装载核对 */
  readonly allowUnresolvedIdentity: boolean
}

export function parseArgs(argv: readonly string[]): PairingCliArgs {
  let mode: PairingCliArgs["mode"] = "dry-run"
  let seeds = 8
  let outRoot: string | null = null
  let approve: string | null = null
  let allowUnresolvedIdentity = false
  const modeFlags: PairingCliArgs["mode"][] = ["dry-run", "execute", "report", "control"]
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (!arg.startsWith("--")) throw new Error("无法解析的参数：" + arg)
    const name = arg.slice(2)
    if (modeFlags.includes(name as PairingCliArgs["mode"])) {
      mode = name as PairingCliArgs["mode"]
      continue
    }
    const value = argv[i + 1]
    if (name === "out") {
      if (value === undefined) throw new Error("--out 需要目录")
      outRoot = value
      i += 1
      continue
    }
    if (name === "seeds") {
      if (value === undefined || !/^[0-9]+$/.test(value)) throw new Error("--seeds 需要正整数")
      seeds = Number(value)
      i += 1
      continue
    }
    if (name === "allow-unresolved-identity") {
      allowUnresolvedIdentity = true
      continue
    }
    if (name === "approve") {
      if (value === undefined) throw new Error("--approve 需要预注册哈希前 16 位")
      approve = value
      i += 1
      continue
    }
    throw new Error("未知旗标：--" + name)
  }
  if (seeds < 2) throw new Error("--seeds 至少为 2：单种子无法估计配对区间")
  if (seeds > DEV_SEED_POOL.size) throw new Error("--seeds 超过开发种子池规模 " + String(DEV_SEED_POOL.size))
  if (allowUnresolvedIdentity && mode !== "dry-run") {
    throw new Error("--allow-unresolved-identity 只允许与 --dry-run 一起使用")
  }
  return { mode, seeds, outRoot: outRoot ?? DEFAULT_OUT_ROOT, approve, allowUnresolvedIdentity }
}

/** dry-run 与报告模式共用的装载步骤：核对字节、装载组合、算身份、拼预注册 */
export async function prepare(giRoot: string, seedCount: number, opts?: { readonly allowUnresolvedIdentity?: boolean }): Promise<{
  errors: string[]
  warnings: string[]
  prereg: PairingPrereg
  preregHash: string
  portfolio: ResolvedPortfolio | null
  controlReadings: readonly MechanismReading[]
}> {
  const errors: string[] = []
  const warnings: string[] = []
  const verification = await verifyFrozenBytes(giRoot)
  errors.push(...verification.errors)
  warnings.push(...verification.warnings)
  if (errors.length > 0) {
    const empty = preregOf({ seeds: [], arms: [], createdAt: new Date(0).toISOString() })
    return { errors, warnings, prereg: empty, preregHash: preregHashOf(empty), portfolio: null, controlReadings: [] }
  }

  const seeds = devSeedsOf().slice(0, seedCount)
  errors.push(...seedNamespaceErrors([...seeds, ...WARMUP_SEEDS]), ...solverConfigErrors())

  const combo = await loadFrozenCombo(giRoot)
  errors.push(...combo.errors)
  warnings.push(...combo.warnings)

  // 层与路由标签必须与 V3 身份计算同源：优先用官方 v3PortfolioLayersOf，不可用时才本地构造
  const layers = await layersForIdentity(combo.portfolio, warnings)
  const arms = pairingArmsOf()
  const identity = await armSolverIdentitiesOf(layers, arms)
  const identityUnavailable = identity.identities.length === 0 && identity.errors.length > 0
  if (identityUnavailable && opts?.allowUnresolvedIdentity === true) {
    warnings.push(
      "行为身份不可判定（" + identity.errors.join("；") + "）：本次只做装载核对，不允许进入执行模式",
    )
  } else {
    errors.push(...identity.errors)
  }

  const controlCheck = await verifyMechanismsAgainstArchive(giRoot)
  errors.push(...controlCheck.errors)
  warnings.push(...controlCheck.warnings)

  const offIdentity = identity.identities.find((row) => row.behaviorIdVersion === 3)
  if (offIdentity !== undefined) {
    errors.push(...frozenIdentityErrors({
      offArmBehaviorId: offIdentity.behaviorId,
      loadedPortfolioId: combo.portfolio.portfolioId,
    }))
  }

  const matrixErrors = validateRunMatrix(
    buildRunMatrix({ arms, opponents: REFERENCE_OPPONENTS, seeds, warmupSeeds: WARMUP_SEEDS }),
    arms,
  )
  errors.push(...matrixErrors)

  const prereg = preregOf({ seeds, arms: identity.identities, createdAt: new Date().toISOString() })
  return { errors, warnings, prereg, preregHash: preregHashOf(prereg), portfolio: combo.portfolio, controlReadings: controlCheck.readings }
}

async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf-8")
}

/** 毫秒保留三位小数，避免产物里出现浮点尾噪声 */
function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

/** 执行模式：按运行矩阵逐配对单元跑，落盘逐格产物，最后汇总报告 */
async function executeMatrix(input: {
  readonly giRoot: string
  readonly outRoot: string
  readonly seeds: readonly number[]
  readonly gameVersion: Version
  readonly data: ReturnType<typeof getData>
  readonly preregHash: string
  readonly warnings: readonly string[]
}): Promise<PairingReport> {
  const arms = pairingArmsOf()
  const calls = buildRunMatrix({ arms, opponents: REFERENCE_OPPONENTS, seeds: input.seeds, warmupSeeds: WARMUP_SEEDS })
  const results: CallResult[] = []
  const warnings: string[] = [...input.warnings]
  const takeoversSoFar = new Map<string, number>()

  for (const call of calls) {
    const arm = arms.find((candidate) => candidate.id === call.armId)
    const opponent = REFERENCE_OPPONENTS.find((candidate) => candidate.id === call.opponentId)
    if (arm === undefined || opponent === undefined) throw new Error("运行矩阵引用了未定义的臂或对手：" + call.id)
    const result = await runPairingCall({ giRoot: input.giRoot, outRoot: input.outRoot, arm, opponent, call, gameVersion: input.gameVersion, data: input.data })
    results.push(result)
    warnings.push(...result.warnings)
    const takeovers = result.games.reduce((sum, game) => sum + game.attribution.solverInterventions, 0)
    takeoversSoFar.set(arm.id, (takeoversSoFar.get(arm.id) ?? 0) + takeovers)
    await writeJsonFile(join(input.outRoot, "cells", call.id + ".json"), {
      schema: PAIRING_CELL_SCHEMA,
      id: call.id,
      phase: call.phase,
      armId: call.armId,
      opponentId: call.opponentId,
      seed: call.seed,
      order: call.order,
      gameIds: call.gameIds,
      wallMs: round3(result.wallMs),
      perGameMs: round3(result.perGameMs),
      runnerTakeoversSoFar: takeoversSoFar.get(arm.id) ?? 0,
      games: result.games.map((game) => ({
        gameId: game.gameId,
        seed: game.seed,
        planSide: game.planSide,
        winner: game.winner,
        outcome: outcomeOf(game),
        rounds: game.rounds,
        decisionDigest: game.digest,
        solverInterventions: game.attribution.solverInterventions,
        solverTakeovers: game.attribution.solverTakeovers,
        solverGuardBlocks: game.attribution.solverGuardBlocks,
        solverGuardPasses: game.attribution.solverGuardPasses,
        solverEntries: game.attribution.solverEntries,
        byDecision: game.attribution.byDecision,
        tracePath: game.tracePath,
      })),
    })
    console.log("[v4-pairing] " + call.id + " 完成：" + result.wallMs.toFixed(0) + " ms，" + String(result.games.length) + " 局")
  }

  const report = buildReport({
    results,
    arms,
    preregHash: input.preregHash,
    generatedAt: new Date().toISOString(),
    audit: { errors: [], warnings },
  })
  await writeJsonFile(join(input.outRoot, "report.json"), report)
  await writeFile(join(input.outRoot, "REPORT.md"), renderReportMarkdown(report), "utf-8")
  return report
}

/** 目录里是否已经有本脚本跑出来的产物（用于判断能否写源清单） */
export function looksAlreadyRun(outRoot: string): boolean {
  return existsSync(join(outRoot, "report.json"))
    || existsSync(join(outRoot, "cells"))
    || existsSync(join(outRoot, "control", "comparison.json"))
}

/**
 * 写运行时源清单。必须在**任何 run 产物之前**调用：写完之后目录里就会出现产物，
 * 若把本函数放在跑完之后，alreadyRan 恒为真、清单永远写不进去，于是每一批新跑都被误判成
 * 「已有产物」。调用顺序由调用方保证，这里是唯一写入口。
 *
 * 已有产物或 pass1 目录一律拒绝，绝不回填。
 */
export async function writeRuntimeSourceManifest(
  input: {
    readonly giRoot: string
    readonly outRoot: string
    readonly collect?: (input: { readonly giRoot: string; readonly createdAt: string; readonly nodeVersion: string }) => Promise<RuntimeSourceManifest>
    readonly write?: (path: string, value: unknown) => Promise<void>
  },
): Promise<{ written: boolean; reason: string; manifest: RuntimeSourceManifest | null }> {
  const decision = mayWriteRuntimeSourceManifest(input.outRoot, looksAlreadyRun(input.outRoot))
  if (!decision.ok) return { written: false, reason: decision.reason, manifest: null }
  const collect = input.collect ?? collectRuntimeSourceManifest
  const write = input.write ?? writeJsonFile
  const manifest = await collect({
    giRoot: input.giRoot,
    createdAt: new Date().toISOString(),
    nodeVersion: process.version,
  })
  await write(join(input.outRoot, "runtime-source-manifest.json"), manifest)
  return {
    written: true,
    manifest,
    reason: "已写入 runtime-source-manifest.json（" + String(manifest.files.length) + " 个源文件，Node "
      + manifest.nodeVersion + "，合并哈希 " + manifest.manifestHash.slice(0, 16) + "）",
  }
}

async function main(): Promise<void> {
  const giRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
  const args = parseArgs(process.argv.slice(2))
  const outRoot = resolve(giRoot, args.outRoot)
  const prepared = await prepare(giRoot, args.seeds, { allowUnresolvedIdentity: args.allowUnresolvedIdentity })
  const preregHash16 = prepared.preregHash.slice(0, 16)

  if (prepared.errors.length > 0) {
    console.error("[v4-pairing] 开跑前核对失败，已中止：")
    for (const error of prepared.errors) console.error("  - " + error)
    process.exitCode = 2
    return
  }
  await writeJsonFile(join(outRoot, "prereg.json"), prepared.prereg)

  if (args.mode === "dry-run") {
    console.log("[v4-pairing] 模式 dry-run（不跑任何对局）")
    console.log("  预注册哈希：" + prepared.preregHash)
    console.log("  冻结组合：" + FROZEN_COMBO.arm + " g" + String(FROZEN_COMBO.generation) + "，ratedHash " + FROZEN_COMBO.ratedHash.slice(0, 16))
    console.log("  对手：" + REFERENCE_OPPONENTS.map((opponent) => opponent.id).join("、"))
    console.log("  读数种子：" + prepared.prereg.seeds.used.join("、") + "；暖机种子 " + WARMUP_SEEDS.join("、"))
    const matrix = prepared.prereg.matrix
    console.log("  配对单元 " + String(matrix.pairingUnits) + " 个（" + String(matrix.opponents) + " 对手 × "
      + String(matrix.seeds) + " 种子）；每臂 " + String(matrix.callsPerArm) + " 次调用、" + String(matrix.gamesPerArm)
      + " 局；两臂合计 " + String(matrix.totalGames) + " 局；暖机调用 " + String(matrix.warmupCalls) + " 次")
    for (const arm of prepared.prereg.arms) {
      console.log("  臂 " + arm.id + "：求解器指纹 " + arm.solverFingerprint + "，行为身份 v" + String(arm.behaviorIdVersion) + " " + arm.behaviorId.slice(0, 16))
    }
    const cost = prepared.prereg.costEstimate
    console.log("  四臂 2x2 费用外推（" + cost.reference.source + " 第 " + cost.reference.lines + " 行）：结算 ¥" + cost.total.projectionSettledCny.toFixed(6) + "，承诺 ¥" + cost.total.projectionCommittedCny.toFixed(6) + "，硬上限 ¥" + String(cost.total.hardCapCny))
    console.log("  预声明机制自检（读已披露存档）：")
    for (const reading of prepared.controlReadings) {
      console.log("    " + reading.id + "（第 " + String(reading.round) + " 轮，"
        + (reading.kind === "negative-control" ? "负对照" : "失误") + "）：机会 "
        + String(reading.opportunities) + "，命中 " + String(reading.occurrences)
        + (reading.settled === null ? "" : "，兑付 " + String(reading.settled))
        + "，状态 " + reading.status)
    }
    const machine = estimateMachineSeconds({ seeds: matrix.seeds })
    console.log("  机时估算（按标定 " + String(TIMING_CALIBRATION.pairMsOff) + " / " + String(TIMING_CALIBRATION.pairMsOn)
      + " ms 每配对单元）：约 " + (machine.seconds / 60).toFixed(1) + " 分钟（" + String(machine.calls) + " 次调用）；"
      + "标定口径见 TIMING_CALIBRATION，换机或换实现需重测")
    console.log("  产物目录：" + outRoot)
    console.log("[v4-pairing] dry-run 通过；正式开跑需要 --execute --approve " + preregHash16)
    return
  }

  const gameVersion = parseGameVersion(FROZEN_GAME_VERSION)
  if (gameVersion === undefined) throw new Error("冻结数据版本无法解析：" + FROZEN_GAME_VERSION)

  if (args.mode === "execute") {
    if (args.approve === null) {
      console.error("[v4-pairing] 拒绝执行：执行模式必须给出 --approve " + preregHash16 + "（审批的是这一份预注册）")
      process.exitCode = 2
      return
    }
    if (args.approve !== preregHash16) {
      console.error("[v4-pairing] 拒绝执行：--approve 与当前预注册哈希前 16 位不一致（实给 " + args.approve + "，期望 " + preregHash16 + "）")
      process.exitCode = 2
      return
    }
    // 先写源清单再跑：写完之后目录里就有产物了，放后面会恒被 alreadyRan 拒绝
    const manifestNote = await writeRuntimeSourceManifest({ giRoot, outRoot })
    console.log("[v4-pairing] 运行时源清单：" + manifestNote.reason)

    const report = await executeMatrix({
      giRoot,
      outRoot,
      seeds: prepared.prereg.seeds.used,
      gameVersion,
      data: getData(gameVersion),
      preregHash: prepared.preregHash,
      warnings: prepared.warnings,
    })
    console.log("[v4-pairing] 报告已写入 " + join(outRoot, "REPORT.md"))
    console.log("[v4-pairing] 结论：" + report.classification.verdict + " —— " + report.classification.statement)
    return
  }

  if (args.mode === "control") {
    const manifestNote = await writeRuntimeSourceManifest({ giRoot, outRoot })
    console.log("[v4-pairing] 运行时源清单：" + manifestNote.reason)
    const control = await runDisclosedControl({
      giRoot,
      outRoot,
      arms: pairingArmsOf(),
      gameVersion,
      data: getData(gameVersion),
    })
    await writeJsonFile(join(outRoot, "control", "comparison.json"), control.comparison)
    await writeFile(join(outRoot, "control", "CONTROL.md"), renderControlMarkdown(control.comparison), "utf-8")
    console.log("[v4-pairing] 对照案例 " + control.comparison.caseId + "（种子 " + String(control.comparison.seed)
      + "，side" + String(control.comparison.planSide) + "，只跑这一个座次）")
    for (const arm of control.comparison.arms) {
      console.log("  臂 " + arm.armId + "：条目 " + String(arm.entries) + "，与存档首个分歧 "
        + (arm.firstDivergenceSeq === null ? "无" : String(arm.firstDivergenceSeq))
        + "，求解器干预 " + String(arm.solverInterventions)
        + "（改选 " + String(arm.solverTakeovers) + "，否决 " + String(arm.solverGuardBlocks) + "）")
    }
    for (const verdict of control.comparison.verdicts) {
      console.log("  [" + verdict.mechanismId + "] " + verdict.comparability + " —— " + verdict.statement)
    }
    for (const warning of control.warnings) console.log("  warning: " + warning)
    console.log("[v4-pairing] 报告已写入 " + join(outRoot, "control", "CONTROL.md"))
    console.log("[v4-pairing] 专项规格测试未在本脚本执行，登记见 control/comparison.json 的 specTests 字段")
    return
  }

  const reportPath = join(outRoot, "report.json")
  if (!existsSync(reportPath)) {
    console.error("[v4-pairing] 没有可汇总的运行产物：" + reportPath)
    process.exitCode = 2
    return
  }
  const report = JSON.parse(await readFile(reportPath, "utf-8")) as PairingReport
  await writeFile(join(outRoot, "REPORT.md"), renderReportMarkdown(report), "utf-8")
  console.log("[v4-pairing] 已按既有产物重渲染 " + join(outRoot, "REPORT.md"))
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main()
}
