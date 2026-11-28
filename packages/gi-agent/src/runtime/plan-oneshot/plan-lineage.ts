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
 * plan-lineage — 计划修订谱系的**双字段口径**（2026-10-26，修正 ANALYSIS D10）。
 *
 * 背景（`output/portfolio-repair-20261026/ANALYSIS.md` §5.5 / D10）：多轮 reflect patch 的
 * 真实链条是 A（r0，已落盘）→ B / C（中间工作树，**没有任何文件**承载）→ D（r1，已落盘）。
 * 旧口径只有 `parentPlanId` 一个字段，且 portfolio 路径把它写成「该层旧工作树」的 planId
 * ⇒ `D.parentPlanId = C`，而 C 只出现在 transcript / patch feedback 里；沿 parentPlanId
 * 走一跳就断了「上一代到底是哪棵树」。
 *
 * 现在的口径（**两个字段，各管一件事**）：
 * - `parentPlanId` 恒指**上一代已发布计划**（有文件承载的那代；首代起草为 `null`）；
 * - `derivedFromPlanId`（增量可选）指**最终定稿前的直接工作树**——本 run 里内容真正
 *   从哪棵树合并出来的。该树通常**没有文件**，只存在于内存与 transcript / patch 记录的
 *   `planId=` 读数里；没有中间修订（单轮直接修订 / 首代起草）时**省略该键**。
 *
 * 因此跨代链的恢复方式是两跳而不是一跳：
 *   `plan.parentPlanId` → 上代**文件**（可继续走它的 parentPlanId）；
 *   `plan.derivedFromPlanId` → 本代定稿前的中间树（无文件；只在 transcript 里可对上号）。
 * 完整 patch 过程仍由 transcript / patch / attempt 记录承担——**不要求**把每个中间树
 * 当发布物落地保存。
 *
 * 与内容寻址的关系（硬约束）：`parentPlanId` / `derivedFromPlanId` / `planId` /
 * `createdAt` / `sampling` 都是**生成侧谱系/元数据**，不进 `computePlanId`（H12 口径），
 * 故本模块写谱系字段**不改变** planId；planId 只由行为内容决定。
 *
 * 一致行为清单（reflect 收尾入口 = `applyReflectLineage`；author / compose 首代入口 =
 * `applyFirstGenerationLineage`）：
 * - 首代（author / compose，无同层上代）：`parentPlanId = null`，无 `derivedFromPlanId`；
 *   模型在 draft/final 里自写的两个键一律清除（General→Single 的跨层关系不进谱系字段）；
 * - 单轮直接修订（工作树就是上代文件）：`parentPlanId = 上代 planId`，无 derivedFrom；
 * - 多轮修订（工作树是无文件的中间树）：`parentPlanId = 上代 planId`，
 *   `derivedFromPlanId = 中间树 planId`；
 * - 零内容修订（落盘内容与上代**逐内容相同** ⇒ planId 相同）：**继承**上代谱系，
 *   不写「指向自己」的父链（旧口径在 reflect 无修订时会产生 self-parent，下称自指）；
 * - legacy 产物兼容：上代文件若带自指（`parentPlanId === planId`，旧口径遗留），
 *   继承时归一为 `null`（自指不可能是「上一代」）；**不改写**任何既有文件；
 * - 未触及的层（portfolio 的 Single）：调用方**不重写**它的谱系（见 run-plan-reflect 的
 *   `touchedLayers` 分支）——文件原样写回。
 */

import type { GamePlanV1 } from "./game-plan-v1.js"
import type { AnyGamePlanV1V2 } from "./game-plan-v2.js"
import { computePlanId } from "./validate.js"

/**
 * 谱系树的**只读投影**（本模块只读这三个键做决策；完整 GamePlanV1 结构兼容）。
 *
 * `derivedFromPlanId` 用 `string | null | undefined` 三态：`undefined` = 旧产物（无该键，
 * 读侧按「无中间修订」），`null` = 显式无（本模块从不写 `null`，写侧只用「省略」或字符串）。
 */
export type PlanLineageTree = Pick<GamePlanV1, "planId" | "parentPlanId"> & {
  derivedFromPlanId?: string | null
}

/**
 * 谱系锚点：**上一代已发布计划** + 本 run 的**直接工作树**。
 *
 * - `publishedPlan`：装载自文件的上一代层树（portfolio 取 manifest 的 planRef，单树取
 *   `--plan`）；`null` = 首代起草；
 * - `workingTreePlanId`：本次定稿所依据的直接工作树 planId（reflect 里 = 最后一次
 *   patch/全量稿合并前的 `workingPlan.planId` / `workingPortfolio.<层>.planId`）；
 *   缺省 = 与上代相同（单轮直接修订）。
 */
export interface PlanLineageAnchor {
  publishedPlan: PlanLineageTree | null
  workingTreePlanId?: string | null
}

/** 落盘树上的谱系字段（`derivedFromPlanId` 省略 ⇔ 无中间修订） */
export interface PlanLineageFields {
  parentPlanId: string | null
  derivedFromPlanId?: string
}

/**
 * 谱系判定（纯函数；`applyPlanLineage` 的输入来源）。
 *
 * `producedPlanId` = 待落盘树的**内容寻址** planId（`computePlanId` 结果）。传 null 表示
 * 「还不知道/不关心内容是否变化」⇒ 按「有修订」处理；`applyReflectLineage` 总是先算
 * planId 再判定，故零内容修订的继承腿只在真实收尾路径生效。
 */
export function planLineageOf(
  anchor: PlanLineageAnchor,
  producedPlanId: string | null = null,
): PlanLineageFields {
  const published = anchor.publishedPlan
  if (published === null) {
    // 首代起草：没有上一代，也没有可记录的直接来源
    return { parentPlanId: null }
  }
  if (producedPlanId !== null && producedPlanId === published.planId) {
    // 零内容修订：本代落盘内容与上一代**逐内容相同**（planId 只由内容决定）⇒ 这不是
    // 新的一代，继承上代谱系即可。若硬写 parentPlanId = published.planId，就会得到
    // 「自己指向自己」的链（旧口径在 reflect 无修订时就是这样），跨代走查会原地打转。
    // legacy 兼容：上代自带自指（旧口径遗留的 parentPlanId === planId）⇒ 归一为 null。
    const inheritedParent = published.parentPlanId === published.planId ? null : published.parentPlanId
    const inheritedDerived = published.derivedFromPlanId
    const keepDerived = inheritedDerived !== undefined && inheritedDerived !== null
      && inheritedDerived !== inheritedParent
      && inheritedDerived !== published.planId
    return {
      parentPlanId: inheritedParent,
      ...(keepDerived ? { derivedFromPlanId: inheritedDerived as string } : {}),
    }
  }
  const workingTree = anchor.workingTreePlanId ?? published.planId
  // 直接工作树与最终树内容相同（例如 route_switch 后未再 patch）时，二者 planId 相同。
  // 此时省略 derivedFromPlanId：它若等于最终 planId，会把谱系写成自指。
  return workingTree !== published.planId && workingTree !== producedPlanId
    ? { parentPlanId: published.planId, derivedFromPlanId: workingTree }
    : { parentPlanId: published.planId }
}

/**
 * 把谱系字段写进树（就地；只动这两个键）。
 *
 * `derivedFromPlanId` **按判定结果显式删除**：LLM 的全量稿可能自带该键（模型偶尔抄回
 * 系统字段），而它是系统托管字段——不能让它冒充真谱系。删除语义 = 无中间修订。
 */
export function applyPlanLineage<T extends { parentPlanId: string | null; derivedFromPlanId?: string | null }>(
  plan: T,
  lineage: PlanLineageFields,
): T {
  plan.parentPlanId = lineage.parentPlanId
  if (lineage.derivedFromPlanId !== undefined) plan.derivedFromPlanId = lineage.derivedFromPlanId
  else delete plan.derivedFromPlanId
  return plan
}

/**
 * **首代谱系**（author / compose 写第一代产物时的唯一入口）：该层树没有上一代已发布计划，
 * 也没有定稿前的中间工作树，因此 `parentPlanId = null` 且 `derivedFromPlanId` 省略。
 *
 * 必须显式调用而不是"缺键才补 null"：模型的 draft/final 可能自写这两个字段（例如把
 * 注入的 General 全文里的 planId 抄成 Single 的父链，或凭空写一个 derivedFromPlanId），
 * 不接管就会把模型偶发值当谱系。General 与 Single 之间的跨层生成关系由 portfolio 的
 * `generalId` / routing / manifest 表达，不写进这两个字段。
 */
export function applyFirstGenerationLineage<T extends { parentPlanId: string | null; derivedFromPlanId?: string | null }>(
  plan: T,
): T {
  return applyPlanLineage(plan, { parentPlanId: null })
}

/**
 * reflect 收尾的**唯一谱系入口**：按已定型内容重算 planId，再写谱系字段。
 *
 * 调用序（`run-plan-reflect.finalizeMerged`）：内容收尾（predictions / auto-repair /
 * sampling / context 接管）→ **本函数**。planId 与谱系字段都退出内容寻址，故「先算
 * planId 再写字段」不会让文件内 planId 与内容失配；反之把谱系字段留在哈希里才是错的
 * （同内容不同代会被当成不同树）。
 */
export function applyReflectLineage<T extends AnyGamePlanV1V2>(
  plan: T,
  anchor: PlanLineageAnchor,
): T {
  plan.planId = computePlanId(plan)
  applyPlanLineage(plan, planLineageOf(anchor, plan.planId))
  return plan
}
