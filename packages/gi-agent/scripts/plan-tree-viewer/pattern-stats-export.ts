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
 * pattern-stats-export.ts — 把 pattern-stats.ts 的冗余模式统计桥接给
 * plan-tree-viewer 的零依赖 .mjs 管线（设计文档
 * docs/plans/2026-09-11-pattern-stats-and-compression-prompt.md §2.1）。
 *
 * 判据**唯一来源**是 `src/runtime/plan-oneshot/pattern-stats.ts` 的
 * `collectPlanPatternStats(plan)`：本脚本只做「读 manifest 的树清单 → 逐棵树
 * 调纯函数 → 落 JSON」，不含任何判据逻辑。viewer 侧（.mjs / 浏览器）只消费
 * 产物，不得重写判据。
 *
 * 用法（packages/gi-agent 目录内；由 build-manifest.mjs 自动调用）：
 *   pnpm exec gnx scripts/plan-tree-viewer/pattern-stats-export.ts \
 *     --manifest output/_viewer/manifest.json \
 *     --root output \
 *     --out output/_viewer/pattern-stats.json \
 *     [--prev output/_viewer/pattern-stats.json]   # 增量：mtime+size 未变的树直接复用
 *     [--quiet]
 *
 * 输出（PlanTreePatternStatsV1）：
 *   { version, generatedAt, source:{manifest,manifestGeneratedAt,root,trees,computed,reused,failed},
 *     trees: { "<manifest tree.key>": { relPath, planId, mtimeMs, size, compact, stats } } }
 *   - `stats`   = collectPlanPatternStats 原样输出（全量，含 issues 英文文案）
 *   - `compact` = 供 build-manifest 合并进 manifest.json 的瘦身视图（有上限截断）
 *
 * 增量语义：`--prev` 指向上一次的产物；同一 (relPath, mtimeMs, size) 的树直接
 * 搬运旧 stats，只有新增 / 改动的树才真正调用纯函数。全量重算 132 棵树约
 * 一台机器的亚秒级（collectPlanPatternStats 是 O(规则数)），增量主要为「跑完
 * 一代只重算那一棵」服务。
 *
 * **判据指纹**：产物里带 `source.judgement` = sha256(判据源码文件 + 本脚本) 前 12 位。
 * 一旦 pattern-stats.ts / rule-key.ts（或本桥接的 compact 形状）变了，指纹即变，
 * `--prev` 的增量缓存整批作废、全量重算——避免「判据改了但树没改」时复用旧判据。
 * serve.mjs 侧另有一条 mtime 判据：判据源文件比统计产物新 ⇒ 视为索引过期。
 *
 * 授权边界：只读 manifest 与 plan JSON、只写 --out。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { collectPlanPatternStats } from "../../src/runtime/plan-oneshot/pattern-stats.js"
import type { PlanPatternStats } from "../../src/runtime/plan-oneshot/pattern-stats.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"

/**
 * 判据指纹的输入文件（相对本脚本）：判据本体 + 它唯一的本地依赖（ruleRef 口径）
 * + 本脚本自身（compact 形状/上限变了也要作废缓存）。
 */
const JUDGEMENT_FILES = [
  "../../src/runtime/plan-oneshot/pattern-stats.ts",
  "../../src/runtime/plan-oneshot/rule-key.ts",
  "./pattern-stats-export.ts",
]

/** sha256(判据源码 + 桥接脚本) 前 12 位十六进制；读不到的文件按 "missing:<rel>" 计入 */
export function judgementFingerprint(): string {
  const h = createHash("sha256")
  for (const rel of JUDGEMENT_FILES) {
    try {
      h.update(readFileSync(fileURLToPath(new URL(rel, import.meta.url))))
    } catch {
      h.update(`missing:${rel}`)
    }
  }
  return h.digest("hex").slice(0, 12)
}

/* ─────────────────────────── 参数 ─────────────────────────── */

interface Args {
  manifest: string
  root: string
  out: string
  prev: string | null
  quiet: boolean
}

function parseArgs(argv: string[]): Args {
  const out: Args = { manifest: "", root: "output", out: "", prev: null, quiet: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--manifest") out.manifest = argv[++i] ?? ""
    else if (a === "--root") out.root = argv[++i] ?? "output"
    else if (a === "--out") out.out = argv[++i] ?? ""
    else if (a === "--prev") out.prev = argv[++i] ?? null
    else if (a === "--no-prev") out.prev = null
    else if (a === "--quiet") out.quiet = true
    else if (a === "--help" || a === "-h") {
      console.log(
        "usage: pnpm exec gnx scripts/plan-tree-viewer/pattern-stats-export.ts --manifest <manifest.json> --root <output> --out <pattern-stats.json> [--prev <pattern-stats.json>] [--quiet]",
      )
      process.exit(0)
    } else {
      throw new Error(`未知参数：${a}`)
    }
  }
  if (out.manifest === "" || out.out === "") throw new Error("必须给 --manifest 与 --out")
  out.manifest = resolve(out.manifest)
  out.root = resolve(out.root)
  out.out = resolve(out.out)
  if (out.prev !== null) out.prev = resolve(out.prev)
  return out
}

/* ─────────────────── compact 视图（瘦身进 manifest） ─────────────────── */

/** manifest 里每个家族最多列几个 ruleRef（超出只留计数，避免索引膨胀） */
export const CLONE_TOP_REF_CAP = 8
/** manifest 里最多列几个 hoist 候选组 */
export const HOIST_TOP = 3
/** 每个 hoist 候选组最多列几个 ruleRef */
export const HOIST_REF_CAP = 8

/** build-manifest 合并进 manifest.json 的每棵树统计（viewer 只读这份） */
export interface CompactPatternStats {
  rules: number
  crossScopeGroups: number
  crossScopeExtra: number
  crossScopeHoist: number
  subsetPairs: number
  cloneFamilies: number
  cloneCoveredRules: number
  cloneMaxSize: number
  cloneTop: Array<{ size: number; ruleRefs: string[]; moreRefs: number; slots: string[] }>
  hoistTop: string[][]
  hoistMore: number
  idSkillDefId: number
  idHasCard: number
  soleTotalGE1: number
  doubleDice: number
  mulliganBoilerplate: number
  reasonChars: number
  charsPerRule: number
  reasonShareOfBytes: number
}

const round = (v: number, digits: number): number => {
  const f = 10 ** digits
  return Math.round(v * f) / f
}

/** PlanPatternStats（全量）→ CompactPatternStats（manifest 用瘦身视图） */
export function compactPatternStats(s: PlanPatternStats): CompactPatternStats {
  return {
    rules: s.totalRules,
    crossScopeGroups: s.crossScopeDup.groups,
    crossScopeExtra: s.crossScopeDup.extraInstances,
    crossScopeHoist: s.crossScopeDup.hoistCandidates.length,
    // subsetPairs 是 2026-09-11 之后的增量字段；旧产物无此键时按 0 兼容
    subsetPairs: s.subsetPairs?.count ?? 0,
    cloneFamilies: s.cloneFamilies.count,
    cloneCoveredRules: s.cloneFamilies.coveredRules,
    cloneMaxSize: s.cloneFamilies.maxSize,
    cloneTop: s.cloneFamilies.top.map((f) => ({
      size: f.size,
      ruleRefs: f.ruleRefs.slice(0, CLONE_TOP_REF_CAP),
      moreRefs: Math.max(0, f.ruleRefs.length - CLONE_TOP_REF_CAP),
      slots: f.slots,
    })),
    hoistTop: s.crossScopeDup.hoistCandidates.slice(0, HOIST_TOP).map((g) => g.slice(0, HOIST_REF_CAP)),
    hoistMore: Math.max(0, s.crossScopeDup.hoistCandidates.length - HOIST_TOP),
    idSkillDefId: s.idRedundancy.skillDefId,
    idHasCard: s.idRedundancy.hasCard,
    soleTotalGE1: s.trivialDiceGate.soleTotalGE1,
    doubleDice: s.trivialDiceGate.doubleDice,
    mulliganBoilerplate: s.mulliganBoilerplate,
    reasonChars: s.reason.totalChars,
    charsPerRule: round(s.reason.charsPerRule, 1),
    reasonShareOfBytes: round(s.reason.shareOfPlanBytes, 4),
  }
}

/* ─────────────────────────── 输入 ─────────────────────────── */

interface ManifestTree {
  key: string
  relPath: string
}
interface ManifestDoc {
  version?: string
  generatedAt?: string
  datasets?: Array<{ id?: string; trees?: ManifestTree[] }>
}
interface StatsEntry {
  relPath: string
  planId: string | null
  mtimeMs: number
  size: number
  compact?: CompactPatternStats
  stats?: PlanPatternStats
  error?: string
}
interface StatsDoc {
  version?: string
  source?: { judgement?: string; computed?: number; reused?: number }
  trees?: Record<string, StatsEntry>
}

const readJson = (p: string): unknown => JSON.parse(readFileSync(p, "utf-8"))

/* ─────────────────────────── 主流程 ─────────────────────────── */

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const t0 = Date.now()

  if (!existsSync(args.manifest)) throw new Error(`manifest 不存在：${args.manifest}`)
  const manifest = readJson(args.manifest) as ManifestDoc
  if (manifest.version !== "PlanTreeManifestV1") {
    throw new Error(`manifest.version 期望 PlanTreeManifestV1，实际 ${String(manifest.version)}（先跑 build-manifest.mjs）`)
  }

  // 增量：上一次的产物（同 relPath + 同 mtime + 同 size ⇒ 复用，不读盘不重算）。
  // 判据指纹不一致（判据/桥接源码改过）⇒ 整批作废，避免复用旧判据的结果。
  const judgement = judgementFingerprint()
  let prevTrees: Record<string, StatsEntry> = {}
  if (args.prev !== null && existsSync(args.prev)) {
    try {
      const prevDoc = readJson(args.prev) as StatsDoc
      if (prevDoc?.source?.judgement === judgement) {
        prevTrees = prevDoc.trees ?? {}
      } else if (!args.quiet) {
        console.log(
          `[pattern-stats-export] 判据指纹变化（${prevDoc?.source?.judgement ?? "无"} → ${judgement}）→ 忽略增量缓存，全量重算`,
        )
      }
    } catch {
      prevTrees = {}
    }
  }

  const trees: Record<string, StatsEntry> = {}
  let computed = 0
  let reused = 0
  let failed = 0

  for (const ds of manifest.datasets ?? []) {
    for (const tree of ds.trees ?? []) {
      if (typeof tree?.key !== "string" || typeof tree?.relPath !== "string") continue
      const abs = resolve(args.root, tree.relPath)
      let mtimeMs = 0
      let size = 0
      try {
        const st = statSync(abs)
        mtimeMs = Math.round(st.mtimeMs)
        size = st.size
      } catch {
        trees[tree.key] = { relPath: tree.relPath, planId: null, mtimeMs: 0, size: 0, error: "plan 文件缺失" }
        failed++
        continue
      }

      const prev = prevTrees[tree.key]
      if (prev && prev.relPath === tree.relPath && prev.mtimeMs === mtimeMs && prev.size === size && prev.stats && prev.compact) {
        trees[tree.key] = prev
        reused++
        continue
      }

      try {
        const plan = readJson(abs) as GamePlanV1
        const stats = collectPlanPatternStats(plan)
        trees[tree.key] = {
          relPath: tree.relPath,
          planId: (plan as { planId?: string }).planId ?? null,
          mtimeMs,
          size,
          compact: compactPatternStats(stats),
          stats,
        }
        computed++
      } catch (err) {
        trees[tree.key] = {
          relPath: tree.relPath,
          planId: null,
          mtimeMs,
          size,
          error: err instanceof Error ? err.message : String(err),
        }
        failed++
      }
    }
  }

  const doc = {
    version: "PlanTreePatternStatsV1",
    generatedAt: new Date().toISOString(),
    source: {
      manifest: args.manifest,
      manifestGeneratedAt: manifest.generatedAt ?? null,
      root: args.root,
      judgement,
      judgementFiles: JUDGEMENT_FILES,
      trees: Object.keys(trees).length,
      computed,
      reused,
      failed,
    },
    trees,
  }

  mkdirSync(dirname(args.out), { recursive: true })
  writeFileSync(args.out, `${JSON.stringify(doc)}\n`, "utf-8")

  if (!args.quiet) {
    console.log(
      `[pattern-stats-export] ${Object.keys(trees).length} 棵树（重算 ${computed} / 复用 ${reused} / 失败 ${failed}）→ ${args.out}（${Date.now() - t0}ms）`,
    )
  }
  // 单棵树失败不算整体失败：manifest 侧按 stats 缺失展示，下一次请求会重试
  process.exit(0)
}

main()
