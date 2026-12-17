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
 * ③ 弃牌自相残杀 —— **patch 合并路径**的回注闸（2026-10-10 修复批 fix3b）。
 *
 * 动机（`output/l1-integration-battles-20261010/round2/RUN-LOG-ROUND2.md` §7.3）：③ 的
 * `checkDiscardBurn` 原本只接在**全量稿 / final 载荷**路径（`run-plan-reflect.ts` 的
 * `check` 回调 + one-shot 修复环），**patch 合并路径（`applyPatchCmd`）没有**。真机实测
 * （round2 `reflect-r1`）：base 树风险 0，模型 turn1 的 patch 删掉 `duplicates_only` 后
 * **自己引入 13 条风险**（turn2 后 12 / turn3 后 9），而唯一一次载荷检查落在 turn4 的
 * **裸 final**（`--turns 4` 的最后一轮 ⇒ `pos.remaining = 0`）⇒ 回注判据不成立、
 * `burnRetries = 0`；随后 20 局里这 9 个 defId 被实跑烧掉 **17 次**，全程无人回注。
 *
 * 本模块把「合并**成功后**的工作树」也纳入同一判据（`checkDiscardBurn` + 独立预算
 * `DISCARD_BURN_RETRY_BUDGET` + `shouldFeedBackDiscardBurn` + `pos.remaining > 0`）；
 * 命中 ⇒ 产出**回注行**，由 `agent-loop` 的 patch feedback 通道送回模型
 * （`PatchApplyResult.advisoryIssues`；渲染见 `agent-loop.ts` 的 patch 分支）。
 *
 * 与落盘点的分工（两臂互不替代）：
 * - 本闸 = **回注臂**：只在"还有下一次机会（`pos.remaining > 0`）且独立预算未尽"时回注；
 * - `markDiscardBurnRisk`（`run-plan-reflect.ts` / `plan-landing.ts`）= **留痕臂**：
 *   落盘前对最终树重算差集，命中即写 `sampling.discardBurnRisk` + 中文警告行。
 *
 * **不阻断 patch 流程**：ops 此刻已经合并进工作树，回滚比带风险前进更坏（模型下一轮
 * 还能改；把已接受的操作改判成"未应用"则是假账，还会打乱 `appliedPatchOps` 的记账）。
 * 因此本闸只产出 advisory 文本、不改 `ok`；修不掉时由落盘点留痕兜住（与 ③ 原有的
 * "预算耗尽 ⇒ 一律放行落盘 + 留痕"同一条纪律：lint 全家绝不阻断产物）。
 *
 * **零行为差**：无风险 / 已无下一次机会 / 独立预算已用尽 ⇒ `advisory` 为空数组、
 * `used` 原值返回 ⇒ `agent-loop` 的 merge feedback **逐字节不变**。
 */

import { checkDiscardBurn, shouldFeedBackDiscardBurn, DISCARD_BURN_RETRY_BUDGET, type DiscardBurnCheck, type PlanLintContext } from "../fields-lint.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { AgentLoopTurnPosition } from "./agent-loop.js"

/** 被判定的工作树（portfolio 形态逐层一棵；单树一棵、`label` 省略） */
export interface PatchBurnTree {
  plan: GamePlanV1
  /**
   * 回注行的层前缀（portfolio 用 `general` / `single:<label>`，与 merge 期 lint 的行前缀
   * 同形）；单树省略 = 空串 ⇒ 回注行逐字节等于 `checkDiscardBurn(...).issues`。
   */
  label?: string
}

export interface PatchBurnGateInput {
  trees: readonly PatchBurnTree[]
  /** 判定上下文（与合并期 `lintPlan` 同一份 `lintCtx`；缺省 = 无卡面标签面，判据内核不变） */
  ctx?: PlanLintContext
  /** `agent-loop` 的本轮位置读数（③ 判据：`remaining > 0` 才回注；缺省 = 无读数 = 按最后一轮处理） */
  pos?: AgentLoopTurnPosition
  /** 本 run 已用掉的独立回注次数（预算 = `DISCARD_BURN_RETRY_BUDGET`，不占 lint / finalGate 预算） */
  used: number
  /** 可选独立预算覆写（默认 `DISCARD_BURN_RETRY_BUDGET`） */
  budget?: number
}

export interface PatchBurnGateResult {
  /** 回注给模型的行（空 = 不回注 ⇒ 调用方必须逐字节保持原 merge feedback） */
  advisory: string[]
  /** 消耗后的独立预算计数（未回注 = 入参原值） */
  used: number
  /** 本次判定的风险 defId 并集（升序去重；不回注时仍然给出，供日志 / 取证） */
  defIds: number[]
  /** 逐层明细（`label` + 该层判定结果；未命中的层同样是空 check） */
  byTree: Array<{ label: string; check: DiscardBurnCheck }>
  /** 命中且回注时的一行 console 文案（未回注 = null） */
  log: string | null
}

/**
 * patch 合并成功后的 ③ 回注判定（纯函数，无副作用、无 console；状态由调用方持有）。
 *
 * 判据（与落盘点 / 载荷点**同口径**，不另写一套语义）：
 * 1. 差集非空（`checkDiscardBurn().defIds.length > 0`，逐层取并集）；
 * 2. 独立预算未尽（`shouldFeedBackDiscardBurn`，预算 = `DISCARD_BURN_RETRY_BUDGET`）；
 * 3. 还有下一次尝试机会（`pos.remaining > 0`；`pos` 缺省 = 无读数 ⇒ 不回注，绝不饿死产物）。
 *
 * 三条同时成立 ⇒ `advisory` = 逐层回注行、`used` +1（**每轮只耗一次**，与命中几条规则 /
 * 几层无关）；否则 `advisory` 空、`used` 原值。
 */
export function patchBurnGate(input: PatchBurnGateInput): PatchBurnGateResult {
  const byTree = input.trees.map((t) => ({ label: t.label ?? "", check: checkDiscardBurn(t.plan, input.ctx) }))
  const defIds = [...new Set(byTree.flatMap((t) => t.check.defIds))].sort((a, b) => a - b)
  const held: PatchBurnGateResult = { advisory: [], used: input.used, defIds, byTree, log: null }
  if (defIds.length === 0) return held
  // 逐层行前缀（空 label 不加前缀 ⇒ 单树回注行 = checkDiscardBurn 的 issues 原文）
  const merged: DiscardBurnCheck = {
    defIds,
    byRule: byTree.flatMap((t) => t.check.byRule),
    issues: byTree.flatMap((t) => t.check.issues.map((i) => (t.label === "" ? i : `${t.label} ${i}`))),
  }
  const budget = input.budget ?? DISCARD_BURN_RETRY_BUDGET
  if (!shouldFeedBackDiscardBurn(merged, input.used, budget)) return held
  if ((input.pos?.remaining ?? 0) <= 0) return held
  const used = input.used + 1
  return {
    advisory: merged.issues,
    used,
    defIds,
    byTree,
    log: `[reflect] 弃牌自相残杀校验命中 patch 合并后的工作树 ${defIds.length} 个 defId（${defIds.join(", ")}）→ 回注（独立预算 ${used}/${budget}，不占 lint / finalGate 预算；已合并的 ops 不回滚）`,
  }
}
