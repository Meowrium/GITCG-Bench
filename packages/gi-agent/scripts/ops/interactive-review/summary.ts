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
 * 结果汇总生成器（P0-3 / P2-8 的汇总面；P1-8 的限制节素材）。
 *
 * 只根据**已落盘**的标注记录与逐拍证据汇总，做三件事：
 * 1. 头部登记：两侧计划身份（路径/planId/parentPlanId/armId/来源）、真实对手与计划
 *    自声明的差异、`p0_mulligan_deviated`、代码版本；
 * 2. 证据完备性：每拍 sigHash/traceSeq/候选/规则/thenMiss 是否可恢复，过滤前 vs
 *    过滤后分别计数（旧记录与新证据分开，不合并分母）；
 * 3. 自声明约束核对：`global:23` 这类规则命中的拍是否满足它自己写的 `when`。
 *
 * 生成器**不写** `summary-20261116.md`（那份文档的编辑权归 P0-2/P1-8 的实施任务）；
 * 需要落地时把本函数的输出交给该任务，或写到本任务自己的临时目录。
 */

import type { ArmPlans } from "./plan-identity.js"
import { checkPlanIdentity, knownPlanIdsForSide } from "./plan-identity.js"
import type { ConstraintFailure, RecoverabilityReport } from "./evidence.js"
import { CONSTRAINT_FIELDS, checkMatchedRuleConstraints, recoverabilityOf, validateTickEvidence } from "./evidence.js"
import type { Finding, OpponentRecord, PlanIdentity, ReviewRecordV2, TickEvidenceV1 } from "./schema.js"
import { FAILURE_TYPES } from "./schema.js"
import { findRecordIdentityConfusions, sideOf } from "./legacy.js"
import {
  ANNOTATION_SPEC_VERSION,
  CAPABILITY_INVENTORY,
  SECOND_REVIEW_POLICY,
  auditAnnotations,
  capabilityClassOf,
  canonicalFailureTypes,
  correctionViews,
  effectiveRecords,
  evidenceGradeOf,
  liveNumberClaims,
  secondReviewCoverage,
} from "./annotation-spec.js"

/** session 级登记（驱动在开局写一份；离线汇总可直接传入） */
export interface SessionMeta {
  session: string
  game: string | null
  /** 两侧计划身份（0 = 计划驱动方，1 = 对手） */
  plans: PlanIdentity[]
  opponent: OpponentRecord | null
  p0MulliganDeviated: boolean | null
  p0MulliganDeviatedSource: string
  codeVersion: TickEvidenceV1["codeVersion"] | null
}

export interface SummaryInput {
  meta: SessionMeta
  /** 标注记录（可含旧记录升级后的形态；无 side 的会话级行也会被统计） */
  records: ReviewRecordV2[]
  /** 逐拍证据（旧会话可为空数组） */
  ticks: TickEvidenceV1[]
  /** 计划 JSON（用于自声明约束核对；缺省 = 跳过该检查并记入限制） */
  planJson?: unknown
  registry?: ArmPlans[]
  /** 旧会话的行构成口径（如 22 决策 + 1 game_result + 1 followup_check）；缺省 = 不判 */
  expectedRows?: { decision: number; gameResult: number; followupCheck: number }
}

export interface EvidenceSummary {
  tickFiles: number
  /** 每拍必备面全部可恢复的拍数 */
  completeTicks: number
  perTick: RecoverabilityReport[]
  /** 过滤前可恢复拍数 */
  beforeFilter: number
  /** 过滤后可恢复拍数 */
  afterFilter: number
  /** 旧/新记录各自的 sigHash/traceSeq 缺失计数 */
  records: {
    total: number
    decisionRecords: number
    /** 旧格式（无 recordVersion）的**决策记录**条数 */
    legacy: number
    modern: number
    /** 会话级行（game_result / followup_check / correction）条数 */
    otherRows: number
    sigHashNull: number
    traceSeqNull: number
    tickLinked: number
  }
  validationErrors: { tick: number; code: string; field: string; message: string }[]
  gaps: string[]
}

export interface SessionSummary {
  session: string
  game: string | null
  plans: {
    side: 0 | 1
    path: string
    planId: string | null
    parentPlanId: string | null
    armId: string | null
    source: string
    declaredOpponent: string | null
    knownPlanIdsForSide: string[]
  }[]
  opponent: OpponentRecord | null
  p0MulliganDeviated: { value: boolean | null; source: string; retrievable: boolean }
  codeVersion: TickEvidenceV1["codeVersion"] | null
  distribution: {
    verdict: Record<string, number>
    expressibility: Record<string, number>
    treeAvailability: Record<string, number>
    failureType: Record<string, number>
    failureTypeAssignments: number
    /** 与 P2-7 的 24 次赋值口径对齐用；不等于决策点数 */
  }
  identity: {
    findings: { source: string; index: number | null; side: 0 | 1 | null; findings: Finding[] }[]
    warnings: string[]
    ok: boolean
    /** 没有对应 correction 的身份错误条数（ok=false 但全部已更正时为 0） */
    unresolved: number
  }
  constraints: {
    checked: number
    failures: ConstraintFailure[]
    skipped: string[]
  }
  /** 标注口径（P2-7）：能力分类、证据等级、规范化的 failureType、第二复核覆盖 */
  annotation: {
    specVersion: number
    capabilityClass: Record<string, number>
    evidenceGrade: Record<string, number>
    /** 规范 12 值上的赋值次数（历史标签已映射） */
    failureTypeCanonical: Record<string, number>
    /** 原文赋值次数（可重叠，24）与映射去重后的次数 */
    failureTypeAssignmentTotals: { raw: number; canonical: number }
    /** 历史标签 → 规范值的映射明细（原名保留） */
    failureTypeAliased: { from: string; to: string }[]
    /** 既不在规范枚举也不在历史映射里的标签 */
    failureTypeUnmapped: string[]
    /** 第二复核覆盖（human_better / tree_better）：`recorded` ≠ 人工通过，限定复核见 `qualified` */
    secondReview: {
      required: number
      recorded: number
      missing: { ref: string; verdict: string }[]
      qualified: {
        ref: string
        reviewer: string
        verdict: string
        basis: string | null
        scope: string[]
        notCovering: string[]
        source: string | null
      }[]
    }
    /** 实时数值但无逐拍证据的记录（必须按转录等级引用） */
    liveNumberRecordsWithoutTick: { ref: string; claims: string[] }[]
    /** 追加 correction 的归一化视图（原文不改） */
    corrections: { ref: string | null; record: string | null; field: string; prior: string; corrected: string }[]
    /** 应用可机械化 correction 后的 verdict 分布（`distribution.verdict` 仍是原文） */
    effectiveVerdict: Record<string, number>
    /** 能力清单条目 id（审查清单顺序） */
    capabilityInventory: string[]
  }
  /** 标注审计发现（P2-7 的判定结果；error 会阻止对外报告） */
  audit: Finding[]
  evidence: EvidenceSummary
  limitations: string[]
}

/** 决策记录 = 有自己 `side` 的行；会话级行（game_result / followup_check / correction）不算 */
const isDecisionRecord = (r: ReviewRecordV2): boolean =>
  (r.side === 0 || r.side === 1) && r.kind !== "game_result" && r.kind !== "followup_check" && r.kind !== "correction"

const count = (values: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const v of values) out[v] = (out[v] ?? 0) + 1
  return out
}

const sortedCounts = (m: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])))

export function summarizeSession(input: SummaryInput): SessionSummary {
  const { meta, records, ticks } = input
  // 决策记录 = 带自己 `side` 的行；`game_result` 的 `humanSide` 只说明人类坐哪一侧，
  // 不是拍内记录，不能进 verdict/failureType 分母。
  const decisionRecords = records.filter((r) => r.side === 0 || r.side === 1)
  // 版本分母只按**决策记录**算：追加的 correction / game_result / followup_check 是
  // 会话级行，混进去会把"旧格式 22 条"说成 28 条。
  const legacy = decisionRecords.filter((r) => (r as unknown as Record<string, unknown>).recordVersion === undefined)
  const modern = decisionRecords.length - legacy.length
  const otherRows = records.length - decisionRecords.length

  const verdict = count(decisionRecords.map((r) => String(r.verdict ?? "unknown")))
  const expressibility = count(
    decisionRecords.filter((r) => r.expressibility !== undefined).map((r) => String(r.expressibility)),
  )
  const treeAvailability = count(decisionRecords.map((r) => String(r.treeAvailability ?? "unknown")))
  const failureTypeFlat = decisionRecords.flatMap((r) => (Array.isArray(r.failureType) ? r.failureType.map(String) : []))
  const failureType = Object.fromEntries(
    FAILURE_TYPES.map((t) => [t, failureTypeFlat.filter((v) => v === t).length]).filter(([, n]) => (n as number) > 0),
  ) as Record<string, number>

  // 身份检查：两侧各查一次 + 记录级错误归属扫描
  const identityFindings: SessionSummary["identity"]["findings"] = []
  const identityWarnings: string[] = []
  const registry = input.registry ?? []
  for (const plan of meta.plans) {
    const all = [
      ...plan.identityFindings.map((f) => ({ code: "identity-findings", severity: "error" as const, field: "plan", message: f })),
      ...checkPlanIdentity(plan, registry),
    ]
    const errors = all.filter((f) => f.severity === "error")
    for (const w of all.filter((f) => f.severity === "warning")) {
      identityWarnings.push(`plan.side${plan.side} ${w.code}: ${w.message}`)
    }
    if (errors.length > 0) identityFindings.push({ source: `plan.side${plan.side}`, index: null, side: plan.side, findings: errors })
  }
  for (const hit of findRecordIdentityConfusions(records, registry)) {
    identityFindings.push({ source: "record", index: hit.index, side: hit.side, findings: hit.findings })
  }

  const validationErrors: EvidenceSummary["validationErrors"] = []
  const perTick: RecoverabilityReport[] = []
  for (const t of ticks) {
    for (const f of validateTickEvidence(t).filter((x) => x.severity === "error")) {
      validationErrors.push({ tick: t.tick, code: f.code, field: f.field, message: f.message })
    }
    perTick.push(recoverabilityOf(t))
  }
  const completeTicks = perTick.filter((p) => p.beforeFilter && p.afterFilter && p.playerView && p.postRedactionState).length

  const gaps: string[] = []
  for (const p of perTick) for (const g of p.gaps) gaps.push(`tick ${p.tick}: ${g}`)

  // 已追加 correction 的错误归属：原文仍错，但必须说明"有人已更正"，避免读者以为无人处理
  const corrections = records.filter((r) => {
    const o = r as unknown as Record<string, unknown>
    return o.kind === "correction"
  }) as unknown as Record<string, unknown>[]
  const correctionNoteFor = (index: number): string | null => {
    const rec = records[index] as unknown as Record<string, unknown>
    const ref = `#${index + 1}`
    const hit = corrections.find((c) => {
      const target = c.target && typeof c.target === "object" ? (c.target as Record<string, unknown>) : {}
      const tRef = typeof target.ref === "string" ? target.ref : ""
      const tRecord = typeof target.record === "string" ? target.record : ""
      return tRef === ref || (tRecord === "game_result" && rec.kind === "game_result")
    })
    if (!hit) return null
    const fixed = typeof hit.corrected === "string" ? hit.corrected : String(hit.field ?? "")
    return `该行已追加 correction（更正为：${fixed.slice(0, 160)}），原文仍保留、不得当作证据`
  }
  const sigHashNull = decisionRecords.filter((r) => r.sigHash === null || r.sigHash === undefined).length
  const traceSeqNull = decisionRecords.filter((r) => r.traceSeq === null || r.traceSeq === undefined).length
  const tickLinked = decisionRecords.filter((r) => typeof r.tick === "number").length
  if (decisionRecords.length > 0 && sigHashNull > 0) {
    gaps.push(`${sigHashNull}/${decisionRecords.length} 条标注记录的 sigHash 为 null（旧记录无逐拍 trace）`)
  }
  if (decisionRecords.length > 0 && traceSeqNull > 0) {
    gaps.push(`${traceSeqNull}/${decisionRecords.length} 条标注记录的 traceSeq 为 null（旧记录无逐拍 trace）`)
  }

  const constraints = input.planJson === undefined
    ? { checked: 0, failures: [] as ConstraintFailure[], skipped: ["未提供计划 JSON，跳过自声明约束核对"] }
    : checkMatchedRuleConstraints(input.planJson, ticks)

  const limitations: string[] = []
  limitations.push(
    `逐拍证据 ${ticks.length} 份；标注记录 ${decisionRecords.length} 条（v2 ${modern} / 旧格式 ${legacy.length}），另有会话级行 ${otherRows} 条。两套分母不合并。`,
  )
  if (ticks.length === 0) {
    limitations.push("本会话没有逐拍证据文件：matchedRule/fallbackUsed/thenMiss/sigHash/traceSeq 一律不可复核，旧记录里的相应结论只能按转录对待。")
  } else if (completeTicks < ticks.length) {
    limitations.push(`${ticks.length - completeTicks}/${ticks.length} 份逐拍证据的完整面未齐（见 gaps）。`)
  }
  if (meta.opponent && meta.opponent.matchesDeclared === false) {
    limitations.push(
      `计划自声明对手 = ${meta.opponent.declaredKind ?? "未知"}，真实对手 = ${meta.opponent.driver}${meta.opponent.characterDefIds ? `（角色 ${meta.opponent.characterDefIds.join("/")}）` : ""}：针对性规则的前提不成立。`,
    )
  }
  if (meta.p0MulliganDeviated === null) {
    limitations.push(`p0 起手偏离不可判（来源 ${meta.p0MulliganDeviatedSource}）：不得据此宣称偏离或未偏离。`)
  } else if (meta.p0MulliganDeviated) {
    limitations.push(`p0 起手偏离 = true（来源 ${meta.p0MulliganDeviatedSource}）：本局起手不是计划写的那一手。`)
  }
  for (const f of constraints.failures) limitations.push(`自声明约束矛盾：${f.message}`)
  // 跳过的条件按"字段"归并：逐条列会把限制节撑成几十行，且信息量重复
  const skippedByField = new Map<string, string[]>()
  for (const s of constraints.skipped) {
    const [ruleKey, ...rest] = s.split(".")
    const field = rest.join(".") || "其它"
    const list = skippedByField.get(field) ?? []
    list.push(ruleKey)
    skippedByField.set(field, list)
  }
  for (const [field, ruleKeys] of skippedByField) {
    limitations.push(
      `约束核对跳过（字段不在本检查支持集 ${CONSTRAINT_FIELDS.join("/")} 内）：${field} ← ${[...new Set(ruleKeys)].join(", ")}`,
    )
  }
  for (const idf of identityFindings) {
    const note = idf.index === null ? null : correctionNoteFor(idf.index)
    for (const f of idf.findings) {
      limitations.push(`身份错误（${idf.source}${idf.index === null ? "" : ` #${idf.index + 1}`}）：${f.message}`)
    }
    if (note) limitations.push(`更正状态：${note}`)
  }
  for (const w of identityWarnings) limitations.push(`身份提示：${w}`)

  // ── 标注口径（P2-7）：能力分类 / 证据等级 / 规范化 failureType / 第二复核 ──
  // 有效视图 = 原记录 + 可机械化的 correction（verdict / expressibility / capabilityClass）；
  // 原记录保持不动：`distribution` 仍按原文统计，`annotation` 用有效视图，两者在汇总里并列列出。
  const correctionList = correctionViews(records)
  const effective = effectiveRecords(records)
  const effectiveDecisions = effective.filter(isDecisionRecord)
  // 逐拍证据按 `tick` 对齐记录下标：只有真的指向已落盘证据的记录才算可复算。
  const tickLinkedIndices = new Set<number>()
  effective.forEach((r, i) => {
    if (typeof r.tick === "number" && ticks.some((t) => t.tick === r.tick)) tickLinkedIndices.add(i)
  })
  const capabilityClassCounts: Record<string, number> = {}
  const evidenceGradeCounts: Record<string, number> = {}
  const liveNumberRecordsWithoutTick: { ref: string; claims: string[] }[] = []
  effective.forEach((r, i) => {
    if (!isDecisionRecord(r)) return
    const cls = r.capabilityClass ?? capabilityClassOf(r.expressibility) ?? "unclassified"
    capabilityClassCounts[String(cls)] = (capabilityClassCounts[String(cls)] ?? 0) + 1
    const grade = r.evidenceGrade ?? evidenceGradeOf(r, { hasTickEvidence: tickLinkedIndices.has(i) })
    evidenceGradeCounts[String(grade)] = (evidenceGradeCounts[String(grade)] ?? 0) + 1
    const claims = liveNumberClaims(r.evidence ?? [])
    if (claims.length > 0 && grade !== "recomputable") liveNumberRecordsWithoutTick.push({ ref: "#" + (i + 1), claims })
  })
  const aliasHits: { from: string; to: string }[] = []
  const unmapped: string[] = []
  const canonicalCounts: Record<string, number> = {}
  for (const r of effectiveDecisions) {
    const mapped = canonicalFailureTypes((r.failureType ?? []).map(String))
    for (const t of mapped.canonical) canonicalCounts[t] = (canonicalCounts[t] ?? 0) + 1
    for (const a of mapped.aliased) if (!aliasHits.some((x) => x.from === a.from)) aliasHits.push(a)
    for (const u of mapped.unmapped) if (!unmapped.includes(u)) unmapped.push(u)
  }
  const reviewCoverage = secondReviewCoverage(effective)
  const effectiveVerdictCounts = sortedCounts(count(effectiveDecisions.map((r) => String(r.verdict))))
  const audit = auditAnnotations({
    records: effective,
    tickLinkedIndices,
    expectedRows: input.expectedRows,
  })

  const capText = Object.entries(capabilityClassCounts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ")
  limitations.push(
    `能力分类（P2-7）：${capText || "（无）"}。把「树没这么做」写成「不可表达」之前必须先对照能力清单 ${CAPABILITY_INVENTORY.length} 项（ActionSpec/declareEnd、kills/damage_min、GamePlanV2 script.steps、同名支援共存、存在性字段、奇偶枚举）；能对上任一项就属当前计划未写。`,
  )
  const gradeText = Object.entries(evidenceGradeCounts)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, v]) => `${k} ${v}`)
    .join(" · ")
  limitations.push(
    `证据等级（P1-8）：${gradeText || "（无）"}。没有逐拍快照的实时读数一律按 transcript-consistent-not-recomputable 引用（本会话 ${liveNumberRecordsWithoutTick.length} 条记录含此类数值：${liveNumberRecordsWithoutTick.slice(0, 8).map((x) => x.ref).join(" ") || "（无）"}${liveNumberRecordsWithoutTick.length > 8 ? " …" : ""}）；费用与卡牌机制可从静态代码推导的读数单列，不混入可复算。`,
  )
  const requiredVerdicts = SECOND_REVIEW_POLICY.requiredFor as readonly string[]
  const qualifiedOnRequired = reviewCoverage.qualified.filter((q) => requiredVerdicts.includes(q.verdict)).length
  const qualifiedText = reviewCoverage.qualified.length === 0
    ? ""
    : `；限定复核共 ${reviewCoverage.qualified.length} 条（${reviewCoverage.qualified.map((q) => `${q.ref} verdict=${q.verdict} reviewer=${q.reviewer}${q.source ? ` source=${q.source}` : ""} scope=${q.scope.join(",") || "-"} basis=${q.basis ?? "-"}`).join("；")}），其中 ${qualifiedOnRequired} 条落在 ${SECOND_REVIEW_POLICY.requiredFor.join(" / ")} 上、${reviewCoverage.qualified.length - qualifiedOnRequired} 条记录降级判定——限定复核不是人工通过，只确认 scope 列出的当拍结论，notCovering 内的结论仍不得引用`
  limitations.push(
    `第二复核（P2-7）：${SECOND_REVIEW_POLICY.requiredFor.join(" / ")} 共 ${reviewCoverage.required} 条，已记录复核 ${reviewCoverage.recorded} 条${qualifiedText}${reviewCoverage.missing.length > 0 ? `；未复核：${reviewCoverage.missing.map((m) => `${m.ref}(${m.verdict})`).join(" ")}，未复核判定不得当结论引用` : ""}。` ,
  )
  if (aliasHits.length > 0) {
    limitations.push(`failureType 历史标签已映射（原名保留）：${aliasHits.map((a) => `${a.from}→${a.to}`).join("，")}。`)
  }
  if (unmapped.length > 0) limitations.push(`failureType 有未映射标签：${unmapped.join("，")}（必须补映射或改用规范值）。`)
  if (correctionList.length > 0) {
    const verdictText = Object.entries(effectiveVerdictCounts).map(([k, v]) => `${k} ${v}`).join(" · ")
    limitations.push(
      `已追加 correction ${correctionList.length} 条（原文不改，汇总用有效视图）：${correctionList.map((c) => `${c.ref ?? c.record ?? "?"}.${c.field}`).join("、")}；有效 verdict：${verdictText}。`,
    )
  }
  const auditErrors = audit.filter((f) => f.severity === "error")
  if (auditErrors.length > 0) {
    limitations.push(`标注审计 error ${auditErrors.length} 条（${[...new Set(auditErrors.map((f) => f.code))].join(", ")}）：详见 summary.audit，未清零前不得对外报告判定分布。`)
  }

  return {
    session: meta.session,
    game: meta.game,
    plans: meta.plans.map((p) => ({
      side: p.side,
      path: p.path,
      planId: p.planId,
      parentPlanId: p.parentPlanId,
      armId: p.armId,
      source: p.source,
      declaredOpponent: p.declaredOpponent,
      knownPlanIdsForSide: knownPlanIdsForSide(registry, p.side),
    })),
    opponent: meta.opponent,
    p0MulliganDeviated: {
      value: meta.p0MulliganDeviated,
      source: meta.p0MulliganDeviatedSource,
      retrievable: meta.p0MulliganDeviated !== null || meta.p0MulliganDeviatedSource !== "legacy-not-recorded",
    },
    codeVersion: meta.codeVersion,
    distribution: {
      verdict: sortedCounts(verdict),
      expressibility: sortedCounts(expressibility),
      treeAvailability: sortedCounts(treeAvailability),
      failureType: sortedCounts(failureType),
      failureTypeAssignments: failureTypeFlat.length,
    },
    identity: {
      findings: identityFindings,
      warnings: identityWarnings,
      ok: identityFindings.length === 0,
      unresolved: identityFindings.filter((f) => f.index === null || correctionNoteFor(f.index) === null).length,
    },
    constraints,
    annotation: {
      specVersion: ANNOTATION_SPEC_VERSION,
      capabilityClass: Object.fromEntries(Object.entries(capabilityClassCounts).sort((a, b) => b[1] - a[1])),
      evidenceGrade: Object.fromEntries(Object.entries(evidenceGradeCounts).sort((a, b) => b[1] - a[1])),
      failureTypeCanonical: Object.fromEntries(Object.entries(canonicalCounts).sort((a, b) => b[1] - a[1])),
      failureTypeAssignmentTotals: {
        raw: failureTypeFlat.length,
        canonical: Object.values(canonicalCounts).reduce((a, b) => a + b, 0),
      },
      failureTypeAliased: aliasHits,
      failureTypeUnmapped: unmapped,
      secondReview: {
        required: reviewCoverage.required,
        recorded: reviewCoverage.recorded,
        missing: reviewCoverage.missing,
        qualified: reviewCoverage.qualified,
      },
      liveNumberRecordsWithoutTick,
      corrections: correctionList.map((c) => ({ ref: c.ref, record: c.record, field: c.field, prior: c.prior, corrected: c.corrected })),
      effectiveVerdict: effectiveVerdictCounts,
      capabilityInventory: CAPABILITY_INVENTORY.map((c) => c.id),
    },
    audit,
    evidence: {
      tickFiles: ticks.length,
      completeTicks,
      perTick,
      beforeFilter: perTick.filter((p) => p.beforeFilter).length,
      afterFilter: perTick.filter((p) => p.afterFilter).length,
      records: {
        total: records.length,
        decisionRecords: decisionRecords.length,
        legacy: legacy.length,
        modern,
        otherRows,
        sigHashNull,
        traceSeqNull,
        tickLinked,
      },
      validationErrors,
      gaps,
    },
    limitations,
  }
}

const kv = (m: Record<string, number>): string =>
  Object.entries(m).length === 0 ? "（无）" : Object.entries(m).map(([k, v]) => `${k} ${v}`).join(" · ")

/** 渲染成 markdown 片段（头部登记 + 证据 + 限制）；调用方决定落到哪个文件 */
export function renderSummaryMarkdown(s: SessionSummary): string {
  const lines: string[] = []
  lines.push(`## 会话汇总（${s.session}${s.game ? ` · ${s.game}` : ""}）`)
  lines.push("")
  lines.push("### 计划身份与来源")
  lines.push("")
  lines.push("| 侧 | 计划路径 | planId | parentPlanId | armId | 来源 | 自声明对手 |")
  lines.push("|---|---|---|---|---|---|---|")
  for (const p of s.plans) {
    lines.push(`| ${p.side} | \`${p.path}\` | ${p.planId ?? "null"} | ${p.parentPlanId ?? "null"} | ${p.armId ?? "null"} | ${p.source} | ${p.declaredOpponent ?? "null"} |`)
  }
  lines.push("")
  if (s.opponent) {
    lines.push(
      `真实对手：${s.opponent.driver}；牌组 ${s.opponent.deckCode ? `\`${s.opponent.deckCode}\`` : "null"}；角色 ${s.opponent.characterDefIds?.join("/") ?? "null"}；与自声明一致 = ${String(s.opponent.matchesDeclared)}（依据 ${s.opponent.basis}）`,
    )
    lines.push("")
  }
  lines.push(
    `p0 起手偏离：${s.p0MulliganDeviated.value === null ? "null" : String(s.p0MulliganDeviated.value)}（来源 ${s.p0MulliganDeviated.source}）`,
  )
  if (s.codeVersion) {
    lines.push(
      `代码版本：${s.codeVersion.gitBranch ?? "null"}@${s.codeVersion.gitCommit?.slice(0, 12) ?? "null"}${s.codeVersion.gitDirty ? "（工作树有未提交改动）" : ""}；驱动 \`${s.codeVersion.driver}\`；数据 ${s.codeVersion.gameVersion ?? "null"}`,
    )
  }
  lines.push("")
  lines.push("### 标注分布")
  lines.push("")
  lines.push(`verdict：${kv(s.distribution.verdict)}`)
  lines.push("")
  lines.push(`expressibility：${kv(s.distribution.expressibility)}`)
  lines.push("")
  lines.push(`treeAvailability：${kv(s.distribution.treeAvailability)}`)
  lines.push("")
  lines.push(
    `failureType：${kv(s.distribution.failureType)}（标签赋值 ${s.distribution.failureTypeAssignments} 次，可重叠，不等于决策点数）`,
  )
  lines.push("")
  lines.push(`verdict（有效视图，应用 correction 后）：${kv(s.annotation.effectiveVerdict)}`)
  lines.push(
    `failureType（规范 12 值，映射并去重后 ${s.annotation.failureTypeAssignmentTotals.canonical} 次；原文 ${s.annotation.failureTypeAssignmentTotals.raw} 次）：${kv(s.annotation.failureTypeCanonical)}`,
  )
  if (s.annotation.corrections.length > 0) {
    lines.push("")
    lines.push("**已追加 correction（原文不改）**")
    lines.push("")
    lines.push("| 目标 | 字段 | 原值 | 更正值 |")
    lines.push("|---|---|---|---|")
    for (const c of s.annotation.corrections) {
      lines.push(`| ${c.ref ?? c.record ?? "?"} | ${c.field} | ${c.prior.slice(0, 60)} | ${c.corrected.slice(0, 90)} |`)
    }
  }
  if (s.annotation.failureTypeAliased.length > 0) {
    lines.push("")
    lines.push(`历史映射：${s.annotation.failureTypeAliased.map((a) => `${a.from}→${a.to}`).join("，")}（原名保留，不并入枚举）`)
  }
  lines.push("")
  lines.push("### 标注口径（P2-7）")
  lines.push("")
  lines.push(`口径版本 v${s.annotation.specVersion}；能力分类：${kv(s.annotation.capabilityClass)}`)
  lines.push("")
  lines.push(`证据等级：${kv(s.annotation.evidenceGrade)}`)
  if (s.annotation.liveNumberRecordsWithoutTick.length > 0) {
    lines.push("")
    lines.push(
      `含实时数值但无逐拍证据的记录（只能按「转录一致、无法独立复算」引用）：${s.annotation.liveNumberRecordsWithoutTick.map((x) => `${x.ref}(${x.claims.join("/")})`).join("；")}`,
    )
  }
  lines.push("")
  lines.push(
    `第二复核：${SECOND_REVIEW_POLICY.requiredFor.join(" / ")} 共 ${s.annotation.secondReview.required} 条，已记录复核 ${s.annotation.secondReview.recorded} 条${s.annotation.secondReview.missing.length > 0 ? `；未复核 ${s.annotation.secondReview.missing.map((m) => `${m.ref}(${m.verdict})`).join(" ")}` : ""}。**已记录复核 ≠ 人工通过**。` ,
  )
  for (const q of s.annotation.secondReview.qualified) {
    const onRequired = (SECOND_REVIEW_POLICY.requiredFor as readonly string[]).includes(q.verdict)
    lines.push(
      `- 限定复核 ${q.ref}（${onRequired ? "落在必需判定上" : "记录降级判定，不是人工通过"}）：reviewer=${q.reviewer}${q.source ? ` source=${q.source}` : ""} verdict=${q.verdict} basis=${q.basis ?? "-"} scope=${q.scope.join(",") || "-"}；不覆盖：${q.notCovering.join(", ") || "（未写，审计报错）"}` ,
    )
  }
  lines.push("")
  lines.push("**审查清单（P0-6：说「不可表达 / 需新增字段」前逐项对照）**")
  lines.push("")
  lines.push("| id | 既有能力 | 可以怎么写 | 常见错判 |")
  lines.push("|---|---|---|---|")
  for (const item of CAPABILITY_INVENTORY) {
    lines.push(`| ${item.id} | ${item.capability} | ${item.expressibleAs} | ${item.counterexample} |`)
  }
  lines.push("")
  if (s.audit.length > 0) {
    lines.push("**标注审计发现**")
    lines.push("")
    for (const f of s.audit.slice(0, 20)) lines.push(`- [${f.severity}] ${f.code}（${f.field}）：${f.message}`)
    lines.push("")
  }
  lines.push("### 逐拍证据完备性")
  lines.push("")
  const e = s.evidence
  lines.push(
    `逐拍文件 ${e.tickFiles} 份，完整面 ${e.completeTicks}/${e.tickFiles}；过滤前可恢复 ${e.beforeFilter}/${e.tickFiles}，过滤后可恢复 ${e.afterFilter}/${e.tickFiles}。`,
  )
  lines.push(
    `标注记录 ${e.records.decisionRecords} 条（旧格式 ${e.records.legacy}；会话级行 ${e.records.otherRows}）：sigHash 缺失 ${e.records.sigHashNull}、traceSeq 缺失 ${e.records.traceSeqNull}、已关联逐拍证据 ${e.records.tickLinked}。`,
  )
  lines.push("")
  lines.push(`自声明约束核对：检查 ${s.constraints.checked} 条条件，矛盾 ${s.constraints.failures.length} 处。`)
  for (const f of s.constraints.failures) lines.push(`- ${f.message}`)
  lines.push("")
  lines.push("### 限制")
  lines.push("")
  for (const l of s.limitations) lines.push(`- ${l}`)
  lines.push("")
  return lines.join("\n")
}
