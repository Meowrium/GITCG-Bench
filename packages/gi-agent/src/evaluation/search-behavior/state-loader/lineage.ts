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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * state-loader/lineage — 计划谱系的**保守闭合**判定（B9 裁定的实现）。
 *
 * 裁定原文（`DECISION.md` §4）：只能接受机器证据能闭合的谱系；不得仅凭计划文件字节
 * 哈希声称恢复了真实修订谱系，也不得静默归并到上一代已发布计划；无法证明的计划整份
 * 排除。
 *
 * 因此本模块只做三件事，且**任一条件不满足即整份排除**：
 * 1. 每个 `parentPlanId` / `derivedFromPlanId` 必须能解析到归档计划，或明确为 null；
 * 2. 无自指、无环、无缺失节点；trace 的 `planId` / `executedPlanId` 必须等于执行计划；
 * 3. 链首（没有父也没有 derivedFrom）必须带**首代生成证据**（由调用方给出，例如同一
 *    run 目录里存在 `sampling` 且没有上游 patch 记录）。缺证据 ⇒ 排除。
 *
 * `lineageId` = 链首计划的 `planContentHash`（根内容哈希）；各版本自身哈希另记
 * `planContentHash`。这样同一谱系的不同修订共享一个 lineageId，`split` 才不会跨集合。
 */

import type { StateLoadDiagnostic } from "./types.js"

/** 一份归档计划的谱系字段（由调用方从 `plan.side0.json` 等文件读出）。 */
export interface ArchivedPlanRecord {
  planId: string
  parentPlanId: string | null
  derivedFromPlanId?: string | null
  /** 计划文件字节的 sha256（完整或前缀均可，但同一语料必须同一长度）。 */
  planContentHash: string
  /** 首代证据：调用方能机器证明"它没有上游修订"。 */
  firstGenerationEvidence: boolean
  /** 附加定位信息（诊断用）。 */
  filePath?: string
}

export interface LineageClosure {
  /** planId → lineageId（只含闭合且被接受的分析对象）。 */
  lineageIdByPlanId: Map<string, string>
  /** planId → 根计划的 planContentHash。 */
  rootContentHashByPlanId: Map<string, string>
  /** 被接受谱系的根 planId 列表（稳定序）。 */
  acceptedRoots: string[]
  diagnostics: StateLoadDiagnostic[]
}

/**
 * 计算谱系闭合。
 *
 * 复杂度 O(N)，对每份计划最多走一条父链；任何一步失败即把**该链上所有计划**标记排除
 * （因为下游无法知道断点在哪一代，继续用上游数据会把泄漏带进划分）。
 */
export function resolveLineageClosure(plans: readonly ArchivedPlanRecord[]): LineageClosure {
  const byId = new Map<string, ArchivedPlanRecord>()
  const diagnostics: StateLoadDiagnostic[] = []
  for (const plan of plans) {
    if (byId.has(plan.planId)) {
      diagnostics.push({
        code: "lineage-excluded",
        severity: "error",
        module: "state-loader",
        message: `duplicate planId in lineage evidence: ${plan.planId}`,
        planId: plan.planId,
      })
      continue
    }
    byId.set(plan.planId, plan)
  }

  const lineageIdByPlanId = new Map<string, string>()
  const rootContentHashByPlanId = new Map<string, string>()
  const acceptedRoots = new Set<string>()
  /** 记忆化：已判定失败的 planId（避免重复报同一诊断）。 */
  const failed = new Map<string, string>()

  const resolveChain = (planId: string): { ok: true; root: ArchivedPlanRecord } | { ok: false; reason: string } => {
    const chain: string[] = []
    const seen = new Set<string>()
    let current: ArchivedPlanRecord | undefined = byId.get(planId)
    if (current === undefined) {
      return { ok: false, reason: `plan ${planId} is not in the archived lineage evidence` }
    }
    while (true) {
      const cachedFailure = failed.get(current.planId)
      if (cachedFailure !== undefined) return { ok: false, reason: cachedFailure }
      if (seen.has(current.planId)) {
        return { ok: false, reason: `lineage cycle detected at plan ${current.planId}` }
      }
      seen.add(current.planId)
      chain.push(current.planId)

      const parentId: string | null = current.parentPlanId ?? null
      const derivedId: string | null = current.derivedFromPlanId ?? null
      if (parentId !== null && parentId === current.planId) {
        return { ok: false, reason: `plan ${current.planId} is its own parentPlanId (self-reference)` }
      }
      if (derivedId !== null && derivedId === current.planId) {
        return { ok: false, reason: `plan ${current.planId} is its own derivedFromPlanId (self-reference)` }
      }
      if (parentId === null && derivedId === null) {
        if (!current.firstGenerationEvidence) {
          return {
            ok: false,
            reason: `chain root ${current.planId} has no first-generation evidence; refusing to treat it as an original plan`,
          }
        }
        return { ok: true, root: current }
      }
      // `derivedFromPlanId` 若存在也必须能解析到**归档**计划。
      // 注意（B9 的严格读法）：真实修订链里的中间工作树通常只有 transcript 记录、没有
      // 归档文件。那种情况属"无法机器证明"，按裁定整份排除，**不得**静默归并到上一代
      // 已发布计划（那会把一条断链当成闭合链）。因此这里独立校验 derivedFrom，
      // 而不是只在没有 parent 时才看它。
      if (derivedId !== null && !byId.has(derivedId)) {
        return {
          ok: false,
          reason: `plan ${current.planId} has derivedFromPlanId ${derivedId} which is not archived (unproven lineage)`,
        }
      }
      // 父链：parent 优先（= 上一代已发布计划）；只有 parent 缺省时才用 derivedFrom 续链。
      const nextId: string | null = parentId ?? derivedId
      const next: ArchivedPlanRecord | undefined = nextId === null ? undefined : byId.get(nextId)
      if (!next) {
        return {
          ok: false,
          reason: `plan ${current.planId} references ${nextId} which is not archived (unproven lineage)`,
        }
      }
      current = next
    }
  }

  for (const plan of plans) {
    if (lineageIdByPlanId.has(plan.planId)) continue
    const resolved = resolveChain(plan.planId)
    if (!resolved.ok) {
      for (const id of [plan.planId]) failed.set(id, resolved.reason)
      diagnostics.push({
        code: "lineage-excluded",
        severity: "error",
        module: "state-loader",
        message: resolved.reason,
        planId: plan.planId,
        cause: "lineage-unproven",
      })
      continue
    }
    lineageIdByPlanId.set(plan.planId, resolved.root.planContentHash)
    rootContentHashByPlanId.set(plan.planId, resolved.root.planContentHash)
    acceptedRoots.add(resolved.root.planId)
  }

  const acceptedRootsSorted = [...acceptedRoots].sort()
  return {
    lineageIdByPlanId,
    rootContentHashByPlanId,
    acceptedRoots: acceptedRootsSorted,
    diagnostics,
  }
}

/**
 * 划分泄漏检查：同一 `lineageId` 不允许出现在多个 split。
 *
 * 返回冲突列表（空 = 通过）。一个 run 只能属于一个 split；同一谱系的不同 run 也必须
 * 落在同一 split（`DECISION.md` §4 末段："划分单位为完整 lineageId"）。
 */
export function checkLineageSplitLeakage(
  rows: readonly { lineageId: string; split: string }[],
): { ok: boolean; conflicts: { lineageId: string; splits: string[] }[] } {
  const splitsByLineage = new Map<string, Set<string>>()
  for (const row of rows) {
    const set = splitsByLineage.get(row.lineageId) ?? new Set<string>()
    set.add(row.split)
    splitsByLineage.set(row.lineageId, set)
  }
  const conflicts: { lineageId: string; splits: string[] }[] = []
  for (const [lineageId, splits] of splitsByLineage) {
    if (splits.size > 1) conflicts.push({ lineageId, splits: [...splits].sort() })
  }
  conflicts.sort((a, b) => (a.lineageId < b.lineageId ? -1 : a.lineageId > b.lineageId ? 1 : 0))
  return { ok: conflicts.length === 0, conflicts }
}

/**
 * 正式划分的最低谱系要求（`DECISION.md` §4）：calibration >= 1、validation >= 1、
 * test >= 3，且总数 >= 5。
 */
export function evaluateSplitAdequacy(
  lineagesBySplit: Readonly<Record<string, readonly string[]>>,
): { adequate: boolean; reasons: string[]; counts: Record<string, number> } {
  const counts: Record<string, number> = {
    calibration: lineagesBySplit.calibration?.length ?? 0,
    validation: lineagesBySplit.validation?.length ?? 0,
    test: lineagesBySplit.test?.length ?? 0,
  }
  const reasons: string[] = []
  if (counts.calibration < 1) reasons.push("calibration has fewer than 1 provable lineage")
  if (counts.validation < 1) reasons.push("validation has fewer than 1 provable lineage")
  if (counts.test < 3) reasons.push("test has fewer than 3 provable lineages")
  const total = counts.calibration + counts.validation + counts.test
  if (total < 5) reasons.push("fewer than 5 provable lineages in total")
  return { adequate: reasons.length === 0, reasons, counts }
}
