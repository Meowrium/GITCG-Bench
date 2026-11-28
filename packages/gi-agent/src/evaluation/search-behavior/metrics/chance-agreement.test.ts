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
 * chance-agreement 的手算测试（t18 / t4 发现 F2）。
 *
 * 手算口径：规范化到唯一动作上的均匀分布 ⇒ 质量 = 1/|A|。
 * - |A|=4 ⇒ 每动作 0.25；被测动作 k2 ⇒ 0.25。
 * - |A|=3 且分布为 {k1:0.5,k2:0.3,k3:0.2} ⇒ 被测 k2 的质量 = 0.3（不是 1/3）。
 * - 被测动作不在分数覆盖集合里 ⇒ **真实的 0**，并留 `llm-action-not-in-support` 读数原因。
 * - 分布和 ≠ 1 ⇒ 排除（`distribution-not-normalized`），不补归一。
 * - 价值型参照（Greedy/Beam/ISMCTS）⇒ `not-applicable`，绝不算概率质量。
 * - 确定算法的 exact / tie-aware 结果不受本模块影响（同一 fixture 复算比对）。
 */

import { describe, expect, it } from "vitest"
import { PRIMARY_QUEUE, evaluateAgreementPoint } from "./agreement.js"
import {
  CHANCE_DISTRIBUTION_TOLERANCE,
  evaluateChanceAgreementPoint,
  evaluateChanceAgreementPoints,
  summarizeChanceAgreement,
} from "./chance-agreement.js"
import type { MetricsPointInput, ReferenceOutputInput, StateRecordInput } from "./types.js"

function stateOf(overrides: Partial<StateRecordInput> = {}): StateRecordInput {
  return {
    stateId: "s1",
    lineageId: "lin-a",
    planId: "plan-a",
    gameId: "game-a",
    split: "calibration",
    samplingWeight: 1,
    llmActionKey: "k2",
    alignmentQuality: "exact",
    decisionSource: "rule-native",
    runtimeGate: "none",
    selectedForPrimary: true,
    exclusionReasons: [],
    ...overrides,
  }
}

function randomPrediction(overrides: Partial<ReferenceOutputInput> = {}): ReferenceOutputInput {
  return {
    stateId: "s1",
    referenceFamily: "random",
    implementationName: "uniform-random-action-key",
    configHash: "0".repeat(64),
    searchSeed: 7,
    legalActionKeys: ["k1", "k2", "k3", "k4"],
    eligibleActionKeys: ["k1", "k2", "k3", "k4"],
    evaluatedActionKeys: ["k1", "k2", "k3", "k4"],
    scores: { k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 },
    tieActionKeys: ["k1", "k2", "k3", "k4"],
    referenceActionKey: "k1",
    scoreCoverage: 1,
    truncated: false,
    truncatedReason: null,
    scoreKind: "probability",
    ...overrides,
  }
}

function pointOf(
  state: Partial<StateRecordInput>,
  prediction: Partial<ReferenceOutputInput>,
): MetricsPointInput {
  return { state: stateOf(state), prediction: randomPrediction(prediction) }
}

/**
 * 自洽的概率分布夹具：legal = eligible = evaluated = 分数键，并列集合按"取最大值"派生。
 *
 * 这样 `validateReferenceOutput` 的自检（并列/代表/覆盖）全部通过，本测试才能只测
 * chance-agreement 自身的口径，而不是在测 validator。
 */
function distributionPoint(
  entries: Record<string, number>,
  options: { llmActionKey?: string; tie?: string[]; referenceActionKey?: string } = {},
): MetricsPointInput {
  const keys = Object.keys(entries)
  const max = Math.max(...Object.values(entries))
  const tie = options.tie ?? keys.filter((key) => entries[key] === max)
  return {
    state: stateOf({ llmActionKey: options.llmActionKey ?? "k2" }),
    prediction: randomPrediction({
      legalActionKeys: keys,
      eligibleActionKeys: keys,
      evaluatedActionKeys: keys,
      scores: entries,
      tieActionKeys: tie,
      referenceActionKey: options.referenceActionKey ?? tie[0],
      scoreCoverage: 1,
    }),
  }
}

describe("chance-agreement：概率质量口径", () => {
  it("|A|=4 的均匀分布 ⇒ 被测动作质量 = 0.25", () => {
    const result = evaluateChanceAgreementPoint(pointOf({}, {}), {
      mode: "exact-match",
      queue: PRIMARY_QUEUE,
    })
    expect(result.status).toBe("scored")
    expect(result.mass).toBeCloseTo(0.25, 12)
    expect(result.scoreSupportSize).toBe(4)
    expect(result.distributionSum).toBeCloseTo(1, 12)
    expect(result.exclusionReasons).toEqual([])
    // 同一状态下 exact-match 恒 0、tie-aware 恒 1 —— 正是 F2 要替换的两个假值。
    const exact = evaluateAgreementPoint(pointOf({}, {}), { mode: "exact-match", queue: PRIMARY_QUEUE })
    const tieAware = evaluateAgreementPoint(pointOf({}, {}), {
      mode: "tie-aware-match",
      queue: PRIMARY_QUEUE,
    })
    expect(exact.agreement).toBe(0)
    expect(tieAware.agreement).toBe(1)
  })

  it("非均匀分布 ⇒ 取被测动作那一份质量（不是 1/|A|）", () => {
    const result = evaluateChanceAgreementPoint(
      distributionPoint({ k1: 0.5, k2: 0.3, k3: 0.2 }),
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    expect(result.status).toBe("scored")
    expect(result.mass).toBeCloseTo(0.3, 12)
    expect(result.mass).not.toBeCloseTo(1 / 3, 6)
  })

  it("分数覆盖不全（eligible ⊃ scored）⇒ 上游按 partial-evaluation 排除，chance 沿用", () => {
    // probability 参照要求 scoreCoverage = 1；覆盖不全时该点本来就不能进主结果，
    // 所以 chance-agreement 不把它读成"真实的 0"，而是沿用同一排除原因。
    const result = evaluateChanceAgreementPoint(
      pointOf(
        {},
        {
          legalActionKeys: ["k1", "k2", "k3", "k4"],
          eligibleActionKeys: ["k1", "k2", "k3", "k4"],
          evaluatedActionKeys: ["k1", "k2", "k3"],
          scores: { k1: 1 / 3, k2: 1 / 3, k3: 1 / 3 },
          tieActionKeys: ["k1", "k2", "k3"],
          referenceActionKey: "k1",
          scoreCoverage: 0.75,
        },
      ),
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    expect(result.status).toBe("excluded")
    expect(result.mass).toBeNull()
    expect(result.exclusionReasons.length).toBeGreaterThan(0)
    expect(result.exclusionReasons.some((reason) => reason.includes("partial") || reason.includes("coverage"))).toBe(true)
  })

  it("分布未归一到 1 ⇒ 排除，不补归一", () => {
    // 并列/代表自洽（唯一最大 k4），但总和 = 1.25 ⇒ 只可能被归一检查拦下。
    const result = evaluateChanceAgreementPoint(
      distributionPoint({ k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.5 }),
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    expect(result.status).toBe("excluded")
    expect(result.mass).toBeNull()
    expect(result.exclusionReasons).toContain("distribution-not-normalized")
    expect(result.distributionSum).toBeCloseTo(1.25, 12)
  })

  it("缺 llmActionKey / 缺 scores ⇒ 显式排除", () => {
    const missingLlm = evaluateChanceAgreementPoint(pointOf({ llmActionKey: null }, {}), {
      mode: "exact-match",
      queue: PRIMARY_QUEUE,
    })
    expect(missingLlm.status).toBe("excluded")
    expect(missingLlm.exclusionReasons.some((r) => r.includes("llmActionKey") || r.includes("missing"))).toBe(true)
    const missingScores = evaluateChanceAgreementPoint(pointOf({}, { scores: undefined }), {
      mode: "exact-match",
      queue: PRIMARY_QUEUE,
    })
    expect(missingScores.status).toBe("excluded")
    expect(missingScores.exclusionReasons).toContain("missing-scores")
  })

  it("价值型参照（Greedy / Beam / ISMCTS）⇒ not-applicable，绝不算概率质量", () => {
    for (const family of ["greedy-public-value", "controlled-beam-public-value", "ismcts"]) {
      const result = evaluateChanceAgreementPoint(
        pointOf({}, { referenceFamily: family, scoreKind: "value" }),
        { mode: "exact-match", queue: PRIMARY_QUEUE },
      )
      expect(result.status).toBe("not-applicable")
      expect(result.mass).toBeNull()
    }
    // 未声明 scoreKind 时同样按"未知"处理（不猜）。
    const unknownKind = evaluateChanceAgreementPoint(pointOf({}, { scoreKind: undefined }), {
      mode: "exact-match",
      queue: PRIMARY_QUEUE,
    })
    expect(unknownKind.status).toBe("not-applicable")
  })

  it("非主队列状态（fallback / gate 接管 / 部分对齐）⇒ 沿用 agreement 的排除", () => {
    for (const state of [
      { decisionSource: "fallback" as const, selectedForPrimary: false },
      { runtimeGate: "search" as const, selectedForPrimary: false },
      { alignmentQuality: "partial" as const },
    ]) {
      const result = evaluateChanceAgreementPoint(pointOf(state, {}), {
        mode: "exact-match",
        queue: PRIMARY_QUEUE,
      })
      expect(result.status).toBe("excluded")
      expect(result.mass).toBeNull()
      expect(result.exclusionReasons.length).toBeGreaterThan(0)
    }
  })
})

describe("chance-agreement 汇总", () => {
  it("均值 = 已评分点质量均值；|A| 均值单列；无评分点时为 null", () => {
    const results = evaluateChanceAgreementPoints(
      [
        pointOf({ stateId: "s1" }, {}), // |A|=4 均匀 ⇒ 0.25
        { ...distributionPoint({ k1: 0.5, k2: 0.5 }), state: stateOf({ stateId: "s2" }) }, // 0.5
        pointOf({ stateId: "s3", decisionSource: "fallback", selectedForPrimary: false }, {}),
        pointOf({ stateId: "s4" }, { referenceFamily: "greedy-public-value", scoreKind: "value" }),
      ],
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    const summary = summarizeChanceAgreement(results)
    expect(summary.scoredPoints).toBe(2)
    expect(summary.excludedPoints).toBe(1)
    expect(summary.notApplicablePoints).toBe(1)
    expect(summary.meanMass).toBeCloseTo((0.25 + 0.5) / 2, 12)
    expect(summary.meanSupportSize).toBeCloseTo((4 + 2) / 2, 12)

    const empty = summarizeChanceAgreement(
      evaluateChanceAgreementPoints(
        [pointOf({ stateId: "s5" }, { referenceFamily: "ismcts", scoreKind: "value" })],
        { mode: "exact-match", queue: PRIMARY_QUEUE },
      ),
    )
    expect(empty.scoredPoints).toBe(0)
    expect(empty.meanMass).toBeNull()
  })

  it("容差常量本身就是分布自证的那条阈值", () => {
    expect(CHANCE_DISTRIBUTION_TOLERANCE).toBeGreaterThan(0)
    expect(CHANCE_DISTRIBUTION_TOLERANCE).toBeLessThan(1e-3)
    // 容差内的浮点误差不得判成未归一。
    const withinTolerance = evaluateChanceAgreementPoint(
      distributionPoint({ k1: 0.25, k2: 0.25, k3: 0.25, k4: 0.25 + 5e-7 }, { tie: ["k4"], referenceActionKey: "k4" }),
      { mode: "exact-match", queue: PRIMARY_QUEUE },
    )
    expect(withinTolerance.status).toBe("scored")
  })
})
