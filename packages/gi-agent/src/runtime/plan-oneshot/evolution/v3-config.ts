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
 * v3-config — 决策树多轮演化 V3 管线的**单臂运行清单**（纯函数、零 IO）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-04-plan-evolution-v3-pipeline.md`
 * （`V3` 单线 / `V3-Me` 小种群交替 × `*-Mental` / `*-Tool` 推演工具双臂 = 2×2 对照）。
 *
 * 本模块只做一件事：把「跑一次 V3 臂」所需的全部冻结事实写成**可校验的数据结构**，并在
 * 开跑前 fail-closed 逐项核对。它不启动 run、不读文件、不调模型。
 *
 * 一份配置冻结的是：
 * - **臂**：`v3-mental` / `v3-tool` / `v3-me-mental` / `v3-me-tool`（line × tool 两正交轴）；
 * - **预算**：轮数、等预算 caps（games/calls/tokens）、CRN 每对手每轮局数；
 * - **公共对手矩阵**（`publicOpponents`）：公共参照，≥2 且牌组异构；
 * - **训练/守卫对手矩阵**（`evolutionOpponents`）：独立于公共 refs 的一组或多组冻结树；
 * - **己方牌组**：shareCode；
 * - **种子池**：`seed-pools/1` 配置路径（结构/派生/碰撞/访问控制**全部复用** `seed-pools.ts`）；
 * - **产物**：臂独立 `outDir`（所有路径相对调用方指定的 workspace root）；
 * - **角色模型**与**游戏版本**；
 * - **冻结的 PlanMetricV1 集合**（`plan-metric-set/1` 路径 + 指标 id 清单）；
 * - **小种群参数**（仅 `v3-me-*`）。
 *
 * 纪律（可执行版见 `validateV3Config` 与测试）：
 * 1. **fail closed**：任何未声明/未识别/互相矛盾的字段都报错；**未知键一律拒绝**（静默忽略
 *    会让"我以为配了"变成"其实没配"）。
 * 2. **池口径零重实现**：结构/派生/碰撞/可见性/轮换配对完全相等交给 `seed-pools.ts` 的
 *    `validateSeedPoolsV1`；本模块只补 V3 特有的**轮换完整性**与**角色—消费者映射**。
 * 3. **轮换必须完整**：`E_r = V_{r-1}` 对**每一个** r∈[1..rounds] 都要显式声明，**含 r=1**
 *    （`seed-pools.ts` 自己只强制 r≥2；V3 的 r1 轮换是"初代评级池升格为证据"的唯一路径，
 *    漏声明等于让 r1 的 reflect 读到空证据）。单轮 smoke（rounds=1）也不许省。
 * 4. **E_0 必须存在**：冷启动证据池（role=evidence、round=0）单独严格校验——它是 r0 起草
 *    的证据基线，缺席时 r0 会静默退化成"无证据起草"。
 * 5. **V 只做评级**：访问计划里 role=rating 只归 `rating` 消费者；且用 `seed-pools.ts` 的
 *    `reflectEvidenceSeedsOf` / `ratingSeedsOf` **实际调用**验证（判据同源，不各写一套）。
 * 6. **H 只用一次**：heldout 池恰好一个，访问计划里只出现一次（`final-analysis`，round=null）。
 * 7. **训练/守卫一律 E_r CRN**：种子只来自当轮证据池，且**每轮每对手局数是单一数字**——
 *    结构上不可能出现"各对手混数"。**两座口径**：一局配对 = 同一 raw seed 下两个座位各打
 *    一局 ⇒ `gamesPerOpponentPerRound` 是实际局数、必须偶数 ≥2，而池容量按**配对**计
 *    （需要 `gamesPerOpponentPerRound / 2` 个 raw seed）。
 * 8. **预算门对齐真实日程**：单线（`v3-*`）按 `runV3Cycle` 的实际评估次数计——
 *    r0 冷启动 **E 一次 + V 一次**，之后每轮至多 **E.parent + E.child + V.select**，
 *    每次都对**同一全 roster**（训练 + 公共参照）跑 `gamesPerOpponentPerRound` 场/对手
 *    ⇒ `(2 + 3 × rounds) × per × roster`；child 行为未变时可省，但**预检按全部执行**。
 *    Me（`v3-me-*`）按 `v3-population-cycle` 的真实阶段节律算**精确保守上界**（标
 *    `bound: "conservative-upper"`）：崩溃过滤器最坏情况不淘汰任何候选，故 g0 是
 *    `N0 × (C + 公参)`；之后每代按最坏情况 `M = K+1 + 子代`（K 个父代 + 老冠军必要时单列 +
 *    NE 代 `Npop` 个 / ME 代 ≤`2` 个子代），`M` 棵全跑 `C + 公参`；`V` 每代对
 *    全 roster 评一次（含 g0）。上界按**全部评估都发生**预检：任一代被过滤或少跑只是省预算，
 *    不会让上界失真。超支在开跑前报错，不得 run 中静默截断。
 *    容量腿覆盖**全部会被抽种的池**（`E_0`、`V_0..V_rounds`、`E_1..E_rounds`），`H` 不在内
 *    （只在最终分析用一次）。Me 的 `E_r` 还要满足 **round-robin 摊分**：C 场 = C/2 对，
 *    一对占一个 (seed, 对手)，故 `rawSeeds × 训练对手数 ≥ C/2`；同时 `rawSeeds ≥ per/2`
 *    供公参/V 的 CRN 配对。容量不足与 cap 低估都在开跑前 fail closed。
 * 9. **对照臂共用的不只是预算**：同一 `comparisonGroup` 内**逐对**比较，除
 *    arm/runId/outDir/notes 外 pools、两套对手矩阵、metrics、models、CRN、caps 必须
 *    逐项相等；**同架构（同为单线或同为 Me）的 Mental/Tool 对连 rounds 也必须相等**，
 *    跨架构（`v3-*` × `v3-me-*`）允许 rounds 不同——换掉任何共用项，胜率差就不再归因于
 *    臂本身。不是只拿第一个臂当基准：组内**每一对**都要查（否则排在第一位的臂会遮蔽
 *    另一架构内部的不一致）。两处**口径归一**避免假阳：`models` 按 fallback 到 `author`
 *    之后比较；`population`（与 Me 专属角色）只在两个 Me 臂之间比较。
 *
 * 缺省不启用任何旧行为开关：本模块是**新增**配置面，不被任何既有 CLI 隐式调用。
 */

import { createHash } from "node:crypto"
import { VERSIONS } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { PLAN_METRIC_ID_RE } from "../metric-plan.js"
import {
  reflectEvidenceSeedsOf,
  ratingSeedsOf,
  validateSeedPoolsV1,
  type SeedPoolRole,
  type SeedPoolsV1,
} from "../seed-pools.js"
import { ROUTE_A_PLAN_FEATURES, parseV4RunConfig, v4RunConfigCanonicalOf, type V4RunConfigV1 } from "./v4-behavior-id.js"
import {
  V3_AUTHOR_TURNS_DEFAULT,
  V3_AUTHOR_TURNS_MIN,
  V3_FAST_TURNS_DEFAULT,
  V3_FAST_TURNS_MIN,
  V3_REWRITE_TURNS_DEFAULT,
  V3_REWRITE_TURNS_MIN,
  V3_MODEL_DEFAULT_MAX_TOKENS,
  v3EffectiveFastTurnsOf,
  v3EffectiveRewriteTurnsOf,
} from "./v3-budget-defaults.js"

export const V3_STRATEGY_PROFILES = [
  "v3_baseline",
  "v3_prompt_fix",
  "v3_default_opener",
  "v3_independent_single",
  "v3_independent_single_fallback",
  "v3_independent_single_per_opponent_gate",
  "v3_staged_independent_single",
] as const
export type V3StrategyProfile = (typeof V3_STRATEGY_PROFILES)[number]

/** V3 策略改进消融配置（可选；缺省 = 旧 V3 行为逐字节不变） */
export interface V3StrategyConfigV1 {
  readonly profile: V3StrategyProfile
  /** 两阶段 E_r 快筛每对手局数（偶数，2 <= x < gamesPerOpponentPerRound） */
  readonly quickGamesPerOpponent?: number
  /** 按 raw seed 聚类 bootstrap */
  readonly clusterBySeed?: boolean
  /** r0 冷启动记录同批种子+同座位组合 General-only 对照 */
  readonly recordGeneralControl?: boolean
  /** `v3_staged_independent_single` 开始尝试向独立 Single 升级的起始轮次（1..rounds） */
  readonly promotionStartRound?: number
}

/** 配置 schema（改动即口径断点） */
export const V3_CONFIG_SCHEMA = "plan-evolution-v3/1" as const

/** trace 签名序列化模式（缺省 `"full"`；`"lean"` 以短哈希指针代替整份签名） */
export const V3_TRACE_SIGNATURES = ["full", "lean"] as const
export type V3TraceSignatures = (typeof V3_TRACE_SIGNATURES)[number]
export const V3_TRACE_SIGNATURES_DEFAULT: V3TraceSignatures = "full"

/**
 * 三个预算缺省值定义在 `v3-budget-defaults.ts`（**零 import、零副作用**）：
 * `plan:author` 的冷启动只需要数字，不能经由本模块把 `@gi-tcg/core` /
 * `@gi-tcg/assets-manager` 等引擎依赖提前拉进进程（实测源码模式下会把
 * esbuild 的 `__name` 助手初始化顺序打坏，CLI 冷启动直接 TypeError）。
 * 这里 re-export 保持既有导入点不变，单一来源仍是那个文件。
 */
export {
  V3_AUTHOR_TURNS_DEFAULT,
  V3_AUTHOR_TURNS_MIN,
  V3_FAST_TURNS_DEFAULT,
  V3_FAST_TURNS_MIN,
  V3_REWRITE_TURNS_DEFAULT,
  V3_REWRITE_TURNS_MIN,
  V3_MODEL_DEFAULT_MAX_TOKENS,
} from "./v3-budget-defaults.js"

/** 四个对照臂（2 个正交轴：line = 单线/小种群；tool = 无工具心算/确定性沙盒） */
export const V3_ARMS = ["v3-mental", "v3-tool", "v3-me-mental", "v3-me-tool"] as const
export const V3_EXTRA_ARMS = [
  "v4-me-mental",
  "v3-tool-prob",
  "v3-me-tool-prob",
  "v3-tool-matched",
  "v3-me-tool-matched",
] as const
export type V3Arm = (typeof V3_ARMS)[number] | (typeof V3_EXTRA_ARMS)[number]

/** 演化线：`single` = V3 单线血统；`me` = V3-Me 小种群交替（NE ⇄ ME） */
export const V3_ARM_LINES = ["single", "me"] as const
export type V3ArmLine = (typeof V3_ARM_LINES)[number]

/** 推演工具臂：`mental` = 禁用任何模拟工具；`tool` = 开放确定性规则沙盒 */
export const V3_ARM_TOOLS = ["mental", "tool"] as const
export type V3ArmTool = (typeof V3_ARM_TOOLS)[number]

/** 臂的分解（`population` = 该臂是否需要 `population` 段） */
export interface V3ArmParts {
  arm: V3Arm
  line: V3ArmLine
  tool: V3ArmTool
  population: boolean
}

/** 臂 → 两个正交轴（唯一分解点；CLI/报告不得各写一份映射） */
export function v3ArmPartsOf(arm: V3Arm): V3ArmParts {
  const population = arm.startsWith("v3-me-") || arm === "v4-me-mental"
  const tool: V3ArmTool = arm.includes("-tool") ? "tool" : "mental"
  return { arm, line: population ? "me" : "single", tool, population }
}

/** 该对照臂是否启用确定性精确概率计算工具（拆池 probCalls<=2） */
export function v3ArmUsesProbTool(arm: V3Arm): boolean {
  return arm === "v3-tool-prob" || arm === "v3-me-tool-prob"
}

/** 该对照臂的 rule-sandbox 最大 COR 配额（matched 控制臂为 4，其余为 2） */
export function v3ArmRuleCorMax(arm: V3Arm): number {
  return arm === "v3-tool-matched" || arm === "v3-me-tool-matched" ? 4 : 2
}

/** 标识符形态（进目录名与产物键，故收得比自由文本紧） */
export const V3_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/
/** sha256 十六进制小写形态 */
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

// ── 配置结构 ──────────────────────────────────────────────────────────────

/** 一个冻结树对手（公共 refs 与训练/守卫矩阵共用同一形状） */
export interface V3OpponentV1 {
  /** 可区分 ref id（对手矩阵的键；public ∪ evolution 全局唯一、进报告与切片名） */
  id: string
  /** 对手卡组分享码（解码校验；公共矩阵要求异构） */
  deckCode: string
  /** 冻结决策树路径（相对 workspace root；不得含 `..`、不得为绝对路径） */
  planPath: string
  /** 该冻结树的 planId（运行时会与文件对账；配置期只查形态与唯一性） */
  planId: string
  /** 可选冻结凭据：该树字节的 sha256（给了才校验形态） */
  planSha256?: string
}

/** 一组训练/守卫对手（"一组或多组"；组 id 全局唯一） */
export interface V3OpponentGroupV1 {
  /** 组 id（可区分 ref id 形态） */
  id: string
  /** 组内对手（≥1，形状与公共 refs 相同） */
  opponents: readonly V3OpponentV1[]
}

/** 等预算 caps（三轴都必须显式给出，缺一不可） */
export interface V3CapsV1 {
  /** 总对局数上限 */
  games: number
  /** 总 LLM 调用数上限 */
  calls: number
  /** 总 token 上限 */
  tokens: number
}

/**
 * CRN（common random numbers）声明：训练/守卫对局的种子纪律。
 *
 * 为什么"每轮每对手局数"是**单一数字**而不是每对手一份清单：CRN 要求同一轮的同一组种子
 * 在**所有**对手上复用（吃牌运气在对手之间被拉平）；一旦允许逐对手不同局数，对手之间就
 * 不再可比，配对差的方差优势也就没了。故本结构从形状上排除了"混数"。
 *
 * **两座口径**：一局配对 = 同一 raw seed 下的**两个座位**（side 0 / side 1）各打一局，
 * 因此 `gamesPerOpponentPerRound` 是**实际对局数**，必须是**偶数且 ≥2**；而池容量按
 * **配对**计——每个 raw seed 产出一对（两座），故需要 `gamesPerOpponentPerRound / 2`
 * 个 raw seed（见 `validateV3Config` 的容量腿）。
 */
export interface V3CrnV1 {
  /** 每轮、每个对手的**实际对局数**（偶数、≥2；= 2 × raw seed 配对数） */
  gamesPerOpponentPerRound: number
  /** 契约字面量：训练/守卫种子只来自当轮 `E_r`（写 false / 省略即非法） */
  seedsFromEvidencePool: true
}

/** 每个 raw seed 产生的座位数（两座一对；容量腿的除数） */
export const V3_SEATS_PER_SEED = 2

/** 角色模型引用（provider 可选；其余字段与既有 LLM 契约同形） */
export interface V3ModelRefV1 {
  /** LLM provider 路由（缺省 = 部署侧默认） */
  provider?: string
  /** 模型名（必填） */
  model: string
  /** 单次调用输出上限（可选；缺省用模型默认） */
  maxTokens?: number
}

/**
 * 各角色的模型。
 *
 * `author` 必填；其余角色缺省回退 `author`（同一模型跑完全部阶段是合法配置）。
 * `metaInsight` / `crossover` 只在 `v3-me-*` 上有必需语义（缺省回退 author 时给 warning）。
 */
export interface V3ModelsV1 {
  author: V3ModelRefV1
  reflect?: V3ModelRefV1
  rewrite?: V3ModelRefV1
  metaInsight?: V3ModelRefV1
  crossover?: V3ModelRefV1
}

/** 冻结的自主中间指标集合（`plan-metric-set/1`） */
export interface V3MetricsV1 {
  /** 冻结指标集文件路径（相对 workspace root） */
  setPath: string
  /** 可选冻结凭据：文件 sha256 */
  setSha256?: string
  /** 本 run 启用的指标 id 清单（非空、唯一、匹配 PLAN_METRIC_ID_RE） */
  metricIds: readonly string[]
}

/** V3-Me 快筛阶段 Q 的**冻结**总场数（每候选对训练 roster 的实际总场，含两座；不乘对手数） */
export const V3_QUICK_GAMES = 16
/** 确认阶段 C 的默认终计数（含两座；偶数） */
export const V3_CONFIRM_GAMES_DEFAULT = 32
/** 确认阶段 C 的下限（偶数） */
export const V3_CONFIRM_GAMES_MIN = 32
/** 确认阶段 C 的上限（偶数） */
export const V3_CONFIRM_GAMES_MAX = 48
/** ME 代子代数的规格上界（每代 ≤2；预算上界按 2 计） */
export const V3_ME_MAX_CHILDREN = 2

/**
 * 小种群参数（仅 `v3-me-*`）。
 *
 * - `n0 ≥ 2`（初始种群要有可比候选）；
 * - `npop ≥ 1`（每代子代数）；
 * - **`3 ≤ k ≤ n0`**（父代池规模；`k≥3` 才装得下"Top-2 终局得分 + 1 个异构保护槽"）；
 * - `neRounds ≥ 1` / `meRounds ≥ 1`（NE 连续若干轮后插 1 轮 ME）；
 * - `0 < pcEnd ≤ pcStart < 1`（杂交概率线性递减）；
 * - `quickGames` / `confirmGames` 是**两阶段场数的阶段名**（可选，缺省见
 *   `v3StagesOf`）：`Q` 固定 16、`C` 是偶数 32–48 的终计数（缺省 32）。
 *
 * 提案默认 `N0=4 / Npop=3 / K=3` 是默认而非契约——这里只查内部一致性。
 */
export interface V3PopulationV1 {
  n0: number
  npop: number
  k: number
  neRounds: number
  meRounds: number
  pcStart: number
  pcEnd: number
  /**
   * 快筛阶段每个候选的训练总场（含两座）。
   *
   * 可省略（缺省 `V3_QUICK_GAMES = 16`）；显式写出时**只接受 16**——Q 是冻结口径，
   * 允许该键存在只为让运行清单自解释，不提供第二个自由度。
   */
  quickGames?: number
  /**
   * 确认阶段每个候选的**终计数**训练总场（含两座）。
   *
   * 可省略（缺省 `V3_CONFIRM_GAMES_DEFAULT = 32`）；显式写出时必须为 32–48 内的偶数。
   * `C` 是终计数不是增量：补跑只补 `C − Q`（`incrementPlanOf`）。
   */
  confirmGames?: number
}

/** 解析后的阶段场数（缺省已落定；调用方不得各写一份默认值） */
export interface V3StagesV1 {
  quickGames: number
  confirmGames: number
}

/**
 * `population` 的阶段场数（缺省落定）：Q 固定 16；C 缺省 32、偶数 32–48。
 *
 * 这是 Q/C 的**唯一读取口**：调度器、预算上界与报告都从这里取，避免"某处默认 32、
 * 另一处默认 48"的口径漂移。
 */
export function v3StagesOf(population: V3PopulationV1): V3StagesV1 {
  return {
    quickGames: population.quickGames ?? V3_QUICK_GAMES,
    confirmGames: population.confirmGames ?? V3_CONFIRM_GAMES_DEFAULT,
  }
}

/**
 * 第 `generation` 代属于哪个阶段（NE / ME），与 `v3-population-cycle` 的 `stageOf`
 * 同一判据：`neRounds` 个 NE 代后接 `meRounds` 个 ME 代，跨代循环。
 *
 * 放在配置侧是因为**预算上界必须与阶段节律同源**：上界要逐代判断该代产生
 * `npop` 个还是 ≤2 个子代，不能在两个模块各写一套轮转公式。
 */
export function v3PopulationStageOf(population: V3PopulationV1, generation: number): "ne" | "me" {
  if (generation < 1) return "ne"
  const neRounds = Math.max(1, population.neRounds)
  const meRounds = Math.max(0, population.meRounds)
  const period = neRounds + meRounds
  return (generation - 1) % period < neRounds ? "ne" : "me"
}

/** 单臂运行清单（本模块的唯一顶层结构） */
export interface V3ConfigV1 {
  schema: typeof V3_CONFIG_SCHEMA
  /** 本次 run 的稳定标识（进产物目录与报告） */
  runId: string
  arm: V3Arm
  /** 游戏版本（core `VERSIONS` 白名单） */
  gameVersion: string
  /**
   * 演化轮数（**≥1**）。
   *
   * `rounds=1` 是**小额 smoke**：只有 r0 起草 + r1 一轮，没有 r2 及以后的证据回灌 ⇒
   * 校验给 warning（不是 error），允许预先声明。
   */
  rounds: number
  /**
   * author 起草 harness 的轮次上限（可选；缺省 `V3_AUTHOR_TURNS_DEFAULT` = 9，下限 3）。
   *
   * 只作用于 author 阶段（General / Single / 种群子代起草），不动快环 reflect 的轮次。
   * 同 `comparisonGroup` 的各臂必须取同一生效值（省略与显式写缺省值等价）；否则"多给几轮
   * 纠正格式"会混进臂间差异。
   */
  authorTurns?: number
  /** 快环 reflect --patch 与种群 mutation 的轮次上限；默认 8，最低 3。 */
  fastTurns?: number
  /** 慢环 rewrite 的轮次上限；默认与 authorTurns 同为 9，最低 3。 */
  rewriteTurns?: number
  /** 己方卡组分享码 */
  deckCode: string
  /** 臂独立产物目录（相对 workspace root；不得含 `..`） */
  outDir: string
  /** `seed-pools/1` 配置路径（相对 workspace root） */
  seedPoolsPath: string
  /** 公共参照对手矩阵（≥2、牌组异构） */
  publicOpponents: readonly V3OpponentV1[]
  /** 训练/守卫对手矩阵（≥1 组；与公共 refs 树级互斥） */
  evolutionOpponents: readonly V3OpponentGroupV1[]
  /** CRN 种子纪律与每轮每对手局数 */
  crn: V3CrnV1
  /** 等预算 caps */
  caps: V3CapsV1
  /** 角色模型 */
  models: V3ModelsV1
  /** 冻结指标集 */
  metrics: V3MetricsV1
  /** 小种群参数（`v3-me-*` 必填；`v3-*` 必须缺席） */
  population?: V3PopulationV1
  /**
   * 本臂的 **V4 运行配置**（增量可选键；缺省 = V3 基线，行为与旧 run 逐字节一致）。
   *
   * 它是"受信配置"的身份来源：训练侧算行为身份、post-freeze 重算身份、H 打分身份都必须用
   * **同一份**（`inputs/manifest.json` 冻结副本里的这一份），否则"按 A 配置重算、按 B 配置
   * 打分"会让 H 读数挂到错误的树上。
   *
   * 结构见 `./v4-behavior-id.js` 的 `V4RunConfigV1`（求解器开关/版本/展开预算 + 静态能力）。
   * 它**不**进 `sharedProjectionOf`：2×2 消融里各臂的求解器/V4 轴本来就不同，把它算进
   * 公平性比较会让合法对照被判"口径不一致"；它只进本臂 `configId`（身份）与行为哈希。
   */
  runConfig?: V4RunConfigV1
  /** V3 策略改进消融配置（增量可选；缺省 = 旧 V3 逐字节不变） */
  strategyConfig?: V3StrategyConfigV1
  /** trace 签名模式（可选，缺省 `"full"`；`"lean"` = 16-hex 短哈希指针，消费侧从 state log 回填） */
  traceSignatures?: V3TraceSignatures
  /** Opt-in read-only E_r telemetry Pull pool; tool arms only. */
  telemetryTool?: boolean
  /** Opt-in filtered E_r summary in the first reflection context. */
  telemetryPush?: boolean
  /** 等预算/等口径对照分组名（同组各臂必须共用 pools/refs/metrics/models/caps） */
  comparisonGroup?: string
  /** 自由备注（不进任何判据） */
  notes?: string
}

// ── 生效预算（receipt 必须写明"实际用了多少"，不能只留一个哈希）─────────────

/** 角色清单（唯一来源；模型解析、receipt 与对照投影都用它） */
export const V3_MODEL_ROLES = ["author", "reflect", "rewrite", "metaInsight", "crossover"] as const
export type V3ModelRole = (typeof V3_MODEL_ROLES)[number]

/** 某角色**实际生效**的模型预算（缺省值已落定，不是"没写"） */
export interface V3EffectiveModelBudget {
  readonly role: V3ModelRole
  readonly model: string
  readonly provider?: string
  /** 单次调用输出上限（已取缺省） */
  readonly maxTokens: number
  /** `config` = 配置显式给出；`default` = 取 `V3_MODEL_DEFAULT_MAX_TOKENS` */
  readonly maxTokensSource: "config" | "default"
  /** `config` = 该角色显式配置；`author-fallback` = 回退到 author */
  readonly modelSource: "config" | "author-fallback"
}

/**
 * 解出**每个角色实际生效**的模型预算（纯函数、零 IO）。
 *
 * 为什么要它：`v3ConfigIdOf` 是内容哈希，历史 run 的隐式缺省与今天的隐式缺省可能同 id
 * （`authorTurns` 为兼容旧 receipt 只在显式写出时入投影）。新执行的冻结回执不能只留哈希，
 * 必须把"实际轮数 + 每个角色的实际 token 上限"写成可读数字，否则事后无法确认这份凭条
 * 用的到底是 3 轮还是 9 轮、输出上限是 65536 还是 24576。
 *
 * **fail closed**：模型名空/`maxTokens` 非正整数 ⇒ 抛错（不回退猜默认值）。
 */
export function v3EffectiveModelBudgetsOf(config: V3ConfigV1): readonly V3EffectiveModelBudget[] {
  const author = config.models?.author
  if (author === undefined) throw new Error("config.models.author 必填（无法解出生效模型预算）")
  return V3_MODEL_ROLES.map((role) => {
    const explicit = config.models[role]
    const ref = explicit ?? author
    const model = typeof ref.model === "string" ? ref.model.trim() : ""
    if (model.length === 0) throw new Error(`config.models.${role}.model 必须是非空字符串`)
    const maxTokens = ref.maxTokens ?? V3_MODEL_DEFAULT_MAX_TOKENS
    if (!Number.isInteger(maxTokens) || maxTokens < 1) {
      throw new Error(`config.models.${role}.maxTokens 必须是 ≥1 的整数（实为 ${JSON.stringify(ref.maxTokens)}）`)
    }
    return {
      role,
      model,
      ...(typeof ref.provider === "string" && ref.provider.trim().length > 0 ? { provider: ref.provider.trim() } : {}),
      maxTokens,
      maxTokensSource: ref.maxTokens === undefined ? "default" : "config",
      modelSource: explicit === undefined && role !== "author" ? "author-fallback" : "config",
    }
  })
}

/** 生效的 author 起草轮次（缺省 9；<3 直接抛错，不做"警告后照跑"）。
 *
 * 定义在 `v3-budget-defaults.ts`（零 import）：演员模块与审计脚本只需这个判据，
 * 不应为了它把整棵 v3-config（含 `@gi-tcg/core`）拉进冷启动进程。
 */
export { v3EffectiveAuthorTurnsOf, v3EffectiveFastTurnsOf, v3EffectiveRewriteTurnsOf } from "./v3-budget-defaults.js"

// ── 基础工具 ──────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
}

/**
 * 仓库相对路径形态：非空、非绝对、无 `..` 段、无反斜杠（跨平台一致）。
 * 所有这类路径都由调用方指定的 workspace root 解析（见 `v3ResolvePathsOf`）。
 */
function isRepoRelativePath(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false
  const raw = value.trim()
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) return false
  if (raw.includes("\\")) return false
  return !raw.split("/").some((segment) => segment === ".." || segment === "")
}

/** 未知键一律拒绝（fail closed；`allow` 是显式白名单） */
function rejectUnknownKeys(value: Record<string, unknown>, allow: readonly string[], at: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allow.includes(key)) errors.push(`${at}.${key} 是未知键（本 schema 只接受 ${allow.join(" / ")}）`)
  }
}

// ── 结构解析 ──────────────────────────────────────────────────────────────

function parseModelRef(value: unknown, at: string, errors: string[]): V3ModelRefV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  rejectUnknownKeys(value, ["provider", "model", "maxTokens"], at, errors)
  const before = errors.length
  if (!isNonEmptyString(value.model)) errors.push(`${at}.model 必填（模型名）`)
  if (value.provider !== undefined && !isNonEmptyString(value.provider)) {
    errors.push(`${at}.provider 必须是非空字符串`)
  }
  if (value.maxTokens !== undefined && !isPositiveInt(value.maxTokens)) {
    errors.push(`${at}.maxTokens 必须是 ≥1 的整数（实为 ${JSON.stringify(value.maxTokens)}）`)
  }
  if (errors.length > before) return null
  const out: V3ModelRefV1 = { model: (value.model as string).trim() }
  if (value.provider !== undefined) out.provider = (value.provider as string).trim()
  if (value.maxTokens !== undefined) out.maxTokens = value.maxTokens as number
  return out
}

/** 冻结树对手（公共 refs 与训练/守卫矩阵复用同一 parser，形状不漂移） */
function parseOpponent(value: unknown, at: string, errors: string[]): V3OpponentV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  rejectUnknownKeys(value, ["id", "deckCode", "planPath", "planId", "planSha256"], at, errors)
  const before = errors.length
  if (!isNonEmptyString(value.id) || !V3_ID_RE.test(value.id)) {
    errors.push(`${at}.id 非法：${JSON.stringify(value.id)}（需匹配 ${V3_ID_RE.source}，用作对手 ref id 与路径键）`)
  }
  if (!isNonEmptyString(value.deckCode)) errors.push(`${at}.deckCode 必填（对手卡组分享码）`)
  if (!isRepoRelativePath(value.planPath)) {
    errors.push(`${at}.planPath 必须是相对 workspace root 的路径且不得含 ".."/反斜杠（实为 ${JSON.stringify(value.planPath)}）`)
  }
  if (!isNonEmptyString(value.planId)) errors.push(`${at}.planId 必填（冻结树的 planId）`)
  if (value.planSha256 !== undefined && !SHA256_HEX_RE.test(String(value.planSha256))) {
    errors.push(`${at}.planSha256 必须是 64 位小写十六进制 sha256（实为 ${JSON.stringify(value.planSha256)}）`)
  }
  if (errors.length > before) return null
  const out: V3OpponentV1 = {
    id: (value.id as string).trim(),
    deckCode: (value.deckCode as string).trim(),
    planPath: (value.planPath as string).trim(),
    planId: (value.planId as string).trim(),
  }
  if (value.planSha256 !== undefined) out.planSha256 = String(value.planSha256)
  return out
}

function parseOpponentGroup(value: unknown, at: string, errors: string[]): V3OpponentGroupV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（{ id, opponents }）`)
    return null
  }
  rejectUnknownKeys(value, ["id", "opponents"], at, errors)
  const before = errors.length
  if (!isNonEmptyString(value.id) || !V3_ID_RE.test(value.id)) {
    errors.push(`${at}.id 非法：${JSON.stringify(value.id)}（需匹配 ${V3_ID_RE.source}）`)
  }
  const opponents: V3OpponentV1[] = []
  if (!Array.isArray(value.opponents) || value.opponents.length === 0) {
    errors.push(`${at}.opponents 必须是 ≥1 项的数组（组内至少要有一个冻结树对手）`)
  } else {
    value.opponents.forEach((item, index) => {
      const parsed = parseOpponent(item, `${at}.opponents[${index}]`, errors)
      if (parsed) opponents.push(parsed)
    })
  }
  if (errors.length > before) return null
  return { id: (value.id as string).trim(), opponents }
}

function parseCaps(value: unknown, at: string, errors: string[]): V3CapsV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（games/calls/tokens 三轴都要显式给出）`)
    return null
  }
  rejectUnknownKeys(value, ["games", "calls", "tokens"], at, errors)
  const before = errors.length
  for (const key of ["games", "calls", "tokens"] as const) {
    if (!isPositiveInt(value[key])) {
      errors.push(`${at}.${key} 必须是 ≥1 的整数（实为 ${JSON.stringify(value[key])}）`)
    }
  }
  if (errors.length > before) return null
  return { games: value.games as number, calls: value.calls as number, tokens: value.tokens as number }
}

function parseCrn(value: unknown, at: string, errors: string[]): V3CrnV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（{ gamesPerOpponentPerRound, seedsFromEvidencePool: true }）`)
    return null
  }
  rejectUnknownKeys(value, ["gamesPerOpponentPerRound", "seedsFromEvidencePool"], at, errors)
  const before = errors.length
  if (!isPositiveInt(value.gamesPerOpponentPerRound)) {
    errors.push(`${at}.gamesPerOpponentPerRound 必须是 ≥1 的整数（实为 ${JSON.stringify(value.gamesPerOpponentPerRound)}）`)
  } else {
    const games = value.gamesPerOpponentPerRound as number
    if (games < 2) {
      errors.push(`${at}.gamesPerOpponentPerRound 必须 ≥2（实为 ${games}）：一局配对 = 两个座位各打一局，至少要一对`)
    } else if (games % V3_SEATS_PER_SEED !== 0) {
      errors.push(
        `${at}.gamesPerOpponentPerRound=${games} 必须是偶数：每个 raw seed 产出两座一对`,
      )
    }
  }
  if (value.seedsFromEvidencePool !== true) {
    errors.push(
      `${at}.seedsFromEvidencePool 必须是字面量 true：训练/守卫对局的种子只允许来自当轮 E_r（CRN 同种子跨对手）；`
        + `实为 ${JSON.stringify(value.seedsFromEvidencePool)}`,
    )
  }
  if (errors.length > before) return null
  return { gamesPerOpponentPerRound: value.gamesPerOpponentPerRound as number, seedsFromEvidencePool: true }
}

function parseMetrics(value: unknown, at: string, errors: string[]): V3MetricsV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象`)
    return null
  }
  rejectUnknownKeys(value, ["setPath", "setSha256", "metricIds"], at, errors)
  const before = errors.length
  if (!isRepoRelativePath(value.setPath)) {
    errors.push(`${at}.setPath 必须是相对 workspace root 的路径且不得含 ".."/反斜杠（实为 ${JSON.stringify(value.setPath)}）`)
  }
  if (value.setSha256 !== undefined && !SHA256_HEX_RE.test(String(value.setSha256))) {
    errors.push(`${at}.setSha256 必须是 64 位小写十六进制 sha256（实为 ${JSON.stringify(value.setSha256)}）`)
  }
  const ids: string[] = []
  if (!Array.isArray(value.metricIds) || value.metricIds.length === 0) {
    errors.push(`${at}.metricIds 必须是非空数组（冻结的 PlanMetricV1 指标 id 清单）`)
  } else {
    const seen = new Set<string>()
    value.metricIds.forEach((id, index) => {
      if (!isNonEmptyString(id) || !PLAN_METRIC_ID_RE.test(id)) {
        errors.push(`${at}.metricIds[${index}] 非法：${JSON.stringify(id)}（需匹配 ${PLAN_METRIC_ID_RE.source}）`)
        return
      }
      if (seen.has(id)) {
        errors.push(`${at}.metricIds[${index}] 重复：${id}`)
        return
      }
      seen.add(id)
      ids.push(id)
    })
  }
  if (errors.length > before) return null
  const out: V3MetricsV1 = {
    setPath: (value.setPath as string).trim(),
    metricIds: ids,
  }
  if (value.setSha256 !== undefined) out.setSha256 = String(value.setSha256)
  return out
}

function parsePopulation(value: unknown, at: string, errors: string[]): V3PopulationV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（v3-me-* 的父代池参数）`)
    return null
  }
  rejectUnknownKeys(value, ["n0", "npop", "k", "neRounds", "meRounds", "pcStart", "pcEnd", "quickGames", "confirmGames"], at, errors)
  const before = errors.length
  for (const key of ["n0", "npop", "k", "neRounds", "meRounds"] as const) {
    if (!isPositiveInt(value[key])) {
      errors.push(`${at}.${key} 必须是 ≥1 的整数（实为 ${JSON.stringify(value[key])}）`)
    }
  }
  // 阶段名（可选）：Q 固定 16；C 偶数 32–48。两者都显式给出时 C ≥ Q。
  if (value.quickGames !== undefined) {
    if (!isPositiveInt(value.quickGames) || value.quickGames !== V3_QUICK_GAMES) {
      errors.push(
        `${at}.quickGames 必须固定为 ${V3_QUICK_GAMES}（Q 是冻结快筛场数；实为 ${JSON.stringify(value.quickGames)}）`,
      )
    }
  }
  if (value.confirmGames !== undefined) {
    const confirm = value.confirmGames
    if (!isPositiveInt(confirm) || confirm % 2 !== 0 || confirm < V3_CONFIRM_GAMES_MIN || confirm > V3_CONFIRM_GAMES_MAX) {
      errors.push(
        `${at}.confirmGames 必须是 ${V3_CONFIRM_GAMES_MIN}–${V3_CONFIRM_GAMES_MAX} 内的偶数`
          + `（C 是两座口径的终计数；实为 ${JSON.stringify(confirm)}）`,
      )
    }
  }
  if (errors.length === before) {
    const n0 = value.n0 as number
    const k = value.k as number
    if (n0 < 2) errors.push(`${at}.n0 必须 ≥2（初始种群要有可比候选；实为 ${n0}）`)
    if (k < 3) {
      errors.push(`${at}.k 必须 ≥3（实为 ${k}）：父代池要容纳"Top-2 终局得分 + 1 个异构保护槽"`)
    }
    if (k > n0) errors.push(`${at}.k（${k}）不得大于 n0（${n0}）：父代池从初始种群起维护`)
  }
  for (const key of ["pcStart", "pcEnd"] as const) {
    const v = value[key]
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v >= 1) {
      errors.push(`${at}.${key} 必须是 (0,1) 内的实数（杂交概率；实为 ${JSON.stringify(v)}）`)
    }
  }
  if (errors.length === before) {
    const start = value.pcStart as number
    const end = value.pcEnd as number
    if (end > start) errors.push(`${at}.pcEnd（${end}）不得大于 pcStart（${start}）：提案口径是 pc 随进度线性递减`)
    const quick = (value.quickGames as number | undefined) ?? V3_QUICK_GAMES
    const confirm = (value.confirmGames as number | undefined) ?? V3_CONFIRM_GAMES_DEFAULT
    if (confirm < quick) {
      errors.push(`${at}.confirmGames（${confirm}）不得小于 quickGames（${quick}）：C 是终计数，Q 是其前缀`)
    }
  }
  if (errors.length > before) return null
  const out: V3PopulationV1 = {
    n0: value.n0 as number,
    npop: value.npop as number,
    k: value.k as number,
    neRounds: value.neRounds as number,
    meRounds: value.meRounds as number,
    pcStart: value.pcStart as number,
    pcEnd: value.pcEnd as number,
  }
  if (value.quickGames !== undefined) out.quickGames = value.quickGames as number
  if (value.confirmGames !== undefined) out.confirmGames = value.confirmGames as number
  return out
}

function parseModels(value: unknown, at: string, errors: string[]): V3ModelsV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（author 必填）`)
    return null
  }
  rejectUnknownKeys(value, ["author", "reflect", "rewrite", "metaInsight", "crossover"], at, errors)
  const before = errors.length
  const author = parseModelRef(value.author, `${at}.author`, errors)
  const reflect = value.reflect === undefined ? null : parseModelRef(value.reflect, `${at}.reflect`, errors)
  const rewrite = value.rewrite === undefined ? null : parseModelRef(value.rewrite, `${at}.rewrite`, errors)
  const metaInsight = value.metaInsight === undefined ? null : parseModelRef(value.metaInsight, `${at}.metaInsight`, errors)
  const crossover = value.crossover === undefined ? null : parseModelRef(value.crossover, `${at}.crossover`, errors)
  if (errors.length > before || author === null) return null
  const out: V3ModelsV1 = { author }
  if (reflect) out.reflect = reflect
  if (rewrite) out.rewrite = rewrite
  if (metaInsight) out.metaInsight = metaInsight
  if (crossover) out.crossover = crossover
  return out
}

function parseStrategyConfig(value: unknown, at: string, errors: string[]): V3StrategyConfigV1 | null {
  if (!isPlainObject(value)) {
    errors.push(`${at} 必须是对象（{ profile, ... }）`)
    return null
  }
  rejectUnknownKeys(value, ["profile", "quickGamesPerOpponent", "clusterBySeed", "recordGeneralControl", "promotionStartRound"], at, errors)
  const before = errors.length
  if (typeof value.profile !== "string" || !(V3_STRATEGY_PROFILES as readonly string[]).includes(value.profile)) {
    errors.push(`${at}.profile 必须是 ${V3_STRATEGY_PROFILES.join(" / ")} 之一（实为 ${JSON.stringify(value.profile)}）`)
  }
  if (value.quickGamesPerOpponent !== undefined) {
    if (!isPositiveInt(value.quickGamesPerOpponent) || value.quickGamesPerOpponent % V3_SEATS_PER_SEED !== 0 || value.quickGamesPerOpponent < 2) {
      errors.push(`${at}.quickGamesPerOpponent 必须是 ≥2 的偶数（实为 ${JSON.stringify(value.quickGamesPerOpponent)}）`)
    }
  }
  if (value.clusterBySeed !== undefined && typeof value.clusterBySeed !== "boolean") {
    errors.push(`${at}.clusterBySeed 必须是布尔值`)
  }
  if (value.recordGeneralControl !== undefined && typeof value.recordGeneralControl !== "boolean") {
    errors.push(`${at}.recordGeneralControl 必须是布尔值`)
  }
  if (value.promotionStartRound !== undefined && !isPositiveInt(value.promotionStartRound)) {
    errors.push(`${at}.promotionStartRound 必须是正整数（实为 ${JSON.stringify(value.promotionStartRound)}）`)
  }
  if (errors.length > before) return null
  const out: V3StrategyConfigV1 = {
    profile: value.profile as V3StrategyProfile,
    ...(value.quickGamesPerOpponent !== undefined ? { quickGamesPerOpponent: value.quickGamesPerOpponent as number } : {}),
    ...(value.clusterBySeed !== undefined ? { clusterBySeed: value.clusterBySeed as boolean } : {}),
    ...(value.recordGeneralControl !== undefined ? { recordGeneralControl: value.recordGeneralControl as boolean } : {}),
    ...(value.promotionStartRound !== undefined ? { promotionStartRound: value.promotionStartRound as number } : {}),
  }
  return out
}

const TOP_LEVEL_KEYS = [
  "schema",
  "runId",
  "arm",
  "gameVersion",
  "rounds",
  "authorTurns",
  "fastTurns",
  "rewriteTurns",
  "deckCode",
  "outDir",
  "seedPoolsPath",
  "publicOpponents",
  "evolutionOpponents",
  "crn",
  "caps",
  "models",
  "metrics",
  "population",
  "comparisonGroup",
  "notes",
  "runConfig",
  "strategyConfig",
  "traceSignatures",
  "telemetryTool",
  "telemetryPush",
] as const

/** Route A admits one experimental configuration, never solver-on or a subset of features. */
export function routeAExperimentEnabled(config?: V4RunConfigV1 | null): boolean {
  return !!config && !config.turnSolver.enabled && !config.impliedBy?.length && config.executionPolicy === undefined
    && config.planFeatures.length === ROUTE_A_PLAN_FEATURES.length && ROUTE_A_PLAN_FEATURES.every(f => config.planFeatures.includes(f))
}

/** 只查形状/枚举/唯一性；轮换、decode、版本等语义由 validateV3Config 检验。 */
export function parseV3Config(raw: unknown): { config: V3ConfigV1 | null; errors: string[] } {
  const errors: string[] = []
  if (!isPlainObject(raw)) {
    return { config: null, errors: ["v3 config 必须是 JSON 对象"] }
  }
  rejectUnknownKeys(raw, TOP_LEVEL_KEYS, "config", errors)

  if (raw.schema !== V3_CONFIG_SCHEMA) {
    errors.push(`schema 必须是 ${JSON.stringify(V3_CONFIG_SCHEMA)}（实为 ${JSON.stringify(raw.schema)}）`)
  }
  if (!isNonEmptyString(raw.runId) || !V3_ID_RE.test(raw.runId)) {
    errors.push(`runId 非法：${JSON.stringify(raw.runId)}（需匹配 ${V3_ID_RE.source}）`)
  }
  if (!(V3_EXTRA_ARMS as readonly string[]).includes(String(raw.arm)) && !(V3_ARMS as readonly string[]).includes(String(raw.arm))) {
    errors.push(`arm 必须是 ${[...V3_ARMS, ...V3_EXTRA_ARMS].join(" / ")} 之一（实为 ${JSON.stringify(raw.arm)}）`)
  }
  if (!isNonEmptyString(raw.gameVersion)) {
    errors.push("gameVersion 必填（core VERSIONS 白名单，语义校验在 validateV3Config）")
  }
  if (!isPositiveInt(raw.rounds)) {
    errors.push(`rounds 必须是 ≥1 的整数（实为 ${JSON.stringify(raw.rounds)}；rounds=1 是小额 smoke）`)
  }
  if (raw.authorTurns !== undefined
    && (!isPositiveInt(raw.authorTurns) || raw.authorTurns < V3_AUTHOR_TURNS_MIN)) {
    errors.push(
      `authorTurns 必须是 ≥${V3_AUTHOR_TURNS_MIN} 的整数（实为 ${JSON.stringify(raw.authorTurns)}）：`
        + "route_compare → draft → final 至少三轮，少一轮就交不出合法的 GamePlanV2",
    )
  }
  if (raw.fastTurns !== undefined
    && (!isPositiveInt(raw.fastTurns) || raw.fastTurns < V3_FAST_TURNS_MIN)) {
    errors.push(`fastTurns 必须是 ≥${V3_FAST_TURNS_MIN} 的整数（实为 ${JSON.stringify(raw.fastTurns)}）`)
  }
  if (raw.rewriteTurns !== undefined
    && (!isPositiveInt(raw.rewriteTurns) || raw.rewriteTurns < V3_REWRITE_TURNS_MIN)) {
    errors.push(`rewriteTurns 必须是 ≥${V3_REWRITE_TURNS_MIN} 的整数（实为 ${JSON.stringify(raw.rewriteTurns)}）`)
  }
  if (!isNonEmptyString(raw.deckCode)) errors.push("deckCode 必填（己方卡组分享码）")
  if (!isRepoRelativePath(raw.outDir)) {
    errors.push(`outDir 必须是相对 workspace root 的路径且不得含 ".."/反斜杠（实为 ${JSON.stringify(raw.outDir)}）`)
  }
  if (!isNonEmptyString(raw.seedPoolsPath)) errors.push("seedPoolsPath 必填（seed-pools/1 配置路径）")
  if (raw.comparisonGroup !== undefined && (!isNonEmptyString(raw.comparisonGroup) || !V3_ID_RE.test(raw.comparisonGroup))) {
    errors.push(`comparisonGroup 非法：${JSON.stringify(raw.comparisonGroup)}（需匹配 ${V3_ID_RE.source}）`)
  }
  if (raw.notes !== undefined && typeof raw.notes !== "string") errors.push("notes 必须是字符串")
  if (raw.traceSignatures !== undefined
    && (typeof raw.traceSignatures !== "string" || !(V3_TRACE_SIGNATURES as readonly string[]).includes(raw.traceSignatures))) {
    errors.push(
      `traceSignatures 必须是 ${V3_TRACE_SIGNATURES.join(" / ")} 之一（实为 ${JSON.stringify(raw.traceSignatures)}）`,
    )
  }
  if (raw.telemetryTool !== undefined && typeof raw.telemetryTool !== "boolean") errors.push("telemetryTool 必须是布尔值")
  if (raw.telemetryPush !== undefined && typeof raw.telemetryPush !== "boolean") errors.push("telemetryPush 必须是布尔值")

  // 公共参照矩阵
  const publicOpponents: V3OpponentV1[] = []
  if (!Array.isArray(raw.publicOpponents) || raw.publicOpponents.length < 2) {
    errors.push(`publicOpponents 必须 ≥2 个（公共参照矩阵；实为 ${Array.isArray(raw.publicOpponents) ? raw.publicOpponents.length : "非数组"}）`)
  } else {
    raw.publicOpponents.forEach((item, index) => {
      const parsed = parseOpponent(item, `publicOpponents[${index}]`, errors)
      if (parsed) publicOpponents.push(parsed)
    })
  }

  // 训练/守卫矩阵（一组或多组）
  const evolutionOpponents: V3OpponentGroupV1[] = []
  if (!Array.isArray(raw.evolutionOpponents) || raw.evolutionOpponents.length === 0) {
    errors.push(
      `evolutionOpponents 必须 ≥1 组（训练/守卫矩阵独立于 publicOpponents；实为 ${Array.isArray(raw.evolutionOpponents) ? raw.evolutionOpponents.length : "非数组"}）`,
    )
  } else {
    raw.evolutionOpponents.forEach((item, index) => {
      const parsed = parseOpponentGroup(item, `evolutionOpponents[${index}]`, errors)
      if (parsed) evolutionOpponents.push(parsed)
    })
  }

  const crn = parseCrn(raw.crn, "crn", errors)
  const caps = parseCaps(raw.caps, "caps", errors)
  const models = parseModels(raw.models, "models", errors)
  const metrics = parseMetrics(raw.metrics, "metrics", errors)

  // population 与 arm 的耦合（结构级：键在不在）
  let population: V3PopulationV1 | null = null
  const armPopulation = typeof raw.arm === "string" && v3ArmPartsOf(raw.arm as V3Arm).population
  if (armPopulation) {
    if (raw.population === undefined) {
      errors.push("population 必填：v3-me-* 是小种群交替臂，必须给出 n0/npop/k/neRounds/meRounds/pcStart/pcEnd")
    } else {
      population = parsePopulation(raw.population, "population", errors)
    }
  } else if (raw.population !== undefined) {
    errors.push("population 必须缺席：单线臂（v3-mental / v3-tool）没有父代池——请改用 v3-me-* 或删掉该键")
  }

  // 对手 id / 树 的全局唯一性（public ∪ evolution；"可区分 ref ids"）
  const idSeen = new Map<string, string>()
  const pathSeen = new Map<string, string>()
  const planIdSeen = new Map<string, string>()
  const register = (
    opponent: V3OpponentV1,
    at: string,
  ): void => {
    const idPrev = idSeen.get(opponent.id)
    if (idPrev !== undefined) errors.push(`${at}.id=${opponent.id} 与其他对手（${idPrev}）冲突：public ∪ evolution 的 ref id 必须全局唯一`)
    else idSeen.set(opponent.id, at)
    const pathPrev = pathSeen.get(opponent.planPath)
    if (pathPrev !== undefined) errors.push(`${at}.planPath=${opponent.planPath} 与其他对手（${pathPrev}）冲突：同一棵冻结树不能出现两次`)
    else pathSeen.set(opponent.planPath, at)
    const planPrev = planIdSeen.get(opponent.planId)
    if (planPrev !== undefined) errors.push(`${at}.planId=${opponent.planId} 与其他对手（${planPrev}）冲突：同一棵冻结树不能出现两次`)
    else planIdSeen.set(opponent.planId, at)
  }
  publicOpponents.forEach((opponent, index) => register(opponent, `publicOpponents[${index}]`))
  const groupIds = new Set<string>()
  evolutionOpponents.forEach((group, groupIndex) => {
    const at = `evolutionOpponents[${groupIndex}](${group.id})`
    if (groupIds.has(group.id)) errors.push(`${at}.id 重复：组 id 必须唯一`)
    else groupIds.add(group.id)
    group.opponents.forEach((opponent, index) => register(opponent, `${at}.opponents[${index}]`))
  })

  let runConfig: V4RunConfigV1 | null = null
  if (raw.runConfig !== undefined) {
    const parsed = parseV4RunConfig(raw.runConfig)
    if (parsed.config === null) errors.push(...parsed.errors.map((error) => `runConfig: ${error}`))
    else runConfig = parsed.config
  }

  let strategyConfig: V3StrategyConfigV1 | null = null
  if (raw.strategyConfig !== undefined) {
    const parsed = parseStrategyConfig(raw.strategyConfig, "strategyConfig", errors)
    if (parsed !== null) strategyConfig = parsed
  }

  if (raw.arm === "v4-me-mental" && (!raw.comparisonGroup || !routeAExperimentEnabled(runConfig))) {
    errors.push("v4-me-mental requires a registered comparison, all Stage 1/3 features and a disabled turnSolver")
  }
  if (errors.length > 0) return { config: null, errors }
  const config: V3ConfigV1 = {
    schema: V3_CONFIG_SCHEMA,
    runId: (raw.runId as string).trim(),
    arm: raw.arm as V3Arm,
    gameVersion: (raw.gameVersion as string).trim(),
    rounds: raw.rounds as number,
    deckCode: (raw.deckCode as string).trim(),
    outDir: (raw.outDir as string).trim(),
    seedPoolsPath: (raw.seedPoolsPath as string).trim(),
    publicOpponents,
    evolutionOpponents,
    crn: crn!,
    caps: caps!,
    models: models!,
    metrics: metrics!,
  }
  if (population) config.population = population
  if (raw.authorTurns !== undefined) config.authorTurns = raw.authorTurns as number
  if (raw.fastTurns !== undefined) config.fastTurns = raw.fastTurns as number
  if (raw.rewriteTurns !== undefined) config.rewriteTurns = raw.rewriteTurns as number
  if (raw.comparisonGroup !== undefined) config.comparisonGroup = (raw.comparisonGroup as string).trim()
  if (raw.notes !== undefined) config.notes = raw.notes as string
  if (runConfig !== null) config.runConfig = runConfig
  if (strategyConfig !== null) config.strategyConfig = strategyConfig
  if (raw.traceSignatures !== undefined) config.traceSignatures = raw.traceSignatures as V3TraceSignatures
  if (raw.telemetryTool !== undefined) config.telemetryTool = raw.telemetryTool as boolean
  if (raw.telemetryPush !== undefined) config.telemetryPush = raw.telemetryPush as boolean
  return { config, errors: [] }
}

// ── 轮次计划（轮换完整性 / E_0 / V 范围 / H 唯一）─────────────────────────

/** 一代的池配对（E_r = V_{r-1}） */
export interface V3RoundEntry {
  round: number
  evidencePoolId: string
  ratingPoolId: string
}

/** r0 冷启动证据池 */
export interface V3ColdStartEntry {
  evidencePoolId: string
}

/** 由 seed-pools 配置 + rounds 解出的完整轮次计划 */
export interface V3RoundSchedule {
  rounds: number
  /** E_0：冷启动证据池（role=evidence、round=0） */
  coldStart: V3ColdStartEntry
  /** r∈[1..rounds] 的 E_r = V_{r-1} 配对 */
  entries: readonly V3RoundEntry[]
  /** V_rounds：最后一代评级池（不会升格为证据） */
  finalRatingPoolId: string
  /** 旧日程恰有一个 H；仅训练的路线 A 日程没有 H，也没有 final-analysis 步骤。 */
  heldoutPoolId: string | null
}

interface PoolIndex {
  byId: Map<string, SeedPoolsV1["pools"][number]>
  evidenceByRound: Map<number, string[]>
  ratingByRound: Map<number, string[]>
  heldoutIds: string[]
}

function indexPools(pools: SeedPoolsV1): PoolIndex {
  const index: PoolIndex = {
    byId: new Map(),
    evidenceByRound: new Map(),
    ratingByRound: new Map(),
    heldoutIds: [],
  }
  for (const pool of pools.pools) {
    index.byId.set(pool.id, pool)
    if (pool.role === "evidence" && pool.round !== null) {
      index.evidenceByRound.set(pool.round, [...(index.evidenceByRound.get(pool.round) ?? []), pool.id])
    }
    if (pool.role === "rating" && pool.round !== null) {
      index.ratingByRound.set(pool.round, [...(index.ratingByRound.get(pool.round) ?? []), pool.id])
    }
    if (pool.role === "heldout") index.heldoutIds.push(pool.id)
  }
  return index
}

/** 唯一池查找：0 个 ⇒ 缺池；>1 个 ⇒ 歧义（两者都 fail closed） */
function uniquePoolOf(roundIds: readonly string[] | undefined, expected: string, errors: string[]): string | null {
  const ids = roundIds ?? []
  if (ids.length === 0) {
    errors.push(`池配置缺 ${expected}`)
    return null
  }
  if (ids.length > 1) {
    errors.push(`池配置里 ${expected} 不唯一：${ids.join(", ")}（同一代同类池只能有一个，否则访问计划有歧义）`)
    return null
  }
  return ids[0]!
}

/**
 * 解轮次计划并做 **V3 特有的完整性校验**（不含 decode / 版本 / 对手矩阵 / CRN 容量）。
 *
 * 规则唯一来源就是本函数；`validateV3Config` 只是它的调用方 + 其他判据的聚合。
 * 返回 null 表示计划解不出（错误已进 `errors`）。
 */
export function v3RoundScheduleOf(rounds: number, pools: SeedPoolsV1, errors: string[], trainingOnly = false): V3RoundSchedule | null {
  const before = errors.length
  const index = indexPools(pools)

  // ① E_0：冷启动证据池（严格校验，见文件头纪律 4）
  const coldStartId = uniquePoolOf(index.evidenceByRound.get(0), "E_0（类型 evidence、round=0 的冷启动证据池）", errors)

  // ② V_r：r∈[0..rounds]（r0 也要评级，否则 r1 的轮换无源）
  for (let r = 0; r <= rounds; r++) {
    uniquePoolOf(index.ratingByRound.get(r), `V_${r}（类型 rating、round=${r} 的评级池）`, errors)
  }

  // ③ E_r：r∈[1..rounds]
  for (let r = 1; r <= rounds; r++) {
    uniquePoolOf(index.evidenceByRound.get(r), `E_${r}（类型 evidence、round=${r} 的证据池）`, errors)
  }

  // ④ 轮换完整性：每个 r∈[1..rounds] 都必须显式声明 E_r = V_{r-1}（**含 r=1**）。
  // 跨架构等预算对照共享同一份长周期池时，短周期臂只消费 1..rounds 前缀。只有多余条目
  // 自身也构成连续、完整且 id 对齐的 1..M 日程（含 V_M）才允许保留；跳轮、重复、错配、
  // 缺池仍按原来的计划外入口拒绝，不因 comparisonGroup 而放宽。
  const rotationByRound = new Map<number, string>()
  const rotationEntriesByRound = new Map<number, SeedPoolsV1["rotation"][number]>()
  for (const entry of pools.rotation) {
    if (rotationByRound.has(entry.round)) {
      errors.push(`rotation 里第 ${entry.round} 代被声明了不止一次（每代只能有一条 E_r = V_{r-1}）`)
      continue
    }
    rotationByRound.set(entry.round, entry.evidencePoolId)
    rotationEntriesByRound.set(entry.round, entry)
  }
  const maxRotationRound = Math.max(0, ...rotationByRound.keys())
  const continuousRotation = rotationByRound.size === maxRotationRound
    && Array.from({ length: maxRotationRound }, (_, index) => index + 1).every((round) => rotationByRound.has(round))
  let completeSharedLongSchedule = maxRotationRound > rounds && continuousRotation
  for (let r = rounds + 1; completeSharedLongSchedule && r <= maxRotationRound; r++) {
    const evidenceIds = index.evidenceByRound.get(r) ?? []
    const ratingIds = index.ratingByRound.get(r - 1) ?? []
    const entry = rotationEntriesByRound.get(r)
    completeSharedLongSchedule = evidenceIds.length === 1
      && ratingIds.length === 1
      && entry?.evidencePoolId === evidenceIds[0]
      && entry?.ratingPoolId === ratingIds[0]
  }
  if (completeSharedLongSchedule && (index.ratingByRound.get(maxRotationRound) ?? []).length !== 1) {
    completeSharedLongSchedule = false
  }
  if (!completeSharedLongSchedule) {
    for (const entry of pools.rotation) {
      if (entry.round < 1 || entry.round > rounds) {
        errors.push(
          `rotation 声明了第 ${entry.round} 代（${entry.evidencePoolId} = ${entry.ratingPoolId}），超出本 run 的演化轮数 1..${rounds}`
            + "——只有连续完整且池 id 对齐的共享长周期日程允许短周期臂消费前缀；其他多余轮换都是计划外入口",
        )
      }
    }
  }
  const entries: V3RoundEntry[] = []
  for (let r = 1; r <= rounds; r++) {
    const evidenceId = index.evidenceByRound.get(r)?.[0]
    const ratingId = index.ratingByRound.get(r - 1)?.[0]
    const declared = rotationByRound.get(r)
    if (declared === undefined) {
      errors.push(
        `轮换不完整：缺第 ${r} 代的 rotation 声明（必须显式写 E_${r} = V_${r - 1}`
          + `${r === 1 ? "；r=1 同样必须声明——初代评级池升格为 r1 的证据池，单轮 smoke 也不例外" : ""}）`,
      )
      continue
    }
    if (evidenceId !== undefined && declared !== evidenceId) {
      errors.push(`rotation[round=${r}].evidencePoolId=${declared} 与 E_${r}=${evidenceId} 不一致`)
    }
    if (ratingId !== undefined) {
      // 具体配对（代次/rawSeeds/派生清单完全相等）由 seed-pools 的 validateSeedPoolsV1 判；
      // 这里只保证"计划里出现的证据池就是被声明轮换的那个"。
      entries.push({ round: r, evidencePoolId: declared, ratingPoolId: ratingId })
    }
  }

  // ⑤ H 恰好一个
  let heldoutPoolId: string | null = null
  if (trainingOnly) {
    if (index.heldoutIds.length !== 0) errors.push("route A training must not include a heldout pool")
  } else if (index.heldoutIds.length === 0) {
    errors.push("池配置缺 H（类型 heldout、round=null 的封存池）——最终分析只读 H")
  } else if (index.heldoutIds.length > 1) {
    errors.push(`H 必须恰好一个，实为 ${index.heldoutIds.length} 个：${index.heldoutIds.join(", ")}（H 只用一次）`)
  } else {
    heldoutPoolId = index.heldoutIds[0]!
  }

  // ⑥ 最后一代评级池
  const finalRatingPoolId = index.ratingByRound.get(rounds)?.[0] ?? null
  if (finalRatingPoolId === null && index.ratingByRound.get(rounds)?.length !== 1) {
    errors.push(`池配置缺 V_${rounds}（最后一代的评级池）`)
  }

  if (errors.length > before || coldStartId === null || (!trainingOnly && heldoutPoolId === null) || finalRatingPoolId === null) return null
  if (entries.length !== rounds) return null
  return {
    rounds,
    coldStart: { evidencePoolId: coldStartId },
    entries,
    finalRatingPoolId,
    heldoutPoolId,
  }
}

// ── 访问计划（V 只评级 / H 只用一次）───────────────────────────────────────

/** 一次池访问（消费者 × 轮次 × 池 × 角色） */
export interface V3SeedAccessStep {
  consumer: "reflect" | "rating" | "final-analysis"
  round: number | null
  poolId: string
  role: SeedPoolRole
}

/** 消费者 → 允许的池角色（唯一映射表；访问计划判据的唯一来源） */
export const V3_CONSUMER_ROLE: Readonly<Record<V3SeedAccessStep["consumer"], SeedPoolRole>> = {
  reflect: "evidence",
  rating: "rating",
  "final-analysis": "heldout",
}

/**
 * 访问计划：reflect 读 E_0..E_rounds；rating 读 V_0..V_rounds；final-analysis 读 H 一次。
 *
 * 这是运行时取种子的**唯一入口清单**——`V` 只出现在 `rating` 行、`H` 只出现一次、
 * 证据池只出现在 `reflect` 行。`validateV3Config` 会用 `seed-pools.ts` 的访问器实调验证。
 */
export function v3SeedAccessPlanOf(schedule: V3RoundSchedule): readonly V3SeedAccessStep[] {
  const steps: V3SeedAccessStep[] = [
    { consumer: "reflect", round: 0, poolId: schedule.coldStart.evidencePoolId, role: "evidence" },
  ]
  for (const entry of schedule.entries) {
    steps.push({ consumer: "reflect", round: entry.round, poolId: entry.evidencePoolId, role: "evidence" })
    steps.push({ consumer: "rating", round: entry.round - 1, poolId: entry.ratingPoolId, role: "rating" })
  }
  steps.push({ consumer: "rating", round: schedule.rounds, poolId: schedule.finalRatingPoolId, role: "rating" })
  if (schedule.heldoutPoolId !== null) steps.push({ consumer: "final-analysis", round: null, poolId: schedule.heldoutPoolId, role: "heldout" })
  return steps
}

// ── 路径解析（相对调用方指定的 workspace root）────────────────────────────

/** 配置路径 → 根相对路径（纯 join；不做 cwd 猜解） */
export interface V3ResolvedPaths {
  seedPools: string
  metricSet: string
  outDir: string
  publicOpponents: ReadonlyArray<{ id: string; planPath: string }>
  evolutionOpponents: ReadonlyArray<{ groupId: string; id: string; planPath: string }>
}

/**
 * 把配置里的全部路径按调用方指定的 `workspaceRoot` 拼接（纯 join、零 IO）。
 *
 * **fail closed**：`workspaceRoot` 为空/非字符串 ⇒ 抛错，不静默退化到 `process.cwd()`
 * （退化会让"相对路径"在 CI 与本地指向不同文件，而产物看起来仍然正常）。
 */
export function v3ResolvePathsOf(config: V3ConfigV1, workspaceRoot: string): V3ResolvedPaths {
  if (!isNonEmptyString(workspaceRoot)) {
    throw new Error("v3ResolvePathsOf: workspaceRoot 必须是非空字符串（配置里的路径都相对它解析）")
  }
  const root = workspaceRoot.trim().replace(/[\\/]+$/, "")
  const join = (path: string): string => `${root}/${path.trim()}`
  return {
    seedPools: join(config.seedPoolsPath),
    metricSet: join(config.metrics.setPath),
    outDir: join(config.outDir),
    publicOpponents: config.publicOpponents.map((opponent) => ({ id: opponent.id, planPath: join(opponent.planPath) })),
    evolutionOpponents: config.evolutionOpponents.flatMap((group) =>
      group.opponents.map((opponent) => ({ groupId: group.id, id: opponent.id, planPath: join(opponent.planPath) })),
    ),
  }
}

// ── 语义校验 ──────────────────────────────────────────────────────────────

/** 语义校验的注入面（pool 配置必填；decode/版本/root 可注入以便单测零 IO） */
export interface V3ValidateOptions {
  /** Only a registered Route A comparison has no final analysis. */
  trainingOnly?: boolean
  /** 已解析的 `seed-pools/1`（复用其校验，不重实现） */
  seedPools: SeedPoolsV1
  /** 调用方指定的 workspace root（配置里所有路径都相对它；给了才做空间一致性提示） */
  workspaceRoot?: string
  /** 分享码解码（缺省 = assets-manager 静态解码；单测可注入桩） */
  decodeDeck?: (code: string) => { characters: number[]; cards: number[] } | null
  /** 允许的游戏版本（缺省 core `VERSIONS`） */
  allowedGameVersions?: readonly string[]
}

/** 校验结果（错误一次列全，供 CLI fail-fast） */
export interface V3Validation {
  ok: boolean
  errors: string[]
  warnings: string[]
  schedule: V3RoundSchedule | null
  /** 对局开销（预算门判据；单线精确值 / Me 保守上界——见 `V3GameCostBreakdown.bound`） */
  gameCost: V3GameCostBreakdown | null
}

function defaultDecodeDeck(code: string): { characters: number[]; cards: number[] } | null {
  try {
    const deck = DEFAULT_ASSETS_MANAGER.decode(code)
    if (deck === null || deck === undefined) return null
    if (!Array.isArray(deck.characters) || !Array.isArray(deck.cards)) return null
    return { characters: deck.characters, cards: deck.cards }
  } catch {
    return null
  }
}

/** 全部训练/守卫对手（扁平化；报告与容量计算共用） */
export function v3EvolutionOpponentsOf(config: V3ConfigV1): readonly V3OpponentV1[] {
  return config.evolutionOpponents.flatMap((group) => group.opponents)
}

/**
 * 单线（`v3-*`）**真实日程**的评估次数常数（与 runV3Cycle 逐项对齐）：
 * - r0 冷启动：**E 一次 + V 一次** = 2；
 * - 之后每个 r：至多 **E.parent + E.child + V.select** = 3（child 若行为未变可省，
 *   但**容量/预算预检按全部执行**）。
 *
 * 每次评估都对**同一全 roster**跑 `gamesPerOpponentPerRound` 场/对手；
 * 故单线总场数 = `(2 + 3 × rounds) × per × (训练对手 + 公共参照)`。
 */
export const V3_COLD_START_EVALUATIONS = 2
export const V3_PER_ROUND_EVALUATIONS = 3

/**
 * Me（`v3-me-*`）真实日程的**保守上界明细**（每一项都可复算，不留黑盒）。
 *
 * 上界口径（与 `v3-population-cycle` 的阶段节律及 `screenV3QuickCrashFilter` 最坏情况对齐）：
 * - **g0**：`N0` 个候选各跑 `Q`；最坏情况崩溃过滤器不淘汰任何候选，全部 `N0` 个补 `C−Q`
 *   （C 是终计数）并对公共参照各跑 `per` 场/对手；
 * - **g≥1**：父代按 `≤K+1` 计（`K` 个入选父代 + 老冠军不在池里时单列一次），子代按代际阶段
 *   计（NE 代 `Npop` 个、ME 代 `≤V3_ME_MAX_CHILDREN` 个）；最坏情况 `K+1+子代` 全部通过
 *   崩溃过滤器，各补 `C−Q` 与公参；
 * - **Singles 发布闸**：每个周期末/末代对刷新组合包跑一次完整 C 计划，与 champion 的
 *   当代 C 读数按同 seed / 同座配对；
 * - **V**：每代（含 g0）对**全 roster**（训练 + 公共参照）评一次 `per` 场/对手。
 *
 * 为什么这是"保守上界"而不是近似：所有 `≤` 都取上界（父代/老冠军取 `K+1`、ME 子代取 2、
 * 崩溃过滤器取 0 淘汰），实际被过滤或少跑只省预算；每一步场数均为真实调度里确实存在的评估。
 */
export interface V3PopulationCostSchedule {
  quickGames: number
  confirmGames: number
  initialPopulation: number
  parentPool: number
  neChildrenPerGeneration: number
  meChildrenPerGeneration: number
  neGenerations: number
  meGenerations: number
  /** g0：`N0 × Q + N0 × (C−Q) + N0 × 公参`（最坏情况崩溃过滤器 0 淘汰） */
  coldStartGames: number
  /** g≥1：`Σ[(K+1 + 子代) × (Q + (C−Q) + 公参)]`（最坏情况崩溃过滤器 0 淘汰） */
  evolutionGames: number
  /** Singles 发布闸：周期末/末代次数 × C（与当代 champion C 读数配对） */
  singlesValidationGames: number
  /** V 评级：`(rounds+1) × per × 全 roster` */
  ratingGames: number
  /** 上界总计 = coldStart + evolution + singlesValidation + rating */
  total: number
}

/**
 * 一臂的**对局开销**（预算门用它，确保没有漏项）。
 *
 * `precision` / `bound` 是契约的一部分，不是修饰词：
 * - 单线（`v3-*`）：`bound: "exact"`，与真实 `runV3Cycle` 日程逐项对齐
 *   （`(2 + 3 × rounds) × per × roster`）；`total = evaluations × gamesPerEvaluation`；
 * - Me（`v3-me-*`）：`bound: "conservative-upper"`，按 `V3PopulationCostSchedule` 的
 *   真实阶段节律取最坏情况，`total` 是**上界**；此时
 *   `coldStartEvaluations / perRoundEvaluations / evaluations` 只描述 **V 评级流**
 *   （每代全 roster 一次），训练 Q/C 不是全 roster 评估，不能折成
 *   `evaluations × gamesPerEvaluation`——所以上界的完整分解在 `population` 里。
 */
export interface V3GameCostBreakdown {
  /** `"exact"` = 单线精确日程；`"lower-bound"` 仅为历史兼容保留（当前无臂使用） */
  precision: "exact" | "lower-bound"
  /** 数值性质：单线 = 精确值；Me = 真实日程的保守上界 */
  bound: "exact" | "conservative-upper"
  /** 日程形态（报告与预算门据此选择解释方式） */
  kind: "single-line" | "population"
  /** 单次全 roster 评估 = per ×（训练对手 + 公共参照） */
  gamesPerEvaluation: number
  /** 冷启动评估次数（单线 = 2；Me = V 评级流 1 次） */
  coldStartEvaluations: number
  /** 每轮评估次数（单线 = 3；Me = V 评级流 1 次） */
  perRoundEvaluations: number
  /** 评估次数（单线 = coldStart + perRound × rounds；Me = V 评级流 rounds + 1） */
  evaluations: number
  /** 总场数（单线 = evaluations × gamesPerEvaluation；Me = population.total 上界） */
  total: number
  /** r0 冷启动 General-only 对照局数（仅 `strategyConfig.recordGeneralControl === true` 时计入） */
  generalControlGames?: number
  /** Me 日程上界明细（单线 undefined） */
  population?: V3PopulationCostSchedule
}

/**
 * Me 真实日程的保守上界（纯函数）。单线臂调用会抛错——不给"顺手也对"的伪口径。
 */
export function v3PopulationCostScheduleOf(config: V3ConfigV1): V3PopulationCostSchedule {
  const population = config.population
  if (population === undefined) {
    throw new Error("v3PopulationCostScheduleOf：仅 v3-me-* 有种群日程（config.population 缺失）")
  }
  const { quickGames, confirmGames } = v3StagesOf(population)
  const trainingCount = v3EvolutionOpponentsOf(config).length
  const publicCount = config.publicOpponents.length
  const per = config.crn.gamesPerOpponentPerRound
  const k = population.k
  // g0：N0 全员 Q；最坏情况崩溃过滤器不淘汰任何候选，全部 N0 补 C−Q 与公参。
  const finalists0 = population.n0
  const coldStartGames =
    population.n0 * quickGames
    + finalists0 * (confirmGames - quickGames)
    + finalists0 * publicCount * per
  let evolutionGames = 0
  let singlesValidationGames = 0
  let neGenerations = 0
  let meGenerations = 0
  const period = Math.max(1, population.neRounds) + Math.max(0, population.meRounds)
  for (let generation = 1; generation <= config.rounds; generation++) {
    const stage = v3PopulationStageOf(population, generation)
    const children = stage === "ne" ? population.npop : V3_ME_MAX_CHILDREN
    if (stage === "ne") neGenerations += 1
    else meGenerations += 1
    // 父代 ≤K+1（K 个入选 + 老冠军单列）+ 子代；最坏情况崩溃过滤器 0 淘汰，全部补 C−Q 与公参。
    const maxFinalists = k + 1 + children
    evolutionGames +=
      maxFinalists * quickGames
      + maxFinalists * (confirmGames - quickGames)
      + maxFinalists * publicCount * per
    if (generation === config.rounds || generation % period === 0) singlesValidationGames += confirmGames
  }
  const ratingGames = (config.rounds + 1) * per * (trainingCount + publicCount)
  return {
    quickGames,
    confirmGames,
    initialPopulation: population.n0,
    parentPool: k,
    neChildrenPerGeneration: population.npop,
    meChildrenPerGeneration: V3_ME_MAX_CHILDREN,
    neGenerations,
    meGenerations,
    coldStartGames,
    evolutionGames,
    singlesValidationGames,
    ratingGames,
    total: coldStartGames + evolutionGames + singlesValidationGames + ratingGames,
  }
}

/** 对局开销（纯函数；单线精确、Me 保守上界——见 `V3GameCostBreakdown.bound`） */
export function v3GameCostBreakdownOf(config: V3ConfigV1): V3GameCostBreakdown {
  const per = config.crn.gamesPerOpponentPerRound
  const roster = v3EvolutionOpponentsOf(config).length + config.publicOpponents.length
  const gamesPerEvaluation = per * roster
  const parts = v3ArmPartsOf(config.arm)
  if (parts.population) {
    const population = v3PopulationCostScheduleOf(config)
    // Me 的 evaluations 只描述 V 评级流（每代全 roster 一次），不假装等于 total/unit。
    const evaluations = config.rounds + 1
    return {
      precision: "exact",
      bound: "conservative-upper",
      kind: "population",
      gamesPerEvaluation,
      coldStartEvaluations: 1,
      perRoundEvaluations: 1,
      evaluations,
      total: population.total,
      population,
    }
  }
  const coldStartEvaluations = V3_COLD_START_EVALUATIONS
  const perRoundEvaluations = V3_PER_ROUND_EVALUATIONS
  const evaluations = coldStartEvaluations + perRoundEvaluations * config.rounds
  const generalControlGames = config.strategyConfig?.recordGeneralControl === true
    ? per * v3EvolutionOpponentsOf(config).length
    : undefined
  return {
    precision: "exact",
    bound: "exact",
    kind: "single-line",
    gamesPerEvaluation,
    coldStartEvaluations,
    perRoundEvaluations,
    evaluations,
    total: evaluations * gamesPerEvaluation + (generalControlGames ?? 0),
    ...(generalControlGames !== undefined ? { generalControlGames } : {}),
  }
}

/**
 * 语义校验（纯函数，零 IO——decode/版本/root 均可注入）。
 *
 * 判据分组（每组独立失败，错误一次列全）：
 * - 版本白名单；
 * - 己方/公共/训练对手分享码可解码（均须 3 角色）；
 * - 公共矩阵异构（≥2 个不同牌组）；
 * - **seed-pools 全量校验**（派生重算、跨池/池内碰撞、可见性、轮换配对完全相等）；
 * - V3 轮次计划（E_0、V_0..V_rounds、E_1..E_rounds、轮换完整性含 r=1、H 唯一）；
 * - 访问计划与角色映射一致，且用 seed-pools 访问器实调验证越权会抛（V 不被 reflect 读）；
 * - CRN：容量（每个 E_r 的 rawSeeds ≥ 每轮每对手局数）+ 预算（总量 ≤ caps.games）；
 * - 种群参数与臂的耦合（v3-me 必填 / 单线必须缺席 + k≥3≤n0）。
 */
export function validateV3Config(config: V3ConfigV1, opts: V3ValidateOptions): V3Validation {
  const errors: string[] = []
  const warnings: string[] = []
  const decodeDeck = opts.decodeDeck ?? defaultDecodeDeck
  const allowedVersions = opts.allowedGameVersions ?? (VERSIONS as readonly string[])
  const evolutionOpponents = v3EvolutionOpponentsOf(config)

  // ① 版本 / 轮数
  if (!allowedVersions.includes(config.gameVersion)) {
    errors.push(`gameVersion ${JSON.stringify(config.gameVersion)} 不在允许版本内（可用：${allowedVersions.join(", ")}）`)
  }
  if (config.rounds === 1) {
    warnings.push(
      "rounds=1 是小额 smoke：只有 r0 起草 + r1 一轮，没有 r2 及以后的证据回灌，不能作为训练矩阵读数",
    )
  }

  // ② 分享码（己方 + 公共 + 训练/守卫）
  const checkDeck = (code: string, at: string): void => {
    const deck = decodeDeck(code)
    if (deck === null) errors.push(`${at} 无法解码：${JSON.stringify(code)}（必须是合法卡组分享码）`)
    else if (deck.characters.length !== 3) {
      errors.push(`${at} 必须解出 3 名角色，实为 ${deck.characters.length}：${deck.characters.join(", ")}`)
    }
  }
  checkDeck(config.deckCode, "deckCode")
  config.publicOpponents.forEach((opponent, index) => checkDeck(opponent.deckCode, `publicOpponents[${index}](${opponent.id}).deckCode`))
  config.evolutionOpponents.forEach((group) => {
    group.opponents.forEach((opponent) => checkDeck(opponent.deckCode, `evolutionOpponents(${group.id})[${opponent.id}].deckCode`))
  })

  // ③ 公共矩阵异构（≥2 个不同牌组）
  const publicDecks = new Set(config.publicOpponents.map((opponent) => opponent.deckCode))
  if (publicDecks.size < 2) {
    errors.push(
      `publicOpponents 必须异构：至少 2 个**不同**的 deckCode，当前只有 ${publicDecks.size} 个不同牌组`
        + "（同名同牌组的多个冻结树不算异构对手）",
    )
  }

  // ④ 训练/守卫矩阵与公共 refs 的树级互斥（结构层已查 id/树全局唯一，这里补语义说明）
  const publicIds = new Set(config.publicOpponents.map((opponent) => opponent.id))
  const publicPlanIds = new Set(config.publicOpponents.map((opponent) => opponent.planId))
  for (const opponent of evolutionOpponents) {
    if (publicIds.has(opponent.id)) {
      errors.push(`evolutionOpponents 的 ${opponent.id} 与公共 refs 同名：训练/守卫对手必须与公共参照可区分`)
    }
    if (publicPlanIds.has(opponent.planId)) {
      errors.push(
        `evolutionOpponents 的 ${opponent.id}（planId=${opponent.planId}）与公共 refs 是同一棵冻结树：`
          + "训练对手不得复用公共参照树（否则读数不再独立）",
      )
    }
  }

  // ⑤ seed-pools 全量校验（派生/碰撞/可见性/轮换配对完全相等，全部复用）
  const pools = validateSeedPoolsV1(opts.seedPools)
  for (const error of pools.errors) errors.push(`seed-pools: ${error}`)

  // ⑥ V3 轮次计划
  const schedule = v3RoundScheduleOf(config.rounds, opts.seedPools, errors, opts.trainingOnly)

  // ⑦ 访问计划与角色映射（计划自洽 + 实调验证越权会抛）
  if (schedule !== null) {
    const steps = v3SeedAccessPlanOf(schedule)
    const heldoutSteps = steps.filter((step) => step.role === "heldout")
    if (heldoutSteps.length !== (opts.trainingOnly ? 0 : 1)) {
      errors.push(`H 在访问计划里必须恰好出现一次（实为 ${heldoutSteps.length} 次）——H 只用一次`)
    }
    for (const step of steps) {
      const expected = V3_CONSUMER_ROLE[step.consumer]
      if (step.role !== expected) {
        errors.push(`访问计划越权：${step.consumer} 只能读 ${expected} 池，却排到 ${step.role} 池 ${step.poolId}`)
      }
    }
    // 实调：V 不得被 reflect 读到、E 不得被 rating 读到（seed-pools 的访问控制是判据实现）
    for (const entry of schedule.entries) {
      try {
        const evidence = reflectEvidenceSeedsOf(opts.seedPools, entry.round)
        if (evidence.id !== entry.evidencePoolId) {
          errors.push(`reflect 在 r${entry.round} 读到的证据池是 ${evidence.id}，计划里却是 ${entry.evidencePoolId}`)
        }
      } catch (error) {
        errors.push(`reflect 在 r${entry.round} 读证据池失败：${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        const rating = ratingSeedsOf(opts.seedPools, entry.round - 1)
        if (rating.id !== entry.ratingPoolId) {
          errors.push(`rating 在 r${entry.round - 1} 读到的评级池是 ${rating.id}，计划里却是 ${entry.ratingPoolId}`)
        }
      } catch (error) {
        errors.push(`rating 在 r${entry.round - 1} 读评级池失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      const finalRating = ratingSeedsOf(opts.seedPools, schedule.rounds)
      if (finalRating.id !== schedule.finalRatingPoolId) {
        errors.push(`rating 在 r${schedule.rounds} 读到的评级池是 ${finalRating.id}，计划里却是 ${schedule.finalRatingPoolId}`)
      }
    } catch (error) {
      errors.push(`rating 在 r${schedule.rounds} 读评级池失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ⑧ CRN：容量腿（两座口径，覆盖**全部会被抽种的池**）+ 预算腿（真实日程）
  const perRound = config.crn.gamesPerOpponentPerRound
  const seedsPerRound = perRound / V3_SEATS_PER_SEED
  const populationParts = v3ArmPartsOf(config.arm).population
  const stages = config.population === undefined ? null : v3StagesOf(config.population)
  const trainingCount = evolutionOpponents.length
  if (schedule !== null) {
    // 容量：每一次评估都要从**该次使用的池**里抽足 seedsPerRound 个 raw seed（两座一对；
    // CRN ⇒ 同组种子在当轮所有对手上复用，故不乘对手数）。
    // 覆盖 r0 的 E_0/V_0、每轮的 E_r 与 V_{r-1}、以及最后一代 V_rounds；
    // **H 不在内**——H 只在最终分析用一次，不按训练口径抽种。
    //
    // Me 的 E 池还有第二条容量腿：Q/C 训练按 `gameAllocationOf` 的 round-robin 摊到
    // **全部训练对手**上，`totalGames/2` 对必须落在 `rawSeeds × 训练对手数` 个 (seed, 对手)
    // 槽位里 ⇒ `rawSeeds ≥ ceil(C / (2 × 训练对手数))`。少一个 seed 就会在 run 中
    // `gameAllocationOf` 抛错；这里提前 fail closed。
    const requiredByPool = new Map<string, { required: number; reasons: string[] }>()
    const requirePool = (poolId: string, required: number, reason: string): void => {
      const prev = requiredByPool.get(poolId)
      if (prev === undefined) {
        requiredByPool.set(poolId, { required, reasons: [reason] })
      } else {
        prev.required = Math.max(prev.required, required)
        prev.reasons.push(reason)
      }
    }
    // Me 的 round-robin 容量腿需要至少一个训练对手；为 0 时无法摊分（单独报一次）。
    const roundRobinPossible = populationParts && stages !== null && trainingCount > 0
    if (populationParts && stages !== null && trainingCount === 0) {
      errors.push("训练对手矩阵为空：Me 的 Q/C round-robin 分配没有对手可摊")
    }
    for (const poolId of [schedule.coldStart.evidencePoolId, ...schedule.entries.map((entry) => entry.evidencePoolId)]) {
      requirePool(poolId, seedsPerRound, `CRN 每对手 ${perRound} 场 = 两座一对 × ${seedsPerRound} 个 seed`)
      if (roundRobinPossible) {
        const needed = Math.ceil(stages.confirmGames / (V3_SEATS_PER_SEED * trainingCount))
        requirePool(
          poolId,
          needed,
          `C=${stages.confirmGames} 场 = ${stages.confirmGames / V3_SEATS_PER_SEED} 对，`
            + `round-robin 摊到 ${trainingCount} 个训练对手 ⇒ 至少 ${needed} 个 seed`,
        )
      }
    }
    for (const poolId of [...schedule.entries.map((entry) => entry.ratingPoolId), schedule.finalRatingPoolId]) {
      requirePool(poolId, seedsPerRound, `V 评级/公参每对手 ${perRound} 场 = 两座一对 × ${seedsPerRound} 个 seed`)
    }
    for (const [poolId, { required, reasons }] of requiredByPool) {
      const pool = opts.seedPools.pools.find((item) => item.id === poolId)
      if (pool === undefined) continue // 缺池已由 ⑥ 报过
      if (pool.rawSeeds.length < required) {
        errors.push(
          `${poolId} 只有 ${pool.rawSeeds.length} 个 raw seed，不足 ${required} 个：`
            + `${[...new Set(reasons)].join("；")}。`
            + "容量不足会让分配在 run 中失败，必须开跑前补种子或下调 Q/C",
        )
      }
    }
    // 预算：与真实日程对齐的评估次数 × 每次全 roster 的场数。
    // Me 臂若缺 population，⑨ 会报"population 必填"；此处不得调用需要 population 的上界函数
    // （校验器必须把错误列全，而不是自己抛异常）。
    const cost = populationParts && config.population === undefined ? null : v3GameCostBreakdownOf(config)
    if (cost !== null && cost.total > config.caps.games) {
      if (cost.kind === "single-line") {
        errors.push(
          `单线真实日程：对局开销 ${cost.total} 超过 caps.games=${config.caps.games}——`
            + `(${cost.coldStartEvaluations} + ${cost.perRoundEvaluations} × ${config.rounds} 轮) × `
            + `${perRound} 场/对手 × ${cost.gamesPerEvaluation / perRound} 个对手(训练+公共) = ${cost.total}`
            + "。等预算对照不得静默截断，请上调 caps 或下调轮数/对手数/局数",
        )
      } else {
        const plan = cost.population!
        errors.push(
          `Me 保守上界（真实阶段节律的最坏情况）：对局开销 ${plan.total} 超过 caps.games=${config.caps.games}——`
            + `g0 ${plan.coldStartGames} 场（N0=${plan.initialPopulation}×Q${plan.quickGames}`
            + ` + min(N0,K)=${Math.min(plan.initialPopulation, plan.parentPool)}×(C−Q) + 公参）；`
            + `演化 ${plan.evolutionGames} 场（${plan.neGenerations} 个 NE + ${plan.meGenerations} 个 ME 代；`
            + `每代父代/入围按 K+1=${plan.parentPool + 1}、NE 子代 ${plan.neChildrenPerGeneration} / ME 子代 ${plan.meChildrenPerGeneration}）；`
            + `V ${plan.ratingGames} 场（每代全 roster × ${perRound} 场/对手）`
            + `。同组各臂必须冻结同一 caps；请上调 caps.games 到 ≥ ${plan.total}（不得静默截断）`,
        )
      }
    }
  }

  // ⑨ 种群参数与臂的语义耦合
  const parts = v3ArmPartsOf(config.arm)
  if (parts.population) {
    if (config.population === undefined) {
      errors.push("population 必填：v3-me-* 必须给出父代池参数")
    } else {
      if (config.population.n0 < 2) {
        errors.push(`population.n0（${config.population.n0}）必须 ≥2：初始种群要有可比候选`)
      }
      if (config.population.npop < 1) {
        errors.push(`population.npop（${config.population.npop}）必须 ≥1：每代至少要产出一个子代`)
      }
      if (config.population.k < 3) {
        errors.push(`population.k（${config.population.k}）必须 ≥3：父代池要容纳"Top-2 终局得分 + 1 个异构保护槽"`)
      }
      if (config.population.k > config.population.n0) {
        errors.push(`population.k（${config.population.k}）不得大于 n0（${config.population.n0}）`)
      }
      // 阶段名（手工构造的配置也在这里兜底；parse 已做的结构校验不替代语义校验）。
      const resolved = v3StagesOf(config.population)
      if (resolved.quickGames !== V3_QUICK_GAMES) {
        errors.push(
          `population.quickGames（${resolved.quickGames}）必须固定为 ${V3_QUICK_GAMES}（Q 是冻结快筛场数）`,
        )
      }
      if (!Number.isSafeInteger(resolved.confirmGames) || resolved.confirmGames % 2 !== 0
        || resolved.confirmGames < V3_CONFIRM_GAMES_MIN || resolved.confirmGames > V3_CONFIRM_GAMES_MAX) {
        errors.push(
          `population.confirmGames（${resolved.confirmGames}）必须是 ${V3_CONFIRM_GAMES_MIN}–${V3_CONFIRM_GAMES_MAX} 内的偶数`,
        )
      }
      if (resolved.confirmGames < resolved.quickGames) {
        errors.push(`population.confirmGames（${resolved.confirmGames}）不得小于 quickGames（${resolved.quickGames}）`)
      }
      if (config.models.metaInsight === undefined) {
        warnings.push("models.metaInsight 未显式给出，回退 author；ME 阶段的元认知提炼通常用独立模型/更高 maxTokens")
      }
      if (config.models.crossover === undefined) {
        warnings.push("models.crossover 未显式给出，回退 author；跨父代杂交通常用与变异不同的温度")
      }
    }
  } else if (config.population !== undefined) {
    errors.push("population 必须缺席：单线臂没有父代池")
  }

  // ⑩ workspace root 与路径
  if (opts.workspaceRoot !== undefined && !isNonEmptyString(opts.workspaceRoot)) {
    errors.push("workspaceRoot 必须是非空字符串（配置里的路径都相对它解析）")
  }
  if (config.outDir === "" || config.outDir.includes("..")) {
    errors.push('outDir 不得为空且不得含 ".."')
  }

  // ⑪ author 起草轮次（手工构造的配置也要在这里兜底；parse 已做的结构校验不替代语义校验）
  if (config.authorTurns !== undefined
    && (!Number.isInteger(config.authorTurns) || config.authorTurns < V3_AUTHOR_TURNS_MIN)) {
    errors.push(
      `authorTurns 必须是 ≥${V3_AUTHOR_TURNS_MIN} 的整数（实为 ${JSON.stringify(config.authorTurns)}）：`
        + "route_compare → draft → final 至少三轮",
    )
  }
  if (config.rewriteTurns !== undefined
    && (!Number.isInteger(config.rewriteTurns) || config.rewriteTurns < V3_REWRITE_TURNS_MIN)) {
    errors.push(`rewriteTurns 必须是 ≥${V3_REWRITE_TURNS_MIN} 的整数（实为 ${JSON.stringify(config.rewriteTurns)}）`)
  }

  // ⑪b V3 策略消融开关（若给）
  if (config.strategyConfig?.quickGamesPerOpponent !== undefined) {
    const q = config.strategyConfig.quickGamesPerOpponent
    if (!Number.isInteger(q) || q < 2 || q % V3_SEATS_PER_SEED !== 0 || q >= config.crn.gamesPerOpponentPerRound) {
      errors.push(
        `strategyConfig.quickGamesPerOpponent（${q}）必须是 ≥2 的偶数且严格小于 `
          + `crn.gamesPerOpponentPerRound=${config.crn.gamesPerOpponentPerRound}`,
      )
    }
  }
  if (
    (config.strategyConfig?.profile === "v3_independent_single_fallback"
      || config.strategyConfig?.profile === "v3_independent_single_per_opponent_gate"
      || config.strategyConfig?.profile === "v3_staged_independent_single")
    && config.strategyConfig.recordGeneralControl !== true
  ) {
    errors.push(`strategyConfig.profile="${config.strategyConfig.profile}" 必须同时设置 recordGeneralControl: true`)
  }
  if (config.strategyConfig?.promotionStartRound !== undefined) {
    const startRound = config.strategyConfig.promotionStartRound
    if (config.strategyConfig.profile !== "v3_staged_independent_single") {
      errors.push(`strategyConfig.promotionStartRound 只允许在 profile="v3_staged_independent_single" 下使用`)
    }
    if (!Number.isInteger(startRound) || startRound < 1 || startRound > config.rounds) {
      errors.push(`strategyConfig.promotionStartRound（${startRound}）必须在 1..${config.rounds} 范围内`)
    }
  }
  if (config.traceSignatures !== undefined
    && !(V3_TRACE_SIGNATURES as readonly string[]).includes(config.traceSignatures)) {
    errors.push(
      `traceSignatures 必须是 ${V3_TRACE_SIGNATURES.join(" / ")} 之一（实为 ${JSON.stringify(config.traceSignatures)}）`,
    )
  }
  if (config.telemetryTool === true && v3ArmPartsOf(config.arm).tool !== "tool") {
    errors.push("telemetryTool 只能在 *-tool 臂开启：Mental 臂没有 sandbox 分池（telemetryPush 可独立用于诊断消融）")
  }

  // ⑫ 生效输出上限与 token 预算：显式压低 maxTokens 不阻断，但必须把截断风险写进
  // warnings；`caps.tokens` 连**一次**请求的输出上限都盖不住时则是硬错误（台账会在第一次
  // 派发时以 token-limit 拒绝，属于开跑前就能判定、不该拖到付费阶段才暴露的配置错误）。
  let effectiveBudgets: readonly V3EffectiveModelBudget[] = []
  try {
    effectiveBudgets = v3EffectiveModelBudgetsOf(config)
  } catch (error) {
    errors.push(`生效模型预算无法解析：${error instanceof Error ? error.message : String(error)}`)
  }
  for (const budget of effectiveBudgets) {
    if (budget.maxTokensSource === "config" && budget.maxTokens < V3_MODEL_DEFAULT_MAX_TOKENS) {
      warnings.push(
        `models.${budget.role}.maxTokens=${budget.maxTokens} 低于缺省 ${V3_MODEL_DEFAULT_MAX_TOKENS}：`
          + "思考 token 计入输出上限，长推理可能以 finish_reason=length 截断；"
          + "除非这是预先冻结的对照值，否则保留足够上限",
      )
    }
  }
  if (effectiveBudgets.length > 0) {
    const largest = effectiveBudgets.reduce((best, budget) => (budget.maxTokens > best.maxTokens ? budget : best), effectiveBudgets[0]!)
    if (config.caps.tokens < largest.maxTokens) {
      errors.push(
        `caps.tokens=${config.caps.tokens} 小于单次输出上限 ${largest.maxTokens}（角色 ${largest.role}）：`
          + "台账在第一次请求时就会以 token-limit 拒绝；请上调 caps.tokens 或下调该角色的 maxTokens",
      )
    }
  }

  // Me 臂缺 population 时上界函数无处可算（会被 ⑨ 报错）；校验结果里给 null，
  // 不把"配置错误"变成校验器异常。
  const gameCost = parts.population && config.population === undefined ? null : v3GameCostBreakdownOf(config)
  return { ok: errors.length === 0, errors, warnings, schedule, gameCost }
}

/**
 * 一次到位：结构解析 + 语义校验。CLI 的唯一入口。
 *
 * 结构不合法 ⇒ 直接返回（不做语义校验，避免"结构没读懂就报语义错"的噪声）。
 */
export function resolveV3Config(raw: unknown, opts: V3ValidateOptions): {
  ok: boolean
  errors: string[]
  warnings: string[]
  config: V3ConfigV1 | null
  schedule: V3RoundSchedule | null
} {
  const parsed = parseV3Config(raw)
  if (parsed.config === null) {
    return { ok: false, errors: parsed.errors, warnings: [], config: null, schedule: null }
  }
  const validation = validateV3Config(parsed.config, opts)
  return {
    ok: validation.ok,
    errors: validation.errors,
    warnings: validation.warnings,
    config: parsed.config,
    schedule: validation.schedule,
  }
}

// ── 等口径对照 ────────────────────────────────────────────────────────────

/**
 * 对照臂的**共用口径投影**：除 `arm` / `runId` / `outDir` / `notes` 外的一切。
 *
 * 为什么不是只对齐 caps：换一份种子池、换一个对手集或换一套指标，两臂的胜率差就不再
 * 归因于臂本身（提案 §「V3 与 V3-Me 的等预算对照口径」）。这里把它们做成同一份可比较
 * 投影，`v3ComparisonErrors` 逐键比对。
 *
 * 口径归一（否则会报"天然不匹配"的假阳）：
 * - `models` 按 **fallback 到 author 之后**比较：省略 `reflect` 与显式写出同一个 author
 *   模型是同一件事，不该算差异；
 * - `population` 与 Me 专属角色（`metaInsight` / `crossover`）**只在两个 Me 臂之间**比较：
 *   单线臂没有父代池，与 Me 臂比必然不同，那不是配置错误；
 * - `rounds` 只在**同架构**（同为单线或同为 Me）的对里比较：跨架构的 `v3-*` ×
 *   `v3-me-*` 允许跑不同轮数（等预算对照对齐的是总量，不是轮数）；
 * - `population` 的阶段名按**缺省落定后**比较：省略 `confirmGames` 与显式写 32 是同一件事。
 */
function sharedProjectionOf(
  config: V3ConfigV1,
  opts: { mePair: boolean; includeRounds: boolean },
): Record<string, unknown> {
  const author = config.models.author
  const fallback = (model: V3ModelRefV1 | undefined): Record<string, unknown> => modelCanonical(model ?? author)
  const projection: Record<string, unknown> = {
    schema: config.schema,
    gameVersion: config.gameVersion,
    ...(opts.includeRounds ? { rounds: config.rounds } : {}),
    // `authorTurns` 只在**显式写出**时进规范投影。为什么不总是写缺省值：历史 run 的
    // `inputs/preflight.json` 已按旧投影冻结了 configId，恒写缺省值会让这些 receipt 的
    // 重算值不一致（heldout 会在开跑前以身份不符拒绝）。公平性另由 `v3ComparisonErrors`
    // 按「生效值」（省略 = 缺省 9）单独比较，见下。
    ...(config.authorTurns !== undefined ? { authorTurns: config.authorTurns } : {}),
    ...(config.fastTurns !== undefined ? { fastTurns: config.fastTurns } : {}),
    ...(config.rewriteTurns !== undefined ? { rewriteTurns: config.rewriteTurns } : {}),
    deckCode: config.deckCode,
    seedPoolsPath: config.seedPoolsPath,
    publicOpponents: config.publicOpponents.map(opponentCanonical),
    evolutionOpponents: config.evolutionOpponents.map((group) => ({
      id: group.id,
      opponents: group.opponents.map(opponentCanonical),
    })),
    crn: { gamesPerOpponentPerRound: config.crn.gamesPerOpponentPerRound, seedsFromEvidencePool: config.crn.seedsFromEvidencePool },
    caps: { games: config.caps.games, calls: config.caps.calls, tokens: config.caps.tokens },
    metrics: {
      setPath: config.metrics.setPath,
      ...(config.metrics.setSha256 !== undefined ? { setSha256: config.metrics.setSha256 } : {}),
      metricIds: [...config.metrics.metricIds],
    },
    // models：三个基础角色恒比（已 fallback）；Me 专属角色只在 Me×Me 对里比
    models: {
      author: modelCanonical(author),
      reflect: fallback(config.models.reflect),
      rewrite: fallback(config.models.rewrite),
      ...(opts.mePair
        ? { metaInsight: fallback(config.models.metaInsight), crossover: fallback(config.models.crossover) }
        : {}),
    },
  }
  // population 只在 Me×Me 对里比（单线臂没有父代池）
  if (opts.mePair && config.population !== undefined) {
    const stages = v3StagesOf(config.population)
    projection.population = {
      n0: config.population.n0,
      npop: config.population.npop,
      k: config.population.k,
      neRounds: config.population.neRounds,
      meRounds: config.population.meRounds,
      pcStart: config.population.pcStart,
      pcEnd: config.population.pcEnd,
      // 阶段名按缺省落定后比较：省略与显式写默认值语义等价
      quickGames: stages.quickGames,
      confirmGames: stages.confirmGames,
    }
  }
  if (config.strategyConfig !== undefined) {
    // `profile` 按设计允许在消融对照臂之间变化；harness 切分/聚类/对照口径必须同组齐平。
    projection.strategyHarness = {
      quickGamesPerOpponent: config.strategyConfig.quickGamesPerOpponent ?? null,
      clusterBySeed: config.strategyConfig.clusterBySeed ?? false,
      recordGeneralControl: config.strategyConfig.recordGeneralControl ?? false,
    }
  }
  return projection
}

/** 共用投影的键 → 人类可读名（错误文案用） */
const SHARED_KEY_LABELS: Readonly<Record<string, string>> = {
  schema: "schema",
  gameVersion: "gameVersion",
  rounds: "rounds",
  authorTurns: "authorTurns（author 起草轮次；省略按缺省 9 归一）",
  fastTurns: "fastTurns（快环与 mutation 轮次；省略按缺省 8 归一）",
  rewriteTurns: "rewriteTurns（慢环 rewrite 轮次；省略按缺省 9 归一）",
  deckCode: "deckCode（己方牌组）",
  seedPoolsPath: "seedPoolsPath（种子池）",
  publicOpponents: "publicOpponents（公共参照矩阵）",
  evolutionOpponents: "evolutionOpponents（训练/守卫矩阵）",
  crn: "crn（CRN 局数纪律）",
  caps: "caps（等预算）",
  models: "models（角色模型，已按 fallback 到 author 归一）",
  metrics: "metrics（冻结指标集）",
  population: "population（种群参数）",
  strategyHarness: "strategyConfig（两阶段切分 / 聚类 bootstrap / General-only 对照口径）",
}

/**
 * 对照校验：同一 `comparisonGroup` 的各臂必须**逐对共用** pools / 两套对手矩阵 /
 * metrics / models / 版本 / CRN / caps，且 `outDir` 互不相同。
 *
 * 轮数规则：
 * - **同架构对**（`v3-*` × `v3-*` 或 `v3-me-*` × `v3-me-*`）连 `rounds` 也必须相等——
 *   Mental/Tool 是同一架构的配对臂，轮数不同会让"工具"与"心算"的差混进"跑得更久"；
 * - **跨架构对**（`v3-*` × `v3-me-*`）允许 `rounds` 不同：等预算对照对齐的是总对局/
 *   调用量，种群臂本来就需要不同轮数才能追上单线的评估次数。
 *
 * 为什么是**逐对**而不是"每个臂与第一个臂比"：组内有两条架构 × 两个工具臂，
 * 以第一个臂为基准会漏掉另一架构内部的不一致（例如第一个臂是单线时，两个 Me 臂
 * 之间根本不会被比较）。这里对组内每一对都查。
 *
 * 归一口径（避免天然不匹配的假阳）：
 * - `models` 按 fallback 到 `author` 之后比较；
 * - `population`（及 `metaInsight`/`crossover` 两个 Me 专属角色）只在两个 Me 臂之间比较。
 *
 * 无 `comparisonGroup` 的配置不参与跨配置比对（单臂独立运行是合法用法）；
 * 组内只有一个臂时也不比对（组名可预先声明）。
 */
export function v3ComparisonErrors(configs: readonly V3ConfigV1[]): string[] {
  const errors: string[] = []
  const groups = new Map<string, V3ConfigV1[]>()
  for (const config of configs) {
    if (config.comparisonGroup === undefined) continue
    groups.set(config.comparisonGroup, [...(groups.get(config.comparisonGroup) ?? []), config])
  }
  for (const [group, members] of groups) {
    if (members.length < 2) continue
    const outDirs = new Map<string, string>()
    for (let i = 0; i < members.length; i++) {
      const leftConfig = members[i]!
      const leftLabel = `${leftConfig.arm}(${leftConfig.runId})`
      const sameDir = outDirs.get(leftConfig.outDir)
      if (sameDir !== undefined) {
        errors.push(
          `comparisonGroup=${group} 的 ${leftLabel}.outDir=${leftConfig.outDir} 与 ${sameDir} 相同——每个臂必须独立产物目录`,
        )
      } else {
        outDirs.set(leftConfig.outDir, leftLabel)
      }
      const leftParts = v3ArmPartsOf(leftConfig.arm)
      for (let j = i + 1; j < members.length; j++) {
        const rightConfig = members[j]!
        const rightParts = v3ArmPartsOf(rightConfig.arm)
        const sameArchitecture = leftParts.line === rightParts.line
        const mePair = leftParts.population && rightParts.population
        const at = `comparisonGroup=${group} 的 ${rightConfig.arm}(${rightConfig.runId})`
        const base = sharedProjectionOf(rightConfig, { mePair, includeRounds: sameArchitecture })
        const projection = sharedProjectionOf(leftConfig, { mePair, includeRounds: sameArchitecture })
        // author 轮次按**生效值**比较：省略 = 缺省 9，与显式写 9 等价；只写在一侧也算相等。
        // 因此它不走下面的键循环（`authorTurns` 只在显式写出时进投影），由这条独立判据负责。
        const leftTurns = leftConfig.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT
        const rightTurns = rightConfig.authorTurns ?? V3_AUTHOR_TURNS_DEFAULT
        if (leftTurns !== rightTurns) {
          errors.push(
            `${at} 的 ${SHARED_KEY_LABELS.authorTurns} 生效值 ${rightTurns} 与 ${leftConfig.arm}(${leftConfig.runId}) 的 ${leftTurns} 不一致——`
              + "对比臂的起草轮次必须相同，否则\"多给几轮纠正格式\"会混进臂间差异",
          )
        }
        const leftFastTurns = v3EffectiveFastTurnsOf(leftConfig)
        const rightFastTurns = v3EffectiveFastTurnsOf(rightConfig)
        if (leftFastTurns !== rightFastTurns) {
          errors.push(
            `${at} 的 ${SHARED_KEY_LABELS.fastTurns} 生效值 ${rightFastTurns} 与 ${leftConfig.arm}(${leftConfig.runId}) 的 ${leftFastTurns} 不一致——`
              + "对比臂的快环与 mutation 轮次必须相同",
          )
        }
        const leftRewriteTurns = v3EffectiveRewriteTurnsOf(leftConfig)
        const rightRewriteTurns = v3EffectiveRewriteTurnsOf(rightConfig)
        if (leftRewriteTurns !== rightRewriteTurns) {
          errors.push(
            `${at} 的 ${SHARED_KEY_LABELS.rewriteTurns} 生效值 ${rightRewriteTurns} 与 ${leftConfig.arm}(${leftConfig.runId}) 的 ${leftRewriteTurns} 不一致——`
              + "对比臂的慢环 rewrite 轮次必须相同",
          )
        }
        for (const key of Object.keys(base)) {
          if (key === "authorTurns" || key === "fastTurns" || key === "rewriteTurns") continue
          const left = JSON.stringify(projection[key])
          const right = JSON.stringify(base[key])
          if (left !== right) {
            const roundsNote = sameArchitecture
              ? ""
              : "（跨架构的 rounds 允许不同；同架构的 Mental/Tool 对连 rounds 也必须相等）"
            errors.push(
              `${at} 的 ${SHARED_KEY_LABELS[key] ?? key} 与 ${leftConfig.arm}(${leftConfig.runId}) 不一致——`
                + `对照臂必须共用同一份池/对手/指标/模型/预算口径（只允许 arm / runId / outDir / notes 不同）${roundsNote}`,
            )
          }
        }
      }
    }
  }
  return errors
}

// ── 冻结凭据 ──────────────────────────────────────────────────────────────

function opponentCanonical(opponent: V3OpponentV1): Record<string, unknown> {
  const item: Record<string, unknown> = {
    id: opponent.id,
    deckCode: opponent.deckCode,
    planPath: opponent.planPath,
    planId: opponent.planId,
  }
  if (opponent.planSha256 !== undefined) item.planSha256 = opponent.planSha256
  return item
}

function modelCanonical(model: V3ModelRefV1): Record<string, unknown> {
  return {
    ...(model.provider !== undefined ? { provider: model.provider } : {}),
    model: model.model,
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
  }
}

/**
 * 配置的规范序列化（键序固定、缺省键不写、数组保序）。
 *
 * 冻结凭据必须来自**规范形态**而不是原文件字节：同一份配置重排 JSON 后仍应得到同一个 id，
 * 否则"改动即断点"的判据会被格式化噪声触发。
 */
export function v3ConfigCanonicalOf(config: V3ConfigV1): Record<string, unknown> {
  return {
    // 冻结凭据用**未归一**投影（Me 专属角色与 population 原样计入）+ 隐含的 fallback 状态：
    // 同一模型"省略"与"显式写出"在语义上等价，故 models 也按 fallback 归一——冻结凭据
    // 只应随**语义**变化，不该随"写不写冗余键"变化。
    ...sharedProjectionOf(config, { mePair: v3ArmPartsOf(config.arm).population, includeRounds: true }),
    runId: config.runId,
    arm: config.arm,
    outDir: config.outDir,
    ...(config.comparisonGroup !== undefined ? { comparisonGroup: config.comparisonGroup } : {}),
    ...(config.notes !== undefined ? { notes: config.notes } : {}),
    // V4 运行配置（存在才写）：缺省 ⇒ 规范形态与旧 run 逐字节一致，configId 不变
    ...(config.runConfig !== undefined ? { runConfig: v4RunConfigCanonicalOf(config.runConfig) } : {}),
    ...(config.strategyConfig !== undefined ? { strategyConfig: canonicalStrategyConfig(config.strategyConfig) } : {}),
    ...(config.traceSignatures !== undefined ? { traceSignatures: config.traceSignatures } : {}),
    ...(config.telemetryTool !== undefined ? { telemetryTool: config.telemetryTool } : {}),
    ...(config.telemetryPush !== undefined ? { telemetryPush: config.telemetryPush } : {}),
  }
}

function canonicalStrategyConfig(strategy: V3StrategyConfigV1): Record<string, unknown> {
  return {
    profile: strategy.profile,
    ...(strategy.quickGamesPerOpponent !== undefined ? { quickGamesPerOpponent: strategy.quickGamesPerOpponent } : {}),
    ...(strategy.clusterBySeed !== undefined ? { clusterBySeed: strategy.clusterBySeed } : {}),
    ...(strategy.recordGeneralControl !== undefined ? { recordGeneralControl: strategy.recordGeneralControl } : {}),
    ...(strategy.promotionStartRound !== undefined ? { promotionStartRound: strategy.promotionStartRound } : {}),
  }
}

/**
 * 本臂的**运行配置身份**（`null` = V3 基线）。
 *
 * 训练侧算 behaviorId、post-freeze 重算、H 打分一律经它取配置：单一入口，避免"某处读了
 * 配置、某处没读"导致同树两个身份。
 */
export function v3ConfigRunIdentityOf(config: V3ConfigV1 | null | undefined): V4RunConfigV1 | null {
  return config?.runConfig ?? null
}

/** 配置内容 id（sha256(规范序列化) 前 16 位十六进制；进报告做冻结凭据） */
export function v3ConfigIdOf(config: V3ConfigV1): string {
  return createHash("sha256").update(JSON.stringify(v3ConfigCanonicalOf(config))).digest("hex").slice(0, 16)
}
