// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * branch-q-scan — 整局决策点扫描的**纯函数与契约**部分（W1.1）。
 *
 * 与 `cli/run-branch-q-scan.ts` 的分工沿用本目录既有惯例
 * （`branch-q.ts` 纯函数 ↔ `cli/run-branch-q.ts` CLI）：
 * 这里只有口径常量、剪枝/加深判据、候选集选取、产物 schema 与人读报告渲染，
 * **零 IO、零引擎调用** ⇒ 可单测，也可被 reflect 侧的证据段渲染器 import
 * （CLI 文件有顶层 `main()`，不得被 import）。
 */

import type { ActionInfoWithModification } from "../../runtime/adapters/internal-types.js"
import { shouldDeepen } from "./branch-q.js"
import type { BranchQReportV1 } from "./types.js"

// ─────────────────────────────────────────────────────────────────────────────
// 口径常量
// ─────────────────────────────────────────────────────────────────────────────

/** 默认配对种子集：必须与历史 branch-Q 读数一致（见文件头纪律）。 */
export const DEFAULT_SCAN_SEED_SET = "branch-q-v2"

export const DEFAULT_SCAN_K_MIN = 16
export const DEFAULT_SCAN_K_MAX = 64
export const DEFAULT_SCAN_TAU = 0.05
export const DEFAULT_SCAN_MAX_CANDIDATES = 4

/**
 * Gate B 的默认收紧阈值（**预算杠杆**）：
 * 「策略前 2 名的 `finalScore` 差 ≤ 该值」= 策略对这两个动作没有实质偏好。
 * 默认 1.0（实测 game-0001：60 点 → 49 点过键闸 → 收紧后 31 点）。
 * 传 `--score-gap-max 0` 只留并列点（11 点，最省）；不传 `--score-gap-max` 会退回
 * "无收紧"，但 CLI 默认就是 1.0，要用宽松口径需显式 `--score-gap-max off`。
 */
export const DEFAULT_SCAN_SCORE_GAP_MAX = 1.0
export const DEFAULT_SCAN_MIN_LEGAL = 2
export const DEFAULT_SCAN_BATCH_SIZE = 8

// ─────────────────────────────────────────────────────────────────────────────
// 纯函数（可单测）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 动作身份键：用于「策略排名前 2 是否有分歧」的判等。
 * 同一动作的骰子/预算变体必须折叠成同一键（否则会被误判为「分歧」而放行）。
 */
export function actionKeyOf(action: ActionInfoWithModification | undefined): string {
  if (!action) return "none"
  switch (action.type) {
    case "useSkill":
      return `useSkill#${action.skill.definition.id}`
    case "playCard":
      return `playCard#${action.skill.caller.definition.id}`
    case "elementalTuning":
      return `tuning#${action.card.definition.id}`
    case "switchActive":
      return `switch#${action.to.definition.id}`
    case "declareEnd":
      return "declareEnd"
    default:
      return "unknown"
  }
}

/** K 阶梯：kMin → ×2 → … → kMax（kMax 非 2 的幂次时补最后一档） */
export function adaptiveLadder(kMin: number, kMax: number): number[] {
  const out: number[] = []
  for (let k = kMin; k <= kMax; k *= 2) out.push(k)
  if (out.length === 0) out.push(kMin)
  if (out[out.length - 1] !== kMax) out.push(kMax)
  return out
}

/**
 * 决策点候选集选取（纯函数；W1.1 的核心口径）。
 *
 * 优先级：**declareEnd**（回合结束 = 「不作为」基线，blunder 检测必须能看见它——
 * 实测 game-0001 entry#22 的最优动作正是 declareEnd，而 baseline 策略把它排在最后）
 * → **实际行动** → 策略排名前列。最多 `maxCandidates` 个，返回升序下标。
 *
 * 与 `chooseEvaluatedIndices`（策略优先、不问 declareEnd）的区别就在这里：
 * 策略排名**不是**最优动作的上界，blunder 扫描不能只信策略排序。
 */
export function choosePointCandidates(args: {
  rankedOrder: readonly number[]
  actualActionIndex: number | null
  declareEndIndex: number | null
  validIndices: readonly number[]
  maxCandidates: number
}): number[] {
  const valid = new Set(args.validIndices)
  const picked: number[] = []
  const push = (idx: number | null) => {
    if (idx === null || idx < 0 || !valid.has(idx)) return
    if (picked.includes(idx)) return
    if (picked.length >= args.maxCandidates) return
    picked.push(idx)
  }
  push(args.declareEndIndex)
  push(args.actualActionIndex)
  for (const idx of args.rankedOrder) push(idx)
  return picked.sort((a, b) => a - b)
}

export interface DeepenDecision {
  deepens: boolean
  reason:
    | "deepen"
    | "k-max-reached"
    | "no-regret"
    | "regret-nonpositive"
    | "ci-within-tau"
    | "verdict-determined"
}

/**
 * 逐点自适应 K 的停止判据（纯函数；W1.1 的预算控制核心）。
 *
 * 「半宽 > τ 则加倍」是**必要**条件但不是充分条件：只在下述情形花更多预算——
 * 1. 还有预算（`k < kMax`）；
 * 2. regret 可得且为正（实际确实劣于已评估最优）；
 * 3. CI 半宽 > τ（分辨率还不足，spec §6.2）；
 * 4. **判词未定**（CI 下界 ≤ 0，尚不能判 blunder）。
 *
 * ⇒ 已显著的 blunder（CI 下界 > 0）、提前收敛点（regret ≤ 0）、已够紧的点都**立刻停**，
 * 把预算留给「差一点就能定性」的点。这是序贯检验的精神，也是 40 min 预算可达成的前提。
 */
export function decideDeepen(input: {
  regret: number | null
  ci: [number, number] | null
  tau: number
  k: number
  kMax: number
}): DeepenDecision {
  if (input.k >= input.kMax) return { deepens: false, reason: "k-max-reached" }
  if (input.regret === null || input.ci === null) return { deepens: false, reason: "no-regret" }
  if (input.regret <= 0) return { deepens: false, reason: "regret-nonpositive" }
  if (!shouldDeepen(input.ci, input.tau)) return { deepens: false, reason: "ci-within-tau" }
  if (input.ci[0] > 0) return { deepens: false, reason: "verdict-determined" }
  return { deepens: true, reason: "deepen" }
}

export interface PruneDecision {
  test: boolean
  reason:
    | "selected"
    | "selected-actual-mismatch"
    | "not-action-phase"
    | "no-current-turn"
    | "too-few-legal"
    | "policy-rank-missing"
    | "top2-same-action"
    | "score-gap-too-wide"
    | "actual-unknown"
  legalCount: number
  top2KeysDiffer: boolean
  scoreGap: number | null
}

/**
 * 剪枝判据（纯函数）：
 * - Gate A：`legalCount ≥ minLegal` 且策略排名 ≥ 2 项；
 * - Gate A′：**实际行动可机械推断**（`actualKnown`）——regret 的定义就是
 *   `max Q − Q(actual)`，actual 未知时读数只能是 `unknown`，实测 game-0001 有
 *   15/31 个通过 Gate B 的点属于此类（约一半预算买不到 blunder 信息）⇒ 默认跳过，
 *   `requireActual` 可关（`--include-actual-unknown`，用于只要候选 Φ 剖面的场合）；
 * - Gate B：策略前 2 名动作键不同（`requireTop2Divergence` 可关）；
 *   若给了 `scoreGapMax`，前 2 名的 `finalScore` 差必须 ≤ 该值；
 * - Gate C：`actualMismatch`（实际 ≠ 策略首选）且 `includeActualMismatch` ⇒ 无条件纳入。
 */
export function decidePrune(args: {
  legalCount: number
  rankedKeys: string[]
  rankedScoreGap: number | null
  actualKnown: boolean
  actualMismatch: boolean
  minLegal: number
  requireTop2Divergence: boolean
  scoreGapMax: number | null
  includeActualMismatch: boolean
  requireActual: boolean
}): PruneDecision {
  const top2KeysDiffer = args.rankedKeys.length >= 2 && args.rankedKeys[0] !== args.rankedKeys[1]
  const base: Omit<PruneDecision, "test" | "reason"> = {
    legalCount: args.legalCount,
    top2KeysDiffer,
    scoreGap: args.rankedScoreGap,
  }
  if (args.legalCount < args.minLegal) return { ...base, test: false, reason: "too-few-legal" }
  if (args.rankedKeys.length < 2) return { ...base, test: false, reason: "policy-rank-missing" }
  if (args.requireActual && !args.actualKnown) {
    return { ...base, test: false, reason: "actual-unknown" }
  }
  if (args.actualMismatch && args.includeActualMismatch) {
    return { ...base, test: true, reason: "selected-actual-mismatch" }
  }
  if (args.requireTop2Divergence && !top2KeysDiffer) {
    return { ...base, test: false, reason: "top2-same-action" }
  }
  if (
    args.scoreGapMax !== null &&
    args.rankedScoreGap !== null &&
    args.rankedScoreGap > args.scoreGapMax
  ) {
    return { ...base, test: false, reason: "score-gap-too-wide" }
  }
  return { ...base, test: true, reason: "selected" }
}


// ─────────────────────────────────────────────────────────────────────────────
// 产物类型（scan 专用；不进 spec 的 v1 契约）
// ─────────────────────────────────────────────────────────────────────────────

export interface BranchQScanPointV1 {
  entry_index: number
  round: number
  actor: 0 | 1
  legal_action_count: number
  evaluated_count: number
  /** 剪枝判定与原因（未测点只落这一段） */
  prune: PruneDecision
  /** 策略前 2 名的动作键（诊断用） */
  policy_top_keys: string[]
  policy_choice_index: number | null
  actual_action_index: number | null
  /** 实际 ≠ 策略首选（Gate C 的输入读数） */
  actual_mismatch: boolean
  /** 实际使用的 K（未测点 = 0） */
  k_used: number
  /** 逐 K 阶段读数（自适应加深的审计账） */
  stages: Array<{
    rollouts: number
    ci_half: number
    newly_run: number
    deepens: boolean
    /** 该阶段为何停止（deepens=false 时有值） */
    stop_reason: string | null
  }>
  /** 完整 branch-Q 报告（未测点 = null） */
  report: BranchQReportV1 | null
  elapsed_ms: number
  /** 该点估计消耗的进程 CPU 时间（user+system，ms）——竞争环境下的可比成本读数 */
  cpu_ms: number
  warnings: string[]
}

export interface BranchQScanAnchorCheck {
  spec: string
  rows: Array<{ entry_index: number; expected: string; actual: string; ok: boolean }>
  passed: boolean
  checked: number
}

export interface BranchQScanV1 {
  schema_version: "branch_q_scan.v1"
  game_id: string
  run_dir: string
  generated_at: string
  ref_policy: string
  paired_seed_set: string
  k_min: number
  k_max: number
  tau: number
  max_candidates: number
  min_legal: number
  batch_size: number
  prune_config: {
    require_top2_divergence: boolean
    score_gap_max: number | null
    include_actual_mismatch: boolean
    /** Gate A′：实际行动必须可机械推断（增量可选键；旧旁档缺失 ⇒ 按 true 读） */
    require_actual?: boolean
  }
  budget_ms: number | null
  dry_run: boolean
  decision_points_total: number
  tested: number
  verdict_counts: Record<string, number>
  skipped_reasons: Record<string, number>
  /** 逐点完整读数（按 entry 升序；未测点只有 prune 段） */
  points: BranchQScanPointV1[]
  /** blunder 清单（verdict === "blunder"，按 regret 降序） */
  blunders: Array<{
    entry_index: number
    round: number
    actor: 0 | 1
    regret: number
    regret_ci95: [number, number]
    regret_ci95_method: string | null
    actual_action_index: number | null
    best_action_index: number | null
    best_action_key: string
    actual_action_key: string
    k_used: number
    candidates_truncated: boolean
  }>
  /** 预算节省读数：Σ K 实际使用 vs 全部点固定 k_max（W1.2 实测口径） */
  budget: {
    rollouts_used: number
    rollouts_if_fixed_k_max: number
    saved_ratio: number
    /** 全点固定 k_min 的对照（下界） */
    rollouts_if_fixed_k_min: number
  }
  anchors: BranchQScanAnchorCheck | null
  elapsed_ms: number
  /** 全流程进程 CPU 时间（ms） */
  cpu_ms: number
  warnings: string[]
}


/**
 * 解析 `--anchor "22:blunder,48:ok|best"` 并与实测 verdict 对账。
 *
 * 每个 entry 的预期可以是 `|` 分隔的**等价类**（如 `ok|best` = 「非 blunder，读数在噪声内」）：
 * 低 K 下零 regret 的点判 `best`、K=32 历史口径下判 `ok`——两者都不是 blunder。
 * 锚点对比**必须同 K 同种子集**（默认 K=16 起的自适应读数与历史 K=32 读数不是同一把尺）。
 */
export function parseAnchorSpec(
  spec: string | null,
  points: BranchQScanPointV1[],
): BranchQScanAnchorCheck | null {
  if (!spec) return null
  const rows: BranchQScanAnchorCheck["rows"] = []
  for (const part of spec.split(",")) {
    const [entryRaw, expectedRaw] = part.split(":")
    const entryIndex = Number.parseInt((entryRaw ?? "").trim(), 10)
    const expected = (expectedRaw ?? "").trim()
    if (!Number.isInteger(entryIndex) || expected.length === 0) continue
    const point = points.find((p) => p.entry_index === entryIndex)
    const actual = point?.report?.verdict ?? (point ? "not-tested" : "missing")
    const accepted = expected.split("|").map((x) => x.trim())
    rows.push({ entry_index: entryIndex, expected, actual, ok: accepted.includes(actual) })
  }
  return { spec, rows, passed: rows.length > 0 && rows.every((r) => r.ok), checked: rows.length }
}

/** 人读报告（头部带口径护栏；spec §七） */
export function formatScanReport(scan: BranchQScanV1): string {
  const lines: string[] = []
  const pp = (x: number | null | undefined) =>
    x == null ? "n/a" : `${(x * 100).toFixed(1)}pp`
  lines.push(`# branch-Q 整局扫描 — ${scan.game_id}`)
  lines.push("")
  lines.push("## 口径护栏（spec §七：读数是读数，不是强度证据）")
  lines.push("")
  lines.push(`- 参照策略 π_ref：\`${scan.ref_policy}\` ｜ **配对种子集：\`${scan.paired_seed_set}\`**（对比历史读数必须一致）`)
  lines.push(
    `- 自适应 K：${scan.k_min} → ×2 → ${scan.k_max}（半宽 ≤ τ=${(scan.tau * 100).toFixed(1)}pp 即停）｜ batch-size ${scan.batch_size}`,
  )
  lines.push(
    `- regret CI 口径：**逐种子差分 bootstrap**（配对；两侧逐种子序列随候选落档）` +
      `${scan.points.some((p) => p.report?.regret_ci95_method === "root-sum-square") ? " + 少数点回落 root-sum-square" : ""}`,
  )
  lines.push(
    `- 候选上限 ${scan.max_candidates}/点，合法下限 ${scan.min_legal}；剪枝 = 合法候选 ≥${scan.min_legal}` +
      `${scan.prune_config.require_actual === false ? "" : " + 实际行动可机械推断（Gate A′）"}` +
      `${scan.prune_config.require_top2_divergence ? " + 策略前 2 名动作不同" : ""}` +
      `${scan.prune_config.score_gap_max !== null ? ` + 前 2 名分数差 ≤ ${scan.prune_config.score_gap_max}` : ""}` +
      `${scan.prune_config.include_actual_mismatch ? " + 实际偏离策略首选无条件纳入" : ""}`,
  )
  lines.push(
    `- 扫描规模：决策点 ${scan.decision_points_total} 个 ⇒ 实测 ${scan.tested} 个；` +
      `逐点 K 账：实测点 Σ ${scan.budget.rollouts_used} 局（全点固定 K=${scan.k_max} 需 ` +
      `${scan.budget.rollouts_if_fixed_k_max} 局 ⇒ 省 ${(scan.budget.saved_ratio * 100).toFixed(1)}%）`,
  )
  lines.push(
    `- 自适应 K 的停止判据：半宽 ≤ τ **或 regret ≤ 0 或 CI 下界 > 0（判词已定）或打满 K 上限**` +
      `（把预算留给「差一点能定性」的点；逐点停因见下表）`,
  )
  lines.push(
    `- 实测耗时：**wall ${(scan.elapsed_ms / 1000 / 60).toFixed(1)} min** ／ 进程 CPU ${(scan.cpu_ms / 1000 / 60).toFixed(1)} min` +
      `（wall 受同机并发任务影响，CPU 是可比口径）`,
  )
  lines.push("- **判读纪律**：verdict=`blunder` 仅表示「该点实际选择劣于**已评估候选集**内的最优」；")
  lines.push("  强度裁决只走 `plan:arena` / `plan:gate` 配对胜率；候选截断点的 regret 是下界。")
  lines.push("")
  lines.push("## 剪枝账")
  lines.push("")
  lines.push(`| 原因 | 点数 |`)
  lines.push(`|---|---|`)
  for (const [reason, count] of Object.entries(scan.skipped_reasons).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${reason} | ${count} |`)
  }
  lines.push(`| **实测** | **${scan.tested}** |`)
  lines.push("")
  lines.push("## verdict 分布")
  lines.push("")
  lines.push(`| verdict | 点数 |`)
  lines.push(`|---|---|`)
  for (const [v, count] of Object.entries(scan.verdict_counts)) {
    lines.push(`| ${v} | ${count} |`)
  }
  lines.push("")
  lines.push("## blunder 清单（按 regret 降序）")
  lines.push("")
  if (scan.blunders.length === 0) {
    lines.push("（无显著 blunder）")
  } else {
    lines.push("| entry | round | actor | 实际 idx | 最优 idx | 最优动作 | regret | CI95 | 口径 | K | 截断 |")
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|")
    for (const b of scan.blunders) {
      lines.push(
        `| #${b.entry_index} | ${b.round} | ${b.actor} | ${b.actual_action_index ?? "?"} | ${b.best_action_index ?? "?"} | ` +
          `${b.best_action_key} | ${pp(b.regret)} | [${pp(b.regret_ci95[0])}, ${pp(b.regret_ci95[1])}] | ` +
          `${b.regret_ci95_method ?? "n/a"} | ${b.k_used} | ${b.candidates_truncated ? "是（regret=下界）" : "否"} |`,
      )
    }
  }
  lines.push("")
  lines.push("## 逐点读数")
  lines.push("")
  lines.push("| entry | round | actor | 合法 | 评估 | 策略前2分数差 | 实际 | regret | CI95 | verdict | K | 半宽 | 停因 | 秒 |")
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
  for (const p of scan.points) {
    const r = p.report
    const lastStage = p.stages[p.stages.length - 1]
    const half = lastStage ? `${(lastStage.ci_half * 100).toFixed(1)}pp` : "-"
    const stop = lastStage?.stop_reason ?? "-"
    const gap = p.prune.scoreGap === null ? "-" : p.prune.scoreGap.toFixed(2)
    lines.push(
      `| #${p.entry_index} | ${p.round} | ${p.actor} | ${p.legal_action_count} | ${p.evaluated_count || "-"} | ${gap} | ` +
        `${p.actual_action_index ?? "?"} | ${pp(r?.regret)} | ` +
        `${r?.regret_ci95 ? `[${pp(r.regret_ci95[0])}, ${pp(r.regret_ci95[1])}]` : "-"} | ` +
        `${r?.verdict ?? p.prune.reason} | ${p.k_used || "-"} | ${half} | ${stop} | ${(p.elapsed_ms / 1000).toFixed(0)} |`,
    )
  }
  if (scan.anchors) {
    lines.push("")
    lines.push("## 锚点校验（人工抽查对账）")
    lines.push("")
    lines.push(`spec: \`${scan.anchors.spec}\` ⇒ **${scan.anchors.passed ? "PASS" : "FAIL"}**`)
    lines.push("")
    lines.push("| entry | 预期 | 实测 | 一致 |")
    lines.push("|---|---|---|---|")
    for (const row of scan.anchors.rows) {
      lines.push(`| #${row.entry_index} | ${row.expected} | ${row.actual} | ${row.ok ? "✅" : "❌"} |`)
    }
  }
  const allWarnings = [
    ...scan.warnings,
    ...scan.points.flatMap((p) =>
      p.warnings.length > 0 ? p.warnings.map((w) => `entry#${p.entry_index}: ${w}`) : [],
    ),
  ]
  if (allWarnings.length > 0) {
    lines.push("")
    lines.push("## warnings")
    lines.push("")
    for (const w of allWarnings.slice(0, 50)) lines.push(`- ${w}`)
    if (allWarnings.length > 50) lines.push(`- …（共 ${allWarnings.length} 条，见 JSON）`)
  }
  lines.push("")
  lines.push(
    `_（生成 ${scan.generated_at}，用时 ${(scan.elapsed_ms / 1000).toFixed(0)}s` +
      `${scan.dry_run ? "，dry-run" : ""}）_`,
  )
  return lines.join("\n")
}
