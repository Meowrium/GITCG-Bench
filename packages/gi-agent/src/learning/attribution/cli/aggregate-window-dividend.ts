// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * aggregate-window-dividend — 把多局 `window-dividend.json` 汇总成 L1 层总读数。
 *
 * 用法（仓库根目录；纯离线，不跑引擎）：
 *   pnpm exec gnx packages/gi-agent/src/learning/attribution/cli/aggregate-window-dividend.ts \
 *     --root output/attribution-testdata [--out output/attribution-testdata/_w3-window-dividend]
 *
 * 产出：<out>/aggregate.json + <out>/aggregate.md
 *
 * 汇总口径：
 * - n/a 比例、显著（synergy/interference）计数；
 * - dividend 的**经验分布**（均值/标准差）与 bootstrap CI 半宽对照（噪声自洽性检查）；
 * - **分辨率需求**：由逐种子差分的 σ_d 反推「检出 x pp 交互所需 K」（80% 功效，双侧 0.05）；
 * - 强制落点命中率与未命中原因直方图（反事实保真度）。
 */

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { parseArgs } from "node:util"

import { signTestP } from "../window-dividend.js"
import type { WindowDividendReportV1 } from "../types.js"

interface PairRow {
  game_id: string
  window_id: string
  round: number
  side: 0 | 1
  steps: number[]
  distance: number
  identities: string[]
  dividend: number
  ci95: [number, number]
  is_na: boolean
  verdict: string
  /** 严格判定（CI 排除 0 **且**符号一致性过闸）；报告口径 = 该键 */
  verdict_strict: "synergy" | "interference" | "n/a"
  /** CI-only 判定（本次 sweep 的 per-game JSON 落盘口径） */
  verdict_ci_only: string
  sign_agree: number
  sign_nonzero: number
  sign_p: number
  sign_pass: boolean
  /**
   * 零扰动标志：逐种子差分全为 0（σ_d = 0 且 dividend = 0）。
   * 成因 = 原轨迹由 π_ref 自生成 ⇒ 在被强制的那个位置上，π_ref 本来就会选同一个行动，
   * 强制 = 无操作（v(T) 与 v(∅) 逐种子相同）。这类对**不是**「无交互」，是「无扰动」。
   */
  null_perturbation: boolean
  forcing_complete: boolean
  sigma_d: number | null
  k: number
}

function parseCli() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: "output/attribution-testdata" },
      out: { type: "string", default: "" },
    },
    strict: true,
  })
  return {
    root: resolve(values.root!),
    out: values.out!,
  }
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length
}

function stdev(values: readonly number[]): number {
  if (values.length < 2) return 0
  const m = mean(values)
  return Math.sqrt(values.reduce((a, b) => a + (b - m) * (b - m), 0) / (values.length - 1))
}

function quantile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const pos = p * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]!
  return sorted[lo]! * (1 - (pos - lo)) + sorted[hi]! * (pos - lo)
}

/** 由逐种子差分序列估 σ_d（样本标准差）。 */
function sigmaOfPerSeed(perSeed: readonly number[] | undefined): number | null {
  if (!perSeed || perSeed.length < 2) return null
  return stdev(perSeed)
}

/** 检出 x（pp）交互所需 K（80% 功效、双侧 α=0.05；MDE = (z_{0.975}+z_{0.8})σ/√K）。 */
function requiredK(sigma: number, effect: number): number | null {
  if (!(sigma > 0) || !(effect > 0)) return null
  const z = 1.959963985 + 0.8416212336
  return Math.ceil(((z * sigma) / effect) ** 2)
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

function pp(x: number): string {
  return `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}pp`
}

async function main() {
  const cli = parseCli()
  const entries = await readdir(cli.root, { withFileTypes: true })
  const gameDirs = entries
    .filter((e) => e.isDirectory() && /^game-\d+$/.test(e.name))
    .map((e) => e.name)
    .sort()

  const reports: WindowDividendReportV1[] = []
  const missing: string[] = []
  for (const dir of gameDirs) {
    const path = join(cli.root, dir, "window-dividend", "window-dividend.json")
    try {
      const report = JSON.parse(await readFile(path, "utf-8")) as WindowDividendReportV1
      if (report.schema_version !== "window_dividend.v1") {
        missing.push(`${dir}: schema_version=${report.schema_version}`)
        continue
      }
      reports.push(report)
    } catch {
      missing.push(dir)
    }
  }

  const rows: PairRow[] = []
  const missHistogram: Record<string, number> = {}
  const deltaPhiRows: Array<{ game_id: string; window_id: string; step: number; identity: string; delta: number; is_na: boolean }> = []
  let forcingApplied = 0
  let forcingTotal = 0
  let windows = 0
  let singleCount = 0
  let singleNa = 0
  let coalitionValuesActual = 0
  let rolloutsActual = 0
  for (const report of reports) {
    for (const w of report.windows) {
      windows++
      // 实际评估联盟数 = ∅ ∪ 单点 ∪ 已选对（早期 per-game 产物的 totals.coalition_values
      // 按「每对 3 条」重复计过共享低阶联盟，这里有窗口结构 ⇒ 以重算为准）
      coalitionValuesActual += 1 + w.singles.length + w.pairs.length
      rolloutsActual += (1 + w.singles.length + w.pairs.length) * report.rollouts_per_value
      for (const s of w.singles) {
        singleCount++
        if (s.is_na) singleNa++
        deltaPhiRows.push({
          game_id: report.game_id,
          window_id: w.window_id,
          step: s.step_index,
          identity: s.identity,
          delta: s.delta_phi,
          is_na: s.is_na,
        })
      }
      for (const p of w.pairs) {
        const coalitions = p.coalitions
        const perSeedOf = (steps: number[]) =>
          coalitions.find((c) => c.steps.length === steps.length && c.steps.every((v, i) => v === steps[i]))
            ?.phi_per_seed
        const emptySeed = perSeedOf([])
        const iSeed = perSeedOf([p.steps[0]!])
        const jSeed = perSeedOf([p.steps[1]!])
        const pairSeed = perSeedOf([p.steps[0]!, p.steps[1]!])
        let perSeedDividend: number[] | null = null
        if (emptySeed && iSeed && jSeed && pairSeed && emptySeed.length === iSeed.length) {
          perSeedDividend = emptySeed.map(
            (_, idx) => pairSeed[idx]! - iSeed[idx]! - jSeed[idx]! + emptySeed[idx]!,
          )
        }
        const sigma = sigmaOfPerSeed(perSeedDividend ?? undefined)
        const nullPerturbation =
          perSeedDividend !== null && perSeedDividend.every((v) => v === 0)
        // 严格判定：CI 排除 0 且符号一致性过闸（与 window-dividend.ts 同判据；
        // 早期产物的 JSON 只有 CI 口径，这里用逐种子序列重算，故两者同源可比）
        let signAgree = 0
        let signNonzero = 0
        let signP = 1
        if (perSeedDividend) {
          const nz = perSeedDividend.filter((v) => v !== 0)
          signNonzero = nz.length
          signAgree = nz.filter((v) => (p.dividend >= 0 ? v > 0 : v < 0)).length
          signP = signTestP(signAgree, signNonzero)
        }
        const signPass = signP < 0.05 && signNonzero >= 6
        const strictVerdict: "synergy" | "interference" | "n/a" =
          p.is_na || !signPass ? "n/a" : p.dividend > 0 ? "synergy" : "interference"
        for (const c of coalitions) {
          forcingApplied += c.forcing.applied
          forcingTotal += c.forcing.total
          for (const [reason, count] of Object.entries(c.forcing.misses)) {
            missHistogram[reason] = (missHistogram[reason] ?? 0) + count
          }
        }
        const includedSteps = w.included_steps
        const identities = p.steps.map((s) => w.step_identities[includedSteps.indexOf(s)] ?? "?")
        rows.push({
          game_id: report.game_id,
          window_id: w.window_id,
          round: w.round,
          side: w.side,
          steps: p.steps,
          distance: p.steps[1]! - p.steps[0]!,
          identities,
          dividend: p.dividend,
          ci95: p.dividend_ci95,
          is_na: p.is_na,
          verdict: strictVerdict,
          verdict_strict: strictVerdict,
          verdict_ci_only: p.verdict,
          sign_agree: signAgree,
          sign_nonzero: signNonzero,
          sign_p: signP,
          sign_pass: signPass,
          null_perturbation: nullPerturbation,
          forcing_complete: p.forcing_complete,
          sigma_d: sigma,
          k: report.rollouts_per_value,
        })
      }
    }
  }

  const dividends = rows.map((r) => r.dividend)
  const halfWidths = rows.map((r) => (r.ci95[1] - r.ci95[0]) / 2)
  /** 全体对的 σ_d（**含**零扰动对的 0 —— 中位数因此反映零扰动比例） */
  const sigmasAll = rows.map((r) => r.sigma_d ?? 0)
  /** 只取有效扰动对（σ_d > 0） */
  const sigmas = sigmasAll.filter((v) => v > 0)
  const kValues = [...new Set(rows.map((r) => r.k))]
  const k = kValues[0] ?? 16
  const naRows = rows.filter((r) => r.is_na)
  const byDistance = new Map<number, { n: number; na: number; mean: number }>()
  for (const r of rows) {
    const bucket = r.distance >= 3 ? 3 : r.distance
    const cur = byDistance.get(bucket) ?? { n: 0, na: 0, mean: 0 }
    cur.n++
    if (r.is_na) cur.na++
    cur.mean += r.dividend
    byDistance.set(bucket, cur)
  }
  const liveRows = rows.filter((r) => !r.null_perturbation)
  const nullRows = rows.filter((r) => r.null_perturbation)
  const liveSigmas = liveRows.map((r) => r.sigma_d).filter((v): v is number => v != null && v > 0)
  const liveHalf = liveRows.map((r) => (r.ci95[1] - r.ci95[0]) / 2).sort((a, b) => a - b)
  const liveSigmaMedian = quantile([...liveSigmas].sort((a, b) => a - b), 0.5)
  const allDelta = deltaPhiRows.map((r) => r.delta)
  const deltaValues = deltaPhiRows.filter((r) => !r.is_na).map((r) => r.delta)
  const sortedHalf = [...halfWidths].sort((a, b) => a - b)
  const sortedSigma = [...sigmas].sort((a, b) => a - b)
  const sortedSigmaAll = [...sigmasAll].sort((a, b) => a - b)

  const top = [...rows].sort((a, b) => Math.abs(b.dividend) - Math.abs(a.dividend)).slice(0, 15)

  const aggregate = {
    schema_version: "window_dividend_aggregate.v1",
    generated_at: new Date().toISOString(),
    games: reports.map((r) => r.game_id),
    missing,
    k_values: kValues,
    seed_sets: [...new Set(reports.map((r) => r.paired_seed_set))],
    windows,
    coalition_values_actual: coalitionValuesActual,
    rollouts_actual: rolloutsActual,
    pairs: rows.length,
    pairs_na: naRows.length,
    pairs_synergy: rows.filter((r) => r.verdict_strict === "synergy").length,
    pairs_interference: rows.filter((r) => r.verdict_strict === "interference").length,
    /** 仅按 CI 判（旧口径）会认下的显著数（用于对照符号闸的收紧量） */
    pairs_synergy_ci_only: rows.filter((r) => r.verdict_ci_only === "synergy").length,
    pairs_interference_ci_only: rows.filter((r) => r.verdict_ci_only === "interference").length,
    pairs_na_ci_only: rows.filter((r) => r.is_na).length,
    singles: singleCount,
    singles_na: singleNa,
    dividend_mean: mean(dividends),
    dividend_sd: stdev(dividends),
    ci_half_width_median: quantile(sortedHalf, 0.5),
    ci_half_width_p25: quantile(sortedHalf, 0.25),
    ci_half_width_p75: quantile(sortedHalf, 0.75),
    sigma_d_median: quantile(sortedSigmaAll, 0.5),
    sigma_d_median_live: quantile(sortedSigma, 0.5),
    required_k_5pp: requiredK(quantile(sortedSigma, 0.5), 0.05),
    required_k_10pp: requiredK(quantile(sortedSigma, 0.5), 0.1),
    required_k_20pp: requiredK(quantile(sortedSigma, 0.5), 0.2),
    pairs_null_perturbation: nullRows.length,
    pairs_live: liveRows.length,
    live_sigma_d_median: liveSigmaMedian,
    live_ci_half_width_median: quantile(liveHalf, 0.5),
    live_dividend_mean: mean(liveRows.map((r) => r.dividend)),
    live_dividend_sd: stdev(liveRows.map((r) => r.dividend)),
    live_required_k_10pp: requiredK(liveSigmaMedian, 0.1),
    live_required_k_5pp: requiredK(liveSigmaMedian, 0.05),
    single_delta_phi_mean_all: mean(allDelta),
    single_delta_phi_sd_all: stdev(allDelta),
    forcing_applied: forcingApplied,
    forcing_total: forcingTotal,
    forcing_miss_histogram: missHistogram,
    by_distance: [...byDistance.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([distance, v]) => ({ distance, n: v.n, na: v.na, mean: v.mean / v.n })),
    single_delta_phi_mean: mean(deltaValues),
    single_delta_phi_sd: stdev(deltaValues),
    top_pairs: top,
    rows: rows.map((r) => ({ ...r, sigma_d: r.sigma_d })),
  }

  const lines: string[] = []
  lines.push("# L1 窗口层聚合读数（二阶交互红利）")
  lines.push("")
  lines.push(
    `局数 ${reports.length} ｜ 窗口 ${windows} ｜ 行动对 ${rows.length} ｜ 联盟值 ${coalitionValuesActual} ｜ rollout ${rolloutsActual} ｜ K=${k} ｜ 种子集 ${aggregate.seed_sets.join(",")}`,
  )
  lines.push("")
  lines.push("## 总量")
  lines.push("")
  lines.push("| 项 | 值 |")
  lines.push("|---|---|")
  lines.push(
    `| 显著协同 / 干扰（严格口径：CI + 符号闸） | ${aggregate.pairs_synergy} / ${aggregate.pairs_interference} |`,
  )
  lines.push(
    `| 显著协同 / 干扰（仅 CI 口径，对照） | ${aggregate.pairs_synergy_ci_only} / ${aggregate.pairs_interference_ci_only} |`,
  )
  lines.push(
    `| n/a（严格） | ${aggregate.pairs_na}/${rows.length} = ${pct(rows.length ? aggregate.pairs_na / rows.length : 0)} |`,
  )
  lines.push(`| n/a（仅 CI 跨 0） | ${aggregate.pairs_na_ci_only}/${rows.length} |`)
  lines.push(`| dividend 均值 ± 标准差 | ${pp(aggregate.dividend_mean)} ± ${(aggregate.dividend_sd * 100).toFixed(1)}pp |`)
  lines.push(
    `| CI 半宽（中位 / IQR，含零扰动对） | ${(aggregate.ci_half_width_median * 100).toFixed(1)}pp [${(aggregate.ci_half_width_p25 * 100).toFixed(1)}, ${(aggregate.ci_half_width_p75 * 100).toFixed(1)}]pp |`,
  )
  lines.push(
    `| σ_d（逐种子差分，中位，**含**零扰动对） | ${(aggregate.sigma_d_median * 100).toFixed(1)}pp（零扰动对占比见下节；有效扰动中的中位 = ${(aggregate.sigma_d_median_live * 100).toFixed(1)}pp） |`,
  )
  lines.push(
    `| 强制落点命中率 | ${pct(forcingTotal ? forcingApplied / forcingTotal : 1)}（${forcingApplied}/${forcingTotal}） |`,
  )
  lines.push(
    `| 单步 ΔΦ 读数（非交互） | 显著 ${deltaValues.length}/${singleCount}，全体均值 ${pp(aggregate.single_delta_phi_mean_all)}，σ=${(aggregate.single_delta_phi_sd_all * 100).toFixed(1)}pp |`,
  )
  lines.push("")
  lines.push("## 零扰动 vs 有效扰动（关键口径）")
  lines.push("")
  lines.push(
    "> 测试数据的轨迹由 π_ref 自己生成 ⇒ 在「按位置强制原轨迹行动」时，π_ref 在那个位置本来就会选同一行动，",
  )
  lines.push(
    "> 强制 = 无操作（v(T) 与 v(∅) 逐种子完全相同）⇒ dividend 恒为 0 且方差为 0。**这不是「无交互」**。",
  )
  lines.push("")
  lines.push("| 项 | 值 |")
  lines.push("|---|---|")
  lines.push(`| 零扰动对 | ${aggregate.pairs_null_perturbation}/${rows.length} = ${pct(rows.length ? aggregate.pairs_null_perturbation / rows.length : 0)} |`)
  lines.push(`| 有效扰动对 | ${aggregate.pairs_live} |`)
  lines.push(`| 有效扰动 σ_d（中位） | ${(aggregate.live_sigma_d_median * 100).toFixed(1)}pp |`)
  lines.push(`| 有效扰动 CI 半宽（中位） | ${(aggregate.live_ci_half_width_median * 100).toFixed(1)}pp |`)
  lines.push(`| 有效扰动 dividend 均值 ± σ | ${pp(aggregate.live_dividend_mean)} ± ${(aggregate.live_dividend_sd * 100).toFixed(1)}pp |`)
  lines.push(
    `| 有效扰动下所需 K（10pp / 5pp） | ${aggregate.live_required_k_10pp ?? "n/a"} / ${aggregate.live_required_k_5pp ?? "n/a"} |`,
  )
  lines.push("")
  lines.push("## 分辨率需求（80% 功效，双侧 0.05）")
  lines.push("")
  lines.push("| 目标效应 | 所需 K（每联盟值） |")
  lines.push("|---|---|")
  lines.push(`| 5pp | ${aggregate.required_k_5pp ?? "n/a"} |`)
  lines.push(`| 10pp | ${aggregate.required_k_10pp ?? "n/a"} |`)
  lines.push(`| 20pp | ${aggregate.required_k_20pp ?? "n/a"} |`)
  lines.push("")
  lines.push("## 按步距分层")
  lines.push("")
  lines.push("| 步距 | 对数 | n/a | dividend 均值 |")
  lines.push("|---|---|---|---|")
  for (const b of aggregate.by_distance) {
    lines.push(`| ${b.distance === 3 ? "≥3" : b.distance} | ${b.n} | ${b.na} | ${pp(b.mean)} |`)
  }
  lines.push("")
  lines.push("## 逐局读数")
  lines.push("")
  lines.push("| 局 | 窗口 | 行动对 | n/a（严格） | 显著（严格） | 强制命中率 | pair 上限 | 干预 |")
  lines.push("|---|---|---|---|---|---|---|---|")
  for (const report of reports) {
    const gameRows = rows.filter((r) => r.game_id === report.game_id)
    const gameNa = gameRows.filter((r) => r.verdict_strict === "n/a").length
    const gameSig = gameRows.filter((r) => r.verdict_strict !== "n/a").length
    const app = report.totals.forcing_applied
    const tot = report.totals.forcing_total
    const noteText = report.windows.flatMap((w) => w.notes).join(" ")
    const pairBudget = /max-pairs=(\d+)/.exec(noteText)?.[1] ?? "?"
    lines.push(
      `| ${report.game_id} | ${report.totals.windows} | ${gameRows.length} | ${gameNa} | ${gameSig} | ` +
        `${tot > 0 ? pct(app / tot) : "-"} | ${pairBudget} | ${report.intervention ?? "actual"} |`,
    )
  }
  lines.push("")
  lines.push("## |dividend| 最大的行动对（前 15）")
  lines.push("")
  lines.push("| 局 | 窗口 | round/side | 步 | 行动 | dividend | CI95 | CI 判定 | 符号闸 | 严格判定 | σ_d | 强制 |")
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|")
  for (const r of top) {
    lines.push(
      `| ${r.game_id} | ${r.window_id.split(":").slice(1).join(":")} | r${r.round}/s${r.side} | ${r.steps.join("&")} | ` +
        `${r.identities.join(" × ")} | ${pp(r.dividend)} | [${(r.ci95[0] * 100).toFixed(1)}, ${(r.ci95[1] * 100).toFixed(1)}] | ` +
        `${r.verdict_ci_only} | ${r.sign_agree}/${r.sign_nonzero}(${r.sign_p.toFixed(3)}) | ${r.verdict_strict} | ` +
        `${r.sigma_d != null ? (r.sigma_d * 100).toFixed(1) : "-"} | ${r.forcing_complete ? "全中" : "有缺"} |`,
    )
  }
  lines.push("")
  lines.push("## 强制未命中原因")
  lines.push("")
  lines.push("| 原因 | 次数 |")
  lines.push("|---|---|")
  for (const [reason, count] of Object.entries(missHistogram).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${reason} | ${count} |`)
  }
  if (missing.length > 0) {
    lines.push("")
    lines.push(`缺产物的局：${missing.join(", ")}`)
  }

  const outDir = cli.out ? resolve(cli.out) : join(cli.root, "_w3-window-dividend")
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, "aggregate.json"), `${JSON.stringify(aggregate, null, 2)}\n`, "utf-8")
  await writeFile(join(outDir, "aggregate.md"), `${lines.join("\n")}\n`, "utf-8")
  console.log(
    JSON.stringify(
      {
        games: reports.length,
        windows,
        pairs: rows.length,
        pairs_na: aggregate.pairs_na,
        synergy: aggregate.pairs_synergy,
        interference: aggregate.pairs_interference,
        synergy_ci_only: aggregate.pairs_synergy_ci_only,
        interference_ci_only: aggregate.pairs_interference_ci_only,
        forcing_hit_rate: forcingTotal ? forcingApplied / forcingTotal : 1,
        required_k_10pp: aggregate.required_k_10pp,
        out: outDir,
      },
      null,
      2,
    ),
  )
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
