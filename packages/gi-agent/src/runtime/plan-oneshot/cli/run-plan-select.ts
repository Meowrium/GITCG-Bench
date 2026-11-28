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
 * plan:select — **best-of-K 选择器 CLI**（判据纯函数在 ../plan-select.ts；
 * 零收益判据在 ../noop-cast.ts；run 目录读取在 ./noop-cast-io.ts）。
 *
 * 用法（packages/gi-agent 目录内）：
 *
 *   pnpm run plan:select -- \
 *     --candidate <label>=<plan.json> [--candidate <label>=<plan.json> ...] \
 *     --reference <ref.json> --games <每方向局数> --seed-base <int> --out <dir> \
 *     [--opponent-deck-code <code>] [--concurrency <n>] [--game-version <v>] \
 *     [--trace-signatures full|lean] [--window 1|3] \
 *     [--min-casts <n>] [--min-paired-slots <n>] [--noop-tolerance <pp>]
 *
 * 流程（与 `output/decision-discipline-variance-20260917/run.sh` 的协议 v2 同形）：
 * 1. **双向小批**：每个候选跑两批（各 `--games` 局，`alternateFirstPlayer` 开、**同一 seedBase**）——
 *    `runs/<label>.candidate-vs-reference`（候选执舵 side0 命名档）与
 *    `runs/<label>.reference-vs-candidate`（参考执舵，候选为对手计划，落 `summary.side1.json`）。
 * 2. **配对记分**：候选配对胜 = dir1（候选执舵批）的 wins + dir2（参考执舵批，候选为对手计划）
 *    的 losses，配对负 = dir1.losses + dir2.wins，平局两边各半 ⇒ `winRate = (wins + 0.5·draws)/slots`
 *    （镜像 null 在 d1 上恒 50%，d7 是平局黑洞）。与 `variance/tools/analyze.py` 逐字同源。
 * 3. **零收益读数**：对 dir1（候选自己的 trace）跑 `loadNoopCastRun` + `aggregateNoopCasts`
 *    （判据 `oppHpDelta < 0 ∨ boardDelta > 0 ∨ energyDelta > 0`；口径见 noop-cast.ts / metrics §10.16）。
 * 4. **选择**：`selectPlanCandidate`（主键 noopShare 升序带容忍带 + 次键 winRate 降序）。
 * 5. **落盘**：选择报告 `<out>/select-report.json` + `<out>/report.md` + 选中计划
 *    `<out>/plan.selected.json` + 逐候选 run 目录 `<out>/runs/**`。
 *
 * 授权边界：**只写 `--out` 指定目录**（候选/参考计划文件只读）。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import type { Version } from "@gi-tcg/core"
import {
  assertOpponentAlignment,
  formatSeatPairCompleteness,
  loadPlanWithValidation,
  resolveBatchGameVersion,
  runPlanBatch,
  seatPairCompletenessOf,
  type PlanBatchSummary,
} from "../batch-runner.js"
import { aggregateNoopCasts, renderNoopCastLine, type NoopCastSide } from "../noop-cast.js"
import {
  PLAN_SELECT_DEFAULTS,
  renderPlanSelectionLine,
  renderPlanSelectionMarkdown,
  selectPlanCandidate,
  type PlanSelectionCandidate,
  type PlanSelectionOptions,
  type PlanSelectionResult,
} from "../plan-select.js"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import { loadNoopCastRun } from "./noop-cast-io.js"

// ── CLI 参数 ──────────────────────────────────────────────────────────

export interface PlanSelectCliArgs {
  /** 候选（label 唯一；label 是选择器的末位排序键与 run 目录名） */
  candidates: Array<{ label: string; planFile: string }>
  referencePlanFile: string
  /** 每个方向的对局数（配对槽 = 2 × games × 方向数） */
  games: number
  seedBase: number
  outDir: string
  /** 对手牌表；缺省 = 参考计划的 context.deckCode */
  opponentDeckCode: string | null
  concurrency: number
  /** 显式数据版本钉扎（config 侧）；缺省 = 计划共同版本 ?? CURRENT_VERSION */
  gameVersion: string | null
  traceSignatures: "full" | "lean"
  window: 1 | 3
  /** 版本错配时放行（降级 warning） */
  force: boolean
  /** 跳过起草-执行对手一致性断言（legacy 复现） */
  allowOpponentMismatch: boolean
  selection: PlanSelectionOptions
}

export const PLAN_SELECT_USAGE = [
  "用法：pnpm run plan:select -- \\",
  "  --candidate <label>=<plan.json> [--candidate ...] --reference <ref.json> \\",
  "  --games <每方向局数> --seed-base <int> --out <dir> \\",
  "  [--opponent-deck-code <code>] [--concurrency <n>] [--game-version <v>] \\",
  "  [--trace-signatures full|lean] [--window 1|3] [--force] [--allow-opponent-mismatch] \\",
  "  [--min-casts <n>] [--min-paired-slots <n>] [--noop-tolerance <pp>]",
  "",
  "说明：--games = **每个方向**的局数（候选 vs 参考 + 参考 vs 候选，同一 seedBase）；",
  "     只写 --out 指定目录（报告 + runs/<label>.* 批跑目录）。",
].join("\n")

const LABEL_RE = /^[A-Za-z0-9._-]+$/

function parsePositiveInt(raw: string | undefined, flag: string): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} 需为正整数，得到：${String(raw)}\n${PLAN_SELECT_USAGE}`)
  return n
}

/** 解析位置参数式候选：`<label>=<path>`；无 `=` 时 label = basename（去扩展名） */
export function parseCandidateSpec(spec: string): { label: string; planFile: string } {
  const eq = spec.indexOf("=")
  if (eq < 0) {
    const base = spec.split(/[\\/]/).pop() ?? spec
    const label = base.replace(/\.json$/i, "")
    if (label === "") throw new Error(`--candidate 无法推导 label：${spec}`)
    return { label, planFile: spec }
  }
  const label = spec.slice(0, eq)
  const planFile = spec.slice(eq + 1)
  if (planFile === "") throw new Error(`--candidate 缺少计划路径：${spec}\n${PLAN_SELECT_USAGE}`)
  return { label, planFile }
}

export function parsePlanSelectArgs(argv: readonly string[]): PlanSelectCliArgs {
  const args = argv.filter((a) => a !== "--")
  const candidates: Array<{ label: string; planFile: string }> = []
  let referencePlanFile = ""
  let games = 0
  let seedBase: number | null = null
  let outDir = ""
  let opponentDeckCode: string | null = null
  let concurrency = 4
  let gameVersion: string | null = null
  let traceSignatures: "full" | "lean" = "lean"
  let window: 1 | 3 = 1
  let force = false
  let allowOpponentMismatch = false
  let minCasts = PLAN_SELECT_DEFAULTS.minCasts
  let minPairedSlots = PLAN_SELECT_DEFAULTS.minPairedSlots
  let noopTolerance = PLAN_SELECT_DEFAULTS.noopTolerance

  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const next = (): string => {
      const v = args[++i]
      if (v === undefined) throw new Error(`${a} 需要参数\n${PLAN_SELECT_USAGE}`)
      return v
    }
    if (a === "--candidate") {
      const spec = parseCandidateSpec(next())
      if (!LABEL_RE.test(spec.label)) {
        throw new Error(`--candidate label 只允许 [A-Za-z0-9._-]（label 进 run 目录名与排序键）：${spec.label}`)
      }
      candidates.push(spec)
    } else if (a === "--reference") {
      referencePlanFile = next()
    } else if (a === "--games") {
      games = parsePositiveInt(next(), "--games")
    } else if (a === "--seed-base") {
      const n = Number(next())
      if (!Number.isInteger(n)) throw new Error(`--seed-base 需为整数，得到：${String(args[i])}\n${PLAN_SELECT_USAGE}`)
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
      if (v !== "full" && v !== "lean") throw new Error(`--trace-signatures 需为 full|lean，得到：${v}\n${PLAN_SELECT_USAGE}`)
      traceSignatures = v
    } else if (a === "--window") {
      const v = next()
      if (v !== "1" && v !== "3") throw new Error(`--window 需为 1|3，得到：${v}\n${PLAN_SELECT_USAGE}`)
      window = v === "1" ? 1 : 3
    } else if (a === "--force") {
      force = true
    } else if (a === "--allow-opponent-mismatch") {
      allowOpponentMismatch = true
    } else if (a === "--min-casts") {
      minCasts = parsePositiveInt(next(), "--min-casts")
    } else if (a === "--min-paired-slots") {
      minPairedSlots = parsePositiveInt(next(), "--min-paired-slots")
    } else if (a === "--noop-tolerance") {
      const pp = Number(next())
      if (!Number.isFinite(pp) || pp < 0) throw new Error(`--noop-tolerance 需为非负数（pp），得到：${String(args[i])}\n${PLAN_SELECT_USAGE}`)
      noopTolerance = pp / 100
    } else if (a.startsWith("--")) {
      throw new Error(`未知参数：${a}\n${PLAN_SELECT_USAGE}`)
    } else {
      throw new Error(`多余的位置参数：${a}\n${PLAN_SELECT_USAGE}`)
    }
  }

  if (candidates.length === 0) throw new Error(`至少需要 1 个 --candidate\n${PLAN_SELECT_USAGE}`)
  if (referencePlanFile === "") throw new Error(`必须提供 --reference\n${PLAN_SELECT_USAGE}`)
  if (games === 0) throw new Error(`必须提供 --games（每方向局数）\n${PLAN_SELECT_USAGE}`)
  if (seedBase === null) throw new Error(`必须提供 --seed-base\n${PLAN_SELECT_USAGE}`)
  if (outDir === "") throw new Error(`必须提供 --out（唯一写入边界）\n${PLAN_SELECT_USAGE}`)
  const labels = new Set<string>()
  for (const c of candidates) {
    if (labels.has(c.label)) throw new Error(`--candidate label 重复（label 是排序键与目录名，须唯一）：${c.label}`)
    labels.add(c.label)
  }
  return {
    candidates,
    referencePlanFile,
    games,
    seedBase,
    outDir,
    opponentDeckCode,
    concurrency,
    gameVersion,
    traceSignatures,
    window,
    force,
    allowOpponentMismatch,
    selection: { minCasts, minPairedSlots, noopTolerance },
  }
}

// ── 配对记分（协议 v2）────────────────────────────────────────────────

/** 候选的一个方向的配对读数（协议 v2：双向角色互换） */
export interface PairedScore {
  /** 候选配对胜 = dir1（候选执舵）的 wins + dir2（参考执舵）的 losses */
  wins: number
  losses: number
  draws: number
  /** 配对槽位 = wins + losses + draws */
  slots: number
  /** 决胜局数 = wins + losses（ΔWR 的分母） */
  decisive: number
  /** 平局按 0.5 记分：(wins + 0.5·draws)/slots；slots=0 → null */
  winRate: number | null
  /** 平局率 draws/slots；slots=0 → null（d7 平局黑洞必须与 winRate 同读） */
  drawRate: number | null
  /** 两侧归档计划 planId 相同 ⇒ 两个方向打的是同一棵树（配错臂），调用方须记 warning */
  planIdMismatch: boolean
  /** 两侧局数不一致（不一致 ⇒ 配对槽不对称） */
  gamesMismatch: boolean
  /**
   * B8 收尾（t32）：**候选座位成对完整性** —— 每个 raw seed 是否在「候选执舵批」与
   * 「候选作对手批」各出现一次且座位互异（合起来 side0 + side1 各一条有效结果）。
   *
   * `null` = 两侧 summary 至少一侧没有 `perGame`（旧产物 / 手造 fixture）⇒ 无从判断，
   * 读侧按"未记录"处理、不改变既有读数；`false` ⇒ 缺侧 / 重复侧 / 失败局：座位效应会与
   * seed 奇偶混淆，**winRate 不得作为采用依据**（`toSelectionCandidate` 会把它降为 null）。
   */
  seatPairComplete: boolean | null
  /** 成对完整性的可读一行（`seatPairComplete === null` 时说明原因） */
  seatPairLine: string
}

/**
 * 纯函数：候选侧两个方向的 summary → 配对读数（协议 v2 公式，与
 * `variance/tools/analyze.py` 的 `w = a.wins + b.losses` 逐字同源）。
 *
 * `candidateAsMain` = **候选执舵批**（dir1）的 `summary.json`；
 * `opponentAsMain` = **参考执舵批**（dir2）的 `summary.json`——该批里候选是**对手计划**
 * （其统计另落 `summary.side1.json`），所以「反向批主计划的 losses」就是候选的 wins。
 * ⚠️ 不要把 dir2 的 `summary.side1.json`（= 候选自己的统计）传进来：那会把候选的
 * losses 又加一遍（本轮实现曾踩此坑，读数与 analyze.py 差 2 个胜场）。
 */
export function pairedScoreOf(candidateAsMain: PlanBatchSummary, opponentAsMain: PlanBatchSummary): PairedScore {
  const wins = candidateAsMain.wins + opponentAsMain.losses
  const losses = candidateAsMain.losses + opponentAsMain.wins
  const draws = candidateAsMain.draws + opponentAsMain.draws
  const slots = wins + losses + draws
  const decisive = wins + losses
  // B8：候选的**座位**在两个方向上互补——dir2（候选作对手）里候选的座位 = 1 - planSide。
  // 只有两侧 summary 都带 perGame 时才谈得上判定；缺一侧就记 null（未记录），不改既有读数。
  const dir1 = candidateAsMain.perGame
  const dir2 = opponentAsMain.perGame
  let seatPairComplete: boolean | null = null
  let seatPairLine = "seat pairs: 两侧 summary 缺 perGame ⇒ 未记录（不据此判座位效应）"
  if (Array.isArray(dir1) && Array.isArray(dir2)) {
    const rows = [
      ...dir1.map((g) => ({ seed: g.seed, planSide: g.planSide })),
      ...dir2.map((g) => ({ seed: g.seed, planSide: (g.planSide === 0 ? 1 : 0) as 0 | 1 })),
    ]
    const completeness = seatPairCompletenessOf(rows)
    seatPairComplete = completeness.complete
    seatPairLine = "seat pairs: " + formatSeatPairCompleteness(completeness)
      + (completeness.complete ? "" : " ⇒ 座位效应与 seed 奇偶混淆，winRate 不作采用依据")
  }
  return {
    wins,
    losses,
    draws,
    slots,
    decisive,
    winRate: slots > 0 ? (wins + 0.5 * draws) / slots : null,
    drawRate: slots > 0 ? draws / slots : null,
    planIdMismatch: candidateAsMain.planId === opponentAsMain.planId,
    gamesMismatch: candidateAsMain.games !== opponentAsMain.games,
    seatPairComplete,
    seatPairLine,
  }
}

/** 读 plan:batch run 目录的 summary（side 0 = summary.json；side 1 = summary.side1.json）。缺文件 → null */
export async function readBatchSummary(runDir: string, side: NoopCastSide): Promise<PlanBatchSummary | null> {
  const name = side === 0 ? "summary.json" : "summary.side1.json"
  try {
    return JSON.parse(await readFile(join(runDir, name), "utf-8")) as PlanBatchSummary
  } catch {
    return null
  }
}

// ── 逐候选读数装配 ────────────────────────────────────────────────────

/** 零收益读数（noop-cast 口径；`share === null` = 无样本，**不得读作 0%**） */
export interface PlanSelectNoopReading {
  casts: number
  zeroEffect: number
  share: number | null
  games: number
  /** 判据口径行（诊断用） */
  line: string
}

export interface PlanSelectCandidateReading {
  id: string
  planFile: string
  planId: string
  runs: { candidateVsReference: string; referenceVsCandidate: string }
  paired: PairedScore
  noop: PlanSelectNoopReading
  warnings: string[]
}

/**
 * 纯函数：候选两批 summary + 零收益读数 → 候选读数（选择器输入的**唯一**装配点）。
 * `paired` 的 winRate 与 noopShare 直接进 `toSelectionCandidate`，不在这里做判据。
 *
 * `candidateAsOpponent`（dir2 的 `summary.side1.json`）只用于**身份核对**（候选在反向批里
 * 确实是对手计划、平局数一致），不参与配对记分——记分只看两个方向的主计划 summary。
 */
export function candidateReadingOf(input: {
  id: string
  planFile: string
  planId: string
  runs: { candidateVsReference: string; referenceVsCandidate: string }
  candidateAsMain: PlanBatchSummary
  opponentAsMain: PlanBatchSummary
  candidateAsOpponent?: PlanBatchSummary | null
  /**
   * 候选与参考是**同一个计划**（镜像 null 臂/自比校准臂）：两个方向的主计划 planId 相同是
   * **预期**的，不是换臂失败；此时配对读数恒 50%（0.5 记分）且主键没有区分意义。
   */
  sameAsReference?: boolean
  noop: PlanSelectNoopReading
}): PlanSelectCandidateReading {
  const paired = pairedScoreOf(input.candidateAsMain, input.opponentAsMain)
  const warnings: string[] = []
  if (paired.planIdMismatch && input.sameAsReference !== true) {
    warnings.push(
      `候选 ${input.id}：两个方向的主计划 planId 相同（${input.candidateAsMain.planId}）⇒ 反向批没有换臂（参考=候选？），配对记分不可信`,
    )
  }
  if (input.sameAsReference === true) {
    warnings.push(`候选 ${input.id}：候选即参考（镜像 null 臂）⇒ 配对读数恒 50%（0.5 记分），只能作校准/自证，不参与强度比较`)
  }
  if (paired.gamesMismatch) {
    warnings.push(`候选 ${input.id}：两侧局数不一致（${input.candidateAsMain.games} vs ${input.opponentAsMain.games}）⇒ 配对槽不对称`)
  }
  if (paired.decisive === 0) {
    warnings.push(`候选 ${input.id}：决胜局 0（全平局）⇒ winRate=${paired.winRate === null ? "null" : `${(paired.winRate * 100).toFixed(1)}%`}（0.5 记分），ΔWR 不可读`)
  }
  if (input.candidateAsOpponent === null || input.candidateAsOpponent === undefined) {
    warnings.push(`候选 ${input.id}：反向批缺 summary.side1.json ⇒ 无法核对候选身份与平局数一致性`)
  } else {
    if (input.candidateAsOpponent.planId !== input.candidateAsMain.planId) {
      warnings.push(
        `候选 ${input.id}：反向批的对手计划 planId=${input.candidateAsOpponent.planId} 与正向批候选 planId=${input.candidateAsMain.planId} 不一致 ⇒ 两方向打的不是同一棵树`,
      )
    }
    if (input.candidateAsOpponent.draws !== input.opponentAsMain.draws) {
      warnings.push(
        `候选 ${input.id}：反向批平局数不自洽（主计划 ${input.opponentAsMain.draws} vs 对手计划 ${input.candidateAsOpponent.draws}）⇒ 归档产物异常`,
      )
    }
  }
  return {
    id: input.id,
    planFile: input.planFile,
    planId: input.planId,
    runs: input.runs,
    paired,
    noop: input.noop,
    warnings,
  }
}

/** 纯函数：候选读数 → 选择器输入（winRate 平局 0.5 记分 / noopShare / casts / 配对槽） */
export function toSelectionCandidate(reading: PlanSelectCandidateReading): PlanSelectionCandidate {
  return {
    id: reading.id,
    // B8：座位未成对 ⇒ 候选的 winRate 不可作采用依据（降为 null，由选择器按"无强度读数"处理，
    // 不是当成 0%）。null（未记录）保持既有读数不变。
    winRate: reading.paired.seatPairComplete === false ? null : reading.paired.winRate,
    noopShare: reading.noop.share,
    casts: reading.noop.casts,
    pairedSlots: reading.paired.slots,
  }
}

/** 纯函数：读 run 目录（候选执舵批）→ 零收益读数；目录不可读时按无样本返回（不抛） */
export async function noopReadingOf(runDir: string, side: NoopCastSide, window: 1 | 3): Promise<PlanSelectNoopReading> {
  try {
    const input = await loadNoopCastRun(runDir, side, { window })
    const report = aggregateNoopCasts({
      rows: input.games.flatMap((g) => g.rows),
      side: input.side,
      perspective: input.perspective,
      mirroredGames: input.mirroredGames,
      games: input.games.length,
      runDir: input.runDir,
      window: input.window,
      warnings: input.warnings,
    })
    return {
      casts: report.casts,
      zeroEffect: report.zeroEffect,
      share: report.zeroEffectShare,
      games: report.games,
      line: renderNoopCastLine(report),
    }
  } catch {
    return { casts: 0, zeroEffect: 0, share: null, games: 0, line: "noop-cast 不可读（run 目录缺失 / 无 game-*）⇒ casts=0，零收益率 = n/a" }
  }
}

// ── 报告装配 ──────────────────────────────────────────────────────────

export interface PlanSelectParams {
  games: number
  seedBase: number
  concurrency: number
  traceSignatures: "full" | "lean"
  window: 1 | 3
  gameVersion: Version
  opponentDeckCode: string
  outDir: string
}

export interface PlanSelectReport {
  version: "PlanSelectV1"
  reference: { planFile: string; planId: string }
  params: PlanSelectParams
  candidates: PlanSelectCandidateReading[]
  selection: PlanSelectionResult
  guards: string[]
  warnings: string[]
}

/** 纯函数：逐候选读数 → 选择报告（不读盘；CLI 与回测驱动共用同一装配点） */
export function assemblePlanSelectReport(input: {
  reference: { planFile: string; planId: string }
  params: PlanSelectParams
  readings: readonly PlanSelectCandidateReading[]
  selectionOptions?: PlanSelectionOptions
  warnings?: readonly string[]
}): PlanSelectReport {
  if (input.readings.length === 0) throw new Error("plan:select：无候选读数（至少 1 个候选）")
  const selection = selectPlanCandidate(input.readings.map(toSelectionCandidate), input.selectionOptions)
  const warnings = [...(input.warnings ?? [])]
  for (const r of input.readings) warnings.push(...r.warnings)
  warnings.push(...selection.warnings)
  return {
    version: "PlanSelectV1",
    reference: input.reference,
    params: input.params,
    candidates: [...input.readings],
    selection,
    guards: [
      "配对口径 = 协议 v2（双向角色互换，同一 seedBase）：候选配对胜 = dir1（候选执舵）的 wins + dir2（参考执舵）的 losses；平局按 0.5 记分；ΔWR 的分母是决胜局数（W+L）——与 variance/tools/analyze.py 逐字同源。",
      "零收益读数取自 dir1（候选自己执舵的批，trace 逐局取头部 side）⇒ 与 plan:noop-stats 同一判据/读取层。",
      "d7 类慢速卡组：同树镜像 94–100% 平局（平局黑洞）⇒ drawRate 与 ΔWR 必须同读；决胜局 0 的候选 winRate 不可裁。",
      "选择规则与护栏见 plan-select.ts（主键 noopShare 升序带容忍带 + 次键 winRate 降序；缺失不当 0%）。",
    ],
    warnings,
  }
}

function pctOf(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 纯函数：报告 → markdown（参数 + 逐候选读数表 + 选择段 + 告警） */
export function renderPlanSelectMarkdown(report: PlanSelectReport): string {
  const out: string[] = []
  out.push("# plan:select 报告（best-of-K 选择器）")
  out.push("")
  out.push(`- ${renderPlanSelectionLine(report.selection)}`)
  out.push(`- reference = ${report.reference.planId}（${report.reference.planFile}）`)
  out.push(`- games/方向 = ${report.params.games} · seedBase = ${report.params.seedBase}`
    + ` · concurrency = ${report.params.concurrency} · traceSignatures = ${report.params.traceSignatures}`
    + ` · window = ${report.params.window}`)
  out.push(`- gameVersion = ${report.params.gameVersion} · opponentDeckCode = ${report.params.opponentDeckCode}`)
  out.push(`- outDir = ${report.params.outDir}`)
  out.push("")
  out.push("## 逐候选读数")
  out.push("")
  out.push("| 候选 | planId | W-L-D | 配对槽 | 决胜 | winRate(0.5) | 平局率 | casts | zeroEffect | noopShare | 名次 | 键 |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|")
  const rankById = new Map(report.selection.ranking.map((r) => [r.id, r]))
  for (const c of report.candidates) {
    const rank = rankById.get(c.id)
    out.push(
      `| ${c.id} | ${c.planId} | ${c.paired.wins}-${c.paired.losses}-${c.paired.draws} | ${c.paired.slots}`
      + ` | ${c.paired.decisive} | ${pctOf(c.paired.winRate)} | ${pctOf(c.paired.drawRate)}`
      + ` | ${c.noop.casts} | ${c.noop.zeroEffect} | ${pctOf(c.noop.share)}`
      + ` | ${rank?.rank ?? "?"} | ${rank?.key ?? "?"} |`,
    )
  }
  out.push("")
  out.push(renderPlanSelectionMarkdown(report.selection))
  out.push("## 报告口径护栏")
  out.push("")
  for (const g of report.guards) out.push(`- ${g}`)
  out.push("")
  out.push("## 逐候选 run 目录")
  out.push("")
  for (const c of report.candidates) {
    out.push(`- ${c.id}：\`${c.runs.candidateVsReference}\` + \`${c.runs.referenceVsCandidate}\`（noop: ${c.noop.line}）`)
  }
  out.push("")
  if (report.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of report.warnings) out.push(`- ${w}`)
    out.push("")
  }
  return out.join("\n")
}

// ── 运行 ──────────────────────────────────────────────────────────────

/** 候选 label → 批跑目录名的确定性映射（sanitize 已在参数解析阶段拒绝非法字符） */
export function runDirNamesOf(label: string): { candidateVsReference: string; referenceVsCandidate: string } {
  return {
    candidateVsReference: `${label}.candidate-vs-reference`,
    referenceVsCandidate: `${label}.reference-vs-candidate`,
  }
}

/** 计划共同的数据版本：全部声明必须一致（否则 fail-fast，避免两臂用不同词表对局） */
function commonDeclaredVersion(plans: readonly AnyGamePlanV1V2[]): string | undefined {
  const declared = [...new Set(plans.map((p) => p.context.gameVersion).filter((v): v is string => typeof v === "string" && v !== ""))]
  if (declared.length > 1) {
    throw new Error(`计划声明的 gameVersion 不一致（${declared.join(" / ")}）：请用 --game-version 显式钉扎，或统一计划版本`)
  }
  return declared[0]
}

/**
 * 读候选/参考计划 → 双向批跑 → 零样本读数 → 选择 → 只写 `--out`。
 * （真实对局路径：单测不覆盖，接线测试在 `assemblePlanSelectReport` / `pairedScoreOf` / 参数解析上。）
 */
export async function runPlanSelect(args: PlanSelectCliArgs): Promise<PlanSelectReport> {
  const outDir = resolve(args.outDir)
  const runsRoot = join(outDir, "runs")
  await mkdir(runsRoot, { recursive: true })

  const reference = await loadPlanWithValidation(args.referencePlanFile)
  const plans = await Promise.all(args.candidates.map(async (c) => ({
    ...c,
    plan: await loadPlanWithValidation(c.planFile),
  })))

  const declared = commonDeclaredVersion([reference, ...plans.map((p) => p.plan)])
  const { gameVersion, warnings: versionWarnings } = resolveBatchGameVersion(
    (args.gameVersion ?? undefined) as Version | undefined,
    declared as Version | undefined,
    { force: args.force },
  )
  for (const w of versionWarnings) console.warn(`[version warn] ${w}`)

  const opponentDeckCode = args.opponentDeckCode ?? reference.context.deckCode
  if (!args.allowOpponentMismatch) {
    for (const p of plans) assertOpponentAlignment(p.plan, opponentDeckCode)
  }

  const readings: PlanSelectCandidateReading[] = []
  for (const p of plans) {
    const runs = runDirNamesOf(p.label)
    const dir1 = join(runsRoot, runs.candidateVsReference)
    const dir2 = join(runsRoot, runs.referenceVsCandidate)
    console.log(`[plan:select] 候选 ${p.label}: 双向批跑 ${args.games}×2 局（seedBase=${args.seedBase}, alternateFirstPlayer）`)
    const dir1Summary = await runPlanBatch({
      plan: p.plan,
      planFilePath: p.planFile,
      opponent: { type: "plan", plan: reference },
      opponentDeckCode,
      games: args.games,
      seedBase: args.seedBase,
      alternateFirstPlayer: true,
      outDir: dir1,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${p.label} dir1] ${line}`),
    })
    const dir2Summary = await runPlanBatch({
      plan: reference,
      planFilePath: args.referencePlanFile,
      opponent: { type: "plan", plan: p.plan },
      opponentDeckCode,
      games: args.games,
      seedBase: args.seedBase,
      alternateFirstPlayer: true,
      outDir: dir2,
      concurrency: args.concurrency,
      gameVersion,
      traceSignatures: args.traceSignatures,
      onGameDone: (line) => console.log(`  [${p.label} dir2] ${line}`),
    })
    // dir2 的主计划 = 参考 ⇒ 配对记分用 dir2 的 summary.json（候选 = 该批的对手计划）；
    // dir2 的 summary.side1.json 只作身份核对（候选在两方向必须是同一棵树）。
    const opponentAsMain = dir2Summary
    const candidateAsOpponent = await readBatchSummary(dir2, 1)
    if (candidateAsOpponent === null) {
      console.warn(`[plan:select] 候选 ${p.label}：${join(dir2, "summary.side1.json")} 缺失（无法核对候选身份）`)
    }
    const noop = await noopReadingOf(dir1, 0, args.window)
    const reading = candidateReadingOf({
      id: p.label,
      planFile: p.planFile,
      planId: p.plan.planId,
      runs: { candidateVsReference: dir1, referenceVsCandidate: dir2 },
      candidateAsMain: dir1Summary,
      opponentAsMain,
      candidateAsOpponent,
      sameAsReference: p.plan.planId === reference.planId,
      noop,
    })
    readings.push(reading)
  }

  const report = assemblePlanSelectReport({
    reference: { planFile: args.referencePlanFile, planId: reference.planId },
    params: {
      games: args.games,
      seedBase: args.seedBase,
      concurrency: args.concurrency,
      traceSignatures: args.traceSignatures,
      window: args.window,
      gameVersion,
      opponentDeckCode,
      outDir,
    },
    readings,
    selectionOptions: args.selection,
    warnings: versionWarnings,
  })

  const jsonPath = join(outDir, "select-report.json")
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8")
  const mdPath = join(outDir, "report.md")
  await writeFile(mdPath, renderPlanSelectMarkdown(report), "utf-8")
  const selectedPlan = plans.find((p) => p.label === report.selection.selected.id)
  if (selectedPlan !== undefined) {
    await writeFile(join(outDir, "plan.selected.json"), `${JSON.stringify(selectedPlan.plan, null, 2)}\n`, "utf-8")
  }
  console.error(`[plan:select] ${renderPlanSelectionLine(report.selection)}`)
  console.error(`[plan:select] ${jsonPath} + ${mdPath}${selectedPlan !== undefined ? " + plan.selected.json" : ""}`)
  for (const w of report.warnings) console.error(`[plan:select] 告警: ${w}`)
  return report
}

async function main(): Promise<void> {
  const args = parsePlanSelectArgs(process.argv.slice(2))
  await runPlanSelect(args)
}

/**
 * 仅当本文件被直接执行时跑 CLI（被单测 / 其他模块 import 时不跑）。
 * 本文件同时导出读取层（`pairedScoreOf` / `candidateReadingOf` / `assemblePlanSelectReport`），
 * 测试要 import 它——与 `mcts/cli/run-ismcts-self-play.ts` 同一守卫写法。
 */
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
    console.error(`[plan:select] ${e instanceof Error ? e.message : String(e)}`)
    process.exit(1)
  }
}
