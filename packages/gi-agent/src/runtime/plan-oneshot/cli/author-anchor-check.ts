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
 * author-anchor-check — 策略锚点（`--anchor` 两阶段第一阶段产物）数值断言的
 * 纯机械机检（无 I/O、无 LLM）。
 *
 * 锚点 sidecar 的 killMath / comboLines 携带数值断言（斩杀伤害、技能费用、combo
 * 前提卡牌），但引擎侧机械证据（thenMiss / fallback / coverage）结构性看不到它们：
 * 数值记错不产生任何对局信号。本模块把断言逐条对照牌表与卡面事实表校核：
 * ① killMath[].characterDefId / comboLines[].requiredCardDefIds[] 不在己方牌表
 *    → issue（前提引用牌表没有的角色/卡，典型如牌表无噬星魔鸦却写「奥兹追击」）；
 * ② costAssertion（"3雷" / "2无色+1充能"，牌表费用原样格式）与
 *    skillsOf(characterDefId) 中**同类型全变体**的卡面费用比对 → 与任一变体一致
 *    即通过，全部不一致才 issue（如纳西妲两个元素战技 17032 3草 / 17033 5草）；
 * ③ damage 与**同类型全变体**的字面量伤害**段之和**（Σ；P1-5，2026-09-19） + 2
 *    （反应/增益余量，启发式）比对 → 任一变体满足即通过，全部超出才 issue。
 *    旧口径取 `damage[0]`（单段）⇒ 多段技能（提纳里 17023 = 后台穿透 1 + 出战草伤 4）
 *    的**正确总伤**被误报；Σ 口径同时使 dynamic 变体（早柚 15072 的字面量写在 `.do()`
 *    闭包内）恢复可核查。命中变体 dynamic（.do 闭包/条件增伤）或无字面量伤害时无数值
 *    真值 → unchecked（不拦截，detail 注明 dynamic 与字面量下界 Σ）；
 *    **受控 reactionPrereq**（P3，2026-09-19 A 组）：能解析成 core 反应词表里某个反应
 *    的 prereq（字符串形态或对象形态）才允许把「超出 Σ+2」的总伤降级 unchecked；
 *    解析不出的**自由文本不再旁路**（落 damage-over-allowance），见 ⑦。
 * skillType / costAssertion 缺失或技能无法解析时记 unchecked（不误报）。
 * ④ 分类细化（2026-09-19 P2-d1，与 c1 费用修正证据表同源）：costAssertion 的 issue 里，
 *    若断言费用恰为某卡面变体的「−1 枚骰」（唯一差额 = 骰子总数少 1，充能/秘传一致，
 *    元素构成可解释为卡面构成本身——见 `isOneDiceDeduction`）**且**减费来源存在
 *    （见 `hasCostDeductionSource`），机械归类从 cost-mismatch 改标
 *    `cost-mismatch-reducible`。语义是 informational（「差 1 枚骰且有减费源，先核对
 *    减费是否覆盖」），**不改 issue 文案/路径、不放行断言**：issue 照旧进重试循环与
 *    首轮合规账，只是聚合侧多一个可分解的类别。判定用 c1 证据 API（card-face-table
 *    的 `costModsOf` / `attachmentCostModsOf`），**不加数值容差**（b6：costAssertion
 *    一律按卡面静态费书写，容差会引入「减费源是否覆盖」的不可判定问题）。
 *
 * 2026-09-19 A 组（P5/P6/P7/P9/P3，设计与实证见
 * `output/sayu-fix-verify-20260919/SCHEMA-PROPOSALS.md`）新增五条腿；**全部只对新增的
 * 可选字段生效**，旧锚点（无这些键）逐字节走原路径：
 * ⑤ 覆盖度（P5，**warning 级**）：prompt 要求 killMath 覆盖每个角色至少各一条元素战技
 *    与爆发（`anchor-system.md` 的 Discipline），此前零机检（空 killMath 也放行）。
 *    缺条目 ⇒ `coverage` warning（不阻断）；`killMath[].skillDefId`（新增可选）给出时
 *    按**精确变体**校核（必须在己方角色技能集内、与 skillType 自洽），不再做
 *    「同类型全变体最宽松匹配」——这是 P2 变体稀释问题的部分解药。
 * ⑥ 数值域纪律（P6）：`damage` 必须是 **JSON number**（数字串不再静默转数）、有限、
 *    **> 0**；违反 ⇒ issue（missing-number / invalid-number）。`killsHp` 同域。
 * ⑦ reactionPrereq 受控化（P3）：接受字符串（legacy）或对象
 *    `{ reaction, auraOnTarget?, bonusPerInstance?, extraConditions? }`。字符串按反应名
 *    词表（validate.ts 的 `PREFER_REACTION_NAMES`，由 core `Reaction` 枚举机械展开）
 *    做最长匹配；解析成功 = **受控**，才可旁路超余量总伤。受控 prereq 另查：
 *    ① `bonusPerInstance`（若给）按**可达区间**判：超出该反应自身主目标加成上界
 *    （冻结 +2、扩散 +1 一类，永不成立）→ issue `reaction-bonus-mismatch`；落在
 *    [0, 上界] 但与「按技能卡面伤害元素现算」的值不同（换元素效果，如重华叠霜领域把
 *    双手剑角色的物理伤害变冰元素，使「物理普攻 + 冻结」真的成立）→ warning
 *    `reaction-bonus-unverified`（静态不可判，只报读数）；
 *    ② `extraConditions` 的 defId 必须在己方牌表内 → issue `not-in-deck`；
 *    ③ 附着**可达性**：反应所需的另一元素必须能由己方牌组产出（角色技能字面量伤害
 *    元素并集）→ 否则 warning `reaction-unreachable`（实测能拦「无火源镜像声称
 *    vaporize/melt」）。可达性只到 warning：元素能动性 ≠ 实际能挂上（受骰/能量/次序
 *    约束），宁漏勿误判。
 * ⑧ per-leg status + basis 快照（P7）：条目增可选 `legs`（cost / damage / prereq 三腿
 *    各自 ok|issue|unchecked|absent）与 `basis`（定位到的变体 defId、Σ 段、阈值、判定
 *    路径），供 reflect 重算段区分「模型改错」与「卡面数据版本漂移」；条目级 `status`
 *    语义**不变**（聚合侧可继续按旧口径读）。
 * ⑨ killsHp（P9）：新增可选 `killsHp`（该断言声称能斩杀的对手 HP）；必须是正有限数、
 *    且 ≤ `damage` → 否则 issue（`kills-hp-unreachable` / `invalid-number`）。
 *
 * ── 第二波（2026-09-19，P1/P2/P8/P4；提案见 SCHEMA-PROPOSALS.md）─────────────────
 * ⑩ 伤害拆解与分支区间（P1/P8）：`killMath` 可增**可选** `damageBreakdown`
 *    （`{base, instances, reaction?, sources[]}`）与 `damageRange`（`{min, max}`）。
 *    `damage` 仍是必填总伤、语义不变；旧锚点不带新键即走旧 `Σ+2` 路径逐字节不变。
 *    判据：`base`/`instances` 必须匹配**某一个**候选变体（Σ 段 / 非 endPhase 段数），
 *    `damage == base + instances × (反应每实例加成 + Σ sources.bonusPerInstance)`；
 *    `sources[].source` ∈ `equipment`（牌组卡）/ `field` / `summon`（**技能生成**的状态/
 *    召唤物，经 `createsStatusIds` 归属核对，可给 `generatedBy`），`defId` 必须存在且其
 *    字面量 `bonusDamages` **包含** `bonusPerInstance`；`damageRange` 的双界必须等于按
 *    sources 集合 min/max 推出的可达区间，且 `min ≤ damage ≤ max`。
 *    `damageBreakdown.reaction` 复用第一波 P3 的**同一个**受控对象/解析器/反应表
 *    （`parsePrereqShape` + `buildPrereqInfo` + `reactionBonusUpperBound`），不另立一套；
 *    缺省时回落到条目级 `reactionPrereq` 的声明值。
 * ⑪ prepared 变体与跨行动声明（P2）：按 `skillType` 展开变体时**排除 `prepared === true`**
 *    的变体（被准备状态自动结算是**另一个 defId**，不该进入源技能的余量窗口；`skillDefId`
 *    精确指名不受影响）。可选 `damageScope` = `thisAction` | `includesPreparedFollowUp`
 *    与 `preparedFollowUp: {skillDefId, damage?}`（`skillDefId` 必须在
 *    `preparedSkillIdsOf` 内，`damage` 不得超过该后续技能的 Σ + 每实例声明加成上界）。
 * ⑫ 幅值可解释性（生成实测缺口①）：`damage` 超过「声明所能解释的量」（`base + instances ×
 *    (反应加成 + 声明分量)`）时，**无 breakdown** 只报 warning `damage-unexplained`
 *    （不翻转归档、不烧重试预算）；超过**牌组可解释上界**（牌组卡 ∪ 技能生成物的
 *    `bonusDamages` 上界之和）才是 issue `damage-over-allowance`——`damage=99 + 任意声明`
 *    的收口点。受控 prereq 的 `extraConditions` 同步放宽到「牌组卡/角色 ∪ 技能生成物」域。
 * ⑬ comboLines 结构化（P4）：可选 `diceCost`（**复用** `parseCostAssertion`）/ `steps[]`
 *    （逐动作 defId 存在性 + 减费源证据）/ `energyNeeded`（≤ 所涉爆发卡面 energy）；
 *    `earliestRound` 进数值域（正整数）；`requiredCardDefIds` 与 steps 的牌集一致性为 warning。
 *
 * ── 2026-09-27 P-A（W3.3 前置；提案 `output/attribution-testdata/W3.3-anchor-milestone-schema-proposal.md`）
 * ⑭ comboLine 步骤的 milestone 谓词：`steps[].milestone`（`{when, at?}`）与 comboLine 级
 *    `completeWhen` / `completionWindow` 三个**全可选增量键**，供 L3 从 state log 机械
 *    判定链完成。谓词零新语言：复用 `WhenConditionV1` / `PlanConditionOp` /
 *    `isKnownPlanField({sequenceFields:true})` / `evaluateWhenAll`。分流纪律（P-A-R1）：
 *    **形状/词表是 issue**（`milestone-invalid` / `milestone-unknown-field` /
 *    `milestone-forbidden-field`，进 author 重试预算），**语义只到 warning**
 *    （`milestone-not-in-deck` / `milestone-inconsistent`）；禁用字段族 = `plan.flag.*` /
 *    `plan.turnFlag.*`、回合内动作史、对手手牌内容（state log 里恒缺省或不可见）。
 *    缺 milestone ⇒ 不落键/不判定，旧旁档逐字节不变；`ANCHOR_ASSERTIONS_VERSION` **不 bump**。
 *    **2026-09-27 W3.4-c 案①**：`milestone.when` 的**空数组**由 issue 改为**合法显式占位**
 *    （`{when: [], at: "after"}`）——语义 = 该步无状态里程碑，消费端按 per-step n/a 处理而
 *    不牵连全链（P-B 装载层同批改为空数组放行）；仅当模型**显式写出**该占位才落键
 *    （没写 milestone 的步照旧不落键 ⇒ 旧旁档逐字节兼容不动）。`completeWhen` 的空数组
 *    **仍非法**（它是「链完成谓词」，空数组 = 恒真，语义相反）——该口径不对称是刻意的。
 *    非空谓词的全部既有校验（形状/词表/禁用族/嵌套 anyOf/语义 warning 腿）零改动。
 *
 * warnings（⑤/⑦的可达性；⑫的可解释性；及 prompt 承诺但静态不可证的项）与 issues 分流：warnings 落
 * 旁档可选键 `warnings`，**不进** author 重试循环、**不进** `firstAttemptIssues`（否则会
 * 污染首轮合规率读数）。
 *
 * 返回 issues（喂回 author 重试循环）与逐条归一化断言（落
 * `<out>.anchor-assertions.json` 旁档，reflect 按计划版本重算）。
 * 旁档另记首轮合规账（`attempts` / `firstAttemptIssues`，2026-09-09）：机检失败**不做
 * 类型转换兜底**（P6 起 `damage` 的数字串也按 issue 处理，不再是静默转数），而是把
 * 「模型输出纪律」变成可跨格/跨模型聚合的度量——首轮通过率与 issue 机械归类
 * （categorizeAnchorIssue）。
 *
 * v1 边界：第三条腿「对局实测」是扩展点——kills 规则位的 perRuleHits 已隐含击杀
 * 计数，伤害实测需 state log mutation 归因（未来工作）；本模块只做静态校核。
 */

import { attachmentCostModsOf, type CardFaceCost, type CardFaceDamage, type CardFaceDef, type CardFaceTable } from "../card-face-table.js"
import type { PlanConditionOp, SimpleWhenConditionV1, WhenConditionV1 } from "../game-plan-v1.js"
import { isAnyOfWhenCondition } from "../game-plan-v1.js"
import { isKnownPlanField } from "../fields.js"
import { reactionBonusOnMainTarget } from "../threat.js"
import { PREFER_REACTION_NAMES } from "../validate.js"

export const ANCHOR_ASSERTIONS_VERSION = "AnchorAssertionsV1"

/** 己方牌表 defId（validate 的 PlanValidationContext.deck 同形） */
export interface AnchorCheckDeck {
  characters: readonly number[]
  cards: readonly number[]
}

export type AnchorAssertionStatus = "ok" | "issue" | "unchecked"

export interface AnchorCheckIssue {
  path: string
  message: string
  /**
   * 显式机械归类（增量可选键，d1）：给出时覆盖 `categorizeAnchorIssue(path, message)`
   * 的机械归类。当前唯一用法 = cost 断言恰为卡面费 −1 且有减费证据时报
   * `cost-mismatch-reducible`（path/message 逐字节不变，纯归类细化）。
   */
  category?: AnchorIssueCategory | AnchorWarningCategory
}

/**
 * 机检 issue 的机械归类（首轮合规率聚合用）。
 * `cost-mismatch-reducible` = 断言费用恰为卡面费 −1 且存在减费来源（informational，
 * d1）；该值无法从 path+message 措辞机械推出，只经 `AnchorCheckIssue.category`
 * 显式通道产生（见 `categorizeAnchorIssue` 注释）。
 */
export type AnchorIssueCategory =
  | "missing-number"
  | "cost-mismatch"
  | "cost-mismatch-reducible"
  | "damage-over-allowance"
  | "not-in-deck"
  | "other"
  // ── 2026-09-19 A 组新增（P5/P6/P9/P3；聚合侧按未知类别回落即可，旧值语义不变）──
  /** P6：`damage`/`killsHp`/`bonusPerInstance` 非 JSON number / 非有限 / ≤0 */
  | "invalid-number"
  /** P3：`reactionPrereq` 形状非法（非 string/对象、对象缺 reaction、extraConditions 非数组） */
  | "invalid-type"
  /** P3：`reactionPrereq.reaction` 不在受控词表内 */
  | "reaction-unknown"
  /** P3：`bonusPerInstance` 与该反应对主目标的加成不一致 */
  | "reaction-bonus-mismatch"
  /** P5：`skillDefId` 不在该角色技能集内 / 与 skillType 不自洽 */
  | "skill-def-id-mismatch"
  /** P9：`killsHp` 超过所断言的 `damage`（该数值覆盖不到声称的斩杀线） */
  | "kills-hp-unreachable"
  // ── 2026-09-19 第二波（P1/P2/P8/P4；聚合侧同样按未知类别回落）────────────
  /** P1/P8：`damageBreakdown`/`damageRange` 的 base·instances·总量·区间与卡面/声明不一致 */
  | "breakdown-mismatch"
  /** P1：`damageBreakdown.sources[]` 的 defId 不存在，或不在「牌组卡/角色 ∪ 技能生成物」域内 */
  | "breakdown-source-unknown"
  /** P1：`sources[].bonusPerInstance` 不在该源的字面量 `bonusDamages` 集合内 */
  | "breakdown-source-bonus-mismatch"
  /** P2：`preparedFollowUp` 形状非法 / `skillDefId` 不在准备关系内 / `damage` 超上界 */
  | "prepared-follow-up-mismatch"
  /** P4：`comboLines.diceCost` 不可解析 / 与 steps 费用和不一致 / `energyNeeded` 超爆发费用 */
  | "combo-cost-mismatch"
  /** P4：`comboLines.earliestRound` 非正整数 */
  | "combo-round-invalid"
  /** P4：`comboLines.steps[]` 形状或 defId 归属错误（技能不属于本牌组任何角色） */
  | "combo-step-unknown"
  // ── 2026-09-27 P-A（W3.3 前置）：comboLine steps[] 的 milestone 谓词──────────
  /**
   * P-A：`milestone` / `completeWhen` 形状非法（非对象 / 缺 `when` / `when` 非数组 /
   * `at` 非 "before"|"after" / `op` 非 `PlanConditionOp` / `value` 类型非法 /
   * `completionWindow` 非正整数 / 嵌套 `anyOf`）。
   * **不含** `milestone.when: []`（2026-09-27 W3.4-c 案①起 = 合法显式占位）；
   * 含 `completeWhen: []`（链完成谓词的空数组 = 恒真，仍非法）。
   */
  | "milestone-invalid"
  /** P-A：`milestone`/`completeWhen` 谓词引用了计划字段白名单外的字段 */
  | "milestone-unknown-field"
  /**
   * P-A：`milestone`/`completeWhen` 谓词引用了**禁用字段族**（`plan.flag.*` /
   * `plan.turnFlag.*`、回合内动作史、对手手牌内容）——这些在 state log / 静态回放里
   * 恒为缺省值或物理不可见，与「L3 从 state log 机械判定」矛盾（提案 §2.2）。
   */
  | "milestone-forbidden-field"

/**
 * **warning 专用**类别（不进 `firstAttemptIssues`、不阻断 author 重试；落旁档
 * `warnings` 供聚合与 reflect 段展示）。与 issue 类别共用同一 path 通道。
 */
export type AnchorWarningCategory =
  /** P5：killMath 未覆盖某角色的元素战技/爆发（prompt 要求，见 anchor-system.md） */
  | "coverage-missing"
  /** P5：`source` 与卡面技能名（`nameOf`）不符 */
  | "source-mismatch"
  /** P3：受控反应所需的附着元素在己方牌组内无产出源（可能不可达） */
  | "reaction-unreachable"
  /**
   * P3 后续（2026-09-19 二轮，生成实测）：`bonusPerInstance` 落在该反应的**可达区间**
   * 内、但与「按技能卡面伤害元素现算」的值不同 —— 换元素效果（重华叠霜领域一类）能让
   * 它真的成立，静态不可判 ⇒ 只报读数，不阻断（超出上界仍是 issue `reaction-bonus-mismatch`）。
   */
  | "reaction-bonus-unverified"
  // ── 2026-09-19 第二波（P1/P8/P4）────────────────────────────────────────
  /**
   * P1（生成实测缺口①）：`damage` 超过「声明所能解释的量」（`base + instances ×
   * (反应加成 + 声明分量)`）但**没有** `damageBreakdown` 可核 ⇒ 只报读数（写 breakdown
   * 即可声明并核查）。落在旧 `Σ+2` 余量内的静默幅值由此可见，**不翻转归档**。
   */
  | "damage-unexplained"
  /** P8：`damageRange` 给了但没有 `damageBreakdown`，双界无法按分量推导 */
  | "range-unverified"
  /** P4：`requiredCardDefIds` 有重复，或与 `steps` 的牌集不一致 */
  | "combo-cards-inconsistent"
  // ── 2026-09-27 P-A：milestone 语义腿（全 warning 级，不阻断）────────────────
  /** P-A：`milestone`/`completeWhen` 引用的卡/角色 defId 不在己方牌表（谓词恒假） */
  | "milestone-not-in-deck"
  /** P-A：`milestone` 引用的卡与 `requiredCardDefIds` / `steps` 的牌集对账不一致 */
  | "milestone-inconsistent"

/** 首轮失败的 issue（path + 机械归类 + 原文），落旁档供跨格/跨模型聚合 */
export interface AnchorFirstAttemptIssue {
  path: string
  category: AnchorIssueCategory
  message: string
}

/**
 * path + message → 机械归类（纯函数）。只认机检文案里的固定措辞，不做语义推断：
 * costAssertion 相关 / "…missing or not a number" / "exceeds … base damage" /
 * "is not in the deck"（牌表存在性），其余（含无 path 的解析/形状闸失败）记 other。
 *
 * 2026-09-19 A 组：新增类别优先由 issue 构造时的显式 `category` 提供（P5/P6/P9/P3 的
 * 各条都有显式归类）；本函数只补同措辞的**兜底**识别（显式缺省时的老通道仍然成立），
 * 且新措辞放在旧判据**之后**，保证旧文案的归类逐字节不变。
 *
 * 注意：`cost-mismatch-reducible`（d1）**不在这里产生**——「差 1 枚骰是否有减费源」
 * 在文案里没有（也不应有）任何措辞标记，只能由 issue 构造时的显式
 * `AnchorCheckIssue.category` 提供；本函数保持纯 path+message 通道不变。
 */
export function categorizeAnchorIssue(path: string, message: string): AnchorIssueCategory {
  const text = `${path} ${message}`
  if (text.includes("costAssertion")) return "cost-mismatch"
  if (text.includes("missing or not a number")) return "missing-number"
  if (/exceeds .*base damage/.test(text)) return "damage-over-allowance"
  if (text.includes("is not in the deck")) return "not-in-deck"
  // ── A 组兜底（措辞 → 类别）────────────────────────────────────────────
  if (text.includes("is not a known reaction")) return "reaction-unknown"
  if (/main-target bonus/.test(text)) return "reaction-bonus-mismatch"
  if (text.includes("is not a skill of character") || text.includes("contradicts the declared skillType")) return "skill-def-id-mismatch"
  if (text.includes("exceeds the asserted damage")) return "kills-hp-unreachable"
  if (
    text.includes("must be a JSON number")
    || text.includes("must be a positive number")
    || text.includes("must be a positive integer")
    || text.includes("must be a non-negative number")
  ) return "invalid-number"
  // ── 第二波兜底（P1/P2/P4/P8；具体措辞在前，通配在后）───────────────────
  if (text.includes("preparedFollowUp") || text.includes("prepared follow-up")) return "prepared-follow-up-mismatch"
  if (text.includes("diceCost") || text.includes("energyNeeded")) return "combo-cost-mismatch"
  if (text.includes("earliestRound")) return "combo-round-invalid"
  if (text.includes("combo step")) return "combo-step-unknown"
  if (text.includes("literal bonusDamages")) return "breakdown-source-bonus-mismatch"
  if (text.includes("neither a deck card nor generated")) return "breakdown-source-unknown"
  if (text.includes("damageBreakdown") || text.includes("damageRange")) return "breakdown-mismatch"
  // ── P-A 兜底（milestone 谓词；追加在**全部**旧判据之后，旧文案归类逐字节不变）──
  // 具体措辞在前、通配在后；显式 `category` 通道始终优先（issueCategoryOf）。
  if (text.includes("is not a known plan field")) return "milestone-unknown-field"
  if (text.includes("forbidden milestone field")) return "milestone-forbidden-field"
  if (text.includes("milestone") || text.includes("completeWhen") || text.includes("completionWindow")) return "milestone-invalid"
  return "other"
}

/** 单腿状态（P7）：`absent` = 该腿的输入字段没写（不是核对失败） */
export type AnchorAssertionLeg = "ok" | "issue" | "unchecked" | "absent"

/** killMath 条目的三腿状态（P7；条目级 `status` 语义不变，本键只做解耦读数） */
export interface AnchorKillMathLegs {
  cost: AnchorAssertionLeg
  damage: AnchorAssertionLeg
  prereq: "controlled" | "free-text" | "absent"
}

/** 伤害腿的判定路径（P7 basis：让 reflect 区分「模型改错」与「卡面数据版本漂移」） */
export type AnchorKillMathBasisVerdict =
  | "literal"
  | "prereq-bypass"
  | "dynamic"
  | "no-literal"
  | "over-allowance"
  | "unresolved"
  /** P1/P8（第二波）：按 `damageBreakdown` 的分量算术核过（`damage == base + instances × Σ`） */
  | "breakdown"
  /** P1/P8（第二波）：`damageBreakdown` 形状/分量非法，或总量与该算式不符 */
  | "breakdown-invalid"

/**
 * 判据快照（P7，**只做诊断、不参与判定**）：本条断言当时定位到哪些变体、各变体的
 * Σ 段下界、生效阈值，以及走了哪条判定路径。卡面数据跨版本漂移时（如同一 defId 的
 * Σ 由 2 变 1）reflect 重算可据此区分「模型改错」与「真值变了」。
 */
export interface AnchorKillMathBasis {
  variantDefIds: number[]
  /** 与 `variantDefIds` 同序；`null` = 该变体无字面量真值（dynamic / 无伤害段） */
  baseSums: Array<number | null>
  /** 生效阈值 = max(有真值的 baseSum) + 2；无可比变体时 null */
  threshold: number | null
  verdict: AnchorKillMathBasisVerdict
}

export interface AnchorKillMathAssertion {
  index: number
  characterDefId: number | null
  source: string | null
  damage: number | null
  skillType: string | null
  costAssertion: string | null
  reactionPrereq: string | null
  status: AnchorAssertionStatus
  detail: string
  // ── 2026-09-19 A 组增量可选键（旧旁档无之 ⇒ 读取侧按缺省/n-a）──────────────
  /** P5：精确技能变体（与 then.skill_def_id 同域；给出时不再按 skillType 展开全变体） */
  skillDefId?: number | null
  /** P9：该断言声称能斩杀的对手角色 HP */
  killsHp?: number | null
  /** P7：三腿状态 */
  legs?: AnchorKillMathLegs
  /** P7：判据快照（变体/Σ/阈值/判定路径） */
  basis?: AnchorKillMathBasis
  /** P3：受控 prereq 的解析与核对结果 */
  prereq?: AnchorReactionPrereqInfo
  // ── 2026-09-19 第二波增量可选键（P1/P2/P8；旧旁档无之 ⇒ 读取侧按缺省）──────
  /** P1：伤害分量声明（base/instances/reaction/sources）与核对读数 */
  damageBreakdown?: AnchorDamageBreakdownInfo
  /** P8：条件分支双界（与 `damageBreakdown` 的集合 min/max 一致性已核） */
  damageRange?: { min: number; max: number }
  /** P2：`thisAction`（缺省）｜`includesPreparedFollowUp` */
  damageScope?: string
  /** P2：prepared 后续技能声明（`skillDefId` 必须在 `preparedSkillIdsOf` 内） */
  preparedFollowUp?: { skillDefId: number; damage: number | null }
}

/**
 * P1：`damageBreakdown` 的一个分量来源（受控域）。
 * - `equipment`：己方**牌组卡**（武器/圣遗物/事件…），逐实例增伤取其 `bonusDamages`；
 * - `field` / `summon`：**技能/卡生成**的状态/战斗状态/召唤物（重华叠霜领域一类），
 *   归属经 `createsStatusIds` 核对（可选 `generatedBy` 指名生成者）。
 */
export interface AnchorDamageSourceBreakdown {
  source: string
  defId: number
  bonusPerInstance: number
  generatedBy?: number | null
}

/** P1：`damageBreakdown` 的归一化读数（旁档形态，供 reflect/聚合） */
export interface AnchorDamageBreakdownInfo {
  base: number | null
  instances: number | null
  /** 复用的 P3 受控反应对象（同一解析器/词表/反应表） */
  reaction: AnchorReactionPrereqInfo | null
  sources: AnchorDamageSourceBreakdown[]
  /** 按 sources 集合 min/max 推出的可达区间（含 `instances` 乘算）；无法推 = null */
  range: { min: number; max: number } | null
  /** 声明式算术总量（反应声明值 + 声明分量），无 breakdown 时为 null */
  total: number | null
}

export interface AnchorComboLineAssertion {
  index: number
  name: string
  earliestRound: number | null
  requiredCardDefIds: number[]
  diceNeeded: string | null
  status: AnchorAssertionStatus
  detail: string
  // ── 2026-09-19 第二波增量可选键（P4；旧旁档无之 ⇒ 读取侧按缺省）──────────
  /** P4：结构化骰子预算（与 `costAssertion` **同一**解析器） */
  diceCost?: string | null
  /** P4：逐步动作（defId 存在性 + 减费源证据） */
  steps?: AnchorComboStep[]
  /** P4：所涉爆发技能的充能需求 */
  energyNeeded?: number | null
  // ── 2026-09-27 P-A 增量可选键（旧旁档无之 ⇒ 读取侧按缺省）──────────────────
  /**
   * P-A：链完成谓词（缺省 = 末步 milestone）。与 `milestone.when` **同一**形状闸与
   * 求值口径（AND 语义），供 L3 从 state log 机械判定链完成。
   * 空数组**非法**（恒真 = 与「链完成」语义相反；要缺省请整个省略该键）。
   */
  completeWhen?: WhenConditionV1[]
  /**
   * P-A：每步自上一里程碑起的 horizon（轮）；正整数，缺省 2。归一化后形态落旁档。
   */
  completionWindow?: number
}

/**
 * P-A：`comboLines[].steps[].milestone` —— 单步的**状态谓词**（「第 i 步之后局面应
 * 满足什么」）。
 *
 * 零新语言：`when` 直接复用计划树的 `WhenConditionV1[]`（AND 语义，
 * `evaluateWhenAll`）、字段白名单 `isKnownPlanField`、算子 `PlanConditionOp`；
 * 求值单一来源 = `fields.ts`（P-A-R3）。
 */
export interface AnchorComboMilestone {
  /**
   * 合取语义的谓词列表（允许 `anyOf` 组，**拒嵌套**）。
   * **空数组 = 合法显式占位**（2026-09-27 W3.4-c 案①）：该步无状态里程碑，消费端按
   * per-step n/a 处理、不牵连全链；只有模型显式写出该占位才会落这个键。
   */
  when: WhenConditionV1[]
  /** `"after"`（缺省）= 该步行动结算后的局面应满足；`"before"` = 该步可执行的前置局面 */
  at?: "before" | "after"
}

/** P4：comboLines 的一个步骤（受控域：牌组卡 / 己方角色技能） */
export interface AnchorComboStep {
  action: string
  cardDefId: number | null
  skillDefId: number | null
  discountSourceDefIds: number[]
  /**
   * P-A 增量可选键：该步的里程碑谓词。**只在模型写了才落键**（旧旁档逐字节不变）；
   * 形状/词表非法 ⇒ issue（`milestone-invalid` / `milestone-unknown-field` /
   * `milestone-forbidden-field`），语义（defId 归属/对账）只落 warning。
   * `milestone: { when: [] }` = 合法显式占位（W3.4-c 案①）⇒ 零 issue、`when: []` 原样落键。
   */
  milestone?: AnchorComboMilestone
}

export interface AnchorCheckResult {
  issues: AnchorCheckIssue[]
  /**
   * 非阻断读数（2026-09-19 A 组）：覆盖度缺失（P5）/ `source` 与卡面名不符（P5）/
   * 受控反应不可达（P3）。**不进 author 重试循环、不进 `firstAttemptIssues`**，
   * 只落旁档 `warnings` 与 reflect 段。
   */
  warnings: AnchorCheckIssue[]
  killMath: AnchorKillMathAssertion[]
  comboLines: AnchorComboLineAssertion[]
  unchecked: string[]
}

export interface AnchorAssertionsSidecar {
  version: typeof ANCHOR_ASSERTIONS_VERSION
  /** 仅 `--game-version` 显式钉版本时写入（与 context.gameVersion 契约同口径） */
  gameVersion?: string
  deckCode: string
  killMath: AnchorKillMathAssertion[]
  comboLines: AnchorComboLineAssertion[]
  unchecked: string[]
  /**
   * 非阻断警告（增量可选键，2026-09-19 A 组 P5/P3）：旧旁档无此键 ⇒ 读取侧按
   * 「该产物产出时还没有 warning 通道」处理（不是「无警告」）。
   */
  warnings?: AnchorCheckIssue[]
  /**
   * 锚点阶段总尝试次数（首轮即过 = 1）。增量字段：旧旁档无此键（聚合侧按 n/a 处理）。
   */
  attempts?: number
  /** 首轮失败的 issue 列表（首轮即过为空数组）。增量字段：旧旁档无此键。 */
  firstAttemptIssues?: AnchorFirstAttemptIssue[]
  checkedAt: string
}

/**
 * 合法 skillType：计划侧三值（normal_attack|elemental_skill|burst）为主，兼容旧锚点
 * 的两值写法（normal|elemental；旧旁档仍会被 reflect 重算）。
 */
const SKILL_TYPES = new Set(["normal_attack", "elemental_skill", "burst", "normal", "elemental"])

/** skillType → card-face-table 的源码 `.type(...)` 短名 */
const SOURCE_SKILL_TYPE: Record<string, string> = {
  normal_attack: "normal",
  elemental_skill: "elemental",
  burst: "burst",
  normal: "normal",
  elemental: "elemental",
}

/** 源码 `.type(...)` 短名 → 计划侧 skillType（P5 覆盖度腿：按 skillDefId 归属反查） */
const SOURCE_SKILL_TYPE_REVERSE: Record<string, string> = {
  normal: "normal_attack",
  elemental: "elemental_skill",
  burst: "burst",
}

const ELEMENT_BY_LABEL: Record<string, string> = {
  冰: "cryo", 水: "hydro", 火: "pyro", 雷: "electro", 风: "anemo", 岩: "geo", 草: "dendro",
  无色: "void", 同色: "same", 万能: "omni", 充能: "energy", 特殊能量: "energy", 秘传: "legend",
  cryo: "cryo", hydro: "hydro", pyro: "pyro", electro: "electro", anemo: "anemo",
  geo: "geo", dendro: "dendro", void: "void", same: "same", omni: "omni",
  energy: "energy", legend: "legend",
}

/** 万能/无色/同色骰互通，构成「任意色」桶（覆盖判定用） */
const FLEXIBLE_ELEMENTS = new Set(["void", "same", "omni"])

// ── 反应前提受控词表（P3，2026-09-19 A 组）────────────────────────────────
//
// 词汇 = validate.ts 的 PREFER_REACTION_NAMES（由 core `Reaction` 枚举机械展开，与
// 计划树 `then.prefer_reaction` 同一张表；锚点与树必须同词表，否则同名反应会在两个
// 私有集合里各写各的）。
//
// 加成真值 = threat.ts 的 `reactionBonusOnMainTarget(aura, damageType)`（转写自 core
// `skill.ts` 的 increaseDamageByReaction / `reaction.ts` 的 REACTION_MAP，见其头注）。
// 本模块**不复制**那张数值表：反应的「两个参与元素」在这里声明（REACTION_PAIR），
// 加成由 threat 的函数按「目标附着 × 命中元素」现算——单一真值源，core 改表时
// 本模块自动跟随（一致性由 `author-anchor-check.test.ts` 的对表用例机检）。

/** 元素短名 → proto DamageType 数值（与 action-match.ts 的 DAMAGE_TYPE_NAMES 同序） */
const DAMAGE_TYPE_BY_ELEMENT: Record<string, number> = {
  physical: 0, cryo: 1, hydro: 2, pyro: 3, electro: 4, anemo: 5, geo: 6, dendro: 7, piercing: 8,
}

/** 元素短名 → proto Aura 数值（threat.ts 头注：NONE=0 CRYO=1 HYDRO=2 PYRO=3 ELECTRO=4 DENDRO=7） */
const AURA_BY_ELEMENT: Record<string, number> = {
  cryo: 1, hydro: 2, pyro: 3, electro: 4, dendro: 7,
}

/**
 * 反应 → 参与的两个元素（GITCG 的反应是**无序对**：融化 = 冰+火，任一方向成立，
 * 加成相同；见 threat.ts 的 REACTION_BONUS 对照：REACTION_BONUS[pyro][cryo]=2 与
 * REACTION_BONUS[cryo][pyro]=2 同值）。
 *
 * - 二元反应给 [A, B]；
 * - 扩散 / 结晶给 [载体元素, X]，X ∈ {cryo,hydro,pyro,electro}（本表按具体名拆分，
 *   与词表的 `swirl_cryo` / `crystallize_hydro` 等逐名对应）；
 * - lunar_* 三项：core 有枚举、preview 通道未接通（threat 头注「月反应默认不启用」）
 *   ⇒ **不声明对**（`null`）：受控但加成与可达性都不判定，只落 detail 说明。
 */
const REACTION_PAIR: Record<string, readonly [string, string] | null> = {
  melt: ["pyro", "cryo"],
  vaporize: ["pyro", "hydro"],
  overloaded: ["pyro", "electro"],
  superconduct: ["cryo", "electro"],
  electro_charged: ["hydro", "electro"],
  frozen: ["hydro", "cryo"],
  swirl_cryo: ["anemo", "cryo"],
  swirl_hydro: ["anemo", "hydro"],
  swirl_pyro: ["anemo", "pyro"],
  swirl_electro: ["anemo", "electro"],
  crystallize_cryo: ["geo", "cryo"],
  crystallize_hydro: ["geo", "hydro"],
  crystallize_pyro: ["geo", "pyro"],
  crystallize_electro: ["geo", "electro"],
  burning: ["pyro", "dendro"],
  bloom: ["hydro", "dendro"],
  quicken: ["electro", "dendro"],
  lunar_electro_charged: null,
  lunar_bloom: null,
  lunar_crystallize_hydro: null,
}

/** 可作为**附着**的元素（风/岩不挂附着；物理/穿透/治疗无附着） */
const AURA_ELEMENTS = new Set(["cryo", "hydro", "pyro", "electro", "dendro"])

/**
 * 附着相关的**别名**（大小写/中英混写/常见俗称 → 元素短名）；仅用于 `auraOnTarget`
 * 与 legacy 字符串的宽松识别，不参与数值判定。
 */
const ELEMENT_ALIAS: Record<string, string> = {
  cryo: "cryo", 冰: "cryo", 冰元素: "cryo",
  hydro: "hydro", 水: "hydro", 水元素: "hydro",
  pyro: "pyro", 火: "pyro", 火元素: "pyro",
  electro: "electro", 雷: "electro", 雷元素: "electro",
  dendro: "dendro", 草: "dendro", 草元素: "dendro",
  anemo: "anemo", 风: "anemo", 风元素: "anemo",
  geo: "geo", 岩: "geo", 岩元素: "geo",
}

/**
 * 受控 prereq 的解析结果（纯机械，无 I/O）。`controlled=false` = 自由文本/无法解析；
 * 自由文本**不再旁路**超余量的 damage（P3）。
 */
export interface AnchorReactionPrereqInfo {
  /** 是否解析成词表内的反应 */
  controlled: boolean
  /** 词表内的反应名（`controlled=false` 时为 null） */
  reaction: string | null
  /** 该反应需要的目标附着元素（由技能自身伤害元素反推；无法反推时 null） */
  auraOnTarget: string | null
  /** 模型显式声明的每实例加成（未声明 = null） */
  bonusPerInstance: number | null
  /** 由 threat 反应表现算的每实例加成（lunar / 无法反推 = null） */
  expectedBonus: number | null
  /**
   * 该反应**可达加成上界**（两个参与元素各自作为命中元素时的表值取 max）。
   *
   * 为什么单列（生成实测，2026-09-19 二轮）：`expectedBonus` 是按**技能卡面伤害元素**
   * 现算的，而换元素效果（如重华叠霜领域把双手剑角色的物理伤害变成冰元素伤害）能让
   * 「物理普攻 + 冻结」真的成立 ⇒ 静态推导只是**下界**。declared 落在 [0, 上界] 内
   * 属「静态不可判」（warning 级），只有超出上界（冻结 +2、扩散 +1 一类）才是真错。
   */
  bonusUpperBound: number | null
  /** 附着可达性：true = 己方牌组能产出所需附着；false = 不能；null = 无法判定 */
  reachable: boolean | null
  /** `extraConditions`（装备/领域 defId）解析结果 */
  extraConditions: number[]
  /** 原始形态（字符串原文或对象 JSON 摘要），进 detail/旁档 */
  raw: string
  /** 人读说明（进 detail） */
  note: string
}

/** 归一化后的费用画像：元素骰按元素计数，充能/秘传单列，骰子总数不含充能/秘传 */
export interface AnchorCostProfile {
  byElement: Map<string, number>
  energy: number
  legend: number
  diceTotal: number
  /** 展示文本（与 deck-detail 的费用渲染同源，英文标识，如 "3electro+2energy"；零费 = "0"） */
  text: string
}

function profileText(byElement: ReadonlyMap<string, number>, energy: number, legend: number): string {
  const parts: string[] = []
  for (const [element, count] of byElement) parts.push(`${count}${element}`)
  if (energy > 0) parts.push(`${energy}energy`)
  if (legend > 0) parts.push(`${legend}legend`)
  return parts.length > 0 ? parts.join("+") : "0"
}

function profileOfCosts(costs: readonly CardFaceCost[]): AnchorCostProfile {
  const byElement = new Map<string, number>()
  let energy = 0
  let legend = 0
  for (const c of costs) {
    if (c.element === "energy") energy += c.count
    else if (c.element === "legend") legend += c.count
    else byElement.set(c.element, (byElement.get(c.element) ?? 0) + c.count)
  }
  const diceTotal = [...byElement.values()].reduce((s, n) => s + n, 0)
  return { byElement, energy, legend, diceTotal, text: profileText(byElement, energy, legend) }
}

/**
 * 解析人类形态费用断言（牌表费用原样格式：数字 + 元素标签，多项用 + 连接）。
 * 标签接受中文（雷/无色/同色/万能/充能/特殊能量/秘传）与英文元素名（兼容旧产物）；
 * 分隔符容忍全角 ＋ 与顿号/逗号/分号。任一项无法解析 → 整串返回 null（调用方报格式 issue）。
 * 展示文本 `text` 一律英文标识渲染（与 deck-detail 同源），中文输入也归一化为英文。
 */
export function parseCostAssertion(raw: string): AnchorCostProfile | null {
  const normalized = raw.replace(/＋/g, "+").replace(/[，,、;；]/g, "+").replace(/\s+/g, "")
  if (normalized === "") return null
  // 零费形态（牌表 formatCost 的空费用展示即 "0"；"0费" 为旧产物兼容写法）
  if (normalized === "0费" || normalized === "0") {
    return { byElement: new Map(), energy: 0, legend: 0, diceTotal: 0, text: "0" }
  }
  const byElement = new Map<string, number>()
  let energy = 0
  let legend = 0
  for (const term of normalized.split("+")) {
    const m = /^(\d+)(.+)$/.exec(term)
    if (!m) return null
    const count = Number(m[1])
    if (!Number.isInteger(count) || count <= 0) return null
    const element = ELEMENT_BY_LABEL[m[2]]
    if (element === undefined) return null
    if (element === "energy") energy += count
    else if (element === "legend") legend += count
    else byElement.set(element, (byElement.get(element) ?? 0) + count)
  }
  const diceTotal = [...byElement.values()].reduce((s, n) => s + n, 0)
  return { byElement, energy, legend, diceTotal, text: profileText(byElement, energy, legend) }
}

function flexTotal(byElement: ReadonlyMap<string, number>): number {
  let n = 0
  for (const [element, count] of byElement) if (FLEXIBLE_ELEMENTS.has(element)) n += count
  return n
}

/**
 * 费用画像比对：骰子总数 / 充能 / 秘传必须相等；元素构成按「覆盖」判定——
 * 断言的某元素骰 + 断言侧万能/无色/同色 ≥ 卡面该元素要求，且断言该元素骰
 * ≤ 卡面该元素 + 卡面侧万能/无色/同色（两侧都有余量时不做元素级断言，避免把
 * 等价写法（3雷 ≈ 2雷+1无色）误判为不一致）。
 */
function compareCostProfiles(assertion: AnchorCostProfile, face: AnchorCostProfile): string[] {
  const diffs: string[] = []
  if (assertion.diceTotal !== face.diceTotal) diffs.push(`dice total ${assertion.diceTotal} ≠ card-face ${face.diceTotal}`)
  if (assertion.energy !== face.energy) diffs.push(`energy cost ${assertion.energy} ≠ card-face ${face.energy}`)
  if (assertion.legend !== face.legend) diffs.push(`legend cost ${assertion.legend} ≠ card-face ${face.legend}`)
  const aFlex = flexTotal(assertion.byElement)
  const fFlex = flexTotal(face.byElement)
  // 骰子总数已不一致时不再做元素级判断（总数差已覆盖，避免重复噪声）
  if (assertion.diceTotal !== face.diceTotal) return diffs
  const elements = new Set([...assertion.byElement.keys(), ...face.byElement.keys()])
  for (const element of elements) {
    if (FLEXIBLE_ELEMENTS.has(element)) continue
    const a = assertion.byElement.get(element) ?? 0
    const f = face.byElement.get(element) ?? 0
    if (a + aFlex < f) {
      diffs.push(`${element} dice insufficient: assertion ${a} (+${aFlex} omni/void/same) < card-face requirement ${f}`)
    } else if (a > f + fFlex) {
      diffs.push(`${element} dice excessive: assertion ${a} > card-face ${f} (+${fFlex} omni/void/same)`)
    }
  }
  return diffs
}

/** defId 取数（宽口径，兼容旧产物的数字串；`damage`/`killsHp` 另走严格通道，见 P6） */
function numberOf(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) return Number(v)
  return null
}

/**
 * P6 数值域纪律：`damage` / `killsHp` 只接受 **JSON number**（数字串不再静默转数）、
 * 有限；`> 0` 由调用方判（issue 文案分 `missing-number` / `invalid-number` 两路）。
 */
function strictNumberOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

/**
 * 反应别名 → 词表名或家族名。**最长匹配**（`resolveReactionToken`），覆盖英文拼写变体
 * 与中文名；仅用于识别，不做数值判定。
 */
const REACTION_ALIAS: ReadonlyArray<readonly [string, string]> = [
  // 精确词表名（对象形态要求）；长名在前，保证 `electro_charged` 不被 `charged` 抢先
  ["lunar_electro_charged", "lunar_electro_charged"],
  ["lunar_crystallize_hydro", "lunar_crystallize_hydro"],
  ["electro_charged", "electro_charged"],
  ["electro-charged", "electro_charged"],
  ["electrocharged", "electro_charged"],
  ["crystallize_cryo", "crystallize_cryo"],
  ["crystallize_hydro", "crystallize_hydro"],
  ["crystallize_pyro", "crystallize_pyro"],
  ["crystallize_electro", "crystallize_electro"],
  ["crystallise_cryo", "crystallize_cryo"],
  ["crystallise_hydro", "crystallize_hydro"],
  ["crystallise_pyro", "crystallize_pyro"],
  ["crystallise_electro", "crystallize_electro"],
  ["swirl_cryo", "swirl_cryo"], ["swirl_hydro", "swirl_hydro"],
  ["swirl_pyro", "swirl_pyro"], ["swirl_electro", "swirl_electro"],
  ["lunar_bloom", "lunar_bloom"],
  // 家族（具体成员由目标附着/伤害元素反推）
  ["swirled", "swirl"], ["swirl", "swirl"], ["扩散", "swirl"],
  ["crystallized", "crystallize"], ["crystallised", "crystallize"],
  ["crystallize", "crystallize"], ["crystallise", "crystallize"], ["结晶", "crystallize"],
  // 具名反应
  ["superconduct", "superconduct"], ["super conductive", "superconduct"], ["超导", "superconduct"],
  ["overloaded", "overloaded"], ["超载", "overloaded"],
  ["vaporize", "vaporize"], ["vaporise", "vaporize"], ["蒸发", "vaporize"],
  ["frozen", "frozen"], ["freeze", "frozen"], ["冻结", "frozen"],
  ["burning", "burning"], ["燃烧", "burning"],
  ["quicken", "quicken"], ["激化", "quicken"],
  ["bloom", "bloom"], ["绽放", "bloom"],
  ["melt", "melt"], ["融化", "melt"],
]

/** 家族名 → 词表成员（用于「任一成员即可达」的判定） */
const REACTION_FAMILY_MEMBERS: Record<string, readonly string[]> = {
  swirl: ["swirl_cryo", "swirl_hydro", "swirl_pyro", "swirl_electro"],
  crystallize: ["crystallize_cryo", "crystallize_hydro", "crystallize_pyro", "crystallize_electro"],
}

/** 家族名 → 载体元素（扩散=风、结晶=岩；加成按载体元素算） */
const REACTION_FAMILY_CARRIER: Record<string, string> = { swirl: "anemo", crystallize: "geo" }

/**
 * 文本 → 反应名 / 家族名（最长匹配，平局取最早出现）。识别不到返回 null。
 * 例：`"requires vaporize (pyro aura on target)"` → vaporize；
 *     `"requires swirled element"` → 家族 swirl。
 */
export function resolveReactionToken(raw: string): { reaction: string | null; family: string | null } | null {
  const text = raw.toLowerCase()
  let best: { len: number; index: number; target: string } | null = null
  for (const [alias, target] of REACTION_ALIAS) {
    const index = text.indexOf(alias)
    if (index < 0) continue
    if (best === null || alias.length > best.len || (alias.length === best.len && index < best.index)) {
      best = { len: alias.length, index, target }
    }
  }
  if (best === null) return null
  if (Object.hasOwn(REACTION_FAMILY_MEMBERS, best.target)) return { reaction: null, family: best.target }
  return { reaction: best.target, family: null }
}

/** 文本里出现的**附着元素**（用于自由文本里 `(pyro aura on target)` 一类线索） */
function mentionedAuraElements(raw: string): string[] {
  const text = raw.toLowerCase()
  const out: string[] = []
  for (const [alias, element] of Object.entries(ELEMENT_ALIAS)) {
    if (!AURA_ELEMENTS.has(element)) continue
    if (!text.includes(alias)) continue
    if (!out.includes(element)) out.push(element)
  }
  return out
}

interface ParsedPrereqShape {
  raw: string
  controlled: boolean
  reaction: string | null
  family: string | null
  declaredAura: string | null
  declaredBonus: number | null
  extraConditions: number[]
  error: string | null
}

/**
 * `reactionPrereq` 形状解析（P3）：接受 legacy 字符串或受控对象。
 * 返回 null = 字段缺席（undefined / null / 空串）；`error` 非空 = 形状或词表非法（issue）。
 */
function parsePrereqShape(raw: unknown): ParsedPrereqShape | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw === "string") {
    const text = raw.trim()
    if (text === "") return null
    const token = resolveReactionToken(text)
    return {
      raw: text,
      controlled: token !== null,
      reaction: token?.reaction ?? null,
      family: token?.family ?? null,
      declaredAura: null,
      declaredBonus: null,
      extraConditions: [],
      error: null,
    }
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      raw: JSON.stringify(raw),
      controlled: false, reaction: null, family: null,
      declaredAura: null, declaredBonus: null, extraConditions: [],
      error: `reactionPrereq must be a string or an object {reaction, auraOnTarget?, bonusPerInstance?, extraConditions?} (got ${Array.isArray(raw) ? "array" : typeof raw})`,
    }
  }
  const obj = raw as Record<string, unknown>
  const summary = JSON.stringify(obj)
  const reactionRaw = obj.reaction
  // 设备/领域型前提（无反应）：`{extraConditions:[…], bonusPerInstance?}` 也是**受控**形态
  // ——可机械核对的是「牌组里有没有这些 defId」，不需要反应。
  const hasReaction = typeof reactionRaw === "string" && reactionRaw.trim() !== ""
  const hasExtras = Array.isArray(obj.extraConditions) && obj.extraConditions.length > 0
  if (!hasReaction && !hasExtras) {
    return {
      raw: summary, controlled: false, reaction: null, family: null,
      declaredAura: null, declaredBonus: null, extraConditions: [],
      error: `reactionPrereq object needs either "reaction" (one reaction name from the controlled vocabulary) or a non-empty "extraConditions" (equipment/field defIds the total depends on; got ${summary})`,
    }
  }
  let token: { reaction: string | null; family: string | null } | null = null
  if (hasReaction) {
    token = resolveReactionToken(reactionRaw as string)
    if (token === null) {
      return {
        raw: summary, controlled: false, reaction: null, family: null,
        declaredAura: null, declaredBonus: null, extraConditions: [],
        error: `reactionPrereq.reaction "${String(reactionRaw)}" is not a known reaction (controlled vocabulary: see the deck-detail reaction table / core Reaction enum)`,
      }
    }
  }
  let declaredAura: string | null = null
  let error: string | null = null
  if (obj.auraOnTarget !== undefined) {
    const alias = typeof obj.auraOnTarget === "string" ? ELEMENT_ALIAS[obj.auraOnTarget.trim().toLowerCase()] : undefined
    if (alias === undefined || !AURA_ELEMENTS.has(alias)) {
      error = `reactionPrereq.auraOnTarget "${String(obj.auraOnTarget)}" is not an attachable element (allowed: cryo / hydro / pyro / electro / dendro)`
    } else {
      declaredAura = alias
    }
  }
  let declaredBonus: number | null = null
  if (obj.bonusPerInstance !== undefined) {
    const n = strictNumberOf(obj.bonusPerInstance)
    if (n === null || n < 0) {
      error = `reactionPrereq.bonusPerInstance must be a non-negative number (got ${JSON.stringify(obj.bonusPerInstance)})`
    } else {
      declaredBonus = n
    }
  }
  const extraConditions: number[] = []
  if (obj.extraConditions !== undefined) {
    if (!Array.isArray(obj.extraConditions)) {
      error = "reactionPrereq.extraConditions must be an array of defIds"
    } else {
      for (const [i, item] of obj.extraConditions.entries()) {
        const id = numberOf(item)
        if (id === null || !Number.isInteger(id)) {
          error = `reactionPrereq.extraConditions[${i}] is not a numeric defId`
          break
        }
        extraConditions.push(id)
      }
    }
  }
  return {
    raw: summary,
    controlled: true,
    reaction: token?.reaction ?? null,
    family: token?.family ?? null,
    declaredAura,
    declaredBonus,
    extraConditions,
    error,
  }
}

// ── 2026-09-27 P-A（W3.3 前置）：comboLine 步骤的 milestone 谓词 ────────────────
//
// `milestone.when` / `completeWhen` 与计划树规则的 `when` **同语言**：形状 = 数组
// 的原子条件（或 `anyOf` 析取组，成员不得嵌套），字段走同一白名单（`isKnownPlanField`
// 的 sequenceFields 臂）、算子走同一 `PlanConditionOp`、求值走同一 `evaluateWhenAll`。
// **空数组例外（2026-09-27 W3.4-c 案①）**：`milestone.when: []` = 合法**显式占位**
// （该步无状态里程碑，消费端 per-step n/a、不牵连全链）；`completeWhen: []` 仍非法
// （链完成谓词空数组 = 恒真，语义相反）。
// 本模块只做**静态形状闸**（issue，进 author 重试预算）：
//   形状/算子/value/`completionWindow` 非法 ⇒ `milestone-invalid`；
//   白名单外字段 ⇒ `milestone-unknown-field`；
//   命中禁用字段族 ⇒ `milestone-forbidden-field`。
// 语义（defId 是否在牌表、与 requiredCardDefIds/steps 对账）只落 **warning**，见
// `comboLineEntry` 的 milestone 语义腿——归档锚点不得因语义新腿由合法转非法（P-A-R1）。

/** `PlanConditionOp` 的运行期集合（单一来源 = 类型联合；与 validate.ts:191 的 OPS 同值） */
const PLAN_CONDITION_OPS: ReadonlySet<string> = new Set(["<=", ">=", "==", "!=", "<", ">"])

const MILESTONE_ATS: ReadonlySet<string> = new Set(["before", "after"])

/**
 * milestone 谓词的**禁用字段族**（提案 §2.2）：这些字段在 state log / 静态回放下界
 * 口径里恒为缺省值（`plan.flag.*` 未设置 = false，回合内动作史 = none/false/空集），
 * 或物理不可见（对手手牌内容），与 L3「从 state log 机械判定」矛盾 ⇒ 形状闸拒收。
 * `opponent.hand.count`（可见计数）**不**禁——它不是「内容」。
 */
const MILESTONE_FORBIDDEN_FIELD_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  {
    re: /^plan\.(flag|turnFlag)\./,
    reason: "plan flags are only set when a rule is actually chosen, so they read as unset in a state log",
  },
  {
    re: /^self\.lastActionCase$/,
    reason: "the turn action history reads as \"none\" in a state log",
  },
  {
    re: /^self\.skillUsedThisTurn\./,
    reason: "the turn action history reads as false in a state log",
  },
  {
    re: /^self\.cardPlayedThisTurn\./,
    reason: "the turn action history reads as false in a state log",
  },
  {
    re: /^(opponent|opp)\.hand\.(?!count$)/,
    reason: "the opponent's hand contents are not observable (only the hand count is exposed)",
  },
]

function milestoneForbiddenReasonOf(field: string): string | null {
  for (const { re, reason } of MILESTONE_FORBIDDEN_FIELD_PATTERNS) if (re.test(field)) return reason
  return null
}

/** JSON 值的形状标签（`null` / `array` / `string` / …；issue 文案用，无副作用） */
function shapeLabelOf(v: unknown): string {
  if (v === null) return "null"
  if (Array.isArray(v)) return "array"
  return typeof v
}

interface ParsedMilestoneAtom {
  condition: SimpleWhenConditionV1 | null
  errors: AnchorCheckIssue[]
}

/**
 * 单条**原子**谓词条件（field / op / value）的形状+词表闸。任一腿非法即不产出条件
 * （归一化只留通过校验的原子），错误逐条结构化返回（path 相对谓词根）。
 */
function parseMilestoneAtom(item: unknown, path: string): ParsedMilestoneAtom {
  const errors: AnchorCheckIssue[] = []
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return {
      condition: null,
      errors: [{ path, message: `${path} must be an object {field, op, value} (got ${shapeLabelOf(item)})`, category: "milestone-invalid" }],
    }
  }
  const o = item as Record<string, unknown>
  const rawField = o.field
  if (typeof rawField !== "string" || rawField.trim() === "") {
    return {
      condition: null,
      errors: [{ path: `${path}.field`, message: `${path}.field must be a non-empty string (a plan field path such as "self.active.energy")`, category: "milestone-invalid" }],
    }
  }
  const field = rawField.trim()
  const forbidden = milestoneForbiddenReasonOf(field)
  if (forbidden !== null) {
    errors.push({
      path: `${path}.field`,
      message: `${field} is a forbidden milestone field — ${forbidden}; a milestone predicate may only use state-observable fields (see the field reference vocabulary)`,
      category: "milestone-forbidden-field",
    })
  } else if (!isKnownPlanField(field, { sequenceFields: true })) {
    errors.push({
      path: `${path}.field`,
      message: `${field} is not a known plan field (see the field reference vocabulary) — a milestone predicate can only use fields the engine exposes`,
      category: "milestone-unknown-field",
    })
  }
  const op = o.op
  if (typeof op !== "string" || !PLAN_CONDITION_OPS.has(op)) {
    errors.push({
      path: `${path}.op`,
      message: `${path}.op must be one of <= >= == != < > (got ${JSON.stringify(op ?? null)})`,
      category: "milestone-invalid",
    })
  }
  const value = o.value
  if (typeof value === "string" && value.startsWith("$")) {
    const ref = value.slice(1)
    const refForbidden = ref === "" ? null : milestoneForbiddenReasonOf(ref)
    if (refForbidden !== null) {
      errors.push({
        path: `${path}.value`,
        message: `${path}.value references the forbidden milestone field ${ref} — ${refForbidden}`,
        category: "milestone-forbidden-field",
      })
    } else if (!isKnownPlanField(ref, { sequenceFields: true })) {
      errors.push({
        path: `${path}.value`,
        message: `${path}.value references the unknown plan field ${ref} (see the field reference vocabulary)`,
        category: "milestone-unknown-field",
      })
    }
  } else if (typeof value !== "number" && typeof value !== "string" && typeof value !== "boolean") {
    errors.push({
      path: `${path}.value`,
      message: `${path}.value must be a number, string or boolean (got ${shapeLabelOf(value)})`,
      category: "milestone-invalid",
    })
  }
  if (errors.length > 0) return { condition: null, errors }
  return {
    condition: { field, op: op as PlanConditionOp, value: value as number | string | boolean },
    errors,
  }
}

interface ParsedMilestoneConditions {
  when: WhenConditionV1[]
  errors: AnchorCheckIssue[]
}

/** `parseMilestoneConditions` 的调用选项（2026-09-27 W3.4-c 案①） */
interface MilestoneConditionOptions {
  /**
   * `true` = 空数组是**合法显式占位**（无 issue，归一化后原样保留 `[]`）。
   * 只对 `milestone.when` 打开；`completeWhen` 保持 `false`（空 = 恒真，语义相反）。
   */
  allowEmpty?: boolean
}

/**
 * 谓词列表（`milestone.when` / `completeWhen`）的形状+词表闸：必须是数组，逐项为
 * 原子条件或 `anyOf` 析取组（组内成员不得嵌套 `anyOf`、组对象不得同时带 field/op/value，
 * 照 `validate.ts:600-620` 纪律）。归一化只留通过校验的原子。
 *
 * 空数组默认非法（「恒真且零信息」），**除非** `opts.allowEmpty`（= `milestone.when` 的
 * 显式占位口径，2026-09-27 W3.4-c 案①）：此时空数组零 issue、原样保留。
 */
function parseMilestoneConditions(raw: unknown, path: string, opts?: MilestoneConditionOptions): ParsedMilestoneConditions {
  const when: WhenConditionV1[] = []
  if (!Array.isArray(raw)) {
    return {
      when,
      errors: [{ path, message: `${path} must be an array of conditions {field, op, value} (got ${shapeLabelOf(raw)})`, category: "milestone-invalid" }],
    }
  }
  if (raw.length === 0) {
    if (opts?.allowEmpty === true) return { when, errors: [] }
    return {
      when,
      errors: [{ path, message: `${path} must be a non-empty array of conditions — an empty predicate is always true and carries no information`, category: "milestone-invalid" }],
    }
  }
  const errors: AnchorCheckIssue[] = []
  raw.forEach((item, i) => {
    const p = `${path}[${i}]`
    if (isAnyOfWhenCondition(item)) {
      const group = item as unknown as Record<string, unknown>
      if (group.field !== undefined || group.op !== undefined || group.value !== undefined) {
        errors.push({ path: p, message: "an anyOf group must not also carry field/op/value", category: "milestone-invalid" })
      }
      const members = Array.isArray(item.anyOf) ? item.anyOf : []
      if (members.length === 0) {
        errors.push({ path: `${p}.anyOf`, message: `${p}.anyOf must be a non-empty array of conditions`, category: "milestone-invalid" })
        return
      }
      const parsedMembers: SimpleWhenConditionV1[] = []
      members.forEach((member, j) => {
        const mp = `${p}.anyOf[${j}]`
        if (isAnyOfWhenCondition(member)) {
          errors.push({
            path: mp,
            message: `${mp} is a nested anyOf group — milestone predicates reject nesting (flatten the members or split the condition)`,
            category: "milestone-invalid",
          })
          return
        }
        const atom = parseMilestoneAtom(member, mp)
        errors.push(...atom.errors)
        if (atom.condition !== null) parsedMembers.push(atom.condition)
      })
      if (parsedMembers.length > 0) when.push({ anyOf: parsedMembers })
      return
    }
    const atom = parseMilestoneAtom(item, p)
    errors.push(...atom.errors)
    if (atom.condition !== null) when.push(atom.condition)
  })
  return { when, errors }
}

interface ParsedMilestoneShape {
  /** 归一化谓词（只含通过校验的原子；空数组 = 合法显式占位（W3.4-c 案①）；形状错时也可能为空） */
  when: WhenConditionV1[]
  /** 归一化 `at`（缺省 "after"；`when: []` 占位时无实际语义，照落归一化值） */
  at: "before" | "after"
  errors: AnchorCheckIssue[]
}

/**
 * `milestone` 形状闸。返回 `null` = 字段缺席（undefined / null ⇒ 调用方**不落键**、
 * 不判定，旧旁档逐字节不变）。非 `null` 时 `errors` 非空 = 形状/词表非法（issue 级）。
 *
 * `when: []` = **合法显式占位**（2026-09-27 W3.4-c 案①；仅当模型显式写出 `milestone`
 * 对象且 `when` 是空数组时到此分支 ⇒ 零 issue、归一化 `{when: [], at}` 照落键）；
 * `milestone: {}`（缺 `when` 键）**仍是** `milestone-invalid`（没写 `when` ≠ 写空）。
 */
function parseMilestoneShape(raw: unknown): ParsedMilestoneShape | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      when: [], at: "after",
      errors: [{
        path: "milestone",
        message: `milestone must be an object {when, at?} (got ${shapeLabelOf(raw)}) — when is the AND-list of state predicates the position must satisfy`,
        category: "milestone-invalid",
      }],
    }
  }
  const o = raw as Record<string, unknown>
  // W3.4-c 案①：`milestone.when` 的空数组合法（显式占位）；`completeWhen` 不传该选项。
  const parsed = parseMilestoneConditions(o.when, "milestone.when", { allowEmpty: true })
  const errors = [...parsed.errors]
  let at: "before" | "after" = "after"
  if (o.at !== undefined && o.at !== null) {
    if (typeof o.at !== "string" || !MILESTONE_ATS.has(o.at)) {
      errors.push({
        path: "milestone.at",
        message: `milestone.at must be "before" or "after" (got ${JSON.stringify(o.at)})`,
        category: "milestone-invalid",
      })
    } else {
      at = o.at as "before" | "after"
    }
  }
  return { when: parsed.when, at, errors }
}

/**
 * 谓词引用的**己方牌表 defId** 抽取（语义腿用，纯函数）。
 * - `cardIds`：`hand.hasCard.<id>` / `hand.<id>.attached.*`——只可能是己方牌组卡；
 * - `charIds`：`self.characters.<id>.*` 与 `self.active.defId` 的字面值——己方角色。
 * 技能生成物（`self.summons.has.*` / `self.combatStatus.has.*` 一类）**不**入此域：
 * 它们本来就不在牌表里，判「not-in-deck」必然误报。
 */
function milestoneDeckRefsOf(when: readonly WhenConditionV1[]): { cardIds: number[]; charIds: number[] } {
  const cardIds: number[] = []
  const charIds: number[] = []
  const collect = (field: string, op: string, value: unknown): void => {
    const mCard = /^hand\.hasCard\.(\d+)$/.exec(field)
    if (mCard) cardIds.push(Number(mCard[1]))
    const mAttached = /^hand\.(\d+)\.attached\.\d+$/.exec(field)
    if (mAttached) cardIds.push(Number(mAttached[1]))
    const mChar = /^self\.characters\.(\d+)\./.exec(field)
    if (mChar) charIds.push(Number(mChar[1]))
    if (field === "self.active.defId" && (op === "==" || op === "!=")) {
      const v = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN
      if (Number.isInteger(v)) charIds.push(v)
    }
  }
  const visit = (cond: WhenConditionV1): void => {
    if (isAnyOfWhenCondition(cond)) {
      for (const member of cond.anyOf) visit(member)
      return
    }
    collect(cond.field, cond.op, cond.value)
    if (typeof cond.value === "string" && cond.value.startsWith("$")) collect(cond.value.slice(1), cond.op, cond.value)
  }
  for (const cond of when) visit(cond)
  return { cardIds, charIds }
}

/**
 * 反应前提的**可达加成上界**（纯函数）：具名反应按两个参与元素各自作为命中元素时的
 * threat 表值取 max；家族按载体元素（扩散=风 / 结晶=岩）对四种可附着元素取 max。
 * 无反应/无家族/lunar（未接通对）⇒ null（不判定）。
 */
function reactionBonusUpperBound(parsed: ParsedPrereqShape): number | null {
  const pair = parsed.reaction !== null ? REACTION_PAIR[parsed.reaction] ?? null : null
  if (pair !== null) {
    let best = 0
    for (const hit of pair) {
      const auraElement = hit === pair[0] ? pair[1] : pair[0]
      const bonus = reactionBonusOnMainTarget(
        AURA_BY_ELEMENT[auraElement] ?? 0,
        DAMAGE_TYPE_BY_ELEMENT[hit] ?? 0,
      )
      if (bonus > best) best = bonus
    }
    return best
  }
  if (parsed.family !== null) {
    const carrier = REACTION_FAMILY_CARRIER[parsed.family]
    if (carrier === undefined) return null
    let best = 0
    for (const auraElement of AURA_ELEMENTS) {
      const bonus = reactionBonusOnMainTarget(
        AURA_BY_ELEMENT[auraElement] ?? 0,
        DAMAGE_TYPE_BY_ELEMENT[carrier] ?? 0,
      )
      if (bonus > best) best = bonus
    }
    return best
  }
  return null
}

/**
 * 形状解析 + 语义补全（P3）：按技能自身伤害元素反推反应所需附着，现算 threat 反应表的
 * 期望加成，并判定己方牌组能否产出该附着（可达性）。
 *
 * `skillElements` = 所定位变体的字面量伤害元素（去重序，主伤害在前）；多元素（伤害类型
 * 改写类技能）时反推可能有歧义 ⇒ 退化为「自由文本提到的附着」或 null（不误判）。
 * `deckAuras` = 己方牌组**能产出的附着元素**并集（角色技能字面量伤害元素 ∩ 可附着元素）。
 */
function buildPrereqInfo(
  parsed: ParsedPrereqShape,
  skillElements: readonly string[],
  deckAuras: ReadonlySet<string>,
): AnchorReactionPrereqInfo {
  const primary = skillElements.length === 1 ? skillElements[0] : null
  const pair = parsed.reaction !== null ? REACTION_PAIR[parsed.reaction] ?? null : null
  let aura = parsed.declaredAura
  let auraNote = ""
  if (aura === null) {
    if (pair !== null && primary !== null) {
      const other = pair[0] === primary ? pair[1] : pair[1] === primary ? pair[0] : null
      if (other !== null && AURA_ELEMENTS.has(other)) {
        aura = other
        auraNote = ` (inferred from this skill's ${primary} damage)`
      }
    }
    if (aura === null && parsed.family !== null) {
      // 家族：附着是四个可扩散/可结晶元素之一；用文本线索或技能元素反推
      const mentioned = mentionedAuraElements(parsed.raw).filter((e) => e !== primary)
      if (mentioned.length === 1) {
        aura = mentioned[0]
        auraNote = " (inferred from the declared text)"
      }
    }
    if (aura === null && (pair !== null || parsed.family !== null)) {
      const mentioned = mentionedAuraElements(parsed.raw)
      if (mentioned.length === 1) {
        aura = mentioned[0]
        auraNote = " (inferred from the declared text)"
      }
    }
  }
  // 期望加成：具名反应按「附着 × 命中元素」现算；家族按载体元素（扩散=风 / 结晶=岩）
  let expectedBonus: number | null = null
  if (parsed.reaction !== null && pair !== null && aura !== null && primary !== null) {
    expectedBonus = reactionBonusOnMainTarget(AURA_BY_ELEMENT[aura] ?? 0, DAMAGE_TYPE_BY_ELEMENT[primary] ?? 0)
  } else if (parsed.family !== null) {
    const carrier = REACTION_FAMILY_CARRIER[parsed.family]
    if (carrier !== undefined) {
      const auraValue = aura !== null ? AURA_BY_ELEMENT[aura] ?? 0 : 0
      // 扩散主目标恒 +0（任何附着）；结晶恒 +1（四种附着同值）。aura=0 时 threat 表答 0，
      // 故结晶在附着未知时单独给 1（由测试对表用例钉住）。
      expectedBonus = parsed.family === "crystallize" && auraValue === 0
        ? 1
        : reactionBonusOnMainTarget(auraValue, DAMAGE_TYPE_BY_ELEMENT[carrier] ?? 0)
    }
  }
  // 可达性：己方牌组能否产出所需附着（元素能动性 ≠ 实际能挂上，故只到 warning 级）
  let reachable: boolean | null = null
  if (deckAuras.size > 0) {
    if (parsed.family !== null) {
      // 家族：附着 = 文本线索（唯一时）或「四个可扩散/可结晶元素之一」；任一可产出即可达
      const candidates = aura !== null ? [aura] : mentionedAuraElements(parsed.raw)
      reachable = candidates.length > 0
        ? candidates.some((e) => deckAuras.has(e))
        : ["cryo", "hydro", "pyro", "electro"].some((e) => deckAuras.has(e))
    } else if (aura !== null && AURA_ELEMENTS.has(aura)) {
      reachable = deckAuras.has(aura)
    }
  }
  const noteParts: string[] = []
  if (parsed.controlled) {
    noteParts.push(
      parsed.reaction !== null
        ? `controlled reaction "${parsed.reaction}"`
        : parsed.family !== null
          ? `controlled reaction family "${parsed.family}"`
          : `controlled equipment/field prerequisites [${parsed.extraConditions.join(", ")}]`,
    )
  } else {
    noteParts.push("free-text reactionPrereq (not machine-verifiable; it no longer bypasses an over-allowance damage)")
  }
  if (aura !== null) noteParts.push(`needs ${aura} aura on target${auraNote}`)
  if (expectedBonus !== null) noteParts.push(`expected main-target bonus +${expectedBonus}/instance`)
  if (reachable === false) noteParts.push("no source of that aura in your own deck")
  return {
    controlled: parsed.controlled,
    reaction: parsed.reaction,
    auraOnTarget: aura,
    bonusPerInstance: parsed.declaredBonus,
    expectedBonus,
    bonusUpperBound: reactionBonusUpperBound(parsed),
    reachable,
    extraConditions: parsed.extraConditions,
    raw: parsed.raw,
    note: noteParts.join("; "),
  }
}

/**
 * 己方牌组**能产出的附着元素**并集（P3 可达性判据的数据侧）：
 * 遍历己方角色的全部技能（含 `.prepared()` 后续——`skillsOf` 一并返回）的字面量伤害段，
 * 取元素名 ∩ 可附着元素。dynamic-only 技能（无字面量段）无法静态判定 ⇒ 不计入
 * （方向 = 可能漏报「可达」，宁漏勿误判）。
 */
function deckAuraElementsOf(deck: AnchorCheckDeck, table: CardFaceTable): Set<string> {
  const out = new Set<string>()
  for (const charDefId of deck.characters) {
    for (const skill of table.skillsOf(charDefId)) {
      for (const segment of skill.damage) {
        const element = segment.type.toLowerCase()
        if (AURA_ELEMENTS.has(element)) out.add(element)
      }
    }
  }
  return out
}

/** 变体的字面量伤害元素（去重，主伤害在前；不含 endPhase 段） */
function damageElementsOf(variants: readonly CardFaceDef[]): string[] {
  const out: string[] = []
  for (const v of variants) {
    for (const segment of v.damage) {
      if (segment.endPhase === true) continue
      const element = segment.type.toLowerCase()
      if (!out.includes(element)) out.push(element)
    }
  }
  return out
}


function strOf(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null
}

function idList(ids: readonly number[], limit = 8): string {
  const unique = [...new Set(ids)]
  const shown = unique.slice(0, limit).join(", ")
  return unique.length > limit ? `${shown}…` : shown
}

/**
 * 断言费用是否恰为某卡面费用的「−1 枚骰」——d1 分类细化的第一条判据。
 *
 * 判据（保守，宁漏勿误）：骰子总数恰少 1、充能/秘传一致，且断言的元素构成可解释为
 * 卡面构成本身——不要求卡面没有的元素（断言某元素的骰数 ≤ 卡面该元素骰数），
 * 也不多要无色/同色/万能（断言弹性骰 ≤ 卡面弹性骰）。任一不满足即不认「−1」（如
 * 卡面 2 雷断言 1 冰：总数虽少 1，但引入了卡面没有的元素 ⇒ 不是减费形态）。
 */
function isOneDiceDeduction(parsed: AnchorCostProfile, face: AnchorCostProfile): boolean {
  if (parsed.diceTotal !== face.diceTotal - 1) return false
  if (parsed.energy !== face.energy || parsed.legend !== face.legend) return false
  if (flexTotal(parsed.byElement) > flexTotal(face.byElement)) return false
  for (const [element, count] of parsed.byElement) {
    if (FLEXIBLE_ELEMENTS.has(element)) continue
    if (count > (face.byElement.get(element) ?? 0)) return false
  }
  return true
}

/**
 * 减费来源存在性（d1 第二条判据，与 c1 费用修正证据表同源）。判定范围两级：
 *
 * - **主路径**（`table.costModsOf` 存在）：被检牌组的卡 defId 集合（`deck.cards`）
 *   逐个查 `costModsOf(defId)?.deducts === true`。表为可选方法故先判空；未知 defId
 *   → undefined（查不到 = 无证据，不猜、也不退化成三假反证）。口径严格按 c1 的
 *   「牌表 = 被检牌组的卡 defId 集合」，角色/技能侧证据只在退化路径参与。
 * - **退化路径**（`costModsOf` 缺失——测试桩/只给 `get` 的结构子集，拿不到牌表级
 *   扫描面）：该断言所属角色的卡面证据（characterDefId + 同类型技能变体 defId，经
 *   `get(defId)?.costMods` 取数，缺键 = 无证据）∪ commons 手牌附着词表的 202
 *   （费用降低 −1/层，数据侧恒存）。此路径下 202 恒存在 ⇒ 「−1 断言」一律偏宽地
 *   归入可减费；这是「拿不到牌表集合就宁宽勿漏」的既定退化方向，且新归类
 *   informational、不放行任何断言，故可接受（报告需按此说明范围）。
 */
function hasCostDeductionSource(
  deck: AnchorCheckDeck,
  table: CardFaceTable,
  variants: readonly CardFaceDef[],
  characterDefId: number | null,
): boolean {
  const costModsOf = table.costModsOf
  if (costModsOf === undefined) {
    const variantIds = variants.map((v) => v.defId)
    const faceScoped = characterDefId === null ? variantIds : [characterDefId, ...variantIds]
    if (faceScoped.some((defId) => table.get(defId)?.costMods?.deducts === true)) return true
    return attachmentCostModsOf(202)?.deducts === true
  }
  for (const defId of deck.cards) {
    if (costModsOf(defId)?.deducts === true) return true
  }
  return false
}

/**
 * 费用断言 × 同类型全变体：任一变体费用一致即通过（返回 null）；全部不一致返回
 * issue 文案——单变体保留逐项 diff，多变体列出各变体费用（skill defId 定位）。
 */
function costMismatchMessage(
  costAssertion: string,
  parsed: AnchorCostProfile,
  variants: readonly CardFaceDef[],
  skillType: string,
): string | null {
  const scored = variants.map((v) => {
    const profile = profileOfCosts(v.costs)
    return { v, profile, diffs: compareCostProfiles(parsed, profile) }
  })
  if (scored.some((s) => s.diffs.length === 0)) return null
  if (scored.length === 1) {
    return `costAssertion "${costAssertion}" does not match the card-face cost "${scored[0].profile.text}": ${scored[0].diffs.join("; ")}`
  }
  const listed = scored.map((s) => `${s.profile.text} (skill ${s.v.defId})`).join(" / ")
  return `costAssertion "${costAssertion}" does not match any card-face cost of this ${skillType} skill (card-face costs: ${listed})`
}

/**
 * d1 归类细化判据：该 cost 断言 issue 是否应记 `cost-mismatch-reducible`。
 * 合取「断言恰为某个卡面变体的 −1 枚骰」与「减费来源存在」；只细化机械归类，
 * path/message 与阻断行为（issue 照旧进重试与首轮合规账）一律不变。
 */
function isReducibleCostMismatch(
  parsed: AnchorCostProfile,
  variants: readonly CardFaceDef[],
  deck: AnchorCheckDeck,
  table: CardFaceTable,
  characterDefId: number | null,
): boolean {
  if (!variants.some((v) => isOneDiceDeduction(parsed, profileOfCosts(v.costs)))) return false
  return hasCostDeductionSource(deck, table, variants, characterDefId)
}

/**
 * 伤害断言超过全部字面量变体的 base damage + 2 时的 issue 文案（单变体保留旧措辞）。
 *
 * P1-5（2026-09-19）：判据的真值 = **Σ 同一次技能结算内的全部字面量伤害段**
 * （`CardFaceTable.baseDamageSumOf`；`.endPhaseDamage(...)` 段不计），阈值 = Σ段 + 2。
 * 旧口径取 `damage[0]`（单段）⇒ 提纳里 17023（`.damage(Piercing,1)` + `.damage(Dendro,4)`）
 * 的正确总伤被误报。文案在既有措辞上追加 Σ 口径说明（前缀逐字保留，聚合侧措辞匹配不变）。
 */
function damageMismatchMessage(
  damage: number,
  literal: ReadonlyArray<{ v: CardFaceDef; base: number }>,
  skillType: string,
): string {
  const tail = "— if it relies on a specific reaction/equipment bonus, state that in reactionPrereq; otherwise double-check the damage number (heuristic)"
  const scope = "base damage = the sum of every literal damage segment of one skill use, and reactions/bonuses settle per damage instance"
  if (literal.length === 1) {
    return `damage=${damage} exceeds the skill's base damage ${literal[0].base} + 2 (reaction/buff allowance; ${scope}) ${tail}`
  }
  const listed = literal.map((x) => `${x.base} (skill ${x.v.defId})`).join(" / ")
  return `damage=${damage} exceeds the base damage + 2 of every literal variant of this ${skillType} skill (card-face bases: ${listed}) ${tail}`
}

/** prereq 形状错误的机械归类（P3；文案 → category 的显式映射，避免全落 other） */
function prereqErrorCategory(message: string): AnchorIssueCategory {
  if (message.includes("is not a known reaction")) return "reaction-unknown"
  if (message.includes("non-negative number") || message.includes("not a numeric defId")) return "invalid-number"
  return "invalid-type"
}

// ── 第二波（P1/P2/P8）：伤害分量 / 分支区间 / 生成物来源 ────────────────────

/** `damageBreakdown.sources[].source` 受控域（equipment = 牌组卡；field/summon = 技能生成物） */
const BREAKDOWN_SOURCE_KINDS = new Set(["equipment", "card", "field", "status", "summon"])

/** 该定义的**非 endPhase** 字面量伤害段（实例口径与 `threat.ts` 的 instancesOf 同源） */
function damageSegmentsOf(def: CardFaceDef): CardFaceDamage[] {
  return def.damage.filter((s) => s.endPhase !== true)
}

/**
 * 定义的「Σ段 × 实例数」真值（P1/P2 的匹配依据）：无字面量段 ⇒ null。
 * `sum` 优先取卡面事实表的 `baseDamageSumOf`（与 fields-lint 同一真值源），
 * 表为局部子集（测试桩）时回落自算。
 */
function literalShapeOf(table: CardFaceTable, def: CardFaceDef): { sum: number; instances: number } | null {
  const segments = damageSegmentsOf(def)
  if (segments.length === 0) return null
  const sum = table.baseDamageSumOf?.(def.defId) ?? segments.reduce((s, d) => s + d.value, 0)
  return { sum, instances: segments.length }
}

/**
 * **技能生成物**的 defId → 生成者 defId 集合（P1 的 `field`/`summon` 来源域，缺口②）。
 * 生成者 = 己方角色的任一技能（`createsStatusIds`）或己方牌组的任一张卡。
 * 这正是「重华叠霜领域」一类**不在牌组里**的合法前提的表达通道：
 * `extraConditions` 与 `damageBreakdown.sources` 都按同一张表核对归属。
 */
function generatedSourcesOf(deck: AnchorCheckDeck, table: CardFaceTable): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>()
  const add = (owner: number, ids: readonly number[] | undefined): void => {
    for (const id of ids ?? []) {
      const set = out.get(id) ?? new Set<number>()
      set.add(owner)
      out.set(id, set)
    }
  }
  for (const charDefId of deck.characters) {
    for (const skill of table.skillsOf(charDefId)) add(skill.defId, skill.createsStatusIds)
  }
  for (const cardDefId of deck.cards) add(cardDefId, table.get(cardDefId)?.createsStatusIds)
  return out
}

/** defId 在生成域内的可读标注（诊断文案用） */
function generatedByList(ids: ReadonlySet<number>, table: CardFaceTable): string {
  return [...ids].sort((a, b) => a - b).map((id) => `${id}${table.nameOf?.(id) !== undefined ? `(${table.nameOf?.(id)})` : ""}`).join(", ")
}

/**
 * 牌组可解释的**每实例增伤上界**（缺口①的「牌组 `bonusDamages` 上界」）：
 * 牌组卡 ∪ 技能生成物（按 defId 去重）各自 `max(bonusDamages)` 之和。
 * 用途 = `damage` 连「同时装备全部源」这一宽松合成都解释不了时判 issue
 * （`damage=99 + 任意声明` 的收口）。宁宽勿误判：实际同一角色不可能叠加全部源。
 */
function deckBonusUpperBoundOf(deck: AnchorCheckDeck, table: CardFaceTable): number {
  const ids = new Set<number>(deck.cards)
  for (const id of generatedSourcesOf(deck, table).keys()) ids.add(id)
  let total = 0
  for (const id of ids) {
    const bonuses = table.get(id)?.bonusDamages
    if (bonuses !== undefined && bonuses.length > 0) total += Math.max(...bonuses)
  }
  return total
}

interface BreakdownCandidate {
  def: CardFaceDef
  sum: number
  instances: number
}

interface BreakdownAssessment {
  info: AnchorDamageBreakdownInfo
  issues: AnchorCheckIssue[]
  warnings: AnchorCheckIssue[]
  notes: string[]
  /** 声明式每实例加成（反应 + 分量）；任一分量无法判定 = null */
  perInstance: number | null
  /** 可达区间（含 `instances` 乘算，按各源集合 min/max）；无法推 = null */
  achievable: { min: number; max: number } | null
  /** 匹配到的候选变体（null = base/instances 与任何候选不符） */
  matched: BreakdownCandidate | null
  /** 声明式算术总量 = base + instances × perInstance */
  total: number | null
}

const EMPTY_BREAKDOWN: AnchorDamageBreakdownInfo = {
  base: null, instances: null, reaction: null, sources: [], range: null, total: null,
}

/**
 * `damageBreakdown` 的形状解析 + 逐分量核对（P1/P8）。
 *
 * 判据（全部机械、零网络）：`base`/`instances` 必须匹配**某一个**候选变体；
 * `sources[].defId` 必须在「牌组卡 ∪ 技能生成物」域内且其字面量 `bonusDamages`
 * **包含** `bonusPerInstance`；反应分量复用 P3 的 `parsePrereqShape` + `buildPrereqInfo`
 * （缺省时继承条目级 `reactionPrereq`，同一对象、同一张反应表）。
 * 任一分量非法 ⇒ `perInstance`/`total`/`achievable` 记 null（调用方不再叠加算术 issue，
 * 避免同一事实双报）。
 */
function assessDamageBreakdown(args: {
  raw: unknown
  candidates: readonly BreakdownCandidate[]
  fallbackReaction: ParsedPrereqShape | null
  deck: AnchorCheckDeck
  table: CardFaceTable
  deckAuras: ReadonlySet<string>
  skillElements: readonly string[]
}): BreakdownAssessment {
  const { raw, candidates, fallbackReaction, deck, table, deckAuras, skillElements } = args
  const issues: AnchorCheckIssue[] = []
  const warnings: AnchorCheckIssue[] = []
  const notes: string[] = []
  const fail = (): BreakdownAssessment => ({
    info: EMPTY_BREAKDOWN, issues, warnings, notes, perInstance: null, achievable: null, matched: null, total: null,
  })
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    issues.push({
      path: "damageBreakdown",
      message: `damageBreakdown must be an object {base, instances, reaction?, sources?} (got ${Array.isArray(raw) ? "array" : typeof raw}) — it decomposes the asserted damage into card-face-checkable components`,
      category: "invalid-type",
    })
    return fail()
  }
  const obj = raw as Record<string, unknown>
  const base = strictNumberOf(obj.base)
  const instances = strictNumberOf(obj.instances)
  let shapeOk = true
  if (base === null || !Number.isInteger(base) || base < 0) {
    shapeOk = false
    issues.push({
      path: "damageBreakdown.base",
      message: `damageBreakdown.base must be a non-negative integer (the sum of this skill's own literal damage segments; got ${JSON.stringify(obj.base)})`,
      category: "invalid-number",
    })
  }
  if (instances === null || !Number.isInteger(instances) || instances <= 0) {
    shapeOk = false
    issues.push({
      path: "damageBreakdown.instances",
      message: `damageBreakdown.instances must be a positive integer (the number of this skill's own literal damage instances; got ${JSON.stringify(obj.instances)})`,
      category: "invalid-number",
    })
  }
  // ── 候选变体匹配（Σ 段 × 实例数）──
  let matched: BreakdownCandidate | null = null
  if (shapeOk && base !== null && instances !== null) {
    matched = candidates.find((c) => c.sum === base && c.instances === instances) ?? null
    if (matched === null && candidates.length > 0) {
      const listed = candidates.map((c) => `${c.sum}×${c.instances} (skill ${c.def.defId})`).join(" / ")
      issues.push({
        path: "damageBreakdown.base",
        message: `damageBreakdown base=${base} instances=${instances} matches none of the candidate variants of this skill (card-face base×instances: ${listed}) — copy the skill's own literal segments, prepared follow-ups belong in preparedFollowUp`,
        category: "breakdown-mismatch",
      })
    }
  }
  // ── 反应分量：复用 P3 的受控对象（缺省继承条目级 prereq）──
  let reactionParsed: ParsedPrereqShape | null = null
  // 显式 `null` 视为「未填」（旁档回喂时归一化读数会带 `reaction: null` 键）
  if (obj.reaction !== undefined && obj.reaction !== null) {
    reactionParsed = parsePrereqShape(obj.reaction)
    if (reactionParsed === null) {
      issues.push({
        path: "damageBreakdown.reaction",
        message: "damageBreakdown.reaction is empty — give the controlled form {reaction, auraOnTarget?, bonusPerInstance?, extraConditions?} or drop the key",
        category: "invalid-type",
      })
    } else if (reactionParsed.error !== null) {
      issues.push({ path: "damageBreakdown.reaction", message: reactionParsed.error, category: prereqErrorCategory(reactionParsed.error) })
    }
  } else if (fallbackReaction !== null) {
    reactionParsed = fallbackReaction
    notes.push("damageBreakdown.reaction inherited from the entry-level reactionPrereq")
  }
  // 无反应声明 = 合法的「纯装备/领域」分解（反应加成按 0 计），只有**解析出错**才算不可判
  const reactionOk = reactionParsed === null || reactionParsed.error === null
  const reactionInfo = reactionParsed !== null && reactionParsed.error === null
    ? buildPrereqInfo(reactionParsed, skillElements, deckAuras)
    : null
  if (reactionInfo !== null && reactionInfo.note !== "") notes.push(`damageBreakdown.reaction: ${reactionInfo.note}`)
  // 显式给出的反应分量单独走 P3 的两档加成判据（继承形态由条目级块报，避免双报）
  if (reactionInfo !== null && obj.reaction !== undefined
    && reactionInfo.bonusPerInstance !== null && reactionInfo.expectedBonus !== null
    && reactionInfo.bonusPerInstance !== reactionInfo.expectedBonus) {
    const upper = reactionInfo.bonusUpperBound ?? reactionInfo.expectedBonus
    const label = reactionInfo.reaction ?? reactionParsed?.family ?? "declared"
    if (reactionInfo.bonusPerInstance > upper) {
      issues.push({
        path: "damageBreakdown.reaction",
        message: `damageBreakdown.reaction.bonusPerInstance=${reactionInfo.bonusPerInstance} is not achievable for ${label}: its own main-target bonus never exceeds +${upper}`,
        category: "reaction-bonus-mismatch",
      })
    } else {
      warnings.push({
        path: "damageBreakdown.reaction",
        message: `damageBreakdown.reaction.bonusPerInstance=${reactionInfo.bonusPerInstance} differs from the +${reactionInfo.expectedBonus} derived for this skill's own damage element (${label} main-target bonus +0…+${upper}) — reachable only through an element-conversion effect, which the declared field/summon source should name`,
        category: "reaction-bonus-unverified",
      })
    }
  }
  // ── 分量来源（equipment = 牌组卡；field/summon = 技能生成物）──
  const generated = generatedSourcesOf(deck, table)
  const sources: AnchorDamageSourceBreakdown[] = []
  let sourcesOk = true
  const sourcesRaw = obj.sources
  if (sourcesRaw !== undefined) {
    if (!Array.isArray(sourcesRaw)) {
      sourcesOk = false
      issues.push({
        path: "damageBreakdown.sources",
        message: "damageBreakdown.sources must be an array of {source, defId, bonusPerInstance, generatedBy?}",
        category: "invalid-type",
      })
    } else {
      sourcesRaw.forEach((item, j) => {
        const path = `damageBreakdown.sources[${j}]`
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          sourcesOk = false
          issues.push({ path, message: `${path} is not an object`, category: "invalid-type" })
          return
        }
        const o = item as Record<string, unknown>
        const kind = strOf(o.source)
        const defId = strictNumberOf(o.defId)
        const bonus = strictNumberOf(o.bonusPerInstance)
        const generatedBy = o.generatedBy === undefined ? null : strictNumberOf(o.generatedBy)
        if (kind === null || !BREAKDOWN_SOURCE_KINDS.has(kind)) {
          sourcesOk = false
          issues.push({
            path,
            message: `${path}.source must be one of equipment | card | field | status | summon (equipment/card = a deck card; field/status/summon = a skill-generated entity; got ${JSON.stringify(o.source)})`,
            category: "invalid-type",
          })
          return
        }
        if (defId === null || !Number.isInteger(defId)) {
          sourcesOk = false
          issues.push({ path, message: `${path}.defId must be an integer defId (got ${JSON.stringify(o.defId)})`, category: "invalid-number" })
          return
        }
        if (bonus === null || !Number.isInteger(bonus) || bonus < 0) {
          sourcesOk = false
          issues.push({
            path,
            message: `${path}.bonusPerInstance must be a non-negative integer (the per-instance bonus this source adds; got ${JSON.stringify(o.bonusPerInstance)})`,
            category: "invalid-number",
          })
          return
        }
        const asCard = kind === "equipment" || kind === "card"
        const face = table.get(defId)
        if (asCard && !deck.cards.includes(defId)) {
          sourcesOk = false
          issues.push({
            path,
            message: `${path}.defId ${defId} is neither a deck card nor generated by this deck (deck cards: ${idList(deck.cards)}) — a "${kind}" source must be a card of your own deck`,
            category: "breakdown-source-unknown",
          })
          return
        }
        if (!asCard) {
          const generators = generated.get(defId)
          if (generators === undefined) {
            sourcesOk = false
            issues.push({
              path,
              message: `${path}.defId ${defId} is neither a deck card nor generated by this deck — a "${kind}" source must be a status/combat status/summon created by one of your characters' skills or by one of your deck cards (the reference table only knows deck cards)`,
              category: "breakdown-source-unknown",
            })
            return
          }
          if (generatedBy !== null && !generators.has(generatedBy)) {
            sourcesOk = false
            issues.push({
              path,
              message: `${path}.generatedBy ${generatedBy} does not generate ${defId} in this deck (generators: ${generatedByList(generators, table)})`,
              category: "breakdown-source-unknown",
            })
            return
          }
          if (face !== undefined && (kind === "summon") !== (face.kind === "summon")) {
            sourcesOk = false
            issues.push({
              path,
              message: `${path}.defId ${defId} is a "${face.kind}" in the card-face table but the source kind is "${kind}" — use ${face.kind === "summon" ? "\"summon\"" : "\"field\""} for it`,
              category: "breakdown-source-unknown",
            })
            return
          }
        }
        if (face === undefined) {
          sourcesOk = false
          issues.push({ path, message: `${path}.defId ${defId} is not in the card-face table`, category: "breakdown-source-unknown" })
          return
        }
        const bonuses = face.bonusDamages
        if (bonuses === undefined || bonuses.length === 0 || !bonuses.includes(bonus)) {
          sourcesOk = false
          issues.push({
            path,
            message: `${path}.bonusPerInstance=${bonus} is not in the literal bonusDamages of ${defId} (card-face literal set: ${bonuses === undefined || bonuses.length === 0 ? "none — this source records no literal damage bonus" : `[${bonuses.join(", ")}]`}) — declare one of the printed per-instance values`,
            category: "breakdown-source-bonus-mismatch",
          })
          return
        }
        sources.push({ source: kind, defId, bonusPerInstance: bonus, ...(generatedBy !== null ? { generatedBy } : {}) })
      })
    }
  }
  // ── 汇总：声明式每实例加成 / 总量 / 可达区间 ──
  const reactionDeclared = reactionInfo !== null ? (reactionInfo.bonusPerInstance ?? reactionInfo.expectedBonus) : 0
  const perInstance = matched !== null && sourcesOk && reactionOk
    ? (reactionDeclared ?? 0) + sources.reduce((s, x) => s + x.bonusPerInstance, 0)
    : null
  const total = matched !== null && perInstance !== null ? matched.sum + matched.instances * perInstance : null
  let achievable: { min: number; max: number } | null = null
  if (matched !== null && sourcesOk && reactionOk) {
    const reactionLo = reactionInfo?.expectedBonus ?? reactionDeclared ?? 0
    const reactionHi = reactionInfo?.bonusUpperBound ?? reactionInfo?.expectedBonus ?? reactionDeclared ?? 0
    let lo = reactionLo
    let hi = reactionHi
    for (const s of sources) {
      const bonuses = table.get(s.defId)?.bonusDamages ?? [s.bonusPerInstance]
      lo += Math.min(...bonuses)
      hi += Math.max(...bonuses)
    }
    achievable = { min: matched.sum + matched.instances * lo, max: matched.sum + matched.instances * hi }
  }
  return {
    info: { base, instances, reaction: reactionInfo, sources, range: achievable, total },
    issues, warnings, notes,
    perInstance,
    achievable,
    matched,
    total,
  }
}

function killMathEntry(
  raw: unknown,
  index: number,
  deck: AnchorCheckDeck,
  charSet: ReadonlySet<number>,
  table: CardFaceTable,
  deckAuras: ReadonlySet<string>,
): {
  entry: AnchorKillMathAssertion
  issues: AnchorCheckIssue[]
  warnings: AnchorCheckIssue[]
  unchecked: string[]
} {
  const e = (raw ?? {}) as Record<string, unknown>
  const characterDefId = numberOf(e.characterDefId)
  const damageRaw = e.damage
  // P6：damage 只接受 JSON number（数字串不再静默转数）
  const damage = strictNumberOf(damageRaw)
  const skillType = strOf(e.skillType)?.toLowerCase() ?? null
  /** 非空别名：issue 文案里用（变体命中路径下 skillType 必非空，TS 无法跨分支收窄） */
  const skillTypeLabel = skillType ?? "unknown"
  const costAssertion = strOf(e.costAssertion)
  const sourceName = strOf(e.source)
  const prereqShape = parsePrereqShape(e.reactionPrereq)
  /** 兼容旧形态：字符串原样、对象形态落 JSON 摘要（reflect 段直接渲染该字段） */
  const reactionPrereq = prereqShape !== null ? prereqShape.raw : null
  // P5 / P9：新增可选字段一律走严格数值通道（数字串 = 形状错误）。
  // **显式 `null` 视为「未填」**——旁档回喂（旧旁档/归一化断言再校核）会带 `null` 键，
  // 从 JSON 往返回来后不能把「不存在」读成「类型错误」。
  const skillDefIdRaw = e.skillDefId
  const killsHpRaw = e.killsHp
  const skillDefIdGiven = skillDefIdRaw !== undefined && skillDefIdRaw !== null
  const killsHpGiven = killsHpRaw !== undefined && killsHpRaw !== null
  const skillDefId = skillDefIdGiven ? strictNumberOf(skillDefIdRaw) : null
  const killsHp = killsHpGiven ? strictNumberOf(killsHpRaw) : null
  const rel: AnchorCheckIssue[] = []
  const relWarnings: AnchorCheckIssue[] = []
  const relUnchecked: string[] = []
  const relNotes: string[] = []

  if (characterDefId === null || !Number.isInteger(characterDefId)) {
    rel.push({ path: "characterDefId", message: "characterDefId is missing or not a number" })
  } else if (!charSet.has(characterDefId)) {
    rel.push({
      path: "characterDefId",
      message: `character ${characterDefId} is not in the deck's characters (deck characters: ${idList(deck.characters)}) — the anchor premise references a character the deck does not have`,
    })
  }

  // ── 技能定位：`skillDefId` 精确优先（P5），否则按 `skillType` 取同类型全变体 ──
  // 同类型可能有多个变体（如纳西妲两个元素战技 17032 3草 / 17033 5草）
  let variants: CardFaceDef[] = []
  if (skillDefIdGiven && skillDefId === null) {
    rel.push({
      path: "skillDefId",
      message: `skillDefId must be a JSON number — the digits alone, with no quotes and no "#" (the deck detail prints the id as "#11043"; write 11043; got ${JSON.stringify(skillDefIdRaw)})`,
      category: "invalid-number",
    })
  }
  const charResolved = characterDefId !== null && charSet.has(characterDefId)
  if (skillDefId !== null) {
    if (!charResolved) {
      relUnchecked.push(`skillDefId ${skillDefId} given but characterDefId unresolved; skill cost/damage unchecked`)
    } else {
      const skills = table.skillsOf(characterDefId)
      const exact = skills.find((d) => d.defId === skillDefId)
      if (exact === undefined) {
        rel.push({
          path: "skillDefId",
          message: `skillDefId ${skillDefId} is not a skill of character ${characterDefId} (its skills: ${idList(skills.map((d) => d.defId))})`,
          category: "skill-def-id-mismatch",
        })
      } else {
        variants = [exact]
        if (skillType !== null && SKILL_TYPES.has(skillType) && (SOURCE_SKILL_TYPE[skillType] ?? skillType) !== exact.skillType) {
          rel.push({
            path: "skillDefId",
            message: `skillDefId ${skillDefId} is a ${String(exact.skillType)} skill, which contradicts the declared skillType "${skillType}"`,
            category: "skill-def-id-mismatch",
          })
        }
      }
    }
  } else if (skillType === null) {
    relUnchecked.push("no skillType provided (normal_attack|elemental_skill|burst); skill cost and base damage unchecked")
  } else if (!SKILL_TYPES.has(skillType)) {
    rel.push({ path: "skillType", message: `skillType "${skillType}" is invalid (allowed: normal_attack|elemental_skill|burst)` })
  } else if (charResolved) {
    const mapped = SOURCE_SKILL_TYPE[skillType] ?? skillType
    const sameType = table.skillsOf(characterDefId).filter((d) => d.skillType === mapped)
    // P2（断点）：`prepared === true` 的变体是被准备状态**自动结算的另一个 defId**
    // （重华叠霜→涟锋旋刃一类），不该进入源技能的余量窗口。旧口径把它们并进同一桶
    // ⇒ 早柚元素战技的余量被 15074（Σ=2、dynamic）稀释、任意 damage 都能落 dynamic 降级。
    // 只对「按 skillType 展开」生效；`skillDefId` 精确指名不受影响（模型可以点名后续技能）。
    const notPrepared = sameType.filter((d) => d.prepared !== true)
    variants = notPrepared.length > 0 ? notPrepared : sameType
    if (variants.length === 0) {
      relUnchecked.push(`character ${characterDefId}'s ${skillType} skill cannot be resolved in the card-face table; cost/damage unchecked`)
    }
  }

  let costChecked = false
  let damageChecked = false
  let costLeg: AnchorAssertionLeg = "absent"
  let damageLeg: AnchorAssertionLeg = "absent"

  if (costAssertion !== null) {
    costLeg = "unchecked"
    const parsed = parseCostAssertion(costAssertion)
    if (parsed === null) {
      costLeg = "issue"
      rel.push({
        path: "costAssertion",
        message: `costAssertion "${costAssertion}" cannot be parsed — copy the deck-detail cost verbatim (number + element, e.g. "3electro" / "2void+1energy", terms joined with +)`,
      })
    } else if (variants.length === 0) {
      relUnchecked.push(`skill not resolved; costAssertion "${costAssertion}" unchecked`)
    } else {
      const mismatch = costMismatchMessage(costAssertion, parsed, variants, skillTypeLabel)
      if (mismatch !== null) {
        costLeg = "issue"
        // d1：文案/路径不动，仅在「卡面费 −1 且有减费证据」时补显式归类（informational）
        const reducible = isReducibleCostMismatch(parsed, variants, deck, table, characterDefId)
        rel.push({
          path: "costAssertion",
          message: mismatch,
          ...(reducible ? { category: "cost-mismatch-reducible" as const } : {}),
        })
      } else {
        costChecked = true
        costLeg = "ok"
      }
    }
  } else if (variants.length > 0) {
    costLeg = "unchecked"
    relUnchecked.push("no costAssertion provided; skill cost unchecked")
  }

  // ── P3 读数**前置**（第二波）：伤害腿的可解释性判据要用反应加成读数。只提前算、
  //    不提前报——issue/warning 仍在下方原位报出，既有 issue 顺序逐字节不变。──
  const prereqInfoForDamage = prereqShape !== null && prereqShape.error === null
    ? buildPrereqInfo(prereqShape, damageElementsOf(variants), deckAuras)
    : undefined

  // ── P1/P8/P2 可选声明块（旧锚点不带这些键 ⇒ 全部为 null/缺省，走旧路径）──
  const breakdownRaw = e.damageBreakdown
  const rangeRaw = e.damageRange
  const scopeRaw = strOf(e.damageScope)
  const followUpRaw = e.preparedFollowUp
  const candidates: BreakdownCandidate[] = variants
    .map((v) => ({ v, shape: literalShapeOf(table, v) }))
    .filter((x): x is { v: CardFaceDef; shape: { sum: number; instances: number } } => x.shape !== null)
    .map((x) => ({ def: x.v, sum: x.shape.sum, instances: x.shape.instances }))
  const breakdown = breakdownRaw === undefined
    ? null
    : assessDamageBreakdown({
      raw: breakdownRaw,
      candidates,
      fallbackReaction: prereqShape,
      deck,
      table,
      deckAuras,
      skillElements: damageElementsOf(variants),
    })
  if (breakdown !== null) {
    rel.push(...breakdown.issues)
    relWarnings.push(...breakdown.warnings)
    relNotes.push(...breakdown.notes)
  }
  let rangeInfo: { min: number; max: number } | null = null
  if (rangeRaw !== undefined) {
    const r = (typeof rangeRaw === "object" && rangeRaw !== null && !Array.isArray(rangeRaw) ? rangeRaw : {}) as Record<string, unknown>
    const rangeMin = strictNumberOf(r.min)
    const rangeMax = strictNumberOf(r.max)
    if (rangeMin === null || rangeMax === null || !Number.isInteger(rangeMin) || !Number.isInteger(rangeMax) || rangeMin < 0) {
      rel.push({
        path: "damageRange",
        message: `damageRange must be {min, max} with non-negative integers (got ${JSON.stringify(rangeRaw)}) — min = the unconditional total, max = the total with every conditional bonus`,
        category: "invalid-number",
      })
    } else if (rangeMin > rangeMax) {
      rel.push({
        path: "damageRange",
        message: `damageRange.min=${rangeMin} exceeds damageRange.max=${rangeMax}`,
        category: "breakdown-mismatch",
      })
    } else {
      rangeInfo = { min: rangeMin, max: rangeMax }
    }
  }
  let scope: "thisAction" | "includesPreparedFollowUp" = "thisAction"
  if (scopeRaw !== null) {
    if (scopeRaw === "thisAction" || scopeRaw === "includesPreparedFollowUp") scope = scopeRaw
    else {
      rel.push({
        path: "damageScope",
        message: `damageScope must be "thisAction" or "includesPreparedFollowUp" (got ${JSON.stringify(scopeRaw)})`,
        category: "invalid-type",
      })
    }
  }
  let followUp: { skillDefId: number; damage: number | null } | null = null
  if (followUpRaw !== undefined) {
    const f = (typeof followUpRaw === "object" && followUpRaw !== null && !Array.isArray(followUpRaw) ? followUpRaw : {}) as Record<string, unknown>
    const followId = strictNumberOf(f.skillDefId)
    const followDamage = f.damage === undefined ? null : strictNumberOf(f.damage)
    if (followId === null || !Number.isInteger(followId)) {
      rel.push({
        path: "preparedFollowUp.skillDefId",
        message: `preparedFollowUp.skillDefId must be an integer skill defId (got ${JSON.stringify(f.skillDefId)})`,
        category: "invalid-number",
      })
    } else if (f.damage !== undefined && (followDamage === null || followDamage < 0)) {
      rel.push({
        path: "preparedFollowUp.damage",
        message: `preparedFollowUp.damage must be a non-negative number (got ${JSON.stringify(f.damage)})`,
        category: "invalid-number",
      })
    } else {
      followUp = { skillDefId: followId, damage: followDamage }
    }
  }
  if (followUp !== null) {
    const prepared = new Set<number>()
    for (const v of variants) for (const id of table.preparedSkillIdsOf?.(v.defId) ?? []) prepared.add(id)
    if (table.preparedSkillIdsOf === undefined) {
      relUnchecked.push("preparedFollowUp unchecked (the card-face table has no prepared-skill index)")
    } else if (!prepared.has(followUp.skillDefId)) {
      rel.push({
        path: "preparedFollowUp.skillDefId",
        message: `preparedFollowUp.skillDefId ${followUp.skillDefId} is not prepared by this entry's skill${variants.length > 1 ? "s" : ""} (prepared follow-ups: ${prepared.size > 0 ? [...prepared].sort((a, b) => a - b).join(", ") : "none"}) — name the follow-up skill of the resolved variant, or drop the key`,
        category: "prepared-follow-up-mismatch",
      })
    }
  }
  if (scope === "includesPreparedFollowUp" && followUp === null) {
    rel.push({
      path: "damageScope",
      message: 'damageScope "includesPreparedFollowUp" requires preparedFollowUp {skillDefId, damage} — declare the follow-up the total spans, or use "thisAction"',
      category: "prepared-follow-up-mismatch",
    })
  }

  // ── 伤害腿（P1-5 的 Σ+2 判据 + A 组的数值域/受控 prereq/判据快照 + 第二波的
  //    damageBreakdown 声明式算术）──
  let baseSums: Array<number | null> = []
  let threshold: number | null = null
  let basisVerdict: AnchorKillMathBasisVerdict = "unresolved"
  if (damageRaw === undefined || damageRaw === null) {
    damageLeg = "issue"
    rel.push({ path: "damage", message: "damage is missing or not a number", category: "missing-number" })
  } else if (damage === null) {
    // P6：数字串 / NaN / Infinity 一律形状错误（不再静默转数）
    damageLeg = "issue"
    rel.push({
      path: "damage",
      message: `damage must be a JSON number (got ${typeof damageRaw === "string" ? `the string ${JSON.stringify(damageRaw)}` : JSON.stringify(damageRaw)}); numeric strings are not accepted`,
      category: "invalid-number",
    })
  } else if (damage < 0) {
    // P6：负值恒为形状错误（「斩杀线」断言不可能为负）
    damageLeg = "issue"
    rel.push({
      path: "damage",
      message: `damage must be a positive number (got ${damage})`,
      category: "invalid-number",
    })
  } else if (variants.length === 0) {
    if (skillType !== null || skillDefId !== null) relUnchecked.push(`skill not resolved; damage=${damage} unchecked`)
    damageLeg = "unchecked"
  } else if (breakdown !== null) {
    // ── P1/P8 声明式路径：有 `damageBreakdown` 就以分量算术为准（不再走 Σ+2 余量）──
    //    分量问题已由 assessDamageBreakdown 报出 ⇒ 同一事实不叠旧口径文案。
    const followUpTotal = scope === "includesPreparedFollowUp" && followUp !== null && followUp.damage !== null
      ? followUp.damage
      : 0
    baseSums = candidates.map((c) => c.sum)
    threshold = breakdown.total
    if (breakdown.issues.length > 0 || breakdown.total === null || breakdown.matched === null) {
      damageLeg = "issue"
      basisVerdict = "breakdown-invalid"
    } else {
      const expected = breakdown.total + followUpTotal
      if (damage !== expected) {
        damageLeg = "issue"
        basisVerdict = "breakdown-invalid"
        const reactionUsed = breakdown.info.reaction !== null
          ? (breakdown.info.reaction.bonusPerInstance ?? breakdown.info.reaction.expectedBonus ?? 0)
          : 0
        const parts = breakdown.info.sources.map((s) => `${s.bonusPerInstance} (${s.source} ${s.defId})`).join(" + ")
        const perInstanceText = `reaction ${reactionUsed}${parts !== "" ? ` + ${parts}` : ""}`
        const followText = followUpTotal > 0 ? ` + preparedFollowUp ${followUpTotal} = ${expected}` : ""
        rel.push({
          path: "damage",
          message: `damage=${damage} does not match damageBreakdown: base ${breakdown.info.base} + instances ${breakdown.info.instances} × (${perInstanceText}) = ${breakdown.total}${followText}${followUpTotal > 0 ? "" : ` (expected ${expected})`}`,
          category: "breakdown-mismatch",
        })
      } else {
        damageChecked = true
        damageLeg = "ok"
        basisVerdict = "breakdown"
      }
    }
  } else {
    // P1-5：真值 = Σ 字面量伤害段（不含 endPhase；优先 Σ 面、旧表桩回落单段 baseDamageOf）
    const literalSumOf = (v: CardFaceDef): number | undefined =>
      table.baseDamageSumOf?.(v.defId) ?? table.baseDamageOf(v.defId)?.value
    const evaluated = variants.map((v) => ({ v, base: literalSumOf(v) }))
    const literal = evaluated.filter((x): x is { v: CardFaceDef; base: number } => x.base !== undefined)
    baseSums = evaluated.map((x) => (x.base === undefined ? null : x.base))
    threshold = literal.length > 0 ? Math.max(...literal.map((x) => x.base)) + 2 : null
    const dealsDamage = literal.length > 0 || evaluated.some((x) => x.v.dynamic)
    // ⑫ 可解释性边界（第二波）：解释量 = base + instances × (反应加成 + 声明分量)；
    //    上界再加**牌组可解释上界**（牌组卡 ∪ 技能生成物的 bonusDamages 上界之和）。
    const shapeByName = new Map<number, { sum: number; instances: number }>()
    for (const x of literal) {
      const s = literalShapeOf(table, x.v)
      if (s !== null) shapeByName.set(x.v.defId, s)
    }
    const baseMax = literal.length > 0 ? Math.max(...literal.map((x) => x.base)) : null
    const instancesMax = shapeByName.size > 0 ? Math.max(...[...shapeByName.values()].map((s) => s.instances)) : null
    const reactionExplained = prereqInfoForDamage?.bonusPerInstance ?? prereqInfoForDamage?.expectedBonus ?? 0
    const reactionUpper = prereqInfoForDamage?.bonusUpperBound ?? prereqInfoForDamage?.expectedBonus ?? reactionExplained
    const prereqEquipBonus = prereqShape !== null && prereqShape.controlled
      && prereqShape.reaction === null && prereqShape.family === null
      && prereqShape.extraConditions.length > 0
      ? (prereqShape.declaredBonus ?? 0)
      : 0
    const explained = baseMax !== null && instancesMax !== null
      ? baseMax + instancesMax * (reactionExplained + prereqEquipBonus)
      : null
    const explainUpper = baseMax !== null && instancesMax !== null
      ? baseMax + instancesMax * (reactionUpper + deckBonusUpperBoundOf(deck, table))
      : null
    if (damage === 0 && dealsDamage) {
      // P6：0 只在「该技能确有伤害成分」时是错的；无字面量段且非 dynamic 的技能
      // （如宵宫元素战技 13052 焰硝庭火舞，`damage: []`）写 0 是事实，放行。
      damageLeg = "issue"
      basisVerdict = "over-allowance"
      rel.push({
        path: "damage",
        message: `damage must be a positive number for a skill that deals damage (this entry resolves to ${evaluated.map((x) => x.v.defId).join(" / ")}, which has a literal damage segment or a dynamic damage component)`,
        category: "invalid-number",
      })
    } else if (damage === 0) {
      // 无伤害技能：0 与卡面一致（「no direct damage · utility only」的显式版本）
      damageChecked = true
      damageLeg = "ok"
      basisVerdict = "no-literal"
    } else if (literal.some((x) => damage <= x.base + 2)) {
      damageChecked = true
      damageLeg = "ok"
      basisVerdict = "literal"
    } else {
      // 无字面量真值（dynamic / 无伤害条目）或带 prereq 的加成总伤 → 不拦截，降级 unchecked
      const dynamicVariant = evaluated.find((x) => x.v.dynamic)
      const noBaseVariant = evaluated.find((x) => x.base === undefined && !x.v.dynamic)
      if (prereqShape !== null && prereqShape.error === null && prereqShape.controlled) {
        // P3：**受控** prereq 才允许旁路（依赖特定反应/装备加成的总伤静态不可验证）。
        // ⑫（第二波）旁路改为**有上界**的旁路：超过牌组可解释上界（= 同时装备全部增伤源
        // 这一宽松合成）即 issue —— 「damage=99 + 任意声明」的收口点。
        if (explainUpper !== null && damage > explainUpper) {
          damageLeg = "issue"
          basisVerdict = "over-allowance"
          rel.push({
            path: "damage",
            message: `damage=${damage} exceeds every total this deck can explain (upper bound ${explainUpper} = base ${baseMax} + instances ${instancesMax} × (reaction ${reactionUpper} + this deck's literal per-instance bonuses)) even with a controlled reactionPrereq — declare the components with damageBreakdown {base, instances, reaction, sources[]} or fix the number`,
            category: "damage-over-allowance",
          })
        } else {
          damageLeg = "unchecked"
          basisVerdict = "prereq-bypass"
          // 文案逐字节沿用旧措辞（聚合侧按措辞匹配；受控与否由 legs.prereq / entry.prereq 区分）
          relUnchecked.push(`asserted with reactionPrereq (${reactionPrereq}); boosted total not statically verifiable`)
        }
      } else if (prereqShape !== null && prereqShape.error !== null) {
        // prereq 本身已报 issue：不再对同一处叠一条伤害 issue（避免同一事实双报）
        damageLeg = "unchecked"
        basisVerdict = "over-allowance"
        relUnchecked.push("damage over the allowance left unchecked because reactionPrereq is invalid (see the reactionPrereq issue)")
      } else if (dynamicVariant !== undefined) {
        damageLeg = "unchecked"
        basisVerdict = "dynamic"
        const lower = literalSumOf(dynamicVariant.v)
        relUnchecked.push(`skill ${dynamicVariant.v.defId} damage is dynamic (.do closure / conditional bonus), no literal ground truth${lower !== undefined ? ` beyond its literal segments (Σ=${lower})` : ""}; damage=${damage} unchecked`)
      } else if (noBaseVariant !== undefined) {
        damageLeg = "unchecked"
        basisVerdict = "no-literal"
        relUnchecked.push(`skill ${noBaseVariant.v.defId} has no literal base damage; damage=${damage} unchecked`)
      } else if (prereqShape !== null) {
        // P3：自由文本 prereq **不再旁路**（旧口径「声明即放行」的收窄点）
        damageLeg = "issue"
        basisVerdict = "over-allowance"
        rel.push({
          path: "damage",
          message: `${damageMismatchMessage(damage, literal, skillTypeLabel)} [reactionPrereq "${reactionPrereq}" is free text and no longer bypasses this check; rewrite it as the controlled form {reaction, auraOnTarget?, bonusPerInstance?, extraConditions?} to have the boosted total recorded as unchecked]`,
          category: "damage-over-allowance",
        })
      } else {
        damageLeg = "issue"
        basisVerdict = "over-allowance"
        rel.push({ path: "damage", message: damageMismatchMessage(damage, literal, skillTypeLabel), category: "damage-over-allowance" })
      }
    }
    // ⑫ 可解释性读数（**不阻断**）：`damage` 超过「声明所能解释的量」时给 warning。
    //    写 `damageBreakdown` 即可把分量变成可核项；旧锚点（无 breakdown）只多一条读数，
    //    `status` 与归档合法性不受影响（生成实测缺口①的「至少 warning 级」）。
    if (damage > 0 && explained !== null && damage > explained && damageLeg !== "issue") {
      relWarnings.push({
        path: "damage",
        message: `damage=${damage} exceeds the ${explained} explained by the declarations (base ${baseMax} + instances ${instancesMax} × (reaction ${reactionExplained}${prereqEquipBonus > 0 ? ` + declared prereq bonus ${prereqEquipBonus}` : ""})); declare the extra damage with damageBreakdown {base, instances, reaction?, sources[]} — equipment = a deck card, field/summon = a skill-generated entity — so the components become machine-checkable`,
        category: "damage-unexplained",
      })
    }
  }

  // ── P8：damageRange 一致性（双界 = 分量集合 min/max 推出的可达区间；damage 落在界内）──
  if (rangeInfo !== null) {
    if (damage !== null && (damage < rangeInfo.min || damage > rangeInfo.max)) {
      damageLeg = "issue"
      rel.push({
        path: "damage",
        message: `damage=${damage} is outside the declared damageRange [${rangeInfo.min}, ${rangeInfo.max}]`,
        category: "breakdown-mismatch",
      })
    }
    if (breakdown !== null && breakdown.achievable !== null) {
      const reachable = breakdown.achievable
      if (rangeInfo.min !== reachable.min || rangeInfo.max !== reachable.max) {
        rel.push({
          path: "damageRange",
          message: `damageRange [${rangeInfo.min}, ${rangeInfo.max}] does not equal the interval implied by the declared components [${reachable.min}, ${reachable.max}] (min = base + instances × the smallest reaction/source bonuses, max = the largest)`,
          category: "breakdown-mismatch",
        })
      }
    } else if (breakdown === null) {
      relWarnings.push({
        path: "damageRange",
        message: `damageRange [${rangeInfo.min}, ${rangeInfo.max}] cannot be derived without a damageBreakdown — declare base/instances/sources to have both bounds checked against the card-face literal sets`,
        category: "range-unverified",
      })
    }
  }

  // ── P2：preparedFollowUp.damage 的上界（只有声明了分量才算得出每实例加成）──
  if (followUp !== null && followUp.damage !== null) {
    const followDef = table.get(followUp.skillDefId)
    if (followDef === undefined) {
      rel.push({
        path: "preparedFollowUp.skillDefId",
        message: `preparedFollowUp.skillDefId ${followUp.skillDefId} is not in the card-face table`,
        category: "prepared-follow-up-mismatch",
      })
    } else {
      const followShape = literalShapeOf(table, followDef)
      if (followDef.dynamic) {
        relUnchecked.push(`preparedFollowUp.damage=${followUp.damage} unchecked (skill ${followUp.skillDefId} has a dynamic damage component)`)
      } else if (followShape !== null && breakdown !== null && breakdown.perInstance !== null) {
        const hi = followShape.sum + followShape.instances * breakdown.perInstance
        if (followUp.damage > hi) {
          rel.push({
            path: "preparedFollowUp.damage",
            message: `preparedFollowUp.damage=${followUp.damage} exceeds the follow-up skill's own ${followShape.sum} + instances ${followShape.instances} × the declared per-instance bonus ${breakdown.perInstance} = ${hi}`,
            category: "prepared-follow-up-mismatch",
          })
        }
      } else if (followShape !== null && followUp.damage > followShape.sum + 2) {
        relUnchecked.push(`preparedFollowUp.damage=${followUp.damage} unchecked (no damageBreakdown to bound it; skill ${followUp.skillDefId}'s literal segments total ${followShape.sum})`)
      }
    }
  }

  // ── P3：reactionPrereq 受控化 + 逐项核对 ──
  let prereqInfo: AnchorReactionPrereqInfo | undefined
  let prereqLeg: AnchorKillMathLegs["prereq"] = "absent"
  if (prereqShape !== null) {
    prereqLeg = prereqShape.controlled ? "controlled" : "free-text"
    if (prereqShape.error !== null) {
      rel.push({
        path: "reactionPrereq",
        message: prereqShape.error,
        category: prereqErrorCategory(prereqShape.error),
      })
    } else {
      prereqInfo = prereqInfoForDamage ?? buildPrereqInfo(prereqShape, damageElementsOf(variants), deckAuras)
      if (prereqInfo.note !== "") relNotes.push(`reactionPrereq: ${prereqInfo.note}`)
      if (
        prereqInfo.bonusPerInstance !== null
        && prereqInfo.expectedBonus !== null
        && prereqInfo.bonusPerInstance !== prereqInfo.expectedBonus
      ) {
        // 两档判据（生成实测，2026-09-19 二轮）：静态推导用的是**卡面伤害元素**，换元素
        // 效果（重华叠霜领域：双手剑角色物理伤害变冰元素）能让「物理普攻 + 冻结」真的
        // 成立 ⇒ 推导值是下界。declared 超出该反应的可达上界（冻结 +2、扩散 +1）才是
        // 真错（issue）；落在 [0, 上界] 内属静态不可判（warning，不烧重试预算）。
        const upper = prereqInfo.bonusUpperBound ?? prereqInfo.expectedBonus
        const reactionLabel = prereqInfo.reaction ?? prereqShape.family ?? "declared"
        if (prereqInfo.bonusPerInstance > upper) {
          rel.push({
            path: "reactionPrereq",
            message: `reactionPrereq.bonusPerInstance=${prereqInfo.bonusPerInstance} is not achievable for ${reactionLabel}: its own main-target bonus never exceeds +${upper} (threat reaction table: melt/vaporize/overloaded +2; frozen/superconduct/electro_charged/crystallize/burning/bloom/quicken +1; swirl_* +0)`,
            category: "reaction-bonus-mismatch",
          })
        } else {
          relWarnings.push({
            path: "reactionPrereq",
            message: `reactionPrereq.bonusPerInstance=${prereqInfo.bonusPerInstance} differs from the +${prereqInfo.expectedBonus} derived for this skill's own damage element (card-face: ${damageElementsOf(variants).join("+") || "unknown"}; ${reactionLabel} main-target bonus is +0…+${upper}); it is reachable only through an element-conversion effect (e.g. a field that turns this character's physical damage into an element) — name the converter in \`note\`, the boosted damage itself stays statically unverified`,
            category: "reaction-bonus-unverified",
          })
        }
      }
      // 第二波（缺口②）：`extraConditions` 域放宽为「牌组卡/角色 ∪ **技能生成物**」——
      // 重华叠霜领域这类由技能生成的战斗状态不在牌组里，旧口径会把合法前提判 not-in-deck。
      const generated = generatedSourcesOf(deck, table)
      for (const id of prereqInfo.extraConditions) {
        if (deck.cards.includes(id) || deck.characters.includes(id) || generated.has(id)) continue
        rel.push({
          path: "reactionPrereq",
          message: `reactionPrereq.extraConditions defId ${id} is not in the deck (deck cards: ${idList(deck.cards)}) — the reaction prerequisite references a card/character the deck does not have (skill-generated statuses/summons are also accepted)`,
          category: "not-in-deck",
        })
      }
      if (prereqInfo.reachable === false) {
        const need = prereqInfo.auraOnTarget !== null ? `${prereqInfo.auraOnTarget} aura` : "the required aura"
        relWarnings.push({
          path: "reactionPrereq",
          message: `reactionPrereq ${JSON.stringify(prereqInfo.reaction ?? prereqShape.family ?? prereqShape.raw)} needs ${need} on the target, but no skill of your own characters can apply it (own deck auras: ${[...deckAuras].sort().join(", ") || "none"}) — the boosted total may be unreachable in this matchup`,
          category: "reaction-unreachable",
        })
      }
    }
  }

  // ── P5：source 与卡面技能名对名（warning 级；nameOf 缺失 = 不判）──
  if (sourceName !== null && variants.length > 0 && table.nameOf !== undefined) {
    const names = [...new Set(variants.map((v) => table.nameOf?.(v.defId)).filter((n): n is string => n !== undefined))]
    if (names.length > 0 && !names.some((n) => sourceName.includes(n))) {
      relWarnings.push({
        path: "source",
        message: `source "${sourceName}" does not name the resolved skill (card-face name${names.length > 1 ? "s" : ""}: ${names.map((n) => `"${n}"`).join(" / ")}) — this assertion may point at the wrong skill`,
        category: "source-mismatch",
      })
    }
  }

  // ── P9：killsHp（该断言声称能斩杀的对手 HP）──
  if (killsHpGiven) {
    if (killsHp === null || !Number.isInteger(killsHp) || killsHp <= 0) {
      rel.push({
        path: "killsHp",
        message: `killsHp must be a positive integer (the HP this assertion claims to kill; got ${JSON.stringify(killsHpRaw)})`,
        category: "invalid-number",
      })
    } else if (damage !== null && damage > 0 && killsHp > damage) {
      rel.push({
        path: "killsHp",
        message: `killsHp=${killsHp} exceeds the asserted damage=${damage} — a target with ${killsHp} HP cannot be killed by this number`,
        category: "kills-hp-unreachable",
      })
    }
  }

  const status: AnchorAssertionStatus = rel.length > 0 ? "issue" : costChecked || damageChecked ? "ok" : "unchecked"
  const legs: AnchorKillMathLegs = { cost: costLeg, damage: damageLeg, prereq: prereqLeg }
  const basis: AnchorKillMathBasis = {
    variantDefIds: variants.map((v) => v.defId),
    baseSums,
    threshold,
    verdict: basisVerdict,
  }
  return {
    entry: {
      index,
      characterDefId: characterDefId !== null && Number.isInteger(characterDefId) ? characterDefId : null,
      source: sourceName,
      damage,
      skillType,
      costAssertion,
      reactionPrereq,
      status,
      detail: [...rel.map((r) => r.message), ...relNotes, ...relUnchecked].join("; "),
      // 只在模型真的写了该字段时落键（缺省 = 不写，旧旁档/新旁档形状都可分）
      ...(skillDefIdGiven ? { skillDefId } : {}),
      ...(killsHpGiven ? { killsHp } : {}),
      // 第二波增量可选键（P1/P2/P8）：同上，缺省不落键 ⇒ 旧锚点旁档逐字节不变
      ...(breakdown !== null ? { damageBreakdown: breakdown.info } : {}),
      ...(rangeInfo !== null ? { damageRange: rangeInfo } : {}),
      ...(scopeRaw !== null ? { damageScope: scope } : {}),
      ...(followUp !== null ? { preparedFollowUp: followUp } : {}),
      legs,
      basis,
      ...(prereqInfo !== undefined ? { prereq: prereqInfo } : {}),
    },
    // 显式归类（d1 的 cost-mismatch-reducible、A 组各类）随 issue 一起外传；缺省不写键
    issues: rel.map((r) => ({
      path: `killMath[${index}].${r.path}`,
      message: r.message,
      ...(r.category !== undefined ? { category: r.category } : {}),
    })),
    warnings: relWarnings.map((w) => ({
      path: `killMath[${index}].${w.path}`,
      message: w.message,
      ...(w.category !== undefined ? { category: w.category } : {}),
    })),
    unchecked: relUnchecked.map((u) => `killMath[${index}]: ${u}`),
  }
}

function comboLineEntry(
  raw: unknown,
  index: number,
  deck: AnchorCheckDeck,
  cardSet: ReadonlySet<number>,
  table: CardFaceTable,
): { entry: AnchorComboLineAssertion; issues: AnchorCheckIssue[]; warnings: AnchorCheckIssue[]; unchecked: string[] } {
  const e = (raw ?? {}) as Record<string, unknown>
  const name = strOf(e.name) ?? `#${index}`
  const earliestRound = numberOf(e.earliestRound)
  const diceNeeded = strOf(e.diceNeeded)
  const diceCostRaw = strOf(e.diceCost)
  const required = e.requiredCardDefIds
  const rel: AnchorCheckIssue[] = []
  const relWarnings: AnchorCheckIssue[] = []
  const relUnchecked: string[] = []
  const ids: number[] = []
  if (required === undefined) {
    relUnchecked.push("no requiredCardDefIds provided; combo prerequisite cards unchecked")
  } else if (!Array.isArray(required)) {
    rel.push({ path: "requiredCardDefIds", message: "requiredCardDefIds is not an array" })
  } else {
    required.forEach((v, j) => {
      const id = numberOf(v)
      if (id === null || !Number.isInteger(id)) {
        rel.push({ path: `requiredCardDefIds[${j}]`, message: `requiredCardDefIds[${j}] is not a numeric defId` })
        return
      }
      ids.push(id)
      if (!cardSet.has(id) && !deck.characters.includes(id)) {
        rel.push({
          path: `requiredCardDefIds[${j}]`,
          message: `defId ${id} is not in the deck (deck cards: ${idList(deck.cards)}) — the combo premise references a card the deck does not have; if it is a skill-generated summon/status, rewrite it as the skill name or drop the premise`,
        })
      }
    })
    if (new Set(ids).size !== ids.length) {
      relWarnings.push({
        path: "requiredCardDefIds",
        message: `requiredCardDefIds has duplicate entries (${ids.join(", ")}) — a combo premise lists each card once`,
        category: "combo-cards-inconsistent",
      })
    }
  }

  // ── P4（第二波）：earliestRound 数值域（正整数）─────────────────────────
  // 显式 `null` 视为「未填」（旁档回喂会带该键，值 null —— 与 skillDefId/killsHp 同纪律）。
  if (e.earliestRound !== undefined && e.earliestRound !== null
    && (earliestRound === null || !Number.isInteger(earliestRound) || earliestRound < 1)) {
    rel.push({
      path: "earliestRound",
      message: `earliestRound must be a positive integer round number (got ${JSON.stringify(e.earliestRound)}) — the earliest round this combo line can complete, counting from round 1`,
      category: "combo-round-invalid",
    })
  }

  // ── P4：diceCost（**复用** costAssertion 的解析器与卡面费用真值）──────────
  let diceCostProfile: AnchorCostProfile | null = null
  if (e.diceCost !== undefined) {
    if (diceCostRaw === null) {
      rel.push({
        path: "diceCost",
        message: `diceCost must be a cost string (got ${JSON.stringify(e.diceCost)}) — copy the deck-detail cost format, e.g. "3electro" / "2void+1energy"`,
        category: "invalid-type",
      })
    } else {
      diceCostProfile = parseCostAssertion(diceCostRaw)
      if (diceCostProfile === null) {
        rel.push({
          path: "diceCost",
          message: `diceCost "${diceCostRaw}" cannot be parsed — use the same shape as costAssertion (number + element, terms joined with +, e.g. "3electro" / "2void+1energy")`,
          category: "combo-cost-mismatch",
        })
      }
    }
  }

  // ── P4：steps[]（逐动作 defId 存在性 + 减费源证据）────────────────────────
  const steps: AnchorComboStep[] = []
  let stepsGiven = false
  if (e.steps !== undefined) {
    stepsGiven = true
    if (!Array.isArray(e.steps)) {
      rel.push({ path: "steps", message: "steps must be an array of {action, cardDefId?|skillDefId?, discountSourceDefIds?}", category: "invalid-type" })
    } else {
      e.steps.forEach((item, j) => {
        const path = `steps[${j}]`
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          rel.push({ path, message: `${path} is not an object {action, cardDefId?|skillDefId?, discountSourceDefIds?}`, category: "invalid-type" })
          return
        }
        const o = item as Record<string, unknown>
        const action = strOf(o.action)
        if (action === null) {
          rel.push({ path: `${path}.action`, message: `${path}.action must be a non-empty string ("playCard" | "useSkill" | a free-text label)`, category: "invalid-type" })
          return
        }
        // ── P-A：该步的 milestone 谓词（**只在模型写了才落键**；形状闸先于 defId 归属，
        // 使里程碑的字段/算子错不因同一步的其它早退而丢失）─────────────────────
        // W3.4-c 案①：`{when: []}` = 合法显式占位 ⇒ 零 issue、`when: []` 原样落键
        // （消费端按 per-step n/a；P-B 装载层同批放行空数组）。
        let milestone: AnchorComboMilestone | undefined
        if (o.milestone !== undefined && o.milestone !== null) {
          const parsed = parseMilestoneShape(o.milestone)
          if (parsed !== null) {
            for (const err of parsed.errors) {
              rel.push({
                path: `${path}.${err.path}`,
                message: err.message,
                ...(err.category !== undefined ? { category: err.category } : {}),
              })
            }
            milestone = { when: parsed.when, at: parsed.at }
          }
        }
        const cardDefId = o.cardDefId === undefined || o.cardDefId === null ? null : strictNumberOf(o.cardDefId)
        const skillDefId = o.skillDefId === undefined || o.skillDefId === null ? null : strictNumberOf(o.skillDefId)
        if (o.cardDefId !== undefined && o.cardDefId !== null && (cardDefId === null || !Number.isInteger(cardDefId))) {
          rel.push({ path: `${path}.cardDefId`, message: `${path}.cardDefId must be an integer defId (got ${JSON.stringify(o.cardDefId)})`, category: "invalid-number" })
          return
        }
        if (o.skillDefId !== undefined && o.skillDefId !== null && (skillDefId === null || !Number.isInteger(skillDefId))) {
          rel.push({ path: `${path}.skillDefId`, message: `${path}.skillDefId must be an integer defId (got ${JSON.stringify(o.skillDefId)})`, category: "invalid-number" })
          return
        }
        if (cardDefId === null && skillDefId === null) {
          rel.push({ path, message: `${path} names neither cardDefId nor skillDefId — a step must point at a card or a skill`, category: "invalid-type" })
          return
        }
        if (cardDefId !== null && !cardSet.has(cardDefId)) {
          rel.push({
            path: `${path}.cardDefId`,
            message: `combo step cardDefId ${cardDefId} is not in the deck (deck cards: ${idList(deck.cards)})`,
            category: "not-in-deck",
          })
          return
        }
        if (skillDefId !== null) {
          const known = deck.characters.some((c) => table.skillsOf(c).some((d) => d.defId === skillDefId))
          if (!known) {
            rel.push({
              path: `${path}.skillDefId`,
              message: `combo step skillDefId ${skillDefId} is not a skill of any of your characters (deck characters: ${idList(deck.characters)})`,
              category: "combo-step-unknown",
            })
            return
          }
        }
        const discounts = o.discountSourceDefIds
        const discountIds: number[] = []
        if (discounts !== undefined) {
          if (!Array.isArray(discounts)) {
            rel.push({ path: `${path}.discountSourceDefIds`, message: `${path}.discountSourceDefIds must be an array of card defIds`, category: "invalid-type" })
            return
          }
          for (const [k, v] of discounts.entries()) {
            const id = strictNumberOf(v)
            if (id === null || !Number.isInteger(id)) {
              rel.push({ path: `${path}.discountSourceDefIds[${k}]`, message: `${path}.discountSourceDefIds[${k}] is not an integer defId`, category: "invalid-number" })
              return
            }
            if (!cardSet.has(id)) {
              rel.push({
                path: `${path}.discountSourceDefIds[${k}]`,
                message: `combo step discount source ${id} is not in the deck (deck cards: ${idList(deck.cards)})`,
                category: "not-in-deck",
              })
              return
            }
            discountIds.push(id)
          }
        }
        steps.push({
          action,
          cardDefId,
          skillDefId,
          discountSourceDefIds: discountIds,
          // P-A：只在模型写了 milestone 时落键（旧旁档逐字节不变）
          ...(milestone !== undefined ? { milestone } : {}),
        })
      })
    }
  }

  // ── P-A：completeWhen / completionWindow（comboLine 级；只在写了才落键）──────
  // W3.4-c 案①：**不**传 `{allowEmpty:true}` ⇒ `completeWhen: []` 仍记 issue（恒真谓词
  // 与「链完成」语义相反）；数组形态（含空数组）落键口径与旧实现一致。
  let completeWhen: WhenConditionV1[] | null = null
  if (e.completeWhen !== undefined && e.completeWhen !== null) {
    const parsed = parseMilestoneConditions(e.completeWhen, "completeWhen")
    rel.push(...parsed.errors)
    // 数组形态（含空数组）才落键：非数组无法归一化，issue 已记
    if (Array.isArray(e.completeWhen)) completeWhen = parsed.when
  }
  let completionWindow: number | null = null
  if (e.completionWindow !== undefined && e.completionWindow !== null) {
    const n = strictNumberOf(e.completionWindow)
    if (n === null || !Number.isInteger(n) || n < 1) {
      rel.push({
        path: "completionWindow",
        message: `completionWindow must be a positive integer (the per-step horizon in rounds since the previous milestone; got ${JSON.stringify(e.completionWindow)})`,
        category: "milestone-invalid",
      })
    } else {
      completionWindow = n
    }
  }

  // ── P4：energyNeeded（≤ 所涉爆发技能的卡面 energy）──────────────────────
  let energyNeeded: number | null = null
  if (e.energyNeeded !== undefined) {
    energyNeeded = strictNumberOf(e.energyNeeded)
    if (energyNeeded === null || !Number.isInteger(energyNeeded) || energyNeeded < 0) {
      rel.push({
        path: "energyNeeded",
        message: `energyNeeded must be a non-negative integer (got ${JSON.stringify(e.energyNeeded)})`,
        category: "invalid-number",
      })
      energyNeeded = null
    } else {
      const burstEnergies = steps
        .map((s) => (s.skillDefId === null ? undefined : table.get(s.skillDefId)))
        .filter((d): d is CardFaceDef => d !== undefined && d.skillType === "burst")
        // 真实 energy 费用在 `costs`（卡面技能行的 "3cryo+3energy"）；`energy` 字段是角色最大充能
        .map((d) => profileOfCosts(d.costs).energy || d.energy)
        .filter((n): n is number => n !== undefined && n > 0)
      const required = burstEnergies.length > 0 ? Math.max(...burstEnergies) : null
      if (required !== null && energyNeeded > required) {
        rel.push({
          path: "energyNeeded",
          message: `energyNeeded=${energyNeeded} exceeds the card-face energy of the burst skills in steps (${required}) — the combo cannot need more energy than its burst costs`,
          category: "combo-cost-mismatch",
        })
      }
      // diceCost 自带充能项时必须与 energyNeeded 一致（与 steps 无关，故不放在下面那段）
      if (diceCostProfile !== null && diceCostProfile.energy > 0 && energyNeeded !== diceCostProfile.energy) {
        rel.push({
          path: "energyNeeded",
          message: `energyNeeded=${energyNeeded} does not match the energy term of diceCost "${diceCostRaw}" (${diceCostProfile.energy})`,
          category: "combo-cost-mismatch",
        })
      }
    }
  }

  // ── P4：diceCost × steps 费用和（差额必须有减费证据）────────────────────
  if (diceCostProfile !== null && steps.length > 0) {
    const stepDice = steps.reduce((total, s) => {
      const face = s.cardDefId !== null ? table.get(s.cardDefId) : s.skillDefId !== null ? table.get(s.skillDefId) : undefined
      if (face === undefined) return total
      const profile = profileOfCosts(face.costs)
      const discounted = s.discountSourceDefIds.length > 0
      return total + (discounted ? Math.max(0, profile.diceTotal - s.discountSourceDefIds.length) : profile.diceTotal)
    }, 0)
    if (diceCostProfile.diceTotal > stepDice) {
      rel.push({
        path: "diceCost",
        message: `diceCost "${diceCostRaw}" budgets ${diceCostProfile.diceTotal} dice but the listed steps cost at most ${stepDice} at card-face prices (steps must list every action the budget covers)`,
        category: "combo-cost-mismatch",
      })
    } else if (diceCostProfile.diceTotal < stepDice
      && !steps.some((s) => s.discountSourceDefIds.length > 0)
      && !hasCostDeductionSource(deck, table, [], null)) {
      rel.push({
        path: "diceCost",
        message: `diceCost "${diceCostRaw}" budgets ${diceCostProfile.diceTotal} dice below the card-face total of the listed steps (${stepDice}) without any discount evidence — name the discount source in the step's discountSourceDefIds, or fix the budget`,
        category: "combo-cost-mismatch",
      })
    }
  }

  // ── P4：requiredCardDefIds × steps 的牌集一致性（warning 级，策略性冗余不判死）──
  if (stepsGiven && required !== undefined && Array.isArray(required) && steps.length > 0 && ids.length > 0) {
    const stepCards = [...new Set(steps.map((s) => s.cardDefId).filter((id): id is number => id !== null))]
    const unlisted = stepCards.filter((id) => !ids.includes(id))
    if (unlisted.length > 0) {
      relWarnings.push({
        path: "steps",
        message: `steps use card(s) ${idList(unlisted)} that requiredCardDefIds does not list (${ids.join(", ")}) — the combo premise should name every card it depends on`,
        category: "combo-cards-inconsistent",
      })
    }
  }

  // ── P-A：milestone 语义腿（**warning 级**，不阻断；形状闸已在解析处完成）──────
  //
  // 照 `combo-cards-inconsistent` 同族形态分两条：
  //   ① 谓词引用的己方牌/角色 defId 不在牌表 ⇒ `milestone-not-in-deck`（谓词恒假）；
  //   ② 谓词引用的卡与 requiredCardDefIds / steps 的牌集对账不一致 ⇒
  //      `milestone-inconsistent`（前提清单应点名里程碑依赖的每张牌）。
  // **只到 warning**：语义是策略性冗余/表述松散，不该让归档锚点由合法转非法（P-A-R1）；
  // defId 抽取范围见 `milestoneDeckRefsOf`（只取「只可能是己方牌表」的字段形态，
  // 技能生成物不入域 ⇒ 宁漏勿误判）。
  const milestoneWhens: Array<{ path: string; when: WhenConditionV1[] }> = []
  steps.forEach((s, j) => {
    if (s.milestone !== undefined) milestoneWhens.push({ path: `steps[${j}].milestone`, when: s.milestone.when })
  })
  if (completeWhen !== null) milestoneWhens.push({ path: "completeWhen", when: completeWhen })
  const milestoneCardIds = [...new Set(milestoneWhens.flatMap((m) => milestoneDeckRefsOf(m.when).cardIds))]
  const milestoneCharIds = [...new Set(milestoneWhens.flatMap((m) => milestoneDeckRefsOf(m.when).charIds))]
  const outsideCards = milestoneCardIds.filter((id) => !cardSet.has(id))
  if (outsideCards.length > 0) {
    relWarnings.push({
      path: "milestone",
      message: `milestone references card(s) ${idList(outsideCards)} that are not in the deck (deck cards: ${idList(deck.cards)}) — the milestone can never become true as written`,
      category: "milestone-not-in-deck",
    })
  }
  const outsideChars = milestoneCharIds.filter((id) => !deck.characters.includes(id))
  if (outsideChars.length > 0) {
    relWarnings.push({
      path: "milestone",
      message: `milestone references character(s) ${idList(outsideChars)} that are not in your deck (deck characters: ${idList(deck.characters)}) — the milestone can never become true as written`,
      category: "milestone-not-in-deck",
    })
  }
  if (milestoneCardIds.length > 0 && Array.isArray(required) && ids.length > 0) {
    const listed = new Set<number>([
      ...ids,
      ...steps.map((s) => s.cardDefId).filter((id): id is number => id !== null),
    ])
    const unlisted = milestoneCardIds.filter((id) => !listed.has(id))
    if (unlisted.length > 0) {
      relWarnings.push({
        path: "milestone",
        message: `milestone conditions reference card(s) ${idList(unlisted)} that requiredCardDefIds does not list (${ids.join(", ")}) — the combo premise should name every card the milestone depends on`,
        category: "milestone-inconsistent",
      })
    }
  }

  const status: AnchorAssertionStatus = rel.length > 0
    ? "issue"
    : required === undefined && steps.length === 0
      ? "unchecked"
      : "ok"
  return {
    entry: {
      index, name, earliestRound, requiredCardDefIds: ids, diceNeeded, status,
      detail: [...rel.map((r) => r.message), ...relWarnings.map((w) => w.message), ...relUnchecked].join("; "),
      // 第二波增量可选键：只在模型真的写了该键时落（旧锚点旁档逐字节不变）
      ...(e.diceCost !== undefined ? { diceCost: diceCostRaw } : {}),
      ...(e.steps !== undefined ? { steps } : {}),
      ...(e.energyNeeded !== undefined ? { energyNeeded } : {}),
      // P-A 增量可选键：同上，缺省不落键（归一化后的谓词形态，供 L3 直接消费）
      ...(completeWhen !== null ? { completeWhen } : {}),
      ...(completionWindow !== null ? { completionWindow } : {}),
    },
    issues: rel.map((r) => ({ path: `comboLines[${index}].${r.path}`, message: r.message, ...(r.category !== undefined ? { category: r.category } : {}) })),
    warnings: relWarnings.map((w) => ({ path: `comboLines[${index}].${w.path}`, message: w.message, ...(w.category !== undefined ? { category: w.category } : {}) })),
    unchecked: relUnchecked.map((u) => `comboLines[${index}]: ${u}`),
  }
}

/**
 * 覆盖度腿（P5，**warning 级**）：prompt 要求 killMath 至少覆盖每个角色的
 * 元素战技与爆发各一条（`anchor-system.md` 的 Discipline），此前零机检。
 *
 * 判据 = 对己方每个角色，按**已解析条目**统计其 `skillType`（或 `skillDefId` 归属）：
 * 缺 `elemental_skill` / `burst` 各一条即报 warning。**不阻断**：旧归档产物只写
 * 6–9 条（常见缺项）不应因此由合法转非法，且「该角色没有爆发」等真实例外需要人读。
 * 卡面表为空（数据源不可读）时整体跳过——宁漏勿误判（同 checkSkillDefId 的 C-N4 口径）。
 */
function coverageWarnings(
  charted: readonly AnchorKillMathAssertion[],
  deck: AnchorCheckDeck,
  table: CardFaceTable,
): AnchorCheckIssue[] {
  if (table.size === 0) return []
  const covered = new Map<number, Set<string>>()
  for (const entry of charted) {
    const owner = entry.characterDefId
    if (owner === null) continue
    const bucket = covered.get(owner) ?? new Set<string>()
    // 归一化旧两值写法（normal/elemental）到三值，否则旧锚点会被误报「未覆盖」
    if (entry.skillType !== null) bucket.add(SOURCE_SKILL_TYPE_REVERSE[entry.skillType] ?? entry.skillType)
    // skillDefId 精确指名时以卡面 skillType 归属（覆盖 skillType 缺省的条目）
    if (entry.skillDefId !== null && entry.skillDefId !== undefined) {
      const face = table.get(entry.skillDefId)
      if (face?.skillType !== undefined) {
        bucket.add(SOURCE_SKILL_TYPE_REVERSE[face.skillType] ?? face.skillType)
      }
    }
    covered.set(owner, bucket)
  }
  const out: AnchorCheckIssue[] = []
  for (const charDefId of deck.characters) {
    const bucket = covered.get(charDefId) ?? new Set<string>()
    const missing: string[] = []
    for (const required of ["elemental_skill", "burst"] as const) {
      if (!bucket.has(required)) missing.push(required)
    }
    if (missing.length > 0) {
      out.push({
        path: "killMath",
        message: `character ${charDefId} has no killMath entry for ${missing.join(" / ")} — the anchor discipline requires at least one per elemental skill and burst of every character (this is a coverage warning, not a numeric error)`,
        category: "coverage-missing",
      })
    }
  }
  return out
}

/** 锚点 JSON（或已归一化的旁档）→ 逐条校核结果（纯函数，无 I/O） */
export function checkAnchorAssertions(anchor: unknown, deck: AnchorCheckDeck, table: CardFaceTable): AnchorCheckResult {
  const root = (anchor !== null && typeof anchor === "object" ? anchor : {}) as Record<string, unknown>
  const issues: AnchorCheckIssue[] = []
  const warnings: AnchorCheckIssue[] = []
  const unchecked: string[] = []
  const charSet = new Set(deck.characters)
  const cardSet = new Set(deck.cards)
  // P3：己方牌组能产出的附着元素（可达性判据的数据侧；每份 anchor 只算一次）
  const deckAuras = deckAuraElementsOf(deck, table)

  const killMathRaw = root.killMath
  const killMath: AnchorKillMathAssertion[] = []
  if (!Array.isArray(killMathRaw)) {
    issues.push({ path: "killMath", message: "killMath is not an array — the anchor must provide a killMath list" })
  } else {
    killMathRaw.forEach((item, i) => {
      const r = killMathEntry(item, i, deck, charSet, table, deckAuras)
      killMath.push(r.entry)
      issues.push(...r.issues)
      warnings.push(...r.warnings)
      unchecked.push(...r.unchecked)
    })
    // 覆盖度腿（P5，warning 级；只在 killMath 是数组时评估）
    warnings.push(...coverageWarnings(killMath, deck, table))
  }

  const comboRaw = root.comboLines
  const comboLines: AnchorComboLineAssertion[] = []
  if (comboRaw !== undefined) {
    if (!Array.isArray(comboRaw)) {
      issues.push({ path: "comboLines", message: "comboLines is not an array" })
    } else {
      comboRaw.forEach((item, i) => {
        const r = comboLineEntry(item, i, deck, cardSet, table)
        comboLines.push(r.entry)
        issues.push(...r.issues)
        warnings.push(...r.warnings)
        unchecked.push(...r.unchecked)
      })
    }
  }

  if (table.size === 0) {
    unchecked.push("the card-face table is empty (@gi-tcg/data source unreadable) — all skill costs/base damage unchecked")
  }
  return { issues, warnings, killMath, comboLines, unchecked }
}

/** warning 专用类别的运行期集合（用于把 warning 类别挡在 `firstAttemptIssues` 之外） */
const WARNING_CATEGORIES: ReadonlySet<string> = new Set<AnchorWarningCategory>([
  "coverage-missing",
  "source-mismatch",
  "reaction-unreachable",
  "reaction-bonus-unverified",
  // 第二波（P1/P8/P4）
  "damage-unexplained",
  "range-unverified",
  "combo-cards-inconsistent",
  // P-A（2026-09-27）：milestone 语义腿
  "milestone-not-in-deck",
  "milestone-inconsistent",
])

/**
 * issue 的机械归类解析（落 `firstAttemptIssues` 用）：显式 `category` 优先——但
 * **warning 专用类别被挡下**（首轮合规账只记 issue；warning 若混入会把「覆盖率不足」
 * 读成「模型输出纪律失败」），缺省回落 path+message 机械归类。
 */
export function issueCategoryOf(issue: AnchorCheckIssue): AnchorIssueCategory {
  const category = issue.category
  if (category !== undefined && !WARNING_CATEGORIES.has(category)) return category as AnchorIssueCategory
  return categorizeAnchorIssue(issue.path, issue.message)
}

/**
 * 校核结果 → 落盘旁档（`<out>.anchor-assertions.json`）。
 * `attempts` 缺省 1、`firstAttemptIssues` 缺省空数组（首轮即过形态）；两者为新增量字段，
 * 旧旁档不含它们，读取侧按缺省/n-a 处理。
 */
export function buildAnchorAssertionsSidecar(args: {
  check: AnchorCheckResult
  deckCode: string
  gameVersion?: string
  attempts?: number
  firstAttemptIssues?: readonly AnchorCheckIssue[]
  checkedAt?: string
}): AnchorAssertionsSidecar {
  return {
    version: ANCHOR_ASSERTIONS_VERSION,
    ...(args.gameVersion !== undefined ? { gameVersion: args.gameVersion } : {}),
    deckCode: args.deckCode,
    killMath: args.check.killMath,
    comboLines: args.check.comboLines,
    unchecked: args.check.unchecked,
    // P5/P3 的非阻断警告（增量可选键；旧旁档无此键 = 产出时还没有 warning 通道）
    ...(args.check.warnings.length > 0 ? { warnings: args.check.warnings } : {}),
    attempts: args.attempts ?? 1,
    firstAttemptIssues: (args.firstAttemptIssues ?? []).map((i) => ({
      path: i.path,
      // 显式归类优先（d1 的 cost-mismatch-reducible 只此通道；warning 类别在此被挡下）
      category: issueCategoryOf(i),
      message: i.message,
    })),
    checkedAt: args.checkedAt ?? new Date().toISOString(),
  }
}
