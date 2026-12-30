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
 * mesh-stats — GamePlanV2 意图网（intent 层）的**静态 + trace 读数**纯函数层。
 *
 * 设计文档：docs/plans/2026-09-15-strategy-mesh-unification.md §6.1（指标表）、
 * §6.2（机械可达性）、§6.3（harness 计数器，P0 只出纯函数读数）。
 * 风格与 chain-stats.ts 同层：静态侧（计划结构）与 trace 侧（运行读数）分节、
 * 纯函数、零 IO、零网络、零引擎。CLI 薄壳与 reflect 注入段属 P3。
 *
 * 判据边界（**零假阳性优先**，与 fields-lint「warning 从不阻断」同哲学）：
 * - 只报两条机械规则：① 恒真入口遮蔽 ② 恒真边遮蔽 + 图论不可达（§6.2）；
 * - **不做条件蕴含/互斥判定**（代价高且会产生假阳性）——判定不了的边落 `unknown`，
 *   `unknown` **禁止**被渲染成死边（§9.1 风险 4）。
 *
 * 与 chain-stats.ts 的关系：旗标链读数原样保留为子节（§6.1 表末行），本模块只新增
 * 意图/边维度；trace 计数视图复用 chain-stats.ts 的 `aggregateChainTraces`，
 * 因此 `constraint = thenMiss − availability − previewFiltered`（下界 0）的判据
 * 与链侧**同一实现**（chain-stats.ts 的 `chainRowsOf`）。
 * P1-5（2026-09-20）：disabled 是 availability 的**嵌套子读数**，行内并列渲染（`,dN`，
 * 仅 > 0 时出现）**只作细分展示**；constraint 减除式不变，**不得再减 disabled**。
 */

import { isAnyOfWhenCondition, type DecisionRuleV1, type GamePlanPhaseV1, type WhenConditionV1 } from "./game-plan-v1.js"
import {
  intentRuleRefOf,
  intentScriptRuleRefOf,
  isTautologicalWhen,
  type IntentEdgeV2,
  type IntentKindV2,
  type AfterExhaustedV2,
  type IntentTransitionReasonV2,
  type IntentVerdictV2,
  type PlanIntentV2,
  type ScriptEventV2,
  type ScriptPolicyV2,
} from "./game-plan-v2.js"
import { parseRuleKey } from "./rule-key.js"
import {
  aggregateChainTraces,
  CHAIN_STATS_ZERO_LINE,
  isChainSequenceField,
  renderChainStatsLine,
  type ChainStatsReport,
  type ChainTraceEntry,
} from "./chain-stats.js"

// ── 输入：计划结构视图 + trace 计数视图 ─────────────────────────────────

/**
 * 计划结构视图：GamePlanV1 与 GamePlanV2 都适配（V1 无 `intents` ⇒ 空意图网 =
 * 退化情形，静态读数全 0/空；`zeroIntent === true`）。
 */
export interface MeshPlanInput {
  rules?: DecisionRuleV1[]
  phases?: GamePlanPhaseV1[]
  intents?: PlanIntentV2[]
}

/**
 * trace 条目的意图视图（§4.4 两个增量键的**局部结构类型**）。
 * 刻意不 import plan-player-io.ts（P1 才接线）：本层是纯读数，接受结构兼容对象即可。
 */
export interface MeshTraceIntentRef {
  /** 本决策生效的意图（null = 全局链决策，即无活跃意图） */
  id: string | null
  /** 上一动作引发的转移/判定原因（null = 无转移） */
  transition: IntentTransitionReasonV2 | null
  /** 转移来源意图（entry 时为 null） */
  from: string | null
  /** 决策时点的 intentActionsSinceEntry */
  actions: number
  /** 进入时点的 entry_priority（可选，溯源用） */
  entryPriority?: number
}

/** trace 条目的计数视图（字段口径同 chain-stats.ts 的 ChainTraceEntry + §4.4 增量键） */
export interface MeshTraceEntry {
  /** 命中规则的归因键（意图局部规则形如 `intent:<id>:global:<p>`）；无命中 = null */
  matchedRuleKey: string | null
  thenMiss?: readonly string[]
  thenMissAvailability?: readonly string[]
  thenMissPreviewFiltered?: readonly string[]
  /** P1-5 增量键：disabled 子集（availability 的嵌套子读；旧 trace / 未细分 ⇒ 缺省 `[]`） */
  thenMissDisabled?: readonly string[]
  /** §4.4 增量键（旧 trace 无此键 = 该决策点没有意图层参与） */
  intent?: MeshTraceIntentRef
  /** §4.4 增量键：判定的触发记录（同一决策点至多一条） */
  intentVerdict?: { id: string; verdict: IntentVerdictV2 }
  /** 执行策略增量记录（可选；按 intentExecutionPolicy 分组统计用） */
  intentPolicy?: { policy?: string }
  /**
   * 方案 B P2 增量键：条目级脚本事件（trace 的 `script` 键；旧 trace / 无脚本参与 ⇒ 缺省）。
   * **不 import plan-player-io/trace**：与 `intent` 同法，本层只接受结构兼容对象。
   */
  script?: MeshTraceScriptRef
}

/** 方案 B P2：trace 的条目级 `script` 键（§5.1 + P2 的 `id` / `events` 两个增量） */
export interface MeshTraceScriptRef {
  /** 脚本所属意图 id（归因键 `intent:<id>:script:<k>` 的 `<id>`） */
  intent: string
  /** 终局事件的步序（= `steps` 下标；`exhausted` / `restart` = `steps.length`） */
  step: number
  event: ScriptEventV2
  /** 仅策略类事件（`checkpoint_fail` / `step_miss`）落键 */
  policy?: ScriptPolicyV2
  /** P2：该步的 `id`（写了才落） */
  id?: string
  /**
   * P2：本决策点该层的**完整事件序列**（仅 ≥2 项时落键；上三键 = 末项）。
   * 缺省 ⇒ 序列 = `[{step, event, policy?}]`（单一终局事件）。
   */
  events?: ReadonlyArray<{ step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }>
}

/** 脚本事件计数（P2；`exhausted` / `restart` 是整脚本级——步序越界，不落逐步行） */
export interface MeshScriptEventCounts {
  advance: number
  stepMiss: number
  checkpointFail: number
  abort: number
  exhausted: number
  restart: number
}

/** 逐步行的事件计数（步序绑定的四个事件；`exhausted` / `restart` 见 MeshIntentScript.events） */
export type MeshScriptStepEvents = Omit<MeshScriptEventCounts, "exhausted" | "restart">

/** 逐步脚本读数（ruleRef = `intent:<id>:script:<k>`；hits/thenMiss 三分与局部规则同一口径） */
export interface MeshScriptStepRow extends MeshRuleCounts {
  ruleRef: string
  /** 步序（= steps 下标；`exhausted` / `restart` 不在逐步行里） */
  step: number
  /** 该步的 `id`（写了才有；trace 只作读数，不参与归因） */
  id?: string
  /** checkpoint 省略或 `[]`（恒真；合法形态，仅作读数） */
  tautologicalCheckpoint: boolean
  /** 该步的 trace 事件计数（advance / step_miss / checkpoint_fail / abort） */
  events: MeshScriptStepEvents
}

/**
 * 逐意图脚本读数（P2；`MeshTraceReadout.scripts` 的元素）。
 *
 * 口径：
 * - **静态声明面**：rows 覆盖**全部**声明步（含零命中步——与 `MeshIntentTrace.rules` 同法，
 *   这样"脚本写了但从未走到某步"是显式 0，而不是缺席）；
 * - **trace 超出声明面**的步序（旧产物 / 计数异常）追加为额外行（ruleRef 可解析）；
 * - `afterExhausted` 缺省 = `"fallback-to-rules"`（与执行期 `afterExhaustedModeOf` 同判据）；
 * - hits / thenMiss 三分来自 chain-stats 的同一聚合（脚本键与局部规则键同域）；
 * - `events` = 整脚本事件聚合（含 `exhausted` / `restart`）。
 */
export interface MeshIntentScript {
  id: string
  /** 声明的步数（0 = 只在 trace 里出现过脚本事件、静态树没有声明） */
  steps: number
  /** 耗尽行为（缺省 `fallback-to-rules`；`restart` = 游标归零重跑） */
  afterExhausted: AfterExhaustedV2
  /** 逐步读数（步序升序；含零命中步） */
  rows: MeshScriptStepRow[]
  /** 步级聚合（= rows 求和） */
  totals: MeshRuleCounts
  /** 整脚本事件聚合（trace 侧） */
  events: MeshScriptEventCounts
}

// ── 静态侧（§6.1 静态行 + §6.2 可达性）─────────────────────────────────

/** 声明边的站点（from 由所属意图决定；trace 侧只有 from→to 粒度，见 guards） */
export interface MeshEdgeSite {
  /** 源意图 id（声明边所属的 intents[i].id） */
  from: string
  /** 目标意图 id（声明值，未必是已声明意图——闭合性由校验 #2 负责） */
  to: string
  priority: number
  /** 恒真条件（省略或 `[]`；`evaluateWhenAll([])` = true） */
  tautological: boolean
  /** 完整键 `from->to@priority`（声明边唯一标识；同源 to+priority 唯一由校验 #3 保证） */
  key: string
  /** 对键 `from->to`（trace 侧只有这一粒度：§4.4 不记录边 priority） */
  pairKey: string
}

/** §6.2 的 unknown 桶：本轮**不判定**的东西（条件蕴含关系不做） */
export interface MeshUnknownBucket {
  /** 条件非恒真、端点可达且未被遮蔽的边（求值结果不可静态预测，**不是死边**） */
  edges: string[]
  /** 非恒真入口的意图（能否真进入取决于条件求值） */
  entryIntents: string[]
  note: string
}

/** 静态模型（计划 → 意图网结构 + 机械可达性） */
export interface MeshStaticModel {
  intents: PlanIntentV2[]
  intentIds: string[]
  edges: MeshEdgeSite[]
  /** 意图 id → 出边（priority 降序；平票保持声明顺序） */
  outEdges: Map<string, MeshEdgeSite[]>
  /** 意图 id → 入边（声明顺序） */
  inEdges: Map<string, MeshEdgeSite[]>
  /** 无入边且无出边，且**非唯一意图**（§6.1：单个意图不算孤立——终局意图合法） */
  orphanIntents: string[]
  /** 恒真 `entry_when` 中被更高优先级恒真入口遮蔽者（§6.2 entryShadowed；校验 #4 已拦） */
  entryShadowedIntents: string[]
  /** 恒真 `entry_when` 里优先级最高者（E_eff 的 `i*`），无恒真入口 = null */
  tautologicalEntryWinner: string | null
  /** E_eff：非恒真入口 ∪ {最高优先级恒真入口} */
  effectiveEntries: string[]
  /** 从 E_eff 出发在声明边上的可达闭包 R */
  reachableIntents: string[]
  /** intents \ R（机械不可达） */
  unreachableIntents: string[]
  /** 恒真遮蔽边（同源存在更高优先级恒真边 ⇒ 该边永不求值） */
  shadowedEdges: MeshEdgeSite[]
  /** 端点不可达导致的不可达边（from 或 to ∈ unreachableIntents） */
  endpointUnreachableEdges: MeshEdgeSite[]
  /** unreachableEdges = shadowed ∪ endpoint-unreachable（去重，按 key 排序） */
  unreachableEdges: MeshEdgeSite[]
  /** 目标 id 不是本计划已声明意图的边（校验 #2 应已拦下；此处只诊断，不参与图论） */
  danglingEdges: MeshEdgeSite[]
  unknown: MeshUnknownBucket
  /** 意图数 = 0（产物无意图网；§6.1 `zeroIntentPlans` 的静态腿） */
  zeroIntent: boolean
}

/** 静态读数的报告形状（清单排序稳定：意图 id 字典序、边按 key 字典序） */
export interface MeshStaticSummary {
  intents: number
  edges: number
  /** 意图数 = 0（产物无意图层） */
  zeroIntent: boolean
  intentIds: string[]
  orphanIntents: string[]
  entryShadowedIntents: string[]
  tautologicalEntryWinner: string | null
  effectiveEntries: string[]
  reachableIntents: string[]
  unreachableIntents: string[]
  /** 边键（`from->to@priority`）清单 */
  shadowedEdges: string[]
  unreachableEdges: string[]
  /** 端点不可达边（unreachableEdges 的子集） */
  endpointUnreachableEdges: string[]
  danglingEdges: string[]
  unknown: MeshUnknownBucket
}

function isIntentObject(v: unknown): v is PlanIntentV2 {
  return v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as { id?: unknown }).id === "string"
}

/** 收集声明边（只认 `to` 为字符串、`priority` 为有限数的条目；非法条目交由校验器报告） */
function edgeSitesOf(intent: PlanIntentV2): MeshEdgeSite[] {
  const out: MeshEdgeSite[] = []
  const next = (intent as { next?: unknown }).next
  if (!Array.isArray(next)) return out
  for (const raw of next as unknown[]) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue
    const edge = raw as IntentEdgeV2
    if (typeof edge.to !== "string" || typeof edge.priority !== "number" || !Number.isFinite(edge.priority)) continue
    out.push({
      from: intent.id,
      to: edge.to,
      priority: edge.priority,
      tautological: isTautologicalWhen(edge.condition),
      key: `${intent.id}->${edge.to}@${edge.priority}`,
      pairKey: `${intent.id}->${edge.to}`,
    })
  }
  return out
}

/**
 * 静态解析：意图网结构 + §6.2 机械可达性（纯函数、零 IO）。
 *
 * 可达性按 §6.2 **逐字**实现：
 *   E_eff := { i : entry_when(i) 非恒真 } ∪ { i* : 恒真族里 entry_priority 最高者 }
 *   R     := 从 E_eff 出发沿声明边的可达闭包（不动点）
 *   unreachableIntents := intents \ R
 *   unreachableEdges   := { e : e.from ∈ unreachableIntents ∪ e.to ∈ unreachableIntents }
 *                       ∪ { e : ∃ e' ∈ next(e.from), e'.priority > e.priority, condition(e') == [] }
 * 说明：R 沿**全部**声明边（含被遮蔽边）展开——这是 §6.2 的过近似（over-approximation），
 * 保证 unreachableIntents **零假阳性**；被遮蔽边单独列在 shadowedEdges 里，不并入可达性。
 */
export function collectMeshStatics(plan: MeshPlanInput): MeshStaticModel {
  const intents = (Array.isArray(plan.intents) ? plan.intents : []).filter(isIntentObject)
  const intentIds = intents.map((i) => i.id)
  const idSet = new Set(intentIds)
  const outEdges = new Map<string, MeshEdgeSite[]>()
  const inEdges = new Map<string, MeshEdgeSite[]>()
  const edges: MeshEdgeSite[] = []
  for (const intent of intents) {
    const sites = edgeSitesOf(intent)
    // priority 降序（平票保持声明顺序 —— Array.prototype.sort 稳定）
    outEdges.set(intent.id, [...sites].sort((a, b) => b.priority - a.priority))
    edges.push(...sites)
  }
  for (const edge of edges) {
    const list = inEdges.get(edge.to) ?? []
    list.push(edge)
    inEdges.set(edge.to, list)
  }
  const danglingEdges = edges.filter((e) => !idSet.has(e.to)).sort(byEdgeKey)

  // ── E_eff / entryShadowed ────────────────────────────────────────────
  const tautological = intents.filter((i) => isTautologicalWhen(i.entry_when))
  let winner: PlanIntentV2 | null = null
  for (const intent of tautological) {
    if (winner === null || intent.entry_priority > winner.entry_priority) winner = intent
  }
  const tautologicalEntryWinner = winner?.id ?? null
  const entryShadowedIntents = tautological
    .filter((i) => i.id !== tautologicalEntryWinner)
    .map((i) => i.id)
    .sort()
  const effectiveEntries = [
    ...intents.filter((i) => !isTautologicalWhen(i.entry_when)).map((i) => i.id),
    ...(tautologicalEntryWinner !== null ? [tautologicalEntryWinner] : []),
  ]

  // ── R：可达闭包（不动点；沿全部声明边）───────────────────────────────
  const reachable = new Set<string>()
  const queue = [...effectiveEntries]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (reachable.has(id)) continue
    reachable.add(id)
    for (const edge of outEdges.get(id) ?? []) {
      if (idSet.has(edge.to) && !reachable.has(edge.to)) queue.push(edge.to)
    }
  }
  const reachableIntents = intentIds.filter((id) => reachable.has(id)).sort()
  const unreachableIntents = intentIds.filter((id) => !reachable.has(id)).sort()
  const unreachableSet = new Set(unreachableIntents)

  // ── 恒真遮蔽边 / 端点不可达边 ────────────────────────────────────────
  const shadowedEdges = edges
    .filter((e) => (outEdges.get(e.from) ?? []).some((other) => other.tautological && other.priority > e.priority))
    .sort(byEdgeKey)
  const endpointUnreachableEdges = edges
    .filter((e) => unreachableSet.has(e.from) || unreachableSet.has(e.to))
    .sort(byEdgeKey)
  const unreachableEdges = [...new Map([...shadowedEdges, ...endpointUnreachableEdges].map((e) => [e.key, e])).values()].sort(byEdgeKey)
  const unreachableKeys = new Set(unreachableEdges.map((e) => e.key))

  // ── unknown 桶（条件蕴含不判定；禁止读作死边）────────────────────────
  const unknownEdges = edges
    .filter((e) => !e.tautological && !unreachableKeys.has(e.key))
    .sort(byEdgeKey)
    .map((e) => e.key)
  const unknown: MeshUnknownBucket = {
    edges: unknownEdges,
    entryIntents: intents.filter((i) => !isTautologicalWhen(i.entry_when)).map((i) => i.id).sort(),
    note: "conditions are never implication-checked: these items are UNDECIDED, not dead (design §6.2 — do not render `unknown` as a dead edge)",
  }

  // ── orphanIntents（§6.1：无入边且无出边，且非唯一意图）────────────────
  const orphanIntents = intents.length <= 1
    ? []
    : intentIds
        .filter((id) => (inEdges.get(id)?.length ?? 0) === 0 && (outEdges.get(id)?.length ?? 0) === 0)
        .sort()

  return {
    intents,
    intentIds,
    edges,
    outEdges,
    inEdges,
    orphanIntents,
    entryShadowedIntents,
    tautologicalEntryWinner,
    effectiveEntries,
    reachableIntents,
    unreachableIntents,
    shadowedEdges,
    endpointUnreachableEdges,
    unreachableEdges,
    danglingEdges,
    unknown,
    zeroIntent: intents.length === 0,
  }
}

function byEdgeKey(a: MeshEdgeSite, b: MeshEdgeSite): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** 静态模型 → 报告清单（§8 验收 ③ 的三读数：unreachableEdges / entryShadowed / orphanIntents） */
export function summarizeMeshStatics(model: MeshStaticModel): MeshStaticSummary {
  return {
    intents: model.intents.length,
    edges: model.edges.length,
    zeroIntent: model.zeroIntent,
    intentIds: model.intentIds,
    orphanIntents: model.orphanIntents,
    entryShadowedIntents: model.entryShadowedIntents,
    tautologicalEntryWinner: model.tautologicalEntryWinner,
    effectiveEntries: model.effectiveEntries,
    reachableIntents: model.reachableIntents,
    unreachableIntents: model.unreachableIntents,
    shadowedEdges: model.shadowedEdges.map((e) => e.key),
    unreachableEdges: model.unreachableEdges.map((e) => e.key),
    endpointUnreachableEdges: model.endpointUnreachableEdges.map((e) => e.key),
    danglingEdges: model.danglingEdges.map((e) => e.key),
    unknown: model.unknown,
  }
}

// ── trace 侧（§6.1 运行读数）────────────────────────────────────────────

/** 四计数读数（与 chain-stats 的 RuleCounts 同口径 + constraint 派生） */
export interface MeshRuleCounts {
  hits: number
  thenMiss: number
  availability: number
  previewFiltered: number
  /**
   * P1-5：disabled 子读数（嵌套在 availability 内）。**只作细分展示**——
   * constraint 换算仍是 `thenMiss − availability − previewFiltered`，不得再减本项。
   */
  disabled: number
  /** thenMiss − availability − previewFiltered（下界 0）= constraint-miss（死规则信号） */
  constraint: number
}

export interface MeshRuleCountRow extends MeshRuleCounts {
  /** 意图局部规则归因键 `intent:<id>:global:<priority>` */
  ruleRef: string
  priority: number
}

/** 意图局部 **writer** 规则（有 sets/setsTurn）的 thenMiss 三分读数 */
export interface MeshWriterAvailability {
  rules: MeshRuleCountRow[]
  hits: number
  thenMiss: number
  availability: number
  previewFiltered: number
  /** P1-5：writer 规则里 disabled 子读之和（嵌套在 availability 内；只作细分展示） */
  disabled: number
  constraint: number
}

/** 意图内 dilute 读数（局部规则的序列字段引用是否全落 anyOf；判据同 chain-stats） */
export interface MeshSequenceRefs {
  /** 有局部规则的条数 */
  rules: number
  /** 局部规则里的序列字段引用总数 */
  sequenceRefs: number
  /** 其中落在 anyOf 组成员里的引用数 */
  inAnyOf: number
  /** 序列字段引用非空且**全部**落 anyOf 的局部规则归因键（升序） */
  dilutedRules: string[]
}

/** 每意图的 trace 读数（§6.1 逐意图行） */
export interface MeshIntentTrace {
  id: string
  /** `transition === "entry"` 且 `intent.id === id` 的 trace 条数 */
  entries: number
  /** 进入该意图的总次数 = entries + 边进入次数 */
  activations: number
  /** 边进入次数（`transition === "edge"` 且 `intent.id === id`） */
  edgeIn: number
  /**
   * 该意图内的决策条数（edgeFireRate 的分母）——**按转移前的活跃意图归属**（D-a）：
   * `intent.id === id` 的条数，加上「本决策点从 id 点火出边」的条数，减去「从别处点火
   * 进入 id」的条数（即 `transition === "edge"` 的条目归 from 而非 id）。
   */
  decisions: number
  verdicts: { success: number; fail: number; interrupt: number; maxActions: number }
  /** per-entry 动作数分布（粘滞探测：不吃判定的意图会有长尾）；无进入样本 = null */
  actions: { samples: number; min: number; median: number; max: number } | null
  /** 局部 writer 规则的 thenMiss 三分；无 writer 规则 = null */
  writerAvailability: MeshWriterAvailability | null
  /** 局部规则逐条计数（ruleRef = intent:<id>:global:<p>） */
  rules: MeshRuleCountRow[]
  /** 局部规则聚合（= rules 求和） */
  ruleTotals: MeshRuleCounts
  /** 意图内 dilute 读数 */
  sequenceRefs: MeshSequenceRefs
}

/** 逐边 trace 读数（§6.1 `edgeFires` / `edgeFireRate`） */
export interface MeshEdgeTraceRow {
  /** `from->to`（§4.4 不记录边 priority，故 trace 侧只有对粒度） */
  pairKey: string
  from: string
  to: string
  /** 静态声明里该 (from,to) 对的优先级（重复对取最小者并置 duplicatePair）；无声明 = null */
  priority: number | null
  /** 同一 (from,to) 对在静态树里有多条声明边（§6.4 ⑤ 启发式的输入，本层只标注） */
  duplicatePair: boolean
  /** 该对在静态树里存在声明边（false = trace 出现了未声明转移 = 计数异常信号） */
  declared: boolean
  /** 被同源更高优先级恒真边遮蔽（静态判据） */
  shadowed: boolean
  /** 遮蔽它的那条恒真边（`from -> to @prio`；无 = null；渲染 `shadowed(by …)` 用） */
  shadowedBy: string | null
  fires: number
  /** 源意图内的决策条数 */
  sourceDecisions: number
  /** fires / max(sourceDecisions, 1)；源意图从未活跃 = null（**n/a，不报 0**） */
  fireRate: number | null
  /** 源意图真正进入 Step B 边检查的次数（不含 Step C 刚进入该意图与 Step A 已退出该意图的决策点） */
  edgeChecks: number
  /** fires / edgeChecks；无机会检查边（edgeChecks === 0）时为 null（不适用，不报 0） */
  checkFireRate: number | null
  /** 同拍 Step A 退出（intentVerdict.id === from）后经 Step C 重新进入 to（transition === "entry"）的次数 */
  exitReentries: number
}

/** 同拍退出后经入口重入的边统计（与显式边 fires 分开报告） */
export interface MeshExitReentryRow {
  pairKey: string
  from: string
  to: string
  count: number
  byVerdict: { success: number; fail: number; interrupt: number; maxActions: number }
}

/** trace 侧聚合读数 */
export interface MeshTraceReadout {
  /** 参与聚合的 trace 条目总数（全 method） */
  entries: number
  intents: MeshIntentTrace[]
  edges: MeshEdgeTraceRow[]
  /** trace 里出现过、但静态树里没有的意图 id（计数异常/旧产物信号） */
  undeclaredIntents: string[]
  /** trace 里出现过、但静态树里没有声明的 (from,to) */
  undeclaredEdges: string[]
  verdictTotals: { success: number; fail: number; interrupt: number; maxActions: number }
  /** fireRate = null 的边数（n/a；读表时不得当 0） */
  fireRateNa: number
  /** checkFireRate = null 的边数（无机会检查边 = 不适用，不得当 0） */
  checkFireRateNa: number
  /** 同拍退出后经入口重入的全部 (from,to) 对（按 pairKey 升序） */
  exitReentries: MeshExitReentryRow[]
  /**
   * 方案 B P2 增量可选键：逐意图脚本读数（`scripts:` 子节的数据面）。
   * **无脚本面（静态与 trace 都没有）⇒ 整个键省略** ⇒ 旧调用方/旧产物逐字节兼容。
   */
  scripts?: MeshIntentScript[]
}

function emptyVerdicts(): { success: number; fail: number; interrupt: number; maxActions: number } {
  return { success: 0, fail: 0, interrupt: 0, maxActions: 0 }
}

/** 方案 B P2：空脚本事件计数 */
function emptyScriptEvents(): MeshScriptEventCounts {
  return { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0, exhausted: 0, restart: 0 }
}

/** 事件 → 计数桶（`exhausted` / `restart` 也是合法桶——只由整脚本级累加器消费） */
function bumpScriptEvent(bucket: MeshScriptEventCounts, event: ScriptEventV2): void {
  if (event === "advance") bucket.advance++
  else if (event === "step_miss") bucket.stepMiss++
  else if (event === "checkpoint_fail") bucket.checkpointFail++
  else if (event === "abort") bucket.abort++
  else if (event === "exhausted") bucket.exhausted++
  else if (event === "restart") bucket.restart++
}

/**
 * 条目脚本视图 → 事件序列（P2：`events` 优先；缺省 = 单一终局事件）。
 * 单一来源（整脚本聚合与逐步聚合都读它），避免"序列 vs 单键"两条口径漂移。
 */
function scriptEventListOf(ref: MeshTraceScriptRef): ReadonlyArray<{ step: number; event: ScriptEventV2; policy?: ScriptPolicyV2 }> {
  if (ref.events !== undefined && ref.events.length > 0) return ref.events
  return [{ step: ref.step, event: ref.event, ...(ref.policy !== undefined ? { policy: ref.policy } : {}) }]
}

/** 声明步数组（防御：畸形 script/steps 当空声明，validate 另行拒收） */
function scriptStepsOf(intent: PlanIntentV2 | null): readonly unknown[] {
  const script = (intent as { script?: unknown } | null)?.script
  if (script === null || typeof script !== "object" || Array.isArray(script)) return []
  const steps = (script as { steps?: unknown }).steps
  return Array.isArray(steps) ? steps : []
}

/** `after_exhausted` 的读数口径（与执行期 intent-machine.afterExhaustedModeOf 同判据） */
function afterExhaustedOf(intent: PlanIntentV2 | null): AfterExhaustedV2 {
  const script = (intent as { script?: unknown } | null)?.script
  const value = (script !== null && typeof script === "object" && !Array.isArray(script))
    ? (script as { after_exhausted?: unknown }).after_exhausted
    : undefined
  return value === "restart" ? "restart" : "fallback-to-rules"
}

function bumpVerdict(bucket: ReturnType<typeof emptyVerdicts>, verdict: IntentVerdictV2): void {
  if (verdict === "max_actions_reached") bucket.maxActions++
  else if (verdict === "success") bucket.success++
  else if (verdict === "fail") bucket.fail++
  else if (verdict === "interrupt") bucket.interrupt++
}

/** mesh trace → chain-stats 的计数视图（判据/聚合实现复用，避免两处 三分 口径漂移） */
function toChainTraceEntry(e: MeshTraceEntry): ChainTraceEntry {
  return {
    matchedRuleKey: e.matchedRuleKey ?? null,
    thenMiss: e.thenMiss ?? [],
    thenMissAvailability: e.thenMissAvailability ?? [],
    thenMissPreviewFiltered: e.thenMissPreviewFiltered ?? [],
    ...(e.thenMissDisabled !== undefined ? { thenMissDisabled: e.thenMissDisabled } : {}),
    // 旗标置位不由本层读取（链读数走 chain-stats）；占位为空数组
    flagsSet: [],
  }
}

/**
 * per-entry 动作数样本（§6.1 `intentActions`，粘滞探测）。
 *
 * 口径（与 §4.1 的 per-entry 计数一致）：进入意图时 `intentActionsSinceEntry = 0`，
 * 每次实际消费动作为 +1；同一次进入内的多个决策点只取**最大值**（退出时的终值，
 * 也就是"这次进入一共花了几个动作"）。进入的界定：`transition === "entry"` 或
 * `"edge"`（转移发生在本决策点），或 `intent.id` 相对上一条发生变化；`intent.id === null`
 * （退出/无意图）关闭当前样本。
 */
export function perEntryActionSamples(traces: readonly (readonly MeshTraceEntry[])[]): Map<string, number[]> {
  const out = new Map<string, number[]>()
  let openId: string | null = null
  let openMax = 0
  const close = (): void => {
    if (openId === null) return
    out.set(openId, [...(out.get(openId) ?? []), openMax])
    openId = null
  }
  for (const trace of traces) {
    for (const e of trace) {
      const ref = e.intent
      const id = ref?.id ?? null
      if (id === null) {
        close()
        continue
      }
      const startsNew = ref?.transition === "entry" || ref?.transition === "edge"
      if (startsNew || id !== openId) {
        close()
        openId = id
        openMax = ref?.actions ?? 0
        continue
      }
      openMax = Math.max(openMax, ref?.actions ?? 0)
    }
  }
  close()
  return out
}

/** 中位数（偶数样本取中间两者平均；样本为空返回 null） */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** 意图局部规则的 then 是否写 flag（writer 判据同 chain-stats：`sets`/`setsTurn` 非空） */
function isFlagWriter(rule: DecisionRuleV1): boolean {
  return (rule.sets?.length ?? 0) > 0 || (rule.setsTurn?.length ?? 0) > 0
}

/** when 列表的序列字段引用账（dilute 判据；只统计两处引用：field 与 `$field`） */
export function sequenceRefsOf(rule: DecisionRuleV1): { total: number; inAnyOf: number } {
  let total = 0
  let inAnyOf = 0
  const note = (field: unknown, inGroup: boolean): void => {
    if (typeof field !== "string" || !isChainSequenceField(field)) return
    total++
    if (inGroup) inAnyOf++
  }
  for (const item of rule.when ?? []) {
    if (isAnyOfWhenCondition(item)) {
      for (const m of item.anyOf ?? []) {
        note(m?.field, true)
        if (typeof m?.value === "string" && m.value.startsWith("$")) note(m.value.slice(1), true)
      }
    } else {
      note(item?.field, false)
      if (typeof item?.value === "string" && item.value.startsWith("$")) note(item.value.slice(1), false)
    }
  }
  return { total, inAnyOf }
}

/**
 * trace 聚合：意图网逐意图/逐边读数（§6.1 trace 侧）。
 * 静态模型提供意图/边清单与分母（源意图决策数）；trace 提供进入、触发、判定与计数视图。
 */
export function aggregateMeshTraces(
  model: MeshStaticModel,
  traces: readonly (readonly MeshTraceEntry[])[],
): MeshTraceReadout {
  const agg = aggregateChainTraces(traces.map((t) => t.map(toChainTraceEntry)))
  const countsOf = (ruleRef: string): MeshRuleCounts => {
    const c = agg.perRule.get(ruleRef)
    const thenMiss = c?.thenMiss ?? 0
    const availability = c?.availability ?? 0
    const previewFiltered = c?.previewFiltered ?? 0
    return {
      hits: c?.hits ?? 0,
      thenMiss,
      availability,
      previewFiltered,
      // P1-5：disabled 子读（嵌套在 availability 内；旧 trace 缺键 ⇒ 0）
      disabled: c?.disabled ?? 0,
      // constraint 判据与 chain-stats.ts 的 chainRowsOf 同一行（thenMiss − 两子集，下界 0）——
      // **不得**再减 disabled（它是 availability 的子集，双重扣减是错误）
      constraint: Math.max(0, thenMiss - availability - previewFiltered),
    }
  }

  // 意图清单：静态声明 ∪ trace 出现过的（后者进 undeclaredIntents）
  const staticIds = new Set(model.intentIds)
  const seenTraceIds = new Set<string>()
  const entriesById = new Map<string, number>()
  const edgeInById = new Map<string, number>()
  const decisionsById = new Map<string, number>()
  const edgeChecksById = new Map<string, number>()
  const verdictsById = new Map<string, ReturnType<typeof emptyVerdicts>>()
  const edgeFires = new Map<string, number>()
  const edgeSeenPairs = new Set<string>()
  const exitReentryMap = new Map<string, MeshExitReentryRow>()
  // 方案 B P2：脚本事件账（整脚本级 + 逐步级；步序越界的事件只进整脚本级）
  const scriptEventsById = new Map<string, MeshScriptEventCounts>()
  const scriptStepEvents = new Map<string, MeshScriptStepEvents>()
  const scriptStepIndexesById = new Map<string, Set<number>>()
  let entries = 0

  for (const trace of traces) {
    for (const e of trace) {
      entries++
      const id = e.intent?.id ?? null
      if (id !== null) seenTraceIds.add(id)
      const transition = e.intent?.transition ?? null
      // D-a（P3 修正，设计 §6.1「源意图内决策数」）：决策归属 = **转移前**的活跃意图。
      // trace 的 `intent.id` 是本决策生效的意图（局部规则来源，§4.4）——edge 点火时它
      // 已经是**目标**意图；但那次决策是源意图的退出评估（边求值发生在进入目标之前），
      // 故 edgeFireRate 的分母必须把它算进 from。非 edge 转移（entry/verdict/null）归属 id。
      const decisionOwner = transition === "edge" && (e.intent?.from ?? null) !== null ? e.intent!.from! : id
      if (decisionOwner !== null) decisionsById.set(decisionOwner, (decisionsById.get(decisionOwner) ?? 0) + 1)
      // Step B 边检查计数：只算未在 Step A 退出且不是本拍刚经 Step C 进入的决策点
      if (transition === null && id !== null && e.intentVerdict?.id !== id) {
        edgeChecksById.set(id, (edgeChecksById.get(id) ?? 0) + 1)
      } else if (transition === "edge" && (e.intent?.from ?? null) !== null) {
        const from = e.intent!.from!
        edgeChecksById.set(from, (edgeChecksById.get(from) ?? 0) + 1)
      }
      if (transition === "entry" && id !== null) entriesById.set(id, (entriesById.get(id) ?? 0) + 1)
      if (transition === "edge") {
        const from = e.intent?.from ?? null
        const to = e.intent?.id ?? null
        if (to !== null) edgeInById.set(to, (edgeInById.get(to) ?? 0) + 1)
        if (from !== null && to !== null) {
          const pairKey = `${from}->${to}`
          edgeFires.set(pairKey, (edgeFires.get(pairKey) ?? 0) + 1)
          edgeSeenPairs.add(pairKey)
        }
      }
      if (e.intentVerdict) {
        const bucket = verdictsById.get(e.intentVerdict.id) ?? emptyVerdicts()
        bumpVerdict(bucket, e.intentVerdict.verdict)
        verdictsById.set(e.intentVerdict.id, bucket)
        seenTraceIds.add(e.intentVerdict.id)
        if (transition === "entry" && id !== null) {
          const from = e.intentVerdict.id
          const pairKey = `${from}->${id}`
          const row = exitReentryMap.get(pairKey) ?? { pairKey, from, to: id, count: 0, byVerdict: emptyVerdicts() }
          row.count++
          bumpVerdict(row.byVerdict, e.intentVerdict.verdict)
          exitReentryMap.set(pairKey, row)
        }
      }
      // 方案 B P2：脚本事件逐条入账（事件序列优先 ⇒ 同一决策点的连续 skip-step 不漏计）
      if (e.script !== undefined && e.script !== null) {
        const ref = e.script
        const total = scriptEventsById.get(ref.intent) ?? emptyScriptEvents()
        const indexes = scriptStepIndexesById.get(ref.intent) ?? new Set<number>()
        for (const ev of scriptEventListOf(ref)) {
          bumpScriptEvent(total, ev.event)
          if (Number.isInteger(ev.step) && ev.step >= 0) {
            // 逐步桶：步序绑定的四个事件（exhausted / restart 的步序 = steps.length ⇒ 只进整脚本级）
            if (ev.event === "advance" || ev.event === "step_miss" || ev.event === "checkpoint_fail" || ev.event === "abort") {
              const key = `${ref.intent} ${ev.step}`
              const stepBucket = scriptStepEvents.get(key) ?? { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0 }
              bumpScriptEvent(stepBucket as MeshScriptEventCounts, ev.event)
              scriptStepEvents.set(key, stepBucket)
              indexes.add(ev.step)
            }
          }
        }
        scriptEventsById.set(ref.intent, total)
        scriptStepIndexesById.set(ref.intent, indexes)
      }
    }
  }

  const samples = perEntryActionSamples(traces)

  // ── 逐意图行（静态声明在前，保持声明顺序；trace-only 的意图追加在后）──
  const ids = [...model.intentIds, ...[...seenTraceIds].filter((id) => !staticIds.has(id)).sort()]
  const intents: MeshIntentTrace[] = ids.map((intent) => {
    const decl = model.intents.find((i) => i.id === intent) ?? null
    const localRules = decl?.rules ?? []
    // writer 判据（有 sets/setsTurn）先于排序打在行上：排序后下标不再对应 localRules
    const writerRefs = new Set(
      localRules.filter(isFlagWriter).map((rule) => intentRuleRefOf(intent, rule.priority)),
    )
    const rules: MeshRuleCountRow[] = localRules
      .map((rule) => ({ ruleRef: intentRuleRefOf(intent, rule.priority), priority: rule.priority, ...countsOf(intentRuleRefOf(intent, rule.priority)) }))
      .sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.ruleRef < b.ruleRef ? -1 : 1))
    const ruleTotals = rules.reduce<MeshRuleCounts>(
      (acc, r) => ({
        hits: acc.hits + r.hits,
        thenMiss: acc.thenMiss + r.thenMiss,
        availability: acc.availability + r.availability,
        previewFiltered: acc.previewFiltered + r.previewFiltered,
        disabled: acc.disabled + r.disabled,
        constraint: acc.constraint + r.constraint,
      }),
      { hits: 0, thenMiss: 0, availability: 0, previewFiltered: 0, disabled: 0, constraint: 0 },
    )
    // writer 规则（有 sets/setsTurn）的 thenMiss 三分
    const writerRules = rules.filter((row) => writerRefs.has(row.ruleRef))
    const writerAvailability: MeshWriterAvailability | null = writerRules.length === 0 ? null : {
      rules: writerRules,
      hits: writerRules.reduce((s, r) => s + r.hits, 0),
      thenMiss: writerRules.reduce((s, r) => s + r.thenMiss, 0),
      availability: writerRules.reduce((s, r) => s + r.availability, 0),
      previewFiltered: writerRules.reduce((s, r) => s + r.previewFiltered, 0),
      disabled: writerRules.reduce((s, r) => s + r.disabled, 0),
      constraint: writerRules.reduce((s, r) => s + r.constraint, 0),
    }
    // 意图内 dilute 读数（序列字段引用全落 anyOf）
    const dilutedRules: string[] = []
    let sequenceRefs = 0
    let inAnyOf = 0
    for (const rule of localRules) {
      const seq = sequenceRefsOf(rule)
      sequenceRefs += seq.total
      inAnyOf += seq.inAnyOf
      if (seq.total > 0 && seq.inAnyOf === seq.total) dilutedRules.push(intentRuleRefOf(intent, rule.priority))
    }
    const values = samples.get(intent) ?? []
    const verdicts = verdictsById.get(intent) ?? emptyVerdicts()
    return {
      id: intent,
      entries: entriesById.get(intent) ?? 0,
      activations: (entriesById.get(intent) ?? 0) + (edgeInById.get(intent) ?? 0),
      edgeIn: edgeInById.get(intent) ?? 0,
      decisions: decisionsById.get(intent) ?? 0,
      verdicts,
      actions: values.length === 0 ? null : {
        samples: values.length,
        min: Math.min(...values),
        median: medianOf(values) ?? Math.min(...values),
        max: Math.max(...values),
      },
      writerAvailability,
      rules,
      ruleTotals,
      sequenceRefs: { rules: localRules.length, sequenceRefs, inAnyOf, dilutedRules: dilutedRules.sort() },
    }
  })

  // ── 逐边行（静态声明 ∪ trace 出现过的对）─────────────────────────────
  const declaredPairs = new Map<string, MeshEdgeSite[]>()
  for (const edge of model.edges) declaredPairs.set(edge.pairKey, [...(declaredPairs.get(edge.pairKey) ?? []), edge])
  const pairKeys = [...new Set([...declaredPairs.keys(), ...edgeSeenPairs])].sort()
  const edgeRows: MeshEdgeTraceRow[] = pairKeys.map((pairKey) => {
    const decl = (declaredPairs.get(pairKey) ?? []).slice().sort((a, b) => a.priority - b.priority)
    const [from, to] = splitPairKey(pairKey)
    const sourceDecisions = decisionsById.get(from) ?? 0
    const edgeChecks = edgeChecksById.get(from) ?? 0
    const fires = edgeFires.get(pairKey) ?? 0
    const sourceEverActive = sourceDecisions > 0
    const exitReentriesCount = exitReentryMap.get(pairKey)?.count ?? 0
    const sample = decl[0]
    // 遮蔽判据与 model.shadowedEdges 同源（同源存在更高优先级恒真边）；这里同时留下遮蔽者身份
    const shadowing = sample === undefined
      ? undefined
      : (model.outEdges.get(sample.from) ?? []).find((o) => o.tautological && o.priority > sample.priority)
    return {
      pairKey,
      from,
      to,
      priority: sample?.priority ?? null,
      duplicatePair: decl.length > 1,
      declared: decl.length > 0,
      shadowed: shadowing !== undefined,
      shadowedBy: shadowing !== undefined ? `${shadowing.from} -> ${shadowing.to} @${shadowing.priority}` : null,
      fires,
      sourceDecisions,
      // n/a 口径：源意图从未活跃 ⇒ null（不报 0，与 conversion 的 n/a 约定同法）
      fireRate: sourceEverActive ? fires / Math.max(sourceDecisions, 1) : null,
      edgeChecks,
      checkFireRate: edgeChecks > 0 ? fires / edgeChecks : null,
      exitReentries: exitReentriesCount,
    }
  })

  const verdictTotals = [...verdictsById.values()].reduce(
    (acc, v) => ({
      success: acc.success + v.success,
      fail: acc.fail + v.fail,
      interrupt: acc.interrupt + v.interrupt,
      maxActions: acc.maxActions + v.maxActions,
    }),
    emptyVerdicts(),
  )

  // ── 方案 B P2：逐意图脚本读数（静态声明面 ∪ trace 出现过的脚本意图）──────
  // 观察到的步序还包含"trace 里命中过的脚本键"（旧产物 / 静态扫描不到的步）：脚本键形如
  // `intent:<id>:script:<k>`，解析走 rule-key.ts 的单一来源（不另写模板串）。
  for (const key of agg.perRule.keys()) {
    const parsed = parseRuleKey(key)
    if (parsed === null || parsed.scope !== "script" || parsed.layer?.kind !== "intent") continue
    const indexes = scriptStepIndexesById.get(parsed.layer.id) ?? new Set<number>()
    indexes.add(parsed.priority)
    scriptStepIndexesById.set(parsed.layer.id, indexes)
    if (!scriptEventsById.has(parsed.layer.id)) scriptEventsById.set(parsed.layer.id, emptyScriptEvents())
  }
  const scriptIds = [
    ...model.intentIds,
    ...[...scriptEventsById.keys()].filter((id) => !staticIds.has(id)).sort(),
  ]
  const scripts: MeshIntentScript[] = []
  for (const id of scriptIds) {
    const decl = model.intents.find((i) => i.id === id) ?? null
    const declSteps = scriptStepsOf(decl)
    const observed = scriptStepIndexesById.get(id) ?? new Set<number>()
    const events = scriptEventsById.get(id) ?? emptyScriptEvents()
    if (declSteps.length === 0 && observed.size === 0 && (events.advance + events.stepMiss + events.checkpointFail + events.abort + events.exhausted + events.restart) === 0) {
      continue
    }
    const indexes = [...new Set([...declSteps.map((_s, k) => k), ...observed])].sort((a, b) => a - b)
    const rows: MeshScriptStepRow[] = indexes.map((k) => {
      const ruleRef = intentScriptRuleRefOf(id, k)
      const step = declSteps[k] as { id?: unknown } | undefined
      const stepId = step !== undefined && typeof step.id === "string" ? step.id : undefined
      const stepEvents = scriptStepEvents.get(`${id} ${k}`) ?? { advance: 0, stepMiss: 0, checkpointFail: 0, abort: 0 }
      return {
        ruleRef,
        step: k,
        ...(stepId !== undefined ? { id: stepId } : {}),
        tautologicalCheckpoint: step !== undefined && isTautologicalWhen((step as { checkpoint?: WhenConditionV1[] }).checkpoint),
        ...countsOf(ruleRef),
        events: { ...stepEvents },
      }
    })
    const totals = rows.reduce<MeshRuleCounts>(
      (acc, r) => ({
        hits: acc.hits + r.hits,
        thenMiss: acc.thenMiss + r.thenMiss,
        availability: acc.availability + r.availability,
        previewFiltered: acc.previewFiltered + r.previewFiltered,
        disabled: acc.disabled + r.disabled,
        constraint: acc.constraint + r.constraint,
      }),
      { hits: 0, thenMiss: 0, availability: 0, previewFiltered: 0, disabled: 0, constraint: 0 },
    )
    scripts.push({
      id,
      steps: declSteps.length,
      afterExhausted: afterExhaustedOf(decl),
      rows,
      totals,
      events,
    })
  }

  const exitReentries = [...exitReentryMap.values()].sort((a, b) => a.pairKey.localeCompare(b.pairKey))
  return {
    entries,
    intents,
    edges: edgeRows,
    undeclaredIntents: [...seenTraceIds].filter((id) => !staticIds.has(id)).sort(),
    undeclaredEdges: [...edgeSeenPairs].filter((p) => !declaredPairs.has(p)).sort(),
    verdictTotals,
    fireRateNa: edgeRows.filter((e) => e.fireRate === null).length,
    checkFireRateNa: edgeRows.filter((e) => e.checkFireRate === null).length,
    exitReentries,
    // 方案 B P2：无脚本面 ⇒ 键省略（旧调用方/旧产物逐字节兼容）
    ...(scripts.length > 0 ? { scripts } : {}),
  }
}

function splitPairKey(pairKey: string): [string, string] {
  const at = pairKey.indexOf("->")
  if (at <= 0) return [pairKey, ""]
  return [pairKey.slice(0, at), pairKey.slice(at + 2)]
}

// ── 报告装配 ───────────────────────────────────────────────────────────

/** 护栏（读表前必读；与 chain-stats 的 guards 同通道） */
const MESH_GUARDS = [
  "可达性只做两条机械规则（§6.2）：① 恒真入口遮蔽 ② 恒真边遮蔽 + 图论不可达；条件之间的蕴含/互斥**不判定**，判定不了的边落 unknown —— unknown 不得读作死边。",
  "R 沿**全部**声明边展开（含被遮蔽边）：这是过近似，保证 unreachableIntents 零假阳性；被遮蔽边单独在 shadowedEdges 里，不并入可达性。",
  "edgeFireRate = fires / max(源意图内决策数, 1)；源意图从未活跃 = n/a（null，**不报 0**）——与链侧 conversion 的 n/a 口径同法。",
  "决策归属 = **转移前**的活跃意图（D-a）：edge 点火的那次决策算源意图（from）的退出评估，不算目标意图——否则分母会把「进入目标」记成目标自己的决策。",
  "trace 侧边粒度是 (from,to)：§4.4 不记录边 priority，故同一对多条声明边共享同一 fires 计数（duplicatePair 标注）。",
  "intentActions 是 **per-entry** 动作数分布（进入清零，同一次进入取最大值）；粘滞意图表现为长尾，不是错误。",
  "orphanIntents 要求**无入边且无出边**且非唯一意图：单向缺失不算（无出边的终局意图合法，§6.4 ①）。",
]

export interface MeshStatsReportInput {
  plan: MeshPlanInput
  traces?: readonly (readonly MeshTraceEntry[])[]
  warnings?: readonly string[]
}

export interface MeshStatsReport {
  static: MeshStaticSummary
  trace: MeshTraceReadout
  warnings: string[]
  guards: string[]
}

/**
 * 纯函数：计划（+ 可选 trace 计数视图）→ mesh 报告对象。
 * 静态侧恒有值（V1 树 = 零意图网）；trace 侧为空 trace 时读数为 0/空。
 */
export function buildMeshStatsReport(input: MeshStatsReportInput): MeshStatsReport {
  const model = collectMeshStatics(input.plan)
  const summary = summarizeMeshStatics(model)
  const trace = aggregateMeshTraces(model, input.traces ?? [])
  const warnings = [...(input.warnings ?? [])]
  if (summary.zeroIntent) {
    warnings.push("该树无意图层（zeroIntentPlans +1）：未声明任何 intents/edges，mesh 读数全空")
  }
  if (summary.orphanIntents.length > 0) warnings.push(`孤立意图 ${summary.orphanIntents.length} 个：${summary.orphanIntents.join(", ")}`)
  if (summary.entryShadowedIntents.length > 0) warnings.push(`恒真入口被遮蔽 ${summary.entryShadowedIntents.length} 个：${summary.entryShadowedIntents.join(", ")}`)
  if (summary.unreachableIntents.length > 0) warnings.push(`机械不可达意图 ${summary.unreachableIntents.length} 个：${summary.unreachableIntents.join(", ")}`)
  if (summary.shadowedEdges.length > 0) warnings.push(`被恒真边遮蔽的死边 ${summary.shadowedEdges.length} 条：${summary.shadowedEdges.join(", ")}`)
  if (summary.danglingEdges.length > 0) warnings.push(`边目标不是已声明意图 ${summary.danglingEdges.length} 条（校验 #2 应已拦下）：${summary.danglingEdges.join(", ")}`)
  if (trace.undeclaredIntents.length > 0) warnings.push(`trace 出现静态树没有的意图 ${trace.undeclaredIntents.length} 个：${trace.undeclaredIntents.join(", ")}（计数异常或旧产物）`)
  if (trace.undeclaredEdges.length > 0) warnings.push(`trace 出现静态树未声明的边转移 ${trace.undeclaredEdges.length} 条：${trace.undeclaredEdges.join(", ")}`)
  return { static: summary, trace, warnings, guards: [...MESH_GUARDS] }
}

// ── run 报告（P3：plan:mesh-stats CLI 与 reflect 注入段共用的装配层）────────
//
// 形态照抄 chain-stats.ts：单树 / portfolio 两条路径、报告对象纯数据、markdown 渲染
// 与对象分离。链读数**原样保留为子节**（`chains` = chain-stats 的报告对象，由调用方
// 用同一组合方式装配，不在此层重复实现）。

/** 本 run 的路由形态（与 chain-stats 的 ChainStatsRouting 同形） */
export type MeshStatsRouting = { mode: "single"; label: string } | { mode: "general-only" }

/** 组合内的一层树（装载侧解析 planRef 得到） */
export interface MeshStatsPortfolioTree {
  /** `general` / `single:<label>` */
  layer: string
  /** single 层的 label；general 为 null */
  label: string | null
  plan: MeshPlanInput
  planId: string
  planPath: string | null
  /** run-dir / manifest-ref / search（溯源） */
  source: string | null
}

/** 意图声明视图（渲染行只需 kind/entry_priority；避免把整棵 intent 塞进报告 JSON） */
export interface MeshIntentDecl {
  id: string
  kind?: IntentKindV2
  entry_priority?: number
}

/** 计划 → 意图声明视图（唯一装配点） */
export function meshIntentDeclsOf(plan: MeshPlanInput): MeshIntentDecl[] {
  return (Array.isArray(plan.intents) ? plan.intents : []).filter(isIntentObject).map((i) => ({
    id: i.id,
    ...(i.kind !== undefined ? { kind: i.kind } : {}),
    ...(i.entry_priority !== undefined ? { entry_priority: i.entry_priority } : {}),
  }))
}

export interface MeshStatsLayerRun {
  layer: string
  label: string | null
  planId: string
  planPath: string | null
  source: string | null
  static: MeshStaticSummary
  trace: MeshTraceReadout
  /** 该树无意图层（§6.3 zeroIntentPlans 的逐层腿） */
  zeroIntentPlan: boolean
  /** 该层的意图声明视图（id/kind/entry_priority） */
  intentDecls: MeshIntentDecl[]
}

export interface MeshStatsPortfolioInfo {
  portfolioId: string | null
  routed: MeshStatsRouting
  layers: MeshStatsLayerRun[]
  /** 零意图层数（zeroIntentPlan 为真的层数） */
  zeroIntentLayers: number
  unresolvedLayers: Array<{ label: string; planRef: string; planId: string | null }>
}

/** §6.3 的 mesh 计数器（产物树口径；与 harness `counters.*` 同判据） */
export interface MeshStatsCounters {
  intents: number
  intentEdges: number
  intentActivations: number
  edgeFires: number
  meshUnreachableEdges: number
  meshOrphanIntents: number
  zeroIntentPlans: number
  entryShadowedIntents: number
  /** edgeFireRate = null（n/a）的边数（读表时不得当 0） */
  fireRateNa: number
}

export interface MeshStatsRunReport {
  generatedAt: string
  runDir: string
  side: 0 | 1
  mode: "single" | "portfolio"
  /** 单树 = 该树 planId；portfolio = general 层 planId（与 chain-stats 口径一致） */
  planId: string
  games: number
  /** 单树 = 该树静态读数；portfolio = general 层（各层另在 portfolio.layers） */
  static: MeshStaticSummary
  trace: MeshTraceReadout
  zeroIntentPlan: boolean
  counters: MeshStatsCounters
  /** 意图声明视图（单树 = 该树；portfolio = general 层；各层另在 portfolio.layers） */
  intentDecls: MeshIntentDecl[]
  /** 链子节（chain-stats 报告对象，逐字段原样保留） */
  chains: ChainStatsReport
  portfolio?: MeshStatsPortfolioInfo
  warnings: string[]
  guards: string[]
}

export interface MeshStatsRunReportInput {
  runDir: string
  side: 0 | 1
  plan: MeshPlanInput
  planId?: string
  traces?: readonly (readonly MeshTraceEntry[])[]
  /** 链子节（调用方按 chain-stats 的同一组合方式装配） */
  chains: ChainStatsReport
  games?: number
  warnings?: readonly string[]
  generatedAt?: string
}

export interface MeshStatsPortfolioReportInput {
  runDir: string
  side: 0 | 1
  /** 各层树（general 在前） */
  trees: readonly MeshStatsPortfolioTree[]
  portfolioId: string | null
  routing: MeshStatsRouting
  unresolvedLayers?: ReadonlyArray<{ label: string; planRef: string; planId: string | null }>
  traces?: readonly (readonly MeshTraceEntry[])[]
  chains: ChainStatsReport
  games?: number
  warnings?: readonly string[]
  generatedAt?: string
}

/** portfolio 模式追加的护栏（通用口径同 MESH_GUARDS） */
const MESH_PORTFOLIO_GUARDS = [
  "portfolio 模式：各层树**分别**跑同一 mesh 判据（意图网是树内结构，层间不合并；trace 侧意图 id 不带层信息，跨层同名意图会并到同一行——层内命名建议带层语义前缀）。",
  "拓扑读数（intents/edges/unreachable/orphan/entryShadowed）为**各层求和**；trace 读数（entries/activations/fires）按 trace 条目计数，不按层拆分。",
  "zeroIntentLayers = 组合内「意图数 = 0」的层数（逐层判据）；顶层 static/trace 取 general 层，便于与单树形状对齐。",
]

/** 单层静态+trace 读数（portfolio 与单树共用装配） */
function layerRunOf(tree: MeshStatsPortfolioTree, traces: readonly (readonly MeshTraceEntry[])[]): MeshStatsLayerRun {
  const model = collectMeshStatics(tree.plan)
  const summary = summarizeMeshStatics(model)
  return {
    layer: tree.layer,
    label: tree.label,
    planId: tree.planId,
    planPath: tree.planPath,
    source: tree.source,
    static: summary,
    trace: aggregateMeshTraces(model, traces),
    zeroIntentPlan: summary.zeroIntent,
    intentDecls: meshIntentDeclsOf(tree.plan),
  }
}

function countersOf(layers: readonly MeshStatsLayerRun[]): MeshStatsCounters {
  return {
    intents: layers.reduce((s, l) => s + l.static.intents, 0),
    intentEdges: layers.reduce((s, l) => s + l.static.edges, 0),
    intentActivations: layers.reduce((s, l) => s + l.trace.intents.reduce((a, i) => a + i.activations, 0), 0),
    edgeFires: layers.reduce((s, l) => s + l.trace.edges.reduce((a, e) => a + e.fires, 0), 0),
    meshUnreachableEdges: layers.reduce((s, l) => s + l.static.unreachableEdges.length, 0),
    meshOrphanIntents: layers.reduce((s, l) => s + l.static.orphanIntents.length, 0),
    zeroIntentPlans: layers.filter((l) => l.zeroIntentPlan).length,
    entryShadowedIntents: layers.reduce((s, l) => s + l.static.entryShadowedIntents.length, 0),
    fireRateNa: layers.reduce((s, l) => s + l.trace.fireRateNa, 0),
  }
}

/** 单层读数 → 告警行（单树 `buildMeshStatsReport` 与 portfolio 逐层共用同一判据） */
function layerWarnings(summary: MeshStaticSummary, trace: MeshTraceReadout, prefix = ""): string[] {
  const out: string[] = []
  if (summary.zeroIntent) out.push(`${prefix}该树无意图层（zeroIntentPlans +1）：未声明任何 intents/edges，mesh 读数全空`)
  if (summary.orphanIntents.length > 0) out.push(`${prefix}孤立意图 ${summary.orphanIntents.length} 个：${summary.orphanIntents.join(", ")}`)
  if (summary.entryShadowedIntents.length > 0) out.push(`${prefix}恒真入口被遮蔽 ${summary.entryShadowedIntents.length} 个：${summary.entryShadowedIntents.join(", ")}`)
  if (summary.unreachableIntents.length > 0) out.push(`${prefix}机械不可达意图 ${summary.unreachableIntents.length} 个：${summary.unreachableIntents.join(", ")}`)
  if (summary.shadowedEdges.length > 0) out.push(`${prefix}被恒真边遮蔽的死边 ${summary.shadowedEdges.length} 条：${summary.shadowedEdges.join(", ")}`)
  if (summary.danglingEdges.length > 0) out.push(`${prefix}边目标不是已声明意图 ${summary.danglingEdges.length} 条（校验 #2 应已拦下）：${summary.danglingEdges.join(", ")}`)
  if (trace.undeclaredIntents.length > 0) out.push(`${prefix}trace 出现静态树没有的意图 ${trace.undeclaredIntents.length} 个：${trace.undeclaredIntents.join(", ")}（计数异常或旧产物）`)
  if (trace.undeclaredEdges.length > 0) out.push(`${prefix}trace 出现静态树未声明的边转移 ${trace.undeclaredEdges.length} 条：${trace.undeclaredEdges.join(", ")}`)
  return out
}

/** 单树 run 报告（plan:mesh-stats 的 v1 路径；trace 缺省 = 只有静态模型） */
export function buildMeshStatsRunReport(input: MeshStatsRunReportInput): MeshStatsRunReport {
  const model = collectMeshStatics(input.plan)
  const summary = summarizeMeshStatics(model)
  const trace = aggregateMeshTraces(model, input.traces ?? [])
  const layers: MeshStatsLayerRun[] = [{
    layer: "general",
    label: null,
    planId: input.planId ?? "",
    planPath: null,
    source: null,
    static: summary,
    trace,
    zeroIntentPlan: summary.zeroIntent,
    intentDecls: meshIntentDeclsOf(input.plan),
  }]
  const warnings = [...(input.warnings ?? []), ...layerWarnings(summary, trace)]
  if (input.chains.zeroChainPlan) warnings.push("该树无旗标链（zeroChainPlan +1；见 chains 子节）")
  return {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    runDir: input.runDir,
    side: input.side,
    mode: "single",
    planId: input.planId ?? "",
    games: input.games ?? (input.traces?.length ?? 0),
    static: summary,
    trace,
    zeroIntentPlan: summary.zeroIntent,
    counters: countersOf(layers),
    intentDecls: layers[0].intentDecls,
    chains: input.chains,
    warnings,
    guards: [...MESH_GUARDS],
  }
}

/**
 * portfolio（两层组合）run 报告：各层分别跑 mesh 判据，逐层 `zeroIntentPlan`；
 * 顶层 static/trace 取 general 层；counters 为各层求和（见 MESH_PORTFOLIO_GUARDS）。
 */
export function buildMeshStatsPortfolioReport(input: MeshStatsPortfolioReportInput): MeshStatsRunReport {
  const traces = input.traces ?? []
  const layers = input.trees.map((t) => layerRunOf(t, traces))
  const general = layers.find((l) => l.label === null) ?? layers[0]
  const warnings = [...(input.warnings ?? [])]
  for (const l of layers) warnings.push(...layerWarnings(l.static, l.trace, `[${l.layer}] `))
  const zeroIntentLayers = layers.filter((l) => l.zeroIntentPlan).length
  if (zeroIntentLayers > 0) {
    warnings.push(`组合内 ${zeroIntentLayers} 层无意图层（zeroIntentPlans 逐层 +1）：${layers.filter((l) => l.zeroIntentPlan).map((l) => l.layer).join(", ")}`)
  }
  if (input.chains.zeroChainPlan) warnings.push("组合内跨层合并后无旗标链（zeroChainPlan +1；见 chains 子节）")
  if ((input.unresolvedLayers ?? []).length > 0) {
    warnings.push(`组合内 ${input.unresolvedLayers!.length} 个 single 层的 planRef 不可解析（未纳入静态 mesh 模型）：${input.unresolvedLayers!.map((u) => u.label).join(", ")}`)
  }
  const portfolio: MeshStatsPortfolioInfo = {
    portfolioId: input.portfolioId,
    routed: input.routing,
    layers,
    zeroIntentLayers,
    unresolvedLayers: [...(input.unresolvedLayers ?? [])],
  }
  return {
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    runDir: input.runDir,
    side: input.side,
    mode: "portfolio",
    planId: general?.planId ?? "",
    games: input.games ?? traces.length,
    static: general?.static ?? summarizeMeshStatics(collectMeshStatics({})),
    trace: general?.trace ?? aggregateMeshTraces(collectMeshStatics({}), []),
    zeroIntentPlan: general?.zeroIntentPlan ?? true,
    counters: countersOf(layers),
    intentDecls: general?.intentDecls ?? [],
    chains: input.chains,
    portfolio,
    warnings,
    guards: [...MESH_GUARDS, ...MESH_PORTFOLIO_GUARDS],
  }
}

// ── 段行 / report.md 渲染（P3：reflect 注入段与 CLI 报告**同一组渲染函数**）──
//
// 单一来源纪律：`# Intent mesh` 注入段与 `plan:mesh-stats` 的 report.md 都由下面这几个
// 函数渲染（段 = 裸行，md = 同一行加 `- ` 前缀），因此「段 ≡ CLI 报告」不靠人工对账，
// 而是同一实现的两个出口（验收 ① 有逐字段解析测试兜底）。

/** 无意图层的一行说明（zeroIntentPlans；与 `CHAIN_STATS_ZERO_LINE` 同法） */
export const MESH_ZERO_LINE = "no intent layer in this plan (zeroIntentPlans) — the tree declares no intents/edges"

/** 装载失败的一行说明（降级；不阻断 reflect 启动） */
export function meshDegradedLine(reason: string): string {
  return `intent mesh unavailable for this run directory — ${reason} (mechanical mesh readouts skipped; reflection continues without them)`
}

/** 逐意图一行（字段序 = spec §7.1 模板；声明信息按报告的 intentDecls 补） */
export function formatMeshIntentLine(row: MeshIntentTrace, decl: MeshIntentDecl | undefined): string {
  const kind = decl?.kind ?? "—"
  const entry = decl?.entry_priority !== undefined ? String(decl.entry_priority) : "—"
  const actions = row.actions === null ? "n/a" : `${row.actions.min}/${row.actions.median}/${row.actions.max}`
  const rules = row.rules.length === 0
    ? "[]"
    // P1-5：disabled 细分读数 `,dN` 只在 > 0 时括注（= 0 时行文本与旧产物逐字节一致）；
    // cN（constraint）仍是 thenMiss − av − pf，disabled 不参与该减除式
    : `[${row.rules.map((r) => `${r.ruleRef} hits${r.hits}/thenMiss${r.thenMiss}(av${r.availability},pf${r.previewFiltered}${r.disabled > 0 ? `,d${r.disabled}` : ""},c${r.constraint})`).join(", ")}]`
  return `intent ${row.id} kind=${kind} entry=${entry} — entries ${row.entries} — actions ${actions} — verdicts s${row.verdicts.success}/f${row.verdicts.fail}/i${row.verdicts.interrupt}/cap${row.verdicts.maxActions} — rules ${rules}`
}

/**
 * 方案 B P2：`scripts:` 子节的**子节标题**（与逐意图/逐边行同段）。
 * 装配纪律：`meshScriptLines(report.trace)` 非空时才出标题 + 行（无脚本计划 ⇒ 零行 ⇒
 * 旧段/旧 report.md 逐字节不变）。**标题由装配层给**（reflect 注入段与 plan:mesh-stats
 * 的 report.md 各自决定缩进/位置），本模块只提供标题常量与行渲染。
 */
export const MESH_SCRIPTS_HEADER = "scripts:"

/**
 * 逐步/逐意图脚本一行（**与 `formatMeshIntentLine` 同风格**；字段序固定、逗号分隔）。
 *
 * 形态：`script intent <id> steps=<n> after_exhausted=<v> — steps [<ruleRef> hits<h>/thenMiss<t>(av<a>,pf<p>,c<c>) ev adv<A>/miss<M>/cf<C>/ab<B>, …] — tail exhausted<E>/restart<R>`
 *
 * 口径：
 * - `hits/thenMiss(av,pf,c)` 与逐意图行的 `rules [...]` **同一实现**（`MeshRuleCounts`）；
 * - `ev` = 该步的事件计数（advance / step_miss / checkpoint_fail / abort）；
 * - `exhausted` / `restart` 是整脚本级（步序越界）⇒ 只在行尾 `tail` 段出现；
 * - 步 `id`（写了才有）渲染为 `(id=<name>)`；checkpoint 恒真（省略/[]）渲染 `taut`。
 */
export function formatMeshScriptLine(row: MeshIntentScript): string {
  const steps = row.rows.length === 0
    ? "[]"
    : `[${row.rows.map((r) => {
      const id = r.id !== undefined ? `(id=${r.id})` : ""
      const taut = r.tautologicalCheckpoint ? ",taut" : ""
      const ev = `ev adv${r.events.advance}/miss${r.events.stepMiss}/cf${r.events.checkpointFail}/ab${r.events.abort}`
      return `${r.ruleRef}${id} hits${r.hits}/thenMiss${r.thenMiss}(av${r.availability},pf${r.previewFiltered}${r.disabled > 0 ? `,d${r.disabled}` : ""},c${r.constraint}${taut}) ${ev}`
    }).join(", ")}]`
  return `script intent ${row.id} steps=${row.steps} after_exhausted=${row.afterExhausted} — steps ${steps} — tail exhausted${row.events.exhausted}/restart${row.events.restart}`
}

/**
 * `scripts:` 子节的行（**不含标题**——标题 = `MESH_SCRIPTS_HEADER`，由装配层前置）。
 * 无脚本面（`readout.scripts` 缺省/空）⇒ 空数组（装配层据此不出子节）。
 */
export function meshScriptLines(readout: MeshTraceReadout): string[] {
  return (readout.scripts ?? []).map(formatMeshScriptLine)
}

/** 逐边一行（字段序 = spec §7.1 模板；fireRate = n/a 时不报 0） */
export function formatMeshEdgeLine(row: MeshEdgeTraceRow): string {
  const parts = [
    `edge ${row.from} -> ${row.to} [prio ${row.priority === null ? "—" : row.priority}]`,
    `— fires ${row.fires}`,
    `— fireRate ${row.fireRate === null ? "n/a" : row.fireRate.toFixed(2)}`,
  ]
  if (row.shadowed) parts.push(`— shadowed${row.shadowedBy !== null ? `(by ${row.shadowedBy})` : ""}`)
  if (row.duplicatePair) parts.push("— duplicatePair")
  if (!row.declared) parts.push("— undeclared")
  return parts.join(" ")
}

/** 拓扑一行（unreachable/orphan/entry-shadowed；空数组渲染 `[]`） */
export function formatMeshTopologyLine(s: MeshStaticSummary): string {
  return `unreachable intents [${s.unreachableIntents.join(", ")}] — unreachable edges [${s.unreachableEdges.join(", ")}] — orphan intents [${s.orphanIntents.join(", ")}] — entry shadowed [${s.entryShadowedIntents.join(", ")}]`
}

/**
 * 可 patch 目标一行（P3.5；**P3 只注入了读数，没注入动作空间**）：
 * 逐意图/逐边行给的是「现状读数」，本行给的是「这些读数对应哪些 op 目标」——
 * 意图 id 走 `revise_intent`/`remove_intent`（新增走 `add_intent`），声明边走
 * `revise_edge`（定位键 = `from->to@priority`），意图局部规则走 `revise`/`remove`
 * 的 `intent:<id>:global:<p>` 键（`add` 用 `intentRef`）。全部字段从报告本身取
 * （声明意图 = `intentDecls`，可定位边 = `declared` 边，局部规则 = 逐意图行的 rules），
 * 故与段内上面几行同源。
 *
 * 返回 `null` 的两种态（render 两侧共用本判据，不各写一份）：
 * - **零意图态**：没有意图/边可 patch（段只出 MESH_ZERO_LINE）；
 * - **portfolio 态**：报告顶层的 `intentDecls`/`trace` 只覆盖 general 层，而意图层 op 在
 *   portfolio 目标下必须带 `layer` 键 —— 不带层的单树目标行会误导，故不出（与 md 的
 *   逐层分节口径一致）。
 */
export function meshPatchableLine(report: MeshStatsRunReport): string | null {
  if (report.mode !== "single" || report.static.zeroIntent) return null
  const intents = report.intentDecls.map((d) => d.id)
  const edges = report.trace.edges
    .filter((e) => e.declared && e.priority !== null)
    .map((e) => `${e.from}->${e.to}@${e.priority}`)
  const localRules = report.trace.intents.flatMap((row) => row.rules.map((r) => r.ruleRef))
  return `patchable: intents [${intents.join(", ")}] via revise_intent/remove_intent (add: add_intent); edges [${edges.join(", ")}] via revise_edge; local rules [${localRules.join(", ")}] via revise/remove/add (ruleRef intent:<id>:global:<p>)`
}

/** 意图 id → 声明视图（kind/entry_priority 渲染用；报告自带 `intentDecls`） */
export type MeshIntentDeclLookup = (intentId: string) => MeshIntentDecl | undefined

/** decl 列表 → 查表函数 */
export function meshDeclLookup(decls: readonly MeshIntentDecl[]): MeshIntentDeclLookup {
  const map = new Map(decls.map((d) => [d.id, d]))
  return (id) => map.get(id)
}

/**
 * 一个 mesh 报告 → 段/md 共用的**意图网行**（逐意图/逐边/拓扑 + 可 patch 目标一行；
 * **不含** chains 子节——链行由 `meshChainLines` 单独给出，段与 md 各自决定子节标题的位置）。
 * 零意图/portfolio 态不出 patchable 行（判据单一来源 = `meshPatchableLine`）。
 */
export function meshReportLines(report: MeshStatsRunReport): string[] {
  const out: string[] = []
  if (report.static.zeroIntent) {
    out.push(MESH_ZERO_LINE)
  } else {
    const declOf = meshDeclLookup(report.intentDecls)
    for (const row of report.trace.intents) out.push(formatMeshIntentLine(row, declOf(row.id)))
    for (const row of report.trace.edges) out.push(formatMeshEdgeLine(row))
    out.push(formatMeshTopologyLine(report.static))
    const patchable = meshPatchableLine(report)
    if (patchable !== null) out.push(patchable)
  }
  return out
}

/** chains 子节行（单一来源 = chain-stats.ts 的行渲染器；无链 = zeroChainPlan 一行） */
export function meshChainLines(chains: ChainStatsReport): string[] {
  return chains.chains.length === 0 ? [CHAIN_STATS_ZERO_LINE] : chains.chains.map(renderChainStatsLine)
}

/** portfolio 模式下每层独立的行集合（层头 + 该层行；各层用**自己**的 intentDecls） */
export function meshPortfolioLines(report: MeshStatsRunReport): string[] {
  const p = report.portfolio
  if (p === undefined) return []
  const out: string[] = []
  for (const layer of p.layers) {
    out.push(`layer ${layer.layer} planId=${layer.planId} intents ${layer.static.intents} edges ${layer.static.edges}`)
    if (layer.static.zeroIntent) {
      out.push(MESH_ZERO_LINE)
      continue
    }
    const declOf = meshDeclLookup(layer.intentDecls)
    for (const row of layer.trace.intents) out.push(formatMeshIntentLine(row, declOf(row.id)))
    for (const row of layer.trace.edges) out.push(formatMeshEdgeLine(row))
    out.push(formatMeshTopologyLine(layer.static))
  }
  if (p.unresolvedLayers.length > 0) {
    out.push(`unresolved layers [${p.unresolvedLayers.map((u) => `${u.label}(${u.planRef})`).join(", ")}]`)
  }
  return out
}

// ── report.md ──────────────────────────────────────────────────────────

/**
 * 纯函数：run 报告 → report.md 文本（`plan:mesh-stats --out` 的落盘兄弟文件）。
 * 逐意图/逐边行**与注入段逐字段同源**（同一渲染函数，行前缀 `- `）。
 */
export function renderMeshStatsMarkdown(report: MeshStatsRunReport): string {
  const out: string[] = []
  const c = report.counters
  out.push("# plan:mesh-stats 报告（意图网静态 + trace 读数）")
  out.push("")
  out.push(`- generatedAt: ${report.generatedAt}`)
  out.push(`- runDir: ${report.runDir}`)
  out.push(`- side: ${report.side} ｜ mode: ${report.mode} ｜ planId: ${report.planId} ｜ games: ${report.games}`)
  out.push(`- counters: intents=${c.intents} intentEdges=${c.intentEdges} intentActivations=${c.intentActivations} edgeFires=${c.edgeFires} meshUnreachableEdges=${c.meshUnreachableEdges} meshOrphanIntents=${c.meshOrphanIntents} zeroIntentPlans=${c.zeroIntentPlans} entryShadowedIntents=${c.entryShadowedIntents} fireRateNa=${c.fireRateNa}`)
  out.push("")
  if (report.portfolio !== undefined) {
    const p = report.portfolio
    const routed = p.routed.mode === "single" ? `single:${p.routed.label}` : "general-only"
    out.push("## portfolio（两层组合）")
    out.push("")
    out.push(`- portfolioId: ${p.portfolioId ?? "（sidecar 未记）"} ｜ 本 run routing: ${routed}`)
    out.push(`- 层数 ${p.layers.length} ｜ zeroIntentLayers ${p.zeroIntentLayers}`)
    out.push("")
    out.push("| layer | planId | intents | edges | zeroIntentPlan | unreachableEdges | orphanIntents | planPath |")
    out.push("|---|---|---:|---:|---|---:|---:|---|")
    for (const l of p.layers) {
      out.push(`| ${l.layer} | ${l.planId} | ${l.static.intents} | ${l.static.edges} | ${l.zeroIntentPlan ? "yes" : "no"} | ${l.static.unreachableEdges.length} | ${l.static.orphanIntents.length} | ${l.planPath ?? "—"} |`)
    }
    out.push("")
    if (p.unresolvedLayers.length > 0) {
      out.push(`> ⚠ 未纳入 mesh 模型的 single 层 ${p.unresolvedLayers.length} 个：${p.unresolvedLayers.map((u) => `${u.label}（planRef=${u.planRef}）`).join("，")}`)
      out.push("")
    }
  }
  out.push("## 口径护栏（读表前必读）")
  out.push("")
  for (const g of report.guards) out.push(`- ${g}`)
  out.push("")
  out.push("## 静态读数")
  out.push("")
  out.push(`- intents ${report.static.intents} ｜ edges ${report.static.edges} ｜ zeroIntent ${report.static.zeroIntent ? "yes" : "no"}`)
  out.push(`- reachable intents [${report.static.reachableIntents.join(", ")}] ｜ effective entries [${report.static.effectiveEntries.join(", ")}] ｜ tautologicalEntryWinner ${report.static.tautologicalEntryWinner ?? "—"}`)
  out.push(`- unknown edges [${report.static.unknown.edges.join(", ")}]（**未判定**，不得读作死边）`)
  out.push("")
  out.push("## 逐意图 / 逐边 / 拓扑（与 `# Intent mesh` 注入段同源）")
  out.push("")
  if (report.mode === "portfolio") {
    for (const line of meshPortfolioLines(report)) out.push(`- ${line}`)
  } else if (report.static.zeroIntent) {
    out.push(`- ${MESH_ZERO_LINE}`)
  } else {
    const declOf = meshDeclLookup(report.intentDecls)
    for (const row of report.trace.intents) out.push(`- ${formatMeshIntentLine(row, declOf(row.id))}`)
    for (const row of report.trace.edges) out.push(`- ${formatMeshEdgeLine(row)}`)
    out.push(`- ${formatMeshTopologyLine(report.static)}`)
    // 可 patch 目标行（P3.5）：与 `# Intent mesh` 注入段**同一判据 + 同一渲染函数**
    const patchable = meshPatchableLine(report)
    if (patchable !== null) out.push(`- ${patchable}`)
  }
  out.push("")
  out.push("## chains 子节（chain-stats 报告模型）")
  out.push("")
  out.push(`- chains ${report.chains.chains.length} ｜ zeroChainPlan ${report.chains.zeroChainPlan ? "yes" : "no"} ｜ flagsSet ${report.chains.totals.flagsSet} ｜ deadEndFlags ${report.chains.totals.deadEndFlags} ｜ orphanReads ${report.chains.totals.orphanReads} ｜ inversePairs ${report.chains.totals.inversePairs}`)
  out.push("")
  for (const line of meshChainLines(report.chains)) out.push(`- ${line}`)
  out.push("")
  if (report.warnings.length > 0) {
    out.push("## 告警")
    out.push("")
    for (const w of report.warnings) out.push(`- ${w}`)
    out.push("")
  }
  return out.join("\n")
}
