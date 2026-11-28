// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * P3-1 跨代聚合（机械层）：读各代 run 目录的 summary.json + harness.json，
 * 出 trend.json（每代一行：thenMiss/coverage/fallback/winRate/avgRounds 五指标
 * + issueHistogram + counters）与 trend.md（markdown 表格，渲染范式同
 * scripts/ops/render-game-log.ts）。只读机械层：无 LLM、无语义归因。
 *
 * 用法（gi-agent 包目录内）：
 *   gnx scripts/ops/aggregate-generations.ts <runRoot1> <runRoot2> ... --out <trend.json>
 *   （trend.md 落同目录；各代行序 = 命令行给定顺序，调用方控制代际顺序）
 *
 * 输入约定：
 * - summary.json：batch-runner 产物（winRate/avgRounds/avgCoverage/fallbackRate/
 *   perRuleThenMiss/perGame）；缺失即报错退出（无指标可聚合）。
 * - harness.json：agent-loop sidecar。探测顺序 harness.json → reflect.harness.json →
 *   目录内唯一 *.harness.json（portfolio 代是 reflect.harness.json，author/reflect
 *   legacy 是 <out>.harness.json）；缺失或为旧 schema（无 issueHistogram/counters，
 *   2026-09-05 前产物，整合稿 §3-6 口径断层）时按 0 处理并在 trend.json 标注
 *   harnessSchema: "legacy" | "none"。
 *
 * 指标口径（与 docs/oracle-free-harness-metrics.md 一致）：
 * - thenMiss = Σ perRuleThenMiss 各规则计数（死规则探针总量）；
 *   thenMissAvailability = Σ perRuleThenMissAvailability、thenMissPreviewFiltered =
 *   Σ perRuleThenMissPreviewFiltered（2026-09-13 thenMiss 三分；**旧产物缺字段按 0 计**
 *   并在 trend.md 口径行标注 legacy 口径断层——缺字段 ≠ 该代没有该类落空，见 §10.13①）；
 *   constraint-miss = thenMiss − thenMissAvailability − thenMissPreviewFiltered（逐代派生态，
 *   不单列一列：读表时相减即可）
 * - coverage = avgCoverage；fallback = fallbackRate（全方法口径）；winRate / avgRounds 直读
 * - issueHistogram / counters 直读 harness sidecar（P0-4 schema；cardFace/cardFaceFixed
 *   为 2026-09-08 卡面校核增量、repetition/repetitionFixed 为 2026-09-11 重复模式增量，
 *   旧产物缺字段按 0 计）
 * - sequence = issueHistogram.sequence（缺则回落 counters.sequence：HarnessStats 里两者
 *   恒同值，见 agent-loop.ts）、sequenceFixed = counters.sequenceFixed，为 2026-09-15
 *   旗标链探针（fields-lint 第 6 类 kind="sequence"）增量；**2026-09-15 前的 run 无此字段
 *   按 0 计**并在 trend.md 口径行 / harness 列标注 legacy 断层（见 missingSequenceFields，
 *   0 不可读作"该代无此类问题"）
 * - zeroChainPlans = counters.zeroChainPlans、landedOpsWithoutFinal = 顶层同名字段，为
 *   **2026-09-15 第六轮（items ②/④）**增量：前者 = 定稿产物中旗标链数为 0 的树计数
 *   （与 issueHistogram.sequence 的分工 = **坏链探针计数** vs **产物无链计数**——设施没被
 *   使用 ≠ 设施没发现问题），后者 = 「落盘但未定稿」的已合并 patch op 总数（terminatedBy
 *   = "final" 恒 0）。**本轮之前的 run 无此两键按 0 计**并同样进 missingSequenceFields
 *   （文案 vintage 与 2026-09-15 探针字段分开标注，0 = 缺数据）
 * - **不含 subsetPairs 列**（2026-09-13 明确不做）：P1b 跨 scope 真子集对数只在
 *   `plan:pattern-stats` 报告与 `<plan>.harness.json` 之外的计划产物里存在——harness
 *   sidecar（HarnessStats）没有该字段，按 run 目录聚合的 trend 无从取数；要跨代看
 *   该指标须跑 plan:pattern-stats 并读其 report.json 的 buckets/rollups 层。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { resolve, join, dirname } from "node:path"

interface HarnessJson {
  issueHistogram?: { deadRule?: number; format?: number; closedSet?: number; lint?: number; cardFace?: number; repetition?: number; sequence?: number; patchRejected?: number }
  counters?: { lintFindings?: number; droppedAttempts?: number; totalAttempts?: number; cardFaceFixed?: number; repetition?: number; repetitionFixed?: number; sequence?: number; sequenceFixed?: number; zeroChainPlans?: number }
  /** 顶层「落盘但未定稿」的 op 总数（2026-09-15 第六轮 items ④ 增量） */
  landedOpsWithoutFinal?: number
  [key: string]: unknown
}

/** P0-4 后的 issueHistogram / counters 形状（旧产物缺字段按 0 补齐；cardFace/cardFaceFixed 为 2026-09-08 增量，repetition/repetitionFixed 为 2026-09-11 增量，sequence/sequenceFixed 为 2026-09-15 增量，zeroChainPlans 为 2026-09-15 第六轮增量） */
interface IssueHistogram {
  deadRule: number
  format: number
  closedSet: number
  lint: number
  cardFace: number
  repetition: number
  sequence: number
  patchRejected: number
}

interface Counters {
  lintFindings: number
  droppedAttempts: number
  totalAttempts: number
  cardFaceFixed: number
  repetition: number
  repetitionFixed: number
  sequence: number
  sequenceFixed: number
  /**
   * 定稿产物中旗标链数为 0 的树计数（2026-09-15 第六轮 items ②；见 HarnessStats.counters）。
   * 与 `issueHistogram.sequence` 的分工：sequence = **坏链探针计数**，本列 = **产物无链计数**
   * ——「设施没被使用 ≠ 设施没发现问题」，两列须并读。
   */
  zeroChainPlans: number
}

interface GenerationRow {
  /** 代标识 = run 目录 basename（如 metric-r1 / r0-evidence-vs-hongniu） */
  generation: string
  dir: string
  summaryFile: string
  /** 实际采用的 harness sidecar 文件名；null = 目录内无 harness 产物 */
  harnessFile: string | null
  /** "p04" = 含 issueHistogram/counters 的新 schema；"legacy" = 旧 schema；"none" = 无文件 */
  harnessSchema: "p04" | "legacy" | "none"
  games: number
  wins: number
  losses: number
  draws: number
  winRate: number
  avgRounds: number
  coverage: number
  fallback: number
  /** Σ perRuleThenMiss（thenMiss 总量） */
  thenMiss: number
  /** Σ perRuleThenMissAvailability（availability 子集；缺字段按 0 计，见 missingThenMissFields） */
  thenMissAvailability: number
  /** Σ perRuleThenMissPreviewFiltered（preview-filtered 子集；缺字段按 0 计） */
  thenMissPreviewFiltered: number
  /**
   * 该代 summary.json **缺失**的 thenMiss 子集字段名（`[]` = 齐全）。
   * - 两个都缺（长度 2）= 2026-09-13 之前的 legacy 产物：两列的 0 是"缺数据"而非
   *   "无该类落空"（§10.13① 的解释边界）；
   * - 恰缺一个（长度 1）= 中间产物（如 `output/compression-ab2-20260913` 的
   *   d0/d1 代只有 availability、没有 preview-filtered）：被缺的那一列按 0 计，
   *   同样不可读作"没有该类落空"。
   * trend.md 的口径行按缺失情况分别标注。
   */
  missingThenMissFields: string[]
  /**
   * 该代 harness sidecar **缺失**的 2026-09-15 增量字段名（`[]` = 齐全）。两个 vintage 混装
   * 在同一清单里（都按 legacy 标注），但文案口径不同：
   * - **旗标链探针 vintage（2026-09-15 前产物缺）**：`"issueHistogram.sequence"`
   *   （`issueHistogram.sequence` 与 `counters.sequence` 都缺——HarnessStats 里两者恒同值，
   *   任一存在即视为有读数）、`"counters.sequenceFixed"`；
   * - **第六轮计数扩展 vintage（2026-09-15 第六轮 items ②/④ 前的产物缺）**：
   *   `"counters.zeroChainPlans"`、`"landedOpsWithoutFinal"`（顶层键）。
   * 被缺的列按 0 计，是"缺数据"而非"该代无此类问题"（口径断层，见
   * docs/oracle-free-harness-metrics.md §11）。trend.md 的口径行与 harness 列按缺失情况标注。
   */
  missingSequenceFields: string[]
  /**
   * 「落盘但未定稿」的已合并 patch op 总数（2026-09-15 第六轮 items ④；HarnessStats 顶层键）。
   * 缺字段按 0 计并进 missingSequenceFields（该 0 是缺数据）。
   */
  landedOpsWithoutFinal: number
  perRuleThenMiss: Record<string, number>
  issueHistogram: IssueHistogram
  counters: Counters
}

interface TrendJson {
  generatedAt: string
  /** 命令行给定的各代 run 根目录（原序） */
  sources: string[]
  generations: GenerationRow[]
}

function zeroHistogram(): IssueHistogram {
  return { deadRule: 0, format: 0, closedSet: 0, lint: 0, cardFace: 0, repetition: 0, sequence: 0, patchRejected: 0 }
}

function zeroCounters(): Counters {
  return { lintFindings: 0, droppedAttempts: 0, totalAttempts: 0, cardFaceFixed: 0, repetition: 0, repetitionFixed: 0, sequence: 0, sequenceFixed: 0, zeroChainPlans: 0 }
}

/** 旗标链探针 vintage 的两键（2026-09-15 探针落地前的产物缺） */
const SEQUENCE_PROBE_FIELDS: readonly string[] = ["issueHistogram.sequence", "counters.sequenceFixed"]
/** 第六轮计数扩展 vintage 的两键（2026-09-15 第六轮 items ②/④ 前的产物缺） */
const ROUND6_COUNT_FIELDS: readonly string[] = ["counters.zeroChainPlans", "landedOpsWithoutFinal"]
/** missing 清单 → 列短名（trend.md 行内标注 / 断层行用） */
const FIELD_SHORT: Record<string, string> = {
  "issueHistogram.sequence": "sequence",
  "counters.sequenceFixed": "sequenceFixed",
  "counters.zeroChainPlans": "zeroChainPlans",
  "landedOpsWithoutFinal": "landedOpsWithoutFinal",
}

function parseArgs(argv: string[]): { runDirs: string[]; out: string } {
  const positional: string[] = []
  let out = ""
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--out") out = argv[++i] ?? ""
    else if (a.startsWith("--")) throw new Error(`Unknown flag: ${a}`)
    else positional.push(a)
  }
  if (positional.length < 1 || !out) {
    throw new Error("Usage: aggregate-generations.ts <runRoot1> <runRoot2> ... --out <trend.json>")
  }
  return { runDirs: positional, out }
}

/** harness sidecar 探测：harness.json → reflect.harness.json → 唯一 *.harness.json */
function findHarnessFile(dir: string): string | null {
  for (const name of ["harness.json", "reflect.harness.json"]) {
    if (existsSync(join(dir, name))) return name
  }
  const matches = readdirSync(dir).filter((n) => n.endsWith(".harness.json")).sort()
  if (matches.length === 1) return matches[0]
  if (matches.length > 1) {
    console.warn(`[warn] ${dir} 内有 ${matches.length} 个 *.harness.json，采用 ${matches[0]}（其余忽略）`)
    return matches[0]
  }
  return null
}

function readSummary(dir: string): { summary: Record<string, unknown>; file: string } {
  const file = join(dir, "summary.json")
  if (!existsSync(file)) {
    console.error(`[fail] ${dir} 缺 summary.json（batch-runner 产物）——无指标可聚合`)
    process.exit(1)
  }
  return { summary: JSON.parse(readFileSync(file, "utf-8")) as Record<string, unknown>, file }
}

function readHarness(dir: string): { harness: HarnessJson | null; file: string | null; schema: "p04" | "legacy" | "none" } {
  const name = findHarnessFile(dir)
  if (name === null) return { harness: null, file: null, schema: "none" }
  const harness = JSON.parse(readFileSync(join(dir, name), "utf-8")) as HarnessJson
  const schema = harness.issueHistogram !== undefined || harness.counters !== undefined ? "p04" : "legacy"
  if (schema === "legacy") {
    console.warn(`[warn] ${join(dir, name)} 为旧 schema（无 issueHistogram/counters）——直方图/counters 按 0 计（2026-09-05 前产物）`)
  }
  return { harness, file: name, schema }
}

function sumValues(record: unknown): number {
  if (!record || typeof record !== "object" || Array.isArray(record)) return 0
  return Object.values(record as Record<string, unknown>).reduce((s, v) => s + (typeof v === "number" ? v : 0), 0)
}

/** 逐键数字过滤（缺字段 / 非数字项按 0 丢弃；与 thenMiss 同口径） */
function numericRecord(record: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (record && typeof record === "object" && !Array.isArray(record)) {
    for (const [k, v] of Object.entries(record as Record<string, unknown>)) {
      if (typeof v === "number") out[k] = v
    }
  }
  return out
}

function numberOf(summary: Record<string, unknown>, key: string): number {
  const v = summary[key]
  return typeof v === "number" ? v : 0
}

function buildRow(dir: string): GenerationRow {
  const { summary, file: summaryFile } = readSummary(dir)
  const { harness, file: harnessFile, schema } = readHarness(dir)
  const perRuleThenMiss = numericRecord(summary.perRuleThenMiss)
  // thenMiss 三分（2026-09-13）：availability / preview-filtered 逐键求和；
  // 两个字段都不存在 = legacy 产物（无子集数据，0 是缺数据而非"无此类落空"）。
  const perRuleThenMissAvailability = numericRecord(summary.perRuleThenMissAvailability)
  const perRuleThenMissPreviewFiltered = numericRecord(summary.perRuleThenMissPreviewFiltered)
  // 缺失字段清单（0/2 = legacy 产物；1 = 中间产物，见 GenerationRow.missingThenMissFields）
  const missingThenMissFields: string[] = []
  if (summary.perRuleThenMissAvailability === undefined) missingThenMissFields.push("perRuleThenMissAvailability")
  if (summary.perRuleThenMissPreviewFiltered === undefined) missingThenMissFields.push("perRuleThenMissPreviewFiltered")
  if (missingThenMissFields.length === 2) {
    console.warn(`[warn] ${dir} 的 summary.json 无 thenMiss 子集字段（${missingThenMissFields.join(" / ")}）——availability/preview-filtered 两列按 0 计，属 legacy 口径（不能读作"没有该类落空"，见 metrics §10.13①）`)
  } else if (missingThenMissFields.length === 1) {
    console.warn(`[warn] ${dir} 的 summary.json 缺 thenMiss 子集字段 ${missingThenMissFields[0]}（中间产物）——该列按 0 计，不能读作"没有该类落空"（见 metrics §10.13①）`)
  }
  // sequence（2026-09-15 旗标链探针）：取数同 repetition——issueHistogram.sequence 为主、
  // counters.sequence 为等价备用源（agent-loop 里两者恒同值）。两者都缺 = 2026-09-15 前产物。
  const rawSequence = harness?.issueHistogram?.sequence ?? harness?.counters?.sequence
  const rawSequenceFixed = harness?.counters?.sequenceFixed
  const issueHistogram: IssueHistogram = { ...zeroHistogram(), ...(harness?.issueHistogram ?? {}) }
  if (rawSequence !== undefined) issueHistogram.sequence = rawSequence
  const counters: Counters = { ...zeroCounters(), ...(harness?.counters ?? {}) }
  // 第六轮计数扩展（2026-09-15 items ②/④）：zeroChainPlans（counters 内）/ landedOpsWithoutFinal（顶层）。
  // 缺字段（本轮之前的产物）→ 该列 0 + missingSequenceFields legacy 标注（与 sequence vintage 同一清单、
  // 文案口径分开：sequence 是"探针落地前"，这两个键是"本轮计数扩展前"）。
  const rawZeroChainPlans = harness?.counters?.zeroChainPlans
  const rawLandedOpsWithoutFinal = harness?.landedOpsWithoutFinal
  const missingSequenceFields: string[] = []
  if (rawSequence === undefined) missingSequenceFields.push("issueHistogram.sequence")
  if (rawSequenceFixed === undefined) missingSequenceFields.push("counters.sequenceFixed")
  if (rawZeroChainPlans === undefined) missingSequenceFields.push("counters.zeroChainPlans")
  if (rawLandedOpsWithoutFinal === undefined) missingSequenceFields.push("landedOpsWithoutFinal")
  const missingProbe = missingSequenceFields.filter((f) => SEQUENCE_PROBE_FIELDS.includes(f))
  const missingRound6 = missingSequenceFields.filter((f) => ROUND6_COUNT_FIELDS.includes(f))
  if (missingProbe.length > 0) {
    console.warn(`[warn] ${dir} 的 harness sidecar 无 sequence 字段（${missingProbe.join(" / ")}，2026-09-15 旗标链探针落地前产物）——sequence/sequenceFixed 两列按 0 计，属 legacy 口径（不能读作"该代无此类问题"，见 metrics §11）`)
  }
  if (missingRound6.length > 0) {
    console.warn(`[warn] ${dir} 的 harness sidecar 无第六轮计数扩展字段（${missingRound6.join(" / ")}，2026-09-15 第六轮 items ②/④ 前产物）——zeroChainPlans/landedOpsWithoutFinal 两列按 0 计，属 legacy 口径（不能读作"该代无零链产物 / 无零确认落盘 op"，见 metrics §11）`)
  }
  return {
    generation: dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir,
    dir,
    summaryFile,
    harnessFile,
    harnessSchema: schema,
    games: numberOf(summary, "games"),
    wins: numberOf(summary, "wins"),
    losses: numberOf(summary, "losses"),
    draws: numberOf(summary, "draws"),
    winRate: numberOf(summary, "winRate"),
    avgRounds: numberOf(summary, "avgRounds"),
    coverage: numberOf(summary, "avgCoverage"),
    fallback: numberOf(summary, "fallbackRate"),
    thenMiss: sumValues(perRuleThenMiss),
    thenMissAvailability: sumValues(perRuleThenMissAvailability),
    thenMissPreviewFiltered: sumValues(perRuleThenMissPreviewFiltered),
    missingThenMissFields,
    missingSequenceFields,
    landedOpsWithoutFinal: rawLandedOpsWithoutFinal ?? 0,
    perRuleThenMiss,
    issueHistogram,
    counters,
  }
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`
}

/**
 * harness 列的 2026-09-15 增量缺失标注（照 thenMiss 的列内标注形态）：两个 vintage 各出一段括号——
 * 旗标链探针（sequence/sequenceFixed）与第六轮计数扩展（zeroChainPlans/landedOpsWithoutFinal）。
 * 全缺 = 该 vintage 的 legacy 断层、缺一 = 只标缺的那个；`[]` = 无标注。
 */
function sequenceNote(g: GenerationRow): string {
  const parts: string[] = []
  const probeMissing = g.missingSequenceFields.filter((f) => SEQUENCE_PROBE_FIELDS.includes(f))
  const round6Missing = g.missingSequenceFields.filter((f) => ROUND6_COUNT_FIELDS.includes(f))
  if (probeMissing.length === SEQUENCE_PROBE_FIELDS.length) parts.push("legacy sequence")
  else if (probeMissing.length === 1) parts.push(`sequence 缺 ${FIELD_SHORT[probeMissing[0]!]}`)
  if (round6Missing.length === ROUND6_COUNT_FIELDS.length) parts.push("legacy 计数扩展")
  else if (round6Missing.length === 1) parts.push(`缺 ${FIELD_SHORT[round6Missing[0]!]}`)
  return parts.map((p) => `（${p}）`).join("")
}

function trendMarkdown(trend: TrendJson): string {
  const out: string[] = []
  out.push(`# 跨代趋势（机械层聚合，P3-1）`)
  out.push("")
  out.push(`- generatedAt: ${trend.generatedAt}`)
  out.push(`- sources: ${trend.sources.join(", ")}`)
  out.push(`- 口径：coverage/fallback = batch summary 全方法口径；thenMiss = Σ perRuleThenMiss（总量），thenMissAvail/thenMissPF = Σ perRuleThenMissAvailability/-PreviewFiltered 子集（2026-09-13 thenMiss 三分），constraint-miss = thenMiss − thenMissAvail − thenMissPF（表中未单列，读表相减）；issueHistogram/counters 来自 harness sidecar（P0-4 schema；cardFace/cardFaceFixed 2026-09-08、repetition/repetitionFixed 2026-09-11、sequence/sequenceFixed 2026-09-15、zeroChainPlans/landedOpsWithoutFinal 2026-09-15 第六轮增量列；legacy 产物按 0 计）`)
  out.push(`- sequence/sequenceFixed = fields-lint 第 6 类（旗标链探针：写而无读/读侧稀释/正反读对/饱和闸 setup/orphan）的累计与修复计数；2026-09-15 前的 run 无此字段按 0（legacy 断层，不读作"该代无此类问题"）`)
  out.push(`- zeroChainPlans = **定稿产物中旗标链数为 0 的树计数**（Σ counters.zeroChainPlans；author=1 棵 / reflect 单树=1 棵 / portfolio=general+各 single）；landedOpsWithoutFinal = **「落盘但未定稿」的已合并 patch op 总数**（顶层键 Σ；terminatedBy=final 恒 0）。两者**均为 2026-09-15 第六轮（items ②/④）新增键**，此前的 run 无此字段按 0（legacy 断层：0 是缺数据，不读作"该代无零链产物 / 无零确认落盘 op"）`)
  out.push(`- ⚠️ zeroChainPlans 与 issueHistogram.sequence **语义分工**（勿互相解释）：sequence = **坏链探针计数**（设施被写坏了多少次），zeroChainPlans = **产物无链计数**（设施没被使用）——「设施没被使用 ≠ 设施没发现问题」。sequence=0 且 zeroChainPlans=树数 = 该代整代未启用序列设施（能力/提示词层问题，不是链质量信号）；反过来 sequence>0 而有链树占比高 = 设施在用但写坏了`)
  // generation 名 = run 目录 basename（可能重名，如两臂各有 r0）→ 附上级目录区分
  const label = (dir: string) => dir.split(/[\\/]/).filter(Boolean).slice(-2).join("/")
  const legacyGens = trend.generations.filter((g) => g.missingThenMissFields.length === 2)
  if (legacyGens.length > 0) {
    out.push(`- ⚠️ legacy thenMiss 口径断层：${legacyGens.map((g) => label(g.dir)).join(", ")} 的 summary.json **无任何** thenMiss 子集字段——该两列 0 是**缺数据**，不能读作"该代没有 availability / preview-filtered 落空"（要分类须用新代码同 config 重跑，见 docs/oracle-free-harness-metrics.md §10.13①）`)
  }
  const partialGens = trend.generations.filter((g) => g.missingThenMissFields.length === 1)
  if (partialGens.length > 0) {
    out.push(`- ⚠️ thenMiss 子集字段不全（中间产物）：${partialGens.map((g) => `${label(g.dir)} 缺 ${g.missingThenMissFields[0]}`).join("；")}——被缺的那一列按 0 计，同样不能读作"没有该类落空"（同 §10.13①）`)
  }
  const missingSequenceGens = trend.generations.filter((g) => g.missingSequenceFields.some((f) => SEQUENCE_PROBE_FIELDS.includes(f)))
  if (missingSequenceGens.length > 0) {
    out.push(`- ⚠️ legacy sequence 口径断层：${missingSequenceGens.map((g) => `${label(g.dir)} 缺 ${g.missingSequenceFields.filter((f) => SEQUENCE_PROBE_FIELDS.includes(f)).join(" + ")}`).join("；")}——该列的 0 是**缺数据**（2026-09-15 旗标链探针落地前的 harness sidecar 不落此字段），不能读作"该代无此类问题"；要读数须用新代码同 config 重跑（见 docs/oracle-free-harness-metrics.md §11）`)
  }
  const missingRound6Gens = trend.generations.filter((g) => g.missingSequenceFields.some((f) => ROUND6_COUNT_FIELDS.includes(f)))
  if (missingRound6Gens.length > 0) {
    out.push(`- ⚠️ legacy 计数扩展口径断层（本轮 = 2026-09-15 第六轮 items ②/④）：${missingRound6Gens.map((g) => `${label(g.dir)} 缺 ${g.missingSequenceFields.filter((f) => ROUND6_COUNT_FIELDS.includes(f)).join(" + ")}`).join("；")}——zeroChainPlans/landedOpsWithoutFinal 是本轮**新增键**，此前的 harness sidecar 不落它们，故两列的 0 是**缺数据**（不是"该代无零链产物"、也不是"该代没有零确认落盘的 patch op"）；要读数须用新代码同 config 重跑（见 docs/oracle-free-harness-metrics.md §11）`)
  }
  out.push(`- subsetPairs（P1b 跨 scope 真子集对数）**不在此表**：harness sidecar 无该字段，跨代读法见 plan:pattern-stats 的 report.json / report.md（口径 §12）`)
  out.push("")
  out.push("| generation | N | winRate | avgRounds | coverage | fallback | thenMiss | thenMissAvail | thenMissPF | deadRule | format | closedSet | lint | cardFace | repetition | sequence | patchRejected | lintFindings | cardFaceFixed | repetitionFixed | sequenceFixed | zeroChainPlans | landedOpsWithoutFinal | dropped | attempts | harness |")
  out.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|")
  for (const g of trend.generations) {
    out.push(
      `| ${g.generation} | ${g.games} | ${pct(g.winRate)} | ${g.avgRounds.toFixed(1)} | ${pct(g.coverage)} | ${pct(g.fallback)} | ${g.thenMiss}`
      + ` | ${g.thenMissAvailability} | ${g.thenMissPreviewFiltered}`
      + ` | ${g.issueHistogram.deadRule} | ${g.issueHistogram.format} | ${g.issueHistogram.closedSet} | ${g.issueHistogram.lint} | ${g.issueHistogram.cardFace} | ${g.issueHistogram.repetition} | ${g.issueHistogram.sequence} | ${g.issueHistogram.patchRejected}`
      + ` | ${g.counters.lintFindings} | ${g.counters.cardFaceFixed} | ${g.counters.repetitionFixed} | ${g.counters.sequenceFixed} | ${g.counters.zeroChainPlans} | ${g.landedOpsWithoutFinal} | ${g.counters.droppedAttempts} | ${g.counters.totalAttempts} | ${g.harnessSchema}${g.missingThenMissFields.length === 2 ? "（legacy thenMiss）" : g.missingThenMissFields.length === 1 ? `（thenMiss 子集缺 ${g.missingThenMissFields[0] === "perRuleThenMissAvailability" ? "availability" : "preview-filtered"}）` : ""}${sequenceNote(g)} |`,
    )
  }
  out.push("")
  return out.join("\n")
}

/** 纯装配（无落盘副作用，供 CLI 与单测复用）：各代行序 = 给定 run 目录顺序 */
export function buildTrend(runDirs: string[]): TrendJson {
  const rows = runDirs.map((d) => buildRow(resolve(d)))
  return {
    generatedAt: new Date().toISOString(),
    sources: runDirs.map((d) => resolve(d)),
    generations: rows,
  }
}

/** 落盘 trend.json + trend.md（md 路径 = out 的 `.json` 后缀换 `.md`） */
export function writeTrend(trend: TrendJson, outPath: string): { jsonPath: string; mdPath: string } {
  const jsonPath = resolve(outPath)
  mkdirSync(dirname(jsonPath), { recursive: true })
  writeFileSync(jsonPath, `${JSON.stringify(trend, null, 2)}\n`, "utf-8")
  const mdPath = jsonPath.replace(/\.json$/, ".md")
  writeFileSync(mdPath, trendMarkdown(trend), "utf-8")
  return { jsonPath, mdPath }
}

function main(): void {
  const { runDirs, out } = parseArgs(process.argv.slice(2))
  const trend = buildTrend(runDirs)
  const { jsonPath, mdPath } = writeTrend(trend, out)
  console.error(`[aggregate-generations] ${trend.generations.length} 代 → ${jsonPath} + ${mdPath}`)
}

// 仅在直接执行本文件时跑 CLI（被单测 import 时不执行）。`import.meta.main` 由
// Bun / Node ≥ 20.11 提供；旧运行时回落 argv[1] 比对（形态同 mcts/cli/run-ismcts-self-play.ts）。
const isMainModule =
  typeof (import.meta as { main?: boolean }).main === "boolean"
    ? (import.meta as { main: boolean }).main
    : (() => {
        try {
          const argv1 = process.argv[1]
          if (!argv1) return false
          const here = new URL(import.meta.url).pathname
          // Windows 盘符路径的前导斜杠归一
          const norm = (p: string) => p.replace(/^\/([A-Za-z]:)/, "$1")
          return norm(here) === norm(argv1.replace(/\\/g, "/"))
        } catch {
          return false
        }
      })()

if (isMainModule) main()

export { buildRow, trendMarkdown, parseArgs, findHarnessFile }
export type { GenerationRow, TrendJson, IssueHistogram, Counters }

