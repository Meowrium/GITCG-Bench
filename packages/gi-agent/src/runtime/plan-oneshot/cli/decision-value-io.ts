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
 * decision-value-io — 把 run 目录（`plan:batch` 产物）读成 `decision-value.ts` 的事实批次。
 *
 * 只读、零 LLM、不改任何产物。取数路径与 `late-play.ts` 同源：
 * - trace 条目：`plan_trace.json`（主计划侧）/ `plan_trace.side1.json`（对手侧）；
 * - 引擎状态快照：`game_state_log.json` 经 `deserializeGameStateLog` + `exposeState` 投影；
 * - 区间变异流：`log[k].e`（`entry.mutations`）；
 * - EM 通道：`log[k].x` / `xs`（`readEmChannel`，旧产物无 ⇒ `emChannel: false`）；
 * - 卡面事实：`buildCardFaceTable({ gameVersion })`。
 *
 * 对齐口径与 `evaluation/plan-eval/eval-game.ts` 的 `loadAlignedGameInput` 相同
 * （`planStateSignature(exposeState(side, state))` 对 `canResume && phase === "action"` 的暂停点，
 * 同签名重复暂停点按序消费），但本模块**不**复用它：那条路径会顺带装载 ISMCTS/NN 相关设施，
 * 本层只要「决策点 ↔ 暂停点」的对应关系。
 *
 * 窗口口径（协议 §4.2/§4.5）：该决策暂停点之后、**同一 `roundNumber`** 内的最后一个暂停点为止。
 * 若该拍是本回合最后一个可对齐点，窗口退化为紧随其后的一个暂停点，且回合末快照标 `null`
 * （回合边界不确定 ⇒ 相关读数记 `undecidable/turn-boundary-unknown`，不猜）。
 */

import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import {
  CURRENT_VERSION,
  VERSIONS,
  deserializeGameStateLog,
  exposeState,
  type GameState,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { readEmChannel } from "../../../sandbox/em-channel.js"
import { buildCardFaceTable } from "../card-face-table.js"
import { planStateSignature } from "../fields.js"
import { backfillTraceSignatures } from "../sig-backfill.js"
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import {
  sequenceOutcomeOf,
  unconsumedBuffOf,
  unconsumedDefenseOf,
  generatedButUnusedDiceOf,
  attributionOfEntry,
  type DecisionPointFacts,
  type DecisionValueEntryFacts,
  type DecisionValueInstance,
  type DecisionValueMutation,
  type DecisionValueSideFacts,
  type DecisionValueWindow,
  type SequenceFacts,
} from "../decision-value.js"
import type { CfAlignedPair } from "../cf-simulate.js"
import type { CfSide } from "../cf-simulate.js"

export interface DecisionValueGameInput {
  run: string
  game: string
  gameDir: string
  side: 0 | 1
  trace: PlanTraceFile
  /** trace 条目（`method === "action"`）↔ state log 暂停点下标 */
  aligned: Array<{ entry: PlanTraceEntry; stateLogIndex: number }>
  stateLog: ReturnType<typeof deserializeGameStateLog>
  emChannel: boolean
  /** 该局的实际游戏版本（state log 的 `gv`；路线层据此构造 `SimAdapter`） */
  gameVersion: Version
  /** 该局版本的卡面事实表（按 `gv` 取数；与 `late-play.ts` 同口径） */
  table: ReturnType<typeof buildCardFaceTable>
  warnings: string[]
}

/** 单版本资产（数据 + 卡面事实表；与 late-play 同口径按 run 的 `gv` 取数） */
interface VersionAssets {
  version: Version
  data: ReturnType<typeof getData>
  table: ReturnType<typeof buildCardFaceTable>
}

const VERSION_ASSETS = new Map<string, VersionAssets>()

function resolveVersion(raw: string | undefined): Version {
  if (raw === undefined) return CURRENT_VERSION
  return (VERSIONS as readonly string[]).includes(raw) ? (raw as Version) : CURRENT_VERSION
}

function assetsOfVersion(raw: string | undefined): VersionAssets {
  const version = resolveVersion(raw)
  const hit = VERSION_ASSETS.get(version)
  if (hit !== undefined) return hit
  const entry: VersionAssets = { version, data: getData(version), table: buildCardFaceTable({ gameVersion: version }) }
  VERSION_ASSETS.set(version, entry)
  return entry
}

/**
 * 对齐 trace 的 action 条目与 state log 暂停点（同 `loadAlignedGameInput` 口径）。
 *
 * 同一签名可能重复出现（镜像局面），按**顺序消费**队列；签名缺失或匹配不到 ⇒ 该条目不参与
 * （记 warning，不猜位置）。
 */
export function alignActionEntries(
  trace: PlanTraceFile,
  stateLog: ReturnType<typeof deserializeGameStateLog>,
  side: 0 | 1,
): { aligned: Array<{ entry: PlanTraceEntry; stateLogIndex: number }>; warnings: string[] } {
  const warnings: string[] = []
  const queues = new Map<string, number[]>()
  stateLog.forEach((entry, index) => {
    if (!entry.canResume) return
    if (entry.state.phase !== "action") return
    const signature = planStateSignature(exposeState(side, entry.state))
    const queue = queues.get(signature)
    if (queue === undefined) queues.set(signature, [index])
    else queue.push(index)
  })
  const aligned: Array<{ entry: PlanTraceEntry; stateLogIndex: number }> = []
  for (const entry of trace.entries) {
    if (entry.method !== "action") continue
    if (entry.stateSignature === undefined) {
      warnings.push(`seq=${entry.seq}: 无 stateSignature（lean 回填失败或旧格式），跳过对齐`)
      continue
    }
    const queue = queues.get(entry.stateSignature)
    const index = queue?.shift()
    if (index === undefined) {
      warnings.push(`seq=${entry.seq}: 无匹配的 state log 暂停点，跳过对齐`)
      continue
    }
    aligned.push({ entry, stateLogIndex: index })
  }
  return { aligned, warnings }
}

/** 读一局（trace + state log + 对齐 + 通道在场性） */
export async function loadDecisionValueGame(
  runDir: string,
  game: string,
  opts: { side?: 0 | 1; traceFileName?: string } = {},
): Promise<DecisionValueGameInput | null> {
  const gameDir = join(runDir, game)
  const run = basename(runDir)
  const side: 0 | 1 = opts.side ?? 0
  const tracePath = join(gameDir, opts.traceFileName ?? traceFileNameOf(side))
  let trace: PlanTraceFile
  try {
    trace = JSON.parse(await readFile(tracePath, "utf-8")) as PlanTraceFile
  } catch {
    return null
  }
  const effectiveSide: 0 | 1 = trace.side === 1 ? 1 : 0
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(join(gameDir, "game_state_log.json"), "utf-8"))
  } catch {
    return null
  }
  const gv = (raw as { gv?: Version }).gv
  const assets = assetsOfVersion(gv)
  const warnings: string[] = []
  const backfill = await backfillTraceSignatures(gameDir, trace)
  if (backfill.missed > 0) {
    warnings.push(`lean 签名回填：${backfill.missed}/${backfill.attempted} 条无法反查`)
  }
  const stateLog = deserializeGameStateLog(assets.data, raw as Parameters<typeof deserializeGameStateLog>[1])
  const emRead = readEmChannel(assets.data, raw)
  const { aligned, warnings: alignWarnings } = alignActionEntries(trace, stateLog, effectiveSide)
  warnings.push(...alignWarnings)
  return {
    run,
    game,
    gameDir,
    side: effectiveSide,
    trace,
    aligned,
    stateLog,
    emChannel: emRead.present,
    gameVersion: assets.version,
    table: assets.table,
    warnings,
  }
}

/** 本侧快照事实（`state` 直接读变量；不可读的字段一律 `null`） */
export function sideFactsOf(state: GameState, side: CfSide): DecisionValueSideFacts {
  const me = state.players[side]
  const opp = state.players[side === 0 ? 1 : 0]
  let selfTotalHp = 0
  let selfFullHp: boolean | null = true
  for (const ch of me.characters) {
    const health = ch.variables.health ?? null
    const maxHealth = ch.variables.maxHealth ?? null
    if (health === null) {
      selfFullHp = null
      continue
    }
    selfTotalHp += Math.max(0, health)
    if (maxHealth === null) selfFullHp = null
    else if (health < maxHealth) selfFullHp = false
  }
  let oppTotalHp = 0
  for (const ch of opp.characters) oppTotalHp += Math.max(0, ch.variables.health ?? 0)
  let attachments = 0
  for (const ch of me.characters) attachments += ch.entities.length
  const board = me.supports.length + me.summons.length + me.combatStatuses.length + attachments
  const active = me.characters.find((ch) => ch.id === me.activeCharacterId)
  const view = exposeState(side, state) as {
    player?: Array<{ character?: ReadonlyArray<{ id: number; aura?: number | null }> } | null> | null
  }
  const oppAuras = (view.player?.[side === 0 ? 1 : 0]?.character ?? []).map((c) => c.aura ?? 0)
  // t13 R2：gross 伤害需要在读侧区分「我方来源」与「对手角色目标」。这里把两侧实体 id
  // 向量一并落进快照事实（读不到 ⇒ 省略键，gross 侧按 null/不可判处理）。
  const selfOwnerIds = new Set<number>()
  for (const ch of me.characters) {
    selfOwnerIds.add(ch.id)
    for (const att of ch.entities) selfOwnerIds.add(att.id)
  }
  for (const entity of [...me.supports, ...me.summons, ...me.combatStatuses]) selfOwnerIds.add(entity.id)
  const oppCharacterIds = opp.characters.map((ch) => ch.id)
  return {
    dice: me.dice.length,
    selfTotalHp,
    oppTotalHp,
    selfFullHp,
    energy: active?.variables.energy ?? null,
    board,
    oppAuras,
    selfOwnerIds: [...selfOwnerIds].sort((a, b) => a - b),
    oppCharacterIds: [...oppCharacterIds].sort((a, b) => a - b),
  }
}

interface WindowSlice {
  window: DecisionValueWindow | null
  /** 窗口覆盖到的最后一个暂停点下标（用于「同回合是否还有后续决策点」） */
  endIndex: number
}

/** 决策暂停点 → 窗口（同回合；退化时回合末快照记 null） */
function windowOf(
  input: DecisionValueGameInput,
  index: number,
): WindowSlice {
  const entries = input.stateLog
  const round = entries[index]!.state.roundNumber
  let end = index
  for (let j = index + 1; j < entries.length; j++) {
    if (entries[j]!.state.roundNumber !== round) break
    end = j
  }
  let boundaryUnknown = false
  if (end === index) {
    // 该拍是本回合最后一个可对齐点：退化为紧随其后的一个暂停点，跨回合 ⇒ 边界不确定
    const next = Math.min(index + 1, entries.length - 1)
    if (next === index) {
      return { window: null, endIndex: index }
    }
    end = next
    boundaryUnknown = entries[end]!.state.roundNumber !== round
  }
  const mutations: DecisionValueMutation[] = []
  for (let j = index + 1; j <= end; j++) {
    for (const m of entries[j]!.mutations ?? []) {
      mutations.push(m as unknown as DecisionValueMutation)
    }
  }
  return {
    window: {
      mutations,
      before: sideFactsOf(entries[index]!.state, input.side),
      atRoundEnd: boundaryUnknown ? null : sideFactsOf(entries[end]!.state, input.side),
      emChannel: input.emChannel,
    },
    endIndex: end,
  }
}

/** 卡面事实（查不到 ⇒ `null`；查到了但无效果 ⇒ `creates: []`） */
function cardFaceOf(
  table: ReturnType<typeof buildCardFaceTable>,
  defId: number | undefined,
): DecisionPointFacts["cardFace"] {
  if (defId === undefined) return null
  const face = table.get(defId)
  if (face === undefined) return null
  return {
    known: true,
    modifierOnly: face.modifierOnly === true,
    dynamic: face.dynamic === true,
    creates: [...face.creates],
    healCalls: face.heal.length,
    damageCalls: face.damage.length,
    reducesDamageTaken: face.reducesDamageTaken ?? null,
    shieldPoints: face.shieldPoints ?? null,
    bonusDamages: face.bonusDamages === undefined ? null : [...face.bonusDamages],
  }
}

function entryFactsOf(entry: PlanTraceEntry): DecisionValueEntryFacts {
  const chosen = entry.chosen === null || entry.chosen === undefined
    ? null
    : {
      actionCase: entry.chosen.actionCase,
      ...(entry.chosen.skillDefId !== undefined ? { skillDefId: entry.chosen.skillDefId } : {}),
      ...(entry.chosen.cardDefId !== undefined ? { cardDefId: entry.chosen.cardDefId } : {}),
      ...(entry.chosen.targetDefId !== undefined ? { targetDefId: entry.chosen.targetDefId } : {}),
      ...(entry.chosen.targetDefIds !== undefined ? { targetDefIds: entry.chosen.targetDefIds } : {}),
      ...(entry.chosen.costSum !== undefined ? { costSum: entry.chosen.costSum } : {}),
      ...(entry.chosen.discardDefId !== undefined ? { discardDefId: entry.chosen.discardDefId } : {}),
    }
  const matchedRule = entry.matchedRule === null || entry.matchedRule === undefined
    ? null
    : {
      scope: entry.matchedRule.scope,
      priority: entry.matchedRule.priority,
      ...(entry.matchedRule.layer !== undefined ? { layer: entry.matchedRule.layer } : {}),
      ...(entry.matchedRule.layerLabel !== undefined ? { layerLabel: entry.matchedRule.layerLabel } : {}),
      ...(entry.matchedRule.intentId !== undefined ? { intentId: entry.matchedRule.intentId } : {}),
    }
  return {
    seq: entry.seq,
    round: entry.round,
    turn: entry.turn,
    phaseId: entry.phaseId ?? null,
    method: entry.method,
    candidateCount: entry.candidateCount,
    chosen,
    matchedRule,
    fallbackUsed: entry.fallbackUsed === true,
    ...(entry.fallbackPolicy !== undefined ? { fallbackPolicy: entry.fallbackPolicy } : {}),
  }
}

export interface DecisionValueGameFacts {
  points: DecisionPointFacts[]
  sequences: SequenceFacts[]
  /** 每个可对齐 action 点的 `(seq, 状态)`——路线层（B）从这里分叉，不再回读日志 */
  pairs: Array<{ seq: number; pair: CfAlignedPair }>
  /** 采样用的候选点元数据 */
  samplePoints: Array<{
    seq: number
    chosen: { actionCase: string } | null
    ruleKey: string | null
    cardFaceModifierOnly: boolean
    cardFaceCreates: number
  }>
  warnings: string[]
}

/**
 * 一局 → 事实批次（决策点 + 序列 + 可对齐对局点 + 采样元数据）。
 *
 * 未对齐的 action 条目**不出实例**：它们连状态都没有，只能在 warning 里列出
 * （协议 §4.8：缺字段不得推 0）。
 */
export function gameFactsOf(input: DecisionValueGameInput): DecisionValueGameFacts {
  const table = input.table
  const points: DecisionPointFacts[] = []
  const pairs: DecisionValueGameFacts["pairs"] = []
  const samplePoints: DecisionValueGameFacts["samplePoints"] = []
  const alignedByIndex = new Map<number, PlanTraceEntry>()
  for (const item of input.aligned) alignedByIndex.set(item.stateLogIndex, item.entry)
  // 每回合的 action 点（按暂停点下标升序）
  const byRound = new Map<number, number[]>()
  for (const item of input.aligned) {
    const round = input.stateLog[item.stateLogIndex]!.state.roundNumber
    const list = byRound.get(round)
    if (list === undefined) byRound.set(round, [item.stateLogIndex])
    else list.push(item.stateLogIndex)
  }
  for (const item of input.aligned) {
    const index = item.stateLogIndex
    const slice = windowOf(input, index)
    const entry = entryFactsOf(item.entry)
    const face = cardFaceOf(table, item.entry.chosen?.cardDefId)
    points.push({
      run: input.run,
      game: input.game,
      side: input.side,
      entry,
      window: slice.window,
      cardFace: face,
    })
    pairs.push({
      seq: item.entry.seq,
      pair: { entry: { seq: item.entry.seq }, state: input.stateLog[index]!.state, side: input.side },
    })
    const faceForSample = item.entry.chosen?.cardDefId === undefined ? undefined : table.get(item.entry.chosen.cardDefId)
    samplePoints.push({
      seq: item.entry.seq,
      chosen: item.entry.chosen === null ? null : { actionCase: item.entry.chosen.actionCase },
      ruleKey: attributionOfEntry(entry).ruleKey,
      cardFaceModifierOnly: faceForSample?.modifierOnly === true,
      cardFaceCreates: faceForSample?.creates.length ?? 0,
    })
  }
  // 序列（同回合同侧连续决策点）
  const sequences: SequenceFacts[] = []
  for (const [round, indices] of [...byRound.entries()].sort((a, b) => a[0] - b[0])) {
    const sorted = [...indices].sort((a, b) => a - b)
    const first = alignedByIndex.get(sorted[0]!)
    if (first === undefined) continue
    const slice = windowOf(input, sorted[0]!)
    const seqs = sorted
      .map((i) => alignedByIndex.get(i)?.seq)
      .filter((seq): seq is number => seq !== undefined)
    const entryFacts = entryFactsOf(first)
    sequences.push({
      run: input.run,
      game: input.game,
      side: input.side,
      round,
      seqs,
      attribution: attributionOfEntry(entryFacts, seqs),
      window: slice.window,
      actionsUsed: seqs.length,
      kind: "turn",
    })
    // 显式换人组合序列（协议 §4.5 的「另外每个显式换人组合单独一条」）：
    // switchActive 之后、同一换入角色的**首条** useSkill，与整回合序列并存。
    for (let k = 0; k < sorted.length - 1; k++) {
      const switchIndex = sorted[k]!
      const switchEntry = alignedByIndex.get(switchIndex)
      if (switchEntry === undefined || switchEntry.chosen?.actionCase !== "switchActive") continue
      const switchedTo = switchEntry.chosen.targetDefId
      if (switchedTo === undefined) continue
      for (let m = k + 1; m < sorted.length; m++) {
        const skillIndex = sorted[m]!
        const skillEntry = alignedByIndex.get(skillIndex)
        if (skillEntry === undefined) break
        if (skillEntry.chosen?.actionCase !== "useSkill") continue
        const skillDefId = skillEntry.chosen.skillDefId
        if (skillDefId === undefined) continue
        const comboSeqs = [switchEntry.seq, skillEntry.seq]
        sequences.push({
          run: input.run,
          game: input.game,
          side: input.side,
          round,
          seqs: comboSeqs,
          attribution: attributionOfEntry(entryFactsOf(switchEntry), comboSeqs),
          window: windowOf(input, switchIndex).window,
          actionsUsed: comboSeqs.length,
          kind: "switchCombo",
        })
        break
      }
    }
  }
  return { points, sequences, pairs, samplePoints, warnings: [...input.warnings] }
}

/** 一个 run 目录的五个读数实例（协议 §4 的 A 层；不含路线读数） */
export interface DecisionValueRunReadouts {
  run: string
  side: 0 | 1
  instances: DecisionValueInstance[]
  /** 外层分母（逐读数） */
  outerCounts: Record<string, number>
  warnings: string[]
  games: number
  /** 未能对齐到 state-log 暂停点的 `method=action` 条目数（外层分母的下界缺口） */
  unalignedActionPoints: number
}

/**
 * run 目录 → 读数实例（只读盘，零引擎、零 LLM）。
 *
 * 外层分母口径（协议 §4.7，逐读数写死）：
 * - `generatedButUnusedDice`：本侧 `method=action` 且 `chosen.actionCase=playCard` 的决策点；
 * - `unconsumedBuff`：卡面 `modifierOnly` 的 playCard 决策点；
 * - `unconsumedDefense`：卡面 `heal` 非空（或减伤类 modifierOnly）的 playCard 决策点；
 * - `sequenceOutcome`：可对齐的 action 序列数（同回合同侧连续决策点）；
 * - `routeOpportunity`：由路线层填充（A 层这里恒 0）。
 */
export async function readRunDecisionValues(
  runDir: string,
  opts: { side?: 0 | 1 } = {},
): Promise<DecisionValueRunReadouts> {
  const run = basename(runDir)
  const warnings: string[] = []
  let games: string[]
  try {
    games = await listGameDirs(runDir)
  } catch {
    return { run, side: opts.side ?? 0, instances: [], outerCounts: {}, warnings: [`${run}: run 目录不可读`], games: 0, unalignedActionPoints: 0 }
  }
  const instances: DecisionValueInstance[] = []
  const outerCounts: Record<string, number> = {
    generatedButUnusedDice: 0,
    unconsumedBuff: 0,
    unconsumedDefense: 0,
    sequenceOutcome: 0,
    routeOpportunity: 0,
  }
  let side: 0 | 1 = opts.side ?? 0
  let analyzed = 0
  let unalignedActionPoints = 0
  for (const game of games) {
    const input = await loadDecisionValueGame(runDir, game, { side: opts.side ?? 0 })
    if (input === null) {
      warnings.push(`${run}/${game}: trace 或 state log 不可读，跳过（不记 0）`)
      continue
    }
    side = input.side
    analyzed++
    // 未对齐的 `method=action` 条目：连状态都没有，出不了实例，也不能算 missing 实例；
    // 单独计数并在 denominators 里带出（否则外层分母会被读成全集）。
    const actionEntries = input.trace.entries.filter((e) => e.method === "action").length
    unalignedActionPoints += Math.max(0, actionEntries - input.aligned.length)
    warnings.push(...input.warnings.map((w) => `${run}/${game}: ${w}`))
    const facts = gameFactsOf(input)
    for (const point of facts.points) {
      const isPlayCard = point.entry.method === "action" && point.entry.chosen?.actionCase === "playCard"
      if (isPlayCard) outerCounts.generatedButUnusedDice!++
      const face = point.cardFace
      if (isPlayCard && face !== null && face.known && face.modifierOnly) outerCounts.unconsumedBuff!++
      // t3 finding：外层分母此前用 modifierOnly（纯增伤卡也在内）。现在只认机械防守证据：
      // 治疗调用、`.decreaseDamage(N)` 或 `.shield(...)` 字面量。
      if (isPlayCard && face !== null && face.known
        && (face.healCalls > 0 || face.reducesDamageTaken !== null || face.shieldPoints !== null)) {
        outerCounts.unconsumedDefense!++
      }
      const dice = generatedButUnusedDiceOf(point)
      if (dice !== null) instances.push(dice)
      const buff = unconsumedBuffOf(point)
      if (buff !== null) instances.push(buff)
      const defense = unconsumedDefenseOf(point)
      if (defense !== null) instances.push(defense)
    }
    // P1（t11）：主分母只数整回合（kind = "turn"）序列；switchCombo 行由 denominators.byKind
    // 单独给出，不进 outer（否则同一段回合末结算会被算两次）。
    outerCounts.sequenceOutcome! += facts.sequences.filter((sequence) => (sequence.kind ?? "turn") === "turn").length
    for (const sequence of facts.sequences) instances.push(sequenceOutcomeOf(sequence))
  }
  outerCounts.__unalignedActionPoints = unalignedActionPoints
  return { run, side, instances, outerCounts, warnings, games: analyzed, unalignedActionPoints }
}

/** run 目录集合 → 一份 A 层报告（多 run 汇总；`cell`/`arm` 由调用方标注） */
export interface DecisionValueRunSetResult {
  runDirs: string[]
  side: 0 | 1
  instances: DecisionValueInstance[]
  outerCounts: Record<string, number>
  warnings: string[]
  games: number
  /** 未对齐 `method=action` 条目数（跨 run 求和；见 `DecisionValueRunReadouts`） */
  unalignedActionPoints: number
}

export async function readRunSetDecisionValues(
  runDirs: readonly string[],
): Promise<DecisionValueRunSetResult> {
  const instances: DecisionValueInstance[] = []
  const outerCounts: Record<string, number> = {}
  const warnings: string[] = []
  let side: 0 | 1 = 0
  let games = 0
  let unalignedActionPoints = 0
  const allDirs = runDirs.map((d) => d)
  for (const dir of allDirs) {
    const result = await readRunDecisionValues(dir)
    side = result.side
    games += result.games
    unalignedActionPoints += result.unalignedActionPoints
    warnings.push(...result.warnings)
    instances.push(...result.instances)
    for (const [key, value] of Object.entries(result.outerCounts)) {
      outerCounts[key] = (outerCounts[key] ?? 0) + value
    }
  }
  outerCounts.__unalignedActionPoints = unalignedActionPoints
  return { runDirs: allDirs, side, instances, outerCounts, warnings, games, unalignedActionPoints }
}
