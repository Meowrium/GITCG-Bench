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
 * action-identity — t10 冻结接口（动作身份的唯一生成规则）。
 *
 * 消费方：
 * - t12（状态管线）：采集面字段 + 恢复状态 → `resolveActionIdentity`；合法动作表 →
 *   `buildCanonicalActionTable`（`legalActionHash` 与 `actionKey` 供四类参照共用）；
 * - t10 参照适配（ISMCTS）：跨确定化键 + `mapRetainedRootsToDeterminization`；
 * - t3（集成）：只做类型再导出与 CLI，**不得**重写本目录的键规则。
 *
 * 不在本模块范围：状态加载、通用 Beam、统计/探针、正式实验、最终研究分类。
 */

export {
  ACTION_IDENTITY_SCHEMA,
  ACTION_KEY_SCHEMA,
  ACTION_TABLE_SCHEMA,
  ACTION_IDENTITY_MODULE_VERSION,
  CROSS_DETERMINIZATION_KEY_SCHEMA,
} from "./types.js"
export type {
  ActionKind,
  TargetEntityType,
  TargetArea,
  DiceRequirementEntry,
  CapturedActionIdentityV1,
  TargetIdentityV1,
  ActionIdentityV1,
  ActionIdentityDiagnostic,
  ActionIdentityDiagnosticCode,
  ActionIdentityResolution,
} from "./types.js"

export {
  sha256Hex,
  canonicalIdentityJson,
  canonicalJsonOfValue,
  compareUtf8,
  sortActionKeys,
  scoreTieTolerance,
  areScoresTied,
  selectTieSet,
  canonicalTieBreak,
} from "./canonical.js"

export {
  capturedIdentityFromEngineAction,
  resolveActionIdentity,
  resolveEngineActionIdentity,
  resolveEntity,
  targetLookupToken,
} from "./resolve.js"
export type { ResolveActionIdentityOptions } from "./resolve.js"

export {
  actionKeyOfIdentity,
  buildCanonicalActionTable,
  legalActionHashOfEntries,
  entriesByActionKey,
} from "./table.js"
export type {
  CanonicalActionEntry,
  CanonicalActionTable,
  DuplicateActionKey,
} from "./table.js"

export {
  CROSS_DETERMINIZATION_KEY_PREFIX,
  publicTargetToken,
  crossDeterminizationKeyOfIdentity,
  crossDeterminizationKeyOfEngineAction,
  actionInstanceSignature,
  mapRetainedRootsToDeterminization,
} from "./cross-determinization.js"
export type {
  CrossDeterminizationKeyResult,
  DeterminizationMappingInput,
  DeterminizationMappingResult,
} from "./cross-determinization.js"
