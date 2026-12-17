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
 * build-manifest.mjs — 为「决策树 HTML 可视化」生成静态索引。
 *
 * 只读扫描 output 下各 tournament-* 数据集的 portfolios 目录
 * （各模型 × 各卡组单元 × 各层 × 各代），产出：
 *
 *   output/_viewer/manifest.json   纯元数据索引（树摘要 + 评分 + 卡组解码 + 每棵树冗余统计摘要）
 *   output/_viewer/pattern-stats.json  pattern-stats.ts 的逐树全量统计（含 issues）
 *   output/_viewer/names.json      defId → 中文名（静态扫描 @gi-tcg/data 的 JSDoc）
 *   output/_viewer/share-id.json   分享码字表（从 @gi-tcg/assets-manager 复制）
 *   output/_viewer/{index.html,viewer.css,viewer.js}   查看器本体（复制）
 *
 * 查看器运行时不重算任何东西：它按需 fetch 被点开的 plan JSON 原文，因此
 * 本索引只放「侧栏/总览/徽章」需要的摘要，不放规则正文。
 *
 * **冗余模式统计**（Redundancy 面板 / 徽章 / 代际 delta 的数据源）来自
 * pattern-stats.ts 的 `collectPlanPatternStats`（判据唯一来源，本脚本不重写判据）：
 * 本脚本写出一版 manifest 后调 `pattern-stats-export.ts`（tsx/gnx 跑 TS 源码），
 * 得到逐树统计，再把 `compact` 视图合并进 manifest 的每棵树（tree.stats）。
 * `pattern-stats.json` 带 `--prev` 增量：mtime+size 未变的树直接复用旧结果。
 *
 * 零依赖（只用 node:fs / node:path / node:child_process），用法：
 *   node scripts/plan-tree-viewer/build-manifest.mjs [--root output] [--only tournament-flash-2m,...] [--no-stats]
 *
 * 本模块的纯函数（mergeStatsIntoManifest 等）导出，供 smoke.mjs 直接 import 单测；
 * 直接执行时才跑 main()。
 */

import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, copyFileSync, statSync, renameSync, rmSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { basename, dirname, join, resolve, relative, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
// 代际变动判据的唯一来源 = viewer.js（浏览器与索引生成共用同一实现，避免两套口径）
import { diffPlans, ruleHitKey } from "./viewer.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const AGENT_PKG = resolve(HERE, "..", "..")
const REPO_ROOT = resolve(AGENT_PKG, "..", "..")

// ── 参数 ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { root: join(AGENT_PKG, "output"), only: null, stats: true, assets: true, ledger: true }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--root") out.root = resolve(argv[++i])
    else if (a === "--only") out.only = new Set(argv[++i].split(",").map((s) => s.trim()).filter(Boolean))
    else if (a === "--no-stats") out.stats = false
    else if (a === "--no-ledger") out.ledger = false
    else if (a === "--no-assets") out.assets = false
    // 目录常量在文件后半段才定义（parseArgs 是模块顶层就调用的）——这里只记原始值，稍后再 unshift
    else if (a === "--assets") out.assetsDir = resolve(argv[++i])
    else if (a === "--help" || a === "-h") {
      console.log("usage: node build-manifest.mjs [--root <output dir>] [--only <dataset,dataset>] [--no-stats] [--no-ledger] [--no-assets] [--assets <icon dir>]")
      process.exit(0)
    }
  }
  return out
}
/**
 * 直接执行才解析 argv。被 `serve.mjs` / `smoke.mjs` **import** 时必须用默认值——
 * 否则会把调用方的旗标（`--port` / `--no-open`…）当自己的参数吃掉，
 * 更糟的是 `--help` 会让 import 的那一方直接 `process.exit(0)`。
 * 导出的是**纯函数**，调用方显式传 `root`，不依赖这里的 `OUTPUT_DIR`。
 */
const IS_MAIN = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
const ARGS = IS_MAIN
  ? parseArgs(process.argv.slice(2))
  : { root: join(AGENT_PKG, "output"), only: null, stats: true, assets: true, ledger: true }
const OUTPUT_DIR = ARGS.root
const VIEWER_DIR = join(OUTPUT_DIR, "_viewer")
const MANIFEST_FILE = join(VIEWER_DIR, "manifest.json")
const STATS_FILE = join(VIEWER_DIR, "pattern-stats.json")
const STATS_BRIDGE = join(HERE, "pattern-stats-export.ts")
const LEDGER_FILE = join(VIEWER_DIR, "script-ledger.json")
const LEDGER_BRIDGE = join(HERE, "script-ledger-export.ts")

const readJson = (p) => JSON.parse(readFileSync(p, "utf-8"))
const tryReadJson = (p) => {
  try {
    return readJson(p)
  } catch {
    return null
  }
}
const listDir = (p) => (existsSync(p) ? readdirSync(p, { withFileTypes: true }) : [])

/**
 * 锚点断言旁档（`AnchorAssertionsV1`）的邻接查找。
 *
 * 两种落盘形态都要认（P11 起的 batch 归档与 author 直落）：
 *  1. `<planFile>.anchor-assertions.json`        —— author 起草时与计划同目录直落
 *  2. `<planFile 去 .json>.anchor-assertions.json` —— plan:batch 归档形态
 *     （`plan.side0.json` → `plan.side0.anchor-assertions.json`，与主计划同目录）
 *
 * 返回**解析后的整份旁档**（实测全库合计 ~200KB，直接进 manifest 比再开一条
 * fetch 通道简单得多；缺档返回 null）。
 */
export function readAnchorSidecar(planAbsPath) {
  const stem = planAbsPath.endsWith(".json") ? planAbsPath.slice(0, -5) : planAbsPath
  for (const cand of [`${planAbsPath}.anchor-assertions.json`, `${stem}.anchor-assertions.json`]) {
    if (!existsSync(cand)) continue
    const doc = tryReadJson(cand)
    // 只认锚点断言旁档（版本键是唯一判别依据，别把别的同名 JSON 吃进来）
    if (doc && typeof doc === "object" && typeof doc.version === "string" && doc.version.startsWith("AnchorAssertions")) {
      return doc
    }
  }
  return null
}

/**
 * 树旁档里的**本代产出模型**（`<out>.harness.json` 的 `model` 键，落档方 =
 * `plan-oneshot/cli/plan-landing.ts` 的 `writeHarnessSidecars`）。
 *
 * **为什么模型轴必须读它**（2026-10-13 修，现场 `offpolicy-reflect-probe-20261011`）：
 * `plan.author` 的语义是「**r0 起草者**」——它只在 `run-plan-author.ts` 被写入
 * （`author: get("author") ?? get("model") ?? …`），而 `plan:reflect` **原样沿用**
 * 基线的 `author`，从不改写（实测 `reflection.json.revisedPlan.author` 与
 * `harness.json.model` 在 48 棵树上不一致，author 恒为 r0 的作者）。
 * 于是「一条基线被 5 个模型各自反思」这类实验里，`author` 表达不了「本代是谁产出的」，
 * 模型身份只剩两处：**目录名**（`loop/<模型>/`，查看器刻意不读——历史上目录名不可靠）
 * 与**这个旁档**。旧数据集看不出问题，是因为它们的 r0 就是各模型自己起草的
 * （`plan:author --model X`），author 天然带上了模型名。
 *
 * 覆盖度：全库 1385 棵树里 664 棵有该旁档；其中 616 棵 `model === plan.author`，
 * **唯一不一致的 48 棵全在本数据集**（12 棵 `loop/<模型>/gen<N>` + 36 棵
 * `models/<模型>/…`）⇒ 用它当模型轴对其余 52 个数据集是**零变化**。
 * 缺档的情形（author 路径的 r0、`--turns 1` 的一次性路径、`plan:batch` 归档树）
 * 一律回落 `plan.author` —— 那些场合 author 就是产出者，回落是对的。
 *
 * 两种落盘形态都认（与 `readAnchorSidecar` 同形）：
 *   `<planFile>.harness.json` / `<planFile 去 .json>.harness.json`（批归档形态）。
 */
export function readHarnessModel(planAbsPath) {
  const stem = planAbsPath.endsWith(".json") ? planAbsPath.slice(0, -5) : planAbsPath
  for (const cand of [`${planAbsPath}.harness.json`, `${stem}.harness.json`]) {
    if (!existsSync(cand)) continue
    const doc = tryReadJson(cand)
    if (doc && typeof doc === "object" && typeof doc.model === "string" && doc.model) return doc.model
  }
  return null
}

/**
 * 代际链会被**模型轴**切开的组：同一 `(unit, layer, label)` 下出现 ≥2 个 `model`。
 *
 * 代际 diff（`plansByCtx` / `prevGenOf`）按 `${model}|${unit}|${layer}|${label}` 分组，
 * 所以「r0 由 A 起草、r≥1 由 B 反思」的混合形态会让这些代**分到不同模型组**，
 * ⓪ 变更面板静默缺席。既然模型轴取的是产出者（更符合导航直觉），这个代价就必须
 * **报出来**（构建日志 + `manifest.datasets[].modelSplits` + smoke 不变量），不许静默。
 *
 * **只对 `plans` 布局用**（`scanPlans` 里调用）：那里 `unit` = 目录路径、`model` = 树正文的
 * 产出者，两者独立，才有「同一单元跨模型」的可能。`portfolios` 布局的 `unit` 是
 * `<模型>/<版本>/` **下面**那一层，同一个 unit 名在不同模型目录下重复出现是**设计使然**
 * （「同代另一模型」并排对比正是靠它），拿这个函数去扫会得到一整片假阳性——
 * 实测 `tournament-flash-2m` 等 3 个锦标赛数据集会被误报。
 */
export function modelSplitKeys(trees) {
  const byGroup = new Map()
  for (const t of trees ?? []) {
    const key = `${t.unit}|${t.layer}|${t.label ?? ""}`
    if (!byGroup.has(key)) byGroup.set(key, new Set())
    byGroup.get(key).add(t.model)
  }
  return [...byGroup.entries()].filter(([, s]) => s.size > 1).map(([k, s]) => `${k} → ${[...s].join(" / ")}`)
}

/* ────────────── 测量读数（protocol v3 家族：plan:arena / plan:gate / plan:select / plan-iterate） ──────────────
   这些报告与决策树是**两份独立 JSON**，唯一的机械联系是 `planId`（内容 hash）。
   本段把磁盘上的报告按 planId 挂到树上，供「测量读数」区渲染。

   **尺度纪律（F10 勘误，2026-09-19）**：2026-09-19 之前的 `arena-report.json`
   （全库现存 22 份无一例外）的 `contrasts[].deltaWRpp` / `ci95` 是**半尺度**，
   且没有 `ci95Method`。读侧**绝不裸显示**这些字段：一律取 `deltaLogit`/`seLogit`
   现算全尺度 `(2σ(Δθ)−1)·100` 与 logistic 端点，并标注「legacy 半尺度（已重算）」。
   ───────────────────────────────────────────────────────────────────────── */

/** 读数报告文件名 → 解析器（递归发现时的白名单） */
const READING_REPORT_NAMES = new Set(["arena-report.json", "gate-report.json", "select-report.json"])

/**
 * 递归找读数报告。**只下探到实验用例目录**，显式剪掉已知的巨量子树
 * （`plans/` / `portfolios/` / `battles/` / `batches/` / `runs/` / `configs/` /
 * `game-*`）：报告落 `<ds>/<case>/{arena,gate,select}-report.json` 或
 * `<ds>/arenas/<arena>/…`，都不会在这些子树里，而它们是全库 3 万+ 文件的大头。
 */
const READING_PRUNE_DIRS = new Set(["plans", "portfolios", "battles", "batches", "runs", "configs", "usage"])
function findReadingReports(dir, depth = 0, out = []) {
  if (depth > 4) return out
  for (const e of listDir(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (READING_PRUNE_DIRS.has(e.name) || e.name.startsWith("game-") || e.name.startsWith("_")) continue
      findReadingReports(p, depth + 1, out)
    } else if (e.isFile() && READING_REPORT_NAMES.has(e.name)) {
      out.push(p)
    }
  }
  return out
}

/** 相对路径（仓库根）→ 统一正斜杠形态；绝对路径原样返回（报告里两种都出现过） */
function normalizeReportPath(p) {
  if (typeof p !== "string" || !p) return null
  const s = p.split("\\").join("/")
  const at = s.indexOf("output/")
  return at >= 0 ? s.slice(at) : s
}

/** arena 报告 → 逐 planId 读数（BT θ/SE/Elo + 节点胜率 + 逐配对对比） */
function readingsFromArena(doc, relPath) {
  const out = new Map()
  const contrasts = doc?.bt?.primary?.contrasts ?? []
  const byId = new Map((doc?.nodes ?? []).map((n) => [n.id, n]))
  const readById = new Map((doc?.nodeReadings ?? []).map((n) => [n.id, n]))
  const pairsByLabel = new Map()
  for (const p of doc?.pairs ?? []) {
    for (const label of [p.a, p.b]) {
      if (!pairsByLabel.has(label)) pairsByLabel.set(label, [])
      pairsByLabel.get(label).push(p)
    }
  }
  const seen = new Set()
  for (const n of doc?.nodes ?? []) {
    const pid = n.planId
    if (typeof pid !== "string" || !pid) continue
    if (!seen.has(pid)) {
      seen.add(pid)
      out.set(pid, { report: relPath, planFile: normalizeReportPath(n.planFile), label: n.id, kind: n.kind ?? null, deckCode: n.deckCode ?? null })
    }
    const rec = out.get(pid)
    const r = readById.get(n.id)
    if (r) {
      rec.winRate = r.winRate ?? null
      rec.drawShare = r.drawShare ?? null
      rec.decisiveShare = r.decisiveShare ?? null
      rec.stallShare = r.stallShare ?? null
      rec.games = r.games ?? null
      rec.slots = r.slots ?? null
    }
    const theta = doc?.bt?.primary?.ratings?.[n.id]
    const se = doc?.bt?.primary?.ratingStandardErrors?.[n.id]
    const elo = doc?.bt?.primary?.ratingsElo?.[n.id]
    rec.bt = {
      theta: theta ?? null,
      se: se ?? null,
      elo: elo ?? null,
      anchorId: doc?.bt?.primary?.anchorId ?? null,
      converged: doc?.bt?.primary?.converged ?? null,
      unrateable: (doc?.bt?.primary?.unrateableIds ?? []).includes(n.id),
    }
    rec.contrasts = contrasts
      .filter((c) => c.a === n.id || c.b === n.id)
      .map((c) => ({ a: c.a, b: c.b, deltaLogit: c.deltaLogit ?? null, seLogit: c.seLogit ?? null, ci95Method: c.ci95Method ?? null, deltaWRppStored: c.deltaWRpp ?? null, ci95Stored: c.ci95 ?? null, resolvability: c.resolvability ?? null, uninformative: c.uninformative ?? null }))
    rec.pairs = (pairsByLabel.get(n.id) ?? []).map((p) => ({
      a: p.a, b: p.b, complete: p.complete ?? null, missing: p.missing ?? null,
      slots: p.slots ?? null, decisive: p.decisive ?? null, deltaWR: p.deltaWR ?? null,
      aWinRate: p.aWinRate ?? null, drawRate: p.drawRate ?? null, stall: p.stall?.stall ?? null, stallReasons: p.stall?.reasons ?? [],
    }))
  }
  return { byPlanId: out, meta: { params: doc?.params ?? null, achieved: doc?.achieved ?? null, warnings: doc?.warnings ?? [], guards: doc?.guards ?? null, version: doc?.version ?? null, tieMode: doc?.bt?.primary?.tieMode ?? null } }
}

/** gate 报告 → base/revised 两个 planId 各挂一条配对胜率闸读数 */
function readingsFromGate(doc, relPath) {
  const out = new Map()
  const paired = doc?.paired ?? null
  const common = {
    report: relPath,
    case: relPath.split("/").slice(-2, -1)[0] ?? null,
    verdict: doc?.verdict ?? null,
    exitCode: doc?.exitCode ?? null,
    // **采纳决策读 adoptionBlocked**，不是 verdict（普通 inconclusive 放行但留痕）
    adoptionBlocked: doc?.adoptionBlocked ?? null,
    adoptionNote: doc?.adoptionNote ?? null,
    verdictReason: doc?.verdictReason ?? null,
    verdictGuard: doc?.verdictGuard ?? null,
    n: paired?.n ?? null,
    meanDiff: paired?.meanDiff ?? null,
    meanDiffPp: paired?.meanDiffPp ?? null,
    equivDeltaWrPp: paired?.equivDeltaWrPp ?? null,
    mde80Pp: paired?.mde80Pp ?? null,
    ci: paired?.ci ?? null,
    sign: paired?.sign ?? null,
    decisiveOnly: paired?.decisiveOnly ?? null,
    thresholds: doc?.thresholds ?? null,
    gameVersion: doc?.params?.gameVersion ?? null,
  }
  for (const [side, spec] of Object.entries(doc?.plans ?? {})) {
    const pid = spec?.planId
    if (typeof pid !== "string" || !pid) continue
    out.set(pid, { ...common, side, planFile: normalizeReportPath(spec?.planFile) })
  }
  return { byPlanId: out, meta: { version: doc?.version ?? null } }
}

/** select 报告（best-of-K）：候选排名 + 零收益率 */
function readingsFromSelect(doc, relPath) {
  const out = new Map()
  const ranking = doc?.selection?.ranking ?? []
  const byKey = new Map(ranking.map((r) => [r.key ?? r.id, r]))
  for (const c of doc?.candidates ?? []) {
    const pid = c.planId
    if (typeof pid !== "string" || !pid) continue
    const r = byKey.get(c.id) ?? null
    out.set(pid, {
      report: relPath,
      id: c.id,
      planFile: normalizeReportPath(c.planFile),
      runs: c.runs ?? null,
      paired: c.paired ?? null,
      noop: c.noop ?? null,
      warnings: c.warnings ?? [],
      rank: r?.rank ?? null,
      measurable: r?.measurable ?? null,
      primaryBand: r?.primaryBand ?? null,
      noopShare: r?.noopShare ?? null,
      winRate: r?.winRate ?? null,
      casts: r?.casts ?? null,
      pairedSlots: r?.pairedSlots ?? null,
      reason: r?.reason ?? null,
      selected: doc?.selection?.selected === c.id,
      primaryDiscriminates: doc?.selection?.primaryDiscriminates ?? null,
    })
  }
  return { byPlanId: out, meta: { reference: doc?.reference ?? null, params: doc?.selection?.params ?? null } }
}

/**
 * 数据集级的测量读数收集。
 *
 * **扫描面 = 整个 output 根**（不是单个数据集目录）：arena 的候选经常引用**别的数据集**
 * 的计划（`facility-ab/arena-d0` 比的是 `mesh-v2-p4-tournament/plans/…` 的树），
 * 按数据集目录扫描会一条都连不上。报告总数只有 28 份，全根扫描是廉价且正确的做法。
 *
 * 逐 planId 表留在全局索引里由调用方过滤；`reports` 带 dataset 归属，
 * `iterate` 是逐轮编排读数（anchor 模式无 planId ⇒ 只能数据集级）。
 */
export function collectReadings(scanRoot = OUTPUT_DIR) {
  const byPlanId = new Map()
  const reports = []
  const iterate = []
  for (const p of findReadingReports(scanRoot)) {
    const doc = tryReadJson(p)
    if (!doc || typeof doc !== "object") continue
    const rel = relative(scanRoot, p).split(sep).join("/")
    const name = p.split(sep).pop()
    let res = null
    if (name === "arena-report.json") res = readingsFromArena(doc, rel)
    else if (name === "gate-report.json") res = readingsFromGate(doc, rel)
    else if (name === "select-report.json") res = readingsFromSelect(doc, rel)
    if (!res) continue
    const dataset = rel.split("/")[0]
    for (const [pid, rec] of res.byPlanId) {
      const list = byPlanId.get(pid) ?? []
      list.push(rec)
      byPlanId.set(pid, list)
    }
    reports.push({ path: rel, dataset, kind: name.replace("-report.json", ""), ...res.meta, entries: res.byPlanId.size })
  }
  // iterate 编排器的逐轮读数（`<ds>/<mode>/summary.json`）；cross-pool 形态另作识别
  for (const dsEntry of listDir(scanRoot)) {
    if (!dsEntry.isDirectory() || dsEntry.name.startsWith("_")) continue
    const dsDir = join(scanRoot, dsEntry.name)
    for (const sub of listDir(dsDir)) {
      if (!sub.isDirectory() || READING_PRUNE_DIRS.has(sub.name) || sub.name.startsWith("game-") || sub.name.startsWith("_")) continue
      const sp = join(dsDir, sub.name, "summary.json")
      if (!existsSync(sp)) continue
      const doc = tryReadJson(sp)
      if (!doc) continue
      const rel = `${dsEntry.name}/${sub.name}/summary.json`
      if (doc.mode === "cross-pool" && Array.isArray(doc.arenaRows)) {
        iterate.push({
          path: rel,
          dataset: dsEntry.name,
          mode: "cross-pool",
          rounds: doc.rounds ?? null,
          rows: doc.arenaRows.map((r) => ({ label: r.label, planId: r.planId ?? null, round: r.round ?? null, startRound: r.startRound ?? null, model: r.model ?? null, rating: r.rating ?? null, se: r.se ?? null, elo: r.elo ?? null, winRate: r.winRate ?? null, draws: r.draws ?? null, decisiveShare: r.decisiveShare ?? null, stallShare: r.stallShare ?? null, games: r.games ?? null, unrateable: r.unrateable ?? null })),
          degraded: doc.degraded ?? null,
        })
      } else if (Array.isArray(doc.rounds_reading)) {
        iterate.push({
          path: rel,
          dataset: dsEntry.name,
          mode: doc.mode ?? "anchor",
          rounds: doc.rounds ?? null,
          seed: doc.seed ?? null,
          perArm: Object.fromEntries(
            doc.rounds_reading.map((r) => [
              String(r.round),
              Object.fromEntries(Object.entries(r.perArm ?? {}).map(([k, v]) => [k, { coverage: v?.coverage ?? null, fallbackRate: v?.fallbackRate ?? null, avgRounds: v?.avgRounds ?? null, batches: v?.batches ?? null }])),
            ]),
          ),
          armVsArm: Object.fromEntries(doc.rounds_reading.map((r) => [String(r.round), r.armVsArm ?? null])),
          failures: doc.failures ?? null,
          // anchor 模式的读数**不含 planId/planFile** ⇒ 只能数据集级显示，不假装能逐树挂
          perPlanJoinable: false,
        })
      }
    }
  }
  return { byPlanId, reports, iterate }
}

// ── 分享码解码（与 @gi-tcg/assets-manager src/sharing.ts 同构）─────────────
const SHARE_ID_PATH = join(REPO_ROOT, "packages", "assets-manager", "src", "data", "share_id.json")
const SHARE_ID_MAP = existsSync(SHARE_ID_PATH) ? readJson(SHARE_ID_PATH) : {}

function decodeRaw(src) {
  const bin = atob(src)
  const arr = Array.from(bin, (c) => c.codePointAt(0))
  if (arr.length !== 51) throw new Error("invalid share code length")
  const last = arr.pop()
  const reordered = [
    ...Array.from({ length: 25 }, (_, i) => (arr[2 * i] - last) & 0xff),
    ...Array.from({ length: 25 }, (_, i) => (arr[2 * i + 1] - last) & 0xff),
    0,
  ]
  const result = Array.from({ length: 17 }).flatMap((_, i) => [
    (reordered[i * 3] << 4) + (reordered[i * 3 + 1] >> 4),
    ((reordered[i * 3 + 1] & 0xf) << 8) + reordered[i * 3 + 2],
  ])
  result.pop()
  return result
}

/** deckCode → { characters: number[], cards: number[] }；失败返回 null */
function decodeDeck(code) {
  try {
    const raw = decodeRaw(code).map((shareId) => {
      const id = SHARE_ID_MAP[String(shareId)]
      if (!id) throw new Error(`unknown share id ${shareId}`)
      return Number(id)
    })
    return { characters: raw.slice(0, 3), cards: raw.slice(3) }
  } catch {
    return null
  }
}

// ── defId → 名称（静态扫描 @gi-tcg/data 的 JSDoc）──────────────────────────
const KIND_BY_BUILDER = {
  character: "character",
  skill: "skill",
  card: "card",
  summon: "summon",
  status: "status",
  combatStatus: "combatStatus",
  attachment: "attachment",
  extension: "extension",
}

function walkTsFiles(dir, acc = []) {
  for (const e of listDir(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory()) walkTsFiles(p, acc)
    else if (e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) acc.push(p)
  }
  return acc
}

/**
 * 从 @gi-tcg/data 源码抽 defId → [名称, 种类]。
 * JSDoc 块里 `@id <n>` 与 `@name <中文名>` 配对即一条记录；种类取自紧随其后的
 * `export const X = <builder>(<n>)` 链首调用。旧版本目录只补空缺，不覆盖现行值。
 */
function buildNames() {
  const dataSrc = join(REPO_ROOT, "packages", "data", "src")
  const names = {}
  if (!existsSync(dataSrc)) return names

  const files = walkTsFiles(dataSrc)
  // 现行版本先扫，old_versions 后扫补缺
  files.sort((a, b) => {
    const ao = a.includes(`${sep}old_versions${sep}`) ? 1 : 0
    const bo = b.includes(`${sep}old_versions${sep}`) ? 1 : 0
    return ao - bo
  })

  for (const file of files) {
    let src
    try {
      src = readFileSync(file, "utf-8")
    } catch {
      continue
    }
    const builderCalls = new Map()
    const callRe = /export const \w+(?:\s*:\s*[\w.<>]+)?\s*=\s*(\w+)\((\d+)\)/g
    let m
    while ((m = callRe.exec(src))) builderCalls.set(m[2], m[1])

    const blockRe = /\/\*\*([\s\S]*?)\*\//g
    while ((m = blockRe.exec(src))) {
      const block = m[1]
      const idM = block.match(/@id\s+(\d+)/)
      const nameM = block.match(/@name\s+([^\n*]+)/)
      if (!idM || !nameM) continue
      const id = idM[1]
      if (names[id]) continue
      const name = nameM[1].trim()
      if (!name) continue
      const builder = builderCalls.get(id)
      names[id] = [name, KIND_BY_BUILDER[builder] ?? "entity"]
    }
  }
  return names
}

// ── 树摘要 ─────────────────────────────────────────────────────────────────
// general.r0.json（无 label）与 single.0.r0.json / single.0-vs-0.r0.json 都要匹配
const PLAN_FILE_RE = /^(general|single)(?:\.([\w.-]+?))?\.r(\d+)\.json$/

/**
 * 计划文档的内容判别：**判据是内容，不是文件名**。
 * 新版 `plans/**` 布局的文件名五花八门（`single.r2.json` / `v1.seed99500010.json` /
 * `single.d0-mirror.s1.json` / `general.0.r0.json`），只有读进来才知道是不是一棵树。
 * 旁档（harness / prompt / reflection / replay-report / mesh-skeleton / alternates …）
 * 都由**文件名后缀**排除——它们的实际后缀各不相同，用白名单枚举不可靠，故用
 * 「plan 必备键」正向判别：有 planId + version + opening + rules 数组才算树。
 */
export function isPlanDoc(doc) {
  return Boolean(
    doc &&
      typeof doc === "object" &&
      typeof doc.planId === "string" &&
      typeof doc.version === "string" &&
      doc.opening != null &&
      Array.isArray(doc.rules),
  )
}

/** 旁档文件名后缀（`.fbfix.json` = 与主档逐字相同的归档副本，一并跳过） */
/**
 * 旁档文件名尾模式（**不是**决策树本体，扫描时要排除）。
 *
 * 判据是「最后两段」：`<stem>.<kind>.<json|txt|jsonl>`。所以 P11 的锚点阶段落档
 * `plan.side0.anchor.prompt.txt` / `plan.side0.anchor.transcript.jsonl` 由
 * `prompt` / `transcript` 两段兜住（`.anchor-assertions.json` 则由
 * `anchor-assertions` 兜住，比 `anchor` 更早匹配、语义也更准）。
 * 新增旁档时必须加进这张表：否则一旦它也带 planId+version+opening+rules，
 * `isPlanDoc` 就会把它误收成一棵「树」。
 */
const SIDECAR_SUFFIX_RE = /\.(harness|reflection|replay-report|anchor-assertions|anchor|mesh-skeleton|script-skeleton|alternates|candidate-review|route-compare|prompt|transcript|reasoning)\.(json|txt|jsonl)$/
const ARCHIVE_COPY_RE = /\.fbfix\.json$/
/**
 * `plan:batch` run 归档里的**树本体**：`battles|batches/<批>/…/plan.side<N>.json`。
 *
 * 它是 `battles` 布局的树源，**永远不是 `plans` 布局的树**。两处依赖这条：
 *   - `hasRunDir` / `battleRunDirs`：命中即当 run 目录剪枝；
 *   - `scanPlans`：plans 根锚在数据集目录本身时（内容探针发现的无 `plans/` 形态，
 *     如 `offpolicy-reflect-probe-20261011/arena-gen3/runs/<对>/`）必须按名剔掉，
 *     否则每局归档都会被当成一棵「新树」重复索引（同一棵树按 run 目录出现多次）。
 */
const PLAN_SIDE_RE = /^plan\.side\d+(?:\.[^.]+)?\.json$/

/**
 * 文件名 → `{ layer, label, gen }`（plans 布局用；容忍各轮实验的命名漂移）。
 *
 *   single.r2.json              → single / null / r2
 *   single.d0-mirror.s1.json    → single / d0-mirror.s1 / r0
 *   general.0.r0.json           → general / 0 / r0
 *   v1.seed99500010.json        → general / v1.seed99500010 / r0   （策略形态 A/B 的命名）
 *
 * 只有 `general` / `single` 开头才认作「层」；其余整体进 label（进而下拉里
 * 每条产物各有其层，不会互相覆盖）。
 */
export function parsePlanName(fileName) {
  if (!fileName.endsWith(".json")) return null
  let head = fileName.slice(0, -5)
  let gen = null
  const m = /^(.*?)\.r(\d+)$/.exec(head)
  if (m) {
    head = m[1]
    gen = `r${m[2]}`
  }
  // `genExplicit` = 文件名**自己**带了 `r<N>`。缺省 `r0` 只是「文件名没说」，
  // 于是调用方可以用目录名（`gen<N>/`）补代际——见 scanPlans 的 gen 目录归一化。
  const genExplicit = Boolean(m)
  const segs = head.split(".")
  if (segs[0] === "general" || segs[0] === "single") {
    return { layer: segs[0], label: segs.slice(1).join(".") || null, gen: gen ?? "r0", genExplicit }
  }
  // 无名形态：`plan.json` / `plan.r1.json` / `plan.c1.json` / `plan.t2.json`…
  // 这是**批跑脚本的命名**（offpolicy-reflect-probe 一族：`control/run1/plan.c1.json`、
  // `loop/<模型>/gen<N>/plan.r<N>.json`），文件名不携带层/标签语义——路径（unit）才是
  // 分组坐标。塞进 label 只会在层下拉里显示成一串「plan.c1」噪音，故置 null。
  if (head === "plan" || head.startsWith("plan.")) {
    return { layer: "general", label: null, gen: gen ?? "r0", genExplicit }
  }
  return { layer: "general", label: head, gen: gen ?? "r0", genExplicit }
}

/**
 * 树摘要。`form` 由 `plan.version` 推出（GamePlanV2 = 意图网形态）——这是
 * mesh-v2-* 实验真正的对照组，**不能靠目录名猜**（同一目录下 v1/v2 混放的情形存在）。
 * `intents` 三键只在 V2 上非零，旧索引/旧树的形状逐字不变。
 */
function summarize(plan) {
  const rules = Array.isArray(plan.rules) ? plan.rules : []
  const phases = Array.isArray(plan.phases) ? plan.phases : []
  const intents = Array.isArray(plan.intents) ? plan.intents : []
  const opening = plan.opening ?? {}
  const actionMix = {}
  // 动作构成 = 全局链 + 阶段链 + 意图链（意图规则和全局规则一样会真的被选中，
  // 只统计全局链会让 V2 树的构成条严重偏小）
  const allRules = [...rules, ...phases.flatMap((p) => (Array.isArray(p?.rules) ? p.rules : [])), ...intents.flatMap((i) => (Array.isArray(i?.rules) ? i.rules : []))]
  for (const r of allRules) {
    const c = r?.then?.action_case
    if (typeof c === "string") actionMix[c] = (actionMix[c] ?? 0) + 1
  }
  const fieldTally = {}
  for (const r of allRules) {
    for (const w of Array.isArray(r?.when) ? r.when : []) {
      const head = String(w?.field ?? "").split(".").slice(0, 2).join(".")
      if (head) fieldTally[head] = (fieldTally[head] ?? 0) + 1
    }
  }
  const pred = plan.predictions ?? {}
  const hpCount = (hp) =>
    hp && typeof hp === "object"
      ? (Array.isArray(hp.protect) ? hp.protect.length : 0) +
        (Array.isArray(hp.preferDiscard) ? hp.preferDiscard.length : 0) +
        (Array.isArray(hp.latePlayMaxRound) ? hp.latePlayMaxRound.length : 0)
      : 0
  const handPolicyEntries = hpCount(plan.handPolicy) + intents.reduce((n, i) => n + hpCount(i?.handPolicy), 0)
  const stageCounts = { opening: 0, convert: 0, close: 0, unlabeled: 0 }
  for (const i of intents) {
    if (i?.phaseClass === "opening" || i?.phaseClass === "convert" || i?.phaseClass === "close") stageCounts[i.phaseClass]++
    else stageCounts.unlabeled++
  }
  const hasStageClasses = stageCounts.opening + stageCounts.convert + stageCounts.close > 0
  const ls = plan.localSearch && typeof plan.localSearch === "object" ? plan.localSearch : null
  return {
    planId: plan.planId ?? null,
    parentPlanId: plan.parentPlanId ?? null,
    createdAt: plan.createdAt ?? null,
    author: plan.author ?? null,
    gameVersion: plan.context?.gameVersion ?? null,
    opponentKind: plan.context?.opponent?.kind ?? null,
    opponentDeckCode: plan.context?.opponent?.deckCode ?? null,
    deckCode: plan.context?.deckCode ?? null,
    sampling: plan.sampling ?? null,
    /** "V1" | "V2"（决策树形态；V2 = 带意图网的 GamePlanV2） */
    form: plan.version === "GamePlanV2" ? "V2" : "V1",
    planVersion: plan.version ?? null,
    predictions: {
      winRateEstimate: pred.winRateEstimate ?? null,
      expectedRounds: pred.expectedRounds ?? null,
      confidence: pred.confidence ?? null,
      keyThreats: Array.isArray(pred.keyThreats) ? pred.keyThreats : [],
    },
    counts: {
      rules: rules.length,
      phases: phases.length,
      phaseRules: phases.reduce((n, p) => n + (Array.isArray(p?.rules) ? p.rules.length : 0), 0),
      intents: intents.length,
      intentRules: intents.reduce((n, i) => n + (Array.isArray(i?.rules) ? i.rules.length : 0), 0),
      intentEdges: intents.reduce((n, i) => n + (Array.isArray(i?.next) ? i.next.length : 0), 0),
      // 脚本台账（option sequences P1/P2）：静态声明面的**廉价提示**——
      // script-ledger-export.ts 据此跳过无脚本面的树（不读 plan、不读 trace）。
      // 0 是「确定没有」，缺键是「旧索引不知道」，两者不可混。
      scriptIntents: intents.filter((i) => Array.isArray(i?.script?.steps) && i.script.steps.length > 0).length,
      scriptSteps: intents.reduce((n, i) => n + (Array.isArray(i?.script?.steps) ? i.script.steps.length : 0), 0),
      chooseActive: Array.isArray(opening.chooseActive) ? opening.chooseActive.length : 0,
      mulligan: Array.isArray(opening.mulligan) ? opening.mulligan.length : 0,
      reroll: Array.isArray(opening.reroll) ? opening.reroll.length : 0,
      conditions: allRules.reduce((n, r) => n + (Array.isArray(r?.when) ? r.when.length : 0), 0),
      // ── L1 批次（2026-10-09/10）的顶层决策面段（全部是增量可选键 ⇒ 计数器恒有值）──
      // valuesKeys：`GamePlanV1.values` 的条目数（价值表；它自身不参与打分）
      valuesKeys: plan.values && typeof plan.values === "object" ? Object.keys(plan.values).length : 0,
      // budgetEntries：`budget.perTurn[]` 的配额条数（L1-9 声明式骰预算）
      budgetEntries: Array.isArray(plan?.budget?.perTurn) ? plan.budget.perTurn.length : 0,
      // scoreWeights：声明了 `then.scoreWeights` 的规则条数（L1-3/5 K1b 加权 tie-break）
      scoreWeights: allRules.filter((r) => r?.then?.scoreWeights != null).length,
      // ── V4 表达力 / 局部搜索计数 ──
      defeatChooseActive: Array.isArray(plan.onDefeatChooseActive) ? plan.onDefeatChooseActive.length : 0,
      rerollBuckets: (Array.isArray(opening.reroll) ? opening.reroll : []).filter((r) => Array.isArray(r?.buckets) && r.buckets.length > 0).length,
      handPolicyEntries,
      phaseClassIntents: stageCounts.opening + stageCounts.convert + stageCounts.close,
      earlyEndIntents: intents.filter((i) => i?.allowEarlyEndForInitiative === true).length,
      localSearchEnabled: ls?.enabled === true ? 1 : 0,
    },
    ...(hasStageClasses ? { v4StageCoverage: stageCounts } : {}),
    ...(ls
      ? {
          localSearch: {
            enabled: Boolean(ls.enabled),
            triggers: Array.isArray(ls.triggers) ? ls.triggers : [],
            maxDepth: ls.maxDepth ?? null,
            beamWidth: ls.beamWidth ?? null,
            maxNodes: ls.maxNodes ?? null,
            overrideMargin: ls.overrideMargin ?? null,
            includeOpponentReply: Boolean(ls.includeOpponentReply),
          },
        }
      : {}),
    actionMix,
    fieldTally,
    fallback: plan.fallback?.policy ?? null,
  }
}

// ── 单元 → 牌组（**必须允许一个单元有多个牌组**）──────────────────────────
//
// 血泪教训：单元级的牌组标签只能表达「一个单元 = 一套牌」，而 `plans/<模型>/` 这种
// 布局里一个目录常放好几套牌（实测 `candidates-ab-v40/plans/deepseek-v4.1-flash/`
// 下同时有 cand.d2/d5/d6 三套牌）。旧实现是「最后写入者胜」，于是后扫到的那套牌
// 会把同单元其它树的标签全部覆盖——页面上就出现「标着 莫娜/凝光/芭芭拉、内容却是
// 重云/雷电将军/申鹤（雷鹤）」这种张冠李戴。
//
// 现在的规矩：
//   1. **每棵树自己带牌组身份**（`ownCharacters` / `deckName`，都从它自己的
//      `context.deckCode` 解出）——这是唯一权威来源，UI 一律优先用它；
//   2. 单元级映射只在**该单元确实只有一套牌**时才写，一旦发现第二种就整体撤下，
//      并把单元记进 `unitMixed`，让 UI 有机会说「这个单元有 N 种牌组」而不是瞎标一套。

function makeUnitDeckIndex() {
  // labelKey 与 key 不是简单后缀关系（`model|version|unit` vs `model|unit`），
  // 撤下时必须按单元反查自己写过的那些键，不能用 endsWith 硬拼
  return { codes: new Map(), labels: new Map(), labelKeys: new Map(), names: new Map() }
}

/** 记一笔「这个单元下出现过这套牌」；`key` = `${model}|${unit}`，`labelKey` = `${model}|${version}|${unit}` */
function noteUnitDeck(idx, key, labelKey, deckCode, characters, deckName) {
  if (!idx.codes.has(key)) idx.codes.set(key, new Set())
  if (deckCode) idx.codes.get(key).add(deckCode)
  if (!idx.labelKeys.has(key)) idx.labelKeys.set(key, new Set())
  idx.labelKeys.get(key).add(labelKey)
  if (characters && !idx.labels.has(labelKey)) idx.labels.set(labelKey, characters)
  if (deckName && !idx.names.has(key)) idx.names.set(key, deckName)
}

/**
 * 收尾：把「多套牌」的单元的单元级标签**整体撤下**，并给出歧义清单。
 * 撤下而不是保留第一套，是因为单元级映射的语义就是「这个单元 = 这一套牌」；
 * 一旦不成立，留着任何一套都会误导（宁可没有，让 UI 走每棵树自己的牌组）。
 */
function finishUnitDeckIndex(idx) {
  const unitMixed = {}
  const unitDeckCount = {}
  for (const [key, set] of idx.codes) {
    unitDeckCount[key] = set.size
    if (set.size <= 1) continue
    unitMixed[key] = set.size
    for (const labelKey of idx.labelKeys.get(key) ?? []) idx.labels.delete(labelKey)
    idx.names.delete(key)
  }
  return {
    unitLabels: Object.fromEntries(idx.labels),
    unitDeckName: Object.fromEntries(idx.names),
    unitDeckCount,
    unitMixed,
  }
}

// ── 数据集扫描 ─────────────────────────────────────────────────────────────
// ── 数据集发现：两种树布局 ─────────────────────────────────────────────────
//
// A) `portfolios` 布局（锦标赛）：<ds>/portfolios/<模型>/<版本>/<单元>/plans/{general,single.<label>}.r<N>.json
//    → 代际轴 = r0/r1/r2…（反思轮次）
// B) `battles` 布局（plan:batch 实验 run 目录，如 output/seq-fields-*）：
//    <ds>/battles/<批名>/plan.side<N>.json
//    → 代际轴 = 手臂（off / on / oncons / base…），才是这类 A/B 实验真正要比的东西；
//      同一 plan 会在多个批目录里以相同 planId 重复出现（on-off 与 on-base 的 side0 是同一棵），
//      故按 planId 去重并记下全部出现位置。

/**
 * 手臂顺序 = 「上一代」的默认取法。控制组在前、处理组在后，处理组的变体接在其后：
 *   base → off → on → oncons
 * 于是 on 默认对比 off（头条 A/B），oncons 默认对比 on（变体增量）；其它组合从下拉任选。
 */
export const ARM_ORDER = ["base", "baseline", "off", "on", "onflag", "oncons", "ctrl", "anchor"]

/**
 * output/ 下含决策树的目录（自动发现，`_` 开头跳过）。
 *
 * 三种布局，**优先级 portfolios > plans > battles**：
 *   A) `portfolios`（锦标赛）：策划好的「模型 × 版本 × 卡组 × 层 × 代」产物树。
 *   B) `plans`（新版唯一权威树源）：`<ds>/plans/**` 下的计划文件，文件名/目录层次
 *      各轮实验不统一，故按**内容**判别、按**目录全路径**当卡组单元。
 *   C) `battles`（plan:batch run 目录归档）：`<ds>/battles/<批>/plan.side<N>.json`。
 *      **只有当数据集没有 plans/ 时才拿它当树源**——不然同一棵树会被索引两次
 *      （plans 是规范原档、battles 是跑过它的 run 目录）。
 *      有 plans/ 时 battles/ 仍会被读，但只用来挂**实战证据**（战绩 / 逐规则命中）。
 */
/**
 * 布局探针：目录里出现哪个子目录 ⇒ 哪种布局。**顺序即优先级**
 * （`plans` 是规范原档、`battles`/`batches` 只是跑到过它的 run 归档，
 *  同一个数据集两者都有时必须选 plans，否则同一棵树会被索引两次）。
 *
 * `batches` 与 `battles` 是同一布局的两个目录名：早期 plan:batch 落 `battles/`，
 * `scripts/ops/anchor-experiment.ts` / `plan-iterate.ts` 这套编排器落 `batches/`。
 */
export const LAYOUT_PROBES = [
  { dir: "portfolios", layout: "portfolios" },
  { dir: "plans", layout: "plans" },
  { dir: "out", layout: "v3" },
  { dir: "battles", layout: "battles" },
  { dir: "batches", layout: "battles" },
]

/** 判定单个目录是否为完整的演化臂目录（V3 / V4 单线或种群） */
function isV3ArmDir(d) {
  return (
    existsSync(join(d, "training-summary.json")) &&
    (existsSync(join(d, "g0", "proposal")) || existsSync(join(d, "author", "plans")))
  )
}

/**
 * O(1) 判定一个目录是否为 V3 / V3-Me / V4 演化管线实验根（多臂对照、单臂运行或直挂臂目录）。
 * 只检查顶层标记文件与一层子目录，绝不做深递归（供 build-manifest 与 serve 共用）。
 */
export function isV3EvolutionRoot(dir) {
  const outDir = join(dir, "out")
  if (existsSync(outDir)) {
    const hasArmMarkers = (d) =>
      existsSync(join(d, "training-summary.json")) ||
      existsSync(join(d, "author", "plans")) ||
      existsSync(join(d, "g0", "proposal")) ||
      existsSync(join(d, "inputs", "manifest.json"))
    if (existsSync(join(dir, "comparison.json"))) {
      for (const e of listDir(outDir)) {
        if (e.isDirectory() && hasArmMarkers(join(outDir, e.name))) return true
      }
    }
    if (
      existsSync(join(outDir, "training-summary.json")) &&
      (existsSync(join(outDir, "author", "plans")) || existsSync(join(outDir, "g0", "proposal")))
    ) {
      return true
    }
  }
  // V4 直挂臂目录形态（无 out/ 中间层，臂目录直接位于数据集根下）
  for (const e of listDir(dir)) {
    if (!e.isDirectory() || e.name.startsWith("_")) continue
    if (isV3ArmDir(join(dir, e.name))) return true
  }
  return false
}

/**
 * 命名布局探针：目录里出现哪个布局子目录 ⇒ 哪种布局（**只认命名形态**，判据不变）。
 *
 * 导出是给 smoke 做**交叉核对**用的：serve.mjs 出于「异步 I/O 不阻塞页面」的原因
 * 自己实现了一份等价判据（`probeRoot`），两者必须逐目录一致——`smoke.mjs` 会遍历
 * `output/` 全部顶层目录逐一比对，任何一方改了判据而另一方没跟上都会立刻红。
 */
export function probeNamedLayout(dir) {
  for (const p of LAYOUT_PROBES) {
    if (p.layout === "v3") {
      if (isV3EvolutionRoot(dir)) return "v3"
      continue
    }
    if (!existsSync(join(dir, p.dir))) continue
    // battles/batches 得真有 run 目录才算（空壳不算数据集）
    if (p.layout === "battles" && battleRunDirs(dir).length === 0) continue
    return p.layout
  }
  return null
}

/**
 * 一个「实验根」目录的**最终**布局判定；不入索引时返回 null。
 *
 * 与发现层的 `resolveDiscovery` 是同一套判据（命名探针 → exclude 表 → 嵌套实验根 →
 * 内容探针），只是把「被排除 / 无形」两种情形都折叠成 null。想区分
 * 「为什么没入索引」请用 `resolveDiscovery` / `discoveryAudit`。
 */
export function probeLayout(dir) {
  const r = resolveDiscovery(basename(dir), { root: dirname(dir) })
  return r.kind === "indexed" ? r.layout : null
}

/* ────────────── 数据集发现的**唯一实现**（build-manifest 与 serve.mjs 共用） ──────────────
   三态：`indexed`（入索引）/ `excluded`（人工裁定不索引）/ `unindexed`（无形）。

   顺序（缺一不可，且与 README §2 的表述逐条对应）：
     ① 命名布局探针——`portfolios` > `plans` > `battles|batches`（`probeNamedLayout`，判据不变）；
     ② `datasets.config.json` 的 `exclude`（人工裁定表）；
     ③ 嵌套实验根——任何子目录带 `plans/` ⇒ 该目录自己不建数据集（由第二层各自成集）；
     ④ **内容探针**——目录里 ≤`CONTENT_PROBE_MAX_DEPTH` 层「裸放」着合法 `GamePlanV1`
        ⇒ 当 `plans` 布局，根锚 = 该目录本身。

   ④ 是 2026-10-13 补的，用来堵一类**静默盲区**：树不落在 `plans/` 下、而是散在
   `control/run1/`、`loop/<模型>/gen<N>/` 这类目录里（现场见
   `output/offpolicy-reflect-probe-20261011`，60 棵树对查看器完全不可见）。
   只认 `plans`，**不认 battles 内容发现**：`plan.side*.json` 是 run 归档（同一棵树按
   对局出现几十次），拿它建树会把 `plan-oneshot/*-baseline-*` 那类归档目录也拉进来；
   它们只该作为**实战证据**挂在别的树上（`battleRoots(..., { all: true })`）。

   `exclude` 有意**只作用于 ④ 的候选**：① 命中的目录照旧入索引。否则一条
   `*-smoke-*` 这样的 glob 会把已经入索引的 `mesh-v2-p2-smoke-20260915` 误伤掉。
   ───────────────────────────────────────────────────────────────────────── */

const DATASETS_CONFIG_FILE = join(HERE, "datasets.config.json")
let datasetsConfigCache = null

/**
 * 读取人工裁定清单（缺文件 ⇒ 空表，不影响自动发现）。结果缓存（进程内不可变）。
 * 形状（`PlanTreeViewerDatasetsV1`）：
 *   `exclude[]`            `{ id: <id 或 glob>, why }` —— 内容探针候选的黑名单；
 *   `expectContentProbe[]`  `{ id, why }`              —— 内容探针命中的**正面台账**
 *                          （多一个/少一个都算「产物形态变了」，由 smoke 断言暴露）。
 */
export function loadDatasetsConfig(file = DATASETS_CONFIG_FILE) {
  if (file === DATASETS_CONFIG_FILE && datasetsConfigCache) return datasetsConfigCache
  const doc = existsSync(file) ? tryReadJson(file) : null
  const list = (k) => (Array.isArray(doc?.[k]) ? doc[k].filter((x) => x && typeof x.id === "string" && x.id) : [])
  const cfg = { version: doc?.version ?? null, exclude: list("exclude"), expectContentProbe: list("expectContentProbe") }
  if (file === DATASETS_CONFIG_FILE) datasetsConfigCache = cfg
  return cfg
}

/** `*` = 任意非 `/` 字符的 glob（只用于数据集 id，够用且不必引入正则转义坑） */
export function matchDatasetRule(rules, id) {
  for (const r of rules ?? []) {
    const pat = String(r.id)
    if (pat === id) return r
    if (!pat.includes("*")) continue
    const re = new RegExp(`^${pat.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`)
    if (re.test(id)) return r
  }
  return null
}

const CONTENT_PROBE_MAX_DEPTH = 4
/**
 * 内容探针的单文件体积上限（1MiB）。**必需**，理由是实测出来的：
 *   - 走到 `output/hidden-estimate-ab-v48-20261004` 这类目录时，`rl-dataset.*.json`
 *     是 600MB（`JSON.parse` 一个要 10~19s）、`*.shards/shard-*.json` 是 60MB、
 *     `captures-main` 下的 `game-*-p{0,1}.rl.json` 是 1~4MB——一次全库探针从 ~1s 被拖到 ~34s；
 *   - 但**真树没有那么大**：全库 1325 棵已索引树里最大的一棵是 **120KB**，中位数 20KB
 *     （`node -e` 直接 stat manifest 的 relPath 得出）。
 * 1MiB 相对最大真树留了 ~8 倍余量，同时把 RL 数据集整族挡在解析之外。
 * 超限文件**只跳过探针**：真被内容探针选中的目录，其树仍由 `scanPlans` 正常读入
 * （那里**没有**体积闸，命名布局与人工台账也不受影响）。产物形态再变时，
 * 若某个数据集只有一棵 >1MiB 的裸树，它不会自动入库——`discoveryAudit().unindexed`
 * 与重建日志会把它列出来（不静默），按 README §6 裁定即可。
 */
const CONTENT_PROBE_MAX_BYTES = 1 * 1024 * 1024

/** 探针候选文件名：排除旁档 / 归档副本 / run 归档树 / 逐局 trace 与 state log */
function isProbeCandidateName(name) {
  if (!name.endsWith(".json")) return false
  if (SIDECAR_SUFFIX_RE.test(name) || ARCHIVE_COPY_RE.test(name)) return false
  if (PLAN_SIDE_RE.test(name)) return false
  if (name.startsWith("plan_trace") || name.startsWith("game_state_log")) return false
  return true
}

/**
 * 目录里（≤ maxDepth 层）是否存在**裸放的**决策树文档。判据正反两面都用：
 * 正向 = `isPlanDoc`（`planId` + `version` + `opening != null` + `rules[]`），
 * 反向 = 旁档后缀 / run 归档名 / 逐局 trace 名 / 体积闸。
 * 剪枝：`_` 前缀、`game-*`（每局归档）与 `BATTLE_ROOT_SKIP`（布局目录 + 资产/日志/配置）。
 */
export function contentProbePlanDoc(dir, maxDepth = CONTENT_PROBE_MAX_DEPTH) {
  if (maxDepth < 0) return false
  const entries = listDir(dir)
  for (const e of entries) {
    if (!e.isFile() || !isProbeCandidateName(e.name)) continue
    const p = join(dir, e.name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (!st.isFile() || st.size > CONTENT_PROBE_MAX_BYTES) continue
    if (isPlanDoc(tryReadJson(p))) return true
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    if (e.name.startsWith("_") || e.name.startsWith("game-") || BATTLE_ROOT_SKIP.has(e.name)) continue
    if (contentProbePlanDoc(join(dir, e.name), maxDepth - 1)) return true
  }
  return false
}

/** 数据集目录下是否有子实验根（`<子目录>/plans`）——编排器产物，由第二层各自成集 */
function hasNestedExperimentRoot(dir) {
  return listDir(dir).some((c) => c.isDirectory() && !c.name.startsWith("_") && existsSync(join(dir, c.name, "plans")))
}

/**
 * 根锚 run 目录探针：**没有** `battles/` / `batches/` 命名根时，run 目录直接挂在数据集
 * 根下一层（`<手臂>/plan.side*.json`）。
 *
 * 现场（2026-11）：`run-plan-mixed-batch.ts` 的产物是
 * `output/mixed-batch-…/arm-<hex>/{plan.side0.json,summary.json,game-*}`。
 * 它既没有命名布局目录，内容探针又因名字闸（`plan.side*.json` 属 run 归档、不当树）不命中，
 * 于是整个数据集在侧栏里**不存在**。这一类按 **battles** 布局收（树 = run 目录里的
 * plan.side），不当裸树 plans —— run 归档的语义必须走 battles 扫描器，否则同一棵树会按
 * 对局出现几十次。
 *
 * 只看根下一层：再深就不是「数据集自己的 run 目录」，而是某个子实验的中间产物。
 */
function rootRunProbe(dir) {
  for (const e of listDir(dir)) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name.startsWith("game-")) continue
    if (BATTLE_ROOT_SKIP.has(e.name)) continue
    if (listDir(join(dir, e.name)).some((f) => f.isFile() && /^plan\.side\d+\.json$/.test(f.name))) return true
  }
  return false
}

/**
 * 三态解析一个候选数据集目录。返回
 * `{ id, kind: "indexed"|"excluded"|"unindexed", layout, plansRoot, source, why }`。
 * `source` ∈ `named`（命名布局）/ `content`（内容探针）/ `roots`（根锚 run 目录，
 * 2026-11 的 `arm-<hex>/plan.side*.json` 形态）；`plansRoot` 是相对数据集目录的
 * plans 根（命名形态与根锚形态恒 `"plans"`，内容探针形态恒 `"."` = 数据集目录本身）。
 */
export function resolveDiscovery(id, { root = OUTPUT_DIR, config = loadDatasetsConfig() } = {}) {
  const dir = join(root, id)
  const named = probeNamedLayout(dir)
  if (named) return { id, kind: "indexed", layout: named, plansRoot: "plans", source: "named", why: "" }
  const excluded = matchDatasetRule(config.exclude, id)
  if (excluded) return { id, kind: "excluded", layout: null, plansRoot: null, source: "exclude", why: excluded.why ?? "" }
  if (hasNestedExperimentRoot(dir)) {
    return { id, kind: "unindexed", layout: null, plansRoot: null, source: "nested", why: "嵌套实验根：子目录各自成数据集" }
  }
  if (contentProbePlanDoc(dir)) {
    return { id, kind: "indexed", layout: "plans", plansRoot: ".", source: "content", why: "" }
  }
  // ⑤ 根锚 run 目录（2026-11 新形态：`arm-<hex>/plan.side*.json` 直接挂在数据集根下）。
  // 判据排在内容探针之后：裸树 plans 优先，`plan.side*.json` 只在没有裸树时当 battles 收。
  if (rootRunProbe(dir)) {
    return { id, kind: "indexed", layout: "battles", plansRoot: "plans", source: "roots", why: "" }
  }
  return { id, kind: "unindexed", layout: null, plansRoot: null, source: null, why: "命名探针、内容探针与根锚 run 目录都未命中" }
}

/**
 * 一次完整的发现审计：顶层目录逐个数出三态 + 第二层嵌套数据集，并核对
 * `expectContentProbe` 正面台账。**这才是 `discoverDatasets` 的真身**，
 * 索引构建、serve 的保鲜判定与 smoke 的不变量断言共用同一份结果。
 */
export function discoveryAudit(root = OUTPUT_DIR, { config = loadDatasetsConfig() } = {}) {
  const indexed = []
  const excluded = []
  const unindexed = []
  for (const e of listDir(root)) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name === "node_modules") continue
    const r = resolveDiscovery(e.name, { root, config })
    if (r.kind === "indexed") indexed.push({ name: r.id, layout: r.layout, plansRoot: r.plansRoot, source: r.source })
    else if (r.kind === "excluded") excluded.push({ id: r.id, why: r.why })
    else unindexed.push({ id: r.id, reason: r.why })
    // 第二层：编排器产物（`<ds>/<子实验>/plans`）。**只认 plans/**（见 §2.1 三条边界）
    for (const c of listDir(join(root, e.name))) {
      if (!c.isDirectory() || c.name.startsWith("_")) continue
      const nestedId = `${e.name}/${c.name}`
      if (!existsSync(join(root, e.name, c.name, "plans"))) continue
      if (indexed.some((d) => d.name === nestedId)) continue
      indexed.push({ name: nestedId, layout: "plans", plansRoot: "plans", source: "nested" })
    }
  }
  indexed.sort((a, b) => a.name.localeCompare(b.name))
  excluded.sort((a, b) => a.id.localeCompare(b.id))
  unindexed.sort((a, b) => a.id.localeCompare(b.id))
  const contentProbe = indexed.filter((d) => d.source === "content").map((d) => d.name)
  const expected = (config.expectContentProbe ?? []).map((x) => x.id)
  return {
    indexed,
    excluded,
    unindexed,
    contentProbe,
    expected,
    /** 内容探针命中了台账外的目录 ⇒ 新形态产物落地，请裁定（smoke 会失败） */
    unexpected: contentProbe.filter((id) => !expected.includes(id)),
    /** 台账里的目录不再被内容探针命中 ⇒ 删了/改名了/退化成 run 归档了 */
    missing: expected.filter((id) => !contentProbe.includes(id)),
    /** exclude 条目缺 `why`（裁定必须写理由） */
    unreasoned: excluded.filter((x) => !x.why).map((x) => x.id),
  }
}

export function discoverDatasets(root = OUTPUT_DIR, opts = {}) {
  return discoveryAudit(root, opts).indexed.map(({ name, layout, plansRoot, source }) => ({ name, layout, plansRoot, source }))
}

/**
 * output/ 下含决策树的实验根（自动发现，`_` 开头跳过）。
 *
 * 实现见上方 `discoveryAudit`（三态 + 两层 + 内容探针 + 人工裁定表）。这里保留薄壳
 * 是为了不破坏既有调用方（smoke / 旧脚本）——**判据只有一份**，别再往这里加分支。
 *
 * **两层**扫描。第二层是 2026-09-19 补的：`scripts/ops/plan-iterate.ts`（以及它复用的
 * `anchor-experiment.ts`）会把实验根再套一层——
 *
 *   output/mini-tournament-20260919/
 *     base-run/{plans,batches}/…      ← anchor 实验的 r0 基线
 *     iterate/{plans,batches}/…       ← 迭代器逐轮产物
 *
 * 旧实现只看 `<数据集>/plans` 这一层，于是整个数据集对查看器不可见
 * （现场：mini-tournament-20260919 只有 base-run/ 与 iterate/ 两个子目录）。
 * 现在每个子实验根各自成为一个数据集，id 用相对路径（`mini-tournament-20260919/iterate`），
 * 于是其余所有维度（模型 / 卡组 / 层 / 代）都不用变。
 *
 * **嵌套层只认 `plans/`**，不认 `battles`/`batches`/`portfolios`：
 *   - 编排器（plan-iterate / anchor-experiment）必然同时写 plans 与 batches。
 *     嵌套层再认 batches 会把**同一批树按 run 目录二次索引**，而交叉评估的 run 目录名
 *     是「模型对 × 卡组对」（`<A>__<B>/d0-d1`），拿它当「代际」会得到一串不可读字符串；
 *   - 嵌套的 `portfolios/` 实测还有 `<arm>/<model>/<ver>/<unit>/plans` 这种多一层变体
 *     （plan-oneshot/whale-mama-*），现有 portfolios 扫描器读不了，认了只会多出空数据集。
 * 顶层的 battles/portfolios 照旧——那里是它们唯一的存在形式。
 *
 * 另有一条边界：**有子目录带 `plans/` 的目录自己不再走内容探针**——否则
 * `mini-tournament-20260919` 会把 `base-run/plans` 与 `iterate/plans` 的树**再索引一遍**
 * （同一棵树的第二份数据集副本）。
 */

/** battles/batches 下真正含 plan.side*.json 的批目录名（一层；递归版见 battleRunDirs） */
export function battlePairs(datasetDir) {
  const out = []
  for (const bdir of battleRoots(datasetDir)) {
    for (const e of listDir(bdir)) {
      if (!e.isDirectory()) continue
      const has = listDir(join(bdir, e.name)).some((f) => f.isFile() && /^plan\.side\d+\.json$/.test(f.name))
      if (has) out.push(e.name)
    }
  }
  return [...new Set(out)].sort()
}

/** run 归档的**命名**根目录：`battles/` 旧名、`batches/` 编排器用名 */
const NAMED_BATTLE_ROOTS = ["battles", "batches"]

/**
 * 发现额外 run 归档根时要跳过的子目录名：树归档（plans/portfolios）与元数据目录
 * （configs/ratings/notes…）不是 run 目录的家，且 plans/ 动辄上千个文件，
 * 走进去纯属浪费。
 */
const BATTLE_ROOT_SKIP = new Set([
  ...NAMED_BATTLE_ROOTS,
  "plans",
  "portfolios",
  "configs",
  "usage",
  "ratings",
  "assets",
  "docs",
  "logs",
  "notes",
  "tools",
  "node_modules",
])

/**
 * run 归档根目录。
 *
 * 命名根 = `battles/` + `batches/`（本节一直是这两处）。`all` 时另做**内容发现**：
 * 数据集的任何直接子目录里（≤3 层）藏着 `plan.side*.json` 的，也算 run 归档根 ——
 * 这一族目录名各写各的，实测：
 *
 *   arena/ arena-d0…/ arenas/   （plan:arena：`<根>/<分组>/runs/<对>`）
 *   tournament/                 （run 目录直接是子目录）
 *   battles-51/ run/ asym-run/  （旧脚本）
 *
 * 只放宽**实战证据**的收集面（`collectBattleEvidence`）。建树仍只认命名根：
 * 否则 arena 里每局归档的 plan.side*.json 会被当成新树重复索引
 * （`probeLayout` / `scanBattles` 走的都是默认根）。
 */
function battleRoots(datasetDir, { all = false } = {}) {
  const named = NAMED_BATTLE_ROOTS.map((n) => join(datasetDir, n)).filter((d) => existsSync(d))
  if (!all) return named
  const extra = listDir(datasetDir)
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("game-") && !BATTLE_ROOT_SKIP.has(e.name))
    .map((e) => join(datasetDir, e.name))
    .filter((d) => hasRunDir(d))
  return [...named, ...extra]
}

/** 目录里（≤4 层）是否存在含 plan.side*.json 的 run 目录；命中即剪枝（跳过 game-*） */
function hasRunDir(dir, maxDepth = 4, depth = 0) {
  if (depth > maxDepth) return false
  const entries = listDir(dir)
  if (entries.some((e) => e.isFile() && /^plan\.side\d+\.json$/.test(e.name))) return true
  return entries.some((e) => e.isDirectory() && !e.name.startsWith("game-") && hasRunDir(join(dir, e.name), maxDepth, depth + 1))
}

/**
 * battles/batches 下**递归**收集所有含 `plan.side<N>.json` 的 run 目录。
 * 版式在各轮实验间一直在长，实测至少四种：
 *
 *   battles/<批名>/plan.side0.json                      （最早）
 *   battles/<分组>/<手臂>/plan.side0.json                （网格锦标赛）
 *   batches/<模型>/d<N>/<seed>/<A>-<B>/plan.side0.json   （anchor-experiment）
 *   batches/<模型>/d<N>/r<N>/<A>-<B>/plan.side0.json     （plan-iterate）
 *
 * 所以这里只认「哪一级目录里有 plan.side*.json」，不假设层数。
 * 返回 `{ rel, dir, files }`；`rel` 是以 `/` 连接的分组路径，用于代际命名。
 *
 * `all: true` 时根目录另含内容发现的 arena/tournament 一类（见 battleRoots）。
 * `rootItself: true` 时把**数据集目录本身**也当 run 归档根（2026-11 根锚形态：
 * `mixed-batch-…/arm-<hex>/plan.side*.json`，没有 `battles/` 命名根）。只由
 * `scanBattles` 在 `rootRunProbe` 命中时打开——不要默认开：`all` 的额外根与
 * 「数据集根」叠在一起会把 `measure/` 一类证据目录里的 run 也当树。
 */
/**
 * V3 / V3-Me 演化管线的实战 run 目录扫描（O(臂数×轮数) 定向扫描，不盲爬整棵目录树）。
 *
 * 收集：
 * - 单线臂：`out[/<arm>]/r* /{evidence,parent,child,rating}/runs/*`
 * - 种群臂：`out[/<arm>]/g* /candidates/* /{quick,confirm,public-refs}/*` 与 `g* /rating/*`
 * 命中 `plan.side*.json` 即剪枝（不进 `game-*`）。
 */
export function v3BattleRunDirs(datasetDir) {
  const out = []
  const outDir = join(datasetDir, "out")
  const hasOut =
    existsSync(outDir) &&
    (existsSync(join(datasetDir, "comparison.json")) ||
      (existsSync(join(outDir, "training-summary.json")) &&
        (existsSync(join(outDir, "author", "plans")) || existsSync(join(outDir, "g0", "proposal")))))
  const armContainer = hasOut ? outDir : datasetDir

  const collectRun = (dir, rel) => {
    const entries = listDir(dir)
    const files = entries.filter((f) => f.isFile() && /^plan\.side\d+\.json$/.test(f.name)).map((f) => f.name)
    if (files.length) {
      out.push({ rel, dir, files: files.sort() })
      return true
    }
    return false
  }

  const scanArmRuns = (armDir, armPrefix) => {
    for (const e of listDir(armDir)) {
      if (!e.isDirectory()) continue
      // 单线臂：r0/r1...
      if (/^r\d+$/.test(e.name)) {
        for (const sub of ["evidence", "parent", "child", "rating"]) {
          const runsDir = join(armDir, e.name, sub, "runs")
          if (!existsSync(runsDir)) continue
          for (const opp of listDir(runsDir)) {
            if (!opp.isDirectory()) continue
            const rel = `${armPrefix}${e.name}/${sub}/${opp.name}`
            collectRun(join(runsDir, opp.name), rel)
          }
        }
      }
      // 种群臂：g0/g1...
      if (/^g\d+$/.test(e.name)) {
        const candsDir = join(armDir, e.name, "candidates")
        for (const cand of listDir(candsDir)) {
          if (!cand.isDirectory()) continue
          for (const phase of ["quick", "confirm", "public-refs"]) {
            const pDir = join(candsDir, cand.name, phase)
            if (!existsSync(pDir)) continue
            for (const opp of listDir(pDir)) {
              if (!opp.isDirectory()) continue
              const rel = `${armPrefix}${e.name}/cand-${cand.name.slice(0, 8)}/${phase}/${opp.name}`
              collectRun(join(pDir, opp.name), rel)
            }
          }
        }
        const ratingDir = join(armDir, e.name, "rating")
        for (const opp of listDir(ratingDir)) {
          if (!opp.isDirectory()) continue
          const rel = `${armPrefix}${e.name}/rating/${opp.name}`
          collectRun(join(ratingDir, opp.name), rel)
        }
      }
    }
  }

  if (hasOut && existsSync(join(datasetDir, "comparison.json"))) {
    for (const e of listDir(outDir)) {
      if (!e.isDirectory()) continue
      scanArmRuns(join(outDir, e.name), `${e.name}/`)
    }
  } else if (hasOut) {
    scanArmRuns(outDir, "")
  } else {
    for (const e of listDir(armContainer)) {
      if (!e.isDirectory() || e.name.startsWith("_")) continue
      const d = join(armContainer, e.name)
      if (isV3ArmDir(d)) scanArmRuns(d, `${e.name}/`)
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

export function battleRunDirs(datasetDir, maxDepth = 5, { all = false, rootItself = false } = {}) {
  if (all && isV3EvolutionRoot(datasetDir)) return v3BattleRunDirs(datasetDir)
  const out = []
  const walk = (dir, rel, depth) => {
    if (depth > maxDepth) return
    // 每层只读一次目录（旧实现 listDir 调了两次）。
    const entries = listDir(dir)
    const files = entries.filter((f) => f.isFile() && /^plan\.side\d+\.json$/.test(f.name)).map((f) => f.name)
    if (files.length) {
      // 命中 run 目录即剪枝：run 目录里除 plan.side*.json 还有每局一个 game-*/，
      // 继续往下会把整棵对局日志树走一遍（output/ 下是几万次 I/O），而 run 目录
      // 不会嵌套 run 目录 —— 与 serve.mjs 的 listBattlePlans 同一判据。
      out.push({ rel, dir, files: files.sort() })
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(join(dir, e.name), rel ? `${rel}/${e.name}` : e.name, depth + 1)
    }
  }
  for (const bdir of battleRoots(datasetDir, { all })) walk(bdir, "", 0)
  if (rootItself && !battleRoots(datasetDir, { all }).includes(datasetDir)) walk(datasetDir, "", 0)
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

/**
 * 手臂词表。`anchor` / `ctrl` 是 anchor-experiment 与 plan-iterate 的两条臂
 * （`ctrl` = 对照组，`anchor` = 带锚点起草的处置组），run 目录名形如
 * `anchor-ctrl`（side0=anchor、side1=ctrl），编排名形如
 * `batches/<模型>/d0/r3/anchor-anchor/`。
 */
/**
 * 手臂 token 白名单。
 *
 * `budget` / `r1` 是 **L1 批次（2026-10-09/10）** 的臂名：那一批的 run 目录就叫
 * `batches/{base,budget,r1}`（base = 无预算基线、budget = 开预算、r1 = 反思后删掉预算段），
 * 名字不是「token 组合」而是**单个臂标签**。不收它们的后果实测可见：
 * 只有 `base` 一棵树进索引，而「r1 删了 budget 段」这条**现成的代际 diff 案例**
 * 在页面上根本不存在（`batches/budget` 与 `batches/r1` 被 parseArm 判成未知臂跳过）。
 *
 * 只加这两个名字、不加通用兜底（`parseArm` 对未知命名仍返回 null，不猜不猜错）：
 * 全库扫描确认新增解析面**只多出这两个 L1 臂**（`weird-name-here` 一类仍为 null）。
 */
const ARM_TOKEN_RE = /^(base|baseline|off|oncons|onflag|on|anchor|ctrl|budget|r1)$/
const DECK_TOKEN_RE = /^d\d+$/
const SEED_TOKEN_RE = /^s\d+$/

/**
 * 从批目录名解析某一侧的手臂 / 卡组 / 种子标签。
 * 命名在各轮实验间不统一，这里按 token 容错解析，不依赖固定位置：
 *   b1-on-d0-vs-off-d0   （r1：`vs` 分隔两侧，手臂与卡组交错）
 *   ds-d0-off-base       （r2：单侧记录，名称里两段手臂，side0=前、side1=后）
 *   ds-d0-s1-on-off      （r3：多一个种子段）
 * 解析不出手臂时返回 null（该侧不建树，绝不猜）。
 */
export function parseArm(pairName, side) {
  const tokens = String(pairName).split("-").filter(Boolean)
  const vsAt = tokens.indexOf("vs")
  const head = (vsAt >= 0 ? tokens.slice(0, vsAt) : tokens).filter((t) => !/^b\d+$/.test(t))
  const tail = vsAt >= 0 ? tokens.slice(vsAt + 1) : []

  const pick = (arr) => {
    const arm = arr.find((t) => ARM_TOKEN_RE.test(t)) ?? null
    const deck = arr.find((t) => DECK_TOKEN_RE.test(t)) ?? null
    const seed = arr.find((t) => SEED_TOKEN_RE.test(t)) ?? null
    return { arm, deck, seed }
  }
  const left = pick(head)
  // r1 风格：左侧只有一侧的手臂；r2/r3 风格：整个名字都在左侧，前段手臂=side0、后段=side1
  const armTokens = head.filter((t) => ARM_TOKEN_RE.test(t))
  if (vsAt >= 0) {
    if (side === 0) return { ...left, arm: left.arm }
    const right = pick(tail)
    return { arm: right.arm, deck: right.deck ?? left.deck, seed: right.seed ?? left.seed }
  }
  const arm = armTokens[side] ?? (side === 0 ? armTokens[0] : null)
  return { arm: arm ?? null, deck: left.deck, seed: left.seed }
}

/**
 * 新迭代（2026-11）的单层手臂命名：**目录名本身就是手臂标签**，不是 token 组合。
 *
 *   e / v                      frozen rerun（`run-plan-batch` 的 batches/<arm>/：experiment / verify）
 *   arm-<hex>                  mixed-batch（`run-plan-mixed-batch` 的 arm-<hash>）
 *   arm-<NN>-<slug>            rule-ablation（`run-plan-rule-ablation` 的 arm-01-abl-liben-322008）
 *
 * `parseArm` 对它们返回 null 是**正确**的（既有词表不猜新名字）；但这里放下一个**有界**
 * 白名单：只有目录名命中这三种形态时才直取，其余未知命名仍按原判据跳过并计入 `skipped`。
 * 这样既让新产物进侧栏，又不会把 `weird-name-here` 一类垃圾目录变成树。
 */
const NEW_ITERATION_ARM_RE = /^arm-[0-9a-z][0-9a-z-]*$/
const NEW_ITERATION_ARM_NAMES = new Set(["e", "v"])

/** 是否为「目录名本身就是手臂标签」的新形态命名（见上）。导出供 smoke 归类断言复用。 */
export function isNewIterationArmLabel(name) {
  const s = String(name ?? "")
  return NEW_ITERATION_ARM_NAMES.has(s) || NEW_ITERATION_ARM_RE.test(s)
}

function newIterationArm(pairName) {
  if (isNewIterationArmLabel(pairName)) return { arm: pairName, deck: null, seed: null }
  return null
}

/** 代际排序名次：先按数据集给定的 genOrder，再退回 rN 数值 / 字典序 */
function genRankOf(order, gen) {
  const at = (order ?? []).indexOf(gen)
  if (at >= 0) return at
  return 1000 + (Number(String(gen).replace(/^r/, "")) || 0)
}

/** 数据集内的代际顺序表：portfolios = r0..rN；battles = ARM_ORDER ∪ 实际出现的未知手臂 */
/** V3 代际标签排序键：`r0..rN`、`g0·c0..`、`g1·ne0..`、`g3·me0`、`g3·pub` */
export function v3GenRank(gen) {
  const s = String(gen ?? "")
  const rm = /^r(\d+)$/.exec(s)
  if (rm) return Number(rm[1])
  const gm = /^g(\d+)·(c|ne|me|pub)(\d*)(r\d*)?$/.exec(s)
  if (gm) {
    const g = Number(gm[1])
    const kind = { c: 0, ne: 1, me: 2, pub: 3 }[gm[2]] ?? 9
    const idx = gm[3] ? Number(gm[3]) : 0
    return 10000 + g * 1000 + kind * 100 + idx
  }
  return 999999
}

function buildGenOrder(layout, gens) {
  const set = [...new Set(gens)]
  if (layout === "battles") {
    const known = ARM_ORDER.filter((a) => set.includes(a))
    const unknown = set.filter((g) => !ARM_ORDER.includes(g)).sort()
    return [...known, ...unknown]
  }
  if (layout === "v3") {
    return set.sort((a, b) => v3GenRank(a) - v3GenRank(b) || String(a).localeCompare(String(b)))
  }
  return set.sort((a, b) => (Number(String(a).replace(/^r/, "")) || 0) - (Number(String(b).replace(/^r/, "")) || 0))
}

/**
 * 卡组名映射：deckCode → { name, characters }。
 * 先读本数据集自己的 deck-labels.json，再兜底扫 output/ 下所有兄弟数据集的同名文件
 * （实验 run 目录通常不带标签，但同一批卡组在锦标赛目录里有 deckName）。
 */
let DECK_NAME_CACHE = null
function loadDeckNames(datasetDir) {
  const out = new Map()
  const eat = (dir) => {
    const doc = tryReadJson(join(dir, "deck-labels.json"))
    for (const d of doc?.decks ?? []) {
      if (d?.deckCode && !out.has(d.deckCode)) out.set(d.deckCode, { name: d.deckName ?? null, characters: d.characters ?? null })
    }
  }
  eat(datasetDir)
  if (DECK_NAME_CACHE === null) {
    DECK_NAME_CACHE = new Map()
    for (const e of listDir(OUTPUT_DIR)) {
      if (e.isDirectory()) eat(join(OUTPUT_DIR, e.name))
    }
    for (const [k, v] of out) DECK_NAME_CACHE.set(k, v)
  }
  for (const [k, v] of DECK_NAME_CACHE) if (!out.has(k)) out.set(k, v)
  return out
}

// ── battles 布局扫描 ──────────────────────────────────────────────────────

function scanBattles(rootName) {
  const datasetDir = join(OUTPUT_DIR, rootName)
  const trees = []
  const models = new Map()
  const gens = []
  const byPlanId = new Map()
  const deckNames = loadDeckNames(datasetDir)
  const unitIdx = makeUnitDeckIndex()
  /** `${model}|${unit}|${label}` → Map<gen, plan>：算相邻手臂变动 */
  const plansByCtx = new Map()
  let skipped = 0

  // 根锚形态（2026-11）：run 目录直接挂在数据集根下一层，没有 `battles/` 命名根。
  // 只在**完全没有命名战斗根**时启用：已有 `batches/` 的数据集（如
  // l1-integration-battles-20261010）根下还有 `fix4-seatpairs/` 这类零散 run，
  // 把数据集根也当归档根会把它们连同 `round2/batches/r1` 一类嵌套层次一起收成树，
  // 产生 `batches/r1` 这种读不出含义的代际标签。命名根存在时行为与旧版逐字节一致。
  const hasNamedBattleRoot = battleRoots(datasetDir).length > 0
  const rootItself = !hasNamedBattleRoot && rootRunProbe(datasetDir)
  for (const run of battleRunDirs(datasetDir, 5, { rootItself })) {
    const pairName = run.rel
    const pairDir = run.dir
    // 新版把 run 目录再套一层分组：battles/<分组>/<手臂>/plan.sideN.json。
    // 分组名比「手臂名里的 token」可靠得多，故嵌套形态直接用路径定名。
    const segs = pairName.split("/")
    const nested = segs.length > 1
    const armFromPath = nested ? segs.slice(1).join("/") : null
    for (const fname of run.files) {
      const m = /^plan\.side(\d+)\.json$/.exec(fname)
      if (!m) continue
      const side = Number(m[1])
      const plan = tryReadJson(join(pairDir, fname))
      if (!isPlanDoc(plan)) continue
      const parsedBase = nested ? { arm: armFromPath, deck: null, seed: null } : parseArm(pairName, side)
      // `parseArm` 只认既有 token 词表；新迭代的手臂名不是 token 组合，按目录名直取。
      const parsed = parsedBase.arm ? parsedBase : newIterationArm(pairName, side) ?? parsedBase
      if (!parsed.arm) {
        skipped++
        continue
      }
      const summary = summarize(plan)
      const authorModel = plan.author ?? "unknown"
      // 模型轴 = 本代产出模型（`plan:batch` 归档树的旁档形态是 `plan.side<N>.harness.json`）
      const author = readHarnessModel(join(pairDir, fname)) ?? authorModel
      // 同一 planId 已在别的批里登记过 → 只追加出现位置，不重复建树
      const dup = plan.planId ? byPlanId.get(plan.planId) : null
      if (dup) {
        dup.appearances.push(`${pairName}#side${side}`)
        continue
      }
      const deck = summary.deckCode ? decodeDeck(summary.deckCode) : null
      const unit = nested ? segs[0] : deck ? deck.characters.join("-") : (summary.deckCode ?? "unknown").slice(0, 12)
      const label = parsed.seed ?? null
      const tree = {
        key: `${rootName}|${author}|${unit}|${label ?? ""}|${parsed.arm}|${summary.form}`,
        dataset: rootName,
        model: author,
        /** 增量键：r0 起草者（`plan.author`）。与 `model` 不同 = 本代由另一个模型修订 */
        authorModel,
        version: plan.context?.gameVersion ?? "",
        unit,
        layer: "general",
        layerLabel: label ? `种子 ${label}` : nested ? "手臂" : "单臂",
        label,
        gen: parsed.arm,
        genNum: genRankOf(null, parsed.arm),
        relPath: relative(OUTPUT_DIR, join(pairDir, fname)).split(sep).join("/"),
        planDir: relative(OUTPUT_DIR, pairDir).split(sep).join("/"),
        form: summary.form,
        planVersion: summary.planVersion,
        formBase: formBaseOf(unit),
        summary,
        ownDeckCode: summary.deckCode,
        opponentDeckCode: summary.opponentDeckCode ?? null,
        opponentCharacters: null,
        appearances: [`${pairName}#side${side}`],
        sourcePair: pairName,
        sourceSide: side,
        // 牌组身份属于**这棵树**，不属于单元：一律从它自己的 deckCode 解
        ownCharacters: deck ? deck.characters : null,
        deckName: deckNames.get(summary.deckCode)?.name ?? null,
        anchor: readAnchorSidecar(join(pairDir, fname)),
      }
      trees.push(tree)
      byPlanId.set(plan.planId, tree)
      gens.push(parsed.arm)
      noteUnitDeck(unitIdx, `${author}|${unit}`, `${author}|${tree.version}|${unit}`, summary.deckCode, deck?.characters, tree.deckName)
      if (!models.has(author)) models.set(author, { units: new Set(), trees: 0 })
      models.get(author).units.add(unit)
      models.get(author).trees++
      const ctxKey = `${author}|${unit}|${label ?? ""}`
      if (!plansByCtx.has(ctxKey)) plansByCtx.set(ctxKey, new Map())
      plansByCtx.get(ctxKey).set(parsed.arm, plan)
    }
  }

  if (skipped > 0) console.warn(`[plan-tree-viewer] ${rootName}: ${skipped} 个 plan.side*.json 的手臂名无法解析，已跳过`)

  // 相邻手臂变动摘要（按 genOrder 决定「上一代」）
  const genOrder = buildGenOrder("battles", gens)
  for (const t of trees) {
    const byGen = plansByCtx.get(`${t.model}|${t.unit}|${t.label ?? ""}`)
    if (!byGen) continue
    const at = genOrder.indexOf(t.gen)
    let prevGen = null
    for (let i = at - 1; i >= 0; i--) {
      if (byGen.has(genOrder[i])) {
        prevGen = genOrder[i]
        break
      }
    }
    if (!prevGen) continue
    const delta = diffPlans(byGen.get(prevGen), byGen.get(t.gen))
    t.changeSummary = changeSummaryOf(delta, prevGen)
  }

  return {
    id: rootName,
    label: rootName,
    layout: "battles",
    models: [...models.entries()].map(([id, v]) => ({ id, versions: [], units: v.units.size, trees: v.trees })),
    ...finishUnitDeckIndex(unitIdx),
    generations: buildGenOrder("battles", gens),
    genOrder,
    layers: ["general"],
    ratings: { byModel: null, byModelDeck: null, history: null },
    trees,
  }
}

// ── plans 布局扫描（新版唯一权威树源）─────────────────────────────────────

/**
 * 单元名里的策略形态后缀（`d0s1-v2` → `d0s1`）：mesh-v2-* 实验把「同一套牌 × 同一
 * 侧位」的 V1 / V2 两棵树放在并列的两个单元里，去掉这个后缀即得**形态对**的公共键，
 * 供「V1 ↔ V2 并排对比」用。命名里没有后缀时返回自身（无形态对，不硬凑）。
 */
export function formBaseOf(unit) {
  return String(unit ?? "").replace(/-(v\d+)$/i, "")
}

/**
 * `<ds>/plans/**` 扫描器。实测命名形态（各轮实验不统一，全部要能吃下）：
 *
 *   plans/r8-d0/v1.seed99500010.json                （策略形态 A/B）
 *   plans/d0s1-v2/single.r2.json                    （网格锦标赛：单元带形态后缀）
 *   plans/deepseek-flash/off/single.d0-mirror.s1.json（旧版：模型目录 + 手臂 + 种子）
 *   plans/r8-d0/iter1-weak-discipline/single.r1.json（变体子目录）
 *
 * 三条映射：
 *   - `model` = `plan.author`（**不看目录名**：实测 `plans/qwen-max/` 里的 author 是
 *     `qwen3.8-max-0902`，按目录名建轴会把同一个模型拆成两个）
 *   - `unit`  = 计划文件所在目录相对 `plans/` 的全路径（`(root)` = 直接躺在 plans/ 下）；
 *     目录层次本身有语义（`r8-d0/iter1-weak-discipline` 是 r8-d0 的一个变体），
 *     拍扁成最后一段会把这个关系丢掉
 *   - `layer/label/gen` 由文件名解析；`form` 由 `plan.version` 推出
 *
 * `plansRoot`（2026-10-13 起可传）：`"plans"` = 常规形态（`<ds>/plans/**`）；
 * `"."` = **内容探针形态**（数据集目录里裸放树、全树没有 `plans/`，现场
 * `offpolicy-reflect-probe-20261011`）。根锚在数据集目录时：
 *   - `unit` 变成相对数据集目录的全路径（`control/run1`、`loop/glm-5.3/gen1`）——
 *     路径分组恰恰是这类产物的坐标，没有任何损失；
 *   - 目录遍历要跳过布局目录与每局归档（`BATTLE_ROOT_SKIP` / `game-*` / `_*`），
 *     且**按名剔掉 `plan.side<N>.json`**：那是 `battles` 布局的树源，在这里只会
 *     变成「同一棵树按对局重复几十份」。
 */
export function scanPlans(rootName, plansRoot = "plans") {
  const datasetDir = join(OUTPUT_DIR, rootName)
  const plansDir = plansRoot === "." ? datasetDir : join(datasetDir, plansRoot)
  if (!existsSync(plansDir)) return null
  const rootAnchored = plansRoot === "."

  const trees = []
  const models = new Map()
  const gens = new Set()
  const byPlanId = new Map()
  const deckNames = loadDeckNames(datasetDir)
  const unitIdx = makeUnitDeckIndex()
  /** `${model}|${unit}|${layer}|${label}` → Map<gen, plan>：算相邻代变动 */
  const plansByCtx = new Map()

  const walk = (dir, depth) => {
    if (depth > 4) return
    // 排序保证「同一 planId 的归档副本」的取舍稳定（.fbfix 已按名排除，这里是兜底）
    for (const e of listDir(dir).slice().sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        // 根锚在数据集目录时（无 `plans/` 的形态）不往布局目录/资产/每局归档里走
        if (rootAnchored && (e.name.startsWith("_") || e.name.startsWith("game-") || BATTLE_ROOT_SKIP.has(e.name))) continue
        walk(p, depth + 1)
        continue
      }
      if (!e.isFile() || !e.name.endsWith(".json")) continue
      if (SIDECAR_SUFFIX_RE.test(e.name) || ARCHIVE_COPY_RE.test(e.name)) continue
      // run 归档树（`plan:batch` 的 `plan.side<N>.json`）不是 plans 布局的树源
      if (PLAN_SIDE_RE.test(e.name)) continue
      const named = parsePlanName(e.name)
      if (!named) continue
      const plan = tryReadJson(p)
      if (!isPlanDoc(plan)) continue

      const summary = summarize(plan)
      const authorModel = plan.author ?? "unknown"
      // 模型轴 = **本代产出模型**（旁档 `harness.model` 优先）——理由与覆盖度见 readHarnessModel()
      const model = readHarnessModel(p) ?? authorModel
      const relDirRaw = relative(plansDir, dir).split(sep).join("/")
      // `gen<N>` 或嵌套 `/r<N>` 尾目录**只承载代际**，不算单元层次：
      // 否则 `loop/<模型>/gen1..3` 与 `decks/<deck>/<arm>/r0..r4/plan.json` 会被拆成多个单元，
      // `plansByCtx` 的代际分组直接失效（「代」下拉只有一项、⓪ 变更面板整块缺席）。
      // 注意 `/r(\d+)$` 必须带前导斜杠，避免把顶层 `r0/` 目录折叠掉。
      // 文件名自带 `r<N>` 时以文件名为准（既有口径不变），仅在文件名没说时才用目录名补。
      const dirGen = /(?:^|\/)gen(\d+)$|\/r(\d+)$/.exec(relDirRaw)
      const dirGenNum = dirGen ? (dirGen[1] ?? dirGen[2]) : null
      const relDir = dirGen ? relDirRaw.slice(0, dirGen.index) : relDirRaw
      const gen = named.genExplicit ? named.gen : dirGenNum != null ? `r${dirGenNum}` : named.gen
      const unit = relDir === "" ? "(root)" : relDir
      const version = summary.gameVersion ?? "v0"

      // 同一 planId 已在别处登记过 → 只追加出现位置（归档副本让位规范原档）
      const dup = byPlanId.get(plan.planId)
      if (dup) {
        dup.appearances.push(`${unit}/${e.name}`)
        continue
      }

      const deck = summary.deckCode ? decodeDeck(summary.deckCode) : null
      const oppDeck = summary.opponentDeckCode ? decodeDeck(summary.opponentDeckCode) : null
      const tree = {
        key: `${rootName}|${model}|${version}|${unit}|${named.layer}|${named.label ?? ""}|${gen}|${summary.form}`,
        dataset: rootName,
        model,
        /** 增量键：r0 起草者（`plan.author`）。与 `model` 不同 = 本代由另一个模型修订 */
        authorModel,
        version,
        unit,
        layer: named.layer,
        label: named.label,
        gen,
        genNum: Number(String(gen).replace(/^r/, "")) || 0,
        layerLabel: null,
        relPath: relative(OUTPUT_DIR, p).split(sep).join("/"),
        planDir: relative(OUTPUT_DIR, dir).split(sep).join("/"),
        form: summary.form,
        planVersion: summary.planVersion,
        formBase: formBaseOf(unit),
        summary,
        ownDeckCode: summary.deckCode,
        opponentDeckCode: summary.opponentDeckCode ?? null,
        opponentCharacters: oppDeck ? oppDeck.characters : null,
        appearances: [`${unit}/${e.name}`],
        // 牌组身份属于**这棵树**：`plans/<模型>/` 下一个目录常放好几套牌
        // （candidates-ab-v40 的 deepseek 目录里就有 d2/d5/d6 三套），
        // 单元级标签一旦「最后写入者胜」就会张冠李戴
        ownCharacters: deck ? deck.characters : null,
        deckName: deckNames.get(summary.deckCode)?.name ?? null,
        anchor: readAnchorSidecar(p),
      }
      trees.push(tree)
      byPlanId.set(plan.planId, tree)
      gens.add(gen)
      noteUnitDeck(unitIdx, `${model}|${unit}`, `${model}|${version}|${unit}`, summary.deckCode, deck?.characters, tree.deckName)
      if (!models.has(model)) models.set(model, { units: new Set(), trees: 0, version })
      const m = models.get(model)
      m.units.add(unit)
      m.trees++
      if (m.version == null) m.version = version
      const ctxKey = `${model}|${unit}|${named.layer}|${named.label ?? ""}`
      if (!plansByCtx.has(ctxKey)) plansByCtx.set(ctxKey, new Map())
      plansByCtx.get(ctxKey).set(gen, plan)
    }
  }
  walk(plansDir, 0)

  if (trees.length === 0) return null

  const genOrder = buildGenOrder("plans", [...gens])
  for (const t of trees) {
    const byGen = plansByCtx.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`)
    if (!byGen) continue
    const at = genOrder.indexOf(t.gen)
    let prevGen = null
    for (let i = at - 1; i >= 0; i--) {
      if (byGen.has(genOrder[i])) {
        prevGen = genOrder[i]
        break
      }
    }
    if (!prevGen) continue
    t.changeSummary = changeSummaryOf(diffPlans(byGen.get(prevGen), byGen.get(t.gen)), prevGen)
  }

  return {
    id: rootName,
    label: rootName,
    layout: "plans",
    models: [...models.entries()]
      .map(([id, v]) => ({ id, versions: [v.version], units: v.units.size, trees: v.trees }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    // 代际链被模型轴切开的组（r0 起草者 ≠ 本代产出者）：**只对 plans 布局算**，理由见 modelSplitKeys()
    modelSplits: modelSplitKeys(trees),
    ...finishUnitDeckIndex(unitIdx),
    generations: genOrder,
    genOrder,
    layers: ["general", "single"],
    /** 形态对照（V1/V2）：`formBase` 相同的单元互为形态对 */
    formPairs: buildFormPairs(trees),
    ratings: { byModel: null, byModelDeck: null, history: null },
    trees,
  }
}

/** 形态对表：`formBase|layer|label|gen` → { V1: treeKey, V2: treeKey }（两侧都在才算） */
export function buildFormPairs(trees) {
  const buckets = new Map()
  for (const t of trees ?? []) {
    const k = `${t.formBase}|${t.layer}|${t.label ?? ""}|${t.gen}`
    if (!buckets.has(k)) buckets.set(k, {})
    buckets.get(k)[t.form] = t.key
  }
  const out = {}
  for (const [k, v] of buckets) {
    if (v.V1 && v.V2) out[k] = { V1: v.V1, V2: v.V2 }
  }
  return out
}

/** 变动摘要的统一形状（portfolios / battles / plans 三个扫描器共用） */
function changeSummaryOf(delta, baseGen) {
  const mesh = delta.totals.mesh
  return {
    base: baseGen,
    added: delta.totals.added,
    removed: delta.totals.removed,
    modified: delta.totals.modified,
    priority: delta.totals.priority,
    reason: delta.totals.reason,
    same: delta.totals.same,
    changed: delta.totals.changed,
    openingChanged: delta.totals.openingChanged,
    phasesChanged: Boolean(delta.totals.phasesChanged),
    // 意图网（GamePlanV2）单独计数：总览里能一眼看出「这一代改的是意图网还是规则链」
    mesh: mesh ? { ...mesh } : null,
  }
}

// ── portfolios 布局扫描 ───────────────────────────────────────────────────

function scanPortfolios(rootName) {
  const datasetDir = join(OUTPUT_DIR, rootName)
  const portfoliosDir = join(datasetDir, "portfolios")
  if (!existsSync(portfoliosDir)) return null

  const trees = []
  const models = []
  const generations = new Set()
  const layers = new Set()
  const unitIdx = makeUnitDeckIndex()
  const unitDeckSeen = new Map()
  const deckNames = loadDeckNames(datasetDir)
  /** `${model}|${unit}|${layer}|${label}` → Map<genNum, plan>：算相邻代变动用 */
  const plansByCtx = new Map()

  for (const modelEntry of listDir(portfoliosDir)) {
    if (!modelEntry.isDirectory()) continue
    const model = modelEntry.name
    const modelDir = join(portfoliosDir, model)
    const versions = []
    let unitCount = 0
    let treeCount = 0

    for (const verEntry of listDir(modelDir)) {
      if (!verEntry.isDirectory()) continue
      const version = verEntry.name
      versions.push(version)
      const verDir = join(modelDir, version)

      for (const unitEntry of listDir(verDir)) {
        if (!unitEntry.isDirectory()) continue
        const unit = unitEntry.name
        const unitDir = join(verDir, unit)
        const plansDir = join(unitDir, "plans")
        if (!existsSync(plansDir)) continue

        const portfolio = tryReadJson(join(unitDir, "portfolio.json"))
        const singleInfo = new Map()
        if (portfolio && Array.isArray(portfolio.singles)) {
          for (const s of portfolio.singles) {
            if (s && typeof s.label === "string") singleInfo.set(s.label, s)
          }
        }

        let ownDeckLabel = null
        let touched = 0
        for (const f of listDir(plansDir)) {
          if (!f.isFile()) continue
          const m = PLAN_FILE_RE.exec(f.name)
          if (!m) continue
          const [, layer, label, genNum] = m
          const planPath = join(plansDir, f.name)
          if (!statSync(planPath).isFile()) continue
          const plan = tryReadJson(planPath)
          if (!plan || !Array.isArray(plan.rules)) continue

          const gen = `r${genNum}`
          generations.add(gen)
          layers.add(layer)

          const summary = summarize(plan)
          if (!ownDeckLabel && summary.deckCode) {
            const deck = decodeDeck(summary.deckCode)
            if (deck) {
              ownDeckLabel = deck.characters
            }
          }

          const single = layer === "single" ? singleInfo.get(label) : null
          const oppDeckCode = summary.opponentDeckCode ?? single?.opponentDeckCode ?? null
          const oppDeck = oppDeckCode ? decodeDeck(oppDeckCode) : null

          const ctxKey = `${model}|${unit}|${layer}|${label ?? ""}`
          if (!plansByCtx.has(ctxKey)) plansByCtx.set(ctxKey, new Map())
          plansByCtx.get(ctxKey).set(Number(genNum), plan)

          const ownDeck = summary.deckCode ? decodeDeck(summary.deckCode) : null
          const ownChars = ownDeck ? ownDeck.characters : null
          if (ownChars && !unitDeckSeen.has(`${model}|${unit}`)) unitDeckSeen.set(`${model}|${unit}`, ownChars)
          const t = {
            key: `${rootName}|${model}|${version}|${unit}|${layer}|${label}|${gen}`,
            dataset: rootName,
            model,
            version,
            unit,
            layer,
            label: layer === "single" ? label : null,
            gen,
            genNum: Number(genNum),
            relPath: relative(OUTPUT_DIR, planPath).split(sep).join("/"),
            summary,
            ownDeckCode: summary.deckCode,
            ownCharacters: ownChars,
            deckName: deckNames.get(summary.deckCode)?.name ?? null,
            opponentDeckCode: oppDeckCode,
            opponentCharacters: oppDeck ? oppDeck.characters : null,
            anchor: readAnchorSidecar(planPath),
          }
          trees.push(t)
          noteUnitDeck(unitIdx, `${model}|${unit}`, `${model}|${version}|${unit}`, summary.deckCode, ownChars, t.deckName)
          touched++
          treeCount++
        }
        if (touched > 0) unitCount++
      }
    }
    models.push({ id: model, versions, units: unitCount, trees: treeCount })
  }

  // 相邻代变动摘要（「从 r1 开始标记变动」的索引侧口径）：
  // 浏览器只读这个摘要就能在总览/侧栏显示 ±~ 计数，不必逐棵加载 plan。
  const genOrder = buildGenOrder("portfolios", generations)
  for (const t of trees) {
    const byGen = plansByCtx.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`)
    if (!byGen) continue
    const at = genOrder.indexOf(t.gen)
    let prevGen = null
    for (let i = at - 1; i >= 0; i--) {
      if (byGen.has(Number(String(genOrder[i]).replace(/^r/, "")))) {
        prevGen = genOrder[i]
        break
      }
    }
    if (prevGen == null) continue
    const delta = diffPlans(byGen.get(Number(String(prevGen).replace(/^r/, ""))), byGen.get(Number(String(t.gen).replace(/^r/, ""))))
    t.changeSummary = changeSummaryOf(delta, prevGen)
  }

  // 评分：模型级 / 模型×卡组单元级
  const ratingsByModel = tryReadJson(join(datasetDir, "ratings", "by-model", "ratings.json"))
  const ratingsByModelDeck = tryReadJson(join(datasetDir, "ratings", "by-model-deck", "ratings.json"))
  const ratingsHistory = tryReadJson(join(datasetDir, "ratings", "by-model", "ratings-history.json"))

  return {
    id: rootName,
    label: rootName,
    layout: "portfolios",
    models,
    ...finishUnitDeckIndex(unitIdx),
    generations: genOrder,
    genOrder,
    layers: [...layers].sort(),
    ratings: {
      byModel: ratingsByModel?.agents ?? null,
      byModelDeck: ratingsByModelDeck?.agents ?? null,
      history: ratingsHistory?.periods ?? null,
    },
    trees,
  }
}

/**
 * 把测量读数挂到树上（按 `planId` 连接）+ 在数据集上放报告清单。
 * 逐树键名 `readings`（数组：同一棵树可能同时出现在 arena/gate/select 里）；
 * 数据集键名 `readingReports` / `iterateReadings`。无报告的数据集不写空数组
 * （旧索引读侧按「无此键」降级，不按「空 = 无读数」降级）。
 *
 * 全局索引只算一次（`READINGS`），因为 arena 的候选经常引用别的数据集的树。
 */
let READINGS = null
function attachReadings(ds) {
  if (!READINGS) READINGS = collectReadings(OUTPUT_DIR)
  let attached = 0
  for (const t of ds.trees ?? []) {
    const recs = READINGS.byPlanId.get(t.summary?.planId)
    if (!recs?.length) continue
    t.readings = recs
    attached++
  }
  // 报告的归属按**路径前缀**匹配，不按顶层目录名：嵌套实验根的 id 是相对路径
  // （`mini-tournament-20260919/iterate`、`compression-ab2-20260913/control`），
  // 而报告路径的第一段只是顶层目录名 —— 精确比对会让嵌套数据集永远收不到自己的报告。
  const under = (dsId, p) => p === dsId || p.startsWith(`${dsId}/`)
  const reports = READINGS.reports.filter((r) => under(ds.id, r.path))
  if (reports.length) ds.readingReports = reports
  const iterate = READINGS.iterate.filter((r) => under(ds.id, r.path))
  if (iterate.length) ds.iterateReadings = iterate
  return attached
}

/** 按布局分派扫描器；`plansRoot` 由发现层给出（`"plans"` 常规 / `"."` 内容探针形态） */
function scanDataset(rootName, layout, plansRoot = "plans") {
  if (layout === "portfolios") return scanPortfolios(rootName)
  if (layout === "v3") return scanV3(rootName)
  if (layout === "plans") {
    const ds = scanPlans(rootName, plansRoot)
    // plans 根存在但没有一棵合规的树 → 退回 battles 归档（绝不静默丢数据集）
    if (ds) return ds
    return battlePairs(join(OUTPUT_DIR, rootName)).length ? scanBattles(rootName) : null
  }
  if (layout === "battles") return scanBattles(rootName)
  return null
}

// ── V3 / V3-Me 演化管线扫描器 ──────────────────────────────────────────────

function compactRouteCompare(rc) {
  if (!rc || typeof rc !== "object") return null
  const sub = rc.submission ?? null
  const compactAxis = (ax) =>
    ax
      ? {
          id: ax.id ?? null,
          keyCard: ax.keyCard ?? null,
          keyCardSource: ax.keyCardSource ?? null,
          actions: Array.isArray(ax.actions) ? ax.actions.map((a) => ({ kind: a.kind, defId: a.defId, skillOwnerDefId: a.skillOwnerDefId ?? null })) : [],
          r1Dice: ax.r1Dice ? { start: ax.r1Dice.start ?? null, totalSpent: ax.r1Dice.totalSpent ?? null, end: ax.r1Dice.end ?? null } : null,
          r1EndEnergy: Array.isArray(ax.r1EndEnergy) ? ax.r1EndEnergy : [],
          rationale: ax.rationale ?? null,
          tradeoff: ax.tradeoff ?? null,
          signature: ax.signature ?? null,
        }
      : null
  return {
    version: rc.version ?? null,
    mode: rc.mode ?? null,
    contract: rc.contract ?? null,
    skeletonPolicy: rc.skeletonPolicy ?? null,
    status: rc.status ?? null,
    accepted: rc.accepted ?? null,
    submittedAtTurn: rc.submittedAtTurn ?? null,
    sharedPrefix: Array.isArray(sub?.sharedPrefix) ? sub.sharedPrefix.map((a) => ({ kind: a.kind, defId: a.defId })) : [],
    mainAxis: compactAxis(sub?.mainAxis),
    branches: Array.isArray(sub?.branches) ? sub.branches.map(compactAxis).filter(Boolean) : [],
    opener: rc.opener
      ? {
          mainAxis: rc.opener.mainAxis ?? null,
          finalFirstCharacter: rc.opener.finalFirstCharacter ?? null,
          equivalence: rc.opener.equivalence ?? null,
          reason: rc.opener.reason ?? null,
        }
      : null,
  }
}

function compactHarnessMeta(h) {
  if (!h || typeof h !== "object") return null
  const sb = h.sandbox
  return {
    label: h.label ?? null,
    model: h.model ?? null,
    turns: h.turns ?? null,
    terminatedBy: h.terminatedBy ?? null,
    drafts: h.drafts ?? null,
    patches: h.patches ?? null,
    finalAttempts: h.finalAttempts ?? null,
    protocolErrors: h.protocolErrors ?? 0,
    salvaged: h.salvaged ?? 0,
    tokens: h.tokens
      ? {
          prompt: h.tokens.prompt ?? 0,
          completion: h.tokens.completion ?? 0,
          reasoning: h.tokens.reasoning ?? 0,
          cached: h.tokens.cached ?? 0,
        }
      : null,
    wallMs: h.wallMs ?? null,
    lintObservations: h.counters?.lintObservations ?? null,
    sandbox: sb
      ? {
          corMax: sb.corMax ?? null,
          callsAccepted: sb.callsAccepted ?? 0,
          callsRejected: sb.callsRejected ?? 0,
          corGranted: sb.corGranted ?? 0,
          records: (sb.records ?? []).map((r) => ({
            seq: r.seq ?? null,
            turn: r.turn ?? null,
            tool: r.tool ?? null,
            accepted: r.accepted === true,
            code: r.code ?? null,
            requestedSteps: r.requestedSteps ?? null,
            reportedSteps: r.reportedSteps ?? null,
            firstFailureIndex: r.firstFailureIndex ?? null,
            wallMs: r.wallMs ?? null,
            detailRedacted: r.detailRedacted ?? null,
            steps: Array.isArray(r.steps) ? r.steps.map((s) => ({ index: s.index, ok: s.ok === true, code: s.code ?? null })) : [],
          })),
        }
      : null,
    admissible: h.admissible ?? null,
  }
}

function compactGateDoc(g) {
  if (!g || typeof g !== "object") return null
  return {
    round: g.round ?? null,
    mode: g.path?.mode ?? null,
    reasons: Array.isArray(g.path?.reasons) ? g.path.reasons : [],
    decision: g.gate?.decision ?? null,
    guard: g.gate?.guard ?? null,
    reason: g.gate?.reason ?? null,
    parentBehaviorId: g.parent?.behaviorId ?? null,
    childBehaviorId: g.child?.behaviorId ?? null,
    pools: (g.gate?.pools ?? []).map((p) => ({
      label: p.label ?? null,
      kind: p.kind ?? null,
      n: p.n ?? null,
      meanDiffPp: p.reading?.meanDiffPp ?? null,
      equivDeltaWrPp: p.reading?.equivDeltaWrPp ?? null,
      ci: p.reading?.ci ? [p.reading.ci.lower, p.reading.ci.upper] : null,
      verdict: p.judgement?.verdict ?? null,
      regressed: Boolean(p.regressed),
    })),
  }
}

function compactLedgerSummary(ledger) {
  if (!ledger || typeof ledger !== "object") return null
  const c = ledger.spent ?? ledger.totals ?? ledger
  const caps = ledger.caps ?? null
  return {
    calls: c?.calls ?? ledger.callsSettled ?? null,
    games: c?.games ?? ledger.gamesSettled ?? null,
    tokens: c?.tokens ?? ledger.tokensSettled ?? null,
    cny: c?.cny ?? ledger.cnySpent ?? null,
    caps,
  }
}

function readCandidateNoteText(dir) {
  for (const fname of ["population.author.json", "population.operator.json", "population.mutation.json", "population.singles.json"]) {
    const p = join(dir, fname)
    const doc = tryReadJson(p)
    if (doc && typeof doc === "object") {
      return {
        file: fname,
        planId: doc.planId ?? null,
        behaviorId: doc.behaviorId ?? null,
        summary: doc.summary ?? null,
        mutationSummary: doc.mutationSummary ?? null,
        mechanism: doc.mechanism ?? null,
        model: doc.model ?? null,
      }
    }
  }
  const thoughtPath = join(dir, "thought.md")
  if (existsSync(thoughtPath)) {
    try {
      return { file: "thought.md", summary: readFileSync(thoughtPath, "utf-8").trim(), mutationSummary: null, mechanism: null }
    } catch {
      /* 忽略 */
    }
  }
  return null
}

function findPlanLeafDirs(dir, depth = 0, out = []) {
  if (depth > 4 || !existsSync(dir)) return out
  const plansDir = join(dir, "plans")
  if (existsSync(plansDir)) {
    out.push(dir)
    return out
  }
  for (const e of listDir(dir)) {
    if (e.isDirectory() && !e.name.startsWith("_")) findPlanLeafDirs(join(dir, e.name), depth + 1, out)
  }
  return out
}

function readPortfolioGeneralId(dir) {
  for (const e of listDir(dir)) {
    if (!e.isFile() || !/^portfolio(\.[^.]+)?\.json$/.test(e.name)) continue
    const doc = tryReadJson(join(dir, e.name))
    if (doc?.lineage?.generalId) return { portfolioFile: join(dir, e.name), generalId: doc.lineage.generalId, singles: doc.lineage.singles ?? {} }
  }
  return null
}

/** 扫描 V3 / V3-Me / V4 实验目录（多臂对照、单臂运行或直挂臂目录），输出标准 manifest dataset + dataset.v3 */
export function scanV3(rootName) {
  const datasetDir = join(OUTPUT_DIR, rootName)
  const outDir = join(datasetDir, "out")

  const comparison = tryReadJson(join(datasetDir, "comparison.json"))
  const resultSummary = tryReadJson(join(datasetDir, "result-summary.json"))
  const authorization = tryReadJson(join(datasetDir, "authorization.json"))
  const metricSet = tryReadJson(join(datasetDir, "metric-set.json"))
  const postfreeze = tryReadJson(join(datasetDir, "analysis", "postfreeze-trajectory.json"))
  const finalAnalysis = tryReadJson(join(datasetDir, "analysis", "final-analysis.json"))

  const hasOut =
    existsSync(outDir) &&
    (comparison
      ? listDir(outDir).some(
          (e) =>
            e.isDirectory() &&
            (existsSync(join(outDir, e.name, "training-summary.json")) ||
              existsSync(join(outDir, e.name, "author")) ||
              existsSync(join(outDir, e.name, "g0")) ||
              existsSync(join(outDir, e.name, "inputs"))),
        )
      : existsSync(join(outDir, "training-summary.json")) &&
        (existsSync(join(outDir, "author", "plans")) || existsSync(join(outDir, "g0", "proposal"))))

  const armEntries = []
  if (hasOut && comparison) {
    const order = (resultSummary?.arms ?? []).map((a) => a.arm)
    const dirs = listDir(outDir).filter((e) => e.isDirectory()).map((e) => e.name)
    dirs.sort((a, b) => {
      const ia = order.indexOf(a)
      const ib = order.indexOf(b)
      if (ia >= 0 && ib >= 0) return ia - ib
      if (ia >= 0) return -1
      if (ib >= 0) return 1
      return a.localeCompare(b)
    })
    for (const armName of dirs) {
      const d = join(outDir, armName)
      if (
        existsSync(join(d, "training-summary.json")) ||
        existsSync(join(d, "author")) ||
        existsSync(join(d, "g0")) ||
        existsSync(join(d, "inputs"))
      ) {
        armEntries.push({ armName, dir: d })
      }
    }
  } else if (hasOut) {
    const inputsM = tryReadJson(join(outDir, "inputs", "manifest.json"))
    const armName = inputsM?.arm ?? inputsM?.runId ?? "v3"
    armEntries.push({ armName, dir: outDir })
  } else {
    const directDirs = listDir(datasetDir)
      .filter((e) => e.isDirectory() && !e.name.startsWith("_") && isV3ArmDir(join(datasetDir, e.name)))
      .map((e) => e.name)
      .sort((a, b) => {
        const av4 = /^v4\b|^v4-/i.test(a) ? 1 : 0
        const bv4 = /^v4\b|^v4-/i.test(b) ? 1 : 0
        return av4 - bv4 || a.localeCompare(b)
      })
    for (const armName of directDirs) {
      armEntries.push({ armName, dir: join(datasetDir, armName) })
    }
  }
  if (!armEntries.length) return null

  const heldoutRows = postfreeze?.rows ?? resultSummary?.heldout?.rows ?? []
  const heldoutByArmBehavior = new Map()
  for (const row of heldoutRows) {
    if (!row?.arm || !row?.behaviorId) continue
    const k = `${row.arm}|${row.behaviorId}`
    if (!heldoutByArmBehavior.has(k)) {
      heldoutByArmBehavior.set(k, {
        round: row.round ?? null,
        games: row.heldout?.games ?? null,
        wins: row.heldout?.wins ?? null,
        losses: row.heldout?.losses ?? null,
        draws: row.heldout?.draws ?? null,
        winRate: row.heldout?.winRate ?? null,
        reused: Boolean(row.reusedHeldoutObservation),
        cumulativeGames: row.cumulativeGames ?? null,
        cumulativeTokens: row.cumulativeTokens ?? null,
      })
    }
  }

  const trees = []
  const models = new Map()
  const gens = new Set()
  const layersSeen = new Set()
  const deckNames = loadDeckNames(datasetDir)
  const unitIdx = makeUnitDeckIndex()
  const armSummaries = []
  const plansByCtx = new Map()

  const normPathKey = (p) => (typeof p === "string" ? p.split("\\").join("/").toLowerCase() : "")

  for (const { armName, dir: armDir } of armEntries) {
    const ts = tryReadJson(join(armDir, "training-summary.json"))
    const inputsM = tryReadJson(join(armDir, "inputs", "manifest.json"))
    const preflight = tryReadJson(join(armDir, "inputs", "preflight.json"))
    const ledger = tryReadJson(join(armDir, "budget", "ledger.json"))
    const rsArm = (resultSummary?.arms ?? []).find((a) => a.arm === armName) ?? null
    const isPop = existsSync(join(armDir, "g0")) || Array.isArray(ts?.generations)
    const pipeline = isPop ? "population" : "single-line"
    const toolMode = rsArm?.arm?.includes("tool") || armName.includes("tool") ? "tool" : "mental"
    const rawAuthorModel = inputsM?.models?.author
    const inputsAuthorModel = typeof rawAuthorModel === "string" ? rawAuthorModel : typeof rawAuthorModel?.model === "string" ? rawAuthorModel.model : null
    const defaultModel = resultSummary?.model ?? comparison?.model ?? inputsAuthorModel ?? "unknown"
    const runConfig = inputsM?.runConfig
      ? {
          schema: inputsM.runConfig.schema ?? null,
          planFeatures: Array.isArray(inputsM.runConfig.planFeatures) ? inputsM.runConfig.planFeatures : [],
          turnSolver: inputsM.runConfig.turnSolver ?? null,
        }
      : null

    // 读所有 checkpoint-*.json，建 portfolio → behaviorId & rounds 映射
    const checkpoints = []
    const behaviorByPortfolio = new Map()
    const checkpointRoundsByBehavior = new Map()
    for (const f of listDir(armDir)) {
      if (!f.isFile() || !/^checkpoint-(r|g)\d+\.json$/.test(f.name)) continue
      const cp = tryReadJson(join(armDir, f.name))
      if (!cp) continue
      const round = cp.round ?? cp.generation ?? Number(f.name.replace(/\D/g, ""))
      const portPath = cp.portfolio ?? cp.ratedPortfolio ?? cp.ratedPath ?? null
      if (portPath && cp.behaviorId) behaviorByPortfolio.set(normPathKey(portPath), cp.behaviorId)
      if (cp.behaviorId) {
        if (!checkpointRoundsByBehavior.has(cp.behaviorId)) checkpointRoundsByBehavior.set(cp.behaviorId, [])
        checkpointRoundsByBehavior.get(cp.behaviorId).push(round)
      }
      checkpoints.push({
        round,
        behaviorId: cp.behaviorId ?? null,
        ratedHash: cp.ratedHash ?? null,
        topologyHash: cp.topologyHash ?? null,
        spent: cp.spent ?? null,
      })
    }
    checkpoints.sort((a, b) => a.round - b.round)

    const publishedBehaviorId = ts?.selected?.behaviorId ?? rsArm?.checkpoints?.at(-1)?.behaviorId ?? null
    const armTreeByPlanId = new Map()
    const armGeneralByBehaviorId = new Map()
    const armTrees = []

    const addV3Tree = ({ planPath, layer, label = null, gen, genNum, stageKind, slotLabel = null, behaviorId = null, harness = null, routeCompare = null, gate = null, rewrite = null, population = null }) => {
      const plan = tryReadJson(planPath)
      if (!isPlanDoc(plan)) return null
      const summary = summarize(plan)
      // V3 模型轴统一取实验声明模型（crossover 可能把 plan.author 写成 "v3-crossover"），
      // 且不写 authorModel（与 portfolios/battles 同口径），以免同一臂被拆成多个模型组。
      const model = harness?.model ?? defaultModel ?? plan.author ?? "unknown"
      const version = summary.gameVersion ?? resultSummary?.gameVersion ?? "v4.0.0"
      const deck = summary.deckCode ? decodeDeck(summary.deckCode) : null
      const oppDeck = summary.opponentDeckCode ? decodeDeck(summary.opponentDeckCode) : null

      // 如果该层已有相同 planId（例如 g3/singles/plans/general.g3s.json 复用 g1 的胜出 general），合并发布标志而非重复建树
      const existingSame = layer === "general" ? armTreeByPlanId.get(plan.planId) : null
      if (existingSame) {
        existingSame.appearances.push(`${armName}/${relative(armDir, planPath).split(sep).join("/")}`)
        existingSame.v3.isPublished = true
        existingSame.v3.publishedAs = gen
        if (population?.summary && !existingSame.v3.population?.summary) {
          existingSame.v3.population = { ...(existingSame.v3.population ?? {}), summary: population.summary }
        }
        return existingSame
      }

      const bid = behaviorId ?? (layer === "general" ? population?.behaviorId ?? null : null)
      const heldout = bid ? heldoutByArmBehavior.get(`${armName}|${bid}`) ?? null : null
      const isPublished = Boolean((bid && publishedBehaviorId && bid === publishedBehaviorId) || gen.endsWith("·pub"))
      const cpRounds = bid ? checkpointRoundsByBehavior.get(bid) ?? [] : []

      const tree = {
        key: `${rootName}|${model}|${version}|${armName}|${layer}|${label ?? ""}|${gen}|${summary.form}`,
        dataset: rootName,
        model,
        version,
        unit: armName,
        layer,
        label,
        gen,
        genNum,
        layerLabel: null,
        relPath: relative(OUTPUT_DIR, planPath).split(sep).join("/"),
        planDir: relative(OUTPUT_DIR, dirname(planPath)).split(sep).join("/"),
        form: summary.form,
        planVersion: summary.planVersion,
        formBase: formBaseOf(armName),
        summary,
        ownDeckCode: summary.deckCode,
        opponentDeckCode: summary.opponentDeckCode ?? null,
        opponentCharacters: oppDeck ? oppDeck.characters : null,
        appearances: [`${armName}/${relative(armDir, planPath).split(sep).join("/")}`],
        ownCharacters: deck ? deck.characters : null,
        deckName: deckNames.get(summary.deckCode)?.name ?? null,
        anchor: readAnchorSidecar(planPath),
        v3: {
          arm: armName,
          armVersion: /^v4\b|^v4-/i.test(armName) ? "v4" : "v3",
          pipeline,
          toolMode,
          stageKind,
          slotLabel,
          behaviorId: bid,
          isCheckpoint: cpRounds.length > 0,
          checkpointRounds: cpRounds,
          isPublished,
          publishedAs: isPublished && gen.endsWith("·pub") ? gen : null,
          gate: gate ? compactGateDoc(gate) : null,
          rewrite: rewrite ?? null,
          routeCompare: routeCompare ? compactRouteCompare(routeCompare) : null,
          sandbox: harness?.sandbox ?? null,
          lintObservations: harness?.lintObservations ?? null,
          population: population ?? null,
          heldout,
        },
      }
      trees.push(tree)
      armTrees.push(tree)
      if (layer === "general") {
        armTreeByPlanId.set(plan.planId, tree)
        if (bid) armGeneralByBehaviorId.set(bid, { tree, plan })
      }
      gens.add(gen)
      layersSeen.add(layer)
      noteUnitDeck(unitIdx, `${model}|${armName}`, `${model}|${version}|${armName}`, summary.deckCode, deck?.characters, tree.deckName)
      if (!models.has(model)) models.set(model, { units: new Set(), trees: 0, version })
      const m = models.get(model)
      m.units.add(armName)
      m.trees++

      const ctxKey = `${model}|${armName}|${layer}|${label ?? ""}`
      if (!plansByCtx.has(ctxKey)) plansByCtx.set(ctxKey, new Map())
      plansByCtx.get(ctxKey).set(gen, plan)
      return tree
    }

    if (pipeline === "single-line") {
      const roundsTimeline = []
      // r0: author/
      const authorDir = join(armDir, "author")
      const r0Portfolio = join(authorDir, "portfolio.r0.json")
      const r0Bid = behaviorByPortfolio.get(normPathKey(r0Portfolio)) ?? checkpoints.find((c) => c.round === 0)?.behaviorId ?? null
      const r0PlansDir = join(authorDir, "plans")
      for (const f of listDir(r0PlansDir).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!f.isFile() || !f.name.endsWith(".json")) continue
        const parsed = parsePlanName(f.name)
        if (!parsed) continue
        const stageDirName = parsed.layer === "general" ? "general" : `single-${parsed.label}`
        const stageDir = join(authorDir, "stages", stageDirName)
        const harness = compactHarnessMeta(tryReadJson(join(stageDir, "draft.json.harness.json")))
        const rc = tryReadJson(join(stageDir, "draft.json.route-compare.json"))
        addV3Tree({
          planPath: join(r0PlansDir, f.name),
          layer: parsed.layer,
          label: parsed.label,
          gen: "r0",
          genNum: 0,
          stageKind: "author",
          slotLabel: "r0",
          behaviorId: parsed.layer === "general" ? r0Bid : null,
          harness,
          routeCompare: rc,
        })
      }
      roundsTimeline.push({ round: 0, mode: "author", decision: "r0", guard: null, behaviorId: r0Bid, gen: "r0" })

      // r1..rN
      const roundDirs = listDir(armDir)
        .filter((e) => e.isDirectory() && /^r\d+$/.test(e.name) && e.name !== "r0")
        .map((e) => ({ name: e.name, num: Number(e.name.slice(1)) }))
        .sort((a, b) => a.num - b.num)

      for (const rd of roundDirs) {
        const rDir = join(armDir, rd.name)
        const propDir = join(rDir, "proposal")
        const gateDoc = tryReadJson(join(rDir, "gate.json"))
        const mode = gateDoc?.path?.mode ?? (existsSync(join(propDir, "rewrite.v3.summary.json")) ? "slow" : "fast")
        const rwSummary = mode === "slow" ? tryReadJson(join(propDir, "rewrite.v3.summary.json")) : null
        const childBid = gateDoc?.child?.behaviorId ?? null
        const propPlansDir = join(propDir, "plans")
        for (const f of listDir(propPlansDir).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!f.isFile() || !f.name.endsWith(".json")) continue
          const parsed = parsePlanName(f.name)
          if (!parsed) continue
          const layerKey = parsed.layer === "general" ? "general" : `single:${parsed.label}`
          const harnessPath =
            mode === "slow"
              ? join(propDir, `rewrite.v3.${parsed.layer === "general" ? "general" : `single.${parsed.label}`}.harness.json`)
              : join(propDir, "reflect.harness.json")
          const harness = compactHarnessMeta(tryReadJson(harnessPath))
          const rwLayer = rwSummary?.layers?.find((l) => l.layer === layerKey) ?? null
          addV3Tree({
            planPath: join(propPlansDir, f.name),
            layer: parsed.layer,
            label: parsed.label,
            gen: rd.name,
            genNum: rd.num,
            stageKind: mode === "slow" ? "slow-rewrite" : "fast-patch",
            slotLabel: rd.name,
            behaviorId: parsed.layer === "general" ? childBid : null,
            harness,
            gate: gateDoc,
            rewrite: rwLayer
              ? {
                  oldPlanId: rwLayer.oldPlanId ?? null,
                  newPlanId: rwLayer.newPlanId ?? null,
                  oldRules: rwLayer.oldRules ?? null,
                  newRules: rwLayer.newRules ?? null,
                  turns: rwLayer.turns ?? null,
                  replayDiff: rwLayer.replayDiff ?? null,
                  tokens: rwLayer.tokens ?? null,
                }
              : null,
          })
        }
        roundsTimeline.push({
          round: rd.num,
          mode,
          decision: gateDoc?.gate?.decision ?? null,
          guard: gateDoc?.gate?.guard ?? null,
          reason: gateDoc?.gate?.reason ?? null,
          behaviorId: childBid,
          gen: rd.name,
        })
      }

      armSummaries.push({
        arm: armName,
        armVersion: /^v4\b|^v4-/i.test(armName) ? "v4" : "v3",
        pipeline,
        toolMode,
        model: defaultModel,
        runConfig,
        rounds: rsArm?.rounds ?? roundDirs.length,
        gamesPerOpponent: rsArm?.gamesPerOpponentPerRound ?? inputsM?.crn?.gamesPerOpponent ?? null,
        completedSchedule: rsArm?.completedSchedule ?? Boolean(ts?.checkpoints?.length),
        published: rsArm?.published ?? Boolean(ts?.selected),
        publishedBehaviorId,
        evolutionChildrenProduced: rsArm?.evolutionChildrenProduced ?? roundDirs.length,
        evolutionChildrenAdopted: rsArm?.evolutionChildrenAdopted ?? roundsTimeline.filter((r) => r.decision === "adopt").length,
        evolution: rsArm?.evolution ?? null,
        roundsTimeline,
        checkpoints,
        sandbox: rsArm?.sandbox ?? null,
        budget: rsArm?.budget ?? compactLedgerSummary(ledger),
        finalV: rsArm?.finalV ?? null,
        heldout: resultSummary?.heldout?.details?.arms?.[armName] ?? null,
      })
    } else {
      // 种群臂（V3-Me）：读 history/event-*.json 汇总 lineage / thought-summary / evaluations / error
      const histDir = join(armDir, "history")
      const candHist = new Map()
      const ensureCand = (id) => {
        if (!candHist.has(id)) {
          candHist.set(id, {
            behaviorId: id,
            generation: null,
            origin: null,
            parentBehaviorIds: [],
            thoughtSummary: null,
            evaluations: [],
            championGens: [],
          })
        }
        return candHist.get(id)
      }
      const histErrors = []
      const histEvents = listDir(histDir)
        .filter((f) => f.isFile() && /^event-\d+\.json$/.test(f.name))
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const ef of histEvents) {
        const ev = tryReadJson(join(histDir, ef.name))
        if (!ev) continue
        if (ev.kind === "lineage" && ev.candidateId) {
          const c = ensureCand(ev.candidateId)
          c.generation = ev.generation ?? c.generation
          c.origin = ev.origin ?? c.origin
          c.parentBehaviorIds = Array.isArray(ev.parentBehaviorIds) ? ev.parentBehaviorIds : c.parentBehaviorIds
        } else if (ev.kind === "thought-summary" && ev.candidateId) {
          const c = ensureCand(ev.candidateId)
          if (ev.summary) c.thoughtSummary = ev.summary
        } else if (ev.kind === "evaluated" && ev.candidateId) {
          const c = ensureCand(ev.candidateId)
          c.evaluations.push({
            generation: ev.generation ?? null,
            phase: ev.phase ?? null,
            poolId: ev.poolId ?? null,
            score: ev.score ?? null,
            games: ev.games ?? null,
            metrics: ev.metrics ?? null,
          })
        } else if (ev.kind === "champion" && ev.candidateId) {
          const c = ensureCand(ev.candidateId)
          c.championGens.push({ generation: ev.generation ?? null, reason: ev.reason ?? null })
        } else if (ev.kind === "error") {
          histErrors.push({
            generation: ev.generation ?? null,
            stage: ev.stage ?? null,
            code: ev.code ?? null,
            candidateId: ev.candidateId ?? null,
            message: ev.message ?? null,
          })
        }
      }

      const parentPoolByGen = new Map()
      const genSummaries = []
      for (const g of ts?.generations ?? []) {
        const pool = Array.isArray(g.parentPool) ? g.parentPool : []
        parentPoolByGen.set(g.generation, pool)
        genSummaries.push({
          generation: g.generation,
          stage: g.stage ?? null,
          poolId: g.poolId ?? null,
          selectedBehaviorId: g.selected?.behaviorId ?? null,
          parentPool: pool,
          adopted: g.adopted ?? null,
          guard: g.guard ?? null,
          children: g.children ?? null,
          spent: g.spent ?? null,
        })
      }
      const inParentPoolSet = new Set([...parentPoolByGen.values()].flat())

      // 建 planId -> behaviorId 反查表（从 history lineage + 路径里的 candidates 目录 / g0/g1 产物）
      const candMetaByPlanId = new Map()
      for (const [bid, info] of candHist) candMetaByPlanId.set(bid, info)

      // 遍历 g0..gN
      const genDirs = listDir(armDir)
        .filter((e) => e.isDirectory() && /^g\d+$/.test(e.name))
        .map((e) => ({ name: e.name, num: Number(e.name.slice(1)) }))
        .sort((a, b) => a.num - b.num)

      const metaInsights = []
      const candidatesSummary = []
      const behaviorByPlanId = new Map()
      // 也从 g*/candidates/<behaviorId>/{quick,confirm}/*.json 读出 planId -> behaviorId
      for (const gd of genDirs) {
        const candsDir = join(armDir, gd.name, "candidates")
        for (const cDir of listDir(candsDir)) {
          if (!cDir.isDirectory()) continue
          const bid = cDir.name
          for (const ph of ["quick", "confirm", "public-refs"]) {
            const pDir = join(candsDir, bid, ph)
            if (!existsSync(pDir)) continue
            for (const opp of listDir(pDir)) {
              if (!opp.isDirectory()) continue
              const sum = tryReadJson(join(pDir, opp.name, "summary.json"))
              if (sum?.planId) {
                behaviorByPlanId.set(sum.planId, bid)
                break
              }
            }
            if ([...behaviorByPlanId.values()].includes(bid)) break
          }
        }
      }

      for (const gd of genDirs) {
        const gDir = join(armDir, gd.name)
        const propDir = join(gDir, "proposal")

        // g0: candidate-*
        for (const slot of listDir(propDir).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!slot.isDirectory()) continue
          const slotDir = join(propDir, slot.name)
          if (gd.num === 0 && /^candidate-(\d+)$/.test(slot.name)) {
            const idx = Number(slot.name.split("-")[1])
            const plansDir = join(slotDir, "plans")
            const note = readCandidateNoteText(slotDir)
            const harness = compactHarnessMeta(tryReadJson(join(slotDir, "stages", "general", "draft.json.harness.json")))
            const rc = tryReadJson(join(slotDir, "stages", "general", "draft.json.route-compare.json"))
            for (const f of listDir(plansDir).sort((a, b) => a.name.localeCompare(b.name))) {
              if (!f.isFile() || !f.name.endsWith(".json")) continue
              const parsed = parsePlanName(f.name)
              if (!parsed) continue
              const planPath = join(plansDir, f.name)
              const pDoc = tryReadJson(planPath)
              const bid = (pDoc?.planId ? behaviorByPlanId.get(pDoc.planId) : null) ?? note?.behaviorId ?? null
              const hInfo = bid ? candHist.get(bid) : null
              const genTag = `g0·c${idx}`
              const popInfo = {
                generation: 0,
                origin: "author",
                operator: "author",
                parentBehaviorIds: [],
                summary: note?.summary ?? hInfo?.thoughtSummary ?? null,
                mutationSummary: null,
                mechanism: note?.mechanism ?? null,
                inParentPool: Boolean(bid && inParentPoolSet.has(bid)),
                isChampion: Boolean(hInfo?.championGens?.length),
                championGens: hInfo?.championGens ?? [],
                evaluations: hInfo?.evaluations ?? [],
                correction: null,
              }
              const t = addV3Tree({
                planPath,
                layer: parsed.layer,
                label: parsed.label,
                gen: genTag,
                genNum: v3GenRank(genTag),
                stageKind: "pop-author",
                slotLabel: slot.name,
                behaviorId: bid,
                harness,
                routeCompare: rc,
                population: popInfo,
              })
              if (t) {
                candidatesSummary.push({
                  generation: 0,
                  gen: genTag,
                  treeKey: t.key,
                  behaviorId: bid,
                  planId: t.summary.planId,
                  origin: "author",
                  operator: "author",
                  parentBehaviorIds: [],
                  inParentPool: popInfo.inParentPool,
                  isChampion: popInfo.isChampion,
                  isPublished: t.v3.isPublished,
                  evaluations: popInfo.evaluations,
                })
              }
            }
          } else if (/^ne-(\d+)$/.test(slot.name)) {
            const idx = Number(slot.name.split("-")[1])
            const leafDirs = findPlanLeafDirs(slotDir)
            // 同一 ne-<idx> 若有多个尝试目录（如失败初稿 + *-retry1），优先挑选已入评测或带 behaviorId 的最终目录
            const scoredLeaves = leafDirs
              .map((leaf) => {
                const note = readCandidateNoteText(leaf)
                const plansDir = join(leaf, "plans")
                const planFiles = listDir(plansDir).filter((f) => f.isFile() && f.name.endsWith(".json"))
                let bid = note?.behaviorId ?? null
                if (!bid) {
                  for (const pf of planFiles) {
                    const pDoc = tryReadJson(join(plansDir, pf.name))
                    if (pDoc?.planId && behaviorByPlanId.has(pDoc.planId)) {
                      bid = behaviorByPlanId.get(pDoc.planId)
                      break
                    }
                  }
                }
                const relLeaf = relative(slotDir, leaf).split(sep).join("/")
                const hasEval = Boolean(bid && candHist.get(bid)?.evaluations?.length)
                const isRetry = /retry(\d+)/.exec(relLeaf)
                return { leaf, relLeaf, note, bid, hasEval, retryNum: isRetry ? Number(isRetry[1]) : 0 }
              })
              .sort((a, b) => Number(b.hasEval) - Number(a.hasEval) || Number(Boolean(b.bid)) - Number(Boolean(a.bid)) || b.retryNum - a.retryNum || b.relLeaf.localeCompare(a.relLeaf))
            const pickedLeaves = scoredLeaves.length ? [scoredLeaves[0]] : []
            for (const { leaf, relLeaf, note } of pickedLeaves) {
              const isCross = relLeaf.includes("crossover")
              const isMut = relLeaf.includes("mutate")
              const operator = isCross ? "crossover" : isMut ? "mutate" : "ne"
              const harness = compactHarnessMeta(tryReadJson(join(leaf, "reflect.harness.json")))
              const corr = tryReadJson(join(leaf, "correction.json"))
              const plansDir = join(leaf, "plans")
              for (const f of listDir(plansDir).sort((a, b) => a.name.localeCompare(b.name))) {
                if (!f.isFile() || !f.name.endsWith(".json")) continue
                const parsed = parsePlanName(f.name)
                if (!parsed) continue
                const planPath = join(plansDir, f.name)
                const pDoc = tryReadJson(planPath)
                const bid = note?.behaviorId ?? (pDoc?.planId ? behaviorByPlanId.get(pDoc.planId) : null) ?? null
                const hInfo = bid ? candHist.get(bid) : null
                const genTag = `g${gd.num}·ne${idx}`
                // 避免 retry 目录同 ne 槽撞车时加后缀
                const uniqueGen = gens.has(genTag) && armTrees.some((x) => x.unit === armName && x.gen === genTag && x.layer === parsed.layer)
                  ? `${genTag}r`
                  : genTag
                const popInfo = {
                  generation: gd.num,
                  origin: hInfo?.origin ?? operator,
                  operator,
                  parentBehaviorIds: hInfo?.parentBehaviorIds ?? [],
                  summary: note?.summary ?? hInfo?.thoughtSummary ?? null,
                  mutationSummary: note?.mutationSummary ?? null,
                  mechanism: note?.mechanism ?? null,
                  inParentPool: Boolean(bid && inParentPoolSet.has(bid)),
                  isChampion: Boolean(hInfo?.championGens?.length),
                  championGens: hInfo?.championGens ?? [],
                  evaluations: hInfo?.evaluations ?? [],
                  correction: corr
                    ? {
                        attempts: corr.attempts ?? null,
                        repairs: corr.repairs ?? null,
                        sandboxCalls: corr.sandboxCalls ?? 0,
                        sandboxRefused: corr.sandboxRefused ?? 0,
                      }
                    : null,
                }
                const t = addV3Tree({
                  planPath,
                  layer: parsed.layer,
                  label: parsed.label,
                  gen: uniqueGen,
                  genNum: v3GenRank(genTag),
                  stageKind: operator === "crossover" ? "crossover" : "mutate",
                  slotLabel: `${slot.name}/${relLeaf}`,
                  behaviorId: bid,
                  harness,
                  population: popInfo,
                })
                if (t) {
                  candidatesSummary.push({
                    generation: gd.num,
                    gen: uniqueGen,
                    treeKey: t.key,
                    behaviorId: bid,
                    planId: t.summary.planId,
                    origin: popInfo.origin,
                    operator,
                    parentBehaviorIds: popInfo.parentBehaviorIds,
                    inParentPool: popInfo.inParentPool,
                    isChampion: popInfo.isChampion,
                    isPublished: t.v3.isPublished,
                    evaluations: popInfo.evaluations,
                  })
                }
              }
            }
          }
        }

        // ME 阶段：insight + inject
        const meDir = join(gDir, "me")
        if (existsSync(meDir)) {
          const insightDir = join(meDir, "insight")
          for (const inf of listDir(insightDir)) {
            if (!inf.isFile() || !inf.name.endsWith(".json")) continue
            const doc = tryReadJson(join(insightDir, inf.name))
            if (doc && doc.schema) {
              metaInsights.push({
                generation: doc.generation ?? gd.num,
                convergence: doc.convergence ?? null,
                strongComponents: doc.strongComponents ?? [],
                blindSpots: doc.blindSpots ?? [],
                directions: (doc.directions ?? []).map((d) => ({
                  id: d.id ?? null,
                  name: d.name ?? null,
                  rationale: d.rationale ?? null,
                  changes: d.changes ?? [],
                })),
                publicSummary: doc.publicSummary ?? null,
              })
            }
          }
          const meLeafDirs = findPlanLeafDirs(meDir)
          meLeafDirs.forEach((leaf, mIdx) => {
            const note = readCandidateNoteText(leaf)
            const harness = compactHarnessMeta(tryReadJson(join(leaf, "reflect.harness.json")) ?? tryReadJson(join(leaf, "rewrite.v3.general.harness.json")))
            const plansDir = join(leaf, "plans")
            for (const f of listDir(plansDir).sort((a, b) => a.name.localeCompare(b.name))) {
              if (!f.isFile() || !f.name.endsWith(".json")) continue
              const parsed = parsePlanName(f.name)
              if (!parsed) continue
              const planPath = join(plansDir, f.name)
              const pDoc = tryReadJson(planPath)
              const bid = note?.behaviorId ?? (pDoc?.planId ? behaviorByPlanId.get(pDoc.planId) : null) ?? null
              const hInfo = bid ? candHist.get(bid) : null
              const genTag = `g${gd.num}·me${mIdx}`
              addV3Tree({
                planPath,
                layer: parsed.layer,
                label: parsed.label,
                gen: genTag,
                genNum: v3GenRank(genTag),
                stageKind: "meta-inject",
                slotLabel: relative(meDir, leaf).split(sep).join("/"),
                behaviorId: bid,
                harness,
                population: {
                  generation: gd.num,
                  origin: "meta-inject",
                  operator: "meta-inject",
                  parentBehaviorIds: hInfo?.parentBehaviorIds ?? [],
                  summary: note?.summary ?? hInfo?.thoughtSummary ?? null,
                  mutationSummary: null,
                  mechanism: note?.mechanism ?? null,
                  inParentPool: Boolean(bid && inParentPoolSet.has(bid)),
                  isChampion: Boolean(hInfo?.championGens?.length),
                  championGens: hInfo?.championGens ?? [],
                  evaluations: hInfo?.evaluations ?? [],
                  correction: null,
                },
              })
            }
          })
        }

        // Singles 刷新 / 最终发布
        const singlesDir = join(gDir, "singles")
        if (existsSync(singlesDir)) {
          const sPlansDir = join(singlesDir, "plans")
          const sNote = readCandidateNoteText(singlesDir)
          const genTag = `g${gd.num}·pub`
          for (const f of listDir(sPlansDir).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!f.isFile() || !f.name.endsWith(".json")) continue
            const parsed = parsePlanName(f.name)
            if (!parsed) continue
            const stageDirName = parsed.layer === "general" ? "general" : `single-${parsed.label}`
            const harness = compactHarnessMeta(tryReadJson(join(singlesDir, "stages", stageDirName, "draft.json.harness.json")))
            const rc = tryReadJson(join(singlesDir, "stages", stageDirName, "draft.json.route-compare.json"))
            addV3Tree({
              planPath: join(sPlansDir, f.name),
              layer: parsed.layer,
              label: parsed.label,
              gen: genTag,
              genNum: v3GenRank(genTag),
              stageKind: parsed.layer === "general" ? "published-general" : "singles-refresh",
              slotLabel: "singles",
              behaviorId: parsed.layer === "general" ? publishedBehaviorId : null,
              harness,
              routeCompare: rc,
              population: {
                generation: gd.num,
                origin: "singles-refresh",
                operator: "singles-refresh",
                parentBehaviorIds: [],
                summary: sNote?.summary ?? null,
                mutationSummary: null,
                mechanism: null,
                inParentPool: true,
                isChampion: true,
                championGens: [],
                evaluations: [],
                correction: null,
              },
            })
          }
        }
      }

      // 为种群候选的 changeSummary 用实际父代重算（若找不到父代再走 genOrder 上一代）
      armSummaries.push({
        arm: armName,
        armVersion: /^v4\b|^v4-/i.test(armName) ? "v4" : "v3",
        pipeline,
        toolMode,
        model: defaultModel,
        runConfig,
        rounds: rsArm?.rounds ?? genDirs.length,
        gamesPerOpponent: rsArm?.gamesPerOpponentPerRound ?? inputsM?.crn?.gamesPerOpponent ?? null,
        completedSchedule: rsArm?.completedSchedule ?? Boolean(ts?.published || ts?.selected),
        published: rsArm?.published ?? Boolean(ts?.published || ts?.selected),
        publishedBehaviorId,
        evolutionChildrenProduced: rsArm?.evolutionChildrenProduced ?? candidatesSummary.filter((c) => c.generation > 0).length,
        evolutionChildrenAdopted: rsArm?.evolutionChildrenAdopted ?? null,
        evolution: rsArm?.evolution ?? null,
        checkpoints,
        sandbox: rsArm?.sandbox ?? null,
        budget: rsArm?.budget ?? compactLedgerSummary(ledger),
        finalV: rsArm?.finalV ?? null,
        heldout: resultSummary?.heldout?.details?.arms?.[armName] ?? null,
        population: {
          generations: genSummaries,
          candidates: candidatesSummary,
          metaInsights,
          errors: histErrors,
        },
      })
    }
  }

  if (trees.length === 0) return null

  const genOrder = buildGenOrder("v3", [...gens])
  // 计算相邻代（或父代）changeSummary
  const treeByUnitLayerGen = new Map()
  const treeByArmBehavior = new Map()
  for (const t of trees) {
    treeByUnitLayerGen.set(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}|${t.gen}`, t)
    if (t.layer === "general" && t.v3?.behaviorId) {
      treeByArmBehavior.set(`${t.unit}|${t.v3.behaviorId}`, t)
    }
  }
  for (const t of trees) {
    const curPlan = plansByCtx.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`)?.get(t.gen)
    if (!curPlan) continue
    let baseTree = null
    const parentBid = t.v3?.population?.parentBehaviorIds?.[0] ?? null
    if (parentBid) {
      baseTree = treeByArmBehavior.get(`${t.unit}|${parentBid}`) ?? null
    }
    if (!baseTree) {
      const byGen = plansByCtx.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}`)
      const at = genOrder.indexOf(t.gen)
      for (let i = at - 1; i >= 0; i--) {
        if (byGen?.has(genOrder[i])) {
          baseTree = treeByUnitLayerGen.get(`${t.model}|${t.unit}|${t.layer}|${t.label ?? ""}|${genOrder[i]}`) ?? null
          break
        }
      }
    }
    if (!baseTree || baseTree === t) continue
    const basePlan = plansByCtx.get(`${baseTree.model}|${baseTree.unit}|${baseTree.layer}|${baseTree.label ?? ""}`)?.get(baseTree.gen)
    if (!basePlan) continue
    t.v3.diffBaseKey = baseTree.key
    t.v3.diffBaseGen = baseTree.gen
    t.changeSummary = changeSummaryOf(diffPlans(basePlan, curPlan), baseTree.gen)
  }

  const hasV4 = armSummaries.some((a) => a.armVersion === "v4" || String(a.runConfig?.schema ?? "").startsWith("v4"))
  let v4Analysis = null
  const paidMatch = /^v4-route-a-paid-(.+)$/.exec(rootName)
  if (paidMatch) {
    const aDir = join(OUTPUT_DIR, `v4-route-a-analysis-${paidMatch[1]}`)
    if (existsSync(aDir)) {
      const retest = tryReadJson(join(aDir, "retest-summary.json"))
      const paired = tryReadJson(join(aDir, "paired.json"))
      const cost = tryReadJson(join(aDir, "cost.json"))
      if (retest || paired || cost) {
        v4Analysis = {
          dir: `v4-route-a-analysis-${paidMatch[1]}`,
          schema: retest?.schema ?? paired?.schema ?? cost?.schema ?? null,
          scope: retest?.scope ?? cost?.scope ?? null,
          pairedOverall: retest?.paired?.overall ?? null,
          pairCost: cost?.pair ?? null,
        }
      }
    }
  }

  return {
    id: rootName,
    label: rootName,
    layout: "v3",
    models: [...models.entries()]
      .map(([id, v]) => ({ id, versions: [v.version], units: v.units.size, trees: v.trees }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    ...finishUnitDeckIndex(unitIdx),
    generations: genOrder,
    genOrder,
    layers: [...layersSeen].sort(),
    ratings: { byModel: null, byModelDeck: null, history: null },
    v3: {
      schema: resultSummary?.schema ?? (comparison ? "v3-comparison/1" : hasV4 ? "v4-comparison/1" : "v3-single/1"),
      hasV4,
      v4Analysis,
      model: resultSummary?.model ?? comparison?.model ?? [...models.keys()][0] ?? null,
      gameVersion: resultSummary?.gameVersion ?? comparison?.gameVersion ?? null,
      comparisonGroup: resultSummary?.comparisonGroup ?? comparison?.groupId ?? null,
      comparisonSha256: resultSummary?.comparisonSha256 ?? null,
      productionDefaults: resultSummary?.productionDefaults ?? null,
      costAuthorization: resultSummary?.costAuthorization ?? authorization ?? null,
      total: resultSummary?.total ?? null,
      metricSet: metricSet
        ? {
            id: metricSet.id ?? metricSet.metricSetId ?? null,
            metrics: (metricSet.metrics ?? []).map((m) => ({
              id: m.id,
              name: m.name ?? m.label ?? m.id,
              direction: m.direction ?? null,
            })),
          }
        : null,
      heldout: postfreeze || resultSummary?.heldout
        ? {
            executed: Boolean(resultSummary?.heldout?.executed ?? postfreeze?.rows?.length),
            scheduleGames: resultSummary?.heldout?.scheduleGames ?? null,
            completedGames: resultSummary?.heldout?.completedGames ?? null,
            uniqueObservations: resultSummary?.heldout?.uniqueHeldoutObservations ?? null,
            reusedObservations: resultSummary?.heldout?.reusedBehaviorObservations ?? null,
            freezeHash: postfreeze?.freezeHash ?? resultSummary?.heldout?.freezeHash ?? null,
            axes: postfreeze?.axes ?? { x1: "cumulativeGames", x2: "cumulativeTokens" },
            rows: heldoutRows,
            arms: resultSummary?.heldout?.details?.arms ?? null,
            comparisons: resultSummary?.heldout?.details?.comparisons ?? [],
            finalAnalysisSchema: finalAnalysis?.schema ?? null,
          }
        : null,
      arms: armSummaries,
    },
    trees,
  }
}

/**
 * 单元 → 我方三张角色名（旧口径，仅供兼容）。
 * 已被 `makeUnitDeckIndex` / `finishUnitDeckIndex` 取代：本函数取每单元**第一棵**树的
 * 牌组，隐含假设「一个单元 = 一套牌」，在 `plans/<模型>/` 这类一目录多牌的布局上会错。
 * 保留仅为旧调用方兜底，新代码一律走 `tree.ownCharacters`。
 */
function buildUnitLabels(trees) {
  const out = {}
  for (const t of trees) {
    const k = `${t.model}|${t.version}|${t.unit}`
    if (out[k]) continue
    const deck = t.ownDeckCode ? decodeDeck(t.ownDeckCode) : null
    if (deck) out[k] = deck.characters
  }
  return out
}

// ── 冗余模式统计（判据唯一来源 = src/runtime/plan-oneshot/pattern-stats.ts）──────
//
// 本脚本**不实现任何判据**：它把刚写出的 manifest 交给 pattern-stats-export.ts
// （通过 gnx / tsx 跑 TS 源码，直接 import 包内 TS），拿回逐树统计后合并。
// 统计产物与 manifest 同一次重建里更新，所以「保鲜」是同一套判定。

/** 找到 gnx 的入口（@gi-tcg/config 的 bin），返回绝对路径或 null */
export function resolveGnxBin() {
  const candidates = [
    join(AGENT_PKG, "node_modules", "@gi-tcg", "config", "bin", "gnx.mjs"),
    join(REPO_ROOT, "node_modules", "@gi-tcg", "config", "bin", "gnx.mjs"),
    join(REPO_ROOT, "packages", "config", "bin", "gnx.mjs"),
  ]
  return candidates.find((p) => existsSync(p)) ?? null
}

/**
 * 跑桥接脚本产出 pattern-stats.json。
 * 用 `node <gnx.mjs> …` 而不是 `pnpm exec gnx …`：两者跑的是同一个 gnx 入口，
 * 但前者不经过 pnpm / .cmd shell，路径含空格时也不需要引号转义（Windows 上
 * spawn 一个 .cmd 需要 shell:true，会带来注入与路径转义问题）。
 * 已存在旧产物时传 `--prev`，只重算 mtime+size 变化的树。
 */
export function exportPatternStats({ manifestFile = MANIFEST_FILE, outFile = STATS_FILE, quiet = false } = {}) {
  const bin = resolveGnxBin()
  if (!bin) return { ok: false, error: "未找到 gnx（@gi-tcg/config/bin/gnx.mjs）——跳过冗余统计" }
  if (!existsSync(STATS_BRIDGE)) return { ok: false, error: `桥接脚本缺失：${STATS_BRIDGE}` }
  const argv = [bin, STATS_BRIDGE, "--manifest", manifestFile, "--root", OUTPUT_DIR, "--out", outFile]
  if (existsSync(outFile)) argv.push("--prev", outFile)
  if (quiet) argv.push("--quiet")
  const t0 = Date.now()
  const r = spawnSync(process.execPath, argv, { cwd: AGENT_PKG, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 })
  const ms = Date.now() - t0
  if (r.error) return { ok: false, error: `桥接执行失败：${r.error.message}`, ms }
  if (r.status !== 0) return { ok: false, error: `桥接退出码 ${r.status}：${(r.stderr || r.stdout || "").trim().slice(0, 600)}`, ms }
  let doc
  try {
    doc = JSON.parse(readFileSync(outFile, "utf-8"))
  } catch (err) {
    return { ok: false, error: `统计产物不可解析：${err.message}`, ms }
  }
  return { ok: true, doc, ms, stdout: (r.stdout ?? "").trim() }
}

/**
 * 把统计产物合并进 manifest（纯函数，smoke 直接单测）：
 * - 每棵树挂 `stats` = compact 视图（缺失/失败 → null，并带 statsError）
 * - manifest.stats = 汇总（ok / trees / failed / computed / reused / error）
 * 旧产物（无 compact）与坏产物一律按「无统计」处理，不抛错。
 */
export function mergeStatsIntoManifest(manifest, statsDoc, { error = null } = {}) {
  const entries = statsDoc?.trees ?? {}
  let withStats = 0
  let failed = 0
  let total = 0
  for (const ds of manifest.datasets ?? []) {
    for (const t of ds.trees ?? []) {
      total++
      const e = entries[t.key]
      if (e && e.compact && !e.error) {
        t.stats = e.compact
        delete t.statsError
        withStats++
      } else {
        t.stats = null
        if (e?.error) t.statsError = e.error
        else delete t.statsError
        failed++
      }
    }
  }
  const src = statsDoc?.source ?? {}
  manifest.stats = {
    version: statsDoc?.version ?? "PlanTreePatternStatsV1",
    generatedAt: statsDoc?.generatedAt ?? null,
    // ok = 每棵树都有统计；桥接整体失败时 error 非空（serve 据此不再反复重试）
    ok: error === null && Object.keys(entries).length > 0 && failed === 0,
    error: error ?? null,
    // 判据指纹：pattern-stats.ts + rule-key.ts + 桥接脚本的 sha256 前 12 位
    judgement: src.judgement ?? null,
    trees: withStats,
    failed,
    total,
    computed: src.computed ?? null,
    reused: src.reused ?? null,
    file: "pattern-stats.json",
  }
  return manifest
}

// ── 脚本台账（option sequences P1/P2；判据唯一来源 = mesh-stats.ts + 契约 §3）────
//
// 与冗余统计同一模式：本脚本不实现判据，把刚写出的 manifest 交给
// script-ledger-export.ts（gnx/tsx 跑 TS），拿回逐树 CompactScriptLedger 后合并。
// 契约：scripts/plan-tree-viewer/script-ledger.contract.md。
//
// 为什么只有**声明了脚本**的树才有这份数据：桥接要读 `plan_trace.json`（全库 17 万份），
// 只有脚本面才需要事件账。无脚本面的树在桥接里直接 `skipped`（不读盘），合并侧
// **不写** `scriptLedger` 键（契约 §2：不是 `declared:false`）。
//
// 失败**不阻断**索引：`manifest.scriptLedger.ok=false` + 原因，页面按「台账不可用」展示。

/**
 * 跑桥接脚本产出 script-ledger.json（与 exportPatternStats 同法：`node gnx.mjs …`）。
 * 已存在旧产物时传 `--prev`，只重算 plan mtime/size + trace 集合指纹变化的树。
 */
export function exportScriptLedger({ manifestFile = MANIFEST_FILE, outFile = LEDGER_FILE, quiet = false } = {}) {
  const bin = resolveGnxBin()
  if (!bin) return { ok: false, error: "未找到 gnx（@gi-tcg/config/bin/gnx.mjs）——跳过脚本台账" }
  if (!existsSync(LEDGER_BRIDGE)) return { ok: false, error: `桥接脚本缺失：${LEDGER_BRIDGE}` }
  const argv = [bin, LEDGER_BRIDGE, "--manifest", manifestFile, "--root", OUTPUT_DIR, "--out", outFile]
  if (existsSync(outFile)) argv.push("--prev", outFile)
  if (quiet) argv.push("--quiet")
  const t0 = Date.now()
  const r = spawnSync(process.execPath, argv, { cwd: AGENT_PKG, encoding: "utf-8", maxBuffer: 32 * 1024 * 1024 })
  const ms = Date.now() - t0
  if (r.error) return { ok: false, error: `桥接执行失败：${r.error.message}`, ms }
  if (r.status !== 0) return { ok: false, error: `桥接退出码 ${r.status}：${(r.stderr || r.stdout || "").trim().slice(0, 600)}`, ms }
  let doc
  try {
    doc = JSON.parse(readFileSync(outFile, "utf-8"))
  } catch (err) {
    return { ok: false, error: `台账产物不可解析：${err.message}`, ms }
  }
  return { ok: true, doc, ms, stdout: (r.stdout ?? "").trim() }
}

/**
 * 把台账产物合并进 manifest（纯函数，smoke 直接单测）：
 * - 有 `compact` 且无 `error` 的树挂 `tree.scriptLedger`；
 * - 其余树**删除**该键（契约 §2：无脚本面 = 无此键，不是 `declared:false`）；
 * - `manifest.scriptLedger` = 汇总（ok / trees / traces / computed / reused / skipped / failed / judgement / file）。
 * 旧产物 / 坏产物一律按「无台账」处理，不抛错。
 */
export function mergeLedgerIntoManifest(manifest, ledgerDoc, { error = null } = {}) {
  const entries = ledgerDoc?.trees ?? {}
  let withLedger = 0
  let failed = 0
  for (const ds of manifest.datasets ?? []) {
    for (const t of ds.trees ?? []) {
      const e = entries[t.key]
      if (e && e.compact && !e.error) {
        t.scriptLedger = e.compact
        delete t.scriptLedgerError
        withLedger++
      } else {
        delete t.scriptLedger
        if (e?.error) {
          t.scriptLedgerError = e.error
          failed++
        } else {
          delete t.scriptLedgerError
        }
      }
    }
  }
  const src = ledgerDoc?.source ?? {}
  manifest.scriptLedger = {
    version: ledgerDoc?.version ?? "PlanTreeScriptLedgerV1",
    generatedAt: ledgerDoc?.generatedAt ?? null,
    // ok = 桥接跑通且没有一棵树失败（**不是**「至少有一棵脚本树」：整个语料没有脚本面
    // 是合法情形，此时 trees=0 / ok=true）。serve 据此决定要不要反复重试。
    ok: error === null && failed === 0,
    error: error ?? null,
    judgement: src.judgement ?? null,
    trees: withLedger,
    failed,
    computed: src.computed ?? null,
    reused: src.reused ?? null,
    skipped: src.skipped ?? null,
    traces: src.traces ?? null,
    file: "script-ledger.json",
  }
  return manifest
}

// ── 实战证据（battles run 目录 → 树）──────────────────────────────────────
//
// plans/ 布局的数据集**不在 battles 上建树**（同一棵树会被索引两次），但 run 目录
// 里的 `summary.json` 是「只有跑过才知道」的读数：战绩、覆盖率、兜底率，以及
// **逐规则命中表**（键就是 rule-key.ts 的归因键：`global:<p>` /
// `phase:<id>:global:<p>` / `intent:<id>:global:<p>` / `opening:0`）。
// 把它按 planId 挂回树，规则卡上就能直接标「这条规则实际命中 N 次」。
//
// 去重口径：同一个 run 目录里同一个 planId 只取一次（side 号小者优先）。
// 镜像对局两侧是同一棵树，两个 summary 相加会把 16 局算成 32 局。

const EVIDENCE_KEYS = ["games", "wins", "losses", "draws", "avgRounds", "avgCoverage", "fallbackRate"]

/**
 * 单数据集证据扫描的读盘预算（2026-11）。
 *
 * 现场：`tournament-48-flash` 1,496 个 run 用了 366 秒、`tournament-v40-flash-r4-20261105`
 * 有 13,700 个 run ⇒ 无上限时一次全量重建要一个多小时，自动重建必然超时。
 * 成本几乎全在 `readTraceDigest`：每个过闸 run 读最多 `TRACE_DIGEST_CAP` 局
 * `plan_trace.json`，几万个 run 就是几十万次读。
 *
 * 两道预算都**写入 manifest**（`datasets[].evidenceSampling`）并打日志，不静默：
 *   - `maxRuns`：run 目录等距取样上限（超过则按排序后下标等距抽取，覆盖各组）；
 *   - `maxTraceRuns`：读 trace 摘要的 run 数上限（trace 摘要本来就是抽样读数，
 *     不改变「games / wins / perRuleHits」这些来自 summary 的完整口径）。
 * 环境变量可覆盖，便于需要全量证据时显式放开。
 */
const EVIDENCE_MAX_RUNS = Number(process.env.PLAN_VIEWER_EVIDENCE_MAX_RUNS ?? 1200)
const EVIDENCE_MAX_TRACE_RUNS = Number(process.env.PLAN_VIEWER_EVIDENCE_MAX_TRACE_RUNS ?? 240)

// ── L1 批次（2026-10-09/10）的对局读数：summary 新键 + trace 条目录像 ──────────
//
// 三条纪律（与查看器既有的「不假装」传统一致）：
//   ① **trace 取样是有闸的**：全库 17 万份 `plan_trace.json`，无差别读会把索引重建拖垮。
//      闸 = 该 run 的计划声明了 L1 决策面键（`budget` / `values` / `then.scoreWeights`）
//      **或** summary 带了 L1 读数键（`perRuleThenMissBudget` / `seatPairs` / `perSeat`）。
//      闸不通过 ⇒ `trace: null`（**不写空态**，读侧整块不渲染）。
//      L1-8 的 threat 后验键（`lethalPPost` / `burstPPost` / `maxDamageWithinActions.*`）
//      落在同一批 trace 上，故随同一取样一起覆盖（实测 L1 集成批次四族键同文件）。
//   ② 每个 run 目录的取样条数有上限（`TRACE_DIGEST_CAP` 条决策点/局），
//      并把 `sampled` / `games` 两个数一起落档——**取样 ≠ 全量**，读侧必须能看出来。
//   ③ 只做**形状读数**（键在不在、计数多少），不重算任何判据：判据的唯一来源是
//      `plan_trace.json` 与 summary 本身，本文件只做搬运与求和。
const TRACE_DIGEST_CAP = 20
/** L1 决策面键的静态闸（计划侧） */
function planHasL1DecisionSurface(plan) {
  if (plan?.budget && Array.isArray(plan.budget.perTurn) && plan.budget.perTurn.length) return true
  if (plan?.values && typeof plan.values === "object" && Object.keys(plan.values).length) return true
  const stacks = [plan?.rules ?? [], ...(plan?.phases ?? []).map((p) => p?.rules ?? []), ...(plan?.intents ?? []).map((i) => i?.rules ?? [])]
  for (const rules of stacks) for (const r of rules) if (r?.then?.scoreWeights != null) return true
  return false
}
/** V4 决策面键的静态闸（计划侧：触发 localSearch / onDefeatChooseActive / handPolicy / reroll.buckets / earlyEnd trace 采样） */
function planHasV4DecisionSurface(plan) {
  if (plan?.localSearch?.enabled === true) return true
  if (Array.isArray(plan?.onDefeatChooseActive) && plan.onDefeatChooseActive.length > 0) return true
  if (plan?.handPolicy && typeof plan.handPolicy === "object") return true
  if ((plan?.intents ?? []).some((i) => i?.handPolicy || i?.allowEarlyEndForInitiative === true)) return true
  if ((plan?.opening?.reroll ?? []).some((r) => Array.isArray(r?.buckets) && r.buckets.length > 0)) return true
  return false
}
/** L1 读数键的 summary 闸 */
function summaryHasL1Readings(summary) {
  return Boolean(summary?.seatPairs || summary?.perSeat || (summary?.perRuleThenMissBudget && Object.keys(summary.perRuleThenMissBudget).length))
}

/**
 * 一个 run 目录的 trace 条目录像（**取样**，`cap` 条决策点）。
 * 返回 null = 没读到任何 trace（读侧按「无此读数」降级，不画 0）。
 */
export function readTraceDigest(runDir, { cap = TRACE_DIGEST_CAP, side = 0 } = {}) {
  const games = listDir(runDir)
    .filter((e) => e.isDirectory() && /^game-\d+$/.test(e.name))
    .map((e) => e.name)
    .sort()
  if (!games.length) return null
  const traceFileName = side === 0 ? "plan_trace.json" : `plan_trace.side${side}.json`
  const digest = {
    games: games.length,
    sampled: 0,
    entries: 0,
    // 条目 `budget: {spent, max, entry, hit, filtered?}`（配额闸读数）
    budget: { key: 0, hit: 0, miss: 0, filtered: 0, filteredRuns: 0, maxSpent: 0 },
    // 条目 `chosen.diceSpent`（净支出，含 0）+ `chosen.diceSpentReset: true`
    diceSpent: { key: 0, zero: 0, positive: 0, reset: 0, sum: 0, max: 0 },
    // 条目 `chosen.scoreBreakdown`（加权 tie-break 分解；只有声明 scoreWeights 的计划才有）
    scoreBreakdown: { key: 0 },
    // 条目 threat 的后验/多步键（L1-8）——只数"键在不在"，不重算概率
    threat: { maxDamageWithinActions1: 0, maxDamageWithinActions2: 0, maxDamageWithinActions3: 0, lethalPPost: 0, burstPPost: 0 },
    // 条目 `thenMissBudget: string[]`（被 budget 闸滤掉的**正交**归因）
    thenMissBudget: { entries: 0, keys: 0, keysMax: 0, perRule: {} },
    // `trace.summary.perRuleThenMissBudget`（L1-9 收尾批；**整局**口径，与上面的条目级分开）
    summaryThenMissBudget: { games: 0, keys: 0, perRule: {} },
    // ── V4 决策轨迹读数（LocalSearchV1 / tacticalSolver / defeatReplacement / diceGuard / endPhaseSnapshot）──
    localSearch: { entries: 0, ran: 0, overridden: 0, abstain: 0, nodesSum: 0, maxNodes: 0, maxDepth: 0, msSum: 0, triggers: {}, abstainReasons: {}, overrides: [] },
    tacticalSolver: { entries: 0, byDecision: {}, guardsBlocked: 0, guardsAllowed: 0, nodesSum: 0 },
    defeatReplacement: { entries: 0, bySource: {} },
    diceGuard: { entries: 0, blocked: 0, allowed: 0, abstain: 0 },
    endPhaseSnapshot: { entries: 0, projected: 0 },
    samples: [],
  }
  for (const g of games.slice(0, cap)) {
    const trace = tryReadJson(join(runDir, g, traceFileName))
    if (!trace || !Array.isArray(trace.entries)) continue
    digest.sampled++
    // 整局口径的逐规则 budget 落空表（trace 自带 summary，覆盖**全部**决策点，
    // 比抽样出来的条目级计数可信；两者都留，读侧能看出区别）
    const sTmb = trace.summary?.perRuleThenMissBudget
    if (sTmb && Object.keys(sTmb).length) {
      digest.summaryThenMissBudget.games++
      for (const [k, v] of Object.entries(sTmb)) {
        digest.summaryThenMissBudget.perRule[k] = (digest.summaryThenMissBudget.perRule[k] ?? 0) + v
        digest.summaryThenMissBudget.keys++
      }
    }
    for (const en of trace.entries) {
      digest.entries++
      const b = en?.budget
      if (b && typeof b === "object") {
        digest.budget.key++
        if (b.hit === true) digest.budget.hit++
        else digest.budget.miss++
        if (typeof b.filtered === "number" && b.filtered > 0) {
          digest.budget.filtered += b.filtered
          digest.budget.filteredRuns++
        }
        if (typeof b.spent === "number" && b.spent > digest.budget.maxSpent) digest.budget.maxSpent = b.spent
      }
      const ds = en?.chosen?.diceSpent
      if (typeof ds === "number") {
        digest.diceSpent.key++
        if (ds === 0) digest.diceSpent.zero++
        else digest.diceSpent.positive++
        digest.diceSpent.sum += ds
        if (ds > digest.diceSpent.max) digest.diceSpent.max = ds
      }
      if (en?.chosen?.diceSpentReset === true) digest.diceSpent.reset++
      if (en?.chosen?.scoreBreakdown != null) digest.scoreBreakdown.key++
      const th = en?.threat
      if (th && typeof th === "object") {
        for (const n of [1, 2, 3]) if (typeof th[`maxDamageWithinActions${n}`] === "number") digest.threat[`maxDamageWithinActions${n}`]++
        if (typeof th.lethalPPost === "number") digest.threat.lethalPPost++
        if (typeof th.burstPPost === "number") digest.threat.burstPPost++
      }
      const tmb = en?.thenMissBudget
      if (Array.isArray(tmb) && tmb.length) {
        digest.thenMissBudget.entries++
        digest.thenMissBudget.keys += tmb.length
        if (tmb.length > digest.thenMissBudget.keysMax) digest.thenMissBudget.keysMax = tmb.length
        for (const k of tmb) digest.thenMissBudget.perRule[String(k)] = (digest.thenMissBudget.perRule[String(k)] ?? 0) + 1
      }
      // V4 localSearch
      const ls = en?.localSearch
      if (ls && typeof ls === "object") {
        digest.localSearch.entries++
        if (ls.trigger) digest.localSearch.triggers[ls.trigger] = (digest.localSearch.triggers[ls.trigger] ?? 0) + 1
        if (ls.ran === true) {
          digest.localSearch.ran++
          if (typeof ls.nodesExpanded === "number") {
            digest.localSearch.nodesSum += ls.nodesExpanded
            if (ls.nodesExpanded > digest.localSearch.maxNodes) digest.localSearch.maxNodes = ls.nodesExpanded
          }
          if (typeof ls.maxDepthReached === "number" && ls.maxDepthReached > digest.localSearch.maxDepth) {
            digest.localSearch.maxDepth = ls.maxDepthReached
          }
          if (typeof ls.durationMs === "number") digest.localSearch.msSum += ls.durationMs
          if (ls.overridden === true) {
            digest.localSearch.overridden++
            if (digest.localSearch.overrides.length < 5) {
              digest.localSearch.overrides.push({
                game: g,
                seq: en.seq ?? null,
                round: en.round ?? null,
                trigger: ls.trigger ?? null,
                baselineActionCase: ls.baselineActionCase ?? null,
                bestActionCase: ls.bestActionCase ?? null,
                baselineScore: ls.baselineScore ?? null,
                bestScore: ls.bestScore ?? null,
                margin: ls.margin ?? null,
                bestSequenceCases: Array.isArray(ls.bestSequenceCases) ? ls.bestSequenceCases : [],
                nodesExpanded: ls.nodesExpanded ?? null,
                durationMs: ls.durationMs ?? null,
              })
            }
          }
        } else {
          digest.localSearch.abstain++
          const rsn = ls.abstainReason ?? "unknown"
          digest.localSearch.abstainReasons[rsn] = (digest.localSearch.abstainReasons[rsn] ?? 0) + 1
        }
      }
      // V4 tacticalSolver
      const ts = en?.tacticalSolver
      if (ts && typeof ts === "object") {
        digest.tacticalSolver.entries++
        const dec = ts.decision ?? "unknown"
        digest.tacticalSolver.byDecision[dec] = (digest.tacticalSolver.byDecision[dec] ?? 0) + 1
        if (typeof ts.nodesSpent === "number") digest.tacticalSolver.nodesSum += ts.nodesSpent
        for (const gt of Array.isArray(ts.guards) ? ts.guards : []) {
          if (gt?.decision === "block") digest.tacticalSolver.guardsBlocked++
          else if (gt?.decision === "allow") digest.tacticalSolver.guardsAllowed++
        }
      }
      // V4 defeatReplacement
      const dr = en?.defeatReplacement
      if (dr && typeof dr === "object") {
        digest.defeatReplacement.entries++
        const src = dr.source ?? "unknown"
        digest.defeatReplacement.bySource[src] = (digest.defeatReplacement.bySource[src] ?? 0) + 1
      }
      // V4 diceGuard
      if (Array.isArray(en?.diceGuard) && en.diceGuard.length) {
        digest.diceGuard.entries++
        for (const dg of en.diceGuard) {
          if (dg?.decision === "block") digest.diceGuard.blocked++
          else if (dg?.decision === "allow") digest.diceGuard.allowed++
          else if (dg?.decision === "abstain") digest.diceGuard.abstain++
        }
      }
      // V4 endPhaseSnapshot
      if (en?.endPhaseSnapshot && typeof en.endPhaseSnapshot === "object") {
        digest.endPhaseSnapshot.entries++
        if (en.endPhaseSnapshot.status === "projected") digest.endPhaseSnapshot.projected++
      }
      // 条目录像（最多 5 条"带新键"的取舍点）：行级贴回，人读用
      if (
        digest.samples.length < 5 &&
        (b ||
          typeof ds === "number" ||
          (Array.isArray(tmb) && tmb.length) ||
          ls?.overridden === true ||
          (ts && ts.decision !== "rule_chain") ||
          dr != null)
      ) {
        digest.samples.push({
          game: g,
          seq: en.seq ?? null,
          round: en.round ?? null,
          method: en.method ?? null,
          rule: en.matchedRule ? ruleHitKey({ scope: en.matchedRule.scope ?? "global", priority: en.matchedRule.priority, phaseId: en.matchedRule.phaseId ?? null }) : null,
          fallback: en.fallbackUsed === true,
          budget: b ? { spent: b.spent ?? null, max: b.max ?? null, entry: b.entry ?? null, hit: b.hit === true, filtered: b.filtered ?? null } : null,
          diceSpent: typeof ds === "number" ? ds : null,
          diceSpentReset: en?.chosen?.diceSpentReset === true,
          scoreKeys: en?.chosen?.scoreBreakdown != null ? Object.keys(en.chosen.scoreBreakdown).length : null,
          thenMissBudget: Array.isArray(tmb) ? tmb.slice(0, 6) : [],
          threatKeys: th ? ["lethalPPost", "burstPPost", "maxDamageWithinActions2", "maxDamageWithinActions3"].filter((k) => typeof th[k] === "number") : [],
          localSearch: ls?.ran ? { trigger: ls.trigger ?? null, overridden: ls.overridden === true, baseline: ls.baselineActionCase ?? null, best: ls.bestActionCase ?? null, margin: ls.margin ?? null } : null,
          defeatReplacement: dr?.source ?? null,
        })
      }
    }
  }
  if (!digest.sampled) return null
  digest.perRuleThenMissBudget = Object.entries(digest.thenMissBudget.perRule)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
  return digest
}

/** 一份 summary 里的 L1 run 级读数（seatPairs / perSeat / perRuleThenMissBudget） */
function runReadingsOfSummary(summary, rel, trace, dirRel = null) {
  return {
    rel,
    // 内容发现出来的 run 根（`<ds>/fix4-seatpairs/` 一类）其 `rel` 可能是空串
    // （`battleRunDirs` 的 rel 相对**根**而不是相对数据集）⇒ 另落 `dirRel`（相对数据集）
    // 供读侧做唯一标识，避免多个根下同名子目录互相冒充。
    dirRel,
    games: summary.games ?? null,
    wins: summary.wins ?? null,
    losses: summary.losses ?? null,
    draws: summary.draws ?? null,
    winRate: typeof summary.winRate === "number" ? summary.winRate : summary.games ? (summary.wins ?? 0) / summary.games : null,
    avgRounds: summary.avgRounds ?? null,
    avgCoverage: summary.avgCoverage ?? null,
    fallbackRate: summary.fallbackRate ?? null,
    // ④ 赛位对称性：`seatPairs: true` = 同一 seed 两侧各跑一局；`perSeat` = 逐侧战绩
    seatPairs: summary.seatPairs === true,
    perSeat: summary.perSeat ?? null,
    perRuleThenMissBudget: summary.perRuleThenMissBudget && Object.keys(summary.perRuleThenMissBudget).length ? summary.perRuleThenMissBudget : null,
    perRuleThenMissBudgetKeys: summary.perRuleThenMissBudget ? Object.keys(summary.perRuleThenMissBudget).length : 0,
    trace: trace ?? null,
  }
}

/**
 * 收集数据集的实战证据（`battles/**` + `arena/**` 一类 run 归档）。返回 `Map<planId, evidence>`。
 * 只认 planId 对得上的 summary（对不上就跳过，绝不按目录名硬配）。
 *
 * 根目录用 `all: true`：run 归档不止 `battles/`+`batches/`，plan:arena 落
 * `<ds>/arena/<分组>/runs/<对>/`、plan:tournament 落 `<ds>/tournament/`，都在
 * 命名根之外。漏掉它们的后果实测可见——skillboost-ab-20260924 跑了 1360+ 局，
 * 树的「①b 实战证据」却写「该树未出现在任何 run 目录里」。
 *
 * L1 批次增量（2026-10-09/10）：逐 run 另收 `perRuleThenMissBudget` / `seatPairs` /
 * `perSeat` 与（过闸后的）trace 条目录像，落在 `e.runReadings[]`；①b 的既有六指标
 * 与逐规则表**一个字节都不变**。
 */
export function collectBattleEvidence(datasetDir, { maxRuns = Infinity, maxTraceRuns = Infinity, meta = null } = {}) {
  const out = new Map()
  const allRuns = battleRunDirs(datasetDir, 5, { all: true })
  // run 抽样：只在大数据集上按等距取样（排序后的 run 列表天然按 pair/手臂分组，
  // 等距取样能覆盖到每一组，而不是只扫前 N 组）。
  const stride = Number.isFinite(maxRuns) && allRuns.length > maxRuns ? Math.ceil(allRuns.length / maxRuns) : 1
  const runs = stride > 1 ? allRuns.filter((_, i) => i % stride === 0) : allRuns
  let traceRuns = 0
  for (const run of runs) {
    const seenInRun = new Set()
    // trace 取样按 side 缓存（同一 run 下 side0 读 plan_trace.json，side1 读 plan_trace.side1.json）。
    const traceCacheBySide = new Map()
    for (const fname of run.files) {
      const m = /^plan\.side(\d+)\.json$/.exec(fname)
      if (!m) continue
      const side = Number(m[1])
      const plan = tryReadJson(join(run.dir, fname))
      if (!isPlanDoc(plan)) continue
      if (seenInRun.has(plan.planId)) continue
      const summary = tryReadJson(join(run.dir, side === 0 ? "summary.json" : `summary.side${side}.json`))
      if (!summary || summary.planId !== plan.planId) continue
      seenInRun.add(plan.planId)
      let e = out.get(plan.planId)
      if (!e) {
        e = { planId: plan.planId, runs: [], games: 0, wins: 0, losses: 0, draws: 0, perRuleHits: {}, perRuleThenMiss: {}, avgCoverage: null, fallbackRate: null, avgRounds: null, runReadings: [], _cov: [], _fb: [], _rd: [] }
        out.set(plan.planId, e)
      }
      e.runs.push(run.rel)
      e.games += summary.games ?? 0
      e.wins += summary.wins ?? 0
      e.losses += summary.losses ?? 0
      e.draws += summary.draws ?? 0
      if (typeof summary.avgCoverage === "number") e._cov.push(summary.avgCoverage)
      if (typeof summary.fallbackRate === "number") e._fb.push(summary.fallbackRate)
      if (typeof summary.avgRounds === "number") e._rd.push(summary.avgRounds)
      for (const [k, v] of Object.entries(summary.perRuleHits ?? {})) e.perRuleHits[k] = (e.perRuleHits[k] ?? 0) + v
      for (const [k, v] of Object.entries(summary.perRuleThenMiss ?? {})) e.perRuleThenMiss[k] = (e.perRuleThenMiss[k] ?? 0) + v
      // ── L1 / V4 批次：run 级读数 +（过闸的）trace 条目录像 ──
      const gate = planHasL1DecisionSurface(plan) || planHasV4DecisionSurface(plan) || summaryHasL1Readings(summary)
      if (gate) {
        if (!traceCacheBySide.has(side)) {
          // trace 摘要是**抽样读数**（每个 run 最多读 TRACE_DIGEST_CAP 局），
          // 所以对 run 数再设一个上限不改变口径，只限制单次重建的读盘量：
          // 锦标赛数据集一个 run 就可能有 20 份 plan_trace，几万个 run 会把重建拖到小时级。
          if (traceRuns < maxTraceRuns) {
            traceCacheBySide.set(side, readTraceDigest(run.dir, { side }))
            traceRuns++
          } else {
            traceCacheBySide.set(side, null)
          }
        }
        e.runReadings.push(runReadingsOfSummary(summary, run.rel, traceCacheBySide.get(side) ?? null, relative(datasetDir, run.dir).split(sep).join("/")))
      }
    }
  }
  if (meta) {
    meta.total = (meta.total ?? 0) + allRuns.length
    meta.scanned = (meta.scanned ?? 0) + runs.length
    meta.stride = Math.max(meta.stride ?? 1, stride)
    meta.traceRuns = (meta.traceRuns ?? 0) + traceRuns
  }
  const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null)
  for (const e of out.values()) {
    e.avgCoverage = mean(e._cov)
    e.fallbackRate = mean(e._fb)
    e.avgRounds = mean(e._rd)
    e.winRate = e.games > 0 ? e.wins / e.games : null
    delete e._cov
    delete e._fb
    delete e._rd
    if (!e.runReadings.length) delete e.runReadings
  }
  return out
}

/** 证据的轻量摘要（进 manifest；逐规则命中表太重，走 evidence.json 按需取） */
export function evidenceSummaryOf(e) {
  if (!e) return null
  const o = { runs: e.runs.length }
  for (const k of EVIDENCE_KEYS) o[k] = e[k] ?? null
  o.winRate = e.winRate ?? null
  o.perRuleKeys = Object.keys(e.perRuleHits).length
  // L1 批次增量（有则写、无则不写——老产物摘要逐字节不变）
  if (e.runReadings?.length) {
    o.runReadings = e.runReadings.length
    o.seatPairs = e.runReadings.some((r) => r.seatPairs)
    o.perRuleThenMissBudgetKeys = Object.values(e.runReadings).reduce((n, r) => Math.max(n, r.perRuleThenMissBudgetKeys ?? 0), 0)
    o.traceSampled = e.runReadings.reduce((n, r) => n + (r.trace?.sampled ?? 0), 0)
  }
  return o
}


// ── L1 批次的反思/裁决产物（replay-report / reflection / strength-gate）────────
//
// 三份产物都是**决策树旁边的旁档**，唯一机械联系是 **planId**：
//   `<out>.replay-report.json`   顶层 `resultClaims`（结果指标 claim 的 deferred→hit/miss 回填）
//   `<out>.reflection.json`      `ruleVerdicts[]`（含 `revise_budget` / `revise_values` 的归因键
//                                 `budget` / `values`）与 `revisedPlan.planId`
//   `<out>.strength-gate/<label>/{base,candidate}.json + gate/gate-report.json`
//                                 （闸裁决 + `rounds: {n,baseAvg,revisedAvg,diffAvg,method}`）
// 挂回键 = **被修订的那棵树**的 planId（replay-report/reflection 的 `basePlanId`；
// 强度闸取 `gate-report.plans.base.planId`）。挂不上的（如 portfolio 形态无 basePlanId）
// 就直接不落档——**绝不按目录名硬配**。
const REFLECTION_PRUNE_DIRS = new Set(["plans", "portfolios", "battles", "batches", "runs", "configs", "usage", "assets", "node_modules"])
const REFLECTION_SCAN_CAP = 120

/** 递归找反思产物（文件按名、闸按目录名）；剪掉已知的巨量子树 */
function findReflectionArtifacts(dir, depth = 0, out = { files: [], gateDirs: [] }) {
  if (depth > 4 || out.files.length + out.gateDirs.length > REFLECTION_SCAN_CAP) return out
  for (const e of listDir(dir)) {
    const p = join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name.startsWith("_") || e.name.startsWith("game-") || REFLECTION_PRUNE_DIRS.has(e.name)) continue
      if (e.name.endsWith(".strength-gate") || e.name === "strength-gate") out.gateDirs.push(p)
      else findReflectionArtifacts(p, depth + 1, out)
    } else if (e.isFile() && (/\.replay-report[.\w-]*\.json$/.test(e.name) || /\.reflection[.\w-]*\.json$/.test(e.name))) {
      out.files.push(p)
    }
  }
  return out
}

/**
 * 收集全库的反思/裁决产物，返回 `Map<basePlanId, reflection>`。
 *
 * 扫描面 = **整个 output 根**（与 `collectReadings` 同理由：产物常与被测的树分处不同数据集）。
 * 成本受三处约束：目录剪枝（plans / portfolios / game-* / `_` 前缀）、深度 ≤4、总条目数上限
 * （`REFLECTION_SCAN_CAP`）。读到的每份产物都只抽**读数形状**，不重算任何判据。
 */
export function collectReflectionArtifacts(scanRoot = OUTPUT_DIR) {
  const out = new Map()
  const rel = (p) => relative(scanRoot, p).split(sep).join("/")
  const bucket = (planId) => {
    if (typeof planId !== "string" || !planId) return null
    if (!out.has(planId)) out.set(planId, { reports: [], verdicts: [], gates: [] })
    return out.get(planId)
  }
  for (const e of listDir(scanRoot)) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name === "node_modules") continue
    const { files, gateDirs } = findReflectionArtifacts(join(scanRoot, e.name))
    for (const p of files) {
      const relPath = rel(p)
      const doc = tryReadJson(p)
      if (!doc || typeof doc !== "object") continue
      if (/\.replay-report[.\w-]*\.json$/.test(p)) {
        const b = bucket(doc.basePlanId)
        if (!b) continue
        // 兄弟计划（修订稿）：`<out>.replay-report.json` 的 `<out>`；读不到 / 不是树 ⇒ null
        const sibling = p.replace(/\.replay-report[.\w-]*\.json$/, "")
        const revised = isPlanDoc(tryReadJson(sibling)) ? { rel: rel(sibling), plan: tryReadJson(sibling) } : null
        b.reports.push({
          rel: relPath,
          basePlanId: doc.basePlanId ?? null,
          portfolioId: doc.portfolioId ?? null,
          totalAppliedOps: doc.totalAppliedOps ?? null,
          finalSource: doc.finalSource ?? null,
          overwrittenAppliedOps: doc.overwrittenAppliedOps ?? null,
          patches: (doc.patches ?? []).map((x) => ({
            patchIndex: x?.patchIndex ?? null,
            opsCount: x?.opsCount ?? null,
            assertions: (x?.assertions ?? []).length,
            meshClaims: (x?.meshClaims ?? []).length,
            fallbackRate: x?.fallbackRate ?? null,
            corpusDiagnostics: x?.corpusDiagnostics ?? null,
            openingReplay: x?.openingReplay ?? null,
          })),
          // ② resultClaims：结果指标 claim 的两层求值（reading = null ⇒ 全部 deferred）
          resultClaims: doc.resultClaims
            ? {
                reading: doc.resultClaims.reading
                  ? {
                      source: doc.resultClaims.reading.source ?? null,
                      verdict: doc.resultClaims.reading.verdict ?? null,
                      pairs: doc.resultClaims.reading.pairs ?? null,
                      winRatePp: doc.resultClaims.reading.winRatePp ?? null,
                      avgRounds: doc.resultClaims.reading.avgRounds ?? null,
                      ciLowerPp: doc.resultClaims.reading.ciLowerPp ?? null,
                      ciUpperPp: doc.resultClaims.reading.ciUpperPp ?? null,
                      note: doc.resultClaims.reading.note ?? null,
                    }
                  : null,
                claims: (doc.resultClaims.claims ?? []).map((c) => ({
                  claim: c?.claim ?? null,
                  granularity: c?.granularity ?? null,
                  target: c?.target ?? null,
                  metric: c?.metric ?? null,
                  status: c?.status ?? null,
                  matched: c?.matched ?? null,
                  detail: c?.detail ?? null,
                })),
              }
            : null,
          revised: revised ? { rel: revised.rel, planId: revised.plan.planId ?? null, sampling: revised.plan.sampling ?? null } : null,
        })
      } else {
        const b = bucket(doc.basePlanId)
        if (!b) continue
        b.verdicts.push({
          rel: relPath,
          basePlanId: doc.basePlanId ?? null,
          revisedPlanId: doc.revisedPlan?.planId ?? null,
          predictionsChanged: doc.revisedPredictions != null,
          // 归因键：`budget` / `values` = 顶层段 op（revise_budget / revise_values）
          ruleVerdicts: (doc.ruleVerdicts ?? []).map((v) => ({
            ruleRef: v?.ruleRef ?? null,
            verdict: v?.verdict ?? null,
            source: v?.source ?? null,
            justification: v?.justification ?? null,
            falsifiableClaim: v?.falsifiableClaim ?? null,
          })),
          routeSwitches: (doc.routeSwitches ?? []).length,
        })
      }
    }
    for (const gdir of gateDirs) {
      for (const child of listDir(gdir)) {
        if (!child.isDirectory() || child.name.startsWith("_")) continue
        const labelDir = join(gdir, child.name)
        const reportPath = join(labelDir, "gate", "gate-report.json")
        const doc = tryReadJson(reportPath)
        const basePlanId = doc?.plans?.base?.planId ?? null
        const b = bucket(basePlanId)
        if (!b) continue
        const candidate = tryReadJson(join(labelDir, "candidate.json"))
        const rounds = doc?.rounds ?? null
        b.gates.push({
          rel: rel(reportPath),
          label: child.name,
          basePlanId,
          revisedPlanId: doc?.plans?.revised?.planId ?? null,
          verdict: doc?.verdict ?? null,
          adoptionBlocked: doc?.adoptionBlocked ?? null,
          verdictReason: doc?.verdictReason ?? null,
          exitCode: doc?.exitCode ?? null,
          games: doc?.params?.games ?? null,
          pairs: doc?.paired?.n ?? null,
          meanDiffPp: doc?.paired?.meanDiffPp ?? null,
          equivDeltaWrPp: doc?.paired?.equivDeltaWrPp ?? null,
          ci: doc?.paired?.ci ?? null,
          sign: doc?.paired?.sign ?? null,
          // ③ `rounds`（回合数差）：diffAvg = mean_i(revisedRounds_i − baseRounds_i)，单位 = 回合
          rounds: rounds ? { n: rounds.n ?? null, baseAvg: rounds.baseAvg ?? null, revisedAvg: rounds.revisedAvg ?? null, diffAvg: rounds.diffAvg ?? null, method: rounds.method ?? null } : null,
          warnings: doc?.warnings ?? [],
          hasBase: existsSync(join(labelDir, "base.json")),
          hasCandidate: existsSync(join(labelDir, "candidate.json")),
          revisedSampling: candidate?.sampling ?? null,
        })
      }
    }
  }
  for (const rec of out.values()) {
    // 同一份产物可能被多次收（多个数据集根）——按 rel 去重
    for (const key of ["reports", "verdicts", "gates"]) {
      const seen = new Set()
      rec[key] = rec[key].filter((x) => (seen.has(x.rel) ? false : (seen.add(x.rel), true)))
    }
    if (!rec.reports.length) delete rec.reports
    if (!rec.verdicts.length) delete rec.verdicts
    if (!rec.gates.length) delete rec.gates
  }
  return out
}

// ── 图标资产 ───────────────────────────────────────────────────────────────
//
// 决策树里到处都是 defId（`self.active.defId == 1104`、`card_def_id: 321011`）。
// 光有名字还要在脑子里做一次映射，配上卡面缩略图就能一眼扫过去。
//
// 取数优先级（全部本地、零网络）：
//   1. `--assets <dir>`（显式指定）
//   2. `<repo>/packages/ui_assets/icon`        （新仓库的图标包；本 checkout 可能没有）
//   3. `<repo>/../genius-invokation/packages/ui_assets/icon`（同一工作区的旧 checkout）
//   4. `<repo>/packages/card_images`           （本仓库内、已入库的卡面集）
// 三者是**互补**的（实测 mesh-v2-p4 用到的 26 个 defId：ui_assets 命中 12、
// card_images 命中 24、并集 26），故逐个 id 依序找，不做「选一个目录」的取舍。
//
// 矢量图标（元素骰 / 伤害 / 护盾 / 充能 / 卡种 / 流程）来自本仓库
// `packages/web-ui-core/src/svg/`，按白名单挑，避免把 80 个 svg 全搬过去。

const CARD_ASSET_DIRS = [
  join(REPO_ROOT, "packages", "ui_assets", "icon"),
  join(REPO_ROOT, "..", "genius-invokation", "packages", "ui_assets", "icon"),
  join(REPO_ROOT, "packages", "card_images"),
]

const SVG_ASSET_DIRS = [join(REPO_ROOT, "packages", "web-ui-core", "src", "svg")]

// `--assets <dir>` 插入查找链最前（显式指定优先于自动探测）
if (ARGS.assetsDir) CARD_ASSET_DIRS.unshift(ARGS.assetsDir)

/** 白名单：视图里真的会用到的矢量图标（元素骰 / 资源 / 卡种 / 流程 / 动作） */
export const SVG_ASSETS = [
  "DiceAnemo", "DiceCryo", "DiceDendro", "DiceElectro", "DiceGeo", "DiceHydro", "DicePyro",
  "DiceOmniS", "DiceVoid", "DiceLegend", "DiceSame", "DiceEnergyNormal",
  "DamageIcon", "HealIcon", "BarrierIcon", "BondOfLifeIcon",
  "EnergyIconActive", "EnergyIconEmpty",
  "ArtifactIcon", "WeaponIcon", "TalentIcon", "TechniqueNormal",
  "ClockIcon", "HourglassIcon", "RoundTurnBlue", "RoundTurnYellow",
  "HistoryIcon", "SwitchActiveIcon", "TriggerIcon", "TuningIcon", "ExchangeCard",
  "SkillButtonBurstRing", "SkillAbandonIcon", "Exit", "Unknown",
  "HealthIcon", "CardCountHintBlue", "CardFrameSummon", "DefeatedIcon", "SkillButtonReactIcon",
]

/** 计划正文里出现的全部 defId（条件字段路径 + then 的 id 槽位）——图标只搬用到的那部分 */
export function collectDefIds(plan, into = new Set()) {
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const x of node) visit(x)
      return
    }
    if (!node || typeof node !== "object") return
    for (const [k, v] of Object.entries(node)) {
      if ((k === "card_def_id" || k === "skill_def_id" || k === "characterDefId" || k === "cardDefId") && typeof v === "number") into.add(v)
      else if (k === "target" && typeof v === "number") into.add(v)
      // B7-a chance 段的 `event.targetDefId`（抽牌事件命中的目标牌）也要图标
      else if (k === "targetDefId" && typeof v === "number") into.add(v)
      visit(v)
    }
  }
  visit(plan)
  const scanConds = (list) => {
    for (const c of Array.isArray(list) ? list : []) {
      for (const a of c?.anyOf ?? [c]) {
        const f = String(a?.field ?? "")
        // self.characters.<id>.* / hand.hasCard.<id> / (summons|supports).has.<id> / hasStatus.<id> / endPhase...supports.<id> …
        for (const m of f.matchAll(/\.(?:characters|hasCard|has|cardPlayedThisTurn|cardPlayedThisGame|hasStatus|supports|summons|holdP|hasCardP|canAfford)\.(\d+)/g)) {
          into.add(Number(m[1]))
        }
      }
    }
  }
  const scanHandPolicy = (hp) => {
    if (!hp || typeof hp !== "object") return
    for (const grp of [hp.protect, hp.preferDiscard, hp.latePlayMaxRound]) {
      for (const e of Array.isArray(grp) ? grp : []) scanConds(e?.when)
    }
  }
  for (const r of [...(plan?.rules ?? []), ...(plan?.phases ?? []).flatMap((p) => p?.rules ?? []), ...(plan?.intents ?? []).flatMap((i) => i?.rules ?? [])]) {
    scanConds(r?.when)
    scanConds(r?.condition)
  }
  for (const p of plan?.phases ?? []) scanConds(p?.when)
  for (const it of plan?.intents ?? []) {
    for (const k of ["entry_when", "success_when", "fail_when", "interrupt_when"]) scanConds(it?.[k])
    for (const e of it?.next ?? []) scanConds(e?.condition)
    for (const st of it?.script?.steps ?? []) scanConds(st?.checkpoint)
    scanHandPolicy(it?.handPolicy)
  }
  for (const s of [plan?.opening?.chooseActive, plan?.opening?.mulligan, plan?.opening?.reroll, plan?.selectCard, plan?.onDefeatChooseActive]) {
    for (const e of Array.isArray(s) ? s : []) scanConds(e?.when)
  }
  scanHandPolicy(plan?.handPolicy)
  scanConds(plan?.localSearch?.when)
  return into
}

/**
 * B7-a 环境随机段（`plan.chance`）的**结构摘要**（进 manifest，供树头徽章）。
 *
 * 只数结构，不重算 EV：EV 是执行期读数（依赖当前公开状态与精确模型），索引层没有那些输入，
 * 算出来只会是错的。正文渲染走前端按需 fetch 计划原文（`viewer.js` 的 `⑦ 环境随机段`）。
 *
 * 形状与 `chance-node.ts` 的 `ChanceNodeV1` 对齐：chance / decision / leaf 三类节点。
 * 节点 id 去重（同一 id 只数一次，防手工构造的共享 continuation 把计数吹大）。
 */
export function chanceSummaryOf(plan) {
  const root = plan?.chance
  if (!root || typeof root !== "object") return null
  const out = { nodes: 0, chanceNodes: 0, decisions: 0, leaves: 0, branches: 0, maxDepth: 0, events: [], leafSources: [] }
  const seen = new Set()
  const events = new Set()
  const sources = new Set()
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 24) return
    const id = typeof node.id === "string" ? node.id : null
    if (id) {
      if (seen.has(id)) return
      seen.add(id)
    }
    out.nodes++
    if (depth > out.maxDepth) out.maxDepth = depth
    if (node.kind === "chance") {
      out.chanceNodes++
      if (typeof node.event?.kind === "string") events.add(node.event.kind)
      for (const b of Array.isArray(node.branches) ? node.branches : []) {
        out.branches++
        walk(b?.continuation, depth + 1)
      }
    } else if (node.kind === "decision") {
      out.decisions++
      for (const c of Array.isArray(node.candidates) ? node.candidates : []) walk(c?.continuation, depth + 1)
    } else if (node.kind === "leaf") {
      out.leaves++
      if (typeof node.leaf?.source === "string") sources.add(node.leaf.source)
    }
  }
  walk(root, 0)
  if (!out.nodes) return null
  out.events = [...events].sort()
  out.leafSources = [...sources].sort()
  return out
}

/**
 * 同步图标到 `_viewer/assets/`。只搬**这轮索引真的用到**的 id（几百个而不是几千个），
 * mtime+size 未变的直接跳过（增量刷新时几乎零成本）。返回可用的 id 列表。
 */
export function syncAssets(defIds, { quiet = false } = {}) {
  const cardDir = join(VIEWER_DIR, "assets", "card")
  const svgDir = join(VIEWER_DIR, "assets", "svg")
  const available = []
  let copied = 0
  let bytes = 0
  mkdirSync(cardDir, { recursive: true })
  mkdirSync(svgDir, { recursive: true })

  const sameFile = (a, b) => {
    try {
      const sa = statSync(a)
      const sb = statSync(b)
      return sa.size === sb.size && sa.mtimeMs >= sb.mtimeMs
    } catch {
      return false
    }
  }

  const isActionCardAssetId = (id) => (id >= 210000 && id < 230000) || (id >= 310000 && id < 340000)
  const cardImagesDir = CARD_ASSET_DIRS[CARD_ASSET_DIRS.length - 1]
  const cardFirstDirs = [
    ...(ARGS.assetsDir ? [ARGS.assetsDir] : []),
    cardImagesDir,
    ...CARD_ASSET_DIRS.filter((d) => d !== ARGS.assetsDir && d !== cardImagesDir),
  ]

  for (const id of [...defIds].sort((a, b) => a - b)) {
    const dirs = isActionCardAssetId(id) ? cardFirstDirs : CARD_ASSET_DIRS
    let src = null
    for (const dir of dirs) {
      const p = join(dir, `${id}.webp`)
      if (existsSync(p)) {
        src = p
        break
      }
    }
    if (!src) continue
    available.push(id)
    const dst = join(cardDir, `${id}.webp`)
    if (sameFile(src, dst)) continue
    try {
      copyFileSync(src, dst)
      copied++
      bytes += statSync(dst).size
    } catch {
      /* 复制失败按「无图标」处理 */
    }
  }

  const svgs = []
  for (const name of SVG_ASSETS) {
    let src = null
    for (const dir of SVG_ASSET_DIRS) {
      const p = join(dir, `${name}.svg`)
      if (existsSync(p)) {
        src = p
        break
      }
    }
    if (!src) continue
    svgs.push(name)
    const dst = join(svgDir, `${name}.svg`)
    if (sameFile(src, dst)) continue
    try {
      copyFileSync(src, dst)
      copied++
    } catch {
      /* 同上 */
    }
  }

  if (!quiet) {
    console.log(
      `[plan-tree-viewer] 图标资产：卡面 ${available.length}/${defIds.size} 个 defId 命中 · 矢量 ${svgs.length} 个`
        + `（新搬 ${copied} 个文件${bytes ? ` · ${(bytes / 1024).toFixed(0)}KB` : ""}）`,
    )
  }
  return { cards: available, svg: svgs }
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
/** 同步睡眠（本脚本全程同步，退避重试只能这样等） */
const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * 原子写 JSON：先写同目录临时文件，再 rename 覆盖。
 *
 * 索引是**边写边被读**的：serve 不再阻塞请求（见 serve.mjs 的保鲜调度），
 * 页面随时可能在重建进行到一半时来取 manifest.json。直接 writeFileSync 一个
 * 3MB 的文件，读侧可能读到写了一半的内容（JSON 直接解析失败）。rename 在同卷
 * 上是原子的，读侧只会看到「旧的完整版」或「新的完整版」。
 *
 * Windows 上目标文件正被别的进程打开时 rename 会 EPERM/EBUSY，而读侧恰好是
 * 短暂开着的 —— 所以退避重试；仍失败就退回直接写，不让重建整体失败。
 */
function writeJsonAtomic(file, text) {
  const tmp = `${file}.tmp`
  writeFileSync(tmp, text)
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      renameSync(tmp, file)
      return
    } catch (err) {
      if (attempt === 7) {
        console.warn(`[plan-tree-viewer] 原子替换 ${file} 失败（${err.code ?? err.message}），退回直接写`)
        writeFileSync(file, text)
        try { rmSync(tmp, { force: true }) } catch { /* 清理失败无关紧要 */ }
        return
      }
      sleepSync(25 * (attempt + 1))
    }
  }
}

export function main() {
  if (!existsSync(OUTPUT_DIR)) {
    console.error(`[plan-tree-viewer] output dir not found: ${OUTPUT_DIR}`)
    process.exit(1)
  }
  // 发现面只走一次（内容探针有实打实的 I/O 成本）：`audit` 既是建树清单，
  // 也是「发现面自述」——进 manifest，供 serve 的保鲜判定与 smoke 的不变量断言使用。
  const audit = discoveryAudit()
  const discovered = audit.indexed.filter((d) => !ARGS.only || ARGS.only.has(d.name))

  if (discovered.length === 0) {
    console.error(`[plan-tree-viewer] no dataset with decision trees under ${OUTPUT_DIR}`)
    process.exit(1)
  }

  // 内容探针的命中必须与 datasets.config.json 的正面台账逐字一致，否则重建日志里
  // 打一行**显式提示**——「静默看不见」这类问题就到此为止。
  if (audit.unexpected.length) {
    console.warn(
      `[plan-tree-viewer] ⚠ 内容探针发现 ${audit.unexpected.length} 个台账外目录（新形态产物）：`
        + `${audit.unexpected.join(", ")}\n`
        + "  请裁定：入索引 ⇒ 加进 datasets.config.json 的 expectContentProbe；不索引 ⇒ 加进 exclude（必须写 why）。",
    )
  }
  if (audit.missing.length) {
    console.warn(`[plan-tree-viewer] ⚠ 台账里的内容探针目录未命中（已删/改名/退化成 run 归档）：${audit.missing.join(", ")}`)
  }
  if (audit.unreasoned.length) {
    console.warn(`[plan-tree-viewer] ⚠ exclude 条目缺 why（裁定必须写理由）：${audit.unreasoned.join(", ")}`)
  }

  {
    const by = (s) => audit.indexed.filter((d) => d.source === s).length
    console.log(
      `[plan-tree-viewer] 发现数据集 ${audit.indexed.length} 个`
        + `（命名布局 ${by("named")} · 嵌套实验根 ${by("nested")} · 内容探针 ${by("content")} · 根锚 run 目录 ${by("roots")}）`
        + ` · 人工排除 ${audit.excluded.length} · 无形目录 ${audit.unindexed.length}`,
    )
  }

  const datasets = []
  const defIds = new Set()
  const evidenceByPlanId = new Map()
  /** L1 批次：run 级读数（按 planId）——所有布局都收，但**只落 batch-readings.json**，
   *  绝不写 `t.evidenceSummary`（那会让 battles 布局的老树凭空长出 ①b 面板） */
  const runReadingByPlanId = new Map()
  for (const { name, layout, plansRoot, source } of discovered) {
    const t0 = Date.now()
    const ds = scanDataset(name, layout, plansRoot)
    if (!ds) continue
    datasets.push(ds)
    // 发现来源落进数据集条目（UI 与审计都能看出这棵树是怎么进来的）
    ds.discovery = { source, plansRoot: plansRoot ?? "plans", contentProbe: source === "content" }
    // 代际链被模型轴切开的组（r0 起草者 ≠ 本代产出者）——**报出来**，不许静默。
    // 判据只对 plans 布局成立（扫描器里算好），见 modelSplitKeys 的边界说明。
    if ((ds.modelSplits ?? []).length) {
      console.warn(
        `[plan-tree-viewer] ⚠ ${name}: ${ds.modelSplits.length} 组代际链被模型轴切开（r0 起草者 ≠ 本代产出者）⇒ 这些组的 ⓪ 变更面板会缺席：\n  `
          + ds.modelSplits.slice(0, 5).join("\n  "),
      )
    }

    // 测量读数（protocol v3 家族）：报告与树是两份 JSON，唯一机械联系是 planId
    const withReadings = attachReadings(ds)

    // 实战证据 + 图标用到的 defId：都要把 plan 正文再读一遍（扫描器只留摘要）。
    // 树只有几百棵、每棵几十 KB，这一步是整个索引里最便宜的部分。
    // **battles 布局**：树本身就是 run 目录里的 plan.side*.json，故它的 evidence 只用来
    // 供 L1 批次的 run 级读数（batch-readings.json），不进 evidence.json / evidenceSummary。
    const evidenceMeta = {}
    const evidence = collectBattleEvidence(join(OUTPUT_DIR, name), {
      maxRuns: EVIDENCE_MAX_RUNS,
      maxTraceRuns: EVIDENCE_MAX_TRACE_RUNS,
      meta: evidenceMeta,
    })
    if (evidenceMeta.total > evidenceMeta.scanned) {
      ds.evidenceSampling = evidenceMeta
      console.warn(
        `[plan-tree-viewer] ⚠ ${name}: 证据扫描按预算取样 ${evidenceMeta.scanned}/${evidenceMeta.total} 个 run`
          + `（stride ${evidenceMeta.stride} · trace 摘要 ${evidenceMeta.traceRuns} 个 run）；`
          + "games/胜负仍来自全部已扫描 run 的 summary，逐局 trace 读数是抽样",
      )
    }
    let withEvidence = 0
    let withRunReading = 0
    for (const t of ds.trees) {
      const plan = tryReadJson(join(OUTPUT_DIR, t.relPath))
      if (plan) {
        collectDefIds(plan, defIds)
        // B7-a 环境随机段：有 `plan.chance` 才挂摘要（老计划逐字节不变）
        const chance = chanceSummaryOf(plan)
        if (chance) t.chanceSummary = chance
      }
      const deck = t.ownDeckCode ? decodeDeck(t.ownDeckCode) : null
      if (deck) for (const id of [...deck.characters, ...deck.cards]) defIds.add(id)
      const e = evidence?.get(t.summary?.planId)
      if (!e) continue
      if (layout !== "battles") {
        t.evidenceSummary = evidenceSummaryOf(e)
        evidenceByPlanId.set(e.planId, e)
        withEvidence++
      }
      if (e.runReadings?.length) {
        runReadingByPlanId.set(e.planId, e.runReadings)
        withRunReading++
      }
    }

    console.log(
      `[plan-tree-viewer] ${name} [${ds.layout}]: ${ds.models.length} 模型 · ${ds.trees.length} 棵树 · 代际 ${ds.generations.join("/")}`
        + (withEvidence ? ` · 有实战证据 ${withEvidence} 棵` : "")
        + (withRunReading ? ` · 有 L1 对局读数 ${withRunReading} 棵` : "")
        + (withReadings ? ` · 有测量读数 ${withReadings} 棵（${(ds.readingReports ?? []).length} 份报告）` : "")
        + ` · ${Date.now() - t0}ms`,
    )
  }

  // 证据逐规则命中表（体积大）单独落 evidence.json，manifest 只放轻量摘要。
  // 只收录**索引里真的有这棵树**的 planId（battle run 里可能跑的是别的数据集的树）。
  const evidenceDoc = { version: 1, generatedAt: new Date().toISOString(), byPlanId: {} }
  for (const [planId, e] of evidenceByPlanId) evidenceDoc.byPlanId[planId] = e

  // L1 批次的反思/裁决产物（replay-report / reflection / strength-gate）：按 basePlanId 挂回
  const reflectionByPlanId = collectReflectionArtifacts()
  const indexedPlanIds = new Set(datasets.flatMap((d) => d.trees.map((t) => t.summary?.planId)).filter(Boolean))
  const batchReadingsDoc = { version: 1, generatedAt: new Date().toISOString(), byPlanId: {} }
  let batchTrees = 0
  let reflectionTrees = 0
  for (const planId of indexedPlanIds) {
    const runReading = runReadingByPlanId.get(planId) ?? null
    const reflection = reflectionByPlanId.get(planId) ?? null
    if (!runReading && !reflection) continue
    batchReadingsDoc.byPlanId[planId] = {}
    if (runReading) batchReadingsDoc.byPlanId[planId].runReading = runReading
    if (reflection) {
      batchReadingsDoc.byPlanId[planId].reflection = reflection
      reflectionTrees++
    }
    batchTrees++
  }
  // 反思产物的**轻量摘要**进 manifest（树头徽章用；明细走 batch-readings.json 按需取）
  if (reflectionTrees) {
    for (const d of datasets) {
      for (const t of d.trees) {
        const rec = batchReadingsDoc.byPlanId[t.summary?.planId]?.reflection
        if (!rec) continue
        const claims = { hit: 0, miss: 0, deferred: 0, noTarget: 0 }
        for (const rep of rec.reports ?? []) {
          for (const c of rep.resultClaims?.claims ?? []) {
            if (c.status === "hit") claims.hit++
            else if (c.status === "miss") claims.miss++
            else if (c.status === "no-target") claims.noTarget++
            else if (c.status === "deferred") claims.deferred++
          }
        }
        const verdicts = (rec.gates ?? []).map((g) => g.verdict).filter(Boolean)
        const burn = new Set()
        for (const g of rec.gates ?? []) for (const id of g.revisedSampling?.discardBurnRisk ?? []) burn.add(id)
        for (const rep of rec.reports ?? []) for (const id of rep.revised?.sampling?.discardBurnRisk ?? []) burn.add(id)
        t.reflectionSummary = {
          reports: (rec.reports ?? []).length,
          verdictDocs: (rec.verdicts ?? []).length,
          gates: (rec.gates ?? []).length,
          verdicts: [...new Set(verdicts)],
          claims: { hit: claims.hit, miss: claims.miss, deferred: claims.deferred, noTarget: claims.noTarget },
          burnRisk: burn.size,
          hasResultClaims: (rec.reports ?? []).some((r) => r.resultClaims != null),
        }
      }
    }
  }

  const names = buildNames()
  const manifest = {
    version: "PlanTreeManifestV1",
    generatedAt: new Date().toISOString(),
    sourceRoot: relative(REPO_ROOT, OUTPUT_DIR).split(sep).join("/"),
    base: "../",
    datasets,
    /**
     * 发现面自述（2026-10-13 起）。**不是装饰**：
     *   - `contentProbe` / `expectContentProbe` / `unexpected` / `missing` 是「新形态产物
     *     落地了没被裁定」的机械证据，smoke 直接断言（见 README §6）；
     *   - `excluded` / `unindexed` 把「为什么这个目录不在侧栏里」写成了数据，
     *     取代过去只写在 README §4.4 散文里、随语料漂移的口头裁定。
     */
    discovery: {
      version: "PlanTreeDiscoveryV1",
      config: relative(REPO_ROOT, DATASETS_CONFIG_FILE).split(sep).join("/"),
      indexed: audit.indexed.map((d) => ({ name: d.name, layout: d.layout, plansRoot: d.plansRoot, source: d.source })),
      contentProbe: audit.contentProbe,
      expectContentProbe: audit.expected,
      unexpected: audit.unexpected,
      missing: audit.missing,
      excluded: audit.excluded,
      unindexed: audit.unindexed,
      unreasoned: audit.unreasoned,
    },
  }

  mkdirSync(VIEWER_DIR, { recursive: true })
  // 先落一版不含统计的索引（桥接崩了也还有可用的侧栏/总览），再补统计重写一次。
  writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))

  if (ARGS.stats) {
    const res = exportPatternStats()
    if (res.ok) {
      mergeStatsIntoManifest(manifest, res.doc)
      const trees = manifest.stats.trees
      const failed = manifest.stats.failed
      console.log(
        `[plan-tree-viewer] 冗余统计 ${trees}/${manifest.stats.total} 棵树（重算 ${manifest.stats.computed} / 复用 ${manifest.stats.reused}`
          + `${failed ? ` / 失败 ${failed}` : ""}）· ${res.ms}ms → ${relative(REPO_ROOT, STATS_FILE)}`,
      )
      if (failed > 0) console.warn(`[plan-tree-viewer] 有 ${failed} 棵树的统计缺失（页面按「统计不可用」展示，下次重建会重试）`)
    } else {
      mergeStatsIntoManifest(manifest, null, { error: res.error })
      console.warn(`[plan-tree-viewer] ⚠ 冗余统计不可用：${res.error}`)
    }
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
  } else {
    mergeStatsIntoManifest(manifest, null, { error: "--no-stats" })
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
    console.log("[plan-tree-viewer] --no-stats：跳过冗余统计（manifest.stats.ok=false）")
  }

  // 脚本台账（option sequences P1/P2）：桥接要读盘上的 manifest（拿 tree.key / relPath /
  // counts.scriptSteps），故先把当前 manifest 落盘再调它，最后带台账再落一次。
  if (ARGS.ledger) {
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
    const res = exportScriptLedger()
    if (res.ok) {
      mergeLedgerIntoManifest(manifest, res.doc)
      const l = manifest.scriptLedger
      console.log(
        `[plan-tree-viewer] 脚本台账 ${l.trees} 棵树（重算 ${l.computed} / 复用 ${l.reused}`
          + `${l.skipped ? ` / 跳过无脚本面 ${l.skipped}` : ""}${l.failed ? ` / 失败 ${l.failed}` : ""}`
          + `${l.traces ? ` · 读 trace ${l.traces} 份` : ""}）· ${res.ms}ms → ${relative(REPO_ROOT, LEDGER_FILE)}`,
      )
      if (l.failed > 0) console.warn(`[plan-tree-viewer] 有 ${l.failed} 棵树的台账缺失（页面按「台账不可用」展示，下次重建会重试）`)
    } else {
      mergeLedgerIntoManifest(manifest, null, { error: res.error })
      console.warn(`[plan-tree-viewer] ⚠ 脚本台账不可用：${res.error}`)
    }
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
  } else {
    mergeLedgerIntoManifest(manifest, null, { error: "--no-ledger" })
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
    console.log("[plan-tree-viewer] --no-ledger：跳过脚本台账（manifest.scriptLedger.ok=false）")
  }

  writeFileSync(join(VIEWER_DIR, "names.json"), JSON.stringify({ version: 1, names }))
  writeFileSync(join(VIEWER_DIR, "evidence.json"), JSON.stringify(evidenceDoc))
  // L1 批次的对局读数 + 反思产物（轻量；页面按需拉一次，缺文件静默降级）
  writeFileSync(join(VIEWER_DIR, "batch-readings.json"), JSON.stringify(batchReadingsDoc))
  if (existsSync(SHARE_ID_PATH)) copyFileSync(SHARE_ID_PATH, join(VIEWER_DIR, "share-id.json"))

  // 图标资产：清单进 manifest（viewer 据此避免 404），文件进 _viewer/assets/
  if (ARGS.assets) {
    manifest.assets = syncAssets(defIds)
    writeJsonAtomic(MANIFEST_FILE, JSON.stringify(manifest))
  }
  console.log(
    `[plan-tree-viewer] 实战证据 ${Object.keys(evidenceDoc.byPlanId).length} 棵树 → ${relative(REPO_ROOT, join(VIEWER_DIR, "evidence.json"))}`,
  )
  console.log(
    `[plan-tree-viewer] L1 对局读数 + 反思产物 ${batchTrees} 棵树`
      + `（run 级读数 ${runReadingByPlanId.size} · 反思产物 ${reflectionTrees}）`
      + ` → ${relative(REPO_ROOT, join(VIEWER_DIR, "batch-readings.json"))}`,
  )

  for (const asset of ["index.html", "viewer.css", "viewer.js"]) {
    const src = join(HERE, asset)
    if (existsSync(src)) copyFileSync(src, join(VIEWER_DIR, asset))
    else console.warn(`[plan-tree-viewer] missing viewer asset: ${asset}`)
  }

  console.log(`[plan-tree-viewer] 名称表 ${Object.keys(names).length} 条 → ${relative(REPO_ROOT, join(VIEWER_DIR, "names.json"))}`)
  console.log(`[plan-tree-viewer] 产物目录 ${relative(REPO_ROOT, VIEWER_DIR)}`)
  console.log(`[plan-tree-viewer] 启动：node scripts/plan-tree-viewer/serve.mjs`)
}

// 直接执行才跑 main()；被 smoke.mjs / serve.mjs import 时只取纯函数（不产生副作用）
if (IS_MAIN) main()
