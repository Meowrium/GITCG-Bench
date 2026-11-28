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

import { describe, expect, it } from "vitest"
import { combinedChain, parseInsertBeforeAnchor, type ChainPlanView } from "./rule-chain.js"

const rule = (priority: number, insertBefore?: string) => ({
  priority,
  ...(insertBefore !== undefined ? { insertBefore } : {}),
  then: { action_case: "declareEnd" as const },
  reason: `r${priority}`,
})

const makePlan = (rules: ReturnType<typeof rule>[], phases: ChainPlanView["phases"] = []): ChainPlanView => ({
  rules,
  phases,
})

describe("rule-chain: combinedChain & insertBefore", () => {
  it("parseInsertBeforeAnchor accepts global:<p>, phase:<id>:<p>, and intent:<id>:<p> and rejects others", () => {
    expect(parseInsertBeforeAnchor("global:29")).toEqual({ scope: "global", priority: 29 })
    expect(parseInsertBeforeAnchor("global:29.5")).toEqual({ scope: "global", priority: 29.5 })
    expect(parseInsertBeforeAnchor("phase:mid_game:3")).toEqual({ scope: "phase", phaseId: "mid_game", priority: 3 })
    expect(parseInsertBeforeAnchor("intent:setup_oz:4")).toEqual({ scope: "intent", intentId: "setup_oz", priority: 4 })
    expect(parseInsertBeforeAnchor("general:global:5")).toBeNull()
    expect(parseInsertBeforeAnchor("global:-1")).toBeNull()
    expect(parseInsertBeforeAnchor("global:")).toBeNull()
    expect(parseInsertBeforeAnchor(123)).toBeNull()
  })

  it("without insertBefore, D1=A puts all Single rules before all General rules", () => {
    const general = makePlan([rule(1), rule(10), rule(30)])
    const single = makePlan([rule(500)])
    const chain = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "single:500",
      "general:1",
      "general:10",
      "general:30",
    ])
  })

  it("splices anchored Single rules before target General priority while keeping unanchored rules at top", () => {
    const general = makePlan([rule(1), rule(10), rule(29), rule(40)])
    const single = makePlan([
      rule(1), // unanchored -> top
      rule(2, "global:29"),
      rule(3, "global:29"),
      rule(4, "global:25"), // no exact 25 -> before 29
      rule(5, "global:99"), // > max -> end of general
    ])
    const chain = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(chain.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "single:1",
      "general:1",
      "general:10",
      "single:2",
      "single:3",
      "single:4",
      "general:29",
      "general:40",
      "single:5",
    ])
    // Anchored single rules retain layerIndex 0 (single's context)
    expect(chain.find((x) => x.rule.layer === "single" && x.rule.priority === 2)?.layerIndex).toBe(0)
    expect(chain.find((x) => x.rule.layer === "general" && x.rule.priority === 1)?.layerIndex).toBe(1)
  })

  it("handles phase:<id>:<p> anchoring when General phase is active vs inactive", () => {
    const general = makePlan(
      [rule(10)],
      [{ phaseId: "mid_game", when: [], rules: [rule(1), rule(5)] }],
    )
    const single = makePlan([
      rule(2, "phase:mid_game:5"),
      rule(3, "phase:mid_game:9"), // after last rule of mid_game (before global:10)
    ])
    const active = combinedChain([
      { plan: single, layer: "single", layerLabel: "a", activePhase: null },
      { plan: general, layer: "general", activePhase: "mid_game" },
    ])
    expect(active.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "general:phase:1",
      "single:global:2",
      "general:phase:5",
      "single:global:3",
      "general:global:10",
    ])

    const inactive = combinedChain([
      { plan: single, layer: "single", layerLabel: "a", activePhase: null },
      { plan: general, layer: "general", activePhase: null },
    ])
    expect(inactive.map((x) => `${x.rule.layer}:${x.rule.scope}:${x.rule.priority}`)).toEqual([
      "general:global:10",
    ])
  })

  it("handles intent:<id>:<p> anchoring into General localRules when General intent is active vs inactive", () => {
    const general = makePlan([rule(10)])
    const single = makePlan([
      rule(2, "intent:setup_oz:5"),
      rule(3, "intent:setup_oz:9"),
    ])
    const active = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general", intentId: "setup_oz", localRules: [rule(1), rule(5)] },
    ])
    expect(active.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "single:2",
      "intent:5",
      "single:3",
      "general:10",
    ])

    const otherIntent = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general", intentId: "burst_push", localRules: [rule(1)] },
    ])
    expect(otherIntent.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "intent:1",
      "general:10",
    ])

    const noIntent = combinedChain([
      { plan: single, layer: "single", layerLabel: "a" },
      { plan: general, layer: "general" },
    ])
    expect(noIntent.map((x) => `${x.rule.layer}:${x.rule.priority}`)).toEqual([
      "general:10",
    ])
  })
})
