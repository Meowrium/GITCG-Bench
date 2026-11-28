// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L1 窗口层纯函数：联盟值 → 二阶交互红利 dividend(S)（spec §2.4）+ 显著性判定 +
 * 报告组装（可单测，不碰引擎）。
 *
 * dividend(S) = Σ_{T⊆S} (−1)^{|S|−|T|} · v(T)
 *
 * 二阶（|S| = 2，行动对 {i,j}）展开：
 *   dividend({i,j}) = v({i,j}) − v({i}) − v({j}) + v(∅)
 *
 * 方差口径：四个联盟值在同一 `paired_seed_set` 下逐种子配对 ⇒ dividend 的**逐种子**
 * 序列可直接相减（公共方差被消掉），CI 由逐种子百分位 bootstrap 给出
 * （比 root-sum-square 上界紧；无逐种子序列时回落 RSS 并标注）。
 */

import type {
  ForcingSummaryV1,
  PotentialEstimateV1,
  WindowCoalitionValueV1,
  WindowDividendEntryV1,
  WindowDividendReportV1,
  WindowSingleReadingV1,
} from "./types.js"
import { bootstrapCi95, mulberry32, quantileSorted } from "./potential.js"

/** 联盟键：步序号升序逗号连接；空联盟（v(∅)）键为 `"∅"`。 */
export function coalitionKey(steps: readonly number[]): string {
  return steps.length === 0 ? "∅" : [...steps].sort((a, b) => a - b).join(",")
}

/**
 * 二阶红利需要的联盟集合：∅ + 全体单点 + 选定的行动对。
 *
 * @param steps 窗口内步序号（0-based）
 * @param pairSelector 选择哪些对参与二阶分析（缺省 = 全部对，C(k,2)）
 */
export function planCoalitions(
  steps: readonly number[],
  pairSelector?: (pairs: Array<[number, number]>) => Array<[number, number]>,
): number[][] {
  const singles = steps.map((s) => [s])
  const allPairs: Array<[number, number]> = []
  for (let a = 0; a < steps.length; a++) {
    for (let b = a + 1; b < steps.length; b++) {
      allPairs.push([steps[a]!, steps[b]!])
    }
  }
  const pairs = pairSelector ? pairSelector(allPairs) : allPairs
  return [[], ...singles, ...pairs.map(([a, b]) => [a, b])]
}

/** 相邻对（setup → cash-out 的默认预算口径：只测时间相邻的行动对）。 */
export function adjacentPairs(steps: readonly number[]): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (let a = 0; a + 1 < steps.length; a++) {
    out.push([steps[a]!, steps[a + 1]!])
  }
  return out
}

/**
 * 行动对选取（**机械**、不看任何读数 ⇒ 不引入选择性偏倚）：
 * 按 (步距, 起点序号) 升序取前 `maxPairs` 对。
 * - `distance` = 上述全序（近距优先，长程对排后面）；
 * - `adjacent` = 只保留步距 1 的相邻对（setup → cash-out 的紧邻形态）。
 */
export function selectPairs(
  steps: readonly number[],
  mode: "distance" | "adjacent",
  maxPairs: number,
): Array<[number, number]> {
  const pairs: Array<[number, number]> = []
  for (let a = 0; a < steps.length; a++) {
    for (let b = a + 1; b < steps.length; b++) {
      if (mode === "adjacent" && b - a !== 1) continue
      pairs.push([steps[a]!, steps[b]!])
    }
  }
  pairs.sort((x, y) => {
    const dx = x[1] - x[0]
    const dy = y[1] - y[0]
    if (dx !== dy) return dx - dy
    return x[0] - y[0]
  })
  return maxPairs > 0 ? pairs.slice(0, maxPairs) : pairs
}

/** 逐种子百分位 bootstrap（配对差分用；重抽样单位 = 单个配对种子）。 */
export function pairedBootstrapCi95(
  perSeedValues: readonly number[],
  options: { iterations?: number; seedKey?: string } = {},
): [number, number] {
  if (perSeedValues.length === 0) return [0, 0]
  const iterations = options.iterations ?? 1000
  const n = perSeedValues.length
  let seed = 0x811c9dc5
  const key = options.seedKey ?? "paired"
  for (let i = 0; i < key.length; i++) {
    seed ^= key.charCodeAt(i)
    seed = Math.imul(seed, 0x01000193) >>> 0
  }
  const rand = mulberry32(seed)
  const means = new Array<number>(iterations)
  for (let it = 0; it < iterations; it++) {
    let sum = 0
    for (let k = 0; k < n; k++) {
      sum += perSeedValues[Math.floor(rand() * n)]!
    }
    means[it] = sum / n
  }
  means.sort((a, b) => a - b)
  return [quantileSorted(means, 0.025), quantileSorted(means, 0.975)]
}

/** CI 是否跨 0（= 不可判，spec §6.2 噪声门槛）。 */
export function ciCrossesZero(ci: [number, number]): boolean {
  return ci[0] <= 0 && ci[1] >= 0
}

/** 二项系数（符号检验用；n ≤ 64 时安全）。 */
function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0
  let result = 1
  for (let i = 1; i <= k; i++) {
    result = (result * (n - k + i)) / i
  }
  return result
}

/**
 * 单侧符号检验的精确 p 值：P(X ≥ agree)，X ~ Bin(n, 0.5)。
 *
 * 用途（spec §6.2 噪声纪律的加固）：逐种子配对差分的百分位 bootstrap 在
 * **样本退化**（K 个种子给出同一 dividend）时会得到零宽 CI ⇒ 单靠 CI 会误判显著。
 * 因此要求「同向种子数」在符号检验下也显著，才认协同/干扰。
 */
export function signTestP(agree: number, n: number): number {
  if (n <= 0) return 1
  const a = Math.max(0, Math.min(n, agree))
  let tail = 0
  for (let k = a; k <= n; k++) tail += binomial(n, k)
  return tail / 2 ** n
}

/** 符号一致性检验结果（进报告，供稳健判读）。 */
export interface SignGate {
  /** 与均值同向的非零种子数 */
  agree: number
  /** 非零种子数 */
  nonzero: number
  /** 精确单侧 p 值 */
  p: number
  /** p < 0.05 且 nonzero ≥ 6（样本量下限） */
  pass: boolean
}

/** 联盟样本：值 + 逐种子序列 + 强制落点诊断。 */
export interface CoalitionSample {
  steps: number[]
  phi: PotentialEstimateV1
  perSeed?: number[]
  forcing: ForcingSummaryV1
}

/** root-sum-square 保守 CI（无逐种子序列时的回落口径）。 */
function rssCi(a: PotentialEstimateV1, b: PotentialEstimateV1): number {
  const ha = (a.ci95[1] - a.ci95[0]) / 2
  const hb = (b.ci95[1] - b.ci95[0]) / 2
  return Math.sqrt(ha * ha + hb * hb)
}

function emptyForcing(): ForcingSummaryV1 {
  return { applied: 0, total: 0, misses: {} }
}

/** 逐种子序列可用的判据：四者长度一致且非空。 */
function hasPairedSeeds(samples: readonly CoalitionSample[]): boolean {
  if (samples.some((s) => !s.perSeed || s.perSeed.length === 0)) return false
  const len = samples[0]!.perSeed!.length
  return samples.every((s) => s.perSeed!.length === len)
}

/**
 * 单个二阶红利（行动对 {i,j}）。
 *
 * 入参四条联盟值必须来自**同一 paired seed set 的同一 K**；否则逐种子差分无意义
 * （此时函数回落 win_rate 差 + RSS CI，并在 `verdict` 里照常判 n/a/显著）。
 */
export function secondOrderDividend(args: {
  i: number
  j: number
  emptyValue: CoalitionSample
  iValue: CoalitionSample
  jValue: CoalitionSample
  pairValue: CoalitionSample
  bootstrapIterations?: number
}): WindowDividendEntryV1 {
  const { emptyValue, iValue, jValue, pairValue } = args
  const coalitions = [emptyValue, iValue, jValue, pairValue]
  const iterations = args.bootstrapIterations ?? 1000
  const paired = hasPairedSeeds(coalitions)

  let dividend: number
  let ci: [number, number]
  let signGate: SignGate | null = null
  if (paired) {
    const n = emptyValue.perSeed!.length
    const perSeed = new Array<number>(n)
    for (let s = 0; s < n; s++) {
      perSeed[s] =
        pairValue.perSeed![s]! - iValue.perSeed![s]! - jValue.perSeed![s]! + emptyValue.perSeed![s]!
    }
    dividend = perSeed.reduce((a, b) => a + b, 0) / n
    ci = pairedBootstrapCi95(perSeed, {
      iterations,
      seedKey: `dividend:${coalitionKey(iValue.steps)}+${coalitionKey(jValue.steps)}`,
    })
    const nonzero = perSeed.filter((v) => v !== 0)
    const agree = nonzero.filter((v) => (dividend >= 0 ? v > 0 : v < 0)).length
    const p = signTestP(agree, nonzero.length)
    signGate = { agree, nonzero: nonzero.length, p, pass: p < 0.05 && nonzero.length >= 6 }
  } else {
    dividend =
      pairValue.phi.win_rate - iValue.phi.win_rate - jValue.phi.win_rate + emptyValue.phi.win_rate
    const half =
      rssCi(pairValue.phi, iValue.phi) + rssCi(jValue.phi, emptyValue.phi)
    ci = [dividend - half, dividend + half]
  }

  const isNa = ciCrossesZero(ci)
  const verdict: WindowDividendEntryV1["verdict"] = isNa
    ? "n/a"
    : dividend > 0
      ? "synergy"
      : "interference"
  // 严格判读（推荐口径，spec §6.2 加固）：CI 排除 0 **且**符号一致性过闸
  const strictVerdict: WindowDividendEntryV1["verdict"] =
    isNa || (signGate !== null && !signGate.pass) ? "n/a" : verdict
  const forcingComplete = coalitions.every((c) => c.forcing.total === 0 || c.forcing.applied === c.forcing.total)
  return {
    steps: [args.i, args.j],
    dividend,
    dividend_ci95: ci,
    is_na: isNa,
    verdict,
    coalitions: coalitions.map((c) => ({
      steps: c.steps,
      phi: c.phi,
      phi_per_seed: c.perSeed,
      forcing: c.forcing,
    })),
    forcing_complete: forcingComplete,
    sign_gate: signGate,
    verdict_strict: strictVerdict,
    na_reason:
      !isNa && strictVerdict === "n/a"
        ? "sign_gate"
        : isNa
          ? "ci_crosses_zero"
          : null,
  }
}

/** 单步读数 v({i}) − v(∅)（非交互，作对照）。 */
export function singleReading(args: {
  stepIndex: number
  identity: string
  emptyValue: CoalitionSample
  value: CoalitionSample
  bootstrapIterations?: number
}): WindowSingleReadingV1 {
  const paired = hasPairedSeeds([args.emptyValue, args.value])
  let delta: number
  let ci: [number, number]
  if (paired) {
    const n = args.emptyValue.perSeed!.length
    const perSeed = new Array<number>(n)
    for (let s = 0; s < n; s++) {
      perSeed[s] = args.value.perSeed![s]! - args.emptyValue.perSeed![s]!
    }
    delta = perSeed.reduce((a, b) => a + b, 0) / n
    ci = pairedBootstrapCi95(perSeed, {
      iterations: args.bootstrapIterations ?? 1000,
      seedKey: `single:${args.stepIndex}`,
    })
  } else {
    delta = args.value.phi.win_rate - args.emptyValue.phi.win_rate
    const half = rssCi(args.value.phi, args.emptyValue.phi)
    ci = [delta - half, delta + half]
  }
  return {
    step_index: args.stepIndex,
    identity: args.identity,
    delta_phi: delta,
    delta_phi_ci95: ci,
    is_na: ciCrossesZero(ci),
  }
}

/** 空的联盟样本（引擎超预算/跳过时占位；显式标记 forcing.total = 0）。 */
export function placeholderCoalition(
  steps: number[],
  phi: PotentialEstimateV1,
): CoalitionSample {
  return { steps, phi, perSeed: undefined, forcing: emptyForcing() }
}

/** 报告组装：把逐窗口读数汇总 + 口径护栏（spec §七）。 */
export function buildWindowDividendReport(args: {
  gameId: string
  intervention?: "actual" | "deviation"
  refPolicy: string
  pairedSeedSet: string
  rolloutsPerValue: number
  seedBatchSize: number
  bootstrapIterations: number
  timeoutMs: number
  elapsedMs: number
  windows: WindowDividendReportV1["windows"]
  warnings: string[]
}): WindowDividendReportV1 {
  let pairsEvaluated = 0
  let pairsNa = 0
  let synergy = 0
  let interference = 0
  let coalitionValues = 0
  let rollouts = 0
  let forcingApplied = 0
  let forcingTotal = 0
  for (const w of args.windows) {
    // 每条联盟值只估一次：窗口的估计集合 = ∅ ∪ 全部单点 ∪ 已选行动对（低阶联盟被各对共享）
    const evaluated = 1 + w.singles.length + w.pairs.length
    coalitionValues += evaluated
    rollouts += evaluated * args.rolloutsPerValue
    for (const p of w.pairs) {
      pairsEvaluated++
      const strict = p.verdict_strict ?? p.verdict
      if (strict === "n/a") pairsNa++
      else if (strict === "synergy") synergy++
      else if (strict === "interference") interference++
      for (const c of p.coalitions) {
        forcingApplied += c.forcing.applied
        forcingTotal += c.forcing.total
      }
    }
  }
  const totalWindows = args.windows.length
  const nARatio = pairsEvaluated > 0 ? pairsNa / pairsEvaluated : 0
  const forcingHitRate = forcingTotal > 0 ? forcingApplied / forcingTotal : 1
  return {
    schema_version: "window_dividend.v1",
    generated_at: new Date().toISOString(),
    game_id: args.gameId,
    perspective_rule: "actor_view",
    ref_policy: args.refPolicy,
    paired_seed_set: args.pairedSeedSet,
    rollouts_per_value: args.rolloutsPerValue,
    order: 2,
    intervention: args.intervention ?? "actual",
    windows: args.windows,
    totals: {
      windows: totalWindows,
      pairs_evaluated: pairsEvaluated,
      pairs_na: pairsNa,
      synergy_count: synergy,
      interference_count: interference,
      coalition_values: coalitionValues,
      rollouts,
      elapsed_ms: args.elapsedMs,
      forcing_applied: forcingApplied,
      forcing_total: forcingTotal,
    },
    guardrails: {
      n_a_ratio: nARatio,
      forcing_hit_rate: forcingHitRate,
      seed_batch_size: args.seedBatchSize,
      bootstrap_iterations: args.bootstrapIterations,
      timeout_ms: args.timeoutMs,
    },
    warnings: args.warnings,
  }
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

function pp(x: number): string {
  return `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}pp`
}

function ciText(ci: [number, number]): string {
  return `[${(ci[0] * 100).toFixed(1)}, ${(ci[1] * 100).toFixed(1)}]`
}

/** 人读报告（Markdown；头部带 §七 口径护栏）。 */
export function formatWindowDividendReport(report: WindowDividendReportV1): string {
  const lines: string[] = []
  lines.push(`# L1 窗口层：二阶交互红利 ${report.game_id}`)
  lines.push("")
  lines.push(
    "> **判读纪律**：本报告是**归因读数**，不是强度证据（强度裁决走 `plan:arena` / `plan:gate` 配对胜率）。" +
      "`n/a` = dividend 的 95% CI 跨 0，即落在当前 K 的噪声内（spec §6.2：宁可漏报不可错归因）。",
  )
  lines.push("")
  lines.push("## 口径护栏")
  lines.push("")
  lines.push("| 项 | 值 |")
  lines.push("|---|---|")
  lines.push(`| 视角 | actor view（每个窗口按**它自己那一侧**读） |`)
  lines.push(
    `| 干预方式 | ${report.intervention === "deviation" ? "deviation（按位置改用 π_ref 非原轨迹候选 = 真偏离）" : "actual（强制原轨迹行动；π_ref 自生成轨迹下为恒为零）"} |`,
  )
  lines.push(`| 参照策略 π_ref | ${report.ref_policy} |`)
  lines.push(`| 配对种子集 | ${report.paired_seed_set}（K=${report.rollouts_per_value}） |`)
  lines.push(`| bootstrap | 逐种子配对差分重抽样 ${report.guardrails.bootstrap_iterations} 次 |`)
  lines.push(`| 交互阶数 | 2（|S| = 2；窗口 ≤ 6 步） |`)
  lines.push(`| n/a 占比 | ${pct(report.guardrails.n_a_ratio)}（${report.totals.pairs_na}/${report.totals.pairs_evaluated} 对） |`)
  lines.push(
    `| 强制落点命中率 | ${pct(report.guardrails.forcing_hit_rate)}（${report.totals.forcing_applied}/${report.totals.forcing_total}） |`,
  )
  lines.push(`| 单局超时 | ${report.guardrails.timeout_ms}ms（超时记平局 0.5） |`)
  lines.push(`| 联盟值 / rollout | ${report.totals.coalition_values} / ${report.totals.rollouts} |`)
  lines.push("")
  lines.push("## 汇总")
  lines.push("")
  lines.push(
    `窗口 ${report.totals.windows} ｜ 行动对 ${report.totals.pairs_evaluated} ｜ ` +
      `协同（正显著）${report.totals.synergy_count} ｜ 干扰（负显著）${report.totals.interference_count} ｜ ` +
      `n/a ${report.totals.pairs_na}`,
  )
  lines.push("")
  for (const w of report.windows) {
    lines.push(
      `### ${w.window_id}（round ${w.round} side ${w.side}，${w.step_count} 步，Φ(起点)=${pct(w.baseline_phi.win_rate)}）`,
    )
    lines.push("")
    lines.push(`步序：${w.included_steps.map((s, i) => `${s}:${w.step_identities[i]}`).join(" → ")}`)
    lines.push("")
    lines.push("| 行动对 | dividend | CI95 | CI 判定 | 严格判定 | 符号闸 | 强制命中 |")
    lines.push("|---|---|---|---|---|---|---|")
    for (const p of w.pairs) {
      const stepLabels = p.steps.map((s) => `${s}`).join("&")
      const gate = p.sign_gate
        ? `${p.sign_gate.agree}/${p.sign_gate.nonzero}(${p.sign_gate.p.toFixed(3)})${p.sign_gate.pass ? "✓" : "✗"}`
        : "-"
      lines.push(
        `| ${stepLabels} | ${pp(p.dividend)} | ${ciText(p.dividend_ci95)} | ${p.verdict} | ${p.verdict_strict ?? p.verdict}${p.forcing_complete ? "" : "（强制未全中）"} | ${gate} | ` +
          `${p.coalitions.filter((c) => c.steps.length > 0).reduce((a, c) => a + c.forcing.applied, 0)}/${p.coalitions.filter((c) => c.steps.length > 0).reduce((a, c) => a + c.forcing.total, 0)} |`,
      )
    }
    lines.push("")
    lines.push("| 步 | 行动 | ΔΦ（单步，非交互） | CI95 | 判定 |")
    lines.push("|---|---|---|---|---|")
    for (const s of w.singles) {
      lines.push(
        `| ${s.step_index} | ${s.identity} | ${pp(s.delta_phi)} | ${ciText(s.delta_phi_ci95)} | ${s.is_na ? "n/a" : "显著"} |`,
      )
    }
    lines.push("")
    lines.push("| 联盟 T | v(T) | K | 强制 applied/total |")
    lines.push("|---|---|---|---|")
    const rows: Array<{ label: string; value: WindowCoalitionValueV1 }> = [
      { label: "∅", value: { steps: [], phi: w.baseline_phi, forcing: { applied: 0, total: 0, misses: {} } } },
    ]
    for (const p of w.pairs) {
      for (const c of p.coalitions) {
        if (c.steps.length === 0) continue
        const label = coalitionKey(c.steps)
        if (rows.some((r) => r.label === label)) continue
        rows.push({ label, value: c })
      }
    }
    for (const r of rows) {
      lines.push(
        `| ${r.label} | ${pct(r.value.phi.win_rate)} | ${r.value.phi.rollouts} | ${r.value.forcing.applied}/${r.value.forcing.total} |`,
      )
    }
    if (w.notes.length > 0) {
      lines.push("")
      for (const n of w.notes) lines.push(`- note: ${n}`)
    }
    lines.push("")
    for (const p of w.pairs) {
      for (const c of p.coalitions) {
        const missKeys = Object.keys(c.forcing.misses)
        if (missKeys.length > 0 && c.steps.length > 0) {
          lines.push(
            `- 强制未命中 ${coalitionKey(c.steps)}：${missKeys.map((k) => `${k}×${c.forcing.misses[k]}`).join(", ")}`,
          )
        }
      }
    }
  }
  if (report.warnings.length > 0) {
    lines.push("## warnings")
    for (const w of report.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}
