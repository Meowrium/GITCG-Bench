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
  buildChanceReferenceStateValues,
  buildReferenceStateValues,
  toValueTable,
  type StateMeta,
} from "./state-values.js"
import type { ChanceAgreementPointResult } from "./chance-agreement.js"
import type { AgreementPointResult } from "./agreement.js"

function meta(stateId: string, overrides: Partial<StateMeta> = {}): StateMeta {
  return {
    stateId,
    lineageId: "lin-a",
    planId: "plan-a",
    gameId: "game-a1",
    split: "validation",
    samplingWeight: 1,
    ...overrides,
  }
}

function point(
  stateId: string,
  searchSeed: number,
  agreement: 0 | 1 | null,
  overrides: Partial<AgreementPointResult> = {},
): AgreementPointResult {
  return {
    stateId,
    referenceKey: "greedy-public-value|impl|cfg",
    referenceFamily: "greedy-public-value",
    implementationName: "impl",
    configHash: "cfg",
    searchSeed,
    mode: "exact-match",
    status: agreement === null ? "excluded" : "scored",
    agreement,
    tieSet: ["k1"],
    tieSetSize: 1,
    tieSetSource: "scores",
    multiwayTie: false,
    referenceActionKey: "k1",
    llmActionKey: "k1",
    exclusionReasons: agreement === null ? ["empty-tie-set"] : [],
    ...overrides,
  }
}

describe("buildReferenceStateValues", () => {
  it("同状态多种子取均值，并保留方差与翻转率", () => {
    const result = buildReferenceStateValues({
      results: [point("s1", 1, 1), point("s1", 2, 1), point("s1", 3, 0)],
      states: [meta("s1")],
    })
    expect(result.values).toHaveLength(1)
    const value = result.values[0]!
    expect(value.value).toBeCloseTo(2 / 3, 10)
    expect(value.seedCount).toBe(3)
    expect(value.flipRate).toBeCloseTo(1 / 3, 10)
    expect(value.excludedSeedCount).toBe(0)
  })

  it("全部种子被排除 ⇒ 无值，只留诊断，不补 0", () => {
    const result = buildReferenceStateValues({
      results: [point("s1", 1, null), point("s1", 2, null)],
      states: [meta("s1")],
    })
    expect(result.values).toEqual([])
    expect(result.diagnostics).toHaveLength(1)
    expect(result.diagnostics[0]!.reasons).toContain("empty-tie-set")
  })

  it("部分种子被排除 ⇒ 值来自剩余种子，并把排除原因带进诊断", () => {
    const result = buildReferenceStateValues({
      results: [
        point("s1", 1, 1),
        point("s1", 2, null, { exclusionReasons: ["partial-evaluation"] }),
      ],
      states: [meta("s1")],
    })
    expect(result.values[0]!.value).toBe(1)
    expect(result.values[0]!.excludedSeedCount).toBe(1)
    expect(result.diagnostics[0]!.reasons).toContain("partial:partial-evaluation")
  })

  it("多项并列率按已评分种子计", () => {
    const result = buildReferenceStateValues({
      results: [point("s1", 1, 0, { multiwayTie: true }), point("s1", 2, 0)],
      states: [meta("s1")],
    })
    expect(result.values[0]!.multiwayTieRate).toBe(0.5)
  })

  it("缺少状态元数据的点被跳过（不产生值、不静默计数）", () => {
    const result = buildReferenceStateValues({
      results: [point("s1", 1, 1), point("unknown", 1, 1)],
      states: [meta("s1")],
    })
    expect(result.values).toHaveLength(1)
    expect(result.values[0]!.stateId).toBe("s1")
  })

  it("重复 stateId 的元数据直接报错", () => {
    expect(() => buildReferenceStateValues({ results: [], states: [meta("s1"), meta("s1")] })).toThrow(
      /duplicate stateId/,
    )
  })
})

describe("toValueTable", () => {
  function valuesOf(referenceKey: string, entries: [string, number][]): AgreementPointResult[] {
    return entries.map(([stateId, value]) => point(stateId, 1, value as 0 | 1, { referenceKey }))
  }

  it("只保留全部参照都有值的共同状态，被丢弃的单独记账", () => {
    const results = [
      ...valuesOf("ref-a", [
        ["s1", 1],
        ["s2", 1],
      ]),
      ...valuesOf("ref-b", [["s1", 0]]),
    ]
    const states = [
      meta("s1"),
      meta("s2", { stateId: "s2" }),
    ]
    const built = buildReferenceStateValues({ results, states })
    const table = toValueTable(built.values)
    expect(table.rows.map((row) => row.stateId)).toEqual(["s1"])
    expect(table.droppedStateIds).toEqual(["s2"])
    expect(table.values["ref-a"]).toEqual([1])
    expect(table.values["ref-b"]).toEqual([0])
  })

  it("同一 stateId 的层级元数据不一致 ⇒ 报错", () => {
    const results = [
      ...valuesOf("ref-a", [["s1", 1]]),
      ...valuesOf("ref-b", [["s1", 1]]),
    ]
    const built = buildReferenceStateValues({
      results,
      states: [meta("s1")],
    })
    const tampered = built.values.map((value, index) =>
      index === 0 ? value : { ...value, gameId: "game-other" },
    )
    expect(() => toValueTable(tampered)).toThrow(/inconsistent hierarchy metadata/)
  })
})

// ── t27 / F1：概率型参照的状态值（chanceMass 先状态内聚合 seed，再进估计量） ──────

function chancePoint(args: {
  stateId: string
  searchSeed: number
  mass: number | null
  status?: "scored" | "excluded" | "not-applicable"
  exclusionReasons?: string[]
}): ChanceAgreementPointResult {
  const status = args.status ?? (args.mass === null ? "excluded" : "scored")
  return {
    stateId: args.stateId,
    referenceKey: "random|uniform|cfg",
    referenceFamily: "random",
    implementationName: "uniform",
    configHash: "cfg",
    searchSeed: args.searchSeed,
    status,
    mass: args.mass,
    llmActionKey: "k1",
    scoreSupportSize: 4,
    distributionSum: args.mass === null ? null : 1,
    exclusionReasons: args.exclusionReasons ?? [],
    agreement: point(args.stateId, args.searchSeed, null, {
      referenceKey: "random|uniform|cfg",
      referenceFamily: "random",
      exclusionReasons: ["reference-scores-not-binary"],
    }),
  }
}

describe("buildChanceReferenceStateValues", () => {
  it("四动作均匀 ⇒ 状态值 0.25；多种子先状态内均值", () => {
    const built = buildChanceReferenceStateValues({
      results: [chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.25 })],
      states: [meta("s1")],
    })
    expect(built.values).toHaveLength(1)
    const value = built.values[0]!
    expect(value.seedValueKind).toBe("chance-mass")
    expect(value.value).toBeCloseTo(0.25, 12)
    expect(value.seedCount).toBe(1)
  })

  it("非均匀质量 0.3 ⇒ 0.3（不是 1/|A|）", () => {
    const built = buildChanceReferenceStateValues({
      results: [chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.3 })],
      states: [meta("s1")],
    })
    expect(built.values[0]!.value).toBeCloseTo(0.3, 12)
  })

  it("多种子 0.25 与 0.5 ⇒ 均值 0.375，方差进 seedVariance", () => {
    const built = buildChanceReferenceStateValues({
      results: [
        chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.25 }),
        chancePoint({ stateId: "s1", searchSeed: 2, mass: 0.5 }),
      ],
      states: [meta("s1")],
    })
    const value = built.values[0]!
    expect(value.value).toBeCloseTo(0.375, 12)
    expect(value.seedCount).toBe(2)
    expect(value.seedVariance).toBeCloseTo(0.015625, 12)
    // 两个不同 mass 值 ⇒ 众数占比 0.5 ⇒ flipRate 0.5
    expect(value.flipRate).toBeCloseTo(0.5, 12)
    expect(value.multiwayTieRate).toBe(0)
  })

  it("同值多种子 ⇒ flipRate 0（随机性没变）", () => {
    const built = buildChanceReferenceStateValues({
      results: [
        chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.25 }),
        chancePoint({ stateId: "s1", searchSeed: 2, mass: 0.25 }),
      ],
      states: [meta("s1")],
    })
    expect(built.values[0]!.flipRate).toBe(0)
  })

  it("全部种子被排除 ⇒ 无值、只留诊断，不补 0", () => {
    const built = buildChanceReferenceStateValues({
      results: [
        chancePoint({
          stateId: "s1",
          searchSeed: 1,
          mass: null,
          exclusionReasons: ["distribution-not-normalized"],
        }),
      ],
      states: [meta("s1")],
    })
    expect(built.values).toHaveLength(0)
    expect(built.diagnostics[0]!.reasons).toEqual(["distribution-not-normalized"])
  })

  it("部分种子被排除 ⇒ 值来自剩余种子，排除原因带 partial: 前缀", () => {
    const built = buildChanceReferenceStateValues({
      results: [
        chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.25 }),
        chancePoint({
          stateId: "s1",
          searchSeed: 2,
          mass: null,
          exclusionReasons: ["distribution-not-normalized"],
        }),
      ],
      states: [meta("s1")],
    })
    expect(built.values[0]!.value).toBeCloseTo(0.25, 12)
    expect(built.diagnostics[0]!.reasons).toEqual(["partial:distribution-not-normalized"])
  })

  it("与 agreement 值可拼成同一张共同状态值表", () => {
    const agreementBuilt = buildReferenceStateValues({
      results: [point("s1", 1, 1), point("s1", 2, 0)],
      states: [meta("s1")],
    })
    const chanceBuilt = buildChanceReferenceStateValues({
      results: [chancePoint({ stateId: "s1", searchSeed: 1, mass: 0.25 })],
      states: [meta("s1")],
    })
    const table = toValueTable([...agreementBuilt.values, ...chanceBuilt.values])
    expect(table.referenceKeys).toEqual(["greedy-public-value|impl|cfg", "random|uniform|cfg"])
    expect(table.values["greedy-public-value|impl|cfg"]).toEqual([0.5])
    expect(table.values["random|uniform|cfg"]).toEqual([0.25])
    expect(table.rows).toHaveLength(1)
  })
})
