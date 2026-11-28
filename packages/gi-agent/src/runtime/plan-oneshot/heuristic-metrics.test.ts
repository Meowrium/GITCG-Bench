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
 * heuristic-metrics 单测（E5）：七项指标按逐代事实计算；缺字段一律 n/a（value=null），
 * 不用 0 代替，也不把多项合成单一分数。数值用固定事实行手算核对。
 */

import { describe, expect, it } from "vitest"
import {
  HEURISTIC_METRIC_IDS,
  HEURISTIC_METRIC_MAP,
  heuristicMetricsOf,
  type HeuristicMetricGeneration,
} from "./heuristic-metrics.js"

function metricOf(rows: readonly HeuristicMetricGeneration[], id: string) {
  const report = heuristicMetricsOf(rows)
  const metric = report.metrics.find((entry) => entry.id === id)
  if (metric === undefined) throw new Error("missing metric: " + id)
  return metric
}

describe("HEURISTIC_METRIC_MAP（七项指标与现有读数的映射）", () => {
  it("七个 id 与映射表逐一对应，且每项都写明来源与缺字段行为", () => {
    expect(HEURISTIC_METRIC_IDS).toHaveLength(7)
    for (const id of HEURISTIC_METRIC_IDS) {
      const entry = HEURISTIC_METRIC_MAP[id]
      expect(entry.label.length).toBeGreaterThan(0)
      expect(entry.formula.length).toBeGreaterThan(0)
      expect(entry.existing.length).toBeGreaterThan(0)
      expect(entry.missing.length).toBeGreaterThan(0)
    }
  })
})

describe("heuristicMetricsOf（七项指标）", () => {
  const rows: HeuristicMetricGeneration[] = [
    { generation: 0, accepted: true, readout: 0.4, target: 0.5, crossModuleErrors: 2, nearDuplicateUnits: 1, units: 10, conditionCount: 4, scope: "T2:rule" },
    { generation: 1, accepted: true, readout: 0.52, target: 0.5, crossModuleErrors: 0, nearDuplicateUnits: 0, units: 10, conditionCount: 6, scope: "T3:unit" },
    { generation: 2, accepted: false, readout: 0.53, target: 0.5, crossModuleErrors: 1, nearDuplicateUnits: 2, units: 10, conditionCount: 5, scope: "T1:leaf" },
  ]

  it("可接受率 = 2/3；达标迭代数 = 首代到首次达标的代差（=1）", () => {
    expect(metricOf(rows, "acceptance-rate").value).toBeCloseTo(2 / 3, 12)
    const iterations = metricOf(rows, "iterations-to-target")
    expect(iterations.value).toBe(1)
    expect(iterations.note).toContain("reached")
  })

  it("跨模块一致性错误取和；近重复率按单元归一（3/30）", () => {
    expect(metricOf(rows, "cross-module-consistency-errors").value).toBe(3)
    expect(metricOf(rows, "near-duplicate-rate").value).toBeCloseTo(0.1, 12)
  })

  it("平台期 = 相邻代 |Δ| ≤ ε 的比例；ε 边界是浮点敏感项", () => {
    // 两对读数：Δ=0.12（不平）与 Δ=0.01（浮点上是 0.010000000000000009）
    const loose = metricOf(rows, "plateau")
    expect(loose.n).toBe(2)
    expect(loose.value).toBe(0) // 缺省 ε=0.01：第二对因浮点略超门限，不计为平台（边界如实暴露）
    const widened = heuristicMetricsOf(rows, { plateauEpsilon: 0.02 }).metrics.find((entry) => entry.id === "plateau")!
    expect(widened.value).toBeCloseTo(0.5, 12)
    const strict = heuristicMetricsOf(rows, { plateauEpsilon: 0.0001 }).metrics.find((entry) => entry.id === "plateau")!
    expect(strict.value).toBe(0)
  })

  it("规模敏感度 = readout 对 conditionCount 的 OLS 斜率（本例 0.06）", () => {
    expect(metricOf(rows, "scale-sensitivity").value).toBeCloseTo(0.06, 12)
  })

  it("层级收敛 = 低层（T1/T2）占比 = 2/3，分布写进 note", () => {
    const convergence = metricOf(rows, "level-convergence")
    expect(convergence.value).toBeCloseTo(2 / 3, 12)
    expect(convergence.note).toContain("T3/T4 share=1/3")
  })
})

describe("heuristicMetricsOf：缺字段一律 n/a，不用 0 代替", () => {
  it("空输入 ⇒ 七项全 n/a 且 value 为 null", () => {
    const report = heuristicMetricsOf([])
    expect(report.metrics).toHaveLength(7)
    for (const metric of report.metrics) {
      expect(metric.value).toBeNull()
      expect(metric.status).toBe("n/a")
    }
  })

  it("从未达标 ⇒ iterations-to-target 为 n/a（不是 0）", () => {
    const rows: HeuristicMetricGeneration[] = [{ generation: 0, accepted: true, readout: 0.1, target: 0.9 }]
    const metric = metricOf(rows, "iterations-to-target")
    expect(metric.value).toBeNull()
    expect(metric.note).toContain("no generation reached target")
  })

  it("没有 crossModuleErrors 字段 ⇒ n/a，且 note 明写 lint 全 0 不算证据", () => {
    const rows: HeuristicMetricGeneration[] = [{ generation: 0, accepted: true }]
    const metric = metricOf(rows, "cross-module-consistency-errors")
    expect(metric.value).toBeNull()
    expect(metric.note).toContain("NOT proof")
  })

  it("规模点不足 3 个 ⇒ scale-sensitivity 为 n/a", () => {
    const rows: HeuristicMetricGeneration[] = [
      { generation: 0, accepted: true, readout: 0.4, conditionCount: 4 },
      { generation: 1, accepted: true, readout: 0.5, conditionCount: 6 },
    ]
    const metric = metricOf(rows, "scale-sensitivity")
    expect(metric.value).toBeNull()
    expect(metric.note).toContain("insufficient scale points")
  })

  it("没有 scope 字段 ⇒ level-convergence 为 n/a", () => {
    const rows: HeuristicMetricGeneration[] = [{ generation: 0, accepted: true, readout: 0.4 }]
    expect(metricOf(rows, "level-convergence").value).toBeNull()
  })
})
