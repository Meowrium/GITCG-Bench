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
 * mesh-skeleton — GamePlanV2 意图网的**机械骨架推导器**（纯函数、零 IO、零网络）。
 *
 * 设计文档：docs/plans/2026-09-15-strategy-mesh-unification.md §5.2（输入/输出规格）、
 * §5.3（R1–R5 五条推导规则）、§9.2 item 4（**没有一等的 role 概念**——不得发明）、
 * §9.2 item 6（`horizon` 是闸语义，不是动作预算）。
 *
 * 事实来源**唯一** = `CardFaceTable`（@gi-tcg/data 源码静态扫描）+ 牌组构成
 * （deckCounts）+ 调用方注入的 `openingPriorities`（角色技能剖面的 openingPriority，
 * 仅作同族排序键——剖面装载本身要读数据源，故由调用方注入以保持本模块纯函数）。
 * 不含任何一等的「角色定位」概念：intent 的 `kind` 只是**产出该意图的那条规则的标注**
 * （kill→convert / 充能→burst 等），notes[] 首行显式记录这一点。
 *
 * 条件一律取自 §5.2 白名单（hand.hasCard.<id> / self.active.energy / maxEnergy /
 * opponent.active.aura / hp / self.active.hp / self.supports.count / opp.threat.lethal）；
 * `then` 只用 action_case + skill_def_id / card_def_id / damage_min / kills / target。
 *
 * 推导纪律（与 fields-lint「warning 从不阻断」同哲学）：
 * - **零假阳性优先**：推导不出的槽位写进 notes[]（显式空白），不猜；
 * - 每条产出都带 defId 级证据（rationale / reason 里点名卡面事实）；
 * - **不产 exit-kind 意图**（§5.3 末行：v2.0 的 exit 无执行语义，写进 prompt 防空壳）；
 * - intent 顺序无语义（一切顺序由 entry_priority / edge.priority 决定，§3.2）；
 * - 一切 entry_priority / edge.priority 经**唯一性分配器**产出（校验规则 #3/#5）。
 *
 * 与文档的三处**偏离**（记录在此，均已在测试与验收里机械覆盖）：
 * ① `MeshSkeletonOutput.edges` 的元素类型是 `MeshSkeletonEdge extends IntentEdgeV2`
 *    —— 文档写的是 `IntentEdgeV2[]`，但该类型没有 `from`（真实计划里边嵌在
 *    `intents[i].next[]`），扁平列举必须显式带源意图；结构上仍是 IntentEdgeV2 的超集。
 * ② R1 的 `setup_<cardDefId>` 形态要求「牌组中带 energy 费用的卡」——@gi-tcg/data
 *    全库**没有任何 `card()` 定义带 `.costEnergy()`**（能量费用只出现在技能上；
 *    `grep -rn '\.costEnergy(' packages/data/src/cards/` = 0 命中），故无此类卡时
 *    R1 退化为**逐角色**的 `setup_<charDefId>` 充能窗（notes[] 显式说明该退化）。
 * ③ `MeshSkeletonIntent` 带可选的 `interrupt_when`（R3 的 `opp.threat.lethal == true`、
 *    R5 的 `opp.threat.lethal == false` 是 §5.3 的硬要求；文档类型草图漏列该键）。
 * ④ **R3 的前提改了读法**（P3 D-c，父决策）：§5.3 字面写「牌组中 kind ∈ {summon,
 *    attachment} 的卡」，但牌组卡一律由 `card()` 声明、卡面 kind 恒 "card"，该前提在真实
 *    牌组上不可达（P2 已实证）。改成读 `CardFaceTable.effectOf(defId).creates`
 *    （builder DSL 静态扫描出的**效果**类别：summon/support/attachment），见 `boardCards`。
 */

import type { ActionSpecV1, PlanConditionOp, WhenConditionV1 } from "./game-plan-v1.js"
import { ELEMENT_NAMES, type ElementName } from "./fields.js"
import type { CardFaceDef, CardFaceEffectKind, CardFaceTable } from "./card-face-table.js"
import type { IntentEdgeV2, IntentKindV2, PlanIntentV2 } from "./game-plan-v2.js"

// ── 输入 / 输出（§5.2）──────────────────────────────────────────────────

/** 推导器输入：全部事实由调用方注入（纯函数、无 IO） */
export interface MeshSkeletonInput {
  deckCode: string
  opponent: { kind: "mirror" | "known_deck" | "unknown_deck"; deckCode?: string }
  gameVersion?: string
  /** 卡面事实表（card-face-table.ts；费用/HP/伤害/技能归属的唯一真值源） */
  table: CardFaceTable
  /** defId → 牌组张数（牌表静态；只用携带卡，不含角色） */
  deckCounts: ReadonlyMap<number, number>
  /** 三个出战角色的 definition id */
  characterDefIds: readonly number[]
  /**
   * 角色 openingPriority（knowledge/character-skill-profiles.ts）**仅作排序键**。
   * 装载剖面要读数据源（有 IO），故由调用方注入；缺省 = 全 0（排序退化为 defId 升序）。
   * **不参与任何事实推导**（role 概念不存在，见 §9.2 item 4）。
   */
  openingPriorities?: ReadonlyMap<number, number>
}

/** 机械建议的局部规则（author 可改可删；字段全部取自闭词汇） */
export interface MeshSkeletonSuggestedRule {
  when: WhenConditionV1[]
  then: ActionSpecV1
  reason: string
}

/** 候选意图（§5.2；`evidence.source` 恒 "skeleton"） */
export interface MeshSkeletonIntent {
  id: string
  kind?: IntentKindV2
  entry_when: WhenConditionV1[]
  entry_priority: number
  horizon?: { min?: number; max?: number }
  /** 退出窗（R3/R5 的 opp.threat.lethal 闸，§5.3；见文件头偏离 ③） */
  interrupt_when?: WhenConditionV1[]
  suggestedRules: MeshSkeletonSuggestedRule[]
  /** 进 prompt 的机械理由（含 defId 依据） */
  rationale: string
  /** 来源溯源 + 机械置信度（标度见 CONFIDENCE） */
  evidence: { source: "skeleton"; confidence: number }
}

/** 扁平声明边 = IntentEdgeV2 + 源意图 id（见文件头偏离 ①） */
export interface MeshSkeletonEdge extends IntentEdgeV2 {
  from: string
}

export interface MeshSkeletonOutput {
  intents: MeshSkeletonIntent[]
  edges: MeshSkeletonEdge[]
  /** 未能推导的槽位（显式空白，别猜）+ 推导形态的边界说明 */
  notes: string[]
}

/**
 * 机械置信度标度（**只区分「事实的直接程度」，不是概率估计**）：
 * 0.9 = 两条腿都是卡面直接事实（burst defId + energy 费用）；
 * 0.8 = 元素反应对（core `base/reaction.ts` 的表是权威事实，aura/reactor 角色是机械选择）；
 * 0.7 = 牌组构成计数（kind ∈ {summon, attachment} 是事实，「≥2 张」是启发式）；
 * 0.6 = 上界代理量（Σ 最大字面伤害 / hp<=4 窗口 / 无反应的复合附着）。
 */
const CONFIDENCE = {
  energyRamp: 0.9,
  burst: 0.9,
  reaction: 0.8,
  cryoDendro: 0.6,
  board: 0.7,
  killLine: 0.6,
  survive: 0.6,
} as const

/**
 * entry_priority 基线（**同一计划内唯一**，校验规则 #5；数值大者先仲裁）。
 * 顺序纪律：斩杀线 > 求生窗 > 反应兑现 > burst 窗 > 铺场 > 充能窗。
 * 实际值经唯一性分配器（`allocPriority`）逐段递减，保证任何牌组下都不撞号。
 */
const ENTRY_PRIORITY = {
  killLine: 2200,
  survive: 2100,
  reactionBase: 1900,
  burstBase: 1500,
  board: 1200,
  rampBase: 1000,
} as const

/** 边优先级基线（同源边内唯一，校验规则 #3；数值大者先求值） */
const EDGE_PRIORITY = {
  /** R1：充能满 → burst 窗（文档 §5.3 R1 的 100） */
  rampToBurst: 100,
  /** R2：附着出现 → 反应兑现（文档 §5.3 R2 的 90） */
  toReaction: 90,
} as const

// ── core 反应表（`packages/core/src/base/reaction.ts` 的机械转写）─────────
//
// 只收「附着元素 → 打出元素」产生**反应**或**特定复合附着**的分支（anemo/geo 作附着
// 无意义，故不出现为 aura 键）；`resultAura` 只对 cryo+dendro 的复合附着有意义
// （`[A.Cryo][D.Dendro] → [A.CryoDendro, null]`），其余键的 resultAura 不参与推导。
/**
 * 反应对候选（P3 抽取：R2 的配对选择从 `deriveMeshSkeleton` 内联块提炼为**单一来源**，
 * 供 `script-skeleton.ts` 的 R2 脚本候选复用同一批事实——两个推导器不得各自选一遍
 * 角色，否则同一张牌组会在意图 rationale 与脚本站点里点名不同的角色）。
 */
export interface ReactionPairInfo {
  aura: ElementName
  incoming: ElementName
  /** 反应名（core `Reaction` 的短名；复合附着 cryo_dendro 为 null） */
  reactionName: string | null
  /** 阈值观测用的 aura 名（有反应 = 前置 aura；复合附着 = 结果 aura） */
  resultAura: string
  auraChar: number
  incomingChar: number
}

interface ReactionSpec {
  /** 反应名（core `Reaction` 枚举名；null = 无反应，仅复合附着） */
  reaction: string | null
  resultAura: string
}

const REACTION_TABLE: Readonly<Record<string, Readonly<Record<string, ReactionSpec>>>> = {
  cryo: {
    hydro: { reaction: "Frozen", resultAura: "none" },
    pyro: { reaction: "Melt", resultAura: "none" },
    electro: { reaction: "Superconduct", resultAura: "none" },
    anemo: { reaction: "SwirlCryo", resultAura: "none" },
    geo: { reaction: "CrystallizeCryo", resultAura: "none" },
    dendro: { reaction: null, resultAura: "cryo_dendro" },
  },
  hydro: {
    cryo: { reaction: "Frozen", resultAura: "none" },
    pyro: { reaction: "Vaporize", resultAura: "none" },
    electro: { reaction: "ElectroCharged", resultAura: "none" },
    anemo: { reaction: "SwirlHydro", resultAura: "none" },
    geo: { reaction: "CrystallizeHydro", resultAura: "none" },
    dendro: { reaction: "Bloom", resultAura: "none" },
  },
  pyro: {
    cryo: { reaction: "Melt", resultAura: "none" },
    hydro: { reaction: "Vaporize", resultAura: "none" },
    electro: { reaction: "Overloaded", resultAura: "none" },
    anemo: { reaction: "SwirlPyro", resultAura: "none" },
    geo: { reaction: "CrystallizePyro", resultAura: "none" },
    dendro: { reaction: "Burning", resultAura: "none" },
  },
  electro: {
    cryo: { reaction: "Superconduct", resultAura: "none" },
    hydro: { reaction: "ElectroCharged", resultAura: "none" },
    pyro: { reaction: "Overloaded", resultAura: "none" },
    anemo: { reaction: "SwirlElectro", resultAura: "none" },
    geo: { reaction: "CrystallizeElectro", resultAura: "none" },
    dendro: { reaction: "Quicken", resultAura: "none" },
  },
  dendro: {
    cryo: { reaction: null, resultAura: "cryo_dendro" },
    hydro: { reaction: "Bloom", resultAura: "none" },
    pyro: { reaction: "Burning", resultAura: "none" },
    electro: { reaction: "Quicken", resultAura: "none" },
  },
  // 复合附着（冻结+草）：`A.CryoDendro` 行的机械转写（继续按普通附着兑现反应）
  cryo_dendro: {
    hydro: { reaction: "Frozen", resultAura: "none" },
    pyro: { reaction: "Melt", resultAura: "none" },
    electro: { reaction: "Superconduct", resultAura: "none" },
    anemo: { reaction: "SwirlCryo", resultAura: "none" },
    geo: { reaction: "CrystallizeCryo", resultAura: "none" },
  },
}

/** DamageType 名 → 元素名（Physical/Piercing/Heal 不是附着元素） */
function damageElementOf(type: string): ElementName | undefined {
  const lower = type.toLowerCase()
  return (ELEMENT_NAMES as readonly string[]).includes(lower) ? (lower as ElementName) : undefined
}

/** 技能字面量伤害读数（单次结算口径；P2-7 2026-09-19，2026-11 修订互斥/条件） */
interface SkillLiteralDamage {
  /**
   * 单次结算的字面量伤害**上界**（**不含** `.endPhaseDamage(...)`——结束阶段不属于本行动）。
   * **互斥分支不叠加**（`CardFaceDef.damageMax`）：荒泷一斗 16051 = 3（不是 5）、
   * 达达利亚 12043 = 7（不是 12）。
   */
  sum: number
  /**
   * 单次结算的**保底**字面量伤害（`CardFaceDef.damageGuaranteed`）：互斥分支取最小、
   * 条件段计 0。`damage_min` / `kills` 一类保底断言**只能读它**。
   *
   * 迪希雅 13092 = 0：无净焰剑狱领域的首 E 既没有直接伤害也不挂火 ⇒ 消费方不给
   * `damage_min`（旧口径读 Σ 段得 1，把「条件才发生」说成保底，反而让充能步在引擎里
   * 落空 —— 这正是审计里的「ramp 不应因 damage_min=1 拒正常首 E」）。
   */
  guaranteed: number
  /** 逐段标签（`Anemo1 + Physical2`；进 rationale/reason） */
  label: string
  /** 该技能还有非字面量伤害成分 ⇒ 两个读数都只是**下界** */
  lowerBound: boolean
}

/**
 * 技能字面量伤害读数（P2-7，报告 F8；2026-11 加互斥/条件解析）。
 *
 * 旧口径 = `baseDamageOf`（**单段** `damage[0]`）⇒ 多段技能的 `damage_min` / 斩杀线
 * 被钉在单段值上（提纳里 17023 = 后台穿透 1 + 出战草伤 4 只报第一段），管线等于主动把
 * 一个偏低的数字塞给模型。
 *
 * 但「Σ 段」本身在**互斥分支**上高报（一斗 16051 = 3 或 2 相加得 5、达达利亚 12043 =
 * 5 或 7 相加得 12），在**条件段**上把可能不发生的伤害说成保底（迪希雅 13092 = 0）。
 * 故本函数同时给 `sum`（上界）与 `guaranteed`（保底）两读数，由消费方按断言性质选：
 * 上界用于描述/描述性文案，保底用于 `damage_min` / `kills`。
 *
 * `skipDynamic: true` 时 dynamic 技能返回 undefined（沿用「dynamic 不给 damage_min」
 * 的既有纪律：两个读数都只是下界，钉进规则的闸会把规则引偏）。
 */
function literalDamageOf(def: CardFaceDef, opts: { skipDynamic?: boolean } = {}): SkillLiteralDamage | undefined {
  if (opts.skipDynamic === true && def.dynamic) return undefined
  const segments = def.damage.filter((d) => d.endPhase !== true)
  if (segments.length === 0) return undefined
  const naive = segments.reduce((s, d) => s + d.value, 0)
  return {
    sum: def.damageMax ?? naive,
    guaranteed: def.damageGuaranteed ?? def.damageMax ?? naive,
    label: segments.map((d) => `${d.type}${d.value}`).join(" + "),
    lowerBound: def.dynamic,
  }
}

function elementIndex(e: ElementName): number {
  return (ELEMENT_NAMES as readonly string[]).indexOf(e)
}

/**
 * `damage_min` 的唯一取数点（保底纪律，2026-11）。
 *
 * 为什么必须走这里：`damage_min` 是**保底断言**——引擎按 `previewDamageVsOpponent(action)
 * < damage_min` 直接判该动作不合格（`action-match.ts`）。用上界（`sum`）去写它会把
 * 「条件才发生」的伤害说成保底，正常动作反而被判不合格：
 *
 * - 迪希雅 13092 无领域的首 E **0 伤害**，旧口径给 `damage_min: 1` ⇒ 充能步永远落空
 *   （审计的「ramp 不应因 damage_min=1 拒正常首E」）；
 * - 荒泷一斗 16051 是 2 或 3，旧口径给 5 ⇒ 同样必落空。
 *
 * 保底为 0（该技能可能一段伤害都不打）⇒ **不写** `damage_min` —— 宁可不提，绝不写一个
 * 引擎会否决的值。
 */
function damageMinOf(literal: SkillLiteralDamage | undefined): { damage_min: number } | Record<string, never> {
  return literal !== undefined && literal.guaranteed > 0 ? { damage_min: literal.guaranteed } : {}
}

// ── when 构造助手（全部落在 §5.2 白名单内）──────────────────────────────

function cond(field: string, op: PlanConditionOp, value: number | string | boolean): WhenConditionV1 {
  return { field, op, value }
}

/** 技能自持条件（`self.active.defId`）：让 then 的技能归属可静态校核（fields-lint 第 4 类） */
function activeIs(charDefId: number, negate = false): WhenConditionV1 {
  return cond("self.active.defId", negate ? "!=" : "==", charDefId)
}

/**
 * 进攻/充能切人建议规则的可执行骰子门槛：至少留出 1 骰换人费 + 目标技能非能量骰费，
 * 且若技能有元素骰要求则检查对应 `dice.<elem>+omni`；进攻换人默认附加 `opp.threat.lethal == false`。
 */
function switchDiceConditionsOf(
  skill: CardFaceDef | undefined,
  opts: { includeNonLethal?: boolean } = {},
): WhenConditionV1[] {
  const out: WhenConditionV1[] = []
  if (skill !== undefined) {
    let totalDiceCost = 0
    const elemCounts = new Map<ElementName, number>()
    for (const c of skill.costs) {
      if (c.element === "energy") continue
      totalDiceCost += c.count
      const elem = c.element.toLowerCase()
      if ((ELEMENT_NAMES as readonly string[]).includes(elem)) {
        const key = elem as ElementName
        elemCounts.set(key, (elemCounts.get(key) ?? 0) + c.count)
      }
    }
    for (const elem of ELEMENT_NAMES) {
      const count = elemCounts.get(elem)
      if (count !== undefined && count > 0) {
        out.push(cond(`dice.${elem}+omni`, ">=", count))
      }
    }
    const minTotal = totalDiceCost > 0 ? totalDiceCost + 1 : 2
    out.push(cond("dice.total", ">=", minTotal))
  } else {
    out.push(cond("dice.total", ">=", 4))
  }
  if (opts.includeNonLethal !== false) {
    out.push(cond("opp.threat.lethal", "==", false))
  }
  return out
}

/** 能量未满 / 已满（`$self.active.maxEnergy` 是白名单内的 $ 字段引用） */
const ENERGY_NOT_FULL = cond("self.active.energy", "<", "$self.active.maxEnergy")
const ENERGY_FULL = cond("self.active.energy", ">=", "$self.active.maxEnergy")

// ── 卡面事实读取 ────────────────────────────────────────────────────────

export interface CharacterFacts {
  defId: number
  /** 卡面 health（对手侧阈值代理量用） */
  health?: number
  /** 卡面 energy = maxEnergy（burst 墙的充能上限） */
  energy?: number
  /** 字面元素伤害集合（技能可打出的元素；dynamic-only 角色为空） */
  elements: ElementName[]
  /** 元素证据（进 rationale） */
  elementEvidence: string[]
  /**
   * 最大**保底**字面伤害的技能（kill-line 用）。`value` = `damageGuaranteed`（单次结算
   * 保底，互斥分支取最小、条件段计 0）；`upper` = 单次结算上界（与原 Σ 段口径可比，
   * 进 rationale 供人核对差距）。dynamic-only 角色为 null。
   */
  bestDamage: {
    value: number
    upper: number
    skillDefId: number
    skillType?: string
    lowerBound?: boolean
  } | null
  /** burst 技能（同类型多变体取字面伤害最大者，否则取首个 burst） */
  burst?: CardFaceDef
  /** 充能窗的动作：元素战技优先，缺省回落普通攻击 */
  rampSkill?: CardFaceDef
}

export function characterFactsOf(table: CardFaceTable, charDefId: number): CharacterFacts {
  const skills: CardFaceDef[] = table.skillsOf(charDefId)
  const charDef = table.get(charDefId)
  const elements: ElementName[] = []
  const elementEvidence: string[] = []
  let best: CharacterFacts["bestDamage"] = null
  let burst: CardFaceDef | undefined
  let burstLiteral = -1
  for (const skill of skills) {
    for (const dmg of skill.damage) {
      const element = damageElementOf(dmg.type)
      if (element !== undefined && !elements.includes(element)) elements.push(element)
      if (element !== undefined) elementEvidence.push(`skill ${skill.defId} deals ${dmg.type}${dmg.value}`)
    }
    // P2-7：每技能取单次结算读数（2026-11 起互斥分支不叠加，见 literalDamageOf）
    const literal = literalDamageOf(skill)
    if (literal !== undefined && (best === null || literal.guaranteed > best.value)) {
      best = {
        value: literal.guaranteed,
        upper: literal.sum,
        skillDefId: skill.defId,
        ...(skill.skillType !== undefined ? { skillType: skill.skillType } : {}),
        ...(literal.lowerBound ? { lowerBound: true } : {}),
      }
    }
    if (skill.skillType === "burst") {
      const literal = literalDamageOf(skill)?.sum ?? -1
      if (burst === undefined || literal > burstLiteral) {
        burst = skill
        burstLiteral = literal
      }
    }
  }
  const rampSkill = skills.find((s) => s.skillType === "elemental") ?? skills.find((s) => s.skillType === "normal")
  return {
    defId: charDefId,
    ...(charDef?.health !== undefined ? { health: charDef.health } : {}),
    ...(charDef?.energy !== undefined ? { energy: charDef.energy } : {}),
    elements,
    elementEvidence,
    bestDamage: best,
    ...(burst !== undefined ? { burst } : {}),
    ...(rampSkill !== undefined ? { rampSkill } : {}),
  }
}

/** 牌组内带 energy 费用的卡（文档 R1 的「充能坡道卡」；真实数据当前恒为空，见文件头偏离 ②） */
function energyCostCards(
  deckCounts: ReadonlyMap<number, number>,
  table: CardFaceTable,
): Array<{ defId: number; count: number }> {
  const out: Array<{ defId: number; count: number }> = []
  for (const [defId, count] of deckCounts) {
    if (table.get(defId)?.costs.some((c) => c.element === "energy")) out.push({ defId, count })
  }
  return out.sort((a, b) => (b.count - a.count) || (a.defId - b.defId))
}

/**
 * 牌组内**打出后生成 summon/support/attachment 实体**的卡（R3 的铺场前提）。
 *
 * D-c 修正（P3，父决策）：原字面前提「牌组卡的卡面 `kind ∈ {summon, attachment}`」在真实
 * 牌组上**结构性不可达**——牌组里的一等行动牌一律是 `card()`，其 `kind` 恒 "card"（P2 的
 * 4 副验收牌 notes 已实证：19/17/17/17 张卡全部 kind=card）。铺场能力只能从**效果**读：
 * `CardFaceTable.effectOf(defId).creates`（对 @gi-tcg/data builder DSL 的静态扫描，
 * 纯本地零网络）。判据 = `creates ∩ {summon, support, attachment} ≠ ∅`。
 */
const BOARD_EFFECT_KINDS: readonly CardFaceEffectKind[] = ["summon", "support", "attachment"]

function boardCards(
  deckCounts: ReadonlyMap<number, number>,
  table: CardFaceTable,
): Array<{ defId: number; count: number; effects: CardFaceEffectKind[] }> {
  const out: Array<{ defId: number; count: number; effects: CardFaceEffectKind[] }> = []
  for (const [defId, count] of deckCounts) {
    const effect = table.effectOf(defId)
    if (effect === undefined) continue
    const effects = effect.creates.filter((k) => BOARD_EFFECT_KINDS.includes(k))
    if (effects.length > 0) out.push({ defId, count, effects })
  }
  return out.sort((a, b) => (b.count - a.count) || (a.defId - b.defId))
}

/** 牌组内有字面治疗的卡（R5 的求生窗前提；护盾卡无卡面字段，见 notes） */
function healCards(
  deckCounts: ReadonlyMap<number, number>,
  table: CardFaceTable,
): Array<{ defId: number; heal: number }> {
  const out: Array<{ defId: number; heal: number }> = []
  for (const [defId] of deckCounts) {
    const def = table.get(defId)
    if (def === undefined) continue
    const heal = Math.max(0, ...def.heal)
    if (heal >= 2) out.push({ defId, heal })
  }
  return out.sort((a, b) => (b.heal - a.heal) || (a.defId - b.defId))
}

// ── 意图/边的机械装配 ───────────────────────────────────────────────────

/** entry_priority 唯一性分配器（校验规则 #5：全计划内 entry_priority 必须唯一） */
function allocator(): (base: number) => number {
  const used = new Set<number>()
  return (base: number): number => {
    let p = base
    while (used.has(p)) p -= 1
    used.add(p)
    return p
  }
}

function intentOf(
  alloc: (base: number) => number,
  id: string,
  kind: IntentKindV2,
  priorityBase: number,
  entryWhen: WhenConditionV1[],
  rules: MeshSkeletonSuggestedRule[],
  rationale: string,
  confidence: number,
  opts: { horizon?: { min?: number; max?: number }; interruptWhen?: WhenConditionV1[] } = {},
): MeshSkeletonIntent {
  return {
    id,
    kind,
    entry_when: entryWhen,
    entry_priority: alloc(priorityBase),
    ...(opts.horizon !== undefined ? { horizon: opts.horizon } : {}),
    ...(opts.interruptWhen !== undefined ? { interrupt_when: opts.interruptWhen } : {}),
    suggestedRules: rules,
    rationale,
    evidence: { source: "skeleton", confidence },
  }
}


/**
 * R2 的反应对选择（**单一来源**：`deriveMeshSkeleton` 与 `deriveScriptSkeletons` 共用）。
 *
 * 口径（与抽取前逐字一致）：
 * - 无序元素对 {A,B} 只出一个兑现窗（规范序：aura 取元素索引较小者；只对「某一侧可成反应」
 *   的取向取唯一有效序）——两个取向都合法时不重复列窗（同源角色可由 author 自由补窗）；
 * - 同一元素对多角色命中时取 `pairPreference` 最小者（aura 元素序 → incoming 元素序 →
 *   incomingChar → auraChar），保证确定性；
 * - 排序：先有反应伤害的（按反应名字典序），复合附着（`reactionName === null`）排最后。
 */
export function reactionPairsOf(
  ordered: readonly number[],
  facts: ReadonlyMap<number, CharacterFacts>,
): ReactionPairInfo[] {
  interface PairCandidate {
    aura: ElementName
    incoming: ElementName
    spec: ReactionSpec
    auraChar: number
    incomingChar: number
  }
  const orderedPairs: PairCandidate[] = []
  for (let i = 0; i < ordered.length; i++) {
    for (let j = 0; j < ordered.length; j++) {
      if (i === j) continue
      for (const aura of facts.get(ordered[i])!.elements) {
        for (const incoming of facts.get(ordered[j])!.elements) {
          if (aura === incoming) continue
          const spec = REACTION_TABLE[aura]?.[incoming]
          if (spec === undefined) continue
          orderedPairs.push({ aura, incoming, spec, auraChar: ordered[i], incomingChar: ordered[j] })
        }
      }
    }
  }
  const pairPreference = (p: PairCandidate): string =>
    `${String(elementIndex(p.aura)).padStart(2, "0")}|${String(elementIndex(p.incoming)).padStart(2, "0")}|${String(p.incomingChar).padStart(6, "0")}|${String(p.auraChar).padStart(6, "0")}`
  const byElementSet = new Map<string, PairCandidate>()
  for (const p of orderedPairs) {
    const key = `${Math.min(elementIndex(p.aura), elementIndex(p.incoming))}-${Math.max(elementIndex(p.aura), elementIndex(p.incoming))}`
    const prev = byElementSet.get(key)
    if (prev === undefined || pairPreference(p) < pairPreference(prev)) byElementSet.set(key, p)
  }
  return [...byElementSet.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, p]) => p)
    .sort((a, b) => {
      const ra = a.spec.reaction === null ? 1 : 0
      const rb = b.spec.reaction === null ? 1 : 0
      if (ra !== rb) return ra - rb
      return (a.spec.reaction ?? "").localeCompare(b.spec.reaction ?? "")
    })
    .map((p) => ({
      aura: p.aura,
      incoming: p.incoming,
      reactionName: p.spec.reaction,
      resultAura: p.spec.resultAura,
      auraChar: p.auraChar,
      incomingChar: p.incomingChar,
    }))
}

// ── 主推导器（§5.3 R1–R5）──────────────────────────────────────────────

/**
 * 机械骨架推导（纯函数）。产出 = 候选意图 + 声明边 + 显式空白清单（notes）。
 *
 * 规则与产出的对应（§5.3）：
 * - R1 充能坡道 → setup→burst：角色有 burst 技能且卡面 energy > 0；
 * - R2 附着 → 反应兑现：两个**不同角色**的字面元素伤害构成 core 反应对（含 cryo_dendro 复合附着）；
 * - R3 铺场：牌组 kind ∈ {summon, attachment} 的卡 ≥2 张；
 * - R4 斩杀线 → convert：**单角色单技能保底字面伤害的最大值** ≥ 对手出战 HP 下界
 *   （mirror 精确）。P2-7（2026-09-19）：旧口径每技能只取**单段最大字面量**（报告 F8）。
 *   2026-11 **两处修订**：① 读数是单次结算口径（互斥分支不叠加、条件段不计入保底，
 *   见 `literalDamageOf`）② 阈值取**单动作**最大而非「全队相加」——一次行动只有一个
 *   角色行动，全队合计做 `kills: true` 是不成立的断言；
 * - R5 求生：牌组有字面治疗 ≥2 的卡。
 */
export function deriveMeshSkeleton(input: MeshSkeletonInput): MeshSkeletonOutput {
  const { table, deckCounts, deckCode, opponent, characterDefIds } = input
  const alloc = allocator()
  const notes: string[] = []
  const intents: MeshSkeletonIntent[] = []
  const edges: MeshSkeletonEdge[] = []

  // ── 事实层：角色剖面（openingPriority 只作排序键）────────────────────
  const rank = (id: number): number => input.openingPriorities?.get(id) ?? 0
  const ordered = [...characterDefIds].sort((a, b) => (rank(b) - rank(a)) || (a - b))
  const facts = new Map<number, CharacterFacts>()
  for (const charId of ordered) facts.set(charId, characterFactsOf(table, charId))

  // §9.2 item 4：没有一等的 role 概念——只声明，不发明
  notes.push("no first-class character-role concept exists in this repo (only roleClarityScore / RhythmProfile / CharacterSkillProfile.openingPriority, design §9.2 item 4): intent `kind` is annotated from the mechanical rule that produced the intent, and no role is invented")

  for (const f of ordered) {
    const cf = facts.get(f)!
    if (cf.elements.length === 0) {
      notes.push(`character ${f}: no literal elemental damage in any of its skills (all dynamic) — its element(s) could not be derived, so reaction pairs involving it are not proposed`)
    }
  }
  if (opponent.kind !== "mirror") {
    const label = opponent.kind === "known_deck" ? `known_deck ${opponent.deckCode ?? "(no code)"}` : "unknown_deck"
    notes.push(`opponent is ${label}: the deriver is pure (no IO) and never decodes a share code, so opponent-side facts (character healths / elements / deck composition) are unavailable — kill-line thresholds and reaction proposals use your own deck's facts only`)
  }

  // ── R2 附着 → 反应兑现（先算，便于 R1 出边指向它）──────────────────────
  // 配对选择 = 导出的 `reactionPairsOf`（单一来源；script-skeleton 的 R2 复用同一批角色）
  const chosenPairs = reactionPairsOf(ordered, facts)

  const convertTargets: Array<{ id: string; aura: string; reactorChar: number }> = []
  let reactionOrdinal = 0
  for (const p of chosenPairs) {
    const auraChar = facts.get(p.auraChar)!
    const reactor = facts.get(p.incomingChar)!
    const reactorSkill = table.skillOfType(p.incomingChar, "elemental") ?? reactor.rampSkill
    const skillDamage = reactorSkill !== undefined ? literalDamageOf(reactorSkill, { skipDynamic: true }) : undefined
    const entryAura = p.reactionName === null ? p.resultAura : p.aura
    const id = `convert_${p.aura}_${p.incoming}`
    const reactionLabel = p.reactionName === null
      ? `no reaction damage — the composite aura ${p.resultAura} (core reaction.ts: [A.Cryo][D.Dendro] -> [A.CryoDendro, null])`
      : `${p.reactionName} (core base/reaction.ts: [A.${p.aura}][D.${p.incoming}])`
    const rules: MeshSkeletonSuggestedRule[] = []
    if (reactorSkill !== undefined) {
      rules.push({
        when: [activeIs(p.incomingChar), cond("opponent.active.aura", "==", entryAura)],
        then: {
          action_case: "useSkill",
          skill_def_id: reactorSkill.defId,
          ...damageMinOf(skillDamage),
        },
        reason: `use skill ${reactorSkill.defId} of character ${p.incomingChar} (${skillDamage !== undefined ? `literal base damage ${skillDamage.label}: ${skillDamage.guaranteed} guaranteed${skillDamage.sum !== skillDamage.guaranteed ? ` (upper ${skillDamage.sum})` : ""}` : "damage is dynamic"}) into the ${entryAura} aura -> ${reactionLabel}`,
      })
    }
    if (p.reactionName !== null) {
      rules.push({
        when: [activeIs(p.incomingChar, true), ...switchDiceConditionsOf(reactorSkill)],
        then: { action_case: "switchActive", target: p.incomingChar },
        reason: `character ${p.incomingChar} is the reactor for ${p.reactionName}: switch it in only when dice cover switching plus the follow-up skill while the opponent's active carries the ${p.aura} aura`,
      })
    }
    intents.push(intentOf(
      alloc,
      id,
      "convert",
      ENTRY_PRIORITY.reactionBase - reactionOrdinal++,
      [cond("opponent.active.aura", "==", entryAura)],
      rules,
      `R2: your characters ${p.auraChar} (${p.aura}) and ${p.incomingChar} (${p.incoming}) form the ${p.reactionName ?? "CryoDendro"} line — ${elementFact(auraChar)} / ${elementFact(reactor)}; window entry = opponent.active.aura == "${entryAura}" (aura names from fields.ts enum${p.reactionName === null ? ", including cryo_dendro; core base/reaction.ts: [A.Cryo][D.Dendro] -> [A.CryoDendro, null] carries no reaction damage" : ""})`,
      p.reactionName === null ? CONFIDENCE.cryoDendro : CONFIDENCE.reaction,
      { horizon: { max: 2 } },
    ))
    convertTargets.push({ id, aura: entryAura, reactorChar: p.incomingChar })
    // 附着腿的**可证前提**（2026-11）：窗口只兑现「对手已带该附着」，但 rationale 同时
    // 声称这两个角色构成反应线——若 aura 角色的元素战技在平放时没有保底元素伤害，它就
    // 不能可靠地挂上这个附着（迪希雅 13092 无领域的首 E 不造成伤害）。此时不删窗口
    // （窗口前提仍然可证：附着由别处给出），但**显式说明**该角色不能自力挂附着。
    const auraSkill = table.skillOfType(p.auraChar, "elemental")
    const auraDamage = auraSkill !== undefined ? literalDamageOf(auraSkill, { skipDynamic: true }) : undefined
    if (auraSkill === undefined) {
      notes.push(`R2 ${p.aura}->${p.incoming}: character ${p.auraChar} has no elemental skill in the card-face table — it cannot be shown to apply the ${p.aura} aura itself; the window stays (its premise is that the aura is already up, which is observable through opponent.active.aura), but do not credit this character with applying it`)
    } else if (auraDamage === undefined || auraDamage.guaranteed === 0) {
      notes.push(`R2 ${p.aura}->${p.incoming}: character ${p.auraChar}'s elemental skill ${auraSkill.defId} has no GUARANTEED elemental damage on a plain cast (${auraSkill.defId}: guaranteed ${auraDamage?.guaranteed ?? 0}${auraDamage !== undefined ? `, upper ${auraDamage.sum}` : ", damage is dynamic"}) — that damage segment settles only behind a card-face condition (a chain-level .if(...) guard, or a non-final branch), so a plain first cast resolves no ${p.aura} damage and therefore attaches no ${p.aura}. Its ${p.aura} application is not provable from the card face: no rule "apply the ${p.aura} aura" is proposed for it, and no script candidate should assume it can set the aura up by itself`)
    }
  }

  // ── R4 斩杀线 → convert ───────────────────────────────────────────────
  //
  // **单动作口径**（2026-11 修订，审计关键错）：斩杀断言 `kills: true` 只对**一个角色的
  // 一次技能结算**成立。旧口径把「每角色最佳单技能」**相加**当作窗口阈值与 `damage_min`
  // （`Σ over characters`），等于把多次行动的伤害塞进一次动作——那是不可能发生的斩杀，
  // 引擎里必然落空。现在阈值 = **单角色单技能保底伤害的最大值**。
  const healths = ordered.map((id) => facts.get(id)!.health).filter((h): h is number => h !== undefined)
  const hpFloor = healths.length > 0 ? Math.min(...healths) : 0
  const perCharMax = ordered
    .map((id) => ({ id, best: facts.get(id)!.bestDamage }))
    .filter((x): x is { id: number; best: NonNullable<CharacterFacts["bestDamage"]> } => x.best !== null)
  const teamSum = perCharMax.reduce((s, x) => s + x.best.value, 0)
  const singleAction = perCharMax.reduce((mx, x) => Math.max(mx, x.best.value), 0)
  if (singleAction > 0 && hpFloor > 0 && singleAction >= hpFloor) {
    const killChar = perCharMax.reduce((a, b) => (b.best.value > a.best.value ? b : a))
    const evidence = perCharMax.map((x) => `${x.id}:${x.best.skillDefId}(${x.best.value}${x.best.upper !== x.best.value ? ` of upper ${x.best.upper}` : ""}${x.best.skillType !== undefined ? `,${x.best.skillType}` : ""}${x.best.lowerBound ? ",lower-bound" : ""})`).join(", ")
    const lowerBoundChars = perCharMax.filter((x) => x.best.lowerBound === true).map((x) => x.id)
    if (lowerBoundChars.length > 0) {
      notes.push(`R4: character(s) ${lowerBoundChars.join(", ")} have a skill with a non-literal damage component (dynamic) — the guaranteed literal sum is used as a lower bound, so the kill window threshold is not overstated`)
    }
    const maxHealth = Math.max(...healths)
    const killSkillDef = table.skillsOf(killChar.id).find((s) => s.defId === killChar.best!.skillDefId)
    intents.push(intentOf(
      alloc,
      "convert_kill",
      "convert",
      ENTRY_PRIORITY.killLine,
      [cond("opponent.active.hp", "<=", singleAction)],
      [
        {
          when: [activeIs(killChar.id), cond("opponent.active.hp", "<=", singleAction)],
          then: { action_case: "useSkill", skill_def_id: killChar.best.skillDefId, damage_min: killChar.best.value, kills: true },
          reason: `opponent active hp <= ${singleAction}, which THIS one skill of THIS one character guarantees (damage_min = guaranteed damage of a single resolution: mutually exclusive branches count once, gated segments count zero) — take the kill line with skill ${killChar.best.skillDefId}`,
        },
        {
          when: [activeIs(killChar.id, true), ...switchDiceConditionsOf(killSkillDef, { includeNonLethal: false })],
          then: { action_case: "switchActive", target: killChar.id },
          reason: `rotate the kill-line character ${killChar.id} in when dice cover switching plus skill ${killChar.best.skillDefId} (${killChar.best.value} guaranteed${killChar.best.upper !== killChar.best.value ? `; upper bound ${killChar.best.upper} when its conditional/exclusive branches line up` : ""}${killChar.best.lowerBound === true ? ", a lower bound because the skill is dynamic" : ""})`,
        },
      ],
      `R4: the largest guaranteed damage of a SINGLE skill of a SINGLE character = ${singleAction} [${evidence}] >= the lowest character health in your own deck (${hpFloor}${opponent.kind === "mirror" ? "; mirror match makes this exact for the opposing actives" : "; opponent healths are not derivable, this is a lower-bound proxy"}) — kill window entry = opponent.active.hp <= ${singleAction}. The threshold is deliberately NOT the sum over your characters (${teamSum}): only one character acts per action, so a team-wide sum would assert a one-action kill that cannot happen`,
      CONFIDENCE.killLine,
      { horizon: { max: 2 } },
    ))
    if (singleAction >= maxHealth) {
      notes.push(`R4 kill window threshold ${singleAction} >= the largest character health in your own deck (${maxHealth}): the entry condition opponent.active.hp <= ${singleAction} holds for any opposing active — trim it if you keep the intent`)
    }
  } else if (teamSum >= hpFloor) {
    // 范围有限的显式说明（保守不提候选）
    notes.push(`R4 kill line not proposed: the largest guaranteed SINGLE-action damage is ${singleAction}, below the lowest own-character health ${hpFloor} (mirror proxy for the opposing active HP). The team-wide sum of each character's best single-skill damage is ${teamSum} and would cross that health, but damage dealt in different actions cannot be cashed inside one kill window — asserting kills:true on that sum would be false, so no kill intent is proposed`)
  } else {
    notes.push(`R4 kill line not proposed: the largest guaranteed SINGLE-action damage is ${singleAction}, below the lowest own-character health ${hpFloor} (mirror proxy for the opposing active HP) — no one-action kill line is derivable from the card-face facts`)
  }

  // ── R5 求生窗（字面治疗 ≥2；护盾卡无卡面字段）─────────────────────────
  const heals = healCards(deckCounts, table)
  if (heals.length > 0) {
    intents.push(intentOf(
      alloc,
      "survive_heal",
      "survive",
      ENTRY_PRIORITY.survive,
      [cond("self.active.hp", "<=", 4)],
      heals.slice(0, 4).map((h) => ({
        when: [cond("self.active.hp", "<=", 4)],
        then: { action_case: "playCard", card_def_id: h.defId },
        reason: `card ${h.defId} carries a literal heal of ${h.heal}; play it while your active is at hp <= 4`,
      })),
      `R5: deck holds literal-heal cards [${heals.map((h) => `${h.defId}(heal ${h.heal})`).join(", ")}]; survive window entry = self.active.hp <= 4, interrupt = opp.threat.lethal == false (leave the window once the threat is gone)`,
      CONFIDENCE.survive,
      { horizon: { min: 1, max: 2 }, interruptWhen: [cond("opp.threat.lethal", "==", false)] },
    ))
  } else {
    notes.push("R5 survive window not proposed: no deck card has a literal heal >= 2 in the card-face table, and shield cards are not derivable from the CardFaceTable API (CardFaceDef carries no shield field — shield totals exist only at runtime, fields.ts `self.active.shield`)")
  }

  // ── R1 充能坡道 → setup → burst ───────────────────────────────────────
  const rampCards = energyCostCards(deckCounts, table).filter((c) => c.count >= 2)
  const burstChars = ordered.filter((id) => {
    const cf = facts.get(id)!
    return cf.burst !== undefined && (cf.energy ?? 0) > 0
  })
  for (const id of burstChars) {
    const cf = facts.get(id)!
    const burst = cf.burst!
    const burstDamage = literalDamageOf(burst, { skipDynamic: true })
    const energyCost = burst.costs.filter((c) => c.element === "energy").reduce((s, c) => s + c.count, 0)
    intents.push(intentOf(
      alloc,
      `burst_${id}`,
      "burst",
      ENTRY_PRIORITY.burstBase - ordered.indexOf(id),
      [activeIs(id), ENERGY_FULL],
      [{
        when: [activeIs(id), ENERGY_FULL],
        then: {
          action_case: "useSkill",
          skill_def_id: burst.defId,
          ...damageMinOf(burstDamage),
        },
        reason: `burst window of character ${id}: skill ${burst.defId} (energy cost ${energyCost}, card-face max energy ${cf.energy})${burstDamage !== undefined ? `, literal base damage ${burstDamage.label}: ${burstDamage.guaranteed} guaranteed${burstDamage.sum !== burstDamage.guaranteed ? ` (upper ${burstDamage.sum})` : ""}` : ", base damage is dynamic so no damage_min is suggested"}`,
      }],
      `R1 burst leg: character ${id} has burst skill ${burst.defId} with energy cost ${energyCost} and card-face energy ${cf.energy} (card-face evidence, card-face-table.ts) — entry = active + self.active.energy >= $self.active.maxEnergy`,
      CONFIDENCE.burst,
      { horizon: { max: 1 } },
    ))
    if (burstDamage === undefined) {
      notes.push(`character ${id}: burst ${burst.defId} has no literal base damage (dynamic) — its suggested burst rule omits damage_min`)
    }
  }

  const primary = burstChars[0]
  if (rampCards.length > 0) {
    const card = rampCards[0]
    const cardDef = table.get(card.defId)
    const energyCost = (cardDef?.costs ?? []).filter((c) => c.element === "energy").reduce((s, c) => s + c.count, 0)
    intents.push(intentOf(
      alloc,
      `setup_${card.defId}`,
      "setup",
      ENTRY_PRIORITY.rampBase,
      [cond(`hand.hasCard.${card.defId}`, "==", true)],
      [{
        when: [cond(`hand.hasCard.${card.defId}`, "==", true)],
        then: { action_case: "playCard", card_def_id: card.defId },
        reason: `card ${card.defId} carries an energy cost ${energyCost} (${card.count} copies in the deck) — play it to ramp toward the burst window`,
      }],
      `R1 setup leg: deck card ${card.defId} (x${card.count}) has CardFaceCost.element == "energy" (${energyCost}) — play it while it is in hand, then hand over to the burst window`,
      CONFIDENCE.energyRamp,
      { horizon: { max: 2 } },
    ))
    if (primary !== undefined) {
      edges.push({ from: `setup_${card.defId}`, to: `burst_${primary}`, priority: EDGE_PRIORITY.rampToBurst, condition: [ENERGY_FULL] })
    }
  } else if (burstChars.length > 0) {
    notes.push(`R1: no deck card carries an energy cost (CardFaceCost.element == "energy") in the card-face table — ${deckCode.slice(0, 12)}… has ${deckCounts.size} distinct cards, none of them energy-cost (energy-cost cards exist in the data, e.g. talent card 214071, but this deck runs none), so the ramp window is scoped per character instead of per ramp card`)
    for (const id of burstChars) {
      const cf = facts.get(id)!
      const rampSkill = cf.rampSkill
      const rampDamage = rampSkill !== undefined ? literalDamageOf(rampSkill, { skipDynamic: true }) : undefined
      const rules: MeshSkeletonSuggestedRule[] = []
      if (rampSkill !== undefined) {
        rules.push({
          when: [activeIs(id), ENERGY_NOT_FULL],
          then: {
            action_case: "useSkill",
            skill_def_id: rampSkill.defId,
            // 充能步的目的是能量，不是伤害：damage_min 只写**保底**值；保底为 0 就不写
            // （迪希雅 13092 无领域的首 E = 0 伤害，写 1 会让这个正常首 E 被判不合格）
            ...damageMinOf(rampDamage),
          },
          reason: `use ${rampSkill.skillType ?? "skill"} ${rampSkill.defId} of character ${id} while energy is below the card-face max (${cf.energy}) to reach burst ${cf.burst!.defId}${rampDamage === undefined || rampDamage.guaranteed === 0 ? " (this skill carries no guaranteed literal damage on a plain cast, so no damage_min is asserted — the step exists for the energy, not for the damage)" : ` (guaranteed literal damage ${rampDamage.guaranteed}${rampDamage.sum !== rampDamage.guaranteed ? `, upper ${rampDamage.sum}` : ""})`}`,
        })
      }
      rules.push({
        when: [activeIs(id, true), ...switchDiceConditionsOf(rampSkill)],
        then: { action_case: "switchActive", target: id },
        reason: `character ${id} is not active — switch it in only when dice cover switching plus the ramp skill toward burst ${cf.burst!.defId}`,
      })
      intents.push(intentOf(
        alloc,
        `setup_${id}`,
        "setup",
        ENTRY_PRIORITY.rampBase - ordered.indexOf(id),
        [activeIs(id), ENERGY_NOT_FULL],
        rules,
        `R1 setup leg: character ${id} has burst ${cf.burst!.defId} (energy ${cf.energy}${rampSkill !== undefined ? `, ramp skill ${rampSkill.defId}` : ""}) — ramp while self.active.energy < $self.active.maxEnergy, then leave via the energy-full edge`,
        CONFIDENCE.energyRamp,
        { horizon: { max: 2 } },
      ))
      edges.push({ from: `setup_${id}`, to: `burst_${id}`, priority: EDGE_PRIORITY.rampToBurst, condition: [ENERGY_FULL] })
    }
  } else {
    notes.push("R1 energy ramp not proposed: no character in the deck has both a burst skill and a positive card-face energy value")
  }

  // ── R2 出边：从反应角色的充能窗（或首个 setup 窗）指向反应兑现 ─────────
  const setupIds = intents.filter((i) => i.kind === "setup" && i.id !== "setup_board").map((i) => i.id)
  for (const target of convertTargets) {
    const source = setupIds.find((s) => s === `setup_${target.reactorChar}`) ?? setupIds[0]
    if (source === undefined) {
      notes.push(`R2 ${target.id}: no setup/ramp window exists to declare an inbound edge from (edge omitted; the intent is still enterable through multi-entry arbitration)`)
      continue
    }
    // 同源边 priority 必须唯一（校验规则 #3）：从基线起递减取第一个未占用值
    const used = new Set(edges.filter((e) => e.from === source).map((e) => e.priority))
    let priority = EDGE_PRIORITY.toReaction
    while (used.has(priority)) priority -= 1
    edges.push({ from: source, to: target.id, priority, condition: [cond("opponent.active.aura", "==", target.aura)] })
  }

  // ── R3 铺场（效果生成 summon/support/attachment 的卡 ≥2 张；D-c 修正）─────
  const board = boardCards(deckCounts, table)
  const boardCount = board.reduce((s, c) => s + c.count, 0)
  if (boardCount >= 2) {
    intents.push(intentOf(
      alloc,
      "setup_board",
      "setup",
      ENTRY_PRIORITY.board,
      [cond("opp.threat.lethal", "==", false), { anyOf: board.map((c) => ({ field: `hand.hasCard.${c.defId}`, op: "==", value: true })) }],
      board.map((c) => ({
        when: [cond(`hand.hasCard.${c.defId}`, "==", true), ...(c.effects.includes("support") ? [cond("self.supports.count", "<", 4)] : [])],
        then: { action_case: "playCard", card_def_id: c.defId },
        reason: `card ${c.defId} creates ${c.effects.join("/")} (x${c.count} in the deck); play from hand${c.effects.includes("support") ? " when there is a free support slot" : " when legal (does not require a free support slot)"}`,
      })),
      `R3: the deck runs ${boardCount} card copies whose effect creates a board entity [${board.map((c) => `${c.defId}(${c.effects.join("/")} x${c.count})`).join(", ")}] — card-specific suggestions require the card in hand; only support-creating effects check support slots. Interrupt when opp.threat.lethal == true.`,
      CONFIDENCE.board,
      { horizon: { max: 3 }, interruptWhen: [cond("opp.threat.lethal", "==", true)] },
    ))
    notes.push(`R3 premise source: board cards are read through CardFaceTable.effectOf (builder-DSL scan of .support( / .summon( / .weapon( / .artifact( / .technique( / .talent( ) — the previous literal premise (deck card kind in {summon, attachment}) is structurally unreachable because every deck card is declared with card() and therefore has kind "card" (P2 already recorded this in the 4 acceptance decks)`)
  } else {
    notes.push(`R3 board setup not proposed: none of the ${deckCounts.size} distinct deck cards has a board-creating effect (CardFaceTable.effectOf(...).creates ∩ {summon, support, attachment} = ∅) — the scan reads .support( / .summon( / .weapon( / .artifact( / .technique( / .talent( from the @gi-tcg/data builder DSL; note the scan boundary: c.attach(...) (hand-area entities) is deliberately not counted, and .summon(Handle) handles are not resolved to defIds`)
  }

  return { intents, edges, notes }
}

/** 角色事实一行摘要（rationale 用） */
function elementFact(cf: CharacterFacts): string {
  return cf.elementEvidence.length > 0 ? cf.elementEvidence.join("; ") : "no literal elemental damage"
}

/**
 * 把骨架输出物化为 `PlanIntentV2[]`（**测试/验收专用物化助手**）：
 * 边按 `from` 挂回 `next[]`，`suggestedRules` 按数组序赋机械 priority 10, 20, …。
 * 真实计划由 LLM 写（author 可改可删），本函数只用于「骨架 → 合成 V2 计划」的
 * 机检路径（验收 ① 的 validateGamePlan 全绿断言）。
 */
export function meshSkeletonToPlanIntents(output: MeshSkeletonOutput): PlanIntentV2[] {
  return output.intents.map((intent) => {
    const next: IntentEdgeV2[] = output.edges
      .filter((e) => e.from === intent.id)
      .map((e) => ({ condition: e.condition, to: e.to, priority: e.priority }))
    return {
      id: intent.id,
      ...(intent.kind !== undefined ? { kind: intent.kind } : {}),
      entry_when: intent.entry_when,
      entry_priority: intent.entry_priority,
      rules: intent.suggestedRules.map((r, i) => ({ priority: (i + 1) * 10, when: r.when, then: r.then, reason: r.reason })),
      ...(next.length > 0 ? { next } : {}),
      ...(intent.interrupt_when !== undefined ? { interrupt_when: intent.interrupt_when } : {}),
      ...(intent.horizon !== undefined ? { horizon: intent.horizon } : {}),
      evidence: intent.evidence,
    }
  })
}
