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
 * check-layout.mjs — 无头浏览器布局自检（几何量测，不依赖人眼）。
 *
 * 做法：由 output/_viewer/index.html 派生一个临时探针页（同源、同标记），
 * 在页面里渲染完成后量测：横向溢出、元素越界、侧栏/主区并排关系、规则卡
 * 最小可读高度、表格是否被压扁……把结果写成 JSON 塞进 DOM，再 `--dump-dom`
 * 读回来，最后删掉探针页。这样在没有可视化能力的模型上也能回归排版。
 *
 * 用法：node scripts/plan-tree-viewer/check-layout.mjs [--port 4175] [--chrome <path>]
 */

import { readFileSync, writeFileSync, unlinkSync, existsSync, readdirSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { get } from "node:http"

const HERE = dirname(fileURLToPath(import.meta.url))
const AGENT_PKG = resolve(HERE, "..", "..")
const VIEWER_DIR = join(AGENT_PKG, "output", "_viewer")
const args = process.argv.slice(2)
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : d
}
const PORT = Number(opt("port", "4175"))
const CHROME =
  opt("chrome", "") ||
  [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].find((p) => existsSync(p))
if (!CHROME) {
  console.error("[check-layout] 未找到 Chrome，可用 --chrome <path> 指定")
  process.exit(1)
}

// 探针页名**按端口 + 进程隔离**：它落在被公开服务的 `_viewer/` 根目录，固定文件名会让
// 两个并发跑（各自 `--port`）互相覆盖/删除对方的探针页，表现为成片且不固定的
// 「未找到 METRICS（可能 JS 异常）」假失败（2026-10-01 实测：4191 与 4175 两轮互踩）。
const PROBE = `__layout_probe.${PORT}.${process.pid}.html`
const PROBE_PATH = join(VIEWER_DIR, PROBE)

// 启动时顺手清掉**崩溃残留**的旧探针（同一目录被公开服务，不留垃圾）：只删
// `__layout_probe.*.html` 里 mtime 超过 60 分钟的（并发实例的探针不会这么老）。
try {
  const cutoff = Date.now() - 60 * 60 * 1000
  for (const f of readdirSync(VIEWER_DIR)) {
    if (!/^__layout_probe\..*\.html$/.test(f) || f === PROBE) continue
    const p = join(VIEWER_DIR, f)
    if (statSync(p).mtimeMs < cutoff) {
      unlinkSync(p)
      console.log(`[check-layout] 清理崩溃残留的旧探针：${f}`)
    }
  }
} catch {
  /* 尽力而为，不阻断量测 */
}

const MEASURE = `
<script type="module">
const waitFor = async (sel, ms = 8000) => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const n = document.querySelectorAll(sel).length
    if (n > 0) return n
    await new Promise((r) => setTimeout(r, 60))
  }
  return 0
}
await waitFor(".rule-card, .v3-dashboard, .flow-view, table.ov")
await new Promise((r) => setTimeout(r, 250))

const vw = window.innerWidth
const overflowers = []
// 有意可横向滚动的区域（表格外层 .ov-wrap、意图图 .mesh-graph）：内容的坐标天然超出视口，
// 但它们被容器裁住/可滚动，不算页面越界。注意不能改成「任意祖先 overflow≠visible 就跳过」——
// .tree 就是 overflow:hidden，那样整块树体的越界都会被放过，检查会变成空跑。
const SCROLL_REGIONS = ".ov-wrap, .mesh-graph, .flow-canvas-wrap"
for (const n of document.querySelectorAll("body *")) {
  const r = n.getBoundingClientRect()
  if (r.width === 0 && r.height === 0) continue
  if (r.right > vw + 1 || r.left < -1) {
    if (n.closest(SCROLL_REGIONS)) continue
    // 允许自身可滚动的容器
    const cs = getComputedStyle(n)
    const scrollable = cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "hidden"
    if (!scrollable) {
      overflowers.push({ sel: n.tagName.toLowerCase() + "." + (n.className || "").toString().split(" ")[0], left: Math.round(r.left), right: Math.round(r.right) })
    }
  }
}
const box = (sel) => {
  const n = document.querySelector(sel)
  if (!n) return null
  const r = n.getBoundingClientRect()
  return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
}
const allCards = [...document.querySelectorAll(".rule-card")]
// 折叠区块内的卡片高度为 0，不参与可读性统计
const cards = allCards.filter((c) => c.getBoundingClientRect().height > 0)
const heights = cards.map((c) => Math.round(c.getBoundingClientRect().height)).sort((a, b) => a - b)
const clipped = cards.filter((c) => c.scrollHeight > c.clientHeight + 2).length
const chipsClipped = [...document.querySelectorAll(".chip")].filter((c) => c.scrollWidth > c.clientWidth + 2).length
const acts = [...document.querySelectorAll(".act")]
const metrics = {
  viewport: { w: vw, h: window.innerHeight },
  docScrollWidth: document.documentElement.scrollWidth,
  horizontalOverflow: document.documentElement.scrollWidth > vw + 1,
  overflowers: overflowers.slice(0, 12),
  sidebar: box(".sidebar"),
  main: box(".main"),
  topbar: box(".topbar"),
  tree: box(".tree"),
  ruleCardCount: cards.length,
  ruleCardTotal: allCards.length,
  collapsedRuleCards: allCards.length - cards.length,
  tableCount: document.querySelectorAll("table.ov").length,
  tableRows: document.querySelectorAll("table.ov tbody tr").length,
  matrixCells: document.querySelectorAll("table.ov td.num").length,
  ruleCardMinHeight: heights[0] ?? null,
  ruleCardMedianHeight: heights[Math.floor(heights.length / 2)] ?? null,
  ruleCardsClipped: clipped,
  chipsClipped,
  actCount: acts.length,
  // 冗余面板的六指标（实战证据面板也用 .metric，故按区块限定，别把两处混起来数）
  metricCount: document.querySelectorAll('[data-section="redundancy"] .metric').length,
  evidenceMetricCount: document.querySelectorAll(".metric.ev-metric").length,
  deltaItemCount: document.querySelectorAll(".delta-item").length,
  cloneBadgeCount: document.querySelectorAll(".clone-badge").length,
  cloneDetails: document.querySelectorAll("details.stats-details").length,
  familyRows: document.querySelectorAll(".family").length,
  // 新管线读区块（①c 锚点断言 / ①d 测量读数 / ② 选牌子面板）
  anchorPanel: document.querySelectorAll('[data-section="anchor"]').length,
  anchorRows: document.querySelectorAll('[data-section="anchor"] .anchor-row').length,
  anchorDetailRows: document.querySelectorAll('[data-section="anchor"] .anchor-subrow').length,
  readingsPanel: document.querySelectorAll('[data-section="readings"]').length,
  readingRows: document.querySelectorAll('[data-section="readings"] .subblock').length,
  legacyScaleChips: [...document.querySelectorAll('[data-section="readings"] .rbadge')].filter((n) => (n.textContent || "").includes("legacy 半尺度")).length,
  selectCardBlock: document.querySelectorAll('[data-section="selectcard"]').length,
  selectCardRows: document.querySelectorAll('[data-section="selectcard"] .opening-row').length,
  // 代际变动标记（从 r1 起自动对比上一代 / 并排对比时对比左窗格）
  changePanel: Boolean(document.querySelector('[data-section="change"]')),
  changePanelTitle: (document.querySelector('[data-section="change"] .section-head')?.textContent ?? "").replace(/\s+/g, " ").trim(),
  datasetOptions: [...document.querySelectorAll("#ctl-dataset option")].map((o) => o.value),
  genOptions: [...document.querySelectorAll("#ctl-gen option")].map((o) => o.value),
  layerOptions: [...document.querySelectorAll("#ctl-layer option")].map((o) => o.textContent),
  unitOptions: [...document.querySelectorAll("#ctl-unit option")].map((o) => o.textContent),
  modelOptions: [...document.querySelectorAll("#ctl-model option")].map((o) => o.value),
  compareOptions: [...document.querySelectorAll("#ctl-compare option")].map((o) => o.value),
  compareLabels: [...document.querySelectorAll("#ctl-compare option")].map((o) => o.textContent),
  // 牌组身份（属于树，不属于单元）：树头徽章 + 卡组下拉文案
  deckBadges: [...document.querySelectorAll(".tree-head .badge")].map((b) => b.textContent).filter((t) => t.startsWith("牌组")),
  deckBadgeTitles: [...document.querySelectorAll(".tree-head .badge")]
    .filter((b) => b.textContent.startsWith("牌组"))
    .map((b) => b.title),
  // 决策树形态（V1 / V2）与意图网（GamePlanV2）
  formBadge: document.querySelector(".badge.form-badge")?.textContent ?? null,
  formBadgeCount: document.querySelectorAll(".badge.form-badge").length,
  meshSection: Boolean(document.querySelector('[data-section="mesh"]')),
  meshSectionTitle: (document.querySelector('[data-section="mesh"] .section-head')?.textContent ?? "").replace(/\s+/g, " ").trim(),
  meshNodes: document.querySelectorAll(".mesh-node").length,
  meshEdges: document.querySelectorAll(".mesh-edge").length,
  meshEdgeLabels: document.querySelectorAll(".mesh-edge-label").length,
  // 意图图的渲染尺寸：width:100% 会把窄高的 viewBox 铺成巨幅（实测 206×304 → 1374×2028）。
  // 注意 MEASURE 本身是模板字符串，这里不能出现反引号。
  meshGraph: (() => {
    const g = document.querySelector(".mesh-graph")
    if (!g) return null
    const svg = g.querySelector("svg")
    const r = g.getBoundingClientRect()
    const s = svg?.getBoundingClientRect()
    const vb = (svg?.getAttribute("viewBox") ?? "").split(/\\s+/).map(Number)
    return {
      w: Math.round(r.width),
      h: Math.round(r.height),
      svgW: s ? Math.round(s.width) : null,
      svgH: s ? Math.round(s.height) : null,
      naturalW: vb.length === 4 ? vb[2] : null,
      naturalH: vb.length === 4 ? vb[3] : null,
      scrolls: g.scrollWidth > g.clientWidth + 2,
      cols: Number(g.dataset.cols ?? 0),
      rows: Number(g.dataset.rows ?? 0),
    }
  })(),
  intentCards: document.querySelectorAll(".intent-card").length,
  intentRemovedCards: document.querySelectorAll(".intent-card.is-removed").length,
  entryRows: document.querySelectorAll(".entry-row").length,
  kindBadges: document.querySelectorAll(".kind-badge").length,
  edgeChips: document.querySelectorAll(".chip.edge-chip").length,
  meshDiagCounts: document.querySelectorAll(".mesh-diag .ccount").length,
  meshShadowedNodes: document.querySelectorAll(".mesh-node.is-shadowed").length,
  meshDanglingEdges: document.querySelectorAll(".mesh-edge.is-dangling, .chip.edge-chip.is-dangling").length,
  svgIcons: document.querySelectorAll("img.sicon").length,
  cardIcons: document.querySelectorAll("img.cicon").length,
  brokenIcons: [...document.querySelectorAll("img.sicon, img.cicon")].filter((i) => i.complete && i.naturalWidth === 0).length,
  hitBadges: document.querySelectorAll(".hit-badge").length,
  hitBadgeZero: document.querySelectorAll(".hit-badge.is-zero").length,
  evidencePanel: [...document.querySelectorAll(".section-head")].some((h) => h.textContent.includes("实战证据")),
  metricRowFirst: document.querySelector(".metric-row")?.textContent?.replace(/\s+/g, " ").trim().slice(0, 80) ?? null,
  openingKeepTossAll: document.querySelectorAll(".opening-row .keep, .opening-row .toss").length,
  panes: document.querySelectorAll(".tree").length,
  splitPanes: Boolean(document.querySelector(".panes.split")),
  changeCounts: document.querySelectorAll(".change-counts .ccount").length,
  changeCountsVisible: [...document.querySelectorAll(".change-counts .ccount")].filter((n) => n.getBoundingClientRect().height > 0).length,
  changeGroups: document.querySelectorAll(".change-group").length,
  condNewChips: document.querySelectorAll(".chip.cond-new").length,
  condGoneChips: document.querySelectorAll(".chip.cond-gone").length,
  unchangedCards: [...document.querySelectorAll(".rule-card")].filter((c) => c.dataset.changed === "0").length,
  changedCards: [...document.querySelectorAll(".rule-card")].filter((c) => c.dataset.changed === "1").length,
  hiddenCards: document.querySelectorAll(".rule-card.is-hidden").length,
  navChangeChips: document.querySelectorAll(".nav-change").length,
  anyofGroups: document.querySelectorAll(".chip.chip-anyof").length,
  anyofMembers: document.querySelectorAll(".chip.chip-anyof .chip").length,
  flagChips: document.querySelectorAll(".chip.flag-chip").length,
  openingChangeRows: [...document.querySelectorAll(".opening-row.change-row")].filter((n) => n.querySelector(".keep, .toss") || /出战/.test(n.textContent) || /保留/.test(n.textContent)).length,
  openingKeepToss: document.querySelectorAll(".opening-row.change-row .keep, .opening-row.change-row .toss").length,
  flagChainPanel: [...document.querySelectorAll(".section-head")].some((h) => h.textContent.includes("计划旗标链")),
  flagChainBlocks: document.querySelectorAll(".flag-chain").length,
  // 占位符泄漏检测：结构化标签里出现 unknown / undefined 一律算 bug。
  // 明确排除理由自由文本（.reason / .reason-old / .delta-item.rsn）——理由里出现
  // 英文单词 "unknown"（如 "against an unknown deck"）是数据层面的正常情况。
  unresolvedText: (() => {
    const sel = ".chip, .act, .metric, .ccount, .badge, .tree-title, .nav-label, .rule-idx, .meta .v, .rbadge, .delta-item:not(.rsn)"
    return [...document.querySelectorAll(sel)].filter(
      (n) => !n.closest(".reason") && !n.querySelector(".reason-old") && /(unknown|undefined)/i.test(n.textContent),
    )
  })().length,
  unresolvedSample: (() => {
    const sel = ".chip, .act, .metric, .ccount, .badge, .tree-title, .nav-label, .rule-idx, .meta .v, .rbadge, .delta-item:not(.rsn)"
    return [...document.querySelectorAll(sel)]
      .filter((n) => !n.closest(".reason") && !n.querySelector(".reason-old") && /(unknown|undefined)/i.test(n.textContent))
      .slice(0, 3)
      .map((n) => n.textContent.trim().slice(0, 40))
  })(),
  // 「把元素当文本塞进 textContent」这类拼装错误的哨兵：渲染出来会变成 "[object HTMLSpanElement]"
  objectLeak: (() => {
    const sel = ".chip, .act, .badge, .tree-title, .nav-label, .intent-line, .section-head, .entry-row, .rule-line, .flow-op-chip, .flow-zoom-group, .flow-fallback-pill, .flow-tile, .flow-intent-node, .flow-inspector"
    return [...document.querySelectorAll(sel)].filter((n) => n.textContent.includes("[object ")).length
  })(),
  objectLeakSample: (() => {
    const sel = ".chip, .act, .badge, .tree-title, .nav-label, .intent-line, .section-head, .entry-row, .rule-line, .flow-op-chip, .flow-zoom-group, .flow-fallback-pill, .flow-tile, .flow-intent-node, .flow-inspector"
    return [...document.querySelectorAll(sel)]
      .filter((n) => n.textContent.includes("[object "))
      .slice(0, 3)
      .map((n) => n.textContent.trim().slice(0, 60))
  })(),
  timelineSteps: document.querySelectorAll(".timeline-step").length,
  timelineCurrent: document.querySelectorAll(".timeline-step.is-current").length,
  timelineNotes: document.querySelectorAll(".timeline-note").length,
  navItems: document.querySelectorAll(".nav-item").length,
  v3Dashboard: document.querySelectorAll(".v3-dashboard").length,
  v3ArmCards: document.querySelectorAll(".v3-arm-card").length,
  v3TrajSvg: document.querySelectorAll(".v3-traj-svg").length,
  v3EvolutionSec: document.querySelectorAll('[data-section="v3-evolution"]').length,
  v3TocBtns: document.querySelectorAll(".section-toc .toc-btn").length,
  v4LocalSearchSec: document.querySelectorAll('[data-section="localsearch"]').length,
  v4HandPolicySec: document.querySelectorAll('[data-section="handpolicy"]').length,
  v4DefeatSec: document.querySelectorAll('[data-section="defeat-choose-active"]').length,
  v4BucketChips: document.querySelectorAll(".v4-bucket-chip").length,
  v4PhaseBadges: document.querySelectorAll(".phase-badge").length,
  flowView: document.querySelectorAll(".flow-view").length,
  flowTiles: document.querySelectorAll(".flow-tile").length,
  flowIntents: document.querySelectorAll(".flow-intent-node").length,
  flowCondPills: document.querySelectorAll(".flow-cond-pill").length,
  flowWires: document.querySelectorAll(".flow-wire").length,
  flowInspector: document.querySelectorAll(".flow-inspector:not([hidden])").length,
  flowDiffStrip: document.querySelectorAll(".flow-diff-strip").length,
  flowSplit: document.querySelectorAll(".flow-split").length,
  // L1 批次（2026-10-09/10）：④c 顶层决策面段 / ①e 对局读数 / ①f 反思产物 / ⓠ 顶层段差异
  planSectionsPanel: document.querySelectorAll('[data-section="plansections"]').length,
  valueRows: document.querySelectorAll('[data-section="plansections"] .plan-values .sw-line').length,
  budgetRows: document.querySelectorAll('[data-section="plansections"] .plan-budget .sw-line').length,
  scoreWeightRows: document.querySelectorAll('[data-section="plansections"] .plan-scoreweights .sw-line').length,
  runReadingsPanel: document.querySelectorAll('[data-section="runreadings"]').length,
  runReadingRuns: document.querySelectorAll('[data-section="runreadings"] .reading-run').length,
  runReadingCells: document.querySelectorAll('[data-section="runreadings"] .reading-cell').length,
  traceSamples: document.querySelectorAll('[data-section="runreadings"] .trace-sample').length,
  seatPairChips: [...document.querySelectorAll('[data-section="runreadings"] .chip')].filter((n) => (n.textContent || "").includes("seatPairs")).length,
  perSeatChips: [...document.querySelectorAll('[data-section="runreadings"] .chip')].filter((n) => /^side\\d/.test(n.textContent || "")).length,
  reflectionPanel: document.querySelectorAll('[data-section="reflection"]').length,
  /** ①f 的实质内容行数（replay-report 子块 / 逐 op 归因行 / claim 行）——用来断言「渲染了就真有东西」 */
  reflectionRows: document.querySelectorAll('[data-section="reflection"] .subblock, [data-section="reflection"] .reading-row, [data-section="reflection"] .claim-row').length,
  claimBadges: document.querySelectorAll(".claim-badge").length,
  claimHits: document.querySelectorAll(".claim-badge.hit").length,
  gateLines: document.querySelectorAll('[data-section="reflection"] .gate-line').length,
  gateRoundsChips: [...document.querySelectorAll('[data-section="reflection"] .chip')].filter((n) => (n.textContent || "").includes("回合数")).length,
  sectionDeltas: document.querySelectorAll(".section-delta").length,
  sectionDeltaRows: document.querySelectorAll(".section-delta .sw-line").length,
  planSectionJump: document.querySelectorAll('.change-tools .fchip').length,
  burnRiskBadges: [...document.querySelectorAll(".tree-head .badge")].map((b) => b.textContent).filter((t) => t.includes("烧牌风险")),
  strengthGateBadges: [...document.querySelectorAll(".tree-head .badge")].map((b) => b.textContent).filter((t) => t.includes("强度闸")),
  budgetStaticBadges: [...document.querySelectorAll(".tree-head .badge, .tree-head .kv")].map((b) => b.textContent).filter((t) => t.includes("骰配额") || t.includes("价值表") || t.includes("加权 tie-break")),
  /** 「起草 X」徽章（只在本代产出模型 ≠ r0 起草者时出现，见 README §2.4） */
  authorBadges: [...document.querySelectorAll(".tree-head .badge.author-badge")].map((b) => b.textContent),
  sidebarScrolls: (() => { const n = document.querySelector(".sidebar"); return n ? n.scrollHeight > n.clientHeight + 2 : null })(),
  tableScrolls: (() => { const n = document.querySelector(".ov-wrap"); return n ? n.scrollWidth > n.clientWidth + 2 : null })(),
  themeBg: getComputedStyle(document.body).backgroundColor,
  themeFg: getComputedStyle(document.body).color,
  // ③a 脚本台账（骨架 v3）：契约 §5 的 DOM 钩子 #script-ledger / .script-ledger
  scriptLedger: (() => {
    const sec = document.querySelector("#script-ledger")
    if (!sec) return null
    const heads = [...sec.querySelectorAll("thead th")]
    const headHeights = heads.map((h) => Math.round(h.getBoundingClientRect().height))
    const wrap = sec.querySelector(".script-table-wrap")
    const texty = [...sec.querySelectorAll(".chip, .metric, th, td, .script-legend-row, code")]
    const clippedNodes = texty.filter((n) => n.getBoundingClientRect().width > 0 && n.scrollWidth > n.clientWidth + 2)
    return {
      present: true,
      hasClass: sec.classList.contains("script-ledger"),
      dataSection: sec.dataset.section || null,
      height: Math.round(sec.getBoundingClientRect().height),
      tables: sec.querySelectorAll("table").length,
      stepTables: sec.querySelectorAll("table.script-step-table").length,
      headCells: heads.length,
      headMinHeight: headHeights.length ? Math.min.apply(null, headHeights) : null,
      headSquashed: headHeights.filter((h) => h < 14).length,
      headClipped: heads.filter((h) => h.scrollWidth > h.clientWidth + 2).length,
      intentRows: sec.querySelectorAll("table.script-table tbody tr").length,
      stepRows: sec.querySelectorAll("table.script-step-table tbody tr").length,
      legendRows: sec.querySelectorAll(".script-legend-row").length,
      legendFormula: [...sec.querySelectorAll(".script-legend-formula")].map((n) => n.textContent || "").join(" | "),
      vocabChips: sec.querySelectorAll(".script-vocab .chip").length,
      metrics: sec.querySelectorAll(".metric.script-metric").length,
      warnChips: sec.querySelectorAll(".script-warn-chip").length,
      degradedNote: sec.querySelectorAll(".script-note").length,
      // 逐步命中表的「事件」列（§2 的 camelCase 桶渲染成中文读数；零桶 ⇒ "—"）
      stepEventCells: [...sec.querySelectorAll("table.script-step-table tbody tr")].map((tr) => {
        const tds = tr.querySelectorAll("td")
        return {
          intent: (tds[0]?.textContent || "").trim(),
          step: (tds[1]?.textContent || "").trim(),
          id: (tds[2]?.textContent || "").trim(),
          events: (tr.querySelector("td.script-step-events")?.textContent || "").trim(),
        }
      }),
      wrapScrolls: wrap ? wrap.scrollWidth > wrap.clientWidth + 2 : null,
      clipped: clippedNodes.length,
      clippedSample: clippedNodes.slice(0, 3).map((n) => (n.textContent || "").trim().slice(0, 30)),
    }
  })(),
  // 意图卡里的脚本步序列（契约 §5：步序 · id · checkpoint chips · then · 两个策略）
  scriptSteps: (() => {
    const steps = [...document.querySelectorAll(".intent-card .script-step")]
    const chips = [...document.querySelectorAll(".intent-card .script-step .chip, .intent-card .script-step .act")]
    return {
      cards: document.querySelectorAll(".intent-card").length,
      steps: steps.length,
      lines: document.querySelectorAll(".intent-card .script-step-line").length,
      idx: document.querySelectorAll(".intent-card .script-step-idx").length,
      ids: document.querySelectorAll(".intent-card .script-step-id").length,
      minStepHeight: steps.length ? Math.min.apply(null, steps.map((s) => Math.round(s.getBoundingClientRect().height))) : null,
      clippedSteps: steps.filter((s) => s.scrollHeight > s.clientHeight + 2).length,
      diceChips: document.querySelectorAll(".intent-card .script-step .script-dice-gate").length,
      policyChips: document.querySelectorAll(".intent-card .script-step .script-policy").length,
      clippedChips: chips.filter((c) => c.scrollWidth > c.clientWidth + 2).length,
    }
  })(),
}
const pre = document.createElement("pre")
pre.id = "__metrics"
pre.textContent = "METRICS:" + JSON.stringify(metrics)
document.body.append(pre)
</script>
`

function run(cmd, cmdArgs) {
  return new Promise((res) => {
    const p = spawn(cmd, cmdArgs, { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    p.stdout.on("data", (d) => (out += d))
    p.stderr.on("data", (d) => (err += d))
    p.on("close", (code) => res({ code, out, err }))
  })
}

function fetchText(url) {
  return new Promise((res, rej) => {
    const req = get(url, (r) => {
      let b = ""
      r.setEncoding("utf8")
      r.on("data", (d) => (b += d))
      r.on("end", () => res(b))
    })
    req.on("error", rej)
    req.setTimeout(3000, () => req.destroy(new Error("timeout")))
  })
}

/**
 * 等索引保鲜落定再量测。
 *
 * serve.mjs 启动即 `ensureFreshIndex({force:true})`：查看器源码 / 判据源文件比索引新时
 * 会在**后台**重建（全量一次实测 ~3.5 分钟），期间请求照常发旧索引 —— 边测边重建会让
 * 量测在「旧索引 / 新索引 / 半写盘」之间漂移。这里轮询纯内存的
 * `/_viewer/index-status.json`（`checking` / `rebuilding`）等它落定；索引本来就新时
 * 只花一次判定的时间（秒级）。
 */
async function waitForIndexSettled(base, { timeoutMs = 15 * 60 * 1000 } = {}) {
  const t0 = Date.now()
  let last = null
  let announced = false
  let nextLog = t0 + 15000
  while (Date.now() - t0 < timeoutMs) {
    let st = null
    try {
      st = JSON.parse(await fetchText(`${base}/_viewer/index-status.json`))
    } catch {
      /* 服务器还没起来：重试 */
    }
    if (st) {
      last = st
      if ((st.checking || st.rebuilding) && !announced) {
        announced = true
        console.log(`    · 索引保鲜中${st.reason ? `（${st.reason}）` : "（判定中）"}…等它落定再量测（重建一次约几分钟）`)
      }
      if (!st.checking && !st.rebuilding) return { ...st, waitedMs: Date.now() - t0 }
      if (Date.now() > nextLog) {
        nextLog = Date.now() + 15000
        console.log(`    · 仍在${st.rebuilding ? "重建" : "判定"}索引…已等 ${((Date.now() - t0) / 1000).toFixed(0)}s`)
      }
    }
    await new Promise((r) => setTimeout(r, 1200))
  }
  return { ...(last ?? {}), timedOut: true, waitedMs: Date.now() - t0 }
}

const server = spawn(process.execPath, [join(HERE, "serve.mjs"), "--port", String(PORT), "--no-open"], { stdio: "ignore" })
await new Promise((r) => setTimeout(r, 900))

let failures = 0
const check = (name, cond, detail = "") => {
  console.log(`  ${cond ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`)
  if (!cond) failures++
}

// 先等索引保鲜落定，否则量测会在「旧索引 / 重建中」之间漂移
const settled = await waitForIndexSettled(`http://127.0.0.1:${PORT}`)
if (settled.timedOut) {
  check("索引保鲜落定（等待重建完成）", false, `等待超时（${(settled.waitedMs / 1000).toFixed(0)}s）⇒ 量测可能不稳定`)
} else if (settled.finishedAt) {
  check("索引保鲜重建成功", settled.ok !== false, `reason=${settled.reason ?? "-"} ok=${settled.ok} 等待 ${(settled.waitedMs / 1000).toFixed(1)}s`)
}

try {
  const html = readFileSync(join(VIEWER_DIR, "index.html"), "utf-8")
  writeFileSync(PROBE_PATH, html.replace("</body>", `${MEASURE}</body>`))

  // 跨单元对比的 cmp 值要从 manifest 里取真实 treeKey（含 `|`，必须转义）
  const manifest = JSON.parse(readFileSync(join(VIEWER_DIR, "manifest.json"), "utf-8"))
  const keyOf = (dsId, pick) => {
    const ds = (manifest.datasets ?? []).find((d) => d.id === dsId)
    const t = (ds?.trees ?? []).find(pick)
    return t ? t.key : null
  }
  const manifestDsIds = new Set((manifest.datasets ?? []).map((d) => d.id))
  const armOffKey = keyOf("seq-fields-ab-20260915", (t) => t.unit === "off" && t.label === "d0-mirror")
  const v1Key = keyOf("mesh-v2-p4-tournament-20260915", (t) => t.unit === "d0s1-v1" && t.gen === "r2")
  const v3ToolKey = keyOf("v3-formal-multigen-crn32-20261206-153626", (t) => t.unit === "v3-tool" && t.layer === "general" && t.gen === "r3")
  if ((manifestDsIds.has("seq-fields-ab-20260915") && !armOffKey) || (manifestDsIds.has("mesh-v2-p4-tournament-20260915") && !v1Key)) {
    check("manifest 里找得到并排对比用的基准树", false, `armOff=${armOffKey} v1=${v1Key}`)
  }

  /**
   * 脚本台账场景用的树：优先 `option-seq-stacked2-20260930/plans/d0.json`（骨架 v3 的真实
   * 产物，REPORT §3 的锚点树），否则退到任一「plan 原文声明了 intents[].script」的
   * option-seq 树。判据是 plan 原文，不是目录名——目录里没有脚本的树渲染不出章节。
   */
  function pickScriptLedgerTree(m) {
    const cands = []
    for (const ds of m.datasets ?? []) {
      if (!/^option-seq/.test(ds.id ?? "")) continue
      for (const t of ds.trees ?? []) cands.push({ ds, t })
    }
    const prefer = cands.find((c) => c.ds.id === "option-seq-stacked2-20260930" && /plans\/d0\.json$/.test(c.t.relPath ?? ""))
    const ordered = prefer ? [prefer, ...cands.filter((c) => c !== prefer)] : cands
    for (const c of ordered) {
      try {
        const plan = JSON.parse(readFileSync(join(VIEWER_DIR, manifest.base, c.t.relPath), "utf-8"))
        if ((plan.intents ?? []).some((i) => i.script)) return c
      } catch {
        /* 读不到就跳过 */
      }
    }
    return null
  }
  const ledgerTree = pickScriptLedgerTree(manifest)
  const ledgerHash = ledgerTree
    ? `#view=tree&ds=${encodeURIComponent(ledgerTree.ds.id)}&model=${encodeURIComponent(ledgerTree.t.model ?? "")}&unit=${encodeURIComponent(ledgerTree.t.unit ?? "")}&layer=${encodeURIComponent(ledgerTree.t.layer ?? "")}${ledgerTree.t.label ? `&label=${encodeURIComponent(ledgerTree.t.label)}` : ""}&gen=${encodeURIComponent(ledgerTree.t.gen ?? "")}`
    : "#view=tree"
  if (ledgerTree) {
    console.log(`    · 脚本台账场景树：${ledgerTree.ds.id} / ${ledgerTree.t.relPath}`)
  } else {
    check("manifest 里找得到带脚本面的树（option-seq 骨架 v3 产物已索引）", false, "当前 manifest 无 option-seq-* 树或无 intents[].script —— 需重跑 build-manifest.mjs")
  }

  for (const [label, hash, expect] of [
    ["决策树视图（General）", "#view=tree&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=general&gen=r2&base=r1", "tree"],
    ["决策树视图（Single + 组合链）", "#view=tree&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=single&label=0&gen=r2&base=r1", "tree"],
    ["决策树 r1（自动基准 = r0）", "#view=tree&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=general&gen=r1", "change"],
    ["决策树 r0（无上一代）", "#view=tree&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=general&gen=r0", "firstgen"],
    ["只看变动", "#view=tree&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=general&gen=r1&only=1", "only"],
    ["代际时间线", "#view=timeline&ds=tournament-flash-2m&model=deepseek-flash&unit=0&layer=general&gen=r2", "timeline"],
    ["plans 布局：手臂作卡组单元（r2）", "#view=tree&ds=seq-fields-ab-r2-20260915&model=deepseek-flash&unit=deepseek-flash/off&layer=single&label=d0-mirror&gen=r0", "plans"],
    ["plans 布局：种子进层下拉（r3）", "#view=tree&ds=seq-fields-ab-r3-20260915&model=deepseek-flash&unit=deepseek-flash/off&layer=single&label=d0-mirror.s1&gen=r0", "seeds"],
    // 现场：这个单元（一个目录）里有 d2/d5/d6 三套牌，旧的单元级标签「最后写入者胜」
    // 把三棵全标成 d6 的「莫娜/凝光/芭芭拉」；d2 那棵其实是雷鹤
    ["一单元多牌组：牌组标签跟树走（candidates-ab-v40）", "#view=tree&ds=candidates-ab-v40&model=deepseek-v4.1-flash-expires-on-0910&unit=deepseek-v4.1-flash&layer=general&label=cand.d2&gen=r0", "deck"],
    // 现场：编排器（plan-iterate）把实验根又套了一层 ——
    // output/mini-tournament-20260919/{base-run,iterate}/plans/…，旧发现逻辑看不到整个数据集
    ["嵌套实验根：mini-tournament 的迭代产物（r2←r1）", "#view=tree&ds=mini-tournament-20260919%2Fiterate&model=deepseek-flash&unit=deepseek-flash&layer=general&label=anchor.d0&gen=r2", "nested"],
    ["嵌套实验根：base-run 基线（r0）", "#view=tree&ds=mini-tournament-20260919%2Fbase-run&model=deepseek-flash&unit=deepseek-flash&layer=general&label=ctrl.d1&gen=r0", "nested0"],
    // 现场（2026-10-13，§2.4）：树裸放在 control/run<N>/、loop/<模型>/gen<N>/ 里、
    // 全树没有 plans/ —— 旧发现规则让整个数据集在侧栏里消失了两天（60 棵树）
    ["裸树形态：全树没有 plans/ 的数据集（offpolicy-reflect-probe）", "#view=tree&ds=offpolicy-reflect-probe-20261011&model=glm-5.3&unit=loop/glm-5.3&layer=general&gen=r2", "bare"],
    // 同一数据集的**另一条模型切片**：r0 由 deepseek-flash 起草（author === 产出者 ⇒ 不出「起草」徽章），
    // 顶层 control/treatment/negative 三组裸目录只有在这一切片下才看得到
    ["裸树形态：deepseek-flash 切片（顶层三组裸目录 · r0）", "#view=tree&ds=offpolicy-reflect-probe-20261011&model=deepseek-flash&unit=control/run1&layer=general&gen=r0", "bare-ds"],
    // 这条是 "unknown unknown" 的原始现场（开局换牌 +13 −7）：现在靠「兄弟单元并排」
    // 把 off 与 on 摆在一起比，右窗格的变更面板就是原来的手臂 A/B 读数
    ["手臂 A/B 并排（on ← off，开局大改）", `#view=tree&ds=seq-fields-ab-20260915&model=deepseek-flash&unit=on&layer=single&label=d0-mirror&gen=r0&cmp=${encodeURIComponent(`unit:${armOffKey ?? ""}`)}`, "opening"],
    ["anyOf 析取组（F4）", "#view=tree&ds=seq-tournament-r8-20260915&model=deepseek-flash&unit=d0s1&layer=single&gen=r2", "anyof"],
    ["计划旗标链（F1）", "#view=tree&ds=seq-loop-r6-20260915&model=deepseek-flash&unit=d2&layer=single&gen=r0", "flags"],
    ["意图网（GamePlanV2）", "#view=tree&ds=mesh-v2-p4-tournament-20260915&model=deepseek-flash&unit=d0s1-v2&layer=single&gen=r2", "mesh"],
    ["意图网 V1↔V2 并排", `#view=tree&ds=mesh-v2-p4-tournament-20260915&model=deepseek-flash&unit=d0s1-v2&layer=single&gen=r2&cmp=${encodeURIComponent(`form:${v1Key ?? ""}`)}`, "formcmp"],
    ["意图网（窄窗口 900px）", "#view=tree&ds=mesh-v2-p4-tournament-20260915&model=deepseek-flash&unit=d0s1-v2&layer=single&gen=r2", "mesh-narrow"],
    // 新管线读数：①c 锚点断言（AnchorAssertionsV1 旁档）+ ①d 测量读数（arena 报告按 planId 连接）
    // sayu-fix-verify 的这棵树同时有锚点旁档与 arena 报告，一次覆盖两个区块
    ["新管线读数：锚点断言 + 测量读数", "#view=tree&ds=sayu-fix-verify-20260919&model=deepseek-flash&unit=deepseek-flash&layer=general&label=anchor.d0&gen=r0", "readings"],
    // 受控 prereq 子行（P3）：这一份旁档里 killMath 带 `prereq` 对象（sayu-fix 那份更旧、没有）
    ["锚点断言：受控 prereq 与三腿（P3/P7）", "#view=tree&ds=anchor-check-ab-20260919&model=deepseek-flash&unit=deepseek-flash&layer=general&label=anchor.d0&gen=r0", "anchor"],
    // P2-9：selectCard 与 opening 三节同形（数组序求值、无 priority），此前整节渲染不出来
    ["选牌规则（selectCard，P2-9）", "#view=tree&ds=cf-clause-ab-20260919&model=deepseek-flash&unit=(root)&layer=general&label=d7-ctrl&gen=r0", "selectcard"],
    ["总览表视图", "#view=overview&ds=tournament-flash-2m", "overview"],
    ["窄窗口 900px", "#view=tree&ds=tournament-smoke-3m&model=hy3&unit=0&layer=general&gen=r0", "tree"],
    // ③a 脚本台账（骨架 v3）：契约 §5 的 #script-ledger / .script-ledger + 意图卡脚本步序列
    ["脚本台账（option sequences · 宽窗）", ledgerHash, "ledger"],
    ["脚本台账（窄窗口 900px）", ledgerHash, "ledger-narrow"],
    // 降级：老树（plan 无 intents[].script、索引无 tree.scriptLedger）**不渲染空章节**
    ["脚本台账（无脚本面的树不渲染空章节）", "#view=tree&ds=mesh-v2-p4-tournament-20260915&model=deepseek-flash&unit=d0s1-v2&layer=single&gen=r2", "ledger-absent"],
    // L1 批次（2026-10-09/10）：budget 臂 = 真实产物里唯一同时带
    // ④c（budget.perTurn 3 条）/ ①e（run 级 seatPairs + trace 条目录像）/ ①f（resultClaims + 强度闸）
    // 的树；`r1` 臂是「整段删除 budget 段」的代际 diff 现成案例（基准自动取上一代 budget）。
    ["L1 批次：budget 臂（④c 骰预算 · ①e 对局读数 · ①f 反思产物）", "#view=tree&ds=l1-integration-battles-20261010&model=deepseek-flash&unit=1306-1403-1303&layer=general&gen=budget", "l1-budget"],
    ["L1 批次：r1 ← budget（整段删除预算段的代际 diff）", "#view=tree&ds=l1-integration-battles-20261010&model=deepseek-flash&unit=1306-1403-1303&layer=general&gen=r1", "l1-budget-diff"],
    ["L1 批次：base 臂（无 L1 面 ⇒ 四块整节不渲染）", "#view=tree&ds=l1-integration-battles-20261010&model=deepseek-flash&unit=1306-1403-1303&layer=general&gen=base", "l1-absent"],
    ["V3 / V3-Me 演化总览（4 臂 · H 轨迹 · Bootstrap CI）", "#view=v3&ds=v3-formal-multigen-crn32-20261206-153626", "v3-dash"],
    ["V3 单线慢环树（r3 rewrite）", "#view=tree&ds=v3-formal-multigen-crn32-20261206-153626&model=deepseek-flash&unit=v3-mental&layer=general&gen=r3", "v3-tree"],
    ["V3-Me 种群树（g1·ne1 mutate ★ 发布）", "#view=tree&ds=v3-formal-multigen-crn32-20261206-153626&model=deepseek-flash&unit=v3-me-mental&layer=general&gen=g1%C2%B7ne1", "v3-tree"],
    ["V3 演化总览（窄窗口 900px）", "#view=v3&ds=v3-formal-multigen-crn32-20261206-153626", "v3-dash-narrow"],
    ["V3 单线树流程图（intent-ladder · 图标主导）", "#view=flow&ds=v3-formal-multigen-crn32-20261206-153626&model=deepseek-flash&unit=v3-mental&layer=general&gen=r3", "flow-v3"],
    ["V2 意图网流程图（mesh-dag · 显式跳转边）", "#view=flow&ds=mesh-v2-p4-tournament-20260915&model=deepseek-flash&unit=d0s1-v2&layer=single&gen=r2", "flow-mesh"],
    ["V3 流程图（窄窗口 900px）", "#view=flow&ds=v3-formal-multigen-crn32-20261206-153626&model=deepseek-flash&unit=v3-mental&layer=general&gen=r3", "flow-narrow"],
    ["V3 流程图并排对比（v3-mental ↔ v3-tool）", `#view=flow&ds=v3-formal-multigen-crn32-20261206-153626&model=deepseek-flash&unit=v3-mental&layer=general&gen=r3&cmp=${encodeURIComponent(`unit:${v3ToolKey ?? ""}`)}`, "flow-split"],
    ["V4 演化总览（直接臂双臂对比 + 配对分析）", "#view=v3&ds=v4-route-a-paid-light-repository-02", "v4-dash"],
    ["V4 决策树（阶段意图 · 分桶重掷 · 手牌策略 · 阵亡补位）", "#view=tree&ds=v4-route-a-paid-light-repository-01&model=deepseek-flash&unit=v4-me-mental&layer=general&gen=g0%C2%B7c0", "v4-tree"],
    ["V4 决策树（窄窗口 900px）", "#view=tree&ds=v4-route-a-paid-light-repository-01&model=deepseek-flash&unit=v4-me-mental&layer=general&gen=g0%C2%B7c0", "v4-tree-narrow"],
    ["LocalSearchV1 树（④e 局部前瞻 · r4←r3 段变更）", "#view=tree&ds=local-search-scale-01&model=deepseek-flash&unit=decks%2Fleilang%2Ftreatment&layer=general&gen=r4", "v4-localsearch"],
  ]) {
    const targetDs = new URLSearchParams(hash.replace(/^#/, "")).get("ds")
    if (targetDs && !manifestDsIds.has(targetDs)) {
      console.log(`\n── ${label} ── [跳过：output/ 不含数据集 ${targetDs}]`)
      continue
    }
    console.log(`\n── ${label} ──`)
    const url = `http://127.0.0.1:${PORT}/_viewer/${PROBE}${hash}`
    const width = label.includes("窄窗口") ? "900,1200" : "1680,1200"
    // 索引被并发重建（serve 的保鲜后台任务 / 外部 build-manifest）时，页面可能在
    // manifest.json 半写盘的瞬间读失败 ⇒ 量测结果缺失。重试两次吸收这种瞬时抖动，
    // 免得把「环境竞态」报成排版失败。
    let x = null
    let missDetail = ""
    for (let attempt = 0; attempt < 3 && !x; attempt++) {
      const { out, err } = await run(CHROME, [
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--hide-scrollbars",
        "--virtual-time-budget=12000",
        `--window-size=${width}`,
        "--dump-dom",
        url,
      ])
      const m = out.match(/METRICS:(\{.*?\})<\/pre>/s)
      if (m) {
        x = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"))
        break
      }
      missDetail = (err.split("\n").find((l) => /CONSOLE|Uncaught/.test(l)) ?? "未找到 METRICS（可能 JS 异常）").slice(0, 160)
      if (attempt < 2) {
        console.log(`    · 第 ${attempt + 1} 次量测没拿到结果（${missDetail}）——2.5s 后重试`)
        await new Promise((r) => setTimeout(r, 2500))
      }
    }
    if (!x) {
      check("页面产出量测结果（重试 3 次）", false, missDetail)
      continue
    }
    check("无横向溢出", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    check("无越界元素", x.overflowers.length === 0, JSON.stringify(x.overflowers))
    check("侧栏与主区并排（不相叠）", !x.sidebar || x.sidebar.x + x.sidebar.w <= x.main.x + 1, JSON.stringify({ sidebar: x.sidebar, main: x.main }))
    // 每个场景都查：结构化标签里不许出现 unknown / undefined 占位符
    check("无占位符泄漏（unknown/undefined）", x.unresolvedText === 0, JSON.stringify(x.unresolvedSample))
    check("无 [object …] 泄漏（元素被当文本拼进去）", x.objectLeak === 0, JSON.stringify(x.objectLeakSample))
    if (expect === "tree") {
      check("规则卡数量 > 0", x.ruleCardCount > 0, `${x.ruleCardCount} 张可见 / ${x.ruleCardTotal} 张含折叠`)
      check("规则卡无内部裁切", x.ruleCardsClipped === 0, `clipped=${x.ruleCardsClipped}`)
      check("条件 chip 无文字裁切", x.chipsClipped === 0, `clipped=${x.chipsClipped}`)
      check("规则卡高度可读（≥ 46px）", (x.ruleCardMinHeight ?? 0) >= 46, `min=${x.ruleCardMinHeight} median=${x.ruleCardMedianHeight}`)
      check("冗余模式面板六指标齐全", x.metricCount === 6, `metrics=${x.metricCount}`)
      check("冗余明细可展开（克隆家族 / hoist）", x.cloneDetails >= 2, `details=${x.cloneDetails}`)
      check("侧栏克隆徽章可见", x.cloneBadgeCount > 0, `badges=${x.cloneBadgeCount}`)
    } else if (expect === "change") {
      // 指定 gen=r1 且不给 base：验证「自动取上一代」这条默认路径真的生效
      check("自动基准：本代变更面板出现", x.changePanel === true)
      check("变更计数 6 项齐全且可见", x.changeCountsVisible >= 6, `${x.changeCountsVisible}/${x.changeCounts}`)
      check("变更分组（全局链 + 各阶段）已渲染", x.changeGroups >= 1, `groups=${x.changeGroups}`)
      check("改写规则带条件增删标记", x.condNewChips + x.condGoneChips > 0, `+${x.condNewChips}/-${x.condGoneChips}`)
      check("规则卡带代际状态标记", x.changedCards > 0 && x.unchangedCards > 0, `changed=${x.changedCards} unchanged=${x.unchangedCards}`)
      check("侧栏有变动徽章", x.navChangeChips > 0, `chips=${x.navChangeChips}`)
      check("无横向溢出（含变更面板）", !x.horizontalOverflow)
    } else if (expect === "firstgen") {
      check("首代（r0）不出变更面板", x.changePanel === false)
      check("首代规则卡不标代际状态", x.changedCards === 0, `changed=${x.changedCards}`)
    } else if (expect === "only") {
      check("只看变动：确有规则被隐藏", x.hiddenCards > 0, `hidden=${x.hiddenCards}`)
      check("只看变动：仍留有变动规则", x.ruleCardCount > 0, `visible=${x.ruleCardCount}`)
      check("只看变动：可见数少于总数", x.ruleCardCount < x.ruleCardTotal, `${x.ruleCardCount}/${x.ruleCardTotal}`)
    } else if (expect === "plans") {
      // plans 布局：<ds>/plans/<单元>/xxx.json 作唯一树源；手臂名在目录层次里（deepseek-flash/off）
      check("plans 数据集已被发现", x.datasetOptions.some((v) => v.startsWith("seq-fields")), x.datasetOptions.join(" "))
      check("卡组下拉出现「模型目录/手臂」单元", x.unitOptions.some((u) => u.includes("deepseek-flash/off")) && x.unitOptions.some((u) => u.includes("deepseek-flash/on")), JSON.stringify(x.unitOptions))
      check("模型轴来自 plan.author（两个模型）", x.modelOptions.length === 2, JSON.stringify(x.modelOptions))
      check("有兄弟单元可并排对比", x.compareOptions.some((v) => v.startsWith("unit:")), JSON.stringify(x.compareLabels.slice(0, 4)))
      check("无横向溢出", !x.horizontalOverflow)
    } else if (expect === "seeds") {
      // 多种子实验：同单元同代下每个种子各成一「层」（label），互不覆盖
      check("种子分层进层下拉（4 个）", x.layerOptions.length === 4, JSON.stringify(x.layerOptions))
      check("层标签带对手牌组标识", x.layerOptions.every((t) => t.includes("对手牌组")), JSON.stringify(x.layerOptions))
      check("无横向溢出", !x.horizontalOverflow)
    } else if (expect === "nested" || expect === "nested0") {
      // 嵌套实验根必须真的被索引到，且代际（r0→r1→r2→r3）与自动基准照常工作
      check("嵌套数据集已进入数据集下拉", x.datasetOptions.some((v) => v.startsWith("mini-tournament-20260919/")), JSON.stringify(x.datasetOptions.filter((v) => v.includes("mini"))))
      check(
        expect === "nested" ? "代下拉给出 r0..r3（iterate 逐轮产物）" : "base-run 只有 r0（基线产物）",
        x.genOptions.length === (expect === "nested" ? 4 : 1),
        JSON.stringify(x.genOptions),
      )
      check("规则卡数量 > 0（树真的渲染出来了）", x.ruleCardCount > 0, `${x.ruleCardCount} 张`)
      check("冗余模式面板六指标齐全", x.metricCount === 6, `metrics=${x.metricCount}`)
      check("树头有牌组徽章（嵌套目录也能解出牌组）", x.deckBadges.length >= 1, JSON.stringify(x.deckBadges))
      if (expect === "nested") {
        check("r2 自动基准 = r1 并出变更面板", x.changePanel === true && x.changePanelTitle.includes("r1"), x.changePanelTitle)
        check("变更计数 6 项齐全", x.changeCountsVisible >= 6, `${x.changeCountsVisible}`)
      } else {
        check("r0 是首代：不出变更面板", x.changePanel === false, x.changePanelTitle)
      }
      check("无横向溢出", !x.horizontalOverflow)
      check("无占位符泄漏", x.unresolvedText === 0)
    } else if (expect === "bare") {
      // 现场（2026-10-13，§2.4）：树裸放在 control/run<N>/、loop/<模型>/gen<N>/ 里，
      // **全树没有 plans/** —— 旧发现规则下整个数据集在侧栏里消失（索引连它存在都不知道，
      // 「产物比索引新」永远不成立）。这里从浏览器面确认它真的进了下拉并能渲染。
      check("裸树形态数据集已进入数据集下拉", x.datasetOptions.includes("offpolicy-reflect-probe-20261011"), JSON.stringify(x.datasetOptions.filter((v) => v.includes("offpolicy"))))
      // `gen<N>` 目录只承载代际 ⇒ 单元是 `loop/glm-5.3`（不含 genN），代际轴由它承载
      // 单元下拉的文本形态是「卡组名 ［unit 路径］」，故判据取包含路径而不是前缀
      check("单元下拉把 gen<N> 目录折进代际（单元 = loop/glm-5.3）", x.unitOptions.some((u) => u.includes("［loop/glm-5.3］")), JSON.stringify(x.unitOptions.slice(0, 4)))
      // 单元下拉按**当前模型**过滤：glm-5.3 切片下应看到它自己的逐模型分桶目录
      check("单元下拉按模型过滤（glm-5.3 切片含 models/glm-5.3/… 与 loop/glm-5.3）", x.unitOptions.some((u) => u.includes("［models/glm-5.3/")) && x.unitOptions.every((u) => !u.includes("［control/")), JSON.stringify(x.unitOptions.slice(0, 4)))
      // 代下拉：同一单元下 r1/r2/r3 三代都在（旧的「gen 目录各成一个单元」下这里只有 1 项）
      check("代下拉给出该单元的三代（r1/r2/r3）", JSON.stringify(x.genOptions) === JSON.stringify(["r1", "r2", "r3"]), JSON.stringify(x.genOptions))
      // 模型轴 = 本代产出模型（旁档 harness.model），不是 r0 起草者（plan.author）
      check("模型轴给出 5 个模型（本代产出者）", x.modelOptions.length === 5, JSON.stringify(x.modelOptions))
      check("模型轴含 glm-5.3（不是被 r0 起草者 deepseek-flash 吞掉）", x.modelOptions.includes("glm-5.3"), JSON.stringify(x.modelOptions))
      check("树头点明「起草 deepseek-flash」（author ≠ 本代产出者时）", x.authorBadges.length > 0, JSON.stringify(x.authorBadges))
      check("r2 自动基准 = r1 并出变更面板（代际链真的接上了）", x.changePanel === true && x.changePanelTitle.includes("r1"), x.changePanelTitle)
      check("规则卡数量 > 0（树真的渲染出来了）", x.ruleCardCount > 0, `${x.ruleCardCount} 张`)
      check("冗余模式面板六指标齐全", x.metricCount === 6, `metrics=${x.metricCount}`)
      check("无横向溢出", !x.horizontalOverflow)
    } else if (expect === "bare-ds") {
      // 同一数据集的 deepseek-flash 切片：r0（`control/run1` 这类**顶层裸目录**）由它起草，
      // 故 `author === 本代产出者` ⇒ **不该**出「起草」徽章；r0 是首代 ⇒ 不出变更面板。
      check("单元下拉给出顶层三组裸目录（control / treatment / negative）", ["［control/run1］", "［treatment/run1］", "［negative/run1］"].every((k) => x.unitOptions.some((u) => u.includes(k))), JSON.stringify(x.unitOptions.slice(0, 6)))
      check("该切片只含 deepseek-flash 的单元（模型过滤生效）", x.unitOptions.every((u) => !u.includes("［loop/glm")), JSON.stringify(x.unitOptions.slice(0, 6)))
      check("代下拉只有 r0（顶层三组是**重复运行**不是代际）", JSON.stringify(x.genOptions) === JSON.stringify(["r0"]), JSON.stringify(x.genOptions))
      check("r0 是首代 ⇒ 不出变更面板", x.changePanel === false, x.changePanelTitle)
      check("author === 本代产出者 ⇒ 不出「起草」徽章", x.authorBadges.length === 0, JSON.stringify(x.authorBadges))
      check("规则卡数量 > 0", x.ruleCardCount > 0, `${x.ruleCardCount} 张`)
      check("无横向溢出", !x.horizontalOverflow)
    } else if (expect === "readings") {
      check("①c 锚点断言区块渲染", x.anchorPanel > 0, `n=${x.anchorPanel}`)
      check("①d 测量读数区块渲染", x.readingsPanel > 0, `n=${x.readingsPanel}`)
      check("锚点断言有逐条断言行", x.anchorRows > 0, `rows=${x.anchorRows}`)
      check("测量读数有逐来源子块（arena / gate / select）", x.readingRows > 0, `blocks=${x.readingRows}`)
      // 现存 22 份 arena-report 全是 F10 勘误前的产物 ⇒ 必须逐条打「legacy 半尺度（已重算）」
      check("F10 尺度徽章出现（未裸显示半尺度存储值）", x.legacyScaleChips > 0, `n=${x.legacyScaleChips}`)
      check("无占位符泄漏（含新读数区块）", x.unresolvedText === 0, JSON.stringify(x.unresolvedSample))
      check("无横向溢出（含新读数区块）", !x.horizontalOverflow)
    } else if (expect === "anchor") {
      check("①c 锚点断言区块渲染", x.anchorPanel > 0, `n=${x.anchorPanel}`)
      check("锚点断言有逐条断言行", x.anchorRows > 0, `rows=${x.anchorRows}`)
      check("锚点断言有受控 prereq 子行（P3）", x.anchorDetailRows > 0, `rows=${x.anchorDetailRows}`)
      check("无占位符泄漏（含锚点断言）", x.unresolvedText === 0, JSON.stringify(x.unresolvedSample))
      check("无横向溢出（含锚点断言）", !x.horizontalOverflow)
    } else if (expect === "selectcard") {
      check("selectCard 选牌子面板渲染", x.selectCardBlock > 0, `blocks=${x.selectCardBlock}`)
      check("选牌规则行 > 0", x.selectCardRows > 0, `rows=${x.selectCardRows}`)
      check("无占位符泄漏（含选牌面板）", x.unresolvedText === 0, JSON.stringify(x.unresolvedSample))
      check("无横向溢出（含选牌面板）", !x.horizontalOverflow)
    } else if (expect === "deck") {
      // 「卡组名和内容对不上」的原始现场：单元 ≠ 牌组，标签必须读每棵树自己的 deckCode
      check("树头有「牌组」徽章", x.deckBadges.length >= 1, JSON.stringify(x.deckBadges))
      // cand.d2 这棵树自己解出来是 重云/雷电将军/申鹤（雷鹤），不是同目录 d6 的 莫娜/凝光/芭芭拉
      check("牌组徽章取自本树的 deckCode（雷鹤）", x.deckBadges.some((t) => t.includes("重云") && t.includes("雷电将军") && t.includes("申鹤")), JSON.stringify(x.deckBadges))
      check("牌组徽章没有被同目录其它牌的牌组串味", !x.deckBadges.some((t) => t.includes("莫娜") || t.includes("凝光") || t.includes("芭芭拉")), JSON.stringify(x.deckBadges))
      check("牌组徽章 tooltip 带上本树的 deckCode", (x.deckBadgeTitles[0] ?? "").includes("APBA3yAOAABw4J"), JSON.stringify(x.deckBadgeTitles))
      // 单元级下拉不能瞎标一套：多牌组单元直接说「N 种牌组」
      check("多牌组单元的卡组下拉不标单套牌", x.unitOptions.some((u) => u.includes("3 种牌组")), JSON.stringify(x.unitOptions))
      check("无横向溢出（含牌组徽章）", !x.horizontalOverflow)
    } else if (expect === "opening") {
      // 这条用例是 "unknown unknown" 的原始现场：开局换牌 +13 −7。
      // 现在 off/on 是两个单元，靠并排对比呈现「手臂 A/B」
      check("并排出两棵树", x.panes === 2 && x.splitPanes, `panes=${x.panes} split=${x.splitPanes}`)
      check("右窗格有「左 → 右」差异面板", x.changePanel === true, x.changePanelTitle)
      check("差异面板标出两端单元名", x.changePanelTitle.includes("on") && x.changePanelTitle.includes("off"), x.changePanelTitle)
      check("开局变动区块已渲染", x.openingChangeRows > 0, `rows=${x.openingChangeRows}`)
      check("开局条目按 keep/toss 渲染（而非 then）", x.openingKeepToss > 0, `keep/toss=${x.openingKeepToss}`)
      // 占位符检查已提到公共断言，每个场景都跑
      check("无横向溢出（含开局变动）", !x.horizontalOverflow)
    } else if (expect === "mesh") {
      check("③ 意图网区块已渲染", x.meshSection === true, x.meshSectionTitle.slice(0, 60))
      check("形态徽章 = V2", x.formBadge === "形态 V2", String(x.formBadge))
      check("意图图有节点", x.meshNodes >= 3, `nodes=${x.meshNodes}`)
      check("意图图有边且有 priority 标签", x.meshEdges >= 1 && x.meshEdgeLabels === x.meshEdges, `edges=${x.meshEdges} labels=${x.meshEdgeLabels}`)
      check("每个意图一张卡", x.intentCards >= 3, `cards=${x.intentCards}`)
      check("入口仲裁带逐行列出", x.entryRows >= 3, `rows=${x.entryRows}`)
      check("kind 徽章已渲染", x.kindBadges >= 3, `badges=${x.kindBadges}`)
      check("出边 chip 已渲染", x.edgeChips >= 1, `chips=${x.edgeChips}`)
      check("诊断行六项齐全", x.meshDiagCounts === 7, `counts=${x.meshDiagCounts}`)
      check("实战命中徽章已渲染", x.hitBadges > 0, `hit=${x.hitBadges} zero=${x.hitBadgeZero}`)
      check("实战证据面板出现", x.evidencePanel === true)
      check("图标资产已加载（矢量 + 卡面）", x.svgIcons > 0 && x.cardIcons > 0, `svg=${x.svgIcons} card=${x.cardIcons}`)
      check("无破图（资产同步失败会退化为无图标，而不是 404 破图）", x.brokenIcons === 0, `broken=${x.brokenIcons}`)
      check("规则卡无内部裁切（含意图局部链）", x.ruleCardsClipped === 0, `clipped=${x.ruleCardsClipped}`)
      // 意图图尺寸：不放大（按 viewBox 原生宽度）、不塌成一列
      const g = x.meshGraph
      check("意图图渲染出来了", Boolean(g) && g.svgW > 0, JSON.stringify(g))
      if (g) {
        check("意图图不超出原生宽度（width:100% 会把它铺成巨幅）", g.svgW <= (g.naturalW ?? 0) + 1, `rendered=${g.svgW} natural=${g.naturalW}`)
        check("意图图高度与原生一致（原生 206×304 曾被铺成 1374×2028）", g.svgH <= (g.naturalH ?? 0) + 1, `rendered=${g.svgH} natural=${g.naturalH}`)
        check("意图图覆盖多列（入口不能全挤在第 0 列）", g.cols >= 2, `cols=${g.cols} rows=${g.rows}`)
        check("意图图不把节点堆成超长竖条（行数 ≤ 4）", g.rows <= 4, `rows=${g.rows}`)
      }
      check("无横向溢出（含意图图）", !x.horizontalOverflow)
    } else if (expect === "mesh-narrow") {
      // 窄窗格里意图图**不许被压缩到读不清**：宁可横向滚动（.mesh-graph overflow-x:auto）
      const g = x.meshGraph
      check("意图网区块仍渲染", x.meshSection === true && Boolean(g), JSON.stringify(g))
      if (g) {
        check("窄窗格下意图图不缩到可读下限以下", !g.scrolls || g.svgW >= 700, `svgW=${g.svgW} scrolls=${g.scrolls}`)
        check("窄窗格下不放大（仍 ≤ 原生宽度）", g.svgW <= (g.naturalW ?? 0) + 1, `rendered=${g.svgW} natural=${g.naturalW}`)
      }
      check("窄窗格下无横向溢出（滚动收在容器内）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth}`)
      check("窄窗格下无占位符泄漏", x.unresolvedText === 0)
    } else if (expect === "ledger" || expect === "ledger-narrow") {
      // ③a 脚本台账：宽窗看「章节完整渲染」，窄窗看「收在容器里不撑破页面」
      const sl = x.scriptLedger
      const ss = x.scriptSteps
      check(
        "③a 脚本台账章节渲染（DOM 钩子 #script-ledger）",
        Boolean(sl) && sl.present === true,
        sl ? `tables=${sl.tables} intentRows=${sl.intentRows} stepRows=${sl.stepRows}` : ledgerTree ? "章节未渲染（plan 有 intents[].script 却不出章节？）" : "manifest 无带脚本面的树 ⇒ 场景空跑",
      )
      if (sl) {
        check(
          "钩子齐备：id=script-ledger + class .script-ledger + data-section",
          sl.hasClass === true && sl.dataSection === "script-ledger",
          JSON.stringify({ hasClass: sl.hasClass, dataSection: sl.dataSection }),
        )
        check(
          "口径图例写明 §3 的分子分母",
          sl.legendRows >= 3 && /step_miss/.test(sl.legendFormula) && /cpf-frozen/.test(sl.legendFormula),
          `rows=${sl.legendRows} formula=${sl.legendFormula.slice(0, 90)}`,
        )
        check("事件词表 + 两个策略标签渲染", sl.vocabChips >= 6, `chips=${sl.vocabChips}`)
        check("逐意图行 > 0（脚本台账主表）", sl.intentRows > 0, `rows=${sl.intentRows}`)
        check("逐步命中行 > 0（声明步全列，含零命中）", sl.stepRows > 0, `rows=${sl.stepRows} stepTables=${sl.stepTables}`)
        check(
          "表头不被压扁（每格高度 ≥ 14px）",
          sl.headCells > 0 && sl.headSquashed === 0,
          `cells=${sl.headCells} squashed=${sl.headSquashed} min=${sl.headMinHeight}`,
        )
        check("表头文字不被裁切", sl.headClipped === 0, `clipped=${sl.headClipped}`)
        check("章节内文字不被裁切（chip/metric/th/td/code）", sl.clipped === 0, `clipped=${sl.clipped} ${JSON.stringify(sl.clippedSample)}`)
        // 逐步表的「事件」列：§2 的 camelCase 桶（stepMiss / checkpointFail）必须渲染成读数，
        // 不能整列 "—"（2026-10-01 的渲染 bug：查表用 snake_case ⇒ 两桶恒 0 被吞）
        {
          const cells = sl.stepEventCells ?? []
          const byStepId = new Map(cells.map((c) => [c.id, c.events]))
          const nonEmpty = cells.filter((c) => c.events && c.events !== "—")
          check(
            "逐步表「事件」列非空（camelCase 桶没被吞）",
            nonEmpty.length > 0,
            `非空 ${nonEmpty.length}/${cells.length}：${JSON.stringify(cells.slice(0, 4))}`,
          )
          if (ledgerTree && /stacked2-20260930/.test(ledgerTree.ds.id) && /plans\/d0\.json$/.test(ledgerTree.t.relPath ?? "")) {
            check("stacked2/d0：burst_payoff 行事件列 = 推进 2 · 步零命中 9 · 门槛未过 95", byStepId.get("burst_payoff") === "推进 2 · 步零命中 9 · 门槛未过 95", JSON.stringify(byStepId.get("burst_payoff")))
            check("stacked2/d0：charge_cryo 行事件列 = 门槛未过 83（不能是 —）", byStepId.get("charge_cryo") === "门槛未过 83", JSON.stringify(byStepId.get("charge_cryo")))
          }
        }
        if (expect === "ledger") {
          check(
            "宽窗下树级汇总指标齐全（12 项，需 tree.scriptLedger 已合并）",
            sl.metrics >= 12,
            `metrics=${sl.metrics} degradedNote=${sl.degradedNote}（0 = 索引未接实战事件账）`,
          )
        } else {
          check("窄窗下表格收在可滚动容器内", sl.wrapScrolls !== null, `wrapScrolls=${sl.wrapScrolls}`)
        }
        check(expect === "ledger" ? "宽窗下无横向溢出（含脚本台账）" : "窄窗下无横向溢出（含脚本台账）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
      }
      // 意图卡里的脚本步序列（契约 §5：步序 · id · checkpoint chips · THEN · 两个策略）
      check(
        "意图卡渲染出脚本步序列（每步一行）",
        ss.steps > 0 && ss.lines === ss.steps,
        `steps=${ss.steps} lines=${ss.lines} cards=${ss.cards}`,
      )
      check("每个脚本步标出步序与 id", ss.idx === ss.steps && ss.ids > 0, `idx=${ss.idx} ids=${ss.ids} steps=${ss.steps}`)
      check(
        "脚本步可读（无内部裁切、高度 ≥ 18px）",
        ss.clippedSteps === 0 && (ss.minStepHeight ?? 0) >= 18,
        `min=${ss.minStepHeight} clipped=${ss.clippedSteps}`,
      )
      check(
        "脚本步带 checkpoint / 策略 chip 且不裁切",
        ss.policyChips > 0 && ss.clippedChips === 0,
        `policy=${ss.policyChips} dice=${ss.diceChips} clipped=${ss.clippedChips}`,
      )
    } else if (expect === "ledger-absent") {
      // 老树优雅降级：plan 无 intents[].script 且索引无 tree.scriptLedger ⇒ 整节不渲染
      check("无脚本面的树不渲染空章节（#script-ledger 为 null）", x.scriptLedger === null, JSON.stringify(x.scriptLedger))
      check(
        "无脚本面的树：意图卡照常渲染但不带脚本步块",
        x.scriptSteps.steps === 0 && x.scriptSteps.lines === 0 && x.scriptSteps.cards > 0,
        JSON.stringify(x.scriptSteps),
      )
      check("无横向溢出（无脚本面的树）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "formcmp") {
      check("并排出两棵树", x.panes === 2 && x.splitPanes, `panes=${x.panes}`)
      check("两棵树各带形态徽章", x.formBadgeCount === 2, `badges=${x.formBadgeCount}`)
      check("右窗格给出 V2 → V1 的差异面板", x.changePanel === true, x.changePanelTitle)
      check("无横向溢出（含并排）", !x.horizontalOverflow)
    } else if (expect === "anyof") {
      check("anyOf 组被渲染成组（不是 undefined 条件）", x.anyofGroups > 0, `groups=${x.anyofGroups} members=${x.anyofMembers}`)
      check("组内成员各自成 chip", x.anyofMembers > x.anyofGroups, `${x.anyofMembers}/${x.anyofGroups}`)
      check("条件 chip 无文字裁切（含析取组）", x.chipsClipped === 0, `clipped=${x.chipsClipped}`)
      check("无横向溢出（含析取组）", !x.horizontalOverflow)
    } else if (expect === "flags") {
      check("计划旗标链面板出现", x.flagChainPanel === true)
      check("每个旗标一个链块", x.flagChainBlocks > 0, `blocks=${x.flagChainBlocks}`)
      check("规则卡上有 SETS 旗标 chip", x.flagChips > 0, `chips=${x.flagChips}`)
      check("无横向溢出（含旗标链）", !x.horizontalOverflow)
    } else if (expect === "l1-budget") {
      // ④c 顶层决策面段（budget.perTurn 三条配额；本树无 values / scoreWeights）
      check("④c 价值表与骰预算面板出现", x.planSectionsPanel === 1, `panels=${x.planSectionsPanel}`)
      check("budget.perTurn 逐条渲染（3 条配额）", x.budgetRows === 3, `rows=${x.budgetRows}`)
      check("无 values / scoreWeights 时段不渲染对应子块", x.valueRows === 0 && x.scoreWeightRows === 0, `values=${x.valueRows} sw=${x.scoreWeightRows}`)
      check("树头给出静态面徽章（骰配额 3 条）", x.budgetStaticBadges.some((t) => t.includes("骰配额")), JSON.stringify(x.budgetStaticBadges))
      // ①e 对局读数：run 级统计区（seatPairs / perSeat）+ trace 条目录像
      check("①e 对局读数面板出现（L1 run 级读数）", x.runReadingsPanel === 1, `panels=${x.runReadingsPanel}`)
      check("逐 run 一块（≥ 5 个 run 目录）", x.runReadingRuns >= 5, `runs=${x.runReadingRuns}`)
      check("trace 键覆盖格非空（budget / diceSpent / threat / thenMissBudget）", x.runReadingCells >= 6, `cells=${x.runReadingCells}`)
      check("条目录像行渲染（≤ 5 条/run）", x.traceSamples > 0 && x.traceSamples <= x.runReadingRuns * 5, `samples=${x.traceSamples}`)
      check("seatPairs 徽章出现（④ 赛位对称性）", x.seatPairChips > 0, `chips=${x.seatPairChips}`)
      check("perSeat 逐侧战绩 chip 出现", x.perSeatChips >= 2, `chips=${x.perSeatChips}`)
      // ①f 反思产物：resultClaims（hit/hit）+ 强度闸 rounds + 修订稿弃牌留痕
      check("①f 反思产物面板出现", x.reflectionPanel === 1, `panels=${x.reflectionPanel}`)
      check("resultClaims 徽章出现且为 hit（② 结果指标回填）", x.claimBadges >= 2 && x.claimHits === x.claimBadges, `badges=${x.claimBadges} hits=${x.claimHits}`)
      check("强度闸裁决行渲染（含 rounds 回合数差 chip）", x.gateLines > 0 && x.gateRoundsChips > 0, `lines=${x.gateLines} rounds=${x.gateRoundsChips}`)
      check("树头强度闸徽章 / 修订稿烧牌风险徽章", x.strengthGateBadges.length > 0 && x.burnRiskBadges.length > 0, JSON.stringify({ gates: x.strengthGateBadges, burn: x.burnRiskBadges }))
      check("无横向溢出（含 L1 新四块）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
      check("条件 chip 无文字裁切（含 L1 新块）", x.chipsClipped === 0, `clipped=${x.chipsClipped}`)
    } else if (expect === "l1-budget-diff") {
      // r1 ← budget（自动基准）：「整段删除 budget 段」这条现成案例必须逐条列出来
      check("自动基准：本代变更面板出现（r1 ← budget）", x.changePanel === true, x.changePanelTitle)
      check("⓪ 面板列出顶层段差异块（budget）", x.sectionDeltas >= 1, `blocks=${x.sectionDeltas}`)
      check("顶层段差异逐条列出（整段删除 3 条）", x.sectionDeltaRows === 3, `rows=${x.sectionDeltaRows}`)
      check("r1 树自身不渲染 ④c（它删掉了 budget 段）", x.planSectionsPanel === 0, `panels=${x.planSectionsPanel}`)
      check("r1 树头给出强度闸放行留痕（sampling.adoptionNote，无 :error）", x.strengthGateBadges.some((t) => t.includes("放行留痕")), JSON.stringify(x.strengthGateBadges))
      check("无横向溢出（含顶层段差异）", !x.horizontalOverflow)
    } else if (expect === "l1-absent") {
      // base 臂自身没有 values/budget/scoreWeights、没有 run 级读数 ⇒ ④c / ①e 整节不渲染。
      //
      // **①f（反思产物）2026-10-13 起会出现**，这是 §2.4 那次修复的**副作用**、不是回归：
      // `offpolicy-reflect-probe-20261011` 的 r0 基线就是本树的 planId（8ccc6dee048d，
      // 探针从 L1 的 base 臂接着做反思），而 ①f 的挂接口径**本来就是 planId 连接**
      // （见 README §4.4「锚点断言与测量读数都按 planId 连接，不做内容比对」）。
      // 那个数据集此前静默不可见，所以这 50 份 replay-report / 50 份 verdict doc 谁也没挂上；
      // 现在它入索引了，于是按设计挂到本树上。这里把新事实钉住：
      // ④c / ①e 仍为空节（不渲染），①f 渲染且**确实有内容**（不是空章节）。
      check("无 L1 面的树不渲染 ④c / ①e 空章节", x.planSectionsPanel === 0 && x.runReadingsPanel === 0, JSON.stringify({ c: x.planSectionsPanel, e: x.runReadingsPanel }))
      check("①f 只有真挂着反思产物时才渲染（planId 连接：本树是 offpolicy 探针的 r0 基线）", x.reflectionPanel === 1, `panels=${x.reflectionPanel}`)
      check("①f 渲染时确有报告行（不是空章节）", x.reflectionRows > 0, `rows=${x.reflectionRows}`)
      check("规则卡照常渲染（降级只影响新块）", x.ruleCardCount > 0, `cards=${x.ruleCardCount}`)
      check("无横向溢出（降级树）", !x.horizontalOverflow)
    } else if (expect === "timeline") {
      check("时间线步骤数 = 代数（r0/r1/r2）", x.timelineSteps === 3, `steps=${x.timelineSteps}`)
      check("当前代唯一高亮", x.timelineCurrent === 1, `current=${x.timelineCurrent}`)
      check("首代有「无上一代」说明", x.timelineNotes >= 1, `notes=${x.timelineNotes}`)
      check("时间线含变更计数", x.changeCountsVisible >= 6, `counts=${x.changeCountsVisible}`)
      check("无横向溢出（含时间线）", !x.horizontalOverflow)
    } else if (expect === "v3-dash" || expect === "v3-dash-narrow") {
      check("V3 演化总览渲染", x.v3Dashboard === 1, `dash=${x.v3Dashboard}`)
      check("4 臂对比卡片齐全", x.v3ArmCards === 4, `arms=${x.v3ArmCards}`)
      check("后冻结 H 胜率轨迹图渲染", x.v3TrajSvg === 1, `svg=${x.v3TrajSvg}`)
      check("Bootstrap CI 配对表渲染", x.tableCount >= 1 && x.tableRows >= 6, `tables=${x.tableCount} rows=${x.tableRows}`)
      if (expect === "v3-dash-narrow") {
        check("窄窗下主区占满视口宽度（≥ 700px）", (x.main?.w ?? 0) >= 700, JSON.stringify(x.main))
      }
      check("无横向溢出（V3 演化总览）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "v3-tree") {
      check("①g V3 演化档案章节渲染", x.v3EvolutionSec === 1, `sec=${x.v3EvolutionSec}`)
      check("章节快速跳转条渲染", x.v3TocBtns >= 4, `toc=${x.v3TocBtns}`)
      check("实战命中徽章渲染（含 V3 分层键）", x.hitBadges > 0, `hits=${x.hitBadges}`)
      check("无横向溢出（V3 决策树）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "flow-v3" || expect === "flow-mesh" || expect === "flow-narrow" || expect === "flow-split") {
      check("流程图主容器渲染", expect === "flow-split" ? x.flowView === 2 : x.flowView === 1, `flowView=${x.flowView}`)
      check("流程图图标动作节点渲染 > 0", x.flowTiles > 0, `tiles=${x.flowTiles}`)
      check("意图卡片渲染 > 0", x.flowIntents > 0, `intents=${x.flowIntents}`)
      check("条件图标微章渲染 > 0", x.flowCondPills > 0, `pills=${x.flowCondPills}`)
      check("SVG 拓扑连线已绘制", x.flowWires > 0, `wires=${x.flowWires}`)
      if (expect === "flow-split") {
        check("并排对比布局激活（.flow-split）", x.flowSplit === 1 && x.flowDiffStrip >= 1, `split=${x.flowSplit} diffStrip=${x.flowDiffStrip}`)
      } else if (expect === "flow-v3") {
        check("自动代际对比摘要条已渲染", x.flowDiffStrip >= 1, `diffStrip=${x.flowDiffStrip}`)
      }
      check("图标资源已加载且无破图", x.svgIcons > 0 && x.cardIcons > 0 && x.brokenIcons === 0, `svg=${x.svgIcons} card=${x.cardIcons} broken=${x.brokenIcons}`)
      if (expect === "flow-narrow") {
        check("窄窗下主区占满视口宽度（≥ 700px）", (x.main?.w ?? 0) >= 700, JSON.stringify(x.main))
      }
      check("无横向溢出（流程图）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "v4-dash") {
      check("V4 演化总览渲染", x.v3Dashboard === 1, `dash=${x.v3Dashboard}`)
      check("直接臂双臂对比卡片齐全（v3-me-mental / v4-me-mental）", x.v3ArmCards === 2, `arms=${x.v3ArmCards}`)
      check("无横向溢出（V4 演化总览）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "v4-tree" || expect === "v4-tree-narrow") {
      check("①g V4 演化档案渲染", x.v3EvolutionSec === 1, `sec=${x.v3EvolutionSec}`)
      check("V4 阶段徽章（phase-badge）渲染", x.v4PhaseBadges > 0, `phases=${x.v4PhaseBadges}`)
      check("V4 分桶重掷（v4-bucket-chip）渲染", x.v4BucketChips > 0, `buckets=${x.v4BucketChips}`)
      check("④d 全局手牌策略（handpolicy）渲染", x.v4HandPolicySec === 1, `hp=${x.v4HandPolicySec}`)
      check("阵亡补位选人（defeat-choose-active）渲染", x.v4DefeatSec === 1, `defeat=${x.v4DefeatSec}`)
      check("V4 树无横向溢出", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else if (expect === "v4-localsearch") {
      check("④e 公开状态局部前瞻（localsearch）渲染", x.v4LocalSearchSec === 1, `ls=${x.v4LocalSearchSec}`)
      check("无 localSearch 以外的空手牌策略/阵亡补位节", x.v4HandPolicySec === 0 && x.v4DefeatSec === 0, JSON.stringify({ hp: x.v4HandPolicySec, dc: x.v4DefeatSec }))
      check("①e 对局读数与 localSearch trace 渲染", x.runReadingsPanel === 1, `runReadings=${x.runReadingsPanel}`)
      check("无横向溢出（LocalSearchV1 树）", !x.horizontalOverflow, `scrollWidth=${x.docScrollWidth} viewport=${x.viewport.w}`)
    } else {
      check("总览含代际矩阵 + 明细 + 冗余聚合三张表", x.tableCount >= 3, `tables=${x.tableCount}`)
      check("总览行数 > 0", x.tableRows > 0, `rows=${x.tableRows}`)
      check("总览表格未被压扁（可滚动或自适应）", x.tableScrolls !== null, `scrolls=${x.tableScrolls}`)
      check("总览列表带克隆徽章", x.cloneBadgeCount > 0, `badges=${x.cloneBadgeCount}`)
    }
    console.log(`    · 动作标签 ${x.actCount} · 导航项 ${x.navItems} · 折叠卡片 ${x.collapsedRuleCards} · 侧栏可滚动 ${x.sidebarScrolls} · 冗余指标 ${x.metricCount} · delta 项 ${x.deltaItemCount} · 变更计数 ${x.changeCountsVisible} · 时间线 ${x.timelineSteps}`)
  }
} finally {
  // ① 先等 serve 子进程**真的退出**：Windows 上进程未退出时探针页的文件句柄可能仍被占用
  //（unlinkSync 会 EBUSY/EPERM）。
  await new Promise((res) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      res()
    }
    const timer = setTimeout(() => {
      try {
        server.kill("SIGKILL")
      } catch {
        /* 已退出 */
      }
      finish()
    }, 3000)
    server.once("close", finish)
    server.once("exit", finish)
    if (server.exitCode !== null || server.signalCode !== null) finish()
    else server.kill()
  })
  // ② 删除探针页：重试 3 次；仍失败必须**显式报告**（探针页落在被公开服务的 _viewer/ 根目录，
  // 静默吞掉正是上次「跑完残留」没被发现的唯一原因）。
  let removed = !existsSync(PROBE_PATH)
  let lastErr = null
  for (let attempt = 0; attempt < 3 && !removed; attempt++) {
    try {
      unlinkSync(PROBE_PATH)
      removed = true
    } catch (err) {
      lastErr = err
      await new Promise((r) => setTimeout(r, 150))
    }
  }
  // ③ 自检：跑完不许残留（下次回归会自己抓到）
  check(
    "探针页已清理（跑完不残留 __layout_probe.*.html）",
    removed,
    removed ? "" : `${PROBE_PATH} —— ${lastErr?.code ?? lastErr?.message ?? "未知原因"}（该文件在被公开服务的 _viewer/ 根目录下，请手工删除）`,
  )
}

console.log(`\n结果：${failures === 0 ? "全部通过" : `${failures} 项失败`}`)
process.exit(failures === 0 ? 0 : 1)
