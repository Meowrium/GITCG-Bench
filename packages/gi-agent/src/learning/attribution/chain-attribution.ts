// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L3 链层**纯函数层**（spec §2.3 / §2.5 / §4.3 / §6.2；提案 P-B §3）：
 * 链声明装载（三源 + declaration_mix 记账 + skipped 不静默丢）、milestone 谓词形态、
 * 锚点查找 `findChainAnchors`（state log 重放上的有序首次成立）、π 数学（add-α 平滑 /
 * log P 汇总 / 瓶颈步 / 一致性 gap）、报告模型与人读渲染。
 *
 * 本模块**不碰引擎**（macro-attribution 同构）：rollout 由调用方（`chain-probe.ts` +
 * CLI）预先把 π̂ / necessity / Sub / V_payoff 算好，本模块只做机械组装与读数渲染。
 * 唯一的外部依赖是 `evaluateWhenAll` 与 `exposeState`——两者都是纯函数
 * （谓词求值单语义来源，见提案 D3；纪律注记：attribution 不 import plan-oneshot 的
 * **cli/** 层，只 import 纯函数模块 `runtime/plan-oneshot/fields.js`）。
 *
 * 口径要点（提案 D1–D9；**W3.4-c 案②** 修订装载门口径）：
 * - **锚 = milestone 首次成立的条目**（不是 `(ordinal, round)`）：milestone_i 成立后才开始
 *   观测 milestone_{i+1}（串联有序）；锚不到 ⇒ 该步及之后 `anchor_unreached`，**不猜**。
 * - **装载门 per-step 宽容（W3.4-c 案②，2026-09-27）**：链内**至少 1 步**声明了 milestone
 *   （含空数组占位）⇒ 装载；缺谓词步只该步判 n/a（`anchor_unreached`）并进诊断
 *   `skipped_steps`，**不牵连全链**；链内**全部步**都没写 milestone ⇒ 仍整链 skip（理由照写）。
 *   与消费端 `findChainAnchors` 的 per-step 宽容**同口径**（旧口径 all-or-nothing 会让
 *   「前若干步有谓词、末步无谓词」的 LLM 链 3/3 被整链否决）。**装载成功 ≠ 全步锚到**。
 * - milestone 求值 ctx 走**离线下界口径**（flag 空 / `lastActionCase:"none"` /
 *   `actionsTakenThisTurn:0`），与 `plan-replay.ts` 的静态回放下界同源。
 * - n/a 一律机械触发（提案 D8 表），schema 里 n/a = `null`，**绝不写 0**。「缺声明」事实只落
 *   诊断键（`skipped_steps` / `declaration_mix` / `warnings`），**不新增 na_reason 枚举**。
 * - 归因读数是读数，不是强度证据（spec §七）。
 */

import { exposeState, type GameData, type GameState } from "@gi-tcg/core"

import {
  evaluateWhenAll,
  type PbViewState,
  type PlanFieldContext,
} from "../../runtime/plan-oneshot/fields.js"
import type { WhenConditionV1 } from "../../runtime/plan-oneshot/game-plan-v1.js"
import type { ForcingSummaryV1 } from "./types.js"
import type { ReplayEntry } from "./window-slices.js"

// ─────────────────────────────────────────────────────────────────────────────
// 1. 声明输入（三源统一形态）
// ─────────────────────────────────────────────────────────────────────────────

/** 链声明来源（契约 `declared_by` 的前三值；`mined` 不在本期装载范围）。 */
export type ChainDeclaredBy = "comboLine" | "intent_mesh" | "manual"

/**
 * 声明**作者** provenance（W3.4-c 附带项，2026-09-27）：`--chains` 文件条目可写
 * `declared_by: "manual" | "llm"`（缺省 `"manual"`，旧文件无此键 ⇒ 逐字节同旧口径）。
 *
 * 与装载口 `declared_by`（契约词表 `comboLine | intent_mesh | mined | manual`）**分列**：
 * 契约词表没有 `llm`，而 `types.ts` 的 `ChainAttributionV1` 本期契约零改动 ⇒ 作者身份落本字段
 * + `declaration_mix` 分账 + 诊断键 `declared_by_source`，**不**改契约、也**不**让 `llm` 冒充
 * `manual`（报告头两值并列印出，读者可分辨）。
 */
export type ChainDeclaredBySource = "manual" | "llm"

/** 里程碑谓词的求值时刻（提案 D4）：`after` = 行动结算后的下一本侧决策点（缺省）。 */
export type MilestoneAt = "before" | "after"

export interface ChainMilestoneInput {
  when: WhenConditionV1[]
  at?: MilestoneAt
}

export interface ChainStepDeclarationInput {
  step_index: number
  /** 声明动作词（`useSkill` / `playCard` / `switchActive` / `elementalTuning` / `declareEnd`） */
  action: string
  card_def_id: number | null
  skill_def_id: number | null
  /**
   * 该步的里程碑谓词。**可缺**（W3.4-c 案②）：缺 = 「该步未声明 milestone」（per-step n/a，
   * 不牵连全链）；空数组占位（`when: []`）装载时归一为同一形态（缺谓词步），但诊断 reason
   * 区分 `milestone_not_declared` / `milestone_placeholder_empty`。
   */
  milestone?: ChainMilestoneInput
}

/** 链声明统一输入（comboLine 旁档 / manual 文件 → 本形态）。 */
export interface ChainDeclarationInput {
  chain_id: string
  label: string
  declared_by: ChainDeclaredBy
  /** 作者 provenance（`manual` / `llm`）；`null` = 未标注（comboLine 旁档缺省，**不猜作者**） */
  declared_by_source: ChainDeclaredBySource | null
  steps: ChainStepDeclarationInput[]
  completeWhen?: WhenConditionV1[]
  /** horizon = 自上一锚点起的轮数（缺省 2，提案 D4） */
  completionWindow: number
  /** `declared` = 声明里写了 completionWindow；`default` = 取装载缺省（CLI --horizon-rounds） */
  completionWindowSource?: "declared" | "default"
}

/** 声明装载的跳过记录（**不静默丢**：进 warnings + 报告 `skipped_declarations`）。 */
export interface ChainSkip {
  chain_id: string
  label: string
  source: ChainDeclaredBy
  reason: string
}

/** 缺谓词步的机械原因（W3.4-c 案②；闭集，避免自由文本）。 */
export type ChainStepSkipReason = "milestone_not_declared" | "milestone_placeholder_empty"

/**
 * **步级**跳过记录（W3.4-c 案②）：装载链内的缺谓词步。
 *
 * 与 `ChainSkip`（整链 skip）分列：「缺声明」不是「链不可装载」——该步判 n/a
 * （`anchor_unreached`），**不牵连全链**、也不伪造谓词。
 */
export interface ChainStepSkip {
  chain_id: string
  step_index: number
  reason: ChainStepSkipReason
}

export interface ChainDeclarationMixV1 {
  combo_line_chains: number
  combo_line_steps: number
  manual_chains: number
  manual_steps: number
  /** 本期枚举占位、不装载（提案 D2） */
  intent_mesh_chains: number
  /** 整链 skip 条数（旧口径键，语义不变） */
  skipped: number
  /** W3.4-c 增量：装载链中 **≥1 步缺谓词**的条数（per-step 宽容装载的痕迹） */
  chains_with_partial_milestones: number
  /** W3.4-c 增量：按**作者 provenance** 分账的链/步数（`declared_by_source`；未标注者两边都不计） */
  declared_by_manual_chains: number
  declared_by_manual_steps: number
  declared_by_llm_chains: number
  declared_by_llm_steps: number
}

export interface ParsedChainDeclarations {
  chains: ChainDeclarationInput[]
  skipped: ChainSkip[]
  /** W3.4-c：装载链内的缺谓词步（步级 n/a；不牵连全链） */
  skipped_steps: ChainStepSkip[]
  declaration_mix: ChainDeclarationMixV1
  warnings: string[]
}

/** 缺省 horizon（轮） */
export const DEFAULT_COMPLETION_WINDOW = 2

const PLAN_CONDITION_OPS = new Set(["<=", ">=", "==", "!=", "<", ">"])

/**
 * 谓词校核结果：`placeholder: true` ⇔ 声明写了**空数组**（合法显式占位，语义 = 该步无里程碑）。
 * 调用方据此把该步按缺谓词步处理（进 `skipped_steps`，reason=`milestone_placeholder_empty`）。
 */
export type MilestoneWhenValidation =
  | { ok: true; when: WhenConditionV1[]; placeholder: boolean }
  | { ok: false; reason: string }

/**
 * 谓词形态的机械校核（装载期拒收畸形项 ⇒ 该链进 skipped，不猜语义）。
 *
 * **W3.4-c 案②（2026-09-27）**：空数组 = **合法显式占位**（语义 = 该步无里程碑，与 P-A 侧案①
 * 的 `milestone: { when: [], at: "after" }` 占位对齐）；非空数组的校核逻辑逐字不变。
 */
export function validateMilestoneWhen(raw: unknown): MilestoneWhenValidation {
  if (!Array.isArray(raw)) return { ok: false, reason: "milestone.when 必须是数组" }
  if (raw.length === 0) {
    // 显式占位：不拒收，但也不当谓词用（调用方按缺谓词步处理，reason=milestone_placeholder_empty）
    return { ok: true, when: [], placeholder: true }
  }
  const when: WhenConditionV1[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null
    if (item === null || typeof item !== "object") {
      return { ok: false, reason: `milestone.when[${i}] 不是对象` }
    }
    if (Array.isArray((item as { anyOf?: unknown }).anyOf)) {
      const members = (item as { anyOf: unknown[] }).anyOf
      if (members.length === 0) return { ok: false, reason: `milestone.when[${i}].anyOf 为空数组` }
      for (let j = 0; j < members.length; j++) {
        const reason = validateSimpleCondition(members[j], `milestone.when[${i}].anyOf[${j}]`)
        if (reason !== null) return { ok: false, reason }
      }
      when.push(item as unknown as WhenConditionV1)
      continue
    }
    const reason = validateSimpleCondition(item, `milestone.when[${i}]`)
    if (reason !== null) return { ok: false, reason }
    when.push(item as unknown as WhenConditionV1)
  }
  return { ok: true, when, placeholder: false }
}

function validateSimpleCondition(item: unknown, path: string): string | null {
  if (item === null || typeof item !== "object") return `${path} 不是对象`
  const c = item as { field?: unknown; op?: unknown; value?: unknown }
  if (typeof c.field !== "string" || c.field.length === 0) return `${path}.field 缺失或非字符串`
  if (typeof c.op !== "string" || !PLAN_CONDITION_OPS.has(c.op)) {
    return `${path}.op 非法（${JSON.stringify(c.op)}；合法 = ${[...PLAN_CONDITION_OPS].join("/")}）`
  }
  const kind = typeof c.value
  if (kind !== "number" && kind !== "string" && kind !== "boolean") {
    return `${path}.value 必须是 number|string|boolean（收到 ${kind}）`
  }
  return null
}

// ── 源 1：`--assertions` 旁档的 comboLines（P-A 扩展后的 steps[].milestone）─────

/**
 * 锚点旁档 `comboLines[]` 的结构（镜像 `run-macro-attribution.ts` 的
 * `AnchorComboLineLike`，增量腿 = `steps[].milestone` / `completeWhen` / `completionWindow`）。
 */
export interface ChainComboLineLike {
  index?: number
  name?: string
  steps?: Array<{
    action?: string
    cardDefId?: number | null
    skillDefId?: number | null
    discountSourceDefIds?: number[]
    /** P-A 扩展键：该步完成的里程碑谓词 */
    milestone?: { when?: unknown; at?: unknown }
  }>
  /** 链级完成谓词（可选；缺省 = 末步 milestone） */
  completeWhen?: unknown
  completionWindow?: unknown
}

export function chainIdOfComboLine(index: number, name: string): string {
  return `combo:${index}:${name}`
}

/**
 * comboLines → 链声明（**W3.4-c 案②：per-step 宽容**，与消费端 `findChainAnchors` 同口径）。
 *
 * - 链内**至少 1 步**声明了 milestone（含空数组占位）⇒ **装载**；缺谓词步只该步判 n/a
 *   （`anchor_unreached`）并进 `skipped_steps`，**不牵连全链**、绝不伪造谓词；
 * - 链内**全部步**都没写 milestone ⇒ 仍**整链 skip**（P-A 扩展前的旧旁档，理由照写）；
 * - 谓词**畸形**（非空但形态非法）⇒ 仍整链 skip（不猜语义；非空数组校核逻辑不变）；
 * - `declared_by_source` 对 comboLine 源恒 `null`（旁档不写作者，**不猜**）。
 *
 * 身份口径与 L2 折叠同源：`skillDefId` ⇒ `useSkill#<id>`；只有 `cardDefId` ⇒ `playCard#<id>`
 * （与轨迹落点的 defId 腿同域，L3 的谓词锚定不依赖该身份，身份只用于 necessity 的候选匹配）。
 */
export function chainInputsOfComboLines(
  lines: readonly ChainComboLineLike[],
  declaredBy: ChainDeclaredBy = "comboLine",
  defaultCompletionWindow: number = DEFAULT_COMPLETION_WINDOW,
): { chains: ChainDeclarationInput[]; skipped: ChainSkip[]; skipped_steps: ChainStepSkip[] } {
  const chains: ChainDeclarationInput[] = []
  const skipped: ChainSkip[] = []
  const skippedSteps: ChainStepSkip[] = []
  lines.forEach((line, fallbackIndex) => {
    const index = typeof line.index === "number" ? line.index : fallbackIndex
    const name = typeof line.name === "string" && line.name.length > 0 ? line.name : `chain-${index}`
    const chainId = declaredBy === "comboLine" ? chainIdOfComboLine(index, name) : `${declaredBy}:${index}:${name}`
    const rawSteps = Array.isArray(line.steps) ? line.steps : []
    if (rawSteps.length === 0) {
      skipped.push({ chain_id: chainId, label: name, source: declaredBy, reason: "无 steps[]" })
      return
    }
    const steps: ChainStepDeclarationInput[] = []
    const stepSkips: ChainStepSkip[] = []
    let declaredMilestones = 0
    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i]!
      const milestone = raw.milestone
      const skillDefId = typeof raw.skillDefId === "number" ? raw.skillDefId : null
      const cardDefId = typeof raw.cardDefId === "number" ? raw.cardDefId : null
      const action = typeof raw.action === "string" && raw.action.length > 0 ? raw.action : "action"
      if (milestone === undefined || milestone === null) {
        // 缺谓词步：装载但该步判 n/a（不牵连全链）
        steps.push({ step_index: i, action, card_def_id: cardDefId, skill_def_id: skillDefId })
        stepSkips.push({ chain_id: chainId, step_index: i, reason: "milestone_not_declared" })
        continue
      }
      const validated = validateMilestoneWhen(milestone.when)
      if (!validated.ok) {
        skipped.push({ chain_id: chainId, label: name, source: declaredBy, reason: `第 ${i} 步 ${validated.reason}` })
        return
      }
      declaredMilestones++
      if (validated.placeholder) {
        // 空数组 = 合法显式占位 ⇒ 该步同样按缺谓词步处理（否则会变成「恒真谓词」）
        steps.push({ step_index: i, action, card_def_id: cardDefId, skill_def_id: skillDefId })
        stepSkips.push({ chain_id: chainId, step_index: i, reason: "milestone_placeholder_empty" })
        continue
      }
      const at = milestone.at === "before" || milestone.at === "after" ? milestone.at : undefined
      steps.push({
        step_index: i,
        action,
        card_def_id: cardDefId,
        skill_def_id: skillDefId,
        ...(at !== undefined ? { milestone: { when: validated.when, at } } : { milestone: { when: validated.when } }),
      })
    }
    if (declaredMilestones === 0) {
      skipped.push({
        chain_id: chainId,
        label: name,
        source: declaredBy,
        reason: `全部 ${rawSteps.length} 步均无 milestone（P-A 扩展前的旧旁档 ⇒ 无法做状态锚定；不猜）`,
      })
      return
    }
    const completeWhenValidated = line.completeWhen === undefined ? null : validateMilestoneWhen(line.completeWhen)
    if (completeWhenValidated !== null && !completeWhenValidated.ok) {
      skipped.push({ chain_id: chainId, label: name, source: declaredBy, reason: `completeWhen 非法：${completeWhenValidated.reason}` })
      return
    }
    const declaredWindow = typeof line.completionWindow === "number" && Number.isFinite(line.completionWindow)
    const window = declaredWindow
      ? Math.max(1, Math.floor(line.completionWindow as number))
      : Math.max(1, Math.floor(defaultCompletionWindow))
    chains.push({
      completionWindowSource: declaredWindow ? "declared" : "default",
      chain_id: chainId,
      label: name,
      declared_by: declaredBy,
      declared_by_source: null,
      steps,
      // 空占位 completeWhen = 显式「无链级完成谓词」⇒ 不落键（与缺省同形；链级完成判据仍走谓词前缀）
      ...(completeWhenValidated !== null && completeWhenValidated.ok && !completeWhenValidated.placeholder
        ? { completeWhen: completeWhenValidated.when }
        : {}),
      completionWindow: window,
    })
    skippedSteps.push(...stepSkips)
  })
  return { chains, skipped, skipped_steps: skippedSteps }
}

// ── 源 3：`--chains <file>` 人工链（首选端到端验证路径，零 LLM）─────────────────

/** manual 文件装载形态：裸数组 或 `{ chains: [...] }`。 */
export function parseManualChainsFile(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  if (raw !== null && typeof raw === "object" && Array.isArray((raw as { chains?: unknown }).chains)) {
    return (raw as { chains: unknown[] }).chains
  }
  throw new Error("--chains 文件必须是裸数组或 {chains:[…]} 形态")
}

/** `--chains` 条目的 `declared_by` 解析：`undefined`/`null` ⇒ 缺省 `manual`（旧文件逐字节同旧口径）。 */
function parseDeclaredBySource(
  raw: unknown,
): { ok: true; value: ChainDeclaredBySource } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: "manual" }
  if (raw === "manual" || raw === "llm") return { ok: true, value: raw }
  return { ok: false, reason: `declared_by 非法（${JSON.stringify(raw)}；合法 = manual/llm）` }
}

export function chainInputsOfManual(
  raw: readonly unknown[],
  declaredBy: ChainDeclaredBy = "manual",
  defaultCompletionWindow: number = DEFAULT_COMPLETION_WINDOW,
): { chains: ChainDeclarationInput[]; skipped: ChainSkip[]; skipped_steps: ChainStepSkip[] } {
  const chains: ChainDeclarationInput[] = []
  const skipped: ChainSkip[] = []
  const skippedSteps: ChainStepSkip[] = []
  raw.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object") {
      skipped.push({ chain_id: `${declaredBy}:${index}`, label: "", source: declaredBy, reason: "条目不是对象" })
      return
    }
    const e = entry as {
      chain_id?: unknown
      label?: unknown
      declared_by?: unknown
      steps?: unknown
      completeWhen?: unknown
      completionWindow?: unknown
    }
    const label = typeof e.label === "string" && e.label.length > 0 ? e.label : `manual-chain-${index}`
    const chainId = typeof e.chain_id === "string" && e.chain_id.length > 0 ? e.chain_id : `${declaredBy}:${index}:${label}`
    // provenance 透传（W3.4-c 附带项）：文件内 `declared_by` 不再被静默忽略
    const provenance = parseDeclaredBySource(e.declared_by)
    if (!provenance.ok) {
      skipped.push({ chain_id: chainId, label, source: declaredBy, reason: provenance.reason })
      return
    }
    const rawSteps = Array.isArray(e.steps) ? (e.steps as unknown[]) : []
    if (rawSteps.length === 0) {
      skipped.push({ chain_id: chainId, label, source: declaredBy, reason: "无 steps[]" })
      return
    }
    const steps: ChainStepDeclarationInput[] = []
    const stepSkips: ChainStepSkip[] = []
    let declaredMilestones = 0
    for (let i = 0; i < rawSteps.length; i++) {
      const s = rawSteps[i] as {
        step_index?: unknown
        action?: unknown
        card_def_id?: unknown
        skill_def_id?: unknown
        milestone?: { when?: unknown; at?: unknown }
      } | null
      if (s === null || typeof s !== "object") {
        skipped.push({ chain_id: chainId, label, source: declaredBy, reason: `第 ${i} 步不是对象` })
        return
      }
      const skillDefId = typeof s.skill_def_id === "number" ? s.skill_def_id : null
      const cardDefId = typeof s.card_def_id === "number" ? s.card_def_id : null
      if (skillDefId === null && cardDefId === null && typeof s.action !== "string") {
        skipped.push({ chain_id: chainId, label, source: declaredBy, reason: `第 ${i} 步既无 skill_def_id / card_def_id 也无 action` })
        return
      }
      const stepIndex = typeof s.step_index === "number" ? s.step_index : i
      const action = typeof s.action === "string" && s.action.length > 0 ? s.action : "action"
      if (s.milestone === undefined || s.milestone === null) {
        // 缺谓词步：装载但该步判 n/a（不牵连全链）
        steps.push({ step_index: stepIndex, action, card_def_id: cardDefId, skill_def_id: skillDefId })
        stepSkips.push({ chain_id: chainId, step_index: stepIndex, reason: "milestone_not_declared" })
        continue
      }
      const validated = validateMilestoneWhen(s.milestone.when)
      if (!validated.ok) {
        skipped.push({ chain_id: chainId, label, source: declaredBy, reason: `第 ${i} 步 ${validated.reason}` })
        return
      }
      declaredMilestones++
      if (validated.placeholder) {
        steps.push({ step_index: stepIndex, action, card_def_id: cardDefId, skill_def_id: skillDefId })
        stepSkips.push({ chain_id: chainId, step_index: stepIndex, reason: "milestone_placeholder_empty" })
        continue
      }
      const at = s.milestone.at === "before" || s.milestone.at === "after" ? s.milestone.at : undefined
      steps.push({
        step_index: stepIndex,
        action,
        card_def_id: cardDefId,
        skill_def_id: skillDefId,
        ...(at !== undefined ? { milestone: { when: validated.when, at } } : { milestone: { when: validated.when } }),
      })
    }
    if (declaredMilestones === 0) {
      skipped.push({
        chain_id: chainId,
        label,
        source: declaredBy,
        reason: `全部 ${rawSteps.length} 步均无 milestone（无法锚定；不猜）`,
      })
      return
    }
    const completeWhenValidated = e.completeWhen === undefined ? null : validateMilestoneWhen(e.completeWhen)
    if (completeWhenValidated !== null && !completeWhenValidated.ok) {
      skipped.push({ chain_id: chainId, label, source: declaredBy, reason: `completeWhen 非法：${completeWhenValidated.reason}` })
      return
    }
    const declaredWindow = typeof e.completionWindow === "number" && Number.isFinite(e.completionWindow)
    const window = declaredWindow
      ? Math.max(1, Math.floor(e.completionWindow as number))
      : Math.max(1, Math.floor(defaultCompletionWindow))
    chains.push({
      completionWindowSource: declaredWindow ? "declared" : "default",
      chain_id: chainId,
      label,
      declared_by: declaredBy,
      declared_by_source: provenance.value,
      steps,
      ...(completeWhenValidated !== null && completeWhenValidated.ok && !completeWhenValidated.placeholder
        ? { completeWhen: completeWhenValidated.when }
        : {}),
      completionWindow: window,
    })
    skippedSteps.push(...stepSkips)
  })
  return { chains, skipped, skipped_steps: skippedSteps }
}

/**
 * 统一装载入口（三源 → 一致形态）。
 *
 * `intent_mesh` 本期**只枚举占位、不装载**（提案 D2）：调用方传 `intentMeshCount` 只进
 * `declaration_mix` 记账，不产链、也不静默当成 0 条声明。
 */
export function parseChainDeclarations(input: {
  comboLines?: readonly ChainComboLineLike[]
  manualRaw?: unknown
  intentMeshChains?: number
  /** 声明未写 completionWindow 时的缺省 horizon（CLI --horizon-rounds） */
  defaultCompletionWindow?: number
}): ParsedChainDeclarations {
  const comboLines = input.comboLines ?? []
  const fallbackWindow = input.defaultCompletionWindow ?? DEFAULT_COMPLETION_WINDOW
  const combo = chainInputsOfComboLines(comboLines, "comboLine", fallbackWindow)
  const manualRaw = input.manualRaw
  const manual =
    manualRaw === undefined || manualRaw === null
      ? { chains: [] as ChainDeclarationInput[], skipped: [] as ChainSkip[], skipped_steps: [] as ChainStepSkip[] }
      : chainInputsOfManual(parseManualChainsFile(manualRaw), "manual", fallbackWindow)
  const warnings: string[] = []
  for (const s of combo.skipped) warnings.push(`声明 comboLine「${s.label}」无法装载：${s.reason}`)
  for (const s of manual.skipped) warnings.push(`声明 manual 链「${s.label}」无法装载：${s.reason}`)
  const allChains = [...combo.chains, ...manual.chains]
  const skippedSteps = [...combo.skipped_steps, ...manual.skipped_steps]
  const labelOf = new Map(allChains.map((c) => [c.chain_id, c.label]))
  for (const s of skippedSteps) {
    const label = labelOf.get(s.chain_id) ?? s.chain_id
    warnings.push(
      `声明链「${label}」第 ${s.step_index} 步缺谓词（${s.reason}）⇒ 该步锚 n/a（anchor_unreached），不牵连全链；` +
        `装载成功 ≠ 全步锚到`,
    )
  }
  const intentMeshChains = Math.max(0, Math.floor(input.intentMeshChains ?? 0))
  if (intentMeshChains > 0) {
    warnings.push(
      `intent_mesh 源本期仅枚举占位、不装载（声明 ${intentMeshChains} 条被忽略；提案 D2 的装载口留空）`,
    )
  }
  const steps = (list: readonly ChainDeclarationInput[]) => list.reduce((a, c) => a + c.steps.length, 0)
  const byProvenance = (src: ChainDeclaredBySource) => allChains.filter((c) => c.declared_by_source === src)
  const partial = allChains.filter((c) => c.steps.some((s) => s.milestone === undefined))
  const manualSource = byProvenance("manual")
  const llmSource = byProvenance("llm")
  return {
    chains: allChains,
    skipped: [...combo.skipped, ...manual.skipped],
    skipped_steps: skippedSteps,
    declaration_mix: {
      combo_line_chains: combo.chains.length,
      combo_line_steps: steps(combo.chains),
      manual_chains: manual.chains.length,
      manual_steps: steps(manual.chains),
      intent_mesh_chains: intentMeshChains,
      skipped: combo.skipped.length + manual.skipped.length,
      chains_with_partial_milestones: partial.length,
      declared_by_manual_chains: manualSource.length,
      declared_by_manual_steps: steps(manualSource),
      declared_by_llm_chains: llmSource.length,
      declared_by_llm_steps: steps(llmSource),
    },
    warnings,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. 里程碑求值（单一语义来源 = evaluateWhenAll）与锚点查找
// ─────────────────────────────────────────────────────────────────────────────

/** `findChainAnchors` 的注入依赖（纯函数；单测可给 fake expose）。 */
export interface ChainAnchorDeps {
  /** GameState → 玩家视角 State（缺省 = `@gi-tcg/core` 的 `exposeState`） */
  expose: (side: 0 | 1, state: GameState) => PbViewState
  gameData: GameData
  /** 本侧真行动决策点的条目下标（可选；给了才能算链起点 s₀ / 里程碑段归属） */
  sideDecisionEntryIndices?: readonly number[]
}

export function defaultChainAnchorDeps(gameData: GameData): ChainAnchorDeps {
  return { expose: (side, state) => exposeState(side, state), gameData }
}

/**
 * milestone 求值的字段上下文（**离线下界口径**）：`plan.flag.*` / `plan.turnFlag.*` 空集、
 * `lastActionCase:"none"`、`actionsTakenThisTurn:0`、`skillUsedThisTurn`/`cardPlayedThisTurn`
 * 空集 —— 与 `plan-replay.ts` 的静态回放同一列（引用这些字段的里程碑读数偏保守）。
 */
const NO_FLAGS: ReadonlySet<string> = new Set<string>()
const NO_SKILLS: ReadonlySet<"normal_attack" | "elemental_skill" | "burst"> = new Set()
const NO_CARDS: ReadonlySet<number> = new Set<number>()

export function milestoneFieldContext(
  side: 0 | 1,
  view: PbViewState,
  gameData: GameData,
): PlanFieldContext {
  return {
    state: view,
    side,
    phaseId: null,
    actionsTakenThisTurn: 0,
    gameData,
    gameFlags: NO_FLAGS,
    turnFlags: NO_FLAGS,
    lastActionCase: "none",
    skillUsedThisTurn: NO_SKILLS,
    cardPlayedThisTurn: NO_CARDS,
  }
}

/** 在**某种局面**上求值里程碑（单语义来源：`evaluateWhenAll`）。 */
export function milestoneHolds(
  when: readonly WhenConditionV1[] | undefined,
  side: 0 | 1,
  state: GameState,
  deps: ChainAnchorDeps,
): boolean {
  if (!when || when.length === 0) return false
  const view = deps.expose(side, state)
  return evaluateWhenAll(when, milestoneFieldContext(side, view, deps.gameData))
}

export interface ChainAnchorRowV1 {
  step_index: number
  /** milestone 首次成立的条目下标（**未过滤** canResume；语义锚） */
  entry_index: number | null
  /** 可续打落点 = 首个 canResume 条目（≥ 语义锚）；rollout 从它起 */
  resume_entry_index: number | null
  round: number | null
  phase: string | null
  /** canResume 过滤让语义锚前移了几个条目（0 = 锚点本身即可续打） */
  resume_delta_entries: number | null
  anchored: boolean
  na_reason: string | null
}

export interface ChainAnchorSearchResult {
  anchors: ChainAnchorRowV1[]
  /** 链起点 s₀：首锚之前的最后一个本侧决策点（无决策点信息时为 null） */
  start_entry_index: number | null
  /** 自第 1 步起**连续**锚到的步数（= 最长锚定前缀） */
  anchored_prefix: number
  /** 锚到的步数（可含前缀之后的步；理论上不会 > prefix，保留供诊断） */
  matched_steps: number
  warnings: string[]
}

/** 首个 canResume 条目下标（≥ fromIndex；无则 null）。 */
export function resolveResumeEntry(
  entries: readonly ReplayEntry[],
  fromIndex: number,
): number | null {
  for (let i = Math.max(0, fromIndex); i < entries.length; i++) {
    if (entries[i]!.canResume) return i
  }
  return null
}

/** 首个满足 `pred` 的条目下标（≥ fromIndex；无则 -1）。 */
function firstIndexAtOrAfter(
  entries: readonly ReplayEntry[],
  fromIndex: number,
  pred: (entry: ReplayEntry, index: number) => boolean,
): number {
  for (let i = Math.max(0, fromIndex); i < entries.length; i++) {
    if (pred(entries[i]!, i)) return i
  }
  return -1
}

/**
 * 锚点查找（提案 D1/D3）：按序找 milestone_i **首次成立**的条目。
 *
 * - **串联有序**：milestone_i 成立（锚定）之后才开始观测 milestone_{i+1}（游标含锚条目本身
 *   ⇒ 同一局面同时满足两个里程碑时按"已成立"读，不跳过）；
 * - 某步锚不到 ⇒ 该步及之后全部 `anchor_unreached`（**不猜**、不继续向后扫描）；
 * - 语义锚（首次成立条目）与**可续打落点**（首个 canResume ≥ 语义锚）分开记：
 *   rollout 必须从 canResume 暂停点起（引擎续打约定），两者差异如实进报告；
 * - 语义锚不可续打（其后无 canResume 条目）⇒ 记 `anchor_unreached` + warning 说明机械原因
 *   （D8 表无独立行，故不新增 na_reason 值）。
 */
export function findChainAnchors(
  entries: readonly ReplayEntry[],
  chain: ChainDeclarationInput,
  side: 0 | 1,
  deps: ChainAnchorDeps,
): ChainAnchorSearchResult {
  const warnings: string[] = []
  const anchors: ChainAnchorRowV1[] = []
  let cursor = 0
  let prefixOpen = true
  for (const step of chain.steps) {
    if (!prefixOpen) {
      anchors.push({
        step_index: step.step_index,
        entry_index: null,
        resume_entry_index: null,
        round: null,
        phase: null,
        resume_delta_entries: null,
        anchored: false,
        na_reason: "anchor_unreached",
      })
      continue
    }
    const when = step.milestone?.when
    if (!when || when.length === 0) {
      warnings.push(`链 ${chain.chain_id} 步 ${step.step_index} 无 milestone 谓词 ⇒ 无法锚定（anchor_unreached）`)
      anchors.push({
        step_index: step.step_index,
        entry_index: null,
        resume_entry_index: null,
        round: null,
        phase: null,
        resume_delta_entries: null,
        anchored: false,
        na_reason: "anchor_unreached",
      })
      prefixOpen = false
      continue
    }
    const found = firstIndexAtOrAfter(entries, cursor, (entry) =>
      milestoneHolds(when, side, entry.state, deps),
    )
    if (found < 0) {
      anchors.push({
        step_index: step.step_index,
        entry_index: null,
        resume_entry_index: null,
        round: null,
        phase: null,
        resume_delta_entries: null,
        anchored: false,
        na_reason: "anchor_unreached",
      })
      prefixOpen = false
      continue
    }
    const resume = resolveResumeEntry(entries, found)
    const entry = entries[found]!
    if (resume === null) {
      warnings.push(
        `链 ${chain.chain_id} 步 ${step.step_index} 的语义锚 #${found} 之后无 canResume 暂停点 ⇒ 无法作为 rollout 起点（记 anchor_unreached）`,
      )
      anchors.push({
        step_index: step.step_index,
        entry_index: found,
        resume_entry_index: null,
        round: entry.state.roundNumber,
        phase: entry.state.phase,
        resume_delta_entries: null,
        anchored: false,
        na_reason: "anchor_unreached",
      })
      prefixOpen = false
      continue
    }
    anchors.push({
      step_index: step.step_index,
      entry_index: found,
      resume_entry_index: resume,
      round: entry.state.roundNumber,
      phase: entry.state.phase,
      resume_delta_entries: resume - found,
      anchored: true,
      na_reason: null,
    })
    cursor = found
  }
  const anchoredPrefix = (() => {
    let n = 0
    for (const a of anchors) {
      if (!a.anchored) break
      n++
    }
    return n
  })()
  const firstAnchored = anchors.find((a) => a.anchored && a.entry_index !== null) ?? null
  let startEntryIndex: number | null = null
  if (firstAnchored !== null && deps.sideDecisionEntryIndices !== undefined) {
    const before = deps.sideDecisionEntryIndices.filter((i) => i < firstAnchored.entry_index!)
    startEntryIndex = before.length > 0 ? before[before.length - 1]! : null
    if (startEntryIndex === null) {
      warnings.push(
        `链 ${chain.chain_id} 首锚 #${firstAnchored.entry_index} 之前没有本侧决策点 ⇒ 链起点 s₀ 缺失（π_1 / V_payoff 的参照状态不可定）`,
      )
    }
  }
  return {
    anchors,
    start_entry_index: startEntryIndex,
    anchored_prefix: anchoredPrefix,
    matched_steps: anchors.filter((a) => a.anchored).length,
    warnings,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. π 数学（spec §2.3 / §2.5 / §6.2）
// ─────────────────────────────────────────────────────────────────────────────

/** add-α 平滑常数（spec §2.3：「π_i 接近 0 或 1 时用 add-α 平滑（α=0.5 起）」）。 */
export const DEFAULT_PI_ALPHA = 0.5

/**
 * add-α 平滑：`π̂ = (s + α) / (n + 2α)`。
 *
 * - n = 0 ⇒ 无样本，抛错（调用方必须先判 `rollouts > 0`；**不发明读数**）；
 * - 边界：s=0 ⇒ `α/(n+2α)`（**不是 0**，因为 0 会让 log P 发散而不可比）；s=n ⇒ `(n+α)/(n+2α)`（不是 1）。
 */
export function smoothPi(successes: number, rollouts: number, alpha: number = DEFAULT_PI_ALPHA): number {
  if (!Number.isInteger(rollouts) || rollouts <= 0) {
    throw new Error(`smoothPi: rollouts must be a positive integer, got ${String(rollouts)}`)
  }
  if (!Number.isInteger(successes) || successes < 0 || successes > rollouts) {
    throw new Error(`smoothPi: successes must be an integer in [0, ${rollouts}], got ${String(successes)}`)
  }
  if (!(alpha >= 0)) {
    throw new Error(`smoothPi: alpha must be >= 0, got ${String(alpha)}`)
  }
  return (successes + alpha) / (rollouts + 2 * alpha)
}

/** log π（π 必须 > 0；add-α 保证这一点。非法输入抛错，不返回 -Infinity）。 */
export function logPi(pi: number): number {
  if (!(pi > 0)) throw new Error(`logPi: pi must be > 0 (add-α 平滑后的读数), got ${String(pi)}`)
  return Math.log(pi)
}

/** Σ log π_i；任一步为 n/a（null）⇒ 整链 n/a（null），**不用 0 顶替**。 */
export function logPChain(piValues: ReadonlyArray<number | null>): number | null {
  if (piValues.length === 0) return null
  let sum = 0
  for (const pi of piValues) {
    if (pi === null) return null
    sum += logPi(pi)
  }
  return sum
}

/** CI 半宽 `(hi − lo) / 2`。 */
export function ciHalfWidth(ci: readonly [number, number]): number {
  return (ci[1] - ci[0]) / 2
}

/** π_i 的 CI 半宽是否超容忍（提案 D8 的 `ci_too_wide`；缺省 25pp）。 */
export const DEFAULT_PI_CI_TOL = 0.25

export function piCiTooWide(
  ci: readonly [number, number] | null,
  tol: number = DEFAULT_PI_CI_TOL,
): boolean {
  if (ci === null) return true
  return ciHalfWidth(ci) > tol
}

/**
 * 瓶颈步 = `argmax(necessity × irreplaceability)`（spec §4.3）。
 *
 * - necessity 或 irreplaceability 为 n/a 的步**不参与**（n/a 不是 0）；
 * - 全 n/a ⇒ null；
 * - 并列取 **step_index 最小者**（确定性，报告里可复现）。
 */
export function bottleneckStep(
  rows: ReadonlyArray<{ step_index: number; necessity: number | null; irreplaceability: number | null }>,
): number | null {
  let best: { step_index: number; score: number } | null = null
  for (const row of rows) {
    if (row.necessity === null || row.irreplaceability === null) continue
    const score = row.necessity * row.irreplaceability
    if (best === null || score > best.score || (score === best.score && row.step_index < best.step_index)) {
      best = { step_index: row.step_index, score }
    }
  }
  return best === null ? null : best.step_index
}

/**
 * L3 一致性机检（提案 D7）：`log P̂_holistic − Σ log π̂_i`。
 *
 * 两侧任一为 n/a ⇒ null（机检本身 n/a）；超联合 CI ⇒ warning（**不阻断**）。
 */
export function chainConsistencyGap(
  logPHolistic: number | null,
  logPPerStep: number | null,
): number | null {
  if (logPHolistic === null || logPPerStep === null) return null
  return logPHolistic - logPPerStep
}

/** 一致性 gap 是否超容忍（缺省 = 联合 CI 半宽之和；无从算 CI 时用 0.5 作宽口径告警阈值）。 */
export function consistencyGapExceeds(gap: number | null, tolerance: number): boolean {
  if (gap === null) return false
  return Math.abs(gap) > tolerance
}

/** n/a 占比（机械读数；进报告头护栏）。 */
export function naShare(flags: ReadonlyArray<boolean>): number {
  if (flags.length === 0) return 0
  return flags.filter(Boolean).length / flags.length
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. 报告模型（纯层只定义**诊断键**；契约键由 CLI 的 ChainAttributionReportV1 落）
// ─────────────────────────────────────────────────────────────────────────────

/** 逐决策点候选身份台账（necessity / Sub 的落点依据）。 */
export interface ChainDecisionPointRowV1 {
  step_index: number
  entry_index: number | null
  round: number | null
  /** 该决策点的合法候选总数（引擎 slate 里 validity=VALID 的候选） */
  candidates_total: number | null
  /** 身份可解析的候选数（`candidateIdentityOf` 非 null） */
  candidates_resolved: number | null
  target_in_candidates: boolean
  na_reason: string | null
}

export interface ChainStepDiagnosticV1 {
  step_index: number
  action: string
  identity: string
  milestone_at: MilestoneAt
  anchor_entry_index: number | null
  anchor_resume_entry_index: number | null
  anchor_round: number | null
  /** 里程碑段归属（渲染用）：`#<from>→#<to>` */
  milestone_segment: string | null
  na: boolean
  na_reasons: string[]
  pi_raw: number | null
  pi_successes: number | null
  pi_rollouts: number | null
  /** π̂ 的 seed-batch bootstrap 95% CI（= 报告契约 `pi_i_ci95` 的来源；pi_i 为 n/a 时报告里印 null） */
  pi_ci95: [number, number] | null
  pi_ci_half_width: number | null
  /** 实际使用的 seed-batch 大小（< 配置值 = 回落逐种子；K 小 ⇒ CI 可能退化零宽，读数要留意） */
  pi_ci_batch_size: number | null
  log_pi: number | null
  decision_entry_index: number | null
  decision_round: number | null
  candidates_total: number | null
  candidates_resolved: number | null
  p_a: number | null
  p_b: number | null
  /** 步级读数（同一 rollout 的副产品，信息不压缩） */
  p_a_step: number | null
  p_b_step: number | null
  paired_diff: number | null
  paired_diff_ci95: [number, number] | null
  ref_pick_rate: number | null
  substitutes: number
  keeps: string[]
  sub_misses: Record<string, number>
  tau_sub: number | null
  sub_rollouts_per_candidate: number | null
  forcing: ForcingSummaryV1
  elapsed_ms: number | null
}

/** 逐局锚点扫描行（选局策略的输入）。 */
export interface ChainGameScanRow {
  game_dir: string
  side: 0 | 1 | null
  seed: number | null
  entries: number
  anchored_prefix: number
  matched_steps: number
  start_entry_index: number | null
  anchors: Array<{ step_index: number; entry_index: number | null; resume_entry_index: number | null; anchored: boolean }>
}

export interface ChainConsistencyCheckV1 {
  /** 从 s₀ 起的全链完成率（holistic，π_ref 自然打） */
  holistic_completion_rate: number | null
  holistic_ci95: [number, number] | null
  log_p_holistic: number | null
  log_p_per_step: number | null
  gap: number | null
  tolerance: number
  pass: boolean | null
  na_reason: string | null
  notes: string[]
}

export interface ChainMirrorCheckV1 {
  /** 镜像局（同种子、相反 side；数据集无同种子对时 = 相邻的相反 side 兄弟局）的目录名 */
  pair_game: string | null
  pair_seed: number | null
  chosen_seed: number | null
  chosen_side: 0 | 1
  pair_side: 0 | 1 | null
  /** 是否为**严格**同种子镜像对（false ⇒ 只是 side 互换的兄弟局，反对称检验不可用） */
  same_seed: boolean
  /** 镜像局上同一声明链的锚定前缀（机械读数） */
  pair_anchored_prefix: number | null
  /** v_payoff 反对称 / π_i 近似不变的**完整**镜像检验本轮是否跑了 */
  status: "anchor_only" | "not_run"
  note: string
}

export interface ChainGuardrailsV1 {
  rollouts_per_pi: number
  sub_rollouts_per_candidate: number
  paired_seed_set: string
  ref_policy: string
  batch_size: number
  bootstrap_iterations: number
  horizon_rounds: number | null
  /** horizon 的来源（声明 completionWindow vs CLI 缺省回退） */
  horizon_source: string
  pi_ci_tol: number
  sub_threshold: number | null
  sub_threshold_source: string
  pi_alpha: number
  /** CI 口径注记（退化零宽 ≠ 精度证明） */
  ci_note: string
  na_share: number
  na_reasons: string[]
  /** spec §七：归因读数不是强度证据 */
  discipline: string
}

export interface ChainDiagnosticsV1 {
  generated_at: string
  run_dir: string
  assertions_path: string | null
  chains_path: string | null
  game_selection: { strategy: string; chosen: string; reason: string }
  chain_selection: { strategy: string; chosen: string; reason: string }
  games: ChainGameScanRow[]
  declaration_mix: ChainDeclarationMixV1 & {
    combo_line_source_path: string | null
    manual_source_path: string | null
  }
  skipped_declarations: ChainSkip[]
  /**
   * W3.4-c 案②：装载链内的**缺谓词步**（步级 n/a，不牵连全链）。「缺声明」事实只落诊断键
   * （契约 `ChainAttributionV1` 零改动、不新增 na_reason 枚举；缺谓词步的 na_reason 复用
   * 既有 `anchor_unreached`）。
   */
  skipped_steps: ChainStepSkip[]
  /** W3.4-c 附带项：本报告所选链的**作者 provenance**（`manual` / `llm`；`null` = 旁档未标注） */
  declared_by_source: ChainDeclaredBySource | null
  anchors: ChainAnchorRowV1[]
  step_diagnostics: ChainStepDiagnosticV1[]
  decision_points: ChainDecisionPointRowV1[]
  na_reasons: string[]
  ref_pick_rate: Array<number | null>
  consistency_check: ChainConsistencyCheckV1
  mirror_check: ChainMirrorCheckV1
  guardrails: ChainGuardrailsV1
  epoch: {
    rollouts_per_pi: number
    sub_rollouts_per_candidate: number
    rollouts: number
    steps: number
    chains_loaded: number
    harvest_samples: number
    budget_rollouts: number
  }
  /** V_payoff 的采样读数（信息不压缩：Φ(s₀) / Φ(完成态) / 逐样本；dry-run = null） */
  payoff_check: {
    samples: number
    phi_start: number | null
    phi_complete_mean: number | null
    start_rollouts: number | null
    per_sample: Array<{ index: number; win_rate: number; ci95: [number, number]; rollouts: number }>
    na_reason: string | null
  } | null
  elapsed_ms: number
  dry_run: boolean
  warnings: string[]
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. 人读渲染（spec §4.3 六列行 + §七护栏）
// ─────────────────────────────────────────────────────────────────────────────

const pct = (v: number) => `${(v * 100).toFixed(1)}pp`
const rate = (v: number) => `${(v * 100).toFixed(1)}%`
const fixed = (v: number | null, digits = 3) => (v === null ? "n/a" : v.toFixed(digits))
const ciText = (ci: readonly [number, number] | null) =>
  ci === null ? "n/a" : `[${rate(ci[0])}, ${rate(ci[1])}]`

/** 逐 step 的 τ_sub 读数（报告头一行里给全，不压缩）。 */
function tauPerStepText(report: { step_diagnostics: Array<{ step_index: number; tau_sub: number | null }> }): string {
  const parts = report.step_diagnostics
    .filter((d) => d.tau_sub !== null)
    .map((d) => `step ${d.step_index}=${rate(d.tau_sub!)}`)
  return parts.length === 0 ? "（本次无步结算）" : `（${parts.join(" / ")}）`
}

export function formatChainAttributionReport(
  report: {
    chain_id: string
    declared_by: string
    steps: Array<{
      step_index: number
      pi_i: number | null
      pi_i_ci95: [number, number] | null
      necessity: number | null
      irreplaceability: number | null
      substitutes: number
      milestone_segment: string | null
    }>
    log_p_chain: number | null
    v_payoff: number | null
    bottleneck_step: number | null
  } & ChainDiagnosticsV1,
): string {
  const lines: string[] = []
  const g = report.guardrails
  lines.push(`# L3 链层归因 ${report.chain_id}`)
  lines.push("")
  lines.push(
    `声明来源 \`${report.declared_by}\`${report.declared_by_source ? `（作者 provenance \`${report.declared_by_source}\`）` : ""}` +
      ` ｜ run \`${report.run_dir}\` ｜ 链 \`${report.chain_selection.chosen}\`` +
      `（${report.chain_selection.strategy}）｜ 局 \`${report.game_selection.chosen}\`（${report.game_selection.strategy}）`,
  )
  lines.push("")
  lines.push("## 口径护栏（spec §七）")
  lines.push("")
  lines.push(
    `K=${g.rollouts_per_pi}（π_i，add-α α=${g.pi_alpha}）｜ K′=${g.sub_rollouts_per_candidate}（necessity 两臂 / Sub）｜ ` +
      `种子集 \`${g.paired_seed_set}\` ｜ π_ref \`${g.ref_policy}\` ｜ batch=${g.batch_size} ｜ bootstrap=${g.bootstrap_iterations}`,
  )
  const tauText =
    g.sub_threshold !== null
      ? rate(g.sub_threshold)
      : `每步 P_A CI 下界${tauPerStepText(report)}`
  lines.push(
    `horizon=${g.horizon_rounds === null ? "n/a" : `${g.horizon_rounds} 轮`}（${g.horizon_source}）｜ π CI 容忍 ${rate(g.pi_ci_tol)} ｜ ` +
      `τ_sub=${tauText} ｜ n/a 占比 ${rate(g.na_share)}`,
  )
  lines.push(
    `镜像检验：${report.mirror_check.status}${report.mirror_check.pair_game ? `（对局 \`${report.mirror_check.pair_game}\`，同种子=${report.mirror_check.same_seed ? "是" : "否"}，锚定前缀 ${report.mirror_check.pair_anchored_prefix ?? "n/a"}）` : ""} —— ${report.mirror_check.note}`,
  )
  const cc = report.consistency_check
  lines.push(
    `一致性机检（L3，提案 D7）：log P̂_holistic=${fixed(cc.log_p_holistic)} − Σ log π̂_i=${fixed(cc.log_p_per_step)} = ` +
      `${fixed(cc.gap)}（|gap| > ${fixed(cc.tolerance, 3)} 记 warning；${cc.pass === null ? "n/a" : cc.pass ? "过" : "未过"}）${cc.na_reason ? ` ｜ n/a：${cc.na_reason}` : ""}`,
  )
  if (report.payoff_check !== null) {
    const pc = report.payoff_check
    lines.push(
      `V_payoff 采样：Φ(s₀)=${pc.phi_start === null ? "n/a" : rate(pc.phi_start)}（K_adaptive=${pc.start_rollouts ?? "n/a"}）｜ ` +
        `Φ(完成态) 均值=${pc.phi_complete_mean === null ? "n/a" : rate(pc.phi_complete_mean)}（样本 ${pc.samples}）` +
        `${pc.na_reason ? ` ｜ n/a：${pc.na_reason}` : ""}`,
    )
  }
  lines.push(`- CI 口径：${g.ci_note}`)
  lines.push(`- **${g.discipline}**`)
  lines.push("")
  lines.push("## 逐步归因（spec §4.3 六列）")
  lines.push("")
  lines.push("| step | π_i (95% CI) | necessity | irreplaceability | Δlog P 贡献 | 里程碑段归属 |")
  lines.push("|---|---|---|---|---|---|")
  for (const row of report.steps) {
    const diag = report.step_diagnostics.find((d) => d.step_index === row.step_index)
    const dlog = diag?.log_pi ?? null
    lines.push(
      `| ${row.step_index} | ${row.pi_i === null ? "n/a" : rate(row.pi_i)} (${ciText(row.pi_i_ci95)}) | ` +
        `${row.necessity === null ? "n/a" : rate(row.necessity)} | ` +
        `${row.irreplaceability === null ? "n/a" : rate(row.irreplaceability)} | ` +
        `${row.pi_i === null ? "n/a" : fixed(dlog)} | ${row.milestone_segment ?? "n/a"} |`,
    )
  }
  if (report.steps.length === 0) lines.push("| （无步） | | | | | |")
  lines.push("")
  // W3.4-c 案②：装载成功 ≠ 全步锚到 —— 缺谓词步在 steps 段明示（不留给读者去猜）
  const partialSteps = report.skipped_steps.filter((s) => s.chain_id === report.chain_id)
  if (partialSteps.length > 0) {
    const detail = partialSteps.map((s) => `step ${s.step_index}（${s.reason}）`).join("、")
    lines.push(
      `> **装载成功 ≠ 全步锚到**：本链 ${partialSteps.length} 步未声明 milestone —— ${detail}。` +
        `这些步**没有谓词可求值** ⇒ 锚 n/a（\`anchor_unreached\`）、π_i / necessity / Sub 一并 n/a（不猜谓词）；` +
        `其后的步按串联有序同样 n/a。完成判据（holistic / V_payoff 收割）只取**已声明谓词的声明前缀**。`,
    )
    lines.push("")
  }
  lines.push("## 尾部汇总")
  lines.push("")
  lines.push(`- log P(链) = Σ log π̂_i = ${fixed(report.log_p_chain)}`)
  lines.push(`- V_payoff = ${report.v_payoff === null ? "n/a" : pct(report.v_payoff)}`)
  lines.push(
    `- 瓶颈步 = ${report.bottleneck_step === null ? "n/a" : `${report.bottleneck_step}（necessity × irreplaceability 最高者；n/a 步不参与）`}`,
  )
  lines.push(
    `- holistic 完成率（s₀ 起 π_ref 自然打）= ${cc.holistic_completion_rate === null ? "n/a" : rate(cc.holistic_completion_rate)} ${ciText(cc.holistic_ci95)}`,
  )
  lines.push("")
  lines.push("## 逐步诊断")
  lines.push("")
  lines.push("| step | 身份 | 锚 entry(语义/续打) | 决策点 entry | P_A | P_B | ref 同选率 | Sub | Sub 缺失 | n/a | 理由 |")
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|")
  for (const d of report.step_diagnostics) {
    lines.push(
      `| ${d.step_index} | ${d.identity} | ${d.anchor_entry_index ?? "n/a"}/${d.anchor_resume_entry_index ?? "n/a"} | ` +
        `${d.decision_entry_index ?? "n/a"} | ${d.p_a === null ? "n/a" : rate(d.p_a)} | ${d.p_b === null ? "n/a" : rate(d.p_b)} | ` +
        `${d.ref_pick_rate === null ? "n/a" : rate(d.ref_pick_rate)} | ${d.substitutes} | ` +
        `${Object.keys(d.sub_misses).length === 0 ? "—" : Object.entries(d.sub_misses).map(([k, v]) => `${k}×${v}`).join(", ")} | ` +
        `${d.na ? "n/a" : "—"} | ${d.na_reasons.length > 0 ? d.na_reasons.join("; ") : "—"} |`,
    )
  }
  if (report.step_diagnostics.length === 0) lines.push("| （无步） | | | | | | | | | | |")
  lines.push("")
  if (report.na_reasons.length > 0) {
    lines.push(`n/a 汇总（机械触发，提案 D8）：${report.na_reasons.join("; ")}`)
    lines.push("")
  }
  lines.push("## 声明装载分账")
  lines.push("")
  const mix = report.declaration_mix
  const loadedChains = mix.combo_line_chains + mix.manual_chains
  lines.push(
    `comboLine ${mix.combo_line_chains} 条（${mix.combo_line_steps} 步）${mix.combo_line_source_path ? ` \`${mix.combo_line_source_path}\`` : ""} ｜ ` +
      `manual ${mix.manual_chains} 条（${mix.manual_steps} 步）${mix.manual_source_path ? ` \`${mix.manual_source_path}\`` : ""} ｜ ` +
      `intent_mesh ${mix.intent_mesh_chains} 条（本期占位不装载）｜ skipped ${mix.skipped}`,
  )
  lines.push(
    `装载 ${loadedChains} 链（其中 ${mix.chains_with_partial_milestones} 条**部分谓词**）、步级跳过 ${report.skipped_steps.length} 步、整链跳过 ${mix.skipped} 条 ｜ ` +
      `作者 provenance 分账：manual ${mix.declared_by_manual_chains} 条（${mix.declared_by_manual_steps} 步）｜ ` +
      `llm ${mix.declared_by_llm_chains} 条（${mix.declared_by_llm_steps} 步）｜ 未标注 ${loadedChains - mix.declared_by_manual_chains - mix.declared_by_llm_chains} 条（comboLine 旁档不写作者）`,
  )
  lines.push("")
  if (report.skipped_steps.length > 0) {
    lines.push("| 步级跳过（缺谓词） | 链 | step | 理由 |")
    lines.push("|---|---|---|---|")
    for (const s of report.skipped_steps) {
      lines.push(`| 步级跳过 | ${s.chain_id} | ${s.step_index} | ${s.reason} |`)
    }
    lines.push("")
    lines.push(
      `> 缺谓词步 = 该步**未声明** milestone（或写了空数组占位）⇒ 锚 n/a（复用既有 \`anchor_unreached\`）、` +
        `不牵连全链；**装载成功 ≠ 全步锚到**（步级事实只落诊断键，契约 \`ChainAttributionV1\` 零改动）。`,
    )
    lines.push("")
  }
  if (report.skipped_declarations.length > 0) {
    lines.push("| 跳过声明 | 来源 | 理由 |")
    lines.push("|---|---|---|")
    for (const s of report.skipped_declarations) {
      lines.push(`| ${s.label || s.chain_id} | ${s.source} | ${s.reason} |`)
    }
    lines.push("")
  }
  lines.push("## 逐局锚点扫描")
  lines.push("")
  lines.push("| 局 | side | seed | entries | 锚定前缀 | 锚到步 | s₀ entry |")
  lines.push("|---|---|---|---|---|---|---|")
  for (const game of report.games) {
    lines.push(
      `| ${game.game_dir} | ${game.side ?? "n/a"} | ${game.seed ?? "n/a"} | ${game.entries} | ` +
        `${game.anchored_prefix} | ${game.matched_steps} | ${game.start_entry_index ?? "n/a"} |`,
    )
  }
  lines.push("")
  lines.push(
    `epoch：rollout ${report.epoch.rollouts}（预算 ${report.epoch.budget_rollouts === 0 ? "不限" : report.epoch.budget_rollouts}）｜ ` +
      `每 π K=${report.epoch.rollouts_per_pi} ｜ 每候选 K′=${report.epoch.sub_rollouts_per_candidate} ｜ ` +
      `完成态收割样本 ${report.epoch.harvest_samples} ｜ 用时 ${(report.elapsed_ms / 1000).toFixed(1)}s${report.dry_run ? " ｜ **dry-run（未跑任何 rollout）**" : ""}`,
  )
  if (report.warnings.length > 0) {
    lines.push("")
    lines.push("## warnings")
    lines.push("")
    for (const w of report.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}
