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
 * pattern-metrics — `plan:pattern-stats` 报告的聚合层（纯函数，2026-09-15 从
 * `run-plan-pattern-stats.ts` 抽出，理由与 `pattern-bucket.ts` 同：CLI 顶部 `main()`
 * 不可 import，抽出的模块可被 vitest 直接钉住）。
 *
 * 每棵树 → 一个 `Metrics` 累加器（`addMetrics`），再按 bucket / dataset / form / arm /
 * rollup 合并（`mergeInto`），最后 `view()` 附比率。**旗标链探针（2026-09-15）**：
 * 逐树求和 pattern-stats.ts 的 `PlanPatternStats.sequenceChains`，并计
 * `zeroChainTrees`（该桶内 `flagChains === 0` 的树数）——旧 report.json 消费侧对
 * 这些键按缺字段 = 0 读。
 */

import type { PlanPatternStats } from "../pattern-stats.js"

export interface Metrics {
  trees: number
  rules: number
  planBytes: number
  crossScopeGroups: number
  crossScopeExtra: number
  hoistCandidates: number
  subsetPairs: number
  cloneFamilies: number
  cloneCoveredRules: number
  cloneMaxSize: number
  idSkillDefId: number
  idHasCard: number
  trivialSoleTotalGE1: number
  trivialDoubleDice: number
  mulliganBoilerplate: number
  reasonChars: number
  // ── 旗标链探针（2026-09-15；见 pattern-stats.ts 的 SequenceChainStats）──
  /** 该桶内 flagChains === 0 的树数（"完全没有旗标链"的树占比探针） */
  zeroChainTrees: number
  flagWriters: number
  flagReaders: number
  flagChains: number
  deadEndFlags: number
  orphanReads: number
  dilutedSequenceReads: number
  inverseReadPairs: number
  saturationGateSetups: number
}

export function zeroMetrics(): Metrics {
  return {
    trees: 0,
    rules: 0,
    planBytes: 0,
    crossScopeGroups: 0,
    crossScopeExtra: 0,
    hoistCandidates: 0,
    subsetPairs: 0,
    cloneFamilies: 0,
    cloneCoveredRules: 0,
    cloneMaxSize: 0,
    idSkillDefId: 0,
    idHasCard: 0,
    trivialSoleTotalGE1: 0,
    trivialDoubleDice: 0,
    mulliganBoilerplate: 0,
    reasonChars: 0,
    zeroChainTrees: 0,
    flagWriters: 0,
    flagReaders: 0,
    flagChains: 0,
    deadEndFlags: 0,
    orphanReads: 0,
    dilutedSequenceReads: 0,
    inverseReadPairs: 0,
    saturationGateSetups: 0,
  }
}

export function addMetrics(a: Metrics, s: PlanPatternStats, bytes: number): void {
  a.trees++
  a.rules += s.totalRules
  a.planBytes += bytes
  a.crossScopeGroups += s.crossScopeDup.groups
  a.crossScopeExtra += s.crossScopeDup.extraInstances
  a.hoistCandidates += s.crossScopeDup.hoistCandidates.length
  a.subsetPairs += s.subsetPairs.count
  a.cloneFamilies += s.cloneFamilies.count
  a.cloneCoveredRules += s.cloneFamilies.coveredRules
  a.cloneMaxSize = Math.max(a.cloneMaxSize, s.cloneFamilies.maxSize)
  a.idSkillDefId += s.idRedundancy.skillDefId
  a.idHasCard += s.idRedundancy.hasCard
  a.trivialSoleTotalGE1 += s.trivialDiceGate.soleTotalGE1
  a.trivialDoubleDice += s.trivialDiceGate.doubleDice
  a.mulliganBoilerplate += s.mulliganBoilerplate
  a.reasonChars += s.reason.totalChars
  // 旗标链探针（2026-09-15）：逐树求和 + zeroChainTrees（flagChains === 0 的树）
  const seq = s.sequenceChains
  if (seq.flagChains === 0) a.zeroChainTrees++
  a.flagWriters += seq.flagWriters
  a.flagReaders += seq.flagReaders
  a.flagChains += seq.flagChains
  a.deadEndFlags += seq.deadEndFlags
  a.orphanReads += seq.orphanReads
  a.dilutedSequenceReads += seq.dilutedSequenceReads
  a.inverseReadPairs += seq.inverseReadPairs
  a.saturationGateSetups += seq.saturationGateSetups
}

export function mergeInto(a: Metrics, b: Metrics): void {
  a.trees += b.trees
  a.rules += b.rules
  a.planBytes += b.planBytes
  a.crossScopeGroups += b.crossScopeGroups
  a.crossScopeExtra += b.crossScopeExtra
  a.hoistCandidates += b.hoistCandidates
  a.subsetPairs += b.subsetPairs
  a.cloneFamilies += b.cloneFamilies
  a.cloneCoveredRules += b.cloneCoveredRules
  a.cloneMaxSize = Math.max(a.cloneMaxSize, b.cloneMaxSize)
  a.idSkillDefId += b.idSkillDefId
  a.idHasCard += b.idHasCard
  a.trivialSoleTotalGE1 += b.trivialSoleTotalGE1
  a.trivialDoubleDice += b.trivialDoubleDice
  a.mulliganBoilerplate += b.mulliganBoilerplate
  a.reasonChars += b.reasonChars
  a.zeroChainTrees += b.zeroChainTrees
  a.flagWriters += b.flagWriters
  a.flagReaders += b.flagReaders
  a.flagChains += b.flagChains
  a.deadEndFlags += b.deadEndFlags
  a.orphanReads += b.orphanReads
  a.dilutedSequenceReads += b.dilutedSequenceReads
  a.inverseReadPairs += b.inverseReadPairs
  a.saturationGateSetups += b.saturationGateSetups
}

/** 比率视图（分母为 0 时 null，避免 NaN 进报告） */
export interface MetricsView extends Metrics {
  crossScopeDupRate: number | null
  subsetPairsPerTree: number | null
  cloneCoverageRate: number | null
  doubleDiceRate: number | null
  charsPerRule: number | null
  reasonShareOfBytes: number | null
}

function rate(n: number, d: number): number | null {
  return d > 0 ? n / d : null
}

export function view(m: Metrics): MetricsView {
  return {
    ...m,
    crossScopeDupRate: rate(m.crossScopeExtra, m.rules),
    subsetPairsPerTree: rate(m.subsetPairs, m.trees),
    cloneCoverageRate: rate(m.cloneCoveredRules, m.rules),
    doubleDiceRate: rate(m.trivialDoubleDice, m.rules),
    charsPerRule: rate(m.reasonChars, m.rules),
    reasonShareOfBytes: rate(m.reasonChars, m.planBytes),
  }
}
