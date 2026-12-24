// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/** Load an already audited E_r replay corpus into temporal telemetry inputs. */

import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { GameData } from "@gi-tcg/core"
import type { AnyGamePlanV1V2 } from "./game-plan-v2.js"
import {
  loadReplayCorpus,
  replayChainMatchedBranches,
  type ReplayChainInput,
  type ReplayPoint,
} from "./plan-replay.js"
import { formatRuleKey } from "./rule-key.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"
import type {
  TemporalOutcome,
  TemporalScriptEventRef,
  TemporalTelemetryGame,
  TemporalTelemetryStep,
} from "./temporal-telemetry.js"

export interface TemporalTelemetryRunGroup {
  readonly dir: string
  readonly label: string
  readonly plan: AnyGamePlanV1V2
  readonly summary: Record<string, unknown>
  /** Optional audited game-dir closed set; summary.perGame is always enforced as a fallback. */
  readonly allowedGameDirs?: ReadonlySet<string>
}

export interface LoadTemporalTelemetryGamesInput {
  readonly groups: readonly TemporalTelemetryRunGroup[]
  readonly side: 0 | 1
  readonly gameData: GameData
}

interface RunSummaryGame {
  readonly gameDir?: unknown
  readonly planSide?: unknown
  readonly winner?: unknown
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch {
    return null
  }
}

function outcomeOf(group: TemporalTelemetryRunGroup, gameDir: string, trace: PlanTraceFile): TemporalOutcome {
  const perGame = Array.isArray(group.summary.perGame) ? group.summary.perGame as RunSummaryGame[] : []
  const row = perGame.find((item) => item.gameDir === gameDir)
  if (row !== undefined && (row.planSide === 0 || row.planSide === 1)) {
    if (row.winner === null || row.winner === undefined) return "draw"
    return row.winner === row.planSide ? "win" : "loss"
  }
  return trace.summary.result ?? "unfinished"
}

function traceRuleKey(entry: PlanTraceEntry): string | null {
  const matched = entry.matchedRule
  if (!matched) return null
  return formatRuleKey({
    scope: matched.scope,
    priority: matched.priority,
    phaseId: entry.phaseId,
    layer: matched.layer,
    layerLabel: matched.layerLabel,
    intentId: matched.intentId,
  })
}

const ENGINE_PHASES = ["initHands", "initActives", "roll", "action", "end", "gameEnd"] as const

function phaseOf(entry: PlanTraceEntry, point: ReplayPoint | undefined): string {
  const numericPhase = (point?.state as { phase?: unknown } | undefined)?.phase
  if (typeof numericPhase === "number") return ENGINE_PHASES[numericPhase] ?? `phase-${numericPhase}`
  if (entry.method === "switchHands") return "initHands"
  if (entry.method === "chooseActive") return "initActives"
  if (entry.method === "rerollDice") return "roll"
  return "action"
}

async function gameDirsOf(runDir: string): Promise<string[]> {
  return (await readdir(runDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("game-"))
    .map((entry) => entry.name)
    .sort()
}

async function loadGroup(
  group: TemporalTelemetryRunGroup,
  side: 0 | 1,
  gameData: GameData,
): Promise<{ games: TemporalTelemetryGame[]; errors: string[] }> {
  const errors: string[] = []
  const portfolio: Record<string, unknown> | null = await readJson(join(group.dir, `portfolio.side${side}.json`))
  const input: ReplayChainInput = {
    general: group.plan,
    ...(portfolio !== null ? { layered: true } : {}),
    evolutionV3: true,
  }
  let corpus
  try {
    corpus = await loadReplayCorpus(group.dir, side, { evidence: "engine-only" })
  } catch (error) {
    return { games: [], errors: [`${group.label}: unable to load training replay corpus: ${error instanceof Error ? error.message : String(error)}`] }
  }
  let matchedByPoint
  try {
    matchedByPoint = replayChainMatchedBranches(input, corpus, gameData)
  } catch (error) {
    return { games: [], errors: [`${group.label}: unable to replay training plan: ${error instanceof Error ? error.message : String(error)}`] }
  }
  const staticByGameSeq = new Map<string, (typeof matchedByPoint)[number]>()
  const pointByGameSeq = new Map<string, ReplayPoint>()
  for (const [index, point] of corpus.points.entries()) {
    const id = `${point.game}:${point.seq}`
    staticByGameSeq.set(id, matchedByPoint[index] ?? [])
    pointByGameSeq.set(id, point)
  }
  const summaryRows = Array.isArray(group.summary.perGame) ? group.summary.perGame as RunSummaryGame[] : []
  const summaryGameDirs = new Set(summaryRows.flatMap((row) => typeof row.gameDir === "string" ? [row.gameDir] : []))
  const allowedGameDirs = group.allowedGameDirs ?? (summaryGameDirs.size > 0 ? summaryGameDirs : null)
  const games: TemporalTelemetryGame[] = []
  for (const gameDir of await gameDirsOf(group.dir)) {
    if (allowedGameDirs !== null && !allowedGameDirs.has(gameDir)) {
      errors.push(`${group.label}/${gameDir}: game directory is outside the audited E_r closed set`)
      continue
    }
    const tracePath = join(group.dir, gameDir, `plan_trace${side === 0 ? "" : `.side${side}`}.json`)
    const trace = await readJson<PlanTraceFile>(tracePath)
    if (trace === null || !Array.isArray(trace.entries)) {
      errors.push(`${group.label}/${gameDir}: missing or unreadable ${tracePath}`)
      continue
    }
    if (trace.planId !== group.plan.planId) {
      errors.push(`${group.label}/${gameDir}: trace planId ${trace.planId} does not match audited plan ${group.plan.planId}`)
      continue
    }
    const steps: TemporalTelemetryStep[] = trace.entries.map((entry) => {
      const id = `${gameDir}:${entry.seq}`
      const scriptEvents: TemporalScriptEventRef[] = entry.script === undefined
        ? []
        : (entry.script.events ?? [{ step: entry.script.step, event: entry.script.event }])
          .map((script) => ({ event: script.event, step: script.step, intentId: entry.script!.intent }))
      return {
        seq: entry.seq,
        round: entry.round,
        phase: phaseOf(entry, pointByGameSeq.get(id)),
        matchedBranches: staticByGameSeq.get(id) ?? [],
        firedBranchId: traceRuleKey(entry),
        ...(entry.intent !== undefined ? {
          intentId: entry.intent.id,
          intentTransition: entry.intent.transition,
        } : {}),
        scriptEvents,
      }
    })
    games.push({
      gameId: `${group.label}/${gameDir}`,
      runId: group.label,
      planId: group.plan.planId,
      opponent: group.label,
      outcome: outcomeOf(group, gameDir, trace),
      steps,
    })
  }
  return { games, errors }
}

/**
 * This loader performs no opponent discovery. Its groups must be the exact
 * training groups that passed the caller's E_r identity audit.
 */
export async function loadTemporalTelemetryGames(
  input: LoadTemporalTelemetryGamesInput,
): Promise<{ games: TemporalTelemetryGame[]; errors: string[] }> {
  const games: TemporalTelemetryGame[] = []
  const errors: string[] = []
  for (const group of input.groups) {
    const loaded = await loadGroup(group, input.side, input.gameData)
    games.push(...loaded.games)
    errors.push(...loaded.errors)
  }
  return { games, errors }
}
