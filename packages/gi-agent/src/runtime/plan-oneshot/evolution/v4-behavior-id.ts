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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * evolution/v4-behavior-id —— **版本化行为标识**（`v4BehaviorId`）与 V4 运行配置面。
 *
 * 提案出处：`docs/records/proposed/architecture/2026-12-09-v4-tactical-expressibility-and-turn-solver.md`
 * 「行为标识版本化（防 H 误复用）」。该条要求：任何 V4 扩展字段或运行时求解器启用时必须
 * 切换到版本化标识，并把**全部新增可执行字段**与**求解器开关/版本/展开预算**一并纳入哈希；
 * 只改 `reason` 等解释文本不改哈希；未启用任何 V4 能力的旧模式保持原 `v3BehaviorId` 不变。
 *
 * ## 为什么不能直接改 `v3BehaviorId`（字节不变承诺）
 *
 * `v3BehaviorId` 是已发布 run 与 H 观测的既有身份。任何改动都会让历史产物"自报身份"与
 * "重算身份"对不上（post-freeze 的完整性核对会直接 fail closed）。因此本模块：
 *
 * 1. **不复制、不改写** `v3BehaviorId` 的语义提取。V4 哈希把 `v3BehaviorId(layers)` 的
 *    **结果**作为 `v3` 分量嵌进去——V3 可执行语义的覆盖面因此与 `v3BehaviorId` 逐字节同源，
 *    不存在两份白名单各自漂移的问题。
 * 2. **默认走 V3，但树里出现 V4 字段就不许退回 V3**：`behaviorIdOf(layers, null)` 在
 *    **没有**任何 V4 字段时直接返回 `v3BehaviorId(layers)`（同一个函数调用，不是"等价
 *    实现"）⇒ 兼容无 V4 字段的旧树，逐字节不变。运行期按**字段存在**生效，所以一旦树里
 *    出现 V4 字段，身份必须切到 V4：null 路径**自动推导** capability（求解器视为关闭，
 *    因为求解器只能由配置开启）。
 * 3. **V4 字段的识别是"通用差值"而非硬编码清单**：V3 键面之外的顶层键、意图节点上
 *    V3 键面之外的键、`opening.reroll[]` 条目上 V3 键面之外的键，以及**条件节点里引用了
 *    四组战术谓词的 `field`（左值）或 `"$字段路径"`（右值动态引用）**，一律算 V4 字段
 *    （只看结构字段，不扫 `reason` 等散文）。
 *    因此后续新增字段不需要改本模块就会触发版本切换；能映射到已知能力的进 `planFeatures`，
 *    映射不到的进 `impliedBy`（诊断可读，且同样进哈希）。方向是"宁可多一个新哈希，
 *    也不许新字段被静默忽略、两个不同行为共用一个观测"。
 * 4. **开发配对基线显式化**：同树开/关求解器的配对实验若要以 V3 身份作为基线，必须调用
 *    `v3BaselineBehaviorIdOf(layers)`——它对含 V4 字段的树直接抛错，避免"基线臂其实带着
 *    V4 行为，却挂着 V3 身份"。
 *
 * ## 身份的三个分量
 *
 * ```
 * sha256(JSON.stringify({
 *   schema: "v4-behavior-id/1",
 *   v3: <v3BehaviorId(layers)>,              // 既有可执行语义（同源）
 *   extras: [{ route, keys: {...} }],         // V3 白名单之外的顶层键（元数据除外）
 *   capability: { schema: "v4-runtime-config/1", planFeatures: [...], impliedBy?: [...], turnSolver: {...}, executionPolicy?: ... }
 * }))
 * ```
 *
 * - `capability.turnSolver` 是**已解析**的开关 + 版本 + 展开预算（见
 *   `./turn-solver-config.js`）⇒ 同树不同求解配置必然得到不同身份。
 * - `capability.planFeatures` 是能被已知能力命名的 V4 字段集合，保证"树里暂时还没写这些
 *   字段、但运行已开启该能力"也能区分身份；`impliedBy` 收录无法命名的字段路径。
 * - `extras` 覆盖树里真实出现的新顶层字段（含模型手写的未知键）。
 *
 * ## 元数据排除清单
 *
 * 只排除**非可执行**键：生成侧/谱系/说明文本。判据是"改它不影响引擎动作"，例如 `author`、
 * `createdAt`、`planId`、`sampling`、`predictions`（校准数据，不参与决策）。`chance` /
 * `roles` 这类会被执行期读取的旧段落**不排除**（V3 曾忽略它们，V4 起纳入），但它们**不触发**
 * 版本切换——否则既有 V3 计划树会因为带了 `roles`/`chance` 就被判成 V4。
 */

import { createHash } from "node:crypto"
import { v3BehaviorId } from "./v3-cycle.js"
import {
  parseTurnSolverOptions,
  turnSolverCanonicalOf,
  turnSolverFingerprintOf,
  TURN_SOLVER_DISABLED,
  type TurnSolverOptions,
} from "./turn-solver-config.js"

/** V4 行为标识 schema（改动即断点：哈希输入形态变了） */
export const V4_BEHAVIOR_ID_SCHEMA = "v4-behavior-id/1" as const
/** V4 运行配置 schema */
export const V4_RUN_CONFIG_SCHEMA = "v4-runtime-config/1" as const

/** 行为标识版本号（进报告与诊断；**不**编码进哈希串本身） */
export const BEHAVIOR_ID_VERSION_V3 = 3 as const
export const BEHAVIOR_ID_VERSION_V4 = 4 as const
export type BehaviorIdVersion = typeof BEHAVIOR_ID_VERSION_V3 | typeof BEHAVIOR_ID_VERSION_V4

/** Route A 已登记的七项能力；新增能力不能改变该实验的配置、哈希或验收条件。 */
export const ROUTE_A_PLAN_FEATURES = [
  "fullCycleIntentMesh",
  "handPolicy",
  "initiativeEarlyEnd",
  "intentPhaseClass",
  "onDefeatChooseActive",
  "rerollBuckets",
  "tacticalPredicates",
] as const
/** 可声明的能力全集；计划字段的自动识别见 FEATURE_OF_FIELD_PATH。 */
export const V4_PLAN_FEATURES = [...ROUTE_A_PLAN_FEATURES, "reflexRules", "candidatePredicates", "thenFallbacks"] as const
export type V4PlanFeature = (typeof V4_PLAN_FEATURES)[number]

/**
 * 既有 `v3BehaviorId` 采纳的顶层键（**只读镜像，不参与计算**）。
 *
 * 计算仍完全交给 `v3BehaviorId` 本身；这里的副本只用于判定"哪些顶层键属于 V3 语义、
 * 因而不必重复进 `extras`，也不触发 V4"。两份清单若漂移，`v4-behavior-id.test.ts` 的
 * 元数据不敏感性与 V3 分量一致性用例会先红。
 */
const V3_BEHAVIOR_TOP_LEVEL_KEYS: readonly string[] = [
  "budget",
  "fallback",
  "intents",
  "opening",
  "phases",
  "rules",
  "selectCard",
  "values",
]

/** 非可执行（生成侧/谱系/说明文本/schema 判别键）→ 不进 `extras`、不触发 V4。 */
const V4_METADATA_TOP_LEVEL_KEYS: readonly string[] = [
  "author",
  "context",
  "createdAt",
  "derivedFromPlanId",
  "description",
  "evidence",
  "label",
  "notes",
  "parentPlanId",
  "planId",
  "predictions",
  "reason",
  "sampling",
  "schema",
  "tags",
  "title",
  /**
   * `GamePlanV1` / `GamePlanV2` 判别键。语义差异（有无 intents）已由 V3 白名单里的
   * `intents` 本身覆盖，故它是纯 schema 标记：不能算 V4 字段，否则每棵树都会触发版本切换。
   */
  "version",
]

/**
 * 已知的「V3 树里本来就可能出现、但不代表 V4 能力」的可执行段落。
 *
 * `v3BehaviorId` 的白名单不含它们（历史口径），V4 起会把它们作为 `extras` 纳入哈希；
 * 但它们**不触发** V4 身份版本切换——否则既有 V3 计划树会因为带了 `roles`/`chance`
 * 就被判成 V4，"旧树保持 V3"的承诺当场破掉。
 */
const V3_LEGACY_EXECUTABLE_TOP_LEVEL_KEYS: readonly string[] = ["chance", "roles"]

/** 意图节点上属于 V3 的键面（其余键一律算 V4 字段） */
const V3_INTENT_KEYS: readonly string[] = [
  "entry_priority",
  "entry_when",
  "evidence",
  "fail_when",
  "horizon",
  "id",
  "interrupt_when",
  "kind",
  "label",
  "next",
  "rules",
  "script",
  "success_when",
]

/** `opening.reroll[]` 条目上属于 V3 的键面（其余键一律算 V4 字段） */
const V3_REROLL_ENTRY_KEYS: readonly string[] = ["keepElements", "minKeep", "reason", "when"]

/** 字段路径 → 已知能力（路径形态见 `v4FieldPathsPresentIn`） */
const FEATURE_OF_FIELD_PATH: Readonly<Record<string, V4PlanFeature>> = {
  "intents[].allowEarlyEndForInitiative": "initiativeEarlyEnd",
  "intents[].handPolicy": "handPolicy",
  "intents[].phaseClass": "intentPhaseClass",
  "opening.reroll[].buckets": "rerollBuckets",
  "opening.reroll[].intentIds": "rerollBuckets",
  "opening.reroll[].keepOmni": "rerollBuckets",
  "top:handPolicy": "handPolicy",
  "top:onDefeatChooseActive": "onDefeatChooseActive",
  "top:reflexRules": "reflexRules",
  "rules[].thenFallbacks": "thenFallbacks",
  "phases[].rules[].thenFallbacks": "thenFallbacks",
  "intents[].rules[].thenFallbacks": "thenFallbacks",
  "reflexRules[].thenFallbacks": "thenFallbacks",
}

/**
 * 四组战术谓词的字段形态（提案「场上战术谓词补齐」）。
 *
 * 只看 `when` 条件里的 **`field` 字符串**（结构字段），不扫 `reason` 之类的散文文本——
 * 否则作者改一句解释就会换行为身份。
 */
const V4_TACTICAL_PREDICATE_PATTERNS: readonly RegExp[] = [
  /^(?:self|opponent)\.nextActive\.(?:defId|hp|aura|alive)$/,
  /^(?:self|opponent)\.(?:active|characters\.[^.]+)\.(?:frozen|canAct)$/,
  /^(?:self|opponent)\.characters\.withAura\.[^.]+\.count$/,
  /^endPhase\.ifBothEndNow\./,
]

/**
 * 方向五只读候选存在性谓词（`cand.exists.*`）的字段形态。
 * 与 `fields.ts` 的 `CAND_EXISTS_PATTERNS` 同域；只看 when 条件里的 field 字符串。
 */
const V4_CANDIDATE_PREDICATE_PATTERNS: readonly RegExp[] = [
  /^cand\.exists\./,
]

/** 一份**已解析**的 V4 运行配置（进入行为哈希的形态） */
export interface V4RunConfigV1 {
  readonly schema: typeof V4_RUN_CONFIG_SCHEMA
  /** 声明的 V4 静态能力（排序去重后保存） */
  readonly planFeatures: readonly V4PlanFeature[]
  /**
   * 树里出现、但无法映射到已知能力的 V4 字段路径（自动推导时填写；显式配置也可用来
   * 声明"这些字段参与身份"）。省略 = 无。
   */
  readonly impliedBy?: readonly string[]
  /** 求解器运行配置（关闭也是显式状态） */
  readonly turnSolver: TurnSolverOptions
  /** 已解析的非默认策略标识（如 entry-reeval/1）。仅用于身份，不切换执行器；旧策略省略。 */
  readonly executionPolicy?: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 与 `v3-cycle.ts` 的 `canonical` 同口径：丢掉说明文本 `reason`、对象键排序、数组保序 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "reason")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, v]) => [key, canonical(v)]),
  )
}

function intentNodesOf(plan: Record<string, unknown>): Record<string, unknown>[] {
  const intents = plan.intents
  return Array.isArray(intents) ? intents.filter(isPlainObject) : []
}

function rerollEntriesOf(plan: Record<string, unknown>): Record<string, unknown>[] {
  const opening = plan.opening
  if (!isPlainObject(opening)) return []
  const reroll = opening.reroll
  return Array.isArray(reroll) ? reroll.filter(isPlainObject) : []
}

/**
 * 结构遍历收集条件节点**引用到的**字段路径（左值 `field` 与右值 `$` 动态引用）。
 *
 * 判据是**结构**：对象同时带字符串 `field` 与 `op`（`SimpleWhenConditionV1` 的形状）。
 * - 左值：`field` 本身就是字段路径；
 * - 右值：`value` 形如 `"$field.path"`（`fields.ts` 的动态引用），取 `$` 之后的部分。
 *   只在**条件节点**上读 `value`，绝不扫描 `reason` / `label` 等散文。
 *
 * `anyOf` 组里的原子条件也会被收到（递归遍历）。
 */
function collectConditionFields(node: unknown, out: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectConditionFields(item, out)
    return
  }
  if (!isPlainObject(node)) return
  if (typeof node.field === "string" && typeof node.op === "string") {
    out.add(node.field)
    const reference = node.value
    if (typeof reference === "string" && reference.startsWith("$")) out.add(reference.slice(1))
  }
  for (const item of Object.values(node)) collectConditionFields(item, out)
}

/** 树里实际引用的四组战术谓词字段（排序去重） */
export function tacticalPredicateFieldsIn(
  layers: readonly { readonly route: string; readonly plan: object }[],
): string[] {
  const fields = new Set<string>()
  for (const { plan } of layers) collectConditionFields(plan, fields)
  return [...fields].filter((field) => V4_TACTICAL_PREDICATE_PATTERNS.some((pattern) => pattern.test(field))).sort()
}

/** 树里实际引用的 `cand.exists.*` 字段（排序去重） */
export function candidatePredicateFieldsIn(
  layers: readonly { readonly route: string; readonly plan: object }[],
): string[] {
  const fields = new Set<string>()
  for (const { plan } of layers) collectConditionFields(plan, fields)
  return [...fields].filter((field) => V4_CANDIDATE_PREDICATE_PATTERNS.some((pattern) => pattern.test(field))).sort()
}

/** 字段路径 → 能力（`when:` 前缀的路径按谓词族归类） */
function featureOfFieldPath(path: string): V4PlanFeature | undefined {
  if (path.startsWith("when:cand.exists.")) return "candidatePredicates"
  if (path.startsWith("when:")) return "tacticalPredicates"
  return FEATURE_OF_FIELD_PATH[path]
}

/**
 * 树里实际出现的 V4 字段路径（稳定字符串，排序去重）。
 *
 * 路径形态：`top:<key>`、`intents[].<key>`、`opening.reroll[].<key>`、`when:<field>`。
 * 判定口径是"V3 键面之外的键"加上"条件里引用了四组战术谓词"，与具体字段名无关 ⇒ 后续
 * 新增字段无需改本模块即可触发版本切换。
 */
export function v4FieldPathsPresentIn(
  layers: readonly { readonly route: string; readonly plan: object }[],
): string[] {
  const paths = new Set<string>()
  for (const { plan } of layers) {
    const record = plan as Record<string, unknown>
    for (const key of Object.keys(record)) {
      if (
        V3_BEHAVIOR_TOP_LEVEL_KEYS.includes(key)
        || V4_METADATA_TOP_LEVEL_KEYS.includes(key)
        || V3_LEGACY_EXECUTABLE_TOP_LEVEL_KEYS.includes(key)
      ) {
        continue
      }
      paths.add(`top:${key}`)
    }
    for (const node of intentNodesOf(record)) {
      for (const key of Object.keys(node)) {
        if (!V3_INTENT_KEYS.includes(key)) paths.add(`intents[].${key}`)
      }
    }
    for (const entry of rerollEntriesOf(record)) {
      for (const key of Object.keys(entry)) {
        if (!V3_REROLL_ENTRY_KEYS.includes(key)) paths.add(`opening.reroll[].${key}`)
      }
    }
    const anyThenFallbacks = (lists: readonly unknown[]): boolean =>
      lists.some((list) => Array.isArray(list) && list.some((rule) => isPlainObject(rule) && rule.thenFallbacks !== undefined))
    if (anyThenFallbacks([record.rules])) paths.add("rules[].thenFallbacks")
    if (anyThenFallbacks(Array.isArray(record.phases)
      ? record.phases.map((phase) => (isPlainObject(phase) ? phase.rules : undefined))
      : [])) paths.add("phases[].rules[].thenFallbacks")
    if (anyThenFallbacks(Array.isArray(record.intents)
      ? record.intents.map((intent) => (isPlainObject(intent) ? intent.rules : undefined))
      : [])) paths.add("intents[].rules[].thenFallbacks")
    if (anyThenFallbacks([record.reflexRules])) paths.add("reflexRules[].thenFallbacks")
  }
  for (const field of tacticalPredicateFieldsIn(layers)) paths.add(`when:${field}`)
  for (const field of candidatePredicateFieldsIn(layers)) paths.add(`when:${field}`)
  return [...paths].sort()
}

/**
 * 树里实际出现（因而运行期按字段生效）的 V4 能力，排序去重。
 *
 * 只收录能映射到已知能力的路径；映射不到的由 `deriveV4RunConfigFromLayers` 放进
 * `impliedBy`。`when` 里引用四组战术谓词（即使没写任何新顶层键/意图键）同样算
 * `tacticalPredicates`。
 */
export function planFeaturesPresentIn(
  layers: readonly { readonly route: string; readonly plan: object }[],
): V4PlanFeature[] {
  const features = new Set<V4PlanFeature>()
  for (const path of v4FieldPathsPresentIn(layers)) {
    const feature = featureOfFieldPath(path)
    if (feature !== undefined) features.add(feature)
  }
  return [...features].sort()
}

/**
 * 由计划树推导运行配置（`null` = 树里没有任何 V4 字段，仍属 V3）。
 *
 * 求解器一律视为关闭：它只能由显式配置开启，树里没有对应字段。
 */
export function deriveV4RunConfigFromLayers(
  layers: readonly { readonly route: string; readonly plan: object }[],
): V4RunConfigV1 | null {
  const fields = v4FieldPathsPresentIn(layers)
  if (fields.length === 0) return null
  const planFeatures = planFeaturesPresentIn(layers)
  const impliedBy = fields.filter((path) => featureOfFieldPath(path) === undefined)
  const parsed = parseV4RunConfig({
    schema: V4_RUN_CONFIG_SCHEMA,
    planFeatures,
    ...(impliedBy.length > 0 ? { impliedBy } : {}),
    turnSolver: TURN_SOLVER_DISABLED,
  })
  if (parsed.config === null) {
    throw new Error(`[v4-behavior-id] 无法由计划字段推导运行配置：\n  - ${parsed.errors.join("\n  - ")}`)
  }
  return parsed.config
}

/**
 * 结构化解析 V4 运行配置：未知键、未知能力名、未知求解器版本/预算一律报错。
 *
 * "什么都没启用"（无能力、无路径、无执行策略且求解器关闭）**不是**合法的 V4
 * 配置：这种 run 应当直接走 `behaviorIdOf(layers, null)`，否则同一行为会被算出两个身份
 * （V3 一个、V4 一个），反而制造跨配置误复用。这是本模块唯一的"空配置拒绝"判据。
 */
export function parseV4RunConfig(raw: unknown): { config: V4RunConfigV1 | null; errors: string[] } {
  const errors: string[] = []
  if (!isPlainObject(raw)) {
    return { config: null, errors: ["v4 运行配置必须是 JSON 对象（未知值 fail closed）"] }
  }
  for (const key of Object.keys(raw)) {
    if (!["schema", "planFeatures", "impliedBy", "turnSolver", "executionPolicy"].includes(key)) {
      errors.push(`config.${key} 是未知键（本 schema 只接受 schema / planFeatures / impliedBy / turnSolver / executionPolicy）`)
    }
  }
  if (raw.schema !== V4_RUN_CONFIG_SCHEMA) {
    errors.push(`config.schema 必须是 ${JSON.stringify(V4_RUN_CONFIG_SCHEMA)}（实为 ${JSON.stringify(raw.schema)}）`)
  }
  const features: V4PlanFeature[] = []
  if (!Array.isArray(raw.planFeatures)) {
    errors.push("config.planFeatures 必须是数组（可以为空数组）")
  } else {
    const seen = new Set<string>()
    for (const feature of raw.planFeatures) {
      if (typeof feature !== "string" || !(V4_PLAN_FEATURES as readonly string[]).includes(feature)) {
        errors.push(
          `config.planFeatures 含未知能力 ${JSON.stringify(feature)}（只接受 ${V4_PLAN_FEATURES.join(" / ")}）`,
        )
        continue
      }
      if (seen.has(feature)) {
        errors.push(`config.planFeatures 重复声明 ${JSON.stringify(feature)}（身份必须唯一）`)
        continue
      }
      seen.add(feature)
      features.push(feature as V4PlanFeature)
    }
  }
  const impliedBy: string[] = []
  if (raw.impliedBy !== undefined) {
    if (!Array.isArray(raw.impliedBy)) {
      errors.push("config.impliedBy 必须是字符串数组（字段路径形态）")
    } else {
      const seen = new Set<string>()
      for (const path of raw.impliedBy) {
        if (typeof path !== "string" || path.trim().length === 0) {
          errors.push(`config.impliedBy 含非法条目 ${JSON.stringify(path)}（必须是非空字符串）`)
          continue
        }
        if (seen.has(path)) {
          errors.push(`config.impliedBy 重复声明 ${JSON.stringify(path)}`)
          continue
        }
        seen.add(path)
        impliedBy.push(path)
      }
    }
  }
  const executionPolicy = raw.executionPolicy
  if (executionPolicy !== undefined && (typeof executionPolicy !== "string" || !/^[a-z][a-z0-9-]*\/[1-9]\d*$/.test(executionPolicy))) {
    errors.push("config.executionPolicy 必须是版本化策略标识（如 entry-reeval/1）")
  }
  let turnSolver: TurnSolverOptions = TURN_SOLVER_DISABLED
  if (raw.turnSolver !== undefined) {
    const parsed = parseTurnSolverOptions(raw.turnSolver)
    if (parsed.options === null) errors.push(...parsed.errors)
    else turnSolver = parsed.options
  }
  if (errors.length > 0) return { config: null, errors }
  const sortedFeatures = [...features].sort()
  const sortedImplied = [...impliedBy].sort()
  if (sortedFeatures.length === 0 && sortedImplied.length === 0 && !turnSolver.enabled && executionPolicy === undefined) {
    errors.push(
      "v4 运行配置没有启用任何能力（无计划能力、字段路径或执行策略且 turnSolver.enabled=false）："
        + "未启用 V4 能力的 run 必须继续使用 v3BehaviorId（传 null），不允许造第二个身份",
    )
    return { config: null, errors }
  }
  return {
    config: {
      schema: V4_RUN_CONFIG_SCHEMA,
      planFeatures: sortedFeatures,
      ...(sortedImplied.length > 0 ? { impliedBy: sortedImplied } : {}),
      turnSolver,
      ...(typeof executionPolicy === "string" ? { executionPolicy } : {}),
    },
    errors: [],
  }
}

/**
 * 解析 V4 运行配置：`undefined` / `null` ⇒ `null`（= V3 基线，走 `v3BehaviorId`）；
 * 给了就 fail closed（不合法直接抛错）。
 */
export function resolveV4RunConfig(raw?: unknown): V4RunConfigV1 | null {
  if (raw === undefined || raw === null) return null
  const parsed = parseV4RunConfig(raw)
  if (parsed.config === null) {
    throw new Error(`[v4-behavior-id] 非法的 V4 运行配置：\n  - ${parsed.errors.join("\n  - ")}`)
  }
  return parsed.config
}

/** 进行为哈希的规范形态（键序固定；`planFeatures` / `impliedBy` 已排序） */
export function v4RunConfigCanonicalOf(config: V4RunConfigV1): Record<string, unknown> {
  const impliedBy = [...(config.impliedBy ?? [])].sort()
  return {
    schema: config.schema,
    planFeatures: [...config.planFeatures].sort(),
    ...(impliedBy.length > 0 ? { impliedBy } : {}),
    turnSolver: turnSolverCanonicalOf(config.turnSolver),
    ...(config.executionPolicy !== undefined ? { executionPolicy: config.executionPolicy } : {}),
  }
}

/** 运行配置指纹（sha256 前 16 位；诊断/对账用，行为身份以 `v4BehaviorId` 为准） */
export function v4RunConfigFingerprintOf(config: V4RunConfigV1): string {
  return createHash("sha256").update(JSON.stringify(v4RunConfigCanonicalOf(config))).digest("hex").slice(0, 16)
}

/**
 * V3 基线的指纹（不做任何 V4 声明的 run 一律是它；用于跨配置去重守卫的对账）。
 * 形状刻意不是 16 位十六进制，便于在日志里一眼区分"V3 基线"与"某个 V4 配置指纹"。
 */
export const V3_RUN_CONFIG_FINGERPRINT = "v3-behavior-id" as const

/** 任一份运行配置的指纹；`null` = V3 基线 */
export function runConfigFingerprintOf(config?: V4RunConfigV1 | null): string {
  return config === undefined || config === null ? V3_RUN_CONFIG_FINGERPRINT : v4RunConfigFingerprintOf(config)
}

/** 行为标识版本（只看配置；按树推导用 `behaviorIdVersionOfLayers`）；`null` = V3 基线 */
export function behaviorIdVersionOf(config?: V4RunConfigV1 | null): BehaviorIdVersion {
  return config === undefined || config === null ? BEHAVIOR_ID_VERSION_V3 : BEHAVIOR_ID_VERSION_V4
}

/** 单层的 V4 扩展键（排序；空对象层会被省略，保持哈希输入紧凑） */
function v4ExtrasOfPlan(plan: object): Record<string, unknown> | null {
  const record = plan as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => !V3_BEHAVIOR_TOP_LEVEL_KEYS.includes(key) && !V4_METADATA_TOP_LEVEL_KEYS.includes(key))
    .sort()
  if (keys.length === 0) return null
  return Object.fromEntries(keys.map((key) => [key, canonical(record[key])]))
}

function sortedLayersOf(layers: readonly { readonly route: string; readonly plan: object }[]) {
  const seen = new Set<string>()
  for (const layer of layers) {
    if (seen.has(layer.route)) throw new Error(`[v4-behavior-id] 重复的层 route ${JSON.stringify(layer.route)}：身份不唯一`)
    seen.add(layer.route)
  }
  return [...layers].sort((a, b) => (a.route < b.route ? -1 : a.route > b.route ? 1 : 0))
}

/** 哈希输入的完整形态（导出供测试/诊断对账，不承诺向后兼容） */
export function v4BehaviorPayloadOf(
  layers: readonly { readonly route: string; readonly plan: object }[],
  config: V4RunConfigV1,
): Record<string, unknown> {
  const sorted = sortedLayersOf(layers)
  const extras = sorted
    .map(({ route, plan }) => {
      const keys = v4ExtrasOfPlan(plan)
      return keys === null ? null : { route, keys }
    })
    .filter((entry): entry is { route: string; keys: Record<string, unknown> } => entry !== null)
  return {
    schema: V4_BEHAVIOR_ID_SCHEMA,
    v3: v3BehaviorId(layers),
    extras,
    capability: v4RunConfigCanonicalOf(config),
  }
}

/**
 * 版本化行为标识。**调用前**配置必须已通过 `parseV4RunConfig`（这里再校验一次，防止调用方
 * 手搓对象绕过 fail closed；校验失败直接抛错）。
 */
export function v4BehaviorId(
  layers: readonly { readonly route: string; readonly plan: object }[],
  config: V4RunConfigV1,
): string {
  const parsed = parseV4RunConfig(config as unknown)
  if (parsed.config === null) {
    throw new Error(`[v4-behavior-id] 传入的 V4 运行配置不合法：\n  - ${parsed.errors.join("\n  - ")}`)
  }
  return createHash("sha256").update(JSON.stringify(v4BehaviorPayloadOf(layers, parsed.config))).digest("hex")
}

/**
 * **唯一**身份入口：按运行配置 + 计划树里实际出现的 V4 字段分派。
 *
 * - `config` 非空 ⇒ `v4BehaviorId(layers, config)`；
 * - `config` 为空 ⇒ 树里没有 V4 字段时退回 `v3BehaviorId(layers)`（逐字节不变）；
 *   出现 V4 字段时自动推导 features / `impliedBy` 后走 `v4BehaviorId`（运行期既按字段生效，
 *   身份就不能假装还是 V3）。
 *
 * 调用方不要把"是否启用 V4"散成多处 if：一律经此函数，身份与配置才不会各写一套。
 */
export function behaviorIdOf(
  layers: readonly { readonly route: string; readonly plan: object }[],
  config?: V4RunConfigV1 | null,
): string {
  if (config !== undefined && config !== null) return v4BehaviorId(layers, config)
  const derived = deriveV4RunConfigFromLayers(layers)
  if (derived !== null) return v4BehaviorId(layers, derived)
  return v3BehaviorId(layers)
}

/**
 * **开发配对基线**专用：强制取 V3 身份。
 *
 * 树里一旦出现 V4 字段就抛错——运行期按字段生效，挂 V3 身份等于让配对实验的"基线臂"
 * 偷偷带上 V4 行为，正是要防的误归因。
 */
export function v3BaselineBehaviorIdOf(
  layers: readonly { readonly route: string; readonly plan: object }[],
): string {
  const present = v4FieldPathsPresentIn(layers)
  if (present.length > 0) {
    throw new Error(
      `[v4-behavior-id] 计划树里出现 V4 字段（${present.slice(0, 8).join(", ")}`
        + `${present.length > 8 ? ` …(+${present.length - 8})` : ""}）：运行期按字段生效，`
        + "不允许挂 V3 基线身份；请改用 behaviorIdOf(layers, null) 或显式 V4 配置",
    )
  }
  return v3BehaviorId(layers)
}

/** 该次身份解析实际落在哪个版本（含 null 路径的字段推导） */
export function behaviorIdVersionOfLayers(
  layers: readonly { readonly route: string; readonly plan: object }[],
  config?: V4RunConfigV1 | null,
): BehaviorIdVersion {
  if (config !== undefined && config !== null) return BEHAVIOR_ID_VERSION_V4
  return v4FieldPathsPresentIn(layers).length > 0 ? BEHAVIOR_ID_VERSION_V4 : BEHAVIOR_ID_VERSION_V3
}

/** 求解器配置是否真的会接管动作（Stage2 的便捷判据；关闭态恒 `false`） */
export function turnSolverEnabledOf(config?: V4RunConfigV1 | null): boolean {
  return config !== undefined && config !== null && config.turnSolver.enabled
}

/** 求解器配置指纹（V3 基线同样给出一个稳定值，便于日志对齐） */
export function turnSolverFingerprintOfRun(config?: V4RunConfigV1 | null): string {
  return turnSolverFingerprintOf(config?.turnSolver ?? TURN_SOLVER_DISABLED)
}
