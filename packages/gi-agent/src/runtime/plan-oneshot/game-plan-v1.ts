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
 * GamePlanV1 — one-shot 赛前决策树（政策函数）的 schema。
 *
 * 设计文档：docs/records/implemented/testing/2026-08-21-one-shot-gameplan-benchmark.md §2。
 * 规则链语义与 MCP 侧 DecisionFragmentV1（packages/mcp/src/scoring/types.ts）
 * 同构，但 when 字段作用于玩家视角 state 而非 digest。
 */

/** when 子句的比较算子 */
export type PlanConditionOp = "<=" | ">=" | "==" | "!=" | "<" | ">"

/**
 * 单条 **原子** when 条件（设施 F4 前 WhenConditionV1 的唯一形态，故旧名即本形态）。
 * field 取值见 fields.ts 的封闭白名单。
 */
export interface SimpleWhenConditionV1 {
  /** 字段路径，如 "self.active.hp"、"dice.pyro"、"hand.hasCard.321006" */
  field: string
  op: PlanConditionOp
  /** 期望比较值；"$field.path" 前缀表示动态引用另一字段 */
  value: number | string | boolean
}

/**
 * 析取组（设施 F4）：`{ "anyOf": [原子条件, ...] }` —— 组内**任一**为真即整组为真；
 * 外层 when 数组仍是合取（`[A, anyOf(B,C)]` = A ∧ (B ∨ C)）。
 *
 * 成员只能是 `SimpleWhenConditionV1`（**不允许嵌套 anyOf**，v1 限制；validate 拒收）。
 * 动机：骰色克隆族（同一 then 因 `dice.geo+omni` / `dice.pyro+omni` 各写一条）在
 * 一条规则的 anyOf 里收敛，first-match 顺序不再被克隆族挤占。
 * 子句键（pattern-stats 的 clauseKey / fields-lint 的 condKey）把整组序列化成一个
 * 不透明元素，组内成员不参与逐字段检查。
 */
export interface AnyOfWhenConditionV1 {
  anyOf: SimpleWhenConditionV1[]
}

/**
 * when 列表的一项：原子条件或析取组。
 * 类型名保持 `WhenConditionV1`（导出名兼容），旧的消费点（只可能是原子条件）在
 * `isAnyOfWhenCondition` 守卫或 `simpleWhenConditions` 过滤后仍是 `SimpleWhenConditionV1`。
 */
export type WhenConditionV1 = SimpleWhenConditionV1 | AnyOfWhenConditionV1

/** 类型守卫：该项是否为 anyOf 析取组（入参放宽到 unknown，便于 validate 处理任意 JSON） */
export function isAnyOfWhenCondition(c: unknown): c is AnyOfWhenConditionV1 {
  return typeof c === "object" && c !== null && "anyOf" in (c as Record<string, unknown>)
}

/**
 * 只取原子条件（anyOf 组**整体跳过**）——静态消费点的 v1 策略：不理解析取的检查
 * （fields-lint ③④ / pattern-stats 的 P3/P4 槽位 / ablate-numeric 的数值闸提取 /
 * portfolio 的越层 lint）不得把组内成员当原子逐条判定（会误判），故整组不参与。
 */
export function simpleWhenConditions(when: readonly WhenConditionV1[] | undefined): SimpleWhenConditionV1[] {
  const out: SimpleWhenConditionV1[] = []
  for (const c of when ?? []) {
    if (!isAnyOfWhenCondition(c)) out.push(c)
  }
  return out
}

/**
 * 调和弃牌规格（`then.discard`，**仅 `action_case: "elementalTuning"` 生效**）。
 *
 * 动机（2026-09-29 审计）：调和 = 弃 1 张手牌换 1 枚"出战角色元素"骰。此前 `then`
 * 没有任何办法指定**弃哪张牌** —— `candidateMatchesSpec` 对调和候选只过滤
 * `action_case`，而多候选择优键是 preview 伤害（调和恒 0），于是胜出者永远是
 * **引擎候选序里最靠前的那张手牌**（`core/src/game.ts:1027` 按 `player.hands`
 * 顺序逐个生成 playCard + 调和候选）⇒ 树里写的"弃一张冗余牌"在运行时从来不是它。
 * 实测 `output/attribution-testdata/_iter-3`：10 次调和 10 次弃 `hand[0]`，其中 2 次
 * 弃掉 `311502 祭礼剑`（同一棵树 p54 就是"装武器"规则）、1 次弃掉 `213031 冒险憧憬`
 * （锚点 combo 的 requiredCardDefIds）。
 *
 * 本规格给出**局面相关**的弃牌优先级（每条规则各带一份 = 每个局面一套优先级）：
 *
 * 判据顺序（`candidateMatchesSpec` 的调和分支；全部缺省时 = 现行行为逐字节不变）：
 * 1. **黑名单**：牌的 defId ∈ `forbid_def_ids`，或牌的 tag 命中 `forbid_tags` ⇒ 候选被拒；
 * 2. **白名单**：`allow_def_ids` / `allow_tags` **任一给出**时，牌必须命中其中**至少一项**
 *    （两者同时给出 = **并集**，任一命中即允许；都不给 = 不限）；
 * 3. `duplicates_only: true` ⇒ 该牌 defId 在本方手牌里出现 **≥ 2** 张才允许
 *    （"只弃冗余副本"——这是"无收益/负收益调和"最有效的单键收口：手牌唯一的
 *    combo 件永远不会被弃）。
 *
 * 排序（`candidateTieBreakScore` 的调和分支）：`prefer` 给出**先后顺序**，先弃列表中靠前的
 * 牌；每个元素是卡牌 defId，或字符串 `"*"`（通配 = "其余任何通过上面过滤的牌"）。
 * 未在列表中且无 `"*"` 的牌排最后（仍可弃）。`prefer` 缺省 ⇒ 全部并列，退化为现行的
 * "引擎候选序 + 手牌序"（= 旧产物行为逐字节不变）。
 *
 * 多规则 = 多局面：`when` 负责"什么时候调"，`discard` 负责"这一拍弃哪一类牌"。
 * 同一局面内的**总序**写成一条规则的 `prefer` 数组；不同局面用不同顺序 = 写多条规则
 * （first-match 链天然给出规则级总序）。
 *
 * 边界提醒（提示词同口径）：调和的**骰面**（把哪一枚骰子换成出战角色元素）仍由引擎决定
 * （`core/src/utils.ts:683` 的 `findLast(非目标元素且非万能)`），本规格**只**管弃牌。
 */
export interface TuningDiscardSpecV1 {
  /** 白名单：只允许弃这些 defId 的牌（与 `allow_tags` 是并集关系） */
  allow_def_ids?: readonly number[]
  /** 白名单：只允许弃带这些 tag 中任一 tag 的牌（tag 词表与 `card_tag` 同源，小写） */
  allow_tags?: readonly string[]
  /** 黑名单（优先于白名单）：绝不弃这些 defId 的牌 */
  forbid_def_ids?: readonly number[]
  /** 黑名单（优先于白名单）：绝不弃带这些 tag 中任一 tag 的牌 */
  forbid_tags?: readonly string[]
  /** 只弃"手牌里同 defId 出现 ≥2 张"的牌（缺省 false = 不启用该腿） */
  duplicates_only?: boolean
  /** 偏好顺序：defId 或 `"*"`（通配 = 其余任何可弃牌）；靠前者先被弃 */
  prefer?: readonly (number | "*")[]
}

/**
 * 加权 tie-break 的**闭特征词表**（L1-3/L1-5 K1b；单一来源 = 本常量）。
 *
 * 每个特征在某条候选上的取值由 action-match.ts 的 `scoreFeatureValue` 计算，权重来自
 * `ActionSpecV1.scoreWeights`。特征序 = 分数分解的渲染序（`candidateTieBreakBreakdown`），
 * 因此**本数组的顺序是渲染字节的一部分**——重排等于重钉渲染基线。
 */
export const SCORE_FEATURE_NAMES = [
  /** 裸 preview 总伤害（对手角色，不 clamp；= 旧路径的标量） */
  "preview_damage",
  /** 按目标剩余 HP 递减 clamp 后的有效伤害（无斩杀 bonus；口径同 spend-planner 的 effectiveDamage） */
  "clamped_damage",
  /** `requiredCost` 各段 count 之和（含 ENERGY 段，与 `chosen.costSum` 同源读数） */
  "cost",
  /** preview `causeDefeated` 斩杀（0/1） */
  "kills",
  /** clamp 语义下的斩杀（累计伤害 ≥ HP 或 `causeDefeated`，0/1） */
  "clamped_kills",
  /** preview 反应命中 `then.prefer_reaction`（0/1；隐式权重 0.5，= 旧路径的软偏好） */
  "prefer_reaction",
  /** `GamePlanV1.values` 价值表在本动作上的取值（见 `PlanValueEntryV1`；隐式权重 0，需显式声明） */
  "declared_value",
  /** 调和弃牌名次（`= -rank`；隐式权重 1，仅"调和 + `discard.prefer`"通道） */
  "discard_rank",
] as const

export type ScoreFeatureNameV1 = (typeof SCORE_FEATURE_NAMES)[number]

/**
 * 加权 tie-break 的单个显式特征项（`scoreWeights.feature[]`）。
 *
 * `name` 必须 ∈ `SCORE_FEATURE_NAMES`（validate 拒收词表外的名字）；`weight` 必须是有限数。
 * **同名项覆盖**该特征的隐式权重（不是叠加）：例如 `damage` 键给出的权重可被
 * `{"name":"preview_damage","weight":…}` 覆盖，`prefer_reaction` 的隐式 0.5 同理。
 */
export interface ActionScoreFeatureV1 {
  name: string
  weight: number
}

/**
 * 同规则多候选的**加权 tie-break** 声明（L1-3/L1-5 K1b；schema 增量可选键）。
 *
 * 语义（单一实现 = action-match.ts 的 `candidateTieBreakBreakdown`）：
 *
 * ```
 * score = Σ_f  w_f · value_f(action, ctx)
 * ```
 *
 * 权重来源**三条腿**（后者覆盖前者，见 `ActionScoreFeatureV1`）：
 * 1. 隐式权重（= 旧路径的加权化，故 `scoreWeights: {}` 的分数与旧路径**数值相同**）：
 *    - `damage`（缺省 **1**）→ 特征 `clamp === true ? clamped_damage : preview_damage`；
 *    - `cost`（缺省 0，仅声明时生效）→ 特征 `cost`；
 *    - `killBonus`（缺省 0，仅声明时生效）→ 特征 `clamp === true ? clamped_kills : kills`；
 *    - `then.prefer_reaction` 非空时 → 特征 `prefer_reaction` 权重 **0.5**（= 旧路径的 +0.5）；
 *    - 调和候选且 `discard.prefer` 非空时 → 特征 `discard_rank` 权重 **1**（= 旧路径的 `-rank`）；
 * 2. `feature[]` 显式项：按名覆盖上面任何一项的权重；
 * 3. 未提及的特征权重 0（不参与求和，也不进分数分解）。
 *
 * `clamp`（缺省 false）把伤害/斩杀两特征切到"按对手角色剩余 HP 递减 clamp"的口径：
 * clamp 基准 = `ActionMatchContext.opponentHp`（公开信息）。**HP 缺失（旧调用点 / 静态回放）
 * ⇒ 不 clamp（退化为裸求和）且不虚增斩杀**——与 spend-planner 的 HP 缺失口径逐字同源。
 *
 * **硬约束（归因纪律）**：本键**缺省**时 `candidateTieBreakScore` 走旧路径**逐字节**不变
 * （不 clamp、preview 裸伤害 + prefer_reaction 0.5 + 调和弃牌名次），跨代可比性由此保住。
 * 旧路径的 `+0.5`/`-rank` 在加权模式下作为隐式权重保留（见上），故"只声明 `damage: 2`"
 * ≠ "丢掉反应偏好"。tie-break **不进 when 求值**：决策仍逐条记 rule hits（可归因性不变）。
 */
export interface ActionScoreWeightsV1 {
  /** 裸 preview 伤害特征的权重（缺省 1；`clamp: true` 时作用在 clamp 后的值上） */
  damage?: number
  /** 费用特征的权重（`requiredCost` 计数和；缺省 0 = 不用该维度） */
  cost?: number
  /** true = 伤害/斩杀特征改用"按剩余 HP clamp"口径（缺省 false = 逐字节旧口径） */
  clamp?: boolean
  /** 斩杀特征的权重（缺省 0；`clamp: true` 时用 clamp 语义的斩杀判据） */
  killBonus?: number
  /** 显式特征权重（按名覆盖隐式权重；名字 ∈ SCORE_FEATURE_NAMES） */
  feature?: readonly ActionScoreFeatureV1[]
}

/**
 * 声明式价值表条目（`GamePlanV1.values` 的键值）。
 *
 * 语义（取数与匹配见 action-match.ts 的 `declaredValueOf`）：
 * - `value` = 该 defId / tag 命中本动作时的**基础价值**；
 * - `perDie`（可选，缺省 0）= 本动作每付 1 枚骰子（`requiredCost` 计数和，含 ENERGY 段）追加的
 *   价值，故该项贡献 `value + perDie × costSum`；通常取负值给"贵牌降权"。
 *
 * 该表**本身不参与打分**——只有规则的 `scoreWeights.feature` 显式给出
 * `{"name":"declared_value","weight":…}` 时才进加权和（隐式权重 0，见 `ActionScoreWeightsV1`）。
 * 这样"价值表"是 LLM 的局面化先验，"用不用、用多重"仍由每条规则自己声明。
 */
export interface PlanValueEntryV1 {
  value: number
  perDie?: number
}

/**
 * 价值表键的**闭语法**：`"defId:<defId>"` 或 `"tag:<tag>"`。
 *
 * 匹配面（action-match.ts `declaredValueOf`）：
 * - `defId:` 命中本动作的**主 defId**（useSkill → 技能 id；playCard → 卡牌 id；
 *   switchActive → 换入角色 id；elementalTuning → 弃掉的那张牌的 id，解析不出则不命中）；
 * - `tag:` 只看**卡牌实体 tag**（playCard 的卡面 / 调和弃掉的那张牌；大小写不敏感）；
 *   技能没有 tag 面，故对 useSkill 恒不命中。
 *
 * 多键同时命中同一动作 ⇒ **求和**（如"这张牌 + 它是 food 类"两条各记一次）。
 */
export type PlanValuesV1 = Readonly<Record<string, PlanValueEntryV1>>

/**
 * L1-9：顶层**骰预算**段的一条配额（`GamePlanV1.budget.perTurn[]`）。
 *
 * 语义（执行期唯一实现在 plan-player-io.ts）：`when` 命中 ⇒ 本回合该侧进入这条配额的
 * 管辖；**本回合已花骰数**（`self.diceSpentThisTurn`，口径见该字段）达到 `diceMax` 时，
 * 耗骰候选被**硬滤除**（闸），只剩 `declareEnd` / 调和一类**净零支出**的动作还能被选中。
 *
 * - `when`：与规则 `when` **同语法、同封闭字段白名单、同求值器**（外层数组 = 合取，
 *   支持 `anyOf`）。**必须非空**（空数组 = 恒真 ⇒ 一条无条件的全局配额，通常是笔误；
 *   validate 拒收）。
 * - `diceMax`：**正整数** = 本回合该侧净支付骰数的上限（0 无意义，validate 拒收）。
 * - 多条同时命中时**取首条**（数组序，与 `phases` / opening 三节同纪律：无 priority、
 *   按数组序求值）——不同 `when` 分派到不同配额，正是"留 3 骰给刻晴爆发、班尼特只吃 2 骰"
 *   的写法。
 */
export interface PlanBudgetEntryV1 {
  when: WhenConditionV1[]
  diceMax: number
}

/**
 * 顶层**声明式骰预算**（L1-9；**增量可选键**——无本键 ⇒ 执行期行为逐字节不变）。
 *
 * 与 `values`（L1-3/L1-5 K1b）配套：`values` 说"这个动作值多少"，`budget` 说
 * "这一回合这侧总共能花几枚骰子"——**配额 + 每骰价值 = 真正的分配**。
 */
export interface PlanBudgetV1 {
  /** 本回合作用域的配额表（数组序求值，首条 when 全真者生效） */
  perTurn: PlanBudgetEntryV1[]
}

/**
 * P1-4：`roles.equipment[]` 的单条装备目标声明。
 *
 * `cardDefId` 必须是己方牌表的装备牌（引擎实体类型 `equipment`：武器 / 圣遗物 / 天赋）；
 * `target` 是接收该装备的角色 defId，必须属于 `roles.carry`。声明必须由一条
 * `then.action_case === "playCard"` 且 `card_def_id` / `target` 同值的规则兑现
 * （lint 的 `roles` 类报"只有声明、没有规则"的旁路描述）。
 */
export interface PlanRoleEquipmentV1 {
  cardDefId: number
  target: number
}

/**
 * P1-4：`roles.switchTriggers[]` 的单条换人触发声明。
 *
 * `to` 是换入角色 defId（必须在牌组内）；`when` 与规则 `when` 同语法、同封闭字段集，
 * 描述"什么局面触发这次换人"；必须存在一条 `then.action_case === "switchActive"` 且
 * `then.target === to` 的规则兑现该触发。`reason` 与规则理由同纪律（进入审计）。
 */
export interface PlanRoleSwitchTriggerV1 {
  to: number
  when?: WhenConditionV1[]
  reason: string
}

/**
 * P1-4：`roles.skillChain[]` 的分回合技能链单步。
 *
 * `round` 是该步计划发生的回合（正整数），`characterDefId` 是施放角色，技能用
 * `skillDefId`（精确 id）或 `skillType`（同类型）指名——至少给一个。每一步必须由
 * 至少一条 `useSkill` 规则兑现，并通过 P0-3 的资源/时序检查（`roles` lint 类）：
 * 第 R 回合的爆发按技能侧能量上界核算，且要有更早回合的前置攒能动作。
 */
export interface PlanRoleSkillStepV1 {
  round: number
  characterDefId: number
  skillDefId?: number
  skillType?: "normal_attack" | "elemental_skill" | "burst"
  reason: string
}

/**
 * P1-4：可选的**角色职责声明**段（`GamePlanV1.roles`）。
 *
 * 目的：把"谁是开局位 / 主 C 候选 / 装备给谁 / 何时换人 / 第几回合打什么技能链"从
 * 纸面先验变成**可检查的声明**，让 reflect 有对象可改，也让多候选可以在职责层声明差异。
 *
 * 字段最小集（全部可选，但整个段至少给一个键）：
 * - `opening`：声明的开局首发角色 defId。所有 `opening.chooseActive` 条目都必须指向它
 *   （静态无法求值 `when`，所以每条都可能成为首个命中；lint 逐条校核）。
 * - `carry`：主 C 候选角色 defId 非空数组（去重、在牌组内）。装备目标必须落在其中。
 * - `equipment`：装备目标声明（`cardDefId → target`），target 必须是 carry 之一。
 * - `switchTriggers`：换人触发（`to` + `when` + `reason`），必须由一条 switchActive 规则兑现。
 * - `skillChain`：分回合技能链（`round` + 角色 + 技能），必须由 useSkill 规则兑现，
 *   并通过 P0-3 的资源/时序检查。
 *
 * 版本门控：无本键的旧计划**整段跳过**所有 roles 检查，planId 不变；有本键时它是行为
 * 相关声明 ⇒ 进入 `computePlanId` 内容寻址（见 validate.ts）。
 */
export interface PlanRolesV1 {
  opening?: number
  carry?: number[]
  equipment?: PlanRoleEquipmentV1[]
  switchTriggers?: PlanRoleSwitchTriggerV1[]
  skillChain?: PlanRoleSkillStepV1[]
}

/** then 子句的动作规格（对合法动作列表的匹配约束） */
export interface ActionSpecV1 {
  action_case: "useSkill" | "playCard" | "switchActive" | "declareEnd" | "elementalTuning"
  /** 仅 useSkill：技能类型 */
  skill_type?: "normal_attack" | "elemental_skill" | "burst"
  /**
   * 仅 useSkill：精确技能 definition id（与 core `skillDefinitionId` 同域；
   * 牌表详情里 `#<id>` 即此值）。同类型多战技角色（如纳西妲两个元素战技
   * 17032 3草 / 17033 5草）用它指名具体技能；缺省时按 skill_type 匹配。
   * 与 skill_type 同时给出时两个过滤都生效。
   */
  skill_def_id?: number
  /**
   * 目标限定。字符串枚举："opponent.active" | "opponent.benched"；
   * 数字 = **角色 definition id**（实体 id 是对局运行时才产生的，LLM 赛前
   * 不可能知道，执行侧会做 defId → 实体 id 的映射）。`playCard` 的**支援牌**上，
   * 数字值域是**支援 definition id**（= 要顶替的那张支援）；引擎只在支援区已满时
   * 给候选加这个目标，支援区未满时候选目标为空、规则不匹配。
   */
  target?: string | number
  /** 软偏好：preview 中出现这些反应时优先（不作为硬过滤） */
  prefer_reaction?: string[]
  /** 硬过滤：preview 总伤害不低于该值 */
  damage_min?: number
  /** 硬过滤：preview 含 causeDefeated */
  kills?: boolean
  /** 仅 playCard：按卡牌定义 tag 匹配 */
  card_tag?: string
  /** 仅 playCard：按 definition id 精确匹配 */
  card_def_id?: number
  /** 按动作目标/来源定义的 tag 匹配（当前仅对 playCard 生效） */
  require_tag?: string
  /**
   * 仅 playCard：**无效化逃生口**（2026-09-19 费用修正传递 P1，c3）。缺省 false =
   * 候选带 `willBeEffectless`（手牌附着 208 / `eventEffectless` tag）时**不匹配**
   * ——引擎仍把这类候选标 VALID，默认挡下以免规则"命中并白打一张无效牌"。
   * `true` = 显式放行（语义 = "明知无效也按它打"，正常计划不应写）。
   */
  allow_effectless?: boolean
  /**
   * 仅 elementalTuning：调和弃牌规格（2026-09-29 新增，见 `TuningDiscardSpecV1`）。
   * 缺省 ⇒ 维持旧行为（引擎候选序里最靠前的手牌，即手牌序第 1 张）。
   */
  discard?: TuningDiscardSpecV1
  /**
   * 同规则多候选的**加权 tie-break** 声明（L1-3/L1-5 K1b；见 `ActionScoreWeightsV1`）。
   *
   * **增量可选键**：缺省 ⇒ `candidateTieBreakScore` 走旧路径**逐字节**不变（跨代可比性）；
   * 声明后该子句的候选打分改走加权和，并在 `chosen.scoreBreakdown` 落逐特征分解。
   * 只影响**同规则多候选择优**，不参与 `when` 求值、不改匹配集（归因链不变）。
   */
  scoreWeights?: ActionScoreWeightsV1
}

/**
 * 方向一（Wave 5）：规则内**动作备选链**的一项（`DecisionRuleV1.thenFallbacks[]`）。
 *
 * 语义（唯一实现 = plan-player-io.ts 的规则匹配循环）：
 * - 规则 `when` 为真时，选项列表 = `[首选 { then: rule.then, sets: rule.sets, setsTurn: rule.setsTurn }, ...thenFallbacks]`；
 * - 依次在当前候选池匹配，首个产生非空匹配的选项获选（选项内仍复用生产决胜排序：hand.compare → tie-break score → index）；
 * - `sets` / `setsTurn` **严格绑定到获选项**：次选（optionIndex >= 1）获选时绝不写入首选规则的 `sets` / `setsTurn`；
 *   同样遵循既有改写守卫（spend / search / localSearch 改写动作时不写入）。
 *
 * 增量可选键：整个 `thenFallbacks` 缺省时，计划行为、校验、trace 与哈希逐字节不变。
 */
export interface ThenFallbackOptionV1 {
  /** 该备选动作的匹配规格（与 DecisionRuleV1.then 同形、同一校验器） */
  then: ActionSpecV1
  /** 仅当**本选项**获选时置位的对局作用域旗标（缺省不置位） */
  sets?: string[]
  /** 仅当**本选项**获选时置位的回合作用域旗标（缺省不置位） */
  setsTurn?: string[]
  /** 人类可读理由（进入审计/反思；不参与行为哈希） */
  reason?: string
}

/** 一条决策规则。priority 数字小者优先。when 省略或为空 = 恒真。 */
export interface DecisionRuleV1 {
  priority: number
  when?: WhenConditionV1[]
  then: ActionSpecV1
  /** 人类可读理由；进入 trace 与反思归因 */
  reason: string
  /**
   * 设施 F1（计划侧 flag 记忆，对局作用域）：**该规则被实际选中**（when 全真且
   * then 命中、作为 chosen 返回）时，把这些名字写入 PlanPlayerIO 的 gameFlags
   * 集合并跨回合持久；未选中（含 thenMiss / fallback）不置任何 flag。
   * 名字 charset `^[A-Za-z][A-Za-z0-9_]{0,31}$`；读取用 when 字段
   * `plan.flag.<name> == true`（未设置 = false）。
   * 仅对 DecisionRuleV1 开放（opening 三节的规则不接受本键）。
   */
  sets?: string[]
  /**
   * 设施 F1（回合作用域）：语义同 `sets`，但写入 turnFlags 集合并**在回合切换时
   * 清零**（复位点 = PlanPlayerIO.notify() 里 `roundNumber:currentTurn` 键变化处，
   * 与 actionsTakenThisTurn 同址）。组合技进度的标准写法：铺垫规则 setsTurn，
   * payoff 规则要求 `plan.turnFlag.<name> == true`。
   */
  setsTurn?: string[]
  /**
   * 方向一（Wave 5，**增量可选键**）：首选 `then` 在当前候选池无命中时，按数组序
   * 依次尝试的动作备选链（长度 1..4；见 `ThenFallbackOptionV1`）。缺省 ⇒ 旧行为、
   * 校验、trace 与哈希逐字节不变。
   */
  thenFallbacks?: ThenFallbackOptionV1[]
  /**
   * Single-layer cross-layer anchor: `"global:<priority>"` or `"phase:<phaseId>:<priority>"`.
   * When present on a Single rule in a two-layer portfolio, `combinedChain` splices this rule
   * immediately before the matching General rule instead of prepending ahead of all General rules.
   * Omitted => exact D1=A layer-first behavior.
   */
  insertBefore?: string
}

/** 开局出战角色规则：首条 when 全真者生效 */
export interface OpeningChooseActiveRuleV1 {
  when?: WhenConditionV1[]
  /** 角色 definition id（如 1302） */
  characterDefId: number
  reason: string
}

/**
 * 换牌规则：keep / toss 二选一，按 defId 或 tag 匹配手牌。
 *
 * P2-8（2026-09-19 机制传递审计 §4）：增**增量可选** `when`——语义与 DecisionRuleV1.when
 * 同源（外层数组 = 合取，字段集 = fields.ts 封闭白名单，求值器 = evaluateWhenAll）。
 * 省略或 `[]` = 恒真（旧计划逐字节兼容）；规则参与 keep/toss 之前先对**当下 state** 求值，
 * 全真才参与。作用域仅**起手换牌**（core `initHands` 阶段的 switchHands）——中层
 * switchHands（331804 一类 `.switchCards()` 效果）不套本节规则，见 plan-player-io.ts
 * 的 chooseMulligan / isOpeningSwitchHands。
 */
export interface MulliganRuleV1 {
  when?: WhenConditionV1[]
  keep?: { cardDefId?: number; cardTag?: string }
  toss?: { cardDefId?: number; cardTag?: string }
  reason: string
}

/**
 * selectCard 决策规则（P2-9，2026-09-19 机制传递审计 §4）：对 selectCard RPC 的候选
 * 列表按**数组序**求值（无 priority 字段，与 opening 三节同形态），首条 when 全真且
 * choose 命中某候选者胜出并选中该候选；全部未命中 ⇒ 回落引擎代选（第一候选，
 * `first_candidate`）。
 *
 * 覆盖面 = 全部 selectCard RPC 变体（`createHandCard` 检索 / `createEntity` /
 * `requestPlayCard` 的 adventure 探险选点等，core 的 howToSelectCard 单一出口）。
 */
export interface SelectCardRuleV1 {
  /** 同 MulliganRuleV1.when：省略/`[]` = 恒真 */
  when?: WhenConditionV1[]
  /**
   * 候选匹配（至少给一个）：
   * - `cardDefId` = 卡牌 definition id **精确匹配**，优先于 tag；
   * - `cardTag` = 卡牌定义 tag（大小写不敏感，取自 gameData.entities 的 tags，与
   *   mulligan 的 cardTag 同口径）；
   * 两者并写时：cardDefId 在候选列表里即选它，否则退回 cardTag 匹配（首个命中）。
   * 注意候选**不保证**在己方牌表内（adventureSpot / 生成卡均可为合法候选），
   * 故 validate 不按牌表校核 cardDefId。
   */
  choose: { cardDefId?: number; cardTag?: string }
  reason: string
}

/**
 * 分桶重投的桶类别（V4 表达力扩展，提案 §计划分桶重投）：
 * - `element`：**固定元素桶**，锁住 `count` 枚该元素骰（必须给 `element`）；
 * - `anySame`：**同色数量桶**，在**剩余未锁**骰子里取数量最多的一种颜色锁 `count` 枚。
 */
export type RerollBucketKindV4 = "element" | "anySame"

/**
 * 重投桶（V4；见提案 §计划分桶重投 L59–74 的样例）。
 *
 * 求值口径（`tactical-reroll.ts` 的 `diceToReroll` 是唯一实现）：
 * ① **固定元素桶恒先于 `anySame` 桶**——固定元素需求先占用骰子，`anySame` 只在剩余骰子
 *    里挑数量最多的颜色（与提案 L74「先满足固定元素桶，再在剩余未锁骰子中选择数量最多的
 *    元素满足 anySame」一致）；
 * ② 同类桶之间按 `priority` 排序，**数值小者先处理**（升序——与 `DecisionRuleV1.priority`
 *    同向；注意与降序口径的 `entry_priority` / `IntentEdgeV2.priority` 方向相反）；
 * ③ 桶内先占本元素骰，不够再占万能骰（`omni`）；`keepOmni !== false` 时未被任何桶占用的
 *    万能骰仍然保留（不重投），`keepOmni: false` 才把它交回重投池。
 */
export interface RerollBucketV4 {
  /** 桶类别（闭集；见 `RerollBucketKindV4`） */
  kind: RerollBucketKindV4
  /** `kind: "element"` 必填，元素名 ∈ cryo/hydro/pyro/electro/anemo/geo/dendro（**不含 omni**，万能骰由 `keepOmni` 管） */
  element?: string
  /** 本桶要锁定保留的骰子个数（正整数） */
  count: number
  /** 同类桶的处理顺序：**数值小者先**；省略 = 0。元素桶与 anySame 桶之间不看本键 */
  priority?: number
}

/**
 * 重掷规则：首条 when 全真者生效；保留列出的元素骰与万能骰。
 *
 * **V4 增量可选键**（`buckets` / `keepOmni` / `intentIds`）：三者都不出现时，本接口的
 * 行为与旧口径**逐字节一致**（`keepElements` + `minKeep` 的原路径，见 `diceToReroll`）。
 * 三者都是**行为相关声明** ⇒ 进 `computePlanId` 内容寻址；也是 V4 行为标识
 * （`v4BehaviorId`）的纳入项。
 */
export interface RerollRuleV1 {
  when?: WhenConditionV1[]
  /**
   * 保留的骰子元素名（cryo/hydro/pyro/electro/anemo/geo/dendro/omni）。
   *
   * **增量可省略**（V4）：声明了非空 `buckets` 时可不写本键（分桶口径接管锁骰）；两者都
   * 不写 ⇒ 校验拒收（旧计划的 keepElements 仍按必填口径校验，旧行为不变）。
   */
  keepElements?: string[]
  /** 若按元素保留不足该数，按骰序补足 */
  minKeep?: number
  /**
   * 分桶锁骰（V4；增量可选）。非空数组 ⇒ 按 `RerollBucketV4` 的求值口径锁骰，本规则不再走
   * `keepElements` 的元素集合路径（`keepElements` 可省略，若同时给出则两者都不报错，
   * 由桶口径决定保留，`minKeep` 仍作为兜底补足数生效）。
   */
  buckets?: RerollBucketV4[]
  /**
   * 未被任何桶占用的万能骰是否保留（V4；增量可选）。缺省 = `true`（保留，不重投）；
   * `false` ⇒ 万能骰交回重投池（仅在 `buckets` 生效时参与判定）。
   */
  keepOmni?: boolean
  /**
   * 本规则的**意图作用域过滤**（V4；增量可选）：只在活跃意图（`chooseRerollDice` 阶段的
   * 无副作用只读预判，见 `tactical-reroll.ts` 的 `peekRerollIntent`）命中其中之一时生效。
   *
   * 空白口径：未命中任何 id 时**本规则不参与**，回落到不带 `intentIds` 的掷骰阶段规则
   * （提案 L74）。`intentIds` 必须闭合到本计划 `intents[].id`（V1 计划无意图 ⇒ 校验拒收）。
   */
  intentIds?: string[]
  reason: string
}

/**
 * 阵亡补位规则（V4，提案 §中后期阵亡补位规则）：与开局选首发的 `opening.chooseActive`
 * **彻底分离**——只在「我方出战角色阵亡、必须从后台选一人上场」时求值。
 *
 * 顺序口径：**数组顺序即优先级**（与 `opening` 三节、`selectCard` 同形态）——取首个
 * `when` 全真且目标角色存活（在后台）的条目。`priority` 即使给出也**不参与排序**，仅为与
 * 其它段落同形的可选注解字段（可省略）。本字段省略、为空、或全部未匹配 ⇒ 回落旧行为，
 * 并在 trace 中标注回退来源。
 */
export interface DefeatChooseActiveRuleV1 {
  when?: WhenConditionV1[]
  /**
   * 目标角色的 definition id（**角色域**，与 `OpeningChooseActiveRuleV1.characterDefId`
   * 同一域；不是卡牌 defId）。校验按 `ctx.deck.characters` 判归属。
   */
  targetDefId: number
  /** 兼容位：可省略；**不参与排序**（补位恒按数组序求值） */
  priority?: number
  reason: string
}

/**
 * 手牌策略条目（V4，提案 §阶段相关的动态手牌与调和优先级）。
 *
 * 挂在顶层 `GamePlanV1.handPolicy` 与 `PlanIntentV2.handPolicy` 两处，同形；
 * 执行期的覆盖顺序（提案 L101）= **求解器锁定的动作链必需牌 > 激活意图的 `protect` >
 * 顶层 `protect` > 激活意图的 `preferDiscard` > 常规弃牌规则**。
 */
export interface HandPolicyEntryV1 {
  /** 卡牌 definition id（**牌域**，与 `MulliganRuleV1.keep.cardDefId` / `SelectCardRuleV1.choose.cardDefId` 同域） */
  cardDefId: number
  /** 可选门槛：对**当下 state** 求值，全真才参与本组（省略/[] = 恒真，与 mulligan.when 同口径） */
  when?: WhenConditionV1[]
  /**
   * 调和优先级：**数值大者先**（本键方向 = 降序，与升序口径的 `DecisionRuleV1.priority`
   * **相反**，与降序的 `IntentEdgeV2.priority` 同向）。方向逐组规定：
   * - `protect` 内：数值大者**保护更强**（`protect` 牌一律不被调和；本键只决定同类条目的
   *   相对次序，供运行时按序检索）；
   * - `preferDiscard` 内：数值大者**更早**被选作调和弃牌。
   * 省略 = 0；同值按数组序（稳定排序，不重排）。
   */
  priority?: number
  /**
   * 该条目的**过期回合**（含，1 基）：本回合 `round > lastRound` ⇒ 本条目失效
   * （`protect` 失去保护效力、`preferDiscard` 不再优先）；`round <= lastRound` 期间照常生效。
   * 与 `latePlayMaxRound` 的分工：本键是**策略条目**的过期条件（不拦截出牌），
   * `latePlayMaxRound` 是**出牌本身**的过期拦截（超回合拒打）。
   */
  lastRound?: number
  reason?: string
}

/**
 * 延迟兑付牌的**最晚施放回合**条目（V4，提案 §阶段相关的动态手牌与调和优先级 的第三组
 * `latePlayMaxRound`）。
 *
 * 语义（**唯一**判据，不用血量/局面启发式）：本回合 `round > entry.round` ⇒ 该计划声明这张
 * 牌已过期，运行时**拒打**它的 `playCard` 候选（交回规则链继续扫描后续规则）。这解决的是
 * 「残局仍在打纯下回合兑付牌」这一类误判，而**不是**按「低血前台」一类的启发式硬拦——
 * 后者会误杀健康后台能撑到下回合的蓄爆（提案 L132–134 的零误杀原则与反例）。
 *
 * 与 `HandPolicyEntryV1.lastRound` 的分工：后者是**策略条目**的过期条件（只影响保护/优先弃的
 * 归属），本条目是**出牌动作**的过期拦截。
 */
export interface LatePlayMaxRoundEntryV1 {
  /** 卡牌 definition id（**牌域**，与 mulligan/selectCard 的 cardDefId 同域） */
  cardDefId: number
  /** 可选门槛：对**当下 state** 求值，全真才适用本条目（省略/[] = 恒真） */
  when?: WhenConditionV1[]
  /** 最晚施放回合（含，1 基）：`round > round` ⇒ 拒打该牌 */
  round: number
  reason?: string
}

/**
 * 手牌策略（V4；**增量可选键**，顶层与意图级同形）。省略 ⇒ 行为与旧版逐字节一致。
 *
 * 三组列表的语义（提案 §阶段相关的动态手牌与调和优先级）：
 * - `protect`：当前阶段必须保留的组件牌（斩杀链充能牌、爆发增伤牌等），调和时严禁丢弃；
 * - `preferDiscard`：当前阶段已过时或收益滞后的牌，元素调和优先丢弃；
 * - `latePlayMaxRound`：延迟兑付牌的最晚施放回合（超回合拒打，见本接口上方的零误杀口径）。
 *
 * 同一 `cardDefId` 可以**同时**出现在 `protect` 与 `preferDiscard`——两组通常挂不同 `when` /
 * 不同 `lastRound`（同一张牌在不同轮次可能从"必须留"变成"优先弃"），且保护恒优先于偏好弃
 * （提案 L101 的顺序）。只有**条件完全相同**（`when` 逐字等价且过期窗口相同）时才算自相矛盾，
 * 校验期拒收。`latePlayMaxRound` 与其它两组不冲突（一个管弃牌顺序，一个管能否出牌）。
 */
export interface HandPolicyV1 {
  protect?: HandPolicyEntryV1[]
  preferDiscard?: HandPolicyEntryV1[]
  latePlayMaxRound?: LatePlayMaxRoundEntryV1[]
}

/** 阶段：when 全真时其 rules 前置到全局 rules 之前 */
export interface GamePlanPhaseV1 {
  phaseId: string
  when: WhenConditionV1[]
  rules: DecisionRuleV1[]
}

export type PlanFallbackPolicyKind = "baseline" | "conservative" | "declare_end"

/** Model-authored bounded public-state local search trigger kinds. */
export type LocalSearchTriggerKindV1 =
  | "on_action"
  | "on_rule_match"
  | "on_fallback"
  | "on_dice_producer"

/** Candidate action classes eligible inside bounded public-state local search. */
export type LocalSearchActionKindV1 =
  | "useSkill"
  | "playCard"
  | "switchActive"
  | "elementalTuning"
  | "declareEnd"

/** Declarative public-state leaf evaluator weights authored by the LLM. */
export interface LocalSearchLeafWeightsV1 {
  /** Weight per net alive-character HP advantage (`self - opp`). */
  hpDiff?: number
  /** Bonus per dead opponent character minus dead self character. */
  killDiff?: number
  /** Weight per energy point advantage on alive characters (capped per character at 3). */
  energyDiff?: number
  /** Weight per shield / combat-status / aura coverage advantage. */
  shieldDiff?: number
  /** Weight per active/summon board presence advantage (`selfSummons - oppSummons`). */
  summonDiff?: number
  /** Weight per support-zone card advantage (`selfSupports - oppSupports`). */
  supportDiff?: number
  /** Weight per remaining usable die advantage after step (`selfDice - oppDice`). */
  diceDiff?: number
  /** Weight per net elementally aligned / omni die (`alignedSelfDice - oppDice`). */
  alignedDiceDiff?: number
  /** Weight per card-count advantage (`selfHandCount - oppHandCount`). */
  handDiff?: number
  /** Weight applied when active character has elemental aura ready for reaction. */
  oppAuraBonus?: number
  /** Penalty per wasted die lost at end-of-round (when Liben/rollover is absent). */
  wastedDicePenalty?: number
  /** Bonus when casting an immediate dice producer only if extra dice are actually spent after it. */
  diceGainUtilizationBonus?: number
}

/** Pruning controls for bounded public-state local search. */
export interface LocalSearchPruningV1 {
  /** Exclude immediate zero-spend dice-producer casts when remaining pool cannot spend gained dice. */
  skipWastedDiceProducers?: boolean
  /** Exclude elementalTuning when non-tuning actions are kept unless tuning unlocks a skill/card. */
  pruneUselessTuning?: boolean
  /** Exclude switchActive back to a previously active character in the same macro sequence. */
  noImmediateSwitchBack?: boolean
}

/**
 * Declarative zero-omniscience local lookahead component (`localSearch`, optional).
 * Uses only the public game view (no hidden opponent hand/deck/dice) to run a shallow
 * bounded lookahead over candidate continuations and overrides the rule decision only
 * when the winning continuation clears `overrideMargin`.
 */
export interface LocalSearchV1 {
  enabled: boolean
  /** Trigger condition (`on_action` | `on_rule_match` | `on_fallback` | `on_dice_producer`). */
  triggers: LocalSearchTriggerKindV1[]
  /** Optional `when` guard; search activates only when all conditions evaluate true. */
  when?: WhenConditionV1[]
  /** Maximum lookahead ply depth (bounded to 1..3). */
  maxDepth: number
  /** Beam width kept per depth expansion (bounded to 1..4). */
  beamWidth: number
  /** Maximum total node expansions per decision (bounded to 1..24). */
  maxNodes: number
  /** Maximum local search invocations allowed per game (bounded to 1..16, default 8). */
  maxSearchesPerGame?: number
  /** Extra free-action extensions allowed on `fast: true` steps (bounded to 0..2). */
  fastChainLimit?: number
  /** Whether to include a 1-step greedy opponent public-view reply at depth boundaries. */
  includeOpponentReply?: boolean
  /** Minimum leaf score advantage over the baseline rule action required to override it (`>= 0`). */
  overrideMargin?: number
  /** Action kinds allowed as search candidates (defaults to all 5 public action kinds). */
  candidateKinds?: LocalSearchActionKindV1[]
  /** Pruning heuristics inside the bounded search. */
  pruning?: LocalSearchPruningV1
  /** Leaf scoring weights over public `GameState` features. */
  leafWeights: LocalSearchLeafWeightsV1
}

export interface GamePlanV1 {
  version: "GamePlanV1"
  /** 内容 hash（sha256 前 12 位，见 validate.ts computePlanId） */
  planId: string
  /**
   * 反思修订链：**上一代已发布计划**的 planId（有文件承载的那一代；首代起草为 `null`）。
   *
   * 2026-10-26（ANALYSIS D10 修复）起，本键不再指向「本 run 的最后一次工作树」：
   * 多轮 reflect patch 的链条是 A（r0 落盘）→ B/C（中间工作树，无文件）→ D（r1 落盘），
   * 本键恒指 **A**；D 的直接来源（C）改由 `derivedFromPlanId` 记录（见下）。
   * 因此沿本键一跳到达的是可读的前代文件，跨代走查不会落在无文件的中间树上。
   * 判定与写入的唯一入口 = `plan-lineage.ts` 的 `applyReflectLineage`（reflect 收尾）。
   * 本键**不进** `computePlanId` 内容寻址（H12 谱系/元数据口径）。
   */
  parentPlanId: string | null
  /**
   * 谱系（直接工作树）：最终定稿所依据的**直接工作树** planId；没有中间修订时**省略**。
   *
   * - 与 `parentPlanId` 的分工：本键是「本代内容从哪棵树合并出来的」（该树可能只存在于
   *   内存 / transcript / patch feedback 的 `planId=` 读数里，**没有文件**），`parentPlanId`
   *   才是「上一代已发布计划」。完整 patch 过程仍由 transcript / patch / attempt 记录承担，
   *   不要求把中间树当发布物保存；
   * - 触发条件：reflect 里该层**被本 run 的 patch / 全量稿触及**且定稿前的工作树不是上代
   *   文件本身（即 `workingTreePlanId !== publishedPlan.planId`）。单轮直接修订、首代起草、
   *   未触及的层都不写本键；零内容修订（planId 与上代相同）继承上代谱系、也不写；
   * - 增量可选键：旧产物无之 ⇒ 读侧按「无中间修订」；
   * - **不进** `computePlanId` 内容寻址（与 `planId`/`parentPlanId`/`createdAt`/`sampling` 同侧：
   *   谱系元数据不是行为内容）——补写/改写本键**不改变** planId。
   */
  derivedFromPlanId?: string | null
  createdAt: string
  /** 作者模型标识，如 "deepseek-v4-flash"；"manual" 表示手写 */
  author: string
  /**
   * B7-a 环境随机段（**增量可选键**：缺省 ⇒ 序列化输入不变、`planId` 不变）。
   *
   * 结构见 `chance-node.ts`（chance / decision / leaf 三类节点 + 精确概率分支）。本键一旦出现，
   * 其**全部内容**（事件种类/概率模型标识与版本/分支条件与概率/continuation 结构/叶子收益与来源/
   * 并列顺序）自动进入 `computePlanId` 的内容哈希——该函数只剔除 planId / 谱系 / createdAt /
   * sampling。运行期按公开状态算出的分支概率是执行读数，不写回本键。
   *
   * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
   */
  chance?: unknown
  /**
   * LLM 采样参数（可复现性记录；引擎侧确定性只覆盖执行，不覆盖生成）。
   * `reasoningEffort` = CLI `--thinking-effort` 透传的 OpenAI 兼容 `reasoning_effort`
   * （如 low/high/max）：author 落盘（run-plan-author.ts）与 reflect 收尾
   * （run-plan-reflect.ts 的 finalizeMerged）都写入，未给旗标（含 `--no-thinking`）时不写。
   * `salvage`（P2-3，2026-09-17）= 该产物是「轮次耗尽采用最后通过校验的 draft」的
   * **兜底落盘**（`--turns>1` harness 的 `terminatedBy=turn_cap_draft`，未经 final 定稿），
   * 由 author 的落盘闸写入（cli/plan-landing.ts 的 markSalvagePlan）；失败路径不落盘、
   * 故不会有「失败产物」。旧产物无此键 ⇒ 读侧缺省 false（判据 `sampling?.salvage === true`）。
   * 本键只描述**该文件的生成落盘语义**，不随谱系传播：reflect 的 finalizeMerged 会整体
   * 重写 sampling（与 `anchor` 同待遇，不继承）。
   * 注意 `sampling` **不参与** computePlanId 内容寻址（2026-09-20 H12 口径：剔除
   * planId/parentPlanId/createdAt/**sampling**）——它是生成侧元数据而非行为内容，
   * 故补写/改写本字段**不改变 planId**；落盘闸（cli/plan-landing.ts 的 markSalvagePlan）
   * 仍按标注后内容重算 planId，保持「文件内 planId 与**行为内容**一致」的不变量。
   *
   * `fellBackToAttempt` / `fellBackReason`（B1，2026-09-21）= one-shot 修复循环的
   * **合法稿兜底**溯源键（author 的 `--repair` 预算耗尽且末稿不合法时落盘更早那份
   * 过 `validateGamePlan` 的稿；实现见 cli/run-plan-author.ts 的 `markFellBackPlan`）。
   * 与 `salvage` 同族（都是「落盘内容不是本轮的模型定稿」），但因触发条件不同而单列：
   * `salvage` 判据 = 轮次耗尽采用 draft（harness），本键判据 = 修复预算耗尽回退到更早的
   * 合法稿。**增量可选键**——旧产物无之 ⇒ 读侧按 n/a；两者同生共死（落盘即同时写
   * `salvage: true`）。取证：`output/opening-candidates-20260921/qwen-ab/QWEN-AB-REPORT.md`
   * §6.1（同意图的两次尝试均过 validate，末次尝试在 lint 回注下写出非法字段 ⇒ 整轮丢弃）。
   */
  sampling?: {
    temperature: number
    seed?: number
    anchor?: boolean
    reasoningEffort?: string
    /**
     * 本次**实际生效**的输出上限（CG-L5-06，2026-10-23）与它的取值出处：
     * `cli` = `--max-tokens` / `env` = `.env` 的 `OPENAI_MAX_TOKENS` 或按模型名匹配的
     * 供应商变量 / `fallback` = 调用方默认值。解析链见 `cli/llm.ts` 的
     * `resolveMaxTokensDetail`；两个写入点（author 的 `prepareCandidate`、reflect 的
     * `finalizeMerged`）都写。**旧产物缺键 ⇒ 读侧按「未知」处理**（不等于 0，也不等于
     * 「未设上限」）。生成侧元数据 ⇒ 不进 `computePlanId`（H12），补键不改 planId。
     */
    maxTokens?: number
    maxTokensSource?: "cli" | "env" | "fallback"
    /** 本次实际使用的模型名（`--model` 覆盖值或 `OPENAI_MODEL`；旧产物缺键按未知） */
    model?: string
    /**
     * SSE 流式接收的实际开关（CG-L5-07，2026-10-23）：**关也写 `false`**——
     * 旧产物缺键才能与「明确关」区分（截断类失败可按它分臂归因）。
     * 生成侧元数据 ⇒ 不进 `computePlanId`（H12）。
     */
    stream?: boolean
    salvage?: boolean
    /** 兜底采用的那一稿出自第几次尝试（0 基；仅在合法稿兜底落盘时写） */
    fellBackToAttempt?: number
    /** 兜底原因一行（英文；与 `fellBackToAttempt` 成对出现） */
    fellBackReason?: string
    /**
     * 放行留痕（L1-4 解决方案 1「接强度闸」，2026-10-09）：`--strength-gate on` 时 reflect 的
     * finalGate 追加了一次**配对强度闸**（逐证据 run 目录跑 `plan:gate` 等价判定再汇总），
     * verdict = `inconclusive` 时**放行但留痕**——键值 = `cli/strength-gate.ts` 的
     * `adoptionNoteOf`（机器可读 token `inconclusive-adopted-without-strength-evidence` +
     * 逐组 `label:verdict(n=…)`；**2026-10-10 起** `gateVerdict="error"`（闸根本没跑成——如证据
     * 目录读不出对手牌表）的组带 **`:error` 后缀**，与"跑过但零配对读数"（仍靠缺 `(n=…)` 判别）
     * 机械可分辨），由落盘闸 `cli/plan-landing.ts` 的 `markAdoptionNotePlan` 写入。
     * 纪律与 `plan:gate` 的「实用档放行但留痕」同源（reject 则是 finalGate 直接打回，不落键；
     * supported 是正常放行，也不落键）。
     * **增量可选键**——`--strength-gate` 缺省 off ⇒ 恒不写（旧产物与新 off 臂产物无此键）
     * ⇒ 读侧按 n/a。`sampling` 不进 `computePlanId`（H12）⇒ 本键不改 planId。
     */
    adoptionNote?: string
    /**
     * 弃牌自相残杀留痕（③，2026-10-10）：本树落盘时，某条 `elementalTuning` 规则的
     * `then.discard` 选择器**仍可能弃掉本树自己引用的牌**（判据内核 = `fields-lint.ts` 的
     * `discardBurnRisksOf`，与 ⑨b advisory 同源；校验入口 = 同文件的 `checkDiscardBurn`）。
     *
     * 触发条件：该差集非空 **且** 独立回注预算（`DISCARD_BURN_RETRY_BUDGET`）已用尽、或
     * 已无下一次尝试机会 ⇒ 按现状落盘（lint 全家"绝不阻断落盘"纪律不变）但必须留痕。
     * 键值 = 升序去重的 defId 数组（= `checkDiscardBurn(...).defIds`）；同一处另打一行
     * 中文 console 警告（`cli/plan-landing.ts` 的 `discardBurnRiskWarningLine`）。
     * 写入点 = `cli/plan-landing.ts` 的 `markDiscardBurnRiskPlan`（author one-shot /
     * author harness / reflect 单树 / reflect portfolio 逐层四个落盘检查点）。
     *
     * 取证：`output/l1-integration-battles-20261010/OBSERVATIONS.md` §5.6/§6.5——merge feedback
     * 的 ⑨b lint 点名 6 张牌、模型补了 5 张、漏 `322008 立本`，落盘后实跑在
     * `r1/game-0014 seq27` 把立本烧了 1 次。
     *
     * **增量可选键**——无风险（差集为空）⇒ 恒不写（旧产物与无风险臂产物无此键）⇒ 读侧按 n/a。
     * `sampling` 不进 `computePlanId`（H12）⇒ 本键不改 planId。
     */
    discardBurnRisk?: readonly number[]
  }

  context: {
    deckCode: string
    opponent:
      | { kind: "mirror" }
      | { kind: "known_deck"; deckCode: string }
      | { kind: "unknown_deck" }
    gameVersion?: string
  }

  /**
   * 声明式价值表（L1-3/L1-5 K1b；**增量可选键**）。键语法 = `"defId:<defId>"` / `"tag:<tag>"`
   * （见 `PlanValuesV1`）；值 = `{value, perDie?}`。
   *
   * 该表是 LLM 的**局面化先验**：它自身不改任何决策，只有规则的
   * `then.scoreWeights.feature` 显式声明 `{"name":"declared_value","weight":…}` 时才进
   * 该规则的加权 tie-break（逐数值读数与匹配面见 action-match.ts 的 `declaredValueOf`）。
   * 缺省（无本键）⇒ 与旧产物逐字节一致；本键进 `computePlanId` 内容寻址（行为相关声明）。
   */
  values?: PlanValuesV1

  /**
   * 声明式**骰预算**（L1-9；**增量可选键**）。`budget.perTurn[].when` 命中 ⇒ 该条目
   * 管辖本回合：本回合该侧**净支付**骰数达到 `diceMax` 时，耗骰候选被硬滤除，只余
   * 零净支出动作（`declareEnd` / 调和）。缺省（无本键）⇒ 执行期行为与旧产物逐字节一致；
   * 本键是**行为相关声明** ⇒ 进 `computePlanId` 内容寻址。
   *
   * 与 `values` 的分工（L1-3/L1-5 K1b）：`values` 是动作的**单价**先验，
   * `budget` 是本回合的**总量配额**；两者都由规则显式引用（`budget` 由执行期恒常尊重，
   * 不需要规则再写一遍闸），**配额 + 每骰价值 = 真正的分配**。
   */
  budget?: PlanBudgetV1

  /**
   * 角色职责声明（P1-4；**增量可选键**）。字段与检查口径见 `PlanRolesV1`：
   * opening 位 / 主 C 候选 / 装备目标 / 换人触发 / 分回合技能链。
   *
   * 缺省（无本键）⇒ 旧计划逐字节不变、所有 roles 检查跳过、planId 不变；声明后本段是
   * **行为相关声明** ⇒ 进入 `computePlanId` 内容寻址。声明与规则的一致性由
   * `validateGamePlan`（形状/域）与 `fields-lint` 的 `roles` 类（opening 归属 / 装备目标
   * 属于 carry / 技能链 P0-3 资源时序 / 声明是否有规则兑现）共同校核；lint 是 advisory，
   * 绝不阻断落盘。reflect 用 `revise_roles` op 整段替换或删除本段。
   */
  roles?: PlanRolesV1

  /** 赛前预测——校准数据源，全部强制 */
  predictions: {
    winRateEstimate: number
    expectedRounds: number
    confidence: number
    keyThreats: string[]
  }

  opening: {
    chooseActive: OpeningChooseActiveRuleV1[]
    mulligan: MulliganRuleV1[]
    reroll: RerollRuleV1[]
  }

  /**
   * selectCard 决策规则链（P2-9）：**增量可选键**——省略时行为与旧版逐字节一致
   * （全部 selectCard 决策走引擎代选）。位置与 `opening` 并列：同为计划内
   * **无 priority、按数组序**求值的决策段落（归属 D2 = Single 层）。
   */
  selectCard?: SelectCardRuleV1[]

  /**
   * 阵亡补位规则（V4；**增量可选键**）。与 `opening.chooseActive` 彻底分离：只在「我方出战
   * 角色阵亡、需从后台选人上场」时按**数组序**求值。省略 / 空数组 / 全部未匹配 ⇒ 回落旧行为
   * （并在 trace 标注回退来源）⇒ 旧计划逐字节不变。本键是行为相关声明 ⇒ 进 `computePlanId`。
   */
  onDefeatChooseActive?: DefeatChooseActiveRuleV1[]

  /**
   * 顶层手牌策略（V4；**增量可选键**，意图级见 `PlanIntentV2.handPolicy`）。
   * 省略 ⇒ 调和仍按旧的静态手牌分值口径，行为逐字节不变。本键是行为相关声明 ⇒ 进
   * `computePlanId`，并纳入 `v4BehaviorId`。
   */
  handPolicy?: HandPolicyV1

  /** 阶段列表；运行时取首个 when 全真的阶段 */
  phases: GamePlanPhaseV1[]

  /** 全局规则链——主政策 */
  rules: DecisionRuleV1[]

  /** 全部未命中时的兜底（强制） */
  fallback: { policy: PlanFallbackPolicyKind }

  /**
   * 声明式零全知局部搜索组件（可选；缺省 ⇒ 与旧产物逐字节/行为完全一致）。
   * 受 `maxDepth <= 3`、`beamWidth <= 6`、`maxNodes <= 48` 严格有界，进 `computePlanId`。
   */
  localSearch?: LocalSearchV1
}

/**
 * `sampling` 生成侧元数据的构造输入（CG-L5-06 / CG-L5-07，2026-10-23）。
 * 实现方（author 的 `prepareCandidate` / reflect 的 `finalizeMerged`）把自己的参数对象
 * 传进来即可；`model` 由调用方**预先解析**成实际使用的模型名（`--model` 覆盖值或
 * `OPENAI_MODEL`，与 `cli/llm.ts` 的 chatCompletion 同链），缺省/空串则不写该键。
 */
export interface PlanSamplingMetaSource {
  temperature: number
  seed?: number | undefined
  anchor?: boolean | undefined
  thinkingEffort?: string | undefined
  /** 本次实际生效的输出上限（`cli/llm.ts` 的 `resolveMaxTokensDetail` 的 value） */
  maxTokens: number
  /** 该上限的取值出处（同 `resolveMaxTokensDetail` 的 source） */
  maxTokensSource: "cli" | "env" | "fallback"
  /** 实际使用的模型名；缺省 ⇒ 不写 `model` 键（旧产物同形） */
  model?: string | undefined
  /** SSE 流式接收的实际开关；**恒写**（false 也要写，见 `sampling.stream` 的注释） */
  stream: boolean
}

/**
 * 构造 `sampling` 元数据（键集的**唯一**来源：两个写入点共用，避免键集漂移）。
 *
 * 纪律：这里只产出生成侧元数据，`sampling` 不进 `computePlanId`（H12）⇒
 * 加键/改值不改变 planId。旧产物的缺键按「未知」处理，不在此处补默认值。
 */
export function planSamplingMetaOf(src: PlanSamplingMetaSource): NonNullable<GamePlanV1["sampling"]> {
  const model = src.model !== undefined && src.model !== "" ? src.model : undefined
  return {
    temperature: src.temperature,
    ...(src.seed !== undefined ? { seed: src.seed } : {}),
    ...(src.anchor ? { anchor: true } : {}),
    ...(src.thinkingEffort !== undefined ? { reasoningEffort: src.thinkingEffort } : {}),
    maxTokens: src.maxTokens,
    maxTokensSource: src.maxTokensSource,
    ...(model !== undefined ? { model } : {}),
    stream: src.stream,
  }
}
