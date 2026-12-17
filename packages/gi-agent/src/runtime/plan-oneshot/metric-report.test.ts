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
 * `metric-report.ts` 纯统计报告引擎测试。
 */

import { describe, expect, it } from "vitest"
import { PLAN_METRIC_SCHEMA, type PlanMetricV1 } from "./metric-plan.js"
import {
  PLAN_METRIC_REPORT_SCHEMA,
  computeBinaryRocAuc,
  computeBinnedEntropy,
  computeClusterBootstrapCi,
  computeEffectiveRank,
  computeGroupedIncrementalAuc,
  computePlanMetricReport,
  computeStratifiedRocAuc,
  computeTailOverOptimization,
  formatPlanMetricReportMarkdown,
  type PlanMetricBaselineFeatures,
  type PlanMetricGameRecord,
  type PlanMetricInterventionPair,
} from "./metric-report.js"

function baseMetric(id: string, overrides: Partial<PlanMetricV1> = {}): PlanMetricV1 {
  return {
    schema: PLAN_METRIC_SCHEMA,
    id,
    planVersion: "GamePlanV2",
    layer: "",
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: "higher",
    expression: { kind: "field", field: "self.active.hp" },
    ...overrides,
  }
}

function baseFeaturesOf(hpDiff: number, diceTotal = 4): PlanMetricBaselineFeatures {
  return {
    hpDiff,
    aliveCountDiff: 0,
    energyDiff: 0,
    summonCountDiff: 0,
    supportCountDiff: 0,
    handCountDiff: 0,
    diceTotal,
  }
}

function makeRecord(overrides: Partial<PlanMetricGameRecord> = {}): PlanMetricGameRecord {
  const id = overrides.id ?? "m1"
  const rawSeed = overrides.rawSeed ?? 1001
  const planSide = overrides.planSide ?? 0
  return {
    planId: "plan-a",
    planSha256: "abc",
    planVersion: "GamePlanV2",
    layer: "",
    model: "test-model",
    deckCode: "DECK_A",
    opponentPlanId: "opp-1",
    opponentGeneration: "r1",
    gameVersion: "v4.0.0",
    side: 0,
    planSide,
    rawSeed,
    seedCluster: `cl:${rawSeed}`,
    deriveVersion: 1,
    seedPoolTag: "evidence",
    runDir: "/runs/base",
    gameDir: `game-${rawSeed}-${planSide}`,
    id,
    metricId: `mid-${id}`,
    expressionId: `eid-${id}`,
    checkpoint: { round: 1, at: "round-end" },
    view: "decision-side",
    direction: "higher",
    perspective: "player",
    transferable: true,
    status: "measured",
    value: 5,
    outcome: 1,
    rounds: 5,
    baselineFeatures: baseFeaturesOf(0),
    ...overrides,
  }
}

describe("metric-report: AUC、分层、簇 Bootstrap 与分箱熵", () => {
  it("computeBinaryRocAuc：处理并列中位秩与单一类别退化", () => {
    expect(
      computeBinaryRocAuc([
        { score: 1, label: 0 },
        { score: 2, label: 0 },
        { score: 3, label: 1 },
        { score: 4, label: 1 },
      ]),
    ).toBeCloseTo(1, 8)

    // 全并列 ⇒ 精确 0.5
    expect(
      computeBinaryRocAuc([
        { score: 5, label: 0 },
        { score: 5, label: 1 },
        { score: 5, label: 0 },
        { score: 5, label: 1 },
      ]),
    ).toBeCloseTo(0.5, 8)

    // 单一类别 ⇒ null
    expect(
      computeBinaryRocAuc([
        { score: 1, label: 1 },
        { score: 2, label: 1 },
      ]),
    ).toBeNull()
  })

  it("computeStratifiedRocAuc：消除辛普森跨层反转并单独记录平局", () => {
    // 层 A（强敌）得分范围 0..3，胜者高分；层 B（弱敌）得分范围 10..13，胜者高分
    // 但两层各 1 胜 1 负按先分层后汇总，均应得到精确 1.0，同时准确计数平局
    const rows = [
      { score: 3, outcome: 1 as const, stratumKey: "oppA" },
      { score: 2, outcome: 1 as const, stratumKey: "oppA" },
      { score: 0, outcome: 0 as const, stratumKey: "oppA" },
      { score: 1, outcome: 0 as const, stratumKey: "oppA" },
      { score: 1, outcome: 0.5 as const, stratumKey: "oppA" },
      { score: 13, outcome: 1 as const, stratumKey: "oppB" },
      { score: 12, outcome: 1 as const, stratumKey: "oppB" },
      { score: 10, outcome: 0 as const, stratumKey: "oppB" },
      { score: 11, outcome: 0 as const, stratumKey: "oppB" },
    ]
    const res = computeStratifiedRocAuc(rows)
    expect(res.estimate).toBeCloseTo(1, 8)
    expect(res.nonDrawN).toBe(8)
    expect(res.drawsExcluded).toBe(1)
    expect(res.eligibleStrata).toBe(2)
  })

  it("computeClusterBootstrapCi：缺 seedCluster 时立即拒出区间并标记 missingSeedCluster", () => {
    const missing = computeClusterBootstrapCi({
      items: [{ v: 1, c: "c1" }, { v: 2, c: null }],
      clusterKeyOf: (x) => x.c,
      computeEstimate: (s) => s.reduce((a, b) => a + b.v, 0) / s.length,
    })
    expect(missing.ci).toBeNull()
    expect(missing.missingSeedCluster).toBe(true)

    expect(computeBinnedEntropy([3, 3, 3])).toBe(0)
    expect(computeBinnedEntropy([0, 1, 2, 3, 4, 5, 6, 7], 4)).toBeCloseTo(2, 6)
  })
})

describe("metric-report: 分组交叉验证 ΔAUC、有效秩与尾部过优化检查", () => {
  it("computeGroupedIncrementalAuc：强信号指标正 ΔAUC、冗余常数指标≈0、少于 4 簇报 insufficient-cv-clusters", () => {
    // 10 个独立簇（20 局）：同一 planSide 层内既有胜局也有负局；B_t 全是 0，指标精准区分胜负
    const records: PlanMetricGameRecord[] = []
    for (let i = 0; i < 20; i++) {
      const win = i % 2 === 0 ? 1 : 0
      const seed = 2000 + Math.floor(i / 2)
      records.push(
        makeRecord({
          id: "m_sig",
          rawSeed: seed,
          planSide: 0,
          gameDir: `game-${seed}-${i % 2}`,
          seedCluster: `cl:${seed}`,
          outcome: win as 0 | 1,
          value: win === 1 ? 10 + (i % 3) : -10 - (i % 3),
          baselineFeatures: baseFeaturesOf(0, 4),
        }),
      )
    }
    const sigRes = computeGroupedIncrementalAuc(records, { replicates: 80, seed: 77, metricKey: "m_sig" })
    expect(sigRes.folds).toBe(5)
    expect(sigRes.warnings).toEqual([])
    expect((sigRes.estimate ?? 0)).toBeGreaterThan(0.35)
    expect(sigRes.clusterCi).not.toBeNull()

    // 常数冗余指标 ⇒ ΔAUC ≈ 0
    const constRecords = records.map((r) => ({ ...r, id: "m_const", value: 1 }))
    const constRes = computeGroupedIncrementalAuc(constRecords, { replicates: 80, seed: 77, metricKey: "m_const" })
    expect(Math.abs(constRes.estimate ?? 1)).toBeLessThan(0.05)

    // 仅 3 个簇 ⇒ 报 insufficient-cv-clusters
    const small = computeGroupedIncrementalAuc(records.slice(0, 6))
    expect(small.estimate).toBeNull()
    expect(small.warnings).toContain("insufficient-cv-clusters")
  })

  it("computeEffectiveRank：共线性指标 eRank≈1、正交指标 eRank≈K、小样本标 small-sample-erank", () => {
    const records: PlanMetricGameRecord[] = []
    for (let i = 0; i < 16; i++) {
      const seed = 3000 + i
      const x1 = (i % 4) - 1.5
      const x2 = x1 * 2 + 1 // 完全共线
      const orth = Math.floor(i / 4) - 1.5 // 与 x1 严格正交（4×4 网格）
      records.push(
        makeRecord({ id: "m1", rawSeed: seed, seedCluster: `cl:${seed}`, value: x1 }),
        makeRecord({ id: "m2", rawSeed: seed, seedCluster: `cl:${seed}`, value: x2 }),
        makeRecord({ id: "m3", rawSeed: seed, seedCluster: `cl:${seed}`, value: orth }),
      )
    }

    const collinear = computeEffectiveRank(records, ["m1", "m2"])
    expect(collinear.commonMeasuredN).toBe(16)
    expect(collinear.value ?? 99).toBeLessThan(1.3)

    const orthogonal = computeEffectiveRank(records, ["m1", "m3"])
    expect(orthogonal.warnings).not.toContain("small-sample-erank")
    expect(orthogonal.value ?? 0).toBeGreaterThan(1.85)

    // 取前 6 局（< 5 * 2 = 10，且跨越两种 orth 取值以保持方差）触发 small-sample-erank 与强收缩
    const small = computeEffectiveRank(records.slice(0, 18), ["m1", "m3"])
    expect(small.warnings).toContain("small-sample-erank")
    expect(small.shrinkage).toBe(0.2)
  })

  it("computeTailOverOptimization：倒 U 型样本最高 20% 低于中间 20% 时触发 over-optimization-warning", () => {
    // 50 局（按 value 从 0..49 排列）：中间区间(15..34)全胜，高分段(35..49)与低分段(0..14)全负
    const rows: PlanMetricGameRecord[] = []
    for (let i = 0; i < 50; i++) {
      const outcome: 0 | 1 = i >= 15 && i <= 34 ? 1 : 0
      rows.push(
        makeRecord({
          id: "m_tail",
          rawSeed: 4000 + i,
          seedCluster: `cl:${4000 + i}`,
          value: i,
          outcome,
        }),
      )
    }
    const tail = computeTailOverOptimization({
      measuredRows: rows,
      orientation: "higher",
      replicates: 100,
      seed: 123,
      metricKey: "m_tail",
    })
    expect(tail.top20MeanOutcome).toBe(0)
    expect(tail.mid20MeanOutcome).toBe(1)
    expect(tail.diff).toBe(-1)
    expect(tail.warning).toBe(true)
  })
})

describe("metric-report: 完整报告组装、多重比较与协议约束", () => {
  it("报告确认/多重比较、缺失率分层（按胜负）、配对干预可控性、同输入同字节且绝无禁词", () => {
    const metrics: PlanMetricV1[] = [
      baseMetric("m_strong", { direction: "higher" }),
      baseMetric("m_noise", { checkpoint: { round: 2, at: "round-end" }, direction: "higher" }),
    ]

    const records: PlanMetricGameRecord[] = []
    const interventionPairs: PlanMetricInterventionPair[] = []
    for (let i = 0; i < 20; i++) {
      const seed = 5000 + Math.floor(i / 2)
      const side = (Math.floor(i / 2) % 2) as 0 | 1
      const outcome: 0 | 0.5 | 1 = i === 19 ? 0.5 : i % 2 === 0 ? 1 : 0
      const gameDir = `game-${seed}-${i % 2}`
      records.push(
        makeRecord({
          id: "m_strong",
          rawSeed: seed,
          planSide: side,
          gameDir,
          seedCluster: `cl:${seed}`,
          outcome,
          value: outcome === 1 ? 8 + (i % 2) : outcome === 0 ? 1 + (i % 2) : 5,
          baselineFeatures: baseFeaturesOf(outcome === 1 ? 1 : -1),
        }),
      )
      // m_noise：部分提前结束在失利局中缺失（检验 unavailableByOutcome）
      const missingNoise = outcome === 0 && i >= 13
      records.push(
        makeRecord({
          id: "m_noise",
          rawSeed: seed,
          planSide: side,
          gameDir,
          seedCluster: `cl:${seed}`,
          checkpoint: { round: 2, at: "round-end" },
          outcome,
          status: missingNoise ? "unavailable" : "measured",
          value: missingNoise ? null : 3 + (i % 3),
          ...(missingNoise ? { reason: "slice-not-reached" } : {}),
          baselineFeatures: baseFeaturesOf(0),
        }),
      )
      interventionPairs.push({
        id: "m_strong",
        metricId: "mid-m_strong",
        rawSeed: seed,
        seedCluster: `cl:${seed}`,
        planSide: (i % 2) as 0 | 1,
        stratumKey: "s",
        baseStatus: "measured",
        candidateStatus: "measured",
        baseValue: 2,
        candidateValue: 6,
        deltaMetric: 4,
        baseOutcome: outcome,
        candidateOutcome: outcome,
        deltaOutcome: 0,
        decisionChanged: i < 15,
      })
    }

    const r1 = computePlanMetricReport({
      metricSetId: "set-xyz",
      metrics,
      records,
      interventionPairs,
      options: {
        phase: "confirmation",
        seedUse: "metric-confirmation",
        multipleComparison: "holm",
        replicates: 150,
        seed: 42,
      },
    })
    const r2 = computePlanMetricReport({
      metricSetId: "set-xyz",
      metrics,
      records,
      interventionPairs,
      options: {
        phase: "confirmation",
        seedUse: "metric-confirmation",
        multipleComparison: "holm",
        replicates: 150,
        seed: 42,
      },
    })

    const json1 = JSON.stringify(r1)
    const json2 = JSON.stringify(r2)
    expect(json1).toBe(json2)
    expect(r1.schema).toBe(PLAN_METRIC_REPORT_SCHEMA)

    const strong = r1.metrics.find((m) => m.id === "m_strong")!
    const noise = r1.metrics.find((m) => m.id === "m_noise")!

    expect(strong.status).toBe("confirmed")
    expect(strong.auc.estimate).toBeCloseTo(1, 6)
    expect(strong.auc.earlyRound).toBe(1)
    expect(strong.auc.earlyScore).toBeCloseTo(1, 6)
    expect(strong.intervention?.changedDecisionRate).toBeCloseTo(0.75, 6)
    expect(strong.intervention?.deltaMetricMean).toBeCloseTo(4, 6)
    expect(strong.intervention?.deltaMetricCi).not.toBeNull()

    expect(noise.coverage.unavailableByOutcome.loss.unavailable).toBeGreaterThan(0)
    expect(noise.warnings).toContain("missing-data")
    expect(noise.warnings).toContain("multiple-comparison")

    // 确认报告 JSON 与 Markdown 均不含任何禁词裁决标签
    const md = formatPlanMetricReportMarkdown(r1)
    expect(md).toBe(formatPlanMetricReportMarkdown(r2))
    expect(/\b(STRONG|CONTROLLABLE|KEEP|PRUNE)\b/.test(json1)).toBe(false)
    expect(/\b(STRONG|CONTROLLABLE|KEEP|PRUNE)\b/.test(md)).toBe(false)
  })

  it("空样本与缺少 seedCluster 的处理不抛异常且如实警告", () => {
    const empty = computePlanMetricReport({
      metricSetId: "empty-set",
      metrics: [baseMetric("m_empty")],
      records: [],
    })
    expect(empty.metrics[0]?.status).toBe("unavailable")
    expect(empty.metrics[0]?.warnings).toContain("empty-sample")

    const noCluster = computePlanMetricReport({
      metricSetId: "nc-set",
      metrics: [baseMetric("m_nc")],
      records: [
        makeRecord({ id: "m_nc", seedCluster: null, outcome: 1, value: 10 }),
        makeRecord({ id: "m_nc", seedCluster: null, outcome: 0, value: 1 }),
      ],
    })
    expect(noCluster.metrics[0]?.auc.clusterCi).toBeNull()
    expect(noCluster.metrics[0]?.warnings).toContain("missing-seed-cluster")
  })
})
