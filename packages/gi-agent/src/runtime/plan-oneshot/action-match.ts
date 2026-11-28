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
 * ActionSpecV1 → RpcAction（proto Action）匹配。
 *
 * 硬过滤：action_case / skill_type / skill_def_id / target / damage_min / kills /
 * card_tag / card_def_id / require_tag；软偏好：prefer_reaction（只影响同规则多候选的
 * tie-break，不过滤）。伤害与斩杀信息来自候选自带的 preview。
 *
 * 2026-09-29（调和弃牌规格 P1）：`then.discard`（**仅 elementalTuning**）把"弃哪张牌"
 * 变成可表达、可排序的硬过滤 —— 黑名单 `forbid_*`、白名单并集 `allow_*`、
 * `duplicates_only`（只弃冗余副本）三条腿过滤候选；`prefer` 给出**弃牌先后顺序**
 * （名次越小越先弃，走 `candidateTieBreakScore` 的调和通道，不干扰 preview 伤害维度）。
 * 缺省（无 `discard` 键）⇒ 全部腿不执行，行为与旧产物逐字节一致。上下文需要
 * `selfHandCardDefIds`（己方手牌实体 id → defId）才能把候选的 `removedCardId` 映射成
 * 树能表达的 defId；映射缺位时白名单腿拒绝、黑名单腿不拒（见 tuningDiscardAllowed）。
 *
 * 2026-09-19（费用修正传递 P1，c3）：**无效化候选**（playCard 且 `willBeEffectless`，
 * = core 的 L3 无效化标志：手牌附着 208 / `eventEffectless` tag）默认不匹配——
 * 引擎仍把它们标 VALID（执行时才丢弃），匹配层不挡就会出现"规则命中并白打一张无效牌"。
 * 显式逃生口 = `ActionSpecV1.allow_effectless: true`（默认 false）。thenMiss 分类同口径
 * （见 classifyThenMissKind）。
 *
 * 2026-09-20（P1-5）两处增量：
 * ① **preview 非伤害信息保留**：`damagePreviewsOf` 起额外取 `DamageEM.damage_type` 与
 *    `old_aura`/`new_aura`，并新增并行提取函数 `auraPreviewsOf`（`ApplyAuraEM`）；
 *    `summarizeAction` 据此落增量可选键 `previewDamageType` / `previewAura`——LLM 由此
 *    知道"这一击是什么伤害类型 / 打完后给对手挂什么附着"，而不再只看得到数值。
 * ② **thenMiss 增 `disabled` 良性子类**：同 actionCase 的**全量**候选存在但**全部**
 *    `ActionValidity.DISABLED`（= 被控：冻结/石化/水泡 → `CharacterTag.DISABLE_SKILL`
 *    令引擎产出假候选，core/src/game.ts:987-993）。它此前与缺骰/缺能同桶（availability），
 *    reflect 的 constraint 判据读不到"被控导致技能全废"。归属换算单一来源 =
 *    `thenMissSubsetOf`（执行 disabled 嵌套在 availability 内，换算公式逐字节不变）。
 */

import type { GameData } from "@gi-tcg/core"
import { ActionValidity, type RpcRequest } from "@gi-tcg/typings"
// 动作身份的采集面 schema（唯一真源在 evaluation/search-behavior/action-identity/types.ts）。
// 这里只做**原始读数投影**：目标定义 id / 实体种类 / 区域一律由恢复状态解析，采集器不猜。
import {
  ACTION_IDENTITY_SCHEMA,
  type CapturedActionIdentityV1,
} from "../../evaluation/search-behavior/action-identity/types.js"
import { auraNameOf, ELEMENT_NAMES } from "./fields.js"
import {
  SCORE_FEATURE_NAMES,
  type ActionScoreWeightsV1,
  type ActionSpecV1,
  type PlanValueEntryV1,
  type PlanValuesV1,
  type ScoreFeatureNameV1,
  type TuningDiscardSpecV1,
} from "./game-plan-v1.js"
// L1-3/L1-5 K1b：加权 tie-break 的 `clamp` 特征复用 spend-planner 的 `effectiveDamage`
// （clamp + 斩杀判据的**单一来源**，口径与注释见 spend-planner.ts:171-249）。
// ⚠️ 这里是**刻意的模块环**（spend-planner 也 import 本模块的 damagePreviewsOf /
// isEffectlessCandidate）：两侧都只在函数体内调用对方，且都是函数声明（提升），
// 模块求值期零调用 ⇒ 环安全。不要把这些调用提升到模块作用域。
import { effectiveDamage } from "./spend-planner.js"

export type RpcAction = NonNullable<
  NonNullable<RpcRequest["request"]> & { $case: "action" }
>["value"]["action"][number]

export interface ActionMatchContext {
  gameData: GameData
  /** 对手全部角色的实体 id 集合（preview target 归属判定用） */
  opponentCharacterIds: ReadonlySet<number>
  /** 对手当前出战角色实体 id */
  opponentActiveId: number | undefined
  /** 全场（双方）实体 id → 角色 definition id 映射（数字 target 按 defId 匹配用） */
  defIdByEntityId: ReadonlyMap<number, number>
  /**
   * **己方手牌**实体 id → 卡牌 definition id（2026-09-29 新增，`then.discard` 用）。
   *
   * 调和候选自带的是**手牌实体 id**（`ElementalTuningAction.removed_card_id`，proto/action.proto:48），
   * 而树要表达的是**牌面 defId**（LLM 赛前可知的稳定标识，与 `card_def_id` 同域）——
   * 故需要在匹配上下文里做一次实体 → 定义的映射。同时它也是 `discard.duplicates_only`
   * 的份数来源（同一 defId 在本侧手牌里出现 ≥2 次）。
   *
   * 只含**己方**手牌：对手 `handCard` 在 `exposeState(hide=true)` 下 `definitionId` 恒 0
   * （物理不可见），因此对手侧恒不参与本判据。
   *
   * **必填**（2026-09-29 审计纪律）：缺省可选会让"匹配上下文没接好"退化成"discard 约束
   * 静默消失"——正是本键要修的失败模式。调用方必须显式给出（旧调用点缺这个信息时传空 Map，
   * 语义见 `tuningDiscardAllowed`：解析不出 defId 时白名单腿拒绝、黑名单腿不拒）。
   */
  selfHandCardDefIds: ReadonlyMap<number, number>
  /**
   * 对手**角色实体 id → 当前 HP**（公开信息；L1-3/L1-5 K1b 增量可选键）。
   *
   * 只被 `scoreWeights.clamp === true` 的加权 tie-break（特征 `clamped_damage` /
   * `clamped_kills`）读取，口径与 spend-planner 的 `effectiveDamage` **逐字同源**：
   * 同一目标上的多次 preview 按序递减 clamp 到剩余 HP。**缺省（旧调用点 / 静态回放）
   * ⇒ 不 clamp（退化为裸求和）且不虚增斩杀** —— 与规划器"HP 缺失宁少不多"同口径。
   * 旧路径（未声明 `scoreWeights`）完全不读本键 ⇒ 缺省不改变任何既有行为。
   */
  opponentHp?: ReadonlyMap<number, number>
  /**
   * 计划顶层 `values` 价值表（L1-3/L1-5 K1b 增量可选键；见 `PlanValuesV1`）。
   *
   * 只被加权特征 `declared_value` 读取（隐式权重 0 ⇒ 必须由规则的
   * `scoreWeights.feature` 显式启用）。缺省 = 无价值表 ⇒ 该特征恒 0。
   * 两层组合模式下 = 各层 `values` 的**合并视图**（先出现的层胜出，同一键不叠加；
   * 见 plan-player-io 的 buildMatchContext）——规则级权重仍归各自 `scoreWeights`。
   */
  declaredValues?: PlanValuesV1
}

// ── 技能类型解析（skillDefinitionId → normal_attack/elemental_skill/burst）──

const SKILL_TYPE_NAME: Record<string, "normal_attack" | "elemental_skill" | "burst" | undefined> = {
  normal: "normal_attack",
  elemental: "elemental_skill",
  burst: "burst",
  technique: undefined,
}

export function buildSkillTypeIndex(gameData: GameData): Map<number, "normal_attack" | "elemental_skill" | "burst"> {
  const index = new Map<number, "normal_attack" | "elemental_skill" | "burst">()
  for (const character of gameData.characters.values()) {
    for (const skill of character.skills) {
      const name = skill.skillType ? SKILL_TYPE_NAME[skill.skillType] : undefined
      if (name) index.set(skill.id, name)
    }
  }
  return index
}

// ── preview 摘要 ───────────────────────────────────────────────────────

/**
 * 伤害 preview 读数。P1-5（2026-09-20）起额外保留 `DamageEM.damage_type` 与
 * `old_aura`/`new_aura`（proto/mutation.proto:203-218）——此前只取
 * `{value,targetId,causeDefeated,reactionType}`，LLM 看不到"这一击是什么伤害类型 /
 * 打完后对手的附着变成什么"（元素转换与反应前提都依赖它）。旧四个字段的语义与
 * 相对顺序不变，新增字段纯扩展。
 */
interface DamagePreview {
  value: number
  targetId: number
  causeDefeated: boolean
  reactionType: number
  /** DamageEM.damage_type（proto DamageType：0 physical / 1-7 元素 / 8 piercing / 9 heal） */
  damageType: number
  /** DamageEM.old_aura（proto AuraType；这一击之前目标的附着） */
  oldAura: number
  /** DamageEM.new_aura（proto AuraType；这一击之后目标的附着） */
  newAura: number
}

/**
 * 伤害 preview 逐条读数（`damagesFilterZero` 之后：`value > 0 || causeDefeated`）。
 *
 * 2026-10-03（spend-planner P1）由模块私有**改为导出**（纯增量，不改任何既有行为）：
 * `previewDamageVsOpponent` 只返回聚合标量，而有效伤害需要"**按目标分次**"的原始列表
 * 才能按序对剩余 HP 递减 clamp（方案 `docs/plans/2026-10-03-spend-planner.md` §4.2 /
 * §0.5 勘误 5）。
 */
export function damagePreviewsOf(action: RpcAction): DamagePreview[] {
  const out: DamagePreview[] = []
  for (const p of action.preview) {
    if (p.mutation?.$case === "damage") {
      const d = p.mutation.value
      out.push({
        value: d.value,
        targetId: d.targetId,
        causeDefeated: d.causeDefeated,
        reactionType: d.reactionType as number,
        damageType: d.damageType,
        oldAura: d.oldAura,
        newAura: d.newAura,
      })
    }
  }
  return damagesFilterZero(out)
}

/**
 * `apply_aura` preview 读数（P1-5，2026-09-20）。**并行**提取而非并入 DamagePreview：
 * apply_aura 不携带伤害数值，混进 DamagePreview 会污染 `damagesFilterZero` 与共用它
 * 的三个伤害读数（previewDamageVsOpponent / previewKillsOpponent / previewReactionNames）。
 */
interface AuraPreview {
  /** ApplyAuraEM.element_type（proto DamageType；1-7 = 可附着的元素） */
  elementType: number
  targetId: number
  /** ApplyAuraEM.old_aura / new_aura（proto AuraType） */
  oldAura: number
  newAura: number
}

function auraPreviewsOf(action: RpcAction): AuraPreview[] {
  const out: AuraPreview[] = []
  for (const p of action.preview) {
    if (p.mutation?.$case === "applyAura") {
      const a = p.mutation.value
      out.push({
        elementType: a.elementType,
        targetId: a.targetId,
        oldAura: a.oldAura,
        newAura: a.newAura,
      })
    }
  }
  return out
}

function damagesFilterZero(list: DamagePreview[]): DamagePreview[] {
  return list.filter((d) => d.value > 0 || d.causeDefeated)
}

/** 对对手角色的 preview 总伤害 */
export function previewDamageVsOpponent(action: RpcAction, ctx: ActionMatchContext): number {
  return damagePreviewsOf(action)
    .filter((d) => ctx.opponentCharacterIds.has(d.targetId))
    .reduce((s, d) => s + d.value, 0)
}

/** preview 是否斩杀对手角色 */
export function previewKillsOpponent(action: RpcAction, ctx: ActionMatchContext): boolean {
  return damagePreviewsOf(action)
    .some((d) => d.causeDefeated && ctx.opponentCharacterIds.has(d.targetId))
}

/** preview 中出现的反应名集合（小写，如 "melt"/"swirl_pyro"） */
const REACTION_NAMES: Record<number, string> = {
  101: "melt", 102: "vaporize", 103: "overloaded", 104: "superconduct",
  105: "electro_charged", 106: "frozen",
  107: "swirl_cryo", 108: "swirl_hydro", 109: "swirl_pyro", 110: "swirl_electro",
  111: "crystallize_cryo", 112: "crystallize_hydro", 113: "crystallize_pyro",
  114: "crystallize_electro",
  115: "burning", 116: "bloom", 117: "quicken",
  3001: "lunar_electro_charged", 3002: "lunar_bloom",
}

export function previewReactionNames(action: RpcAction): Set<string> {
  const names = new Set<string>()
  for (const d of damagePreviewsOf(action)) {
    const name = REACTION_NAMES[d.reactionType]
    if (name) names.add(name)
  }
  return names
}

// ── preview 类型/附着短名（P1-5，2026-09-20）────────────────────────────

/**
 * DamageType（proto/enums.proto:53-64）→ 短名。1-7 与 fields.ts 的 `ELEMENT_NAMES`
 * **同序**（两条 proto 枚举按同一元素序编号），故元素短名与 aura 短名同字面。
 */
const DAMAGE_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: "physical", 1: "cryo", 2: "hydro", 3: "pyro", 4: "electro",
  5: "anemo", 6: "geo", 7: "dendro", 8: "piercing", 9: "heal",
}

/**
 * DamageType 数值 → 短名；未知值返回 undefined（调用侧据此**不落键**，绝不渲染
 * `unknown_N` 一类噪声）。渲染/prompt 文案英文，与 digest 其余列同调。
 */
export function damageTypeNameOf(damageType: number): string | undefined {
  return DAMAGE_TYPE_NAMES[damageType]
}

/** 元素短名（只接受 1-7；0=physical/8=piercing/9=heal 不是可附着元素） */
function auraElementNameOf(elementType: number): string | undefined {
  return elementType >= 1 && elementType <= 7 ? DAMAGE_TYPE_NAMES[elementType] : undefined
}

/**
 * AuraType 数值 → 短名（复用 fields.ts 的 `auraNameOf` 单一来源）；`none` 与未知值
 * 返回 undefined（无附着信息可报 ⇒ 不落键）。
 */
function knownAuraNameOf(aura: number): string | undefined {
  const name = auraNameOf(aura)
  return name === "none" || name.startsWith("unknown_") ? undefined : name
}

/**
 * `chosen.previewDamageType` 取数：本动作**有伤害 preview 且类型可命名**时返回短名，
 * 否则 undefined。口径 = **恒落**（含默认 `physical`）而非"仅在与默认不同时落键"——
 * 恒落让消费侧能区分"physical"与"无 preview 读数"两件事，且 physical 本身是决策信息。
 * 多目标时取第一个可命名者（伤害类型由技能/效果决定，逐目标同源）。
 * 取**原始** preview（不过 `damagesFilterZero`）：被护盾/减伤吸收到 0 的一击同样携带
 * 类型信息，正是 LLM 需要知道的"这一击打的是什么伤害"。
 */
function firstPreviewDamageTypeName(action: RpcAction): string | undefined {
  for (const p of action.preview) {
    if (p.mutation?.$case !== "damage") continue
    const name = damageTypeNameOf(p.mutation.value.damageType)
    if (name !== undefined) return name
  }
  return undefined
}

/**
 * `chosen.previewAura` 取数：本动作**有 `apply_aura` preview 且元素可命名**时返回
 * 短名（= 这一击/这张牌打完后附着的元素），否则 undefined（不落键）。
 * 名字优先级 = `element_type`（被执行附着的元素）→ `new_aura`（附着结果，含
 * `cryo_dendro` 复合附着）→ `old_aura`（附着被清除、new=none 时的最后可用读数）。
 */
function firstPreviewAuraName(action: RpcAction): string | undefined {
  for (const a of auraPreviewsOf(action)) {
    const name = auraElementNameOf(a.elementType)
      ?? knownAuraNameOf(a.newAura)
      ?? knownAuraNameOf(a.oldAura)
    if (name !== undefined) return name
  }
  return undefined
}

// ── 无效化（L3）候选判定 ────────────────────────────────────────────────

/**
 * 候选是否为「无效化牌」：playCard 且 `willBeEffectless === true`——core 的 L3 无效化
 * 标志（手牌附着 208 / `eventEffectless` tag），候选**仍是 validity=VALID**、引擎在
 * 执行时才丢弃（见 2026-09-19 费用修正传递方案 §1 A.2）。匹配层（c3）与 fallback
 * （c4）共用本判据，避免两处口径分叉。
 */
export function isEffectlessCandidate(action: RpcAction): boolean {
  const inner = action.action
  if (!inner || inner.$case !== "playCard") return false
  return inner.value.willBeEffectless === true
}

// ── spec 匹配 ──────────────────────────────────────────────────────────

function matchTarget(
  specTarget: string | number,
  targetIds: readonly number[],
  mainTargetId: number | undefined,
  ctx: ActionMatchContext,
): boolean {
  if (specTarget === "opponent.active") {
    const ids = mainTargetId !== undefined ? [mainTargetId, ...targetIds] : targetIds
    return ctx.opponentActiveId !== undefined && ids.includes(ctx.opponentActiveId)
  }
  if (specTarget === "opponent.benched") {
    const ids = mainTargetId !== undefined ? [mainTargetId, ...targetIds] : targetIds
    return ids.some((id) => ctx.opponentCharacterIds.has(id) && id !== ctx.opponentActiveId)
  }
  if (typeof specTarget !== "number") return false
  // 数字 target = 角色 definition id（LLM 赛前可知的稳定标识）。
  // 实体 id 是运行时产生的，这里经 defIdByEntityId 映射后比较，
  // 保证"写 defId 的规则"能命中真实候选。
  const ids = mainTargetId !== undefined ? [mainTargetId, ...targetIds] : targetIds
  return ids.some((id) => ctx.defIdByEntityId.get(id) === specTarget)
}

// ── then.discard（调和弃牌规格，2026-09-29）───────────────────────────────────
//
// 调和候选自带 `removedCardId`（**手牌实体 id**），树要表达的是**牌面 defId**。
// 所以本段是「实体 → 定义」的一次映射 + 三条纯机械判据（黑名单 / 白名单并集 /
// 冗余副本），不含任何数值估计、不读 preview。解析不出 defId（映射缺失）时的方向
// 纪律：**白名单腿拒、黑名单腿不拒**——"只弃这些牌"无法确认时不得放行，
// "绝不弃这些牌"无法确认时不得冤枉（宁漏不误判）。

/** 某卡牌 defId 的实体 tag 集合（小写；卡面数据缺失 ⇒ 空数组） */
function entityTagsOf(defId: number, ctx: ActionMatchContext): string[] {
  return (ctx.gameData.entities.get(defId)?.tags ?? []).map((t) => String(t).toLowerCase())
}

/** 手牌实体 id → 卡牌 defId；解析不出（映射未接 / 非己方手牌）⇒ undefined */
export function handCardDefIdOf(removedCardId: number, ctx: ActionMatchContext): number | undefined {
  return ctx.selfHandCardDefIds.get(removedCardId)
}

/** 某 defId 在本方手牌里的**份数**（`duplicates_only` 腿用；映射为空 ⇒ 0） */
export function handCardCountOf(defId: number, ctx: ActionMatchContext): number {
  let n = 0
  for (const d of ctx.selfHandCardDefIds.values()) if (d === defId) n++
  return n
}

/**
 * `then.discard` 的**硬过滤**腿（纯函数，语义与边界见 `TuningDiscardSpecV1`）：
 * 1. 黑名单（`forbid_def_ids` / `forbid_tags`）优先，命中即拒；
 * 2. 白名单（`allow_def_ids` / `allow_tags`）给出时要求**并集**命中至少一项；
 * 3. `duplicates_only: true` 要求该 defId 在己方手牌里出现 ≥2 张。
 */
export function tuningDiscardAllowed(
  spec: TuningDiscardSpecV1,
  removedCardId: number,
  ctx: ActionMatchContext,
): boolean {
  const defId = handCardDefIdOf(removedCardId, ctx)
  const tags = defId !== undefined ? entityTagsOf(defId, ctx) : []
  // ① 黑名单：解析不出 defId ⇒ 无法命中 ⇒ 不拒（宁漏不误判）
  if (defId !== undefined) {
    if (spec.forbid_def_ids?.includes(defId) === true) return false
    if (spec.forbid_tags?.some((t) => tags.includes(t.toLowerCase())) === true) return false
  }
  // ② 白名单（并集）：给出即要求命中；解析不出 defId ⇒ 拒（"只弃这些牌"无法确认）
  const hasAllow = (spec.allow_def_ids?.length ?? 0) > 0 || (spec.allow_tags?.length ?? 0) > 0
  if (hasAllow) {
    if (defId === undefined) return false
    const okById = spec.allow_def_ids?.includes(defId) === true
    const okByTag = spec.allow_tags?.some((t) => tags.includes(t.toLowerCase())) === true
    if (!okById && !okByTag) return false
  }
  // ③ 冗余副本腿：必须能**证实** ≥2 张（解析不出 ⇒ 拒）
  if (spec.duplicates_only === true) {
    if (defId === undefined) return false
    if (handCardCountOf(defId, ctx) < 2) return false
  }
  return true
}

/**
 * `discard.prefer` 的名次（**越小越先被弃**）：显式列出的 defId 取列表中下标；
 * 未列出者取 `"*"` 的下标（若有），否则取 `prefer.length`（= 排在全表之后）。
 * 无 `"*"` 时未列出的牌**仍可弃**（名次相同 ⇒ 由引擎候选序兜底），
 * 与白名单腿的分工：白名单决定"能不能弃"，prefer 决定"先弃谁"。
 */
export function tuningDiscardRankOf(prefer: readonly (number | "*")[], defId: number): number {
  const i = prefer.indexOf(defId)
  if (i >= 0) return i
  const w = prefer.indexOf("*")
  return w >= 0 ? w : prefer.length
}

/** DiceType 枚举 → 短名（1..7 = 元素，8 = omni；其余 = undefined 不落键） */
function diceTypeNameOf(diceType: number): string | undefined {
  if (diceType >= 1 && diceType <= 7) return ELEMENT_NAMES[diceType - 1]
  return diceType === 8 ? "omni" : undefined
}

/**
 * 判断候选动作是否满足 ActionSpec 的全部硬过滤条件。
 * prefer_reaction 不参与过滤（见文件头注释）。
 */
export function candidateMatchesSpec(
  spec: ActionSpecV1,
  action: RpcAction,
  ctx: ActionMatchContext,
  skillTypeIndex: ReadonlyMap<number, "normal_attack" | "elemental_skill" | "burst">,
): boolean {
  const inner = action.action
  if (!inner || inner.$case !== spec.action_case) return false

  // c3（2026-09-19）无效化过滤：playCard 且 willBeEffectless 的候选默认不匹配
  // （引擎仍标 VALID；不挡 = 规则"命中并白打一张无效牌"）。allow_effectless: true
  // 是显式逃生口（语义 = "就按无效牌打"）。
  if (spec.allow_effectless !== true && isEffectlessCandidate(action)) return false

  // 2026-09-29：调和弃牌规格（仅 elementalTuning）。spec.discard 缺省 ⇒ 本腿整段不执行
  // ⇒ 旧计划行为逐字节不变。
  if (spec.discard !== undefined && inner.$case === "elementalTuning") {
    if (!tuningDiscardAllowed(spec.discard, inner.value.removedCardId, ctx)) return false
  }

  if (spec.skill_type !== undefined) {
    if (inner.$case !== "useSkill") return false
    if (skillTypeIndex.get(inner.value.skillDefinitionId) !== spec.skill_type) return false
  }

  if (spec.skill_def_id !== undefined) {
    if (inner.$case !== "useSkill" || inner.value.skillDefinitionId !== spec.skill_def_id) return false
  }

  if (spec.target !== undefined) {
    if (inner.$case === "useSkill") {
      if (!matchTarget(spec.target, inner.value.targetIds, inner.value.mainDamageTargetId, ctx)) return false
    } else if (inner.$case === "playCard") {
      if (!matchTarget(spec.target, inner.value.targetIds, undefined, ctx)) return false
    } else if (inner.$case === "switchActive") {
      // spec.target 为 defId；switchActive 候选自带 characterDefinitionId，直接比较
      if (typeof spec.target !== "number" || inner.value.characterDefinitionId !== spec.target) return false
    } else {
      return false
    }
  }

  if (spec.damage_min !== undefined) {
    if (previewDamageVsOpponent(action, ctx) < spec.damage_min) return false
  }

  if (spec.kills === true) {
    if (!previewKillsOpponent(action, ctx)) return false
  }

  if (spec.card_def_id !== undefined) {
    if (inner.$case !== "playCard" || inner.value.cardDefinitionId !== spec.card_def_id) return false
  }

  if (spec.card_tag !== undefined || spec.require_tag !== undefined) {
    if (inner.$case !== "playCard") return false
    const tags = (ctx.gameData.entities.get(inner.value.cardDefinitionId)?.tags ?? [])
      .map((t) => String(t).toLowerCase())
    if (spec.card_tag !== undefined && !tags.includes(spec.card_tag.toLowerCase())) return false
    if (spec.require_tag !== undefined && !tags.includes(spec.require_tag.toLowerCase())) return false
  }

  return true
}

// ── thenMiss 四分（2026-09-11 二分；2026-09-13 扩 "preview-filtered"；2026-09-20 扩 "disabled"）──

/**
 * "when 全真但 then 零命中"的机械四分类类型。
 *
 * - `availability`（**良性**）：本决策点的合法候选（validity=VALID，已由引擎过滤）里
 *   **根本不存在** then 所指的动作种类 / 卡 / 技能——例如 `then.card_def_id` 的卡不在手、
 *   `then.skill_def_id` 的技能不属于当前出战角色、`action_case` 类候选为空、
 *   `card_tag`/`require_tag` 的候选里没有一张带该 tag 的牌。这是引擎自身的可用性过滤，
 *   **不是死规则信号**；
 * - `preview-filtered`（**良性/预期**，2026-09-13 新增）：then 带 **preview 类硬过滤**
 *   （`kills: true` / `damage_min`），且**去掉这两个条件后**同类候选里存在命中——
 *   即零命中的唯一原因就是"那一刻的预览（斩杀 / 伤害）不满足"。这是时点/表达力问题，
 *   **不是死规则信号**（与 availability 同为信息行，不得据此收紧 when）；
 * - `disabled`（**良性**，2026-09-20 P1-5 新增，availability 的**子读数**）：同 actionCase
 *   的**全量**候选存在，但**全部** `validity === ActionValidity.DISABLED`——即本侧出战
 *   角色**被控**（冻结/石化/水泡：`CharacterTag.DISABLE_SKILL` 让引擎为每个主动技能产出
 *   一个假候选，core/src/game.ts:987-993），此拍技能整体不可用。语义上它就是"该动作
 *   种类此刻不可用"（与 availability 同族、同样良性），细分出来只为让 reflect 能读到
 *   "被控导致技能全废"这个**可诊断的时点信号**，而不是把它与"计划里根本没有这类动作"
 *   混成一个数。**不得据此收紧 when**；
 * - `constraint`（**死规则信号**）：同种类候选存在，但被 then 自己的过滤条件
 *   （target / card_def_id 之外的 target 类约束）筛光——mapping/约束写错。
 *
 * 判据纪律 = **纯机械、零假阳性优先**（宁漏不错）：只在能 100% 机械判定的情形标
 * availability / preview-filtered / disabled，其余（含一切分不清的情形）一律归 constraint。
 *
 * 依据 ①（availability）：compression-ab-20260911 报告 §5 问题 1 —— `# Rule economy`
 * 要求删掉 `hand.hasCard.X == true` 这类"候选可用性"闸（候选集已被引擎 validity 过滤）后，
 * 每个"手牌无此卡"的决策点都记一次 thenMiss（行为等价，探针爆炸 30~90 倍）；
 * 若不二分，reflect 的"thenMiss 归零"锚点会把修订预算全花在加回被禁的闸上。
 *
 * 依据 ②（preview-filtered）：compression-ab2-20260913 报告 §4.4 问题 2 ——
 * `kills: true` / `damage_min` 的落空是"那一刻打不死"的固有噪声，实测占处理臂 d1
 * constraint 的 88~100%（`global:1` 的 `kills:true` 一项 482~511 次），归 constraint
 * 会产生"死规则"假阳性。
 *
 * 依据 ③（disabled）：mechanism-transmission-audit 报告 §4 P1-5 —— 被控局的技能全废
 * 与"计划里没有这类动作"在读数上不可分，防御/解控类修订缺少锚点。
 */
export type ThenMissKind = "availability" | "preview-filtered" | "disabled" | "constraint"

/**
 * 机械分类单条 thenMiss 规则（调用点：plan-player-io 的 thenMiss 记录处）。
 *
 * 只看候选集的"种类/指名对象是否存在"、"全量候选是否全被控制位禁用"与"去掉 preview
 * 条件后是否还能命中"，**不评估 target 语义、不读 preview 数值**——因此无假阳性。
 *
 * `ctx` = 该决策点的匹配上下文（plan-player-io 的 matchCtx）。只有它能支撑两处判定：
 * ⑤ 候选卡牌的 tag 查询（`gameData.entities`）与 ⑥ 去掉 preview 条件后的重匹配
 * （target 匹配需要 ctx）。缺 `ctx`（或卡面数据不完整）时这两处判不出 → 一律
 * constraint（宁漏不错）。
 *
 * `allCandidates`（P1-5，2026-09-20）= 本决策点的**全量**候选（含 validity ≠ VALID 的
 * 假候选）。`validActions` 已被调用侧按 VALID 过滤，物理上看不到 DISABLED 候选，
 * 故 disabled 判据只能从全量列表读。**缺省（不传）= 现行为**：disabled 分支整体跳过，
 * 分类结果与 2026-09-19 版逐字节一致（旧调用点/旧测试不受影响）。
 *
 * 2026-09-19（P1，c3）：`sameCase` 与 `candidateMatchesSpec` 同口径——`allow_effectless`
 * 非 true 时**排除无效化候选**（playCard 且 willBeEffectless）。因此"钉死某张卡、但该卡
 * 此刻被无效化"的落空归 **availability（良性）**，语义 = "该卡此刻不可有效打出"，与引擎
 * 可用性过滤同列，而不是把责任推给 when/约束（constraint 的假阳性）。
 *
 * 2026-09-29：`then.discard`（调和弃牌规格）**是一条规则自身的过滤条件**，故它把候选筛光
 * 时落 **constraint**（走 ⑤/⑥ 之后的兜底返回）——语义正确："这一拍没有一张手牌符合你写的
 * 弃牌约束"。**这是刻意的**：`sameCase` 只按 action_case 取集合、不套用 discard 腿，所以不
 * 会把它误判成 availability（引擎没给候选）。反过来说，读到调和规则的 constraint-miss 时，
 * 含义就是"手牌里没有可弃的合格牌 ⇒ 该收紧/放宽 discard，或改 when"。
 */
export function classifyThenMissKind(
  spec: ActionSpecV1,
  validActions: readonly RpcAction[],
  skillTypeIndex: ReadonlyMap<number, "normal_attack" | "elemental_skill" | "burst">,
  ctx?: ActionMatchContext,
  allCandidates?: readonly RpcAction[],
): ThenMissKind {
  const effectlessAllowed = spec.allow_effectless === true
  const sameCase = validActions.filter((action) =>
    action.action?.$case === spec.action_case && (effectlessAllowed || !isEffectlessCandidate(action)))
  // ⓪ disabled（P1-5，2026-09-20）：同 actionCase 的**全量**候选存在但**全部** DISABLED
  //    （被控：冻结/石化/水泡 ⇒ core 用假候选表达"该技能此拍不可用"）。良性，且必须
  //    **先于** availability 判定——全 DISABLED 时 sameCase 必为空，① 会先返回 availability。
  //    部分 DISABLED + 部分其它 invalid（如 NO_DICE）⇒ 不满足"全部"，回落 ① availability。
  if (allCandidates !== undefined) {
    const sameCaseAll = allCandidates.filter((action) =>
      action.action?.$case === spec.action_case && (effectlessAllowed || !isEffectlessCandidate(action)))
    if (sameCaseAll.length > 0 && sameCaseAll.every((action) => action.validity === ActionValidity.DISABLED)) {
      return "disabled"
    }
  }
  // ① then 所指的动作种类在合法候选里根本不存在（如整链无 useSkill / playCard 候选）
  if (sameCase.length === 0) return "availability"
  // ② then 钉死了卡：合法候选里没有该卡（不在手 / 不可支付 → 引擎不产候选）
  if (spec.card_def_id !== undefined) {
    const present = sameCase.some((action) =>
      action.action?.$case === "playCard" && action.action.value.cardDefinitionId === spec.card_def_id)
    if (!present) return "availability"
  }
  // ③ then 钉死了技能：合法候选里没有该技能（不属于当前出战角色 / 不可支付）
  if (spec.skill_def_id !== undefined) {
    const present = sameCase.some((action) =>
      action.action?.$case === "useSkill" && action.action.value.skillDefinitionId === spec.skill_def_id)
    if (!present) return "availability"
  }
  // ④ then 按技能类型指名：合法候选里没有该类型的技能
  if (spec.skill_type !== undefined) {
    const present = sameCase.some((action) =>
      action.action?.$case === "useSkill" && skillTypeIndex.get(action.action.value.skillDefinitionId) === spec.skill_type)
    if (!present) return "availability"
  }
  // ⑤ then 只按类目谓词指名（card_tag / require_tag，无 card_def_id）：合法候选里
  //    没有一张带该 tag 的牌 → 与 card_def_id 同逻辑的可用性缺失（良性）。
  //    卡面 tag 查不到（无 ctx / 实体缺数据 / 非 playCard 候选）→ 判不出，落 constraint。
  if (spec.card_tag !== undefined || spec.require_tag !== undefined) {
    const wanted = [spec.card_tag, spec.require_tag]
      .filter((t): t is string => t !== undefined)
      .map((t) => t.toLowerCase())
    const entities = ctx?.gameData?.entities
    let determined = true
    let present = false
    for (const action of sameCase) {
      if (entities === undefined || action.action?.$case !== "playCard") { determined = false; break }
      const tags = (entities.get(action.action.value.cardDefinitionId)?.tags ?? []).map((t) => String(t).toLowerCase())
      if (wanted.every((w) => tags.includes(w))) { present = true; break }
    }
    if (determined && !present) return "availability"
  }
  // ⑥ preview-filtered：then 带 preview 类硬过滤（kills: true / damage_min），
  //    去掉这两个条件后同类候选里存在命中 ⇒ preview 过滤是零命中的唯一原因。
  //    需要 ctx 才能重匹配（target 判定）——缺 ctx 一律落 constraint（宁漏不错）。
  if ((spec.kills === true || spec.damage_min !== undefined) && ctx !== undefined) {
    const { kills: _kills, damage_min: _damageMin, ...withoutPreview } = spec
    const present = sameCase.some((action) => candidateMatchesSpec(withoutPreview, action, ctx, skillTypeIndex))
    if (present) return "preview-filtered"
  }
  // 其余（种类在但被 target 等约束筛光，或一切分不清的情形）＝ 死规则信号
  return "constraint"
}

/**
 * thenMissKind → trace 子集归属的**单一来源**（P1-5，2026-09-20）。
 *
 * 口径纪律（= 与 constraint 换算的关系，metrics / 换算侧共用，不得各处自行推导）：
 * 既有换算 = `constraint-miss = thenMiss − availability − previewFiltered`（chain-stats.ts /
 * mesh-stats.ts / ablate-criteria.ts 的 thenmiss-split，逐键下界 0）。三个良性子类因此
 * 必须**恰好被减一次**：
 * - `availability` → 计入 availability 子集；
 * - `preview-filtered` → 计入 previewFiltered 子集；
 * - `disabled` → **嵌套在 availability 内**：`availability: true` **且** `disabled: true`。
 *   `thenMissDisabled` 是 availability 的**子读数**（把"被控"细分出来），**不是**并列的
 *   第三个减除项 ⇒ 换算公式逐字节不变（disabled 的每一项已随 availability 被减掉）。
 *   消费侧若要单独读 disabled，直接取 `thenMissDisabled`，**不得**在 constraint 公式里
 *   再减一次（否则把被控落空错误地算成"更少的 constraint"= 双重扣减）。
 * - `constraint` → 不减（它本身就是差值）。
 */
export function thenMissSubsetOf(kind: ThenMissKind): {
  availability: boolean
  previewFiltered: boolean
  disabled: boolean
} {
  switch (kind) {
    case "availability": return { availability: true, previewFiltered: false, disabled: false }
    case "preview-filtered": return { availability: false, previewFiltered: true, disabled: false }
    case "disabled": return { availability: true, previewFiltered: false, disabled: true }
    case "constraint": return { availability: false, previewFiltered: false, disabled: false }
  }
}

/**
 * 同规则多候选的确定性 tie-break 分数（**越大越优**；同分由引擎候选序兜底）：
 * preview 伤害优先，其次偏好反应。
 *
 * 2026-09-29：调和 + `discard.prefer` 走**弃牌名次**通道——名次越小分数越高
 * （`score = -rank`）。调和候选的 preview 伤害恒为 0，故该通道不与既有维度混淆；
 * `prefer` 缺省时逐字节回落既有路径（旧计划行为不变）。
 *
 * L1-3/L1-5 K1b：`then.scoreWeights` **声明时**改走加权和
 * （`score = Σ w_f · value_f`，见 `ActionScoreWeightsV1`），分数分解由
 * `candidateTieBreakBreakdown` 给出（渲染见 evidence-extract 的 formatChosen）。
 * **缺省 ⇒ 下面这段旧路径逐字节不变**（数值与运算顺序都相同）——硬约束（跨代可比性）。
 */
export function candidateTieBreakScore(
  spec: ActionSpecV1,
  action: RpcAction,
  ctx: ActionMatchContext,
): number {
  const breakdown = candidateTieBreakBreakdown(spec, action, ctx)
  if (breakdown !== undefined) return breakdown.score
  const inner = action.action
  if (spec.discard?.prefer !== undefined && spec.discard.prefer.length > 0 && inner?.$case === "elementalTuning") {
    const defId = handCardDefIdOf(inner.value.removedCardId, ctx)
    // 解析不出 defId ⇒ 排最后（候选仍可被选中，只是名次最低）。rank 0 显式返回 0
    // 而不是 `-0`（避免把负零带进任何序列化/比较面）。
    const rank = defId === undefined ? spec.discard.prefer.length + 1 : tuningDiscardRankOf(spec.discard.prefer, defId)
    return rank === 0 ? 0 : -rank
  }
  let score = previewDamageVsOpponent(action, ctx)
  if (spec.prefer_reaction && spec.prefer_reaction.length > 0) {
    const reactions = previewReactionNames(action)
    if (spec.prefer_reaction.some((r) => reactions.has(r.toLowerCase()))) {
      score += 0.5
    }
  }
  return score
}

// ── L1-3/L1-5 K1b：加权 tie-break（声明式，缺省零变化）────────────────────

/** 单个特征的分数分解项（渲染序 = `SCORE_FEATURE_NAMES` 序） */
export interface TieBreakTerm {
  feature: ScoreFeatureNameV1
  weight: number
  value: number
  contribution: number
}

/**
 * 加权 tie-break 的分数分解（`chosen.scoreBreakdown` 的载荷，也是渲染的单一来源）。
 * `terms` 只含**权重非 0** 的特征（未声明的特征不进分解，避免噪声）；`score = Σ contribution`。
 */
export interface TieBreakBreakdown {
  mode: "weighted"
  score: number
  terms: TieBreakTerm[]
}

/** 非有限数 ⇒ 取兜底值（运行时防御：validate 已拒非法值，静态回放仍可能喂畸形 JSON；never-throw） */
function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

/** 归一化 `-0`（避免负零进任何序列化/比较面） */
function normalizeZero(n: number): number {
  return n === 0 ? 0 : n
}

/** `requiredCost` 各项 count 之和（语义同 plan-player-io 的 costOf；`chosen.costSum` 与 `cost` 特征同源） */
export function costSumOf(action: RpcAction): number {
  return (action.requiredCost ?? []).reduce((s, r) => s + (r.count ?? 0), 0)
}

/**
 * 调和候选的**弃牌名次项**（`-rank`；= 旧路径调和通道的分数）。非调和候选、
 * `discard.prefer` 缺省/空时返回 0（"名次项不存在"）；defId 解析不出（旧调用点）⇒
 * 与旧路径同值 = `-(prefer.length + 1)`（排最后，候选仍可被选中）。
 */
function tuningRankTermOf(spec: ActionSpecV1, action: RpcAction, ctx: ActionMatchContext): number {
  const inner = action.action
  if (spec.discard?.prefer === undefined || spec.discard.prefer.length === 0) return 0
  if (inner?.$case !== "elementalTuning") return 0
  const defId = handCardDefIdOf(inner.value.removedCardId, ctx)
  const rank = defId === undefined ? spec.discard.prefer.length + 1 : tuningDiscardRankOf(spec.discard.prefer, defId)
  return rank === 0 ? 0 : -rank
}

/** 本动作的**主 defId**（价值表 `defId:` 键的匹配面；`declareEnd` / 解析不出 ⇒ undefined） */
function primaryDefIdOf(action: RpcAction, ctx: ActionMatchContext): number | undefined {
  const inner = action.action
  switch (inner?.$case) {
    case "useSkill": return inner.value.skillDefinitionId
    case "playCard": return inner.value.cardDefinitionId
    case "switchActive": return inner.value.characterDefinitionId
    case "elementalTuning": return handCardDefIdOf(inner.value.removedCardId, ctx)
    default: return undefined
  }
}

/**
 * `GamePlanV1.values` 在本动作上的取值（加权特征 `declared_value`）。
 *
 * 匹配面（`PlanValuesV1` 头注同口径）：
 * - `defId:<n>` 命中主 defId（useSkill/playCard/switchActive/调和弃牌）；
 * - `tag:<t>` 只看**卡牌实体 tag**（`gameData.entities`；大小写不敏感）——playCard 的
 *   卡面与调和弃掉的那张牌；技能没有 tag 面 ⇒ 对 useSkill 恒不命中。
 * - 多键命中 ⇒ **求和**；每项贡献 `value + perDie × costSum`（perDie 缺省 0）。
 * - 畸形项（非对象 / value 非有限数）**跳过**（never-throw；validate 另有硬 issue）。
 */
export function declaredValueOf(action: RpcAction, ctx: ActionMatchContext): number {
  const table = ctx.declaredValues
  if (table === undefined || table === null || typeof table !== "object") return 0
  const primaryDefId = primaryDefIdOf(action, ctx)
  // 合成 ctx / 静态回放的 gameData 可能没有 entities 表（生产 gameData 恒有）——
  // tag 腿此时退化为"无 tag 可匹配"（= []），绝不让价值表读数打断决策路径。
  const entities = (ctx.gameData as { entities?: GameData["entities"] } | undefined)?.entities
  const primaryTags = primaryDefId !== undefined && entities !== undefined ? entityTagsOf(primaryDefId, ctx) : []
  const costSum = costSumOf(action)
  let sum = 0
  for (const [key, rawEntry] of Object.entries(table)) {
    if (rawEntry === null || typeof rawEntry !== "object") continue
    const entry = rawEntry as PlanValueEntryV1
    const base = finiteOr(entry.value, 0)
    const perDie = finiteOr(entry.perDie, 0)
    const hit = key.startsWith("defId:")
      ? primaryDefId !== undefined && key.slice("defId:".length) === String(primaryDefId)
      : key.startsWith("tag:")
        ? primaryTags.includes(key.slice("tag:".length).toLowerCase())
        : false
    if (!hit) continue
    sum += base + perDie * costSum
  }
  return normalizeZero(sum)
}

/**
 * 单个特征的取值（`scoreWeights` 的加权和输入）。
 *
 * 取值只由**特征名 + 动作 + ctx** 决定，与 `clamp` 无关——`clamp` 只决定**哪些特征名
 * 被铺上权重**（`preview_damage` ↔ `clamped_damage` / `kills` ↔ `clamped_kills`）。
 * 因此显式 `feature` 项可以让 clamp 与非 clamp 两条腿**同时**出现（各自独立求和）。
 */
function scoreFeatureValue(
  name: ScoreFeatureNameV1,
  spec: ActionSpecV1,
  action: RpcAction,
  ctx: ActionMatchContext,
  clampOf: () => ClampReading,
): number {
  switch (name) {
    case "preview_damage": return previewDamageVsOpponent(action, ctx)
    case "clamped_damage": return clampOf().value
    case "cost": return costSumOf(action)
    case "kills": return previewKillsOpponent(action, ctx) ? 1 : 0
    case "clamped_kills": return clampOf().kills ? 1 : 0
    case "prefer_reaction": {
      if (!spec.prefer_reaction || spec.prefer_reaction.length === 0) return 0
      const reactions = previewReactionNames(action)
      return spec.prefer_reaction.some((r) => reactions.has(r.toLowerCase())) ? 1 : 0
    }
    case "declared_value": return declaredValueOf(action, ctx)
    case "discard_rank": return tuningRankTermOf(spec, action, ctx)
  }
}

/**
 * `clamp` 两个特征的读数（`effectiveDamage` 的薄封装）。
 *
 * HP 缺省（旧调用点 / 静态回放）⇒ `EMPTY_HP` ⇒ 不 clamp、不虚增斩杀（spend-planner 同口径）。
 * 记忆化只在**单次 `candidateTieBreakBreakdown` 调用内**（同一候选的 `clamped_damage` 与
 * `clamped_kills` 共用一次求值）——不引入任何跨调用的模块级状态（决策路径保持纯函数）。
 */
interface ClampReading { value: number; kills: boolean }
const EMPTY_HP: ReadonlyMap<number, number> = new Map<number, number>()

/** `name` 是否 ∈ 闭特征词表（validate 用同一常量；运行时用它丢弃畸形的显式项） */
export function isScoreFeatureName(name: unknown): name is ScoreFeatureNameV1 {
  return typeof name === "string" && (SCORE_FEATURE_NAMES as readonly string[]).includes(name)
}

/**
 * 加权 tie-break 的**单一实现**（分数 + 分解）。返回 `undefined` ⟺ 该子句**未声明**
 * `scoreWeights`（⇒ 调用方走旧路径，逐字节不变）。
 *
 * 权重解析（隐式 → 显式覆盖）与公式语义见 `ActionScoreWeightsV1` 头注；数值恒等式：
 * `scoreWeights: {}` 在**任意**候选上的分数 = 旧路径分数（`preview + 0.5·reaction`，
 * 调和 + prefer 通道 = `-rank`，后者因调和候选无伤害 preview 而 `preview`/`reaction` 项恒 0）。
 */
export function candidateTieBreakBreakdown(
  spec: ActionSpecV1,
  action: RpcAction,
  ctx: ActionMatchContext,
): TieBreakBreakdown | undefined {
  const declared = spec.scoreWeights as ActionScoreWeightsV1 | undefined
  if (declared === undefined || declared === null || typeof declared !== "object" || Array.isArray(declared)) {
    return undefined
  }
  const weights = new Map<ScoreFeatureNameV1, number>()
  const clampMode = declared.clamp === true
  const damageFeature: ScoreFeatureNameV1 = clampMode ? "clamped_damage" : "preview_damage"
  const killsFeature: ScoreFeatureNameV1 = clampMode ? "clamped_kills" : "kills"
  // ① 隐式权重 = 旧路径的加权化（空 scoreWeights ⇒ 与旧路径同分，见头注恒等式）
  weights.set(damageFeature, finiteOr(declared.damage, 1))
  if (declared.cost !== undefined) weights.set("cost", finiteOr(declared.cost, 0))
  if (declared.killBonus !== undefined) weights.set(killsFeature, finiteOr(declared.killBonus, 0))
  if ((spec.prefer_reaction?.length ?? 0) > 0) weights.set("prefer_reaction", 0.5)
  if (tuningRankChannelApplies(spec, action)) weights.set("discard_rank", 1)
  // ② 显式项按名覆盖隐式权重（不是叠加）
  if (Array.isArray(declared.feature)) {
    for (const item of declared.feature) {
      if (item === null || typeof item !== "object") continue
      const name = (item as { name?: unknown }).name
      if (!isScoreFeatureName(name)) continue
      weights.set(name, finiteOr((item as { weight?: unknown }).weight, 0))
    }
  }
  // ③ 按词表序求和（= 分解的渲染序）。clamp 读数按需惰性求值、单次调用内记忆化。
  let clampReading: ClampReading | undefined
  const clampOf = (): ClampReading =>
    (clampReading ??= effectiveDamage(action, ctx.opponentHp ?? EMPTY_HP, ctx, 0))
  const terms: TieBreakTerm[] = []
  let score = 0
  for (const name of SCORE_FEATURE_NAMES) {
    const weight = weights.get(name)
    if (weight === undefined || weight === 0) continue
    const value = scoreFeatureValue(name, spec, action, ctx, clampOf)
    const contribution = normalizeZero(weight * value)
    terms.push({ feature: name, weight, value, contribution })
    score += contribution
  }
  return { mode: "weighted", score: normalizeZero(score), terms }
}

/**
 * 调和弃牌名次通道是否**适用**（与旧路径的早退判据逐字同源：有 `discard.prefer`
 * 且候选是调和）。用途 = 决定加权模式下 `discard_rank` 的隐式权重是否铺上
 * （rank 恰好为 0 时 `tuningRankTermOf` 也返回 0，无法只靠值判据）。
 */
function tuningRankChannelApplies(spec: ActionSpecV1, action: RpcAction): boolean {
  return spec.discard?.prefer !== undefined
    && spec.discard.prefer.length > 0
    && action.action?.$case === "elementalTuning"
}

/**
 * 候选自带的角色**实体 id** 列表 → 角色 **definitionId** 列表（顺序保持、去重）。
 *
 * 与 `matchTarget` 的数字 target 腿**同一映射源**（`ctx.defIdByEntityId`）：引擎侧是
 * 运行时实体 id，而树（`then.target` / `card_def_id`）与读数（`chosen`）都只能落在
 * defId 域上才可审计、可跨局比对。解析不出的 id（映射未接 / 目标不是角色实体）逐个
 * 丢弃——**宁缺不猜**：落一个错的 defId 会让 reflect 学到错误的归属。
 */
function characterDefIdsOf(targetIds: readonly number[], ctx: ActionMatchContext): number[] {
  const out: number[] = []
  for (const id of targetIds) {
    const defId = ctx.defIdByEntityId.get(id)
    if (defId !== undefined && !out.includes(defId)) out.push(defId)
  }
  return out
}

/**
 * 采集面动作身份（`search-behavior-action/1`）—— RPC 候选的**原始读数投影**。
 *
 * 为什么需要它：实验要求"动作身份可精确对齐"，而旧 `chosen` 只有定义 id 投影（丢非角色
 * 目标、去重目标、丢实例身份）。本函数把 RPC 候选里**引擎已经给出的原始字段**原样搬进
 * 采集面对象：目标实体 id 保持引擎顺序与重复项、主伤害目标、卡牌/角色实例 id、调和弃牌
 * 实例与目标骰面、完整费用构成、自动选骰、快速行动、无效化标记。
 *
 * 明确**不**做的事（契约纪律）：
 * - 不解析定义 id、不判断目标实体种类/区域/位序——那些由恢复状态解析
 *   （`action-identity/resolve.ts` 的 `resolveActionIdentity`）；
 * - 不计算最终 `actionKey`——哈希规则只有 `action-identity` 一处实现；
 * - 不补猜 `callerEntityId`（RPC 的 `useSkill` 没有 caller 字段，由状态解析）。
 *
 * 五类之外（`chooseActive` 等）不属于本实验动作空间 ⇒ 返回 `null`，由采集侧按
 * `missing-action-identity` 处理，不猜成任何一类。
 */
export function capturedActionIdentityOf(action: RpcAction): CapturedActionIdentityV1 | null {
  const inner = action.action
  if (!inner) return null
  const requiredCost = (action.requiredCost ?? []).map((entry) => ({
    type: Number(entry.type),
    count: entry.count,
  }))
  const autoSelectedDice = (action.autoSelectedDice ?? []).map((die) => Number(die))
  const base = {
    schemaVersion: ACTION_IDENTITY_SCHEMA,
    requiredCost,
    autoSelectedDice,
    isFast: typeof action.isFast === "boolean" ? action.isFast : null,
  } as const
  switch (inner.$case) {
    case "useSkill":
      return {
        ...base,
        actionKind: "useSkill",
        skillDefinitionId: inner.value.skillDefinitionId,
        // 顺序与重复项原样保留：排序/合并只有转移等价测试才能主张。
        targetEntityIds: [...inner.value.targetIds],
        mainDamageTargetId: inner.value.mainDamageTargetId ?? null,
      }
    case "playCard":
      return {
        ...base,
        actionKind: "playCard",
        cardDefinitionId: inner.value.cardDefinitionId,
        cardId: inner.value.cardId,
        targetEntityIds: [...inner.value.targetIds],
        willBeEffectless: inner.value.willBeEffectless,
      }
    case "switchActive":
      return {
        ...base,
        actionKind: "switchActive",
        characterId: inner.value.characterId,
        characterDefinitionId: inner.value.characterDefinitionId,
      }
    case "elementalTuning":
      return {
        ...base,
        actionKind: "elementalTuning",
        removedCardId: inner.value.removedCardId,
        targetDice: Number(inner.value.targetDice),
      }
    case "declareEnd":
      return { ...base, actionKind: "declareEnd" }
    default:
      return null
  }
}

/**
 * trace 用的动作摘要。
 *
 * L1-3/L1-5 K1b：第三个参数（可选）= 该动作在命中规则 `scoreWeights` 下的**加权分数分解**
 * （`candidateTieBreakBreakdown` 的返回值）。**只在命中规则声明了 `scoreWeights` 时**由
 * 调用方传入 ⇒ 缺省（旧调用点 / 旧产物）形状逐字节不变（新键 `scoreBreakdown` 不落）。
 */
export function summarizeAction(action: RpcAction, ctx: ActionMatchContext, scoreBreakdown?: TieBreakBreakdown): {
  actionCase: string
  skillDefId?: number
  cardDefId?: number
  targetDefId?: number
  /**
   * 增量可选键（2026-10-23 P0 读数链路批）：`useSkill` 的**主伤害目标**角色 definitionId
   * （= 候选 `mainDamageTargetId` 经 `ctx.defIdByEntityId` 映射；解析不出 ⇒ 不落键）。
   * 与 `targetDefIds`（技能自选目标）分开记：这两个是不同来源的目标，合并会丢信息
   * （审计线一：5948 个技能候选只有 mainDamageTargetId、7 个有 targetIds）。
   */
  mainTargetDefId?: number
  /**
   * 增量可选键（2026-10-22「后台料理 / combatFood」探针批）：`playCard` 候选自带的
   * **目标角色 definitionId 列表**（顺序 = 引擎候选的 `targetIds` 序、已去重；实体 id
   * 经 `ctx.defIdByEntityId` 解析回 defId，与 `then.target` / `card_def_id` 同域）。
   *
   * 此前 `chosen` 对 playCard 只有 `{actionCase, cardDefId, costSum}` ⇒ 计划侧写出的
   * 后台喂养（`then.target` = 后台角色 defId）在 trace 里**读不出喂给了谁**，reflect
   * 无法强化该策略、事后也无法审计（只能翻下一条 stateSignature 的 `303303` 反推）。
   * 普通 food（`.food()`）为**每个未饱腹我方角色**各出一个候选，故本键是这类规则
   * 唯一的"喂给谁"读数（口径见 `then.target` 的 defId 匹配）。
   *
   * **只收解析得出的角色 defId**：解析不出（旧调用点没接 `defIdByEntityId` / 目标不是
   * 角色实体，如支援区满时的顶替目标）⇒ 该 id 丢弃；一个都不剩 ⇒ 不落键
   * （旧产物与旧调用点形状逐字节兼容）。
   *
   * 2026-10-23 P0 起 `useSkill` 的自选目标也落本键（同一取数、同一退化口径；主伤害
   * 目标另见 `mainTargetDefId`）。
   */
  targetDefIds?: number[]
  previewDamage?: number
  /**
   * 增量可选键（2026-09-19 P1，a1）：仅 playCard 且 willBeEffectless 时落 `true`
   * （= 本动作打出的是无效化牌；c3 默认不会选中这类候选，只有 `allow_effectless: true`
   * 或 fallback 全无效放行时才出现）。非无效化候选不落键 ⇒ 旧形状逐字节兼容。
   */
  effectless?: true
  /**
   * 增量可选键（2026-09-19 P1，a1）：`requiredCost` 各项 count 之和，语义同
   * plan-player-io.ts 的 `costOf`（含 ENERGY requirement 的 count）。仅在求和 > 0 时
   * 落键（与 previewDamage 同口径：无该键 = 0/未计），无费用候选形状逐字节不变。
   */
  costSum?: number
  /**
   * 增量可选键（P1-5，2026-09-20）：本动作**第一个伤害 preview** 的 `damage_type` 短名
   * （physical / cryo / hydro / pyro / electro / anemo / geo / dendro / piercing / heal）。
   * **口径 = 有伤害 preview 且类型可命名时恒落**（含默认 `physical`）——恒落让消费侧能
   * 区分"physical"与"无 preview 读数"两件事；类型值不可命名（proto 未来新增枚举）时不落键。
   * 无伤害 preview（旧产物 / 合成 fixture / 纯辅助动作）⇒ 无此键，形状逐字节兼容。
   * 取原始 preview（不做 `damagesFilterZero` 零值过滤）：被护盾/减伤吸收到 0 的一击同样
   * 携带类型信息。渲染见 evidence-extract.ts 的 `formatChosen`。
   */
  previewDamageType?: string
  /**
   * 增量可选键（P1-5，2026-09-20）：本动作 `apply_aura` preview 的附着元素短名
   * （= 这一击/这张牌打完后附着的元素，如 pyro / cryo_dendro）。**仅当存在 apply_aura
   * 且元素可命名时落键**（无该 preview / 无附着信息 ⇒ 不落键，旧产物逐字节兼容）。
   */
  previewAura?: string
  /**
   * 增量可选键（2026-09-29）：**调和实际弃掉的那张牌的 defId**（`then.discard` 的
   * 战绩读数）。取数 = 候选自带的手牌实体 id 经 ctx 的己方手牌映射回定义 id；
   * 解析不出（旧调用点没接手牌映射）⇒ 不落键，旧产物形状逐字节兼容。
   * 语义：这条 trace 从此能回答"它到底扔了什么"——此前只有下一条条目的
   * `infoFlow` 里才间接可见（`-hand[X](tuning)`），而且看不到 defId。
   */
  discardDefId?: number
  /**
   * 增量可选键（2026-09-29）：调和的**目标骰面**短名（cryo/hydro/pyro/electro/anemo/
   * geo/dendro/omni；解析不出 ⇒ 不落键）。引擎决定"把哪枚骰子换成出战角色元素"，
   * 本键是读数、不是控制面（骰面控制的扩展点在 `core/src/utils.ts` 的
   * `applyAutoSelectedDiceToAction`）。
   */
  targetDiceType?: string
  /**
   * 增量可选键（L1-3/L1-5 K1b）：命中规则声明 `scoreWeights` 时，本动作的加权分数分解
   * （哪个特征贡献了多少；渲染见 evidence-extract.ts 的 formatChosen）。
   * **未声明 ⇒ 不落键**（旧产物 / 旧调用点形状逐字节兼容）。
   */
  scoreBreakdown?: TieBreakBreakdown
  /**
   * 采集面动作身份（2026-11-18，搜索行为识别实验 t12）：`search-behavior-action/1`。
   *
   * 五类动作恒落键；它是**原始读数**投影（目标实体 id 保序保重复、实例 id、完整费用、
   * 自动选骰、快速行动、无效化标记），定义 id / 实体种类 / 区域由恢复状态解析，
   * 最终 `actionKey` 由 `action-identity` 统一计算。旧字段全部保留可读。
   */
  actionIdentity?: CapturedActionIdentityV1
} {
  const inner = action.action
  const captured = capturedActionIdentityOf(action)
  const damage = previewDamageVsOpponent(action, ctx)
  const costSum = costSumOf(action)
  // P1-5：preview 的非伤害信息（伤害类型 / 附着元素）。两个取数都是纯读、无副作用。
  const previewDamageType = firstPreviewDamageTypeName(action)
  const previewAura = firstPreviewAuraName(action)
  const base = {
    actionCase: inner?.$case ?? "unknown",
    ...(damage > 0 ? { previewDamage: damage } : {}),
    ...(costSum > 0 ? { costSum } : {}),
    // 新键追加在旧键之后：无新键的动作（绝大多数旧产物）键序与形状逐字节不变
    ...(previewDamageType !== undefined ? { previewDamageType } : {}),
    ...(previewAura !== undefined ? { previewAura } : {}),
    ...(scoreBreakdown !== undefined ? { scoreBreakdown } : {}),
    // 2026-11-18（搜索行为识别实验 t12）：实例级动作身份的采集面对象。
    // 五类动作恒落键（缺失 = 该动作不在本实验动作空间，不应进入 trace）。
    ...(captured !== null ? { actionIdentity: captured } : {}),
  }
  switch (inner?.$case) {
    case "useSkill": {
      // 2026-10-23（P0 读数链路）：技能目标落 defId 域，与 `then.target` 同域才对账
      // （旧口径把 `mainDamageTargetId ?? targetIds[0]` 的**实体编号**写进 targetDefId，
      // 负值、跨局不可比）。主伤害目标经 `ctx.defIdByEntityId` 映射，自选目标复用
      // `characterDefIdsOf`；任一映射失败只丢对应键。`targetDefId` 不再由本分支写，
      // 保留给 `switchActive`（换入角色 defId）。
      const mainTargetDefId = inner.value.mainDamageTargetId !== undefined
        ? ctx.defIdByEntityId.get(inner.value.mainDamageTargetId)
        : undefined
      const targetDefIds = characterDefIdsOf(inner.value.targetIds ?? [], ctx)
      return {
        ...base,
        skillDefId: inner.value.skillDefinitionId,
        ...(mainTargetDefId !== undefined ? { mainTargetDefId } : {}),
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "playCard": {
      // 2026-10-22：把"喂给了谁"落成 defId 读数（实体 id → defId，同 matchTarget 的数字腿）。
      const targetDefIds = characterDefIdsOf(inner.value.targetIds ?? [], ctx)
      return {
        ...base,
        cardDefId: inner.value.cardDefinitionId,
        ...(inner.value.willBeEffectless === true ? { effectless: true as const } : {}),
        ...(targetDefIds.length > 0 ? { targetDefIds } : {}),
      }
    }
    case "switchActive":
      return { ...base, targetDefId: inner.value.characterDefinitionId }
    case "elementalTuning": {
      // 2026-09-29：调和记得住"弃了哪张牌 / 换成什么骰面"（两个键都只在能解析时落，
      // 旧产物与旧调用点形状逐字节不变 → 渲染侧见 formatChosen 的退化分支）。
      const discardDefId = handCardDefIdOf(inner.value.removedCardId, ctx)
      const targetDiceType = diceTypeNameOf(inner.value.targetDice)
      return {
        ...base,
        ...(discardDefId !== undefined ? { discardDefId } : {}),
        ...(targetDiceType !== undefined ? { targetDiceType } : {}),
      }
    }
    default:
      return base
  }
}
