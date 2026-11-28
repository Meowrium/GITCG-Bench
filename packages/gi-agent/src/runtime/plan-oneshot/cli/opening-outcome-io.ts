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
 * opening-outcome 的 run 目录读取层（与 `opening-outcome.ts` 的纯计算分离，便于单测）。
 *
 * 读入（**只读**，不写任何文件）——`plan:batch` 的一局 = `game-NNNN/`：
 * - `plan_trace.json`（fileSide=0）/ `plan_trace.side1.json`（fileSide=1）：决策序列
 *   （文件名与 game-* 枚举口径**复用 cli/chain-stats-io.ts** 的 `traceFileNameOf` / `listGameDirs`）；
 * - `game_state_log.json`：状态快照序列 + **变异增量流** `log[k].e`（本读数器是它的第一个
 *   真实消费者；`e` 的语义 = 「上一条目 → 本条目」的变异，存的是 store 下标引用 ⇒ 需解引用）；
 * - `summary.json`（fileSide=0）/ `summary.side1.json`（fileSide=1）：逐局 seed / winner /
 *   rounds / gameDir（**winner 是绝对胜负**，两侧 summary 同值）；
 * - `plan.side<N>.json`：本臂计划（`opening` 三节的现状 + reroll keepElements 口径来源）。
 *
 * **视角铁律（与 cli/noop-cast-io.ts 同源）**：`fileSide` 只选**哪份归档计划**的 trace 文件，
 * **不覆盖视角**；逐局视角恒取该局 trace 头的 `side`（缺/非法 ⇒ 回落 `fileSide`）。
 */

import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { CURRENT_VERSION, deserializeGameStateLog, exposeState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { planStateSignature } from "../fields.js"
import { sigHashOf, type PlanTraceFile } from "../trace.js"
import {
  alignOpeningPoints,
  openingOutcomeOf,
  type OpeningOutcomeBurstTarget,
  type OpeningOutcomeMutation,
  type OpeningOutcomeRow,
  type OpeningOutcomeSnapshot,
  type OpeningPointCoverage,
} from "../opening-outcome.js"
import type { OpeningProbeCurrentOpening } from "../opening-probe.js"
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"
import { perspectiveSideOf } from "./noop-cast-io.js"

/** 一局的读数（seed 为配对键） */
export interface OpeningOutcomeRunGame {
  seed: number
  gameDir: string
  /** 该局本侧牌组角色的 defId（**候选枚举的机械来源**：牌组全员，零 LLM） */
  deckCharacterDefIds: readonly number[]
  row: OpeningOutcomeRow
}

/** 一个 run 目录的 L0 装载结果 */
export interface OpeningOutcomeRun {
  runDir: string
  /** 本侧归档计划的文件槽位（`plan.side<N>.json` 的 N） */
  fileSide: 0 | 1
  planFile: string | null
  plan: Record<string, unknown> | null
  planId: string | null
  /**
   * 本 run 使用的爆发读数目标（P0-3；null = 计划未声明 / 未显式传入 ⇒ 无读数）。
   * **增量可选键**：本键之前写下的旧产物/旧消费侧没有它 ⇒ 按无读数处理。
   */
  burstTarget?: OpeningOutcomeBurstTarget | null
  games: OpeningOutcomeRunGame[]
  /** 本侧牌组角色 defId（各局并集，保首见序）——候选枚举的机械来源 */
  deckCharacterDefIds: number[]
  coverage: OpeningPointCoverage[]
  currentOpening: OpeningProbeCurrentOpening
  warnings: string[]
}

export interface OpeningOutcomeRunOptions {
  /** 本侧归档计划的文件槽位（0 = `plan_trace.json` / `summary.json`） */
  side: 0 | 1
  /** 显式计划对象（跳过读 `plan.side<N>.json`；用于"刚跑完的臂"避免重复读盘） */
  plan?: Record<string, unknown> | null
  /**
   * 爆发读数目标（P0-3；可选）：显式传入时覆盖计划派生（`burstTargetOfPlan`）。
   * 传 `null` = 强制关闭 `energyAtRoundEnd` / `burstRound` 读数。
   */
  burstTarget?: OpeningOutcomeBurstTarget | null
}

// ── store 引用解引用（`game_state_log.json` 的 `$` 指针）────────────────

type Json = Record<string, unknown>

function resolveRefs(store: readonly unknown[]): (v: unknown) => unknown {
  const walk = (v: unknown): unknown => {
    if (v !== null && typeof v === "object") {
      if (Array.isArray(v)) return v.map(walk)
      const rec = v as Json
      if ("$" in rec) return walk(store[rec.$ as number])
      const out: Json = {}
      for (const key of Object.keys(rec)) out[key] = walk(rec[key])
      return out
    }
    return v
  }
  return walk
}

/** 一条已解引用的变异 → 读数器输入（只保留读数需要的字段；其余字段忽略） */
function mutationOf(resolved: unknown): OpeningOutcomeMutation | null {
  if (resolved === null || typeof resolved !== "object") return null
  const rec = resolved as Json
  const type = typeof rec.type === "string" ? rec.type : null
  if (type === null) return null
  const state = (rec.state ?? null) as Json | null
  const variables = state === null ? null : (state.variables ?? null) as Json | null
  const base: OpeningOutcomeMutation = {
    type,
    varName: typeof rec.varName === "string" ? rec.varName : null,
    entityId: state !== null && typeof state.id === "number" ? state.id : null,
    health: variables !== null && typeof variables.health === "number" ? variables.health : null,
  }
  // 技能施放（回合内技能账）：caller.definition.id + skillId
  if (type === "pushRoundSkillLog") {
    const caller = asRecord(rec.caller)
    const callerDefId = characterDefIdOf(caller)
    return {
      ...base,
      callerDefId,
      callerId: caller !== null && typeof caller.id === "number" ? caller.id : null,
      skillId: typeof rec.skillId === "number" ? rec.skillId : null,
    }
  }
  // 伤害事件：来源/目标/数值/来源角色/施放者（早柚实际输出的归因面）
  if (type === "pushPhaseDamageLog") {
    const event = asRecord(rec.damageEvent)
    const info = event === null ? null : asRecord(event.damageInfo)
    const via = info === null ? null : asRecord(info.via)
    const source = info === null ? null : asRecord(info.source)
    return {
      ...base,
      damageSourceWho: numberOrNull(event?.sourceWho),
      damageTargetWho: numberOrNull(event?.targetWho),
      damageValue: numberOrNull(info?.value),
      damageSourceDefId: characterDefIdOf(source),
      damageViaCallerDefId: characterDefIdOf(via === null ? null : asRecord(via.caller)),
    }
  }
  // 反应事件：类型 + 目标实体（冻结计数面）
  if (type === "pushPhaseReactionLog") {
    const event = asRecord(rec.reactionEvent)
    const info = event === null ? null : asRecord(event.reactionInfo)
    const target = info === null ? null : asRecord(info.target)
    return {
      ...base,
      reactionType: numberOrNull(info?.type),
      reactionTargetId: numberOrNull(target?.id),
    }
  }
  return base
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null
}

/** 纯函数：`{ definition: { id } }`（角色/实体结构子集）→ definition id；缺省 null */
function characterDefIdOf(state: Json | null): number | null {
  if (state === null) return null
  const definition = asRecord(state.definition)
  if (definition === null) return null
  // 只认角色（`$$: "characters"`）：召唤物/状态实体的 id 不是角色 defId
  if (typeof definition.$$ === "string" && definition.$$ !== "characters") return null
  const id = definition.id
  return typeof id === "number" ? id : null
}

// ── core state → 结构子集快照 ─────────────────────────────────────────

function snapshotOf(state: unknown): OpeningOutcomeSnapshot {
  const st = state as {
    roundNumber: number
    phase: string
    players: readonly {
      who: number
      activeCharacterId: number | null
      dice: readonly number[]
      characters: readonly {
        id: number
        definition: { id: number }
        variables: { health: number; alive: number; energy?: number; maxEnergy?: number }
        entities: readonly { definition: { id: number } }[]
      }[]
      hands: readonly { definition: { id: number } }[]
      combatStatuses: readonly { definition: { id: number } }[]
      roundSkillLog?: ReadonlyMap<number, readonly number[]>
    }[]
  }
  return {
    roundNumber: st.roundNumber,
    phase: String(st.phase),
    players: st.players.map((p) => ({
      who: p.who,
      activeCharacterId: p.activeCharacterId ?? null,
      dice: [...p.dice],
      characters: p.characters.map((c) => ({
        id: c.id,
        defId: c.definition.id,
        health: c.variables.health,
        alive: c.variables.alive,
        // P0-3：能量读数（旧状态日志同样有 variables.energy；缺键 ⇒ 不落键 ⇒ null）
        ...(typeof c.variables.energy === "number" ? { energy: c.variables.energy } : {}),
        ...(typeof c.variables.maxEnergy === "number" ? { maxEnergy: c.variables.maxEnergy } : {}),
        // 装备/附着实体的 defId（判"早柚在 R3 前装备狼的末路"）
        entityDefIds: c.entities.map((e) => e.definition.id),
      })),
      handDefIds: p.hands.map((h) => h.definition.id),
      // 战斗状态（判"重华叠霜领域在 R3 开场仍在"）
      combatStatusDefIds: p.combatStatuses.map((e) => e.definition.id),
      // 本回合已使用技能（判"重云 T2 开 E" / "夜兰 T2 前开大"）
      roundSkillLog: p.roundSkillLog instanceof Map
        ? [...p.roundSkillLog.entries()].map(([defId, skillIds]) => ({ defId, skillIds: [...skillIds] }))
        : [],
    })),
  }
}

// ── trace → 开口决策读数 ──────────────────────────────────────────────

/** 纯函数（导出供单测）：trace → opening 决策读数 */
export interface TraceOpeningReads {
  firstActiveDefId: number | null
  mulliganTossedDefIds: number[] | null
  playedCardDefIdsR1: number[]
  actionsR1: number
}

export function openingReadsOfTrace(trace: PlanTraceFile): TraceOpeningReads {
  const entries = trace.entries as readonly {
    method: string
    round: number
    chosen?: { actionCase?: string; targetDefId?: number; removedDefIds?: number[]; cardDefId?: number } | null
  }[]
  const chooseActive = entries.find((e) => e.method === "chooseActive")
  const switchHands = entries.find((e) => e.method === "switchHands")
  const actionsR1 = entries.filter((e) => e.method === "action" && e.round === 1)
  return {
    firstActiveDefId: typeof chooseActive?.chosen?.targetDefId === "number" ? chooseActive.chosen.targetDefId : null,
    mulliganTossedDefIds: Array.isArray(switchHands?.chosen?.removedDefIds)
      ? [...(switchHands?.chosen?.removedDefIds as number[])]
      : null,
    // **只收 `playCard`**：R1 的 action 条目还含 `elementalTuning`（调和 = 弃牌换骰，
    // trace 同样落 `cardDefId`）与 `declareEnd` ⇒ 把调和算成"打出"会系统性抬高留牌读数
    // （实测 r0/laixiao-side0 每局 R1 有 1–4 条调和）。
    playedCardDefIdsR1: actionsR1
      .filter((e) => e.chosen?.actionCase === "playCard")
      .map((e) => e.chosen?.cardDefId)
      .filter((v): v is number => typeof v === "number"),
    actionsR1: actionsR1.length,
  }
}

// ── 计划 sidecar ──────────────────────────────────────────────────────

function asRecord(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null
}

/** 纯函数：计划对象 → opening 现状摘要（段首行与报告用；缺字段一律 n/a） */
export function currentOpeningOfPlan(plan: Record<string, unknown> | null): OpeningProbeCurrentOpening {
  const opening = plan === null ? null : asRecord(plan.opening)
  const chooseActiveRaw = opening === null ? null : opening.chooseActive
  const chooseActiveDefIds = Array.isArray(chooseActiveRaw)
    ? chooseActiveRaw
        .map((e) => (asRecord(e)?.characterDefId))
        .filter((v): v is number => typeof v === "number")
    : []
  const mulliganRaw = opening === null ? null : opening.mulligan
  const mulliganRuleCount = Array.isArray(mulliganRaw) ? mulliganRaw.length : null
  const rerollRaw = opening === null ? null : opening.reroll
  const firstReroll = Array.isArray(rerollRaw) ? asRecord(rerollRaw[0]) : null
  const keepElements = firstReroll !== null && Array.isArray(firstReroll.keepElements)
    ? firstReroll.keepElements.filter((v): v is string => typeof v === "string")
    : null
  const reroll = firstReroll === null || keepElements === null
    ? null
    : {
        keepElements,
        minKeep: typeof firstReroll.minKeep === "number" ? firstReroll.minKeep : null,
      }
  return { chooseActiveDefIds, mulliganRuleCount, reroll }
}

/**
 * 纯函数（P0-3）：从计划自身的**爆发规则**派生 `energyAtRoundEnd` / `burstRound` 的
 * 读数目标（通用、零硬编码）：取第一条同时满足三件事的规则：
 *
 * - `then.action_case === "useSkill"`；
 * - `then.skill_type === "burst"`（计划自己声明这是爆发技能）；
 * - `then.skill_def_id` 是数字，且 `when` 里点名了 `self.active.defId == <角色>`。
 *
 * 三条缺一 ⇒ null（不做猜测）。这保证只有"计划里真的写了第 R 回合开大"的 run 才产
 * 通用爆发读数；换牌组不需要改代码。显式 `OpeningOutcomeRunOptions.burstTarget`
 * 可覆盖本派生。
 */
export function burstTargetOfPlan(plan: Record<string, unknown> | null): OpeningOutcomeBurstTarget | null {
  if (plan === null) return null
  const rules: Json[] = []
  const pushRules = (v: unknown) => {
    if (!Array.isArray(v)) return
    for (const raw of v) {
      const rec = asRecord(raw)
      if (rec !== null) rules.push(rec)
    }
  }
  pushRules(plan.rules)
  if (Array.isArray(plan.phases)) {
    for (const phase of plan.phases) {
      const rec = asRecord(phase)
      if (rec !== null) pushRules(rec.rules)
    }
  }
  for (const rule of rules) {
    const then = asRecord(rule.then)
    if (then === null || then.action_case !== "useSkill" || then.skill_type !== "burst") continue
    const skillId = then.skill_def_id
    if (typeof skillId !== "number") continue
    const when = rule.when
    if (!Array.isArray(when)) continue
    for (const cond of when) {
      const c = asRecord(cond)
      if (c === null) continue
      if (c.field !== "self.active.defId" || c.op !== "==") continue
      const defId = c.value
      if (typeof defId !== "number") continue
      return { characterDefId: defId, burstSkillId: skillId }
    }
  }
  return null
}

// ── 单局装载 ──────────────────────────────────────────────────────────

async function readJsonOrNull(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

async function loadGame(
  runDir: string,
  gameDir: string,
  fileSide: 0 | 1,
  seed: number,
  winner: 0 | 1 | null,
  rounds: number | null,
  rerollKeepElements: readonly string[],
  burstTarget: OpeningOutcomeBurstTarget | null,
): Promise<{ game: OpeningOutcomeRunGame; coverage: OpeningPointCoverage[]; warnings: string[] } | null> {
  const warnings: string[] = []
  const dir = join(runDir, gameDir)
  const traceName = traceFileNameOf(fileSide)
  const trace = await readJsonOrNull(join(dir, traceName)) as PlanTraceFile | null
  if (trace === null || !Array.isArray(trace.entries)) {
    warnings.push(`${gameDir}/${traceName} 缺失或不可解析：该局跳过`)
    return null
  }
  const fallback = trace.side !== 0 && trace.side !== 1
  if (fallback) {
    warnings.push(`${gameDir}/${traceName} 的 trace.side=${String(trace.side)} 缺失或非法：视角回落 ${fileSide}（旧产物？）`)
  }
  const side = perspectiveSideOf(trace.side, fileSide)
  const raw = await readJsonOrNull(join(dir, "game_state_log.json")) as { gv?: string; store?: unknown[]; log?: unknown[] } | null
  if (raw === null) {
    warnings.push(`${gameDir}/game_state_log.json 缺失或不可解析：该局跳过（无状态快照与变异流）`)
    return null
  }
  let entries: ReturnType<typeof deserializeGameStateLog>
  try {
    entries = deserializeGameStateLog(
      getData((raw.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0]),
      raw as Parameters<typeof deserializeGameStateLog>[1],
    )
  } catch (e) {
    warnings.push(`${gameDir}/game_state_log.json 反序列化失败（${e instanceof Error ? e.message : String(e)}）：该局跳过`)
    return null
  }
  if (entries.length === 0) {
    warnings.push(`${gameDir}/game_state_log.json 无状态快照：该局跳过`)
    return null
  }
  const store = Array.isArray(raw.store) ? raw.store : []
  const rawLog = Array.isArray(raw.log) ? raw.log : []
  const walk = resolveRefs(store)
  const snapshots = entries.map((e) => snapshotOf(e.state))
  const mutations: OpeningOutcomeMutation[][] = snapshots.map((_, k) => {
    const batch = (rawLog[k] as { e?: unknown[] } | undefined)?.e
    if (!Array.isArray(batch)) return []
    const out: OpeningOutcomeMutation[] = []
    for (const m of batch) {
      const resolved = mutationOf(walk(m))
      if (resolved !== null) out.push(resolved)
    }
    return out
  })
  const reads = openingReadsOfTrace(trace)
  const row = openingOutcomeOf({
    side,
    snapshots,
    mutations,
    firstActiveDefId: reads.firstActiveDefId,
    mulliganTossedDefIds: reads.mulliganTossedDefIds,
    rerollKeepElements,
    playedCardDefIdsR1: reads.playedCardDefIdsR1,
    actionsR1: reads.actionsR1,
    winner,
    rounds,
    burstTarget,
  })
  // 逐方法覆盖账（lean trace 下 rerollDice 恒 0/48 ⇒ "not measurable ≠ 无变化"）
  const viewHashes = entries.map((e) => sigHashOf(planStateSignature(exposeState(side, e.state))))
  const coverage = alignOpeningPoints(trace.entries, viewHashes, sigHashOf)
  const deckCharacterDefIds = (snapshots[0]?.players[side]?.characters ?? []).map((c) => c.defId)
  return { game: { seed, gameDir, deckCharacterDefIds, row }, coverage, warnings }
}

// ── run 目录装载 ──────────────────────────────────────────────────────

/**
 * 读一个 `plan:batch` run 目录 → 逐局 opening 结局读数 + 覆盖账（**只读**）。
 * 目录不可读抛错；单局失败按局跳过并记 warning（不静默当零样本）。
 */
export async function loadOpeningOutcomeRun(
  runDirArg: string,
  opts: OpeningOutcomeRunOptions,
): Promise<OpeningOutcomeRun> {
  const runDir = resolve(runDirArg)
  const warnings: string[] = []
  let gameNames: string[]
  try {
    gameNames = await listGameDirs(runDir)
  } catch {
    throw new Error(`run 目录不可读（不是 plan:batch 产物？）: ${runDir}`)
  }
  if (gameNames.length === 0) throw new Error(`run 目录无 game-* 子目录（不是 plan:batch 产物？）: ${runDir}`)

  const summaryName = opts.side === 0 ? "summary.json" : "summary.side1.json"
  const summary = asRecord(await readJsonOrNull(join(runDir, summaryName)))
  if (summary === null) {
    throw new Error(`run 目录缺 ${summaryName}（读不出逐局 seed / winner；plan:batch 产物？）: ${runDir}`)
  }
  const perGame = Array.isArray(summary.perGame) ? summary.perGame : []
  const perGameByDir = new Map<string, Json>()
  for (const g of perGame) {
    const rec = asRecord(g)
    if (rec !== null && typeof rec.gameDir === "string") perGameByDir.set(rec.gameDir, rec)
  }

  const planFileName = `plan.side${opts.side}.json`
  const plan = opts.plan !== undefined
    ? opts.plan
    : asRecord(await readJsonOrNull(join(runDir, planFileName)))
  if (plan === null) warnings.push(`run 目录缺 ${planFileName}：opening 现状与 reroll keepElements 口径按 n/a 处理`)
  const planId = plan !== null && typeof plan.planId === "string" ? plan.planId : null
  const currentOpening = currentOpeningOfPlan(plan)
  const rerollKeepElements = currentOpening.reroll?.keepElements ?? []
  // P0-3：爆发读数目标 = 显式传入（含显式 null = 关闭）/ 计划自身爆发规则派生 / 无
  const burstTarget = opts.burstTarget !== undefined ? opts.burstTarget : burstTargetOfPlan(plan)

  const games: OpeningOutcomeRunGame[] = []
  const coverageAcc = new Map<string, OpeningPointCoverage>()
  for (const gameDir of gameNames) {
    const meta = perGameByDir.get(gameDir)
    if (meta === undefined) {
      warnings.push(`${gameDir} 不在 ${summaryName} 的 perGame 里：跳过（无 seed ⇒ 无法配对）`)
      continue
    }
    if (typeof meta.seed !== "number") {
      warnings.push(`${gameDir} 的 perGame.seed 非数值：跳过`)
      continue
    }
    const winnerRaw = meta.winner
    const winner: 0 | 1 | null = winnerRaw === 0 || winnerRaw === 1 ? winnerRaw : null
    const loaded = await loadGame(
      runDir,
      gameDir,
      opts.side,
      meta.seed,
      winner,
      typeof meta.rounds === "number" ? meta.rounds : null,
      rerollKeepElements,
      burstTarget,
    )
    if (loaded === null) continue
    warnings.push(...loaded.warnings)
    for (const c of loaded.coverage) {
      const acc = coverageAcc.get(c.method)
      if (acc === undefined) coverageAcc.set(c.method, { ...c })
      else {
        acc.entries += c.entries
        acc.matched += c.matched
      }
    }
    games.push(loaded.game)
  }
  games.sort((a, b) => a.seed - b.seed)
  const deckCharacterDefIds: number[] = []
  for (const g of games) {
    for (const defId of g.deckCharacterDefIds) if (!deckCharacterDefIds.includes(defId)) deckCharacterDefIds.push(defId)
  }
  const planFile = plan === null ? null : join(runDir, planFileName)
  return {
    runDir,
    fileSide: opts.side,
    planFile,
    plan,
    planId,
    burstTarget,
    games,
    deckCharacterDefIds,
    coverage: [...coverageAcc.values()],
    currentOpening,
    warnings,
  }
}
