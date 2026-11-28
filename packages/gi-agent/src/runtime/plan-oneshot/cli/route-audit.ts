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
 * route-audit — `plan:reflect --route-audit on` 的**路线级反思分支**（判据与证据层）。
 *
 * ## 修的是什么缺口
 *
 * 现有 reflect 的反思单位是**规则**：模型读统计 → 交局部 patch / 换轴 / 全量稿。
 * 「路线本身（开局选择 / 资源轴 / 核心 win condition）是否成立」没有任何**结构化记录**，
 * 模型可以先交一条局部 patch，再在 reasoning 里顺手说「路线没问题」——这句话既不是
 * 证据引用、也不可审计，更不会与后续命令的一致性对账。本模块把这一步变成一条
 * **先于任何工作树修改**的 `route_audit` 命令：三条轴各给判定、选一个分支、逐条
 * 引用**本轮实际装载**的证据；服务端在改动工作树**之前**校验，然后按分支约束后续命令。
 *
 * ## 六分支（与 prompts/route-audit-reflect.md 同一份口径）
 * - `keep`：路线保持。允许带 `revisedPlan` = 原计划的完整 final（planId 不变），
 *   禁止 patch / switch_route / 全量重写；跳过 finalGate 的「无修订请再 final」检查。
 * - `local_revision`：至少一个 rule / stat / anchor 证据；只允许现有局部 ops
 *   （禁止 `revise_opening` / switch_route / 完整 draft·final），收尾用裸 final。
 * - `opening_rewrite`：`opening.verdict = revise` 且引用一个**过 flip 闸**的
 *   `mechanism-shift` / `mechanism-flag` opening 候选；证据必须**绑定改写目标**：
 *   portfolio 下 cited 候选所在组的生效层 = `targetLayer`，且 `openingSections` 的每一节
 *   都要有**同组同 section** 的授权候选（跨层 / 跨 section / 跨组混用一律拒绝）；
 *   首次变更必须含目标 section 的 `revise_opening`（portfolio 的 layer 必须等于
 *   `targetLayer`）；之后只允许局部 patch。
 * - `route_switch`（**仅单树**）：一条非 alternate 的当前路线缺陷证据 + 一个 alternate
 *   引用；`candidateIndex` 不得为已落地的 chosenIndex；`units` 至少含
 *   rules / phase:* / fallback 之一（opening-only 应走更小的 opening_rewrite）；
 *   首次变更必须是与审计**完全相同**的 switch_route；之后可局部 patch。
 * - `full_reauthor`：`winCondition.verdict = revise` 且分支证据覆盖 ≥2 个不同类别
 *   （alternate 不计）；`replacementRoute` 三项均非空；首次变更必须是完整 draft/final
 *   （之前不得有 patch / switch_route）；portfolio v1 只允许 `targetLayer = general`。
 * - `composite_rewrite`（P1-7，P0-1 的方案乙）：引用的候选必须是**包级**候选
 *   （`candidateSource=frozen-composite-plan` / 自带 `frozenPlan`）且 flip 闸通过、
 *   判定 `mechanism-shift` / `mechanism-flag`、方向利好候选；受测整包的 diff 必须含
 *   **opening 之外的实质轴**（只改 opening 的包应走更小的 opening_rewrite）。审计机械派生
 *   `candidatePlanBinding{sha256, planId, parentPlanId, diffSummary}`；首改必须是**一条原子
 *   提交**（patch + `atomicSet`），声明合并后 planId == 绑定的候选 planId，并回抄
 *   `candidatePlan` 绑定；服务端合并后按内容寻址重算，不符即整组拒绝（工作树不动）。
 *   portfolio 下 `targetLayer` 必填，且整组 op 都必须落在该层；之后只允许局部 patch。
 *
 * **共同纪律**：分支条件不满足、引用不存在、跨组/错层引用、以及「后续命令与审计不符」
 * 一律在**修改工作树之前**拒绝（命令原子性由调用方保证：先 gate 再 merge）。
 *
 * ## 证据引用闭集（只接受本轮**实际装载**、且**正文确实注入**的引用）
 *
 * - `rule:<canonicalRuleRef>`——本轮 hit / thenMiss / budget / decision-point 证据里出现的规则键；
 * - `stat:<group>:<coverage|fallback|thenMiss|budget|declareEnd|winRate|rounds>`；
 * - `opening:<group>:<candidate.label>`——`OpeningProbeV1` 中实际存在的候选（授权还须绑层绑节，见上）；
 * - `anchor:<group>:killMath[i]` / `anchor:<group>:comboLines[i]`——**仅单树**：portfolio 不注入
 *   锚点断言段，故不装载、不可引用（legacy 侧档存在也一样）；
 * - `alternate:<candidateIndex>`——alternates 旁档里的候选（多候选起草产物）；**仅单树**：
 *   portfolio 不注入替代路线段且拒绝 route_switch，故 alternate refs 一律不可引用。
 *
 * **opening replay diff 不在证据集合内**：`changed 0/N`（no-op）只表示参照树与候选树
 * 在这 N 个**已归档且可求值**的历史 opening 决策点上选择一致，不证明原路线健康、
 * 不覆盖未归档局面、也不是强度或路线正确性证据。`replay:` / `opening-replay:` 一类
 * 引用会被显式拒绝（不是「未知引用」的泛化错误，而是点名的禁令）。
 *
 * ## 候选内容绑定（R4，opening_rewrite 的严格授权）
 *
 * **授权三分条件**：flip 闸通过 + `mechanism-shift` / `mechanism-flag` + `favourableToCandidate === true`。
 * 机制标签只说明预注册端点动了，不说明利好候选——反向（false）或不可判（null / 旧旁档缺字段）
 * 的候选一律不授权，证据段逐候选打印方向并明写 `cannot authorise`（真实 adverse 案例：
 * flip 16/16、dealtThroughR3 15/16 下降、p=0.00026、mechanism-flag）。
 *
 * 引用一个受测候选还不够：审计提交时按 `authorised` 候选机械派生 `openingBindings`
 * （逐 section：候选引用 / 候选 `planId` / `entries` 的 canonical JSON sha256），首改的
 * `revise_opening` 必须**同 section + 同摘要**；同 section 引用多个候选 = 绑定歧义
 * （整命令拒绝），未被审计 section 覆盖的 opening 改写不得借壳。缺 `entriesSha256` 的
 * 旧旁档只可展示、不可授权（`opening_rewrite` 一律拒绝并提示重跑探针）。flip 闸、
 * mechanism-*、targetLayer / openingSections、最终验证与 scoped verdict 各闸均未放宽。
 *
 * ## 包级候选恒不授权 opening-only 改写（P0-1）
 *
 * `candidateSource=frozen-composite-plan`（或候选自带 `frozenPlan`）的受测对象是**整份计划**
 * （opening + 局部规则的策略包），判定是包级读数；把其中一节 `entries` 复制过去只落地了
 * 包的一部分，规则与时序被静默丢弃。因此授权对象与受测对象不一致时**不授权**：
 * `openingCandidateAuthorises` 对该来源恒返回 false，`opening_rewrite` 在任何 flip / 判定词 /
 * 方向组合下都拒绝，证据段与拒绝文案都写明「包级候选，需要复合提交单位」且不打印可复制的
 * entries。包级候选的提交单位 = P1-7 的 `composite_rewrite`（原子提交 `atomicSet` + 整包
 * `candidatePlan` 绑定），只在该分支被授权；`--candidate-plan` 的测量能力保留（包级读数
 * 照旧可测、可比较）。
 *
 * ## 原子提交与整包绑定（P1-7）
 *
 * `composite_rewrite` 的审计机械派生 `candidatePlanBinding`（`sha256` / `planId` /
 * `parentPlanId` / `diffSummary`）。首改必须是一条 `atomicSet` patch：它声明合并后的
 * 内容寻址 planId（必须等于绑定的 `planId`），并回抄同一份 `candidatePlan` 绑定；
 * 服务端合并收尾后按 `computePlanId` 重算，不符即整组拒绝、工作树不动。这样「批准的候选」
 * 与「提交的计划」是同一个对象：只抄 opening 的包必然重算不出受测 planId。
 * 谱系由 reflect 的 finalize 按既有双字段口径写（`parentPlanId` = 被替换计划、
 * `derivedFromPlanId` = 合并前工作树），`patchSetId` 与整包绑定落 reflection sidecar。
 *
 * 纯函数、零 IO（装配在 `cli/run-plan-reflect.ts`；校验回调在 `cli/agent-loop.ts`）。
 */

import { canonicalJsonOf, isOpeningCandidateDigest, openingEntriesSha256Of } from "../opening-candidate.js"
import { patchOpsSha256Of } from "../plan-patch.js"
import { PLAN_MECHANISM_AXES, type PlanDiffEntry } from "../plan-diff.js"
import { parseRuleKey } from "../rule-key.js"
import type { OpeningProbeVerdict } from "../opening-probe.js"
import type { OpeningSectionName } from "../opening-outcome.js"

/**
 * 旧报告（无 canonical op 组）的证据段最多打印多少条 leaf diff。
 * 超过该上限的**旧报告**审计会拒绝 composite_rewrite（prompt 被截断 ⇒ 不可能被忠实复现）；
 * 新报告由 probe 嵌入完整 op 组（≤128 条），不依赖该上限。
 */
export const ROUTE_AUDIT_FROZEN_DIFF_CAP = 200

// ── 旗标 ─────────────────────────────────────────────────────────────

/** `--route-audit off|on`（缺省 off = 既有路径逐字节不变） */
export type RouteAuditMode = "off" | "on"

/** 严格解析：非法值抛错（不静默兜底，与既有 mode 解析同形态） */
export function parseRouteAuditMode(raw: string | undefined): RouteAuditMode {
  if (raw === undefined || raw === "" || raw === "off") return "off"
  if (raw === "on") return "on"
  throw new Error(`--route-audit 需为 off|on（缺省 off），得到：${raw}`)
}

// ── 命令 schema ──────────────────────────────────────────────────────

/** 三条审计轴（每条轴一份 verdict/summary/evidenceRefs） */
export const ROUTE_AUDIT_AXES = ["opening", "resourceAxis", "winCondition"] as const
export type RouteAuditAxisName = (typeof ROUTE_AUDIT_AXES)[number]
export type RouteAuditAxisVerdict = "keep" | "revise" | "unknown"

/** 单个轴的判定 */
export interface RouteAuditAxis {
  verdict: RouteAuditAxisVerdict
  summary: string
  evidenceRefs: string[]
}

/** 六分支（缺省语义见文件头；`composite_rewrite` 为 P1-7 新增，旧输入不会出现该值） */
export const ROUTE_AUDIT_BRANCHES = ["keep", "local_revision", "opening_rewrite", "route_switch", "full_reauthor", "composite_rewrite"] as const
export type RouteAuditBranch = (typeof ROUTE_AUDIT_BRANCHES)[number]

/** `route_audit` 命令的规范化形态（服务端保存；落 `reflect.reflection.json` 的 `routeAudit`） */
export interface RouteAuditCommand {
  opening: RouteAuditAxis
  resourceAxis: RouteAuditAxis
  winCondition: RouteAuditAxis
  branch: RouteAuditBranch
  branchEvidenceRefs: string[]
  reason: string
  /** portfolio 的 `opening_rewrite` / `full_reauthor` 必填；其余分支必须缺省 */
  targetLayer?: string
  /** `opening_rewrite` 必填（目标 section 的封闭集合） */
  openingSections?: OpeningSectionName[]
  /** `route_switch` 必填 */
  routeSwitch?: { candidateIndex: number; units: string[] }
  /** `full_reauthor` 必填（三项均非空） */
  replacementRoute?: { opening: string; resourceAxis: string; winCondition: string }
  /**
   * `opening_rewrite` 的**内容绑定**（服务端机械派生；模型不可提交该键）：
   * 逐 section 记录受权候选的引用、planId 与 entries 摘要。首改的 `revise_opening`
   * 必须同 section + 同摘要才放行；缺该键的审计（legacy）不得授权首次 opening 改写。
   */
  openingBindings?: RouteAuditOpeningBinding[]
  /**
   * `composite_rewrite` 的**整包绑定**（服务端机械派生；模型不可提交该键）：
   * 受测候选的 sha256 / planId / parentPlanId / diffSummary。首改的 `atomicSet` 必须
   * 声明同一 planId 并回抄同一份 `candidatePlan` 绑定（P1-7）。
   */
  candidatePlanBinding?: RouteAuditCandidatePlanBinding
}

const AXIS_KEYS: readonly string[] = ["verdict", "summary", "evidenceRefs"]
const COMMAND_KEYS: ReadonlySet<string> = new Set([
  "opening", "resourceAxis", "winCondition", "branch", "branchEvidenceRefs", "reason",
  "targetLayer", "openingSections", "routeSwitch", "replacementRoute",
])
const OPENING_SECTION_NAMES: ReadonlySet<string> = new Set(["chooseActive", "mulligan", "reroll"])
const ROUTE_SWITCH_UNIT_RE = /^(opening|fallback|rules|phase:.+|intent:.+)$/

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * 纯函数：候选是否**包级**（`--candidate-plan` 的冻结复合计划）。来源字段缺失时以
 * 候选自带的 `frozenPlan` 为准——只看报告顶层字段会让旧/手改旁档漏判。
 */
export function openingCandidateIsBundleLevel(candidate: RouteAuditOpeningCandidate): boolean {
  return candidate.candidateSource === "frozen-composite-plan" || candidate.frozenPlan !== undefined
}

/**
 * 纯函数：一个 opening 候选是否满足 `opening_rewrite` 的**授权三分条件**
 * （flip 闸通过 + mechanism-shift/flag + 方向利好候选）。方向缺失/不可判 = 不授权。
 *
 * **包级候选恒不授权**：整包受测、单节复制不是同一个对象（见文件头 P0-1）。
 */
export function openingCandidateAuthorises(candidate: RouteAuditOpeningCandidate): boolean {
  if (openingCandidateIsBundleLevel(candidate)) return false
  const mechanism = candidate.verdict === "mechanism-shift" || candidate.verdict === "mechanism-flag"
  return candidate.flipPassed && mechanism && candidate.favourableToCandidate === true
}

/**
 * 纯函数：候选方向的人类可读标签（证据段与拒绝文案共用）
 */
export function openingCandidateDirectionOf(candidate: RouteAuditOpeningCandidate): string {
  if (candidate.favourableToCandidate === true) return "direction favourable to the candidate"
  if (candidate.favourableToCandidate === false) return "direction ADVERSE to the candidate (favourableToCandidate=false)"
  return "direction unreadable/legacy (favourableToCandidate missing)"
}

/** opening 之外的**实质机制轴**（只改这些轴之一才算「整包」而不只是 opening；词表 = plan-diff） */
const COMPOSITE_NON_OPENING_AXES: ReadonlySet<string> = new Set(PLAN_MECHANISM_AXES.filter((axis) => axis !== "opening"))

/**
 * 纯函数：冻结复合包的叶级 diff 是否含**opening 之外的实质轴**改动。
 *
 * 只改 opening 的冻结计划不是「复合包」——那正是 `opening_rewrite` 的对象（虽然包级候选
 * 在 opening_rewrite 里恒不授权，因为受测对象是整包）；判定只看汇总里是否出现实质轴键
 * （`rules` / `phases` / `selectCard` / `values` / `budget` / `fallback`）。元数据键
 * （planId / createdAt / predictions / sampling / author / context）不算实质改动。
 */
export function compositeCandidateHasSubstantivePackage(candidate: RouteAuditOpeningCandidate): boolean {
  const summary = candidate.frozenPlan?.diffSummary
  if (summary === undefined) return false
  return Object.entries(summary).some(([key, count]) => COMPOSITE_NON_OPENING_AXES.has(key) && typeof count === "number" && count > 0)
}

/**
 * 纯函数：`composite_rewrite` 的**整包绑定**（审计机械派生，不是模型输入）。
 * 字段与 `atomicSet.candidatePlan` 一一对应，模型必须原样回抄（首改闸逐字段比对）。
 */
export interface RouteAuditCandidatePlanBinding {
  /** 受测候选计划文件原文 sha256（完整 plan hash） */
  sha256: string
  /** 受测候选计划的内容寻址 planId（合并结果必须重算出同一个值） */
  planId: string
  /** 受测候选计划声明的父代（即被替换的计划） */
  parentPlanId: string | null
  /** 受测候选相对 base 的叶级 diff 汇总 */
  diffSummary: Readonly<Record<string, number>>
  /**
   * P1-7 服务端 payload：受测候选的 canonical ops 组（可复现时才有）。`useCandidateOps=true`
   * 时由 harness 直接应用这一组，而不是模型转录。
   */
  ops?: readonly unknown[]
  /** `ops` 的 canonical sha256（模型用它作 `atomicSet.candidateOpsSha256` 回抄） */
  opsSha256?: string
  /** 服务端 payload 的 predictions 半边（可复现时；缺省 = 候选未改 predictions） */
  predictions?: unknown
}

/** 纯函数：候选的冻结身份 → 规范化整包绑定（字段缺失/形态非法返回 null） */
export function candidatePlanBindingOf(candidate: RouteAuditOpeningCandidate): RouteAuditCandidatePlanBinding | null {
  const frozen = candidate.frozenPlan
  if (frozen === undefined) return null
  if (!isOpeningCandidateDigest(frozen.sha256)) return null
  if (typeof frozen.planId !== "string" || !/^[0-9a-f]{12}$/.test(frozen.planId)) return null
  if (!(frozen.parentPlanId === null || (typeof frozen.parentPlanId === "string" && /^[0-9a-f]{12}$/.test(frozen.parentPlanId)))) return null
  // 服务端 payload 只在报告给出**完整且自洽**的 canonical ops 时挂上：ops 非空数组 +
  // opsSha256 = 该组的 canonical 摘要。缺一不可（不猜、不补）；predictions 可选，随组携带。
  const ops = Array.isArray(frozen.ops) ? frozen.ops : undefined
  const opsSha256 = typeof frozen.opsSha256 === "string" && /^[0-9a-f]{64}$/.test(frozen.opsSha256) ? frozen.opsSha256 : undefined
  const hasOps = ops !== undefined && ops.length > 0 && opsSha256 !== undefined && patchOpsSha256Of(ops as never) === opsSha256
  return {
    sha256: frozen.sha256,
    planId: frozen.planId,
    parentPlanId: frozen.parentPlanId,
    diffSummary: frozen.diffSummary,
    ...(hasOps ? { ops } : {}),
    ...(hasOps ? { opsSha256 } : {}),
    ...(hasOps && frozen.predictions !== undefined ? { predictions: frozen.predictions } : {}),
  }
}

/**
 * 纯函数：包级候选是否满足 `composite_rewrite` 的**授权条件**（与 opening_rewrite 同一套
 * flip / mechanism / 方向三分 + 整包实质轴 + 可派生的整包绑定）。
 */
export function compositeCandidateAuthorises(candidate: RouteAuditOpeningCandidate): boolean {
  if (!openingCandidateIsBundleLevel(candidate)) return false
  const mechanism = candidate.verdict === "mechanism-shift" || candidate.verdict === "mechanism-flag"
  return candidate.flipPassed
    && mechanism
    && candidate.favourableToCandidate === true
    && compositeCandidateHasSubstantivePackage(candidate)
    && candidatePlanBindingOf(candidate) !== null
}

/**
 * 纯函数：绑定记录的 canonical 形态（键序稳定 → 模型照抄时键序不同也判同）。
 * 首改闸与证据段共用这一份，避免「段里打印的」与「闸里比对的」漂移。
 */
export function candidatePlanBindingCanonicalOf(binding: {
  sha256?: unknown
  planId?: unknown
  parentPlanId?: unknown
  diffSummary?: unknown
}): string {
  const diff = isRecord(binding.diffSummary) ? binding.diffSummary : {}
  const summary: Record<string, number> = {}
  for (const [key, value] of Object.entries(diff)) {
    if (typeof value === "number" && Number.isFinite(value)) summary[key] = value
  }
  return canonicalJsonOf({
    sha256: typeof binding.sha256 === "string" ? binding.sha256 : null,
    planId: typeof binding.planId === "string" ? binding.planId : null,
    parentPlanId: binding.parentPlanId === null || typeof binding.parentPlanId === "string" ? binding.parentPlanId : null,
    diffSummary: summary,
  })
}

/** 叶级 diff 汇总的稳定短形态（键按字典序；空/缺省 = 明确记为未记录） */
function formatDiffSummaryOf(diffSummary: Readonly<Record<string, number>> | undefined): string {
  const entries = Object.entries(diffSummary ?? {})
    .filter(([, n]) => typeof n === "number" && Number.isFinite(n))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  if (entries.length === 0) return "no leaf diff recorded"
  return entries.map(([key, n]) => `${key}=${n}`).join("/")
}

/**
 * 纯函数：包级候选身份的短摘要（证据段与拒绝文案共用同一句）。
 * 缺 `frozenPlan` 时回落到候选自己的 planId——隐藏来源字段的手改旁档同样读得出来。
 */
export function bundleLevelDetailOf(candidate: RouteAuditOpeningCandidate): string {
  const frozen = candidate.frozenPlan
  const planId = frozen?.planId ?? candidate.planId ?? "n/a"
  const sha = frozen?.sha256 !== undefined ? `, sha256=${frozen.sha256}` : ""
  return `frozen composite plan planId=${planId}${sha}, diffSummary ${formatDiffSummaryOf(frozen?.diffSummary)}`
}

// ── 证据引用（闭集 + 解析）────────────────────────────────────────────

/** stat 指标词表（与 `# Route audit evidence` 段打印的读数同源） */
export const ROUTE_AUDIT_STAT_METRICS = ["coverage", "fallback", "thenMiss", "budget", "declareEnd", "winRate", "rounds"] as const
export type RouteAuditStatMetric = (typeof ROUTE_AUDIT_STAT_METRICS)[number]

/** 证据引用的五种形态 */
export type RouteAuditRef =
  | { kind: "rule"; raw: string; ruleRef: string }
  | { kind: "stat"; raw: string; group: string; metric: RouteAuditStatMetric }
  | { kind: "opening"; raw: string; group: string; candidateLabel: string }
  | { kind: "anchor"; raw: string; group: string; list: "killMath" | "comboLines"; index: number }
  | { kind: "alternate"; raw: string; candidateIndex: number }

const STAT_REF_RE = new RegExp(`^stat:(.+):(${ROUTE_AUDIT_STAT_METRICS.join("|")})$`)
const OPENING_REF_RE = /^opening:([^:]+):(.+)$/
const ANCHOR_REF_RE = /^anchor:(.+):(killMath|comboLines)\[(\d+)\]$/
const ALTERNATE_REF_RE = /^alternate:(\d+)$/

/** 纯函数：解析一条证据引用（未知形态返回 null） */
export function parseRouteAuditRef(raw: string): RouteAuditRef | null {
  if (typeof raw !== "string" || raw.length === 0) return null
  if (raw.startsWith("rule:")) return { kind: "rule", raw, ruleRef: raw.slice("rule:".length) }
  const stat = STAT_REF_RE.exec(raw)
  if (stat) return { kind: "stat", raw, group: stat[1], metric: stat[2] as RouteAuditStatMetric }
  const anchor = ANCHOR_REF_RE.exec(raw)
  if (anchor) {
    return { kind: "anchor", raw, group: anchor[1], list: anchor[2] as "killMath" | "comboLines", index: Number(anchor[3]) }
  }
  const alternate = ALTERNATE_REF_RE.exec(raw)
  if (alternate) return { kind: "alternate", raw, candidateIndex: Number(alternate[1]) }
  const opening = OPENING_REF_RE.exec(raw)
  if (opening) return { kind: "opening", raw, group: opening[1], candidateLabel: opening[2] }
  return null
}

/** 候选来源（与 `OpeningProbeReport.candidateSource` 同词表；缺省 = 机械枚举） */
export type RouteAuditOpeningCandidateSource = "mechanical-enumeration" | "prereg-override" | "frozen-composite-plan"

/**
 * 包级候选的冻结身份摘要（只取证据段与拒绝文案需要的字段；完整 diff 留在报告里）。
 * 它说明受测对象是整份计划，也是「这不该走 opening-only 改写」的机器可读凭据。
 */
export interface RouteAuditFrozenPlanSummary {
  /** 冻结候选计划声明的 planId（内容寻址） */
  planId: string
  /** 候选计划文件原文 sha256 */
  sha256: string
  /**
   * 候选计划声明的父代（被替换计划）。旧旁档/手改报告缺该键 ⇒ 复合分支拒绝
   * （没有父代就无法把「被替换计划」写进绑定；不猜测）。
   */
  parentPlanId?: string | null
  /** 叶级 diff 汇总（键 → 叶数，如 `{opening: 23, rules: 314}`） */
  diffSummary: Readonly<Record<string, number>>
  /**
   * 叶级 diff 明细（D3）：`--candidate-plan` 报告自带 `frozenPlan.diff`；旧报告/手改旁档缺该键
   * ⇒ 不打印明细（旧 prompt 逐字节不变）。复合提交要求模型把整包复现出来，只有摘要不足以
   * 指导 op 组，故把明细（有界）注入证据段。
   */
  diff?: readonly PlanDiffEntry[]
  /**
   * D3：D1 派生的 canonical 原子 op 组（可复现时）。prompt 用它作为复现对象（完整、≤128 条），
   * 不再依赖可能被截断的 leaf diff。
   */
  ops?: readonly unknown[]
  /** 不可复现的阻塞项（与 ops 互斥）；存在即不可能被一条 atomicSet 提交 */
  opsBlockers?: readonly string[]
  /** true/false = 报告已机械判定可复现性；缺省 = 旧报告/未知 */
  atomicExpressible?: boolean
  /** D3/P1-7：`ops` 组的 canonical sha256（`patchOpsSha256Of`）；缺省 = 旧报告/无 ops */
  opsSha256?: string
  /** 受测候选的 predictions payload（服务端 payload 模式一并应用；缺省 = 候选未改 predictions） */
  predictions?: unknown
}

/** 证据集合里的一个 opening 候选（授权判据 = 来源 + flip 闸 + 判定词 + **方向** + 内容绑定） */
export interface RouteAuditOpeningCandidate {
  label: string
  section: OpeningSectionName
  verdict: OpeningProbeVerdict
  /** flip 闸是否通过（`mehanism-*` 的**前置**条件） */
  flipPassed: boolean
  /**
   * 候选来源。`frozen-composite-plan` = `--candidate-plan` 的整包候选：判定是包级读数，
   * **恒不授权** `opening_rewrite`；缺省 = 旧旁档（按单字段机械候选处理）。
   */
  candidateSource?: RouteAuditOpeningCandidateSource
  /** 包级候选的冻结身份摘要（缺省 = 单字段候选） */
  frozenPlan?: RouteAuditFrozenPlanSummary
  /**
   * 主端点均值方向是否**利好候选**（报告 `favourableToCandidate`）。
   * 授权要求 `=== true`：`false` = 反向（adverse，机制读数对候选不利）；`null` / 缺省 =
   * 方向不可判（零均值、端点缺读数或旧旁档）——两者都**不得**授权 `opening_rewrite`。
   */
  favourableToCandidate?: boolean | null
  /** 候选计划的 planId（报告已有的溯源字段；旧旁档可能缺省） */
  planId?: string
  /**
   * `sha256(canonical JSON(entries))`：**受测候选内容**的摘要。
   * 缺省 = 旧旁档（只可展示，不可走严格授权：`opening_rewrite` 一律拒绝）。
   */
  entriesSha256?: string
  /** 受测的整节替换内容（段文本据此打印可复制的精确条目；缺省 = 旧旁档） */
  entries?: readonly unknown[]
}

/**
 * 一条 `opening_rewrite` 的内容绑定（**服务端机械派生**，不是模型输入）：
 * 审计提交时就把「哪个 section 由哪个受测候选授权」钉死，首改闸逐 section 比对摘要。
 */
export interface RouteAuditOpeningBinding {
  section: OpeningSectionName
  /** 受权候选的引用形态 `opening:<group>:<label>` */
  candidateRef: string
  /** 候选计划 planId（溯源；旧旁档缺省为 null） */
  planId: string | null
  /** 候选 entries 的 canonical JSON 摘要（首改必须逐字段复现） */
  entriesSha256: string
}

/** 一个证据组的可用 stat 指标 */
export interface RouteAuditStatGroup {
  label: string
  /** 该组**本轮确实有读数**的指标（缺读数的指标不可引用） */
  metrics: readonly RouteAuditStatMetric[]
  /** 该组 opening-probe 里实际存在的候选（仅合法旁档；portfolio 错层组为空） */
  openingCandidates: readonly RouteAuditOpeningCandidate[]
  /**
   * portfolio 下该组的**生效层**（`general` / `single:<label>`；来自按层装载的 opening-probe
   * 期望，单树恒缺省）。opening_rewrite 的 cited 候选必须来自 `targetLayer` 这一层：
   * 没有层归属的组（单树）不参与层比对，portfolio 下缺层 ⇒ 不能授权任何 opening_rewrite。
   */
  layer?: string
}

/**
 * 本轮**实际装载**的证据集合（构造点在 run-plan-reflect；本结构只读）。
 * 校验时只认这里的引用——不存在 / 跨组 / 错层的引用一律拒绝。
 */
export interface RouteAuditEvidence {
  /** portfolio 模式 = true（禁止 route_switch、要求 targetLayer） */
  portfolio: boolean
  groups: readonly RouteAuditStatGroup[]
  /**
   * 本轮 hit / thenMiss / budget / oracle 证据里出现的规则键（canonical，含层前缀），
   * **并入本项目零命中告警键**（zero-hit warning）：那批规则同样在 scoped verdict 必填域里，
   * 若不可引用，模型就无法用本轮最硬的缺陷证据（死规则）论证分支。两者都由
   * run-plan-reflect 同轮机械派生，并入不改变"只有本轮真实证据键可引用"的口径。
   */
  ruleRefs: ReadonlySet<string>
  /** 锚点断言引用（`anchor:<group>:killMath[i]` 等；单树模式才有） */
  anchorRefs: ReadonlySet<string>
  /** alternates 旁档候选（null = 本 run 无旁档 ⇒ alternate 引用一律非法） */
  alternates: readonly { index: number; chosen: boolean }[] | null
  /** portfolio 的合法层（"general" / "single:<label>"）；单树 = null */
  layers: readonly string[] | null
  /**
   * 本 run 的**基线（被替换）计划** planId（单树）：复合提交的 `candidatePlanBinding.parentPlanId`
   * 必须等于它（binding 的父代 = 被替换计划）。缺省 = 本轮未提供基线 ⇒ 复合分支不授权
   * （不猜测）；其它分支不读该键。
   */
  basePlanId?: string
  /**
   * portfolio 的逐层基线 planId（键 = `general` / `single:<label>`；同样只服务复合提交的
   * parent 校验）。缺该层 ⇒ 该层无法核对父代 ⇒ 复合分支不授权。
   */
  layerBasePlanIds?: Readonly<Record<string, string>>
  /**
   * 本 run 基线计划的**内容寻址** planId（`computePlanId(loadedBase)`；D4）。
   * 复合提交的 parent 核对照样只用声明值，但"被替换计划"的身份必须与内容一致：
   * 声明值 ≠ 内容寻址值 ⇒ 基线产物已失配（旧归档/手改），复合分支在任何改动前拒绝。
   * 其它分支不读该键。
   */
  basePlanIdComputed?: string
  /** portfolio 的逐层内容寻址基线 planId（D4；键 = `general` / `single:<label>`） */
  layerBasePlanIdComputed?: Readonly<Record<string, string>>
}

function refExists(ref: RouteAuditRef, evidence: RouteAuditEvidence): string | null {
  if (ref.kind === "rule") {
    if (evidence.ruleRefs.has(ref.ruleRef)) return null
    return `rule ref "${ref.raw}" does not appear in this round's evidence (hit / thenMiss / budget / zero-hit-warning or decision-point rule keys only)`
  }
  if (ref.kind === "stat") {
    const group = evidence.groups.find((g) => g.label === ref.group)
    if (group === undefined) {
      return `stat ref "${ref.raw}" names opponent group "${ref.group}", which is not one of this round's evidence groups (${evidence.groups.map((g) => g.label).join(", ")})`
    }
    if (!group.metrics.includes(ref.metric)) {
      return `stat ref "${ref.raw}" reads "${ref.metric}", but that metric has no readout in group "${ref.group}" this round`
    }
    return null
  }
  if (ref.kind === "opening") {
    const group = evidence.groups.find((g) => g.label === ref.group)
    if (group === undefined) {
      return `opening ref "${ref.raw}" names opponent group "${ref.group}", which is not one of this round's evidence groups`
    }
    if (!group.openingCandidates.some((c) => c.label === ref.candidateLabel)) {
      return `opening ref "${ref.raw}" names candidate "${ref.candidateLabel}", which is not an OpeningProbeV1 candidate of group "${ref.group}" this round`
    }
    return null
  }
  if (ref.kind === "anchor") {
    if (evidence.anchorRefs.has(ref.raw)) return null
    // portfolio：锚点断言段是单树产物、本轮**未注入正文** ⇒ 即使 legacy 侧档存在也不可引用。
    if (evidence.portfolio) {
      return `anchor ref "${ref.raw}" is invalid: portfolio mode does not inject the anchor-assertion section (it is a single-tree product), so no anchor ref is citable this round`
    }
    return `anchor ref "${ref.raw}" does not appear in this round's anchor-assertion sidecar (killMath[i] / comboLines[i] indices must exist)`
  }
  // alternate
  if (evidence.alternates === null) {
    if (evidence.portfolio) {
      return `alternate ref "${ref.raw}" is invalid: portfolio mode does not inject the alternates section (route_switch is single-tree only), so no alternate ref is citable this round`
    }
    return `alternate ref "${ref.raw}" is invalid: this run has no alternates sidecar (multi-candidate authoring was not used)`
  }
  const candidate = evidence.alternates.find((c) => c.index === ref.candidateIndex)
  if (candidate === undefined) {
    return `alternate ref "${ref.raw}" names candidate ${ref.candidateIndex}, which is not in this run's alternates sidecar (${evidence.alternates.map((c) => c.index).join("/")})`
  }
  return null
}

/**
 * 纯函数：校验一组证据引用（解析 + 存在性）。返回英文 issue 列表（空 = 全部合法）。
 * opening replay 的 no-op 不是证据：`replay:` / `opening-replay:` / 含 `no-op` 的引用
 * 走点名禁令，而不是被当成"未知引用"。
 */
export function routeAuditRefIssues(refs: readonly unknown[], evidence: RouteAuditEvidence, where: string): string[] {
  const issues: string[] = []
  for (const raw of refs) {
    if (typeof raw !== "string" || raw.trim() === "") {
      issues.push(`${where}: every evidenceRef must be a non-empty string`)
      continue
    }
    const text = raw.trim()
    if (/^(replay|opening-replay):/.test(text) || /no-op/i.test(text)) {
      issues.push(`${where}: "${text}" is not route-audit evidence — the opening replay diff (including a changed 0/N no-op) only says the two trees re-decide the archived opening points the same way; it does NOT prove the current route is healthy, is NOT a strength or route-correctness result, and cannot be cited`)
      continue
    }
    const ref = parseRouteAuditRef(text)
    if (ref === null) {
      issues.push(`${where}: "${text}" is not a legal evidenceRef (expected rule:<ruleRef> / stat:<group>:<metric> / opening:<group>:<candidate label> / anchor:<group>:killMath[i] / anchor:<group>:comboLines[i] / alternate:<candidateIndex>)`)
      continue
    }
    const missing = refExists(ref, evidence)
    if (missing !== null) issues.push(`${where}: ${missing}`)
  }
  return issues
}

// ── 命令校验（五分支）────────────────────────────────────────────────

export type RouteAuditValidationResult =
  /**
   * `warnings` = 不影响分支语义、被**忽略**的惰性字段（如 non-opening_rewrite 分支带来的
   * `targetLayer` / `openingSections`）。拒绝它们只会白吃一轮（实测 A.on 三个单元各 1 轮），
   * 且这两字段在不使用它们的分支里不给任何命令授权 ⇒ 接受 + 明细回注，判决不变。
   */
  | { ok: true; audit: RouteAuditCommand; warnings?: string[] }
  | { ok: false; issues: string[] }

function axisIssues(value: unknown, name: RouteAuditAxisName, evidence: RouteAuditEvidence): { issues: string[]; axis: RouteAuditAxis | null } {
  const issues: string[] = []
  if (!isRecord(value)) return { issues: [`${name} must be an object with verdict / summary / evidenceRefs`], axis: null }
  const extra = Object.keys(value).filter((k) => !AXIS_KEYS.includes(k))
  if (extra.length > 0) issues.push(`${name} has unknown keys: ${extra.join(", ")} (allowed: verdict / summary / evidenceRefs)`)
  const verdict = value.verdict
  if (verdict !== "keep" && verdict !== "revise" && verdict !== "unknown") {
    issues.push(`${name}.verdict must be keep|revise|unknown (got ${JSON.stringify(verdict)})`)
  }
  const summary = value.summary
  if (typeof summary !== "string" || summary.trim() === "") issues.push(`${name}.summary must be a non-empty string`)
  const refs = value.evidenceRefs
  if (!Array.isArray(refs)) {
    issues.push(`${name}.evidenceRefs must be an array of evidence refs (use [] when the axis rests on no mechanical evidence)`)
  } else {
    issues.push(...routeAuditRefIssues(refs, evidence, `${name}.evidenceRefs`))
  }
  if (issues.length > 0) return { issues, axis: null }
  return {
    issues: [],
    axis: { verdict: verdict as RouteAuditAxisVerdict, summary: (summary as string).trim(), evidenceRefs: (refs as unknown[]).map((r) => String(r).trim()) },
  }
}

/** 证据类别（full_reauthor 的「≥2 个不同类别」判据；alternate 不计入） */
export function routeAuditRefCategory(ref: RouteAuditRef): "rule" | "stat" | "opening" | "anchor" | "alternate" {
  return ref.kind
}

/**
 * 纯函数：原始 `route_audit` 载荷 → 规范化命令（**严格拒绝未知键**）。
 * 证据引用逐条对照 `evidence` 校验；分支条件见文件头。
 */
export function validateRouteAuditCommand(raw: unknown, evidence: RouteAuditEvidence): RouteAuditValidationResult {
  const issues: string[] = []
  if (!isRecord(raw)) return { ok: false, issues: ["route_audit payload must be a JSON object"] }
  const extra = Object.keys(raw).filter((k) => !COMMAND_KEYS.has(k))
  if (extra.length > 0) {
    issues.push(`route_audit has unknown keys: ${extra.join(", ")} (allowed: opening / resourceAxis / winCondition / branch / branchEvidenceRefs / reason / targetLayer / openingSections / routeSwitch / replacementRoute)`)
  }
  const opening = axisIssues(raw.opening, "opening", evidence)
  const resourceAxis = axisIssues(raw.resourceAxis, "resourceAxis", evidence)
  const winCondition = axisIssues(raw.winCondition, "winCondition", evidence)
  issues.push(...opening.issues, ...resourceAxis.issues, ...winCondition.issues)

  const branch = raw.branch
  if (typeof branch !== "string" || !(ROUTE_AUDIT_BRANCHES as readonly string[]).includes(branch)) {
    issues.push(`branch must be one of ${ROUTE_AUDIT_BRANCHES.join("|")} (got ${JSON.stringify(branch)})`)
  }
  const branchRefs = raw.branchEvidenceRefs
  if (!Array.isArray(branchRefs) || branchRefs.length === 0) {
    issues.push("branchEvidenceRefs must be a non-empty array (the branch itself must be justified by cited evidence)")
  } else {
    issues.push(...routeAuditRefIssues(branchRefs, evidence, "branchEvidenceRefs"))
  }
  const reason = raw.reason
  if (typeof reason !== "string" || reason.trim() === "") issues.push("reason must be a non-empty string")
  if (issues.length > 0) return { ok: false, issues }

  // ── 分支专属字段 + 条件 ────────────────────────────────────────────
  const branchName = branch as RouteAuditBranch
  const refs = (branchRefs as unknown[]).map((r) => parseRouteAuditRef(String(r).trim())).filter((r): r is RouteAuditRef => r !== null)
  const categories = new Set(refs.map((r) => routeAuditRefCategory(r)))
  const targetLayer = raw.targetLayer
  if (targetLayer !== undefined && targetLayer !== null && typeof targetLayer !== "string") {
    issues.push("targetLayer must be a string when present")
  }
  const layer = typeof targetLayer === "string" ? targetLayer : undefined
  /**
   * 惰性字段的丢弃账：不阻断、不授权，只回注给模型（下一轮别再重复写）。
   * 2026-10-29：A.on.k1/k2/k3 与 B.on.k1/k2 各因「local_revision 带了
   * targetLayer/openingSections」被整条拒收，各白吃 1 轮；这两字段在不使用它们的
   * 分支里没有任何授权作用，拒绝只损失预算。
   * 审查 F3：单树模式下 opening_rewrite / full_reauthor 携带 targetLayer 属同一类摩擦
   * ——单树没有层，该字段同样不授予任何命令，因此一并按惰性字段处理。
   */
  const warnings: string[] = []
  /**
   * `opening_rewrite` 的内容绑定（成功路径才写；由下面的 ③ 段机械派生）。
   * 只在分支校验通过后随 audit 落盘，供首改闸逐 section 复现候选 entries。
   */
  let openingBindings: RouteAuditOpeningBinding[] | null = null
  /**
   * `composite_rewrite` 的整包绑定（成功路径才写；由分支校验机械派生）。
   * 模型不可提交该键（不在 `COMMAND_KEYS`）：它必须来自本轮装载的受测候选。
   */
  let candidatePlanBinding: RouteAuditCandidatePlanBinding | null = null
  /** 会让 targetLayer 参与语义的分支（层选择 / R2/R5 绑定校验）。 */
  const layerInUse = branchName === "opening_rewrite" || branchName === "full_reauthor" || branchName === "composite_rewrite"
  /** 层只在 portfolio 存在；单树即使分支用层也不记录（不产生任何授权）。 */
  const effectiveLayer = layerInUse && evidence.portfolio ? layer : undefined

  // targetLayer / openingSections / routeSwitch / replacementRoute 的允许面
  if (!layerInUse && layer !== undefined) {
    warnings.push(`targetLayer "${layer}" was ignored: that field only selects a portfolio layer for opening_rewrite / composite_rewrite / full_reauthor (branch=${branchName} does not use it, and no command was authorised by it)`)
  }
  if (layerInUse && !evidence.portfolio && layer !== undefined) {
    warnings.push(`targetLayer "${layer}" was ignored: this run revises a single tree, which has no layers, so the field authorised nothing (drop it next time)`)
  }
  if (branchName === "opening_rewrite" || branchName === "full_reauthor" || branchName === "composite_rewrite") {
    if (evidence.portfolio) {
      if (layer === undefined) {
        issues.push(`branch=${branchName} in portfolio mode requires targetLayer (one of: ${(evidence.layers ?? []).join(", ")})`)
      } else if (!(evidence.layers ?? []).includes(layer)) {
        issues.push(`targetLayer "${layer}" is not a declared portfolio layer (one of: ${(evidence.layers ?? []).join(", ")})`)
      }
    }
  }
  const sections = raw.openingSections
  const sectionsInUse = branchName === "opening_rewrite" || branchName === "composite_rewrite"
  if (!sectionsInUse) {
    // 惰性字段：只有 opening_rewrite / composite_rewrite 消费它（patch 首改闸按
    // audit.openingSections 比对），其它分支携带它不可能授权任何命令 ⇒ 接受 + 回注。
    if (sections !== undefined) {
      warnings.push(`openingSections ${JSON.stringify(sections)} was ignored: that field only applies to branch=opening_rewrite / composite_rewrite (branch=${branchName} does not use it, and no command was authorised by it)`)
    }
  } else {
    if (!Array.isArray(sections) || sections.length === 0) {
      issues.push(`branch=${branchName} requires openingSections (non-empty subset of chooseActive / mulligan / reroll)`)
    } else {
      for (const s of sections) {
        if (typeof s !== "string" || !OPENING_SECTION_NAMES.has(s)) issues.push(`openingSections contains an unknown section: ${JSON.stringify(s)}`)
      }
    }
  }
  const routeSwitch = raw.routeSwitch
  if (branchName !== "route_switch") {
    if (routeSwitch !== undefined) issues.push(`routeSwitch is only used by branch=route_switch`)
  }
  const replacement = raw.replacementRoute
  if (branchName !== "full_reauthor") {
    if (replacement !== undefined) issues.push(`replacementRoute is only used by branch=full_reauthor`)
  }

  // 分支条件（在字段校验之后；任何一条失败 ⇒ 整命令拒绝）
  if (branchName === "keep") {
    // keep 不需要证据，但「未知轴可以 keep」；不把 opening no-op 当健康证明已由 ref 闭集覆盖。
  } else if (branchName === "local_revision") {
    if (![...categories].some((c) => c === "rule" || c === "stat" || c === "anchor")) {
      issues.push("branch=local_revision requires at least one rule / stat / anchor evidence ref in branchEvidenceRefs (an alternate ref alone cannot justify a local rule revision)")
    }
  } else if (branchName === "opening_rewrite") {
    if (opening.axis === null || opening.axis.verdict !== "revise") {
      issues.push("branch=opening_rewrite requires opening.verdict = revise")
    }
    // 同一 ref 重复引用先去重：重复写同一受测候选不是歧义，也不该被计成两个候选。
    const authorized = [...new Map(
      refs
        .filter((r): r is Extract<RouteAuditRef, { kind: "opening" }> => r.kind === "opening")
        .map((r) => [r.raw, r] as const),
    ).values()]
    if (authorized.length === 0) {
      issues.push("branch=opening_rewrite requires at least one opening:<group>:<candidate label> ref in branchEvidenceRefs")
    }
    for (const ref of authorized) {
      const group = evidence.groups.find((g) => g.label === ref.group)
      const candidate = group?.openingCandidates.find((c) => c.label === ref.candidateLabel)
      if (candidate === undefined) continue // 存在性已在上方报过
      const mechanism = candidate.verdict === "mechanism-shift" || candidate.verdict === "mechanism-flag"
      if (openingCandidateIsBundleLevel(candidate)) {
        // 包级候选：受测对象是整份计划，复制一节 entries 只落地包的一部分（规则与时序被丢）。
        // 与 flip / 判定词 / 方向无关，恒不授权；复合提交分支待原子提交建立后单开。
        issues.push(`opening candidate "${ref.raw}" is a bundle-level candidate (${bundleLevelDetailOf(candidate)}): its verdict is a package-level readout, so it cannot authorise an opening-only rewrite — a composite change needs a composite submission unit, and copying one section out of the tested plan is not that unit`)
      } else if (!candidate.flipPassed || !mechanism) {
        issues.push(`opening candidate "${ref.raw}" cannot authorise an opening rewrite: its flip gate ${candidate.flipPassed ? "passed" : "did not pass"} and its verdict is ${candidate.verdict} (only a flip-gate-passing mechanism-shift / mechanism-flag may authorise one; no-shift / no-flip / insufficient and the L0 single-cohort profile cannot)`)
      } else if (candidate.favourableToCandidate !== true) {
        // mechanism-* 只说明端点动了，不说明**朝有利方向**动：反向或方向不可判都不授权。
        issues.push(`opening candidate "${ref.raw}" cannot authorise an opening rewrite: ${openingCandidateDirectionOf(candidate)} — mechanism-shift / mechanism-flag only say the endpoint moved; an opening rewrite additionally requires the measured direction to favour the candidate (favourableToCandidate=true), while an adverse or unreadable direction authorises nothing`)
      }
    }
    // ── R2：证据必须**绑定改写目标**（层 + 节）────────────────────────────
    // 只判「候选能授权」不够：某组某层的 chooseActive 候选不能授权另一层的 mulligan 改写。
    // 仅在前置字段（sections 词表 / targetLayer 属于已声明层）都合法时校验，避免重复报错。
    const sectionList = Array.isArray(sections) && sections.length > 0 && sections.every((s) => typeof s === "string" && OPENING_SECTION_NAMES.has(s))
      ? (sections as string[])
      : null
    const layerDeclared = !evidence.portfolio || (layer !== undefined && (evidence.layers ?? []).includes(layer))
    if (sectionList !== null && layerDeclared && authorized.length > 0) {
      /** 真能授权的候选（存在 + 过 flip 闸 + mechanism-*），带所在组与层的归属 */
      const authorising = authorized.flatMap((ref) => {
        const group = evidence.groups.find((g) => g.label === ref.group)
        const candidate = group?.openingCandidates.find((c) => c.label === ref.candidateLabel)
        if (group === undefined || candidate === undefined) return []
        if (!openingCandidateAuthorises(candidate)) return []
        return [{ raw: ref.raw, group, section: candidate.section, candidate }]
      })
      // ① 跨层：portfolio 下 cited 候选必须来自 targetLayer（缺层归属的组同样不能授权）
      if (evidence.portfolio) {
        for (const a of authorising) {
          if (a.group.layer !== layer) {
            issues.push(`opening evidence "${a.raw}" comes from group "${a.group.label}"${a.group.layer !== undefined ? ` whose effective opening layer is ${a.group.layer}` : " with no recorded effective opening layer"}, but branch=opening_rewrite rewrites targetLayer "${layer}" — a candidate only authorises the layer it was probed on`)
          }
        }
      }
      // ② 每个 openingSections 都要有**同组同 section**的授权候选（一次改写由一个组的报告授权）
      const byGroup = new Map<string, { layer: string | undefined; sections: Set<string> }>()
      for (const a of authorising) {
        if (evidence.portfolio && a.group.layer !== layer) continue
        const entry = byGroup.get(a.group.label) ?? { layer: a.group.layer, sections: new Set<string>() }
        entry.sections.add(a.section)
        byGroup.set(a.group.label, entry)
      }
      const covering = [...byGroup.entries()].filter(([, v]) => sectionList.every((s) => v.sections.has(s)))
      if (covering.length === 0) {
        const detail = [...byGroup.entries()]
          .map(([label, v]) => `${label} covers ${[...v.sections].join("/")}`)
          .join("; ")
        issues.push(`openingSections [${sectionList.join(", ")}] must be authorised by candidates of ONE group covering every listed section${evidence.portfolio ? ` on targetLayer "${layer}"` : ""} — a candidate only authorises its own section (chooseActive / mulligan / reroll); cited authorising coverage: ${detail === "" ? "none" : detail}`)
      }
      // ── R4：受权候选的**内容摘要**（同 section 唯一候选 + entries sha256）─────
      // 只判「候选能授权」还不够：模型可以引用一个受测候选、却提交**另一份** opening。
      // 因此审计提交时就把每个 section 的受测内容钉死；首改闸要求提交的 entries 摘要相等。
      // 旧旁档缺 entriesSha256 ⇒ 只可展示，不授权（不猜测内容、不放宽）。
      for (const a of authorising) {
        if (!isOpeningCandidateDigest(a.candidate.entriesSha256)) {
          issues.push(`opening candidate "${a.raw}" carries no candidate content digest (entriesSha256): a legacy OpeningProbeV1 report is readable but cannot authorise an opening rewrite — re-run plan:opening-probe so that section + entries are bound to the probed candidate`)
        }
      }
      const digestAuthorising = authorising.filter((a) =>
        isOpeningCandidateDigest(a.candidate.entriesSha256) && sectionList.includes(a.section))
      /** 覆盖全部审计 section 的组的绑定签名（同一组内逐 section 唯一候选） */
      const signatures = new Map<string, RouteAuditOpeningBinding[]>()
      for (const [label] of covering) {
        const inGroup = digestAuthorising.filter((a) => a.group.label === label)
        const perSection = new Map<string, { raw: string; candidate: RouteAuditOpeningCandidate }[]>()
        for (const a of inGroup) {
          const list = perSection.get(a.section) ?? []
          list.push({ raw: a.raw, candidate: a.candidate })
          perSection.set(a.section, list)
        }
        const bindings: RouteAuditOpeningBinding[] = []
        let complete = true
        for (const section of sectionList) {
          const list = perSection.get(section) ?? []
          if (list.length === 0) {
            complete = false
            break
          }
          // 同一 section 引用多个候选（内容不同或内容相同都算歧义）：首改无法唯一绑定。
          if (list.length > 1) {
            issues.push(`opening section "${section}" is authorised by ${list.length} candidates of group "${label}" (${list.map((x) => `"${x.raw}"`).join(", ")}) — cite exactly one candidate per section: the first revise_opening must reproduce one tested candidate's entries, and an ambiguous binding authorises nothing`)
            complete = false
            break
          }
          const chosen = list[0] as { raw: string; candidate: RouteAuditOpeningCandidate }
          bindings.push({
            section: section as OpeningSectionName,
            candidateRef: chosen.raw,
            planId: typeof chosen.candidate.planId === "string" ? chosen.candidate.planId : null,
            entriesSha256: chosen.candidate.entriesSha256 as string,
          })
        }
        if (!complete) continue
        const signature = JSON.stringify(bindings)
        if (!signatures.has(signature)) signatures.set(signature, bindings)
      }
      if (signatures.size > 1) {
        const detail = [...signatures.keys()].map((key) => (JSON.parse(key) as RouteAuditOpeningBinding[])
          .map((b) => `${b.section}=${b.candidateRef}`).join("/")).join(" vs ")
        issues.push(`opening_rewrite content binding is ambiguous: more than one evidence group covers every audited section with different tested candidates (${detail}) — cite the candidates of a single group so the first revise_opening binds to exactly one tested content`)
      } else if (signatures.size === 1) {
        openingBindings = [...signatures.values()][0] as RouteAuditOpeningBinding[]
      }
    }
  } else if (branchName === "composite_rewrite") {
    // ── R5（P1-7）：整包候选 + 完整受测身份 + 整包绑定 ─────────────────────
    // 一个审计只绑定**一个**包级候选：整包提交的核对对象必须是单一受测计划。
    if (opening.axis === null || opening.axis.verdict !== "revise") {
      issues.push("branch=composite_rewrite requires opening.verdict = revise (the tested package changes the opening route)")
    }
    const cited = [...new Map(
      refs
        .filter((r): r is Extract<RouteAuditRef, { kind: "opening" }> => r.kind === "opening")
        .map((r) => [r.raw, r] as const),
    ).values()]
    if (cited.length === 0) {
      issues.push("branch=composite_rewrite requires exactly one opening:<group>:<candidate label> ref naming the bundle-level tested candidate (the whole-package binding is derived from that candidate)")
    } else if (cited.length > 1) {
      issues.push(`branch=composite_rewrite commits to ONE tested package: cite exactly one bundle-level candidate, got ${cited.length} (${cited.map((r) => `"${r.raw}"`).join(", ")}) — two candidates make the whole-package binding ambiguous, and an ambiguous binding authorises nothing`)
    }
    const sectionList = Array.isArray(sections) && sections.length > 0 && sections.every((s) => typeof s === "string" && OPENING_SECTION_NAMES.has(s))
      ? (sections as string[])
      : null
    const layerDeclared = !evidence.portfolio || (layer !== undefined && (evidence.layers ?? []).includes(layer))
    if (cited.length === 1) {
      const ref = cited[0] as Extract<RouteAuditRef, { kind: "opening" }>
      const group = evidence.groups.find((g) => g.label === ref.group)
      const candidate = group?.openingCandidates.find((c) => c.label === ref.candidateLabel)
      // 存在性 / 错层 / 未知组已由上面的 ref 闭集报过；这里只判包级授权条件。
      if (group !== undefined && candidate !== undefined) {
        const mechanism = candidate.verdict === "mechanism-shift" || candidate.verdict === "mechanism-flag"
        if (!openingCandidateIsBundleLevel(candidate)) {
          issues.push(`opening candidate "${ref.raw}" is a single-field candidate, but branch=composite_rewrite binds to a whole tested package (--candidate-plan): a single-field candidate only ever authorises opening_rewrite, and a package commit can never be derived from one opening field`)
        } else {
          if (candidate.frozenPlan?.atomicExpressible === false) {
            const why = (candidate.frozenPlan.opsBlockers ?? []).join("; ") || "no atomic op group exists"
            issues.push(`bundle-level candidate "${ref.raw}" is not atomic-expressible (${why}) — no single atomicSet can reproduce its planId, so composite_rewrite cannot commit it; re-freeze a candidate that the patch protocol can express`)
          }
          // 旧报告（无 canonical op 组）且 diff 超出 prompt 上限 ⇒ 证据必被截断，不允许授权复合提交。
          if (candidate.frozenPlan?.atomicExpressible === undefined
            && (candidate.frozenPlan?.diff?.length ?? 0) > ROUTE_AUDIT_FROZEN_DIFF_CAP) {
            issues.push(`bundle-level candidate "${ref.raw}" comes from a legacy report whose frozen diff has ${candidate.frozenPlan?.diff?.length ?? 0} leaves, above the prompt cap ${ROUTE_AUDIT_FROZEN_DIFF_CAP}, and carries no canonical op group — the prompt would be truncated, so the package cannot be faithfully reproduced; re-run plan:opening-probe with the current CLI (it embeds the canonical atomic op group)`)
          }
          if (!candidate.flipPassed || !mechanism) {
            issues.push(`bundle-level candidate "${ref.raw}" cannot authorise a composite rewrite: its flip gate ${candidate.flipPassed ? "passed" : "did not pass"} and its verdict is ${candidate.verdict} (only a flip-gate-passing mechanism-shift / mechanism-flag package may; the package verdict is still a mechanism readout, not a strength result)`)
          }
          if (candidate.favourableToCandidate !== true) {
            issues.push(`bundle-level candidate "${ref.raw}" cannot authorise a composite rewrite: ${openingCandidateDirectionOf(candidate)} — the measured direction must favour the candidate (favourableToCandidate=true); an adverse or unreadable direction authorises nothing`)
          }
          if (!compositeCandidateHasSubstantivePackage(candidate)) {
            issues.push(`bundle-level candidate "${ref.raw}" has no opening-external substantive axis in its tested diff (${formatDiffSummaryOf(candidate.frozenPlan?.diffSummary)}): a package whose tested diff changes only the opening is not a composite package, and copying an opening section is not a package commit`)
          }
          const binding = candidatePlanBindingOf(candidate)
          if (binding === null) {
            issues.push(`bundle-level candidate "${ref.raw}" carries no complete frozen identity (${bundleLevelDetailOf(candidate)}): composite_rewrite requires sha256 + content-addressed planId + parentPlanId + diffSummary — a report without them is readable but cannot bind a package commit (re-run plan:opening-probe)`)
          } else {
            candidatePlanBinding = binding
            // 复核 M2：binding 的父代必须 = 本层被替换计划（commit 侧还要按合并前工作树再核一次）。
            // 没有记录基线 ⇒ 无法核对 ⇒ 不授权（不猜测）。
            const expectedParent = evidence.portfolio
              ? (layerDeclared && layer !== undefined ? evidence.layerBasePlanIds?.[layer] : undefined)
              : evidence.basePlanId
            if (expectedParent === undefined) {
              issues.push(`bundle-level candidate "${ref.raw}": this round's evidence carries no base planId for ${evidence.portfolio ? (layer !== undefined ? `targetLayer "${layer}"` : "the portfolio target layer") : "the single tree"}, so the binding's parentPlanId cannot be checked against the replaced plan — a composite commit must descend from the tree it replaces, and an unverifiable parent authorises nothing`)
            } else if (binding.parentPlanId !== expectedParent) {
              issues.push(`bundle-level candidate "${ref.raw}" declares parentPlanId ${JSON.stringify(binding.parentPlanId)}, but the replaced plan (${evidence.portfolio ? `targetLayer "${layer}"` : "this run's base tree"}) is ${expectedParent} — a composite commit must descend from the tree it replaces; a different parent is a different package and authorises nothing`)
            }
            // D4（P1-7 复核）：父代核对拿的是**声明** planId；被替换计划本身必须与内容一致。
            // B8 只 warning，若这里不拦，一个失配的旧归档会让"父代核对"空转（声明 A 实际内容 B）。
            const expectedParentComputed = evidence.portfolio
              ? (layerDeclared && layer !== undefined ? evidence.layerBasePlanIdComputed?.[layer] : undefined)
              : evidence.basePlanIdComputed
            if (expectedParent !== undefined && expectedParentComputed === undefined) {
              issues.push(`bundle-level candidate "${ref.raw}": this round's evidence carries no computed (content-addressed) base planId for ${evidence.portfolio ? (layer !== undefined ? `targetLayer "${layer}"` : "the portfolio target layer") : "the single tree"} — the replaced tree's content identity cannot be verified, so the package's parent claim is unverifiable and authorises nothing`)
            } else if (expectedParent !== undefined && expectedParentComputed !== expectedParent) {
              issues.push(`bundle-level candidate "${ref.raw}": the loaded base declares planId ${expectedParent} but its content-addressed id is ${expectedParentComputed} — the base artifact drifted from its declared identity (plan:validate only warns about this, B8). A composite commit must descend from the tree it replaces, so re-publish/re-address the base (only the planId field; content unchanged) and re-freeze the candidate before auditing; nothing was authorised`)
            }
          }
          if (evidence.portfolio && layerDeclared && group.layer !== layer) {
            issues.push(`bundle-level candidate "${ref.raw}" comes from group "${group.label}"${group.layer !== undefined ? ` whose effective opening layer is ${group.layer}` : " with no recorded effective opening layer"}, but branch=composite_rewrite commits targetLayer "${layer}" — a package only authorises the layer it was probed on`)
          }
          if (sectionList !== null && !sectionList.includes(candidate.section)) {
            issues.push(`openingSections [${sectionList.join(", ")}] must include the probed section "${candidate.section}" of the tested package: the package commit replaces that opening section as part of the whole-package diff`)
          }
        }
      }
    }
  } else if (branchName === "route_switch") {
    if (evidence.portfolio) {
      issues.push("branch=route_switch is not supported in portfolio mode (single-tree alternates only); use local_revision / opening_rewrite (or full_reauthor with targetLayer=general) instead")
    }
    if (!isRecord(routeSwitch)) {
      issues.push("branch=route_switch requires routeSwitch {candidateIndex, units}")
    } else {
      const extraSwitch = Object.keys(routeSwitch).filter((k) => k !== "candidateIndex" && k !== "units")
      if (extraSwitch.length > 0) issues.push(`routeSwitch has unknown keys: ${extraSwitch.join(", ")} (allowed: candidateIndex / units)`)
      const candidateIndex = routeSwitch.candidateIndex
      const units = routeSwitch.units
      const candidate = typeof candidateIndex === "number" && evidence.alternates !== null
        ? evidence.alternates.find((c) => c.index === candidateIndex)
        : undefined
      if (typeof candidateIndex !== "number" || !Number.isInteger(candidateIndex)) {
        issues.push("routeSwitch.candidateIndex must be an integer")
      } else if (evidence.alternates === null) {
        issues.push("branch=route_switch requires an alternates sidecar (multi-candidate authoring); this run has none")
      } else if (candidate === undefined) {
        issues.push(`routeSwitch.candidateIndex ${candidateIndex} is not in this run's alternates sidecar (${evidence.alternates.map((c) => c.index).join("/")})`)
      } else if (candidate.chosen) {
        issues.push(`routeSwitch.candidateIndex ${candidateIndex} is the tree already adopted by this run (chosenIndex) — pick another candidate to switch routes`)
      }
      if (!Array.isArray(units) || units.length === 0) {
        issues.push("routeSwitch.units must be a non-empty array")
      } else {
        for (const u of units) {
          if (typeof u !== "string" || !ROUTE_SWITCH_UNIT_RE.test(u)) issues.push(`routeSwitch.units contains an invalid unit: ${JSON.stringify(u)} (opening / fallback / rules / phase:<phaseId> / intent:<intentId>)`)
        }
        if (!units.some((u) => typeof u === "string" && (u === "rules" || u === "fallback" || u.startsWith("phase:")))) {
          issues.push("branch=route_switch requires units to include at least one of rules / phase:<phaseId> / fallback — an opening-only change is the smaller opening_rewrite branch, not a route switch")
        }
      }
      if (typeof candidateIndex === "number") {
        const cited = refs.some((r) => r.kind === "alternate" && r.candidateIndex === candidateIndex)
        if (!cited) issues.push(`branchEvidenceRefs must cite alternate:${candidateIndex} (the candidate this route switch grafts from)`)
      }
    }
    if (!refs.some((r) => r.kind !== "alternate")) {
      issues.push("branch=route_switch requires at least one non-alternate evidence ref describing the current route's defect (an alternate ref alone is not a defect signal)")
    }
  } else if (branchName === "full_reauthor") {
    if (winCondition.axis === null || winCondition.axis.verdict !== "revise") {
      issues.push("branch=full_reauthor requires winCondition.verdict = revise")
    }
    const evidenceCategories = new Set([...categories].filter((c) => c !== "alternate"))
    if (evidenceCategories.size < 2) {
      issues.push(`branch=full_reauthor requires branchEvidenceRefs spanning at least two different evidence categories (alternate excluded); got ${[...evidenceCategories].join(", ") || "none"}`)
    }
    if (!isRecord(replacement)) {
      issues.push("branch=full_reauthor requires replacementRoute {opening, resourceAxis, winCondition}")
    } else {
      const extraRepl = Object.keys(replacement).filter((k) => k !== "opening" && k !== "resourceAxis" && k !== "winCondition")
      if (extraRepl.length > 0) issues.push(`replacementRoute has unknown keys: ${extraRepl.join(", ")} (allowed: opening / resourceAxis / winCondition)`)
      for (const key of ["opening", "resourceAxis", "winCondition"] as const) {
        if (typeof replacement[key] !== "string" || (replacement[key] as string).trim() === "") {
          issues.push(`replacementRoute.${key} must be a non-empty string (a full re-author must name the replacement route on every axis)`)
        }
      }
    }
    if (evidence.portfolio && layer !== undefined && layer !== "general") {
      issues.push(`branch=full_reauthor in portfolio mode accepts targetLayer=general only (a Single full rewrite is not expressible in v1 and must not be written into General); got "${layer}"`)
    }
  }

  if (issues.length > 0) return { ok: false, issues }

  const audit: RouteAuditCommand = {
    opening: opening.axis!,
    resourceAxis: resourceAxis.axis!,
    winCondition: winCondition.axis!,
    branch: branchName,
    branchEvidenceRefs: (branchRefs as unknown[]).map((r) => String(r).trim()),
    reason: (reason as string).trim(),
  }
  // 惰性 targetLayer 不进 audit：否则 formatRouteAuditSummary 会把它印成"本次审计的层"，
  // 而该分支从不消费它（假读数）。
  if (effectiveLayer !== undefined) audit.targetLayer = effectiveLayer
  if (branchName === "opening_rewrite") {
    audit.openingSections = (sections as string[]).slice() as OpeningSectionName[]
    if (openingBindings !== null) audit.openingBindings = openingBindings
  }
  if (branchName === "composite_rewrite") {
    audit.openingSections = (sections as string[]).slice() as OpeningSectionName[]
    if (candidatePlanBinding !== null) audit.candidatePlanBinding = candidatePlanBinding
  }
  if (branchName === "route_switch" && isRecord(routeSwitch)) {
    audit.routeSwitch = {
      candidateIndex: routeSwitch.candidateIndex as number,
      units: (routeSwitch.units as string[]).slice(),
    }
  }
  if (branchName === "full_reauthor" && isRecord(replacement)) {
    audit.replacementRoute = {
      opening: (replacement.opening as string).trim(),
      resourceAxis: (replacement.resourceAxis as string).trim(),
      winCondition: (replacement.winCondition as string).trim(),
    }
  }
  return warnings.length > 0 ? { ok: true, audit, warnings } : { ok: true, audit }
}

// ── 后续命令的一致性闸（工作树修改之前调用）──────────────────────────

/** 运行时审计状态（服务端保存；`audit` = null 表示还没提交过） */
export interface RouteAuditRuntimeState {
  audit: RouteAuditCommand | null
  /** 首个工作树修改（patch 合并 / 换轴嫁接 / 全量稿被采纳）是否已发生 */
  firstChangeDone: boolean
  /**
   * P1-7 复核 2（exact-package）：本 run 是否已接受过一次 `useCandidateOps` 原子提交。
   * 接受后受测树即最终树：后续只允许 **bare final**（任何 patch / switch_route / draft /
   * 全量 final 都拒绝）；要再改必须新开预注册。
   */
  exactPackageAccepted?: boolean
}

/**
 * patch op 的审计可见面（`route-audit.ts` 只关心命令面：op / ruleRef / section / layer / entries）。
 * `entries` 是 `revise_opening` 的整节替换内容——首改闸据此复现受测候选的内容摘要；
 * `ruleRef` 只在 portfolio 复合分支用来判断整组 op 的层归属。
 */
export interface RouteAuditPatchOpView {
  op: string
  ruleRef?: string
  section?: string
  layer?: string
  entries?: unknown
}

/**
 * `atomicSet` 的审计可见面（P1-7；首改闸只读这几个字段）。
 * 形状校验归 `plan-patch.ts` 的 `parsePlanPatchAtomicSet`，这里只判「绑定是否等于审计派生的
 * 整包绑定」与「声明 planId 是否等于绑定 planId」。
 */
export interface RouteAuditAtomicSetView {
  planId?: unknown
  candidatePlan?: {
    sha256?: unknown
    planId?: unknown
    parentPlanId?: unknown
    diffSummary?: unknown
  }
  /** P1-7 服务端候选 payload 模式：true ⇒ 不得传 ops，由 harness 应用审计候选的 ops/predictions */
  useCandidateOps?: unknown
  /** useCandidateOps 时模型回抄的 canonical ops 摘要 */
  candidateOpsSha256?: unknown
}

/** 一条待执行命令的抽象（与具体 CLI 无关，便于单测） */
export type RouteAuditAttempt =
  | {
    kind: "patch"
    ops: readonly RouteAuditPatchOpView[]
    atomicSet?: RouteAuditAtomicSetView
    /** 本命令实际待执行 ops 的 canonical sha256（`patchOpsSha256Of`；服务端 payload 模式核对此值） */
    opsSha256?: string
    /** 本命令携带的 predictions（服务端 payload 模式必须缺席或等于审计值） */
    predictions?: unknown
  }
  | { kind: "switch_route"; candidateIndex: number; units: readonly string[] }
  | { kind: "full_final"; portfolio: boolean; targetLayer?: string }
  | { kind: "bare_final" }

/**
 * 纯函数：`plan:reflect` 解析出的 patch ops（+ 可选 `atomicSet`）→ 审计可见面。
 * 反射侧只经此函数构造 patch 尝试，避免「闸看不到 entries / 看不到原子提交绑定」的空绑定。
 */
export function routeAuditPatchAttemptOf(
  ops: readonly { op: unknown; ruleRef?: unknown; section?: unknown; layer?: unknown; entries?: unknown }[],
  atomicSet?: RouteAuditAtomicSetView,
  predictions?: unknown,
): Extract<RouteAuditAttempt, { kind: "patch" }> {
  return {
    kind: "patch",
    ops: ops.map((op) => ({
      op: String(op.op),
      ...(typeof op.ruleRef === "string" ? { ruleRef: op.ruleRef } : {}),
      ...(typeof op.section === "string" ? { section: op.section } : {}),
      ...(typeof op.layer === "string" ? { layer: op.layer } : {}),
      ...("entries" in op ? { entries: op.entries } : {}),
    })),
    // 真实 ops 的 canonical 摘要（view 只是投影，不能从投影反推整组；在这里从原 ops 算）。
    ...(ops.length > 0 ? { opsSha256: patchOpsSha256Of(ops as never) } : {}),
    ...(predictions !== undefined ? { predictions } : {}),
    ...(atomicSet !== undefined ? { atomicSet } : {}),
  }
}

/** 纯函数：op 的层归属（`layer` 键优先；否则取 ruleRef 的层前缀；无层信息 = undefined） */
export function routeAuditOpLayerOf(op: RouteAuditPatchOpView): string | undefined {
  if (typeof op.layer === "string") return op.layer
  if (op.ruleRef === undefined) return undefined
  const parsed = parseRuleKey(op.ruleRef)
  if (parsed?.layer === undefined) return undefined
  if (parsed.layer.kind === "general") return "general"
  if (parsed.layer.kind === "single") return `single:${parsed.layer.label}`
  return undefined
}

function opsOfKind(attempt: Extract<RouteAuditAttempt, { kind: "patch" }>, names: readonly string[]): RouteAuditPatchOpView[] {
  return attempt.ops.filter((o) => names.includes(o.op))
}

/**
 * 纯函数：审计 + 分支 → 本命令是否允许（在**修改工作树之前**判定）。
 * 返回英文 issue 列表；空 = 放行。
 */
export function routeAuditGate(state: RouteAuditRuntimeState, attempt: RouteAuditAttempt): { ok: boolean; issues: string[] } {
  const audit = state.audit
  const gateName = attempt.kind === "patch" ? "patch" : attempt.kind === "switch_route" ? "switch_route" : "draft/final"
  if (audit === null) {
    return {
      ok: false,
      issues: [`route_audit is required before the first patch / switch_route / draft / final: submit exactly one {"action":"route_audit",...} command first (request_modules may come before it). Nothing was changed.`],
    }
  }
  // exact-package：useCandidateOps 提交被接受后，受测树即最终树；后续只接受 bare final。
  // 这里先于所有分支判定返回，确保 patch / switch_route / 全量 draft·final 在改树前拒绝。
  if (state.exactPackageAccepted === true && attempt.kind !== "bare_final") {
    return {
      ok: false,
      issues: ["an exact-package commit (useCandidateOps) was accepted in this run and its merged tree is final: the next command must be a bare final — patch / switch_route / draft / full final are not allowed after it. Any further change requires a NEW pre-registration (new audit/run); nothing was changed."],
    }
  }
  const issues: string[] = []
  const first = !state.firstChangeDone
  const branch = audit.branch
  const openingOps = attempt.kind === "patch" ? opsOfKind(attempt, ["revise_opening"]) : []
  const localOps = attempt.kind === "patch" ? opsOfKind(attempt, ["revise", "remove", "add", "set_fallback", "revise_budget", "revise_values", "revise_roles", "revise_intent", "add_intent", "remove_intent", "revise_edge", "revise_script"]) : []

  // ── P1-7（复核 M1）：`candidatePlan` 是复合提交的整包绑定，只能由 composite_rewrite 的
  // **首改**携带。其它分支即使只带 atomicSet（原子性机制）也不得携带整包绑定——否则等于把
  // 包级绑定借给没有包授权的分支。拒绝时工作树不动（本函数纯读，调用方在合并前调用）。
  if (attempt.kind === "patch" && attempt.atomicSet?.candidatePlan !== undefined) {
    if (branch !== "composite_rewrite") {
      issues.push(`atomicSet.candidatePlan is the whole-package binding of branch=composite_rewrite, but this audit is branch=${branch} — a non-composite branch cannot carry a package binding (atomicity of an op group does not authorise a package); remove candidatePlan, or re-audit with composite_rewrite; nothing was changed`)
    } else if (!first) {
      issues.push("atomicSet.candidatePlan can only ride the FIRST composite package commit; this run already changed the tree — a later patch cannot re-bind a package; nothing was changed")
    }
  }
  if (attempt.kind === "patch" && attempt.atomicSet?.useCandidateOps === true) {
    if (branch !== "composite_rewrite") {
      issues.push(`atomicSet.useCandidateOps is the server-side payload mode of branch=composite_rewrite, but this audit is branch=${branch} — a non-composite branch cannot rely on an audited candidate payload; remove useCandidateOps; nothing was changed`)
    } else if (!first) {
      issues.push("atomicSet.useCandidateOps can only ride the FIRST composite package commit; a later patch cannot re-apply a candidate payload; nothing was changed")
    }
  }

  if (branch === "keep") {
    if (attempt.kind === "patch") issues.push(`branch=keep forbids patch ops (${gateName}); keep means the route is kept — submit a final carrying the original plan and let planId stay unchanged`)
    if (attempt.kind === "switch_route") issues.push("branch=keep forbids switch_route")
    // full_final / bare_final 放行；planId 是否真的没变由调用方在准备修订稿后校验。
  } else if (branch === "local_revision") {
    if (attempt.kind === "switch_route") issues.push("branch=local_revision forbids switch_route (re-audit is not possible in the same run; choose route_switch in the audit if the route itself is wrong)")
    if (attempt.kind === "full_final") issues.push("branch=local_revision allows only local patch ops and a bare final (no full draft/final); keep revising the current tree with patch, then final without a payload")
    if (attempt.kind === "patch") {
      if (openingOps.length > 0) issues.push("branch=local_revision forbids revise_opening (an opening change is the opening_rewrite branch); nothing was changed")
      if (localOps.length === 0 && openingOps.length > 0) issues.push("branch=local_revision produced no legal local op")
    }
  } else if (branch === "opening_rewrite") {
    if (attempt.kind === "switch_route") issues.push("branch=opening_rewrite forbids switch_route")
    if (attempt.kind === "full_final") issues.push("branch=opening_rewrite forbids a full draft/final (the opening sections are patchable with revise_opening; keep the rest of the tree with patch ops)")
    if (attempt.kind === "patch") {
      if (first) {
        const sections = new Set((audit.openingSections ?? []).map(String))
        const got = new Set(openingOps.map((o) => String(o.section)))
        for (const section of sections) {
          if (!got.has(section)) issues.push(`branch=opening_rewrite: the first change must include revise_opening for section "${section}" (the section named by the audit); nothing was changed`)
        }
        if (audit.targetLayer !== undefined) {
          for (const op of openingOps) {
            if (op.layer !== audit.targetLayer) {
              issues.push(`branch=opening_rewrite: revise_opening for "${op.section ?? "?"}" must carry layer="${audit.targetLayer}" (the audited targetLayer); got ${JSON.stringify(op.layer)}`)
            }
          }
        }
        // ── 内容绑定：首个 revise_opening 必须**逐字段复现**受权候选的 entries ──
        const bindings = audit.openingBindings ?? []
        if (bindings.length === 0) {
          issues.push("branch=opening_rewrite: this audit carries no candidate content binding (legacy audit) — the first revise_opening cannot be bound to a tested candidate; nothing was changed")
        } else {
          const bound = new Map(bindings.map((b) => [String(b.section), b]))
          for (const op of openingOps) {
            const section = String(op.section ?? "")
            const binding = bound.get(section)
            if (binding === undefined) {
              issues.push(`branch=opening_rewrite: revise_opening for "${section || "?"}" is not bound to any authorised opening candidate of this audit (bound sections: ${bindings.map((b) => b.section).join(", ")}) — an untested opening cannot be rewritten under the audited branch; nothing was changed`)
              continue
            }
            if (!("entries" in op) || op.entries === undefined) {
              issues.push(`branch=opening_rewrite: revise_opening for "${section}" must carry entries — the first opening change must reproduce the tested candidate's entries exactly (${binding.candidateRef}, sha256 ${binding.entriesSha256}); nothing was changed`)
              continue
            }
            // `entries: null` 是「清空该节」，不是受测内容：首改一律拒绝（受测候选的 entries 恒为数组，
            // 空数组是合法受测内容，按摘要正常比对）。
            if (op.entries === null) {
              issues.push(`branch=opening_rewrite: revise_opening for "${section}" carries entries:null (clear the section) — a cleared section is not the tested candidate's content; submit the candidate's entries array (${binding.candidateRef}) or pick a candidate that clears the section; nothing was changed`)
              continue
            }
            if (!Array.isArray(op.entries)) {
              issues.push(`branch=opening_rewrite: revise_opening for "${section}" must carry entries as an array of section entries (got ${typeof op.entries}); nothing was changed`)
              continue
            }
            const digest = openingEntriesSha256Of(op.entries)
            if (digest !== binding.entriesSha256) {
              issues.push(`branch=opening_rewrite: revise_opening for "${section}" carries entries sha256 ${digest}, but the audited candidate ${binding.candidateRef} is ${binding.entriesSha256} — the first opening change must reproduce the tested candidate's entries exactly (same section, same entries); nothing was changed`)
            }
          }
        }
      } else {
        if (openingOps.length > 0) issues.push("branch=opening_rewrite: the opening rewrite is the first change; further revise_opening ops are not allowed in the same run (continue with local patch ops)")
        if (localOps.length === 0 && openingOps.length > 0) issues.push("branch=opening_rewrite produced no legal local op")
      }
    }
  } else if (branch === "composite_rewrite") {
    // ── P1-7：首改 = 一条原子提交，绑定受测整包 ─────────────────────────────
    if (attempt.kind === "switch_route") issues.push("branch=composite_rewrite forbids switch_route (the tested package is committed as one atomicSet patch)")
    if (attempt.kind === "full_final") issues.push("branch=composite_rewrite forbids a full draft/final (the tested package is committed as one atomicSet patch bound to the audited planId)")
    if (attempt.kind === "patch") {
      const atomicSet = attempt.atomicSet
      if (first) {
        if (atomicSet === undefined) {
          issues.push("branch=composite_rewrite requires the first change to be ONE atomic commit: submit the whole package as a single patch carrying \"atomicSet\" whose planId equals the audited candidate planId — section copies without an atomic set are not a package commit; nothing was changed")
        } else {
          const binding = audit.candidatePlanBinding
          if (binding === undefined) {
            issues.push("branch=composite_rewrite: this audit carries no candidatePlanBinding (legacy audit) — the first atomicSet cannot be bound to a tested package; nothing was changed")
          } else {
            if (atomicSet.planId !== binding.planId) {
              issues.push(`branch=composite_rewrite: atomicSet.planId ${JSON.stringify(atomicSet.planId)} must equal the audited candidate planId ${binding.planId} (the merged package is content-addressed: a different planId means the committed package is not the tested one); nothing was changed`)
            }
            const expectedBinding = candidatePlanBindingCanonicalOf(binding)
            if (atomicSet.candidatePlan === undefined) {
              issues.push(`branch=composite_rewrite: atomicSet.candidatePlan is required on the package commit — copy the audited whole-package binding verbatim: ${expectedBinding}; nothing was changed`)
            } else if (candidatePlanBindingCanonicalOf(atomicSet.candidatePlan) !== expectedBinding) {
              issues.push(`branch=composite_rewrite: atomicSet.candidatePlan ${candidatePlanBindingCanonicalOf(atomicSet.candidatePlan)} does not equal the audited whole-package binding ${expectedBinding} — the first commit must bind to the tested package (sha256 / planId / parentPlanId / diffSummary all equal); nothing was changed`)
            }
            // ── P1-7 服务端候选 payload（useCandidateOps）与 predictions 绑定 ──
            // 手工转录 ops 已实证会失败（真实确认里模型三条 ops 逐字正确，差异在 predictions）；
            // 这里让「服务端所有 payload」成为推荐路径，同时保留手写模式并强制其逐字匹配。
            const useCandidateOps = atomicSet.useCandidateOps === true
            const boundPredictions = binding.predictions
            if (useCandidateOps) {
              if (binding.ops === undefined || binding.opsSha256 === undefined) {
                issues.push("branch=composite_rewrite: useCandidateOps=true but this audit carries no canonical candidate payload (the probe recorded no reproducible op group for this candidate) — re-run plan:opening-probe with a reproducible candidate, or use the hand-written ops mode; nothing was changed")
              } else {
                if (typeof atomicSet.candidateOpsSha256 !== "string") {
                  issues.push(`branch=composite_rewrite: useCandidateOps=true requires atomicSet.candidateOpsSha256 (the audited canonical ops sha256 ${binding.opsSha256}); nothing was changed`)
                } else if (atomicSet.candidateOpsSha256 !== binding.opsSha256) {
                  issues.push(`branch=composite_rewrite: atomicSet.candidateOpsSha256 ${atomicSet.candidateOpsSha256} ≠ the audited canonical ops sha256 ${binding.opsSha256} — the server would apply a different payload than the one you acknowledge; nothing was changed`)
                }
                if (attempt.opsSha256 !== binding.opsSha256) {
                  issues.push(`branch=composite_rewrite: the op group resolved for this commit (sha256 ${attempt.opsSha256 ?? "(none)"}) is not the audited canonical payload (${binding.opsSha256}) — the server-side payload must be applied verbatim; nothing was changed`)
                }
                if (boundPredictions === undefined) {
                  // 真实失败形态：候选没有改 predictions，命令一写 predictions 就把内容改离受测包
                  // ⇒ merged planId 必不同。实测在会话末轮才失败，故在路由闸（改树前）拒绝。
                  if (attempt.predictions !== undefined) {
                    issues.push("branch=composite_rewrite: drop predictions from this command — the audited package does not change predictions, so any predictions value changes the merged content away from the tested planId; remove the predictions field and re-submit (nothing was changed)")
                  }
                } else if (attempt.predictions !== undefined && canonicalJsonOf(attempt.predictions) !== canonicalJsonOf(boundPredictions)) {
                  issues.push(`branch=composite_rewrite: drop predictions from this command (the audited payload applies the tested ones server-side) — the command's predictions ${canonicalJsonOf(attempt.predictions)} differ from the tested ${canonicalJsonOf(boundPredictions)}; nothing was changed`)
                }
              }
            } else if (boundPredictions !== undefined) {
              // 手写 ops 模式：候选改了 predictions ⇒ 必须逐字匹配受测值（否则 merged planId 必不同）。
              if (attempt.predictions === undefined || canonicalJsonOf(attempt.predictions) !== canonicalJsonOf(boundPredictions)) {
                issues.push(`branch=composite_rewrite: the tested package changed predictions to ${canonicalJsonOf(boundPredictions)}, so a hand-written commit must copy exactly these predictions (found ${attempt.predictions === undefined ? "(none)" : canonicalJsonOf(attempt.predictions)}) — or use useCandidateOps and drop predictions entirely; merged planId can only match the tested package when predictions are identical; nothing was changed`)
              }
            } else if (attempt.predictions !== undefined) {
              // 手写模式 + 候选未改 predictions：命令带 predictions ⇒ 内容偏离受测包，闸前拒绝
              // （复核：这正是"ops 正确但 predictions 不同"的另一种触发，不能留到 commit 才失败）。
              issues.push("branch=composite_rewrite: drop predictions from this command — the tested package does not change predictions, so any predictions value changes the merged content away from the tested planId; remove the predictions field and re-submit (nothing was changed)")
            }
          }
        }
        // 包必须真的落地每个声明的 opening section（否则「整包」只是规则部分，opening 被跳过）。
        const declaredSections = new Set((audit.openingSections ?? []).map(String))
        const gotSections = new Set(openingOps.map((o) => String(o.section)))
        for (const section of declaredSections) {
          if (!gotSections.has(section)) issues.push(`branch=composite_rewrite: the first commit must include revise_opening for section "${section}" (named by the audit) so the package's opening part is actually applied; nothing was changed`)
        }
        // portfolio：整包只能落在一个层上（planId 只寻址一棵树），且必须等于审计层。
        if (audit.targetLayer !== undefined) {
          for (const op of attempt.ops) {
            const opLayer = routeAuditOpLayerOf(op)
            if (opLayer !== audit.targetLayer) {
              const label = `${op.op}${op.ruleRef !== undefined ? ` ${op.ruleRef}` : ""}${op.section !== undefined ? ` ${op.section}` : ""}`
              issues.push(`branch=composite_rewrite: op ${label} targets layer ${opLayer ?? "(none)"}, but the audited package rewrites targetLayer "${audit.targetLayer}" — the whole package must land on one layer; nothing was changed`)
            }
          }
        }
      } else {
        if (openingOps.length > 0) issues.push("branch=composite_rewrite: the package commit is the first change; further revise_opening ops are not allowed in the same run (continue with local patch ops)")
        if (localOps.length === 0 && openingOps.length > 0) issues.push("branch=composite_rewrite produced no legal local op")
        if (atomicSet !== undefined) issues.push("branch=composite_rewrite: atomicSet belongs to the first package commit — later local patches use the ordinary patch path (an atomic commit cannot stack on an already-committed package)")
      }
    }
  } else if (branch === "route_switch") {
    if (attempt.kind === "full_final") issues.push("branch=route_switch forbids a full draft/final (a route switch is a unit-level graft; use switch_route, then local patch ops)")
    if (attempt.kind === "patch") {
      if (first) issues.push("branch=route_switch requires the first change to be exactly the audited switch_route (no patch before it); nothing was changed")
      if (openingOps.length > 0) issues.push("branch=route_switch: opening units are grafted by the switch_route command itself; revise_opening is not a follow-up op")
    }
    if (attempt.kind === "switch_route") {
      if (!first) {
        issues.push("branch=route_switch: switch_route can only be the first change (one route switch per run); continue with local patch ops")
      } else {
        const expected = audit.routeSwitch
        if (expected === undefined) {
          issues.push("branch=route_switch audit is missing routeSwitch; nothing was changed")
        } else {
          if (attempt.candidateIndex !== expected.candidateIndex) {
            issues.push(`branch=route_switch: this switch_route grafts candidate ${attempt.candidateIndex}, but the audit commits to candidate ${expected.candidateIndex} — the first change must be exactly the audited switch`)
          }
          const expectedUnits = new Set(expected.units)
          const gotUnits = new Set(attempt.units)
          const same = expectedUnits.size === gotUnits.size && [...expectedUnits].every((u) => gotUnits.has(u))
          if (!same) {
            issues.push(`branch=route_switch: this switch_route uses units [${attempt.units.join(", ")}], but the audit commits to [${expected.units.join(", ")}] — the first change must be exactly the audited switch`)
          }
        }
      }
    }
  } else if (branch === "full_reauthor") {
    if (attempt.kind === "patch" && first) issues.push("branch=full_reauthor requires the first change to be a complete draft/final carrying the replacement route (no patch before it); nothing was changed")
    if (attempt.kind === "switch_route") issues.push("branch=full_reauthor forbids switch_route (the replacement route is authored in full, not grafted)")
    if (attempt.kind === "full_final") {
      if (attempt.portfolio) {
        if (audit.targetLayer !== "general") issues.push("branch=full_reauthor in portfolio mode requires targetLayer=general (a Single full rewrite is rejected, and it must not be written into General)")
        if (attempt.targetLayer !== undefined && attempt.targetLayer !== "general") issues.push("branch=full_reauthor in portfolio mode can only replace the General layer")
      }
    }
    if (attempt.kind === "bare_final" && first) issues.push("branch=full_reauthor requires a complete draft/final carrying the replacement route; a bare final reuses the unchanged working tree and cannot fulfil it")
    if (attempt.kind === "patch" && !first && openingOps.length > 0) issues.push("branch=full_reauthor: after the full re-author, revise_opening is not a legal follow-up op (the opening came from the replacement route)")
  }
  return { ok: issues.length === 0, issues }
}

// ── keep 的 planId 不变闸（准备修订稿之后、采纳之前调用）────────────────

/**
 * 纯函数：`branch=keep` 的 **planId 不变闸**（F：keep 的 planId 不变）。
 *
 * `keep` 允许带「原计划」的完整 final（也允许裸 final），但那份稿必须真的**没改内容**。
 * 判据是**内容寻址**的 planId（`computePlanId`）而不是文件里声明的值：旧归档产物的声明
 * planId 可能与内容不一致（validate 的 B8 只给 warning），按声明值比对会把「原样照抄的
 * keep 稿」误判成有修订。portfolio 模式只判 General 层（本稿 = General 层修订）。
 *
 * 非 keep 分支恒放行；keep 且 planId 不同 ⇒ 一条 issue：要么交回原计划，要么改成
 * `local_revision`（同一 run 不能重审，分支是约束性承诺）。
 *
 * @param branch         已接受审计的分支（`null` = 未审计 ⇒ 放行，前置拦截归 `routeAuditGate`）
 * @param baselinePlanId 基线树（单树 = 工作树；portfolio = General 层）的**内容寻址** planId
 * @param revisedPlanId  本稿落盘后的**内容寻址** planId
 */
export function keepBranchPlanIdIssues(
  branch: RouteAuditBranch | null,
  baselinePlanId: string,
  revisedPlanId: string,
): string[] {
  if (branch !== "keep") return []
  if (revisedPlanId === baselinePlanId) return []
  return [`branch=keep requires the plan to stay unchanged (computed planId ${baselinePlanId}), but this draft/final changes it to ${revisedPlanId}; either submit the original plan unchanged, or — if the route does need a local revision — note that this run cannot re-audit (the branch is binding)`]
}

// ── 证据段渲染（首轮 user 消息；English，与既有证据段同形）──────────

const BRANCH_GLOSS: Readonly<Record<RouteAuditBranch, string>> = {
  keep: "keep the route: no patch / switch_route / full re-author; a complete final carrying the original plan (planId unchanged) or a bare final is the outcome",
  local_revision: "revise rules inside the current route: local patch ops only (no revise_opening / switch_route / full draft-final), close with a bare final",
  opening_rewrite: "revise the opening route with a single-field candidate: the first change must carry revise_opening for the audited section(s), reproducing the cited tested candidate's entries exactly (same section, same content digest); a bundle-level candidate (frozen composite plan) authorises nothing here and needs a composite submission unit; local patch ops may follow; no switch_route / full draft-final",
  route_switch: "switch to another authored candidate route (single-tree only): the first change must be exactly the audited switch_route (rules / phase / fallback unit); local patch ops may follow",
  full_reauthor: "replace the route wholesale: the first change must be a complete draft/final with the replacement route on all three axes; no patch / switch_route before it",
  composite_rewrite: "commit a whole tested strategy package (frozen composite plan) in one atomic submission: the cited bundle-level candidate must pass the flip gate, carry a mechanism-shift / mechanism-flag verdict and a favourable direction, and bind its full identity (sha256 / planId / parentPlanId / diffSummary); the FIRST change must be a single patch carrying atomicSet whose planId equals the audited candidate planId and whose candidatePlan echoes the binding verbatim (the server recomputes the merged planId; mismatch rejects the whole group with nothing applied); local patch ops may follow; no switch_route / full draft-final",
}

/**
 * 纯函数：包级候选行尾的 `composite_rewrite` 授权说明（P1-7）。
 *
 * 可授权时打印**可逐字回抄**的整包绑定（canonical JSON；键序与闸里的比对同源）与
 * 必须声明的 merged planId；不可授权时逐条列出缺哪个条件。整包候选永远不打印可复制
 * 的 `entries`（单节复制不是整包提交）。
 */
function compositePackageBindingLineOf(candidate: RouteAuditOpeningCandidate): string {
  const reasons: string[] = []
  const mechanism = candidate.verdict === "mechanism-shift" || candidate.verdict === "mechanism-flag"
  if (!candidate.flipPassed || !mechanism) {
    reasons.push(`flip gate ${candidate.flipPassed ? "passed" : "did not pass"} / verdict ${candidate.verdict}`)
  }
  if (candidate.favourableToCandidate !== true) reasons.push(openingCandidateDirectionOf(candidate))
  if (!compositeCandidateHasSubstantivePackage(candidate)) reasons.push("the tested diff has no opening-external substantive axis")
  const binding = candidatePlanBindingOf(candidate)
  if (binding === null) reasons.push("the frozen identity is incomplete (needs sha256 + planId + parentPlanId + diffSummary)")
  if (candidate.frozenPlan?.atomicExpressible === false) {
    const why = (candidate.frozenPlan.opsBlockers ?? []).join("; ") || "no atomic op group exists"
    reasons.push(`the tested package is not atomic-expressible (${why})`)
  }
  // 与审计侧同一 cap/判据：旧报告 diff 超上限 ⇒ prompt 必被截断，不能声称可授权。
  if (candidate.frozenPlan?.atomicExpressible === undefined
    && (candidate.frozenPlan?.diff?.length ?? 0) > ROUTE_AUDIT_FROZEN_DIFF_CAP) {
    reasons.push(`the legacy frozen diff has ${candidate.frozenPlan?.diff?.length ?? 0} leaves, above the prompt cap ${ROUTE_AUDIT_FROZEN_DIFF_CAP}, and carries no canonical op group — re-run plan:opening-probe so the prompt can carry the complete op group`)
  }
  if (reasons.length > 0 || binding === null) {
    return `; it cannot authorise composite_rewrite either (${reasons.join("; ")})`
  }
  // 服务端 payload 可用时优先推荐 useCandidateOps：模型不再转录 ops/predictions，只回抄
  // candidatePlan/planId 与 canonical ops 摘要；手写模式仍保留（必须逐字匹配 predictions）。
  const payload = binding.opsSha256 !== undefined && binding.ops !== undefined
    ? `; audited payload available: ops sha256 ${binding.opsSha256}${binding.predictions !== undefined ? `, predictions ${canonicalJsonOf(binding.predictions)}` : ""} — submit ONE atomic patch with atomicSet.useCandidateOps=true, atomicSet.candidateOpsSha256=${binding.opsSha256}, atomicSet.planId=${binding.planId} and candidatePlan copied verbatim from: ${canonicalJsonOf(binding)}. The server applies the audited ops itself; do not send ops. ${binding.predictions !== undefined ? "OMIT predictions entirely (recommended; the server applies the tested ones) — hand-written mode is the exception: it must copy exactly the tested predictions." : "OMIT predictions entirely: the tested package does not change predictions, and any value is rejected before the tree changes."}`
    : "; no audited candidate payload is recorded (legacy report or non-reproducible package), so the hand-written ops mode is the only option"
  return `; it can authorise composite_rewrite: submit the whole package as ONE atomic patch with atomicSet.planId=${binding.planId} and atomicSet.candidatePlan copied verbatim from: ${canonicalJsonOf(binding)}${payload}`
}

/** 纯函数：op 的完整 JSON（D3：复现对象不截断；单条 op 由 D1 限制在协议允许的键集内） */
function formatOpJsonOf(op: unknown): string {
  try {
    return JSON.stringify(op) ?? String(op)
  } catch {
    return String(op)
  }
}

/** 纯函数：diff 值的短形态（单值最多 160 字符；对象/数组用 JSON） */
function formatDiffValueOf(value: unknown): string {
  if (value === undefined) return "undefined"
  let text: string
  try {
    text = JSON.stringify(value) ?? String(value)
  } catch {
    text = String(value)
  }
  return text.length > 160 ? `${text.slice(0, 157)}…` : text
}

/**
 * 纯函数：`# Route audit evidence` 段（首轮 user 消息注入；route-audit on 才注入）。
 * 段内列出的每一条引用都是**校验时会被接受**的引用；未列出的引用一律被拒。
 */
export function formatRouteAuditEvidenceSection(evidence: RouteAuditEvidence, opts?: { maxRuleRefs?: number; maxFrozenDiffEntries?: number }): string {
  const maxRules = opts?.maxRuleRefs ?? 40
  const rules = [...evidence.ruleRefs].sort()
  const shownRules = rules.slice(0, maxRules)
  const lines: string[] = []
  lines.push("# Route audit evidence (route-audit mode: submit exactly one route_audit command before the first patch / switch_route / draft / final; every evidenceRef must be one of the refs listed below — invented, cross-group, wrong-layer or replay-derived refs are rejected before any working-tree change)")
  lines.push("")
  lines.push("## Branch choice")
  for (const branch of ROUTE_AUDIT_BRANCHES) lines.push(`- ${branch}: ${BRANCH_GLOSS[branch]}`)
  if (evidence.portfolio) {
    lines.push("- portfolio mode: route_switch is not supported; opening_rewrite / composite_rewrite / full_reauthor must set targetLayer to one of the layers below (composite_rewrite: the whole package lands on that one layer; full_reauthor: general only)")
    lines.push(`- declared layers: ${(evidence.layers ?? []).join(", ") || "(none)"}`)
  } else {
    lines.push("- single-tree mode: targetLayer is not used; route_switch is available when an alternates sidecar exists")
  }
  lines.push("")
  lines.push("## Opening replay discipline (binding)")
  lines.push("- An `opening replay` line with `changed 0/N` (no-op) only says the reference tree and the candidate tree re-decide the N archived, evaluable opening decision points the same way. It does NOT prove the current route is healthy, does NOT cover unarchived positions, and is NOT a strength or route-correctness result: it cannot support keep, cannot veto a revision, and cannot be cited as route-audit evidence.")
  lines.push("")
  lines.push("## Whole-package commit discipline (P1-7, binding)")
  const basePlanIds = evidence.portfolio
    ? [...(evidence.layers ?? [])].map((layer) => `${layer}=${evidence.layerBasePlanIds?.[layer] ?? "(not recorded)"}`).join(", ")
    : (evidence.basePlanId ?? "(not recorded)")
  lines.push(`- base planId(s) a composite commit must descend from: ${basePlanIds === "" ? "(none recorded)" : basePlanIds}`)
  lines.push("- A composite commit's `candidatePlan.parentPlanId` must equal the base planId of the committed tree/layer (the replaced plan), and `candidatePlan.planId` must be the content-addressed planId the server recomputes from the merged tree. `sha256` / `diffSummary` are declared echoes of the tested candidate (the plan file bytes are not re-hashed at commit time). A different parent is a different package even when the merged planId matches, so it is rejected with nothing applied.")
  lines.push("")
  lines.push("## Available evidence refs (only these are accepted)")
  lines.push(`rule:<ruleRef> — rules with hit / thenMiss / budget / zero-hit-warning or decision-point evidence this round (${rules.length} keys)`)
  for (const ref of shownRules) lines.push(`  rule:${ref}`)
  if (rules.length > shownRules.length) lines.push(`  …${rules.length - shownRules.length} more rule keys omitted by the line limit (a ref still validates if it is in this round's evidence; the required set below can therefore be larger than what this list prints)`)
  // ── 收尾必填域（2026-10-29 收敛修复）──────────────────────────────────
  // 背景：scoped verdict 的必填域 = 本轮改动 ∪ 零命中告警 ∪ 证据涉及键（本清单）∪ 显式复核，
  // 且要与本轮声明树求交（规则键仍在证据里、但不属于本轮声明树时不必交）。
  // A.on k1/k2/k3 的三个独立种子都把欠账拖到第 7 轮（最后一轮）才发现，欠 15/21/11 条，
  // 于是被 turn-cap 兜底成 salvage。把必填域口径写在清单旁，且每次改树之后再回注欠账
  // （run-plan-reflect 的 patch / switch_route 反馈），让模型在还有轮次时补齐。
  lines.push("")
  lines.push("## Closing verdict scope (binding)")
  lines.push("Every rule key listed above that is also declared in this round's plan is inside this round's scoped-review requirement: the closing `final` must carry a `ruleVerdicts` entry (verdict keep|revise|remove + a non-empty justification) for each of them, plus for every rule this run changed and for every zero-hit warning key. A key that is listed above but no longer declared in this round's plan needs no entry. Rules involved in none of those are `not-reviewed` and need no bulk keep entries. A bare `{\"action\":\"final\"}` is rejected while any required key is still unreviewed — and a rejection on the last turn leaves no room to fix it, so pay the scope down during the patch turns; each patch / switch_route reply prints the remaining debt with the authoritative list in this section.")
  for (const group of evidence.groups) {
    // 生效层注记只挂在 opening 候选行上（它约束的是 opening_rewrite 的证据绑定，不是 stat 读数）。
    const layerNote = group.layer !== undefined ? ` [effective opening layer: ${group.layer}]` : ""
    lines.push(`stat:${group.label}:<${group.metrics.join("|")}>`)
    const candidates = group.openingCandidates
    if (candidates.length > 0) {
      lines.push(`opening:${group.label}:<candidate label>${layerNote} — only single-field candidates (mechanical enumeration / prereg override) that pass the flip gate, carry a mechanism-shift / mechanism-flag verdict and whose measured direction favours the candidate (favourableToCandidate=true) can authorise opening_rewrite; an adverse (false) or unreadable (null/legacy) direction authorises nothing. A bundle-level candidate (frozen composite plan) never authorises opening_rewrite at all: its verdict is a package-level readout, so a composite change needs a composite submission unit, not a single section copied out of it. In portfolio mode only candidates of the audited targetLayer (and of the audited sections) can; for an authorising single-field candidate the first revise_opening must reproduce the cited candidate's entries below exactly. A bundle-level candidate can only authorise composite_rewrite, and only when the per-candidate line prints its whole-package binding:`)
      for (const c of candidates) {
        const digestValid = isOpeningCandidateDigest(c.entriesSha256)
        // Legacy（无摘要）即便 flip 过闸、判定是 mechanism-* 也**不**写 authorises：
        // 它无法把改写内容绑到受测候选，strict 授权一律拒绝。
        const authorises = digestValid && openingCandidateAuthorises(c)
        const direction = openingCandidateDirectionOf(c)
        // 包级候选即便 flip / 判定词 / 方向全正向也不授权 opening_rewrite，且**不打印可复制 entries**：
        // 整包受测、单节复制不是同一个对象（P0-1）。复合分支（P1-7）另走整包绑定：
        // 可授权时打印可逐字回抄的 `candidatePlan` 绑定与必须声明的 planId。
        const composite = openingCandidateIsBundleLevel(c)
          ? compositePackageBindingLineOf(c)
          : ""
        const binding = openingCandidateIsBundleLevel(c)
          ? ` — bundle-level candidate (${bundleLevelDetailOf(c)}): its verdict is a package-level readout, so it cannot authorise an opening-only rewrite; a composite change needs a composite submission unit, and no single section may be copied out of it${composite}`
          : digestValid
            ? ` — tested entries (copy them verbatim; sha256 ${c.entriesSha256}): ${canonicalJsonOf(c.entries ?? null)}`
            : " — legacy report: no candidate content digest, so it cannot authorise an opening rewrite (re-run plan:opening-probe)"
        lines.push(`  opening:${group.label}:${c.label} (${c.section}, verdict=${c.verdict}, flip ${c.flipPassed ? "passed" : "did NOT pass"}${authorises ? ", authorises opening_rewrite" : ", cannot authorise opening_rewrite"}; ${direction})${binding}`)
        // D3：包级候选的冻结明细（有界）。没有它，模型只有 binding 摘要，无法把整包复现成 op 组；
        // 旧报告/手改旁档缺 diff ⇒ 不打印（旧 prompt 逐字节不变）。
        const frozenOps = c.frozenPlan?.ops
        const frozenDiff = c.frozenPlan?.diff
        if (frozenOps !== undefined && frozenOps.length > 0) {
          // D3/P1-7：op 组是受测 payload（D1 已保证 ≤128 条）；不截断、不改写。
          const opsSha = c.frozenPlan?.opsSha256
          const testedPredictions = c.frozenPlan?.predictions
          lines.push(`    audited candidate payload (planId ${c.frozenPlan?.planId ?? "?"}, ${frozenOps.length} op(s)${opsSha !== undefined ? `, ops sha256 ${opsSha}` : ""}):`)
          if (opsSha !== undefined) {
            lines.push(`      server-side mode: submit atomicSet.useCandidateOps=true + atomicSet.candidateOpsSha256=${opsSha}; do NOT send ops — the server applies this op group and the tested predictions itself`)
          }
          if (testedPredictions !== undefined) {
            lines.push(`      tested predictions: ${canonicalJsonOf(testedPredictions)} — OMIT predictions entirely (recommended; with useCandidateOps the server applies them, in hand-written mode a bare copy is the only allowed value; any different value is rejected before the tree changes)`)
          } else {
            lines.push("      predictions: the tested package does not change predictions — OMIT predictions entirely in this commit (any predictions value would change the merged planId and is rejected before the tree changes)")
          }
          lines.push("      hand-written mode (alternate): submit exactly this op group (do NOT reconstruct it from a leaf diff):")
          for (const op of frozenOps) lines.push(`      - ${formatOpJsonOf(op)}`)
        } else if (c.frozenPlan?.atomicExpressible === false) {
          const why = (c.frozenPlan.opsBlockers ?? []).filter((entry) => typeof entry === "string" && entry.length > 0)
          lines.push(`    NOT atomic-expressible: ${why.length > 0 ? why.join("; ") : "(no blocker detail)"} — no single atomicSet can reproduce this planId, so composite_rewrite cannot commit this package`)
        } else if (frozenDiff !== undefined && frozenDiff.length > 0) {
          const cap = opts?.maxFrozenDiffEntries ?? ROUTE_AUDIT_FROZEN_DIFF_CAP
          const shown = frozenDiff.slice(0, cap)
          lines.push(`    frozen plan leaf diff (${frozenDiff.length} leaf/leaves; the first atomic commit must reproduce ALL of them, a binding summary alone cannot rebuild the plan):`)
          for (const entry of shown) {
            const before = formatDiffValueOf(entry.before) + (entry.beforeAbsent === true ? " (absent)" : "")
            const after = formatDiffValueOf(entry.after) + (entry.afterAbsent === true ? " (absent)" : "")
            lines.push(`      - ${entry.path}: ${before} -> ${after}`)
          }
          if (frozenDiff.length > cap) {
            lines.push(`      …${frozenDiff.length - cap} more leaf/leaves omitted by the line limit (the full diff is archived in the opening-probe report)`)
          }
        }
      }
    } else {
      lines.push(`opening:${group.label}:<candidate label>${layerNote} — (no OpeningProbeV1 candidate available for this group; opening_rewrite cannot be justified here)`)
    }
  }
  if (evidence.anchorRefs.size > 0) {
    lines.push("anchor:<group>:killMath[i] / anchor:<group>:comboLines[i]:")
    for (const ref of [...evidence.anchorRefs].sort().slice(0, 30)) lines.push(`  ${ref}`)
  } else if (evidence.portfolio) {
    // R3：portfolio 跳过锚点断言段（单树产物）⇒ 其引用不在本轮可引用集合内，段里明说。
    lines.push("anchor:<group>:killMath[i] / anchor:<group>:comboLines[i] — (portfolio mode does not inject the anchor-assertion section: no anchor ref is citable this round)")
  }
  if (evidence.alternates === null) {
    lines.push(evidence.portfolio
      ? "alternate:<candidateIndex> — (portfolio mode does not inject the alternates section: route_switch and alternate refs are unavailable)"
      : "alternate:<candidateIndex> — (no alternates sidecar this run: route_switch and alternate refs are unavailable)")
  } else {
    lines.push(`alternate:<candidateIndex> — candidates in this run's alternates sidecar (chosen = ${evidence.alternates.filter((c) => c.chosen).map((c) => c.index).join("/") || "none"}):`)
    for (const c of evidence.alternates) lines.push(`  alternate:${c.index}${c.chosen ? " (already adopted as this run's tree — cannot be switched to)" : ""}`)
  }
  return lines.join("\n")
}

/** 审计记录的一行摘要（console / statsNote；不进计划、不进 planId） */
export function formatRouteAuditSummary(audit: RouteAuditCommand): string {
  const axes = ROUTE_AUDIT_AXES.map((name) => `${name}=${audit[name].verdict}`).join(" / ")
  const target = audit.targetLayer !== undefined ? ` layer=${audit.targetLayer}` : ""
  // 复合分支附整包身份（审计已机械派生 candidatePlanBinding；其它分支不打印任何新字段）。
  const packageNote = audit.candidatePlanBinding !== undefined ? ` package planId=${audit.candidatePlanBinding.planId}` : ""
  return `branch=${audit.branch}${target}; ${axes}${packageNote}`
}
