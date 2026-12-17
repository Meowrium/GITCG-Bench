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
 * evolution/v3-evidence 窄测：E-only 指标/切片两条路径（重算 vs 核对）与缺失纪律。
 *
 * 注入 `readText` 保持 hermetic（不碰真盘）；重点钉四件事：
 * 1. 冻结指标集**只来自配置文件 + id 子集**，未知 id 报错、不静默忽略；
 * 2. `verifyV3MetricReport` 用重算结果证伪外传数值（篡改任一字段即 `ok=false` 并点名字段）；
 * 3. `joinV3Slices` 按 (game, side, layer) 配对，缺 R1/R2/意图一律 `missing` 且原因明写，
 *    **不**补 0、不跨层借用；
 * 4. 公开事件条件三态：无 R1 观察 ⇒ `unknown`，不从终局状态反推。
 */

import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { sigHashOf } from "../trace.js"
import { PLAN_METRIC_SCHEMA, type PlanMetricV1 } from "../metric-plan.js"
import type { PlanMetricGameRecord, PlanMetricReportV1 } from "../metric-report.js"
import {
  V3_R1_CHECKPOINT,
  V3_R2_CHECKPOINT,
  V3_REPORT_VOLATILE_KEYS,
  joinV3Slices,
  produceV3MetricReport,
  selectV3EvidenceSlices,
  verifyV3MetricReport,
  type V3IntentEventReading,
  type V3IntentReadingsByLayer,
} from "./v3-evidence.js"
import {
  formatV3MetricPromptSection,
  keyCardsOfMetricSet,
  loadV3EvolutionEvidence,
  readR1Observations,
  resolveV3KeyCards,
} from "./v3-evolution-loader.js"

const R1 = V3_R1_CHECKPOINT
const R2 = V3_R2_CHECKPOINT

/** 构造一局的逐层读数（只给带层标记的条目；`unattributed` 用于模拟旧产物） */
/**
 * 构造一局的逐层读数。
 *
 * `layers` 的每一项 = 该层在**哪些轮**有读数（`rounds` 可选，缺省两轮各一份，
 * 便于旧用例不改）。`walked` 缺省 = 各层各轮 from/to 的并集。
 */
function readingsOf(
  layers: Record<string, Partial<V3IntentEventReading> & { rounds?: readonly number[] }>,
  unattributedEntries = 0,
  hasIntentFields = Object.keys(layers).length > 0,
): V3IntentReadingsByLayer {
  const byLayer = new Map<string, V3IntentEventReading>()
  const byLayerRound = new Map<string, Map<number, V3IntentEventReading>>()
  const walked = new Set<string>()
  for (const [layer, override] of Object.entries(layers)) {
    const { rounds: overrideRounds, ...readingOverride } = override
    const base: V3IntentEventReading = {
      intentId: null,
      transition: null,
      from: null,
      actions: null,
      scriptEvent: null,
      scriptStep: null,
      round: null,
      turn: null,
      phaseId: null,
      hasIntentFields: true,
      layered: true,
      ...readingOverride,
    }
    byLayer.set(layer, base)
    const rounds = overrideRounds ?? [R1.round, R2.round]
    const map = new Map<number, V3IntentEventReading>()
    for (const round of rounds) map.set(round, { ...base, round })
    byLayerRound.set(layer, map)
    if (base.from !== null) walked.add(base.from)
    if (base.intentId !== null) walked.add(base.intentId)
  }
  return {
    byLayerRound,
    byLayer,
    walkedIntentIds: [...walked].sort(),
    unattributedEntries,
    hasIntentFields,
  }
}

function metricOf(id: string, overrides: Partial<PlanMetricV1> = {}): PlanMetricV1 {
  return {
    schema: PLAN_METRIC_SCHEMA,
    id,
    planVersion: "GamePlanV2",
    layer: "general",
    view: "decision-side",
    direction: "higher",
    checkpoint: R1,
    expression: { kind: "field", field: "self.active.hp" },
    ...overrides,
  } as PlanMetricV1
}

function recordOf(overrides: Partial<PlanMetricGameRecord> = {}): PlanMetricGameRecord {
  const rawSeed = overrides.rawSeed ?? 2001
  return {
    planId: "plan-r1",
    planSha256: null,
    planVersion: "GamePlanV2",
    layer: "general",
    model: "m",
    deckCode: "DECK0",
    opponentPlanId: "opp-a",
    opponentGeneration: "r0",
    gameVersion: "v4.0.0",
    side: 0,
    planSide: 0,
    rawSeed,
    seedCluster: "c0",
    deriveVersion: 1,
    seedPoolTag: "evidence",
    runDir: "/runs/vs-opp-a",
    gameDir: `game-${rawSeed}`,
    id: "hp_r1",
    metricId: "m-hp",
    expressionId: "e-hp",
    checkpoint: R1,
    view: "decision-side",
    direction: "higher",
    perspective: "player",
    transferable: true,
    status: "measured",
    value: 5,
    outcome: 1,
    rounds: 4,
    ...overrides,
  } as PlanMetricGameRecord
}

describe("joinV3Slices（按 game/side/layer 配对 + 缺失纪律）", () => {
  const labels = new Map([["/runs/vs-opp-a", "vs-opp-a"]])
  const intents: ReadonlyMap<string, V3IntentReadingsByLayer> = new Map([
    ["/runs/vs-opp-a\u0000game-2001", readingsOf({
      general: {
        intentId: "setup",
        transition: "entry",
        from: null,
        actions: 2,
        scriptEvent: "advance",
        scriptStep: 1,
      },
    })],
  ])

  it("R1+R2 齐全且意图有记录 ⇒ joined，并挂上真实意图转移与脚本事件", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, checkpoint: R1, value: 3 }),
        recordOf({ rawSeed: 2001, checkpoint: R2, value: 7 }),
      ],
      groupLabelByDir: labels,
      intentByGame: intents,
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.status).toBe("joined")
    expect(rows[0]!.r1).toMatchObject({ status: "measured", value: 3 })
    expect(rows[0]!.r2).toMatchObject({ status: "measured", value: 7 })
    expect(rows[0]!.intentTransition).toMatchObject({ to: "setup", transition: "entry", actions: 2 })
    expect(rows[0]!.scriptEvent).toMatchObject({ event: "advance", step: 1 })
  })

  it("缺 R2 切片 ⇒ missing，且不拿 R1 顶替（值恒 null）", () => {
    const rows = joinV3Slices({
      records: [recordOf({ rawSeed: 2001, checkpoint: R1, value: 3 })],
      groupLabelByDir: labels,
      intentByGame: intents,
    })
    expect(rows[0]!.status).toBe("missing")
    expect(rows[0]!.r2.value).toBeNull()
    expect(rows[0]!.missingReasons.join("\n")).toContain("缺 R2 round-action-start 切片记录")
  })

  it("R2 未 measured ⇒ missing，原因是真实 unavailable reason（不补 0）", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, checkpoint: R1 }),
        recordOf({ rawSeed: 2001, checkpoint: R2, status: "unavailable", value: null, reason: "slice-not-reached" }),
      ],
      groupLabelByDir: labels,
      intentByGame: intents,
    })
    expect(rows[0]!.status).toBe("missing")
    expect(rows[0]!.r2.status).toBe("missing")
    expect(rows[0]!.r2.value).toBeNull()
    expect(rows[0]!.missingReasons.join("\n")).toContain("slice-not-reached")
  })

  it("trace 无 intent 字段 ⇒ 意图转移为 null 且记 missing（不推断）", () => {
    const rows = joinV3Slices({
      records: [recordOf({ rawSeed: 2001, checkpoint: R1 }), recordOf({ rawSeed: 2001, checkpoint: R2 })],
      groupLabelByDir: labels,
      intentByGame: new Map([["/runs/vs-opp-a\u0000game-2001", readingsOf({}, 0, false)]]),
    })
    expect(rows[0]!.intentTransition).toBeNull()
    expect(rows[0]!.status).toBe("missing")
    expect(rows[0]!.missingReasons.join("\n")).toContain("无 intent 字段")
  })

  it("**层精确**：某一层有读数、另一层没有 ⇒ 只那一层挂上转移，另一层 missing（不跨层借用）", () => {
    const rows = joinV3Slices({
      records: [
        // 同一局、同一指标，两个层各一条 R1/R2
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R2 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R2 }),
      ],
      groupLabelByDir: labels,
      intentByGame: new Map([["/runs/vs-opp-a\u0000game-2001", readingsOf({
        general: { intentId: "gen-setup", transition: "entry", from: null, actions: 1 },
      })]]),
    })
    const general = rows.find((row) => row.layer === "general")!
    const single = rows.find((row) => row.layer === "single:hongniu")!
    expect(general.status).toBe("joined")
    expect(general.intentTransition).toMatchObject({ to: "gen-setup" })
    // single 层没有自己的读数 ⇒ missing，且**没有**被 general 的转移污染
    expect(single.status).toBe("missing")
    expect(single.intentTransition).toBeNull()
    expect(single.missingReasons.join("\n")).toContain("不从其他层或该局最后一条转移顶替")
  })

  it("**层精确**：两层各有自己的转移 ⇒ 各拿各的（不把每局所有转移分配给每一层）", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R2 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R2 }),
      ],
      groupLabelByDir: labels,
      intentByGame: new Map([["/runs/vs-opp-a\u0000game-2001", readingsOf({
        general: { intentId: "gen-setup", transition: "entry", from: null, actions: 1 },
        "single:hongniu": { intentId: "single-aggro", transition: "edge", from: "single-prep", actions: 3 },
      })]]),
    })
    const general = rows.find((row) => row.layer === "general")!
    const single = rows.find((row) => row.layer === "single:hongniu")!
    expect(general.intentTransition).toMatchObject({ to: "gen-setup", from: null, transition: "entry" })
    expect(single.intentTransition).toMatchObject({ to: "single-aggro", from: "single-prep", transition: "edge" })
    expect(general.status).toBe("joined")
    expect(single.status).toBe("joined")
  })

  it("旧产物（意图条目无层标记）⇒ 所有层 missing，明写「无层标记」而不是共用一条转移", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "general", checkpoint: R2 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R1 }),
        recordOf({ rawSeed: 2001, layer: "single:hongniu", checkpoint: R2 }),
      ],
      groupLabelByDir: labels,
      intentByGame: new Map([["/runs/vs-opp-a\u0000game-2001", readingsOf({}, 4, true)]]),
    })
    for (const row of rows) {
      expect(row.status).toBe("missing")
      expect(row.intentTransition).toBeNull()
      expect(row.missingReasons.join("\n")).toContain("无层标记")
    }
  })
})

describe("produce/verify（两条路径同输入；不信任自报数值）", () => {
  const metrics = [metricOf("hp_r1")]
  const records = [recordOf({ rawSeed: 2001, value: 5 }), recordOf({ rawSeed: 2002, value: 9 })]

  it("同一批 records+metrics 两次重算结果逐字节相同（确定性）", () => {
    const a = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    const b = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
    expect(a.data.poolId).toBe("E1")
    expect(a.data.generation).toBe(1)
    expect(a.data.seedUse).toBe("evidence")
  })

  it("重算报告与自身核对通过", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    const check = verifyV3MetricReport({ supplied: report, recomputed: report })
    expect(check.ok).toBe(true)
    expect(check.diffs).toEqual([])
  })

  it("篡改外传报告的池/代次/局数 ⇒ ok=false 且点名字段", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    const tampered = JSON.parse(JSON.stringify(report)) as unknown as { data: Record<string, unknown> }
    tampered.data.poolId = "V1"
    tampered.data.games = 99
    const check = verifyV3MetricReport({ supplied: tampered, recomputed: report })
    expect(check.ok).toBe(false)
    expect(check.diffs.join("\n")).toContain("data.poolId")
    expect(check.diffs.join("\n")).toContain("data.games")
  })

  it("篡改指标条目数值 ⇒ ok=false 且点名该指标字段", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    const tampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    const entry = tampered.metrics[0] as unknown as Record<string, unknown>
    entry.expressionId = "tampered-expression"
    const check = verifyV3MetricReport({ supplied: tampered, recomputed: report })
    expect(check.ok).toBe(false)
    expect(check.diffs.join("\n")).toContain("metrics[0]")
  })

  it("对象键顺序不影响判定（完整规范 JSON 比对允许键序不同）", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    // 深拷贝后把**每一层对象的键顺序整体倒置**（数组保持原序：数组顺序有语义）
    const reorderKeys = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reorderKeys)
      if (value === null || typeof value !== "object") return value
      const entries = Object.entries(value as Record<string, unknown>).reverse()
      return Object.fromEntries(entries.map(([key, item]) => [key, reorderKeys(item)]))
    }
    const reordered = reorderKeys(JSON.parse(JSON.stringify(report))) as PlanMetricReportV1
    // 先确认键序真的变了（否则这条用例就是空的）
    expect(Object.keys(reordered as unknown as object)).not.toEqual(Object.keys(report as unknown as object))
    const check = verifyV3MetricReport({ supplied: reordered, recomputed: report })
    expect(check.ok).toBe(true)
    expect(check.diffs).toEqual([])
  })

  it("回归：嵌套 AUC / 置信区间数值被改也必须被抓（旧口径跳过嵌套结构）", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })

    // ① AUC 估计值（嵌套一层）
    const aucTampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    const auc = (aucTampered.metrics[0] as unknown as { auc: Record<string, unknown> }).auc
    auc.estimate = typeof auc.estimate === "number" ? auc.estimate + 0.25 : 0.25
    const aucCheck = verifyV3MetricReport({ supplied: aucTampered, recomputed: report })
    expect(aucCheck.ok).toBe(false)
    expect(aucCheck.diffs.join("\n")).toContain("metrics[0].auc.estimate")

    // ② 置信区间（嵌套两层：auc.clusterCi.lower）。保留原值、只把上下界各推开 0.5；
    //    无 CI（null）时伪造一个结构化的 —— 两种情况都必须被判为篡改。
    const ciTampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    const ci = (ciTampered.metrics[0] as unknown as { auc: Record<string, unknown> }).auc
    const existingCi = ci.clusterCi as Record<string, unknown> | null
    ci.clusterCi = {
      ...(existingCi ?? {}),
      lower: typeof existingCi?.lower === "number" ? existingCi.lower - 0.5 : 0.01,
      upper: typeof existingCi?.upper === "number" ? existingCi.upper + 0.5 : 0.99,
      level: typeof existingCi?.level === "number" ? existingCi.level : 0.95,
      replicates: typeof existingCi?.replicates === "number" ? existingCi.replicates : 200,
      clusters: typeof existingCi?.clusters === "number" ? existingCi.clusters : 3,
    }
    const ciCheck = verifyV3MetricReport({ supplied: ciTampered, recomputed: report })
    expect(ciCheck.ok).toBe(false)
    expect(ciCheck.diffs.join("\n")).toContain("metrics[0].auc.clusterCi")
  })

  it("回归：此前被跳过的结构（effectiveRank / coverage.perspectives / notes）也在比对面内", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })

    // ① 有效秩摘要（原实现整块跳过）
    const rankTampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    const rank = rankTampered.effectiveRank as unknown as Record<string, unknown>
    rank.constantMetricIds = ["tampered-metric"]
    const rankCheck = verifyV3MetricReport({ supplied: rankTampered, recomputed: report })
    expect(rankCheck.ok).toBe(false)
    expect(rankCheck.diffs.join("\n")).toContain("effectiveRank.constantMetricIds")

    // ② coverage.perspectives（原实现只比四个标量，漏掉这个数组）
    const perspectiveTampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    const coverage = perspectiveTampered.coverage as unknown as Record<string, unknown>
    coverage.perspectives = [...(coverage.perspectives as unknown[]), "omniscient"]
    const perspectiveCheck = verifyV3MetricReport({ supplied: perspectiveTampered, recomputed: report })
    expect(perspectiveCheck.ok).toBe(false)
    expect(perspectiveCheck.diffs.join("\n")).toContain("coverage.perspectives")

    // ③ notes（原实现完全没比）
    const notesTampered = JSON.parse(JSON.stringify(report)) as PlanMetricReportV1
    ;(notesTampered as unknown as { notes: string[] }).notes = [
      ...(notesTampered as unknown as { notes: string[] }).notes,
      "篡改进去的注记",
    ]
    const notesCheck = verifyV3MetricReport({ supplied: notesTampered, recomputed: report })
    expect(notesCheck.ok).toBe(false)
    expect(notesCheck.diffs.join("\n")).toContain("notes")
  })

  it("缺键与多余键都算篡改（present-absent 语义严格）", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })

    // ① 删键
    const missingKey = JSON.parse(JSON.stringify(report)) as unknown as Record<string, unknown>
    delete missingKey.notes
    const missingCheck = verifyV3MetricReport({ supplied: missingKey, recomputed: report })
    expect(missingCheck.ok).toBe(false)
    expect(missingCheck.diffs.join("\n")).toContain("notes")

    // ② 加键（注入）
    const extraKey = JSON.parse(JSON.stringify(report)) as unknown as Record<string, unknown>
    extraKey.smuggled = { claim: "自报通过" }
    const extraCheck = verifyV3MetricReport({ supplied: extraKey, recomputed: report })
    expect(extraCheck.ok).toBe(false)
    expect(extraCheck.diffs.join("\n")).toContain("smuggled")
  })

  it("重算报告不含自生成时钟键（所以完整比对无需排除项）", () => {
    // 排除项必须是**显式白名单**且当前为空：一旦哪天加了时钟键，这张表必须由引入者填写，
    // 否则完整比对会把它当篡改——本条用例把"没有时钟键"这件事钉成可执行事实。
    expect(V3_REPORT_VOLATILE_KEYS).toEqual([])
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    // 注意：`checkpoint.at` **不是**时钟键——它是边界快照的语义枚举（`round-end` /
    // `round-action-start`），确定且必须参与比对 ⇒ 只认真正的时钟键名，不认裸 `at`。
    const clockKeyPattern = /^(generatedAt|createdAt|computedAt|updatedAt|emittedAt|startedAt|finishedAt|generatedOn|createdOn|timestamp)$/i
    const hits: string[] = []
    const scan = (value: unknown, path: string, parentKey: string | null): void => {
      if (Array.isArray(value)) {
        value.forEach((item, index) => scan(item, `${path}[${index}]`, parentKey))
        return
      }
      if (value === null || typeof value !== "object") return
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const next = path === "" ? key : `${path}.${key}`
        // `PlanBoundaryCheckpoint.at` 是**切片点**（`"round-end"` / `"round-action-start"`），
        // 不是生成时钟：它的父键是 `checkpoint`，必须排除在时钟键判据之外。
        const isSliceCheckpointField = key === "at" && parentKey === "checkpoint"
        if (clockKeyPattern.test(key) && !isSliceCheckpointField) hits.push(next)
        scan(item, next, key)
      }
    }
    scan(report, "", null)
    expect(hits).toEqual([])
  })

  it("seedUse 只接受 evidence（V/H 口径直接拒）", () => {
    expect(() => produceV3MetricReport({
      records, metrics, round: 1, poolId: "V1", seedUse: "metric-confirmation",
    })).toThrow(/evidence/)
  })

  it("切片只取审核 records（metrics 方向来自重算报告）", () => {
    const report = produceV3MetricReport({ records, metrics, round: 1, poolId: "E1" })
    const { slices } = selectV3EvidenceSlices({ records, report })
    expect(slices.every((slice) => slice.rawSeed === 2001 || slice.rawSeed === 2002)).toBe(true)
  })
})

describe("loadV3EvolutionEvidence（冻结指标集 + id 子集；早退错误路径）", () => {
  const metricSet = {
    schema: "plan-metric-set/1",
    metrics: [metricOf("hp_r1"), metricOf("intent_cover_r1", { id: "intent_cover_r1" })],
  }

  function readTextOf(files: Record<string, unknown>) {
    return async (path: string): Promise<string | null> => {
      const key = Object.keys(files).find((candidate) => path.endsWith(candidate))
      return key === undefined ? null : JSON.stringify(files[key])
    }
  }

  it("指标集文件缺失 ⇒ errors（不静默给空报告）", async () => {
    const result = await loadV3EvolutionEvidence({
      runDirs: [], side: 0, round: 1, metricSetPath: "/cfg/metric-set.json",
      readText: async () => null,
    })
    expect(result.errors.join("\n")).toContain("指标集配置读取失败")
  })

  it("metricIds 指定不存在的 id ⇒ errors 点名（不忽略、不自动补全）", async () => {
    const result = await loadV3EvolutionEvidence({
      runDirs: [], side: 0, round: 1,
      metricSetPath: "/cfg/metric-set.json",
      metricIds: ["hp_r1", "not_a_metric"],
      readText: readTextOf({ "metric-set.json": metricSet }),
    })
    expect(result.errors.join("\n")).toContain("not_a_metric")
  })

  it("metricIds 含重复 id ⇒ errors", async () => {
    const result = await loadV3EvolutionEvidence({
      runDirs: [], side: 0, round: 1,
      metricSetPath: "/cfg/metric-set.json",
      metricIds: ["hp_r1", "hp_r1"],
      readText: readTextOf({ "metric-set.json": metricSet }),
    })
    expect(result.errors.join("\n")).toContain("重复 id")
  })

  it("seed-pools 缺该代证据池 ⇒ errors（E-only 判据）", async () => {
    const seedPools = {
      schema: "seed-pools/1",
      deriveVersion: 1,
      frozenAt: "2026-11-20T00:00:00.000Z",
      pools: [],
      rotation: [],
    }
    const result = await loadV3EvolutionEvidence({
      runDirs: [], side: 0, round: 1,
      metricSetPath: "/cfg/metric-set.json",
      seedPoolsPath: "/cfg/seed-pools.json",
      readText: readTextOf({ "metric-set.json": metricSet, "seed-pools.json": seedPools }),
    })
    // 空 pools 先被既有 seed-pools/1 schema 校验拦（判据同源），不进入 E_r 选择
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors.join("\n")).toContain("seed-pools/1")
  })
})

describe("keyCards 与 played/seen 语义（WP2 收紧口径）", () => {
  // 真实闭式表达式 DSL fixture：卡牌 defId 只出现在 **field 节点**的路径串里
  // （`fields.ts` 的白名单形态），没有 `card-def-id` 这样的节点（见 keyCardsOfMetricSet 注释）
  const fieldMetric = (id: string, field: string, overrides: Partial<PlanMetricV1> = {}): PlanMetricV1 =>
    metricOf(id, { expression: { kind: "field", field }, ...overrides })

  it("keyCardsOfMetricSet 从真实 DSL 的 field 路径取己方卡牌 defId", () => {
    expect(keyCardsOfMetricSet([fieldMetric("a", "hand.hasCard.311101")])).toEqual([311101])
    expect(keyCardsOfMetricSet([fieldMetric("a", "hand.has.311102")])).toEqual([311102])
    expect(keyCardsOfMetricSet([fieldMetric("a", "hand.311103.attached.201")])).toEqual([311103])
    expect(keyCardsOfMetricSet([fieldMetric("a", "self.cardPlayedThisTurn.311104")])).toEqual([311104])
    expect(keyCardsOfMetricSet([fieldMetric("a", "self.cardPlayedThisGame.311105")])).toEqual([311105])
    // 组合节点里也能挖到（compare / and）
    const composite = metricOf("composite", {
      expression: {
        kind: "and",
        operands: [
          { kind: "field", field: "hand.hasCard.311106" },
          { kind: "compare", op: ">=", left: { kind: "field", field: "dice.total" }, right: { kind: "literal", value: 2 } },
        ],
      } as unknown as PlanMetricV1["expression"],
    })
    expect(keyCardsOfMetricSet([composite])).toEqual([311106])
  })

  it("keyCardsOfMetricSet **不收**非己方卡牌语义的 defId（对手/状态/附着/技能）", () => {
    const cases: Array<[string, string]> = [
      ["opp.cardPlayedThisGame.311201", "对手打出的牌不是己方关键牌"],
      ["opp.hand.hasCardP.311202", "对手手牌估计不是己方关键牌"],
      ["opp.estimate.holdP.311203", "对手持有概率不是己方关键牌"],
      ["hand.attached.201", "附着实体 id 不是卡牌定义 id"],
      ["hand.countAttached.202", "附着实体 id 不是卡牌定义 id"],
      ["self.active.hasStatus.311204", "状态实体 id 不是卡牌"],
      ["self.canAfford.311205.withinTunings.2", "技能 defId 不是卡牌"],
      ["hand.count", "无 defId"],
    ]
    for (const [field, why] of cases) {
      expect(keyCardsOfMetricSet([fieldMetric("m", field)]), `${field}: ${why}`).toEqual([])
    }
  })

  it("旧实现的 {kind:'card-def-id'} 不是真实 AST 节点 ⇒ 不再被误认（回归）", () => {
    const phantom = metricOf("phantom", {
      expression: { kind: "card-def-id", id: 311101 } as unknown as PlanMetricV1["expression"],
    })
    expect(keyCardsOfMetricSet([phantom])).toEqual([])
  })

  it("无关键牌指标集 ⇒ 空集 + source=none（合法结果，不是错误；不产切片也不伪造）", () => {
    const resolution = resolveV3KeyCards({ metrics: [fieldMetric("hp_r1", "self.active.hp")] })
    expect(resolution.keyCards).toEqual([])
    expect(resolution.source).toBe("none")
  })

  it("优先级：显式清单 > 指标集 AST（两条生产路径：指标集 / 受审核计划）", () => {
    const plain = [fieldMetric("hp_r1", "self.active.hp")]
    // 显式清单压过指标集（explicit 只是程序化入口，未连 CLI）
    const viaExplicit = resolveV3KeyCards({
      metrics: [fieldMetric("hand_a", "hand.hasCard.311303")],
      explicitKeyCards: [311302],
    })
    expect(viaExplicit.keyCards).toEqual([311302])
    expect(viaExplicit.source).toBe("explicit")

    // 生产路径 1：已校验指标 AST 里的己方卡牌字段
    const metricsOnly = resolveV3KeyCards({ metrics: [fieldMetric("hand_a", "hand.hasCard.311303")] })
    expect(metricsOnly.keyCards).toEqual([311303])
    expect(metricsOnly.source).toBe("metric-set")

    // 生产路径 2：受审核 V2 计划（指标集不含牌时）
    const fromPlan = resolveV3KeyCards({
      metrics: plain,
      auditedPlans: [{ rules: [{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 311304 } }] }],
    })
    expect(fromPlan.keyCards).toEqual([311304])
    expect(fromPlan.source).toBe("audited-plan")
    // 指标集命中时不再看计划（先命中者胜）
    const metricsBeatPlan = resolveV3KeyCards({
      metrics: [fieldMetric("hand_a", "hand.hasCard.311303")],
      auditedPlans: [{ rules: [{ priority: 1, when: [], then: { action_case: "playCard", card_def_id: 311304 } }] }],
    })
    expect(metricsBeatPlan.source).toBe("metric-set")
  })

  it("指标集合法形态（indicator 包布尔 field）通过校验，且同一份已校验指标能取到关键牌", async () => {
    // `hand.hasCard.<id>` 是布尔字段 ⇒ 指标必须用 `indicator` 包成数值
    // （validatePlanMetric 的 metric-requires-number 判据）。装载路径现在按生产纪律
    // 要求声明 E 池，故这里只验「指标集校验通过 + 纯解析器在同一份指标上取到 defId」。
    const metricSet = {
      schema: "plan-metric-set/1",
      metrics: [metricOf("key_card_metric", {
        expression: {
          kind: "indicator",
          condition: { kind: "field", field: "hand.hasCard.311101" },
        } as unknown as PlanMetricV1["expression"],
      })],
    }
    const { validatePlanMetricSet } = await import("../metric-plan.js")
    const validated = validatePlanMetricSet(metricSet)
    expect(validated.issues).toEqual([])
    const resolution = resolveV3KeyCards({ metrics: validated.metricSet?.metrics ?? [] })
    expect(resolution.keyCards).toEqual([311101])
    expect(resolution.source).toBe("metric-set")
  })

  it("受审核 V2 计划的可执行关键牌门兜底（playCard 的 card_def_id + opening 换牌声明）", () => {
    const plain = [fieldMetric("hp_r1", "self.active.hp")]
    const plan = {
      version: "GamePlanV2",
      planId: "p",
      rules: [
        { priority: 1, when: [], then: { action_case: "playCard", card_def_id: 311401 } },
        // 非 playCard 的 then 不收（不可执行该牌）
        { priority: 2, when: [], then: { action_case: "useSkill", skill_def_id: 311999 } },
      ],
      phases: [{ phaseId: "action", rules: [{ priority: 3, when: [], then: { action_case: "playCard", card_def_id: 311402 } }] }],
      intents: [{ id: "setup", rules: [{ priority: 4, when: [], then: { action_case: "playCard", card_def_id: 311403 } }] }],
      opening: { mulligan: [{ keep: { cardDefId: 311404 }, toss: { cardDefId: 311405 } }] },
    }
    const resolution = resolveV3KeyCards({ metrics: plain, auditedPlans: [plan] })
    expect(resolution.keyCards).toEqual([311401, 311402, 311403, 311404, 311405])
    expect(resolution.source).toBe("audited-plan")
  })

  it("双座混合批次按 summary.perGame.planSide 读取 R1，绝不固定回退 side 0", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-r1-two-seats-"))
    try {
      for (const gameDir of ["game-0001", "game-0002", "game-0003", "game-0004"]) await mkdir(join(root, gameDir))
      const boundary = (side: 0 | 1, played: number, seen: number) => ({
        schema: "plan-boundary-snapshots/1",
        side,
        planId: "p",
        snapshots: [{
          round: 1,
          at: "round-end",
          side,
          stateSignature: `state-${side}`,
          sigHash: sigHashOf(`state-${side}`),
          runtime: {
            actionsTakenThisTurn: 1,
            gameFlags: [],
            turnFlags: [],
            lastActionCase: "declareEnd",
            skillUsedThisTurn: [],
            cardPlayedThisTurn: [],
            diceSpentThisTurn: 0,
            cardPlayedThisGame: { [played]: 1 },
            tuningsThisGame: 0,
            oppCardPlayedThisGame: {},
            ownHandObservation: {
              schema: "own-hand-observation/1",
              opening: [seen], mulliganDrawn: [], mulliganReturned: [], drawn: [], created: [],
              seenDefIds: [seen], complete: true, missingReasons: [], eventCount: 0,
            },
          },
          layers: [{ layer: "general", planId: "p", planVersion: "GamePlanV2", phaseId: null }],
        }],
      })
      const files = new Map<string, unknown>([
        [join(root, "game-0001", "plan_boundary_snapshots.json"), boundary(0, 311101, 311102)],
        [join(root, "game-0002", "plan_boundary_snapshots.json"), boundary(1, 322001, 322002)],
        [join(root, "game-0003", "plan_boundary_snapshots.json"), boundary(1, 333001, 333002)],
        [join(root, "game-0004", "plan_boundary_snapshots.json"), boundary(0, 311201, 311202)],
      ])
      const summary = { perGame: [
        { gameDir: "game-0001", planSide: 0 },
        { gameDir: "game-0002", planSide: 1 },
        { gameDir: "game-0004", planSide: 1 },
      ] }
      const observations = await readR1Observations({
        groups: [{ dir: root, summary }],
        side: 0,
        readText: async (path) => files.has(path) ? JSON.stringify(files.get(path)) : null,
      })
      const at = (gameDir: string) => observations.get(`${root.replace(/\\/g, "/")}\u0000${gameDir}`)!
      expect(at("game-0001").ownPlayedByDefId).toEqual({ "311101": 1 })
      expect(at("game-0001").ownHandObservedDefIds).toEqual([311102])
      expect(at("game-0002").ownPlayedByDefId).toEqual({ "322001": 1 })
      expect(at("game-0002").ownHandObservedDefIds).toEqual([322002])
      expect(at("game-0002").observationComplete).toBe(true)
      // summary 缺座位时，快照只有一个候选座位的才允许识别；不是回退 input.side=0。
      expect(at("game-0003").ownPlayedByDefId).toEqual({ "333001": 1 })
      // summary 说 planSide=1 而文件只有 side 0：保持不可判，不能错误读取 side 0。
      expect(at("game-0004").hasRuntime).toBe(false)
      expect(at("game-0004").ownPlayedByDefId).toEqual({})
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("played 与 seen 分标签渲染；观测不完整时「未见」恒 unknown，绝不 false", () => {
    const section = formatV3MetricPromptSection({
      report: produceV3MetricReport({ records: [], metrics: [metricOf("hp_r1")], round: 1, poolId: "E1" }),
      slices: [],
      publicEvents: [
        { kind: "own-key-card-played-r1", subject: "/runs/a/game-1:311101", status: "true", observationComplete: false, source: "r1-snapshot" },
        {
          kind: "own-key-card-seen-r1",
          subject: "/runs/a/game-1:311101",
          status: "unknown",
          observationComplete: false,
          source: "r1-snapshot",
          reason: "R1 观测不完整（只有公开打出/运行时读数）",
        },
      ],
      round: 1,
      poolId: "E1",
    })
    expect(section).toContain("PLAYED in R1")
    expect(section).toContain("played-evidence, NOT proof of \"seen\"")
    expect(section).toContain("SEEN in R1")
    expect(section).toContain("/runs/a/game-1: played=[311101] seen=[] false=[] unknown=[311101]")
    expect(section).toContain("unknownReasons: incomplete-r1-observation=1")
    expect(section).not.toContain("false=[311101]")
    expect(section).not.toContain("D:/")
    expect(section.split(/\r?\n/).filter((line) => line.includes("R1 观测不完整"))).toHaveLength(0)
  })

  it("观测完整时 seen 才允许 false（false 语义的唯一入口）", () => {
    const section = formatV3MetricPromptSection({
      report: produceV3MetricReport({ records: [], metrics: [metricOf("hp_r1")], round: 1, poolId: "E1" }),
      slices: [],
      publicEvents: [
        { kind: "own-key-card-seen-r1", subject: "/runs/a/game-2:311101", status: "false", observationComplete: true, source: "full-r1-observation" },
      ],
      round: 1,
      poolId: "E1",
    })
    expect(section).toContain("false=[311101]")
    expect(section).toContain("unknown=[]")
  })

  it("16 局 × 17 张关键牌按局聚合后小于 5KB，且完整保留 played/seen/false/unknown", () => {
    const ids = [312004, 322001, 322007, 322008, 322012, 323004, 330002, 331101, 331102, 331802, 332004, 332005, 332006, 332008, 333002, 333003, 333006]
    const publicEvents = Array.from({ length: 16 }, (_, game) => ids.flatMap((defId, index) => [
      ...(index < 4 ? [{ kind: "own-key-card-played-r1" as const, subject: `train/game-${String(game + 1).padStart(4, "0")}:${defId}`, status: "true" as const, observationComplete: false, source: "r1" }] : []),
      {
        kind: "own-key-card-seen-r1" as const,
        subject: `train/game-${String(game + 1).padStart(4, "0")}:${defId}`,
        status: index < 4 ? "true" as const : index === 4 ? "false" as const : "unknown" as const,
        observationComplete: index <= 4,
        source: "r1",
        ...(index > 4 ? { reason: "R1 观测不完整（unobserved-hand-change）" } : {}),
      },
    ])).flat()
    const section = formatV3MetricPromptSection({
      report: produceV3MetricReport({ records: [], metrics: [metricOf("hp_r1")], round: 1, poolId: "E1" }),
      slices: [], publicEvents, round: 1, poolId: "E1",
    })
    expect(Buffer.byteLength(section, "utf8")).toBeLessThanOrEqual(5000)
    expect(section).toContain("train/game-0002: played=[312004,322001,322007,322008]")
    expect(section).toContain("seen=[312004,322001,322007,322008]")
    expect(section).toContain("false=[322012]")
    expect(section).toContain("unknown=12")
    expect(section).toContain("keyCards=[312004,322001,322007,322008,322012,323004,330002,331101,331102,331802,332004,332005,332006,332008,333002,333003,333006]; unknown=N means keyCards-seen-false")
    expect(section).toContain("unknownReasons: incomplete-r1-observation=192")
    expect(section).not.toContain("D:/")
    expect(section.split(/\r?\n/).filter((line) => line.includes("unobserved-hand-change"))).toHaveLength(0)
  })
})

describe("joinV3Slices 多指标不丢失（每指标各自分桶）", () => {
  const labels = new Map([["/runs/g", "g"]])
  const noIntent = new Map<string, V3IntentReadingsByLayer>()

  it("同层多指标：每个指标各自一行、各自带自己的 R1/R2 值（不把 A 记成 B）", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r1", metricId: "sha-a1", expressionId: "e1", checkpoint: R1, value: 3 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r1", metricId: "sha-a2", expressionId: "e1", checkpoint: R2, value: 7 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r2", metricId: "sha-b1", expressionId: "e2", checkpoint: R1, value: 11 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r2", metricId: "sha-b2", expressionId: "e2", checkpoint: R2, value: 13 }),
      ],
      groupLabelByDir: labels,
      intentByGame: noIntent,
    })
    expect(rows).toHaveLength(2)
    const byId = new Map(rows.map((row) => [row.metricId, row]))
    const first = byId.get("m_r1")!
    const second = byId.get("m_r2")!
    expect(first.r1.value).toBe(3)
    expect(first.r2.value).toBe(7)
    expect(first.expressionId).toBe("e1")
    expect(second.r1.value).toBe(11)
    expect(second.r2.value).toBe(13)
    expect(second.expressionId).toBe("e2")
    // 行与格的 metricId 都是**预注册指标 id**（不是求值内容哈希）
    expect(second.r1.metricId).toBe("m_r2")
    expect(second.r2.metricId).toBe("m_r2")
    expect(second.r1.recordMetricId).toBe("sha-b1")
  })

  it("只有 R1 的指标：R2 落 missing（value null、原因明写），不被其它指标或 delta 顶替", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r1", checkpoint: R1, value: 3 }),
        // 另一个指标有 R2；不能让 m_r1 借到它
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r2", checkpoint: R1, value: 11 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_r2", checkpoint: R2, value: 13 }),
      ],
      groupLabelByDir: labels,
      intentByGame: noIntent,
    })
    const rowA = rows.find((row) => row.metricId === "m_r1")!
    expect(rowA.r2.status).toBe("missing")
    expect(rowA.r2.value).toBeNull()
    expect(rowA.status).toBe("missing")
    expect(rowA.missingReasons.join("\n")).toContain("缺 R2 round-action-start")
    const rowB = rows.find((row) => row.metricId === "m_r2")!
    expect(rowB.r2.value).toBe(13)
  })

  it("**delta 绝不顶 R2**：只有 deltaSlices 的指标 ⇒ R2 仍 missing，delta 如实进 otherSlices", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", id: "m_delta", checkpoint: R1, value: 3 }),
        recordOf({
          rawSeed: 2001, layer: "general", id: "m_delta", checkpoint: R1, value: 9,
          deltaSlices: [R1, R2],
        }),
      ],
      groupLabelByDir: labels,
      intentByGame: noIntent,
    })
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.r2.status).toBe("missing")
    expect(row.r2.value).toBeNull()
    expect(row.otherSlices).toHaveLength(1)
    expect(row.otherSlices[0]!.fromDelta).toBe(true)
    expect(row.otherSlices[0]!.value).toBe(9)
    expect(row.otherSlices[0]!.metricId).toBe("m_delta")
    // delta 值没有被写成 R2
    expect(row.r2.value).not.toBe(9)
  })

  it("其它检查点的记录不被吞掉：进 otherSlices 且保留真实 checkpoint", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", id: "m_x", checkpoint: R1, value: 3 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_x", checkpoint: { round: 3, at: "round-end" }, value: 5 }),
      ],
      groupLabelByDir: labels,
      intentByGame: noIntent,
    })
    const row = rows[0]!
    expect(row.otherSlices).toHaveLength(1)
    expect(row.otherSlices[0]!.checkpoint).toEqual({ round: 3, at: "round-end" })
    expect(row.otherSlices[0]!.value).toBe(5)
  })

  it("同层多指标共享同一表达式 ⇒ 同 expressionId 但各自 value 原样（配对留给消费侧）", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ rawSeed: 2001, layer: "general", id: "m_at_r1", expressionId: "same-expr", checkpoint: R1, value: 4 }),
        recordOf({ rawSeed: 2001, layer: "general", id: "m_at_r2", expressionId: "same-expr", checkpoint: R2, value: 6 }),
      ],
      groupLabelByDir: labels,
      intentByGame: noIntent,
    })
    expect(rows).toHaveLength(2)
    const r1Row = rows.find((row) => row.metricId === "m_at_r1")!
    const r2Row = rows.find((row) => row.metricId === "m_at_r2")!
    expect(r1Row.expressionId).toBe("same-expr")
    expect(r2Row.expressionId).toBe("same-expr")
    // 各自保留自己的值；R2 行的 r1 是 missing（不把 m_at_r1 的 4 填进来）
    expect(r1Row.r1.value).toBe(4)
    expect(r1Row.r2.status).toBe("missing")
    expect(r2Row.r1.status).toBe("missing")
    expect(r2Row.r2.value).toBe(6)
  })
})

describe("joinV3Slices 轮次纪律（R1/R2 不借 R3+，也不借相邻轮）", () => {
  const labels = new Map([["/runs/r", "r"]])

  function gameWithDeepRounds() {
    // 该层只记录了第 5 轮的转移（模拟"整局最后一条事件"落在第 5 轮）
    return new Map<string, V3IntentReadingsByLayer>([
      ["/runs/r\u0000game-2001", {
        byLayerRound: new Map([["general", new Map([[5, {
          intentId: "late-burst",
          transition: "edge" as never,
          from: "late-open",
          actions: 3,
          scriptEvent: "advance",
          scriptStep: 2,
          round: 5,
          turn: 1,
          phaseId: "action",
          hasIntentFields: true,
          layered: true,
        }]])]]),
        byLayer: new Map([["general", {
          intentId: "late-burst",
          transition: "edge" as never,
          from: "late-open",
          actions: 3,
          scriptEvent: "advance",
          scriptStep: 2,
          round: 5,
          turn: 1,
          phaseId: "action",
          hasIntentFields: true,
          layered: true,
        }]]),
        walkedIntentIds: ["late-burst", "late-open"],
        unattributedEntries: 0,
        hasIntentFields: true,
      }],
    ])
  }

  it("只有第 5 轮读数 ⇒ R1/R2 都 missing，绝不把第 5 轮贴到 R1/R2", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ runDir: "/runs/r", rawSeed: 2001, layer: "general", id: "m1", checkpoint: R1, value: 3 }),
        recordOf({ runDir: "/runs/r", rawSeed: 2001, layer: "general", id: "m1", checkpoint: R2, value: 7 }),
      ],
      groupLabelByDir: labels,
      intentByGame: gameWithDeepRounds(),
    })
    const row = rows[0]!
    expect(row.intentTransition).toBeNull()
    expect(row.r2IntentTransition).toBeNull()
    expect(row.status).toBe("missing")
    expect(row.missingReasons.join("\n")).toContain("不借第 1 轮或第 3 轮以后")
    // 分支覆盖仍是整局真实走过的（不因 R1/R2 看不到而缩水）
    expect(row.walkedIntentIds).toEqual(["late-burst", "late-open"])
  })

  it("R1 有读数、R2 无 ⇒ R1 挂上（带 round=1），R2 为 null（不拿 R1 顶）", () => {
    const rows = joinV3Slices({
      records: [
        recordOf({ runDir: "/runs/r", rawSeed: 2001, layer: "general", id: "m1", checkpoint: R1, value: 3 }),
        recordOf({ runDir: "/runs/r", rawSeed: 2001, layer: "general", id: "m1", checkpoint: R2, value: 7 }),
      ],
      groupLabelByDir: labels,
      intentByGame: new Map([["/runs/r\u0000game-2001", {
        byLayerRound: new Map([["general", new Map([[1, {
          intentId: "setup",
          transition: "entry" as never,
          from: null,
          actions: 2,
          scriptEvent: "advance",
          scriptStep: 1,
          round: 1,
          turn: 1,
          phaseId: "action",
          hasIntentFields: true,
          layered: true,
        }]])]]),
        byLayer: new Map(),
        walkedIntentIds: ["setup"],
        unattributedEntries: 0,
        hasIntentFields: true,
      }]]),
    })
    const row = rows[0]!
    expect(row.intentTransition).toMatchObject({ to: "setup", round: 1, phaseId: "action" })
    expect(row.r2IntentTransition).toBeNull()
    expect(row.r2ScriptEvent).toBeNull()
    expect(row.status).toBe("missing")
    expect(row.missingReasons.join("\n")).toContain("第 2 轮没有意图读数")
  })
})
