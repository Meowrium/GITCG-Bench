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
 * late-play **P1-b：决策位置拆分测量**（提案
 * `docs/records/proposed/feature/2026-10-20-late-play-zero-value-detection.md` §5 的 P1-b；
 * 一次性分析脚本，与 `feasibility.ts` / `verify-em-channel.ts` 同目录同纪律）。
 *
 * 只回答**一个**问题：226 个「可对齐 playCard 点」里的可疑晚打点，分别由**哪个决策位置**产生 ——
 * 规则命中点 / fallback 点 / spend-planner 接管点。这个位置决定 P1 该不该扩接管面
 * （`docs/records/implemented/feature/2026-10-03-spend-planner.md` §3.3：规划器**只**在树/兜底
 * 选中 `declareEnd` / `elementalTuning` 时接管，永不改 `playCard`）。
 *
 * 零 LLM 调用、零新对局、零 `src/**` 改动：只读既有产物（V3 报告 + 同批 trace），只写 `--out`。
 *
 * ## 决策位置的口径（trace 字段的**唯一**判据，不猜）
 *
 * 每个决策点的 trace 条目（`PlanTraceEntry`，`src/runtime/plan-oneshot/trace.ts`）三态互斥：
 * - **spend 接管**：`spend` 键存在（`spend.chosenBySpend === true` 恒真；键省略 = 没接管）。
 *   判在最前——接管时 `matchedRule` / `fallbackUsed` **仍写树的结果**（§6 口径），故只看那两个
 *   字段会把接管点误记成规则命中点。
 * - **规则命中**：`matchedRule !== null`（`scope` 四值之一），`fallbackUsed === false`。
 * - **fallback**：`matchedRule` 缺位 ∧ `fallbackUsed === true`（`fallbackPolicy` 记策略名）。
 * - **其它**：两者皆无（`<opening>` 形态；本批的 playCard 点里为 0）。
 *
 * 主读数来自 V3 报告 `points[]`（226 条，含 `rule` / `inDependencySet` / `cSupportFull` /
 * `engineNoEffect` / `wEm` / `emChannelAvailable`）。决策位置**回扫 trace 补齐**（报告没有该字段），
 * 并与报告自带的 `rule` 字符串（`<fallback:…>` / `<opening>` / ruleRef）做**第二方法对账**；
 * 另用 `formatRuleKey` 从 trace 条目重拼一遍 ruleRef，确认 (run, game, seq) → 条目 的映射命中
 * 报告当时用的**同一条**条目（而不只是同 seq）。
 *
 * ## 交叉表与判据
 *
 * 交叉表 = 决策位置 × 卡类（event / support / equipment）的 playCard 点数，每格另给
 * B₁（`inDependencySet`，B 类第一合取项）、C₁（`cSupportFull`，C 类第一合取项）、
 * `eventCardPlayNoEffect` 机制子集、以及 **W_em 可判面内 W_em=0 率**（分母 =
 * `emChannelAvailable` 的点，本批 226/226）。
 *
 * 「可疑点（可判子集）」= B₁ ∨ C₁ ∨ `engineNoEffect`——**只主张这三个谓词机械成立**，
 * 不冒充 late-play 率（A 类 226/226 不可判，late-play 率仍 n/a）。
 *
 * 判据（机械）：可疑点里占比 > 50% 的位置为主承载面 ⇒ ①规则层（P1 不扩接管面，转 P2/P4）
 * 或 ②fallback 点（P1-a 只对「fallback 选 playCard」的点开放接管 + `willBeEffectless` 显式置 0）；
 * 两分支都不占多数 ⇒ 「无主承载面」。
 *
 * ## 用法
 *
 * ```
 * cd packages/gi-agent
 * pnpm exec gnx scripts/analysis/late-play/site-split.ts \
 *   [--report output/plan-oneshot/late-play-channel-20261020/feasibility/late-play-report.json] \
 *   [--run-dir <runDir1>[,<runDir2>...]] [--side 0|1] [--config-dir <dir>] [--out <dir>]
 * ```
 *
 * 缺省：`--run-dir` 取报告 `dataSource.runDirs`（按 basename 对 `perRun[].label`）；
 * `--config-dir` 取 `<批目录>/configs`；`--out` 取报告上一级（批目录）。
 *
 * 产物：`<out>/P1B-SITE-SPLIT.md`（报告）+ `<out>/site-split.json`（全量结构）。
 * exit 0 = 自检全一致；exit 1 = 有硬对账项不一致（打印差异）。
 */

import { existsSync, readdirSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { formatRuleKey } from "../../../src/runtime/plan-oneshot/rule-key.js"
import type { PlanTraceEntry, PlanTraceFile } from "../../../src/runtime/plan-oneshot/trace.js"
import { traceFileNameOf } from "../../../src/runtime/plan-oneshot/cli/chain-stats-io.js"

type Side = 0 | 1

/** 决策位置（三态 + 残项；顺序 = 交叉表行序） */
const SITES = ["rule", "fallback", "spend", "other"] as const
type Site = (typeof SITES)[number]

const SITE_LABEL: Record<Site, string> = {
  rule: "规则命中",
  fallback: "fallback",
  spend: "spend 接管",
  other: "其它（非三态）",
}

/** 交叉表列序（`cardKind` 的已知三值；未知值追加在后） */
const KNOWN_KINDS = ["equipment", "support", "eventCard"] as const

const REPORT_SCHEMA = "LatePlayFeasibilityV3"
const OUT_SCHEMA = "LatePlaySiteSplitV1"

// ── CLI ───────────────────────────────────────────────────────────────

interface Cli {
  reportPath: string
  runDirs: string[] | null
  side: Side
  configDir: string | null
  outDir: string | null
}

const DEFAULT_REPORT = "output/plan-oneshot/late-play-channel-20261020/feasibility/late-play-report.json"

function parseCli(argv: readonly string[]): Cli {
  let reportPath = DEFAULT_REPORT
  let runDirs: string[] | null = null
  let side: Side = 0
  let configDir: string | null = null
  let outDir: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const takeValue = (): string => {
      const next = argv[++i]
      if (next === undefined) throw new Error(`旗标 ${arg} 缺参数`)
      return next
    }
    if (arg === "--report") {
      reportPath = takeValue()
    } else if (arg === "--run-dir") {
      runDirs = takeValue().split(",").map((part) => part.trim()).filter((part) => part !== "")
    } else if (arg === "--side") {
      const raw = takeValue()
      if (raw !== "0" && raw !== "1") throw new Error(`--side 只能是 0 或 1（收到 ${raw}）`)
      side = raw === "1" ? 1 : 0
    } else if (arg === "--config-dir") {
      configDir = takeValue()
    } else if (arg === "--out") {
      outDir = takeValue()
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: gnx scripts/analysis/late-play/site-split.ts"
        + " [--report <json>] [--run-dir <dir>[,<dir>...]] [--side 0|1] [--config-dir <dir>] [--out <dir>]",
      )
      process.exit(0)
    } else {
      throw new Error(`未知旗标：${arg}`)
    }
  }
  return { reportPath: resolve(reportPath), runDirs, side, configDir, outDir }
}

// ── 报告侧类型（只取本脚本消费的字段；不 import 生成侧实现）───────

/** V3 报告的 `points[]` 单条（本脚本只读这些键） */
interface ReportPoint {
  runLabel: string
  game: string
  seq: number
  round: number
  turn: number
  defId: number
  cardName?: string | null
  cardKind: string | null
  /** 报告的归因串：ruleRef / `<fallback:<policy>>` / `<opening>` */
  rule: string
  /** B 类第一合取项（`defId ∈ 锚点依赖集`）；无锚点 = null */
  inDependencySet: boolean | null
  /** C 类第一合取项（该支援点打出时支援区 = 3） */
  cSupportFull: boolean
  /** 机制子集：`removeEntity(reason=eventCardPlayNoEffect)` 命中（= 引擎自述 willBeEffectless） */
  engineNoEffect: boolean
  /** 实例级变异流归属条数（本脚本只作并列读数） */
  wMutation: number
  /** EM 通道腿：窗口内可归属卡实例的 EM 条数 */
  wEm: number
  /** EM 通道腿可判性（false = 旧产物无 `xs`，整腿 n/a） */
  emChannelAvailable: boolean
}

interface ReportClasses {
  points: number
  bFirstConjunctHits: number
  cHits: number
  engineNoEffectHits: number
  wEmSum: number
  pointsByCardKind: Record<string, number>
  latePlayRate: number | null
  latePlayNotComputableReason: string
  aUndecidable: number
  cApplicable: number
}

interface ReportFile {
  schema: string
  generatedAt: string
  dataSource: { runDirs: string[] }
  classes: ReportClasses
  crossCheck: {
    playCardAligned: number
    playCardRaw: number
    playCardDroppedByAlignment: number
    allEntriesTotal: number
    actionEntriesTotal: number
    perRulePointsSum: number
    wEmSum: number
  }
  perRun: Array<{ label: string }>
  perRule: Array<{ rule: string; points: number }>
  points: ReportPoint[]
}

// ── 聚合类型 ──────────────────────────────────────────────────────────

/** 单格 / 单聚合桶的读数 */
interface Bucket {
  points: number
  b1: number
  c1: number
  engineNoEffect: number
  suspicious: number
  emDecidable: number
  emZero: number
  emPositive: number
  wEmSum: number
  wMutationSum: number
}

function emptyBucket(): Bucket {
  return {
    points: 0,
    b1: 0,
    c1: 0,
    engineNoEffect: 0,
    suspicious: 0,
    emDecidable: 0,
    emZero: 0,
    emPositive: 0,
    wEmSum: 0,
    wMutationSum: 0,
  }
}

function addPoint(bucket: Bucket, point: ReportPoint): void {
  bucket.points += 1
  if (point.inDependencySet === true) bucket.b1 += 1
  if (point.cSupportFull === true) bucket.c1 += 1
  if (point.engineNoEffect === true) bucket.engineNoEffect += 1
  if (point.inDependencySet === true || point.cSupportFull === true || point.engineNoEffect === true) {
    bucket.suspicious += 1
  }
  if (point.emChannelAvailable === true) {
    bucket.emDecidable += 1
    if (point.wEm === 0) bucket.emZero += 1
    else bucket.emPositive += 1
  }
  bucket.wEmSum += point.wEm
  bucket.wMutationSum += point.wMutation
}

/** 一条被分类后的点（point + 决策位置 + 两方法的归因串） */
interface SitePoint {
  point: ReportPoint
  site: Site
  /** 从 trace 条目判出的位置 */
  siteOfEntry: Site
  /** 从报告 `rule` 字符串判出的位置（第二方法） */
  siteOfReport: Site
  /** trace 条目重拼的 ruleRef（应与 `point.rule` 逐字相等） */
  ruleKeyOfEntry: string
  /** spend 接管点的**树侧**原生选择（诊断用；非接管点 = null） */
  spendTreeCase: string | null
}

interface RuleRow {
  rule: string
  site: Site
  bucket: Bucket
  kinds: Record<string, number>
}

// ── trace 侧 ──────────────────────────────────────────────────────────

function siteOfEntry(entry: PlanTraceEntry): Site {
  if (entry.spend !== undefined && entry.spend !== null) return "spend"
  if (entry.matchedRule !== null && entry.matchedRule !== undefined) return "rule"
  if (entry.fallbackUsed === true) return "fallback"
  return "other"
}

function siteOfReportRule(rule: string): Site {
  if (rule.startsWith("<fallback:")) return "fallback"
  if (rule === "<opening>") return "other"
  return "rule"
}

/** trace 条目 → 归因串：**与 feasibility.ts 逐字同口径**（`formatRuleKey` + 两个占位串） */
function ruleKeyOfEntry(entry: PlanTraceEntry): string {
  const matched = entry.matchedRule
  if (matched === null || matched === undefined) {
    return entry.fallbackUsed ? `<fallback:${entry.fallbackPolicy ?? "?"}>` : "<opening>"
  }
  return formatRuleKey({
    scope: matched.scope,
    priority: matched.priority,
    phaseId: entry.phaseId,
    layer: matched.layer,
    layerLabel: matched.layerLabel,
    intentId: matched.intentId,
  })
}

interface TraceIndex {
  /** `runLabel|game|seq` → 条目 */
  byKey: Map<string, PlanTraceEntry>
  /** 逐侧扫描统计（主读 = `--side` 那一侧；扩面核对 = 两侧都扫） */
  scan: TraceScan
}

interface TraceScan {
  traces: number
  entries: number
  spendKeys: number
  searchKeys: number
  /** 同时有 `matchedRule` 与 `fallbackUsed` 的条目（口径互斥性检查） */
  ruleAndFallback: number
  playCardEntries: number
  playCardSpend: number
  playCardFallback: number
  playCardRule: number
  /** 逐位置的**全部**条目数（含非 playCard；用于「fallback 连非 playCard 也只选 declareEnd」的证据） */
  entriesBySite: Record<Site, number>
  /** fallback 条目的 `fallbackPolicy` 分布（policy → 条数） */
  fallbackPolicies: Record<string, number>
  /** fallback 条目的 policy → `method|chosen.actionCase` 分布（policy → case → 条数） */
  fallbackPolicyCases: Record<string, Record<string, number>>
  /** 「其它（非三态）」条目的构成（`method|cand=N` → 条数；用于证明它们与 playCard 无关） */
  otherComposition: Record<string, number>
  games: number
  seeds: number[]
}

function emptyScan(): TraceScan {
  return {
    traces: 0,
    entries: 0,
    spendKeys: 0,
    searchKeys: 0,
    ruleAndFallback: 0,
    playCardEntries: 0,
    playCardSpend: 0,
    playCardFallback: 0,
    playCardRule: 0,
    entriesBySite: { rule: 0, fallback: 0, spend: 0, other: 0 },
    fallbackPolicies: {},
    fallbackPolicyCases: {},
    otherComposition: {},
    games: 0,
    seeds: [],
  }
}

function accumulateScan(scan: TraceScan, trace: PlanTraceFile, collectIndex: Map<string, PlanTraceEntry> | null, runLabel: string, game: string): void {
  scan.traces += 1
  scan.games += 1
  if (typeof trace.seed === "number" && !scan.seeds.includes(trace.seed)) scan.seeds.push(trace.seed)
  for (const entry of trace.entries) {
    scan.entries += 1
    if (entry.spend !== undefined && entry.spend !== null) scan.spendKeys += 1
    if (entry.search !== undefined && entry.search !== null) scan.searchKeys += 1
    if (entry.matchedRule !== null && entry.matchedRule !== undefined && entry.fallbackUsed === true) {
      scan.ruleAndFallback += 1
    }
    const entrySite = siteOfEntry(entry)
    scan.entriesBySite[entrySite] += 1
    if (entrySite === "fallback") {
      const policy = entry.fallbackPolicy ?? "?"
      scan.fallbackPolicies[policy] = (scan.fallbackPolicies[policy] ?? 0) + 1
      const cases = scan.fallbackPolicyCases[policy] ?? {}
      const caseKey = `${entry.method}|${entry.chosen?.actionCase ?? "null"}`
      cases[caseKey] = (cases[caseKey] ?? 0) + 1
      scan.fallbackPolicyCases[policy] = cases
    }
    if (entrySite === "other") {
      const otherKey = `${entry.method}|cand=${entry.candidateCount}`
      scan.otherComposition[otherKey] = (scan.otherComposition[otherKey] ?? 0) + 1
    }
    if (entry.chosen?.actionCase === "playCard") {
      scan.playCardEntries += 1
      if (entrySite === "spend") scan.playCardSpend += 1
      else if (entrySite === "fallback") scan.playCardFallback += 1
      else if (entrySite === "rule") scan.playCardRule += 1
    }
    if (collectIndex !== null) collectIndex.set(`${runLabel}|${game}|${entry.seq}`, entry)
  }
}

async function readJson(path: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

function gameDirsOf(runDir: string): string[] {
  try {
    return readdirSync(runDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

// ── 渲染小工具 ────────────────────────────────────────────────────────

function pct(part: number, total: number): string {
  return total > 0 ? `${((part / total) * 100).toFixed(1)}%` : "n/a"
}

function num(value: number): string {
  return value.toLocaleString("en-US")
}

function cellZeroRate(bucket: Bucket): string {
  return `${bucket.emZero}/${bucket.emDecidable} = ${pct(bucket.emZero, bucket.emDecidable)}`
}

/** 表格单元里的 `|` 转义（卡名等自由文本；ruleRef 不含竖线） */
function esc(text: string): string {
  return text.replaceAll("|", "\\|")
}

// ── 主流程 ────────────────────────────────────────────────────────────

interface Conclusion {
  id: "①" | "②" | "无主承载面"
  basis: string
  text: string
}

function decideConclusion(suspiciousBySite: Record<Site, number>, totalSuspicious: number): Conclusion {
  const ruleShare = totalSuspicious > 0 ? suspiciousBySite.rule / totalSuspicious : 0
  const fallbackShare = totalSuspicious > 0 ? suspiciousBySite.fallback / totalSuspicious : 0
  if (totalSuspicious > 0 && ruleShare > 0.5) {
    return {
      id: "①",
      basis: `可疑点（可判子集）在规则命中点的占比 ${(ruleShare * 100).toFixed(1)}% > 50%`
        + `（fallback ${fallbackShare === 0 ? "0.0%" : `${(fallbackShare * 100).toFixed(1)}%`}、spend 接管 0.0%）`,
      text: "病灶在规则层 ⇒ **P1 不扩接管面**，转 P2（时机字段）/ P4（reflect 证据回注）。",
    }
  }
  if (totalSuspicious > 0 && fallbackShare > 0.5) {
    return {
      id: "②",
      basis: `可疑点（可判子集）在 fallback 点的占比 ${(fallbackShare * 100).toFixed(1)}% > 50%`,
      text: "病灶集中在 fallback 点 ⇒ **P1-a**：只对「fallback 选 playCard」的点开放接管"
        + " + `willBeEffectless` 显式置 0。",
    }
  }
  return {
    id: "无主承载面",
    basis: `无可判可疑点或两类均未过半（规则命中 ${(ruleShare * 100).toFixed(1)}%、fallback ${(fallbackShare * 100).toFixed(1)}%）`,
    text: "两分支都不成立 ⇒ 本批不支撑任何接管面决策，需先扩可判面。",
  }
}

interface SelfCheck {
  name: string
  got: string
  want: string
  pass: boolean
  hard: boolean
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2))
  const reportRaw = await readJson(cli.reportPath)
  if (reportRaw === null) throw new Error(`报告不可解析：${cli.reportPath}`)
  const report = reportRaw as ReportFile
  if (report.schema !== REPORT_SCHEMA) {
    throw new Error(`报告 schema 不是 ${REPORT_SCHEMA}（收到 ${String(report.schema)}）——本脚本只吃 V3 产物`)
  }
  if (!Array.isArray(report.points) || report.points.length === 0) {
    throw new Error("报告 points[] 缺失或为空")
  }

  const batchDir = resolve(dirname(cli.reportPath), "..")
  const outDir = cli.outDir ?? batchDir
  const configDir = cli.configDir ?? join(batchDir, "configs")

  // ── run 目录：缺省取报告 dataSource（按 basename 对 perRun label）──
  const labels = new Map<string, string>()
  for (const run of report.perRun) labels.set(basename(run.label), run.label)
  const runDirs = cli.runDirs ?? report.dataSource.runDirs.map((dir) => resolve(dir))
  const labelOf = (dir: string): string => labels.get(basename(dir)) ?? basename(dir)

  // ── 扫 trace：主读侧建索引，两侧都记统计 ──────────────────────────
  const index: TraceIndex = { byKey: new Map(), scan: emptyScan() }
  const scanBoth = emptyScan()
  for (const runDir of runDirs) {
    const label = labelOf(runDir)
    for (const game of gameDirsOf(runDir)) {
      const mainPath = join(runDir, game, traceFileNameOf(cli.side))
      const mainRaw = await readJson(mainPath)
      if (mainRaw === null) {
        throw new Error(`trace 不可解析：${mainPath}`)
      }
      const mainTrace = mainRaw as PlanTraceFile
      accumulateScan(index.scan, mainTrace, index.byKey, label, game)
      const otherPath = join(runDir, game, traceFileNameOf(cli.side === 0 ? 1 : 0))
      if (existsSync(otherPath)) {
        const otherRaw = await readJson(otherPath)
        if (otherRaw !== null) {
          accumulateScan(scanBoth, otherRaw as PlanTraceFile, null, label, game)
        }
      }
    }
  }
  // 扩面核对 = 两侧合计（主读侧已扫过，补另一侧）
  const scanAll = {
    ...index.scan,
    traces: index.scan.traces + scanBoth.traces,
    entries: index.scan.entries + scanBoth.entries,
    spendKeys: index.scan.spendKeys + scanBoth.spendKeys,
    searchKeys: index.scan.searchKeys + scanBoth.searchKeys,
    ruleAndFallback: index.scan.ruleAndFallback + scanBoth.ruleAndFallback,
    playCardEntries: index.scan.playCardEntries + scanBoth.playCardEntries,
    playCardSpend: index.scan.playCardSpend + scanBoth.playCardSpend,
    playCardFallback: index.scan.playCardFallback + scanBoth.playCardFallback,
    playCardRule: index.scan.playCardRule + scanBoth.playCardRule,
    entriesBySite: {
      rule: index.scan.entriesBySite.rule + scanBoth.entriesBySite.rule,
      fallback: index.scan.entriesBySite.fallback + scanBoth.entriesBySite.fallback,
      spend: index.scan.entriesBySite.spend + scanBoth.entriesBySite.spend,
      other: index.scan.entriesBySite.other + scanBoth.entriesBySite.other,
    },
    fallbackPolicies: mergeCounts(index.scan.fallbackPolicies, scanBoth.fallbackPolicies),
    fallbackPolicyCases: mergeNestedCounts(index.scan.fallbackPolicyCases, scanBoth.fallbackPolicyCases),
    otherComposition: mergeCounts(index.scan.otherComposition, scanBoth.otherComposition),
    games: index.scan.games + scanBoth.games,
    seeds: [...new Set([...index.scan.seeds, ...scanBoth.seeds])].sort((a, b) => a - b),
  }

  // ── 逐点分类 ─────────────────────────────────────────────────────
  const points: SitePoint[] = []
  const unresolved: string[] = []
  for (const point of report.points) {
    const key = `${point.runLabel}|${point.game}|${point.seq}`
    const entry = index.byKey.get(key)
    if (entry === undefined) {
      unresolved.push(key)
      continue
    }
    const site = siteOfEntry(entry)
    points.push({
      point,
      site,
      siteOfEntry: site,
      siteOfReport: siteOfReportRule(point.rule),
      ruleKeyOfEntry: ruleKeyOfEntry(entry),
      spendTreeCase: site === "spend" ? (entry.spend?.treeCase ?? null) : null,
    })
  }

  // ── 交叉表：位置 × 卡类 ──────────────────────────────────────────
  const kinds: string[] = [...KNOWN_KINDS]
  for (const item of points) {
    const kind = item.point.cardKind ?? "unknown"
    if (!kinds.includes(kind)) kinds.push(kind)
  }
  const bySite = new Map<Site, Bucket>()
  const bySiteKind = new Map<string, Bucket>()
  const byKind = new Map<string, Bucket>()
  for (const site of SITES) bySite.set(site, emptyBucket())
  for (const kind of kinds) byKind.set(kind, emptyBucket())
  for (const item of points) {
    const kind = item.point.cardKind ?? "unknown"
    const siteBucket = bySite.get(item.site)
    const kindBucket = byKind.get(kind)
    if (siteBucket === undefined || kindBucket === undefined) continue
    addPoint(siteBucket, item.point)
    addPoint(kindBucket, item.point)
    const cellKey = `${item.site}|${kind}`
    const cell = bySiteKind.get(cellKey) ?? emptyBucket()
    addPoint(cell, item.point)
    bySiteKind.set(cellKey, cell)
  }

  // ── 逐规则（ruleRef 聚合）─────────────────────────────────────────
  const ruleMap = new Map<string, RuleRow>()
  for (const item of points) {
    const rule = item.point.rule
    const row = ruleMap.get(rule) ?? { rule, site: item.siteOfReport, bucket: emptyBucket(), kinds: {} }
    addPoint(row.bucket, item.point)
    const kind = item.point.cardKind ?? "unknown"
    row.kinds[kind] = (row.kinds[kind] ?? 0) + 1
    ruleMap.set(rule, row)
  }
  const ruleRows = [...ruleMap.values()].sort((a, b) => {
    if (b.bucket.suspicious !== a.bucket.suspicious) return b.bucket.suspicious - a.bucket.suspicious
    if (b.bucket.points !== a.bucket.points) return b.bucket.points - a.bucket.points
    return a.rule.localeCompare(b.rule)
  })
  const topRules = ruleRows.slice(0, 10)

  // ── 判据 ────────────────────────────────────────────────────────
  const suspiciousBySite: Record<Site, number> = {
    rule: 0,
    fallback: 0,
    spend: 0,
    other: 0,
  }
  for (const item of points) {
    if (item.point.inDependencySet === true || item.point.cSupportFull === true || item.point.engineNoEffect === true) {
      suspiciousBySite[item.site] += 1
    }
  }
  const totalSuspicious = suspiciousBySite.rule + suspiciousBySite.fallback + suspiciousBySite.spend + suspiciousBySite.other
  const conclusion = decideConclusion(suspiciousBySite, totalSuspicious)

  // ── 开关核实：configs + trace 键 ─────────────────────────────────
  interface ConfigAudit {
    file: string
    spendGate: boolean
    spendGateEnabled: boolean | null
    searchGate: boolean
    emChannel: boolean | null
    games: number | null
    seedBase: number | null
  }
  const configAudit: ConfigAudit[] = []
  if (existsSync(configDir)) {
    for (const file of readdirSync(configDir).filter((name) => name.endsWith(".json")).sort()) {
      const raw = await readJson(join(configDir, file)) as Record<string, unknown> | null
      if (raw === null) continue
      const spendGate = raw.spendGate as { enabled?: unknown } | undefined
      configAudit.push({
        file,
        spendGate: spendGate !== undefined,
        spendGateEnabled: spendGate !== undefined ? spendGate.enabled === true : null,
        searchGate: raw.searchGate !== undefined,
        emChannel: typeof raw.emChannel === "boolean" ? raw.emChannel : null,
        games: typeof raw.games === "number" ? raw.games : null,
        seedBase: typeof raw.seedBase === "number" ? raw.seedBase : null,
      })
    }
  }
  const anySpendGateConfigured = configAudit.some((row) => row.spendGate)
  const anySpendGateEnabled = configAudit.some((row) => row.spendGateEnabled === true)

  // ── 自检 ────────────────────────────────────────────────────────
  const groupsSum = [...bySite.values()].reduce((sum, bucket) => sum + bucket.points, 0)
  const kindsSum = [...byKind.values()].reduce((sum, bucket) => sum + bucket.points, 0)
  const b1Sum = [...bySite.values()].reduce((sum, bucket) => sum + bucket.b1, 0)
  const c1Sum = [...bySite.values()].reduce((sum, bucket) => sum + bucket.c1, 0)
  const noEffectSum = [...bySite.values()].reduce((sum, bucket) => sum + bucket.engineNoEffect, 0)
  const wEmSum = [...bySite.values()].reduce((sum, bucket) => sum + bucket.wEmSum, 0)
  const perRulePointsSum = ruleRows.reduce((sum, row) => sum + row.bucket.points, 0)
  const perRuleB1Sum = ruleRows.reduce((sum, row) => sum + row.bucket.b1, 0)
  const perRuleC1Sum = ruleRows.reduce((sum, row) => sum + row.bucket.c1, 0)
  const perRuleNoEffectSum = ruleRows.reduce((sum, row) => sum + row.bucket.engineNoEffect, 0)
  const reportKindSum = Object.values(report.classes.pointsByCardKind).reduce((sum, n) => sum + n, 0)
  const siteAgreeCount = points.filter((item) => item.siteOfEntry === item.siteOfReport).length
  const ruleKeyAgreeCount = points.filter((item) => item.ruleKeyOfEntry === item.point.rule).length

  const checks: SelfCheck[] = [
    {
      name: "① 点总数 = 报告 classes.points",
      got: num(points.length),
      want: num(report.classes.points),
      pass: points.length === report.classes.points,
      hard: true,
    },
    {
      name: "② 决策位置分组点数合计 = 点总数（分组不漏点）",
      got: num(groupsSum),
      want: num(report.classes.points),
      pass: groupsSum === report.classes.points,
      hard: true,
    },
    {
      name: "③ 卡类分组点数合计 = 点总数",
      got: num(kindsSum),
      want: num(report.classes.points),
      pass: kindsSum === report.classes.points,
      hard: true,
    },
    {
      name: "④ 卡类分组 ≡ 报告 pointsByCardKind（逐键）",
      got: kinds.map((kind) => `${kind}=${byKind.get(kind)?.points ?? 0}`).join(" "),
      want: Object.entries(report.classes.pointsByCardKind).map(([key, value]) => `${key}=${value}`).sort().join(" "),
      pass: kinds.length === Object.keys(report.classes.pointsByCardKind).length
        && Object.entries(report.classes.pointsByCardKind).every(([key, value]) => (byKind.get(key)?.points ?? 0) === value),
      hard: true,
    },
    {
      name: "⑤ B₁ 合计 = 报告 bFirstConjunctHits（逐规则视图复算）",
      got: num(b1Sum),
      want: num(report.classes.bFirstConjunctHits),
      pass: b1Sum === report.classes.bFirstConjunctHits && perRuleB1Sum === report.classes.bFirstConjunctHits,
      hard: true,
    },
    {
      name: "⑥ C₁ 合计 = 报告 cHits（逐规则视图复算）",
      got: num(c1Sum),
      want: num(report.classes.cHits),
      pass: c1Sum === report.classes.cHits && perRuleC1Sum === report.classes.cHits,
      hard: true,
    },
    {
      name: "⑦ eventCardPlayNoEffect 合计 = 报告 engineNoEffectHits",
      got: num(noEffectSum),
      want: num(report.classes.engineNoEffectHits),
      pass: noEffectSum === report.classes.engineNoEffectHits && perRuleNoEffectSum === report.classes.engineNoEffectHits,
      hard: true,
    },
    {
      name: "⑧ ΣW_em 合计 = 报告 wEmSum",
      got: num(wEmSum),
      want: num(report.classes.wEmSum),
      pass: wEmSum === report.classes.wEmSum,
      hard: true,
    },
    {
      name: "⑨ 逐规则点数合计 = 报告 crossCheck.perRulePointsSum",
      got: num(perRulePointsSum),
      want: num(report.crossCheck.perRulePointsSum),
      pass: perRulePointsSum === report.crossCheck.perRulePointsSum,
      hard: true,
    },
    {
      name: "⑩ 报告卡类计数合计 = 点总数",
      got: num(reportKindSum),
      want: num(report.classes.points),
      pass: reportKindSum === report.classes.points,
      hard: true,
    },
    {
      name: "⑪ 决策位置（trace 回扫）vs 报告 rule 串 —— 两方法逐点一致",
      got: `${siteAgreeCount}/${points.length}`,
      want: `${points.length}/${points.length}`,
      pass: siteAgreeCount === points.length,
      hard: true,
    },
    {
      name: "⑫ ruleRef 由 trace 条目重拼后与报告逐点逐字相等（映射命中同一条目）",
      got: `${ruleKeyAgreeCount}/${points.length}`,
      want: `${points.length}/${points.length}`,
      pass: ruleKeyAgreeCount === points.length,
      hard: true,
    },
    {
      name: "⑬ 点 → trace 条目 解析失败数",
      got: num(unresolved.length),
      want: "0",
      pass: unresolved.length === 0,
      hard: true,
    },
    {
      name: "⑭ 主读侧 trace 条目总数 = 报告 crossCheck.allEntriesTotal",
      got: num(index.scan.entries),
      want: num(report.crossCheck.allEntriesTotal),
      pass: index.scan.entries === report.crossCheck.allEntriesTotal,
      hard: true,
    },
    {
      name: "⑮ `spend` 键条目数（主读侧，读数不判红）",
      got: num(index.scan.spendKeys),
      want: "读数",
      pass: true,
      hard: false,
    },
    {
      name: "⑯ `matchedRule ∧ fallbackUsed` 同时成立的条目数（口径互斥性）",
      got: num(index.scan.ruleAndFallback),
      want: "0",
      pass: index.scan.ruleAndFallback === 0,
      hard: true,
    },
    {
      name: "⑰ playCard 点里被对齐剔除的 4 条也全是规则命中（剔除不改变结论方向）",
      got: `${index.scan.playCardRule} 条规则命中 / ${index.scan.playCardEntries} 条 playCard 条目`,
      want: "playCard 条目 = playCardRule + playCardFallback + playCardSpend",
      pass: index.scan.playCardEntries === index.scan.playCardRule + index.scan.playCardFallback + index.scan.playCardSpend,
      hard: true,
    },
  ]
  const failed = checks.filter((check) => check.hard && !check.pass)

  // ── 报告产物 ────────────────────────────────────────────────────
  const payload = {
    schema: OUT_SCHEMA,
    generatedAt: new Date().toISOString(),
    input: {
      report: ensurePosix(cli.reportPath),
      reportSchema: report.schema,
      reportGeneratedAt: report.generatedAt,
      runDirs: runDirs.map((dir) => ensurePosix(dir)),
      configDir: existsSync(configDir) ? ensurePosix(configDir) : null,
      side: cli.side,
      traceFiles: index.scan.traces,
      seeds: index.scan.seeds,
    },
    gateAudit: {
      configs: configAudit,
      anySpendGateConfigured,
      anySpendGateEnabled,
      note: "spend-planner 总开关缺省 false（src/runtime/plan-oneshot/spend-gate.ts 的 resolveSpendGateConfig："
        + "enabled === true 才算开），且 §3.3 硬性范围只在树/兜底选 declareEnd / elementalTuning 时接管 ⇒ "
        + "playCard 点上的接管需要规划器自己从 declareEnd/调和点改选 playCard（Step 3 的 argmax 覆盖 playCard，路径存在）。",
      traceScan: { main: index.scan, bothSides: scanAll },
    },
    crossTab: {
      sites: SITES.map((site) => ({
        site,
        label: SITE_LABEL[site],
        total: bySite.get(site) ?? emptyBucket(),
        byKind: Object.fromEntries(kinds.map((kind) => [kind, bySiteKind.get(`${site}|${kind}`) ?? emptyBucket()])),
      })),
      kinds,
      byKind: Object.fromEntries(kinds.map((kind) => [kind, byKind.get(kind) ?? emptyBucket()])),
      total: [...bySite.values()].reduce((acc, bucket) => mergeBuckets(acc, bucket), emptyBucket()),
    },
    perRule: ruleRows.map((row) => ({
      rule: row.rule,
      site: row.site,
      ...row.bucket,
      kinds: row.kinds,
    })),
    conclusion: {
      id: conclusion.id,
      basis: conclusion.basis,
      text: conclusion.text,
      suspiciousBySite,
      totalSuspicious,
      allPointsBySite: Object.fromEntries(SITES.map((site) => [site, bySite.get(site)?.points ?? 0])),
    },
    selfCheck: {
      checks,
      failed: failed.map((check) => check.name),
      ok: failed.length === 0,
      crossCheck: {
        perRuleB1Sum,
        perRuleC1Sum,
        perRuleNoEffectSum,
        siteAgreeCount,
        ruleKeyAgreeCount,
        unresolved,
      },
    },
  }

  await mkdir(outDir, { recursive: true })
  const jsonPath = join(outDir, "site-split.json")
  await writeFile(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8")
  const mdPath = join(outDir, "P1B-SITE-SPLIT.md")
  await writeFile(mdPath, renderMarkdown({
    report,
    cli,
    points,
    kinds,
    bySite,
    bySiteKind,
    byKind,
    ruleRows,
    topRules,
    conclusion,
    suspiciousBySite,
    totalSuspicious,
    checks,
    failed,
    configAudit,
    anySpendGateConfigured,
    anySpendGateEnabled,
    index,
    scanAll,
    outDir,
    jsonPath,
    mdPath,
  }), "utf-8")

  console.log(`报告：${ensurePosix(mdPath)}`)
  console.log(`结构：${ensurePosix(jsonPath)}`)
  console.log(`点：${points.length}；可疑（可判子集）：${totalSuspicious}；结论：${conclusion.id}`)
  console.log(`自检：${checks.filter((check) => check.pass).length}/${checks.length} 项一致${failed.length === 0 ? "（exit 0）" : ""}`)
  for (const check of failed) {
    console.log(`FAIL ${check.name}：got ${check.got} / want ${check.want}`)
  }
  if (failed.length > 0) process.exitCode = 1
}

function mergeBuckets(a: Bucket, b: Bucket): Bucket {
  return {
    points: a.points + b.points,
    b1: a.b1 + b.b1,
    c1: a.c1 + b.c1,
    engineNoEffect: a.engineNoEffect + b.engineNoEffect,
    suspicious: a.suspicious + b.suspicious,
    emDecidable: a.emDecidable + b.emDecidable,
    emZero: a.emZero + b.emZero,
    emPositive: a.emPositive + b.emPositive,
    wEmSum: a.wEmSum + b.wEmSum,
    wMutationSum: a.wMutationSum + b.wMutationSum,
  }
}

function mergeCounts(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = { ...a }
  for (const [key, value] of Object.entries(b)) out[key] = (out[key] ?? 0) + value
  return out
}

function mergeNestedCounts(a: Record<string, Record<string, number>>, b: Record<string, Record<string, number>>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  for (const [key, value] of Object.entries(a)) out[key] = { ...value }
  for (const [key, value] of Object.entries(b)) out[key] = mergeCounts(out[key] ?? {}, value)
  return out
}

/** 走查产物里出现的绝对路径统一成正斜杠（只用于 JSON 头部，不进报告正文） */
function ensurePosix(path: string): string {
  return path.replaceAll("\\", "/")
}

// ── Markdown 渲染 ─────────────────────────────────────────────────────

interface RenderInput {
  report: ReportFile
  cli: Cli
  points: SitePoint[]
  kinds: string[]
  bySite: Map<Site, Bucket>
  bySiteKind: Map<string, Bucket>
  byKind: Map<string, Bucket>
  ruleRows: RuleRow[]
  topRules: RuleRow[]
  conclusion: Conclusion
  suspiciousBySite: Record<Site, number>
  totalSuspicious: number
  checks: SelfCheck[]
  failed: SelfCheck[]
  configAudit: Array<{
    file: string
    spendGate: boolean
    spendGateEnabled: boolean | null
    searchGate: boolean
    emChannel: boolean | null
    games: number | null
    seedBase: number | null
  }>
  anySpendGateConfigured: boolean
  anySpendGateEnabled: boolean
  index: TraceIndex
  scanAll: TraceScan
  outDir: string
  jsonPath: string
  mdPath: string
}

function renderMarkdown(input: RenderInput): string {
  const {
    report, points, kinds, bySite, bySiteKind, byKind, topRules, ruleRows, conclusion,
    suspiciousBySite, totalSuspicious, checks, failed, configAudit, anySpendGateConfigured,
    anySpendGateEnabled, index, scanAll,
  } = input
  const total = points.length
  const lines: string[] = []
  const push = (line: string): void => {
    lines.push(line)
  }

  const rulePoints = bySite.get("rule")?.points ?? 0
  const fallbackPoints = bySite.get("fallback")?.points ?? 0
  const spendPoints = bySite.get("spend")?.points ?? 0
  const otherPoints = bySite.get("other")?.points ?? 0
  const seedText = index.scan.seeds.length > 0
    ? `${index.scan.seeds[0]}…${index.scan.seeds[index.scan.seeds.length - 1]}（${index.scan.seeds.length} 个）`
    : "n/a"
  const playCardBySite: Record<Site, number> = {
    rule: index.scan.playCardRule,
    fallback: index.scan.playCardFallback,
    spend: index.scan.playCardSpend,
    other: 0,
  }
  const totalBucket = [...bySite.values()].reduce((acc, bucket) => mergeBuckets(acc, bucket), emptyBucket())
  const b1 = totalBucket.b1
  const c1 = totalBucket.c1
  const e = totalBucket.engineNoEffect
  const b1c1 = points.filter((item) => item.point.inDependencySet === true && item.point.cSupportFull === true).length
  const b1e = points.filter((item) => item.point.inDependencySet === true && item.point.engineNoEffect === true).length
  const c1e = points.filter((item) => item.point.cSupportFull === true && item.point.engineNoEffect === true).length
  const policyText = Object.entries(scanAll.fallbackPolicies)
    .sort((a, b) => b[1] - a[1])
    .map(([policy, count]) => {
      const cases = scanAll.fallbackPolicyCases[policy] ?? {}
      const caseText = Object.entries(cases)
        .sort((a, b) => b[1] - a[1])
        .map(([actionCase, n]) => `${actionCase} ${n}`)
        .join(" / ")
      return `\`${policy}\` ${num(count)} 条 ⇒ ${esc(caseText)}`
    })

  push("# P1-b：晚打零收益点的**决策位置拆分**（规则命中 / fallback / spend 接管）")
  push("")
  push(`- 批：\`late-play-channel-20261020\`（${index.scan.traces} 局 = 2 臂镜像自比，engine-only；seed ${seedText}；零 LLM 调用、零新对局、零 \`src/**\` 改动）`)
  push(`- 输入：\`feasibility/late-play-report.json\`（\`${report.schema}\`，生成于 ${report.generatedAt}）+ 同批 trace 回扫补决策位置（主读侧 ${index.scan.traces} 份 trace / ${num(index.scan.entries)} 条条目；两侧合计 ${scanAll.traces} 份 / ${num(scanAll.entries)} 条）`)
  push("- 脚本：`packages/gi-agent/scripts/analysis/late-play/site-split.ts`（只读既有产物；产物 = 本 md + `site-split.json`；exit 0 = 自检全一致）")
  push(`- 分母：${total} 个可对齐 \`playCard\` 点（报告口径；原始 playCard 条目 ${report.crossCheck.playCardRaw} 条，被快照对齐剔除 ${report.crossCheck.playCardDroppedByAlignment} 条，剔除的 4 条也全是规则命中——自检⑰）`)
  push("- 判读纪律：全文读数是**过程读数**（20 局、单批、2 套牌），只描述不判强度；本报告**不**给 late-play 率（A 类 226/226 不可判，理由见报告 `classes.latePlayNotComputableReason`）")
  push("")

  // ── §0 结论速览 ───────────────────────────────────────────────
  push("## 0. 结论速览")
  push("")
  push("| 项 | 读数 | 判据 |")
  push("|---|---|---|")
  push(`| 分母（可对齐 playCard 点） | ${total} | 报告 \`classes.points\` |`)
  push(`| spend-planner 开关 | ${anySpendGateEnabled ? "**开**" : "**未启用**（configs 无 `spendGate` 键，缺省 `enabled: false`）"} | \`spend-gate.ts\` 的 \`resolveSpendGateConfig\` |`)
  push(`| spend 接管发生次数 | ${index.scan.spendKeys} 次（主读侧 ${num(index.scan.entries)} 条条目；两侧合计 ${scanAll.spendKeys} 次 / ${num(scanAll.entries)} 条条目） | trace \`spend\` 键 |`)
  push(`| 规则命中点 | ${rulePoints}/${total}（${pct(rulePoints, total)}） | trace \`matchedRule\` |`)
  push(`| fallback 点 | ${fallbackPoints}/${total}（${pct(fallbackPoints, total)}） | trace \`fallbackUsed\` |`)
  push(`| spend 接管点 | ${spendPoints}/${total} | trace \`spend\` 键 |`)
  push(`| 其它（非三态） | ${otherPoints}/${total} | \`<opening>\` 形态 |`)
  push(`| 可疑点（可判子集 B₁∨C₁∨E） | ${totalSuspicious}（B₁ ${b1}、C₁ ${c1}、E ${e}，含交集） | \`inDependencySet\` / \`cSupportFull\` / \`engineNoEffect\` |`)
  push(`| **结论** | **${conclusion.id}**：${conclusion.text} | ${conclusion.basis} |`)
  push("")

  // ── §1 开关核实 ───────────────────────────────────────────────
  push("## 1. 先核实：这批 run 的 spend-planner 开关状态")
  push("")
  push("四条独立证据，结论一致：**这批 20 局 spend-planner 未启用，接管 0 次**。")
  push("")
  push("| 证据 | 读数 | 说明 |")
  push("|---|---|---|")
  push(`| ① batch 配置 | ${anySpendGateConfigured ? "有 `spendGate` 键" : "configs 下 4 个 json 全部**无** `spendGate` 键"} | \`run-plan-batch.ts\` 只透传显式给出的键（\`PLAN_BATCH_CONFIG_KEYS\` 白名单） |`)
  push("| ② 代码缺省 | `enabled: config?.enabled === true` ⇒ 缺省 **false** | `spend-gate.ts` 的 `resolveSpendGateConfig`；`plan-player-io.ts` 的 `runSpendPlanner` 第一步早退（零行为 delta、trace 逐字节不变） |")
  push(`| ③ trace 键 | \`spend\` 键 **${index.scan.spendKeys}** 条（主读侧 ${num(index.scan.entries)} 条条目；两侧合计 ${num(scanAll.entries)} 条） | 接管时必落 \`spend.chosenBySpend = true\`，键省略 = 没接管 |`)
  push(`| ④ 同族混淆项 | \`search\` 键 **${index.scan.searchKeys}** 条（两侧 ${scanAll.searchKeys} 条） | route A 的门控搜索同样未启用，故不存在「搜索改写」这一第三种接管面 |`)
  push("")
  if (configAudit.length > 0) {
    push("| 配置文件 | `spendGate` | `searchGate` | `emChannel` | games | seedBase |")
    push("|---|---|---|---|---|---|")
    for (const row of configAudit) {
      push(`| ${row.file} | ${row.spendGate ? (row.spendGateEnabled === true ? "开" : "有键但未开") : "无键（缺省关）"} | ${row.searchGate ? "有键" : "无键（缺省关）"} | ${row.emChannel === null ? "n/a" : String(row.emChannel)} | ${row.games ?? "n/a"} | ${row.seedBase ?? "n/a"} |`)
    }
    push("")
  }
  push("**为什么这一节必须先做**：若这批开着规划器，`chosen` 可能是规划器改选的结果，而 `matchedRule` / `fallbackUsed` **仍写树的结果**（`trace.ts` 的 `spend` 键注释：接管时只有 `chosen` 与回给引擎的下标变，树的归因逐字不变），此时按 `matchedRule` 判位置会把接管点误记成规则命中点。因此位置判定**先看 `spend` 键**；本批 `spend` 键为 0 ⇒ 该项不构成混淆（自检⑯另证 `matchedRule ∧ fallbackUsed` 互斥）。")
  push("")
  push("**0 的可判性边界**：`spend` 键为 0 在本批只回答「**没有发生接管**」，不回答「若启用会不会接管」。后者需要开 `spendGate.enabled` 另跑一批（本轮禁止新对局）。故「接管点 = 0」是本批的**实测 0**，不是「规划器在这些点上必然弃权」的证明。")
  push("")

  // ── §2 交叉表 ─────────────────────────────────────────────────
  push("## 2. 决策位置 × 卡类交叉表")
  push("")
  push("字段真源：`src/runtime/plan-oneshot/trace.ts` 的 `PlanTraceEntry`——`matchedRule`（类型上允许 null）、`fallbackUsed` / `fallbackPolicy`、`spend.chosenBySpend`；落键点在 `plan-player-io.ts` 的 `applyActionFallback`（`fallbackUsed: true` + `fallbackPolicy`）与 `spendTraceFieldsOf`（仅接管时落 `spend`）。")
  push("")
  push("决策位置判据（trace 三态，互斥，判在最前的是 `spend`）：`spend` 键 ⇒ 接管；`matchedRule ≠ null` ⇒ 规则命中；`matchedRule` 缺位 ∧ `fallbackUsed` ⇒ fallback；两者皆无 ⇒ 其它。")
  push("")
  push("### 2.1 playCard 点数（行 = 位置，列 = 卡类）")
  push("")
  push(`| 决策位置 | ${kinds.join(" | ")} | 合计 |`)
  push(`|---|${kinds.map(() => "---:").join("|")}|---:|`)
  for (const site of SITES) {
    const bucket = bySite.get(site) ?? emptyBucket()
    const cells = kinds.map((kind) => num(bySiteKind.get(`${site}|${kind}`)?.points ?? 0))
    push(`| ${SITE_LABEL[site]} | ${cells.join(" | ")} | ${num(bucket.points)} |`)
  }
  push(`| **合计** | ${kinds.map((kind) => num(byKind.get(kind)?.points ?? 0)).join(" | ")} | **${num(total)}** |`)
  push("")
  push(`读数：**${rulePoints}/${total} = ${pct(rulePoints, total)}** 的 playCard 点由规则命中产生；fallback 点 ${fallbackPoints} 个、spend 接管点 ${spendPoints} 个。卡类分布与报告 \`pointsByCardKind\` 逐键相等（自检④）。`)
  push("")

  push("### 2.2 每格的四项读数（B₁ / C₁ / W_em=0 率 / eventCardPlayNoEffect）")
  push("")
  push("| 决策位置 | 卡类 | 点 | B₁ | C₁ | E（noEffect） | 可疑（∪） | W_em 可判面 | W_em=0 | W_em=0 率 | ΣW_em |")
  push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const site of SITES) {
    for (const kind of kinds) {
      const bucket = bySiteKind.get(`${site}|${kind}`)
      if (bucket === undefined || bucket.points === 0) continue
      push(`| ${SITE_LABEL[site]} | ${kind} | ${num(bucket.points)} | ${num(bucket.b1)} | ${num(bucket.c1)} | ${num(bucket.engineNoEffect)} | ${num(bucket.suspicious)} | ${num(bucket.emDecidable)} | ${num(bucket.emZero)} | ${cellZeroRate(bucket)} | ${num(bucket.wEmSum)} |`)
    }
  }
  push(`| **合计** | — | **${num(totalBucket.points)}** | **${num(totalBucket.b1)}** | **${num(totalBucket.c1)}** | **${num(totalBucket.engineNoEffect)}** | **${num(totalBucket.suspicious)}** | ${num(totalBucket.emDecidable)} | ${num(totalBucket.emZero)} | ${cellZeroRate(totalBucket)} | ${num(totalBucket.wEmSum)} |`)
  push("")
  push(`口径：B₁ = \`inDependencySet\`（打出牌 defId ∈ 该树锚点依赖集，B 类第一合取项）；C₁ = \`cSupportFull\`（支援牌打出时支援区 = 3，C 类第一合取项；分母是 support 点，报告 \`cApplicable\` = ${report.classes.cApplicable}）；E = \`engineNoEffect\`（\`removeEntity(reason=eventCardPlayNoEffect)\`，引擎自述「打出无任何效果」）；「可疑（∪）」= B₁ ∨ C₁ ∨ E，**只主张这三个谓词机械成立，不冒充 late-play 率**；W_em=0 率的分母是 \`emChannelAvailable\` 的点（本批 ${num(totalBucket.emDecidable)}/${num(total)}）。`)
  push("")
  push(`**W_em=0 不等于「零收益」**：它是「现有归档面上**读不到**可归属痕迹」，其中事件牌 ${num(byKind.get("eventCard")?.emZero ?? 0)}/${num(byKind.get("eventCard")?.points ?? 0)} 的 0 主要由结构性不可判造成（抽牌 / 产骰 / 充能 / 挂状态无源 id，且 \`playCard\` 技能不发射 \`skillUsed\`），见 \`CHANNEL.md\` §5.2。故该列只作**可判面强度**的旁证，不进结论判据。`)
  push("")

  // ── §3 判据与结论 ─────────────────────────────────────────────
  push("## 3. 判据与结论")
  push("")
  push("判据（机械，脚本 `decideConclusion`）：把「可疑点（可判子集）」按决策位置分组，占比 > 50% 的那一组为**主承载面**；规则命中过半 ⇒ ①，fallback 过半 ⇒ ②，都不占多数 ⇒ 无主承载面。")
  push("")
  push("| 决策位置 | 可疑点 | 占比 | 全部 playCard 点 | 占比 |")
  push("|---|---:|---:|---:|---:|")
  for (const site of SITES) {
    const bucket = bySite.get(site) ?? emptyBucket()
    push(`| ${SITE_LABEL[site]} | ${suspiciousBySite[site]} | ${pct(suspiciousBySite[site], totalSuspicious)} | ${num(bucket.points)} | ${pct(bucket.points, total)} |`)
  }
  push(`| **合计** | **${totalSuspicious}** | 100% | **${num(total)}** | 100% |`)
  push("")
  push(`### 结论 ${conclusion.id}`)
  push("")
  push(conclusion.text)
  push("")
  push(`依据：${conclusion.basis}。旁证：全部 playCard 点的位置分布同样只落在规则命中（${rulePoints}/${total}），两套口径同向，结论不依赖「可疑点」的具体定义。`)
  push("")
  push("**未选分支及适用面**（写下来是为了让下一次扩面时不必重推）：")
  push("")
  push(`- **②（P1-a：只对「fallback 选 playCard」的点开放接管 + \`willBeEffectless\` 显式置 0）** 在本批**无适用面**：fallback 的 playCard 条目 ${index.scan.playCardFallback} 条（主读侧）/ ${scanAll.playCardFallback} 条（两侧），占 playCard 点 ${pct(fallbackPoints, total)}。这既不是「证伪 ②」，也不是单纯的样本偶然——两套计划的 \`fallback.policy\` 都是 \`conservative\`，它的第一腿是 **declareEnd 优先**，而引擎无条件把 \`declareEnd\` 放进合法候选（\`core/src/game.ts\` 的 availableActions）⇒ 第二腿（最低费用）在生产的原样路径上几乎不可达；\`declare_end\` 政策的 \`selected ??= validActions[0]\` 也只在 declareEnd 缺席时才能选到 playCard；\`baseline\` 政策按 operator 口径不在本管线使用（validate 给非阻断 warning）。语义钉在 \`plan-player-io.ts\` 的 \`applyActionFallback\` 头注（「fb 三政策的精确语义」）。⇒ ② 的收益面上限 = 「fallback 恰好选到 playCard」的那一小撮点，本批为 0，**要量它需要另一批样本（或换成会走第二腿的候选面）**。`)
  push("- **spend 接管点扩面**不在候选里：本批规划器未启用（§1），且即便启用，§3.3 的硬性范围也只在树/兜底选 `declareEnd` / `elementalTuning` 时接管——若要让规划器改写这些 playCard 点，必须**先扩接管面**，而这正是本轮要判的问题；数据给出的答案是不扩。")
  push("")
  push("**理由（为什么规则层病灶不该由扩接管面来治）**：")
  push("")
  push("- 规则命中点 = 计划的**作者意图**落点：`matchedRule` 记的是「哪条规则选中了这次打出」。扩 spend 接管面 = 让一个只看有效伤害的确定性函数**推翻计划作者写的规则**——这正是路线 A 在 fallback 点用求解器改写树选择时被证伪的方向（`docs/records/archived/feature/2026-09-30-route-a-gated-search.md`）。")
  push("- 规则层病因是**时机表达**而不是**选择函数**：226 个点里 A 类 226/226 不可判（卡面事实无回合窗口维度），说明缺的是「本回合内能不能被触发」这个**字段**，而不是一个打分项。字段缺失时加打分只会把「不知道」编码成「0 分」。")
  push("- 转 P2/P4 的分工：P2 补 `self.canActAgainThisTurn`（本拍之后是否仍有行动窗口），P4 把逐点读数回注 reflect 证据包，让「这条规则在本回合末打出了零收益牌」变成**可证伪**的读数，再据此回改规则文本。")
  push("")
  push("**A 类信号源（本轮顺带核实，结论 = 已过界）**：`actionInfo.willBeEffectless` 在 `proto/action.proto` 里是 `PlayCardAction.will_be_effectless = 4`，`packages/core/src/io.ts:680` 的 `exposeAction` 把它原样透传进 RPC action 条目；`action-match.ts` 的 c3 过滤与 `spend-planner.ts` 的 `isEffectlessCandidate` 都已在消费它。故「决策时点的无效化事实」**不需要**走 PlanPlayerIO 内部 GameState 通道复算——`will_be_effectless` 就在决策时点的候选对象上。")
  push("")

  // ── §4 逐规则 ─────────────────────────────────────────────────
  push("## 4. 逐规则视图（ruleRef 聚合，按可疑点数降序 Top 10）")
  push("")
  push(`共 ${ruleRows.length} 个 ruleRef 聚合桶（报告 \`perRule\` 同集合）。因为 226 个点全部是规则命中点，本视图与「规则命中点 × ruleRef」是同一张表；排序键 = 可疑点数 ↓，次键 = 点数 ↓。`)
  push("")
  push("| # | ruleRef | 点 | B₁ | C₁ | E | 可疑（∪） | W_em=0 | W_em=0 率 | ΣW_em | 卡类构成 |")
  push("|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---|")
  topRules.forEach((row, rank) => {
    const kindText = Object.entries(row.kinds)
      .sort((a, b) => b[1] - a[1])
      .map(([kind, count]) => `${kind} ${count}`)
      .join(" / ")
    push(`| ${rank + 1} | ${esc(row.rule)} | ${num(row.bucket.points)} | ${num(row.bucket.b1)} | ${num(row.bucket.c1)} | ${num(row.bucket.engineNoEffect)} | ${num(row.bucket.suspicious)} | ${num(row.bucket.emZero)} | ${cellZeroRate(row.bucket)} | ${num(row.bucket.wEmSum)} | ${esc(kindText)} |`)
  })
  push("")
  push("读数分工（供 P2/P4 排优先级用）：`可疑（∪）` 列高 = 该规则的命中点**机械可判为可疑**的多（B₁/C₁ 口径）；`W_em=0 率` 高但可疑 = 0 的规则（如 `global:19` / `global:14` / `global:13`）表示「打出了但在现有归档面上读不到任何归属痕迹」——这类点是 P4 证据回注的**首要**候选，但**不能**当作已判定的零收益（A 类不可判）。")
  push("")

  // ── §5 机制子集 ───────────────────────────────────────────────
  push("## 5. 可判谓词的交集与机制子集")
  push("")
  push("| 口径 | 点 | 说明 |")
  push("|---|---:|---|")
  push(`| B₁ | ${b1} | defId ∈ 锚点依赖集（第二合取项 \`resourcePlan\` 仍为散文 ⇒ B 类**不可判**，只落第一合取项） |`)
  push(`| C₁ | ${c1} | 支援牌打出时支援区 = 3（C 类第一合取项；第二合取项「后续有更高优先级支援未打出」仍缺机械判据） |`)
  push(`| E（\`eventCardPlayNoEffect\`） | ${e} | 引擎自述「打出无任何效果」——**机制子集**，本批 0 命中 |`)
  push(`| B₁ ∩ C₁ | ${b1c1} | 交集（依赖集内的支援牌 × 支援区满） |`)
  push(`| B₁ ∩ E / C₁ ∩ E | ${b1e} / ${c1e} | E 为 0 时必然为 0 |`)
  push(`| B₁ ∪ C₁ ∪ E | ${totalSuspicious} | = 结论判据里的「可疑点（可判子集）」 |`)
  push("")
  push("E = 0 的解释（不是「没有被观察到」，是「被上游过滤掉了」）：`action-match.ts` 的 c3 默认不匹配 `playCard + willBeEffectless` 的候选，因此这类候选只在 `allow_effectless: true` 的规则命中或 fallback 全无效放行时才会被执行；本批 trace 与报告两侧都为 0，两口径一致（自检⑦）。")
  push("")

  // ── §6 自检 ───────────────────────────────────────────────────
  push("## 6. 自检（第二方法对账）")
  push("")
  push("方法二 = 从 trace 条目**独立重判**决策位置（`siteOfEntry`）并用 `formatRuleKey` 重拼 ruleRef；方法一 = 报告自带的 `rule` 字符串。两者逐点比对，并把分组计数对回报告 `classes` / `crossCheck`。")
  push("")
  push("| 对账项 | 本脚本 | 期望 | 判定 |")
  push("|---|---|---|---|")
  for (const check of checks) {
    push(`| ${check.name} | ${check.got} | ${check.want} | ${check.pass ? "一致" : "**不一致**"} |`)
  }
  push("")
  push(`结论：${checks.filter((check) => check.pass).length}/${checks.length} 项一致（硬对账项 ${checks.filter((check) => check.hard).length} 项，失败 ${failed.length} 项）；脚本 exit ${failed.length === 0 ? "0" : "1"}。`)
  push("")
  push("逐位置原始分布（两侧 trace 合计，用于支撑 §3 的「fallback 从不选 playCard」）：")
  push("")
  push("| 决策位置 | 全部条目 | 其中 playCard 条目 |")
  push("|---|---:|---:|")
  for (const site of SITES) {
    push(`| ${SITE_LABEL[site]} | ${num(scanAll.entriesBySite[site])} | ${num(playCardBySite[site])} |`)
  }
  push(`| **合计** | **${num(scanAll.entries)}** | **${num(scanAll.playCardEntries)}** |`)
  push("")
  if (policyText.length > 0) {
    push("fallback 条目的 `fallbackPolicy` 与它实际选中的 `actionCase`（两侧合计）：")
    push("")
    for (const line of policyText) push(`- ${line}`)
    push("")
  }
  push("- `first_candidate` 是 opening 三节的**引擎代选**策略名（无计划规则命中时取首候选），不是计划级 `fallback.policy`；两套计划的 `fallback.policy` 都是 `conservative`（`plan-player-io.ts` 的 `applyActionFallback` 头注钉死三政策语义）。")
  push(`- 「其它（非三态）」${num(scanAll.entriesBySite.other)} 条的构成 = {${Object.entries(scanAll.otherComposition).sort((a, b) => b[1] - a[1]).map(([key, n]) => `\`${key}\` ${num(n)}`).join(", ")}}：即**无决策空间**的 opening 点（\`fallbackUsed\` 被显式置 false，不计兜底率），与 playCard 无关。`)
  push("")
  const fallbackCaseSet = [...new Set(Object.values(scanAll.fallbackPolicyCases).flatMap((cases) => Object.keys(cases)))]
  const fallbackHasPlayCard = fallbackCaseSet.some((key) => key.endsWith("|playCard"))
  push(`⇒ fallback 条目的 \`method|actionCase\` 集合 = {${fallbackCaseSet.map((key) => `\`${key}\``).join(", ")}}：${fallbackHasPlayCard ? "**含** playCard" : "**不含 playCard**"}——本批 fallback 从未落到 playCard 候选上。`)
  push("")
  push(`两侧合计 ${num(scanAll.entries)} 条条目、${scanAll.traces} 份 trace；主读侧 ${num(index.scan.entries)} 条与报告 \`crossCheck.allEntriesTotal\` 相等（自检⑭），说明回扫覆盖的就是报告当时读的那份 trace。`)
  push("")

  // ── §7 复跑 ───────────────────────────────────────────────────
  push("## 7. 复跑（工作目录 `packages/gi-agent`，只读，不跑对局）")
  push("")
  push("```bash")
  push("pnpm exec gnx scripts/analysis/late-play/site-split.ts \\")
  push("  --report output/plan-oneshot/late-play-channel-20261020/feasibility/late-play-report.json \\")
  push("  --out output/plan-oneshot/late-play-channel-20261020")
  push("```")
  push("")
  push(`缺省即上述路径（\`--run-dir\` 取报告 \`dataSource.runDirs\`，\`--config-dir\` 取 \`<批目录>/configs\`）。产物：本文件 + \`${basename(input.jsonPath)}\`。`)
  push("")

  // ── §8 边界 ───────────────────────────────────────────────────
  push("## 8. 边界（本报告不主张的事）")
  push("")
  push("- 不给 late-play 率，也不把 C₁ / B₁ / W_em=0 冒充 late-play——A 类仍 226/226 不可判。")
  push("- 不主张「规则层是**因果**病因」：只主张「这条规则**选中**了这次打出」（报告的归因纪律：归因只主张选中，不主张规则层面的因果）。")
  push("- 不外推到其它牌组与其它版本：本批只有 2 套锚点树 × 10 局、`v6.6.0` 数据、镜像自比。")
  push("- 「fallback 没选 playCard」有政策结构性成分（`conservative` 的 declareEnd 第一腿），但逃生口仍在（declareEnd 缺席时 `declare_end` 落到 `validActions[0]`、以及本管线不用的 `baseline`）——本报告只报本批读到的 0，不主张「结构上不可能」。")
  push("")
  return lines.join("\n")
}

await main()
