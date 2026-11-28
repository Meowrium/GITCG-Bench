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
 * state-loader/load — 从 `plan_trace.json` + `game_state_log.json` 恢复状态库。
 *
 * 只接受同时满足三个条件的决策点（修订稿"数据来源与恢复范围"）：
 * `method === "action"`、state log 暂停点 `canResume === true`、恢复后 `phase === "action"`。
 *
 * 对齐规则比 `evaluation/plan-eval/eval-game.ts` 的 `loadAlignedGameInput` **更严**：
 * 那边对同签名重复暂停点用 FIFO 消费，并且在版本不一致时只发 warning。本 loader 按
 * `DECISION.md` §2/§4 与 `PREFLIGHT.md` §7.2 的口径：
 * - 版本不一致 ⇒ 该局所有 action 点 `version-mismatch` 排除；
 * - 同一 `stateSignature` 在 trace 或 state log 里出现多次 ⇒ **无法唯一配对**，
 *   整组 `ambiguous-signature` 排除（绝不按序猜）；
 * - 找不到暂停点 ⇒ `signature-unmatched`；
 * - 每条排除都带原因，且**可多条**（`exclusionReasons`）。
 *
 * 被测动作 → `actionKey` 一律走 `action-identity` 的 `resolveActionIdentity`（采集面
 * 字段 + 恢复状态），**不复用** `chosenEqualsEngine` 的集合比较或缺读数降级。
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type GameState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { legalActions } from "../../../mcts/engine-step.js"
import {
  actionKeyOfIdentity,
  buildCanonicalActionTable,
  resolveActionIdentity,
  type ActionIdentityDiagnostic,
  type CapturedActionIdentityV1,
  type CanonicalActionTable,
} from "../action-identity/index.js"
import {
  backfillTraceSignatures,
  type SigBackfillResult,
} from "../../../runtime/plan-oneshot/sig-backfill.js"
import { planStateSignature } from "../../../runtime/plan-oneshot/fields.js"
import { sigHashOf, type PlanTraceEntry, type PlanTraceFile } from "../../../runtime/plan-oneshot/trace.js"
// F1 日志方案 E：sidecar 的 schema 常量与类型只有 `sandbox/runner.ts` 一处定义，这里
// **只读引用**，不在 loader 里复制一份字符串（复制会让"schema 漂移"变成静默兼容）。
import {
  ACTION_RPC_STATE_SCHEMA,
  type ActionRpcStateSidecar,
} from "../../../sandbox/runner.js"
import { classifyDecisionSource, type ChanceDeclaration } from "./decision-source.js"
import { checkInitialStateLeakage, splitOfRawSeed } from "./seeds.js"
import type { SearchBehaviorSeedPool } from "./seeds.js"
import { checkLineageSplitLeakage, type LineageClosure } from "./lineage.js"
import type {
  ExclusionReason,
  GameLoadResult,
  LoadedStateRow,
  SplitName,
  StateLoadDiagnostic,
  StateSourceKind,
  StateStrata,
} from "./types.js"

/** 加载一局所需的全部输入。 */
export interface LoadGameInput {
  gameDir: string
  split: SplitName
  /** 谱系闭合结果（缺省 ⇒ 所有状态按 `lineage-unproven` 排除）。 */
  lineage?: LineageClosure
  /** 实验侧 seed pool（缺省 ⇒ 不校验 split 归属）。 */
  seedPool?: SearchBehaviorSeedPool | null
  /** 归档执行计划是否声明 `chance`（缺省 `unknown` ⇒ 相应状态降级为 unknown）。 */
  chanceDeclaration?: ChanceDeclaration
  /** 覆盖 trace 的 side（一般不需要：trace.side 就是实际执舵侧）。 */
  side?: 0 | 1
  /** planId 覆盖（用于 `executedPlanId` 路由场景）。 */
  executedPlanId?: string
  /**
   * 该批**声明**开启了 action RPC sidecar 采集（`captureActionRpcStates: true`）。
   *
   * 为 `true` 而该局缺 `game_action_state_log.json` ⇒ 整局不合格（`sidecar-missing`），
   * 且批次级 `CorpusLoadResult.corpusEligible=false`：新批次不得进入对齐通过率或正式
   * split（F1-LOG-DECISION §6 末段）。旧产物不声明该开关 ⇒ 走原 pause-log 路径。
   */
  expectActionRpcSidecar?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** 读取 `chosen.actionIdentity`（采集面对象）；缺失或 schema 不符 ⇒ null。 */
export function capturedIdentityOf(entry: PlanTraceEntry): CapturedActionIdentityV1 | null {
  const chosen = (entry as { chosen?: unknown }).chosen
  if (!isRecord(chosen)) return null
  const identity = chosen.actionIdentity
  if (!isRecord(identity)) return null
  if (identity.schemaVersion !== "search-behavior-action/1") return null
  return identity as unknown as CapturedActionIdentityV1
}

interface SignatureIndex {
  /** 签名 → 暂停点下标列表。 */
  bySignature: Map<string, number[]>
  /** 暂停点下标 → 恢复状态。 */
  states: GameState[]
  resumableActionCount: number
}

// ────────────────── action RPC 权威状态 sidecar（F1 日志方案 E） ──────────────────

/** 每局 sidecar 的文件名（与 `batch-runner` 的落盘名一致）。 */
export const ACTION_RPC_SIDECAR_FILE = "game_action_state_log.json"

/** sidecar 读取结果：三种情形必须分开，绝不能把"结构坏了"当成"没有"。 */
export type SidecarReadResult =
  | { kind: "absent" }
  | { kind: "invalid"; reason: string; detail?: Record<string, unknown> }
  | { kind: "ok"; sidecar: ActionRpcStateSidecar }

/**
 * 读取并做**结构**校验（schema / 版本字段 / 帧数与序列化状态数）。
 *
 * 结构不合法 ⇒ `invalid`（整批输入错误），调用方必须整局排除，绝不回退旧暂停日志
 * （F1-LOG-DECISION §6.1、§6.2）。
 *
 * 明确不做：不反序列化、不判断 ordinal 覆盖、不比对签名——那些需要 `side` 与 trace，
 * 在 {@link buildSidecarStates} 与逐条目循环里做。
 */
export async function readActionRpcSidecar(gameDir: string): Promise<SidecarReadResult> {
  let raw: string
  try {
    raw = await readFile(join(gameDir, ACTION_RPC_SIDECAR_FILE), "utf-8")
  } catch (error) {
    const code = (error as { code?: string }).code
    if (code === "ENOENT") return { kind: "absent" }
    return {
      kind: "invalid",
      reason: `cannot read ${ACTION_RPC_SIDECAR_FILE}`,
      detail: { cause: error instanceof Error ? error.message : String(error) },
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return {
      kind: "invalid",
      reason: `${ACTION_RPC_SIDECAR_FILE} is not valid JSON`,
      detail: { cause: error instanceof Error ? error.message : String(error) },
    }
  }
  if (!isRecord(parsed)) {
    return { kind: "invalid", reason: `${ACTION_RPC_SIDECAR_FILE} must be a JSON object` }
  }
  if (parsed.schemaVersion !== ACTION_RPC_STATE_SCHEMA) {
    return {
      kind: "invalid",
      reason: `sidecar schemaVersion must be ${ACTION_RPC_STATE_SCHEMA}`,
      detail: { received: parsed.schemaVersion },
    }
  }
  if (typeof parsed.gameVersion !== "string" || parsed.gameVersion.length === 0) {
    return { kind: "invalid", reason: "sidecar gameVersion must be a non-empty string" }
  }
  if (typeof parsed.coreVersion !== "string" || parsed.coreVersion.length === 0) {
    return { kind: "invalid", reason: "sidecar coreVersion must be a non-empty string" }
  }
  if (parsed.snapshotOnly !== true) {
    return {
      kind: "invalid",
      reason: "sidecar snapshotOnly must be true (空 mutations 不表示转移)",
    }
  }
  const frames = parsed.frames
  if (!Array.isArray(frames) || frames.length === 0) {
    return { kind: "invalid", reason: "sidecar frames must be a non-empty array" }
  }
  const serialized = parsed.serialized
  if (!isRecord(serialized) || !Array.isArray(serialized.log) || !isRecord(serialized.store)) {
    return { kind: "invalid", reason: "sidecar serialized must carry { v, store, log[] }" }
  }
  if (typeof serialized.v !== "string") {
    return { kind: "invalid", reason: "sidecar serialized.v must be a string (core serialization version)" }
  }
  if (serialized.v !== parsed.coreVersion) {
    return {
      kind: "invalid",
      reason: "sidecar coreVersion does not match serialized.v",
      detail: { coreVersion: parsed.coreVersion, serializedV: serialized.v },
    }
  }
  if (frames.length !== serialized.log.length) {
    return {
      kind: "invalid",
      reason: "sidecar frames and serialized states count mismatch",
      detail: { frames: frames.length, states: serialized.log.length },
    }
  }
  for (const [index, frame] of frames.entries()) {
    if (!isRecord(frame) || (frame.side !== 0 && frame.side !== 1)) {
      return {
        kind: "invalid",
        reason: `sidecar frames[${String(index)}].side must be 0 or 1`,
        detail: { frame },
      }
    }
    if (typeof frame.actionOrdinal !== "number" || !Number.isInteger(frame.actionOrdinal) || frame.actionOrdinal < 0) {
      return {
        kind: "invalid",
        reason: `sidecar frames[${String(index)}].actionOrdinal must be a non-negative integer`,
        detail: { frame },
      }
    }
  }
  return { kind: "ok", sidecar: parsed as unknown as ActionRpcStateSidecar }
}

/** 按 `(side, actionOrdinal)` 建索引的结果。 */
export type SidecarStateIndex =
  | { ok: true; stateByOrdinal: Map<number, GameState>; frameCount: number }
  | { ok: false; reason: ExclusionReason; message: string; detail?: Record<string, unknown> }

/**
 * 反序列化 sidecar 并在**当前 side** 上建立 `actionOrdinal → 权威状态` 的唯一映射。
 *
 * 校验（任一失败即整局排除，不回退旧暂停）：
 * 1. 用 sidecar 自己的 `gameVersion` 反序列化（权威版本，不沿用 trace 的猜测）；
 * 2. 当前 side 的 ordinal 必须**恰好覆盖** `0..actionCount-1`，缺帧/额外帧都算不通过；
 * 3. ordinal 必须唯一（重复帧 = 串侧或重复采集）。
 */
export function buildSidecarStates(
  sidecar: ActionRpcStateSidecar,
  side: 0 | 1,
  actionCount: number,
): SidecarStateIndex {
  let states: ReturnType<typeof deserializeGameStateLog>
  try {
    states = deserializeGameStateLog(
      getData(sidecar.gameVersion),
      sidecar.serialized as unknown as Parameters<typeof deserializeGameStateLog>[1],
    )
  } catch (error) {
    return {
      ok: false,
      reason: "sidecar-invalid",
      message: "sidecar states cannot be deserialized with its own gameVersion",
      detail: { cause: error instanceof Error ? error.message : String(error) },
    }
  }
  if (states.length !== sidecar.frames.length) {
    return {
      ok: false,
      reason: "sidecar-invalid",
      message: "sidecar deserialized state count does not match frames",
      detail: { states: states.length, frames: sidecar.frames.length },
    }
  }

  const stateByOrdinal = new Map<number, GameState>()
  let sideFrameCount = 0
  for (let index = 0; index < sidecar.frames.length; index++) {
    const frame = sidecar.frames[index]
    if (frame.side !== side) continue
    sideFrameCount++
    if (stateByOrdinal.has(frame.actionOrdinal)) {
      return {
        ok: false,
        reason: "sidecar-ordinal-duplicate",
        message: `sidecar has duplicate actionOrdinal ${String(frame.actionOrdinal)} for side ${String(side)}`,
        detail: { actionOrdinal: frame.actionOrdinal, side },
      }
    }
    stateByOrdinal.set(frame.actionOrdinal, states[index].state)
  }

  if (sideFrameCount !== actionCount) {
    return {
      ok: false,
      reason: "sidecar-ordinal-missing",
      message: `sidecar has ${String(sideFrameCount)} frames for side ${String(side)} but trace has ${String(actionCount)} action entries`,
      detail: { sideFrameCount, actionCount, side },
    }
  }
  for (let ordinal = 0; ordinal < actionCount; ordinal++) {
    if (!stateByOrdinal.has(ordinal)) {
      return {
        ok: false,
        reason: "sidecar-ordinal-missing",
        message: `sidecar is missing actionOrdinal ${String(ordinal)} for side ${String(side)}`,
        detail: { missingOrdinal: ordinal, side },
      }
    }
  }
  return { ok: true, stateByOrdinal, frameCount: sideFrameCount }
}

interface SignatureIndex {
  /** 签名 → 暂停点下标列表。 */
  bySignature: Map<string, number[]>
  /** 暂停点下标 → 恢复状态。 */
  states: GameState[]
  resumableActionCount: number
}

function buildSignatureIndex(
  stateLog: ReturnType<typeof deserializeGameStateLog>,
  side: 0 | 1,
): SignatureIndex {
  const bySignature = new Map<string, number[]>()
  const states: GameState[] = []
  let resumableActionCount = 0
  stateLog.forEach((entry, index) => {
    if (!entry.canResume || entry.state.phase !== "action") return
    resumableActionCount++
    const signature = planStateSignature(exposeState(side, entry.state))
    const list = bySignature.get(signature)
    if (list) list.push(index)
    else bySignature.set(signature, [index])
    states[index] = entry.state
  })
  return { bySignature, states, resumableActionCount }
}

/** 分层字段：缺读数的维度记 null（不猜 false）。 */
function strataOf(input: {
  entry: PlanTraceEntry
  legalActionCount: number
  lineageId: string
  planId: string
  gameId: string
  seed: number | null
  side: 0 | 1
  deckCodes: readonly string[] | null
  opponentPolicy: string | null
  gameVersion: string
  matchedRule: boolean
  fallbackUsed: boolean
  chanceBranch: boolean
  chanceProvided: boolean
  decisionSource: string
}): StateStrata {
  const threat = (input.entry as { threat?: unknown }).threat
  const budget = (input.entry as { budget?: unknown }).budget
  const lethalAvailable = isRecord(threat) && typeof threat.lethal === "boolean"
    ? threat.lethal
    : null
  const underThreat = isRecord(threat) && typeof threat.maxDamage === "number"
    ? threat.maxDamage > 0
    : null
  const resourceTight = isRecord(budget) && typeof budget.hit === "boolean" ? budget.hit : null
  const thenMiss = Array.isArray((input.entry as { thenMiss?: unknown }).thenMiss)
    && ((input.entry as { thenMiss?: unknown[] }).thenMiss ?? []).length > 0
  return {
    round: input.entry.round,
    turn: input.entry.turn,
    legalActionCount: input.legalActionCount,
    lethalAvailable,
    underThreat,
    resourceTight,
    matchedRule: input.matchedRule,
    fallbackUsed: input.fallbackUsed,
    thenMiss,
    chanceBranch: input.chanceBranch,
    chanceProvided: input.chanceProvided,
    lineageId: input.lineageId,
    planId: input.planId,
    gameId: input.gameId,
    seed: input.seed,
    side: input.side,
    deckCodes: input.deckCodes,
    opponentPolicy: input.opponentPolicy,
    gameVersion: input.gameVersion,
  }
}

/** 状态行 id：`<planId>:<gameId>:<seq>`（seq 在 trace 内唯一且稳定）。 */
export function stateIdOf(planId: string, gameId: string, seq: number): string {
  return `${planId}:${gameId}:s${String(seq)}`
}

/**
 * 加载一局对局的合格 action 状态。
 *
 * 不抛"研究分类"错误；只有**结构性**失败（文件缺失、JSON 不可解析）才抛，因为那属于
 * 整批错误。单点问题一律转成排除原因。
 */
export async function loadGameStates(input: LoadGameInput): Promise<GameLoadResult> {
  const diagnostics: StateLoadDiagnostic[] = []
  const exclusionCounts: Partial<Record<ExclusionReason, number>> = {}
  const noteExclusion = (reason: ExclusionReason): void => {
    exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1
  }
  const rows: LoadedStateRow[] = []

  const tracePath = join(input.gameDir, "plan_trace.json")
  const stateLogPath = join(input.gameDir, "game_state_log.json")
  const trace = JSON.parse(await readFile(tracePath, "utf-8")) as PlanTraceFile

  const side = input.side ?? trace.side
  const planId = input.executedPlanId ?? trace.executedPlanId ?? trace.planId
  const gameId = input.gameDir.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? input.gameDir
  const traceSignatures: "full" | "lean" = trace.traceSignatures === "lean" ? "lean" : "full"
  const sidecarExpected = input.expectActionRpcSidecar === true

  // ── 状态来源判定（整局单一来源，绝不逐点混用） ────────────────────────────────
  const sidecarRead = await readActionRpcSidecar(input.gameDir)
  const actionEntries = trace.entries.filter((entry) => entry.method === "action")
  let stateSource: StateSourceKind = "pause-log"
  let sidecarIneligible = false
  /** sidecar 模式下的 (ordinal → 权威状态)；非 sidecar 模式恒 null。 */
  let sidecarIndex: Map<number, GameState> | null = null
  /** 整局级 sidecar 问题（会作用到每个 action 条目）。 */
  let gameLevelSidecarReason: ExclusionReason | null = null

  if (sidecarRead.kind === "ok") {
    stateSource = "action-rpc-sidecar"
    const built = buildSidecarStates(sidecarRead.sidecar, side, actionEntries.length)
    if (built.ok) {
      sidecarIndex = built.stateByOrdinal
      // 版本一致性：trace 声明的 gameVersion 必须等于 sidecar 的权威版本。
      if (trace.gameVersion !== undefined && trace.gameVersion !== sidecarRead.sidecar.gameVersion) {
        gameLevelSidecarReason = "version-mismatch"
        diagnostics.push({
          code: "version-mismatch",
          severity: "error",
          module: "state-loader",
          message: `trace gameVersion ${String(trace.gameVersion)} does not match sidecar gameVersion ${String(sidecarRead.sidecar.gameVersion)}`,
          gameDir: input.gameDir,
          detail: { traceGameVersion: trace.gameVersion, sidecarGameVersion: sidecarRead.sidecar.gameVersion },
        })
      }
    } else {
      sidecarIneligible = true
      gameLevelSidecarReason = built.reason
      diagnostics.push({
        code: built.reason,
        severity: "error",
        module: "state-loader",
        message: built.message,
        gameDir: input.gameDir,
        planId,
        detail: built.detail,
      })
    }
  } else if (sidecarRead.kind === "invalid") {
    stateSource = "action-rpc-sidecar"
    sidecarIneligible = true
    gameLevelSidecarReason = "sidecar-invalid"
    diagnostics.push({
      code: "sidecar-invalid",
      severity: "error",
      module: "state-loader",
      message: sidecarRead.reason,
      gameDir: input.gameDir,
      planId,
      detail: sidecarRead.detail,
    })
  } else if (sidecarExpected) {
    // 声明开启了采集却没有 sidecar：新批次整批不合格（不得进入对齐率或 split）。
    // 这里**仍然切到 sidecar 模式**：不回退旧暂停日志（回退就等于用不合格批产出读数）。
    stateSource = "action-rpc-sidecar"
    sidecarIneligible = true
    gameLevelSidecarReason = "sidecar-missing"
    diagnostics.push({
      code: "sidecar-missing",
      severity: "error",
      module: "state-loader",
      message: `batch declares action-rpc-state capture but ${ACTION_RPC_SIDECAR_FILE} is missing`,
      gameDir: input.gameDir,
      planId,
    })
  }

  const sidecarMode = stateSource === "action-rpc-sidecar"

  // 旧 pause log：sidecar 模式下**不读取**（整局只用 sidecar）；旧路径必须存在。
  let rawLog: (Parameters<typeof deserializeGameStateLog>[1] & { gv?: Version }) | null = null
  let stateLog: ReturnType<typeof deserializeGameStateLog> | null = null
  try {
    rawLog = JSON.parse(await readFile(stateLogPath, "utf-8")) as Parameters<
      typeof deserializeGameStateLog
    >[1] & { gv?: Version }
    stateLog = deserializeGameStateLog(getData(rawLog.gv ?? CURRENT_VERSION), rawLog)
  } catch (error) {
    if (!sidecarMode) throw error
    diagnostics.push({
      code: "corpus-error",
      severity: "warning",
      module: "state-loader",
      message: "game_state_log.json is missing or unreadable; the action-rpc sidecar is authoritative for this game",
      gameDir: input.gameDir,
      cause: error instanceof Error ? error.message : String(error),
    })
  }

  // lean 回填**只在旧路径**做：sidecar 模式用计算签名核对 sigHash，绝不从旧暂停回填。
  let backfill: SigBackfillResult = { attempted: 0, restored: 0, missed: 0 }
  if (!sidecarMode && traceSignatures === "lean") {
    backfill = await backfillTraceSignatures(input.gameDir, trace)
    if (backfill.missed > 0) {
      diagnostics.push({
        code: "no-signature",
        severity: "warning",
        module: "state-loader",
        message: `lean signature backfill missed ${String(backfill.missed)}/${String(backfill.attempted)} entries`,
        gameDir: input.gameDir,
        detail: { ...backfill },
      })
    }
  }

  // 版本一致性（旧路径：loader 自己排除，不沿用 warning 后继续）。
  const stateGv = rawLog?.gv ?? null
  const versionMismatch = !sidecarMode && trace.gameVersion !== undefined && stateGv !== null
    && trace.gameVersion !== stateGv
  if (versionMismatch) {
    diagnostics.push({
      code: "version-mismatch",
      severity: "error",
      module: "state-loader",
      message: `trace gameVersion ${String(trace.gameVersion)} does not match state log gv ${String(stateGv)}`,
      gameDir: input.gameDir,
      detail: { traceGameVersion: trace.gameVersion, stateLogVersion: stateGv },
    })
  }

  const index = stateLog === null ? null : buildSignatureIndex(stateLog, side)
  const traceSigCounts = new Map<string, number>()
  for (const entry of trace.entries) {
    if (entry.method !== "action") continue
    const sig = entry.stateSignature
    if (sig === undefined) continue
    traceSigCounts.set(sig, (traceSigCounts.get(sig) ?? 0) + 1)
  }

  // 谱系与 split 归属。
  const lineageId = input.lineage?.lineageIdByPlanId.get(planId) ?? null
  const planContentHash = input.lineage?.rootContentHashByPlanId.get(planId) ?? null
  if (lineageId === null) {
    diagnostics.push({
      code: "lineage-unproven",
      severity: "error",
      module: "state-loader",
      message: `plan ${planId} has no provable lineage; the whole game is excluded from the formal split`,
      gameDir: input.gameDir,
      planId,
    })
  }
  let split: SplitName | null = lineageId === null ? null : input.split
  if (split !== null && input.seedPool && trace.seed !== null) {
    const seedSplit = splitOfRawSeed(input.seedPool, trace.seed)
    if (seedSplit === null || seedSplit !== split) {
      diagnostics.push({
        code: "split-leakage",
        severity: "error",
        module: "state-loader",
        message: `raw seed ${String(trace.seed)} is not assigned to split ${split} by the experiment seed pool`,
        gameDir: input.gameDir,
        planId,
        detail: { seed: trace.seed, seedSplit, declaredSplit: split },
      })
      split = null
    }
  }
  if (split === null && input.seedPool && trace.seed !== null) split = null

  const chanceDeclaration = input.chanceDeclaration ?? "unknown"
  const gameVersion = sidecarMode
    ? (sidecarRead.kind === "ok" ? sidecarRead.sidecar.gameVersion : trace.gameVersion ?? stateGv ?? "(unknown)")
    : (trace.gameVersion ?? stateGv ?? "(unknown)")

  /** 当前 side 的第 n 个 action 条目 ⇔ sidecar `actionOrdinal = n`。 */
  let actionOrdinal = -1
  for (const entry of trace.entries) {
    if (entry.method !== "action") {
      noteExclusion("non-action-method")
      continue
    }
    actionOrdinal++
    const ordinalOfEntry = actionOrdinal
    const exclusionReasons: ExclusionReason[] = []
    const actionKeyOfEntry = capturedIdentityOf(entry)

    if (versionMismatch) exclusionReasons.push("version-mismatch")
    // 整局级的 sidecar 问题（缺文件 / 结构不合法 / ordinal 覆盖不全 / 版本不符）：
    // 作用到每个 action 条目，绝不因为"取不到"就回退旧暂停。
    if (gameLevelSidecarReason !== null) exclusionReasons.push(gameLevelSidecarReason)

    let state: GameState | null = null
    let stateLogIndex = -1
    let actionStateOrdinal: number | undefined
    /** 校验通过的完整签名（sidecar 模式下由权威状态计算）。 */
    let verifiedSignature: string | null = null

    if (sidecarMode) {
      const authoritative = sidecarIndex?.get(ordinalOfEntry) ?? null
      actionStateOrdinal = ordinalOfEntry
      if (authoritative === null) {
        // 正常情况下不会被触发（buildSidecarStates 已校验覆盖），保留为防线的显式失败。
        if (gameLevelSidecarReason === null) exclusionReasons.push("sidecar-ordinal-missing")
      } else if (authoritative.phase !== "action") {
        exclusionReasons.push("sidecar-illegal-phase")
      } else {
        state = authoritative
        const computed = planStateSignature(exposeState(side, authoritative))
        if (traceSignatures === "full") {
          if (entry.stateSignature === undefined) exclusionReasons.push("no-signature")
          else if (entry.stateSignature !== computed) exclusionReasons.push("sidecar-signature-mismatch")
          else verifiedSignature = computed
        } else {
          // lean：计算签名核对 sigHash 并恢复完整签名，不从旧暂停回填。
          if (entry.sigHash === undefined) exclusionReasons.push("no-signature")
          else if (sigHashOf(computed) !== entry.sigHash) exclusionReasons.push("sidecar-signature-mismatch")
          else {
            entry.stateSignature = computed
            verifiedSignature = computed
          }
        }
        // 签名核对不通过 ⇒ 该点的权威状态与 trace 记录不是同一个决策视图。
        // 此时**不再**用它推导合法动作表或动作身份（否则等于用不可信状态猜决策事实），
        // 只保留状态级排除原因。
        if (verifiedSignature === null) state = null
      }
    } else {
      const signature = entry.stateSignature
      if (signature === undefined) {
        exclusionReasons.push("no-signature")
      } else if (index === null) {
        exclusionReasons.push("signature-unmatched")
      } else {
        const logIndices = index.bySignature.get(signature) ?? []
        const traceCount = traceSigCounts.get(signature) ?? 1
        if (logIndices.length === 0) {
          exclusionReasons.push("signature-unmatched")
          // t4 发现 F1：reroll 边界后的决策点，trace 的 stateSignature 可能是一个
          // **state log 从不记录的中间态**（对手手牌/牌库/支援与骰子数都与最近暂停点不同）。
          // 这不是宽松匹配能补的缺口：`stateSignature` 来自 trace 记录时的视图，而日志只
          // 保存暂停点状态。这里只为该情形加一条可机检的诊断（不改变排除口径），
          // 让闸门报告能把"reroll 边界缺陷"与其它未匹配分开计数。
          const previousMethods = trace.entries.filter((e) => e.seq < entry.seq).slice(-1)
          if (previousMethods.some((previous) => previous.method === "rerollDice")) {
            diagnostics.push({
              code: "signature-unmatched",
              severity: "warning",
              module: "state-loader",
              message:
                "decision state signature is not recorded in the state log after a rerollDice boundary " +
                "(trace-time view differs from every logged pause in opponent hand/pile/support/dice count)",
              gameDir: input.gameDir,
              planId,
              detail: { traceSeq: entry.seq, rerollBoundary: true },
            })
          }
        } else if (logIndices.length > 1 || traceCount > 1) {
          // 无法唯一配对：禁止 FIFO 猜（这是与 eval-game 的关键差异）。
          exclusionReasons.push("ambiguous-signature")
        } else {
          stateLogIndex = logIndices[0]
          state = index.states[stateLogIndex] ?? null
          if (state === null) exclusionReasons.push("signature-unmatched")
          else if (state.phase !== "action") exclusionReasons.push("non-action-phase")
          else verifiedSignature = signature
        }
      }
    }

    // 决策来源（纯函数，独立于恢复是否成功）。
    const verdict = classifyDecisionSource({
      matchedRule: entry.matchedRule,
      fallbackUsed: entry.fallbackUsed,
      fallbackPolicy: (entry as { fallbackPolicy?: unknown }).fallbackPolicy,
      chosen: entry.chosen,
      chance: (entry as { chance?: unknown }).chance,
      search: (entry as { search?: unknown }).search,
      spend: (entry as { spend?: unknown }).spend,
      chanceDeclaration,
    })
    for (const reason of verdict.exclusionReasons) exclusionReasons.push(reason)

    if (actionKeyOfEntry === null) exclusionReasons.push("action-identity-missing")

    // 规范化动作表（只在状态可用时构建；否则该点的合法动作数不可知）。
    let table: CanonicalActionTable | null = null
    let identityDiagnostics: ActionIdentityDiagnostic[] = []
    let llmActionKey: string | null = null
    if (state !== null) {
      const actions = await legalActions(state)
      table = buildCanonicalActionTable(actions, { state, who: side })
      if (table.eligibleActionKeys.length <= 1) exclusionReasons.push("single-candidate")
      if (actionKeyOfEntry !== null) {
        const resolved = resolveActionIdentity(actionKeyOfEntry, state, { who: side })
        if (!resolved.ok) {
          identityDiagnostics = resolved.diagnostics
          exclusionReasons.push("identity-unresolved")
        } else {
          // 被测动作 → 唯一 actionKey：与动作表用**同一个**哈希入口（`actionKeyOfIdentity`），
          // 不在这里另写一套规范化规则。
          const { actionKey } = actionKeyOfIdentity(resolved.identity)
          const matches = table.entries.filter((candidate) => candidate.actionKey === actionKey)
          if (matches.length === 0) {
            exclusionReasons.push("llm-action-unmapped")
          } else if (matches.length > 1 || table.ambiguousActionKeys.includes(actionKey)) {
            exclusionReasons.push("ambiguous-action-identity")
          } else {
            llmActionKey = actionKey
          }
        }
      }
    }

    if (split === null && lineageId !== null) {
      // seed 归属失败（已在上面记诊断）：按 split 泄漏排除。
      exclusionReasons.push("split-leakage")
    }
    if (lineageId === null) exclusionReasons.push("lineage-unproven")

    const dedupedReasons = dedupeExclusions(exclusionReasons)
    for (const reason of dedupedReasons) noteExclusion(reason)

    const alignmentQuality = dedupedReasons.length === 0 ? "exact" : "partial"
    const selectedForPrimary = dedupedReasons.length === 0
      && verdict.decisionSource === "rule-native"
      && verdict.runtimeGate === "none"
      && llmActionKey !== null

    const legalActionCount = table === null ? 0 : table.eligibleActionKeys.length
    const strata = strataOf({
      entry,
      legalActionCount,
      lineageId: lineageId ?? "(unproven)",
      planId,
      gameId,
      seed: trace.seed ?? null,
      side,
      deckCodes: trace.deckCodes ?? null,
      opponentPolicy: trace.opponentPolicy ?? null,
      gameVersion,
      matchedRule: entry.matchedRule !== null && entry.matchedRule !== undefined,
      fallbackUsed: entry.fallbackUsed === true,
      chanceBranch: (entry as { chance?: unknown }).chance !== undefined,
      chanceProvided: verdict.chanceApplied,
      decisionSource: verdict.decisionSource,
    })

    for (const diagnostic of identityDiagnostics) {
      diagnostics.push({
        code: "identity-unresolved",
        severity: "error",
        module: "state-loader",
        message: diagnostic.message,
        gameDir: input.gameDir,
        planId,
        detail: diagnostic.detail,
      })
    }

    rows.push({
      stateId: stateIdOf(planId, gameId, entry.seq),
      lineageId: lineageId ?? "(unproven)",
      planId,
      planContentHash: planContentHash ?? "",
      gameId,
      split: split ?? input.split,
      strata,
      samplingWeight: 1,
      stateSignature: verifiedSignature ?? "",
      legalActionHash: table?.legalActionHash ?? "",
      llmActionKey,
      alignmentQuality,
      decisionSource: verdict.decisionSource,
      runtimeGate: verdict.runtimeGate,
      chanceApplied: verdict.chanceApplied,
      fallbackPolicy: verdict.fallbackPolicy,
      exclusionReason: dedupedReasons.length > 0 ? dedupedReasons[0] : null,
      exclusionReasons: dedupedReasons,
      selectedForPrimary,
      state: state ?? undefined,
      source: {
        gameDir: input.gameDir,
        traceSeq: entry.seq,
        stateLogIndex,
        traceSignatures,
        backfill: { attempted: backfill.attempted, restored: backfill.restored, missed: backfill.missed },
        stateSource,
        ...(sidecarMode ? { actionStateOrdinal } : {}),
        ...(sidecarMode && sidecarRead.kind === "ok"
          ? { sidecarSchemaVersion: sidecarRead.sidecar.schemaVersion }
          : {}),
      },
    })
  }

  return {
    gameDir: input.gameDir,
    planId,
    side,
    rows,
    diagnostics,
    exclusionCounts,
    traceEntries: trace.entries.length,
    actionEntries: actionEntries.length,
    stateSource,
    sidecarExpected,
    sidecarPresent: sidecarRead.kind === "ok",
    sidecarIneligible,
  }
}

/** 去重并保持稳定主因序（报表主因 = 第一个原因）。 */
export function dedupeExclusions(reasons: readonly ExclusionReason[]): ExclusionReason[] {
  const out: ExclusionReason[] = []
  for (const reason of reasons) if (!out.includes(reason)) out.push(reason)
  return out
}

/** 语料级加载输入。 */
export interface LoadCorpusInput {
  games: readonly LoadGameInput[]
}

/** 语料级加载结果。 */
export interface CorpusLoadResult {
  rows: LoadedStateRow[]
  diagnostics: StateLoadDiagnostic[]
  exclusionCounts: Partial<Record<ExclusionReason, number>>
  /** 逐局结果（供报表拆分与复核）。 */
  games: GameLoadResult[]
  /** 正式划分的最低谱系要求是否满足。 */
  lineageSplitLeakage: { ok: boolean; conflicts: { lineageId: string; splits: string[] }[] }
  initialStateLeakage: { ok: boolean; leaks: { hash: string; splits: SplitName[]; gameIds: string[] }[] }
  /** 同一 `stateSignature` 在语料里重复出现的状态（按 `duplicate-state-signature` 排除）。 */
  duplicateStateSignatures: { stateSignature: string; stateIds: string[] }[]
  /** 主结果可用行（`selectedForPrimary`）。 */
  primaryRows: LoadedStateRow[]
  /**
   * 批次是否合格（F1-LOG-DECISION §6 末段）。
   *
   * `false` ⇒ 本批**不得**进入对齐通过率计算或正式 split，即使个别行看似通过：
   * - 有对局声明开启 sidecar 采集却缺 `game_action_state_log.json`；
   * - 有对局的 sidecar 结构/版本/ordinal/签名不合法（整局不可恢复）；
   * - 同一局内的状态来源不一致（sidecar 与旧暂停混用）；
   * - 语料的 split/初始状态泄漏检查未通过。
   */
  corpusEligible: boolean
  /** 批次不合格的具体原因（空 ⇒ 合格）。 */
  corpusInvalidReasons: string[]
  /** 逐局来源汇总（复核用）：`{ gameDir, stateSource, sidecarPresent, ineligible }`。 */
  sourceSummary: {
    gameDir: string
    stateSource: StateSourceKind
    sidecarExpected: boolean
    sidecarPresent: boolean
    sidecarIneligible: boolean
  }[]
}

/**
 * 加载整个语料：逐局加载 → 语料级重复/泄漏检查 → 重算 `selectedForPrimary`。
 *
 * 重复 `stateSignature` 一律排除：跨 split 的同一决策状态会把 test 泄漏进参数选择，
 * 同 split 内的重复也会让配对统计重复计数（`DECISION.md` §5 的 seed-leakage 同源纪律）。
 */
export async function loadStateCorpus(input: LoadCorpusInput): Promise<CorpusLoadResult> {
  const games: GameLoadResult[] = []
  const diagnostics: StateLoadDiagnostic[] = []
  const exclusionCounts: Partial<Record<ExclusionReason, number>> = {}
  const bump = (reason: ExclusionReason): void => {
    exclusionCounts[reason] = (exclusionCounts[reason] ?? 0) + 1
  }
  for (const game of input.games) {
    const result = await loadGameStates(game)
    games.push(result)
    diagnostics.push(...result.diagnostics)
    for (const [reason, count] of Object.entries(result.exclusionCounts)) {
      exclusionCounts[reason as ExclusionReason] = (exclusionCounts[reason as ExclusionReason] ?? 0) + (count ?? 0)
    }
  }

  const allRows = games.flatMap((game) => game.rows)

  // 同一 stateSignature 重复（只在"对齐成功"的行之间比较：未对齐的行签名不可信）。
  const idsBySignature = new Map<string, string[]>()
  for (const row of allRows) {
    if (row.stateSignature === "") continue
    if (row.exclusionReasons.includes("signature-unmatched")) continue
    if (row.exclusionReasons.includes("ambiguous-signature")) continue
    const list = idsBySignature.get(row.stateSignature) ?? []
    list.push(row.stateId)
    idsBySignature.set(row.stateSignature, list)
  }
  const duplicateStateSignatures: { stateSignature: string; stateIds: string[] }[] = []
  for (const [stateSignature, stateIds] of idsBySignature) {
    if (stateIds.length > 1) {
      duplicateStateSignatures.push({ stateSignature, stateIds: [...stateIds].sort() })
    }
  }
  duplicateStateSignatures.sort((a, b) =>
    a.stateSignature < b.stateSignature ? -1 : a.stateSignature > b.stateSignature ? 1 : 0,
  )
  const duplicateIds = new Set(duplicateStateSignatures.flatMap((entry) => entry.stateIds))
  const rows = allRows.map((row) => {
    if (!duplicateIds.has(row.stateId)) return row
    const exclusionReasons = dedupeExclusions([...row.exclusionReasons, "duplicate-state-signature"])
    bump("duplicate-state-signature")
    return {
      ...row,
      exclusionReasons,
      exclusionReason: exclusionReasons[0],
      alignmentQuality: "partial" as const,
      selectedForPrimary: false,
    }
  })
  if (duplicateStateSignatures.length > 0) {
    diagnostics.push({
      code: "duplicate-state-signature",
      severity: "error",
      module: "state-loader",
      message: `${String(duplicateStateSignatures.length)} state signatures appear more than once in the corpus; all of them are excluded`,
      detail: { count: duplicateStateSignatures.length },
    })
  }

  const lineageSplitLeakage = checkLineageSplitLeakage(
    rows.filter((row) => row.exclusionReasons.length === 0).map((row) => ({ lineageId: row.lineageId, split: row.split })),
  )
  if (!lineageSplitLeakage.ok) {
    diagnostics.push({
      code: "split-leakage",
      severity: "error",
      module: "state-loader",
      message: `${String(lineageSplitLeakage.conflicts.length)} lineages appear in more than one split`,
      detail: { conflicts: lineageSplitLeakage.conflicts },
    })
  }

  const initialStateLeakage = checkInitialStateLeakage(
    rows
      .filter((row) => row.exclusionReasons.length === 0)
      .map((row) => ({
        split: row.split,
        normalizedInitialStateHash: row.stateSignature,
        gameId: row.gameId,
      })),
  )
  diagnostics.push(...initialStateLeakage.diagnostics)

  // ── 批次级合格判定（F1-LOG-DECISION §6 末段） ────────────────────────────────
  // 逐局来源汇总 + 三条硬门槛：声明开启却缺 sidecar / sidecar 不合法 / 行内来源混用。
  const sourceSummary = games.map((game) => ({
    gameDir: game.gameDir,
    stateSource: game.stateSource,
    sidecarExpected: game.sidecarExpected,
    sidecarPresent: game.sidecarPresent,
    sidecarIneligible: game.sidecarIneligible,
  }))
  const corpusInvalidReasons: string[] = []
  const missingSidecar = games.filter((game) => game.sidecarExpected && !game.sidecarPresent)
  if (missingSidecar.length > 0) {
    corpusInvalidReasons.push(
      `${String(missingSidecar.length)} game(s) declare action-rpc-state capture but have no ${ACTION_RPC_SIDECAR_FILE}`,
    )
    diagnostics.push({
      code: "sidecar-missing",
      severity: "error",
      module: "state-loader",
      message: corpusInvalidReasons[corpusInvalidReasons.length - 1],
      detail: { gameDirs: missingSidecar.map((game) => game.gameDir).slice(0, 16) },
    })
  }
  const invalidSidecar = games.filter((game) => game.sidecarIneligible && !(game.sidecarExpected && !game.sidecarPresent))
  if (invalidSidecar.length > 0) {
    corpusInvalidReasons.push(
      `${String(invalidSidecar.length)} game(s) have an unusable ${ACTION_RPC_SIDECAR_FILE}`,
    )
    diagnostics.push({
      code: "sidecar-invalid",
      severity: "error",
      module: "state-loader",
      message: corpusInvalidReasons[corpusInvalidReasons.length - 1],
      detail: { gameDirs: invalidSidecar.map((game) => game.gameDir).slice(0, 16) },
    })
  }
  const mixedSources = games.filter((game) => new Set(game.rows.map((row) => row.source.stateSource)).size > 1)
  if (mixedSources.length > 0) {
    corpusInvalidReasons.push(
      `${String(mixedSources.length)} game(s) mix action-rpc-sidecar and pause-log states within one game`,
    )
    diagnostics.push({
      code: "corpus-error",
      severity: "error",
      module: "state-loader",
      message: corpusInvalidReasons[corpusInvalidReasons.length - 1],
      detail: { gameDirs: mixedSources.map((game) => game.gameDir).slice(0, 16) },
    })
  }
  if (!lineageSplitLeakage.ok) {
    corpusInvalidReasons.push("lineage split leakage detected")
  }
  if (!initialStateLeakage.ok) {
    corpusInvalidReasons.push("initial-state leakage across splits detected")
  }
  const corpusEligible = corpusInvalidReasons.length === 0

  const primaryRows = corpusEligible ? rows.filter((row) => row.selectedForPrimary) : []
  return {
    rows,
    diagnostics,
    exclusionCounts,
    games,
    lineageSplitLeakage,
    initialStateLeakage: { ok: initialStateLeakage.ok, leaks: initialStateLeakage.leaks },
    duplicateStateSignatures,
    primaryRows,
    corpusEligible,
    corpusInvalidReasons,
    sourceSummary,
  }
}
