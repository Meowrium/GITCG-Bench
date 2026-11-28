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
 * chain-stats 的 run 目录读取层（与 chain-stats.ts 的纯计算分离，便于单测）。
 *
 * 读入（**只读**，不写任何文件）：
 * - `plan.side<N>.json`（单树；portfolio 模式下 = 归档的 **general** 树）；
 * - `portfolio.side<N>.json`（存在即 portfolio 模式：sidecar = manifest 字段 + portfolioId +
 *   resolved（各层 planId）+ routing，见 batch-runner 归档代码）；
 * - `summary.json` / `summary.side1.json`（缺 = 降级为逐局 trace 计数 + warning）；
 * - `game-<NNNN>` 子目录里的 `plan_trace.json`（side 0）/ `plan_trace.side1.json`（side 1）。
 *
 * **portfolio 形态实测**（batch-runner.runBatchImpl + 真实 run 目录）：run 目录只归档
 * general 树（`plan.side0.json`），**不拷贝各 single 树**；sidecar 的 manifest 字段
 * （`generalPlan` / `singles[].planRef`）是**相对原 manifest 目录**的路径，在 run 目录里是悬空的。
 * 故 single 树按以下顺序解析（命中即止，planId 校验优先）：
 *   ① run 目录内 `join(runDir, planRef)` / `join(runDir, basename(planRef))`；
 *   ② 各祖先目录（自最高层向下）内的同名引用；
 *   ③ 各祖先目录子树内的**有界搜索**（跳过通往 runDir 的分支与 game-<NNNN> / node_modules/.git，
 *      预算 SEARCH_MAX_ENTRIES 个目录项）按 basename 收集候选，逐候选校验 planId。
 *   解析不到的层进 `unresolvedSingles` + warning（不阻断——静态链模型少了该层而已）。
 *
 * 读取口径与 cli/evidence-extract.ts 一致：文件缺失/解析失败按局跳过并记 warning，
 * 不静默当作零（`unreadable` 明细进 warnings）；trace 只取计数视图（lean 兼容，
 * 不读 stateSignature / sigHash）。
 */

import { readdir, readFile, stat } from "node:fs/promises"
import type { Dirent } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { formatRuleKey } from "../rule-key.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import type {
  ChainStatsPortfolioTree,
  ChainStatsRouting,
  ChainStatsUnresolvedLayer,
  ChainSummaryLike,
  ChainTraceEntry,
} from "../chain-stats.js"

/** 单局 trace 的计数视图 */
export interface ChainStatsGameTrace {
  game: string
  planId: string | null
  entries: ChainTraceEntry[]
}

/** 单树 run 目录读取结果（v1 路径；`mode` 判别键） */
export interface ChainStatsRunInput {
  mode: "single"
  runDir: string
  side: 0 | 1
  plan: GamePlanV1
  planPath: string
  summary: ChainSummaryLike | null
  summaryPath: string | null
  gameTraces: ChainStatsGameTrace[]
  warnings: string[]
}

/** portfolio（两层组合）run 目录读取结果 */
export interface ChainStatsPortfolioRunInput {
  mode: "portfolio"
  runDir: string
  side: 0 | 1
  /** 归档的 general 树（= `plan.side<N>.json`；组合链的公共层） */
  plan: GamePlanV1
  planPath: string
  portfolioId: string | null
  /** 本 run 的路由（sidecar `routing`；缺省回落 trace meta） */
  routing: ChainStatsRouting
  /** 各层树（general 在前，singles 按 manifest 顺序；解析不到的层不在内） */
  trees: ChainStatsPortfolioTree[]
  /** planRef 不可解析的 single 层 */
  unresolvedSingles: ChainStatsUnresolvedLayer[]
  summary: ChainSummaryLike | null
  summaryPath: string | null
  gameTraces: ChainStatsGameTrace[]
  warnings: string[]
}

export type ChainStatsRunResult = ChainStatsRunInput | ChainStatsPortfolioRunInput

/** 计划的执行侧 trace 文件名（与 batch-runner 落盘口径一致） */
export function traceFileNameOf(side: 0 | 1): string {
  return side === 0 ? "plan_trace.json" : "plan_trace.side1.json"
}

/**
 * run 目录内的 `game-*` 子目录名（升序）——run 目录解析的**单一来源**：
 * plan:chain-stats / plan:mesh-stats / plan:noop-stats 共用同一枚举口径
 * （skip 非目录、只认 `game-` 前缀、字典序稳定）。
 */
export async function listGameDirs(runDir: string): Promise<string[]> {
  return (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()
}

/** trace 条目 → 计数视图（rule-key 拼键统一走 rule-key.ts；lean 条目不读签名） */
export function entryToChainCounts(e: PlanTraceEntry): ChainTraceEntry {
  return {
    matchedRuleKey: e.matchedRule
      ? formatRuleKey({
        scope: e.matchedRule.scope,
        priority: e.matchedRule.priority,
        phaseId: e.phaseId,
        layer: e.matchedRule.layer,
        layerLabel: e.matchedRule.layerLabel,
      })
      : null,
    thenMiss: e.thenMiss ?? [],
    thenMissAvailability: e.thenMissAvailability ?? [],
    thenMissPreviewFiltered: e.thenMissPreviewFiltered ?? [],
    // P1-5：disabled 子读透传（缺键 = 旧产物/未细分 ⇒ 不落键；链计数的 trace 回落路径同位）
    ...(e.thenMissDisabled !== undefined ? { thenMissDisabled: e.thenMissDisabled } : {}),
    // L1-FIX1：budget 归因透传（缺键 = 旧产物 / 无 budget 段 ⇒ 不落键；trace 回落路径同位）
    ...(e.thenMissBudget !== undefined ? { thenMissBudget: e.thenMissBudget } : {}),
    flagsSet: e.flagsSet ?? [],
  }
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T
  } catch {
    return null
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// ── portfolio sidecar（batch-runner 归档形态）─────────────────────────────

/** `portfolio.side<N>.json` 归档结构（batch-runner 写：manifest 字段 + portfolioId + resolved + routing） */
export interface PortfolioSidecar {
  version?: string
  /** general 计划路径（相对**原 manifest 目录**；run 目录内通常悬空） */
  generalPlan?: string
  singles?: Array<{ opponentDeckCode?: string; label?: string; planRef?: string }>
  lineage?: { generalId?: string; singles?: Record<string, string> }
  portfolioId?: string
  resolved?: {
    generalId?: string
    singles?: Record<string, { opponentDeckCode?: string; planId?: string }>
  }
  /** `general-only` / `single:<label>` */
  routing?: string
}

/** manifest 引用解析的搜索预算（只读；防全仓扫描） */
const SEARCH_MAX_UP = 4
const SEARCH_MAX_DEPTH = 6
/** 跨祖先共享的总预算（目录项 / 目录访问数） */
const SEARCH_MAX_ENTRIES = 60000
const SEARCH_MAX_DIRS = 4000
/** 单个祖先的预算（真实锦标赛布局：顶层祖先需 ~23k 个目录项 / ~1.6k 个目录才能走到 portfolios/…/plans/） */
const SEARCH_MAX_ENTRIES_PER_LEVEL = 40000
/** 单个目录的条目上限：超限视为数据目录（不做递归；portfolio 的 plans 目录不会上万条目） */
const SEARCH_MAX_DIR_ENTRIES = 20000
const SEARCH_MAX_CANDIDATES = 24
const SEARCH_SKIP_DIR_RE = /^(node_modules|\.git|game-\d+)$/

/** sidecar `routing` 字符串 → 结构化路由（未知形态回落 general-only + warning） */
function parseRouting(raw: unknown): ChainStatsRouting | null {
  if (raw === "general-only") return { mode: "general-only" }
  if (typeof raw === "string" && raw.startsWith("single:") && raw.length > "single:".length) {
    return { mode: "single", label: raw.slice("single:".length) }
  }
  return null
}

/** 层键（`single:<label>`） */
function singleLayerKey(label: string): string {
  return `single:${label}`
}

interface RefCandidate {
  path: string
  source: ChainStatsPortfolioTree["source"]
}

/** 祖先链（runDir 起向上 SEARCH_MAX_UP 级；含 runDir 自身） */
function ancestorLevels(runDir: string): string[] {
  const levels: string[] = []
  let cur = runDir
  for (let i = 0; i <= SEARCH_MAX_UP; i++) {
    levels.push(cur)
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return levels
}

/**
 * 在一个祖先目录的子树内做有界搜索：按 basename 收集候选，命中即返回（按计划 id 校验由调用方做）。
 * 跳过 `game-*` / `node_modules` / `.git`；`skipDir` = 通往 runDir 的分支（已在更低层搜过）。
 */
async function searchTree(opts: {
  root: string
  skipDir: string | null
  base: string
  expectedPlanId: string | null
  budget: { entries: number; dirs: number }
  limit: number
  fallback: RefCandidate[]
}): Promise<RefCandidate | null> {
  const { root, skipDir, base, expectedPlanId, budget, limit, fallback } = opts
  const dirs: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  let spent = 0
  while (dirs.length > 0 && budget.entries > 0 && budget.dirs > 0 && spent < limit) {
    const { dir, depth } = dirs.shift()!
    if (dir === skipDir) continue
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    budget.entries -= entries.length
    budget.dirs -= 1
    spent += entries.length
    if (entries.length <= SEARCH_MAX_DIR_ENTRIES && depth < SEARCH_MAX_DEPTH) {
      const subdirs = entries
        .filter((e) => e.isDirectory() && !SEARCH_SKIP_DIR_RE.test(e.name))
        .map((e) => e.name)
        .sort()
      for (const name of subdirs) dirs.push({ dir: join(dir, name), depth: depth + 1 })
    }
    for (const e of entries) {
      if (e.isDirectory() || e.name !== base) continue
      const path = join(dir, e.name)
      if (expectedPlanId === null) return { path, source: "search" }
      const plan = await readJson<GamePlanV1>(path)
      if (plan?.planId === expectedPlanId) return { path, source: "search" }
      if (fallback.length < SEARCH_MAX_CANDIDATES) fallback.push({ path, source: "search" })
    }
  }
  return null
}

/**
 * manifest 引用 → 计划文件路径（命中即止）：
 * ① run 目录内直接命中（source = run-dir / manifest-ref）；
 * ② 祖先目录内直接命中（自最高层向下）；
 * ③ 祖先子树有界搜索（自最低层向上，跳过通往 runDir 的分支）。
 * 计划 id 先校验：直命中里第一个 planId 相符者胜；都不符则取第一个直命中（附 mismatch 标记）。
 */
async function resolvePlanRef(
  runDir: string,
  ref: string,
  expectedPlanId: string | null,
): Promise<{ path: string; source: ChainStatsPortfolioTree["source"]; planId: string | null; planIdMatched: boolean } | null> {
  const base = basename(ref)
  const levels = ancestorLevels(runDir)
  const directPaths: RefCandidate[] = []
  const pushDirect = (path: string, source: ChainStatsPortfolioTree["source"]): void => {
    if (!directPaths.some((c) => c.path === path)) directPaths.push({ path, source })
  }
  pushDirect(join(runDir, ref), "run-dir")
  pushDirect(join(runDir, base), "run-dir")
  for (const level of [...levels].reverse()) {
    if (level === runDir) continue
    pushDirect(join(level, ref), "manifest-ref")
    pushDirect(join(level, base), "manifest-ref")
  }
  const mismatched: Array<{ path: string; source: ChainStatsPortfolioTree["source"]; planId: string | null; planIdMatched: boolean }> = []
  for (const cand of directPaths) {
    if (!await exists(cand.path)) continue
    if (expectedPlanId === null) return { ...cand, planId: null, planIdMatched: false }
    const plan = await readJson<GamePlanV1>(cand.path)
    if (plan?.planId === expectedPlanId) return { ...cand, planId: plan.planId, planIdMatched: true }
    mismatched.push({ ...cand, planId: plan?.planId ?? null, planIdMatched: false })
  }
  // ③ 祖先子树搜索（自最低层向上：优先靠近 run 目录的副本；跳过通往 runDir 的分支）
  const budget = { entries: SEARCH_MAX_ENTRIES, dirs: SEARCH_MAX_DIRS }
  const fallback: RefCandidate[] = []
  for (let i = 0; i < levels.length && budget.entries > 0 && budget.dirs > 0; i++) {
    const hit = await searchTree({
      root: levels[i],
      skipDir: i === 0 ? null : levels[i - 1],
      base,
      expectedPlanId,
      budget,
      limit: Math.min(SEARCH_MAX_ENTRIES_PER_LEVEL, budget.entries),
      fallback,
    })
    if (hit) {
      const plan = await readJson<GamePlanV1>(hit.path)
      return { ...hit, planId: plan?.planId ?? null, planIdMatched: expectedPlanId === null || plan?.planId === expectedPlanId }
    }
  }
  for (const cand of fallback) {
    const plan = await readJson<GamePlanV1>(cand.path)
    mismatched.push({ ...cand, planId: plan?.planId ?? null, planIdMatched: false })
  }
  return mismatched[0] ?? null
}

/** 解析 sidecar 引用的 general 计划（generalPlan；缺失/不可解析 → null） */
async function resolveGeneralRef(
  runDir: string,
  ref: string,
  expectedPlanId: string | null,
  side: 0 | 1,
  warnings: string[],
): Promise<{ path: string; plan: GamePlanV1 } | null> {
  const hit = await resolvePlanRef(runDir, ref, expectedPlanId)
  if (!hit) {
    warnings.push(`portfolio.side${side}.json 的 generalPlan 引用不可解析（${ref}）：general 树回落到 run 目录归档的 plan.side${side}.json`)
    return null
  }
  const plan = await readJson<GamePlanV1>(hit.path)
  if (!plan) {
    warnings.push(`portfolio 的 generalPlan 引用不可读（${hit.path}）：general 树回落到 run 目录归档的 plan.side${side}.json`)
    return null
  }
  if (expectedPlanId !== null && plan.planId !== expectedPlanId) {
    warnings.push(`portfolio generalPlan（${hit.path}）planId=${plan.planId} 与 sidecar resolved.generalId=${expectedPlanId} 不一致（归档副本？以文件为准）`)
  }
  return { path: hit.path, plan }
}

/** 读 run 目录 → 单树计算输入。只读；结构性缺陷（缺 plan、缺 summary 之外的硬缺陷）抛错。 */
async function loadSingleTreeRun(runDirArg: string, side: 0 | 1): Promise<ChainStatsRunInput> {
  const runDir = resolve(runDirArg)
  const warnings: string[] = []
  const planName = `plan.side${side}.json`
  const planPath = join(runDir, planName)
  const plan = await readJson<GamePlanV1>(planPath)
  if (!plan) throw new Error(`run 目录缺 ${planName}（不是 plan:batch 产物？）: ${runDir}`)
  const rest = await loadRunTail(runDir, side, plan, warnings)
  return { mode: "single", runDir, side, plan, planPath, ...rest, warnings }
}

/** 读 run 目录 → portfolio（两层组合）计算输入。general 树不可得时抛错。 */
export async function loadChainStatsPortfolioRun(runDirArg: string, side: 0 | 1): Promise<ChainStatsPortfolioRunInput> {
  const runDir = resolve(runDirArg)
  const warnings: string[] = []
  const planName = `plan.side${side}.json`
  const planPath = join(runDir, planName)
  const sidecarName = `portfolio.side${side}.json`
  const sidecarRaw = await readJson<PortfolioSidecar>(join(runDir, sidecarName))
  if (!sidecarRaw) throw new Error(`run 目录缺 ${sidecarName}（不是 portfolio 形态的 plan:batch 产物？）: ${runDir}`)
  // sidecar 已内嵌 manifest 字段；若 run 目录另存了 portfolio.json（manifest 原档），
  // 仅在 sidecar 未带 generalPlan 时用它补齐引用（真实归档形态：sidecar 带 manifest 字段）
  const manifest = (!sidecarRaw.generalPlan
    ? await readJson<PortfolioSidecar>(join(runDir, "portfolio.json"))
    : null) ?? sidecarRaw
  if (!sidecarRaw.generalPlan && manifest !== sidecarRaw) {
    warnings.push(`portfolio.side${side}.json 未带 manifest 引用（generalPlan）——改用 run 目录的 portfolio.json`)
  }

  const resolvedGeneralId = manifest.resolved?.generalId ?? manifest.lineage?.generalId ?? null
  const archived = await readJson<GamePlanV1>(planPath)
  const refGeneral = typeof manifest.generalPlan === "string" && manifest.generalPlan.length > 0
    ? await resolveGeneralRef(runDir, manifest.generalPlan, resolvedGeneralId, side, warnings)
    : null
  let general = archived
  let generalPath = planPath
  let generalSource: ChainStatsPortfolioTree["source"] = "run-dir"
  if (general && resolvedGeneralId !== null && general.planId !== resolvedGeneralId && refGeneral) {
    warnings.push(`run 目录归档的 ${planName} planId=${general.planId} 与 sidecar resolved.generalId=${resolvedGeneralId} 不一致——改用 manifest generalPlan 解析到的 ${refGeneral.path}`)
    general = refGeneral.plan
    generalPath = refGeneral.path
    generalSource = "manifest-ref"
  } else if (!general && refGeneral) {
    general = refGeneral.plan
    generalPath = refGeneral.path
    generalSource = "manifest-ref"
  }
  if (!general) {
    throw new Error(
      `run 目录是两层组合（portfolio）产物，但 general 树不可得：${runDir}`
      + `（${sidecarName} 未声明可解析的 generalPlan：${String(manifest.generalPlan)}，且缺 ${planName}）`,
    )
  }

  const trees: ChainStatsPortfolioTree[] = [{
    layer: "general",
    label: null,
    plan: general,
    planId: general.planId,
    planPath: generalPath,
    source: generalSource,
  }]
  const unresolvedSingles: ChainStatsUnresolvedLayer[] = []
  for (const entry of manifest.singles ?? []) {
    if (!entry || typeof entry !== "object") continue
    const label = typeof entry.label === "string" && entry.label.length > 0
      ? entry.label
      : (typeof entry.opponentDeckCode === "string" ? entry.opponentDeckCode : "")
    const planRef = typeof entry.planRef === "string" ? entry.planRef : ""
    if (label === "" || planRef === "") {
      warnings.push(`portfolio.side${side}.json 的 singles 有条目缺 label/planRef（跳过）：${JSON.stringify(entry).slice(0, 120)}`)
      continue
    }
    const expected = manifest.resolved?.singles?.[label]?.planId ?? manifest.lineage?.singles?.[label] ?? null
    const hit = await resolvePlanRef(runDir, planRef, expected)
    if (!hit) {
      unresolvedSingles.push({ label, planRef, planId: expected })
      warnings.push(`single "${label}" 的 planRef 不可解析（${planRef}）：该层未纳入静态链模型（batch-runner 不归档 single 树；已按 run 目录 / 祖先目录 / 祖先子树有界搜索查找）`)
      continue
    }
    const plan = await readJson<GamePlanV1>(hit.path)
    if (!plan) {
      unresolvedSingles.push({ label, planRef, planId: expected })
      warnings.push(`single "${label}" 的计划文件不可读（${hit.path}）：该层未纳入静态链模型`)
      continue
    }
    if (expected !== null && plan.planId !== expected) {
      warnings.push(`single "${label}" 的计划（${hit.path}）planId=${plan.planId} 与 sidecar resolved.planId=${expected} 不一致（归档副本/同名旧代？以文件为准）`)
    }
    if (hit.source === "search") {
      warnings.push(`single "${label}" 的计划不在 run 目录内，按 manifest 引用在祖先目录搜索命中：${hit.path}`)
    }
    trees.push({
      layer: singleLayerKey(label),
      label,
      plan,
      planId: plan.planId,
      planPath: hit.path,
      source: hit.source,
    })
  }

  const tail = await loadRunTail(runDir, side, general, warnings)
  const portfolioId = typeof manifest.portfolioId === "string"
    ? manifest.portfolioId
    : (typeof sidecarRaw.portfolioId === "string" ? sidecarRaw.portfolioId : null)
  let routing = parseRouting(manifest.routing)
  if (routing === null) {
    routing = tail.traceRouting
    if (routing !== null) {
      warnings.push(`portfolio.side${side}.json 的 routing 缺失或不可识别（${String(manifest.routing)}）：按 trace meta 的 routing=${routing.mode === "single" ? `single:${routing.label}` : "general-only"} 处理`)
    } else {
      routing = { mode: "general-only" }
      warnings.push(`portfolio.side${side}.json 与 trace meta 都无有效 routing（sidecar=${String(manifest.routing)}）：按 general-only 处理`)
    }
  }
  return {
    mode: "portfolio",
    runDir,
    side,
    plan: general,
    planPath: generalPath,
    portfolioId,
    routing,
    trees,
    unresolvedSingles,
    summary: tail.summary,
    summaryPath: tail.summaryPath,
    gameTraces: tail.gameTraces,
    warnings,
  }
}

/** summary + 逐局 trace 读取（单树与 portfolio 共用；traceRouting = trace meta 的 routing 回落） */
async function loadRunTail(
  runDir: string,
  side: 0 | 1,
  plan: GamePlanV1,
  warnings: string[],
): Promise<Pick<ChainStatsRunInput, "summary" | "summaryPath" | "gameTraces"> & { traceRouting: ChainStatsRouting | null }> {
  const summaryName = side === 0 ? "summary.json" : "summary.side1.json"
  const summaryPath = join(runDir, summaryName)
  const summary = await readJson<ChainSummaryLike>(summaryPath)
  if (!summary) {
    warnings.push(`缺 ${summaryName}：perRule 计数全部回落逐局 trace（交叉核对不可用）`)
  }

  const gameNames = await listGameDirs(runDir)

  const traceName = traceFileNameOf(side)
  const gameTraces: ChainStatsGameTrace[] = []
  const idMismatch: string[] = []
  let traceRouting: ChainStatsRouting | null = null
  for (const game of gameNames) {
    const trace = await readJson<PlanTraceFile>(join(runDir, game, traceName))
    if (!trace || !Array.isArray(trace.entries)) {
      warnings.push(`${game}/${traceName} 缺失或不可解析：该局跳过`)
      continue
    }
    if (traceRouting === null) traceRouting = parseRouting(trace.routing)
    if (typeof trace.planId === "string" && trace.planId !== plan.planId) idMismatch.push(game)
    gameTraces.push({
      game,
      planId: typeof trace.planId === "string" ? trace.planId : null,
      entries: trace.entries.map(entryToChainCounts),
    })
  }
  if (gameNames.length === 0) warnings.push("run 目录无 game-* 子目录：只有静态链模型，无运行时计数")
  if (idMismatch.length > 0) {
    warnings.push(`${idMismatch.length} 局的 trace.planId 与归档计划（${plan.planId}）不一致（归档副本？）：${idMismatch.slice(0, 5).join(", ")}${idMismatch.length > 5 ? " ..." : ""}`)
  }
  return { summary, summaryPath, gameTraces, traceRouting }
}

/**
 * 读 run 目录 → 计算输入（自动分流）：
 * - `portfolio.side<N>.json` 存在 → portfolio 模式（general 树 + 各 single 树）；
 * - 否则 → 单树模式（v1 路径逐字节不变）。
 */
export async function loadChainStatsRun(runDirArg: string, side: 0 | 1): Promise<ChainStatsRunResult> {
  const runDir = resolve(runDirArg)
  if (await exists(join(runDir, `portfolio.side${side}.json`))) {
    return await loadChainStatsPortfolioRun(runDir, side)
  }
  return await loadSingleTreeRun(runDir, side)
}
