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
 * organizer 证据导出器核心（WP4 件 1；CLI 薄封装在 run-plan-organize-export.ts）。
 *
 * 读一个 plan:batch run 目录，产出 evidencePack（organizer 三任务的信息源，B 案
 * 2026-09-03-llm-evidence-organizer-eval.md §3/§4-5）：
 *  1. fullDigest.txt        放宽口径逐局决策证据（含 opening 类决策点；
 *                           上限独立参数化——不复用 reflect 的 3/局、8/run、420 行预算）
 *  2. stateSignatures.jsonl 每决策点整条 stateSignature（不抽摘要）
 *  3. draw-sequence.md      各局 initialPile/pile 差分重建的抽牌序列（读取端计算）
 *  4. outliers.json         perGame 离群标注（coverage < 中位数-2σ、rounds > P95）
 *                           + run 级机械聚合（perRuleHits / perMethod / declareEnd）
 *  5. side1/                对手侧 trace + summary 包（plan-vs-plan run 才有）
 * 另附 plan.side0.json（mentions 任务的第一手来源）与 manifest.json（pack 自述）。
 *
 * 口径纪律：
 * - oracle-free：复用 modules.ts serve 文本化器时 ctx.evidence = "engine-only"
 *   （eval 读取分支整体门控），organizer 证据不碰 oracle/NN（B 案 §2 禁用表）。
 * - 单局不截断：total 预算超限时按整局省略（保持单局完整性），附省略清单。
 * - 隔离红线：本模块只读 runDir、只写 outDir；organizer 产物不回流 reflect。
 */

import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GameStateLogEntry } from "@gi-tcg/core"
import { loadAlignedGameInput, type AlignedGameInput } from "../../../evaluation/plan-eval/eval-game.js"
import type { PlanBatchSummary } from "../batch-runner.js"
import { formatRuleKey } from "../rule-key.js"
import { backfillTraceSignatures } from "../sig-backfill.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import { compactStateDigest, formatChosen, formatInfoFlow, formatOppEstimate, formatThreat } from "./evidence-extract.js"
import { perspectiveSideOf } from "../perspective.js"
import { createModuleResolver } from "./modules.js"

/** fullDigest 总行数上限初值（P1-3 人工校准后改终值，WP4 规格 §2） */
export const DEFAULT_MAX_LINES = 2000
/** fullDigest 总字符上限初值 */
export const DEFAULT_MAX_CHARS = 200_000

export interface OrganizeExportOptions {
  /** plan:batch run 目录（game-NNNN/* + summary.json） */
  runDir: string
  /** evidencePack 输出目录 */
  outDir: string
  /** 局选择：all（默认）/ 前 N 局 / outliers（离群局） */
  games?: "all" | number | "outliers"
  maxLines?: number
  maxChars?: number
}

export interface EvidencePackResult {
  packDir: string
  /** 写出的文件（pack 相对路径，即引用白名单的实际子集） */
  files: string[]
  gamesAll: string[]
  gamesSelected: string[]
  omittedGames: string[]
  side1Present: boolean
  alignmentWarnings: string[]
  outliers: OutlierThresholds
  fullDigest: { lines: number; chars: number }
}

// ── 离群标注 ─────────────────────────────────────────────────────────

export interface OutlierThresholds {
  coverageMedian: number
  coverageStd: number
  coverageLower: number
  roundsP95: number
}

export type PerGameRow = PlanBatchSummary["perGame"][number] & {
  /** 离群标记：coverage 塌落 / rounds 异常 */
  flags: string[]
}

/** 线性插值百分位（numpy default 口径） */
export function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0
  const idx = (sortedValues.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sortedValues[lo]!
  return sortedValues[lo]! + (sortedValues[hi]! - sortedValues[lo]!) * (idx - lo)
}

/** perGame 离群计算（WP4 规格 §2：coverage < 中位数-2σ、rounds > P95） */
export function computeOutliers(perGame: PlanBatchSummary["perGame"]): {
  thresholds: OutlierThresholds
  rows: PerGameRow[]
  outlierGames: string[]
} {
  const coverages = perGame.map((g) => g.coverage).sort((a, b) => a - b)
  const rounds = perGame.map((g) => g.rounds).sort((a, b) => a - b)
  const n = coverages.length
  const mean = n > 0 ? coverages.reduce((s, v) => s + v, 0) / n : 0
  const std = n > 0 ? Math.sqrt(coverages.reduce((s, v) => s + (v - mean) ** 2, 0) / n) : 0
  const coverageMedian = percentile(coverages, 0.5)
  const roundsP95 = percentile(rounds, 0.95)
  const coverageLower = coverageMedian - 2 * std
  const rows = perGame.map((g) => {
    const flags: string[] = []
    if (n > 0 && g.coverage < coverageLower) flags.push("coverageCollapse")
    if (n > 0 && g.rounds > roundsP95) flags.push("roundsSpike")
    return { ...g, flags }
  })
  return {
    thresholds: { coverageMedian, coverageStd: std, coverageLower, roundsP95 },
    rows,
    outlierGames: rows.filter((r) => r.flags.length > 0).map((r) => r.gameDir),
  }
}

// ── 抽牌序列重建（initialPile/pile 差分）────────────────────────────

export interface DrawEvent {
  /** state log 条目下标（0 = 开局态） */
  logIndex: number
  round: number
  turn: number
  phase: string
  /** draw = 离堆且进入手牌；leave = 离堆但未进手（移出游戏等）；return = 回到牌堆 */
  kind: "draw" | "leave" | "return"
  defId: number
  entityId: number
}

export interface PlayerDrawSequence {
  /** 开局牌堆张数 */
  initialCount: number
  /** 开局牌堆构成（defId → 张数，按 defId 升序） */
  initialComposition: Array<{ defId: number; count: number }>
  events: DrawEvent[]
  drawn: number
  left: number
  returned: number
  finalPileCount: number
}

interface PileSnapshot {
  pileIds: number[]
  handIds: Set<number>
  round: number
  turn: number
  phase: string
}

function pileSnapshotOf(entry: GameStateLogEntry, who: number): PileSnapshot {
  const p = entry.state.players[who]
  return {
    pileIds: (p?.pile ?? []).map((e) => e.id),
    handIds: new Set((p?.hands ?? []).map((e) => e.id)),
    round: entry.state.roundNumber ?? 0,
    turn: entry.state.currentTurn ?? 0,
    phase: String(entry.state.phase ?? "?"),
  }
}

/**
 * 单玩家抽牌序列：逐条 state log 差分 pile（entity id 集合）。
 * 离堆实体按"是否出现在当前手牌"二分为 draw / leave；进堆实体记 return。
 * 与 `e` mutation 流无关——旧 run（e 恒空）同样可重建（B 案 §6-8 兼容分支）。
 */
export function reconstructDrawSequence(stateLog: GameStateLogEntry[], who: number): PlayerDrawSequence {
  const defIdOf = new Map<number, number>()
  const snapshots = stateLog.map((entry) => pileSnapshotOf(entry, who))
  for (const entry of stateLog) {
    const p = entry.state.players[who]
    for (const e of [...(p?.pile ?? []), ...(p?.hands ?? [])]) {
      defIdOf.set(e.id, e.definition?.id ?? 0)
    }
  }
  const initialPile = stateLog[0]?.state.players[who]?.pile ?? []
  const compositionCounts = new Map<number, number>()
  for (const e of initialPile) {
    const defId = e.definition?.id ?? 0
    compositionCounts.set(defId, (compositionCounts.get(defId) ?? 0) + 1)
  }
  const events: DrawEvent[] = []
  for (let k = 1; k < snapshots.length; k++) {
    const prev = snapshots[k - 1]!
    const cur = snapshots[k]!
    const curSet = new Set(cur.pileIds)
    const prevSet = new Set(prev.pileIds)
    for (const id of prev.pileIds.filter((id) => !curSet.has(id))) {
      events.push({
        logIndex: k,
        round: cur.round,
        turn: cur.turn,
        phase: cur.phase,
        kind: cur.handIds.has(id) ? "draw" : "leave",
        defId: defIdOf.get(id) ?? 0,
        entityId: id,
      })
    }
    for (const id of cur.pileIds.filter((id) => !prevSet.has(id))) {
      events.push({ logIndex: k, round: cur.round, turn: cur.turn, phase: cur.phase, kind: "return", defId: defIdOf.get(id) ?? 0, entityId: id })
    }
  }
  const drawn = events.filter((e) => e.kind === "draw").length
  const left = events.filter((e) => e.kind === "leave").length
  const returned = events.filter((e) => e.kind === "return").length
  const last = snapshots[snapshots.length - 1]
  return {
    initialCount: initialPile.length,
    initialComposition: [...compositionCounts.entries()]
      .map(([defId, count]) => ({ defId, count }))
      .sort((a, b) => a.defId - b.defId),
    events,
    drawn,
    left,
    returned,
    finalPileCount: last?.pileIds.length ?? initialPile.length,
  }
}

// ── 行渲染 helpers ───────────────────────────────────────────────────

function ruleKeyOf(e: PlanTraceEntry): string | null {
  if (!e.matchedRule) return null
  return formatRuleKey({
    scope: e.matchedRule.scope,
    priority: e.matchedRule.priority,
    phaseId: e.phaseId,
    layer: e.matchedRule.layer,
    layerLabel: e.matchedRule.layerLabel,
  })
}

function nameOf(defId: number | undefined): string {
  if (defId === undefined) return "?"
  return DEFAULT_ASSETS_MANAGER.getNameSync(defId) ?? String(defId)
}

function isAnomalyEntry(e: PlanTraceEntry): boolean {
  if (e.method !== "action") return false
  return e.fallbackUsed || (e.thenMiss?.length ?? 0) > 0 || e.chosen?.actionCase === "declareEnd"
}

/** 非 action（opening 类等）决策点 → fullDigest 行（签名脱敏——整条在 stateSignatures.jsonl） */
function renderNonActionEntry(game: string, e: PlanTraceEntry, side: 0 | 1): string[] {
  const digest = e.stateSignature ? compactStateDigest(e.stateSignature, side) : "(no state)"
  const rule = ruleKeyOf(e) ?? (e.fallbackUsed ? `<fallback${e.fallbackPolicy ? `:${e.fallbackPolicy}` : ""}>` : "-")
  // P2-7：与 action 行同一归因段（单一渲染函数 formatInfoFlow；无 infoFlow 键 ⇒ 空串退化）
  const infoFlow = formatInfoFlow(e.infoFlow, side)
  const extras = [
    e.candidateCount !== undefined ? `candidates=${e.candidateCount}` : "",
    (e.thenMiss ?? []).length > 0 ? `thenMiss:${e.thenMiss!.join("+")}` : "",
    e.notes.length > 0 ? `notes:${e.notes.join("; ")}` : "",
  ].filter(Boolean).join(" | ")
  const entryJson = JSON.stringify({
    ...e,
    stateSignature: `<elided; full signature in stateSignatures.jsonl seq=${e.seq}>`,
  })
  return [
    `[${game} seq${e.seq} t${e.turn}] ${digest} | ${e.method} | ${rule} | chose ${formatChosen(e.chosen)}${formatThreat(e.threat)}${formatOppEstimate(e.oppEstimate)}${infoFlow ? ` | ${infoFlow}` : ""}${extras ? ` | ${extras}` : ""}`,
    `  trace: ${entryJson}`,
  ]
}

/**
 * P2-7 透传（organize-export 侧最小接线）：fullDigest.txt 的 **action 行**由 modules.ts 的
 * game_summary 文本化器产出（本文件不渲染 action 行，也不改写它）⇒ 这里按行首 `[seqN]`
 * 把对应条目的 infoFlow 归因段**追加**到该行尾。单一渲染函数 = evidence-extract 的
 * formatInfoFlow（不另立文法）。
 *
 * 逐字节兼容：历史 trace 无 infoFlow 键（或段内无白名单事件）⇒ 映射为空 ⇒ 文本原样返回。
 * 非 `[seqN]` 行（块头 / 空行 / 其它前缀）与未知 seq 一律不动。
 */
export function appendInfoFlowToRows(
  text: string,
  entries: readonly PlanTraceEntry[],
  side: 0 | 1,
): string {
  const flowBySeq = new Map<number, PlanTraceEntry>()
  for (const e of entries) {
    if (e.infoFlow !== undefined && e.infoFlow.length > 0) flowBySeq.set(e.seq, e)
  }
  if (flowBySeq.size === 0) return text
  return text
    .split("\n")
    .map((line) => {
      const m = /^\[seq(\d+)\]/.exec(line)
      if (m === null) return line
      const e = flowBySeq.get(Number(m[1]))
      if (e === undefined) return line
      const infoFlow = formatInfoFlow(e.infoFlow, side)
      return infoFlow === "" ? line : `${line} | ${infoFlow}`
    })
    .join("\n")
}

/**
 * WP4 去重（P1-5 收尾）：game_summary 的可见面已放宽到 opening 类 `switchHands` 与
 * 引擎代选 `selectCard` 行，而本文件对**全部**非 action 条目另有一套渲染
 * （`renderNonActionEntry`：带 game 前缀 + 候选数/notes/thenMiss 摘要 + 整条 entry JSON，
 * 信息严格更全）⇒ 这两类条目此前在 fullDigest.txt 里出现两次。
 *
 * 唯一渲染点 = 非 action 块；本函数按行首 `[seqN]` 剔掉 game_summary 文本里
 * **已由该块渲染**的重复行（`renderedSeqs`），action 行（seq 不在集合内）原样保留。
 * 行形态与 `sigRedact` 脱敏都不改——只做整行删除。
 */
export function dropRenderedDecisionRows(text: string, renderedSeqs: ReadonlySet<number>): string {
  return text
    .split("\n")
    .filter((line) => {
      const m = /^\[seq(\d+)\]/.exec(line)
      return m === null || !renderedSeqs.has(Number(m[1]))
    })
    .join("\n")
}

// ── 主流程 ───────────────────────────────────────────────────────────

interface GameBundle {
  game: string
  dir: string
  trace: PlanTraceFile | null
  aligned: AlignedGameInput | null
  /** 对齐/读取警告（进 manifest，organizer 知道哪些点对不齐） */
  warnings: string[]
}

async function listGameDirs(runDir: string): Promise<string[]> {
  return (await readdir(runDir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
    .map((e) => e.name)
    .sort()
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T
  } catch {
    return null
  }
}

/** run 级 perMethod / declareEnd 聚合（从全部 side0 trace 汇总；summary.json 无此二项） */
function aggregateTraces(traces: PlanTraceFile[]): {
  perMethod: Record<string, { total: number; ruleMatched: number; fallback: number }>
  declareEnds: number
  totalPoints: number
} {
  const perMethod: Record<string, { total: number; ruleMatched: number; fallback: number }> = {}
  let declareEnds = 0
  let totalPoints = 0
  for (const trace of traces) {
    for (const [method, bucket] of Object.entries(trace.summary.perMethod ?? {})) {
      const agg = (perMethod[method] ??= { total: 0, ruleMatched: 0, fallback: 0 })
      agg.total += bucket.total
      agg.ruleMatched += bucket.ruleMatched
      agg.fallback += bucket.fallback
    }
    for (const e of trace.entries) {
      if (e.method !== "action") continue
      totalPoints++
      if (e.chosen?.actionCase === "declareEnd") declareEnds++
    }
  }
  return { perMethod, declareEnds, totalPoints }
}

export async function buildEvidencePack(opts: OrganizeExportOptions): Promise<EvidencePackResult> {
  const runDir = resolve(opts.runDir)
  const packDir = resolve(opts.outDir)
  const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS
  const gamesOpt = opts.games ?? "all"

  await DEFAULT_ASSETS_MANAGER.prepareForSync()

  const summary = await readJson<PlanBatchSummary>(join(runDir, "summary.json"))
  if (!summary) throw new Error(`run 目录缺 summary.json（不是 plan:batch 产物？）: ${runDir}`)
  const side1Summary = await readJson<PlanBatchSummary>(join(runDir, "summary.side1.json"))

  const gamesAll = await listGameDirs(runDir)
  if (gamesAll.length === 0) throw new Error(`run 目录无 game-* 子目录: ${runDir}`)

  // 全部局的 side0 trace（离群聚合 + fullDigest 共用）
  const bundlesAll = new Map<string, GameBundle>()
  for (const game of gamesAll) {
    const dir = join(runDir, game)
    const trace = await readJson<PlanTraceFile>(join(dir, "plan_trace.json"))
    bundlesAll.set(game, { game, dir, trace, aligned: null, warnings: [] })
  }
  const tracesAll = [...bundlesAll.values()].filter((b) => b.trace !== null).map((b) => b.trace!)

  const { thresholds, rows, outlierGames } = computeOutliers(summary.perGame)

  // 局选择
  let selected: string[]
  if (gamesOpt === "all") selected = [...gamesAll]
  else if (gamesOpt === "outliers") selected = gamesAll.filter((g) => outlierGames.includes(g))
  else {
    const n = Number(gamesOpt)
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--games 需为 all | 正整数 | outliers，得到: ${String(opts.games)}`)
    selected = gamesAll.slice(0, n)
  }

  // 选中局的整条对齐底座（loadAlignedGameInput：trace ↔ state log 签名对齐，oracle 无关）
  const bundles = new Map<string, GameBundle>()
  for (const game of selected) {
    const base = bundlesAll.get(game)!
    // lean trace：整条签名从同局 state log 反查回填（full trace 恒 no-op）——
    // stateSignatures.jsonl / fullDigest 行内 digest 与 full 模式产物形状一致
    if (base.trace) await backfillTraceSignatures(base.dir, base.trace)
    const aligned = await loadAlignedGameInput(base.dir).catch((e: unknown) => {
      base.warnings.push(`loadAlignedGameInput 失败: ${e instanceof Error ? e.message : String(e)}`)
      return null
    })
    if (aligned) {
      base.aligned = aligned
      base.warnings.push(...aligned.warnings)
    }
    bundles.set(game, base)
  }

  await mkdir(packDir, { recursive: true })
  const files: string[] = []
  const write = async (name: string, content: string): Promise<void> => {
    await writeFile(join(packDir, name), content, "utf-8")
    files.push(name)
  }

  // ④ outliers.json（含 run 级机械聚合，organizer 免口算）
  const side0Agg = aggregateTraces(tracesAll)
  const side1Traces: PlanTraceFile[] = []
  for (const game of gamesAll) {
    const t = await readJson<PlanTraceFile>(join(runDir, game, "plan_trace.side1.json"))
    if (t) side1Traces.push(t)
  }
  const side1Present = side1Summary !== null && side1Traces.length > 0
  const outliersDoc = {
    schema: "OrganizeOutliersV1",
    runDir,
    generatedAt: new Date().toISOString(),
    rule: "outlier = coverage < median-2σ or rounds > P95 (population σ, linear-interpolated percentile)",
    thresholds,
    outlierGames,
    perGame: rows,
    runAggregates: {
      planId: summary.planId,
      gameVersion: summary.gameVersion,
      games: summary.games,
      seedBase: summary.seedBase,
      wins: summary.wins,
      losses: summary.losses,
      draws: summary.draws,
      winRate: summary.winRate,
      avgRounds: summary.avgRounds,
      avgCoverage: summary.avgCoverage,
      fallbackRate: summary.fallbackRate,
      perRuleHits: summary.perRuleHits,
      perRuleThenMiss: summary.perRuleThenMiss,
      // thenMiss 三分（2026-09-13）：availability / preview-filtered 子集随包归档；
      // 旧 run 产物无这两个字段 → 省略
      ...(summary.perRuleThenMissAvailability !== undefined ? { perRuleThenMissAvailability: summary.perRuleThenMissAvailability } : {}),
      ...(summary.perRuleThenMissPreviewFiltered !== undefined ? { perRuleThenMissPreviewFiltered: summary.perRuleThenMissPreviewFiltered } : {}),
      // P1-5 disabled 子读（availability 的嵌套子集；只作细分展示，organizer 手算 constraint 时不得再减）
      ...(summary.perRuleThenMissDisabled !== undefined ? { perRuleThenMissDisabled: summary.perRuleThenMissDisabled } : {}),
      perMethod: side0Agg.perMethod,
      declareEnd: { count: side0Agg.declareEnds, total: side0Agg.totalPoints },
    },
    side1: side1Present
      ? {
          planId: side1Summary!.planId,
          winRate: side1Summary!.winRate,
          avgRounds: side1Summary!.avgRounds,
          avgCoverage: side1Summary!.avgCoverage,
          fallbackRate: side1Summary!.fallbackRate,
          perRuleHits: side1Summary!.perRuleHits,
          perRuleThenMiss: side1Summary!.perRuleThenMiss,
          // thenMiss 三分（2026-09-13）：availability / preview-filtered 子集随包归档；
          // 旧 run 产物无这两个字段 → 省略
          ...(side1Summary!.perRuleThenMissAvailability !== undefined ? { perRuleThenMissAvailability: side1Summary!.perRuleThenMissAvailability } : {}),
          ...(side1Summary!.perRuleThenMissPreviewFiltered !== undefined ? { perRuleThenMissPreviewFiltered: side1Summary!.perRuleThenMissPreviewFiltered } : {}),
          ...(side1Summary!.perRuleThenMissDisabled !== undefined ? { perRuleThenMissDisabled: side1Summary!.perRuleThenMissDisabled } : {}),
          perMethod: aggregateTraces(side1Traces).perMethod,
        }
      : null,
  }
  await write("outliers.json", `${JSON.stringify(outliersDoc, null, 2)}\n`)

  // ⑤ side1/ 对手侧包（原样拷贝；非 plan-vs-plan run 无此件）
  if (side1Present) {
    await copyFile(join(runDir, "summary.side1.json"), join(packDir, "side1", "summary.side1.json"))
      .catch(async () => {
        await mkdir(join(packDir, "side1"), { recursive: true })
        await copyFile(join(runDir, "summary.side1.json"), join(packDir, "side1", "summary.side1.json"))
      })
    files.push("side1/summary.side1.json")
    for (const game of gamesAll) {
      const src = join(runDir, game, "plan_trace.side1.json")
      try {
        await readFile(src, "utf-8")
      } catch {
        continue
      }
      await mkdir(join(packDir, "side1", game), { recursive: true })
      await copyFile(src, join(packDir, "side1", game, "plan_trace.side1.json"))
      files.push(`side1/${game}/plan_trace.side1.json`)
    }
  }

  // 附：plan.side0.json（mentions 任务第一手来源；batch-runner 已在 run 目录归档）
  try {
    await copyFile(join(runDir, "plan.side0.json"), join(packDir, "plan.side0.json"))
    files.push("plan.side0.json")
  } catch {
    // 旧 run 未归档计划：mentions 任务信息源缺口，manifest 里标注
  }

  // ③ draw-sequence.md
  await write("draw-sequence.md", renderDrawSequenceMarkdown(runDir, selected, bundles, summary))

  // ② stateSignatures.jsonl（side0，每决策点整条签名）
  const sigLines: string[] = []
  for (const game of selected) {
    const trace = bundles.get(game)!.trace
    if (!trace) continue
    for (const e of trace.entries) {
      let sig: unknown = e.stateSignature
      try {
        if (typeof sig === "string") sig = JSON.parse(sig)
      } catch { /* 非法签名保留原串 */ }
      sigLines.push(JSON.stringify({
        game,
        side: trace.side,
        seq: e.seq,
        method: e.method,
        round: e.round,
        turn: e.turn,
        phaseId: e.phaseId,
        candidateCount: e.candidateCount,
        matchedRuleKey: ruleKeyOf(e),
        fallbackUsed: e.fallbackUsed,
        fallbackPolicy: e.fallbackPolicy,
        thenMiss: e.thenMiss,
        stateSignature: sig,
      }))
    }
  }
  await write("stateSignatures.jsonl", sigLines.length > 0 ? `${sigLines.join("\n")}\n` : "")

  // ① fullDigest.txt（复用 modules serve 文本化器，截断放宽 + engine-only 门控）
  const digest = await renderFullDigest(runDir, selected, bundles, summary, thresholds, outlierGames, { maxLines, maxChars })
  await write("fullDigest.txt", digest.text)

  // manifest（pack 自述；organize-run.ts 据此校验 pack）
  const manifest = {
    schema: "EvidencePackV1",
    runDir,
    generatedAt: new Date().toISOString(),
    side: 0,
    oracleFree: true,
    limits: { maxLines, maxChars, perGameTruncation: false },
    gamesAll,
    gamesSelected: selected,
    omittedGames: digest.omittedGames,
    side1Present,
    planCopied: files.includes("plan.side0.json"),
    alignmentWarnings: Object.fromEntries(selected.map((g) => [g, bundles.get(g)!.warnings])),
    files,
    serving: {
      gameSummary: "modules.ts game_summary (evidence=engine-only, eval reads gated; truncation cap raised to maxChars)",
      decisionDetail: "modules.ts decision_detail (all fallback / thenMiss / declareEnd points, no budget)",
    },
  }
  await write("manifest.json", `${JSON.stringify(manifest, null, 2)}\n`)

  return {
    packDir,
    files,
    gamesAll,
    gamesSelected: selected,
    omittedGames: digest.omittedGames,
    side1Present,
    alignmentWarnings: selected.flatMap((g) => bundles.get(g)!.warnings),
    outliers: thresholds,
    fullDigest: digest,
  }
}

// ── draw-sequence.md 渲染 ────────────────────────────────────────────

function renderDrawSequenceMarkdown(
  runDir: string,
  games: string[],
  bundles: Map<string, GameBundle>,
  summary: PlanBatchSummary,
): string {
  const lines: string[] = [
    `# draw-sequence — draw sequence reconstruction (initialPile/pile diff, computed at read time)`,
    ``,
    `- runDir: ${runDir}`,
    `- planId: ${summary.planId}`,
    `- method: diff the player pile across consecutive state log entries (by entity id); left pile and entered hand = drawn; left pile but never seen in hand at any pause point = left (drawn and immediately played/tutored between two logs, or removed from the game); entered pile = reshuffled. Old runs (no e mutations) work the same way.`,
    `- perspective: P0/P1 are the physical player seats (trace.deckCodes order); the plan-driving side is perGame.planSide.`,
    ``,
  ]
  for (const game of games) {
    const bundle = bundles.get(game)!
    const per = summary.perGame.find((g) => g.gameDir === game)
    lines.push(`## ${game} (seed=${per?.seed ?? "?"} | winner=${per?.winner ?? "?"} | planSide=${per?.planSide ?? "?"})`)
    if (!bundle.aligned) {
      lines.push(``, `(state log unavailable: ${bundle.warnings[0] ?? "unknown reason"})`, ``)
      continue
    }
    const stateLog = bundle.aligned.stateLog
    const deckCodes = bundle.trace?.deckCodes ?? null
    for (const who of [0, 1] as const) {
      const seq = reconstructDrawSequence(stateLog, who)
      const deck = deckCodes?.[who] ?? "?"
      lines.push(``, `### P${who} (deck ${deck.slice(0, 12)}… | initial ${seq.initialCount} cards)`)
      lines.push(`- initial composition: ${seq.initialComposition.map((c) => `${nameOf(c.defId)}(${c.defId})×${c.count}`).join(", ") || "(empty)"}`)
      if (seq.events.length === 0) lines.push(`- (no draw events)`)
      for (const ev of seq.events) {
        const label = ev.kind === "draw" ? "draw" : ev.kind === "leave" ? "leave(not seen in hand)" : "reshuffle"
        lines.push(`- log#${ev.logIndex} r${ev.round} t${ev.turn} phase=${ev.phase} ${label} ${nameOf(ev.defId)}(${ev.defId}) [entity ${ev.entityId}]`)
      }
      lines.push(`- totals: initial ${seq.initialCount} | drawn ${seq.drawn} | left ${seq.left} | reshuffled ${seq.returned} | pile left ${seq.finalPileCount}`)
    }
    lines.push(``)
  }
  return `${lines.join("\n")}\n`
}

// ── fullDigest.txt 渲染 ──────────────────────────────────────────────

export interface FullDigestRender {
  text: string
  lines: number
  chars: number
  omittedGames: string[]
}

async function renderFullDigest(
  runDir: string,
  games: string[],
  bundles: Map<string, GameBundle>,
  summary: PlanBatchSummary,
  thresholds: OutlierThresholds,
  outlierGames: string[],
  limits: { maxLines: number; maxChars: number },
): Promise<FullDigestRender> {
  // 复用 modules.ts serve 文本化器：game_summary（逐 action 决策行）+ decision_detail
  // （异常点原文级钻取）。截断上限放宽至 maxChars（reflect 路径不传保持 4000 不变）；
  // evidence=engine-only = eval 读取分支整体门控（organizer 不碰 oracle）。
  //
  // 视角：`side` 只描述**读的是哪份归档计划的 trace 文件**（本 pack 恒读
  // plan_trace.json = 主计划侧）；逐局渲染一律按该局 `trace.side`（实际执舵侧，
  // alternateFirstPlayer 下逐局摆动）——与 stateSignatures.jsonl 逐条落的
  // `side: trace.side`、以及 modules.ts 的 renderSideOf 同源同口径（本文件的
  // 非 action 块与 action 行必须同侧，否则同一局块内 self/opponent 自相矛盾）。
  const resolver = createModuleResolver(
    "reflect",
    { runDir, side: 0, evidence: "engine-only", sigRedact: true },
    { maxModuleChars: limits.maxChars },
  )
  const requests: Array<{ kind: string; id: string }> = []
  for (const game of games) {
    const trace = bundles.get(game)?.trace
    if (!trace) continue
    requests.push({ kind: "game_summary", id: game })
    for (const e of trace.entries) {
      if (isAnomalyEntry(e)) requests.push({ kind: "decision_detail", id: `${game}:${e.seq}` })
    }
  }
  const served = await resolver(requests)
  const servedByKey = new Map(served.map((s) => [s.key, s.content]))

  const agg = aggregateTraces([...bundles.values()].filter((b) => b.trace).map((b) => b.trace!))
  // 头部自述的逐局视角口径（与下面逐局 `side` 同一判据、同一集合：本 pack 读的文件
  // 侧恒为 plan_trace.json，但每局的执舵侧各自取 trace.side，alternateFirstPlayer
  // 下一趟可两侧混排——故这里另报实际分布，读者不必逐局翻块反推）
  const viewSides = [...bundles.values()].filter((b) => b.trace).map((b) => perspectiveSideOf(b.trace!.side, 0))
  const side1Games = viewSides.filter((s) => s === 1).length
  const header = [
    `# fullDigest — per-game decision evidence with relaxed limits (organizer evidencePack; per-game view = that game's trace.side ?? file side 0; selected games with a trace: side0 ×${viewSides.length - side1Games} / side1 ×${side1Games})`,
    ``,
    `- runDir: ${runDir}`,
    `- planId: ${summary.planId} ｜ gameVersion: ${summary.gameVersion} ｜ games: ${summary.games} ｜ seedBase: ${summary.seedBase}`,
    `- record: ${summary.wins}W/${summary.losses}L/${summary.draws}D ｜ winRate ${(summary.winRate * 100).toFixed(1)}% ｜ avgRounds ${summary.avgRounds.toFixed(1)} ｜ avgCoverage ${(summary.avgCoverage * 100).toFixed(1)}% ｜ fallbackRate ${(summary.fallbackRate * 100).toFixed(1)}%${
      typeof summary.avgChoiceCoverage === "number"
        ? ` ｜ avgChoiceCoverage ${(summary.avgChoiceCoverage * 100).toFixed(1)}% (games ${summary.choiceCoverageGames ?? "?"}${(summary.noDecisionSpaceDecisions ?? 0) > 0 ? `, noDecisionSpace ${summary.noDecisionSpaceDecisions}` : ""})`
        : ""
    }`,
    `- declareEnd decisions ${agg.declareEnds}/${agg.totalPoints} (${agg.totalPoints > 0 ? ((agg.declareEnds / agg.totalPoints) * 100).toFixed(1) : "0.0"}%) — misalign anchor (cross-generation turtling signal)`,
    `- limits: a single game is never truncated; max lines ${limits.maxLines}; max chars ${limits.maxChars}; opening-class decision points (chooseActive/switchHands/rerollDice) included in full (a block the reflect digest does not cover)`,
    `- textifiers: modules.ts game_summary / decision_detail (evidence=engine-only; no oracle artifacts read; truncation cap raised to ${limits.maxChars} chars; in-line stateSignature redacted — full signatures in stateSignatures.jsonl; non-action decision points — chooseActive/switchHands/rerollDice/selectCard — are rendered once, in the non-action block of each game, so the game_summary rows for those methods are de-duplicated out of its text)`,
    `- outlier thresholds: coverage < ${(thresholds.coverageLower * 100).toFixed(1)}% (median ${(thresholds.coverageMedian * 100).toFixed(1)}% - 2σ[${thresholds.coverageStd.toFixed(4)}]) or rounds > ${thresholds.roundsP95.toFixed(1)} (P95)`,
    `- outlier games: ${outlierGames.length > 0 ? outlierGames.join(", ") : "(none)"}`,
    ``,
  ]

  const blocks: string[] = []
  const omittedGames: string[] = []
  let lines = header.length
  let chars = header.join("\n").length

  for (const game of games) {
    const bundle = bundles.get(game)!
    const trace = bundle.trace
    if (!trace) {
      omittedGames.push(game)
      continue
    }
    const per = summary.perGame.find((g) => g.gameDir === game)
    const outlierFlags = outlierGames.includes(game) ? " ｜ ⚠outlier" : ""
    // 逐局视角 = 该局执舵侧（trace.side），缺失 / 非法回落文件侧 0
    const side = perspectiveSideOf(trace.side, 0)
    const nonAction = trace.entries.filter((e) => e.method !== "action")
    // 去重（P1-5 收尾）：这些 seq 由本文件的 non-action 块唯一渲染，game_summary 里的
    // 同名行（switchHands / selectCard 代选点已进其可见面）必须剔除，避免双份证据
    const nonActionSeqs = new Set(nonAction.map((e) => e.seq))
    const anomalies = trace.entries.filter((e) => isAnomalyEntry(e))
    const blockLines: string[] = []
    blockLines.push(`## ${game} ｜ result ${trace.summary.result} ｜ rounds ${trace.summary.rounds} ｜ seed ${per?.seed ?? "?"} ｜ planSide ${per?.planSide ?? "?"}${outlierFlags}`)
    blockLines.push(`### non-action decision points (${nonAction.length}; includes opening class — a block game_summary does not cover)`)
    if (nonAction.length === 0) blockLines.push(`(none)`)
    for (const e of nonAction) blockLines.push(...renderNonActionEntry(game, e, side))
    // 2026-10-26 双口径批：并列给 choiceCoverage（旧 trace 无该键 ⇒ 行逐字节不变）
    const choiceCoverage = trace.summary.choiceCoverage
    const nds = trace.summary.decisionCounts.noDecisionSpace ?? 0
    const choiceLine = typeof choiceCoverage === "number"
      ? ` ｜ choiceCoverage ${(choiceCoverage * 100).toFixed(1)}% (${trace.summary.decisionCounts.ruleMatched}/${trace.summary.decisionCounts.total - (trace.summary.decisionCounts.selectCard ?? 0) - nds}${nds > 0 ? `, noDecisionSpace ${nds}` : ""})`
      : ""
    blockLines.push(``, `### action decision points (${trace.summary.decisionCounts.total}; rule matched ${trace.summary.decisionCounts.ruleMatched} / fallback ${trace.summary.decisionCounts.fallback}; coverage ${(trace.summary.coverage * 100).toFixed(1)}%${choiceLine})`)
    const gs = servedByKey.get(`game_summary:${game}`)
    if (gs !== undefined) {
      // 裁掉 game_summary 的头部行，只留逐决策点块（头部信息 fullDigest 块头已有）
      const idx = gs.indexOf("per decision point:")
      // 唯一渲染点纪律：非 action 条目只在上面的 non-action 块渲染一次（信息更全），
      // game_summary 段去重后只剩 action 行
      // P2-7：action 行由 modules.ts 渲染 ⇒ 这里按 seq 透传追加 infoFlow 归因段
      blockLines.push(appendInfoFlowToRows(dropRenderedDecisionRows(idx >= 0 ? gs.slice(idx) : gs, nonActionSeqs), trace.entries, side))
    } else {
      blockLines.push(`(game_summary textifier unavailable)`)
    }
    blockLines.push(``, `### anomaly decision_detail (${anomalies.length}: fallback / thenMiss / declareEnd; all included, no budget)`)
    if (anomalies.length === 0) blockLines.push(`(no anomalies)`)
    for (const e of anomalies) {
      const content = servedByKey.get(`decision_detail:${game}:${e.seq}`)
      blockLines.push(content ?? `(decision_detail ${game}:${e.seq} unavailable)`, ``)
    }
    blockLines.push(``)
    const text = blockLines.join("\n")
    const textLines = blockLines.length
    // 预算纪律：单局绝不截断；放不下的整局省略（保持单局完整性）
    if (lines + textLines > limits.maxLines || chars + text.length > limits.maxChars) {
      omittedGames.push(game)
      continue
    }
    blocks.push(text)
    lines += textLines
    chars += text.length
  }

  const tail = omittedGames.length > 0
    ? [``, `# … (${omittedGames.length} games omitted due to the global cap: ${omittedGames.join(", ")}; evidence for those games is in stateSignatures.jsonl / the side1 pack)`, ``]
    : [``]
  const text = [...header, ...blocks, ...tail].join("\n")
  return { text, lines: text.split("\n").length, chars: text.length, omittedGames }
}

/** pack 相对路径白名单（organize-run.ts 引用校验同源；manifest.files 为实际子集） */
export function evidenceFileWhitelist(side1Present: boolean): string[] {
  const base = ["fullDigest.txt", "stateSignatures.jsonl", "draw-sequence.md", "outliers.json", "plan.side0.json", "manifest.json"]
  return side1Present ? [...base, "side1/summary.side1.json", "side1/game-*/plan_trace.side1.json"] : base
}
