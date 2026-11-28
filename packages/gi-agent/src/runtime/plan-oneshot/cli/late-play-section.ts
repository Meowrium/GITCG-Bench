// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * late-play-section — reflect 首轮 user 消息的 `# Late-play evidence` 注入段
 * （提案 `docs/records/proposed/feature/2026-10-20-late-play-zero-value-detection.md` §8 P4）。
 *
 * 形态与既有旁档 / 读数注入同构（先例 = `# Intent mesh` / `# Opening probe` / `# Branch-Q scan`）：
 * - **无证据目录 ⇒ 段为空串**（调用侧不注入 ⇒ 旧路径 prompt 逐字节不变）；
 * - 装载失败 / 无 playCard 决策点 ⇒ **一行英文降级说明**，不阻断 reflect
 *   （loader 的中文原文只进 `error` 字段 = console 与程序化消费，**不进段文本**）；
 * - 段行**单一来源** = 本文件的 `formatLatePlaySection`，读数**单一来源** =
 *   `../late-play.js` 的 `analyzeLatePlay`（与 `scripts/analysis/late-play/feasibility.ts`
 *   同一调用 ⇒ 段里的数字与 CLI 产物的 `late-play-report.json` 逐字段同源，
 *   **不存在第二份读数逻辑**）。
 *
 * 位置：紧随 `# Intent mesh`（同为纯机械证据段、不占模块预算、不跑 CLI 子进程、零网络；
 * 代价是本侧每组证据目录重算一遍 late-play 读数，实测 10 局/组 ≈ 3.5s）。
 * portfolio 模式**跳过**（与 `# Opening probe` / `# Anchor assertion checks` 同策：
 * late-play 读数按「一条树的锚点依赖集」定义 B₁，分层 portfolio 的逐层归属是扩展点）。
 *
 * 口径纪律（段内明写，不是注释里的君子协定）：
 * - 这是**过程读数**，不作强度结论（强度裁决只走 `plan:gate` / `plan:arena`）；
 * - B₁ 的分母是**该树锚点**的依赖集（`comboLines[].requiredCardDefIds` 并集），无锚点 ⇒ n/a；
 * - `W_em=0` 对事件牌含**结构性不可判面**（抽牌/产骰/充能/挂状态的效果不带源 id）⇒ 只是
 *   「现有归档面上读不到可归属痕迹」，是下界不是「零收益」的证明；
 * - late-play **率**仍 n/a（A 类不可判定），段里不拿 B₁/C₁/E 冒充。
 */

import { analyzeLatePlay, latePlayRuleRows, type LatePlayReport, type LatePlayRuleRow, type PointRow, type Side } from "../late-play.js"

/** 段首行（口径自描述；与 `late-play-report.json` 头注同一句话） */
const SECTION_HEADER = "# Late-play evidence (mechanical; engine-only readings recomputed from this evidence run's game logs and state logs — a PROCESS readout, NEVER a strength verdict: strength stays with plan:gate / plan:arena)"

/** 口径警句（一句、放在段末；三个「不可读成」的边界都在这一句里） */
const READING_NOTE = "Reading notes: B₁ counts plays whose card is inside THIS tree's anchor dependency set (no anchor ⇒ n/a, never \"no dependent card was played\"); W_em=0 is the share of channel-decidable plays with no attributable trace on the EM archive channel, and for EVENT cards that surface structurally cannot show every trigger (draw / dice / energy / status effects carry no source id), so W_em=0 is a lower bound of \"nothing happened\", not proof of a wasted play; E is the engine's own `willBeEffectless` subset; a late-play RATE stays n/a (class A is undecidable on this archive surface)."

/** 引用引导（P4 的第 5 项：readouts 可用于 verdict/reason；falsifiableClaim 语法本轮**不**扩展） */
const CITATION_GUIDE = "These numbers may be cited in `verdict` / `reason` (name the bucket and the number, e.g. `global:18 W_em=0 7/7`); cite them as process readouts, never as strength evidence."

/** 逐规则表取前 N 个桶（按 W_em=0 率降序；见 `latePlayRuleRows` 的排序口径） */
export const LATE_PLAY_TOP_N = 10

/** 一个证据 run 目录的 late-play 装载结果 */
export interface LatePlayEvidenceGroup {
  label: string
  /** 读数算出来了 ⇒ 报告对象 */
  report: LatePlayReport | null
  /** 该组**没有**可读的 run 目录（正常形态：不注入，不降级） */
  absent: boolean
  /** 装载失败原文（中文诊断；只进 console，不进段文本） */
  error?: string
  /** 装载失败的英文归类原因（进段文本） */
  degradedReason?: string
}

/** 本侧各组证据 run 目录 → 读数（**只读**；零网络、零引擎对局） */
export async function loadLatePlayGroups(
  groups: readonly { label: string; dir: string }[],
  side: 0 | 1,
): Promise<LatePlayEvidenceGroup[]> {
  const out: LatePlayEvidenceGroup[] = []
  for (const g of groups) {
    try {
      const report = await analyzeLatePlay({ runDirs: [g.dir], side })
      // 「没有一局可分析」（目录不存在 / 不是 plan:batch 产物 / 无 game-* 子目录）⇒ 按 absent
      // 处理：不注入、不降级（等价于 opening-probe 的「旁档不存在」）。
      // 判据取 `wChain.games`（= 真正读进报告的对局数），不靠异常——内核把这些情形记成
      // warnings 后继续，不抛错（一次性分析脚本的既有口径，保持不变）。
      if (report.wChain.games === 0) {
        out.push({ label: g.label, report: null, absent: true })
        continue
      }
      out.push({ label: g.label, report, absent: false })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      out.push({
        label: g.label,
        report: null,
        absent: false,
        error: message,
        degradedReason: "the evidence run directory could not be analysed as a plan:batch product",
      })
    }
  }
  return out
}

/** 百分比（与内核 `pct` 同形，避免段内自造格式；null = n/a） */
function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

/** 单个桶的渲染（`x/y (z%)`；分母 0 ⇒ `n/a`） */
function ratio(hit: number, denom: number): string {
  return denom > 0 ? `${hit}/${denom} (${pct(hit / denom)})` : "n/a"
}

/** 汇总行用：点数按卡类拆分（与报告 `pointsByCardKind` 同源，缺键 = 0） */
function cardKindBreakdown(points: readonly PointRow[]): string {
  const byKind = points.reduce<Record<string, number>>((acc, p) => {
    const key = p.cardKind ?? "unknown"
    acc[key] = (acc[key] ?? 0) + 1
    return acc
  }, {})
  const order = ["eventCard", "support", "equipment"]
  const parts = order.filter((k) => (byKind[k] ?? 0) > 0).map((k) => `${k} ${byKind[k]}`)
  for (const k of Object.keys(byKind).sort()) {
    if (!order.includes(k)) parts.push(`${k} ${byKind[k]}`)
  }
  return parts.join(" / ")
}

function tableRow(r: LatePlayRuleRow): string {
  return `| ${r.rule} | ${r.points} | ${r.b1} | ${r.c1} | ${r.e} | ${ratio(r.wEmZero, r.wEmApplicable)} |`
}

/**
 * 纯函数：一组读数 → 段正文行（无 IO、可单测）。
 * `anchorMissing` / `channelMissing` 是**可读面缺口**的显式标注（不是 0 命中）。
 */
export function latePlayReadoutLines(report: LatePlayReport): string[] {
  const points = report.points
  if (points.length === 0) return ["no playCard decision points in this evidence run (nothing to read)"]
  const rows = latePlayRuleRows(points)
  const top = rows.slice(0, LATE_PLAY_TOP_N)
  const anchorMissing = report.perRun.every((r) => r.anchorDependencyN === null)
  const channelMissing = report.wChain.emChannel.gamesWithChannel === 0
  const cApplicable = points.filter((p) => p.cardKind === "support").length
  const b1 = points.filter((p) => p.inDependencySet === true).length
  const c1 = points.filter((p) => p.cSupportFull).length
  const e = points.filter((p) => p.engineNoEffect).length
  const emApplicable = points.filter((p) => p.emChannelAvailable).length
  const emZero = points.filter((p) => p.emChannelAvailable && p.wEm === 0).length
  const lines: string[] = []
  lines.push(
    `points ${points.length} (${cardKindBreakdown(points)}) · games ${report.wChain.games}`
    + ` · B₁ ${anchorMissing ? "n/a (no anchor sidecar)" : `${b1}${report.perRun.some((r) => r.weakAnchor === true) ? " (weak anchor: dependency set n<3)" : ""}`}`
    + ` · C₁ ${c1}/${cApplicable} · E ${e}/${points.length}`
    + ` · W_em=0 ${channelMissing ? "n/a (no EM channel)" : ratio(emZero, emApplicable)}`
    + ` · ΣW_em ${report.classes.wEmSum} (├ skillUsed ${report.classes.wEmSkillUsedSum})`
    + ` · late-play rate n/a (class A undecidable)`,
  )
  lines.push("")
  lines.push("| rule | points | B₁ | C₁ | E | W_em=0 |")
  lines.push("|---|---:|---:|---:|---:|---:|")
  for (const r of top) lines.push(tableRow(r))
  lines.push(`| **total** | ${points.length} | ${b1} | ${c1} | ${e} | ${channelMissing ? "n/a" : ratio(emZero, emApplicable)} |`)
  if (rows.length > top.length) {
    lines.push("")
    lines.push(`(top ${top.length} of ${rows.length} rule buckets by W_em=0 rate, then point count; the remaining ${rows.length - top.length} buckets are smaller)`)
  }
  return lines
}

/**
 * 纯函数：组 → `# Late-play evidence` 段文本（首轮 user 消息注入；无 IO）。
 * 全部组都**没有可用读数**（`absent`）⇒ 返回空串（调用侧不注入 ⇒ 旧路径逐字节不变）。
 * 单组 = 无组头；多组 = 逐组 `## Evidence group: <label>`（与 `# Intent mesh` / `# Opening probe` 同形）。
 */
export function formatLatePlaySection(groups: readonly LatePlayEvidenceGroup[]): string {
  const present = groups.filter((g) => g.report !== null || !g.absent)
  if (present.length === 0) return ""
  const multi = present.length > 1
  const body: string[] = []
  const totals = { points: 0, b1: 0, c1: 0, e: 0, emApplicable: 0, emZero: 0, wEmSum: 0 }
  for (const g of present) {
    if (multi) body.push(`## Evidence group: ${g.label}`, "")
    if (g.report === null) {
      body.push(`late-play readout skipped: ${g.degradedReason ?? "the evidence run directory could not be analysed"}`)
    } else {
      body.push(...latePlayReadoutLines(g.report))
      for (const p of g.report.points) {
        totals.points++
        if (p.inDependencySet === true) totals.b1++
        if (p.cSupportFull) totals.c1++
        if (p.engineNoEffect) totals.e++
        totals.wEmSum += p.wEm
        if (p.emChannelAvailable) {
          totals.emApplicable++
          if (p.wEm === 0) totals.emZero++
        }
      }
    }
    body.push("")
  }
  if (multi && totals.points > 0) {
    body.push(
      `All groups: points ${totals.points} · B₁ ${totals.b1} · C₁ ${totals.c1} · E ${totals.e}`
      + ` · W_em=0 ${ratio(totals.emZero, totals.emApplicable)} · ΣW_em ${totals.wEmSum}`,
      "",
    )
  }
  body.push(READING_NOTE, "", CITATION_GUIDE)
  return [SECTION_HEADER, "", ...body].join("\n")
}

/** 段内 playCard 决策点总数（console 日志用） */
export function countLatePlayPoints(groups: readonly LatePlayEvidenceGroup[]): number {
  return groups.reduce((s, g) => s + (g.report?.points.length ?? 0), 0)
}

/** 段内装载失败组数（console 日志用） */
export function countDegradedLatePlayGroups(groups: readonly LatePlayEvidenceGroup[]): number {
  return groups.filter((g) => g.report === null && !g.absent).length
}
