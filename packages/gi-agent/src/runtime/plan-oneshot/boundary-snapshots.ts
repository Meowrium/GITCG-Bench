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
 * 回合边界快照 sidecar（`plan_boundary_snapshots.json` / `plan_boundary_snapshots.side1.json`）。
 *
 * 设计文档：`docs/closed-expression-component-plan.md` §6.2–§6.3 与
 * `docs/character-design-plan.md` §2.4 / §3.1。
 *
 * 职责与边界：
 * 1. 只在 `PlanPlayerIO.notify()` 的精确暂停点记录：**`round-end`**（在回合切换清零
 *    之前记录 `phase === "end"`）、**`round-action-start`**（在回合切换复位之后记录该回合
 *    首个 `phase === "action"`）；
 * 2. 只保存玩家视角脱敏状态签名、运行期只读状态与逐层 V2 瞬时意图投影，**不改写**既有
 *    `plan_trace.json`、`game_state_log.json` 或对局决策；
 * 3. `reconstructFieldContextFromBoundary` 严格校验 `side`、状态签名与精确 `layer`；任一不符
 *    fail closed 返回错误原因，绝不用邻近回合、默认层或零值伪造。
 */

import type { GameData } from "@gi-tcg/core"
import { planStateSignature, type PbViewState, type PlanFieldContext, type SkillTypeName } from "./fields.js"
import {
  ESTIMATE_CATEGORIES,
  RESPONSE_BUCKETS,
  type EstimateCardCategory,
  type OpponentEstimateSnapshot,
  type ResponseBucketName,
} from "./opp-estimate.js"
import { sigHashOf } from "./trace.js"
import { isPlanExprLayerKey } from "./expression/v2-context.js"
import type { PlanExprLayerKey, PlanIntentExprSnapshot } from "./expression/types.js"

export const PLAN_BOUNDARY_SNAPSHOTS_SCHEMA = "plan-boundary-snapshots/1" as const

export type PlanBoundarySliceAt = "round-action-start" | "round-end"

export interface PlanBoundaryCheckpoint {
  readonly round: number
  readonly at: PlanBoundarySliceAt
}

export interface PlanBoundaryLayerSnapshot {
  readonly layer: PlanExprLayerKey
  readonly planId: string
  readonly planVersion: "GamePlanV1" | "GamePlanV2"
  readonly phaseId: string | null
  readonly intent?: PlanIntentExprSnapshot
}

export interface PlanBoundaryOpponentEstimate {
  readonly revealed: number
  readonly unseen: number
  readonly remaining: Readonly<Record<EstimateCardCategory, number>>
  readonly response: Readonly<Record<ResponseBucketName, number>>
  readonly remainingCopies: Readonly<Record<string, number>>
}

/**
 * 己方手牌观察轨迹（**V3 opt-in**；`PlanBoundaryRuntimeState.ownHandObservation` 的载荷）。
 *
 * ## 为什么要它
 *
 * V3 需要回答"R1 之前我方**真实见过**哪些关键牌"。此前的代理读数（`cardPlayedThisGame`）
 * 只证明"打出过"，而**打出 ≠ 见过**：没打出的关键牌可能在起手/摸牌里出现过。反过来，
 * 公开面看不到某张牌**也不能**推出"没拥有过"。两个方向都必须有真实证据，否则只能记
 * `unknown`（见 v3-evolution-loader 的 `own-key-card-seen-r1` 三态）。
 *
 * ## 数据来源与视角（**这是本结构的全部合法性来源**）
 *
 * 全部字段取自引擎送达本 IO 的 `PbViewState`（`notification.state`）与同一拍的
 * `notification.mutation` 流，且**只读本侧** `player[side].handCard`：
 * - `exposeState(side, state)` 对我方手牌**原样**暴露 `definitionId`，对**对手**手牌把
 *   `definitionId` 置 0（core/src/io.ts:485-486）⇒ 本侧读到的 defId 只可能是自己的手牌；
 * - 因此本结构**不可能**承载对手隐藏手牌：本侧视角里它根本没有 defId。这是类型层之外
 *   的**引擎层保证**，不是约定。
 *
 * ## 观测完整性（`complete`）——"只有完整才允许 false"的唯一开关
 *
 * `complete = true` 必须同时满足：
 * 1. `seeded`：观察器在**任何手牌变动之前**拿到了首次可见手牌（= 起手手牌），且该次观察
 *    发生在回合 0（开局三节之前/之中）；
 * 2. `noGap`：此后每一次手牌流入（摸牌 / 起手换入 / 造牌入手）都被 observation 覆盖
 *    （漏一拍即置 gap，永不回退）。
 *
 * 任一不满足 ⇒ `complete = false`，消费侧只能给 `unknown`，**不得**把"轨迹里没有该牌"
 * 读成 `false`（见 {@link PlanBoundaryOwnHandObservation.seenDefIds} 的语义注记）。
 *
 * ## 旧产物
 *
 * 整个键**省略**即"该局没有手牌轨迹"（旧 sidecar / 未开 V3 opt-in 的臂），消费侧按
 * `unknown` 处理。本结构是纯增量键，不进 `planStateSignature`。
 */
export interface PlanBoundaryOwnHandObservation {
  /** 载荷 schema（未来形状变更时靠它判别；当前恒 `own-hand-observation/1`） */
  readonly schema: "own-hand-observation/1"
  /** 起手（本侧首次可见手牌）defId，按引擎手牌序 */
  readonly opening: readonly number[]
  /** 起手换牌**换入**的 defId，按事件序（`moveEntity` reason=switch, pile→hand） */
  readonly mulliganDrawn: readonly number[]
  /**
   * 本侧**手牌离手到牌堆**的 defId，按事件序（`moveEntity` hand→pile）。
   *
   * 口径 = 全部离手事件（起手换牌换出是主要来源；取向/弃回等 `undraw` 同类也在此列），
   * 因为它参与"此刻手牌应当有哪些"的对账——漏记会让观测被误判为不完整。
   * 它**不是**负证据：离手的牌当然"见过"（已在 `seenDefIds` 里）。
   */
  readonly mulliganReturned: readonly number[]
  /** 摸牌 defId，按事件序（`moveEntity` reason=draw, pile→hand） */
  readonly drawn: readonly number[]
  /** 造牌入手 defId，按事件序（`createEntity` 落在本侧 hand 区） */
  readonly created: readonly number[]
  /**
   * 至此检查点为止**真实见过**的己方手牌 defId（去重升序）。
   *
   * 语义 = "曾经进入过本侧手牌"。`complete === true` 时本数组是**完备**证据：不在其中
   * ⇒ 确实没见过（可判 `false`）。`complete === false` 时它只是**下界**：在其中的可判
   * `true`，不在其中的只能是 `unknown`。
   */
  readonly seenDefIds: readonly number[]
  /** 观测是否完整（判据见接口注释；唯一允许判 `false` 的开关） */
  readonly complete: boolean
  /** `complete === false` 的具体原因（封闭短句；完整时为空数组） */
  readonly missingReasons: readonly string[]
  /** 本检查点覆盖的手牌事件总数（`mulliganDrawn + drawn + created + mulliganReturned` 的长度和） */
  readonly eventCount: number
}

export interface PlanBoundaryRuntimeState {
  readonly roundFirstMover?: 0 | 1
  readonly actionsTakenThisTurn: number
  readonly gameFlags: readonly string[]
  readonly turnFlags: readonly string[]
  readonly lastActionCase: string | null
  readonly skillUsedThisTurn: readonly SkillTypeName[]
  readonly cardPlayedThisTurn: readonly number[]
  readonly diceSpentThisTurn: number
  readonly cardPlayedThisGame: Readonly<Record<string, number>>
  readonly tuningsThisGame: number
  readonly oppCardPlayedThisGame: Readonly<Record<string, number>>
  readonly opponentEstimate?: PlanBoundaryOpponentEstimate
  /**
   * **V3 opt-in** 的己方手牌观察轨迹（见 {@link PlanBoundaryOwnHandObservation}）。
   * 未开 opt-in / 旧产物 ⇒ 整键省略（形状逐字节不变）。
   */
  readonly ownHandObservation?: PlanBoundaryOwnHandObservation
}

export interface PlanBoundarySnapshotEntry {
  readonly round: number
  readonly at: PlanBoundarySliceAt
  readonly side: 0 | 1
  readonly stateSignature: string
  readonly sigHash: string
  readonly runtime: PlanBoundaryRuntimeState
  readonly layers: readonly PlanBoundaryLayerSnapshot[]
}

export interface PlanBoundarySnapshotsFile {
  readonly schema: typeof PLAN_BOUNDARY_SNAPSHOTS_SCHEMA
  readonly side: 0 | 1
  readonly planId: string
  readonly portfolioId?: string
  readonly gameVersion?: string
  readonly seed?: number
  readonly snapshots: readonly PlanBoundarySnapshotEntry[]
}

const VALID_SKILL_TYPES = new Set<SkillTypeName>(["normal_attack", "elemental_skill", "burst"])

function sortedStringArray(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function sortedNumberArray(values: Iterable<number>): number[] {
  return [...values].sort((a, b) => a - b)
}

function numberMapToSortedRecord(map: ReadonlyMap<number, number>): Record<string, number> {
  const out: Record<string, number> = {}
  const keys = [...map.keys()].sort((a, b) => a - b)
  for (const key of keys) {
    out[String(key)] = map.get(key) ?? 0
  }
  return out
}

function recordToNumberMap(record: Readonly<Record<string, number>>): ReadonlyMap<number, number> {
  const out = new Map<number, number>()
  for (const [k, v] of Object.entries(record)) {
    const id = Number(k)
    if (Number.isSafeInteger(id) && typeof v === "number" && Number.isFinite(v)) {
      out.set(id, v)
    }
  }
  return out
}

/** 序列化 `OpponentEstimateSnapshot`（把 ReadonlyMap 转为按 defId 排序的普通对象） */
export function serializeOpponentEstimate(
  snap: OpponentEstimateSnapshot | undefined,
): PlanBoundaryOpponentEstimate | undefined {
  if (snap === undefined) return undefined
  const remaining = {} as Record<EstimateCardCategory, number>
  for (const cat of ESTIMATE_CATEGORIES) {
    remaining[cat] = snap.remaining[cat]
  }
  const response = {} as Record<ResponseBucketName, number>
  for (const bucket of RESPONSE_BUCKETS) {
    response[bucket] = snap.response[bucket]
  }
  return {
    revealed: snap.revealed,
    unseen: snap.unseen,
    remaining,
    response,
    remainingCopies: numberMapToSortedRecord(snap.remainingCopies),
  }
}

/** 反序列化 `OpponentEstimateSnapshot` */
export function deserializeOpponentEstimate(
  encoded: PlanBoundaryOpponentEstimate | undefined,
): OpponentEstimateSnapshot | undefined {
  if (encoded === undefined) return undefined
  const remaining = {} as Record<EstimateCardCategory, number>
  for (const cat of ESTIMATE_CATEGORIES) {
    remaining[cat] = encoded.remaining[cat]
  }
  const response = {} as Record<ResponseBucketName, number>
  for (const bucket of RESPONSE_BUCKETS) {
    response[bucket] = encoded.response[bucket]
  }
  return {
    revealed: encoded.revealed,
    unseen: encoded.unseen,
    remaining,
    response,
    remainingCopies: recordToNumberMap(encoded.remainingCopies),
  }
}

export interface SerializeBoundaryRuntimeInput {
  readonly roundFirstMover: 0 | 1 | undefined
  readonly actionsTakenThisTurn: number
  readonly gameFlags: ReadonlySet<string>
  readonly turnFlags: ReadonlySet<string>
  readonly lastActionCase: string | null
  readonly skillUsedThisTurn: ReadonlySet<SkillTypeName>
  readonly cardPlayedThisTurn: ReadonlySet<number>
  readonly diceSpentThisTurn: number
  readonly cardPlayedThisGame: ReadonlyMap<number, number>
  readonly tuningsThisGame: number
  readonly oppCardPlayedThisGame: ReadonlyMap<number, number>
  readonly opponentEstimate: OpponentEstimateSnapshot | undefined
  /** V3 opt-in 的己方手牌轨迹（缺省 ⇒ 键省略，旧产物形状逐字节不变） */
  readonly ownHandObservation?: PlanBoundaryOwnHandObservation
}

/** 确定序序列化运行期字段状态（集合与映射按稳定键序输出） */
export function serializeBoundaryRuntimeState(input: SerializeBoundaryRuntimeInput): PlanBoundaryRuntimeState {
  const skillUsed = [...input.skillUsedThisTurn].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const serializedEstimate = serializeOpponentEstimate(input.opponentEstimate)
  return {
    ...(input.roundFirstMover !== undefined ? { roundFirstMover: input.roundFirstMover } : {}),
    actionsTakenThisTurn: input.actionsTakenThisTurn,
    gameFlags: sortedStringArray(input.gameFlags),
    turnFlags: sortedStringArray(input.turnFlags),
    lastActionCase: input.lastActionCase,
    skillUsedThisTurn: skillUsed,
    cardPlayedThisTurn: sortedNumberArray(input.cardPlayedThisTurn),
    diceSpentThisTurn: input.diceSpentThisTurn,
    cardPlayedThisGame: numberMapToSortedRecord(input.cardPlayedThisGame),
    tuningsThisGame: input.tuningsThisGame,
    oppCardPlayedThisGame: numberMapToSortedRecord(input.oppCardPlayedThisGame),
    ...(serializedEstimate !== undefined ? { opponentEstimate: serializedEstimate } : {}),
    // V3 opt-in：缺省省略整个键（旧 sidecar 逐字节不变）
    ...(input.ownHandObservation !== undefined ? { ownHandObservation: input.ownHandObservation } : {}),
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0
}

function validateNumberRecord(
  value: unknown,
  path: string,
  issues: string[],
  integerKeysOnly: boolean,
): void {
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be a plain object`)
    return
  }
  for (const [k, v] of Object.entries(value)) {
    if (integerKeysOnly && !/^-?\d+$/.test(k)) {
      issues.push(`${path}.${k} key must be a numeric id`)
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      issues.push(`${path}.${k} must be a non-negative finite number`)
    }
  }
}

function validateOpponentEstimate(value: unknown, path: string, issues: string[]): void {
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be an object`)
    return
  }
  if (!isNonNegativeInt(value.revealed)) issues.push(`${path}.revealed must be a non-negative integer`)
  if (!isNonNegativeInt(value.unseen)) issues.push(`${path}.unseen must be a non-negative integer`)
  if (!isPlainRecord(value.remaining)) {
    issues.push(`${path}.remaining must be an object`)
  } else {
    for (const cat of ESTIMATE_CATEGORIES) {
      const n = value.remaining[cat]
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
        issues.push(`${path}.remaining.${cat} must be a non-negative finite number`)
      }
    }
  }
  if (!isPlainRecord(value.response)) {
    issues.push(`${path}.response must be an object`)
  } else {
    for (const bucket of RESPONSE_BUCKETS) {
      const n = value.response[bucket]
      if (typeof n !== "number" || !Number.isFinite(n) || n < 0) {
        issues.push(`${path}.response.${bucket} must be a non-negative finite number`)
      }
    }
  }
  validateNumberRecord(value.remainingCopies, `${path}.remainingCopies`, issues, true)
}

/** 校验 defId 数组（非负整数、无重复、非降序 —— 序列化侧保证排序去重） */
function validateDefIdArray(value: unknown, path: string, issues: string[]): void {
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array`)
    return
  }
  let previous = -1
  for (const [index, item] of value.entries()) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) {
      issues.push(`${path}[${index}] must be a non-negative integer defId`)
      continue
    }
    if (item < previous) {
      issues.push(`${path}[${index}] must not decrease (arrays are sorted ascending)`)
    }
    previous = item
  }
}

/** 校验 defId 数组（事件序：允许重复、不要求排序） */
function validateDefIdEventArray(value: unknown, path: string, issues: string[]): void {
  if (!Array.isArray(value)) {
    issues.push(`${path} must be an array`)
    return
  }
  for (const [index, item] of value.entries()) {
    if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 0) {
      issues.push(`${path}[${index}] must be a non-negative integer defId`)
    }
  }
}

/**
 * 校验己方手牌观察轨迹（V3 opt-in 增量键）。
 *
 * 严格性理由：本结构是"seen 可否判 false"的**唯一凭据**。形状一旦松，消费侧就可能把
 * 残缺轨迹当成完备证据判 `false`——那是本模块最不能出的错。故：
 * - `complete === true` ⇒ `missingReasons` 必须为空（完整就不该有缺失原因）；
 * - `complete === false` ⇒ `missingReasons` 必须非空（必须说清缺什么，不许静默残缺）；
 * - `seenDefIds` 必须覆盖 `opening ∪ mulliganDrawn ∪ drawn ∪ created`（否则"见过"自相矛盾）。
 */
function validateOwnHandObservation(value: unknown, path: string, issues: string[]): void {
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be an object`)
    return
  }
  if (value.schema !== "own-hand-observation/1") {
    issues.push(`${path}.schema must be "own-hand-observation/1" (got ${String(value.schema)})`)
  }
  validateDefIdEventArray(value.opening, `${path}.opening`, issues)
  validateDefIdEventArray(value.mulliganDrawn, `${path}.mulliganDrawn`, issues)
  validateDefIdEventArray(value.mulliganReturned, `${path}.mulliganReturned`, issues)
  validateDefIdEventArray(value.drawn, `${path}.drawn`, issues)
  validateDefIdEventArray(value.created, `${path}.created`, issues)
  validateDefIdArray(value.seenDefIds, `${path}.seenDefIds`, issues)
  if (typeof value.complete !== "boolean") {
    issues.push(`${path}.complete must be boolean`)
  }
  if (!Array.isArray(value.missingReasons) || !value.missingReasons.every((s) => typeof s === "string")) {
    issues.push(`${path}.missingReasons must be a string array`)
  } else if (value.complete === true && value.missingReasons.length > 0) {
    issues.push(`${path}.missingReasons must be empty when complete is true`)
  } else if (value.complete === false && value.missingReasons.length === 0) {
    issues.push(`${path}.missingReasons must explain an incomplete observation (complete is false)`)
  }
  if (!isNonNegativeInt(value.eventCount)) {
    issues.push(`${path}.eventCount must be a non-negative integer`)
  }
  // seenDefIds ⊇ 各事件流的并集（"见过"的定义，不允许自相矛盾）
  if (Array.isArray(value.seenDefIds)) {
    const seen = new Set(value.seenDefIds.filter((n): n is number => typeof n === "number"))
    for (const key of ["opening", "mulliganDrawn", "drawn", "created"] as const) {
      const list = value[key]
      if (!Array.isArray(list)) continue
      for (const defId of list) {
        if (typeof defId === "number" && !seen.has(defId)) {
          issues.push(`${path}.seenDefIds missing defId ${defId} from ${key} (seen = union of hand inflow)`)
        }
      }
    }
  }
}

function validateIntentSnapshotShape(
  value: unknown,
  expectedLayer: PlanExprLayerKey,
  path: string,
  issues: string[],
): void {
  if (!isPlainRecord(value)) {
    issues.push(`${path} must be an object`)
    return
  }
  if (value.layer !== expectedLayer) {
    issues.push(`${path}.layer (${String(value.layer)}) must equal owning layer "${expectedLayer}"`)
  }
  const slot = value.slot
  if (!isPlainRecord(slot)) {
    issues.push(`${path}.slot must be an object`)
  } else {
    if (slot.currentIntentId !== null && typeof slot.currentIntentId !== "string") {
      issues.push(`${path}.slot.currentIntentId must be string or null`)
    }
    if (!isNonNegativeInt(slot.actionsSinceEntry)) {
      issues.push(`${path}.slot.actionsSinceEntry must be a non-negative integer`)
    }
    if (!isNonNegativeInt(slot.scriptStepIndex)) {
      issues.push(`${path}.slot.scriptStepIndex must be a non-negative integer`)
    }
    if (typeof slot.scriptAborted !== "boolean") {
      issues.push(`${path}.slot.scriptAborted must be boolean`)
    }
  }
  const activeIntent = value.activeIntent
  if (activeIntent !== null) {
    if (!isPlainRecord(activeIntent)) {
      issues.push(`${path}.activeIntent must be null or an object`)
    } else {
      if (typeof activeIntent.id !== "string" || activeIntent.id.length === 0) {
        issues.push(`${path}.activeIntent.id must be a non-empty string`)
      }
      if (typeof activeIntent.hasScript !== "boolean") {
        issues.push(`${path}.activeIntent.hasScript must be boolean`)
      }
    }
  }
}

/** 严格校验边界快照 sidecar 文件；never-throw，任一结构不符即 fail closed */
export function validateBoundarySnapshotsFile(
  raw: unknown,
): { ok: true; file: PlanBoundarySnapshotsFile } | { ok: false; issues: string[] } {
  const issues: string[] = []
  if (!isPlainRecord(raw)) {
    return { ok: false, issues: ["root must be a plain object"] }
  }
  if (raw.schema !== PLAN_BOUNDARY_SNAPSHOTS_SCHEMA) {
    issues.push(`schema must be "${PLAN_BOUNDARY_SNAPSHOTS_SCHEMA}" (got ${String(raw.schema)})`)
  }
  if (raw.side !== 0 && raw.side !== 1) {
    issues.push(`side must be 0 or 1 (got ${String(raw.side)})`)
  }
  if (typeof raw.planId !== "string" || raw.planId.length === 0) {
    issues.push("planId must be a non-empty string")
  }
  if (raw.portfolioId !== undefined && typeof raw.portfolioId !== "string") {
    issues.push("portfolioId must be a string when present")
  }
  if (raw.gameVersion !== undefined && typeof raw.gameVersion !== "string") {
    issues.push("gameVersion must be a string when present")
  }
  if (raw.seed !== undefined && (typeof raw.seed !== "number" || !Number.isFinite(raw.seed))) {
    issues.push("seed must be a finite number when present")
  }
  if (!Array.isArray(raw.snapshots)) {
    issues.push("snapshots must be an array")
    return { ok: false, issues }
  }

  for (let i = 0; i < raw.snapshots.length; i++) {
    const entry = raw.snapshots[i]
    const p = `snapshots[${i}]`
    if (!isPlainRecord(entry)) {
      issues.push(`${p} must be an object`)
      continue
    }
    if (typeof entry.round !== "number" || !Number.isInteger(entry.round) || entry.round < 1) {
      issues.push(`${p}.round must be a positive integer`)
    }
    if (entry.at !== "round-action-start" && entry.at !== "round-end") {
      issues.push(`${p}.at must be "round-action-start" or "round-end"`)
    }
    if (entry.side !== raw.side) {
      issues.push(`${p}.side (${String(entry.side)}) must match file side (${String(raw.side)})`)
    }
    if (typeof entry.stateSignature !== "string" || entry.stateSignature.length === 0) {
      issues.push(`${p}.stateSignature must be a non-empty string`)
    } else if (typeof entry.sigHash !== "string" || entry.sigHash !== sigHashOf(entry.stateSignature)) {
      issues.push(`${p}.sigHash does not match sigHashOf(stateSignature)`)
    }

    const rt = entry.runtime
    if (!isPlainRecord(rt)) {
      issues.push(`${p}.runtime must be an object`)
    } else {
      if (rt.roundFirstMover !== undefined && rt.roundFirstMover !== 0 && rt.roundFirstMover !== 1) {
        issues.push(`${p}.runtime.roundFirstMover must be 0 or 1`)
      }
      if (!isNonNegativeInt(rt.actionsTakenThisTurn)) {
        issues.push(`${p}.runtime.actionsTakenThisTurn must be a non-negative integer`)
      }
      if (!Array.isArray(rt.gameFlags) || !rt.gameFlags.every((s) => typeof s === "string")) {
        issues.push(`${p}.runtime.gameFlags must be a string array`)
      }
      if (!Array.isArray(rt.turnFlags) || !rt.turnFlags.every((s) => typeof s === "string")) {
        issues.push(`${p}.runtime.turnFlags must be a string array`)
      }
      if (rt.lastActionCase !== null && typeof rt.lastActionCase !== "string") {
        issues.push(`${p}.runtime.lastActionCase must be string or null`)
      }
      if (!Array.isArray(rt.skillUsedThisTurn)
        || !rt.skillUsedThisTurn.every((s) => typeof s === "string" && VALID_SKILL_TYPES.has(s as SkillTypeName))) {
        issues.push(`${p}.runtime.skillUsedThisTurn must be SkillTypeName[]`)
      }
      if (!Array.isArray(rt.cardPlayedThisTurn)
        || !rt.cardPlayedThisTurn.every((n) => typeof n === "number" && Number.isInteger(n))) {
        issues.push(`${p}.runtime.cardPlayedThisTurn must be integer[]`)
      }
      if (!isNonNegativeInt(rt.diceSpentThisTurn)) {
        issues.push(`${p}.runtime.diceSpentThisTurn must be a non-negative integer`)
      }
      validateNumberRecord(rt.cardPlayedThisGame, `${p}.runtime.cardPlayedThisGame`, issues, true)
      if (!isNonNegativeInt(rt.tuningsThisGame)) {
        issues.push(`${p}.runtime.tuningsThisGame must be a non-negative integer`)
      }
      validateNumberRecord(rt.oppCardPlayedThisGame, `${p}.runtime.oppCardPlayedThisGame`, issues, true)
      if (rt.opponentEstimate !== undefined) {
        validateOpponentEstimate(rt.opponentEstimate, `${p}.runtime.opponentEstimate`, issues)
      }
      // V3 opt-in 的己方手牌轨迹（缺省不校验，旧产物形状不变）
      if (rt.ownHandObservation !== undefined) {
        validateOwnHandObservation(rt.ownHandObservation, `${p}.runtime.ownHandObservation`, issues)
      }
    }

    if (!Array.isArray(entry.layers) || entry.layers.length === 0) {
      issues.push(`${p}.layers must be a non-empty array`)
    } else {
      for (let j = 0; j < entry.layers.length; j++) {
        const layer = entry.layers[j]
        const lp = `${p}.layers[${j}]`
        if (!isPlainRecord(layer)) {
          issues.push(`${lp} must be an object`)
          continue
        }
        if (!isPlanExprLayerKey(layer.layer)) {
          issues.push(`${lp}.layer invalid: ${String(layer.layer)}`)
        }
        if (typeof layer.planId !== "string" || layer.planId.length === 0) {
          issues.push(`${lp}.planId must be a non-empty string`)
        }
        if (layer.planVersion !== "GamePlanV1" && layer.planVersion !== "GamePlanV2") {
          issues.push(`${lp}.planVersion must be GamePlanV1 or GamePlanV2`)
        }
        if (layer.phaseId !== null && typeof layer.phaseId !== "string") {
          issues.push(`${lp}.phaseId must be string or null`)
        }
        if (layer.intent !== undefined && isPlanExprLayerKey(layer.layer)) {
          validateIntentSnapshotShape(layer.intent, layer.layer, `${lp}.intent`, issues)
        }
      }
    }
  }

  if (issues.length > 0) return { ok: false, issues }
  return { ok: true, file: raw as unknown as PlanBoundarySnapshotsFile }
}

/** 按精确 `(round, at)` 查找边界条目（不做邻近回合替代） */
export function findBoundarySnapshot(
  file: PlanBoundarySnapshotsFile,
  checkpoint: PlanBoundaryCheckpoint,
): PlanBoundarySnapshotEntry | undefined {
  return file.snapshots.find((entry) => entry.round === checkpoint.round && entry.at === checkpoint.at)
}

/**
 * 取某检查点的己方手牌观察轨迹（`findBoundarySnapshot` 的窄读）；缺快照/缺该键 ⇒ `undefined`。
 *
 * 消费纪律：返回 `undefined` 表示**没有观测**，不是"没见过"——调用侧必须落 `unknown`。
 * 本函数不读其他回合、不读另一 at 的条目（与 `findBoundarySnapshot` 同一精确口径）。
 */
export function ownHandObservationAt(
  file: PlanBoundarySnapshotsFile,
  checkpoint: PlanBoundaryCheckpoint,
): PlanBoundaryOwnHandObservation | undefined {
  const entry = findBoundarySnapshot(file, checkpoint)
  if (entry === undefined || entry.side !== file.side) return undefined
  return entry.runtime.ownHandObservation
}

export type ReconstructBoundaryResult =
  | {
      readonly ok: true
      readonly fieldContext: PlanFieldContext
      readonly intentSnapshot?: PlanIntentExprSnapshot
      readonly layerSnapshot: PlanBoundaryLayerSnapshot
    }
  | {
      readonly ok: false
      readonly reason: "boundary-signature-mismatch" | "layer-not-found"
    }

/**
 * 从边界快照条目重建只读 `PlanFieldContext` 与该层 `PlanIntentExprSnapshot`。
 *
 * - 入参 `state` 必须是玩家视角 `exposeState(side, rawState)`；函数核对 `side` 与
 *   `planStateSignature(state) === entry.stateSignature`（不匹配即拒绝）；
 * - 严格按 `layer` 查找对应层快照，不回落其他层；
 * - 返回的 `intentSnapshot` 为冻结只读拷贝，不携带计划本体，也不调用状态机。
 */
export function reconstructFieldContextFromBoundary(input: {
  readonly state: PbViewState
  readonly side: 0 | 1
  readonly gameData: GameData
  readonly entry: PlanBoundarySnapshotEntry
  readonly layer: PlanExprLayerKey
  readonly opponentDeckCards?: ReadonlyMap<number, number>
}): ReconstructBoundaryResult {
  const { state, side, gameData, entry, layer, opponentDeckCards } = input
  if (entry.side !== side || planStateSignature(state) !== entry.stateSignature) {
    return { ok: false, reason: "boundary-signature-mismatch" }
  }
  const layerSnapshot = entry.layers.find((item) => item.layer === layer)
  if (layerSnapshot === undefined) {
    return { ok: false, reason: "layer-not-found" }
  }

  const rt = entry.runtime
  const fieldContext: PlanFieldContext = {
    state,
    side,
    ...(rt.roundFirstMover !== undefined ? { roundFirstMover: rt.roundFirstMover } : {}),
    phaseId: layerSnapshot.phaseId,
    actionsTakenThisTurn: rt.actionsTakenThisTurn,
    gameData,
    ...(opponentDeckCards !== undefined ? { opponentDeckCards } : {}),
    ...(rt.opponentEstimate !== undefined ? { opponentEstimate: deserializeOpponentEstimate(rt.opponentEstimate) } : {}),
    gameFlags: new Set(rt.gameFlags),
    turnFlags: new Set(rt.turnFlags),
    lastActionCase: rt.lastActionCase ?? "none",
    skillUsedThisTurn: new Set(rt.skillUsedThisTurn),
    cardPlayedThisTurn: new Set(rt.cardPlayedThisTurn),
    diceSpentThisTurn: rt.diceSpentThisTurn,
    cardPlayedThisGame: recordToNumberMap(rt.cardPlayedThisGame),
    tuningsThisGame: rt.tuningsThisGame,
    oppCardPlayedThisGame: recordToNumberMap(rt.oppCardPlayedThisGame),
  }

  const intentSnapshot: PlanIntentExprSnapshot | undefined = layerSnapshot.intent === undefined
    ? undefined
    : Object.freeze({
        layer: layerSnapshot.intent.layer,
        slot: Object.freeze({ ...layerSnapshot.intent.slot }),
        activeIntent: layerSnapshot.intent.activeIntent === null
          ? null
          : Object.freeze({ ...layerSnapshot.intent.activeIntent }),
      })

  return {
    ok: true,
    fieldContext,
    ...(intentSnapshot !== undefined ? { intentSnapshot } : {}),
    layerSnapshot,
  }
}
