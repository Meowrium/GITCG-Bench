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
import {
  PRIMARY_QUEUE,
  decisionSourceQueue,
  evaluateAgreementPoint,
  evaluateAgreementPoints,
  summarizeAgreement,
} from "./agreement.js"
import type { MetricsPointInput, ReferenceOutputInput } from "./types.js"
import { predictionFixturePoints, predictionFixtures } from "../fixtures/predictions.js"

function fixturePoint(stateId: string, referenceFamily: string): MetricsPointInput {
  const point = predictionFixturePoints().find(
    (entry) => entry.state.stateId === stateId && entry.prediction.referenceFamily === referenceFamily,
  )
  if (!point) throw new Error(`fixture not found: ${stateId} / ${referenceFamily}`)
  return point
}

function withPrediction(
  point: MetricsPointInput,
  overrides: Partial<ReferenceOutputInput>,
): MetricsPointInput {
  return { state: point.state, prediction: { ...point.prediction, ...overrides } }
}

describe("exact-match 与 tie-aware-match", () => {
  it("唯一并列且命中 ⇒ exact 记 1", () => {
    const result = evaluateAgreementPoint(fixturePoint("s-basic", "greedy-public-value"), {
      mode: "exact-match",
    })
    expect(result.status).toBe("scored")
    expect(result.agreement).toBe(1)
    expect(result.tieSet).toEqual(["k2"])
  })

  it("多项并列 ⇒ exact 记 0 并计入并列率", () => {
    const point = fixturePoint("s-tie", "greedy-public-value")
    const exact = evaluateAgreementPoint(point, { mode: "exact-match" })
    expect(exact.agreement).toBe(0)
    expect(exact.multiwayTie).toBe(true)
    expect(exact.tieSet).toEqual(["k1", "k2"])
    const tieAware = evaluateAgreementPoint(point, { mode: "tie-aware-match" })
    expect(tieAware.agreement).toBe(1)
  })

  it("随机参照给出全并列：exact 记 0，tie-aware 记 1", () => {
    const point = fixturePoint("s-basic", "uniform-random")
    expect(evaluateAgreementPoint(point, { mode: "exact-match" }).agreement).toBe(0)
    expect(evaluateAgreementPoint(point, { mode: "tie-aware-match" }).agreement).toBe(1)
  })

  it("被测动作被参照剪掉（不在 eligible）⇒ 记 0，不是排除", () => {
    const result = evaluateAgreementPoint(fixturePoint("s-pruned", "controlled-beam-public-value"), {
      mode: "exact-match",
    })
    expect(result.status).toBe("scored")
    expect(result.agreement).toBe(0)
    expect(result.exclusionReasons).toEqual([])
  })
})

describe("缺失与无效读数不得补值", () => {
  it("覆盖不足（2/3）⇒ 排除 partial-evaluation", () => {
    const result = evaluateAgreementPoint(fixturePoint("s-partial", "controlled-beam-public-value"), {
      mode: "exact-match",
    })
    expect(result.status).toBe("excluded")
    expect(result.agreement).toBeNull()
    expect(result.exclusionReasons).toContain("partial-evaluation")
  })

  it("墙钟截断 ⇒ 排除 time-budget-exceeded", () => {
    const result = evaluateAgreementPoint(
      fixturePoint("s-truncated", "current-ismcts-short-rollout-puct-fixed-identity"),
      { mode: "exact-match" },
    )
    expect(result.status).toBe("excluded")
    expect(result.exclusionReasons).toContain("time-budget-exceeded")
  })

  it("转移错误 ⇒ 排除 transition-failed", () => {
    const point = withPrediction(fixturePoint("s-basic", "greedy-public-value"), {
      transitionErrors: ["transition-failed:useSkill"],
    })
    const result = evaluateAgreementPoint(point, { mode: "exact-match" })
    expect(result.exclusionReasons).toContain("transition-failed")
  })

  it("非有限分数 ⇒ 排除 invalid-numeric-score", () => {
    const point = withPrediction(fixturePoint("s-basic", "greedy-public-value"), {
      scores: { k1: Number.NaN, k2: 0.9, k3: 0.2 },
    })
    const result = evaluateAgreementPoint(point, { mode: "exact-match" })
    expect(result.exclusionReasons).toContain("invalid-numeric-score")
  })

  it("被测动作缺失 ⇒ 排除 missing-action-identity", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const result = evaluateAgreementPoint(
      { state: { ...point.state, llmActionKey: null }, prediction: point.prediction },
      { mode: "exact-match" },
    )
    expect(result.status).toBe("excluded")
    expect(result.exclusionReasons).toContain("missing-action-identity")
  })
})

describe("队列隔离", () => {
  it("主队列排除 fallback，来源队列按来源单独纳入", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const fallbackPoint = {
      state: { ...point.state, decisionSource: "fallback" as const, selectedForPrimary: false },
      prediction: point.prediction,
    }
    const primary = evaluateAgreementPoint(fallbackPoint, { mode: "exact-match" })
    expect(primary.status).toBe("excluded")
    expect(primary.exclusionReasons).toContain("decision-source-not-allowed")

    const perSource = evaluateAgreementPoint(fallbackPoint, {
      mode: "exact-match",
      queue: decisionSourceQueue("fallback"),
    })
    expect(perSource.status).toBe("scored")
  })

  it("运行时 gate 接管 ⇒ 排除并标 runtime-gate-applied", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const gated = {
      state: { ...point.state, runtimeGate: "search" as const, selectedForPrimary: false },
      prediction: point.prediction,
    }
    const result = evaluateAgreementPoint(gated, { mode: "exact-match" })
    expect(result.exclusionReasons).toContain("runtime-gate-applied")
  })

  it("部分对齐 ⇒ 排除 ambiguous-action-identity", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const partial = {
      state: { ...point.state, alignmentQuality: "partial" as const },
      prediction: point.prediction,
    }
    expect(evaluateAgreementPoint(partial, { mode: "exact-match" }).exclusionReasons).toContain(
      "ambiguous-action-identity",
    )
  })

  it("未选入主结果 ⇒ 排除", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const notSelected = {
      state: { ...point.state, selectedForPrimary: false },
      prediction: point.prediction,
    }
    expect(evaluateAgreementPoint(notSelected, { mode: "exact-match" }).exclusionReasons).toContain(
      "not-selected-for-primary",
    )
  })

  it("loader 给出的其它排除原因照抄，不吞掉", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const withReason = {
      state: { ...point.state, exclusionReasons: ["version-mismatch"] },
      prediction: point.prediction,
    }
    expect(evaluateAgreementPoint(withReason, { mode: "exact-match" }).exclusionReasons).toContain(
      "version-mismatch",
    )
  })
})

describe("完整性自检（默认开启）", () => {
  it("tieActionKeys 与重算结果不符 ⇒ 报 tie-action-keys-mismatch", () => {
    const point = withPrediction(fixturePoint("s-basic", "greedy-public-value"), {
      tieActionKeys: ["k1"],
      referenceActionKey: "k1",
    })
    const result = evaluateAgreementPoint(point, { mode: "exact-match" })
    expect(result.exclusionReasons).toContain("tie-action-keys-mismatch")
    expect(result.exclusionReasons).toContain("reference-action-key-mismatch")
  })

  it("关闭自检后可用同一数据评分（记录来源仍为 scores）", () => {
    const point = withPrediction(fixturePoint("s-basic", "greedy-public-value"), {
      tieActionKeys: ["k1"],
      referenceActionKey: "k1",
    })
    const result = evaluateAgreementPoint(point, {
      mode: "exact-match",
      validation: { strictIntegrityChecks: false },
    })
    expect(result.status).toBe("scored")
    expect(result.tieSet).toEqual(["k2"])
    expect(result.tieSetSource).toBe("scores")
  })

  it("合法动作表与 state 行不一致 ⇒ 排除", () => {
    const base = fixturePoint("s-basic", "greedy-public-value")
    const point = {
      state: { ...base.state, legalActionKeys: ["k1", "k2", "k3"] },
      prediction: { ...base.prediction, legalActionKeys: ["k1", "k2"] },
    }
    expect(
      evaluateAgreementPoint(point, { mode: "exact-match" }).exclusionReasons,
    ).toContain("legal-action-table-mismatch")
  })
})

describe("引擎动作顺序不影响主指标", () => {
  it("打乱 legal/eligible/evaluated 顺序与 scores 键插入顺序后结果不变", () => {
    const point = fixturePoint("s-basic", "greedy-public-value")
    const shuffled = withPrediction(point, {
      legalActionKeys: ["k3", "k1", "k2"],
      eligibleActionKeys: ["k2", "k3", "k1"],
      evaluatedActionKeys: ["k3", "k2", "k1"],
      scores: { k3: 0.2, k1: 0.5, k2: 0.9 },
      tieActionKeys: ["k2"],
      referenceActionKey: "k2",
    })
    const original = evaluateAgreementPoint(point, { mode: "exact-match" })
    const permuted = evaluateAgreementPoint(shuffled, { mode: "exact-match" })
    expect(permuted.agreement).toBe(original.agreement)
    expect(permuted.tieSet).toEqual(original.tieSet)
    expect(permuted.referenceActionKey).toBe(original.referenceActionKey)
  })
})

describe("summarizeAgreement", () => {
  it("只统计已评分点，排除原因按次数计数", () => {
    const points = predictionFixturePoints()
    const results = evaluateAgreementPoints(points, { mode: "exact-match" })
    const summary = summarizeAgreement(results, "exact-match")
    expect(summary.scoredPoints + summary.excludedPoints).toBe(results.length)
    expect(summary.stateCount).toBe(predictionFixtures().length)
    expect(summary.exclusionCounts["partial-evaluation"]).toBeGreaterThanOrEqual(1)
    expect(summary.agreement).not.toBeNull()
  })

  it("主队列口径下排除计数与并列率可复算", () => {
    const point = fixturePoint("s-tie", "greedy-public-value")
    const summary = summarizeAgreement(
      evaluateAgreementPoints([point], { mode: "exact-match", queue: PRIMARY_QUEUE }),
      "exact-match",
    )
    expect(summary.scoredPoints).toBe(1)
    expect(summary.agreement).toBe(0)
    expect(summary.multiwayTieRate).toBe(1)
  })
})
