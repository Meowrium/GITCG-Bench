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
 * state-loader — 状态库加载（t12）。
 *
 * 只做"从产物恢复合格 action 决策点 + 判定决策来源 + 记录排除与划分"，不做参照搜索、
 * 不做统计、不做分类。对外入口：
 * - {@link loadGameStates}：单局加载；
 * - {@link loadStateCorpus}：整批加载 + 语料级重复/泄漏检查；
 * - {@link classifyDecisionSource}：决策来源的唯一判定点；
 * - {@link resolveLineageClosure}：谱系闭合判定（B9 保守口径）；
 * - seed pool 的 schema 与机检。
 */

export type {
  AlignmentQuality,
  DecisionSource,
  ExclusionReason,
  GameLoadResult,
  LoadedStateRow,
  RuntimeGate,
  SplitName,
  StateLoadDiagnostic,
  StateSourceRef,
  StateStrata,
} from "./types.js"

export {
  chanceProvidedSelection,
  classifyDecisionSource,
  isPrimaryEligible,
  runtimeGateOf,
} from "./decision-source.js"
export type {
  ChanceDeclaration,
  DecisionSourceInput,
  DecisionSourceVerdict,
} from "./decision-source.js"

export {
  checkLineageSplitLeakage,
  evaluateSplitAdequacy,
  resolveLineageClosure,
} from "./lineage.js"
export type { ArchivedPlanRecord, LineageClosure } from "./lineage.js"

export {
  SEARCH_BEHAVIOR_SEED_POOL_SCHEMA,
  SEARCH_BEHAVIOR_SPLITS,
  checkInitialStateLeakage,
  checkSeedPoolDisjointness,
  parseSearchBehaviorSeedPool,
  searchSeedOf,
  splitOfRawSeed,
} from "./seeds.js"
export type {
  SearchBehaviorSeedPool,
  SearchBehaviorSeedPoolEntry,
} from "./seeds.js"

export {
  capturedIdentityOf,
  dedupeExclusions,
  loadGameStates,
  loadStateCorpus,
  stateIdOf,
} from "./load.js"
export type { CorpusLoadResult, LoadGameInput, LoadCorpusInput } from "./load.js"
