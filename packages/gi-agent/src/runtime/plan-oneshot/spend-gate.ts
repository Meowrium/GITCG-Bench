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
 * spend-gate — 剩余回合资源规划器（spend-planner）P1 的**触发判据**（纯函数；执行编排在 plan-player-io）。
 *
 * 设计文档：`docs/plans/2026-10-03-spend-planner.md`（§5 门控表；§0.5 实现前审计勘误）。
 * 动机（一段话）：R1/R3 的实测点落在"本拍明明有**正值可付**动作（`V* > 0`），树/兜底却选了零值
 * 收尾动作（`declareEnd` / 无理由调和）"。规划器不碰 schema、不调 LLM、不改提示词、不动提示词装配：
 * 只在那些**目标函数能证明树的选择劣**的窄决策点上，用确定性纯函数改写这一拍的花费。
 *
 * P1 触发集（每条**独立开关**）：
 *
 * | 键 | 触发条件 | 默认 |
 * |---|---|---|
 * | `zero_value_choice` | 树/兜底选中的候选 `treeCase ∈ {declareEnd, elementalTuning}` 且 `V* > 0` | **开** |
 * | `unreachable_high_value` | 树选 `declareEnd`、`V* == 0`、但 ∃ `k ≤ K` 次调和可解锁 `value > 0` 目标 | 关（P3 第二臂） |
 * | `tuning_unjustified` | 树选 `elementalTuning`、`V* == 0`、且任何 `k ≤ K` 都解锁不了 | 关（第二臂） |
 * | `tree_fallback` | 规则链全未命中 | 关 |
 * | `dominance` | 树选的动作被另一候选**严格占优** | 关 |
 *
 * **默认只开 `zero_value_choice`**：P1 硬性范围 = **只改写零值收尾动作**（§3.3）。
 * - `tree_fallback` 是**路线 A 已证伪的面**（§10.1：在 fallback 点用求解器改写树的选择，实测为负）
 *   ——仅保留接口位；
 * - `dominance` 会动 `useSkill`/`playCard`，**超出 P1 范围**——仅保留接口位。
 *
 * 纪律（与 `search-gate.ts` 完全一致）：
 * - **只对 `method === "action"`**（opening 四类与 `selectCard` 一律不触发：单一早退守卫）；
 * - **零副作用纯函数**：给一组事实，返回 `{fire, reasons}`；执行编排、异常兜底、trace 落键
 *   全在 `plan-player-io.ts`（never-throw 总原则不变）；
 * - **总开关缺省 `false`**：未开启时执行期一个字节都不多写（trace 逐字节不变）。
 */

/** 五条触发开关（键名即 trace `spend.gate` 里的理由字符串） */
export interface SpendGateTriggers {
  /** 树/兜底选 `declareEnd` | `elementalTuning` 且 `V* > 0`（**P1 唯一默认开的**） */
  zero_value_choice: boolean
  /** 树选 `declareEnd`、`V* == 0`、但 ∃ `k ≤ K` 次调和可解锁 `value > 0` 目标 */
  unreachable_high_value: boolean
  /** 树选 `elementalTuning`、`V* == 0`、且任何 `k ≤ K` 都解锁不了 */
  tuning_unjustified: boolean
  /** 规则链全未命中（路线 A 已证伪的面，保留接口位） */
  tree_fallback: boolean
  /** 树选动作被严格占优（保留接口位，P1 不接） */
  dominance: boolean
}

/** P1 默认触发集：**只开 `zero_value_choice`**（其余四条是第二臂 / 证伪面 / 超范围，仅留接口位） */
export const DEFAULT_SPEND_GATE_TRIGGERS: SpendGateTriggers = {
  zero_value_choice: true,
  unreachable_high_value: false,
  tuning_unjustified: false,
  tree_fallback: false,
  dominance: false,
}

/** 斩杀计入有效价值的加成（§4.2 口径；纯参数，判据本身不用它） */
export const DEFAULT_SPEND_KILL_BONUS = 3

/** 允许的最大调和次数 K（执行期用它算出 `tuningsUnlock`；判据只吃结论） */
export const DEFAULT_SPEND_MAX_TUNINGS = 2

// late-play §5 两项价值扩展的三个权重（D2，2026-11-09）。取值与理由见 `spend-planner.ts` 的
// `SpendConfig` 同名注释；本模块刻意保持零 import，故在此镜像一份**必须与 spend-planner 一致**的
// 缺省值（`spend-gate.test.ts` 有一条断言把两侧钉在一起，防止漂移）。
/** 手牌地板：`handCount - k < handFloor` 视为「烧掉最后手牌」 */
export const DEFAULT_SPEND_HAND_FLOOR = 1
/** 调和机会成本的收益门槛增量 */
export const DEFAULT_SPEND_TUNING_HAND_PENALTY = 1
/** A 类本回合收益项的负值量 */
export const DEFAULT_SPEND_LATE_PLAY_PENALTY = 1

/**
 * 规划器门控配置（`PlanBatchConfig.spendGate`；**缺省关**）。
 * 全部键可选，未给即取本模块缺省（`{ enabled: false, triggers: DEFAULT_…, killBonus: 3, maxTunings: 2 }`）。
 */
export interface SpendGateConfig {
  /** 总开关；缺省 **false**（实验经 config 文件显式打开） */
  enabled?: boolean
  /** 逐条触发开关（缺省 = `DEFAULT_SPEND_GATE_TRIGGERS`；给出的键覆盖对应项） */
  triggers?: Partial<SpendGateTriggers>
  /** 斩杀加成（缺省 `DEFAULT_SPEND_KILL_BONUS`） */
  killBonus?: number
  /** 最大调和次数 K（缺省 `DEFAULT_SPEND_MAX_TUNINGS`） */
  maxTunings?: number
  /** late-play 调和机会成本项：手牌地板（缺省 `DEFAULT_SPEND_HAND_FLOOR`） */
  handFloor?: number
  /** late-play 调和机会成本项：收益门槛增量（缺省 `DEFAULT_SPEND_TUNING_HAND_PENALTY`） */
  tuningHandPenalty?: number
  /** late-play A 类本回合收益项：0 值 playCard 的负值量（缺省 `DEFAULT_SPEND_LATE_PLAY_PENALTY`） */
  latePlayPenalty?: number
}

export interface ResolvedSpendGateConfig {
  enabled: boolean
  triggers: SpendGateTriggers
  killBonus: number
  maxTunings: number
  /** late-play 两项价值扩展的三个权重（见 SpendGateConfig 同名键） */
  handFloor: number
  tuningHandPenalty: number
  latePlayPenalty: number
}

/** 配置 → 生效配置（缺省全给；纯函数，不校验类型——非法值由 config 层 fail-fast） */
export function resolveSpendGateConfig(config?: SpendGateConfig): ResolvedSpendGateConfig {
  return {
    enabled: config?.enabled === true,
    triggers: { ...DEFAULT_SPEND_GATE_TRIGGERS, ...(config?.triggers ?? {}) },
    killBonus: config?.killBonus ?? DEFAULT_SPEND_KILL_BONUS,
    maxTunings: config?.maxTunings ?? DEFAULT_SPEND_MAX_TUNINGS,
    handFloor: config?.handFloor ?? DEFAULT_SPEND_HAND_FLOOR,
    tuningHandPenalty: config?.tuningHandPenalty ?? DEFAULT_SPEND_TUNING_HAND_PENALTY,
    latePlayPenalty: config?.latePlayPenalty ?? DEFAULT_SPEND_LATE_PLAY_PENALTY,
  }
}

/** 触发判据的输入事实（全部由执行期就地算出；本函数不做任何 IO/求值） */
export interface SpendGateInput {
  /** 决策方法（`"action"` 之外一律不触发） */
  method: string
  /** 树/兜底原生选中候选的 `actionCase`（如 `"declareEnd"` / `"elementalTuning"` / `"useSkill"`） */
  treeCase: string
  /** `V*`：本拍**所有可付候选**里的最大有效价值（0 = 本拍无可付正值动作） */
  bestPayableValue: number
  /** ∃ `k ≤ maxTunings` 次调和能使某 `value > 0` 候选变得可付 */
  tuningsUnlock: boolean
  /** 规则链全未命中（树没有意见） */
  treeFallback: boolean
  /** 树选动作被严格占优（保留位；P1 调用侧恒 `false`） */
  dominated: boolean
}

/**
 * 纯函数：给定事实与开关，返回是否触发 + 触发的理由（= 命中的开关名，按 `triggers` 的
 * 固定键序输出，便于 trace 对账）。
 *
 * 注意：`reasons` 里出现的**只是被命中的开关**，不是"规划器最终是否接管"——接管还要看
 * 规划器自己的求解结果（弃权时走 trace note，不改本判据；两门同时开时先由本门接管，
 * 弃权才轮到 `searchGate`，见 §5.1）。
 */
export function shouldTriggerSpend(
  input: SpendGateInput,
  triggers: SpendGateTriggers = DEFAULT_SPEND_GATE_TRIGGERS,
): { fire: boolean; reasons: string[] } {
  const reasons: string[] = []
  // 覆盖面纪律：非 action 决策点（opening 四类 / selectCard）一律不触发
  if (input.method !== "action") return { fire: false, reasons }
  if (
    triggers.zero_value_choice &&
    (input.treeCase === "declareEnd" || input.treeCase === "elementalTuning") &&
    input.bestPayableValue > 0
  ) {
    reasons.push("zero_value_choice")
  }
  if (triggers.unreachable_high_value && input.treeCase === "declareEnd" && input.bestPayableValue === 0 && input.tuningsUnlock) {
    reasons.push("unreachable_high_value")
  }
  if (triggers.tuning_unjustified && input.treeCase === "elementalTuning" && input.bestPayableValue === 0 && !input.tuningsUnlock) {
    reasons.push("tuning_unjustified")
  }
  if (triggers.tree_fallback && input.treeFallback) reasons.push("tree_fallback")
  if (triggers.dominance && input.dominated) reasons.push("dominance")
  return { fire: reasons.length > 0, reasons }
}
