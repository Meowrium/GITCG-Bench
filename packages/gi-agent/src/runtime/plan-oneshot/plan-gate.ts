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
 * plan-gate — **reflect 修订的配对胜率闸**（纯函数层；CLI 薄壳：`cli/run-plan-gate.ts`，`pnpm run plan:gate`）。
 *
 * 判据一句话：**新计划不显著强于旧计划 ⇒ 拒绝采纳**（`adopt` / `reject` / `inconclusive` 三区）。
 * 这修的是 reflect `finalGate` 的现状缺口——那里只要求 `planId` 变化即放行，coverage-only
 * 修订可在**零强度读数**下被采纳（`packages/gi-agent/AGENTS.md` 的 `plan:reflect` 行、
 * `output/nn-anchor-8deck-20260916/analysis/audit/PIPELINE-LIMITS-DISPOSITION.md` P2-1③）。
 *
 * ## 构成
 *
 * 1. **对局一致性机械推导**（`deriveGateEvidence`）：`--run-dir` 指向 reflect 的证据 run 目录，
 *    从 `summary.json` / `summary.side1.json` / `plan.side<N>.json` 推导**侧别 side、对手计划归档、
 *    对手牌表、gameVersion**；`--side` / `--opponent-deck` / `--game-version` 只是显式覆盖
 *    （与 run-dir 冲突时**以 run-dir 为准 + warning**）。读不出对手牌表/side ⇒ fail-fast 报缺什么。
 * 2. **逐种子配对**：base 与 revised 各跑一批，**同一对手、同一侧别、同一版本、同一 seedBase、
 *    `alternateFirstPlayer`** ⇒ seed i 的 base 结果与 revised 结果成对（`seedPairsOf` 机械核验
 *    两侧 `planSide` 逐种子一致；不一致 = 不是同一批对局 ⇒ 报错，不做统计）。
 * 3. **配对估计器**（`analyzeGatePairs`）：逐种子差分 `Δ_i = revised 得分 − base 得分`
 *    （胜 1 / 平 0.5 / 负 0，≡ `pairedScoreOf`/`protocol-v3` 的 0.5 记分口径）。
 * 4. **非配对参考读数**：两批各自的 `aWinRate` / `ΔWR` / `drawRate` / stall 表型——**直接复用
 *    protocol-v3 的 `pairingReadingOf` / `classifyStall`**（不重写；`readings.base/revised`）。
 * 5. **三区裁决**（`judgeGate`）+ 退出码 `adopt=0 / reject=1 / inconclusive=2`（`exitCodeOf`）。
 * 6. **报告装配**（`assembleGateReport` / `renderPlanGateMarkdown`）：`gate-report.json` + `report.md`。
 *
 * ## 口径依据（写死在这里；CLI 报告与单测引用同一处）
 *
 * ### 区间方法选型：逐种子差分的 **bootstrap 百分位 CI**（`percentile-bootstrap`）
 *
 * 候选是"bootstrap 百分位 CI"与"二项族（符号检验 / McNemar 精确检验）"。**选 bootstrap 作主口径**：
 *
 * 1. **判据形状**：三区裁决要的是**区间 + 可调的 `--min-effect` 阈值**（`adopt ⟺ CI 下界 > min-effect`）。
 *    符号检验只给 p 值，没有可平移的区间端点；min-effect 在 p 值尺度上无法表达（"至少强 3pp"
 *    不是任何一个 p 值的单调函数）。bootstrap 百分位 CI 天然给出可平移的下界。
 * 2. **保留平局与 stall 的信息**：Δ 的取值域是 5 点格 {−1, −0.5, 0, +0.5, +1}——平局差分（含
 *    base/revised 各自平局的 ±0.5 与"双平局"的 0）**留在样本里**（§10.18 的纪律：平局不进
 *    ΔWR 分母、全平局 = 零信息，但**不得从配对层丢掉**）。符号检验的标准做法要剔除零差分，
 *    等于把 draw 局丢掉，且只剩"符号"、丢掉差值大小（+1 与 +0.5 不可区分）。
 * 3. **不假设分布**：配对 t / 正态近似在这个 5 点格（大量 0 原子）上不成立；bootstrap 无分布假设。
 * 4. **确定性**：RNG 是固定种子的 mulberry32（`GATE_DEFAULTS.bootstrapSeed`），同输入两次逐位相同
 *    （与 §10.18 的 BT「同输入两次拟合逐位相同」同一纪律）；种子与 replicates 都进报告。
 *
 * **次口径（不进裁决，只作复核）**：精确符号检验（二项族）计数 `revisedBetter/baseBetter/ties`
 * 与双侧精确 p 值（`signTestOf`）。它不参与三区裁决——否则就有两个选择面。两条口径同向则读数可信，
 * 反向则说明样本量不足以支持任一结论。
 *
 * **已知局限（必须与读数同读）**：百分位 bootstrap 在极小 n（n<8）下实际覆盖率低于名义值；
 * n=1 时 bootstrap 不可用（见下方守卫）。所以报告**强制**同列 `n / decisivePairs / drawPairs /
 * equivDeltaWrPp / mde80Pp`——三区里的 `inconclusive` 就是"局数不足"的诚实回答，不是失败。
 *
 * ### 单位（踩过的坑，勿混）
 *
 * - 主口径统计量 = **0.5 记分制胜率差**：Δ=1 表示"同一 seed 下修订版得 1 分、base 得 0 分"，
 *   即 100pp（`meanDiffPp = 100·meanΔ`）。
 * - 同步给出 **`equivDeltaWrPp = 2·meanDiffPp`**：§10.18 写明「0.5 记分胜率优势 pp = ΔWR/2」，
 *   故与 arena 的 `ΔWR = (W−L)/(W+L)` 口径（百分点）换算要乘 2。引用 pp 必须写明是哪一种。
 * - `--min-effect` 落在**主口径尺度**（0.5 记分制）：`0.03 = 3pp`（≈ 6pp ΔWR），与 `plan:ablate`
 *   的 `--min-effect` 同单位（分数而非 pp）。报告 `thresholds` 两个尺度都给。
 * - `mde80Pp = (z_{1−α/2} + 0.8416)·sd(Δ)/√n × 100`（**观测 sd**，设计读数，不是检验）。
 *   与 §10.18 的 `50·se(θ)` 系数**无关**：那是 BT 对比在 logit 尺度经 σ 映射的系数；本闸的统计量
 *   本身就是概率单位的均值差，不需要任何 logit→pp 换算（照搬 50 会把阈值放大两个数量级）。
 *
 * ### 三区（`judgeGate`）
 *
 * - `adopt`：`CI 下界 > --min-effect`（**且**过了全部守卫）；
 * - `reject`：`CI 上界 ≤ 0`（显著变差 **或** "不升"——`--min-effect=0` 时的字面口径）；
 * - `inconclusive`：区间跨 0 / 跨 `--min-effect`（`下界 ≤ min-effect < 上界`）——局数不足的真实回答；
 * - `no-op`：base/revised `planId` 相同（零修订）⇒ **reject 类结论，不跑局**（`--run-dir` 仍须可读）。
 *
 * **守卫（守卫触发一律 `inconclusive`，不伪装成 reject/adopt）**：
 * - `n === 0`（无配对样本）；
 * - `n < 2`：bootstrap 在 n=1 上不可用（重抽样只能是样本自身）；
 * - **`zero-difference`**：逐种子差分恒 0（全平局、或两侧同胜负、或两侧逐局同结果）⇒ 百分位区间
 *   退化成 `[0, 0]`，此时"上界 ≤ 0 判 reject"会把**零信息**伪装成"显著不升"（§10.18：全平局配对
 *   不携带信息、decisive=0 ⇒ ΔWR = null 而**不是** 0%）。故单列 `zero-difference` 守卫。
 *   ⚠️ 守卫触发的 inconclusive 仍**阻止采纳**（见下）。
 *
 * **采纳策略（2026-09-18 实用档 + 留痕，用户裁定）**：`adoptionBlocked` 是给接线方的机读开关——
 * `reject` / `no-op` / 守卫触发的 inconclusive（no-pairs / insufficient-pairs / zero-difference）⇒ `true`（阻止）；
 * **普通 inconclusive（区间跨阈）⇒ `false`（放行但留痕：`adoptionNote` 标注"无强度证据"）**。
 * 理由：实测修订链效应量级 ~3–12pp ΔWR，恰在可负担局数的分辨线下方，全部冻结会卡死进化；
 * 闸的价值在拦显著退化（reject）与零信息产物（守卫），不是拦"测不出"。接线方应把 verdict 记入产物留痕。
 *
 * 授权边界：**只写 `--out` 指定目录**（计划文件、证据 run 目录只读）。
 */

import { join } from "node:path"
import type { Version } from "@gi-tcg/core"
import {
  formatSeatPairCompleteness,
  seatPairCompletenessOf,
  type SeatPairCompleteness,
} from "./batch-runner.js"
import {
  DEFAULT_MAX_ROUNDS,
  classifyStall,
  normalQuantile,
  pairingReadingOf,
  type ArenaBatchSummaryLike,
  type ArenaPairReading,
  type ArenaStallOptions,
  type ArenaStallVerdict,
} from "./protocol-v3.js"

// ── 默认值与常量 ──────────────────────────────────────────────────────

/** z_{1−0.80} = 0.8416…（与 protocol-v3 的私有 Z_BETA_80 同值；MDE80 = z_{1−α/2}+z_β） */
const Z_BETA_80 = 0.8416212335729143

export const GATE_DEFAULTS = {
  /** 双侧显著性水平（0.05 = 95% 区间） */
  alpha: 0.05,
  /** 最小增益阈值（主口径尺度 = 0.5 记分制胜率差；0 = "不升则拒"） */
  minEffect: 0,
  /** bootstrap 重抽样次数 */
  bootstrapReplicates: 10000,
  /** bootstrap RNG 固定种子（确定性：同输入逐位相同） */
  bootstrapSeed: 20260918,
  /** stall 表型阈值（与 protocol-v3 / §10.18 同源） */
  stall: { drawRateThreshold: 0.5, roundCapRatio: 0.9, maxRounds: DEFAULT_MAX_ROUNDS },
} as const

// ── 逐种子配对读数 ────────────────────────────────────────────────────

/** 一批对局里**被测计划侧**的逐局记录（来源：summary 的 `perGame`；两侧口径见 batch-runner） */
export interface GateSideGame {
  seed: number
  /** 该局被测计划**实际执舵位**（alternateFirstPlayer 开启时逐局交替） */
  planSide: 0 | 1
  /** 该局胜者执舵位；null = 平局 */
  winner: 0 | 1 | null
  rounds: number
  /** 逐局目录名（诊断用；相对该批 run 目录） */
  gameDir?: string
}

/** 逐种子配对：同一个 seed 下 base 与 revised 各一局（同一对手、同一侧别） */
export interface GateSeedPair {
  seed: number
  /** 该局被测计划所处执舵位（两侧必须相同才可配对；`seedPairsOf` 机械核验） */
  planSide: 0 | 1
  baseWinner: 0 | 1 | null
  revisedWinner: 0 | 1 | null
  baseRounds: number
  revisedRounds: number
}

/** 配对记分（0.5 记分制；与 protocol-v2/v3 的 `winRate` 分子同源）：胜 1 / 平 0.5 / 负 0 */
export function gateScoreOf(winner: 0 | 1 | null, planSide: 0 | 1): number {
  if (winner === null) return 0.5
  return winner === planSide ? 1 : 0
}

export interface GateSeedPairReading extends GateSeedPair {
  baseScore: number
  revisedScore: number
  /** Δ = revised − base ∈ {−1, −0.5, 0, +0.5, +1} */
  diff: number
  /** 该 seed 至少一局平局 */
  drawPair: boolean
  /** 该 seed 两局都平局（纯 stall 形态；Δ 恒 0） */
  bothDrawPair: boolean
  /** 该 seed 至少一局打到回合上限附近（avgRounds 判据的逐局投影） */
  roundCapPair: boolean
}

/**
 * 纯函数：把一个 seed 的逐局记录 → 配对记录。
 * `planSide` 不一致 ⇒ 两侧不是同一批对局（例如两批 seedBase 不同 / 先手交替纪律不同）⇒ 抛错。
 */
export function seedPairOf(
  base: GateSideGame,
  revised: GateSideGame,
  stall: Required<ArenaStallOptions> = { ...GATE_DEFAULTS.stall },
): GateSeedPairReading {
  if (base.seed !== revised.seed) {
    throw new Error(`seedPairOf：两侧 seed 不一致（${base.seed} vs ${revised.seed}）——配对必须逐种子对齐`)
  }
  if (base.planSide !== revised.planSide) {
    throw new Error(
      `seed ${base.seed}：base/revised 的被测计划执舵位不一致（${base.planSide} vs ${revised.planSide}）`
      + `——两批不是同一侧别的对局（seedBase / alternateFirstPlayer 纪律不同？），不可配对`,
    )
  }
  const baseScore = gateScoreOf(base.winner, base.planSide)
  const revisedScore = gateScoreOf(revised.winner, revised.planSide)
  const cap = stall.roundCapRatio * stall.maxRounds
  return {
    seed: base.seed,
    planSide: base.planSide,
    baseWinner: base.winner,
    revisedWinner: revised.winner,
    baseRounds: base.rounds,
    revisedRounds: revised.rounds,
    baseScore,
    revisedScore,
    diff: revisedScore - baseScore,
    drawPair: base.winner === null || revised.winner === null,
    bothDrawPair: base.winner === null && revised.winner === null,
    roundCapPair: stall.maxRounds > 0 && Math.max(base.rounds, revised.rounds) >= cap,
  }
}

/**
 * 配对**回合数**读数（`PlanGateReport.rounds`；2026-10-09 L1-4 遗留 ③ 的增量可选键）。
 *
 * **差分口径**（与胜率差分严格同种子配对口径）：先逐种子取差
 * `diffRounds_i = revisedRounds_i − baseRounds_i`，再对**配对样本**取均值
 * ⇒ `diffAvg = mean_i(diffRounds_i)`。同一配对样本下恒有 `diffAvg = revisedAvg − baseAvg`
 * （单测钉住该恒等式）；**不**用「两批各自全体平均再减」的写法——那会把未配对的局也计入分母，
 * 与 `paired.meanDiffPp` 的分母（配对数 n）不一致。
 *
 * 单位 = **回合**（不是 pp）：正 = 修订臂平均更长（回合数越少越快结束）。
 * `n = 0`（零修订 / 未跑局 / 无配对样本）⇒ 三个均值全 `null`（**不编造 0**）。
 * 逐种子的 `baseRounds`/`revisedRounds` 已在 `pairs[]` 里，故本键**不重复落盘**逐对明细
 * （读侧要逐对数据请读 `pairs[]`；单一事实来源，避免两处漂移）。
 */
export interface GateRoundsReading {
  /** 参与聚合的配对数（= `paired.n`；0 ⇒ 均值全 null） */
  n: number
  /** 配对样本内 base 侧逐局回合数均值（n=0 ⇒ null） */
  baseAvg: number | null
  /** 配对样本内 revised 侧逐局回合数均值（n=0 ⇒ null） */
  revisedAvg: number | null
  /** 配对 Δ 平均回合数 = mean_i(revisedRounds_i − baseRounds_i)（修订臂 − 基线臂；n=0 ⇒ null） */
  diffAvg: number | null
  /** 口径标签（机读，写死以免读侧自行猜测差分方式） */
  method: "paired-mean-of-per-seed-round-diffs"
}

/**
 * 纯函数：逐种子配对 → 配对回合数读数（口径见 {@link GateRoundsReading}）。
 * 只在报告装配时调用；**旧产物**（无 `rounds` 键）由读侧按 n/a（`resultReadingOfGate` 缺字段恒 null）。
 */
export function roundsReadingOf(pairs: readonly GateSeedPairReading[]): GateRoundsReading {
  const n = pairs.length
  return {
    n,
    baseAvg: n === 0 ? null : meanOf(pairs.map((p) => p.baseRounds)),
    revisedAvg: n === 0 ? null : meanOf(pairs.map((p) => p.revisedRounds)),
    diffAvg: n === 0 ? null : meanOf(pairs.map((p) => p.revisedRounds - p.baseRounds)),
    method: "paired-mean-of-per-seed-round-diffs",
  }
}

/**
 * 纯函数：两批逐局记录 → 逐种子配对（按 seed 升序）。
 *
 * 配对键 = **seed**，且每个 seed 在每臂**只能出现一次**：
 * `seatPairs` 批（同 seed 两局，side0 + side1）**不能**进本函数，重复 seed 显式报错
 * （不静默丢一条座次）。座次成对的强度比较请分两次 `--side 0` / `--side 1` 跑本闸再合并，
 * 或走 `plan:select` 的两方向配对读数。
 *
 * 纪律：**逐种子一一对应**——重复 seed / 任一侧缺 seed / 两侧集合不等 ⇒ 报错（不静默丢样本）。
 * 返回 `warnings` 只承载非阻断性提示（如局数与 `--games` 不一致）。
 */
export function seedPairsOf(
  base: readonly GateSideGame[],
  revised: readonly GateSideGame[],
  stall: Required<ArenaStallOptions> = { ...GATE_DEFAULTS.stall },
): { pairs: GateSeedPairReading[]; errors: string[]; warnings: string[] } {
  const errors: string[] = []
  const warnings: string[] = []
  const index = (games: readonly GateSideGame[], label: string): Map<number, GateSideGame> => {
    const m = new Map<number, GateSideGame>()
    for (const g of games) {
      if (m.has(g.seed)) errors.push(`${label}：seed ${g.seed} 重复出现 ⇒ 逐种子配对不成立`)
      m.set(g.seed, g)
    }
    return m
  }
  const bm = index(base, "base 批")
  const rm = index(revised, "revised 批")
  const onlyBase = [...bm.keys()].filter((s) => !rm.has(s)).sort((a, b) => a - b)
  const onlyRevised = [...rm.keys()].filter((s) => !bm.has(s)).sort((a, b) => a - b)
  if (onlyBase.length > 0) errors.push(`base 批有而 revised 批缺的 seed：${onlyBase.join(", ")} ⇒ 配对样本不完整`)
  if (onlyRevised.length > 0) errors.push(`revised 批有而 base 批缺的 seed：${onlyRevised.join(", ")} ⇒ 配对样本不完整`)
  if (bm.size !== rm.size) errors.push(`两批局数不一致（base ${bm.size} vs revised ${rm.size}）⇒ 逐种子配对不成立`)
  const pairs: GateSeedPairReading[] = []
  for (const seed of [...bm.keys()].sort((a, b) => a - b)) {
    const b = bm.get(seed)
    const r = rm.get(seed)
    if (b === undefined || r === undefined) continue
    // 逐种子核验（planSide 一致性等）由 seedPairOf 机械执行；不合规的种子不产出配对，只记 error
    try {
      pairs.push(seedPairOf(b, r, stall))
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
    }
  }
  const mismatched = pairs.filter((p) => p.baseRounds !== p.revisedRounds)
  if (mismatched.length > 0) {
    warnings.push(
      `同 seed 两局回合数不同的 seed 数 = ${mismatched.length}（同一 seed 下不同计划会走不同局面，正常；`
      + `但同一 seed 的"同局"只在对手/侧别/版本一致时成立）`,
    )
  }
  return { pairs, errors, warnings }
}

/**
 * 纯函数：**座次成对**批次的跨座配对（B8；与 {@link seedPairsOf} 并列的独立路径）。
 *
 * 为什么单独一条路径：`seedPairsOf` 的契约是「每 seed 每臂只能一局，重复 seed 显式报错」，
 * 而座次成对批（`seatPairs: true`）**按设计**每 seed 两局（side0 / side1 各一）。把两种要求塞进
 * 同一个函数，要么给旧契约开口子（容忍重复 seed），要么让座次成对永远不可用。所以这里另起一条
 * 键 = **(seed, planSide)** 的配对路径；旧函数一个字符都没动。
 *
 * 判据（每臂各自校验，任一不成立 ⇒ 错误，且该 (seed, side) 不产出配对）：
 * - 每个 seed 恰好 side0 一条 + side1 一条（缺侧 / 重复侧都报错）；
 * - 两臂的 (seed, side) 集合相同（只在一侧出现 ⇒ 缺配对）；
 * - 同 (seed, side) 两臂的 planSide 一致由 {@link seedPairOf} 机械核验。
 *
 * 输出 `pairs` 按 (seed 升序, side 升序) —— 两条座次都进配对读数，这是「座位效应不得与 seed
 * 奇偶混淆」的最小前提。`completeness` 直接给出两臂的 {@link seatPairCompletenessOf} 读数，
 * 供 `judgeGate` 的 `incomplete-seat-pairs` 守卫使用（单一判据，不在这里重复实现）。
 */
export function seatAwarePairsOf(
  base: readonly GateSideGame[],
  revised: readonly GateSideGame[],
  stall: Required<ArenaStallOptions> = { ...GATE_DEFAULTS.stall },
): {
  pairs: GateSeedPairReading[]
  completeness: { base: SeatPairCompleteness; revised: SeatPairCompleteness }
  errors: string[]
  warnings: string[]
} {
  const errors: string[] = []
  const warnings: string[] = []
  const index = (games: readonly GateSideGame[], label: string): Map<string, GateSideGame> => {
    const m = new Map<string, GateSideGame>()
    for (const g of games) {
      const key = String(g.seed) + ":" + String(g.planSide)
      if (m.has(key)) {
        errors.push(
          `${label}：seed ${g.seed} 的 side${g.planSide} 出现多次 ⇒ 逐座次配对不成立`
          + "（座次成对批要求每个 (seed, side) 恰好一条有效结果）",
        )
      }
      m.set(key, g)
    }
    return m
  }
  const bm = index(base, "base 批")
  const rm = index(revised, "revised 批")
  const keyOrder = (k: string): [number, number] => {
    const [seed, side] = k.split(":").map(Number)
    return [seed as number, side as number]
  }
  const sortKeys = (keys: string[]): string[] => keys.sort((x, y) => {
    const [sx, dx] = keyOrder(x)
    const [sy, dy] = keyOrder(y)
    return sx === sy ? dx - dy : sx - sy
  })
  const onlyBase = sortKeys([...bm.keys()].filter((k) => !rm.has(k)))
  const onlyRevised = sortKeys([...rm.keys()].filter((k) => !bm.has(k)))
  if (onlyBase.length > 0) errors.push(`base 批有而 revised 批缺的 (seed:side)：${onlyBase.join(", ")} ⇒ 配对样本不完整`)
  if (onlyRevised.length > 0) errors.push(`revised 批有而 base 批缺的 (seed:side)：${onlyRevised.join(", ")} ⇒ 配对样本不完整`)
  const pairs: GateSeedPairReading[] = []
  for (const key of sortKeys([...bm.keys()].filter((k) => rm.has(k)))) {
    const b = bm.get(key)!
    const r = rm.get(key)!
    try {
      pairs.push(seedPairOf(b, r, stall))
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e))
    }
  }
  // 完整性读数交给既有 seatPairCompletenessOf（缺侧 / 重复侧 / 失败局的单一判据）
  const completeness = {
    base: seatPairCompletenessOf(base),
    revised: seatPairCompletenessOf(revised),
  }
  const sides = new Set(pairs.map((p) => p.planSide))
  if (pairs.length > 0 && sides.size < 2) {
    warnings.push("本批配对只覆盖单一座次（side" + String([...sides][0]) + "）：跨座对照不成立，读 Δ 时须记此限")
  }
  const mismatched = pairs.filter((p) => p.baseRounds !== p.revisedRounds)
  if (mismatched.length > 0) {
    warnings.push(
      `同 (seed, side) 两局回合数不同的配对数 = ${mismatched.length}（同一 seed 下不同计划会走不同局面，正常）`,
    )
  }
  return { pairs, completeness, errors, warnings }
}

// ── 配对估计器（bootstrap 百分位 CI + 符号检验复核）──────────────

/** 确定性 PRNG（mulberry32）：同种子同序列，保证 bootstrap 可复跑 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type GateCiMethod = "percentile-bootstrap"

export interface GateCi {
  lower: number
  upper: number
  /** (upper − lower)/2 */
  halfWidth: number
  /** 置信水平 = 1 − alpha */
  level: number
  method: GateCiMethod
  replicates: number
  rngSeed: number
}

/**
 * 纯函数：逐种子差分的 **bootstrap 百分位 CI**（口径依据见本文件头）。
 * 重抽样统计量 = 均值；分位数用线性插值（R type-7 同式）；RNG = 固定种子 mulberry32。
 * n = 0 ⇒ null（不编造区间）；n = 1 ⇒ 退化成 `[Δ, Δ]`（调用方由 `n < 2` 守卫拦住，不据此裁决）。
 */
export function bootstrapPercentileCiOf(
  diffs: readonly number[],
  alpha: number,
  options: { replicates?: number; seed?: number } = {},
): GateCi | null {
  const n = diffs.length
  if (n === 0) return null
  const replicates = Math.max(1, Math.floor(options.replicates ?? GATE_DEFAULTS.bootstrapReplicates))
  const rngSeed = options.seed ?? GATE_DEFAULTS.bootstrapSeed
  const rand = mulberry32(rngSeed)
  const means = new Float64Array(replicates)
  for (let r = 0; r < replicates; r++) {
    let sum = 0
    for (let i = 0; i < n; i++) {
      sum += diffs[Math.floor(rand() * n) % n] as number
    }
    means[r] = sum / n
  }
  means.sort()
  const quantile = (p: number): number => {
    if (replicates === 1) return means[0] as number
    const idx = p * (replicates - 1)
    const lo = Math.floor(idx)
    const hi = Math.min(replicates - 1, Math.ceil(idx))
    const w = idx - lo
    return (means[lo] as number) * (1 - w) + (means[hi] as number) * w
  }
  const lower = quantile(alpha / 2)
  const upper = quantile(1 - alpha / 2)
  return {
    lower,
    upper,
    halfWidth: (upper - lower) / 2,
    level: 1 - alpha,
    method: "percentile-bootstrap",
    replicates,
    rngSeed,
  }
}

/**
 * 按 raw `seed` 聚类重抽样的 percentile bootstrap CI：
 * 把同 `seed` 的所有配对样本（跨座位 side 0 / side 1，以及合并池里共享该 `seed` 的多对手）
 * 聚合为单一 cluster `{ sum, count }`，每轮有放回抽取 `K` 个 clusters 并用 ratio-of-sums
 * (`totalSum / totalCount`) 计算均差，避免把同 seed 两座当成独立样本导致区间过窄。
 */
export function bootstrapClusteredPercentileCiOf(
  pairs: readonly GateSeedPairReading[],
  alpha: number,
  options: { replicates?: number; seed?: number } = {},
): GateCi | null {
  if (pairs.length === 0) return null
  const bySeed = new Map<number, { sum: number; count: number }>()
  for (const pair of pairs) {
    const entry = bySeed.get(pair.seed)
    if (entry === undefined) bySeed.set(pair.seed, { sum: pair.diff, count: 1 })
    else {
      entry.sum += pair.diff
      entry.count += 1
    }
  }
  const clusters = [...bySeed.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, cluster]) => cluster)
  const m = clusters.length
  if (m === 0) return null
  const replicates = Math.max(1, Math.floor(options.replicates ?? GATE_DEFAULTS.bootstrapReplicates))
  const rngSeed = options.seed ?? GATE_DEFAULTS.bootstrapSeed
  const rand = mulberry32(rngSeed)
  const means = new Float64Array(replicates)
  for (let r = 0; r < replicates; r++) {
    let totalSum = 0
    let totalCount = 0
    for (let i = 0; i < m; i++) {
      const picked = clusters[Math.floor(rand() * m) % m]!
      totalSum += picked.sum
      totalCount += picked.count
    }
    means[r] = totalCount > 0 ? totalSum / totalCount : 0
  }
  means.sort()
  const quantile = (p: number): number => {
    if (replicates === 1) return means[0] as number
    const idx = p * (replicates - 1)
    const lo = Math.floor(idx)
    const hi = Math.min(replicates - 1, Math.ceil(idx))
    const w = idx - lo
    return (means[lo] as number) * (1 - w) + (means[hi] as number) * w
  }
  const lower = quantile(alpha / 2)
  const upper = quantile(1 - alpha / 2)
  return {
    lower,
    upper,
    halfWidth: (upper - lower) / 2,
    level: 1 - alpha,
    method: "percentile-bootstrap",
    replicates,
    rngSeed,
  }
}

/** 精确符号检验（二项族；**不进裁决**，只作复核读数） */
export interface GateSignTest {
  /** Δ > 0 的种子数（修订更好） */
  revisedBetter: number
  /** Δ < 0 的种子数（修订更差） */
  baseBetter: number
  /** Δ = 0 的种子数（零差分；标准符号检验剔除，但此处显式报出） */
  ties: number
  n: number
  /** 双侧精确 p（H0：符号对称，X ~ Bin(m, 0.5)，m = revisedBetter + baseBetter，p = min(1, 2·P(X ≤ k))） */
  pValueTwoSided: number
}

export function signTestOf(diffs: readonly number[]): GateSignTest {
  let revisedBetter = 0
  let baseBetter = 0
  let ties = 0
  for (const d of diffs) {
    if (d > 0) revisedBetter++
    else if (d < 0) baseBetter++
    else ties++
  }
  const m = revisedBetter + baseBetter
  const k = Math.min(revisedBetter, baseBetter)
  let cumulative = 0
  if (m > 0) {
    // log 空间累加（m 大时 0.5^m 会下溢）
    let logPmf = -m * Math.LN2
    cumulative = Math.exp(logPmf)
    for (let i = 1; i <= k; i++) {
      logPmf += Math.log((m - i + 1) / i)
      cumulative += Math.exp(logPmf)
    }
  }
  return {
    revisedBetter,
    baseBetter,
    ties,
    n: diffs.length,
    pValueTwoSided: m === 0 ? 1 : Math.min(1, 2 * cumulative),
  }
}

export interface GatePairedReading {
  /** 配对样本数 */
  n: number
  /** 0.5 记分制均值差（主口径统计量） */
  meanDiff: number
  /** 主口径 pp：`100·meanDiff`（0.5 记分制胜率差） */
  meanDiffPp: number
  /** 换算到 arena 的 ΔWR 尺度（§10.18：ΔWR pp = 2 × 0.5 记分 pp） */
  equivDeltaWrPp: number
  /** 逐种子差分的样本 sd（n < 2 ⇒ null） */
  sd: number | null
  /** 设计读数：MDE80（观测 sd；主口径 pp；不是检验） */
  mde80Pp: number | null
  ci: GateCi | null
  sign: GateSignTest
  /** 至少一局平局的种子数 */
  drawPairs: number
  /** 两局皆平局的种子数 */
  bothDrawPairs: number
  /** 恰一局平局的种子数（携带 ±0.5 的配对信息） */
  splitDrawPairs: number
  /** 两局皆分胜负的种子数（`decisiveOnly` 的样本量） */
  decisivePairs: number
  /** 至少一局打到回合上限附近的种子数（信息读数；决胜的 round-cap 局不算 stall，见 §10.18） */
  roundCapPairs: number
  /** 敏感性口径：只留两局皆分胜负的种子重跑同一估计器（不含平局信息；样本不足 ⇒ null） */
  decisiveOnly: { n: number; meanDiff: number; meanDiffPp: number; ci: GateCi | null } | null
  /** 冻结的估计器配置（进报告；复跑可逐位复现） */
  method: { ci: GateCiMethod; alpha: number; replicates: number; rngSeed: number; mde80Z: number; clusterBySeed?: boolean }
}

function meanOf(xs: readonly number[]): number {
  if (xs.length === 0) return 0
  let s = 0
  for (const x of xs) s += x
  return s / xs.length
}

function sdOf(xs: readonly number[]): number | null {
  const n = xs.length
  if (n < 2) return null
  const m = meanOf(xs)
  let acc = 0
  for (const x of xs) acc += (x - m) * (x - m)
  return Math.sqrt(acc / (n - 1))
}

/** 纯函数：逐种子差分 → 配对读数（主口径 + 全部信息读数 + 敏感性口径） */
export function pairedReadingOf(
  pairs: readonly GateSeedPairReading[],
  options: { alpha?: number; replicates?: number; seed?: number; clusterBySeed?: boolean } = {},
): GatePairedReading {
  const alpha = options.alpha ?? GATE_DEFAULTS.alpha
  const clusterBySeed = options.clusterBySeed === true
  const diffs = pairs.map((p) => p.diff)
  const n = diffs.length
  const meanDiff = meanOf(diffs)
  const sd = sdOf(diffs)
  const mde80Z = normalQuantile(1 - alpha / 2) + Z_BETA_80
  const decisivePairsList = pairs.filter((p) => p.baseWinner !== null && p.revisedWinner !== null)
  const decisiveDiffs = decisivePairsList.map((p) => p.diff)
  const drawPairs = pairs.filter((p) => p.drawPair).length
  const bothDrawPairs = pairs.filter((p) => p.bothDrawPair).length
  const bootOpts = { replicates: options.replicates, seed: options.seed }
  return {
    n,
    meanDiff,
    meanDiffPp: meanDiff * 100,
    equivDeltaWrPp: meanDiff * 200,
    sd,
    mde80Pp: sd === null || n === 0 ? null : ((mde80Z * sd) / Math.sqrt(n)) * 100,
    ci: clusterBySeed
      ? bootstrapClusteredPercentileCiOf(pairs, alpha, bootOpts)
      : bootstrapPercentileCiOf(diffs, alpha, bootOpts),
    sign: signTestOf(diffs),
    drawPairs,
    bothDrawPairs,
    splitDrawPairs: drawPairs - bothDrawPairs,
    decisivePairs: decisiveDiffs.length,
    roundCapPairs: pairs.filter((p) => p.roundCapPair).length,
    decisiveOnly: decisiveDiffs.length === 0
      ? null
      : {
          n: decisiveDiffs.length,
          meanDiff: meanOf(decisiveDiffs),
          meanDiffPp: meanOf(decisiveDiffs) * 100,
          ci: clusterBySeed
            ? bootstrapClusteredPercentileCiOf(decisivePairsList, alpha, bootOpts)
            : bootstrapPercentileCiOf(decisiveDiffs, alpha, bootOpts),
        },
    method: {
      ci: "percentile-bootstrap",
      alpha,
      replicates: Math.max(1, Math.floor(options.replicates ?? GATE_DEFAULTS.bootstrapReplicates)),
      rngSeed: options.seed ?? GATE_DEFAULTS.bootstrapSeed,
      mde80Z,
      ...(clusterBySeed ? { clusterBySeed: true } : {}),
    },
  }
}

// ── 三区裁决 ──────────────────────────────────────────────────────────

export type GateVerdict = "adopt" | "reject" | "inconclusive" | "no-op"

/** 退出码契约：adopt=0 / reject=1 / inconclusive=2（no-op = reject 类 ⇒ 1） */
export function exitCodeOf(verdict: GateVerdict): 0 | 1 | 2 {
  if (verdict === "adopt") return 0
  if (verdict === "inconclusive") return 2
  return 1
}

export interface GateJudgement {
  verdict: GateVerdict
  exitCode: 0 | 1 | 2
  /** 接线开关（实用档 2026-09-18）：reject / no-op / 守卫 inconclusive ⇒ true；adopt 与普通 inconclusive ⇒ false */
  adoptionBlocked: boolean
  /** 放行留痕：普通 inconclusive 放行时的机读标注（"无强度证据"）；其余情形缺省 */
  adoptionNote?: string
  /** 人读结论行（中文 + 英文口径名混排，与既有 CLI 一致） */
  reason: string
  /** 触发的守卫名（无守卫 ⇒ null）；`no-op` / `no-ci` / `incomplete-seat-pairs` 等 */
  guard: string | null
}

/**
 * B8 座次成对守卫的输入（**仅当被测计划引用座位字段时**才传）。
 *
 * 契约：采用座位的计划只有在每个 raw seed 都恰好 side0 + side1 各一条**有效**结果时
 * 才可进入强度采用判断 ⇒ 不完整时**阻止采纳**（不是"少几个点也能测"）。
 * 判据与渲染在 batch-runner.ts 的 `seatPairCompletenessOf` / `formatSeatPairCompleteness`。
 */
export interface GateSeatPairsInput {
  /** 缺口读数（两条臂任一不完整都算不完整；调用方负责合并） */
  completeness: {
    complete: boolean
    seeds: readonly number[]
    completeSeeds: readonly number[]
  }
  /** 人读一行（`formatSeatPairCompleteness` 的产物） */
  line: string
}

/** 纯函数：三区裁决（口径见文件头；守卫一律 inconclusive） */
export function judgeGate(input: {
  /** 零修订（base/revised planId 相同）⇒ reject 类 no-op */
  noOp?: boolean
  n: number
  diffs: readonly number[]
  ci: GateCi | null
  alpha?: number
  minEffect?: number
  /** B8：座位计划必填——不完整时直接阻止采纳（在 no-op 之后、样本量守卫之前） */
  seatPairs?: GateSeatPairsInput
}): GateJudgement {
  const alpha = input.alpha ?? GATE_DEFAULTS.alpha
  const minEffect = input.minEffect ?? GATE_DEFAULTS.minEffect
  const level = `${((1 - alpha) * 100).toFixed(1)}%`
  const minEffectPp = `${(minEffect * 100).toFixed(1)}pp`
  if (input.noOp === true) {
    return {
      verdict: "no-op",
      exitCode: exitCodeOf("no-op"),
      adoptionBlocked: true,
      reason: `零修订：base 与 revised 的 planId（或内容寻址 id）相同 ⇒ 无测量对象（reject 类；不跑局）。`,
      guard: "no-op",
    }
  }
  // B8 座次成对守卫：座位计划缺侧/重复侧/失败局 ⇒ 该 seed 出局，整批判定不成立。
  // 位置在 no-op 之后：零修订仍然先走 no-op（不跑局），有测量对象才谈配对完整性。
  if (input.seatPairs !== undefined && !input.seatPairs.completeness.complete) {
    const completeness = input.seatPairs.completeness
    return {
      verdict: "inconclusive",
      exitCode: exitCodeOf("inconclusive"),
      adoptionBlocked: true,
      reason: `座次成对不完整（${String(completeness.completeSeeds.length)}/${String(completeness.seeds.length)} 个 seed 两侧齐备）`
        + ` ⇒ 引用座位字段的计划不得据此判强度（座位效应会与 seed 奇偶混淆）：${input.seatPairs.line}`,
      guard: "incomplete-seat-pairs",
    }
  }
  if (input.n === 0 || input.ci === null) {
    return {
      verdict: "inconclusive",
      exitCode: exitCodeOf("inconclusive"),
      adoptionBlocked: true,
      reason: `无可配对样本（n=0）⇒ 无区间可言，不下结论（--min-effect=${minEffectPp}，0.5 记分制）。`,
      guard: "no-pairs",
    }
  }
  if (input.n < 2) {
    return {
      verdict: "inconclusive",
      exitCode: exitCodeOf("inconclusive"),
      adoptionBlocked: true,
      reason: `配对样本 n=${input.n} < 2：bootstrap 区间在 n=1 上不可用（重抽样只能是样本自身）⇒ 不下结论。`,
      guard: "insufficient-pairs",
    }
  }
  if (input.diffs.every((d) => d === 0)) {
    return {
      verdict: "inconclusive",
      exitCode: exitCodeOf("inconclusive"),
      adoptionBlocked: true,
      reason: `逐种子差分恒 0（n=${input.n}）⇒ 百分位区间退化为 [0, 0]，该批不含可检出的差异信息（零信息 ≠ 显著不升；`
        + `§10.18：全平局配对不携带信息、decisive=0 ⇒ ΔWR=null）。仍阻止采纳。`,
      guard: "zero-difference",
    }
  }
  const { lower, upper } = input.ci
  if (lower > minEffect) {
    return {
      verdict: "adopt",
      exitCode: exitCodeOf("adopt"),
      adoptionBlocked: false,
      reason: `配对 Δ 的 ${level} CI 下界 ${(lower * 100).toFixed(1)}pp > --min-effect ${minEffectPp}（0.5 记分制）⇒ 修订显著更强，采纳。`,
      guard: null,
    }
  }
  if (upper <= 0) {
    return {
      verdict: "reject",
      exitCode: exitCodeOf("reject"),
      adoptionBlocked: true,
      reason: `配对 Δ 的 ${level} CI 上界 ${(upper * 100).toFixed(1)}pp ≤ 0 ⇒ 修订不升（或显著变差），拒绝采纳`
        + `（--min-effect=${minEffectPp} 只收窄 adopt 分区，不改变 reject 分区）。`,
      guard: null,
    }
  }
  return {
    verdict: "inconclusive",
    exitCode: exitCodeOf("inconclusive"),
    adoptionBlocked: false,
    adoptionNote: "inconclusive-adopted-without-strength-evidence",
    reason: `配对 Δ 的 ${level} CI [${(lower * 100).toFixed(1)}, ${(upper * 100).toFixed(1)}]pp 跨 --min-effect ${minEffectPp}`
      + `（且上界 > 0）⇒ 局数不足，不能判定「显著更强」（inconclusive 是真实回答，不是失败）。`
      + `实用档放行但留痕：采纳时务必把 verdict=inconclusive 记入产物（无强度证据）。`,
    guard: null,
  }
}

// ── 证据 run 目录推导（对局一致性）────────────────────────────────────

/**
 * 读侧窄化助手（**对外导出 = 单一来源**）：`cli/strength-gate.ts` 的「证据 run 目录 →
 * 对手牌表」解析与本节同一套键名/同一套判别（避免两处各写一份、日后各自漂移）。
 * 三者都是纯函数、零副作用。
 */
export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null
}

export function strOf(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null
}

export function numOf(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

/** 路径一律正斜杠（§6.6：报告/config 里的路径不因平台变形） */
function posixPath(p: string): string {
  return p.replace(/\\/g, "/")
}

/** 计划对象里的 planId（run 目录归档计划 = 整份计划文件）；导出理由见 `asRecord` */
export function planIdOfPlan(v: unknown): string | null {
  const rec = asRecord(v)
  return rec === null ? null : strOf(rec.planId)
}

/** 计划对象里的 context.deckCode；导出理由见 `asRecord` */
export function deckCodeOfPlan(v: unknown): string | null {
  const rec = asRecord(v)
  const ctx = rec === null ? null : asRecord(rec.context)
  return ctx === null ? null : strOf(ctx.deckCode)
}

/** 计划对象里的 context.gameVersion */
function declaredVersionOfPlan(v: unknown): string | undefined {
  const rec = asRecord(v)
  const ctx = rec === null ? null : asRecord(rec.context)
  const raw = ctx === null ? undefined : strOf(ctx.gameVersion)
  return raw ?? undefined
}

/** 证据 run 目录里读到的原始产物（CLI 负责读盘；纯函数层只吃 JSON） */
export interface GateEvidenceArtifacts {
  runDir: string
  /** `summary.json`（side0 口径）；缺失 = null */
  summary: Record<string, unknown> | null
  /** `summary.side1.json`（side1 口径）；缺失 = null */
  summarySide1?: Record<string, unknown> | null
  /** `plan.side0.json`；缺失 = null */
  planSide0?: Record<string, unknown> | null
  /** `plan.side1.json`；缺失 = null */
  planSide1?: Record<string, unknown> | null
}

export interface GateEvidenceOverrides {
  /** `--side <0|1>`（显式；与 run-dir 冲突时以 run-dir 为准） */
  side?: 0 | 1 | null
  /** `--opponent-deck <code>`（显式；run-dir 读不出对手牌表时回落） */
  opponentDeck?: string | null
  /** `--game-version <v>`（显式；与 run-dir 的版本冲突时以 run-dir 为准） */
  gameVersion?: string | null
}

export interface GateEvidenceInput {
  /** 缺省/null = 未给 `--run-dir`（显式覆盖路径：对手 = baseline，对手牌表必须显式给） */
  artifacts?: GateEvidenceArtifacts | null
  overrides?: GateEvidenceOverrides
  /** `--base` 的 planId（侧别匹配的锚；revised 是新树、planId 必不同，不能当锚） */
  basePlanId: string
  /** 本闸的批跑纪律（对局一致性核对用：seedBase 对齐 + 两批同 seedBase） */
  gate: { seedBase: number; games: number }
}

export interface GateEvidenceDerivation {
  runDir: string | null
  /** 被测计划所下的侧别（run-dir 推导 或 显式） */
  side: 0 | 1 | null
  sideSource: "run-dir" | "explicit" | "none"
  opponentSide: 0 | 1 | null
  /** 对手计划归档路径（存在时；`plan.side<1-side>.json`） */
  opponentPlanFile: string | null
  /** 本闸批跑的对手类型：plan = 有归档计划；baseline = 回落脚本策略（显式对手牌表） */
  opponentKind: "plan" | "baseline" | null
  opponentDeckCode: string | null
  opponentDeckSource: "run-dir" | "explicit" | "none"
  /** 版本解析的 config 档候选（证据 run 的 version 或 --game-version）；最终生效版本由 CLI 走 V0 解析序 */
  gameVersionCandidate: string | null
  gameVersionSource: "run-dir" | "explicit" | "none"
  evidence: {
    runDir: string | null
    planIdSide0: string | null
    planIdSide1: string | null
    deckCodeSide0: string | null
    deckCodeSide1: string | null
    seedBase: number | null
    games: number | null
    alternateFirstPlayer: boolean | null
    /** 证据 run 的逐局主计划执舵位核验（alternateFirstPlayer 纪律自洽性） */
    alternation: { perGame: number; mismatchedSeeds: number[]; alternateFirstPlayer: boolean } | null
  }
  /** 非空 ⇒ fail-fast（CLI 抛错、不跑局、不落产物） */
  errors: string[]
  warnings: string[]
  /** 进报告的机械断言行（读得出/读不出都记一行） */
  guards: string[]
}

/**
 * 纯函数：证据 run 目录 + 显式覆盖 → 本闸的对局目标（side / 对手 / 版本）。
 *
 * 推导序（与 CLI 帮助同一处口径）：
 * 1. **side**：`plan.side<N>.planId`（或 `summary[.side1].planId`）哪个等于 `--base` 的 planId ⇒ side N；
 *    两侧都等于（**镜像自比批**，d1/d7 镜像臂的常见形态）⇒ 判为合法证据链：对手 = 该树自身、side 记 0
 *    （镜像两侧对称，取 0 不引入先手偏差），并记 warning；两者都不匹配/missing ⇒ fail-fast
 *    （除非显式 `--side`，降级为 warning + 显式值）。
 * 2. **对手**：`plan.side<1-side>.json` 归档 + 其 `context.deckCode` ⇒ 对手 = 计划型（完全复现证据对局）；
 *    side=1 时对手侧必须为归档计划（baseline 无法当主计划）；side=0 且无归档 ⇒ 回落
 *    `{type:"baseline"}` + 显式 `--opponent-deck`（口径接近但对手策略不同，记 guard 行）。
 * 3. **版本**：config 档候选 = `summary.gameVersion` ?? `--game-version`（错误来源冲突一律 run-dir 优先 + warning）。
 */
export function deriveGateEvidence(input: GateEvidenceInput): GateEvidenceDerivation {
  const a = input.artifacts ?? null
  const ov = input.overrides ?? {}
  const errors: string[] = []
  const warnings: string[] = []
  const guards: string[] = []
  const runDir = a === null ? null : posixPath(a.runDir)
  const explicitSide = ov.side === undefined || ov.side === null ? null : ov.side
  const explicitDeck = strOf(ov.opponentDeck)
  const explicitVersion = strOf(ov.gameVersion)

  const planIdSide0 = planIdOfPlan(a?.planSide0) ?? strOf(a?.summary?.planId)
  const planIdSide1 = planIdOfPlan(a?.planSide1) ?? strOf(a?.summarySide1?.planId)
  const deckCodeSide0 = deckCodeOfPlan(a?.planSide0)
  const deckCodeSide1 = deckCodeOfPlan(a?.planSide1)
  const evidenceVersion = strOf(a?.summary?.gameVersion)
  const evidenceSeedBase = numOf(a?.summary?.seedBase)
  const evidenceGames = numOf(a?.summary?.games)
  const evidenceAlt = a?.summary?.alternateFirstPlayer

  // ── side ──
  let side: 0 | 1 | null = null
  let sideSource: GateEvidenceDerivation["sideSource"] = "none"
  if (a !== null) {
    if (a.summary === null) {
      errors.push(`证据目录 ${a.runDir} 缺 summary.json（plan:batch 批跑产物）——读不出 planId / seedBase / gameVersion；请用修复后的 plan:batch 重跑基线`)
    }
    const match0 = planIdSide0 !== null && planIdSide0 === input.basePlanId
    const match1 = planIdSide1 !== null && planIdSide1 === input.basePlanId
    if (match0 && match1) {
      // 镜像自比批（d1/d7 镜像臂的常见形态：两侧同一棵树）——**合法证据链**：
      // 证据 run 打的就是"该树 vs 自身"，故对手 = 该树自身；镜像下两侧对称 ⇒ side 固定记 0（不引入偏差）。
      side = explicitSide ?? 0
      sideSource = "run-dir"
      warnings.push(
        `证据目录 ${a.runDir} 是**镜像自比批**（plan.side0/side1 的 planId 都是 ${input.basePlanId}）⇒`
        + `对手 = 该树自身（镜像臂的证据链，合法）；侧别按 ${side} 记（镜像两侧对称，取 0 不引入先手偏差）`,
      )
    } else if (match0) {
      side = 0
      sideSource = "run-dir"
    } else if (match1) {
      side = 1
      sideSource = "run-dir"
    } else if (explicitSide !== null) {
      side = explicitSide
      sideSource = "explicit"
      warnings.push(
        `证据目录 ${a.runDir} 的 planId（side0=${planIdSide0 ?? "缺"} / side1=${planIdSide1 ?? "缺"}）都不等于`
        + ` --base planId=${input.basePlanId} ⇒ 侧别改用显式 --side ${explicitSide}（须人工确认该 run 是 --base 的证据 run）`,
      )
    } else {
      errors.push(
        `证据目录 ${a.runDir} 读不出 --base 计划所下的侧别 side：summary.json.planId=${planIdSide0 ?? "缺"}、`
        + `summary.side1.json.planId=${planIdSide1 ?? "缺"} 与 --base planId=${input.basePlanId} 均不匹配；`
        + `请确认 --run-dir 是该计划的证据 run，或用 --side <0|1>（+ --opponent-deck）显式指定`,
      )
    }
    if (explicitSide !== null && sideSource === "run-dir" && explicitSide !== side) {
      warnings.push(`--side ${explicitSide} 与证据目录推导的 side ${side} 冲突 ⇒ 以 run-dir 为准（--side 被忽略）`)
    }
    // 归档计划与 summary 的 planId 自洽性（产物异常探针）：两者不一致说明 run 目录被混装过
    const archiveMismatch: string[] = []
    if (planIdOfPlan(a.planSide0) !== null && strOf(a.summary?.planId) !== null && planIdOfPlan(a.planSide0) !== strOf(a.summary?.planId)) {
      archiveMismatch.push(`plan.side0.json=${planIdOfPlan(a.planSide0)} vs summary.json=${strOf(a.summary?.planId)}`)
    }
    if (planIdOfPlan(a.planSide1) !== null && strOf(a.summarySide1?.planId) !== null && planIdOfPlan(a.planSide1) !== strOf(a.summarySide1?.planId)) {
      archiveMismatch.push(`plan.side1.json=${planIdOfPlan(a.planSide1)} vs summary.side1.json=${strOf(a.summarySide1?.planId)}`)
    }
    if (archiveMismatch.length > 0) {
      warnings.push(`证据目录 ${a.runDir} 的归档计划与 summary 的 planId 不自洽（${archiveMismatch.join("；")}）⇒ run 目录可能被混装，先核对产物`)
    }
  } else {
    if (explicitSide === null) {
      errors.push(`缺 --run-dir 时须显式 --side <0|1>（对局一致性口径：侧别不可省）`)
    } else {
      side = explicitSide
      sideSource = "explicit"
    }
    if (explicitDeck === null) {
      errors.push(`缺 --run-dir 时须显式 --opponent-deck <code>（无证据目录可从之推导对手牌表）`)
    }
  }

  const opponentSide = side === null ? null : (1 - side) as 0 | 1
  // ── 对手计划归档 ──
  let opponentPlanFile: string | null = null
  let archivedOpponentDeck: string | null = null
  if (a !== null && opponentSide !== null) {
    const archived = opponentSide === 0 ? a.planSide0 : a.planSide1
    archivedOpponentDeck = opponentSide === 0 ? deckCodeSide0 : deckCodeSide1
    if (archived !== null && archived !== undefined) {
      opponentPlanFile = posixPath(join(a.runDir, `plan.side${opponentSide}.json`))
      if (archivedOpponentDeck === null) {
        warnings.push(
          `证据目录的 plan.side${opponentSide}.json 缺 context.deckCode ⇒ 对手牌表只能用 --opponent-deck 显式给`,
        )
      }
    } else if (opponentSide === 0) {
      errors.push(
        `证据目录 ${a.runDir} 缺 plan.side0.json（证据批的主计划归档）⇒ side=1 模式下对手侧必须是归档计划（baseline 不能当主计划），`
        + `无法复现对局；请改用 --side 0（对手为计划型 + 读 plan.side1.json；或 baseline + --opponent-deck）`,
      )
    }
  }

  // ── 对手牌表 ──
  let opponentDeckCode: string | null = archivedOpponentDeck
  let opponentDeckSource: GateEvidenceDerivation["opponentDeckSource"] = archivedOpponentDeck !== null ? "run-dir" : "none"
  if (archivedOpponentDeck !== null && explicitDeck !== null && explicitDeck !== archivedOpponentDeck) {
    warnings.push(
      `--opponent-deck=${explicitDeck} 与证据目录归档的对手牌表 ${archivedOpponentDeck} 冲突 ⇒ 以 run-dir 为准（显式值被忽略）`,
    )
  }
  if (archivedOpponentDeck === null && explicitDeck !== null) {
    opponentDeckCode = explicitDeck
    opponentDeckSource = "explicit"
    if (a !== null) {
      warnings.push(
        `证据目录 ${a.runDir} 读不出对手牌表（无对手计划归档 / 归档缺 deckCode）⇒ 回落显式 --opponent-deck=${explicitDeck}；`
        + `该值与证据链的一致性由调用方负责`,
      )
    }
  }
  if (opponentDeckCode === null) {
    errors.push(
      `读不出对手牌表：${a === null ? "缺 --run-dir" : `证据目录 ${a.runDir} 无对手计划归档`}且未给 --opponent-deck <code>`,
    )
  }
  const opponentKind: GateEvidenceDerivation["opponentKind"] = opponentDeckCode === null
    ? null
    : opponentPlanFile === null ? "baseline" : "plan"

  // ── 版本（config 档候选）──
  let gameVersionCandidate: string | null = null
  let gameVersionSource: GateEvidenceDerivation["gameVersionSource"] = "none"
  if (evidenceVersion !== null) {
    gameVersionCandidate = evidenceVersion
    gameVersionSource = "run-dir"
    if (explicitVersion !== null && explicitVersion !== evidenceVersion) {
      warnings.push(
        `--game-version=${explicitVersion} 与证据 run 的 gameVersion=${evidenceVersion} 冲突 ⇒ 以 run-dir 为准（显式值被忽略）`,
      )
    }
  } else if (explicitVersion !== null) {
    gameVersionCandidate = explicitVersion
    gameVersionSource = "explicit"
    if (a !== null) {
      warnings.push(`证据目录 ${a.runDir} 的 summary 未标注 gameVersion（旧产物）⇒ 版本 config 档回落 --game-version=${explicitVersion}`)
    }
  }

  // ── 逐局执舵位核验（alternateFirstPlayer 纪律）──
  let alternation: GateEvidenceDerivation["evidence"]["alternation"] = null
  const perGame = a?.summary?.perGame
  const alternateFirstPlayer = evidenceAlt === true
  if (Array.isArray(perGame) && evidenceSeedBase !== null) {
    const mismatchedSeeds: number[] = []
    let counted = 0
    for (const row of perGame) {
      const rec = asRecord(row)
      const seed = rec === null ? null : numOf(rec.seed)
      const planSide = rec === null ? null : numOf(rec.planSide)
      if (seed === null || planSide === null) continue
      const i = seed - evidenceSeedBase
      const expected = alternateFirstPlayer && i % 2 === 1 ? 1 : 0
      counted++
      if (planSide !== expected) mismatchedSeeds.push(seed)
    }
    alternation = { perGame: counted, mismatchedSeeds, alternateFirstPlayer }
  }

  // ── 断言行 + 一致性 warning ──
  if (side !== null) {
    guards.push(
      `side=${side}（来源 ${sideSource}）：side=0 ⇒ 被测计划执舵批的主计划；side=1 ⇒ 被测计划为该批的对手计划（复用 plan:batch 的归档身份）`,
    )
    guards.push(`对手 = ${opponentKind === "plan" ? "计划型（读证据目录 plan.side" + String(opponentSide) + ".json 归档）" : "baseline（{type:\"baseline\"} 脚本策略：证据目录无对手计划归档，或未给 --run-dir）"}`)
  }
  if (opponentDeckCode !== null) guards.push(`对手牌表（来源 ${opponentDeckSource}）= ${opponentDeckCode}`)
  if (gameVersionCandidate !== null) {
    guards.push(`gameVersion config 档（来源 ${gameVersionSource}）= ${gameVersionCandidate}；最终生效版本 = V0 解析序（证据/显式 ?? 计划声明 ?? CURRENT_VERSION）`)
  } else {
    guards.push(`gameVersion config 档缺（证据 run 未标注 + 未给 --game-version）⇒ 最终生效版本 = 计划声明 ?? CURRENT_VERSION`)
  }
  guards.push(`两批同 seedBase=${input.gate.seedBase} × ${input.gate.games} 局 + alternateFirstPlayer ⇒ 逐种子配对（seed=seedBase+i）`)
  if (a !== null && evidenceSeedBase !== null && evidenceSeedBase !== input.gate.seedBase) {
    warnings.push(
      `证据 run 的 seedBase=${evidenceSeedBase} 与 --seed-base=${input.gate.seedBase} 不同 ⇒ 本闸测的对局不是证据链那批 seed`
      + `（对手/侧别/版本一致，但种子不同；对局一致性口径要求同批 seed 时请改用 --seed-base ${evidenceSeedBase}）`,
    )
  }
  if (alternation !== null) {
    if (!alternation.alternateFirstPlayer) {
      warnings.push(
        `证据 run 未开 alternateFirstPlayer ⇒ 该批主计划恒 side 0，与本闸（恒开交替）的先手分布不同；`
        + `本闸两批仍逐种子对齐（对照的是 base vs revised，不是与证据批同一局）`,
      )
    }
    if (alternation.mismatchedSeeds.length > 0) {
      warnings.push(
        `证据 run 的 perGame 执舵位与该 run 自身 seedBase 的交替纪律不符（${alternation.mismatchedSeeds.length}/${alternation.perGame} 局：`
        + `${alternation.mismatchedSeeds.slice(0, 8).join(", ")}${alternation.mismatchedSeeds.length > 8 ? ", …" : ""}）⇒ 证据产物异常，核对 plan:batch 版本`,
      )
    }
  }
  if (a !== null && evidenceGames !== null && evidenceGames !== input.gate.games) {
    guards.push(
      `注意：证据 run 是 ${evidenceGames} 局/批，本闸是 ${input.gate.games} 局/批（–games 独立于证据批局数；`
      + `证据 run 的局数决定其决策证据量，不限制本次重测的局数）`,
    )
  }

  return {
    runDir,
    side,
    sideSource,
    opponentSide,
    opponentPlanFile,
    opponentKind,
    opponentDeckCode,
    opponentDeckSource,
    gameVersionCandidate,
    gameVersionSource,
    evidence: {
      runDir,
      planIdSide0,
      planIdSide1,
      deckCodeSide0,
      deckCodeSide1,
      seedBase: evidenceSeedBase,
      games: evidenceGames,
      alternateFirstPlayer: typeof evidenceAlt === "boolean" ? evidenceAlt : null,
      alternation,
    },
    errors,
    warnings,
    guards,
  }
}

/**
 * 纯函数：版本三档的来源解析（V0 解析序的第一档 = "config"）。
 * - `configCandidate` = 证据 run 的 gameVersion ?? `--game-version`（冲突时 run-dir 优先，warning 在推导层）；
 * - `declared` = base/revised/对手 计划声明的共同版本（不一致 ⇒ error，与 plan:arena 的 `commonDeclaredVersion` 同口径）；
 * - 最终生效版本由 CLI 交 `resolveBatchGameVersion(config, declared, {force})`（与 plan:batch 逐字同口径）。
 */
export function resolveGateVersion(input: {
  gameVersionCandidate: string | null
  declaredVersions: readonly (string | undefined)[]
}): { configCandidate: string | null; declared: string | undefined; errors: string[]; guards: string[] } {
  const distinct = [...new Set(input.declaredVersions.filter((v): v is string => typeof v === "string" && v !== ""))]
  const errors: string[] = []
  if (distinct.length > 1) {
    errors.push(
      `base/revised/对手计划声明的 gameVersion 不一致（${distinct.join(" / ")}）——两臂用不同词表对局会引入漂移噪声；`
      + `请用 --game-version 显式钉扎，或统一计划版本`,
    )
  }
  const configCandidate = input.gameVersionCandidate
  const declared = distinct[0]
  const guards = configCandidate === null
    ? [`版本 config 档未给（证据 run 未标注 + 未给 --game-version）⇒ 生效版本 = 计划声明 ${declared ?? "缺"} ?? CURRENT_VERSION（V0 解析序）`]
    : [`版本 config 档 = ${configCandidate}；计划声明 = ${declared ?? "缺（未声明）"}`]
  return { configCandidate, declared, errors, guards }
}

// ── 报告装配 ──────────────────────────────────────────────────────────

export interface GatePlanRef {
  planFile: string
  planId: string
  /**
   * 内容寻址 planId（`computePlanId`；剔除 planId/parentPlanId/createdAt/**sampling**）。
   * 零修订守卫同时看**声明** planId 与**内容** id：只改 planId 字段而树不变也算零修订（CLI 判定）。
   * 2026-09-20 H12：`sampling` 退出内容寻址后，reflect 每轮重写 sampling 不再让本判据落空
   * （此前每个真正 no-op 的修订都会被当成"有修订"跑完两批对局）。
   */
  computedPlanId?: string
  deckCode: string
}

// ── 自适应预算（E2 / M11：按区间加局）────────────────────────────────
//
// 口径（2026-11-09）：`--games` 仍是**固定**预算（单轮批跑，行为逐字节不变）。
// 自适应模式由 `--games-max` 显式开启：每轮跑一批**新的 seed 区间**（seed 互不重叠），
// 累计配对后重算三区裁决；**CI 一旦给出 adopt/reject 就停**，否则加 `--games-step` 局继续，
// 直到 `--games-max`。到顶仍是 inconclusive ⇒ `stoppedBy="max-games"`（"局数不足"的真实回答，
// 不得读成"不升"）。
//
// 与 `output/**/strength-gate/rerun-budget/` 容器**无关**：那个目录只是人工重跑本闸时把
// base.json / candidate.json / gate/ 放在一起的容器，其 `params.games` 是一次性固定值；
// 本机制不读也不写该容器，只在 `gate-report.json` 增一个 `escalation` 块（固定模式不写）。

/** 自适应预算的停止原因（封闭集） */
export type GateEscalationStop = "decided" | "max-games"

/** 一轮自适应批跑的读数（累计口径：n / meanDiffPp / CI 都含此前各轮） */
export interface GateEscalationRound {
  /** 1-based 轮次 */
  round: number
  /** 本轮每批局数（= 本轮新增的 seed 数） */
  games: number
  /** 本轮 seed 梯起点 */
  seedBase: number
  /** 累计配对样本数（含此前各轮） */
  n: number
  /** 累计均值 Δ（0.5 记分制 pp） */
  meanDiffPp: number
  /** 累计 CI（百分位 bootstrap；样本不足 ⇒ null） */
  ci: { lower: number; upper: number } | null
  /** 本轮的累计裁决 */
  verdict: GateVerdict
  /** 本轮之后的停止原因；继续 ⇒ null */
  stop: GateEscalationStop | null
}

/** `gate-report.json` 的 `escalation` 增量可选键（固定 `--games` 模式不写该键） */
export interface GateEscalation {
  /** 策略名（口径单一来源；后续新增策略另起名） */
  policy: "ci-until-decided"
  /** 首轮局数（= CLI 的 --games） */
  minGames: number
  /** 预算上限（CLI 的 --games-max） */
  maxGames: number
  /** 每轮增量（CLI 的 --games-step） */
  stepGames: number
  /** 逐轮读数（含首轮） */
  rounds: GateEscalationRound[]
  /** 实际累计每批局数（= 各轮 games 之和） */
  totalGames: number
  /** 实际累计配对数 */
  totalPairs: number
  stoppedBy: GateEscalationStop
}

/**
 * 纯函数：给定当前裁决与**累计预算消耗**，决定是否继续加局、下一轮跑多少局。
 *
 * 三个量必须分清（CLI 侧一一对应）：
 * - `consumed`：已经跑掉的**累计每批局数**（各轮 games 之和）；
 * - `maxGames`：累计上限（= CLI `--games-max`）；
 * - `stepGames`：下一轮想新增的局数（= CLI `--games-step`，缺省 = `--games`）。
 *
 * 返回值 `nextGames` 是**下一轮的每批局数**（不是累计值）——末尾按剩余预算夹紧，
 * 因此 `consumed + nextGames ≤ maxGames` 恒成立，不会超预算。
 */
export function nextEscalationOf(input: {
  verdict: GateVerdict
  /** 已跑掉的累计每批局数 */
  consumed: number
  maxGames: number
  stepGames: number
}): { continue: false; stoppedBy: GateEscalationStop } | { continue: true; nextGames: number } {
  // CI 已给出 adopt / reject ⇒ 停止；只有 inconclusive 才加局（no-op 走零修订分支、不进本循环）
  if (input.verdict !== "inconclusive") return { continue: false, stoppedBy: "decided" }
  const step = Math.max(1, Math.floor(input.stepGames))
  const remaining = Math.floor(input.maxGames) - Math.floor(input.consumed)
  if (remaining <= 0) return { continue: false, stoppedBy: "max-games" }
  return { continue: true, nextGames: Math.min(step, remaining) }
}

/**
 * 纯函数：多轮 summary 合并成一份口径统计（供 `readings.base/revised` 用）。
 * 只合并既有字段：局数/胜负平相加，avgRounds 按局数加权，perGame 顺序拼接。
 */
export function mergeSideSummaries(
  parts: readonly GateSideBatchSummary[],
): GateSideBatchSummary | null {
  const list = parts.filter((s) => s.games > 0 || (s.perGame?.length ?? 0) > 0)
  if (list.length === 0) return null
  const games = list.reduce((acc, s) => acc + s.games, 0)
  const wins = list.reduce((acc, s) => acc + s.wins, 0)
  const losses = list.reduce((acc, s) => acc + s.losses, 0)
  const draws = list.reduce((acc, s) => acc + s.draws, 0)
  const weighted = list.reduce((acc, s) => acc + s.avgRounds * s.games, 0)
  const perGame = list.flatMap((s) => s.perGame ?? [])
  return {
    planId: list[0]!.planId,
    games,
    wins,
    losses,
    draws,
    avgRounds: games === 0 ? 0 : weighted / games,
    ...(perGame.length > 0 ? { perGame } : {}),
  }
}

/** 一轮批跑的输出（注入点：真实实现 = `runPlanBatch` 两批；单测注入假实现） */
export interface GateRoundRunResult {
  /** 本轮 base 批被测计划侧的逐局记录 */
  baseGames: readonly GateSideGame[]
  /** 本轮 revised 批被测计划侧的逐局记录 */
  revisedGames: readonly GateSideGame[]
  baseSummary: GateSideBatchSummary
  revisedSummary: GateSideBatchSummary
}

export interface AdaptiveRoundsInput {
  /** 首轮局数（= CLI --games） */
  minGames: number
  /** 预算上限；null = 固定模式（只跑一轮，等价于旧行为） */
  maxGames: number | null
  /** 每轮增量；null ⇒ 等于 minGames */
  stepGames: number | null
  /** 首轮 seed 梯起点 */
  seedBase: number
  alpha: number
  minEffect: number
  replicates: number
  rngSeed: number
  stall: Required<ArenaStallOptions>
  /** 跑一轮（round 从 1 起、games/seedBase 由本函数决定） */
  runRound: (spec: { round: number; games: number; seedBase: number }) => Promise<GateRoundRunResult>
  /** 每轮结束的回调（CLI 用来打日志；单测可省） */
  onRound?: (round: GateEscalationRound) => void
}

export interface AdaptiveRoundsOutcome {
  rounds: GateEscalationRound[]
  /** 累计配对（跨轮并集；seed 重复由 `seedPairsOf` 报错） */
  pairs: GateSeedPairReading[]
  baseSummaries: GateSideBatchSummary[]
  revisedSummaries: GateSideBatchSummary[]
  /** 固定模式不产出该块（⇒ 报告不写 `escalation` 键，旧形状逐字节不变） */
  escalation?: GateEscalation
  /** 逐种子配对的非阻断告警（跨轮累积、去重） */
  warnings: string[]
}

/**
 * 自适应续打循环（纯编排：不读盘、不跑引擎，IO 全经 `runRound` 注入）。
 *
 * 停止条件（封闭集）：
 * 1. 累计裁决 `adopt` / `reject` ⇒ `stoppedBy="decided"`（CI 已经给出结论，加局无意义）；
 * 2. 累计局数到 `maxGames` 仍 `inconclusive` ⇒ `stoppedBy="max-games"`（局数不足的真实回答）；
 * 3. 固定模式（`maxGames === null`）⇒ 只跑一轮，不写 escalation。
 *
 * 下一轮的 seed 梯起点 = 本轮实际消耗的最大 seed + 1（数据驱动，不假设 seed 公式），
 * 因此跨轮 seed 互不重叠；若重叠，`seedPairsOf` 的 duplicate-seed 检查会 fail-fast。
 */
export async function runAdaptiveRounds(input: AdaptiveRoundsInput & {
  /**
   * B8：被测（或对手）计划引用座位字段时置 `required: true` ⇒ 每轮判定前检查两条臂的
   * 逐种子成对完整性，不完整直接阻止采纳（守卫名 `incomplete-seat-pairs`）。
   * `baseFailures` / `revisedFailures` = 该臂失败局涉及的 seed（缺省 = 无失败）。
   */
  seatPairs?: {
    required: boolean
    baseFailures?: readonly number[]
    revisedFailures?: readonly number[]
  }
  /**
   * 配对模型（B8）：
   * - `"seed"`（缺省）= {@link seedPairsOf}：每 seed 每臂一局，重复 seed 显式报错（旧契约）；
   * - `"seat"` = {@link seatAwarePairsOf}：座次成对批（每 seed side0 + side1 各一局），
   *   键 = (seed, planSide)，两条座次各产一个配对。
   * 两条路径互不干扰；缺省值保证旧行为逐字节不变。
   */
  pairing?: "seed" | "seat"
}): Promise<AdaptiveRoundsOutcome> {
  const adaptive = input.maxGames !== null
  const stepGames = input.stepGames ?? input.minGames
  const rounds: GateEscalationRound[] = []
  const baseSummaries: GateSideBatchSummary[] = []
  const revisedSummaries: GateSideBatchSummary[] = []
  const baseGames: GateSideGame[] = []
  const revisedGames: GateSideGame[] = []
  let games = input.minGames
  let seedBase = input.seedBase
  let round = 1
  let pairs: GateSeedPairReading[] = []
  const warnings: string[] = []
  for (;;) {
    const result = await input.runRound({ round, games, seedBase })
    baseSummaries.push(result.baseSummary)
    revisedSummaries.push(result.revisedSummary)
    baseGames.push(...result.baseGames)
    revisedGames.push(...result.revisedGames)
    // 配对模型二选一：座次成对批走独立的 (seed, side) 路径，旧单 seed 路径原样保留。
    const seatMode = input.pairing === "seat"
    const paired = seatMode
      ? seatAwarePairsOf(baseGames, revisedGames, input.stall)
      : seedPairsOf(baseGames, revisedGames, input.stall)
    if (paired.errors.length > 0) {
      throw new Error(
        (seatMode ? "逐座次配对不成立（fail-fast）：" : "逐种子配对不成立（fail-fast）：")
        + `\n- ${paired.errors.join("\n- ")}`,
      )
    }
    pairs = paired.pairs
    for (const w of paired.warnings) if (!warnings.includes(w)) warnings.push(w)
    const cumulative = pairedReadingOf(pairs, {
      alpha: input.alpha,
      replicates: input.replicates,
      seed: input.rngSeed,
    })
    // B8：座位计划的成对完整性（两条臂各自都要每个 seed 两侧齐备）——不完整即阻止采纳。
    const seatPairsInput = input.seatPairs?.required === true
      ? (() => {
        const base = seatPairCompletenessOf(baseGames, { failures: input.seatPairs?.baseFailures })
        const revised = seatPairCompletenessOf(revisedGames, { failures: input.seatPairs?.revisedFailures })
        return {
          completeness: {
            complete: base.complete && revised.complete,
            seeds: [...new Set([...base.seeds, ...revised.seeds])].sort((a, b) => a - b),
            completeSeeds: base.completeSeeds.filter((seed) => revised.completeSeeds.includes(seed)),
          },
          line: "base: " + formatSeatPairCompleteness(base) + " ／ revised: " + formatSeatPairCompleteness(revised),
        }
      })()
      : undefined
    const judgement = judgeGate({
      noOp: false,
      n: cumulative.n,
      diffs: pairs.map((pair) => pair.diff),
      ci: cumulative.ci,
      alpha: input.alpha,
      minEffect: input.minEffect,
      ...(seatPairsInput !== undefined ? { seatPairs: seatPairsInput } : {}),
    })
    // 预算检查发生在**本轮已经跑完**之后 ⇒ 累计消耗必须含本轮（漏掉会多跑一轮、超预算）
    const consumed = rounds.reduce((acc, r) => acc + r.games, 0) + games
    const step = adaptive
      ? nextEscalationOf({ verdict: judgement.verdict, consumed, maxGames: input.maxGames as number, stepGames })
      : { continue: false as const, stoppedBy: "decided" as GateEscalationStop }
    const stop: GateEscalationStop | null = step.continue ? null : step.stoppedBy
    const roundReading: GateEscalationRound = {
      round,
      games,
      seedBase,
      n: cumulative.n,
      meanDiffPp: cumulative.meanDiffPp,
      ci: cumulative.ci === null ? null : { lower: cumulative.ci.lower, upper: cumulative.ci.upper },
      verdict: judgement.verdict,
      stop,
    }
    rounds.push(roundReading)
    input.onRound?.(roundReading)
    if (!step.continue) break
    const seeds = [...result.baseGames, ...result.revisedGames].map((g) => g.seed)
    if (seeds.length === 0) throw new Error("自适应续打失败：本轮没有逐局记录，无法接续 seed 梯")
    seedBase = Math.max(...seeds) + 1
    games = step.nextGames
    round += 1
  }
  const last = rounds[rounds.length - 1]!
  return {
    rounds,
    pairs,
    baseSummaries,
    revisedSummaries,
    warnings,
    ...(adaptive
      ? {
          escalation: {
            policy: "ci-until-decided" as const,
            minGames: input.minGames,
            maxGames: input.maxGames as number,
            stepGames,
            rounds,
            totalGames: rounds.reduce((acc, r) => acc + r.games, 0),
            totalPairs: pairs.length,
            stoppedBy: last.stop ?? "max-games",
          },
        }
      : {}),
  }
}

export interface PlanGateParams {
  games: number
  seedBase: number
  alternateFirstPlayer: boolean
  alpha: number
  /** 最小增益（主口径尺度 = 0.5 记分制胜率差；0.03 = 3pp） */
  minEffect: number
  concurrency: number
  traceSignatures: "full" | "lean"
  gameVersion: Version
  opponentDeckCode: string
  outDir: string
  bootstrap: { ciMethod: GateCiMethod; replicates: number; rngSeed: number }
  stall: Required<ArenaStallOptions>
}

export interface PlanGateReport {
  version: "PlanGateV1"
  verdict: GateVerdict
  exitCode: 0 | 1 | 2
  /** 接线开关（实用档 2026-09-18）：reject / no-op / 守卫 inconclusive ⇒ true；adopt 与普通 inconclusive ⇒ false（放行留痕） */
  adoptionBlocked: boolean
  /** 普通 inconclusive 放行的留痕标注；其余情形缺省 */
  adoptionNote?: string
  verdictReason: string
  verdictGuard: string | null
  params: PlanGateParams
  /** 阈值两尺度明示（避免 §10.18 的 pp 单位误用） */
  thresholds: {
    alpha: number
    level: number
    minEffect: number
    minEffectPp: number
    minEffectEquivDeltaWrPp: number
  }
  evidence: GateEvidenceDerivation
  plans: { base: GatePlanRef; revised: GatePlanRef }
  /** 逐种子配对明细（含 Δ） */
  pairs: GateSeedPairReading[]
  paired: GatePairedReading
  /**
   * 配对**回合数**读数（**增量可选键**，2026-10-09 L1-4 遗留 ③）：`plan.avgRounds` claim 的内接读数来源。
   * 旧产物（本键之前落盘的 `gate-report.json`）无此键 ⇒ 读侧按 n/a
   * （`resultReadingOfGate` 缺字段恒 `null` ⇒ claim 保持 deferred，**绝不读成 0**）。
   */
  rounds?: GateRoundsReading
  readings: {
    /** 被修复计划两批各自的非配对读数（protocol-v3 的 partial 口径：单方向；不把缺的方向当 0 胜） */
    base: ArenaPairReading
    revised: ArenaPairReading
    /** 两批合并后的 stall 表型（base/revised 各作一侧） */
    pooledStall: ArenaStallVerdict
  }
  runs: {
    /** 相对 --out 的路径（正斜杠） */
    base: string | null
    revised: string | null
    /** 每个批里谁是主计划（side=0 ⇒ gate-plan；side=1 ⇒ opponent-plan） */
    mainPlanOf: "gate-plan" | "opponent-plan" | null
    /** 可被 plan:batch 直接复跑的 config（相对 --out 的路径） */
    configs: { base: string | null; revised: string | null }
  }
  /**
   * **增量可选键**（E2 / M11，2026-11-09）：自适应预算的逐轮读数与停止原因。
   * 固定 `--games` 模式**不写**该键 ⇒ 旧产物形状与读侧行为逐字节不变。
   */
  escalation?: GateEscalation
  guards: string[]
  warnings: string[]
}

/** 一批里被测计划侧的口径统计（side0 = summary.json；side1 = summary.side1.json） */
export interface GateSideBatchSummary extends ArenaBatchSummaryLike {
  perGame?: Array<{ seed: number; planSide: 0 | 1; winner: 0 | 1 | null; rounds: number; gameDir: string }>
}

/** 纯函数：被测计划侧的口径统计 + 其批 run 目录 → protocol-v3 的单方向读数（复用，不重写） */
export function sideReadingOf(input: {
  label: string
  opponentLabel: string
  runDir: string
  summary: GateSideBatchSummary | null
  stall: Required<ArenaStallOptions>
}): ArenaPairReading {
  const reading = pairingReadingOf({
    a: input.label,
    b: input.opponentLabel,
    kind: "pool",
    runs: { aVsB: input.runDir, bVsA: "(single-direction)" },
    aVsB: input.summary,
    bVsA: null,
    stall: input.stall,
  })
  // 本闸每批只有**一个方向**（反向方向由 alternateFirstPlayer 在批内覆盖），
  // protocol-v3 的 "只有一个方向" 告警在闸里是口径本身、不是缺失数据 ⇒ 换成闸的说明行
  return {
    ...reading,
    warnings: reading.warnings.filter((w) => !w.includes("只有一个方向")),
  }
}

export interface AssembleGateReportInput {
  params: PlanGateParams
  evidence: GateEvidenceDerivation
  plans: { base: GatePlanRef; revised: GatePlanRef }
  noOp: boolean
  pairs: readonly GateSeedPairReading[]
  baseSummary: GateSideBatchSummary | null
  revisedSummary: GateSideBatchSummary | null
  runs: { base: string | null; revised: string | null; configs: { base: string | null; revised: string | null } }
  opponentLabel?: string
  guards?: readonly string[]
  warnings?: readonly string[]
  /** 自适应预算读数（缺省 = 固定 --games 模式，不写 escalation 键） */
  escalation?: GateEscalation
}

/**
 * 纯函数：报告装配（不读盘、不跑局；CLI 与单测共用同一装配点）。
 * 判据只来自 `pairs` + `params.{alpha,minEffect}`；读数只来自两批 summary。
 */
export function assembleGateReport(input: AssembleGateReportInput): PlanGateReport {
  const { params } = input
  const paired = pairedReadingOf(input.pairs, {
    alpha: params.alpha,
    replicates: params.bootstrap.replicates,
    seed: params.bootstrap.rngSeed,
  })
  // 配对回合数读数（增量键；口径与 paired 同种子配对口径对齐，见 GateRoundsReading）
  const rounds = roundsReadingOf(input.pairs)
  const judgement = judgeGate({
    noOp: input.noOp,
    n: paired.n,
    diffs: input.pairs.map((p) => p.diff),
    ci: paired.ci,
    alpha: params.alpha,
    minEffect: params.minEffect,
  })
  const opponentLabel = input.opponentLabel ?? "opponent"
  const baseReading = sideReadingOf({
    label: "base",
    opponentLabel,
    runDir: input.runs.base ?? "(no-run)",
    summary: input.baseSummary,
    stall: params.stall,
  })
  const revisedReading = sideReadingOf({
    label: "revised",
    opponentLabel,
    runDir: input.runs.revised ?? "(no-run)",
    summary: input.revisedSummary,
    stall: params.stall,
  })
  const pooledSlots = (input.baseSummary === null ? 0 : input.baseSummary.games) + (input.revisedSummary === null ? 0 : input.revisedSummary.games)
  const pooledDraws = (input.baseSummary?.draws ?? 0) + (input.revisedSummary?.draws ?? 0)
  const pooledStall = classifyStall({
    slots: pooledSlots,
    draws: pooledDraws,
    avgRoundsA: input.baseSummary?.avgRounds ?? null,
    avgRoundsB: input.revisedSummary?.avgRounds ?? null,
    options: params.stall,
  })
  const guards = [
    `三区判据：adopt ⟺ 配对 Δ 的 ${((1 - params.alpha) * 100).toFixed(1)}% CI 下界 > ${(params.minEffect * 100).toFixed(1)}pp（0.5 记分制）；`
    + `reject ⟺ CI 上界 ≤ 0；其余 inconclusive（局数不足的真实回答）`,
    `估计器：逐种子差分的百分位 bootstrap（replicates=${params.bootstrap.replicates}，RNG 种子=${params.bootstrap.rngSeed}，确定性可复跑）；`
    + `平局按 0.5 记分进 Δ（不丢样本），stall 表型单列读数`,
    `单位：主口径 = 0.5 记分制胜率差（Δ=1 ⇒ 100pp）；ΔWR 尺度换算 ×2（§10.18：ΔWR pp = 2 × 0.5 记分 pp）`,
    `配对回合数（\`rounds\`，增量键）：diffAvg = mean_i(revisedRounds_i − baseRounds_i)（与 Δ 同种子配对口径；`
    + `单位 = 回合，不是 pp）⇒ 供 \`plan.avgRounds\` claim 读数；逐对明细在 pairs[].baseRounds/revisedRounds`,
    ...input.evidence.guards,
    ...(input.guards ?? []),
  ]
  if (input.noOp) {
    guards.push(`零修订（声明 planId 或内容寻址 id 相同）⇒ 未跑局、无配对样本；产物照落以便审计（reject 类结论）`)
  }
  if (baseReading.directions === 1) {
    guards.push(`单方向读数：每批只有被测计划执舵的一个方向（反向先手方向由批内 alternateFirstPlayer 覆盖）⇒ 复用 protocol-v3 的 partial 口径，不把缺的方向当 0 胜`)
  }
  return {
    version: "PlanGateV1",
    verdict: judgement.verdict,
    exitCode: judgement.exitCode,
    adoptionBlocked: judgement.adoptionBlocked,
    ...(judgement.adoptionNote !== undefined ? { adoptionNote: judgement.adoptionNote } : {}),
    verdictReason: judgement.reason,
    verdictGuard: judgement.guard,
    params,
    thresholds: {
      alpha: params.alpha,
      level: 1 - params.alpha,
      minEffect: params.minEffect,
      minEffectPp: params.minEffect * 100,
      minEffectEquivDeltaWrPp: params.minEffect * 200,
    },
    evidence: input.evidence,
    plans: input.plans,
    pairs: [...input.pairs],
    paired,
    rounds,
    readings: { base: baseReading, revised: revisedReading, pooledStall },
    ...(input.escalation !== undefined ? { escalation: input.escalation } : {}),
    runs: {
      base: input.runs.base,
      revised: input.runs.revised,
      mainPlanOf: input.runs.base === null && input.runs.revised === null
        ? null
        : input.evidence.side === 1 ? "opponent-plan" : "gate-plan",
      configs: input.runs.configs,
    },
    guards,
    warnings: [...input.evidence.warnings, ...(input.warnings ?? [])],
  }
}

function pairingReadingOfMissingDirections(reading: ArenaPairReading): boolean {
  return reading.directions === 1
}

// ── 渲染 ──────────────────────────────────────────────────────────────

function pctOrNa(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

function ppOf(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}pp`
}

/** 纯函数：报告 → markdown（人类可读结论表；口径行与 JSON 同源） */
export function renderPlanGateMarkdown(report: PlanGateReport): string {
  const p = report.params
  const verdictLabel = report.verdict === "adopt"
    ? "ADOPT（采纳）"
    : report.verdict === "reject"
      ? "REJECT（拒绝采纳）"
      : report.verdict === "no-op"
        ? "NO-OP（零修订，拒绝类）"
        : "INCONCLUSIVE（局数不足，不下结论）"
  const out: string[] = []
  out.push("# plan:gate 报告（reflect 修订的配对胜率闸）")
  out.push("")
  out.push(
    `## 结论：${verdictLabel} · exit=${report.exitCode}`
      + (report.adoptionBlocked ? " · 阻止采纳" : report.adoptionNote !== undefined ? " · 放行（留痕：无强度证据）" : " · 放行"),
  )
  out.push("")
  out.push(`- ${report.verdictReason}`)
  if (report.verdictGuard !== null) out.push(`- 守卫：\`${report.verdictGuard}\``)
  out.push("")
  out.push("## 判据与阈值")
  out.push("")
  out.push(`- 三区：\`adopt\` ⟺ 配对 Δ 的 ${(report.thresholds.level * 100).toFixed(1)}% CI 下界 > ${report.thresholds.minEffectPp.toFixed(1)}pp`
    + `（0.5 记分制；= ${report.thresholds.minEffectEquivDeltaWrPp.toFixed(1)}pp ΔWR）；\`reject\` ⟺ CI 上界 ≤ 0；其余 \`inconclusive\``)
  out.push(`- 退出码：adopt=0 / reject=1 / inconclusive=2（no-op = reject 类 = 1）；采纳决策读 \`adoptionBlocked\`（实用档 2026-09-18：reject / no-op / 守卫 inconclusive 阻止；**普通 inconclusive 放行但留痕** \`adoptionNote\`）`)
  out.push(`- 估计器：逐种子差分的百分位 bootstrap（replicates=${p.bootstrap.replicates}，RNG 种子=${p.bootstrap.rngSeed}）；`
    + `平局 0.5 记分进 Δ（不丢样本）；次口径 = 精确符号检验（不进裁决）`)
  out.push("")
  out.push("## 对局一致性（证据链）")
  out.push("")
  out.push(`- 证据 run 目录：\`${report.evidence.runDir ?? "（未给 --run-dir）"}\``)
  out.push(`- 侧别 side = ${report.evidence.side ?? "?"}（来源 ${report.evidence.sideSource}）· 对手 = ${report.evidence.opponentKind ?? "?"}`
    + `（对手侧 ${report.evidence.opponentSide ?? "?"}）· 对手计划归档 = \`${report.evidence.opponentPlanFile ?? "（无）"}\``)
  out.push(`- 对手牌表（来源 ${report.evidence.opponentDeckSource}）= \`${report.evidence.opponentDeckCode ?? "?"}\``)
  out.push(`- gameVersion = ${p.gameVersion}（config 档来源 ${report.evidence.gameVersionSource}：${report.evidence.gameVersionCandidate ?? "缺"}）`
    + ` · seedBase = ${p.seedBase} · 每批 ${p.games} 局 · alternateFirstPlayer = ${p.alternateFirstPlayer}`)
  const ev = report.evidence.evidence
  out.push(`- 证据 run 自述：side0 planId=\`${ev.planIdSide0 ?? "缺"}\` · side1 planId=\`${ev.planIdSide1 ?? "缺"}\``
    + ` · seedBase=${ev.seedBase ?? "缺"} · games=${ev.games ?? "缺"} · alternateFirstPlayer=${ev.alternateFirstPlayer ?? "缺"}`)
  if (ev.alternation !== null) {
    out.push(`- 逐局执舵位核验：${ev.alternation.perGame} 局中 ${ev.alternation.mismatchedSeeds.length} 局与该 run 自身 seedBase 的交替纪律不符`)
  }
  out.push(`- 计划：base \`${report.plans.base.planId}\`（${report.plans.base.planFile}，牌表 ${report.plans.base.deckCode.slice(0, 12)}…）`
    + ` → revised \`${report.plans.revised.planId}\`（${report.plans.revised.planFile}，牌表 ${report.plans.revised.deckCode.slice(0, 12)}…）`)
  out.push("")
  out.push("## 配对统计（主口径：逐种子差分）")
  out.push("")
  // 自适应预算段（增量：固定 --games 模式无该键 ⇒ 整段不渲染，报告逐字节不变）
  if (report.escalation !== undefined) {
    const es = report.escalation
    out.push(`- 自适应预算（${es.policy}）：--games ${es.minGames} 起、每轮 +${es.stepGames}、上限 ${es.maxGames}；`
      + `实际 ${es.rounds.length} 轮 / 累计 ${es.totalGames} 局 / ${es.totalPairs} 对；停止原因 = \`${es.stoppedBy}\``)
    for (const round of es.rounds) {
      out.push(`  - 第 ${round.round} 轮：+${round.games} 局（seedBase=${round.seedBase}）⇒ n=${round.n}、`
        + `均值 Δ=${round.meanDiffPp.toFixed(2)}pp、CI=[${round.ci === null ? "n/a" : `${(round.ci.lower * 100).toFixed(2)}, ${(round.ci.upper * 100).toFixed(2)}`}]pp`
        + ` ⇒ \`${round.verdict}\`` + (round.stop === null ? "（继续加局）" : `（停止：${round.stop}）`))
    }
  }
  const pr = report.paired
  out.push(`- n = ${pr.n} 对 · 均值 Δ = ${(pr.meanDiff * 100).toFixed(2)}pp（0.5 记分制；= ${(pr.equivDeltaWrPp).toFixed(2)}pp ΔWR）`
    + ` · sd = ${pr.sd === null ? "n/a" : pr.sd.toFixed(4)} · MDE80（观测 sd）= ${pr.mde80Pp === null ? "n/a" : `${pr.mde80Pp.toFixed(1)}pp`}`)
  out.push(`- ${(p.bootstrap.replicates > 0 ? `${(1 - p.alpha) * 100}` : "")}% 百分位 CI = [${pr.ci === null ? "n/a" : `${(pr.ci.lower * 100).toFixed(2)}, ${(pr.ci.upper * 100).toFixed(2)}`}]pp`
    + `（半宽 ${pr.ci === null ? "n/a" : `${(pr.ci.halfWidth * 100).toFixed(2)}pp`}）`)
  out.push(`- 平局/决胜结构：drawPairs=${pr.drawPairs}（双平局 ${pr.bothDrawPairs} / 单侧平局 ${pr.splitDrawPairs}）`
    + ` · decisivePairs=${pr.decisivePairs} · roundCapPairs=${pr.roundCapPairs}`)
  // 增量行（2026-10-09 L1-4 遗留 ③）：配对回合数读数——旧产物无 rounds 键 ⇒ 显式 n/a，不伪装成 0
  const rd = report.rounds
  const rdNum = (v: number | null | undefined): string => (v === null || v === undefined ? "n/a" : v.toFixed(2))
  out.push(`- 配对 Δ 平均回合数 = ${rd === undefined || rd.diffAvg === null ? "n/a" : `${rd.diffAvg > 0 ? "+" : ""}${rd.diffAvg.toFixed(2)}`}`
    + `（修订臂 − 基线臂；口径 = 逐种子回合差再平均，n=${rd === undefined ? "n/a" : rd.n}；`
    + `base/revised = ${rdNum(rd?.baseAvg)}/${rdNum(rd?.revisedAvg)}）`
    + (rd === undefined ? ` · 本报告无 \`rounds\` 键（旧产物）⇒ \`plan.avgRounds\` claim 无内接读数（按 n/a，不读成 0）` : ""))
  out.push(`- 次口径（符号检验复核，不进裁决）：revisedBetter=${pr.sign.revisedBetter} / baseBetter=${pr.sign.baseBetter}`
    + ` / ties=${pr.sign.ties}，双侧精确 p=${pr.sign.pValueTwoSided.toFixed(4)}`)
  if (pr.decisiveOnly !== null) {
    out.push(`- 敏感性口径（只留两局皆分胜负的 seed，n'=${pr.decisiveOnly.n}）：均值 Δ = ${pr.decisiveOnly.meanDiffPp.toFixed(2)}pp`
      + `，CI = [${pr.decisiveOnly.ci === null ? "n/a" : `${(pr.decisiveOnly.ci.lower * 100).toFixed(2)}, ${(pr.decisiveOnly.ci.upper * 100).toFixed(2)}`}]pp`
      + `（平局信息的代价显式化；主口径仍是全样本）`)
  }
  out.push("")
  out.push("## 非配对参考读数（protocol-v3 复用：单方向 partial 口径）")
  out.push("")
  out.push("| 批 | 胜负平 | slots | decisive | aWinRate(0.5) | ΔWR | drawRate | avgRounds | stall |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---|")
  for (const [label, r] of [["base", report.readings.base], ["revised", report.readings.revised]] as const) {
    out.push(`| ${label} | ${r.aWins}W/${r.bWins}L/${r.draws}D | ${r.slots} | ${r.decisive}`
      + ` | ${pctOrNa(r.aWinRate)} | ${ppOf(r.deltaWR)} | ${pctOrNa(r.drawRate)}`
      + ` | ${r.avgRounds.aVsB === null ? "n/a" : r.avgRounds.aVsB.toFixed(2)} | ${r.stall.stall ? `stall[${r.stall.reasons.join("+")}]` : "非 stall"} |`)
  }
  out.push("")
  out.push(`- 合并 stall 表型：${report.readings.pooledStall.detail}`)
  out.push(`- stall 判据（§10.18）：drawRate ≥ ${(p.stall.drawRateThreshold * 100).toFixed(1)}% 或`
    + ` max(avgRounds)/${p.stall.maxRounds} ≥ ${p.stall.roundCapRatio} 且有平局；ΔWR 的分母是决胜局，全平局 ⇒ null（不是 0%）`)
  out.push("")
  out.push("## 逐种子配对明细")
  out.push("")
  out.push("| seed | planSide | base | revised | 得分 base→revised | Δ | 回合 base/revised | 形态 |")
  out.push("|---:|---:|---|---|---|---:|---|---|")
  if (report.pairs.length === 0) {
    out.push("| — | — | — | — | — | — | — | 无配对样本（零修订 / 未跑局） |")
  }
  for (const pair of report.pairs) {
    const w = (v: 0 | 1 | null): string => (v === null ? "draw" : `side${v}`)
    const shape = pair.bothDrawPair ? "双平局(stall 表型)" : pair.drawPair ? "单侧平局" : "决胜"
    out.push(`| ${pair.seed} | ${pair.planSide} | ${w(pair.baseWinner)} | ${w(pair.revisedWinner)}`
      + ` | ${pair.baseScore} → ${pair.revisedScore} | ${pair.diff > 0 ? "+" : ""}${pair.diff}`
      + ` | ${pair.baseRounds}/${pair.revisedRounds} | ${shape}${pair.roundCapPair ? "+round-cap" : ""} |`)
  }
  out.push("")
  out.push("## 批跑目录与 config")
  out.push("")
  out.push(`- base 批：\`${report.runs.base ?? "（未跑）"}\`${report.runs.configs.base === null ? "" : ` · config \`${report.runs.configs.base}\``}`)
  out.push(`- revised 批：\`${report.runs.revised ?? "（未跑）"}\`${report.runs.configs.revised === null ? "" : ` · config \`${report.runs.configs.revised}\``}`)
  out.push(`- 每批的主计划 = ${report.runs.mainPlanOf === "opponent-plan" ? "对手计划（side=1：被测计划是该批的对手）" : report.runs.mainPlanOf === "gate-plan" ? "被测计划（side=0）" : "（未跑）"}`)
  out.push("")
  out.push("## 口径与守卫")
  out.push("")
  for (const g of report.guards) out.push(`- ${g}`)
  out.push("")
  if (report.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of report.warnings) out.push(`- ⚠️ ${w}`)
    out.push("")
  }
  out.push("## 判读纪律")
  out.push("")
  out.push("- 本闸只比 base 与 revised 两棵树在**同一对手/同一侧别/同一版本/同一 seed 梯**上的配对结果；"
    + "coverage / fallback / lint findings / 静态回放 diff 是过程读数，**不构成本闸的证据**（P2-1③）。")
  out.push("- 采纳策略（实用档 2026-09-18，用户裁定）：`reject` / `no-op` / 守卫触发的 inconclusive"
    + "（no-pairs / insufficient-pairs / zero-difference）**阻止采纳**；**普通 inconclusive（区间跨阈）放行但留痕**"
    + "（`adoptionBlocked=false` + `adoptionNote`，接线方须把 verdict 记入产物）——闸拦的是显著退化与零信息产物，"
    + "不是「测不出」。要拿到 adopt 级结论请加局数（`--games`）或缩小 `--min-effect`。")
  out.push("- 平局与 stall 局**留在配对层**（Δ=0 或 ±0.5）；全平局/零差分一律 `inconclusive`（守卫 `zero-difference`），"
    + "**不得**读成「显著不升」。")
  out.push("")
  return out.join("\n")
}
