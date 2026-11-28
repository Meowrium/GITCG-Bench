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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * state-loader/decision-source — `decisionSource` / `runtimeGate` 的唯一判定点。
 *
 * 口径来源：`DECISION.md` §3（B8 裁定）。判定顺序固定，不允许调用方各自重排：
 *
 * 1. `spend` 键存在 ⇒ `runtimeGate = "spend"`；否则 `search` 键存在 ⇒ `"search"`；
 *    都没有 ⇒ `"none"`（与执行优先级 spend > search 一致）；
 * 2. 树内 chance 已给出选择：`chance.fallbackReason === null` **且**
 *    `chance.chosenCandidate !== null` ⇒ `chance-applied`；
 * 3. 未满足 2 且 `fallbackUsed === true` ⇒ `fallback`；
 * 4. 未满足前两项、`fallbackUsed === false` 且 `matchedRule !== null` ⇒ `rule-native`；
 * 5. 必要字段缺失、`chosen === null`、字段组合矛盾，或计划声明 chance 而无法判断是否
 *    采用 ⇒ `unknown`。
 *
 * `chanceApplied` 只在 `runtimeGate === "none"` 且第 2 条成立时为真。任何
 * `runtimeGate !== "none"` 的状态首要排除原因固定为 `runtime-gate-applied`。
 *
 * 本模块是**纯函数**：不读盘、不看引擎状态。这样规则可以被单测逐条钉住，也不会因为
 * 加载路径不同而两处判定不一致。
 */

import type { DecisionSource, ExclusionReason, RuntimeGate } from "./types.js"

/** 计划是否声明了 `chance` 段（决定"无法判断"是否必须降级为 unknown）。 */
export type ChanceDeclaration = "declared" | "not-declared" | "unknown"

/** 判定所需的最小字段集（直接取自 trace 条目，允许 unknown 以检出缺失）。 */
export interface DecisionSourceInput {
  /** `entries[].matchedRule`（对象或 null）。 */
  matchedRule: unknown
  /** `entries[].fallbackUsed`（布尔）。 */
  fallbackUsed: unknown
  /** `entries[].fallbackPolicy`（字符串或省略）。 */
  fallbackPolicy?: unknown
  /** `entries[].chosen`（对象或 null）。 */
  chosen: unknown
  /** `entries[].chance`（`ChanceTraceRecord` 或省略）。 */
  chance?: unknown
  /** `entries[].search`（存在 = 搜索接管）。 */
  search?: unknown
  /** `entries[].spend`（存在 = 规划器接管）。 */
  spend?: unknown
  /** 归档执行计划是否声明 `chance`。 */
  chanceDeclaration: ChanceDeclaration
}

export interface DecisionSourceVerdict {
  decisionSource: DecisionSource
  runtimeGate: RuntimeGate
  chanceApplied: boolean
  fallbackPolicy: string | null
  /** 本判定引入的排除原因（调用方还会叠加恢复/身份侧的排除）。 */
  exclusionReasons: ExclusionReason[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** `runtimeGate` 的判定（顺序：spend 优先于 search）。 */
export function runtimeGateOf(input: Pick<DecisionSourceInput, "search" | "spend">): RuntimeGate {
  if (input.spend !== undefined && input.spend !== null) return "spend"
  if (input.search !== undefined && input.search !== null) return "search"
  return "none"
}

/** 树内 chance 是否已给出最终选择（第 2 条判据）。 */
export function chanceProvidedSelection(chance: unknown): boolean {
  if (!isRecord(chance)) return false
  const fallbackReason = chance.fallbackReason
  const chosenCandidate = chance.chosenCandidate
  const applied = fallbackReason === null || fallbackReason === undefined
  // 旧产物可能省略 fallbackReason 而不省略 chosenCandidate：按"成功"处理是唯一自洽读法，
  // 但只有 chosenCandidate 明确非 null 才算"提供了选择"。
  return applied && typeof chosenCandidate === "string" && chosenCandidate.length > 0
}

/**
 * 判定单个 action 条目的决策来源。
 *
 * `runtimeGate !== "none"` 时仍会按树内规则给出 `decisionSource`（树内候选来源是客观
 * 读数），但附带 `runtime-gate-applied` 排除原因，主结果不会采信。
 */
export function classifyDecisionSource(input: DecisionSourceInput): DecisionSourceVerdict {
  const runtimeGate = runtimeGateOf(input)
  const exclusionReasons: ExclusionReason[] = []
  const fallbackPolicy = typeof input.fallbackPolicy === "string" && input.fallbackPolicy.length > 0
    ? input.fallbackPolicy
    : null

  // 第 5 条的前置检查：字段缺失 / 矛盾一律 unknown。
  const chosenMissing = input.chosen === null || input.chosen === undefined
  const fallbackUsedKnown = typeof input.fallbackUsed === "boolean"
  const matchedRuleKnown = input.matchedRule === null || isRecord(input.matchedRule)
  const contradiction = fallbackUsedKnown && input.fallbackUsed === true
    && isRecord(input.matchedRule)
  if (chosenMissing) exclusionReasons.push("chosen-null")
  if (!fallbackUsedKnown || !matchedRuleKnown || contradiction) {
    exclusionReasons.push("missing-decision-fields")
  }
  if (input.chanceDeclaration === "unknown") {
    exclusionReasons.push("chance-declaration-unknown")
  }

  const chanceProvides = chanceProvidedSelection(input.chance)
  const chanceApplied = runtimeGate === "none" && chanceProvides

  let decisionSource: DecisionSource
  if (chosenMissing || !fallbackUsedKnown || !matchedRuleKnown || contradiction) {
    decisionSource = "unknown"
  } else if (input.chanceDeclaration === "unknown" && !chanceProvides) {
    // 计划可能声明了 chance 而我们看不到是否采用：不能声称 rule-native / fallback。
    decisionSource = "unknown"
  } else if (chanceProvides) {
    decisionSource = "chance-applied"
  } else if (input.fallbackUsed === true) {
    decisionSource = "fallback"
  } else if (input.matchedRule !== null) {
    decisionSource = "rule-native"
  } else {
    // `fallbackUsed === false` 且没有命中规则：字段组合矛盾（不是规则选择，也不是兜底）。
    decisionSource = "unknown"
    if (!exclusionReasons.includes("missing-decision-fields")) {
      exclusionReasons.push("missing-decision-fields")
    }
  }

  if (runtimeGate !== "none") exclusionReasons.unshift("runtime-gate-applied")

  return { decisionSource, runtimeGate, chanceApplied, fallbackPolicy, exclusionReasons }
}

/** 主结果接受条件（`DECISION.md` §3 末段）。 */
export function isPrimaryEligible(verdict: Pick<DecisionSourceVerdict, "decisionSource" | "runtimeGate">): boolean {
  return verdict.decisionSource === "rule-native" && verdict.runtimeGate === "none"
}
