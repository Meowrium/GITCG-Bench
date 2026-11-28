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
 * chance-models — B7-a 的**精确概率模型与计算预算**（版本化；零抽样）。
 *
 * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
 * 与 docs/chance-branching.md。本文件只提供 `ChanceEventSpec{kind,model,version}` 背后的
 * **精确**求值器：给定当前公开信息，枚举该事件的全部结果并给出精确概率。
 *
 * ## 为什么必须精确
 *
 * 契约禁止蒙特卡洛 / determinization：用抽样估概率会让「同一 seedBase 的对照」失去意义，也会让
 * `chance-node.ts` 的 `Σp = 1` 校验变成噪声。所以每个模型都是**闭式/组合枚举**，且带**计算预算**：
 * 枚举规模超过 {@link CHANCE_ENUM_BUDGET} 时**拒收**（返回 `budget-exceeded`），不静默降级成抽样。
 *
 * ## 已版本化的模型
 *
 * | id | version | 事件 | 精确来源 |
 * |---|---|---|---|
 * | `uniform-dice-types/1` | 1 | `diceRoll` | 每次掷骰在 8 种元素骰上均匀 ⇒ n 次掷骰是多项分布，按"逐类型出现次数"精确枚举 |
 * | `hypergeometric-draw/1` | 1 | `draw` | 已知牌表构成 + 剩余副本数 ⇒ 超几何分布，按"抽到几张目标牌"精确枚举 |
 * | `engine-seat-fact/1` | 1 | `roundFirstMover` | 引擎事实：本回合首位玩家已由引擎确定 ⇒ 两支概率 0/1（不是 1/2） |
 *
 * **未注册的 model/version ⇒ 拒收**（`unknown-model`），不是"给个均匀分布兜底"。
 */

import { CHANCE_PROBABILITY_TOLERANCE, type ChanceEventSpec } from "./chance-node.js"

/**
 * 计算结果状态的硬预算（单次事件枚举出的结果数上限）。
 *
 * 取值依据（重钉于 diceRoll 实战上界）：`diceRoll` 的枚举规模 = 弱组合数
 * C(n + 8 − 1, 8 − 1) = C(n + 7, 7)；回合开始骰池 8 枚是实战上界 ⇒ C(15, 7) = 6435。
 * 预算必须**覆盖实战可达面**，否则骰面模型在常规决策点（8 骰）永远按 `budget-exceeded`
 * 拒收 = 等于没有这个模型。8192 留出余量、仍是"单事件精确枚举"的量级：9 骰
 * C(16,7)=11440 即拒收，再大就说明"想一次枚举整局随机"，不属于 1-事件求值。
 *
 * 成本口径：全量枚举只在计划**声明了**对应事件时发生（未声明 ∈ 零开销）；若某类计划的
 * 决策点规模让枚举成为瓶颈，应先改模型接口（计数 + 按需展开分支），不得放宽预算或用抽样。
 * 改动须重钉参照值。
 */
export const CHANCE_ENUM_BUDGET = 8192

/** 8 种元素骰（与引擎 dice 类型一致：颜色骰 + 万能骰） */
export const CHANCE_DICE_FACES = ["cryo", "hydro", "pyro", "electro", "anemo", "geo", "dendro", "omni"] as const
export type ChanceDiceFace = (typeof CHANCE_DICE_FACES)[number]

export type ChanceModelOutcome =
  /** 精确结果表（概率之和 = 1 ± 容差） */
  | { kind: "outcomes"; outcomes: Array<{ key: string; probability: number }>; model: string; version: number }
  /** 拒收：模型未注册 / 输入不可用 / 超预算 */
  | { kind: "rejected"; reason: ChanceModelRejectReason; model: string; version: number; detail?: string }

export type ChanceModelRejectReason =
  | "unknown-model"
  | "unavailable-input"
  | "budget-exceeded"
  | "invalid-input"

export interface DiceRollModelInput {
  /** 本次要掷的骰数（≤ 预算允许的上限） */
  diceCount: number
}

export interface DrawModelInput {
  /** 牌表剩余总数 */
  deckSize: number
  /** 目标牌在剩余牌表里的副本数 */
  targetCopies: number
  /** 本事件抽几张 */
  drawCount: number
}

/** 二项式系数（精确整数；n ≤ 4096 量级在 Number 安全区内） */
function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0
  const kk = Math.min(k, n - k)
  let result = 1
  for (let index = 1; index <= kk; index += 1) {
    result = (result * (n - kk + index)) / index
  }
  return Math.round(result)
}

/**
 * `diceRoll` 精确模型：枚举"每种骰面各出现几次"（即弱组合），概率按多项分布。
 *
 * 结果键 = 按 {@link CHANCE_DICE_FACES} 顺序的计数串，如 `"1,0,0,0,0,0,0,1"`（1 冰 1 万能）。
 * 这样分支条件可以直接按"某类型计数 ≥ k"判定，无需知道物理顺序。
 */
export function diceRollOutcomes(input: DiceRollModelInput): ChanceModelOutcome {
  const n = input.diceCount
  const model = "uniform-dice-types/1"
  const version = 1
  if (!Number.isInteger(n) || n < 0) {
    return { kind: "rejected", reason: "invalid-input", model, version, detail: "diceCount 需为非负整数，得到：" + String(n) }
  }
  if (n === 0) return { kind: "outcomes", outcomes: [{ key: "0,0,0,0,0,0,0,0", probability: 1 }], model, version }
  const faces = CHANCE_DICE_FACES.length
  // 枚举规模 = C(n + faces - 1, faces - 1)
  const size = binomial(n + faces - 1, faces - 1)
  if (size > CHANCE_ENUM_BUDGET) {
    return {
      kind: "rejected",
      reason: "budget-exceeded",
      model,
      version,
      detail: "枚举规模 " + String(size) + " > 预算 " + String(CHANCE_ENUM_BUDGET) + "（diceCount=" + String(n) + "）",
    }
  }
  const outcomes: Array<{ key: string; probability: number }> = []
  const counts = new Array<number>(faces).fill(0)
  const total = faces ** n
  const walk = (face: number, remaining: number, weight: number): void => {
    if (face === faces - 1) {
      counts[face] = remaining
      // 多项系数 = n! / Π c_i!  ×  每个具体序列概率 1/faces^n
      let coefficient = 1
      let left = n
      for (const count of counts) {
        coefficient *= binomial(left, count)
        left -= count
      }
      outcomes.push({ key: counts.join(","), probability: (weight * coefficient) / total })
      return
    }
    for (let take = 0; take <= remaining; take += 1) {
      counts[face] = take
      walk(face + 1, remaining - take, weight)
    }
  }
  walk(0, n, 1)
  return sumCheck(outcomes, model, version)
}

/**
 * `draw` 精确模型：已知牌表构成与剩余副本数时的超几何分布。
 *
 * 结果键 = 抽到的目标牌张数（`"0"`、`"1"` …）。剩余副本数未知/不自洽 ⇒ `unavailable-input`
 * （契约：未知牌表不得默认均匀）。枚举规模 = drawCount + 1，天然有界。
 */
export function drawOutcomes(input: DrawModelInput): ChanceModelOutcome {
  const model = "hypergeometric-draw/1"
  const version = 1
  const { deckSize, targetCopies, drawCount } = input
  if (![deckSize, targetCopies, drawCount].every((value) => Number.isInteger(value) && value >= 0)) {
    return { kind: "rejected", reason: "invalid-input", model, version, detail: "deckSize/targetCopies/drawCount 需为非负整数" }
  }
  if (targetCopies > deckSize) {
    return { kind: "rejected", reason: "invalid-input", model, version, detail: "targetCopies 不得大于 deckSize" }
  }
  if (drawCount > deckSize) {
    return { kind: "rejected", reason: "unavailable-input", model, version, detail: "drawCount 大于剩余牌表数，牌表状态不可用" }
  }
  if (deckSize === 0) {
    return { kind: "rejected", reason: "unavailable-input", model, version, detail: "剩余牌表为空，抽牌事件不可求值" }
  }
  const outcomes: Array<{ key: string; probability: number }> = []
  const denominator = binomial(deckSize, drawCount)
  const maxHit = Math.min(targetCopies, drawCount)
  for (let hits = 0; hits <= maxHit; hits += 1) {
    const probability = (binomial(targetCopies, hits) * binomial(deckSize - targetCopies, drawCount - hits)) / denominator
    if (probability > 0) outcomes.push({ key: String(hits), probability })
  }
  return sumCheck(outcomes, model, version)
}

/**
 * `roundFirstMover` 精确模型：**引擎事实**，不是 50/50。
 *
 * 本回合首位玩家在回合开始时已由引擎确定（先手交替 / 座位对），因此两支概率是 0/1：
 * 给定 `firstMover` 即知结果。缺该事实 ⇒ `unavailable-input`（不猜 1/2）。
 */
export function roundFirstMoverOutcomes(input: { firstMover: 0 | 1 | undefined }): ChanceModelOutcome {
  const model = "engine-seat-fact/1"
  const version = 1
  if (input.firstMover !== 0 && input.firstMover !== 1) {
    return {
      kind: "rejected",
      reason: "unavailable-input",
      model,
      version,
      detail: "缺少回合首位玩家事实（不按 1/2 猜）",
    }
  }
  return {
    kind: "outcomes",
    outcomes: [{ key: String(input.firstMover), probability: 1 }],
    model,
    version,
  }
}

function sumCheck(
  outcomes: Array<{ key: string; probability: number }>,
  model: string,
  version: number,
): ChanceModelOutcome {
  const sum = outcomes.reduce((acc, outcome) => acc + outcome.probability, 0)
  if (Math.abs(sum - 1) > CHANCE_PROBABILITY_TOLERANCE * 8) {
    return {
      kind: "rejected",
      reason: "invalid-input",
      model,
      version,
      detail: "精确枚举的概率和不为 1（" + String(sum) + "）——模型实现有误，拒收而不是归一化",
    }
  }
  return { kind: "outcomes", outcomes, model, version }
}

/** 已注册模型清单（`kind → model → version`）；未注册 ⇒ 拒收 */
export const CHANCE_MODEL_REGISTRY: Readonly<Record<string, Readonly<Record<string, number>>>> = {
  diceRoll: { "uniform-dice-types/1": 1 },
  draw: { "hypergeometric-draw/1": 1 },
  roundFirstMover: { "engine-seat-fact/1": 1 },
}

/** 该事件声明是否指向一个已注册的模型版本 */
export function isRegisteredChanceModel(event: ChanceEventSpec): boolean {
  const versions = CHANCE_MODEL_REGISTRY[event.kind]
  return versions !== undefined && versions[event.model] === event.version
}

export interface ChanceModelInput {
  diceCount?: number
  deck?: DrawModelInput
  firstMover?: 0 | 1
}

/**
 * 统一入口：按事件声明分派到精确模型；模型未注册 / 输入不可用 / 超预算一律 `rejected`。
 *
 * **不抽样、不兜底**：拒收由执行层记为 `unavailable_chance` 并回退到计划的非随机路径。
 */
export function evaluateChanceModel(
  event: ChanceEventSpec,
  input: ChanceModelInput,
): ChanceModelOutcome {
  if (!isRegisteredChanceModel(event)) {
    return {
      kind: "rejected",
      reason: "unknown-model",
      model: event.model,
      version: event.version,
      detail: "未注册的概率模型/版本（已知：" + JSON.stringify(CHANCE_MODEL_REGISTRY[event.kind] ?? {}) + "）",
    }
  }
  if (event.kind === "diceRoll") {
    if (input.diceCount === undefined) {
      return { kind: "rejected", reason: "unavailable-input", model: event.model, version: event.version, detail: "缺 diceCount" }
    }
    return diceRollOutcomes({ diceCount: input.diceCount })
  }
  if (event.kind === "draw") {
    if (input.deck === undefined) {
      return {
        kind: "rejected",
        reason: "unavailable-input",
        model: event.model,
        version: event.version,
        detail: "缺牌表构成/剩余副本（未知牌表不得默认均匀）",
      }
    }
    // 计划声明的 drawCount（进 planId）与求值输入必须一致：不一致说明调用方按别的抽牌数
    // 算概率，读数与计划身份不符 ⇒ 拒收（不按输入值静默改写声明，也不按声明值改输入）。
    if (event.drawCount !== undefined && event.drawCount !== input.deck.drawCount) {
      return {
        kind: "rejected",
        reason: "invalid-input",
        model: event.model,
        version: event.version,
        detail: "计划声明 drawCount=" + String(event.drawCount) + " 与求值输入 " + String(input.deck.drawCount) + " 不一致",
      }
    }
    return drawOutcomes(input.deck)
  }
  return roundFirstMoverOutcomes({ firstMover: input.firstMover })
}

/** 口径护栏（报告/文档原样透出） */
export const CHANCE_MODEL_GUARDS: readonly string[] = [
  "精确枚举，零抽样：不打乱、不采样、不做 determinization 搜索。",
  "枚举规模超预算（" + String(CHANCE_ENUM_BUDGET) + "）⇒ 拒收（budget-exceeded），不静默降级成抽样。",
  "未注册的 model/version ⇒ 拒收（unknown-model），不给均匀分布兜底。",
  "roundFirstMover 是引擎事实（0/1），不是 50/50；缺事实 ⇒ 拒收。",
  "draw 需要牌表构成与剩余副本数：未知 ⇒ 拒收（unavailable-input）。",
  "概率和校验失败 ⇒ 拒收而不是归一化（模型实现错误的信号）。",
]
