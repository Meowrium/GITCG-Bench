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
 * mixed-strategy-batch — 对手混合策略的**批次接线**（B7-b 收尾；纯函数、零 IO）。
 *
 * 分工：`mixed-strategy.ts`（t29）拥有策略结构、内容寻址 id、可复现取臂与元博弈评估；
 * 本模块只做批次层四件事，不重写任何抽样或校验判据：
 *
 * 1. **配置面**：`validateMixedBatchConfig` 校验批次配置里的 `mixedStrategy` 段
 *    （内联 `strategy` + `planFiles` 臂→计划文件映射；文件读取归 CLI，纯层不读盘）；
 * 2. **逐局定臂**：`mixedBatchAssignmentsOf` 用 `deriveMixedDraw` 按
 *    (strategyId, seedBase, rawSeed, gameIndex) 定臂，一局一条，**不做叉乘展开**；
 * 3. **读写口径**：`mixedBatchTraceFieldsOf` / `mixedBatchSummaryOf` 给出 summary 与 trace 的
 *    增量键（mixedStrategyId、策略版本、实际 arm id、gameIndex、归因键）；
 * 4. **漂移**：`verifyMixedBatchDriftOf` 复用 `verifyMixedAssignment`，把「文件内容变了 ⇒ 臂的
 *    planId 与声明不符」判成配置漂移，交给既有 mismatch 语义（CLI 的 `--allow-opponent-mismatch`）。
 *
 * 三条不做的事（与 t29 的 MIXED_GUARDS 一致，且在本模块再钉一次）：
 * - **不求解**：不实现 PSRO / 最佳应对求解；`exploitability` 之类读数只作诊断，不是绝对强度；
 * - **不接 NN / ISMCTS**：本模块只读计划文件与策略结构，不碰引擎估值；
 * - **静态 replay 不展开未观察臂**：`mixedBatchAssignmentsOf` 的输出长度恒 = 局数（不是局数 × 臂数），
 *   未实际对局的臂不产生任何逐局记录。
 */

import {
  MIXED_STRATEGY_VERSION,
  canonicalArmsOf,
  deriveMixedDraw,
  mixedStrategyIdOf,
  validateMixedStrategy,
  verifyMixedAssignment,
  type MixedStrategyV1,
} from "./mixed-strategy.js"
import type { PlanTraceMixedAttribution } from "./trace.js"

/** 批次配置里承载混合策略的键（CLI 与文档共用） */
export const MIXED_BATCH_CONFIG_KEY = "mixedStrategy"
export const MIXED_BATCH_SCHEMA = "mixed-strategy-batch/1"

/** 逐局座位（与 batch-runner 的 BatchGameSlot 同形；本模块不 import 以免循环依赖） */
export interface MixedBatchSlot {
  index: number
  seed: number
  planSide: 0 | 1
}

/** `config.mixedStrategy` 的显式形状 */
export interface MixedBatchConfigSpec {
  strategy: MixedStrategyV1
  /** 臂 planId → 计划文件路径（CLI 读盘后使用；纯层只校验非空与覆盖性） */
  planFiles: Record<string, string>
}

export interface MixedBatchConfigValidation {
  errors: string[]
  warnings: string[]
  spec: MixedBatchConfigSpec | null
}

const MIXED_BATCH_CONFIG_KEYS: readonly string[] = ["strategy", "planFiles"]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * 纯函数：校验批次配置的 `mixedStrategy` 段。
 *
 * 判据（任一不满足即 error，CLI 在开跑前 exit 1，不建 run 目录）：
 * - 段必须是对象，只允许 `strategy` / `planFiles` 两个键（拼错键就静默退化成纯计划批次是旧缺陷模式）；
 * - `strategy` 必须过 `validateMixedStrategy`（臂非空、planId 唯一非空、权重和 = 1）；
 * - `planFiles` 必须覆盖**每一臂**且路径为非空字符串（缺臂 ⇒ error，不回落「自行猜路径」）；
 * - 额外给出的、不属于任何臂的键 ⇒ warning（不阻断）。
 */
export function validateMixedBatchConfig(raw: unknown): MixedBatchConfigValidation {
  const errors: string[] = []
  const warnings: string[] = []
  if (raw === undefined || raw === null) {
    return { errors: ["config." + MIXED_BATCH_CONFIG_KEY + " 缺失"], warnings, spec: null }
  }
  if (!isPlainObject(raw)) {
    return { errors: ["config." + MIXED_BATCH_CONFIG_KEY + " 必须是对象"], warnings, spec: null }
  }
  for (const key of Object.keys(raw)) {
    if (!MIXED_BATCH_CONFIG_KEYS.includes(key)) {
      errors.push("config." + MIXED_BATCH_CONFIG_KEY + "." + key + " 不是已知键（允许：" + MIXED_BATCH_CONFIG_KEYS.join(" / ") + "）")
    }
  }
  const strategyRaw = raw.strategy
  if (!isPlainObject(strategyRaw)) {
    errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".strategy 必须是对象（文件路径解析归 CLI，纯层只收内联策略）")
    return { errors, warnings, spec: null }
  }
  const strategy = strategyRaw as unknown as MixedStrategyV1
  if (strategy.version !== MIXED_STRATEGY_VERSION) {
    errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".strategy.version 必须是 " + String(MIXED_STRATEGY_VERSION) + "，得到：" + JSON.stringify(strategy.version))
  }
  const validation = validateMixedStrategy(strategy)
  for (const issue of validation.issues) errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".strategy." + issue.path + ": " + issue.message)

  const planFilesRaw = raw.planFiles
  const planFiles: Record<string, string> = {}
  if (planFilesRaw !== undefined) {
    if (!isPlainObject(planFilesRaw)) {
      errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".planFiles 必须是对象（planId → 计划文件路径）")
    } else {
      for (const [planId, path] of Object.entries(planFilesRaw)) {
        if (typeof path !== "string" || path.length === 0) {
          errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".planFiles[" + JSON.stringify(planId) + "] 必须是非空字符串")
          continue
        }
        planFiles[planId] = path
      }
    }
  }
  if (Array.isArray(strategy.arms)) {
    for (const arm of strategy.arms) {
      if (!isPlainObject(arm) || typeof arm.planId !== "string") continue
      if (planFiles[arm.planId] === undefined) {
        errors.push("config." + MIXED_BATCH_CONFIG_KEY + ".planFiles 缺臂 " + arm.planId + " 的计划文件路径（每个臂都必须能落到一个计划文件，否则该局无法开跑）")
      }
    }
    for (const planId of Object.keys(planFiles)) {
      if (!strategy.arms.some((arm) => arm.planId === planId)) {
        warnings.push("config." + MIXED_BATCH_CONFIG_KEY + ".planFiles 里的 " + planId + " 不是任何臂的 planId（多余条目，忽略）")
      }
    }
  }
  if (errors.length > 0) return { errors, warnings, spec: null }
  return { errors, warnings, spec: { strategy, planFiles } }
}

/** 逐局定臂结果（一局一条；不含任何未观察臂的占位） */
export interface MixedBatchAssignment {
  gameIndex: number
  rawSeed: number
  planSide: 0 | 1
  /** 命中臂在规范顺序里的下标 */
  armIndex: number
  planId: string
  u: number
  strategyId: string
  /** 归因键 = strategyId#gameIndex#rawSeed（跨臂唯一，用来把逐局读数对回策略版本） */
  attributionKey: string
}

function attributionKeyOf(strategyId: string, gameIndex: number, rawSeed: number): string {
  return strategyId + "#" + String(gameIndex) + "#" + String(rawSeed)
}

/**
 * 纯函数：逐局定臂（确定性；同输入同输出）。
 *
 * 输出长度恒 = `slots.length`：**不做叉乘展开**——未对局的臂不产生记录（静态 replay 口径）。
 */
export function mixedBatchAssignmentsOf(input: {
  strategy: MixedStrategyV1
  seedBase: number
  slots: readonly MixedBatchSlot[]
}): MixedBatchAssignment[] {
  return input.slots.map((slot) => {
    const draw = deriveMixedDraw({
      strategy: input.strategy,
      seedBase: input.seedBase,
      rawSeed: slot.seed,
      gameIndex: slot.index,
    })
    return {
      gameIndex: slot.index,
      rawSeed: slot.seed,
      planSide: slot.planSide,
      armIndex: draw.armIndex,
      planId: draw.planId,
      u: draw.u,
      strategyId: draw.strategyId,
      attributionKey: attributionKeyOf(draw.strategyId, slot.index, slot.seed),
    }
  })
}

/** 写进 trace / perGame 的增量键（字段名固定，供读侧按名取值） */
export interface MixedBatchTraceFields {
  mixedStrategyId: string
  strategyVersion: number
  strategyLabel: string
  armIndex: number
  armPlanId: string
  gameIndex: number
  rawSeed: number
  planSide: 0 | 1
  attributionKey: string
}

/** 纯函数：一局的 trace/summary 增量字段 */
export function mixedBatchTraceFieldsOf(
  assignment: MixedBatchAssignment,
  strategy: MixedStrategyV1,
): MixedBatchTraceFields {
  return {
    mixedStrategyId: mixedStrategyIdOf(strategy),
    strategyVersion: strategy.version,
    strategyLabel: strategy.label,
    armIndex: assignment.armIndex,
    armPlanId: assignment.planId,
    gameIndex: assignment.gameIndex,
    rawSeed: assignment.rawSeed,
    planSide: assignment.planSide,
    attributionKey: assignment.attributionKey,
  }
}

/**
 * 纯函数：一局的**逐局 trace 归因块**（写进 <outDir>/arm-<planId>/game-XXXX/plan_trace.json 的
 * `mixedStrategy` 键）。与 `mixedBatchTraceFieldsOf` 同源同值，只是落点从 summary 的 perGame 行
 * 变成该局自己的 trace 文件 —— 这样单看一局的 trace 就能完成归因，不必回查批次 summary。
 */
export function mixedBatchTraceBlockOf(
  assignment: MixedBatchAssignment,
  strategy: MixedStrategyV1,
): PlanTraceMixedAttribution {
  return mixedBatchTraceBlockOfFields(mixedBatchTraceFieldsOf(assignment, strategy))
}

/** 纯函数：perGame 行 → trace 归因块（同值换形；CLI 手里只有 summary 的逐局行） */
export function mixedBatchTraceBlockOfFields(fields: MixedBatchTraceFields): PlanTraceMixedAttribution {
  return {
    mixedStrategyId: fields.mixedStrategyId,
    strategyVersion: fields.strategyVersion,
    strategyLabel: fields.strategyLabel,
    armIndex: fields.armIndex,
    armPlanId: fields.armPlanId,
    gameIndex: fields.gameIndex,
    rawSeed: fields.rawSeed,
    planSide: fields.planSide,
    attributionKey: fields.attributionKey,
  }
}

/**
 * 纯函数：把归因块写进一局的 trace 文件对象（返回**新对象**，不改入参）。
 *
 * 三条纪律：
 * - `mixedStrategyId` / `strategyVersion` 必须与该局 trace 之外的一致（同一批同一策略）；
 * - `armPlanId` 必须等于该局 `planId`（trace 顶层 planId = 本局被测计划身份；混合批次里
 *   一条臂就是一份计划文件，两者不一致说明臂与目录错配）；
 * - `rawSeed` 必须等于 trace 顶层 `seed`（同一局的两个字段不能自相矛盾）。
 * 任一条不成立即抛错（配置漂移/错配不静默写入）。
 */
export function withMixedBatchTraceBlock<T extends {
  planId: string
  seed: number | null
  mixedStrategy?: PlanTraceMixedAttribution
}>(trace: T, block: PlanTraceMixedAttribution): T {
  if (block.armPlanId !== trace.planId) {
    throw new Error(
      `混合批次 trace 归因错配：本局 planId=${trace.planId}，而归因块 armPlanId=${block.armPlanId}`
      + "（臂目录与计划文件不对应？）",
    )
  }
  if (trace.seed !== null && trace.seed !== block.rawSeed) {
    throw new Error(
      `混合批次 trace 归因错配：本局 seed=${String(trace.seed)}，而归因块 rawSeed=${String(block.rawSeed)}`,
    )
  }
  if (trace.mixedStrategy !== undefined && trace.mixedStrategy.attributionKey !== block.attributionKey) {
    throw new Error(
      `混合批次 trace 已带另一份归因（${trace.mixedStrategy.attributionKey} ≠ ${block.attributionKey}）`
      + "——同一局不能被两条臂的批次覆盖",
    )
  }
  return { ...trace, mixedStrategy: block }
}

/** 纯函数：比对 trace 里的归因块与期望（静态 replay / 后验核对用；不展开未观察臂） */
export function mixedBatchTraceDriftOf(
  trace: { mixedStrategy?: PlanTraceMixedAttribution },
  expected: PlanTraceMixedAttribution,
): { match: boolean; recordedKey: string | null; expectedKey: string; reason: "missing" | "mismatch" | null } {
  const recorded = trace.mixedStrategy
  if (recorded === undefined) {
    return { match: false, recordedKey: null, expectedKey: expected.attributionKey, reason: "missing" }
  }
  const match = recorded.attributionKey === expected.attributionKey
  return {
    match,
    recordedKey: recorded.attributionKey,
    expectedKey: expected.attributionKey,
    reason: match ? null : "mismatch",
  }
}

export interface MixedBatchArmBucket {
  planId: string
  weight: number
  games: number
  /** 该臂的计划文件路径（来自 config.planFiles） */
  planFile: string
}

/** 汇总块（写进批次 summary 的 `mixedStrategy` 键；**不**合并成单一胜率） */
export interface MixedBatchSummaryFields {
  schema: typeof MIXED_BATCH_SCHEMA
  mixedStrategyId: string
  strategyVersion: number
  strategyLabel: string
  arms: MixedBatchArmBucket[]
  perGame: MixedBatchTraceFields[]
  notes: string[]
}

/**
 * 纯函数：批次 summary 的 `mixedStrategy` 块。
 *
 * 读数纪律：各臂分别成桶（`arms[].games`），**不给跨臂合并的胜率**——臂是不同对手策略，
 * 混合值只能由收益矩阵计算（`mixed-strategy.ts` 的评估原语），不是把胜场直接相加。
 */
export function mixedBatchSummaryOf(input: {
  strategy: MixedStrategyV1
  assignments: readonly MixedBatchAssignment[]
  planFiles: Record<string, string>
}): MixedBatchSummaryFields {
  const arms = canonicalArmsOf(input.strategy).map((arm) => ({
    planId: arm.planId,
    weight: arm.weight,
    games: input.assignments.filter((assignment) => assignment.planId === arm.planId).length,
    planFile: input.planFiles[arm.planId] ?? "",
  }))
  return {
    schema: MIXED_BATCH_SCHEMA,
    mixedStrategyId: mixedStrategyIdOf(input.strategy),
    strategyVersion: input.strategy.version,
    strategyLabel: input.strategy.label,
    arms,
    perGame: input.assignments.map((assignment) => mixedBatchTraceFieldsOf(assignment, input.strategy)),
    notes: [
      "各臂分别成桶，不给跨臂合并胜率：混合值只能由收益矩阵计算（mixed-strategy.ts 的评估原语）。",
      "逐局定臂 = deriveMixedDraw(strategyId, seedBase, rawSeed, gameIndex)；同配置同种子同局号恒得同一臂。",
      "静态 replay 不展开未观察臂：perGame 只含实际对局的局，未对局的臂没有记录。",
      "归因键 = strategyId#gameIndex#rawSeed；策略内容变（权重/标签/臂集合）⇒ strategyId 变 ⇒ 旧归因键不再匹配。",
    ],
  }
}

export interface MixedBatchDriftGame {
  gameIndex: number
  rawSeed: number
  /** 记录在案的对手臂 planId（动态 replay / 产物读取得到） */
  recordedPlanId: string
}

export interface MixedBatchDriftReading {
  ok: boolean
  checkedGames: number
  mismatches: Array<{ gameIndex: number; rawSeed: number; expectedPlanId: string; recordedPlanId: string; u: number }>
  strategyId: string
}

/**
 * 纯函数：配置漂移检测（复用 `verifyMixedAssignment`，不另立判据）。
 *
 * `ok === false` 是**配置漂移**（策略内容或种子口径被改过），不是「随机了一下」；
 * CLI 侧按既有 mismatch 语义处理：默认 fail-fast，`--allow-opponent-mismatch` 才继续。
 */
export function verifyMixedBatchDriftOf(input: {
  strategy: MixedStrategyV1
  seedBase: number
  recorded: readonly MixedBatchDriftGame[]
}): MixedBatchDriftReading {
  const mismatches: MixedBatchDriftReading["mismatches"] = []
  for (const game of input.recorded) {
    const reading = verifyMixedAssignment({
      strategy: input.strategy,
      seedBase: input.seedBase,
      rawSeed: game.rawSeed,
      gameIndex: game.gameIndex,
      recordedPlanId: game.recordedPlanId,
    })
    if (!reading.match) {
      mismatches.push({
        gameIndex: game.gameIndex,
        rawSeed: game.rawSeed,
        expectedPlanId: reading.expectedPlanId,
        recordedPlanId: reading.recordedPlanId,
        u: reading.u,
      })
    }
  }
  return {
    ok: mismatches.length === 0,
    checkedGames: input.recorded.length,
    mismatches,
    strategyId: mixedStrategyIdOf(input.strategy),
  }
}

/** 口径护栏（与 t29 的 MIXED_GUARDS 并列；本模块专属） */
export const MIXED_BATCH_GUARDS: readonly string[] = [
  "只做批次接线：策略结构/取臂/评估判据全部复用 mixed-strategy.ts，本模块不重写抽样算法。",
  "逐局定臂只依赖 (strategyId, seedBase, rawSeed, gameIndex)：不读时钟、不读随机数、不读引擎状态。",
  "输出长度恒 = 局数，不做「局数 × 臂数」叉乘：静态 replay 不展开未观察臂。",
  "各臂分别成桶，不给跨臂合并胜率；混合值只能由收益矩阵计算。",
  "漂移 = 重算臂与记录臂不符（复用 verifyMixedAssignment）；默认 fail-fast，--allow-opponent-mismatch 才继续。",
  "不实现 PSRO 求解；exploitability 只作诊断，不是绝对强度。",
  "不接 NN / ISMCTS：本模块只读计划文件与策略结构。",
]
/**
 * 纯函数：从**已保存的** summary 块反查策略漂移（动态 replay 口径）。
 *
 * 输入 = 旧产物里的 `mixedStrategy` 块（`perGame[].armPlanId` 就是「当时实际打到谁」），
 * 用**当前**策略重算每局应当命中哪一臂并逐局比对：
 * - 权重/标签/臂集合任一处改动 ⇒ `mixedStrategyId` 变 ⇒ 相关局全部 mismatch；
 * - 种子口径（seedBase / rawSeed / gameIndex）改动 ⇒ 同样 mismatch；
 * - `match === true` 才说明「同一份策略、同一套种子口径」；否则是配置漂移，不是随机波动。
 */
export function verifyMixedBatchReportDriftOf(input: {
  report: MixedBatchSummaryFields
  strategy: MixedStrategyV1
  seedBase: number
}): MixedBatchDriftReading {
  return verifyMixedBatchDriftOf({
    strategy: input.strategy,
    seedBase: input.seedBase,
    recorded: input.report.perGame.map((game) => ({
      gameIndex: game.gameIndex,
      rawSeed: game.rawSeed,
      recordedPlanId: game.armPlanId,
    })),
  })
}

/** 一支臂的实跑结果（`summary` 由调用方注入，本模块不解释其内容） */
export interface MixedBatchArmRun {
  planId: string
  games: number
  seeds: number[]
  summary: unknown
}

export interface MixedBatchOrchestrationInput {
  /** 原始 `config.mixedStrategy` 段（未收窄） */
  config: unknown
  /** 逐局座位（由调用方用 expandBatchGameSlots 展开；本模块不重复座位口径） */
  slots: readonly MixedBatchSlot[]
  seedBase: number
  /** 读盘注入：路径 → {plan, planId}（纯层不读盘） */
  loadPlan: (path: string) => { plan: unknown; planId: string }
  /** 实跑注入：按臂分组跑批（CLI 传 runPlanBatch） */
  runBatch: (input: { planId: string; plan: unknown; slots: MixedBatchSlot[]; seeds: number[] }) => Promise<unknown>
  /** 与既有 plan:batch 的 --allow-opponent-mismatch 同义 */
  allowOpponentMismatch?: boolean
}

export interface MixedBatchOrchestrationResult {
  ok: boolean
  errors: string[]
  warnings: string[]
  /** 臂计划文件漂移（声明 planId ≠ 文件内容 planId） */
  loadMismatches: Array<{ planId: string; declaredPlanId: string; actualPlanId: string; planFile: string }>
  armRuns: MixedBatchArmRun[]
  report: MixedBatchSummaryFields | null
}

/**
 * 批次编排（注入式；纯层无 IO、无引擎，因此可端到端测）。
 *
 * 顺序（任一 fail-fast 项命中即返回 ok=false，**不跑任何对局**）：
 * 1. 校验 `config.mixedStrategy`（`validateMixedBatchConfig`）；
 * 2. 逐臂读盘并核对「声明 planId vs 文件内容 planId」——不符即配置漂移，
 *    复用既有 mismatch 语义（默认 error，`allowOpponentMismatch` 才降级为 warning）；
 * 3. 逐局定臂（`mixedBatchAssignmentsOf`）并按臂分组（**只跑实际分到局的臂**）；
 * 4. 逐臂跑批并汇总（`mixedBatchSummaryOf`，各臂分桶、不给跨臂合并胜率）。
 */
export async function runMixedBatchOrchestration(
  input: MixedBatchOrchestrationInput,
): Promise<MixedBatchOrchestrationResult> {
  const validation = validateMixedBatchConfig(input.config)
  const errors = [...validation.errors]
  const warnings = [...validation.warnings]
  const loadMismatches: MixedBatchOrchestrationResult["loadMismatches"] = []
  if (validation.spec === null) {
    return { ok: false, errors, warnings, loadMismatches, armRuns: [], report: null }
  }
  const { strategy, planFiles } = validation.spec

  const loaded = new Map<string, unknown>()
  for (const arm of canonicalArmsOf(strategy)) {
    const planFile = planFiles[arm.planId]!
    let reading: { plan: unknown; planId: string }
    try {
      reading = input.loadPlan(planFile)
    } catch (error) {
      errors.push("臂 " + arm.planId + " 的计划文件读取失败（" + planFile + "）：" + (error as Error).message)
      continue
    }
    if (reading.planId !== arm.planId) {
      loadMismatches.push({ planId: arm.planId, declaredPlanId: arm.planId, actualPlanId: reading.planId, planFile })
      const message = "臂 " + arm.planId + " 计划文件内容漂移：声明 planId=" + arm.planId
        + "，文件实际 planId=" + reading.planId + "（" + planFile + "）"
      if (input.allowOpponentMismatch === true) warnings.push(message + "；已按 --allow-opponent-mismatch 继续")
      else errors.push(message + "；这是配置漂移，不是随机波动（需要继续请显式 --allow-opponent-mismatch）")
      continue
    }
    loaded.set(arm.planId, reading.plan)
  }
  const fatalLoad = errors.length > 0
  if (fatalLoad) return { ok: false, errors, warnings, loadMismatches, armRuns: [], report: null }

  const assignments = mixedBatchAssignmentsOf({ strategy, seedBase: input.seedBase, slots: input.slots })
  const armRuns: MixedBatchArmRun[] = []
  for (const arm of canonicalArmsOf(strategy)) {
    const slots = assignments
      .filter((assignment) => assignment.planId === arm.planId)
      .map((assignment) => ({ index: assignment.gameIndex, seed: assignment.rawSeed, planSide: assignment.planSide }))
    if (slots.length === 0) continue
    const seeds = slots.map((slot) => slot.seed)
    const summary = await input.runBatch({
      planId: arm.planId,
      plan: loaded.get(arm.planId),
      slots,
      seeds,
    })
    armRuns.push({ planId: arm.planId, games: slots.length, seeds, summary })
  }
  return {
    ok: true,
    errors,
    warnings,
    loadMismatches,
    armRuns,
    report: mixedBatchSummaryOf({ strategy, assignments, planFiles }),
  }
}
