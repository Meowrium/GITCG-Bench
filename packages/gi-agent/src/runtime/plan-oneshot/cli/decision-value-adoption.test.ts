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
 * decision-value-adoption（D 层）单测。
 *
 * 验收口径（协议 §7）：
 * - 阻断只来自 `generatedButUnusedDice` / `unconsumedBuff` 的 `not_observed`，
 *   且 witness 完整、`exception = none`、`ruleKey` 明确；
 * - 每条阻断都带层 / `priority` / `ruleKey` / `seq` 与修复要求；
 * - `unconsumedDefense` 与所有 `undecidable` **永不阻断**，只作 advisory；
 * - 每次最多 8 条；候选排序 = 读数类别 → 同 `ruleKey` 实例数降序 → `seq` 升序，
 *   投送 = 块内两轮 `ruleKey` 覆盖（每个键先拿一条代表，再按原顺序补满）。
 */

import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import {
  ADOPTION_BLOCKING_LIMIT,
  adoptionFeedbackOf,
  currentTreeOf,
  resolveStaleFinding,
  selectBlockingForEmission,
  type PlanLike,
} from "./decision-value-adoption.js"
import { attributionOfEntry, type DecisionValueInstance } from "../decision-value.js"
import type { RouteComparisonRecord } from "./decision-value-section.js"
import { collectRuleKeys } from "../rule-key.js"
import { applyPlanPatch, type PatchPlanTarget } from "../plan-patch.js"
import { formatScopedVerdictDebtEntries, pendingScopedReviewEntries, ruleVerdictCoverageIssues } from "./reflect-integrity.js"
import type { RuleVerdictLike } from "./reflect-integrity.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PbViewState } from "../fields.js"
import { loadReplayCorpus, type ReplayPoint } from "../plan-replay.js"
import { buildDecisionValueReflectSections } from "./decision-value-reflect.js"
import { witnessDecisionPointOf, witnessPointLookupOf, type WitnessDecisionPoint } from "./decision-value-witness-replay.js"
import { ROUTE_COMPARISON_USAGE, ROUTE_INFORMATION_BOUNDARY, ROUTE_SETTLEMENT_SEMANTICS, type RouteResult } from "../decision-value-routes.js"

function attribution(seq: number, priority = 41, single = false) {
  return attributionOfEntry({
    seq,
    round: 1,
    turn: 1,
    phaseId: null,
    method: "action",
    candidateCount: 3,
    chosen: null,
    matchedRule: {
      scope: "global",
      priority,
      ...(single ? { layer: "single" as const, layerLabel: "ju" } : { layer: "general" as const }),
    },
    fallbackUsed: false,
  })
}

function instance(partial: {
  readout: DecisionValueInstance["readout"]
  state: DecisionValueInstance["state"]
  seq: number
  ruleKey?: boolean
  exception?: string
  witness?: Record<string, unknown>
  reasonCode?: DecisionValueInstance["reasonCode"]
  priority?: number
  single?: boolean
}): DecisionValueInstance {
  const attributionValue = attribution(partial.seq, partial.priority ?? 41, partial.single === true)
  return {
    instanceId: `run-a/game-0001/side0/${partial.readout}/${partial.seq}`,
    readout: partial.readout,
    run: "run-a",
    game: "game-0001",
    side: 0,
    seq: partial.seq,
    state: partial.state,
    reasonCode: partial.reasonCode ?? "ok",
    witness: partial.witness ?? defaultWitness(partial.readout),
    attribution: partial.ruleKey === false ? { ...attributionValue, ruleKey: null, priority: null, layer: null, layerLabel: null, scope: null } : attributionValue,
    denominatorClass: "inner",
    evidenceSources: ["trace", "e"],
    exception: partial.exception ?? "none",
  }
}

function defaultWitness(readout: DecisionValueInstance["readout"]): Record<string, unknown> {
  if (readout === "generatedButUnusedDice") {
    return { generated: 2, diceBefore: 4, diceAtRoundEnd: 7 }
  }
  if (readout === "unconsumedBuff") {
    return { damageEventsInWindow: 0, creates: [] }
  }
  return {}
}

function routeRecord(seq: number, verdict: "advantage" | "undecidable" | "incomparable" ): RouteComparisonRecord {
  const route = (routeId: RouteResult["routeId"]): RouteResult => ({
    routeId,
    status: "complete",
    reasonCode: "ok",
    steps: [],
    components: {
      damageToOpponent: 3,
      reactionDamage: 0,
      auraApplied: null,
      summonsCreated: 0,
      healSelf: 0,
      energyDelta: 0,
      boardDelta: 0,
      diceSpent: 1,
      energySpent: 0,
      actionsUsed: 1,
    },
    actionRightsUsed: 1,
    actionRightsBudget: 3,
    randomEventCount: 0,
    rngEvidence: { rerollDone: 0, switchHandsDone: 0, selectCardDone: 0 },
    informationBoundary: ROUTE_INFORMATION_BOUNDARY,
    settlement: ROUTE_SETTLEMENT_SEMANTICS,
  })
  return {
    attribution: attribution(seq),
    comparison: {
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq,
      actual: route("R-actual"),
      candidates: [route("R-end")],
      verdict,
      damageDelta: verdict === "advantage" ? 2 : null,
      ...(verdict === "advantage" ? {} : { reason: verdict === "incomparable" ? "incomparable-actionright" : "truncated" }),
      counts: { completed: 1, truncated: 0, infeasible: 0 },
      settlement: ROUTE_SETTLEMENT_SEMANTICS,
      usage: ROUTE_COMPARISON_USAGE,
    },
  }
}

describe("adoptionFeedbackOf（阻断类）", () => {
  it("机械可证明的 not_observed ⇒ 阻断，文本带层/priority/ruleKey/seq 与修复要求", () => {
    const feedback = adoptionFeedbackOf({
      instances: [instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 7, single: true, priority: 7 })],
    })
    expect(feedback.blocking.length).toBe(1)
    expect(feedback.counts.blockingEmitted).toBe(1)
    const text = feedback.blocking[0]!
    expect(text).toContain("generatedButUnusedDice")
    expect(text).toContain("layer single:ju")
    expect(text).toContain("rule single:ju:global:7")
    expect(text).toContain("priority 7")
    expect(text).toContain("seq [7]")
    expect(text).toContain("change the rule's `when`")
    expect(text).toContain("prose does not close this finding")
    expect(feedback.advisory).toEqual([])
  })

  it("undecidable 一律只作提示（绝不阻断），并带理由码", () => {
    const feedback = adoptionFeedbackOf({
      instances: [
        instance({ readout: "generatedButUnusedDice", state: "undecidable", seq: 3, reasonCode: "multi-source-interval" }),
      ],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory.length).toBe(1)
    expect(feedback.advisory[0]).toContain("undecidable")
    expect(feedback.advisory[0]).toContain("multi-source-interval")
  })

  it("missing 只作提示（不得记 0，也不阻断）", () => {
    const feedback = adoptionFeedbackOf({
      instances: [instance({ readout: "unconsumedBuff", state: "missing", seq: 4, reasonCode: "field-absent" })],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory[0]).toContain("missing")
  })

  it("unconsumedDefense 的任何实例都不阻断（含窄类 not_observed）", () => {
    const feedback = adoptionFeedbackOf({
      instances: [instance({ readout: "unconsumedDefense", state: "not_observed", seq: 5 })],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory[0]).toContain("Defense motives are never blocking")
  })

  it("witness 不完整 ⇒ 降为提示并计数（不可证明的 not_observed 不得阻断）", () => {
    const feedback = adoptionFeedbackOf({
      instances: [
        instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 6, witness: { generated: 2 } }),
      ],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.counts.excludedNotObserved).toBe(1)
    expect(feedback.advisory[0]).toContain("witness incomplete")
  })

  it("有合法例外 ⇒ 不阻断", () => {
    const feedback = adoptionFeedbackOf({
      instances: [
        instance({ readout: "unconsumedBuff", state: "not_observed", seq: 8, exception: "persistent-carry" }),
      ],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.counts.excludedNotObserved).toBe(1)
    expect(feedback.advisory[0]).toContain("exception=persistent-carry")
  })

  it("没有 ruleKey ⇒ 不阻断（归因不明确）", () => {
    const feedback = adoptionFeedbackOf({
      instances: [
        instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 9, ruleKey: false }),
      ],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory[0]).toContain("no ruleKey")
  })

  it("最多 8 条；排序 = 读数类别 → 同 ruleKey 实例数降序 → seq 升序", () => {
    const instances: DecisionValueInstance[] = []
    for (let seq = 1; seq <= 6; seq++) {
      instances.push(instance({ readout: "generatedButUnusedDice", state: "not_observed", seq, priority: 10 }))
    }
    for (let seq = 1; seq <= 5; seq++) {
      instances.push(instance({ readout: "unconsumedBuff", state: "not_observed", seq, priority: 20 }))
    }
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.blocking.length).toBe(ADOPTION_BLOCKING_LIMIT)
    expect(feedback.counts.blockingCandidates).toBe(11)
    // 前 6 条 = generatedButUnusedDice 的 6 个实例（读数类别优先），后 2 条 = 两个 buff（seq 小的先）
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice")
    expect(feedback.blocking[5]).toContain("generatedButUnusedDice")
    expect(feedback.blocking[6]).toContain("unconsumedBuff")
    expect(feedback.blocking[6]).toContain("unconsumedBuff/1")
    expect(feedback.blocking[7]).toContain("unconsumedBuff/2")
  })

  it("同 ruleKey 实例多的排前面（rule 级修一次能覆盖更多浪费）", () => {
    const instances: DecisionValueInstance[] = [
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 1, priority: 30 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 2, priority: 10 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 3, priority: 10 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 4, priority: 10 }),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    // priority 10 的规则有 3 个实例 ⇒ 它的代表（最小 seq）排最前
    expect(feedback.blocking[0]).toContain("priority 10")
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice/2")
    // 第一轮给每个 ruleKey 一条代表 ⇒ priority 30 的代表排到第 2 条，其余名额再按原顺序补 10 组
    expect(feedback.blocking[1]).toContain("priority 30")
    expect(feedback.blocking[1]).toContain("generatedButUnusedDice/1")
    expect(feedback.blocking[2]).toContain("generatedButUnusedDice/3")
    expect(feedback.blocking[3]).toContain("generatedButUnusedDice/4")
  })
})

// ── t2：blocking 的 ruleKey 公平覆盖（方案 C）──────────────────────────────
//
// 验收口径：候选资格/文本/关闭/计数一律不变，只改"投送哪 8 条"；
// 块内两轮 = 每个 ruleKey 一条代表 + 按原顺序补满；缺口如实记入 omittedRuleKeys。

describe("ruleKey 公平覆盖（方案 C）", () => {
  /** 单实例生产调用产出的阻断文本（= 该条实例在任何选择下的逐字文本） */
  function singleText(one: DecisionValueInstance): string {
    const feedback = adoptionFeedbackOf({ instances: [one] })
    expect(feedback.blocking.length).toBe(1)
    return feedback.blocking[0]!
  }

  it("qw 归档形状（25×global:25 + 3×global:22）：第 2 条即为 global:22 代表，其余按原顺序", () => {
    const instances: DecisionValueInstance[] = [
      ...Array.from({ length: 25 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: i + 1, priority: 25 })),
      ...Array.from({ length: 3 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 26 + i, priority: 22 })),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.counts.blockingCandidates).toBe(28)
    expect(feedback.counts.keptBlocking).toBe(28)
    expect(feedback.counts.blockingEmitted).toBe(8)
    expect(feedback.counts.distinctRuleKeys).toBe(2)
    expect(feedback.counts.representedRuleKeys).toBe(2)
    expect(feedback.counts.omittedRuleKeys).toEqual([])
    // 旧 Top-8 全是 global:25（实例数 25 远大于 3）⇒ 位置 1 仍是它
    expect(feedback.blocking[0]).toContain("general:global:25")
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice/1")
    // 第 2 条 = global:22 的代表（旧实现永远进不了前 8）
    expect(feedback.blocking[1]).toContain("general:global:22")
    expect(feedback.blocking[1]).toContain("generatedButUnusedDice/26")
    // 剩余名额按原实例顺序补 25 组（seq 2..7）
    for (let position = 2; position < 8; position++) {
      expect(feedback.blocking[position]).toContain("general:global:25")
    }
    expect(feedback.blocking[2]).toContain("generatedButUnusedDice/2")
    expect(feedback.blocking[7]).toContain("generatedButUnusedDice/7")
    expect(new Set(feedback.blocking).size).toBe(8)
    // 每条文本 = 该实例单实例调用的逐字文本（不重写、不改写）
    const emitted = [instances[0]!, instances[25]!, ...instances.slice(1, 7)]
    expect(feedback.blocking).toEqual(emitted.map(singleText))
  })

  it("单 ruleKey：≤8 条与 >8 条都与旧 Top-8 逐字相同（ds-d4 / qw turn10 现场）", () => {
    const few = Array.from({ length: 5 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: i + 1, priority: 18 }))
    const fewFeedback = adoptionFeedbackOf({ instances: few })
    expect(fewFeedback.blocking).toEqual(few.map(singleText))
    expect(fewFeedback.counts).toMatchObject({ blockingCandidates: 5, blockingEmitted: 5, distinctRuleKeys: 1, representedRuleKeys: 1, omittedRuleKeys: [] })

    const many = Array.from({ length: 12 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: i + 1, priority: 22 }))
    const manyFeedback = adoptionFeedbackOf({ instances: many })
    expect(manyFeedback.blocking).toEqual(many.slice(0, ADOPTION_BLOCKING_LIMIT).map(singleText))
    expect(manyFeedback.counts).toMatchObject({
      blockingCandidates: 12,
      blockingEmitted: ADOPTION_BLOCKING_LIMIT,
      distinctRuleKeys: 1,
      representedRuleKeys: 1,
      omittedRuleKeys: [],
    })
  })

  it("跨 readout：gen 未满时 buff 代表可进，且绝不出现 buff 排在 gen 之前", () => {
    const instances: DecisionValueInstance[] = [
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 1, priority: 41 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 2, priority: 41 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 3, priority: 42 }),
      instance({ readout: "unconsumedBuff", state: "not_observed", seq: 4, priority: 43 }),
      instance({ readout: "unconsumedBuff", state: "not_observed", seq: 5, priority: 43 }),
      instance({ readout: "unconsumedBuff", state: "not_observed", seq: 6, priority: 43 }),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.counts.blockingEmitted).toBe(6)
    expect(feedback.counts.distinctRuleKeys).toBe(3)
    expect(feedback.counts.representedRuleKeys).toBe(3)
    expect(feedback.counts.omittedRuleKeys).toEqual([])
    // gen 块内两轮：41 代表(seq1) → 42 代表(seq3) → 补 41 的 seq2；随后才是 buff 块
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice/1")
    expect(feedback.blocking[1]).toContain("generatedButUnusedDice/3")
    expect(feedback.blocking[2]).toContain("generatedButUnusedDice/2")
    expect(feedback.blocking[3]).toContain("unconsumedBuff/4")
    const readoutRank = (text: string): number => (text.includes("generatedButUnusedDice") ? 0 : 1)
    for (let i = 1; i < feedback.blocking.length; i++) {
      expect(readoutRank(feedback.blocking[i]!)).toBeGreaterThanOrEqual(readoutRank(feedback.blocking[i - 1]!))
    }
  })

  it("跨 readout 饱和：gen 块占满 8 名额 ⇒ buff 整块不投送，记 readout-priority", () => {
    const instances: DecisionValueInstance[] = [
      ...Array.from({ length: 10 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: i + 1, priority: 41 })),
      ...Array.from({ length: 3 }, (_, i) => instance({ readout: "unconsumedBuff", state: "not_observed", seq: 101 + i, priority: 42 })),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.counts.blockingEmitted).toBe(ADOPTION_BLOCKING_LIMIT)
    expect(feedback.blocking.every((text) => text.includes("generatedButUnusedDice"))).toBe(true)
    expect(feedback.counts.distinctRuleKeys).toBe(2)
    expect(feedback.counts.representedRuleKeys).toBe(1)
    expect(feedback.counts.omittedRuleKeys).toEqual(["general:global:42"])
    // 结构化记录给原因（readout 优先级，不是组容量）
    const selection = selectBlockingForEmission(instances, ADOPTION_BLOCKING_LIMIT)
    expect(selection.omittedRuleKeys.map((entry) => `${entry.ruleKey}:${entry.reason}`)).toEqual(["general:global:42:readout-priority"])
    expect(selection.blocksProcessed).toEqual({ generatedButUnusedDice: true, unconsumedBuff: false })
  })

  it("恰好 8 个 ruleKey ⇒ 8 个代表、顺序 = 原组顺序、无省略", () => {
    const instances = Array.from({ length: 8 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: i + 1, priority: 41 + i }))
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.blocking).toEqual(instances.map(singleText))
    expect(feedback.counts).toMatchObject({ blockingCandidates: 8, blockingEmitted: 8, distinctRuleKeys: 8, representedRuleKeys: 8, omittedRuleKeys: [] })
  })

  it(">8 个 ruleKey ⇒ 前 8 组代表、其余记 group-capacity（不声称全覆盖）", () => {
    // 与 t1 fixture ten-keys-truncate 同形：41 有 2 条，42..50 各 1 条
    const instances: DecisionValueInstance[] = [
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 1, priority: 41 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 2, priority: 41 }),
      ...Array.from({ length: 9 }, (_, i) => instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 3 + i, priority: 42 + i })),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.counts.blockingCandidates).toBe(11)
    expect(feedback.counts.blockingEmitted).toBe(ADOPTION_BLOCKING_LIMIT)
    expect(feedback.counts.distinctRuleKeys).toBe(10)
    expect(feedback.counts.representedRuleKeys).toBe(8)
    expect(feedback.counts.omittedRuleKeys).toEqual(["general:global:49", "general:global:50"])
    // 代表顺序 = 原组顺序（41 因实例数多排第一，其后 42..48）
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice/1")
    expect(feedback.blocking[1]).toContain("generatedButUnusedDice/3")
    // 结构化记录：组序 + 条数 + 代表实例 + 原因
    const counts = new Map<string, number>()
    for (const one of instances) {
      const key = one.attribution.ruleKey!
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const sortedByCount = [...instances].sort((a, b) => {
      const delta = (counts.get(b.attribution.ruleKey!) ?? 0) - (counts.get(a.attribution.ruleKey!) ?? 0)
      return delta !== 0 ? delta : a.seq - b.seq
    })
    const selection = selectBlockingForEmission(sortedByCount, ADOPTION_BLOCKING_LIMIT)
    expect(selection.omittedRuleKeys).toEqual([
      { ruleKey: "general:global:49", readout: "generatedButUnusedDice", groupRank: 9, instanceCount: 1, firstInstanceId: "run-a/game-0001/side0/generatedButUnusedDice/10", reason: "group-capacity" },
      { ruleKey: "general:global:50", readout: "generatedButUnusedDice", groupRank: 10, instanceCount: 1, firstInstanceId: "run-a/game-0001/side0/generatedButUnusedDice/11", reason: "group-capacity" },
    ])
  })

  it("重复 instanceId ⇒ 分配去重，只投送一次（不重复文本）", () => {
    const first = instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 1, priority: 41 })
    const instances: DecisionValueInstance[] = [
      first,
      first,
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 2, priority: 42 }),
      instance({ readout: "generatedButUnusedDice", state: "not_observed", seq: 3, priority: 43 }),
    ]
    const feedback = adoptionFeedbackOf({ instances })
    expect(feedback.counts.blockingCandidates).toBe(4)
    expect(feedback.counts.blockingEmitted).toBe(3)
    expect(feedback.counts.distinctRuleKeys).toBe(3)
    expect(feedback.counts.representedRuleKeys).toBe(3)
    expect(feedback.counts.omittedRuleKeys).toEqual([])
    expect(feedback.blocking.length).toBe(3)
    expect(new Set(feedback.blocking).size).toBe(3)
    expect(feedback.blocking.filter((text) => text.includes("generatedButUnusedDice/1")).length).toBe(1)
  })

  it("resolved（当前树已关闭）不进候选、不进投送、计数不增加", () => {
    const bare = (seq: number): DecisionValueInstance => ({
      ...instance({ readout: "generatedButUnusedDice", state: "not_observed", seq, priority: 41 }),
      attribution: { ...attribution(seq, 41), ruleKey: "global:41" },
    })
    const feedback = adoptionFeedbackOf({ instances: [bare(1), bare(2)], currentTree: currentTreeOf({ plan: { rules: [] } }) })
    expect(feedback.blocking).toEqual([])
    expect(feedback.counts.blockingCandidates).toBe(0)
    expect(feedback.counts.blockingEmitted).toBe(0)
    expect(feedback.counts.resolved).toBe(2)
    expect(feedback.counts.keptBlocking).toBe(0)
    expect(feedback.counts.distinctRuleKeys).toBe(0)
    expect(feedback.counts.representedRuleKeys).toBe(0)
    expect(feedback.counts.omittedRuleKeys).toEqual([])
    expect(feedback.resolved.map((finding) => finding.reason)).toEqual(["rule-removed", "rule-removed"])
    expect(feedback.advisory.every((line) => line.startsWith("[resolved/rule-removed]"))).toBe(true)
  })
})

describe("adoptionFeedbackOf（路线提示与形状）", () => {
  it("路线不可比/不可判只进 advisory，带层/ruleKey/priority/seq 与 damageDelta 口径", () => {
    const feedback = adoptionFeedbackOf({
      instances: [],
      routes: [routeRecord(3, "incomparable"), routeRecord(4, "undecidable"), routeRecord(5, "advantage")],
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory.length).toBe(2)
    expect(feedback.advisory[0]).toContain("routeOpportunity")
    expect(feedback.advisory[0]).toContain("incomparable-actionright")
    expect(feedback.advisory[0]).toContain("damageDelta=n/a")
    expect(feedback.advisory[1]).toContain("truncated")
  })

  it("默认不变运行时：没有任何实例/路线 ⇒ 两类都空（off 语义等价物）", () => {
    const feedback = adoptionFeedbackOf({ instances: [] })
    expect(feedback.blocking).toEqual([])
    expect(feedback.advisory).toEqual([])
    expect(feedback.resolved).toEqual([])
    expect(feedback.counts).toEqual({
      blockingCandidates: 0,
      blockingEmitted: 0,
      advisory: 0,
      excludedNotObserved: 0,
      resolved: 0,
      keptBlocking: 0,
      distinctRuleKeys: 0,
      representedRuleKeys: 0,
      omittedRuleKeys: [],
    })
  })
})

// ── t15：当前树感知的 stale finding 关闭 ──────────────────────────────────

describe("t15：resolveStaleFinding（当前树闭合）", () => {
  const attribution = (ruleKey: string) => ({
    layer: ruleKey.startsWith("single:") ? ("single" as const) : ("general" as const),
    layerLabel: ruleKey.startsWith("single:") ? (ruleKey.split(":")[1] ?? null) : null,
    ruleKey,
    priority: Number(ruleKey.split(":").at(-1) ?? 0),
    scope: "global",
    seq: [9],
  })
  function finding(ruleKey: string, witness: Record<string, unknown> = { generated: 2, diceBefore: 4, diceAtRoundEnd: 6 }): DecisionValueInstance {
    return {
      instanceId: "run-a/game-0001/side0/generatedButUnusedDice/9",
      readout: "generatedButUnusedDice",
      run: "run-a",
      game: "game-0001",
      side: 0,
      seq: 9,
      state: "not_observed",
      reasonCode: "ok",
      witness,
      attribution: attribution(ruleKey),
      denominatorClass: "inner",
      evidenceSources: ["trace"],
      exception: "none",
    }
  }
  const rule = (priority: number, actionCase: string, cardDefId?: number) => ({
    priority,
    then: { action_case: actionCase, ...(cardDefId !== undefined ? { card_def_id: cardDefId } : {}) },
  })

  it("当前树没有该 priority 的规则 ⇒ resolved/rule-removed", () => {
    const tree = currentTreeOf({ general: { rules: [rule(18, "playCard", 332005)] } })
    const result = resolveStaleFinding(finding("general:global:19"), tree)
    expect(result.kind).toBe("resolved")
    if (result.kind === "resolved") {
      expect(result.finding.reason).toBe("rule-removed")
      expect(result.finding.ruleKey).toBe("general:global:19")
      expect(result.finding.instanceId).toContain("generatedButUnusedDice/9")
    }
  })

  it("规则仍在、但 then.action_case 不再是被指控动作 ⇒ resolved/action-not-produced", () => {
    const tree = currentTreeOf({ general: { rules: [rule(19, "useSkill")] } })
    const result = resolveStaleFinding(finding("general:global:19"), tree)
    expect(result.kind).toBe("resolved")
    if (result.kind === "resolved") expect(result.finding.reason).toBe("action-not-produced")
  })

  it("规则仍在、动作相同但 card_def_id 不符 ⇒ resolved/action-not-produced（witness 有卡 id 时）", () => {
    const tree = currentTreeOf({ general: { rules: [rule(19, "playCard", 999)] } })
    const result = resolveStaleFinding(
      finding("general:global:19", { generated: 2, diceBefore: 1, diceAtRoundEnd: 2, cardDefId: 330002 }),
      tree,
    )
    expect(result.kind).toBe("resolved")
    if (result.kind === "resolved") expect(result.finding.detail).toContain("cannot produce accused card 330002")
  })

  it("规则仍在且仍可能产出被指控动作 ⇒ 继续阻断", () => {
    const tree = currentTreeOf({ general: { rules: [rule(19, "playCard", 330002)] } })
    expect(resolveStaleFinding(finding("general:global:19"), tree).kind).toBe("keep")
  })

  it("映射失败（裸键 vs portfolio / 缺层 / 同键多条）⇒ 继续阻断", () => {
    const layered = currentTreeOf({ general: { rules: [rule(19, "playCard")] }, singles: [] })
    expect(resolveStaleFinding(finding("global:19"), layered).kind).toBe("keep")
    const missingLayer = currentTreeOf({ general: { rules: [] } })
    expect(resolveStaleFinding(finding("single:7:global:19"), missingLayer).kind).toBe("keep")
    const ambiguous = currentTreeOf({ general: { rules: [rule(19, "playCard"), rule(19, "playCard")] } })
    expect(resolveStaleFinding(finding("general:global:19"), ambiguous).kind).toBe("keep")
  })

  it("general 与 single 不串层：general 键不会命中 single 里同 priority 的规则", () => {
    const tree = currentTreeOf({
      general: { rules: [] },
      singles: [{ label: "7", plan: { rules: [rule(19, "playCard", 330002)] } }],
    })
    expect(resolveStaleFinding(finding("general:global:19"), tree).kind).toBe("resolved")
    expect(resolveStaleFinding(finding("single:7:global:19"), tree).kind).toBe("keep")
  })

  it("只有文本（note / predictionPostmortem）不能关闭：结构仍在就继续阻断", () => {
    const instance = finding("general:global:19", { generated: 2, diceBefore: 4, diceAtRoundEnd: 6 })
    instance.note = "the model removed general:global:19 / rule no longer exists / 已删除"
    ;(instance.witness as Record<string, unknown>)["predictionPostmortem"] = "rule deleted"
    const tree = currentTreeOf({ general: { rules: [rule(19, "playCard", 330002)] } })
    expect(resolveStaleFinding(instance, tree).kind).toBe("keep")
  })

  it("adoptionFeedbackOf：带 currentTree 时 stale 进 resolved、不进 blocking；不带时行为不变", () => {
    const instances = [finding("general:global:19", { generated: 2, diceBefore: 4, diceAtRoundEnd: 6 })]
    const withTree = adoptionFeedbackOf({
      instances,
      currentTree: currentTreeOf({ general: { rules: [rule(18, "playCard", 332005)] } }),
    })
    expect(withTree.blocking).toEqual([])
    expect(withTree.resolved.length).toBe(1)
    expect(withTree.resolved[0]!.reason).toBe("rule-removed")
    expect(withTree.advisory.some((line) => line.includes("[resolved/rule-removed]"))).toBe(true)
    expect(withTree.counts.resolved).toBe(1)
    expect(withTree.counts.keptBlocking).toBe(0)
    const withoutTree = adoptionFeedbackOf({ instances })
    expect(withoutTree.blocking.length).toBe(1)
    expect(withoutTree.resolved).toEqual([])
    expect(withoutTree.counts.keptBlocking).toBe(1)
    expect(instances[0]!.instanceId).toContain("generatedButUnusedDice/9")
  })
})

/**
 * t15（2026-10-31 起）：D 层「历史 stale 读数 × 当前树」的关闭机制回归。
 *
 * **fixture 钉在不可变归档（2026-11-11 t8）**：r1 树读 `attempt-2-scene/` 的归档副本，
 * **不**读 live `treatment-r1/`。原因（t7 的 failed）：真实运行会重写同名 `plans/general.r1.json`，
 * 第三次运行后本用例硬编码的 sibling 键（ds-d4 `general:global:18` / qw-d4
 * `general:global:22`）已不在新树里，断言从「按设计继续阻断」退化成「键根本不存在」——
 * 那是**断言失效**，不是行为变化。归档树带 `attempt-2-scene/ARCHIVE-MANIFEST.json`
 * 的逐文件 sha256，本用例当场核对，因此「换了一版树」会报错而不是静默漂移。
 *
 * 语义保持（不做动态挑选）：sibling 是**写死的**两个键，不从当前树里现挑——现挑会让
 * 「sibling 已消失」这种失效变成永远通过。r0 树读 `shared-r0/` 冻结根（与三臂 r0 副本
 * 逐字节相同，身份由 FREEZE/identity 核验过）。
 */
describe("t15：落盘 ds-d4 / qw-d4 的零 LLM 回归（fixture = attempt-2-scene 不可变归档）", () => {
  const root = fileURLToPath(new URL("../../../../output/decision-value-counterfactual-20261110/", import.meta.url))
  /** 归档的 r1 树根（只读；sha256 由 ARCHIVE-MANIFEST 钉住） */
  const archivedR1Root = join(root, "attempt-2-scene", "treatment-r1", "portfolios")
  /** r0 冻结根（三臂共享的起始计划） */
  const r0Root = join(root, "shared-r0", "portfolios")
  const cells = [
    { cell: "ds-d4", stale: "general:global:19", sibling: "general:global:18", model: "deepseek-flash", deck: "4", stalePriority: 19, siblingPriority: 18 },
    { cell: "qw-d4", stale: "general:global:25", sibling: "general:global:22", model: "qwen3.8-flash", deck: "4", stalePriority: 25, siblingPriority: 22 },
  ] as const

  function sha256OfFile(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex")
  }

  /** 归档清单里该臂 r1 general 树的 sha256（缺失 ⇒ undefined，用例会断言它存在） */
  function archivedShaOf(model: string, deck: string): string | undefined {
    const manifestPath = join(root, "attempt-2-scene", "ARCHIVE-MANIFEST.json")
    if (!existsSync(manifestPath)) return undefined
    const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
      files: Array<{ arm: string; relativePath: string; sha256: string }>
    }
    return manifest.files.find((file) => file.arm === `${model}/d${deck}` && file.relativePath === "plans/general.r1.json")?.sha256
  }

  it("真实 r0 读数 × 归档 r1 树：磐岩盟契（19/25）关闭 33/24 条，sibling（18/22）仍阻断；r0 树全部阻断", () => {
    for (const { cell, stale, sibling, model, deck, stalePriority, siblingPriority } of cells) {
      const instancesPath = join(root, "process-readouts", cell, "r0", "instances.json")
      const r0Path = join(r0Root, model, "v4.0", deck, "plans", "general.r0.json")
      const r1Path = join(archivedR1Root, model, "v4.0", deck, "plans", "general.r1.json")
      // 路径纪律（t8）：r1 必须取自归档树、r0 必须取自冻结根 —— 不读 live `treatment-r1/`
      expect(r1Path, `${cell}: r1 fixture must live under attempt-2-scene`).toContain("attempt-2-scene")
      expect(r0Path, `${cell}: r0 fixture must live under shared-r0`).toContain("shared-r0")
      expect(existsSync(instancesPath), `${cell}: landed r0 readouts`).toBe(true)
      expect(existsSync(r0Path), `${cell}: frozen r0 tree`).toBe(true)
      expect(existsSync(r1Path), `${cell}: archived r1 tree (attempt-2-scene)`).toBe(true)
      // fixture 字节身份：归档清单的 sha256 必须成立（换树/改档即失败，不静默漂移）
      const expectedSha = archivedShaOf(model, deck)
      expect(expectedSha, `${cell}: ARCHIVE-MANIFEST entry for plans/general.r1.json`).toBeTruthy()
      expect(sha256OfFile(r1Path), `${cell}: archived r1 tree matches its ARCHIVE-MANIFEST sha256`).toBe(expectedSha)
      // 断言目标键确实由这份不可变树承载：stale 已删、sibling 仍在（写死，不动态挑）
      const r1Plan = JSON.parse(readFileSync(r1Path, "utf-8")) as { rules?: Array<{ priority?: number }> }
      const priorities = (r1Plan.rules ?? []).map((rule) => rule.priority)
      expect(priorities, `${cell}: stale priority removed from the archived r1 tree`).not.toContain(stalePriority)
      expect(priorities, `${cell}: sibling priority still present in the archived r1 tree`).toContain(siblingPriority)

      const loaded = JSON.parse(readFileSync(instancesPath, "utf-8")) as { instances: DecisionValueInstance[] }
      const r0Tree = currentTreeOf({ general: JSON.parse(readFileSync(r0Path, "utf-8")) as PlanLike })
      const r1Tree = currentTreeOf({ general: JSON.parse(readFileSync(r1Path, "utf-8")) as PlanLike })

      const staleInstances = loaded.instances.filter((i) => i.attribution.ruleKey === stale)
      expect(staleInstances.length, `${cell}: ${stale} instances`).toBeGreaterThan(0)
      // 参照：不带当前树时这些实例里有多少「机械可证明的阻断候选」（undecidable/见证不完整的本来就不阻断）
      const beforeTree = adoptionFeedbackOf({ instances: staleInstances })
      const freshFeedback = adoptionFeedbackOf({ instances: staleInstances, currentTree: r1Tree })
      expect(freshFeedback.blocking, `${cell}: stale findings must not block`).toEqual([])
      expect(freshFeedback.resolved.length).toBe(beforeTree.counts.blockingCandidates)
      expect(beforeTree.counts.blockingCandidates).toBeGreaterThan(0)
      for (const resolved of freshFeedback.resolved) expect(resolved.reason).toBe("rule-removed")

      const siblingInstances = loaded.instances.filter((i) => i.attribution.ruleKey === sibling)
      expect(siblingInstances.length, `${cell}: ${sibling} instances`).toBeGreaterThan(0)
      const siblingFeedback = adoptionFeedbackOf({ instances: siblingInstances, currentTree: r1Tree })
      expect(siblingFeedback.resolved).toEqual([])
      expect(siblingFeedback.blocking.length).toBeGreaterThan(0)

      const r0Feedback = adoptionFeedbackOf({ instances: staleInstances, currentTree: r0Tree })
      expect(r0Feedback.resolved).toEqual([])
      expect(r0Feedback.blocking.length).toBeGreaterThan(0)
    }
  })

  it("归档 fixture 上的绝对读数钉死（ds-d4 33 关闭 / qw-d4 24 关闭；sibling 各 3 条继续阻断；r0 各 8 条）", () => {
    for (const { cell, stale, sibling, model, deck } of cells) {
      const loaded = JSON.parse(readFileSync(join(root, "process-readouts", cell, "r0", "instances.json"), "utf-8")) as {
        instances: DecisionValueInstance[]
      }
      const r1Tree = currentTreeOf({
        general: JSON.parse(readFileSync(join(archivedR1Root, model, "v4.0", deck, "plans", "general.r1.json"), "utf-8")) as PlanLike,
      })
      const r0Tree = currentTreeOf({
        general: JSON.parse(readFileSync(join(r0Root, model, "v4.0", deck, "plans", "general.r0.json"), "utf-8")) as PlanLike,
      })
      const staleInstances = loaded.instances.filter((i) => i.attribution.ruleKey === stale)
      const siblingInstances = loaded.instances.filter((i) => i.attribution.ruleKey === sibling)
      const fresh = adoptionFeedbackOf({ instances: staleInstances, currentTree: r1Tree })
      const siblingFeedback = adoptionFeedbackOf({ instances: siblingInstances, currentTree: r1Tree })
      const r0Feedback = adoptionFeedbackOf({ instances: staleInstances, currentTree: r0Tree })
      const expected = cell === "ds-d4"
        ? { stale: 33, siblingBlocking: 3, r0Blocking: 8 }
        : { stale: 24, siblingBlocking: 3, r0Blocking: 8 }
      expect(fresh.resolved.length, `${cell}: resolved on archived r1`).toBe(expected.stale)
      expect(fresh.blocking).toEqual([])
      expect(siblingFeedback.resolved).toEqual([])
      expect(siblingFeedback.blocking.length, `${cell}: sibling keeps blocking`).toBe(expected.siblingBlocking)
      expect(r0Feedback.resolved).toEqual([])
      expect(r0Feedback.blocking.length, `${cell}: r0 tree keeps blocking`).toBe(expected.r0Blocking)
    }
  })
})

/**
 * t2（2026-11-11）：**欠账提前回注**的真实现场回归（零 LLM）。
 *
 * 现场 = `attempt-2-scene` 的 ds-d4 单元：
 * - 第 2 轮 patch 改了 `single:7:global:10`（该 patch 的合成判定是 `revise`）；
 * - 第 7 轮 `final` 把它写成 `keep`，被收尾覆盖闸打回：
 *   `rules changed this round must have revise/remove rather than keep: single:7:global:10`，
 *   此时只剩 3 轮，最终该格 `turn_cap_draft`、treatment 记 missing。
 *
 * 本组用例把「欠账面」按落盘产物重建，证明三件事：
 * ① 收尾覆盖闸与提前欠账通道**同判据**（同一 `coverageProblemsOf`）；
 * ② 改树后的第一次 patch 就能看到欠账（含「不要把改动键降级成 keep」这一条，正是本现场的死因）；
 * ③ 补一个合法 verdict 后，剩余数与覆盖问题同步减少（提前显示不放宽收尾闸）。
 *
 * 证据来源（只读落盘，`output/` 不入库 ⇒ 归档不存在时跳过）：
 * - 规则树：`shared-r0/portfolios/deepseek-flash/v4.0/4/plans/{general.r0.json,single.7.r0.json}`
 *   （r0 冻结根；与 `treatment-r1/` 下的副本逐字节相同，但**不读 live 目录**——t8：live r1 会被真实运行重写）
 * - 命令：`attempt-2-scene/.../reflect.transcript.jsonl` 第 2 / 7 轮
 * - 证据涉及的规则键：同目录 `reflect.prompt.txt` 的逐规则读数（JSON 映射的键）
 */
describe("t2：ds-d4 真实 patch/final 现场的欠账回注（零 LLM）", () => {
  const root = fileURLToPath(new URL("../../../../output/decision-value-counterfactual-20261110/", import.meta.url))
  const plansDir = join(root, "shared-r0/portfolios/deepseek-flash/v4.0/4/plans")
  const sceneDir = join(root, "attempt-2-scene/treatment-r1/portfolios/deepseek-flash/v4.0/4")

  /** 证据段里逐规则读数的键（JSON 映射：键 = ruleRef，值 = 计数） */
  function evidenceRefsFromPrompt(text: string): Set<string> {
    const refs = new Set<string>()
    for (const block of text.matchAll(/\{[^{}]*\}/g)) {
      for (const key of block[0].matchAll(/"((?:general|single|intent|phase):[^"]*)":\s*\d+/g)) refs.add(key[1]!)
    }
    return refs
  }

  function transcriptTurn(records: Array<{ turn: number; raw: string }>, turn: number): unknown {
    const record = records.find((entry) => entry.turn === turn)
    expect(record, `turn ${turn} in transcript`).toBeDefined()
    return JSON.parse(record!.raw)
  }

  it("首次相关 patch 后即可见欠账；final 的 keep 仍由同一判据裁决；补齐后剩余数下降", () => {
    const transcriptPath = join(sceneDir, "reflect.transcript.jsonl")
    const promptPath = join(sceneDir, "reflect.prompt.txt")
    if (!existsSync(plansDir) || !existsSync(transcriptPath) || !existsSync(promptPath)) return
    const general = JSON.parse(readFileSync(join(plansDir, "general.r0.json"), "utf-8")) as GamePlanV1
    const single = JSON.parse(readFileSync(join(plansDir, "single.7.r0.json"), "utf-8")) as GamePlanV1
    const records = readFileSync(transcriptPath, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { turn: number; raw: string })

    const declaredRefs = new Set<string>([
      ...collectRuleKeys(general, { kind: "general" }),
      ...collectRuleKeys(single, { kind: "single", label: "7" }),
    ])
    const evidenceRefs = evidenceRefsFromPrompt(readFileSync(promptPath, "utf-8"))
    expect(evidenceRefs.size).toBeGreaterThan(10)
    // 该 run 的两个零命中告警桶都是空（transcript 的 prompt 里是 `{}` / `[]`）⇒ 空集是忠实重建
    const zeroHitRefs = new Set<string>()

    // ① 第 2 轮 patch（真实 ops）→ 与 reflect 同源的累计判定（applied.verdicts）
    const turn2 = transcriptTurn(records, 2) as { ops: unknown[] }
    const applied = applyPlanPatch({ general, singles: [{ label: "7", plan: single }] }, { ops: turn2.ops as never })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const patchVerdicts = applied.verdicts
    expect(patchVerdicts.some((v) => v.ruleRef === "single:7:global:10" && v.verdict === "revise")).toBe(true)
    const patchChanged = new Set(patchVerdicts.filter((v) => v.verdict !== "keep").map((v) => v.ruleRef))
    const patchInput = { declaredRefs, changedRefs: patchChanged, zeroHitRefs, evidenceRefs }

    // ② 改树后第一次 patch 的回注：欠账非空、逐条列全，并且**点名改动键不得降级为 keep**
    const afterPatch = pendingScopedReviewEntries(patchVerdicts, patchInput)
    expect(afterPatch.length).toBeGreaterThan(0)
    // 证据涉及但还没有判定的键确实在欠账里
    expect(afterPatch.some((entry) => entry.sources.includes("evidence"))).toBe(true)
    const patchNote = formatScopedVerdictDebtEntries(afterPatch, { changedRefs: [...patchChanged] })!
    expect(patchNote).toContain(`scoped verdict debt: ${afterPatch.length} required ruleRef(s)`)
    for (const entry of afterPatch) expect(patchNote).toContain(entry.ref)
    expect(patchNote).toContain("do not downgrade any of them to keep in the final")
    expect(patchNote).toContain("single:7:global:10")
    // 未涉及的声明键不合成 keep（not-reviewed）
    expect(patchNote).toContain("stays not-reviewed and needs no entry")
    const notReviewed = [...declaredRefs].filter((ref) => !afterPatch.some((entry) => entry.ref === ref))
    expect(notReviewed.length).toBeGreaterThan(0)
    for (const ref of notReviewed.slice(0, 3)) expect(patchNote).not.toContain(`${ref} [`)

    // ③ 第 7 轮真实 final（把它写成 keep）⇒ 与收尾覆盖闸同一行点名，且欠账条目带 changed-kept
    const turn7 = transcriptTurn(records, 7) as { result: { ruleVerdicts?: Array<Record<string, unknown>> } }
    const submitted: RuleVerdictLike[] = turn7.result.ruleVerdicts ?? []
    const finalChanged = new Set([
      ...patchChanged,
      ...submitted
        .filter((v) => v.verdict !== "keep")
        .map((v) => (typeof v.ruleRef === "string" ? v.ruleRef : ""))
        .filter((ref) => ref.length > 0),
    ])
    const finalInput = { declaredRefs, changedRefs: finalChanged, zeroHitRefs, evidenceRefs }
    const finalEntries = pendingScopedReviewEntries([...patchVerdicts, ...submitted], finalInput)
    const stale = finalEntries.find((entry) => entry.ref === "single:7:global:10")
    expect(stale).toBeDefined()
    expect(stale!.sources).toEqual(["changed"])
    expect(stale!.problems).toEqual(["changed-kept"])
    const coverage = ruleVerdictCoverageIssues([...patchVerdicts, ...submitted], finalInput).join("\n")
    expect(coverage).toContain("rules changed this round must have revise/remove rather than keep: single:7:global:10")

    // ④ 补一个合法 revise ⇒ 该键同时从欠账面与覆盖问题里消失（剩余数恰好 −1）
    const repaired = [
      ...patchVerdicts,
      ...submitted.map((verdict) => verdict.ruleRef === "single:7:global:10"
        ? { ...verdict, verdict: "revise", justification: "changed: tightened the 4-dice gate this round" }
        : verdict),
    ]
    const afterRepair = pendingScopedReviewEntries(repaired, finalInput)
    expect(afterRepair.map((entry) => entry.ref)).not.toContain("single:7:global:10")
    expect(afterRepair.length).toBe(finalEntries.length - 1)
    expect(ruleVerdictCoverageIssues(repaired, finalInput).join("\n")).not.toContain("single:7:global:10")
  })
})

// ── t2：condition-excludes-witness（逐实例条件关闭）──────────────────────────

/**
 * `condition-excludes-witness` 的验收面：
 *
 * - 关闭依据 = 该条 finding **自己的**原始决策点上，当前树里同层唯一规则的**修订后 `when`**
 *   三态求值为 `false` 且无 `unknown`；
 * - 同一 `ruleKey` 的多条实例各自判定（部分排除时其余继续阻断）；
 * - 缺字段 / 执行期累计字段 / `opp.estimate.*` 盲区 / 对齐失败 / 归因属其他规则 / 缺上下文
 *   ⇒ 一律保持阻断；
 * - `--decision-value-adoption off`（不传 `witnessPointOf`）、control 臂与只给 `currentTree`
 *   的既有调用**逐字节不变**；
 * - `rule-removed`（含重编号）与 `action-not-produced` 语义不被本路径接管。
 */
describe("t2：condition-excludes-witness（逐实例条件关闭）", () => {
  const gameData = getData(CURRENT_VERSION)
  /** 修订后 `when`：掷骰点确认「存活≤2 且骰数≥2」才打这张牌 */
  const revisedWhen = [
    { field: "self.aliveCount", op: "<=", value: 2 },
    { field: "dice.total", op: ">=", value: 2 },
  ]

  /** 闭包判定要用的最小状态（只填 fields.ts 的求值面） */
  function witnessState(opts?: { dice?: number[]; alive?: number; round?: number; turn?: number; energy?: number; maxEnergy?: number }): PbViewState {
    const dice = opts?.dice ?? [1]
    const alive = opts?.alive ?? 2
    const energy = opts?.energy ?? 0
    const maxEnergy = opts?.maxEnergy ?? 2
    const mkChar = (definitionId: number, hp: number, id: number, defeated = false) => ({
      id, definitionId, health: defeated ? 0 : hp, maxHealth: 10, energy, maxEnergy, aura: 0, defeated,
    })
    const sideOf = (ids: [number, number, number], defIds: [number, number, number], aliveCount: number) => ({
      activeCharacterId: ids[0],
      character: [
        mkChar(defIds[0], 10, ids[0], aliveCount < 1),
        mkChar(defIds[1], 8, ids[1], aliveCount < 2),
        mkChar(defIds[2], 8, ids[2], aliveCount < 3),
      ],
      dice: [] as number[],
      handCard: [],
      summon: [],
      support: [],
      combatStatus: [],
      declaredEnd: false,
      initiativeSkill: [],
      legendUsed: false,
      pileCard: [],
    })
    return {
      roundNumber: opts?.round ?? 4,
      currentTurn: opts?.turn ?? 0,
      player: [
        { ...sideOf([-1, -2, -3], [1605, 1309, 1602], alive), dice },
        sideOf([-4, -5, -6], [2301, 2302, 2303], 3),
      ],
    } as unknown as PbViewState
  }

  /** 决策点：默认就是「实例自己的那一点」（run-a/game-0001/side0/<seq>） */
  function pointFor(seq: number, opts?: {
    dice?: number[]
    alive?: number
    round?: number
    turn?: number
    traceRule?: string | null
    game?: string
    side?: 0 | 1
  }): WitnessDecisionPoint {
    return witnessDecisionPointOf(
      "run-a",
      {
        game: opts?.game ?? "game-0001",
        seq,
        round: opts?.round ?? 4,
        turn: opts?.turn ?? 0,
        side: opts?.side ?? 0,
        traceRule: opts?.traceRule === undefined ? "general:global:19" : opts.traceRule,
        state: witnessState({ dice: opts?.dice ?? [1], alive: opts?.alive ?? 2 }),
      } as unknown as ReplayPoint,
      gameData,
      opts?.side ?? 0,
    )
  }

  const ruleWith = (priority: number, when: readonly unknown[] | undefined, cardDefId = 330002) => ({
    priority,
    ...(when === undefined ? {} : { when }),
    then: { action_case: "playCard", card_def_id: cardDefId },
  })

  /** 一条可关闭的 finding（骰数 1 = 修订后 when 在该点为假） */
  function closeable(seq: number, opts?: { ruleKey?: string; priority?: number; single?: boolean }): DecisionValueInstance {
    return instance({
      readout: "generatedButUnusedDice",
      state: "not_observed",
      seq,
      priority: opts?.priority ?? 19,
      single: opts?.single === true,
      witness: { generated: 1, diceBefore: 1, diceAtRoundEnd: 2, cardDefId: 330002 },
    })
  }

  /** 改写一条 finding 的归因键（跨层/重编号用例；层标签按键还原，其余字段不动） */
  function withRuleKey(target: DecisionValueInstance, ruleKey: string, priority = 19): DecisionValueInstance {
    const single = /^single:([^:]+):/.exec(ruleKey)
    return {
      ...target,
      attribution: {
        ...target.attribution,
        ruleKey,
        priority,
        scope: "global",
        layer: single === null ? "general" : "single",
        layerLabel: single === null ? null : single[1]!,
      },
    }
  }

  it("全部排除：同一 ruleKey 的 3 条实例各自为假 ⇒ 全部关闭、blocking 清空", () => {
    const instances = [7, 11, 13].map((seq) => closeable(seq))
    const feedback = adoptionFeedbackOf({
      instances,
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } }),
      witnessPointOf: (target) => pointFor(target.seq),
    })
    expect(feedback.blocking).toEqual([])
    expect(feedback.resolved.length).toBe(3)
    expect(feedback.resolved.map((resolved) => resolved.reason)).toEqual(Array(3).fill("condition-excludes-witness"))
    expect(feedback.counts.resolved).toBe(3)
    expect(feedback.counts.keptBlocking).toBe(0)
    expect(feedback.advisory.some((line) => line.includes("[resolved/condition-excludes-witness]"))).toBe(true)
    // 逐实例证明：身份 / 决策点 / 当前规则键 / 三态求值都在（不按 ruleKey 批量）
    for (const resolved of feedback.resolved) {
      const proof = resolved.witnessProof
      expect(proof, resolved.instanceId).toBeDefined()
      expect(proof!.instanceId).toBe(resolved.instanceId)
      expect(proof!.ruleKey).toBe("general:global:19")
      expect(proof!.layerKey).toBe("general")
      expect(proof!.decisionPoint.traceRule).toBe("general:global:19")
      expect(proof!.decisionPoint.round).toBe(4)
      expect(proof!.decisionPoint.turn).toBe(0)
      expect(proof!.alignment).toEqual({ witnessDiceBefore: 1, stateDice: 1, diceAligned: true })
      expect(proof!.evaluation.result).toBe(false)
      expect(proof!.evaluation.unknownFields).toEqual([])
      expect(proof!.evaluation.items.length).toBeGreaterThan(0)
      expect(proof!.revisedWhen).toEqual(revisedWhen)
    }
    // advisory 文本带决策点与逐项求值（人读可审计）
    const resolvedLine = feedback.advisory.find((line) => line.includes("[resolved/condition-excludes-witness]"))!
    expect(resolvedLine).toContain("run-a/game-0001/side0/seq 7")
    expect(resolvedLine).toContain("round 4, turn 0")
    expect(resolvedLine).toContain("dice.total >= 2")
  })

  it("部分排除：一条实例在该点仍为真 ⇒ 其余关闭、该条继续阻断（逐实例，不批量豁免）", () => {
    const instances = [7, 11, 13].map((seq) => closeable(seq))
    const feedback = adoptionFeedbackOf({
      instances,
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } }),
      witnessPointOf: (target) => pointFor(target.seq, { dice: target.seq === 11 ? [1, 1] : [1] }),
    })
    expect(feedback.resolved.length).toBe(2)
    expect(feedback.blocking.length).toBe(1)
    expect(feedback.blocking[0]).toContain("generatedButUnusedDice/11")
    expect(feedback.counts.keptBlocking).toBe(1)
    expect(feedback.resolved.map((resolved) => resolved.instanceId)).toEqual([
      "run-a/game-0001/side0/generatedButUnusedDice/7",
      "run-a/game-0001/side0/generatedButUnusedDice/13",
    ])
  })

  it("missing / 执行期累计字段 ⇒ unknown ⇒ 保持阻断（缺字段绝不当 false）", () => {
    const cases: ReadonlyArray<{ id: string; when: readonly unknown[] }> = [
      { id: "missing-field", when: [{ field: "self.noSuchFieldInContract", op: "==", value: 1 }] },
      { id: "degraded-cumulative", when: [{ field: "self.cardPlayedThisGame.332005", op: ">=", value: 0 }] },
      { id: "degraded-turn-counter", when: [{ field: "actionsTakenThisTurn", op: ">=", value: 0 }] },
      { id: "degraded-phase", when: [{ field: "phase", op: "==", value: "none" }] },
    ]
    for (const testCase of cases) {
      const feedback = adoptionFeedbackOf({
        instances: [closeable(7)],
        currentTree: currentTreeOf({ general: { rules: [ruleWith(19, testCase.when)] } }),
        witnessPointOf: (target) => pointFor(target.seq),
      })
      expect(feedback.resolved, testCase.id).toEqual([])
      expect(feedback.blocking.length, testCase.id).toBe(1)
    }
  })

  it("opp.estimate 盲区：静态统计会把它读成恒假，本路径必须落 unknown ⇒ 保持阻断", () => {
    const feedback = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({
        general: { rules: [ruleWith(19, [{ field: "opp.estimate.coreCount", op: "<=", value: 1 }])] },
      }),
      witnessPointOf: (target) => pointFor(target.seq),
    })
    expect(feedback.resolved).toEqual([])
    expect(feedback.blocking.length).toBe(1)
    expect(feedback.advisory.some((line) => line.includes("[resolved/"))).toBe(false)
  })

  it("跨层不匹配：general 键不会用 single 层同 priority 规则关闭；single 键在自己层内正常判定", () => {
    const tree = currentTreeOf({
      general: { rules: [] },
      singles: [{ label: "7", plan: { rules: [ruleWith(19, revisedWhen)] } }],
    })
    const generalFeedback = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: tree,
      witnessPointOf: (target) => pointFor(target.seq),
    })
    // general 层没有该规则 ⇒ 仍走既有 rule-removed，本路径不接管
    expect(generalFeedback.resolved.length).toBe(1)
    expect(generalFeedback.resolved[0]!.reason).toBe("rule-removed")
    const singleFeedback = adoptionFeedbackOf({
      instances: [withRuleKey(closeable(7), "single:7:global:19")],
      currentTree: tree,
      witnessPointOf: (target) => pointFor(target.seq, { traceRule: "single:7:global:19" }),
    })
    expect(singleFeedback.resolved.length).toBe(1)
    expect(singleFeedback.resolved[0]!.reason).toBe("condition-excludes-witness")
    expect(singleFeedback.resolved[0]!.layerKey).toBe("single:7")
  })

  it("重编号：ruleKey 变即不同规则，新键（同 then）不构成旧 finding 的关闭证据", () => {
    const feedback = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({ general: { rules: [ruleWith(20, revisedWhen)] } }),
      witnessPointOf: (target) => pointFor(target.seq),
    })
    // 旧键 19 已不存在：仍只按既有 rule-removed 关闭，本路径不参与
    expect(feedback.resolved.length).toBe(1)
    expect(feedback.resolved[0]!.reason).toBe("rule-removed")
    expect(feedback.resolved[0]!.detail).toContain("no rule with global:19")
  })

  it("他规则同动作：执行期归因属别的 ruleKey ⇒ 不作为本规则已修复的证据", () => {
    const feedback = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } }),
      witnessPointOf: (target) => pointFor(target.seq, { traceRule: "general:global:20" }),
    })
    expect(feedback.resolved).toEqual([])
    expect(feedback.blocking.length).toBe(1)
  })

  it("witness 与状态签名未对齐（骰数不符 / 决策点缺失）⇒ 保持阻断", () => {
    const misaligned = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } }),
      witnessPointOf: (target) => pointFor(target.seq, { dice: [1, 1, 1] }),
    })
    expect(misaligned.resolved).toEqual([])
    expect(misaligned.blocking.length).toBe(1)
    const missingPoint = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } }),
      witnessPointOf: () => null,
    })
    expect(missingPoint.resolved).toEqual([])
    expect(missingPoint.blocking.length).toBe(1)
  })

  it("off / control / 缺上下文：不传 witnessPointOf、缺 currentTree 时的反馈逐字不变", () => {
    const instances = [7, 11, 13].map((seq) => closeable(seq))
    const tree = currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen)] } })
    const withoutWitness = adoptionFeedbackOf({ instances, currentTree: tree })
    const offFeedback = adoptionFeedbackOf({
      instances,
      currentTree: tree,
      witnessPointOf: () => null,
    })
    const noTree = adoptionFeedbackOf({
      instances,
      witnessPointOf: (target) => pointFor(target.seq),
    })
    for (const feedback of [withoutWitness, offFeedback, noTree]) {
      expect(feedback.resolved).toEqual([])
      expect(feedback.blocking.length).toBe(3)
      expect(feedback.counts.resolved).toBe(0)
      expect(feedback.counts.keptBlocking).toBe(3)
    }
    // 阻断文本与旧实现逐字相同（条件路径不参与文案）
    expect(offFeedback.blocking).toEqual(withoutWitness.blocking)
    expect(noTree.blocking).toEqual(withoutWitness.blocking)
    // 无条件的既有路径：块状断言 sanity——本组用例不引入新的 advisory
    expect(offFeedback.advisory.some((line) => line.includes("[resolved/"))).toBe(false)
  })

  it("既有 action-not-produced 优先：同规则 then 已换卡时按原路径关闭（不落条件路径）", () => {
    const feedback = adoptionFeedbackOf({
      instances: [closeable(7)],
      currentTree: currentTreeOf({ general: { rules: [ruleWith(19, revisedWhen, 330099)] } }),
      witnessPointOf: (target) => pointFor(target.seq),
    })
    expect(feedback.resolved.length).toBe(1)
    expect(feedback.resolved[0]!.reason).toBe("action-not-produced")
  })
})

/**
 * t2 归档回归（零 LLM）：**生产实现** 在第 9 轮那一刻的树上必须复现 t1 的逐实例判定。
 *
 * 输入（全部只读；t11 起固定为**不可变归档**）：
 * - `attempt-3-result/treatment-r1/portfolios/<model>/v4.0/4/`：attempt-3 的 transcript（patch ops
 *   与逐轮反馈）。**不读 live `treatment-r1`**——那棵树会被后续 attempt（t6 的第四轮）覆盖，
 *   而 attempt-4 的 transcript raw 里含 prose / `<tool_call>` 包装，读它会得到与 attempt-3 无关的输入。
 * - `shared-r0/portfolios/<model>/v4.0/4/plans/*.r0.json`：基树；逐文件 sha256 与 `FREEZE.json` 相等。
 * - `evidence-r0/<cell>`：E1 证据对局（读数实例与决策点语料）。
 * - t1 的 `ARCHIVE-REPLAY.json`：逐实例 `wouldClose` 与决策点读数。
 *
 * transcript 的 raw 解析**不跳过、不猜测**：行级或 patch raw 级 JSON 解析失败一律抛出带
 * 文件名 / 行号 / sha256 / 片段前缀的显式错误（t11：不能用"非 JSON 就当 patch 不存在"制造通过）。
 *
 * 断言：
 * - 生产 `adoptionFeedbackOf({…, currentTree, witnessPointOf})` 关闭的实例集合
 *   = t1 报告 `wouldClose` 集合（ds-d4 / qw-d4 各 3 条），原因全部是
 *   `condition-excludes-witness`，且 blocking 清空；
 * - 每条证明的规则键 / 决策点 round+turn / 骰面见证 / 修订后 when 与 t1 记录逐项相等。
 */
describe("t2：attempt-3 归档回归（生产实现 × t1 逐实例判定）", () => {
  const root = fileURLToPath(new URL("../../../../output/decision-value-counterfactual-20261110/", import.meta.url))
  const reportPath = fileURLToPath(new URL("../../../../output/decision-value-condition-closure/ARCHIVE-REPLAY.json", import.meta.url))

  interface FrozenManifest {
    planFiles: Record<string, {
      plans: Record<string, { dir: string; files: Array<{ relativePath: string; sha256: string }> }>
    }>
  }

  /** `FREEZE.json` 里 (cell, arm, relativePath) 的冻结 sha256（缺失 ⇒ 直接失败，不跳过） */
  function frozenSha(freeze: FrozenManifest, cell: string, arm: string, relativePath: string): string {
    const record = freeze.planFiles[cell]?.plans[arm]
    const entry = record?.files.find((file) => file.relativePath.split("\\").join("/") === relativePath)
    if (entry === undefined) throw new Error(`FREEZE.json 缺 ${cell}/${arm}/${relativePath}（不能跳过校验）`)
    return entry.sha256
  }

  /** transcript 行解析：失败 ⇒ 显式诊断（不跳过坏行） */
  function parseTranscriptLine(text: string, meta: { file: string; line: number; sha: string }): { raw?: string } {
    try {
      return JSON.parse(text) as { raw?: string }
    } catch (error) {
      throw new Error(
        `[archive-transcript] 第 ${meta.line} 行不是合法 JSON：${(error as Error).message}`
        + ` | file=${meta.file} | sha256=${meta.sha} | head=${JSON.stringify(text.slice(0, 160))}`,
      )
    }
  }

  /** patch raw 解析：仅对**已由选择器命中**的 raw 调用；失败 ⇒ 显式诊断（不猜、不跳过） */
  function parsePatchRaw(raw: string, meta: { file: string; line: number; sha: string }): unknown {
    try {
      return JSON.parse(raw)
    } catch (error) {
      throw new Error(
        `[patch-raw] 第 ${meta.line} 行的 raw 命中 patch 选择器但不是合法 JSON：${(error as Error).message}`
        + ` | file=${meta.file} | sha256=${meta.sha} | head=${JSON.stringify(raw.slice(0, 160))}`,
      )
    }
  }

  it("ds-d4 / qw-d4：关闭集合、原因、决策点与三态求值均与 t1 一致", async () => {
    if (!existsSync(reportPath) || !existsSync(join(root, "evidence-r0")) || !existsSync(join(root, "FREEZE.json"))) return
    const report = JSON.parse(readFileSync(reportPath, "utf-8")) as {
      gameVersion: string
      cells: Array<{
        cell: string
        model: string
        deck: number
        findings: Array<{
          instanceId: string
          wouldClose: boolean
          ruleKey: string
          revisedWhen: readonly unknown[]
          witness: Record<string, unknown>
          witnessPoint: { pointRound: number | null; pointTurn: number | null; stateDice: number | null }
        }>
      }>
    }
    const freeze = JSON.parse(readFileSync(join(root, "FREEZE.json"), "utf-8")) as FrozenManifest
    const gameData = getData(report.gameVersion as "v4.0.0")
    for (const cell of report.cells) {
      const runDir = join(root, "evidence-r0", cell.cell)
      // t11：attempt-3 的输入全部来自不可变归档；base r0 读 shared-r0 并与 FREEZE 对账
      const archivedDir = join(root, "attempt-3-result", "treatment-r1", "portfolios", cell.model, "v4.0", String(cell.deck))
      const r0Dir = join(root, "shared-r0", "portfolios", cell.model, "v4.0", String(cell.deck))
      const transcriptPath = join(archivedDir, "reflect.transcript.jsonl")
      const transcriptSha = createHash("sha256").update(readFileSync(transcriptPath)).digest("hex")
      const r0GeneralPath = join(r0Dir, "plans", "general.r0.json")
      const r0SinglePath = join(r0Dir, "plans", "single.7.r0.json")
      // base r0 必须与 FREEZE 逐字节相同（不拿活树当基线；attempt-4 之后活树已不是 attempt-3 的场景）
      expect(createHash("sha256").update(readFileSync(r0GeneralPath)).digest("hex"), `${cell.cell}: shared-r0 general.r0.json == FREEZE`)
        .toBe(frozenSha(freeze, cell.cell, "shared-r0", "plans/general.r0.json"))
      expect(createHash("sha256").update(readFileSync(r0SinglePath)).digest("hex"), `${cell.cell}: shared-r0 single.r0.json == FREEZE`)
        .toBe(frozenSha(freeze, cell.cell, "shared-r0", `plans/single.7.r0.json`))
      expect(existsSync(join(root, "attempt-3-result", "ARCHIVE-MANIFEST.json")), `${cell.cell}: attempt-3-result manifest`).toBe(true)
      // 第 9 轮 final 那一刻的树 = 该 final 之前最后一次 patch 落盘后的树
      let target: PatchPlanTarget = {
        general: JSON.parse(readFileSync(r0GeneralPath, "utf-8")) as GamePlanV1,
        singles: [{
          label: "7",
          plan: JSON.parse(readFileSync(r0SinglePath, "utf-8")) as GamePlanV1,
        }],
      }
      const records = readFileSync(transcriptPath, "utf-8")
        .trim().split("\n")
        .map((line, index) => parseTranscriptLine(line, { file: transcriptPath, line: index + 1, sha: transcriptSha }))
      for (const [index, record] of records.entries()) {
        if (index + 1 >= 9) break
        const raw = (record.raw ?? "").trim()
        if (!/"action"\s*:\s*"patch"/.test(raw)) continue
        // t11：命中 patch 选择器的 raw 必须能解析；失败 ⇒ 显式诊断，不跳过
        const applied = applyPlanPatch(target, parsePatchRaw(raw, { file: transcriptPath, line: index + 1, sha: transcriptSha }) as never)
        expect(applied.ok, `${cell.cell}: turn ${index + 1} patch`).toBe(true)
        if (!applied.ok) continue
        target = applied.portfolio
      }
      const sections = await buildDecisionValueReflectSections({ runDirs: [runDir], side: 0, routes: false, arm: null, cell: null })
      const corpora = await Promise.all([0, 1].map((side) =>
        loadReplayCorpus(runDir, side as 0 | 1, { evidence: "engine-only" })))
      const run = basename(runDir)
      const witnessPointOf = witnessPointLookupOf(corpora.map((corpus) => ({ run, corpus })), gameData)
      const tree = currentTreeOf({
        general: target.general as PlanLike,
        singles: target.singles.map((single) => ({ label: single.label, plan: single.plan as PlanLike })),
      })
      const feedback = adoptionFeedbackOf({ instances: sections.instances, currentTree: tree, witnessPointOf })
      const expected = cell.findings.filter((finding) => finding.wouldClose)
      expect(expected.length, `${cell.cell}: t1 wouldClose`).toBeGreaterThan(0)
      expect(feedback.blocking, `${cell.cell}: 第 9 轮 final 不应再有阻断`).toEqual([])
      // 条件关闭集合 = t1 的 wouldClose 集合（`resolved` 里另含 rule-removed / action-not-produced 的既有闭包）
      const closedByCondition = feedback.resolved.filter((resolved) => resolved.reason === "condition-excludes-witness")
      expect(closedByCondition.map((resolved) => resolved.instanceId).sort(), `${cell.cell}: condition closed set`)
        .toEqual(expected.map((finding) => finding.instanceId).sort())
      for (const finding of expected) {
        const resolved = closedByCondition.find((item) => item.instanceId === finding.instanceId)!
        expect(resolved.reason, finding.instanceId).toBe("condition-excludes-witness")
        const proof = resolved.witnessProof!
        expect(proof, finding.instanceId).toBeDefined()
        expect(proof.ruleKey, finding.instanceId).toBe(finding.ruleKey)
        expect(proof.run, finding.instanceId).toBe(cell.cell)
        expect(proof.decisionPoint.round, finding.instanceId).toBe(finding.witnessPoint.pointRound)
        expect(proof.decisionPoint.turn, finding.instanceId).toBe(finding.witnessPoint.pointTurn)
        expect(proof.alignment.witnessDiceBefore, finding.instanceId).toBe(finding.witness["diceBefore"])
        expect(proof.alignment.stateDice, finding.instanceId).toBe(finding.witnessPoint.stateDice)
        expect(proof.alignment.diceAligned, finding.instanceId).toBe(true)
        expect(proof.revisedWhen, finding.instanceId).toEqual(finding.revisedWhen)
        expect(proof.evaluation.result, finding.instanceId).toBe(false)
        expect(proof.evaluation.unknownFields, finding.instanceId).toEqual([])
      }
    }
  }, 240_000)
})
