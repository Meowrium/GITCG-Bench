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
 * evolution/v3-postfreeze —— **post-freeze 一次性 H 分析 + 双轴事后强度轨迹**。
 *
 * ## 这个模块在整条流水线里的位置
 *
 * 它是**训练结束之后**才允许存在的唯一一环：四臂（`V3_ARMS`）的演化全部跑完、所有
 * checkpoint 落盘、口径冻结之后，才允许**一次性**读封存池 H 做最终分析，并据 checkpoint
 * 的累计读数画出"事后强度轨迹"。
 *
 * 三条硬约束（都写进类型与判据，不只写进注释）：
 *
 * 1. **训练路径绝不调用本模块**：本文件不 import 任何训练/评分/调度端口（`v3-cycle` 的
 *    ports、`judgeV3Gate`、`v3-actors` 的 revise/reflect），也**不接受**任何"读到 H 之后
 *    回调选择"的钩子。H 读数只进本模块的输出，不回流到选树/改计划/调参。
 * 2. **全部 training 完成才可推进**：四臂每一臂的 checkpoint 必须齐全（单线臂
 *    `checkpoint-r<0..rounds>.json`，Me 臂 `checkpoint-g<0..rounds>.json`），缺一个就
 *    `ok=false`，且不产出任何 H 读数（fail closed，不做部分分析）。
 * 3. **一次性**：H 的读取必须绑定 `final-analysis/1` 记录（`finalAnalysisSeedsOf` 是唯一
 *    入口），已 `consumed` 即拒；本模块再叠一层**冻结哈希**——把参与分析的输入（四臂
 *    选择身份、配置可比投影、checkpoint 花费、H 池身份、预注册）算进一个哈希，并把该
 *    哈希写进产物目录；重复运行必须命中同一哈希（可复用），哈希不同即拒绝覆盖。
 *
 * ## 完整性：一律"重算 vs 自报"，不信 receipt
 *
 * `inputs/preflight.json` 里的 digest 是训练侧**自报**的，整份可以伪造。因此本模块在
 * 规划之前先做一层字节级核对（单臂 `loadV3ArmRunIntegrity`、四臂一次装载
 * `loadV3PostfreezeRuns`）：
 * - `inputs/` 下的冻结副本（manifest / seed-pools / metrics / ref-<id>）重新哈希并与
 *   receipt 自报值比对；`comparison.configs` 重算 canonical 哈希；注册文件给了路径才重算；
 * - 每个 checkpoint 的 portfolio 必须是 run 目录内的**真实可装载**树：用生产
 *   `loadPortfolioWithValidation` 重载后重算 `v3BehaviorId`，与自报值比对；
 * - `training-summary.json` 与磁盘 checkpoint 逐行对账，累计花费单调且不越 caps；
 * - 层文件不能逃逸：manifest 的 `generalPlan` / `singles[].planRef` 逐层做**字典序 +
 *   realpath** 双重 confinement（装载前就判，外部树的字节一个都不读）；
 * - Me 臂的周期末必须真的发布过 `g<g>/singles/portfolio.g<g>s.json`（或同目录
 *   `portfolio.json` 指针），且 `ratedPhase` 与周期判据一致（中间发布变体不是可选项）。
 *
 * 可比性判据**只有** `v3ComparisonErrors`（跨架构允许不同轮数、Me 专属角色只在 Me×Me 对
 * 里比）；本模块不另立字段清单，只把"规范化比较组身份"（组名 + 排序后的 configId）算成
 * `sharedProjectionHash` 供冻结哈希引用。
 *
 * 任一项不过就 `ok=false`（fail closed on partial）。`plan.scoringTargets` 是 H 打分的
 * **唯一**成对身份来源：Me 的发布变体用它自己的重算身份，绝不拿 checkpoint 里的起草版
 * `behaviorId` 顶替。
 *
 * ## 双轴轨迹（累计对局 / 累计 tokens）
 *
 * 每臂逐轮 checkpoint 的 `spent` 是**累计**读数（`v3-cycle.ts` 的 `ports.usage()`）。
 * 轨迹按 `(arm, round)` 给出 `(cumulativeGames, cumulativeTokens, H 成绩)` 三元组：
 * - **横轴有两条**：累计对局数与累计 tokens。两者刻度不同，画图时各自归一到自己的
 *   满量程；本模块只给原始读数与派生比率，不做任何归一化（归一化是绘图侧的事，
 *   写进产物会让"等预算"的口径随画法漂移）。
 * - **同行为 checkpoint 的 H 成绩可重用**：`behaviorId` 相同的两个 checkpoint 是同一棵
 *   可执行树，H 成绩按 `behaviorId` 缓存，一个行为只打一次 H（省预算且避免同一行为
 *   在 H 上被重复观测而虚高样本量）。
 * - **不同累计检查点对齐同一张图**：每行的横轴值直接取该 checkpoint 的累计花费，
 *   因此不同臂的第 k 轮可以落在不同的横轴位置——这正是"等预算对照"要看的形状。
 *
 * ## 显式 plan / preflight 默认，`--execute` 才读 H
 *
 * `planV3Postfreeze` / `preflightV3Postfreeze` 是**纯函数**（零 H 读取、零模型调用、
 * 零对局），CLI 缺省只跑它们并把计划/校验结果打印出来。只有显式 `--execute` 才会进入
 * `executeV3Postfreeze`，而它必须先通过 preflight（含训练完整性与可比性）并成功**独占
 * 预留**独立分析目录，才允许调 H 端口。
 *
 * ## 本模块的离线边界
 *
 * 所有 H 对局与花费都经由注入端口 (`V3PostfreezePorts`)。测试用合成 checkpoint 与
 * 小规模 fake 端口，**绝不**触正式 H、外网或模型服务。
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, realpath as fsRealpath, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import {
  createFinalAnalysisRecord,
  recordFinalAnalysisAccess,
  writeFinalAnalysisRecord,
  type FinalAnalysisPreregistration,
  type FinalAnalysisRecordV1,
} from "../final-analysis.js"
import { validatePlanMetricSet } from "../metric-plan.js"
import { loadPortfolioWithValidation, type ResolvedPortfolio } from "../portfolio.js"
import { assertSeedPoolsV1, finalAnalysisSeedsOf, type SeedPoolsV1 } from "../seed-pools.js"
import { computePlanId, stableStringify } from "../validate.js"
import { reserveV3Output } from "../v3-output.js"
import { v3PortfolioLayersOf } from "./v3-actors.js"
import {
  parseV3Config,
  v3ArmPartsOf,
  v3ComparisonErrors,
  v3ConfigRunIdentityOf,
  v3ConfigCanonicalOf,
  v3ConfigIdOf,
  V3_ARMS,
  type V3Arm,
  type V3ConfigV1,
} from "./v3-config.js"
import {
  behaviorIdOf,
  deriveV4RunConfigFromLayers,
  v4RunConfigCanonicalOf,
  runConfigFingerprintOf,
  turnSolverEnabledOf,
  V3_RUN_CONFIG_FINGERPRINT,
  type V4RunConfigV1,
} from "./v4-behavior-id.js"

export const V3_POSTFREEZE_SCHEMA = "v3-postfreeze/1" as const
/** 轨迹产物 schema（与主记录分开：轨迹是**读数**，不含任何判据） */
export const V3_POSTFREEZE_TRAJECTORY_SCHEMA = "v3-postfreeze-trajectory/1" as const

/** 一臂的演化产物根（含 `r<N>/checkpoint-r<N>.json`） */
export interface V3PostfreezeArmInput {
  readonly arm: V3Arm
  /** 该臂的 `V3ConfigV1`（四臂必须同 `comparisonGroup`、同口径） */
  readonly config: V3ConfigV1
  /** 该臂演化 run 目录（`checkpoint-r<N>.json` 所在） */
  readonly runDir: string
}

/** 一个 checkpoint 行（`v3-cycle.ts` / `v3-population-cycle.ts` 落盘的形状 + 归一层） */
export interface V3CheckpointRow {
  /**
   * 归一后的推进轴序号。
   *
   * 单线臂（`v3-*`）的文件是 `checkpoint-r<N>.json`、字段是 `round`；Me 臂（`v3-me-*`）
   * 的文件是 `checkpoint-g<N>.json`、字段是 `generation`。本模块把两者都归一到 `round`，
   * 轴的性质由 `V3ArmCheckpoints.kind` 标明——**不要**把两种轴混在一条轨迹里比较。
   */
  readonly round: number
  /**
   * 该 checkpoint **实际被评级**的那份 portfolio manifest。
   *
   * 单线臂 = `selected.portfolio`（General 或 General+Singles）；Me 臂 = `ratedPortfolio`
   * （起草版 general，或周期末刷新出来的 published 变体）。
   */
  readonly portfolio: string
  /** 选定行为的语义哈希；单线臂 = 被评级树；Me 臂 = **起草版**（不等于发布版的哈希） */
  readonly behaviorId: string
  /**
   * Me 臂：本次评级的是「起草版 general」还是「周期末发布版 published」。
   *
   * 发布版比起草版多出 Singles 层，因此**它的语义哈希必然不同**——这正是为什么
   * post-freeze 必须重新装载 portfolio 自己算，而不是拿 `behaviorId` 当发布版身份。
   */
  readonly ratedPhase?: "general" | "published"
  /** Me 臂：发布版自己的语义哈希（checkpoint 记录了才核；缺省时由重载重算） */
  readonly ratedHash?: string
  /** Me 臂：发布版额外落盘路径（若 checkpoint 记录） */
  readonly ratedPath?: string
  readonly spent: { readonly games: number; readonly calls: number; readonly tokens: number }
}

/** checkpoint 的命名/字段轴：单线臂 `checkpoint-r<N>.json`(`round`)，Me 臂 `checkpoint-g<N>.json`(`generation`) */
export type V3CheckpointKind = "round" | "generation"

/** 该轴的落盘文件名与原生字段名（两个轴**不可互换**：文件名本身就是一致性凭据） */
export const V3_CHECKPOINT_AXIS: Readonly<Record<V3CheckpointKind, {
  readonly fileOf: (index: number) => string
  readonly nativeKey: "round" | "generation"
  readonly label: string
}>> = {
  round: { fileOf: (index) => `checkpoint-r${index}.json`, nativeKey: "round", label: "轮 r" },
  generation: { fileOf: (index) => `checkpoint-g${index}.json`, nativeKey: "generation", label: "代 g" },
}

/** 逐臂 checkpoint 读数（已归一到 `V3CheckpointRow[]`） */
export interface V3ArmCheckpoints {
  readonly arm: V3Arm
  readonly runDir: string
  readonly rounds: number
  /** 该臂的 checkpoint 轴；缺省按 `round`（单线臂）解释，Me 臂必须显式给 `generation` */
  readonly kind?: V3CheckpointKind
  readonly rows: readonly V3CheckpointRow[]
}

// ── ① 规范化比较组（**不**自建口径判据）─────────────────────────────────

/**
 * 比较组的**规范化身份**哈希：把四条配置按臂名固定排序，取各自的 `configId`
 * （`v3ConfigIdOf` 的规范投影前缀）后一起哈希。
 *
 * 为什么不再自己投影一遍字段清单：口径判据的唯一真源是 `v3-config.ts` 的
 * `v3ComparisonErrors`（它按**逐对**规则比较，且已经处理了三条归一：models fallback 到
 * author、Me 专属角色只在 Me×Me 对里比、`rounds` 只在同架构对里比）。在本模块再抄一份
 * 字段清单就等于开第二个真源：跨架构不同轮数会被误拒，单线臂没有 `crossover`/
 * `metaInsight` 也会被误判成"口径不一致"。
 *
 * 因此这里只做**身份**：组名 + 按臂排序的 configId。它随任何一条配置的语义变化而变，
 * 也随比较组成员变化而变，但不引入任何额外的可比性判断。
 */
export function postfreezeComparisonGroupHashOf(configs: readonly V3ConfigV1[]): string {
  const members = [...configs]
    .map((config) => ({ arm: config.arm, configId: v3ConfigIdOf(config) }))
    .sort((a, b) => (a.arm < b.arm ? -1 : a.arm > b.arm ? 1 : 0))
  return sha256Hex(stableStringify({ schema: "v3-comparison-group/1", members }))
}

// ── ①b 冻结输入核对（读各臂 `inputs/` 的不可变 receipts）──────────────────

/** `inputs/comparison.json` 的形状（`v3-comparison-freeze/1`，由 evolve CLI 落盘） */
export interface V3ComparisonFreeze {
  readonly schema: "v3-comparison-freeze/1"
  readonly group: string | null
  readonly registrationSha256: string
  /** `JSON.stringify(configs)` 的逐字节 sha256 —— 四臂**共享**的那一个 digest */
  readonly sha256: string
  readonly configs: readonly unknown[]
}

/** `inputs/preflight.json` 的形状（同臂 receipt） */
export interface V3ArmPreflightReceipt {
  readonly comparisonSha256?: string
  readonly arm: string
  readonly configId: string
  readonly poolSha256: string
  readonly metricSha256: string
  readonly referenceSha256: Readonly<Record<string, string>>
  readonly caps?: unknown
  /**
   * `inputs/manifest.json` **原始写出字节**的 sha256（训练 CLI 落盘时记录）。
   *
   * 这是「配置身份」的字节凭据：`configId` 是**规范投影**的哈希，而 manifest 的
   * 原始字节可能因格式化而不同。两者都核，才既能发现"配置语义变了"（configId），
   * 也能发现"manifest 文件被换了一份"（manifestSha256）。
   */
  readonly manifestSha256?: string
  /** 预检算出的对局开销上界（诊断；post-freeze 只记录不重算，重算需 workspaceRoot） */
  readonly gameCostUpperBound?: unknown
}

/** 一臂从 `inputs/` 读到的冻结事实（全部来自**不可变 receipt**，不解析原始可变路径） */
export interface V3ArmFrozenInputs {
  readonly arm: V3Arm
  readonly outDir: string
  readonly comparisonSha256: string | null
  readonly comparisonGroup: string | null
  readonly registrationSha256: string | null
  readonly poolSha256: string | null
  readonly metricSha256: string | null
  readonly referenceSha256: Readonly<Record<string, string>>
  readonly configId: string | null
  /**
   * `inputs/preflight.json` 的规范化 receipt 原文。
   *
   * 保留它是为了让完整性核对能区分「receipt 没写」与「receipt 写了但与重算值不符」——
   * 这两种情况的处置不同（前者是训练 CLI 漏记，后者是产物被换过），不应该合并成一句话。
   */
  readonly receipt: V3ArmPreflightReceipt | null
  readonly errors: readonly string[]
}

/** 冻结输入核对结果 */
export interface V3FrozenInputsCheck {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  /** 四臂共享的 comparison digest（不同/缺失 ⇒ null） */
  readonly sharedComparisonSha256: string | null
  readonly sharedComparisonGroup: string | null
  /** 四臂共享的 pool / metric digest（不一致 ⇒ null） */
  readonly sharedPoolSha256: string | null
  readonly sharedMetricSha256: string | null
  /** 四臂 reference digest 的并集指纹（按 id 排序后 sha256） */
  readonly referencesFingerprint: string | null
  readonly byArm: Readonly<Record<string, V3ArmFrozenInputs>>
}

/**
 * 核对四臂的**冻结输入**（纯函数）。
 *
 * 1. 每臂 `inputs/comparison.json` 必须是 `v3-comparison-freeze/1`，且 `sha256` 四臂**相同**
 *    —— 这是「四臂属同一组比较」的唯一机读凭据（不靠 `comparisonGroup` 字符串）；
 * 2. 每臂 `inputs/preflight.json` 的 `comparisonSha256` 必须等于该臂 comparison 的 `sha256`
 *    （receipt 自洽），`arm` 必须等于目录所属臂；
 * 3. `poolSha256` / `metricSha256` 四臂必须相同（同池、同冻结指标集）；
 * 4. reference digest 四臂必须指向**同一份** `{id: sha256}` 指纹。
 *
 * 全部取自 `inputs/` 下的不可变 receipt；运行端**不**回落到原始可变路径
 * （原始 `manifest.json` 里的路径相对实验 workspace root，可能已被改写）。
 */
export function checkV3FrozenInputs(byArm: Readonly<Record<string, V3ArmFrozenInputs>>): V3FrozenInputsCheck {
  const errors: string[] = []
  const warnings: string[] = []
  const arms = Object.keys(byArm).sort()
  for (const arm of arms) {
    for (const error of byArm[arm]!.errors) errors.push(error)
  }
  const comparisonDigests = new Set<string>()
  const registrationDigests = new Set<string>()
  const poolDigests = new Set<string>()
  const metricDigests = new Set<string>()
  const groups = new Set<string>()
  const referenceFingerprints = new Set<string>()
  for (const arm of arms) {
    const entry = byArm[arm]!
    if (entry.comparisonSha256 !== null) comparisonDigests.add(entry.comparisonSha256)
    if (entry.registrationSha256 !== null) registrationDigests.add(entry.registrationSha256)
    if (entry.poolSha256 !== null) poolDigests.add(entry.poolSha256)
    if (entry.metricSha256 !== null) metricDigests.add(entry.metricSha256)
    if (entry.comparisonGroup !== null) groups.add(entry.comparisonGroup)
    referenceFingerprints.add(sha256Hex(stableStringify(sortedRecord(entry.referenceSha256))))
  }
  const single = (set: Set<string>, label: string): string | null => {
    if (set.size === 1) return [...set][0]!
    if (set.size > 1) {
      errors.push(`四臂的 ${label} 不一致（${[...set].map((value) => value.slice(0, 12)).join(" / ")}）`)
    }
    return null
  }
  const sharedComparisonSha256 = single(comparisonDigests, "comparison sha256")
  // 注册指纹不进一致性判据（同一组重新登记是合法的），只作为冻结哈希的输入
  if (registrationDigests.size > 1) {
    warnings.push("四臂的 comparison registrationSha256 不同：同一组被重复登记过（冻结哈希仍会区分）")
  }
  const sharedPoolSha256 = single(poolDigests, "poolSha256")
  const sharedMetricSha256 = single(metricDigests, "metricSha256")
  const referencesFingerprint = single(referenceFingerprints, "reference digests")
  if (arms.length !== V3_ARMS.length) {
    errors.push(`冻结输入只覆盖 ${arms.length} 臂（要求四臂齐全：${V3_ARMS.join(" / ")}）`)
  }
  if (comparisonDigests.size === 0) {
    errors.push("四臂都没有 inputs/comparison.json：没有「同一组比较」的机读凭据，不得推进 post-freeze")
  }
  if (groups.size > 1) errors.push(`四臂的 comparison group 不一致（${[...groups].join(" / ")}）`)
  if (poolDigests.size === 0) errors.push("四臂都没有 poolSha256（池未冻结）")
  if (metricDigests.size === 0) errors.push("四臂都没有 metricSha256（指标集未冻结）")
  for (const arm of arms) {
    if (byArm[arm]!.configId === null) warnings.push(`${arm} 的 preflight receipt 缺 configId`)
  }
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    sharedComparisonSha256,
    sharedPoolSha256,
    sharedMetricSha256,
    referencesFingerprint,
    sharedComparisonGroup: groups.size === 1 ? [...groups][0]! : null,
    byArm,
  }
}

/**
 * 从一臂的 `<outDir>/inputs/` 读冻结 receipt（`comparison.json` + `preflight.json`）。
 *
 * 只读不可变 receipt；缺文件记进 `errors`（由 `checkV3FrozenInputs` 汇总成 fail closed），
 * **不**回落到原始可变路径去「补」一份。
 */
export async function readV3ArmFrozenInputs(input: {
  readonly arm: V3Arm
  readonly outDir: string
  readonly readText?: (path: string) => Promise<string | null>
}): Promise<V3ArmFrozenInputs> {
  const readText = input.readText ?? defaultReadText
  const errors: string[] = []
  const inputsDir = join(input.outDir, "inputs")

  let comparison: V3ComparisonFreeze | null = null
  const comparisonRaw = await readText(join(inputsDir, "comparison.json"))
  if (comparisonRaw === null) {
    errors.push(`${input.arm}: 缺 inputs/comparison.json（无法证明四臂属同一组比较）`)
  } else {
    try {
      comparison = normalizeComparisonFreeze(JSON.parse(comparisonRaw) as unknown)
      if (comparison === null) errors.push(`${input.arm}: inputs/comparison.json 形状不合法`)
    } catch {
      errors.push(`${input.arm}: inputs/comparison.json JSON 解析失败`)
    }
  }

  let receipt: V3ArmPreflightReceipt | null = null
  const receiptRaw = await readText(join(inputsDir, "preflight.json"))
  if (receiptRaw === null) {
    errors.push(`${input.arm}: 缺 inputs/preflight.json（该臂没有冻结 receipt）`)
  } else {
    try {
      receipt = normalizePreflightReceipt(JSON.parse(receiptRaw) as unknown)
      if (receipt === null) errors.push(`${input.arm}: inputs/preflight.json 形状不合法`)
    } catch {
      errors.push(`${input.arm}: inputs/preflight.json JSON 解析失败`)
    }
  }

  // receipt 自洽：arm 必须等于目录所属臂；comparisonSha256 必须等于 comparison 的 sha256
  if (receipt !== null) {
    if (receipt.arm !== input.arm) {
      errors.push(`${input.arm}: preflight.arm=${receipt.arm} 与目录所属臂不一致`)
    }
    if (comparison !== null && receipt.comparisonSha256 !== comparison.sha256) {
      errors.push(
        `${input.arm}: preflight.comparisonSha256=${String(receipt.comparisonSha256 ?? "?").slice(0, 12)}`
          + ` 与 comparison.sha256=${comparison.sha256.slice(0, 12)} 不一致（receipt 不自洽）`,
      )
    }
    if (comparison === null && receipt.comparisonSha256 !== undefined) {
      errors.push(`${input.arm}: 有 comparisonSha256 但缺 comparison.json`)
    }
  }

  return {
    arm: input.arm,
    outDir: input.outDir,
    comparisonSha256: comparison?.sha256 ?? null,
    comparisonGroup: comparison?.group ?? null,
    registrationSha256: comparison?.registrationSha256 ?? null,
    poolSha256: receipt?.poolSha256 ?? null,
    metricSha256: receipt?.metricSha256 ?? null,
    referenceSha256: receipt?.referenceSha256 ?? {},
    configId: receipt?.configId ?? null,
    receipt,
    errors,
  }
}

function normalizeComparisonFreeze(raw: unknown): V3ComparisonFreeze | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const hex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
  if (record.schema !== "v3-comparison-freeze/1") return null
  if (!hex(record.sha256) || !hex(record.registrationSha256)) return null
  if (record.group !== null && typeof record.group !== "string") return null
  if (!Array.isArray(record.configs)) return null
  return {
    schema: "v3-comparison-freeze/1",
    group: (record.group as string | null) ?? null,
    registrationSha256: record.registrationSha256,
    sha256: record.sha256,
    configs: record.configs,
  }
}

export function normalizePreflightReceipt(raw: unknown): V3ArmPreflightReceipt | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const hex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value)
  /**
   * `configId` 是**规范投影哈希的前缀**（`v3ConfigIdOf` 取 16 位），不是完整 sha256。
   * 早先这里按 64 位 hex 校验，真实 receipt 会被整份判成"形状不合法"——夹具测试正是
   * 为了抓这种"自报值的形态假设与生产不符"的问题。
   */
  const idHex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8,64}$/.test(value)
  if (typeof record.arm !== "string" || record.arm.length === 0) return null
  if (!idHex(record.configId) || !hex(record.poolSha256) || !hex(record.metricSha256)) return null
  if (record.comparisonSha256 !== undefined && !hex(record.comparisonSha256)) return null
  if (record.manifestSha256 !== undefined && !hex(record.manifestSha256)) return null
  const rawRefs = record.referenceSha256
  if (typeof rawRefs !== "object" || rawRefs === null || Array.isArray(rawRefs)) return null
  const referenceSha256: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawRefs as Record<string, unknown>)) {
    if (!hex(value)) return null
    referenceSha256[key] = value
  }
  return {
    ...(record.comparisonSha256 !== undefined ? { comparisonSha256: record.comparisonSha256 as string } : {}),
    arm: record.arm,
    configId: record.configId,
    poolSha256: record.poolSha256,
    metricSha256: record.metricSha256,
    referenceSha256,
    ...(record.manifestSha256 !== undefined ? { manifestSha256: record.manifestSha256 as string } : {}),
    ...(record.caps !== undefined ? { caps: record.caps } : {}),
    ...(record.gameCostUpperBound !== undefined ? { gameCostUpperBound: record.gameCostUpperBound } : {}),
  }
}

function sortedRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort((a, b) => (a[0] < b[0] ? -1 : 1)))
}

// ── ①c 运行目录完整性（读**真实字节**、重算 digest、重载 portfolio）──────────
//
// 上面对 `inputs/preflight.json` 的核对只核对**自报值之间的自洽**（receipt 说 A，
// comparison 也说 A）。receipt 本身可以整份伪造，所以这里再做一层：把训练 CLI
// 冻结在 `inputs/` 下的**字节副本**重新哈希、把 `comparison.configs` 重新算 canonical
// 哈希、把 checkpoint 指向的 portfolio 用生产 loader **重新装载**并重算 `v3BehaviorId`。
// 判据一律"重算值 vs receipt 自报值"，缺任一侧即 fail closed。

/** 训练 CLI 冻结在 `<runDir>/inputs/` 下、逐字节复制的输入文件名 */
export const V3_FROZEN_INPUT_FILES = {
  manifest: "manifest.json",
  seedPools: "seed-pools.json",
  metrics: "metrics.json",
  preflight: "preflight.json",
  comparison: "comparison.json",
} as const

/** 参照树的冻结副本命名（`inputs/ref-<id>.json`） */
export function v3FrozenRefFileOf(id: string): string {
  return `ref-${id}.json`
}

/** 一次 portfolio **重载**的结果：身份来自重新装载后的语义层，不是 checkpoint 自报值 */
export interface V3PortfolioReload {
  /** 该 portfolio 在产物里的位置标签（`r3` / `g2` / `published` / `publish:g2`） */
  readonly where: string
  /** checkpoint / summary 里写的路径（原样保留，便于对账） */
  readonly declaredPath: string
  /** 解析后的绝对路径（已确认**落在本 run 目录内**） */
  readonly resolvedPath: string
  /** 产物自报的语义哈希（Me 的 published 变体为 `ratedHash`，可能缺省） */
  readonly declaredBehaviorId: string | null
  /** 装载后重算的语义哈希（`v3BehaviorId(v3PortfolioLayersOf(...))`） */
  readonly recomputedBehaviorId: string | null
  readonly portfolioId: string | null
  readonly layerRoutes: readonly string[]
  /**
   * 本次重算**实际使用的运行配置指纹**（`"v3-behavior-id"` = V3 基线）。
   *
   * 未声明 identity 但树里带 V4 字段时，这里记的是**按字段推导**出来的那份配置的指纹——
   * 保证"报告出去的指纹"与"真正算进哈希的配置"一致，不会出现"指纹说 V3、身份却是 V4"。
   */
  readonly identityFingerprint?: string
  readonly ok: boolean
  readonly errors: readonly string[]
}

/** 从 `inputs/` 真实字节重算出的 digest（**唯一**事实来源；receipt 只作对照） */
export interface V3RecomputedDigests {
  readonly manifestSha256: string | null
  readonly seedPoolsSha256: string | null
  readonly metricSetSha256: string | null
  readonly referenceSha256: Readonly<Record<string, string>>
  /** `sha256(JSON.stringify(comparison.configs))` —— 四臂共享的 canonical 配置哈希 */
  readonly comparisonConfigsSha256: string | null
  /** comparison 注册文件（workspace root 的原件）字节 sha256；未给该路径 ⇒ null（已警告） */
  readonly comparisonRegistrationSha256: string | null
  /** `training-summary.json` 原始字节 sha256（诊断；不进判据） */
  readonly trainingSummarySha256: string | null
}

/** `training-summary.json` 里与 checkpoint 对账所需的事实（已归一） */
export interface V3TrainingSummaryFacts {
  readonly line: "single" | "me"
  readonly kind: V3CheckpointKind
  /** summary 自报的 checkpoint 行（与磁盘文件逐行对账） */
  readonly checkpoints: readonly V3CheckpointRow[]
  readonly selected: { readonly portfolio: string; readonly behaviorId: string } | null
  /** Me 臂：终局发布的 singles 变体（单线臂恒 null） */
  readonly published: { readonly portfolio: string; readonly behaviorId: string } | null
  /** Me 臂：逐代记录（`generations`）的代号；单线臂为空 */
  readonly generations: readonly number[]
  /** 经同种子发布闸拒绝、明确保留纯 General 的代次（来自共享历史审计事件） */
  readonly singlesRejectedGenerations: readonly number[]
}

/** 一臂 run 目录的完整性事实 + 判据 */
export interface V3ArmRunIntegrity {
  readonly arm: V3Arm
  readonly runDir: string
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  /** receipt-only 视图（沿用 `readV3ArmFrozenInputs` 的口径；**不**作为事实来源） */
  readonly frozenInputs: V3ArmFrozenInputs
  readonly recomputed: V3RecomputedDigests
  /** `inputs/manifest.json` 解析出的配置（`configId` 已重算） */
  readonly config: V3ConfigV1 | null
  readonly configId: string | null
  readonly rounds: number | null
  /** 该臂的 checkpoint 轴（单线 = round / Me = generation） */
  readonly kind: V3CheckpointKind
  /** `inputs/seed-pools.json` 解析并**全量校验**过（派生重算、碰撞、轮换）的池配置 */
  readonly seedPools: SeedPoolsV1 | null
  readonly comparison: V3ComparisonFreeze | null
  /** `comparison.configs` 逐个通过 `parseV3Config` 后的配置（全部成功才非 null） */
  readonly comparisonConfigs: readonly V3ConfigV1[] | null
  /** 本臂 manifest 在 `comparison.configs` 里的下标（primary 等式；找不到 ⇒ null） */
  readonly comparisonIndex: number | null
  readonly checkpoints: V3ArmCheckpoints | null
  readonly trainingSummary: V3TrainingSummaryFacts | null
  /** 逐 checkpoint / 发布变体的重载结果 */
  readonly portfolios: readonly V3PortfolioReload[]
  /**
   * 本臂重算身份时使用的**运行配置**（`null` / 缺省 = V3 基线）。
   *
   * 它必须与 `planV3Postfreeze` 的 `identityByArm` 一致，否则"按 A 配置重算的哈希"会被
   * 拿去和"按 B 配置声明的行为"对账（`identityFingerprint` 就是用来钉这一点的）。
   */
  readonly identity?: V4RunConfigV1 | null
  /** 该运行配置的指纹（缺省 `"v3-behavior-id"`；跨配置去重守卫的对账键） */
  readonly identityFingerprint?: string
}

export interface V3ArmRunIntegrityInput {
  readonly arm: V3Arm
  /** 该臂演化 run 目录（训练 CLI 的 `outDir` 落盘位置） */
  readonly runDir: string
  /**
   * 四臂共享的 comparison 注册文件（workspace root 的原件）。
   *
   * 该文件**没有**被冻结进 `inputs/`（只有它的 sha256 进了 `comparison.json`），因此只有
   * 给了这个路径才能重算 `registrationSha256`；不给就只核"四臂互相同值"并明确警告。
   */
  readonly comparisonManifestPath?: string
  readonly readBytes?: (path: string) => Promise<Buffer | null>
  /** portfolio 装载器（缺省 = 生产 `loadPortfolioWithValidation`；测试可注入） */
  readonly loadPortfolio?: (path: string) => Promise<ResolvedPortfolio>
  /**
   * `realpath` 解析器（缺省 `node:fs/promises.realpath`）。
   *
   * 用于把「manifest 在 run 内」升级成「**真实路径**在 run 内」：run 目录里放一个指向
   * run 外的符号链接/联接，字典序遍历看不出来。解析失败回落到字典序路径（文件不存在
   * 由更早的检查负责报错）。
   */
  readonly realpath?: (path: string) => Promise<string>
  /**
   * 本臂的运行配置（`null` / 缺省 = V3 基线）。
   *
   * 给了就按 `behaviorIdOf(layers, identity)` 重算行为身份：V4 臂必须给，否则重算值会退回
   * `v3BehaviorId`，与 checkpoint 自报的 V4 身份不一致（这里会直接报错，而不是静默接受）。
   */
  readonly identity?: V4RunConfigV1 | null
}

/** `inputs/comparison.json` 的 canonical 配置哈希：`sha256(JSON.stringify(configs))`（与训练 CLI 同式） */
export function v3ComparisonConfigsSha256Of(configs: readonly unknown[]): string {
  return sha256Hex(JSON.stringify(configs))
}

/**
 * 读一臂 run 目录的全部可核事实（**唯一 IO 入口**，离线可用）。
 *
 * 顺序：manifest → seed-pools → metrics → refs → comparison → preflight 自洽 →
 * training-summary → checkpoint 文件 → 逐个 portfolio 重载。
 * 任一步失败都记进 `errors`（不抛），由 `checkV3RunIntegrity` 汇总成 fail closed。
 */
export async function loadV3ArmRunIntegrity(input: V3ArmRunIntegrityInput): Promise<V3ArmRunIntegrity> {
  const arm = input.arm
  const runDir = input.runDir
  const readBytes = input.readBytes ?? defaultReadBytes
  const realpath = input.realpath ?? fsRealpath
  const loadPortfolio = input.loadPortfolio ?? (async (path: string) => (await loadPortfolioWithValidation(path)).portfolio)
  const errors: string[] = []
  const warnings: string[] = []
  const inputsDir = join(runDir, "inputs")
  const textOfBytes = async (path: string): Promise<string | null> => {
    const bytes = await readBytes(path)
    return bytes === null ? null : bytes.toString("utf-8")
  }
  const at = (label: string): string => `${arm}: ${label}`

  // ── receipt（只作对照；`readV3ArmFrozenInputs` 已核 receipt 之间的自洽）──
  const frozenInputs = await readV3ArmFrozenInputs({ arm, outDir: runDir, readText: textOfBytes })
  errors.push(...frozenInputs.errors)
  const receipt = frozenInputs.receipt

  // ── ① manifest.json：字节 digest + 规范 configId ──
  const manifestBytes = await readBytes(join(inputsDir, V3_FROZEN_INPUT_FILES.manifest))
  let config: V3ConfigV1 | null = null
  let configId: string | null = null
  const manifestSha256 = manifestBytes === null ? null : sha256BytesHex(manifestBytes)
  if (manifestBytes === null) {
    errors.push(at(`缺 ${V3_FROZEN_INPUT_FILES.manifest}（无法证明本 run 用的是哪份配置）`))
  } else {
    const parsed = parseV3Config(jsonOrNull(manifestBytes))
    if (parsed.config === null) {
      errors.push(at(`manifest.json 不是合法 v3 配置：${parsed.errors.slice(0, 3).join("; ")}`))
    } else {
      config = parsed.config
      configId = v3ConfigIdOf(config)
      if (config.arm !== arm) errors.push(at(`manifest.arm=${config.arm} 与 run 目录所属臂不一致`))
      if (receipt?.configId !== undefined && receipt.configId !== configId) {
        errors.push(at(`preflight.configId=${receipt.configId} 与 manifest 重算的 ${configId} 不一致`))
      }
      if (receipt !== null && receipt.manifestSha256 === undefined) {
        errors.push(at("preflight 缺 manifestSha256：无法核对 manifest 原始字节（训练 CLI 必须记录它）"))
      } else if (receipt?.manifestSha256 !== undefined && receipt.manifestSha256 !== manifestSha256) {
        errors.push(at(`manifestSha256 不符（receipt ${receipt.manifestSha256} / 重算 ${manifestSha256}）`))
      }
      if (!endsWithPathSuffix(runDir, config.outDir)) {
        warnings.push(
          at(`manifest.outDir=${config.outDir} 不是 run 目录 ${runDir} 的路径后缀——`
            + "仍按内容（configId/digest）判定，但目录与配置的对应关系需要人工确认"),
        )
      }
    }
  }
  const rounds = config?.rounds ?? null
  const kind: V3CheckpointKind = v3ArmPartsOf(arm).population ? "generation" : "round"

  // ── ② seed-pools.json：字节 digest + 全量池校验 ──
  const poolBytes = await readBytes(join(inputsDir, V3_FROZEN_INPUT_FILES.seedPools))
  let seedPools: SeedPoolsV1 | null = null
  const seedPoolsSha256 = poolBytes === null ? null : sha256BytesHex(poolBytes)
  if (poolBytes === null) {
    errors.push(at(`缺 ${V3_FROZEN_INPUT_FILES.seedPools}（池未冻结到 run 目录）`))
  } else {
    if (receipt !== null && receipt.poolSha256 !== seedPoolsSha256) {
      errors.push(at(`poolSha256 与 seed-pools.json 实际字节不符（receipt ${receipt.poolSha256} / 重算 ${seedPoolsSha256}）`))
    }
    try {
      seedPools = assertSeedPoolsV1(jsonOrNullThrowing(poolBytes, at("seed-pools.json")))
    } catch (e) {
      errors.push(at(`seed-pools.json 未通过全量校验：${errorMessageOf(e)}`))
    }
  }

  // ── ③ metrics.json：字节 digest + 指标集校验 ──
  const metricBytes = await readBytes(join(inputsDir, V3_FROZEN_INPUT_FILES.metrics))
  const metricSetSha256 = metricBytes === null ? null : sha256BytesHex(metricBytes)
  if (metricBytes === null) {
    errors.push(at(`缺 ${V3_FROZEN_INPUT_FILES.metrics}（指标集未冻结到 run 目录）`))
  } else {
    if (receipt !== null && receipt.metricSha256 !== metricSetSha256) {
      errors.push(at(`metricSha256 与 metrics.json 实际字节不符（receipt ${receipt.metricSha256} / 重算 ${metricSetSha256}）`))
    }
    const checked = validatePlanMetricSet(jsonOrNull(metricBytes))
    if (checked.metricSet === undefined || checked.issues.length > 0) {
      errors.push(at(`metrics.json 不是合法指标集：${checked.issues.slice(0, 3).map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`))
    } else if (config !== null) {
      const ids = new Set(checked.metricSet.metrics.map((metric) => metric.id))
      for (const id of config.metrics.metricIds) {
        if (!ids.has(id)) errors.push(at(`config.metrics.metricIds 里的 ${id} 不在冻结指标集内`))
      }
      if (config.metrics.setSha256 !== undefined && config.metrics.setSha256 !== metricSetSha256) {
        errors.push(at(`config.metrics.setSha256 与 metrics.json 实际字节不符（声明 ${config.metrics.setSha256} / 重算 ${metricSetSha256}）`))
      }
    }
  }

  // ── ④ 参照树：逐个冻结副本重算 digest + plan 身份 ──
  const referenceSha256: Record<string, string> = {}
  if (config !== null) {
    const opponents = [...config.publicOpponents, ...config.evolutionOpponents.flatMap((group) => group.opponents)]
    if (opponents.length === 0) errors.push(at("manifest 没有任何参照对手（公共/训练矩阵为空）"))
    const receiptRefs = receipt?.referenceSha256 ?? {}
    const opponentIds = [...new Set(opponents.map((opponent) => opponent.id))].sort()
    for (const id of opponentIds) {
      if (receiptRefs[id] === undefined) errors.push(at(`preflight.referenceSha256 缺参照 ${id} 的 digest`))
    }
    for (const id of Object.keys(receiptRefs).sort()) {
      if (!opponentIds.includes(id)) errors.push(at(`preflight.referenceSha256 多出参照 ${id}（manifest 里没有这个对手）`))
    }
    for (const opponent of opponents) {
      const fileName = v3FrozenRefFileOf(opponent.id)
      const bytes = await readBytes(join(inputsDir, fileName))
      if (bytes === null) {
        errors.push(at(`缺冻结参照 ${fileName}`))
        continue
      }
      const digest = sha256BytesHex(bytes)
      referenceSha256[opponent.id] = digest
      if (receiptRefs[opponent.id] !== undefined && receiptRefs[opponent.id] !== digest) {
        errors.push(at(`参照 ${opponent.id} 的字节 digest 与 receipt 不符（receipt ${receiptRefs[opponent.id]} / 重算 ${digest}）`))
      }
      const plan = jsonOrNull(bytes)
      if (plan === null) {
        errors.push(at(`参照 ${opponent.id} 的冻结副本不是合法 JSON`))
        continue
      }
      const record = plan as Record<string, unknown>
      const context = (record.context ?? {}) as Record<string, unknown>
      if (record.planId !== opponent.planId) {
        errors.push(at(`参照 ${opponent.id}: 文件 planId=${String(record.planId)} 与 manifest 声明 ${opponent.planId} 不符`))
      }
      if (computePlanId(plan as Parameters<typeof computePlanId>[0]) !== opponent.planId) {
        errors.push(at(`参照 ${opponent.id}: 内容寻址 planId 与 manifest 声明 ${opponent.planId} 不符（树被换过）`))
      }
      if (context.deckCode !== opponent.deckCode) {
        errors.push(at(`参照 ${opponent.id}: 文件 deckCode 与 manifest 声明不符`))
      }
      if (config !== null && context.gameVersion !== config.gameVersion) {
        errors.push(at(`参照 ${opponent.id}: 文件 gameVersion=${String(context.gameVersion)} 与本臂 ${config.gameVersion} 不符`))
      }
    }
  }

  // ── ⑤ comparison.json：canonical configs 哈希 + 四臂同组 + primary 等式 ──
  const comparisonBytes = await readBytes(join(inputsDir, V3_FROZEN_INPUT_FILES.comparison))
  let comparison: V3ComparisonFreeze | null = null
  let comparisonConfigs: V3ConfigV1[] | null = null
  let comparisonConfigsSha256: string | null = null
  let comparisonIndex: number | null = null
  if (comparisonBytes === null) {
    errors.push(at(`缺 ${V3_FROZEN_INPUT_FILES.comparison}（无法证明四臂属同一组比较）`))
  } else {
    const raw = jsonOrNull(comparisonBytes)
    comparison = raw === null ? null : normalizeComparisonFreeze(raw)
    if (comparison === null) {
      errors.push(at("comparison.json 形状不合法"))
    } else {
      comparisonConfigsSha256 = v3ComparisonConfigsSha256Of(comparison.configs)
      if (comparisonConfigsSha256 !== comparison.sha256) {
        errors.push(
          at(`comparison.sha256 与 canonical configs 哈希不符（自报 ${comparison.sha256.slice(0, 12)}`
            + ` / 重算 ${comparisonConfigsSha256.slice(0, 12)}）：configs 被改过或不是同一序列化`),
        )
      }
      if (comparison.configs.length !== V3_ARMS.length) {
        errors.push(at(`comparison.configs 有 ${comparison.configs.length} 条（要求恰好四臂 ${V3_ARMS.length} 条）`))
      }
      const parsed: V3ConfigV1[] = []
      for (const [index, item] of comparison.configs.entries()) {
        const result = parseV3Config(item)
        if (result.config === null) {
          errors.push(at(`comparison.configs[${index}] 不是合法 v3 配置：${result.errors.slice(0, 2).join("; ")}`))
          continue
        }
        parsed.push(result.config)
      }
      if (parsed.length === comparison.configs.length) comparisonConfigs = parsed
      if (parsed.length > 0) {
        const arms = new Set(parsed.map((entry) => entry.arm))
        const runIds = new Set(parsed.map((entry) => entry.runId))
        const outDirs = new Set(parsed.map((entry) => entry.outDir))
        if (arms.size !== parsed.length) errors.push(at("comparison.configs 的 arm 有重复"))
        if (runIds.size !== parsed.length) errors.push(at("comparison.configs 的 runId 有重复"))
        if (outDirs.size !== parsed.length) errors.push(at("comparison.configs 的 outDir 有重复"))
        for (const ruleError of v3ComparisonErrors(parsed)) {
          errors.push(at(`comparison 口径不合法：${ruleError}`))
        }
        if (config !== null) {
          if (comparison.group !== (config.comparisonGroup ?? null)) {
            errors.push(at(`comparison.group=${String(comparison.group)} 与本臂 comparisonGroup=${String(config.comparisonGroup)} 不符`))
          }
          const own = canonicalConfigTextOf(config)
          const index = parsed.findIndex((entry) => canonicalConfigTextOf(entry) === own)
          comparisonIndex = index >= 0 ? index : null
          if (index < 0) {
            errors.push(at("inputs/manifest.json 不在 comparison.configs 里：本臂的配置与冻结的对照不一致"))
          }
        }
      }
    }
  }
  let comparisonRegistrationSha256: string | null = null
  if (input.comparisonManifestPath !== undefined) {
    const bytes = await readBytes(input.comparisonManifestPath)
    if (bytes === null) {
      errors.push(at(`读不到 comparison 注册文件 ${input.comparisonManifestPath}`))
    } else {
      comparisonRegistrationSha256 = sha256BytesHex(bytes)
      if (comparison !== null && comparison.registrationSha256 !== comparisonRegistrationSha256) {
        errors.push(
          at(`comparison.registrationSha256 与注册文件实际字节不符（自报 ${comparison.registrationSha256.slice(0, 12)}`
            + ` / 重算 ${comparisonRegistrationSha256.slice(0, 12)}）`),
        )
      }
    }
  } else if (comparison !== null) {
    warnings.push(at("未提供 comparison 注册文件路径 ⇒ 无法重算 registrationSha256（四臂之间仍会互相比对该值）"))
  }

  // ── ⑥ receipt 里只能"自报"的部分：comparisonSha256 必须在场、caps 必须一致 ──
  if (receipt !== null) {
    if (receipt.comparisonSha256 === undefined) {
      errors.push(at("preflight 缺 comparisonSha256：本 run 没有登记「同一组比较」的机读凭据"))
    } else if (comparison !== null && receipt.comparisonSha256 !== comparison.sha256) {
      errors.push(at("preflight.comparisonSha256 与 comparison.sha256 不一致（receipt 不自洽）"))
    }
    if (receipt.caps !== undefined && config !== null) {
      if (stableStringify(receipt.caps) !== stableStringify(config.caps)) {
        errors.push(at("preflight.caps 与 manifest.caps 不一致（等预算口径被改过）"))
      }
    }
    if (receipt.gameCostUpperBound !== undefined) warnings.push(at("preflight 记录了 gameCostUpperBound（本模块不重算：重算需要 workspaceRoot）"))
  }

  // ── ⑦ training-summary.json：必须是完整收尾的产物 ──
  const summaryBytes = await readBytes(join(runDir, "training-summary.json"))
  const trainingSummarySha256 = summaryBytes === null ? null : sha256BytesHex(summaryBytes)
  let trainingSummary: V3TrainingSummaryFacts | null = null
  if (summaryBytes === null) {
    errors.push(at("缺 training-summary.json（训练未收尾或被截断 ⇒ 不得做 post-freeze 分析）"))
  } else if (rounds !== null) {
    trainingSummary = normalizeTrainingSummary({
      raw: jsonOrNull(summaryBytes),
      arm,
      kind,
      rounds,
      errors,
    })
  }

  // ── 受信运行配置（身份唯一来源）──
  //
  // 身份必须由**受信配置**决定：`inputs/manifest.json` 的 `runConfig`（缺省 = V3 基线）。
  // 调用方也可以显式传 `identity`（测试/受控注入），但不许与受信配置冲突——否则"按 A 配置
  // 重算、按 B 配置打分"会让 H 读数挂到错误的树上。
  const trustedIdentity: V4RunConfigV1 | null = input.identity !== undefined
    ? input.identity
    : v3ConfigRunIdentityOf(config)
  if (input.identity !== undefined && config?.runConfig !== undefined) {
    if (JSON.stringify(v4RunConfigCanonicalOf(input.identity ?? config.runConfig)) !== JSON.stringify(v4RunConfigCanonicalOf(config.runConfig))) {
      errors.push(at("identity 与 inputs/manifest.json 的 runConfig 不一致（重算身份必须与受信配置同源）"))
    }
  }

  // ── ⑧ checkpoint 文件（轴由臂决定）+ 与 summary 逐行对账 ──
  let checkpoints: V3ArmCheckpoints | null = null
  if (rounds !== null) {
    const read = await readV3ArmCheckpoints({ arm, runDir, rounds, kind, readText: textOfBytes })
    errors.push(...read.errors)
    checkpoints = read.entry
    checkTrainingSummaryAgainstFiles({
      arm,
      kind,
      caps: config?.caps ?? null,
      files: read.entry.rows,
      summary: trainingSummary,
      errors,
      warnings,
    })
  }

  // ── ⑨ 逐 portfolio 重载：路径必须落在本 run 内，哈希必须重算 ──
  const portfolios: V3PortfolioReload[] = []
  const verify = async (where: string, declaredPath: string, declaredBehaviorId: string | null): Promise<void> => {
    const reload = await reloadConfinedPortfolio({
      runDir,
      where,
      declaredPath,
      declaredBehaviorId,
      loadPortfolio,
      realpath,
      readBytes,
      identity: trustedIdentity,
    })
    portfolios.push(reload)
    for (const error of reload.errors) errors.push(at(`${where}: ${error}`))
    return
  }
  if (checkpoints !== null) {
    for (const row of checkpoints.rows) {
      const declared = kind === "generation" ? (row.ratedHash ?? null) : row.behaviorId
      await verify(`${V3_CHECKPOINT_AXIS[kind].label.slice(-1)}${row.round}`, row.portfolio, declared)
    }
  }
  if (trainingSummary?.published != null) {
    await verify("published", trainingSummary.published.portfolio, trainingSummary.published.behaviorId)
  }
  if (trainingSummary?.selected != null && checkpoints !== null) {
    const last = [...checkpoints.rows].sort((a, b) => a.round - b.round).at(-1)
    if (last !== undefined) {
      if (trainingSummary.selected.behaviorId !== last.behaviorId) {
        errors.push(at("training-summary.selected.behaviorId 与末轮 checkpoint 的 behaviorId 不一致"))
      }
      if (trainingSummary.selected.portfolio !== last.portfolio && kind === "round") {
        errors.push(at("training-summary.selected.portfolio 与末轮 checkpoint 的 portfolio 不一致"))
      }
    }
  }
  // ── ⑨b Me 的「中间发布变体」：周期末几代必须是发布版，且发布目录真的存在 ──
  if (kind === "generation" && config?.population !== undefined && checkpoints !== null && rounds !== null) {
    const period = Math.max(1, config.population.neRounds) + Math.max(0, config.population.meRounds)
    const isPeriodEnd = (generation: number): boolean => generation === rounds || (generation > 0 && generation % period === 0)
    for (const row of [...checkpoints.rows].sort((a, b) => a.round - b.round)) {
      const expected = isPeriodEnd(row.round) ? "published" : "general"
      if (row.ratedPhase === undefined) {
        errors.push(at(`g${row.round}: checkpoint 缺 ratedPhase（Me 臂必须标明评级的是起草版还是发布版）`))
      } else if (row.ratedPhase !== expected
        && !(expected === "published" && row.ratedPhase === "general" && trainingSummary?.singlesRejectedGenerations.includes(row.round))) {
        errors.push(
          at(`g${row.round}: ratedPhase=${row.ratedPhase} 与周期判据不符（该代应为 ${expected}；`
            + `period=${period}，rounds=${rounds}）`),
        )
      }
      if (expected === "published") {
        // 真实演员落盘**两个** manifest（`writePortfolioManifest`）：代际不可变的
        // `portfolio.<tag>.json`（`publishGeneralOnly` 返回它）与当前指针 `portfolio.json`。
        // 两者都接受，但**优先**认 tag 化的那份——指针会被后续代覆写，tag 版才是不可变记录。
        // `refreshSingles` 的 tag 恒为 `g<generation>s`。
        const publishDir = join(runDir, `g${row.round}`, "singles")
        const tagged = await readBytes(join(publishDir, `portfolio.g${row.round}s.json`))
        const pointer = tagged === null ? await readBytes(join(publishDir, "portfolio.json")) : null
        if (tagged === null && pointer === null) {
          errors.push(
            at(`g${row.round}: 周期末发布缺 g${row.round}/singles/portfolio.g${row.round}s.json`
              + "（或同目录 portfolio.json 指针）"),
          )
        }
      }
    }
    if (trainingSummary !== null && trainingSummary.published === null) {
      errors.push(at("Me 臂 training-summary 缺 published（终局未发布 singles 变体）"))
    }
  }

  // 臂级指纹必须等于"真正算进哈希的那份配置"的指纹：
  // - 有受信配置 ⇒ 就是它；
  // - 没有配置但树里带 V4 字段 ⇒ 重载时按字段推导，各 portfolio 必须推导出同一份，
  //   否则这条 H 读数会横跨多套语义（报错，不猜）。
  let identityFingerprint = runConfigFingerprintOf(trustedIdentity)
  if (trustedIdentity === null && portfolios.length > 0) {
    const fingerprints = [...new Set(portfolios.map((reload) => reload.identityFingerprint ?? V3_RUN_CONFIG_FINGERPRINT))]
    if (fingerprints.length > 1) {
      errors.push(
        at(`同一臂的 portfolio 推导出多套运行配置（${fingerprints.sort().join(" / ")}）：`
          + "V4 字段不一致，无法给出唯一的身份指纹（请在 manifest 里显式声明 runConfig）"),
      )
    }
    identityFingerprint = fingerprints[0]!
  }
  const ok = errors.length === 0
  return {
    arm,
    runDir,
    ok,
    errors,
    warnings,
    frozenInputs,
    recomputed: {
      manifestSha256,
      seedPoolsSha256,
      metricSetSha256,
      referenceSha256,
      comparisonConfigsSha256,
      comparisonRegistrationSha256,
      trainingSummarySha256,
    },
    config,
    configId,
    rounds,
    kind,
    seedPools,
    comparison,
    comparisonConfigs,
    comparisonIndex,
    checkpoints,
    trainingSummary,
    portfolios,
    identity: trustedIdentity,
    identityFingerprint,
  }
}

/**
 * 四臂交叉核对（纯函数）。
 *
 * 它回答的是**跨臂**问题（单臂读不出来）：四臂是不是同一组比较、是不是同一份池/指标/
 * 参照、四个 `comparison.configs` 是不是**逐字节同一个序列**、每臂 manifest 是不是真的
 * 是那四条之一、以及四臂的产物是否**全部**完整（fail closed：缺一臂即整体不 ok）。
 */
export interface V3RunIntegrityCheck {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  readonly byArm: Readonly<Record<string, V3ArmRunIntegrity>>
  /** 四臂重算的 canonical configs 哈希（不一致 ⇒ null） */
  readonly sharedComparisonSha256: string | null
  /** 四臂 comparison 注册文件 digest（不一致 ⇒ null；未提供注册文件 ⇒ 取 receipt 值） */
  readonly sharedRegistrationSha256: string | null
  readonly sharedComparisonGroup: string | null
  /** 四条配置的 configId（按 comparison 顺序；不一致 ⇒ null） */
  readonly sharedConfigIds: readonly string[] | null
  readonly sharedPoolSha256: string | null
  readonly sharedMetricSha256: string | null
  readonly referencesFingerprint: string | null
  /** 四臂共享的四个 config（内容相同才非 null） */
  readonly comparisonConfigs: readonly V3ConfigV1[] | null
  /** 从冻结副本解析出的池配置（四臂同值才非 null） */
  readonly seedPools: SeedPoolsV1 | null
}

export function checkV3RunIntegrity(
  byArm: Readonly<Record<string, V3ArmRunIntegrity>>,
): V3RunIntegrityCheck {
  const errors: string[] = []
  const warnings: string[] = []
  const arms = Object.keys(byArm).sort()
  for (const arm of arms) {
    for (const error of byArm[arm]!.errors) errors.push(error)
    for (const warning of byArm[arm]!.warnings) warnings.push(warning)
  }
  for (const arm of V3_ARMS) {
    if (!byArm[arm]) errors.push(`缺臂 ${arm}：post-freeze 完整性核对要求四臂齐全（${V3_ARMS.join(" / ")}）`)
  }
  for (const arm of arms) {
    if (!(V3_ARMS as readonly string[]).includes(arm)) errors.push(`未知臂 ${arm}（只接受 ${V3_ARMS.join(" / ")}）`)
  }

  const uniq = (values: Array<string | null>, label: string): string | null => {
    const set = new Set(values.filter((value): value is string => value !== null))
    if (set.size === 1) return [...set][0]!
    if (set.size > 1) errors.push(`四臂的 ${label} 不一致（${[...set].map((value) => value.slice(0, 12)).join(" / ")}）`)
    else errors.push(`四臂都没有可用的 ${label}`)
    return null
  }

  const sharedComparisonSha256 = uniq(arms.map((arm) => byArm[arm]!.recomputed.comparisonConfigsSha256), "canonical configs 哈希")
  // 注册文件 digest：优先用重算值，缺失时回落到 receipt 自报值（仍要求四臂同值）
  const registrationValues = arms.map((arm) => {
    const entry = byArm[arm]!
    return entry.recomputed.comparisonRegistrationSha256 ?? entry.frozenInputs.registrationSha256
  })
  const sharedRegistrationSha256 = uniq(registrationValues, "comparison registrationSha256")
  const sharedComparisonGroup = uniq(arms.map((arm) => byArm[arm]!.comparison?.group ?? null), "comparison group")
  const sharedPoolSha256 = uniq(arms.map((arm) => byArm[arm]!.recomputed.seedPoolsSha256), "poolSha256")
  const sharedMetricSha256 = uniq(arms.map((arm) => byArm[arm]!.recomputed.metricSetSha256), "metricSha256")
  const referencesFingerprint = uniq(
    arms.map((arm) => sha256Hex(stableStringify(sortedRecord(byArm[arm]!.recomputed.referenceSha256)))),
    "reference digests",
  )

  // 四个 configs 必须**逐字节同一个序列**（不是"哈希相同"就算：这里比内容）
  const configSequences = arms.map((arm) => {
    const configs = byArm[arm]!.comparisonConfigs
    return configs === null ? null : stableStringify(configs.map(v3ConfigCanonicalOf))
  })
  const comparisonSequence = uniq(configSequences, "comparison.configs 内容")
  let comparisonConfigs: readonly V3ConfigV1[] | null = null
  let sharedConfigIds: readonly string[] | null = null
  if (comparisonSequence !== null) {
    const first = arms.map((arm) => byArm[arm]!).find((entry) => entry.comparisonConfigs !== null)!
    const configs = first.comparisonConfigs!
    if (configs.length === V3_ARMS.length) {
      comparisonConfigs = configs
      sharedConfigIds = configs.map(v3ConfigIdOf)
      // 四条配置的臂集合必须刚好是四臂
      const armSet = new Set(configs.map((entry) => entry.arm))
      for (const arm of V3_ARMS) if (!armSet.has(arm)) errors.push(`comparison.configs 缺臂 ${arm}`)
      // primary 等式：每臂的 manifest 必须指向同一条 index 的配置
      const indexByArm = new Map<string, number | null>()
      for (const arm of V3_ARMS) {
        const entry = byArm[arm]
        if (entry === undefined) continue
        indexByArm.set(arm, entry.comparisonIndex)
        if (entry.comparisonIndex === null) {
          errors.push(`${arm}: manifest 不在 comparison.configs 里（primary 等式不成立）`)
          continue
        }
        const target = configs[entry.comparisonIndex]
        if (target === undefined) {
          errors.push(`${arm}: comparisonIndex=${entry.comparisonIndex} 越界`)
          continue
        }
        if (entry.config !== null && canonicalConfigTextOf(entry.config) !== canonicalConfigTextOf(target)) {
          errors.push(`${arm}: comparison.configs[${entry.comparisonIndex}] 与本臂 manifest 内容不一致`)
        }
        if (target.arm !== arm) {
          errors.push(`${arm}: comparison.configs[${entry.comparisonIndex}].arm=${target.arm} 错位`)
        }
      }
      // 四条配置的 comparison 顺序必须一致（同一 index 指向同一条），否则"同组"是假的
      const indices = [...indexByArm.values()].filter((value): value is number => value !== null)
      if (new Set(indices).size !== indices.length) errors.push("四臂在 comparison.configs 里的下标有重复（配置错位）")
    } else {
      errors.push(`comparison.configs 不是四臂（实为 ${configs.length} 条）`)
    }
  }

  // 池配置：四臂必须解析出同一份（同一 digest + 同一内容）
  const poolSequences = arms.map((arm) => {
    const pools = byArm[arm]!.seedPools
    return pools === null ? null : stableStringify(pools)
  })
  const poolSequence = uniq(poolSequences, "冻结池配置内容")
  const seedPools = poolSequence === null ? null : arms.map((arm) => byArm[arm]!).find((entry) => entry.seedPools !== null)!.seedPools

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    byArm,
    sharedComparisonSha256,
    sharedRegistrationSha256,
    sharedComparisonGroup,
    sharedConfigIds,
    sharedPoolSha256,
    sharedMetricSha256,
    referencesFingerprint,
    comparisonConfigs,
    seedPools,
  }
}

export interface LoadV3PostfreezeRunsInput {
  readonly runs: readonly { readonly arm: V3Arm; readonly runDir: string }[]
  readonly comparisonManifestPath?: string
  readonly readBytes?: (path: string) => Promise<Buffer | null>
  readonly loadPortfolio?: (path: string) => Promise<ResolvedPortfolio>
  readonly realpath?: (path: string) => Promise<string>
  /**
   * 每臂的运行配置（`null` / 缺省 = V3 基线）。V4 臂必须给，否则重算身份会退回 V3。
   */
  readonly identityByArm?: Partial<Record<V3Arm, V4RunConfigV1 | null>>
}

/**
 * 四臂一次性装载（**CLI / H 执行侧的推荐入口**）。
 *
 * 它把"读真实 run 目录"与"交叉核对"合成一步，并直接给出 `planV3Postfreeze` 需要的
 * `arms` / `checkpointsByArm` / `runIntegrityByArm` / `seedPools`：
 * - `arms[].config` 一律取**已重算 configId 的 manifest**，不接受调用方另给一份；
 * - `checkpointsByArm` 取磁盘上的 checkpoint 行（不是 summary 自报值）；
 * - `seedPools` 取 `inputs/seed-pools.json` 的冻结副本（不是 workspace 里的可变原件）。
 *
 * `integrity.ok === false` 时仍返回可诊断的部分，但**调用方不得**用它推进 H（
 * `planV3Postfreeze` 会再拒绝一次）。
 */
export async function loadV3PostfreezeRuns(input: LoadV3PostfreezeRunsInput): Promise<{
  readonly byArm: Readonly<Record<string, V3ArmRunIntegrity>>
  readonly integrity: V3RunIntegrityCheck
  readonly arms: readonly V3PostfreezeArmInput[]
  readonly checkpointsByArm: readonly V3ArmCheckpoints[]
  readonly seedPools: SeedPoolsV1 | null
  /**
   * 每臂的受信运行配置（来自各自 `inputs/manifest.json` 的 `runConfig`；缺省 = `null`）。
   *
   * 调用方应把它原样传给 `planV3Postfreeze` 的 `identityByArm`：这样"重算"与"打分"用的是
   * 同一份受信配置，`identityFingerprint` 对账才有意义。
   */
  readonly identityByArm: Readonly<Partial<Record<V3Arm, V4RunConfigV1 | null>>>
}> {
  const byArm: Record<string, V3ArmRunIntegrity> = {}
  for (const run of input.runs) {
    byArm[run.arm] = await loadV3ArmRunIntegrity({
      arm: run.arm,
      runDir: run.runDir,
      ...(input.identityByArm?.[run.arm] !== undefined ? { identity: input.identityByArm[run.arm] } : {}),
      ...(input.comparisonManifestPath !== undefined ? { comparisonManifestPath: input.comparisonManifestPath } : {}),
      ...(input.readBytes !== undefined ? { readBytes: input.readBytes } : {}),
      ...(input.loadPortfolio !== undefined ? { loadPortfolio: input.loadPortfolio } : {}),
      ...(input.realpath !== undefined ? { realpath: input.realpath } : {}),
    })
  }
  const integrity = checkV3RunIntegrity(byArm)
  const arms: V3PostfreezeArmInput[] = []
  const checkpointsByArm: V3ArmCheckpoints[] = []
  for (const arm of V3_ARMS) {
    const entry = byArm[arm]
    if (entry === undefined) continue
    if (entry.config !== null) arms.push({ arm, config: entry.config, runDir: entry.runDir })
    if (entry.checkpoints !== null) checkpointsByArm.push(entry.checkpoints)
  }
  const identityByArm: Partial<Record<V3Arm, V4RunConfigV1 | null>> = {}
  for (const arm of V3_ARMS) {
    const entry = byArm[arm]
    if (entry === undefined) continue
    identityByArm[arm] = entry.identity ?? v3ConfigRunIdentityOf(entry.config)
  }
  return { byArm, integrity, arms, checkpointsByArm, seedPools: integrity.seedPools, identityByArm }
}

// ── ①c 的辅助（非导出）───────────────────────────────────────────────────

async function defaultReadBytes(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path)
  } catch {
    return null
  }
}

function sha256BytesHex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** 配置的规范文本（比对"是否同一条配置"用；已含 models fallback 归一） */
function canonicalConfigTextOf(config: V3ConfigV1): string {
  return stableStringify(v3ConfigCanonicalOf(config))
}

function jsonOrNull(bytes: Buffer): unknown | null {
  try {
    return JSON.parse(bytes.toString("utf-8")) as unknown
  } catch {
    return null
  }
}

function jsonOrNullThrowing(bytes: Buffer, at: string): unknown {
  try {
    return JSON.parse(bytes.toString("utf-8")) as unknown
  } catch (error) {
    throw new Error(`${at} 不是合法 JSON：${errorMessageOf(error)}`)
  }
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `runDir` 是否以 `suffix`（配置里的 outDir）结尾（跨平台比较：统一 `/` 段） */
function endsWithPathSuffix(runDir: string, suffix: string): boolean {
  const run = normalize(runDir).replace(/\\/g, "/").replace(/\/+$/, "")
  const tail = normalize(suffix).replace(/\\/g, "/").replace(/\/+$/, "")
  return run === tail || run.endsWith(`/${tail}`)
}

/**
 * 解析并**约束**一个路径：必须落在 `root` 之内（字典序判定，`..`/绝对路径逃逸一律拒）。
 *
 * `declared` 可以是绝对路径（生产侧 `--out-dir` 解析出来的）或 run 相对路径；两种都允许。
 */
function resolveConfinedPath(root: string, declared: string): { resolved: string; inside: boolean } {
  const resolved = isAbsolute(declared) ? normalize(declared) : resolve(root, declared)
  const rel = relative(normalize(root), resolved)
  const inside = rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
  return { resolved, inside }
}

/** 解析失败返回空字符串；调用方拒绝装载，不能仅凭路径的写法推断实际位置。 */
async function realpathOrSelf(path: string, realpath: (path: string) => Promise<string>): Promise<string> {
  try {
    return normalize(await realpath(path))
  } catch {
    return ""
  }
}

/** 归一后的 realpath 包含判定（真实路径层面，独立于字典序判定） */
function isInsideReal(realRoot: string, realPath: string): boolean {
  const rel = relative(realRoot, realPath)
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)
}

/** 从 manifest 里取出层引用（`generalPlan` + `singles[].planRef`），容忍畸形输入 */
function layerRefsOfManifest(manifest: unknown): Array<{ route: string; ref: string }> {
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return []
  const record = manifest as Record<string, unknown>
  const refs: Array<{ route: string; ref: string }> = []
  if (typeof record.generalPlan === "string" && record.generalPlan.length > 0) {
    refs.push({ route: "general", ref: record.generalPlan })
  }
  if (Array.isArray(record.singles)) {
    record.singles.forEach((single, index) => {
      const entry = single as Record<string, unknown> | null
      const planRef = typeof entry?.planRef === "string" ? entry.planRef : undefined
      const label = typeof entry?.label === "string" ? entry.label : `singles[${index}]`
      if (planRef !== undefined && planRef.length > 0) refs.push({ route: `single:${label}`, ref: planRef })
    })
  }
  return refs
}

/**
 * 层引用逃逸检测：每层先字典序核，再 realpath 核。
 *
 * 两个都做是刻意的：字典序抓 `..`/绝对路径，realpath 抓"run 内的符号链接/联接指向 run 外"。
 */
async function escapedLayerRefs(input: {
  readonly manifestDir: string
  readonly refs: readonly { readonly route: string; readonly ref: string }[]
  readonly runDir: string
  readonly realRoot: string
  readonly realpath: (path: string) => Promise<string>
}): Promise<string[]> {
  const escaped: string[] = []
  for (const layer of input.refs) {
    const layerPath = resolve(input.manifestDir, layer.ref)
    if (!resolveConfinedPath(input.runDir, layerPath).inside) {
      escaped.push(`${layer.route} → ${layer.ref}`)
      continue
    }
    const realLayer = await realpathOrSelf(layerPath, input.realpath)
    if (!realLayer || !isInsideReal(input.realRoot, realLayer)) {
      escaped.push(`${layer.route} → ${layer.ref}（realpath 出 run）`)
    }
  }
  return escaped
}

/**
 * 装载一个 portfolio 并重算身份（**两层** confinement + 逐层文件 confinement）。
 *
 * 为什么不止核"外壳"（manifest 路径）：
 * 1. **realpath**：run 目录内可以放一个指向 run 外的符号链接/联接，字典序判定看不出；
 *    先把 run 根与 manifest 都 realpath，再比一次。
 * 2. **层文件**：`generalPlan` / `singles[].planRef` 是相对 manifest 解析的，可以被写成
 *    `../../outside.json` 或绝对路径。`loadPortfolioWithValidation` 的非 strict 模式并不
 *    禁止这种引用，所以必须自己把每一层也 realpath 后核一次——否则"manifest 在 run 内、
 *    树在 run 外"就能让事后替换被测行为（正是要防的）。
 */
async function reloadConfinedPortfolio(input: {
  readonly runDir: string
  readonly where: string
  readonly declaredPath: string
  readonly declaredBehaviorId: string | null
  readonly loadPortfolio: (path: string) => Promise<ResolvedPortfolio>
  readonly realpath: (path: string) => Promise<string>
  readonly readBytes: (path: string) => Promise<Buffer | null>
  /**
   * 本臂的受信运行配置（`null` / 缺省 = V3 基线）。
   *
   * 缺省时若树里带 V4 字段，会**按字段推导**一份（求解器关闭）再算身份：运行期按字段生效，
   * 身份就不能假装是 V3。推导出来的指纹同样写进 `identityFingerprint`。
   */
  readonly identity?: V4RunConfigV1 | null
}): Promise<V3PortfolioReload> {
  const errors: string[] = []
  const failing = (messages: readonly string[]): V3PortfolioReload => ({
    where: input.where,
    declaredPath: input.declaredPath,
    resolvedPath: resolvedPathOf(input.runDir, input.declaredPath),
    declaredBehaviorId: input.declaredBehaviorId,
    recomputedBehaviorId: null,
    portfolioId: null,
    layerRoutes: [],
    identityFingerprint: runConfigFingerprintOf(input.identity ?? null),
    ok: false,
    errors: messages,
  })
  const resolvedPathOf = (root: string, declared: string): string =>
    isAbsolute(declared) ? normalize(declared) : resolve(root, declared)

  const { resolved, inside } = resolveConfinedPath(input.runDir, input.declaredPath)
  if (!inside) {
    return failing([`portfolio 路径不在 run 目录内（${input.declaredPath} → ${resolved}）：产物不得指向 run 之外的树`])
  }
  const realRoot = await realpathOrSelf(input.runDir, input.realpath)
  const realManifest = await realpathOrSelf(resolved, input.realpath)
  if (!realRoot || !realManifest || !isInsideReal(realRoot, realManifest)) {
    return failing([
      `portfolio 经 realpath 后落在 run 目录之外（${resolved} → ${realManifest}）：符号链接不得把产物指到 run 之外`,
    ])
  }
  // **装载前**先核层引用：外部树的字节一个都不读（否则"只在事后比对"仍会先把外部计划读进内存）
  const manifestDir = dirname(resolved)
  const rawManifest = await input.readBytes(resolved)
  if (rawManifest === null) return failing(["portfolio manifest bytes are unavailable; cannot verify layer paths"])
  {
    const parsed = jsonOrNull(rawManifest)
    const rawRefs = layerRefsOfManifest(parsed)
    const escaped = await escapedLayerRefs({
      manifestDir,
      refs: rawRefs,
      runDir: input.runDir,
      realRoot,
      realpath: input.realpath,
    })
    if (escaped.length > 0) {
      return failing([
        `portfolio 的层计划文件不在 run 目录内：${escaped.join("; ")}`
          + "（manifest 可以引用 run 外的树 ⇒ 事后替换被测行为，必须拒）",
      ])
    }
  }
  let resolvedPortfolio: ResolvedPortfolio
  try {
    resolvedPortfolio = await input.loadPortfolio(resolved)
  } catch (error) {
    return failing([`portfolio 装载失败：${errorMessageOf(error)}`])
  }
  // 装载后再核一次（防御纵深：以装载器实际解析出的 manifest 为准）

  const escapedLayers = await escapedLayerRefs({
    manifestDir,
    refs: layerRefsOfManifest(resolvedPortfolio.manifest),
    runDir: input.runDir,
    realRoot,
    realpath: input.realpath,
  })
  if (escapedLayers.length > 0) {
    return failing([
      `portfolio 的层计划文件不在 run 目录内：${escapedLayers.join("; ")}`
        + "（manifest 可以引用 run 外的树 ⇒ 事后替换被测行为，必须拒）",
    ])
  }
  const layers = v3PortfolioLayersOf(resolvedPortfolio)
  const routes = layers.map((layer) => layer.route)
  // V3 只采纳 GamePlanV2（V1 的双层状态机不存在）
  for (const layer of layers) {
    const version = (layer.plan as { version?: unknown }).version
    if (version !== "GamePlanV2") {
      errors.push(`层 ${layer.route} 的 version 是 ${JSON.stringify(version ?? null)}：V3 只采纳 GamePlanV2`)
    }
  }
  // 受信配置优先；没有配置时按树里的 V4 字段推导（推导出的配置恒为求解器关闭）。
  const effectiveIdentity = input.identity ?? deriveV4RunConfigFromLayers(layers)
  const recomputedBehaviorId = behaviorIdOf(layers, effectiveIdentity)
  const identityFingerprint = runConfigFingerprintOf(effectiveIdentity)
  if (input.declaredBehaviorId !== null && input.declaredBehaviorId !== recomputedBehaviorId) {
    errors.push(
      `自报 behaviorId=${input.declaredBehaviorId.slice(0, 12)} 与重载后重算的 ${recomputedBehaviorId.slice(0, 12)} 不一致`
        + "（产物被换过，或自报值不可信）",
    )
  }
  return {
    where: input.where,
    declaredPath: input.declaredPath,
    resolvedPath: resolved,
    declaredBehaviorId: input.declaredBehaviorId,
    recomputedBehaviorId,
    portfolioId: resolvedPortfolio.portfolioId,
    layerRoutes: routes,
    identityFingerprint,
    ok: errors.length === 0,
    errors,
  }
}

/** 归一 `training-summary.json`（形状随臂不同：单线无 `published`，Me 有 `generations`/`published`） */
function normalizeTrainingSummary(input: {
  readonly raw: unknown
  readonly arm: V3Arm
  readonly kind: V3CheckpointKind
  readonly rounds: number
  readonly errors: string[]
}): V3TrainingSummaryFacts | null {
  const at = (label: string): string => `${input.arm}: ${label}`
  const axis = V3_CHECKPOINT_AXIS[input.kind]
  const record = input.raw
  if (typeof record !== "object" || record === null || Array.isArray(record)) {
    input.errors.push(at("training-summary.json 不是对象"))
    return null
  }
  const body = record as Record<string, unknown>
  const line: "single" | "me" = input.kind === "generation" ? "me" : "single"
  if (!Array.isArray(body.checkpoints)) {
    input.errors.push(at("training-summary.json 缺 checkpoints 数组"))
    return null
  }
  const rows: V3CheckpointRow[] = []
  for (const [index, item] of body.checkpoints.entries()) {
    const row = normalizeCheckpointRow(item, axis.nativeKey)
    if (row === null) {
      input.errors.push(at(`training-summary.checkpoints[${index}] 形状不合法（需要 ${axis.nativeKey}/portfolio/behaviorId/spent）`))
      continue
    }
    rows.push(row)
  }
  const readPair = (value: unknown, label: string): { portfolio: string; behaviorId: string } | null => {
    if (value === undefined) return null
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      input.errors.push(at(`${label} 不是对象`))
      return null
    }
    const entry = value as Record<string, unknown>
    const portfolio = typeof entry.portfolio === "string" ? entry.portfolio : undefined
    const behaviorId = typeof entry.behaviorId === "string" ? entry.behaviorId : undefined
    if (portfolio === undefined || behaviorId === undefined) {
      input.errors.push(at(`${label} 缺 portfolio/behaviorId`))
      return null
    }
    return { portfolio, behaviorId }
  }
  const generations: number[] = []
  const singlesRejectedGenerations = new Set<number>()
  const history = body.history
  if (typeof history === "object" && history !== null && !Array.isArray(history)) {
    const events = (history as Record<string, unknown>).events
    if (Array.isArray(events)) {
      for (const item of events) {
        const event = item as Record<string, unknown> | null
        if (event?.kind === "error" && event.code === "singles-rejected-keep-general"
          && typeof event.generation === "number" && Number.isSafeInteger(event.generation)) {
          singlesRejectedGenerations.add(event.generation)
        }
      }
    }
  }
  if (Array.isArray(body.generations)) {
    for (const [index, item] of body.generations.entries()) {
      const entry = item as Record<string, unknown> | null
      const generation = typeof entry === "object" && entry !== null ? entry.generation : undefined
      if (typeof generation !== "number" || !Number.isSafeInteger(generation)) {
        input.errors.push(at(`training-summary.generations[${index}] 缺 generation`))
        continue
      }
      generations.push(generation)
    }
  } else if (line === "me") {
    input.errors.push(at("Me 臂 training-summary 缺 generations 数组"))
  }
  return {
    line,
    kind: input.kind,
    checkpoints: rows,
    selected: readPair(body.selected, "training-summary.selected"),
    published: readPair(body.published, "training-summary.published"),
    generations,
    singlesRejectedGenerations: [...singlesRejectedGenerations].sort((a, b) => a - b),
  }
}

/** summary 自报的 checkpoint 行必须与磁盘文件、以及轮数轴完全一致（fail closed on partial） */
function checkTrainingSummaryAgainstFiles(input: {
  readonly arm: V3Arm
  readonly kind: V3CheckpointKind
  readonly caps: { readonly games: number; readonly calls: number; readonly tokens: number } | null
  readonly files: readonly V3CheckpointRow[]
  readonly summary: V3TrainingSummaryFacts | null
  readonly errors: string[]
  readonly warnings: string[]
}): void {
  const { arm, kind, files, summary, errors, warnings } = input
  const axis = V3_CHECKPOINT_AXIS[kind]
  const at = (label: string): string => `${arm}: ${label}`
  if (summary === null) return
  const byIndex = (rows: readonly V3CheckpointRow[]): Map<number, V3CheckpointRow> => {
    const map = new Map<number, V3CheckpointRow>()
    for (const row of rows) {
      if (map.has(row.round)) errors.push(at(`${axis.label}${row.round}: checkpoint 重复（磁盘/摘要里各有多条）`))
      map.set(row.round, row)
    }
    return map
  }
  const fileMap = byIndex(files)
  const summaryMap = byIndex(summary.checkpoints)
  for (const row of [...fileMap.values()].sort((a, b) => a.round - b.round)) {
    const declared = summaryMap.get(row.round)
    if (declared === undefined) {
      errors.push(at(`${axis.label}${row.round}: 磁盘有 checkpoint 但 training-summary 没记（summary 被截断）`))
      continue
    }
    const left = stableStringify(checkpointFactsOf(row))
    const right = stableStringify(checkpointFactsOf(declared))
    if (left !== right) {
      errors.push(at(`${axis.label}${row.round}: training-summary 的 checkpoint 与磁盘文件不一致`))
    }
  }
  for (const index of summaryMap.keys()) {
    if (!fileMap.has(index)) errors.push(at(`${axis.label}${index}: training-summary 记了 checkpoint 但磁盘没有对应文件`))
  }
  // 累计花费：必须单调不减，且不得越过冻结 caps
  const ordered = [...fileMap.values()].sort((a, b) => a.round - b.round)
  for (let i = 1; i < ordered.length; i++) {
    const previous = ordered[i - 1]!
    const current = ordered[i]!
    for (const key of ["games", "calls", "tokens"] as const) {
      if (current.spent[key] < previous.spent[key]) {
        errors.push(at(`${axis.label}${current.round}: 累计 ${key} 回退（${previous.spent[key]} → ${current.spent[key]}）——checkpoint 被改过`))
      }
    }
  }
  if (input.caps !== null) {
    for (const row of ordered) {
      for (const key of ["games", "calls", "tokens"] as const) {
        if (row.spent[key] > input.caps[key]) {
          errors.push(at(`${axis.label}${row.round}: 累计 ${key}=${row.spent[key]} 越过冻结 caps ${input.caps[key]}`))
        }
      }
    }
  }
  if (ordered.length === 0) warnings.push(at("磁盘上没有任何 checkpoint 文件（训练未产生产物）"))
}

function checkpointFactsOf(row: V3CheckpointRow): Record<string, unknown> {
  return {
    round: row.round,
    portfolio: row.portfolio,
    behaviorId: row.behaviorId,
    ...(row.ratedPhase !== undefined ? { ratedPhase: row.ratedPhase } : {}),
    ...(row.ratedHash !== undefined ? { ratedHash: row.ratedHash } : {}),
    spent: row.spent,
  }
}

// ── ② 纯规划/preflight（零 IO、零 H、零模型）──────────────────────────────

export interface V3PostfreezePlanInput {
  readonly arms: readonly V3PostfreezeArmInput[]
  readonly seedPools: SeedPoolsV1
  /** H 池 id（必须对应 seed-pools 的 heldout 池） */
  readonly heldoutPoolId: string
  readonly preregistration: FinalAnalysisPreregistration
  readonly visibleArtifacts: readonly string[]
  /** 预注册时点（ISO 8601）；访问不得早于它 */
  readonly preregisteredAt: string
  readonly analysisId: string
  /**
   * 四臂从各自 `<outDir>/inputs/` 读到的**冻结 receipt**（见 `readV3ArmFrozenInputs`）。
   *
   * 给了就纳入核对（四臂必须共享同一个 comparison digest、同 pool/metric digest、同
   * reference 指纹），并把这些 digest 一起烧进冻结哈希；缺省 = 调用方尚未读冻结输入，
   * 此时不臆断"可比"，但会在 `warnings` 里明说这道核对没有做。
   */
  readonly frozenInputsByArm?: Readonly<Record<string, V3ArmFrozenInputs>>
  /**
   * 四臂**真实 run 目录**的完整性事实（见 `loadV3ArmRunIntegrity` / `loadV3PostfreezeRuns`）。
   *
   * 给了就执行**字节级**核对（不是自报值之间的自洽）：manifest/池/指标/参照/注册文件的
   * digest 由重算得出、`comparison.configs` 重新算 canonical 哈希、每个 checkpoint 的
   * portfolio 重新装载并重算 `v3BehaviorId`、`training-summary` 与磁盘 checkpoint 逐行对账。
   * 任一项不过即 `ok=false`（fail closed on partial）。
   *
   * 同时把传入的 `arms[].config` / `checkpointsByArm` 与磁盘事实对齐：两者不一致视为
   * "plan 的输入不是 run 目录的副本"，同样 fail closed——否则调用方可以拿 A 的读数配
   * B 的配置。
   */
  readonly runIntegrityByArm?: Readonly<Record<string, V3ArmRunIntegrity>>
  /**
   * 每臂的**运行配置**（`null` / 缺省 = V3 基线）。
   *
   * 它只做两件事：① 与 `runIntegrityByArm[*].identityFingerprint` 对账（防止"按 A 配置
   * 重算、按 B 配置打分"）；② 给去重守卫提供"同一行为 id 是否跨配置"的判据。行为身份本身
   * 仍由 `loadV3ArmRunIntegrity` 按同一份配置重算得出。
   */
  readonly identityByArm?: Partial<Record<V3Arm, V4RunConfigV1 | null>>
}

export interface V3ArmCompleteness {
  readonly arm: V3Arm
  readonly rounds: number
  /** 已落盘轮次（升序） */
  readonly presentRounds: readonly number[]
  readonly missingRounds: readonly number[]
  readonly complete: boolean
  /** 不完整/不合法原因（完整时为空） */
  readonly reasons: readonly string[]
}

/**
 * 一条「按行为打 H」的目标：**打分身份**与**被打分的 portfolio**必须成对。
 *
 * 为什么不能从 checkpoint 直接读：Me 臂的 published checkpoint 里 `behaviorId` 是起草版
 * 身份、`portfolio` 却是发布变体。两者不成对 ⇒ H 读数会挂到错误的树上。本类型把
 * 「已被完整性核对的成对事实」显式化，`executeV3Postfreeze` 只认它。
 */
export interface V3ScoringTarget {
  readonly arm: V3Arm
  /** 归一的推进轴序号（单线 = 轮，Me = 代） */
  readonly round: number
  /** 该 portfolio 的**打分身份**（重载重算优先；不是 checkpoint 自报值） */
  readonly behaviorId: string
  /** 被打分的 portfolio manifest 路径（原样，供端口装载） */
  readonly portfolio: string
  /**
   * 该打分身份所属的运行配置指纹（缺省不写 = V3 基线）。
   *
   * 去重守卫用它判断"同一个 id 是否被两个不同配置声明过"：是则直接报错，绝不折叠去重。
   */
  readonly identityFingerprint?: string
}

export interface V3PostfreezePlan {
  readonly schema: typeof V3_POSTFREEZE_SCHEMA
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly warnings: readonly string[]
  /**
   * 规范化比较组身份哈希（组名 + 按臂固定排序的 `configId`）；缺臂 ⇒ null。
   *
   * 它**不是**可比性判据（判据只有 `v3ComparisonErrors`），只是"这四条配置属于同一组"的
   * 身份：任一臂的配置语义变了、或成员变了，它就会变，因而进冻结哈希后能钉住对照集合。
   */
  readonly sharedProjectionHash: string | null
  readonly completeness: readonly V3ArmCompleteness[]
  /** 训练是否**全部**完成（推进闸） */
  readonly allTrainingComplete: boolean
  /** 冻结哈希（覆盖全部选择输入）；不 ok ⇒ null */
  readonly freezeHash: string | null
  /** 决定冻结哈希的输入快照（诊断；不进任何判据） */
  readonly frozenInputs: Readonly<Record<string, unknown>> | null
  /** 待打 H 的**唯一行为集合**（同 `behaviorId` 去重） */
  readonly behaviorIdsToScore: readonly string[]
  /** 省下的重复 H 观测数（同行为多 checkpoint 只打一次） */
  readonly reusedBehaviorObservations: number
  /**
   * 每臂运行配置指纹（诊断/对账）。V3 基线为 `"v3-behavior-id"`。
   *
   * 它**不**替代 `behaviorId`：跨配置隔离靠身份本身（V4 身份含配置），这里只是让产物能
   * 直接读出"这条 H 读数属于哪套运行配置"。
   */
  readonly runConfigFingerprintByArm: Readonly<Record<string, string>>
  /**
   * 每个 checkpoint 的「打分身份 ↔ portfolio」成对目标（H 端口只认这份）。
   *
   * 与 `behaviorIdsToScore` 同源：后者是这里的 `behaviorId` 去重排序。执行侧必须用本字段
   * 而不是 `checkpointsByArm` 的行，否则 Me 的发布变体会被起草版身份顶替。
   */
  readonly scoringTargets: readonly V3ScoringTarget[]
}

/**
 * 纯规划：校验四臂完整性/可比性，算冻结哈希，列出待打 H 的行为集合。
 *
 * **不读 H、不跑对局、不调模型**。`ok=false` 时除诊断字段外不产出任何可推进结论。
 */
export function planV3Postfreeze(input: {
  readonly plan: V3PostfreezePlanInput
  readonly checkpointsByArm: readonly V3ArmCheckpoints[]
}): V3PostfreezePlan {
  const errors: string[] = []
  const warnings: string[] = []

  // ── 四臂齐全 ──
  const byArm = new Map<V3Arm, V3PostfreezeArmInput>()
  for (const armInput of input.plan.arms) {
    if (byArm.has(armInput.arm)) {
      errors.push(`臂 ${armInput.arm} 重复声明（每条臂只能出现一次）`)
      continue
    }
    byArm.set(armInput.arm, armInput)
  }
  for (const arm of V3_ARMS) {
    if (!byArm.has(arm)) errors.push(`缺臂 ${arm}：post-freeze 分析要求四臂齐全（${V3_ARMS.join(" / ")}）`)
  }
  for (const extra of byArm.keys()) {
    if (!(V3_ARMS as readonly string[]).includes(extra)) errors.push(`未知臂 ${extra}（只接受 ${V3_ARMS.join(" / ")}）`)
  }

  // ── 可比性：**唯一**判据是 `v3ComparisonErrors`（不在本模块另立字段清单）──
  //
  // 那个函数按**逐对**规则比较四臂，并已处理三条归一：models fallback 到 author、
  // Me 专属角色（metaInsight/crossover）只在 Me×Me 对里比、`rounds` 只在同架构对里比。
  // 在这里再抄一份"共享口径投影"会开出第二个真源：跨架构不同轮数会被误拒，单线臂
  // 没有 crossover/metaInsight 也会被误判。
  let sharedProjectionHash: string | null = null
  if (byArm.size > 0) {
    const configs = [...byArm.values()]
      .sort((a, b) => (a.arm < b.arm ? -1 : 1))
      .map((armInput) => armInput.config)
    errors.push(...v3ComparisonErrors(configs))
    const groups = new Set(configs.map((config) => config.comparisonGroup ?? null))
    if (groups.size > 1) {
      errors.push(`四臂必须同 comparisonGroup（实为 ${[...groups].map((group) => String(group)).join(" / ")}）`)
    } else if ([...groups][0] === null) {
      warnings.push("四臂都未声明 comparisonGroup：`v3ComparisonErrors` 不参与跨配置比对，分组名缺失会让跨批对照不可追溯")
    }
    // 规范化比较组身份（组名 + 按臂排序的 configId）：既随任一配置的语义变化，也随成员变化
    sharedProjectionHash = postfreezeComparisonGroupHashOf(configs)
  }

  // ── 训练完整性（推进闸）──
  const checkpointsByArmMap = new Map(input.checkpointsByArm.map((entry) => [entry.arm, entry]))
  const completeness: V3ArmCompleteness[] = []
  for (const [arm, armInput] of [...byArm.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const expected = armInput.config.rounds
    const entry = checkpointsByArmMap.get(arm)
    const reasons: string[] = []
    const rounds = entry === undefined ? [] : entry.rows.map((row) => row.round)
    const present = [...new Set(rounds)].sort((a, b) => a - b)
    const expectedRounds = Array.from({ length: expected + 1 }, (_, index) => index)
    const missing = expectedRounds.filter((round) => !present.includes(round))
    if (entry === undefined) reasons.push(`缺 ${arm} 的 checkpoint 读数（未提供该臂演化目录）`)
    if (entry !== undefined && entry.rounds !== expected) {
      reasons.push(`${arm} 的 checkpoint 声明轮数 ${entry.rounds} 与 config.rounds ${expected} 不一致`)
    }
    if (missing.length > 0) reasons.push(`${arm} 缺 checkpoint-r{${missing.join(",")}}.json（训练未完成）`)
    const duplicated = present.filter((round) => rounds.filter((value) => value === round).length > 1)
    if (duplicated.length > 0) reasons.push(`${arm} 的 checkpoint 轮次重复：{${duplicated.join(",")}}`)
    if (entry !== undefined) {
      for (const row of entry.rows) {
        if (row.spent.games < 0 || row.spent.tokens < 0) {
          reasons.push(`${arm} 第 ${row.round} 轮累计花费为负（读数损坏）`)
        }
        if (!/^[0-9a-f]{8,}$/i.test(row.behaviorId)) {
          reasons.push(`${arm} 第 ${row.round} 轮的 behaviorId 不是内容哈希（无法做同行为重用）`)
        }
      }
    }
    completeness.push({
      arm,
      rounds: expected,
      presentRounds: present,
      missingRounds: missing,
      complete: reasons.length === 0,
      reasons,
    })
    for (const reason of reasons) errors.push(reason)
  }
  const allTrainingComplete = completeness.length === V3_ARMS.length && completeness.every((entry) => entry.complete)
  if (!allTrainingComplete) {
    warnings.push("训练未全部完成 ⇒ 不得推进 post-freeze H 分析（fail closed，不做部分分析）")
  }

  // ── H 池身份 ──
  const heldoutPool = input.plan.seedPools.pools.find((pool) => pool.id === input.plan.heldoutPoolId)
  if (heldoutPool === undefined) {
    errors.push(`H 池 ${input.plan.heldoutPoolId} 不在 seed-pools 配置里`)
  } else if (heldoutPool.role !== "heldout") {
    errors.push(`池 ${input.plan.heldoutPoolId} 的角色是 ${heldoutPool.role}，不是 heldout`)
  }
  if (input.plan.visibleArtifacts.length === 0) {
    errors.push("visibleArtifacts 不能为空：H 的读取范围必须在预注册里冻结")
  }

  // ── 运行配置指纹（跨配置守卫的对账键）──
  //
  // 行为身份本身已含配置（V4 身份把求解器开关/预算烧进哈希），这里再做一层**显式对账**：
  // ① run 完整性事实是按哪份配置重算的，必须与 plan 声明的一致；② 同一个 behaviorId
  // 不允许被两份不同配置同时声明。两层都是 fail closed——绝不在"看起来同一个 id"时折叠去重。
  const runConfigFingerprintByArm: Record<string, string> = {}
  /** 每臂实际生效的运行配置（`null` = V3 基线）；求解器开启检查要用对象而不是指纹 */
  const identityByArm: Record<string, V4RunConfigV1 | null> = {}
  for (const armInput of input.plan.arms) {
    const declaredIdentity = input.plan.identityByArm?.[armInput.arm]
    const evidenceIdentity = input.plan.runIntegrityByArm?.[armInput.arm]?.identity
    const effective = declaredIdentity !== undefined ? declaredIdentity : (evidenceIdentity ?? null)
    identityByArm[armInput.arm] = effective
    runConfigFingerprintByArm[armInput.arm] = declaredIdentity !== undefined
      ? runConfigFingerprintOf(declaredIdentity)
      // 没声明时以**完整性事实的指纹**为准（它来自受信 manifest 的 runConfig 或按字段推导）
      : (input.plan.runIntegrityByArm?.[armInput.arm]?.identityFingerprint ?? V3_RUN_CONFIG_FINGERPRINT)
  }
  if (input.plan.runIntegrityByArm !== undefined) {
    for (const [arm, evidence] of Object.entries(input.plan.runIntegrityByArm)) {
      // 键来自 `Object.entries`，是 string；`identityByArm` 的键域是 `V3Arm`（同源，窄化即可）
      const declared = input.plan.identityByArm?.[arm as V3Arm]
      if (declared === undefined) continue
      const computed = evidence.identityFingerprint ?? V3_RUN_CONFIG_FINGERPRINT
      const declaredFingerprint = runConfigFingerprintOf(declared)
      if (declaredFingerprint !== computed) {
        errors.push(
          `${arm}: run 完整性事实按运行配置 ${computed} 重算，但 plan 声明的是 ${declaredFingerprint}`
            + "——重算身份与打分配置不同源（V4 臂必须给 identityByArm，否则会退回 V3 身份）",
        )
      }
    }
  }

  // 求解器开关与"实际对局"必须一致。训练侧 score/eval/train 已把 `runConfig.turnSolver`
  // 传进 `PlanBatchConfig`；但 **H 一次性分析**这条执行路径（`createV3HeldoutGamesPorts`
  // 构造的对局）还没有接线求解器，开启态的臂在这里根本打不出开启态的对局。若照常打分，
  // 就是拿"关闭态对局"冒充"开启态身份"（错分）⇒ 直接 fail closed，等 H 专用接线与授权。
  const solverOnArms = Object.entries(identityByArm)
    .filter(([, identity]) => turnSolverEnabledOf(identity))
    .map(([arm]) => arm)
    .sort()
  if (solverOnArms.length > 0) {
    errors.push(
      `臂 ${solverOnArms.join(" / ")} 的 runConfig 打开了 turnSolver，但**H 一次性分析的执行路径尚未接线求解器**`
        + "（本模块的对局端口按关闭态构造；训练侧 score/eval/train 才按 runConfig 传 turnSolver）："
        + "拒绝把开启态身份按关闭态对局打分（会错分）；H 待专用接线与授权后再开放",
    )
  }

  // ── H 打分身份 + 同行为去重 ──
  //
  // Me 臂的 published checkpoint 里 `behaviorId` 是**起草版**身份、而 `portfolio` 是发布
  // 变体。拿前者当后者去打分等于用错身份（H 读数会挂在错误的树上）。因此打分身份按可靠性
  // 依次取：① 重载后**重算**的值（完整性事实）→ ② checkpoint 记录的 `ratedHash` → ③ 拒。
  // 绝不用起草版 `behaviorId` 顶替发布版。
  const verifiedIdentityByPortfolio = new Map<string, string>()
  for (const evidence of Object.values(input.plan.runIntegrityByArm ?? {})) {
    for (const reload of evidence.portfolios) {
      if (reload.ok && reload.recomputedBehaviorId !== null) {
        verifiedIdentityByPortfolio.set(reload.declaredPath, reload.recomputedBehaviorId)
      }
    }
  }
  const scoringTargets: V3ScoringTarget[] = []
  let totalCheckpointRows = 0
  for (const entry of input.checkpointsByArm) {
    for (const row of entry.rows) {
      totalCheckpointRows += 1
      let scoringBehaviorId = row.behaviorId
      if (row.ratedPhase === "published") {
        const verified = verifiedIdentityByPortfolio.get(row.portfolio)
        if (verified !== undefined) {
          scoringBehaviorId = verified
        } else if (row.ratedHash !== undefined) {
          scoringBehaviorId = row.ratedHash
        } else {
          errors.push(
            `${entry.arm} ${V3_CHECKPOINT_AXIS[entry.kind ?? "round"].label}${row.round}: `
              + "published checkpoint 缺打分身份（portfolio 未重载、checkpoint 也没记 ratedHash）——"
              + "必须先用 loadV3PostfreezeRuns 装载完整性事实，不允许拿起草版 behaviorId 顶替发布版",
          )
          continue
        }
      }
      const identityFingerprint = runConfigFingerprintByArm[entry.arm]
      scoringTargets.push({
        arm: entry.arm,
        round: row.round,
        behaviorId: scoringBehaviorId,
        portfolio: row.portfolio,
        ...(identityFingerprint !== undefined && identityFingerprint !== V3_RUN_CONFIG_FINGERPRINT
          ? { identityFingerprint }
          : {}),
      })
    }
  }
  const behaviorIdsToScore = [...new Set(scoringTargets.map((target) => target.behaviorId))].sort()
  const reusedBehaviorObservations = totalCheckpointRows - behaviorIdsToScore.length

  // 跨配置去重守卫：同一个 behaviorId 只能对应同一份运行配置。
  // 真的出现"同 id 不同配置"，说明身份没有把配置烧进去（或调用方拿错了 id）——
  // 此时折叠去重会让两套算力共用一个 H 观测，必须报错而不是继续。
  const fingerprintById = new Map<string, string>()
  const conflictingIds = new Map<string, Set<string>>()
  for (const target of scoringTargets) {
    const fingerprint = target.identityFingerprint ?? V3_RUN_CONFIG_FINGERPRINT
    const previous = fingerprintById.get(target.behaviorId)
    if (previous === undefined) {
      fingerprintById.set(target.behaviorId, fingerprint)
      continue
    }
    if (previous !== fingerprint) {
      const set = conflictingIds.get(target.behaviorId) ?? new Set<string>([previous])
      set.add(fingerprint)
      conflictingIds.set(target.behaviorId, set)
    }
  }
  for (const [behaviorId, fingerprints] of [...conflictingIds.entries()].sort()) {
    errors.push(
      `行为身份 ${behaviorId.slice(0, 12)} 同时对应多份运行配置（${[...fingerprints].sort().join(" / ")}）：`
        + "同 id 不同配置不得折叠去重——身份必须把求解器开关/版本/预算烧进哈希",
    )
  }

  // ── 冻结输入核对（四臂 share 同一 comparison digest / pool / metric / references）──
  let frozenCheck: V3FrozenInputsCheck | null = null
  if (input.plan.frozenInputsByArm !== undefined) {
    frozenCheck = checkV3FrozenInputs(input.plan.frozenInputsByArm)
    errors.push(...frozenCheck.errors)
    warnings.push(...frozenCheck.warnings)
  } else if (input.plan.runIntegrityByArm === undefined) {
    // 给了字节级完整性事实时不再重复这条警告：那条路径把 receipt 与冻结副本都核过了
    warnings.push(
      "未提供四臂冻结 receipt（inputs/comparison.json + inputs/preflight.json）⇒"
        + " 本次 preflight 没有核对「同一组比较」的机读凭据（不臆断可比）",
    )
  }

  // ── 运行目录完整性（字节级重算；给了才做，缺省保留 receipt-only 口径）──
  let runIntegrityCheck: V3RunIntegrityCheck | null = null
  if (input.plan.runIntegrityByArm !== undefined) {
    runIntegrityCheck = checkV3RunIntegrity(input.plan.runIntegrityByArm)
    errors.push(...runIntegrityCheck.errors)
    warnings.push(...runIntegrityCheck.warnings)
    // plan 的输入必须是磁盘事实的副本：不一致即 fail closed（防止 A 的读数配 B 的配置）
    for (const [arm, armInput] of byArm.entries()) {
      const evidence = input.plan.runIntegrityByArm[arm]
      if (evidence === undefined) {
        errors.push(`缺 ${arm} 的运行目录完整性事实（runIntegrityByArm 未覆盖四臂）`)
        continue
      }
      if (evidence.config !== null && canonicalConfigTextOf(armInput.config) !== canonicalConfigTextOf(evidence.config)) {
        errors.push(`${arm}: plan 传入的 config 与 run 目录 inputs/manifest.json 不一致（不是同一份配置）`)
      }
      if (evidence.rounds !== null && armInput.config.rounds !== evidence.rounds) {
        errors.push(`${arm}: plan 传入的 config.rounds=${armInput.config.rounds} 与 manifest 的 ${evidence.rounds} 不一致`)
      }
      const declaredRows = checkpointsByArmMap.get(arm)?.rows ?? []
      const evidenceRows = evidence.checkpoints?.rows ?? []
      if (stableStringify(declaredRows.map(checkpointFactsOf)) !== stableStringify(evidenceRows.map(checkpointFactsOf))) {
        errors.push(`${arm}: plan 传入的 checkpoint 读数与 run 目录磁盘 checkpoint 不一致`)
      }
      if (evidence.checkpoints !== null && (evidence.checkpoints.kind ?? "round") !== (checkpointsByArmMap.get(arm)?.kind ?? "round")) {
        errors.push(`${arm}: checkpoint 轴不一致（run 目录是 ${evidence.checkpoints.kind ?? "round"}，plan 传入的是 ${checkpointsByArmMap.get(arm)?.kind ?? "round"}）`)
      }
    }
    // 冻结池身份：plan 用的池配置必须就是冻结副本解析出来的那份
    if (runIntegrityCheck.seedPools !== null) {
      if (stableStringify(runIntegrityCheck.seedPools) !== stableStringify(input.plan.seedPools)) {
        errors.push("plan 传入的 seedPools 与 inputs/seed-pools.json 冻结副本不一致（池被换过）")
      }
    }
  }

  const ok = errors.length === 0
  const frozenInputs = ok
    ? {
      schema: V3_POSTFREEZE_SCHEMA,
      analysisId: input.plan.analysisId,
      sharedProjectionHash,
      // 运行配置指纹只在出现 V4 臂时进冻结哈希：V3 四臂的冻结哈希必须逐字节不变
      ...(Object.values(runConfigFingerprintByArm).some((fingerprint) => fingerprint !== V3_RUN_CONFIG_FINGERPRINT)
        ? { runConfigFingerprints: runConfigFingerprintByArm }
        : {}),
      heldoutPoolId: heldoutPool?.id ?? null,
      // 冻结时点与派生版本是**池配置级**字段（`SeedPoolsV1`），不是单个池的字段
      heldoutFrozenAt: input.plan.seedPools.frozenAt,
      deriveVersion: input.plan.seedPools.deriveVersion,
      visibleArtifacts: [...input.plan.visibleArtifacts],
      // 冻结 receipt 的 digest 也进哈希：换一次冻结输入（池/指标/参照/比较组）即换分析身份
      ...(frozenCheck !== null
        ? {
          frozenReceipts: {
            comparisonSha256: frozenCheck.sharedComparisonSha256,
            comparisonGroup: frozenCheck.sharedComparisonGroup,
            poolSha256: frozenCheck.sharedPoolSha256,
            metricSha256: frozenCheck.sharedMetricSha256,
            referencesFingerprint: frozenCheck.referencesFingerprint,
          },
        }
        : {}),
      // 字节级重算出来的 digest 也进哈希：receipt 可以伪造，冻结副本的字节不行。
      // 两个来源都进哈希 ⇒ 换掉任何一侧都会换掉分析身份。
      ...(runIntegrityCheck !== null
        ? {
          runIntegrity: {
            comparisonSha256: runIntegrityCheck.sharedComparisonSha256,
            registrationSha256: runIntegrityCheck.sharedRegistrationSha256,
            comparisonGroup: runIntegrityCheck.sharedComparisonGroup,
            configIds: runIntegrityCheck.sharedConfigIds,
            poolSha256: runIntegrityCheck.sharedPoolSha256,
            metricSha256: runIntegrityCheck.sharedMetricSha256,
            referencesFingerprint: runIntegrityCheck.referencesFingerprint,
            manifestSha256ByArm: Object.fromEntries(
              Object.entries(runIntegrityCheck.byArm)
                .sort((a, b) => (a[0] < b[0] ? -1 : 1))
                .map(([arm, entry]) => [arm, entry.recomputed.manifestSha256]),
            ),
            // 冻结副本里每个 portfolio 的**重算**语义哈希（不是 checkpoint 自报值）
            ratedBehaviors: Object.fromEntries(
              Object.entries(runIntegrityCheck.byArm)
                .sort((a, b) => (a[0] < b[0] ? -1 : 1))
                .map(([arm, entry]) => [arm, entry.portfolios.map((reload) => ({
                  where: reload.where,
                  behaviorId: reload.recomputedBehaviorId,
                  portfolioId: reload.portfolioId,
                  layers: reload.layerRoutes,
                }))]),
            ),
          },
        }
        : {}),
      preregistration: {
        question: input.plan.preregistration.question,
        planIds: [...input.plan.preregistration.planIds],
        models: [...input.plan.preregistration.models],
        analysis: input.plan.preregistration.analysis,
        decisionRule: input.plan.preregistration.decisionRule,
      },
      // 选择身份与累计花费一起进哈希：任何一个 checkpoint 换了树或多跑了局，
      // 冻结哈希即变，旧产物不得被复用/覆盖。
      arms: [...byArm.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([arm, armInput]) => ({
          arm,
          runId: armInput.config.runId,
          rounds: armInput.config.rounds,
          behaviorIds: (checkpointsByArmMap.get(arm)?.rows ?? [])
            .slice()
            .sort((a, b) => a.round - b.round)
            .map((row) => ({ round: row.round, behaviorId: row.behaviorId, spent: row.spent })),
        })),
    }
    : null

  return {
    schema: V3_POSTFREEZE_SCHEMA,
    ok,
    errors,
    warnings,
    sharedProjectionHash,
    completeness,
    allTrainingComplete,
    freezeHash: frozenInputs === null ? null : sha256Hex(stableStringify(frozenInputs)),
    frozenInputs,
    behaviorIdsToScore,
    reusedBehaviorObservations,
    runConfigFingerprintByArm,
    scoringTargets,
  }
}

// ── ②b H 归属认领（跨 analysis-dir 的一次性闸）────────────────────────────

export const V3_H_CLAIM_SCHEMA = "v3-heldout-claim/1" as const

/** H 认领错误（已认领 / 归属他人） */
export class V3HeldoutClaimError extends Error {
  constructor(message: string) {
    super(`[v3-postfreeze] ${message}`)
    this.name = "V3HeldoutClaimError"
  }
}

/** 认领文件的持久化内容（写一次，永不改写） */
export interface V3HeldoutClaimFile {
  readonly schema: typeof V3_H_CLAIM_SCHEMA
  /** 冻结四臂 experiment 的 H 归属指纹（identity 的 sha256） */
  readonly key: string
  /** 认领指纹的原文（便于人工核对是哪一个 H/prereg 组合） */
  readonly identity: Readonly<Record<string, unknown>>
  /** 认领时点（ISO 8601；只作审计，不参与判据） */
  readonly claimedAt: string
}

/**
 * H 归属身份：**只**由「哪个封存池 + 哪份预注册」决定。
 *
 * 刻意**不含** `analysisId` 与 `analysisDir`——那两个是调用方随手可改的标签/路径。
 * 一旦把它们并进指纹，换一个 `--analysis-dir`（或换一个 analysis-id）就能对**同一个已
 * 消费的 H** 重新认领，等于绕过一次性纪律。因此指纹只取：
 * - H 池的不可变身份：`id` / `deriveVersion` / `frozenAt` / `rawSeeds`（seed 集合变了就是另一个 H）；
 * - 预注册内容：`question` / `planIds` / `models` / `analysis` / `decisionRule`（判据变了就是另一次分析）。
 *
 * 四臂同属一个 experiment ⇒ 共享**同一**指纹（四臂的池与预注册在 preflight 里已核为同值）。
 */
export function heldoutClaimIdentityOf(input: {
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
  readonly preregistration: FinalAnalysisPreregistration
}): { key: string; identity: Record<string, unknown> } {
  const pool = input.seedPools.pools.find((entry) => entry.id === input.heldoutPoolId)
  const identity: Record<string, unknown> = {
    schema: V3_H_CLAIM_SCHEMA,
    heldoutPoolId: input.heldoutPoolId,
    deriveVersion: input.seedPools.deriveVersion,
    frozenAt: input.seedPools.frozenAt,
    rawSeeds: [...(pool?.rawSeeds ?? [])].sort((a, b) => a - b),
    preregistration: {
      question: input.preregistration.question,
      planIds: [...input.preregistration.planIds],
      models: [...input.preregistration.models],
      analysis: input.preregistration.analysis,
      decisionRule: input.preregistration.decisionRule,
    },
  }
  return { key: sha256Hex(stableStringify(identity)), identity }
}

/** 认领结果：`path` 是本次写入的 claim 文件（供审计列印） */
export interface V3HeldoutClaim {
  readonly key: string
  readonly path: string
  readonly claimedAt: string
}

/**
 * 认领一个 H 归属（**跨 analysis-dir、跨进程、跨失败**的一次性闸）。
 *
 * 语义（这三条合起来才是"不可复用"）：
 * 1. **同一 H + 同一预注册 = 同一个 key**，而 claim 文件名就是 `<key>.json` ⇒ 换
 *    `--analysis-dir` / 换 `--analysis-id` **不会**得到新 key，仍然撞同一个文件；
 * 2. 写入用 `wx`（独占创建）：第一个进程成功，其余全部 `EEXIST` ⇒ **并发也只有一个赢家**；
 * 3. `EEXIST` 一律**抛错**，无论内容是否与本次相同——**失败/中断后也不允许另起一次消耗**
 *    （要重跑必须换新 H 或新预注册，那会自然得到不同 key）。这一条是刻意的：允许"同一 key
 *    重跑"等于允许在已经看过 H 结果之后再跑一遍，一次性纪律就没了。
 *
 * `claimsRoot` 由调用方给（CLI 的 `--claims-dir`）：它必须是 experiment 级别的共享目录，
 * **不能**是各次分析的独立产物目录。
 */
export async function claimHeldoutOnce(input: {
  readonly claimsRoot: string
  readonly seedPools: SeedPoolsV1
  readonly heldoutPoolId: string
  readonly preregistration: FinalAnalysisPreregistration
  readonly claimedAt: string
}): Promise<V3HeldoutClaim> {
  const { key, identity } = heldoutClaimIdentityOf(input)
  await mkdir(input.claimsRoot, { recursive: true })
  const path = join(input.claimsRoot, `${key}.json`)
  const payload: V3HeldoutClaimFile = {
    schema: V3_H_CLAIM_SCHEMA,
    key,
    identity,
    claimedAt: input.claimedAt,
  }
  try {
    await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, { flag: "wx" })
  } catch (e) {
    const code = (e as { code?: string }).code
    if (code === "EEXIST") {
      // 已有认领：读出它的 key 以便把冲突说清楚（内容不参与放行判据）
      let existingKey: string | null = null
      try {
        const raw = await readFile(path, "utf-8")
        const parsed = JSON.parse(raw) as { key?: unknown }
        existingKey = typeof parsed.key === "string" ? parsed.key : null
      } catch {
        existingKey = null
      }
      throw new V3HeldoutClaimError(
        `这个 H 归属已被认领（claim=${existingKey === null ? key.slice(0, 12) : existingKey.slice(0, 12)}，`
          + `文件 ${path}）：同一 H + 同一预注册只能分析一次。`
          + "换新的 --analysis-dir **不算**新的 H 归属；要重跑必须换新封存池或新预注册。",
      )
    }
    throw new V3HeldoutClaimError(
      `无法写入 H 认领文件 ${path}：${e instanceof Error ? e.message : String(e)}`,
    )
  }
  return { key, path, claimedAt: input.claimedAt }
}

// ── ③ 双轴轨迹（纯）─────────────────────────────────────────────────────

/** H 上的成绩读数（一次观测；`games` = 该行为在 H 上实际打的局数） */
export interface V3HeldoutScore {
  readonly behaviorId: string
  readonly games: number
  readonly wins: number
  readonly losses: number
  readonly draws: number
  /** 该次 H 观测消耗的 calls / tokens（分析预算口径） */
  readonly calls: number
  readonly tokens: number
}

/** 轨迹的一行：一个 (臂, 轮) 的累计光学读数 + H 成绩 */
export interface V3TrajectoryRow {
  readonly arm: V3Arm
  readonly round: number
  readonly behaviorId: string
  /** 横轴 1：累计对局（该 checkpoint 的 `spent.games`） */
  readonly cumulativeGames: number
  /** 横轴 2：累计 tokens（该 checkpoint 的 `spent.tokens`） */
  readonly cumulativeTokens: number
  /** 累计 calls（诊断） */
  readonly cumulativeCalls: number
  /** H 成绩（同 behaviorId 复用同一份观测） */
  readonly heldout: {
    readonly games: number
    readonly wins: number
    readonly losses: number
    readonly draws: number
    /** 胜率 = wins / (wins + losses)；无决胜局 ⇒ null（不补 0） */
    readonly winRate: number | null
  }
  /** 该行为是否复用了他处的 H 观测（同 behaviorId 只打一次 H） */
  readonly reusedHeldoutObservation: boolean
}

export interface V3Trajectory {
  readonly schema: typeof V3_POSTFREEZE_TRAJECTORY_SCHEMA
  readonly freezeHash: string
  /** 横轴口径声明（绘图侧按此解释两列，不自行假设） */
  readonly axes: { readonly x1: "cumulativeGames"; readonly x2: "cumulativeTokens" }
  readonly rows: readonly V3TrajectoryRow[]
  /** 每个行为**只出现一次**的 H 观测（去重后），便于核对预算没被重复花 */
  readonly uniqueHeldoutObservations: readonly V3HeldoutScore[]
  readonly notes: readonly string[]
}

/**
 * 由 checkpoint + H 成绩构造双轴轨迹（纯函数）。
 *
 * 纪律：
 * - 每个 `(臂, 轮)` 一行，横轴取该 checkpoint 的**累计**花费——不同臂的第 k 轮可以落在
 *   不同横轴位置，这正是等预算对照要看的形状；**不做**归一化。
 * - 同 `behaviorId` 的多个 checkpoint 共享**同一份** H 观测并在行上标 `reusedHeldoutObservation`，
 *   避免同一行为被重复观测而虚增样本量。
 * - 缺该行为的 H 成绩 ⇒ 该行 `heldout` 全 0 且 `winRate=null`？**不**：缺成绩是错误输入，
 *   由调用方保证 `heldoutByBehaviorId` 覆盖全部待打行为（`executeV3Postfreeze` 会校验）。
 *   本函数对缺失行为抛错，绝不写 0 冒充读数。
 */
export function buildV3Trajectory(input: {
  readonly freezeHash: string
  readonly checkpointsByArm: readonly V3ArmCheckpoints[]
  readonly heldoutByBehaviorId: ReadonlyMap<string, V3HeldoutScore>
  /**
   * 打分身份解析器（缺省 = checkpoint 自报的 `behaviorId`）。
   *
   * Me 臂的 published 行必须用**发布变体**的重算身份；执行侧传入由
   * `plan.scoringTargets` 解出的映射，避免"发布版 portfolio 配起草版身份"。
   */
  readonly scoringBehaviorIdOf?: (arm: V3Arm, row: V3CheckpointRow) => string
}): V3Trajectory {
  const rows: V3TrajectoryRow[] = []
  const notes: string[] = []
  const missing: string[] = []
  const seenBehaviors = new Set<string>()
  for (const entry of [...input.checkpointsByArm].sort((a, b) => (a.arm < b.arm ? -1 : 1))) {
    const sorted = [...entry.rows].sort((a, b) => a.round - b.round)
    for (const row of sorted) {
      const scoringBehaviorId = input.scoringBehaviorIdOf?.(entry.arm, row) ?? row.behaviorId
      const score = input.heldoutByBehaviorId.get(scoringBehaviorId)
      if (score === undefined) {
        missing.push(`${entry.arm} r${row.round} (${scoringBehaviorId.slice(0, 12)})`)
        continue
      }
      const reused = seenBehaviors.has(scoringBehaviorId)
      seenBehaviors.add(scoringBehaviorId)
      const decisive = score.wins + score.losses
      rows.push({
        arm: entry.arm,
        round: row.round,
        behaviorId: scoringBehaviorId,
        cumulativeGames: row.spent.games,
        cumulativeTokens: row.spent.tokens,
        cumulativeCalls: row.spent.calls,
        heldout: {
          games: score.games,
          wins: score.wins,
          losses: score.losses,
          draws: score.draws,
          winRate: decisive > 0 ? score.wins / decisive : null,
        },
        reusedHeldoutObservation: reused,
      })
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `轨迹缺 H 成绩（不得用 0 冒充）：${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` …(+${missing.length - 8})` : ""}`,
    )
  }
  const unique = [...seenBehaviors].sort().map((behaviorId) => input.heldoutByBehaviorId.get(behaviorId)!)
  const duplicates = rows.length - unique.length
  if (duplicates > 0) {
    notes.push(`${duplicates} 个 checkpoint 与先前行为同形（behaviorId 相同）⇒ 复用同一份 H 观测，未重复消耗 H 预算`)
  }
  return {
    schema: V3_POSTFREEZE_TRAJECTORY_SCHEMA,
    freezeHash: input.freezeHash,
    axes: { x1: "cumulativeGames", x2: "cumulativeTokens" },
    rows,
    uniqueHeldoutObservations: unique,
    notes,
  }
}

// ── ④ 一次性 H 执行（`--execute` 才走到这里）──────────────────────────────

/**
 * H 对局/花费端口（**注入式**；测试用 fake）。
 *
 * 刻意只给"按行为打分"这一个能力：端口拿不到计划、拿不到选树钩子、拿不到其他臂的
 * 读数 ⇒ 结构上就不可能让 H 读数回流到选择。
 */
export interface V3PostfreezePorts {
  /**
   * 在 H 池上给**一个行为**打分。
   *
   * 契约：只读 H 池（`poolId` 必须是 heldout）、按 `seed` 全量打；返回实际局数与胜负平
   * 以及本次消耗的 calls/tokens。实现方不得写回任何训练产物。
   */
  scoreBehavior(input: {
    readonly behaviorId: string
    readonly portfolio: string
    readonly heldoutPoolId: string
    readonly rawSeeds: readonly number[]
  }): Promise<V3HeldoutScore>
}

export interface ExecuteV3PostfreezeInput {
  readonly plan: V3PostfreezePlan
  readonly checkpointsByArm: readonly V3ArmCheckpoints[]
  readonly seedPools: SeedPoolsV1
  /** 已存在的 final-analysis 记录（一次性闸）；缺省时由本函数按预注册创建 */
  readonly record?: FinalAnalysisRecordV1
  readonly preregistration: FinalAnalysisPreregistration
  readonly visibleArtifacts: readonly string[]
  readonly preregisteredAt: string
  readonly analysisId: string
  readonly heldoutPoolId: string
  /** **独立**分析产物目录（不得与任何臂的 outDir 重叠） */
  readonly analysisDir: string
  /** 访问时点（ISO 8601；不得早于预注册） */
  readonly accessedAt: string
  readonly ports: V3PostfreezePorts
  /** 已占用的目录（用于拒绝与臂产物重叠）；缺省取各臂 config.outDir */
  readonly reservedDirs?: readonly string[]
  /**
   * H 归属认领目录（**experiment 级共享**，必须与 `analysisDir` 分离）。
   *
   * 给了就在这里做跨 `analysis-dir` 的一次性认领（见 `claimHeldoutOnce`）：同一个 H + 同一份
   * 预注册只能被认领一次，换 analysis-dir / 换 analysis-id 都不会得到新的认领指纹。
   * **缺省会拒绝执行**——没有共享认领目录就无法阻止"换个目录再读一次同一个已消费 H"。
   */
  readonly claimsDir?: string
}

export interface ExecuteV3PostfreezeResult {
  readonly ok: boolean
  readonly errors: readonly string[]
  readonly freezeHash: string | null
  readonly record: FinalAnalysisRecordV1 | null
  readonly trajectory: V3Trajectory | null
  readonly recordPath: string | null
  readonly trajectoryPath: string | null
}

/**
 * 执行一次性 post-freeze H 分析。
 *
 * 顺序（每一步 fail-fast，任一步失败都不留下可误用的产物）：
 * 1. **preflight 必须 ok**（= 四臂齐全 + 口径可比 + 训练全部完成）；
 * 2. 分析目录**独立**：不得与任何臂的 `outDir` 重叠（含前缀关系）；
 * 3. 目录**独占预留**（`reserveV3Output` 非递归 mkdir ⇒ 已存在即抛，杜绝重复/部分运行覆盖）；
 * 4. 一次性闸：`finalAnalysisSeedsOf` 校验记录、拒绝已 consumed、追加 access；
 * 5. 逐行为打 H（同 `behaviorId` 只打一次并复用）；
 * 6. 写 `final-analysis` 记录与轨迹产物（`wx` 独占写）。
 *
 * **H 读数不回流**：本函数返回后没有任何回调/写回路径能改计划、选树或调参；记录的
 * `consumed` 由**调用方**在用完结论后显式记录（`recordHeldoutBasedDecision`），本模块
 * 只负责"读一次、留痕、出读数"。
 */
export async function executeV3Postfreeze(input: ExecuteV3PostfreezeInput): Promise<ExecuteV3PostfreezeResult> {
  const errors: string[] = []
  if (!input.plan.ok || input.plan.freezeHash === null) {
    return {
      ok: false,
      errors: [...input.plan.errors, "preflight 未通过 ⇒ 不得读取 H（fail closed）"],
      freezeHash: null,
      record: null,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }
  // 独立分析目录：与任何臂产物目录不得重叠（含互为前缀）
  const reserved = new Set((input.reservedDirs ?? input.checkpointsByArm.map((entry) => entry.runDir)).map(normalizePath))
  const analysisDir = normalizePath(input.analysisDir)
  for (const dir of reserved) {
    if (analysisDir === dir || analysisDir.startsWith(`${dir}/`) || dir.startsWith(`${analysisDir}/`)) {
      errors.push(`分析目录 ${input.analysisDir} 与既有产物目录 ${dir} 重叠：post-freeze 分析必须是独立目录`)
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, freezeHash: null, record: null, trajectory: null, recordPath: null, trajectoryPath: null }
  }

  // ── H 归属认领（跨 analysis-dir 的一次性闸；必须先于任何 H 读取）──
  // 没有共享认领目录就拒绝执行：否则"换个 --analysis-dir 再读同一个已消费 H"无法阻止。
  if (input.claimsDir === undefined) {
    return {
      ok: false,
      errors: [
        "缺 claimsDir：post-freeze 必须在 experiment 级共享目录上认领 H 归属"
          + "（换 analysis-dir 不得成为重读同一 H 的手段）；请给 --claims-dir",
      ],
      freezeHash: input.plan.freezeHash,
      record: null,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }
  let claim: V3HeldoutClaim
  try {
    claim = await claimHeldoutOnce({
      claimsRoot: input.claimsDir,
      seedPools: input.seedPools,
      heldoutPoolId: input.heldoutPoolId,
      preregistration: input.preregistration,
      claimedAt: input.accessedAt,
    })
  } catch (e) {
    return {
      ok: false,
      errors: [e instanceof Error ? e.message : String(e)],
      freezeHash: input.plan.freezeHash,
      record: null,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }
  void claim

  // 独占预留（已存在 ⇒ 拒；防止重复运行或部分运行覆盖）。
  // **不**让裸 EEXIST 冒出去：CLI 需要一条可读的 fail-closed 原因，而不是未捕获异常，
  // 而且此刻一个 H 都还没读。
  try {
    await reserveV3Output(input.analysisDir, "directory")
  } catch (e) {
    const code = (e as { code?: string }).code
    return {
      ok: false,
      errors: [
        code === "EEXIST"
          ? `分析目录 ${input.analysisDir} 已存在：post-freeze 分析是一次性的，`
            + "同一目录不得重跑或部分覆盖（要重跑请换新的 analysis-dir）"
          : `无法独占预留分析目录 ${input.analysisDir}：${e instanceof Error ? e.message : String(e)}`,
      ],
      freezeHash: input.plan.freezeHash,
      record: null,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }
  await mkdir(join(input.analysisDir, "heldout"), { recursive: true })

  // 一次性闸：唯一 H 读取入口（内部校验记录、拒绝 consumed、追加 access）
  const record = input.record ?? createFinalAnalysisRecord({
    analysisId: input.analysisId,
    heldoutPoolId: input.heldoutPoolId,
    deriveVersion: input.plan.frozenInputs?.deriveVersion as number,
    heldoutFrozenAt: String(input.plan.frozenInputs?.heldoutFrozenAt ?? ""),
    preregisteredAt: input.preregisteredAt,
    preregistered: input.preregistration,
    visibleArtifacts: input.visibleArtifacts,
  })
  let access
  try {
    access = finalAnalysisSeedsOf(input.seedPools, record, {
      at: input.accessedAt,
      artifacts: [...input.visibleArtifacts],
    })
  } catch (e) {
    return {
      ok: false,
      errors: [e instanceof Error ? e.message : String(e)],
      freezeHash: input.plan.freezeHash,
      record: null,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }
  // `finalAnalysisSeedsOf` 已经校验记录、拒绝 consumed 并**追加了一条 access**
  // ⇒ 这里直接采用它返回的记录，不要再用 `recordFinalAnalysisAccess` 追加一次
  // （那会让一次读取留两条 access 痕迹，事后无法诚实地数"H 被读了几次"）。
  const updatedRecord: FinalAnalysisRecordV1 = access.record

  // 逐行为打分（同 behaviorId 只打一次）。目标一律取自 `plan.scoringTargets`：
  // Me 的发布变体必须配**它自己**的重算身份，不能拿 checkpoint 里的起草版 behaviorId 顶替。
  const targetByKey = new Map<string, V3ScoringTarget>()
  const portfolioByBehavior = new Map<string, string>()
  for (const target of input.plan.scoringTargets) {
    targetByKey.set(`${target.arm}:${target.round}`, target)
    if (!portfolioByBehavior.has(target.behaviorId)) {
      portfolioByBehavior.set(target.behaviorId, target.portfolio)
    }
  }
  const heldoutByBehaviorId = new Map<string, V3HeldoutScore>()
  for (const behaviorId of input.plan.behaviorIdsToScore) {
    const portfolio = portfolioByBehavior.get(behaviorId)
    if (portfolio === undefined) {
      errors.push(`行为 ${behaviorId.slice(0, 12)} 缺 portfolio 路径（checkpoint 读数不完整）`)
      continue
    }
    const score = await input.ports.scoreBehavior({
      behaviorId,
      portfolio,
      heldoutPoolId: access.pool.id,
      rawSeeds: [...access.pool.rawSeeds],
    })
    if (score.behaviorId !== behaviorId) {
      errors.push(`端口返回的 behaviorId ${score.behaviorId.slice(0, 12)} 与请求的 ${behaviorId.slice(0, 12)} 不一致`)
      continue
    }
    heldoutByBehaviorId.set(behaviorId, score)
  }
  if (errors.length > 0) {
    return {
      ok: false,
      errors,
      freezeHash: input.plan.freezeHash,
      record: updatedRecord,
      trajectory: null,
      recordPath: null,
      trajectoryPath: null,
    }
  }

  const trajectory = buildV3Trajectory({
    freezeHash: input.plan.freezeHash,
    checkpointsByArm: input.checkpointsByArm,
    heldoutByBehaviorId,
    // 行上的身份与打分时用的身份必须同源（Me 的发布变体尤其不能混）
    scoringBehaviorIdOf: (arm, row) => targetByKey.get(`${arm}:${row.round}`)?.behaviorId ?? row.behaviorId,
  })

  const recordPath = join(input.analysisDir, "final-analysis.json")
  const trajectoryPath = join(input.analysisDir, "postfreeze-trajectory.json")
  writeFinalAnalysisRecord(recordPath, updatedRecord)
  // `wx`：独占创建。轨迹同一 freezeHash 只允许写一次（重复运行会命中上面的目录预留而更早失败，
  // 这里再兜一层，保证"同一冻结哈希只有一份可采纳轨迹"）。
  await writeFile(trajectoryPath, `${JSON.stringify(trajectory, null, 2)}\n`, { flag: "wx" })
  return {
    ok: true,
    errors: [],
    freezeHash: input.plan.freezeHash,
    record: updatedRecord,
    trajectory,
    recordPath,
    trajectoryPath,
  }
}

// ── ⑤ checkpoint 读取（唯一 IO；离线可用）─────────────────────────────────

/**
 * 从一臂的演化目录读 `checkpoint-{r|g}<N>.json`（`v3-cycle.ts` / `v3-population-cycle.ts` 的落盘形状）。
 *
 * 只读、不写、不改训练产物；缺文件即**不**补——由 `planV3Postfreeze` 记成"缺轮"
 * 并 fail closed。形状不符的条目进 `reasons` 而不是被静默跳过。
 *
 * `kind` 决定文件名与原生字段（单线臂 `r`/`round`，Me 臂 `g`/`generation`）。两者**不可
 * 互换**：文件名与字段名互为凭据，只认一个就等于允许"把 Me 的 g 当单线的 r 读"。
 */
export async function readV3ArmCheckpoints(input: {
  readonly arm: V3Arm
  readonly runDir: string
  readonly rounds: number
  readonly kind?: V3CheckpointKind
  readonly readText?: (path: string) => Promise<string | null>
}): Promise<{ entry: V3ArmCheckpoints; errors: string[] }> {
  const readText = input.readText ?? defaultReadText
  const kind: V3CheckpointKind = input.kind ?? "round"
  const axis = V3_CHECKPOINT_AXIS[kind]
  const errors: string[] = []
  const rows: V3CheckpointRow[] = []
  for (let round = 0; round <= input.rounds; round++) {
    const path = join(input.runDir, axis.fileOf(round))
    const raw = await readText(path)
    if (raw === null) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw) as unknown
    } catch {
      errors.push(`${input.arm} ${axis.label}${round}: checkpoint JSON 解析失败`)
      continue
    }
    const row = normalizeCheckpointRow(parsed, axis.nativeKey)
    if (row === null) {
      errors.push(
        `${input.arm} ${axis.label}${round}: checkpoint 形状不合法`
          + `（需要 ${axis.nativeKey}/portfolio/behaviorId/spent）`,
      )
      continue
    }
    if (row.round !== round) {
      errors.push(`${input.arm} ${axis.label}${round}: checkpoint 内 ${axis.nativeKey}=${row.round} 与文件名不符`)
      continue
    }
    rows.push(row)
  }
  return { entry: { arm: input.arm, runDir: input.runDir, rounds: input.rounds, kind, rows }, errors }
}

function normalizeCheckpointRow(raw: unknown, nativeKey: "round" | "generation"): V3CheckpointRow | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const spent = record.spent
  const index = record[nativeKey]
  if (typeof index !== "number" || !Number.isSafeInteger(index)) return null
  // 单线臂写 `portfolio`；Me 臂写 `ratedPortfolio`（被评级的那份，可能是发布变体）
  const portfolio = nativeKey === "round" ? record.portfolio : record.ratedPortfolio
  if (typeof portfolio !== "string" || portfolio.length === 0) return null
  if (typeof record.behaviorId !== "string" || record.behaviorId.length === 0) return null
  if (typeof spent !== "object" || spent === null || Array.isArray(spent)) return null
  const usage = spent as Record<string, unknown>
  const games = usage.games
  const calls = usage.calls
  const tokens = usage.tokens
  if (typeof games !== "number" || !Number.isFinite(games) || games < 0) return null
  if (typeof calls !== "number" || !Number.isFinite(calls) || calls < 0) return null
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return null
  let ratedPhase: V3CheckpointRow["ratedPhase"]
  if (nativeKey === "generation") {
    const phase = record.ratedPhase
    if (phase !== "general" && phase !== "published") return null
    ratedPhase = phase
  }
  const ratedHash = record.ratedHash
  if (ratedHash !== undefined && (typeof ratedHash !== "string" || ratedHash.length === 0)) return null
  const ratedPath = record.ratedPath
  if (ratedPath !== undefined && (typeof ratedPath !== "string" || ratedPath.length === 0)) return null
  return {
    round: index,
    portfolio,
    behaviorId: record.behaviorId,
    ...(ratedPhase !== undefined ? { ratedPhase } : {}),
    ...(ratedHash !== undefined ? { ratedHash } : {}),
    ...(ratedPath !== undefined ? { ratedPath } : {}),
    spent: { games, calls, tokens },
  }
}

async function defaultReadText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf-8")
  } catch {
    return null
  }
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex")
}
