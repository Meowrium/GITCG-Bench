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
