// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * branch-q-scan-section — reflect 首轮 user 消息的 `# Branch-Q scan` 注入段（W1.4）。
 *
 * 形态与既有旁档注入同构（先例 = `# Intent mesh` / `# Opening probe` /
 * `# Anchor assertion checks`，见 `W1.4-reflect-wiring-proposal.md`）：
 * - **无旁档 ⇒ 不注入**（旧路径 prompt 逐字节不变）；
 * - 旁档存在但读不出/版本不符 ⇒ **一行英文降级说明**，不阻断 reflect
 *   （loader 的中文诊断只进 `error` 字段 = console，**不进段文本**）；
 * - 段行**单一来源** = W1.1 扫描产物的 JSON 字段（与 `branch-q-scan/report.md`
 *   同源）⇒ 段 ≡ CLI 报告。
 *
 * 位置：紧随 `# Opening probe`，在 `# Anchor assertion checks` 之前（纯机械、占
 * prompt 预算、不占模块预算、不跑 CLI 子进程、不跑引擎）。portfolio 模式跳过
 * （扫描旁档是单树产物，与 `# Anchor assertion checks` 同策）。
 *
 * **概念位置**：本段占的是「逐决策点价值后果」这一读数位——`plan:eval` 的
 * 价值模型路径退役后留下的空位（`evaluation/plan-eval/eval-game-nn.ts:41-45` 的
 * `valueBefore/valueAfter/valueDelta` 三键）。差别：那套量的是「行动的实际后果」，
 * 本段量的是「实际 vs 已评估备选」；两者互补，位置相同。
 * 措辞**刻意不使用** `oracle` / `nn` 字样（`--evidence engine-only` 的 prompt
 * 无泄漏审计要求）。
 *
 * **纪律**：段内明写「读数是读数，不是强度证据」——强度裁决只走 `plan:gate` /
 * `plan:arena` 配对胜率；候选截断点的 regret 是下界；噪声内/不可判点标 n/a 不给结论。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"

import type { BranchQScanV1 } from "./branch-q-scan.js"

/** 段首行（口径自描述；与扫描 report.md 头部护栏同一套口径） */
const SECTION_HEADER =
  "# Branch-Q scan (attribution READINGS — NOT a strength verdict; strength stays with plan:gate / plan:arena. Per decision point, regret = (best evaluated candidate's Phi) - (executed action's Phi) over same-seed paired rollouts; the interval is a per-seed difference bootstrap. `blunder` means the executed action was worse than the best action inside the EVALUATED candidate set only; when truncated=true the regret is a LOWER BOUND. Noise-level / undecidable points are reported as n/a and carry no conclusion.)"

/** 旁档相对路径（W1.1 CLI 的默认 `--out`） */
export const BRANCH_Q_SCAN_SIDECAR_REL = join("branch-q-scan", "branch-q-scan.json")

/** 一个证据 run 目录的扫描旁档装载结果 */
export interface BranchQScanGroup {
  label: string
  /** 旁档读到了（合法）⇒ 扫描报告 */
  scan: BranchQScanV1 | null
  /** 该 run 目录**没有**旁档（正常形态：不注入，不降级） */
  absent: boolean
  /** 装载失败原文（中文诊断；只进 console，不进段文本） */
  error?: string
  /** 装载失败的英文归类原因（进段文本） */
  degradedReason?: string
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/** 纯函数：JSON → 扫描报告（判别键 = schema_version；宽松读取，缺失读数按渲染退化） */
export function parseBranchQScanSidecar(raw: unknown): BranchQScanV1 {
  if (!isRecord(raw)) throw new Error("旁档根节点不是对象")
  if (raw.schema_version !== "branch_q_scan.v1") {
    throw new Error(`旁档 schema_version=${String(raw.schema_version)}（期望 branch_q_scan.v1）`)
  }
  if (!Array.isArray(raw.points)) throw new Error("旁档缺 points 数组")
  if (!Array.isArray(raw.blunders)) raw.blunders = []
  if (!Array.isArray(raw.warnings)) raw.warnings = []
  if (!isRecord(raw.verdict_counts)) raw.verdict_counts = {}
  if (!isRecord(raw.skipped_reasons)) raw.skipped_reasons = {}
  if (!isRecord(raw.budget)) raw.budget = {}
  if (!isRecord(raw.prune_config)) raw.prune_config = {}
  return raw as unknown as BranchQScanV1
}

/** 逐组读本侧证据 run 目录的 `branch-q-scan/branch-q-scan.json`（**只读**） */
export async function loadBranchQScanGroups(
  groups: readonly { label: string; dir: string }[],
  _side: 0 | 1,
): Promise<BranchQScanGroup[]> {
  const out: BranchQScanGroup[] = []
  for (const g of groups) {
    const path = join(g.dir, BRANCH_Q_SCAN_SIDECAR_REL)
    let text: string
    try {
      text = await readFile(path, "utf-8")
    } catch {
      out.push({ label: g.label, scan: null, absent: true })
      continue
    }
    try {
      out.push({ label: g.label, scan: parseBranchQScanSidecar(JSON.parse(text) as unknown), absent: false })
    } catch (e) {
      out.push({
        label: g.label,
        scan: null,
        absent: false,
        error: e instanceof Error ? e.message : String(e),
        degradedReason: `${BRANCH_Q_SCAN_SIDECAR_REL.replace(/\\/g, "/")} exists but could not be read as a branch_q_scan.v1 report`,
      })
    }
  }
  return out
}

function pp(x: number | null | undefined): string {
  return x == null || !Number.isFinite(x) ? "n/a" : `${(x * 100).toFixed(1)}pp`
}

/** 单份扫描 → 段正文行（不含量纲头） */
export function branchQScanLines(scan: BranchQScanV1): string[] {
  const lines: string[] = []
  const budget = (scan.budget ?? {}) as BranchQScanV1["budget"]
  const prune = (scan.prune_config ?? {}) as BranchQScanV1["prune_config"]
  const tauPp = pp(scan.tau)
  lines.push(
    `readout: seed-set=${scan.paired_seed_set} | ref-policy=${scan.ref_policy} | ` +
      `K=${scan.k_min}->${scan.k_max} (tau=${tauPp}; stop when the interval half-width <= tau OR the verdict is already determined) | ` +
      `batch=${scan.batch_size} | max-candidates/point=${scan.max_candidates} | ` +
      `prune: legal>=${scan.min_legal}` +
      `${prune.require_actual === true ? " + executed action mechanically recoverable" : ""}` +
      `${prune.require_top2_divergence ? " + policy top-2 are different actions" : ""}` +
      `${prune.score_gap_max != null ? ` + policy top-2 score gap <= ${prune.score_gap_max}` : ""}` +
      `${prune.include_actual_mismatch ? " + executed != policy top-1 always tested" : ""}`,
  )
  lines.push(
    `scope: ${scan.tested}/${scan.decision_points_total} decision points tested | ` +
      `rollouts ${budget.rollouts_used ?? "n/a"} (vs ${budget.rollouts_if_fixed_k_max ?? "n/a"} if every tested point ran at K=${scan.k_max})`,
  )
  const verdicts = Object.entries(scan.verdict_counts ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join(" ")
  lines.push(`verdicts: ${verdicts || "n/a"} (n/a = noise-level or undecidable; no conclusion drawn)`)
  if (scan.blunders.length === 0) {
    lines.push("blunders: none above the paired-difference interval (no point where the executed action was provably worse)")
  } else {
    lines.push("")
    lines.push("| entry | round | actor | executed | best (evaluated) | regret | CI95 | K | truncated |")
    lines.push("|---|---|---|---|---|---|---|---|---|")
    for (const b of scan.blunders) {
      lines.push(
        `| #${b.entry_index} | ${b.round} | ${b.actor} | ${b.actual_action_key} | ${b.best_action_key} | ` +
          `${pp(b.regret)} | [${pp(b.regret_ci95[0])}, ${pp(b.regret_ci95[1])}] | ${b.k_used} | ${b.candidates_truncated ? "true (regret=LOWER BOUND)" : "false"} |`,
      )
    }
  }
  // 点级/全局 warnings 的原文是**中文 console 诊断**，按 prompt 英文纪律**不进段文本**
  // （只报条数 + 英文归类；原文在扫描 JSON 与 console 里）。
  const pointWarnings = (scan.points ?? []).reduce((acc, p) => acc + (p.warnings?.length ?? 0), 0)
  const warningCount = (scan.warnings?.length ?? 0) + pointWarnings
  if (warningCount > 0) {
    lines.push("")
    lines.push(
      `notes: ${warningCount} mechanical warning(s) recorded in the scan JSON (e.g. decision points whose executed action could not be mechanically recovered; not repeated here)`,
    )
  }
  return lines
}

/**
 * 纯函数：旁档组 → `# Branch-Q scan` 段文本（首轮 user 消息注入；无 IO）。
 * 全部组都**无旁档** ⇒ 返回空串（调用侧不注入 ⇒ 旧路径逐字节不变）。
 * 单组 = 无组头；多组 = 逐组 `## Opponent group: <label>`（与 Intent mesh / Opening probe 同形）。
 */
export function formatBranchQScanSection(groups: readonly BranchQScanGroup[]): string {
  const present = groups.filter((g) => g.scan !== null || !g.absent)
  if (present.length === 0) return ""
  const multi = present.length > 1
  const body: string[] = []
  for (const g of present) {
    if (multi) body.push(`## Opponent group: ${g.label}`, "")
    if (g.scan === null) {
      body.push(`branch-q scan sidecar skipped: ${g.degradedReason ?? "the sidecar could not be read as a branch_q_scan.v1 report"}`)
    } else {
      body.push(...branchQScanLines(g.scan))
    }
    body.push("")
  }
  return [SECTION_HEADER, "", ...body.slice(0, -1)].join("\n")
}

/** 段内实测点数（console 日志用） */
export function countBranchQScanPoints(groups: readonly BranchQScanGroup[]): number {
  return groups.reduce((s, g) => s + (g.scan?.tested ?? 0), 0)
}

/** 段内 blunder 行数（console 日志用） */
export function countBranchQScanBlunders(groups: readonly BranchQScanGroup[]): number {
  return groups.reduce((s, g) => s + (g.scan?.blunders.length ?? 0), 0)
}

/** 段内装载失败组数（console 日志用） */
export function countDegradedBranchQScanGroups(groups: readonly BranchQScanGroup[]): number {
  return groups.filter((g) => g.scan === null && !g.absent).length
}
