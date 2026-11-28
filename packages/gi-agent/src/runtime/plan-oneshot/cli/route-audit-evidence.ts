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
 * route-audit-evidence — 把 reflect 本轮**实际装载**的证据装配成 `RouteAuditEvidence`
 * （`cli/route-audit.ts` 的校验输入 / `# Route audit evidence` 段的数据源）。
 *
 * 纪律（与 `route-audit.ts` 文件头同源）：
 * - 只收**本轮真的读到**的读数：某组没有 `avgCoverage`（旧 run 产物）⇒ 该组的
 *   `coverage` 指标不进 `metrics` ⇒ `stat:<group>:coverage` 引用被拒；
 * - 规则键集合 = 本轮 hit / thenMiss（含三子集与 budget 叠加）/ oracle 归因的并集
 *   （与 `evidenceRuleRefs` 同源），**不含**回放/零命中侧的「声明但无证据」键；
 * - opening 候选只来自**合法装载且生效层匹配**的报告（portfolio 错层组不带候选）；
 * - anchor refs 只收侧档里**真实存在的下标**；
 * - alternates 只收旁档真实候选（`chosen` 标记 chosenIndex）。
 *
 * 纯函数 + 一个只读装载器；不做任何判定（判定 = `validateRouteAuditCommand`）。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { isOpeningCandidateDigest, openingEntriesSha256Of } from "../opening-candidate.js"
import type { OpeningProbeGroup } from "./opening-probe-section.js"
import type { RouteAuditEvidence, RouteAuditOpeningCandidate, RouteAuditStatGroup, RouteAuditStatMetric } from "./route-audit.js"
import type { PlanDiffEntry } from "../plan-diff.js"

/** 装配输入的逐组读数（全部来自 run-plan-reflect 已装载的对象，不再二次读盘） */
export interface RouteAuditGroupInput {
  label: string
  summary: Record<string, unknown>
  /** full digest 的 declareEnd 读数（无 = 该组不提供 declareEnd 指标） */
  digest?: { totalPoints: number; declareEnds: number }
  /** budget 叠加读数（`thenMissBudgetByRuleOf`；空/缺省 = 该组不提供 budget 指标） */
  thenMissBudget?: Record<string, number>
  /** 本轮 hit / thenMiss / budget / oracle 归因里出现的规则键 */
  ruleRefs: Iterable<string>
  /** 该组的 opening-probe 装载结果（含生效层与错层标记） */
  openingProbe?: OpeningProbeGroup
  /** 该组锚点断言侧档里真实存在的引用（`anchor:<group>:killMath[i]` 等） */
  anchorRefs?: Iterable<string>
}

/** 装配输入 */
export interface RouteAuditEvidenceInput {
  portfolio: boolean
  groups: readonly RouteAuditGroupInput[]
  /** portfolio 的合法层（"general" / `single:<label>`）；单树不传 */
  layers?: readonly string[]
  /** alternates 旁档候选（缺失 = `null` ⇒ alternate 引用全拒） */
  alternates?: readonly { index: number; chosen: boolean }[] | null
  /** 单树的**基线（被替换）计划** planId（P1-7 复合绑定的 parent 校验；缺省 ⇒ 复合分支不授权） */
  basePlanId?: string
  /** portfolio 的逐层基线 planId（键 = `general` / `single:<label>`；缺该层 ⇒ 该层复合不授权） */
  layerBasePlanIds?: Readonly<Record<string, string>>
  /** 单树基线计划的**内容寻址** planId（`computePlanId(loadedBase)`；D4 复合 parent 身份校验） */
  basePlanIdComputed?: string
  /** portfolio 逐层内容寻址基线 planId（D4） */
  layerBasePlanIdComputed?: Readonly<Record<string, string>>
}

function numberField(v: unknown): boolean {
  return typeof v === "number" && Number.isFinite(v)
}

/** 纯函数：报告的叶级 diff 汇总 → 只保留有限数值键（宽松旁档不传递垃圾值） */
function diffSummaryOf(raw: unknown): Record<string, number> {
  if (raw === null || typeof raw !== "object") return {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value
  }
  return out
}

/** 纯函数：某组**确实有读数**的 stat 指标（与 stats 段实际打印的行同源） */
export function statMetricsOf(group: { summary: Record<string, unknown>; digest?: { totalPoints: number }; thenMissBudget?: Record<string, number> }): RouteAuditStatMetric[] {
  const metrics: RouteAuditStatMetric[] = []
  const s = group.summary
  if (numberField(s.avgCoverage)) metrics.push("coverage")
  if (numberField(s.fallbackRate)) metrics.push("fallback")
  if (s.perRuleThenMiss !== undefined && typeof s.perRuleThenMiss === "object") metrics.push("thenMiss")
  if ((group.thenMissBudget !== undefined && Object.keys(group.thenMissBudget).length > 0) || s.perRuleThenMissBudget !== undefined) metrics.push("budget")
  if (group.digest !== undefined && group.digest.totalPoints > 0) metrics.push("declareEnd")
  if (numberField(s.winRate)) metrics.push("winRate")
  if (numberField(s.avgRounds)) metrics.push("rounds")
  return metrics
}

/**
 * 纯函数：opening-probe 装载结果 → 可引用的 opening 候选。
 * **错层组 / 降级组 / 缺旁档组一律不产候选**（错层报告的候选不得进入证据集合）。
 *
 * 候选**携带受测内容**：`entries` + `entriesSha256`（旧旁档缺省 ⇒ 只可展示、不可严格授权）。
 *
 * 候选**携带来源**：`candidateSource` 读报告顶层字段（旧报告缺省 = `mechanical-enumeration`），
 * 候选自带 `frozenPlan` 时一律判 `frozen-composite-plan` 并附 `{planId, sha256, diffSummary}`
 * 摘要。来源是授权判据的输入：包级候选的判定是整包读数，不能被当成单节改写（P0-1）。
 *
 * **摘要自洽是引用前提**：凡带 `entriesSha256` 的候选必须 `entries` 为数组且
 * `sha256(canonical JSON(entries))` 与其相等；摘要形态非法、entries 缺失或摘要对不上
 * （手改报告 / 旧格式混写）⇒ **不产该候选**（不引用、不授权），而不是带着错摘要进证据集合。
 */
export function openingCandidatesOf(group: OpeningProbeGroup | undefined): RouteAuditOpeningCandidate[] {
  if (group === undefined || group.report === null) return []
  const out: RouteAuditOpeningCandidate[] = []
  for (const candidate of group.report.candidates) {
    const digest = candidate.entriesSha256
    if (digest !== undefined) {
      if (!isOpeningCandidateDigest(digest)) continue
      if (!Array.isArray(candidate.entries)) continue
      if (openingEntriesSha256Of(candidate.entries) !== digest) continue
    }
    // 两个来源都算包级：报告顶层声明，或候选自带 frozenPlan（手改/旧格式旁档只看顶层会漏判）。
    const frozen = candidate.frozenPlan
    const bundle = frozen !== undefined || group.report.candidateSource === "frozen-composite-plan"
    const candidateSource = bundle ? "frozen-composite-plan" : (group.report.candidateSource ?? "mechanical-enumeration")
    out.push({
      label: candidate.label,
      section: candidate.section,
      verdict: candidate.verdict,
      flipPassed: candidate.flipGate.passed,
      candidateSource,
      ...(frozen !== undefined ? {
        frozenPlan: {
          planId: typeof frozen.planId === "string" ? frozen.planId : (candidate.planId ?? "n/a"),
          sha256: typeof frozen.sha256 === "string" ? frozen.sha256 : "n/a",
          // P1-7：parentPlanId 是整包绑定的一部分（被替换计划）。旧/手改旁档缺该键时**不补**
          // （不猜测父代）；复合分支会因身份不完整而拒绝，单字段路径不受影响。
          ...(typeof frozen.parentPlanId === "string" || frozen.parentPlanId === null ? { parentPlanId: frozen.parentPlanId } : {}),
          diffSummary: diffSummaryOf(frozen.diffSummary),
          // D3：完整叶级 diff（旧报告缺该键 ⇒ 不写键，旧 prompt 逐字节不变）。
          ...(Array.isArray(frozen.diff) && frozen.diff.length > 0 ? { diff: frozen.diff as readonly PlanDiffEntry[] } : {}),
          // D3：canonical op 组 / 不可复现阻塞项（有 ops ⇒ prompt 不再依赖 diff；无该键 = 旧报告）。
          ...(Array.isArray(frozen.ops) && frozen.ops.length > 0 ? { ops: frozen.ops } : {}),
          ...(Array.isArray(frozen.opsBlockers) ? { opsBlockers: frozen.opsBlockers.filter((entry): entry is string => typeof entry === "string") } : {}),
          ...(typeof frozen.atomicExpressible === "boolean" ? { atomicExpressible: frozen.atomicExpressible } : {}),
          // P1-7：服务端候选 payload 的 ops 摘要与 predictions（缺键 = 旧报告）。
          ...(typeof frozen.opsSha256 === "string" && /^[0-9a-f]{64}$/.test(frozen.opsSha256) ? { opsSha256: frozen.opsSha256 } : {}),
          ...(frozen.predictions !== undefined && frozen.predictions !== null && typeof frozen.predictions === "object" ? { predictions: frozen.predictions } : {}),
        },
      } : {}),
      // 方向是授权三分条件之一（反向/不可判不授权）；旧旁档缺字段时保持缺省。
      ...(candidate.favourableToCandidate !== undefined ? { favourableToCandidate: candidate.favourableToCandidate } : {}),
      planId: candidate.planId,
      ...(digest !== undefined ? { entriesSha256: digest } : {}),
      ...(Array.isArray(candidate.entries) ? { entries: candidate.entries } : {}),
    })
  }
  return out
}

/** 纯函数：装配证据集合（校验输入 / 段渲染共用） */
export function buildRouteAuditEvidence(input: RouteAuditEvidenceInput): RouteAuditEvidence {
  const ruleRefs = new Set<string>()
  const anchorRefs = new Set<string>()
  const groups: RouteAuditStatGroup[] = input.groups.map((g) => {
    for (const ref of g.ruleRefs) ruleRefs.add(ref)
    for (const ref of g.anchorRefs ?? []) anchorRefs.add(ref)
    // R2：portfolio 下把**生效层**带进证据组——opening_rewrite 的 cited 候选必须来自 targetLayer。
    // 只有合法装载的报告才有层归属（错层/降级组不产候选，也无所谓归属）。
    const probeLayer = g.openingProbe?.report !== null && g.openingProbe?.layer !== undefined ? g.openingProbe.layer : undefined
    return {
      label: g.label,
      metrics: statMetricsOf(g),
      openingCandidates: openingCandidatesOf(g.openingProbe),
      ...(probeLayer !== undefined ? { layer: probeLayer } : {}),
    }
  })
  return {
    portfolio: input.portfolio,
    groups,
    ruleRefs,
    anchorRefs,
    alternates: input.alternates === undefined ? null : input.alternates,
    layers: input.layers ?? null,
    // P1-7：基线计划身份只服务复合绑定的 parent 校验；缺省 ⇒ 不写键（复合分支拒绝，不猜测）。
    ...(input.basePlanId !== undefined ? { basePlanId: input.basePlanId } : {}),
    ...(input.layerBasePlanIds !== undefined ? { layerBasePlanIds: input.layerBasePlanIds } : {}),
    // D4：内容寻址基线身份（复合分支核"被替换计划"用；其它分支不读）。
    ...(input.basePlanIdComputed !== undefined ? { basePlanIdComputed: input.basePlanIdComputed } : {}),
    ...(input.layerBasePlanIdComputed !== undefined ? { layerBasePlanIdComputed: input.layerBasePlanIdComputed } : {}),
  }
}

// ── 锚点断言引用的装载（只读；与 buildAnchorAssertionsSection 同路径）────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

/**
 * 读一组 run 目录的锚点断言侧档，产出**真实存在**的引用集合
 * （`anchor:<group>:killMath[i]` / `anchor:<group>:comboLines[i]`）。
 * 缺文件 / 坏 JSON ⇒ 该组空集合（不臆造引用、不阻断）。
 */
export async function loadAnchorRefsForRouteAudit(
  groups: readonly { label: string; dir: string }[],
  side: 0 | 1,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  const name = `plan.side${side}.anchor-assertions.json`
  for (const g of groups) {
    const refs: string[] = []
    try {
      const raw = JSON.parse(await readFile(join(g.dir, name), "utf-8")) as unknown
      if (isRecord(raw)) {
        const killMath = Array.isArray(raw.killMath) ? raw.killMath : []
        const comboLines = Array.isArray(raw.comboLines) ? raw.comboLines : []
        killMath.forEach((_, i) => refs.push(`anchor:${g.label}:killMath[${i}]`))
        comboLines.forEach((_, i) => refs.push(`anchor:${g.label}:comboLines[${i}]`))
      }
    } catch {
      // 无侧档 / 不可读：该组不提供 anchor 引用（route-audit 的 anchor 引用随之被拒）
    }
    out.set(g.label, refs)
  }
  return out
}
