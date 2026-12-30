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
 * chain-stats — 旗标链（F1 `sets`/`setsTurn` ↔ `plan.flag.*`/`plan.turnFlag.*` 读）
 * 的**净贡献指标**纯函数层（CLI 薄壳：cli/run-plan-chain-stats.ts；run 目录读取：
 * cli/chain-stats-io.ts）。
 *
 * 动机（第三轮实验 qw-d2 格）：链的 payoff 命中会被「同 then 的反读兜底规则」
 * （`plan.X == false` 读同名旗标、then 逐字节相同）架空——单看兑现率（conversion）
 * 会高估铺垫的价值。故本模块给出：
 *
 * - `conversion` = 该旗标全部读者规则的命中数 / max(该旗标置位次数, 1)；
 * - `netContribution` = 读者命中数 / (读者命中数 + 正反读对的 hitsFalse 之和)，
 *   无正反读对时 null（该指标只在能被兜底架空的链上有意义）。
 *
 * 静态判据（与静态探针同源，本文件**自带轻量实现、不 import pattern-stats.ts**）：
 * - dead-end：写了无读（有 writer、无 reader 的旗标）；
 * - orphan：读了无写（引用某旗标但该树内无任何 `sets`/`setsTurn` 写它）；
 * - diluted：规则至少 1 处序列字段引用，且**全部**序列字段引用（plan.flag / plan.turnFlag /
 *   `self.lastActionCase` / `self.skillUsedThisTurn.*` / `self.cardPlayedThisTurn.*`）
 *   都出现在 anyOf 组成员里（顶层合取 0 处）——不限于旗标读者，与 pattern-stats.ts 的
 *   `dilutedSequenceReads` 同源；
 * - inversePair：then 逐字节相同（`JSON.stringify` 键序稳定）且一正一反读同名旗标。
 *
 * 计数来源口径：perRule 四读数（hits / thenMiss / availability / previewFiltered）
 * **以 summary.json 的聚合为准**（该映射在 summary 里不存在时回落逐局 trace，
 * 兼容 2026-09-11 之前的旧产物），同时逐局 trace 复算并输出 cross-check 差异；
 * `flagsSet` 只有 trace 有（summary 不聚合旗标），故恒为 trace 计数。
 * P1-5（2026-09-20）：disabled 是 availability 的**嵌套子读数**，并列读取但**只作细分展示**
 * （行内 `dN` / 表内 `N(dM)`），**不进 constraint 减除式**（双重扣减是错误）；旧产物缺该映射
 * ⇒ 按 0（= 未细分）。因它是子集而非并列扣减项，故不列进 fieldSource / cross-check 四字段。
 * lean trace 兼容：本模块只读 matchedRule / thenMiss* / flagsSet / fallbackUsed，
 * 不依赖 stateSignature / sigHash。
 */

import {
  isAnyOfWhenCondition,
  type ActionSpecV1,
  type DecisionRuleV1,
  type SimpleWhenConditionV1,
  type WhenConditionV1,
} from "./game-plan-v1.js"
import type { AnyGamePlanV1V2, PlanIntentV2 } from "./game-plan-v2.js"
import { collectPlanFlagSites } from "./flag-sites.js"
import { formatRuleKey, type RuleKeyParts, type RuleKeyScope } from "./rule-key.js"

// ── 旗标键与序列字段 ────────────────────────────────────────────────────

/** 旗标作用域（与 trace `flagsSet` 前缀同域：`game:foo` / `turn:bar`） */
export type FlagScope = "game" | "turn"

/** `plan.flag.<name>` / `plan.turnFlag.<name>` 引用（charset 与 validate.ts 同源） */
export const CHAIN_FLAG_FIELD_RE = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/

/** 规范化旗标键：`game:<name>` / `turn:<name>`（trace flagsSet 的书写形态） */
export function chainFlagKey(scope: FlagScope, name: string): string {
  return `${scope}:${name}`
}

/**
 * 链判据的**序列字段**封闭集合（设计文档给定，比 fields.ts 的 `isSequencePlanField`
 * 窄——F3 实体可观察性字段（hasStatus/summons/supports/equipped/shield）不参与
 * diluted 判据，因为它们是局面事实而非"序列进度"）。
 */
const CHAIN_SEQUENCE_FIELD_RES: readonly RegExp[] = [
  /^plan\.(flag|turnFlag)\.[A-Za-z][A-Za-z0-9_]{0,31}$/,
  /^self\.lastActionCase$/,
  /^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/,
  /^self\.cardPlayedThisTurn\.\d+$/,
]

/** 该字段是否属于链判据的序列字段集合 */
export function isChainSequenceField(field: string): boolean {
  return CHAIN_SEQUENCE_FIELD_RES.some((re) => re.test(field))
}

/**
 * 读极性：一正（`== true` / `== "true"`）一反（`== false` / `== "false"`）。
 * 与 pattern-stats.ts 的 `booleanReadKeysOf` 同源：只认 `==` 的布尔字面量
 * （`!=` 与 `$` 动态引用不判极性 → 不参与正反读对，但仍计为读者）。
 */
function polarityOf(op: string, value: number | string | boolean): "positive" | "negative" | null {
  if (op !== "==") return null
  if (value === true || value === "true") return "positive"
  if (value === false || value === "false") return "negative"
  return null
}

// ── 计划 → 旗标链模型 ──────────────────────────────────────────────────

// ── 层（portfolio 两层组合）────────────────────────────────────────────

/**
 * 层键（portfolio 模式）：`general`（公共层）或 `single:<label>`（专属层），
 * 与 rule-key.ts 的层前缀一一对应。单树模式不设层（ruleRef 无前缀、旧形状逐字节不变）。
 */
export type ChainLayerKey = string

/** 层键 → rule-key 的层参数（前缀拼法单一来源 = rule-key.ts，本模块不再散落模板串） */
function layerKeyParts(layer: ChainLayerKey): Pick<RuleKeyParts, "layer" | "layerLabel"> {
  if (layer === "general") return { layer: "general" }
  return { layer: "single", layerLabel: layer.startsWith("single:") ? layer.slice("single:".length) : "?" }
}

/** 规则站点（writer / reader 行共用：归因键 + then + 位置） */
export interface ChainRuleSite {
  ruleRef: string
  scope: RuleKeyScope
  phaseId: string | null
  priority: number
  then: ActionSpecV1
  /** portfolio 分层：`general` / `single:<label>`；单树模式缺省（旧产物形状不变） */
  layer?: ChainLayerKey
}

/** 非规则条件读站点（opening / phase.when / intent.* / script / budget / handPolicy / localSearch / chance / roles / selectCard / onDefeat） */
export interface ChainConditionReaderRef {
  path: string
  flag: string
  scope: FlagScope
  layer?: ChainLayerKey
}

/** 置位规则（带 `sets` / `setsTurn`） */
export type ChainWriterRef = ChainRuleSite

/** 读取规则（when 引用某旗标；含读极性 + 引用位置标注） */
export interface ChainReaderRef extends ChainRuleSite {
  /** 对该旗标的读极性；同规则多次引用极性不一致（含动态 `$` 引用）时为 null */
  polarity: "positive" | "negative" | null
  /** 该旗标引用是否出现在 anyOf 组成员里 */
  inAnyOf: boolean
  /** 该旗标引用是否出现在 top-level 合取里 */
  atTopLevel: boolean
}

/** 单条旗标链的静态模型（读取侧/写入侧规则集合） */
export interface PlanFlagChain {
  /** `game:<name>` / `turn:<name>` */
  flag: string
  scope: FlagScope
  writers: ChainWriterRef[]
  readers: ChainReaderRef[]
  /** 非规则条件读站点；为空时省略，保持 V1 旧产物形状不变 */
  conditionReaders?: ChainConditionReaderRef[]
  /** portfolio 模式：该链涉及的层键（升序去重）；单树模式缺省 */
  layers?: ChainLayerKey[]
  /**
   * portfolio 模式：writers 与 readers **不在同一层**（单层写旗标、另一层读——
   * PlanPlayerIO 两层共享同一 flag 集是设计特性）；单树模式缺省。
   */
  crossLayer?: boolean
}

/** 规则级序列字段引用账（diluted 判据的审计口径） */
export interface SequenceRefCount {
  total: number
  inAnyOf: number
}

/** 计划解析出的旗标链模型（含 dead-end / orphan / diluted 静态判据） */
export interface PlanFlagModel {
  /** 有 writer 的旗标 → 链（无 writer 的纯读旗标不成链，只进 orphanReadFlags） */
  chains: PlanFlagChain[]
  /** 写了无读的旗标键（升序） */
  deadEndFlags: string[]
  /** 读了无写的旗标键（升序） */
  orphanReadFlags: string[]
  /** 读了无写的规则归因键（升序、去重） */
  orphanReaderRefs: string[]
  /** 全部序列字段引用仅落在 anyOf 成员里的规则归因键（升序、去重；不限于旗标读者） */
  dilutedReaderRefs: string[]
  /** ruleRef → 序列字段引用账（规则级，含非旗标序列字段） */
  sequenceRefs: Map<string, SequenceRefCount>
}

// 方案 B P1（2026-09-30 intent option sequences）：`RuleScope` 加宽出 "script"（脚本步键
// `intent:<id>:script:<k>`，§5.1）。本模块的旗标链聚合 **P1 不接脚本**：脚本步没有
// `sets`/`setsTurn`（§8.5#1 明确 P1 不给脚本与旗标互桥），因此不会有 script 站点进入
// 本聚合；这里只为类型完整性补一个稳定序位。排在最后 = 不改变任何既有站点的相对次序
// ⇒ 既有报告文本逐字节不变。脚本步的逐链读数属 P2（`scripts:` 子节，§9 P2）。
const SCOPE_ORDER: Record<RuleKeyScope, number> = { global: 0, phase: 1, opening: 2, script: 3, reflex: 4 }

function compareSite(a: { scope: RuleKeyScope; phaseId: string | null; priority: number; layer?: ChainLayerKey }, b: { scope: RuleKeyScope; phaseId: string | null; priority: number; layer?: ChainLayerKey }): number {
  if (SCOPE_ORDER[a.scope] !== SCOPE_ORDER[b.scope]) return SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]
  const pa = a.phaseId ?? ""
  const pb = b.phaseId ?? ""
  if (pa !== pb) return pa.localeCompare(pb)
  if (a.priority !== b.priority) return a.priority - b.priority
  // 层平手（portfolio 模式同 scope/phase/priority 跨层）：按层键定序，保证稳定输出
  const la = a.layer ?? ""
  const lb = b.layer ?? ""
  return la === lb ? 0 : la < lb ? -1 : 1
}

/** 规则池（global + reflexRules + phases + V2 intents 局部规则；含 thenFallbacks 写侧） */
function rulesOf(plan: AnyGamePlanV1V2, layer?: ChainLayerKey): Array<{ site: ChainRuleSite; rule: DecisionRuleV1 }> {
  const out: Array<{ site: ChainRuleSite; rule: DecisionRuleV1 }> = []
  for (const r of plan.rules ?? []) out.push({ site: siteOf(r, "global", null, null, layer), rule: r })
  const reflexRules = (plan as { reflexRules?: DecisionRuleV1[] }).reflexRules
  for (const r of reflexRules ?? []) out.push({ site: siteOf(r, "reflex", null, null, layer), rule: r })
  for (const p of plan.phases ?? []) {
    for (const r of p.rules ?? []) out.push({ site: siteOf(r, "phase", p.phaseId ?? null, null, layer), rule: r })
  }
  const intents = (plan as { intents?: PlanIntentV2[] }).intents
  if (Array.isArray(intents)) {
    for (const intent of intents) {
      for (const r of intent.rules ?? []) out.push({ site: siteOf(r, "global", null, intent.id, layer), rule: r })
    }
  }
  return out
}

function siteOf(
  rule: DecisionRuleV1,
  scope: RuleKeyScope,
  phaseId: string | null,
  intentId: string | null,
  layer?: ChainLayerKey,
): ChainRuleSite {
  const layerParts: Pick<RuleKeyParts, "layer" | "layerLabel"> = layer !== undefined
    ? layerKeyParts(layer)
    : intentId !== null
      ? { layer: "intent" }
      : {}
  return {
    ruleRef: formatRuleKey({
      scope,
      priority: rule.priority,
      phaseId,
      ...layerParts,
      ...(intentId !== null ? { intentId } : {}),
    }),
    scope,
    phaseId,
    priority: rule.priority,
    then: rule.then,
    ...(layer !== undefined ? { layer } : {}),
  }
}

/** when 展平：每个原子条件 + 它是否在 anyOf 组成员里（组内成员不参与逐字段检查） */
function whenAtoms(when: readonly WhenConditionV1[] | undefined): Array<{ cond: SimpleWhenConditionV1; inAnyOf: boolean }> {
  const out: Array<{ cond: SimpleWhenConditionV1; inAnyOf: boolean }> = []
  for (const item of when ?? []) {
    if (isAnyOfWhenCondition(item)) {
      for (const m of item.anyOf ?? []) out.push({ cond: m, inAnyOf: true })
    } else {
      out.push({ cond: item, inAnyOf: false })
    }
  }
  return out
}

/** 单个原子条件引用的字段路径（含 `$field` 动态引用，与 validate.ts 的 noteFlagRef 同口径） */
function referencedFields(cond: SimpleWhenConditionV1): Array<{ field: string; dynamic: boolean }> {
  const out: Array<{ field: string; dynamic: boolean }> = [{ field: cond.field, dynamic: false }]
  if (typeof cond.value === "string" && cond.value.startsWith("$")) {
    out.push({ field: cond.value.slice(1), dynamic: true })
  }
  return out
}

interface FlagReadRef {
  flag: string
  scope: FlagScope
  polarity: "positive" | "negative" | null
  inAnyOf: boolean
}

/** 一棵树 + 其层键（portfolio 组合；单树模式层键缺省） */
export interface ChainLayerTree {
  layer?: ChainLayerKey
  plan: AnyGamePlanV1V2
}

/**
 * 静态解析：写者（sets/setsTurn）→ 读者（when 引用同名旗标）→ 链。
 * 纯函数、零 IO；同一旗标的 writer/reader 行按 (scope, phaseId, priority, layer) 稳定排序。
 *
 * 单树（pairs 只有一层且 layer 缺省）= 旧口径逐字节不变；portfolio（每棵树带层键）=
 * 各树的 ruleRef 带层前缀、**按旗标名（作用域+名字）跨层合并**成同一批链——两层共享
 * 同一 flag 集（PlanPlayerIO 单实例）是设计特性，故写/读不必同层。
 */
function collectLayeredFlagChains(pairs: readonly ChainLayerTree[]): PlanFlagModel {
  const writers = new Map<string, ChainWriterRef[]>()
  const readers = new Map<string, ChainReaderRef[]>()
  const condReaders = new Map<string, ChainConditionReaderRef[]>()
  const sequenceRefs = new Map<string, SequenceRefCount>()
  const writerFlags = new Set<string>()
  const layered = pairs.some((p) => p.layer !== undefined)

  for (const { plan, layer } of pairs) {
    // 非规则条件读站点（opening / phase.when / intent.* / script / budget / handPolicy / localSearch / chance / roles / selectCard / onDefeat）
    for (const r of collectPlanFlagSites(plan).reads) {
      if (r.isRule) continue
      const list = condReaders.get(r.flag) ?? []
      list.push({
        path: r.path,
        flag: r.flag,
        scope: r.scope,
        ...(layer !== undefined ? { layer } : {}),
      })
      condReaders.set(r.flag, list)
    }

    for (const { site, rule } of rulesOf(plan, layer)) {
      // ① 写入侧：主规则与 thenFallbacks 的 sets → game:<name>；setsTurn → turn:<name>（同规则同名去重）
      const writeKeys: string[] = []
      for (const name of rule.sets ?? []) writeKeys.push(chainFlagKey("game", name))
      for (const name of rule.setsTurn ?? []) writeKeys.push(chainFlagKey("turn", name))
      for (const fb of rule.thenFallbacks ?? []) {
        for (const name of fb.sets ?? []) writeKeys.push(chainFlagKey("game", name))
        for (const name of fb.setsTurn ?? []) writeKeys.push(chainFlagKey("turn", name))
      }
      for (const key of new Set(writeKeys)) {
        writerFlags.add(key)
        const list = writers.get(key) ?? []
        list.push(site)
        writers.set(key, list)
      }

      // ② 序列字段账（diluted 判据用规则级全量，不只看旗标引用）
      const seq: SequenceRefCount = sequenceRefs.get(site.ruleRef) ?? { total: 0, inAnyOf: 0 }
      const hits: FlagReadRef[] = []
      for (const { cond, inAnyOf } of whenAtoms(rule.when)) {
        for (const ref of referencedFields(cond)) {
          if (!isChainSequenceField(ref.field)) continue
          seq.total++
          if (inAnyOf) seq.inAnyOf++
          const m = CHAIN_FLAG_FIELD_RE.exec(ref.field)
          if (!m) continue
          const scope: FlagScope = m[1] === "flag" ? "game" : "turn"
          hits.push({
            flag: chainFlagKey(scope, m[2]),
            scope,
            polarity: ref.dynamic ? null : polarityOf(cond.op, cond.value),
            inAnyOf,
          })
        }
      }
      if (seq.total > 0) sequenceRefs.set(site.ruleRef, seq)

      // ③ 读取侧：同规则对同名旗标的多次引用合并成一行（极性不一致 → null）
      const byFlag = new Map<string, FlagReadRef[]>()
      for (const h of hits) byFlag.set(h.flag, [...(byFlag.get(h.flag) ?? []), h])
      for (const [flag, refs] of byFlag) {
        const polarities = new Set(refs.map((r) => r.polarity))
        const list = readers.get(flag) ?? []
        list.push({
          ...site,
          polarity: polarities.size === 1 ? refs[0].polarity : null,
          inAnyOf: refs.some((r) => r.inAnyOf),
          atTopLevel: refs.some((r) => !r.inAnyOf),
        })
        readers.set(flag, list)
      }
    }
  }

  const chains: PlanFlagChain[] = []
  for (const [flag, sites] of writers) {
    const writerRows = [...sites].sort(compareSite)
    const readerRows = [...(readers.get(flag) ?? [])].sort(compareSite)
    const condReaderRows = [...(condReaders.get(flag) ?? [])].sort((a, b) =>
      `${a.layer ?? ""}\u0000${a.path}`.localeCompare(`${b.layer ?? ""}\u0000${b.path}`),
    )
    const chain: PlanFlagChain = {
      flag,
      scope: flag.startsWith("turn:") ? "turn" : "game",
      writers: writerRows,
      readers: readerRows,
      ...(condReaderRows.length > 0 ? { conditionReaders: condReaderRows } : {}),
    }
    if (layered) {
      const writerLayers = [...new Set(writerRows.map((w) => w.layer ?? ""))].filter((l) => l !== "").sort()
      const readerLayers = [
        ...new Set([
          ...readerRows.map((r) => r.layer ?? ""),
          ...condReaderRows.map((r) => r.layer ?? ""),
        ]),
      ].filter((l) => l !== "").sort()
      chain.layers = [...new Set([...writerLayers, ...readerLayers])].sort()
      // 跨层 = 链的两侧不都落在同一层（单层写、另一层读，或任一侧跨多层）
      chain.crossLayer = writerLayers.length > 0 && readerLayers.length > 0
        && !(writerLayers.length === 1 && readerLayers.length === 1 && writerLayers[0] === readerLayers[0])
    }
    chains.push(chain)
  }
  chains.sort((a, b) => a.flag.localeCompare(b.flag))

  const deadEndFlags: string[] = []
  const orphanReadFlags: string[] = []
  const orphanReaderRefs = new Set<string>()
  for (const [flag] of writers) {
    if ((readers.get(flag)?.length ?? 0) === 0 && (condReaders.get(flag)?.length ?? 0) === 0) {
      deadEndFlags.push(flag)
    }
  }
  const allReadFlags = new Set<string>([...readers.keys(), ...condReaders.keys()])
  for (const flag of allReadFlags) {
    if (writerFlags.has(flag)) continue
    orphanReadFlags.push(flag)
    for (const s of readers.get(flag) ?? []) orphanReaderRefs.add(s.ruleRef)
    for (const c of condReaders.get(flag) ?? []) orphanReaderRefs.add(c.layer ? `${c.layer}:${c.path}` : c.path)
  }

  const dilutedReaderRefs = new Set<string>()
  for (const [ruleRef, seq] of sequenceRefs) {
    if (seq.total > 0 && seq.inAnyOf === seq.total) dilutedReaderRefs.add(ruleRef)
  }

  return {
    chains,
    deadEndFlags: deadEndFlags.sort(),
    orphanReadFlags: orphanReadFlags.sort(),
    orphanReaderRefs: [...orphanReaderRefs].sort(),
    dilutedReaderRefs: [...dilutedReaderRefs].sort(),
    sequenceRefs,
  }
}

/** 单树：旧口径（ruleRef 无层前缀；V2 意图规则带 intent:<id>: 前缀） */
export function collectFlagChains(plan: AnyGamePlanV1V2): PlanFlagModel {
  return collectLayeredFlagChains([{ plan }])
}

/**
 * portfolio（两层组合）：各棵树分别跑同一链判据（ruleRef 带层前缀），再按旗标名跨层
 * 合并——writers/readers 可来自不同层（crossLayer 标注）。
 */
export function collectPortfolioFlagChains(trees: readonly ChainLayerTree[]): PlanFlagModel {
  return collectLayeredFlagChains(trees)
}

// ── trace 聚合 ─────────────────────────────────────────────────────────

/**
 * 聚合输入：trace 条目的**计数视图**（lean 友好——不读签名字段）。
 * CLI 侧由 plan_trace.json 的 PlanTraceEntry 映射而来（cli/chain-stats-io.ts）。
 */
export interface ChainTraceEntry {
  /** 命中规则的归因键（rule-key.ts 形态）；无命中（fallback）= null */
  matchedRuleKey: string | null
  thenMiss: readonly string[]
  thenMissAvailability: readonly string[]
  thenMissPreviewFiltered: readonly string[]
  /**
   * P1-5 增量键：disabled 子集（availability 的**嵌套子读**；旧产物 / 未细分的条目/
   * 装载侧未透传时缺省 = 空）。可选是为兼容既有装载路径（关闭缺键 = 0）。
   */
  thenMissDisabled?: readonly string[]
  /**
   * L1-FIX1（2026-10-10）增量键：**budget 归因子集**（叠加归因，**不是**三分的第四个子集；
   * 判据与口径见 trace.ts 的 PlanTraceEntry.thenMissBudget）。旧产物 / 无 budget 段的条目 /
   * 装载侧未透传时缺省 = 空（可选是为兼容既有装载路径）。
   */
  thenMissBudget?: readonly string[]
  flagsSet: readonly string[]
}

/** 单规则的计数读数（口径见 trace.ts PlanTraceSummary） */
export interface RuleCounts {
  hits: number
  thenMiss: number
  availability: number
  previewFiltered: number
  /**
   * P1-5：disabled 子读数（嵌套在 availability 内）。**只作细分展示**——
   * constraint-miss 换算仍是 `thenMiss − availability − previewFiltered`，不得再减本项。
   */
  disabled: number
}

export function emptyRuleCounts(): RuleCounts {
  return { hits: 0, thenMiss: 0, availability: 0, previewFiltered: 0, disabled: 0 }
}

export interface ChainTraceAggregate {
  perRule: Map<string, RuleCounts>
  /** 旗标键 → 置位次数（trace flagsSet 逐条计数） */
  flagsSet: Map<string, number>
  /** 参与聚合的 trace 条目总数 */
  entries: number
}

/** 逐局 trace 条目计数视图 → 规则/旗标计数（纯函数） */
export function aggregateChainTraces(traces: readonly (readonly ChainTraceEntry[])[]): ChainTraceAggregate {
  const perRule = new Map<string, RuleCounts>()
  const flagsSet = new Map<string, number>()
  let entries = 0
  const bump = (key: string, field: keyof RuleCounts): void => {
    const c = perRule.get(key) ?? emptyRuleCounts()
    c[field]++
    perRule.set(key, c)
  }
  for (const trace of traces) {
    for (const e of trace) {
      entries++
      if (e.matchedRuleKey !== null) bump(e.matchedRuleKey, "hits")
      for (const k of e.thenMiss ?? []) bump(k, "thenMiss")
      for (const k of e.thenMissAvailability ?? []) bump(k, "availability")
      for (const k of e.thenMissPreviewFiltered ?? []) bump(k, "previewFiltered")
      // P1-5：disabled 子读（缺键 = 旧产物/未细分 ⇒ 不增）
      for (const k of e.thenMissDisabled ?? []) bump(k, "disabled")
      for (const f of e.flagsSet ?? []) flagsSet.set(f, (flagsSet.get(f) ?? 0) + 1)
    }
  }
  return { perRule, flagsSet, entries }
}

// ── summary.json 聚合 + 交叉核对 ────────────────────────────────────────

/** summary.json 的计数相关投影（PlanBatchSummary 的结构子集） */
export interface ChainSummaryLike {
  games?: number
  perRuleHits?: Record<string, number>
  perRuleThenMiss?: Record<string, number>
  perRuleThenMissAvailability?: Record<string, number>
  perRuleThenMissPreviewFiltered?: Record<string, number>
  /** P1-5：disabled 子集映射（旧产物缺该键 ⇒ 回落逐局 trace，仍缺则 0） */
  perRuleThenMissDisabled?: Record<string, number>
  /**
   * L1-FIX1：budget 归因映射（叠加归因）。**本键缺省是常态**（当前批跑的 batch-runner 尚未
   * 聚合它）⇒ 消费侧回落逐局 trace（见 thenMissBudgetAttributionOf）；键存在则以它为准。
   */
  perRuleThenMissBudget?: Record<string, number>
}

/**
 * L1-FIX1（2026-10-10）：**budget 归因**汇总（"`when` 为真、候选被执行期骰预算硬闸滤除"的
 * thenMiss）。取数纪律与既有子集一致：summary.json 有 `perRuleThenMissBudget` 映射 ⇒ 以它为准
 * （未来批跑的聚合），否则回落逐局 trace。**非空才返回**（null ⇒ 报告不落键、report.md 不落行
 * ⇒ 无 `budget` 段的旧产物逐字节不变）。
 *
 * 口径（不得各自推导）：这是**叠加归因**，不参与
 * `constraint = thenMiss − availability − previewFiltered` 换算；它读的是"既有三分把预算饥饿
 * 记成良性的 availability"那部分（见 trace.ts PlanTraceEntry.thenMissBudget）。
 */
export interface ChainStatsThenMissBudget {
  /** 全部规则的 budget 归因次数之和 */
  total: number
  /** 规则键 → 次数（降序渲染由消费侧决定；此处按键序稳定） */
  byRule: Record<string, number>
  /** 取数来源：summary.json 有该映射 = summary；否则逐局 trace */
  source: "summary" | "trace"
}

export function thenMissBudgetAttributionOf(
  traces: readonly (readonly ChainTraceEntry[])[],
  summary?: ChainSummaryLike | null,
): ChainStatsThenMissBudget | null {
  const byRule: Record<string, number> = {}
  const fromSummary = summary?.perRuleThenMissBudget
  if (fromSummary) {
    for (const key of Object.keys(fromSummary).sort()) {
      const n = fromSummary[key] ?? 0
      if (n > 0) byRule[key] = n
    }
  } else {
    for (const trace of traces) {
      for (const e of trace) {
        for (const key of e.thenMissBudget ?? []) byRule[key] = (byRule[key] ?? 0) + 1
      }
    }
  }
  const keys = Object.keys(byRule)
  if (keys.length === 0) return null
  return {
    total: keys.reduce((s, k) => s + byRule[k], 0),
    byRule,
    source: fromSummary ? "summary" : "trace",
  }
}

export type CountField = "hits" | "thenMiss" | "availability" | "previewFiltered"

const COUNT_FIELDS: readonly CountField[] = ["hits", "thenMiss", "availability", "previewFiltered"]

export interface CountMismatch {
  ruleRef: string
  field: CountField
  summary: number
  trace: number
}

export interface ResolvedCounts {
  perRule: Map<string, RuleCounts>
  flagsSet: Map<string, number>
  /** 逐字段来源：summary（该映射存在）或 trace（旧产物缺该映射 → 逐局 trace 兜底） */
  fieldSource: Record<CountField, "summary" | "trace">
  mismatches: CountMismatch[]
}

/**
 * 计数落地：summary.json 优先（映射存在即权威，缺键按 0），缺该映射的旧产物回落
 * 逐局 trace；同时逐键逐字段交叉核对，差异进 mismatches（不改变取值）。
 */
export function resolveChainCounts(agg: ChainTraceAggregate, summary?: ChainSummaryLike | null): ResolvedCounts {
  const maps: Record<CountField, Record<string, number> | undefined> = {
    hits: summary?.perRuleHits,
    thenMiss: summary?.perRuleThenMiss,
    availability: summary?.perRuleThenMissAvailability,
    previewFiltered: summary?.perRuleThenMissPreviewFiltered,
  }
  const fieldSource = {} as Record<CountField, "summary" | "trace">
  for (const f of COUNT_FIELDS) fieldSource[f] = maps[f] ? "summary" : "trace"

  const keys = new Set<string>(agg.perRule.keys())
  for (const f of COUNT_FIELDS) {
    for (const k of Object.keys(maps[f] ?? {})) keys.add(k)
  }

  const perRule = new Map<string, RuleCounts>()
  const mismatches: CountMismatch[] = []
  for (const key of [...keys].sort()) {
    const traceCounts = agg.perRule.get(key)
    const counts = emptyRuleCounts()
    for (const f of COUNT_FIELDS) {
      const map = maps[f]
      const fromSummary = map ? map[key] ?? 0 : null
      const fromTrace = traceCounts?.[f] ?? 0
      counts[f] = fromSummary ?? fromTrace
      if (fromSummary !== null && fromSummary !== fromTrace) {
        mismatches.push({ ruleRef: key, field: f, summary: fromSummary, trace: fromTrace })
      }
    }
    // P1-5：disabled 子读数（summary 映射优先，缺该映射的旧产物回落逐局 trace）。
    // **不列进 fieldSource / mismatches**：它是 availability 的嵌套子集，若与四字段并列做
    // cross-check，读表者会误以为它是可减除的独立分类（双重扣减陷阱）。
    counts.disabled = summary?.perRuleThenMissDisabled?.[key] ?? traceCounts?.disabled ?? 0
    perRule.set(key, counts)
  }
  return { perRule, flagsSet: agg.flagsSet, fieldSource, mismatches }
}

// ── 报告 ───────────────────────────────────────────────────────────────

export interface ChainStatsWriterRow {
  ruleRef: string
  priority: number
  then: ActionSpecV1
  hits: number
  thenMiss: number
  avail: number
  previewFiltered: number
  /**
   * P1-5：disabled 子读数（**嵌套在 avail 内**——凡落本项的键同时计进 avail）。
   * 只作细分展示（"本侧被控 ⇒ 主动技能全废"的诊断点），**不参与 constraint 换算**。
   */
  disabled: number
  /** thenMiss − availability − previewFiltered（下界 0）= constraint-miss（死规则信号） */
  constraint: number
}

export interface ChainStatsReaderRow {
  ruleRef: string
  priority: number
  /** 该规则至少 1 处序列字段引用且全部落在 anyOf 成员里（规则级判据，同 dilutedReaderRefList） */
  diluted: boolean
  hits: number
  thenMiss: number
  constraint: number
  /** hits + thenMiss > 0（该规则在本 run 里被真正求值过） */
  everEvaluated: boolean
}

export interface ChainStatsInversePair {
  ruleRefTrue: string
  ruleRefFalse: string
  hitsTrue: number
  hitsFalse: number
}

export interface ChainStatsChain {
  /** `game:<name>` / `turn:<name>` */
  flag: string
  scope: FlagScope
  writers: ChainStatsWriterRow[]
  readers: ChainStatsReaderRow[]
  /** 该旗标在全部局里被置位的次数（trace flagsSet 计数） */
  flagsSet: number
  /** 读者总命中 / max(flagsSet, 1) */
  conversion: number
  inversePairs: ChainStatsInversePair[]
  /** 读者总命中 / (读者总命中 + 正反读对 hitsFalse 之和)；无正反读对 = null */
  netContribution: number | null
  /** portfolio 模式：该链涉及的层键（升序）；单树模式缺省（旧产物形状不变） */
  layers?: ChainLayerKey[]
  /** portfolio 模式：writers 与 readers 不在同一层（跨层共享旗标）；单树模式缺省 */
  crossLayer?: boolean
}

export interface ChainStatsTotals {
  /** 全部链的 flag 置位次数之和 */
  flagsSet: number
  /** 链内规则数（writers ∪ readers 的去重归因键数；orphan 读者不在任何链内，不计） */
  chainRules: number
  /** 写了无读的**旗标数**（规范化键去重；与 pattern-stats 的 deadEndFlags 同源） */
  deadEndFlags: number
  /** 读了无写的**旗标数**（规范化键去重；规则级明细见 orphanReaderRefList） */
  orphanReads: number
  /** 全部序列字段引用都在 anyOf 里的**规则数**（不限于旗标读者；同源 dilutedSequenceReads） */
  dilutedReaders: number
  /** 正反读对总数（同 then 且一正一反读同名旗标的规则对） */
  inversePairs: number
}

export interface ChainStatsReport {
  runDir: string
  side: 0 | 1
  planId: string
  /** 参与聚合的局数（trace 可读的 game-* 数） */
  games: number
  chains: ChainStatsChain[]
  /** 该树无旗标链（0 链计数 + 1，与静态探针同口径）；portfolio 模式 = 组合内无链 */
  zeroChainPlan: boolean
  totals: ChainStatsTotals
  // 以下为增量诊断键（不改变上述主形状）
  generatedAt: string
  /** 计数来源与 summary×trace 交叉核对 */
  counting: {
    entries: number
    fieldSource: Record<CountField, "summary" | "trace">
    summaryPresent: boolean
    /** flagsSet 无 summary 来源：恒为 trace 计数 */
    flagsSetSource: "trace"
    mismatches: CountMismatch[]
    /** portfolio 模式：perRule 键的层前缀不在已装载层内的键（层级计数无静态链归属） */
    unattributedRules?: string[]
  }
  deadEndFlagList: string[]
  orphanReadFlagList: string[]
  /** 读了无写的规则归因键（不在任何链行内，单独列出） */
  orphanReaderRefList: string[]
  dilutedReaderRefList: string[]
  warnings: string[]
  guards: string[]
  /** portfolio（两层组合）模式的组合层信息；单树模式缺省（旧产物形状不变） */
  portfolio?: ChainStatsPortfolioInfo
  /**
   * L1-FIX1（2026-10-10）增量键：budget 归因汇总（见 {@link ChainStatsThenMissBudget}）。
   * **非空才落键**（无 budget 段 / 无预算造成的 thenMiss / 旧产物 ⇒ 整键缺省，旧报告形状不变）。
   */
  thenMissBudget?: ChainStatsThenMissBudget
}

// ── portfolio（两层组合）报告增量形状 ───────────────────────────────────

/** 本 run 的路由形态（sidecar routing；`single:<label>` 命中专属层，否则 general-only） */
export type ChainStatsRouting = { mode: "single"; label: string } | { mode: "general-only" }

/** 单棵树的现有链判据评估（每层一个；general 在前，singles 按 manifest 顺序） */
export interface ChainStatsLayerStats {
  /** `general` / `single:<label>` */
  layer: ChainLayerKey
  /** single 层的 label；general 为 null */
  label: string | null
  planId: string
  /** 计划文件解析到的路径（run 目录内归档副本 / manifest 引用 / 搜索命中） */
  planPath: string | null
  /** 该树内的链数 */
  chains: number
  /** 该树无旗标链（0 链计数 + 1，判据同单树） */
  zeroChainPlan: boolean
  deadEndFlags: number
  orphanReads: number
  dilutedReaders: number
}

/** planRef 不可解析（未纳入组合）的 single 层 */
export interface ChainStatsUnresolvedLayer {
  label: string
  planRef: string
  planId: string | null
}

export interface ChainStatsPortfolioInfo {
  portfolioId: string | null
  /** 本 run 命中哪个 single / 还是 general-only */
  routed: ChainStatsRouting
  /** 各层单树判据评估（含 zeroChainPlan） */
  layers: ChainStatsLayerStats[]
  /** 组合级：无链层数（zeroChainPlan 为真的层数） */
  zeroChainLayers: number
  /** 未装载的 single 层（planRef 不可解析） */
  unresolvedLayers: ChainStatsUnresolvedLayer[]
}

export interface ChainStatsBuildInput {
  runDir: string
  side: 0 | 1
  plan: AnyGamePlanV1V2
  planId?: string
  traces: readonly (readonly ChainTraceEntry[])[]
  /** 缺省 = traces.length；与 summary.games 不一致时进 warnings */
  games?: number
  summary?: ChainSummaryLike | null
  warnings?: readonly string[]
  generatedAt?: string
}

/** portfolio（两层组合）报告输入：各层计划 + 组合路由；计数口径与单树完全一致 */
export interface ChainStatsPortfolioBuildInput {
  runDir: string
  side: 0 | 1
  /** 各层树（general 在前；每层带层键） */
  trees: readonly ChainStatsPortfolioTree[]
  portfolioId: string | null
  routing: ChainStatsRouting
  unresolvedLayers?: readonly ChainStatsUnresolvedLayer[]
  traces: readonly (readonly ChainTraceEntry[])[]
  games?: number
  summary?: ChainSummaryLike | null
  warnings?: readonly string[]
  generatedAt?: string
}

/** 组合内的一棵树（装载侧解析 planRef 得到；planPath/source 仅溯源用） */
export interface ChainStatsPortfolioTree extends ChainLayerTree {
  layer: ChainLayerKey
  /** single 层的 label；general 为 null */
  label: string | null
  planId: string
  planPath: string | null
  /** run-dir = run 目录内文件；manifest-ref = manifest 引用路径直命中；search = 祖先子树搜索命中 */
  source: "run-dir" | "manifest-ref" | "search"
}

const GUARDS = [
  "netContribution 只在链存在正反读对时非 null（无兜底读对的链看 conversion，勿跨链直接比较）。",
  "conversion = 读者总命中 / max(flagsSet, 1)；旗标置位 0 而读者有命中（>1 的读数）= 该旗标由本树之外的层置位或计数异常，属信号不是噪声。",
  "计数字段以 summary.json 聚合为准，summary 缺该映射的旧产物回落逐局 trace；两者不一致逐键列在 counting.mismatches（取值不变）。",
  "diluted = 规则的序列字段引用（plan.flag/plan.turnFlag/self.lastActionCase/self.skillUsedThisTurn.*/self.cardPlayedThisTurn.*）至少 1 处且**全部**落在 anyOf 组内（顶层合取 0 处）；不限于旗标读者，F3 实体可观察性字段不计入该判据。",
  "orphanReads / deadEndFlags 按**旗标名**去重计数（与 pattern-stats.ts 同源）；规则级明细见 orphanReaderRefList，链行内不含 orphan 读者。",
  "inversePair：then 逐字节相同（JSON.stringify 键序稳定）且一正（== true）一反（== false）读同名旗标；同 thenKey 组内按 ruleRef 排序 1:1 贪心配对，同一反读规则的 hitsFalse 至多计一次（pattern-stats 的 inverseReadPairs 为组内全配对数，多正一负时本工具的对数更少）。",
  "disabled（P1-5，writer 行 `av…,dN` / 表内 `avail(dN)`）是 availability 的**嵌套子读数**（本侧出战角色被控使主动技能全废，良性）——**只作细分展示**，constraint 换算仍是 thenMiss − availability − previewFiltered，**不得再减 disabled**；旧产物/未细分的条目按 0（行内不出现 `dN`）。",
  // 注：本行「组合树直接报错」在 v1 已过时（同一 CLI 现在自动分流 portfolio 模式），
  // 但为保持单树 run 的输出逐字节不变而原样保留；portfolio 模式用 PORTFOLIO_GUARDS 替换本行。
  "v1 只支持单树 run（plan.sideN.json）；组合树（portfolio.sideN.json）直接报错——分层归因是扩展点。",
]

/** portfolio 模式替换上一条「单树模式」护栏（前 6 条通用口径完全一致） */
const PORTFOLIO_GUARDS = [
  "portfolio 模式：general 树与各 single 树**分别**跑同一链判据（ruleRef 带层前缀 general: / single:<label>:），再按**旗标名（作用域+名字）跨层合并**成链——writers/readers 可来自不同层（crossLayer=true），因为两层共享同一 flag 集（PlanPlayerIO 单实例）是设计特性。",
  "flagsSet 计数**不分层**（trace 条目本就不带层信息，键为 game:<name> / turn:<name>）；perRule 四读数按键的层前缀归属到对应层的规则行，不在已装载层内的键列在 counting.unattributedRules。",
  "zeroChainLayers = 组合内 zeroChainPlan 为真的层数（逐层判据）；顶层 zeroChainPlan / chains 以跨层合并后的链为准——单层内写而无读、另一层读而写无的旗标在组合层面是一条 crossLayer 链，不算 dead-end / orphan。",
]

/** 正反读对：同 thenKey 组内 positive × negative 按 ruleRef 排序 1:1 贪心配对 */
function inversePairsOf(readers: readonly ChainReaderRef[], counts: (ref: string) => RuleCounts): ChainStatsInversePair[] {
  const byThen = new Map<string, ChainReaderRef[]>()
  for (const r of readers) {
    const key = JSON.stringify(r.then)
    byThen.set(key, [...(byThen.get(key) ?? []), r])
  }
  const pairs: ChainStatsInversePair[] = []
  for (const group of byThen.values()) {
    const positives = group.filter((r) => r.polarity === "positive").sort((a, b) => a.ruleRef.localeCompare(b.ruleRef))
    const negatives = group.filter((r) => r.polarity === "negative").sort((a, b) => a.ruleRef.localeCompare(b.ruleRef))
    const n = Math.min(positives.length, negatives.length)
    for (let i = 0; i < n; i++) {
      pairs.push({
        ruleRefTrue: positives[i].ruleRef,
        ruleRefFalse: negatives[i].ruleRef,
        hitsTrue: counts(positives[i].ruleRef).hits,
        hitsFalse: counts(negatives[i].ruleRef).hits,
      })
    }
  }
  return pairs.sort((a, b) => `${a.ruleRefTrue}|${a.ruleRefFalse}`.localeCompare(`${b.ruleRefTrue}|${b.ruleRefFalse}`))
}

/** 链模型 + 计数视图 → 链报告行（含 portfolio 模式的 layers / crossLayer 透传） */
function chainRowsOf(
  model: PlanFlagModel,
  counts: (ref: string) => RuleCounts,
  flagsSetOf: (flag: string) => number,
): { chains: ChainStatsChain[]; chainRules: Set<string> } {
  const diluted = new Set(model.dilutedReaderRefs)
  const chainRules = new Set<string>()
  const chains: ChainStatsChain[] = model.chains.map((chain) => {
    const writers: ChainStatsWriterRow[] = chain.writers.map((w) => {
      chainRules.add(w.ruleRef)
      const c = counts(w.ruleRef)
      return {
        ruleRef: w.ruleRef,
        priority: w.priority,
        then: w.then,
        hits: c.hits,
        thenMiss: c.thenMiss,
        avail: c.availability,
        previewFiltered: c.previewFiltered,
        // P1-5 细分读数（嵌套在 avail 内）；constraint 减除式保持不变（不得再减 disabled）
        disabled: c.disabled,
        constraint: Math.max(0, c.thenMiss - c.availability - c.previewFiltered),
      }
    })
    const readers: ChainStatsReaderRow[] = chain.readers.map((r) => {
      chainRules.add(r.ruleRef)
      const c = counts(r.ruleRef)
      return {
        ruleRef: r.ruleRef,
        priority: r.priority,
        diluted: diluted.has(r.ruleRef),
        hits: c.hits,
        thenMiss: c.thenMiss,
        constraint: Math.max(0, c.thenMiss - c.availability - c.previewFiltered),
        everEvaluated: c.hits + c.thenMiss > 0,
      }
    })
    const readerHits = readers.reduce((s, r) => s + r.hits, 0)
    const flagsSet = flagsSetOf(chain.flag)
    const inversePairs = inversePairsOf(chain.readers, counts)
    const hitsFalseSum = inversePairs.reduce((s, p) => s + p.hitsFalse, 0)
    return {
      flag: chain.flag,
      scope: chain.scope,
      writers,
      readers,
      flagsSet,
      conversion: readerHits / Math.max(flagsSet, 1),
      inversePairs,
      netContribution: inversePairs.length === 0 ? null : readerHits / (readerHits + hitsFalseSum),
      ...(chain.layers !== undefined ? { layers: chain.layers } : {}),
      ...(chain.crossLayer !== undefined ? { crossLayer: chain.crossLayer } : {}),
    }
  })
  return { chains, chainRules }
}

/** 报告装配（单树与 portfolio 共用尾部：totals / counting / 静态清单 / 告警 / 护栏） */
function finalizeReport(opts: {
  runDir: string
  side: 0 | 1
  planId: string
  games: number
  chains: ChainStatsChain[]
  chainRules: Set<string>
  model: PlanFlagModel
  warnings: string[]
  counting: ChainStatsReport["counting"]
  guards: readonly string[]
  portfolio?: ChainStatsPortfolioInfo
  /** L1-FIX1：budget 归因汇总（null / 缺省 ⇒ 报告不落键，旧形状逐字节不变） */
  thenMissBudget?: ChainStatsThenMissBudget | null
  generatedAt?: string
}): ChainStatsReport {
  return {
    runDir: opts.runDir,
    side: opts.side,
    planId: opts.planId,
    games: opts.games,
    chains: opts.chains,
    zeroChainPlan: opts.chains.length === 0,
    totals: {
      flagsSet: opts.chains.reduce((s, c) => s + c.flagsSet, 0),
      chainRules: opts.chainRules.size,
      deadEndFlags: opts.model.deadEndFlags.length,
      orphanReads: opts.model.orphanReadFlags.length,
      dilutedReaders: opts.model.dilutedReaderRefs.length,
      inversePairs: opts.chains.reduce((s, c) => s + c.inversePairs.length, 0),
    },
    generatedAt: opts.generatedAt ?? new Date().toISOString(),
    counting: opts.counting,
    deadEndFlagList: opts.model.deadEndFlags,
    orphanReadFlagList: opts.model.orphanReadFlags,
    orphanReaderRefList: opts.model.orphanReaderRefs,
    dilutedReaderRefList: opts.model.dilutedReaderRefs,
    warnings: opts.warnings,
    guards: [...opts.guards],
    ...(opts.portfolio !== undefined ? { portfolio: opts.portfolio } : {}),
    // L1-FIX1：budget 归因（null / undefined ⇒ 键省略；无 budget 的臂报告逐字节不变）
    ...(opts.thenMissBudget != null ? { thenMissBudget: opts.thenMissBudget } : {}),
  }
}

/** 纯函数：计划 + trace 计数视图（+ summary 聚合）→ 报告对象（单树 v1 口径） */
export function buildChainStatsReport(input: ChainStatsBuildInput): ChainStatsReport {
  const model = collectFlagChains(input.plan)
  const agg = aggregateChainTraces(input.traces)
  const resolved = resolveChainCounts(agg, input.summary)
  const counts = (ref: string): RuleCounts => resolved.perRule.get(ref) ?? emptyRuleCounts()
  const { chains, chainRules } = chainRowsOf(model, counts, (flag) => resolved.flagsSet.get(flag) ?? 0)

  const games = input.games ?? input.traces.length
  const warnings = [...(input.warnings ?? [])]
  if (input.summary?.games !== undefined && input.summary.games !== games) {
    warnings.push(`summary.games=${input.summary.games} 与可读 trace 局数 ${games} 不一致（按 trace 聚合）`)
  }
  if (resolved.mismatches.length > 0) {
    warnings.push(`summary.json 与逐局 trace 交叉核对有 ${resolved.mismatches.length} 处不一致（见 counting.mismatches；取值以 summary 为准）`)
  }
  if (model.deadEndFlags.length > 0) warnings.push(`写了无读的旗标 ${model.deadEndFlags.length} 个：${model.deadEndFlags.join(", ")}`)
  if (model.orphanReadFlags.length > 0) warnings.push(`读了无写的旗标 ${model.orphanReadFlags.length} 个：${model.orphanReadFlags.join(", ")}`)

  return finalizeReport({
    runDir: input.runDir,
    side: input.side,
    planId: input.planId ?? input.plan.planId,
    games,
    chains,
    chainRules,
    model,
    warnings,
    counting: {
      entries: agg.entries,
      fieldSource: resolved.fieldSource,
      summaryPresent: input.summary !== undefined && input.summary !== null,
      flagsSetSource: "trace",
      mismatches: resolved.mismatches,
    },
    guards: GUARDS,
    thenMissBudget: thenMissBudgetAttributionOf(input.traces, input.summary),
    generatedAt: input.generatedAt,
  })
}

/** ruleRef（可能带层前缀）→ 层键；无层前缀（遗留单树键）= null */
function layerKeyOfRuleRef(key: string): ChainLayerKey | null {
  const m = /^(?:add:)?general:/.exec(key)
  if (m) return "general"
  const single = /^(?:add:)?single:([^:]+):/.exec(key)
  if (single) return `single:${single[1]}`
  return null
}

/**
 * 纯函数：portfolio（两层组合）→ 报告对象。
 *
 * - 各层分别跑单树判据（`portfolio.layers[].zeroChainPlan`）；
 * - 链按旗标名跨层合并、ruleRef 带层前缀、跨层链标 `crossLayer`；
 * - perRule 四读数按层前缀归属到对应层的规则行（键的层不在已装载层内 → counting.unattributedRules + warning）；
 * - flagsSet 逐名计数不分层（trace 条目本就不带层信息）。
 */
export function buildChainStatsPortfolioReport(input: ChainStatsPortfolioBuildInput): ChainStatsReport {
  const trees = input.trees
  const model = collectPortfolioFlagChains(trees)
  const agg = aggregateChainTraces(input.traces)
  const resolved = resolveChainCounts(agg, input.summary)
  const counts = (ref: string): RuleCounts => resolved.perRule.get(ref) ?? emptyRuleCounts()
  const { chains, chainRules } = chainRowsOf(model, counts, (flag) => resolved.flagsSet.get(flag) ?? 0)

  const layers: ChainStatsLayerStats[] = trees.map((t) => {
    const m = collectFlagChains(t.plan)
    return {
      layer: t.layer,
      label: t.label,
      planId: t.planId,
      planPath: t.planPath,
      chains: m.chains.length,
      zeroChainPlan: m.chains.length === 0,
      deadEndFlags: m.deadEndFlags.length,
      orphanReads: m.orphanReadFlags.length,
      dilutedReaders: m.dilutedReaderRefs.length,
    }
  })
  const zeroChainLayers = layers.filter((l) => l.zeroChainPlan).length
  const unattributedRules = [...resolved.perRule.keys()]
    .filter((k) => {
      const lk = layerKeyOfRuleRef(k)
      return lk === null || !layers.some((l) => l.layer === lk)
    })
    .sort()
  const portfolio: ChainStatsPortfolioInfo = {
    portfolioId: input.portfolioId,
    routed: input.routing,
    layers,
    zeroChainLayers,
    unresolvedLayers: [...(input.unresolvedLayers ?? [])],
  }

  const games = input.games ?? input.traces.length
  const warnings = [...(input.warnings ?? [])]
  if (input.summary?.games !== undefined && input.summary.games !== games) {
    warnings.push(`summary.games=${input.summary.games} 与可读 trace 局数 ${games} 不一致（按 trace 聚合）`)
  }
  if (resolved.mismatches.length > 0) {
    warnings.push(`summary.json 与逐局 trace 交叉核对有 ${resolved.mismatches.length} 处不一致（见 counting.mismatches；取值以 summary 为准）`)
  }
  if (model.deadEndFlags.length > 0) warnings.push(`写了无读的旗标 ${model.deadEndFlags.length} 个：${model.deadEndFlags.join(", ")}`)
  if (model.orphanReadFlags.length > 0) warnings.push(`读了无写的旗标 ${model.orphanReadFlags.length} 个：${model.orphanReadFlags.join(", ")}`)
  if (zeroChainLayers > 0) {
    warnings.push(`组合内 ${zeroChainLayers} 层无旗标链（0链计数+1）：${layers.filter((l) => l.zeroChainPlan).map((l) => l.layer).join(", ")}`)
  }
  if (chains.some((c) => c.crossLayer === true)) {
    const cross = chains.filter((c) => c.crossLayer === true).map((c) => c.flag)
    warnings.push(`跨层链 ${cross.length} 条（单层写旗标、另一层读）：${cross.join(", ")}`)
  }
  if (portfolio.unresolvedLayers.length > 0) {
    warnings.push(`组合内 ${portfolio.unresolvedLayers.length} 个 single 层的 planRef 不可解析（未纳入静态链模型；层级计数可能缺静态归属）：${portfolio.unresolvedLayers.map((u) => u.label).join(", ")}`)
  }
  if (unattributedRules.length > 0) {
    warnings.push(`perRule 有 ${unattributedRules.length} 个键的层前缀不在已装载层内：${unattributedRules.slice(0, 8).join(", ")}${unattributedRules.length > 8 ? " ..." : ""}`)
  }
  const routedLabel = input.routing.mode === "single" ? input.routing.label : null
  if (routedLabel !== null && !layers.some((l) => l.label === routedLabel)) {
    warnings.push(`本 run 路由到 single:${routedLabel}，但该层未纳入静态链模型（planRef 不可解析？）`)
  }

  const generalLayer = layers.find((l) => l.label === null)
  return finalizeReport({
    runDir: input.runDir,
    side: input.side,
    planId: generalLayer?.planId ?? trees[0]?.planId ?? "",
    games,
    chains,
    chainRules,
    model,
    warnings,
    counting: {
      entries: agg.entries,
      fieldSource: resolved.fieldSource,
      summaryPresent: input.summary !== undefined && input.summary !== null,
      flagsSetSource: "trace",
      mismatches: resolved.mismatches,
      unattributedRules,
    },
    guards: [...GUARDS.slice(0, GUARDS.length - 1), ...PORTFOLIO_GUARDS],
    portfolio,
    thenMissBudget: thenMissBudgetAttributionOf(input.traces, input.summary),
    generatedAt: input.generatedAt,
  })
}

// ── report.md ──────────────────────────────────────────────────────────

/** 无链树的一行说明（zeroChainPlan）——reflect 的 `# Intent mesh` 段与 report.md 共用（单一来源） */
export const CHAIN_STATS_ZERO_LINE = "no flag chains in this plan (zeroChainPlan) — the tree has no sets/setsTurn writers or plan.flag/plan.turnFlag readers"

/** 读者标记：正反读对的**反读侧**（`== false`）/ 读侧稀释（diluted），按固定序拼接 */
function chainReaderMarkers(row: ChainStatsReaderRow, inverseFalseRefs: ReadonlySet<string>): string {
  const marks: string[] = []
  if (inverseFalseRefs.has(row.ruleRef)) marks.push("INVERSE")
  if (row.diluted) marks.push("diluted")
  return marks.length > 0 ? `(${marks.join(",")})` : ""
}

/**
 * 单条链一行（字段序 = 反射注入段模板；portfolio 增量字段追加在尾部）。
 *
 * 单一来源：reflect 的 `# Intent mesh` 段（chains 子节）与 `plan:mesh-stats` 的 report.md
 * 都经本函数渲染，避免两处各写一份导致字段漂移（`cli/flag-chains-section.ts` 的
 * `chainLine` 即本函数的薄别名，输出逐字节不变）。
 */
export function renderChainStatsLine(chain: ChainStatsChain): string {
  // INVERSE 标在反读侧（ruleRefFalse）：hitsFalse 才是 netContribution 的分母增量
  const inverseFalseRefs = new Set(chain.inversePairs.map((p) => p.ruleRefFalse))
  const writers = chain.writers
    // P1-5：disabled 子读只在 > 0 时括注（`av1,d2`）——0 时输出与旧产物逐字节一致
    .map((w) => `${w.ruleRef} hits${w.hits}/thenMiss${w.thenMiss}(av${w.avail}${w.disabled > 0 ? `,d${w.disabled}` : ""},constraint${w.constraint})`)
  const readers = chain.readers
    .map((r) => `${r.ruleRef} hits${r.hits}${chainReaderMarkers(r, inverseFalseRefs)}`)
  const everEvaluated = chain.readers.map((r) => `${r.priority}:${r.everEvaluated}`)
  const parts = [
    `chain ${chain.flag}`,
    `— writers [${writers.join(", ")}]`,
    `→ readers [${readers.join(", ")}]`,
    `— flagsSet ${chain.flagsSet}`,
    // 无读者时 conversion（读者命中 / max(flagsSet,1)）不可观测 → n/a
    `— conversion ${chain.readers.length === 0 ? "n/a" : fixed2(chain.conversion)}`,
    `— netContribution ${chain.netContribution === null ? "n/a" : fixed3(chain.netContribution)}`,
    `— everEvaluated [${everEvaluated.join(",")}]`,
  ]
  if (chain.layers !== undefined) parts.push(`— layers [${chain.layers.join(", ")}]`)
  if (chain.crossLayer === true) parts.push("— cross-layer")
  return parts.join(" ")
}

/** 两位小数（conversion 口径：读者总命中 / max(flagsSet,1)） */
function fixed2(v: number): string {
  return v.toFixed(2)
}

/** 三位小数（netContribution 口径：读者命中 /(读者命中 + 正反读对 hitsFalse 之和)） */
function fixed3(v: number): string {
  return v.toFixed(3)
}

function pct(v: number | null): string {
  return v === null ? "n/a" : `${(v * 100).toFixed(1)}%`
}

function shortThen(then: ActionSpecV1): string {
  const s = JSON.stringify(then)
  return s.length > 72 ? `${s.slice(0, 69)}...` : s
}

function chainTable(chain: ChainStatsChain): string[] {
  const out: string[] = []
  out.push("| role | ruleRef | priority | hits | thenMiss | avail | previewFiltered | constraint | diluted | everEvaluated | then |")
  out.push("|---|---|---:|---:|---:|---:|---:|---:|---|---|---|")
  for (const w of chain.writers) {
    // avail 单元格内嵌 disabled 子读（`1(d2)`），disabled = 0 时与旧表逐字节一致
    const availCell = `${w.avail}${w.disabled > 0 ? `(d${w.disabled})` : ""}`
    out.push(`| writer | ${w.ruleRef} | ${w.priority} | ${w.hits} | ${w.thenMiss} | ${availCell} | ${w.previewFiltered} | ${w.constraint} | — | — | ${shortThen(w.then)} |`)
  }
  for (const r of chain.readers) {
    out.push(`| reader | ${r.ruleRef} | ${r.priority} | ${r.hits} | ${r.thenMiss} | — | — | ${r.constraint} | ${r.diluted ? "yes" : "no"} | ${r.everEvaluated ? "yes" : "no"} | — |`)
  }
  if (chain.writers.length === 0 && chain.readers.length === 0) out.push("| （空链） | | | | | | | | | | |")
  return out
}

/** 纯函数：报告对象 → report.md 文本（每链一张小表 + totals 行 + zeroChainPlan 警告行） */
export function renderChainStatsMarkdown(report: ChainStatsReport): string {
  const out: string[] = []
  out.push("# plan:chain-stats 报告（旗标链净贡献）")
  out.push("")
  out.push(`- generatedAt: ${report.generatedAt}`)
  out.push(`- runDir: ${report.runDir}`)
  out.push(`- side: ${report.side} ｜ planId: ${report.planId} ｜ games: ${report.games}`)
  out.push(`- 计数来源：perRule hits=${report.counting.fieldSource.hits} / thenMiss=${report.counting.fieldSource.thenMiss} / availability=${report.counting.fieldSource.availability} / previewFiltered=${report.counting.fieldSource.previewFiltered}；flagsSet=trace（summary 不聚合旗标）`)
  out.push(`- 交叉核对：summary.json ${report.counting.summaryPresent ? "有" : "缺（全部回落 trace）"}，逐局 trace 复算不一致 ${report.counting.mismatches.length} 处 ｜ 聚合条目 ${report.counting.entries}`)
  for (const m of report.counting.mismatches.slice(0, 10)) out.push(`  - ${m.ruleRef} ${m.field}: summary=${m.summary} trace=${m.trace}`)
  if (report.counting.mismatches.length > 10) out.push(`  - （其余 ${report.counting.mismatches.length - 10} 处见 report.json）`)
  if (report.counting.unattributedRules !== undefined) {
    out.push(`- 层归属：perRule 键的层前缀不在已装载层内 ${report.counting.unattributedRules.length} 个${report.counting.unattributedRules.length > 0 ? `（${report.counting.unattributedRules.slice(0, 8).join(", ")}${report.counting.unattributedRules.length > 8 ? " ..." : ""}）` : ""}`)
  }
  if (report.thenMissBudget !== undefined) {
    // L1-FIX1：增量行（既有行的字节不变）——只读读数，**不参与** constraint 换算。
    const b = report.thenMissBudget
    const entries = Object.entries(b.byRule).sort((a, c) => c[1] - a[1] || a[0].localeCompare(c[0]))
    const top = Object.fromEntries(entries.slice(0, 10))
    out.push(`- 预算闸归因（'thenMissBudget'，增量叠加读数，来源=${b.source}）：${b.total} 次 / ${entries.length} 条规则，top: ${JSON.stringify(top)}${entries.length > 10 ? `，+${entries.length - 10} more` : ""}`)
    out.push("- 口径：这些 thenMiss 的 `when` 为真、且在**未过滤**的候选面上存在匹配候选，但匹配候选全被执行期骰预算硬闸（`budget.perTurn[]`）滤除 ⇒ 既有三分在上表里仍把它们记成 availability（良性）；本行是**叠加归因**（不是三分的第四个子集），**不得**据此给树加可用性闸——杠杆是顶层 `budget` 本身；本读数不参与 constraint 换算。")
  }
  out.push("")
  if (report.portfolio !== undefined) {
    const p = report.portfolio
    const routed = p.routed.mode === "single" ? `single:${p.routed.label}` : "general-only"
    out.push("## portfolio（两层组合）")
    out.push("")
    out.push(`- portfolioId: ${p.portfolioId ?? "（sidecar 未记）"} ｜ 本 run routing: ${routed}`)
    out.push(`- 层数 ${p.layers.length}（general + ${p.layers.filter((l) => l.label !== null).length} single）｜ zeroChainLayers ${p.zeroChainLayers}（无链层数）`)
    out.push("")
    out.push("| layer | planId | chains | zeroChainPlan | deadEndFlags | orphanReads | dilutedReaders | planPath |")
    out.push("|---|---|---:|---|---:|---:|---:|---|")
    for (const l of p.layers) {
      out.push(`| ${l.layer} | ${l.planId} | ${l.chains} | ${l.zeroChainPlan ? "yes" : "no"} | ${l.deadEndFlags} | ${l.orphanReads} | ${l.dilutedReaders} | ${l.planPath ?? "—"} |`)
    }
    out.push("")
    if (p.unresolvedLayers.length > 0) {
      out.push(`> ⚠ 未纳入组合的 single 层 ${p.unresolvedLayers.length} 个：${p.unresolvedLayers.map((u) => `${u.label}（planRef=${u.planRef}）`).join("，")}`)
      out.push("")
    }
    if (p.zeroChainLayers > 0) {
      out.push(`> ⚠ zeroChainLayers=${p.zeroChainLayers}：${p.layers.filter((l) => l.zeroChainPlan).map((l) => l.layer).join(", ")} 无旗标链（0链计数+1，逐层判据）。`)
      out.push("")
    }
  }
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const g of report.guards) out.push(`- ${g}`)
  out.push("")
  out.push("## totals")
  out.push("")
  out.push("| chains | flagsSet | chainRules | deadEndFlags | orphanReads | dilutedReaders | inversePairs |")
  out.push("|---:|---:|---:|---:|---:|---:|---:|")
  const t = report.totals
  out.push(`| ${report.chains.length} | ${t.flagsSet} | ${t.chainRules} | ${t.deadEndFlags} | ${t.orphanReads} | ${t.dilutedReaders} | ${t.inversePairs} |`)
  out.push("")
  if (report.zeroChainPlan) {
    out.push(report.portfolio !== undefined
      ? "> ⚠ zeroChainPlan=true：组合内跨层合并后无旗标链（0链计数+1）——各层都没有 `sets`/`setsTurn` 规则，链净贡献判据在本组合上不适用。"
      : "> ⚠ zeroChainPlan=true：该树无旗标链（0链计数+1）——没有任何 `sets`/`setsTurn` 规则，链净贡献判据在本树上不适用。")
    out.push("")
  }
  if (report.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of report.warnings) out.push(`- ${w}`)
    out.push("")
  }
  out.push("## 逐链")
  out.push("")
  if (report.chains.length === 0) {
    out.push("（无链：该树未声明任何 `sets`/`setsTurn`。）")
    out.push("")
  }
  for (const chain of report.chains) {
    const readerHits = chain.readers.reduce((s, r) => s + r.hits, 0)
    const layerNote = chain.layers !== undefined
      ? ` ｜ layers=${chain.layers.join(", ")} ｜ crossLayer=${chain.crossLayer === true ? "true" : "false"}`
      : ""
    out.push(`### \`${chain.flag}\`（scope=${chain.scope}${layerNote}）`)
    out.push("")
    out.push(`- writers ${chain.writers.length} ｜ readers ${chain.readers.length} ｜ flagsSet ${chain.flagsSet} ｜ 读者命中 ${readerHits}`)
    out.push(`- conversion ${pct(chain.conversion)} ｜ netContribution ${pct(chain.netContribution)}${chain.netContribution === null ? "（无正反读对）" : ""} ｜ inversePairs ${chain.inversePairs.length}`)
    if (chain.inversePairs.length > 0) {
      out.push("")
      out.push("| ruleRefTrue | ruleRefFalse | hitsTrue | hitsFalse |")
      out.push("|---|---|---:|---:|")
      for (const p of chain.inversePairs) out.push(`| ${p.ruleRefTrue} | ${p.ruleRefFalse} | ${p.hitsTrue} | ${p.hitsFalse} |`)
    }
    out.push("")
    out.push(...chainTable(chain))
    out.push("")
  }
  return out.join("\n")
}
