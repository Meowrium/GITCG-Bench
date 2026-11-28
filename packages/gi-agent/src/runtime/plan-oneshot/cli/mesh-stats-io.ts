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
 * mesh-stats 的 run 目录读取层（与 chain-stats-io.ts 同形态；P3 交付物 ①）。
 *
 * **装载复用而非复制**：run 目录结构解析（`plan.sideN.json` / `portfolio.sideN.json` /
 * `summary*.json` / `game-<NNNN>/plan_trace*.json`、portfolio 的 manifest 引用 + 祖先目录有界
 * 搜索、`unresolvedSingles`、routing 回落）全部走 `chain-stats-io.ts` 的
 * `loadChainStatsRun`——本模块只做两件增量：
 * ① 把**同一次** run 目录装载的链计数视图换成**含 §4.4 意图键**的 mesh 计数视图
 *   （二次读 trace：chain-stats-io 的 `entryToChainCounts` 会丢掉 `intent`/`intentVerdict`；
 *   读失败时按同下标回落链视图 = 意图字段缺席，绝不静默伪造意图数据）；
 * ② 按层组装 mesh 报告的 portfolio 输入（general + 各 single，逐层 planId/planPath/source）。
 *
 * 授权边界：只读 runDir（以及 manifest 引用指向的祖先目录），零网络、零引擎。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { formatRuleKey } from "../rule-key.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import {
  buildMeshStatsPortfolioReport,
  buildMeshStatsRunReport,
  type MeshPlanInput,
  type MeshStatsPortfolioTree,
  type MeshStatsRunReport,
  type MeshTraceEntry,
} from "../mesh-stats.js"
import type {
  ChainStatsReport,
  ChainStatsRouting,
  ChainStatsUnresolvedLayer,
  ChainSummaryLike,
  ChainTraceEntry,
} from "../chain-stats.js"
import { entryToChainCounts, loadChainStatsRun, traceFileNameOf } from "./chain-stats-io.js"
import { chainReportOf } from "./flag-chains-section.js"

/** 单局 trace 的 mesh 计数视图（意图键 + 链计数键） */
export interface MeshStatsGameTrace {
  game: string
  planId: string | null
  entries: MeshTraceEntry[]
}

interface MeshRunCommon {
  runDir: string
  side: 0 | 1
  summary: ChainSummaryLike | null
  gameTraces: MeshStatsGameTrace[]
  warnings: string[]
  /** 链子节（同一 run 目录装载 + chain-stats 报告模型；`# Intent mesh` 段与 CLI 共用） */
  chains: ChainStatsReport
}

export interface MeshStatsRunInput extends MeshRunCommon {
  mode: "single"
  plan: GamePlanV1
  planPath: string
}

export interface MeshStatsPortfolioRunInput extends MeshRunCommon {
  mode: "portfolio"
  /** 归档的 general 树（= `plan.side<N>.json`） */
  plan: GamePlanV1
  planPath: string
  portfolioId: string | null
  routing: ChainStatsRouting
  trees: MeshStatsPortfolioTree[]
  unresolvedSingles: ChainStatsUnresolvedLayer[]
}

export type MeshStatsRunResult = MeshStatsRunInput | MeshStatsPortfolioRunInput

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as T
  } catch {
    return null
  }
}

/** trace 条目 → mesh 计数视图（§4.4 的 `intent` / `intentVerdict` 原样带上；计数口径同链侧） */
export function entryToMeshTrace(e: PlanTraceEntry): MeshTraceEntry {
  const counts: ChainTraceEntry = entryToChainCounts(e)
  return {
    // 归因键**必须带 intentId**：chain-stats-io 的 entryToChainCounts 只拼 layer/layerLabel，
    // 意图局部规则（layer="intent"）会退化成 `intent:?:global:<p>`——mesh 读数按意图归因，
    // 故这里用 trace 的 matchedRule 原样重拼（单一来源仍是 rule-key.ts 的 formatRuleKey）。
    matchedRuleKey: e.matchedRule
      ? formatRuleKey({
        scope: e.matchedRule.scope,
        priority: e.matchedRule.priority,
        phaseId: e.phaseId,
        layer: e.matchedRule.layer,
        layerLabel: e.matchedRule.layerLabel,
        intentId: e.matchedRule.intentId,
      })
      : counts.matchedRuleKey,
    thenMiss: counts.thenMiss,
    thenMissAvailability: counts.thenMissAvailability,
    thenMissPreviewFiltered: counts.thenMissPreviewFiltered,
    // P1-5：disabled 子读透传（缺键 = 旧产物/未细分 ⇒ 不落键）
    ...(counts.thenMissDisabled !== undefined ? { thenMissDisabled: counts.thenMissDisabled } : {}),
    ...(e.intent !== undefined ? { intent: e.intent } : {}),
    ...(e.intentVerdict !== undefined ? { intentVerdict: e.intentVerdict } : {}),
    // 方案 B P2：条目级脚本事件透传（trace 的 `script` 键；旧 trace / 无脚本参与 ⇒ 不落键）。
    // **必须透传**：`scripts:` 子节的逐事件计数（advance/step_miss/checkpoint_fail/abort 与
    // exhausted/restart）全部从该键聚合——漏掉它子节恒空（静默 no-op）。
    ...(e.script !== undefined ? { script: e.script } : {}),
  }
}

/** 链视图 → mesh 视图（二次读失败时的回落：无意图键 ⇒ 意图读数全 0，不伪造） */
function meshTraceFromCounts(e: ChainTraceEntry): MeshTraceEntry {
  return {
    matchedRuleKey: e.matchedRuleKey ?? null,
    thenMiss: e.thenMiss ?? [],
    thenMissAvailability: e.thenMissAvailability ?? [],
    thenMissPreviewFiltered: e.thenMissPreviewFiltered ?? [],
    // P1-5：回落路径同样透传 disabled（链视图缺键 ⇒ 不落键）
    ...(e.thenMissDisabled !== undefined ? { thenMissDisabled: e.thenMissDisabled } : {}),
  }
}

/**
 * 读 run 目录 → mesh 计算输入（自动分流，判据同 chain-stats-io）：
 * `portfolio.side<N>.json` 存在 → portfolio；否则单树（v1 路径）。
 */
export async function loadMeshStatsRun(runDirArg: string, side: 0 | 1): Promise<MeshStatsRunResult> {
  const base = await loadChainStatsRun(runDirArg, side)
  const traceName = traceFileNameOf(side)
  const warnings = [...base.warnings]
  let fallbackGames = 0
  const gameTraces: MeshStatsGameTrace[] = []
  for (const g of base.gameTraces) {
    const trace = await readJson<PlanTraceFile>(join(base.runDir, g.game, traceName))
    if (!trace || !Array.isArray(trace.entries)) {
      // chain-stats-io 已为该局记过 warning；这里按同下标回落链视图（意图键缺席是显式的）
      fallbackGames++
      gameTraces.push({ game: g.game, planId: g.planId, entries: g.entries.map(meshTraceFromCounts) })
      continue
    }
    gameTraces.push({ game: g.game, planId: g.planId, entries: trace.entries.map(entryToMeshTrace) })
  }
  if (fallbackGames > 0) {
    warnings.push(`${fallbackGames} 局的 trace 二次读取失败（并发删除/损坏？）：这些局的意图读数缺席（按同下标回落链计数视图，不伪造意图数据）`)
  }
  const chains = chainReportOf(base)
  if (base.mode === "portfolio") {
    return {
      mode: "portfolio",
      runDir: base.runDir,
      side: base.side,
      plan: base.plan,
      planPath: base.planPath,
      portfolioId: base.portfolioId,
      routing: base.routing,
      trees: base.trees.map((t) => ({
        layer: t.layer,
        label: t.label,
        plan: t.plan as unknown as MeshPlanInput,
        planId: t.planId,
        planPath: t.planPath,
        source: t.source,
      })),
      unresolvedSingles: base.unresolvedSingles,
      summary: base.summary,
      gameTraces,
      warnings,
      chains,
    }
  }
  return {
    mode: "single",
    runDir: base.runDir,
    side: base.side,
    plan: base.plan,
    planPath: base.planPath,
    summary: base.summary,
    gameTraces,
    warnings,
    chains,
  }
}

/**
 * run 装载结果 → mesh run 报告。
 *
 * **唯一装配点**：`plan:mesh-stats` CLI 与 reflect 的 `# Intent mesh` 注入段都调用本函数
 * （验收 ① 的「段 ≡ CLI 报告」因此是同一实现的两个出口，而不是两份人工对齐的渲染）。
 * `generatedAt` 只在 CLI 落盘时用（注入段忽略该键）。
 */
export function buildMeshReportOf(input: MeshStatsRunResult): MeshStatsRunReport {
  const traces = input.gameTraces.map((g) => g.entries)
  const common = {
    runDir: input.runDir,
    side: input.side,
    traces,
    games: input.gameTraces.length,
    chains: input.chains,
    warnings: input.warnings,
  }
  if (input.mode === "portfolio") {
    return buildMeshStatsPortfolioReport({
      ...common,
      trees: input.trees,
      portfolioId: input.portfolioId,
      routing: input.routing,
      unresolvedLayers: input.unresolvedSingles,
    })
  }
  return buildMeshStatsRunReport({ ...common, plan: input.plan, planId: input.plan.planId })
}
