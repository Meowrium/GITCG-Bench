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

import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { Reaction } from "@gi-tcg/core/builder"
import { CURRENT_VERSION, deserializeGameStateLog, type GameData, type GameStateLogEntry } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import type { PlanTraceFile } from "../trace.js"
import {
  formatRoundEconomyCompactToken,
  isRoundEconomyPanelEnabled,
  summarizeRoundEconomyFromTraces,
} from "../cli/reflect-round-economy.js"

/**
 * Domain-agnostic mechanism event telemetry and route-signature aggregation for V3 evolution.
 * Zero deck, card, character, or reaction hardcoding.
 */

export interface V3GameCharacterSkillStats {
  readonly normal?: number
  readonly elemental?: number
  readonly burst?: number
  /** First round this character cast burst (1-based), or `null` if never cast. */
  readonly firstBurstRound?: number | null
}

export interface V3GameMechanismSample {
  /** 1 = win, 0.5 = draw, 0 = loss. */
  readonly outcome: 0 | 0.5 | 1
  readonly openerCharacterId: number | null
  /** Ordered first skill defIds or compact skill tags executed by the player. */
  readonly firstSkills: readonly string[]
  readonly firstSwitchTarget: number | null
  /** Map of character defId (stringified) -> per-game skill counts & first burst round. */
  readonly characterSkills: Readonly<Record<string, V3GameCharacterSkillStats>>
  /** Map of status/summon defId (stringified) -> active round count in this game. */
  readonly statusActiveRounds: Readonly<Record<string, number>>
  /** List of canonical status-pair keys (e.g. `"111041+114053"`) observed coexisting in this game. */
  readonly statusPairCoexistence: readonly string[]
  /** Map of reaction name -> trigger count in this game. */
  readonly reactions: Readonly<Record<string, number>>
  /** Optional damage dealt in the two actions immediately after the first switch. */
  readonly postSwitchTwoActionDamage?: number
}

export interface V3CharacterMechanismSummary {
  readonly characterId: string
  readonly burstCastRate: number
  readonly castGames: number
  readonly neverCastGames: number
  readonly meanFirstBurstRound: number | null
  readonly skillCallsPerGame: {
    readonly normal: number
    readonly elemental: number
    readonly burst: number
  }
}

export interface V3StatusMechanismSummary {
  readonly statusId: string
  readonly activeRoundsPerGame: number
  readonly gameCoverageRate: number
  readonly gamesActive: number
}

export interface V3StatusPairSummary {
  readonly pair: string
  readonly coexistenceRate: number
  readonly gamesCoexisting: number
}

export interface V3ReactionMechanismSummary {
  readonly reaction: string
  readonly triggersPerGame: number
  readonly gameCoverageRate: number
  readonly gamesTriggered: number
}

export interface V3RouteBreakdownEntry {
  readonly routeSignature: string
  readonly games: number
  /** `null` when `games < lowFrequencyThreshold` (low-frequency routes report counts only). */
  readonly winRate: number | null
}

export interface V3MechanismTelemetrySummary {
  readonly games: number
  readonly wins: number
  readonly winRate: number
  readonly characters: readonly V3CharacterMechanismSummary[]
  readonly statuses: readonly V3StatusMechanismSummary[]
  readonly zeroTriggerStatuses: readonly string[]
  readonly topStatusPairs: readonly V3StatusPairSummary[]
  readonly reactions: readonly V3ReactionMechanismSummary[]
  readonly routes: readonly V3RouteBreakdownEntry[]
  readonly meanPostSwitchTwoActionDamage: number | null
  readonly postSwitchMeasuredGames: number
}

/** Deterministic domain-agnostic behavioral route signature. */
export function routeSignatureOf(sample: Pick<V3GameMechanismSample, "openerCharacterId" | "firstSkills" | "firstSwitchTarget">): string {
  const open = sample.openerCharacterId === null ? "none" : String(sample.openerCharacterId)
  const sw = sample.firstSwitchTarget === null ? "none" : String(sample.firstSwitchTarget)
  const seq = sample.firstSkills.slice(0, 3).map((s) => s.trim()).filter(Boolean)
  return `open=${open}|sw=${sw}|seq=${seq.length > 0 ? seq.join(",") : "none"}`
}

export function aggregateV3MechanismTelemetry(
  samples: readonly V3GameMechanismSample[],
  options: {
    readonly knownCharacters?: readonly number[]
    readonly knownStatuses?: readonly number[]
    readonly lowFrequencyThreshold?: number
    readonly maxPairs?: number
  } = {},
): V3MechanismTelemetrySummary {
  const games = samples.length
  const lowFreq = Math.max(1, options.lowFrequencyThreshold ?? 3)
  const maxPairs = Math.max(1, options.maxPairs ?? 3)
  if (games === 0) {
    return {
      games: 0,
      wins: 0,
      winRate: 0,
      characters: (options.knownCharacters ?? []).map((id) => ({
        characterId: String(id),
        burstCastRate: 0,
        castGames: 0,
        neverCastGames: 0,
        meanFirstBurstRound: null,
        skillCallsPerGame: { normal: 0, elemental: 0, burst: 0 },
      })),
      statuses: [],
      zeroTriggerStatuses: (options.knownStatuses ?? []).map(String),
      topStatusPairs: [],
      reactions: [],
      routes: [],
      meanPostSwitchTwoActionDamage: null,
      postSwitchMeasuredGames: 0,
    }
  }

  let wins = 0
  let postSwitchSum = 0
  let postSwitchGames = 0
  const charIds = new Set<string>((options.knownCharacters ?? []).map(String))
  const statusIds = new Set<string>((options.knownStatuses ?? []).map(String))
  const reactionKeys = new Set<string>()
  const pairCounts = new Map<string, number>()
  const routeMap = new Map<string, { games: number; wins: number }>()

  for (const s of samples) {
    if (s.outcome === 1) wins += 1
    if (typeof s.postSwitchTwoActionDamage === "number" && Number.isFinite(s.postSwitchTwoActionDamage)) {
      postSwitchSum += s.postSwitchTwoActionDamage
      postSwitchGames += 1
    }
    for (const k of Object.keys(s.characterSkills)) charIds.add(k)
    for (const k of Object.keys(s.statusActiveRounds)) statusIds.add(k)
    for (const k of Object.keys(s.reactions)) reactionKeys.add(k)
    for (const pair of new Set(s.statusPairCoexistence)) {
      pairCounts.set(pair, (pairCounts.get(pair) ?? 0) + 1)
    }
    const sig = routeSignatureOf(s)
    const entry = routeMap.get(sig) ?? { games: 0, wins: 0 }
    entry.games += 1
    if (s.outcome === 1) entry.wins += 1
    routeMap.set(sig, entry)
  }

  const characters: V3CharacterMechanismSummary[] = [...charIds].sort().map((characterId) => {
    let normal = 0
    let elemental = 0
    let burst = 0
    let castGames = 0
    let roundSum = 0
    let roundCount = 0
    for (const s of samples) {
      const st = s.characterSkills[characterId]
      if (!st) continue
      normal += st.normal ?? 0
      elemental += st.elemental ?? 0
      burst += st.burst ?? 0
      const didBurst = (st.burst ?? 0) > 0 || (typeof st.firstBurstRound === "number" && st.firstBurstRound > 0)
      if (didBurst) {
        castGames += 1
        if (typeof st.firstBurstRound === "number" && Number.isFinite(st.firstBurstRound) && st.firstBurstRound > 0) {
          roundSum += st.firstBurstRound
          roundCount += 1
        }
      }
    }
    return {
      characterId,
      burstCastRate: castGames / games,
      castGames,
      neverCastGames: games - castGames,
      meanFirstBurstRound: roundCount > 0 ? roundSum / roundCount : null,
      skillCallsPerGame: {
        normal: normal / games,
        elemental: elemental / games,
        burst: burst / games,
      },
    }
  })

  const statuses: V3StatusMechanismSummary[] = []
  const zeroTriggerStatuses: string[] = []
  for (const statusId of [...statusIds].sort()) {
    let roundsSum = 0
    let gamesActive = 0
    for (const s of samples) {
      const r = s.statusActiveRounds[statusId] ?? 0
      if (r > 0) {
        roundsSum += r
        gamesActive += 1
      }
    }
    if (gamesActive === 0) zeroTriggerStatuses.push(statusId)
    statuses.push({
      statusId,
      activeRoundsPerGame: roundsSum / games,
      gameCoverageRate: gamesActive / games,
      gamesActive,
    })
  }

  const topStatusPairs: V3StatusPairSummary[] = [...pairCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxPairs)
    .map(([pair, gamesCoexisting]) => ({
      pair,
      coexistenceRate: gamesCoexisting / games,
      gamesCoexisting,
    }))

  const reactions: V3ReactionMechanismSummary[] = [...reactionKeys].sort().map((reaction) => {
    let triggersSum = 0
    let gamesTriggered = 0
    for (const s of samples) {
      const c = s.reactions[reaction] ?? 0
      if (c > 0) {
        triggersSum += c
        gamesTriggered += 1
      }
    }
    return {
      reaction,
      triggersPerGame: triggersSum / games,
      gameCoverageRate: gamesTriggered / games,
      gamesTriggered,
    }
  })

  const routes: V3RouteBreakdownEntry[] = [...routeMap.entries()]
    .sort((a, b) => b[1].games - a[1].games || a[0].localeCompare(b[0]))
    .map(([routeSignature, stats]) => ({
      routeSignature,
      games: stats.games,
      winRate: stats.games < lowFreq ? null : stats.wins / stats.games,
    }))

  return {
    games,
    wins,
    winRate: wins / games,
    characters,
    statuses,
    zeroTriggerStatuses,
    topStatusPairs,
    reactions,
    routes,
    meanPostSwitchTwoActionDamage: postSwitchGames > 0 ? postSwitchSum / postSwitchGames : null,
    postSwitchMeasuredGames: postSwitchGames,
  }
}

function sanitizePublicToken(raw: string): string {
  return raw
    .replace(/\bheldout\b|\brating\b|\bH_\d+\b|\bV_\d+\b/gi, "[redacted]")
    .replace(/<thinking>|<\/thinking>|思考过程|思维过程|内心独白|让我想想|我来想想|chain[\s-]*of[\s-]*thought|\blet me think\b|\bstep[\s-]*by[\s-]*step reasoning\b/gi, "[redacted]")
    .replace(/[A-Za-z]:[\\/][^\s;,]+|\/[^\s;,]+/g, "[path]")
    .replace(/\s+/g, " ")
    .trim()
}

/** Compact single-line public summary guaranteed free of V/H tokens, CoT markers, and host paths. */
export function formatV3MechanismSummaryLine(
  summary: V3MechanismTelemetrySummary,
  options: { readonly maxChars?: number } = {},
): string {
  const maxChars = Math.max(64, options.maxChars ?? 360)
  const parts: string[] = [`g=${summary.games}`]
  if (summary.characters.length > 0) {
    const cPart = summary.characters
      .filter((c) => c.castGames > 0 || c.skillCallsPerGame.elemental > 0 || c.skillCallsPerGame.normal > 0)
      .slice(0, 3)
      .map((c) => {
        const q = `${Math.round(c.burstCastRate * 100)}%`
        const r = c.meanFirstBurstRound === null ? "-" : `R${c.meanFirstBurstRound.toFixed(1)}`
        return `c${c.characterId}:Q=${q}@${r}`
      })
      .join(",")
    if (cPart) parts.push(cPart)
  }
  if (summary.statuses.length > 0) {
    const sPart = summary.statuses
      .filter((st) => st.gamesActive > 0)
      .sort((a, b) => b.activeRoundsPerGame - a.activeRoundsPerGame)
      .slice(0, 3)
      .map((st) => `s${st.statusId}:${st.activeRoundsPerGame.toFixed(2)}r`)
      .join(",")
    if (sPart) parts.push(sPart)
  }
  if (summary.zeroTriggerStatuses.length > 0) {
    parts.push(`zero=${summary.zeroTriggerStatuses.slice(0, 4).join(",")}`)
  }
  if (summary.topStatusPairs.length > 0) {
    const pPart = summary.topStatusPairs
      .slice(0, 2)
      .map((p) => `${p.pair}:${Math.round(p.coexistenceRate * 100)}%`)
      .join(",")
    parts.push(`co=${pPart}`)
  }
  if (summary.reactions.length > 0) {
    const rPart = [...summary.reactions]
      .sort((a, b) => b.triggersPerGame - a.triggersPerGame)
      .slice(0, 3)
      .map((r) => `${r.reaction}:${r.triggersPerGame.toFixed(2)}`)
      .join(",")
    parts.push(`rx=${rPart}`)
  }
  if (summary.meanPostSwitchTwoActionDamage !== null) {
    parts.push(`swDmg=${summary.meanPostSwitchTwoActionDamage.toFixed(2)}(n=${summary.postSwitchMeasuredGames})`)
  }
  const line = sanitizePublicToken(parts.join(" "))
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 3)}...`
}

const REACTION_NAME_BY_CODE = new Map<number, string>(
  Object.entries(Reaction)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([name, code]) => [code, name]),
)

/**
 * Extract a domain-agnostic `V3GameMechanismSample` from deserialized `GameStateLogEntry[]`.
 * Observes only `side`'s own active character, statuses/summons, own-character skills,
 * and own-triggered reactions — zero deck/card/character hardcoding.
 */
export function extractV3GameMechanismSampleFromStateLog(
  entries: readonly GameStateLogEntry[],
  side: 0 | 1,
  outcome: 0 | 0.5 | 1,
): V3GameMechanismSample {
  let openerCharacterId: number | null = null
  let firstSwitchTarget: number | null = null
  const firstSkills: string[] = []
  const charStats = new Map<string, { normal: number; elemental: number; burst: number; firstBurstRound: number | null }>()
  const statusRounds = new Map<string, Set<number>>()
  const pairSet = new Set<string>()
  const reactions: Record<string, number> = {}

  for (const entry of entries) {
    const player = entry.state.players[side]
    if (!player) continue
    const round = entry.state.roundNumber

    if (player.activeCharacterId !== null && player.activeCharacterId !== undefined) {
      const activeChar = player.characters.find((c) => c.id === player.activeCharacterId)
      const activeDefId = activeChar?.definition.id
      if (typeof activeDefId === "number") {
        if (openerCharacterId === null) openerCharacterId = activeDefId
        else if (firstSwitchTarget === null && activeDefId !== openerCharacterId) firstSwitchTarget = activeDefId
      }
    }

    const activeStatusIds = new Set<number>()
    for (const status of player.combatStatuses) {
      const defId = status.definition.id
      if (typeof defId !== "number") continue
      activeStatusIds.add(defId)
      const key = String(defId)
      let set = statusRounds.get(key)
      if (!set) {
        set = new Set<number>()
        statusRounds.set(key, set)
      }
      set.add(round)
    }
    for (const summon of player.summons) {
      const defId = summon.definition.id
      if (typeof defId !== "number") continue
      activeStatusIds.add(defId)
      const key = String(defId)
      let set = statusRounds.get(key)
      if (!set) {
        set = new Set<number>()
        statusRounds.set(key, set)
      }
      set.add(round)
    }
    if (activeStatusIds.size >= 2) {
      const sorted = [...activeStatusIds].sort((a, b) => a - b)
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 1; j < sorted.length; j++) {
          pairSet.add(`${sorted[i]}+${sorted[j]}`)
        }
      }
    }

    if (entry.mutations) {
      const ownCharIds = new Set(player.characters.map((c) => c.id))
      for (const m of entry.mutations) {
        if (m.type === "pushRoundSkillLog" && ownCharIds.has(m.caller.id)) {
          const charKey = String(m.caller.definition.id)
          const skillId = m.skillId
          if (firstSkills.length < 3) firstSkills.push(String(skillId))
          let stat = charStats.get(charKey)
          if (!stat) {
            stat = { normal: 0, elemental: 0, burst: 0, firstBurstRound: null }
            charStats.set(charKey, stat)
          }
          const skillDef = m.caller.definition.skills.find((s) => s.id === skillId)
          const skillType = skillDef?.skillType
          if (skillType === "normal") stat.normal += 1
          else if (skillType === "elemental") stat.elemental += 1
          else if (skillType === "burst") {
            stat.burst += 1
            stat.firstBurstRound = stat.firstBurstRound === null ? round : Math.min(stat.firstBurstRound, round)
          }
        } else if (m.type === "pushPhaseReactionLog" && m.reactionEvent.viaWho === side) {
          const name = REACTION_NAME_BY_CODE.get(m.reactionEvent.type) ?? String(m.reactionEvent.type)
          reactions[name] = (reactions[name] ?? 0) + 1
        }
      }
    }
  }

  const characterSkills: Record<string, V3GameCharacterSkillStats> = {}
  for (const [charId, stat] of charStats.entries()) {
    characterSkills[charId] = {
      normal: stat.normal,
      elemental: stat.elemental,
      burst: stat.burst,
      firstBurstRound: stat.firstBurstRound,
    }
  }
  const statusActiveRounds: Record<string, number> = {}
  for (const [statusId, rounds] of statusRounds.entries()) {
    statusActiveRounds[statusId] = rounds.size
  }

  return {
    outcome,
    openerCharacterId,
    firstSkills,
    firstSwitchTarget,
    characterSkills,
    statusActiveRounds,
    statusPairCoexistence: [...pairSet].sort(),
    reactions,
  }
}

/**
 * Summarize domain-agnostic mechanism telemetry across evaluated run directories.
 * Unreadable/missing game dirs are skipped; returns `null` when no valid samples exist.
 */
export async function summarizeV3RunDirsMechanismTelemetry(
  runDirs: readonly string[],
  gameData?: GameData,
): Promise<{ readonly routeSignature: string; readonly mechanismSummary: string } | null> {
  const includeEconomy = isRoundEconomyPanelEnabled()
  const samples: V3GameMechanismSample[] = []
  const traces: PlanTraceFile[] = []
  let lastData: GameData | undefined = gameData
  for (const runDir of runDirs) {
    let entries: string[]
    try {
      entries = (await readdir(runDir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && d.name.startsWith("game-"))
        .map((d) => d.name)
        .sort()
    } catch {
      continue
    }
    for (const gameName of entries) {
      const gameDir = join(runDir, gameName)
      try {
        const traceRaw = JSON.parse(await readFile(join(gameDir, "plan_trace.json"), "utf8")) as PlanTraceFile & {
          side?: unknown
          summary?: { result?: unknown }
        }
        const side: 0 | 1 | null = traceRaw.side === 0 || traceRaw.side === 1 ? traceRaw.side : null
        const result = traceRaw.summary?.result
        const outcome: 0 | 0.5 | 1 | null = result === "win" ? 1 : result === "loss" ? 0 : result === "draw" ? 0.5 : null
        if (side === null || outcome === null) continue
        const logRaw = JSON.parse(await readFile(join(gameDir, "game_state_log.json"), "utf8")) as { gv?: string }
        const data = gameData ?? getData((logRaw.gv ?? CURRENT_VERSION) as Parameters<typeof getData>[0])
        lastData = data
        const logEntries = deserializeGameStateLog(
          data,
          logRaw as Parameters<typeof deserializeGameStateLog>[1],
        )
        samples.push(extractV3GameMechanismSampleFromStateLog(logEntries, side, outcome))
        if (includeEconomy && Array.isArray(traceRaw.entries)) traces.push(traceRaw)
      } catch {
        // Skip unreadable or incomplete game directory
      }
    }
  }
  if (samples.length === 0) return null
  const agg = aggregateV3MechanismTelemetry(samples)
  let mechanismSummary = formatV3MechanismSummaryLine(agg)
  if (includeEconomy && traces.length > 0) {
    const token = formatRoundEconomyCompactToken(summarizeRoundEconomyFromTraces(traces, lastData))
    const combined = sanitizePublicToken(`${mechanismSummary} ${token}`).replace(/\//g, "-")
    mechanismSummary = combined.length <= 640 ? combined : `${combined.slice(0, 637)}...`
  }
  return {
    routeSignature: agg.routes[0]?.routeSignature ?? "open=none|sw=none|seq=none",
    mechanismSummary,
  }
}
