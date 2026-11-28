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
 * intent-mesh-section — reflect 首轮 user 消息的 `# Intent mesh` 注入段
 * （设计 §7.1：把 `# Flag chains` 段**泛化**为意图网证据段；P3 交付物 ②）。
 *
 * 泛化做法（**保留而非重写**）：旗标链读数作为子节 `chains:` **逐字段不变**——链行由
 * `cli/flag-chains-section.ts` 的 `formatFlagChainLine` 渲染（单一来源 =
 * `chain-stats.ts` 的 `renderChainStatsLine`），零链时仍是同一行 zeroChainPlan 说明，
 * 装载失败的降级行也沿用其措辞。新增的是意图/边维度：
 * - 逐意图一行（kind/entry/entries/actions min-median-max/verdicts s·f·i·cap/局部规则
 *   命中与 thenMiss 三分）；
 * - 逐边一行（fires / fireRate / shadowed(by …)）；
 * - 拓扑一行（unreachable intents / unreachable edges / orphan intents / entry shadowed）；
 * - **可 patch 目标一行**（P3.5：`patchable: intents […] via revise_intent/remove_intent …`，
 *   紧跟拓扑行——把动作空间显式落在证据点上；零意图/portfolio 态不出，判据与渲染同源于
 *   `mesh-stats.ts` 的 `meshPatchableLine`）；
 * - 零态一行（无意图层）/ 降级一行（装载失败，不阻断 reflect）。
 *
 * **单一实现**：段内每行都由 `mesh-stats.ts` 的渲染函数产出（与 `plan:mesh-stats` 的
 * report.md 逐字段同源），本模块只负责「组装配 + 组头 + 段标题」——与
 * `flag-chains-section.ts` 同分工（组合层不引入新判据）。
 *
 * 与 `# Flag chains` 同通道：纯机械、零网络、不跑 CLI 子进程、不占模块预算、不落模块
 * kind；位置也相同（紧随 `# Repetition stats`，压缩控制臂 off 时紧随 `# Card-face checks`）。
 */

import { stat } from "node:fs/promises"
import { join } from "node:path"
import {
  MESH_SCRIPTS_HEADER,
  meshDegradedLine,
  meshReportLines,
  meshScriptLines,
  type MeshStatsRunReport,
} from "../mesh-stats.js"
import { CHAIN_STATS_ZERO_LINE } from "../chain-stats.js"
import { formatFlagChainLine } from "./flag-chains-section.js"
import { buildMeshReportOf, loadMeshStatsRun } from "./mesh-stats-io.js"

/** 段首行（口径自描述） */
const SECTION_HEADER = "# Intent mesh (mechanical; per-intent and per-edge readouts for the current plan — entries/actions/verdicts come from the intent trace keys, local rules from intent:<id>:global:<p>; the trailing chains: subsection keeps the flag-chain readouts of the former \"# Flag chains\" section unchanged)"

/** 一个证据 run 目录的 mesh 报告（装载失败时 `report` 为 null + `error` 说明） */
export interface IntentMeshGroup {
  label: string
  report: MeshStatsRunReport | null
  /** 装载失败原文（loader 的中文诊断；**只进 console/程序化消费**，不进段文本） */
  error?: string
  /** 装载失败的英文归类原因（进段文本；见 `degradeReasonOf`） */
  degradedReason?: string
}

/**
 * 逐组读本侧证据 run 目录 → mesh 报告（**只读**，不写任何文件）。
 * 任一目录装载失败只记 `error`（该组降级一行），其余组照常渲染——注入段永不阻断启动。
 * 内部装载 = `mesh-stats-io`（复用 chain-stats-io 的 run 目录解析）+ `chain-stats`
 * 报告模型（chains 子节），与 `plan:mesh-stats` CLI **同一装配点**。
 *
 * **prompt 英文纪律**：装载失败时 loader 抛出的原文（中文诊断，如「run 目录缺
 * plan.side0.json」）只留在 `error` 字段（console 日志与程序化消费用），**不进段文本**；
 * 段内渲染的是 `degradeReasonOf` 机械分类出的英文原因（按 run 目录实况判定缺哪个文件）。
 */
export async function loadIntentMeshGroups(
  groups: readonly { label: string; dir: string }[],
  side: 0 | 1,
): Promise<IntentMeshGroup[]> {
  const out: IntentMeshGroup[] = []
  for (const g of groups) {
    try {
      out.push({ label: g.label, report: buildMeshReportOf(await loadMeshStatsRun(g.dir, side)) })
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      out.push({ label: g.label, report: null, error, degradedReason: await degradeReasonOf(g.dir, side, error) })
    }
  }
  return out
}

/** run 目录实况 → 英文降级原因（段文本恒英文；loader 的中文原文只进 `error`） */
async function degradeReasonOf(dir: string, side: 0 | 1, error: string): Promise<string> {
  const planName = `plan.side${side}.json`
  const sidecarName = `portfolio.side${side}.json`
  const hasPlan = await fileExists(join(dir, planName))
  const hasSidecar = await fileExists(join(dir, sidecarName))
  if (hasSidecar) {
    return `portfolio run directory (${sidecarName} present) whose general tree could not be resolved (${planName} missing or unreadable)`
  }
  if (hasPlan) return `${planName} exists but is not loadable as a plan:batch archived plan`
  // 目录不存在 / 无 plan 文件：最常见形态（旧 run 目录或拼错路径）
  return /ENOENT|no such file|缺/.test(error) || !error
    ? `no ${planName} in this run directory (not a plan:batch product?)`
    : `run directory could not be loaded as a plan:batch product (no ${planName})`
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * 单组 block：意图/边/拓扑/**可 patch 目标**行 + `chains:` 子节 + `scripts:` 子节
 * （`meshReportLines` 已含两个子节之外的段行，patchable 行亦在其内——同一
 * `meshPatchableLine` 判据），故这里只加两个子节标题。
 * `scripts:` 子节（方案 B P2）= 逐意图/逐步一行（行渲染单一来源 = `mesh-stats.ts` 的
 * `meshScriptLines` / `formatMeshScriptLine`，标题 = `MESH_SCRIPTS_HEADER`）；
 * **无脚本数据时整体省略**（行数组为空 ⇒ 连标题都不出）⇒ 段文本与 P1 逐字节相同。
 * 装载失败 = **一行降级说明**（连 chains/scripts 子节一起缺席——同源于该 run 目录的装载）。
 */
function groupLines(group: IntentMeshGroup): string[] {
  if (group.report === null) {
    return [meshDegradedLine(group.degradedReason ?? "the run directory could not be loaded as a plan:batch product")]
  }
  const scriptLines = meshScriptLines(group.report.trace)
  return [
    ...meshReportLines(group.report),
    "",
    "chains:",
    ...chainSubsectionLines(group.report),
    ...(scriptLines.length === 0 ? [] : ["", MESH_SCRIPTS_HEADER, ...scriptLines]),
  ]
}

/** chains 子节 = 链行（或 zeroChainPlan 一行）——单一来源 = chain-stats 的行渲染器 */
function chainSubsectionLines(report: MeshStatsRunReport): string[] {
  return report.chains.chains.length === 0 ? [CHAIN_STATS_ZERO_LINE] : report.chains.chains.map(formatFlagChainLine)
}

/**
 * 纯函数：mesh 报告组 → `# Intent mesh` 段文本（首轮 user 消息注入；无 IO）。
 * 单组 = 无组头；多组 = 逐组 `## Opponent group: <label>`（与 Flag chains / statsText 同形）。
 */
export function formatIntentMeshSection(groups: readonly IntentMeshGroup[]): string {
  const multi = groups.length > 1
  const body: string[] = []
  for (const g of groups) {
    if (multi) body.push(`## Opponent group: ${g.label}`, "")
    body.push(...groupLines(g), "")
  }
  return [SECTION_HEADER, "", ...body.slice(0, -1)].join("\n")
}

/** 段内意图数（console 日志用；portfolio 为各层求和） */
export function countMeshIntents(groups: readonly IntentMeshGroup[]): number {
  return groups.reduce((s, g) => s + (g.report?.counters.intents ?? 0), 0)
}

/** 段内声明边数 */
export function countMeshEdges(groups: readonly IntentMeshGroup[]): number {
  return groups.reduce((s, g) => s + (g.report?.counters.intentEdges ?? 0), 0)
}

/** 段内被触发的边数（fires > 0；portfolio 求和） */
export function countMeshFiredEdges(groups: readonly IntentMeshGroup[]): number {
  return groups.reduce(
    (s, g) => s + (g.report === null ? 0 : g.report.trace.edges.filter((e) => e.fires > 0).length),
    0,
  )
}

/** 段内零意图组数（zeroIntentPlans 的产物腿） */
export function countZeroIntentGroups(groups: readonly IntentMeshGroup[]): number {
  return groups.filter((g) => g.report !== null && g.report.static.zeroIntent).length
}

/** 段内装载失败组数（console 日志用） */
export function countFailedMeshGroups(groups: readonly IntentMeshGroup[]): number {
  return groups.filter((g) => g.report === null).length
}
