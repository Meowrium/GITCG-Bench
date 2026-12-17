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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * end-phase-projection — `endPhase.ifBothEndNow.*` 的**公开状态投影内核**。
 *
 * 契约来源：docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md
 * 的「场上战术谓词补齐」一节。该字段是**条件预览（非保证）**：假设双方**此刻**立即宣布结束，
 * 只做 0 动作的结束阶段推演。
 *
 * ## 读数口径（上界语义，唯一）
 *
 * {@link projectEndPhaseIfBothEndNow} 返回的 `opponentActiveProjectedHp` 是「对手当前出战角色
 * 在结束阶段结算后血量的**上界**」：
 *
 * - 只计入**可证**的结束阶段伤害（证据判据见 {@link endPhaseFactsOf}）；
 * - 一切只会让实际伤害**变大**的效果（己方增伤 / 对方增伤承伤 / 反应加成之外的元素反应副作用）
 *   不建模——忽略它们只会让真实血量更低，故上界仍然成立；
 * - 一切可能让实际血量**变高**的效果（治疗、护盾、减伤、换走目标、回合结束触发）**必须**能
 *   证明不存在，否则弃权（`unknown`）。这是「未知不得当 0」在此字段上的具体形态：
 *   弃权返回 `unknown` + 原因码，字段求值落 `undefined`（条件恒假），**绝不返回 0**。
 *
 * 于是 `projectedHp <= 0` 是「目标确定会在本次结束阶段被击倒」的**可靠**读数（下界式预览），
 * 而 `projectedHp > 0` 只是「按已知证据看还活着」，不构成存活保证。
 *
 * ## 三条硬边界
 *
 * 1. **只读公开状态**：输入是 {@link EndPhaseProjectionInput}（双方角色血量/上限/附着/状态位/
 *    护盾 + 召唤物/支援/战斗状态/附属实体的 defId）。不读隐藏手牌、不读牌序、不读随机游标；
 *    本模块是纯函数，不存在「同一公开视图 + 不同隐藏信息 ⇒ 不同结论」的形态。
 * 2. **不重复引擎语义**：反应加成复用 `threat.ts` 的 `reactionBonusOnMainTarget`（该表转写自
 *    core `base/reaction.ts` 的 `REACTION_MAP` 与 `skill.ts` 的 `increaseDamageByReaction`）；
 *    冻结（status 106）的「受到火/物理伤害 +2 并移除」按 `data/commons.ts` 该条 definition 建模。
 * 3. **Stage 2 复用同一内核**：{@link endPhaseProjectionInputFromPbView}（Stage 1，玩家视角
 *    Pb 状态）与 {@link endPhaseProjectionInputFromEngineState}（Stage 2，克隆引擎状态）产出
 *    同一输入类型，喂同一个投影函数 ⇒ 求解器与静态字段的读数语义逐字一致，不需要第二套实现。
 */

import type { GameData, GameState } from "@gi-tcg/core"
import { CHARACTER_TAG_DISABLE_SKILL } from "@gi-tcg/typings"
import { buildCardFaceTable } from "./card-face-table.js"
import type { PbViewPlayer, PbViewState } from "./fields.js"
import { reactionBonusOnMainTarget, shieldTotal } from "./threat.js"

// ── 常量（唯一来源，禁止在下游复制）──────────────────────────────────────

/** 冻结 status defId（`@gi-tcg/data` `commons.ts` 106 号；core `builder/reaction.ts` 的 `Frozen`） */
export const FROZEN_STATUS_DEF_ID = 106

/** 冻结的增伤类型（`DamageType.Pyro = 3` / `DamageType.Physical = 0`），与 106 号 definition 一致 */
const FROZEN_BONUS_DAMAGE_TYPES: readonly number[] = [3, 0]

/** 不参与元素附着与反应的伤害类型（与 core `getReaction` 的 early-return 同口径）：物理 0、穿透 8 */
const NON_ELEMENTAL_DAMAGE_TYPES: readonly number[] = [0, 8]

/** 治疗（`DamageType.HEAL`） */
const HEAL_DAMAGE_TYPE = 9

/** 卡面伤害类型名 → `DamageType` 枚举值（`@gi-tcg/typings` 的 gen/enums.ts） */
const DAMAGE_TYPE_BY_NAME: Record<string, number> = {
  Physical: 0, Cryo: 1, Hydro: 2, Pyro: 3, Electro: 4, Anemo: 5, Geo: 6, Dendro: 7, Piercing: 8, Heal: 9,
}

/** 元素名 → `DamageType`（附着比较用；与 `fields.ts` 的 `ELEMENT_NAMES` 同域） */
export const DAMAGE_TYPE_BY_ELEMENT: Record<string, number> = {
  cryo: 1, hydro: 2, pyro: 3, electro: 4, anemo: 5, geo: 6, dendro: 7,
}

// ── 投影输入（公开状态的最小充分面）──────────────────────────────────────

/** 投影输入里的一个**实体**（召唤物 / 支援 / 战斗状态 / 角色附属）。只要 defId。 */
export interface EndPhaseProjectionEntity {
  defId: number
}

/** 投影输入里的一个角色 */
export interface EndPhaseProjectionCharacter {
  /** 引擎内实例 id（Pb 视图 `character.id` / 引擎状态 `character.id`） */
  id: number
  defId: number
  hp: number
  maxHp: number
  /** 已阵亡（引擎 `alive` 取反） */
  defeated: boolean
  /** 附着（`AuraType`：0 none / 1 cryo / 2 hydro / 3 pyro / 4 electro / 7 dendro / 113 cryo_dendro） */
  aura: number
  /** 角色状态位（`CharacterState.tags`，含 `CHARACTER_TAG_DISABLE_SKILL`） */
  tags: number
  /** 该角色身上全部实体（status / equipment / …）的 defId */
  entities: readonly EndPhaseProjectionEntity[]
  /** 受到的护盾合计（角色实体 shield + 出战时的己方 combatStatus shield，与 `shieldTotal` 同源） */
  shield: number
}

/** 投影输入里的一侧 */
export interface EndPhaseProjectionSide {
  /** 出战角色实例 id；缺省 / 该角色已阵亡 ⇒ 弃权 */
  activeCharacterId: number | undefined
  characters: readonly EndPhaseProjectionCharacter[]
  summons: readonly EndPhaseProjectionEntity[]
  supports: readonly EndPhaseProjectionEntity[]
  combatStatuses: readonly EndPhaseProjectionEntity[]
}

/** 投影输入：双方公开状态 */
export interface EndPhaseProjectionInput {
  self: EndPhaseProjectionSide
  opponent: EndPhaseProjectionSide
}

// ── 证据源（EndPhaseFacts）──────────────────────────────────────────────

/**
 * 一个定义的**结束阶段血量效果**证据（判据见 {@link endPhaseFactsOf}）。
 * - `none`：**证否**——该定义在结束阶段不可能改动任何角色血量；
 * - `damage`：**证实**——确定造成且仅造成这一笔字面量伤害；
 * - `unknown`：**未证**——存在任何未定成分。
 */
export type EndPhaseEntityEffect =
  | { readonly kind: "none"; readonly why: string }
  | { readonly kind: "damage"; readonly damageType: number; readonly value: number }
  | { readonly kind: "unknown"; readonly why: string }

/**
 * 结束阶段投影的**证据源**接口（Stage 1 与 Stage 2 共用同一判据）。
 *
 * 做成注入接口而不是直接在投影里读数据的原因：证据形态在两处的获取代价不同——Stage 1 只有
 * `GameData` + 版本数据卡面，Stage 2 手里可能有事后证据。投影内核只依赖这个接口。
 */
export interface EndPhaseFacts {
  /** 该 defId 的结束阶段血量效果证据（未知 defId ⇒ `unknown`，绝不返回 `none`） */
  classify(defId: number): EndPhaseEntityEffect
  /**
   * 该定义是否**可能降低受到的伤害或提供护盾**（目标侧弃权判据）。
   *
   * 为什么必须单独问：`classify` 只回答「结束阶段改不改血量」，而减伤/护盾**不在结束阶段**
   * 也会影响本次投影的精度（护盾吸收、减伤抵扣都会让真实血量高于上界 ⇒ 上界失效）。
   * 未知 defId ⇒ **true**（不可证明无减伤 ⇒ 弃权）。
   */
  mayReduceIncomingDamage(defId: number): boolean
}

/** 一个实体的**结构**证据（来自 `GameData`：实体定义上的触发技能名） */
interface EntityTriggerProfile {
  /** `.on("endPhase")` 触发的技能数（`endPhaseDamage(...)` 恰好贡献 1 条） */
  endPhaseTriggers: number
  /** `.on("roundEnd")` 触发的技能数 */
  roundEndTriggers: number
}

/** `card-face-table` 的最小消费面 */
interface CardFaceLike {
  damage: ReadonlyArray<{ type: string; value: number; endPhase?: boolean }>
  heal: readonly number[]
  dynamic: boolean
  modifierOnly?: true
  reducesDamageTaken?: number
  shieldPoints?: number
}

const FACE_TABLE_CACHE = new Map<string, { get(defId: number): CardFaceLike | undefined } | null>()

/**
 * 取某版本的卡面事实表（`card-face-table.ts`，进程内按版本缓存；源目录不可读 ⇒ `null`）。
 *
 * 为什么允许 `node:fs`：`card-face-table` 的静态扫描是本仓「卡面字面量」的**唯一**真源
 * （fields-lint 第 4 类、threat 的伤害上界都读它）。`@gi-tcg/agent` 不在任何 web 包的依赖
 * 链上（batch-runner 等同一子树的模块本就直读 `node:fs`），故这条依赖不会外溢到浏览器。
 * 取不到时返回 null ⇒ 证据表为空 ⇒ 分类全落 `unknown` ⇒ 字段恒 `undefined`（安全方向）。
 */
function faceTableOf(gameVersion: string | undefined): { get(defId: number): CardFaceLike | undefined } | null {
  const key = gameVersion ?? ""
  if (FACE_TABLE_CACHE.has(key)) return FACE_TABLE_CACHE.get(key) ?? null
  let built: { get(defId: number): CardFaceLike | undefined } | null = null
  try {
    built = buildCardFaceTable({ gameVersion }) as unknown as { get(defId: number): CardFaceLike | undefined }
  } catch {
    built = null
  }
  FACE_TABLE_CACHE.set(key, built)
  return built
}

/**
 * 默认证据源：`GameData` 的**结构**证据（触发技能名）⊕ 版本数据卡面的**字面量**证据。
 *
 * 两条证据缺一不可：只看结构知道「有结束阶段触发」但读不到 `action` 闭包里的数值；只看卡面
 * 知道「有一笔结束阶段字面量伤害」但不知道还挂了几个别的结束阶段触发。
 *
 * `classify` 判据（顺序即优先级，命中即返回）：
 * 1. defId 在 `GameData` 里查不到 ⇒ `unknown`；
 * 2. 该 defId 在 {@link MODELLED_EFFECTS} 里（投影自己建模的效果，如冻结 106）⇒ 表内结论；
 * 3. 结束阶段与回合结束触发**都为 0** ⇒ `none`（该实体在结束阶段没有可结算技能）；
 * 4. 触发总数 ≠ 1 ⇒ `unknown`（多触发无法逐一证明）；
 * 5. 唯一触发在**回合结束**（`onRoundEnd`，在抽牌之后结算）：卡面查不到 ⇒ `unknown`；
 *    卡面显示整块**没有伤害/治疗调用**且不是纯增益源 ⇒ `none`（`oneDuration` / 用量到期的
 *    dispose 属这一类）；其余 ⇒ `unknown`（本投影不建模该时点）；
 * 6. 卡面表不可用 / 查不到该 defId ⇒ `unknown`；
 * 7. 卡面存在**非字面量**伤害或治疗成分（`dynamic`）⇒ `unknown`；
 * 8. 卡面有**治疗**字面量 ⇒ `unknown`（`heal` 字面量没有「结束阶段」归属标记，无法归因）；
 * 9. 卡面只有**一段**伤害字面量且被标为 `endPhase` ⇒ `damage`（**唯一证实形态**）；
 * 10. 卡面**没有**伤害字面量且不是纯增益源 ⇒ `none`（整块没有任何伤害/治疗调用）；
 * 11. 其余（多段字面量 / 有伤害但都未被标为 endPhase / 纯增益源）⇒ `unknown`。
 *
 * 第 9 条为什么是唯一证实形态：`card-face-table` 的 `endPhase` 标记**只**来自
 * `.endPhaseDamage(...)` / `c.endPhaseDamage(...)`，而 builder 里 `endPhaseDamage` 就是
 * 「无条件 `.on("endPhase").damage(type, value)`」（见 `core/builder/entity.ts`）——没有 filter。
 * 反过来，手写 `.on("endPhase").do(…)` 里的 `.damage(...)` 不带该标记，因此不会被误当成
 * 可证实的结束阶段伤害（宁可弃权）。
 *
 * **陷阱（实测，勿改回卡面 hint 推断）**：当前版本数据里有 17 个实体的可见卡面 hint
 * （`hintIcon` + 数字 `hintText`）与源码字面量不一致（例如 112082 的 hint 是「2 点草伤」，
 * 而它的四段伤害字面量都不属于结束阶段）。hint 是展示字段，不是规则事实，**不得**作为证据。
 */
export function endPhaseFactsOf(
  gameData: GameData | PlanFieldGameDataLike | undefined,
  opts: { gameVersion?: string } = {},
): EndPhaseFacts {
  const profiles = new WeakMap<object, Map<number, EntityTriggerProfile>>()
  const table = faceTableOf(opts.gameVersion)

  const profileOf = (defId: number): EntityTriggerProfile | undefined => {
    const data = gameData as object | undefined
    if (!data) return undefined
    let map = profiles.get(data)
    if (map === undefined) {
      map = new Map()
      const entities = (gameData as PlanFieldGameDataLike | undefined)?.entities
      if (entities !== undefined && typeof (entities as { entries?: unknown }).entries === "function") {
        for (const [id, raw] of entities as ReadonlyMap<number, unknown>) {
          const skills = (raw as { skills?: unknown })?.skills
          if (!Array.isArray(skills)) continue
          let endPhaseTriggers = 0
          let roundEndTriggers = 0
          for (const skill of skills) {
            const triggerOn = (skill as { triggerOn?: unknown })?.triggerOn
            if (triggerOn === "onEndPhase") endPhaseTriggers++
            else if (triggerOn === "onRoundEnd") roundEndTriggers++
          }
          map.set(id, { endPhaseTriggers, roundEndTriggers })
        }
      }
      profiles.set(data, map)
    }
    return map.get(defId)
  }

  const faceOf = (defId: number): CardFaceLike | undefined => table?.get(defId)

  const effectCache = new Map<number, EndPhaseEntityEffect>()
  const reductionCache = new Map<number, boolean>()

  const classify = (defId: number): EndPhaseEntityEffect => {
    const cached = effectCache.get(defId)
    if (cached !== undefined) return cached
    const out = classifyEffect(profileOf, faceOf)(defId)
    effectCache.set(defId, out)
    return out
  }

  return {
    classify,
    mayReduceIncomingDamage(defId: number): boolean {
      const cached = reductionCache.get(defId)
      if (cached !== undefined) return cached
      const face = faceOf(defId)
      // 卡面查不到 ⇒ 不可证明无减伤/护盾 ⇒ true（弃权方向）
      const out = face === undefined
        || face.reducesDamageTaken !== undefined
        || face.shieldPoints !== undefined
      reductionCache.set(defId, out)
      return out
    },
  }
}

/** `endPhaseFactsOf` 接受的最小 `GameData` 面（避免把 core 的整个类型拖进签名） */
export interface PlanFieldGameDataLike {
  entities?: ReadonlyMap<number, unknown>
}

/** 判据 2 的 `why`（`fields.ts` 的 `willTrigger` 用它区分「证否」与「有触发但证不出结算」） */
export const NO_END_PHASE_TRIGGER_WHY = "no-end-phase-trigger"

/**
 * 本投影**自己建模**的实体效果表（这些 defId 不走通用判据，直接判 `none`）。
 *
 * 为什么需要显表：判据是机械的（触发技能名 + 卡面字面量），而少数实体的血量效果写在
 * builder 的**化简形态**里，机械判据读不出「已经在别处被建模」这件事。
 *
 * - `106` 冻结：`data/commons.ts` 的 `status(106).oneDuration().tags("disableSkill")
 *   .on("increaseDamaged", …).increaseDamage(2).dispose()`。机械判据只能看到 1 条
 *   `onRoundEnd` 触发（`oneDuration` 的到期 dispose）与「纯增益源」标记，于是会判 `unknown`；
 *   而它的血量效果（受到火/物理伤害 +2 并一次性移除）已经由
 *   {@link projectEndPhaseIfBothEndNow} 的冻结建模逐笔算清，故这里显式判 `none`。
 *   改冻结数值时必须同时改投影的 `FROZEN_BONUS` 分支（两处同源，见该分支注释）。
 */
const MODELLED_EFFECTS: ReadonlyMap<number, EndPhaseEntityEffect> = new Map([
  [FROZEN_STATUS_DEF_ID, { kind: "none", why: "modelled:frozen" }],
])

/** 判据本体（与 {@link endPhaseFactsOf} 的文档逐条对应；抽出以便单测直接喂结构/卡面桩） */
export function classifyEffect(
  triggerProfileOf: (defId: number) => EntityTriggerProfile | undefined,
  faceOf: (defId: number) => CardFaceLike | undefined,
): (defId: number) => EndPhaseEntityEffect {
  return (defId: number): EndPhaseEntityEffect => {
    const profile = triggerProfileOf(defId)
    if (profile === undefined) return { kind: "unknown", why: `def-unknown:${defId}` }
    const modelled = MODELLED_EFFECTS.get(defId)
    if (modelled !== undefined) return modelled
    const total = profile.endPhaseTriggers + profile.roundEndTriggers
    if (total === 0) return { kind: "none", why: NO_END_PHASE_TRIGGER_WHY }
    if (total !== 1) return { kind: "unknown", why: `multi-trigger:${defId}` }
    if (profile.roundEndTriggers === 1) {
      // 回合结束触发：只有能证明「整块没有任何伤害/治疗调用，也不是纯增益源」才判 HP 中立
      // （`oneDuration` / `usage` 到期的 dispose 是这一类的绝大多数）。其余一律未证。
      const face = faceOf(defId)
      if (face === undefined) return { kind: "unknown", why: `round-end-no-card-face:${defId}` }
      if (face.damage.length === 0 && face.heal.length === 0 && !face.dynamic && face.modifierOnly !== true) {
        return { kind: "none", why: "round-end-no-hp-effect" }
      }
      return { kind: "unknown", why: `round-end-trigger:${defId}` }
    }
    const face = faceOf(defId)
    if (face === undefined) return { kind: "unknown", why: `no-card-face:${defId}` }
    if (face.dynamic) return { kind: "unknown", why: `dynamic:${defId}` }
    if (face.heal.length > 0) return { kind: "unknown", why: `heal:${defId}` }
    const segments = face.damage
    if (segments.length === 1 && segments[0].endPhase === true) {
      const type = DAMAGE_TYPE_BY_NAME[segments[0].type]
      if (type === undefined) return { kind: "unknown", why: `damage-type:${defId}` }
      // 治疗型「伤害」段（`endPhaseDamage(DamageType.Heal, n)`）同样落治疗口径 ⇒ 不可证
      if (type === HEAL_DAMAGE_TYPE) return { kind: "unknown", why: `heal-end-phase:${defId}` }
      return { kind: "damage", damageType: type, value: segments[0].value }
    }
    if (segments.length === 0 && face.modifierOnly !== true) {
      return { kind: "none", why: "no-damage-literal" }
    }
    return { kind: "unknown", why: `unattributed-damage:${defId}` }
  }
}

// ── 投影结果 ───────────────────────────────────────────────────────────

/** 弃权原因码（可机读，供 trace / lint 归因） */
export interface EndPhaseUnknownReason {
  readonly code:
    | "no-active"
    | "entity-unknown"
    | "shielded"
    | "may-reduce-damage"
    | "order-sensitive"
  readonly detail: string
}

/** 一笔被计入的结束阶段伤害（证据行；trace 可直接落盘） */
export interface EndPhaseDamageEvidence {
  /** 来源实体 defId */
  readonly sourceDefId: number
  readonly damageType: number
  /** 字面量基础伤害（未含反应/冻结加成） */
  readonly value: number
  /** 该笔结算时附加的加成（反应 + 冻结），已并入 `applied` */
  readonly bonus: number
  /** 该笔实际计入的伤害 */
  readonly applied: number
}

/** 投影结果：给值（含证据）或弃权（含原因码）——**没有第三种形态，也绝不给 0 兜底** */
export type EndPhaseProjection =
  | {
      readonly status: "projected"
      /** 对手当前出战角色血量的**上界**（见文件头「读数口径」） */
      readonly opponentActiveProjectedHp: number
      /** 被投影角色的实例 id（调用方据此确认「同一个角色」） */
      readonly opponentActiveId: number
      /** 计入的伤害证据（序 = 结算序） */
      readonly evidence: readonly EndPhaseDamageEvidence[]
    }
  | {
      readonly status: "unknown"
      readonly reason: EndPhaseUnknownReason
    }

// ── 投影内核 ───────────────────────────────────────────────────────────

/**
 * 投影：假设**双方此刻立即宣布结束**（0 动作），按公开状态推演结束阶段的确定性伤害。
 *
 * 只有满足下列**全部**条件才返回 `projected`，否则返回 `unknown` + 原因码：
 *
 * 1. 对手方存在一个存活且被标为出战的角色（`no-active`）；
 * 2. 双方全部实体（召唤物 / 支援 / 战斗状态 / 角色附属）的结束阶段血量效果都已判为
 *    `none` 或 `damage`（`entity-unknown`）。对手侧实体的 `damage` 打在我方出战角色身上，
 *    不改变对手出战角色的血量，故只作证据记录、不并入上界；
 * 3. 对手出战角色当前护盾合计为 0（`shielded`）；对手侧任何实体只要**可能**减伤或提供护盾
 *    即弃权（`may-reduce-damage`）——这类效果会让真实血量高于上界；
 * 4. 反应只允许出现在**最后一笔**（`order-sensitive`）：反应后的附着走向不再影响任何人，
 *    故不需要在本模块里重建附着状态机；多笔连续反应会跨越未建模的附着变化，一律弃权；
 * 5. 冻结（status 106）的「受到火/物理伤害 +2 并一次性移除」按一次性建模，不弃权。
 *
 * 明确**不**包括（写出来是为了防止被读成保证）：双方在结束阶段之前仍可切人/回血/出牌；
 * 结束阶段的出牌与弃置、抽牌、以及回合结束触发（`onRoundEnd`）都不在证据范围内（含
 * `onRoundEnd` 触发的实体一律 `unknown`）。因此本字段只能当**下界式预览**用，
 * 不得当作必杀承诺（提案同一句限定）。
 */
export function projectEndPhaseIfBothEndNow(
  input: EndPhaseProjectionInput,
  facts: EndPhaseFacts,
): EndPhaseProjection {
  const target = findActive(input.opponent)
  if (target === undefined) {
    return { status: "unknown", reason: { code: "no-active", detail: "opponent-active-missing-or-defeated" } }
  }
  if (!(target.hp > 0)) {
    return { status: "unknown", reason: { code: "no-active", detail: "opponent-active-hp-non-positive" } }
  }
  if (target.shield > 0) {
    return { status: "unknown", reason: { code: "shielded", detail: `shield:${target.shield}` } }
  }

  const selfSide = collectSideEffects(input.self, "self", facts)
  if (selfSide.unknown) return { status: "unknown", reason: selfSide.unknown }
  const opponentSide = collectSideEffects(input.opponent, "opponent", facts)
  if (opponentSide.unknown) return { status: "unknown", reason: opponentSide.unknown }

  // 对手侧的减伤/护盾可能性（含「此刻没挂上但能在结束阶段挂上」的形态）：逐实体判，
  // 与 classify 的触发清单无关——减伤效果即使不在结束阶段结算也会影响本次投影精度。
  for (const defId of opponentSide.defIds) {
    if (facts.mayReduceIncomingDamage(defId)) {
      return { status: "unknown", reason: { code: "may-reduce-damage", detail: `opponent:${defId}` } }
    }
  }

  const hits = selfSide.rows.filter(
    (row): row is { defId: number; effect: Extract<EndPhaseEntityEffect, { kind: "damage" }> } =>
      row.effect.kind === "damage",
  )

  const evidence: EndPhaseDamageEvidence[] = []
  let aura = target.aura
  let frozen = target.entities.some((entity) => entity.defId === FROZEN_STATUS_DEF_ID)
  let reactionSeen = false
  let total = 0

  for (let index = 0; index < hits.length; index++) {
    const { defId } = hits[index]
    const { damageType, value } = hits[index].effect
    const isLast = index === hits.length - 1
    let bonus = 0

    // 冻结：受到火元素/物理伤害 +2，并在此后移除（一次性）。先算加成再移除（引擎同序）。
    if (frozen && FROZEN_BONUS_DAMAGE_TYPES.includes(damageType)) {
      bonus += 2
      frozen = false
    }

    const elemental = !NON_ELEMENTAL_DAMAGE_TYPES.includes(damageType)
    if (elemental && aura !== 0 && aura !== damageType) {
      // 反应只允许出现在最后一笔（见头注第 4 条）
      if (!isLast || reactionSeen) {
        return {
          status: "unknown",
          reason: { code: "order-sensitive", detail: `reaction-at:${index}/${hits.length}:${defId}` },
        }
      }
      reactionSeen = true
      bonus += reactionBonusOnMainTarget(aura, damageType)
      aura = 0
    } else if (elemental && aura === 0) {
      aura = damageType
    }

    const applied = value + bonus
    total += applied
    evidence.push({ sourceDefId: defId, damageType, value, bonus, applied })
  }

  return {
    status: "projected",
    opponentActiveProjectedHp: Math.max(0, target.hp - total),
    opponentActiveId: target.id,
    evidence,
  }
}

interface CollectedSideEffects {
  rows: Array<{ defId: number; effect: EndPhaseEntityEffect }>
  /** 该侧出现过的全部 defId（供减伤可能性判据） */
  defIds: number[]
  unknown?: EndPhaseUnknownReason
}

function collectSideEffects(
  side: EndPhaseProjectionSide,
  who: "self" | "opponent",
  facts: EndPhaseFacts,
): CollectedSideEffects {
  const rows: CollectedSideEffects["rows"] = []
  const defIds: number[] = []
  const visit = (defId: number): EndPhaseUnknownReason | undefined => {
    defIds.push(defId)
    const effect = facts.classify(defId)
    rows.push({ defId, effect })
    if (effect.kind === "unknown") {
      return { code: "entity-unknown", detail: `${who}:${defId}:${effect.why}` }
    }
    return undefined
  }
  const groups: ReadonlyArray<readonly EndPhaseProjectionEntity[]> = [
    side.summons,
    side.supports,
    side.combatStatuses,
    ...side.characters.map((character) => character.entities),
  ]
  for (const group of groups) {
    for (const entity of group) {
      const unknown = visit(entity.defId)
      if (unknown) return { rows, defIds, unknown }
    }
  }
  return { rows, defIds }
}

/** 该侧当前出战且存活角色 */
function findActive(side: EndPhaseProjectionSide): EndPhaseProjectionCharacter | undefined {
  if (side.activeCharacterId === undefined) return undefined
  const found = side.characters.find((character) => character.id === side.activeCharacterId)
  if (found === undefined || found.defeated) return undefined
  return found
}

// ── 适配器 1：玩家视角 Pb 状态（Stage 1 / 静态回放）─────────────────────

/**
 * 从**玩家视角 Pb 状态**构造投影输入（Stage 1；`fields.ts` 的 `endPhase.*` 字段走这条）。
 *
 * 取数口径（逐区对应 `core/src/io.ts` 的 `exposeState`）：
 * - 血量/上限/附着/状态位：`character.health` / `maxHealth` / `aura` / `tags`（`tags` 是引擎
 *   自己聚合的 `CharacterTag` 位，`exposeTag` 写入 `CHARACTER_TAG_DISABLE_SKILL`）；
 * - 护盾：`threat.ts` 的 `shieldTotal`（角色实体 + 出战时的己方 combatStatus 合计，单一来源）；
 * - 实体 defId：`character.entity` / `player.summon` / `player.support` / `player.combatStatus`。
 *
 * 对手侧之所以可读：`exposeState` 对**实体**一视同仁地暴露 `definitionId`（只有手牌与牌堆
 * 内容脱敏），血量与附着同样双方可见。
 */
export function endPhaseProjectionInputFromPbView(
  state: PbViewState,
  side: 0 | 1,
): EndPhaseProjectionInput {
  return {
    self: sideFromPbView(state.player[side]),
    opponent: sideFromPbView(state.player[side === 0 ? 1 : 0]),
  }
}

function sideFromPbView(player: PbViewPlayer | undefined): EndPhaseProjectionSide {
  if (!player) {
    return { activeCharacterId: undefined, characters: [], summons: [], supports: [], combatStatuses: [] }
  }
  const characters = (player.character ?? []).map((character) => {
    const isActive = character.id === player.activeCharacterId
    return {
      id: character.id,
      defId: character.definitionId,
      hp: character.health,
      maxHp: character.maxHealth,
      defeated: character.defeated === true,
      aura: character.aura,
      tags: character.tags ?? 0,
      entities: (character.entity ?? []).map((entity) => ({ defId: entity.definitionId })),
      shield: isActive
        ? shieldTotal(player, character)
        : (character.entity ?? []).reduce((sum, entity) => sum + (entity.shield ?? 0), 0),
    }
  })
  return {
    activeCharacterId: player.activeCharacterId,
    characters,
    summons: (player.summon ?? []).map((entity) => ({ defId: entity.definitionId })),
    supports: (player.support ?? []).map((entity) => ({ defId: entity.definitionId })),
    combatStatuses: (player.combatStatus ?? []).map((entity) => ({ defId: entity.definitionId })),
  }
}

// ── 适配器 2：引擎状态（Stage 2 / 回合内求解器）─────────────────────────

/**
 * 从**引擎状态**构造投影输入（Stage 2：`turn-solver.ts` 在克隆状态上推演时，用本函数把
 * 「同一套公开面」喂给 {@link projectEndPhaseIfBothEndNow}，从而保证求解器与静态字段读数
 * 语义一致，不需要第二套实现）。
 *
 * 纪律：调用方只能传**已克隆**的状态；本函数只读、不改写。只读公开可见字段——不读
 * `hands` / `pile`，因此「同一公开视图 + 不同隐藏信息 ⇒ 不同结论」在结构上不可能发生。
 */
export function endPhaseProjectionInputFromEngineState(
  state: GameState,
  side: 0 | 1,
): EndPhaseProjectionInput {
  return {
    self: sideFromEngine(state.players[side]),
    opponent: sideFromEngine(state.players[side === 0 ? 1 : 0]),
  }
}

function sideFromEngine(player: GameState["players"][number] | undefined): EndPhaseProjectionSide {
  if (!player) {
    return { activeCharacterId: undefined, characters: [], summons: [], supports: [], combatStatuses: [] }
  }
  const combatStatusShield = player.combatStatuses.reduce(
    (sum, entity) => sum + (entity.variables.shield ?? 0),
    0,
  )
  const characters = player.characters.map((character) => {
    const ownShield = character.entities.reduce((sum, entity) => sum + (entity.variables.shield ?? 0), 0)
    return {
      id: character.id,
      defId: character.definition.id,
      hp: character.variables.health,
      maxHp: character.variables.maxHealth,
      defeated: !character.variables.alive,
      aura: character.variables.aura,
      tags: character.variables.alive && isSkillDisabledByEntities(character)
        ? CHARACTER_TAG_DISABLE_SKILL
        : 0,
      entities: character.entities.map((entity) => ({ defId: entity.definition.id })),
      shield: character.id === player.activeCharacterId ? ownShield + combatStatusShield : ownShield,
    }
  })
  return {
    activeCharacterId: player.activeCharacterId,
    characters,
    summons: player.summons.map((entity) => ({ defId: entity.definition.id })),
    supports: player.supports.map((entity) => ({ defId: entity.definition.id })),
    combatStatuses: player.combatStatuses.map((entity) => ({ defId: entity.definition.id })),
  }
}

/** 复刻 `core/src/utils.ts` 的 `isSkillDisabled`（角色附属里带 `disableSkill` 标签者） */
function isSkillDisabledByEntities(
  character: GameState["players"][number]["characters"][number],
): boolean {
  return character.entities.some((entity) => entity.definition.tags.includes("disableSkill"))
}

// ── 供 fields.ts 复用的判定小件（避免两处各写一份）──────────────────────

/**
 * 角色「能不能用技能」（引擎 `isSkillDisabled` 的公开面投影）：`CHARACTER_TAG_DISABLE_SKILL`
 * 为 0 即可以。冻结 106 / 眩晕 / 石化等一切带 `disableSkill` 标签的状态都被引擎聚合到该位，
 * 故字段层不需要背状态 defId 表（版本更新新增控制类状态自动生效）。
 *
 * 语义边界：只说「**不能用技能**」。换人、调和、出牌不受该位影响（引擎同理）。
 */
export function canActOfCharacter(character: { tags: number }): boolean {
  return (character.tags & CHARACTER_TAG_DISABLE_SKILL) === 0
}

/** 角色是否被冻结（106 号 status 在其附属里；一次性、回合结束移除） */
export function isFrozenCharacter(character: { entities: readonly EndPhaseProjectionEntity[] }): boolean {
  return character.entities.some((entity) => entity.defId === FROZEN_STATUS_DEF_ID)
}
