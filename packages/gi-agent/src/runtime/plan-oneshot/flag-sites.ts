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
 * flag-sites — GamePlanV1 / GamePlanV2 全量旗标读写站点纯函数扫描器。
 *
 * 与 `validate.ts` 的 `validateWhen` / `validateFlagFields` 覆盖面逐项对齐：
 * - 规则站点（含 `rules` / `reflexRules` / `phases[].rules` / `intents[].rules`）：
 *   读 `when`（含 `anyOf` 与 `$field` 动态引用），写主规则与 `thenFallbacks[]` 的 `sets` / `setsTurn`；
 * - 纯条件读站点：`opening.{chooseActive,mulligan,reroll}[].when`、`phases[].when`、
 *   `intents[].{entry_when,success_when,fail_when,interrupt_when}`、`intents[].next[].condition`、
 *   `intents[].script.steps[].checkpoint`、`intents[].handPolicy.*[].when`、
 *   `selectCard[].when`、`onDefeatChooseActive[].when`、`budget.perTurn[].when`、
 *   `handPolicy.*[].when`、`localSearch.when`、`chance`（递归 `when`/`branches[].when`/`continuation`）、
 *   `roles.switchTriggers[].when`。
 *
 * 零 IO、零引擎依赖，供 `chain-stats.ts` 与一致性测试复用。
 */

import { isAnyOfWhenCondition } from "./game-plan-v1.js"
import type { RuleKeyScope } from "./rule-key.js"

/** 旗标作用域（与 trace `flagsSet` 前缀同域：`game:<name>` / `turn:<name>`） */
export type PlanFlagScope = "game" | "turn"

/** `plan.flag.<name>` / `plan.turnFlag.<name>` 字段正则（charset 与 validate.ts 同源） */
export const PLAN_FLAG_FIELD_RE = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/

export function formatPlanFlagKey(scope: PlanFlagScope, name: string): string {
  return `${scope}:${name}`
}

export interface PlanFlagWriteSite {
  /** `game:<name>` / `turn:<name>` */
  flag: string
  scope: PlanFlagScope
  name: string
  /** JSON 路径，如 `intents[0].rules[1].sets[0]` 或 `rules[2].thenFallbacks[0].setsTurn[0]` */
  path: string
  /** 规则归属作用域 */
  ruleScope: RuleKeyScope
  phaseId: string | null
  intentId: string | null
  priority: number | undefined
  /** `null` = 主规则选项；`>= 0` = `thenFallbacks` 下标 */
  fallbackIndex: number | null
}

export interface PlanFlagReadSite {
  /** `game:<name>` / `turn:<name>` */
  flag: string
  scope: PlanFlagScope
  name: string
  /** JSON 路径，如 `intents[0].entry_when[0].field` */
  path: string
  /** true = 来自规则 `when`；false = 来自非规则条件站点 */
  isRule: boolean
  /** true = 来自 `$plan.(flag|turnFlag).*` 动态值引用 */
  dynamic: boolean
  inAnyOf: boolean
}

export interface PlanFlagSiteSummary {
  writes: PlanFlagWriteSite[]
  reads: PlanFlagReadSite[]
}

const HAND_POLICY_GROUPS = ["protect", "preferDiscard", "latePlayMaxRound"] as const
const OPENING_SECTIONS = ["chooseActive", "mulligan", "reroll"] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function scanWhenReads(
  when: unknown,
  basePath: string,
  isRule: boolean,
  reads: PlanFlagReadSite[],
): void {
  const list = asArray(when)
  const recordField = (field: unknown, path: string, dynamic: boolean, inAnyOf: boolean): void => {
    if (typeof field !== "string") return
    const m = PLAN_FLAG_FIELD_RE.exec(field)
    if (!m) return
    const scope: PlanFlagScope = m[1] === "flag" ? "game" : "turn"
    const name = m[2]!
    reads.push({ flag: formatPlanFlagKey(scope, name), scope, name, path, isRule, dynamic, inAnyOf })
  }
  const visitAtom = (atom: unknown, path: string, inAnyOf: boolean): void => {
    if (!isRecord(atom)) return
    recordField(atom.field, `${path}.field`, false, inAnyOf)
    if (typeof atom.value === "string" && atom.value.startsWith("$")) {
      recordField(atom.value.slice(1), `${path}.value`, true, inAnyOf)
    }
  }
  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const p = `${basePath}[${i}]`
    if (isAnyOfWhenCondition(item as Parameters<typeof isAnyOfWhenCondition>[0])) {
      const members = asArray((item as { anyOf?: unknown }).anyOf)
      for (let j = 0; j < members.length; j++) {
        visitAtom(members[j], `${p}.anyOf[${j}]`, true)
      }
    } else {
      visitAtom(item, p, false)
    }
  }
}

function scanHandPolicy(raw: unknown, basePath: string, reads: PlanFlagReadSite[]): void {
  if (!isRecord(raw)) return
  for (const group of HAND_POLICY_GROUPS) {
    const entries = asArray(raw[group])
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (isRecord(entry) && entry.when !== undefined) {
        scanWhenReads(entry.when, `${basePath}.${group}[${i}].when`, false, reads)
      }
    }
  }
}

function scanChanceNode(raw: unknown, path: string, depth: number, reads: PlanFlagReadSite[]): void {
  if (depth > 64 || !isRecord(raw)) return
  if (raw.kind === "chance") {
    if (raw.when !== undefined) scanWhenReads(raw.when, `${path}.when`, false, reads)
    const branches = asArray(raw.branches)
    for (let i = 0; i < branches.length; i++) {
      const br = branches[i]
      if (!isRecord(br)) continue
      if (br.when !== undefined) scanWhenReads(br.when, `${path}.branches[${i}].when`, false, reads)
      scanChanceNode(br.continuation, `${path}.branches[${i}].continuation`, depth + 1, reads)
    }
  } else if (raw.kind === "decision") {
    const candidates = asArray(raw.candidates)
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      if (isRecord(cand)) {
        scanChanceNode(cand.continuation, `${path}.candidates[${i}].continuation`, depth + 1, reads)
      }
    }
  }
}

function scanRules(
  rawRules: unknown,
  basePath: string,
  meta: { ruleScope: RuleKeyScope; phaseId: string | null; intentId: string | null },
  writes: PlanFlagWriteSite[],
  reads: PlanFlagReadSite[],
): void {
  const rules = asArray(rawRules)
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    if (!isRecord(rule)) continue
    const rulePath = `${basePath}[${i}]`
    const priority = typeof rule.priority === "number" ? rule.priority : undefined
    scanWhenReads(rule.when, `${rulePath}.when`, true, reads)
    const scanOptionWrites = (opt: Record<string, unknown>, optPath: string, fallbackIndex: number | null): void => {
      for (const [key, scope] of [["sets", "game"], ["setsTurn", "turn"]] as const) {
        const list = asArray(opt[key])
        for (let j = 0; j < list.length; j++) {
          const name = list[j]
          if (typeof name !== "string" || name.length === 0) continue
          writes.push({
            flag: formatPlanFlagKey(scope, name),
            scope,
            name,
            path: `${optPath}.${key}[${j}]`,
            ruleScope: meta.ruleScope,
            phaseId: meta.phaseId,
            intentId: meta.intentId,
            priority,
            fallbackIndex,
          })
        }
      }
    }
    scanOptionWrites(rule, rulePath, null)
    const fallbacks = asArray(rule.thenFallbacks)
    for (let k = 0; k < fallbacks.length; k++) {
      const fb = fallbacks[k]
      if (isRecord(fb)) scanOptionWrites(fb, `${rulePath}.thenFallbacks[${k}]`, k)
    }
  }
}

/**
 * 扫描整份计划的所有合法旗标写/读站点（纯函数，不抛错）。
 * 与 `validate.ts` 的 `validateWhen` / `validateFlagFields` 站点一一对应。
 */
export function collectPlanFlagSites(plan: unknown): PlanFlagSiteSummary {
  const writes: PlanFlagWriteSite[] = []
  const reads: PlanFlagReadSite[] = []
  if (!isRecord(plan)) return { writes, reads }

  // 规则站点：global / reflex / phase / intent
  scanRules(plan.rules, "rules", { ruleScope: "global", phaseId: null, intentId: null }, writes, reads)
  scanRules(plan.reflexRules, "reflexRules", { ruleScope: "reflex", phaseId: null, intentId: null }, writes, reads)

  const opening = plan.opening
  if (isRecord(opening)) {
    for (const sec of OPENING_SECTIONS) {
      const rows = asArray(opening[sec])
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        if (isRecord(row) && row.when !== undefined) {
          scanWhenReads(row.when, `opening.${sec}[${i}].when`, false, reads)
        }
      }
    }
  }

  const phases = asArray(plan.phases)
  for (let i = 0; i < phases.length; i++) {
    const ph = phases[i]
    if (!isRecord(ph)) continue
    const phaseId = typeof ph.phaseId === "string" ? ph.phaseId : null
    if (ph.when !== undefined) scanWhenReads(ph.when, `phases[${i}].when`, false, reads)
    scanRules(ph.rules, `phases[${i}].rules`, { ruleScope: "phase", phaseId, intentId: null }, writes, reads)
  }

  const intents = asArray(plan.intents)
  for (let i = 0; i < intents.length; i++) {
    const it = intents[i]
    if (!isRecord(it)) continue
    const intentId = typeof it.id === "string" ? it.id : null
    for (const key of ["entry_when", "success_when", "fail_when", "interrupt_when"] as const) {
      if (it[key] !== undefined) scanWhenReads(it[key], `intents[${i}].${key}`, false, reads)
    }
    const edges = asArray(it.next)
    for (let j = 0; j < edges.length; j++) {
      const edge = edges[j]
      if (isRecord(edge) && edge.condition !== undefined) {
        scanWhenReads(edge.condition, `intents[${i}].next[${j}].condition`, false, reads)
      }
    }
    if (isRecord(it.script)) {
      const steps = asArray(it.script.steps)
      for (let j = 0; j < steps.length; j++) {
        const step = steps[j]
        if (isRecord(step) && step.checkpoint !== undefined) {
          scanWhenReads(step.checkpoint, `intents[${i}].script.steps[${j}].checkpoint`, false, reads)
        }
      }
    }
    scanHandPolicy(it.handPolicy, `intents[${i}].handPolicy`, reads)
    scanRules(it.rules, `intents[${i}].rules`, { ruleScope: "global", phaseId: null, intentId }, writes, reads)
  }

  const selectCard = asArray(plan.selectCard)
  for (let i = 0; i < selectCard.length; i++) {
    const row = selectCard[i]
    if (isRecord(row) && row.when !== undefined) {
      scanWhenReads(row.when, `selectCard[${i}].when`, false, reads)
    }
  }

  const onDefeat = asArray(plan.onDefeatChooseActive)
  for (let i = 0; i < onDefeat.length; i++) {
    const row = onDefeat[i]
    if (isRecord(row) && row.when !== undefined) {
      scanWhenReads(row.when, `onDefeatChooseActive[${i}].when`, false, reads)
    }
  }

  if (isRecord(plan.budget)) {
    const perTurn = asArray(plan.budget.perTurn)
    for (let i = 0; i < perTurn.length; i++) {
      const entry = perTurn[i]
      if (isRecord(entry) && entry.when !== undefined) {
        scanWhenReads(entry.when, `budget.perTurn[${i}].when`, false, reads)
      }
    }
  }

  scanHandPolicy(plan.handPolicy, "handPolicy", reads)

  if (isRecord(plan.localSearch) && plan.localSearch.when !== undefined) {
    scanWhenReads(plan.localSearch.when, "localSearch.when", false, reads)
  }

  if (plan.chance !== undefined) {
    scanChanceNode(plan.chance, "chance", 0, reads)
  }

  if (isRecord(plan.roles)) {
    const triggers = asArray(plan.roles.switchTriggers)
    for (let i = 0; i < triggers.length; i++) {
      const trg = triggers[i]
      if (isRecord(trg) && trg.when !== undefined) {
        scanWhenReads(trg.when, `roles.switchTriggers[${i}].when`, false, reads)
      }
    }
  }

  return { writes, reads }
}
