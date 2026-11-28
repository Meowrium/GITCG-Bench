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
 * 受控恢复的正式门同款校验（formalPortfolioGateIssues）窄测试：
 * 未知 card_tag 必须在“最终校验通过”之前被拒，并回传精确字段路径；
 * 合法计划必须零 issue（不误伤）；错误文本来自 loadPortfolioWithValidation（与 tournament 同源）。
 */
import { describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DeckConfig } from "@gi-tcg/core"
import { formalPortfolioGateIssues } from "./formal-portfolio-gate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

const DECK0 = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const DECK1 = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig

function makePlan(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "formalgate01",
    parentPlanId: null,
    createdAt: "2026-11-06T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "unknown_deck" }, gameVersion: "v4.0.0" },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["测试威胁"],
    },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
    },
    phases: [],
    rules: [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
    ],
    fallback: { policy: "conservative" },
    ...overrides,
  }
}

function singlePlan(): GamePlanV1 {
  return makePlan({
    planId: "formalgate02",
    context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 }, gameVersion: "v4.0.0" },
  })
}

describe("formalPortfolioGateIssues（受控恢复：与 tournament 正式门同款）", () => {
  it("合法 portfolio：零 issue（不误伤）", async () => {
    const issues = await formalPortfolioGateIssues({
      general: makePlan(),
      singles: [{ label: "0", opponentDeckCode: DECK1, plan: singlePlan() }],
    })
    expect(issues).toEqual([])
  }, 60_000)

  it("general 的未知 card_tag：被正式门拒绝，回传精确字段路径（rules[0].then.card_tag）", async () => {
    const bad: GamePlanV1 = makePlan({
      rules: [
        {
          priority: 90,
          when: [{ field: "dice.total", op: "<=", value: 2 }],
          then: { action_case: "playCard", card_tag: "场地" },
          reason: "非法 tag",
        },
      ],
    })
    const issues = await formalPortfolioGateIssues({ general: bad, singles: [] })
    const text = issues.join("\n")
    expect(text).toContain("card_tag")
    expect(text).toContain("场地")
    expect(text).toMatch(/rules\[0\]\.then\.card_tag/)
  }, 60_000)

  it("single 层的未知 card_tag：同样被拒绝并带层前缀", async () => {
    const badSingle = singlePlan()
    badSingle.rules = [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "playCard", card_tag: "伙伴" },
        reason: "非法 tag",
      },
    ]
    const issues = await formalPortfolioGateIssues({
      general: makePlan(),
      singles: [{ label: "0", opponentDeckCode: DECK1, plan: badSingle }],
    })
    const text = issues.join("\n")
    expect(text).toContain("card_tag")
    expect(text).toContain("伙伴")
    expect(text).toContain("single")
  }, 60_000)
})
