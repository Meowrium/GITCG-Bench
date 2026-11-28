// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * branch-Q 纯函数部分：候选选取、regret 计算、verdict 判定（可单测）。
 *
 * 设计：action-attribution-spec.md §三 改进路径 1——
 * 同一决策点候选间 Φ 差 = 无 NN 的 blunder/brilliance 度量。
 *
 * W1.3（2026-09-26）：`regretCi95` 增**逐种子配对差分 bootstrap** 路径
 * （同种子差分消除公共方差，替代 root-sum-square 合成）。仅当两侧都有
 * `phi_per_seed`（长度相同）时启用；否则回落旧口径（向后兼容）。
 */

import { fnv1a32, mulberry32, quantileSorted } from "./potential.js"
import type {
  BranchQCandidateV1,
  BranchQReportV1,
  PotentialEstimateV1,
} from "./types.js"

/** regret CI 的计算口径标签（写进报告，供下游区分读数断点） */
export type RegretCiMethod = "paired-bootstrap" | "root-sum-square"

export const DEFAULT_PAIRED_BOOTSTRAP_ITERATIONS = 2000

export interface PairedDiffCiOptions {
  /** 重抽样次数（默认 2000）。 */
  iterations?: number
  /** 显著性水平（默认 0.05 ⇒ 95% CI）。 */
  alpha?: number
  /** 确定性 PRNG 种子键（默认按差分序列派生，跨点不相关）。 */
  seedKey?: string
}

/**
 * 逐种子差分 bootstrap 95% CI（**配对口径核心**）。
 *
 * 输入 `diffs[i] = bestScore_i − actualScore_i`（同一配对种子集下第 i 个种子的
 * 得分差，`score ∈ {0, 0.5, 1}`）。重抽样单位 = **种子**：
 * 配对已消掉两侧共享的公共随机分量，逐种子差分近似可交换 ⇒ 逐种子重抽样
 * 是标准 paired bootstrap（spec §6.2 的 seed-batch 口径在这里退化为逐种子，
 * 因为 batch 是为「未配对」的 Φ 估计捕捉相邻种子相关性用的，配对后不再需要）。
 *
 * 返回的是**差分均值的百分位区间**（不是「点估计 ± 半宽」），因此可以不对称；
 * 区间中心恒等于 `mean(diffs)`（= 报告里的 regret）。
 */
export function pairedDiffCi95(
  diffs: readonly number[],
  options: PairedDiffCiOptions = {},
): [number, number] {
  if (diffs.length === 0) return [0, 0]
  const iterations = options.iterations ?? DEFAULT_PAIRED_BOOTSTRAP_ITERATIONS
  const alpha = options.alpha ?? 0.05
  if (!Number.isInteger(iterations) || iterations < 1) {
    throw new Error(`pairedDiffCi95: iterations must be a positive integer, got ${String(iterations)}`)
  }
  const n = diffs.length
  if (n === 1) {
    return [diffs[0]!, diffs[0]!]
  }
  const seed =
    options.seedKey !== undefined
      ? fnv1a32(`paired-bootstrap:${options.seedKey}`)
      : fnv1a32(`paired-bootstrap:${diffs.map((d) => d.toFixed(3)).join(",")}`)
  const rand = mulberry32(seed)
  const means = new Array<number>(iterations)
  for (let it = 0; it < iterations; it++) {
    let sum = 0
    for (let k = 0; k < n; k++) {
      sum += diffs[Math.floor(rand() * n)]!
    }
    means[it] = sum / n
  }
  means.sort((a, b) => a - b)
  return [quantileSorted(means, alpha / 2), quantileSorted(means, 1 - alpha / 2)]
}

/** 从候选总数与实际行动下标决定要评估的候选下标集合 */
export function chooseEvaluatedIndices(args: {
  legalActionCount: number
  rankedOrder: number[]
  actualActionIndex: number | null
  maxCandidates: number
}): number[] {
  const { legalActionCount, rankedOrder, actualActionIndex, maxCandidates } = args
  if (legalActionCount <= maxCandidates) {
    return Array.from({ length: legalActionCount }, (_, i) => i)
  }
  const picked: number[] = []
  for (const idx of rankedOrder) {
    if (picked.length >= maxCandidates) break
    if (idx >= 0 && idx < legalActionCount && !picked.includes(idx)) {
      picked.push(idx)
    }
  }
  if (
    actualActionIndex != null &&
    actualActionIndex >= 0 &&
    actualActionIndex < legalActionCount &&
    !picked.includes(actualActionIndex)
  ) {
    if (picked.length >= maxCandidates) picked.pop()
    picked.push(actualActionIndex)
  }
  return picked.sort((a, b) => a - b)
}

export interface RegretCiOptions {
  /**
   * 配对路径输入：两侧的逐种子得分（同一 `paired_seed_set`、同下标同种子）。
   * 长度必须相同且 > 0；缺失或不等长 ⇒ 回落 root-sum-square。
   */
  paired?: { bestScores: readonly number[]; actualScores: readonly number[] }
  /** 配对 bootstrap 选项（仅配对路径使用）。 */
  bootstrap?: PairedDiffCiOptions
}

/** 配对差分 CI 是否可用（长度相同、非空） */
export function canUsePairedCi(
  paired: RegretCiOptions["paired"],
): paired is { bestScores: readonly number[]; actualScores: readonly number[] } {
  if (!paired) return false
  const n = paired.bestScores.length
  return n > 0 && paired.actualScores.length === n
}

/**
 * regret 的 95% CI。
 *
 * - 默认（无 `paired`）：**root-sum-square 保守上界**（旧口径，向后兼容）；
 * - 给定 `paired`（两侧逐种子得分，等长）：逐种子差分 bootstrap
 *   （W1.3，配对消除公共方差 ⇒ 更紧：fixture 宽度比 0.19–0.57，覆盖率 0.895–0.963；
 *   见 `output/attribution-testdata/W1-REPORT.md` §3）。
 */
export function regretCi95(
  best: PotentialEstimateV1,
  actual: PotentialEstimateV1,
  options: RegretCiOptions = {},
): [number, number] {
  const regret = best.win_rate - actual.win_rate
  if (canUsePairedCi(options.paired)) {
    const { bestScores, actualScores } = options.paired
    const diffs = bestScores.map((s, i) => s - actualScores[i]!)
    return pairedDiffCi95(diffs, options.bootstrap)
  }
  const halfBest = (best.ci95[1] - best.ci95[0]) / 2
  const halfActual = (actual.ci95[1] - actual.ci95[0]) / 2
  const half = Math.sqrt(halfBest * halfBest + halfActual * halfActual)
  return [regret - half, regret + half]
}

/** 报告里记录的 CI 口径（配对可用 ⇒ paired-bootstrap） */
export function regretCiMethodOf(
  best: BranchQCandidateV1 | null,
  actual: BranchQCandidateV1 | null,
): RegretCiMethod {
  if (best === null || actual === null) return "root-sum-square"
  return canUsePairedCi({
    bestScores: best.phi_per_seed ?? [],
    actualScores: actual.phi_per_seed ?? [],
  })
    ? "paired-bootstrap"
    : "root-sum-square"
}

/**
 * 是否需要用更大的 K 继续加深（W1.1 逐点自适应 K 的判据）：
 * CI 半宽 > τ ⇒ 加深；`ci === null`（不可得）⇒ 不加深。
 */
export function shouldDeepen(ci: [number, number] | null, tau: number): boolean {
  if (ci === null) return false
  return (ci[1] - ci[0]) / 2 > tau
}

/** verdict 判定：best = 实际即最优；ok = regret CI 跨 0；blunder = CI 下界 > 0 */
export function verdictOf(
  regret: number | null,
  ci: [number, number] | null,
): BranchQReportV1["verdict"] {
  if (regret === null || ci === null) return "unknown"
  if (regret <= 0) return "best"
  return ci[0] > 0 ? "blunder" : "ok"
}

/** 组装 branch-Q 报告 */
export function buildBranchQReport(args: {
  gameId: string
  entryIndex: number
  round: number
  actor: 0 | 1
  refPolicy: string
  pairedSeedSet: string
  rolloutsPerCandidate: number
  legalActionCount: number
  actualActionIndex: number | null
  candidates: BranchQCandidateV1[]
  warnings: string[]
}): BranchQReportV1 {
  const warnings = [...args.warnings]
  let regret: number | null = null
  let ci: [number, number] | null = null
  let ciMethod: RegretCiMethod = "root-sum-square"
  const actual =
    args.actualActionIndex != null
      ? (args.candidates.find((c) => c.action_index === args.actualActionIndex) ?? null)
      : null
  if (args.actualActionIndex != null && actual === null) {
    warnings.push(
      `实际行动 #${args.actualActionIndex} 不在已评估候选内（--max-candidates 截断）：regret 不可得`,
    )
  }
  if (actual !== null && args.candidates.length > 0) {
    const best = args.candidates.reduce((a, b) =>
      b.phi.win_rate > a.phi.win_rate ? b : a,
    )
    regret = best.phi.win_rate - actual.phi.win_rate
    ciMethod = regretCiMethodOf(best, actual)
    ci = regretCi95(best.phi, actual.phi, {
      paired:
        actual.phi_per_seed && best.phi_per_seed
          ? { bestScores: best.phi_per_seed, actualScores: actual.phi_per_seed }
          : undefined,
      bootstrap: { seedKey: `${args.gameId}:${args.entryIndex}:${args.pairedSeedSet}` },
    })
    if (args.legalActionCount > args.candidates.length) {
      warnings.push(
        `候选截断（${args.candidates.length}/${args.legalActionCount}）：regret 是相对已评估子集的下界`,
      )
    }
  }
  return {
    schema_version: "branch_q.v1",
    game_id: args.gameId,
    entry_index: args.entryIndex,
    round: args.round,
    actor: args.actor,
    ref_policy: args.refPolicy,
    paired_seed_set: args.pairedSeedSet,
    rollouts_per_candidate: args.rolloutsPerCandidate,
    legal_action_count: args.legalActionCount,
    evaluated_count: args.candidates.length,
    candidates: args.candidates,
    actual_action_index: args.actualActionIndex,
    regret,
    regret_ci95: ci,
    regret_ci95_method: ciMethod,
    verdict: verdictOf(regret, ci),
    warnings,
  }
}

/** 人读摘要 */
export function formatBranchQReport(report: BranchQReportV1): string {
  const lines: string[] = []
  lines.push(
    `# branch-Q ${report.game_id} entry#${report.entry_index}（round ${report.round}，actor side ${report.actor}）`,
  )
  const regret =
    report.regret != null ? `${(report.regret * 100).toFixed(1)}pp` : "n/a"
  const ci =
    report.regret_ci95 != null
      ? `[${(report.regret_ci95[0] * 100).toFixed(1)}, ${(report.regret_ci95[1] * 100).toFixed(1)}]pp`
      : "-"
  lines.push(
    `verdict=${report.verdict} ｜ regret=${regret} CI=${ci}（${report.regret_ci95_method ?? "root-sum-square"}）` +
      ` ｜ seed-set=${report.paired_seed_set} ｜ 评估 ${report.evaluated_count}/${report.legal_action_count} 候选`,
  )
  lines.push("")
  lines.push("| idx | 行动 | Q(Φ) | CI95 | 标记 |")
  lines.push("|---|---|---|---|---|")
  const sorted = [...report.candidates].sort((a, b) => b.phi.win_rate - a.phi.win_rate)
  for (const c of sorted) {
    const defId = c.skill_definition_id ?? c.card_definition_id ?? c.character_definition_id
    const marks = [
      c.is_actual ? "实际" : "",
      c.is_policy_choice ? "策略首选" : "",
      c.phi.win_rate === sorted[0]?.phi.win_rate ? "最优" : "",
    ]
      .filter(Boolean)
      .join("/")
    lines.push(
      `| ${c.action_index} | ${c.action_type}${defId != null ? `#${defId}` : ""} | ` +
        `${(c.phi.win_rate * 100).toFixed(1)}% | [${(c.phi.ci95[0] * 100).toFixed(1)}, ${(c.phi.ci95[1] * 100).toFixed(1)}] | ${marks} |`,
    )
  }
  if (report.warnings.length > 0) {
    lines.push("")
    lines.push("## warnings")
    for (const w of report.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}
