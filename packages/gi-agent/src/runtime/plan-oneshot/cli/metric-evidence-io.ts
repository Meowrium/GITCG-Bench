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
 * `PlanMetricV1` 的只读批跑证据装载器（`cli/metric-evidence-io.ts`）。
 *
 * 设计文档：`docs/character-design-plan.md` §3.2 / §4.1 / §4.6 / §5.2。
 * - 只读 `plan:batch` 产物目录（`summary*.json` / `plan.side*.json` / `game-NNNN/`），
 *   **不写任何批跑目录文件**，不调用 NN / ISMCTS；
 * - 逐局视角恒取该局 `plan_trace*.json` 的 `trace.side`（经 `perspectiveSideOf` 对齐）；
 * - `seedUse="evidence"` 拒绝读取 `rating`/`heldout` 池；`seedUse="metric-confirmation"`
 *   通过 `seed-pools.ts` 的 `seedPoolReservationErrors` 验证预留种子不与 E/V/H 碰撞；
 * - 配对干预对比严格按 `(rawSeed, planSide)` 显式身份对齐，绝不按局号顺序猜配对。
 */

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import {
  CURRENT_VERSION,
  deserializeGameStateLog,
  exposeState,
  type DeckConfig,
  type Version,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { cardCountMapOf, type PbViewState } from "../fields.js"
import type { PlanTraceFile } from "../trace.js"
import { perspectiveSideOf } from "../perspective.js"
import {
  validateBoundarySnapshotsFile,
  type PlanBoundarySnapshotsFile,
} from "../boundary-snapshots.js"
import {
  openingOutcomeOf,
  type OpeningOutcomeBurstTarget,
  type OpeningOutcomeMutation,
  type OpeningOutcomeRow,
  type OpeningOutcomeSnapshot,
} from "../opening-outcome.js"
import {
  burstTargetOfPlan,
  currentOpeningOfPlan,
  openingReadsOfTrace,
} from "./opening-outcome-io.js"
import { listGameDirs, traceFileNameOf } from "./chain-stats-io.js"
import {
  evaluatePlanMetric,
  extractGameLogSlice,
  metricOutcomeOf,
  projectOmniscientViewState,
  type PlanMetricV1,
} from "../metric-plan.js"
import {
  metricStratumKeyOf,
  type PlanMetricBaselineFeatures,
  type PlanMetricGameRecord,
  type PlanMetricInterventionPair,
  type PlanMetricSeedUse,
} from "../metric-report.js"
import { seedPoolReservationErrors, type SeedPoolsV1 } from "../seed-pools.js"

type Json = Record<string, unknown>

function asRecord(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null
}

async function readJsonOrNull(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf-8")) as unknown
  } catch {
    return null
  }
}

async function sha256FileOrNull(path: string): Promise<string | null> {
  try {
    const bytes = await readFile(path)
    return createHash("sha256").update(bytes).digest("hex")
  } catch {
    return null
  }
}

function boundaryFileNameOf(fileSide: 0 | 1): string {
  return fileSide === 0 ? "plan_boundary_snapshots.json" : "plan_boundary_snapshots.side1.json"
}

/** 从 `PbViewState` 纯函数提取基础对照特征向量 $B_t$（玩家/全知视角均走同形投影） */
export function extractBaselineFeaturesFromView(
  state: PbViewState,
  side: 0 | 1,
): PlanMetricBaselineFeatures {
  const self = state.player[side]
  const opp = state.player[side === 0 ? 1 : 0]

  const sumHp = (p: typeof self): number =>
    (p?.character ?? []).reduce((acc, c) => acc + (!c.defeated && c.health > 0 ? c.health : 0), 0)
  const aliveCount = (p: typeof self): number =>
    (p?.character ?? []).filter((c) => !c.defeated && c.health > 0).length
  const sumEnergy = (p: typeof self): number =>
    (p?.character ?? []).reduce((acc, c) => acc + (!c.defeated ? (c.energy ?? 0) : 0), 0)

  return {
    hpDiff: sumHp(self) - sumHp(opp),
    aliveCountDiff: aliveCount(self) - aliveCount(opp),
    energyDiff: sumEnergy(self) - sumEnergy(opp),
    summonCountDiff: (self?.summon?.length ?? 0) - (opp?.summon?.length ?? 0),
    supportCountDiff: (self?.support?.length ?? 0) - (opp?.support?.length ?? 0),
    handCountDiff: (self?.handCard?.length ?? 0) - (opp?.handCard?.length ?? 0),
    diceTotal: self?.dice?.length ?? 0,
  }
}

/** 校验指标报告对 E/V/H 种子池与预留种子段的访问权限（违规立即抛错，fail-fast） */
export function assertSeedPoolAccessForMetricReport(input: {
  readonly seedUse: PlanMetricSeedUse
  readonly observedPools: readonly string[]
  readonly observedRawSeeds: readonly number[]
  readonly seedPoolsConfig?: SeedPoolsV1
}): void {
  if (input.seedUse === "evidence") {
    for (const pool of input.observedPools) {
      if (pool === "rating" || pool === "heldout") {
        throw new Error(
          `[plan:metric-report] seedUse="evidence" 禁止读取评级池/封存池产物（观测到 seedPool="${pool}"）`,
        )
      }
    }
  }
  if (input.seedUse === "metric-confirmation" && input.seedPoolsConfig !== undefined) {
    const errors = seedPoolReservationErrors(input.seedPoolsConfig, [
      { label: "metric-confirmation", seeds: input.observedRawSeeds },
    ])
    if (errors.length > 0) {
      throw new Error(`[plan:metric-report] metric-confirmation 预留种子与 E/V/H 冲突：\n${errors.join("\n")}`)
    }
  }
}

// ── 状态日志解引用与 OpeningOutcomeRow 重建 ─────────────────────────────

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

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" ? value : null
}

function characterDefIdOf(state: Json | null): number | null {
  if (state === null) return null
  const definition = asRecord(state.definition)
  if (definition === null) return null
  if (typeof definition.$$ === "string" && definition.$$ !== "characters") return null
  return typeof definition.id === "number" ? definition.id : null
}

function mutationOf(resolved: unknown): OpeningOutcomeMutation | null {
  if (resolved === null || typeof resolved !== "object") return null
  const rec = resolved as Json
  const type = typeof rec.type === "string" ? rec.type : null
  if (type === null) return null
  const state = (rec.state ?? null) as Json | null
  const variables = state === null ? null : ((state.variables ?? null) as Json | null)
  const base: OpeningOutcomeMutation = {
    type,
    varName: typeof rec.varName === "string" ? rec.varName : null,
    entityId: state !== null && typeof state.id === "number" ? state.id : null,
    health: variables !== null && typeof variables.health === "number" ? variables.health : null,
  }
  if (type === "pushRoundSkillLog") {
    const caller = asRecord(rec.caller)
    return {
      ...base,
      callerDefId: characterDefIdOf(caller),
      callerId: caller !== null && typeof caller.id === "number" ? caller.id : null,
      skillId: typeof rec.skillId === "number" ? rec.skillId : null,
    }
  }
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
        ...(typeof c.variables.energy === "number" ? { energy: c.variables.energy } : {}),
        ...(typeof c.variables.maxEnergy === "number" ? { maxEnergy: c.variables.maxEnergy } : {}),
        entityDefIds: c.entities.map((e) => e.definition.id),
      })),
      handDefIds: p.hands.map((h) => h.definition.id),
      combatStatusDefIds: p.combatStatuses.map((e) => e.definition.id),
      roundSkillLog: p.roundSkillLog instanceof Map
        ? [...p.roundSkillLog.entries()].map(([defId, skillIds]) => ({ defId, skillIds: [...skillIds] }))
        : [],
    })),
  }
}

function oppDeckCardMapOf(deckCode: string | null | undefined): ReadonlyMap<number, number> | undefined {
  if (!deckCode || deckCode.length === 0) return undefined
  try {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
    return cardCountMapOf(decoded.cards)
  } catch {
    return undefined
  }
}

/** 抽取单局 `action` 决策序列摘要，供配对干预判断 `changedDecisionRate` */
function actionDecisionSequenceOf(trace: PlanTraceFile): string[] {
  return trace.entries
    .filter((e) => e.method === "action")
    .map((e) => {
      const c = e.chosen
      if (!c) return "null"
      return [
        c.actionCase ?? "",
        c.skillDefId ?? "",
        c.cardDefId ?? "",
        c.targetDefId ?? "",
      ].join(":")
    })
}

export interface LoadMetricEvidenceInput {
  readonly runDirs: readonly string[]
  readonly metrics: readonly PlanMetricV1[]
  readonly side?: 0 | 1
  readonly model?: string | null
  readonly opponentGeneration?: string | null
  readonly seedClusterMap?: ReadonlyMap<number, string>
  readonly clusterBySeed?: boolean
  readonly seedUse?: PlanMetricSeedUse
  readonly seedPoolsConfig?: SeedPoolsV1
}

export interface LoadedMetricEvidence {
  readonly records: PlanMetricGameRecord[]
  readonly actionSequencesBySlot: ReadonlyMap<string, readonly string[]>
  readonly warnings: string[]
  readonly observedPools: string[]
  readonly observedRawSeeds: number[]
}

/**
 * 只读遍历若干 `plan:batch` 运行目录并构造 `PlanMetricGameRecord[]`：
 * - 从不写入运行目录；
 * - 逐局强制校验 `seedPool` 访问策略（`evidence` 禁读评级/封存池；`metric-confirmation` 禁碰撞）。
 */
export async function loadMetricEvidenceFromRunDirs(
  input: LoadMetricEvidenceInput,
): Promise<LoadedMetricEvidence> {
  const fileSide: 0 | 1 = input.side ?? 0
  const warnings: string[] = []
  const records: PlanMetricGameRecord[] = []
  const actionSequencesBySlot = new Map<string, readonly string[]>()
  const observedPools = new Set<string>()
  const observedRawSeeds = new Set<number>()

  for (const rawRunDir of input.runDirs) {
    const runDir = resolve(rawRunDir)
    const summaryName = fileSide === 0 ? "summary.json" : "summary.side1.json"
    const summary = asRecord(await readJsonOrNull(join(runDir, summaryName)))
    if (summary === null) {
      warnings.push(`${runDir}: 缺 ${summaryName}，跳过该目录`)
      continue
    }

    const planFileName = `plan.side${fileSide}.json`
    const planPath = join(runDir, planFileName)
    const archivedPlan = asRecord(await readJsonOrNull(planPath))
    const planSha256 = await sha256FileOrNull(planPath)
    const planVersion: "GamePlanV1" | "GamePlanV2" =
      archivedPlan?.version === "GamePlanV2" ? "GamePlanV2" : "GamePlanV1"
    const archivedPlanId = typeof archivedPlan?.planId === "string" ? archivedPlan.planId : null
    const archivedDeckCode = typeof asRecord(archivedPlan?.context)?.deckCode === "string"
      ? (asRecord(archivedPlan?.context)!.deckCode as string)
      : null
    const rerollKeepElements = currentOpeningOfPlan(archivedPlan).reroll?.keepElements ?? []
    const burstTarget: OpeningOutcomeBurstTarget | null = burstTargetOfPlan(archivedPlan)

    const perGame = Array.isArray(summary.perGame) ? summary.perGame : []
    const perGameByDir = new Map<string, Json>()
    for (const row of perGame) {
      const rec = asRecord(row)
      if (rec !== null && typeof rec.gameDir === "string") {
        perGameByDir.set(rec.gameDir, rec)
      }
    }

    let gameDirs: string[]
    try {
      gameDirs = await listGameDirs(runDir)
    } catch {
      warnings.push(`${runDir}: 无法列出 game-* 子目录，跳过`)
      continue
    }

    const traceName = traceFileNameOf(fileSide)
    const boundaryName = boundaryFileNameOf(fileSide)
    const oppDeckCache = new Map<string, ReadonlyMap<number, number> | undefined>()

    for (const gameDir of gameDirs) {
      const meta = perGameByDir.get(gameDir)
      if (meta === undefined || typeof meta.seed !== "number") {
        warnings.push(`${runDir}/${gameDir}: 缺 perGame.seed 元数据，跳过`)
        continue
      }
      const rawSeed = meta.seed
      const winnerRaw = meta.winner
      const winner: 0 | 1 | null = winnerRaw === 0 || winnerRaw === 1 ? winnerRaw : null
      const rounds = typeof meta.rounds === "number" ? meta.rounds : null

      const trace = (await readJsonOrNull(join(runDir, gameDir, traceName))) as PlanTraceFile | null
      if (trace === null || !Array.isArray(trace.entries)) {
        warnings.push(`${runDir}/${gameDir}/${traceName}: 缺失或不可解析，跳过`)
        continue
      }
      const actualSide = perspectiveSideOf(trace.side, fileSide)
      const outcome = metricOutcomeOf(winner, actualSide)

      const metaSeedPool = asRecord(meta.seedPool)
      const metaPool = typeof metaSeedPool?.pool === "string" ? metaSeedPool.pool : undefined
      const metaPoolId = typeof metaSeedPool?.poolId === "string" ? metaSeedPool.poolId : undefined
      const tracePool = trace.seedPool?.pool
      const tracePoolId = trace.seedPool?.poolId

      let poolTag: string | null
      if (metaPool === "heldout" || tracePool === "heldout") {
        poolTag = "heldout"
      } else if (metaPool === "evidence" && tracePool === "rating") {
        if (input.seedPoolsConfig !== undefined) {
          const rotated = input.seedPoolsConfig.rotation.some(
            (rot) => rot.evidencePoolId === metaPoolId && rot.ratingPoolId === tracePoolId,
          )
          poolTag = rotated ? "evidence" : "rating"
        } else {
          poolTag = "evidence"
        }
      } else {
        poolTag = metaPool ?? tracePool ?? null
      }
      if (poolTag !== null) observedPools.add(poolTag)
      observedRawSeeds.add(rawSeed)

      const seedCluster =
        input.seedClusterMap?.get(rawSeed)
        ?? (input.clusterBySeed === true ? `seed:${rawSeed}` : null)

      const stateLogRaw = (await readJsonOrNull(join(runDir, gameDir, "game_state_log.json"))) as {
        gv?: string
        store?: unknown[]
        log?: unknown[]
      } | null
      if (stateLogRaw === null) {
        warnings.push(`${runDir}/${gameDir}/game_state_log.json: 缺失，跳过`)
        continue
      }

      const gameVersion = (stateLogRaw.gv ?? trace.gameVersion ?? (summary.gameVersion as string | undefined) ?? CURRENT_VERSION) as Version
      const gameData = getData(gameVersion)
      let entries: ReturnType<typeof deserializeGameStateLog>
      try {
        entries = deserializeGameStateLog(
          gameData,
          stateLogRaw as Parameters<typeof deserializeGameStateLog>[1],
        )
      } catch (e) {
        warnings.push(`${runDir}/${gameDir}: 状态日志反序列化失败（${e instanceof Error ? e.message : String(e)}），跳过`)
        continue
      }
      if (entries.length === 0) {
        warnings.push(`${runDir}/${gameDir}: 状态日志为空，跳过`)
        continue
      }

      let boundarySnapshots: PlanBoundarySnapshotsFile | undefined
      const rawBoundary = await readJsonOrNull(join(runDir, gameDir, boundaryName))
      if (rawBoundary !== null) {
        const parsedBoundary = validateBoundarySnapshotsFile(rawBoundary)
        if (parsedBoundary.ok) {
          boundarySnapshots = parsedBoundary.file
        } else {
          warnings.push(`${runDir}/${gameDir}/${boundaryName}: 结构校验失败，忽略此 sidecar (${parsedBoundary.issues[0] ?? ""})`)
        }
      }

      const store = Array.isArray(stateLogRaw.store) ? stateLogRaw.store : []
      const rawLog = Array.isArray(stateLogRaw.log) ? stateLogRaw.log : []
      const walk = resolveRefs(store)
      const snapshots = entries.map((e) => snapshotOf(e.state))
      const mutations: OpeningOutcomeMutation[][] = snapshots.map((_, idx) => {
        const batch = (rawLog[idx] as { e?: unknown[] } | undefined)?.e
        if (!Array.isArray(batch)) return []
        const out: OpeningOutcomeMutation[] = []
        for (const m of batch) {
          const resolved = mutationOf(walk(m))
          if (resolved !== null) out.push(resolved)
        }
        return out
      })
      const traceReads = openingReadsOfTrace(trace)
      const mechanicsRow: OpeningOutcomeRow = openingOutcomeOf({
        side: actualSide,
        snapshots,
        mutations,
        firstActiveDefId: traceReads.firstActiveDefId,
        mulliganTossedDefIds: traceReads.mulliganTossedDefIds,
        rerollKeepElements,
        playedCardDefIdsR1: traceReads.playedCardDefIdsR1,
        actionsR1: traceReads.actionsR1,
        winner,
        rounds,
        burstTarget,
      })

      const deckCodes = trace.deckCodes
      const selfDeckCode = archivedDeckCode ?? deckCodes?.[actualSide] ?? ""
      const oppDeckCode = deckCodes?.[actualSide === 0 ? 1 : 0] ?? ""
      let oppDeckCards: ReadonlyMap<number, number> | undefined
      if (oppDeckCode.length > 0) {
        if (!oppDeckCache.has(oppDeckCode)) {
          oppDeckCache.set(oppDeckCode, oppDeckCardMapOf(oppDeckCode))
        }
        oppDeckCards = oppDeckCache.get(oppDeckCode)
      }

      const planId = trace.executedPlanId ?? trace.planId ?? archivedPlanId ?? "unknown"
      const opponentPlanId = trace.opponentPolicy || "unknown"
      const deriveVersion = trace.deriveVersion ?? (typeof meta.deriveVersion === "number" ? meta.deriveVersion : null)

      actionSequencesBySlot.set(`${rawSeed}\u0000${actualSide}`, actionDecisionSequenceOf(trace))

      for (const metric of input.metrics) {
        const evalRes = evaluatePlanMetric({
          metric,
          side: actualSide,
          entries,
          gameData,
          ...(boundarySnapshots !== undefined ? { boundarySnapshots } : {}),
          mechanicsRow,
          ...(oppDeckCards !== undefined ? { opponentDeckCards: oppDeckCards } : {}),
        })

        const targetSlice = metric.checkpoint ?? metric.deltaSlices![1]
        const logSlice = extractGameLogSlice(entries, targetSlice)
        const baselineFeatures = logSlice === null
          ? null
          : extractBaselineFeaturesFromView(
              metric.view === "omniscient"
                ? projectOmniscientViewState(logSlice.state)
                : (exposeState(actualSide, logSlice.state) as unknown as PbViewState),
              actualSide,
            )

        records.push({
          planId,
          planSha256,
          planVersion,
          layer: metric.layer,
          model: input.model ?? null,
          deckCode: selfDeckCode,
          opponentPlanId,
          opponentGeneration: input.opponentGeneration ?? null,
          gameVersion,
          side: fileSide,
          planSide: actualSide,
          rawSeed,
          seedCluster,
          deriveVersion,
          seedPoolTag: poolTag,
          runDir,
          gameDir,
          id: evalRes.id,
          metricId: evalRes.metricId,
          expressionId: evalRes.expressionId,
          ...(metric.checkpoint !== undefined ? { checkpoint: metric.checkpoint } : {}),
          ...(metric.deltaSlices !== undefined ? { deltaSlices: metric.deltaSlices } : {}),
          view: metric.view,
          ...(metric.direction !== undefined ? { direction: metric.direction } : {}),
          perspective: evalRes.perspective,
          transferable: evalRes.transferable,
          status: evalRes.status,
          value: evalRes.value,
          ...(evalRes.reason !== undefined ? { reason: evalRes.reason } : {}),
          ...(evalRes.path !== undefined ? { path: evalRes.path } : {}),
          outcome,
          rounds,
          baselineFeatures,
        })
      }
    }
  }

  const poolsArr = [...observedPools].sort()
  const seedsArr = [...observedRawSeeds].sort((a, b) => a - b)
  if (input.seedUse !== undefined) {
    assertSeedPoolAccessForMetricReport({
      seedUse: input.seedUse,
      observedPools: poolsArr,
      observedRawSeeds: seedsArr,
      seedPoolsConfig: input.seedPoolsConfig,
    })
  }

  return {
    records,
    actionSequencesBySlot,
    warnings,
    observedPools: poolsArr,
    observedRawSeeds: seedsArr,
  }
}

/** 从基线与候选运行目录按显式 `(metricId, rawSeed, planSide)` 键对齐构造配对干预记录 */
export async function loadMetricInterventionPairs(input: {
  readonly baseRunDirs: readonly string[]
  readonly candidateRunDirs: readonly string[]
  readonly metrics: readonly PlanMetricV1[]
  readonly side?: 0 | 1
  readonly seedClusterMap?: ReadonlyMap<number, string>
  readonly clusterBySeed?: boolean
  readonly seedUse?: PlanMetricSeedUse
  readonly seedPoolsConfig?: SeedPoolsV1
}): Promise<{ readonly pairs: PlanMetricInterventionPair[]; readonly warnings: string[] }> {
  const baseLoaded = await loadMetricEvidenceFromRunDirs({
    runDirs: input.baseRunDirs,
    metrics: input.metrics,
    side: input.side,
    seedClusterMap: input.seedClusterMap,
    clusterBySeed: input.clusterBySeed,
    seedUse: input.seedUse,
    seedPoolsConfig: input.seedPoolsConfig,
  })
  const candLoaded = await loadMetricEvidenceFromRunDirs({
    runDirs: input.candidateRunDirs,
    metrics: input.metrics,
    side: input.side,
    seedClusterMap: input.seedClusterMap,
    clusterBySeed: input.clusterBySeed,
    seedUse: input.seedUse,
    seedPoolsConfig: input.seedPoolsConfig,
  })

  const baseByKey = new Map<string, PlanMetricGameRecord>()
  for (const r of baseLoaded.records) {
    baseByKey.set(`${r.id}\u0000${r.rawSeed}\u0000${r.planSide}`, r)
  }

  const pairs: PlanMetricInterventionPair[] = []
  for (const cand of candLoaded.records) {
    const key = `${cand.id}\u0000${cand.rawSeed}\u0000${cand.planSide}`
    const base = baseByKey.get(key)
    if (base === undefined) continue

    const slotKey = `${cand.rawSeed}\u0000${cand.planSide}`
    const baseSeq = baseLoaded.actionSequencesBySlot.get(slotKey)
    const candSeq = candLoaded.actionSequencesBySlot.get(slotKey)
    let decisionChanged: boolean | null = null
    if (baseSeq !== undefined && candSeq !== undefined) {
      decisionChanged = baseSeq.length !== candSeq.length || baseSeq.some((act, idx) => act !== candSeq[idx])
    }

    const deltaMetric =
      base.status === "measured"
      && cand.status === "measured"
      && base.value !== null
      && cand.value !== null
        ? cand.value - base.value
        : null

    pairs.push({
      id: cand.id,
      metricId: cand.metricId,
      rawSeed: cand.rawSeed,
      seedCluster: cand.seedCluster ?? base.seedCluster,
      planSide: cand.planSide,
      stratumKey: metricStratumKeyOf(cand),
      baseStatus: base.status,
      candidateStatus: cand.status,
      baseValue: base.value,
      candidateValue: cand.value,
      deltaMetric,
      baseOutcome: base.outcome,
      candidateOutcome: cand.outcome,
      deltaOutcome: cand.outcome - base.outcome,
      decisionChanged,
    })
  }

  return {
    pairs,
    warnings: [...baseLoaded.warnings, ...candLoaded.warnings],
  }
}
