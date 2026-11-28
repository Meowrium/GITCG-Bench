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
 * plan:pattern-stats — 离线扫描 GamePlanV1 语料的重复模式统计（设计文档
 * docs/plans/2026-09-11-pattern-stats-and-compression-prompt.md §2.4）。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm run plan:pattern-stats <dir...> --out <report.json>   # report.md 落同目录
 *
 * 流程：
 * ① **发现**：递归找 `version === "GamePlanV1"` 的 JSON；按后缀排除旁档
 *    （`*.harness.json` / `.reflection.json` / `.replay-report.json` /
 *    `*.anchor.json` / `*.anchor-assertions.json` / `*.alternates.json` /
 *    `*.candidate-review.json` / `*.prompt.txt` / `*.transcript.jsonl` +
 *    `summary*` / `results*` / `portfolio*` / `tournament*` / `plan_trace*` /
 *    `game_state_log*` / `plan_eval*`；这些即便被解析也过不了 version 闸，
 *    排除只为省掉 1GB 级 state log 的读盘）。
 * ② **去重**：按 planId 全局去重（同一棵树被多处归档只计一次；不去重会把重复率
 *    从 77.9% 虚高到 91.2%——设计文档 §2.4）。
 * ③ **分桶**：按相对路径解析 (dataset, run, model, arm, deck, round)。四种形态
 *    （anchor-exp / plan-oneshot portfolios / baseline 归档）+ 2026-09-13 新增的
 *    **flat-plans**（`…/plans/<label>.r<N>.json`：父目录名 = `plans`，model/arm 未知，
 *    按哨兵 `(unknown)` / `(flat)` 归桶）；解析不出的进 `unbucketed` 桶，不丢数据。
 *    dataset = 扫描根的 basename。
 * ④ **聚合**：每桶输出 §2.1 各指标的**总量 + 均值/比率**；另出 dataset 行、
 *    (dataset,form) 行、(dataset,model,arm) 行。跨代对齐键 = (dataset, model, arm,
 *    deck)，round 为桶内序号（不同 deck 的 r0 不是同一时间点），附 **P7 保留率**
 *    （相邻代 distinct ruleKey 交集 / 新一代 distinct 数）。
 * ⑤ **旗标链探针**（2026-09-15）：每桶另求和 pattern-stats.ts 的 `sequenceChains`
 *    （旗标写/读侧、flagChains、(setup,reader) 配对、dead-end / orphan / anyOf 稀释 /
 *    正反读对 / 能量饱和闸 setup），并计 `zeroChainTrees`（该桶内 flagChains === 0 的
 *    树数）。report.json 的 perTree 逐树平铺这些字段；report.md 在聚合表后单出一节
 *    「Sequence chains」。**向后兼容**：旧消费侧对这些键按缺字段 = 0 读。
 *
 * 口径护栏（同时写进 report.md 头部）：臂不池化（anchor/ctrl 等 arm 分列，不出跨 arm
 * 合并行）；单代桶不进跨代表（只有一个 round 的 (dataset,model,arm,deck) 出
 * retention=[]）；每桶树数 <10 标注"形态示例，不做跨模型结论"。
 *
 * 授权边界：只读输入目录、只写 --out（report.json + 同目录 report.md），
 * 与 plan:organize-export 同口径。
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, extname, join, relative, resolve } from "node:path"
import { collectPlanPatternStats, ruleKeyOf } from "../pattern-stats.js"
import type { PlanPatternStats } from "../pattern-stats.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
// 路径 → 桶解析（纯函数，2026-09-13 从本文件抽到 cli/pattern-bucket.ts 以便单测；
// CLI 顶部 main() 不可 import，抽出的模块可被 vitest 直接钉住）
import { bucketKey, parseBucket, type Bucket } from "./pattern-bucket.js"
// 聚合层纯函数（2026-09-15 抽出；含旗标链探针的求和列与 zeroChainTrees，可单测）
import { addMetrics, mergeInto, view, zeroMetrics, type Metrics, type MetricsView } from "./pattern-metrics.js"

interface Args {
  dirs: string[]
  out: string
}

function parseArgs(argv: string[]): Args {
  const dirs: string[] = []
  let out = ""
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--out") {
      out = argv[++i] ?? ""
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}`)
    } else {
      dirs.push(a)
    }
  }
  if (dirs.length === 0 || out === "") {
    throw new Error("用法：pnpm run plan:pattern-stats <dir...> --out <report.json>")
  }
  return { dirs, out }
}

// ── 发现 ────────────────────────────────────────────────────────────────

/** 旁档/非计划产物排除（设计文档 §2.4 清单；只在 basename 上判） */
const EXCLUDED_BASE = [
  /\.harness\.json$/,
  /\.reflection\.json$/,
  /\.replay-report\.json$/,
  /\.anchor-assertions\.json$/,
  /\.anchor\.json$/,
  /\.alternates\.json$/,
  /\.candidate-review\.json$/,
  /\.prompt\.txt$/,
  /\.transcript\.jsonl$/,
  /^summary(\..+)?\.json$/,
  /^results(\..+)?\.json$/,
  /^manifest\.json$/,
  /^portfolio.*\.json$/,
  /^tournament.*\.json$/,
  /^plan_trace.*\.json$/,
  /^game_state_log.*\.json$/,
  /^plan_eval.*\.json$/,
  /^ablation-report\.json$/,
  /^trend\.json$/,
]

function isExcluded(name: string): boolean {
  return EXCLUDED_BASE.some((re) => re.test(name))
}

function walkFiles(dir: string, out: string[] = []): string[] {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walkFiles(p, out)
    else out.push(p)
  }
  return out
}

// ── 分桶（解析器见 cli/pattern-bucket.ts：anchor-exp / portfolio / candidates-ab /
//    baseline / flat-plans 五形态，单测 pattern-bucket.test.ts）──────────────────

// ── 指标聚合（Metrics / addMetrics / mergeInto / view 在 cli/pattern-metrics.ts：
//    纯函数、可单测——CLI 顶部 main() 不可 import，抽出的模块可被 vitest 钉住，
//    同 cli/pattern-bucket.ts 的抽取理由）────────────────────────────────────

interface TreeRecord {
  root: string
  dataset: string
  rel: string
  planId: string
  bucket: Bucket | null
  stats: PlanPatternStats
  bytes: number
  ruleKeys: string[]
}

// ── 报告 ────────────────────────────────────────────────────────────────

const SMALL_SAMPLE_TREES = 10

const GUARDS = [
  "臂不池化：bucket 行含 arm 维度，anchor / ctrl / 各 portfolio cfg 分列；report.json 不产出跨 arm 合并行（需要合并请自行按 arm 行求和）。",
  "单代桶不进跨代表：只有一个 round 的 (dataset,model,arm,deck) 不出 retention 行（rollups[].singleGeneration=true）。",
  `小样本标注：trees < ${SMALL_SAMPLE_TREES} 的桶在 report.md 标 [小样本]（形态示例，不做跨模型结论）。`,
  "去重：按 planId 全局去重（同一棵树被多处归档只计一次）；旁档与 state log / trace / summary / portfolio / tournament 产物按设计文档 §2.4 清单排除。",
  "P7 保留率 = |prev ∩ cur| / |cur|（相邻 round 的 distinct ruleKey 集合；同一 round 多棵树取并集；round 为桶内序号，不同 deck 的 r0 不是同一时间点）。",
  "flat-plans 形态（`…/plans/<label>.r<N>.json`）**model / arm 未知**：按哨兵 model=\"(unknown)\" / arm=\"(flat)\" 归桶，bucket 行之间仍由 run 维度（`plans` 之前的相对路径）区分；但 rollups 的对齐键 (dataset,model,arm,deck) 不含 run ⇒ **扫描根应只含一个语料/臂目录**（如 `…/treatment`），一次扫多个臂目录会让它们撞进同一 P7 保留率行。该形态不进跨模型对比（哨兵行与真实 model/arm 行语义不同，不要合并解读）。",
]

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

function num(v: number | null, digits = 1): string {
  return v === null ? "n/a" : v.toFixed(digits)
}

function metricsTable(rows: Array<{ label: string; m: MetricsView; small?: boolean }>): string[] {
  const out: string[] = []
  out.push("| bucket | trees | rules | crossScopeDup | subsetPairs | subset/tree | cloneCoverage | maxFamily | idSkill X* | idHasCard | soleTotalGE1 | doubleDice | mulliganBoiler | chars/rule | reason%bytes |")
  out.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const r of rows) {
    const m = r.m
    out.push(
      `| ${r.label}${r.small ? " [小样本]" : ""} | ${m.trees} | ${m.rules} | ${pct(m.crossScopeDupRate)} | ${m.subsetPairs} | ${num(m.subsetPairsPerTree)} | ${pct(m.cloneCoverageRate)} | ${m.cloneMaxSize}`
      + ` | ${m.idSkillDefId} | ${m.idHasCard} | ${m.trivialSoleTotalGE1} | ${pct(m.doubleDiceRate)} | ${m.mulliganBoilerplate} | ${num(m.charsPerRule)} | ${pct(m.reasonShareOfBytes)} |`,
    )
  }
  return out
}

/**
 * 旗标链探针的聚合表（2026-09-15）：每聚合行一表行。
 * 列 = flagChains / deadEndFlags / diluted / inversePairs / saturation / zeroChainTrees
 * （口径见 pattern-stats.ts 的 SequenceChainStats；逐桶/逐树读数在 report.json）。
 */
function sequenceChainsTable(rows: Array<{ label: string; m: MetricsView; small?: boolean }>): string[] {
  const out: string[] = []
  out.push("| bucket | trees | flagWriters | flagReaders | flagChains | deadEndFlags | orphanReads | dilutedReads | inversePairs | saturationSetups | zeroChainTrees |")
  out.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const r of rows) {
    const m = r.m
    out.push(
      `| ${r.label}${r.small ? " [小样本]" : ""} | ${m.trees} | ${m.flagWriters} | ${m.flagReaders} | ${m.flagChains}`
      + ` | ${m.deadEndFlags} | ${m.orphanReads} | ${m.dilutedSequenceReads} | ${m.inverseReadPairs} | ${m.saturationGateSetups} | ${m.zeroChainTrees} |`,
    )
  }
  return out
}

/** bucket 行的标签（form 单独一列，避免 dataset/run/model 撞名） */
function bucketLabel(b: Bucket): string {
  return `${b.form} | ${b.run} | ${b.model} | ${b.arm} | ${b.deck} | r${b.round}`
}

interface RetentionRow {
  from: number
  to: number
  distinctFrom: number
  distinctTo: number
  retained: number
  retention: number
}

interface Rollup {
  dataset: string
  model: string
  arm: string
  deck: string
  trees: number
  rules: number
  rounds: number[]
  singleGeneration: boolean
  smallSample: boolean
  retention: RetentionRow[]
  metrics: MetricsView
}

function buildReport(args: Args, records: TreeRecord[], scan: { files: number; jsonParsed: number; planFiles: number; duplicates: number }, skippedDirs: string[]): Record<string, unknown> {
  const totals = zeroMetrics()
  const byDataset = new Map<string, Metrics>()
  const byForm = new Map<string, Metrics>()
  const byArm = new Map<string, Metrics>()
  const byBucket = new Map<string, { dataset: string; bucket: Bucket; metrics: Metrics }>()
  const byRollup = new Map<string, { key: Omit<Rollup, "retention" | "metrics" | "rounds" | "singleGeneration" | "smallSample">; rounds: Map<number, { metrics: Metrics; keys: Set<string> }> }>()

  for (const r of records) {
    addMetrics(totals, r.stats, r.bytes)
    const dk = r.dataset
    if (!byDataset.has(dk)) byDataset.set(dk, zeroMetrics())
    addMetrics(byDataset.get(dk)!, r.stats, r.bytes)
    const fk = `${r.dataset}|${r.bucket?.form ?? "unbucketed"}`
    if (!byForm.has(fk)) byForm.set(fk, zeroMetrics())
    addMetrics(byForm.get(fk)!, r.stats, r.bytes)
    if (r.bucket !== null) {
      const ak = `${r.dataset}|${r.bucket.model}|${r.bucket.arm}`
      if (!byArm.has(ak)) byArm.set(ak, zeroMetrics())
      addMetrics(byArm.get(ak)!, r.stats, r.bytes)
      const bk = `${r.dataset}|${bucketKey(r.bucket)}`
      if (!byBucket.has(bk)) byBucket.set(bk, { dataset: r.dataset, bucket: r.bucket, metrics: zeroMetrics() })
      addMetrics(byBucket.get(bk)!.metrics, r.stats, r.bytes)
      const rk = `${r.dataset}|${r.bucket.model}|${r.bucket.arm}|${r.bucket.deck}`
      let roll = byRollup.get(rk)
      if (!roll) {
        roll = { key: { dataset: r.dataset, model: r.bucket.model, arm: r.bucket.arm, deck: r.bucket.deck, trees: 0, rules: 0 }, rounds: new Map() }
        byRollup.set(rk, roll)
      }
      roll.key.trees++
      roll.key.rules += r.stats.totalRules
      let round = roll.rounds.get(r.bucket.round)
      if (!round) {
        round = { metrics: zeroMetrics(), keys: new Set() }
        roll.rounds.set(r.bucket.round, round)
      }
      addMetrics(round.metrics, r.stats, r.bytes)
      for (const k of r.ruleKeys) round.keys.add(k)
    }
  }

  const rollups: Rollup[] = []
  for (const roll of byRollup.values()) {
    const rounds = [...roll.rounds.keys()].sort((a, b) => a - b)
    const retention: RetentionRow[] = []
    for (let i = 1; i < rounds.length; i++) {
      const prev = roll.rounds.get(rounds[i - 1])!
      const cur = roll.rounds.get(rounds[i])!
      let retained = 0
      for (const k of cur.keys) if (prev.keys.has(k)) retained++
      retention.push({
        from: rounds[i - 1],
        to: rounds[i],
        distinctFrom: prev.keys.size,
        distinctTo: cur.keys.size,
        retained,
        retention: cur.keys.size > 0 ? retained / cur.keys.size : 0,
      })
    }
    rollups.push({
      ...roll.key,
      rounds,
      singleGeneration: rounds.length < 2,
      smallSample: roll.key.trees < SMALL_SAMPLE_TREES,
      retention,
      metrics: view([...roll.rounds.values()].reduce((m, r) => { mergeInto(m, r.metrics); return m }, zeroMetrics())),
    })
  }
  rollups.sort((a, b) => `${a.dataset}|${a.model}|${a.arm}|${a.deck}`.localeCompare(`${b.dataset}|${b.model}|${b.arm}|${b.deck}`))

  const buckets = [...byBucket.values()]
    .map(({ dataset, bucket, metrics }) => ({
      form: bucket.form,
      run: bucket.run,
      dataset,
      model: bucket.model,
      arm: bucket.arm,
      deck: bucket.deck,
      round: bucket.round,
      smallSample: metrics.trees < SMALL_SAMPLE_TREES,
      metrics: view(metrics),
    }))
    .sort((a, b) => `${a.dataset}|${a.form}|${a.run}|${a.model}|${a.arm}|${a.deck}|${a.round}`.localeCompare(`${b.dataset}|${b.form}|${b.run}|${b.model}|${b.arm}|${b.deck}|${b.round}`))

  return {
    generatedAt: new Date().toISOString(),
    roots: args.dirs.map((d) => resolve(d)),
    scan: { ...scan, excludedByBasename: EXCLUDED_BASE.map((re) => re.source), unreadableDirs: skippedDirs },
    guards: GUARDS,
    metricsDefinition: "见 pattern-stats.ts 与设计文档 §1.1/§2.1：crossScopeDupRate = 跨 scope 重复组的多余副本数 / 规则总数；subsetPairs = 同 then 且 when 互为真子集的**跨 scope** 对数（总量；subsetPairsPerTree = 该总量 / 树数；同 scope 对由 fields-lint ① 报，不计入）；cloneCoverageRate = 克隆家族成员数 / 规则总数；doubleDiceRate = ≥2 个 dice 闸的规则数 / 规则总数。旗标链探针（2026-09-15）= pattern-stats.ts 的 probeSequenceChains：flagWriters/flagReaders/flagChains/deadEndFlags/orphanReads/dilutedSequenceReads/inverseReadPairs/saturationGateSetups 逐树求和，zeroChainTrees = 该桶内 flagChains === 0 的树数；旧消费侧（无这些键的产物）按缺字段 = 0 读。",
    totals: view(totals),
    datasetRows: [...byDataset.entries()].map(([dataset, m]) => ({ dataset, ...view(m) })).sort((a, b) => a.dataset.localeCompare(b.dataset)),
    formRows: [...byForm.entries()].map(([k, m]) => { const [dataset, form] = k.split("|"); return { dataset, form, ...view(m) } }).sort((a, b) => `${a.dataset}|${a.form}`.localeCompare(`${b.dataset}|${b.form}`)),
    armRows: [...byArm.entries()].map(([k, m]) => { const [dataset, , model, arm] = k.split("|"); return { dataset, model, arm, ...view(m) } }).sort((a, b) => `${a.dataset}|${a.model}|${a.arm}`.localeCompare(`${b.dataset}|${b.model}|${b.arm}`)),
    buckets,
    rollups,
    perTree: records.map((r) => ({
      rel: r.rel,
      dataset: r.dataset,
      planId: r.planId,
      bucket: r.bucket === null ? null : bucketLabel(r.bucket),
      form: r.bucket?.form ?? "unbucketed",
      rules: r.stats.totalRules,
      distinctRuleKeys: r.ruleKeys.length,
      crossScopeGroups: r.stats.crossScopeDup.groups,
      crossScopeExtra: r.stats.crossScopeDup.extraInstances,
      subsetPairs: r.stats.subsetPairs.count,
      cloneFamilies: r.stats.cloneFamilies.count,
      cloneCoveredRules: r.stats.cloneFamilies.coveredRules,
      cloneMaxSize: r.stats.cloneFamilies.maxSize,
      idSkillDefId: r.stats.idRedundancy.skillDefId,
      idHasCard: r.stats.idRedundancy.hasCard,
      soleTotalGE1: r.stats.trivialDiceGate.soleTotalGE1,
      doubleDice: r.stats.trivialDiceGate.doubleDice,
      mulliganBoilerplate: r.stats.mulliganBoilerplate,
      reasonChars: r.stats.reason.totalChars,
      // 旗标链探针（2026-09-15）：perTree 平铺（同其他 grouped 指标的平铺口径）
      flagWriters: r.stats.sequenceChains.flagWriters,
      flagReaders: r.stats.sequenceChains.flagReaders,
      flagChains: r.stats.sequenceChains.flagChains,
      deadEndFlags: r.stats.sequenceChains.deadEndFlags,
      orphanReads: r.stats.sequenceChains.orphanReads,
      dilutedSequenceReads: r.stats.sequenceChains.dilutedSequenceReads,
      inverseReadPairs: r.stats.sequenceChains.inverseReadPairs,
      saturationGateSetups: r.stats.sequenceChains.saturationGateSetups,
    })),
  }
}

function renderMarkdown(report: Record<string, unknown>): string {
  const totals = report.totals as MetricsView
  const datasetRows = report.datasetRows as Array<{ dataset: string } & MetricsView>
  const formRows = report.formRows as Array<{ dataset: string; form: string } & MetricsView>
  const armRows = report.armRows as Array<{ dataset: string; model: string; arm: string } & MetricsView>
  const buckets = report.buckets as Array<{ dataset: string; form: string; run: string; model: string; arm: string; deck: string; round: number; smallSample: boolean; metrics: MetricsView }>
  const rollups = report.rollups as Rollup[]
  const scan = report.scan as { files: number; jsonParsed: number; planFiles: number; duplicates: number }

  const out: string[] = []
  out.push("# plan:pattern-stats 报告（决策树冗余模式机械统计）")
  out.push("")
  out.push(`- generatedAt: ${String(report.generatedAt)}`)
  out.push(`- roots: ${(report.roots as string[]).join(", ")}`)
  out.push(`- 扫描：文件 ${scan.files} / 解析 ${scan.jsonParsed} / GamePlanV1 ${scan.planFiles} / 去重后唯一树 ${totals.trees}（planId 重复 ${scan.duplicates}）`)
  out.push("")
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const g of report.guards as string[]) out.push(`- ${g}`)
  out.push("")
  out.push("## 总览（全部唯一树）")
  out.push("")
  out.push(...metricsTable([{ label: "ALL", m: totals }]))
  out.push("")
  out.push("## 按 dataset")
  out.push("")
  out.push(...metricsTable(datasetRows.map((r) => ({ label: r.dataset, m: r }))))
  out.push("")
  out.push("## 按 (dataset, form)（anchor-exp / portfolio / candidates-ab / baseline / flat-plans / unbucketed）")
  out.push("")
  out.push(...metricsTable(formRows.map((r) => ({ label: `${r.dataset} | ${r.form}`, m: r }))))
  out.push("")
  out.push("## 按 (dataset, model, arm)")
  out.push("")
  out.push(...metricsTable(armRows.map((r) => ({ label: `${r.dataset} | ${r.model} | ${r.arm}`, m: r, small: r.trees < SMALL_SAMPLE_TREES }))))
  out.push("")
  out.push("## 按桶 (dataset, run, model, arm, deck, round)")
  out.push("")
  const bucketCap = 120
  const shownBuckets = buckets.slice(0, bucketCap)
  out.push(...metricsTable(shownBuckets.map((b) => ({ label: `${b.dataset} | ${b.form} | ${b.run} | ${b.model} | ${b.arm} | ${b.deck} | r${b.round}`, m: b.metrics, small: b.smallSample }))))
  if (buckets.length > shownBuckets.length) out.push("", `（共 ${buckets.length} 个桶，此处只列前 ${bucketCap} 个；全量见 report.json 的 buckets / perTree。）`)
  out.push("")
  out.push("## Sequence chains（旗标链探针，2026-09-15；聚合行 = 总量，zeroChainTrees = 该行内 flagChains === 0 的树数）")
  out.push("")
  out.push(...sequenceChainsTable([
    { label: "ALL", m: totals },
    ...datasetRows.map((r) => ({ label: r.dataset, m: r })),
    ...formRows.map((r) => ({ label: `${r.dataset} | ${r.form}`, m: r })),
    ...armRows.map((r) => ({ label: `${r.dataset} | ${r.model} | ${r.arm}`, m: r, small: r.trees < SMALL_SAMPLE_TREES })),
  ]))
  out.push("")
  out.push("（逐桶 / 逐树读数见 report.json 的 `buckets[].metrics` 与 `perTree[]`；各列口径见 `pattern-stats.ts` 的 `SequenceChainStats`。）")
  out.push("")
  out.push("## 跨代保留率（P7；按 (dataset,model,arm,deck) 相邻 round）")
  out.push("")
  out.push("| dataset | model | arm | deck | trees | rounds | distinct(prev→cur) | retained | retention |")
  out.push("|---|---|---|---|---:|---|---:|---:|---:|")
  let retentionRows = 0
  for (const r of rollups) {
    if (r.singleGeneration) {
      out.push(`| ${r.dataset} | ${r.model} | ${r.arm} | ${r.deck} | ${r.trees} | r${r.rounds.join(",r")} | — | — | single-generation（不进跨代表） |`)
      continue
    }
    for (const ret of r.retention) {
      retentionRows++
      out.push(`| ${r.dataset} | ${r.model} | ${r.arm} | ${r.deck} | ${r.trees}${r.smallSample ? " [小样本]" : ""} | r${ret.from}→r${ret.to} | ${ret.distinctFrom}→${ret.distinctTo} | ${ret.retained} | ${pct(ret.retention)} |`)
    }
  }
  if (retentionRows === 0) out.push(`| （无语料满足 ≥2 个 round 的跨代条件） | | | | | | | | |`)
  out.push("")
  return out.join("\n")
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const records: TreeRecord[] = []
  const seenPlanIds = new Map<string, number>()
  const skippedDirs: string[] = []
  let files = 0
  let jsonParsed = 0
  let planFiles = 0
  let duplicates = 0

  for (const dirArg of args.dirs) {
    const root = resolve(dirArg)
    let st
    try {
      st = statSync(root)
    } catch {
      skippedDirs.push(root)
      continue
    }
    if (!st.isDirectory()) {
      skippedDirs.push(root)
      continue
    }
    const dataset = basename(root)
    for (const abs of walkFiles(root)) {
      files++
      const name = basename(abs)
      if (extname(name) !== ".json" || isExcluded(name)) continue
      let plan: GamePlanV1
      try {
        plan = JSON.parse(readFileSync(abs, "utf-8")) as GamePlanV1
      } catch {
        continue
      }
      jsonParsed++
      if (!plan || typeof plan !== "object" || plan.version !== "GamePlanV1") continue
      planFiles++
      const rel = relative(root, abs).replaceAll("\\", "/")
      const bucket = parseBucket(rel)
      const prevIdx = seenPlanIds.get(plan.planId)
      if (prevIdx !== undefined) {
        duplicates++
        // 归档副本优先让位给可解析形态的规范路径：同一 planId 先被 battle/cross 归档
        // 副本（解析不出桶）认领、后遇到 iterate/plans 或 portfolios 原档时，用原档替换
        // ——否则 form/bucket 归属取决于目录遍历顺序（battles/ < portfolios/、
        // cross/ < iterate/），anchor/whale 的桶级对账会失真。
        const existing = records[prevIdx]
        if (existing.bucket === null && bucket !== null && existing.dataset === dataset) {
          const stats = collectPlanPatternStats(plan)
          const pool = [...(plan.rules ?? []), ...(plan.phases ?? []).flatMap((p) => p.rules ?? [])]
          records[prevIdx] = {
            root,
            dataset,
            rel,
            planId: plan.planId,
            bucket,
            stats,
            bytes: JSON.stringify(plan).length,
            ruleKeys: [...new Set(pool.map(ruleKeyOf))],
          }
        }
        continue
      }
      seenPlanIds.set(plan.planId, records.length)
      const stats = collectPlanPatternStats(plan)
      const pool = [...(plan.rules ?? []), ...(plan.phases ?? []).flatMap((p) => p.rules ?? [])]
      records.push({
        root,
        dataset,
        rel,
        planId: plan.planId,
        bucket,
        stats,
        bytes: JSON.stringify(plan).length,
        ruleKeys: [...new Set(pool.map(ruleKeyOf))],
      })
    }
  }

  const report = buildReport(args, records, { files, jsonParsed, planFiles, duplicates }, skippedDirs)
  const outPath = resolve(args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  const mdPath = outPath.replace(/\.json$/, ".md")
  writeFileSync(mdPath, renderMarkdown(report), "utf-8")
  const totals = report.totals as MetricsView
  const unbucketed = records.filter((r) => r.bucket === null).length
  console.error(`[plan:pattern-stats] ${totals.trees} 唯一树（${planFiles} 个 GamePlanV1 文件，planId 重复 ${duplicates}；未分桶 ${unbucketed}）→ ${outPath} + ${mdPath}`)
}

main()
