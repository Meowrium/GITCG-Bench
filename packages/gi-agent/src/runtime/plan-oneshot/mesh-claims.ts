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
 * mesh-claims — 意图/边/结构/采用四类 **falsifiableClaim 的机械求值器**
 * （设计 §7.3；P3 交付物 ④）。
 *
 * 动机（设计 §7.3 末段，必须写明的对照）：r8 现状是 54 条 op 里 39 条的静态回放断言
 * `no-target`——engine-only 臂里**数值修订类**断言（`damage_min` / `kills` / 骰子闸）
 * 结构性失效（preview 数值在无 oracle 臂不可观测）。本模块刻意让 claim 落在
 * **trace 计数 / mesh 静态读数 / 生成侧采用读数**上（引擎侧可观测量），故 claim 与
 * 判据同源、可机械求值。
 *
 * claim 语法（§7.3 表的机械形态；全部大小写敏感、空白宽松）：
 * ```
 * intent:<id> entries >= 1              intent:<id> verdicts.fail == 0
 * intent:<id> actions.median <= 2       intent:<id> activations >= 1
 * intent:<id> rules.hits >= 1           intent:<id> rules.thenMiss == 0
 * intent:<id> edgeIn >= 1               intent:<id> decisions >= 1
 * edge:<from>-><to> fires >= 1          edge:<from>-><to>@<p> fireRate > 0
 * edge:<from>-><to> sourceDecisions >= 1
 * unreachableEdges == 0                 orphanIntents == 0
 * unreachableIntents == 0               entryShadowedIntents == 0
 * intents >= 1                          edges >= 1
 * zeroIntent == false                   authorAttemptedMesh == true
 * ```text
 * 求值对象 = **证据 run 目录的 mesh 读数**（`static` = 该 run 归档树的静态模型，
 * `trace` = 该 run 逐局 trace 的意图聚合）——即模型在 `# Intent mesh` 段里看到的同一批
 * 数字（`cli/mesh-stats-io.ts` 的同一装配点）。多对手组时逐组求值：任一组成立 = `hit`。
 *
 * ── 结果指标 claim（L1-4 解决方案 2「claim 支持结果指标」，2026-10-09）──
 *
 * 第四族语法（与上面三族同形，但**读数来自配对判据、不是证据 run 的静态读数**）：
 * ```
 * plan.winRate >= 3        plan.avgRounds <= -0.5
 * ```
 * 读数口径（`ablate-criteria.ts` / `plan-gate.ts` / `cli/strength-gate.ts` 的配对协议）：
 * `plan.winRate` = 配对 ΔWR（**百分点**，修订臂 − 基线臂；`plan:gate` 的 `meanDiffPp`），
 * `plan.avgRounds` = 配对 Δ平均回合数（修订臂 − 基线臂；`plan:gate` 的 `rounds.diffAvg`
 * = 逐种子回合差再平均。**2026-10-09 前落盘的旧闸产物无 `rounds` 键 ⇒ 该字段缺失 ⇒ 保持 deferred**）。
 * 比较式与既有三族共用 `COMPARATORS` / `VALUE_TOKEN`（负数合法：`plan.avgRounds <= -0.5`）。
 * **判定口径 = 点估计对 claim 自己阈值**（与 `ablate-criteria.ts` 的胜率判据同口径：点估计 +
 * N≥20 闸）；配对区间（`plan:gate` 的百分位 bootstrap）与闸的三区裁决以 `verdict` / `CI=` 的
 * 形式随行进 `detail`，**不覆盖**该数值比较——claim 写的是自己的阈值，读侧要更严可据 CI 自行收紧。
 * 有意不做的替代口径：`supported⇒hit / rejected⇒miss / inconclusive⇒deferred`（那会让
 * `plan.winRate >= 3` 在 n=20、Δ=+10pp、CI=[0,25] 时报 deferred，"settle 不了"与
 * "点估计已越过阈值"两种事实只能留一个）。
 *
 * **求值路由（与过程指标分开的硬边界）**：回放给不出 winRate ⇒ 结果指标 claim **不走**
 * 静态回放求值，也**不在 patch 合并热路径上同步跑 20 局**。求值分两层：
 * ① 合并时只**登记**（`status = "deferred"`，不落 hit/miss 假账）；
 * ② 由**配对闸的裁决读数**（`--strength-gate on` 的 finalGate 裁决，经
 *    `resultReadingOfGate` → `backfillResultClaims`）或事后离线工具（`plan:gate` /
 *    `plan:arena` 的报告 → `resultReadingOfPaired`）回填 ⇒ `hit` / `miss`。
 * 样本不足（`pairs < RESULT_CLAIM_MIN_PAIRS` = ablate-criteria 的 N≥20 纪律）或读数缺失
 * ⇒ **仍为 `deferred`**（"样本不足不下正面结论"同样不许下负面结论）。
 *
 * 状态词表（与 r8 的断言读数对齐，便于并读）：
 * - `hit`：至少一组证据下 claim 成立；
 * - `miss`：可求值但都不成立（**这仍是有效读数**：claim 落在可观测量上，只是说错了）；
 * - `no-target`：不可求值（引用的意图/边不存在、metric 为 n/a（`actions`/`fireRate` = null）、
 *   类型不匹配）——r8 的 39/54 就是这个桶；
 * - `unparsable`：不是 mesh 语法的 claim（如 preview 数值类：`damage_min >= 4`）——
 *   单独成桶，**不混进 no-target**（否则会掩盖"claim 没落在 trace 上"这一事实）；
 * - `deferred`：**语法合法、读数尚未产生**（结果指标族的常态）——与 `no-target`（读数面不存在）
 *   和 `miss`（读数说 claim 不成立）都不同：合并路径上不得被读成任何一侧的结论。
 */

import { ABLATE_MIN_GAMES } from "./cli/ablate-criteria.js"
import type { MeshStaticSummary, MeshTraceReadout } from "./mesh-stats.js"

/** claim 的粒度（§7.3 的四行 + L1-4 的结果指标行） */
export type MeshClaimGranularity = "intent" | "edge" | "structure" | "adoption" | "result" | "unknown"

export type MeshClaimStatus = "hit" | "miss" | "no-target" | "unparsable" | "deferred"

/**
 * 结果指标 claim 求值所需的最少配对数 = `ablate-criteria.ts` 的噪声纪律（§4：N≥20 才下
 * 方向性结论）。**单一来源**：直接复用该模块导出的 {@link ABLATE_MIN_GAMES}，与
 * `cli/strength-gate.ts` 的 `STRENGTH_GATE_DEFAULTS.minPairs` 同值（三者必须一致；
 * `mesh-claims.test.ts` 有恒等式断言）。
 */
export const RESULT_CLAIM_MIN_PAIRS = ABLATE_MIN_GAMES

/**
 * 结果指标 claim 的**配对判据读数**（第二层求值的唯一输入）。
 *
 * 来源二选一：① reflect 内接的强度闸裁决（`resultReadingOfGate`，`--strength-gate on`）；
 * ② 事后离线工具（`plan:gate` / `plan:arena` 的报告 → `resultReadingOfPaired`）。
 * 读数缺失的字段一律 `null`（**绝不填 0**：0 是一个真实读数，缺失不是）。
 */
export interface MeshClaimResultReading {
  /** 读数来源标签（进 detail；如 `"strength-gate"` / `"plan:gate"`） */
  source: string
  /** 闸的三区裁决（若读数来自闸；诊断留痕，**不覆盖数值比较**：claim 写的是自己的阈值） */
  verdict?: string | null
  /** 配对局数（N≥20 纪律的样本量；`null` = 无读数） */
  pairs: number | null
  /** 配对 ΔWR（百分点，修订臂 − 基线臂；`null` = 无读数） */
  winRatePp: number | null
  /** 配对 Δ平均回合数（回合，修订臂 − 基线臂；`null` = 无读数，如旧闸产物无 `rounds` 键 / 读数源不产回合差） */
  avgRounds: number | null
  /**
   * 配对区间（百分点；百分位 bootstrap，与 `plan:gate` 同源）。**只作诊断随行**：本模块的
   * hit/miss 判定是**点估计对 claim 自己阈值**的比较（与 `ablate-criteria` 的胜率判据同口径：
   * 点估计 + N≥20 闸），区间不覆盖该比较——但它会进 detail，读侧据此可自行收紧口径。
   */
  ciLowerPp?: number | null
  ciUpperPp?: number | null
  /** 一行诊断注记（英文；进 detail 与产物键） */
  note?: string
}

/** 求值选项（第三参；缺省 = 无配对读数 ⇒ 结果指标 claim 落 `deferred`） */
export interface MeshClaimEvaluationOptions {
  result?: MeshClaimResultReading | null
}

/** 一个证据 run 目录的求值上下文（与 `# Intent mesh` 段同源） */
export interface MeshClaimContext {
  label: string
  static: MeshStaticSummary
  trace: MeshTraceReadout
  /**
   * 生成侧采用读数。reflect/patch 路径没有 author 的 harness sidecar，故用**当前树**的
   * 机械代理：`intents >= 1 且 edges >= 1`（= 该代产物确实声明了意图与边）。
   * 与 author 侧 `counters.authorAttemptedMesh` 同判据、不同作用域（此处为产物树）。
   */
  authorAttemptedMesh: boolean
}

export interface MeshClaimEval {
  claim: string
  granularity: MeshClaimGranularity
  /** 求值目标（`intent:<id>` / `<from>-><to>` / 结构键；不可解析时为 "" ） */
  target: string
  /** metric 名（不可解析时 ""） */
  metric: string
  status: MeshClaimStatus
  /** 匹配形态：strict = 整串即 claim；extracted = 从自由文本抽出第一个可核对片段；none = 不可解析 */
  matched: "strict" | "extracted" | "none"
  /** extracted 形态下被抽出的片段原文（可复核）；strict/none 缺省 */
  extracted?: string
  /** 同一 claim 里剩余的同类可核对片段数（只求值第一个；>0 表示 claim 里还有别的主张） */
  extraMatches?: number
  /** 逐组求值摘要（英文；进 statsNote / 报告） */
  detail: string
}

const COMPARATORS = new Set([">=", "<=", "==", "!=", ">", "<"])
const INTENT_ID = "[A-Za-z0-9_-]+"

/**
 * metric 同义词表（**有数值语义**的摘要口径词 → 语法 canonical 名）。
 *
 * 动机（2026-09-21 第十次 patch 协议批，实测 `output/laixiao-vs-shuizao-20260921/`）：
 * 模型读到的核验行用的是 `perRuleHits` / `hits` / `thenMiss` / `constraint-miss` 这套词
 * （patch 核验、`# Intent mesh` 的局部规则读数、thenMiss 三分），照抄进 claim 时旧词表
 * 一律不认 ⇒ 白白落 `unparsable`。**只收名词同义**：比较词（`more` / `increase` /
 * `turns positive` / `stays`）**没有数值界**，收了就等于伪造可核验性，一律仍落
 * `unparsable`（接受/拒绝边界由 `mesh-claims.test.ts` 钉住）。
 */
const METRIC_ALIASES: Readonly<Record<string, string>> = {
  hits: "rules.hits",
  ruleHits: "rules.hits",
  perRuleHits: "rules.hits",
  thenMiss: "rules.thenMiss",
  ruleThenMiss: "rules.thenMiss",
  constraint: "rules.constraint",
  constraintMiss: "rules.constraint",
  "constraint-miss": "rules.constraint",
  availability: "rules.availability",
  availabilityMiss: "rules.availability",
  previewFiltered: "rules.previewFiltered",
  previewFilteredMiss: "rules.previewFiltered",
}
/** intent 族 metric 的归一化（同义词 → canonical；其余原样返回） */
function normalizeIntentMetric(metric: string): string {
  return METRIC_ALIASES[metric] ?? metric
}

/**
 * metric 词表（strict / loose / shape 三处共用，避免漂移）。
 * 裸 `actions` 读作 `actions.median`（per-entry 动作数的中位数 = 粘滞探针；文档口径见 §7.3）。
 * 末段 = 同义词（`METRIC_ALIASES` 的键，`-` 需转义）——只影响 intent 族。
 */
const INTENT_ALIAS_ALTERNATION = "hits|ruleHits|perRuleHits|thenMiss|ruleThenMiss|constraint|constraintMiss|constraint\\-miss|availability|availabilityMiss|previewFiltered|previewFilteredMiss"
const INTENT_METRICS = `entries|activations|edgeIn|decisions|actions(?:\\.(?:min|median|max))?|verdicts\\.(?:success|fail|interrupt|maxActions)|rules\\.(?:hits|thenMiss|constraint|availability|previewFiltered)|(?:${INTENT_ALIAS_ALTERNATION})`
const EDGE_METRICS = "fires|fireRate|sourceDecisions|priority|declared|shadowed"
const STRUCTURE_METRICS = "unreachableEdges|orphanIntents|unreachableIntents|entryShadowedIntents|danglingEdges|fireRateNa|intents|intentEdges|edges|zeroIntent|authorAttemptedMesh"
/**
 * 结果指标词表（L1-4 解决方案 2）：**plan 级**（无 target），读数 = 配对判据的增量。
 * canonical 名为 `plan.<metric>`（`plan.` 前缀即"这是整棵树的配对读数"这一命名空间）。
 */
const RESULT_METRICS = "winRate|avgRounds"
/** 期望值 token（数字或布尔）——严格与抽取形态都收紧到它，句子余文绝不吞进期望值 */
const VALUE_TOKEN = "(-?\\d+(?:\\.\\d+)?|true|false)"

/**
 * 严格形态：**整串** = claim（首尾锚定 + 值收缩为单个 token）。
 * 故「句子里恰好含片段」不会走严格腿（走下面的抽取腿），避免把整句余文当成期望值。
 */
const INTENT_CLAIM_RE = new RegExp(`^intent:(${INTENT_ID})\\s+(${INTENT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}\\s*$`)
const EDGE_CLAIM_RE = new RegExp(`^edge:(${INTENT_ID})->(${INTENT_ID})(?:@(-?\\d+(?:\\.\\d+)?))?\\s+(${EDGE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}\\s*$`)
const STRUCTURE_CLAIM_RE = new RegExp(`^(${STRUCTURE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}\\s*$`)
/** 结果指标严格形态（`plan.winRate >= 3`；也是回填时重解析用的同一语法） */
const RESULT_CLAIM_RE = new RegExp(`^plan\\.(${RESULT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}\\s*$`)

/** 形状腿（只用于「语法形状对、值不可解析」的粒度归类；不参与求值） */
const INTENT_SHAPE_RE = new RegExp(`^intent:(${INTENT_ID})\\s+(${INTENT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*(.+)$`)
const EDGE_SHAPE_RE = new RegExp(`^edge:(${INTENT_ID})->(${INTENT_ID})(?:@(-?\\d+(?:\\.\\d+)?))?\\s+(${EDGE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*(.+)$`)
const STRUCTURE_SHAPE_RE = new RegExp(`^(${STRUCTURE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*(.+)$`)
const RESULT_SHAPE_RE = new RegExp(`^plan\\.(${RESULT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*(.+)$`)

/**
 * 宽松形态（**从自由文本里抽出第一个可机械核对的片段**）。
 *
 * 动机（P3 冒烟实测）：LLM 的 `falsifiableClaim` 绝大多数是自由文本句子
 * （「after loosening global:40 … the fallback rate falls below the observed 19.2%」），
 * 但句子里常**内嵌**可核对的核心（「… and intent:survive_round actions >= 2 in the
 * ablation run」）。若只认整串严格语法，这类 claim 全落 `unparsable`，等于把
 * 「claim 落没落在 trace 计数上」这一读数浪费掉。抽取语义 = **取第一个匹配片段**，
 * 并在结果里回填 `extracted` 原文（可复核）+ `extraMatches`（还有几处）。
 */
const INTENT_CLAIM_LOOSE_RE = new RegExp(`intent:(${INTENT_ID})\\s+(${INTENT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}`, "g")
const EDGE_CLAIM_LOOSE_RE = new RegExp(`edge:(${INTENT_ID})->(${INTENT_ID})(?:@(-?\\d+(?:\\.\\d+)?))?\\s+(${EDGE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}`, "g")
const STRUCTURE_CLAIM_LOOSE_RE = new RegExp(`\\b(${STRUCTURE_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}`, "g")
const RESULT_CLAIM_LOOSE_RE = new RegExp(`\\bplan\\.(${RESULT_METRICS})\\s*(>=|<=|==|!=|>|<)\\s*${VALUE_TOKEN}`, "g")



const STRUCTURE_GRANULARITY: Readonly<Record<string, MeshClaimGranularity>> = {
  unreachableEdges: "structure",
  orphanIntents: "structure",
  unreachableIntents: "structure",
  entryShadowedIntents: "structure",
  danglingEdges: "structure",
  fireRateNa: "structure",
  intents: "structure",
  intentEdges: "structure",
  edges: "structure",
  zeroIntent: "structure",
  authorAttemptedMesh: "adoption",
}

/** 期望值：数字 / 布尔（其余 = 不可解析） */
function parseExpected(raw: string): number | boolean | null {
  const v = raw.trim()
  if (v === "true") return true
  if (v === "false") return false
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v)
  return null
}

function compare(actual: number | boolean, op: string, expected: number | boolean): boolean | null {
  if (typeof actual !== typeof expected) return null
  if (typeof actual === "boolean" || typeof expected === "boolean") {
    if (op === "==") return actual === expected
    if (op === "!=") return actual !== expected
    return null
  }
  switch (op) {
    case ">=": return actual >= expected
    case "<=": return actual <= expected
    case ">": return actual > expected
    case "<": return actual < expected
    case "==": return actual === expected
    case "!=": return actual !== expected
    default: return null
  }
}

/** 单组求值：`holds` = claim 成立；`reason` = 为何 no-target */
function evalOne(
  kind: "intent" | "edge" | "structure",
  key: string,
  metric: string,
  op: string,
  expected: number | boolean,
  ctx: MeshClaimContext,
  edgePriority?: number,
): { holds: boolean } | { reason: string } {
  if (kind === "intent") {
    const row = ctx.trace.intents.find((i) => i.id === key)
    if (!row) return { reason: `intent "${key}" has no trace readout in this evidence dir (not declared and never observed)` }
    const value = intentMetric(row, metric)
    if (value === null) return { reason: `intent "${key}" ${metric} is n/a (no observation: per-entry actions need at least one activation; rule metrics need a declared local rule)` }
    const holds = compare(value, op, expected)
    return holds === null ? { reason: `type mismatch: intent "${key}" ${metric} is a ${typeof value}, the claim compares against a ${typeof expected}` } : { holds }
  }
  if (kind === "edge") {
    const [from, to] = key.split("->")
    const row = ctx.trace.edges.find((e) => e.from === from && e.to === to)
    if (!row) return { reason: `edge ${key} has no readout in this evidence dir (not declared and never observed)` }
    if (edgePriority !== undefined && row.priority !== null && row.priority !== edgePriority) {
      return { reason: `edge ${key} is declared with priority ${row.priority}, the claim pins @${edgePriority} (the priority qualifier must match the declared edge)` }
    }
    const value = edgeMetric(row, metric)
    if (value === null) return { reason: `edge ${key} ${metric} is n/a (the source intent was never active; fireRate is reported as n/a, never as 0)` }
    const holds = compare(value, op, expected)
    return holds === null ? { reason: `type mismatch: edge ${key} ${metric} is a ${typeof value}, the claim compares against a ${typeof expected}` } : { holds }
  }
  const value = structureMetric(ctx, metric)
  const holds = compare(value, op, expected)
  return holds === null ? { reason: `type mismatch: ${metric} is a ${typeof value}, the claim compares against a ${typeof expected}` } : { holds }
}

function intentMetric(row: MeshTraceReadout["intents"][number], metric: string): number | boolean | null {
  // 同义词归一化只落在求值口：报告的 `metric` 字段保留模型写下的词（可复核），
  // 求值取 canonical 名（METRIC_ALIASES）。
  switch (normalizeIntentMetric(metric)) {
    case "entries": return row.entries
    case "activations": return row.activations
    case "edgeIn": return row.edgeIn
    case "decisions": return row.decisions
    // 裸 `actions` = per-entry 动作数中位数（粘滞探针；口径见 §7.3 的 actions.median）
    case "actions":
    case "actions.median": return row.actions === null ? null : row.actions.median
    case "actions.min": return row.actions === null ? null : row.actions.min
    case "actions.max": return row.actions === null ? null : row.actions.max
    case "verdicts.success": return row.verdicts.success
    case "verdicts.fail": return row.verdicts.fail
    case "verdicts.interrupt": return row.verdicts.interrupt
    case "verdicts.maxActions": return row.verdicts.maxActions
    case "rules.hits": return row.rules.length === 0 ? null : row.ruleTotals.hits
    case "rules.thenMiss": return row.rules.length === 0 ? null : row.ruleTotals.thenMiss
    case "rules.constraint": return row.rules.length === 0 ? null : row.ruleTotals.constraint
    case "rules.availability": return row.rules.length === 0 ? null : row.ruleTotals.availability
    case "rules.previewFiltered": return row.rules.length === 0 ? null : row.ruleTotals.previewFiltered
    default: return null
  }
}

function edgeMetric(row: MeshTraceReadout["edges"][number], metric: string): number | boolean | null {
  switch (metric) {
    case "fires": return row.fires
    case "fireRate": return row.fireRate
    case "sourceDecisions": return row.sourceDecisions
    case "priority": return row.priority
    case "declared": return row.declared
    case "shadowed": return row.shadowed
    default: return null
  }
}

function structureMetric(ctx: MeshClaimContext, metric: string): number | boolean {
  switch (metric) {
    case "unreachableEdges": return ctx.static.unreachableEdges.length
    case "orphanIntents": return ctx.static.orphanIntents.length
    case "unreachableIntents": return ctx.static.unreachableIntents.length
    case "entryShadowedIntents": return ctx.static.entryShadowedIntents.length
    case "danglingEdges": return ctx.static.danglingEdges.length
    case "fireRateNa": return ctx.trace.fireRateNa
    case "intents": return ctx.static.intents
    case "intentEdges":
    case "edges": return ctx.static.edges
    case "zeroIntent": return ctx.static.zeroIntent
    case "authorAttemptedMesh": return ctx.authorAttemptedMesh
    default: return 0
  }
}

// ── 结果指标 claim（L1-4 解决方案 2）：语法解析 + 两层求值 ─────────────────────

/** 解析出的结果指标 claim（canonical 名 + 比较式 + 期望值原文） */
interface ParsedResultClaim {
  metric: string
  op: string
  rawExpected: string
}

/**
 * 结果指标 claim 的重解析（严格优先、再抽取腿）——回填时用（`MeshClaimEval` 不存 op/期望值，
 * 存了就会改动过程指标条目的字节形态）。
 */
function parseResultClaim(text: string): ParsedResultClaim | null {
  const strict = RESULT_CLAIM_RE.exec(text.trim())
  if (strict) return { metric: `plan.${strict[1]}`, op: strict[2], rawExpected: strict[3] }
  RESULT_CLAIM_LOOSE_RE.lastIndex = 0
  const loose = RESULT_CLAIM_LOOSE_RE.exec(text)
  if (loose) return { metric: `plan.${loose[1]}`, op: loose[2], rawExpected: loose[3] }
  return null
}

/** 读数取数：metric → 读数字段（`plan.winRate` → ΔWR pp；`plan.avgRounds` → Δ回合） */
function resultMetricValue(reading: MeshClaimResultReading | null, metric: string): number | null {
  if (reading === null) return null
  return metric === "plan.winRate" ? reading.winRatePp : reading.avgRounds
}

/**
 * 结果指标 claim 的求值（**唯一判定点**，两条腿共用：合并时 `reading = null`、回填时带读数）。
 *
 * - `reading === null` ⇒ `deferred`（合并热路径上的常态：配对跑局昂贵，不在这里跑）；
 * - 该 metric 无读数 / `pairs` 缺失 / `pairs < RESULT_CLAIM_MIN_PAIRS` ⇒ `deferred`
 *   （ablate-criteria 的 N≥20 纪律：样本不足既不下正面结论、也不下负面结论）；
 * - 否则按 claim 自己的比较式求值 ⇒ `hit` / `miss`（类型/期望值不合法 ⇒ `unparsable`）。
 */
function evalResultClaim(
  claim: string,
  parsed: ParsedResultClaim,
  reading: MeshClaimResultReading | null,
  matched: "strict" | "extracted",
  extracted?: { expression: string; extraMatches: number },
): MeshClaimEval {
  const extra = extracted !== undefined
    ? { extracted: extracted.expression, extraMatches: extracted.extraMatches }
    : {}
  // 键序与过程指标族一致（claim / granularity / target / metric / status / matched / … / detail）
  // ——结果族不新增任何字段（deferred / 回填都只换 status 与 detail）。
  const base = { claim, granularity: "result" as const, target: parsed.metric, metric: parsed.metric }
  const expected = parseExpected(parsed.rawExpected)
  if (expected === null || !COMPARATORS.has(parsed.op)) {
    return {
      ...base,
      status: "unparsable",
      matched,
      ...extra,
      detail: `unparsable expected value: ${JSON.stringify(parsed.rawExpected)} (numbers / true / false only)`,
    }
  }
  const ciText = reading !== null && reading.ciLowerPp != null && reading.ciUpperPp != null
    ? ` CI=[${reading.ciLowerPp.toFixed(1)},${reading.ciUpperPp.toFixed(1)}]pp`
    : ""
  const readingNote = reading === null
    ? "no paired reading attached"
    : `${reading.source}${reading.verdict != null ? ` verdict=${reading.verdict}` : ""} pairs=${reading.pairs ?? "n/a"}${ciText}${reading.note !== undefined ? ` (${reading.note})` : ""}`
  if (reading === null) {
    return {
      ...base,
      status: "deferred",
      matched,
      ...extra,
      detail: `${parsed.metric} is a result metric: static replay cannot produce it, so it is registered as deferred at merge time and settled later by the paired gate (plan:gate / plan:arena, N>=${RESULT_CLAIM_MIN_PAIRS}) or an offline backfill — deferred is not a verdict`,
    }
  }
  const value = resultMetricValue(reading, parsed.metric)
  if (value === null) {
    return {
      ...base,
      status: "deferred",
      matched,
      ...extra,
      detail: `paired reading attached (${readingNote}) but it carries no ${parsed.metric} value (the reading source reports no such delta, e.g. a pre-2026-10-09 gate report without the \`rounds\` key; a missing field is never read as 0)`,
    }
  }
  if (reading.pairs === null || reading.pairs < RESULT_CLAIM_MIN_PAIRS) {
    return {
      ...base,
      status: "deferred",
      matched,
      ...extra,
      detail: `paired reading attached (${readingNote}) but pairs=${reading.pairs ?? "n/a"} < ${RESULT_CLAIM_MIN_PAIRS} (ablate-criteria N>=20 discipline: a result claim is not settled on insufficient pairs)`,
    }
  }
  const holds = compare(value, parsed.op, expected)
  if (holds === null) {
    return {
      ...base,
      status: "no-target",
      matched,
      ...extra,
      detail: `type mismatch: ${parsed.metric} is a ${typeof value}, the claim compares against a ${typeof expected}`,
    }
  }
  const sign = value >= 0 ? "+" : ""
  return {
    ...base,
    status: holds ? "hit" : "miss",
    matched,
    ...extra,
    detail: `${parsed.metric} reading ${sign}${value} vs ${parsed.op} ${expected} ⇒ ${holds ? "true" : "false"} (${readingNote})`,
  }
}

// ── 读数构造（两条来源：内接强度闸裁决 / 离线配对报告）──────────────────────

/** 一条配对读数（`resultReadingOfPaired` 的输入；缺字段用 `null`，不填 0） */
export interface PairedResultReadingInput {
  label?: string
  /** 配对局数（N≥20 纪律的样本量） */
  pairs: number | null
  /** 配对 ΔWR（百分点） */
  winRatePp: number | null
  /** 配对 Δ平均回合数（回合；来源 = `plan:gate` 的 `rounds.diffAvg`，旧报告无该键 ⇒ 缺省 null） */
  avgRounds?: number | null
  ciLowerPp?: number | null
  ciUpperPp?: number | null
}

/**
 * **离线回填入口**：把若干配对读数聚合成一条 {@link MeshClaimResultReading}。
 *
 * 聚合口径（有意保守）：
 * - `pairs` = 各组最小值（**任一组样本不足 ⇒ 整条读数不足** ⇒ claim 保持 deferred）；
 * - `winRatePp` = 有读数各组的均值（无任何 ΔWR ⇒ null）；
 * - `avgRounds` = 有读数各组的均值（无任何 Δ回合 ⇒ null；**旧闸产物无 `rounds` 键即属此类**）；
 * - `ciLowerPp` / `ciUpperPp` = **保守包络**（下界取最小、上界取最大；只作诊断随行，
 *   不参与 hit/miss 判定）。
 *
 * 用法（离线工具，无需新 CLI）：
 * ```ts
 * recordResultClaims(report, resultReadingOfPaired("plan:gate", [{ pairs: r.paired.n, winRatePp: r.paired.meanDiffPp }]))
 * ```
 */
export function resultReadingOfPaired(
  source: string,
  entries: readonly PairedResultReadingInput[],
  options: { verdict?: string | null; note?: string } = {},
): MeshClaimResultReading {
  const pairsOf = entries.map((e) => e.pairs).filter((n): n is number => n !== null)
  const wr = entries.map((e) => e.winRatePp).filter((n): n is number => n !== null)
  const rounds = entries.map((e) => e.avgRounds ?? null).filter((n): n is number => n !== null)
  // 区间 = **保守包络**（下界取最小、上界取最大）：跨组不共享尺度，包络只会更宽，不会伪造精度
  const lower = entries.map((e) => e.ciLowerPp ?? null).filter((n): n is number => n !== null)
  const upper = entries.map((e) => e.ciUpperPp ?? null).filter((n): n is number => n !== null)
  const perGroup = entries
    .map((e) => `${e.label ?? "group"}=${e.pairs ?? "n/a"}${e.winRatePp === null ? "" : `/${e.winRatePp.toFixed(1)}pp`}`)
    .join(" ")
  return {
    source,
    verdict: options.verdict ?? null,
    pairs: pairsOf.length === 0 ? null : Math.min(...pairsOf),
    winRatePp: wr.length === 0 ? null : wr.reduce((s, x) => s + x, 0) / wr.length,
    avgRounds: rounds.length === 0 ? null : rounds.reduce((s, x) => s + x, 0) / rounds.length,
    ciLowerPp: lower.length === 0 ? null : Math.min(...lower),
    ciUpperPp: upper.length === 0 ? null : Math.max(...upper),
    ...(options.note !== undefined ? { note: options.note } : perGroup === "" ? {} : { note: perGroup }),
  }
}

/** 强度闸裁决的**结构**投影（不 import `cli/strength-gate.ts`，避免根模块依赖 cli） */
export interface StrengthGateReadingInput {
  verdict: string
  groups: ReadonlyArray<{
    label: string
    verdict: string
    pairs: number | null
    meanDiffPp: number | null
    /**
     * 配对 Δ 平均回合数（回合，修订臂 − 基线臂；**增量可选字段**，来源 = `plan:gate` 报告的
     * `rounds.diffAvg`，经逐组投影透传）。缺省 / `null`（旧闸产物无 `rounds` 键，或该字段尚未接线）
     * ⇒ 读数按**缺失**处理 ⇒ `plan.avgRounds` claim 保持 deferred（**绝不读成 0**）。
     */
    avgRounds?: number | null
    ciLowerPp?: number | null
    ciUpperPp?: number | null
  }>
}

/**
 * reflect 内接的强度闸裁决 → 配对读数（**唯一映射点**）。
 *
 * 与 `ablate-criteria` / `plan-gate` 的口径一致：`meanDiffPp` 就是配对 ΔWR（pp），
 * `pairs` = 逐组最小值（闸的 supported 要求**每组** n≥20）。
 * 回合数读数随 `groups[].avgRounds` 随行（= `plan:gate` 报告的 `rounds.diffAvg`）；
 * **旧闸产物 / 旧读数没有该字段 ⇒ `null`**（`resultReadingOfPaired` 求均值时忽略 null）
 * ⇒ `plan.avgRounds` claim 保持 deferred，不落假账。
 *
 * `gate === null`（闸没跑过 / `--strength-gate off`）⇒ 返回 `null`（调用方保持 deferred）。
 */
export function resultReadingOfGate(gate: StrengthGateReadingInput | null): MeshClaimResultReading | null {
  if (gate === null) return null
  return resultReadingOfPaired(
    "strength-gate",
    gate.groups.map((g) => ({
      label: g.label,
      pairs: g.pairs,
      winRatePp: g.meanDiffPp,
      avgRounds: g.avgRounds ?? null,
      ciLowerPp: g.ciLowerPp ?? null,
      ciUpperPp: g.ciUpperPp ?? null,
    })),
    { verdict: gate.verdict, note: `groups: ${gate.groups.map((g) => `${g.label}=${g.verdict}`).join(",") || "(none)"}` },
  )
}

/**
 * 结果指标 claim 的**回填**（第二层）：把第一层登记为 `deferred` 的条目用配对读数重新求值。
 *
 * - **只重写 `granularity === "result"` 的条目**；过程指标条目**原样返回**（逐字节不变）。
 * - 读数缺失（`null`）/ 该 metric 无读数 / 样本不足 ⇒ 仍为 `deferred`（不落 hit/miss 假账）。
 */
export function backfillResultClaims(
  evals: readonly MeshClaimEval[],
  reading: MeshClaimResultReading | null,
): MeshClaimEval[] {
  return evals.map((r) => {
    if (r.granularity !== "result") return r
    const parsed = parseResultClaim(r.claim)
    if (parsed === null) return r
    return evalResultClaim(
      r.claim,
      parsed,
      reading,
      r.matched === "extracted" ? "extracted" : "strict",
      r.matched === "extracted" && r.extracted !== undefined
        ? { expression: r.extracted, extraMatches: r.extraMatches ?? 0 }
        : undefined,
    )
  })
}

/**
 * 求值一条 claim。匹配形态：
 * ① **严格**（整串 = 语法形态）→ 直接求值；
 * ② **抽取**（自由文本里含可核对片段）→ 取第一个片段求值，`extracted` 回填原文，
 *    `extraMatches` 记同串内剩余片段数（只求值第一个，避免一句多主张时重复计数）；
 * ③ 两者都不中 → `unparsable`（preview 数值类等未落在 mesh 语法上的 claim）。
 * 多组证据：任一组成立 = hit；都不成立但有可求值组 = miss；全部不可求值 = no-target。
 *
 * 结果指标族（`plan.winRate` / `plan.avgRounds`）**不走 contexts**：它读的是配对判据，
 * 由 `options.result` 给读数；缺省 ⇒ `deferred`（见文件头「求值路由」）。
 */
export function evaluateMeshClaim(
  claim: string,
  contexts: readonly MeshClaimContext[],
  options: MeshClaimEvaluationOptions = {},
): MeshClaimEval {
  const text = typeof claim === "string" ? claim.trim() : ""
  const reading = options.result ?? null

  const intent = INTENT_CLAIM_RE.exec(text)
  if (intent) {
    const [, id, metric, op, rawExpected] = intent
    return aggregate(text, "intent", `intent:${id}`, metric, op, rawExpected, contexts, "intent", id, undefined, undefined, "strict")
  }
  const edge = EDGE_CLAIM_RE.exec(text)
  if (edge) {
    const [, from, to, priority, metric, op, rawExpected] = edge
    const key = `${from}->${to}`
    const target = priority !== undefined ? `edge:${key}@${priority}` : `edge:${key}`
    return aggregate(text, "edge", target, metric, op, rawExpected, contexts, "edge", key, undefined, priority !== undefined ? Number(priority) : undefined, "strict")
  }
  const structure = STRUCTURE_CLAIM_RE.exec(text)
  if (structure) {
    const [, metric, op, rawExpected] = structure
    const granularity = STRUCTURE_GRANULARITY[metric] ?? "structure"
    return aggregate(text, "structure", metric, metric, op, rawExpected, contexts, "structure", metric, granularity, undefined, "strict")
  }
  const result = RESULT_CLAIM_RE.exec(text)
  if (result) {
    return evalResultClaim(text, { metric: `plan.${result[1]}`, op: result[2], rawExpected: result[3] }, reading, "strict")
  }

  const loose = matchLoose(text)
  if (loose) {
    if (loose.kind === "result") {
      return evalResultClaim(
        text,
        { metric: loose.metric, op: loose.op, rawExpected: loose.value },
        reading,
        "extracted",
        { expression: loose.expression, extraMatches: loose.extraMatches },
      )
    }
    const meshKind: "intent" | "edge" | "structure" = loose.kind
    return aggregate(text, meshKind, loose.target, loose.metric, loose.op, loose.value, contexts, meshKind, loose.key, loose.granularity, loose.priority, "extracted", loose)
  }

  // 形状对、值不可解析（如 `intent:A entries >= many`）：粒度照该形态计，状态 unparsable
  const shape = matchShape(text)
  return {
    claim: text,
    granularity: shape?.granularity ?? "unknown",
    target: shape?.target ?? "",
    metric: shape?.metric ?? "",
    status: "unparsable",
    matched: "none",
    detail: shape !== null
      ? `unparsable expected value in ${shape.metric} (numbers / true / false only)`
      : "not a mesh claim (intent:/edge:/structure metric grammar — e.g. \"intent:X entries >= 1\", \"edge:A->B fires >= 1\", \"unreachableEdges == 0\"); preview-numeric claims land here",
  }
}

/** 形状腿：语法形状合规但值不是数字/布尔 */
function matchShape(text: string): { granularity: MeshClaimGranularity; target: string; metric: string } | null {
  const intent = INTENT_SHAPE_RE.exec(text)
  if (intent) return { granularity: "intent", target: `intent:${intent[1]}`, metric: intent[2] }
  const edge = EDGE_SHAPE_RE.exec(text)
  if (edge) {
    const key = `${edge[1]}->${edge[2]}`
    return { granularity: "edge", target: edge[3] !== undefined ? `edge:${key}@${edge[3]}` : `edge:${key}`, metric: edge[4] }
  }
  const structure = STRUCTURE_SHAPE_RE.exec(text)
  if (structure) return { granularity: STRUCTURE_GRANULARITY[structure[1]] ?? "structure", target: structure[1], metric: structure[1] }
  const result = RESULT_SHAPE_RE.exec(text)
  if (result) return { granularity: "result", target: `plan.${result[1]}`, metric: `plan.${result[1]}` }
  return null
}

interface LooseMatch {
  kind: "intent" | "edge" | "structure" | "result"
  key: string
  target: string
  metric: string
  op: string
  value: string
  expression: string
  granularity?: MeshClaimGranularity
  priority?: number
  extraMatches: number
}

/** 自由文本里第一个可核对片段（intent → edge → structure → result 的固定优先序；同串内只取第一个） */
function matchLoose(text: string): LooseMatch | null {
  const all: Array<{ at: number; m: LooseMatch }> = []
  for (const m of text.matchAll(INTENT_CLAIM_LOOSE_RE)) {
    all.push({
      at: m.index ?? 0,
      m: { kind: "intent", key: m[1], target: `intent:${m[1]}`, metric: m[2], op: m[3], value: m[4], expression: m[0], extraMatches: 0 },
    })
  }
  for (const m of text.matchAll(EDGE_CLAIM_LOOSE_RE)) {
    const key = `${m[1]}->${m[2]}`
    all.push({
      at: m.index ?? 0,
      m: {
        kind: "edge", key, target: m[3] !== undefined ? `edge:${key}@${m[3]}` : `edge:${key}`,
        metric: m[4], op: m[5], value: m[6], expression: m[0],
        ...(m[3] !== undefined ? { priority: Number(m[3]) } : {}),
        extraMatches: 0,
      },
    })
  }
  for (const m of text.matchAll(STRUCTURE_CLAIM_LOOSE_RE)) {
    all.push({
      at: m.index ?? 0,
      m: {
        kind: "structure", key: m[1], target: m[1], metric: m[1], op: m[2], value: m[3], expression: m[0],
        granularity: STRUCTURE_GRANULARITY[m[1]] ?? "structure",
        extraMatches: 0,
      },
    })
  }
  for (const m of text.matchAll(RESULT_CLAIM_LOOSE_RE)) {
    const metric = `plan.${m[1]}`
    all.push({
      at: m.index ?? 0,
      m: {
        kind: "result", key: metric, target: metric, metric, op: m[2], value: m[3], expression: m[0],
        granularity: "result",
        extraMatches: 0,
      },
    })
  }
  if (all.length === 0) return null
  // 同位置多形态命中时按 intent → edge → structure → result 取（前三族形态更具体；
  // result 形态带 `plan.` 前缀，实际不会与它们重叠——排序只用于确定性）
  const rank = (k: LooseMatch["kind"]): number => (k === "intent" ? 0 : k === "edge" ? 1 : k === "structure" ? 2 : 3)
  all.sort((a, b) => (a.at - b.at) || (rank(a.m.kind) - rank(b.m.kind)))
  const chosen = all[0].m
  chosen.extraMatches = all.length - 1
  return chosen
}

function aggregate(
  claim: string,
  kind: "intent" | "edge" | "structure",
  target: string,
  metric: string,
  op: string,
  rawExpected: string,
  contexts: readonly MeshClaimContext[],
  evalKind: "intent" | "edge" | "structure",
  evalKey: string,
  granularity?: MeshClaimGranularity,
  edgePriority?: number,
  matched: "strict" | "extracted" = "strict",
  loose?: LooseMatch,
): MeshClaimEval {
  const extra = loose !== undefined
    ? { extracted: loose.expression, extraMatches: loose.extraMatches }
    : {}
  const expected = parseExpected(rawExpected)
  if (expected === null || !COMPARATORS.has(op)) {
    return {
      claim,
      granularity: granularity ?? (kind === "structure" ? "structure" : kind),
      target,
      metric,
      status: "unparsable",
      matched,
      ...extra,
      detail: `unparsable expected value: ${JSON.stringify(rawExpected)} (numbers / true / false only)`,
    }
  }
  const parts: string[] = []
  let anyHolds = false
  let anyEvaluable = false
  for (const ctx of contexts) {
    const r = evalOne(evalKind, evalKey, metric, op, expected, ctx, edgePriority)
    if ("holds" in r) {
      anyEvaluable = true
      if (r.holds) anyHolds = true
      parts.push(`${ctx.label}:${r.holds ? "true" : "false"}`)
    } else {
      parts.push(`${ctx.label}:n/a(${shortReason(r.reason)})`)
    }
  }
  const status: MeshClaimStatus = anyHolds ? "hit" : anyEvaluable ? "miss" : "no-target"
  return {
    claim,
    granularity: granularity ?? (kind === "structure" ? "structure" : kind),
    target,
    metric,
    status,
    matched,
    ...extra,
    detail: parts.length === 0 ? "no evidence context available" : parts.join(" | "),
  }
}

/** 逐组理由过长会污染 statsNote；压到一行短句 */
function shortReason(reason: string): string {
  return reason.length > 96 ? `${reason.slice(0, 93)}…` : reason
}

/** 批量求值（保持 op 顺序；`null` / `undefined` 的 claim 直接跳过） */
export function evaluateMeshClaims(
  claims: readonly (string | null | undefined)[],
  contexts: readonly MeshClaimContext[],
  options: MeshClaimEvaluationOptions = {},
): MeshClaimEval[] {
  const out: MeshClaimEval[] = []
  for (const c of claims) {
    if (typeof c !== "string" || c.trim() === "") continue
    out.push(evaluateMeshClaim(c, contexts, options))
  }
  return out
}

/**
 * claim 结果 → 回注给模型的一行（patch 合并核验的 statsNote 尾部）。
 *
 * 兼容硬约束（L1-4）：`deferred` 桶只在**确实出现**结果指标 claim 时才进计数行与说明行
 * ⇒ 无结果指标 claim 的旧路径回注**逐字节不变**。
 */
export function formatMeshClaimNote(results: readonly MeshClaimEval[]): string {
  if (results.length === 0) return "mesh claims: none submitted for this patch command"
  const by = (s: MeshClaimStatus): number => results.filter((r) => r.status === s).length
  const extracted = results.filter((r) => r.matched === "extracted").length
  const deferred = by("deferred")
  const lines = [
    `mesh claims (trace/static readouts of the evidence run; target = the intent layer of the evidence tree; grammar: "intent:<id> entries >= 1" / "edge:<from>-><to> fires >= 1" / "unreachableEdges == 0"): ${by("hit")} hit / ${by("miss")} miss / ${by("no-target")} no-target / ${by("unparsable")} unparsable${deferred > 0 ? ` / ${deferred} deferred` : ""} (${extracted} of the evaluated claims were extracted from free text)`,
  ]
  for (const r of results) lines.push(`- [${r.status}${r.matched === "extracted" ? "|extracted" : ""}] ${r.claim} — ${r.detail}`)
  // 结果指标族（L1-4 解决方案 2）：合并路径上不求值 ⇒ 必须说清 `deferred` 不等于任何一侧结论，
  // 以及它会在哪里被结算（避免模型把 deferred 读成"没通过"而反复重写同一条 claim）。
  if (deferred > 0) {
    lines.push(
      `claim deferred (${deferred}): the claim uses a result metric (plan.winRate / plan.avgRounds). `
      + "Those are read by the paired protocol (plan:gate / plan:arena, N>=20), not by static replay, so they are registered now and settled after this run by the paired strength gate (--strength-gate on) or an offline backfill. "
      + "`deferred` is neither a pass nor a failure: do not rewrite the revision because of it.",
    )
  }
  // 回注闭环（2026-09-21 第十次 patch 协议批）：`unparsable` 不只报状态，还要给「期望格式 +
  // 实际收到 + 该怎么办」——实测 2026-09-21 laixiao 系列 17/17、probe 4/4 条 claim 全
  // `unparsable`（都是 rule 级预测写成了句子），旧回注只印四桶计数与「not a mesh claim」，
  // 模型在 reason 里明确读到过「no penalty except recorded」⇒ 从未自我纠正。
  const unparsable = results.filter((r) => r.status === "unparsable")
  if (unparsable.length > 0) {
    lines.push(
      `claim issue (${unparsable.length}): falsifiableClaim is not a mechanical mesh claim. `
      + `Expected ONE claim string in this grammar — "intent:<id> entries >= 1" / "edge:<from>-><to> fires >= 1" / "unreachableEdges == 0". `
      + `Received: ${unparsable.map((r) => JSON.stringify(r.claim)).join("; ")}. `
      + "A rule-level assertion (perRuleHits / thenMiss / coverage / fallback rate / constraint-miss) has no metric in this grammar: move that sentence to `reason` and drop `falsifiableClaim` from the op — a prose claim verifies nothing and is not a protocol error.",
    )
  }
  return lines.join("\n")
}
