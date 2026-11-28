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
 * plan:arena — **协议 v3 CLI**（判据纯函数在 ../protocol-v3.ts）。
 *
 * 用法（packages/gi-agent 目录内）：
 *
 *   pnpm run plan:arena -- \
 *     --candidate <label>=<plan.json> [--candidate <label>=<plan.json> ...] \
 *     [--reference <label>=<plan.json> ...] [--arm <label>=<armId> ...] \
 *     --games <每对每方向局数> --seed-base <int> --out <dir> \
 *     [--opponent-deck-code <code>] [--concurrency <n>] [--game-version <v>] \
 *     [--trace-signatures full|lean] [--max-rounds <n>] \
 *     [--stall-draw <pp>] [--stall-round <ratio>] \
 *     [--allow-unverified-reference-arm] [--force] [--allow-opponent-mismatch]
 *
 * 与 `plan:select` 的分工：`plan:select` 是**选择器**（候选 + 单一参考 → top-1，契约冻结）；
 * `plan:arena` 是**测量器**（池内全配对 + 可选外部参考 → 全池评级 + 标准误 + 分辨力），
 * 不做选择、不改任何既有读数的字节。两者的配对记分公式同源（协议 v2 公式）。
 *
 * 流程：
 * 1. **调度**（`buildRoundRobinSchedule`）：候选池两两全配对；可选 `--reference` 与每个节点各配一条；
 *    ≥2 个参考时参考之间再互相桥接（BT 连通性）。参考树归属由 `guardArenaNodes` 机械核对
 *    （必须 `--arm <ref>=<armId>`；同源臂或同 planId 直接报错）——修的是 §6.4「参考=被测臂最弱树」。
 * 2. **双向批跑**：每条配对跑两批（各 `--games` 局，同 seedBase，`alternateFirstPlayer`）——
 *    `<a>.vs.<b>`（A 执舵）与 `<b>.vs.<a>`（B 执舵，A 为对手计划）。
 * 3. **配对读数**：`pairingReadingOf`（协议 v2 记分 + 0.5 记分 + drawRate + stall 表型）。
 * 4. **BT 汇总**：`fitBradleyTerry` 三个口径——主口径（平局半胜）、`decisive` 敏感性、
 *    排除 stall 敏感性（有 stall 配对时才跑）。
 * 5. **落盘**：`<out>/arena-report.json` + `<out>/report.md` + 每条批跑的 config
 *    `<out>/configs/<pair>.<dir>.json` + 逐批 run 目录 `<out>/runs/**`。
 *
 * 授权边界：**只写 `--out` 指定目录**（计划文件只读）。
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import {
  assertOpponentAlignment,
  loadPlanWithValidation,
  resolveBatchGameVersion,
  runPlanBatch,
  type PlanBatchSummary,
} from "../batch-runner.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import {
  ARENA_BT_DEFAULTS,
  DEFAULT_MAX_ROUNDS,
  buildRoundRobinSchedule,
  fitBradleyTerry,
  guardArenaNodes,
  pairingReadingOf,
  renderArenaMarkdown,
  roundRobinDesignTable,
  summarizeArenaNodes,
  type ArenaNode,
  type ArenaPairReading,
  type ArenaPairing,
  type ArenaResolvability,
  type ArenaStallOptions,
  type ArenaNodeReading,
  type BradleyTerryResult,
} from "../protocol-v3.js"
import { readBatchSummary } from "./run-plan-select.js"

// ── CLI 参数 ──────────────────────────────────────────────────────────

export interface PlanArenaCliArgs {
  candidates: Array<{ label: string; planFile: string }>
  references: Array<{ label: string; planFile: string }>
  /** label → 归属臂（参考树必填；候选可选） */
  arms: Record<string, string>
  /** 每对每方向局数（配对槽 = 2 × games × 配对数） */
  games: number
  seedBase: number
  outDir: string
  /** 对手牌表；缺省 = 逐配对取对手节点的 `context.deckCode` */
  opponentDeckCode: string | null
  concurrency: number
  gameVersion: string | null
  traceSignatures: "full" | "lean"
  stall: ArenaStallOptions
  allowUnverifiedReferenceArm: boolean
  force: boolean
  allowOpponentMismatch: boolean
}

export const PLAN_ARENA_USAGE = [
  "用法：pnpm run plan:arena -- \\",
  "  --candidate <label>=<plan.json> [--candidate ...] \\",
  "  [--reference <label>=<plan.json> ...] [--arm <label>=<armId> ...] \\",
  "  --games <每对每方向局数> --seed-base <int> --out <dir> \\",
  "  [--opponent-deck-code <code>] [--concurrency <n>] [--game-version <v>] \\",
  "  [--trace-signatures full|lean] [--max-rounds <n>] \\",
  "  [--stall-draw <pp>] [--stall-round <ratio>] \\",
  "  [--allow-unverified-reference-arm] [--force] [--allow-opponent-mismatch]",
  "",
  "说明：--reference 是可选的外部固定参考（**必须**用 --arm <label>=<armId> 声明归属臂，",
  "      且不得与被测候选同源）；--games 是**每对每方向**的局数（配对槽 = 2×games×配对数）；",
  "      只写 --out 指定目录（报告 + configs/ + runs/）。",
].join("\n")

const LABEL_RE = /^[A-Za-z0-9._-]+$/

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 需为正整数，得到：${String(raw)}\n${PLAN_ARENA_USAGE}`)
  return n
}

/** 解析 `<label>=<path>`；无 `=` 时 label = basename（去扩展名） */
export function parseArenaNodeSpec(spec: string, flag = "--candidate"): { label: string; planFile: string } {
  const eq = spec.indexOf("=")
  if (eq < 0) {
    const base = spec.split(/[\\/]/).pop() ?? spec
    const label = base.replace(/\.json$/i, "")
    if (label === "") throw new Error(`${flag} 无法推导 label：${spec}`)
    return { label, planFile: spec }
  }
  const label = spec.slice(0, eq)
  const planFile = spec.slice(eq + 1)
  if (planFile === "") throw new Error(`${flag} 缺少计划路径：${spec}\n${PLAN_ARENA_USAGE}`)
  if (label === "") throw new Error(`${flag} label 为空：${spec}\n${PLAN_ARENA_USAGE}`)
  return { label, planFile }
}

export function parsePlanArenaArgs(argv: readonly string[]): PlanArenaCliArgs {
  const args = argv.filter((a) => a !== "--")
  const candidates: Array<{ label: string; planFile: string }> = []
  const references: Array<{ label: string; planFile: string }> = []
  const arms: Record<string, string> = {}
  let games = 0
  let seedBase: number | null = null
  let outDir = ""
  let opponentDeckCode: string | null = null
  let concurrency = 4
  let gameVersion: string | null = null
  let traceSignatures: "full" | "lean" = "lean"
  let maxRounds = DEFAULT_MAX_ROUNDS
  let stallDrawRate = 0.5
  let stallRoundRatio = 0.9
  let allowUnverifiedReferenceArm = false
  let force = false
  let allowOpponentMismatch = false

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const next = (): string => {
      const v = args[++i]
      if (v === undefined) throw new Error(`${a} 需要参数\n${PLAN_ARENA_USAGE}`)
      return v
    }
    if (a === "--candidate" || a === "--reference") {
      const spec = parseArenaNodeSpec(next(), a)
      if (!LABEL_RE.test(spec.label)) {
        throw new Error(`${a} label 只允许 [A-Za-z0-9._-]（label 进 run 目录名与排序键）：${spec.label}`)
      }
      if (a === "--candidate") candidates.push(spec)
      else references.push(spec)
    } else if (a === "--arm") {
      const spec = next()
      const eq = spec.indexOf("=")
      if (eq <= 0) throw new Error(`--arm 需为 <label>=<armId>，得到：${spec}\n${PLAN_ARENA_USAGE}`)
      const label = spec.slice(0, eq)
      const arm = spec.slice(eq + 1)
      if (arm === "") throw new Error(`--arm 的 armId 为空：${spec}\n${PLAN_ARENA_USAGE}`)
      arms[label] = arm
    } else if (a === "--games") {
      games = parsePositiveInt(next(), "--games")
    } else if (a === "--seed-base") {
      const n = Number(next())
      if (!Number.isInteger(n)) throw new Error(`--seed-base 需为整数，得到：${String(args[i])}\n${PLAN_ARENA_USAGE}`)
      seedBase = n
    } else if (a === "--out") {
      outDir = next()
    } else if (a === "--opponent-deck-code") {
      opponentDeckCode = next()
    } else if (a === "--concurrency") {
      concurrency = parsePositiveInt(next(), "--concurrency")
    } else if (a === "--game-version") {
      gameVersion = next()
    } else if (a === "--trace-signatures") {
      const v = next()
      if (v !== "full" && v !== "lean") throw new Error(`--trace-signatures 需为 full|lean，得到：${v}\n${PLAN_ARENA_USAGE}`)
      traceSignatures = v
    } else if (a === "--max-rounds") {
      maxRounds = parsePositiveInt(next(), "--max-rounds")
    } else if (a === "--stall-draw") {
      const pp = Number(next())
      if (!Number.isFinite(pp) || pp < 0 || pp > 100) throw new Error(`--stall-draw 需为 0..100（pp），得到：${String(args[i])}\n${PLAN_ARENA_USAGE}`)
      stallDrawRate = pp / 100
    } else if (a === "--stall-round") {
      const r = Number(next())
      if (!Number.isFinite(r) || r <= 0 || r > 1) throw new Error(`--stall-round 需为 (0,1] 的比例，得到：${String(args[i])}\n${PLAN_ARENA_USAGE}`)
      stallRoundRatio = r
    } else if (a === "--allow-unverified-reference-arm") {
      allowUnverifiedReferenceArm = true
    } else if (a === "--force") {
      force = true
    } else if (a === "--allow-opponent-mismatch") {
      allowOpponentMismatch = true
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${PLAN_ARENA_USAGE}`)
    } else {
      throw new Error(`多余的位置参数：${a}\n${PLAN_ARENA_USAGE}`)
    }
  }

  if (candidates.length === 0) throw new Error(`至少需要 1 个 --candidate\n${PLAN_ARENA_USAGE}`)
  if (candidates.length + references.length < 2) {
    throw new Error(`至少需要 2 个节点（--candidate / --reference 合计）\n${PLAN_ARENA_USAGE}`)
  }
  if (games === 0) throw new Error(`必须提供 --games（每对每方向局数）\n${PLAN_ARENA_USAGE}`)
  if (seedBase === null) throw new Error(`必须提供 --seed-base\n${PLAN_ARENA_USAGE}`)
  if (outDir === "") throw new Error(`必须提供 --out（唯一写入边界）\n${PLAN_ARENA_USAGE}`)
  const labels = new Set<string>()
  for (const spec of [...candidates, ...references]) {
    if (labels.has(spec.label)) throw new Error(`节点 label 重复（label 是排序键与目录名，须唯一）：${spec.label}`)
    labels.add(spec.label)
  }
  return {
    candidates,
    references,
    arms,
    games,
    seedBase,
    outDir,
    opponentDeckCode,
    concurrency,
    gameVersion,
    traceSignatures,
    stall: { drawRateThreshold: stallDrawRate, roundCapRatio: stallRoundRatio, maxRounds },
    allowUnverifiedReferenceArm,
    force,
    allowOpponentMismatch,
  }
}

// ── 目录命名与装配 ────────────────────────────────────────────────────

/** 配对 → 两个方向的批跑目录名（确定性；A 执舵 = `<a>.vs.<b>`） */
export function arenaRunDirNamesOf(a: string, b: string): { aVsB: string; bVsA: string } {
  return { aVsB: `${a}.vs.${b}`, bVsA: `${b}.vs.${a}` }
}

/** 逐节点身份 + 计划（CLI 装配后的形态；进报告 JSON） */
export interface ArenaNodePlan {
  node: ArenaNode
  plan: AnyGamePlanV1V2
  planFile: string
  deckCode: string
}

export interface PlanArenaReport {
  version: "PlanArenaV1"
  params: {
    gamesPerPairPerDirection: number
    seedBase: number
    concurrency: number
    traceSignatures: "full" | "lean"
    gameVersion: Version
    opponentDeckCode: string | null
    outDir: string
    stall: Required<ArenaStallOptions>
    tieModePrimary: string
    /** 生效的 BT 旋钮 */
    bt: { maxIterations: number; tolerance: number; ridge: number }
  }
  nodes: Array<{ id: string; kind: string; arm?: string; planId: string; planFile: string; deckCode: string }>
  pairings: ArenaPairing[]
  pairs: ArenaPairReading[]
  nodeReadings: ArenaNodeReading[]
  bt: {
    primary: BradleyTerryResult
    decisive: BradleyTerryResult
    stallExcluded: BradleyTerryResult | null
  }
  /** 分辨力设计表（K × 目标 pp → 所需局数/方向）；报告用它论证局数选择 */
  designTable: ReturnType<typeof roundRobinDesignTable>
  /** 本次实际达成的分辨力（主口径；logit 判据 + δ 法参考） */
  achieved: {
    /** 最大的 logit 尺度 MDE80（换算成胜率优势百分点） */
    maxMde80Pp: number | null
    /** 最差的 15pp / 20pp 目标效应功效（对比集合上的最小值；越小越差） */
    minPower15pp: number | null
    minPower20pp: number | null
    /** δ 法 95% 半宽（百分点；近 50% 处有效，对 |θ|≳0.5 偏保守） */
    maxHalfWidth95Pp: number | null
    minHalfWidth95Pp: number | null
    contrastCount: number
    uninformativeCount: number
  }
  guards: string[]
  warnings: string[]
}

function summarizeAchieved(bt: BradleyTerryResult): PlanReportAchieved {
  const widths = bt.contrasts
    .filter((c) => !c.uninformative && c.resolvability !== null)
    .map((c) => c.resolvability as ArenaResolvability)
  const uninformative = bt.contrasts.filter((c) => c.uninformative).length
  if (widths.length === 0) {
    return {
      maxMde80Pp: null, minPower15pp: null, minPower20pp: null,
      maxHalfWidth95Pp: null, minHalfWidth95Pp: null,
      contrastCount: bt.contrasts.length, uninformativeCount: uninformative,
    }
  }
  return {
    maxMde80Pp: Math.max(...widths.map((w) => w.mde80Pp)),
    minPower15pp: Math.min(...widths.map((w) => w.power15pp)),
    minPower20pp: Math.min(...widths.map((w) => w.power20pp)),
    maxHalfWidth95Pp: Math.max(...widths.map((w) => w.halfWidth95Pp)),
    minHalfWidth95Pp: Math.min(...widths.map((w) => w.halfWidth95Pp)),
    contrastCount: bt.contrasts.length,
    uninformativeCount: uninformative,
  }
}

type PlanReportAchieved = PlanArenaReport["achieved"]

/** 纯函数：逐配对读数 + 节点 → BT 观测（把 `stall` 带进 BT 以支持 excludeStall 敏感性口径） */
export function btObservationsOf(readings: readonly ArenaPairReading[]): Array<{
  a: string
  b: string
  aWins: number
  bWins: number
  draws: number
  stall: boolean
}> {
  return readings
    .filter((r) => !r.missing)
    .map((r) => ({ a: r.a, b: r.b, aWins: r.aWins, bWins: r.bWins, draws: r.draws, stall: r.stall.stall }))
}

/** 纯函数：报告装配（不读盘；CLI 与单测共用同一装配点） */
export function assemblePlanArenaReport(input: {
  params: PlanArenaReport["params"]
  nodes: readonly ArenaNodePlan[]
  pairings: readonly ArenaPairing[]
  pairs: readonly ArenaPairReading[]
  bt?: { maxIterations?: number; tolerance?: number; ridge?: number }
  guards: readonly string[]
  warnings: readonly string[]
}): PlanArenaReport {
  const observations = btObservationsOf(input.pairs)
  const bb = {
    maxIterations: input.bt?.maxIterations ?? ARENA_BT_DEFAULTS.maxIterations,
    tolerance: input.bt?.tolerance ?? ARENA_BT_DEFAULTS.tolerance,
    ridge: input.bt?.ridge ?? ARENA_BT_DEFAULTS.ridge,
  }
  const ids = input.nodes.map((n) => n.node.id)
  const primary = fitBradleyTerry(observations, ids, { ...bb, tieMode: "half" })
  const decisive = fitBradleyTerry(observations, ids, { ...bb, tieMode: "decisive" })
  const hasStall = input.pairs.some((r) => r.stall.stall)
  const stallExcluded = hasStall
    ? fitBradleyTerry(observations, ids, { ...bb, tieMode: "half", excludeStall: true })
    : null
  return {
    version: "PlanArenaV1",
    params: input.params,
    nodes: input.nodes.map((n) => ({
      id: n.node.id,
      kind: n.node.kind,
      ...(n.node.arm !== undefined ? { arm: n.node.arm } : {}),
      planId: n.plan.planId,
      planFile: n.planFile,
      deckCode: n.deckCode,
    })),
    pairings: [...input.pairings],
    pairs: [...input.pairs],
    nodeReadings: summarizeArenaNodes(input.nodes.map((n) => n.node), input.pairs),
    bt: { primary, decisive, stallExcluded },
    designTable: roundRobinDesignTable([2, 3, 4, 5, 6, 8, 10], [15, 20]),
    achieved: summarizeAchieved(primary),
    guards: [...input.guards],
    warnings: [...input.warnings],
  }
}

/** 纯函数：报告 → markdown（含协议 v3 段落 + 设计表 + 逐批 config 清单） */
export function renderPlanArenaMarkdown(report: PlanArenaReport): string {
  const out: string[] = []
  out.push("# plan:arena 报告（协议 v3：round-robin + Bradley-Terry）")
  out.push("")
  out.push(`- 池大小 K = ${report.nodes.filter((n) => n.kind === "candidate").length}`
    + ` · 参考 ${report.nodes.filter((n) => n.kind === "reference").length} 个 · 配对数 = ${report.pairings.length}`
    + ` · 每对每方向 ${report.params.gamesPerPairPerDirection} 局 · 总局数 = ${report.pairings.length * 2 * report.params.gamesPerPairPerDirection}`)
  out.push(`- seedBase = ${report.params.seedBase} · concurrency = ${report.params.concurrency}`
    + ` · traceSignatures = ${report.params.traceSignatures} · gameVersion = ${report.params.gameVersion}`)
  out.push(`- stall 判据：drawRate ≥ ${(report.params.stall.drawRateThreshold * 100).toFixed(1)}% 或`
    + ` max(avgRounds)/${report.params.stall.maxRounds} ≥ ${report.params.stall.roundCapRatio}（且 draws>0）`)
  out.push(`- 达成分辨力（主口径，logit 判据）：对比 ${report.achieved.contrastCount} 条，不可识别 ${report.achieved.uninformativeCount} 条，`
    + `最大 MDE80 ${report.achieved.maxMde80Pp === null ? "n/a" : `${report.achieved.maxMde80Pp.toFixed(1)}pp`}`
    + ` · 最差功效 15pp ${report.achieved.minPower15pp === null ? "n/a" : `${(report.achieved.minPower15pp * 100).toFixed(0)}%`}`
    + ` / 20pp ${report.achieved.minPower20pp === null ? "n/a" : `${(report.achieved.minPower20pp * 100).toFixed(0)}%`}`
    + ` · δ 法 95% 半宽（近 50% 处，保守）${report.achieved.maxHalfWidth95Pp === null ? "n/a" : `${report.achieved.maxHalfWidth95Pp.toFixed(1)}pp`}`)
  out.push("")
  out.push("## 节点")
  out.push("")
  out.push("| 节点 | 角色 | 臂 | planId | 牌表 | 计划文件 |")
  out.push("|---|---|---|---|---|---|")
  for (const n of report.nodes) {
    out.push(`| ${n.id} | ${n.kind} | ${n.arm ?? "?"} | ${n.planId} | ${n.deckCode.slice(0, 12)}… | ${n.planFile} |`)
  }
  out.push("")
  out.push(renderArenaMarkdown({
    title: "协议 v3 读数",
    params: {
      games: `${report.params.gamesPerPairPerDirection}/方向/配对`,
      seedBase: report.params.seedBase,
      totalGames: report.pairings.length * 2 * report.params.gamesPerPairPerDirection,
    },
    nodeReadings: report.nodeReadings,
    pairReadings: report.pairs,
    bt: report.bt.primary,
    warnings: report.warnings,
    guards: report.guards,
  }))
  out.push("")
  out.push("## 敏感性口径：decisive（平局丢弃）")
  out.push("")
  out.push(renderBtContrastTableOf(report.bt.decisive))
  out.push("")
  if (report.bt.stallExcluded !== null) {
    out.push("## 敏感性口径：排除 stall 配对")
    out.push("")
    out.push(renderBtContrastTableOf(report.bt.stallExcluded))
    out.push("")
  }
  out.push("## 分辨力设计表（K 池 round-robin：所需局数/方向；判据建在 logit 尺度）")
  out.push("")
  out.push("| K | 目标 ΔWR | w=p(1−p) | θ*=logit(p) | 95% CI 恰好排除（局/方向） | MDE80（局/方向） | 总局数（CI 口径 / MDE80） |")
  out.push("|---:|---:|---:|---:|---:|---:|---|")
  for (const row of report.designTable) {
    out.push(`| ${row.poolSize} | ${row.targetPp}pp | ${row.winVariance.toFixed(4)} | ${row.targetTheta.toFixed(4)}`
      + ` | ${row.gamesPerDirectionHalfWidth95} | ${row.gamesPerDirectionMde80}`
      + ` | ${row.gamesTotalHalfWidth95} / ${row.gamesTotalMde80} |`)
  }
  out.push("")
  out.push("## 逐批 run 目录")
  out.push("")
  for (const p of report.pairs) {
    out.push(`- ${p.a} × ${p.b}：\`${p.runs.aVsB}\` + \`${p.runs.bVsA}\`（${p.stall.detail}）`)
  }
  out.push("")
  return out.join("\n")
}

function renderBtContrastTableOf(bt: BradleyTerryResult): string {
  const out: string[] = []
  out.push(`（tieMode=${bt.tieMode} · anchor=${bt.anchorId ?? "—"} · converged=${bt.converged} · fitted=${bt.fittedIds.length}`
    + ` · 不可识别节点=${bt.disconnectedIds.length}）`)
  out.push("")
  out.push("† `ΔWR` 与两个 CI 均为**文档 ΔWR 口径**（docs §10.18）= `(2σ(Δθ) − 1)·100`，与 `pairs[].deltaWR`、`MDE80(θ→pp)` 同尺度；"
    + "主 CI 用 logistic 反变换（`ci95Method=\"logistic\"`），‡ δ 法列仅作参考（`|Δθ| ≳ 0.5` 时偏宽）。")
  out.push("")
  out.push("| A | B | Δθ | SE(Δθ) | ΔWR(A−B)† | 95% CI(A−B)†（logistic） | 95% CI（δ 法参考）‡ | 功效@15pp | 功效@20pp | MDE80(θ→pp) |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|")
  for (const c of bt.contrasts) {
    out.push(`| ${c.a} | ${c.b} | ${c.deltaLogit.toFixed(4)} | ${c.seLogit === null ? "n/a" : c.seLogit.toFixed(4)}`
      + ` | ${c.deltaWRpp.toFixed(1)}pp`
      + ` | ${c.ci95 === null ? "n/a" : `[${c.ci95.lowPp.toFixed(1)}, ${c.ci95.highPp.toFixed(1)}]pp`}`
      + ` | ${c.ci95DeltaMethodPp === null ? "n/a" : `[${c.ci95DeltaMethodPp.lowPp.toFixed(1)}, ${c.ci95DeltaMethodPp.highPp.toFixed(1)}]pp`}`
      + ` | ${c.resolvability === null ? "n/a" : `${(c.resolvability.power15pp * 100).toFixed(0)}%`}`
      + ` | ${c.resolvability === null ? "n/a" : `${(c.resolvability.power20pp * 100).toFixed(0)}%`}`
      + ` | ${c.resolvability === null ? "n/a" : `${c.resolvability.mde80Pp.toFixed(1)}pp`} |`)
  }
  return out.join("\n")
}

// ── 运行 ──────────────────────────────────────────────────────────────

/** 计划共同的数据版本：全部声明必须一致（否则 fail-fast） */
function commonDeclaredVersion(plans: readonly AnyGamePlanV1V2[]): string | undefined {
  const declared = [...new Set(plans.map((p) => p.context.gameVersion).filter((v): v is string => typeof v === "string" && v !== ""))]
  if (declared.length > 1) {
    throw new Error(`计划声明的 gameVersion 不一致（${declared.join(" / ")}）：请用 --game-version 显式钉扎，或统一计划版本`)
  }
  return declared[0]
}

/** 批跑 config 的落盘形态（可被 `pnpm run plan:batch -- <config>` 直接复跑） */
export interface ArenaBatchConfigFile {
  planFile: string
  opponent: { type: "plan"; planFile: string }
  opponentDeckCode: string
  games: number
  seedBase: number
  alternateFirstPlayer: boolean
  concurrency: number
  outDir: string
  gameVersion: string
  traceSignatures: "full" | "lean"
  force?: boolean
}

/**
 * 纯函数：一条批跑的 config（写盘用）。
 * `outDir` 一律规范化成**正斜杠**（§6.6 的 MSYS/ENOENT 坑：config 里的路径必须是 `D:/...`）。
 * 计划路径由调用方原样透传（CLI 接受 `D:/...` 形态）。
 */
export function arenaBatchConfigOf(input: {
  planFile: string
  opponentPlanFile: string
  opponentDeckCode: string
  games: number
  seedBase: number
  concurrency: number
  outDir: string
  gameVersion: string
  traceSignatures: "full" | "lean"
  force?: boolean
}): ArenaBatchConfigFile {
  return {
    planFile: input.planFile,
    opponent: { type: "plan", planFile: input.opponentPlanFile },
    opponentDeckCode: input.opponentDeckCode,
    games: input.games,
    seedBase: input.seedBase,
    alternateFirstPlayer: true,
    concurrency: input.concurrency,
    outDir: input.outDir.replace(/\\/g, "/"),
    gameVersion: input.gameVersion,
    traceSignatures: input.traceSignatures,
    ...(input.force === true ? { force: true } : {}),
  }
}

/**
 * 读节点计划 → 调度 → 逐配对双向批跑 → BT → 只写 `--out`。
 * （真实对局路径单测不覆盖；接线测试在 `parsePlanArenaArgs` / `guardArenaNodes` /
 * `assemblePlanArenaReport` / `arenaBatchConfigOf` / `arenaRunDirNamesOf` 上。）
 */
export async function runPlanArena(args: PlanArenaCliArgs): Promise<PlanArenaReport> {
  const outDir = resolve(args.outDir)
  const runsRoot = join(outDir, "runs")
  const configsRoot = join(outDir, "configs")
  await mkdir(runsRoot, { recursive: true })
  await mkdir(configsRoot, { recursive: true })

  const specs = [...args.candidates, ...args.references]
  const cache = new Map<string, AnyGamePlanV1V2>()
  const nodes: ArenaNodePlan[] = []
  for (const spec of specs) {
    let plan = cache.get(spec.planFile)
    if (plan === undefined) {
      plan = await loadPlanWithValidation(spec.planFile)
      cache.set(spec.planFile, plan)
    }
    const kind = args.candidates.some((c) => c.label === spec.label) ? "candidate" as const : "reference" as const
    nodes.push({
      node: {
        id: spec.label,
        kind,
        planFile: spec.planFile,
        planId: plan.planId,
        ...(args.arms[spec.label] !== undefined ? { arm: args.arms[spec.label] } : {}),
        deckCode: plan.context.deckCode,
      },
      plan,
      planFile: spec.planFile,
      deckCode: plan.context.deckCode,
    })
  }

  const guard = guardArenaNodes(nodes.map((n) => n.node), { allowUnverifiedReferenceArm: args.allowUnverifiedReferenceArm })
  if (guard.errors.length > 0) {
    throw new Error(`协议 v3 参考树归属守卫未通过：\n- ${guard.errors.join("\n- ")}\n（§6.4：参考树必须不属于被测臂）`)
  }

  const schedule = buildRoundRobinSchedule(nodes.map((n) => n.node))
  const declared = commonDeclaredVersion(nodes.map((n) => n.plan))
  const { gameVersion, warnings: versionWarnings } = resolveBatchGameVersion(
    (args.gameVersion ?? undefined) as Version | undefined,
    declared as Version | undefined,
    { force: args.force },
  )
  for (const w of versionWarnings) console.warn(`[version warn] ${w}`)

  const byId = new Map(nodes.map((n) => [n.node.id, n]))
  const warnings: string[] = [...guard.warnings, ...schedule.warnings, ...versionWarnings]
  const decks = [...new Set(nodes.map((n) => n.deckCode))]
  if (decks.length > 1) {
    warnings.push(
      `跨牌表 arena（${decks.length} 个不同 deckCode）⇒ 两侧计划的对手假设可能错配；`
      + `读数可读但「起草-执行对手一致性」需人工确认`,
    )
  }

  const pairs: ArenaPairReading[] = []
  for (const pairing of schedule.pairings) {
    const na = byId.get(pairing.a)!
    const nb = byId.get(pairing.b)!
    const runs = arenaRunDirNamesOf(pairing.a, pairing.b)
    const dirAB = join(runsRoot, runs.aVsB)
    const dirBA = join(runsRoot, runs.bVsA)
    const deckOfA = args.opponentDeckCode ?? nb.deckCode
    const deckOfB = args.opponentDeckCode ?? na.deckCode
    const cfgAB = arenaBatchConfigOf({
      planFile: na.planFile, opponentPlanFile: nb.planFile, opponentDeckCode: deckOfA,
      games: args.games, seedBase: args.seedBase, concurrency: args.concurrency, outDir: dirAB,
      gameVersion, traceSignatures: args.traceSignatures,
      ...(args.force ? { force: true } : {}),
    })
    const cfgBA = arenaBatchConfigOf({
      planFile: nb.planFile, opponentPlanFile: na.planFile, opponentDeckCode: deckOfB,
      games: args.games, seedBase: args.seedBase, concurrency: args.concurrency, outDir: dirBA,
      gameVersion, traceSignatures: args.traceSignatures,
      ...(args.force ? { force: true } : {}),
    })
    await writeFile(join(configsRoot, `${runs.aVsB}.json`), `${JSON.stringify(cfgAB, null, 2)}\n`, "utf-8")
    await writeFile(join(configsRoot, `${runs.bVsA}.json`), `${JSON.stringify(cfgBA, null, 2)}\n`, "utf-8")

    if (!args.allowOpponentMismatch) {
      assertOpponentAlignment(na.plan, deckOfA)
      assertOpponentAlignment(nb.plan, deckOfB)
    }

    console.log(`[plan:arena] 配对 ${pairing.a} × ${pairing.b}（${pairing.kind}）：双向 ${args.games}×2 局（seedBase=${args.seedBase}）`)
    const aVsB = await runPlanBatch({
      plan: na.plan,
      planFilePath: na.planFile,
      opponent: { type: "plan", plan: nb.plan },
      opponentDeckCode: deckOfA,
      games: args.games,
      seedBase: args.seedBase,
      alternateFirstPlayer: true,
      outDir: dirAB,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${pairing.a} dir1] ${line}`),
    })
    const bVsA = await runPlanBatch({
      plan: nb.plan,
      planFilePath: nb.planFile,
      opponent: { type: "plan", plan: na.plan },
      opponentDeckCode: deckOfB,
      games: args.games,
      seedBase: args.seedBase,
      alternateFirstPlayer: true,
      outDir: dirBA,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${pairing.b} dir2] ${line}`),
    })
    // §6.8：反向批的 summary.side1.json 只作身份核对（A 在反向批里确实是对手计划）；
    // 配对记分只用两个方向的主计划 summary（bVsA）。
    const aAsOpponent = await readBatchSummary(dirBA, 1)
    if (aAsOpponent === null) {
      warnings.push(`配对 ${pairing.a}×${pairing.b}：反向批缺 summary.side1.json ⇒ 无法核对 A 的身份与平局数一致性`)
    } else {
      if (aAsOpponent.planId !== na.plan.planId) {
        warnings.push(
          `配对 ${pairing.a}×${pairing.b}：反向批的对手 planId=${aAsOpponent.planId} 与节点 A 的 planId=${na.plan.planId}`
          + ` 不一致 ⇒ 两方向打的不是同一棵树`,
        )
      }
      if (aAsOpponent.draws !== bVsA.draws) {
        warnings.push(
          `配对 ${pairing.a}×${pairing.b}：反向批平局数不自洽（主计划 ${bVsA.draws} vs 对手计划 ${aAsOpponent.draws}）`,
        )
      }
    }
    const reading = pairingReadingOf({
      a: pairing.a,
      b: pairing.b,
      kind: pairing.kind,
      runs: { aVsB: dirAB, bVsA: dirBA },
      aVsB: aVsB as PlanBatchSummary,
      bVsA: bVsA as PlanBatchSummary,
      stall: args.stall,
    })
    pairs.push(reading)
    for (const w of reading.warnings) console.warn(`[plan:arena] ${w}`)
  }

  const report = assemblePlanArenaReport({
    params: {
      gamesPerPairPerDirection: args.games,
      seedBase: args.seedBase,
      concurrency: args.concurrency,
      traceSignatures: args.traceSignatures,
      gameVersion,
      opponentDeckCode: args.opponentDeckCode,
      outDir,
      stall: {
        drawRateThreshold: args.stall.drawRateThreshold ?? 0.5,
        roundCapRatio: args.stall.roundCapRatio ?? 0.9,
        maxRounds: args.stall.maxRounds ?? DEFAULT_MAX_ROUNDS,
      },
      tieModePrimary: "half",
      bt: { maxIterations: ARENA_BT_DEFAULTS.maxIterations, tolerance: ARENA_BT_DEFAULTS.tolerance, ridge: ARENA_BT_DEFAULTS.ridge },
    },
    nodes,
    pairings: schedule.pairings,
    pairs,
    guards: schedule.guards,
    warnings,
  })

  const jsonPath = join(outDir, "arena-report.json")
  const mdPath = join(outDir, "report.md")
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  await writeFile(mdPath, renderPlanArenaMarkdown(report), "utf-8")
  console.error(`[plan:arena] 配对数=${pairs.length} 总局数=${pairs.length * 2 * args.games}`
    + ` · 主口径最大 95% 半宽=${report.achieved.maxHalfWidth95Pp === null ? "n/a" : `${report.achieved.maxHalfWidth95Pp.toFixed(1)}pp`}`
    + ` · 最大 MDE80=${report.achieved.maxMde80Pp === null ? "n/a" : `${report.achieved.maxMde80Pp.toFixed(1)}pp`}`)
  console.error(`[plan:arena] ${jsonPath} + ${mdPath}`)
  for (const w of report.warnings) console.error(`[plan:arena] 告警: ${w}`)
  return report
}

async function main(): Promise<void> {
  const args = parsePlanArenaArgs(process.argv.slice(2))
  await runPlanArena(args)
}

const isMainModule = typeof (import.meta as { main?: boolean }).main === "boolean"
  ? (import.meta as { main: boolean }).main
  : (() => {
      try {
        const argv1 = process.argv[1]
        if (!argv1) return false
        const here = new URL(import.meta.url).pathname
        const norm = (p: string): string => p.replace(/^\/([A-Za-z]:)/, "$1")
        return norm(here) === norm(argv1.replace(/\\/g, "/"))
      } catch {
        return false
      }
    })()

if (isMainModule) {
  try {
    await main()
  } catch (e) {
    console.error(`[plan:arena] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
