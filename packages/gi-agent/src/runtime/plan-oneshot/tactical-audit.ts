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
 * tactical-audit —— 回合内求解器的**可信审计表 + 版本解析**（零 IO、纯函数）。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * L118-119（行动权证明）与 L169-174（阶段二验收）。本文件把"什么被授权可信"从引擎克隆里
 * 独立出来，只回答两个问题：
 *
 * 1. **这一局是哪个版本、用哪份数据**（{@link resolveTacticalVersion}）；
 * 2. **这个版本 + 这个用途，哪些 defId 已被单独审过**（{@link trustedTacticalAuditOf}）。
 *
 * ## 三条纪律
 *
 * - **按用途分表**：`action`（行动克隆：斩杀 / 产骰 / 多步线）与 `end-phase`（结束阶段投影）
 *   审的是不同的面，**不可互相冒用**。典型反例是 `205` 雷暴云：它的 `endPhase` 触发是纯伤害，
 *   但 `on("enter")` / `on("gainUsage")` 读**对手手牌身份**并调用 `c.random` ⇒ 只能进
 *   `end-phase` 表，绝不能进 `action` 表。
 * - **版本绑定**：表按 `Version` 建索引；没有该版本的表 ⇒ `null` ⇒ 上游 `full === false`
 *   （fail-closed）。绝不拿当前版本的表套旧局。
 * - **调用方不能自证**：条目只能来自本表；上游不接受调用方传入的 defId 列表。
 *
 * ## 审计判据（每个 defId 都要过这几关，缺一即拒）
 *
 * 审计的是"**这个 def 的结算逻辑读了哪些状态**"，不是"这个 id 在不在数据里"。凡读取下列
 * 公开视图（`tactical-public-engine.ts` 的 `viewObservationOf`）**不暴露**的状态，即判不安全：
 *
 * | 不暴露的状态 | 读它的 API | 克隆里的后果 |
 * |---|---|---|
 * | 本回合技能使用记录 | `countOfSkill()`（`builder/context/skill.ts` L604-620 读 `player.roundSkillLog`） | 视图路径把 `roundSkillLog` 置空 ⇒ 恒 0 |
 * | 阶段伤害/反应历史 | `hasPhaseDamage()` / `hasPhaseReaction()`（同文件 L622+ 读 `phaseDamageLog`） | 克隆置空 ⇒ 恒 false |
 * | 牌堆内容与牌序 | 任何 `drawCards` / `pile` 查询 | 克隆牌堆为空 ⇒ 抽不到牌 |
 * | 对手手牌身份 | `c.oppPlayer.hands` / `c.random(…hands)` | 克隆对手手牌为空 |
 *
 * `exposeCharacter` 暴露角色实体列表；`hasEquipment` 的结论必须来自该列表。所有在场实体
 * （含角色实体）按用途审计，嵌套 attachment 没有审计即拒绝。未知装备不是“没有装备”。
 */

import { CURRENT_VERSION, VERSIONS, type GameData, type Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"

// ── 用途 ──────────────────────────────────────────────────────────────────

/** 审计用途：行动克隆与结束阶段投影的可信面不同，不可互相冒用 */
export type TacticalAuditPurpose = "action" | "end-phase"

/** 一份**用途绑定 + 版本绑定**的可信审计条目 */
export interface TacticalAuditEntry {
  /** 该条目的口径版本（必须与运行版本一致才可用） */
  readonly version: Version
  /** 该用途下已审计的角色技能 defId */
  readonly skills: readonly number[]
  /** 该用途下已审计的手牌 defId（`action` 用途；`end-phase` 通常为空） */
  readonly cards: readonly number[]
  /**
   * 该用途下已审计的实体 defId（两种用途都是**入场时允许在场**的集合；
   * 未收录即 fail-closed，由上游 `unaudited-field-entities` / `unaudited-endphase-entities` 判定）。
   *
   * - `end-phase`：只要求其 `endPhase` 触发面在读集上闭合；
   * - `action`：要求其**在整个行动相位内**的触发面都闭合（既包括本套动作可能生成的实体，
   *   也包括可能已经躺在场上的实体）。没有动作相位触发的实体门槛最低，但仍要进来才算数。
   */
  readonly entities: readonly number[]
  /** 审计依据（人读；带具体源位置与版本重载事实）。改动条目必须同时改这里 */
  readonly basis: readonly string[]
}

/** 一个版本的两张用途表 */
export interface TacticalAuditTable {
  readonly action: TacticalAuditEntry
  readonly "end-phase": TacticalAuditEntry
}

// ── 版本解析 ──────────────────────────────────────────────────────────────

export type TacticalVersionRejectReason =
  /** `gameVersion` 不是引擎认识的版本 */
  | "unknown-version"
  /** `getData(gameVersion)` 抛错（该版本没有可用数据） */
  | "unavailable-data"
  /** 调用方给的 `data` 与该版本官方解析结果不一致 ⇒ 版本与数据不匹配 */
  | "data-version-mismatch"

export type TacticalVersionResolution =
  | {
    readonly ok: true
    readonly version: Version
    readonly data: GameData
    /** 该版本是否有可信审计表（没有 ⇒ 上游必须 fail-closed） */
    readonly audited: boolean
  }
  | {
    readonly ok: false
    readonly reason: TacticalVersionRejectReason
    readonly detail?: string
  }

const KNOWN_VERSIONS: ReadonlySet<string> = new Set(VERSIONS)

/**
 * 官方版本参考数据的**进程内缓存**。
 *
 * 必须缓存：`@gi-tcg/data` 的默认导出（`packages/data/src/end.ts` L24）每次都调
 * `registry.resolve(...)`，而 `Registry.resolve`（`packages/core/src/builder/registry.ts`
 * L73-135）**每次都新建 Map 与新对象**——同版本两次 `getData(v)` 的 `===` 为 `false`。
 * 若不缓存，任何"把调用方 data 与官方解析比同一性"的判定都会恒假、把同版本调用全部误杀。
 */
const REFERENCE_DATA: Map<Version, GameData> = new Map()

/** 取该版本的**官方参考数据**（进程内同一对象；调用方应优先用这个而不是自己再 resolve 一遍） */
export function tacticalReferenceData(version: Version): GameData {
  const cached = REFERENCE_DATA.get(version)
  if (cached !== undefined) return cached
  const resolved = getData(version) as unknown as GameData
  REFERENCE_DATA.set(version, resolved)
  return resolved
}

/** 诊断用的形状指纹（**不参与判定**，只写进 mismatch 的 detail 便于定位） */
export function tacticalDataFingerprint(data: GameData): string {
  return `characters=${data.characters.size} entities=${data.entities.size} attachments=${data.attachments.size} extensions=${data.extensions.size}`
}

function sameKeys<K>(a: ReadonlyMap<K, unknown>, b: ReadonlyMap<K, unknown>): boolean {
  if (a.size !== b.size) return false
  for (const key of a.keys()) {
    if (!b.has(key)) return false
  }
  return true
}

/** 逐 key 比**值引用**：`entities` / `attachments` / `extensions` 的 def 由 registry 直接给出，跨 resolve 恒等 */
function sameByReference<K>(
  a: ReadonlyMap<K, unknown>,
  b: ReadonlyMap<K, unknown>,
): boolean {
  if (!sameKeys(a, b)) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

/**
 * `varConfigs` 的**决策字段**比对。
 *
 * 只比"变量名集合 + 每个配置的原始值形状"，不比对象同一性：`combineObject` 会浅拷贝一层，
 * 且未来可能出现别的 wrapper；用对象同一性会把同版本误判成不同版本。
 */
function sameVarConfigs(
  a: Readonly<Record<string, unknown>> | undefined,
  b: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const left = a ?? {}
  const right = b ?? {}
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  if (leftKeys.length !== rightKeys.length) return false
  for (const [index, key] of leftKeys.entries()) {
    if (key !== rightKeys[index]) return false
    if (stableValue(left[key]) !== stableValue(right[key])) return false
  }
  return true
}

/** 配置值的稳定序列化（纯数据；函数按"存在"处理，不比行为） */
function stableValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return typeof value === "function" ? "fn" : JSON.stringify(value) ?? String(value)
  }
  if (Array.isArray(value)) return `[${value.map(stableValue).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${key}:${stableValue(record[key])}`)
    .join(",")}}`
}

/**
 * 两份 `GameData` 是否**是同一版本的解析结果**（判据只用 registry 的稳定事实）。
 *
 * 为什么不能只比 `===`：见 {@link REFERENCE_DATA} 的注释——`resolve` 每次重建 Map 与
 * character 对象。判据分三类，逐条都建立在上游结构上：
 *
 * - `entities` / `attachments` / `extensions`：def 对象由 registry 原样给出 ⇒ 逐 key **比引用**；
 * - `characters`：`resolve` 会 `{...chEntry}` 造新对象 ⇒ 比 `id`、**`skills` 逐元素引用**
 *   （skill 对象同样由 registry 原样给出）与 `varConfigs` 的决策字段；
 * - 每个 Map 都先比 size + key 集合（版本间角色/实体数量差异极大：`v4.0.0` 54 角色 / 613 实体，
 *   `v6.6.0` 146 角色 / 1077 实体，仅 size 就已判死）。
 *
 * 这不是"给 foreign data 背书"：只有结构上与官方解析**逐项等价**的数据才被认作同版本；
 * 任何一项不等 ⇒ 调用方拿到的是别的版本（或手工拼的）数据。
 */
export function sameTacticalDataAs(candidate: GameData, reference: GameData): boolean {
  if (candidate === reference) return true
  if (!sameByReference(candidate.extensions, reference.extensions)) return false
  if (!sameByReference(candidate.entities, reference.entities)) return false
  if (!sameByReference(candidate.attachments, reference.attachments)) return false
  if (candidate.characters.size !== reference.characters.size) return false
  for (const [id, character] of candidate.characters) {
    const expected = reference.characters.get(id)
    if (expected === undefined) return false
    if (character.id !== expected.id) return false
    const skills = character.skills ?? []
    const expectedSkills = expected.skills ?? []
    if (skills.length !== expectedSkills.length) return false
    for (const [index, skill] of skills.entries()) {
      if (skill !== expectedSkills[index]) return false
    }
    if (!sameVarConfigs(character.varConfigs, expected.varConfigs)) return false
  }
  return true
}

/**
 * 已验证"与某版官方数据等价"的**外部对象 → 版本**正向缓存（纯性能，不放松拒绝）。
 *
 * 语义：只有**已经**完整走过 {@link sameTacticalDataAs} 且通过的对象才会被记进来；下次同一对象
 * 再来时跳过 O(实体数) 的遍历。键是对象同一性，而官方数据是 `freeze` 过的不可变图，同一对象
 * 不可能事后变成另一版的数据，所以缓存不会让一次**未**验证的对象蒙混过关——它只记住"已经验过"。
 */
const VERIFIED_EQUIVALENT: WeakMap<GameData, Version> = new WeakMap()

/**
 * 解析本局版本 + 数据，并**断言两者一致**。
 *
 * - 不给 `gameVersion` ⇒ 取 `CURRENT_VERSION`（调用方应显式传本局版本，配对局尤其如此）；
 * - 版本不认识 ⇒ `unknown-version`；
 * - `getData(version)` 抛错 ⇒ `unavailable-data`；
 * - 给了 `data` 但不是该版本的解析结果 ⇒ `data-version-mismatch`（不猜、不合并）——
 *   判据是 {@link sameTacticalDataAs}，因此**同版本另一次 `getData(version)` 会通过**
 *   （`resolve` 每次造新对象，`===` 恒假，不能拿它当判据）。
 *
 * **成功时永远返回官方 `reference`，绝不回传调用方给的对象**（即便它通过了等价校验）：
 * 等价校验只是**门槛**，不是**载荷**。把外部对象带进克隆等于让一个结构上暂时相等、但来历
 * 不明的图参与结算；官方 reference 是唯一被背书的那一份（它自身也被 `freeze` 固化）。
 */
export function resolveTacticalVersion(input?: {
  readonly gameVersion?: Version
  readonly data?: GameData
}): TacticalVersionResolution {
  const version = input?.gameVersion ?? CURRENT_VERSION
  if (!KNOWN_VERSIONS.has(version as string)) {
    return { ok: false, reason: "unknown-version", detail: String(version) }
  }
  let reference: GameData
  try {
    reference = tacticalReferenceData(version)
  } catch (error) {
    return {
      ok: false,
      reason: "unavailable-data",
      detail: error instanceof Error ? error.message.slice(0, 200) : String(error),
    }
  }
  const candidate = input?.data
  if (candidate !== undefined && candidate !== reference) {
    const verifiedVersion = VERIFIED_EQUIVALENT.get(candidate)
    if (verifiedVersion !== version && !sameTacticalDataAs(candidate, reference)) {
      return {
        ok: false,
        reason: "data-version-mismatch",
        detail: `gameVersion=${version} 期望 ${tacticalDataFingerprint(reference)}，实际 ${tacticalDataFingerprint(candidate)}`,
      }
    }
    VERIFIED_EQUIVALENT.set(candidate, version)
  }
  return {
    ok: true,
    version,
    // 永远官方 reference：外部对象只用于"证明是同一版"，不被带进克隆
    data: reference,
    audited: TRUSTED_TACTICAL_AUDIT[version] !== undefined,
  }
}

// ── 可信审计表（按版本 × 用途索引）────────────────────────────────────────

/**
 * `action` 用途收录的角色技能（两版共用的 **id 集**；每版的**定义体**差异见各版 `basis`）。
 *
 * 收录口径：**角色的 `definition.skills` 全量**。`Registry.resolve`（registry.ts L105-116）会把
 * 被动技能的触发子技能并进 `skills`，而上游 `unaudited-skills` gate（tactical-public-engine.ts
 * L1500-1513）逐条比对，所以"只收录主动技能"是写不出来的——漏一条就整局面 fail-closed。
 */
const ACTION_SKILLS = [
  // Shenhe: direct damage, public equipment branch, quill/spirit. Talent 211071 is not admitted.
  11071, 11072, 11073,
  // Raiden: damage, Eye, public teammate energy; Registry resolves the passive to two skills.
  14071, 14072, 14073, 14074.01, 14074.02,
  // Mirror Maiden / Pyro Agent: damage, audited Refraction/Stealth; passive at battle begin.
  22021, 22022, 22023, 23011, 23012, 23013, 23014.01,
  // Mona: damage and Reflection/Bubble; the *unexposed* fast-switch counter is NOT rebuilt.
  // Its mere presence forbids a full certificate; restricted chains cannot switch or roll over.
  12031, 12032, 12033, 12034.01, 12034.02,
  // 凯亚 1103（characters/cryo/kaeya.ts L76）：L37 普攻 / L50 战技 / L62 爆发
  11031, 11032, 11033,
  // 重云 1104（L108）：L66 / L79 / L95
  11041, 11042, 11043,
  // 烟绯 1308（characters/pyro/yanfei.ts L95）：L54 / L67 / L80
  13081, 13082, 13083,
  // 心海 1205（characters/hydro/sangonomiya_kokomi.ts L110）：L58 / L71 / L84
  12051, 12052, 12053,
  // 可莉 1306（characters/pyro/klee.ts L112）：L69 / L82 / L98
  13061, 13062, 13063,
] as const

/**
 * `action` 用途收录的手牌（事件牌）。
 *
 * 只收**打出即闭合**的事件牌：不打附着、不读手牌之外的隐藏区。天赋/装备牌**故意不收**——
 * 打出即产生装备实体，其触发与变量需要单独审计，不在本表
 * 背书范围内；收录它们等于为一个没审完的面背书。
 */
const ACTION_CARDS = [
  // 秘传·磐岩盟契（cards/event/legend.ts L44）：`.filter(dice.length===0).generateDice("randomElement",2)`
  // 只读己方骰子张数（公开）；产出走随机 ⇒ 由步进模块的 `hazards.random` 剔除，不进强证明。
  330002,
  // 七张元素共鸣·交织（cards/event/other.ts L338/351/364/377/390/403/416）：
  // `.generateDice(<固定元素>, 1)`，**不读任何状态**，是产骰面最强的确定性来源。
  331101, 331201, 331301, 331401, 331501, 331601, 331701,
  // 星天之兆（cards/event/other.ts L701）：`.filter(active energy < maxEnergy).gainEnergy(1)`
  // 只读出战角色 energy/maxEnergy，二者都在公开视图的 6 个变量里。
  332008,
  // 岩与契约（cards/event/other.ts L454）：`.toCombatStatus(303182)`，只读 `my standby characters`。
  331802,
] as const

/** `action` 用途可能生成的实体（其后续触发读集同样闭合；生成后下一拍仍需重新认证） */
const ACTION_ENTITIES = [
  114071, 114072, // Eye (burst bonus); Chakra (visible chakra, equipment).
  111071, 111073, // basic quill (usage), Talisman Spirit (side, damage type); not 111072.
  122021, 122022, 123011, 123012, // Refraction/Stealth: public duration/usage and action/target.
  112031, 112032, // Reflection/Bubble: public target, usage and damage.
  122011, 122012, 122013, // Oceanic mimics: end-phase only or barrier using exact usage.
  111, 115, 116, 117, // core elemental reaction products, public shield/usage.
  321010, // Sumeru: self-side only; exact dice and hand sizes, binary round use.

  111031, // 寒冰之棱（kaeya.ts L25）：on(switchActive) 造成 2 点冰伤
  111041, // 重华叠霜领域（chongyun.ts L49）：改伤害类型
  111042, // 重华叠霜领域·天赋（chongyun.ts L25）：改伤害类型 + 普攻 +1
  113081, // 丹火印（yanfei.ts L25）：重击伤害 +2
  113082, // 灼灼（yanfei.ts L39）：重击减费 + endPhase 附丹火印
  112051, // 化海月（kokomi L25）：endPhase 伤害/治疗
  112052, // 仪来羽衣（kokomi L44）：普攻 +1 与治疗
  113061, // 爆裂火花（klee.ts L41）
  113062, // 爆裂火花·天赋（klee.ts L25）
  113063, // 轰轰火花（klee.ts L57）：on(useSkill) 2 点火伤
  303182, // 岩与契约·生效中（331802 生成）
  /*
   * 原始奥兹：**不是**本套动作生成的实体，而是"可能已经躺在场上"的实体。收录它是为了让
   * "行动克隆里强制结束阶段"这条真实生产调用闭合——它的**动作相位触发面是空的**（整段
   * `summon(114011)` 只有 `.conflictWith(114012).endPhaseDamage(Electro,1).usage(2)`），
   * 唯一触发就是结束阶段的 1 点雷伤，读集闭合。
   *
   * 显式**不收** 114012（奥兹·天赋变体）：它比 114011 多一个 `on("useSkill")` 触发
   * （fischl.ts L26-38：`e.skill.caller.definition.id === Fischl && e.isSkillType("normal")`
   * ⇒ 2 点雷伤 + `consumeUsage()`），那是**行动相位内**的另一张脸，本表没有为它背书。
   *
   * 旁证（不是收录理由）：114011 只能由菲谢尔 1401 的 14012/14013 召唤，而 1401 的技能不在
   * {@link ACTION_SKILLS} 里 —— 所以带菲谢尔的局面本来就会被 `unaudited-skills` 挡下。收录
   * 114011 不会放宽那个门，只是不让"实体集合缺项"成为独立的误挡来源。
   */
  114011,
] as const

/** `end-phase` 用途收录的、**入场时**允许在场的实体（只审 endPhase 触发面） */
const END_PHASE_ENTITIES = [
  114011, // 奥兹（fischl.ts L42）：`.endPhaseDamage(Electro,1).usage(2)`
  114012, // 奥兹·天赋（fischl.ts L26）：endPhase 面同上；额外 on(useSkill) 只比定义 id
  205, // 雷暴云（commons.ts L250 附近）：endPhase 纯伤害；enter/gainUsage 读对手手牌 ⇒ 仅本用途
  321005, // 望舒客栈（place.ts L93）：endPhase 治疗生命最低后台
  321006, // 西风大教堂（place.ts L110）：endPhase 治疗出战
  322008, // 立本（ally.ts L171）：endPhase 吸收己方骰（**仅己方侧**，见 basis）
] as const

export const TRUSTED_TACTICAL_AUDIT: Readonly<Partial<Record<Version, TacticalAuditTable>>> = {
  "v4.0.0": {
    action: {
      version: "v4.0.0",
      skills: ACTION_SKILLS,
      cards: ACTION_CARDS,
      entities: ACTION_ENTITIES,
      basis: [
        "凯亚、重云、烟绯、心海、可莉，以及申鹤、雷电将军、藏镜仕女、火之债务处理人、莫娜，均按解析后的技能及被动子技能核对；未收莫娜隐藏计数，候选证明遇换人拒绝。",
        "申鹤的基础冰翎与箓灵只读伤害类型、所属方、公开 usage；天赋变体的隐藏 noUsageEffect 无法重建，未收。雷电将军的爆发与恶曜之眼读技能类型、公开 chakra、装备与队友充能；旧版爆发费用取该版定义。",
        "水光破镜与潜行只读行动或伤害、目标和公开 duration/usage；虚影/泡影只读目标与伤害；须弥城只允许观察者一侧，费用判定读公开骰数、手牌数和可精确解码的单一二值计数。",
        "凯亚 11031/11032 纯伤害（kaeya.ts L37/L50）；11033 造成 1 点冰伤并生成 111031（L62），111031 的 on(switchActive) 2 点冰伤（L25）只读公开场况",
        "重云 11041 纯物理伤害（chongyun.ts L66）；11042 的 if 读 hasEquipment(SteadyBreathing)（L79）——读取重建后的装备列表；未审计装备阻断整份认证；11043 纯伤害（L95）",
        "烟绯 13081/13082 纯伤害 + 角色状态（yanfei.ts L54/L67）；13083 在 v4.0.0 解析到 old_versions/v6.2.0.ts L82 的 until(\"v6.2.0\") 定义（造成 3 点火伤 + 丹火印 + 灼灼），当前版为 4 点（yanfei.ts L80）——两版都只写状态，无隐藏读",
        "心海 12051 纯伤害（kokomi L58）；12052 附着水元素并召唤 112051（L71）；12053 在 v4.0.0 解析到 old_versions/v4.1.0.ts L344 的 until(\"v4.1.0\") 定义（2 点水伤 + 全队治疗 1 + if(装备 212051 且 化海月在场) 召唤），读装备/召唤物均被 blocker 或公开面覆盖",
        "可莉 13061 纯伤害（klee.ts L69）；13062 的 if 读 hasEquipment(213061)（L82），同重云 11042 依赖 blocker；13063 在对方场上生成 113063（L98）",
        "实体面：111031/111041/111042/113081/113082/112051/112052/113061/113062/113063/303182 的触发只读自身变量、公开角色变量与定义 id；112051 的 if 读装备 212051（old_versions/v5.2.0.ts L54 的 until 版）同样依赖 blocker",
        "114011 原始奥兹收录进 action.entities：它不是本套动作生成的实体，而是可能已在场上的实体，收录只为让「行动克隆里强制结束阶段」这条调用闭合——其动作相位触发面为空（fischl.ts L42 整段只有 conflictWith/endPhaseDamage/usage），唯一触发是结束阶段 1 点雷伤",
        "114012 奥兹·天赋变体**不收**进 action：它多一个 on(useSkill) 行动相位触发（fischl.ts L26-38，2 点雷伤 + consumeUsage），本表未为其背书；它只出现在 end-phase 表",
        "手牌面：330002/3311xx×7/332008/331802（含 old_versions/v4.2.0.ts L236 的 331802 until 版，v4.0.0 下无 drawCards 副作用）只读己方骰数、出战充能、后台存在性",
        "未收录：一斗 1605 —— 16051 读 c.countOfSkill()（arataki_itto.ts L82 起），该 API 读 player.roundSkillLog（core builder/context/skill.ts L611-619），而视图路径把 roundSkillLog 置空（tactical-public-engine.ts 的 viewObservationOf L1462 附近）⇒ 克隆会静默少算 1 点伤害，故整角色拒收",
      ],
    },
    "end-phase": {
      version: "v4.0.0",
      // 结束阶段不审己方技能：只审会在 endPhase 触发的实体
      skills: [],
      cards: [],
      entities: END_PHASE_ENTITIES,
      basis: [
        "只收录 endPhase 触发面：114011/114012 奥兹、205 雷暴云、321005 望舒客栈、321006 西风大教堂、322008 立本",
        "奥兹（fischl.ts L42 `endPhaseDamage(Electro,1).usage(2)`；L26 天赋版 endPhase 面相同）只作物伤，不读任何隐藏状态",
        "205 雷暴云（commons.ts L233）的 endPhase 是 `endPhaseDamage(Electro,2)`，纯伤害；但它的 on(enter)/on(gainUsage) 会 c.random(c.oppPlayer.hands) 并读对手手牌身份 ⇒ **只在本用途可用**，投影不得求值 enter/gainUsage",
        "321005（place.ts L93）/321006（L110）只按 health<maxHealth 判定并治疗，读的是公开角色变量",
        "322008（ally.ts L171）的 endPhase 调 c.absorbDice(\"diff\", 3-collected)，读**己方骰池多重集**（core builder/context/skill.ts L1519-1545）⇒ 只有持牌方就是观察侧时可认证，对手侧骰面不可见",
        "321011 桓那兰那（place.ts L201）**结构性拒收**：它申报 count/d1/d2 三个变量，而引擎只暴露单一 visibleVarName（此处为 count），d1/d2 不在其中；视图的 viewEntityVariables 又只重建一个 variableName/variableValue ⇒ 必然触发 uncertified-entity-variables blocker，与版本无关（判据见 entityExposureProfileOf）",
        "免认证条件（私有手牌）：隐藏位置可能有 204 电击附着，空数组不代表没有 ⇒ 任何手牌附着在场时本用途必须弃权；同理 205 绝不能进 action 表",
      ],
    },
  },
  [CURRENT_VERSION]: {
    action: {
      version: CURRENT_VERSION,
      skills: ACTION_SKILLS,
      cards: ACTION_CARDS,
      entities: ACTION_ENTITIES,
      basis: [
        "凯亚、重云、烟绯、心海、可莉，以及申鹤、雷电将军、藏镜仕女、火之债务处理人、莫娜，均按解析后的技能及被动子技能核对；未收莫娜隐藏计数，候选证明遇换人拒绝。",
        "申鹤的基础冰翎与箓灵只读伤害类型、所属方、公开 usage；天赋变体的隐藏 noUsageEffect 无法重建，未收。雷电将军的爆发与恶曜之眼读技能类型、公开 chakra、装备与队友充能；旧版爆发费用取该版定义。",
        "水光破镜与潜行只读行动或伤害、目标和公开 duration/usage；虚影/泡影只读目标与伤害；须弥城只允许观察者一侧，费用判定读公开骰数、手牌数和可精确解码的单一二值计数。",
        "凯亚 11031/11032/11033：无任何版本重载（old_versions/* 中无 1103x/111031），两版同一注册体；11033 生成 111031，其 on(switchActive) 只读公开场况",
        "重云 11041 纯伤害；11042 的 hasEquipment(SteadyBreathing) 读角色附着 ⇒ 读取重建后的装备列表；未审计装备阻断认证；111042 在本版解析到 chongyun.ts L25 的 since(\"v3.3.0\") 定义（duration 2，v4.0.0 下是 old_versions/v4.1.0.ts L150 的 duration 3 版）",
        "烟绯 13083 在本版解析到 yanfei.ts L80（造成 4 点火伤；v4.0.0 下是 old_versions/v6.2.0.ts L82 的 3 点版）；113081 在本版是 usageCanAppend(1,2)（yanfei.ts L25；v4.0.0 下是 old_versions/v4.1.0.ts L453 的 usage(1) 版），读集相同",
        "心海 1205 在本版解析到 kokomi.ts L110（health 12；v4.0.0 下是 old_versions/v5.4.0.ts L127 的 health 10 版）；12053 本版为 kokomi L84（2 点水伤 + 治疗 + 状态 + if(装备 212051) 补 1 可用次数），112051 本版为 kokomi L25（if(装备 212051) 2 点否则 1 点 + 治疗出战）——两处 if 都读角色附着 ⇒ 依赖 blocker",
        "可莉 13061/13062/13063（klee.ts L69/L82/L98）：13062 的 hasEquipment(213061) 依赖 blocker；13063 生成的 113063 只 on(useSkill) 造成 2 点火伤",
        "114011 原始奥兹收录进 action.entities：作为可能已在场上的实体，其动作相位触发面为空（fischl.ts L42 只有 conflictWith/endPhaseDamage/usage），唯一触发为结束阶段 1 点雷伤；收录是为闭合「行动克隆内强制结束阶段」的真实调用",
        "114012 奥兹·天赋变体**不收**进 action：fischl.ts L26-38 的 on(useSkill)（2 点雷伤 + consumeUsage）是行动相位内的额外触发面，未审计即不背书；它只在 end-phase 表中",
        "手牌面：330002/3311xx×7/332008/331802；331802 本版（other.ts L454）含 `.drawCards(1)`，但在**下回合 actionPhase** 才结算（`.once(\"actionPhase\")`），打出当拍不触牌堆；一旦真的抽牌，步进模块以 hazards.deckOrder 剔除",
        "未收录：一斗 1605 —— 16051 的 c.countOfSkill() 读 roundSkillLog，视图路径该字段为空（同 v4.0.0 条目）⇒ 拒收",
        "未收录：天赋/装备牌（211031/211041/213081/212051/216051/213061）——打出即产生角色附着，附着后的读集不在本表范围",
      ],
    },
    "end-phase": {
      version: CURRENT_VERSION,
      skills: [],
      cards: [],
      entities: END_PHASE_ENTITIES,
      basis: [
        "只收录 endPhase 触发面：114011/114012 奥兹、205 雷暴云、321005 望舒客栈、321006 西风大教堂、322008 立本",
        "奥兹 114011/114012 的 endPhase 面（`.endPhaseDamage(Electro,1).usage(2)`）在 old_versions/* 中无重载，两版同一注册体",
        "205 的 endPhase 纯伤害，enter/gainUsage 读对手手牌身份与随机数 ⇒ 仅本用途；投影只求值 endPhase 触发",
        "321005/321006 只读公开角色变量（health/maxHealth）与自身 usage",
        "322008 读己方骰池多重集 ⇒ 仅持牌方为观察侧时可认证；对手侧必须弃权",
        "321011 结构性拒收（申报 3 个变量，引擎只暴露单一 visibleVarName=count，视图最多重建 1 个），与版本无关",
        "手牌附着（204 电击）在场 ⇒ 本用途弃权：对手手牌与双方牌堆的附着不可见，己方可见附着也未获本用途审计",
        "公开 hintIcon 必须按 core/io.ts 的独立字段读取现值；没有该字段则不认证，不以定义初值代替。",
      ],
    },
  },
}

/** 该版本是否有可信审计表 */
export function hasTrustedTacticalAudit(version: Version): boolean {
  return TRUSTED_TACTICAL_AUDIT[version] !== undefined
}

/**
 * 按 **版本 + 用途** 取可信审计条目；没有该版本或该用途 ⇒ `null`。
 *
 * 上游（`tactical-public-engine.ts`）只用这个函数取审计面，**不接受调用方传入的 defId**。
 */
export function trustedTacticalAuditOf(
  version: Version,
  purpose: TacticalAuditPurpose,
): TacticalAuditEntry | null {
  const table = TRUSTED_TACTICAL_AUDIT[version]
  if (table === undefined) return null
  return table[purpose] ?? null
}

// ── 产骰侧读集（与 `tactical-dice-slate.ts` 的产出规格分开）────────────────

/**
 * **产骰侧读集**：只为「打出产骰牌之后重新向引擎要一张动作表」这条**影子路径**背书。
 *
 * 与 `tactical-dice-slate.ts` 的分工：那边的 `AUDITED_DICE_PRODUCERS` 拥有**产出规格**
 * （几枚、互异/固定、元素域）；本表只声明**读集是否闭合**——即这些 def 在产骰这条路径上
 * 是否只读公开状态。
 *
 * ⚠️ 本表**不为整段技能过程背书**。典型：可莉 `13062` 不产骰，它生成 113061/113062 这两个
 * **只改骰需求**的附着（`.on("deductElementDiceSkill", …).deductCost(Pyro, 1)`），因此它只能
 * 出现在 {@link TacticalDiceReadSet.costOnly}：影子路径必须知道"后面那拍的重击费用被改了"，
 * 但这不代表 13062 的整段结算已被审过。
 */
export interface TacticalDiceReadSet {
  readonly version: Version
  /** 打出即产骰的卡（产出规格由 `tactical-dice-slate.ts` 拥有） */
  readonly producers: readonly number[]
  /** 只改骰需求/成本、不产骰的 defId（影子路径必须计入，不可当"无副作用"） */
  readonly costOnly: readonly number[]
  /** 结束阶段吸收己方骰池的实体（读骰池多重集 ⇒ 仅限持牌方为观察侧） */
  readonly absorbAtEndPhase: readonly number[]
  readonly basis: readonly string[]
}

const DICE_PRODUCERS = [
  330002, // legend.ts L44：generateDice("randomElement", 2) ⇒ 2 枚互异基础骰（hazards.random）
  331101, // other.ts L338：generateDice(Cryo, 1)
  331201, // L351
  331301, // L364
  331401, // L377
  331501, // L390
  331601, // L403
  331701, // L416
] as const

const DICE_COST_ONLY = [
  113061, // 爆裂火花（klee.ts L41）：重击 deductCost(Pyro,1)
  113062, // 爆裂火花·天赋（klee.ts L25）：同上 + 伤害 +1
  113082, // 灼灼（yanfei.ts L39）：重击 deductCost(Pyro,1)，usagePerRound 限次
] as const

export const TRUSTED_DICE_READ_SET: Readonly<Partial<Record<Version, TacticalDiceReadSet>>> = {
  "v4.0.0": {
    version: "v4.0.0",
    producers: DICE_PRODUCERS,
    costOnly: DICE_COST_ONLY,
    absorbAtEndPhase: [322008],
    basis: [
      "产骰牌只读己方骰数（330002 的 filter(dice.length===0)）或不读任何状态（3311xx），产出的随机性由步进模块 hazards.random 剔除",
      "331802 不计入产骰：它在**下回合** actionPhase 才开始产骰（.once(\"actionPhase\")），且 v4.0.0 解析到 old_versions/v4.2.0.ts L236 的无 drawCards 版",
      "costOnly 收录只改骰需求、不产骰的附着，避免影子路径把它们当成无副作用",
      "322008 的 endPhase absorbDice 读己方骰池多重集；321011 属性重建不可认证，故不在表内",
    ],
  },
  [CURRENT_VERSION]: {
    version: CURRENT_VERSION,
    producers: DICE_PRODUCERS,
    costOnly: DICE_COST_ONLY,
    absorbAtEndPhase: [322008],
    basis: [
      "产骰牌两版同一注册体（330002 与 3311xx×7 在 old_versions/* 中无重载）",
      "costOnly 两版同一注册体（113061/113062/113082 无重载）",
      "322008 本版仍为 since(\"v3.3.0\")（ally.ts L171），无重载",
      "本表只覆盖「产骰后重发动作表」；不表示 producers/costOnly 中任一 def 的整段技能过程已审计",
    ],
  },
}

/** 取该版本的产骰侧读集；未收录 ⇒ `null`（影子路径必须弃权） */
export function trustedDiceReadSetOf(version: Version): TacticalDiceReadSet | null {
  return TRUSTED_DICE_READ_SET[version] ?? null
}

// ── 实体变量可重建性（end-phase 认证的第二个关口）────────────────────────

/** 仅描述静态可见字段。运行时还需核对字段名与实际数值；per-round 位需要另证。 */
export interface EntityExposureProfile {
  readonly defId: number
  /** 实体申报的全部变量名（`Object.keys(varConfigs)`） */
  readonly declared: readonly string[]
  /** 引擎唯一会暴露的变量名（定义上的 `visibleVarName`；`null` ⇒ 一个都不暴露） */
  readonly visibleVarName: string | null
  /** Current values come from dedicated protobuf fields, not static defaults. */
  readonly dedicatedFields: readonly string[]
  /** Even with the dedicated fields, these variables still need an independent witness. */
  readonly notRebuilt: readonly string[]
  /** 每个变量有独立暴露途径；适用于本用途不等于任意用途 */
  readonly reconstructible: boolean
}

/** Both fields are independently exposed by core/io.ts::exposeEntity. */
const DEDICATED_PUBLIC_FIELDS: ReadonlySet<string> = new Set(["hintIcon", "shield"])

/** 某实体定义的变量暴露剖面；`data` 里没有该 defId ⇒ `null` */
export function entityExposureProfileOf(
  data: GameData,
  defId: number,
): EntityExposureProfile | null {
  const definition = data.entities.get(defId) ?? data.attachments.get(defId)
  if (definition === undefined) return null
  const varConfigs = (definition.varConfigs ?? {}) as Readonly<Record<string, unknown>>
  const declared = Object.keys(varConfigs)
  const visibleVarName = definition.visibleVarName ?? null
  const dedicatedFields = declared.filter((name) => definition.__definition === "entities" && DEDICATED_PUBLIC_FIELDS.has(name))
  const notRebuilt = declared.filter(
    (name) => name !== visibleVarName && !dedicatedFields.includes(name),
  )
  return {
    defId,
    declared,
    visibleVarName,
    dedicatedFields,
    notRebuilt,
    reconstructible: notRebuilt.length === 0,
  }
}
