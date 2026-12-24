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
 * v3-conditional-metrics 测试：**用真实 `joinV3Slices` 输出 + 真实指标定义**
 * （`validatePlanMetric` 可过），不手搓 join 行。
 */

import { describe, expect, it } from "vitest"
import { validatePlanMetric, type PlanMetricV1 } from "../metric-plan.js"
import type { PlanMetricGameRecord } from "../metric-report.js"
import { joinV3Slices, V3_R1_CHECKPOINT, V3_R2_CHECKPOINT } from "./v3-evidence.js"
import {
  bridge,
  computeV3ConditionalMetrics,
  conditionalScoreOf,
  formatV3ConditionalMetricsSection,
  type V3KeyCardObservation,
} from "./v3-conditional-metrics.js"

const CARD = 322012
const LAYER = "general"
const RUN = "/tmp/run-x"
const LABEL = "run-x"

/** R1 指标（number，预注册 `{1, round-end}`） */
function r1Metric(id: string, layer: "general" | "single:x" = "general"): PlanMetricV1 {
  return {
    schema: "plan-metric/1",
    id,
    planVersion: "GamePlanV2",
    layer,
    view: "decision-side",
    checkpoint: V3_R1_CHECKPOINT,
    expression: { kind: "field", field: "hand.count" },
  } as unknown as PlanMetricV1
}

/** R1 布尔指标（`indicator` 包裹 compare ⇒ 布尔语义） */
function r1BooleanMetric(id: string): PlanMetricV1 {
  return {
    schema: "plan-metric/1",
    id,
    planVersion: "GamePlanV2",
    layer: LAYER,
    view: "decision-side",
    checkpoint: V3_R1_CHECKPOINT,
    expression: {
      kind: "indicator",
      condition: { kind: "compare", op: ">=", left: { kind: "field", field: "hand.count" }, right: { kind: "literal", value: 1 } },
    },
  } as unknown as PlanMetricV1
}

/** R2 指标 */
function r2Metric(id: string): PlanMetricV1 {
  return { ...r1Metric(id), checkpoint: V3_R2_CHECKPOINT } as unknown as PlanMetricV1
}

/** delta 指标：`indicator` 差值（不是真率） */
function deltaMetric(id: string): PlanMetricV1 {
  return {
    schema: "plan-metric/1",
    id,
    planVersion: "GamePlanV2",
    layer: LAYER,
    view: "decision-side",
    deltaSlices: [V3_R1_CHECKPOINT, V3_R2_CHECKPOINT],
    expression: {
      kind: "indicator",
      condition: { kind: "compare", op: ">=", left: { kind: "field", field: "hand.count" }, right: { kind: "literal", value: 1 } },
    },
  } as unknown as PlanMetricV1
}

function recordOf(input: {
  metricId: string
  gameDir?: string
  planSide?: 0 | 1
  layer?: "general" | "single:x"
  checkpoint?: { round: number; at: "round-end" | "round-action-start" }
  delta?: boolean
  value: number | null
  outcome?: 0 | 0.5 | 1
}): PlanMetricGameRecord {
  const gameDir = input.gameDir ?? "game-0001"
  return {
    planId: "p",
    planSha256: null,
    planVersion: "GamePlanV2",
    layer: (input.layer ?? LAYER) as never,
    model: null,
    deckCode: "d",
    opponentPlanId: "o",
    opponentGeneration: null,
    gameVersion: "v6.3.0",
    side: 0,
    planSide: input.planSide ?? 0,
    rawSeed: 1,
    seedCluster: null,
    deriveVersion: null,
    seedPoolTag: null,
    runDir: RUN,
    gameDir,
    id: input.metricId,
    metricId: `hash:${input.metricId}`,
    expressionId: `expr:${input.metricId}`,
    ...(input.delta === true
      ? { deltaSlices: [V3_R1_CHECKPOINT, V3_R2_CHECKPOINT] }
      : { checkpoint: input.checkpoint ?? V3_R1_CHECKPOINT }),
    view: "decision-side",
    perspective: "player",
    transferable: true,
    status: input.value === null ? "unavailable" : "measured",
    value: input.value,
    outcome: input.outcome ?? 0,
  } as unknown as PlanMetricGameRecord
}

function rowsOf(records: PlanMetricGameRecord[]) {
  return joinV3Slices({
    records,
    groupLabelByDir: new Map([[RUN, LABEL]]),
    intentByGame: new Map(),
  })
}

function obsOf(input: {
  gameDir?: string
  planSide?: 0 | 1
  seen?: "true" | "false" | "unknown"
  layer?: "general" | "single:x"
  branch?: string | null
  complete?: boolean
  card?: number | null
} = {}): V3KeyCardObservation {
  return {
    runDirLabel: LABEL,
    gameDir: input.gameDir ?? "game-0001",
    planSide: input.planSide ?? 0,
    keyCardDefId: input.card === undefined ? CARD : input.card,
    seen: input.seen ?? "true",
    observationComplete: input.complete ?? true,
    layer: (input.layer ?? LAYER) as never,
    branch: input.branch === undefined ? "branch" : input.branch,
  }
}

function outcomeOf(gameDir: string, winner: 0 | 1 | null, planSide: 0 | 1 = 0) {
  return { runDirLabel: LABEL, gameDir, planSide, winner }
}

describe("v3-conditional-metrics（真实 join + 指标定义）", () => {
  it("fix1：R1 指标不因没有 R2 记录算缺失；R2 指标不受 R1 影响", () => {
    const records = [
      recordOf({ metricId: "m-r1", value: 7 }),
      recordOf({ metricId: "m-r2", checkpoint: V3_R2_CHECKPOINT, value: 9 }),
    ]
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics: [r1Metric("m-r1"), r2Metric("m-r2")],
      keyCardObservations: [obsOf()],
      outcomes: [outcomeOf("game-0001", 0)],
    })
    const readings = new Map(result.groups[0]!.metrics.map((reading) => [reading.metricId, reading]))
    expect(readings.get("m-r1")!.measured).toBe(1)
    expect(readings.get("m-r1")!.missing).toBe(0)
    expect(readings.get("m-r1")!.mean).toBe(7)
    expect(readings.get("m-r2")!.measured).toBe(1)
    expect(readings.get("m-r2")!.missing).toBe(0)
    expect(readings.get("m-r2")!.mean).toBe(9)
  })

  it("fix1：delta 记录不冒充 R2，otherSlices 的 measured 不丢", () => {
    const records = [
      recordOf({ metricId: "m-r2", checkpoint: V3_R2_CHECKPOINT, value: 4 }),
      recordOf({ metricId: "m-delta", delta: true, value: 0 }),
    ]
    const rows = rowsOf(records)
    const rowR2 = rows.find((row) => row.metricId === "m-r2")!
    const rowDelta = rows.find((row) => row.metricId === "m-delta")!
    expect(rowDelta.r2.status).toBe("missing")
    expect(rowDelta.otherSlices).toHaveLength(1)
    expect(rowDelta.otherSlices[0]!.fromDelta).toBe(true)
    expect(rowDelta.otherSlices[0]!.value).toBe(0)
    expect(rowR2.otherSlices).toHaveLength(0)

    const result = computeV3ConditionalMetrics({
      join: rows,
      metrics: [r2Metric("m-r2"), deltaMetric("m-delta")],
      keyCardObservations: [obsOf()],
      outcomes: [outcomeOf("game-0001", 0)],
    })
    const readings = new Map(result.groups[0]!.metrics.map((reading) => [reading.metricId, reading]))
    expect(readings.get("m-r2")!.measured).toBe(1)
    expect(readings.get("m-r2")!.mean).toBe(4)
    expect(readings.get("m-delta")!.measured).toBe(1)
    expect(readings.get("m-delta")!.deltaMeasured).toBe(1)
  })

  it("fix2：delta indicator 是差值 ⇒ 不给 trueRate", () => {
    expect(validatePlanMetric(deltaMetric("m-delta")).metric!.expression.kind).toBe("indicator")
    const records = [
      recordOf({ metricId: "m-bool", value: 1 }),
      recordOf({ metricId: "m-bool2", value: 0 }),
      recordOf({ metricId: "m-delta", delta: true, value: 1 }),
    ]
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics: [r1BooleanMetric("m-bool"), r1BooleanMetric("m-bool2"), deltaMetric("m-delta")],
      keyCardObservations: [obsOf()],
      outcomes: [outcomeOf("game-0001", 0)],
    })
    expect([...result.booleanMetrics].sort()).toEqual(["m-bool", "m-bool2"])
    const readings = new Map(result.groups[0]!.metrics.map((reading) => [reading.metricId, reading]))
    expect(readings.get("m-bool")!.trueRate).toBe(1)
    expect(readings.get("m-delta")!.booleanMetric).toBe(false)
    expect(readings.get("m-delta")!.mean).toBe(1)
    expect(readings.get("m-delta")!.trueRate).toBeNull()
  })

  it("fix3：无 outcome ⇒ score null 且渲染 n/a（不是 0）", () => {
    const records = [recordOf({ metricId: "m-r1", value: 3, outcome: 0 })]
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics: [r1Metric("m-r1")],
      keyCardObservations: [obsOf()],
      outcomes: [],
    })
    const group = result.groups[0]!
    expect(group.score).toBeNull()
    expect(group.wins + group.draws + group.losses).toBe(0)
    const rendered = formatV3ConditionalMetricsSection(result)
    expect(rendered).toMatch(/score=n\/a/)
    expect(rendered).not.toMatch(/score=0\.000/)
    expect(result.notes.join("\n")).toMatch(/score = n\/a, not 0/)
  })

  it("fix4：5 个指标落在同一组，不挤占 maxGroups", () => {
    const metrics = ["m1", "m2", "m3", "m4", "m5"].map((id) => r1Metric(id))
    const records = metrics.map((metric, index) => recordOf({ metricId: metric.id, value: index + 1 }))
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics,
      keyCardObservations: [obsOf()],
      outcomes: [outcomeOf("game-0001", 0)],
      limits: { maxGroups: 2 },
    })
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0]!.metrics.map((reading) => reading.metricId)).toEqual(["m1", "m2", "m3", "m4", "m5"])
    expect(result.notes.join("\n")).not.toMatch(/groups truncated/)
    const rendered = formatV3ConditionalMetricsSection(result)
    for (const id of ["m1", "m2", "m3", "m4", "m5"]) expect(rendered).toContain(id)
  })

  it("三态不塌缩 / 层不串 / 观测键含层与分支", () => {
    const records = [
      recordOf({ metricId: "m-gen", value: 1 }),
      recordOf({ metricId: "m-sin", layer: "single:x", value: 2 }),
    ]
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics: [r1Metric("m-gen", "general"), r1Metric("m-sin", "single:x")],
      keyCardObservations: [
        obsOf({ layer: "general", seen: "true" }),
        obsOf({ layer: "single:x", seen: "false" }),
      ],
      outcomes: [outcomeOf("game-0001", 0)],
    })
    expect(result.notes.join("\n")).not.toMatch(/duplicate key-card observations/)
    expect(new Set(result.groups.map((group) => group.seen))).toEqual(new Set(["true", "false"]))
    expect(new Set(result.groups.map((group) => group.layer))).toEqual(new Set(["general", "single:x"]))
  })

  it("不跨层：指标层与行层不符的行被跳过", () => {
    const records = [recordOf({ metricId: "m-gen", layer: "single:x", value: 1 })]
    const result = computeV3ConditionalMetrics({
      join: rowsOf(records),
      metrics: [r1Metric("m-gen", "general")],
      keyCardObservations: [obsOf({ layer: "single:x" })],
      outcomes: [outcomeOf("game-0001", 0)],
    })
    expect(result.notes.join("\n")).toMatch(/cross-layer row skipped/)
  })
})

describe("bridge（真实 join + 5 指标 smoke）", () => {
  it("生产 smoke：5 个指标出现在同一个条件组里", () => {
    const metrics = ["m1", "m2", "m3", "m4", "m5"].map((id) => r1Metric(id))
    const records = metrics.map((metric, index) => recordOf({ metricId: metric.id, value: index, outcome: 1 }))
    const built = bridge({
      rows: rowsOf(records),
      records,
      metrics,
      publicEvents: [
        { kind: "own-key-card-seen-r1", subject: `${RUN}/game-0001:${CARD}`, status: "true", observationComplete: true },
      ],
    })
    expect(built.result.groups).toHaveLength(1)
    expect(built.result.groups[0]!.metrics).toHaveLength(5)
    expect(built.result.groups[0]!.keyCardDefId).toBe(CARD)
    expect(built.section).toMatch(/card=322012/)
  })

  it("无关键牌 ⇒ 按 branch 成组，不虚造牌 id", () => {
    const records = [recordOf({ metricId: "m1", value: 2, outcome: 0 })]
    const built = bridge({ rows: rowsOf(records), records, metrics: [r1Metric("m1")], publicEvents: [] })
    const group = built.result.groups[0]!
    expect(group.keyCardDefId).toBeNull()
    expect(group.seen).toBe("unknown")
    expect(built.section).toMatch(/\(no-branch\)/)
  })

  it("重名 basename 的不同组拒绝误连", () => {
    const records = [
      { ...recordOf({ metricId: "m1", value: 1 }), runDir: "/tmp/a/run-1" },
      { ...recordOf({ metricId: "m1", value: 1 }), runDir: "/tmp/b/run-1" },
    ] as PlanMetricGameRecord[]
    const rows = joinV3Slices({
      records,
      groupLabelByDir: new Map([["/tmp/a/run-1", "run-1"], ["/tmp/b/run-1", "run-1"]]),
      intentByGame: new Map(),
    })
    expect(() => bridge({ rows, records, metrics: [r1Metric("m1")], publicEvents: [] })).toThrow(/basename 重名/)
  })

  it("Windows 反斜杠 / 正斜杠 / POSIX / 短标签 × 双座位 × 胜平负全部正确关联终局", () => {
    const metric = r1Metric("m1")
    for (const runDir of ["D:\\runs\\train", "D:/runs/train", "/runs/train", "train"]) {
      const canon = runDir.replaceAll("\\", "/").replace(/\/+$/, "")
      const groupLabelByDir = new Map([[canon, "train"]])
      for (const planSide of [0, 1] as const) {
        for (const outcome of [0, 0.5, 1] as const) {
          const records = [{ ...recordOf({ metricId: "m1", planSide, value: 3, outcome }), runDir }]
          const rows = joinV3Slices({ records, groupLabelByDir, intentByGame: new Map() })
          const built = bridge({
            rows,
            records,
            metrics: [metric],
            groupLabelByDir,
            publicEvents: [
              { kind: "own-key-card-seen-r1", subject: `train/game-0001:${CARD}`, status: "true", observationComplete: true },
            ],
          })
          expect(built.result.groups).toHaveLength(1)
          const group = built.result.groups[0]!
          expect(group.wins + group.draws + group.losses).toBe(group.games)
          expect(group.score).toBe(outcome)
          expect(group.wins).toBe(outcome === 1 ? 1 : 0)
          expect(group.draws).toBe(outcome === 0.5 ? 1 : 0)
          expect(group.losses).toBe(outcome === 0 ? 1 : 0)
        }
      }
    }
  })

  it("同一路径混用分隔符双座位合并；真实同名目录与错误事件路径拒绝误连", () => {
    const metric = r1Metric("m1")
    const mixedRecords = [
      { ...recordOf({ metricId: "m1", planSide: 0, value: 3, outcome: 1 }), runDir: "D:\\x\\train" },
      { ...recordOf({ metricId: "m1", planSide: 1, value: 3, outcome: 0 }), runDir: "D:/x/train" },
    ]
    const mixedMap = new Map([["D:/x/train", "train"]])
    const mixedRows = joinV3Slices({ records: mixedRecords, groupLabelByDir: mixedMap, intentByGame: new Map() })
    const mixed = bridge({
      rows: mixedRows,
      records: mixedRecords,
      metrics: [metric],
      groupLabelByDir: mixedMap,
      publicEvents: [
        { kind: "own-key-card-seen-r1", subject: `train/game-0001:${CARD}`, status: "true", observationComplete: true },
      ],
    })
    expect(mixed.result.groups).toHaveLength(1)
    expect(mixed.result.groups[0]!.games).toBe(2)
    expect(mixed.result.groups[0]!.wins).toBe(1)
    expect(mixed.result.groups[0]!.losses).toBe(1)
    expect(mixed.result.groups[0]!.score).toBe(0.5)

    const collisionRecords = [
      { ...recordOf({ metricId: "m1", planSide: 0, value: 3, outcome: 1 }), runDir: "D:\\x\\train" },
      { ...recordOf({ metricId: "m1", planSide: 1, value: 3, outcome: 0 }), runDir: "D:/y/train" },
    ]
    const collisionRows = joinV3Slices({ records: collisionRecords, groupLabelByDir: mixedMap, intentByGame: new Map() })
    expect(() => bridge({
      rows: collisionRows,
      records: collisionRecords,
      metrics: [metric],
      publicEvents: [
        { kind: "own-key-card-seen-r1", subject: `train/game-0001:${CARD}`, status: "true", observationComplete: true },
      ],
    })).toThrow(/basename 重名/)

    const badEventRecords = [{ ...recordOf({ metricId: "m1", planSide: 0, value: 3, outcome: 1 }), runDir: "D:/x/train" }]
    const badEventRows = joinV3Slices({ records: badEventRecords, groupLabelByDir: mixedMap, intentByGame: new Map() })
    expect(() => bridge({
      rows: badEventRows,
      records: badEventRecords,
      metrics: [metric],
      groupLabelByDir: mixedMap,
      publicEvents: [
        { kind: "own-key-card-seen-r1", subject: `D:/y/train/game-0001:${CARD}`, status: "true", observationComplete: true },
      ],
    })).toThrow(/basename 重名/)
  })

  it("切片 bounded：每侧 ≤2，每组只留一个指标", () => {
    const records: PlanMetricGameRecord[] = []
    for (const gameDir of ["game-0001", "game-0002", "game-0003", "game-0004"]) {
      for (const metricId of ["m1", "m2"]) {
        records.push(recordOf({ metricId, gameDir, value: metricId === "m1" ? 1 : 0, outcome: 1 }))
      }
    }
    const built = bridge({ rows: rowsOf(records), records, metrics: [r1Metric("m1"), r1Metric("m2")], publicEvents: [] })
    expect(built.result.extremeSlices.length).toBeLessThanOrEqual(6)
    for (const slice of built.result.extremeSlices) {
      expect(slice.cells.filter((cell) => cell.planSide === 0).length).toBeLessThanOrEqual(2)
      expect(slice.cells.filter((cell) => cell.planSide === 1).length).toBeLessThanOrEqual(2)
    }
    const keys = built.result.extremeSlices.map(
      (slice) => `${slice.group.keyCardDefId ?? "none"}|${slice.group.layer}|${slice.group.branch ?? ""}`,
    )
    expect(new Set(keys).size).toBe(keys.length)
  })

  it("同输入稳定", () => {
    const records = [recordOf({ metricId: "m1", value: 1, outcome: 1 })]
    const a = bridge({ rows: rowsOf(records), records, metrics: [r1Metric("m1")], publicEvents: [] })
    const b = bridge({ rows: rowsOf(records), records, metrics: [r1Metric("m1")], publicEvents: [] })
    expect(a.section).toBe(b.section)
  })
})

describe("conditionalScoreOf", () => {
  it("0.5 记分与 gate 同口径", () => {
    expect(conditionalScoreOf(null, 0)).toBe(0.5)
    expect(conditionalScoreOf(1, 1)).toBe(1)
    expect(conditionalScoreOf(0, 1)).toBe(0)
  })
})
