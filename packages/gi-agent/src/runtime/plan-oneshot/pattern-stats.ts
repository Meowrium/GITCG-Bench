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
 * pattern-stats — GamePlanV1 冗余模式的纯机械统计（设计文档
 * docs/plans/2026-09-11-pattern-stats-and-compression-prompt.md §2.1）。
 *
 * 与 fields-lint.ts / card-face-table.ts 同层同风格：纯函数、零网络、无假阳性优先。
 * 覆盖六个单树可测的模式：
 *   P1 跨 scope 逐字规则复制（global / phase:<id> 两个及以上 scope 同 ruleKey）
 *   P1b 同 then、when 互为真子集的**跨 scope**对（subsetPairs；同 scope 对由
 *      fields-lint ① 的链级"条件包含"检查覆盖，见 collectPlanPatternStats 内注释）
 *   P2 "一角色/一卡一条"克隆家族（cloneKey 家族 ≥2 成员）
 *   P3 id 自冗余（skill_def_id 已钉死持有者时仍写 self.active.defId；
 *      then.card_def_id 已钉死卡时仍写 hand.hasCard.X == true）
 *   P4 低信息量 dice 闸（dice.total >= 1 为唯一 dice 闸 / 单规则 ≥2 个 dice 闸）
 *   P5 mulligan 空键样板（keep/toss 同时出现且其一为 {}）
 *   P6 reason 体量（字符数 / 每规则字符数 / 占树 JSON 字节比）
 * P7（跨代 distinct ruleKey 保留率）不是单树指标，由 plan:pattern-stats CLI 按
 * (dataset,model,arm,deck) 桶的相邻代聚合。
 * 另有**旗标链探针**（2026-09-15，`probeSequenceChains` / `PlanPatternStats.sequenceChains`）：
 * 序列设施（F1 旗标 `sets`/`setsTurn` + F2 动作史）的链失效形态计数（写而无读 /
 * 读而无写 / anyOf 稀释 / then 相同的正反读对 / 能量饱和闸 setup）；同一纯函数由
 * fields-lint 第 6 类 `"sequence"` 逐条转译为 finding，两处判据同源。
 *
 * 口径注记：
 * - ruleKeyOf = sha256(canonWhen ‖ "‖" ‖ JSON.stringify(then)) 前 12 位十六进制
 *   （与 computePlanId 同长度口径；12 hex = 48 bit，万级规则下碰撞可忽略）；
 *   canonWhen = 各 clause `field|op|JSON.stringify(value)` 排序后 join("&&")。
 *   priority / reason 不入 key（同设计文档 §2.1）。
 *   then 按 JSON.stringify 的原键序（不排序）——与语料分析脚本
 *   output/_analyze-dup.mjs 同口径，保证 §1.1 的实测频次可复现。
 * - cloneKeyOf 为**可读** skeleton 字符串（不哈希，便于报告与 lint 文案展示）：
 *   `when(挖空 id/数值槽位) ⇒ then(数值→"#")`，与 output/_analyze-examples.mjs 的
 *   cloneKey 同形。
 * - hoistCandidates 是**保守判据（无假阳性）**：该 ruleKey 出现在全部 phases
 *   （可选 global + 全部 phases）且组内各副本 when 逐字相同。统计层只负责列出，
 *   是否 hoist 由模型在 verdict 里决定（设计文档 §4.1 的顺序 caveat）。
 * - portfolio 模式逐层调用（layer 参数），ruleRefs 走 rule-key.ts 的层前缀口径
 *   （general:… / single:<label>:…）。
 * - **旗标写侧纳入 P2 克隆键**：`sets`/`setsTurn` 的写侧差异 = 实质差异（否则「爆发后
 *   置位一次」的规则会被读成「只差角色 id 的克隆」）。`cloneKeyOf` 缺省包含旗标写侧，
 *   `collectPlanPatternStats` 的 P2 默认路径同样如此；`cloneKeyFlagWrites` / `flagWrites`
 *   保留为兼容开关，显式 false 才退回旧键。`issuePatterns` 是缺省关闭的开关，给每条
 *   issue 补机器可读的模式编号（`PatternIssue.pattern`），让 lint 侧能按编号而不是按
 *   文案判定回注级别。
 */

import { createHash } from "node:crypto"
import type { ActionSpecV1, DecisionRuleV1, GamePlanV1, SimpleWhenConditionV1, WhenConditionV1 } from "./game-plan-v1.js"
import { isAnyOfWhenCondition, simpleWhenConditions } from "./game-plan-v1.js"
import { formatRuleKey, intentLocalRulesOf, type RuleKeyParts } from "./rule-key.js"

/** 层标注（portfolio 模式；缺省 = 旧单树无前缀键） */
export type PlanPatternLayer = { kind: "general" } | { kind: "single"; label: string }

/**
 * 模式编号（每条 `PatternIssue` 的机器可读来源，**仅** `PatternStatsOptions.issuePatterns`
 * 打开时写入）。回注分层据此判定级别：P1 / P1b / P4a / P5 恒为回注项；
 * P2 / P3 在 `fields-lint` 的 `evolutionV3` 下可降级为统计项；P4b 的合法联合预留
 * 形态由 lint 直接豁免，其余仍回注
 * （见 fields-lint 的 `PlanLintAdvisoryReason`）。
 */
export type PlanPatternCode = "P1" | "P1b" | "P2" | "P3" | "P4a" | "P4b" | "P5"

/**
 * `collectPlanPatternStats` 的可选口径开关。`cloneKeyFlagWrites` 缺省 true（P2 克隆键
 * 纳入 `sets`/`setsTurn`）；显式 false 退回旧键，仅用于兼容旧消费方/离线复算旧读数。
 */
export interface PatternStatsOptions {
  /**
   * P2 克隆键纳入 `sets` / `setsTurn`（**缺省 true**）：两条规则只差「置位哪个旗标」
   * 属于实质差异而非"只差角色/卡 id 的空壳克隆"，不该落进同一家族。显式 false 退回
   * 不含旗标写侧的旧键。
   */
  cloneKeyFlagWrites?: boolean
  /** 给每条 issue 补 `pattern`（模式编号，供 lint 侧判定回注级别）。 */
  issuePatterns?: boolean
}

export interface PatternIssue {
  kind: "cross-scope-dup" | "subset-pair" | "clone-family" | "id-redundancy" | "trivial-dice-gate" | "mulligan-boilerplate"
  /** 模式编号（**仅** `PatternStatsOptions.issuePatterns` 打开时存在；缺省不写 ⇒ JSON 不变） */
  pattern?: PlanPatternCode
  /**
   * formatRuleKey 口径：global:<p> / phase:<id>:<p>（portfolio 层化调用带层前缀）；
   * GamePlanV2 的意图局部规则 = canonical `intent:<id>:global:<p>`（不带层前缀，H8）。
   */
  ruleRefs: string[]
  /** 英文，进 lint 回注与 reflect 注入段（设计文档 §2.2/§2.3） */
  message: string
}

export interface PlanPatternStats {
  totalRules: number
  crossScopeDup: { groups: number; extraInstances: number; hoistCandidates: string[][] }
  /**
   * P1b 同 then、when 互为真子集的**跨 scope**对（Top 5；同 scope 对不计，理由见
   * collectPlanPatternStats 的 P1b 段注释）。
   */
  subsetPairs: { count: number; top: Array<{ subsetRef: string; supersetRef: string }> }
  cloneFamilies: {
    count: number
    coveredRules: number
    maxSize: number
    top: Array<{ size: number; ruleRefs: string[]; slots: string[] }>
  }
  idRedundancy: { skillDefId: number; hasCard: number }
  trivialDiceGate: { soleTotalGE1: number; doubleDice: number }
  mulliganBoilerplate: number
  reason: { totalChars: number; charsPerRule: number; shareOfPlanBytes: number }
  /**
   * 旗标链探针（2026-09-15）——序列设施（F1/F2）的链失效形态计数。
   * 判据与 fields-lint 第 6 类 `"sequence"` **共用** probeSequenceChains（见下文），
   * 本字段 = 该探针的 `stats`。缺字段的旧消费侧按 0 读（向后兼容）。
   */
  sequenceChains: SequenceChainStats
  issues: PatternIssue[]
}

/**
 * 旗标链探针计数（单树）。
 * - flagWriters / flagReaders：带 `sets|setsTurn` 的规则数 / when 引用
 *   `plan.flag|turnFlag`（原子或 anyOf 成员皆计）的规则数；
 * - flagChains：(setup, reader) 配对数——同名（作用域+名字规范化
 *   `turn:<name>` / `game:<name>`）setup × reader 笛卡尔积之和；
 * - deadEndFlags / orphanReads：写了但无任何读侧 / 读了但无任何写侧的**旗标名数**
 *   （规范化键）；
 * - dilutedSequenceReads：**规则数**——该规则的全部「序列字段引用」
 *   （plan.flag/plan.turnFlag + 三个动作史字段，含 anyOf 成员位置）**全部**只出现在
 *   anyOf 组内（顶层合取 0 处）且至少 1 处引用（读侧稀释探针，第三轮 qw-d0 的
 *   history.* 迁移证据）。**H8 分工**：只统计 global / phase 链级规则；GamePlanV2
 *   意图局部规则的同判据读数归 ⑦ mesh 类（fields-lint 的 meshFindings ⑥），避免同一
 *   规则两条同文案 finding；
 * - inverseReadPairs：规则对数——两条规则 then 逐字节相同且一正一反读同名旗标；
 * - saturationGateSetups：旗标链 setup 规则中 when 含「能量饱和闸」
 *   （`<….energy> >= "$<….maxEnergy"`）的条数——**统计上罕见的入口**
 *   （setup-never-fires failure mode），规格 ③（2026-09-15 第六轮）只升级文案
 *   （建议改用能量区间闸 energy >= 1 and energy < max 或旗标式进展标记），判据不变。
 */
export interface SequenceChainStats {
  flagWriters: number
  flagReaders: number
  flagChains: number
  deadEndFlags: number
  orphanReads: number
  dilutedSequenceReads: number
  inverseReadPairs: number
  saturationGateSetups: number
}

/** 探针明细（计数见 stats；lint 逐条转译用下面这些 ruleRef/名字） */
export interface SequenceChainProbe {
  stats: SequenceChainStats
  /** 写而无读的旗标（`flag` = 规范化键，`ruleRef` = 首个写侧规则） */
  deadEnds: Array<{ flag: string; ruleRef: string }>
  /** 读而无写的旗标（`ruleRef` = 首个读侧规则） */
  orphans: Array<{ flag: string; ruleRef: string }>
  /** 序列字段引用只在 anyOf 内的规则（ruleRef 列表） */
  diluted: string[]
  /**
   * 同 then 且一正一反读同名旗标的规则对：
   * `falseRef` 读 `== false`（fallback 侧）、`trueRef` 读 `== true`、`flag` = 规范化键。
   */
  inversePairs: Array<{ falseRef: string; trueRef: string; flag: string }>
  /** 链 setup（写旗标的规则）里 when 含能量饱和闸的条目（`value` = 闸的动态上界引用） */
  saturationSetups: Array<{ ruleRef: string; value: string }>
  /**
   * 该树（该层）出现过的**全部旗标规范化键**（`game:<name>` / `turn:<name>`，升序）——
   * writer 侧或 reader 侧任一存在即计入（写而无读的 dead-end 旗标、读而无写的 orphan
   * 旗标同样在内）。
   *
   * 用途（2026-09-15 第六轮 item ①）：reflect 的 `ruleVerdicts` 允许链级注释目标
   * `chain:turn:<name>` / `chain:game:<name>`，其**合法集合 = 当前工作树经本探针
   * 解得到的旗标键**（portfolio 逐层调用后取并集——两层共享同一 flag 集是设计特性，
   * 与 chain-stats 的「按旗标名跨层合并」同口径）；解不到即与"ruleRef 不在原计划"
   * 同通道进 ruleRefWarnings。
   *
   * 判据零新增：该数组就是本探针内部既有的 `allKeys`（writers ∪ readers），stats 计数
   * 与既有明细字段逐字节不变（纯增量字段，旧消费侧不受影响）。
   */
  flagKeys: string[]
}

// ── 键与家族 ────────────────────────────────────────────────────────────

/** 单个原子条件的子句键（canonWhen 口径） */
function simpleClauseKey(c: SimpleWhenConditionV1): string {
  return `${c.field}|${c.op}|${JSON.stringify(c.value)}`
}

/**
 * when 项的 clause 键。F4：anyOf 组整组序列化成一个不透明元素（成员键排序 join，
 * 与成员书写顺序无关）——统计口径不变：规则键/克隆键/子集判据照常工作，
 * 含 anyOf 的规则既不会与"同成员但揉成多条独立条件"的规则混为一谈，
 * 也不会因为成员差异被误判成同一个键。
 */
function clauseKey(c: WhenConditionV1): string {
  if (isAnyOfWhenCondition(c)) return `anyOf(${c.anyOf.map(simpleClauseKey).sort().join("|")})`
  return simpleClauseKey(c)
}

/** 规范化 when：各 clause 排序后 join("&&")；priority/reason 不入 key */
export function canonWhenKey(when: readonly WhenConditionV1[] | undefined): string {
  return (when ?? []).map(clauseKey).sort().join("&&")
}

/**
 * 逐字规则键（P1/P7）：sha256(canonWhen ‖ "‖" ‖ JSON.stringify(then)) 前 12 位十六进制。
 * priority / reason 不入 key —— 同 when+then 的副本在任何 scope / 任何 priority 都同键。
 */
export function ruleKeyOf(rule: DecisionRuleV1): string {
  const then = JSON.stringify(rule.then ?? {})
  return createHash("sha256").update(`${canonWhenKey(rule.when)}‖${then}`).digest("hex").slice(0, 12)
}

/** then 的 skeleton：数值 → "#"、数组 → "[#]"，键序排序（可读，不哈希） */
function thenSkeleton(then: ActionSpecV1 | undefined): string {
  const o: Record<string, unknown> = { ...(then ?? {}) }
  for (const k of Object.keys(o)) {
    if (typeof o[k] === "number") o[k] = "#"
    else if (Array.isArray(o[k])) o[k] = "[#]"
  }
  return JSON.stringify(o, Object.keys(o).sort())
}

/**
 * when 的 skeleton：`self.active.defId` 等 `*defId` 字段与 `hand.hasCard.<id>` 的
 * id 槽位挖空成 `<id>`/`#`，其余数值 → "#"，非数值字面量保留。
 * F4：anyOf 组先按 member 挖空再整组序列化（`anyOf(<成员骨架排序 join>|)`），
 * 使"只差成员槽位的析取组"仍能落进同一克隆家族。
 */
function simpleWhenSkeleton(c: SimpleWhenConditionV1): string {
  if (/defId$/.test(c.field)) return `${c.field.replace(/\.\d+$/, ".<id>")}|${c.op}|#`
  if (/^hand\.hasCard\./.test(c.field)) return `hand.hasCard.<id>|${c.op}|#`
  return `${c.field}|${c.op}|${typeof c.value === "number" ? "#" : JSON.stringify(c.value)}`
}

function whenSkeleton(when: readonly WhenConditionV1[] | undefined): string {
  return (when ?? [])
    .map((c) => isAnyOfWhenCondition(c)
      ? `anyOf(${c.anyOf.map(simpleWhenSkeleton).sort().join("|")})`
      : simpleWhenSkeleton(c))
    .sort()
    .join(" & ")
}

/**
 * `cloneKeyOf` 的可选扩键（缺省 = 含旗标写侧；显式 false 退回旧键）。
 */
export interface CloneKeyOptions {
  /**
   * 把 `sets` / `setsTurn` 纳入克隆键（V3，2026-12-04）：旗标写侧差异 = 实质差异。
   * 缺省 true；显式 false 才退回不含旗标写侧的旧键（兼容旧消费方）。
   */
  flagWrites?: boolean
}

/** sets/setsTurn 的键片段：同名去重排序 join；无写侧记 "-"（与「不写」区分于「写空」） */
function flagWritesKeyOf(rule: DecisionRuleV1): string {
  const sets = [...new Set(rule.sets ?? [])].sort().join("+")
  const setsTurn = [...new Set(rule.setsTurn ?? [])].sort().join("+")
  return `${sets === "" ? "-" : sets}/${setsTurn === "" ? "-" : setsTurn}`
}

/**
 * 克隆家族键（P2）：when 挖空 id/数值槽位 + then 只留形状（数值 → "#"）。
 * 同键的规则只差"哪一个角色 / 哪一张卡 / 哪个档位数值"。
 *
 * 缺省追加 `sets`/`setsTurn` 片段（`opts.flagWrites === false` 才退回旧键）：状态机的
 * "置位某旗标"是行为差异，不进挖空集（否则 d7 的 p7/p8 与 p9 会被并成同一家族）。
 */
export function cloneKeyOf(rule: DecisionRuleV1, opts?: CloneKeyOptions): string {
  const base = `${whenSkeleton(rule.when)}  ⇒  ${thenSkeleton(rule.then)}`
  return opts?.flagWrites === false ? base : `${base}  ⇒  flags ${flagWritesKeyOf(rule)}`
}

// ── 统计 ────────────────────────────────────────────────────────────────

interface PooledRule {
  rule: DecisionRuleV1
  /** formatRuleKey 口径的 ruleRef（P1/P2 展示与 lint path 用） */
  ref: string
  /** "global" | "phase:<phaseId>"（意图局部规则恒 "global"，见 poolRulesOf） */
  scope: string
  /**
   * H8：该规则是否来自 GamePlanV2 的 `intents[].rules`。
   * 唯一用途 = **读侧稀释**判据的分工（见 probeSequenceChainsOf 的 diluted 段）：
   * 意图局部规则的稀释读数由 ⑦ mesh 类（fields-lint 的 meshFindings ⑥，同一
   * `sequenceRefsOf` 判据）承担，本探针不重复产出同一条 finding。
   */
  intentLocal?: boolean
  /**
   * 该规则是否位于开局门控之下：自身 when 或所在 phase 的 when 含顶层
   * `round == 1` / `round <= 1` / `round < 2`。`probeFlagLatches` 用它放行
   * 开局一次性路线分叉锁；anyOf 内的 round 闸不算（判据保持窄）。
   */
  openingGate?: boolean
}

/** 家族成员涉及的 id / 数值槽位标签（去重排序；cloneKey 中被挖空的位置） */
function slotLabels(rules: readonly DecisionRuleV1[]): string[] {
  const out = new Set<string>()
  for (const r of rules) {
    // F4：anyOf 组整组跳过（槽位标签只列顶层原子条件的 id/数值）
    for (const c of simpleWhenConditions(r.when)) {
      if (/defId$/.test(c.field)) out.add(c.field)
      else if (/^hand\.hasCard\./.test(c.field)) out.add("hand.hasCard.<id>")
      else if (typeof c.value === "number") out.add(`when.${c.field}`)
    }
    for (const [k, v] of Object.entries(r.then ?? {})) {
      if (typeof v === "number" || Array.isArray(v)) out.add(`then.${k}`)
    }
  }
  return [...out].sort()
}

function numericOf(c: SimpleWhenConditionV1): number | null {
  if (typeof c.value === "number") return c.value
  if (typeof c.value === "string" && c.value !== "" && !c.value.startsWith("$") && !Number.isNaN(Number(c.value))) return Number(c.value)
  return null
}

function isEmptyObject(o: unknown): boolean {
  return o !== null && typeof o === "object" && !Array.isArray(o) && Object.keys(o as object).length === 0
}

/** 聚合类 issue 的 ruleRefs 上限（保持回注体量；计数仍为全量） */
const ISSUE_REF_CAP = 8

/** 列表文案：最多列 max 个 ref，其余折叠成 "+N more" */
function refList(refs: readonly string[], max = 6): string {
  const shown = refs.slice(0, max)
  return shown.length === refs.length ? shown.join(", ") : `${shown.join(", ")}, … (+${refs.length - shown.length} more)`
}

/**
 * 层参数 → formatRuleKey 的扁平层标注（portfolio 模式带层前缀；见 rule-key.ts）。
 */
function layerKeyPartsOf(layer?: PlanPatternLayer): Pick<RuleKeyParts, "layer" | "layerLabel"> {
  return layer === undefined
    ? {}
    : layer.kind === "general"
      ? { layer: "general" }
      : { layer: "single", layerLabel: layer.label }
}

/** 开局 round 门控：顶层合取的 `round == 1` / `round <= 1` / `round < 2`（anyOf 内不算） */
function hasOpeningRoundGate(when: readonly WhenConditionV1[] | undefined): boolean {
  return (when ?? []).some((c) => {
    if (isAnyOfWhenCondition(c)) return false
    if (c.field !== "round") return false
    const n = numericOf(c)
    if (n === null) return false
    if (c.op === "==") return n === 1
    if (c.op === "<=") return n <= 1
    if (c.op === "<") return n <= 2
    return false
  })
}

/**
 * 规则池（书写顺序）：global rules + 各 phase.rules + **各意图局部规则**；**opening 不计**。
 * collectPlanPatternStats 与 probeSequenceChains 共用，保证两处 ref/scope 同源。
 *
 * H8（2026-09-20 静态工具审计修复）：此前只收 global + phases，GamePlanV2 的
 * `intents[].rules` 完全不在池内 ⇒ 意图内的 `sets` 写侧对 ⑤⑥ 两类 lint 与
 * `plan:pattern-stats` 读数不可见，而全局/phase 的读侧被误报 `orphan read`
 * （同树 validate 因走 validateIntents 而看得见写侧，两通道结论相反）。
 * 键走 `rule-key.intentLocalRulesOf` 的 canonical `intent:<id>:global:<p>`
 * （**不带** general:/single: 层前缀，见该函数口径注记），与 trace perRuleHits 同域。
 *
 * scope 标注 = `"global"`（与 rule-chain.ts `combinedChain` 给意图局部规则的
 * `scope:"global"` 同口径）：意图局部规则恒为单作用域 global。副作用上刻意保守——
 * P1 的跨 scope 复制判据不会把「意图层」当成 phase 来渲染"只有首个命中 phase 进链"
 * 那套文案；P1b 因 scope 字符串不同仍会与 phase 规则配对（措辞是 review 级）。
 */
function poolRulesOf(plan: GamePlanV1, layer?: PlanPatternLayer): PooledRule[] {
  const parts = layerKeyPartsOf(layer)
  const pool: PooledRule[] = []
  for (const r of plan.rules ?? []) {
    pool.push({
      rule: r,
      ref: formatRuleKey({ scope: "global", priority: r.priority, ...parts }),
      scope: "global",
      openingGate: hasOpeningRoundGate(r.when),
    })
  }
  for (const p of plan.phases ?? []) {
    const phaseOpeningGate = hasOpeningRoundGate(p.when)
    for (const r of p.rules ?? []) {
      pool.push({
        rule: r,
        ref: formatRuleKey({ scope: "phase", phaseId: p.phaseId, priority: r.priority, ...parts }),
        scope: `phase:${p.phaseId}`,
        openingGate: phaseOpeningGate || hasOpeningRoundGate(r.when),
      })
    }
  }
  for (const { rule, ref } of intentLocalRulesOf(plan)) {
    pool.push({ rule, ref, scope: "global", intentLocal: true, openingGate: hasOpeningRoundGate(rule.when) })
  }
  return pool
}

export function collectPlanPatternStats(plan: GamePlanV1, layer?: PlanPatternLayer, opts?: PatternStatsOptions): PlanPatternStats {
  const pool = poolRulesOf(plan, layer)
  const totalRules = pool.length
  // P2 克隆键缺省纳入旗标写侧；cloneKeyFlagWrites 显式 false 才退回旧键（见 PatternStatsOptions）
  const cloneOpts: CloneKeyOptions | undefined = opts?.cloneKeyFlagWrites === false ? { flagWrites: false } : undefined
  const patternTag = (pattern: PlanPatternCode): { pattern?: PlanPatternCode } =>
    opts?.issuePatterns === true ? { pattern } : {}

  // ── P1 跨 scope 逐字复制 + hoist 候选（保守判据）──
  const byRuleKey = new Map<string, PooledRule[]>()
  for (const x of pool) {
    const k = ruleKeyOf(x.rule)
    const xs = byRuleKey.get(k)
    if (xs) xs.push(x)
    else byRuleKey.set(k, [x])
  }
  const phaseIds = (plan.phases ?? []).map((p) => p.phaseId)
  let dupGroups = 0
  let extraInstances = 0
  const hoistCandidates: string[][] = []
  const dupGroupRefs: Array<{ refs: string[]; hoist: boolean }> = []
  for (const xs of byRuleKey.values()) {
    if (xs.length < 2) continue
    const scopes = new Set(xs.map((x) => x.scope))
    if (scopes.size < 2) continue // 同 scope 内重复不算跨 scope（P1）
    dupGroups++
    extraInstances += xs.length - 1
    const coversAllPhases = phaseIds.length > 0 && phaseIds.every((id) => scopes.has(`phase:${id}`))
    const whenShapes = new Set(xs.map((x) => JSON.stringify(x.rule.when ?? [])))
    const hoist = coversAllPhases && whenShapes.size === 1
    const refs = xs.map((x) => x.ref)
    if (hoist) hoistCandidates.push(refs)
    dupGroupRefs.push({ refs, hoist })
  }

  // ── P1b 同 then、when 互为真子集（**跨 scope** 对）──
  // 判据（设计文档 §1.1 P1b）：
  //  · then 逐字相同：JSON.stringify(then ?? {})（与 ruleKeyOf 的 then 口径一致，
  //    含原键序、不含 priority/reason）；
  //  · 一方 when 的条件集合（键 = clauseKey = `field|op|JSON.stringify(value)`，
  //    与 canonWhen 同口径）是另一方的**真子集**（集合相等即同 ruleKey = P1）；
  //  · 双方 when 均非空——判据口径（设计文档 §1.1 的 P1b 针对"phase 闸被吸进规则内
  //    条件"的**真子集**对）：空 when = 恒真规则，"⊆ 任何条件"是平凡事实而非要抓的
  //    模式，计入只会用平凡对淹没真信号。注意 fields-lint ① 只报"双方皆空 when 的
  //    恒真对"（`size === 0 && size === 0`）与**非空 ⊆ 非空**的同链包含，空 ⊂ 非空
  //    并不在 ① 内——故此排除是本项自己的口径选择，不是"避免与 ① 重复"；
  //  · **跨 scope**：同 scope 对（同一 rules 数组内"早位 when ⊆ 晚位 when → 后者
  //    仅在前者 thenMiss 后可达"）已由 fields-lint ① 的链级条件包含检查覆盖，
  //    故本项跳过同 scope 对，只报 global↔phase / phase↔phase 之间**不被 lint ①
  //    覆盖**的对——这也是本实现数量必然小于设计文档 §1.1 实测值（anchor 393 /
  //    whale 127，含同 scope 对）的原因；
  //  · 两规则 ruleRef 必须不同（跨 scope 时必然成立，仍显式守卫）。
  // 措辞与 P2 同级（"review"）：合并会改变 first-match 顺序语义，不自动判死。
  // **不声称"遮蔽"**：本判据不读 priority 顺序，且跨 scope 对在运行时大多不同链
  // （phase 选择是 `phases.find()` 首个 when 全真者；仅 global 规则与当前生效 phase
  // 的规则同链，phase↔phase 对永不同链），故只说"两条规则重复了同一行为、只差额外
  // 条件"，把顺序确认留给合并方（与 P2 的 caveat 同口径）。同链内的"早位遮蔽晚位"
  // 才是 lint ① 的措辞。
  const byThen = new Map<string, PooledRule[]>()
  for (const x of pool) {
    const k = JSON.stringify(x.rule.then ?? {})
    const xs = byThen.get(k)
    if (xs) xs.push(x)
    else byThen.set(k, [x])
  }
  const condSets = new Map<PooledRule, Set<string>>()
  const condSetOf = (x: PooledRule): Set<string> => {
    let s = condSets.get(x)
    if (s === undefined) {
      s = new Set((x.rule.when ?? []).map(clauseKey))
      condSets.set(x, s)
    }
    return s
  }
  const subsetPairList: Array<{ subsetRef: string; supersetRef: string }> = []
  for (const xs of byThen.values()) {
    if (xs.length < 2) continue
    for (let i = 0; i < xs.length; i++) {
      for (let j = i + 1; j < xs.length; j++) {
        const a = xs[i]
        const b = xs[j]
        if (a.scope === b.scope || a.ref === b.ref) continue
        const sa = condSetOf(a)
        const sb = condSetOf(b)
        if (sa.size === 0 || sb.size === 0) continue
        const aSubB = sa.size < sb.size && [...sa].every((k) => sb.has(k))
        const bSubA = sb.size < sa.size && [...sb].every((k) => sa.has(k))
        if (aSubB) subsetPairList.push({ subsetRef: a.ref, supersetRef: b.ref })
        else if (bSubA) subsetPairList.push({ subsetRef: b.ref, supersetRef: a.ref })
      }
    }
  }
  // top 截断 Top 5（与 cloneFamilies.top 同行数预算）；排序保证跨平台/多次运行稳定
  subsetPairList.sort((p, q) => `${p.subsetRef}|${p.supersetRef}`.localeCompare(`${q.subsetRef}|${q.supersetRef}`))
  const subsetPairs: PlanPatternStats["subsetPairs"] = {
    count: subsetPairList.length,
    top: subsetPairList.slice(0, 5),
  }

  // ── P2 克隆家族 ──
  const byCloneKey = new Map<string, PooledRule[]>()
  for (const x of pool) {
    const k = cloneKeyOf(x.rule, cloneOpts)
    const xs = byCloneKey.get(k)
    if (xs) xs.push(x)
    else byCloneKey.set(k, [x])
  }
  const families = [...byCloneKey.values()].filter((xs) => xs.length >= 2)
  families.sort((a, b) => b.length - a.length || a[0].ref.localeCompare(b[0].ref))
  const cloneFamilies: PlanPatternStats["cloneFamilies"] = {
    count: families.length,
    coveredRules: families.reduce((s, xs) => s + xs.length, 0),
    maxSize: families[0]?.length ?? 0,
    top: families.slice(0, 5).map((xs) => ({
      size: xs.length,
      ruleRefs: xs.map((x) => x.ref),
      slots: slotLabels(xs.map((x) => x.rule)),
    })),
  }

  // ── P3 id 自冗余 ──
  let skillDefId = 0
  let hasCard = 0
  const skillDefIdRefs: string[] = []
  const hasCardRefs: string[] = []
  for (const x of pool) {
    const then = x.rule.then ?? {}
    if (typeof then.skill_def_id === "number") {
      const sd = then.skill_def_id
      // F4：anyOf 组整组跳过（持有者推导只认顶层原子 defId 条件）
      const owners = simpleWhenConditions(x.rule.when)
        .filter((c) => c.field === "self.active.defId" && c.op === "==")
        .map(numericOf)
        .filter((v): v is number => v !== null)
      if (owners.some((d) => Math.floor(sd / 10) === d)) {
        skillDefId++
        skillDefIdRefs.push(x.ref)
      }
    }
    if (then.action_case === "playCard" && typeof then.card_def_id === "number") {
      const cardDefId = then.card_def_id
      const hit = simpleWhenConditions(x.rule.when).some((c) => {
        const m = /^hand\.hasCard\.(\d+)$/.exec(c.field)
        return m !== null && c.op === "==" && c.value === true && Number(m[1]) === cardDefId
      })
      if (hit) {
        hasCard++
        hasCardRefs.push(x.ref)
      }
    }
  }

  // ── P4 低信息量 dice 闸 ──
  let soleTotalGE1 = 0
  let doubleDice = 0
  const soleTotalGE1Refs: string[] = []
  const doubleDiceRefs: string[] = []
  for (const x of pool) {
    // F4：anyOf 组整组跳过（P4 只统计顶层原子 dice 闸）
    const gates = simpleWhenConditions(x.rule.when).filter((c) => c.field.startsWith("dice."))
    if (gates.length >= 2) {
      doubleDice++
      doubleDiceRefs.push(x.ref)
    }
    if (gates.length === 1 && gates[0].field === "dice.total" && gates[0].op === ">=" && gates[0].value === 1) {
      soleTotalGE1++
      soleTotalGE1Refs.push(x.ref)
    }
  }

  // ── P5 mulligan 空键样板 ──
  const mulligan = plan.opening?.mulligan ?? []
  const mulliganBoilerplate = mulligan.filter(
    (m) => m.keep !== undefined && m.toss !== undefined && (isEmptyObject(m.keep) || isEmptyObject(m.toss)),
  ).length

  // ── P6 reason 体量 ──
  const totalChars = pool.reduce((s, x) => s + String(x.rule.reason ?? "").length, 0)
  const planBytes = JSON.stringify(plan).length
  const reason = {
    totalChars,
    charsPerRule: totalRules > 0 ? totalChars / totalRules : 0,
    shareOfPlanBytes: planBytes > 0 ? totalChars / planBytes : 0,
  }

  // ── issues（供 fields-lint 转译 + reflect 注入段文案复用）──
  const issues: PatternIssue[] = []
  for (const g of dupGroupRefs) {
    issues.push({
      kind: "cross-scope-dup",
      ruleRefs: g.refs.slice(0, ISSUE_REF_CAP),
      message: g.hoist
        ? `byte-identical rule in ${g.refs.length} scopes (${refList(g.refs, 4)}): every phase defines the same when+then with identical when, but at runtime only the first matching phase enters the chain — hoist to ONE global rule (or keep only the phase where its conditions genuinely differ); hoisting moves the rule after phase-specific rules unless you re-check order`
        : `byte-identical rule in ${g.refs.length} scopes (${refList(g.refs, 4)}): at runtime only the first matching phase enters the chain, so the other copies are dead weight — safe to delete the copies and keep ONE scope`,
      ...patternTag("P1"),
    })
  }
  if (subsetPairs.count > 0) {
    const pairLabels = subsetPairs.top.map((p) => `${p.subsetRef} ⊆ ${p.supersetRef}`)
    issues.push({
      kind: "subset-pair",
      ruleRefs: [...new Set(subsetPairs.top.flatMap((p) => [p.subsetRef, p.supersetRef]))].slice(0, ISSUE_REF_CAP),
      message: `${subsetPairs.count} cross-scope rule pairs share a byte-identical then while one when is a proper subset of the other (${refList(pairLabels, 3)}; "⊆" = every condition of the left rule is also required by the right one): the two rules duplicate one behaviour and differ only by those extra conditions — review whether to merge them into ONE rule (move the discriminating condition inside it) or to give the narrower rule a genuinely different when/then; merging changes first-match order, so confirm the relative order against neighbouring rules is preserved`,
      ...patternTag("P1b"),
    })
  }
  for (const f of cloneFamilies.top) {
    issues.push({
      kind: "clone-family",
      ruleRefs: f.ruleRefs.slice(0, ISSUE_REF_CAP),
      message: `clone family of ${f.size} rules differing only in character/card id or numeric thresholds (${refList(f.ruleRefs, 5)}; blanked slots: ${f.slots.join(", ") || "none"}) — review whether the discriminating condition carries information: consider ONE generalized rule (drop the self.active.defId condition / use skill_type / card_tag / require_tag / the kills preview) instead of N unrolled copies; merging changes first-match order, so confirm the relative order against neighbouring rules is preserved`,
      ...patternTag("P2"),
    })
  }
  if (skillDefId > 0) {
    issues.push({
      kind: "id-redundancy",
      ruleRefs: skillDefIdRefs.slice(0, ISSUE_REF_CAP),
      message: `${skillDefId} rules carry self.active.defId == X while then.skill_def_id already pins a skill of character X (floor(skill_def_id/10) == X): the engine only offers skills the active character can use, so the defId condition is redundant — safe to delete (${refList(skillDefIdRefs)})`,
      ...patternTag("P3"),
    })
  }
  if (hasCard > 0) {
    issues.push({
      kind: "id-redundancy",
      ruleRefs: hasCardRefs.slice(0, ISSUE_REF_CAP),
      message: `${hasCard} playCard rules repeat hand.hasCard.X == true for the same X as then.card_def_id: a card that is not in hand / not payable produces no candidate, so the hasCard condition is redundant — safe to delete (${refList(hasCardRefs)})`,
      ...patternTag("P3"),
    })
  }
  if (soleTotalGE1 > 0) {
    issues.push({
      kind: "trivial-dice-gate",
      ruleRefs: soleTotalGE1Refs.slice(0, ISSUE_REF_CAP),
      message: `${soleTotalGE1} rules gate on dice.total >= 1 as their only dice condition: candidates are already filtered to valid, payable actions, so this gate has zero selectivity — safe to delete the condition (${refList(soleTotalGE1Refs)})`,
      ...patternTag("P4a"),
    })
  }
  if (doubleDice > 0) {
    issues.push({
      kind: "trivial-dice-gate",
      ruleRefs: doubleDiceRefs.slice(0, ISSUE_REF_CAP),
      // M11（2026-09-20 静态工具审计修复，文案级；判据不变 =「顶层 ≥2 个 dice.* 原子
      // 条件」）：旧文案断言"the looser one is implied by the exact cost gate"，但判据
      // 从不做蕴含判定（dice.cryo+omni>=3 ∧ dice.total>=4、乃至两个元素闸都会被计入），
      // 且处方"keep only the exact cost form"会把**预留骰**闸（换人本身消耗 1 枚任意骰）
      // 一并删掉，等于放宽规则。故改为中性提示：要求逐条确认作用（技能费用闸 vs 换人
      // 预算闸）后只删确认冗余者。
      message: `${doubleDice} rules carry two or more dice gates — review what each gate is for before deleting any of them: the exact-cost form dice.<element>+omni >= <cost> budgets the action itself, while a dice.total / dice.omni gate may be reserving dice for something else (a switch costs 1 any die, so a rule that switches and then acts needs cost + 1); delete only the gate you can confirm is redundant (${refList(doubleDiceRefs)})`,
      ...patternTag("P4b"),
    })
  }
  if (mulliganBoilerplate > 0) {
    issues.push({
      kind: "mulligan-boilerplate",
      ruleRefs: ["opening:0"],
      // 2026-09-13 口径：空 `{}` 键 = 该键不存在；删空键后条目可能两键皆无 → 整条删
      message: `${mulliganBoilerplate} mulligan entries carry an empty {} keep/toss counterpart: an empty key states nothing — safe to delete the empty key, and if that leaves the entry with no keep/toss selector at all, delete the whole entry (validate requires at least one selector)`,
      ...patternTag("P5"),
    })
  }

  return {
    totalRules,
    crossScopeDup: { groups: dupGroups, extraInstances, hoistCandidates },
    subsetPairs,
    cloneFamilies,
    idRedundancy: { skillDefId, hasCard },
    trivialDiceGate: { soleTotalGE1, doubleDice },
    mulliganBoilerplate,
    reason,
    sequenceChains: probeSequenceChainsOf(pool).stats,
    issues,
  }
}

// ── 旗标链探针（sequence chains，2026-09-15）─────────────────────────────
//
// 「旗标链」= setup 规则写旗标（`sets` 对局作用域 / `setsTurn` 回合作用域）→ 后续规则
// 用 when 读同名旗标（`plan.flag.<name>` / `plan.turnFlag.<name>`）。规格来源：三轮
// 实验编目的链失效形态——写而无读（dead-end）、读而无写（orphan）、读侧被 anyOf 稀释、
// then 相同的正反读对（fallback 遮蔽净贡献）、setup 挂在能量饱和闸上（经验上恒不触发）。
//
// 口径注记：
// - **作用域 + 名字**共同规范化成键 `game:<name>` / `turn:<name>`（与 trace 的
//   `flagsSet` 及 §3.2 文档同形）：`sets` 只与 `plan.flag` 配对、`setsTurn` 只与
//   `plan.turnFlag` 配对，跨作用域同名不算一条链。
// - flagReaders / 正反读对 / 饱和闸判据都**含 anyOf 成员位置**（anyOf 里的旗标引用
//   确实是读侧引用，只是可能被稀释——稀释本身由 dilutedSequenceReads 单列）。
// - flagChains 是**字面笛卡尔积**：同名 setup × reader 全配对，不排除 setup 与 reader
//   是同一规则（自读自写的规则仍构成一条链）。
// - 序列字段引用集合按规格限定为 plan.(turn)flag + 三个动作史字段
//   （`self.lastActionCase` / `self.skillUsedThisTurn.<type>` / `self.cardPlayedThisTurn.<id>`）；
//   F3 实体字段（hasStatus / summons.has / equipped.<tag> / shield）**不在探针范围**。
// - 与 validate 的「引用-未设置」warning 的关系：validate 只报读侧无写侧（按 plan 单树、
//   含跨层合法性的措辞）；本探针另报写侧无读侧（dead-end）与稀释/正反读/饱和闸形态，
//   两处通道不同（lint finding vs validate warning），互不替代。

const PLAN_FLAG_FIELD_RE = /^plan\.(flag|turnFlag)\.([A-Za-z][A-Za-z0-9_]{0,31})$/

/** 旗标规范化键：`game:<name>`（sets / plan.flag）| `turn:<name>`（setsTurn / plan.turnFlag） */
function flagKeyOf(kind: "flag" | "turnFlag", name: string): string {
  return kind === "flag" ? `game:${name}` : `turn:${name}`
}

/** when 字段是否读 plan 旗标；是则返回规范化键，否则 null */
export function planFlagKeyOf(field: string): string | null {
  const m = PLAN_FLAG_FIELD_RE.exec(field)
  return m === null ? null : flagKeyOf(m[1] as "flag" | "turnFlag", m[2])
}

/**
 * 序列字段引用判据（规格口径）：plan.flag / plan.turnFlag + 动作史三族。
 * F3 实体字段不在内（见上文口径注记）。
 */
function isSequenceRefField(field: string): boolean {
  return planFlagKeyOf(field) !== null
    || field === "self.lastActionCase"
    || /^self\.skillUsedThisTurn\.(normal_attack|elemental_skill|burst)$/.test(field)
    || /^self\.cardPlayedThisTurn\.\d+$/.test(field)
}

/**
 * 一条规则的序列字段引用，按位置分两组（稀释判据用）：
 * - `topLevel`：顶层合取位置的引用（真正"要求 setup 成立"的读侧）；
 * - `inAnyOf`：anyOf 组成员位置的引用（析取内，规则不依赖它单独成立）。
 * 同一字段在两组各出现一次即两组都记（按出现位置计数）。
 */
function sequenceRefsOf(rule: DecisionRuleV1): { topLevel: string[]; inAnyOf: string[] } {
  const topLevel: string[] = []
  const inAnyOf: string[] = []
  for (const c of rule.when ?? []) {
    if (isAnyOfWhenCondition(c)) {
      for (const m of c.anyOf) if (isSequenceRefField(m.field)) inAnyOf.push(m.field)
    } else if (isSequenceRefField(c.field)) {
      topLevel.push(c.field)
    }
  }
  return { topLevel, inAnyOf }
}

/** 该规则 when 引用的全部旗标键（原子 + anyOf 成员，去重保序） */
function readFlagKeysOf(rule: DecisionRuleV1): string[] {
  const out: string[] = []
  for (const c of rule.when ?? []) {
    if (isAnyOfWhenCondition(c)) {
      for (const m of c.anyOf) {
        const k = planFlagKeyOf(m.field)
        if (k !== null) out.push(k)
      }
    } else {
      const k = planFlagKeyOf(c.field)
      if (k !== null) out.push(k)
    }
  }
  return [...new Set(out)]
}

/** 该规则以 `== true` / `== false` 读到的旗标键（值域兼容布尔与 "true"/"false" 字面量） */
function booleanReadKeysOf(rule: DecisionRuleV1): { trueKeys: Set<string>; falseKeys: Set<string> } {
  const trueKeys = new Set<string>()
  const falseKeys = new Set<string>()
  const visit = (c: SimpleWhenConditionV1): void => {
    if (c.op !== "==") return
    const k = planFlagKeyOf(c.field)
    if (k === null) return
    if (c.value === true || c.value === "true") trueKeys.add(k)
    else if (c.value === false || c.value === "false") falseKeys.add(k)
  }
  for (const c of rule.when ?? []) {
    if (isAnyOfWhenCondition(c)) c.anyOf.forEach(visit)
    else visit(c)
  }
  return { trueKeys, falseKeys }
}

/** 能量饱和闸：`<….energy>` `>=` `"$<….maxEnergy>"`（动态上界引用 = 统计上罕见的入口形态，
 * `SequenceChainStats.saturationGateSetups` 口径；规格 ③ 只改 lint 文案，判据不变） */
function isEnergySaturationGate(c: SimpleWhenConditionV1): boolean {
  return c.field.endsWith(".energy")
    && c.op === ">="
    && typeof c.value === "string"
    && c.value.startsWith("$")
    && c.value.endsWith(".maxEnergy")
}

/** 规则 when 里首个能量饱和闸（原子 + anyOf 成员位置；无则 null） */
function energySaturationGateOf(rule: DecisionRuleV1): string | null {
  for (const c of rule.when ?? []) {
    if (isAnyOfWhenCondition(c)) {
      for (const m of c.anyOf) if (isEnergySaturationGate(m)) return String(m.value)
    } else if (isEnergySaturationGate(c)) {
      return String(c.value)
    }
  }
  return null
}

/** 该规则是否写旗标（sets / setsTurn 至少一个非空名单） */
function writesFlag(rule: DecisionRuleV1): boolean {
  return (rule.sets?.length ?? 0) > 0 || (rule.setsTurn?.length ?? 0) > 0
}

/** 规则池上的旗标链探针（poolRulesOf 与 collectPlanPatternStats 共用同一池） */
function probeSequenceChainsOf(pool: readonly PooledRule[]): SequenceChainProbe {
  const writers = new Map<string, string[]>()
  const readers = new Map<string, string[]>()
  const push = (m: Map<string, string[]>, k: string, ref: string): void => {
    const xs = m.get(k)
    if (xs === undefined) m.set(k, [ref])
    else if (!xs.includes(ref)) xs.push(ref)
  }

  let flagWriters = 0
  let flagReaders = 0
  let saturationGateSetups = 0
  const diluted: string[] = []
  const saturationSetups: SequenceChainProbe["saturationSetups"] = []

  for (const x of pool) {
    for (const name of x.rule.sets ?? []) push(writers, flagKeyOf("flag", name), x.ref)
    for (const name of x.rule.setsTurn ?? []) push(writers, flagKeyOf("turnFlag", name), x.ref)
    if (writesFlag(x.rule)) {
      flagWriters++
      const gate = energySaturationGateOf(x.rule)
      if (gate !== null) {
        saturationGateSetups++
        saturationSetups.push({ ruleRef: x.ref, value: gate })
      }
    }
    const readKeys = readFlagKeysOf(x.rule)
    if (readKeys.length > 0) {
      flagReaders++
      for (const k of readKeys) push(readers, k, x.ref)
    }
    // 读侧稀释：有序列字段引用、但顶层合取 0 处（全在 anyOf 内）。
    // H8 分工：**意图局部规则不在此列**——它们的稀释读数由 ⑦ mesh 类承担
    // （fields-lint 的 meshFindings ⑥，同判据、同 `sequenceRefsOf`），两处都报会让
    // 同一条意图规则产出两条文案相同的 finding（sequence + mesh），白占回注预算。
    const refs = sequenceRefsOf(x.rule)
    if (refs.topLevel.length === 0 && refs.inAnyOf.length > 0 && x.intentLocal !== true) diluted.push(x.ref)
  }

  const allKeys = [...new Set([...writers.keys(), ...readers.keys()])].sort()
  let flagChains = 0
  const deadEnds: SequenceChainProbe["deadEnds"] = []
  const orphans: SequenceChainProbe["orphans"] = []
  for (const k of allKeys) {
    const w = writers.get(k) ?? []
    const r = readers.get(k) ?? []
    flagChains += w.length * r.length
    if (w.length > 0 && r.length === 0) deadEnds.push({ flag: k, ruleRef: w[0] })
    if (r.length > 0 && w.length === 0) orphans.push({ flag: k, ruleRef: r[0] })
  }

  // 正反读对：then 逐字节相同（JSON.stringify 键序稳定，与 ruleKeyOf/P1b 同口径）的规则组内，
  // 一条读 flag X == true、另一条读同名 X == false（含 anyOf 成员位置）。
  const byThen = new Map<string, PooledRule[]>()
  for (const x of pool) {
    const k = JSON.stringify(x.rule.then ?? {})
    const xs = byThen.get(k)
    if (xs) xs.push(x)
    else byThen.set(k, [x])
  }
  const boolCache = new Map<PooledRule, { trueKeys: Set<string>; falseKeys: Set<string> }>()
  const boolsOf = (x: PooledRule): { trueKeys: Set<string>; falseKeys: Set<string> } => {
    let b = boolCache.get(x)
    if (b === undefined) {
      b = booleanReadKeysOf(x.rule)
      boolCache.set(x, b)
    }
    return b
  }
  const inversePairs: SequenceChainProbe["inversePairs"] = []
  for (const xs of byThen.values()) {
    if (xs.length < 2) continue
    for (let i = 0; i < xs.length; i++) {
      for (let j = i + 1; j < xs.length; j++) {
        const a = xs[i]
        const b = xs[j]
        const ba = boolsOf(a)
        const bb = boolsOf(b)
        // 每个规则对只计一次；同名多旗标冲突时取字典序最小键（结果确定）
        const hit = [...new Set([...ba.trueKeys, ...ba.falseKeys])].filter((k) =>
          (ba.trueKeys.has(k) && bb.falseKeys.has(k)) || (ba.falseKeys.has(k) && bb.trueKeys.has(k)))
          .sort()[0]
        if (hit === undefined) continue
        const aTrue = ba.trueKeys.has(hit)
        inversePairs.push(aTrue
          ? { falseRef: b.ref, trueRef: a.ref, flag: hit }
          : { falseRef: a.ref, trueRef: b.ref, flag: hit })
      }
    }
  }
  inversePairs.sort((p, q) => `${p.falseRef}|${p.trueRef}|${p.flag}`.localeCompare(`${q.falseRef}|${q.trueRef}|${q.flag}`))

  return {
    stats: {
      flagWriters,
      flagReaders,
      flagChains,
      deadEndFlags: deadEnds.length,
      orphanReads: orphans.length,
      dilutedSequenceReads: diluted.length,
      inverseReadPairs: inversePairs.length,
      saturationGateSetups,
    },
    deadEnds,
    orphans,
    diluted,
    inversePairs,
    saturationSetups,
    flagKeys: allKeys,
  }
}

/**
 * 旗标链探针（纯函数、零网络）。fields-lint 第 6 类与 `collectPlanPatternStats`
 * 共用本函数——同一套判据，避免两份实现漂移。layer 决定 ruleRef 是否带层前缀。
 */
export function probeSequenceChains(plan: GamePlanV1, layer?: PlanPatternLayer): SequenceChainProbe {
  return probeSequenceChainsOf(poolRulesOf(plan, layer))
}

// ── 判据 B：latch（只写不复位，2026-09-20）────────────────────────────────
//
// 「latch」= 对局作用域旗标（`sets` → gameFlags）置 true 之后**永远不复位**。与
// probeSequenceChains 同源：规则池（poolRulesOf）与旗标键规范化（flagKeyOf）共用同一
// 实现——本探针只多一条「写侧作用域」判据，不另写一套旗标解析。

/** 需告警的 latch 明细：规范化旗标键 + 首个写侧 ruleRef */
export interface FlagLatchProbe {
  /** `game:<name>`（`sets` 只写对局作用域；回合旗标不参与本判据） */
  flag: string
  /** 首个写侧规则的 ruleRef（与 probeSequenceChains 的 ref 同域、同口径） */
  ruleRef: string
}

/** 规则对某 game 旗标的一次读取位置（顶层合取 / anyOf 成员；是否 `== true`） */
interface GameFlagRead {
  topLevel: boolean
  equalsTrue: boolean
}

/** 该规则 when 中对 game 旗标 `<name>` 的全部读取（anyOf 成员也计入；不含 turnFlag） */
function gameFlagReadsOf(rule: DecisionRuleV1, name: string): GameFlagRead[] {
  const out: GameFlagRead[] = []
  const key = flagKeyOf("flag", name)
  const visit = (c: SimpleWhenConditionV1, topLevel: boolean): void => {
    if (planFlagKeyOf(c.field) !== key) return
    out.push({ topLevel, equalsTrue: c.op === "==" && (c.value === true || c.value === "true") })
  }
  for (const c of rule.when ?? []) {
    if (isAnyOfWhenCondition(c)) for (const m of c.anyOf) visit(m, false)
    else visit(c, true)
  }
  return out
}

/** 该规则是否以任何位置读取 game 旗标 `<name>` */
function readsGameFlag(rule: DecisionRuleV1, name: string): boolean {
  return gameFlagReadsOf(rule, name).length > 0
}

/**
 * 是否含「非顶层 `== true`」的读取：包括 `== false`、`!= true` 及 anyOf 内的读取。
 * 这些形态在旗标置位后都可能永久为假（anyOf 内则属于不明形态），故按可能依赖 false 处理。
 */
function readsGameFlagAsNonTrue(rule: DecisionRuleV1, name: string): boolean {
  return gameFlagReadsOf(rule, name).some((r) => !r.topLevel || !r.equalsTrue)
}

/** 是否至少读了一次且全部读取都是顶层 `== true`（进度标记的窄判据） */
function readsGameFlagOnlyAsTopLevelTrue(rule: DecisionRuleV1, name: string): boolean {
  const reads = gameFlagReadsOf(rule, name)
  return reads.length > 0 && reads.every((r) => r.topLevel && r.equalsTrue)
}

/** 该规则是否写 game 旗标 `<name>`（`sets`） */
function writesGameFlag(rule: DecisionRuleV1, name: string): boolean {
  return (rule.sets ?? []).includes(name)
}

/**
 * 自门控一次性 writer：规则写 `<name>`，且顶层合取里有同名 `plan.flag.<name> == false`
 * （`anyOf` 内的 false 闸不算明确自门控）。置位后该 writer 自身永久不可达，属一次性
 * 动作/路线锁的典型形态（r0 liusu 的 open/locked/switched/castE）。
 */
function isSelfGatedWriter(rule: DecisionRuleV1, name: string): boolean {
  if (!writesGameFlag(rule, name)) return false
  const key = flagKeyOf("flag", name)
  return (rule.when ?? []).some((c) => !isAnyOfWhenCondition(c)
    && planFlagKeyOf(c.field) === key
    && c.op === "=="
    && (c.value === false || c.value === "false"))
}

/**
 * 判据 B（latch 只写不复位）的**单一事实源**：`sets`（对局作用域）写过、且全树没有任何
 * 规则把同名旗标写回 false 的旗标键（按规范化键去重升序；`ruleRef` = 首个写侧规则）。
 * **只返回仍需告警的 latch**：开局一次性路线分叉锁放行，循环中段无复位死锁保留。
 *
 * 纯结构、保守判据（任一成立即放行）：
 * - (a) **开局门控**：全部 writer 自身或所在 phase 带顶层 `round == 1` / `round <= 1` /
 *   `round < 2`（开局路线分叉锁）；
 * - (b) **一次性路线锁**：全部 writer 都是同名 `== false` 自门控，且所有 `== false`
 *   依赖者也都是这样的 writer（互斥路线；liusu 的 open/locked/switched/castE）。
 *   仅有 `hand.hasCard` + `playCard` 不算证明：同名牌可能持有两张；
 * - (c) **只读 true 的进度标记**：至少有读侧、所有对同名旗标的读取都是顶层 `== true`，
 *   且读侧不写同名旗标（置位后没有永久不可达的 false 分支；liusu 的 liu/rai/burst）。
 *
 * 其余形态继续告警：例如循环中段的 writer（`round >= 2` 等）之后仍有规则依赖同名
 * `== false` 而永久不可达，或任何判据不明的写侧。`anyOf` 内的 `round` / `== false`
 * 不算明确门控；宁可对不明形态告警，也不全放行。
 *
 * 为什么「写 false 侧」结构上恒为空：v1 schema 的旗标写侧只有 `sets` / `setsTurn` 两个
 * 名字数组，语义恒为「置 true」——`plan-player-io.applyRuleFlags` 只做
 * `gameFlags.add` / `turnFlags.add`，没有任何删除/置假入口；回合作用域由
 * `PlanPlayerIO.notify` 在回合切换处 `turnFlags.clear()` 自动复位，而**对局作用域没有
 * 任何复位点** ⇒ 每个 `sets` 写过的 game 旗标都是永久 latch（facility-ab 第八轮 d7 的
 * `game:yoimiya_ready` 即此形态）。`falseWriters` 判据形状保留为**唯一收窄点**：未来
 * schema 若增显式复位写侧（如 `clears` / `sets: [{name, value}]`），只需在此填充。
 *
 * `setsTurn`（回合作用域）**恒不产出**——每回合自动清零，不是 latch。
 */
export function probeFlagLatches(plan: GamePlanV1, layer?: PlanPatternLayer): FlagLatchProbe[] {
  const pool = poolRulesOf(plan, layer)
  const writers = new Map<string, PooledRule[]>()
  for (const x of pool) {
    for (const name of x.rule.sets ?? []) {
      const key = flagKeyOf("flag", name)
      const xs = writers.get(key)
      if (xs === undefined) writers.set(key, [x])
      else if (!xs.some((y) => y.ref === x.ref)) xs.push(x)
    }
  }
  // v1 无「写 false」机制 ⇒ 恒空（见 JSDoc；形状保留 = 未来复位写侧的唯一接线点）
  const falseWriters = new Set<string>()
  const latches: FlagLatchProbe[] = []
  for (const key of [...writers.keys()].sort()) {
    if (falseWriters.has(key)) continue
    const writerPool = writers.get(key)!
    const name = key.slice("game:".length)
    // (a) 开局门控：规则自身或所在 phase 的 when 顶层带 round==1 / round<=1 / round<2
    if (writerPool.every((x) => x.openingGate === true)) continue
    const readers = pool.filter((x) => readsGameFlag(x.rule, name))
    const nonTrueReaders = readers.filter((x) => readsGameFlagAsNonTrue(x.rule, name))
    // (b) 一次性路线锁：writer 全部自门控，false 依赖者也只是这些 writer
    const allWritersSelfGated = writerPool.every((x) => isSelfGatedWriter(x.rule, name))
    if (allWritersSelfGated && nonTrueReaders.every((x) => isSelfGatedWriter(x.rule, name))) continue
    // (c) 只读 true 的进度标记：有读侧、全部为顶层 ==true、且读侧不写同名旗标
    const onlyTrueProgress = readers.length > 0
      && readers.every((x) => !writesGameFlag(x.rule, name) && readsGameFlagOnlyAsTopLevelTrue(x.rule, name))
    if (onlyTrueProgress) continue
    // 其余形态（中段 writer 之后的 false 依赖 / 判据不明）继续告警
    latches.push({ flag: key, ruleRef: writerPool[0].ref })
  }
  return latches
}
