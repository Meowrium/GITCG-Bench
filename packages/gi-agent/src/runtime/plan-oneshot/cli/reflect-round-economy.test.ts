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

import { afterEach, describe, expect, it } from "vitest"
import getData from "@gi-tcg/data"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import { validateV3HistoryEvent } from "../evolution/v3-population-history.js"
import {
  ROUND_ECONOMY_GUIDANCE_ENV,
  ROUND_ECONOMY_PANEL_ENV,
  formatRoundEconomyCompactToken,
  formatRoundEconomyReflectSection,
  isRoundEconomyGuidanceEnabled,
  isRoundEconomyPanelEnabled,
  summarizeRoundEconomyFromTraces,
} from "./reflect-round-economy.js"

function entry(partial: Partial<PlanTraceEntry> & { round: number; chosen: NonNullable<PlanTraceEntry["chosen"]> }): PlanTraceEntry {
  return {
    seq: 1,
    turn: 0,
    method: "action",
    stateLogIndex: null,
    phaseId: null,
    candidateCount: 1,
    matchedRule: { scope: "global", priority: 20, reason: "test", layer: "general" },
    fallbackUsed: false,
    notes: [],
    ...partial,
  }
}

function makeTrace(entries: PlanTraceEntry[]): PlanTraceFile {
  return {
    version: "v1",
    planId: "plan-test",
    seed: 1,
    side: 0,
    opponentPolicy: "opp",
    gameVersion: "v4.0.0",
    deckCodes: ["", ""],
    entries,
    summary: {
      result: "loss",
      rounds: 2,
      decisionCounts: { total: entries.length, ruleMatched: entries.length, fallback: 0 },
      coverage: 1,
      perMethod: {},
      perRuleHits: {},
      perRuleThenMiss: {},
    },
  } as unknown as PlanTraceFile
}

describe("reflect-round-economy", () => {
  const prevEnv = process.env[ROUND_ECONOMY_PANEL_ENV]
  const prevGuidanceEnv = process.env[ROUND_ECONOMY_GUIDANCE_ENV]

  afterEach(() => {
    if (prevEnv === undefined) delete process.env[ROUND_ECONOMY_PANEL_ENV]
    else process.env[ROUND_ECONOMY_PANEL_ENV] = prevEnv
    if (prevGuidanceEnv === undefined) delete process.env[ROUND_ECONOMY_GUIDANCE_ENV]
    else process.env[ROUND_ECONOMY_GUIDANCE_ENV] = prevGuidanceEnv
  })

  it("defaults to disabled when env vars are unset", () => {
    delete process.env[ROUND_ECONOMY_PANEL_ENV]
    delete process.env[ROUND_ECONOMY_GUIDANCE_ENV]
    expect(isRoundEconomyPanelEnabled()).toBe(false)
    expect(isRoundEconomyPanelEnabled(true)).toBe(true)
    expect(isRoundEconomyGuidanceEnabled()).toBe(false)
    expect(isRoundEconomyGuidanceEnabled(true)).toBe(true)
    process.env[ROUND_ECONOMY_PANEL_ENV] = "1"
    process.env[ROUND_ECONOMY_GUIDANCE_ENV] = "1"
    expect(isRoundEconomyPanelEnabled()).toBe(true)
    expect(isRoundEconomyGuidanceEnabled()).toBe(true)
  })

  it("classifies Nahida 17033 as elemental and 17034 as burst using real v4.0.0 data", () => {
    const data = getData("v4.0.0")
    const trace = makeTrace([
      entry({
        round: 1,
        chosen: { actionCase: "useSkill", skillDefId: 17033, previewDamage: 3, diceSpent: 5 },
        decisionView: {
          viewVersion: 2,
          dice: ["dendro", "dendro", "dendro", "dendro", "dendro"],
          hand: [332004],
          self: [{ defId: 1703, hp: 10, energy: 2, maxEnergy: 2 }],
        } as never,
      }),
      entry({
        round: 2,
        chosen: { actionCase: "useSkill", skillDefId: 17034, previewDamage: 4, diceSpent: 3 },
        decisionView: {
          viewVersion: 2,
          dice: ["dendro", "dendro", "dendro"],
          hand: [],
          self: [{ defId: 1703, hp: 10, energy: 2, maxEnergy: 2 }],
        } as never,
      }),
    ])
    const sum = summarizeRoundEconomyFromTraces([trace], data)
    expect(sum.buckets.R1.skillCalls.elemental).toBe(1)
    expect(sum.buckets.R1.skillCalls.burst).toBe(0)
    expect(sum.buckets.R2.skillCalls.burst).toBe(1)
    expect(sum.fullEnergyNonBurst.total).toBe(1)
    expect(sum.fullEnergyNonBurst.r2Plus).toBe(0)
    expect(sum.burstTiming.find((c) => c.characterId === 1703)?.burstByR2Rate).toBe(1)
  })

  it("tracks pre-skill cards, fullEnergyNonBurst, normalWhileEBlocked, and endLeftDice", () => {
    const data = getData("v4.0.0")
    const trace = makeTrace([
      entry({
        round: 1,
        matchedRule: { scope: "global", priority: 24, reason: "paimon", layer: "general" },
        chosen: { actionCase: "playCard", cardDefId: 322001, diceSpent: 3 },
        decisionView: { viewVersion: 2, dice: ["cryo", "cryo", "cryo", "pyro", "pyro"], hand: [322001, 331101], self: [{ defId: 1104, hp: 10, energy: 0, maxEnergy: 3 }] } as never,
      }),
      entry({
        round: 1,
        matchedRule: { scope: "global", priority: 34, reason: "normal", layer: "general" },
        chosen: { actionCase: "useSkill", skillDefId: 11041, previewDamage: 2, diceSpent: 3 },
        decisionView: { viewVersion: 2, dice: ["cryo", "pyro", "pyro", "geo"], hand: [331101], self: [{ defId: 1104, hp: 10, energy: 0, maxEnergy: 3 }] } as never,
      }),
      entry({
        round: 1,
        matchedRule: { scope: "global", priority: 90, reason: "end", layer: "general" },
        chosen: { actionCase: "declareEnd", diceSpent: 0 },
        decisionView: { viewVersion: 2, dice: ["pyro", "geo", "anemo"], hand: [331101], self: [{ defId: 1104, hp: 10, energy: 1, maxEnergy: 3 }] } as never,
      }),
      entry({
        round: 2,
        matchedRule: { scope: "global", priority: 70, reason: "skill", layer: "general" },
        chosen: { actionCase: "useSkill", skillDefId: 14072, previewDamage: 1, diceSpent: 3 },
        decisionView: { viewVersion: 2, dice: ["electro", "electro", "electro", "cryo"], hand: [331101], self: [{ defId: 1407, hp: 10, energy: 2, maxEnergy: 2 }] } as never,
      }),
      entry({
        round: 2,
        matchedRule: { scope: "global", priority: 90, reason: "end", layer: "general" },
        chosen: { actionCase: "declareEnd", diceSpent: 0 },
        decisionView: { viewVersion: 2, dice: ["cryo"], hand: [], self: [{ defId: 1407, hp: 10, energy: 2, maxEnergy: 2 }] } as never,
      }),
    ])
    const sum = summarizeRoundEconomyFromTraces([trace], data)
    expect(sum.preSkillCards.R1.preSkillCardsPerGame).toBe(1)
    expect(sum.preSkillCards.R1.preSkillDicePerGame).toBe(3)
    expect(sum.preSkillCards.R1.topRules[0]).toEqual({ ruleKey: "global:24", cardDefId: 322001, count: 1 })
    expect(sum.normalWhileEBlocked.total).toBe(1)
    expect(sum.normalWhileEBlocked.topExamples[0]).toEqual({ round: 1, skillDefId: 11041, ruleKey: "global:34", count: 1 })
    expect(sum.fullEnergyNonBurst.total).toBe(1)
    expect(sum.fullEnergyNonBurst.r2Plus).toBe(1)
    expect(sum.buckets.R1.endLeftDice).toBe(3)
    expect(sum.buckets.R1.highWasteEndRate).toBe(1)
    expect(sum.buckets.R2.endLeftDice).toBe(1)
    expect(sum.buckets.R2.highWasteEndRate).toBe(0)

    const token = formatRoundEconomyCompactToken(sum)
    expect(token).not.toContain("/")
    const errs = validateV3HistoryEvent({
      kind: "evaluated",
      generation: 1,
      candidateId: "abc12345",
      pool: "evidence",
      poolId: "E1",
      score: 0.5,
      games: 16,
      routeSignature: "open=1407|sw=1107|seq=14072",
      mechanismSummary: `g=16 c1407:Q=0%@- ${token}`,
    } as never)
    expect(errs).toEqual([])

    delete process.env[ROUND_ECONOMY_GUIDANCE_ENV]
    const md = formatRoundEconomyReflectSection([{ label: "train", dir: "/tmp", summary: sum, skippedTraces: 0 }])
    expect(md).toContain("Round-by-round dice economy")
    expect(md).toContain("Pre-skill card spend")
    expect(md).toContain("Full-energy non-burst skills")
    expect(md).toContain("Normal-attack while <3 matching dice")
    expect(md).not.toContain("Actionable dice & priority checks")

    const mdGuided = formatRoundEconomyReflectSection(
      [{ label: "train", dir: "/tmp", summary: sum, skippedTraces: 0 }],
      { includeGuidance: true },
    )
    expect(mdGuided).toContain("## Actionable dice & priority checks")
    expect(mdGuided).toContain("Burst-cost tuning")
    expect(mdGuided).not.toContain("[round-economy truncated]")

    process.env[ROUND_ECONOMY_GUIDANCE_ENV] = "1"
    const mdEnvGuided = formatRoundEconomyReflectSection([{ label: "train", dir: "/tmp", summary: sum, skippedTraces: 0 }])
    expect(mdEnvGuided).toContain("## Actionable dice & priority checks")
    expect(mdEnvGuided).not.toContain("[round-economy truncated]")
  })
})
