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
 * deck-detail — plan:author user prompt 的牌表详情渲染（纯函数，零 I/O）。
 *
 * 技能行带 skill defId（`#17033`）：LLM 写 then.skill_def_id 的取数来源，同类型
 * 多战技角色（纳西妲 17032/17033、纯水精灵 22012/22013）靠它指名具体技能。
 * skillId 由调用方按**名字**对齐（资产技能记录 name → id，与 deck-context 的
 * `skills[].name` 同源），不做顺序猜测，避免同类型多变体错配；对不上就不渲染 id。
 */

import type { GameData } from "@gi-tcg/core"
import type { DeckContext } from "@gi-tcg/llm-deck-analyzer"
import { coreTagsOf, formatCost, oneLine } from "./modules.js"

/** 牌表详情渲染所需上下文（describeDeckDetail 从 DeckContext 截取） */
export type DeckDetailContext = Pick<
  DeckContext,
  "characterFullInfo" | "cards" | "entityDescriptions" | "generatedHandCardDescriptions"
>

/** deck-context 的技能类型展示标签 → 计划 skill_type 词汇（validate.ts SKILL_TYPES；被动/载具原样） */
const SKILL_TYPE_PLAN_NAME: Record<string, string> = {
  普通攻击: "normal_attack",
  元素战技: "elemental_skill",
  元素爆发: "burst",
  被动技能: "passive",
  战技: "technique",
}

/** 卡面伤害项（structural subset of card-face-table 的 CardFaceDamage） */
export interface SkillFaceDamageLike {
  type?: string
  value?: number
  /** 该字面量来自 `.endPhaseDamage(...)`（见 card-face-table 的 CardFaceDamage.endPhase） */
  endPhase?: boolean
}
/** 卡面费用项（structural subset of card-face-table 的 CardFaceCost；`prepared:` 行判「no dice」用） */
export interface SkillFaceCostLike {
  element?: string
  count?: number
}
/** 卡面事实（structural subset of card-face-table 的 CardFaceDef，避免反向依赖） */
export interface SkillFaceLike {
  damage?: readonly SkillFaceDamageLike[]
  damageMax?: number
  damageGuaranteed?: number
  heal?: readonly number[]
  dynamic?: boolean
  /** 可用次数（召唤物标记 `usage N` 的数据源；缺省不标） */
  usage?: number
  /** 字面量费用列表（`prepared:` 行的 `no dice` 判据 = 空列表） */
  costs?: readonly SkillFaceCostLike[]
  /** `.prepared()`（P0-2：该技能由准备状态在下次行动时自动结算、且不产能量） */
  prepared?: boolean
  /**
   * 纯增益源（P1-4）：块内只有增伤/改伤调用、没有 damage/heal 调用点 ⇒ 抑制
   * `base dmg dynamic · not statically known` 伪标记（该定义没有「基础伤害」，不是未知）。
   */
  modifierOnly?: boolean
  // ── P0-2 卡面事实（structural subset of card-face-table 的 CardFaceFacts；稀疏落键）──
  /** `.drawCards(N)` 抽牌数 */
  draws?: number
  /** `.drawCards(N, { withTag: "x" })` 的检索标签 */
  tutorTag?: string
  /** 出现 `.createHandCard(` */
  createsHandCard?: boolean
  /** `.generateDice(type, N)` 产骰数 */
  producesDice?: number
  /** 出现 `.fixDice(`（定骰） */
  fixesDice?: boolean
  /** 出现 `.convertDice(`（改骰色） */
  convertsDice?: boolean
  /** 出现 `.absorbDice(`（吸骰） */
  absorbsDice?: boolean
  /** `.gainEnergy(N)` 充能数 */
  grantsEnergy?: number
  /** `.loseEnergy(N)` 耗能数（对方） */
  drainsEnergy?: number
  /** `.increaseDamage(N)` 增伤幅度上界（旧单值视图，`bonusDamages` 缺省时回落） */
  bonusDamage?: number
  /** `.increaseDamage(N)` 字面量集合（升序去重；P1-4 渲染 `dmg +1 … +3 (per damage instance)`） */
  bonusDamages?: readonly number[]
  /** `.decreaseDamage(N)` 减伤幅度 */
  reducesDamageTaken?: number
  /** `.shield(N)` 护盾值 */
  shieldPoints?: number
  /** 出现 `.transformDefinition(` */
  transforms?: boolean
  /** 静态可解析的变形目标 defId */
  transformsTo?: readonly number[]
  // ── B2（2026-09-21）卡行 `grants status:` 的两个取数面（structural subset）────────
  /**
   * 本卡**链级直接创建**的状态/战斗状态 defId（`.toStatus(`/`.toCombatStatus(` 的首参；
   * 见 card-face-table 的 `CardFaceFacts.grantsStatusIds`）。缺省（测试桩、结构子集、
   * 无链级状态）⇒ 不出 `grants status:` 标记（渲染逐字节退化）。
   */
  grantsStatusIds?: readonly number[]
  /**
   * 触发式产出派生位（见 card-face-table 的 `CardFaceTriggerDerived`）：该卡的
   * 抽牌 / 产骰 / 充能**全部**产出口都在触发标记（`.on(` / `.onDispose(` /
   * `.toStatus(` / `.toCombatStatus(`）之后 ⇒ 产出由**生成的状态**承担。
   *
   * 在 B2 里作**范围闸**用（见 grantedStatusMarkers 的论证）：只有「产出挂在状态上」的卡，
   * 该状态的 `usage` / `duration` 才是这张牌的**效果限额**；否则（如料理卡的状态只是
   * 附着增益、限额语义在牌面散文的"本回合中"里）补渲会把无信息量的 `lasts 1 round(s)`
   * 灌进全表 39 张卡。缺省（测试桩 / 旧形状）⇒ 不出该标记。
   */
  triggerDerived?: { draws?: true; dice?: true; energy?: true }
}
/** 卡面事实表查询面（card-face-table 的 CardFaceTable 满足之） */
export interface SkillFaceLookup {
  get(defId: number): SkillFaceLike | undefined
  /** 召唤物 defId → 卡面（**输入必须是 summon 的 defId**）。缺省 ⇒ summon 标记只写句柄名 */
  summonFaceOf?(defId: number): SkillFaceLike | undefined
  /** `.summon(Handle)` 句柄的解析结果（句柄名 → 召唤物 defId）。缺省 ⇒ 不出 summon 标记 */
  resolveSummonHandles?(defId: number): ReadonlyArray<{ handle: string; defId?: number }>
  /**
   * 本地化名 → defId（P0-2）：实体段 / 生成卡段 `#<defId>` 的取数面。
   * `kinds` = 该段可接受的卡面类别（见 `ENTITY_DEF_KINDS`），按段收窄避免同名角色/技能误配。
   * 缺省（测试桩、结构子集）⇒ 两段保持旧形态（不带 defId，逐字节退化）。
   */
  defIdByName?(name: string, kinds?: readonly string[]): number | undefined
  /**
   * 该技能结算后**准备**的后续技能 defId（P0-2；见 card-face-table 的同名方法）。
   * 缺省（测试桩、结构子集）⇒ 不出 `prepared:` 行（旧形态逐字节退化）。
   */
  preparedSkillIdsOf?(defId: number): readonly number[]
  /** defId → 数据源 JSDoc `@name`（`prepared:` 行的技能名；缺省 ⇒ 只写 `#<defId>`） */
  nameOf?(defId: number): string | undefined
}

/**
 * 实体段（`Summons/statuses referenced by skills and cards`）可接受的 defId 类别
 * ——与 deck-context 的 `category === "entities"` 同口径（含 extension：关联 extension 的
 * 状态也走这段）。生成卡段另用 `["card"]`。类别名与 card-face-table 的 `CardFaceKind` 同词表。
 */
const ENTITY_DEF_KINDS: readonly string[] = ["summon", "status", "combatStatus", "attachment", "extension"]
const GENERATED_CARD_DEF_KINDS: readonly string[] = ["card"]

/**
 * 技能的结构化标记（**数据派生**，用于补齐只写在牌面散文里、模型容易忽略的事实）：
 * - `energy +1` / `energy +0 · this skill grants no energy`：来自引擎
 *   `SkillDefinition.initiativeSkillConfig.gainEnergy`（`@gi-tcg/core` builder 的
 *   `.noEnergy()` 置 false）。**元素战技默认给能量，例外的技能（如宵宫 13052
 *   「焰硝庭火舞」）必须显式标注**——决策网实测把这类技能当成可反复施放的充能手段。
 *   元素爆发恒不产能量（消耗充能已在 cost 的 `+Nenergy` 里），故不重复标注。
 * - `hidden · not usable as a standalone action`：`initiativeSkillConfig.hidden`
 *   （如天赋牌触发的免费施放），它不会作为独立候选出现。
 * - `base dmg 2 pyro` / `heal 2` / `damage dynamic` / `no direct damage · utility only`：
 *   来自卡面事实表（见 faceDamageMarkers），只在调用方给了表时出现。
 * - `summons: <Name> [end-phase 1 electro · usage 2]`：该技能/牌 `.summon(Handle)`
 *   生成的召唤物的**逐次触发**伤害与可用次数（P2-4 Tier 1，见 summonMarkers）。
 * - **源技能行下方另起一行** `prepared: <Name> #<defId> [base dmg … · no dice ·
 *   resolves on this character's next action · no energy]`（P0-2，`preparedNotes`）：
 *   `.prepared()` 的后续技能被 hidden 过滤出技能表，这里给出它的名字/defId/数值。
 * 数据缺失（无该角色/技能定义）时返回空数组 ⇒ 渲染与旧版逐字节一致。
 */
export function skillMarkers(
  gameData: GameData | undefined,
  charDefId: number,
  skillDefId: number | undefined,
  /**
   * 卡面事实表（可选，`@gi-tcg/plan-oneshot/card-face-table` 的结构子集）：字面量
   * 基础伤害/治疗量的静态真值源。**数值只可能来自牌面源码**（运行时 skill definition
   * 不暴露 damage——它编译进 action 闭包），故与 `gameData` 分开注入。缺省不给表
   * ⇒ 无伤害标记，渲染与未注入前一致。
   */
  cardFace?: SkillFaceLookup,
): string[] {
  if (skillDefId === undefined) return []
  const def = (gameData?.characters?.get(charDefId)?.skills ?? []).find((s) => s.id === skillDefId) as
    | {
        skillType?: string | null
        initiativeSkillConfig?: { gainEnergy?: boolean; hidden?: boolean } | null
      }
    | undefined
  const cfg = def?.initiativeSkillConfig
  const face = cardFace?.get(skillDefId)
  const summons = summonMarkers(gameData, skillDefId, cardFace)
  if (!cfg && !face && summons.length === 0) return []
  const out: string[] = []
  const isBurst = def?.skillType === "burst"
  if (cfg) {
    if (!isBurst) {
      if (cfg.gainEnergy === false) out.push("energy +0 · this skill grants no energy")
      else if (cfg.gainEnergy === true) out.push("energy +1")
    }
    if (cfg.hidden === true) out.push("hidden · not usable as a standalone action")
  }
  out.push(...faceDamageMarkers(face))
  out.push(...summons)
  return out
}

/**
 * 卡面字面量伤害/治疗标记（数据派生，静态源码扫描）：`base dmg 2 pyro` /
 * `heal 2` / `damage dynamic` / `no direct damage · utility only`。
 * 存在的意义与 `energy +0` 同类：牌面散文把数值埋在中文叙述里，决策网实测会把
 * 「不造成伤害的辅助战技」当成伤害手段、把增伤后的数字当基础值写进 damage_min。
 * 缺表或缺该技能 → 空数组（渲染逐字节退化）。
 */
function faceDamageMarkers(face: SkillFaceLike | undefined): string[] {
  if (!face) return []
  const out = literalDamageMarkers(face)
  if (out.length === 0) out.push("no direct damage · utility only")
  return out
}

/**
 * 「有伤害/治疗事实」时的标记子集（`base dmg …` / `base dmg … (+ dynamic bonus)` /
 * `base dmg dynamic · not statically known` / `heal …`）。
 *
 * 两条口径（2026-09-19 P0-1/P1-4）：
 * - `base dmg dynamic · not statically known` **只在**「无任何字面量段且 `dynamic` 为真」
 *   时出现——即卡面确实有伤害成分、但参数不是字面量（`c.damage(变量…)`）。纯增益源
 *   （狼的末路 311303：只有 `.increaseDamage(...)`、没有 damage/heal 调用）的 `dynamic`
 *   为假 ⇒ 这里什么都不输出（它的增伤幅度走 `cardFaceFactsMarkers` 的
 *   `dmg +… (per damage instance)`，不再伪造「基础伤害未知」）；
 * - 有字面量时渲染字面量段，`dynamic` 为真则追加 `(+ dynamic bonus)`（还有按伤害
 *   实例结算的未知增量，见 prompts/game-rules.md 的 Damage and reactions 节）。
 *
 * 什么都没有（也无 dynamic）⇒ 空数组——卡牌行只用这个子集，**不出** `no direct damage ·
 * utility only`（铺场牌自身无伤害但产出伤害召唤物，utility-only 会与 summons 标记
 * 自相矛盾）。
 */
function damageDescription(face: SkillFaceLike, dmg: readonly SkillFaceDamageLike[]): string {
  if (face.damageMax !== undefined || face.damageGuaranteed !== undefined) {
    const sum = dmg.reduce((n, d) => n + (d.value ?? 0), 0)
    const types = [...new Set(dmg.map((d) => String(d.type ?? "?").toLowerCase()))].join("/")
    return `${face.damageGuaranteed ?? face.damageMax ?? sum}–${face.damageMax ?? sum} ${types} (conditional literal damage, not additive; see card text)`
  }
  return dmg.map((d) => `${d.value} ${String(d.type ?? "?").toLowerCase()}`).join(" + ")
}

function literalDamageMarkers(face: SkillFaceLike): string[] {
  const out: string[] = []
  const dmg = (face.damage ?? []).filter((d) => typeof d.value === "number")
  if (dmg.length > 0) {
    const list = damageDescription(face, dmg)
    out.push(face.dynamic === true && (face.damageGuaranteed !== undefined || face.damageMax !== undefined)
      ? `base dmg ${list} (other damage or element is dynamic)`
      : face.dynamic === true ? `base dmg ${list} (+ dynamic bonus)` : `base dmg ${list}`)
  } else if (face.dynamic === true && face.modifierOnly !== true) {
    // P1-4：纯增益源（只有增伤/改伤、没有 damage/heal 调用，如狼的末路 311303、
    // 海祇之冠 312015）在此**不出**伪基础伤害标记——它的「基础伤害」不是未知而是不存在
    out.push("base dmg dynamic · not statically known")
  }
  const heal = (face.heal ?? []).filter((h) => typeof h === "number")
  if (heal.length > 0) out.push(`heal ${heal.join(" + ")}`)
  return out
}

/**
 * 召唤物标记（P2-4 Tier 1）：`summons: <Name> [end-phase 1 electro · usage 2]`。
 *
 * 动机：铺场牌（事件/装备/天赋/技能）的伤害写在**召唤物定义**里，牌面散文只写
 * 「召唤 X」；只读卡牌行会把「没有直接伤害」误读成「这张牌不产出伤害」。
 *
 * 口径铁律：
 * - 只标**每次触发**的伤害与 usage/持续——**绝不加总**（总伤依赖回合数，会把
 *   damage_min 引到虚假数字上）；
 * - 句柄解析不出召唤物 defId（`c.summon(target as SummonHandle)` 一类闭包内变量、
 *   `c.summon(c.random([...]))` 一类间接形态）⇒ **不渲染该句柄**（名字不是实体名，
 *   渲染出来只会误导；宁可退化不标）；
 * - 解析出 defId 但卡面查不到（版本钉扎/旧版定义）⇒ 只写 `summons: <Name>`；
 * - 召唤物 dynamic（伤害在闭包/条件里）⇒ 标 dynamic，不猜数。
 * 缺表/无句柄 ⇒ 空数组（渲染逐字节退化）。
 */
function summonMarkers(gameData: GameData | undefined, defId: number, cardFace: SkillFaceLookup | undefined): string[] {
  const handles = cardFace?.resolveSummonHandles?.(defId) ?? []
  if (handles.length === 0) return []
  const out: string[] = []
  for (const h of handles) {
    if (h.defId === undefined) continue
    const face = cardFace?.summonFaceOf?.(h.defId)
    const name = entityNameOf(gameData, h.defId) ?? h.handle
    const note = face === undefined ? "" : summonFaceNote(face)
    const marker = `summons: ${name}${note}`
    if (!out.includes(marker)) out.push(marker)
  }
  return out
}

/**
 * 召唤物卡面 → ` [end-phase 2 hydro · usage 2]`；无任何可标事实 ⇒ 空串。
 *
 * `end-phase` 前缀只在**全部**字面量都来自 `.endPhaseDamage(...)` 时给：召唤物可同时
 * 带结束阶段伤害与响应式伤害（菲谢尔奥兹 114012 = 结束阶段 1 雷 + 普攻后 2 雷），也可
 * 把结束阶段的两段伤害写成 `endPhaseDamage + damage`（基尼奇 117093）——静态不可分，
 * 故除「全部 endPhase」外一律只列实例、不标时序（宁可少说，不误标）。
 */
function summonFaceNote(face: SkillFaceLike): string {
  const parts: string[] = []
  const dmg = (face.damage ?? []).filter((d) => typeof d.value === "number")
  if (dmg.length > 0) {
    const list = damageDescription(face, dmg)
    const timing = dmg.every((d) => d.endPhase === true) ? "end-phase " : ""
    parts.push(`${timing}${list}${face.dynamic === true ? " (+ dynamic bonus)" : ""}`)
  } else if (face.dynamic === true && face.modifierOnly !== true) {
    // 纯增益源（P1-4）同样不出伪标记：召唤物自身不造成伤害，只是增伤/改伤来源
    parts.push("damage dynamic · not statically known")
  }
  const heal = (face.heal ?? []).filter((h) => typeof h === "number")
  if (heal.length > 0) parts.push(`heal ${heal.join(" + ")}`)
  if (typeof face.usage === "number" && face.usage > 0) parts.push(`usage ${face.usage}`)
  return parts.length > 0 ? ` [${parts.join(" · ")}]` : ""
}

/**
 * 增伤标记（P1-4）：`dmg +3 (per damage instance)`（单字面量）/
 * `dmg +1 … +3 (per damage instance)`（条件增伤的字面量集合）。
 *
 * 为什么必须带作用域：`increaseSkillDamage` 类效果（狼的末路 311303、天空之傲 311304…）
 * 在 core `mutator.ts` 里对**每个伤害实例**各触发一次（多段技能每段都吃），只写 `dmg +3`
 * 会被读成「本次技能总伤 +3」。集合形态同时保留条件结构（+1 常驻 / ≤6HP 时 +3）。
 * 取数序：`bonusDamages`（升序集合）优先；旧形态（测试桩 / 旧产物字段）回落单值
 * `bonusDamage`。无任何字面量 ⇒ 空数组（渲染逐字节退化）。
 */
function bonusDamageMarkers(face: SkillFaceLike): string[] {
  const set = (face.bonusDamages ?? []).filter((n): n is number => typeof n === "number")
  const values = set.length > 0 ? [...new Set(set)].sort((a, b) => a - b) : typeof face.bonusDamage === "number" ? [face.bonusDamage] : []
  if (values.length === 0) return []
  return [`dmg ${values.map((n) => `+${n}`).join(" … ")} (per damage instance)`]
}

/**
 * 准备关系注记（P0-2，2026-09-19）：为**源技能行**追加一行
 * `prepared: 风风轮舞踢 #15074 [base dmg 2 anemo (+ dynamic bonus) · no dice ·
 * resolves on this character's next action · no energy]`。
 *
 * 动机：`.prepared()` 技能被 `hidden()` 过滤出候选动作与牌表技能行（`deck-context.ts`
 * 的 hidden 过滤 + 本仓 `modules.ts` 的 character_detail 同口径），于是「早柚 E 一次行动
 * 打两段」在结构化表示里只剩一段；源技能行（15072 的散文写着「准备技能：风风轮舞踢」）
 * 现在机械地把后续技能的名字 / defId / 卡面数值 / 免费 / 自动结算 / 不产能量一并给出。
 *
 * 纪律：句柄解析链任一环失败（`card-face-table.preparedSkillIdsOf` 返回空）⇒ 不出该行；
 * 卡面查不到后续技能 ⇒ 跳过该条（宁可缺，不可错）。数据缺失（无卡面表 / 无该技能 id）
 * ⇒ 空数组，渲染与旧版逐字节一致。
 */
export function preparedNotes(
  gameData: GameData | undefined,
  skillDefId: number | undefined,
  cardFace?: SkillFaceLookup,
): string[] {
  if (skillDefId === undefined) return []
  const followUps = cardFace?.preparedSkillIdsOf?.(skillDefId) ?? []
  const out: string[] = []
  for (const id of followUps) {
    const face = cardFace?.get(id)
    if (!face) continue
    const name = cardFace?.nameOf?.(id)
    const parts: string[] = [...literalDamageMarkers(face)]
    if ((face.costs ?? []).length === 0) parts.push("no dice")
    if (face.prepared === true) {
      parts.push("resolves on this character's next action")
      parts.push("no energy")
    }
    out.push(`prepared: ${name !== undefined ? `${name} ` : ""}#${id}${parts.length > 0 ? ` [${parts.join(" · ")}]` : ""}`)
  }
  return out
}

/**
 * 实体展示名：`gameData.entities` 的条目带 `name` 时用它（@gi-tcg/core 的
 * `EntityDefinition` 类型里没有 name——本地化名在资产层，故这里是「有则用」的兼容
 * 读取），否则调用方回落句柄名。
 */
function entityNameOf(gameData: GameData | undefined, defId: number): string | undefined {
  const e = gameData?.entities?.get(defId) as { name?: unknown } | undefined
  return typeof e?.name === "string" && e.name !== "" ? e.name : undefined
}

/**
 * 卡面**资源/战斗/变形**事实标记（P0-2，2026-09-19；只用于卡牌行）：
 * `draws N` · `tutors: <tag>` · `creates a hand card` · `dice: +N` · `roll: fixes dice`
 * · `energy: +N` · `energy: -N (opponent)` · `dmg +N (per damage instance)`（多字面量
 * 条件增伤 ⇒ `dmg +1 … +3 (per damage instance)`，P1-4） · `dmg taken -N` · `shield N`
 * · `transforms`。
 *
 * 动机（审计 R-E）：抽牌/检索/产骰/定骰/能量牌/增伤幅度/护盾值/变形目标在牌表里**只有
 * 中文散文**，起草期只能靠语义猜测（「蒸发了骰子」＝产骰还是改骰？「下次伤害-3」是自身
 * 减伤还是对手减伤？）。
 *
 * 口径铁律：
 * - 数值全部来自 `card-face-table` 的**字面量**静态扫描（非字面量一律跳过，见
 *   `CardFaceFacts` 注释）——多字面量取上界（`dmg +3` 是「最多 +3」）；
 * - **增伤渲染为字面量集合 + 作用域**（P1-4，2026-09-19）：`dmg +1 … +3 (per damage
 *   instance)`。此前只渲染上界单值 `dmg +3`，条件增伤（狼的末路目标 ≤6HP 才 +3）被读成
 *   恒定值，且作用域（每个伤害实例各结算一次）无处可见；
 * - **只用于卡牌行**：技能行的 `energy +1` / `energy +0` 已由 `initiativeSkillConfig`
 *   承担（`skillMarkers`），此处再标会双标；
 * - `convertsDice` / `absorbsDice` 有扫描键但**不出标记**（标记集按 P0-2 规格冻结；
 *   事实留给 threat 等消费方）；
 * - 无卡面表或无命中 ⇒ 空数组（渲染逐字节退化）。
 */
function cardFaceFactsMarkers(face: SkillFaceLike | undefined): string[] {
  if (!face) return []
  const out: string[] = []
  if (typeof face.draws === "number") out.push(`draws ${face.draws}`)
  if (typeof face.tutorTag === "string" && face.tutorTag !== "") out.push(`tutors: ${face.tutorTag}`)
  if (face.createsHandCard === true) out.push("creates a hand card")
  if (typeof face.producesDice === "number") out.push(`dice: +${face.producesDice}`)
  if (face.fixesDice === true) out.push("roll: fixes dice")
  if (typeof face.grantsEnergy === "number") out.push(`energy: +${face.grantsEnergy}`)
  if (typeof face.drainsEnergy === "number") out.push(`energy: -${face.drainsEnergy} (opponent)`)
  out.push(...bonusDamageMarkers(face))
  if (typeof face.reducesDamageTaken === "number") out.push(`dmg taken -${face.reducesDamageTaken}`)
  if (typeof face.shieldPoints === "number") out.push(`shield ${face.shieldPoints}`)
  if (face.transforms === true) out.push("transforms")
  return out
}

/**
 * 卡牌链级 `.toStatus(`/`.toCombatStatus(` 直接创建的**状态**所携带的 `usage` / `lasts`
 * 补渲（B2，2026-09-21）：`grants status: usage 2 · lasts 1 round(s)`。
 *
 * 动机（取证：`output/opening-candidates-20260921/BOAR-PRINCESS-CHECK.md`，卡面真值 =
 * 装备被弃置时 +1 万能、**可用 2 次**、**持续 1 回合**）：野猪公主 332025 的
 * `.toCombatStatus(303225).usage(2).oneDuration()` 把这两个变量写在**它生成的状态**
 * 定义（303225，聚合进 `gameData.entities`）上，卡牌 def（332025）的 `varConfigs` 为空
 * ⇒ 旧口径只读本卡 def 的标记，`usage 2` / `lasts 1 round` **整条漏渲**，起草期只能从
 * 散文「（最多获得2个）」猜限额、从「本回合中」猜持续。
 *
 * 口径铁律：
 * - **只收本卡直接创建的状态（一层，不递归）**：来源 = 该卡 def 的 `grantsStatusIds`
 *   （链级 `.toStatus(`/`.toCombatStatus(` 的首参；句柄解析不出就不入列）；
 * - **范围闸 = `triggerDerived`**（B2 的范围裁定，见下）：只有「抽牌/产骰/充能的产出口
 *   **全部**在触发标记之后」的卡才补渲——此时产出由生成的状态承担，该状态的
 *   `usage` / `duration` 才是这张牌的**效果限额**（野猪公主 332025 的「弃置装备 +1 万能」
 *   写在那条链上）。**为什么必须有这道闸**（全表扫描实测）：只按「卡 def 无 usage/lasts
 *   且链级创建了状态带 usage/lasts」收，全表 40 张卡有 39 张命中渲染变化——料理/传说卡
 *   的附着状态各带 `usage 1` / `duration 1`，其限额语义是牌面散文的「本回合中…一次」，
 *   补渲等于把 39 行无信息量的 `lasts 1 round(s)` 灌进牌表（波及面 >5 张 ⇒ 按取证任务书的
 *   范围门停手重估，故收窄到「产出挂在状态上」这一证据形状，实测命中 **5 张**）；
 * - **按字段补缺**：卡牌 def 自身已有 `usage` / `lasts` 的那一项不重复渲染（同一事实
 *   只说一次），缺哪项补哪项；
 * - **取不到就不渲染**：无来源、状态定义不在 `gameData.entities`、变量非正整数 ⇒ 空数组
 *   （渲染逐字节退回旧形态）；多个来源状态时各取首个可用值（数据上同卡多状态共享
 *   使用次数池的情形不存在，宁少说不编造）；
 * - 只用于**卡牌行**（技能行无此语义）。
 */
function grantedStatusMarkers(
  gameData: GameData,
  face: SkillFaceLike | undefined,
  ownUsage: number | undefined,
  ownDuration: number | undefined,
): string[] {
  if (ownUsage !== undefined && ownDuration !== undefined) return []
  if (face?.triggerDerived === undefined) return []
  const statusIds = face.grantsStatusIds ?? []
  if (statusIds.length === 0) return []
  let usage: number | undefined
  let lasts: number | undefined
  for (const id of statusIds) {
    const st = gameData.entities?.get(id) as
      | { varConfigs?: { usage?: { initialValue?: number }; duration?: { initialValue?: number } } }
      | undefined
    if (!st) continue
    if (usage === undefined) {
      const u = st.varConfigs?.usage?.initialValue
      if (typeof u === "number" && u > 0) usage = u
    }
    if (lasts === undefined) {
      const d = st.varConfigs?.duration?.initialValue
      if (typeof d === "number" && d > 0) lasts = d
    }
  }
  const parts: string[] = []
  if (ownUsage === undefined && usage !== undefined) parts.push(`usage ${usage}`)
  if (ownDuration === undefined && lasts !== undefined) parts.push(`lasts ${lasts} round(s)`)
  return parts.length > 0 ? [`grants status: ${parts.join(" · ")}`] : []
}

/**
 * 卡牌的结构化标记（数据派生）：
 * - `fast action` / `slow · combat action`：**引擎真值优先、实体 tags 兜底**
 *   （2026-09-21 修复批）。
 *
 *   真值源 = 该实体 playCard 技能的 `initiativeSkillConfig.shouldFast`（`game.ts` 的
 *   playCard 候选直接读它决定是否交出行动权）。旧口径只读 `EntityDefinition.tags`
 *   是否含 `action`（复刻 builder 的 `shouldFast = !tags.includes("action")`），
 *   但 `@gi-tcg/core` 的 `builder/card.ts` 在 `prepareTalent`（`:505-513`）把 `action`
 *   推给的是 **CardBuilder** 的 `_tags`，而 `equipment()`（`:289-305`）新建 EntityBuilder
 *   时只复制 `_versionInfo/_skillList/_obtainable`、**不复制 `_tags`** ⇒ 注册出来的
 *   `EntityDefinition.tags` 只剩 `["talent"]`，于是标记说"快"而同一实体的技能说"慢"
 *   （v4.8.0 下 81 张天赋牌全部如此，反向 0 张；实测 `213051 长野原龙势流星群` 卡面
 *   文本开头就是"战斗行动："）。修 core（让 `equipment()/support()` 继承 `_tags`）会让
 *   100+ 张卡的实体 tags 多出 `action`、连带 query DSL 的 `tag("action")` /
 *   `hand.countWithTag.action` 运行时语义——不是最小修复，故判据改在渲染层。
 *
 *   `shouldFast` 取不到（测试桩 / 结构子集 / 非 playCard 实体）⇒ 回落旧 tags 判据，
 *   渲染逐字节退化。牌面散文只在少数牌上写「战斗行动」，逐牌显式标注可消除"哪些牌是
 *   快动作"的猜测（也会纠正"只有事件牌才是快动作"的直觉）。
 * - `usage N`（可选用次数；`removed when it reaches 0` = disposeWhenUsageIsZero）与
 *   `lasts N round(s)`（持续回合）：来自 `EntityDefinition.varConfigs.{usage,duration}`。
 * - `grants status: usage N · lasts N round(s)`（B2，2026-09-21）：本卡**链级直接创建**
 *   的状态（`.toStatus(`/`.toCombatStatus(`）携带的可用次数 / 持续回合——卡牌 def 自身
 *   没有这两项时按字段补渲（野猪公主 332025 的 `usage 2` / `oneDuration()` 挂在它生成的
 *   战斗状态 303225 上；见 grantedStatusMarkers）。**一层、不递归；取不到不渲染。**
 * - `cannot be tuned away`：`EntityDefinition.disableTuning`。
 * - `base dmg …` / `heal …`（P2-4 Tier 0）：事件/料理一类**卡本身**的字面量伤害/治疗
 *   （`--deck-detail-markers` 的伤害标记原先只覆盖技能行，卡牌行的数值只写在散文里）；
 *   卡面无字面量也无 dynamic ⇒ 不出任何伤害标记（**不**出 utility-only，见 literalDamageMarkers）。
 * - `draws N` / `tutors: <tag>` / `creates a hand card` / `dice: +N` / `roll: fixes dice`
 *   / `energy: +N` / `energy: -N (opponent)` / `dmg +… (per damage instance)` / `dmg taken -N` / `shield N`
 *   / `transforms`（P0-2）：卡面的资源与战斗数值事实（见 cardFaceFactsMarkers）。
 * - `summons: <Name> [end-phase 1 hydro · usage 2]`（P2-4 Tier 1）：铺场牌/技能生成的
 *   召唤物的**逐次触发**伤害与可用次数（见 summonMarkers；绝不加总）。
 * 数据缺失时返回空数组 ⇒ 渲染与旧版逐字节一致；`cardFace` 缺省 ⇒ 只有实体侧标记
 * （与未注入卡面表前逐字节相同）。
 */
export function cardMarkers(gameData: GameData, cardDefId: number, cardFace?: SkillFaceLookup): string[] {
  const e = gameData.entities?.get(cardDefId) as
    | {
        tags?: readonly unknown[]
        disableTuning?: boolean
        disposeWhenUsageIsZero?: boolean
        disposeOnMasterDefeated?: boolean
        /** playCard 技能的 `initiativeSkillConfig.shouldFast`（fast/slow 真值，见函数头注） */
        skills?: readonly {
          skillType?: unknown
          initiativeSkillConfig?: { shouldFast?: unknown } | null
        }[]
        varConfigs?: {
          usage?: { initialValue?: number }
          usagePerRound?: { initialValue?: number }
          duration?: { initialValue?: number }
        }
      }
    | undefined
  if (!e) return []
  const out: string[] = []
  const tags = (e.tags ?? []).map((t) => String(t).toLowerCase())
  const playSkill = (e.skills ?? []).find((s) => s?.skillType === "playCard")
  const shouldFast = playSkill?.initiativeSkillConfig?.shouldFast
  const fast = typeof shouldFast === "boolean" ? shouldFast : !tags.includes("action")
  out.push(fast ? "fast action" : "slow · combat action")
  const usage = e.varConfigs?.usage?.initialValue
  const ownUsage = typeof usage === "number" && usage > 0 ? usage : undefined
  if (ownUsage !== undefined) {
    out.push(e.disposeWhenUsageIsZero === true ? `usage ${ownUsage} · removed when it reaches 0` : `usage ${ownUsage}`)
  }
  // 每回合上限：core `resetVariables(scope:"usagePerRound")` 只回填 usagePerRound* 变量
  // （base/mutation.ts）⇒ 该计数每回合恢复，与一次性 usage 池语义不同。实测牌表里
  // 「usage 3 · removed when it reaches 0」的场地牌同时带 usagePerRound=1（每回合 1 次），
  // 不标注会被读成 3 次可连续使用。
  const perRound = e.varConfigs?.usagePerRound?.initialValue
  if (typeof perRound === "number" && perRound > 0) out.push(`at most ${perRound}/round`)
  const duration = e.varConfigs?.duration?.initialValue
  const ownDuration = typeof duration === "number" && duration > 0 ? duration : undefined
  if (ownDuration !== undefined) out.push(`lasts ${ownDuration} round(s)`)
  // B2：本卡链级直接创建的状态携带的 usage/lasts 补渲（一层、不递归；取不到 ⇒ 不渲染）
  out.push(...grantedStatusMarkers(gameData, cardFace?.get(cardDefId), ownUsage, ownDuration))
  if (e.disableTuning === true) out.push("cannot be tuned away")
  // 装备者被击倒即弃置（core `disposeOnMasterDefeated`）：实测 10+ 张天赋/武器/圣遗物
  // 带此标记，牌面散文通常不写；不标注会高估"角色倒下后该增益仍在"的残局价值。
  if (e.disposeOnMasterDefeated === true) out.push("discarded when the holder is defeated")
  const face = cardFace?.get(cardDefId)
  // Tier 0：卡牌自身的字面量伤害/治疗（有则标；无字面量也无 dynamic ⇒ 不出标记，
  // 装备/天赋牌的「类型」已由渲染行的 type/subtype 携带，不再另标附属）
  if (face !== undefined) out.push(...literalDamageMarkers(face))
  // P0-2：卡面的资源/战斗/变形事实（抽牌/检索/产骰/定骰/充能/增伤/减伤/护盾/变形）
  out.push(...cardFaceFactsMarkers(face))
  // Tier 1：牌打出的召唤物（逐次触发伤害 + usage；见 summonMarkers）
  out.push(...summonMarkers(gameData, cardDefId, cardFace))
  return out
}

/**
 * 夜魂加持的最大累积值（`nightsoulsBlessing(max)` ⇒ `varConfigs.nightsoul` 的
 * `recreateBehavior = { type: "append", appendLimit: max }`；见 core `createVariableCanAppend`）。
 * 形态不符（旧产物/测试桩）⇒ undefined（只标 defId）。
 */
function nightsoulMaxOf(nsb: unknown): number | undefined {
  const rb = (nsb as { varConfigs?: Record<string, { recreateBehavior?: { type?: unknown; appendLimit?: unknown } }> })
    ?.varConfigs?.nightsoul?.recreateBehavior
  return rb?.type === "append" && typeof rb.appendLimit === "number" ? rb.appendLimit : undefined
}

/**
 * 角色结构化标记（数据派生）：
 * - `tags: pyro/claymore/sumeru`：`CharacterDefinition.tags`（**与卡牌 tag 同一词表**：
 *   武器卡带 `weapon/pole`，角色带 `pole` ⇒ 这是"谁能装备哪把武器"的唯一机读依据；
 *   现渲染只给中文 weapon 展示名，无法与卡牌 tag 对齐）。
 * - `special energy: <name> (n/slot)`：`CharacterDefinition.specialEnergy` 非空时给出
 *   （特殊充能计数方式与 maxEnergy 不同，写爆发/充能规则时必须知道）。
 * - `nightsoulsBlessing: <defId> [(max N)]`（P0-2）：`CharacterDefinition.
 *   associatedNightsoulsBlessing` 非空时给出——夜魂机制（`hasNightsoulsBlessing` /
 *   `gainNightsoul` / `consumeNightsoul` / `nightsoulTechnique`）的**唯一机读入口**；
 *   牌面散文只写「夜魂值」，不写它挂在哪个状态 defId 上。
 * 数据缺失时返回空数组。
 */
export function characterMarkers(gameData: GameData | undefined, charDefId: number): string[] {
  const def = gameData?.characters?.get(charDefId) as
    | {
        tags?: readonly unknown[]
        specialEnergy?: { variableName?: string; slotSize?: number } | null
        associatedNightsoulsBlessing?: { id?: unknown } | null
      }
    | undefined
  if (!def) return []
  const out: string[] = []
  const tags = (def.tags ?? []).map((t) => String(t).toLowerCase())
  if (tags.length > 0) out.push(`tags: ${tags.join("/")}`)
  const se = def.specialEnergy
  if (se && typeof se.variableName === "string") {
    out.push(`special energy: ${se.variableName}${typeof se.slotSize === "number" ? ` (${se.slotSize}/slot)` : ""}`)
  }
  const nsb = def.associatedNightsoulsBlessing
  if (nsb && typeof nsb.id === "number") {
    const max = nightsoulMaxOf(nsb)
    out.push(`nightsoulsBlessing: ${nsb.id}${max !== undefined ? ` (max ${max})` : ""}`)
  }
  return out
}

/** 标记渲染形态：` [a · b]`；无标记 = 空串（保证 markers=false 与数据缺失时逐字节不变） */
function markerNoteOf(markers: readonly string[]): string {
  return markers.length > 0 ? ` [${markers.join(" · ")}]` : ""
}

/**
 * 资产技能记录 → name→defId 映射，**按 core 顶层技能表过滤**（纯函数，可单测）。
 *
 * 必须过滤而不能只用名字：资产 `skills[]` 含同名但不可独立行动的条目——莱欧斯利
 * 11116 是被动（真爆发 11113）、夏沃蕾 13132 与 13135 同名同 tag。旧口径「后写覆盖」
 * 让 prompt 的 `#<defId>` 指向错技能；错 id 恰好存在，validate 的存在性检查抓不住，
 * 作者写出的 `then.skill_def_id` 就静默打偏。真值源 = core
 * `characters.get(id).skills[].id`（引擎认可的顶层技能，含 `<base>.01` 形态子技能）。
 */
export function skillIdsByCore(
  coreSkillIds: Iterable<unknown>,
  assetSkills: ReadonlyArray<{ id?: unknown; name?: unknown }>,
): Map<string, number> {
  const allowed = new Set<string>()
  for (const id of coreSkillIds) {
    if (id !== undefined && id !== null) allowed.add(String(id))
  }
  const out = new Map<string, number>()
  for (const s of assetSkills) {
    if (typeof s.id !== "number" || typeof s.name !== "string") continue
    if (!allowed.has(String(s.id))) continue
    out.set(s.name, s.id)
  }
  return out
}

/**
 * 实体段 / 生成卡段行首的 `#<defId> ` 注记（P0-2；拿不到 ⇒ 空串 = 旧形态逐字节不变）。
 *
 * 取数面 = `cardFace.defIdByName(name, kinds)`（本地化名 → defId 反查表，见 card-face-table
 * 的 `jsdocNameBefore`）：`DeckContext` 的两张描述表只带**本地化名**（deck-context 建表时
 * 把 id 丢了），`gameData.entities` 的 `EntityDefinition` 也不含 name ⇒ 渲染侧只能按名
 * 反查数据源 JSDoc `@name`。意义 = 解开 `hasStatus.<defId>` / `summons.has.<defId>` 一类
 * when 字段的实践可用性（原先 defId 无处可得，规则只能退化成布尔）。
 *
 * `markers=false`、无卡面表、表缺该名（含同名歧义弃键，如两个「奥兹」）⇒ 旧形态。
 */
function entityIdNoteOf(name: string, cardFace: SkillFaceLookup | undefined, kinds: readonly string[]): string {
  const id = cardFace?.defIdByName?.(name, kinds)
  return typeof id === "number" ? `#${id} ` : ""
}

/** 渲染牌表详情：角色技能（带 defId）→ 卡牌（带 core 短名 tag）→ 衍生物/生成手牌 */
export function renderDeckDetail(
  ctx: DeckDetailContext,
  gameData: GameData,
  skillIdsOf: (charDefId: number) => ReadonlyMap<string, number>,
  /**
   * 结构化标记开关（`--deck-detail-markers on|off`，缺省 on）：on 时按数据补齐
   * 能量获取 / 隐藏技能 / 快慢动作 / 可用次数 / 持续回合 / 不可调和；off 时渲染
   * 与补齐前逐字节一致（A/B 用）。
   */
  markers = true,
  /** 卡面事实表（可选）：技能行补 `base dmg …` / `no direct damage …`（见 skillMarkers），
   * 卡牌行补字面量伤害/治疗、资源/战斗/变形事实与 `summons: …`（见 cardMarkers），
   * 实体段/生成卡段借 `defIdByName` 补 `#<defId>`（见 entityIdNoteOf） */
  cardFace?: SkillFaceLookup,
): string {
  const lines: string[] = []
  lines.push("Characters:")
  for (const ch of ctx.characterFullInfo) {
    const charMarkNote = markers ? markerNoteOf(characterMarkers(gameData, ch.id)) : ""
    lines.push(`  ${ch.id} ${ch.name} | ${ch.elements.join("/")} | HP ${ch.hp} | max energy ${ch.maxEnergy}${charMarkNote}`)
    const skillIds = skillIdsOf(ch.id)
    for (const s of ch.skills) {
      const skillType = SKILL_TYPE_PLAN_NAME[s.type] ?? s.type
      const skillId = skillIds.get(s.name)
      const idNote = skillId !== undefined ? `#${skillId} ` : ""
      const markNote = markers ? markerNoteOf(skillMarkers(gameData, ch.id, skillId, cardFace)) : ""
      lines.push(`    - ${skillType} ${idNote}"${s.name}" cost ${formatCost(s.playCost)}${markNote}: ${oneLine(s.description)}`)
      // P0-2：准备关系的后续技能（`.prepared()` 技能被 hidden 过滤出本行的技能表，
      // 故挂在源技能行下方；见 preparedNotes 头注）
      if (markers) {
        for (const note of preparedNotes(gameData, skillId, cardFace)) lines.push(`      ${note}`)
      }
    }
  }
  const counts = new Map<number, number>()
  for (const c of ctx.cards) counts.set(c.id, (counts.get(c.id) ?? 0) + 1)
  const seen = new Set<number>()
  lines.push("Cards (with copy counts):")
  for (const c of ctx.cards) {
    if (seen.has(c.id)) continue
    seen.add(c.id)
    const play = c.playingDescription ? ` (when played: ${oneLine(c.playingDescription)})` : ""
    const tags = coreTagsOf(c.id, c.tags, gameData)
    const tagNote = tags.length > 0 ? ` | tags: ${tags.join("/")}` : ""
    const cardMarkNote = markers ? markerNoteOf(cardMarkers(gameData, c.id, cardFace)) : ""
    lines.push(`  ${c.id} ${c.name} ×${counts.get(c.id) ?? 1} | ${c.type}/${c.subtype} | cost ${formatCost(c.playCost)}${tagNote}${cardMarkNote}: ${oneLine(c.description)}${play}`)
  }
  if (ctx.entityDescriptions.size > 0) {
    lines.push("Summons/statuses referenced by skills and cards:")
    for (const [name, desc] of ctx.entityDescriptions) {
      lines.push(`  - ${entityIdNoteOf(name, markers ? cardFace : undefined, ENTITY_DEF_KINDS)}${name}: ${oneLine(desc)}`)
    }
  }
  if (ctx.generatedHandCardDescriptions.size > 0) {
    lines.push("Cards generated by skills:")
    for (const [name, desc] of ctx.generatedHandCardDescriptions) {
      lines.push(`  - ${entityIdNoteOf(name, markers ? cardFace : undefined, GENERATED_CARD_DEF_KINDS)}${name}: ${oneLine(desc)}`)
    }
  }
  return lines.join("\n")
}
