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
 * plan-diff — **两份计划 JSON 的完整叶级 diff**（纯函数、零 IO）。
 *
 * 用途：`plan:opening-probe` 的 `--candidate-plan` 通道要证明"受测的是一个**完整策略包**，
 * 而不是 opening 单字段 intervention"。报告因此记录候选与 base 的逐叶差异（含新增/删除键），
 * 供人工核对、也为事后审计提供"这个包到底改了什么"的机械答案。
 *
 * 口径：
 * - 对象按键递归；数组按下标递归（长度差 = 该下标处的新增/删除）；
 * - 标量/类型不同 = 一条 entry；
 * - 缺失键用 `beforeAbsent` / `afterAbsent` 显式标记（`undefined` 不能进 JSON）；
 * - 不做语义归一化（数字/字符串原样比较；`planId` 等元数据**照样进入 diff**，
 *   因为"完整 diff"必须包含它们）。
 *
 * 另一半（P1-5，`candidateMechanismDiffOf`）是**候选差异判据**：在完整 diff 之上剔除
 * 非实质叶（reason / planId / 谱系 / 生成元数据 / context / predictions），再要求
 * opening ≥1、规则或时序 ≥1，且全部实质差异落在候选**声明**的机制轴上。
 * 完整 diff 与判据分层：报告仍可展示完整 diff（含元数据），但"另一个候选"只由判据认定。
 */

/** 一条叶级差异 */
export interface PlanDiffEntry {
  /** 相对计划根的 JSON 路径，如 `opening.chooseActive[0].characterDefId` */
  path: string
  /** 变更前值（缺失时为 null + beforeAbsent=true） */
  before: unknown
  /** 变更后值（缺失时为 null + afterAbsent=true） */
  after: unknown
  beforeAbsent?: boolean
  afterAbsent?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** 纯函数：完整叶级 diff（保 JSON 遍历顺序：对象键序、数组下标序） */
export function planContentDiffOf(before: unknown, after: unknown, basePath = ""): PlanDiffEntry[] {
  if (before === undefined && after === undefined) return []
  if (before === undefined) return [{ path: basePath === "" ? "$" : basePath, before: null, after, beforeAbsent: true }]
  if (after === undefined) return [{ path: basePath === "" ? "$" : basePath, before, after: null, afterAbsent: true }]
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys: string[] = []
    for (const key of Object.keys(before)) keys.push(key)
    for (const key of Object.keys(after)) if (!(key in before)) keys.push(key)
    const out: PlanDiffEntry[] = []
    for (const key of keys) {
      const childPath = basePath === "" ? key : `${basePath}.${key}`
      out.push(...planContentDiffOf(before[key], after[key], childPath))
    }
    return out
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const out: PlanDiffEntry[] = []
    const length = Math.max(before.length, after.length)
    for (let i = 0; i < length; i++) {
      out.push(...planContentDiffOf(before[i], after[i], `${basePath}[${i}]`))
    }
    return out
  }
  if (Object.is(before, after)) return []
  return [{ path: basePath === "" ? "$" : basePath, before, after }]
}

/**
 * 纯函数：按计划**顶层节**汇总 diff 条数（报告渲染用）。
 * 例：`{ opening: 3, rules: 12, planId: 1 }`；数组下标归到其顶层键。
 */
export function planDiffSummaryOf(entries: readonly PlanDiffEntry[]): Record<string, number> {
  const summary: Record<string, number> = {}
  for (const entry of entries) {
    const head = entry.path.split(/[.[]/, 1)[0] ?? entry.path
    summary[head] = (summary[head] ?? 0) + 1
  }
  return summary
}

// ── 机制化差异判据（P1-5：候选必须在**机制上**不同）───────────────────────
//
// 口径：候选 = 完整策略包。`planId` 不同只说明字节不同（改一句 reason 也会变），
// 不能当"另一个候选"。P1-5 的最小差异判据是机检的：
//   1. `opening` 至少 1 条**实质**叶不同；
//   2. 规则/时序（`rules` + `phases`，含 `when` 里的回合条件）至少 1 条实质叶不同；
//   3. 全部实质差异都落在候选**声明**的机制轴内（没声明的轴出现改动即拒绝）；
//   4. 声明了的轴必须真的改了（声明与 diff 不符即拒绝）。
// 非实质叶（reason 文本 / planId / 谱系 / 生成侧元数据 / context 身份 / predictions
// 赛前预测）一律忽略——只改这些不算"不同的候选"。

/**
 * 候选机制轴（封闭词表；候选的 `mechanisms` 声明只能从这里取）。
 *
 * `roles`（P1-4）单列：职责声明不是规则/时序，故不并入 `rules` 门槛；候选可以声明职责
 * 差异并让它落在已声明轴上，但仍须同时满足 opening ≥1 与 rules/timing ≥1——只改 roles
 * 不构成"另一个候选"（否则旁路职责表就能伪装成机制差异）。
 */
export const PLAN_MECHANISM_AXES = [
  "opening",
  "rules",
  "phases",
  "selectCard",
  "values",
  "budget",
  "roles",
  "fallback",
] as const
export type PlanMechanismAxis = (typeof PLAN_MECHANISM_AXES)[number]

const PLAN_MECHANISM_AXIS_SET: ReadonlySet<string> = new Set(PLAN_MECHANISM_AXES)

/** 纯函数：机制轴是否合法（`mechanisms` 声明解析用） */
export function isPlanMechanismAxis(raw: unknown): raw is PlanMechanismAxis {
  return typeof raw === "string" && PLAN_MECHANISM_AXIS_SET.has(raw)
}

/**
 * 非实质叶的**顶层键**：生成侧谱系/元数据 + 牌表身份 + 赛前预测。
 * 这些键下的任何改动都不改变"这个候选的策略机制"，因此不进最小差异判据。
 */
const NON_SUBSTANTIVE_ROOT_KEYS: ReadonlySet<string> = new Set([
  "planId",
  "parentPlanId",
  "derivedFromPlanId",
  "createdAt",
  "author",
  "sampling",
  "context",
  "predictions",
])

/** 纯函数：路径 → 顶层键（`opening.chooseActive[0].characterDefId` ⇒ `opening`） */
function rootKeyOfPath(path: string): string {
  const m = /^[^.[]+/.exec(path)
  return m === null ? path : m[0]
}

/** 纯函数：路径 → 末级键（数组下标不看；`rules[3].when[0].field` ⇒ `field`） */
function lastKeyOfPath(path: string): string {
  const trimmed = path.replace(/^(.*?)(\[\d+\])+$/, "$1")
  const dot = trimmed.lastIndexOf(".")
  return dot < 0 ? trimmed : trimmed.slice(dot + 1)
}

/**
 * 纯函数：一条叶级差异是否**非实质**（不进候选差异判据）。
 *
 * - `reason`：人类可读理由文本（进 trace/反思，不改任何决策）；
 * - `planId` / `parentPlanId` / `derivedFromPlanId` / `createdAt` / `author` / `sampling`：
 *   谱系与生成侧元数据（与 `computePlanId` 的剔除项同族，另加 author/createdAt）；
 * - `context`：牌表/对手/版本身份；
 * - `predictions`：赛前预测（校准数据，不是决策）。
 */
export function isNonSubstantivePlanPath(path: string): boolean {
  if (path === "$" || path === "") return false
  if (NON_SUBSTANTIVE_ROOT_KEYS.has(rootKeyOfPath(path))) return true
  return lastKeyOfPath(path) === "reason"
}

/** 纯函数：路径 → 机制轴（不在封闭词表内 ⇒ `other`） */
export function planMechanismAxisOfPath(path: string): PlanMechanismAxis | "other" {
  const root = rootKeyOfPath(path)
  return isPlanMechanismAxis(root) ? root : "other"
}

/** 一条差异的机制化分类结果 */
export interface PlanMechanismDiffClassification {
  /** 实质叶（按原 diff 顺序） */
  substantive: PlanDiffEntry[]
  /** 被忽略的非实质叶 */
  ignored: PlanDiffEntry[]
  /** 逐轴实质叶 */
  byAxis: Record<PlanMechanismAxis | "other", PlanDiffEntry[]>
  /** `opening` 实质叶数 */
  opening: number
  /** 规则/时序实质叶数（`rules` + `phases`；含 `when` 里的回合条件） */
  rules: number
  /** 不在机制轴词表内的实质叶数 */
  other: number
}

/** 纯函数：完整叶级 diff → 实质/非实质分类 + 逐轴计数（判定与渲染同一来源） */
export function classifyPlanDiff(entries: readonly PlanDiffEntry[]): PlanMechanismDiffClassification {
  const substantive: PlanDiffEntry[] = []
  const ignored: PlanDiffEntry[] = []
  const byAxis = Object.fromEntries(
    [...PLAN_MECHANISM_AXES, "other"].map((axis) => [axis, [] as PlanDiffEntry[]]),
  ) as Record<PlanMechanismAxis | "other", PlanDiffEntry[]>
  for (const entry of entries) {
    if (isNonSubstantivePlanPath(entry.path)) {
      ignored.push(entry)
      continue
    }
    substantive.push(entry)
    byAxis[planMechanismAxisOfPath(entry.path)].push(entry)
  }
  return {
    substantive,
    ignored,
    byAxis,
    opening: byAxis.opening.length,
    rules: byAxis.rules.length + byAxis.phases.length,
    other: byAxis.other.length,
  }
}

/** 纯函数：只要实质叶差异（忽略 reason / planId / 谱系 / 生成元数据 / context / predictions） */
export function substantivePlanDiffOf(before: unknown, after: unknown): PlanDiffEntry[] {
  return classifyPlanDiff(planContentDiffOf(before, after)).substantive
}

/** P1-5 候选差异判据的结果（`issues` 是可直接回注给模型的英文文案） */
export interface CandidateMechanismDiff {
  ok: boolean
  /** 实质叶差异（剔除 reason/planId/谱系/元数据之后的完整 diff） */
  substantive: PlanDiffEntry[]
  /** 被忽略的非实质叶（可核：只改了这些 ⇒ 判同一候选） */
  ignored: PlanDiffEntry[]
  byAxis: Record<PlanMechanismAxis | "other", PlanDiffEntry[]>
  /** `opening` 实质叶数（判据 1） */
  opening: number
  /** 规则/时序实质叶数（判据 2） */
  rules: number
  /** 未声明轴上的实质改动数（判据 3 的违反量） */
  undeclared: number
  issues: string[]
}

const MAX_PATHS_IN_ISSUE = 6

function pathsPreviewOf(entries: readonly PlanDiffEntry[]): string {
  const paths = entries.slice(0, MAX_PATHS_IN_ISSUE).map((e) => e.path)
  const more = entries.length > MAX_PATHS_IN_ISSUE ? ` …(+${entries.length - MAX_PATHS_IN_ISSUE} more)` : ""
  return paths.join(", ") + more
}

/**
 * 纯函数：**候选 × 参照计划 → 机制化差异判定**（P1-5 的最小差异判据）。
 *
 * 参照 = 上一个候选（候选间比较）或该候选自己的 base 计划。判据见文件头注释：
 * opening ≥ 1 与 rules/timing ≥ 1 两条硬性门槛 + 声明的机制轴必须覆盖实际 diff。
 *
 * 声明的口径（两件事必须分开，不能合并成两侧并集）：
 * - `declaredMechanisms` 只应是**候选自己的**声明：并集会掩盖"新候选没声明它改的轴"；
 * - `enforceDeclaredChanges` 控制"声明了的轴必须真的改"：参照是候选自己的 base 时为 true；
 *   候选两两比较时为 false——两个候选都声明、但在它们之间未变的轴是合法的共享轴。
 *
 * `declaredMechanisms` 缺省 ⇒ 不校核"落在声明机制上"（用于机械枚举候选：它们没有声明，
 * 判据退化为前两条 + 无未分类改动）。
 */
export function candidateMechanismDiffOf(input: {
  /** 参照计划（候选与之比较） */
  reference: unknown
  /** 新候选的完整计划 */
  candidate: unknown
  /** 候选**自己的**机制轴声明（封闭词表；重复项按一次计） */
  declaredMechanisms?: readonly string[]
  /**
   * 是否要求"声明了的轴必须都改了"（默认 true）。参照 = 候选自己的 base 时用 true；
   * 候选两两比较时用 false（共享轴在两者间未变不构成声明失真）。
   */
  enforceDeclaredChanges?: boolean
}): CandidateMechanismDiff {
  const classification = classifyPlanDiff(planContentDiffOf(input.reference, input.candidate))
  const declared = input.declaredMechanisms === undefined
    ? null
    : new Set(input.declaredMechanisms.filter(isPlanMechanismAxis))
  const issues: string[] = []
  if (classification.opening < 1) {
    issues.push(
      "opening: the candidate differs from the reference by 0 substantive opening leaves — a different candidate bundle must change at least 1 opening decision"
      + " (renaming, rewriting `reason` text or bumping `planId` is NOT a different candidate)",
    )
  }
  if (classification.rules < 1) {
    issues.push(
      "rules/timing: the candidate differs from the reference by 0 substantive rule or timing leaves — a different candidate bundle must change at least 1 rule"
      + " (`rules`) or 1 timing condition (`phases` / `when`), not just the opening",
    )
  }
  let undeclared = 0
  if (declared !== null) {
    for (const axis of [...PLAN_MECHANISM_AXES, "other"] as const) {
      const entries = classification.byAxis[axis]
      if (entries.length === 0) continue
      if (axis === "other") {
        undeclared += entries.length
        issues.push(
          `unclassified change: ${entries.length} substantive leaf/leaves outside the mechanism axes (${pathsPreviewOf(entries)}) — decide which declared mechanism they belong to, or drop them`,
        )
        continue
      }
      if (!declared.has(axis)) {
        undeclared += entries.length
        issues.push(
          `undeclared mechanism: ${axis} changes ${entries.length} substantive leaf/leaves (${pathsPreviewOf(entries)}) but is not declared in mechanisms`
          + ` [${[...declared].join(", ")}] — the diff must land on the declared mechanisms, and every declared mechanism must be changed`,
        )
      }
    }
    if (input.enforceDeclaredChanges !== false) {
      for (const axis of declared) {
        if (classification.byAxis[axis].length === 0) {
          issues.push(
            `declared mechanism ${axis} is unchanged (0 substantive leaf changes) — declarations must match the actual diff; declare only the mechanisms this candidate changes`,
          )
        }
      }
    }
  }
  return {
    ok: issues.length === 0,
    substantive: classification.substantive,
    ignored: classification.ignored,
    byAxis: classification.byAxis,
    opening: classification.opening,
    rules: classification.rules,
    undeclared,
    issues,
  }
}

// ── EditScope（E4）：合并后叶级 diff → 编辑结构单元 T1–T4 ─────────────────────
//
// 口径来源：docs/records/proposed/architecture/2026-11-08-controlled-editing-and-evidence-query.md
// 的 EditScope 表（「作用域按计划结构划分，不按 op 数」「判定必须依据合并后的叶级 diff」）与
// docs/records/proposed/architecture/2026-11-08-level-numbering-axes.md（轴名 EditScope.T1:leaf…T4:package）。
// 本段只做判定：输入两份计划 JSON，输出最小完整包含范围，不读 op 数、不读模型自报。

/** 编辑作用域四级（封闭词表；与 CostTier.T0–T3 不是同一轴，不得互相换算） */
export const EDIT_SCOPE_LEVELS = ["T1:leaf", "T2:rule", "T3:unit", "T4:package"] as const
export type EditScope = (typeof EDIT_SCOPE_LEVELS)[number]

/** 结构单元类别（判定与渲染共用；封闭集） */
export const PLAN_STRUCTURE_UNIT_KINDS = ["rule", "phase", "intent", "opening-section", "section", "layer"] as const
export type PlanStructureUnitKind = (typeof PLAN_STRUCTURE_UNIT_KINDS)[number]

export interface PlanStructureUnit {
  /** 稳定单元 id（如 rule:rules[2] / opening:chooseActive / section:budget） */
  id: string
  kind: PlanStructureUnitKind
  /** 计划层：plan（单树）/ portfolio（general 或 singles[i]） */
  layer: string
}

const RULE_IN_PHASE_RE = /^phases\[(\d+)\]\.rules\[(\d+)\]/
const RULE_RE = /^rules\[(\d+)\]/
const PHASE_RE = /^phases\[(\d+)\]/
const OPENING_SECTION_RE = /^opening\.([A-Za-z0-9_]+)/
const INTENT_RE = /^intents\[(\d+)\]/
const SINGLES_RE = /^singles\[(\d+)\]/

/**
 * 纯函数：叶路径 → 它所属的结构单元。
 * 映射规则（与 EditScope 表同构）：一条规则内 → rule 单元；phase/intent/opening 的一节 → 各自单元；
 * 其余顶层键 → section 单元；portfolio 的 general/singles[i] → layer 单元。
 */
export function planStructureUnitOfPath(path: string): PlanStructureUnit {
  const root = rootKeyOfPath(path)
  const inPhaseRule = RULE_IN_PHASE_RE.exec(path)
  if (inPhaseRule !== null) {
    return { id: `rule:phases[${inPhaseRule[1]}].rules[${inPhaseRule[2]}]`, kind: "rule", layer: "plan" }
  }
  const inRule = RULE_RE.exec(path)
  if (inRule !== null) return { id: `rule:rules[${inRule[1]}]`, kind: "rule", layer: "plan" }
  const inPhase = PHASE_RE.exec(path)
  if (inPhase !== null) return { id: `phase:phases[${inPhase[1]}]`, kind: "phase", layer: "plan" }
  const inOpening = OPENING_SECTION_RE.exec(path)
  if (inOpening !== null) return { id: `opening:${inOpening[1]}`, kind: "opening-section", layer: "plan" }
  const inIntent = INTENT_RE.exec(path)
  if (inIntent !== null) return { id: `intent:intents[${inIntent[1]}]`, kind: "intent", layer: "plan" }
  const inSingle = SINGLES_RE.exec(path)
  if (inSingle !== null) return { id: `layer:singles[${inSingle[1]}]`, kind: "layer", layer: "portfolio" }
  if (root === "general") return { id: "layer:general", kind: "layer", layer: "portfolio" }
  return { id: `section:${root}`, kind: "section", layer: "plan" }
}

/** 单条数组的编辑形状（用于把「插入一条规则」与「改 N 条规则」分开） */
export type ArrayEditShape =
  | { kind: "equal" }
  | { kind: "insert"; index: number }
  | { kind: "delete"; index: number }
  | { kind: "complex" }

function canonicalOf(value: unknown): string {
  return JSON.stringify(value) ?? "undefined"
}

/**
 * 纯函数：一条数组的单点编辑形状。
 * - `insert`/`delete`：恰好一个元素插入/删除（其余元素逐字节顺序不变）；
 * - `complex`：多处改动、重排或替换 —— 按「分解方式变化」处理（EditScope.T4:package 的特征）；
 * - `equal`：逐元素相同（差异都在元素内部，由叶级 diff 表达）。
 */
export function arrayEditShapeOf(before: readonly unknown[], after: readonly unknown[]): ArrayEditShape {
  if (before.length === after.length) {
    let same = true
    for (let i = 0; i < before.length; i++) {
      if (canonicalOf(before[i]) !== canonicalOf(after[i])) {
        same = false
        break
      }
    }
    return same ? { kind: "equal" } : { kind: "complex" }
  }
  if (after.length === before.length + 1) {
    for (let k = 0; k < after.length; k++) {
      let ok = true
      for (let i = 0; i < before.length; i++) {
        const j = i < k ? i : i + 1
        if (canonicalOf(before[i]) !== canonicalOf(after[j])) {
          ok = false
          break
        }
      }
      if (ok) return { kind: "insert", index: k }
    }
  }
  if (after.length === before.length - 1) {
    for (let k = 0; k < before.length; k++) {
      let ok = true
      for (let i = 0; i < after.length; i++) {
        const j = i < k ? i : i + 1
        if (canonicalOf(before[j]) !== canonicalOf(after[i])) {
          ok = false
          break
        }
      }
      if (ok) return { kind: "delete", index: k }
    }
  }
  return { kind: "complex" }
}

export interface EditScopeReading {
  /** null = 无实质差异（没有编辑发生） */
  scope: EditScope | null
  /** 受影响结构单元 id（升序；不含插入/删除造成的位移伪差） */
  units: string[]
  unitKinds: Record<string, PlanStructureUnitKind>
  /** 受影响计划层（>1 ⇒ EditScope.T4:package） */
  layers: string[]
  /** 实质叶差异条数 */
  substantiveLeaves: number
  /** 当全部改动落在同一条规则时，该规则内的叶数 */
  leafEditsInSingleRule: number | null
  /** 是否改到 priority（EditScope.T1:leaf 的排除项） */
  priorityTouched: boolean
  /** 是否增删规则（EditScope.T1:leaf 的排除项） */
  ruleAddedOrRemoved: boolean
  /** 顶层键集合变化（= 分解/层结构变化 ⇒ EditScope.T4:package） */
  decompositionChanged: boolean
  /** 被 `insert`/`delete` 形状吸收的位移伪差条数（透明计数，不参与单元判定） */
  shiftArtifacts: number
  substantive: PlanDiffEntry[]
  ignored: PlanDiffEntry[]
  reasons: string[]
}

const TOP_LEVEL_ARRAYS = ["rules", "phases", "intents", "singles"] as const

function arrayOf(plan: unknown, key: string): unknown[] | null {
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) return null
  const value = (plan as Record<string, unknown>)[key]
  return Array.isArray(value) ? value : null
}

function topLevelKeysOf(plan: unknown): string[] {
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) return []
  return Object.keys(plan as Record<string, unknown>)
}

/** 数组单点插入/删除造成的位移窗口（t8 的 `shiftArtifacts` 判据；一个来源两处消费） */
export interface PlanDiffShiftWindow {
  array: string
  from: number
  kind: "insert" | "delete"
}

/** 一次位移对齐的分解结果（B10：把「实质叶」与「位移伪差」分开） */
export interface PlanDiffShiftBreakdown {
  /** 被 insert/delete 形状识别的顶层数组窗口 */
  windows: PlanDiffShiftWindow[]
  /** 落在窗口内、因下标位移而产生的伪差叶（不是语义改动） */
  shiftArtifacts: PlanDiffEntry[]
  /** 窗口外的实质叶（真正的语义改动） */
  substantive: PlanDiffEntry[]
  /** 是否增删了规则/时序（`rules` / `phases` 的单点插入/删除） */
  ruleAddedOrRemoved: boolean
  /** 出现多处改动/重排的顶层数组（`complex`：按分解变化处理，不产生位移窗口） */
  complexArrays: string[]
}

/**
 * 纯函数：**位移伪差分解**（B10 的唯一实现，`editScopeOf` 与 `plan:rule-ablation` 共用）。
 *
 * 口径：`planContentDiffOf` 对数组**按下标**递归，因此"删掉 rules[9]"会把它后面每条规则都
 * 与错位的邻居比一次，产生大量"叶差异"——这些不是语义改动，而是下标位移的伪差。
 * 本函数用 `arrayEditShapeOf` 认出顶层数组的单点 insert/delete，把 `from` 及之后的实质叶
 * 归入 `shiftArtifacts`；窗口外的才是 `substantive`。
 *
 * 注意：`complex`（多处改动/重排/替换）**不**产生窗口——那种情况下不存在单一位移解释，
 * 其叶差异全部留在 `substantive`（并在 `complexArrays` 里点名，供调用方按"分解变化"处理）。
 */
export function planDiffShiftBreakdownOf(before: unknown, after: unknown): PlanDiffShiftBreakdown {
  const classification = classifyPlanDiff(planContentDiffOf(before, after))
  const windows: PlanDiffShiftWindow[] = []
  const complexArrays: string[] = []
  let ruleAddedOrRemoved = false
  for (const key of TOP_LEVEL_ARRAYS) {
    const beforeArray = arrayOf(before, key)
    const afterArray = arrayOf(after, key)
    if (beforeArray === null || afterArray === null) continue
    const shape = arrayEditShapeOf(beforeArray, afterArray)
    if (shape.kind === "insert" || shape.kind === "delete") {
      windows.push({ array: key, from: shape.index, kind: shape.kind })
      if (key === "rules" || key === "phases") ruleAddedOrRemoved = true
    } else if (shape.kind === "complex") {
      complexArrays.push(key)
    }
  }
  const shiftArtifacts: PlanDiffEntry[] = []
  const substantive: PlanDiffEntry[] = []
  for (const entry of classification.substantive) {
    const shifted = windows.some((window) => {
      const match = new RegExp(`^${window.array}\\[(\\d+)\\]`).exec(entry.path)
      return match !== null && Number(match[1]) >= window.from
    })
    if (shifted) shiftArtifacts.push(entry)
    else substantive.push(entry)
  }
  return { windows, shiftArtifacts, substantive, ruleAddedOrRemoved, complexArrays }
}

/**
 * 纯函数：两份计划 → EditScope 判定（E4）。
 *
 * 判定顺序（与 EditScope 表逐条对应，任一条命中即定级）：
 * 1. 无实质差异 ⇒ `scope: null`；
 * 2. 顶层键集合变化（分解方式变了）或受影响计划层 > 1 ⇒ `EditScope.T4:package`；
 * 3. 受影响结构单元 > 1 ⇒ `EditScope.T4:package`；
 * 4. 单个规则单元：只有 1 个叶、未改 priority、未增删规则 ⇒ `EditScope.T1:leaf`；否则 `EditScope.T2:rule`；
 * 5. 单个非规则单元（phase / intent / opening 节 / 顶层段 / layer）⇒ `EditScope.T3:unit`。
 */
export function editScopeOf(before: unknown, after: unknown): EditScopeReading {
  const classification = classifyPlanDiff(planContentDiffOf(before, after))
  const substantive = classification.substantive
  const reasons: string[] = []
  if (substantive.length === 0) {
    return {
      scope: null,
      units: [],
      unitKinds: {},
      layers: [],
      substantiveLeaves: 0,
      leafEditsInSingleRule: null,
      priorityTouched: false,
      ruleAddedOrRemoved: false,
      decompositionChanged: false,
      shiftArtifacts: 0,
      substantive,
      ignored: classification.ignored,
      reasons: ["no substantive leaf changed"],
    }
  }

  // 「分解方式变了」只认**实质**顶层键的增删：planId / createdAt / author / sampling / 谱系等元数据
  // 每代都会变（reflect 会重算 planId 并写 parentPlanId），把它们算成 T4 会把每次编辑都误判成整包
  // （2026-11-09 实盘 survey 首次跑出 63/64 T4，根因就是这条；口径见 controlled-editing 记录：
  // 「自动重算的 planId、生成时间与作者采样元数据不计入作用域」）。
  const addedOrRemovedTopLevelKeys = substantive
    .filter((entry) => (entry.beforeAbsent === true || entry.afterAbsent === true) && !entry.path.includes("["))
    .map((entry) => entry.path.split(/[.[]/, 1)[0] ?? entry.path)
    .filter((key) => !isNonSubstantivePlanPath(key))
  const decompositionChanged = addedOrRemovedTopLevelKeys.length > 0

  // 数组单点插入/删除：把位移造成的伪差排除出单元计数（插入一条规则 ≠ 改 N 条规则）。
  // B10：窗口判定与伪差分类统一由 planDiffShiftBreakdownOf 提供（与 rule-ablation 同一来源）。
  const breakdown = planDiffShiftBreakdownOf(before, after)
  const shiftWindows: Array<{ array: string; from: number }> = breakdown.windows.map((window) => ({ array: window.array, from: window.from }))
  let shiftArtifacts = 0
  const ruleAddedOrRemoved = breakdown.ruleAddedOrRemoved
  for (const window of breakdown.windows) {
    reasons.push(`${window.array}: single ${window.kind} at index ${String(window.from)} (treated as one unit, not as N changed elements)`)
  }
  for (const array of breakdown.complexArrays) {
    reasons.push(`${array}: complex array edit (reorder/replace) — decomposition change`)
  }

  const unitKinds: Record<string, PlanStructureUnitKind> = {}
  const layers = new Set<string>()
  let priorityTouched = false
  const leavesPerUnit = new Map<string, number>()
  for (const entry of substantive) {
    const shifted = shiftWindows.some((window) => {
      const match = new RegExp(`^${window.array}\\[(\\d+)\\]`).exec(entry.path)
      return match !== null && Number(match[1]) >= window.from
    })
    if (shifted) {
      shiftArtifacts += 1
      continue
    }
    const unit = planStructureUnitOfPath(entry.path)
    unitKinds[unit.id] = unit.kind
    layers.add(unit.layer)
    leavesPerUnit.set(unit.id, (leavesPerUnit.get(unit.id) ?? 0) + 1)
    if (lastKeyOfPath(entry.path) === "priority") priorityTouched = true
  }
  // 插入/删除本身算一个单元（该下标处的新单元）
  for (const window of shiftWindows) {
    if (window.array === "rules" || window.array === "phases") {
      const id = window.array === "rules" ? `rule:rules[${String(window.from)}]` : `phase:phases[${String(window.from)}]`
      unitKinds[id] = window.array === "rules" ? "rule" : "phase"
      layers.add("plan")
      leavesPerUnit.set(id, (leavesPerUnit.get(id) ?? 0) + 1)
    }
  }

  const units = Object.keys(unitKinds).sort()
  const singleUnit = units.length === 1 ? units[0]! : null
  const leafEditsInSingleRule = singleUnit !== null && unitKinds[singleUnit] === "rule"
    ? (leavesPerUnit.get(singleUnit) ?? null)
    : null

  let scope: EditScope
  if (decompositionChanged) {
    scope = "T4:package"
    reasons.push(
      "substantive top-level key(s) added/removed (" + addedOrRemovedTopLevelKeys.join(", ")
        + ") — the plan's decomposition changed, so the edit is a package",
    )
  } else if (layers.size > 1 || units.length > 1) {
    scope = "T4:package"
    reasons.push(`edit spans ${String(units.length)} structural unit(s) / ${String(layers.size)} layer(s)`)
  } else if (units.length === 0) {
    scope = "T4:package"
    reasons.push("no structural unit could be derived from the substantive diff — treated as a package")
  } else if (unitKinds[singleUnit!] === "rule") {
    const isLeaf = leafEditsInSingleRule === 1 && !priorityTouched && !ruleAddedOrRemoved
    scope = isLeaf ? "T1:leaf" : "T2:rule"
    reasons.push(isLeaf
      ? `single behaviour leaf inside ${singleUnit}`
      : `whole rule ${singleUnit} (leaves=${String(leafEditsInSingleRule)}, priority=${String(priorityTouched)}, add/remove=${String(ruleAddedOrRemoved)})`)
  } else {
    scope = "T3:unit"
    reasons.push(`one structural unit ${singleUnit} (kind=${unitKinds[singleUnit!]})`)
  }

  return {
    scope,
    units,
    unitKinds,
    layers: [...layers].sort(),
    substantiveLeaves: substantive.length,
    leafEditsInSingleRule,
    priorityTouched,
    ruleAddedOrRemoved,
    decompositionChanged,
    shiftArtifacts,
    substantive,
    ignored: classification.ignored,
    reasons,
  }
}

// ── 新规则结构 vs 固定模板实例化（E6）────────────────────────────────────
//
// 判据（机械、可核）：把计划投影成**结构骨架**——只保留结构选择（条件字段名、比较算子、动作种类、
// 键集合、单元与拓扑），把**取值**擦成占位符；两份计划骨架相同 ⇒ 只改了取值 = 固定模板实例化；
// 骨架不同（新增/删除规则、换谓词、换动作种类、改单元集合或顶层键集合）⇒ 产生了新规则结构。
// 这与轴一「L3–L4（生成启发式/规则结构）、不到 L5（改算法模板/设计空间）」的断言对应：
// L5 的必要条件是**设计空间本身**变化（顶层键集合或单元类别超出封闭词表），本函数单列该项。

/**
 * 结构选择器键：**只有这些键的标量值算结构**（谓词字段名、比较算子、动作种类、作用域标记）。
 * 其余标量一律擦成占位符——阈值、权重、目标角色/卡/技能 id、配额、priority 都是取值，不是结构。
 * 反过来说：键的增删与拓扑变化永远算结构（对象键集合、数组长度都进骨架）。
 */
export const STRUCTURE_SELECTOR_KEYS: readonly string[] = [
  "field", "op", "action_case", "kind", "scope", "method", "mode", "on", "case",
]

const STRUCTURE_SELECTOR_SET: ReadonlySet<string> = new Set(STRUCTURE_SELECTOR_KEYS)
/** 被擦掉的取值占位符（骨架比较时同位置同占位即视为「结构相同」） */
const ERASE_PLACEHOLDER = "#"

/** 纯函数：把 JSON 投影成结构骨架文本（键序稳定；非选择器标量擦成占位符） */
export function structureSkeletonOf(value: unknown, key = ""): string {
  if (Array.isArray(value)) return "[" + value.map((item) => structureSkeletonOf(item, key)).join(",") + "]"
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return "{" + keys.map((child) => JSON.stringify(child) + ":" + structureSkeletonOf(record[child], child)).join(",") + "}"
  }
  if (STRUCTURE_SELECTOR_SET.has(key) && typeof value === "string") return JSON.stringify(value)
  return ERASE_PLACEHOLDER
}

export interface PlanStructureSignature {
  /** 顶层键集合（升序）——「分解方式」的机械读数 */
  topLevelKeys: string[]
  /** 单元 id → 骨架（每条规则/每个单元各一条） */
  units: Array<{ id: string; kind: PlanStructureUnitKind; skeleton: string }>
}

/**
 * 纯函数：计划 → 结构签名。逐单元取骨架（单元由 `planStructureUnitOfPath` 的同一映射决定），
 * 因此「同一单元内只改取值」不会改变签名。
 */
export function planStructureSignatureOf(plan: unknown): PlanStructureSignature {
  const topLevelKeys = topLevelKeysOf(plan).sort()
  const units: PlanStructureSignature["units"] = []
  // 叶骨架必须带上**它自己的键名**（结构选择器键 field/op/action_case 要看键才知道保不保留值）；
  // 数组元素继承父键名（when[0] 的键仍是 when）。
  const collect = (value: unknown, basePath: string, key: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => collect(item, basePath + "[" + String(index) + "]", key))
      return
    }
    if (value !== null && typeof value === "object") {
      const record = value as Record<string, unknown>
      for (const child of Object.keys(record).sort()) {
        collect(record[child], basePath === "" ? child : basePath + "." + child, child)
      }
      return
    }
    // 非执行内容（predictions / reason / 谱系 / 采样元数据）不进骨架：它们的变动不是「新规则结构」
    // （口径同 substantive diff；controlled-editing 记录要求 predictions 单独声明、不能充当行为编辑）。
    if (isNonSubstantivePlanPath(basePath)) return
    const unit = planStructureUnitOfPath(basePath)
    const existing = units.find((entry) => entry.id === unit.id)
    const skeleton = structureSkeletonOf(value, key)
    if (existing === undefined) {
      units.push({ id: unit.id, kind: unit.kind, skeleton })
    } else {
      existing.skeleton = existing.skeleton + "|" + basePath + "=" + skeleton
    }
  }
  collect(plan, "", "")
  return { topLevelKeys, units }
}

export type PlanStructureDimension = "top-level-keys" | "unit-set" | "unit-shape"

export interface TemplatedInstantiationReading {
  /** true = 骨架完全不变，只改了取值（固定模板实例化） */
  templated: boolean
  /** true = 骨架变化（产生了新的规则结构/拓扑） */
  newStructure: boolean
  changedDimensions: PlanStructureDimension[]
  /** 该次编辑的 EditScope（同一份 diff 的另一种读法） */
  scope: EditScope | null
  /** 变化了骨架的单元 id（升序） */
  reshapedUnits: string[]
  reasons: string[]
}

/**
 * 纯函数：固定模板实例化 vs 新规则结构的机械判据（E6）。
 * `templated` 与 `newStructure` 互斥；两者都为 false ⇒ 无实质差异。
 */
export function templatedInstantiationOf(before: unknown, after: unknown): TemplatedInstantiationReading {
  const scope = editScopeOf(before, after)
  const beforeSignature = planStructureSignatureOf(before)
  const afterSignature = planStructureSignatureOf(after)
  const changedDimensions: PlanStructureDimension[] = []
  const reasons: string[] = []
  if (canonicalOf(beforeSignature.topLevelKeys) !== canonicalOf(afterSignature.topLevelKeys)) {
    changedDimensions.push("top-level-keys")
    reasons.push("top-level key set changed — the plan's decomposition changed")
  }
  const beforeIds = beforeSignature.units.map((unit) => unit.id)
  const afterIds = afterSignature.units.map((unit) => unit.id)
  if (canonicalOf(beforeIds) !== canonicalOf(afterIds)) {
    changedDimensions.push("unit-set")
    reasons.push("structural unit set changed — rules/phases/intents/sections added or removed")
  }
  const reshapedUnits: string[] = []
  for (const unit of afterSignature.units) {
    const previous = beforeSignature.units.find((entry) => entry.id === unit.id)
    if (previous !== undefined && previous.skeleton !== unit.skeleton) reshapedUnits.push(unit.id)
  }
  if (reshapedUnits.length > 0) {
    changedDimensions.push("unit-shape")
    reasons.push(`${String(reshapedUnits.length)} unit(s) changed structure inside the unit (predicate/action/keys)`)
  }
  const newStructure = changedDimensions.length > 0
  const templated = !newStructure && scope.substantiveLeaves > 0
  if (templated) reasons.push("structure skeleton unchanged — only payload values moved (fixed-template instantiation)")
  return {
    templated,
    newStructure,
    changedDimensions,
    scope: scope.scope,
    reshapedUnits,
    reasons,
  }
}

/**
 * 纯函数：设计空间（轴一 L5）是否变化。`changed=false` 不足以证明 L3/L4 更强，但 `changed=true`
 * 说明这次改动触及了模板/设计空间，而不是在固定产物内部换规则结构。
 * 该判据只看顶层键集合与单元类别：两者都在计划 schema 的封闭词表内 ⇒ 未触及设计空间。
 */
export function designSpaceChangeOf(before: unknown, after: unknown): {
  changed: boolean
  addedTopLevelKeys: string[]
  removedTopLevelKeys: string[]
} {
  const beforeKeys = new Set(topLevelKeysOf(before))
  const afterKeys = new Set(topLevelKeysOf(after))
  const addedTopLevelKeys = [...afterKeys].filter((key) => !beforeKeys.has(key)).sort()
  const removedTopLevelKeys = [...beforeKeys].filter((key) => !afterKeys.has(key)).sort()
  return {
    changed: addedTopLevelKeys.length > 0 || removedTopLevelKeys.length > 0,
    addedTopLevelKeys,
    removedTopLevelKeys,
  }
}
