// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L1 窗口层：从 `game_state_log.json` 重放切窗口（action-attribution-spec §三 L1）。
 *
 * 为什么不是「combat-windows 已有产物」：combat-windows 管线的输入是 runtime-plans
 * 会话产物（digest / fragment / feedback 三件套，见 `learning/combat-windows/artifact-utils.ts`），
 * 本机 `output/` 下不存在该类产物（W0 报告同口径）。因此 L1 走**等价语义的直接切片路径**：
 * 切片单位沿用 `window-extractor.ts` 的 `shouldSplitSequence` 判据 —— 同 round + 同 turn
 * （即同一行动方）+ 未 completed/interrupted ⇒ 窗口 = 「一个行动方在同一个 round 内的行动序列」。
 *
 * 两个机械判定：
 * 1. **真行动决策点**：canResume & phase=action 的暂停点并不都是决策点——引擎在行动结算
 *    过程中也会暂停（`mutateExtensionState` 一类）。判定 = 若存在某合法候选 `step` 后与
 *    **后续某个暂停点的语义指纹**相同，则该暂停点是引擎在等该行动方选行动。
 * 2. **实际行动**：上述命中的候选即实际行动（`action_index` = 引擎完整 slate 下标，
 *    与 PolicyPlayerIO 的 `candidate_id` 同空间）。
 *
 * 指纹用 `semanticStateFingerprint`（可见状态：血量/能量/骰子/手牌/实体/相位/回合/行动方），
 * **不**含 extension 状态与 id 计数器 —— 后者是暂停机制的簿记，会把同一语义局面判成不同。
 */

import type { GameState } from "@gi-tcg/core"
import { ActionValidity } from "@gi-tcg/typings"

import { SimAdapter } from "../../runtime/adapters/sim-adapter.js"
import { getCachedLegalActionsWithMeta } from "../../runtime/adapters/legal-actions-cache.js"
import type { ActionInfoWithModification } from "../../runtime/adapters/internal-types.js"
import type {
  WindowSliceSetV1,
  WindowSliceV1,
  WindowStepV1,
} from "./types.js"

/** 状态日志条目（`deserializeGameStateLog` 的产出元素；只取本模块用到的字段） */
export interface ReplayEntry {
  readonly state: GameState
  readonly canResume: boolean
  readonly mutations?: readonly unknown[]
}

/** 稳定序列化：对象键排序、Map 转条目数组（避免键序噪声让同语义局面判成不同）。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`
  if (value instanceof Map) {
    const entries = [...value.entries()].map(
      ([k, v]) => `${stableStringify(k)}:${stableStringify(v)}`,
    )
    entries.sort()
    return `{${entries.join(",")}}`
  }
  if (value instanceof Set) {
    const items = [...value.values()].map((v) => stableStringify(v))
    items.sort()
    return `[${items.join(",")}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
  entries.sort()
  return `{${entries.join(",")}}`
}

/**
 * 语义状态指纹：只收**可见局面**（血量/能量/附着/骰子/手牌/实体/相位/回合/行动方/胜负）。
 *
 * 故意排除：`extensions`（暂停簿记）、`iterators`（id 计数器/随机数流）、`pile`（牌堆顺序）、
 * `flags` 与各类 log 缓冲（过程日志）。这些字段在「同一语义局面」上可以合法不同。
 */
export function semanticStateFingerprint(state: GameState): string {
  const playerFingerprint = (who: 0 | 1) => {
    const p = state.players[who]
    return {
      active: p.activeCharacterId,
      dice: [...p.dice],
      hand: p.hands.map((e) => e.definition.id).sort((a, b) => a - b),
      pile: p.pile.length,
      declaredEnd: p.declaredEnd,
      hasDefeated: p.hasDefeated,
      defeatedSwitching: p.defeatedSwitching,
      legendUsed: p.legendUsed,
      skipNextTurn: p.skipNextTurn,
      characters: p.characters.map((c) => ({
        def: c.definition.id,
        hp: c.variables.health,
        energy: c.variables.energy,
        alive: c.variables.alive,
        aura: c.variables.aura ?? 0,
        entities: c.entities
          .map((e) => `${e.definition.id}:${stableStringify(e.variables)}`)
          .sort(),
      })),
      supports: p.supports.map((e) => `${e.definition.id}:${stableStringify(e.variables)}`).sort(),
      summons: p.summons.map((e) => `${e.definition.id}:${stableStringify(e.variables)}`).sort(),
      statuses: p.combatStatuses
        .map((e) => `${e.definition.id}:${stableStringify(e.variables)}`)
        .sort(),
    }
  }
  return stableStringify({
    round: state.roundNumber,
    phase: state.phase,
    turn: state.currentTurn,
    winner: state.winner,
    p0: playerFingerprint(0),
    p1: playerFingerprint(1),
  })
}

// ── 行动身份 ────────────────────────────────────────────────────────────────

export interface ActionIdentity {
  identity: string
  actionType: string
  skillDefinitionId: number | null
  cardDefinitionId: number | null
  characterDefinitionId: number | null
}

/** 从引擎行动对象提取机械身份（与 branch-q 的 defId 抽取同口径）。 */
export function actionIdentityOf(action: ActionInfoWithModification | undefined): ActionIdentity {
  if (!action) {
    return {
      identity: "unknown",
      actionType: "unknown",
      skillDefinitionId: null,
      cardDefinitionId: null,
      characterDefinitionId: null,
    }
  }
  switch (action.type) {
    case "useSkill": {
      const id = action.skill.definition.id
      return {
        identity: `useSkill#${id}`,
        actionType: "useSkill",
        skillDefinitionId: id,
        cardDefinitionId: null,
        characterDefinitionId: null,
      }
    }
    case "playCard": {
      const id = action.skill.caller.definition.id
      return {
        identity: `playCard#${id}`,
        actionType: "playCard",
        skillDefinitionId: null,
        cardDefinitionId: id,
        characterDefinitionId: null,
      }
    }
    case "elementalTuning": {
      const id = action.card.definition.id
      return {
        identity: `tune#${id}`,
        actionType: "elementalTuning",
        skillDefinitionId: null,
        cardDefinitionId: id,
        characterDefinitionId: null,
      }
    }
    case "switchActive": {
      const id = action.to.definition.id
      return {
        identity: `switch#${id}`,
        actionType: "switchActive",
        skillDefinitionId: null,
        cardDefinitionId: null,
        characterDefinitionId: id,
      }
    }
    case "declareEnd":
      return {
        identity: "declareEnd",
        actionType: "declareEnd",
        skillDefinitionId: null,
        cardDefinitionId: null,
        characterDefinitionId: null,
      }
    default: {
      const t = String((action as { type?: string }).type ?? "unknown")
      return {
        identity: t,
        actionType: t,
        skillDefinitionId: null,
        cardDefinitionId: null,
        characterDefinitionId: null,
      }
    }
  }
}

// ── 决策点抽取 ──────────────────────────────────────────────────────────────

export interface DecisionPoint {
  entryIndex: number
  round: number
  actor: 0 | 1
  /** 引擎完整 slate 下标 */
  actionIndex: number
  identity: ActionIdentity
  matchedEntryIndex: number
  /** 扫描到的同指纹候选数（`probeAmbiguity=false` ⇒ 只保证 ≥1，上限未知） */
  matchedCandidates: number
  slateSize: number
  validActionCount: number
  stateFingerprint: string
}

export interface ExtractDecisionPointsOptions {
  /** 每个暂停点最多探测的合法候选数（默认 16）。 */
  maxCandidatesPerProbe?: number
  /** 后续目标暂停点的搜索跨度（默认 4）。 */
  targetSpan?: number
  /** 找到首个命中后是否继续扫描以统计同指纹候选（默认 false = 快）。 */
  probeAmbiguity?: boolean
  /** 进度回调。 */
  onProgress?: (done: number, total: number) => void
}

export interface ExtractDecisionPointsResult {
  points: DecisionPoint[]
  /** 探测过的 canResume & action 暂停点总数 */
  probes: number
  /** 探测过但未识别出行动的暂停点下标（引擎内部暂停，非决策点） */
  unidentified: number[]
  warnings: string[]
  elapsedMs: number
}

/**
 * 抽取真行动决策点（异步：需要逐候选 `sim.step`）。
 *
 * 判据：存在合法候选 c，使 `step(state, c)` 后的语义指纹 == 后续某暂停点的语义指纹。
 */
export async function extractDecisionPoints(
  entries: readonly ReplayEntry[],
  sim: SimAdapter,
  options: ExtractDecisionPointsOptions = {},
): Promise<ExtractDecisionPointsResult> {
  const started = Date.now()
  const maxCandidates = options.maxCandidatesPerProbe ?? 16
  const targetSpan = options.targetSpan ?? 4
  const warnings: string[] = []
  const points: DecisionPoint[] = []
  const unidentified: number[] = []

  const probeIndices: number[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    if (entry.canResume && entry.state.phase === "action") probeIndices.push(i)
  }

  // 预计算全部暂停点指纹（多数暂停点被探测一次以上，缓存省时）
  const fingerprints = new Map<number, string>()
  const fingerprintOf = (i: number): string => {
    let fp = fingerprints.get(i)
    if (fp === undefined) {
      fp = semanticStateFingerprint(entries[i]!.state)
      fingerprints.set(i, fp)
    }
    return fp
  }

  let done = 0
  for (const i of probeIndices) {
    const entry = entries[i]!
    const state = entry.state
    const sim0 = Date.now()
    void sim0
    const meta = await getCachedLegalActionsWithMeta(state)
    const full = meta.full
    const validIndices = full
      .map((a, idx) => (a.validity === ActionValidity.VALID ? idx : -1))
      .filter((idx) => idx >= 0)
    const own = fingerprintOf(i)
    const targets: Array<{ index: number; fingerprint: string }> = []
    for (let j = i + 1; j < Math.min(i + 1 + targetSpan, entries.length); j++) {
      const fp = fingerprintOf(j)
      if (fp !== own) targets.push({ index: j, fingerprint: fp })
    }

    let match: { actionIndex: number; target: number; count: number } | null = null
    let scanned = 0
    for (const actionIndex of validIndices) {
      if (scanned >= maxCandidates) break
      scanned++
      let steppedFingerprint: string
      try {
        const stepped = await sim.step(state, actionIndex, full)
        steppedFingerprint = semanticStateFingerprint(stepped.newState)
      } catch {
        continue
      }
      const hit = targets.find((t) => t.fingerprint === steppedFingerprint)
      if (hit) {
        if (match === null) {
          match = { actionIndex, target: hit.index, count: 1 }
          if (!options.probeAmbiguity) break
        } else {
          match.count++
        }
      }
    }

    if (match === null) {
      unidentified.push(i)
    } else {
      const action = full[match.actionIndex]!
      points.push({
        entryIndex: i,
        round: state.roundNumber,
        actor: state.currentTurn as 0 | 1,
        actionIndex: match.actionIndex,
        identity: actionIdentityOf(action),
        matchedEntryIndex: match.target,
        matchedCandidates: match.count,
        slateSize: full.length,
        validActionCount: validIndices.length,
        stateFingerprint: own,
      })
    }
    done++
    options.onProgress?.(done, probeIndices.length)
  }

  if (unidentified.length > 0) {
    warnings.push(
      `有 ${unidentified.length} 个 canResume & action 暂停点无法识别为真行动决策点（引擎行动结算中途暂停）` +
        `：${unidentified.slice(0, 12).join(",")}${unidentified.length > 12 ? ",…" : ""}`,
    )
  }
  return {
    points,
    probes: probeIndices.length,
    unidentified,
    warnings,
    elapsedMs: Date.now() - started,
  }
}

// ── 窗口切片 ────────────────────────────────────────────────────────────────

export interface SliceWindowsOptions {
  /** 窗口最多纳入的步数（spec L1 的 |S| ≤ 6）。 */
  maxStepsPerWindow?: number
  /** 低于该步数的窗口不产出（默认 2 —— 单步窗口没有交互红利）。 */
  minStepsPerWindow?: number
  /**
   * 超长序列的分段方式（默认 `chunk`）：
   * - `chunk` = 按 `maxStepsPerWindow` 切成**不重叠**的连续子窗口（丢弃最小步数不足的尾块）；
   * - `first` = 只取前 N 步（旧口径，会丢后段 = 兑现段）。
   */
  longSequenceMode?: "chunk" | "first"
}

/**
 * 按 combat-windows 的切片语义聚合：窗口 = (round, side) 分组。
 *
 * 组内步序 = 该侧在该 round 内真行动决策点的时间序。超过 `maxStepsPerWindow` 时按
 * `longSequenceMode` 处理：`chunk`（默认）切切分子窗口（后段兑现段不丢），
 * `first` 只取前 N 步。序号在窗口内从 0 重新计数，`note` 记录原序列位置。
 */
export function sliceWindows(
  points: readonly DecisionPoint[],
  gameId: string,
  options: SliceWindowsOptions = {},
): WindowSliceV1[] {
  const maxSteps = options.maxStepsPerWindow ?? 6
  const minSteps = options.minStepsPerWindow ?? 2
  const mode = options.longSequenceMode ?? "chunk"
  const grouped = new Map<string, DecisionPoint[]>()
  for (const p of points) {
    const key = `r${p.round}:s${p.actor}`
    const list = grouped.get(key)
    if (list) list.push(p)
    else grouped.set(key, [p])
  }

  const toSteps = (list: readonly DecisionPoint[], offset: number): WindowStepV1[] =>
    list.map((p, index) => ({
      step_index: index,
      entry_index: p.entryIndex,
      actor: p.actor,
      action_index: p.actionIndex,
      identity: p.identity.identity,
      action_type: p.identity.actionType,
      skill_definition_id: p.identity.skillDefinitionId,
      card_definition_id: p.identity.cardDefinitionId,
      character_definition_id: p.identity.characterDefinitionId,
      matched_entry_index: p.matchedEntryIndex,
      ambiguous_candidates: p.matchedCandidates,
      slate_size: p.slateSize,
      valid_action_count: p.validActionCount,
      state_fingerprint: p.stateFingerprint,
      long_sequence_offset: offset,
    }))

  const windows: WindowSliceV1[] = []
  for (const [key, list] of grouped) {
    const sorted = [...list].sort((a, b) => a.entryIndex - b.entryIndex)
    const round = sorted[0]!.round
    const side = sorted[0]!.actor
    if (sorted.length < minSteps) continue
    const chunks: Array<{ slice: DecisionPoint[]; offset: number }> = []
    if (mode === "first" || sorted.length <= maxSteps) {
      chunks.push({ slice: sorted.slice(0, maxSteps), offset: 0 })
    } else {
      for (let start = 0; start + minSteps <= sorted.length; start += maxSteps) {
        chunks.push({ slice: sorted.slice(start, start + maxSteps), offset: start })
      }
    }
    for (const { slice, offset } of chunks) {
      const notes: string[] = []
      if (sorted.length > maxSteps) {
        notes.push(
          mode === "chunk"
            ? `该 round 该侧共 ${sorted.length} 个真行动决策点，本窗口 = 第 ${offset + 1}–${offset + slice.length} 步（不重叠分段）`
            : `该 round 该侧共 ${sorted.length} 个真行动决策点，窗口按前 ${maxSteps} 步截断（未抽样，报告可复现）`,
        )
      }
      if (slice.length < minSteps) continue
      const steps = toSteps(slice, offset)
      const chunkSuffix = mode === "chunk" && sorted.length > maxSteps ? `:c${offset}` : ""
      windows.push({
        schema_version: "window_slice.v1",
        game_id: gameId,
        window_id: `${gameId}:${key}${chunkSuffix}`,
        source: "state_log_replay",
        round,
        side,
        start_entry_index: steps[0]!.entry_index,
        steps,
        decisions_in_round: sorted.length,
        notes,
      })
    }
  }
  return windows.sort((a, b) => a.round - b.round || a.side - b.side || a.start_entry_index - b.start_entry_index)
}

/** 组装切片集合产物（CLI 落 `window-slices.json`）。 */
export function buildWindowSliceSet(args: {
  runDir: string
  gameId: string
  actionResumableEntries: number
  extraction: ExtractDecisionPointsResult
  windows: WindowSliceV1[]
}): WindowSliceSetV1 {
  return {
    schema_version: "window_slice_set.v1",
    generated_at: new Date().toISOString(),
    run_dir: args.runDir,
    game_id: args.gameId,
    action_resumable_entries: args.actionResumableEntries,
    decision_points: args.extraction.points.length,
    windows: args.windows,
    warnings: args.extraction.warnings,
  }
}
