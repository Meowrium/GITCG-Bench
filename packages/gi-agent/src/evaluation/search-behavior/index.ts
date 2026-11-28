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
 * search-behavior 集成入口（t3）。
 *
 * 四个独立模块各有自己的子入口，本文件只做**装配层**的再导出：
 *
 * | 子模块 | 入口 | 职责 |
 * |---|---|---|
 * | `action-identity` | `./action-identity/index.js` | 动作身份唯一生成规则（t10） |
 * | `state-loader` | `./state-loader/index.js` | 状态恢复 / 决策来源 / 谱系 / 划分（t12） |
 * | `references` | `./references/*.js` | Random / Greedy / Beam / ISMCTS 参照 |
 * | `metrics` | `./metrics/index.js` | agreement / 状态值 / 曲线 / NLL（t11） |
 * | `statistics` | `./statistics/index.js` | bootstrap / 区间 / 判定 / delta（t11） |
 * | `probes` | `./probes/index.js` | P1 / P2 / P6（t11） |
 * | 集成层 | `./types.js` `./analyze.js` | 产物 schema、装配、对账、metrics.json |
 *
 * 纪律：本文件不实现任何计算。想加"顺手算一下"的逻辑，先放回对应子模块。
 */

export * from "./types.js"
export * from "./analyze.js"

/**
 * 子模块以**命名空间**再导出，而不是扁平 `export *`。
 *
 * 理由：四个模块各有一套同名词（`DecisionSource` / `SplitName` / `AlignmentQuality` /
 * `ExclusionReason` / `RuntimeGate` / `sortActionKeys` …）。扁平化会让"用哪一份"
 * 变成隐式的 barrel 顺序问题；命名空间让调用点显式写出模块来源，也避免集成层
 * 悄悄替子模块选类型。需要扁平引入时直接从子模块路径 import。
 */
export * as actionIdentity from "./action-identity/index.js"
export * as stateLoader from "./state-loader/index.js"
export * as metrics from "./metrics/index.js"
export * as statistics from "./statistics/index.js"
export * as probes from "./probes/index.js"

export {
  DEFAULT_ISMCTS_REFERENCE_CONFIG,
  ISMCTS_REFERENCE_FAMILY,
  ISMCTS_REFERENCE_VERSION,
  ISMCTS_IDENTITY_PORT,
  runIsmctsReference,
} from "./references/ismcts.js"
export type {
  IsmctsReferenceConfig,
  IsmctsReferenceInput,
  ReferenceOutput,
} from "./references/ismcts.js"
export {
  CONTROLLED_BEAM_IMPLEMENTATION,
  GREEDY_REFERENCE_FAMILY,
  PUBLIC_VALUE_GREEDY_IMPLEMENTATION,
  RANDOM_REFERENCE_FAMILY,
  UNIFORM_RANDOM_IMPLEMENTATION,
  legalActionContextOf,
  summariseScores,
} from "./references/shared.js"
export type {
  LegalActionContext,
  ReferenceOutputBase,
  ScoreSummary,
} from "./references/shared.js"
export { runRandomReference } from "./references/random.js"
export type { RandomReferenceConfig, RandomReferenceInput, RandomReferenceOutput } from "./references/random.js"
export { runGreedyReference } from "./references/greedy.js"
export type { GreedyReferenceConfig, GreedyReferenceInput, GreedyReferenceOutput } from "./references/greedy.js"
export { runBeamReference } from "./references/beam.js"
export type { BeamReferenceConfig, BeamReferenceInput, BeamReferenceOutput } from "./references/beam.js"
export {
  DEFAULT_PUBLIC_VALUE_IMPLEMENTATION,
  declareEndContinuationPolicy,
  defaultPublicValue,
} from "./values.js"
export type { PublicTransitionError, PublicValueFn } from "./values.js"
