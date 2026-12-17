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
 * GamePlanV2 的**只读快照构造**（执行期 / 回放期 / 边界 sidecar 共用同一形态）。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` §6.3。四条硬纪律：
 * 1. **只读**：本文件不调用 `stepIntent` / `resolveScriptSteps` / `noteActionConsumed`，
 *    不写 slot，不改计划；`slot` 是冻结副本，`activeIntent` 是**最小投影**（`{id, hasScript}`）
 *    而不是整份 `PlanIntentV2`——因此既不会把可变计划对象交给求值器，也不需要逐决策点
 *    深拷贝整棵计划（没有不可克隆值风险）；
 * 2. **只反映瞬时状态**：`intent` / `intent-is` 读的是当前指针与 per-entry 计数。
 *    意图若已在回合中段 success / interrupt / fail / max 退出，回合末 slot 不会保留它曾经
 *    活跃的事实——"曾进入""曾完成""曾中断"必须来自 `opening-probe` 或边界 sidecar 的事件
 *    统计，**不得**从本快照反推（因此本文件刻意不提供 `entered` / `completed` 一类字段）；
 * 3. **分层隔离**：层键显式传入（`general` / `single:<label>` / 旧单树空串），
 *    缺省不猜；portfolio 的两层必须各造一份快照，不能用单个 trace 的判定层视图代替另一层；
 * 4. **fail closed**：空 intents / 非法层键 / 畸形 slot / 畸形声明一律 `undefined`，
 *    不给出半份读数、也不伪造默认值。
 */

import type { PlanIntentV2 } from "../game-plan-v2.js"
import type { IntentSlotState } from "../intent-machine.js"
import type { PlanExprLayerKey, PlanIntentExprActive, PlanIntentExprSnapshot } from "./types.js"

/** `createIntentExprSnapshot` 的入参（全部只读） */
export interface PlanIntentSnapshotInput {
  /** 指标所属层：portfolio 的 `general` / `single:<label>`，旧单树空串 */
  layer: PlanExprLayerKey
  /** 该层的当前 slot（**不会被修改**；快照只保留冻结副本） */
  slot: IntentSlotState
  /**
   * 该层的意图声明（`plan.intents`）。
   *
   * 省略 / 空数组 = 该层没有意图网（V1 语义或空 intents 计划）⇒ 返回 `undefined`：
   * 意图节点如实不可读（`intent-context-unavailable`），不伪造空快照。
   */
  intents?: readonly PlanIntentV2[] | null
  /**
   * 当前活跃意图的声明（可选）。
   *
   * 省略时按 `slot.currentIntentId` 在 `intents` 里解析（与 `stepIntent` 的 `byId` 同源）；
   * 给出时以调用方为准（回放 / 边界 sidecar 可能保存了当时的声明）。两者都只读投影。
   */
  activeIntent?: PlanIntentV2 | null
}

/** 层键合法性（"旧单树空串 / general / single:<非空 label>"，其余一律拒收） */
export function isPlanExprLayerKey(value: unknown): value is PlanExprLayerKey {
  if (typeof value !== "string") return false
  if (value === "" || value === "general") return true
  return value.startsWith("single:") && value.length > "single:".length
}

/**
 * 在意图声明里解析当前活跃意图（`null` = 无活跃意图 / 指针指向层内不存在的 id）。
 *
 * 纯函数：不修改 `slot`。指针陈旧（计划被替换）时返回 `null` 而不是顺手自愈 slot——
 * 自愈是 `stepIntent` 的职责，指标求值不得越权改写运行状态。
 */
export function activeIntentOf(
  intents: readonly PlanIntentV2[] | null | undefined,
  currentIntentId: string | null,
): PlanIntentV2 | null {
  if (currentIntentId === null || intents === null || intents === undefined) return null
  for (const intent of intents) {
    if (intent !== null && typeof intent === "object" && intent.id === currentIntentId) return intent
  }
  return null
}

/** slot 结构检查（畸形输入 ⇒ `undefined`，不抛异常、不补默认值） */
function intentSlotCopyOf(slot: IntentSlotState): IntentSlotState | undefined {
  if (slot === null || typeof slot !== "object") return undefined
  const { currentIntentId, actionsSinceEntry, scriptStepIndex, scriptAborted } = slot
  if (currentIntentId !== null && typeof currentIntentId !== "string") return undefined
  if (typeof actionsSinceEntry !== "number" || !Number.isFinite(actionsSinceEntry)) return undefined
  if (typeof scriptStepIndex !== "number" || !Number.isFinite(scriptStepIndex)) return undefined
  if (typeof scriptAborted !== "boolean") return undefined
  return { currentIntentId, actionsSinceEntry, scriptStepIndex, scriptAborted }
}

/**
 * 活跃意图声明 → **最小投影**（`{id, hasScript}`），并冻结。
 *
 * `hasScript` = 声明了 `script` 且 `steps` 是数组（**只看声明**，不看游标、不推断跑没跑过）。
 * 声明形态畸形（无 `id` 字符串）⇒ `null`：宁可"没有活跃声明"，也不把畸形对象带进快照。
 */
function activeIntentProjectionOf(activeIntent: PlanIntentV2 | null | undefined): PlanIntentExprActive | null {
  if (activeIntent === null || activeIntent === undefined || typeof activeIntent !== "object") return null
  const id = (activeIntent as { readonly id?: unknown }).id
  if (typeof id !== "string") return null
  const script = (activeIntent as { readonly script?: unknown }).script
  const hasScript =
    script !== null
    && script !== undefined
    && typeof script === "object"
    && Array.isArray((script as { readonly steps?: unknown }).steps)
  return Object.freeze({ id, hasScript })
}

/**
 * 构造某一层的只读快照。
 *
 * 返回 `undefined` 的情形（都对应"本层没有可读的 V2 上下文"）：层键非法；`intents`
 * 省略 / 空数组；slot 结构畸形。
 *
 * 成功时返回**冻结**对象：`slot` 是原 slot 的冻结副本，`activeIntent` 是冻结的最小投影
 * （`{id, hasScript}`）。调用方与求值器都拿不到任何能改写运行状态或计划对象的引用。
 */
export function createIntentExprSnapshot(input: PlanIntentSnapshotInput): PlanIntentExprSnapshot | undefined {
  if (input === null || input === undefined || typeof input !== "object") return undefined
  const { layer, intents } = input
  if (!isPlanExprLayerKey(layer)) return undefined
  if (intents === null || intents === undefined || intents.length === 0) return undefined
  const slot = intentSlotCopyOf(input.slot)
  if (slot === undefined) return undefined
  const declared = input.activeIntent !== undefined ? input.activeIntent : activeIntentOf(intents, slot.currentIntentId)
  return Object.freeze({
    layer,
    slot: Object.freeze(slot),
    activeIntent: activeIntentProjectionOf(declared),
  })
}

/**
 * 一次性构造同层的**多个**快照（portfolio 的 general + single:<label>）。
 *
 * 返回**冻结数组**（不是运行时可变 Map）：快照集合是只读读数，调用方只能遍历/查找，
 * 不能增删条目。每层唯一；任何一层不可读 ⇒ 整体 `undefined`（宁可整批不可读，也不给出
 * 半层读数——半层读数会被误当成另一层的状态）。
 */
export function createIntentExprSnapshots(
  layers: readonly PlanIntentSnapshotInput[],
): readonly PlanIntentExprSnapshot[] | undefined {
  if (!Array.isArray(layers) || layers.length === 0) return undefined
  const snapshots: PlanIntentExprSnapshot[] = []
  const seen = new Set<PlanExprLayerKey>()
  for (const layer of layers) {
    const snapshot = createIntentExprSnapshot(layer)
    if (snapshot === undefined) return undefined
    if (seen.has(snapshot.layer)) return undefined
    seen.add(snapshot.layer)
    snapshots.push(snapshot)
  }
  return Object.freeze(snapshots)
}
