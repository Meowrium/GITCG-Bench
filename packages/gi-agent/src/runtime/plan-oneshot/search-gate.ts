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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * search-gate — 路线 A（门控搜索）P0 的**触发判据**（纯函数；执行编排在 plan-player-io）。
 *
 * 设计文档：`docs/plans/2026-09-30-route-a-gated-search.md`。
 * 动机（一段话）：方案 B 的终审结论是"表达力不是瓶颈、可达性与取舍才是"（`output/option-seq-probe-20260930/REPORT.md`）
 * ⇒ 路线 A 不改 schema、不依赖 LLM 写任何新东西：决策树仍是主干，**执行期**在少数高风险
 * 决策点调引擎精确 ISMCTS，搜索结果接管该点。
 *
 * P0 触发集（每条**独立开关**，默认 ①②④ 开、③ 关）：
 * 
 * | 键 | 触发条件 | 为什么 |
 * |---|---|---|
 * | `lethal_line` | 任一合法候选的 preview 能斩杀对手出战角色（`previewKillsOpponent` 口径） | 有斩杀线时"选哪一拍兑现/怎么排序"值得精确展开；树只能做启发式打分 |
 * | `under_threat` | `opp.threat.lethal === true`（`threat.ts` 读数） | 生死抉择：该换人/该收/该拼，树的条件覆盖不全 |
 * | `end_decision` | 候选含 `declareEnd` 且 `round >= 2` | 回合结束节奏点（先手/后手权交换的代价最大）——**默认关**：触发面最大 |
 * | `tree_fallback` | 规则链全未命中（树没有意见） | 树没意见时搜索的边际价值最高（也是 P0 最容易看到增益的点） |
 *
 * 纪律：
 * - **只对 `method === "action"`**（`opening` 四类决策点与 `selectCard` 不触发，与 `script` 同口径）；
 * - **零副作用纯函数**：给一组事实，返回 `{fire, reasons}`；执行编排、异常兜底、trace 落键
 *   全在 `plan-player-io.ts`（never-throw 总原则不变：搜索任何异常/超时 ⇒ 树的选择照常执行）；
 * - **缺省关**（`enabled: false`）：未开启时执行期一个字节都不多写（trace 逐字节不变）。
 */

import type { IsmctsConfig } from "../../mcts/ismcts.js"

/** 四条触发开关（键名即 trace `search.gate` 里的理由字符串） */
export interface SearchGateTriggers {
  lethal_line: boolean
  under_threat: boolean
  end_decision: boolean
  tree_fallback: boolean
}

/**
 * P0 默认触发集：①②④ 开、③ 关。
 * ③（`end_decision`）触发面最大（几乎每个回合末的决策点都含 declareEnd 候选）⇒ 先保守关闭，
 * 待叠加臂读数出来再单独开。
 */
export const DEFAULT_SEARCH_GATE_TRIGGERS: SearchGateTriggers = {
  lethal_line: true,
  under_threat: true,
  end_decision: false,
  tree_fallback: true,
}

/**
 * 门控搜索配置（`PlanBatchConfig.searchGate`；**缺省关**）。
 * 全部键可选，未给即取本模块缺省（`{ enabled: false, triggers: DEFAULT_…, ismcts: P0 子集 }`）。
 */
export interface SearchGateConfig {
  /** 总开关；缺省 **false**（实验经 config 文件显式打开） */
  enabled?: boolean
  /** 逐条触发开关（缺省 = `DEFAULT_SEARCH_GATE_TRIGGERS`；给出的键覆盖对应项） */
  triggers?: Partial<SearchGateTriggers>
  /** ISMCTS 配置子集（缺省 = P0 口径：determinizations 8 / simulations 64 / timeBudgetMs 250） */
  ismcts?: Partial<IsmctsConfig>
  /**
   * 固定搜索 seed（缺省 = 使用本局 `deriveGameSeeds(rawSeed).seeds.search` 派生值，
   * 由 `PlanPlayerIO` 的 `searchSeed` 选项传入；未传时从 `trace.seed` 的 `search`
   * 域派生）。搜索随机源与骰流完全分离：**不再读取 `GameState.iterators.random`**。
   * 显式给出时**每个决策点 +1**，与 benchmark 的 `decisionSeed++` 同法。
   */
  seed?: number
}

/** P0 的 ISMCTS 子集（K=8 / N=64 / 250ms；其余项沿用 `DEFAULT_ISMCTS_CONFIG`） */
export const DEFAULT_SEARCH_ISMCTS: Partial<IsmctsConfig> = {
  determinizations: 8,
  simulations: 64,
  timeBudgetMs: 250,
}

export interface ResolvedSearchGateConfig {
  enabled: boolean
  triggers: SearchGateTriggers
  ismcts: Partial<IsmctsConfig>
  seed?: number
}

/** 配置 → 生效配置（缺省全给；纯函数，不校验类型——非法值由 config 层 fail-fast） */
export function resolveSearchGateConfig(config?: SearchGateConfig): ResolvedSearchGateConfig {
  return {
    enabled: config?.enabled === true,
    triggers: { ...DEFAULT_SEARCH_GATE_TRIGGERS, ...(config?.triggers ?? {}) },
    ismcts: { ...DEFAULT_SEARCH_ISMCTS, ...(config?.ismcts ?? {}) },
    ...(config?.seed !== undefined ? { seed: config.seed } : {}),
  }
}

/** 触发判据的输入事实（全部由执行期就地算出；本函数不做任何 IO/求值） */
export interface SearchGateInput {
  /** 决策方法（`"action"` 之外一律不触发） */
  method: string
  /** 当前回合数（`end_decision` 的 `round >= 2` 闸） */
  round: number
  /** 候选里是否有 `declareEnd`（`then`/RPC action_case 口径） */
  hasDeclareEndCandidate: boolean
  /** 任一合法候选的 preview 能斩杀对手出战角色（`previewKillsOpponent`） */
  lethalAvailable: boolean
  /** `opp.threat.lethal === true`（`threatSnapshot()` 的读数；缺读数 = false） */
  underThreat: boolean
  /** 规则链全未命中（树没有意见） */
  treeFallback: boolean
}

/**
 * 纯函数：给定事实与开关，返回是否触发 + 触发的理由（= 命中的开关名，按 `triggers` 的
 * 固定键序输出，便于 trace 对账）。
 *
 * 注意：`reasons` 里出现的**只是被命中的开关**，不是"搜索最终是否执行"——执行还要看
 * 内部 `GameState` 是否可得、搜索是否报错（那些走 trace note，不改本判据）。
 */
export function shouldTriggerSearch(
  input: SearchGateInput,
  triggers: SearchGateTriggers = DEFAULT_SEARCH_GATE_TRIGGERS,
): { fire: boolean; reasons: string[] } {
  const reasons: string[] = []
  // 覆盖面纪律：非 action 决策点（opening 四类 / selectCard）一律不触发
  if (input.method !== "action") return { fire: false, reasons }
  if (triggers.lethal_line && input.lethalAvailable) reasons.push("lethal_line")
  if (triggers.under_threat && input.underThreat) reasons.push("under_threat")
  if (triggers.end_decision && input.hasDeclareEndCandidate && input.round >= 2) reasons.push("end_decision")
  if (triggers.tree_fallback && input.treeFallback) reasons.push("tree_fallback")
  return { fire: reasons.length > 0, reasons }
}
