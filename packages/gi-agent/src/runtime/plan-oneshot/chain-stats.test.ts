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
 * P1-5（2026-09-20）chain-stats 的 **disabled 细分读数**口径测试（纯函数，零 IO）：
 * - `disabled` 是 availability 的**嵌套子读数**（凡落 disabled 的键同时计进 availability），
 *   并列读取（trace 条目 / summary 映射 / 回落三级）但**不进 constraint 减除式**；
 * - 旧产物（条目无 thenMissDisabled / summary 无 perRuleThenMissDisabled）⇒ 按 0，
 *   行渲染与表格逐字节退化为旧形态（只有 `> 0` 时才出现 `dN` / `(dN)`）；
 * - `fieldSource` / `counting.mismatches` 仍是四字段（disabled 不列进去——避免读表者
 *   误以为它是可减除的独立分类）。
 */

import { describe, expect, it } from "vitest"
import type { ActionSpecV1, DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import {
  aggregateChainTraces,
  buildChainStatsReport,
  collectFlagChains,
  collectPortfolioFlagChains,
  renderChainStatsLine,
  renderChainStatsMarkdown,
  resolveChainCounts,
  type ChainTraceEntry,
} from "./chain-stats.js"

const THEN_SETUP: ActionSpecV1 = { action_case: "useSkill", skill_type: "elemental_skill" }
const THEN_PAYOFF: ActionSpecV1 = { action_case: "useSkill", skill_type: "burst" }

function ruleOf(partial: Partial<DecisionRuleV1> & { priority: number }): DecisionRuleV1 {
  return { then: THEN_SETUP, reason: `r${partial.priority}`, ...partial }
}

/** writer global:10（setsTurn combo）+ 读者 global:20（plan.turnFlag.combo == true） */
function fixturePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "chain-disabled-fixture",
    parentPlanId: null,
    createdAt: "2026-09-20T00:00:00.000Z",
    author: "test",
    context: { deckCode: "fixture-deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      ruleOf({ priority: 10, setsTurn: ["combo"] }),
      ruleOf({ priority: 20, when: [{ field: "plan.turnFlag.combo", op: "==", value: true }], then: THEN_PAYOFF }),
    ],
    fallback: { policy: "declare_end" },
  }
}

/**
 * 单条 trace 计数视图：hits 打 writer（global:10）；thenMiss 3 处 / availability 1 处
 * （其中 disabled 1 处 = 被控档）⇒ 既有减除式 constraint = 3 − 1 − 0 = 2，与 disabled 无关。
 */
function entriesOf(opts: { disabled: boolean }): ChainTraceEntry[] {
  return [
    { matchedRuleKey: "global:10", thenMiss: [], thenMissAvailability: [], thenMissPreviewFiltered: [], flagsSet: [] },
    {
      matchedRuleKey: null,
      thenMiss: ["global:10", "global:10", "global:10"],
      thenMissAvailability: ["global:10"],
      thenMissPreviewFiltered: [],
      ...(opts.disabled ? { thenMissDisabled: ["global:10"] } : {}),
      flagsSet: [],
    },
  ]
}

function reportOf(opts: { disabled: boolean }) {
  return buildChainStatsReport({
    runDir: "fixture-run",
    side: 0,
    plan: fixturePlan(),
    traces: [entriesOf(opts)],
  })
}

describe("chain-stats × P1-5 disabled 子读数", () => {
  it("aggregateChainTraces：thenMissDisabled 并列计数；缺键的旧条目按 0（不推断）", () => {
    const agg = aggregateChainTraces([
      [
        { matchedRuleKey: null, thenMiss: ["global:1"], thenMissAvailability: ["global:1"], thenMissPreviewFiltered: [], thenMissDisabled: ["global:1"], flagsSet: [] },
        { matchedRuleKey: null, thenMiss: ["global:1"], thenMissAvailability: ["global:1"], thenMissPreviewFiltered: [], flagsSet: [] },
      ],
    ])
    expect(agg.perRule.get("global:1")).toMatchObject({ thenMiss: 2, availability: 2, previewFiltered: 0, disabled: 1 })

    // 全旧形态（无 thenMissDisabled 字段）：disabled 恒 0，其余读数不变
    const legacy = aggregateChainTraces([
      [{ matchedRuleKey: null, thenMiss: ["global:2"], thenMissAvailability: ["global:2"], thenMissPreviewFiltered: [], flagsSet: [] }],
    ])
    expect(legacy.perRule.get("global:2")).toMatchObject({ thenMiss: 1, availability: 1, disabled: 0 })
  })

  it("resolveChainCounts：summary 映射优先、缺映射回落逐局 trace；disabled 不进 fieldSource/mismatches", () => {
    const agg = aggregateChainTraces([
      [{ matchedRuleKey: null, thenMiss: ["global:1"], thenMissAvailability: ["global:1"], thenMissPreviewFiltered: [], thenMissDisabled: ["global:1"], flagsSet: [] }],
    ])

    // summary 带 disabled 映射（新产物）：以 summary 为准
    const withSummary = resolveChainCounts(agg, {
      perRuleThenMiss: { "global:1": 3 },
      perRuleThenMissAvailability: { "global:1": 2 },
      perRuleThenMissPreviewFiltered: {},
      perRuleThenMissDisabled: { "global:1": 1 },
    })
    expect(withSummary.perRule.get("global:1")).toMatchObject({ thenMiss: 3, availability: 2, disabled: 1 })
    // disabled 不是并列的第四个 cross-check 字段（嵌套子集，避免"再减一次"误读）
    expect(Object.keys(withSummary.fieldSource).sort()).toEqual(["availability", "hits", "previewFiltered", "thenMiss"])
    expect(withSummary.mismatches.some((m) => String(m.field) === "disabled")).toBe(false)

    // summary 缺该映射（旧产物）：回落逐局 trace 的 disabled 计数（availability 同样回落）
    const legacySummary = resolveChainCounts(agg, { perRuleThenMiss: { "global:1": 1 } })
    expect(legacySummary.perRule.get("global:1")).toMatchObject({ thenMiss: 1, availability: 1, disabled: 1 })

    // summary 与 trace 全缺：0（= 未细分，全部归 availability）
    const none = resolveChainCounts(
      aggregateChainTraces([[{ matchedRuleKey: null, thenMiss: ["global:1"], thenMissAvailability: ["global:1"], thenMissPreviewFiltered: [], flagsSet: [] }]]),
      null,
    )
    expect(none.perRule.get("global:1")!.disabled).toBe(0)
  })

  it("constraint 不变量：disabled 有无不改 writer.constraint（逐字节同值），且不进减除式", () => {
    const withDisabled = reportOf({ disabled: true })
    const withoutDisabled = reportOf({ disabled: false })
    const writerA = withDisabled.chains[0]!.writers[0]!
    const writerB = withoutDisabled.chains[0]!.writers[0]!

    expect(writerA.ruleRef).toBe("global:10")
    expect(writerA).toMatchObject({ hits: 1, thenMiss: 3, avail: 1, previewFiltered: 0, disabled: 1, constraint: 2 })
    expect(writerB).toMatchObject({ hits: 1, thenMiss: 3, avail: 1, previewFiltered: 0, disabled: 0, constraint: 2 })
    // 唯一差异是 disabled 细分读数本身
    expect(writerB.constraint).toBe(writerA.constraint)
  })

  it("行/表渲染：disabled > 0 时括注 `,dN` / `(dN)`；= 0 时逐字节退化为旧形态", () => {
    const withDisabled = renderChainStatsLine(reportOf({ disabled: true }).chains[0]!)
    const withoutDisabled = renderChainStatsLine(reportOf({ disabled: false }).chains[0]!)
    expect(withDisabled).toContain("global:10 hits1/thenMiss3(av1,d1,constraint2)")
    // 旧形态：没有 dN 字段（与既有单测钉住的字符串一致）
    expect(withoutDisabled).toContain("global:10 hits1/thenMiss3(av1,constraint2)")
    expect(withoutDisabled).not.toContain(",d")
    expect(withDisabled).toContain("— conversion 0.00")

    const mdWith = renderChainStatsMarkdown(reportOf({ disabled: true }))
    const mdWithout = renderChainStatsMarkdown(reportOf({ disabled: false }))
    expect(mdWith).toContain("| writer | global:10 | 10 | 1 | 3 | 1(d1) | 0 | 2 |")
    expect(mdWithout).toContain("| writer | global:10 | 10 | 1 | 3 | 1 | 0 | 2 |")
    // 旧形态：表内不出现内嵌 disabled 子读、行内不出现 `,dN`
    expect(mdWithout).not.toContain("1(d1)")
    expect(mdWithout).not.toContain(",d1")
    // 护栏里明示"只作细分展示、不得再减"
    expect(mdWith).toContain("不得再减 disabled")
  })

  it("disabled 落键时同键必在 availability 内（嵌套口径）——报告行不会出现 avail 0 / disabled > 0", () => {
    const report = reportOf({ disabled: true })
    for (const chain of report.chains) {
      for (const w of chain.writers) expect(w.disabled).toBeLessThanOrEqual(w.avail)
    }
  })
})

describe("chain-stats × V2 意图、reflexRules、thenFallbacks 与纯条件读站点", () => {
  it("扫描 V2 intents 规则、reflexRules、thenFallbacks 写入以及 entry_when/next 条件读", () => {
    const v2Plan = {
      ...fixturePlan(),
      version: "GamePlanV2" as const,
      rules: [
        ruleOf({
          priority: 1,
          sets: ["primaryFlag"],
          thenFallbacks: [{ then: THEN_PAYOFF, sets: ["fbFlag"], setsTurn: ["fbTurnFlag"] }],
        }),
      ],
      reflexRules: [
        ruleOf({
          priority: 2,
          when: [{ field: "plan.flag.fbFlag", op: "==" as const, value: true }],
          sets: ["rfFlag"],
        }),
      ],
      intents: [
        {
          id: "open",
          entry_priority: 100,
          entry_when: [{ field: "plan.flag.rfFlag", op: "==" as const, value: false }],
          next: [{ to: "open", priority: 1, condition: [{ field: "plan.turnFlag.fbTurnFlag", op: "==" as const, value: true }] }],
          rules: [
            ruleOf({
              priority: 10,
              when: [{ field: "plan.flag.primaryFlag", op: "==" as const, value: true }],
              sets: ["intentOnlyWrite"],
            }),
          ],
        },
      ],
    }
    const model = collectFlagChains(v2Plan)
    const byFlag = new Map(model.chains.map((c) => [c.flag, c]))
    expect(byFlag.get("game:primaryFlag")?.readers.map((r) => r.ruleRef)).toEqual(["intent:open:global:10"])
    expect(byFlag.get("game:fbFlag")?.readers.map((r) => r.ruleRef)).toEqual(["reflex:2"])
    expect(byFlag.get("game:rfFlag")?.conditionReaders?.map((r) => r.path)).toEqual(["intents[0].entry_when[0].field"])
    expect(byFlag.get("turn:fbTurnFlag")?.conditionReaders?.map((r) => r.path)).toEqual(["intents[0].next[0].condition[0].field"])
    // 只有 intentOnlyWrite 无任何规则或条件读者
    expect(model.deadEndFlags).toEqual(["game:intentOnlyWrite"])
    expect(model.orphanReadFlags).toEqual([])
  })

  it("portfolio 跨层：general 写、single 意图 entry_when 读 → crossLayer=true 且 orphanReadFlags=[]", () => {
    const general = {
      ...fixturePlan(),
      version: "GamePlanV2" as const,
      rules: [ruleOf({ priority: 1, sets: ["locked"] })],
    }
    const single = {
      ...fixturePlan(),
      version: "GamePlanV2" as const,
      rules: [],
      intents: [
        {
          id: "guard",
          entry_priority: 10,
          entry_when: [{ field: "plan.flag.locked", op: "==" as const, value: false }],
          rules: [],
        },
      ],
    }
    const model = collectPortfolioFlagChains([
      { layer: "general", plan: general },
      { layer: "single:train-geo", plan: single },
    ])
    const locked = model.chains.find((c) => c.flag === "game:locked")!
    expect(locked.crossLayer).toBe(true)
    expect(locked.layers).toEqual(["general", "single:train-geo"])
    expect(locked.conditionReaders).toEqual([
      { path: "intents[0].entry_when[0].field", flag: "game:locked", scope: "game", layer: "single:train-geo" },
    ])
    expect(model.deadEndFlags).toEqual([])
    expect(model.orphanReadFlags).toEqual([])
  })
})
