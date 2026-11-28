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
import { evaluateTopK, scoreRank, summarizeTopK, topKActionKeys } from "./top-k.js"
import type { MetricsPointInput } from "./types.js"

function point(overrides: {
  llmActionKey: string
  scores: Record<string, number>
  evaluatedActionKeys?: string[]
  truncated?: boolean
}): MetricsPointInput {
  const evaluated = overrides.evaluatedActionKeys ?? Object.keys(overrides.scores)
  return {
    state: {
      stateId: "s1",
      lineageId: "lin-a",
      planId: "plan-a",
      gameId: "game-a1",
      split: "validation",
      samplingWeight: 1,
      llmActionKey: overrides.llmActionKey,
      alignmentQuality: "exact",
      decisionSource: "rule-native",
      runtimeGate: "none",
      selectedForPrimary: true,
    },
    prediction: {
      stateId: "s1",
      referenceFamily: "greedy-public-value",
      implementationName: "impl",
      configHash: "cfg",
      searchSeed: 1,
      legalActionKeys: Object.keys(overrides.scores),
      eligibleActionKeys: evaluated,
      evaluatedActionKeys: evaluated,
      scores: overrides.scores,
      truncated: overrides.truncated ?? false,
    },
  }
}

describe("scoreRank 与 topKActionKeys", () => {
  it("并列不按数组顺序切割：Top-1 在并列时会整体保留", () => {
    const scored = [
      { actionKey: "a", score: 1 },
      { actionKey: "b", score: 1 },
      { actionKey: "c", score: 0.5 },
    ]
    expect(topKActionKeys(scored, 1)).toEqual(["a", "b"])
  })

  it("k 非法时报错，不静默当 1", () => {
    expect(() => topKActionKeys([], 0)).toThrow(/positive integer/)
    expect(() => topKActionKeys([], 1.5)).toThrow(/positive integer/)
  })

  it("分数秩按严格更高的动作数计", () => {
    const scored = [
      { actionKey: "a", score: 1 },
      { actionKey: "b", score: 0.5 },
      { actionKey: "c", score: 0.5 },
    ]
    expect(scoreRank(scored, "a")).toBe(1)
    expect(scoreRank(scored, "b")).toBe(2)
    expect(scoreRank(scored, "c")).toBe(2)
    expect(scoreRank(scored, "missing")).toBeNull()
  })
})

describe("evaluateTopK", () => {
  it("被测动作在 Top-2 ⇒ inTopK 为 true 且秩正确", () => {
    const result = evaluateTopK(point({ llmActionKey: "b", scores: { a: 1, b: 0.8, c: 0.2 } }), {
      k: 2,
    })
    expect(result.status).toBe("scored")
    expect(result.rank).toBe(2)
    expect(result.inTopK).toBe(true)
    expect(result.topKActionKeys).toEqual(["a", "b"])
  })

  it("被测动作未被参照求值 ⇒ 不给 false，标 llmActionNotEvaluated", () => {
    const result = evaluateTopK(
      point({
        llmActionKey: "d",
        scores: { a: 1, b: 0.8 },
        evaluatedActionKeys: ["a", "b"],
      }),
      { k: 2 },
    )
    expect(result.status).toBe("excluded")
    expect(result.inTopK).toBeNull()
    expect(result.llmActionNotEvaluated).toBe(true)
    expect(result.exclusionReasons).toContain("llm-action-not-evaluated")
  })

  it("截断预测 ⇒ 排除，不把部分分数当 Top-k", () => {
    const result = evaluateTopK(
      point({ llmActionKey: "a", scores: { a: 1, b: 0.8 }, truncated: true }),
      { k: 2 },
    )
    expect(result.status).toBe("excluded")
    expect(result.exclusionReasons).toContain("time-budget-exceeded")
  })

  it("汇总时分母只含已评分点", () => {
    const results = [
      evaluateTopK(point({ llmActionKey: "a", scores: { a: 1, b: 0.2 } }), { k: 1 }),
      evaluateTopK(point({ llmActionKey: "b", scores: { a: 1, b: 0.2 } }), { k: 1 }),
      evaluateTopK(point({ llmActionKey: "z", scores: { a: 1 }, evaluatedActionKeys: ["a"] }), {
        k: 1,
      }),
    ]
    const summary = summarizeTopK(results)
    expect(summary.scoredPoints).toBe(2)
    expect(summary.inTopKRate).toBe(0.5)
    expect(summary.exclusionCounts["llm-action-not-evaluated"]).toBe(1)
  })
})
