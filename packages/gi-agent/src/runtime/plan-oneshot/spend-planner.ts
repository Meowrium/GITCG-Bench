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
 * spend-planner — 剩余回合资源规划器（方案 `docs/plans/2026-10-03-spend-planner.md` 的 P1 纯函数内核）。
 *
 * 一句话：给定本决策点的 VALID 候选（`slate`）、己方骰面、己方手牌数、出战元素与对手角色 HP，
 * **确定性地**回答"这一拍该花多少骰子买多少有效价值"；并且在"本拍没有正值可付动作、
 * 调和也解不开"时**弃权**（`choiceIndex = null`），把选择留给树/兜底（§3.2 Step 3 第三条
 * 是纪律不是遗漏：支持区/召唤物/装备这类延后兑付的牌在伤害目标函数里是 0 值，规划器看不见
 * 它们的价值，所以没有资格改写）。
 *
 * ── 三条硬约束（§4.1）────────────────────────────────────────────────────
 * 1. **纯函数**：无 IO、无随机、无时钟；只读入参，不读任何隐藏信息（对手手牌/牌库/对手骰面
 *    一律不读，oracle-free 边界见 §10.5）。
 * 2. **无状态**：不在决策点之间保留任何记忆 ⇒ `planStateSignature` 不受影响。
 * 3. **never-throw**：任何异常/畸形输入 ⇒ `abstain_no_objective` + `choiceIndex = null`。
 *
 * ── 两处刻意与既有代码不同的口径（§2 的两个坑 + §0.5 勘误 3）─────────────
 * - **可付性**一律用 `chooseDice`（`@gi-tcg/utils`，= core 引擎的自动选骰同路径，
 *   `core/src/utils.ts` 的 `applyAutoSelectedDiceToAction`），**不用 `checkDice`**：
 *   后者校验"已选子集"（ALIGNED 时强制 `chosen.length === requiredCount`，且只跳 ENERGY
 *   不跳 LEGEND），把整池当 `chosen` 会**系统性假阴性**。也不做 `dice.total >= N` 这类
 *   计数比较——它不表达构成（同色费的假阴性来源）。
 * - **价值** = **有效伤害**（同一目标上的多次 preview 按序 clamp 到剩余 HP）+ 斩杀项，
 *   而不是 `previewDamageVsOpponent` 的裸求和——5 点伤害打在 2 血角色上记 5 会让规划器
 *   为溢出伤害多付骰子（§坑 3）。
 *
 * ── 明确不改的东西 ───────────────────────────────────────────────────────
 * `candidateTieBreakScore`（`action-match.ts`）**一个字符都不改**：把资源算术做进树内
 * tie-break 会写"规则 p32 命中"而实际是规划器选的，归因链断掉（§10.2）。本模块是规划器
 * **自己的**价值/需求口径，差异是刻意的、可对账的。
 *
 * ── P3（2026-10-03）：调和臂 = 真背包 ────────────────────────────────────
 * `unreachable_high_value` / `tuning_unjustified` 两条第二臂触发面（缺省关，由 operator 开）：
 * - **弃牌三优先级**（`pickTuningCandidate`）：① 规则 `then.discard.prefer`（本臂场景
 *   天然不适用——规划器接管的是 fallback/declareEnd 点，那里没有命中规则；规则自己选的
 *   调和由树内 `action-match.ts` 的既有通道处理）② 树**未引用**的牌
 *   （`SpendInput.planReferencedDefIds`）③ 手牌**副本数 ≥ 2** 的牌（`selfHandDefIds`）；
 *   ②③都选不出 ⇒ **弃权，不猜**（方案原话："不引入新的牌价值表"）。
 * - **`end_unjustified` 的改写动作**：树选调和、`V* == 0`、且已证明任何 `k ≤ K` 都解锁
 *   不了正值目标 ⇒ `choiceIndex` = slate 里 index 最小的 `declareEnd`（这次调和在目标函数里
 *   0 值，declareEnd 至少保住手牌）。`end_justified`（树选 declareEnd）**不变**。
 */

import { chooseDice } from "@gi-tcg/utils"
import { DiceType, type ReadonlyDiceRequirement } from "@gi-tcg/typings"
import { damagePreviewsOf, isEffectlessCandidate } from "./action-match.js"
import type { ActionMatchContext, RpcAction } from "./action-match.js"

// ── 接口（§4.1）───────────────────────────────────────────────────────────

export interface SpendCandidate {
  /** RPC 下标（接管时直接回给引擎） */
  index: number
  /** 候选原始对象（P1 只用它的 `$case` 与 `willBeEffectless` 做防御性校验） */
  action: RpcAction
  /** `action.action?.$case`；空串/非字符串时本模块回退到 `action` 上现取 */
  actionCase: string
  /** 骰子需求多重集（**已剔 ENERGY / LEGEND**）；= typings `ReadonlyDiceRequirement`，可直接喂 `chooseDice` */
  demand: ReadonlyDiceRequirement
  /** 充能需求（ENERGY 的 `count` 之和）——**单独字段**，不混进 `demand` */
  energy: number
  /** 有效伤害（`effectiveDamage` 算出） */
  value: number
  kills: boolean
  /**
   * `playCard` 且 `willBeEffectless === true` ⇒ **永不入选**。
   * 刻意比 fallback 的 c4 更严格：c4 有"池空放行"逃生口且门控搜索路径不过滤；
   * 规划器解不开 ⇒ 弃权，不接管（§0.5 勘误 6）。
   */
  effectless: boolean
  /**
   * **调和候选弃掉的那张手牌的 defId**（P3，§8-P3 弃牌优先级②的判据）。
   *
   * 取数口径（接线层）：调和候选自带的是**手牌实体 id**
   * （`action.action.value.removedCardId`，proto/action.proto:48），经
   * `ActionMatchContext.selfHandCardDefIds` 映射成 defId；非调和候选 / 映射查不到
   * ⇒ `undefined`（**不抛错、不猜**）。
   */
  discardDefId?: number
}

export interface SpendInput {
  /** 己方骰面数组（含 OMNI）；口径同 `fields.ts` 的 `self.dice` */
  selfDice: readonly DiceType[]
  /** 己方手牌 defId 列表（调和份数上界 = 调和次数预算） */
  selfHandDefIds: readonly number[]
  /** 出战角色元素（调和的目标面）；`null` ⇒ 规划器弃权 */
  activeElement: DiceType | null
  /** 对手角色实体 id → 当前 HP（有效伤害 clamp 用） */
  opponentHp: ReadonlyMap<number, number>
  /** 本决策点的 VALID 候选（引擎已给的 `validActions`，`index` = RPC 下标） */
  slate: readonly SpendCandidate[]
  /** 树/兜底**原生**选中的候选（只用于 Step 4 归因） */
  treeChoiceIndex: number
  /**
   * **计划树引用的全部卡牌 defId**（P3，§8-P3 弃牌优先级②的判据）。
   *
   * 接线层从本 PlanPlayerIO 持有的计划收集（来源清单见 `plan-player-io.ts` 的
   * `collectPlanReferencedCardDefIds`）。**未提供**（`undefined`）⇒ 跳过优先级②、
   * 直接走③（缺省 = 不作"这张牌没被引用"的假设，P1 单测可构造）。
   */
  planReferencedDefIds?: ReadonlySet<number>
}

export type SpendReason =
  | "payable_positive_value"
  | "tuning_unlocks_target"
  | "end_justified"
  | "end_unjustified"
  | "abstain_no_objective"

export interface SpendPlan {
  /** `null` = 不接管 */
  choiceIndex: number | null
  reason: SpendReason
  /** 规划器认定的最优目标（诊断用；= `choiceIndex` 或调和要解锁的那个） */
  targetIndex: number | null
  /** V\*（有效伤害）；0 = 本拍无可付正值动作 */
  bestPayableValue: number
  tuningsNeeded: number
  /** 达成目标愿意付出的手牌数（P3 调和臂用；P1 恒 0） */
  handCost: number
  /** 机器可读的诊断（进 trace，便于事后对账） */
  diagnostics: {
    payableCount: number
    slateCount: number
    /** 被排除的原因计数：effectless / 不可付 / 零值 */
    excluded: { effectless: number; unpayable: number; zeroValue: number }
    /**
     * late-play 两项价值扩展的读数（增量可选键；旧产物无此键 ⇒ 读侧按未启用处理）。
     * `zeroValuePlayCards` = 被 A 类本回合收益项记负值的可付候选数；
     * `tuningHandPenalty` = 调和机会成本项本次施加的收益门槛（0 = 未触发）。
     */
    latePlay?: { zeroValuePlayCards: number; tuningHandPenalty: number }
  }
}

export interface SpendConfig {
  /** 斩杀附加值（§9：默认 3，**待 operator 扫臂裁定**） */
  killBonus?: number
  /** 单点允许的调和次数 K（§9：默认 2；**手牌预算**，不是规则配额） */
  maxTunings?: number
  /** 接管的 V\* 下界（§9：默认 1，即"> 0"） */
  minValueForOverride?: number
  /**
   * **调和机会成本项**（late-play 文档 §5 第二项）：手牌地板。`handCount - k < handFloor` 视为
   * "手牌低"（烧掉后留不下余量）；此时若本拍还存在**未付得起的元素费需求**，调和解锁必须额外
   * 清掉 `tuningHandPenalty` 的收益门槛才算成立（见 `tuningHandCostOf`）。
   *
   * 权重来源：§5 只说"hand.count 低 + 存在未付得起的元素费需求 ⇒ 弃牌/打出成本 > 0"，未给数值。
   * 本实现取 **1**：即只在「调和后手牌归零」（= 烧掉最后一张手牌）时才算低——这是 §5 原话
   * "烧掉最后手牌"的字面口径，也是**最小干预**的取值（实测把地板设 2 会连「用 1 次调和解锁
   * 一个 1 点伤害技能」这种正收益场景一并否掉，属过度惩罚）。要更保守的臂把 handFloor 调到 2+。
   */
  handFloor?: number
  /**
   * **调和机会成本项**的罚分（收益门槛增量，默认 1）。仅在「手牌低 ∧ 存在未付元素费需求」时生效；
   * 取值 = 一次调和至少要多解锁 1 点有效伤害才值得烧掉稀缺手牌（与 `minValueForOverride` 缺省 1 同尺度）。
   */
  tuningHandPenalty?: number
  /**
   * **A 类本回合收益项**的罚分（默认 1）。口径见 `latePlayZeroTermOf`：本仓把 A 类做成
   * §4.1 的**硬排除**（Step 1），本项因此只在「operator 把 `minValueForOverride` 调到 0」这条
   * 唯一可能让 0 值 playCard 胜出的路径上可观测——此时 0 值 playCard 记 -penalty，
   * 让 declareEnd（0）与合理调和自然排在它前面（§5 原文的排序语义）。
   */
  latePlayPenalty?: number
}

/** §9 参数表默认值（缺省关/缺省保守是纪律，由调用方的 gate 决定是否启用） */
export const DEFAULT_SPEND_KILL_BONUS = 3
export const DEFAULT_SPEND_MAX_TUNINGS = 2
export const DEFAULT_SPEND_MIN_VALUE_FOR_OVERRIDE = 1

export const DEFAULT_SPEND_HAND_FLOOR = 1
export const DEFAULT_SPEND_TUNING_HAND_PENALTY = 1
export const DEFAULT_SPEND_LATE_PLAY_PENALTY = 1

export const DEFAULT_SPEND_CONFIG: Required<SpendConfig> = {
  killBonus: DEFAULT_SPEND_KILL_BONUS,
  maxTunings: DEFAULT_SPEND_MAX_TUNINGS,
  minValueForOverride: DEFAULT_SPEND_MIN_VALUE_FOR_OVERRIDE,
  handFloor: DEFAULT_SPEND_HAND_FLOOR,
  tuningHandPenalty: DEFAULT_SPEND_TUNING_HAND_PENALTY,
  latePlayPenalty: DEFAULT_SPEND_LATE_PLAY_PENALTY,
}

// ── 导出 1：有效伤害（§4.2）──────────────────────────────────────────────

/**
 * 有效伤害（spend-planner 专用价值函数）。
 *
 * 与 `previewDamageVsOpponent` 的区别：**同一目标上的多次 preview 按序递减 clamp 到剩余 HP**，
 * 避免"5 点伤害打在 2 血角色上记 5"导致规划器为溢出伤害多付骰子。斩杀另加常量 `killBonus`。
 *
 * 口径（逐条）：
 * - 只看 `ctx.opponentCharacterIds` 里的目标（打在己方/召唤物上的 preview 不计，同既有读数口径）；
 * - 按 preview **出现顺序**处理；每个目标记 `min(dmg, 该目标剩余 HP)`，剩余 HP 随之递减；
 * - 目标死亡 ⟺ **累计伤害 ≥ HP** 或 **任一 preview `causeDefeated`**；死后的同目标伤害记 0；
 * - `kills` = 任意目标死亡；`value` = 总有效伤害 +（kills ? killBonus : 0）；
 * - 无伤害 preview（含全部被 `damagesFilterZero` 滤掉）⇒ `{ value: 0, kills: false }`；
 * - **HP 缺失**（`opponentHp` 里没有该目标）⇒ 不 clamp（退化为裸求和），且**不虚增斩杀**
 *   （只有显式 `causeDefeated` 才算）——宁少不多；
 * - HP ≤ 0（已死/畸形）⇒ 该目标整条不计价值、不算斩杀；
 * - **never-throw**：任何畸形（preview 缺失、ctx 缺 `opponentCharacterIds` 等）⇒ `{ 0, false }`。
 */
export function effectiveDamage(
  action: RpcAction,
  opponentHp: ReadonlyMap<number, number>,
  ctx: ActionMatchContext,
  killBonus: number,
): { value: number; kills: boolean } {
  try {
    return effectiveDamageCore(action, opponentHp, ctx, killBonus)
  } catch {
    return { value: 0, kills: false }
  }
}

function effectiveDamageCore(
  action: RpcAction,
  opponentHp: ReadonlyMap<number, number>,
  ctx: ActionMatchContext,
  killBonus: number,
): { value: number; kills: boolean } {
  const previews = damagePreviewsOf(action)
  if (previews.length === 0) return { value: 0, kills: false }

  const bonus = Number.isFinite(killBonus) ? killBonus : 0
  /** targetId → 剩余 HP（缺失 = 未知，按"不 clamp"处理） */
  const remaining = new Map<number, number | null>()
  const died = new Set<number>()
  let total = 0
  let kills = false

  for (const preview of previews) {
    const targetId = preview.targetId
    if (!ctx.opponentCharacterIds.has(targetId)) continue
    if (died.has(targetId)) continue

    let rest = remaining.get(targetId)
    if (rest === undefined) {
      const hp = opponentHp.get(targetId)
      if (typeof hp === "number" && Number.isFinite(hp) && hp <= 0) {
        // 已死（或畸形 HP）：不计价值、不算斩杀
        died.add(targetId)
        continue
      }
      rest = typeof hp === "number" && Number.isFinite(hp) ? hp : null
      remaining.set(targetId, rest)
    } else if (rest !== null && rest <= 0) {
      died.add(targetId)
      continue
    }

    const raw = typeof preview.value === "number" && Number.isFinite(preview.value) ? preview.value : 0
    const dmg = raw > 0 ? raw : 0
    const applied = rest === null ? dmg : Math.min(dmg, rest)
    total += applied
    const next = rest === null ? null : rest - applied
    remaining.set(targetId, next)

    if (preview.causeDefeated === true || (next !== null && next <= 0)) {
      died.add(targetId)
      kills = true
    }
  }

  if (total === 0 && !kills) return { value: 0, kills: false }
  return { value: total + (kills ? bonus : 0), kills }
}

// ── 导出 2：骰子需求 / 充能需求 ───────────────────────────────────────────

/**
 * 把 `action.requiredCost`（`{ type, count }[]`）摊成"骰子需求多重集 + 充能需求"。
 *
 * - `ENERGY`（= 9 = `DiceType.Energy`）⇒ 累加进 `energy`，**不进 `demand`**：
 *   `costOf`（`plan-player-io.ts`）把充能也算进"费用"，拿它当骰子重量会把充能费折算成骰子
 *   （§10.6 第一条坑）；
 * - `LEGEND`（= 10 = `DiceType.Legend`）⇒ **整个丢弃**（既不是骰子也不是充能）；
 * - 其余（VOID/元素/ALIGNED=8）⇒ 累加进 `demand`。`DiceRequirementType` 的数值与 `DiceType`
 *   对齐（ALIGNED=8 与 `DiceType.Aligned` 同值），故直接 `as DiceType` 即可；
 * - **never-throw**：`requiredCost` 缺失/非数组、条目为 null、`count` 非有限正数一律跳过；
 *   未知 `type` 原样入表（它会让 `chooseDice` 判定失败 ⇒ 该候选视为不可付，方向保守）。
 */
export function demandOf(action: RpcAction): { demand: ReadonlyDiceRequirement; energy: number } {
  return demandOfCost(action?.requiredCost)
}

/**
 * {@link demandOf} 的**通用费用入口**（同一展开口径，接受两种既有形态）。
 *
 * 抽出动机（L1-6）：`fields.ts` 的 `self.canAfford.<skill_def_id>.withinTunings.<K>` 要读的是
 * **技能定义**上的 `initiativeSkillConfig.requiredCost`，它的运行时形态是
 * `ReadonlyDiceRequirement`（`Map<DiceType, number>`），而 RPC 动作的 `requiredCost` 是
 * proto 的 `{ type, count }[]`。两种形态必须走**同一个** ENERGY 单列 / LEGEND 丢弃口径
 * （复制一份就是第二个真相来源）。
 *
 * - 数组形态：逐条读 `item.type` / `item.count`（count 非有限正数 ⇒ 跳过）；
 * - `Map` 形态：逐 `[type, count]` 条目（count ≤ 0 非有限 ⇒ 跳过）；
 * - 其它（`undefined` / 标量 / 畸形对象）⇒ 空需求（`payableOf` 对空需求判**可付**，
 *   即"免骰子的动作恒可付"，与 0 费技能一致）；
 * - **never-throw**：未知 `type` 原样入表（`chooseDice` 判定失败 ⇒ 保守地"不可付"）。
 */
export function demandOfCost(cost: unknown): { demand: ReadonlyDiceRequirement; energy: number } {
  const demand = new Map<DiceType, number>()
  let energy = 0
  const push = (rawType: unknown, rawCount: unknown): void => {
    const count = typeof rawCount === "number" && Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 0
    if (count === 0) return
    const type = rawType as DiceType
    if (type === DiceType.Energy) {
      energy += count
      return
    }
    if (type === DiceType.Legend) return
    demand.set(type, (demand.get(type) ?? 0) + count)
  }

  if (Array.isArray(cost)) {
    for (const item of cost) {
      if (!item || typeof item !== "object") continue
      push(item.type, item.count)
    }
    return { demand, energy }
  }
  if (cost && typeof (cost as { entries?: unknown }).entries === "function") {
    for (const [type, count] of cost as ReadonlyDiceRequirement) push(type, count)
    return { demand, energy }
  }
  return { demand, energy }
}

// ── 导出 3：可付性 ────────────────────────────────────────────────────────

/**
 * 需求是否已被整池骰子满足（**不检查充能**，`demand` 里本就没有 ENERGY）。
 *
 * 判据 = `chooseDice`（`@gi-tcg/utils`，权威自动选骰；core 引擎同路径）。
 * **0 费特判**：需求总数为 0 时 `chooseDice` 返回**全 false**（它循环的是需求项，无需求就
 * 没有 `true` 可置），而 0 费动作当然是可付的 ⇒ 需求总数 0 ⇒ `true`。
 *
 * 畸形输入一律 `false`（保守方向：宁可判不可付也不抛出）。
 */
export function payableOf(demand: ReadonlyDiceRequirement, dice: readonly DiceType[]): boolean {
  if (!Array.isArray(dice)) return false
  if (!demand || typeof demand.values !== "function" || typeof demand.get !== "function") return false
  let total = 0
  for (const count of demand.values()) {
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return false
    total += count
  }
  if (total === 0) return true
  return chooseDice(demand, dice).some(Boolean)
}

// ── 导出 4：调和可达性 ────────────────────────────────────────────────────

/**
 * 模拟引擎调和 k 次之后骰子池的样子（**引擎口径**，`core/src/utils.ts`
 * `applyAutoSelectedDiceToAction` 的 elementalTuning 分支）。
 *
 * 引擎每次调和挑的是 `dice.findLast((d) => d !== 目标元素 && d !== OMNI)`
 * （= **最靠后的非目标元素、非万能**的那一面），把它换成出战角色元素；总骰数不变。
 *
 * - 某次找不到可调的面 ⇒ `null`（调不够 k 次）；
 * - `k > handCount`（手牌预算不够）⇒ `null`；`k` 非非负整数 ⇒ `null`；
 * - `k === 0` ⇒ 返回入参的一份浅拷贝（总骰数不变、内容相同）。
 *
 * 规划器只算"需要几次"，**不能指定弃哪一面**（骰面由引擎决定）——所以这里必须照引擎口径模拟，
 * 否则会算出引擎做不到的计划（§10.6 第三条坑）。
 */
export function reachableAfterTunings(
  dice: readonly DiceType[],
  k: number,
  active: DiceType,
  handCount: number,
): DiceType[] | null {
  if (!Array.isArray(dice)) return null
  if (typeof k !== "number" || !Number.isInteger(k) || k < 0) return null
  if (k === 0) return [...dice]
  if (typeof handCount !== "number" || !Number.isFinite(handCount) || k > handCount) return null
  if (typeof active !== "number" || !Number.isFinite(active)) return null
  const pool = [...dice]
  for (let used = 0; used < k; used++) {
    let found = -1
    for (let i = pool.length - 1; i >= 0; i--) {
      if (pool[i] !== active && pool[i] !== DiceType.Omni) {
        found = i
        break
      }
    }
    if (found === -1) return null
    pool[found] = active
  }
  return pool
}

// ── 准备：planSpend（§3.2 四步，全部确定性）──────────────────────────────

/** 有限数否则回退默认（config 畸形不抛错、不污染算术） */
function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function valueOf(candidate: SpendCandidate): number {
  return typeof candidate.value === "number" && Number.isFinite(candidate.value) ? candidate.value : 0
}

/** demand 骰数总和（tie-break 用；畸形需求 ⇒ +∞，等价于"最贵"） */
function demandSumOf(candidate: SpendCandidate): number {
  const demand = candidate.demand
  if (!demand || typeof demand.values !== "function") return Number.POSITIVE_INFINITY
  let total = 0
  for (const count of demand.values()) {
    if (typeof count !== "number" || !Number.isFinite(count)) return Number.POSITIVE_INFINITY
    total += count
  }
  return total
}

/** 候选的 RPC 下标（畸形 ⇒ +∞，等价于"最靠后"） */
function indexOfCandidate(candidate: SpendCandidate): number {
  return typeof candidate.index === "number" && Number.isFinite(candidate.index)
    ? candidate.index
    : Number.MAX_SAFE_INTEGER
}

/** 动作种类：优先取调用方给的 `actionCase`，缺省回退到 `action.action?.$case` */
function actionCaseOf(candidate: SpendCandidate): string {
  if (typeof candidate.actionCase === "string" && candidate.actionCase.length > 0) return candidate.actionCase
  const kase = candidate.action?.action?.$case
  return typeof kase === "string" ? kase : ""
}

/**
 * effectless：调用方字段为真即真；否则**再防御性**看一眼 `action`（`playCard` +
 * `willBeEffectless`）。§4.1 的"永不入选"是硬口径，所以两条腿取或，宁可少选不可错选。
 */
function isEffectless(candidate: SpendCandidate): boolean {
  if (candidate.effectless === true) return true
  const action = candidate.action
  if (!action || typeof action !== "object") return false
  try {
    return isEffectlessCandidate(action)
  } catch {
    return false
  }
}

/** Step 3 第一条的 tie-break：value 降序 → demand 骰数升序 → index 升序 */
function isBetterChoice(
  candidate: SpendCandidate,
  incumbent: SpendCandidate,
  valueOfCandidate: (candidate: SpendCandidate) => number = valueOf,
): boolean {
  const value = valueOfCandidate(candidate)
  const incumbentValue = valueOfCandidate(incumbent)
  if (value !== incumbentValue) return value > incumbentValue
  const demand = demandSumOf(candidate)
  const incumbentDemand = demandSumOf(incumbent)
  if (demand !== incumbentDemand) return demand < incumbentDemand
  return indexOfCandidate(candidate) < indexOfCandidate(incumbent)
}

/** slate 里 index 最小的指定 actionCase 候选（`elementalTuning` / `declareEnd` 两个用点） */
function smallestIndexOfCase(candidates: readonly SpendCandidate[], actionCase: string): SpendCandidate | undefined {
  let best: SpendCandidate | undefined
  for (const candidate of candidates) {
    if (actionCaseOf(candidate) !== actionCase) continue
    if (!best || indexOfCandidate(candidate) < indexOfCandidate(best)) best = candidate
  }
  return best
}

/** 某 defId 在己方手牌里的**份数**（`duplicates_only` 口径；`selfHandDefIds` = 手牌 defId 列表） */
function handCountOfDefId(defId: number, handDefIds: readonly number[]): number {
  let n = 0
  for (const d of handDefIds) if (d === defId) n++
  return n
}

/**
 * 调和臂的**弃牌选择三优先级**（P3，方案 §8-P3 原文照录）。返回 `undefined` = 弃权。
 *
 * | 优先级 | 判据 | 本臂是否适用 |
 * |---|---|---|
 * | ① | 命中规则 `then.discard.prefer`（`action-match.ts:645` 的调和名次通道） | **天然不适用**，见下 |
 * | ② | `discardDefId` 存在且**不在** `planReferencedDefIds` 里（树不靠这张牌） | 适用 |
 * | ③ | `discardDefId` 在手牌里**副本数 ≥ 2**（`duplicates_only` 口径） | 适用 |
 *
 * 并列（同一优先级多个候选）⇒ `index` 升序（确定性）。②③都选不出 ⇒ `undefined`：
 * 方案原话"**不引入新的牌价值表**——若这三条都选不出，弃权（不接管），不要猜"。
 *
 * **①为什么不在这里实现**（方案 §8-P3 原文第一句）：规则自己选中的调和走树内既有的
 * `candidateTieBreakScore` 调和通道（`action-match.ts:645` 按 `then.discard.prefer` 排名次），
 * **不归规划器**；而规划器的调和臂只在"规则链没意见"的 `fallback` / `declareEnd` 形态上接管
 * （§3.3：树选了 `elementalTuning` 却零值收尾的那类点），那些点上**没有命中规则**，
 * 也就不存在 `then.discard`。故本腿在**本臂场景**天然不适用，**不发明新机制**。
 *
 * `planReferencedDefIds === undefined` ⇒ 跳过②只走③（缺省 = 不作"未引用"的假设）；
 * ③ 的份数来源 = 入参 `selfHandDefIds`（规划器只数份数、不看牌面）。
 */
function pickTuningCandidate(
  candidates: readonly SpendCandidate[],
  planReferencedDefIds: ReadonlySet<number> | undefined,
  selfHandDefIds: readonly number[],
): SpendCandidate | undefined {
  const tunings = candidates.filter((candidate) => actionCaseOf(candidate) === "elementalTuning")
  if (tunings.length === 0) return undefined
  /** 取该优先级下 index 最小的候选（多个并列 ⇒ index 升序） */
  const bestOf = (eligible: (candidate: SpendCandidate) => boolean): SpendCandidate | undefined => {
    let best: SpendCandidate | undefined
    for (const candidate of tunings) {
      if (!eligible(candidate)) continue
      if (!best || indexOfCandidate(candidate) < indexOfCandidate(best)) best = candidate
    }
    return best
  }
  const defIdOf = (candidate: SpendCandidate): number | undefined =>
    typeof candidate.discardDefId === "number" && Number.isFinite(candidate.discardDefId)
      ? candidate.discardDefId
      : undefined

  // ② 树**没有**引用这张牌 ⇒ 弃它最安全（宁可弃一张树不依赖的牌）
  const referenced = planReferencedDefIds
  if (referenced !== undefined && referenced !== null && typeof referenced.has === "function") {
    const unreferenced = bestOf((candidate) => {
      const defId = defIdOf(candidate)
      return defId !== undefined && !referenced.has(defId)
    })
    if (unreferenced !== undefined) return unreferenced
  }

  // ③ 手牌里还有同 defId 的副本（弃一张留一张）
  return bestOf((candidate) => {
    const defId = defIdOf(candidate)
    return defId !== undefined && handCountOfDefId(defId, selfHandDefIds) >= 2
  })
}

/**
 * 调和臂的**解锁搜索**（Step 3 第二条）：找最小的 `k ≤ maxTunings` 使某 `value > 0` 的候选
 * 在按引擎口径调和 k 次之后**变得可付**。
 *
 * 返回 `null` = 本拍调和解锁不了任何正值目标（`reachableAfterTunings` 给 `null` 也计此，
 * 因为可达性对 k 单调递减：第 k 次就够不着时 k+1 也够不着 ⇒ 直接收手）。
 *
 * **与弃牌资格无关**（P3 的口径要点）：本函数只回答"这次调和在目标函数里值不值"，
 * 是纯粹的可达性事实；"规划器有没有资格替树做这次调和"由 `pickTuningCandidate` 单独决定。
 * 两者分开，才不会把"没有一张安全可弃的牌"误判成"这次调和没用"（后者会触发 Step 4 的
 * declareEnd 改写，等于把树的合法调和换成结束回合——没有证明的改写，见 §10.1）。
 */

/**
 * **A 类本回合收益项**（late-play 文档 §5 第一项）：把「本回合 0 值的 playCard」在目标函数里
 * 记成 `-penalty`，使 `declareEnd`（0）与合理调和自然排在它前面。
 *
 * 为什么需要它而不是只靠 §4.1 的硬排除：Step 1 的硬排除只覆盖 `willBeEffectless`（引擎判定
 * 「打出去没效果」）。**非** effectless 但本回合 0 有效伤害的 playCard（抽牌/产骰/铺场/装备）
 * 会以 0 值留在可付集里；缺省 `minValueForOverride = 1` 时它们本来也赢不了，但 operator 一旦把
 * 阈值调到 0，`isBetterChoice` 的降序比较会让「0 值 playCard（需求骰数更少）」压过 `declareEnd`。
 * 本项就是那条路径上的排序修正。
 *
 * **边界（刻意写死）**：plan 侧输入没有卡牌类别（持续物 vs 事件牌），因此本项**不区分**二者：
 * 阈值 0 的臂若希望「持续物照常可打」（§5 的 B/C 豁免），显式传 `latePlayPenalty: 0`，
 * 用配置表达豁免，而不是让规划器猜卡牌类别（猜错会把铺场牌全罚掉）。
 */
function isLatePlayZeroPlayCard(candidate: SpendCandidate): boolean {
  if (actionCaseOf(candidate) !== "playCard") return false
  if (valueOf(candidate) > 0) return false
  // effectless 已在 Step 1 硬排除；这里只处理「引擎认为有效果、但本回合有效伤害为 0」的一类
  return !isEffectless(candidate)
}

/**
 * **调和机会成本项**（late-play 文档 §5 第二项）：烧掉稀缺手牌的机会成本（收益门槛增量）。
 *
 * 判据（三项合取才算「手牌低且有真实需求」）：
 * ① `handCount - k < handFloor`（调和后手牌低于地板）；
 * ② 本拍存在**未付得起**的正值需求（`hasUnpaidPositiveDemand`）；
 * ③ `penalty > 0` ⇒ 返回 penalty，否则 0。
 *
 * 返回 0 = 本次调和不加门槛。调用方把 `unlock 值 - penalty` 与 `minValueForOverride` 比较：
 * 清不过门槛 ⇒ 这次调和在目标函数里不值 ⇒ 按「解锁不成立」处理（回到 Step 4 的归因/改写路径）。
 */
function tuningHandCostOf(input: {
  handCount: number
  k: number
  handFloor: number
  hasUnpaidPositiveDemand: boolean
  penalty: number
}): number {
  if (!(input.penalty > 0)) return 0
  if (!input.hasUnpaidPositiveDemand) return 0
  if (input.handCount - input.k >= input.handFloor) return 0
  return input.penalty
}

/** 本拍是否存在「未付得起」的正值需求（调和机会成本项的前提②） */
function hasUnpaidPositiveDemandOf(considered: readonly SpendCandidate[], dice: readonly DiceType[]): boolean {
  for (const candidate of considered) {
    if (valueOf(candidate) <= 0) continue
    if (!payableOf(candidate.demand, dice)) return true
  }
  return false
}

function findTuningUnlock(
  dice: readonly DiceType[],
  considered: readonly SpendCandidate[],
  activeElement: DiceType,
  maxTunings: number,
  handCount: number,
): { candidate: SpendCandidate; k: number } | null {
  for (let k = 1; k <= maxTunings; k++) {
    const tuned = reachableAfterTunings(dice, k, activeElement, handCount)
    if (tuned === null) return null
    for (const candidate of considered) {
      if (valueOf(candidate) <= 0) continue
      if (payableOf(candidate.demand, tuned)) return { candidate, k }
    }
  }
  return null
}

/**
 * Step 4 弃权归因（**只决定归因 `reason`**；Step 3 的第一/第二条臂不受它影响）。
 * P3 起 `end_unjustified` 还是 Step 4 **改写动作**（⇒ declareEnd）的前提之一，见 `planSpend`。
 */
function attributeAbstention(
  slate: readonly SpendCandidate[],
  treeChoiceIndex: number,
): SpendReason {
  if (typeof treeChoiceIndex !== "number" || !Number.isFinite(treeChoiceIndex)) return "abstain_no_objective"
  for (const candidate of slate) {
    if (!candidate || typeof candidate !== "object") continue
    if (candidate.index !== treeChoiceIndex) continue
    const kase = actionCaseOf(candidate)
    if (kase === "declareEnd") return "end_justified"
    if (kase === "elementalTuning") return "end_unjustified"
    return "abstain_no_objective"
  }
  return "abstain_no_objective"
}

function abstainPlan(slateCount: number): SpendPlan {
  return {
    choiceIndex: null,
    reason: "abstain_no_objective",
    targetIndex: null,
    bestPayableValue: 0,
    tuningsNeeded: 0,
    handCost: 0,
    diagnostics: {
      payableCount: 0,
      slateCount,
      excluded: { effectless: 0, unpayable: 0, zeroValue: 0 },
    },
  }
}

// ── planSpend（§3.2）─────────────────────────────────────────────────────

/**
 * 四步（全部确定性；顶层 try/catch ⇒ 任何异常/畸形都退化成
 * `abstain_no_objective` + `choiceIndex = null`，绝不抛错）：
 *
 * | 步 | 做什么 |
 * |---|---|
 * | 1 | 可付集 `P` = `slate` 中非 effectless 且 `payableOf` 的候选（`declareEnd` / `elementalTuning` / `switchActive` 的 value 天然 0，不特殊排除；effectless 永不入选） |
 * | 2 | `V* = max{ value(a) : a ∈ P }`（`P` 空 ⇒ 0） |
 * | 3 | `V* ≥ minValueForOverride` ⇒ `argmax value`（同分取 demand 骰数少者，再同分取 index 小者）+ `payable_positive_value`；否则 `V* == 0` 且 `activeElement ≠ null` 且 slate 有 `elementalTuning` 候选时，先算"某个 `k ≤ maxTunings` 能让某 `value > 0` 候选可付"（`findTuningUnlock`，**与弃牌资格无关**）；解锁成立**且** `pickTuningCandidate` 选得出一张有资格弃的手牌 ⇒ 调和 + `tuning_unlocks_target`；解锁成立但选不出 ⇒ **弃权**（`choiceIndex = null`，`targetIndex`/`tuningsNeeded` 落诊断值，**不猜**弃哪张、**也不**改写）；否则进第 4 步 |
 * | 4 | 弃权归因：treeChoice 候选是 `declareEnd` ⇒ `end_justified`（`choiceIndex = null` 不变）；是 `elementalTuning` 且 `V* == 0` 且**已证明**任何 `k ≤ K` 都解锁不了 ⇒ `end_unjustified` + `choiceIndex` = slate 里 index 最小的 `declareEnd`（P3 的改写动作；slate 无 declareEnd ⇒ `choiceIndex` 仍为 `null`）；其它/找不到 ⇒ `abstain_no_objective`（`choiceIndex = null`） |
 *
 * Step 3 第二条里"被解锁的目标"在**非 effectless 的全体候选**上找（不限于 `P`）：
 * `V* == 0` 意味着当前没**有任何** `value > 0` 的候选可付，所以那个目标必然在 `P` 之外
 * （多半是"现在不可付、调和后才可付"的那一个）。
 *
 * P3 的两处新口径（§8-P3）：**弃牌三优先级**（见 `pickTuningCandidate`，③的份数来源 =
 * `selfHandDefIds`）与 **`end_unjustified` 的 declareEnd 改写**。P1 既有行为
 * （`V* > 0` 臂、可付性、有效伤害、弃权归因）不变。
 */
export function planSpend(input: SpendInput, config?: SpendConfig): SpendPlan {
  try {
    return planSpendCore(input, config)
  } catch {
    let slateCount = 0
    try {
      slateCount = Array.isArray(input?.slate) ? input.slate.length : 0
    } catch {
      slateCount = 0
    }
    return abstainPlan(slateCount)
  }
}

function planSpendCore(input: SpendInput, config?: SpendConfig): SpendPlan {
  const slate: readonly SpendCandidate[] = Array.isArray(input?.slate) ? input.slate : []
  const dice: readonly DiceType[] = Array.isArray(input?.selfDice) ? input.selfDice : []
  /** 己方手牌 defId 列表（调和份数上界 + ③的副本数来源；两者同一份入参） */
  const handDefIds: readonly number[] = Array.isArray(input?.selfHandDefIds) ? input.selfHandDefIds : []
  const handCount = handDefIds.length
  const activeElement: DiceType | null =
    typeof input?.activeElement === "number" && Number.isFinite(input.activeElement)
      ? input.activeElement
      : null
  const treeChoiceIndex = input?.treeChoiceIndex
  const maxTunings = Math.max(0, Math.floor(finiteOr(config?.maxTunings, DEFAULT_SPEND_MAX_TUNINGS)))
  const minValueForOverride = finiteOr(config?.minValueForOverride, DEFAULT_SPEND_MIN_VALUE_FOR_OVERRIDE)
  const handFloor = Math.max(0, Math.floor(finiteOr(config?.handFloor, DEFAULT_SPEND_HAND_FLOOR)))
  const tuningHandPenalty = Math.max(0, finiteOr(config?.tuningHandPenalty, DEFAULT_SPEND_TUNING_HAND_PENALTY))
  const latePlayPenalty = Math.max(0, finiteOr(config?.latePlayPenalty, DEFAULT_SPEND_LATE_PLAY_PENALTY))
  /** 本回合收益项：0 值 playCard 记 -latePlayPenalty（口径见 isLatePlayZeroPlayCard 注释） */
  const thisTurnValueOf = (candidate: SpendCandidate): number =>
    valueOf(candidate) - (isLatePlayZeroPlayCard(candidate) ? latePlayPenalty : 0)

  // Step 1 — 可付集 + 诊断计数
  const excluded = { effectless: 0, unpayable: 0, zeroValue: 0 }
  /** 非 effectless 的候选（Step 3 第二条的解锁搜索面） */
  const considered: SpendCandidate[] = []
  /** P */
  const payable: SpendCandidate[] = []
  for (const candidate of slate) {
    // 畸形候选（非对象 / 下标非有限值）无法回给引擎 ⇒ 视作不可用，计入 unpayable
    if (!candidate || typeof candidate !== "object" || !Number.isFinite(candidate.index)) {
      excluded.unpayable += 1
      continue
    }
    if (isEffectless(candidate)) {
      excluded.effectless += 1
      continue
    }
    considered.push(candidate)
    if (!payableOf(candidate.demand, dice)) {
      excluded.unpayable += 1
      continue
    }
    payable.push(candidate)
    // 可付但零值：进 P，但撑不起 Step 3 的 V*（declareEnd / 调和 / switchActive 天然落这里）
    if (valueOf(candidate) <= 0) excluded.zeroValue += 1
  }
  /** late-play 两项价值扩展的可观测口径（缺省全 0 ⇒ 旧产物形状不变） */
  const latePlayDiagnostics = {
    /** 被 A 类本回合收益项记成负值的可付候选数（0 值 playCard，不含 effectless） */
    zeroValuePlayCards: payable.filter((candidate) => isLatePlayZeroPlayCard(candidate)).length,
    /** 调和机会成本项本次施加的收益门槛（0 = 未触发） */
    tuningHandPenalty: 0,
  }
  // `latePlay` 只在**有信号**时落键（两项都 0 ⇒ 不落）：旧产物形状与既有断言逐字节不变，
  // 只有真正触发 late-play 两项价值扩展的批次才多出这个键。
  const latePlaySignal = latePlayDiagnostics.zeroValuePlayCards > 0 || latePlayDiagnostics.tuningHandPenalty > 0
  const diagnostics = {
    payableCount: payable.length,
    slateCount: slate.length,
    excluded,
    ...(latePlaySignal ? { latePlay: latePlayDiagnostics } : {}),
  }

  // Step 2 — V*
  let bestPayableValue = 0
  for (const candidate of payable) {
    const value = thisTurnValueOf(candidate)
    if (value > bestPayableValue) bestPayableValue = value
  }

  // Step 3 第一条 — 有正值可付动作 ⇒ 直接接管
  if (payable.length > 0 && bestPayableValue >= minValueForOverride) {
    let best = payable[0]
    for (let i = 1; i < payable.length; i++) {
      if (isBetterChoice(payable[i], best, thisTurnValueOf)) best = payable[i]
    }
    return {
      choiceIndex: best.index,
      reason: "payable_positive_value",
      targetIndex: best.index,
      bestPayableValue,
      tuningsNeeded: 0,
      handCost: 0,
      diagnostics,
    }
  }

  // Step 3 第二条 — 无正值可付动作时，看"用 k 张手牌调和能否解锁一个正值目标"
  //
  // P3 起本臂拆成两个**独立**问题（口径见 `findTuningUnlock` 头注）：
  // (a) 可达性事实 = `findTuningUnlock`（"这次调和值不值"）；
  // (b) 弃牌资格 = `pickTuningCandidate`（"规划器有没有资格替树做这次调和"）。
  // 只有 (a) 成立**且** (b) 选得出一张牌时才接管；(a) 不成立才有资格走 Step 4 的
  // `tuning_unjustified` 改写；(b) 不成立而 (a) 成立 ⇒ 弃权（不猜弃哪张），
  // **且不执行**改写（这次调和并非"没用"）。
  //
  // 前置守卫沿用 P1 口径：slate 里得有可选的调和候选（没有 = 本拍根本调不了）；
  // 候选面 = `considered`（非 effectless 的全体候选），与 P1 的 `smallestIndexTuning` 同面
  // ——引擎只会把付得起的动作标 VALID，故这里不额外做可付过滤（P1 行为一个字符不变）。
  const tuningCandidates = considered.filter((candidate) => actionCaseOf(candidate) === "elementalTuning")
  /** 调和臂是否真的跑过 ⇒ 走到 Step 4 时才能说"任何 k ≤ K 都解锁不了" */
  let noUnlockProved = false
  /** 调和机会成本项的诊断口径（0 = 没触发；> 0 = 本次调和解锁额外要清的收益门槛） */
  let tuningHandPenaltyApplied = 0
  if (bestPayableValue === 0 && activeElement !== null && tuningCandidates.length > 0) {
    const unlock = findTuningUnlock(dice, considered, activeElement, maxTunings, handCount)
    // late-play §5 第二项：手牌低 + 存在未付得起的正值需求 ⇒ 烧牌成本 > 0，
    // 解锁值必须先清掉这笔成本才算「值得」；清不过 ⇒ 按「解锁不成立」处理（可走 Step 4 改写）。
    const handPenalty = unlock === null
      ? 0
      : tuningHandCostOf({
          handCount,
          k: unlock.k,
          handFloor,
          hasUnpaidPositiveDemand: hasUnpaidPositiveDemandOf(considered, dice),
          penalty: tuningHandPenalty,
        })
    const unlockClearsCost = unlock === null
      ? false
      : thisTurnValueOf(unlock.candidate) - handPenalty >= minValueForOverride
    if (unlock !== null) tuningHandPenaltyApplied = handPenalty
    if (unlock !== null && unlockClearsCost) {
      const tuning = pickTuningCandidate(tuningCandidates, input?.planReferencedDefIds, handDefIds)
      if (tuning !== undefined) {
        return {
          choiceIndex: tuning.index,
          reason: "tuning_unlocks_target",
          targetIndex: unlock.candidate.index,
          bestPayableValue,
          tuningsNeeded: unlock.k,
          handCost: unlock.k,
          diagnostics:
            handPenalty > 0
              ? { ...diagnostics, latePlay: { ...latePlayDiagnostics, tuningHandPenalty: handPenalty } }
              : diagnostics,
        }
      }
      // 解锁成立、但**没有一张有资格弃的手牌** ⇒ 弃权（不猜）。归因沿用 Step 4 口径
      // （树选了调和 ⇒ `end_unjustified`），但 `choiceIndex` 保持 `null`：Step 4 的
      // declareEnd 改写**不适用**（"这次调和没用"这个前提不成立）。
      // `targetIndex` / `tuningsNeeded` 仍落诊断值（trace 不落键，只在单测里可观测）。
      return {
        choiceIndex: null,
        reason: attributeAbstention(slate, treeChoiceIndex),
        targetIndex: unlock.candidate.index,
        bestPayableValue,
        tuningsNeeded: unlock.k,
        handCost: 0,
        diagnostics,
      }
    }
    // unlock 为 null（任何 k 都解锁不了）或解锁值清不过机会成本 ⇒ 都是「这次调和没价值」
    // 的同一种结论，统一置 noUnlockProved，让 Step 4 的 tuning_unjustified 改写可用。
    noUnlockProved = true
  }

  // Step 4 — 弃权归因；P3：`tuning_unjustified` 的**改写动作**
  const reason = attributeAbstention(slate, treeChoiceIndex)
  if (reason === "end_unjustified" && bestPayableValue === 0 && noUnlockProved) {
    // 树选了调和、V* == 0、且任何 k ≤ K 都解锁不了正值目标 ⇒ 这次调和在目标函数里
    // **0 值**，declareEnd 至少保住手牌（§8-P3）。风险：调和也可能解锁**0 值铺场牌**
    // （支持区/召唤物/装备在伤害目标函数里恒 0），方案 §5 已注明、由 operator 开关
    // （`tuning_unjustified`，缺省关）承担。
    // `end_justified`（treeCase = declareEnd）**保持** `choiceIndex = null` 不变。
    const end = smallestIndexOfCase(slate, "declareEnd")
    if (end !== undefined) {
      return {
        choiceIndex: end.index,
        reason: "end_unjustified",
        targetIndex: end.index,
        bestPayableValue,
        tuningsNeeded: 0,
        handCost: 0,
        diagnostics,
      }
    }
  }

  // Step 4 — 弃权 + 归因
  return {
    choiceIndex: null,
    reason,
    targetIndex: null,
    bestPayableValue,
    tuningsNeeded: 0,
    handCost: 0,
    diagnostics,
  }
}
