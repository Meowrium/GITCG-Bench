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
 * serve.mjs — 零依赖静态服务：以 `output/` 为根，把 `_viewer/` 暴露在 `/`。
 *
 * 为什么需要服务：viewer 运行时 fetch manifest.json 与各 plan JSON，file:// 下
 * 会被浏览器 CORS 拦截。根目录必须是 output/（而不是 _viewer/），因为 manifest
 * 里的 relPath 是相对 output/ 的。
 *
 * 用法：
 *   node scripts/plan-tree-viewer/serve.mjs [--port 4173] [--root output] [--no-open]
 */

import { createServer } from "node:http"
import { readFile, stat, readdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import { dirname, extname, join, normalize, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawn } from "node:child_process"

const HERE = dirname(fileURLToPath(import.meta.url))
const AGENT_PKG = resolve(HERE, "..", "..")
const BUILD_SCRIPT = join(HERE, "build-manifest.mjs")
/** 直接执行才起服务；被 smoke.mjs import 时只取发现判据做交叉核对（不起监听） */
const IS_MAIN = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const PORT = Number(opt("port", "4173"))
const ROOT = resolve(opt("root", join(AGENT_PKG, "output")))
const OPEN = !args.includes("--no-open")
const AUTO_INDEX = !args.includes("--no-auto-index")
const VIEWER_PREFIX = "/_viewer"
const MANIFEST_FILE = join(ROOT, "_viewer", "manifest.json")
const STATS_FILE = join(ROOT, "_viewer", "pattern-stats.json")
const LEDGER_FILE = join(ROOT, "_viewer", "script-ledger.json")
/** 判据源文件（pattern-stats.ts 本体 + 它唯一的本地依赖）：比统计产物新 ⇒ 统计过期 */
const JUDGEMENT_FILES = [
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "pattern-stats.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "rule-key.ts"),
]
/**
 * 脚本台账（option sequences P1/P2）的判据源文件：**必须与桥接脚本
 * `script-ledger-export.ts` 的 `JUDGEMENT_FILES` 逐字一致**（那边是判据指纹的输入，
 * 这边只做 mtime 粗判；两边不一致会出现「指纹说没变、mtime 说变了」的漂移）。
 */
const LEDGER_JUDGEMENT_FILES = [
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "game-plan-v2.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "game-plan-v1.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "intent-machine.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "mesh-stats.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "chain-stats.ts"),
  join(AGENT_PKG, "src", "runtime", "plan-oneshot", "rule-key.ts"),
  join(HERE, "script-ledger-export.ts"),
]
/**
 * 查看器**自身源码**：改了却没重建 ⇒ 页面跑的还是 `_viewer/` 里的旧副本
 * （`viewer.js` / `viewer.css` / `index.html` 由 build-manifest 拷贝过去，
 * manifest.json 才是这份拷贝的产期）。都 stat 一遍成本可忽略，故并入保鲜判定：
 * 改完源码不必手动重建，下一轮判定自动重建并同步副本。
 */
const VIEWER_SOURCE_FILES = [
  join(HERE, "build-manifest.mjs"),
  join(HERE, "viewer.js"),
  join(HERE, "viewer.css"),
  join(HERE, "index.html"),
]
const PLAN_FILE_RE = /^(general|single)(?:\.([\w.-]+?))?\.r(\d+)\.json$/
/** plans 布局里任何 `.json` 都可能是树（命名五花八门），保鲜只看 mtime 不看名字 */
const ANY_JSON_RE = /\.json$/

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
}

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" })
  res.end(body)
}

/* ── 索引自动保鲜 ──────────────────────────────────────────────────────────
   决策树产物一落地（新的一代、新的单元、重算的评分），索引就该跟着变。
   判定「过期」只需要看产物 mtime 与数据集目录集合，不必解析内容；
   真过期了再跑一次 build-manifest.mjs（132 棵树约 0.4s）。
   冗余模式统计（pattern-stats.json + manifest 里每棵树的 tree.stats）由同一次
   rebuild 产出（build-manifest 内部调 gnx 跑 pattern-stats-export.ts），所以
   判定也在同一处：统计产物缺失 ⇒ 也算过期。桥接整体失败时 manifest.stats.ok
   为 false，此时不再反复重试（否则每次请求都会 spawn 一次必然失败的 gnx）。
   ───────────────────────────────────────────────────────────────────────── */

/**
 * 含决策树的**实验根**——**命名布局**判定（`portfolios` > `plans` > `battles|batches`）。
 *
 * 判据与 build-manifest.mjs 的 `probeNamedLayout()` 同源（smoke 会逐顶层目录交叉核对
 * 两者一致）——**两处各自实现**是有意的：serve 只跑**异步** I/O，一次判定要能随时
 * 让出事件循环（本仓 `output/` 在 5400 转 HDD 上，同步遍历会卡住页面）。
 *
 * **内容探针（无 `plans/` 的裸树形态）不在 serve 里重算**：那类数据集的 id / plansRoot
 * 由索引自述（`manifest.discovery`）提供，见 `contentProbeRoots()`。这样「新形态产物」
 * 的判据只有一份实现（build-manifest 的 `contentProbePlanDoc`），serve 只消费结果。
 *
 * 返回 `{ layout, id }`；不是命名布局返回 null。
 */
/**
 * O(1) 异步判定 V3 / V3-Me / V4 演化管线根（与 build-manifest.mjs 的 `isV3EvolutionRoot` 逐目录一致）。
 */
async function isV3Root(dir) {
  const isArmDir = (d) =>
    existsSync(join(d, "training-summary.json")) &&
    (existsSync(join(d, "g0", "proposal")) || existsSync(join(d, "author", "plans")))
  const outDir = join(dir, "out")
  if (existsSync(outDir)) {
    const hasArmMarkers = (d) =>
      existsSync(join(d, "training-summary.json")) ||
      existsSync(join(d, "author", "plans")) ||
      existsSync(join(d, "g0", "proposal")) ||
      existsSync(join(d, "inputs", "manifest.json"))
    if (existsSync(join(dir, "comparison.json"))) {
      let entries = []
      try {
        entries = await readdir(outDir, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const e of entries) {
        if (e.isDirectory() && hasArmMarkers(join(outDir, e.name))) return true
      }
    }
    if (isArmDir(outDir)) return true
  }
  let topEntries = []
  try {
    topEntries = await readdir(dir, { withFileTypes: true })
  } catch {
    topEntries = []
  }
  for (const e of topEntries) {
    if (!e.isDirectory() || e.name.startsWith("_")) continue
    if (isArmDir(join(dir, e.name))) return true
  }
  return false
}

export async function probeRoot(dir) {
  for (const [sub, layout] of [
    ["portfolios", "portfolios"],
    ["plans", "plans"],
    ["out", "v3"],
    ["battles", "battles"],
    ["batches", "battles"],
  ]) {
    if (layout === "v3") {
      if (await isV3Root(dir)) return "v3"
      continue
    }
    if (!existsSync(join(dir, sub))) continue
    if (layout === "battles" && (await listBattlePlans(dir)).length === 0) continue
    return layout
  }
  return null
}

export async function listDatasetRoots() {
  const out = []
  let entries
  try {
    entries = await readdir(ROOT, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name === "node_modules") continue
    const dir = join(ROOT, e.name)
    const layout = await probeRoot(dir)
    if (layout) out.push({ id: e.name, dir, layout, plansRoot: "plans", source: "named" })
    // 第二层只认 plans/（与 build-manifest 同规则：编排器产物；batches 是同一批树的
    // run 归档、交叉评估目录名不是代际坐标，portfolios 还有扫描器读不了的多层变体）
    let children
    try {
      children = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const c of children) {
      if (!c.isDirectory() || c.name.startsWith("_")) continue
      if (existsSync(join(dir, c.name, "plans"))) {
        out.push({ id: `${e.name}/${c.name}`, dir: join(dir, c.name), layout: "plans", plansRoot: "plans", source: "nested" })
      }
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id))
  // 两类「非命名布局」数据集：内容探针（裸树 ⇒ plans，根锚 = 数据集目录）与根锚 run 目录
  // （`arm-<hex>/plan.side*.json` ⇒ battles，2026-11 新形态）。两者的判据都只有一份实现
  // （build-manifest 的 `contentProbePlanDoc` / `rootRunProbe`），serve 只消费索引自述。
  for (const d of await manifestRoots()) {
    if (!out.some((x) => x.id === d.id)) {
      out.push({ id: d.id, dir: join(ROOT, d.id), layout: d.layout, plansRoot: d.plansRoot, source: d.source })
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * 索引自述里的**非命名布局**数据集（`discovery.indexed[]` 里 `source` 为 `content`
 * 或 `roots`）。索引还没有 `discovery` 段（旧索引）时返回空表——
 * `indexStale()` 会先判「旧索引」并要求重建。
 */
export async function manifestRoots() {
  const manifest = await readManifest()
  const idx = manifest?.discovery?.indexed
  if (!Array.isArray(idx)) return []
  return idx
    .filter((d) => d && (d.source === "content" || d.source === "roots") && typeof d.name === "string")
    .map((d) => ({
      id: d.name,
      source: d.source,
      layout: d.layout ?? (d.source === "content" ? "plans" : "battles"),
      plansRoot: d.plansRoot ?? "plans",
    }))
}

/** 兼容旧调用方（smoke 早期版本 / 外部脚本）：只取内容探针那一类 */
export async function contentProbeRoots() {
  return (await manifestRoots()).filter((d) => d.source === "content")
}

async function readManifest() {
  try {
    return JSON.parse(await readFile(MANIFEST_FILE, "utf-8"))
  } catch {
    return null
  }
}

/** 数据集 id 列表（索引保鲜的「数据集集合变化」判据） */
async function listDatasets() {
  return (await listDatasetRoots()).map((d) => d.id)
}

/**
 * 索引自述里**见过的顶层目录**集合（三态全收：已索引 / 人工排除 / 无形）。
 * 索引还没有 `discovery` 段（2026-10-13 之前的产物）⇒ 返回 null，
 * 调用方按「旧索引」要求重建一次。
 */
function manifestTopLevelIds(manifest) {
  const d = manifest?.discovery
  if (!d || !Array.isArray(d.indexed)) return null
  const out = new Set()
  for (const x of d.indexed) if (x?.name && !String(x.name).includes("/")) out.add(x.name)
  for (const x of d.excluded ?? []) if (x?.id) out.add(x.id)
  for (const x of d.unindexed ?? []) if (x?.id) out.add(x.id)
  return out
}

/**
 * battles/batches 下全部 plan.side*.json（含 mtime 统计用）；递归，兼容四种已知层次。
 *
 * **命中 run 目录即剪枝**：run 目录里除了 `plan.side*.json` 还有 `game-0001/…` 每局一个
 * 目录，继续往下会把整棵对局日志树走一遍——实测 `output/` 下这一条会变成
 * **13 万次 I/O / 80 秒**，而它挂在每次 `manifest.json` 请求的保鲜判定上。
 * run 目录不会嵌套 run 目录，命中即停是安全的。
 *
 * 根目录与 build-manifest 的 `battleRoots(..., { all: true })` 同一判据：
 * 命名根（`battles/` `batches/`）之外还有 `arena/` `arena-d0…/` `arenas/`
 * `tournament/` 这一族——它们的 run 归档同样进了 manifest 的实战证据，
 * 所以也同样要参与「产物比索引新」的判定，否则 arena 跑完新的一批不会触发重建。
 */
async function listBattlePlans(datasetDir, maxDepth = 5) {
  const out = []
  const walk = async (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const hits = entries.filter((e) => e.isFile() && /^plan\.side\d+\.json$/.test(e.name))
    if (hits.length) {
      for (const f of hits) out.push(join(dir, f.name))
      return // run 目录：不再往下（game-*/ 里没有 plan.side*.json）
    }
    for (const e of entries) {
      if (e.isDirectory()) await walk(join(dir, e.name), depth + 1)
    }
  }
  for (const root of await battleRoots(datasetDir)) await walk(root, 0)
  return out
}

/** run 归档的**命名**根（与 build-manifest.mjs 的 NAMED_BATTLE_ROOTS 同源） */
const NAMED_BATTLE_ROOTS = ["battles", "batches"]
/** 内容发现额外 run 根时要跳过的子目录（与 build-manifest.mjs 的 BATTLE_ROOT_SKIP 同源） */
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

/** 目录里（≤4 层）是否有含 plan.side*.json 的 run 目录；命中即剪枝（跳过 game-*） */
async function hasRunDir(dir, maxDepth = 4, depth = 0) {
  if (depth > maxDepth) return false
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return false
  }
  if (entries.some((e) => e.isFile() && /^plan\.side\d+\.json$/.test(e.name))) return true
  for (const e of entries) {
    if (e.isDirectory() && !e.name.startsWith("game-") && (await hasRunDir(join(dir, e.name), maxDepth, depth + 1))) return true
  }
  return false
}

/** run 归档根：命名根 + 内容发现（`plans/` 一类树归档不进扫描面） */
async function battleRoots(datasetDir) {
  const named = NAMED_BATTLE_ROOTS.map((n) => join(datasetDir, n)).filter((d) => existsSync(d))
  let entries
  try {
    entries = await readdir(datasetDir, { withFileTypes: true })
  } catch {
    return named
  }
  const extra = []
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith("_") || e.name.startsWith("game-") || BATTLE_ROOT_SKIP.has(e.name)) continue
    const dir = join(datasetDir, e.name)
    if (await hasRunDir(dir)) extra.push(dir)
  }
  return [...named, ...extra]
}

/** plans 下的全部 .json（递归；保鲜只看 mtime，不判别是不是树）
 *
 * `rootAnchored`（内容探针形态：plans 根 = 数据集目录本身）时必须剪枝，否则会把
 * 每局归档（`game-*` 下的 `plan_trace.json` / `game_state_log.json`，实测一个数据集
 * 就有一万七千份）也逐个 stat 一遍——判据是「有没有可能变化」，这些目录里的变化
 * 由重建时的扫描器负责，不该挂到每次保鲜判定上。剪枝名单与 build-manifest 的
 * `CONTENT_PROBE_SKIP`（`_` 前缀 / `game-` 前缀 / `BATTLE_ROOT_SKIP`）逐字一致。
 */
async function listPlanFiles(plansDir, maxDepth = 4, { rootAnchored = false } = {}) {
  const out = []
  const walk = async (dir, depth) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (rootAnchored && (e.name.startsWith("_") || e.name.startsWith("game-") || BATTLE_ROOT_SKIP.has(e.name))) continue
        await walk(join(dir, e.name), depth + 1)
      } else if (e.isFile() && ANY_JSON_RE.test(e.name)) out.push(join(dir, e.name))
    }
  }
  await walk(plansDir, 0)
  return out
}

/**
 * 产物侧最新 mtime。这是保鲜判定的唯一 I/O 大头，故带记忆（默认 5 分钟）。
 *
 * 为什么 TTL 从 5 秒提到 5 分钟（2026-11）：语料里有 29,872 份 `plan.side*.json`、
 * 十几万个文件（`tournament-v40-flash-r4-20261105` 一个数据集就 13,700 个 run），
 * 一次全树遍历在这台机械盘上超过 2 分钟。保鲜判定默认每 60 秒跑一轮，
 * 5 秒的缓存等于让磁盘持续满负荷、状态长期停在 `checking: true`。
 *
 * 代价是「新产物出现」最多晚 5 分钟被自动发现；要看最新一批，点页面上的刷新或重启服务
 * 即可（`manifest.json` 请求本身不阻塞）。需要更快发现就把这个值调小：
 * `PLAN_VIEWER_MTIME_TTL_MS`。
 */
const MTIME_TTL_MS = Number(process.env.PLAN_VIEWER_MTIME_TTL_MS ?? 300000)
let mtimeCache = { at: 0, value: 0 }
async function newestArtifactMtime() {
  const now = Date.now()
  if (now - mtimeCache.at < MTIME_TTL_MS) return mtimeCache.value
  const value = await walkNewestArtifactMtime()
  mtimeCache = { at: now, value }
  return value
}

/** 真正走盘的那一半（只看 plans/*.json、plan.side*.json、portfolio.json、ratings 与 deck-labels） */
async function walkNewestArtifactMtime() {
  let newest = 0
  const touch = async (p) => {
    try {
      const s = await stat(p)
      if (s.mtimeMs > newest) newest = s.mtimeMs
    } catch {
      /* 忽略缺失 */
    }
  }
  for (const ds of await listDatasetRoots()) {
    const dsDir = ds.dir
    if (ds.layout === "v3") {
      await touch(join(dsDir, "comparison.json"))
      await touch(join(dsDir, "result-summary.json"))
      await touch(join(dsDir, "analysis", "postfreeze-trajectory.json"))
      const outDir = join(dsDir, "out")
      const armBase = existsSync(outDir) ? outDir : dsDir
      await touch(join(armBase, "training-summary.json"))
      let outEntries = []
      try {
        outEntries = await readdir(armBase, { withFileTypes: true })
      } catch {
        outEntries = []
      }
      for (const e of outEntries) {
        if (!e.isDirectory()) continue
        if (/^checkpoint-(r|g)\d+\.json$/.test(e.name)) continue
        await touch(join(armBase, e.name, "training-summary.json"))
        let armFiles = []
        try {
          armFiles = await readdir(join(armBase, e.name), { withFileTypes: true })
        } catch {
          armFiles = []
        }
        for (const f of armFiles) {
          if (f.isFile() && /^checkpoint-(r|g)\d+\.json$/.test(f.name)) await touch(join(armBase, e.name, f.name))
        }
      }
      for (const f of outEntries) {
        if (f.isFile() && /^checkpoint-(r|g)\d+\.json$/.test(f.name)) await touch(join(armBase, f.name))
      }
      continue
    }
    // plans 布局：递归摸一遍 mtime 即可（图标资产的重建由 manifest mtime 触发）。
    // 内容探针形态（plansRoot === "."）的根就是数据集目录本身，走剪枝版遍历。
    const plansDir = ds.plansRoot === "." ? dsDir : join(dsDir, "plans")
    for (const p of await listPlanFiles(plansDir, 4, { rootAnchored: ds.plansRoot === "." })) await touch(p)
    const portfolios = join(dsDir, "portfolios")
    let models
    try {
      models = await readdir(portfolios, { withFileTypes: true })
    } catch {
      models = [] // 没有 portfolios 目录（plans / battles 布局）：后面统一摸 battles + deck-labels
    }
    for (const model of models) {
      if (!model.isDirectory()) continue
      let versions
      try {
        versions = await readdir(join(portfolios, model.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const ver of versions) {
        if (!ver.isDirectory()) continue
        let units
        try {
          units = await readdir(join(portfolios, model.name, ver.name), { withFileTypes: true })
        } catch {
          continue
        }
        for (const unit of units) {
          if (!unit.isDirectory()) continue
          const unitDir = join(portfolios, model.name, ver.name, unit.name)
          await touch(join(unitDir, "portfolio.json"))
          const plansDir = join(unitDir, "plans")
          let files
          try {
            files = await readdir(plansDir, { withFileTypes: true })
          } catch {
            continue
          }
          for (const f of files) {
            if (f.isFile() && PLAN_FILE_RE.test(f.name)) await touch(join(plansDir, f.name))
          }
        }
      }
    }
    for (const p of await listBattlePlans(dsDir)) await touch(p)
    await touch(join(dsDir, "deck-labels.json"))
    // 嵌套实验根（<ds>/<child>/…）：牌组标签与评分常挂在**父目录**上，一并摸
    await touch(join(dsDir, "..", "deck-labels.json"))
    await touch(join(dsDir, "ratings", "by-model", "ratings.json"))
    await touch(join(dsDir, "ratings", "by-model-deck", "ratings.json"))
    await touch(join(dsDir, "ratings", "by-model", "ratings-history.json"))
  }
  return newest
}

/** 索引是否需要重建：缺失 / 产物更新 / 数据集集合变化 / 统计产物缺失 */
async function indexStale() {
  if (!existsSync(MANIFEST_FILE)) return "索引不存在"
  let manifestMtime
  try {
    manifestMtime = (await stat(MANIFEST_FILE)).mtimeMs
  } catch {
    return "索引不可读"
  }
  const datasets = (await listDatasets()).sort()
  let manifest
  try {
    manifest = JSON.parse(await readFile(MANIFEST_FILE, "utf-8"))
    // 比对基准取**发现清单**（`discovery.indexed`）而不是建树清单（`datasets`）：
    // 两者正常情况下等长，但某个目录「被发现了却扫不出树」时（`scanDataset` 返回 null）
    // 只有发现清单还留着它——拿建树清单当基准会让这一条永远不相等 ⇒ 每轮判定都重建。
    const known = (
      manifest.discovery?.indexed ? manifest.discovery.indexed.map((d) => d.name) : (manifest.datasets ?? []).map((d) => d.id)
    ).sort()
    if (JSON.stringify(known) !== JSON.stringify(datasets)) return "数据集集合变化"
  } catch {
    return "索引损坏"
  }
  // ── 「出现了索引从未见过的顶层目录」（2026-10-13 补）────────────────────────
  // 现场：`offpolicy-reflect-probe-20261011` 的树裸放在 `control/run1/` 这类目录里、
  // 全树没有 `plans/`，命名探针判不出来 ⇒ **索引连它存在都不知道**，于是「产物比索引新」
  // 也永远不成立，那个目录就静默地不在侧栏里。这里用一个廉价判据兜住这一类：
  // 索引自述（`manifest.discovery`，三态全收）里没有的顶层目录 ⇒ 立刻判过期，
  // 交给重建去跑真正的发现（内容探针 + 人工裁定表），重建完 `discovery` 就有了它。
  // 成本：一次 `readdir(output/)`（几十项）+ 一次 manifest 解析。
  const discoveryTop = manifestTopLevelIds(manifest)
  if (discoveryTop === null) return "索引缺发现面自述（旧索引，需重建一次）"
  const actualTop = (await readdir(ROOT, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && e.name !== "node_modules")
    .map((e) => e.name)
  const unseen = actualTop.filter((n) => !discoveryTop.has(n))
  if (unseen.length) return `出现索引未见过的顶层目录（${unseen.join(", ")}）`
  // 查看器源码（build-manifest / viewer.js / viewer.css / index.html）比索引新 ⇒
  // 索引与 `_viewer/` 里的副本都是旧的。这条要在产物 mtime 之前判：改完源码不必
  // 手动重建，也免得为了一个 viewer.js 改动先走一遍几万次随机读。
  for (const f of VIEWER_SOURCE_FILES) {
    const m = await stat(f).catch(() => null)
    if (m && m.mtimeMs > manifestMtime + 1) return "查看器源码比索引新"
  }
  const newest = await newestArtifactMtime()
  if (newest > manifestMtime + 1) return "产物比索引新"
  if (!existsSync(STATS_FILE)) {
    // 桥接明确失败（如 gnx 缺失）时不反复重试：页面按「统计不可用」展示
    if (manifest?.stats?.ok === false) return null
    return "统计产物缺失"
  }
  // 判据源码改过（mtime 比统计产物新）⇒ 旧统计是旧判据算的，重算一次；
  // 内容变了而 mtime 没变（极端）由桥接的判据指纹兜底（一次性全量重算）。
  try {
    const statsMtime = (await stat(STATS_FILE)).mtimeMs
    for (const f of JUDGEMENT_FILES) {
      const m = await stat(f).catch(() => null)
      if (m && m.mtimeMs > statsMtime + 1) return "判据源文件比统计新"
    }
  } catch {
    /* 统计产物读不到：下一轮请求会走「统计产物缺失」分支 */
  }
  // 脚本台账（option sequences P1/P2）：产物缺失 / 判据源文件比产物新 ⇒ 索引过期。
  // 桥接明确失败或 `--no-ledger`（ok === false）时不反复重试：页面按「台账不可用」展示。
  if (manifest?.scriptLedger?.ok === false) return null
  if (!existsSync(LEDGER_FILE)) return "脚本台账产物缺失"
  try {
    const ledgerMtime = (await stat(LEDGER_FILE)).mtimeMs
    for (const f of LEDGER_JUDGEMENT_FILES) {
      const m = await stat(f).catch(() => null)
      if (m && m.mtimeMs > ledgerMtime + 1) return "脚本台账判据源文件比台账新"
    }
  } catch {
    /* 台账产物读不到：下一轮请求会走「台账产物缺失」分支 */
  }
  return null
}

/**
 * 重建的**硬超时**。没有它，一次卡住的 rebuild 会让 `indexRebuild.rebuilding` 永远为 true：
 * 子进程不退出 ⇒ promise 不 resolve ⇒ 保鲜调度永远复用它，页面永远拿到旧索引，
 * 而且日志里只有「重建索引…」一行、没有下文（现场：2026-11 新加的巨型锦标赛数据集
 * 在冷缓存 + 杀软首扫下跑了 30 分钟以上）。
 *
 * 默认 30 分钟：本机一次全量重建（89 个数据集 / 约 4850 棵树，2026-11-10 实测）约 19 分钟，
 * 15 分钟会让每次自动重建都被误杀。产物树更大时用环境变量放宽。
 *
 * 超时后**杀整棵进程树**（build-manifest 会 spawnSync gnx 跑统计/台账，只杀父进程会留下
 * 孙进程继续占用磁盘），并把这个失败写进 `index-status.json`，让页面与日志都能看到原因。
 */
const REBUILD_TIMEOUT_MS = Number(process.env.PLAN_VIEWER_REBUILD_TIMEOUT_MS ?? 30 * 60 * 1000)

/** 杀掉子进程及其子孙（Windows 用 taskkill /T，POSIX 用 SIGKILL） */
function killProcessTree(child) {
  if (!child?.pid) return
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    } else {
      child.kill("SIGKILL")
    }
  } catch {
    /* 进程可能已经退出；忽略 */
  }
}

let rebuildInFlight = null
function rebuildIndex(reason) {
  if (rebuildInFlight) return rebuildInFlight
  console.log(`[plan-tree-viewer] ${reason} → 重建索引…`)
  const t0 = Date.now()
  rebuildInFlight = new Promise((res) => {
    const p = spawn(process.execPath, [BUILD_SCRIPT, "--root", ROOT], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      console.error(`[plan-tree-viewer] 索引重建超过 ${Math.round(REBUILD_TIMEOUT_MS / 1000)}s，杀掉进程树并放弃这一轮`)
      killProcessTree(p)
    }, REBUILD_TIMEOUT_MS)
    if (timer.unref) timer.unref()
    p.stdout.on("data", (d) => (out += d))
    p.stderr.on("data", (d) => (out += d))
    p.on("error", (err) => {
      clearTimeout(timer)
      rebuildInFlight = null
      console.error(`[plan-tree-viewer] 索引重建无法启动：${err?.message ?? err}`)
      res(false)
    })
    p.on("close", (code) => {
      clearTimeout(timer)
      rebuildInFlight = null
      const tail = out.trim().split("\n").slice(-6).join("\n")
      if (code === 0) {
        const n = out.match(/·\s*(\d+)\s*棵树/g)?.reduce((a, m) => a + Number(m.replace(/\D/g, "")), 0)
        console.log(`[plan-tree-viewer] 索引已重建（${Date.now() - t0}ms${n ? `，共 ${n} 棵树` : ""}）`)
        const statsLine = out.split("\n").find((l) => l.includes("冗余统计") || l.includes("冗余统计不可用"))
        if (statsLine) console.log(statsLine.trim())
        const ledgerLine = out.split("\n").find((l) => l.includes("脚本台账"))
        if (ledgerLine) console.log(ledgerLine.trim())
        indexRebuildError = null
      } else {
        indexRebuildError = timedOut
          ? `重建超时（>${Math.round(REBUILD_TIMEOUT_MS / 1000)}s，已杀进程树）。产物树过大或首扫过慢时属预期：调大 PLAN_VIEWER_REBUILD_TIMEOUT_MS，或先把 datasets.config.json 的 exclude 补上。`
          : `重建失败（exit ${code}）`
        console.error(`[plan-tree-viewer] 索引重建失败（exit ${code}）：\n${tail}`)
      }
      res(code === 0)
    })
  })
  return rebuildInFlight
}

/* ── 索引保鲜调度 ──────────────────────────────────────────────────────────
   判定「索引是否过期」本身就要走一遍 output/ 的产物树（plans/*.json、
   plan.side*.json、portfolio.json、ratings…）。在机械盘上这是一次几万次的
   随机读：实测预热约 2.5s，冷缓存更久，而重建一次要几分钟。

   所以判定**不能待在启动路径或请求路径上**：
   - 启动：先打印地址、开浏览器，保鲜丢后台（用户 2s 内看到页面）；
   - 请求：manifest.json 一律立即返回当前索引，不 await 任何盘上工作；
   - 判定与重建各自串行（同时最多一个）并加最小间隔，免得前端 15s 轮询
     把慢盘打满；真过期时后台重建一次，下一轮轮询就拿到新索引。
   ───────────────────────────────────────────────────────────────────────── */
const INDEX_CHECK_MIN_INTERVAL_MS = Number(process.env.PLAN_VIEWER_INDEX_TTL_MS ?? 60000)
let lastIndexCheckAt = 0
let indexCheckInFlight = null
let indexRebuild = { rebuilding: false, reason: null, startedAt: 0, finishedAt: 0, ok: null }
/** 上一轮重建/保鲜的失败原因（成功即清空）。页面与 `/index-status.json` 直接读它。 */
let indexRebuildError = null

/** 前端轮询用的保鲜状态（纯内存，零 I/O） */
function indexStatus() {
  return {
    autoIndex: AUTO_INDEX,
    checking: Boolean(indexCheckInFlight),
    rebuilding: indexRebuild.rebuilding,
    reason: indexRebuild.reason,
    startedAt: indexRebuild.startedAt,
    finishedAt: indexRebuild.finishedAt,
    ok: indexRebuild.ok,
    error: indexRebuildError,
    timeoutMs: REBUILD_TIMEOUT_MS,
    minIntervalMs: INDEX_CHECK_MIN_INTERVAL_MS,
  }
}

/**
 * 后台保鲜：判定过期就重建。force 用于启动时那一次（跳过最小间隔）。
 * 同一时刻只有一个判定/重建在跑；重复调用复用同一个 promise。
 */
function ensureFreshIndex({ force = false } = {}) {
  if (!AUTO_INDEX) return Promise.resolve(null)
  if (indexCheckInFlight) return indexCheckInFlight
  const now = Date.now()
  if (!force && now - lastIndexCheckAt < INDEX_CHECK_MIN_INTERVAL_MS) return Promise.resolve(null)
  lastIndexCheckAt = now
  indexCheckInFlight = (async () => {
    try {
      const reason = await indexStale()
      if (!reason) return null
      indexRebuild = { rebuilding: true, reason, startedAt: Date.now(), finishedAt: 0, ok: null }
      const ok = await rebuildIndex(reason)
      indexRebuild = { rebuilding: false, reason: null, startedAt: 0, finishedAt: Date.now(), ok }
      return reason
    } catch (err) {
      console.error("[plan-tree-viewer] 索引保鲜失败：" + (err?.message ?? err))
      indexRebuildError = `保鲜判定/重建异常：${err?.message ?? err}`
      indexRebuild = { ...indexRebuild, rebuilding: false }
      return null
    } finally {
      indexCheckInFlight = null
    }
  })()
  return indexCheckInFlight
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost")
    let pathname = decodeURIComponent(url.pathname)
    // 根路径重定向到 /_viewer/（而不是 rewrite）：文档 URL 必须停在 /_viewer/，
    // 否则页面里的相对路径（./manifest.json、../<relPath>）会解析到错误的层级。
    if (pathname === "/" || pathname === "") {
      res.writeHead(302, { location: `${VIEWER_PREFIX}/` })
      res.end()
      return
    }

    // 保鲜（索引状态）查询：纯内存，不碰盘。
    if (pathname === `${VIEWER_PREFIX}/index-status.json`) {
      send(res, 200, JSON.stringify(indexStatus()), "application/json; charset=utf-8")
      return
    }

    // 索引过期不再阻塞这次请求：先照常发当前索引，判定与重建交给后台（见
    // ensureFreshIndex）。慢盘上一轮判定要走几万次随机读，挂请求路径上会让
    // 页面卡住；后台跑完由前端下一轮轮询（15s）拿到新索引。
    //
    // 例外：索引**根本不存在**时无物可发，这一次只能等（冷启动唯一会等待的
    // 情形，与旧行为一致）；索引已在，则一律立即返回。
    if (AUTO_INDEX && pathname === `${VIEWER_PREFIX}/manifest.json`) {
      if (existsSync(MANIFEST_FILE)) void ensureFreshIndex()
      else await ensureFreshIndex({ force: true })
    }

    // 路径穿越防护：解析后必须仍在 ROOT 内
    const target = resolve(ROOT, `.${normalize(pathname)}`)
    if (target !== ROOT && !target.startsWith(ROOT + sep)) {
      send(res, 403, "403 forbidden")
      return
    }

    let filePath = target
    if (existsSync(filePath) && (await stat(filePath)).isDirectory()) filePath = join(filePath, "index.html")
    if (!existsSync(filePath)) {
      send(res, 404, `404 not found: ${pathname}`)
      return
    }
    const body = await readFile(filePath)
    send(res, 200, body, MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream")
  } catch (err) {
    send(res, 500, `500 ${err?.message ?? err}`)
  }
})

const startServer = () => server.listen(PORT, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${PORT}${VIEWER_PREFIX}/`
  console.log(`[plan-tree-viewer] 根目录 ${ROOT}`)
  console.log(
    `[plan-tree-viewer] 索引自动保鲜 ${AUTO_INDEX ? "开（后台判定 + 重建；页面立即可用，产物更新后一轮轮询内生效）" : "关（--no-auto-index）"}`,
  )
  if (!AUTO_INDEX && !existsSync(MANIFEST_FILE)) {
    console.warn("[plan-tree-viewer] 未找到 _viewer/manifest.json —— 先运行：")
    console.warn("  node scripts/plan-tree-viewer/build-manifest.mjs")
  }
  console.log(`[plan-tree-viewer] 打开 ${url}`)
  if (OPEN) {
    const cmd = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]]
    try {
      spawn(cmd[0], cmd[1], { stdio: "ignore", detached: true }).unref()
    } catch {
      /* 打不开浏览器不是错误 */
    }
  }
  // 保鲜丢后台：启动不再被「判定 + 重建」挡住（慢盘上那是几分钟）。
  if (AUTO_INDEX) {
    void ensureFreshIndex({ force: true }).then((reason) => {
      if (!reason) console.log("[plan-tree-viewer] 索引已是最新")
    })
  }
})

// 被 smoke.mjs import 时只取发现判据做交叉核对（`probeRoot` / `listDatasetRoots`），不起监听
if (IS_MAIN) startServer()
