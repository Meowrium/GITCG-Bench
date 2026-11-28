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
 * anchor-plan-linkage — **锚点 ↔ 计划树数值联动读数**（SCHEMA-PROPOSALS §P10 第一阶段）。
 *
 * 动机：锚点（`<out>.anchor.json`）与计划树是两份独立 JSON，二者唯一的机械联系是
 * 「锚点整体贴进 author 的 user 消息」。于是「锚点说斩杀 9，树里那条 `kills: true`
 * 是不是这个 9」**没有任何读数**——实测两模型新旧树的 `damage_min` 规则数为 0、
 * `kills` 各 1 条，而 killMath 有 6–9 条断言（`output/sayu-fix-verify-20260919/SUMMARY.md`）。
 * 本模块把这件事变成**常规读数**：逐条 killMath 断言列出「树中引用同一技能的规则键 +
 * 它们的 `damage_min`/`kills`/`when` 闸摘要」，以及锚点数字**是否被任何规则采纳**。
 *
 * **第一阶段 = 纯测量，零判定变化**：
 * - 不产生任何 issue / warning，不进 author 重试，不进 `firstAttemptIssues`；
 * - 只向 `<out>.anchor-assertions.json` 追加 `linkage` 字段（`AnchorLinkageV1`）；
 * - 采纳率是**读数不是判据**——策略有权不用某个斩杀线（`adopted: false` 不是错误）。
 *
 * 匹配口径（机械、无需卡面事实表）：
 * 1. **`skill_def_id` 精确**：锚点侧 `skillDefId`（P5 增量键）与规则侧 `then.skill_def_id`
 *    同时给出且相等 ⇒ `matchBy: "skill_def_id"`；
 * 2. **`skill_type` + 角色兜底**：规则 `then.skill_type`（规范化后）等于锚点 `skillType`，
 *    且角色可对齐 —— 规则 `when` 的 `self.active.defId == <id>`（技能归属的既有推导口径，
 *    见 `fields-lint` 第 4 类）等于锚点 `characterDefId`；规则**无**出战守卫时仍计入，
 *    但 `characterGuard: false` 标出「角色靠 skill_type 单边推定」。
 *
 * 采纳判据（读数）：某条 killMath 命中的规则带 `then.damage_min` 或 `then.kills === true`
 * ⇒ 该断言 `adopted: true`（阈值确实进了树）。`damage_min` 覆盖锚点数字另给
 * `damageMinCoversAnchor`（供第二阶段的一致性判据消费，本阶段**只读不判**）。
 *
 * 归属纪律（并行代理硬隔离）：本文件为新建模块；`cli/author-anchor-check.ts` 的
 * `AnchorAssertionsV1` 接口**只读不改**，包装类型 `AnchorAssertionsSidecarWithLinkage`
 * 在本模块定义。
 */

import { readFile, writeFile } from "node:fs/promises"
import { formatRuleKey, intentLocalRulesOf } from "../rule-key.js"
import { isAnyOfWhenCondition, type DecisionRuleV1, type GamePlanV1, type WhenConditionV1 } from "../game-plan-v1.js"
import type { AnchorAssertionsSidecar, AnchorAssertionStatus } from "./author-anchor-check.js"

export const ANCHOR_LINKAGE_VERSION = "AnchorLinkageV1"

/**
 * 包装类型：`AnchorAssertionsV1` + 增量可选键 `linkage`（P10 第一阶段）。
 * `AnchorAssertionsSidecar` 定义在 `cli/author-anchor-check.ts`，本阶段**不改它**
 * （并行代理在该文件上做 P5/P6/P7/P9/P3）；读取侧本阶段不接。
 */
export type AnchorAssertionsSidecarWithLinkage = AnchorAssertionsSidecar & { linkage?: AnchorLinkageV1 }

/** 技能归属判据（与 fields-lint 第 4 类同源）：规则 when 里的出战角色守卫字段 */
const ACTIVE_DEF_ID_FIELD = "self.active.defId"

/** 锚点 skillType 的旧两值 → 计划侧三值（`normal`/`elemental` 是 legacy 写法） */
const SKILL_TYPE_ALIAS: Record<string, string> = {
  normal: "normal_attack",
  elemental: "elemental_skill",
}

/** skillType 规范化（未知值原样返回，便于读数里如实呈现） */
export function normalizeSkillType(skillType: string | null | undefined): string | null {
  if (typeof skillType !== "string" || skillType === "") return null
  return SKILL_TYPE_ALIAS[skillType] ?? skillType
}

/** 树中一条被命中的规则（读数形态；不含任何判定） */
export interface AnchorLinkageRuleRef {
  /** canonical 规则键（`formatRuleKey`：`global:<p>` / `phase:<id>:<p>` / `intent:<id>:global:<p>`） */
  ruleKey: string
  scope: "global" | "phase" | "intent"
  /** scope === "phase" 时给出 */
  phaseId?: string
  /** intent 局部规则的意图 id */
  intentId?: string
  priority: number
  actionCase: string
  /** 规则是否指名了具体技能（`then.skill_def_id`） */
  skillDefId: number | null
  skillType: string | null
  /** `then.damage_min`；缺省 null（= 该规则不带数值闸） */
  damageMin: number | null
  /** `then.kills === true` */
  kills: boolean
  /** 命中方式（该规则与锚点条目的对齐依据） */
  matchBy: "skill_def_id" | "skill_type"
  /**
   * 角色是否被规则自证：规则 `when` 有 `self.active.defId == <锚点角色>` 才为 true；
   * false = 仅凭 `skill_type` 对齐（**不是错误**，只是证据弱一档）。
   */
  characterGuard: boolean
  /** `when` 闸摘要（`field op value`，anyOf 组渲染成 `anyOf(...)`） */
  whenSummary: string[]
  reason: string
}

/** 逐条 killMath 断言的联动读数 */
export interface AnchorLinkageEntry {
  /** killMath 数组下标（与旁档 `killMath[i].index` 同源） */
  index: number
  characterDefId: number | null
  source: string | null
  /** 锚点侧声明的伤害数字 */
  damage: number | null
  /** 锚点侧技能类型（规范化后的计划侧三值） */
  skillType: string | null
  /** 锚点侧精确技能变体（P5 增量键；旧旁档无之 ⇒ null） */
  anchorSkillDefId: number | null
  /** 锚点侧机检状态（原样透传，供交叉读数） */
  status: AnchorAssertionStatus
  /** 实际用于对齐的命中方式（无命中 ⇒ "none"） */
  matchBy: "skill_def_id" | "skill_type" | "none"
  /** 命中的规则键清单（声明序，按 scope 顺序 global → phase → intent） */
  ruleKeys: string[]
  /** 命中的规则明细 */
  rules: AnchorLinkageRuleRef[]
  ruleCount: number
  /** 树中是否有任何规则引用该技能 */
  referenced: boolean
  /** 锚点数字是否被采纳：命中的规则里至少一条带 `damage_min` 或 `kills: true` */
  adopted: boolean
  /** 采纳它的规则键（带数值闸的命中规则） */
  adoptedBy: string[]
  /** 命中规则的 `damage_min` 取值分布（升序；供第二阶段的阈值一致性判据） */
  damageMinValues: number[]
  /** 命中规则的 `damage_min` 上界（无 ⇒ null） */
  maxDamageMin: number | null
  /**
   * `damage_min` 是否覆盖锚点 `damage`（≤ 锚点数字的最大阈值）。
   * `damage` 缺失或无 `damage_min` ⇒ null（**不可读作 false**）。
   */
  damageMinCoversAnchor: boolean | null
  /** 命中规则里 `then.kills === true` 的规则键 */
  killsRuleKeys: string[]
}

/** 聚合读数（采纳率） */
export interface AnchorLinkageTotals {
  /** killMath 条目总数 */
  killMathEntries: number
  /** 至少被一条规则引用的条目数 */
  referencedEntries: number
  /** 锚点数字被采纳（带 damage_min/kills 闸）的条目数 */
  adoptedEntries: number
  /** 采纳率 = adoptedEntries / killMathEntries；无条目 ⇒ null（**不得读作 0**） */
  adoptionRate: number | null
  /** 计划树规则总数（global + phase + intent 局部；不含 opening——opening 无 then） */
  rulesTotal: number
  /** 被至少一条 killMath 命中的**去重**规则数 */
  matchedRules: number
  /** 计划树中带 `then.damage_min` 的规则数（全树口径，不限于命中） */
  damageMinRules: number
  /** 计划树中带 `then.kills === true` 的规则数（全树口径） */
  killsRules: number
}

/** P10 第一阶段联动读数（落 `<out>.anchor-assertions.json` 的 `linkage` 键） */
export interface AnchorLinkageV1 {
  version: typeof ANCHOR_LINKAGE_VERSION
  /** 计算时刻（ISO8601；纯落档元数据） */
  computedAt: string
  /** 计划 planId（落档时已知；无法读到 ⇒ null） */
  planId: string | null
  entries: AnchorLinkageEntry[]
  totals: AnchorLinkageTotals
  /** 读数口径注记（机读护栏：本字段不构成判据） */
  notes: string[]
}

/** 计算入参：锚点条目只取 linkage 需要的字段（兼容旧旁档缺 P5 增量键） */
export interface AnchorLinkageEntryInput {
  index: number
  characterDefId: number | null
  source: string | null
  damage: number | null
  skillType: string | null
  skillDefId?: number | null
  status?: AnchorAssertionStatus
}

/** 树中的一条候选规则（内部扁平化形态） */
interface FlatRule {
  ruleKey: string
  scope: "global" | "phase" | "intent"
  phaseId?: string
  intentId?: string
  priority: number
  rule: DecisionRuleV1
}

/**
 * 纯函数：把计划树扁平化成「规则键 + 规则」列表（global → phase → intent 局部）。
 * opening / selectCard 不在此列（无 `then`，不是 useSkill 规则）；
 * 与 `collectRuleKeys` 的全局/阶段/意图三段同源，键一律走 `formatRuleKey`。
 */
export function flattenPlanRules(plan: GamePlanV1): FlatRule[] {
  const out: FlatRule[] = []
  for (const rule of plan.rules ?? []) {
    if (rule === null || typeof rule !== "object") continue
    out.push({ ruleKey: formatRuleKey({ scope: "global", priority: rule.priority }), scope: "global", priority: rule.priority, rule })
  }
  for (const phase of plan.phases ?? []) {
    for (const rule of phase.rules ?? []) {
      if (rule === null || typeof rule !== "object") continue
      out.push({
        ruleKey: formatRuleKey({ scope: "phase", phaseId: phase.phaseId, priority: rule.priority }),
        scope: "phase", phaseId: phase.phaseId, priority: rule.priority, rule,
      })
    }
  }
  for (const { rule, ref, intentId } of intentLocalRulesOf(plan)) {
    out.push({ ruleKey: ref, scope: "intent", intentId, priority: rule.priority, rule })
  }
  return out
}

/** 规则 when 里的出战角色守卫（`self.active.defId == <number>`）；无 ⇒ null */
export function activeDefIdGuardOf(rule: DecisionRuleV1): number | null {
  for (const cond of rule.when ?? []) {
    if (isAnyOfWhenCondition(cond)) continue
    if (cond.field !== ACTIVE_DEF_ID_FIELD) continue
    if (cond.op !== "==") continue
    if (typeof cond.value === "number" && Number.isFinite(cond.value)) return cond.value
  }
  return null
}

/** when 闸摘要（`field op value`；anyOf 组渲染成 `anyOf(a | b)`，动态引用原样保留） */
export function whenSummaryOf(rule: DecisionRuleV1): string[] {
  const one = (c: WhenConditionV1): string => {
    if (isAnyOfWhenCondition(c)) return `anyOf(${(c.anyOf ?? []).map((m) => `${m.field} ${m.op} ${String(m.value)}`).join(" | ")})`
    return `${c.field} ${c.op} ${String(c.value)}`
  }
  return (rule.when ?? []).map(one)
}

/**
 * 纯函数：单条锚点条目 × 计划树 → 该条目的联动读数（**零判定**）。
 * 匹配口径见模块头注（skill_def_id 精确 → skill_type + 角色兜底）。
 */
export function linkageEntryOf(entry: AnchorLinkageEntryInput, plan: GamePlanV1): AnchorLinkageEntry {
  const anchorSkillDefId = typeof entry.skillDefId === "number" && Number.isFinite(entry.skillDefId) ? entry.skillDefId : null
  const anchorSkillType = normalizeSkillType(entry.skillType)
  const rules: AnchorLinkageRuleRef[] = []
  for (const flat of flattenPlanRules(plan)) {
    const then = flat.rule.then
    if (then === null || typeof then !== "object") continue
    if (then.action_case !== "useSkill") continue
    const ruleSkillDefId = typeof then.skill_def_id === "number" && Number.isFinite(then.skill_def_id) ? then.skill_def_id : null
    const ruleSkillType = normalizeSkillType(then.skill_type)

    let matchBy: AnchorLinkageRuleRef["matchBy"] | null = null
    if (anchorSkillDefId !== null && ruleSkillDefId !== null) {
      // ① skill_def_id 精确
      if (anchorSkillDefId === ruleSkillDefId) matchBy = "skill_def_id"
    } else if (anchorSkillType !== null && ruleSkillType !== null) {
      // ② skill_type + 角色兜底
      if (anchorSkillType === ruleSkillType) matchBy = "skill_type"
    }
    if (matchBy === null) continue

    const guard = activeDefIdGuardOf(flat.rule)
    // 角色对齐：锚点声明了角色且规则有出战守卫 ⇒ 必须一致（不一致即不是同一角色，丢弃）；
    // 规则无守卫 ⇒ 保留但标 characterGuard=false（证据弱一档）。
    const characterGuard = guard !== null && entry.characterDefId !== null && guard === entry.characterDefId
    if (guard !== null && entry.characterDefId !== null && guard !== entry.characterDefId) continue

    const damageMin = typeof then.damage_min === "number" && Number.isFinite(then.damage_min) ? then.damage_min : null
    rules.push({
      ruleKey: flat.ruleKey,
      scope: flat.scope,
      ...(flat.phaseId !== undefined ? { phaseId: flat.phaseId } : {}),
      ...(flat.intentId !== undefined ? { intentId: flat.intentId } : {}),
      priority: flat.priority,
      actionCase: then.action_case,
      skillDefId: ruleSkillDefId,
      skillType: ruleSkillType,
      damageMin,
      kills: then.kills === true,
      matchBy,
      characterGuard,
      whenSummary: whenSummaryOf(flat.rule),
      reason: typeof flat.rule.reason === "string" ? flat.rule.reason : "",
    })
  }

  const damageMinValues = [...new Set(rules.map((r) => r.damageMin).filter((v): v is number => v !== null))].sort((a, b) => a - b)
  const maxDamageMin = damageMinValues.length > 0 ? damageMinValues[damageMinValues.length - 1]! : null
  const adoptedBy = rules.filter((r) => r.damageMin !== null || r.kills).map((r) => r.ruleKey)
  const anchorDamage = typeof entry.damage === "number" && Number.isFinite(entry.damage) ? entry.damage : null
  return {
    index: entry.index,
    characterDefId: entry.characterDefId ?? null,
    source: entry.source ?? null,
    damage: anchorDamage,
    skillType: anchorSkillType,
    anchorSkillDefId,
    status: entry.status ?? "ok",
    matchBy: rules.length === 0 ? "none" : rules[0]!.matchBy,
    ruleKeys: rules.map((r) => r.ruleKey),
    rules,
    ruleCount: rules.length,
    referenced: rules.length > 0,
    adopted: adoptedBy.length > 0,
    adoptedBy,
    damageMinValues,
    maxDamageMin,
    damageMinCoversAnchor: anchorDamage === null || maxDamageMin === null ? null : maxDamageMin <= anchorDamage,
    killsRuleKeys: rules.filter((r) => r.kills).map((r) => r.ruleKey),
  }
}

/**
 * 纯函数：计划树 × 锚点条目列表 → `AnchorLinkageV1`（P10 第一阶段读数）。
 *
 * `totals.adoptionRate` 的分母 = killMath 条目数；`0` 条 ⇒ `null`（**不得读作 0%**）。
 * `matchedRules` / `damageMinRules` / `killsRules` 为**去重规则数**（同一条规则被多条
 * 锚点断言命中只算一次）。
 */
export function computeAnchorPlanLinkage(
  plan: GamePlanV1,
  entries: readonly AnchorLinkageEntryInput[],
  opts: { computedAt?: string } = {},
): AnchorLinkageV1 {
  const flat = flattenPlanRules(plan)
  const computed = entries.map((e) => linkageEntryOf(e, plan))
  const matched = new Set<string>()
  for (const e of computed) for (const k of e.ruleKeys) matched.add(k)
  return {
    version: ANCHOR_LINKAGE_VERSION,
    computedAt: opts.computedAt ?? new Date().toISOString(),
    planId: typeof plan.planId === "string" ? plan.planId : null,
    entries: computed,
    totals: {
      killMathEntries: computed.length,
      referencedEntries: computed.filter((e) => e.referenced).length,
      adoptedEntries: computed.filter((e) => e.adopted).length,
      adoptionRate: computed.length > 0 ? computed.filter((e) => e.adopted).length / computed.length : null,
      rulesTotal: flat.length,
      matchedRules: matched.size,
      damageMinRules: flat.filter((f) => typeof f.rule.then?.damage_min === "number").length,
      killsRules: flat.filter((f) => f.rule.then?.kills === true).length,
    },
    notes: [
      "P10 第一阶段：纯读数，零判定变化——本字段不产生 issue/warning、不进 author 重试、不进 firstAttemptIssues。",
      "adopted=false 不是错误：策略有权不把某个锚点斩杀线写进规则。",
      "damageMinCoversAnchor 为 null = 锚点 damage 缺失或树中无 damage_min（不可读作 false）。",
      "匹配口径：then.skill_def_id 精确 → then.skill_type（规范化 normal→normal_attack / elemental→elemental_skill）+ when 的 self.active.defId 角色对齐（无守卫时 characterGuard=false）。",
    ],
  }
}

/** 从旁档的 killMath 取 linkage 输入（兼容旧旁档缺 `skillDefId`/`status` 增量键） */
export function linkageInputsOf(sidecar: Pick<AnchorAssertionsSidecar, "killMath">): AnchorLinkageEntryInput[] {
  return (sidecar.killMath ?? []).map((k) => ({
    index: k.index,
    characterDefId: k.characterDefId,
    source: k.source,
    damage: k.damage,
    skillType: k.skillType,
    skillDefId: k.skillDefId ?? null,
    status: k.status,
  }))
}

/**
 * IO 便利函数（**永不抛**）：把 `linkage` 追加进 `<out>.anchor-assertions.json`。
 *
 * 调用时机 = 三条起草路径**成功落盘之后**（此时计划才存在）：读不到计划（失败路径
 * 不落盘）或读不到锚点旁档（未用 `--anchor`）⇒ 静默 no-op。重写旁档是**纯追加**：
 * 除 `linkage` 外逐字段保留原旁档内容；JSON 键序会随 `{...sidecar, linkage}` 变化，
 * 语义不变（消费侧按键读）。
 *
 * 纪律：任何异常（文件缺失、JSON 破损、权限）都被吞掉并只打一行日志——
 * **不得**影响退出码、产物与判定（P10 第一阶段零判定变化）。
 */
export async function attachAnchorLinkage(
  out: string,
  opts: { onError?: (message: string) => void } = {},
): Promise<boolean> {
  const assertionsPath = `${out}.anchor-assertions.json`
  let sidecar: AnchorAssertionsSidecar
  let plan: GamePlanV1
  try {
    sidecar = JSON.parse(await readFile(assertionsPath, "utf-8")) as AnchorAssertionsSidecar
  } catch {
    return false // 未用 --anchor（或旁档缺失）：无事可做
  }
  try {
    plan = JSON.parse(await readFile(out, "utf-8")) as GamePlanV1
  } catch {
    return false // 起草失败不落盘：无声跳过（失败语义不变）
  }
  try {
    const linkage = computeAnchorPlanLinkage(plan, linkageInputsOf(sidecar))
    const merged: AnchorAssertionsSidecarWithLinkage = { ...sidecar, linkage }
    await writeFile(assertionsPath, `${JSON.stringify(merged, null, 2)}\n`, "utf-8")
    return true
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e)
    if (opts.onError !== undefined) opts.onError(message)
    else console.log(`[anchor-linkage] 联动读数未写入（不影响产物与判定）：${message}`)
    return false
  }
}
