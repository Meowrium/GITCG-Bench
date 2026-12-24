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
 * GamePlanV1 校验器（设计文档 §2.4）：结构 + 封闭集合 + 语义三层校验。
 * one-shot 模式下没有对局期 LLM 纠错，所有可静态发现的问题必须在此拦截。
 *
 * 2026-09-15（strategy-mesh-unification P0）：本文件同时承担 GamePlanV2（intent 层）
 * 的校验——识别键是 **`version` 字段**（`"GamePlanV2"`）。V1 路径（含 issue/warning
 * 的顺序、路径与措辞）**逐字节不变**；V2 新增块只读 `intents`，V1 计划从不进入。
 * 规则编号 #1–#11 见 docs/plans/2026-09-15-strategy-mesh-unification.md §3.4。
 *
 * 2026-09-19（oracle-free 审计 F7/F8）：本文件补齐两条**存在性/词表**校验缺口——
 * F7 = when 侧 defId/tag/实体变量名槽位（`hand.hasCard.<defId>` / `hand.countCard.<defId>`、`hand.countWithTag.<tag>`、
 * `hand.attached.<defId>`、`*.hasStatus.<defId>`、`(summons|supports|combatStatus).has.<defId>`、
 * `(summons|supports).<defId>.var.<name>`、角色附着 / 战斗状态的 `.var.<name>`、
 * `*.equipped.<tag>`、`self.cardPlayedThisTurn.<defId>`、
 * **`self.cardPlayedThisGame.<defId>`（L1-10 整局计数，判据与上个槽位同源）与
 * `opp.cardPlayedThisGame.<defId>`（对手侧，劝告性 warning，判据同 `opp.hand.hasCardP`）**），
 * F8 = then 侧 `card_tag` / `require_tag` / `prefer_reaction`（类型 + action_case 适用性 +
 * 闭词表）。此前双方都以为对方管：fields-lint.ts 头注明写"不重复 validate 的存在性检查"，
 * 而 validate 完全没查这些槽位（`hand.hasCard.999999 == true` + `hand.countWithTag.doesnotexist >= 1`
 * 可静默过闸）。词表全部取自 `ctx.data`（GameData 实体定义）与牌表，查不到权威词表就
 * 跳过（宁漏不误判，逐条理由见 validateWhenRefExistence / PlanVocab 头注）。
 *
 * 2026-09-20（工具链审计修复批，本文件内的落点）：
 * - **M3 畸形成员守卫**：`rules[i]=null`、`phases[i].rules={}`、`phases[i]=null`、
 *   `when[i]=null`、opening 各节成员非对象……此前一律抛未捕获 TypeError（`?.` 只挡
 *   null/undefined）。现全部走 `isPlainObject` 守卫报 issue——校验器契约 = 任何 JSON
 *   输入只产生 issues、不抛异常（对账用例 validate-robustness.test.ts）；
 * - **M4 类型腿**：`then.kills` 必须 boolean（运行时只在 `=== true` 时过滤）、
 *   `then.target` 必须 number/string（matchTarget 对其它类型恒 false = 死规则）、
 *   `then.damage_min` 必须有限数（JSON `1e999` → Infinity 会让过滤恒不满足）；
 * - **H11 布尔字段字面量**：布尔语义 when 字段（`*.alive`/`plan.flag.*`/`*.hasStatus.*` …，
 *   形状镜像表见 BOOLEAN_FIELD_PATTERNS）的 `value` 写成字符串 `"true"`/`"false"` 时
 *   报 issue（运行时 compare 只做 boolean↔number 同化，没有 boolean↔string 同化）；
 * - **F10**：非字符串 phaseId（如 `5`）此前逃过 charset 腿（PHASE_ID_RE 只在 string 时跑）；
 * - **F11**：mulligan `keep/toss.cardTag` 与 selectCard `choose.cardTag` 补**同一实体 tag
 *   词表**校核（与 then.card_tag 对称；运行时三者的比较域同源）；`intents[i].rules`
 *   缺失（schema 必填）与 `intent.label` 非字符串各补一条 issue；
 * - **F14**：重复 intent id 时指代标签追加数组下标（`"a" (intents[1])`），不再输出
 *   `intent "a" is shadowed by intent "a"` 这类零信息文案（id 唯一时文案逐字节不变）；
 * - **H12 planId 口径**：`computePlanId` 把 `sampling` 移出内容寻址（生成侧元数据不是
 *   行为内容——否则 reflect 每轮重写 sampling 会让 plan:gate 的零修订判据永不成立），
 *   `stableStringify` 与 JSON 语义对齐（对象 undefined 键跳过、数组 undefined → null）。
 *   注意：含 `sampling` 的**新**产物 planId 与旧口径不同（口径变更，非回归）。
 *
 * 2026-10-09（L1-6 调和可达性字段批，`--sequence-fields off` 整批拒收）：新增两个
 * **前瞻**字段的槽位腿（形状白名单在 fields.ts 的 SEQUENCE 组）——
 * `self.canAfford.<skill_def_id>.withinTunings.<K>`（技能 defId 存在性 + 归属：角色技能
 * 必须在我方牌表，牌技能降级为劝告性 warning）与 K 的整数域（`…withinTunings.<K>`，
 * 0..MAX_TUNING_REACH_K，**含 0** ⇔ "不调和，只判当前骰面"）。两者都是"恒假死条件"的
 * 静态拦截（运行时未知技能 ⇒ undefined ⇒ whole when false）。
 */

import { createHash } from "node:crypto"
import { Reaction, VERSIONS, type GameData } from "@gi-tcg/core"
import type { GamePlanV1, DecisionRuleV1, MulliganRuleV1, RerollBucketV4, SimpleWhenConditionV1, WhenConditionV1, PlanBudgetEntryV1 } from "./game-plan-v1.js"
import { isAnyOfWhenCondition, simpleWhenConditions, SCORE_FEATURE_NAMES } from "./game-plan-v1.js"
import type { AnyGamePlanV1V2, GamePlanV2, IntentKindV2, IntentPhaseClassV4, PlanIntentV2, IntentEdgeV2 } from "./game-plan-v2.js"
import { planChancePathOf, validateChanceNode, type ChanceNodeV1 } from "./chance-node.js"
import { isTautologicalWhen } from "./game-plan-v2.js"
import {
  isKnownPlanField,
  isSequencePlanField,
  // H11 布尔字段形状表与字段静态类型：2026-11 起**单一来源在 fields.ts**（公开只读接口），
  // 本文件与 `expression/` 组件共同调用；提炼只移动声明，旧 issue 文本与行为不变。
  isBooleanPlanField,
  strictFieldType,
  // 调和可达性字段的**同一编译实例**（求值 / 旧校验槽位腿 / 布尔形状表共用；不复制同形正则）
  CAN_AFFORD_FIELD_RE,
  PLAN_FLAG_NAME_RE,
  ELEMENT_NAMES,
  MAX_TUNING_REACH_K,
} from "./fields.js"
import { ACTION_CARD_ENTITY_TYPES, classifyCardRef, buildSkillOwnerIndex, type CardVocabulary } from "./action-ref-provenance.js"
import {
  ALLOWED_LOCAL_SEARCH_ACTION_KINDS,
  ALLOWED_LOCAL_SEARCH_KEYS,
  ALLOWED_LOCAL_SEARCH_PRUNING_KEYS,
  ALLOWED_LOCAL_SEARCH_TRIGGERS,
  ALLOWED_LOCAL_SEARCH_WEIGHT_KEYS,
  MAX_LOCAL_SEARCH_BEAM_WIDTH,
  MAX_LOCAL_SEARCH_DEPTH,
  MAX_LOCAL_SEARCH_FAST_CHAIN,
  MAX_LOCAL_SEARCH_NODES,
  MAX_LOCAL_SEARCH_PER_GAME,
  MAX_LOCAL_SEARCH_WEIGHT_ABS,
} from "./local-search.js"
import { INSERT_BEFORE_RE } from "./rule-chain.js"

export { INSERT_BEFORE_RE }

export interface PlanValidationIssue {
  /** JSON 路径，如 "rules[2].when[0].field" */
  path: string
  message: string
  /** true = author CLI 可尝试自动修复（如 priority 重排）；false = 需 LLM 重写 */
  repairable: boolean
}

export interface PlanValidationResult {
  ok: boolean
  issues: PlanValidationIssue[]
  /**
   * 劝告性警告（不影响 ok）：如 opp.hand.hasCardP 引用了对手牌表外的卡
   * （运行时恒 undefined 的疑似死规则）或起草时对手牌表未知无法校验。
   */
  warnings: PlanValidationIssue[]
}

export interface PlanValidationContext {
  /** 己方牌表（分享码解码后） */
  deck: { characters: number[]; cards: number[] }
  /** 对手牌表（context.opponent.kind === "known_deck" 或 mirror 时提供） */
  opponentDeck?: { characters: number[]; cards: number[] }
  /**
   * 版本存在性校验（V1 版本钉扎）：提供该计划版本的数据后，牌表角色/卡牌
   * defId 必须在该版本数据中存在（如 .since("v6.5.0") 的卡在 v6.3.0 不存在）。
   * 规则引用的 defId 均要求在牌表内，牌表层校验后传递覆盖。
   */
  data?: GameData
  /**
   * **卡来源判定的版本卡表**（与 `data` 解耦：给这一项**不**启用 `data` 的其它 checks）。
   *
   * 用途单一：`then.card_def_id` / 意图局部规则的 `card_def_id` 不在本副牌时，判断它是
   * ① 版本表里确有的行动牌（可打出，可能由本副牌某张牌/技能生成 ⇒ **接受 + 标注未验证**）
   * 还是 ② 表内查无 / 根本不是行动牌（⇒ 维持拒绝）。判据见 `action-ref-provenance.ts`。
   *
   * **缺省 ⇒ 保持旧行为**（不在本副牌即拒绝/删除）：没有词表就不猜，也不会把不存在的
   * id 当通过。author 路径总会给（`--game-version` 缺省时用随包 latest 并标注版本不明）。
   */
  cardVocabulary?: CardVocabulary
}

/**
 * 校验选项（F5 序列设施 A/B）。
 *
 * `sequenceFields`（缺省 true）：
 * - true = 处理臂：F1/F2/F3 新字段（plan.flag/turnFlag/动作史/实体字段）、
 *   DecisionRuleV1 的 `sets`/`setsTurn` 键、`anyOf` 析取形状全部放行；
 * - false = 控制臂：上述三批**全部按未知字段/未知键报错**（与现有非法字段同一条
 *   issue 通道与措辞：`unknown field: plan.flag.x` / `unknown key: sets` /
 *   `unknown key: anyOf`），因此旧计划与新树分别只在其对应臂里过闸。
 *
 * 调用口径（F5）：author / reflect / plan:validate 由 CLI `--sequence-fields on|off`
 * 接线；batch-runner / portfolio 装载不传该选项 → 恒默认 true（旧产物与新树都能批跑，
 * 否则对照实验跑不起来）。
 *
 * `optionSequences`（方案 B P1，2026-09-30 intent option sequences；缺省 true）：
 * - true = 处理臂：`intents[].script`（宏动作序列，校验 #13–#19 / #20a）放行；
 * - false = 控制臂：`script` **按未知键拒收**（`unknown key: script (option sequences
 *   are off)`）——与 `sequenceFields: false` 拒收 `sets` / `anyOf` **同一条 issue 通道、
 *   同一措辞风格（§3.5 #21）；
 * - 与 CLI 旗标 `--option-sequences on|off`（缺省 **off**）的分工：旗标缺省 off =
 *   今日形态逐字节不变（新表达面需要自己的 A/B 证据，§6.2 的非对称性说明）；而**本选项
 *   缺省 true** ⇒ `plan:batch` 的装载校验不接该旗标，含脚本的新树与既有旧产物都批得动
 *   （对照实验前提，§3.4）。
 */
export interface PlanValidationOptions {
  /** Opt-in raw JSON contract for the V1 reflection gate (never normalize before checking). */
  strictRaw?: boolean
  sequenceFields?: boolean
  optionSequences?: boolean
  /**
   * B7-a：`plan.chance` 的牌表可见性（`draw` 事件求值前置）。
   * 缺省 `undefined` ⇒ 含 `draw` 的随机段被判为不可求值（契约：未知牌表不得默认均匀）。
   */
  chanceDeckKnown?: boolean
  /**
   * 起草 V2（`--strategy-form v2`）的版本硬契约：`intents` 是 GamePlanV2 专有键。
   *
   * 打开时，`version === "GamePlanV1"` 却携带 `intents` 键的计划报 **hard issue**——
   * 本文件下方的判别键只有 `version`，这种形态会让整段意图网被**静默忽略**
   * （执行退化为 V1，产物却带着 mesh，看起来像 V2）。起草 V2 时它必须失败并回注重试。
   *
   * **有因退化仍然允许**：骨架零候选时作者可以选择写 V1（`mesh-skeleton-section.ts` 的
   * zero-state 行）——判据是 `version`，**不带** `intents` 键的 V1 计划在 true 下照常
   * 通过。缺省 `undefined` = 不检查（reflect / candidates / 归档装载的旧语义逐字节不变）。
   */
  intentsRequireV2?: boolean
  /**
   * 启用 GamePlanV2 意图/局部规则硬护栏（G1–G3 阻断、`repairable: true`，G4 劝告警告）。
   * 缺省 `undefined` / `false` = 不检查（`batch-runner.ts`、历史归档与 V1 路径逐字节不变）。
   */
  strictV2IntentGuards?: boolean
}

/** F1 flag 使用账：置位域 + 引用点（referenced-never-set 警告用） */
interface PlanFlagUsage {
  setGame: Set<string>
  setTurn: Set<string>
  refs: Array<{ name: string; scope: "game" | "turn"; path: string }>
}

function emptyFlagUsage(): PlanFlagUsage {
  return { setGame: new Set(), setTurn: new Set(), refs: [] }
}

/** 记一条 flag 引用（字段或 `$` 动态引用）；非 flag 字段静默忽略 */
function noteFlagRef(field: string, path: string, usage: PlanFlagUsage | undefined): void {
  if (!usage) return
  const m = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/.exec(field)
  if (m) usage.refs.push({ name: m[2], scope: m[1] === "flag" ? "game" : "turn", path })
}

/**
 * 版本词表快照（F7/F8 的存在性与闭词表真值源；另一条真值源是牌表）。全部取自
 * `ctx.data`（`GameData` 定义表），**不猜**：
 * - `entities`：实体 defId → 定义。状态 / 装备 / 召唤物 / 支援 / 战斗状态同在这一张表
 *   （运行时 `gameData.entities` 是唯一取数路径，见 fields.ts 的 entityHasTag 与
 *   resolveSequenceField）——`*.hasStatus.<id>`、`(summons|supports|combatStatus).has.<id>`、
 *   `(summons|supports).<id>.var.<name>`、角色附着 / 战斗状态变量的存在性与区归属判据；
 * - `attachmentIds`：手牌附着 defId 词表（@gi-tcg/data commons 的 201/202/204/206/207/208，
 *   与 fields.ts 白名单注释同源）——`hand.attached.*` / `hand.<cardDefId>.attached.*` /
 *   `hand.countAttached.*` 的判据；
 * - `entityTags`：**小写**实体 tag 全集——`hand.countWithTag.<tag>` / `*.equipped.<tag>` /
 *   `then.card_tag` / `then.require_tag` 的闭词表。运行时比较域 = `String(t).toLowerCase()`
 *   （fields.ts 的 entityHasTag + action-match.ts 的 playCard tag 过滤，二者同源）。
 *
 * 角色 tag（element / nation / 武器 tag 的**角色**侧）刻意**不**进 `entityTags`：
 * `hand.countWithTag` 与 `.equipped.<tag>` 的求值都只读**实体定义**的 tags，角色 tag
 * 永不参与匹配，塞进词表只会掩盖死条件。
 */
interface PlanVocab {
  /** issue 文案里的版本标签（`context.gameVersion` 或 "(version data)"） */
  label: string
  entities: GameData["entities"]
  /**
   * 角色定义表（`data.characters`；`definitionId` → 定义）。CG-L1-02 的武器类型腿读
   * 目标角色的 tag（`WEAPON_TAGS`），与 `entities` 分开取数：角色的 kind / tag 真值源
   * 只有这一张表（`entities` 不含角色定义）。
   */
  characters: GameData["characters"]
  attachmentIds: ReadonlySet<number>
  entityTags: ReadonlySet<string>
  /**
   * L1-6：技能 defId → 归属（`self.canAfford.<skill_def_id>.withinTunings.<K>` 的存在性判据）。
   *
   * **只收有 `initiativeSkillConfig` 的技能** = 能作为 useSkill / playCard 动作执行的那些
   * （被动 / 子技能没有费用配置，不是合法动作 ⇒ 引用它们的闸恒假，与"defId 不存在"同判）。
   * `character` 的 `ownerDefId` = 归属角色 defId（必须在我方牌表里，否则该技能走不到）；
   * `card` 的 `ownerDefId` = 携带该 playCard 技能的实体 defId（牌表外的仍可能是引擎造牌
   * ⇒ 降级为劝告性 warning，与 `hand.hasCard` 的造牌逃生口同口径）。
   */
  skillOwner: ReadonlyMap<number, { kind: "character" | "card"; ownerDefId: number }>
}

/** 由 `ctx.data` 构建词表快照（调用方按版本 memoize GameData，故此处不缓存） */
function buildPlanVocab(data: GameData, label: string): PlanVocab {
  const entityTags = new Set<string>()
  for (const def of data.entities.values()) {
    for (const tag of def.tags) entityTags.add(String(tag).toLowerCase())
  }
  return {
    label,
    entities: data.entities,
    characters: data.characters,
    attachmentIds: new Set(data.attachments.keys()),
    entityTags,
    skillOwner: buildSkillOwnerIndexForVocab(data),
  }
}

/**
 * L1-6：技能 defId → 归属索引（`characters` 先到先得，角色技能优先于实体携带的同 id 技能）。
 * 与 `fields.ts` 的求值索引**同一判据**（只收 `initiativeSkillConfig` + 整数 id；数据侧
 * `100.01` 一类内部嵌套技能 id 无法被字段语法引用），但只保留归属——校验期不需要费用，
 * 只需要"这个 defId 是不是一个真的技能、属不属于我们"。
 * **never-throw**：任何畸形定义一律跳过（宁漏不误判）。
 */
/**
 * L1-6：技能 defId → 归属索引（`characters` 先到先得，角色技能优先于实体携带的同 id 技能）。
 *
 * 判据的**单一实现**在 `action-ref-provenance.ts`（route_compare 的归属判定与后台技能
 * 判据共用同一份）：只收 `initiativeSkillConfig` + 整数 id，never-throw。这里只做转发，
 * 避免两处口径分叉。
 */
function buildSkillOwnerIndexForVocab(data: GameData): ReadonlyMap<number, { kind: "character" | "card"; ownerDefId: number }> {
  return buildSkillOwnerIndex(data) as unknown as ReadonlyMap<number, { kind: "character" | "card"; ownerDefId: number }>
}

/** when 条件中角色引用的归属上下文（语义校验用） */
interface WhenCharContext {
  strictRaw?: boolean
  unknownOpponent?: boolean
  selfChars: Set<number>
  /** null = 对手牌表未知，跳过对手侧引用检查 */
  oppChars: Set<number> | null
  /** 己方牌表行动牌集合（F7：hand.hasCard / hand.countCard / hand.<cardDefId>.attached / cardPlayedThisTurn 判据） */
  selfCards: Set<number>
  /** 对手牌表行动牌集合（hasCardP 语义校验用）；null = 未知，给警告 */
  oppCards: Set<number> | null
  /**
   * 版本词表快照（F7/F8）；null = 调用方未提供 `ctx.data`，依赖它的检查**整批跳过**
   * （宁漏不误判：没有权威词表就不猜，见 validateWhenRefExistence 头注）。
   */
  vocab: PlanVocab | null
  /**
   * 卡来源判定用的版本卡表（`ctx.cardVocabulary`；与 `vocab` 解耦——它不需要 `ctx.data`）。
   * `undefined` = 未提供 ⇒ `then.card_def_id` 维持旧判据（不在本副牌即死规则）。
   */
  cardVocabulary: CardVocabulary | undefined
}

const ACTION_CASES = new Set(["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"])
const SKILL_TYPES = new Set(["normal_attack", "elemental_skill", "burst"])
const OPS = new Set(["<=", ">=", "==", "!=", "<", ">"])
const FALLBACK_POLICIES = new Set(["baseline", "conservative", "declare_end"])
const KEEP_ELEMENTS = new Set([...ELEMENT_NAMES, "omni"])
/**
 * 2026-09-29：`then.discard`（调和弃牌规格，仅 elementalTuning）的**闭子键集**。
 * 未知子键拒收（与其他闭集词表同纪律：拼错的键名会静默失效 = 规则行为与作者的
 * 意图不一致，而这正是"负收益调和"的温床）。
 */
const TUNING_DISCARD_KEYS = new Set(["allow_def_ids", "allow_tags", "forbid_def_ids", "forbid_tags", "duplicates_only", "prefer"])

/**
 * L1-3/L1-5 K1b：`then.scoreWeights` 的**闭子键集**（与 `TUNING_DISCARD_KEYS` 同纪律：
 * 未知子键 = 静默失效的声明，必须拒收）。特征名闭词表单一来源 = game-plan-v1.ts 的
 * `SCORE_FEATURE_NAMES`；这里再定义一层"shorthand 键"的集合。
 */
const SCORE_WEIGHTS_KEYS = new Set(["damage", "cost", "clamp", "killBonus", "feature"])
/** `values` 条目的闭子键集 */
const PLAN_VALUE_KEYS = new Set(["value", "perDie"])
/**
 * L1-9：顶层 `budget` 段的闭子键集（与 `values` / `TUNING_DISCARD_KEYS` 同纪律：
 * 拼错的键名会静默失效 ⇒ 拒收）。`perTurn` 是**唯一**合法子键。
 */
const PLAN_BUDGET_KEYS = new Set(["perTurn"])
/** L1-9：`budget.perTurn[]` 条目的闭子键集（`when` 条件 + `diceMax` 上限） */
const PLAN_BUDGET_ENTRY_KEYS = new Set(["when", "diceMax"])
/**
 * P1-4：可选 `roles` 段的闭子键集（与 `values` / `budget` 同纪律：拼错的键名会静默失效
 * ⇒ 拒收）。每个子键的判据见 `validateRoles`。
 */
const PLAN_ROLES_KEYS = new Set(["opening", "carry", "equipment", "switchTriggers", "skillChain"])
const PLAN_ROLE_EQUIPMENT_KEYS = new Set(["cardDefId", "target"])
const PLAN_ROLE_SWITCH_KEYS = new Set(["to", "when", "reason"])
const PLAN_ROLE_SKILL_KEYS = new Set(["round", "characterDefId", "skillDefId", "skillType", "reason"])
/**
 * `values` 键语法：`defId:<正整数>` | `tag:<非空 tag token>`。
 * tag token 域与 `hand.countWithTag.<tag>` / `card_tag` 同形（小写字母/数字/下划线）。
 */
const PLAN_VALUE_KEY_RE = /^(defId:([1-9]\d*)|tag:([a-z_][a-z0-9_]*))$/

// ── F7：when 侧引用槽位的形态（形状白名单在 fields.ts；这里只取判据用的捕获组）────
//
// fields.ts 只判**形状**合法，槽位**内容**是否存在/在词表内由本文件判：闭集形状里的
// defId 槽位、tag 槽位与实体变量名槽位写错即"恒假死条件"。这些正则与
// fields.ts 的白名单（FIELD_PATTERNS / SEQUENCE_FIELD_PATTERNS）逐形态对应，
// 只匹配合法形态（非法形态已被 `unknown field` 拒收，不会走到这里）。
const HAND_HAS_CARD_RE = /^hand\.hasCard\.(\d+)$/
const HAND_COUNT_CARD_RE = /^hand\.countCard\.(\d+)$/
const HAND_COUNT_WITH_TAG_RE = /^hand\.countWithTag\.([a-z_]+)$/
const HAND_ATTACHED_RE = /^hand\.attached\.(\d+)$/
const HAND_CARD_ATTACHED_RE = /^hand\.(\d+)\.attached\.(\d+)$/
const HAND_COUNT_ATTACHED_RE = /^hand\.countAttached\.(\d+)$/
const CARD_PLAYED_THIS_TURN_RE = /^self\.cardPlayedThisTurn\.(\d+)$/
/** L1-10（F6）：整局计数的牌 defId 槽位（与上个常量同族——牌 defId 的存在性判据同源） */
const CARD_PLAYED_THIS_GAME_RE = /^self\.cardPlayedThisGame\.(\d+)$/
/** L1-10（F6）：对手可见打出/弃置的牌 defId 槽位（劝告性 warning，判据同 `opp.hand.hasCardP`） */
const OPP_CARD_PLAYED_THIS_GAME_RE = /^opp\.cardPlayedThisGame\.(\d+)$/
const HAS_STATUS_RE = /^(self|opponent)\.(active|characters\.\d+)\.hasStatus\.(\d+)$/
const AREA_HAS_RE = /^(self|opponent)\.(summons|supports)\.has\.(\d+)$/
const COMBAT_STATUS_HAS_RE = /^(self|opponent)\.combatStatus\.has\.(\d+)$/
const EQUIPPED_TAG_RE = /^(self|opponent)\.(active|characters\.\d+)\.equipped\.([a-z_]+)$/
/** `…var.<name>`：变量名 charset 与 fields.ts 的 ENTITY_VAR_NAME_SRC 同域 */
const ENTITY_VAR_RE = /^(self|opponent)\.(summons|supports)\.(\d+)\.var\.([A-Za-z_][A-Za-z0-9_]{0,63})$/
const STATUS_VAR_RE = /^(self|opponent)\.(active|characters\.\d+)\.status\.(\d+)\.var\.([A-Za-z_][A-Za-z0-9_]{0,63})$/
const COMBAT_STATUS_VAR_RE = /^(self|opponent)\.combatStatus\.(\d+)\.var\.([A-Za-z_][A-Za-z0-9_]{0,63})$/

/**
 * L1-6：调和可达性字段的两个形态（**与 fields.ts 的白名单逐形态对应**，只取槽位捕获组）。
 * `fields.ts` 判形状，本文件判**槽位内容**：
 * - `self.canAfford.<skill defId>.withinTunings.<K>`：skill defId 存在性 + 归属（词表腿）；
 * - `dice.canReach.<element>Omni.withinTunings.<K>`：K 域腿（元素已由白名单闭集限死）。
 * 两者的 K 都走 {@link validateTuningReachDomain}（**词表无关**，无版本数据时同样判）。
 */
const DICE_CAN_REACH_RE = /^dice\.canReach\.(cryo|hydro|pyro|electro|anemo|geo|dendro)Omni\.withinTunings\.(\d+)$/

/**
 * 方向五：`cand.exists.*` 槽位校核（形状由 fields.ts 的 CAND_EXISTS_PATTERNS 限死；
 * 这里只取定义 id 做存在性校验）。无 `gameData`（vocab === null）时整批跳过。
 */
const CAND_EXISTS_SKILL_RE = /^cand\.exists\.skill\.(\d+)(?:\.(?:kills|killsActive))?$/
const CAND_EXISTS_CARD_RE = /^cand\.exists\.card\.(\d+)$/
const CAND_EXISTS_SWITCH_RE = /^cand\.exists\.switch\.(\d+)$/

/**
 * L1-6：`…withinTunings.<K>` 的 K 槽位域校核（0..{@link MAX_TUNING_REACH_K}，正整数形态）。
 *
 * K = 允许消耗的调和次数上限，**含 0**（0 = 不调和，只判当前骰面能否精确支付；这是
 * "现在可付否"的精确写法，比 `dice.<el>+omni >= n` 更严——它表达同色费构成）。
 * 域判据与 fields.ts 的 `MAX_TUNING_REACH_K` **单一来源**（同一常量，不各写一遍）。
 * 本腿**不需要词表 / charCtx**（形态已由白名单保证），无版本数据时同样生效。
 */
function validateTuningReachDomain(field: string, path: string, issues: PlanValidationIssue[]): void {
  const m = CAN_AFFORD_FIELD_RE.exec(field) ?? DICE_CAN_REACH_RE.exec(field)
  if (!m) return
  const k = Number(m[2])
  if (!Number.isInteger(k) || k < 0 || k > MAX_TUNING_REACH_K) {
    issues.push(fail(path,
      `K must be an integer in 0..${MAX_TUNING_REACH_K} (got "${m[2]}"); K is the number of elemental tunings you are willing to spend (0 = judge the current dice only, no tuning)`))
  }
}

/**
 * then.prefer_reaction 闭词表（F8）：core `Reaction` 枚举键名（typings `ReactionType`，
 * 域与 core `base/reaction.ts` 的 `REACTION_RELATIVES` 键一致）转 snake_case。与执行侧
 * action-match.ts 的 `REACTION_NAMES`（preview 的 reactionType 数值 → 短名，判据唯一
 * 消费点）逐名对齐；core 另有预留的 `lunar_crystallize_hydro`（枚举有、REACTION_RELATIVES
 * 与 preview 通道都没有），本表一并**接受**——预留位不该被校验器拒掉（与
 * EVIDENCE_SOURCES 同精神，宁漏不误判）。
 *
 * 2026-09-19 P3：**导出**（此前为模块私有）供 `cli/author-anchor-check.ts` 的锚点
 * `reactionPrereq` 受控化复用——锚点与计划树 `then.prefer_reaction` 必须是**同一张
 * 词表**，否则「锚点说 melt、规则写 mlet」这类不一致会分散在两个私有集合里无人对账。
 */
export const PREFER_REACTION_NAMES: ReadonlySet<string> = new Set(
  Object.keys(Reaction).map((name) => reactionNameToken(name)),
)

/**
 * core `Reaction` 枚举名 → 计划词表的 **snake_case 短名**（`SwirlCryo` → `swirl_cryo`）。
 *
 * 单一来源：`PREFER_REACTION_NAMES` 与消费侧（如 `script-skeleton.ts` 把 comboLines /
 * 反应表的 PascalCase 名转成 `prefer_reaction` 词表项）都用本函数，避免两处各写一遍
 * camel→snake 的映射（`mesh-skeleton.ts` 的 REACTION_TABLE 用的是 PascalCase）。
 */
export function reactionNameToken(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
}

/** phaseId 只允许此字符集：不得含 ':'（ruleRef "phase:<id>:<priority>" 的分隔符） */
const PHASE_ID_RE = /^[A-Za-z0-9_-]+$/
/** intent id charset（规则 #1）：同 PHASE_ID_RE 精神——禁 ':' 是为了 ruleRef 可解析（intent:<id>:…） */
const INTENT_ID_RE = PHASE_ID_RE
/** 规则 #8：intent.kind 闭词表（v2.0 无执行效果，仅标注） */
const INTENT_KINDS = new Set<IntentKindV2>(["setup", "pivot", "convert", "burst", "survive", "exit"])
/**
 * 规则 #12（P3 增量）：`intent.evidence.source` 闭词表——后两值是 schema 预留
 * （D-8 明确 v2.0 不实现其产出通道），但作为**合法值**接受，避免预留位被校验器拒掉。
 */
type EvidenceSource = "author" | "skeleton" | "self_play_cluster" | "combat_window"
const EVIDENCE_SOURCES = new Set<EvidenceSource>(["author", "skeleton", "self_play_cluster", "combat_window"])
/**
 * V4 表达力扩展的闭词表（增量可选键；省略 ⇒ 旧计划零影响）：
 * `intent.phaseClass` 的取值域，与 `game-plan-v2.ts` 的 `IntentPhaseClassV4` 逐值对应
 * （类型与校验器两处，值集改动须同步）。
 */
const INTENT_PHASE_CLASSES = new Set<IntentPhaseClassV4>(["opening", "convert", "close"])
/** 元素桶允许的元素名：**不含 omni**（万能骰由 `RerollRuleV1.keepOmni` 管，不是元素桶） */
const BUCKET_ELEMENT_NAMES = new Set<string>(ELEMENT_NAMES)

// ── 方案 B P1：意图脚本（`intent.script`）的封闭集（§3.5 #13–#20a）────────────
//
// 键面与措辞的**唯一来源**（validateIntents 的逐字段腿与 intentStructuralIssues 的
// 结构腿共用，避免两条腿口径漂移）。
//
// P1 收窄（§9 P1 / §8.5#9）：
// - `after_exhausted` **不存在**（耗尽固定 = 交回该意图的局部规则链）⇒ 写它就是未知键；
// - `on_step_miss` / `on_checkpoint_fail` **只接受 `abort`**（其余三值 = hard error
//   `unknown value`；类型面 ScriptPolicyV2 已预留全值域，P2 开闸时只改这两张集合）。
/** `script` 的封闭键面（P2：`after_exhausted` 已放开，§9 P2） */
const SCRIPT_KEYS = new Set(["steps", "after_exhausted"])
/** 单个脚本步的封闭键面（步**没有** priority：数组序即执行序，§3.3 破例声明） */
const SCRIPT_STEP_KEYS = new Set(["id", "checkpoint", "then", "reason", "on_step_miss", "on_checkpoint_fail"])
/**
 * `on_step_miss` 的封闭值域（P2 全开，§3.3）：两个集合**刻意不对称**——
 * `next-step` 是"then 零命中 ⇒ 跳下一步"，对 checkpoint 无意义；
 * `skip-step` 是"checkpoint 假 ⇒ 跳下一步"，对 then 零命中无意义。
 */
const SCRIPT_ON_STEP_MISS = new Set(["abort", "next-step", "fallback-to-rules"])
/** `on_checkpoint_fail` 的封闭值域（P2 全开，§3.3） */
const SCRIPT_ON_CHECKPOINT_FAIL = new Set(["abort", "skip-step", "fallback-to-rules"])
/** `after_exhausted` 的封闭值域（P2，§3.3）：缺省 = fallback-to-rules（= P1 行为） */
const SCRIPT_AFTER_EXHAUSTED = new Set(["fallback-to-rules", "restart"])
/** `SCRIPT_ON_*` 的展示序（issue 文案里的 allowed 列表，逐字稳定） */
const SCRIPT_ON_STEP_MISS_ALLOWED = "abort / next-step / fallback-to-rules"
const SCRIPT_ON_CHECKPOINT_FAIL_ALLOWED = "abort / skip-step / fallback-to-rules"
/** 步数闸（§8.2 评审修订定案）：> WARN 非阻断 warning（提示拆意图）、> MAX hard error */
const SCRIPT_STEPS_WARN = 4
const SCRIPT_STEPS_MAX = 8

function fail(path: string, message: string, repairable = false): PlanValidationIssue {
  return { path, message, repairable }
}

/**
 * 「普通对象」判据（M3，2026-09-20）：`null` / 数组 / 标量都不是。
 * 全部成员访问守卫走这里——校验器的契约是**任何 JSON 输入只产生 issues、不抛异常**
 * （此前 `rules:{}`、`rules[i]=null`、`when[i]=null`、`phases[i]=null` 会抛未捕获
 * TypeError，见 validate-robustness.test.ts）。
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** 对象成员的类型标签（issue 文案用；数组单独标出，便于区分 `{}` 与 `[]`） */
function typeLabelOf(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

/**
 * 布尔语义 when 字段的**形状镜像表**（H11，2026-09-20）：**已提炼到 `fields.ts`**
 * （`BOOLEAN_FIELD_PATTERNS` / `isBooleanPlanField` / `strictFieldType`，2026-11），
 * 本文件与 `expression/` 组件共用同一份声明，避免第三份字段类型表。同步纪律见
 * fields.ts 的同名注记。
 */

function checkKeys(raw: unknown, path: string, keys: readonly string[], issues: PlanValidationIssue[]): void {
  if (!isPlainObject(raw)) return
  for (const key of Object.keys(raw)) {
    if (!keys.includes(key)) issues.push(fail(path ? `${path}.${key}` : key, `unknown key: ${key}`))
  }
}

/** 布尔字段的字符串字面量（`"true"` / `"false"`，大小写与首尾空白不敏感）→ 规范化值；其余 null */
function booleanLiteralOf(raw: unknown): "true" | "false" | null {
  if (typeof raw !== "string") return null
  const t = raw.trim().toLowerCase()
  return t === "true" || t === "false" ? t : null
}

/** 手牌附着 defId 不存在的统一文案（三个 `hand.*attached.*` 形态共用） */
function unknownAttachmentMessage(field: string, id: number, label: string): string {
  return `attachment ${id} is not defined in ${label} (the in-hand attachment vocabulary is @gi-tcg/data commons' shared attachment set — 201/202/204/206/207/208; ${field} can never be true)`
}

/** tag token 写法指引（then.card_tag / mulligan.cardTag / selectCard.cardTag 共用口径） */
const TAG_TOKEN_GUIDANCE = "write the exact lowercase tag token from the deck detail, e.g. food / weapon / artifact / ally / place / item"

/**
 * tag 槽位不在实体 tag 词表内的统一文案（F11，2026-09-20）：mulligan `keep/toss.cardTag`
 * 与 selectCard `choose.cardTag` 此前**完全不校核**（与 then.card_tag 不对称），而三者
 * 的运行时比较域同源（gameData.entities 的 tags，小写比较域）⇒ 拼错的 tag 静默不命中。
 */
function unknownTagMessage(key: string, tag: string, vocab: PlanVocab, tail: string): string {
  return `unknown ${key} "${tag}": no entity definition in ${vocab.label} carries that tag, so ${tail} (${TAG_TOKEN_GUIDANCE})`
}

/** 牌 defId 是否可归属该计划：己方牌表 ∪ 对手牌表（已知时）∪ 版本数据定义 */
function isKnownCardDefId(id: number, ctx: WhenCharContext): boolean {
  if (ctx.selfCards.has(id)) return true
  // 对手牌表已知时一并认（偷牌 / 引擎生成牌的罕见通道）：宁可漏报也不误判；
  // 牌表未知（unknown_deck 臂）时 oppCards 为 null，不因"查不到"判死。
  if (ctx.oppCards?.has(id) ?? false) return true
  return ctx.vocab !== null && (ctx.vocab.entities.has(id) || ctx.vocab.attachmentIds.has(id))
}

/**
 * 牌 defId 槽位（`hand.hasCard.<id>` / `hand.countCard.<id>` / `hand.<cardDefId>.attached.*` /
 * `self.cardPlayedThisTurn.<id>`）的存在性判定。两档判据（宁漏不误判）：
 * - **有版本数据**：id 不在（己方牌表 ∪ 对手牌表 ∪ 版本定义）里 ⇒ issue —— 该 defId
 *   在整个游戏数据里都不存在，条件恒假（LLM 幻觉 id 的典型形态）；
 * - **无版本数据**：只剩牌表可查，而牌表外的牌仍可能被引擎效果放进手牌
 *   （@gi-tcg/data 的 adventure 支援 `createHandCard`、transfer/steal 一类）⇒
 *   不能断言死规则，只给劝告性 warning（不阻断；一旦计划声明 `context.gameVersion`，
 *   同一判据转为硬闸）。
 */
function checkCardDefRef(
  field: string,
  path: string,
  id: number,
  ctx: WhenCharContext,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[] | undefined,
): void {
  if (ctx.strictRaw && ctx.vocab && !ACTION_CARD_ENTITY_TYPES.has(ctx.vocab.entities.get(id)?.type ?? "")) {
    issues.push(fail(path, `${id} is not an action card in ${ctx.vocab.label}`))
    return
  }
  if (isKnownCardDefId(id, ctx)) return
  if (ctx.vocab === null) {
    warnings?.push(fail(path, `card ${id} is not in your deck — ${field} can only become true if an engine effect puts that card into your hand (suspected dead rule; add context.gameVersion to make the card-definition check authoritative)`))
    return
  }
  issues.push(fail(path, `card ${id} is not in your deck and not a card definition in ${ctx.vocab.label} (${field} can never be true — this rule can never match)`))
}

/**
 * F7：when 侧引用的**存在性 / 闭词表**校验（形状合法性由 fields.ts 的白名单负责）。
 * 三类槽位：
 * - **defId 槽位** → 牌表 / `gameData.entities` / `gameData.attachments`（附件见上）；
 * - **tag 槽位** → `gameData.entities` 的 tag 全集（小写比较域）；
 * - **实体变量名槽位** → `EntityDefinition.visibleVarName`：引擎每实体只暴露一个变量
 *   （定义里最后声明的那个 visible 变量，io.ts:524-527），名字不匹配 ⇒ 运行时
 *   `variableName !== name` ⇒ 恒 undefined ⇒ 整个 when 恒假（field-reference 第 ⑧ 条
 *   死规则来源），故按硬 issue 报。
 *
 * **跳过规则（宁漏不误判）**：`ctx.data` 缺省时 vocab = null，实体 defId / tag /
 * 变量名三类槽位一律不判（没有权威词表就不猜）；牌 defId 槽位此时降级为劝告性
 * warning（见 checkCardDefRef）。判据取数路径与既有 `characters.<defId>` 检查一致
 * （牌表 + 版本数据），issue 分类沿用既有约定：死条件不可机械修复 ⇒ repairable=false。
 */
function validateWhenRefExistence(
  field: string,
  p: string,
  ctx: WhenCharContext,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[] | undefined,
  path = `${p}.field`,
): void {
  const vocab = ctx.vocab
  let m: RegExpExecArray | null

  // ── 牌 defId 槽位（牌表判据；无 data 时降级 warning）──────────────────
  m = HAND_HAS_CARD_RE.exec(field) ?? HAND_COUNT_CARD_RE.exec(field)
  if (m) {
    checkCardDefRef(field, path, Number(m[1]), ctx, issues, warnings)
    return
  }
  m = CARD_PLAYED_THIS_TURN_RE.exec(field)
  if (m) {
    checkCardDefRef(field, path, Number(m[1]), ctx, issues, warnings)
    return
  }
  // L1-10（F6）：`self.cardPlayedThisGame.<defId>` 与 `cardPlayedThisTurn` 是同一种
  // 槽位（己方打出的牌 defId）⇒ 存在性判据逐字同源（牌表 ∪ 对手牌表 ∪ 版本定义）。
  m = CARD_PLAYED_THIS_GAME_RE.exec(field)
  if (m) {
    checkCardDefRef(field, path, Number(m[1]), ctx, issues, warnings)
    return
  }
  // L1-10（F6）：`opp.cardPlayedThisGame.<defId>` 的 defId 来自**对手**牌表（对手打出的牌），
  // 因此与 `opp.hand.hasCardP` 同口径：**劝告性 warning**（不拒）——对手牌表未知时不可判，
  // 已知时不在表内 ⇒ 该计数恒 0（形态上像死规则，但仍可能是引擎造牌的罕见通道）。
  m = OPP_CARD_PLAYED_THIS_GAME_RE.exec(field)
  if (m) {
    const defId = Number(m[1])
    if (ctx.oppCards === null) {
      warnings?.push(fail(path, `opp.cardPlayedThisGame.${defId}: the opponent deck is unknown at authoring time, so ownership cannot be checked; at runtime the count only moves when that exact card is publicly revealed, so a defId the actual opponent does not run keeps the condition always false`))
    } else if (!ctx.oppCards.has(defId)) {
      warnings?.push(fail(path, `card ${defId} not in opponent deck — opp.cardPlayedThisGame.${defId} stays 0 at runtime (condition always false), suspected dead rule`))
    }
    return
  }
  m = HAND_CARD_ATTACHED_RE.exec(field)
  if (m) {
    checkCardDefRef(field, path, Number(m[1]), ctx, issues, warnings)
    if (vocab !== null && !vocab.attachmentIds.has(Number(m[2]))) {
      issues.push(fail(path, unknownAttachmentMessage(field, Number(m[2]), vocab.label)))
    }
    return
  }

  // ── 技能 defId 槽位（L1-6 `self.canAfford.<skill_def_id>.withinTunings.<K>`）──────
  // 两条腿，都是"恒假死条件"（该闸永远求值成 undefined ⇒ whole when false）：
  // ① 该 defId 不是一个**有费用配置的技能**（不存在 / 是被动子技能）⇒ 硬 issue；
  // ② 角色技能但归属角色不在我方牌表 ⇒ 硬 issue（我们根本执行不了它）；
  //    牌技能但归属牌不在我方牌表 ⇒ **劝告性 warning**（引擎造牌仍可能让它进手牌，
  //    与 `hand.hasCard` 的造牌逃生口同口径）。
  m = CAN_AFFORD_FIELD_RE.exec(field)
  if (m) {
    const skillDefId = Number(m[1])
    const owner = vocab?.skillOwner.get(skillDefId)
    if (vocab !== null && owner === undefined) {
      issues.push(fail(path, `skill ${skillDefId} is not a playable skill definition in ${vocab.label} (${field} is always unknown, so the whole when is false — this rule can never match). Use the skill defId printed as "#<id>" on the deck-detail skill lines (a passive/sub-skill with no dice cost is not a legal action)`))
    } else if (owner !== undefined) {
      if (owner.kind === "character") {
        if (ctx.selfChars.size > 0 && !ctx.selfChars.has(owner.ownerDefId)) {
          issues.push(fail(path, `skill ${skillDefId} belongs to character ${owner.ownerDefId}, which is not in your deck (${field} is always unknown, so the whole when is false — this rule can never match)`))
        }
      } else if (ctx.selfCards.size > 0 && !ctx.selfCards.has(owner.ownerDefId)) {
        warnings?.push(fail(path, `skill ${skillDefId} belongs to card ${owner.ownerDefId}, which is not in your deck — ${field} can only become true if an engine effect puts that card into your hand (suspected dead rule)`))
      }
    }
    return
  }

  // ── 实体 defId 槽位（只有 gameData 词表可判：无 data 即跳过）──────────
  m = HAND_ATTACHED_RE.exec(field)
  if (m) {
  if (vocab !== null && !vocab.attachmentIds.has(Number(m[1]))) {
      issues.push(fail(path, unknownAttachmentMessage(field, Number(m[1]), vocab.label)))
    }
    return
  }
  m = HAND_COUNT_ATTACHED_RE.exec(field)
  if (m) {
    if (vocab !== null && !vocab.attachmentIds.has(Number(m[1]))) {
      issues.push(fail(path, unknownAttachmentMessage(field, Number(m[1]), vocab.label)))
    }
    return
  }
  m = HAS_STATUS_RE.exec(field)
  if (m) {
    // 只校存在性、**不校区归属**：character.entity 里既有 status 也有装备
    // （hasStatus 语义 = "该角色带着这个 definitionId 的附着实体"），按实体 type
    // 限死会误杀合法写法（如 hasStatus.<equipmentDefId>）。
    const id = Number(m[3])
    if (vocab !== null && !vocab.entities.has(id)) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    }
    return
  }
  m = STATUS_VAR_RE.exec(field)
  if (m) {
    // 与 hasStatus 一样只校实体存在性和可见变量名，不按 type 限死：
    // character.entity 同时容纳 status 与装备（如赌徒的耳环 312004.usage）。
    const id = Number(m[3])
    const name = m[4]
    const def = vocab?.entities.get(id)
    if (vocab !== null && !def) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    } else if (vocab !== null && def) {
      if (def.visibleVarName === null) {
        issues.push(fail(path, `entity ${id} exposes no visible variable in ${vocab.label} (the RPC view exposes at most one variable per entity; ${field} is always unknown, so the whole when is false)`))
      } else if (def.visibleVarName !== name) {
        issues.push(fail(path, `entity ${id} exposes the visible variable "${def.visibleVarName}" only, not "${name}" (the RPC view exposes exactly one variable per entity; ${field} is always unknown, so the whole when is false — never read a name mismatch as 0)`))
      }
    }
    return
  }
  m = AREA_HAS_RE.exec(field)
  if (m && vocab !== null) {
    const area = m[2] === "summons" ? "summon" : "support"
    const id = Number(m[3])
    const def = vocab.entities.get(id)
    if (!def) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    } else if (def.type !== area) {
      issues.push(fail(path, `entity ${id} is a ${def.type} in ${vocab.label}, so it can never sit in the ${area} area (${field} can never be true — this rule can never match)`))
    }
    return
  }
  m = COMBAT_STATUS_HAS_RE.exec(field)
  if (m && vocab !== null) {
    const id = Number(m[2])
    const def = vocab.entities.get(id)
    if (!def) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    } else if (def.type !== "combatStatus") {
      issues.push(fail(path, `entity ${id} is a ${def.type} in ${vocab.label}, so it can never sit in the combatStatus area (${field} can never be true — this rule can never match)`))
    }
    return
  }
  m = COMBAT_STATUS_VAR_RE.exec(field)
  if (m && vocab !== null) {
    const id = Number(m[2])
    const name = m[3]
    const def = vocab.entities.get(id)
    if (!def) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    } else if (def.type !== "combatStatus") {
      issues.push(fail(path, `entity ${id} is a ${def.type} in ${vocab.label}, so it can never sit in the combatStatus area (${field} can never be true — this rule can never match)`))
    } else if (def.visibleVarName === null) {
      issues.push(fail(path, `entity ${id} exposes no visible variable in ${vocab.label} (the RPC view exposes at most one variable per entity; ${field} is always unknown, so the whole when is false)`))
    } else if (def.visibleVarName !== name) {
      issues.push(fail(path, `entity ${id} exposes the visible variable "${def.visibleVarName}" only, not "${name}" (the RPC view exposes exactly one variable per entity; ${field} is always unknown, so the whole when is false — never read a name mismatch as 0)`))
    }
    return
  }
  m = ENTITY_VAR_RE.exec(field)
  if (m && vocab !== null) {
    const area = m[2] === "summons" ? "summon" : "support"
    const id = Number(m[3])
    const name = m[4]
    const def = vocab.entities.get(id)
    if (!def) {
      issues.push(fail(path, `entity ${id} is not defined in ${vocab.label} (${field} can never be true — this rule can never match)`))
    } else if (def.type !== area) {
      issues.push(fail(path, `entity ${id} is a ${def.type} in ${vocab.label}, so it can never sit in the ${area} area (${field} can never be true — this rule can never match)`))
    } else if (def.visibleVarName === null) {
      issues.push(fail(path, `entity ${id} exposes no visible variable in ${vocab.label} (the RPC view exposes at most one variable per entity; ${field} is always unknown, so the whole when is false)`))
    } else if (def.visibleVarName !== name) {
      issues.push(fail(path, `entity ${id} exposes the visible variable "${def.visibleVarName}" only, not "${name}" (the RPC view exposes exactly one variable per entity; ${field} is always unknown, so the whole when is false — never read a name mismatch as 0)`))
    }
    return
  }

  // ── tag 槽位（词表 = 版本数据的实体 tag 全集，小写比较域）──────────────
  m = HAND_COUNT_WITH_TAG_RE.exec(field)
  if (m) {
    if (vocab !== null && !vocab.entityTags.has(m[1])) {
      issues.push(fail(path, `unknown tag "${m[1]}": no entity definition in ${vocab.label} carries it, so ${field} is the constant 0 (a ">= 1" / "== true" gate can never become true)`))
    }
    return
  }
  m = EQUIPPED_TAG_RE.exec(field)
  if (m) {
    if (vocab !== null && !vocab.entityTags.has(m[3])) {
      issues.push(fail(path, `unknown tag "${m[3]}": no entity definition in ${vocab.label} carries it, so ${field} is always false (the tag vocabulary is the one hand.countWithTag uses)`))
    }
    return
  }

  // ── 方向五：cand.exists.* 的定义 id 存在性（防幻觉 id）────────────────
  m = CAND_EXISTS_SKILL_RE.exec(field)
  if (m) {
    const skillDefId = Number(m[1])
    if (vocab !== null && !vocab.skillOwner.has(skillDefId)) {
      issues.push(fail(path, `skill ${skillDefId} is not a playable skill definition in ${vocab.label} (${field} can never match a legal candidate — use a skill defId printed as "#<id>" on the deck-detail skill lines)`))
    }
    return
  }
  m = CAND_EXISTS_CARD_RE.exec(field)
  if (m) {
    const cardDefId = Number(m[1])
    if (vocab !== null && !vocab.entities.has(cardDefId)) {
      issues.push(fail(path, `card ${cardDefId} is not a card definition in ${vocab.label} (${field} can never be true — this rule can never match)`))
    }
    return
  }
  m = CAND_EXISTS_SWITCH_RE.exec(field)
  if (m) {
    const charDefId = Number(m[1])
    if (vocab !== null && !vocab.characters.has(charDefId)) {
      issues.push(fail(path, `character ${charDefId} is not a character definition in ${vocab.label} (${field} can never be true — this rule can never match)`))
    }
    return
  }
}

/** 单个**原子**条件的校验（field 白名单 / op / value / 角色引用语义） */
function validateWhenAtom(
  cond: SimpleWhenConditionV1,
  p: string,
  issues: PlanValidationIssue[],
  charCtx: WhenCharContext | undefined,
  warnings: PlanValidationIssue[] | undefined,
  sequenceFields: boolean,
  flagUsage?: PlanFlagUsage,
): void {
  // M3 成员守卫：when 成员必须是普通对象（`null` / 字符串 / 数组一律报 issue 而不是
  // 在下面的字段访问处抛 TypeError）。字段是否合法由 isKnownPlanField 判，这里只判形态。
  if (!isPlainObject(cond)) {
    issues.push(fail(p, `when condition must be an object {field, op, value} (got ${typeLabelOf(cond)})`))
    return
  }
  if (typeof cond.field !== "string" || !isKnownPlanField(cond.field, { sequenceFields })) {
    issues.push(fail(`${p}.field`, `unknown field: ${String(cond.field)}`))
  } else {
    if (charCtx?.strictRaw) {
      checkKeys(cond, p, ["field", "op", "value"], issues)
      const lhs = strictFieldType(cond.field)
      const ref = typeof cond.value === "string" && cond.value.startsWith("$") ? cond.value.slice(1) : undefined
      const rhs = ref === undefined ? typeof cond.value : isKnownPlanField(ref, { sequenceFields }) ? strictFieldType(ref) : undefined
      if (rhs !== undefined && (lhs !== rhs || (typeof cond.value === "number" && !Number.isFinite(cond.value)))) {
        issues.push(fail(`${p}.value`, `${cond.field} requires a ${lhs} value or a $field of the same type`))
      }
      if (lhs !== "number" && OPS.has(cond.op) && cond.op !== "==" && cond.op !== "!=") {
        issues.push(fail(`${p}.op`, `${lhs} fields support == and != only`))
      }
    }
    noteFlagRef(cond.field, `${p}.field`, flagUsage)
    // H11（布尔字段的字面量 "true"/"false"）：字段形状合法（白名单已过）才有意义——
    // 未知字段已在上一行报过，不重复报。`$field` 动态引用不是字面量（booleanLiteralOf
    // 对非 "true"/"false" 串恒 null，天然排除）。
    const boolLit = booleanLiteralOf(cond.value)
    if (boolLit !== null && isBooleanPlanField(cond.field)) {
      issues.push(fail(`${p}.value`,
        `${cond.field} is a boolean field, so the string literal "${boolLit}" can never match (the runtime compares booleans with === and only assimilates numbers, never "true"/"false") — write the bare JSON boolean ${boolLit} instead`))
    }
    // F7：字段形状合法（白名单已过）才校内容——defId / tag / 实体变量名三类槽位的
    // 存在性与闭词表（词表缺省时逐类跳过，见 validateWhenRefExistence 头注）
    // L1-6：调和可达性字段的 K 域腿**先跑**（词表无关 ⇒ 无版本数据 / 无 deck 上下文时
    // 同样生效；不这样写会让 K 的笔误在没有 version 数据时静默漏过）。
    validateTuningReachDomain(cond.field, `${p}.field`, issues)
    if (charCtx) validateWhenRefExistence(cond.field, p, charCtx, issues, warnings)
  }
  if (!OPS.has(cond.op)) {
    issues.push(fail(`${p}.op`, `unknown op: ${String(cond.op)}`))
  }
  if (typeof cond.value === "string" && cond.value.startsWith("$")) {
    const ref = cond.value.slice(1)
    if (!isKnownPlanField(ref, { sequenceFields })) {
      issues.push(fail(`${p}.value`, `unknown $field reference: ${ref}`))
    } else {
      if (charCtx?.strictRaw) {
        validateTuningReachDomain(ref, `${p}.value`, issues)
        validateWhenRefExistence(ref, p, charCtx, issues, warnings, `${p}.value`)
        const ch = /^(self|opponent)\.characters\.(\d+)\./.exec(ref)
        if (ch && (ch[1] === "self" ? charCtx.selfChars : charCtx.oppChars)?.has(Number(ch[2])) === false) {
          issues.push(fail(`${p}.value`, `character ${ch[2]} not in ${ch[1]} deck`))
        }
      }
      noteFlagRef(ref, `${p}.value`, flagUsage)
    }
  } else if (!["number", "string", "boolean"].includes(typeof cond.value)) {
    issues.push(fail(`${p}.value`, `invalid value type: ${typeof cond.value}`))
  }
  // 角色引用语义校验：when 里引用不在牌表中的角色 = 死规则（LLM 常见幻觉）
  if (charCtx && typeof cond.field === "string") {
    const m = /^(self|opponent)\.characters\.(\d+)\./.exec(cond.field)
    if (m) {
      const defId = Number(m[2])
      const set = m[1] === "self" ? charCtx.selfChars : charCtx.oppChars
      if (set && !set.has(defId)) {
        issues.push(fail(`${p}.field`, `character ${defId} not in ${m[1]} deck (this rule can never match)`))
      }
    }
    const mActive = /^(self|opponent)\.active\.defId$/.exec(cond.field)
    if (mActive && (cond.op === "==" || cond.op === "!=")) {
      const v = typeof cond.value === "number" ? cond.value : Number(cond.value)
      if (!Number.isNaN(v)) {
        const set = mActive[1] === "self" ? charCtx.selfChars : charCtx.oppChars
        if (set && !set.has(v)) {
          issues.push(fail(`${p}.value`, `character ${v} not in ${mActive[1]} deck (this rule can never match)`))
        }
      }
    }
    // opp.hand.hasCardP.<defId> 语义校验（劝告性警告，不拒）：
    // 明牌先验字段，引用的卡应在对手牌表内；起草时对手未知则无法校验归属。
    const mHasCardP = /^opp\.hand\.hasCardP\.(\d+)$/.exec(cond.field)
    if (mHasCardP && warnings) {
      const defId = Number(mHasCardP[1])
      if (charCtx.oppCards === null) {
        warnings.push(fail(`${p}.field`, `opp.hand.hasCardP.${defId}: the opponent deck is unknown at authoring time, so ownership cannot be checked; at runtime it is evaluated against the actual opponent deck of the batch, and if the opponent does not run that card the condition is always false`))
      } else if (!charCtx.oppCards.has(defId)) {
        warnings.push(fail(`${p}.field`, `card ${defId} not in opponent deck — opp.hand.hasCardP is always undefined at runtime (condition always false), suspected dead rule`))
      }
    }
  }
}

/**
 * when 列表校验。F4：列表项可以是原子条件或 `{ anyOf: [原子, ...] }` 析取组——
 * 组内成员按**同一套原子校验**逐条走（字段白名单/op/value/角色引用），并额外要求
 * 非空数组、成员不得嵌套 anyOf、组对象不得同时携带 field/op/value。
 * F5：`sequenceFields === false` 时，新字段（原子里的 plan.flag/turnFlag/动作史/
 * 实体字段）与 `anyOf` 形状整体按未知字段/未知键拒收（与现有非法字段同通道）。
 *
 * `label`（V2）只改**结构性**一句的措辞（"<label> must be an array"）：边条件用
 * `condition`（§3.2：条件与 rule.when 共用同一求值器与同一白名单），入口/判定条件
 * 用其键名。缺省 "when" ⇒ 既有调用点（含全部 V1 路径）逐字节不变。
 */
function validateWhen(
  when: WhenConditionV1[] | undefined,
  path: string,
  issues: PlanValidationIssue[],
  charCtx: WhenCharContext | undefined,
  warnings: PlanValidationIssue[] | undefined,
  sequenceFields: boolean,
  flagUsage?: PlanFlagUsage,
  label = "when",
): void {
  if (when === undefined) return
  if (!Array.isArray(when)) {
    issues.push(fail(path, `${label} must be an array`))
    return
  }
  when.forEach((cond, i) => {
    const p = `${path}[${i}]`
    if (isAnyOfWhenCondition(cond)) {
      if (!sequenceFields) {
        issues.push(fail(p, "unknown key: anyOf (sequence fields are off)"))
        return
      }
      if (charCtx?.strictRaw) checkKeys(cond, p, ["anyOf"], issues)
      const raw = cond as unknown as Record<string, unknown>
      if (raw.field !== undefined || raw.op !== undefined || raw.value !== undefined) {
        issues.push(fail(p, "an anyOf group must not also carry field/op/value"))
      }
      if (!Array.isArray(cond.anyOf) || cond.anyOf.length === 0) {
        issues.push(fail(`${p}.anyOf`, "anyOf must be a non-empty array of conditions"))
        return
      }
      cond.anyOf.forEach((member, j) => {
        const mp = `${p}.anyOf[${j}]`
        if (isAnyOfWhenCondition(member)) {
          issues.push(fail(mp, "anyOf members cannot be nested anyOf groups (flatten the members or split the rule)"))
          return
        }
        validateWhenAtom(member, mp, issues, charCtx, warnings, sequenceFields, flagUsage)
      })
      return
    }
    validateWhenAtom(cond, p, issues, charCtx, warnings, sequenceFields, flagUsage)
  })
}

/**
 * F1：rules 上的 `sets`（对局作用域）/ `setsTurn`（回合作用域）键校验——
 * 名字 charset `^[A-Za-z][A-Za-z0-9_]{0,31}$`，置位记进 usage（引用-未设置警告用）。
 * F5 off 模式：两个键按未知键拒收。
 */
function validateFlagKeys(
  rule: DecisionRuleV1,
  path: string,
  issues: PlanValidationIssue[],
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  validateFlagFields(rule as unknown as Record<string, unknown>, path, issues, sequenceFields, usage)
}

/**
 * 通用旗标写侧校验（规则本体与 `thenFallbacks[]` 选项共用同一实现）：
 * `sets`（对局作用域）/ `setsTurn`（回合作用域）必须是旗名数组，且名字满足
 * `^[A-Za-z][A-Za-z0-9_]{0,31}$`。F5 off 模式两键按未知键拒收。
 */
function validateFlagFields(
  raw: Record<string, unknown>,
  path: string,
  issues: PlanValidationIssue[],
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  if (!sequenceFields) {
    for (const key of ["sets", "setsTurn"] as const) {
      if (raw[key] !== undefined) issues.push(fail(`${path}.${key}`, `unknown key: ${key} (sequence fields are off)`))
    }
    return
  }
  for (const [key, scope] of [["sets", "game"], ["setsTurn", "turn"]] as const) {
    const list = raw[key]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      issues.push(fail(`${path}.${key}`, `${key} must be an array of flag names`))
      continue
    }
    list.forEach((name, i) => {
      if (typeof name !== "string" || !PLAN_FLAG_NAME_RE.test(name)) {
        issues.push(fail(`${path}.${key}[${i}]`, `${key} entries must be flag names matching ^[A-Za-z][A-Za-z0-9_]{0,31}$ (got ${JSON.stringify(name)})`))
        return
      }
      if (scope === "game") usage.setGame.add(name)
      else usage.setTurn.add(name)
    })
  }
}

/**
 * 方向一（`thenFallbacks`）校验：非空数组（长度 1..4），每项对象仅接受
 * `then` / `sets` / `setsTurn` / `reason`；`.then` 复用 `validateThenSpec`（单一实现），
 * `.sets` / `.setsTurn` 复用 `validateFlagFields`（同一旗标校验器）。
 */
function validateThenFallbacks(
  rule: DecisionRuleV1,
  path: string,
  deckCards: Set<number>,
  issues: PlanValidationIssue[],
  charCtx: WhenCharContext | undefined,
  warnings: PlanValidationIssue[] | undefined,
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  const raw = (rule as unknown as Record<string, unknown>).thenFallbacks
  if (raw === undefined) return
  const base = `${path}.thenFallbacks`
  if (!Array.isArray(raw)) {
    issues.push(fail(base, "thenFallbacks must be an array of fallback options {then, sets?, setsTurn?, reason?}"))
    return
  }
  if (raw.length === 0) {
    issues.push(fail(base, "thenFallbacks must be a non-empty array (omit the key to remove the fallback chain)"))
    return
  }
  if (raw.length > 4) {
    issues.push(fail(base, `thenFallbacks accepts 1..4 options (got ${raw.length}; recommended 1-3 — keep the chain short)`))
  }
  raw.forEach((item, i) => {
    const itemPath = `${base}[${i}]`
    if (!isPlainObject(item)) {
      issues.push(fail(itemPath, `thenFallback option must be an object {then, sets?, setsTurn?, reason?} (got ${typeLabelOf(item)})`))
      return
    }
    checkKeys(item, itemPath, ["then", "sets", "setsTurn", "reason"], issues)
    if (item.reason !== undefined && (typeof item.reason !== "string" || item.reason.length === 0)) {
      issues.push(fail(`${itemPath}.reason`, "reason must be a non-empty string when provided"))
    }
    validateThenSpec(item.then as DecisionRuleV1["then"] | undefined, `${itemPath}.then`, deckCards, issues, charCtx, warnings, rule.when)
    validateFlagFields(item, itemPath, issues, sequenceFields, usage)
  })
}

/**
 * opening 三节（chooseActive / mulligan / reroll）不接受 sets/setsTurn（F1 v1 只对
 * DecisionRuleV1 开放）——on 模式报"仅 rules 允许"，off 模式按未知键报。
 */
function checkOpeningFlagKeys(
  entry: unknown,
  path: string,
  issues: PlanValidationIssue[],
  sequenceFields: boolean,
): void {
  const raw = entry as Record<string, unknown> | null
  if (raw === null || typeof raw !== "object") return
  for (const key of ["sets", "setsTurn"] as const) {
    if (raw[key] === undefined) continue
    issues.push(fail(`${path}.${key}`, sequenceFields
      ? `${key} is only allowed on rules (opening entries cannot write flags in v1)`
      : `unknown key: ${key} (sequence fields are off)`))
  }
}

/** 计划 `skill_type` → @gi-tcg/data 源码 `.type(...)` 短名（与 fields-lint 的映射同源口径） */
const PLAN_SKILL_TYPE_TO_SOURCE: Record<string, string> = {
  normal_attack: "normal",
  elemental_skill: "elemental",
  burst: "burst",
}

/**
 * 该角色**可执行**的技能类型集合（`characters` 定义里的 `skills[].skillType`，
 * 只收带 `initiativeSkillConfig` 的主动技能——与 `skillOwner` 索引同一判据）。
 * 定义缺失 / 畸形 ⇒ null（宁漏不误判）。
 */
function playableSkillTypesOf(vocab: PlanVocab, characterDefId: number): Set<string> | null {
  const character = vocab.characters.get(characterDefId) as { skills?: unknown } | undefined
  if (character === undefined || !Array.isArray(character.skills)) return null
  const types = new Set<string>()
  for (const raw of character.skills) {
    if (!raw || typeof raw !== "object") continue
    const skill = raw as { skillType?: unknown; initiativeSkillConfig?: unknown }
    if (typeof skill.skillType !== "string") continue
    if (!skill.initiativeSkillConfig || typeof skill.initiativeSkillConfig !== "object") continue
    types.add(skill.skillType)
  }
  return types
}

/** 该角色某个**可执行**技能的源码类型（查不到 / 非主动技能 ⇒ null） */
function playableSkillTypeOf(vocab: PlanVocab, characterDefId: number, skillDefId: number): string | null {
  const character = vocab.characters.get(characterDefId) as { skills?: unknown } | undefined
  if (character === undefined || !Array.isArray(character.skills)) return null
  for (const raw of character.skills) {
    if (!raw || typeof raw !== "object") continue
    const skill = raw as { id?: unknown; skillType?: unknown; initiativeSkillConfig?: unknown }
    if (skill.id !== skillDefId) continue
    if (!skill.initiativeSkillConfig || typeof skill.initiativeSkillConfig !== "object") return null
    return typeof skill.skillType === "string" ? skill.skillType : null
  }
  return null
}

/**
 * V4：手牌策略（`handPolicy`）的结构与域校验。
 *
 * **单一实现**：顶层 `GamePlanV1.handPolicy` 与意图级 `PlanIntentV2.handPolicy` 同形同判据，
 * 只差路径前缀（`handPolicy` vs `intents[i].handPolicy`），由调用方传 `path`。
 *
 * 判据（本阶段只判**声明自身的形状/类型/牌表归属**与机制上必死的矛盾，不判策略好坏）：
 * - 三组列表 `protect` / `preferDiscard` / `latePlayMaxRound`，键面封闭（strict 路径）；
 * - 每个条目 `cardDefId` 必须是正整数且**在本副牌内**（手牌只可能来自牌组，牌组外 id 是死声明）；
 * - `when` 走与规则链**完全同一**的 when 通道（`validateWhen`）；
 * - `priority` / `lastRound` / `round` 的取值域（见 `HandPolicyEntryV1`）；
 * - 同一 `cardDefId` 在 `protect` 与 `preferDiscard` 两组里**条件完全相同**才算矛盾
 *   （自相矛盾：既"严禁调和丢弃"又"优先调和丢弃"）；条件不同的同 id 是合法用法
 *   （同一张牌在不同轮次从"必须留"变成"优先弃"，且保护恒优先于偏好弃）。
 */
function validateLocalSearch(
  raw: unknown,
  path: string,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
  charCtx: WhenCharContext,
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push(fail(path, `localSearch must be an object (got ${typeLabelOf(raw)})`))
    return
  }
  if (charCtx.strictRaw) checkKeys(raw, path, [...ALLOWED_LOCAL_SEARCH_KEYS], issues)

  if (typeof raw.enabled !== "boolean") {
    issues.push(fail(`${path}.enabled`, `localSearch.enabled must be boolean`))
  }
  if (!Array.isArray(raw.triggers) || raw.triggers.length === 0) {
    issues.push(fail(`${path}.triggers`, `localSearch.triggers must be a non-empty array`))
  } else {
    const allowedTrig = new Set<string>(ALLOWED_LOCAL_SEARCH_TRIGGERS)
    raw.triggers.forEach((t, idx) => {
      if (typeof t !== "string" || !allowedTrig.has(t)) {
        issues.push(fail(`${path}.triggers[${idx}]`, `unknown trigger ${String(t)} (allowed: ${ALLOWED_LOCAL_SEARCH_TRIGGERS.join(" / ")})`))
      }
    })
  }
  if (raw.when !== undefined) {
    validateWhen(raw.when as WhenConditionV1[] | undefined, `${path}.when`, issues, charCtx, warnings, sequenceFields, usage)
  }

  const checkIntRange = (val: unknown, key: string, min: number, max: number): void => {
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min || val > max) {
      issues.push(fail(`${path}.${key}`, `localSearch.${key} must be an integer in [${min}, ${max}] (got ${String(val)})`))
    }
  }
  checkIntRange(raw.maxDepth, "maxDepth", 1, MAX_LOCAL_SEARCH_DEPTH)
  checkIntRange(raw.beamWidth, "beamWidth", 1, MAX_LOCAL_SEARCH_BEAM_WIDTH)
  checkIntRange(raw.maxNodes, "maxNodes", 1, MAX_LOCAL_SEARCH_NODES)
  if (raw.maxSearchesPerGame !== undefined) checkIntRange(raw.maxSearchesPerGame, "maxSearchesPerGame", 1, MAX_LOCAL_SEARCH_PER_GAME)
  if (raw.fastChainLimit !== undefined) checkIntRange(raw.fastChainLimit, "fastChainLimit", 0, MAX_LOCAL_SEARCH_FAST_CHAIN)
  if (raw.includeOpponentReply !== undefined && typeof raw.includeOpponentReply !== "boolean") {
    issues.push(fail(`${path}.includeOpponentReply`, `localSearch.includeOpponentReply must be boolean`))
  }
  if (raw.overrideMargin !== undefined) {
    if (typeof raw.overrideMargin !== "number" || !Number.isFinite(raw.overrideMargin) || raw.overrideMargin < 0 || raw.overrideMargin > MAX_LOCAL_SEARCH_WEIGHT_ABS) {
      issues.push(fail(`${path}.overrideMargin`, `localSearch.overrideMargin must be a finite number in [0, ${MAX_LOCAL_SEARCH_WEIGHT_ABS}]`))
    }
  }
  if (raw.candidateKinds !== undefined) {
    if (!Array.isArray(raw.candidateKinds) || raw.candidateKinds.length === 0) {
      issues.push(fail(`${path}.candidateKinds`, `localSearch.candidateKinds must be a non-empty array when provided`))
    } else {
      const allowedKinds = new Set<string>(ALLOWED_LOCAL_SEARCH_ACTION_KINDS)
      raw.candidateKinds.forEach((k, idx) => {
        if (typeof k !== "string" || !allowedKinds.has(k)) {
          issues.push(fail(`${path}.candidateKinds[${idx}]`, `unknown action kind ${String(k)} (allowed: ${ALLOWED_LOCAL_SEARCH_ACTION_KINDS.join(" / ")})`))
        }
      })
    }
  }
  if (raw.pruning !== undefined) {
    if (!isPlainObject(raw.pruning)) {
      issues.push(fail(`${path}.pruning`, `localSearch.pruning must be an object`))
    } else {
      if (charCtx.strictRaw) checkKeys(raw.pruning, `${path}.pruning`, [...ALLOWED_LOCAL_SEARCH_PRUNING_KEYS], issues)
      for (const k of ALLOWED_LOCAL_SEARCH_PRUNING_KEYS) {
        const v = raw.pruning[k]
        if (v !== undefined && typeof v !== "boolean") {
          issues.push(fail(`${path}.pruning.${k}`, `localSearch.pruning.${k} must be boolean`))
        }
      }
    }
  }
  if (!isPlainObject(raw.leafWeights)) {
    issues.push(fail(`${path}.leafWeights`, `localSearch.leafWeights must be an object`))
  } else {
    const weightsObj = raw.leafWeights as Record<string, unknown>
    if (charCtx.strictRaw) checkKeys(weightsObj, `${path}.leafWeights`, [...ALLOWED_LOCAL_SEARCH_WEIGHT_KEYS], issues)
    const presentKeys = ALLOWED_LOCAL_SEARCH_WEIGHT_KEYS.filter((k) => weightsObj[k] !== undefined)
    if (presentKeys.length === 0) {
      issues.push(fail(`${path}.leafWeights`, `localSearch.leafWeights must specify at least one weight`))
    }
    for (const k of presentKeys) {
      const v = weightsObj[k]
      if (typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > MAX_LOCAL_SEARCH_WEIGHT_ABS) {
        issues.push(fail(`${path}.leafWeights.${k}`, `localSearch.leafWeights.${k} must be finite within [-${MAX_LOCAL_SEARCH_WEIGHT_ABS}, ${MAX_LOCAL_SEARCH_WEIGHT_ABS}]`))
      } else if (k === "wastedDicePenalty" && v < 0) {
        issues.push(fail(`${path}.leafWeights.wastedDicePenalty`, `wastedDicePenalty must be >= 0 (subtracted per wasted die)`))
      }
    }
  }
}

function validateHandPolicy(
  raw: unknown,
  path: string,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
  deckCards: Set<number>,
  charCtx: WhenCharContext,
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  if (raw === undefined) return
  if (!isPlainObject(raw)) {
    issues.push(fail(path, `handPolicy must be an object {protect?, preferDiscard?, latePlayMaxRound?} (got ${typeLabelOf(raw)})`))
    return
  }
  if (charCtx.strictRaw) checkKeys(raw, path, ["protect", "preferDiscard", "latePlayMaxRound"], issues)
  /** card 归属判据（三组共用；牌组外 ⇒ issue） */
  const cardIdOf = (entry: Record<string, unknown>, p: string): number | null => {
    const id = entry.cardDefId
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      issues.push(fail(`${p}.cardDefId`, `expected a card definition id (positive integer, got ${String(id)})`))
      return null
    }
    if (!deckCards.has(id)) {
      issues.push(fail(`${p}.cardDefId`, `card ${id} not in deck (a hand policy can only name cards the deck can actually hold)`, true))
      return null
    }
    return id
  }
  /** 同一 id 在 protect/preferDiscard 里的条目（判"条件完全相同的矛盾声明"用） */
  const declared = new Map<number, Array<{ group: "protect" | "preferDiscard"; path: string; whenKey: string; lastRound: number | null }>>()
  for (const group of ["protect", "preferDiscard"] as const) {
    const list = raw[group]
    if (list === undefined) continue
    if (!Array.isArray(list)) {
      issues.push(fail(`${path}.${group}`, "must be an array of hand policy entries"))
      continue
    }
    const seenInGroup = new Map<number, string>()
    list.forEach((rawEntry, i) => {
      const p = `${path}.${group}[${i}]`
      if (!isPlainObject(rawEntry)) {
        issues.push(fail(p, `hand policy entry must be an object {cardDefId, when?, priority?, lastRound?, reason?} (got ${typeLabelOf(rawEntry)})`))
        return
      }
      if (charCtx.strictRaw) checkKeys(rawEntry, p, ["cardDefId", "when", "priority", "lastRound", "reason"], issues)
      const id = cardIdOf(rawEntry, p)
      if (rawEntry.priority !== undefined && (typeof rawEntry.priority !== "number" || !Number.isFinite(rawEntry.priority))) {
        issues.push(fail(`${p}.priority`, "expected a finite number (larger wins within the same list: protect = stronger, preferDiscard = discarded sooner; this is the DESCENDING counterpart of DecisionRuleV1.priority, which is ascending)"))
      }
      const lastRoundRaw = rawEntry.lastRound
      if (lastRoundRaw !== undefined && (typeof lastRoundRaw !== "number" || !Number.isSafeInteger(lastRoundRaw) || lastRoundRaw < 1)) {
        issues.push(fail(`${p}.lastRound`, "expected a positive integer round number (this entry stops applying once round > lastRound; it does not block playing the card — that is latePlayMaxRound.round)"))
      }
      if (rawEntry.reason !== undefined && typeof rawEntry.reason !== "string") {
        issues.push(fail(`${p}.reason`, `expected a string (got ${typeLabelOf(rawEntry.reason)})`))
      }
      validateWhen(rawEntry.when as WhenConditionV1[] | undefined, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
      if (id === null) return
      const prev = seenInGroup.get(id)
      if (prev !== undefined) {
        warnings.push(fail(`${p}.cardDefId`, `card ${id} is declared twice in handPolicy.${group} (first at ${prev}) — the duplicate entry only adds an ambiguous second priority for the same card`))
      } else {
        seenInGroup.set(id, p)
      }
      const lastRound = typeof rawEntry.lastRound === "number" ? rawEntry.lastRound : null
      const entry = { group, path: p, whenKey: stableStringify(rawEntry.when ?? []), lastRound }
      const bucket = declared.get(id)
      if (bucket === undefined) declared.set(id, [entry])
      else bucket.push(entry)
    })
  }
  // 同 id 跨组：只有 when 与过期窗口**完全相同**才拒收（既严禁弃又优先弃 = 机械自相矛盾）
  for (const [id, entries] of declared) {
    const protect = entries.filter((e) => e.group === "protect")
    const prefer = entries.filter((e) => e.group === "preferDiscard")
    if (protect.length === 0 || prefer.length === 0) continue
    for (const a of protect) {
      for (const b of prefer) {
        if (a.whenKey !== b.whenKey || a.lastRound !== b.lastRound) continue
        issues.push(fail(`${b.path}.cardDefId`, `card ${id} is declared in both handPolicy.protect (${a.path}) and handPolicy.preferDiscard with identical conditions: it can neither be tuned away nor be the first tuning fodder — differentiate them with distinct \`when\` / \`lastRound\` (protect wins over preferDiscard per the L101 order) or keep the card in exactly one list`))
      }
    }
  }
  // 第三组：延迟兑付牌的最晚施放回合（超回合**拒打**，不是按血量一类的启发式硬拦）
  const late = raw.latePlayMaxRound
  if (late !== undefined) {
    if (!Array.isArray(late)) {
      issues.push(fail(`${path}.latePlayMaxRound`, "must be an array of {cardDefId, when?, round, reason?} entries"))
    } else {
      const seenInLate = new Map<number, string>()
      late.forEach((rawEntry, i) => {
        const p = `${path}.latePlayMaxRound[${i}]`
        if (!isPlainObject(rawEntry)) {
          issues.push(fail(p, `latePlayMaxRound entry must be an object {cardDefId, when?, round, reason?} (got ${typeLabelOf(rawEntry)})`))
          return
        }
        if (charCtx.strictRaw) checkKeys(rawEntry, p, ["cardDefId", "when", "round", "reason"], issues)
        const id = cardIdOf(rawEntry, p)
        const round = rawEntry.round
        if (typeof round !== "number" || !Number.isSafeInteger(round) || round < 1) {
          issues.push(fail(`${p}.round`, `expected a positive integer round number (the latest round this card may still be played; later rounds make its playCard candidates refused, got ${String(round)})`))
        }
        if (rawEntry.reason !== undefined && typeof rawEntry.reason !== "string") {
          issues.push(fail(`${p}.reason`, `expected a string (got ${typeLabelOf(rawEntry.reason)})`))
        }
        validateWhen(rawEntry.when as WhenConditionV1[] | undefined, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
        if (id === null) return
        const prev = seenInLate.get(id)
        if (prev !== undefined) {
          warnings.push(fail(`${p}.cardDefId`, `card ${id} is declared twice in handPolicy.latePlayMaxRound (first at ${prev}) — when the two entries disagree on \`when\`, the effective deadline becomes order-dependent`))
        } else {
          seenInLate.set(id, p)
        }
      })
    }
  }
}

/**
 * P1-4：可选 `roles` 段的结构与域校验（**只判声明自身的形状/类型/牌表归属**）。
 *
 * 语义一致性（opening 归属、装备目标是否属于 carry、技能链是否通过 P0-3 资源/时序、
 * 声明是否有规则兑现）在 `fields-lint.ts` 的 `roles` 类里做——它们是 advisory，与
 * "lint 三条"的既定分工一致；本函数只保证任何 JSON 输入都能被读成正确类型，且不会
 * 出现"牌组里没有的角色/卡"这类必然死声明。
 *
 * 版本门控：`rolesRaw === undefined`（旧计划无该键）⇒ 整段跳过，不产生 issue，也不
 * 改 planId。
 */
function validateRoles(
  rolesRaw: unknown,
  charCtx: WhenCharContext,
  deckCards: ReadonlySet<number>,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  if (rolesRaw === undefined) return
  if (!isPlainObject(rolesRaw)) {
    issues.push(fail("roles", `roles must be an object {opening?, carry?, equipment?, switchTriggers?, skillChain?} (got ${typeLabelOf(rolesRaw)})`))
    return
  }
  for (const key of Object.keys(rolesRaw)) {
    if (!PLAN_ROLES_KEYS.has(key)) {
      issues.push(fail(`roles.${key}`, `unknown roles key: ${key} (allowed: ${[...PLAN_ROLES_KEYS].join(" / ")})`))
    }
  }
  if (Object.keys(rolesRaw).length === 0) {
    issues.push(fail("roles", "roles must declare at least one role (an empty object only adds a hash input; omit the key entirely if the plan has no role declaration)"))
  }
  const deckCharacters = charCtx.selfChars
  const isInteger = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v)

  // opening：声明的开局首发角色（单值；所有 chooseActive 条目必须指向它——lint 逐条校核）
  if (rolesRaw.opening !== undefined) {
    if (!isInteger(rolesRaw.opening) || !deckCharacters.has(rolesRaw.opening)) {
      issues.push(fail("roles.opening", `opening must be a character defId in your deck (got ${typeLabelOf(rolesRaw.opening)}: ${String(rolesRaw.opening)})`, true))
    }
  }

  // carry：主 C 候选（非空、去重、在牌组内）
  if (rolesRaw.carry !== undefined) {
    if (!Array.isArray(rolesRaw.carry) || rolesRaw.carry.length === 0) {
      issues.push(fail("roles.carry", "carry must be a non-empty array of character defIds (the declared main-carry candidates)"))
    } else {
      const seen = new Set<number>()
      rolesRaw.carry.forEach((raw, i) => {
        if (!isInteger(raw) || !deckCharacters.has(raw)) {
          issues.push(fail(`roles.carry[${i}]`, `character ${String(raw)} not in self deck (a declared carry that is not in the deck can never be the main carry)`, true))
          return
        }
        if (seen.has(raw)) {
          issues.push(fail(`roles.carry[${i}]`, `duplicate carry character ${raw} (carry is a set of candidates; duplicates add no information)`, true))
          return
        }
        seen.add(raw)
      })
    }
  }

  // equipment：装备目标声明（cardDefId → target；target 必须属于 carry）
  if (rolesRaw.equipment !== undefined) {
    if (!Array.isArray(rolesRaw.equipment) || rolesRaw.equipment.length === 0) {
      issues.push(fail("roles.equipment", "equipment must be a non-empty array of {cardDefId, target} declarations (omit the key when no equipment target is declared)"))
    } else if (!Array.isArray(rolesRaw.carry)) {
      issues.push(fail("roles.equipment", "roles.equipment requires roles.carry: the equipment target check is \"every equipment target belongs to a declared main carry\""))
    } else {
      const carry = new Set(rolesRaw.carry.filter(isInteger))
      const seen = new Set<string>()
      rolesRaw.equipment.forEach((raw, i) => {
        const p = `roles.equipment[${i}]`
        if (!isPlainObject(raw)) {
          issues.push(fail(p, `equipment entry must be an object {cardDefId, target} (got ${typeLabelOf(raw)})`))
          return
        }
        for (const key of Object.keys(raw)) {
          if (!PLAN_ROLE_EQUIPMENT_KEYS.has(key)) {
            issues.push(fail(`${p}.${key}`, `unknown equipment key: ${key} (allowed: ${[...PLAN_ROLE_EQUIPMENT_KEYS].join(" / ")})`))
          }
        }
        if (!isInteger(raw.cardDefId) || !deckCards.has(raw.cardDefId)) {
          issues.push(fail(`${p}.cardDefId`, `card ${String(raw.cardDefId)} not in self deck (an equipment declaration outside the deck can never be played)`, true))
        } else if (charCtx.vocab !== null && charCtx.vocab.entities.get(raw.cardDefId)?.type !== "equipment") {
          issues.push(fail(`${p}.cardDefId`, `card ${raw.cardDefId} is not an equipment card in ${charCtx.vocab.label} (roles.equipment only declares weapon / artifact / talent targets)`, true))
        }
        if (!isInteger(raw.target) || !deckCharacters.has(raw.target)) {
          issues.push(fail(`${p}.target`, `character ${String(raw.target)} not in self deck`, true))
        } else if (!carry.has(raw.target)) {
          issues.push(fail(`${p}.target`, `equipment target ${raw.target} is not a declared carry (roles.carry = [${[...carry].join(", ")}]) — the declared equipment target must belong to a declared main carry`))
        }
        const key = `${String(raw.cardDefId)}->${String(raw.target)}`
        if (seen.has(key)) {
          issues.push(fail(p, `duplicate equipment declaration ${key}`, true))
        } else {
          seen.add(key)
        }
      })
    }
  }

  // switchTriggers：换人触发（to 在牌组内；when 与规则 when 同一条校验链）
  if (rolesRaw.switchTriggers !== undefined) {
    if (!Array.isArray(rolesRaw.switchTriggers) || rolesRaw.switchTriggers.length === 0) {
      issues.push(fail("roles.switchTriggers", "switchTriggers must be a non-empty array of {to, when?, reason} declarations (omit the key when no switch trigger is declared)"))
    } else {
      rolesRaw.switchTriggers.forEach((raw, i) => {
        const p = `roles.switchTriggers[${i}]`
        if (!isPlainObject(raw)) {
          issues.push(fail(p, `switch trigger must be an object {to, when?, reason} (got ${typeLabelOf(raw)})`))
          return
        }
        for (const key of Object.keys(raw)) {
          if (!PLAN_ROLE_SWITCH_KEYS.has(key)) {
            issues.push(fail(`${p}.${key}`, `unknown switch trigger key: ${key} (allowed: ${[...PLAN_ROLE_SWITCH_KEYS].join(" / ")})`))
          }
        }
        if (!isInteger(raw.to) || !deckCharacters.has(raw.to)) {
          issues.push(fail(`${p}.to`, `switch target ${String(raw.to)} not in self deck (a switch to a character outside the deck can never be executed)`, true))
        }
        if (typeof raw.reason !== "string" || raw.reason.length === 0) {
          issues.push(fail(`${p}.reason`, "reason is required (a switch trigger without a reason cannot be reviewed)"))
        }
        validateWhen(raw.when as WhenConditionV1[] | undefined, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
      })
    }
  }

  // skillChain：分回合技能链（round 正整数；角色/技能归属可核）
  if (rolesRaw.skillChain !== undefined) {
    if (!Array.isArray(rolesRaw.skillChain) || rolesRaw.skillChain.length === 0) {
      issues.push(fail("roles.skillChain", "skillChain must be a non-empty array of round-by-round skill steps (omit the key when no skill chain is declared)"))
    } else {
      rolesRaw.skillChain.forEach((raw, i) => {
        const p = `roles.skillChain[${i}]`
        if (!isPlainObject(raw)) {
          issues.push(fail(p, `skill-chain step must be an object {round, characterDefId, skillDefId?, skillType?, reason} (got ${typeLabelOf(raw)})`))
          return
        }
        for (const key of Object.keys(raw)) {
          if (!PLAN_ROLE_SKILL_KEYS.has(key)) {
            issues.push(fail(`${p}.${key}`, `unknown skill-chain key: ${key} (allowed: ${[...PLAN_ROLE_SKILL_KEYS].join(" / ")})`))
          }
        }
        if (!isInteger(raw.round) || raw.round <= 0) {
          issues.push(fail(`${p}.round`, `round must be a positive integer (got ${typeLabelOf(raw.round)}: ${String(raw.round)})`, true))
        }
        const characterOk = isInteger(raw.characterDefId) && deckCharacters.has(raw.characterDefId)
        if (!characterOk) {
          issues.push(fail(`${p}.characterDefId`, `character ${String(raw.characterDefId)} not in self deck`, true))
        }
        if (raw.skillDefId === undefined && raw.skillType === undefined) {
          issues.push(fail(p, "skill-chain step needs skillDefId or skillType (the skill this round-by-round step declares)"))
        }
        if (raw.skillDefId !== undefined && !isInteger(raw.skillDefId)) {
          issues.push(fail(`${p}.skillDefId`, `skillDefId must be an integer skill id (the #<id> from the deck detail)`))
        }
        if (raw.skillType !== undefined && !SKILL_TYPES.has(raw.skillType as string)) {
          issues.push(fail(`${p}.skillType`, `unknown skillType: ${String(raw.skillType)} (allowed: ${[...SKILL_TYPES].join(" / ")})`))
        }
        if (typeof raw.reason !== "string" || raw.reason.length === 0) {
          issues.push(fail(`${p}.reason`, "reason is required (a skill-chain step without a reason cannot be reviewed)"))
        }
        // 技能归属：只查能静态确认的（vocab 缺省时跳过，宁漏不误判）
        if (isInteger(raw.skillDefId) && charCtx.vocab !== null) {
          const owner = charCtx.vocab.skillOwner.get(raw.skillDefId)
          if (owner === undefined) {
            issues.push(fail(`${p}.skillDefId`, `skill ${raw.skillDefId} is not a playable skill in ${charCtx.vocab.label}`))
          } else if (owner.kind === "card") {
            issues.push(fail(`${p}.skillDefId`, `skill ${raw.skillDefId} is a card skill carried by entity ${owner.ownerDefId}; a skill-chain step must name a character skill`))
          } else if (characterOk && owner.ownerDefId !== raw.characterDefId) {
            issues.push(fail(`${p}.skillDefId`, `skill ${raw.skillDefId} belongs to character ${owner.ownerDefId}, not the declared characterDefId ${raw.characterDefId}`))
          }
        }
        // skillType-only：声明角色必须确有该类型的**可执行**技能。否则这条链步在运行时
        // 不可能由该角色执行（例如写成 A 的 burst，实际只有 B 有 burst）——静态拒绝。
        if (typeof raw.skillType === "string" && SKILL_TYPES.has(raw.skillType) && characterOk && charCtx.vocab !== null) {
          const sourceType = PLAN_SKILL_TYPE_TO_SOURCE[raw.skillType]
          const types = playableSkillTypesOf(charCtx.vocab, raw.characterDefId as number)
          if (types !== null && !types.has(sourceType)) {
            issues.push(fail(`${p}.skillType`, `character ${raw.characterDefId} has no playable ${raw.skillType} skill in ${charCtx.vocab.label} (playable types: ${[...types].join(", ") || "none"}); a skill-chain step can only declare a skill its declared character can execute`))
          }
          // skillDefId + skillType 同时给：该技能的实际类型必须与声明一致
          if (isInteger(raw.skillDefId)) {
            const actualType = playableSkillTypeOf(charCtx.vocab, raw.characterDefId as number, raw.skillDefId)
            if (actualType !== null && actualType !== sourceType) {
              issues.push(fail(`${p}.skillType`, `skill ${raw.skillDefId} is a ${actualType} skill, not the declared ${raw.skillType}`))
            }
          }
        }
      })
    }
  }
}

/**
 * 2026-10-22（「后台料理 / combatFood」探针批）：该卡牌定义是否**没有逐目标候选**
 * （= 卡牌的打牌技能没有 target getter，引擎只为它产出一个 `targetIds` 恒空的候选）。
 *
 * 为什么需要它：`then.target` 是**硬过滤**（action-match.ts 的 `matchTarget` 数字腿要求
 * `targetIds.some(...)`）。对没有逐目标候选的牌（`.combatFood()` 类「全体生效」料理、
 * 多数事件）写数字 target ⇒ 规则**永久零命中**，而 runner 把它整条归入 `constraint`
 * 死规则信号，作者只能靠对局读数反推（探针实测：`global:31` 15 次 thenMiss / 0 次命中）。
 * 支援牌已改走支援值域（P4 方案 A，见 isSupportDefinition），不再由本判据接管。
 *
 * **判据**：core 的 `generateTargetList`（core/src/builder/skill.ts:1272-1276）在
 * target getter 列表为空时**短路**返回 `[[]]`（不读 state），随后 `buildTargetGetter`
 * 把它映射成 `[{ targets: [] }]` —— 这就是"无逐目标候选"的唯一形态，也是唯一能**不
 * 依赖 GameState** 判出来的形态。故这里用 `undefined` 探针调用 `getTarget`：
 * - 返回 `[{ targets: [] }]` ⇒ 确定无逐目标候选（探针不触碰 state，无副作用）；
 * - 抛错 ⇒ 该技能确有 target getter（它在求值 query 时需要 state）⇒ **未知，宁漏不误判**；
 * - 其它形态（多候选 / 结构不符）⇒ 有逐目标候选 ⇒ 不报。
 *
 * `never-throw`：畸形定义 / 数据侧未来改动一律按"未知"返回 false（校验器契约：任何
 * JSON 输入只产生 issues、不抛异常）。
 */
function cardHasNoPerTargetCandidates(entities: GameData["entities"], defId: number): boolean {
  const def = entities.get(defId)
  if (!def || !Array.isArray(def.skills)) return false
  let sawInitiativeSkill = false
  for (const skill of def.skills) {
    const cfg = (skill as { initiativeSkillConfig?: unknown }).initiativeSkillConfig
    if (!cfg || typeof cfg !== "object") continue
    const getTarget = (cfg as { getTarget?: unknown }).getTarget
    if (typeof getTarget !== "function") continue
    sawInitiativeSkill = true
    try {
      const lists = (getTarget as (state: unknown, skillInfo: unknown) => unknown)(undefined, undefined)
      if (!Array.isArray(lists) || lists.length !== 1) return false
      const first = lists[0] as { targets?: unknown } | null
      if (!first || !Array.isArray(first.targets) || first.targets.length !== 0) return false
    } catch {
      // target getter 真的在求值（需要 state）⇒ 有逐目标候选 ⇒ 不报
      return false
    }
  }
  return sawInitiativeSkill
}

/**
 * CG-L1-02（2026-10-23 校验缺项批）：武器类型 tag。与 core `WEAPON_TAGS` 的**角色侧**
 * 同名词汇，去掉 `otherWeapon` —— 它只用来标注"其它武器"的角色，装备牌由 `.weapon(type)`
 * 同时打上 `weapon` 与具体类型两个 tag（core/src/builder/card.ts:307-311），不会产出
 * `otherWeapon`。
 */
const WEAPON_TYPE_TAGS = ["sword", "claymore", "pole", "bow", "catalyst"] as const
type WeaponTypeTag = (typeof WEAPON_TYPE_TAGS)[number]

/**
 * 卡牌定义携带的武器类型（`null` = 不是武器牌 / 数据里查不到 / 类型 tag 不唯一）。
 *
 * 用途：`.weapon(type)` 类装备的打牌技能目标串是 `my characters with tag (<type>)`
 * （core/src/builder/card.ts:309），引擎只为同武器类型的**我方**角色产候选（实测 311303
 * 狼的末路在 5000 局抽样里候选只有 1104 / 1507 两个大剑角色）。计划里写别的我方角色能
 * 过"角色在不在牌表"那条腿，但规则永久零匹配。
 *
 * **never-throw** + 不确定即 `null`（宁漏不误判）：tag 缺失 / 同时带多个类型 tag 都跳过该腿。
 */
function weaponCardType(entities: GameData["entities"], defId: number): WeaponTypeTag | null {
  const def = entities.get(defId)
  if (!def || !Array.isArray(def.tags)) return null
  const tags = def.tags.map((tag) => String(tag).toLowerCase())
  if (!tags.includes("weapon")) return null
  const found = WEAPON_TYPE_TAGS.filter((tag) => tags.includes(tag))
  return found.length === 1 ? found[0]! : null
}

/**
 * P4 方案 A（2026-10-23 支援牌顶替目标批）：该实体定义编号是否指向**支援牌**
 * （`type === "support"`，即 `then.target` 数字值域的第二段）。
 *
 * 契约：支援牌的 `then.target` 数字值 = **要顶替的支援定义编号**。引擎只在支援区
 * 已满时给支援牌候选加「要离场的支援」目标（core/src/game.ts 的 support 满分支）；
 * 支援区未满时该牌候选的目标为空，所以带数字 target 的规则不匹配——这是值域里
 * 唯一合法的形态，不是死规则。匹配侧靠 `buildMatchContext` 的 `defIdByEntityId`
 * 把双方支援实体映射回定义编号（见 plan-player-io.ts）。
 *
 * 支援牌与角色牌的定义编号不同域（32xxxx vs 四位数），所以本判据只需读实体定义表，
 * 不必再查牌表。**never-throw**：查不到定义一律按"不是支援"返回（调用侧据此走
 * "未知支援 / 角色编号"两条 issue，或对旧路径保持原判据）。
 */
function isSupportDefinition(entities: GameData["entities"], defId: number): boolean {
  return entities.get(defId)?.type === "support"
}

/**
 * CG-L2-03（2026-10-23，劝告性）：`when` 是否检查了**出战角色**的饱腹状态
 * （`self.active.satied`，任意 op / 任意字面量）。析取组 `{anyOf: [...]}` 的成员也算——
 * 只要条件集合里出现这一项，"检查的角色"与"then.target 指向的角色"就可能不是同一个。
 */
function whenChecksActiveSatied(when: WhenConditionV1[] | undefined): boolean {
  if (!Array.isArray(when)) return false
  const isSatiedField = (cond: unknown): boolean =>
    isPlainObject(cond) && (cond as { field?: unknown }).field === "self.active.satied"
  for (const entry of when) {
    if (isSatiedField(entry)) return true
    if (!isPlainObject(entry)) continue
    const anyOf = (entry as { anyOf?: unknown }).anyOf
    if (Array.isArray(anyOf) && anyOf.some(isSatiedField)) return true
  }
  return false
}

/**
 * `then` 子句的封闭集校验（**单一实现**：`DecisionRuleV1.then` 与意图脚本步
 * `script.steps[].then` 共用 ⇒ 校验 #16 要求的"完全相同"口径）。
 *
 * 路径口径（**附录 B-1 的钉死点**）：入参 `thenPath` = 该 then 自身的 JSON 路径
 * （既有调用点传 `${path}.then`，脚本步传 `${sp}.then`）——issue 的 path 与文案
 * 与抽取前逐字节一致。返回值 = then 的形态是否合法：false（缺键 / 非对象）时调用方
 * 按**既有语义提前返回**（`validateRule` 因此跳过 `reason` 检查——这是既有 issue
 * 序列的一部分，不得"顺手修好"）。
 *
 * 抽取自 `validateRule`（2026-09-30 方案 B P1）：语句顺序、措辞、repairable 标注
 * 逐条未动；唯一差异 = 路径前缀来自入参。既有调用点仍走本函数，故 issue 序列不变。
 *
 * `when`（2026-10-23，CG-L2-03）：本子句**所属**的条件列表（规则传 `rule.when`，意图
 * 脚本步传 `step.checkpoint`）。只被"料理数字 target 与 `self.active.satied` 角色可能
 * 不一致"的**劝告性 warning** 读取；缺省（undefined）⇒ 该腿不执行，既有 issue 序列不变。
 */
function validateThenSpec(
  then: DecisionRuleV1["then"] | undefined,
  thenPath: string,
  deckCards: Set<number>,
  issues: PlanValidationIssue[],
  charCtx?: WhenCharContext,
  warnings?: PlanValidationIssue[],
  when?: WhenConditionV1[],
): boolean {
  if (!then || typeof then !== "object") {
    issues.push(fail(thenPath, "then is required"))
    return false
  }
  if (charCtx?.strictRaw) {
    checkKeys(then, thenPath, ["action_case", "skill_type", "skill_def_id", "target", "prefer_reaction", "damage_min", "kills", "card_tag", "card_def_id", "require_tag", "allow_effectless", "discard", "scoreWeights"], issues)
    if (then.target !== undefined) {
      if (then.action_case === "declareEnd" || then.action_case === "elementalTuning") {
        issues.push(fail(`${thenPath}.target`, `${then.action_case} has no target`))
      } else if (then.action_case === "switchActive" && typeof then.target !== "number") {
        issues.push(fail(`${thenPath}.target`, "switchActive requires a numeric own character target"))
      }
    }
  }
  if (!ACTION_CASES.has(then.action_case)) {
    issues.push(fail(`${thenPath}.action_case`, `unknown action_case: ${String(then.action_case)}`))
  }
  if (then.skill_type !== undefined && !SKILL_TYPES.has(then.skill_type)) {
    issues.push(fail(`${thenPath}.skill_type`, `unknown skill_type: ${String(then.skill_type)}`))
  }
  if (then.skill_type !== undefined && then.action_case !== "useSkill") {
    issues.push(fail(`${thenPath}.skill_type`, "skill_type only applies to useSkill"))
  }
  if (then.skill_def_id !== undefined) {
    if (typeof then.skill_def_id !== "number" || !Number.isFinite(then.skill_def_id)) {
      issues.push(fail(`${thenPath}.skill_def_id`, "skill_def_id must be a number (the #id from the deck detail)"))
    }
    if (then.action_case !== "useSkill") {
      issues.push(fail(`${thenPath}.skill_def_id`, "skill_def_id only applies to useSkill"))
    }
  }
  // CG-L2-01（2026-10-23 校验缺项批）：`skill_def_id` 的**归属**校验。`then.skill_def_id`
  // 是 useSkill 的硬过滤（action-match.ts 只比候选的 `skillDefinitionId`），而引擎只为
  // **当前出战角色**的技能产候选 ⇒ 写别人的技能 = 该规则永远不匹配。复用 `PlanVocab.skillOwner`
  // （L1-6 已建的索引：只收带 `initiativeSkillConfig` 的技能 = 能作为动作执行的那些）。
  // 三条腿都是**不可自动修复的硬 issue**：删掉 `skill_def_id` 只会放宽匹配面（规则变成
  // 任意技能都命中），不是作者的意图，机械修复等于改写规则。
  // `vocab === null`（调用方没传 `ctx.data`）时整腿跳过——没有权威词表就不猜。
  if (typeof then.skill_def_id === "number" && Number.isFinite(then.skill_def_id)
    && then.action_case === "useSkill" && charCtx?.vocab != null) {
    const vocab = charCtx.vocab
    const owner = vocab.skillOwner.get(then.skill_def_id)
    if (owner === undefined) {
      issues.push(fail(`${thenPath}.skill_def_id`,
        `skill ${then.skill_def_id} is not a playable skill in ${vocab.label}: useSkill can only name a skill carrying an initiative cost (a passive / sub-skill is never a legal action), so this rule can never match`))
    } else if (owner.kind === "card") {
      issues.push(fail(`${thenPath}.skill_def_id`,
        `skill ${then.skill_def_id} is a card skill carried by entity ${owner.ownerDefId}; useSkill only accepts character skills (this rule can never match)`))
    } else if (!charCtx.selfChars.has(owner.ownerDefId)) {
      issues.push(fail(`${thenPath}.skill_def_id`,
        `skill ${then.skill_def_id} belongs to character ${owner.ownerDefId}, which is not in your deck (the engine only offers the active character's skills, so this rule can never match)`))
    } else if (charCtx.strictRaw && then.skill_type !== undefined && SKILL_TYPES.has(then.skill_type)) {
      const actual = playableSkillTypeOf(vocab, owner.ownerDefId, then.skill_def_id)
      if (actual !== null && actual !== PLAN_SKILL_TYPE_TO_SOURCE[then.skill_type]) {
        issues.push(fail(`${thenPath}.skill_type`, `skill ${then.skill_def_id} has type ${actual}, not ${then.skill_type}`))
      }
    }
  }
  // 数字 target：switchActive / useSkill / 非支援牌 playCard = 角色 defId，必须属于
  // 对应牌表，否则规则永不命中（死规则）；支援牌 playCard = **支援 defId**（P4 方案 A，
  // 判据见 isSupportDefinition）——这两段值域互斥，支援牌不再走"角色在不在双方牌表"
  // 这条腿（支援定义编号永远不在角色集合里，写了正确的顶替目标也会被误拒）。
  if (then.target !== undefined && typeof then.target === "number" && charCtx) {
    const target = then.target
    const vocab = charCtx.vocab
    // 支援牌的数字 target 值域：仅当能确认 `card_def_id` 是支援牌时接管该分支
    const supportCardDefId = then.action_case === "playCard" && typeof then.card_def_id === "number"
      && vocab !== null && isSupportDefinition(vocab.entities, then.card_def_id)
      ? then.card_def_id
      : null
    if (then.action_case === "switchActive") {
      if (!charCtx.selfChars.has(target)) {
        issues.push(fail(`${thenPath}.target`, `character ${target} not in self deck (this rule can never match)`, true))
      }
    } else if (supportCardDefId !== null && vocab !== null) {
      // 两条都不可自动修复：删掉 target 只会放宽匹配面（变成"支援区满时任意顶替"），
      // 改写规则不是机械修复的意图；改写成正确的支援编号需要作者判断。
      if (isSupportDefinition(vocab.entities, target)) {
        // 合法形态：target = 要顶替的支援定义编号（仅支援区满时引擎给候选）
      } else if (vocab.characters.has(target)) {
        issues.push(fail(`${thenPath}.target`,
          `card ${supportCardDefId} is a support card, so then.target must be the support being replaced, not character ${target} (the engine only offers the existing supports as targets when your support zone is full, so this rule can never match)`))
      } else {
        issues.push(fail(`${thenPath}.target`,
          `then.target ${target} is not a defined support card in ${vocab.label}: a support card's target must be the support being replaced (the engine only offers the existing supports as targets when your support zone is full, so this rule can never match)`))
      }
    } else if (then.action_case === "useSkill" || then.action_case === "playCard") {
      // playCard 可能指向己方角色（装备等），useSkill 通常指向对手——并集校验
      const known = new Set([...charCtx.selfChars, ...(charCtx.oppChars ?? [])])
      if (!known.has(target)) {
        issues.push(fail(`${thenPath}.target`, `character ${target} not in either deck (this rule can never match)`, true))
      }
    }
  } else if (then.target !== undefined && typeof then.target === "string"
    && then.target !== "opponent.active" && then.target !== "opponent.benched") {
    // 归一化（normalizePlanNumericFields）漏网时的防御：数字 id 写成字符串 = 运行时死规则
    // （matchTarget 对非 number 直接 return false）
    issues.push(fail(`${thenPath}.target`,
      `target must be a numeric defId or opponent.active/opponent.benched, got the string "${then.target}" (do not quote numeric ids)`, true))
  } else if (then.target !== undefined && typeof then.target !== "number" && typeof then.target !== "string") {
    // M4 类型腿（2026-09-20）：`target: null/true/{}/[]` 此前静默过闸，而 action-match.ts 的
    // matchTarget 对非 number/string 直接 return false ⇒ 该规则永不命中（静默死规则）。
    issues.push(fail(`${thenPath}.target`,
      `target must be a numeric defId or opponent.active/opponent.benched (got ${typeLabelOf(then.target)}) — any other type makes matchTarget return false, so this rule can never match`))
  }
  // CG-L1-02（2026-10-23 校验缺项批）：武器牌的**数字 target 比双方角色并集更窄**。
  // `.weapon(type)` 类装备的打牌技能目标是 `my characters with tag (<type>)`，引擎只为
  // 同武器类型的我方角色产候选 ⇒ 指向别的我方角色（哪怕该角色确实在本方牌表里）时规则
  // 永久零匹配。上一条"角色在不在牌表"的腿只能拦住牌组外的角色，拦不住这一类。
  // 只做静态可判定的武器类型腿：目标角色查不到（不在数据里 / 不在双方牌表）时交给上面
  // 两条既有判据，这里跳过（宁漏不误判）。
  // 兼容（启用硬 issue 前的要求）：同一判据先写进 scripts/audit/capability-gaps/dead-rule-scan.ts
  // （`target-weapon-type-mismatch`），对 output/plan-oneshot 的 369 份 plan.side*.json
  // （381 份唯一计划 / 18666 条规则）扫描命中 **0** ⇒ 直接启用硬 issue。
  // **天赋与料理本轮不做**：天赋只指向自己的天赋角色（归属信息在 `card_def_id` 之外，
  // 需要天赋→角色的数据侧映射，牌表没暴露）；料理排除已饱腹角色（需要真实对局状态，
  // 静态校验看不到）——两者都超出"牌面静态 tag"能判定的范围，留给后续批次或运行时读数。
  if (then.action_case === "playCard" && typeof then.target === "number"
    && typeof then.card_def_id === "number" && charCtx?.vocab != null) {
    const vocab = charCtx.vocab
    const weaponType = weaponCardType(vocab.entities, then.card_def_id)
    const known = charCtx.selfChars.has(then.target) || (charCtx.oppChars?.has(then.target) ?? false)
    const targetChar = vocab.characters.get(then.target)
    if (weaponType !== null && known && targetChar !== undefined) {
      const targetTags = targetChar.tags.map((tag) => String(tag).toLowerCase())
      if (!targetTags.includes(weaponType)) {
        issues.push(fail(`${thenPath}.target`,
          `card ${then.card_def_id} is a ${weaponType} weapon, so its playCard candidates only cover your ${weaponType} characters; then.target ${then.target} is not one of them (this rule can never match): write a ${weaponType} character's defId`))
      }
    }
  }
  // 2026-10-22（「后台料理 / combatFood」探针批）：数字 target 还必须**这张牌有逐目标候选**。
  // `.combatFood()` 类「全体生效」料理不挂 target getter ⇒ 引擎只产出一个 `targetIds` 恒空
  // 的候选 ⇒ 任何数字 target 都匹配不上（永久死规则，且 runner 会把它整条归入
  // `constraint`）。与上一条"角色在不在牌表"同域：死规则的可机械修复形态 = 删掉
  // `then.target`（全体生效牌本就不需要目标）⇒ repairable = true。
  // 判据只在版本数据可得（`charCtx.vocab` 非 null）时成立——没有权威词表就不猜。
  // P4（2026-10-23 支援牌顶替目标批）：**支援牌不走本腿**——支援牌的数字 target 是
  // 支援定义编号（isSupportDefinition），引擎只在支援区满时给候选，已由上面的支援分支
  // 校核；这里再报一条"no per-target candidates"会把合法写法误判成死规则。
  if (then.action_case === "playCard" && typeof then.target === "number"
    && typeof then.card_def_id === "number" && charCtx?.vocab != null
    && !isSupportDefinition(charCtx.vocab.entities, then.card_def_id)
    && cardHasNoPerTargetCandidates(charCtx.vocab.entities, then.card_def_id)) {
    issues.push(fail(`${thenPath}.target`,
      `card ${then.card_def_id} has no per-target candidates (the combatFood class: its play skill has no per-target getter, so the engine yields exactly one candidate whose targets are empty) so then.target ${then.target} can never match (this rule can never match): remove then.target`, true))
  }
  // CG-L2-03（2026-10-23 校验缺项批，**劝告性 warning，不升 issue**）：`then.target` 指向
  // 某个我方角色，而 `when` 检查的是**出战角色**的饱腹状态（`self.active.satied`）——两者
  // 可能不是同一个角色。普通料理有逐目标候选、但只为未饱腹的角色产候选，所以"目标角色已
  // 饱腹"时这条规则没有候选；作者多半想写"给目标角色喂料理，若它没饱腹"。
  // **为什么不升 issue**：目标角色未饱腹时规则照常命中，它不是恒零匹配的死规则；硬判据
  // 会误杀"给后台角色喂料理"这类合法写法（方案 §九）。
  // 判据只做静态可判定的部分：`playCard` + 带 `food` tag 的卡 + 数字 target + when 里出现
  // `self.active.satied`（任意 op）。无逐目标候选的料理（combatFood 类）已由上一腿报 issue，
  // 这里不重复劝告。
  if (then.action_case === "playCard" && typeof then.target === "number"
    && typeof then.card_def_id === "number" && charCtx?.vocab != null && warnings !== undefined
    && whenChecksActiveSatied(when)
    && !cardHasNoPerTargetCandidates(charCtx.vocab.entities, then.card_def_id)) {
    const cardDef = charCtx.vocab.entities.get(then.card_def_id)
    const cardTags = (cardDef?.tags ?? []).map((tag) => String(tag).toLowerCase())
    if (cardTags.includes("food")) {
      warnings.push(fail(`${thenPath}.target`,
        `then.target points at character ${then.target} while when checks the active character's satied; a food card only offers candidates for characters that are not already satied, so if the target character is satied this rule has no candidate — make sure the target and the checked character are the same character on purpose`))
    }
  }
  if (then.card_def_id !== undefined) {
    if (then.action_case !== "playCard") {
      issues.push(fail(`${thenPath}.card_def_id`, "card_def_id only applies to playCard"))
    } else if (charCtx?.strictRaw && !deckCards.has(then.card_def_id)) {
      issues.push(fail(`${thenPath}.card_def_id`, `strict candidate card ${then.card_def_id} is not in the runtime deck`))
    } else if (!deckCards.has(then.card_def_id)) {
      // 不在本副牌：分流见 cardRefKeptByAutoRepair 的同一条判据（单一真值源）。
      // · 版本表里确有的行动牌 ⇒ **劝告性 warning**（可能由本副牌某张牌/技能生成，
      //   例如星斗归位生成雷楔；来源未验证，绝不据此宣称可执行），规则保留；
      // · 表内查无 / 不是行动牌 ⇒ 硬 issue（可机械移除的死规则）；
      // · 没有版本词表 ⇒ 维持旧行为（硬 issue）。
      const provenance = classifyCardRef(then.card_def_id, { deckCards, vocab: charCtx?.cardVocabulary })
      if (provenance.acceptable) {
        if (warnings !== undefined) {
          warnings.push(fail(`${thenPath}.card_def_id`,
            `card ${then.card_def_id} is not one of your deck's cards: ${provenance.note}`))
        }
      } else {
        issues.push(fail(`${thenPath}.card_def_id`, `card ${then.card_def_id} not in deck${provenance.cls === "missing-context" ? "" : ` — ${provenance.note}`}`, true))
      }
    }
  }
  // F8（2026-09-19 审计）：`then.card_tag` / `require_tag` / `prefer_reaction` 此前
  // **完全没有校核**——`{action_case:"useSkill", card_tag:"totally_bogus_tag"}` 与
  // `{action_case:"playCard", card_tag:"also_bogus"}` 都能静默过闸。三层判据：
  // ① 类型（非空字符串）；② action_case 适用性（两个 tag 键只在匹配 **playCard**
  //    候选时求值，见 action-match.ts 的 playCard tag 过滤，schema 亦注明 playCard-only）；
  // ③ 闭词表（实体 tag 全集，小写比较域；无 ctx.data 时跳过该腿——宁漏不误判）。
  // 一个键只报**首条**命中的 issue（类型 → 适用性 → 词表），避免同一处双报。
  // `prefer_reaction` 是纯 tie-break **软偏好**（不过滤候选，action-match.ts 的
  // candidateTieBreakScore）：**类型腿**是硬 issue（非数组 / 非字符串元素会在
  // `spec.prefer_reaction.some(...)` / `r.toLowerCase()` 处抛 TypeError，直接打断决策），
  // **词表腿**只给劝告性 warning（拼错的反应名 = 该偏好静默失效，规则本身仍照常命中，
  // 不该因此把整棵树判死——实测归档里 overload / freeze / electrocharged 一类拼写
  // 只出现在软偏好里）。**不**校 action_case（schema 未限定）。
  const thenRaw = then as unknown as Record<string, unknown>
  const tagVocab = charCtx?.vocab ?? null
  for (const key of ["card_tag", "require_tag"] as const) {
    const value = thenRaw[key]
    if (value === undefined) continue
    const tagPath = `${thenPath}.${key}`
    if (typeof value !== "string" || value.length === 0) {
      issues.push(fail(tagPath, `${key} must be a non-empty string (it is matched case-insensitively against the played card's definition tag)`))
      continue
    }
    if (then.action_case !== "playCard") {
      issues.push(fail(tagPath, `${key} only applies to playCard`))
      continue
    }
    if (tagVocab !== null && !tagVocab.entityTags.has(value.toLowerCase())) {
      issues.push(fail(tagPath, `unknown ${key} "${value}": no entity definition in ${tagVocab.label} carries that tag, so no playCard candidate can ever match (write the exact lowercase tag token from the deck detail, e.g. food / weapon / artifact / ally / place / item)`))
    }
  }
  const preferReaction = thenRaw.prefer_reaction
  if (preferReaction !== undefined) {
    if (!Array.isArray(preferReaction)) {
      issues.push(fail(`${thenPath}.prefer_reaction`, "prefer_reaction must be an array of reaction names (a bare string would throw in the candidate tie-break)"))
    } else {
      preferReaction.forEach((name, i) => {
        if (typeof name !== "string") {
          issues.push(fail(`${thenPath}.prefer_reaction[${i}]`, `prefer_reaction entries must be strings (got ${typeof name}; the tie-break calls toLowerCase on them)`))
        } else if (!PREFER_REACTION_NAMES.has(name.toLowerCase())) {
          warnings?.push(fail(`${thenPath}.prefer_reaction[${i}]`, `unknown reaction: ${name} — the preview reaction vocabulary (core Reaction enum) has no such name, so this preference can never match and is silently ignored (allowed: ${[...PREFER_REACTION_NAMES].join(" / ")})`))
        }
      })
    }
  }
  // M4 类型腿（2026-09-20）：`kills` 是硬过滤键，但 action-match.ts 只在 `=== true` 时
  // 生效 ⇒ `"kills":"yes"` / `1` 一类静默变成"没有该过滤"（规则命中面反而变大）。
  if (then.kills !== undefined && typeof then.kills !== "boolean") {
    issues.push(fail(`${thenPath}.kills`,
      `kills must be a boolean (got ${typeLabelOf(then.kills)}) — the filter only fires on kills === true, so any other type is silently ignored`))
  }
  if (then.damage_min !== undefined) {
    // 原判据（措辞逐字节不变）
    if (typeof then.damage_min !== "number" || then.damage_min < 0) {
      issues.push(fail(`${thenPath}.damage_min`, "damage_min must be a non-negative number"))
    } else if (!Number.isFinite(then.damage_min)) {
      // M4 Number.isFinite 腿（2026-09-20）：`"damage_min": 1e999` 被 JSON.parse 成
      // Infinity 后 `>= 0` 为真 ⇒ 此前静默通过，而 preview 伤害永远 < Infinity ⇒ 过滤恒不满足。
      issues.push(fail(`${thenPath}.damage_min`,
        `damage_min must be finite (got ${String(then.damage_min)}: a JSON literal like 1e999 parses to Infinity, so the preview filter can never be satisfied)`))
    }
  }
  // CG-L2-04 + CG-L2-02 适用性（2026-10-23 校验缺项批）：`kills` 与 `damage_min` 都只读
  // **候选的伤害预览**（action-match.ts 的 previewKillsOpponent / previewDamage 从同一
  // `preview` 的 damage mutation 取数），而只有 useSkill / playCard 的预览带伤害——切人、
  // 过牌、调和、结束回合的预览恒无伤害 ⇒ `kills === true` 恒假、`damage_min` 过滤恒不满足，
  // 规则永久零候选。判据是**动作适用性硬判据**，不是数值上界：
  // - `damage_min` 的**大小**本轮不设经验阈值（方案 C）：过大的阈值不会让规则恒零匹配
  //   （伤害确实存在，只是达不到），留给 reflect 侧的 `thenMissPreviewFiltered` 读数与
  //   提示词提示；
  // - 类型腿已在上面各报首条：`kills` 只在 `=== true`（合法布尔）、`damage_min` 只在有限
  //   非负数时进入本腿，避免同一个键双重报错。
  if (then.action_case !== "useSkill" && then.action_case !== "playCard") {
    if (then.kills === true) {
      issues.push(fail(`${thenPath}.kills`,
        `kills only applies to useSkill / playCard: the ${String(then.action_case)} preview never carries damage, so kills === true can never be satisfied (this rule can never match)`))
    }
    if (typeof then.damage_min === "number" && Number.isFinite(then.damage_min) && then.damage_min >= 0) {
      issues.push(fail(`${thenPath}.damage_min`,
        `damage_min only applies to useSkill / playCard: the ${String(then.action_case)} preview never carries damage, so the damage_min filter can never be satisfied (this rule can never match)`))
    }
  }
  // 2026-09-19 P1（c3 逃生口）：allow_effectless 是 playCard 专用布尔键；缺省 false
  // 时匹配层会跳过 willBeEffectless 候选（引擎仍把它们标 VALID）。
  if (then.allow_effectless !== undefined) {
    if (typeof then.allow_effectless !== "boolean") {
      issues.push(fail(`${thenPath}.allow_effectless`, "allow_effectless must be a boolean"))
    }
    if (then.action_case !== "playCard") {
      issues.push(fail(`${thenPath}.allow_effectless`, "allow_effectless only applies to playCard"))
    }
  }
  // 2026-09-29：`then.discard`（调和弃牌规格，仅 elementalTuning；见 TuningDiscardSpecV1）。
  // 四层判据，与 F8（card_tag）同纪律——**一个键只报首条命中的 issue**：
  // ① 适用性（非 elementalTuning ⇒ 直接返回，不再逐子键报）、② 顶层形状 + 未知子键、
  // ③ 每个子键的类型腿、④ defId / tag 的域腿（无 ctx 时跳过域腿，宁漏不误判）。
  // 全部缺省 ⇒ 旧计划的 `then` 逐字节不受影响（`discard` 不在则整块不执行）。
  const discardRaw = thenRaw.discard
  if (discardRaw !== undefined) {
    const discardPath = `${thenPath}.discard`
    if (then.action_case !== "elementalTuning") {
      issues.push(fail(discardPath, "discard only applies to elementalTuning"))
    } else if (!isPlainObject(discardRaw)) {
      issues.push(fail(discardPath, `discard must be an object {allow_def_ids?, allow_tags?, forbid_def_ids?, forbid_tags?, duplicates_only?, prefer?} (got ${typeLabelOf(discardRaw)})`))
    } else {
      for (const key of Object.keys(discardRaw)) {
        if (!TUNING_DISCARD_KEYS.has(key)) {
          issues.push(fail(`${discardPath}.${key}`, `unknown discard key (allowed: ${[...TUNING_DISCARD_KEYS].join(" / ")}); a misspelt key is silently ignored and leaves the runtime discarding hand-order card 1`))
        }
      }
      for (const key of ["allow_def_ids", "forbid_def_ids"] as const) {
        const v = discardRaw[key]
        if (v === undefined) continue
        if (!Array.isArray(v) || v.length === 0) {
          issues.push(fail(`${discardPath}.${key}`, `${key} must be a non-empty array of card defIds (an empty array would forbid/allow nothing while looking like a constraint)`))
          continue
        }
        v.forEach((id, i) => {
          if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
            issues.push(fail(`${discardPath}.${key}[${i}]`, `card defId must be a positive integer (got ${typeLabelOf(id)})`))
          } else if (!deckCards.has(id)) {
            issues.push(fail(`${discardPath}.${key}[${i}]`, `card ${id} not in deck — elemental tuning can only discard a card you actually hold`, true))
          }
        })
      }
      for (const key of ["allow_tags", "forbid_tags"] as const) {
        const v = discardRaw[key]
        if (v === undefined) continue
        if (!Array.isArray(v) || v.length === 0) {
          issues.push(fail(`${discardPath}.${key}`, `${key} must be a non-empty array of tag tokens`))
          continue
        }
        v.forEach((tag, i) => {
          if (typeof tag !== "string" || tag.length === 0) {
            issues.push(fail(`${discardPath}.${key}[${i}]`, `${key} entries must be non-empty strings (tag tokens, matched case-insensitively)`))
          } else if (charCtx !== undefined && charCtx.vocab !== null && !charCtx.vocab.entityTags.has(tag.toLowerCase())) {
            issues.push(fail(`${discardPath}.${key}[${i}]`, `unknown tag "${tag}": no entity definition carries that tag, so this discard constraint can never be satisfied (write the exact lowercase tag token from the deck detail, e.g. item / food / talent / artifact)`))
          }
        })
      }
      if (discardRaw.duplicates_only !== undefined && typeof discardRaw.duplicates_only !== "boolean") {
        issues.push(fail(`${discardPath}.duplicates_only`, `duplicates_only must be a boolean (got ${typeLabelOf(discardRaw.duplicates_only)}) — the leg only fires on true`))
      }
      const prefer = discardRaw.prefer
      if (prefer !== undefined) {
        if (!Array.isArray(prefer) || prefer.length === 0) {
          issues.push(fail(`${discardPath}.prefer`, `prefer must be a non-empty array of card defIds and/or "*" (the wildcard stands for "any other discardable card")`))
        } else {
          prefer.forEach((entry, i) => {
            if (entry === "*") return
            if (typeof entry !== "number" || !Number.isInteger(entry) || entry <= 0) {
              issues.push(fail(`${discardPath}.prefer[${i}]`, `prefer entries must be card defIds or the string "*" (got ${typeLabelOf(entry)}) — do not quote numeric ids`))
            } else if (!deckCards.has(entry)) {
              issues.push(fail(`${discardPath}.prefer[${i}]`, `card ${entry} not in deck — you can only name cards you can hold`, true))
            }
          })
        }
      }
    }
  }
  // L1-3/L1-5 K1b：`then.scoreWeights`（加权 tie-break 声明；仅声明时生效）。
  // 判据 = 纯**增量可选**：缺省 ⇒ 整块 no-op（旧计划零 issue/warning delta）。
  // 三层：① 形态（普通对象，非数组）；② 闭子键集；③ 逐键类型/范围。
  // 类型腿是硬 issue 的理由 = 运行时对畸形值只会静默降级（非有限权重按兜底值/0 处理）
  // ⇒ 作者的意图与产物行为不一致，正是本键要消灭的失败模式（同 discard 的纪律）。
  const scoreWeightsRaw = thenRaw.scoreWeights
  if (scoreWeightsRaw !== undefined) {
    const swPath = `${thenPath}.scoreWeights`
    if (scoreWeightsRaw === null || typeof scoreWeightsRaw !== "object" || Array.isArray(scoreWeightsRaw)) {
      issues.push(fail(swPath, `scoreWeights must be an object {damage?, cost?, clamp?, killBonus?, feature?} (got ${typeLabelOf(scoreWeightsRaw)})`))
    } else {
      const sw = scoreWeightsRaw as Record<string, unknown>
      for (const key of Object.keys(sw)) {
        if (!SCORE_WEIGHTS_KEYS.has(key)) {
          issues.push(fail(`${swPath}.${key}`, `unknown scoreWeights object key: ${key} (allowed object keys: ${[...SCORE_WEIGHTS_KEYS].join(" / ")}); feature names such as preview_damage / kills belong only in scoreWeights.feature[].name — this plan is rejected, the key is not ignored`))
        }
      }
      for (const key of ["damage", "cost", "killBonus"] as const) {
        const value = sw[key]
        if (value === undefined) continue
        if (typeof value !== "number" || !Number.isFinite(value)) {
          issues.push(fail(`${swPath}.${key}`, `${key} must be a finite number (got ${typeLabelOf(value)}) — the runtime tie-break silently falls back to that feature's default (damage 1, cost / killBonus 0) instead of your declared value`))
        }
      }
      if (sw.clamp !== undefined && typeof sw.clamp !== "boolean") {
        issues.push(fail(`${swPath}.clamp`, `clamp must be a boolean (got ${typeLabelOf(sw.clamp)}) — only true switches the damage/kill features to the HP-clamped reading`))
      }
      const feature = sw.feature
      if (feature !== undefined) {
        if (!Array.isArray(feature) || feature.length === 0) {
          issues.push(fail(`${swPath}.feature`, `feature must be a non-empty array of {name, weight} (an empty array would declare nothing while looking like a weighting)`))
        } else {
          feature.forEach((item, i) => {
            const itemPath = `${swPath}.feature[${i}]`
            if (item === null || typeof item !== "object" || Array.isArray(item)) {
              issues.push(fail(itemPath, `feature entries must be objects {name, weight} (got ${typeLabelOf(item)})`))
              return
            }
            const entry = item as Record<string, unknown>
            for (const key of Object.keys(entry)) {
              if (key !== "name" && key !== "weight") {
                issues.push(fail(`${itemPath}.${key}`, `unknown feature entry key: ${key} (feature entries accept name / weight only)`))
              }
            }
            if (typeof entry.name !== "string" || !(SCORE_FEATURE_NAMES as readonly string[]).includes(entry.name)) {
              issues.push(fail(`${itemPath}.name`, `unknown score feature: ${String(entry.name)} (allowed: ${SCORE_FEATURE_NAMES.join(" / ")}) — the runtime drops unknown feature names, so this term would silently vanish`))
            }
            if (typeof entry.weight !== "number" || !Number.isFinite(entry.weight)) {
              issues.push(fail(`${itemPath}.weight`, `weight must be a finite number (got ${typeLabelOf(entry.weight)})`))
            }
          })
        }
      }
    }
  }
  return true
}

function validateRule(
  rule: DecisionRuleV1,
  path: string,
  deckCards: Set<number>,
  issues: PlanValidationIssue[],
  charCtx?: WhenCharContext,
  warnings?: PlanValidationIssue[],
  sequenceFields = true,
  usage: PlanFlagUsage = emptyFlagUsage(),
): void {
  // M3 成员守卫：规则成员必须是普通对象（`rules[i] = null` / 字符串 / 数组此前会在
  // 下面的 priority / when / then 访问处抛 TypeError）。形态非法即整条跳过——
  // 后续逐字段 issue 没有意义。
  if (!isPlainObject(rule)) {
    issues.push(fail(path, `rule must be an object {priority, then, reason} (got ${typeLabelOf(rule)})`))
    return
  }
  if (charCtx?.strictRaw) checkKeys(rule, path, ["priority", "when", "then", "reason", "sets", "setsTurn", "insertBefore", "thenFallbacks"], issues)
  if (typeof rule.priority !== "number" || !Number.isFinite(rule.priority)) {
    issues.push(fail(`${path}.priority`, "priority must be a finite number", true))
  }
  if (rule.insertBefore !== undefined) {
    if (path.startsWith("reflexRules[")) {
      issues.push(fail(`${path}.insertBefore`, "insertBefore is not supported on reflexRules: Tier 0 rules always precede every script, intent-local, phase and global-default rule"))
    } else if (path.startsWith("intents[")) {
      issues.push(fail(`${path}.insertBefore`, "insertBefore is only supported on floor rules (rules[] / phases[].rules[]), not on intents[].rules[] — intent local rules already run local-first while their intent is active"))
    } else if (typeof rule.insertBefore !== "string" || !INSERT_BEFORE_RE.test(rule.insertBefore)) {
      issues.push(fail(`${path}.insertBefore`, `insertBefore must be "global:<priority>", "phase:<phaseId>:<priority>", or "intent:<intentId>:<priority>" (got ${JSON.stringify(rule.insertBefore)})`))
    } else if (charCtx?.unknownOpponent) {
      warnings?.push(fail(`${path}.insertBefore`, "insertBefore only applies to Single-layer rules in a two-layer portfolio and has no effect in a General (unknown_deck) plan"))
    }
  }
  validateWhen(rule.when, `${path}.when`, issues, charCtx, warnings, sequenceFields, usage)
  validateFlagKeys(rule, path, issues, sequenceFields, usage)
  // then 子句（#16 的单一实现）：形态非法 ⇒ 与抽取前一样**提前返回**（跳过 reason 检查）
  if (!validateThenSpec(rule.then, `${path}.then`, deckCards, issues, charCtx, warnings, rule.when)) return
  validateThenFallbacks(rule, path, deckCards, issues, charCtx, warnings, sequenceFields, usage)
  if (typeof rule.reason !== "string" || rule.reason.length === 0) {
    issues.push(fail(`${path}.reason`, "reason is required (enters trace & reflection attribution)"))
  }
}

function checkPriorityUniqueness(rules: readonly DecisionRuleV1[], path: string, issues: PlanValidationIssue[]): void {
  const seen = new Map<number, number>()
  rules.forEach((r, i) => {
    // M3：畸形成员（null / 标量 / 数组）由 validateRule 报"rule must be an object"，
    // 这里跳过，避免在 r.priority 处抛错；非有限数不参与唯一性（否则多条畸形规则会
    // 因共享 `undefined` 键产生一串假"duplicate priority"噪声，priority 类型由
    // validateRule 单独报）。
    if (!isPlainObject(r) || typeof r.priority !== "number" || !Number.isFinite(r.priority)) return
    const prev = seen.get(r.priority)
    if (prev !== undefined) {
      issues.push(fail(`${path}[${i}].priority`, `duplicate priority ${r.priority} (first at index ${prev})`, true))
    }
    seen.set(r.priority, i)
  })
}

/** GamePlanV2 的 Tier 0 规则复用普通决策规则的完整结构与字段白名单。 */
function validateReflexRules(
  rawRules: unknown,
  deckCards: Set<number>,
  issues: PlanValidationIssue[],
  charCtx: WhenCharContext,
  warnings: PlanValidationIssue[],
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): number {
  if (rawRules === undefined) return 0
  if (!Array.isArray(rawRules)) {
    issues.push(fail("reflexRules", "reflexRules must be an array (possibly empty)"))
    return 0
  }
  const rules = rawRules as DecisionRuleV1[]
  rules.forEach((rule, index) => validateRule(rule, `reflexRules[${index}]`, deckCards, issues, charCtx, warnings, sequenceFields, usage))
  checkPriorityUniqueness(rules, "reflexRules", issues)
  return rules.length
}

// ── 决策面单元（零规则闸 / 近退化判据 / 纯壳 warning 的单一来源）─────────────────
//
// 「决策面单元」= 一条能在某个决策点给出候选动作的声明：三种形态的规则
// （`rules` / `phases[].rules` / `intents[].rules`）**与 V2 的脚本步**
// （`intents[].script.steps[]`——运行时脚本整体前置在该意图的局部链之前，步的 `then`
// 就是候选动作来源，见 game-plan-v2.ts 的 `PlanIntentV2.script` 注记）。
//
// 为什么必须同源：三处判据此前各自只数自己看到的规则，同一棵**纯脚本树**于是同时
// 被判成「零规则」（#11 空计划闸）与「决策面 0 条单元」（近退化判据漏报），脚本驱动的
// 意图还会被 #7 报成 "nothing can be evaluated"。三处现在共用本节的判据
// （`decisionSurfaceUnitsOf` / `actionableScriptStepsOf` / `isUnconditionalCondition`）。
//
// 判据刻意是**结构**的（不看数值、不查牌表），且与既有零规则闸逐字节同口径：
// - **规则**：数组里的每个成员都算（畸形成员也算）——零规则闸的既有口径就是数数组长度，
//   改成「只数合法规则」会把畸形 JSON 的反馈从「零规则」变成沉默；
// - **脚本步**：必须是对象且 `then` 是对象。缺 `then` 的步产不出任何动作（#16 已单独报
//   issue）、空 `steps` 数组同理 ⇒ 都不算政策面（空 / 无用的兜底不放水）。
interface DecisionSurfaceUnit {
  /** 带条件（规则 = `when` 非空；脚本步 = `checkpoint` 非空） */
  conditional: boolean
  /** `then.action_case`（非字符串 ⇒ ""，与旧近退化判据逐字节同口径） */
  actionCase: string
}

/**
 * `when` / `checkpoint` 是否「无条件」：缺省或空数组。
 * 非数组的畸形值按**带条件**保守处理（与旧近退化判据同口径——不因畸形多报近退化）。
 */
function isUnconditionalCondition(when: unknown): boolean {
  return when === undefined || (Array.isArray(when) && when.length === 0)
}

/** `then.action_case` 的机械读取（非字符串 ⇒ ""） */
function actionCaseOf(then: unknown): string {
  const actionCase = (then as { action_case?: unknown } | null | undefined)?.action_case
  return typeof actionCase === "string" ? actionCase : ""
}

/** 规则 → 决策面单元（global / phase / intent 局部共用；畸形成员按「无条件 + 空动作」计） */
function decisionUnitOfRule(rule: unknown): DecisionSurfaceUnit {
  const r = rule as { when?: unknown; then?: unknown } | null
  return { conditional: !isUnconditionalCondition(r?.when), actionCase: actionCaseOf(r?.then) }
}

/** 脚本步 → 决策面单元（调用方已保证 `then` 是对象） */
function decisionUnitOfStep(step: Record<string, unknown>): DecisionSurfaceUnit {
  return { conditional: !isUnconditionalCondition(step.checkpoint), actionCase: actionCaseOf(step.then) }
}

/**
 * 单个意图里「可给出动作」的脚本步：`#14` 允许 `steps` 里出现畸形成员（由 #14 报 issue），
 * 这里只取能产出动作的那些（对象 + `then` 对象）。
 */
function actionableScriptStepsOf(intent: unknown): Array<Record<string, unknown>> {
  const script = isPlainObject(intent) ? intent.script : undefined
  if (!isPlainObject(script)) return []
  const steps = script.steps
  if (!Array.isArray(steps)) return []
  return steps.filter((step): step is Record<string, unknown> => isPlainObject(step) && isPlainObject(step.then))
}

/**
 * 计划的决策面单元（规则三种形态 + 脚本步）。
 *
 * `scriptSteps` 只在意图脚本真的**生效**时传 true（V2 且 `optionSequences !== false`）：
 * off 臂把 `script` 按未知键拒收（#21），那里脚本不是可执行面，不能算进政策面
 * （否则 off 臂的纯脚本树会绕过零规则闸）。
 */
function decisionSurfaceUnitsOf(
  plan: GamePlanV1 | GamePlanV2,
  opts: { scriptSteps: boolean },
): DecisionSurfaceUnit[] {
  const units: DecisionSurfaceUnit[] = []
  const appendRules = (list: unknown): void => {
    if (!Array.isArray(list)) return
    for (const rule of list) units.push(decisionUnitOfRule(rule))
  }
  if (plan.version === "GamePlanV2") appendRules((plan as { reflexRules?: unknown }).reflexRules)
  appendRules((plan as { rules?: unknown }).rules)
  const phases = (plan as { phases?: unknown }).phases
  if (Array.isArray(phases)) {
    for (const phase of phases) appendRules(isPlainObject(phase) ? phase.rules : undefined)
  }
  // `intents` 只在 V2 生效（判别键 = version；V1 即便误带 intents 键也不进入本块，
  // 与 validateGamePlan 的 `intentCount` 判据逐字节同口径）。
  const intents = plan.version === "GamePlanV2" ? (plan as { intents?: unknown }).intents : undefined
  if (Array.isArray(intents)) {
    for (const intent of intents) {
      if (!isPlainObject(intent)) continue
      appendRules(intent.rules)
      if (!opts.scriptSteps) continue
      for (const step of actionableScriptStepsOf(intent)) units.push(decisionUnitOfStep(step))
    }
  }
  return units
}

/** 计划的脚本步单元数（零规则闸用；判据与 {@link decisionSurfaceUnitsOf} 同源） */
function scriptStepUnitCountOf(intents: unknown): number {
  if (!Array.isArray(intents)) return 0
  return intents.reduce<number>((n, intent) => n + actionableScriptStepsOf(intent).length, 0)
}

/**
 * 方案 B P1（2026-09-30 intent option sequences）：`intent.script` 的校验
 * （§3.5 的 #13 / #14 / #15 / #16 / #17 / #18 / #19 + #20a + §8.2 的步数闸）。
 *
 * 只在 `optionSequences !== false` 时被调用（off 臂在调用点按未知键拒收 = #21）。
 * `rawScript === undefined` ⇒ 整块 no-op（无脚本的计划零 issue/warning delta ⇒
 * 既有 issue 序列逐字节不变，B-1 的第二条保险）。
 *
 * 逐条口径：
 * - **#13** 形状 + 键面封闭（P1 只有 `steps`；`after_exhausted` 是**未知键**）——
 *   拒绝未知键而不是静默忽略，理由与 `fields-lint` 的"整组跳过"相反：脚本写歪就是
 *   静默 no-op（§8.2 缓解 ③），必须变成可读 issue；
 * - **#14** `steps` 非空数组 + 每步对象 + 步键面封闭（`priority` 专门给一条指向
 *   "数组序即执行序"的文案）；
 * - **#15** 步 `id` charset（禁 `:`，理由同 #1：它是 `intent:<id>:script:<k>` 的分隔符）
 *   + 脚本内唯一；
 * - **#16** 步 `then` 走 `validateThenSpec`（与 `DecisionRuleV1.then` **完全同一实现**）；
 * - **#17** `checkpoint` 走 `validateWhen`（同一封闭字段集 / 同一 `PlanFlagUsage` 账本
 *   ⇒ flag 引用照进"referenced-never-set"警告通道）；
 * - **#18** 策略值封闭集（**P1 收窄为只接受 `abort`**；缺省 = abort 合法）；
 * - **#19** `reason` 非空（与 `DecisionRuleV1.reason` 同款文案）；
 * - **#20a**（warning）`steps.length > horizon.max` ⇒ 尾部**有跑不到的风险**（不是结构性
 *   不可达）：`horizon.max` 数的是**意图存活期间消费的动作数**（含全局/相位规则选出的动作），
 *   而步可以**不消费动作**地被跳过（§3.3 的 next-step / skip-step）⇒ ① 每步都落地时尾部
 *   确实跑不到；② 早期步被跳过时尾部仍可运行。两个方向都不确定 ⇒ **只能是非阻断 warning**，
 *   文案必须写成条件式（旧文案"force-exits before the tail can run"断言了确定性，误读）；
 * - 步数闸（§8.2 定案）：`> 4` warning（提示"拆成两个意图 + 一条 next 边"）、
 *   `> 8` hard error。两者都无动作消费语义依赖，纯静态。
 */
function validateIntentScript(
  rawScript: unknown,
  path: string,
  horizonMax: number | undefined,
  deckCards: Set<number>,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
  charCtx: WhenCharContext | undefined,
  sequenceFields: boolean,
  usage: PlanFlagUsage,
): void {
  if (rawScript === undefined) return
  // #13：形状 + 键面
  if (!isPlainObject(rawScript)) {
    issues.push(fail(path, `script must be an object {steps} (got ${typeLabelOf(rawScript)})`))
    return
  }
  const script = rawScript as Record<string, unknown>
  for (const key of Object.keys(script)) {
    if (SCRIPT_KEYS.has(key)) continue
    issues.push(fail(`${path}.${key}`, `unknown key: ${key} (script accepts steps / after_exhausted only)`))
  }
  // #18（after_exhausted 腿，P2）：值域封闭 {fallback-to-rules, restart}；缺省 = fallback-to-rules
  const afterExhausted = script.after_exhausted
  if (afterExhausted !== undefined && (typeof afterExhausted !== "string" || !SCRIPT_AFTER_EXHAUSTED.has(afterExhausted))) {
    issues.push(fail(`${path}.after_exhausted`, `unknown after_exhausted: ${String(afterExhausted)} (allowed: fallback-to-rules / restart; omit the key for fallback-to-rules)`))
  }
  // #14：非空数组
  const rawSteps = script.steps
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    issues.push(fail(`${path}.steps`, "script.steps must be a non-empty array (an empty script is a no-op — omit the key instead)"))
    return
  }
  // §8.2 步数闸（>4 warning / >8 hard error）
  if (rawSteps.length > SCRIPT_STEPS_MAX) {
    issues.push(fail(`${path}.steps`, `script has ${rawSteps.length} steps (hard limit ${SCRIPT_STEPS_MAX}): split the line into two intents connected by a next edge`))
  } else if (rawSteps.length > SCRIPT_STEPS_WARN) {
    warnings.push(fail(`${path}.steps`, `script has ${rawSteps.length} steps (more than ${SCRIPT_STEPS_WARN}): prefer splitting the line into two intents connected by a next edge — every step is a promise that its own checkpoint must be able to observe`))
  }
  const seenIds = new Map<string, number>()
  rawSteps.forEach((rawStep, k) => {
    const sp = `${path}.steps[${k}]`
    if (!isPlainObject(rawStep)) {
      issues.push(fail(sp, `script step must be an object {id?, checkpoint?, then, reason} (got ${typeLabelOf(rawStep)})`))
      return
    }
    const step = rawStep as Record<string, unknown>
    for (const key of Object.keys(step)) {
      if (SCRIPT_STEP_KEYS.has(key)) continue
      issues.push(fail(`${sp}.${key}`, key === "priority"
        ? "unknown key: priority (script steps are executed in array order; there is no priority)"
        : `unknown key: ${key} (script steps accept id / checkpoint / then / reason / on_step_miss / on_checkpoint_fail)`))
    }
    // #15：步 id（charset 同 intent id；脚本内唯一）
    const id = step.id
    if (id !== undefined) {
      if (typeof id !== "string" || id.length === 0 || !INTENT_ID_RE.test(id)) {
        issues.push(fail(`${sp}.id`, "script step id only allows [A-Za-z0-9_-] (a ':' would break ruleRef parsing: intent:<id>:script:<k>)"))
      } else if (seenIds.has(id)) {
        issues.push(fail(`${sp}.id`, `duplicate script step id: ${id} (first at index ${seenIds.get(id)}; step ids must be unique within the script)`))
      } else {
        seenIds.set(id, k)
      }
    }
    // #18：策略值（P2 全开；**逐键**封闭集，两个集合不对称）
    for (const [key, allowed, allowedText] of [
      ["on_step_miss", SCRIPT_ON_STEP_MISS, SCRIPT_ON_STEP_MISS_ALLOWED],
      ["on_checkpoint_fail", SCRIPT_ON_CHECKPOINT_FAIL, SCRIPT_ON_CHECKPOINT_FAIL_ALLOWED],
    ] as const) {
      const value = step[key]
      if (value === undefined) continue
      if (typeof value !== "string" || !allowed.has(value)) {
        issues.push(fail(`${sp}.${key}`, `unknown ${key}: ${String(value)} (allowed: ${allowedText})`))
      }
    }
    // #17：checkpoint = 同一 when 通道（同一封闭字段集 + 同一 flag 账本）
    validateWhen(
      step.checkpoint as WhenConditionV1[] | undefined,
      `${sp}.checkpoint`, issues, charCtx, warnings, sequenceFields, usage, "checkpoint",
    )
    // #16：then = 与 DecisionRuleV1.then 完全同一实现（路径 = <step>.then）
    validateThenSpec(step.then as DecisionRuleV1["then"] | undefined, `${sp}.then`, deckCards, issues, charCtx, warnings, step.checkpoint as WhenConditionV1[] | undefined)
    // #19：reason 非空（与规则同款文案；不因 then 形态非法而跳过——脚本步的 reason
    // 是独立键，缺失时同样需要作者补齐）
    if (typeof step.reason !== "string" || step.reason.length === 0) {
      issues.push(fail(`${sp}.reason`, "reason is required (enters trace & reflection attribution)"))
    }
  })
  // #20a（warning，非阻断）：尾部有跑不到的风险（条件式——见函数头注的口径）。
  // 动作数是整数、运行时判 `actionsSinceEntry >= max`，故 `max` 非整数时实际的强制退出点是
  // `ceil(max)`（max=2.5 ⇒ 第 3 个动作前退出；写成 raw 比较会按 2.5 个动作算尾部步数）。
  const horizonCap = horizonMax === undefined ? undefined : Math.ceil(horizonMax)
  if (horizonCap !== undefined && rawSteps.length > horizonCap) {
    const tail = rawSteps.length - horizonCap
    warnings.push(fail(`${path}.steps`, `script has ${rawSteps.length} steps but horizon.max is ${horizonMax}: horizon.max caps the actions consumed while this intent is active, so if every step lands as an action the last ${tail} step(s) can never run — skipped steps do not consume actions, so this is a warning, not an error (raise horizon.max to at least ${rawSteps.length} or shorten the script)`))
  }
  // #20b（warning，非阻断，P2）：某步（非末步）declareEnd ⇒ 本回合在此结束，其余步只能等下一回合
  // （declareEnd 无每回合次数上限；"提前收官"会静默吞掉脚本尾部——§6.3 的写作纪律要它显式）
  rawSteps.forEach((rawStep, k) => {
    if (k >= rawSteps.length - 1 || !isPlainObject(rawStep)) return
    const then = (rawStep as { then?: unknown }).then
    if (!isPlainObject(then)) return
    if ((then as { action_case?: unknown }).action_case !== "declareEnd") return
    warnings.push(fail(`${path}.steps[${k}].then.action_case`, `script step ${k} declares end before step ${rawSteps.length - 1}: the round ends here and the remaining steps can only run next round (declareEnd has no per-turn cap of its own)`))
  })
  // #20d（warning，非阻断，P2）：after_exhausted = "restart" 且意图无 horizon.max ⇒ 无限循环风险
  // （horizon.max 是唯一的动作数硬顶；restart 会把游标归零重跑，没有硬顶就能一直循环——
  //  注意这不是死循环：每个决策点仍要消费动作/交回局部链，但"脚本永远不耗尽"会掩盖意图的退出面。
  //  文案写"意图存活期间一直重跑"而不是"forever"：意图仍可经 success/fail/interrupt/边退出。）
  if (afterExhausted === "restart" && horizonMax === undefined) {
    warnings.push(fail(`${path}.after_exhausted`, "after_exhausted is \"restart\" but this intent has no horizon.max: the script wraps around and re-runs for as long as the intent stays active, and nothing caps the intent's action count — add horizon.max (it is the only hard cap) or use the default fallback-to-rules"))
  }
}

/**
 * 方案 B P1：`intent.script` 的**结构腿**（无 ctx；`intentStructuralIssues` 专用，§8.3）。
 *
 * 与 `validateIntentScript` 的关系：**不共用实现**（后者要维持 V2 issue 序列与文案的
 * 完整形态、且需要牌表/词表 ctx），但共用同一批常量与判据（`SCRIPT_KEYS` /
 * `SCRIPT_STEP_KEYS` / `SCRIPT_STEPS_MAX` / `SCRIPT_ON_*` / `INTENT_ID_RE` / `ACTION_CASES`），
 * 避免口径漂移——与 `intentStructuralIssues` 对 `validateIntents` 的既有分工同一手法。
 * 这里只查「不需要牌表」的结构不变量：键面 / 形状 / 步数 / id / 策略值 / reason /
 * `then.action_case` 闭集。`optionSequences` 语义与完整校验一致（**P1 恒 on**：patch 层
 * 不接该旗标；off 臂的拒收是 author/reflect/validate 三处 CLI 的装载面的事）。
 */
function scriptStructuralIssues(intent: Record<string, unknown>, index: number, out: string[]): void {
  const rawScript = intent.script
  if (rawScript === undefined) return
  const p = `intents[${index}].script`
  if (rawScript === null || typeof rawScript !== "object" || Array.isArray(rawScript)) {
    out.push(`${p} must be an object {steps}`)
    return
  }
  const script = rawScript as Record<string, unknown>
  for (const key of Object.keys(script)) {
    if (!SCRIPT_KEYS.has(key)) {
      out.push(`${p}.${key} is unknown (script accepts steps / after_exhausted only)`)
    }
  }
  // #18（after_exhausted 腿，P2）：与完整校验同判据、同文案
  const afterExhausted = script.after_exhausted
  if (afterExhausted !== undefined && (typeof afterExhausted !== "string" || !SCRIPT_AFTER_EXHAUSTED.has(afterExhausted))) {
    out.push(`${p}.after_exhausted is unknown: ${String(afterExhausted)} (allowed: fallback-to-rules / restart)`)
  }
  const rawSteps = script.steps
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    out.push(`${p}.steps must be a non-empty array`)
    return
  }
  if (rawSteps.length > SCRIPT_STEPS_MAX) {
    out.push(`${p}.steps has ${rawSteps.length} steps (hard limit ${SCRIPT_STEPS_MAX}: split the line into two intents connected by a next edge)`)
  }
  const seenIds = new Set<string>()
  rawSteps.forEach((rawStep, k) => {
    const sp = `${p}.steps[${k}]`
    if (rawStep === null || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      out.push(`${sp} must be an object {id?, checkpoint?, then, reason}`)
      return
    }
    const step = rawStep as Record<string, unknown>
    for (const key of Object.keys(step)) {
      if (!SCRIPT_STEP_KEYS.has(key)) {
        out.push(`${sp}.${key} is unknown (allowed: id / checkpoint / then / reason / on_step_miss / on_checkpoint_fail)`)
      }
    }
    const id = step.id
    if (id !== undefined) {
      if (typeof id !== "string" || id.length === 0 || !INTENT_ID_RE.test(id)) {
        out.push(`${sp}.id is invalid: ${String(id)} (charset [A-Za-z0-9_-], ':' forbidden)`)
      } else if (seenIds.has(id)) {
        out.push(`${sp}.id is duplicated: ${id} (step ids must be unique within the script)`)
      } else {
        seenIds.add(id)
      }
    }
    for (const [key, allowed, allowedText] of [
      ["on_step_miss", SCRIPT_ON_STEP_MISS, SCRIPT_ON_STEP_MISS_ALLOWED],
      ["on_checkpoint_fail", SCRIPT_ON_CHECKPOINT_FAIL, SCRIPT_ON_CHECKPOINT_FAIL_ALLOWED],
    ] as const) {
      const value = step[key]
      if (value === undefined) continue
      if (typeof value !== "string" || !allowed.has(value)) {
        out.push(`${sp}.${key} is unknown: ${String(value)} (allowed: ${allowedText})`)
      }
    }
    if (typeof step.reason !== "string" || step.reason.length === 0) {
      out.push(`${sp}.reason is required (enters trace & reflection attribution)`)
    }
    const then = step.then
    if (then === null || typeof then !== "object" || Array.isArray(then)) {
      out.push(`${sp}.then is required`)
      return
    }
    const actionCase = (then as { action_case?: unknown }).action_case
    if (!ACTION_CASES.has(actionCase as never)) {
      out.push(`${sp}.then.action_case is unknown: ${String(actionCase)}`)
    }
  })
}

// ── GamePlanV2 intent 层校验（§3.4 规则 #1–#12；仅 version === "GamePlanV2" 时执行）──
// V1 计划从不进入本块（判别键 = version 字段），因此 V1 的 issue/warning 序列逐字节不变。
// 规则编号与设计文档 §3.4 的表一一对应：
//   #1 id charset + 唯一 · #2 边闭合性 · #3 同源边 priority 唯一 · #4 至多一个恒真入口
//   #5 entry_priority 唯一 · #6 horizon 界限 · #7（warning）判定/horizon 必须与边或局部规则并存
//   #8 kind ∈ IntentKindV2 · #9 局部规则走同一 validateRule · #10 条件白名单天然排除意图运行时
//   状态（由 validateWhen → isKnownPlanField 保证，见测试） · #11 空计划闸扩展
//   #12（P3 增量，D-b）evidence.source 闭词表 / evidence.confidence ∈ [0,1]

/** 规则 #3：同源边 priority 唯一（仲裁必须全序，否则行为落在数组顺序上） */
function checkEdgePriorityUniqueness(edges: readonly IntentEdgeV2[], path: string, issues: PlanValidationIssue[]): void {
  const seen = new Map<number, number>()
  edges.forEach((e, i) => {
    if (typeof e?.priority !== "number") return
    const prev = seen.get(e.priority)
    if (prev !== undefined) {
      issues.push(fail(`${path}[${i}].priority`, `duplicate edge priority ${e.priority} (first at index ${prev}; edges of the same intent must have a total order)`, true))
    }
    seen.set(e.priority, i)
  })
}

/** 规则 #5：entry_priority 全计划唯一（多入口仲裁必须全序） */
function checkEntryPriorityUniqueness(intents: readonly PlanIntentV2[], issues: PlanValidationIssue[]): void {
  const seen = new Map<number, number>()
  intents.forEach((intent, i) => {
    const p = intent?.entry_priority
    if (typeof p !== "number") return
    const prev = seen.get(p)
    if (prev !== undefined) {
      issues.push(fail(`intents[${i}].entry_priority`, `duplicate entry_priority ${p} (first at index ${prev}; entry arbitration must be a total order, otherwise behaviour follows array order)`, true))
    }
    seen.set(p, i)
  })
}

/**
 * V2 intent 层校验（§3.4 #1–#11）。返回「各意图局部规则」总数（#11 空计划闸用）。
 * 入参放宽到 unknown：intents 可能完全不是数组（LLM 常见形态），需给出可读 issue 而不是抛错。
 */
function validateIntents(
  rawIntents: unknown,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
  deckCards: Set<number>,
  charCtx: WhenCharContext,
  sequenceFields: boolean,
  usage: PlanFlagUsage,
  optionSequences = true,
): number {
  if (rawIntents === undefined) return 0
  if (!Array.isArray(rawIntents)) {
    issues.push(fail("intents", "intents must be an array (possibly empty)"))
    return 0
  }
  const list = rawIntents as unknown[]
  // #1：结构 + id 非空 / charset / 全计划唯一
  const entries: Array<{ intent: PlanIntentV2 | null; index: number }> = []
  const seenIds = new Map<string, number>()
  /** 重复出现的 id（F14：文案消歧用；重复 id 本身已单独报 issue） */
  const dupIds = new Set<string>()
  list.forEach((raw, i) => {
    const p = `intents[${i}]`
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push(fail(p, "intent must be an object"))
      entries.push({ intent: null, index: i })
      return
    }
    const intent = raw as PlanIntentV2
    entries.push({ intent, index: i })
    const id = (raw as { id?: unknown }).id
    if (typeof id !== "string" || id.length === 0) {
      issues.push(fail(`${p}.id`, "missing intent id (required, globally unique within the plan)"))
      return
    }
    const prev = seenIds.get(id)
    if (prev !== undefined) {
      issues.push(fail(`${p}.id`, `duplicate intent id: ${id} (first at index ${prev})`))
      dupIds.add(id)
    } else {
      seenIds.set(id, i)
    }
    if (!INTENT_ID_RE.test(id)) {
      issues.push(fail(`${p}.id`, "intent id only allows [A-Za-z0-9_-] (a ':' would break ruleRef parsing: intent:<id>:global:<priority>)", true))
    }
  })
  const idSet = new Set(seenIds.keys())
  const intents = entries.map((e) => e.intent).filter((v): v is PlanIntentV2 => v !== null)
  /**
   * 意图指代标签（带引号，可直接嵌进 issue 文案）。id 合法且**唯一**时 = `"<id>"`
   * （与旧文案逐字节一致）；id 缺失 = `#<index>`；id 重复（F14，2026-09-20）追加数组
   * 下标消歧 —— 否则 #4 会输出 `intent "a" is shadowed by intent "a"` 这类零信息文案
   * （两个不同的意图对象被同一标签指代）。
   */
  const labelOf = (e: { intent: PlanIntentV2 | null; index: number }): string => {
    const id = typeof e.intent?.id === "string" && e.intent.id.length > 0 ? e.intent.id : null
    if (id === null) return `#${e.index}`
    return dupIds.has(id) ? `"${id}" (intents[${e.index}])` : `"${id}"`
  }

  let intentRuleCount = 0
  entries.forEach((entry) => {
    const intent = entry.intent
    if (intent === null) return
    const p = `intents[${entry.index}]`
    // #8：kind 闭词表（不参与执行，仅标注）
    if (intent.kind !== undefined && !INTENT_KINDS.has(intent.kind)) {
      issues.push(fail(`${p}.kind`, `unknown intent kind: ${String(intent.kind)} (allowed: setup/pivot/convert/burst/survive/exit)`))
    }
    // ── V4 表达力扩展（增量可选键；省略 ⇒ 旧计划零影响）──────────────────────
    // 阶段类别：闭词表。纯标注，供阶段三的「通用层意图必须覆盖 opening/convert/close」
    // 静态检查读取；本阶段只判取值域（不做覆盖度检查，那是阶段三的提示词与结构校验）。
    if (intent.phaseClass !== undefined && !INTENT_PHASE_CLASSES.has(intent.phaseClass)) {
      issues.push(fail(`${p}.phaseClass`, `unknown phaseClass: ${String(intent.phaseClass)} (allowed: opening / convert / close — the closed stage vocabulary the V4 stage-coverage check reads)`))
    }
    // 抢先手早结束开关：boolean。运行时求解器（turn-solver 模块三）消费本键做闸，缺省 false。
    if (intent.allowEarlyEndForInitiative !== undefined && typeof intent.allowEarlyEndForInitiative !== "boolean") {
      issues.push(fail(`${p}.allowEarlyEndForInitiative`, `must be a boolean (got ${typeLabelOf(intent.allowEarlyEndForInitiative)})`))
    }
    // 意图级手牌策略：与顶层 handPolicy **同一实现**（只换路径前缀）
    validateHandPolicy((intent as { handPolicy?: unknown }).handPolicy, `${p}.handPolicy`, issues, warnings, deckCards, charCtx, sequenceFields, usage)
    // F11（2026-09-20）：`label` 此前无类型校验——它进 trace / prompt 渲染，
    // 非字符串会以 `[object Object]` 一类形态漏进人读产物。
    if (intent.label !== undefined && typeof intent.label !== "string") {
      issues.push(fail(`${p}.label`, `intent label must be a string (got ${typeLabelOf(intent.label)}) — it is rendered into the trace and the prompt`))
    }
    // #12（P3 增量，D-b）：evidence 溯源键——source 闭词表（后两值为 schema 预留）、
    // confidence 必须是 [0,1] 有限数。硬校验（既有 V2 计划无 evidence 键 ⇒ 零影响；
    // V1 计划从不进入本块）。
    if (intent.evidence !== undefined) {
      const ev = intent.evidence as unknown
      if (ev === null || typeof ev !== "object" || Array.isArray(ev)) {
        issues.push(fail(`${p}.evidence`, "evidence must be an object {source, confidence?}"))
      } else {
        const src = (ev as { source?: unknown }).source
        if (typeof src !== "string" || !EVIDENCE_SOURCES.has(src as never)) {
          issues.push(fail(`${p}.evidence.source`, `unknown evidence.source: ${String(src)} (allowed: author / skeleton / self_play_cluster / combat_window — the latter two are reserved provenance values, no v2.0 producer exists)`))
        }
        const conf = (ev as { confidence?: unknown }).confidence
        if (conf !== undefined && (typeof conf !== "number" || !Number.isFinite(conf) || conf < 0 || conf > 1)) {
          issues.push(fail(`${p}.evidence.confidence`, `evidence.confidence must be a finite number in [0,1] (got ${String(conf)})`))
        }
      }
    }
    // #5（类型腿）：entry_priority 必须有限数；值唯一性在全部意图收集后统一判定
    if (typeof intent.entry_priority !== "number" || !Number.isFinite(intent.entry_priority)) {
      issues.push(fail(`${p}.entry_priority`, "entry_priority must be a finite number (larger wins the multi-entry arbitration)", true))
    }
    // 入口条件：复用与 rule.when 完全相同的求值器/白名单通道
    validateWhen(intent.entry_when, `${p}.entry_when`, issues, charCtx, warnings, sequenceFields, usage, "entry_when")
    // #9：局部规则走同一 validateRule（action_case 闭集 / skill_type·skill_def_id 仅 useSkill /
    // 数字 target 归属 / card_def_id 在牌表内 / reason 非空 / sets·setsTurn 校验）
    if (intent.rules === undefined) {
      // F11（2026-09-20）：`rules` 是 schema 必填键（PlanIntentV2.rules）——缺失此前静默
      // 按 `[]` 处理，于是"意图完全没有局部规则链"这种半成品也能过闸（patch 的
      // intentStructuralIssues 结构腿同样不查，只有完整 validate 能拦）。
      issues.push(fail(`${p}.rules`, "missing intent rules (required key: declare an array, possibly empty — an intent without a local rule chain carries no policy)"))
    } else if (!Array.isArray(intent.rules)) {
      issues.push(fail(`${p}.rules`, "intent rules must be an array (possibly empty)"))
    } else {
      const localRules = Array.isArray(intent.rules) ? intent.rules : []
      localRules.forEach((rule, j) => validateRule(rule, `${p}.rules[${j}]`, deckCards, issues, charCtx, warnings, sequenceFields, usage))
      // 局部 priority 只在意图内唯一（跨作用域平票无意义：局部整体先于全局）
      checkPriorityUniqueness(localRules, `${p}.rules`, issues)
      intentRuleCount += localRules.length
    }
    // #2 + #3：声明边（条件同一通道；to 必须闭合）
    const next = (intent as { next?: unknown }).next
    if (next !== undefined && !Array.isArray(next)) {
      issues.push(fail(`${p}.next`, "next must be an array of edges"))
    } else {
      const edges = (Array.isArray(next) ? next : []) as unknown[]
      edges.forEach((rawEdge, j) => {
        const ep = `${p}.next[${j}]`
        if (rawEdge === null || typeof rawEdge !== "object" || Array.isArray(rawEdge)) {
          issues.push(fail(ep, "edge must be an object {condition, to, priority}"))
          return
        }
        const edge = rawEdge as IntentEdgeV2
        validateWhen(edge.condition, `${ep}.condition`, issues, charCtx, warnings, sequenceFields, usage, "condition")
        const to = (rawEdge as { to?: unknown }).to
        if (typeof to !== "string" || to.length === 0) {
          issues.push(fail(`${ep}.to`, "edge target (to) must be an intent id string"))
        } else if (!idSet.has(to)) {
          issues.push(fail(`${ep}.to`, `edge target "${to}" is not a declared intent id in this plan (edge closure: every next[].to must exist in intents[]; a dangling target would otherwise degrade at runtime)`))
        }
        if (typeof edge.priority !== "number" || !Number.isFinite(edge.priority)) {
          issues.push(fail(`${ep}.priority`, "edge priority must be a finite number (larger is evaluated first)", true))
        }
      })
      checkEdgePriorityUniqueness(edges as IntentEdgeV2[], `${p}.next`, issues)
    }
    // 判定条件（与入口同一通道；success 先于 fail 是运行时语义，见 §4.3）
    validateWhen(intent.success_when, `${p}.success_when`, issues, charCtx, warnings, sequenceFields, usage, "success_when")
    validateWhen(intent.fail_when, `${p}.fail_when`, issues, charCtx, warnings, sequenceFields, usage, "fail_when")
    validateWhen(intent.interrupt_when, `${p}.interrupt_when`, issues, charCtx, warnings, sequenceFields, usage, "interrupt_when")
    // #6：horizon 界限（闸语义：min 闸 success/fail，max 是硬顶；**不是**动作预算）
    if (intent.horizon !== undefined) {
      const horizon = intent.horizon as { min?: unknown; max?: unknown } | null
      if (horizon === null || typeof horizon !== "object" || Array.isArray(horizon)) {
        issues.push(fail(`${p}.horizon`, "horizon must be an object {min?, max?}"))
      } else {
        const min = horizon.min
        const max = horizon.max
        if (min !== undefined && (typeof min !== "number" || !Number.isFinite(min))) {
          issues.push(fail(`${p}.horizon.min`, "horizon.min must be a finite number"))
        } else if (typeof min === "number" && min < 0) {
          issues.push(fail(`${p}.horizon.min`, `horizon.min must be >= 0 (got ${min}; 0 means "no min gate" — it gates success/fail only, it is not an action budget)`))
        }
        if (max !== undefined && (typeof max !== "number" || !Number.isFinite(max))) {
          issues.push(fail(`${p}.horizon.max`, "horizon.max must be a finite number"))
        } else if (typeof max === "number" && max < 1) {
          issues.push(fail(`${p}.horizon.max`, `horizon.max must be >= 1 (got ${max}; it is a hard cap — the intent force-exits once that many actions were consumed)`))
        }
        if (typeof min === "number" && typeof max === "number" && Number.isFinite(min) && Number.isFinite(max) && max < min) {
          issues.push(fail(`${p}.horizon`, `horizon.max (${max}) must be >= horizon.min (${min}) — otherwise the hard exit fires before success/fail can ever be evaluated`))
        }
      }
    }
    // #7（warning）：判定/horizon 声明了，但既无局部规则、无脚本步也无出边 = 纯壳（不阻断）
    const hasRules = Array.isArray(intent.rules) && intent.rules.length > 0
    // 方案 B P2 修正：**脚本步同样是本意图的政策面**（脚本整体前置在局部链之前）。只数
    // local rules 会把「脚本驱动 + horizon 收口」的合法意图报成 "nothing can be evaluated"——
    // 那是脚本这一层出现之前的口径。空脚本 / 缺 `then` 的步不算（见 actionableScriptStepsOf）；
    // off 臂（`optionSequences === false`）同样不算——那里 script 按未知键拒收（#21），
    // 意图确实没有政策面，纯壳 warning 必须照旧报出（控制臂不放水）。
    const hasScriptSteps = optionSequences && actionableScriptStepsOf(intent).length > 0
    const hasEdges = Array.isArray(next) && next.length > 0
    const declaresVerdict = intent.horizon !== undefined
      || intent.success_when !== undefined
      || intent.fail_when !== undefined
      || intent.interrupt_when !== undefined
    if (declaresVerdict && !hasRules && !hasScriptSteps && !hasEdges) {
      // 文案只说机制（意图自己没有动作来源），不断言"什么都不能求值"：判定在每个决策点
      // 都会求值，缺的是**本意图自己的动作**（旧文案 "nothing can be evaluated" 与运行时
      // stepIntent 的 A 步矛盾，会让作者以为 success_when 失效）。
      warnings.push(fail(p, `intent ${labelOf(entry)} declares horizon/verdicts but has no local rules and no next edge — it contributes no action of its own, so its verdicts only observe the global rule chain and it cannot exit by edge (add local rules, script steps, a next edge, or drop the verdict keys)`))
    }
    // ── 方案 B P1：意图脚本（§3.5 #13–#19 + #20a + 步数闸 / #21 的 off 拒收）──
    // 位置 = 本意图既有 issue/warning 之后 ⇒ 无脚本计划的既有序列逐字节不变（B-1）。
    const rawScript = (intent as { script?: unknown }).script
    if (rawScript !== undefined) {
      if (!optionSequences) {
        // #21：off 臂按**未知键**拒收（与 sequenceFields:false 拒收 sets/anyOf 同一通道与风格）
        issues.push(fail(`${p}.script`, "unknown key: script (option sequences are off)"))
      } else {
        // #20a 的判据输入：horizon.max（形态由上面的 #6 块单独裁定；这里只读合法有限数）
        const horizonRaw = (intent as { horizon?: unknown }).horizon
        const horizonMaxRaw = isPlainObject(horizonRaw) ? (horizonRaw as { max?: unknown }).max : undefined
        const horizonMax = typeof horizonMaxRaw === "number" && Number.isFinite(horizonMaxRaw) ? horizonMaxRaw : undefined
        validateIntentScript(rawScript, `${p}.script`, horizonMax, deckCards, issues, warnings, charCtx, sequenceFields, usage)
        // #20c（warning，非阻断，P2）：`after_exhausted = "fallback-to-rules"`（含缺省）且耗尽后
        // 无任何接管面（无局部规则 / 无出边 / 无判定）⇒ 意图变纯壳（与 #7 warning 同族，措辞对齐）。
        // 判据只在**脚本真的声明了**时给（无脚本 + 无规则 + 无出边已由 ⑦ mesh lint 的"空意图"报）。
        if (isPlainObject(rawScript) && (rawScript as { after_exhausted?: unknown }).after_exhausted !== "restart"
          && !hasRules && !hasEdges && !declaresVerdict) {
          warnings.push(fail(`${p}.script`, `intent ${labelOf(entry)} declares a script with the default after_exhausted ("fallback-to-rules") but has no local rules, no next edge and no verdicts — once the script is exhausted (or aborted) nothing can be evaluated (add local rules, declare a next edge, or set after_exhausted:"restart")`))
        }
      }
    }
  })

  // #5：entry_priority 全计划唯一
  checkEntryPriorityUniqueness(intents, issues)

  // #4：恒真的 entry_when（省略/空数组）至多一个——低优先级者永远进不去 = 机械可判定的死入口
  const tautological = entries.filter((e) => e.intent !== null && isTautologicalWhen(e.intent.entry_when))
  if (tautological.length > 1) {
    let winner = tautological[0]
    for (const e of tautological) {
      if (Number(e.intent?.entry_priority) > Number(winner.intent?.entry_priority)) winner = e
    }
    for (const e of tautological) {
      if (e === winner) continue
      issues.push(fail(`intents[${e.index}].entry_when`, `at most one always-true entry_when is allowed: intent ${labelOf(e)} is shadowed by intent ${labelOf(winner)} (higher entry_priority) and can never be entered — give it an observable entry_when (a whitelisted field) or remove it`))
    }
  }
  return intentRuleCount
}

/**
 * 意图层**结构**校验（无 ctx；§3.4 的 #1–#6 / #8 / #12 结构腿）。返回 issue 行（空 = 通过）。
 *
 * 用途：`plan-patch` 的合并后守卫——patch 层没有 deck ctx，跑不了完整 `validateGamePlan`
 * （#9 局部规则 then 归属 / #10 条件白名单 / #11 空计划闸需要牌表与全树信息），
 * 但「新增/删除/改写意图与边」能破坏的结构不变量（闭合性 #2、同源边 priority 唯一 #3、
 * 恒真入口遮蔽 #4、entry_priority 唯一 #5、horizon 界限 #6、id 唯一 #1、kind #8、
 * evidence #12）在此全查。调用方仍须在合并后跑完整 `validateGamePlan`（reflect 路径
 * 已如此），本函数只是**前移到 patch 层**的机械兜底。
 *
 * 与 `validateIntents` 的关系：**不共用实现**（后者要维持 V2 issue 序列的逐字节稳定），
 * 但共用同一批常量与判据助手，避免口径漂移。
 */
export function intentStructuralIssues(intents: unknown): string[] {
  const out: string[] = []
  if (intents === undefined) return out
  if (!Array.isArray(intents)) return ["intents must be an array (possibly empty)"]
  const seenIds = new Set<string>()
  const priorities = new Map<number, number>()
  const tautological: Array<{ id: string; priority: number }> = []
  const idSet = new Set<string>()
  const parsed: Array<{ index: number; intent: Record<string, unknown> | null }> = []
  intents.forEach((raw, index) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      out.push(`intents[${index}] must be an object`)
      parsed.push({ index, intent: null })
      return
    }
    parsed.push({ index, intent: raw as Record<string, unknown> })
    const id = (raw as { id?: unknown }).id
    if (typeof id !== "string" || id.length === 0 || !INTENT_ID_RE.test(id)) {
      out.push(`intents[${index}].id is invalid: ${String(id)} (charset [A-Za-z0-9_-], ':' forbidden because ruleRef uses it as a separator)`)
    } else if (seenIds.has(id)) {
      out.push(`intents[${index}].id is duplicated: ${id} (intent ids must be unique within the plan)`)
    } else {
      seenIds.add(id)
      idSet.add(id)
    }
  })
  for (const { index, intent } of parsed) {
    if (intent === null) continue
    const id = typeof intent.id === "string" ? intent.id : `intents[${index}]`
    // #5 entry_priority（类型 + 唯一）
    const ep = intent.entry_priority
    if (typeof ep !== "number" || !Number.isFinite(ep)) {
      out.push(`intents[${index}].entry_priority must be a finite number (larger wins the multi-entry arbitration)`)
    } else {
      const prev = priorities.get(ep)
      if (prev !== undefined) out.push(`intents[${index}].entry_priority is duplicated: ${ep} (first at index ${prev}; entry arbitration must be a total order)`)
      else priorities.set(ep, index)
    }
    // #8 kind
    if (intent.kind !== undefined && !INTENT_KINDS.has(intent.kind as never)) {
      out.push(`intents[${index}].kind is unknown: ${String(intent.kind)} (allowed: setup/pivot/convert/burst/survive/exit)`)
    }
    // V4 表达力扩展的无 ctx 结构腿（patch 合并后的守卫；牌表归属仍需完整 validate）：
    // phaseClass 闭集 / allowEarlyEndForInitiative 布尔 / handPolicy 三组均为数组
    if (intent.phaseClass !== undefined && !INTENT_PHASE_CLASSES.has(intent.phaseClass as never)) {
      out.push(`intents[${index}].phaseClass is unknown: ${String(intent.phaseClass)} (allowed: opening/convert/close)`)
    }
    if (intent.allowEarlyEndForInitiative !== undefined && typeof intent.allowEarlyEndForInitiative !== "boolean") {
      out.push(`intents[${index}].allowEarlyEndForInitiative must be a boolean`)
    }
    if (intent.handPolicy !== undefined) {
      const hp = intent.handPolicy as unknown
      if (hp === null || typeof hp !== "object" || Array.isArray(hp)) {
        out.push(`intents[${index}].handPolicy must be an object {protect?, preferDiscard?, latePlayMaxRound?}`)
      } else {
        for (const group of ["protect", "preferDiscard", "latePlayMaxRound"] as const) {
          const list = (hp as Record<string, unknown>)[group]
          if (list !== undefined && !Array.isArray(list)) out.push(`intents[${index}].handPolicy.${group} must be an array`)
        }
        for (const group of ["protect", "preferDiscard"] as const) {
          const list = (hp as Record<string, unknown>)[group]
          if (!Array.isArray(list)) continue
          list.forEach((entry, j) => {
            if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
              out.push(`intents[${index}].handPolicy.${group}[${j}] must be an object {cardDefId, when?, priority?, lastRound?, reason?}`)
            } else if (typeof (entry as { cardDefId?: unknown }).cardDefId !== "number") {
              out.push(`intents[${index}].handPolicy.${group}[${j}].cardDefId must be a number`)
            }
          })
        }
        const late = (hp as Record<string, unknown>).latePlayMaxRound
        if (Array.isArray(late)) {
          late.forEach((entry, j) => {
            if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
              out.push(`intents[${index}].handPolicy.latePlayMaxRound[${j}] must be an object {cardDefId, when?, round, reason?}`)
            } else {
              if (typeof (entry as { cardDefId?: unknown }).cardDefId !== "number") out.push(`intents[${index}].handPolicy.latePlayMaxRound[${j}].cardDefId must be a number`)
              if (typeof (entry as { round?: unknown }).round !== "number") out.push(`intents[${index}].handPolicy.latePlayMaxRound[${j}].round must be a number`)
            }
          })
        }
      }
    }
    // #12 evidence
    if (intent.evidence !== undefined) {
      const ev = intent.evidence as unknown
      if (ev === null || typeof ev !== "object" || Array.isArray(ev)) {
        out.push(`intents[${index}].evidence must be an object {source, confidence?}`)
      } else {
        const src = (ev as { source?: unknown }).source
        if (typeof src !== "string" || !EVIDENCE_SOURCES.has(src as never)) out.push(`intents[${index}].evidence.source is unknown: ${String(src)}`)
        const conf = (ev as { confidence?: unknown }).confidence
        if (conf !== undefined && (typeof conf !== "number" || !Number.isFinite(conf) || conf < 0 || conf > 1)) {
          out.push(`intents[${index}].evidence.confidence must be a finite number in [0,1] (got ${String(conf)})`)
        }
      }
    }
    // #6 horizon
    const horizon = intent.horizon as { min?: unknown; max?: unknown } | undefined
    if (horizon !== undefined) {
      if (horizon === null || typeof horizon !== "object" || Array.isArray(horizon)) {
        out.push(`intents[${index}].horizon must be an object {min?, max?}`)
      } else {
        const min = horizon.min
        const max = horizon.max
        if (min !== undefined && (typeof min !== "number" || !Number.isFinite(min) || min < 0)) {
          out.push(`intents[${index}].horizon.min must be a finite number >= 0 (0 means "no min gate")`)
        }
        if (max !== undefined && (typeof max !== "number" || !Number.isFinite(max) || max < 1)) {
          out.push(`intents[${index}].horizon.max must be a finite number >= 1 (hard cap)`)
        }
        if (typeof min === "number" && typeof max === "number" && max < min) {
          out.push(`intents[${index}].horizon.max (${max}) must be >= horizon.min (${min})`)
        }
      }
    }
    // #2 边闭合性 + #3 同源边 priority 唯一
    const next = intent.next
    if (next !== undefined && !Array.isArray(next)) {
      out.push(`intents[${index}].next must be an array of edges`)
    } else {
      const edges = (Array.isArray(next) ? next : []) as unknown[]
      const edgePriorities = new Map<number, number>()
      edges.forEach((rawEdge, j) => {
        const ep = `intents[${index}].next[${j}]`
        if (rawEdge === null || typeof rawEdge !== "object" || Array.isArray(rawEdge)) {
          out.push(`${ep} must be an object {condition, to, priority}`)
          return
        }
        const edge = rawEdge as { to?: unknown; priority?: unknown }
        if (typeof edge.to !== "string" || edge.to.length === 0) out.push(`${ep}.to must be an intent id string`)
        else if (!idSet.has(edge.to)) out.push(`${ep}.to "${edge.to}" is not a declared intent id (edge closure: every next[].to must exist in intents[])`)
        if (typeof edge.priority !== "number" || !Number.isFinite(edge.priority)) {
          out.push(`${ep}.priority must be a finite number (larger is evaluated first)`)
        } else {
          const prev = edgePriorities.get(edge.priority)
          if (prev !== undefined) out.push(`${ep}.priority is duplicated: ${edge.priority} (first at index ${prev}; edges of the same intent need a total order)`)
          else edgePriorities.set(edge.priority, j)
        }
      })
    }
    // #4 恒真入口收集（唯一性在全部意图收集后判定）
    if (isTautologicalWhen(intent.entry_when as WhenConditionV1[] | undefined)) {
      tautological.push({ id, priority: typeof ep === "number" ? ep : Number.NEGATIVE_INFINITY })
    }
    // 方案 B P1：脚本结构腿（§8.3）——patch 合并后的**无 ctx** 守卫。判据只取不需牌表/
    // 白名单的形态项（键面/形状/步数/步序无关的策略值/id/reason/then 的 action_case 闭集）；
    // "then 引用不存在的卡"一类需要牌表的判据仍由合并后的完整 validateGamePlan 拦（§8.2 待验证 2）。
    scriptStructuralIssues(intent, index, out)
  }
  if (tautological.length > 1) {
    let winner = tautological[0]
    for (const t of tautological) if (t.priority > winner.priority) winner = t
    for (const t of tautological) {
      if (t === winner) continue
      out.push(`intent "${t.id}" has an always-true entry_when shadowed by intent "${winner.id}" (higher entry_priority) and can never be entered`)
    }
  }
  return out
}

export function validateGamePlan(
  plan: GamePlanV1 | GamePlanV2,
  ctx: PlanValidationContext,
  opts?: PlanValidationOptions,
): PlanValidationResult {
  const sequenceFields = opts?.sequenceFields !== false
  // 方案 B P1：意图脚本开关（缺省 **true** —— 与 CLI 旗标 `--option-sequences` 的缺省 off
  // 刻意不同：batch-runner / portfolio 装载不接该旗标，含脚本的新树必须批得动，§3.4）
  const optionSequences = opts?.optionSequences !== false
  const issues: PlanValidationIssue[] = []
  const warnings: PlanValidationIssue[] = []
  // M3 根守卫（2026-09-20）：**整个 plan 本身**也可能是 `null` / 数组 / 标量
  // （`JSON.parse("null")`、LLM 吐 `[]`）——此前在 `plan.version` 处抛
  // "Cannot read properties of null"。校验器契约 = 任何 JSON 输入只产生 issues。
  if (!isPlainObject(plan)) {
    issues.push(fail("plan", `the plan must be a JSON object (got ${typeLabelOf(plan)})`))
    return { ok: false, issues, warnings }
  }
  // B7-a：环境随机段（`plan.chance`）的结构校验走 chance-node 的**单一来源**
  // （概率完备性 / 事件闭集 / draw 牌表可见性 / 叶子来源闭集 / 无环），此处不重复实现规则。
  //
  // **装载期只做结构校验**：`draw` 的可用性依赖**运行期**的牌表剩余副本数，装载时不可知；
  // 若装载期也按"不可见"判，任何含 draw 的计划都无法装载——那不是更严格，而是让 B7-a
  // 无法执行。可用性由执行层（`chance-executor` 的模型求值）在决策点强制。
  // 显式传 `chanceDeckKnown: false` 可要求装载期就按"不可见"拒收（离线静态审计用）。
  //
  // B11（2026-11-10）：这里同时是**分支覆盖契约**的落点——每个 chance 节点必须在末尾有
  // 唯一、无条件的兜底分支（条件分支全在它之前）。概率总和 = 1 不替代条件覆盖，所以覆盖腿
  // 在 chance-node 的同一校验入口里与概率腿并列判定（不在本文件另写一份）。
  if (!opts?.strictRaw && plan.chance !== undefined && plan.chance !== null) {
    const chanceDeckKnown = opts?.chanceDeckKnown ?? true
    const chanceResult = validateChanceNode(plan.chance as ChanceNodeV1, { deckKnown: chanceDeckKnown })
    for (const issue of chanceResult.issues) {
      issues.push(fail(planChancePathOf(issue.path), "chance node: " + issue.message))
    }
  }
  if (opts?.strictRaw) {
    const allowedTopKeys = (plan as { version?: unknown }).version === "GamePlanV2"
      ? ["version", "planId", "parentPlanId", "derivedFromPlanId", "createdAt", "author", "context", "predictions", "opening", "selectCard", "onDefeatChooseActive", "handPolicy", "localSearch", "phases", "rules", "intents", "reflexRules", "fallback", "sampling", "roles", "budget", "values", "chance"]
      : ["version", "planId", "parentPlanId", "derivedFromPlanId", "createdAt", "author", "context", "predictions", "opening", "selectCard", "onDefeatChooseActive", "handPolicy", "localSearch", "phases", "rules", "fallback", "sampling", "roles", "budget", "values", "chance"]
    checkKeys(plan, "", allowedTopKeys, issues)
    checkKeys(plan.context, "context", ["deckCode", "opponent", "gameVersion"], issues)
    checkKeys(plan.context?.opponent, "context.opponent", plan.context?.opponent?.kind === "known_deck" ? ["kind", "deckCode"] : ["kind"], issues)
    checkKeys(plan.fallback, "fallback", ["policy"], issues)
    if (!isPlainObject(plan.opening)) issues.push(fail("opening", "opening must be an object"))
    else {
      checkKeys(plan.opening, "opening", ["chooseActive", "mulligan", "reroll"], issues)
      for (const key of ["chooseActive", "mulligan", "reroll"] as const) {
        if (plan.opening[key] == null) issues.push(fail(`opening.${key}`, "required array (possibly empty)"))
      }
    }
    if (plan.phases === undefined) issues.push(fail("phases", "required array (possibly empty)"))
    if (isPlainObject(plan.predictions)) {
      checkKeys(plan.predictions, "predictions", ["winRateEstimate", "expectedRounds", "confidence", "keyThreats"], issues)
      for (const key of ["winRateEstimate", "expectedRounds", "confidence"] as const) {
        if (!Number.isFinite(plan.predictions[key])) issues.push(fail(`predictions.${key}`, "expected a finite JSON number"))
      }
      if (Array.isArray(plan.predictions.keyThreats)) plan.predictions.keyThreats.forEach((t, i) => {
        if (typeof t !== "string") issues.push(fail(`predictions.keyThreats[${i}]`, "expected a string"))
      })
    }
  }
  const usage = emptyFlagUsage()
  const deckCards = new Set(ctx.deck.cards)
  const deckCharacters = new Set(ctx.deck.characters)
  // F7/F8 词表：ctx.data 缺省时 vocab = null ⇒ 实体 defId / tag / 变量名三类槽位整批跳过
  const vocab = ctx.data !== undefined
    ? buildPlanVocab(ctx.data, plan.context?.gameVersion ?? "(version data)")
    : null
  const charCtx: WhenCharContext = {
    strictRaw: opts?.strictRaw === true,
    unknownOpponent: plan.context?.opponent?.kind === "unknown_deck",
    selfChars: deckCharacters,
    selfCards: deckCards,
    oppChars: ctx.opponentDeck ? new Set(ctx.opponentDeck.characters) : null,
    oppCards: ctx.opponentDeck ? new Set(ctx.opponentDeck.cards) : null,
    vocab,
    cardVocabulary: resolveCardVocabulary(ctx, plan as unknown as { context?: { gameVersion?: string } }),
  }

  if (opts?.strictRaw && plan.chance !== undefined) {
    // validateChanceNode takes a typed node, not untrusted JSON. Check its object / array
    // prerequisites and use the same field checker for node and branch conditions.
    let safe = true
    const malformed = (path: string, message: string) => { safe = false; issues.push(fail(path, message)) }
    const visit = (raw: unknown, path: string, depth: number): void => {
      if (depth > 64 || !isPlainObject(raw)) return malformed(path, "expected a chance/decision/leaf node (depth <= 64)")
      if (typeof raw.id !== "string" || !raw.id) malformed(`${path}.id`, "expected a nonempty node id")
      if (raw.kind === "leaf") {
        if (!isPlainObject(raw.leaf)) return malformed(`${path}.leaf`, "expected a leaf object")
        if (raw.leaf.terminalScoring === null) malformed(`${path}.leaf.terminalScoring`, "expected a scoring object")
        return
      }
      if (raw.kind !== "chance" && raw.kind !== "decision") return malformed(`${path}.kind`, "unknown node kind")
      if (raw.kind === "chance") {
        if (!isPlainObject(raw.event)) malformed(`${path}.event`, "expected an event object")
        validateWhen(raw.when as WhenConditionV1[], `${path}.when`, issues, charCtx, warnings, sequenceFields, usage)
      } else if (raw.tieOrder !== undefined && !Array.isArray(raw.tieOrder)) malformed(`${path}.tieOrder`, "expected an array of candidate ids")
      const key = raw.kind === "chance" ? "branches" : "candidates"
      const entries = raw[key]
      if (!Array.isArray(entries)) return malformed(`${path}.${key}`, "expected an array")
      entries.forEach((entry, i) => {
        const p = `${path}.${key}[${i}]`
        if (!isPlainObject(entry)) return malformed(p, "expected an object")
        if (typeof entry.id !== "string" || !entry.id) malformed(`${p}.id`, "expected a nonempty id")
        if (key === "branches") validateWhen(entry.when as WhenConditionV1[], `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
        visit(entry.continuation, `${p}.continuation`, depth + 1)
      })
    }
    visit(plan.chance, "chance", 0)
    if (safe) for (const i of validateChanceNode(plan.chance as ChanceNodeV1, { deckKnown: opts.chanceDeckKnown ?? true }).issues) {
      issues.push(fail(planChancePathOf(i.path), `chance node: ${i.message}`))
    }
  }

  // 版本判别：GamePlanV2 走 V1 全部既有校验 + intent 层增量（V1 路径逐字节不变）。
  // V1 计划即便意外携带 intents 键也不进入 V2 块（判别键唯一 = version 字段）。
  const isV2 = (plan as { version?: unknown }).version === "GamePlanV2"
  if (plan.version !== "GamePlanV1" && !isV2) {
    issues.push(fail("version", `must be "GamePlanV1" or "GamePlanV2", got ${String(plan.version)}`))
  }
  // M4（2026-11-23）：起草 V2 的版本硬契约。判别键只有 `version` ⇒ `version: "GamePlanV1"`
  // 却携带 `intents` 的计划会把整段意图网**静默忽略**（执行退化为 V1，产物却带着 mesh）。
  // 只在显式选项打开时判（`--strategy-form v2` 的 author 臂）；缺省 = 旧的静默语义，
  // reflect / candidates / 归档装载逐字节不变。有因退化（V1 且**不带** intents 键）仍放行。
  if (opts?.intentsRequireV2 === true && (plan as { version?: unknown }).version === "GamePlanV1"
      && (plan as { intents?: unknown }).intents !== undefined) {
    issues.push(fail("intents",
      `intents is a GamePlanV2-only key but this plan declares "version": "GamePlanV1": the version field is the discriminator, so execution would silently ignore the whole intent mesh. Either set "version": "GamePlanV2" and keep the intents, or remove the intents key for an intentional GamePlanV1 degradation (a V1 plan must not carry intents)`))
  }
  for (const key of ["planId", "createdAt", "author"] as const) {
    if (typeof plan[key] !== "string" || plan[key].length === 0) {
      issues.push(fail(key, `${key} is required`))
    }
  }
  if (plan.parentPlanId !== null && typeof plan.parentPlanId !== "string") {
    issues.push(fail("parentPlanId", "must be string or null"))
  }
  // 谱系（直接工作树）：增量可选键。undefined = 旧产物（无中间修订）⇒ 不报；显式给值时
  // 只认字符串（写侧从不写 null——「无中间修订」用**省略**表达，见 plan-lineage.ts）。
  // null 放行仅为兼容旧/手工产物（读侧按「无中间修订」处理）。
  if (plan.derivedFromPlanId !== undefined && plan.derivedFromPlanId !== null && typeof plan.derivedFromPlanId !== "string") {
    issues.push(fail("derivedFromPlanId", "must be string or null"))
  }

  // context
  const opp = plan.context?.opponent
  if (typeof plan.context?.deckCode !== "string" || plan.context.deckCode.length === 0) {
    issues.push(fail("context.deckCode", "deckCode is required"))
  }
  if (!opp || !["mirror", "known_deck", "unknown_deck"].includes(opp.kind)) {
    issues.push(fail("context.opponent.kind", `unknown opponent kind: ${String(opp?.kind)}`))
  } else if (opp.kind === "known_deck" && typeof opp.deckCode !== "string") {
    issues.push(fail("context.opponent.deckCode", "known_deck requires deckCode"))
  }
  // 版本钉扎（V1）：声明版本必须是 core 白名单内的合法版本串
  if (plan.context?.gameVersion !== undefined && !(VERSIONS as readonly string[]).includes(plan.context.gameVersion)) {
    issues.push(fail("context.gameVersion", `unknown game version: ${String(plan.context.gameVersion)} (available: ${VERSIONS.join(", ")})`))
  }
  // 版本存在性（V1）：提供版本数据后，牌表 defId 必须在该版本中存在
  // （规则引用的 defId 均要求在牌表内，此层校验传递覆盖全部规则引用）
  if (ctx.data) {
    const gvLabel = plan.context?.gameVersion ?? "(version data)"
    for (const chId of ctx.deck.characters) {
      if (!ctx.data.characters.has(chId)) {
        issues.push(fail("context.deckCode", `character ${chId} not in ${gvLabel} data (this version has no such character; the game would fail at setup)`))
      }
    }
    for (const cardId of ctx.deck.cards) {
      if (!ctx.data.entities.has(cardId) || (opts?.strictRaw && !ACTION_CARD_ENTITY_TYPES.has(ctx.data.entities.get(cardId)?.type ?? ""))) {
        issues.push(fail("context.deckCode", `card ${cardId} not in ${gvLabel} data (this version has no such card; the game would fail at setup)`))
      }
    }
    if (ctx.opponentDeck) {
      for (const chId of ctx.opponentDeck.characters) {
        if (!ctx.data.characters.has(chId)) {
          issues.push(fail("context.opponent.deckCode", `character ${chId} not in ${gvLabel} data (this version has no such character)`))
        }
      }
      for (const cardId of ctx.opponentDeck.cards) {
        if (!ctx.data.entities.has(cardId) || (opts?.strictRaw && !ACTION_CARD_ENTITY_TYPES.has(ctx.data.entities.get(cardId)?.type ?? ""))) {
          issues.push(fail("context.opponent.deckCode", `card ${cardId} not in ${gvLabel} data (this version has no such card)`))
        }
      }
    }
  }

  // predictions（强制，findings §10.4 修复）
  const pred = plan.predictions
  if (!pred || typeof pred !== "object") {
    issues.push(fail("predictions", "predictions is required"))
  } else {
    if (!(pred.winRateEstimate >= 0 && pred.winRateEstimate <= 1)) {
      issues.push(fail("predictions.winRateEstimate", "must be in [0, 1]"))
    }
    if (!(pred.expectedRounds > 0)) {
      issues.push(fail("predictions.expectedRounds", "must be > 0"))
    }
    if (!(pred.confidence >= 0 && pred.confidence <= 1)) {
      issues.push(fail("predictions.confidence", "must be in [0, 1]"))
    }
    if (!Array.isArray(pred.keyThreats)) {
      issues.push(fail("predictions.keyThreats", "must be an array"))
    }
  }

  // L1-3/L1-5 K1b：顶层 `values` 价值表（**增量可选**，缺省 ⇒ 整块 no-op）。
  // 判据 = 类型/范围（键语法 + 条目形态）；**不做牌表存在性**（价值表可指向技能 id /
  // 生成卡等非牌表 defId，且"查不到"只是该项永不命中，不是死规则信号）——与
  // `selectCard.choose.cardDefId` 同口径（宁漏不误判）。
  if (plan.values !== undefined) {
    if (plan.values === null || typeof plan.values !== "object" || Array.isArray(plan.values)) {
      issues.push(fail("values", `values must be an object mapping "defId:<defId>" / "tag:<tag>" to {value, perDie?} (got ${typeLabelOf(plan.values)})`))
    } else {
      for (const [key, rawEntry] of Object.entries(plan.values as Record<string, unknown>)) {
        const vPath = `values.${key}`
        if (!PLAN_VALUE_KEY_RE.test(key)) {
          issues.push(fail(vPath, `unknown value key syntax: ${key} (expected "defId:<positive integer>" or "tag:<lowercase tag token>") — a key the runtime cannot match is a silently dead value declaration`))
        }
        if (rawEntry === null || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
          issues.push(fail(vPath, `value entry must be an object {value, perDie?} (got ${typeLabelOf(rawEntry)})`))
          continue
        }
        const entry = rawEntry as Record<string, unknown>
        for (const k of Object.keys(entry)) {
          if (!PLAN_VALUE_KEYS.has(k)) {
            issues.push(fail(`${vPath}.${k}`, `unknown value entry key: ${k} (allowed: ${[...PLAN_VALUE_KEYS].join(" / ")})`))
          }
        }
        if (typeof entry.value !== "number" || !Number.isFinite(entry.value)) {
          issues.push(fail(`${vPath}.value`, `value is required and must be a finite number (got ${typeLabelOf(entry.value)})`))
        }
        if (entry.perDie !== undefined && (typeof entry.perDie !== "number" || !Number.isFinite(entry.perDie))) {
          issues.push(fail(`${vPath}.perDie`, `perDie must be a finite number (got ${typeLabelOf(entry.perDie)})`))
        }
      }
    }
  }

  // L1-9：顶层 `budget` 骰预算段（**增量可选**，缺省 ⇒ 整块 no-op）。判据 = 形态 /
  // 键闭集 / `perTurn` 非空 / 条目键闭集 / `when` 非空且**复用规则链同一条校验链**
  // （字段白名单 + 槽位存在性 + op/value 域）/ `diceMax` 正整数域。与 `values` 同一条
  // issue 通道、同一「宁漏不误判」精神（不查配额与牌表的语义一致性——配额是行为声明，
  // 不是引用）。
  const budgetRaw = (plan as { budget?: unknown }).budget
  if (budgetRaw !== undefined) {
    if (!isPlainObject(budgetRaw)) {
      issues.push(fail("budget", `budget must be an object {perTurn: [...]} (got ${typeLabelOf(budgetRaw)})`))
    } else {
      for (const k of Object.keys(budgetRaw)) {
        if (!PLAN_BUDGET_KEYS.has(k)) {
          issues.push(fail(`budget.${k}`, `unknown key: ${k} (allowed: ${[...PLAN_BUDGET_KEYS].join(" / ")})`))
        }
      }
      const perTurn = budgetRaw.perTurn
      if (!Array.isArray(perTurn) || perTurn.length === 0) {
        issues.push(fail("budget.perTurn", `perTurn must be a non-empty array of {when, diceMax} entries (got ${typeLabelOf(perTurn)})`))
      } else {
        perTurn.forEach((rawEntry, i) => {
          const p = `budget.perTurn[${i}]`
          if (!isPlainObject(rawEntry)) {
            issues.push(fail(p, `budget entry must be an object {when, diceMax} (got ${typeLabelOf(rawEntry)})`))
            return
          }
          for (const k of Object.keys(rawEntry)) {
            if (!PLAN_BUDGET_ENTRY_KEYS.has(k)) {
              issues.push(fail(`${p}.${k}`, `unknown key: ${k} (allowed: ${[...PLAN_BUDGET_ENTRY_KEYS].join(" / ")})`))
            }
          }
          // `when` **必须非空**：空数组 = `evaluateWhenAll([])` 恒真 ⇒ 一条无条件的全局配额
          // （没有任何局面分派），几乎是笔误；与 `phases[].when` 的空数组口径不同（那里
          // 空数组是有意义的"无条件阶段"），因为配额是**限制**而不是入口。
          if (!Array.isArray(rawEntry.when) || rawEntry.when.length === 0) {
            issues.push(fail(`${p}.when`, "when must be a non-empty array (an empty when is always true = an unconditional quota, which is almost certainly a mistake)"))
          } else {
            validateWhen(rawEntry.when as WhenConditionV1[], `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
          }
          if (typeof rawEntry.diceMax !== "number" || !Number.isInteger(rawEntry.diceMax) || rawEntry.diceMax <= 0) {
            issues.push(fail(`${p}.diceMax`, `diceMax must be a positive integer (got ${typeLabelOf(rawEntry.diceMax)})`))
          }
        })
      }
    }
  }

  // P1-4：可选 `roles` 职责段（增量可选；无键 ⇒ 整段跳过，旧计划 planId 不变）。
  // 只判声明自身的形状/类型/牌表归属；opening 归属、装备目标属于 carry、技能链
  // 资源/时序、声明是否有规则兑现都在 fields-lint 的 `roles` 类（advisory）里。
  validateRoles((plan as { roles?: unknown }).roles, charCtx, deckCards, issues, warnings, sequenceFields, usage)

  // opening（LLM 可能把数组写成单个对象——先归一化再校验）
  const openingArr = <T>(v: T[] | T | undefined, path: string): T[] => {
    if (v === undefined || v === null) return []
    if (Array.isArray(v)) return v
    if (typeof v === "object") {
      issues.push(fail(path, "must be an array (treated as a single-entry object)", true))
      return [v]
    }
    issues.push(fail(path, "must be an array"))
    return []
  }
  openingArr(plan.opening?.chooseActive, "opening.chooseActive").forEach((rule, i) => {
    const p = `opening.chooseActive[${i}]`
    // M3 成员守卫：`[null]` / `["x"]` 此前在 rule.characterDefId 处抛 TypeError
    if (!isPlainObject(rule)) {
      issues.push(fail(p, `chooseActive entry must be an object {when?, characterDefId, reason} (got ${typeLabelOf(rule)})`))
      return
    }
    if (opts?.strictRaw) {
      checkKeys(rule, p, ["when", "characterDefId", "reason"], issues)
      if (typeof rule.reason !== "string" || !rule.reason.trim()) issues.push(fail(`${p}.reason`, "reason is required"))
    }
    if (!deckCharacters.has(rule.characterDefId)) {
      issues.push(fail(`${p}.characterDefId`, `character ${rule.characterDefId} not in deck`, true))
    }
    validateWhen(rule.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
    checkOpeningFlagKeys(rule, p, issues, sequenceFields)
  })
  openingArr(plan.opening?.mulligan, "opening.mulligan").forEach((rule, i) => {
    const p = `opening.mulligan[${i}]`
    // M3 成员守卫：`[null]` 此前在 rule.keep 处抛 TypeError
    if (!isPlainObject(rule)) {
      issues.push(fail(p, `mulligan entry must be an object {when?, keep?, toss?, reason} (got ${typeLabelOf(rule)})`))
      return
    }
    checkOpeningFlagKeys(rule, p, issues, sequenceFields)
    if (opts?.strictRaw) {
      checkKeys(rule, p, ["when", "keep", "toss", "reason"], issues)
      if (typeof rule.reason !== "string" || !rule.reason.trim()) issues.push(fail(`${p}.reason`, "reason is required"))
      for (const k of ["keep", "toss"] as const) {
        if (rule[k] === null) issues.push(fail(`${p}.${k}`, "expected a selector object"))
        checkKeys(rule[k], `${p}.${k}`, ["cardDefId", "cardTag"], issues)
      }
    }
    // P2-8：when 增量可选（省略 = 恒真）；字段合法性走与规则链同一封闭白名单
    validateWhen(rule.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
    // 空对象 `{}` 与"该键不存在"同义（2026-09-13）：`{}` 在运行时对 kept/tossed 集合
    // 零贡献（plan-player-io.ts 的 chooseMulligan 只读 cardDefId / cardTag），故判据
    // 用 hasMulliganSelector 而非真值性——否则 `{keep:{}}` 这类零信息条目会静默过闸
    // （`!{}` 恒 false）。与 autoRepairPlan 的规范化口径一致（修复后不再报）。
    if (!hasMulliganSelector(rule.keep) && !hasMulliganSelector(rule.toss)) {
      issues.push(fail(p, "mulligan rule needs keep or toss"))
    }
    for (const [key, sel] of Object.entries({ keep: rule.keep, toss: rule.toss })) {
      if (sel === undefined || sel === null) continue
      if (!isPlainObject(sel)) {
        // M4/F11 同族类型腿（2026-09-20）：`keep`/`toss` 必须是对象（`{cardDefId?}` /
        // `{cardTag?}`）。此前**非对象**（字符串 / 数字 / `true` / **数组**）静默通过：
        // 运行时 `if (rule.keep)` 为真但 `cardDefId`/`cardTag` 恒 undefined ⇒ 该条目永不
        // 生效（既不报 issue 也不进 anyRuleEngaged 的静默死条目）。`null` 仍按"键不存在"
        // 的既有口径（由 keep-or-toss 闸兜底）。
        issues.push(fail(`${p}.${key}`, `${key} must be an object {cardDefId?, cardTag?} (got ${typeLabelOf(sel)})`))
        continue
      }
      if (sel.cardDefId !== undefined && !deckCards.has(sel.cardDefId)) {
        issues.push(fail(`${p}.${key}.cardDefId`, `card ${sel.cardDefId} not in deck`, true))
      }
      // F11（2026-09-20）：`cardTag` 此前完全不校核（与 then.card_tag 的**同一词表**
      // 不对称）。运行时 plan-player-io.ts 的 chooseMulligan 取
      // `tags.includes(cardTag.toLowerCase())`，tags 来自 gameData.entities ⇒ 拼错的
      // tag 让整条 mulligan 规则静默不命中（与 then.card_tag 同一后果，故同一判据）。
      const selRaw = sel as unknown as Record<string, unknown>
      const tag = selRaw.cardTag
      if (tag === undefined) continue
      const tagPath = `${p}.${key}.cardTag`
      if (typeof tag !== "string" || tag.length === 0) {
        issues.push(fail(tagPath, "cardTag must be a non-empty string (matched case-insensitively against the hand card's definition tag)"))
        continue
      }
      if (charCtx.vocab !== null && !charCtx.vocab.entityTags.has(tag.toLowerCase())) {
        issues.push(fail(tagPath, unknownTagMessage("cardTag", tag, charCtx.vocab, "mulligan rule can never match its intended cards")))
      }
    }
  })
  // V4（分桶重投的作用域过滤）：`intentIds` 必须闭合到本计划 `intents[].id`。意图集合就地
  // 算出——`validateIntents` 在全局规则之后才跑，此处拿不到它的返回值（也不需要它的结论）。
  const planIntentIds = new Set<string>()
  if (isV2) {
    for (const raw of Array.isArray((plan as GamePlanV2).intents) ? ((plan as GamePlanV2).intents as unknown[]) : []) {
      if (isPlainObject(raw) && typeof raw.id === "string" && raw.id.length > 0) planIntentIds.add(raw.id)
    }
  }
  openingArr(plan.opening?.reroll, "opening.reroll").forEach((rule, i) => {
    const p = `opening.reroll[${i}]`
    // M3 成员守卫：`[null]` 此前在 rule.keepElements 处抛 TypeError
    if (!isPlainObject(rule)) {
      issues.push(fail(p, `reroll entry must be an object {when?, keepElements?, buckets?, keepOmni?, intentIds?, minKeep?, reason} (got ${typeLabelOf(rule)})`))
      return
    }
    /**
     * V4：`buckets` 非空即「分桶口径」，此时 `keepElements` 可省略（提案 L59–74 的样例只写
     * buckets + keepOmni + intentIds）。旧条目（无 buckets）仍按 keepElements 必填口径校验，
     * 旧行为与旧报错文案逐字节不变。
     */
    const bucketsDeclared = rule.buckets !== undefined
    const bucketsUsable = Array.isArray(rule.buckets) && rule.buckets.length > 0
    if (opts?.strictRaw) {
      checkKeys(rule, p, ["when", "keepElements", "minKeep", "buckets", "keepOmni", "intentIds", "reason"], issues)
      if (typeof rule.reason !== "string" || !rule.reason.trim()) issues.push(fail(`${p}.reason`, "reason is required"))
      if (rule.minKeep !== undefined && (!Number.isSafeInteger(rule.minKeep) || rule.minKeep < 0)) issues.push(fail(`${p}.minKeep`, "expected a nonnegative integer"))
    }
    if (rule.keepElements === undefined) {
      if (!bucketsUsable) {
        issues.push(fail(`${p}.keepElements`, bucketsDeclared
          ? "must be a non-empty array (or give a non-empty `buckets`): neither keepElements nor a usable buckets array declares what to keep"
          : "must be a non-empty array"))
      }
    } else if (!Array.isArray(rule.keepElements) || rule.keepElements.length === 0) {
      issues.push(fail(`${p}.keepElements`, "must be a non-empty array"))
    } else {
      rule.keepElements.forEach((el, j) => {
        if (!KEEP_ELEMENTS.has(el as never)) {
          issues.push(fail(`${p}.keepElements[${j}]`, `unknown element: ${el}`))
        }
      })
    }
    // ── V4 `buckets`：形状 + 闭集 + 取值域 ──────────────────────────────
    if (bucketsDeclared) {
      if (!Array.isArray(rule.buckets) || rule.buckets.length === 0) {
        issues.push(fail(`${p}.buckets`, "must be a non-empty array of buckets ({kind, element?, count, priority?})"))
      } else {
        rule.buckets.forEach((bucket, j) => {
          const bp = `${p}.buckets[${j}]`
          // M3 成员守卫（同一「任何 JSON 输入只产生 issues」契约）
          if (!isPlainObject(bucket)) {
            issues.push(fail(bp, `bucket must be an object {kind, element?, count, priority?} (got ${typeLabelOf(bucket)})`))
            return
          }
          if (opts?.strictRaw) checkKeys(bucket, bp, ["kind", "element", "count", "priority"], issues)
          if (bucket.kind !== "element" && bucket.kind !== "anySame") {
            issues.push(fail(`${bp}.kind`, `unknown bucket kind: ${String(bucket.kind)} (allowed: element / anySame)`))
          }
          if (bucket.kind === "element") {
            if (bucket.element === undefined) {
              issues.push(fail(`${bp}.element`, "element buckets require `element` (cryo/hydro/pyro/electro/anemo/geo/dendro)"))
            } else if (typeof bucket.element !== "string" || !BUCKET_ELEMENT_NAMES.has(bucket.element)) {
              issues.push(fail(`${bp}.element`, `unknown element: ${String(bucket.element)} (allowed: ${ELEMENT_NAMES.join("/")}; omni is not an element bucket — control it with keepOmni)`))
            }
          } else if (bucket.element !== undefined) {
            // anySame 自己挑颜色，再写 element 说明作者误解了桶语义（会静默失效）
            issues.push(fail(`${bp}.element`, "anySame buckets must not declare `element` (they lock the most frequent color among the still-unlocked dice)"))
          }
          if (typeof bucket.count !== "number" || !Number.isSafeInteger(bucket.count) || bucket.count < 1) {
            issues.push(fail(`${bp}.count`, `expected a positive integer (dice reserved into this bucket, got ${String(bucket.count)})`))
          }
          if (bucket.priority !== undefined && (typeof bucket.priority !== "number" || !Number.isSafeInteger(bucket.priority))) {
            issues.push(fail(`${bp}.priority`, "expected an integer (same-kind buckets are processed in ASCENDING priority: smaller first; element buckets always run before anySame)"))
          }
        })
      }
    }
    // ── V4 `keepOmni` / `intentIds` ────────────────────────────────────
    if (rule.keepOmni !== undefined && typeof rule.keepOmni !== "boolean") {
      issues.push(fail(`${p}.keepOmni`, `must be a boolean (got ${typeLabelOf(rule.keepOmni)})`))
    }
    if (rule.intentIds !== undefined) {
      if (!Array.isArray(rule.intentIds) || rule.intentIds.length === 0) {
        issues.push(fail(`${p}.intentIds`, "must be a non-empty array of intent ids"))
      } else {
        rule.intentIds.forEach((id, j) => {
          const ip = `${p}.intentIds[${j}]`
          if (typeof id !== "string" || id.length === 0) {
            issues.push(fail(ip, "expected a non-empty intent id string"))
            return
          }
          if (!INTENT_ID_RE.test(id)) {
            issues.push(fail(ip, "intent id only allows [A-Za-z0-9_-] (a ':' would break ruleRef parsing)", true))
          } else if (!planIntentIds.has(id)) {
            issues.push(fail(ip, planIntentIds.size === 0
              ? `unknown intent id: ${id} — the plan declares no intents, so an intent-scoped reroll rule can never match (drop intentIds, or declare the intent; V1 plans have no intents)`
              : `unknown intent id: ${id} (known: ${[...planIntentIds].join(", ")})`))
          }
        })
      }
    }
    validateWhen(rule.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
    checkOpeningFlagKeys(rule, p, issues, sequenceFields)
  })

  // ── V4 阵亡补位（`onDefeatChooseActive`；增量可选键——省略/[] ⇒ 旧行为逐字节不变）──
  // 与 `opening.chooseActive` 分离：只在出战角色阵亡、需从后台选人时按**数组序**求值。
  // `priority` 即使给出也**不参与排序**（提案 L78 + 复核口径），仅作可选注解位。
  if (plan.onDefeatChooseActive !== undefined && !Array.isArray(plan.onDefeatChooseActive)) {
    issues.push(fail("onDefeatChooseActive", "must be an array of {when?, targetDefId, priority?, reason} entries"))
  }
  ;(Array.isArray(plan.onDefeatChooseActive) ? plan.onDefeatChooseActive : []).forEach((rule, i) => {
    const p = `onDefeatChooseActive[${i}]`
    if (!isPlainObject(rule)) {
      issues.push(fail(p, `onDefeatChooseActive entry must be an object {when?, targetDefId, priority?, reason} (got ${typeLabelOf(rule)})`))
      return
    }
    if (opts?.strictRaw) {
      checkKeys(rule, p, ["when", "targetDefId", "priority", "reason"], issues)
      if (typeof rule.reason !== "string" || !rule.reason.trim()) issues.push(fail(`${p}.reason`, "reason is required"))
    }
    const target = rule.targetDefId
    if (typeof target !== "number" || !Number.isSafeInteger(target) || target <= 0) {
      issues.push(fail(`${p}.targetDefId`, `expected a character definition id (positive integer, same domain as opening.chooseActive[].characterDefId; got ${String(target)})`))
    } else if (!deckCharacters.has(target)) {
      issues.push(fail(`${p}.targetDefId`, `character ${target} not in deck characters (a substitution rule can only send your own characters on stage)`, true))
    }
    if (rule.priority !== undefined && (typeof rule.priority !== "number" || !Number.isFinite(rule.priority))) {
      issues.push(fail(`${p}.priority`, "when present it must be a finite number — note it does NOT order these entries: onDefeatChooseActive always evaluates in array order (set it to the array index if you want it to read as a rank)"))
    }
    validateWhen(rule.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
  })

  // ── V4 顶层手牌策略（`handPolicy`；意图级同名键在 validateIntents 内同一实现）──────
  validateHandPolicy((plan as { handPolicy?: unknown }).handPolicy, "handPolicy", issues, warnings, deckCards, charCtx, sequenceFields, usage)

  validateLocalSearch((plan as { localSearch?: unknown }).localSearch, "localSearch", issues, warnings, charCtx, sequenceFields, usage)

  // selectCard 规则链（P2-9；增量可选键——缺省 = 旧形状，全部 selectCard 决策走引擎代选）。
  // 位置与 opening 三节并列：同为"无 priority、按数组序"的决策段落，形态校验同源
  // （when 走同一 validateWhen 白名单；条目不接受 sets/setsTurn——非 DecisionRuleV1）。
  if (plan.selectCard !== undefined && !Array.isArray(plan.selectCard)) {
    issues.push(fail("selectCard", "must be an array"))
  }
  ;(Array.isArray(plan.selectCard) ? plan.selectCard : []).forEach((rule, i) => {
    const p = `selectCard[${i}]`
    // M3 成员守卫（`[null]` 此前靠 `rule?.` 侥幸不抛，但 issue 文案会退化成 choose/reason 双报）
    if (!isPlainObject(rule)) {
      issues.push(fail(p, `selectCard entry must be an object {when?, choose, reason} (got ${typeLabelOf(rule)})`))
      return
    }
    checkOpeningFlagKeys(rule, p, issues, sequenceFields)
    const choose = rule?.choose
    if (opts?.strictRaw) {
      checkKeys(rule, p, ["when", "choose", "reason"], issues)
      if (!isPlainObject(choose)) issues.push(fail(`${p}.choose`, "expected a selector object"))
      else {
        checkKeys(choose, `${p}.choose`, ["cardDefId", "cardTag"], issues)
        if (typeof choose.cardDefId === "number" && !ctx.data?.entities.has(choose.cardDefId)) {
          issues.push(fail(`${p}.choose.cardDefId`, `entity ${choose.cardDefId} is not in the runtime version`))
        }
      }
    }
    if (choose == null || (choose.cardDefId === undefined && choose.cardTag === undefined)) {
      issues.push(fail(`${p}.choose`, "choose needs cardDefId or cardTag"))
    } else {
      if (choose.cardDefId !== undefined && (typeof choose.cardDefId !== "number" || !Number.isFinite(choose.cardDefId))) {
        issues.push(fail(`${p}.choose.cardDefId`, "must be a finite number"))
      }
      if (choose.cardTag !== undefined && (typeof choose.cardTag !== "string" || choose.cardTag.length === 0)) {
        issues.push(fail(`${p}.choose.cardTag`, "must be a non-empty string"))
      } else if (typeof choose.cardTag === "string" && charCtx.vocab !== null && !charCtx.vocab.entityTags.has(choose.cardTag.toLowerCase())) {
        // F11：与 then.card_tag / mulligan.cardTag 同一词表（运行时 matchSelectCardCandidate
        // 取 gameData.entities 的 tags，小写）——拼错的 tag 让该条规则静默不命中。
        issues.push(fail(`${p}.choose.cardTag`, unknownTagMessage("cardTag", choose.cardTag, charCtx.vocab, "this selectCard rule can never match a candidate")))
      }
    }
    // cardDefId **不按牌表校核**：selectCard 候选可以是牌表外的卡（adventureSpot 一类的
    // 探险选点 / 引擎生成卡），按牌表硬拒会误杀合法规则（与 opening.mulligan 的差异点）。
    if (typeof rule?.reason !== "string" || rule.reason.length === 0) {
      issues.push(fail(`${p}.reason`, "reason is required"))
    }
    validateWhen(rule?.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
  })

  // phases + global rules
  const phaseIds = new Set<string>()
  if (plan.phases !== undefined && !Array.isArray(plan.phases)) {
    issues.push(fail("phases", "must be an array"))
  }
  ;(Array.isArray(plan.phases) ? plan.phases : []).forEach((phase, i) => {
    const p = `phases[${i}]`
    // M3 成员守卫：`phases[i] = null` / 标量 / 数组此前在 phase.phaseId 处抛
    // TypeError（`?.` 只挡 undefined）。
    if (!isPlainObject(phase)) {
      issues.push(fail(p, `phase must be an object {phaseId, when, rules} (got ${typeLabelOf(phase)})`))
      return
    }
    if (opts?.strictRaw) {
      checkKeys(phase, p, ["phaseId", "when", "rules"], issues)
      if (phase.when === undefined) issues.push(fail(`${p}.when`, "required array (possibly empty)"))
      if (phase.rules === undefined) issues.push(fail(`${p}.rules`, "required array (possibly empty)"))
    }
    if (!phase.phaseId || phaseIds.has(phase.phaseId)) {
      issues.push(fail(`${p}.phaseId`, `missing or duplicate phaseId: ${String(phase.phaseId)}`))
    } else if (typeof phase.phaseId !== "string") {
      // F10（2026-09-20）：非字符串 phaseId（如 `5`）此前逃过 charset 腿——PHASE_ID_RE
      // 只在 typeof === "string" 时跑，而 ruleRef 拼键（`phase:<id>:<priority>`）与
      // schema（GamePlanPhaseV1.phaseId: string）都要求字符串。
      issues.push(fail(`${p}.phaseId`, `phaseId must be a string (got ${typeLabelOf(phase.phaseId)}: ${String(phase.phaseId)})`))
    } else if (!PHASE_ID_RE.test(phase.phaseId)) {
      issues.push(fail(`${p}.phaseId`, `phaseId only allows [A-Za-z0-9_-] (a ':' would break ruleRef parsing)`, true))
    }
    if (typeof phase.phaseId === "string") phaseIds.add(phase.phaseId)
    validateWhen(phase.when, `${p}.when`, issues, charCtx, warnings, sequenceFields, usage)
    // M3：`rules` 非数组（如 `{}`）此前让 `phase.rules?.forEach` 抛
    // "rules?.forEach is not a function"（`?.` 只挡 null/undefined）⇒ 改为显式数组闸，
    // 与 plan.rules / intent.rules 的既有口径一致。
    const phaseRules = (phase as { rules?: unknown }).rules
    if (phaseRules !== undefined && !Array.isArray(phaseRules)) {
      issues.push(fail(`${p}.rules`, "phase rules must be an array (possibly empty)"))
    } else {
      const list = Array.isArray(phaseRules) ? (phaseRules as DecisionRuleV1[]) : []
      list.forEach((rule, j) => validateRule(rule, `${p}.rules[${j}]`, deckCards, issues, charCtx, warnings, sequenceFields, usage))
      checkPriorityUniqueness(list, `${p}.rules`, issues)
    }
  })
  if (!Array.isArray(plan.rules)) {
    issues.push(fail("rules", "rules must be an array (possibly empty)"))
  } else {
    plan.rules.forEach((rule, i) => validateRule(rule, `rules[${i}]`, deckCards, issues, charCtx, warnings, sequenceFields, usage))
    checkPriorityUniqueness(plan.rules, "rules", issues)
  }
  const reflexRuleCount = isV2
    ? validateReflexRules((plan as GamePlanV2).reflexRules, deckCards, issues, charCtx, warnings, sequenceFields, usage)
    : 0
  // ── V2 intent 层（§3.4 #1–#11；仅 version === "GamePlanV2"）────────────
  // 放在全局规则之后：局部规则与全局规则共用同一 validateRule/usage 通道（flag 置位/引用
  // 账跨二处合并统计），#11 需要先拿到意图局部规则总数。
  const intentRuleCount = isV2 ? validateIntents((plan as GamePlanV2).intents, issues, warnings, deckCards, charCtx, sequenceFields, usage, optionSequences) : 0
  const intentCount = isV2 && Array.isArray((plan as GamePlanV2).intents) ? ((plan as GamePlanV2).intents as unknown[]).length : 0

  // 空计划闸：全局 + 各阶段合计 0 条规则 = 100% fallback，不是有效决策树（修复环节
  // 曾出现 LLM 连续失败后吐空壳通过校验的情况）。
  // #11（V2 扩展）：intents 非空时闸门放宽为「全局 + 各 phase + 各意图局部规则 +
  // 各意图脚本步」总和 > 0（意图可以只由局部规则或脚本驱动；脚本步同样产出候选动作，
  // 见 decisionSurfaceUnitsOf 的头注）；intents 空/省略 ⇒ 与 V1 逐字节同一判据。
  // 守卫不放水：空脚本 / 缺 `then` 的步不算政策面（actionableScriptStepsOf），
  // off 臂的脚本按未知键拒收 ⇒ 也不计入。
  // M3：`ph.rules?.length` 在 `ph` 为 null / 标量时抛 TypeError ⇒ 逐成员守卫
  const phaseRuleCount = (phases: unknown): number => {
    if (!Array.isArray(phases)) return 0
    return phases.reduce((n, ph) => {
      const rules = (ph as unknown as { rules?: unknown } | null)?.rules
      return n + (Array.isArray(rules) ? rules.length : 0)
    }, 0)
  }
  const totalRules = (Array.isArray(plan.rules) ? plan.rules.length : 0) + phaseRuleCount(plan.phases)
  // 方案 B P2 修正：**脚本步也是政策面**。此处原先只数规则，于是「开局全靠 intent.script
  // 组织、全局/相位/局部规则都是后期条件」的合法 V2 树被误判成「100% fallback」——
  // 运行时脚本整体前置在该意图局部链之前，步的 `then` 就是候选动作来源，与规则同一职能。
  // 判据单一来源 = scriptStepUnitCountOf / actionableScriptStepsOf（结构判据，不看数值）。
  // off 臂（optionSequences === false）**不计**：那里 script 按未知键拒收（#21），
  // 纯脚本树在 off 臂确实没有政策面，闸门必须照旧报出（控制臂不放水）。
  const intentScriptStepCount = isV2 && optionSequences
    ? scriptStepUnitCountOf((plan as GamePlanV2).intents)
    : 0
  if (intentCount === 0) {
    if (totalRules + reflexRuleCount === 0) {
      issues.push(fail("rules", "plan has zero rules (100% fallback is not a valid decision tree; output substantive rules)"))
    }
  } else if (totalRules + reflexRuleCount + intentRuleCount + intentScriptStepCount === 0) {
    issues.push(fail("rules", "plan has zero rules across global + phases + intents and no usable script step (100% fallback is not a valid decision tree; output substantive rules, or intent-local rules / script steps when the intents carry the policy)"))
  }

  // B4（2026-11-09）：**近退化判据**。既有判据只拒「零规则」，于是「一条规则」或
  // 「多条但全是无条件、同一种动作」的计划照样通过——这类产物的决策面实际上不存在
  // （永远命中同一拍），读数却与真正有选择面的计划混在同一个分组里。
  //
  // 刻意用 **warning 不用 fail**：①历史归档里有这类计划，硬拒会把旧产物变成回归；
  // ②turn-cap 兜底稿必须仍能落盘成 diagnostic-only 证据（`admissible` 由落盘闸判，不由 validate 判）；
  // ③真正的准入拦截点在 `assessArtifactQuality`（`nearDegenerate` 直接进 `admissible=false`）。
  // 单元口径（方案 B P2 修正）：**规则三种形态 + V2 脚本步**，与零规则闸 / 纯壳 #7 同源
  // （`decisionSurfaceUnitsOf`）。只数规则会让纯脚本树读成「0 条单元」⇒ 近退化**漏报**；
  // 而数的口径与零规则闸不一致时，同一棵树会同时"没有政策面"又"不在近退化里"。
  // 两条子判据都只读结构、不看数值：
  //   ① 决策面只有 1 个单元（规则或脚本步）；
  //   ② 有 ≥2 个单元，但**全部**无条件（规则 `when` / 步 `checkpoint` 缺省或空数组）且动作种类只有一种。
  {
    const units = decisionSurfaceUnitsOf(plan, { scriptSteps: isV2 && optionSequences })
    const nearDegenerateReasons: string[] = []
    if (units.length === 1) nearDegenerateReasons.push("only one rule or script step in the whole decision surface")
    if (units.length >= 2) {
      const everyUnconditional = units.every((unit) => !unit.conditional)
      const cases = new Set(units.map((unit) => unit.actionCase))
      if (everyUnconditional && cases.size === 1) {
        nearDegenerateReasons.push("every rule/script step is unconditional and all of them pick the same action_case")
      }
    }
    if (nearDegenerateReasons.length > 0) {
      warnings?.push(fail("rules",
        `near-degenerate decision surface (${nearDegenerateReasons.join("; ")}) — it passes the zero-rule check but has essentially no choice left; the artifact is kept for diagnostics, and the landing gate marks it inadmissible (see artifact-quality.ts nearDegenerate)`))
    }
  }

  // fallback（强制）
  if (!FALLBACK_POLICIES.has(plan.fallback?.policy)) {
    issues.push(fail("fallback.policy", `unknown fallback policy: ${String(plan.fallback?.policy)}`))
  } else if (plan.fallback.policy === "baseline") {
    // 2026-09-29（评测口径）：**本管线不启用启发式兜底**——`baseline` 把决策交给
    // 内置启发式策略，于是"计划树的覆盖缺口"与"外部启发式的行为"在读数和产物里
    // 无法分离（同一棵树的 fallback 读数不再只由树决定）。这是一条**operator policy**
    // 的劝告性 warning（非阻断：历史归档里已有 baseline 计划，硬拒会变成回归）。
    // 后果口径见 prompts/plan-schema-spec.md 的 `fallback.policy` 条目与
    // plan-player-io.ts 的 applyActionFallback 注释块。
    warnings?.push(fail("fallback.policy",
      "baseline hands unmatched decisions to the engine's built-in heuristic — this pipeline does not use the heuristic fallback (operator policy: the fallback must stay a deterministic function of the tree, so the coverage reading stays comparable). Prefer conservative / declare_end and cover the gap with explicit rules that spend the remaining dice"))
  }

  // F1：引用-未设置 flag 警告（劝告性，**不阻断**——跨层/跨计划可能由另一层置位，
  // 静态无法判定；本层只报"本计划内没有任何 sets/setsTurn 置过该名字"）。
  // 分域：plan.flag.* 只认 sets 的置位；plan.turnFlag.* 只认 setsTurn 的置位。
  if (sequenceFields) {
    const warned = new Set<string>()
    for (const ref of usage.refs) {
      const key = `${ref.scope}:${ref.name}`
      if (warned.has(key)) continue
      const set = ref.scope === "game" ? usage.setGame : usage.setTurn
      if (set.has(ref.name)) continue
      warned.add(key)
      warnings.push(fail(ref.path, ref.scope === "game"
        ? `plan.flag.${ref.name} is never set by any rule's "sets" in this plan — the condition is always false inside this tree (game-scope flags may also be set by the other portfolio layer, so a cross-layer flag is legitimate; this check only sees one plan)`
        : `plan.turnFlag.${ref.name} is never set by any rule's "setsTurn" in this plan — turn-scope flags are also cleared at every round change, so a turn flag is not a cross-round counter (turn flags may be set by the other portfolio layer; this check only sees one plan)`))
    }
  }

  if (opts?.strictV2IntentGuards === true && plan.version === "GamePlanV2") {
    validateStrictV2IntentGuards(plan as GamePlanV2, issues, warnings)
  }

  return { ok: issues.length === 0, issues, warnings }
}

function collectLeafConditions(when: readonly WhenConditionV1[] | undefined): SimpleWhenConditionV1[] {
  const out: SimpleWhenConditionV1[] = []
  for (const c of when ?? []) {
    if (!c || typeof c !== "object") continue
    if (isAnyOfWhenCondition(c)) {
      out.push(...collectLeafConditions(c.anyOf))
    } else if (typeof (c as SimpleWhenConditionV1).field === "string") {
      out.push(c as SimpleWhenConditionV1)
    }
  }
  return out
}

function isDefensiveSwitchLeaf(c: SimpleWhenConditionV1): boolean {
  return (
    (c.field === "self.active.hp" && (c.op === "<=" || c.op === "<"))
    || (c.field === "opp.threat.lethal" && c.op === "==" && c.value === true)
    || (c.field.endsWith(".alive") && c.value === false)
  )
}

function isDiceOrAffordGateLeaf(c: SimpleWhenConditionV1): boolean {
  return (
    (c.field.startsWith("dice.") && (c.op === ">=" || c.op === ">" || (c.op === "==" && typeof c.value === "number" && c.value > 0)))
    || (c.field.startsWith("self.canAfford.") && c.value === true)
  )
}

/**
 * G1 的**选择性**骰闸判据：该闸必须能对「一次本来可支付的换人」为假。
 *
 * `dice.total >= 1`（或 `> 0`）不算：换人本身消耗 1 枚任意骰，引擎只在骰数 ≥ 1 时才
 * 产出 `switchActive` 候选 ⇒ 该闸在候选存在的每一拍恒真，零选择性。同一形态正是
 * `fields-lint` 的 P4a（`soleTotalGE1`）判「zero selectivity — safe to delete the
 * condition」的对象：若 G1 接受它，作者会在「G1 要求加闸 → P4a 要求删闸 → 删了 G1 又拦」
 * 之间来回改，两条阻断规则永远无法同时满足。
 *
 * 有效闸 = 有预留语义的阈值（换人 1 骰 + 后续动作预算，如 `dice.total >= 2`）或
 * `self.canAfford.*`（技能可支付性，对换人动作本身不是恒真）。缺省/非数字 value 一律
 * 按有效处理（宁漏不误判：静态无法证明的形态不判成恒真）。
 */
function isSelectiveDiceOrAffordGateLeaf(c: SimpleWhenConditionV1): boolean {
  if (!isDiceOrAffordGateLeaf(c)) return false
  if (c.field !== "dice.total" || typeof c.value !== "number") return true
  if (c.op === ">=" && c.value <= 1) return false
  if (c.op === ">" && c.value <= 0) return false
  return true
}

function isNormalAttackSynergyLeaf(c: SimpleWhenConditionV1): boolean {
  return (
    c.field.startsWith("self.summons.")
    || c.field.startsWith("self.combatStatus.")
    || c.field.startsWith("self.active.hasStatus.")
    || c.field.startsWith("self.active.status.")
    || c.field.startsWith("opp.active.aura")
    || c.field.startsWith("opponent.active.aura")
  )
}

function isGenericCatchAllLeaf(c: SimpleWhenConditionV1): boolean {
  return c.field === "dice.total" || c.field === "hand.count"
}

function isBurstAction(then: DecisionRuleV1["then"] | undefined): boolean {
  return then?.action_case === "useSkill" && then?.skill_type === "burst"
}

/**
 * GamePlanV2 意图/局部规则硬护栏（`opts.strictV2IntentGuards === true` 时启用）：
 * - G1 (blocking): 非防卫性意图/局部 `switchActive` 必须带 `dice.*` 或 `self.canAfford.*` 门控，
 *   且该门控**有选择性**（`dice.total >= 1` 这类对可支付的换人恒真的闸不算，判据见
 *   `isSelectiveDiceOrAffordGateLeaf`，与 `fields-lint` 的 P4a 同源）；
 * - G2 (blocking): 无普攻协同入口的意图中禁止泛用 `normal_attack` 兜底规则/步；
 * - G3 (blocking): `unknown_deck` + `conservative` 时全局 `rules[]` 须含无条件 `declareEnd`；
 * - G4 (warning): `script` 含 `burst` 步但本地与全局链均无 `burst` 规则备份。
 */
function validateStrictV2IntentGuards(
  plan: GamePlanV2,
  issues: PlanValidationIssue[],
  warnings: PlanValidationIssue[],
): void {
  const intents = Array.isArray(plan.intents) ? plan.intents : []
  const globalRules = [
    ...(Array.isArray(plan.rules) ? plan.rules : []),
    ...(Array.isArray(plan.phases) ? plan.phases.flatMap((ph) => (Array.isArray(ph?.rules) ? ph.rules : [])) : []),
  ]
  const hasGlobalBurst = globalRules.some((r) => isBurstAction(r?.then))

  if (
    plan.context?.opponent?.kind === "unknown_deck"
    && (plan.fallback?.policy ?? "conservative") === "conservative"
  ) {
    const hasUncondEnd = (Array.isArray(plan.rules) ? plan.rules : []).some(
      (r) => r?.then?.action_case === "declareEnd" && (!Array.isArray(r.when) || r.when.length === 0),
    )
    if (!hasUncondEnd) {
      issues.push(
        fail(
          "rules",
          'strictV2IntentGuards(G3): unknown_deck conservative plan must include an unconditional terminal rule (when: [] -> then: declareEnd) in global rules[]',
          true,
        ),
      )
    }
  }

  for (let i = 0; i < intents.length; i++) {
    const intent = intents[i]
    if (!intent || typeof intent !== "object") continue
    const entryLeaves = collectLeafConditions(intent.entry_when)
    const isDefensiveIntent = intent.kind === "survive" || intent.kind === "exit"
    const hasNaSynergy = entryLeaves.some(isNormalAttackSynergyLeaf)

    const entries: Array<{ path: string; localWhen: readonly WhenConditionV1[] | undefined; then: DecisionRuleV1["then"] | undefined }> = [
      ...(Array.isArray(intent.rules)
        ? intent.rules.map((r, rIdx) => ({ path: `intents[${i}].rules[${rIdx}].then`, localWhen: r?.when, then: r?.then }))
        : []),
      ...(Array.isArray(intent.script?.steps)
        ? intent.script.steps.map((s, sIdx) => ({ path: `intents[${i}].script.steps[${sIdx}].then`, localWhen: s?.checkpoint, then: s?.then }))
        : []),
    ]

    for (const entry of entries) {
      const localLeaves = collectLeafConditions(entry.localWhen)
      const combinedLeaves = [...entryLeaves, ...localLeaves]

      if (entry.then?.action_case === "switchActive") {
        const isDefensive = isDefensiveIntent || combinedLeaves.some(isDefensiveSwitchLeaf)
        const hasDiceGate = combinedLeaves.some(isSelectiveDiceOrAffordGateLeaf)
        if (!isDefensive && !hasDiceGate) {
          issues.push(
            fail(
              entry.path,
              `strictV2IntentGuards(G1): offensive switchActive in intent "${intent.id}" requires a dice.* or self.canAfford.* gate with selectivity in entry_when or local when/checkpoint — dice.total >= 1 (or > 0) does not count: a switch itself costs 1 any die, so that gate is always true for a payable switch (same judgement as the lint's P4a). Use a reservation threshold (e.g. dice.total >= 2, or the exact element budget the switch plus its follow-up needs) or self.canAfford.<skillId>.*`,
              true,
            ),
          )
        }
      }

      if (
        entry.then?.action_case === "useSkill"
        && entry.then?.skill_type === "normal_attack"
        && !(Array.isArray(entry.then.prefer_reaction) && entry.then.prefer_reaction.length > 0)
        && entry.then.kills !== true
        && typeof entry.then.damage_min !== "number"
      ) {
        const genericLocal = localLeaves.every(isGenericCatchAllLeaf)
        if (!hasNaSynergy && genericLocal) {
          issues.push(
            fail(
              entry.path,
              `strictV2IntentGuards(G2): generic normal_attack catch-all in intent "${intent.id}" without summon/status/aura synergy shadows global rules`,
              true,
            ),
          )
        }
      }
    }

    const hasScriptBurst = Array.isArray(intent.script?.steps) && intent.script.steps.some((s) => isBurstAction(s?.then))
    const hasLocalBurst = Array.isArray(intent.rules) && intent.rules.some((r) => isBurstAction(r?.then))
    if (hasScriptBurst && !hasLocalBurst && !hasGlobalBurst) {
      warnings.push(
        fail(
          `intents[${i}].script`,
          `strictV2IntentGuards(G4): intent "${intent.id}" schedules a burst step in script without any local or global burst rule backup`,
          false,
        ),
      )
    }
  }
}

// ── 数值字段规范化 ─────────────────────────────────────────────────────

/**
 * normalizePlanNumericFields / autoRepairPlan 的内部可变视图：GamePlanV1 的全部字段
 * + 可选 `intents`（GamePlanV2）。两个函数的签名对 V1/V2 都成立（泛型保型），实现
 * 体在 V1 字段之外只对 `intents` 做增量处理——**V1 输入下逐字节不变**（`intents`
 * 缺省 ⇒ 该分支 no-op，不会凭空写入键，planId 不受影响）。
 */
interface MutablePlanV1V2 extends Omit<GamePlanV1, "version"> {
  version: "GamePlanV1" | "GamePlanV2"
  intents?: PlanIntentV2[]
  reflexRules?: DecisionRuleV1[]
}

/**
 * 死规则判据里「`card_def_id` 该不该删」的**唯一分流点**（`auto-repair` 与意图局部规则共用）。
 *
 * - 本副牌的牌 ⇒ 保留；
 * - 版本表里确有的**行动牌**但不在本副牌 ⇒ **保留**（可能由本副牌某张牌/技能生成，例如
 *   星斗归位生成雷楔；来源未验证，标进 `advisories`，不静默删除）；
 * - 表内查无 / 不是行动牌 ⇒ 删除（死规则）；
 * - 没有版本词表 ⇒ 维持旧行为（删除）：没有词表就不猜，也不把不存在的 id 当通过。
 */
/**
 * 卡来源判定的词表解析（**唯一解析点**：`autoRepairPlan` 与 `validateGamePlan` 共用，
 * 调用方不必逐个接线）。
 *
 * 优先级：
 * ① `ctx.cardVocabulary`（调用方显式给的版本卡表，可以是「随包 latest + 版本不明」形态）；
 * ② 否则由 `ctx.data` + `plan.context.gameVersion` 派生——`data` 已是某一个版本的权威
 *    词表，计划声明了 `gameVersion` 就当**钉死版本**用，未声明则保留但**标注版本不明**；
 * ③ 两者都没有 ⇒ `undefined`，`classifyCardRef` 返回 `missing-context`，
 *    **维持旧拒绝/旧删除**（没有词表就不猜，绝不把不存在的 id 当通过）。
 */
function resolveCardVocabulary(
  ctx: PlanValidationContext,
  plan: { context?: { gameVersion?: string } } | null | undefined,
): CardVocabulary | undefined {
  if (ctx.cardVocabulary !== undefined) return ctx.cardVocabulary
  const data = ctx.data
  if (data === undefined) return undefined
  const declared = plan?.context?.gameVersion
  return {
    entities: data.entities,
    versionLabel: declared ?? "(version data)",
    versionUnknown: declared === undefined,
  }
}

function cardRefKeptByAutoRepair(
  cardDefId: number,
  deckCards: ReadonlySet<number>,
  cardVocabulary: CardVocabulary | undefined,
  advisories: string[],
  dropped: string[],
  where: string,
): boolean {
  if (deckCards.has(cardDefId)) return true
  const provenance = classifyCardRef(cardDefId, { deckCards, vocab: cardVocabulary })
  if (provenance.acceptable) {
    advisories.push(`${where}: card_def_id ${cardDefId} kept as a declared intent — source unverified (${provenance.note})`)
    return true
  }
  dropped.push(`${where}: card_def_id ${cardDefId} not in deck${provenance.cls === "missing-context" ? " (no version card table to verify it)" : ""}`)
  return false
}

/** 意图局部规则的死规则判据（与 autoRepairPlan 的 ruleAlive 同判据；消息带意图归属） */
function ruleAliveInIntent(
  intentId: string,
  r: DecisionRuleV1,
  deckCards: ReadonlySet<number>,
  cardVocabulary: CardVocabulary | undefined,
  advisories: string[],
  dropped: string[],
): boolean {
  if (r.then?.card_def_id !== undefined) {
    return cardRefKeptByAutoRepair(r.then.card_def_id, deckCards, cardVocabulary, advisories, dropped, `intent(${intentId}) rule(priority=${r.priority})`)
  }
  return true
}

/**
 * LLM 常把数字 id 写成字符串（"1605"）。在加载/生成后、校验前调用，
 * 把计划中的 id/数值字段统一为 number，避免 Set<number>.has("1605") 误判。
 *
 * P1 增量（GamePlanV2，设计 §8 P1 的 P0 遗留项 ②）：同一通道覆盖意图网——
 * `intents` / `intents[].rules` / `next` 的数组化（LLM 可能写单对象），
 * `entry_priority` / `next[].priority` / `horizon.min|max` 的数值化，
 * `entry_when` / `success_when` / `fail_when` / `interrupt_when` / 边 `condition`
 * 的字面量规范化，以及意图局部规则 then 的 `card_def_id` / `target`。
 */
export function normalizePlanNumericFields<T extends AnyGamePlanV1V2>(plan: T): T {
  const toNum = (v: unknown): unknown =>
    typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : v
  const out = structuredClone(plan) as unknown as MutablePlanV1V2
  // LLM 可能把数组写成单个对象
  const arr = <T>(v: T[] | T | undefined): T[] | undefined =>
    v === undefined || v === null ? undefined : Array.isArray(v) ? v : [v]
  if (out.opening) {
    out.opening.chooseActive = arr(out.opening.chooseActive) ?? []
    out.opening.mulligan = arr(out.opening.mulligan) ?? []
    out.opening.reroll = arr(out.opening.reroll) ?? []
  }
  out.phases = arr(out.phases) ?? []
  out.rules = arr(out.rules) ?? []
  // M3b（2026-09-20）：normalize **永不抛**——数组内的畸形成员（`null` / 标量 / 数组）
  // 一律**原样跳过**（不修、不删），留给紧随其后的 `validateGamePlan` 逐条报 issue。
  // 这里没有 dropped 通道（纯规范化，签名与形状契约不变）；计数由 validate 的 issue
  // 列表承担（逐条 path）。以下每个成员循环都以此口径守卫。
  for (const r of out.opening?.chooseActive ?? []) {
    if (!isPlainObject(r)) continue
    if (typeof r.characterDefId === "string") r.characterDefId = Number(r.characterDefId)
  }
  for (const r of out.opening?.mulligan ?? []) {
    if (!isPlainObject(r)) continue
    if (r.keep?.cardDefId !== undefined) r.keep.cardDefId = Number(r.keep.cardDefId)
    if (r.toss?.cardDefId !== undefined) r.toss.cardDefId = Number(r.toss.cardDefId)
    // P2-8：when 增量可选；数值字面量与规则链同一规范化通道（字符串化数字 "1" → 1）
    normalizeWhenValues(r.when, toNum)
  }
  // P2-9：selectCard 规则链（键存在才处理——旧计划无该键 ⇒ 对象/planId 形状逐字节不变）
  if (out.selectCard !== undefined) {
    out.selectCard = arr(out.selectCard) ?? []
    for (const r of out.selectCard) {
      if (!isPlainObject(r)) continue
      if (r.choose !== undefined && typeof r.choose.cardDefId === "string") {
        r.choose.cardDefId = Number(r.choose.cardDefId)
      }
      normalizeWhenValues(r.when, toNum)
    }
  }
  // V4 表达力扩展的数值规范化（**键存在才处理** ⇒ 无这些键的旧计划对象形状与 planId
  // 逐字节不变）。LLM 同样可能把数组写成单对象、把 defId/round/count 写成字符串：
  // 全部走与上文同一宽容口径。覆盖：
  // `opening.reroll[].buckets[]` 的 count/priority、`onDefeatChooseActive[]` 的
  // targetDefId/priority、顶层与意图级 `handPolicy` 各组的 cardDefId/priority/lastRound/round。
  const normalizeHandPolicyOf = (raw: unknown): void => {
    if (raw === undefined || !isPlainObject(raw)) return
    if (raw.protect !== undefined) raw.protect = arr(raw.protect as unknown[] | undefined) ?? []
    if (raw.preferDiscard !== undefined) raw.preferDiscard = arr(raw.preferDiscard as unknown[] | undefined) ?? []
    if (raw.latePlayMaxRound !== undefined) raw.latePlayMaxRound = arr(raw.latePlayMaxRound as unknown[] | undefined) ?? []
    for (const group of ["protect", "preferDiscard"] as const) {
      const list = raw[group]
      if (!Array.isArray(list)) continue
      for (const entry of list) {
        if (!isPlainObject(entry)) continue
        for (const key of ["cardDefId", "priority", "lastRound"] as const) {
          if (typeof entry[key] === "string") entry[key] = Number(entry[key])
        }
        normalizeWhenValues(entry.when as WhenConditionV1[] | undefined, toNum)
      }
    }
    const late = raw.latePlayMaxRound
    if (Array.isArray(late)) {
      for (const entry of late) {
        if (!isPlainObject(entry)) continue
        for (const key of ["cardDefId", "round"] as const) {
          if (typeof entry[key] === "string") entry[key] = Number(entry[key])
        }
        normalizeWhenValues(entry.when as WhenConditionV1[] | undefined, toNum)
      }
    }
  }
  for (const r of out.opening?.reroll ?? []) {
    if (!isPlainObject(r)) continue
    const reroll = r as { buckets?: RerollBucketV4[] | RerollBucketV4; intentIds?: string[] | string }
    if (reroll.buckets !== undefined) reroll.buckets = arr(reroll.buckets) ?? []
    if (Array.isArray(reroll.buckets)) {
      for (const bucket of reroll.buckets) {
        if (!isPlainObject(bucket)) continue
        for (const key of ["count", "priority"] as const) {
          if (typeof bucket[key] === "string") bucket[key] = Number(bucket[key])
        }
      }
    }
    if (reroll.intentIds !== undefined) reroll.intentIds = arr(reroll.intentIds) ?? []
    if (reroll.buckets !== undefined || reroll.intentIds !== undefined || r.keepOmni !== undefined) {
      if (typeof r.minKeep === "string") r.minKeep = Number(r.minKeep)
      normalizeWhenValues(r.when, toNum)
    }
  }
  if (out.onDefeatChooseActive !== undefined) {
    out.onDefeatChooseActive = arr(out.onDefeatChooseActive) ?? []
    for (const r of out.onDefeatChooseActive) {
      if (!isPlainObject(r)) continue
      for (const key of ["targetDefId", "priority"] as const) {
        if (typeof r[key] === "string") r[key] = Number(r[key])
      }
      normalizeWhenValues(r.when as WhenConditionV1[] | undefined, toNum)
    }
  }
  if (out.handPolicy !== undefined) normalizeHandPolicyOf(out.handPolicy)
  if (out.intents !== undefined) {
    out.intents = arr(out.intents) ?? []
    for (const intent of out.intents) {
      if (!isPlainObject(intent)) continue
      if (intent.handPolicy !== undefined) normalizeHandPolicyOf(intent.handPolicy)
    }
  }
  // M3b：`p.rules` 非数组时**不要**落进 allRules（旧口径会把 `{}` 当成一个"规则"塞进去，
  // 既污染遍历又在 autoRepair 的 `.filter` 处抛）；规则成员同样守卫。

  // L1-9：顶层 `budget.perTurn[]` 的数值规范化（`diceMax` 写成字符串 "3" → 3；`when`
  // 值走同一 `normalizeWhenValues` 通道），并在**单对象写成数组**时数组化（与 opening /
  // selectCard 同一宽容口径）。键存在才处理 ⇒ 旧计划对象形状逐字节不变。
  if (out.budget !== undefined && isPlainObject(out.budget)) {
    out.budget.perTurn = arr(out.budget.perTurn as PlanBudgetEntryV1[] | undefined) ?? []
    for (const entry of out.budget.perTurn) {
      if (!isPlainObject(entry)) continue
      if (typeof entry.diceMax === "string") entry.diceMax = Number(entry.diceMax)
      normalizeWhenValues(entry.when, toNum)
    }
  }
  // P1-4：`roles` 职责段的数值规范化（键存在才处理 ⇒ 旧计划对象形状/planId 逐字节不变）。
  // LLM 同样可能把数组写成单对象、把 defId/round 写成字符串：全部走同一宽容口径。
  if (out.roles !== undefined && isPlainObject(out.roles)) {
    const roles = out.roles as unknown as Record<string, unknown>
    if (typeof roles.opening === "string") roles.opening = Number(roles.opening)
    if (roles.carry !== undefined) {
      roles.carry = (arr(roles.carry as unknown[] | undefined) ?? []).map((v) => (typeof v === "string" ? Number(v) : v))
    }
    if (roles.equipment !== undefined) {
      roles.equipment = arr(roles.equipment as unknown[] | undefined) ?? []
      for (const entry of roles.equipment as unknown[]) {
        if (!isPlainObject(entry)) continue
        if (typeof entry.cardDefId === "string") entry.cardDefId = Number(entry.cardDefId)
        if (typeof entry.target === "string") entry.target = Number(entry.target)
      }
    }
    if (roles.switchTriggers !== undefined) {
      roles.switchTriggers = arr(roles.switchTriggers as unknown[] | undefined) ?? []
      for (const entry of roles.switchTriggers as unknown[]) {
        if (!isPlainObject(entry)) continue
        if (typeof entry.to === "string") entry.to = Number(entry.to)
        normalizeWhenValues(entry.when as WhenConditionV1[] | undefined, toNum)
      }
    }
    if (roles.skillChain !== undefined) {
      roles.skillChain = arr(roles.skillChain as unknown[] | undefined) ?? []
      for (const entry of roles.skillChain as unknown[]) {
        if (!isPlainObject(entry)) continue
        if (typeof entry.round === "string") entry.round = Number(entry.round)
        if (typeof entry.characterDefId === "string") entry.characterDefId = Number(entry.characterDefId)
        if (typeof entry.skillDefId === "string") entry.skillDefId = Number(entry.skillDefId)
      }
    }
  }
  if (out.version === "GamePlanV2" && out.reflexRules !== undefined) {
    out.reflexRules = arr(out.reflexRules) ?? []
  }
  const reflexRules = out.version === "GamePlanV2" ? out.reflexRules ?? [] : []
  const reflexRuleSet = new Set<unknown>(reflexRules)
  const allRules = [
    ...(out.rules ?? []),
    ...reflexRules,
    ...(out.phases ?? []).flatMap((p) => (isPlainObject(p) && Array.isArray(p.rules) ? p.rules : [])),
  ]
  for (const r of allRules) {
    if (!isPlainObject(r)) continue
    if (reflexRuleSet.has(r) && typeof (r as { priority?: unknown }).priority === "string") {
      r.priority = Number((r as { priority?: unknown }).priority)
    }
    normalizeRuleNumericFields(r, toNum)
  }
  for (const p of out.phases ?? []) {
    if (!isPlainObject(p)) continue
    normalizeWhenValues(p.when, toNum)
  }
  // ── GamePlanV2 意图网（键存在才处理：V1 输入不新增键，planId/形状不变）──
  if (out.intents !== undefined) {
    out.intents = arr(out.intents) ?? []
    for (const intent of out.intents) {
      if (!isPlainObject(intent)) continue
      if (typeof (intent as { entry_priority?: unknown }).entry_priority === "string") {
        intent.entry_priority = Number(intent.entry_priority)
      }
      if (isPlainObject(intent.horizon)) {
        if (typeof intent.horizon.min === "string") intent.horizon.min = Number(intent.horizon.min)
        if (typeof intent.horizon.max === "string") intent.horizon.max = Number(intent.horizon.max)
      }
      // M3b：保持既有的"单对象 → 数组"归一（LLM 常见形态，见 game-plan-v2.test.ts 的
      // 「写成单对象时数组化」用例）；畸形成员（`[null]` / 标量）由下面的成员守卫跳过，
      // 留给 validate 报 issue。`null` → `[]` 是 `arr()` 的既有语义（与 phases/rules 同一
      // 通道），不在本次改动范围。
      intent.rules = arr(intent.rules) ?? []
      for (const r of intent.rules) {
        if (!isPlainObject(r)) continue
        // 意图局部 priority 参与局部链排序（§4.2 D），字符串形态会让 comparator 落 NaN
        // ⇒ 必须数值化。**只对 V2 的意图局部规则做**：全局/phase 规则的 priority 规范化
        // 属 V1 行为面（P1 明令逐字节不变），不在本次改动范围。
        if (typeof (r as { priority?: unknown }).priority === "string") r.priority = Number(r.priority)
        normalizeRuleNumericFields(r, toNum)
      }
      normalizeWhenValues(intent.entry_when, toNum)
      normalizeWhenValues(intent.success_when, toNum)
      normalizeWhenValues(intent.fail_when, toNum)
      normalizeWhenValues(intent.interrupt_when, toNum)
      if (intent.next !== undefined) {
        intent.next = arr(intent.next) ?? []
        for (const edge of intent.next) {
          if (!isPlainObject(edge)) continue
          if (typeof (edge as { priority?: unknown }).priority === "string") edge.priority = Number(edge.priority)
          normalizeWhenValues(edge.condition, toNum)
        }
      }
    }
  }
  return out as unknown as T
}

/** 单条规则的数值字段规范化（全局 / phase / intent 局部共用同一实现；畸形成员由调用方守卫） */
function normalizeRuleNumericFields(r: DecisionRuleV1, toNum: (v: unknown) => unknown): void {
  if (!isPlainObject(r)) return
  const normalizeThen = (then: DecisionRuleV1["then"] | undefined): void => {
    if (!isPlainObject(then)) return
    if (typeof then.card_def_id === "string") then.card_def_id = Number(then.card_def_id)
    if (typeof then.target === "string") {
      // 数字 target（角色 defId，或支援牌的支援 defId）：字符串化 id 归一回数字（"1605" → 1605），
      // 否则 matchTarget 的 typeof number 检查直接 return false → 运行时死规则。
      // opponent.active / opponent.benched 等字符串哨兵保持原样（toNum 不转换）。
      then.target = toNum(then.target) as number | "opponent.active" | "opponent.benched"
    }
  }
  normalizeThen(r.then)
  if (Array.isArray(r.thenFallbacks)) {
    for (const option of r.thenFallbacks) {
      if (isPlainObject(option)) normalizeThen(option.then)
    }
  }
  // F4：anyOf 成员与顶层原子同样规范化（组内成员逐条走同一通道）
  normalizeWhenValues(r.when, toNum)
}

/** when 列表的数值字面量规范化（F4：递归进 anyOf 成员组） */
function normalizeWhenValues(
  when: WhenConditionV1[] | undefined,
  toNum: (v: unknown) => unknown,
): void {
  // Do not repair malformed model output here: leave it intact for validateWhen.
  if (!Array.isArray(when)) return
  for (const c of when) {
    if (!isPlainObject(c)) continue
    if (isAnyOfWhenCondition(c)) {
      normalizeWhenValues(c.anyOf, toNum)
      continue
    }
    if (typeof c.value === "string" && !c.value.startsWith("$")) {
      c.value = toNum(c.value) as number | string | boolean
    }
  }
}

// ── 自动修复：机械移除引用非牌表 defId 的死规则 + mulligan 空键规范化 ────

/** 空对象 `{}`（非 null / 非数组 / 零键）——P5 判据的"空键"形态 */
function isEmptyObjectValue(o: unknown): boolean {
  return o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o as object).length === 0
}

/**
 * mulligan 选择键是否"存在"：缺省 / null / 空对象 `{}` 一律视为不存在
 * （2026-09-13 统一口径，见 autoRepairPlan ② 与本文件 opening.mulligan 校验）。
 */
function hasMulliganSelector(sel: MulliganRuleV1["keep"] | MulliganRuleV1["toss"]): boolean {
  return sel !== undefined && sel !== null && !isEmptyObjectValue(sel)
}

/**
 * 自动修复（author CLI 用）：
 * ① 删除引用了不在己方牌表中的 card_def_id / characterDefId 的规则与 opening
 *    条目——这些规则永远不会命中（死规则），静默移除不改变可执行语义；
 * ② P5 mulligan 空键规范化（设计文档 §3.4 约定的"双保险"第二腿；与
 *    normalizePlanNumericFields 同通道）：**任一键为 `{}` 一律视为该键不存在**
 *    （2026-09-13 起，此前只处理"两键同时在且其一为 {}"）——删空键后若条目
 *    两键皆无（含原本就只有 `{keep:{}}` / `{toss:{}}` 的形态），则**整条移除**
 *    该 mulligan 条目并记 dropped。语义等价论证见函数内注释。
 * 返回修复后的计划与被移除/规范化条目清单（dropped，与既有修复项同一通道）。
 *
 * ⚠️ 口径变更（2026-09-13）：两键皆空的条目由"规范化保留"改为**整条移除**，
 * 因此 **mulligan 条数（含 pattern-stats 的 P5/P7 观察量与 trend 侧的条目数）
 * 在修复后可能与进入修复前的稿子相差一条**——这是本次变更的预期后果，
 * 口径注记同步 docs/oracle-free-harness-metrics.md §5.7 / §12。
 *
 * planId 敏感性（调用方顺序核对）：两个调用方都是
 * normalizePlanNumericFields → autoRepairPlan → sampling → computePlanId
 * （run-plan-author.prepareCandidate / run-plan-reflect.finalizeMerged），
 * 即 planId 在修复**之后**重算，内容变化必然反映进 planId；autoRepairPlan 自身
 * 不改 planId（只改内容），不存在"内容变了而 planId 陈旧"的窗口。
 */
export function autoRepairPlan<T extends AnyGamePlanV1V2>(
  plan: T,
  ctx: PlanValidationContext,
): { plan: T; dropped: string[]; advisories: string[] } {
  const deckCards = new Set(ctx.deck.cards)
  const deckCharacters = new Set(ctx.deck.characters)
  const dropped: string[] = []
  /** 保留但**来源未验证**的卡引用（不阻塞、不落 dropped，见 cardRefKeptByAutoRepair） */
  const advisories: string[] = []
  // 词表解析单点（ctx.cardVocabulary 优先，否则由 ctx.data + 计划声明的 gameVersion 派生）
  const cardVocabulary = resolveCardVocabulary(ctx, plan as unknown as { context?: { gameVersion?: string } })
  const out = structuredClone(plan) as unknown as MutablePlanV1V2

  // M3b（2026-09-20）：**auto-repair 永不抛**。数组内的畸形成员（`null` / 标量 / 数组）
  // 与"非数组的容器键"（如 `phases: {}`、`rules: {}`）一律**原样保留**（不修、不删）并
  // 记进 `dropped`（措辞以 `malformed` 开头，与"真删除死规则"区分）；权威报错由紧随其后的
  // `validateGamePlan` 承担（逐条 path + 明确措辞）。此前的 `(p.rules ?? []).filter(...)`
  // 对 `rules:{}` / `phases:[null]` 直接抛 TypeError。
  const malformedNote = (path: string, v: unknown): void => {
    dropped.push(`malformed ${path}: ${typeLabelOf(v)} (kept as-is; validateGamePlan reports it)`)
  }
  /** 逐条过滤：畸形成员保留（返回 true）并记账 */
  const filterRules = (
    list: readonly unknown[],
    pathOf: (i: number) => string,
    alive: (r: DecisionRuleV1) => boolean,
  ): DecisionRuleV1[] =>
    list.filter((r, i) => {
      if (!isPlainObject(r)) {
        malformedNote(pathOf(i), r)
        return true
      }
      return alive(r as unknown as DecisionRuleV1)
    }) as DecisionRuleV1[]

  const ruleAlive = (r: DecisionRuleV1): boolean => {
    if (r.then?.card_def_id !== undefined) {
      return cardRefKeptByAutoRepair(r.then.card_def_id, deckCards, cardVocabulary, advisories, dropped, `rule(priority=${r.priority})`)
    }
    return true
  }
  if (Array.isArray(out.rules)) {
    out.rules = filterRules(out.rules, (i) => `rules[${i}]`, ruleAlive)
  } else if (out.rules !== undefined) {
    malformedNote("rules", out.rules)
  }
  if (out.version === "GamePlanV2") {
    if (Array.isArray(out.reflexRules)) {
      out.reflexRules = filterRules(out.reflexRules, (i) => `reflexRules[${i}]`, ruleAlive)
    } else if (out.reflexRules !== undefined) {
      malformedNote("reflexRules", out.reflexRules)
    }
  }
  if (Array.isArray(out.phases)) {
    out.phases = out.phases.map((p, i) => {
      if (!isPlainObject(p)) {
        malformedNote(`phases[${i}]`, p)
        return p
      }
      const rules = (p as { rules?: unknown }).rules
      if (rules !== undefined && !Array.isArray(rules)) {
        malformedNote(`phases[${i}].rules`, rules)
        return p
      }
      return { ...p, rules: filterRules(rules ?? [], (j) => `phases[${i}].rules[${j}]`, ruleAlive) }
    })
  } else if (out.phases !== undefined) {
    malformedNote("phases", out.phases)
  }
  // GamePlanV2：意图局部规则走同一死规则判据（P1 增量；计划无 intents 键 ⇒ 零变化）
  if (Array.isArray(out.intents)) {
    out.intents = out.intents.map((intent, i) => {
      if (!isPlainObject(intent)) {
        malformedNote(`intents[${i}]`, intent)
        return intent
      }
      const rules = (intent as { rules?: unknown }).rules
      if (rules !== undefined && !Array.isArray(rules)) {
        malformedNote(`intents[${i}].rules`, rules)
        return intent
      }
      return {
        ...intent,
        rules: filterRules(rules ?? [], (j) => `intents[${i}].rules[${j}]`, (r) => ruleAliveInIntent(String(intent.id), r, deckCards, cardVocabulary, advisories, dropped)),
      }
    })
  }

  if (out.opening) {
    out.opening.chooseActive = (Array.isArray(out.opening.chooseActive) ? out.opening.chooseActive : []).filter((r, i) => {
      if (!isPlainObject(r)) {
        malformedNote(`opening.chooseActive[${i}]`, r)
        return true
      }
      if (!deckCharacters.has(r.characterDefId)) {
        dropped.push(`opening.chooseActive: character ${r.characterDefId} not in deck`)
        return false
      }
      return true
    })
    out.opening.mulligan = (Array.isArray(out.opening.mulligan) ? out.opening.mulligan : []).flatMap((r, i) => {
      if (!isPlainObject(r)) {
        malformedNote(`opening.mulligan[${i}]`, r)
        return [r]
      }
      const bad = [r.keep?.cardDefId, r.toss?.cardDefId]
        .some((id) => id !== undefined && !deckCards.has(id))
      if (bad) {
        dropped.push("opening.mulligan: entry references card not in deck")
        return []
      }
      // ② P5 空键规范化（§3.4，2026-09-13 修订：任一键为空 `{}` 即视为该键不存在；
      // 两键皆无则整条移除——此前只删一个空键、保留另一键）——语义等价论证
      // （读 plan-player-io.ts chooseMulligan 的 switchHands 处理逐点核对）：
      //   · schema 侧 MulliganRuleV1 的 keep/toss 均为可选（game-plan-v1.ts:86-90），
      //     删键后对象仍是合法 mulligan 条目；
      //   · 执行侧只判 truthy（`if (rule.keep)` / `if (rule.toss)`），`{}` 为 truthy
      //     但 hitDef/hitTag 恒 false（`cardDefId !== undefined` / `cardTag !== undefined`
      //     对空对象恒 false）→ 空键对 kept / tossed 集合零贡献；删键后该分支直接
      //     跳过，两者对 removed / kept.size / anyRuleEngaged / trace（matchedRule、
      //     fallbackPolicy、notes）的影响逐点一致——执行路径从不读 keep/toss 的
      //     "键是否存在"，只读其 cardDefId / cardTag 值；
      //   · 两键皆无的条目对 kept/tossed 零贡献、when 也不参与决策，整条移除与
      //     "保留一条谁都不命中的规则"执行语义逐点相同（chooseMulligan 里该条目
      //     恒不 engage，不计入 removed/kept，也不会写 matchedRule）；
      //   · 校验侧 hasMulliganSelector 与自动修复同口径——两键皆无的残留条目
      //     会被 validate 报 "mulligan rule needs keep or toss"，故修复必须整条移除，
      //     否则会留下一条不可修复 issue。
      // 只有"存在但为空对象"的键才需要规范化；两键都缺省的形态不在本修复范围
      // （validate 的 keep/toss 闸会报，交回 LLM 修）。
      const emptyKeep = isEmptyObjectValue(r.keep)
      const emptyToss = isEmptyObjectValue(r.toss)
      if (!emptyKeep && !emptyToss) return [r]
      const keepGone = !hasMulliganSelector(r.keep)
      const tossGone = !hasMulliganSelector(r.toss)
      if (keepGone && tossGone) {
        dropped.push(`opening.mulligan[${i}]: removed entry with no keep/toss selector (empty {} counts as absent; entry dropped — mulligan entry counts shift from 2026-09-13 on)`)
        return []
      }
      const goneKeys = [emptyKeep ? "keep" : null, emptyToss ? "toss" : null].filter((k): k is "keep" | "toss" => k !== null)
      for (const k of goneKeys) {
        if (k === "keep") delete r.keep
        else delete r.toss
      }
      dropped.push(`opening.mulligan[${i}]: removed empty ${goneKeys.join(" and ")} {} (byte-level normalization, no semantic change)`)
      return [r]
    })
  }
  return { plan: out as unknown as T, dropped, advisories }
}

/**
 * auto-repair 记账的分流计数（M3b，2026-09-21）：`autoRepairPlan` 的 `dropped` 现在同时
 * 承载**两类**条目——① **真删除**的死规则 / 空 mulligan 条目；② **原样保留**的畸形 JSON
 * 成员（措辞以 `malformed ` 开头，见上方 `malformedNote`；保留的理由 = auto-repair 只做
 * 无假阳性的机械修复，权威报错交给紧随其后的 `validateGamePlan`）。
 *
 * 两类混在一个计数里会把"保留"读成"删除"，故分类器与文案**单一来源在此**（消费方 =
 * `cli/run-plan-reflect.ts` / `cli/run-plan-author.ts` 的 prompt 与 console 行，
 * 勿各自实现前缀判据）。
 */
export function autoRepairCounts(dropped: readonly string[]): { removed: number; malformed: number } {
  const malformed = dropped.filter((d) => d.startsWith("malformed ")).length
  return { removed: dropped.length - malformed, malformed }
}

/** 英文记账行（进 prompt / 反馈 issues / statsNote；口径见 autoRepairCounts） */
export function autoRepairNote(dropped: readonly string[]): string {
  const { removed, malformed } = autoRepairCounts(dropped)
  const kept = malformed > 0 ? `, kept ${malformed} malformed entries as-is (validateGamePlan reports them)` : ""
  return `auto-repair: removed ${removed} dead rules/entries${kept}: ${dropped.join("; ")}`
}

// ── planId 内容寻址 ────────────────────────────────────────────────────
/**
 * 键排序的稳定序列化（computePlanId / computePortfolioId 共用）。
 *
 * 2026-09-20（H12）两处**与 JSON 语义对齐**的修正：
 * - **对象键：`undefined` 值整键跳过**。此前渲染成 `"key":undefined` ⇒
 *   `{a: undefined}` 与 `{}` 的哈希不同，而两者在 JSON（落盘形态）里逐字节相同；
 * - **数组元素：`undefined` 渲染成 `null`**（`JSON.stringify([undefined]) === "[null]"`）。
 *   此前 `[undefined].join(",")` 得到空串 ⇒ 长度信息丢失（`[undefined]` 与 `[]` 同哈希）。
 * 两者的目的同一：哈希只反映**落盘后可见的内容**，内存里的 `undefined` 不参与身份。
 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v === undefined ? null : v)).join(",")}]`
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value)
}

/**
 * computePlanId 的输入：V1 或 V2 树（判别键 = `version`）。
 * V2 的 `intents` 是普通对象键，稳定序列化天然纳入内容寻址（两棵树只差一条
 * `entry_priority` ⇒ planId 必须不同）；V1 对象无新键 ⇒ planId 逐字节不变。
 */
export type PlanIdInput =
  | (Omit<GamePlanV1, "planId"> & { planId?: string })
  | (Omit<GamePlanV2, "planId"> & { planId?: string })

/**
 * 内容寻址 planId：sha256（剔除 planId / parentPlanId / derivedFromPlanId / createdAt / sampling）
 * 前 12 位 hex。
 *
 * **谱系字段（parentPlanId / derivedFromPlanId）一律不进内容寻址**：parentPlanId 自始被剔除；
 * derivedFromPlanId（2026-10-26，ANALYSIS D10）是**谱系元数据**而非行为内容——同一棵行为树
 * 无论是单轮修订还是多轮修订链的末尾，planId 必须相同，否则「同内容同身份」不变量与
 * plan:gate 的零修订判据都会被谱系噪声打破。
 *
 * **口径变更（H12，2026-09-20）：`sampling` 退出内容寻址**。它是**生成侧元数据**
 * （temperature / seed / reasoningEffort / salvage），不是决策树的行为内容：
 * - 修订链上每一次 reflect 都会重写 `sampling`（`finalizeMerged` 无条件写 temperature）
 *   ⇒ 即使决策树逐字节未变，planId 也会变。`plan:gate` 的零修订（no-op）判据正是
 *   `base.computedPlanId === revised.computedPlanId`（`cli/run-plan-gate.ts`），此前
 *   该判据**永远不成立**（每个真正 no-op 的修订都被当成"有修订"跑完两批对局）。
 * - `salvage` 标注（`cli/plan-landing.ts` 的 `markSalvagePlan`）同理不再改变 planId：
 *   「文件内 planId 与文件内容一致」的不变量仍成立（planId 描述**行为内容**，
 *   salvage 描述**落盘语义**，后者不进哈希）。
 * 注意：剔除只影响**含 `sampling` 的计划**；无 sampling 的旧产物 planId 逐字节不变
 * （`stableStringify` 的 undefined 腿对落盘 JSON 亦然——落盘时 undefined 键本就不存在）。
 */
export function computePlanId(plan: PlanIdInput): string {
  // 剔除项 = 生成侧谱系/元数据（H12 + 2026-10-26 的双字段谱系口径）：
  // planId（自指）/ parentPlanId / derivedFromPlanId / createdAt / sampling。
  const {
    planId: _planId,
    parentPlanId: _parent,
    derivedFromPlanId: _derivedFrom,
    createdAt: _created,
    sampling: _sampling,
    ...rest
  } = plan
  // Tier 0 的空数组与省略完全等价；只有实际规则进入内容寻址。
  if ("reflexRules" in rest && Array.isArray(rest.reflexRules) && rest.reflexRules.length === 0) {
    delete rest.reflexRules
  }
  return createHash("sha256").update(stableStringify(rest)).digest("hex").slice(0, 12)
}
