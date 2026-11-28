// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * ΔΦ 组装与 telescoping 闭合校验（纯函数，可单测）。
 *
 * 输入：沿真实轨迹的逐条目 Φ 估计序列（potential.ts 产出）
 * 输出：DeltaPhiRecordV1[] + telescoping 校验数字
 *
 * 设计：action-attribution-spec.md §2.2 / §6.2
 *
 * 归属口径（W2.1 / W2.2）：
 * - `self` / `opponent` 只留给**单人行动步**（区间两端 round 相同、from 点在 action 相位）；
 * - `environment` 收三类「无单一行动方」的区间：
 *   ① 跨 round 边界（骰子/抽牌/回合结算被折进相邻行动的旧口径纠正，判据 from.round ≠ to.round）；
 *   ② 开局相位断点（initHands/initActives/roll，W2.2 的开局段）；
 *   ③ 非决策点（currentTurn === null）。
 */

import type {
  DeltaPhiRecordV1,
  GameAttributionReportV1,
  PotentialEstimateV1,
} from "./types.js"

/** 轨迹上一个可估值点：状态日志条目 + 其 Φ 估计 */
export interface TrajectoryPhiPoint {
  entryIndex: number
  round: number
  /** 该条目决策的行动方（state.currentTurn）；null = 非决策点 */
  currentTurn: 0 | 1 | null
  /** 该条目的相位（state.phase；W2.2 开局段识别用，旧调用方可省） */
  phase?: string | null
  /** 可机械推断的行动描述（from-entry 到 to-entry 区间发生的行动） */
  actionType: string | null
  actionDefinitionId: number | null
  phi: PotentialEstimateV1
}

/** 开局相位：这些相位的 canResume 断点属于开局段（换牌/出战选择/掷骰），无单一行动方 */
export const OPENING_PHASES = ["initHands", "initActives", "roll"] as const

/** 该相位是否属于开局段（W2.2）。 */
export function isOpeningPhase(phase: string | null | undefined): boolean {
  return phase != null && (OPENING_PHASES as readonly string[]).includes(phase)
}

/** round 边界判据（W2.1）：骰子/抽牌/回合结算会把 round 推进 ⇒ 该区间不可归给单一行动方。 */
export function crossesRoundBoundary(fromRound: number, toRound: number): boolean {
  return fromRound !== toRound
}

/** 区间所属轨迹段：from 点在开局相位 ⇒ opening，否则 battle。 */
export function segmentOf(fromPhase: string | null | undefined): "opening" | "battle" {
  return isOpeningPhase(fromPhase) ? "opening" : "battle"
}

/** `classifySubject` 的入参（W2.1 起显式带 round 信息，避免把 round 边界折进相邻行动）。 */
export interface ClassifySubjectInput {
  /** 区间起点决策的行动方（state.currentTurn）；null = 非决策点 */
  fromTurn: 0 | 1 | null
  /** 估值视角 side */
  perspective: 0 | 1
  /** 区间起点 round */
  fromRound: number
  /** 区间终点 round；与 fromRound 不同 ⇒ 区间含骰子/抽牌/回合结算 */
  toRound: number
  /** 区间起点相位（可选；开局相位 ⇒ environment） */
  fromPhase?: string | null
}

/**
 * 分类该区间势差的归属。
 *
 * 判据优先级：跨 round 边界 > 非决策点 > 开局相位 > 按行动方分 self/opponent。
 * `environment` 语义 = 该区间的 ΔΦ 不属于任何单一行动方的直接后果。
 */
export function classifySubject(input: ClassifySubjectInput): DeltaPhiRecordV1["subject"] {
  if (crossesRoundBoundary(input.fromRound, input.toRound)) return "environment"
  if (input.fromTurn === null) return "environment"
  if (isOpeningPhase(input.fromPhase)) return "environment"
  return input.fromTurn === input.perspective ? "self" : "opponent"
}

/** 两个 Φ 估计之差的保守 CI（root-sum-square；配对种子实际更小，这是上界） */
export function diffCi95(
  a: PotentialEstimateV1,
  b: PotentialEstimateV1,
): [number, number] {
  const halfA = (a.ci95[1] - a.ci95[0]) / 2
  const halfB = (b.ci95[1] - b.ci95[0]) / 2
  const half = Math.sqrt(halfA * halfA + halfB * halfB)
  const diff = b.win_rate - a.win_rate
  return [diff - half, diff + half]
}

/** n/a 判据：|ΔΦ| < CI 半宽（CI 跨 0 即不可归因） */
export function isNaRecord(ci: [number, number]): boolean {
  return ci[0] <= 0 && ci[1] >= 0
}

/** 把逐点 Φ 序列组装成逐行动 ΔΦ 记录 */
export function buildDeltaPhiRecords(args: {
  gameId: string
  perspective: 0 | 1
  points: TrajectoryPhiPoint[]
}): DeltaPhiRecordV1[] {
  const records: DeltaPhiRecordV1[] = []
  for (let i = 0; i + 1 < args.points.length; i++) {
    const from = args.points[i]!
    const to = args.points[i + 1]!
    const ci = diffCi95(from.phi, to.phi)
    const na = isNaRecord(ci)
    records.push({
      schema_version: "delta_phi.v1",
      game_id: args.gameId,
      subject: classifySubject({
        fromTurn: from.currentTurn,
        perspective: args.perspective,
        fromRound: from.round,
        toRound: to.round,
        fromPhase: from.phase,
      }),
      from_entry_index: from.entryIndex,
      to_entry_index: to.entryIndex,
      round: from.round,
      to_round: to.round,
      segment: segmentOf(from.phase),
      action_type: to.actionType,
      action_definition_id: to.actionDefinitionId,
      delta_phi: to.phi.win_rate - from.phi.win_rate,
      delta_phi_ci95: ci,
      is_na: na,
    })
  }
  return records
}

/** telescoping 闭合校验：全量 Σ ΔΦ 恒等于 Φ(last) − Φ(first)（管线完整性）；
 *  n/a 排除和仅作归因覆盖度读数（有偏：系统性丢弃小幅修正步） */
export function checkTelescoping(args: {
  records: DeltaPhiRecordV1[]
  phiInitial: PotentialEstimateV1
  finalOutcome: 1 | 0 | 0.5
}): {
  deltaPhiSum: number
  deltaPhiSumAll: number
  telescopingTarget: number
  telescopingGap: number
} {
  const deltaPhiSum = args.records
    .filter((r) => !r.is_na)
    .reduce((acc, r) => acc + (r.delta_phi ?? 0), 0)
  const deltaPhiSumAll = args.records.reduce((acc, r) => acc + (r.delta_phi ?? 0), 0)
  const telescopingTarget = args.finalOutcome - args.phiInitial.win_rate
  return {
    deltaPhiSum,
    deltaPhiSumAll,
    telescopingTarget,
    telescopingGap: Math.abs(deltaPhiSum - telescopingTarget),
  }
}

/** 组装单局报告 */
export function buildGameReport(args: {
  gameId: string
  perspective: 0 | 1
  refPolicy: string
  pairedSeedSet: string
  rolloutsPerState: number
  phiInitial: PotentialEstimateV1
  finalOutcome: 1 | 0 | 0.5
  points: TrajectoryPhiPoint[]
  eventAttribution: GameAttributionReportV1["event_attribution"]
  warnings: string[]
}): GameAttributionReportV1 {
  const records = buildDeltaPhiRecords({
    gameId: args.gameId,
    perspective: args.perspective,
    points: args.points,
  })
  const { deltaPhiSum, deltaPhiSumAll, telescopingTarget, telescopingGap } = checkTelescoping({
    records,
    phiInitial: args.phiInitial,
    finalOutcome: args.finalOutcome,
  })
  return {
    schema_version: "game_attr.v1",
    game_id: args.gameId,
    perspective: args.perspective,
    ref_policy: args.refPolicy,
    paired_seed_set: args.pairedSeedSet,
    rollouts_per_state: args.rolloutsPerState,
    phi_initial: args.phiInitial,
    final_outcome: args.finalOutcome,
    records,
    delta_phi_sum: deltaPhiSum,
    delta_phi_sum_all: deltaPhiSumAll,
    telescoping_target: telescopingTarget,
    telescoping_gap: telescopingGap,
    event_attribution: args.eventAttribution,
    warnings: args.warnings,
  }
}

/** 报告的人读摘要（console / report.md 用） */
export function formatGameReport(report: GameAttributionReportV1): string {
  const lines: string[] = []
  lines.push(`# 归因报告 ${report.game_id}（视角 side ${report.perspective}）`)
  lines.push(
    `Φ(s₀)=${report.phi_initial.win_rate.toFixed(3)} → 终局 ${report.final_outcome} ｜ ` +
      `ΣΔΦ(全量)=${(report.delta_phi_sum_all ?? 0).toFixed(3)} ｜ ΣΔΦ(归因)=${report.delta_phi_sum.toFixed(3)} ｜ ` +
      `目标 ${report.telescoping_target.toFixed(3)}`,
  )
  lines.push("")
  const tally: Record<string, number> = { self: 0, opponent: 0, environment: 0 }
  for (const r of report.records) tally[r.subject] = (tally[r.subject] ?? 0) + 1
  lines.push(
    `归属分布：self ${tally.self} ｜ opponent ${tally.opponent} ｜ environment ${tally.environment} ` +
      `（environment = 跨 round 边界 / 开局相位 / 非决策点区间）`,
  )
  lines.push("")
  lines.push("| # | round | 段 | 归属 | 行动 | ΔΦ | CI95 | 判定 |")
  lines.push("|---|---|---|---|---|---|---|---|")
  report.records.forEach((r, i) => {
    const action =
      r.action_type != null
        ? `${r.action_type}${r.action_definition_id != null ? `#${r.action_definition_id}` : ""}`
        : "-"
    const dp = r.delta_phi != null ? r.delta_phi.toFixed(3) : "n/a"
    const ci =
      r.delta_phi_ci95 != null
        ? `[${r.delta_phi_ci95[0].toFixed(3)}, ${r.delta_phi_ci95[1].toFixed(3)}]`
        : "-"
    const round = r.to_round != null && r.to_round !== r.round ? `${r.round}→${r.to_round}` : `${r.round}`
    lines.push(
      `| ${i} | ${round} | ${r.segment ?? "battle"} | ${r.subject} | ${action} | ${dp} | ${ci} | ${r.is_na ? "n/a" : "归因"} |`,
    )
  })
  if (report.warnings.length > 0) {
    lines.push("")
    lines.push("## warnings")
    for (const w of report.warnings) lines.push(`- ${w}`)
  }
  return lines.join("\n")
}
