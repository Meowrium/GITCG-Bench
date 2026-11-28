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
 * card-face-table — @gi-tcg/data builder-DSL 源文件的静态卡面事实表（纯机械）。
 *
 * 反思期卡面校核（fields-lint 第 4 类）需要「费用 / HP 上限 / 基础伤害」真值，
 * 三者同源于 `@gi-tcg/data` 源码的 builder 链字面量（本表是该校核的唯一数据源，
 * 零网络、零资产接口）。本模块把 `character() / skill() / summon() / status() /
 * combatStatus() / attachment() / card()` 链解析为事实表，并按 `.since` / `.until`
 * 复刻 core `resolveOfficialVersion` 的版本选择
 * （`packages/data/src/old_versions/*.ts` 的旧版数值覆盖因此可解析）。
 *
 * 已知边界（**2026-09-19 P0-1 修订**，见 `damageAndHealOf` / `isDynamic` 头注）：
 * - `.do()` 闭包内的**字面量**调用 `c.damage(DamageType.X, N)` / `c.endPhaseDamage(...)`
 *   / `c.heal(N)` 与链级形态一视同仁地收录（早柚 15072 的 `c.damage(DamageType.Anemo, 1)`
 *   此前被反向断言排除 ⇒ 渲染成「数值不可静态确定」，是一个覆盖 35+ 技能的假标记）；
 * - `dynamic` 的语义收窄为「存在**非字面量**伤害/治疗成分」：调用点数多于已收录字面量数
 *   （`c.damage(变量… )`、`.heal(表达式)`），或该定义**自身**有伤害/治疗成分且块内出现
 *   增伤/改伤调用（`increaseDamage` / `modifyDamage` / `multiplyDamage` / `divideDamage`）。
 *   **纯增益源**（只有 `.increaseDamage(...)`、没有任何 `damage`/`heal` 调用，如狼的末路
 *   311303）**不是** dynamic——它的卡面没有「基础伤害」这回事，`damage[]` 为空是事实而非未知
 *   （P1-4：不再输出 `base dmg dynamic · not statically known` 伪标记；增伤幅度走
 *   `bonusDamages` 字面量集合）；
 * - 伤害/治疗真值仍**只取字面量**，非字面量参数绝不猜数；
 * - 数据包目录不可读时返回空表（消费方按「查不到」降级，绝不抛错）；
 * - 反应加成算术不在本表范围（v2 扩展点）；
 * - `.summon(Handle)` 的句柄→defId 解析（`resolveSummonHandles`）是**尽力而为**的
 *   同文件/全局符号解析（P2-4 Tier 1）：只收 `summon()` 定义、数组解构与重名一律
 *   弃键，闭包内的变量（`c.summon(target as SummonHandle)`、`c.summon(c.random([...]))`）
 *   解析不出 ⇒ 消费方按「查不到」退化（不渲染该句柄，绝不猜 defId）。
 * - **费用修正证据扫描**（`costMods` / `costModsOf`，2026-09-19 P2-c1）只扫**本定义块**
 *   内的标识符，不跟随 `.combatStatus(Handle)` 一类实体引用：裁定之时 330006 的无效化
 *   由它生成的战斗状态 300003 承担（300003 自身块内 `c.attach(IneffectiveWhenPlayed, …)`
 *   ⇒ attaches）。通用手牌附着的 defId 归属另见硬编码小表 `COMMONS_ATTACHMENT_COST_MODS`。
 */

import { createRequire } from "node:module"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { CURRENT_VERSION, VERSIONS } from "@gi-tcg/core"

export type CardFaceKind =
  | "character"
  | "skill"
  | "summon"
  | "status"
  | "combatStatus"
  | "attachment"
  | "extension"
  | "card"

export interface CardFaceCost {
  /** "cryo" | … | "dendro" | "void" | "same" | "energy" */
  element: string
  count: number
}

export interface CardFaceDamage {
  /** DamageType 名（如 "Electro" / "Physical"） */
  type: string
  value: number
  /**
   * 该字面量来自 `.endPhaseDamage(...)`（结束阶段触发）时为 `true`；普通 `.damage(...)`
   * **不写此键**（旧产物/旧断言逐字节可比）。
   *
   * 为什么必须分：召唤物可同时有结束阶段伤害与响应式伤害（如菲谢尔奥兹 114012 =
   * 结束阶段 1 雷 + 普攻后 2 雷），而有的召唤物把两段都写在结束阶段（如基尼奇
   * 117093 的 `.endPhaseDamage(1)` + `.damage(1)`）——只按「是不是 endPhaseDamage」
   * 无法反推时序，故消费方只对**全部都是结束阶段**的情形标 `end-phase`。
   */
  endPhase?: boolean
}

/**
 * 打出/触发后**生成的实体类别**（DSL 静态扫描；P3 D-c 增量）。
 *
 * 动机（设计 §5.3 R3 的结构性缺口，P2 已实证）：牌组里的一等行动牌永远是 `card()`，
 * 其卡面 `kind` 恒为 "card"——「牌组卡的 kind ∈ {summon, attachment}」这条字面前提在
 * 真实牌组上**不可达**。牌组的铺场能力只能从**效果**读：`.support()` 把牌本身变成支援
 * 实体、`.weapon()/.artifact()/.technique()/.talent()` 把它变成角色附属（装备）、
 * `.summon(Handle)` 生成召唤物。
 */
export type CardFaceEffectKind = "summon" | "support" | "attachment" | "status" | "combatStatus"

/** 效果类别的稳定序（报告/断言可依赖） */
export const CARD_FACE_EFFECT_KINDS: readonly CardFaceEffectKind[] = ["summon", "support", "attachment", "status", "combatStatus"]

/**
 * 有界效果视图（`CardFaceTable.effectOf`）：只回答「这张牌打出后生成什么」与
 * 「它带哪些标签」，不做跨文件句柄解析（`.summon(X)` 的 X 只留名字）。
 */
export interface CardFaceEffect {
  defId: number
  kind: CardFaceKind
  /** 生成的实体类别（稳定序、去重） */
  creates: CardFaceEffectKind[]
  /** 标签（`.tags(...)` 与 `.support(...)` 的字面量 ∪ 便捷方法隐含：food/legend/weapon 家族…；字典序） */
  tags: string[]
  /** `.summon(<Handle>)` 的句柄名（诊断/理由用；不是 defId） */
  summonHandles: string[]
}

/**
 * `.summon(Handle)` 句柄的解析结果（P2-4 Tier 1）：句柄名 + 召唤物 defId。
 * `defId` 缺省 = 该名字解析不出召唤物定义（闭包内变量、跨文件重名…）——消费方
 * 按「查不到」退化，不得猜。
 */
export interface CardFaceSummonHandle {
  handle: string
  defId?: number
}

/**
 * `nameOf` 反查面的**正向枚举条目**（2026-10-05，`faceNames()` 用；消费方 =
 * fields-lint 第 ⑪ 类 defId↔reason 一致性校核）。
 *
 * 与 `nameOf(defId)` **同一数据源**（同一次 @gi-tcg/data 源码静态扫描的 JSDoc `@name`
 * 表 `nameByKind`）：`name` 即去「」后的展示名，不是另取一路（资产接口/GameData）。
 * 同 defId 跨 builder 类别复现 ⇒ 多条（消费方按 `kind` 自筛）；旧版覆盖同 defId 同名
 * ⇒ 天然幂等。序不保证（消费方自行建表/排序）。
 */
export interface CardFaceNameEntry {
  defId: number
  kind: CardFaceKind
  /** 数据源 JSDoc `@name` 去「」后的展示名（与 `nameOf` 逐字节同源） */
  name: string
}

/**
 * 费用修正证据（2026-09-19 P2-c1）：该定义**块内**是否出现「这张牌可能产生
 * 费用 / 费型 / 调和 / 无效化修正」的标识符。
 *
 * 用途 = 「X 是费用修正源」的机械判据，供后续批次的 fields-lint 第 4 类降级（c2）、
 * 锚点断言分类细化（d1）、threat 下界修正（e1）消费。口径是「**可能**」（宁宽勿漏，
 * 见 `costModsOfBlock` 的注释），与 lint ③④ 遇 anyOf 整组跳过的「宁漏不误判」分工不同。
 */
export interface CardFaceCostMods {
  /** 块内出现 `.deductOmniCost(` / `.deductVoidCost(` / `.deductAllCost(` / `.deductCost(`（含 `.do()` 闭包内） */
  deducts: boolean
  /** 块内出现附着构造标识符：`.attach(` / `attachCostIncrease` / `attachCostReduction` / `IneffectiveWhenPlayed` / `Empowerment` / `NoTuningAllowed` */
  attaches: boolean
  /** 块内出现 `.makeEffectless()` / `eventEffectless`（打出无效化） */
  effectless: boolean
}

/**
 * 触发式产出派生位（2026-09-21，fields-lint 第 8 类 `reason-immediacy` 的取数面）。
 *
 * 语义：`draws` / `producesDice` / `grantsEnergy` 三个结果事实，其**全部**产出口
 * （`.drawCards(` / `.generateDice(` / `.gainEnergy(` 的调用点）在块内都位于触发标记
 * ——`.on(` / `.onDispose(` / `.toCombatStatus(` / `.toStatus(`——**之后** ⇒ 该产出不是
 * 「打出即得」，而是由事件触发（`.on("dispose", …)` 一类）或由随卡生成的状态/战斗状态
 * 携带。真值样例：`332025 野猪公主` 的 `.generateDice(Omni, 1)` 写在
 * `.toCombatStatus(303225)` 之后的状态链上（打出只生成状态，产骰要等装备被弃置），
 * 而 `332019 温妮莎传奇` 的 `.generateDice(Omni, 4)` 在卡自身的打出效果里 ⇒ 不落键。
 *
 * 口径（与 `CardFaceFacts` 的稀疏/上界纪律同族）：
 * - **有才写键**（无命中的旧形状逐字节不变；只在对应基础事实 `draws/producesDice/
 *   grantsEnergy` 同时存在时才可能落键）；
 * - **全产出口口径**：只要该类的任一调用点位于触发标记**之前**（即存在打出即执行的
 *   产出口，即使数量非字面量、不进基础事实），就不落键——宁可漏标也不把「混合产出」
 *   说成纯触发式（本位的消费方是 advisory，误标会变成对模型的错误指控）；
 * - 判据只看**同一 builder 链块内**的文本偏移（`.done()` 配对切块，跨定义不会误报），
 *   不做控制流分析：链式写法（`.toCombatStatus(X).usage(2).on(…).generateDice(…)`）与
 *   闭包写法（`.on("x", (c, e) => { c.generateDice(…) })`）都在 `.on(` 之后，同样命中。
 */
export interface CardFaceTriggerDerived {
  /** `.drawCards(...)` 的全部调用点都在触发标记之后 */
  draws?: true
  /** `.generateDice(...)` 的全部调用点都在触发标记之后 */
  dice?: true
  /** `.gainEnergy(...)` 的全部调用点都在触发标记之后 */
  energy?: true
}

/**
 * 卡面事实扫描集（P0-2，2026-09-19）：补齐「起草期 LLM 只能靠中文散文推断」的结构化事实
 * ——资源（抽牌 / 检索 / 造牌入手 / 产骰 / 定骰 / 改骰 / 吸骰 / 充能）、战斗数值
 * （增伤幅度 / 减伤幅度 / 护盾值）、变形（transforms / 变形目标）。
 *
 * 口径（与 `costModsOfBlock` 同族：**块内出现即算**，闭包内也算）：
 * - 扫描范围 = 该定义的 builder 链块（`parseFile` 按 `.done()` 配对切块，跨定义不会误报）；
 * - **只取字面量**：数字参数必须是独立整数字面量（`(2)` / `(…, 2)`）；表达式
 *   （`4 - handsLength`、`c.getVariable("x")`、符号常量）一律**跳过不猜**——「非字面量
 *   记 dynamic」在伤害面已有 `dynamic` 键，本集不做第二套 dynamic 语义（宁可少说不误标）；
 * - 同一块内同方法出现多个**不同**字面量（条件分支，如狼的末路 311303 的
 *   `increaseDamage(3)` / `increaseDamage(1)`）⇒ 取**最大值**（上界口径：threat 侧读
 *   `bonusDamage` 做伤害上界修正；绝不虚构未出现的数字）；
 * - 键一律**可选、只在命中时落键**（与 `costMods` / `endPhase` 的稀疏纪律一致，旧断言
 *   与旧产物逐字节可比）。
 */
export interface CardFaceFacts {
  /** `.drawCards(N)` 的抽牌数（上界口径，见接口注释） */
  draws?: number
  /** `.drawCards(N, { withTag: "x" })` 的检索标签（`withTag` 的字符串字面量） */
  tutorTag?: string
  /** 块内出现 `.createHandCard(`（造牌入手） */
  createsHandCard?: true
  /** `.generateDice(type, N)` 的产骰数（末参整数字面量；`type` 非字面量不影响） */
  producesDice?: number
  /** 块内出现 `.fixDice(`（定骰；`(DiceType.X, N)` 参数形态不齐，只记布尔） */
  fixesDice?: true
  /** 块内出现 `.convertDice(`（改骰色 / 万能骰） */
  convertsDice?: true
  /** 块内出现 `.absorbDice(`（吸骰） */
  absorbsDice?: true
  /** `.gainEnergy(N[, target])` 的充能数 */
  grantsEnergy?: number
  /**
   * `.loseEnergy(N)` 的耗能数（**不含**无参 `.loseEnergy()` 的隐式 1——那是 API 缺省，
   * 不是牌面字面量）。接收者不解析：当前数据里带字面量的调用一律指向对手
   * （`c.$("opp active")?.loseEnergy(1)` / `laSignora.loseEnergy(1)`），自方转移形态
   * （`ch.loseEnergy()`、`ch.loseEnergy(ch.energy)`）都是非字面量、已跳过。
   */
  drainsEnergy?: number
  /** `.increaseDamage(N)` 的增伤幅度**上界**（= `bonusDamages` 的最大值；旧字段语义不变，threat 等消费方继续读它） */
  bonusDamage?: number
  /**
   * `.increaseDamage(N)` 的**字面量集合**（升序、去重；P1-4，2026-09-19）。
   *
   * 为什么必须给集合而不是单值：条件增伤（狼的末路 311303 目标 >6HP `increaseDamage(1)`、
   * ≤6HP `increaseDamage(3)`）此前只渲染 `dmg +3`，被读成「恒定 +3」；集合形态让渲染侧
   * 输出 `dmg +1 … +3 (per damage instance)`，条件结构不再丢失。与 `bonusDamage` 的关系 =
   * 同一批字面量的「集合 / 上界」两视图（**上界口径**：不定虚构未出现的数字）。
   */
  bonusDamages?: number[]
  /** `.decreaseDamage(N)` 的减伤幅度（「下次受到的伤害 -N」） */
  reducesDamageTaken?: number
  /** `.shield(N[, max])` 的护盾值 */
  shieldPoints?: number
  /** 块内出现 `.transformDefinition(`（变形 / 变身） */
  transforms?: true
  /** 静态可解析的变形**目标** defId（第二参符号经同文件 / 全局符号表解析；去重、声明序） */
  transformsTo?: number[]
  // ── 准备关系（P0-2，2026-09-19）──────────────────────────────────────
  /**
   * 技能块内出现 `.prepared()`（core `builder/skill.ts` 的 `_prepared = true` ⇒
   * `hidden()` + `noEnergy()`）：该技能不作为独立候选行动出现，而是由准备状态在
   * 本角色下次行动时自动结算（`core/src/game.ts` 的 `findReplaceAction`）。
   */
  prepared?: true
  /**
   * 本块内**生成的**状态/战斗状态 defId（`c.characterStatus(<Handle>, …)` /
   * `c.combatStatus(<Handle>, …)` 的首参，句柄经符号表解析；去重、出现序）。
   * 解析不出（闭包变量、重名歧义、`c.random([...])` 一类间接形态）⇒ 该条不入列。
   */
  createsStatusIds?: number[]
  /**
   * 状态/战斗状态块内 `.prepare(<SkillHandle>)` 的目标技能 defId（句柄经符号表解析；
   * 去重、出现序）。与 `createsStatusIds` 合成「技能 A 结算后准备技能 B」的关系，
   * 见 `CardFaceTable.preparedSkillIdsOf`。
   */
  prepareSkillIds?: number[]
  /**
   * **卡牌链级形态**生成的状态/战斗状态 defId（B2，2026-09-21）：
   * `card(id).toStatus(<id>, target)` / `card(id).toCombatStatus(<id>)` 的首参
   * （core `builder/card.ts:437-474` —— 这两个方法把后续 builder 切给
   * `new EntityBuilder("status"|"combatStatus", id, this.id)`，故**该卡直接创建**了这个
   * 状态，且 `.usage(…)` / `.oneDuration()` / `.duration(…)` 一类链调用落在**状态定义**上，
   * 不在卡牌 def 上）。句柄经符号表解析（同文件 → 全局唯一）；解析不出（闭包变量、重名
   * 歧义）⇒ 该条不入列。去重、出现序。
   *
   * 与 `createsStatusIds` 的分工：后者只收**块内闭包形态** `c.characterStatus(...)` /
   * `c.combatStatus(...)`（消费方 = 锚点归属核对，语义域 = 技能生成物）；本键只收**链级
   * 形态**（消费方 = 牌表卡行的 `grants status:` 标记），不并入前者以免改变锚点断言的
   * 生成物域（宁窄不宽：本键是渲染用途，多收会让 `damage-over-allowance` 一类判定放宽）。
   */
  grantsStatusIds?: number[]
  /**
   * 触发式产出派生位（2026-09-21）：`draws`/`producesDice`/`grantsEnergy` 的产出口是否
   * **全部**位于触发标记之后（`.on(` / `.onDispose(` / `.toCombatStatus(` / `.toStatus(`）。
   * 稀疏落键：无命中或存在打出即执行的产出口 ⇒ 不写该键。见 `CardFaceTriggerDerived`。
   */
  triggerDerived?: CardFaceTriggerDerived
}

export interface CardFaceDef extends CardFaceFacts {
  defId: number
  kind: CardFaceKind
  /** 数据包 src 下的相对路径（诊断用） */
  sourceFile: string
  /** Adjacent CHS JSDoc from this exact version-selected definition (opt-in). */
  sourceText?: { name: string; description: string }
  /** `.since("vX")`（缺省 = 自 INIT_VERSION 起） */
  since?: string
  /** `.until("vX")`（旧版覆盖定义，含 vX 版本本身） */
  until?: string
  health?: number
  energy?: number
  usage?: number
  costs: CardFaceCost[]
  /** 字面量伤害（主伤害在前，追加伤害在后；不含 Heal） */
  damage: CardFaceDamage[]
  /** 字面量治疗量 */
  heal: number[]
  /**
   * 伤害/治疗经**非字面量**参数产生（闭包内变量调用、非字面量增伤/改伤参数）→ 数值不可
   * 静态判定。见 `isDynamic` 头注（P0-1 收窄：字面量写在 `.do()` 闭包里**不算** dynamic）。
   */
  dynamic: boolean
  /**
   * **纯增益源**（P1-4，2026-09-19；稀疏落键，只在为真时写）：块内有增伤/改伤调用、
   * 但没有任何 damage/heal 调用点 ⇒ 该定义自身不造成伤害/治疗。渲染侧据此**不输出**
   * `base dmg dynamic · not statically known` 伪标记（见 `modifierOnlyOf`）。
   */
  modifierOnly?: true
  /** 仅 kind=skill：`.type("normal"|"elemental"|"burst"|"passive"|"technique")` */
  skillType?: string
  /**
   * 单次结算内**能同时结算**的普通（非 endPhase）字面量伤害段之和的上界（稀疏落键）。
   *
   * 为什么需要它：块内的字面量段**不一定**顺序叠加。两种形态会让「Σ 段」高报：
   *
   * 1. `.do()` 闭包里的 `if (…) { c.damage(A) } else { c.damage(B) }` —— 两段**互斥**，
   *    同一次结算只走一支。典型：荒泷一斗普攻 16051（带「荒泷第一」+ 本回合用过 +
   *    重击 ⇒ 3 点，否则 2 点）；把两段相加得 5 是错的，单次结算上界是 3。
   * 2. 链级 `.if((c) => …)` 守卫住的段 —— 条件不成立时该段不结算。典型：迪希雅 13092
   *    「已存在净焰剑狱才造成 1 点火伤」，无领域的首 E 是 0 伤害。
   *
   * 口径：**互斥组内取最大、组间相加、条件段照加**（上界口径：条件可能成立，不剔除）。
   *
   * 稀疏落键：互斥组与条件段都不存在时**不写该键**，消费方回落「Σ 段」——旧定义形状
   * 与旧产物逐字节不变。
   */
  damageMax?: number
  /**
   * 单次结算内**保底**的普通（非 endPhase）字面量伤害段之和（稀疏落键）。
   *
   * 与 `damageMax` 同一套互斥/条件解析、口径相反：互斥组取**最小**（保证会走的那支），
   * 条件段计 0（可能整段不发生）。故它是「打出去最少造成多少伤害」的真值。
   *
   * 消费纪律：`damage_min` / `kills` 一类**保底断言**只能读它。迪希雅 13092 在此为 0
   * （无领域的首 E 既无直接伤害也不挂火），消费方据此**不给** `damage_min`、也不得声称
   * 保底挂元素。
   *
   * 稀疏落键：与「Σ 段」相等时**不写**（无互斥、无条件 ⇒ 旧形状不变）。
   */
  damageGuaranteed?: number
  /** 仅 kind=character：`.skills(...)` 解析出的技能 defId（跨文件句柄尽力解析） */
  skillIds: number[]
  /** 打出后生成的实体类别（DSL 静态扫描；见 CardFaceEffectKind，稳定序去重） */
  creates: CardFaceEffectKind[]
  /** 标签（`.tags(...)`/`.support(...)` 字面量 ∪ 便捷方法隐含；字典序） */
  tags: string[]
  /** `.summon(<Handle>)` 的句柄名（去重、声明序） */
  summonHandles: string[]
  /**
   * 费用修正证据（c1，2026-09-19 P2）：**块内**标识符扫描结果。三标志全假时
   * **不写此键**（增量可选键，与 `dynamic`/`endPhase` 的「有才写」同族，旧断言与
   * 旧产物逐字节可比）——「查到了、确实无修正证据」用 `costModsOf` 的三假对象区分。
   */
  costMods?: CardFaceCostMods
}

export interface CardFaceTable {
  /** 解析所用游戏版本（未指定时为 CURRENT_VERSION） */
  readonly gameVersion: string
  /** 该版本下可用的定义数 */
  readonly size: number
  get(defId: number): CardFaceDef | undefined
  skillsOf(charDefId: number): CardFaceDef[]
  skillOfType(charDefId: number, skillType: string): CardFaceDef | undefined
  /**
   * 主伤害字面量（**首段**；缺失或 dynamic 时 undefined）。**legacy 取数面**——多段技能
   * 的斩杀口径请用 `baseDamageSumOf`（P1-5：`damage[0]` 会把提纳里 17023 的正确总伤
   * 判成超标）。保留它是为了旧消费方的单段语义（如「该技能的第一段是什么元素」）。
   */
  baseDamageOf(defId: number): CardFaceDamage | undefined
  /**
   * 该技能/牌**单次结算的字面量伤害上界**（**不含** `.endPhaseDamage(...)` 段 —— 结束阶段
   * 伤害不参与主技能的斩杀口径，见 `damageAndHealOf` 的 endPhase 说明）。
   *
   * 语义边界（2026-11 修订，见 `CardFaceDef.damageMax`）：
   * - **互斥分支不相加**：`.do()` 里的 `if/else` 两支取**最大**一支。荒泷一斗 16051 =
   *   max(3, 2) = 3，**不是** 5（旧口径把它相加，是本模块的关键错）；
   * - 条件段（链级 `.if(…)` 守卫）照加 —— 它是上界口径（条件可能成立）；
   * - `dynamic` 只说明「还有非字面量成分没算进来」，不改变本函数的返回值；
   * - 未知 defId、或没有任何非 endPhase 字面量段 ⇒ undefined。
   *
   * 校验侧阈值 = 本值 + 2（反应/增益余量），见 fields-lint 第 4 类与锚点机检。
   *
   * 可选：只提供 `get` 的局部查找面（测试桩、结构子集）没有它 ⇒ 消费方回落
   * `baseDamageOf(defId)?.value`（单段旧口径）。
   */
  baseDamageSumOf?(defId: number): number | undefined
  /**
   * 该技能/牌**单次结算的保底字面量伤害**（Σ 口径的反面；2026-11 新增，见
   * `CardFaceDef.damageGuaranteed`）。
   *
   * 与 `baseDamageSumOf` 的差别只在互斥/条件：
   * - 互斥分支取**最小**一支（一斗 16051 ⇒ 2，非 3）；
   * - 条件段计 **0**（迪希雅 13092 ⇒ 0：无领域的首 E 没有直接伤害）。
   *
   * 为什么必须单列：`damage_min` / `kills` 是**保底断言**，读上界会把「条件才发生」的
   * 伤害说成保底（13092 的 1 点火伤只有在领域已存在时才成立）。消费方拿 0 ⇒ 干脆不写
   * `damage_min`，而不是写一个会被引擎否决的值。
   *
   * 可选：缺失 ⇒ 消费方回落 `baseDamageSumOf`（无互斥/无条件的定义两者相等）。
   */
  baseDamageGuaranteedOf?(defId: number): number | undefined
  /**
   * 该定义结算后**准备**的后续技能 defId（P0-2，2026-09-19；去重、出现序）。
   *
   * 解析链：本块内 `c.characterStatus(<StatusHandle>, …)` / `c.combatStatus(<Handle>, …)`
   * （`createsStatusIds`）→ 状态定义块的 `.prepare(<SkillHandle>)`（`prepareSkillIds`）。
   * 早柚 15072 →（生成 115071 风风轮）→ 准备 15074 风风轮舞踢；深渊使徒 22032 →
   * （122032）→ 22035 涟锋旋刃。任一环解析不出（闭包变量、重名歧义）⇒ 该环跳过；
   * 未知 defId 或无准备关系 ⇒ 空数组（**宁可缺，不可错**——不渲染猜出来的句柄）。
   *
   * 注意语义边界：返回的是**同一行动内**的后续技能（满足准备状态后由引擎自动结算）；
   * 它是**另一个 defId**，因此 threat 的「每行动上界」不把它的伤害并入源技能
   * （报告 F7 的「跨行动不并」限定）。
   *
   * 可选：同 `baseDamageSumOf`（缺失 ⇒ 渲染侧不出 `prepared:` 行）。
   */
  preparedSkillIdsOf?(defId: number): number[]
  /**
   * defId → 数据源 JSDoc `@name`（去「」）展示名；同 defId 跨类别复现时按 `KIND_PRIORITY`
   * 取首个（与 `get` 同口径）。未知 defId ⇒ undefined。
   *
   * 用途：`prepared:` 行的后续技能名（`gameData` 的 `SkillDefinition` **不含 name**，
   * 而 `DeckContext.characterFullInfo[].skills` 已把 hidden 技能过滤掉 ⇒ 技能名只能
   * 从数据源 JSDoc 反查）。
   *
   * 可选：缺失 ⇒ 渲染侧只写 `#<defId>`。
   */
  nameOf?(defId: number): string | undefined
  /**
   * `nameOf` 反查面的**正向枚举**（2026-10-05，⑪ defId↔reason 一致性校核的词表取数面）：
   * 与 `nameOf` 同一数据源（`nameByKind`）、同一次静态扫描，零网络、零资产接口。
   *
   * 语义边界：只枚举**有 JSDoc `@name`** 的定义（无名的定义不参与——消费方按「无从
   * 校验」跳过，不得猜名）；同 defId 跨类别复现 ⇒ 多条；歧义/未知由消费方按各自口径
   * 处理（本表不预先去重，保持「查到了什么」原始可读）。
   *
   * 可选：只提供 `get` 的局部查找面（测试桩、结构子集）没有它 ⇒ 消费方按「词表不可用」
   * 整体静默（宁漏不误判）。
   */
  faceNames?(): readonly CardFaceNameEntry[]
  /**
   * 有界效果视图（P3 D-c）：该牌打出/触发后生成什么实体、带哪些标签。
   * 未知 defId → undefined；已知但无效果 → `creates: []`（**不是** undefined——
   * 「查到了、确实没有铺场效果」与「查不到」必须可分）。
   */
  effectOf(defId: number): CardFaceEffect | undefined
  /**
   * 召唤物 defId → 卡面（P2-4 Tier 1）。**输入必须是召唤物 defId**（来自
   * `resolveSummonHandles`），版本选择与 `get` 同口径（`resolveActive`）。
   *
   * 可选：只提供 `get` 的局部查找面（测试桩、结构子集）没有它 ⇒ 消费方按
   * 「查不到」退化（只留句柄名）。
   */
  summonFaceOf?(defId: number): CardFaceDef | undefined
  /**
   * 该定义（卡牌/技能）`.summon(Handle)` 句柄的解析结果：句柄名 → 召唤物 defId
   * （先查该定义所在文件的符号，再查全局唯一符号；P2-4 Tier 1）。无句柄或未知
   * defId ⇒ 空数组。解析不出 defId 的句柄**保留条目但不带 defId**（消费方自行
   * 决定退化形态；本表的 `.summon(target as SummonHandle)` 一类闭包变量即此类）。
   *
   * 可选：同 `summonFaceOf`。
   */
  resolveSummonHandles?(defId: number): CardFaceSummonHandle[]
  /**
   * 费用修正证据（c1）：该 defId 的块内扫描结果。**未知 defId → undefined**；
   * 已知但三标志全假 → 三假对象（与 `effectOf` 同族：「查到了、确实没有」与
   * 「查不到」必须可分；卡面定义上的 `costMods` 键此时不存在）。
   *
   * 可选：只提供 `get` 的局部查找面（测试桩、结构子集）没有它 ⇒ 消费方用
   * `get(defId)?.costMods` 取数（缺键 = 三假），或直接调 `attachmentCostModsOf`。
   */
  costModsOf?(defId: number): CardFaceCostMods | undefined
  /**
   * 本地化名（JSDoc `@name`，去「」后的精确名）→ defId（P0-2）。起草期实体段 / 生成卡段
   * 的 `#<defId>` 取数面：`DeckContext` 的两张描述表只带本地化名，而
   * `gameData.entities` 不含 name，故按数据源 JSDoc 反查。
   *
   * `kinds` = 可接受的类别（缺省 = 全部类别）；**唯一性判据落在该类别集内**：
   * 同名同类别不同 defId（两个「奥兹」114011/114012；「夜魂加持」11 个 status）⇒
   * undefined。调用方按段收窄（实体段传 summon/status/combatStatus/attachment/extension，
   * 生成卡段传 card）——避免把角色/技能的同名 defId 误标到实体行上。
   *
   * 可选：只提供 `get` 的局部查找面（测试桩、结构子集）没有它 ⇒ 消费方不带 defId 渲染。
   */
  defIdByName?(name: string, kinds?: readonly CardFaceKind[]): number | undefined
}

const COST_ELEMENT_BY_METHOD: Record<string, string> = {
  Void: "void",
  Cryo: "cryo",
  Hydro: "hydro",
  Pyro: "pyro",
  Electro: "electro",
  Anemo: "anemo",
  Geo: "geo",
  Dendro: "dendro",
  Same: "same",
  Energy: "energy",
}

const KIND_BY_BUILDER: Record<string, CardFaceKind> = {
  character: "character",
  skill: "skill",
  summon: "summon",
  status: "status",
  combatStatus: "combatStatus",
  attachment: "attachment",
  extension: "extension",
  card: "card",
}

/** `get(defId)` 的类别优先级（同 id 跨类别复现时取前者） */
const KIND_PRIORITY: readonly CardFaceKind[] = [
  "character",
  "card",
  "skill",
  "summon",
  "status",
  "combatStatus",
  "attachment",
  "extension",
]

// 链起点锚定行首（数据包的 builder 定义一律 `const X = builder(id)` 形态）；
// extension 一并识别只为保持块边界配对（其字段无校核价值）。
const START_RE =
  /^[ \t]*(?:export\s+)?(?:const|let)\s+(\[[^\]]*\]|\w+)\s*(?::[^=]*)?=\s*(character|skill|summon|status|combatStatus|attachment|extension|card)\((\d+)/gm
const END_RE = /^[ \t]*\.(?:done|reserve)\(\)/gm
// 伤害/治疗字面量扫描。**两种接收者形态都收**（P0-1）：
// - 链级形态 `.damage(DamageType.X, N)`（反向断言排除标识符前缀，避免与闭包形态重复计数）；
// - 闭包内形态 `c.damage(DamageType.X, N)` / `c.endPhaseDamage(...)` / `c.heal(N)`
//   （`.do()` 闭包里的**字面量**——早柚 15072 的 1 点风元素伤害就写在闭包里）。
// 方法名一并捕获：`endPhaseDamage` 与普通 `damage` 的时序含义不同（见 CardFaceDamage.endPhase）。
const CHAIN_DAMAGE_RE = /(?<![\w$.])\.(damage|endPhaseDamage)\(\s*DamageType\.(\w+)\s*,\s*(\d+)\s*[,)]/g
const CLOSURE_DAMAGE_RE = /\bc\.(damage|endPhaseDamage)\(\s*DamageType\.(\w+)\s*,\s*(\d+)\s*[,)]/g
const CHAIN_HEAL_RE = /(?<![\w$.])\.heal\((\d+)/g
const CLOSURE_HEAL_RE = /\bc\.heal\((\d+)/g
// 调用点计数（不看参数形态）：与字面量数之差 = 非字面量成分的「证据」（见 isDynamic）。
const DAMAGE_CALL_RE = /(?<![\w$.])\.(?:damage|endPhaseDamage)\(|\bc\.(?:damage|endPhaseDamage)\(/g
const HEAL_CALL_RE = /(?<![\w$.])\.heal\(|\bc\.heal\(/g
// 增伤/改伤类方法（参数**非字面量**时数值只在运行时确定）。`decreaseDamage` 是**减伤**、
// 不是自身伤害成分，不计入。
const DAMAGE_MODIFIER_METHODS = ["increaseDamage", "modifyDamage", "multiplyDamage", "divideDamage"] as const

interface RawEntry {
  name: string
  kind: CardFaceKind
  defId: number
  block: string
  /** 数组解构形态（`const [X] = card(…)`）；符号名解析时弃用（Tier 1 句柄表） */
  arrayForm: boolean
  /** 定义块上方 JSDoc 的 `@name`（本地化展示名；缺省 = 无 JSDoc 名） */
  displayName?: string
  sourceText?: CardFaceDef["sourceText"]
}

function intField(block: string, re: RegExp): number | undefined {
  const m = re.exec(block)
  return m ? Number(m[1]) : undefined
}

function strField(block: string, re: RegExp): string | undefined {
  return re.exec(block)?.[1]
}

function costsOf(block: string): CardFaceCost[] {
  const out: CardFaceCost[] = []
  for (const m of block.matchAll(/\.cost([A-Z]\w*)\((\d+)\)/g)) {
    const element = COST_ELEMENT_BY_METHOD[m[1]]
    if (element !== undefined) out.push({ element, count: Number(m[2]) })
  }
  return out
}

/**
 * 块内伤害/治疗**字面量**（P0-1：链级 + `.do()` 闭包内两种接收者形态都收）。
 *
 * 合并纪律：两种形态的匹配各自带源码下标，按**出现序**归并（链级声明通常在主伤害在前，
 * 但数据源里也有先写后台段、后写出战段的情形，如提纳里 17023 —— 顺序即源码顺序，
 * 消费方按数组序读）。
 */
function damageAndHealOf(block: string): { damage: CardFaceDamage[]; heal: number[] } {
  const hits: Array<{ index: number; damage?: CardFaceDamage; heal?: number }> = []
  for (const re of [CHAIN_DAMAGE_RE, CLOSURE_DAMAGE_RE]) {
    for (const m of block.matchAll(re)) {
      if (m[2] === "Heal") hits.push({ index: m.index!, heal: Number(m[3]) })
      else if (m[1] === "endPhaseDamage") hits.push({ index: m.index!, damage: { type: m[2], value: Number(m[3]), endPhase: true } })
      else hits.push({ index: m.index!, damage: { type: m[2], value: Number(m[3]) } })
    }
  }
  for (const re of [CHAIN_HEAL_RE, CLOSURE_HEAL_RE]) {
    for (const m of block.matchAll(re)) hits.push({ index: m.index!, heal: Number(m[1]) })
  }
  hits.sort((a, b) => a.index - b.index)
  const damage: CardFaceDamage[] = []
  const heal: number[] = []
  for (const h of hits) {
    if (h.damage !== undefined) damage.push(h.damage)
    if (h.heal !== undefined) heal.push(h.heal)
  }
  return { damage, heal }
}

// ── 互斥分支 / 条件段解析（2026-11；纯文本、零网络）─────────────────────────
//
// 背景：`damageAndHealOf` 只按源码顺序收字面量段，不知道两段是否**同一次结算都会发生**。
// 于是「Σ 段」在两类写法上高报（见 CardFaceDef.damageMax 的注释）：
//
//   ① `.do()` 闭包里的 `if (…){ c.damage(3) } else { c.damage(2) }` —— 互斥；
//   ② 链级 `.if((c) => …)` 之后的 `.damage(…)` —— 条件段。
//
// 本段只做**语法层**的臂区间配对：找语句位 `if (…) {…} [else {…} | else if …]` 与链级
// `.if(…) [/ .else()]`，记录两支的源码区间与所属 if 编号；一个伤害字面量落在哪支，取
// **最外层**那一支。为什么不取最内层：`if (a) {5} else if (b) {2}` 两段分属外层两支、
// 彼此互斥，按最内层归属会把内层 if（无 else）当成「单侧条件段」，外层互斥关系丢失、
// 两段被相加（正是要修的错）。取最外层后，只有「某一支内部还有嵌套分支」时才会按顺序
// 相加计入——那只是**上界**偏高，不会把「保底」说高。
//
// 边界（宁窄不宽，与全文件口径一致）：不解析变量、不做数据流；`switch` / 三元 / `&&`
// 短路都不识别 —— 只认 `if/else` 与链级 `.if`。识别不出 ⇒ 当作无条件段（保持旧口径）。

/** 一个 `if/else` 臂的源码区间（arm 0 = if 体，arm 1 = else 体） */
interface BranchArm {
  start: number
  end: number
  ifId: number
  arm: 0 | 1
  /** 该 if 是否带 else 臂（`else {…}` 或 `else if …` 都算） */
  hasElse: boolean
  /**
   * 该臂是否 `else {…}` **兜底臂**：条件不成立时一定走这里。只有兜底臂才让「两支取最小」
   * 成为真正的**保底**；`else if …`（后面还可能一个分支都不走）不算兜底，保底按 0 计
   * （宁可低估，绝不把「可能什么都不发生」说成保底）。
   */
  isFinalElse: boolean
}

/** `block[open]` 是 `(`，返回配对 `)` 的下标；配不上 ⇒ -1 */
function matchingParen(block: string, open: number): number {
  let depth = 0
  for (let i = open; i < block.length; i++) {
    const ch = block[i]
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/** `block[open]` 是 `{`，返回配对 `}` 的下标；配不上 ⇒ -1 */
function matchingBrace(block: string, open: number): number {
  let depth = 0
  for (let i = open; i < block.length; i++) {
    const ch = block[i]
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function skipWs(block: string, i: number): number {
  let j = i
  while (j < block.length && /\s/.test(block[j])) j++
  return j
}

/**
 * 块内全部 `if/else` 臂区间（见本段头注）。
 *
 * 只认**语句位**的 `if (`：前一个非空白字符不能是 `.` / 标识符字符（排掉 `.if(` 与
 * `elseif`）；条件括号必须配平，随后紧跟 `{}` 体。`else if` 由外层记录 arm1 = 内层
 * if 的整段区间，内层 if 也会被独立扫成自己的 if（归属取哪一支见 `damageTotalsOf` 的
 * `outermostArm`）。
 */
function branchArmsOf(block: string): BranchArm[] {
  const arms: BranchArm[] = []
  let nextIfId = 0
  for (let i = 0; i < block.length - 1; i++) {
    if (block[i] !== "i" || block[i + 1] !== "f") continue
    const prev = i === 0 ? "" : block[i - 1]
    if (/[\w$.]/.test(prev)) continue
    let j = skipWs(block, i + 2)
    if (block[j] !== "(") continue
    const condEnd = matchingParen(block, j)
    if (condEnd < 0) continue
    const bodyOpen = skipWs(block, condEnd + 1)
    if (block[bodyOpen] !== "{") continue
    const bodyClose = matchingBrace(block, bodyOpen)
    if (bodyClose < 0) continue
    const ifId = nextIfId++
    // else 分支
    const afterBody = skipWs(block, bodyClose + 1)
    const hasElse = block.startsWith("else", afterBody)
    arms.push({ start: bodyOpen + 1, end: bodyClose, ifId, arm: 0, hasElse, isFinalElse: false })
    if (hasElse) {
      const elseBody = skipWs(block, afterBody + "else".length)
      if (block[elseBody] === "{") {
        const elseClose = matchingBrace(block, elseBody)
        if (elseClose >= 0) arms.push({ start: elseBody + 1, end: elseClose, ifId, arm: 1, hasElse, isFinalElse: true })
      } else if (block.startsWith("if", elseBody)) {
        // `else if (…) {…}`：arm1 = 内层 if 的整段（内层再独立成 if）
        const innerCondOpen = skipWs(block, elseBody + 2)
        if (block[innerCondOpen] === "(") {
          const innerCondEnd = matchingParen(block, innerCondOpen)
          const innerBodyOpen = innerCondEnd < 0 ? -1 : skipWs(block, innerCondEnd + 1)
          if (innerBodyOpen >= 0 && block[innerBodyOpen] === "{") {
            const innerClose = matchingBrace(block, innerBodyOpen)
            // `else if`：这一侧不保证结算（后面的分支也可能都不走）⇒ 不是兜底臂
            if (innerClose >= 0) arms.push({ start: elseBody, end: innerClose + 1, ifId, arm: 1, hasElse, isFinalElse: false })
          }
        }
      }
    }
    // 跳过本 if 体，避免把体内嵌套的 if 当成同级（嵌套仍需扫描，故只前进到体末尾之前）
    i = bodyOpen
  }
  return arms
}

/** 链级调用（行首 `.name(`）：名称 + 源码区间 */
interface ChainCall {
  name: string
  start: number
  end: number
}

/** `pos` 之后最近的链级调用（行首 `.name(`；含配平的实参串）；无 ⇒ undefined */
function nextChainCallAfter(block: string, pos: number): ChainCall | undefined {
  const re = /^[ \t]*\.(\w+)\(/gm
  re.lastIndex = Math.max(0, pos)
  const m = re.exec(block)
  if (!m) return undefined
  const open = m.index + m[0].length - 1
  const close = matchingParen(block, open)
  if (close < 0) return undefined
  return { name: m[1], start: m.index, end: close + 1 }
}

/**
 * 链级 `.if(…)` / `.else()` 的臂区间（**核心语义**：`SkillBuilder.if(filter)` 只把
 * **紧随其后的那一个** `.do()` 包进过滤器；`.else()` 同理只作用于紧随其后的那一个）。
 *
 * 因此臂区间 = 被守卫的那**一个链级调用**本身，而不是「到块末尾」——这样
 * `.if(c).damage(2).else().damage(1)`（如珊瑚宫心海的水母 112051）被如实读成
 * **互斥两支**（max 2 / 保底 1），而不是「后面的都条件」。
 *
 * 没有 `.else()` 的链级 `.if` ⇒ 只有 arm0 且 `hasElse=false`，按**条件段**处理
 * （迪希雅 13092：无领域的首 E 不造成伤害）。
 */
function chainBranchArmsOf(block: string, firstIfId: number): BranchArm[] {
  const out: BranchArm[] = []
  let ifId = firstIfId
  for (const m of block.matchAll(/^[ \t]*\.if\(/gm)) {
    const condClose = matchingParen(block, m.index + m[0].length - 1)
    if (condClose < 0) continue
    const gated = nextChainCallAfter(block, condClose + 1)
    if (gated === undefined) continue
    const after = nextChainCallAfter(block, gated.end)
    const hasElse = after?.name === "else"
    out.push({ start: gated.start, end: gated.end, ifId, arm: 0, hasElse, isFinalElse: false })
    if (hasElse) {
      const elseGated = nextChainCallAfter(block, after.end)
      if (elseGated !== undefined) {
        out.push({ start: elseGated.start, end: elseGated.end, ifId, arm: 1, hasElse: true, isFinalElse: true })
      }
    }
    ifId++
  }
  return out
}

/** `switch (…)` 语句体的源码区间（块内全部；用于「未覆盖条件」判定） */
function switchRegionsOf(block: string): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = []
  for (const m of block.matchAll(/^[ \t]*switch\s*\(/gm)) {
    const open = m.index + m[0].length - 1
    const condEnd = matchingParen(block, open)
    if (condEnd < 0) continue
    const bodyOpen = skipWs(block, condEnd + 1)
    if (block[bodyOpen] !== "{") continue
    const bodyClose = matchingBrace(block, bodyOpen)
    if (bodyClose < 0) continue
    out.push({ start: bodyOpen + 1, end: bodyClose })
  }
  return out
}

/** 该偏移所在**行**的源码文本（数据包的 builder 链一律「一行一调用」，故行即语句单位） */
function lineTextOf(block: string, index: number): string {
  let start = index
  while (start > 0 && block[start - 1] !== "\n") start--
  let end = index
  while (end < block.length && block[end] !== "\n") end++
  return block.slice(start, end)
}

/**
 * 该行里出现**本解析器不覆盖的条件形态**：三元 `? :`、短路 `&&` / `||`，或**无花括号的
 * 单行 `if`**（`if (x) c.damage(...)`——没有 `{}` 就没有臂区间，只能一律按不确定处理）。
 *
 * 为什么按**行**而不是按语句：数据包的 builder 链一律「一行一调用」（见 `scanCardFaceFacts`
 * 的同一条锚定纪律）。按 `;{}` 切语句会把上一行的 `.on("useSkill", (c, e) => a && b)` 之类
 * 谓词算进下一行 `.damage(...)` 的"语句"里，制造「无条件伤害被误判成不确定」的假阳性
 * （实测：奥兹 114012 的 `.damage(Electro, 2)` 会被上一行触发谓词的 `&&` 污染）。
 *
 * 判据方向是单向的：只把读数**降级**（保底变小），不会让任何读数变高。`?.`（可选链）与
 * `??`（空值合并）不算三元。
 */
function hasUncoveredCondition(lineText: string): boolean {
  if (/\?(?![.?])/.test(lineText)) return true
  return /&&|\|\|/.test(lineText)
}

/**
 * 按互斥/条件划分后的伤害读数（口径见 `CardFaceDef.damageMax` / `damageGuaranteed`）。
 *
 * 只统计普通段（`endPhase` 段由消费方排除，与此处的判定一致）。
 *
 * **守卫鲁棒性**（2026-11 审计追加）：本解析只认 `if/else` 与链级 `.if/.else` 两种形态，
 * 不做完整 JS 解析。凡是「认出自己看不懂」的地方，一律**不把值叫作保底**（保守 0）：
 *
 * 1. **嵌套互斥**：外层 if 的某一支内部还有 if，且那支里有伤害段 ⇒ 该组的「和」不再是单次
 *    结算的真实上界、取最小也没有保底含义 ⇒ `guaranteed` 计 0（上界仍按支取大）。
 * 2. **未覆盖条件**：伤害语句里出现三元 `? :` 或短路 `&&` / `||`，或落在 `switch` 体内
 *    ⇒ 该段可能整段不发生 ⇒ 计 0；同一条语句里的多段视为**互斥候选**，上界只取最大那段
 *    （不把两个分支相加）。
 *
 * 降级是单向的：只会让 `guaranteed` 变小（消费方因此不写 `damage_min`），不会让读数变高。
 */
function damageTotalsOf(
  block: string,
  damage: readonly CardFaceDamage[],
): { max: number; guaranteed: number; naive: number } {
  const segments = damage
    .map((d, order) => ({ d, order }))
    .filter((x) => x.d.endPhase !== true)
  const naive = segments.reduce((s, x) => s + x.d.value, 0)
  if (segments.length === 0) return { max: 0, guaranteed: 0, naive }

  // 段偏移：damageAndHealOf 未保留源码下标，故重扫一次拿到各自的 index（同序）
  const scan: number[] = []
  for (const re of [CHAIN_DAMAGE_RE, CLOSURE_DAMAGE_RE]) {
    for (const m of block.matchAll(re)) {
      if (m[2] === "Heal") continue
      scan.push(m.index!)
    }
  }
  scan.sort((a, b) => a - b)
  /** 段序号（order）→ 源码下标 */
  const indexOfOrder = new Map<number, number>()
  segments.forEach((x) => {
    const at = scan[x.order]
    if (at !== undefined) indexOfOrder.set(x.order, at)
  })

  const stmtArms = branchArmsOf(block)
  const arms = [...stmtArms, ...chainBranchArmsOf(block, stmtArms.reduce((mx, a) => Math.max(mx, a.ifId + 1), 0))]
  const switchRegions = switchRegionsOf(block)

  /**
   * 某段所属的臂：取**最外层**（区间最宽者）。
   *
   * 为什么是最外层而不是最内层：`if (a) { dmg5 } else if (b) { dmg2 }` 里两段分属外层
   * 的两支、彼此**互斥**；若按最内层归属，`dmg2` 会算到内层 if 的 arm0（该 if 没有 else），
   * 于是外层「两支互斥」的关系被丢掉，两段被**相加**——正是不该犯的错。
   */
  const outermostArm = (index: number): BranchArm | undefined => {
    let best: BranchArm | undefined
    for (const a of arms) {
      if (index < a.start || index >= a.end) continue
      if (best === undefined || a.end - a.start > best.end - best.start) best = a
    }
    return best
  }

  const valueOf = new Map<number, number>(segments.map((x) => [x.order, x.d.value]))
  /** 段序号 → 所属臂 */
  const segArm = new Map<number, BranchArm>()
  for (const [order, at] of indexOfOrder) {
    const arm = outermostArm(at)
    if (arm !== undefined) segArm.set(order, arm)
  }

  // ── 未覆盖条件（三元 / 短路 / switch）──────────────────────────────────
  /** 无法证明「一定结算」的段 */
  const uncertain = new Set<number>()
  /** 段序号 → 所在语句文本（同语句 = 互斥候选组） */
  const statementKey = new Map<number, string>()
  for (const [order, at] of indexOfOrder) {
    const inSwitch = switchRegions.some((r) => at >= r.start && at < r.end)
    const line = lineTextOf(block, at)
    // 无花括号的单行 `if`：没有臂区间可归，只能按不确定处理（有臂的段交给臂逻辑）
    const braceLessIf = /\bif\s*\(/.test(line) && !segArm.has(order)
    if (inSwitch || hasUncoveredCondition(line) || braceLessIf) uncertain.add(order)
    statementKey.set(order, line)
  }

  // ── 互斥组 ─────────────────────────────────────────────────────────────
  const byIf = new Map<number, { arm0: number[]; arm1: number[] }>()
  for (const [order, arm] of segArm) {
    const slot = byIf.get(arm.ifId) ?? { arm0: [], arm1: [] }
    ;(arm.arm === 0 ? slot.arm0 : slot.arm1).push(order)
    byIf.set(arm.ifId, slot)
  }
  const sumOf = (orders: readonly number[]): number => orders.reduce((s, o) => s + (valueOf.get(o) ?? 0), 0)
  const grouped = new Set<number>()
  for (const [ifId, g] of byIf) if (g.arm0.length > 0 && g.arm1.length > 0) grouped.add(ifId)
  /** ifId → 是否带兜底 else（只有兜底 else 才能把「两支取最小」当保底） */
  const finalElseOf = new Map<number, boolean>()
  for (const a of arms) if (a.arm === 1) finalElseOf.set(a.ifId, finalElseOf.get(a.ifId) === true || a.isFinalElse)
  /** 该 if 的某一支内部还有别的 if，且那支里有伤害段 ⇒ 嵌套互斥，保底不可信 */
  const nestedInside = (ifId: number): boolean => {
    const armRanges = arms.filter((a) => a.ifId === ifId)
    return armRanges.some((own) =>
      arms.some((child) =>
        child.ifId !== ifId &&
        child.arm === 0 &&
        child.start >= own.start &&
        child.end <= own.end &&
        [...indexOfOrder.values()].some((target) => target >= child.start && target < child.end),
      ),
    )
  }

  let max = 0
  let guaranteed = 0
  // 互斥组：上界取较大一支；保底只在「有兜底 else、无嵌套互斥、两支都可信」时成立
  for (const ifId of grouped) {
    const g = byIf.get(ifId)!
    const s0 = sumOf(g.arm0)
    const s1 = sumOf(g.arm1)
    max += Math.max(s0, s1)
    const risky = nestedInside(ifId) || [...g.arm0, ...g.arm1].some((o) => uncertain.has(o))
    if (finalElseOf.get(ifId) === true && !risky) guaranteed += Math.min(s0, s1)
  }

  // 非组段：无条件且可信 ⇒ 两头都算；其余只算上界
  const uncertainByStatement = new Map<string, number[]>()
  for (const order of uncertain) {
    const arm = segArm.get(order)
    if (arm !== undefined && grouped.has(arm.ifId)) continue
    const key = statementKey.get(order) ?? String(order)
    uncertainByStatement.set(key, [...(uncertainByStatement.get(key) ?? []), order])
  }
  for (const orders of uncertainByStatement.values()) {
    // 同一条语句里的多段是互斥候选（如三元两支各一次 damage）：上界取最大，不相加
    max += Math.max(...orders.map((o) => valueOf.get(o) ?? 0))
  }
  for (const [order, value] of valueOf) {
    if (uncertain.has(order)) continue
    const arm = segArm.get(order)
    if (arm !== undefined && grouped.has(arm.ifId)) continue
    // 只落在一侧 if/else 臂里（该 if 不构成互斥组 ⇒ 另一侧可能结算且无伤害，故本段
    // 可能整段不发生）。覆盖三种形态：无 else 的 if 体、else 体而 if 体无伤害、
    // else-if 链的某一支；链级 `.if` 无 `.else()` 的守卫段同此。
    max += value
    if (arm === undefined) guaranteed += value
  }
  return { max, guaranteed, naive }
}
/**
 * 块内增伤/改伤调用的「(总调用数, 首参为字面量的调用数)」（见 isDynamic / modifierOnlyOf）
 */
function modifierCallStats(block: string): { calls: number; literalArgs: number } {
  let calls = 0
  let literalArgs = 0
  for (const method of DAMAGE_MODIFIER_METHODS) {
    for (const args of callArgsOf(block, method)) {
      calls++
      if (numericLiteral(splitTopLevelArgs(args)[0]) !== undefined) literalArgs++
    }
  }
  return { calls, literalArgs }
}

/**
 * 「存在**非字面量**伤害/治疗成分」（P0-1 收窄后的 `dynamic` 语义；旧口径是「出现
 * `c.damage(` 就 dynamic」，会把早柚 15072 这类字面量写在闭包里的定义误标成数值不可知）：
 *
 * 1. 伤害/治疗**调用点数 > 已收录字面量数** ⇒ 至少一个调用的参数不是字面量形态
 *    （`c.damage(damageType, 2)`、`c.damage(c.getVariable("x"), 3)`、`.heal(expr)` …）；
 * 2. 增伤/改伤调用（`increaseDamage` / `modifyDamage` / `multiplyDamage` / `divideDamage`）
 *    的**首参不是字面量**（`e.increaseDamage(currentVal * 2)`、`e.multiplyDamage(2 ** …)`）
 *    ⇒ 修正幅度随运行时状态变化。
 *
 * **字面量增伤不算 dynamic**（狼的末路 311303 的 `.increaseDamage(3)` / `.increaseDamage(1)`
 * 都是静态字面量）：它的 `bonusDamage` / `bonusDamages` 已给出真值，标 dynamic 会让
 * P1-5 的 Σ 口径校核白白退化（校验侧遇 dynamic 只记信息级 finding）。同一理由，
 * 「纯增益源」（只有增伤/改伤、没有任何 damage/heal 调用）的 `damage[]` 为空是**事实**，
 * 不是未知——渲染侧由 `modifierOnly` 抑制伪 `base dmg dynamic` 标记（P1-4）。
 */
function isDynamic(block: string, literalDamage: number, literalHeal: number): boolean {
  const calls = (block.match(DAMAGE_CALL_RE) ?? []).length + (block.match(HEAL_CALL_RE) ?? []).length
  const literals = literalDamage + literalHeal
  if (calls > literals) return true
  const modifier = modifierCallStats(block)
  return modifier.calls > modifier.literalArgs
}

/**
 * 纯增益源判据（P1-4）：块内有增伤/改伤调用、但**没有任何 damage/heal 调用点** ⇒
 * 该定义自身不造成伤害/治疗。渲染侧据此抑制 `base dmg dynamic · not statically known`
 * 伪标记（狼的末路 311303、海祇之冠 312015、诸愿百眼之轮 114072 一类）——它们的
 * 「基础伤害」不是未知，而是不存在；增伤幅度另走 `bonusDamage` / `bonusDamages`。
 * 稀疏落键（只在为真时写，旧形状/结构子集逐字节退化）。
 */
function modifierOnlyOf(block: string, literalDamage: number, literalHeal: number): boolean {
  const calls = (block.match(DAMAGE_CALL_RE) ?? []).length + (block.match(HEAL_CALL_RE) ?? []).length
  if (calls > 0 || literalDamage > 0 || literalHeal > 0) return false
  return modifierCallStats(block).calls > 0
}

function skillNamesOf(block: string): string[] {
  const m = /\.skills\(([^)]*)\)/s.exec(block)
  if (!m) return []
  return m[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\w+$/.test(s))
}

// ── 效果/标签静态扫描（P3 D-c；纯本地、零网络）───────────────────────────
//
// 锚定纪律：数据包的 builder 链一律「一行一调用」，故除 summon 之外全部**行锚定**
// （`^[ \t]*\.method(`）——`.do()` 闭包内不会出现这些方法名，注释里出现的概率也极低。
// summon 是唯一在闭包内以 `c.summon(Handle)` 形态出现的（如 cards/support/adventure.ts
// 的 Tonatiuh），故用任意位形态。

/** 效果类别判据（有序：CARD_FACE_EFFECT_KINDS） */
const EFFECT_PATTERNS: ReadonlyArray<{ kind: CardFaceEffectKind; re: RegExp }> = [
  { kind: "summon", re: /\.summon\(/ },
  { kind: "support", re: /^[ \t]*\.support\(/m },
  // 装备/附属：.weapon(type) / .artifact() / .technique() / .talent(ch) / .equipment(query)
  { kind: "attachment", re: /^[ \t]*\.(?:weapon|artifact|technique|talent|equipment)\(/m },
  { kind: "status", re: /^[ \t]*\.toStatus\(/m },
  { kind: "combatStatus", re: /^[ \t]*\.toCombatStatus\(/m },
]

const SUMMON_CALL_RE = /\.summon\(\s*([A-Za-z_$][\w$]*)/g
const TAGS_CALL_RE = /^[ \t]*\.tags\(([^)]*)\)/gm
const SUPPORT_CALL_RE = /^[ \t]*\.support\(([^)]*)\)/gm
const WEAPON_CALL_RE = /^[ \t]*\.weapon\(([^)]*)\)/gm
const STRING_LITERAL_RE = /"([^"]*)"/g

/** 便捷方法的隐含标签（`.food()` 内部走 `.tags("food")`，字面量不可见，只能按方法名补） */
const IMPLIED_TAG_PATTERNS: ReadonlyArray<{ re: RegExp; tags: readonly string[] }> = [
  { re: /^[ \t]*\.(?:food|combatFood)\(/m, tags: ["food"] },
  { re: /^[ \t]*\.legend\(/m, tags: ["legend"] },
  { re: /^[ \t]*\.adventureSpot\(/m, tags: ["adventureSpot"] },
  { re: /^[ \t]*\.weapon\(/m, tags: ["weapon"] },
  { re: /^[ \t]*\.artifact\(/m, tags: ["artifact"] },
  { re: /^[ \t]*\.technique\(/m, tags: ["technique"] },
  { re: /^[ \t]*\.talent\(/m, tags: ["talent"] },
]

function quotedStringsOf(argList: string): string[] {
  const out: string[] = []
  for (const m of argList.matchAll(STRING_LITERAL_RE)) if (m[1] !== "") out.push(m[1])
  return out
}

/** 块内生成的效果类别（稳定序、去重） */
function effectKindsOf(block: string): CardFaceEffectKind[] {
  return EFFECT_PATTERNS.filter((p) => p.re.test(block)).map((p) => p.kind)
}

/** 块内标签（.tags / .support 的字符串字面量 ∪ .weapon(type) 的类型串 ∪ 便捷方法隐含；字典序去重） */
function tagsOf(block: string): string[] {
  const tags = new Set<string>()
  for (const re of [TAGS_CALL_RE, SUPPORT_CALL_RE, WEAPON_CALL_RE]) {
    for (const m of block.matchAll(re)) for (const s of quotedStringsOf(m[1])) tags.add(s)
  }
  for (const p of IMPLIED_TAG_PATTERNS) if (p.re.test(block)) for (const t of p.tags) tags.add(t)
  return [...tags].sort()
}

/** 块内 `.summon(Handle)` 的句柄名（声明序、去重） */
function summonHandlesOf(block: string): string[] {
  const out: string[] = []
  for (const m of block.matchAll(SUMMON_CALL_RE)) if (!out.includes(m[1])) out.push(m[1])
  return out
}

// ── 费用修正证据扫描（c1，2026-09-19 P2；纯本地、零网络）───────────────────
//
// 口径：**块内出现即算**——`.do()` 闭包内的 `c.attach(...)` / `e.deductAllCost()`
// 也算（证据用途 = 「这张牌**可能**产生费用修正」，宁宽勿漏；与 lint ③④ 遇 anyOf
// 整组跳过的「宁漏不误判」分工不同，消费方自行按需收窄）。
//
// 与「效果/标签静态扫描」的行首锚定（`^[ \t]*\.method(`）不同：误报风险最高的一类
// 恰好写在闭包内（322003 的 `e.deductAllCost()`、321036 的 `c.attachCostIncrease(...)`），
// 行首锚定会整批漏掉，故三条判据一律用「点调用」形态。跨定义误报由块边界
// （`parseFile` 按 `.done()` 配对切块）保证不会发生。

const COST_MOD_DEDUCT_RE = /\.(?:deductOmniCost|deductVoidCost|deductAllCost|deductCost)\(/
const COST_MOD_ATTACH_RE =
  /\.attach\(|\battachCostIncrease\b|\battachCostReduction\b|\bIneffectiveWhenPlayed\b|\bEmpowerment\b|\bNoTuningAllowed\b/
const COST_MOD_EFFECTLESS_RE = /\.makeEffectless\(|\beventEffectless\b/

/** 块内费用修正证据；三标志全假 ⇒ undefined（不写 `CardFaceDef.costMods` 键） */
function costModsOfBlock(block: string): CardFaceCostMods | undefined {
  const deducts = COST_MOD_DEDUCT_RE.test(block)
  const attaches = COST_MOD_ATTACH_RE.test(block)
  const effectless = COST_MOD_EFFECTLESS_RE.test(block)
  return deducts || attaches || effectless ? { deducts, attaches, effectless } : undefined
}

/**
 * commons 手牌附着 defId → 修正归属（**硬编码小表**；数据侧单一事实源 =
 * `packages/data/src/commons.ts:181-279`，改数据须同步此表）。
 *
 * 为什么必须硬编码：块内标识符扫描（`costModsOfBlock`）读的是**调用形态**，而
 * commons 的通用附着定义写的是「定义自身语义」的 DSL（`.addCost(...)` /
 * `.changeCostType(...)` / `.disableTuning()`）——扫不出「201 = 增费 / 206 = 费型改写」。
 * 消费方（c2/d1/e1）需要按 defId 回答「这个手牌附着是不是费用修正源」，故单列此表。
 *
 * 键的语义（与 `CardFaceCostMods` 同名标志一一对应）：
 * - `attaches`：属于手牌附着修正词表（会被 `c.attach(def, handCard)` 挂到牌上）；
 * - `deducts`：属于**减费 / 费型放宽**类（202 费用降低；206 赋能改任意骰 ⇒ 元素闸失效）；
 *   201 费用增加是反向修正，不计 deducts；
 * - `effectless`：打出无效（208）。
 */
export const COMMONS_ATTACHMENT_COST_MODS: ReadonlyMap<number, CardFaceCostMods> = new Map<number, CardFaceCostMods>([
  [201, { deducts: false, attaches: true, effectless: false }], // 费用增加：+1/层（反向修正）
  [202, { deducts: true, attaches: true, effectless: false }], // 费用降低：−1/层
  [204, { deducts: false, attaches: true, effectless: false }], // 电击：非费用修正（在手牌中时结束阶段穿透伤害）
  [206, { deducts: true, attaches: true, effectless: false }], // 赋能：费用改任意骰 + 调和出万能
  [207, { deducts: false, attaches: true, effectless: false }], // 不可调和：disableTuning
  [208, { deducts: false, attaches: true, effectless: true }], // 无效化：makeEffectless
])

/**
 * commons 手牌附着 defId 的修正归属（未收录 defId → undefined；查询接口）。
 *
 * 消费分工：**附着 defId（201/202/204/206/207/208）走本函数**（块内扫描读不出通用
 * 附着的语义，见上表注释；同一 defId 的两读可能不同，例如 202 扫描 attaches=false、
 * 本表 true）；**支援 / 状态 / 装备 / 技能等「修正来源」defId 走 `table.costModsOf`**。
 */
export function attachmentCostModsOf(defId: number): CardFaceCostMods | undefined {
  return COMMONS_ATTACHMENT_COST_MODS.get(defId)
}

/** 三标志是否有任一为真（消费方过滤「无修正证据」的便捷判据） */
export function hasCostMods(m: CardFaceCostMods | undefined): boolean {
  return m !== undefined && (m.deducts || m.attaches || m.effectless)
}

/** 已知但无修正证据的统一返回（与 undefined = 查不到 相区分） */
const NO_COST_MODS: CardFaceCostMods = Object.freeze({ deducts: false, attaches: false, effectless: false })

// ── 卡面事实扫描（P0-2，2026-09-19；纯本地、零网络）─────────────────────────
//
// 与 costMods 的「点调用」形态一致（闭包内的 `c.drawCards(...)` / `e.increaseDamage(...)`
// 也算）；区别是本组要**取参数**，故不能用单行正则——按括号配平切出每个调用点的实参串，
// 再按顶层逗号拆分。注释与字符串内的括号不参与配平（否则 `// )` 一类备注会截断实参串）。

/** 一个调用点：块内偏移（`m.index`，用于触发式判定）+ 实参串（不含方法名与注释/字符串内容） */
interface CallSite {
  index: number
  args: string
}

/** 该调用的调用点（`.method(` 与配对 `)` 之间；跨行、含嵌套括号；不含注释与字符串内容） */
function callSitesOf(block: string, method: string): CallSite[] {
  const re = new RegExp(`\\.${method}\\(`, "g")
  const out: CallSite[] = []
  for (const m of block.matchAll(re)) {
    const open = m.index + m[0].length
    let depth = 1
    let quote: string | null = null
    let i = open
    for (; i < block.length; i++) {
      const ch = block[i]
      if (quote !== null) {
        if (ch === "\\") {
          i++
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch
        continue
      }
      if (ch === "/" && block[i + 1] === "/") {
        const nl = block.indexOf("\n", i)
        if (nl === -1) break
        i = nl
        continue
      }
      if (ch === "/" && block[i + 1] === "*") {
        const close = block.indexOf("*/", i + 2)
        if (close === -1) break
        i = close + 1
        continue
      }
      if (ch === "(") depth++
      else if (ch === ")") {
        depth--
        if (depth === 0) break
      }
    }
    out.push({ index: m.index, args: block.slice(open, i) })
  }
  return out
}

/** 该调用的实参串列表（`callSitesOf` 的只取实参视图） */
function callArgsOf(block: string, method: string): string[] {
  return callSitesOf(block, method).map((s) => s.args)
}

/**
 * 块内首个**触发标记**的偏移（`.on(` / `.onDispose(` / `.toCombatStatus(` / `.toStatus(`）；
 * 无标记 ⇒ undefined。触发式产出的判据 = 调用点偏移 > 该值（见 `CardFaceTriggerDerived`）。
 *
 * 只看文本偏移、不做控制流分析（注释/字符串里的 `.on(` 也会算数 ⇒ 只会**多**判触发式）；
 * 消费方是 advisory，宁可漏报不误指控，故再把「存在打出即执行的产出口」排除掉（见下）。
 */
function firstTriggerCallOffset(block: string): number | undefined {
  const re = /\.(?:onDispose|toCombatStatus|toStatus|on)\(/g
  let best: number | undefined
  for (const m of block.matchAll(re)) {
    if (best === undefined || m.index < best) best = m.index
  }
  return best
}

/** 实参串 → 顶层实参列表（忽略字符串内的逗号；空尾参丢弃） */
function splitTopLevelArgs(args: string): string[] {
  const out: string[] = []
  let cur = ""
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < args.length; i++) {
    const ch = args[i]
    if (quote !== null) {
      cur += ch
      if (ch === "\\") {
        cur += args[++i] ?? ""
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch
      cur += ch
      continue
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" || ch === "]" || ch === "}") depth--
    if (ch === "," && depth === 0) {
      out.push(cur)
      cur = ""
      continue
    }
    cur += ch
  }
  if (cur.trim() !== "") out.push(cur)
  return out.map((s) => s.trim())
}

/** 独立整数字面量（`"2"` ⇒ 2；`"4 - handsLength"` / `"bubbleCount"` ⇒ undefined） */
function numericLiteral(arg: string | undefined): number | undefined {
  if (arg === undefined) return undefined
  return /^\d+$/.test(arg) ? Number(arg) : undefined
}

/** 块内 `.method(N)` 的首参数字面量集合（顺序 = 出现序） */
function leadingLiteralsOf(block: string, method: string): number[] {
  const out: number[] = []
  for (const args of callArgsOf(block, method)) {
    const n = numericLiteral(splitTopLevelArgs(args)[0])
    if (n !== undefined) out.push(n)
  }
  return out
}

/** 上界口径：多个不同字面量取最大（见 `CardFaceFacts` 接口注释）；无字面量 ⇒ undefined */
function upperBoundLiteral(values: readonly number[]): number | undefined {
  return values.length > 0 ? Math.max(...values) : undefined
}

const BARE_IDENTIFIER_RE = /^[A-Za-z_$][\w$]*$/
/** 句柄实参形态：裸标识符 / 数字字面量，两种都可带 `as <Type>` 断言（如 `1220512 as SkillHandle`） */
const HANDLE_ARG_RE = /^(\d+|[A-Za-z_$][\w$]*)(?:\s+as\s+[\w$.<>[\]]+)?$/

/**
 * 句柄实参 → defId（P0-2 的准备关系解析）：数字字面量直接取，标识符经 `resolveSymbol`
 * （同文件符号优先、再全局唯一符号）。解析不出（裸变量、`c.random([...])`、类型断言
 * 之外的复杂表达式）⇒ undefined；调用方一律跳过该条（宁可缺，不可错）。
 */
function handleDefIdOf(arg: string | undefined, resolveSymbol?: (name: string) => number | undefined): number | undefined {
  if (arg === undefined) return undefined
  const m = HANDLE_ARG_RE.exec(arg)
  if (!m) return undefined
  return /^\d+$/.test(m[1]) ? Number(m[1]) : resolveSymbol?.(m[1])
}

/**
 * 块内卡面事实扫描（P0-2 的唯一组装点；纯函数，可单测）。稀疏落键（见 `CardFaceFacts`）。
 *
 * `resolveSymbol`：块内符号名（如 `.transformDefinition("@master", CrimsonWitchOfEmbers)`
 * 的 `CrimsonWitchOfEmbers`）→ defId。缺省 ⇒ 只落 `transforms` 布尔、不出 `transformsTo`
 * （与句柄解析同纪律：解析不出就不猜）。
 */
export function scanCardFaceFacts(block: string, resolveSymbol?: (name: string) => number | undefined): CardFaceFacts {
  const facts: CardFaceFacts = {}
  // 触发标记偏移（2026-09-21）：产出是否「打出即得」的判据见 CardFaceTriggerDerived
  const triggerOffset = firstTriggerCallOffset(block)
  const isTriggerDerivedAt = (index: number): boolean => triggerOffset !== undefined && index > triggerOffset
  /** 全部产出口都在触发标记之后（无产出口 ⇒ false；见 CardFaceTriggerDerived 的「全产出口」口径） */
  const allSitesTriggerDerived = (sites: readonly CallSite[]): boolean =>
    sites.length > 0 && sites.every((site) => isTriggerDerivedAt(site.index))

  // 抽牌 / 检索：`.drawCards(N)` / `.drawCards(N, { withTag: "x" })`
  const drawSites = callSitesOf(block, "drawCards")
  const drawCounts: number[] = []
  let tutorTag: string | undefined
  for (const { args } of drawSites) {
    const parts = splitTopLevelArgs(args)
    const n = numericLiteral(parts[0])
    if (n !== undefined) drawCounts.push(n)
    if (tutorTag === undefined && parts[1] !== undefined) {
      const tagged = /withTag\s*:\s*"([^"]*)"/.exec(parts[1])
      if (tagged && tagged[1] !== "") tutorTag = tagged[1]
    }
  }
  const draws = upperBoundLiteral(drawCounts)
  if (draws !== undefined) facts.draws = draws
  if (tutorTag !== undefined) facts.tutorTag = tutorTag
  const drawsTriggerDerived = allSitesTriggerDerived(drawSites)

  // 造牌入手：`.createHandCard(...)`（defId 可能是符号/变量，只记布尔）
  if (callArgsOf(block, "createHandCard").length > 0) facts.createsHandCard = true

  // 产骰：`.generateDice(type, N)` —— 数量恒为末参
  const diceSites = callSitesOf(block, "generateDice")
  const diceCounts: number[] = []
  for (const { args } of diceSites) {
    const parts = splitTopLevelArgs(args)
    const n = numericLiteral(parts[parts.length - 1])
    if (n !== undefined) diceCounts.push(n)
  }
  const producesDice = upperBoundLiteral(diceCounts)
  if (producesDice !== undefined) facts.producesDice = producesDice
  const diceTriggerDerived = allSitesTriggerDerived(diceSites)

  // 骰操作（参数形态不齐，只记布尔）
  if (callArgsOf(block, "fixDice").length > 0) facts.fixesDice = true
  if (callArgsOf(block, "convertDice").length > 0) facts.convertsDice = true
  if (callArgsOf(block, "absorbDice").length > 0) facts.absorbsDice = true

  // 充能：`.gainEnergy(N, target)` / `.loseEnergy(N)`
  const energySites = callSitesOf(block, "gainEnergy")
  const energyLiterals: number[] = []
  for (const { args } of energySites) {
    const n = numericLiteral(splitTopLevelArgs(args)[0])
    if (n !== undefined) energyLiterals.push(n)
  }
  const grantsEnergy = upperBoundLiteral(energyLiterals)
  if (grantsEnergy !== undefined) facts.grantsEnergy = grantsEnergy
  const energyTriggerDerived = allSitesTriggerDerived(energySites)
  const drainsEnergy = upperBoundLiteral(leadingLiteralsOf(block, "loseEnergy"))
  if (drainsEnergy !== undefined) facts.drainsEnergy = drainsEnergy

  // 触发式产出派生位（2026-09-21）：只在对应基础事实存在时落键（稀疏；见 CardFaceTriggerDerived）
  const triggerDerived: CardFaceTriggerDerived = {}
  if (draws !== undefined && drawsTriggerDerived) triggerDerived.draws = true
  if (producesDice !== undefined && diceTriggerDerived) triggerDerived.dice = true
  if (grantsEnergy !== undefined && energyTriggerDerived) triggerDerived.energy = true
  if (triggerDerived.draws !== undefined || triggerDerived.dice !== undefined || triggerDerived.energy !== undefined) {
    facts.triggerDerived = triggerDerived
  }

  // 战斗数值：`.increaseDamage(N)` / `.decreaseDamage(N)` / `.shield(N[, max])`
  // P1-4：增伤落**字面量集合**（升序去重）+ 上界单值两视图（`bonusDamage` 语义不变）
  const bonusDamages = [...new Set(leadingLiteralsOf(block, "increaseDamage"))].sort((a, b) => a - b)
  if (bonusDamages.length > 0) {
    facts.bonusDamages = bonusDamages
    facts.bonusDamage = bonusDamages[bonusDamages.length - 1]
  }
  const reducesDamageTaken = upperBoundLiteral(leadingLiteralsOf(block, "decreaseDamage"))
  if (reducesDamageTaken !== undefined) facts.reducesDamageTaken = reducesDamageTaken
  const shieldPoints = upperBoundLiteral(leadingLiteralsOf(block, "shield"))
  if (shieldPoints !== undefined) facts.shieldPoints = shieldPoints

  // 准备关系（P0-2）：`.prepared()` 标记 + 本块生成的状态句柄 + 状态块的 `.prepare(Handle)`
  if (/^[ \t]*\.prepared\(\)/m.test(block)) facts.prepared = true
  const createsStatusIds: number[] = []
  for (const method of ["characterStatus", "combatStatus"] as const) {
    for (const args of callArgsOf(block, method)) {
      const id = handleDefIdOf(splitTopLevelArgs(args)[0], resolveSymbol)
      if (id !== undefined && !createsStatusIds.includes(id)) createsStatusIds.push(id)
    }
  }
  if (createsStatusIds.length > 0) facts.createsStatusIds = createsStatusIds
  // 卡牌**链级**形态（B2，2026-09-21）：`.toStatus(id, target)` / `.toCombatStatus(id)`
  // 直接创建状态并继续描述它（见 CardFaceFacts.grantsStatusIds 的注释）。
  // 注意 `callSitesOf` 用 `\.toStatus\(` —— 不会误配 `.toCombatStatus(`（"Combat" 在中间）。
  const grantsStatusIds: number[] = []
  for (const method of ["toStatus", "toCombatStatus"] as const) {
    for (const args of callArgsOf(block, method)) {
      const id = handleDefIdOf(splitTopLevelArgs(args)[0], resolveSymbol)
      if (id !== undefined && !grantsStatusIds.includes(id)) grantsStatusIds.push(id)
    }
  }
  if (grantsStatusIds.length > 0) facts.grantsStatusIds = grantsStatusIds
  const prepareSkillIds: number[] = []
  for (const args of callArgsOf(block, "prepare")) {
    const id = handleDefIdOf(splitTopLevelArgs(args)[0], resolveSymbol)
    if (id !== undefined && !prepareSkillIds.includes(id)) prepareSkillIds.push(id)
  }
  if (prepareSkillIds.length > 0) facts.prepareSkillIds = prepareSkillIds

  // 变形：`.transformDefinition(target, newDef)`（第二参 = 变形目标）
  const transformsTo: number[] = []
  let transforms = false
  for (const args of callArgsOf(block, "transformDefinition")) {
    transforms = true
    const target = splitTopLevelArgs(args)[1]
    if (target === undefined) continue
    const id = numericLiteral(target) ?? (BARE_IDENTIFIER_RE.test(target) ? resolveSymbol?.(target) : undefined)
    if (id !== undefined && !transformsTo.includes(id)) transformsTo.push(id)
  }
  if (transforms) {
    facts.transforms = true
    if (transformsTo.length > 0) facts.transformsTo = transformsTo
  }

  return facts
}

/**
 * JSDoc `@name` → defId 索引（P0-2 附带；起草期实体段 / 生成卡段 `#<defId>` 的取数面）。
 *
 * 为什么需要它：`DeckContext.entityDescriptions` / `generatedHandCardDescriptions` 只带
 * **本地化名**（`deck-context.ts` 的 `nameToId` 建完即丢 id），而 `gameData.entities` 的
 * `EntityDefinition` 不含 name——渲染侧拿不到 defId。数据包源码的 JSDoc `@name` 是同一
 * 事实源，故按名建反查表（`parseFile` 顺带取，零额外 I/O）。
 *
 * 歧义纪律：同名不同 defId（菲谢尔两个「奥兹」114011/114012；「夜魂加持」11 个 status）
 * **弃键**——消费方按「拿不到」退化为旧形态（宁可不标，不误标）。
 */
function adjacentJsdoc(source: string, startIdx: number): string | undefined {
  const chunk = source.slice(0, startIdx)
  const end = chunk.lastIndexOf("*/")
  if (end === -1) return undefined
  const start = chunk.lastIndexOf("/**", end)
  if (start === -1) return undefined
  // `*/` 与定义之间只允许空白：否则最近的那段 JSDoc 属于上一个定义（它自己没写 JSDoc）
  if (chunk.slice(end + 2).trim() !== "") return undefined
  return chunk.slice(start + 3, end)
}

/** 名字规范化（与 deck-context 的 `normalizedNames` 同口径：去书名号、去首尾空白） */
function normalizeDefName(name: string): string {
  return name.replace(/[「」]/g, "").trim()
}

function parseFile(source: string, includeSourceText: boolean): RawEntry[] {
  const starts = [...source.matchAll(START_RE)]
  const ends = [...source.matchAll(END_RE)]
  const entries: RawEntry[] = []
  let ei = 0
  for (const m of starts) {
    const kind = KIND_BY_BUILDER[m[2]]
    if (kind === undefined) continue
    const startIdx = m.index!
    while (ei < ends.length && ends[ei].index! < startIdx) ei++
    const endIdx = ei < ends.length ? ends[ei].index! : source.length
    const rawName = m[1]
    const name = rawName.startsWith("[") ? (/\w+/.exec(rawName)?.[0] ?? "") : rawName
    const doc = adjacentJsdoc(source, startIdx) ?? ""
    const displayName = /@name[ \t]+(.+)/.exec(doc)?.[1]?.trim()
    const description = includeSourceText && displayName && Number(/@id\s+(\d+)/.exec(doc)?.[1]) === Number(m[3])
      ? /@description\b([\s\S]*)/.exec(doc)?.[1].replace(/^[ \t]*\* ?/gm, "").split(/\n\s*@/)[0].trim()
      : undefined
    entries.push({
      name,
      kind,
      defId: Number(m[3]),
      block: source.slice(startIdx, endIdx),
      arrayForm: rawName.startsWith("["),
      displayName,
      ...(displayName && description ? { sourceText: { name: displayName, description } } : {}),
    })
    if (ei < ends.length) ei++
  }
  return entries
}

function toDef(
  entry: RawEntry,
  fileVars: ReadonlyMap<string, number>,
  globalVars: ReadonlyMap<string, number>,
  sourceFile: string,
): CardFaceDef {
  const b = entry.block
  const { damage, heal } = damageAndHealOf(b)
  const def: CardFaceDef = {
    defId: entry.defId,
    kind: entry.kind,
    sourceFile,
    ...(entry.sourceText ? { sourceText: entry.sourceText } : {}),
    since: strField(b, /\.since\("([^"]+)"\)/),
    until: strField(b, /\.until\("([^"]+)"\)/),
    health: intField(b, /\.health\((\d+)\)/),
    energy: intField(b, /\.energy\((\d+)\)/),
    usage: intField(b, /\.usage\((\d+)/),
    costs: costsOf(b),
    damage,
    heal,
    dynamic: isDynamic(b, damage.length, heal.length),
    skillType: entry.kind === "skill" ? strField(b, /\.type\("([^"]+)"\)/) : undefined,
    skillIds: [],
    creates: effectKindsOf(b),
    tags: tagsOf(b),
    summonHandles: summonHandlesOf(b),
  }
  // 纯增益源标记（P1-4）：稀疏落键（为真才写，旧形状逐字节不变）
  if (modifierOnlyOf(b, damage.length, heal.length)) def.modifierOnly = true
  // 互斥分支 / 条件段（2026-11）：只在**与 Σ 段不同**时才落键（稀疏；无此类写法的定义
  // 形状与旧产物逐字节不变）。口径见 CardFaceDef.damageMax / damageGuaranteed。
  const totals = damageTotalsOf(b, damage)
  if (totals.max !== totals.naive) def.damageMax = totals.max
  if (totals.guaranteed !== totals.naive) def.damageGuaranteed = totals.guaranteed
  // 费用修正证据（c1）：**有才写键**（增量可选键；无证据的旧形状逐字节不变，
  // `costModsOf` 仍会用三假对象回答「查到了、无证据」）
  const costMods = costModsOfBlock(b)
  if (costMods) def.costMods = costMods
  // 卡面事实扫描（P0-2）：稀疏落键（无命中即不写键，旧形状逐字节不变）；
  // transformsTo 复用 character.skillIds 的同一符号解析设施（同文件 → 全局唯一）
  Object.assign(def, scanCardFaceFacts(b, (n) => fileVars.get(n) ?? globalVars.get(n)))
  if (entry.kind === "character") {
    def.skillIds = skillNamesOf(b)
      .map((n) => fileVars.get(n) ?? globalVars.get(n))
      .filter((id): id is number => id !== undefined)
  }
  return def
}

function versionIndex(version: string | undefined): number {
  if (version === undefined) return 0
  return (VERSIONS as readonly string[]).indexOf(version)
}

/**
 * 复刻 core `resolveOfficialVersion`：`.since` 门先判（版本早于 since → 不存在），
 * 再取 `until >= 目标版本` 中 until 最小者（旧版覆盖），否则取 since 定义。
 */
function resolveActive(defs: readonly CardFaceDef[], version: string): CardFaceDef | undefined {
  const sinceDef = defs.find((d) => d.until === undefined)
  if (sinceDef === undefined) return undefined
  const sinceIdx = sinceDef.since === undefined ? 0 : versionIndex(sinceDef.since)
  if (sinceIdx >= 0 && versionIndex(version) < sinceIdx) return undefined
  const untilCands = defs
    .filter((d) => d.until !== undefined && versionIndex(d.until) >= versionIndex(version))
    .sort((a, b) => versionIndex(a.until) - versionIndex(b.until))
  return untilCands[0] ?? sinceDef
}

function hasCharactersDir(dir: string): boolean {
  try {
    return readdirSync(dir).length > 0
  } catch {
    return false
  }
}

/**
 * 数据包 src 目录解析：`@gi-tcg/data` 的 exports 未开放 ./package.json，
 * 依次尝试 package.json 子路径、`internal/*` 源码子路径，最后按 monorepo 相对布局
 * （与 threat.ts 的源码定位同口径）；均不可得时返回 null（空表降级）。
 */
function dataSrcDirOf(): string | null {
  const require = createRequire(import.meta.url)
  for (const specifier of ["@gi-tcg/data/package.json", "@gi-tcg/data/internal/index.ts"]) {
    try {
      const resolved = require.resolve(specifier)
      const srcDir = join(dirname(resolved), specifier.endsWith("package.json") ? "src" : "")
      if (hasCharactersDir(join(srcDir, "characters"))) return srcDir
    } catch { /* 该解析路径不可用 */ }
  }
  const relative = join(import.meta.dirname, "..", "..", "..", "..", "data", "src")
  return hasCharactersDir(join(relative, "characters")) ? relative : null
}

function collectSourceFiles(srcDir: string): string[] {
  const files: string[] = []
  const charsDir = join(srcDir, "characters")
  try {
    for (const elem of readdirSync(charsDir, { withFileTypes: true })) {
      if (!elem.isDirectory()) continue
      const elemDir = join(charsDir, elem.name)
      for (const f of readdirSync(elemDir)) {
        if (f.endsWith(".ts")) files.push(join(elemDir, f))
      }
    }
  } catch { /* 目录不可读 → 空表 */ }
  const walk = (dir: string): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith(".ts")) files.push(p)
    }
  }
  walk(join(srcDir, "cards"))
  try {
    for (const f of readdirSync(join(srcDir, "old_versions"))) {
      if (f.endsWith(".ts")) files.push(join(srcDir, "old_versions", f))
    }
  } catch { /* 旧版目录可选 */ }
  files.push(join(srcDir, "commons.ts"))
  return files
}

/** 由 CardFaceDef 装配有界效果视图（真实表与测试桩共用的唯一装配点） */
export function cardFaceEffectOf(d: CardFaceDef): CardFaceEffect {
  return { defId: d.defId, kind: d.kind, creates: d.creates, tags: d.tags, summonHandles: d.summonHandles }
}

/** 符号表累加：同名同 defId 幂等；同名不同 defId ⇒ 撤键并记为歧义（此后不再接受该名） */
function accumulateSymbol(map: Map<string, number>, conflicted: Set<string>, name: string, defId: number): void {
  if (conflicted.has(name)) return
  const prev = map.get(name)
  if (prev === undefined) map.set(name, defId)
  else if (prev !== defId) {
    map.delete(name)
    conflicted.add(name)
  }
}

/** 数据包 src 下的相对路径（CardFaceDef.sourceFile 与句柄表的键同口径） */
function relSourcePath(file: string, srcDir: string): string {
  return file.startsWith(srcDir) ? file.slice(srcDir.length + 1).replace(/\\/g, "/") : file
}

const TABLE_CACHE = new Map<string, CardFaceTable>()

export function buildCardFaceTable(opts: { dataSrcDir?: string; gameVersion?: string; includeSourceText?: boolean } = {}): CardFaceTable {
  const srcDir = opts.dataSrcDir ?? dataSrcDirOf()
  const gameVersion = opts.gameVersion !== undefined && versionIndex(opts.gameVersion) >= 0
    ? opts.gameVersion
    : CURRENT_VERSION
  if (srcDir === null) return emptyTable(gameVersion)
  const includeSourceText = opts.includeSourceText === true
  const cacheKey = JSON.stringify([srcDir, gameVersion, includeSourceText])
  const cached = TABLE_CACHE.get(cacheKey)
  if (cached) return cached

  const perFile: Array<{ file: string; rel: string; entries: RawEntry[] }> = []
  const globalVars = new Map<string, number | null>()
  // ── 召唤物句柄表（P2-4 Tier 1）────────────────────────────────────────
  // `.summon(Handle)` 的 Handle 是数据包模块级符号（`const Oz01 = summon(114012)`），
  // 故沿用 character.skillIds 的同一解析设施，但**只收 kind==="summon" 的非数组形态
  // 定义**：同名不同 defId（歧义）一律弃键，消费方按「查不到」退化。
  const summonHandlesByFile = new Map<string, Map<string, number>>()
  const summonHandlesGlobal = new Map<string, number>()
  const summonHandleConflicts = new Set<string>()
  for (const file of collectSourceFiles(srcDir)) {
    let source: string
    try {
      source = readFileSync(file, "utf-8")
    } catch {
      continue
    }
    const entries = parseFile(source, includeSourceText)
    if (entries.length === 0) continue
    const rel = relSourcePath(file, srcDir)
    const fileSummonHandles = new Map<string, number>()
    const fileConflicts = new Set<string>()
    for (const e of entries) {
      if (e.name === "") continue
      const prev = globalVars.get(e.name)
      if (prev === undefined) globalVars.set(e.name, e.defId)
      else if (prev !== e.defId) globalVars.set(e.name, null)
      if (e.kind !== "summon" || e.arrayForm) continue
      accumulateSymbol(fileSummonHandles, fileConflicts, e.name, e.defId)
      accumulateSymbol(summonHandlesGlobal, summonHandleConflicts, e.name, e.defId)
    }
    summonHandlesByFile.set(rel, fileSummonHandles)
    perFile.push({ file, rel, entries })
  }
  const globalUnique = new Map<string, number>()
  for (const [name, id] of globalVars) if (id !== null) globalUnique.set(name, id)

  // ── JSDoc `@name` → defId 反查表（P0-2；供 deck-detail 实体段/生成卡段带 defId）──
  // 键 = 规范化名 → 类别 → defId；同类别同名不同 defId ⇒ 记 null（该类别弃键）。
  // 旧版覆盖（old_versions）同 defId ⇒ 幂等。
  const nameKindIds = new Map<string, Map<CardFaceKind, number | null>>()
  // 反向表（P0-2 `nameOf`）：defId → 类别 → JSDoc 名。同 defId 跨旧版覆盖同 ⇒ 幂等；
  // 同 defId 同类别不同名（理论上不该发生）⇒ 保留先见者，永不抛错。
  const nameByKind = new Map<CardFaceKind, Map<number, string>>()
  for (const { entries } of perFile) {
    for (const e of entries) {
      if (e.displayName === undefined) continue
      const key = normalizeDefName(e.displayName)
      if (key === "") continue
      const byKind = nameKindIds.get(key) ?? new Map<CardFaceKind, number | null>()
      const prev = byKind.get(e.kind)
      if (prev === undefined) byKind.set(e.kind, e.defId)
      else if (prev !== e.defId) byKind.set(e.kind, null)
      nameKindIds.set(key, byKind)
      const nameStore = nameByKind.get(e.kind) ?? new Map<number, string>()
      if (!nameStore.has(e.defId)) nameStore.set(e.defId, key)
      nameByKind.set(e.kind, nameStore)
    }
  }
  const ALL_FACE_KINDS = Object.keys(KIND_BY_BUILDER) as CardFaceKind[]
  const defIdByName = (name: string, kinds?: readonly CardFaceKind[]): number | undefined => {
    const byKind = nameKindIds.get(normalizeDefName(name))
    if (byKind === undefined) return undefined
    const ids = new Set<number>()
    for (const kind of kinds ?? ALL_FACE_KINDS) {
      const id = byKind.get(kind)
      if (typeof id === "number") ids.add(id)
    }
    return ids.size === 1 ? [...ids][0] : undefined
  }

  // defId 在不同 builder 类别中可复现（如 2602 同时是 extension 与若陀龙王）：
  // 先按类别分别做版本选择，再按优先级取 get(defId) 的返回类别。
  const byKind = new Map<CardFaceKind, Map<number, CardFaceDef[]>>()
  for (const { rel, entries } of perFile) {
    const fileVars = new Map<string, number>()
    for (const e of entries) if (e.name !== "") fileVars.set(e.name, e.defId)
    for (const e of entries) {
      const def = toDef(e, fileVars, globalUnique, rel)
      const store = byKind.get(def.kind) ?? new Map<number, CardFaceDef[]>()
      store.set(def.defId, [...(store.get(def.defId) ?? []), def])
      byKind.set(def.kind, store)
    }
  }
  const activeByKind = new Map<CardFaceKind, Map<number, CardFaceDef>>()
  for (const [kind, store] of byKind) {
    const active = new Map<number, CardFaceDef>()
    for (const [id, defs] of store) {
      const chosen = resolveActive(defs, gameVersion)
      if (chosen) active.set(id, chosen)
    }
    activeByKind.set(kind, active)
  }
  const defOfKind = (kind: CardFaceKind, defId: number): CardFaceDef | undefined =>
    activeByKind.get(kind)?.get(defId)
  const get = (defId: number): CardFaceDef | undefined => {
    for (const kind of KIND_PRIORITY) {
      const d = defOfKind(kind, defId)
      if (d) return d
    }
    return undefined
  }
  const skillsOf = (charDefId: number): CardFaceDef[] => {
    const ch = defOfKind("character", charDefId)
    if (!ch) return []
    return ch.skillIds
      .map((id) => defOfKind("skill", id))
      .filter((d): d is CardFaceDef => d !== undefined)
  }
  /**
   * 句柄 → 召唤物 defId：先查**该定义所在文件**的 summon 符号表（数据包的句柄多为
   * 同文件 const），再查全局唯一符号（commons.ts 一类跨文件共享）。歧义/未解析 ⇒
   * undefined（消费方按「查不到」退化）。
   */
  const resolveSummonHandle = (handle: string, sourceFile: string): number | undefined => {
    const local = summonHandlesByFile.get(sourceFile)?.get(handle)
    if (local !== undefined) return local
    return summonHandlesGlobal.get(handle)
  }
  const resolveSummonHandles = (defId: number): CardFaceSummonHandle[] => {
    const d = get(defId)
    if (!d || d.summonHandles.length === 0) return []
    return d.summonHandles.map((handle) => {
      const resolved = resolveSummonHandle(handle, d.sourceFile)
      return resolved === undefined ? { handle } : { handle, defId: resolved }
    })
  }
  const table: CardFaceTable = {
    gameVersion,
    size: KIND_PRIORITY.reduce((s, kind) => s + (activeByKind.get(kind)?.size ?? 0), 0),
    get,
    skillsOf,
    skillOfType: (charDefId, skillType) => skillsOf(charDefId).find((d) => d.skillType === skillType),
    baseDamageOf: (defId) => {
      const d = get(defId)
      if (!d || d.dynamic) return undefined
      return d.damage[0]
    },
    // P1-5：单次结算的字面量上界（不含 endPhase）；**互斥分支不相加**（见 damageMax）。
    // dynamic 只表示还有非字面量成分，字面量上界本身仍是可用的静态真值。
    baseDamageSumOf: (defId) => {
      const d = get(defId)
      if (!d) return undefined
      const segments = d.damage.filter((x) => x.endPhase !== true)
      if (segments.length === 0) return undefined
      return d.damageMax ?? segments.reduce((s, x) => s + x.value, 0)
    },
    // 保底口径（damage_min / kills 只能读它）：互斥组取最小、条件段计 0
    baseDamageGuaranteedOf: (defId) => {
      const d = get(defId)
      if (!d) return undefined
      const segments = d.damage.filter((x) => x.endPhase !== true)
      if (segments.length === 0) return undefined
      return d.damageGuaranteed ?? d.damageMax ?? segments.reduce((s, x) => s + x.value, 0)
    },
    // P0-2：准备关系（技能 → 其生成的状态 → 状态 `.prepare(…)` 的目标技能）
    preparedSkillIdsOf: (defId) => {
      const d = get(defId)
      if (!d?.createsStatusIds) return []
      const out: number[] = []
      for (const statusId of d.createsStatusIds) {
        for (const skillId of get(statusId)?.prepareSkillIds ?? []) {
          if (!out.includes(skillId)) out.push(skillId)
        }
      }
      return out
    },
    nameOf: (defId) => {
      for (const kind of KIND_PRIORITY) {
        const name = nameByKind.get(kind)?.get(defId)
        if (name !== undefined) return name
      }
      return undefined
    },
    // ⑪ 词表取数面：`nameOf` 的正向枚举（同一 `nameByKind`，不再扫一遍源码）。
    // 只枚举有 JSDoc `@name` 的定义；类别过滤/歧义处理留给消费方。
    faceNames: () => {
      const out: CardFaceNameEntry[] = []
      for (const [kind, store] of nameByKind) {
        for (const [defId, name] of store) out.push({ defId, kind, name })
      }
      return out
    },
    effectOf: (defId) => {
      const d = get(defId)
      return d ? cardFaceEffectOf(d) : undefined
    },
    summonFaceOf: (defId) => defOfKind("summon", defId),
    resolveSummonHandles,
    costModsOf: (defId) => {
      const d = get(defId)
      return d ? (d.costMods ?? NO_COST_MODS) : undefined
    },
    defIdByName,
  }
  TABLE_CACHE.set(cacheKey, table)
  return table
}

function emptyTable(gameVersion: string): CardFaceTable {
  return {
    gameVersion,
    size: 0,
    get: () => undefined,
    skillsOf: () => [],
    skillOfType: () => undefined,
    baseDamageOf: () => undefined,
    baseDamageSumOf: () => undefined,
    baseDamageGuaranteedOf: () => undefined,
    preparedSkillIdsOf: () => [],
    nameOf: () => undefined,
    faceNames: () => [],
    effectOf: () => undefined,
    summonFaceOf: () => undefined,
    resolveSummonHandles: () => [],
    costModsOf: () => undefined,
    defIdByName: () => undefined,
  }
}
