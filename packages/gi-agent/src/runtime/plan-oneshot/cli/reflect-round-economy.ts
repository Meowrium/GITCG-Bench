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
 * Opt-in round-by-round dice economy & R2+ execution diagnostic panel.
 *
 * Strictly gated by `GI_V3_ROUND_ECONOMY_PANEL=1` (or `--round-economy-panel`).
 * Reads ONLY own-side `plan_trace[.side1].json` from audited `E_r` training dirs:
 * zero oracle, zero hidden opponent state, zero V/H pool access.
 */

import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { GameData } from "@gi-tcg/core"
import { ELEMENT_NAMES, elementOfCharacterDefId } from "../fields.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import { traceFileNameOf } from "./chain-stats-io.js"

export const ROUND_ECONOMY_PANEL_ENV = "GI_V3_ROUND_ECONOMY_PANEL" as const
export const ROUND_ECONOMY_GUIDANCE_ENV = "GI_V3_ROUND_ECONOMY_GUIDANCE" as const

export const ROUND_ECONOMY_BUCKETS = ["R1", "R2", "R3", "R4+"] as const
export type RoundEconomyBucket = (typeof ROUND_ECONOMY_BUCKETS)[number]

export type EconomySkillKind = "normal" | "elemental" | "burst"

export interface RoundEconomyBucketStats {
  readonly bucket: RoundEconomyBucket | "Total"
  readonly skillCalls: {
    readonly total: number
    readonly normal: number
    readonly elemental: number
    readonly burst: number
  }
  readonly previewDamage: number
  readonly diceSpent: {
    readonly skill: number
    readonly card: number
    readonly switchActive: number
  }
  readonly cardPlays: number
  readonly switchCount: number
  readonly tuneCount: number
  readonly declareEnds: number
  readonly endLeftDice: number | null
  readonly highWasteEndRate: number | null
  readonly topSkills: ReadonlyArray<{ readonly skillDefId: number; readonly count: number }>
}

export interface RoundPreSkillCardSummary {
  readonly preSkillCardsPerGame: number
  readonly preSkillDicePerGame: number
  readonly topRules: ReadonlyArray<{ readonly ruleKey: string; readonly cardDefId: number | null; readonly count: number }>
}

export interface EconomyLeakExample {
  readonly round: number
  readonly skillDefId: number
  readonly ruleKey: string
  readonly count: number
}

export interface CharacterBurstTiming {
  readonly characterId: number
  readonly burstByR2Rate: number
  readonly burstAnyRate: number
  readonly burstGames: number
  readonly meanFirstBurstRound: number | null
}

export interface RoundEconomySummary {
  readonly games: number
  readonly buckets: Readonly<Record<RoundEconomyBucket, RoundEconomyBucketStats>>
  readonly totalPerGame: RoundEconomyBucketStats
  readonly preSkillCards: {
    readonly R1: RoundPreSkillCardSummary
    readonly R2: RoundPreSkillCardSummary
  }
  readonly fullEnergyNonBurst: {
    readonly total: number
    readonly r2Plus: number
    readonly meanDice: number | null
    readonly meanMatchingDice: number | null
    readonly topExamples: readonly EconomyLeakExample[]
  }
  readonly normalWhileEBlocked: {
    readonly total: number
    readonly topExamples: readonly EconomyLeakExample[]
  }
  readonly burstTiming: readonly CharacterBurstTiming[]
}

export interface RoundEconomyGroupReading {
  readonly label: string
  readonly dir: string
  readonly summary: RoundEconomySummary | null
  readonly skippedTraces: number
}

interface TraceDecisionViewChar {
  defId?: number
  hp?: number
  energy?: number
  maxEnergy?: number
}

interface TraceDecisionViewLike {
  dice?: unknown
  hand?: unknown
  self?: unknown
}

export function isRoundEconomyPanelEnabled(flag?: boolean): boolean {
  return flag === true || process.env[ROUND_ECONOMY_PANEL_ENV] === "1"
}

export function isRoundEconomyGuidanceEnabled(flag?: boolean): boolean {
  return flag === true || process.env[ROUND_ECONOMY_GUIDANCE_ENV] === "1"
}

function bucketOfRound(round: number): RoundEconomyBucket {
  if (round <= 1) return "R1"
  if (round === 2) return "R2"
  if (round === 3) return "R3"
  return "R4+"
}

function formatMatchedRuleKey(entry: PlanTraceEntry): string {
  const mr = entry.matchedRule
  if (!mr) return entry.fallbackUsed ? "fallback" : "unmatched"
  if (mr.layer === "intent" && mr.intentId) return `intent:${mr.intentId}:${mr.priority}`
  return `${mr.scope}:${mr.priority}`
}

function diceListOf(dv: TraceDecisionViewLike | undefined): string[] {
  if (!dv || !Array.isArray(dv.dice)) return []
  return dv.dice.filter((d): d is string => typeof d === "string")
}

function handCountOf(dv: TraceDecisionViewLike | undefined): number {
  if (!dv || !Array.isArray(dv.hand)) return 0
  return dv.hand.length
}

function selfCharsOf(dv: TraceDecisionViewLike | undefined): TraceDecisionViewChar[] {
  if (!dv || !Array.isArray(dv.self)) return []
  return dv.self.filter((c): c is TraceDecisionViewChar => c !== null && typeof c === "object")
}

function diceSpentOf(chosen: NonNullable<PlanTraceEntry["chosen"]>): number {
  if (typeof chosen.diceSpent === "number" && Number.isFinite(chosen.diceSpent)) return Math.max(0, chosen.diceSpent)
  if (typeof chosen.costSum === "number" && Number.isFinite(chosen.costSum)) return Math.max(0, chosen.costSum)
  return 0
}

function countMatchingDice(dice: readonly string[], element: string | undefined): number {
  if (!element) return dice.filter((d) => d === "omni").length
  let n = 0
  for (const d of dice) {
    if (d === element || d === "omni") n += 1
  }
  return n
}

interface LookupTables {
  skillTypeByDefId: Map<number, EconomySkillKind>
  skillOwnerByDefId: Map<number, number>
  elementByCharId: Map<number, string>
  maxEnergyByCharId: Map<number, number>
}

function buildLookupTables(gameData: GameData | undefined): LookupTables {
  const skillTypeByDefId = new Map<number, EconomySkillKind>()
  const skillOwnerByDefId = new Map<number, number>()
  const elementByCharId = new Map<number, string>()
  const maxEnergyByCharId = new Map<number, number>()

  if (gameData) {
    for (const [charId, chDef] of gameData.characters.entries()) {
      const elTag = (chDef.tags as readonly string[] | undefined)?.find((t) =>
        (ELEMENT_NAMES as readonly string[]).includes(t),
      )
      const elName = elTag ?? elementOfCharacterDefId(charId)
      if (elName) elementByCharId.set(charId, elName)
      const maxE = chDef.varConfigs?.maxEnergy?.initialValue
      if (typeof maxE === "number" && Number.isFinite(maxE) && maxE > 0) {
        maxEnergyByCharId.set(charId, maxE)
      }
      for (const sk of chDef.skills ?? []) {
        skillOwnerByDefId.set(sk.id, charId)
        if (sk.skillType === "normal" || sk.skillType === "elemental" || sk.skillType === "burst") {
          skillTypeByDefId.set(sk.id, sk.skillType)
        }
      }
    }
  }

  return { skillTypeByDefId, skillOwnerByDefId, elementByCharId, maxEnergyByCharId }
}

interface BucketAcc {
  skillTotal: number
  skillNormal: number
  skillElemental: number
  skillBurst: number
  previewDamage: number
  diceSkill: number
  diceCard: number
  diceSwitch: number
  cardPlays: number
  switchCount: number
  tuneCount: number
  declareEnds: number
  endLeftDiceSum: number
  highWasteEnds: number
  skillCounts: Map<number, number>
}

function emptyBucketAcc(): BucketAcc {
  return {
    skillTotal: 0,
    skillNormal: 0,
    skillElemental: 0,
    skillBurst: 0,
    previewDamage: 0,
    diceSkill: 0,
    diceCard: 0,
    diceSwitch: 0,
    cardPlays: 0,
    switchCount: 0,
    tuneCount: 0,
    declareEnds: 0,
    endLeftDiceSum: 0,
    highWasteEnds: 0,
    skillCounts: new Map(),
  }
}

function addToAcc(dst: BucketAcc, src: BucketAcc): void {
  dst.skillTotal += src.skillTotal
  dst.skillNormal += src.skillNormal
  dst.skillElemental += src.skillElemental
  dst.skillBurst += src.skillBurst
  dst.previewDamage += src.previewDamage
  dst.diceSkill += src.diceSkill
  dst.diceCard += src.diceCard
  dst.diceSwitch += src.diceSwitch
  dst.cardPlays += src.cardPlays
  dst.switchCount += src.switchCount
  dst.tuneCount += src.tuneCount
  dst.declareEnds += src.declareEnds
  dst.endLeftDiceSum += src.endLeftDiceSum
  dst.highWasteEnds += src.highWasteEnds
  for (const [sid, n] of src.skillCounts.entries()) {
    dst.skillCounts.set(sid, (dst.skillCounts.get(sid) ?? 0) + n)
  }
}

function finalizeBucket(bucket: RoundEconomyBucket | "Total", acc: BucketAcc, games: number): RoundEconomyBucketStats {
  const denom = Math.max(1, games)
  const topSkills = [...acc.skillCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, 3)
    .map(([skillDefId, count]) => ({ skillDefId, count }))
  return {
    bucket,
    skillCalls: {
      total: acc.skillTotal / denom,
      normal: acc.skillNormal / denom,
      elemental: acc.skillElemental / denom,
      burst: acc.skillBurst / denom,
    },
    previewDamage: acc.previewDamage / denom,
    diceSpent: {
      skill: acc.diceSkill / denom,
      card: acc.diceCard / denom,
      switchActive: acc.diceSwitch / denom,
    },
    cardPlays: acc.cardPlays / denom,
    switchCount: acc.switchCount / denom,
    tuneCount: acc.tuneCount / denom,
    declareEnds: acc.declareEnds,
    endLeftDice: acc.declareEnds > 0 ? acc.endLeftDiceSum / acc.declareEnds : null,
    highWasteEndRate: acc.declareEnds > 0 ? acc.highWasteEnds / acc.declareEnds : null,
    topSkills,
  }
}

function sortLeakExamples(map: Map<string, EconomyLeakExample>, limit = 3): EconomyLeakExample[] {
  return [...map.values()]
    .sort((a, b) => b.count - a.count || a.round - b.round || a.skillDefId - b.skillDefId)
    .slice(0, limit)
}

export function summarizeRoundEconomyFromTraces(
  traces: readonly PlanTraceFile[],
  gameData?: GameData,
): RoundEconomySummary {
  const games = traces.length
  const tables = buildLookupTables(gameData)
  const bucketAccs: Record<RoundEconomyBucket, BucketAcc> = {
    R1: emptyBucketAcc(),
    R2: emptyBucketAcc(),
    R3: emptyBucketAcc(),
    "R4+": emptyBucketAcc(),
  }

  const preSkill = {
    R1: { cards: 0, dice: 0, rules: new Map<string, { ruleKey: string; cardDefId: number | null; count: number }>() },
    R2: { cards: 0, dice: 0, rules: new Map<string, { ruleKey: string; cardDefId: number | null; count: number }>() },
  }

  let fullETotal = 0
  let fullER2Plus = 0
  let fullEDiceSum = 0
  let fullEMatchSum = 0
  const fullEMap = new Map<string, { round: number; skillDefId: number; ruleKey: string; count: number }>()

  let normBlockedTotal = 0
  const normBlockedMap = new Map<string, { round: number; skillDefId: number; ruleKey: string; count: number }>()

  const charSeen = new Set<number>()
  const charBurstByR2 = new Map<number, number>()
  const charBurstAny = new Map<number, number>()
  const charFirstBurstRoundSum = new Map<number, number>()

  for (const trace of traces) {
    const entries = Array.isArray(trace.entries) ? trace.entries : []
    const skillSeenRound = new Set<number>()
    const firstBurstThisGame = new Map<number, number>()

    for (const entry of entries) {
      const round = typeof entry.round === "number" ? entry.round : 0
      const chosen = entry.chosen
      if (!chosen || round < 1) continue
      const ac = chosen.actionCase
      if (ac === "rerollDice" || ac === "switchHands" || ac === "chooseActive") continue

      const dv = entry.decisionView as TraceDecisionViewLike | undefined
      const selfChars = selfCharsOf(dv)
      for (const sc of selfChars) {
        if (typeof sc.defId === "number") charSeen.add(sc.defId)
      }

      const acc = bucketAccs[bucketOfRound(round)]
      const spent = diceSpentOf(chosen)

      if (ac === "playCard") {
        acc.cardPlays += 1
        acc.diceCard += spent
        if ((round === 1 || round === 2) && !skillSeenRound.has(round)) {
          const target = round === 1 ? preSkill.R1 : preSkill.R2
          target.cards += 1
          target.dice += spent
          const ruleKey = formatMatchedRuleKey(entry)
          const cardDefId = typeof chosen.cardDefId === "number" ? chosen.cardDefId : null
          const k = `${ruleKey}|${cardDefId ?? "none"}`
          const prev = target.rules.get(k)
          if (prev) prev.count += 1
          else target.rules.set(k, { ruleKey, cardDefId, count: 1 })
        }
      } else if (ac === "switchActive") {
        acc.switchCount += 1
        acc.diceSwitch += spent
      } else if (ac === "elementalTuning") {
        acc.tuneCount += 1
      } else if (ac === "declareEnd") {
        acc.declareEnds += 1
        const left = diceListOf(dv).length
        acc.endLeftDiceSum += left
        if (left >= 3) acc.highWasteEnds += 1
      } else if (ac === "useSkill") {
        skillSeenRound.add(round)
        acc.skillTotal += 1
        acc.diceSkill += spent
        if (typeof chosen.previewDamage === "number" && Number.isFinite(chosen.previewDamage)) {
          acc.previewDamage += chosen.previewDamage
        }
        const skillDefId = typeof chosen.skillDefId === "number" ? chosen.skillDefId : 0
        if (skillDefId > 0) {
          acc.skillCounts.set(skillDefId, (acc.skillCounts.get(skillDefId) ?? 0) + 1)
        }
        const skKind = skillDefId > 0 ? tables.skillTypeByDefId.get(skillDefId) : undefined
        const ownerId = skillDefId > 0
          ? (tables.skillOwnerByDefId.get(skillDefId) ?? Math.floor(skillDefId / 10))
          : 0
        if (ownerId > 0) charSeen.add(ownerId)

        if (skKind === "normal") acc.skillNormal += 1
        else if (skKind === "elemental") acc.skillElemental += 1
        else if (skKind === "burst") {
          acc.skillBurst += 1
          if (ownerId > 0 && !firstBurstThisGame.has(ownerId)) {
            firstBurstThisGame.set(ownerId, round)
          }
        }

        const dice = diceListOf(dv)
        const handCount = handCountOf(dv)
        const actor = selfChars.find((c) => c.defId === ownerId)
        const actorElement = tables.elementByCharId.get(ownerId) ?? elementOfCharacterDefId(ownerId)
        const matchingDice = countMatchingDice(dice, actorElement)
        const maxE = typeof actor?.maxEnergy === "number" && actor.maxEnergy > 0
          ? actor.maxEnergy
          : (tables.maxEnergyByCharId.get(ownerId) ?? 0)
        const curE = typeof actor?.energy === "number" ? actor.energy : -1
        const ruleKey = formatMatchedRuleKey(entry)

        // Leakage 1: full energy active character cast a non-burst skill.
        if (skKind !== undefined && skKind !== "burst" && maxE > 0 && curE >= maxE) {
          fullETotal += 1
          if (round >= 2) fullER2Plus += 1
          fullEDiceSum += dice.length
          fullEMatchSum += matchingDice
          const k = `${round}|${skillDefId}|${ruleKey}`
          const prev = fullEMap.get(k)
          if (prev) prev.count += 1
          else fullEMap.set(k, { round, skillDefId, ruleKey, count: 1 })
        }

        // Leakage 2: normal attack fired while holding >=3 dice and >=1 hand card, with <3 matching dice.
        if (skKind === "normal" && dice.length >= 3 && handCount >= 1 && matchingDice < 3) {
          normBlockedTotal += 1
          const k = `${round}|${skillDefId}|${ruleKey}`
          const prev = normBlockedMap.get(k)
          if (prev) prev.count += 1
          else normBlockedMap.set(k, { round, skillDefId, ruleKey, count: 1 })
        }
      }
    }

    for (const [cid, firstRound] of firstBurstThisGame.entries()) {
      charBurstAny.set(cid, (charBurstAny.get(cid) ?? 0) + 1)
      charFirstBurstRoundSum.set(cid, (charFirstBurstRoundSum.get(cid) ?? 0) + firstRound)
      if (firstRound <= 2) charBurstByR2.set(cid, (charBurstByR2.get(cid) ?? 0) + 1)
    }
  }

  const totalAcc = emptyBucketAcc()
  const buckets = {} as Record<RoundEconomyBucket, RoundEconomyBucketStats>
  for (const b of ROUND_ECONOMY_BUCKETS) {
    addToAcc(totalAcc, bucketAccs[b])
    buckets[b] = finalizeBucket(b, bucketAccs[b], games)
  }

  const denom = Math.max(1, games)
  const formatPre = (x: typeof preSkill.R1): RoundPreSkillCardSummary => ({
    preSkillCardsPerGame: x.cards / denom,
    preSkillDicePerGame: x.dice / denom,
    topRules: [...x.rules.values()]
      .sort((a, b) => b.count - a.count || a.ruleKey.localeCompare(b.ruleKey))
      .slice(0, 3),
  })

  const burstTiming: CharacterBurstTiming[] = [...charSeen]
    .sort((a, b) => a - b)
    .map((characterId) => {
      const burstGames = charBurstAny.get(characterId) ?? 0
      const byR2 = charBurstByR2.get(characterId) ?? 0
      const roundSum = charFirstBurstRoundSum.get(characterId) ?? 0
      return {
        characterId,
        burstByR2Rate: games > 0 ? byR2 / games : 0,
        burstAnyRate: games > 0 ? burstGames / games : 0,
        burstGames,
        meanFirstBurstRound: burstGames > 0 ? roundSum / burstGames : null,
      }
    })

  return {
    games,
    buckets,
    totalPerGame: finalizeBucket("Total", totalAcc, games),
    preSkillCards: {
      R1: formatPre(preSkill.R1),
      R2: formatPre(preSkill.R2),
    },
    fullEnergyNonBurst: {
      total: fullETotal,
      r2Plus: fullER2Plus,
      meanDice: fullETotal > 0 ? fullEDiceSum / fullETotal : null,
      meanMatchingDice: fullETotal > 0 ? fullEMatchSum / fullETotal : null,
      topExamples: sortLeakExamples(fullEMap, 3),
    },
    normalWhileEBlocked: {
      total: normBlockedTotal,
      topExamples: sortLeakExamples(normBlockedMap, 3),
    },
    burstTiming,
  }
}

export async function loadRoundEconomyGroups(
  groups: ReadonlyArray<{ readonly label: string; readonly dir: string; readonly allowedGameDirs?: ReadonlySet<string> }>,
  side: 0 | 1,
  gameData?: GameData,
): Promise<RoundEconomyGroupReading[]> {
  const traceName = traceFileNameOf(side)
  const out: RoundEconomyGroupReading[] = []
  for (const group of groups) {
    let entries: string[]
    try {
      entries = (await readdir(group.dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && d.name.startsWith("game-"))
        .map((d) => d.name)
        .sort()
    } catch {
      out.push({ label: group.label, dir: group.dir, summary: null, skippedTraces: 0 })
      continue
    }
    const allowed = group.allowedGameDirs && group.allowedGameDirs.size > 0 ? group.allowedGameDirs : null
    const traces: PlanTraceFile[] = []
    let skipped = 0
    for (const gameDir of entries) {
      if (allowed && !allowed.has(gameDir)) continue
      try {
        const raw = await readFile(join(group.dir, gameDir, traceName), "utf8")
        const parsed = JSON.parse(raw) as PlanTraceFile
        if (!Array.isArray(parsed.entries)) {
          skipped += 1
          continue
        }
        traces.push(parsed)
      } catch {
        skipped += 1
      }
    }
    out.push({
      label: group.label,
      dir: group.dir,
      summary: traces.length > 0 ? summarizeRoundEconomyFromTraces(traces, gameData) : null,
      skippedTraces: skipped,
    })
  }
  return out
}

const f1 = (v: number | null): string => (v === null ? "n/a" : v.toFixed(1))
const f2 = (v: number | null): string => (v === null ? "n/a" : v.toFixed(2))
const pct = (v: number | null): string => (v === null ? "n/a" : `${Math.round(v * 100)}%`)

function fmtSkills(b: RoundEconomyBucketStats): string {
  return `${f2(b.skillCalls.total)} (N=${f2(b.skillCalls.normal)},E=${f2(b.skillCalls.elemental)},Q=${f2(b.skillCalls.burst)})`
}

function fmtLeakList(examples: readonly EconomyLeakExample[]): string {
  if (examples.length === 0) return "none"
  return examples.map((e) => `R${e.round}:${e.skillDefId} via ${e.ruleKey}(${e.count})`).join(", ")
}

function fmtPreSkill(label: string, pre: RoundPreSkillCardSummary): string {
  const rules = pre.topRules.length > 0
    ? pre.topRules.map((r) => `${r.ruleKey}${r.cardDefId !== null ? `:${r.cardDefId}` : ""}(${r.count})`).join(", ")
    : "none"
  return `${label}=${f2(pre.preSkillCardsPerGame)} cards / ${f2(pre.preSkillDicePerGame)} dice [${rules}]`
}

const HYGIENE_GUIDANCE_LINES = [
  "",
  "## Actionable dice & priority checks",
  "1. **Pre-skill card spend**: If R1/R2 pre-skill card spend > 0.5 dice, demote slow/delayed value cards (supports, draw spells, equipment without immediate same-turn kill/reaction payoff) below core `useSkill` and `elementalTuning` rules (end-of-round leftover-dice slots), keeping only 0-cost or immediate combo enablers ahead of skills.",
  "2. **Tuning before fallback normal attacks**: If `Normal-attack while <3 matching dice & hand>=1` > 0, place `elementalTuning` rules for every active character's element above generic `normal_attack` rules, and avoid over-broad `forbid_def_ids` lists that block tuning.",
  "3. **Burst-cost tuning**: If `Full-energy non-burst skills` > 0 with meanDice >= 3, add high-priority `elementalTuning` rules for full-energy active characters up to their burst's matching-element cost (e.g. 3 or 4 dice) above non-burst skills.",
  "4. **Conditional `opening.reroll` & mid-game switching**: If `opening.reroll` is a single static rule or `EndLeftDice >= 1.5`, replace it with conditional `opening.reroll` rules keyed on `round`, `self.active.defId`/`element`, and `energy >= maxEnergy`, and ensure explicit offensive `switchActive` rules cover mid-game transitions (not only R1 intents or lethal defense).",
]

export function formatRoundEconomyReflectSection(
  groups: readonly RoundEconomyGroupReading[],
  options: { readonly maxChars?: number; readonly includeGuidance?: boolean } = {},
): string {
  const includeGuidance = options.includeGuidance ?? isRoundEconomyGuidanceEnabled()
  const maxChars = Math.max(256, options.maxChars ?? (includeGuidance ? 3900 : 3200))
  const lines: string[] = [
    "# Round-by-round dice economy & R2+ execution (audited E_r traces only; no oracle or hidden opponent info)",
  ]
  const usable = groups.filter((g) => g.summary !== null)
  if (usable.length === 0) {
    lines.push("No readable own-side traces available for round-by-round dice economy.")
    return lines.join("\n").slice(0, maxChars)
  }

  for (const g of usable) {
    const s = g.summary!
    lines.push(`## ${g.label} (traces=${s.games}${g.skippedTraces > 0 ? `, skipped=${g.skippedTraces}` : ""})`)
    lines.push("| Stage | Skills (N,E,Q) | PreviewDmg | Dice sk/card/sw | Cards | Tunes | EndLeftDice (waste>=3%) |")
    lines.push("| --- | --- | ---: | --- | ---: | ---: | --- |")
    for (const b of [...ROUND_ECONOMY_BUCKETS.map((k) => s.buckets[k]), s.totalPerGame]) {
      const diceText = `${f2(b.diceSpent.skill)}/${f2(b.diceSpent.card)}/${f2(b.diceSpent.switchActive)}`
      const endText = `${f2(b.endLeftDice)} (${pct(b.highWasteEndRate)})`
      lines.push(`| ${b.bucket} | ${fmtSkills(b)} | ${f2(b.previewDamage)} | ${diceText} | ${f2(b.cardPlays)} | ${f2(b.tuneCount)} | ${endText} |`)
    }
    const r1Top = s.buckets.R1.topSkills.map((k) => `${k.skillDefId}(${k.count})`).join(",") || "none"
    const r2Top = s.buckets.R2.topSkills.map((k) => `${k.skillDefId}(${k.count})`).join(",") || "none"
    lines.push(`- R1/R2 top skills: R1=[${r1Top}] | R2=[${r2Top}]`)
    lines.push(`- Pre-skill card spend: ${fmtPreSkill("R1", s.preSkillCards.R1)}; ${fmtPreSkill("R2", s.preSkillCards.R2)}`)
    const fe = s.fullEnergyNonBurst
    lines.push(
      `- Full-energy non-burst skills: total=${fe.total} (R2+=${fe.r2Plus}), meanDice=${f2(fe.meanDice)}, meanMatch=${f2(fe.meanMatchingDice)} [${fmtLeakList(fe.topExamples)}]`,
    )
    const nb = s.normalWhileEBlocked
    lines.push(
      `- Normal-attack while <3 matching dice & hand>=1: total=${nb.total} [${fmtLeakList(nb.topExamples)}]`,
    )
    const burstText = s.burstTiming
      .map((c) => `c${c.characterId}:byR2=${pct(c.burstByR2Rate)},any=${pct(c.burstAnyRate)},avgR=${f1(c.meanFirstBurstRound)}`)
      .join(" | ")
    if (burstText) lines.push(`- Burst timing: ${burstText}`)
  }

  if (includeGuidance) lines.push(...HYGIENE_GUIDANCE_LINES)

  const full = lines.join("\n")
  if (full.length <= maxChars) return full
  const suffix = "\n… [round-economy truncated]"
  return `${full.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`.slice(0, maxChars)
}

/**
 * Single-line compact readout safe for V3 history events.
 * Contains ZERO `/` characters so `lineagePathTokenOf` never rejects it.
 */
export function formatRoundEconomyCompactToken(summary: RoundEconomySummary): string {
  const r1 = summary.buckets.R1
  const r2 = summary.buckets.R2
  const n1 = (v: number | null): string => (v === null ? "na" : v.toFixed(1))
  const token = [
    `r1[sk=${n1(r1.skillCalls.total)}(N${n1(r1.skillCalls.normal)},E${n1(r1.skillCalls.elemental)},Q${n1(r1.skillCalls.burst)}) dmg=${n1(r1.previewDamage)} skD=${n1(r1.diceSpent.skill)} cdD=${n1(r1.diceSpent.card)} preCdD=${n1(summary.preSkillCards.R1.preSkillDicePerGame)} tune=${n1(r1.tuneCount)} left=${n1(r1.endLeftDice)}]`,
    `r2[sk=${n1(r2.skillCalls.total)}(N${n1(r2.skillCalls.normal)},E${n1(r2.skillCalls.elemental)},Q${n1(r2.skillCalls.burst)}) dmg=${n1(r2.previewDamage)} skD=${n1(r2.diceSpent.skill)} cdD=${n1(r2.diceSpent.card)} tune=${n1(r2.tuneCount)} left=${n1(r2.endLeftDice)}]`,
    `leak[fullENonQ=${summary.fullEnergyNonBurst.total},normNoTune=${summary.normalWhileEBlocked.total}]`,
  ].join(" ")
  return token.replace(/\//g, "-")
}
