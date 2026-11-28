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
 * heuristic-leaf — ISMCTS 的**无编码器**叶评估器（HP-ratio 胜率代理）。
 *
 * 血统：从 `src/mcts/cli/run-ismcts-benchmark.ts` 的局部 `hpLeaf` **原样提升**为共享模块
 * （2026-09-30 路线 A P0）：benchmark CLI 改为 import 本模块（行为逐字不变），执行期的
 * 门控搜索（`runtime/plan-oneshot/plan-player-io.ts` 的 `searchGate`）也用它作 P0 叶值。
 *
 * 口径（与提升前逐字一致）：
 * - 对手全灭 ⇒ 1；我方全灭 ⇒ 0；
 * - 否则 = 我方存活角色 HP 之和 /（我方 + 对手存活角色 HP 之和）；分母为 0 ⇒ 0.5；
 * - **不读隐藏信息**（只看 `state` 里双方角色的 `variables.alive/health`，这些在执行期
 *   都是双方可见的公开量；对手手牌/骰面不参与）——这是 P0 门控搜索能放进执行期的前提
 *   （`docs/plans/2026-09-30-route-a-gated-search.md` §与 oracle-free 纪律的关系）。
 *
 * 局限（P0 显式声明，不修）：纯 HP 代理对"充能进度 / 手牌资源 / 骰子"无感，因此它评的是
 * "这一拍之后谁的血更厚"，不是长期胜率；neural leaf（`createNeuralLeafEvaluator`）与树蒸馏
 * 是后续项（设计文档 §风险与后续）。
 */

import type { GameState } from "@gi-tcg/core"
import type { LeafEvaluator } from "./ismcts.js"

/** HP-ratio 胜率叶值（无编码器；用于隔离 harness 与编码器质量） */
export const hpLeaf: LeafEvaluator = (state: GameState, who: 0 | 1): number => {
  const me = state.players[who]
  const opp = state.players[(1 - who) as 0 | 1]
  const aliveOpp = opp.characters.filter((c) => c.variables.alive).length
  if (aliveOpp === 0) return 1
  const aliveMe = me.characters.filter((c) => c.variables.alive).length
  if (aliveMe === 0) return 0
  const sum = (p: typeof me): number =>
    p.characters.reduce((s, c) => s + (c.variables.alive ? (c.variables.health ?? 0) : 0), 0)
  const total = sum(me) + sum(opp)
  return total > 0 ? sum(me) / total : 0.5
}
