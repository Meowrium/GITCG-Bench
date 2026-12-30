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
 * 标注口径（P2-7 枚举 schema 化、P0-6 能力清单、P1-8 证据等级）。
 *
 * 三件事各有一个真源，别的文件只许引用，不许各写一份：
 * 1. **枚举判定规则与反例**：{@link EXPRESSIBILITY_RULES} / {@link VERDICT_RULES} /
 *    {@link FAILURE_TYPE_RULES} / {@link CAPABILITY_CLASS_RULES}。每个取值都写「定义 + 判定规则 +
 *    反例」，反例优先用本仓真实记录里出现过的误判，避免规则被读成空话。
 * 2. **能力清单**（P0-6 的审查清单）：{@link CAPABILITY_INVENTORY}。任何「树/计划做不到」的说法
 *    先逐项对照它；能对上任一条就不是「语言不支持」，而是「当前计划未写」。
 * 3. **证据等级**（P1-8）：{@link EVIDENCE_GRADE_RULES}。没有逐拍快照的实时读数只有一个等级
 *    （转录一致、无法独立复算）；能从 `data/**`、`core/**` 静态推导的费用与卡牌机制单列，
 *    见 {@link STATIC_DERIVABLE_FACTS}。
 *
 * 历史映射单独保存（{@link FAILURE_TYPE_ALIASES}）：旧记录里出现过的两个非规范标签不并入枚举，
 * 只在统计时映射到规范值并保留原名，避免把历史改写掉。
 */

import type { FailureType, Finding, ReviewRecordV2, Verdict, Expressibility, CapabilityClass, EvidenceGrade, SecondReview } from "./schema.js"
import { CAPABILITY_CLASSES, EXPRESSIBILITY, FAILURE_TYPES, VERDICTS } from "./schema.js"

/** 口径版本：规则或反例有实质变更时 +1，汇总里带版本号 */
export const ANNOTATION_SPEC_VERSION = 1

/** 一条枚举取值的口径：定义、何时可用、什么时候判错 */
export interface EnumRule {
  /** 一句话定义（只写判据，不写例子） */
  definition: string
  /** 判定规则：满足什么条件才能用这个取值 */
  decisionRule: string
  /** 反例：本仓记录里出现过的误用，或一眼能判错的形态 */
  counterexamples: string[]
}

/** 能力分类的判定规则（P0-6 的核心区分） */
export const CAPABILITY_CLASS_RULES: Readonly<Record<CapabilityClass, EnumRule>> = {
  "plan-not-written": {
    definition: "现有 schema（ActionSpec / PlanConditionOp 与字段 / GamePlanV2 intent.script / when-then）能写出等价判断，缺的是计划里的规则或数值。",
    decisionRule: "只要能指出现有 schema 里的表达路径（哪怕写法冗长），就必须归此类；不能因为「本计划没写」就说语言不支持。",
    counterexamples: [
      "把「计划没有任何 declareEnd 规则」说成语汇缺位：ActionSpecV1.action_case 已含 declareEnd。",
      "把「单击斩杀」说成必须新增字段：then 侧 kills / damage_min 已按 preview 过滤。",
      "把「跨拍减费序列」说成系统不可表达：GamePlanV2 intent.script.steps 是有序脚本。",
    ],
  },
  "language-unsupported": {
    definition: "现有 schema 与引擎字段都没有等价表达，必须先新增字段/算子。",
    decisionRule: "逐项对照 CAPABILITY_INVENTORY 全部不覆盖，才能用这个取值，并在 evidence 里写「对照过哪些项」。",
    counterexamples: [
      "把「第二张阿圆是否值得再铺」说成不可表达：shouldEnterOverride 允许同名支援共存，阿圆的 usagePerRound/deductOmniCost 按实体计。",
      "把「对手身上的莲花酥」说成读不到：opponent.active.hasStatus.<defId> 已实现。",
    ],
  },
  "not-applicable": {
    definition: "这一拍不需要讨论表达力：动作与理由都一致，或该决策不在计划职责内。",
    decisionRule: "仅当 expressibility 为 expressible_hit 且没有补救动作时使用；否则必须给出前两类之一。",
    counterexamples: ["给纯 match 且理由一致的记录硬填 plan-not-written（会把「已经写对」误记成缺口）。"],
  },
}

/** expressibility 四值的判定规则与它们各自的能力分类 */
export const EXPRESSIBILITY_RULES: Readonly<Record<Expressibility, EnumRule & { capabilityClass: CapabilityClass }>> = {
  expressible_hit: {
    definition: "计划语汇可表达、规则也表达了同一判断。",
    decisionRule: "动作一致**且**能指出命中的规则/字段，且不是 fallback 或平局破译；理由不同时只能记成巧合命中并在 rationale 写明。",
    counterexamples: [
      "动作一致但树是 fallback 兜底（matchedRule=null）→ 不是 hit。",
      "动作一致但树看不到关键状态（#21 看不到莲花酥）→ 巧合命中，不能写成规则表达了判断。",
    ],
    capabilityClass: "not-applicable",
  },
  expressible_miss: {
    definition: "语汇可表达、计划没写。",
    decisionRule: "必须能指名表达路径（ActionSpec / 字段 / V2 / when-then），但本计划里没有对应规则或数值。",
    counterexamples: [
      "把 declareEnd 缺规则写成 not_expressible（#4 / #16）。",
      "把斩杀窗口写成需要新字段（#19）：kills/damage_min 已存在，缺的是规则。",
    ],
    capabilityClass: "plan-not-written",
  },
  underspecified: {
    definition: "单拍 V1 形态语义不足：需要跨拍序列、检查点或另一拍的前置关系才能表达。",
    decisionRule: "存在跨拍依赖或需要顺序/失败策略，且必须指出 V2 script.steps 或「另一拍」的表达路径；指不出路径就退回 expressible_miss。",
    counterexamples: [
      "把「调和换色 → 减费铺场 → 战技」写成系统不可表达（#15）：V2 已能表达。",
      "把「0 费产骰 → 改奇偶 → 重击」只写成语汇缺位（#20）：偶数枚举可写，V2 也能写序列。",
    ],
    capabilityClass: "plan-not-written",
  },
  not_expressible: {
    definition: "现有 schema 与引擎字段都没有等价表达。",
    decisionRule: "必须逐项对照 CAPABILITY_INVENTORY 且全部不覆盖；任一可用项存在时不得用此值。",
    counterexamples: [
      "declareEnd / kills / V2 / 同名支援 任一可用时仍写 not_expressible。",
      "把「计划没写 when 条件」写成语言不支持（字段已实现）。",
    ],
    capabilityClass: "language-unsupported",
  },
}

/** verdict 六值：判据 + 反例 */
export const VERDICT_RULES: Readonly<Record<Verdict, EnumRule>> = {
  match: {
    definition: "人工与树动作一致，且推理路径也一致。",
    decisionRule: "动作一致 + 命中同一判断；fallback 命中、平局破译、理由不同都不算 match（可记 equivalent 或 uncertain）。",
    counterexamples: ["树是 fallback 兜底却动作相同（#8）→ 只能是「动作相同、推理不同」，不能算规则表达了判断。"],
  },
  equivalent: {
    definition: "动作不同，但信息集内没有可判定的收益差。",
    decisionRule: "必须说明差异不改变后续收益（不是「我不知道哪个好」）。",
    counterexamples: ["把「优劣无确证」写成 equivalent：那是 uncertain。"],
  },
  human_better: {
    definition: "人工动作在玩家信息集内严格更优，且有反事实或可复核读数支撑。",
    decisionRule: "信息集内可判定 + 有反事实/可复核证据 + 第二复核；三缺一就降为 uncertain。",
    counterexamples: [
      "用 p0 私有骰色论证人工更优（#11）→ 信息集违规，已撤回。",
      "只看动作代价、不看后续收益就判人工更优（#14 第二张阿圆可能提供第二次减费）→ 未证明，应为 uncertain。",
    ],
  },
  tree_better: {
    definition: "树动作在信息集内严格更优，且有人工侧的反事实或可复核读数。",
    decisionRule: "与 human_better 对称：同样要求反事实与第二复核。",
    counterexamples: ["凭规则 reason 文本推断树更优——reason 只是静态文本，不是匹配证明。"],
  },
  uncertain: {
    definition: "优劣无确证，或证据等级不足以判定。",
    decisionRule: "证据不足、双方都合理、或反事实不可得时用本值；不得为了出结论升格为 human_better/tree_better。",
    counterexamples: ["把「没有树动作」写成 uncertain：那是 unavailable。"],
  },
  unavailable: {
    definition: "没有树动作，或该拍证据不可得。",
    decisionRule: "以 treeAction=null 且 treeAvailability=unavailable/structurally_absent 为准。",
    counterexamples: ["shadow 明确给了动作却写 unavailable。"],
  },
}

/** failureType 规范 12 值：判定规则 + 反例（标签可重叠，总数按赋值次数算） */
export const FAILURE_TYPE_RULES: Readonly<Record<FailureType, EnumRule>> = {
  no_rule: {
    definition: "计划里没有覆盖该判断的规则。",
    decisionRule: "能指出「该写什么规则的哪一条」而计划里没有；与 wrong_priority 的区别是没有可比规则，不是排序错。",
    counterexamples: ["把「字段可用但计划未用」写成独立标签——规范里归 no_rule（历史标签见 FAILURE_TYPE_ALIASES）。"],
  },
  wrong_priority: {
    definition: "有可比规则，但优先级/排序把更差的动作排在前面。",
    decisionRule: "同一候选集合里存在更优动作且它被规则链排在后面。",
    counterexamples: ["把「根本没有对应规则」写成 wrong_priority（应 no_rule）。"],
  },
  candidate_missing: {
    definition: "理想动作不在候选集合里。",
    decisionRule: "以引擎候选（过滤前）为准；过滤后缺失归 no_rule/discard_value，不归此类。",
    counterexamples: ["#14 曾判 candidate_missing，实测字段存在且动作在候选里 → 应为 wrong_priority。"],
  },
  dice_plan: {
    definition: "骰数/骰色/奇偶或费用规划不当。",
    decisionRule: "决策涉及产骰、调和、减费或奇偶，且规划错误可指认。",
    counterexamples: ["把「看不到对手骰色」写成 dice_plan：那是信息集问题。"],
  },
  discard_value: {
    definition: "弃牌/调和对象的价值判断错误。",
    decisionRule: "决策是 elementalTuning 或 mulligan，且被弃卡的价值可判定。",
    counterexamples: ["把静态禁弃造成的失真写成 discard_value（那是候选集合问题）。"],
  },
  action_right: {
    definition: "动作本身正确。",
    decisionRule: "与 verdict=match/equivalent 同时使用；不得与 human_better 并存。",
    counterexamples: ["动作正确却同时标 wrong_priority。"],
  },
  reaction_route: {
    definition: "元素反应路线选择错误。",
    decisionRule: "能指出另一条反应路线的收益差。",
    counterexamples: ["凭「角色属性」推元素附着（本会话已纠正）。"],
  },
  defense: {
    definition: "防守动作（换人/减伤/护盾）选择或代价比较错误。",
    decisionRule: "决策由威胁读数触发，且防守代价或后续行动权可比较。",
    counterexamples: ["把 threat 上界读数当成树误判（信息集内可辩护）。"],
  },
  tempo: {
    definition: "节奏/回合分配错误。",
    decisionRule: "能指出本回合与后续回合的资源分配差。",
    counterexamples: ["把跨拍依赖缺失写成 tempo 而不写能力分类。"],
  },
  hidden_info: {
    definition: "使用了当时不可见的信息。",
    decisionRule: "证据里必须能指出越界读取的字段（对手骰色/手牌等）。",
    counterexamples: ["用 p0 私有骰色论证（本会话 #11 已撤回）→ 判 hidden_info 而不是 engine_mismatch。"],
  },
  engine_mismatch: {
    definition: "引擎读数与规则/文档口径不一致。",
    decisionRule: "需要指出具体引擎字段或实现与预期不符，并给出复现路径。",
    counterexamples: ["把「信息集不可见」写成 engine_mismatch。", "把 threat 上界口径写成 engine_mismatch（上界是有意设计）。"],
  },
  other: {
    definition: "以上都不覆盖。",
    decisionRule: "必须写一句「为什么前 11 类都不适用」。",
    counterexamples: ["拿 other 兜底所有判不清的拍。"],
  },
}

/**
 * 历史标签映射（单独保存，不并入规范枚举）：旧记录里出现过、规范 12 值没有的字面量。
 * 统计时同时给「原始赋值」与「映射后」两个数，历史文本不改写。
 */
export const FAILURE_TYPE_ALIASES: Readonly<Record<string, { canonical: FailureType; note: string }>> = {
  rule_not_using_available_field: {
    canonical: "no_rule",
    note: "历史标签：字段已实现但计划没写规则。规范里缺的是规则，归 no_rule；原标签保留供检索。",
  },
  kill_missed: {
    canonical: "wrong_priority",
    note: "历史标签：漏掉单击斩杀窗口。规范里归 wrong_priority（有规则但没有击杀优先），原标签保留。",
  },
}

/** 证据等级三值：什么算可复算、什么只能按转录 */
export const EVIDENCE_GRADE_RULES: Readonly<Record<EvidenceGrade, EnumRule>> = {
  recomputable: {
    definition: "有逐拍证据文件（tick-evidence@1，含 stateView/pendingRequest/候选/规则/thenMiss）或可逐字节重算的产物。",
    decisionRule: "记录必须能指向 tickEvidencePath（或等价的已落盘产物），且该文件通过 validateTickEvidence。",
    counterexamples: ["把只有控制台打印的读数标 recomputable。", "把 JSON/JSONL 里的转录行当成逐拍快照。"],
  },
  "transcript-consistent-not-recomputable": {
    definition: "只有会话转录（mcp:/shadow: 打印），与转录一致但无法独立复算。",
    decisionRule: "没有逐拍快照、sigHash/traceSeq 缺失、或读数只在聊天记录里出现时用本值；引用时必须带这句话。",
    counterexamples: [
      "把 shadow 的 maxDamage 8 当可复算证据（#11）。",
      "把 mcp 打印的骰数/血量当静态可推导事实。",
    ],
  },
  "derived-from-static-code": {
    definition: "费用与卡牌机制可从 data/**、core/** 静态推导。",
    decisionRule: "只用于费用、元素构成、usage/减费规则这类能从源码读出的事实；预览伤害、威胁上界不算。",
    counterexamples: [
      "把预览伤害 5 当静态推导（+1 来源需要状态）。",
      "把「莲花酥 0 费」写进静态推导（源码 costSame(1)）。",
    ],
  },
}

/** 能力清单条目（P0-6 审查清单的一行） */
export interface CapabilityItem {
  id: string
  /** 能力一句话 */
  capability: string
  /** 源码位置（相对仓库根；括号里写本仓已知的两个检出位置） */
  source: string
  /** 用它可以在计划里怎么写 */
  expressibleAs: string
  /** 与本条冲突的常见错误结论 */
  counterexample: string
  /** 记录文本命中这些片段时，该记录必须对照本条 */
  triggers: RegExp[]
}

/** P0-6 审查清单：先列这些既有能力，再谈「不可表达 / 需新增字段」 */
export const CAPABILITY_INVENTORY: readonly CapabilityItem[] = [
  {
    id: "actionspec-declare-end",
    capability: "ActionSpec 已含 declareEnd 动作",
    source: "packages/gi-agent/src/runtime/plan-oneshot/game-plan-v1.ts（ActionSpecV1.action_case 含 declareEnd）",
    expressibleAs: "when（如 dice.total == 0 / 低价值局面）+ then.action_case = \"declareEnd\"",
    counterexample: "「计划没有任何 declareEnd 规则」是计划未写，不是语汇缺位（#4 / #16）。",
    triggers: [/declareEnd/, /该不该结束/, /结束回合/],
  },
  {
    id: "kills-damage-min",
    capability: "then 侧 kills / damage_min 已按 preview 过滤，可表达单击斩杀优先级",
    source: "packages/gi-agent/src/runtime/plan-oneshot/action-match.ts（damage_min / kills；工作树约 810-815，主检出 481-487）",
    expressibleAs: "then.kills: true（或 then.damage_min: N），配合 when 条件指定目标",
    counterexample: "「必须新增 self.canKillActive 才能表达斩杀」不成立：缺的是规则，不是字段（#19）。",
    triggers: [/斩杀/, /canKillActive/, /self\.maxDamage/, /击杀/],
  },
  {
    id: "gameplan-v2-script-steps",
    capability: "GamePlanV2 intent.script.steps 是有序脚本，可表达跨拍序列与检查点",
    source: "packages/gi-agent/src/runtime/plan-oneshot/game-plan-v2.ts（ScriptStepV2 / PlanScriptV2，约 110-172）",
    expressibleAs: "intent.script.steps[] + checkpoint + on_step_miss / on_checkpoint_fail + horizon.max",
    counterexample: "「系统无法表达跨拍序列」过宽：V1 单拍规则不等同系统上限（#3 / #12 / #15 / #20）。",
    triggers: [/跨拍/, /序列/, /前置/, /按单拍首条命中/],
  },
  {
    id: "duplicate-support-coexist",
    capability: "同名支援按实体共存：第二张阿圆可再触发每回合 1 次减 2 骰",
    source: "packages/core/src/utils.ts（shouldEnterOverride，约 535-553）+ packages/data/src/cards/support/ally.ts（阿圆 usagePerRound(1) / deductOmniCost(2)，按实体计）",
    expressibleAs: "self.supports.has.<defId> 判断是否在场；是否再铺按后续减费收益比较，不一律禁止",
    counterexample: "「第二张阿圆换不到任何新能力 / 零收益」未被证明（#14 应 uncertain）。",
    triggers: [/第二张阿圆/, /重复铺场/, /同名支援/, /阿圆/],
  },
  {
    id: "existence-fields",
    capability: "存在性字段已实现：self.supports.has.* / opponent.active.hasStatus.* / self.combatStatus.has.*",
    source: "packages/gi-agent/src/runtime/plan-oneshot/fields.ts（FIELD_PATTERNS 里的 has / hasStatus）",
    expressibleAs: "when 里直接写存在性字段",
    counterexample: "「字段白名单没有同类支援判据」不成立（#14 / #21 已更正）。",
    triggers: [/hasStatus/, /supports\.has/, /字段白名单/, /字段层/],
  },
  {
    id: "charging-even-enumeration",
    capability: "重击奇偶可枚举表达（dice.total 偶数），另有轻量派生字段建议",
    source: "packages/core/src/game.ts（canCharged = dice.length % 2 === 0，约 711-715）+ PlanConditionOp",
    expressibleAs: "枚举 dice.total 的偶数取值；P1-5 建议新增 self.canCharged 免枚举",
    counterexample: "「语汇里完全没有重击读法」过宽：枚举可行，只是冗长（#6 / #20）。",
    triggers: [/奇偶/, /重击/, /canCharged/, /取模/],
  },
]

/** P0-6 审查清单（与能力清单同一份真源；报告里按这个顺序列） */
export const REVIEW_CHECKLIST = CAPABILITY_INVENTORY

/** 第二复核流程（P2-7）：改变修改方向的判定必须有人独立复核 */
export const SECOND_REVIEW_POLICY = {
  /** 必须复核的判定 */
  requiredFor: ["human_better", "tree_better"] as const,
  /** 记录里承载复核结论的键 */
  field: "secondReview",
  /** 流程规则（写进汇总限制节） */
  rule: "human_better / tree_better 是改变修改方向的判定：必须由第二复核者独立复核、在记录里写 secondReview（reviewer/verdict/at），复核未覆盖时不得把该判定当结论引用。",
  /** 历史记录的处理 */
  legacyRule: "旧记录不追认复核：secondReview 缺失按 null 记，并在限制节点名，不改写原判定。",
  /** 限定复核的口径：只确认列出的当拍结论，必须写 notCovering；汇总只报「已记录」，不报「通过」 */
  qualifiedRule: "复核可以限定：secondReview.scope 列出它真正确认的当拍结论（如 same-tick-kill），notCovering 列出不被它覆盖的更大结论（回放验证 / 计划级更优 / 胜率证据）；basis 写复核依据的证据等级。限定复核不是人工通过：run-summary 只报「已记录复核 N 条（限定 M 条）」，任何未覆盖结论仍不得引用。",
} satisfies { requiredFor: readonly Verdict[]; field: string; rule: string; legacyRule: string; qualifiedRule: string }

/** 可从静态代码推导的事实（P1-8：费用推导单列，不混进「无法独立复算」） */
export interface DerivableFact {
  claim: string
  fact: string
  source: string
}

export const STATIC_DERIVABLE_FACTS: readonly DerivableFact[] = [
  { claim: "莲花酥是 1 费", fact: "333003 costSame(1)", source: "packages/data/src/cards/event/food.ts" },
  { claim: "须弥城减 1 骰", fact: "321010 deductOmniCost(1)，条件为骰数 ≤ 手牌数", source: "packages/data/src/cards/support/place.ts" },
  { claim: "普攻 16051 的基础费用", fact: "costGeo(1) + costVoid(2) = 3 枚", source: "packages/data/src/characters/geo/arataki_itto.ts" },
  { claim: "怪力「可用次数 ≥ 2」少 1 个无色", fact: "deductVoidCost(1)", source: "packages/data/src/characters/geo/arataki_itto.ts" },
  { claim: "怒目鬼王不减费", fact: "只做 changeDamageType(Geo) + increaseDamage(1)", source: "packages/data/src/characters/geo/arataki_itto.ts" },
  { claim: "菲谢尔爆发 14013 是 3 雷 + 3 能量", fact: "costElectro(3) + costEnergy(3)，4 雷伤 + 2 穿透", source: "packages/data/src/characters/electro/fischl.ts" },
]

/** expressibility → 能力分类（能力清单对照后的默认归类） */
export function capabilityClassOf(expressibility: Expressibility | null | undefined): CapabilityClass | null {
  if (!expressibility) return null
  return EXPRESSIBILITY_RULES[expressibility]?.capabilityClass ?? null
}

/** 历史标签 → 规范标签（不改写原记录；返回映射明细供汇总同时展示两个数） */
export function canonicalFailureTypes(labels: readonly string[]): {
  canonical: FailureType[]
  aliased: { from: string; to: FailureType }[]
  unmapped: string[]
} {
  const canonical: FailureType[] = []
  const aliased: { from: string; to: FailureType }[] = []
  const unmapped: string[] = []
  for (const label of labels) {
    if ((FAILURE_TYPES as readonly string[]).includes(label)) {
      if (!canonical.includes(label as FailureType)) canonical.push(label as FailureType)
      continue
    }
    const alias = FAILURE_TYPE_ALIASES[label]
    if (alias) {
      aliased.push({ from: label, to: alias.canonical })
      if (!canonical.includes(alias.canonical)) canonical.push(alias.canonical)
      continue
    }
    unmapped.push(label)
  }
  return { canonical, aliased, unmapped }
}

/** 证据等级：只有指向合格逐拍证据的记录才算可复算 */
export function evidenceGradeOf(
  record: Pick<ReviewRecordV2, "tickEvidencePath" | "sigHash" | "traceSeq">,
  opts: { hasTickEvidence: boolean },
): EvidenceGrade {
  if (opts.hasTickEvidence && typeof record.tickEvidencePath === "string" && record.tickEvidencePath.length > 0) {
    return "recomputable"
  }
  return "transcript-consistent-not-recomputable"
}

/** 一条追加 correction 的归一化视图（`kind=correction` 的行；原记录不改） */
export interface CorrectionView {
  /** 该 correction 在 records 里的下标 */
  index: number
  /** 被更正记录（decision 用 `#N`；会话级行用 record=game_result/followup_check） */
  ref: string | null
  record: string | null
  field: string
  prior: string
  corrected: string
  reason: string
  /** 可机械应用的结构化更正值（如 secondReview 对象）；没有 = undefined */
  value?: unknown
}

export function correctionViews(records: readonly ReviewRecordV2[]): CorrectionView[] {
  const out: CorrectionView[] = []
  records.forEach((r, index) => {
    if (r.kind !== "correction") return
    const c = r as unknown as Record<string, unknown>
    const target = (c.target && typeof c.target === "object" ? c.target : {}) as Record<string, unknown>
    out.push({
      index,
      ref: typeof target.ref === "string" ? target.ref : null,
      record: typeof target.record === "string" ? target.record : null,
      field: String(c.field ?? ""),
      prior: String(c.prior ?? ""),
      corrected: String(c.corrected ?? ""),
      reason: String(c.reason ?? ""),
      value: c.value,
    })
  })
  return out
}

const leadOf = <T extends string>(text: string, allowed: readonly T[]): T | null => {
  for (const value of allowed) if (text.startsWith(value)) return value
  return null
}

/**
 * 结构化更正值（correction 记录可带 `value`）：只在白名单字段上应用，且先校验取值形态。
 * 用途是把「限定复核」这类对象原样写进有效视图，而不是把 JSON 塞进给人读的 `corrected` 文本。
 */
function structuredCorrection(field: string, value: unknown): { key: string; next: unknown } | null {
  if (value === undefined || value === null) return null
  const name = field.trim().toLowerCase()
  if (name === "secondreview") {
    const v = value as Record<string, unknown>
    if (typeof v.reviewer !== "string" || !(VERDICTS as readonly string[]).includes(String(v.verdict))) return null
    if (v.scope !== undefined && !Array.isArray(v.scope)) return null
    if (v.notCovering !== undefined && !Array.isArray(v.notCovering)) return null
    return { key: "secondReview", next: value }
  }
  if (name === "verdict" && (VERDICTS as readonly string[]).includes(String(value))) return { key: "verdict", next: value }
  if (name === "expressibility" && (EXPRESSIBILITY as readonly string[]).includes(String(value))) {
    return { key: "expressibility", next: value }
  }
  if (name === "capabilityclass" && (CAPABILITY_CLASSES as readonly string[]).includes(String(value))) {
    return { key: "capabilityClass", next: value }
  }
  return null
}

/**
 * 把追加 correction 应用到**有效视图**（原文仍保存在 records 里）。
 * 可机械化的字段：verdict / expressibility / capabilityClass / secondReview（优先用 correction 的
 * `value` 结构化应用，其次按 `corrected` 的首词解析）。
 * 其它字段（note、evidence 文本、dice_production…）只保留在 correction 列表里供人读。
 */
export function effectiveRecords(records: readonly ReviewRecordV2[]): ReviewRecordV2[] {
  const out = records.map((r) => ({ ...r }))
  // 决策记录在 records 里的下标表：`#N` 指第 N 条决策记录（不是第 N 个物理行）
  const decisionIndexAt: number[] = []
  records.forEach((r, i) => {
    if (r.kind === "correction" || r.kind === "game_result" || r.kind === "followup_check") return
    decisionIndexAt.push(i)
  })
  for (const view of correctionViews(records)) {
    if (view.ref === null || !/^#\d+$/.test(view.ref)) continue
    const at = decisionIndexAt[Number(view.ref.slice(1)) - 1]
    if (at === undefined) continue
    const rec = out[at] as unknown as Record<string, unknown>
    const structured = structuredCorrection(view.field, view.value)
    if (structured !== null) {
      rec[structured.key] = structured.next
    } else if (/capabilityClass/i.test(view.field)) {
      const v = leadOf(view.corrected, CAPABILITY_CLASSES)
      if (v) rec.capabilityClass = v
    } else if (/expressibility/i.test(view.field)) {
      const v = leadOf(view.corrected, EXPRESSIBILITY)
      if (v) rec.expressibility = v
    } else if (/verdict/i.test(view.field)) {
      const v = leadOf(view.corrected, VERDICTS)
      if (v) rec.verdict = v
    }
  }
  return out
}

/** 记录里出现的实时数值片段（用于把「必须标转录等级」的读数点名） */
const NUMERIC_CLAIM_PATTERNS: readonly RegExp[] = [
  /maxDamage\s*[:=]?\s*-?\d+(?:\.\d+)?/i,
  /lethalP\s*[:=]?\s*-?\d+(?:\.\d+)?/i,
  /previewDamage\s*[:=]?\s*-?\d+/i,
  /preview\s*damage\s*[:=]?\s*-?\d+/i,
  /预览伤害\s*-?\d+/,
  /hp\s*-?\d+\s*(?:->|→)\s*-?\d+/i,
  /骰数\s*\d+\s*(?:->|→)\s*\d+/,
  /骰\s*\d+\s*(?:->|→)\s*\d+/,
]

/** 从 evidence 文本里抽出实时数值片段；返回去重后的片段 */
export function liveNumberClaims(evidence: readonly string[]): string[] {
  const hits: string[] = []
  for (const line of evidence) {
    for (const re of NUMERIC_CLAIM_PATTERNS) {
      const m = line.match(re)
      if (m && !hits.includes(m[0])) hits.push(m[0])
    }
  }
  return hits
}

/** 文本命中了哪些能力清单条目（用于「不可表达」声明的对照） */
export function inventoryHits(text: string): CapabilityItem[] {
  return CAPABILITY_INVENTORY.filter((item) => item.triggers.some((re) => re.test(text)))
}

/** 取一条记录的第二复核（形态不合格按缺失处理，不静默采信） */
export function secondReviewOf(record: ReviewRecordV2): SecondReview | null {
  const raw = (record as unknown as Record<string, unknown>)[SECOND_REVIEW_POLICY.field]
  if (!raw || typeof raw !== "object") return null
  const review = raw as SecondReview
  if (typeof review.reviewer !== "string" || review.reviewer.trim().length === 0) return null
  if (!(VERDICTS as readonly string[]).includes(String(review.verdict))) return null
  return review
}

/** 限定复核：带 scope（或 notCovering）的复核只确认列出的当拍结论，不是人工通过 */
export function isQualifiedReview(review: SecondReview): boolean {
  return (review.scope?.length ?? 0) > 0 || (review.notCovering?.length ?? 0) > 0
}

/** 缺第二复核的判定（human_better / tree_better） */
export function secondReviewMissing(records: readonly ReviewRecordV2[]): { index: number; ref: string; verdict: string }[] {
  const missing: { index: number; ref: string; verdict: string }[] = []
  let decision = 0
  records.forEach((r, i) => {
    if (r.kind === "correction" || r.kind === "game_result" || r.kind === "followup_check") return
    decision += 1
    if (!(SECOND_REVIEW_POLICY.requiredFor as readonly string[]).includes(String(r.verdict))) return
    if (secondReviewOf(r) === null) {
      missing.push({ index: i, ref: "\u0023" + decision, verdict: String(r.verdict) })
    }
  })
  return missing
}

/** 一条限定复核的归一化读数（汇总与报告共用） */
export interface QualifiedSecondReview {
  ref: string
  reviewer: string
  verdict: string
  basis: EvidenceGrade | null
  scope: string[]
  notCovering: string[]
  source: string | null
}

/**
 * 第二复核覆盖读数：`required` = 需要复核的判定数，`recorded` = 已记录复核数（含限定），
 * `qualified` = 其中限定复核。**`recorded` 不等于人工通过**——限定复核只覆盖它列出的范围。
 */
export interface SecondReviewCoverage {
  required: number
  recorded: number
  missing: { ref: string; verdict: string }[]
  qualified: QualifiedSecondReview[]
}

export function secondReviewCoverage(records: readonly ReviewRecordV2[]): SecondReviewCoverage {
  const missing: { ref: string; verdict: string }[] = []
  const qualified: QualifiedSecondReview[] = []
  let required = 0
  let recorded = 0
  let decision = 0
  for (const r of records) {
    if (r.kind === "correction" || r.kind === "game_result" || r.kind === "followup_check") continue
    decision += 1
    const ref = "\u0023" + decision
    const review = secondReviewOf(r)
    const needed = (SECOND_REVIEW_POLICY.requiredFor as readonly string[]).includes(String(r.verdict))
    if (needed) required += 1
    if (review === null) {
      if (needed) missing.push({ ref, verdict: String(r.verdict) })
      continue
    }
    if (needed) recorded += 1
    if (isQualifiedReview(review)) {
      qualified.push({
        ref,
        reviewer: review.reviewer,
        verdict: String(review.verdict),
        basis: review.basis ?? null,
        scope: review.scope ?? [],
        notCovering: review.notCovering ?? [],
        source: review.source ?? null,
      })
    }
  }
  return { required, recorded, missing, qualified }
}

/** 审计输入 */
export interface AnnotationAuditInput {
  records: readonly ReviewRecordV2[]
  /** 已落盘的逐拍证据覆盖的会话内下标（旧会话为空集） */
  tickLinkedIndices?: ReadonlySet<number>
  /** 期望的行构成（旧会话原始形态，如 22 + 1 + 1） */
  expectedRows?: { decision: number; gameResult: number; followupCheck: number }
}

const isDecision = (r: ReviewRecordV2): boolean => r.side === 0 || r.side === 1
const isSessionRow = (r: ReviewRecordV2): boolean =>
  r.kind === "correction" || r.kind === "game_result" || r.kind === "followup_check"

function finding(severity: Finding["severity"], code: string, field: string, message: string): Finding {
  return { severity, code, field, message }
}

/**
 * 标注审计：把 P2-7 的枚举规则、P0-6 的能力清单、P1-8 的证据等级落成可判定的发现。
 *
 * 严重度分层：**新记录**（recordVersion=2）违反规则是 error；**旧记录**（v1，含会话级行）
 * 只能补 null 与原因，同类问题记 warning，由汇总的限制节点名——不把历史数据判成违约。
 */
export function auditAnnotations(input: AnnotationAuditInput): Finding[] {
  const out: Finding[] = []
  const ticks = input.tickLinkedIndices ?? new Set<number>()
  input.records.forEach((r, i) => {
    if (isSessionRow(r)) return
    const ref = "\u0023" + (i + 1)
    const modern = r.recordVersion === 2
    const sev = (s: Finding["severity"]): Finding["severity"] => (modern ? s : "warning")
    const text = [r.rationale ?? "", ...(r.evidence ?? []), JSON.stringify((r as unknown as Record<string, unknown>).correction ?? "")]
      .join("\n")

    // 1. expressibility / capabilityClass 的对照与冲突
    const derived = capabilityClassOf(r.expressibility)
    const explicit = r.capabilityClass ?? null
    if (r.expressibility === undefined || r.expressibility === null) {
      out.push(finding(sev("warning"), "expressibility-missing", "expressibility", ref + " 缺 expressibility：能力分类无法推导，也无法对照能力清单"))
    }
    if (explicit && derived && explicit !== derived) {
      out.push(finding("error", "capability-class-conflict", "capabilityClass", ref + " capabilityClass=" + explicit + " 与 expressibility=" + String(r.expressibility) + " 的归类 " + derived + " 冲突"))
    }
    if (r.expressibility === "not_expressible") {
      const hits = inventoryHits(text)
      if (hits.length > 0) {
        out.push(finding("error", "not-expressible-but-inventory-supports", "expressibility", ref + " 判 not_expressible，但命中能力清单 " + hits.map((h) => h.id).join(", ") + "（应先对照清单，改判 plan-not-written）"))
      }
    }

    // 2. 证据等级：声明的等级不得高于实际
    const grade = evidenceGradeOf(r, { hasTickEvidence: ticks.has(i) })
    if (r.evidenceGrade === "recomputable" && grade !== "recomputable") {
      out.push(finding("error", "evidence-grade-overstated", "evidenceGrade", ref + " 声明 recomputable，但没有逐拍证据（sigHash=" + String(r.sigHash) + "）"))
    }
    // 实时数值但没有逐拍证据：等级由 evidenceGradeOf 推导（transcript-consistent-not-recomputable），
    // 需要被点名的是「数量与位置」，那份清单由汇总生成器输出（liveNumberRecordsWithoutTick），
    // 这里只在记录**自报**了更高等级时才判错（见上一条）。

    // 3. 静态规则推读不能当匹配证明
    if (r.treeAvailability === "static_rule_read" && (r.verdict === "match" || r.verdict === "human_better")) {
      out.push(finding("warning", "static-rule-read-as-match", "treeAvailability", ref + " 用 static_rule_read 支撑 " + String(r.verdict) + "：静态规则推读不是匹配证明"))
    }

    // 4. failureType 必须落在规范枚举或历史映射里
    for (const label of r.failureType ?? []) {
      const mapped = canonicalFailureTypes([String(label)])
      if (mapped.unmapped.length > 0) {
        out.push(finding("warning", "failure-type-unmapped", "failureType", ref + " failureType=" + String(label) + " 既不在规范 12 值也不在历史映射里"))
      }
    }

    // 5. 第二复核（P2-7）：缺 = 新记录 error / 旧记录 warning；有复核则校验「限定」是否自洽
    const review = secondReviewOf(r)
    const needsReview = (SECOND_REVIEW_POLICY.requiredFor as readonly string[]).includes(String(r.verdict))
    if (needsReview && review === null) {
      out.push(finding(sev("error"), "human-better-without-second-review", "secondReview", ref + " verdict=" + String(r.verdict) + " 没有第二复核（secondReview）"))
    }
    if (review !== null) {
      if (String(review.verdict) !== String(r.verdict)) {
        out.push(
          finding(
            sev("error"),
            "second-review-verdict-mismatch",
            "secondReview",
            ref + " 复核 verdict=" + String(review.verdict) + " 与记录 verdict=" + String(r.verdict) + " 不一致（改判要同时有 correction）",
          ),
        )
      }
      const scope = review.scope ?? []
      if (scope.length > 0 && (review.notCovering?.length ?? 0) === 0) {
        out.push(finding("error", "second-review-scope-undocumented", "secondReview", ref + " 是限定复核（scope=" + scope.join(",") + "）却没写 notCovering：不得被读成整体通过"))
      }
      if (scope.length > 0) {
        const overreach = [...new Set(text.match(/kills:\s*true|独立回放|独立复算|回放验证|整体计划|胜率/g) ?? [])]
        if (overreach.length > 0) {
          out.push(
            finding(
              "warning",
              "claim-exceeds-review-scope",
              "secondReview",
              ref + " 原文出现超出限定复核范围的结论（" + overreach.join(" / ") + "）：需追加 correction 降级，不能靠限定复核背书",
            ),
          )
        }
      }
    }
  })

  // 6. correction 行：字段齐全、目标存在、不重复
  const decisionRefs = new Set(input.records.filter(isDecision).map((_, i) => "\u0023" + (i + 1)))
  const seen = new Set<string>()
  input.records.forEach((r, i) => {
    if (r.kind !== "correction") return
    const c = r as unknown as Record<string, unknown>
    const target = (c.target && typeof c.target === "object" ? c.target : {}) as Record<string, unknown>
    const ref = typeof target.ref === "string" ? target.ref : null
    const missing = ["field", "prior", "corrected", "reason"].filter((k) => typeof c[k] !== "string" || String(c[k]).trim().length === 0)
    if (missing.length > 0) {
      out.push(finding("error", "correction-schema-invalid", "correction", "第 " + (i + 1) + " 行 correction 缺字段：" + missing.join(", ")))
    }
    if (ref === null && target.record === undefined) {
      out.push(finding("error", "correction-schema-invalid", "correction", "第 " + (i + 1) + " 行 correction 缺 target.ref / target.record"))
    }
    const sessionRow = target.record === "game_result" || target.record === "followup_check"
    if (ref !== null && /^#\d+$/.test(ref) && !decisionRefs.has(ref)) {
      out.push(finding("error", "correction-unknown-target", "correction", "第 " + (i + 1) + " 行 correction 指向不存在的记录 " + ref))
    } else if (ref !== null && !/^#\d+$/.test(ref) && !sessionRow) {
      out.push(finding("error", "correction-unknown-target", "correction", "第 " + (i + 1) + " 行 correction 的 target.ref 既不是 #N，也没有标 record=game_result/followup_check"))
    }
    const key = [String(target.record ?? ""), String(ref ?? ""), String(c.field ?? "")].join("|")
    if (seen.has(key)) {
      out.push(finding("warning", "correction-duplicate", "correction", "第 " + (i + 1) + " 行 correction 与前面重复（" + key + "）"))
    }
    seen.add(key)
  })

  // 7. 行构成（22 + 1 + 1 这类口径）
  if (input.expectedRows) {
    const decision = input.records.filter(isDecision).length
    const gameResult = input.records.filter((r) => r.kind === "game_result").length
    const followupCheck = input.records.filter((r) => r.kind === "followup_check").length
    const exp = input.expectedRows
    if (decision !== exp.decision || gameResult !== exp.gameResult || followupCheck !== exp.followupCheck) {
      out.push(finding("error", "row-composition-mismatch", "rows", "决策/结果/复核行 = " + decision + "/" + gameResult + "/" + followupCheck + "，期望 " + exp.decision + "/" + exp.gameResult + "/" + exp.followupCheck))
    }
  }
  return out
}
