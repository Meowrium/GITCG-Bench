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
 * Pure contract and accounting helpers for the independent-replicate route strength driver.
 * This module has no process, filesystem, engine, or LLM side effects.
 */

import { createHash } from "node:crypto"
import { isAbsolute, relative, resolve } from "node:path"

export const ROUTE_REPLICATES_SCHEMA = "route-strength-replicates/1" as const
export const ROUTE_REPLICATES_EXPERIMENT = "route-strength-replicates-20261028" as const
export const ROUTE_REPLICATES_OUTPUT = `output/${ROUTE_REPLICATES_EXPERIMENT}` as const

export type DeckId = "A" | "B"
export type Arm = "off" | "on"
export type OpponentId = "O1" | "O2" | "O3"
export type BatchKind = "baseline" | "evidence" | "heldout"

export interface RouteDeck {
  id: DeckId
  label: string
  deckCode: string
  r0Plan: string
  r0PlanId: string
}

export interface RouteOpponent {
  id: OpponentId
  label: string
  planFile: string
  planId: string
  deckCode: string
  sha256: string
}

/**
 * 可选的 opening 候选授权通道（**默认关闭**）。关闭/缺省时 driver 的 argv、阶段顺序、
 * 产物与预算账逐字节不变：不跑探针、不派生 reflect 输入、不新增写入点。
 *
 * 打开后每代（r1/r2/r3 各自）以**当前 parent plan** 为基线跑一次机械探针：
 * evidence → opening-probe → 派生 reflect-input → reflect。r2/r3 不复用旧代探针
 * （路径按 unitId 含代际）。
 */
export interface RouteOpeningProbeConfig {
  enabled: boolean
  /** v1 首批只开放 chooseActive（不扩大 mulligan / reroll 范围） */
  sections: readonly ["chooseActive"]
  /** 每 unit 预注册的候选上限（机械枚举按固定顺序截断） */
  maxCandidates: number
  /** 每个候选臂的预注册局数（基线臂复用证据 run：0 额外机时） */
  games: number
  /** 候选臂 trace 形态（与 evidence / held-out 同口径） */
  traceSignatures: "lean"
}

/** 探针的独立游戏预算（绝对上限；与 evidence / held-out 的账分开记） */
export interface RouteOpeningProbeBudget {
  /**
   * **on 臂**全部 unit 的探针候选臂游戏数上限（`on unit 数 × maxCandidates × games`）。
   * 与全局 `gamesHardCap` 互不占用：后者恒为 baseline/evidence/held-out 的天花板。
   */
  openingProbeGamesHardCap?: number
}

export interface RouteRecovery {
  schema: "route-strength-recovery/1"
  unitId: string
  planFile: string
  planSha256: string
  evidenceDir: string
  expectedPlanId: string
  expectedParentPlanId: string
}

export interface RouteStrengthConfig {
  schema: typeof ROUTE_REPLICATES_SCHEMA
  experimentId: string
  outputRoot: string
  recovery?: RouteRecovery
  /** 可选的 opening 候选授权通道（缺省 = 关闭，旧路径逐字节不变） */
  openingProbe?: RouteOpeningProbeConfig
  model: "deepseek-flash"
  modelEnv: { apiKeyEnv: string; baseUrlEnv: string; fallbackBaseUrl: string }
  gameVersion: "v4.8.0"
  evidenceMode: "engine-only"
  turns: 7
  temperature: 0.2
  moduleBudget: 12
  perTurnModules: 4
  maxPatchOps: 8
  maxTokens: 384000
  strengthGate: "off"
  alternateFirstPlayer: true
  seatPairs: false
  traceSignatures: "lean"
  battleConcurrency: number
  generations: [1, 2, 3]
  replicates: [1, 2, 3]
  arms: ["off", "on"]
  decks: RouteDeck[]
  opponents: RouteOpponent[]
  evidenceGames: 8
  heldoutGamesPerOpponent: 100
  seeds: {
    evidenceBase: Record<DeckId, number>
    reflectBase: Record<DeckId, Record<"k1" | "k2" | "k3", number>>
    heldoutBase: Record<DeckId, Record<OpponentId, number>>
  }
  budget: {
    sessions: number
    retrySessions: number
    sessionsHardCap: number
    games: number
    retryGames: number
    gamesHardCap: number
    maxResponsesPerReflect: number
    plannedResponses: number
    responsesHardCap: number
    tokenWarning: number
    tokenHighWarning: number
    /** 探针独立游戏预算（仅在 `openingProbe.enabled` 时校验与消费） */
    openingProbeGamesHardCap?: number
  }
  trace: {
    evidenceIndices: number[]
    heldoutIndices: number[]
    diskWarningBytes: number
    optionalArchiveCapBytes: number
    experimentHardCapBytes: number
  }
}

export interface RouteUnit {
  unitId: string
  chainId: string
  deck: DeckId
  arm: Arm
  replicate: 1 | 2 | 3
  generation: 1 | 2 | 3
  evidenceSeedBase: number
  evidenceSeeds: number[]
  reflectSeed: number
}

export interface RouteBatch {
  batchId: string
  kind: BatchKind
  deck: DeckId
  opponentId: OpponentId
  unitId: string | null
  chainId: string | null
  generation: 0 | 1 | 2 | 3
  seedBase: number
  seeds: number[]
  games: number
}

export interface RouteCharge {
  chargeId: string
  kind: BatchKind | "reflect" | "opening-probe"
  ref: string
  unitId?: string
  attempt: number
  startedAt: string
  sessions: number
  games: number
  responsesPlanned: number
  reserved: true
  settled?: true
  exitCode?: number | null
  responses?: number
  measured?: boolean
  timedOut?: boolean
  technical?: boolean
  tokens?: { prompt: number | null; completion: number | null; reasoning: number | null; available: boolean }
  wallMs?: number
  note?: string
}

export interface RouteChargeEntry {
  reservation: RouteCharge
  settlement: RouteCharge | null
}

export interface RouteTotals {
  sessionsUsed: number
  /** baseline / evidence / held-out 的对局数（探针不计入） */
  gamesUsed: number
  /** opening 探针候选臂的对局数（独立预算；不计入 `gamesUsed`） */
  openingProbeGamesUsed: number
  responsesUsed: number
  unmeasuredSessions: number
  tokens: { prompt: number; completion: number; reasoning: number; known: boolean }
}

export interface RouteBatchSummary {
  planId: string
  gameVersion: string
  games: number
  seedBase: number
  alternateFirstPlayer: boolean
  seatPairs?: true
  wins: number
  losses: number
  draws: number
  perGame: Array<{ gameDir: string; seed: number; planSide: 0 | 1; winner: 0 | 1 | null }>
}

export function seedLadder(seedBase: number, games: number): number[] {
  return Array.from({ length: games }, (_, i) => seedBase + i)
}

export function routeUnitId(deck: DeckId, arm: Arm, replicate: 1 | 2 | 3, generation: 1 | 2 | 3): string {
  return `${deck}.${arm}.k${replicate}.r${generation}`
}

export function routeChainId(deck: DeckId, arm: Arm, replicate: 1 | 2 | 3): string {
  return `${deck}.${arm}.k${replicate}`
}

export function buildRouteMatrix(config: RouteStrengthConfig): RouteUnit[] {
  const units: RouteUnit[] = []
  for (const deck of config.decks) {
    for (const arm of config.arms) {
      for (const replicate of config.replicates) {
        for (const generation of config.generations) {
          const evidenceSeedBase = config.seeds.evidenceBase[deck.id] + (generation - 1) * 1000
          units.push({
            unitId: routeUnitId(deck.id, arm, replicate, generation),
            chainId: routeChainId(deck.id, arm, replicate),
            deck: deck.id,
            arm,
            replicate,
            generation,
            evidenceSeedBase,
            evidenceSeeds: seedLadder(evidenceSeedBase, config.evidenceGames),
            reflectSeed: config.seeds.reflectBase[deck.id][`k${replicate}`] + generation - 1,
          })
        }
      }
    }
  }
  return units
}

export function evidenceBatchOf(config: RouteStrengthConfig, unit: RouteUnit): RouteBatch {
  return {
    batchId: `${unit.unitId}:evidence`,
    kind: "evidence",
    deck: unit.deck,
    opponentId: "O1", // evidence always uses this deck's frozen r0, never an external opponent
    unitId: unit.unitId,
    chainId: unit.chainId,
    generation: unit.generation,
    seedBase: unit.evidenceSeedBase,
    seeds: [...unit.evidenceSeeds],
    games: config.evidenceGames,
  }
}

export function heldoutBatchesOf(config: RouteStrengthConfig, unit: RouteUnit): RouteBatch[] {
  return config.opponents.map((opponent) => {
    const seedBase = config.seeds.heldoutBase[unit.deck][opponent.id]
    return {
      batchId: `${unit.unitId}:heldout:${opponent.id}`,
      kind: "heldout" as const,
      deck: unit.deck,
      opponentId: opponent.id,
      unitId: unit.unitId,
      chainId: unit.chainId,
      generation: unit.generation,
      seedBase,
      seeds: seedLadder(seedBase, config.heldoutGamesPerOpponent),
      games: config.heldoutGamesPerOpponent,
    }
  })
}

export function baselineBatchesOf(config: RouteStrengthConfig): RouteBatch[] {
  // Recovery continues an already measured r0; only missing plan held-out batches are in scope.
  if (config.recovery) return []
  return config.decks.flatMap((deck) => config.opponents.map((opponent) => {
    const seedBase = config.seeds.heldoutBase[deck.id][opponent.id]
    return {
      batchId: `baseline:${deck.id}:${opponent.id}`,
      kind: "baseline" as const,
      deck: deck.id,
      opponentId: opponent.id,
      unitId: null,
      chainId: null,
      generation: 0 as const,
      seedBase,
      seeds: seedLadder(seedBase, config.heldoutGamesPerOpponent),
      games: config.heldoutGamesPerOpponent,
    }
  }))
}

export function isRecoveredRouteUnit(config: RouteStrengthConfig, unit: RouteUnit): boolean {
  return config.recovery?.unitId === unit.unitId
}

export function buildAllRouteBatches(config: RouteStrengthConfig, units = buildRouteMatrix(config)): RouteBatch[] {
  return [
    ...baselineBatchesOf(config),
    ...units.flatMap((unit) => [
      ...(isRecoveredRouteUnit(config, unit) ? [] : [evidenceBatchOf(config, unit)]),
      ...heldoutBatchesOf(config, unit),
    ]),
  ]
}

export function plannedRouteGames(config: RouteStrengthConfig): number {
  return buildAllRouteBatches(config).reduce((sum, batch) => sum + batch.games, 0)
}

export function routeReflectArgv(
  config: RouteStrengthConfig,
  unit: RouteUnit,
  paths: { evidenceDir: string; outFile: string; noteFile: string },
): string[] {
  return [
    "--run-dir", paths.evidenceDir,
    "--side", "0",
    "--out", paths.outFile,
    "--evidence", config.evidenceMode,
    "--patch",
    "--turns", String(config.turns),
    "--module-budget", String(config.moduleBudget),
    "--per-turn-modules", String(config.perTurnModules),
    "--max-patch-ops", String(config.maxPatchOps),
    "--max-tokens", String(config.maxTokens),
    "--temperature", String(config.temperature),
    "--seed", String(unit.reflectSeed),
    "--model", config.model,
    "--strength-gate", config.strengthGate,
    "--note-file", paths.noteFile,
    "--route-audit", unit.arm,
  ]
}

/** Normalize only output/evidence locations; --route-audit remains the sole treatment token. */
export function normalizeRouteReflectArgv(config: RouteStrengthConfig, unit: RouteUnit, paths: { evidenceDir: string; outFile: string; noteFile: string }): string[] {
  return routeReflectArgv(config, unit, paths).map((token) => {
    if (token === paths.evidenceDir) return "<evidence>"
    if (token === paths.outFile) return "<out>"
    return token
  })
}

export function validateRouteConfig(config: RouteStrengthConfig): string[] {
  const errors: string[] = []
  const exact: Array<[string, unknown, unknown]> = [
    ["schema", config.schema, ROUTE_REPLICATES_SCHEMA],
    ["model", config.model, "deepseek-flash"],
    ["gameVersion", config.gameVersion, "v4.8.0"],
    ["evidenceMode", config.evidenceMode, "engine-only"],
    ["turns", config.turns, 7],
    ["temperature", config.temperature, 0.2],
    ["moduleBudget", config.moduleBudget, 12],
    ["perTurnModules", config.perTurnModules, 4],
    ["maxPatchOps", config.maxPatchOps, 8],
    ["maxTokens", config.maxTokens, 384000],
    ["strengthGate", config.strengthGate, "off"],
    ["alternateFirstPlayer", config.alternateFirstPlayer, true],
    ["seatPairs", config.seatPairs, false],
    ["traceSignatures", config.traceSignatures, "lean"],
    ["evidenceGames", config.evidenceGames, 8],
    ["heldoutGamesPerOpponent", config.heldoutGamesPerOpponent, 100],
  ]
  for (const [key, actual, expected] of exact) if (actual !== expected) errors.push(`config.${key}: expected ${String(expected)}, got ${String(actual)}`)
  errors.push(...validateRouteOpeningProbe(config))
  if (config.recovery) {
    if (!config.experimentId || config.experimentId === ROUTE_REPLICATES_EXPERIMENT) errors.push("recovery experimentId must be new and non-empty")
    if (config.outputRoot !== `output/${config.experimentId}`) errors.push("recovery outputRoot must be output/<experimentId>")
    if (config.recovery.schema !== "route-strength-recovery/1") errors.push("recovery schema must be route-strength-recovery/1")
    if (JSON.stringify(config.generations) !== "[1,2,3]" || JSON.stringify(config.replicates) !== "[1,2,3]") errors.push("recovery generations/replicates must remain [1,2,3]")
    if (JSON.stringify(config.arms) !== '["on"]') errors.push('recovery arms must be ["on"]')
    if (config.decks.map((d) => d.id).join(",") !== "A") errors.push("recovery decks must contain exactly A")
    if (config.opponents.map((o) => o.id).join(",") !== "O1,O2,O3") errors.push("recovery opponents must be exactly O1,O2,O3")
    const units = buildRouteMatrix(config)
    const recovered = units.filter((unit) => isRecoveredRouteUnit(config, unit))
    if (units.length !== 9 || new Set(units.map((unit) => unit.chainId)).size !== 3) errors.push("recovery matrix must contain 9 units in 3 chains")
    if (recovered.length !== 1 || recovered[0]?.unitId !== "A.on.k1.r1") errors.push("recovery unit must be exactly A.on.k1.r1")
    const batches = buildAllRouteBatches(config, units)
    const evidenceBatches = batches.filter((batch) => batch.kind === "evidence")
    const heldoutBatches = batches.filter((batch) => batch.kind === "heldout")
    if (batches.length !== 35 || evidenceBatches.length !== 8 || heldoutBatches.length !== 27) errors.push("recovery panel must contain 8 evidence + 27 held-out batches")
    const games = plannedRouteGames(config)
    if (games !== 2764 || evidenceBatches.reduce((sum, batch) => sum + batch.games, 0) !== 64 || heldoutBatches.reduce((sum, batch) => sum + batch.games, 0) !== 2700) {
      errors.push(`recovery games must be 64 evidence + 2700 held-out = 2764, got ${games}`)
    }
    const budget = config.budget
    if (budget.sessions !== 9 || budget.retrySessions !== 0 || budget.sessionsHardCap !== 9) errors.push("recovery session budget must be 9 total with no automatic retries")
    if (budget.games !== 2764 || budget.retryGames !== 0 || budget.gamesHardCap !== 3000) errors.push("recovery game budget must be 2764 planned / 3000 hard cap with no automatic retries")
    if (budget.maxResponsesPerReflect !== 7 || budget.plannedResponses !== 62 || budget.responsesHardCap !== 63) errors.push("recovery response budget must be 6 observed + 56 planned = 62, hard cap 63")
    if (JSON.stringify(config.trace.evidenceIndices) !== "[0,1]") errors.push("evidence trace indices must be [0,1]")
    if (JSON.stringify(config.trace.heldoutIndices) !== "[0,14,28,42,57,71,85,99]") errors.push("held-out trace indices drifted")
    const reflectSeeds = units.map((unit) => unit.reflectSeed)
    if (new Set(reflectSeeds).size !== units.length) errors.push("recovery reflect seeds must be unique across A.on units")
    const evidenceByGeneration = new Map<number, string>()
    for (const unit of units) {
      const encoded = `${unit.evidenceSeedBase}:${unit.evidenceSeeds.join(",")}`
      if (evidenceByGeneration.has(unit.generation) && evidenceByGeneration.get(unit.generation) !== encoded) errors.push(`evidence seed mismatch inside A.r${unit.generation}`)
      evidenceByGeneration.set(unit.generation, encoded)
    }
    const ranges = [...new Map(units.map((unit) => [unit.generation, unit])).values()]
    for (let i = 0; i < ranges.length; i++) for (let j = i + 1; j < ranges.length; j++) {
      if (ranges[i]!.evidenceSeeds.some((seed) => ranges[j]!.evidenceSeeds.includes(seed))) errors.push("evidence seed collision across generations")
    }
    if (!Number.isInteger(config.battleConcurrency) || config.battleConcurrency < 1 || config.battleConcurrency > 12) errors.push("battleConcurrency must be an integer in 1..12")
    const expectedDisk = { diskWarningBytes: 6_871_947_674, optionalArchiveCapBytes: 4 * 1024 ** 3, experimentHardCapBytes: 8 * 1024 ** 3 }
    for (const [key, value] of Object.entries(expectedDisk)) if (config.trace[key as keyof typeof expectedDisk] !== value) errors.push(`trace.${key} differs from the frozen byte cap`)
    return errors
  }
  if (config.experimentId !== ROUTE_REPLICATES_EXPERIMENT) errors.push(`config.experimentId: expected ${ROUTE_REPLICATES_EXPERIMENT}`)
  if (config.outputRoot !== ROUTE_REPLICATES_OUTPUT) errors.push(`config.outputRoot: expected ${ROUTE_REPLICATES_OUTPUT}`)
  if (JSON.stringify(config.generations) !== "[1,2,3]") errors.push("config.generations must be [1,2,3]")
  if (JSON.stringify(config.replicates) !== "[1,2,3]") errors.push("config.replicates must be [1,2,3]")
  if (JSON.stringify(config.arms) !== '["off","on"]') errors.push('config.arms must be ["off","on"]')
  if (config.decks.map((d) => d.id).join(",") !== "A,B") errors.push("config.decks must be exactly A,B in that order")
  if (config.opponents.map((o) => o.id).join(",") !== "O1,O2,O3") errors.push("config.opponents must be exactly O1,O2,O3")
  if (!Number.isInteger(config.battleConcurrency) || config.battleConcurrency < 1 || config.battleConcurrency > 12) {
    errors.push("config.battleConcurrency must be an integer in 1..12")
  }
  const units = buildRouteMatrix(config)
  const batches = buildAllRouteBatches(config, units)
  if (units.length !== 36 || new Set(units.map((u) => u.unitId)).size !== 36) errors.push("matrix must contain 36 unique units")
  if (new Set(units.map((u) => u.chainId)).size !== 12) errors.push("matrix must contain 12 independent chains")
  if (batches.length !== 150) errors.push(`batch panel must contain 150 batches, got ${batches.length}`)
  const games = plannedRouteGames(config)
  if (games !== 11688) errors.push(`planned games must be 11688, got ${games}`)
  const budget = config.budget
  if (budget.sessions !== 36 || budget.retrySessions !== 9 || budget.sessionsHardCap !== 45) errors.push("session budget must be 36+9=45")
  if (budget.games !== games || budget.retryGames !== 312 || budget.gamesHardCap !== 12000) errors.push("game budget must be 11688+312=12000")
  if (budget.maxResponsesPerReflect !== 7 || budget.plannedResponses !== 252 || budget.responsesHardCap !== 315) errors.push("response budget must be 252 with hard cap 315 and 7/session")
  if (budget.tokenWarning !== 40_320_000 || budget.tokenHighWarning !== 50_400_000) errors.push("token warning thresholds are frozen at 40.32M/50.4M")
  if (JSON.stringify(config.trace.evidenceIndices) !== "[0,1]") errors.push("evidence trace indices must be [0,1]")
  // t1 §7 originally listed {0,14,28,42,56,70,84,98}, which is all planSide=0 and therefore
  // conflicted with its own 4/4 seat-balance clause. The captain's follow-up ruling kept 8/100
  // and 984 total traces but corrected the last four indices to odd values: 4 side0 + 4 side1.
  if (JSON.stringify(config.trace.heldoutIndices) !== "[0,14,28,42,57,71,85,99]") errors.push("held-out trace indices drifted from the seat-balanced ruling")
  if (config.trace.heldoutIndices.filter((i) => i % 2 === 0).length !== 4 || config.trace.heldoutIndices.filter((i) => i % 2 === 1).length !== 4) {
    errors.push("held-out trace sample must be 4/4 seat balanced")
  }
  const expectedDisk = { diskWarningBytes: 6_871_947_674, optionalArchiveCapBytes: 4 * 1024 ** 3, experimentHardCapBytes: 8 * 1024 ** 3 }
  for (const [key, value] of Object.entries(expectedDisk)) {
    if (config.trace[key as keyof typeof expectedDisk] !== value) errors.push(`trace.${key} differs from the frozen byte cap`)
  }

  // Evidence is shared by off/on and all replicates within deck+generation. Reflect seeds are
  // shared only by the off/on pair of one deck+replicate+generation. Held-out seeds are deliberate
  // CRN across every plan of one deck+opponent; no other seed sharing is permitted.
  const evidenceOwners = new Map<string, string>()
  const reflectOwners = new Map<number, string[]>()
  for (const unit of units) {
    const evidenceKey = `${unit.deck}.r${unit.generation}`
    const encoded = `${unit.evidenceSeedBase}:${unit.evidenceSeeds.join(",")}`
    if (evidenceOwners.has(evidenceKey) && evidenceOwners.get(evidenceKey) !== encoded) errors.push(`evidence seed mismatch inside ${evidenceKey}`)
    evidenceOwners.set(evidenceKey, encoded)
    const reflectKey = unit.reflectSeed
    const owners = reflectOwners.get(reflectKey) ?? []
    owners.push(unit.unitId)
    reflectOwners.set(reflectKey, owners)
  }
  for (const [seed, owners] of reflectOwners) {
    if (owners.length !== 2) errors.push(`reflect seed ${seed} must belong to exactly one off/on pair`)
    const [a, b] = owners
    if (a === undefined || b === undefined || a.replace(".off.", ".X.") !== b.replace(".on.", ".X.")) {
      errors.push(`reflect seed ${seed} is shared outside its off/on pair: ${owners.join(",")}`)
    }
  }
  const evidenceRanges = [...new Map(units.map((u) => [`${u.deck}.r${u.generation}`, u])).values()]
  for (let i = 0; i < evidenceRanges.length; i++) {
    for (let j = i + 1; j < evidenceRanges.length; j++) {
      const a = evidenceRanges[i]!
      const b = evidenceRanges[j]!
      if (a.evidenceSeeds.some((seed) => b.evidenceSeeds.includes(seed))) errors.push(`evidence seed collision: ${a.unitId} / ${b.unitId}`)
    }
  }
  return errors
}

export function mergeRouteCharges(lines: readonly RouteCharge[]): RouteChargeEntry[] {
  const byId = new Map<string, RouteChargeEntry>()
  for (const charge of lines) {
    if (charge.reserved === true && charge.settled !== true) byId.set(charge.chargeId, { reservation: charge, settlement: null })
    else if (charge.settled === true) {
      const entry = byId.get(charge.chargeId)
      if (entry) entry.settlement = charge
    }
  }
  return [...byId.values()]
}

export function routeChargeTotals(entries: readonly RouteChargeEntry[]): RouteTotals {
  const totals: RouteTotals = {
    sessionsUsed: 0,
    gamesUsed: 0,
    openingProbeGamesUsed: 0,
    responsesUsed: 0,
    unmeasuredSessions: 0,
    tokens: { prompt: 0, completion: 0, reasoning: 0, known: false },
  }
  for (const { reservation, settlement } of entries) {
    totals.sessionsUsed += reservation.sessions
    if (reservation.kind === "opening-probe") {
      // 探针按**实际候选臂局数**记账：settle 回填后以 settlement.games 为准；未结算
      // （崩溃）或无法证明实际局数时保留预留上界（宁多记、不少记 cap）。
      totals.openingProbeGamesUsed += settlement !== null && typeof settlement.games === "number"
        ? settlement.games
        : reservation.games
    } else {
      totals.gamesUsed += reservation.games
    }
    if (settlement?.measured === true && typeof settlement.responses === "number") totals.responsesUsed += settlement.responses
    else {
      totals.responsesUsed += reservation.responsesPlanned
      if (reservation.sessions > 0) totals.unmeasuredSessions++
    }
    if (settlement?.tokens?.available === true) {
      totals.tokens.known = true
      totals.tokens.prompt += settlement.tokens.prompt ?? 0
      totals.tokens.completion += settlement.tokens.completion ?? 0
      totals.tokens.reasoning += settlement.tokens.reasoning ?? 0
    }
  }
  return totals
}

export function routeReservationRefusal(
  config: RouteStrengthConfig,
  entries: readonly RouteChargeEntry[],
  request: { sessions?: number; games?: number; responsesPlanned?: number; kind?: RouteCharge["kind"] },
): string | null {
  const totals = routeChargeTotals(entries)
  const sessions = request.sessions ?? 0
  const games = request.games ?? 0
  const responses = request.responsesPlanned ?? 0
  if (totals.sessionsUsed + sessions > config.budget.sessionsHardCap) return `session hard cap: ${totals.sessionsUsed}+${sessions}>${config.budget.sessionsHardCap}`
  if (request.kind === "opening-probe") {
    // 探针有**独立**预算行：只受 openingProbeGamesHardCap 约束，不占用（也不被占）
    // 全局 gamesHardCap —— 后者恒为 baseline/evidence/held-out 的计划+重试天花板。
    const cap = config.budget.openingProbeGamesHardCap ?? 0
    if (totals.openingProbeGamesUsed + games > cap) return `opening-probe game cap: ${totals.openingProbeGamesUsed}+${games}>${cap}`
  } else if (totals.gamesUsed + games > config.budget.gamesHardCap) {
    return `game hard cap: ${totals.gamesUsed}+${games}>${config.budget.gamesHardCap}`
  }
  if (totals.responsesUsed + responses > config.budget.responsesHardCap) return `response hard cap: ${totals.responsesUsed}+${responses}>${config.budget.responsesHardCap}`
  return null
}

/**
 * 纯函数：探针预注册的游戏上限（缺省/关闭 = 0）。
 * **只算 on 臂**：probe 是 treatment（`--route-audit on`）的候选授权通道，off 臂不跑、
 * 不派生、不注入；= on 臂 unit 数 × 候选上限 × 每臂局数。
 */
export function plannedOpeningProbeGames(config: RouteStrengthConfig, units = buildRouteMatrix(config)): number {
  const probe = config.openingProbe
  if (probe?.enabled !== true) return 0
  return units.reduce(
    (sum, unit) => sum + (unit.arm === "on" && !isRecoveredRouteUnit(config, unit) ? probe.maxCandidates * probe.games : 0),
    0,
  )
}

/**
 * 纯函数：探针配置校验（仅在 `openingProbe.enabled` 时生效；关闭/缺省返回空 = 旧配置零变化）。
 * 冻结面：只允许 chooseActive、上限/局数为正整数、trace 形态与主实验同口径、预算行覆盖上限。
 */
export function validateRouteOpeningProbe(config: RouteStrengthConfig, units = buildRouteMatrix(config)): string[] {
  const probe = config.openingProbe
  if (probe === undefined || probe.enabled !== true) return []
  const errors: string[] = []
  if (!Array.isArray(probe.sections) || probe.sections.length !== 1 || probe.sections[0] !== "chooseActive") {
    errors.push('openingProbe.sections must be exactly ["chooseActive"] in v1 (mulligan / reroll stay out of scope)')
  }
  if (!Number.isInteger(probe.maxCandidates) || probe.maxCandidates < 1 || probe.maxCandidates > 8) errors.push("openingProbe.maxCandidates must be an integer in 1..8")
  if (!Number.isInteger(probe.games) || probe.games < 2) errors.push("openingProbe.games must be an integer >= 2 (a paired sign test needs at least two paired seeds)")
  if (probe.traceSignatures !== "lean") errors.push('openingProbe.traceSignatures must be "lean" (same trace form as evidence / held-out)')
  const cap = config.budget.openingProbeGamesHardCap
  const planned = plannedOpeningProbeGames(config, units)
  if (!Number.isInteger(cap) || (cap as number) < planned) {
    errors.push(`budget.openingProbeGamesHardCap must be an integer >= ${planned} (units x maxCandidates x games) when openingProbe is enabled`)
  }
  return errors
}

export function isTechnicalRouteFailure(input: {
  unsettled?: boolean
  timedOut?: boolean
  exitCode?: number | null
  output?: string
  qualityFailure?: boolean
}): boolean {
  if (input.qualityFailure === true) return false
  if (input.unsettled === true || input.timedOut === true) return true
  const text = input.output ?? ""
  if (/(turn_cap_draft|salvage=true|scopeComplete=false|scope-incomplete|validation failed|plan is invalid)/i.test(text)) return false
  if (input.exitCode !== undefined && input.exitCode !== 0) {
    return /(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|rate.?limit|too many requests|\b429\b|\b5\d\d\b|network|socket|crash|fatal|heap|ENOMEM|EIO|ENOENT|spawn|process exited|internal server|bad gateway|service unavailable|gateway timeout)/i.test(text)
      || text.trim().length === 0
  }
  return false
}

export function validateRouteBatchSummary(
  summary: RouteBatchSummary,
  expected: { planId: string; opponentPlanId: string; opponentSummary: RouteBatchSummary | null; seedBase: number; games: number; gameVersion: string },
): string[] {
  const errors: string[] = []
  if (summary.planId !== expected.planId) errors.push(`planId ${summary.planId} != ${expected.planId}`)
  if (summary.gameVersion !== expected.gameVersion) errors.push(`gameVersion ${summary.gameVersion} != ${expected.gameVersion}`)
  if (summary.games !== expected.games || summary.perGame.length !== expected.games) errors.push(`games/perGame ${summary.games}/${summary.perGame.length} != ${expected.games}`)
  if (summary.seedBase !== expected.seedBase) errors.push(`seedBase ${summary.seedBase} != ${expected.seedBase}`)
  if (summary.alternateFirstPlayer !== true || summary.seatPairs === true) errors.push("alternateFirstPlayer must be true and seatPairs false")
  const seenDirs = new Set<string>()
  let wins = 0
  let losses = 0
  let draws = 0
  summary.perGame.forEach((game, index) => {
    if (seenDirs.has(game.gameDir)) errors.push(`duplicate gameDir ${game.gameDir}`)
    seenDirs.add(game.gameDir)
    if (game.seed !== expected.seedBase + index) errors.push(`${game.gameDir}: seed ${game.seed} != ${expected.seedBase + index}`)
    const side = index % 2 === 1 ? 1 : 0
    if (game.planSide !== side) errors.push(`${game.gameDir}: planSide ${game.planSide} != ${side}`)
    if (game.winner === null) draws++
    else if (game.winner === game.planSide) wins++
    else losses++
  })
  if (summary.wins !== wins || summary.losses !== losses || summary.draws !== draws) errors.push("W/L/D totals do not match perGame")
  const opponent = expected.opponentSummary
  if (opponent === null) errors.push("summary.side1.json is missing")
  else {
    if (opponent.planId !== expected.opponentPlanId) errors.push(`opponent planId ${opponent.planId} != ${expected.opponentPlanId}`)
    if (opponent.gameVersion !== summary.gameVersion || opponent.alternateFirstPlayer !== true || opponent.seatPairs === true) errors.push("opponent summary version/seat discipline differs")
    if (opponent.games !== summary.games || opponent.seedBase !== summary.seedBase || opponent.perGame.length !== summary.perGame.length) errors.push("opponent summary shape differs")
    else {
      let opponentWins = 0
      let opponentLosses = 0
      let opponentDraws = 0
      summary.perGame.forEach((game, index) => {
        const other = opponent.perGame[index]
        if (!other || other.seed !== game.seed || other.planSide !== (1 - game.planSide)) errors.push(`opponent perGame[${index}] is not seed/complementary-seat paired`)
      })
      for (const game of opponent.perGame) {
        if (game.winner === null) opponentDraws++
        else if (game.winner === game.planSide) opponentWins++
        else opponentLosses++
      }
      if (opponent.wins !== opponentWins || opponent.losses !== opponentLosses || opponent.draws !== opponentDraws) errors.push("opponent W/L/D totals do not match perGame")
    }
  }
  return errors
}

export function routeConfigSha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

/** The output root must be a direct child of <package>/output. The original experiment remains frozen. */
export function assertRouteOutputRoot(giRoot: string, outputRoot: string, allowRecovery = false): string {
  const absolute = isAbsolute(outputRoot) ? resolve(outputRoot) : resolve(giRoot, outputRoot)
  const outputParent = resolve(giRoot, "output")
  const rel = relative(outputParent, absolute).replace(/\\/g, "/")
  const validRecovery = allowRecovery && rel.length > 0 && rel !== ROUTE_REPLICATES_EXPERIMENT && !rel.startsWith("../") && !rel.includes("/") && rel === outputRoot.replace(/^output\//, "")
  if ((allowRecovery ? !validRecovery : rel !== ROUTE_REPLICATES_EXPERIMENT) || rel.startsWith("../") || rel.includes("/")) {
    throw new Error(`outputRoot must be ${allowRecovery ? "a new direct child of output/" : `exactly output/${ROUTE_REPLICATES_EXPERIMENT}`}; refusing ${absolute}`)
  }
  return absolute
}

export function totalObservedTokenFields(totals: RouteTotals): number {
  return totals.tokens.prompt + totals.tokens.completion + totals.tokens.reasoning
}

export interface RouteParentGateInput {
  unitId: string
  generation: 1 | 2 | 3
  parentUnitId: string
  parentPlanFile: string
  /** null means the direct parent file is absent, unreadable JSON, or lacks a planId. */
  parentPlanId: string | null
  expectedRootPlanId: string
}

/**
 * Direct-parent gate shared by stage scheduling and the batch runner's defensive entrypoint.
 * r1 uses the deck's frozen r0; later generations require the immediately preceding published
 * plan in the same chain. A path existing but being unreadable is not a runnable parent.
 */
export function routeDirectParentBlockReason(input: RouteParentGateInput): string | null {
  if (input.parentPlanId === null) {
    return input.generation === 1
      ? `${input.unitId}: frozen r0 parent planFile is missing/unreadable or has no planId: ${input.parentPlanFile}`
      : `${input.unitId}: direct parent ${input.parentUnitId} is not published with a readable planFile: ${input.parentPlanFile}; failure never advances`
  }
  if (input.generation === 1 && input.parentPlanId !== input.expectedRootPlanId) {
    return `${input.unitId}: frozen r0 planId ${input.parentPlanId} != ${input.expectedRootPlanId}: ${input.parentPlanFile}`
  }
  return null
}

/** Tiny executable gate used by regression tests and by runBatch before any side effect. */
export async function runWithRouteParentGate<T>(
  blockReason: string | null,
  blocked: (reason: string) => T | Promise<T>,
  runnable: () => T | Promise<T>,
): Promise<T> {
  return blockReason === null ? runnable() : blocked(blockReason)
}
