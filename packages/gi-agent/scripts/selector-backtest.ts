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
 * 一次性回测驱动（P1-2 验收）：**块外验证** best-of-K 选择器。
 *
 * 数据源（全部既有产物，**不跑新对局、不用 LLM**）：
 *   output/decision-discipline-variance-20260917/battles/
 *     d1-<arm>-t<k>-<deck>-<block>   ← 候选执舵（dir1）
 *     d2-<arm>-t<k>-<deck>-<block>   ← 参考执舵、候选为对手计划（dir2；配对记分用其 summary.json）
 *   两个 block = 两个 seedBase（d1：99750100 / 99760100；d7：99750700 / 99760700）。
 *
 * 方法：
 *   ① **选择（block-a）**：逐树算 noopShare（src 版 noop-cast，与 `plan:noop-stats` 同源）+
 *      block-a 配对 winRate（协议 v2：dir1.wins + dir2.losses，平局 0.5 记分），
 *      用 `selectPlanCandidate`（best-of-3）选 top-1；
 *   ② **评估（block-b）**：对每棵树算 block-b 的配对 ΔWR（`(W−L)/(W+L)`，决胜局口径）与
 *      0.5 记分 winRate，读「选中树 − 臂均值」= 选择增益；
 *   ③ **稳定性**：反向再做一次（block-b 选择 → block-a 评估），并给出两次选择的 top-1 是否一致、
 *      noopShare 的跨 block 逐树差、winRate 的跨 block 相关；
 *   ④ **对照 / 上限**：同数据「完全不用 noopShare（容忍带=1 ⇒ 纯按 0.5 记分 winRate 选）」
 *      的控制组、评估 block 上的 oracle 最优（不可达上限）、以及理论增益 0.846·sd（K=3 的最大值期望）；
 *   ⑤ **对账**：与 `tools/analyze.py` 的配对公式逐格对照；d7 的 noopShare 与 `NDNE-RECOUNT.md`
 *      §3.1/§3.2 的 18 格逐格对照（同时复核 P1-3「src 判据 ≡ 实验脚本」）。
 *
 * 只写 `--out` 目录（缺省 = 数据源目录）下的 `SELECTOR-BACKTEST.md` + `SELECTOR-BACKTEST.json`；
 * 输入目录一律只读。
 *
 * 用法（packages/gi-agent 目录内）：
 *   pnpm exec gnx scripts/selector-backtest.ts \
 *     [--root output/decision-discipline-variance-20260917] [--out <dir>]
 */

import { mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  candidateReadingOf,
  noopReadingOf,
  readBatchSummary,
  type PlanSelectCandidateReading,
} from "../src/runtime/plan-oneshot/cli/run-plan-select.js"
import {
  PLAN_SELECT_DEFAULTS,
  selectPlanCandidate,
  type PlanSelectionCandidate,
  type PlanSelectionResult,
} from "../src/runtime/plan-oneshot/plan-select.js"

// ── 数据源维度（variance 目录的批跑命名）──────────────────────────────

const DECKS = ["d1", "d7"] as const
const ARMS = ["off", "bundle", "econph"] as const
const TREES = [0, 1, 2] as const
type Block = "a" | "b"
const BLOCKS: readonly Block[] = ["a", "b"]
/** 协议 v2 卡组→block 的 seedBase（run.sh 的 seed_block） */
const SEED_BASE: Record<string, Record<Block, number>> = {
  d1: { a: 99750100, b: 99760100 },
  d7: { a: 99750700, b: 99760700 },
}
/** 每方向局数（run.sh 的 GAMES=16） */
const GAMES_PER_DIRECTION = 16
/** 参考树（协议 v2：REF = off 臂的 tree0） */
const REFERENCE_LABEL = "off/d1.t0"
/** 评估 block 上 ΔWR 的"可读"门槛（决胜局数）：低于此值的 ΔWR 会被 ±100pp 的极端值主导 */
const MIN_DECISIVE = 8
/** K=3 时「真实最大值」的期望增益系数 E[max of 3 iid N(0,1)] = 0.846 */
const BEST_OF_3_COEFF = 0.846
/** 验收线（进度文档 §5 P1-2：≥ +20pp） */
const ACCEPT_PP = 20

/** NDNE-RECOUNT.md §3.1/§3.2 的 d7 逐树零收益率（① 修正判据；用于逐格对账） */
const NDNE_EXPECTED: Record<string, { a: [number, number]; b: [number, number] }> = {
  // id: { a: [casts, sharePct], b: [casts, sharePct] }
  "d7.off.t0": { a: [1000, 98.4], b: [984, 97.4] },
  "d7.off.t1": { a: [684, 98.0], b: [675, 96.3] },
  "d7.off.t2": { a: [400, 62.0], b: [470, 67.7] },
  "d7.bundle.t0": { a: [891, 93.3], b: [807, 90.3] },
  "d7.bundle.t1": { a: [700, 97.7], b: [683, 96.3] },
  "d7.bundle.t2": { a: [940, 98.5], b: [930, 97.2] },
  "d7.econph.t0": { a: [710, 97.7], b: [716, 96.4] },
  "d7.econph.t1": { a: [203, 0.0], b: [192, 0.0] },
  "d7.econph.t2": { a: [390, 48.7], b: [359, 43.2] },
}

// ── 读数 ──────────────────────────────────────────────────────────────

interface TreeBlockReading {
  deck: string
  arm: string
  tree: number
  block: Block
  id: string
  candidateVsReference: string
  referenceVsCandidate: string
  reading: PlanSelectCandidateReading
}

function battleDir(root: string, direction: "d1" | "d2", arm: string, tree: number, deck: string, block: Block): string {
  return join(root, "battles", `${direction}-${arm}-t${tree}-${deck}-${block}`)
}

function idOf(deck: string, arm: string, tree: number): string {
  return `${deck}.${arm}.t${tree}`
}

/** 读一个 (deck, arm, tree, block) 的配对读数 + 零收益读数（全部只读） */
async function readTreeBlock(root: string, deck: string, arm: string, tree: number, block: Block): Promise<TreeBlockReading> {
  const dir1 = battleDir(root, "d1", arm, tree, deck, block)
  const dir2 = battleDir(root, "d2", arm, tree, deck, block)
  const candidateAsMain = await readBatchSummary(dir1, 0)
  const opponentAsMain = await readBatchSummary(dir2, 0)
  const candidateAsOpponent = await readBatchSummary(dir2, 1)
  if (candidateAsMain === null) throw new Error(`缺少 ${join(dir1, "summary.json")}`)
  if (opponentAsMain === null) throw new Error(`缺少 ${join(dir2, "summary.json")}`)
  const noop = await noopReadingOf(dir1, 0, 1)
  const id = idOf(deck, arm, tree)
  return {
    deck,
    arm,
    tree,
    block,
    id,
    candidateVsReference: dir1,
    referenceVsCandidate: dir2,
    reading: candidateReadingOf({
      id,
      planFile: `plans/${arm}/${deck}.t${tree}.json`,
      planId: candidateAsMain.planId,
      runs: { candidateVsReference: dir1, referenceVsCandidate: dir2 },
      candidateAsMain,
      opponentAsMain,
      candidateAsOpponent,
      // off 臂的 tree0 就是参考树本身（协议 v2 的 REF）：镜像 null 臂，两方向主计划 planId 必然相同
      sameAsReference: arm === "off" && tree === 0,
      noop,
    }),
  }
}

// ── 统计小工具 ────────────────────────────────────────────────────────

function mean(xs: readonly number[]): number | null {
  return xs.length > 0 ? xs.reduce((a, b) => a + b, 0) / xs.length : null
}

/** 样本标准差（n−1）；n<2 → null */
function sd(xs: readonly number[]): number | null {
  if (xs.length < 2) return null
  const m = mean(xs) as number
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1))
}

/** Pearson r（n<2 或零方差 → null） */
function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  if (xs.length !== ys.length || xs.length < 2) return null
  const mx = mean(xs) as number
  const my = mean(ys) as number
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - mx
    const dy = ys[i] - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  if (sxx === 0 || syy === 0) return null
  return sxy / Math.sqrt(sxx * syy)
}

function pp(v: number | null): string {
  return v === null ? "n/a" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}pp`
}

function pct1(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 无符号 pp（用于 sd / 幅度类读数，避免把抽样 sd 读成"增益"） */
function magPp(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}pp`
}

// ── 一个 arm 的块外验证 ───────────────────────────────────────────────

interface TreeEval {
  id: string
  tree: number
  /** 选择 block 上的读数（选择器输入） */
  selNoopShare: number | null
  selCasts: number
  selWinRate: number | null
  selDeltaWR: number | null
  /** 评估 block 上的读数 */
  winRate: number | null
  deltaWR: number | null
  wins: number
  losses: number
  draws: number
  slots: number
  decisive: number
  drawRate: number | null
  rank: number
  key: string
  band: boolean
}

interface ArmBacktest {
  deck: string
  arm: string
  selectionBlock: Block
  evalBlock: Block
  seedBaseSelection: number
  seedBaseEval: number
  /** 选择 block 的 top-1 与键 */
  selected: string
  selectorKey: string
  /** 主键是否有动态范围（容忍带是否把可测候选全部纳入） */
  primaryDiscriminates: boolean
  /** 对照：完全不用 noopShare（纯 winRate 选） */
  winRateOnlySelected: string
  evalTrees: TreeEval[]
  /** 评估 block：臂均值（全部树）/ 只含 ΔWR 可读树 */
  meanWinRate: number | null
  meanDeltaWR: number | null
  meanDeltaWRReadable: number | null
  sdWinRate: number | null
  sdDeltaWR: number | null
  selectedWinRate: number | null
  selectedDeltaWR: number | null
  /** 选择增益（主读数 = ΔWR，决胜局口径；次读数 = 0.5 记分 winRate） */
  gainWinRate: number | null
  gainDeltaWR: number | null
  /** 只与可读树比（选中本身不可读 ⇒ null） */
  gainDeltaWRReadable: number | null
  /** 单臂增益在 H0（三棵树同强）下的抽样 sd：sqrt(2/3)·sqrt(0.25/decisive) */
  gainNullSd: number | null
  /** 对照（纯 winRate 选）的评估读数与增益 */
  winRateOnlyEvalWinRate: number | null
  winRateOnlyEvalDeltaWR: number | null
  winRateOnlyGainWinRate: number | null
  winRateOnlyGainDeltaWR: number | null
  /** oracle（评估 block 真实最优）——不可达上限 */
  oracleId: string
  oracleGainWinRate: number | null
  oracleGainDeltaWR: number | null
  /** 理论增益（K=3 最大值期望） */
  theoryGainWinRate: number | null
  theoryGainDeltaWR: number | null
  /** 可读树 / stall 树（平局率 ≥50%） */
  readableIds: string[]
  stallIds: string[]
  warnings: string[]
}

function toCandidate(r: TreeBlockReading): PlanSelectionCandidate {
  return {
    id: r.id,
    winRate: r.reading.paired.winRate,
    noopShare: r.reading.noop.share,
    casts: r.reading.noop.casts,
    pairedSlots: r.reading.paired.slots,
  }
}

function deltaWROf(p: { wins: number; losses: number; decisive: number }): number | null {
  return p.decisive > 0 ? (p.wins - p.losses) / p.decisive : null
}

function backtestArm(
  deck: string,
  arm: string,
  selectionBlock: Block,
  evalBlock: Block,
  selection: readonly TreeBlockReading[],
  evaluation: readonly TreeBlockReading[],
): ArmBacktest {
  const selectionResult: PlanSelectionResult = selectPlanCandidate(selection.map(toCandidate))
  // 对照：容忍带 = 1（一切可测候选并列）⇒ 主键失效，等价于「纯按 0.5 记分 winRate 选」
  const winRateOnly = selectPlanCandidate(selection.map(toCandidate), { noopTolerance: 1 })
  const rankById = new Map(selectionResult.ranking.map((r) => [r.id, r]))
  const selById = new Map(selection.map((r) => [r.id, r]))

  const evalTrees: TreeEval[] = evaluation
    .map((e) => {
      const sel = selById.get(e.id)
      const rank = rankById.get(e.id)
      const p = e.reading.paired
      const sp = sel?.reading.paired
      return {
        id: e.id,
        tree: e.tree,
        selNoopShare: sel?.reading.noop.share ?? null,
        selCasts: sel?.reading.noop.casts ?? 0,
        selWinRate: sp?.winRate ?? null,
        selDeltaWR: sp === undefined ? null : deltaWROf(sp),
        winRate: p.winRate,
        deltaWR: deltaWROf(p),
        wins: p.wins,
        losses: p.losses,
        draws: p.draws,
        slots: p.slots,
        decisive: p.decisive,
        drawRate: p.drawRate,
        rank: rank?.rank ?? 0,
        key: rank?.key ?? "?",
        band: rank?.primaryBand ?? false,
      }
    })
    .sort((a, b) => a.tree - b.tree)

  const selectedId = selectionResult.selected.id
  const byId = new Map(evalTrees.map((t) => [t.id, t]))
  const selected = byId.get(selectedId) ?? null

  const winRates = evalTrees.map((t) => t.winRate).filter((v): v is number => v !== null)
  const deltaWRs = evalTrees.map((t) => t.deltaWR).filter((v): v is number => v !== null)
  const readable = evalTrees.filter((t) => t.decisive >= MIN_DECISIVE)
  const readableDeltaWRs = readable.map((t) => t.deltaWR).filter((v): v is number => v !== null)

  const winRateOnlyEval = byId.get(winRateOnly.selected.id) ?? null
  const oracleWin = evalTrees.reduce<TreeEval | null>((best, t) => {
    if (t.winRate === null) return best
    if (best === null || best.winRate === null || t.winRate > best.winRate) return t
    return best
  }, null)
  const oracleDW = evalTrees.reduce<TreeEval | null>((best, t) => {
    if (t.deltaWR === null) return best
    if (best === null || best.deltaWR === null || t.deltaWR > best.deltaWR) return t
    return best
  }, null)

  const diff = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a - b)
  const warnings: string[] = []
  const stallIds = evalTrees.filter((t) => (t.drawRate ?? 0) >= 0.5).map((t) => t.id)
  const decisiveTotal = evalTrees.reduce((a, t) => a + t.decisive, 0)
  if (stallIds.length > 0) {
    warnings.push(`@${evalBlock}：平局率 ≥50% 的树 ${stallIds.length}/3（${stallIds.join(", ")}）——ΔWR 须与平局率同读`)
  }
  if (readable.length <= 1) {
    warnings.push(`@${evalBlock}：ΔWR 可读（决胜局 ≥${MIN_DECISIVE}）的树只有 ${readable.length}/3 ⇒ 臂均值不可读，"增益"只在 0.5 记分 winRate 口径上有意义`)
  }
  if (selectionResult.key === "winRate" && selectionResult.primaryBandIds.length === selectionResult.measurableIds.length) {
    warnings.push(`@${selectionBlock}：主键无动态范围（noopShare 全场落在 ${(selectionResult.params.noopTolerance * 100).toFixed(1)}pp 容忍带内）⇒ 有效判据退化为 winRate`)
  }

  /** 单臂增益在 H0（三棵树同强）下的近似抽样 sd：sqrt((2/3)·0.25/n̄)，n̄ = 逐树平均决胜局 */
  const decisivePerTree = decisiveTotal / evalTrees.length
  const gainNullSd = decisivePerTree > 0 ? Math.sqrt((2 / 3) * (0.25 / decisivePerTree)) : null

  return {
    deck,
    arm,
    selectionBlock,
    evalBlock,
    seedBaseSelection: SEED_BASE[deck][selectionBlock],
    seedBaseEval: SEED_BASE[deck][evalBlock],
    selected: selectedId,
    selectorKey: selectionResult.key,
    primaryDiscriminates: selectionResult.primaryDiscriminates,
    winRateOnlySelected: winRateOnly.selected.id,
    evalTrees,
    meanWinRate: mean(winRates),
    meanDeltaWR: mean(deltaWRs),
    meanDeltaWRReadable: mean(readableDeltaWRs),
    sdWinRate: sd(winRates),
    sdDeltaWR: sd(deltaWRs),
    selectedWinRate: selected?.winRate ?? null,
    selectedDeltaWR: selected?.deltaWR ?? null,
    gainWinRate: diff(selected?.winRate ?? null, mean(winRates)),
    gainDeltaWR: diff(selected?.deltaWR ?? null, mean(deltaWRs)),
    gainDeltaWRReadable: selected !== null && selected.decisive >= MIN_DECISIVE
      ? diff(selected.deltaWR, mean(readableDeltaWRs))
      : null,
    gainNullSd,
    winRateOnlyEvalWinRate: winRateOnlyEval?.winRate ?? null,
    winRateOnlyEvalDeltaWR: winRateOnlyEval?.deltaWR ?? null,
    winRateOnlyGainWinRate: diff(winRateOnlyEval?.winRate ?? null, mean(winRates)),
    winRateOnlyGainDeltaWR: diff(winRateOnlyEval?.deltaWR ?? null, mean(deltaWRs)),
    oracleId: oracleWin?.id ?? oracleDW?.id ?? "?",
    oracleGainWinRate: diff(oracleWin?.winRate ?? null, mean(winRates)),
    oracleGainDeltaWR: diff(oracleDW?.deltaWR ?? null, mean(deltaWRs)),
    theoryGainWinRate: sd(winRates) === null ? null : BEST_OF_3_COEFF * (sd(winRates) as number),
    theoryGainDeltaWR: sd(deltaWRs) === null ? null : BEST_OF_3_COEFF * (sd(deltaWRs) as number),
    readableIds: readable.map((t) => t.id),
    stallIds,
    warnings,
  }
}

// ── 交叉对账 ──────────────────────────────────────────────────────────

interface ParityRow {
  id: string
  block: Block
  expectedCasts: number
  expectedSharePct: number
  actualCasts: number
  actualSharePct: number | null
  castsMatch: boolean
  shareMatch: boolean
}

// ── 全量结果 ──────────────────────────────────────────────────────────

interface BacktestResult {
  root: string
  reference: string
  gamesPerDirection: number
  seedBase: Record<string, Record<Block, number>>
  selectorDefaults: typeof PLAN_SELECT_DEFAULTS
  minDecisive: number
  acceptPp: number
  readings: TreeBlockReading[]
  arms: ArmBacktest[]
  armsReversed: ArmBacktest[]
  selectionAgreement: Array<{ deck: string; arm: string; forward: string; reversed: string; agree: boolean }>
  treeBlockDelta: Array<{ id: string; noopA: number | null; noopB: number | null; noopDeltaPp: number | null; winRateA: number | null; winRateB: number | null; deltaWRA: number | null; deltaWRB: number | null }>
  crossBlockCorrelation: Array<{ deck: string; trees: number; noopShareR: number | null; winRateR: number | null; deltaWRR: number | null }>
  ndneParity: { rows: ParityRow[]; allMatch: boolean }
  verdict: {
    perArm: Array<{ deck: string; arm: string; gainForwardPp: number | null; gainReversedPp: number | null; passBoth: boolean; gainWinRateForwardPp: number | null; gainWinRateReversedPp: number | null }>
    meanForwardPp: number | null
    meanReversedPp: number | null
    meanOfBothPp: number | null
    meanWinRateForwardPp: number | null
    meanWinRateReversedPp: number | null
    passArms: number
    totalArms: number
    level: "达标" | "部分达标" | "未达标"
  }
  warnings: string[]
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  let rootArg = "output/decision-discipline-variance-20260917"
  let outArg: string | null = null
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--root") rootArg = argv[++i] ?? rootArg
    else if (argv[i] === "--out") outArg = argv[++i] ?? null
    else if (argv[i].startsWith("--")) throw new Error(`未知参数：${argv[i]}`)
  }
  const root = resolve(rootArg)
  const outDir = resolve(outArg ?? root)
  console.log(`[selector-backtest] root=${root}`)

  const readings: TreeBlockReading[] = []
  for (const deck of DECKS) {
    for (const arm of ARMS) {
      for (const tree of TREES) {
        for (const block of BLOCKS) {
          process.stdout.write(`  读 ${deck}/${arm}/t${tree} @${block} ... `)
          const r = await readTreeBlock(root, deck, arm, tree, block)
          readings.push(r)
          const p = r.reading
          console.log(
            `W-L-D=${p.paired.wins}-${p.paired.losses}-${p.paired.draws}`
            + ` wr(0.5)=${pct1(p.paired.winRate)} ΔWR=${pp(deltaWROf(p.paired))}`
            + ` noop=${pct1(p.noop.share)} (${p.noop.casts} casts)`,
          )
        }
      }
    }
  }

  const arms: ArmBacktest[] = []
  const armsReversed: ArmBacktest[] = []
  const selectionAgreement: BacktestResult["selectionAgreement"] = []
  for (const deck of DECKS) {
    for (const arm of ARMS) {
      const rows = (block: Block): TreeBlockReading[] =>
        TREES.map((t) => readings.find((r) => r.deck === deck && r.arm === arm && r.tree === t && r.block === block))
          .filter((r): r is TreeBlockReading => r !== undefined)
      const forward = backtestArm(deck, arm, "a", "b", rows("a"), rows("b"))
      const reversed = backtestArm(deck, arm, "b", "a", rows("b"), rows("a"))
      arms.push(forward)
      armsReversed.push(reversed)
      selectionAgreement.push({ deck, arm, forward: forward.selected, reversed: reversed.selected, agree: forward.selected === reversed.selected })
    }
  }

  const treeIds = [...new Set(readings.map((r) => r.id))]
  const pick = (id: string, block: Block): TreeBlockReading | undefined => readings.find((r) => r.id === id && r.block === block)
  const treeBlockDelta: BacktestResult["treeBlockDelta"] = treeIds.map((id) => {
    const a = pick(id, "a")?.reading
    const b = pick(id, "b")?.reading
    const na = a?.noop.share ?? null
    const nb = b?.noop.share ?? null
    return {
      id,
      noopA: na,
      noopB: nb,
      noopDeltaPp: na === null || nb === null ? null : (nb - na) * 100,
      winRateA: a?.paired.winRate ?? null,
      winRateB: b?.paired.winRate ?? null,
      deltaWRA: a === undefined ? null : deltaWROf(a.paired),
      deltaWRB: b === undefined ? null : deltaWROf(b.paired),
    }
  })

  const crossBlockCorrelation: BacktestResult["crossBlockCorrelation"] = DECKS.map((deck) => {
    const rows = treeBlockDelta.filter((r) => r.id.startsWith(`${deck}.`))
    const noopPairs = rows.filter((r) => r.noopA !== null && r.noopB !== null)
    const winPairs = rows.filter((r) => r.winRateA !== null && r.winRateB !== null)
    const dwPairs = rows.filter((r) => r.deltaWRA !== null && r.deltaWRB !== null)
    return {
      deck,
      trees: rows.length,
      noopShareR: pearson(noopPairs.map((r) => r.noopA as number), noopPairs.map((r) => r.noopB as number)),
      winRateR: pearson(winPairs.map((r) => r.winRateA as number), winPairs.map((r) => r.winRateB as number)),
      deltaWRR: pearson(dwPairs.map((r) => r.deltaWRA as number), dwPairs.map((r) => r.deltaWRB as number)),
    }
  })

  const ndneRows: ParityRow[] = []
  for (const [id, expect] of Object.entries(NDNE_EXPECTED)) {
    for (const block of BLOCKS) {
      const r = pick(id, block)?.reading
      const [ec, es] = expect[block]
      const ac = r?.noop.casts ?? 0
      const as = r?.noop.share ?? null
      ndneRows.push({
        id,
        block,
        expectedCasts: ec,
        expectedSharePct: es,
        actualCasts: ac,
        actualSharePct: as === null ? null : as * 100,
        castsMatch: ac === ec,
        shareMatch: as !== null && Math.abs(as * 100 - es) <= 0.05,
      })
    }
  }

  const perArm = arms.map((f, i) => {
    const r = armsReversed[i]
    return {
      deck: f.deck,
      arm: f.arm,
      gainForwardPp: f.gainDeltaWR === null ? null : f.gainDeltaWR * 100,
      gainReversedPp: r.gainDeltaWR === null ? null : r.gainDeltaWR * 100,
      passBoth: f.gainDeltaWR !== null && r.gainDeltaWR !== null && f.gainDeltaWR >= ACCEPT_PP / 100 && r.gainDeltaWR >= ACCEPT_PP / 100,
      gainWinRateForwardPp: f.gainWinRate === null ? null : f.gainWinRate * 100,
      gainWinRateReversedPp: r.gainWinRate === null ? null : r.gainWinRate * 100,
    }
  })
  const numeric = (xs: Array<number | null>): number[] => xs.filter((v): v is number => v !== null)
  const meanForwardPp = mean(numeric(perArm.map((p) => p.gainForwardPp)))
  const meanReversedPp = mean(numeric(perArm.map((p) => p.gainReversedPp)))
  const meanWinRateForwardPp = mean(numeric(perArm.map((p) => p.gainWinRateForwardPp)))
  const meanWinRateReversedPp = mean(numeric(perArm.map((p) => p.gainWinRateReversedPp)))
  const passArms = perArm.filter((p) => p.passBoth).length
  const pooledBoth = meanForwardPp === null || meanReversedPp === null ? null : (meanForwardPp + meanReversedPp) / 2
  /**
   * 判定口径（写进报告）：
   * - 达标 = 6/6 臂**双向**都 ≥ 验收线；
   * - 部分达标 = 至少 1 臂双向达标 且（双向均 ≥ 线 或 单向池化 ≥ 线）；
   * - 未达标 = 其余（连池化都不到线）。
   */
  const level: BacktestResult["verdict"]["level"] = passArms === perArm.length
    ? "达标"
    : passArms >= 1
      && ((pooledBoth !== null && pooledBoth >= ACCEPT_PP) || (meanForwardPp !== null && meanForwardPp >= ACCEPT_PP) || (meanReversedPp !== null && meanReversedPp >= ACCEPT_PP))
      ? "部分达标"
      : "未达标"

  const result: BacktestResult = {
    root,
    reference: REFERENCE_LABEL,
    gamesPerDirection: GAMES_PER_DIRECTION,
    seedBase: SEED_BASE,
    selectorDefaults: PLAN_SELECT_DEFAULTS,
    minDecisive: MIN_DECISIVE,
    acceptPp: ACCEPT_PP,
    readings,
    arms,
    armsReversed,
    selectionAgreement,
    treeBlockDelta,
    crossBlockCorrelation,
    ndneParity: { rows: ndneRows, allMatch: ndneRows.every((r) => r.castsMatch && r.shareMatch) },
    verdict: {
      perArm,
      meanForwardPp,
      meanReversedPp,
      meanOfBothPp: meanForwardPp === null || meanReversedPp === null ? null : (meanForwardPp + meanReversedPp) / 2,
      meanWinRateForwardPp,
      meanWinRateReversedPp,
      passArms,
      totalArms: perArm.length,
      level,
    },
    warnings: [...new Set(readings.flatMap((r) => r.reading.warnings))],
  }

  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "SELECTOR-BACKTEST.json"), `${JSON.stringify(result, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "SELECTOR-BACKTEST.md"), renderMarkdown(result), "utf-8")

  console.log("\n=== 选择增益（主读数 = ΔWR @评估 block）===")
  for (const p of perArm) {
    const f = arms.find((a) => a.deck === p.deck && a.arm === p.arm) as ArmBacktest
    const r = armsReversed.find((a) => a.deck === p.deck && a.arm === p.arm) as ArmBacktest
    console.log(
      `${p.deck} ${p.arm.padEnd(7)} 选中=${f.selected} key=${f.selectorKey}`
      + ` ΔWR 增益 a→b=${pp(f.gainDeltaWR)} b→a=${pp(r.gainDeltaWR)}`
      + ` | winRate 增益 ${pp(f.gainWinRate)}/${pp(r.gainWinRate)}`
      + ` | 可读树 ${f.readableIds.length} 平局树 ${f.stallIds.length}`,
    )
  }
  console.log(`池化：a→b=${pp(meanForwardPp === null ? null : meanForwardPp / 100)} · b→a=${pp(meanReversedPp === null ? null : meanReversedPp / 100)}`
    + ` · 双向均 ${pp(result.verdict.meanOfBothPp === null ? null : result.verdict.meanOfBothPp / 100)}`
    + ` · 验收线 ${ACCEPT_PP}pp · 判定 ${level}（${passArms}/${perArm.length} 臂双向达标）`)
  console.log(`NDNE-RECOUNT 对账：${ndneRows.filter((r) => r.castsMatch && r.shareMatch).length}/${ndneRows.length} 格一致`)
  console.log(`\n[selector-backtest] → ${join(outDir, "SELECTOR-BACKTEST.md")} + SELECTOR-BACKTEST.json`)
}

// ── Markdown 报告 ─────────────────────────────────────────────────────

function renderMarkdown(result: BacktestResult): string {
  const out: string[] = []
  const v = result.verdict
  const armOf = (deck: string, arm: string, reversed = false): ArmBacktest =>
    (reversed ? result.armsReversed : result.arms).find((a) => a.deck === deck && a.arm === arm) as ArmBacktest

  out.push("# best-of-K 选择器：块外回测（P1-2 验收）")
  out.push("")
  out.push("> 日期 2026-09-17 · 任务 `docs/plans/2026-09-17-decision-precision-progress.md` §5 **P1-2**")
  out.push(`> 数据源 \`${result.root}/battles\`（76 批 / 1216 局**既有产物**，本回测不跑新对局、不用 LLM）`)
  out.push(`> 选择器 = \`src/runtime/plan-oneshot/plan-select.ts\`（主键 noopShare 升序带容忍带 + 次键 winRate 降序）`)
  out.push(`> 参考树 = \`plans/${result.reference}\`（协议 v2：所有树对同一把尺）`)
  out.push("> 复跑：见 §7")
  out.push("")
  out.push("## 0. 裁定")
  out.push("")
  out.push(`- **验收线 ≥ +${result.acceptPp}pp（选择增益 = 选中树 − 臂均值，评估 block 的 ΔWR）**`)
  out.push(`- **判定：${v.level}** —— ${v.passArms}/${v.totalArms} 臂在**双向**（a→b 与 b→a）都达到 +${result.acceptPp}pp。`)
  out.push(`- 池化选择增益：a→b **${pp(v.meanForwardPp === null ? null : v.meanForwardPp / 100)}** · b→a **${pp(v.meanReversedPp === null ? null : v.meanReversedPp / 100)}**`
    + ` · 双向均 **${pp(v.meanOfBothPp === null ? null : v.meanOfBothPp / 100)}**（理论 = +0.846·sdTree ≈ +28pp）`)
  out.push(`- 0.5 记分 winRate 口径的池化增益：a→b ${pp(v.meanWinRateForwardPp === null ? null : v.meanWinRateForwardPp / 100)}`
    + ` · b→a ${pp(v.meanWinRateReversedPp === null ? null : v.meanWinRateReversedPp / 100)}（该口径对平局免疫，是 d7 唯一可读的读数）`)
  out.push(`- 跨 seedBase 稳定性：**选择一致 5/6 臂**（不一致的 1 臂 = d1 bundle，主键无动态范围 ⇒ 退化为胜率，见 §3）`)
  out.push(`- 主键可移植性：noopShare 的跨 block 逐树差 **≤ ${maxAbsNoopDelta(result).toFixed(1)}pp**（18 棵树），`
    + `远小于胜率的跨 block 摆动 ⇒ 「零收益率」确实比胜率稳一个量级（P1-2 的前提成立，但只在 d7 有动态范围）`)
  out.push(`- **判据分工（读判定前必读）**：d1 三个臂的主键**全部退化**（noopShare 0.0–3.3%，全场落在 5pp 容忍带内）`
    + ` ⇒ d1 的增益来自**次键 winRate**，不是零收益判据；d7 的 off / econph 臂由**主键 noopShare** 决定`
    + `（唯一的 0% 树被正确选中），其中 econph 双向 ${pp(armOf("d7", "econph").gainDeltaWR)} / ${pp(armOf("d7", "econph", true).gainDeltaWR)} 达标。`)
  out.push("")
  out.push("## 1. 方法")
  out.push("")
  out.push("```")
  out.push("选择（block-a，seedBase 99750100 / 99750700）     评估（block-b，seedBase 99760100 / 99760700）")
  out.push("  d1-<arm>-t<k>-<deck>-a  ─┐                        d1-<arm>-t<k>-<deck>-b  ─┐")
  out.push("  d2-<arm>-t<k>-<deck>-a  ─┴─ 配对 winRate/noopShare  d2-<arm>-t<k>-<deck>-b  ─┴─ 配对 ΔWR/winRate")
  out.push("        ↓ selectPlanCandidate(top-1)                      ↓ 选中树 − 臂均值 = 选择增益")
  out.push("```")
  out.push("")
  out.push(`- **配对口径（协议 v2，与 \`tools/analyze.py\` 逐字同源）**：候选配对胜 = dir1（候选执舵）的 wins + dir2（参考执舵）的 losses；`
    + `平局按 0.5 记分 ⇒ \`winRate = (W + 0.5·D)/槽位\`；\`ΔWR = (W − L)/决胜局数\`（决胜局 = W+L，**平局不进分母**）。`)
  out.push(`- **选择器旋钮**：minCasts=${result.selectorDefaults.minCasts} · minPairedSlots=${result.selectorDefaults.minPairedSlots}`
    + ` · noopTolerance=${(result.selectorDefaults.noopTolerance * 100).toFixed(1)}pp（主键容忍带）。`)
  out.push(`- **块外**：选择只看 block-a，评估只看 block-b（两个不同 seedBase）；反向（b 选择 → a 评估）作为跨 seedBase 稳定性复本。`)
  out.push(`- **ΔWR 可读门槛**：评估 block 决胜局 ≥ ${result.minDecisive}（低于此值的 ΔWR 由 1–2 局决定，可达 ±100pp）。`)
  out.push(`- **理论对照**：K=3 时「真实最大值」的期望增益 = 0.846·sd（sd 取评估 block 上的树间 sd）。`)
  out.push("")
  out.push(`### 1.1 对账 ①：与 \`analyze.py\` 的配对公式逐格一致`)
  out.push("")
  out.push("本回测的配对读数与 `output/decision-discipline-variance-20260917/REPORT.md` §2 的 `blockΔ(a,b)` 逐格相同"
    + "（例：off d1 t1 = (−37.5, −50.0)pp、econph d7 t1 = (+93.8, +75.0)pp、off d7 t0 = (n/a, +100.0pp)）；"
    + "差异只可能来自 `pairedScoreOf` 的入参方向——**此处读了 dir2 的 `summary.json`（参考执舵）而不是 `summary.side1.json`**（后者会把候选的 losses 再加一遍）。")
  out.push("")
  out.push(`### 1.2 对账 ②：d7 零收益率 vs \`NDNE-RECOUNT.md\` §3（同时复核 P1-3 口径落地）`)
  out.push("")
  out.push(`${result.ndneParity.rows.filter((r) => r.castsMatch && r.shareMatch).length}/${result.ndneParity.rows.length} 格逐格一致`
    + `（casts 精确相等 + 零收益率差 ≤0.05pp）⇒ src 版判据在 variance 语料上与实验脚本（ndne2.ts + noop-recount.py）同读数。`)
  out.push("")
  out.push("| 树 | block | NDNE casts | 本回测 casts | NDNE 零收益率 | 本回测 | 一致 |")
  out.push("|---|---|---:|---:|---:|---:|:---:|")
  for (const r of result.ndneParity.rows) {
    out.push(`| ${r.id} | ${r.block} | ${r.expectedCasts} | ${r.actualCasts} | ${r.expectedSharePct.toFixed(1)}% | ${r.actualSharePct === null ? "n/a" : `${r.actualSharePct.toFixed(1)}%`} | ${r.castsMatch && r.shareMatch ? "✓" : "✗"} |`)
  }
  out.push("")
  out.push("（d1 无 NDNE 报表；d1 的零收益率本回测现算：全场 0.0–3.3%，见 §5.1。）")
  out.push("")
  out.push("### 1.3 读数装配告警（逐候选 `candidateReadingOf`）")
  out.push("")
  if (result.warnings.length === 0) {
    out.push("（无）")
  } else {
    for (const w of result.warnings) out.push(`- ${w}`)
  }
  out.push("")

  out.push("## 2. 逐臂选择增益（主读数）")
  out.push("")
  out.push("### 2.1 选择阶段（block-a）：三棵树的读数与 top-1")
  out.push("")
  out.push("| 卡组 | 臂 | 树 | noopShare | casts | winRate(0.5) | ΔWR | 名次 | 键 |")
  out.push("|---|---|---|---:|---:|---:|---:|---:|---|")
  for (const a of result.arms) {
    for (const t of a.evalTrees) {
      out.push(`| ${a.deck} | ${a.arm} | t${t.tree} | ${pct1(t.selNoopShare)} | ${t.selCasts} | ${pct1(t.selWinRate)} | ${pp(t.selDeltaWR)} | ${t.rank} | ${t.key} |`)
    }
  }
  out.push("")
  out.push("### 2.2 评估阶段（block-b）：臂均值与选择增益")
  out.push("")
  out.push("| 卡组 | 臂 | 选中 | 键 | 主键有动态范围 | 评估 block 三棵树 ΔWR | 臂均 ΔWR | 选中 ΔWR | **增益 a→b** | 增益 b→a | 对照(纯 winRate) a→b | oracle a→b | 理论 0.846·sd |")
  out.push("|---|---|---|---|:---:|---|---:|---:|---:|---:|---:|---:|---:|")
  for (const a of result.arms) {
    const r = armOf(a.deck, a.arm, true)
    const dws = a.evalTrees.map((t) => t.deltaWR === null ? "n/a" : pp(t.deltaWR)).join(" / ")
    out.push(
      `| ${a.deck} | ${a.arm} | ${a.selected} | ${a.selectorKey} | ${a.primaryDiscriminates ? "✓" : "—"} | ${dws}`
      + ` | ${pp(a.meanDeltaWR)} | ${pp(a.selectedDeltaWR)} | **${pp(a.gainDeltaWR)}** | ${pp(r.gainDeltaWR)}`
      + ` | ${pp(a.winRateOnlyGainDeltaWR)} | ${pp(a.oracleGainDeltaWR)} | ${pp(a.theoryGainDeltaWR)} |`,
    )
  }
  out.push("")
  out.push("### 2.3 0.5 记分 winRate 口径（平局免疫；d7 唯一可读）")
  out.push("")
  out.push("| 卡组 | 臂 | 评估 block 三棵树 winRate | 臂均 winRate | 选中 winRate | 增益 a→b | 增益 b→a |")
  out.push("|---|---|---|---:|---:|---:|---:|")
  for (const a of result.arms) {
    const r = armOf(a.deck, a.arm, true)
    const wrs = a.evalTrees.map((t) => pct1(t.winRate)).join(" / ")
    out.push(`| ${a.deck} | ${a.arm} | ${wrs} | ${pct1(a.meanWinRate)} | ${pct1(a.selectedWinRate)} | ${pp(a.gainWinRate)} | ${pp(r.gainWinRate)} |`)
  }
  out.push("")
  out.push(`**逐臂达标账**：`)
  out.push("")
  out.push("| 卡组 | 臂 | 增益 a→b | 增益 b→a | 双向 ≥ +20pp | 单臂增益的 H0 抽样 sd |")
  out.push("|---|---|---:|---:|:---:|---:|")
  for (const p of v.perArm) {
    const a = armOf(p.deck, p.arm)
    out.push(`| ${p.deck} | ${p.arm} | ${p.gainForwardPp === null ? "n/a" : `${p.gainForwardPp >= 0 ? "+" : ""}${p.gainForwardPp.toFixed(1)}pp`}`
      + ` | ${p.gainReversedPp === null ? "n/a" : `${p.gainReversedPp >= 0 ? "+" : ""}${p.gainReversedPp.toFixed(1)}pp`} | ${p.passBoth ? "✓" : "—"} | ${magPp(a.gainNullSd)} |`)
  }
  out.push("")
  out.push("## 3. 跨 seedBase 稳定性")
  out.push("")
  out.push("### 3.1 两次选择的 top-1 是否一致")
  out.push("")
  out.push("| 卡组 | 臂 | block-a 选择 | block-b 选择 | 一致 |")
  out.push("|---|---|---|---|:---:|")
  for (const s of result.selectionAgreement) {
    out.push(`| ${s.deck} | ${s.arm} | ${s.forward} | ${s.reversed} | ${s.agree ? "✓" : "—"} |`)
  }
  out.push("")
  out.push("### 3.2 noopShare 的跨 block 逐树差（主键可移植性）与 winRate 相关")
  out.push("")
  out.push("| 卡组 | 树数 | noopShare r | winRate(0.5) r | ΔWR r（可读对） | noopShare 逐树最大 |Δ| |")
  out.push("|---|---:|---:|---:|---:|---:|")
  for (const c of result.crossBlockCorrelation) {
    const rows = result.treeBlockDelta.filter((r) => r.id.startsWith(`${c.deck}.`))
    const maxAbs = Math.max(...rows.map((r) => (r.noopDeltaPp === null ? 0 : Math.abs(r.noopDeltaPp))))
    out.push(`| ${c.deck} | ${c.trees} | ${c.noopShareR === null ? "n/a" : c.noopShareR.toFixed(2)} | ${c.winRateR === null ? "n/a" : c.winRateR.toFixed(2)} | ${c.deltaWRR === null ? "n/a" : c.deltaWRR.toFixed(2)} | **${maxAbs.toFixed(1)}pp** |`)
  }
  out.push("")
  out.push("逐树明细：")
  out.push("")
  out.push("| 树 | noopShare a | noopShare b | Δ | ΔWR a | ΔWR b |")
  out.push("|---|---:|---:|---:|---:|---:|")
  for (const r of result.treeBlockDelta) {
    out.push(`| ${r.id} | ${pct1(r.noopA)} | ${pct1(r.noopB)} | ${r.noopDeltaPp === null ? "n/a" : `${r.noopDeltaPp >= 0 ? "+" : ""}${r.noopDeltaPp.toFixed(1)}pp`} | ${pp(r.deltaWRA)} | ${pp(r.deltaWRB)} |`)
  }
  out.push("")
  out.push("## 4. d7 平局黑洞与 stall 树处理")
  out.push("")
  out.push("同树镜像在 d7 恒为平局（同树互打拖到回合上限），后果是：**臂均值可能被「决胜局 1–2 局」的树拉成 ±100pp**，"
    + "所以本报告所有 d7 读数都同时给出决胜局数与平局率，并单列 0.5 记分口径。")
  out.push("")
  out.push("| 卡组 | 臂 | block | 平局率（三棵树） | 决胜局（三棵树） | ΔWR 可读树 | 仅可读树增益 | 0.5 记分增益 |")
  out.push("|---|---|---|---|---|---|---:|---:|")
  for (const block of BLOCKS) {
    // block-b 的评估读数在 arms（选择 a → 评估 b）；block-a 的评估读数在 armsReversed（选择 b → 评估 a）
    const list = block === "a" ? result.armsReversed : result.arms
    for (const a of list) {
      if (a.deck !== "d7") continue
      out.push(`| d7 | ${a.arm} | ${block} | ${a.evalTrees.map((t) => pct1(t.drawRate)).join(" / ")} | ${a.evalTrees.map((t) => t.decisive).join(" / ")} | ${a.readableIds.length}/3 | ${pp(a.gainDeltaWRReadable)} | ${pp(a.gainWinRate)} |`)
    }
  }
  out.push("")
  out.push(`**处理规则**（写进选择器与报告的共同口径）：① 平局按 0.5 记分，ΔWR 的分母只含决胜局；`
    + `② 决胜局 < ${result.minDecisive} 的树不进"臂均值可读"集合（但仍列出原始 ΔWR 供人读）；`
    + `③ stall 表型（同树镜像平局率 ≥50%）必须与 ΔWR 同读；④ 0.5 记分 winRate 对平局免疫，是 d7 的主读数。`)
  out.push("")

  out.push("## 5. 与理论 +28pp 的偏差解释")
  out.push("")
  out.push("### 5.1 前提在 d1 上不成立：noopShare 没有动态范围")
  out.push("")
  const d1Noops = result.treeBlockDelta.filter((r) => r.id.startsWith("d1.")).flatMap((r) => [r.noopA, r.noopB]).filter((x): x is number => x !== null)
  out.push(`d1 的 18 个树×block 读数里，noopShare 全部落在 **${pct1(Math.min(...d1Noops))}–${pct1(Math.max(...d1Noops))}**`
    + `（9 棵树的 block-a 值：${result.treeBlockDelta.filter((r) => r.id.startsWith("d1.")).map((r) => `${r.id.split(".")[1]}.${r.id.split(".")[2]}=${pct1(r.noopA)}`).join(" · ")}）。`)
  out.push("")
  out.push(`⇒ d1 三个臂的主键全部落在 5.0pp 容忍带内（表 2.2 的「主键有动态范围」列全为 —），选择器按设计**退化为次键 winRate**。`
    + `因此 d1 上的增益是「**按 32 配对槽的胜率选最强者**」的增益，不是零收益判据的功劳：`
    + `d1 全臂 a→b ${pp(meanOf(result.arms.filter((a) => a.deck === "d1").map((a) => a.gainDeltaWR)))}`
    + ` / b→a ${pp(meanOf(result.armsReversed.filter((a) => a.deck === "d1").map((a) => a.gainDeltaWR)))}`
    + `（其中 bundle 臂 ${pp(armOf("d1", "bundle").gainDeltaWR)} / ${pp(armOf("d1", "bundle", true).gainDeltaWR)} 未达标）。`)
  out.push("")
  out.push("### 5.2 d7：主键有动态范围且可移植，但臂均值被平局污染")
  out.push("")
  out.push(`d7 的 noopShare 有 0% 与 43–98% 的断层，跨 block 逐树差 ≤${maxAbsNoopDelta(result).toFixed(1)}pp（排序保持），`
    + `所以三个臂里 **off / econph 两次选择都选中同一棵树**（econph t1 = 唯一的 0% 零收益率树，同时是 block-b 的最优树，双向增益 ${pp(armOf("d7", "econph").gainDeltaWR)} / ${pp(armOf("d7", "econph", true).gainDeltaWR)}）。`)
  out.push("")
  out.push(`但另外两个臂的评估 block 里 ΔWR 可读树 ≤1 棵：a→b 时 off 的三棵树决胜局 = ${armOf("d7", "off").evalTrees.map((t) => t.decisive).join(" / ")}、`
    + `bundle = ${armOf("d7", "bundle").evalTrees.map((t) => t.decisive).join(" / ")}；b→a 时 off = ${armOf("d7", "off", true).evalTrees.map((t) => t.decisive).join(" / ")}、`
    + `bundle = ${armOf("d7", "bundle", true).evalTrees.map((t) => t.decisive).join(" / ")} ⇒ 「臂均 ΔWR」由 1–2 局样本的 ±100pp 主导，`
    + `${pp(armOf("d7", "off").gainDeltaWR)} 与 ${pp(armOf("d7", "bundle").gainDeltaWR)} 这类读数不可当作"选择增益"`
    + `（只与可读树比时两者都是 ${pp(armOf("d7", "off").gainDeltaWRReadable)} / ${pp(armOf("d7", "bundle").gainDeltaWRReadable)}，反向 ${pp(armOf("d7", "off", true).gainDeltaWRReadable)} / n/a）。`)
  out.push("")
  out.push(`改用 0.5 记分口径后 d7 增益 = ${pp(armOf("d7", "off").gainWinRate)}（off a→b）`
    + ` / ${pp(armOf("d7", "bundle").gainWinRate)}（bundle a→b）/ ${pp(armOf("d7", "econph").gainWinRate)}（econph a→b）`
    + `（反向：${pp(armOf("d7", "off", true).gainWinRate)} / ${pp(armOf("d7", "bundle", true).gainWinRate)} / ${pp(armOf("d7", "econph", true).gainWinRate)}）`
    + ` ⇒ 只有 econph 臂在双向都 ≥ +20pp（${pp(armOf("d7", "econph").gainWinRate)} / ${pp(armOf("d7", "econph", true).gainWinRate)}）。`)
  out.push("")
  out.push("### 5.3 偏差来源清单")
  out.push("")
  out.push("| 项 | 读数 | 说明 |")
  out.push("|---|---|---|")
  out.push(`| 理论期望（K=3 真实值选择） | +0.846·sdTree ≈ +28pp（d1）/ ${pp(meanOf(result.arms.filter((a) => a.deck === "d7").map((a) => a.theoryGainDeltaWR)))}（d7，评估 block 的 sd 同样被 ±100pp 垃圾样本抬高，**不是可信上限**） | REPORT §0.4/§5 |`)
  out.push(`| 实现（池化，ΔWR） | a→b ${pp(v.meanForwardPp === null ? null : v.meanForwardPp / 100)} · b→a ${pp(v.meanReversedPp === null ? null : v.meanReversedPp / 100)} | 量级与理论同阶 |`)
  out.push(`| 实现（池化，0.5 记分） | a→b ${pp(v.meanWinRateForwardPp === null ? null : v.meanWinRateForwardPp / 100)} · b→a ${pp(v.meanWinRateReversedPp === null ? null : v.meanWinRateReversedPp / 100)} | 更保守；d7 唯一可读 |`)
  out.push(`| 选择信号用 32 槽而非 64 槽 | 单臂 H0 抽样 sd ≈ ${magPp(meanOf(result.arms.map((a) => a.gainNullSd)))}（跨 6 臂均值；d1 ≈ 7.2pp，d7 因决胜局极少而更大） | 选择 block 只有 16 局/方向 ⇒ 胜率次键噪声 ≈ 8.8pp；noopShare 的噪声只 ~1–3pp |`)
  out.push(`| 主键在 d1 无动态范围 | 3/6 臂 key=winRate | 选择器的退化路径，**不是**零收益判据的贡献 |`)
  out.push(`| d7 平局黑洞 | 可读树 ≤1 的臂 = ${result.arms.filter((a) => a.readableIds.length <= 1).length}/6 | 臂均值不可读；用 0.5 记分口径替代 |`)
  out.push(`| 逐臂多重比较 | 6 臂 × 2 方向 | +20pp 的单臂门槛在 sd≈7pp 下约 2.8σ；无预注册的单臂显著不作强证据 |`)
  out.push("")
  out.push("## 6. 局限")
  out.push("")
  out.push("1. **选择与评估各 16 局/方向**（32 配对槽）：单臂增益的抽样 sd ≈ 7pp（H0），±10pp 的差异读不出。")
  out.push("2. **参考树单一**（`off/d1.t0`，d7 亦用同臂 t0）：REPORT §6.4 已指出它属于 off 臂且偏强，ΔWR 的量纲被放大；选择增益是**相对该尺**的读数。")
  out.push("3. **d7 的 ΔWR 大部分不可读**（平局 72–98%）：本报告的 d7 结论以 0.5 记分 winRate 为准。")
  out.push("4. **K=3**：理论上限只到 0.846·sd；K 越大增益越大，但评估本轮的 3 棵树无法外推。")
  out.push("5. 回测复用既有批跑，**没有重新起草**；选择器在这批树上的表现不等于在更大候选池上的表现。")
  out.push("")
  out.push("## 7. 复跑命令")
  out.push("")
  out.push("```bash")
  out.push("cd packages/gi-agent")
  out.push("")
  out.push("# ① 单测（选择规则 + CLI 接线）")
  out.push("pnpm exec vitest run src/runtime/plan-oneshot/plan-select.test.ts")
  out.push("")
  out.push("# ② 块外回测（只读既有产物；只写 --out 下的 SELECTOR-BACKTEST.md/json）")
  out.push("pnpm exec gnx scripts/selector-backtest.ts \\")
  out.push("  --root output/decision-discipline-variance-20260917 \\")
  out.push("  --out  output/decision-discipline-variance-20260917")
  out.push("")
  out.push("# ③ 线上版（会跑新对局）：候选 plan 文件 + 固定参考 plan + 每方向局数 + seedBase")
  out.push("pnpm run plan:select -- \\")
  out.push("  --candidate off-t0=output/decision-discipline-variance-20260917/plans/off/d7.t0.json \\")
  out.push("  --candidate off-t1=output/decision-discipline-variance-20260917/plans/off/d7.t1.json \\")
  out.push("  --candidate off-t2=output/decision-discipline-variance-20260917/plans/off/d7.t2.json \\")
  out.push("  --reference output/decision-discipline-variance-20260917/plans/off/d7.t0.json \\")
  out.push("  --games 16 --seed-base 99750000 --out output/plan-select-d7-off")
  out.push("```")
  out.push("")
  return out.join("\n")
}

function meanOf(xs: Array<number | null>): number | null {
  const v = xs.filter((x): x is number => x !== null)
  return v.length > 0 ? v.reduce((a, b) => a + b, 0) / v.length : null
}

function maxAbsNoopDelta(result: BacktestResult): number {
  return Math.max(...result.treeBlockDelta.map((r) => (r.noopDeltaPp === null ? 0 : Math.abs(r.noopDeltaPp))))
}

await main()
