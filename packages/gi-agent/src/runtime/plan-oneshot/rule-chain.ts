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
 * rule-chain — 两层组合链（D1=A）的唯一构造点：Single 层整体前置 + General 层，
 * 层内 = 命中 phase 规则前置 + global 规则，按（priority，原顺序）稳定排序。
 *
 * plan-player-io（执行期）与 plan-replay（静态回放）各自之前都内联写了这层排序
 * 逻辑，本模块收敛为单一实现，保证两处层主序语义逐字节一致
 * （D1 定稿口径：层主序 single < general；现行条款见
 * docs/records/implemented/feature/2026-10-26-two-layer-symmetric-portfolio-repair.md）。
 *
 * 语义：
 * - 层主序：specs 按调用方传入顺序拼接（组合模式 = [single, general]；
 *   general-only = [general]；旧单树 = [单树]，无层标注）；
 * - 层内排序：命中 phase 的 rules（activePhase 指定）前置到该层 global rules
 *   之前，按（priority，原顺序）稳定排序——同 priority 保原顺序；
 * - activePhase 缺省 = 全部 phases 的规则都进链（静态回放上界口径）；
 *   activePhase = null = 无 phase 规则（执行期该层无命中 phase）；
 * - 每条规则携带所属层下标（layerIndex），调用方据此关联该层的求值上下文
 *   （执行期各层的命中 phaseId 独立判定）。
 *
 * GamePlanV2 intent 层（2026-09-15 P1，设计 §4.2 D)：`spec.localRules` = 该层当前
 * 意图的局部规则链，**整体前置**到该层的 floor 链（phase + global）之前，层主序
 * 不被意图层打断——`chain = [single.local?, ...single.floor, general.local?, ...general.floor]`。
 * 局部块自身按（priority，原顺序）稳定排序（意图内单作用域，§3.2）；**不与 floor
 * 链合并排序**（否则局部低优先级会被全局高优先级插队，破坏 local-first，D-2）。
 * 无意图活跃（localRules 缺省/空）⇒ 输出与旧实现逐字节相同。
 *
 * 方案 B P1（2026-09-30 intent option sequences，设计 §4.2 D / §9 P1）：`spec.scriptSteps`
 * = 该层当前意图脚本的**可用步**（`resolveScriptSteps` 的产物，P1 至多一个），压入该层
 * 局部块的**头** ⇒ 块序 = 脚本步 → 局部规则 → 相位规则 → 全局规则。脚本步的
 * `priority` 承载**步序**（数组下标）而非 first-match 优先级；`scope = "script"` +
 * `layer = "intent"` ⇒ 归因键 `intent:<id>:script:<k>`（rule-key.ts）。缺省/空 ⇒ 输出
 * 与旧实现逐字节相同（无脚本的计划零 delta）。**本模块不做策略判决**：checkpoint 求值
 * 与游标推进在 intent-machine.ts / plan-player-io.ts，这里只做"把步归一化进链头"的结构工作。
 */

import type { DecisionRuleV1, GamePlanPhaseV1, GamePlanV1 } from "./game-plan-v1.js"
import type { ScriptPolicyV2 } from "./game-plan-v2.js"
import type { ScriptStepRef } from "./intent-machine.js"
import type { RuleLayer } from "./rule-key.js"

/**
 * 链构造的计划结构视图：GamePlanV1 与 GamePlanV2 都适配（V2 只是多一个
 * `intents` 键，链构造只读 rules/phases，故不需要知道版本）。
 */
export interface ChainPlanView {
  rules?: DecisionRuleV1[]
  phases?: GamePlanPhaseV1[]
  opening?: GamePlanV1["opening"]
}

/** 链内规则（在 DecisionRuleV1 之上标注 scope/所属层） */
export interface ChainScopedRule extends DecisionRuleV1 {
  scope: "phase" | "global" | "script"
  /** scope === "phase" 时所属层的命中阶段 id */
  phaseId?: string
  /** 层标注；缺省 = 旧单树（键无前缀） */
  layer?: RuleLayer
  /** layer === "single" 时设置（manifest singles[].label） */
  layerLabel?: string
  /**
   * intent 层局部规则所属意图 id（layer === "intent" 时设置，§4.4）：
   * 归因键 = `intent:<intentId>:global:<priority>`。
   */
  intentId?: string
  /**
   * scope === "script" 时设置（方案 B P1）：步序 = `script.steps` 的**数组下标**
   * （归因键尾号 `intent:<intentId>:script:<scriptStep>`，与 `priority` 同值）。
   * 旧条目无此键 ⇒ 消费侧按可选处理。
   */
  scriptStep?: number
  /**
   * scope === "script" 时设置：该步的 `on_step_miss`（缺省 = `abort`，P1 唯一合法值）。
   * 主循环据此决定零命中后的游标处置（§4.2 主循环脚本分支）。
   */
  onStepMiss?: ScriptPolicyV2
}

/** 组合链的一层输入 */
export interface ChainLayerSpec {
  plan: ChainPlanView
  layer?: RuleLayer
  layerLabel?: string
  /**
   * 该层纳入链的 phase 规则来源：
   * - 缺省：全部 phases 的规则（静态回放覆盖上界口径）；
   * - 字符串 phaseId：只取该 phase 的规则（执行期命中 phase）；
   * - null：无 phase 规则（执行期该层无命中 phase）。
   */
  activePhase?: string | null
  /**
   * GamePlanV2：该层当前意图的局部规则链（§4.2 D，**整体前置**到本层 floor 链）。
   * 缺省/空 = 无活跃意图 ⇒ 输出与旧实现逐字节相同。
   */
  localRules?: readonly DecisionRuleV1[]
  /**
   * GamePlanV2 + 方案 B P1：该层当前意图的**脚本步**（§4.2 D，压入该层局部块的头 =
   * 脚本步 > 局部规则 > 相位/全局规则）。缺省/空 = 无脚本或无可用步 ⇒ 输出与旧实现
   * 逐字节相同；`resolveScriptSteps` 在 P1 至多给出一个步（评审修订：checkpoint 通过
   * 即停，不预扫后续步）。
   */
  scriptSteps?: readonly ScriptStepRef[]
  /** localRules / scriptSteps 的所属意图 id（layer === "intent" 标注 + 归因键用） */
  intentId?: string
}

/** combinedChain 的单条输出：规则 + 所属层下标（关联该层求值上下文） */
export interface ChainOrderedRule {
  rule: ChainScopedRule
  layerIndex: number
}

export type InsertBeforeAnchor =
  | { scope: "global"; priority: number }
  | { scope: "phase"; phaseId: string; priority: number }
  | { scope: "intent"; intentId: string; priority: number }

export const INSERT_BEFORE_RE = /^(?:global:\d+(?:\.\d+)?|phase:[A-Za-z0-9_-]+:\d+(?:\.\d+)?|intent:[A-Za-z0-9_-]+:\d+(?:\.\d+)?)$/

/** Parse a Single-layer cross-layer anchor (`"global:<p>"`, `"phase:<id>:<p>"`, or `"intent:<id>:<p>"`). */
export function parseInsertBeforeAnchor(raw: unknown): InsertBeforeAnchor | null {
  if (typeof raw !== "string") return null
  const g = /^global:(\d+(?:\.\d+)?)$/.exec(raw)
  if (g) {
    const priority = Number(g[1])
    return Number.isFinite(priority) ? { scope: "global", priority } : null
  }
  const p = /^phase:([A-Za-z0-9_-]+):(\d+(?:\.\d+)?)$/.exec(raw)
  if (p) {
    const priority = Number(p[2])
    return Number.isFinite(priority) ? { scope: "phase", phaseId: p[1], priority } : null
  }
  const it = /^intent:([A-Za-z0-9_-]+):(\d+(?:\.\d+)?)$/.exec(raw)
  if (it) {
    const priority = Number(it[2])
    return Number.isFinite(priority) ? { scope: "intent", intentId: it[1], priority } : null
  }
  return null
}

/** Find insertion index in General's active intent localRules (`generalHead`) for an intent-anchored Single floor rule. */
function findGeneralIntentAnchorIndex(generalHead: readonly ChainOrderedRule[], intentId: string, priority: number): number | null {
  let firstIdx = -1
  let lastIdx = -1
  let nextIdx = -1
  for (let i = 0; i < generalHead.length; i++) {
    const { rule } = generalHead[i]
    if (rule.layer === "intent" && rule.intentId === intentId && rule.scope === "global") {
      if (firstIdx < 0) firstIdx = i
      lastIdx = i
      if (rule.priority === priority) return i
      if (nextIdx < 0 && rule.priority >= priority) nextIdx = i
    }
  }
  if (firstIdx < 0) return null
  return nextIdx >= 0 ? nextIdx : lastIdx + 1
}

/** Find insertion index in General's floor chain for an anchored Single rule. */
function findGeneralAnchorIndex(generalChain: readonly ChainOrderedRule[], anchor: InsertBeforeAnchor): number | null {
  if (anchor.scope === "global") {
    const exact = generalChain.findIndex(({ rule }) => rule.scope === "global" && rule.priority === anchor.priority)
    if (exact >= 0) return exact
    const next = generalChain.findIndex(({ rule }) => rule.scope === "global" && rule.priority >= anchor.priority)
    return next >= 0 ? next : generalChain.length
  }
  if (anchor.scope !== "phase") return null
  // phase:<pid>:<P>: only active if General has at least one rule of that phase in the current chain
  let firstPhaseIdx = -1
  let lastPhaseIdx = -1
  let nextPhaseIdx = -1
  for (let i = 0; i < generalChain.length; i++) {
    const { rule } = generalChain[i]
    if (rule.scope === "phase" && rule.phaseId === anchor.phaseId) {
      if (firstPhaseIdx < 0) firstPhaseIdx = i
      lastPhaseIdx = i
      if (rule.priority === anchor.priority) return i
      if (nextPhaseIdx < 0 && rule.priority >= anchor.priority) nextPhaseIdx = i
    }
  }
  if (firstPhaseIdx < 0) return null
  return nextPhaseIdx >= 0 ? nextPhaseIdx : lastPhaseIdx + 1
}

/** 组合链构造（D1=A 层主序，见文件头）；与 plan-player-io 组合链同一排序语义 */
export function combinedChain(specs: readonly ChainLayerSpec[]): ChainOrderedRule[] {
  const layerBlocks = specs.map((spec, layerIndex) => {
    const tag = spec.layer === undefined
      ? {}
      : { layer: spec.layer, ...(spec.layerLabel !== undefined ? { layerLabel: spec.layerLabel } : {}) }
    const scriptRules: ChainScopedRule[] = (spec.scriptSteps ?? []).map(({ index, step }) => ({
      priority: index,
      ...(step.checkpoint !== undefined ? { when: step.checkpoint } : {}),
      then: step.then,
      reason: step.reason,
      scope: "script" as const,
      layer: "intent" as const,
      ...(spec.intentId !== undefined ? { intentId: spec.intentId } : {}),
      scriptStep: index,
      ...(step.on_step_miss !== undefined ? { onStepMiss: step.on_step_miss } : {}),
    }))
    const localRules: ChainScopedRule[] = (spec.localRules ?? [])
      .map((r, order) => ({
        rule: {
          ...r,
          scope: "global" as const,
          layer: "intent" as const,
          ...(spec.intentId !== undefined ? { intentId: spec.intentId } : {}),
        },
        order,
      }))
      .sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
      .map((x) => x.rule)
    const phaseRules: ChainScopedRule[] = spec.activePhase === undefined
      ? (spec.plan.phases ?? []).flatMap((p) => (p.rules ?? []).map((r) => ({ ...r, scope: "phase" as const, phaseId: p.phaseId, ...tag })))
      : spec.activePhase === null
        ? []
        : (spec.plan.phases ?? [])
          .filter((p) => p.phaseId === spec.activePhase)
          .flatMap((p) => (p.rules ?? []).map((r) => ({ ...r, scope: "phase" as const, phaseId: p.phaseId, ...tag })))
    const chain: ChainScopedRule[] = [
      ...phaseRules,
      ...(spec.plan.rules ?? []).map((r) => ({ ...r, scope: "global" as const, ...tag })),
    ]
    const floor = chain
      .map((rule, order) => ({ rule, order }))
      .sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
      .map(({ rule }) => ({ rule, layerIndex }))
    const head = [...scriptRules, ...localRules].map((rule) => ({ rule, layerIndex }))
    return { spec, head, floor }
  })

  const singleIdx = layerBlocks.findIndex((b) => b.spec.layer === "single")
  const generalIdx = layerBlocks.findIndex((b) => b.spec.layer === "general")
  const hasAnchoredSingle = singleIdx >= 0 && generalIdx >= 0
    && layerBlocks[singleIdx].floor.some(({ rule }) => rule.insertBefore !== undefined)

  if (!hasAnchoredSingle) {
    const out: ChainOrderedRule[] = []
    for (const block of layerBlocks) {
      out.push(...block.head, ...block.floor)
    }
    return out
  }

  const singleBlock = layerBlocks[singleIdx]
  const generalBlock = layerBlocks[generalIdx]
  const unanchored: ChainOrderedRule[] = []
  const anchored: Array<{ item: ChainOrderedRule; anchor: InsertBeforeAnchor }> = []
  for (const item of singleBlock.floor) {
    const parsed = item.rule.insertBefore !== undefined ? parseInsertBeforeAnchor(item.rule.insertBefore) : null
    if (parsed !== null) {
      anchored.push({ item, anchor: parsed })
    } else {
      unanchored.push(item)
    }
  }
  singleBlock.floor = unanchored

  const floorBuckets = new Map<number, ChainOrderedRule[]>()
  const intentBuckets = new Map<number, ChainOrderedRule[]>()
  for (const { item, anchor } of anchored) {
    if (anchor.scope === "intent") {
      const pos = findGeneralIntentAnchorIndex(generalBlock.head, anchor.intentId, anchor.priority)
      if (pos === null) continue
      const list = intentBuckets.get(pos)
      if (list) list.push(item)
      else intentBuckets.set(pos, [item])
    } else {
      const pos = findGeneralAnchorIndex(generalBlock.floor, anchor)
      if (pos === null) continue
      const list = floorBuckets.get(pos)
      if (list) list.push(item)
      else floorBuckets.set(pos, [item])
    }
  }

  if (intentBuckets.size > 0) {
    const splicedGeneralHead: ChainOrderedRule[] = []
    for (let i = 0; i <= generalBlock.head.length; i++) {
      const beforeHere = intentBuckets.get(i)
      if (beforeHere) splicedGeneralHead.push(...beforeHere)
      if (i < generalBlock.head.length) splicedGeneralHead.push(generalBlock.head[i])
    }
    generalBlock.head = splicedGeneralHead
  }

  const splicedGeneralFloor: ChainOrderedRule[] = []
  for (let i = 0; i <= generalBlock.floor.length; i++) {
    const beforeHere = floorBuckets.get(i)
    if (beforeHere) splicedGeneralFloor.push(...beforeHere)
    if (i < generalBlock.floor.length) splicedGeneralFloor.push(generalBlock.floor[i])
  }
  generalBlock.floor = splicedGeneralFloor

  const out: ChainOrderedRule[] = []
  for (const block of layerBlocks) {
    out.push(...block.head, ...block.floor)
  }
  return out
}
