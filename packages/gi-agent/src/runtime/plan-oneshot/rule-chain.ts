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
 *
 * **跨层防截胡**（WP1，`opts.evolutionV3 === true` 才生效；缺省逐字节等于旧实现）：
 * 旧口径（D1=A）把 Single 层**无锚点**的 floor 规则一律排到 General 层全部规则之前，
 * 于是 Single 里任意一条未加 `insertBefore` 的规则都会在任意一拍抢先命中——包括
 * General 正在跑的活跃意图序列（General 的 head = 脚本步 + 意图局部规则）。V3 口径把
 * 这批无锚点规则改排到 **General head 之后、General floor 之前**：
 *
 *   `[single.head, general.head, single.floor(无锚点), general.floor]`
 *
 * 语义即"Single 规则默认通过隐式 `insertBefore` 精确插入 General 链"：
 * - General 的活跃意图序列（脚本步 / 局部规则）不再被 Single 抢断；
 * - Single 仍然先于 General 的**反应式 floor 规则**（层主序的原有意图不变）；
 * - 显式 `insertBefore` 锚点照旧精确插入（含插进 General head 的 `intent:` 锚点）。
 * 只有 [single, general] 且 single 在前时才调整（其它层序/层数一律走旧序）。
 */

import type { DecisionRuleV1, GamePlanPhaseV1, GamePlanV1, OpeningChooseActiveRuleV1 } from "./game-plan-v1.js"
import type { ScriptPolicyV2 } from "./game-plan-v2.js"
import type { ScriptStepRef } from "./intent-machine.js"
import type { RuleKeyScope, RuleLayer } from "./rule-key.js"

/**
 * 链构造的计划结构视图：GamePlanV1 与 GamePlanV2 都适配。
 * `reflexRules` 是 V2 专有键；V1 即使误带该字段也不会进入执行链。
 */
export interface ChainPlanView {
  version?: string
  reflexRules?: DecisionRuleV1[]
  rules?: DecisionRuleV1[]
  phases?: GamePlanPhaseV1[]
  opening?: GamePlanV1["opening"]
}

/** 链内规则（在 DecisionRuleV1 之上标注 scope/所属层） */
export interface ChainScopedRule extends DecisionRuleV1 {
  scope: RuleKeyScope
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
  /**
   * **WP1 分层意图键的归属层**（仅 `opts.evolutionV3 === true` 且该条是意图局部规则 /
   * 脚本步时设置）：取自该层 spec 的 `layer` / `layerLabel`。消费侧把它当作
   * `formatRuleKey` 的 `layer` / `layerLabel` 传入，即可拼出
   * `general:intent:<id>:…` / `single:<label>:intent:<id>:…`。
   * 缺省/未设 ⇒ 拼键用 `rule.layer`（旧口径，键无层前缀叠加）。
   */
  intentOwner?: { layer: RuleLayer; layerLabel?: string }
}

/**
 * 链内一条规则的**归因层标注**（WP1 拼键用）：
 * 有 `intentOwner`（V3 下的意图局部规则/脚本步）⇒ 取归属层；
 * 否则 ⇒ 规则自带的 `layer` / `layerLabel`。
 *
 * 执行期（plan-player-io）与静态回放（plan-replay）共用本函数，保证两侧键面同源。
 */
export function attributionOfOrdered(item: ChainOrderedRule): { layer?: RuleLayer; layerLabel?: string } {
  if (item.intentOwner !== undefined) {
    return { layer: item.intentOwner.layer, ...(item.intentOwner.layerLabel !== undefined ? { layerLabel: item.intentOwner.layerLabel } : {}) }
  }
  return { layer: item.rule.layer, ...(item.rule.layerLabel !== undefined ? { layerLabel: item.rule.layerLabel } : {}) }
}

/**
 * 链构造的可选开关（WP1）。**缺省 = 旧实现逐字节不变**；只有显式
 * `evolutionV3: true` 才启用跨层防截胡口径（见文件头「跨层防截胡」段）。
 */
export interface ChainBuildOptions {
  /**
   * true ⇒ Single 层**无锚点** floor 规则不再整体抢在 General 链之前，而是排在
   * General head（脚本步 + 意图局部规则）之后、General floor 之前。
   * 只对「specs 里 single 在前、general 在后」的两层组合生效。
   */
  evolutionV3?: boolean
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
export function combinedChain(specs: readonly ChainLayerSpec[], opts?: ChainBuildOptions): ChainOrderedRule[] {
  const evolutionV3 = opts?.evolutionV3 === true
  /**
   * WP1：V3 下给该层的意图局部规则 / 脚本步挂**归属层**（拼分层意图键用）。
   * `layer: "intent"` 本身是语义真值（local-first 判据、intent 层识别都依赖它），
   * 故不改它，另挂 `intentOwner`；缺省（非 V3 / 该层无层标注）原样返回。
   */
  const withIntentOwner = (items: ChainOrderedRule[], spec: ChainLayerSpec): ChainOrderedRule[] => {
    if (!evolutionV3 || spec.layer === undefined) return items
    const owner: { layer: RuleLayer; layerLabel?: string } = {
      layer: spec.layer,
      ...(spec.layerLabel !== undefined ? { layerLabel: spec.layerLabel } : {}),
    }
    return items.map((item) => (item.rule.layer === "intent" ? { ...item, intentOwner: owner } : item))
  }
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
    const reflex = (spec.plan.version === "GamePlanV2" ? spec.plan.reflexRules ?? [] : [])
      .map((r, order) => ({
        rule: { ...r, scope: "reflex" as const, ...tag },
        order,
      }))
      .sort((a, b) => a.rule.priority - b.rule.priority || a.order - b.order)
      .map(({ rule }) => ({ rule, layerIndex }))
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
    const head = withIntentOwner([...scriptRules, ...localRules].map((rule) => ({ rule, layerIndex })), spec)
    return { spec, reflex, head, floor: withIntentOwner(floor, spec) }
  })

  const singleIdx = layerBlocks.findIndex((b) => b.spec.layer === "single")
  const generalIdx = layerBlocks.findIndex((b) => b.spec.layer === "general")
  // WP1 防截胡只在「single 在前、general 在后」的两层组合上生效；其它层序/层数走旧序
  const antiPreempt = opts?.evolutionV3 === true && singleIdx >= 0 && generalIdx > singleIdx
  const hasAnchoredSingle = singleIdx >= 0 && generalIdx >= 0
    && layerBlocks[singleIdx].floor.some(({ rule }) => rule.insertBefore !== undefined)

  if (!hasAnchoredSingle) {
    // Tier 0 是跨层全局反射层：两层各自保持 [single, general] 层序，
    // 但任何一层的 Tier 1/2 都不得抢在另一层的反射规则之前。
    const out: ChainOrderedRule[] = layerBlocks.flatMap((block) => block.reflex)
    if (antiPreempt) {
      // V3：Single 无锚点规则排在 General head（活跃意图序列）之后、General floor 之前
      for (const [i, block] of layerBlocks.entries()) {
        if (i === singleIdx) {
          out.push(...block.head)
        } else if (i === generalIdx) {
          out.push(...block.head, ...layerBlocks[singleIdx].floor, ...block.floor)
        } else {
          out.push(...block.head, ...block.floor)
        }
      }
      return out
    }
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
  out.push(...layerBlocks.flatMap((block) => block.reflex))
  if (antiPreempt) {
    // V3：Single 无锚点规则改排到 General head 之后（显式 intent 锚点仍留在 General head 内）
    for (const [i, block] of layerBlocks.entries()) {
      if (i === singleIdx) {
        out.push(...block.head)
      } else if (i === generalIdx) {
        out.push(...block.head, ...singleBlock.floor, ...block.floor)
      } else {
        out.push(...block.head, ...block.floor)
      }
    }
    return out
  }
  for (const block of layerBlocks) {
    out.push(...block.head, ...block.floor)
  }
  return out
}

// ── 跨层防截胡的可复用校验（WP1）────────────────────────────────────────────
//
// 纯函数、只读、不 import 任何 cli 模块：给 lint / validate / author / reflect 共用
// 同一份判据（三处各写一份必然漂移）。所有判据都是**机械**的（键面 / 数组形状 /
// 字段有无 + 一处具名标记），不含模型判断。
//
// 与 `combinedChain(specs, { evolutionV3 })` 的分工：链构造决定"实际怎么排"，本函数
// 决定"这样写会被怎么判"。V3 只有在链序已改（防截胡）时才不该继续报旧口径的问题，
// 故第 1 类判据带 `evolutionV3 !== true` 门；其余判据与开关无关（它们是键面/依据错误）。

/**
 * Single 层改写首发（`opening.chooseActive`）时必须写在 `reason` 里的**具名依据标记**。
 *
 * 字面量是**唯一真源**：提示词（prompt 侧）与校验侧必须引用同一个常量/同一串字符，
 * 否则模型按提示词写对了也会被判"无依据"。大小写敏感（要求原文出现）。
 */
export const SINGLE_FIRST_MOVE_BASIS_MARKER = "counterfactual:"

/** 跨层校验的 issue code（稳定标识；消费侧按码归组，不要匹配 message） */
export type CrossLayerIssueCode =
  /** Single floor 规则没有 insertBefore，且 General 声明了 intents ⇒ 会抢在活跃意图序列之前（仅 V3 未开启时） */
  | "single-unanchored-preempts-general-intent"
  /** Single 规则的 insertBefore 锚点解析不到（语法坏 / 意图不存在 / phase 不存在）⇒ 该规则会从链里整条消失 */
  | "single-insert-before-unresolved"
  /** Single 的 chooseActive 条目没有 when（或 when 为空）= 无条件改写首发 */
  | "single-first-move-unconditional"
  /** Single 的 chooseActive 条目没有具名依据（reason 缺 `counterfactual:` 标记） */
  | "single-first-move-without-basis"
  /** Single 的 chooseActive 条目没有与 General 首发的对照（reason 未点名 General 的 characterDefId） */
  | "single-first-move-without-comparison"
  /** Single 的 chooseActive 与 General 某条完全相同 ⇒ 应留空继承 */
  | "single-first-move-duplicates-general"
  /**
   * **仅 `evolutionV3`**：Single 首发的 `when`（含 `anyOf` 成员）引用了对手隐藏手牌/估计字段
   * （`opp.hand.*` / `opp.estimate.*`）⇒ 开局条件建立在 V3 不可用的信息面上。
   */
  | "single-first-move-hidden-information"
  /**
   * **仅 `evolutionV3`**：Single 首发的 `when` 扣除空对象与"开局可机械确认恒真"的原子后
   * 没有任何有效条件（如 `round >= 1`、任选己方角色 `alive == true`、计数 `>= 0`）⇒
   * 名为条件、实为无条件。
   */
  | "single-first-move-vacuous-condition"
  /** 允许对局默认首发时，无条件条目未放在 chooseActive 数组末尾（会短路后续条件例外） */
  | "single-first-move-default-not-last"
  /** 允许对局默认首发时，chooseActive 存在多于一条无条件默认条目 */
  | "single-first-move-multiple-defaults"
  /** independent 模式的 Single 不得在 floor 规则声明 insertBefore */
  | "single-independent-forbids-insert-before"
  /** independent 模式的 Single 必须声明非空 opening.chooseActive */
  | "single-independent-missing-opener"

/** 一条跨层校验发现（advisory：调用方决定阻断级别，本模块不判断） */
export interface CrossLayerIssue {
  code: CrossLayerIssueCode
  /** 归属层标注：`single:<label>`（本函数只报 Single 层的问题） */
  layerLabel: string
  /** 计划内路径（`rules[3]` / `phases[1].rules[0]` / `opening.chooseActive[0]`） */
  path: string
  /** 人读诊断（含该写成的形态；不含任何改写动作） */
  message: string
}

/** 跨层校验的输入：portfolio 的两层树（只读结构视图，V1/V2 都适配） */
export interface CrossLayerValidationInput {
  general: ChainPlanView
  singles: readonly { label: string; plan: ChainPlanView; mode?: "overlay" | "independent" }[]
}

/** 计划里声明的 intents 的 id 集合（结构视图；V1 / 缺省 ⇒ 空集合） */
function intentIdsOf(plan: ChainPlanView): Set<string> {
  const out = new Set<string>()
  const intents = (plan as unknown as { intents?: unknown }).intents
  if (!Array.isArray(intents)) return out
  for (const raw of intents) {
    if (raw === null || typeof raw !== "object") continue
    const id = (raw as { id?: unknown }).id
    if (typeof id === "string" && id !== "") out.add(id)
  }
  return out
}

/** General 层声明的 phaseId 集合（结构视图） */
function phaseIdsOf(plan: ChainPlanView): Set<string> {
  const out = new Set<string>()
  for (const phase of plan.phases ?? []) {
    if (typeof phase?.phaseId === "string" && phase.phaseId !== "") out.add(phase.phaseId)
  }
  return out
}

/** Single 层 floor 规则的位置/内容视图 */
interface SingleFloorRuleView {
  rule: DecisionRuleV1
  path: string
}

/**
 * Single 层 floor 规则的位置/内容视图（rules[] 与 phases[].rules[] 统一摊平，带计划内路径）。
 * 防御：非对象条目 / 非数组 rules 一律跳过（本模块契约 = never-throw，畸形 JSON 由
 * validate 另行拒收，校验侧只负责不抛、不产垃圾 issue）。
 */
function singleFloorRulesOf(plan: ChainPlanView): SingleFloorRuleView[] {
  const out: SingleFloorRuleView[] = []
  const push = (raw: unknown, path: string): void => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return
    out.push({ rule: raw as DecisionRuleV1, path })
  }
  if (Array.isArray(plan.rules)) plan.rules.forEach((rule, i) => push(rule, `rules[${i}]`))
  if (Array.isArray(plan.phases)) {
    plan.phases.forEach((phase, pi) => {
      if (phase === null || typeof phase !== "object") return
      const rules = (phase as { rules?: unknown }).rules
      if (!Array.isArray(rules)) return
      rules.forEach((rule, ri) => push(rule, `phases[${pi}].rules[${ri}]`))
    })
  }
  return out
}

/** 一条 Single `chooseActive` 条目的“依据”两件套（when 是否非空 + reason 是否带标记） */
function firstMoveBasisOf(entry: OpeningChooseActiveRuleV1): {
  hasCondition: boolean
  hasMarker: boolean
} {
  const when = entry.when
  const reason = typeof entry.reason === "string" ? entry.reason : ""
  return {
    hasCondition: Array.isArray(when) && when.length > 0,
    hasMarker: reason.includes(SINGLE_FIRST_MOVE_BASIS_MARKER),
  }
}

/**
 * portfolio 两层的**跨层防截胡 + 首发依据**校验（纯函数、只读、never-throw）。
 *
 * 判据（全部机械）：
 * 1. `single-unanchored-preempts-general-intent`：Single floor 规则无 `insertBefore`，
 *    且 General 声明了至少一个 intent ⇒ 旧链序（D1=A）下这条规则会排在 General head
 *    之前，能在任意一拍抢断 General 正在跑的脚本步/意图局部规则。**仅当
 *    `opts.evolutionV3 !== true` 时报**（V3 链序已把它排到 General head 之后）。
 * 2. `single-insert-before-unresolved`：`insertBefore` 语法坏、或指向 General 不存在的
 *    意图 / 不存在的 phase ⇒ `combinedChain` 会**静默丢掉**这条规则（不是延后，是消失）。
 *    该风险与开关无关（V3 也照样丢），故恒定检查。
 * 3. `single-first-move-unconditional`：Single `opening.chooseActive[i]` 的 `when`
 *    缺失/为空 ⇒ 无条件改写首发（只允许有条件覆盖）。
 * 4. `single-first-move-without-basis`：`reason` 里没有 `counterfactual:` 标记。
 * 5. `single-first-move-without-comparison`：`reason` 未点名 General 首发的任一
 *    `characterDefId`（General 一条 chooseActive 都没有 ⇒ 本条跳过，无从对照）。
 * 6. `single-first-move-duplicates-general`：`(characterDefId, when)` 与 General 某条
 *    完全相同 ⇒ 留空继承即可，写出来只是噪音。
 * 7. `single-first-move-hidden-information`（**仅 `opts.evolutionV3 === true`**）：首发的
 *    `when`（含 `anyOf` 成员）引用 `opp.hand.*` / `opp.estimate.*` ⇒ V3 的开局条件不得建立在
 *    对手隐藏手牌或估计读数上（E-only 纪律在首发面的机械断面）。
 * 8. `single-first-move-vacuous-condition`（**仅 `opts.evolutionV3 === true`**）：`when` 去掉
 *    **空对象**与**开局可机械确认恒真**的原子（`round >= 1`、任选己方角色 `alive == true`、
 *    非负计数 `>= 0` 等）后已无有效条件 ⇒ 名为条件、实为无条件覆盖。真实条件（己方关键牌
 *    `hand.hasCard.*` / `hand.count >= n` / 公开对手状态 `opponent.*`）原样保留。
 *
 * 返回顺序 = Single 层数组序（规则在前、首条开局条目在后），同一位置按 code 稳定。
 * **不产生任何写操作**：调用方（reflect / author）决定是否把这些当反馈打回。
 */
export function portfolioCrossLayerIssues(
  input: CrossLayerValidationInput,
  opts?: { evolutionV3?: boolean; allowSingleDefaultOpener?: boolean },
): CrossLayerIssue[] {
  const out: CrossLayerIssue[] = []
  const generalIntentIds = intentIdsOf(input.general)
  const generalPhaseIds = phaseIdsOf(input.general)
  const generalFirstMoves = Array.isArray(input.general.opening?.chooseActive)
    ? input.general.opening!.chooseActive
    : []
  const generalDefIds = generalFirstMoves
    .map((e) => e?.characterDefId)
    .filter((id): id is number => typeof id === "number" && Number.isFinite(id))

  for (const single of input.singles) {
    const layerLabel = `single:${single.label}`
    const isIndependent = single.mode === "independent"
    for (const { rule, path } of singleFloorRulesOf(single.plan)) {
      const rawAnchor = rule.insertBefore
      if (isIndependent) {
        if (rawAnchor !== undefined) {
          out.push({
            code: "single-independent-forbids-insert-before",
            layerLabel,
            path,
            message: `priority ${rule.priority} declares "insertBefore": ${JSON.stringify(rawAnchor)} — an independent Single executes on its own without General, so insertBefore anchors are forbidden.`,
          })
        }
        continue
      }
      if (rawAnchor === undefined) {
        if (opts?.evolutionV3 !== true && generalIntentIds.size > 0) {
          out.push({
            code: "single-unanchored-preempts-general-intent",
            layerLabel,
            path,
            message: `priority ${rule.priority} has no "insertBefore": under the legacy layer order every Single floor rule is evaluated before the whole General chain, so this rule can cut into General's active intent sequence (script steps + intent-local rules) on any beat. Give it an explicit anchor ("insertBefore": "global:<priority>" / "phase:<phaseId>:<priority>" / "intent:<intentId>:<priority>") or opt into evolutionV3 (Single unanchored rules then sit after General's intent sequence).`,
          })
        }
        continue
      }
      const anchor = parseInsertBeforeAnchor(rawAnchor)
      const unresolved = anchor === null
        ? `it does not parse as "global:<priority>" / "phase:<phaseId>:<priority>" / "intent:<intentId>:<priority>"`
        : anchor.scope === "intent" && !generalIntentIds.has(anchor.intentId)
          ? `General declares no intent "${anchor.intentId}" (declared: ${[...generalIntentIds].join(", ") || "none"})`
          : anchor.scope === "phase" && !generalPhaseIds.has(anchor.phaseId)
            ? `General declares no phase "${anchor.phaseId}" (declared: ${[...generalPhaseIds].join(", ") || "none"})`
            : null
      if (unresolved !== null) {
        out.push({
          code: "single-insert-before-unresolved",
          layerLabel,
          path,
          message: `priority ${rule.priority} declares "insertBefore": ${JSON.stringify(rawAnchor)} but ${unresolved} — an anchor that cannot be resolved is silently dropped from the chain, so this rule would never be evaluated at all (not merely deferred). Fix the anchor or remove the key.`,
        })
      }
    }

    const chooseActive = Array.isArray(single.plan.opening?.chooseActive) ? single.plan.opening!.chooseActive : []
    if (isIndependent) {
      if (chooseActive.length === 0) {
        out.push({
          code: "single-independent-missing-opener",
          layerLabel,
          path: "opening.chooseActive",
          message: "independent Single requires a non-empty opening.chooseActive section (it does not fall back to General).",
        })
        continue
      }
      const unconditionalIndices: number[] = []
      chooseActive.forEach((entry, i) => {
        if (entry === null || typeof entry !== "object") return
        if (!firstMoveBasisOf(entry).hasCondition) unconditionalIndices.push(i)
      })
      if (unconditionalIndices.length > 1) {
        for (const extraIdx of unconditionalIndices.slice(1)) {
          out.push({
            code: "single-first-move-multiple-defaults",
            layerLabel,
            path: `opening.chooseActive[${extraIdx}]`,
            message: "chooseActive has multiple unconditional entries; keep at most one unconditional default opener at the very end of the array.",
          })
        }
      } else if (unconditionalIndices.length === 1 && unconditionalIndices[0] !== chooseActive.length - 1) {
        const idx = unconditionalIndices[0]!
        out.push({
          code: "single-first-move-default-not-last",
          layerLabel,
          path: `opening.chooseActive[${idx}]`,
          message: `unconditional default opener at opening.chooseActive[${idx}] must be the last entry in chooseActive so conditional exceptions placed after it are not shadowed.`,
        })
      }
      chooseActive.forEach((entry, i) => {
        if (entry === null || typeof entry !== "object") return
        if (firstMoveBasisOf(entry).hasCondition) {
          const hiddenIssue = singleFirstMoveHiddenInfoIssue(entry?.when)
          if (hiddenIssue !== null) {
            out.push({ code: hiddenIssue.code, layerLabel, path: `opening.chooseActive[${i}]`, message: hiddenIssue.message })
          }
        }
      })
      continue
    }

    const allowDefaultOpener = opts?.allowSingleDefaultOpener === true
    const unconditionalIndices: number[] = []
    if (allowDefaultOpener) {
      chooseActive.forEach((entry, i) => {
        if (entry === null || typeof entry !== "object") return
        if (!firstMoveBasisOf(entry).hasCondition) unconditionalIndices.push(i)
      })
      if (unconditionalIndices.length > 1) {
        for (const extraIdx of unconditionalIndices.slice(1)) {
          out.push({
            code: "single-first-move-multiple-defaults",
            layerLabel,
            path: `opening.chooseActive[${extraIdx}]`,
            message: "chooseActive has multiple unconditional entries; keep at most one unconditional matchup default opener at the very end of the array.",
          })
        }
      } else if (unconditionalIndices.length === 1 && unconditionalIndices[0] !== chooseActive.length - 1) {
        const idx = unconditionalIndices[0]!
        out.push({
          code: "single-first-move-default-not-last",
          layerLabel,
          path: `opening.chooseActive[${idx}]`,
          message: `unconditional default opener at opening.chooseActive[${idx}] must be the last entry in chooseActive so conditional exceptions placed after it are not shadowed.`,
        })
      }
    }

    chooseActive.forEach((entry, i) => {
      // 防御：畸形条目（null / 非对象）跳过——校验侧 never-throw
      if (entry === null || typeof entry !== "object") return
      const path = `opening.chooseActive[${i}]`
      const defId = entry?.characterDefId
      const basis = firstMoveBasisOf(entry)
      // 6) 与 General 完全重复 ⇒ 留空继承即可（先报，因为它同时会命中 3/4）
      const duplicate = generalFirstMoves.some((g) =>
        g?.characterDefId === defId && sameWhen(g?.when, entry?.when))
      if (duplicate) {
        out.push({
          code: "single-first-move-duplicates-general",
          layerLabel,
          path,
          message: `chooseActive character ${String(defId)} repeats a General opening entry verbatim (same characterDefId and same when) — drop the Single entry so it inherits General's first move instead of restating it.`,
        })
        return
      }
      // 3) 无条件覆盖（allowDefaultOpener 开启时放行但仍要求 counterfactual 对照）
      if (!basis.hasCondition && !allowDefaultOpener) {
        out.push({
          code: "single-first-move-unconditional",
          layerLabel,
          path,
          message: `chooseActive character ${String(defId)} has no "when": a Single-layer first move must be a conditional override, not an unconditional one — declare a when that only holds when the counterfactual genuinely applies (a condition on our own hand or on public opponent state), or drop the entry and inherit General's first move.`,
        })
        return
      }
      // 3b) 【仅 V3】开局条件必须建立在"可机械确认"的事实上：
      //   - 不得引用对手隐藏手牌/估计字段（`opp.hand.*` / `opp.estimate.*`）；
      //   - 扣掉空对象与开局恒真原子（`round >= 1` / 任选己方角色 alive / 计数 >= 0）后
      //     必须还剩至少一条真实条件（己方关键牌 或 公开对手状态）。
      if (basis.hasCondition && opts?.evolutionV3 === true) {
        const conditionIssue = singleFirstMoveConditionIssue(entry?.when)
        if (conditionIssue !== null) {
          out.push({ code: conditionIssue.code, layerLabel, path, message: conditionIssue.message })
        }
      }
      // 4) 缺具名依据
      if (!basis.hasMarker) {
        out.push({
          code: "single-first-move-without-basis",
          layerLabel,
          path,
          message: `chooseActive character ${String(defId)} overrides the General first move without a named basis: put the basis into reason with the literal marker ${JSON.stringify(SINGLE_FIRST_MOVE_BASIS_MARKER)} (e.g. "counterfactual: vs general 1104 opening, if our own hand holds 322012 …"). A non-empty when alone is not a counterfactual basis.`,
        })
        return
      }
      // 5) 有标记但没点名 General 首发做对照
      if (generalDefIds.length > 0) {
        const reason = typeof entry.reason === "string" ? entry.reason : ""
        const cited = generalDefIds.some((id) => new RegExp(`(^|\\D)${id}(\\D|$)`).test(reason))
        if (!cited) {
          out.push({
            code: "single-first-move-without-comparison",
            layerLabel,
            path,
            message: `chooseActive character ${String(defId)} names a ${JSON.stringify(SINGLE_FIRST_MOVE_BASIS_MARKER)} basis but never compares against the General first move — name the General opening character (${generalDefIds.join(" / ")}) explicitly in reason so the override is checkable against what it replaces.`,
          })
        }
      }
    })
  }
  return out
}

function singleFirstMoveHiddenInfoIssue(
  when: unknown,
): { code: CrossLayerIssueCode; message: string } | null {
  const atoms = whenAtomsOf(when)
  const hiddenFields = [
    ...new Set(
      atoms
        .map((atom) => (typeof atom.field === "string" ? atom.field : null))
        .filter((field): field is string =>
          field !== null && SINGLE_FIRST_MOVE_HIDDEN_FIELD_PREFIXES.some((prefix) => field.startsWith(prefix))),
    ),
  ]
  if (hiddenFields.length > 0) {
    return {
      code: "single-first-move-hidden-information",
      message: `the opening condition reads hidden opponent information (${hiddenFields.join(", ")}): `
        + "a Single first move may only be conditioned on facts observable at the opening decision — "
        + "our own hand (e.g. \"hand.hasCard.<defId>\" / \"hand.count\") or public opponent state "
        + "(\"opponent.*\" / \"opp.active.*\" / \"opp.declaredEnd\" / \"opp.threat.*\"). "
        + "opponent hidden-hand / estimate reads are not available to this arm.",
    }
  }
  return null
}

/**
 * Single 首发 `when` 的**条件有效性**判据（仅 `evolutionV3` 使用）。
 *
 * 判据顺序：
 * 1. 先把 `when` 展平成原子：普通项 `{field, op, value}`；析取组 `{ anyOf: [...] }` 展开其成员
 *    （validate 拒收嵌套 anyOf，运行期防御性展开一层即可）。非对象/空对象不进原子集。
 * 2. **隐藏信息**：任一原子的 `field` 以 `opp.hand.` / `opp.estimate.` 开头 ⇒
 *    `single-first-move-hidden-information`。V3 只吃 E_r 的已执行对局，开局条件若依赖对手
 *    隐藏手牌或估计读数，等价于把 V3 不可用的信息面偷偷接回来。
 * 3. **恒真剔除**：剔除"开局时机械可确认为真"的原子（见 `openingAtomIsVacuous`）——典型是
 *    `round >= 1`、任选一个己方角色 `alive == true`（开局全员存活 ⇒ 选谁都一样）、
 *    非负计数 `>= 0`。**允许**保留：己方关键牌（`hand.hasCard.<defId>` / `hand.count >= n`）、
 *    公开对手状态（`opponent.*` / `opp.active.*` / `opp.declaredEnd` / `opp.threat.*`）。
 * 4. 剔完之后一个有效条件都不剩 ⇒ `single-first-move-vacuous-condition`：这条 chooseActive
 *    名为"有条件覆盖"，实为无条件覆盖。
 *
 * 只报**第一个**问题（隐藏信息优先于恒真），与上层"每条 chooseActive 一条诊断"的口径一致。
 */
function singleFirstMoveConditionIssue(
  when: unknown,
): { code: CrossLayerIssueCode; message: string } | null {
  const hiddenIssue = singleFirstMoveHiddenInfoIssue(when)
  if (hiddenIssue !== null) return hiddenIssue
  const atoms = whenAtomsOf(when)
  const vacuousFields = atoms.filter((atom) => openingAtomIsVacuous(atom))
  const effective = atoms.filter((atom) => !openingAtomIsVacuous(atom))
  if (atoms.length > 0 && effective.length === 0) {
    const shown = [
      ...new Set(
        vacuousFields
          .map((atom) => (typeof atom.field === "string" ? `${atom.field} ${String(atom.op ?? "?")} ${JSON.stringify(atom.value)}` : "(empty condition object)")),
      ),
    ]
    return {
      code: "single-first-move-vacuous-condition",
      message: `the opening condition is vacuous: every atom is empty or mechanically true at the opening `
        + `decision (${shown.slice(0, 4).join("; ")}${shown.length > 4 ? "; …" : ""}). `
        + "Name a real opening fact instead — our own key card (\"hand.hasCard.<defId>\" / \"hand.count >= n\") "
        + "or public opponent state (\"opponent.*\" / \"opp.active.*\" / \"opp.declaredEnd\" / \"opp.threat.*\") — "
        + "and drop the entry entirely if no such fact distinguishes this opener from General's.",
    }
  }
  return null
}

/** 对手隐藏手牌 / 估计读数类字段前缀（V3 的开局条件不得使用） */
const SINGLE_FIRST_MOVE_HIDDEN_FIELD_PREFIXES = ["opp.hand.", "opp.estimate."] as const

/** `when` 展平成原子（析取组 `{ anyOf: [...] }` 展开一层；非对象丢弃） */
function whenAtomsOf(when: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(when)) return []
  const out: Array<Record<string, unknown>> = []
  for (const item of when) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const anyOf = rec.anyOf
    if (Array.isArray(anyOf)) {
      for (const member of anyOf) {
        if (member === null || typeof member !== "object" || Array.isArray(member)) continue
        out.push(member as Record<string, unknown>)
      }
      continue
    }
    out.push(rec)
  }
  return out
}

/**
 * 该原子在**开局决策点**是否恒真（或根本不是条件）。
 *
 * 只列机械可确认的类别，宁漏不误：
 * - 空对象 / 缺 `field` / 缺 `op`（不是条件）；
 * - `round`：开局发生在第 1 轮之前，故 `round >= 1` / `round > 0` / `round != 0` 恒真；
 * - `self.characters.<任意 defId>.alive == true`：开局全员存活 ⇒ **任选哪个 defId 都恒真**
 *   （"任选 role defId 就当条件"正是这一类，故一律剔除）；
 * - 非负计数字段（`hand.count` / `dice.*` / `*.count` / `aliveCount` / `actionsTakenThisTurn`）
 *   的 `>= 0`（以及 `> -1`）。
 *
 * 刻意**不**剔除：`hand.hasCard.<defId>`（己方关键牌，真实条件）、`hand.count >= 1`、
 * `opponent.*` / `opp.active.*` / `opp.declaredEnd` / `opp.threat.*`（公开对手状态）、
 * `*.alive == false`（指向已死角色，非恒真）。
 */
function openingAtomIsVacuous(atom: Record<string, unknown>): boolean {
  const field = typeof atom.field === "string" ? atom.field : null
  const op = typeof atom.op === "string" ? atom.op : null
  if (field === null || op === null) return true
  const value = atom.value
  const numeric = typeof value === "number" ? value : null
  if (field === "round" && numeric !== null) {
    if (op === ">=" && numeric <= 1) return true
    if (op === ">" && numeric < 1) return true
    if (op === "!=" && numeric < 1) return true
    return false
  }
  // 己方角色存活：开局全员存活 ⇒ 任选 defId 的 alive == true 都是恒真
  if (/^self\.characters\.\d+\.alive$/.test(field) && op === "==" && value === true) return true
  if (field === "self.aliveCount" && numeric !== null) {
    if (op === ">=" && numeric <= 0) return true
    if (op === ">" && numeric < 1) return true
  }
  // 非负计数 >= 0 / > -1
  if (numeric !== null && isNonNegativeCountField(field)) {
    if (op === ">=" && numeric <= 0) return true
    if (op === ">" && numeric < 0) return true
  }
  return false
}

/** 非负计数字段（`>= 0` 恒真的一族） */
function isNonNegativeCountField(field: string): boolean {
  if (field === "hand.count" || field === "actionsTakenThisTurn" || field === "self.aliveCount" || field === "opponent.aliveCount") {
    return true
  }
  if (field.startsWith("dice.")) return true
  return field.endsWith(".count")
}

/**
 * when 的形态等价（JSON 逐字节；用于"与 General 完全重复"判据）。
 * 只做结构比较、不排序、不归一化：字段顺序不同即视为不同（保守，宁可漏报不误报）。
 */
function sameWhen(a: unknown, b: unknown): boolean {
  if (a === undefined && b === undefined) return true
  try {
    return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  } catch {
    return false
  }
}
