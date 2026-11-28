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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * flag-chains-section — reflect 首轮 user 消息的 `# Flag chains` 注入段
 * （2026-09-15 第六轮 item ①；口径文档 `docs/oracle-free-harness-metrics.md` §5.7b）。
 *
 * 与 `# Card-face checks` / `# Repetition stats` 同通道：纯机械读数（无 LLM、零网络）、
 * 不占模块预算、不落模块 kind，one-shot 与 harness 同注入、全文落 `<out>.prompt.txt` /
 * `<out目录>/reflect.prompt.txt`。
 *
 * 数据源**唯一** = 本侧证据 run 目录（`--run-dir` 各组，portfolio 模式逐组自动分流）
 * 经 `cli/chain-stats-io.ts` 装载 + `chain-stats.ts` 的报告模型
 * （`buildChainStatsReport` / `buildChainStatsPortfolioReport`，**不跑 CLI 子进程**、
 * 不复制判据）：writers/readers 四读数、flagsSet、conversion、netContribution、
 * inversePairs、everEvaluated 全部是报告模型的真值。
 *
 * 形态：单组一段（无组头）；多组逐组分节 `## Opponent group: <label>`（与 statsText
 * 的对手组标题同形）。每条链一行、字段序见 `chainLine`；portfolio 模式的 ruleRef 带
 * 层前缀（`general:…` / `single:<label>:…`），跨层链追加 `— cross-layer`。
 * 无链时一行 zeroChainPlan 说明（判据 = 报告模型的 `zeroChainPlan`：该树没有
 * `sets`/`setsTurn` 写侧或 `plan.flag.*`/`plan.turnFlag.*` 读侧）。
 * 装载失败（缺 `plan.sideN.json` / 缺 portfolio sidecar / 层引用解析失败）→ 一行降级
 * 说明（不阻断启动：静态链模型缺席而已）。
 */

import {
  buildChainStatsPortfolioReport,
  buildChainStatsReport,
  CHAIN_STATS_ZERO_LINE,
  renderChainStatsLine,
  type ChainStatsChain,
  type ChainStatsReport,
} from "../chain-stats.js"
import type { ChainStatsRunResult } from "./chain-stats-io.js"
import { loadChainStatsRun } from "./chain-stats-io.js"

/** 段首行（口径自描述；与 spec 逐字一致） */
const SECTION_HEADER = "# Flag chains (mechanical; flag-chain identity for the current plan — writers set the flag, readers require it; conversion = reader hits / flagsSet; netContribution discounts inverse-read fallback traffic)"

/** 无链树的一行说明（zeroChainPlan；单一来源 = chain-stats.ts） */
export const FLAG_CHAINS_ZERO_LINE = CHAIN_STATS_ZERO_LINE
const ZERO_CHAIN_LINE = FLAG_CHAINS_ZERO_LINE

/**
 * 单条链一行（字段序 = spec 模板；portfolio 增量字段追加在尾部）。
 * 单一来源 = `chain-stats.ts` 的 `renderChainStatsLine`（P3 抽出，供 `# Intent mesh`
 * 段的 chains 子节与 report.md 共用，输出逐字节不变）。
 */
export function formatFlagChainLine(chain: ChainStatsChain): string {
  return renderChainStatsLine(chain)
}

/**
 * 一个证据 run 目录的链报告（装载失败时 `report` 为 null + `error` 说明）。
 * `label` = run 目录 basename（与 reflect 的对手组 label 同源）。
 */
export interface FlagChainsGroup {
  label: string
  report: ChainStatsReport | null
  /** 装载失败原因（降级一行说明；不阻断启动） */
  error?: string
}

/**
 * 报告装配：与 `cli/run-plan-chain-stats.ts` 的 `buildReport` **同口径**
 * （单树 / portfolio 自动分流，计数口径相同，仅静态模型与增量键不同）。
 * 该函数在 CLI 文件里未导出（文件末尾有 top-level main），故此处按同一组合方式
 * 装配——组合层不引入新判据（全部计算仍在 chain-stats.ts 的纯函数里）。
 * P3 起导出（`chainReportOf`）：`cli/mesh-stats-io.ts` 的 `# Intent mesh` 段
 * 需要同一份链子节，避免第三处复制这段组合。
 */
export function chainReportOf(input: ChainStatsRunResult): ChainStatsReport {
  const common = {
    runDir: input.runDir,
    side: input.side,
    traces: input.gameTraces.map((g) => g.entries),
    games: input.gameTraces.length,
    summary: input.summary,
    warnings: input.warnings,
  }
  if (input.mode === "portfolio") {
    return buildChainStatsPortfolioReport({
      ...common,
      trees: input.trees,
      portfolioId: input.portfolioId,
      routing: input.routing,
      unresolvedLayers: input.unresolvedSingles,
    })
  }
  return buildChainStatsReport({ ...common, plan: input.plan })
}

/**
 * 逐组读本侧证据 run 目录 → 链报告（**只读**，不写任何文件）。
 * 任一目录装载失败只记 `error`（该组降级一行），其余组照常渲染——注入段永不阻断启动。
 */
export async function loadFlagChainsGroups(
  groups: readonly { label: string; dir: string }[],
  side: 0 | 1,
): Promise<FlagChainsGroup[]> {
  const out: FlagChainsGroup[] = []
  for (const g of groups) {
    try {
      out.push({ label: g.label, report: chainReportOf(await loadChainStatsRun(g.dir, side)) })
    } catch (e) {
      out.push({ label: g.label, report: null, error: e instanceof Error ? e.message : String(e) })
    }
  }
  return out
}

/** 单组 block：chain 行（或 zeroChainPlan 一行 / 降级一行） */
function groupLines(group: FlagChainsGroup): string[] {
  if (group.report === null) {
    return [`flag chains unavailable for this run directory — ${group.error ?? "load failed"} (mechanical chain readouts skipped; reflection continues without them)`]
  }
  const report = group.report
  if (report.chains.length === 0) return [ZERO_CHAIN_LINE]
  return report.chains.map(formatFlagChainLine)
}

/**
 * 纯函数：链报告组 → `# Flag chains` 段文本（首轮 user 消息注入；无 IO）。
 * 单组 = 无组头；多组 = 逐组 `## Opponent group: <label>`（与 statsText 同形）。
 */
export function formatFlagChainsSection(groups: readonly FlagChainsGroup[]): string {
  const multi = groups.length > 1
  const body: string[] = []
  for (const g of groups) {
    if (multi) body.push(`## Opponent group: ${g.label}`, "")
    body.push(...groupLines(g), "")
  }
  return [SECTION_HEADER, "", ...body.slice(0, -1)].join("\n")
}

/** 段内链总数（console 日志用；portfolio 跨层合并后按链数计） */
export function countFlagChains(groups: readonly FlagChainsGroup[]): number {
  return groups.reduce((s, g) => s + (g.report?.chains.length ?? 0), 0)
}

/** 段内装载失败组数（console 日志用） */
export function countFailedFlagChainGroups(groups: readonly FlagChainsGroup[]): number {
  return groups.filter((g) => g.report === null).length
}
