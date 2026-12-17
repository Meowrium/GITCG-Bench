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
 * composite-expressibility — **冻结复合候选能不能被 patch 协议原子复现**的机械判据（纯函数、零 IO）。
 *
 * 背景（P1-7 复核）：`composite_rewrite` 的首次提交必须是一条 `atomicSet`，其
 * `planId` 等于服务端按内容寻址重算的合并后 planId。因此"reflect 能不能提交这个受测包"
 * 等价于"存在一组 patch ops，合并后的树与冻结候选**逐内容字段**相同"。这个判断不该等到
 * LLM 会话烧完、commit 被拒才发现：本模块在 freeze/verify 阶段（零对局、零 token）给出
 * 可复现的 op 组，或点名不可复现的阻塞项。
 *
 * 可表达范围（与 `plan-patch.ts` 的协议逐条对齐）：
 * 1. 规则数组顺序：`remove` 删、`revise` 原位、`add` 只能 append（`upsertRule`）；
 * 2. 规则对象键：`revise` 只能写 when / then / reason；`sets` / `setsTurn`（flag 写侧）
 *    结构上不可表达；不能删键；
 * 3. priority：`revise` 保留原 priority；`add` 的 priority 只能由 start（min-1）/
 *    end（max+1）/ 中点（(prev+next)/2）派生；
 * 4. opening：三节整节替换；顶层段：predictions（浅合并）、fallback、budget、values、roles；
 * 5. `planId` / `parentPlanId` / `derivedFromPlanId` / `createdAt` / `sampling` 不进内容寻址，
 *    不需要也不应该被 op 复现。
 *
 * 本模块不做语义判断（不判断策略好坏、不放宽任何闸）：`ok=true` 只表示"这一组 op 能合并出
 * 与候选内容一致的计划"，合并结果仍会被 reflect 的 validate / lint / replay 全链复核。
 */

import type { GamePlanV1 } from "./game-plan-v1.js"
import {
  MAX_ATOMIC_SET_OPS,
  applyPlanPatch,
  parsePlanPatchCommand,
  type PlanPatchOp,
} from "./plan-patch.js"
import { planContentDiffOf, planDiffSummaryOf, type PlanDiffEntry } from "./plan-diff.js"
import { computePlanId, normalizePlanNumericFields, stableStringify } from "./validate.js"

/** 不可复现的阻塞项（code 是稳定词表；path 指向计划内的位置） */
export type CompositeExpressibilityBlockerCode =
  | "sets-writer"
  | "rule-key-added"
  | "rule-key-removed"
  | "rule-array-order"
  | "priority-not-derivable"
  | "rules-malformed"
  | "field-not-expressible"
  | "predictions-not-expressible"
  | "no-ops"
  | "too-many-ops"
  | "patch-rejected"
  | "apply-rejected"
  | "candidate-planid-stale"
  | "planid-mismatch"

export interface CompositeExpressibilityBlocker {
  code: CompositeExpressibilityBlockerCode
  /** 计划内路径（如 `rules[2].sets` / `phases` / `predictions`） */
  path: string
  /** 人类可读原因（en；进 verify 输出） */
  message: string
}

/** `compositeExpressibilityOf` 的返回值 */
export interface CompositeExpressibility {
  /** true = ops 已能覆盖候选的全部内容字段（不代表已通过 validate/lint） */
  ok: boolean
  ops: PlanPatchOp[]
  /** 需要随 patch 命令一起提交的 predictions（浅合并；缺省 = 候选未改 predictions） */
  predictions?: GamePlanV1["predictions"]
  blockers: CompositeExpressibilityBlocker[]
}

/** 冻结候选的静态复现结果（`compositeCandidateReproductionOf`） */
export interface CompositeReproduction {
  expressibility: CompositeExpressibility
  /** 服务端口径的候选 planId（`computePlanId(candidate)`） */
  candidatePlanId: string
  /** 复现出的合并后 planId（不可复现时为 null） */
  mergedPlanId: string | null
  /** true = 合并结果的 planId 等于候选 planId（且无阻塞项） */
  reproduced: boolean
  /** 合并结果与候选的逐叶残差（含不进内容寻址的字段；用于人读） */
  residual: PlanDiffEntry[]
  /** 残差里**进内容寻址**的叶（空 = 内容一致） */
  contentResidual: PlanDiffEntry[]
  blockers: CompositeExpressibilityBlocker[]
}

/** 不进内容寻址、也不需要 op 复现的顶层键（与 `computePlanId` 的剔除项同口径） */
const CONTENT_ADDRESSING_EXCLUDED = new Set([
  "planId",
  "parentPlanId",
  "derivedFromPlanId",
  "createdAt",
  "sampling",
])

/** 由本模块显式派生的顶层键（其余顶层键差异一律判不可表达） */
const HANDLED_TOP_LEVEL = new Set([
  "rules",
  "opening",
  "predictions",
  "fallback",
  "budget",
  "values",
  "roles",
  "intents",
])

/** rule 对象上可以由 patch 协议读写的键（when/then/reason 可写；priority 不可改但允许相同） */
const RULE_WRITABLE_KEYS = new Set(["when", "then", "reason"])

/** rule 对象上允许出现的键（sets/setsTurn 单列为阻塞项） */
const RULE_KNOWN_KEYS = new Set(["priority", "when", "then", "reason", "sets", "setsTurn"])

/** GamePlanV2 intent 对象上可由 revise_intent 读写的元信息键 */
const INTENT_META_KEYS = [
  "kind",
  "label",
  "entry_when",
  "entry_priority",
  "horizon",
  "success_when",
  "fail_when",
  "interrupt_when",
] as const

/** intent 对象上允许出现的全部键 */
const INTENT_KNOWN_KEYS = new Set<string>([
  "id",
  ...INTENT_META_KEYS,
  "rules",
  "next",
  "script",
])

/** revise_edge 可写键与不可删除/改写键 */
const EDGE_KNOWN_KEYS = new Set(["to", "priority", "condition", "reason"])

/** opening 的三节（与 plan-patch 的封闭集合同源） */
const OPENING_SECTIONS = ["chooseActive", "mulligan", "reroll"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 纯函数：稳定 JSON 相等（`undefined` 键按不存在处理，与落盘 JSON 同口径） */
function sameJson(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b)
}

function headOf(path: string): string {
  return path.split(/[.[]/, 1)[0] ?? path
}

/** 纯函数：一条 blocker 的短格式（verify 输出 / 测试断言共用） */
export function formatCompositeBlockerOf(blocker: CompositeExpressibilityBlocker): string {
  return `${blocker.code} @ ${blocker.path}: ${blocker.message}`
}

function blockerOf(
  code: CompositeExpressibilityBlockerCode,
  path: string,
  message: string,
): CompositeExpressibilityBlocker {
  return { code, path, message }
}

/** 插入位置的候选目标（add 只能表达这三种 priority 来源） */
function insertedPriorityOf(
  chain: readonly number[],
  target: number,
  beforePrefix: string,
): { ok: true; derived: number; position: "start" | "end" | { before: string } } | { ok: false; derived: number | null } {
  const sorted = [...chain].sort((a, b) => a - b)
  if (sorted.length === 0) {
    // 空链：start / end 都派生 1
    return target === 1
      ? { ok: true, derived: 1, position: "end" }
      : { ok: false, derived: 1 }
  }
  const min = sorted[0]!
  const max = sorted[sorted.length - 1]!
  if (target < min) {
    const derived = min - 1
    return derived === target ? { ok: true, derived, position: "start" } : { ok: false, derived }
  }
  if (target > max) {
    const derived = max + 1
    return derived === target ? { ok: true, derived, position: "end" } : { ok: false, derived }
  }
  const next = sorted.find((p) => p > target)
  const prev = [...sorted].reverse().find((p) => p < target)
  if (next === undefined || prev === undefined) return { ok: false, derived: null }
  const derived = (prev + next) / 2
  return derived === target
    ? { ok: true, derived, position: { before: `${beforePrefix}${next}` } }
    : { ok: false, derived }
}

/** 按执行时的链派生 add 的 priority；任一 add 无法精确派生 ⇒ 该顺序失败。 */
function scheduleAddsOf(
  initialChain: readonly number[],
  added: readonly Record<string, unknown>[],
  opts: { refPrefix: string; intentRef?: string },
): { ok: true; ops: PlanPatchOp[] } | { ok: false; failedAt: number | null; derived: number | null } {
  const chain = [...initialChain]
  const ops: PlanPatchOp[] = []
  for (const rule of added) {
    const priority = rule.priority as number
    const inserted = insertedPriorityOf(chain, priority, opts.refPrefix)
    if (!inserted.ok) return { ok: false, failedAt: priority, derived: inserted.derived }
    ops.push({
      op: "add",
      scope: "global",
      ...(opts.intentRef !== undefined ? { intentRef: opts.intentRef } : {}),
      position: inserted.position,
      ...(rule.when !== undefined ? { when: rule.when as never } : {}),
      then: rule.then as never,
      reason: rule.reason as string,
    })
    chain.push(priority)
  }
  return { ok: true, ops }
}

/** 对一条规则链（顶层 `rules` 或意图局部 `intents[i].rules`）做差分并派生 patch ops。 */
function diffRuleChain(
  baseRulesRaw: unknown,
  candRulesRaw: unknown,
  opts: { refPrefix: string; pathPrefix: string; intentRef?: string },
  ops: PlanPatchOp[],
  blockers: CompositeExpressibilityBlocker[],
): void {
  const baseRules = Array.isArray(baseRulesRaw) ? (baseRulesRaw as unknown[]) : null
  const candRules = Array.isArray(candRulesRaw) ? (candRulesRaw as unknown[]) : null
  if (baseRules === null || candRules === null) {
    blockers.push(blockerOf("rules-malformed", opts.pathPrefix, `both base and candidate must carry a ${opts.pathPrefix} array`))
    return
  }
  const reviseOps: PlanPatchOp[] = []
  const baseByPriority = new Map<number, Record<string, unknown>>()
  const candByPriority = new Map<number, Record<string, unknown>>()
  let malformed = false
  for (const [index, rule] of baseRules.entries()) {
    if (!isRecord(rule) || typeof rule.priority !== "number" || !Number.isFinite(rule.priority)) {
      blockers.push(blockerOf("rules-malformed", `${opts.pathPrefix}[${index}]`, "base rule is malformed or has no numeric priority"))
      malformed = true
      continue
    }
    if (baseByPriority.has(rule.priority)) {
      blockers.push(blockerOf("rules-malformed", `${opts.pathPrefix}[${index}]`, `duplicate base rule priority ${rule.priority}`))
      malformed = true
      continue
    }
    baseByPriority.set(rule.priority, rule)
  }
  for (const [index, rule] of candRules.entries()) {
    if (!isRecord(rule) || typeof rule.priority !== "number" || !Number.isFinite(rule.priority)) {
      blockers.push(blockerOf("rules-malformed", `${opts.pathPrefix}[${index}]`, "candidate rule is malformed or has no numeric priority"))
      malformed = true
      continue
    }
    if (candByPriority.has(rule.priority)) {
      blockers.push(blockerOf("rules-malformed", `${opts.pathPrefix}[${index}]`, `duplicate candidate rule priority ${rule.priority}`))
      malformed = true
      continue
    }
    candByPriority.set(rule.priority, rule)
  }
  if (malformed) return

  const keptBase = baseRules.filter((rule): rule is Record<string, unknown> =>
    isRecord(rule) && typeof rule.priority === "number" && candByPriority.has(rule.priority))
  const added = candRules.filter((rule): rule is Record<string, unknown> =>
    isRecord(rule) && typeof rule.priority === "number" && !baseByPriority.has(rule.priority))

  const expectedOrder = [...keptBase, ...added].map((rule) => rule.priority as number)
  const actualOrder = candRules.map((rule) => (isRecord(rule) ? rule.priority : undefined))
  if (!sameJson(expectedOrder, actualOrder)) {
    blockers.push(blockerOf(
      "rule-array-order",
      opts.pathPrefix,
      `candidate rule-array order (${actualOrder.join(",")}) cannot be produced by patch ops: kept rules keep the base order and added rules are appended (expected ${expectedOrder.join(",")}); a plan whose new rules are interleaved needs a full draft (not allowed under composite_rewrite)`,
    ))
  }

  for (const rule of keptBase) {
    const priority = rule.priority as number
    const cand = candByPriority.get(priority)!
    const baseKeys = Object.keys(rule)
    const candKeys = Object.keys(cand)
    const addedKeys = candKeys.filter((key) => !baseKeys.includes(key))
    const removedKeys = baseKeys.filter((key) => !candKeys.includes(key))
    for (const key of addedKeys) {
      if (key === "sets" || key === "setsTurn") {
        blockers.push(blockerOf("sets-writer", `${opts.pathPrefix}[${priority}].${key}`, `flag writer "${key}" cannot be expressed by a patch op (only when / then / reason are writable); the committed package can never reach the candidate planId`))
      } else if (!RULE_WRITABLE_KEYS.has(key)) {
        blockers.push(blockerOf("rule-key-added", `${opts.pathPrefix}[${priority}].${key}`, `rule key "${key}" is not writable by revise/add`))
      }
    }
    for (const key of removedKeys) {
      if (key === "sets" || key === "setsTurn") {
        blockers.push(blockerOf("sets-writer", `${opts.pathPrefix}[${priority}].${key}`, `flag writer "${key}" cannot be removed by a patch op (no key deletion)`))
      } else if (key !== "priority") {
        blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].${key}`, `rule key "${key}" exists in base but not in the candidate; patch ops cannot delete keys`))
      }
    }
    for (const key of candKeys) {
      if (!RULE_KNOWN_KEYS.has(key)) {
        blockers.push(blockerOf("rule-key-added", `${opts.pathPrefix}[${priority}].${key}`, `unknown rule key "${key}" (not writable by patch ops)`))
      }
    }
    if (rule.sets !== undefined && cand.sets !== undefined && !sameJson(rule.sets, cand.sets)) {
      blockers.push(blockerOf("sets-writer", `${opts.pathPrefix}[${priority}].sets`, "sets differs and cannot be written or deleted by a patch op"))
    }
    if (rule.setsTurn !== undefined && cand.setsTurn !== undefined && !sameJson(rule.setsTurn, cand.setsTurn)) {
      blockers.push(blockerOf("sets-writer", `${opts.pathPrefix}[${priority}].setsTurn`, "setsTurn differs and cannot be written or deleted by a patch op"))
    }
    if (!("then" in cand)) {
      blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].then`, "a rule without then is not expressible"))
    }
    if (typeof cand.reason !== "string" || cand.reason.length === 0) {
      blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].reason`, "the candidate rule has no non-empty reason; revise always writes the op reason into rule.reason"))
    }
    if (cand.when === undefined && rule.when !== undefined) {
      blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].when`, "the candidate drops when; patch ops cannot delete it (setting [] is a different value)"))
    }
    if (!sameJson(rule.when, cand.when) || !sameJson(rule.then, cand.then) || rule.reason !== cand.reason) {
      reviseOps.push({
        op: "revise",
        ruleRef: `${opts.refPrefix}${priority}`,
        ...(cand.when !== undefined ? { when: cand.when as never } : {}),
        then: cand.then as never,
        reason: cand.reason as string,
      })
    }
  }

  for (const rule of added) {
    const priority = rule.priority as number
    for (const key of Object.keys(rule)) {
      if (key === "sets" || key === "setsTurn") {
        blockers.push(blockerOf("sets-writer", `${opts.pathPrefix}[${priority}].${key}`, `flag writer "${key}" cannot be written by an add op`))
      } else if (key !== "priority" && !RULE_WRITABLE_KEYS.has(key)) {
        blockers.push(blockerOf("rule-key-added", `${opts.pathPrefix}[${priority}].${key}`, `rule key "${key}" is not writable by add`))
      }
    }
    if (!("then" in rule)) {
      blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].then`, "an added rule without then is not expressible"))
    }
    if (typeof rule.reason !== "string" || rule.reason.length === 0) {
      blockers.push(blockerOf("rule-key-removed", `${opts.pathPrefix}[${priority}].reason`, "an added rule must carry a non-empty reason (the op reason becomes rule.reason)"))
    }
  }

  const removedPriorities = [...baseByPriority.keys()].filter((priority) => !candByPriority.has(priority))
  const removeOps: PlanPatchOp[] = removedPriorities.map((priority) => ({
    op: "remove",
    ruleRef: `${opts.refPrefix}${priority}`,
    reason: `remove ${opts.refPrefix}${priority} to reproduce the tested package`,
  }))
  const keptChain = keptBase.map((rule) => rule.priority as number)
  const allBaseChain = [...baseByPriority.keys()]

  const addOpts = { refPrefix: opts.refPrefix, ...(opts.intentRef !== undefined ? { intentRef: opts.intentRef } : {}) }
  const removeFirst = scheduleAddsOf(keptChain, added, addOpts)
  const addFirst = scheduleAddsOf(allBaseChain, added, addOpts)
  if (removeFirst.ok) {
    ops.push(...reviseOps, ...removeOps, ...removeFirst.ops)
  } else if (addFirst.ok) {
    ops.push(...reviseOps, ...addFirst.ops, ...removeOps)
  } else {
    const failed = removeFirst.failedAt ?? addFirst.failedAt
    const derived = removeFirst.derived ?? addFirst.derived
    blockers.push(blockerOf(
      "priority-not-derivable",
      `${opts.pathPrefix}[${failed ?? "?"}].priority`,
      `add cannot derive priority ${String(failed)} under either execution order (remove-first chain ${keptChain.join(",")}; add-first chain ${allBaseChain.join(",")}; derived ${derived === null || derived === undefined ? "no midpoint" : String(derived)}); a candidate with custom priority numbering is not atomic-expressible`,
    ))
  }
}

/** 对 GamePlanV2 的 `intents` 数组做差分并派生意图层 patch ops。 */
function diffIntents(
  b: Record<string, unknown>,
  c: Record<string, unknown>,
  ops: PlanPatchOp[],
  blockers: CompositeExpressibilityBlocker[],
): void {
  if (sameJson(b.intents, c.intents)) return
  if (b.version !== "GamePlanV2" || c.version !== "GamePlanV2") {
    blockers.push(blockerOf("field-not-expressible", "intents", "intent ops require both base and candidate to be GamePlanV2"))
    return
  }
  const baseIntentsRaw = Array.isArray(b.intents) ? (b.intents as unknown[]) : null
  const candIntentsRaw = Array.isArray(c.intents) ? (c.intents as unknown[]) : null
  if (baseIntentsRaw === null || candIntentsRaw === null) {
    blockers.push(blockerOf("field-not-expressible", "intents", "both base and candidate GamePlanV2 plans must carry an intents array"))
    return
  }
  const baseById = new Map<string, Record<string, unknown>>()
  const candById = new Map<string, Record<string, unknown>>()
  let malformed = false
  for (const [index, entry] of baseIntentsRaw.entries()) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
      blockers.push(blockerOf("field-not-expressible", `intents[${index}]`, "base intent is malformed or lacks a non-empty string id"))
      malformed = true
      continue
    }
    if (baseById.has(entry.id)) {
      blockers.push(blockerOf("field-not-expressible", `intents[${index}]`, `duplicate base intent id "${entry.id}"`))
      malformed = true
      continue
    }
    baseById.set(entry.id, entry)
  }
  for (const [index, entry] of candIntentsRaw.entries()) {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.id.length === 0) {
      blockers.push(blockerOf("field-not-expressible", `intents[${index}]`, "candidate intent is malformed or lacks a non-empty string id"))
      malformed = true
      continue
    }
    if (candById.has(entry.id)) {
      blockers.push(blockerOf("field-not-expressible", `intents[${index}]`, `duplicate candidate intent id "${entry.id}"`))
      malformed = true
      continue
    }
    candById.set(entry.id, entry)
  }
  if (malformed) return

  const keptBase = baseIntentsRaw.filter((entry): entry is Record<string, unknown> =>
    isRecord(entry) && typeof entry.id === "string" && candById.has(entry.id))
  const removedIds = [...baseById.keys()].filter((id) => !candById.has(id))
  const removedIdSet = new Set(removedIds)
  const addedIntents = candIntentsRaw.filter((entry): entry is Record<string, unknown> =>
    isRecord(entry) && typeof entry.id === "string" && !baseById.has(entry.id))

  const expectedOrder = [...keptBase.map((i) => i.id as string), ...addedIntents.map((i) => i.id as string)]
  const actualOrder = candIntentsRaw.map((i) => (isRecord(i) ? i.id : undefined))
  if (!sameJson(expectedOrder, actualOrder)) {
    blockers.push(blockerOf(
      "field-not-expressible",
      "intents",
      `candidate intent array order (${actualOrder.join(",")}) cannot be produced by remove_intent + add_intent(end) (expected ${expectedOrder.join(",")})`,
    ))
  }

  const keptOps: PlanPatchOp[] = []
  for (const baseIntent of keptBase) {
    const id = baseIntent.id as string
    const candIntent = candById.get(id)!
    if (sameJson(baseIntent, candIntent)) continue

    for (const key of new Set([...Object.keys(baseIntent), ...Object.keys(candIntent)])) {
      if (!INTENT_KNOWN_KEYS.has(key) && !sameJson(baseIntent[key], candIntent[key])) {
        blockers.push(blockerOf("field-not-expressible", `intents[${id}].${key}`, `intent key "${key}" is not supported by intent patch ops`))
      }
    }

    // 1. Metadata diff via revise_intent
    const metaPatch: Record<string, unknown> = {}
    let metaChanged = false
    for (const key of INTENT_META_KEYS) {
      if (sameJson(baseIntent[key], candIntent[key])) continue
      if (key === "entry_priority" && candIntent[key] === undefined) {
        blockers.push(blockerOf("field-not-expressible", `intents[${id}].entry_priority`, "entry_priority is required and cannot be deleted"))
        continue
      }
      metaPatch[key] = candIntent[key] === undefined ? null : candIntent[key]
      metaChanged = true
    }
    if (metaChanged) {
      keptOps.push({
        op: "revise_intent",
        intentRef: id,
        ...(metaPatch as Record<string, never>),
        reason: `revise intent ${id} metadata for the tested package`,
      })
    }

    // 2. Script diff via revise_script
    if (!sameJson(baseIntent.script, candIntent.script)) {
      keptOps.push({
        op: "revise_script",
        intentRef: id,
        script: (candIntent.script === undefined ? null : candIntent.script) as never,
        reason: `revise intent ${id} script for the tested package`,
      })
    }

    // 3. Intent-local rules diff
    if (!sameJson(baseIntent.rules, candIntent.rules)) {
      diffRuleChain(
        baseIntent.rules,
        candIntent.rules,
        { refPrefix: `intent:${id}:global:`, pathPrefix: `intents[${id}].rules`, intentRef: id },
        keptOps,
        blockers,
      )
    }

    // 4. Outgoing next edges diff (accounting for edges dropped by remove_intent(inEdges:"remove"))
    const baseNextEffective = Array.isArray(baseIntent.next)
      ? baseIntent.next.filter((e) => !isRecord(e) || typeof e.to !== "string" || !removedIdSet.has(e.to))
      : baseIntent.next
    if (!sameJson(baseNextEffective, candIntent.next)) {
      if (!Array.isArray(baseNextEffective) || !Array.isArray(candIntent.next) || baseNextEffective.length !== candIntent.next.length) {
        blockers.push(blockerOf(
          "field-not-expressible",
          `intents[${id}].next`,
          "adding or removing edges on a kept intent is not expressible via patch ops; replace the intent with a new id instead",
        ))
      } else {
        for (let idx = 0; idx < baseNextEffective.length; idx++) {
          const be = baseNextEffective[idx]
          const ce = candIntent.next[idx]
          if (sameJson(be, ce)) continue
          if (!isRecord(be) || !isRecord(ce) || typeof be.to !== "string" || typeof be.priority !== "number"
            || typeof ce.to !== "string" || typeof ce.priority !== "number") {
            blockers.push(blockerOf("field-not-expressible", `intents[${id}].next[${idx}]`, "malformed edge entry is not expressible"))
            continue
          }
          let edgeOk = true
          for (const key of new Set([...Object.keys(be), ...Object.keys(ce)])) {
            if (!EDGE_KNOWN_KEYS.has(key) && !sameJson(be[key], ce[key])) {
              blockers.push(blockerOf("field-not-expressible", `intents[${id}].next[${idx}].${key}`, `edge key "${key}" is not writable by revise_edge`))
              edgeOk = false
            }
          }
          if (!sameJson(be.reason, ce.reason)) {
            blockers.push(blockerOf("field-not-expressible", `intents[${id}].next[${idx}].reason`, "revise_edge cannot modify edge.reason; replace the intent with a new id instead"))
            edgeOk = false
          }
          if (be.condition !== undefined && ce.condition === undefined) {
            blockers.push(blockerOf("field-not-expressible", `intents[${id}].next[${idx}].condition`, "revise_edge cannot delete edge.condition; replace the intent with a new id instead"))
            edgeOk = false
          }
          if (!edgeOk) continue
          if (be.to === ce.to && be.priority === ce.priority && sameJson(be.condition, ce.condition)) continue
          keptOps.push({
            op: "revise_edge",
            from: id,
            edge: { to: be.to, priority: be.priority },
            ...(ce.to !== be.to ? { to: ce.to } : {}),
            ...(ce.priority !== be.priority ? { priority: ce.priority } : {}),
            ...(!sameJson(be.condition, ce.condition) && ce.condition !== undefined ? { condition: ce.condition as never } : {}),
            reason: `revise edge ${id} -> ${ce.to} for the tested package`,
          })
        }
      }
    }
  }

  const removeIntentOps: PlanPatchOp[] = removedIds.map((id) => ({
    op: "remove_intent",
    intentRef: id,
    inEdges: "remove",
    reason: `remove intent ${id} to reproduce the tested package`,
  }))
  const addIntentOps: PlanPatchOp[] = addedIntents.map((intent) => ({
    op: "add_intent",
    position: "end",
    intent: structuredClone(intent) as never,
    reason: `add intent ${String(intent.id)} to reproduce the tested package`,
  }))

  ops.push(...keptOps, ...removeIntentOps, ...addIntentOps)
}

/**
 * 纯函数：从 (base, candidate) 派生**可复现的 op 组**，或点名不可复现的阻塞项。

 *
 * 只派生「内容字段」：lineage / sampling 不进入 op（也不进 planId）。返回的 ops 尚未经过
 * `parsePlanPatchCommand`（调用方要提交时必须 parse；本模块的复现函数会做）。
 */
export function compositeExpressibilityOf(
  base: GamePlanV1,
  candidate: GamePlanV1,
): CompositeExpressibility {
  const blockers: CompositeExpressibilityBlocker[] = []
  const ops: PlanPatchOp[] = []
  let predictions: GamePlanV1["predictions"] | undefined

  const b = base as unknown as Record<string, unknown>
  const c = candidate as unknown as Record<string, unknown>

  // ── 版本判别键：V1/V2 不能互转 ──
  if (!sameJson(b.version, c.version)) {
    blockers.push(blockerOf("field-not-expressible", "version", `version ${String(b.version)} → ${String(c.version)} cannot be expressed by patch ops; keep the same plan version`))
  }

  // ── 其余顶层键：只允许本模块显式处理的键有差异 ──
  for (const key of new Set([...Object.keys(b), ...Object.keys(c)])) {
    if (CONTENT_ADDRESSING_EXCLUDED.has(key)) continue
    if (HANDLED_TOP_LEVEL.has(key)) continue
    if (!sameJson(b[key], c[key])) {
      blockers.push(blockerOf("field-not-expressible", key, `top-level field "${key}" differs and has no patch op in this derivation (supported: rules / opening / predictions / fallback / budget / values / roles / intents)`))
    }
  }

  // ── rules ──
  diffRuleChain(b.rules, c.rules, { refPrefix: "global:", pathPrefix: "rules" }, ops, blockers)

  // ── intents (GamePlanV2) ──
  diffIntents(b, c, ops, blockers)

  // ── opening（三节整节替换）──
  const baseOpening = b.opening
  const candOpening = c.opening
  if (!isRecord(baseOpening) || !isRecord(candOpening)) {
    blockers.push(blockerOf("field-not-expressible", "opening", "both base and candidate must carry an opening object"))
  } else {
    for (const key of new Set([...Object.keys(baseOpening), ...Object.keys(candOpening)])) {
      if (!(OPENING_SECTIONS as readonly string[]).includes(key)) {
        blockers.push(blockerOf("field-not-expressible", `opening.${key}`, `opening key "${key}" is outside the three writable sections`))
      }
    }
    for (const section of OPENING_SECTIONS) {
      const sectionEntries = candOpening[section]
      if (!Array.isArray(sectionEntries)) {
        blockers.push(blockerOf("field-not-expressible", `opening.${section}`, `candidate opening.${section} must be an array`))
        continue
      }
      if (!sameJson(baseOpening[section], sectionEntries)) {
        ops.push({
          op: "revise_opening",
          section,
          entries: sectionEntries,
          reason: `reproduce opening.${section} for the tested package`,
        })
      }
    }
  }

  // ── predictions（命令级浅合并）──
  const basePredictions = b.predictions
  const candPredictions = c.predictions
  if (candPredictions !== undefined) {
    if (!isRecord(candPredictions)) {
      blockers.push(blockerOf("predictions-not-expressible", "predictions", "predictions must be an object"))
    } else {
      if (isRecord(basePredictions)) {
        for (const key of Object.keys(basePredictions)) {
          if (!(key in candPredictions)) {
            blockers.push(blockerOf("predictions-not-expressible", `predictions.${key}`, "the candidate drops a predictions key; the patch merge is shallow and cannot delete keys"))
          }
        }
      }
      if (!sameJson(basePredictions, candPredictions)) {
        predictions = candPredictions as GamePlanV1["predictions"]
      }
    }
  } else if (basePredictions !== undefined) {
    blockers.push(blockerOf("predictions-not-expressible", "predictions", "the candidate drops the whole predictions section; patch ops cannot delete it"))
  }

  // ── fallback（set_fallback 只表达 policy）──
  if (!sameJson(b.fallback, c.fallback)) {
    const candFallback = c.fallback
    if (!isRecord(candFallback) || typeof candFallback.policy !== "string" || Object.keys(candFallback).some((key) => key !== "policy")) {
      blockers.push(blockerOf("field-not-expressible", "fallback", "fallback can only be created/replaced with {policy}; deletion or extra keys are not expressible"))
    } else {
      ops.push({ op: "set_fallback", policy: candFallback.policy, reason: "reproduce fallback policy for the tested package" })
    }
  }

  // ── budget / values / roles（整段替换；null = 删段）──
  if (!sameJson(b.budget, c.budget)) {
    const budget = c.budget
    const perTurn = isRecord(budget) && Array.isArray(budget.perTurn) ? (budget.perTurn as never[]) : null
    if (budget !== undefined && !Array.isArray(perTurn)) {
      blockers.push(blockerOf("field-not-expressible", "budget", "budget must be null/absent or {perTurn: [...]}; other shapes are not expressible"))
    } else {
      ops.push({ op: "revise_budget", perTurn, reason: "reproduce budget for the tested package" })
    }
  }
  if (!sameJson(b.values, c.values)) {
    const values = c.values
    if (values !== undefined && !isRecord(values)) {
      blockers.push(blockerOf("field-not-expressible", "values", "values must be null/absent or an object"))
    } else {
      ops.push({ op: "revise_values", values: (values ?? null) as Record<string, unknown> | null, reason: "reproduce values for the tested package" })
    }
  }
  if (!sameJson(b.roles, c.roles)) {
    const roles = c.roles
    if (roles !== undefined && !isRecord(roles)) {
      blockers.push(blockerOf("field-not-expressible", "roles", "roles must be null/absent or an object"))
    } else {
      ops.push({ op: "revise_roles", roles: (roles ?? null) as Record<string, unknown> | null, reason: "reproduce roles for the tested package" })
    }
  }

  if (ops.length === 0) {
    blockers.push(blockerOf("no-ops", "$", "the candidate differs in no content field covered by patch ops (an atomic commit still needs a non-empty op group)"))
  }
  if (ops.length > MAX_ATOMIC_SET_OPS) {
    blockers.push(blockerOf("too-many-ops", "$", `${ops.length} ops exceed the atomic-set limit ${MAX_ATOMIC_SET_OPS}; the candidate is not atomic-expressible as one commit`))
  }

  return {
    ok: blockers.length === 0,
    ops,
    ...(predictions !== undefined ? { predictions } : {}),
    blockers,
  }
}

/**
 * 纯函数：静态复现校验 —— 派生 ops → parse → apply → 收尾（normalize + predictions 浅合并）→
 * 按 `computePlanId` 与候选比对。`reproduced=true` 才说明该候选**能**被一条 atomicSet 提交
 * 出与冻结计划相同的内容身份（合并后仍会过 reflect 的 validate / lint / replay）。
 *
 * 注意：这里不做 deck 相关的 auto-repair（那需要牌表上下文）；调用方必须同时确认候选能过
 * `validateGamePlan`（否则 auto-repair 可能删规则、导致真实 reflect 的 planId 与这里不同）。
 */
export function compositeCandidateReproductionOf(
  base: GamePlanV1,
  candidate: GamePlanV1,
): CompositeReproduction {
  const expressibility = compositeExpressibilityOf(base, candidate)
  const blockers = [...expressibility.blockers]
  const candidatePlanId = computePlanId(candidate)
  let mergedPlanId: string | null = null
  let residual: PlanDiffEntry[] = []
  let contentResidual: PlanDiffEntry[] = []

  if (typeof (candidate as { planId?: unknown }).planId === "string"
    && (candidate as { planId?: string }).planId !== candidatePlanId) {
    blockers.push(blockerOf(
      "candidate-planid-stale",
      "planId",
      `candidate declares planId ${String((candidate as { planId?: string }).planId)} but its content-addressed id is ${candidatePlanId}; freeze the candidate with the computed value`,
    ))
  }

  if (expressibility.ok) {
    const parsed = parsePlanPatchCommand(
      {
        ops: expressibility.ops,
        ...(expressibility.predictions !== undefined ? { predictions: expressibility.predictions } : {}),
      },
      { maxOps: MAX_ATOMIC_SET_OPS },
    )
    if (!parsed.ok) {
      blockers.push(blockerOf("patch-rejected", "$", `derived ops were rejected by the patch parser: ${parsed.errors.join(" | ")}`))
    } else {
      const applied = applyPlanPatch(base, parsed.cmd)
      if (!applied.ok) {
        blockers.push(blockerOf("apply-rejected", "$", `derived ops were rejected by the merge: ${applied.errors.join(" | ")}`))
      } else {
        const merged = normalizePlanNumericFields(applied.plan)
        if (expressibility.predictions !== undefined) {
          merged.predictions = {
            ...(base.predictions ?? {}),
            ...expressibility.predictions,
          } as GamePlanV1["predictions"]
        }
        mergedPlanId = computePlanId(merged)
        residual = planContentDiffOf(merged, candidate)
        contentResidual = residual.filter((entry) => !CONTENT_ADDRESSING_EXCLUDED.has(headOf(entry.path)))
        if (mergedPlanId !== candidatePlanId) {
          const summary = planDiffSummaryOf(contentResidual)
          const shown = contentResidual.slice(0, 8).map((entry) => entry.path).join(", ")
          blockers.push(blockerOf(
            "planid-mismatch",
            "$",
            `merged planId ${mergedPlanId} ≠ candidate planId ${candidatePlanId}; content residual ${JSON.stringify(summary)}${shown === "" ? "" : ` (${shown}${contentResidual.length > 8 ? ", …" : ""})`}`,
          ))
        }
      }
    }
  }

  return {
    expressibility,
    candidatePlanId,
    mergedPlanId,
    reproduced: mergedPlanId !== null && mergedPlanId === candidatePlanId && blockers.length === 0,
    residual,
    contentResidual,
    blockers,
  }
}
