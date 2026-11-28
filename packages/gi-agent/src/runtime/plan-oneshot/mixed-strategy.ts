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
 * mixed-strategy — B7-b **对手混合策略表达、可复现随机化、归因与元博弈评估接口**。
 *
 * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
 * （「环境随机显式分岔与精确期望，对手混合归种群元博弈」一节）。
 *
 * ## 与 B7-a（chance-node.ts）的分界：两条随机源**不许混用**
 *
 * | | 随机源 | 在哪 | 概率从哪来 |
 * |---|---|---|---|
 * | B7-a `chance` | **环境**（骰面 / 抽牌 / 回合首位玩家） | 计划内容内部，进 planId | 引擎精确模型（闭式/组合） |
 * | 本模块 | **对手选择**（哪套对手计划上场） | 种群/元博弈层，**不进任何单计划的 planId** | 混合策略的显式权重 |
 *
 * 铁律：本模块**不消费、不影响**引擎的骰面/抽牌随机流——它是纯函数，只依赖
 * `(strategyId, seedBase, rawSeed, gameIndex)` 的哈希派生，不 import 引擎 RNG、不读 GameState、
 * 不用 `Math.random`。因此「同一 seedBase 下骰面完全一致，仅对手臂不同」是可复现的实验条件。
 *
 * ## 可复现随机化
 *
 * `deriveMixedDraw` 用**域分离**哈希 `sha256("gi-agent/mixed-strategy/v1|<strategyId>|<seedBase>|<rawSeed>|<gameIndex>")`
 * 取前 8 字节归一化成 `u ∈ [0,1)`，再按 `arms` 的**规范顺序**（按 planId 升序）走累积权重。
 * 同一输入逐字节相同 ⇒ 对局可重放、结果可归因；换 `gameIndex` 得到独立抽样。
 *
 * ## 归因（replay 语义）
 *
 * - **动态 replay**：每局的对手臂是被记录的事实（`planId`），`verifyMixedAssignment` 用同一个
 *   派生子重算并比对 ⇒ `match` / `mismatch`。mismatch 说明混合策略或种子口径被改过，是**实验
 *   配置漂移**的信号，不是"随机了一下"。
 * - **静态 replay**：不展开「对手本可以选别的臂」这条未观察分支 ⇒ 本模块**不提供**静态回放的
 *   混合展开口径；静态回放里读到的只是该局实际发生的臂。需要反事实即属元博弈评估（下节），
 *   而元博弈评估以**收益矩阵**为输入，不伪造未观测结果。
 *
 * ## 元博弈评估接口（PSRO 类实验的边界）
 *
 * 本模块只提供**评估**原语，不提供求解器：给出收益矩阵 `payoff[i][j]`（我方纯策略 i 对对手纯
 * 策略 j 的 0.5 记分制得分）后，可以问「对某个对手混合 θ 的最佳应对是谁」「某个混合 σ 的
 * 可利用度是多少」「(σ, θ) 是否互为最佳应对（近似 Nash）」。**不做**：LP/虚拟博弈求解、
 * 策略种群生成、训练调度——那些属元博弈工作项，且**不得**把 NN/ISMCTS 价值接进决策主路径。
 */

import { createHash } from "node:crypto"
import { stableStringify } from "./validate.js"

/** 混合策略结构版本（进 id 的内容哈希） */
export const MIXED_STRATEGY_VERSION = 1

/** 权重比较容差（总和须为 1 ± 本值） */
export const MIXED_WEIGHT_TOLERANCE = 1e-9

/** Nash 判定容差（互为最佳应对的收益差容差） */
export const MIXED_NASH_TOLERANCE = 1e-9

/** 派生哈希的域分离标签：与环境随机（引擎骰面/抽牌）严格区分 */
export const MIXED_DRAW_DOMAIN = "gi-agent/mixed-strategy/v1"

export interface MixedArmV1 {
  /** 该臂对应的纯策略（= 对手计划的 planId） */
  planId: string
  /** 权重（> 0；全部臂之和 = 1 ± MIXED_WEIGHT_TOLERANCE） */
  weight: number
}

/** 一个对手混合策略（种群层构件；**不是**计划内容，不进任何计划的 planId） */
export interface MixedStrategyV1 {
  version: typeof MIXED_STRATEGY_VERSION
  /** 人读标签（进 id；便于在读数为数时分辨） */
  label: string
  arms: MixedArmV1[]
}

// ── 校验 ──────────────────────────────────────────────────────────────

export interface MixedValidationIssue {
  path: string
  message: string
}

export interface MixedValidationResult {
  ok: boolean
  issues: MixedValidationIssue[]
}

/** 纯函数：校验混合策略（臂非空、planId 唯一且非空、权重 ∈ (0,1]、总和 = 1） */
export function validateMixedStrategy(strategy: MixedStrategyV1): MixedValidationResult {
  const issues: MixedValidationIssue[] = []
  if (strategy.version !== MIXED_STRATEGY_VERSION) {
    issues.push({ path: "version", message: "版本必须为 " + String(MIXED_STRATEGY_VERSION) + "，得到：" + String(strategy.version) })
  }
  if (typeof strategy.label !== "string" || strategy.label === "") {
    issues.push({ path: "label", message: "混合策略必须有非空 label（读数里用于分辨种群成员）" })
  }
  if (strategy.arms.length === 0) {
    issues.push({ path: "arms", message: "混合策略至少需要一个臂" })
  }
  const seen = new Set<string>()
  let sum = 0
  for (const [index, arm] of strategy.arms.entries()) {
    const path = "arms[" + String(index) + "]"
    if (typeof arm.planId !== "string" || arm.planId === "") {
      issues.push({ path: path + ".planId", message: "臂必须给出非空 planId" })
    } else if (seen.has(arm.planId)) {
      issues.push({ path: path + ".planId", message: "同一 planId 不得重复出现（同一纯策略只能占一个臂）：" + arm.planId })
    } else {
      seen.add(arm.planId)
    }
    if (!Number.isFinite(arm.weight) || arm.weight <= 0 || arm.weight > 1) {
      issues.push({ path: path + ".weight", message: "权重须落在 (0, 1]，得到：" + String(arm.weight) })
    } else {
      sum += arm.weight
    }
  }
  if (Math.abs(sum - 1) > MIXED_WEIGHT_TOLERANCE) {
    issues.push({
      path: "arms",
      message: "权重总和必须为 1（当前 " + String(sum) + "，容差 " + String(MIXED_WEIGHT_TOLERANCE) + "）",
    })
  }
  return { ok: issues.length === 0, issues }
}

/** 规范顺序（按 planId 升序）：让 id 与抽样都不受书写顺序影响 */
export function canonicalArmsOf(strategy: MixedStrategyV1): MixedArmV1[] {
  return [...strategy.arms].sort((a, b) => (a.planId < b.planId ? -1 : a.planId > b.planId ? 1 : 0))
}

/** 内容寻址 id：sha256(version + label + 规范臂序) 前 12 位（与 planId 同一风格） */
export function mixedStrategyIdOf(strategy: MixedStrategyV1): string {
  const canonical = {
    version: strategy.version,
    label: strategy.label,
    arms: canonicalArmsOf(strategy).map((arm) => [arm.planId, arm.weight]),
  }
  return createHash("sha256").update(stableStringify(canonical)).digest("hex").slice(0, 12)
}

// ── 可复现随机化（域分离；不碰引擎随机流）────────────────────────────

export interface MixedDrawInput {
  strategy: MixedStrategyV1
  /** 批次级种子基（与 plan:batch 的 seedBase 同源） */
  seedBase: number
  /** 该局 raw seed（与对局 seed 同源；不是派生后的引擎种子） */
  rawSeed: number
  /** 该 seed 内的第几局（座次成对模式下 side0=0 / side1=1） */
  gameIndex: number
}

export interface MixedDrawReading {
  /** 派生出的均匀量 u ∈ [0, 1) */
  u: number
  /** 命中臂在**规范顺序**里的下标 */
  armIndex: number
  planId: string
  strategyId: string
}

/** 纯函数：从 (strategyId, seedBase, rawSeed, gameIndex) 派生一个均匀量并选臂 */
export function deriveMixedDraw(input: MixedDrawInput): MixedDrawReading {
  const strategyId = mixedStrategyIdOf(input.strategy)
  const arms = canonicalArmsOf(input.strategy)
  const material = [MIXED_DRAW_DOMAIN, strategyId, String(input.seedBase), String(input.rawSeed), String(input.gameIndex)].join("|")
  const digest = createHash("sha256").update(material).digest()
  // 取前 8 字节（2^53 安全区间内：高 53 位）归一化到 [0, 1)
  const high = digest.readUInt32BE(0)
  const low = digest.readUInt32BE(4)
  const combined = high * 2 ** 21 + (low >>> 11)
  const u = combined / 2 ** 53
  let cumulative = 0
  let armIndex = arms.length - 1
  for (const [index, arm] of arms.entries()) {
    cumulative += arm.weight
    if (u < cumulative) {
      armIndex = index
      break
    }
  }
  return { u, armIndex, planId: arms[armIndex]!.planId, strategyId }
}

export interface MixedVerifyInput extends MixedDrawInput {
  /** 该局**记录在案**的对手臂 planId（动态 replay 的事实输入） */
  recordedPlanId: string
}

export interface MixedVerifyReading {
  match: boolean
  expectedPlanId: string
  recordedPlanId: string
  u: number
  strategyId: string
}

/**
 * 动态 replay：用同一个派生子重算该局应当抽到的臂并与记录比对。
 *
 * `match === false` 是**配置漂移**信号（混合策略内容或种子口径被改过），不是"随机了一下"；
 * 静态 replay **不**调用本函数展开未观察分支（见文件头「归因」）。
 */
export function verifyMixedAssignment(input: MixedVerifyInput): MixedVerifyReading {
  const draw = deriveMixedDraw(input)
  return {
    match: draw.planId === input.recordedPlanId,
    expectedPlanId: draw.planId,
    recordedPlanId: input.recordedPlanId,
    u: draw.u,
    strategyId: draw.strategyId,
  }
}

// ── 元博弈评估原语（只评估，不求解）──────────────────────────────────

/** 收益矩阵：`payoff[myIndex][opponentIndex]`（0.5 记分制：胜 1 / 平 0.5 / 负 0） */
export type PayoffMatrix = readonly (readonly number[])[]

function assertMatrix(payoff: PayoffMatrix): void {
  if (payoff.length === 0) throw new Error("收益矩阵不能为空")
  const width = payoff[0]!.length
  if (width === 0) throw new Error("收益矩阵不能有 0 列")
  for (const [index, row] of payoff.entries()) {
    if (row.length !== width) throw new Error("收益矩阵第 " + String(index) + " 行长度不一致")
    for (const value of row) {
      if (!Number.isFinite(value)) throw new Error("收益矩阵含非有限数值")
    }
  }
}

function weightsOf(mix: readonly number[]): number[] {
  const sum = mix.reduce((acc, value) => acc + value, 0)
  if (!Number.isFinite(sum) || Math.abs(sum - 1) > MIXED_WEIGHT_TOLERANCE) {
    throw new Error("混合权重总和必须为 1，得到：" + String(sum))
  }
  return [...mix]
}

/** 我方第 `myIndex` 个纯策略对对手混合 `opponentMix` 的期望收益 */
export function expectedPayoffRow(payoff: PayoffMatrix, myIndex: number, opponentMix: readonly number[]): number {
  assertMatrix(payoff)
  const row = payoff[myIndex]
  if (row === undefined) throw new Error("myIndex 越界：" + String(myIndex))
  const weights = weightsOf(opponentMix)
  if (weights.length !== row.length) {
    throw new Error("对手混合长度（" + String(weights.length) + "）必须等于收益矩阵列数（" + String(row.length) + "）")
  }
  return row.reduce((acc, value, index) => acc + value * weights[index]!, 0)
}

export interface BestResponseReading {
  /** 最佳应对的纯策略下标（并列时取最小下标，保证确定性） */
  index: number
  value: number
  /** 所有并列最佳的纯策略下标（升序） */
  ties: number[]
}

/** 对某个对手混合的最佳应对（纯策略；并列取最小下标并全部列出） */
export function bestResponseTo(payoff: PayoffMatrix, opponentMix: readonly number[]): BestResponseReading {
  assertMatrix(payoff)
  const values = payoff.map((_, index) => expectedPayoffRow(payoff, index, opponentMix))
  const value = Math.max(...values)
  const ties = values
    .map((entry, index) => ({ entry, index }))
    .filter((entry) => Math.abs(entry.entry - value) <= MIXED_NASH_TOLERANCE)
    .map((entry) => entry.index)
  return { index: ties[0]!, value, ties }
}

/** 我方混合 `ours` 对着对手纯策略 `j` 的收益（`σ^T M e_j`） */
export function expectedAgainstPure(payoff: PayoffMatrix, ours: readonly number[], opponentIndex: number): number {
  assertMatrix(payoff)
  const weights = weightsOf(ours)
  if (weights.length !== payoff.length) {
    throw new Error("我方混合长度（" + String(weights.length) + "）必须等于收益矩阵行数（" + String(payoff.length) + "）")
  }
  let value = 0
  for (let mine = 0; mine < weights.length; mine += 1) value += weights[mine]! * payoff[mine]![opponentIndex]!
  return value
}

/**
 * 策略组合 `(ours, theirs)` 的**可利用度** = 双方各自偏离到最佳应对能拿到的改进之和。
 *
 * ```text
 * exploitability(σ, θ) = max_i E[i][θ] − min_j E[σ][j]
 * ```
 *
 * 零和口径下的性质：Nash 点处 = 0（我方无改进空间、对手也已最优）；越偏离越大。**只做评估**，
 * 不求解（求 `(σ, θ)` 的 Nash 点属元博弈工作项）。
 */
export function exploitabilityOf(payoff: PayoffMatrix, ours: readonly number[], theirs: readonly number[]): number {
  assertMatrix(payoff)
  const theirWeights = weightsOf(theirs)
  const bestOurResponse = bestResponseTo(payoff, theirWeights).value
  const opponentCount = payoff[0]!.length
  let ourGuarantee = Number.POSITIVE_INFINITY
  for (let opponent = 0; opponent < opponentCount; opponent += 1) {
    ourGuarantee = Math.min(ourGuarantee, expectedAgainstPure(payoff, ours, opponent))
  }
  return bestOurResponse - ourGuarantee
}

/** `ours` 是否为对 `theirs` 的最佳应对（含并列，容差 MIXED_NASH_TOLERANCE） */
export function isBestResponseTo(
  payoff: PayoffMatrix,
  ours: readonly number[],
  theirs: readonly number[],
): boolean {
  assertMatrix(payoff)
  const weights = weightsOf(ours)
  const response = bestResponseTo(payoff, theirs)
  const value = expectedMixedValue(payoff, weights, theirs)
  return Math.abs(value - response.value) <= MIXED_NASH_TOLERANCE
}

/** 双人零和近似 Nash 判定：双方互为最佳应对 */
export function isNashPair(payoff: PayoffMatrix, ours: readonly number[], theirs: readonly number[]): boolean {
  return isBestResponseTo(payoff, ours, theirs) && isBestResponseTo(transpose(payoff), theirs, ours)
}

function transpose(payoff: PayoffMatrix): number[][] {
  const rows = payoff.length
  const cols = payoff[0]!.length
  return Array.from({ length: cols }, (_, col) => Array.from({ length: rows }, (_, row) => payoff[row]![col]!))
}

/** 混合对混合的期望收益 `σ^T M θ` */
export function expectedMixedValue(
  payoff: PayoffMatrix,
  ours: readonly number[],
  theirs: readonly number[],
): number {
  assertMatrix(payoff)
  const ourWeights = weightsOf(ours)
  const theirWeights = weightsOf(theirs)
  let value = 0
  for (let mine = 0; mine < ourWeights.length; mine += 1) {
    for (let opponent = 0; opponent < theirWeights.length; opponent += 1) {
      value += ourWeights[mine]! * payoff[mine]![opponent]! * theirWeights[opponent]!
    }
  }
  return value
}

/** 口径护栏（报告/文档原样透出） */
export const MIXED_GUARDS: readonly string[] = [
  "**两条随机源不混用**：对手混合用域分离哈希派生（本模块），环境骰面/抽牌走引擎随机流（chance-node / core）；本模块不 import 引擎 RNG、不读 GameState、不用 Math.random。",
  "混合策略是**种群层构件**，不进任何单计划的 planId；它有自己的内容寻址 id（mixedStrategyId），用于实验归因与复现。",
  "抽样确定：同一 (strategyId, seedBase, rawSeed, gameIndex) ⇒ 同一臂；换 gameIndex 得独立抽样。",
  "动态 replay 用同派生比对记录臂：不一致 = 配置漂移信号，不是「随机了一下」。",
  "**静态 replay 不展开未观察的对手臂**：本模块不提供该口径；反事实属元博弈评估，以收益矩阵为输入。",
  "只评估不求解：不提供 LP / 虚拟博弈 / 种群生成 / 训练调度；不接 NN/ISMCTS 价值到决策主路径。",
]
