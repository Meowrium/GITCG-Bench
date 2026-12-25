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

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { Reaction } from "@gi-tcg/core/builder"
import type { GameStateLogEntry } from "@gi-tcg/core"
import {
  aggregateV3MechanismTelemetry,
  extractV3GameMechanismSampleFromStateLog,
  formatV3MechanismSummaryLine,
  routeSignatureOf,
  summarizeV3RunDirsMechanismTelemetry,
  type V3GameMechanismSample,
} from "./v3-mechanism-telemetry.js"

describe("v3-mechanism-telemetry", () => {
  const samples: V3GameMechanismSample[] = [
    {
      outcome: 1,
      openerCharacterId: 1405,
      firstSkills: ["14052", "14051", "14052"],
      firstSwitchTarget: 1104,
      characterSkills: {
        "1405": { normal: 1, elemental: 2, burst: 1, firstBurstRound: 2 },
        "1104": { normal: 0, elemental: 1, burst: 0, firstBurstRound: null },
      },
      statusActiveRounds: { "111041": 2, "114053": 2 },
      statusPairCoexistence: ["111041+114053"],
      reactions: { superconduct: 3 },
      postSwitchTwoActionDamage: 7,
    },
    {
      outcome: 1,
      openerCharacterId: 1405,
      firstSkills: ["14052", "14051", "14052"],
      firstSwitchTarget: 1104,
      characterSkills: {
        "1405": { normal: 2, elemental: 1, burst: 1, firstBurstRound: 4 },
        "1104": { normal: 0, elemental: 1, burst: 0, firstBurstRound: null },
      },
      statusActiveRounds: { "111041": 1, "114053": 1 },
      statusPairCoexistence: [],
      reactions: { superconduct: 1 },
      postSwitchTwoActionDamage: 5,
    },
    {
      outcome: 0,
      openerCharacterId: 1405,
      firstSkills: ["14052", "14051", "14052"],
      firstSwitchTarget: 1104,
      characterSkills: {
        "1405": { normal: 1, elemental: 1, burst: 0, firstBurstRound: null },
      },
      statusActiveRounds: {},
      statusPairCoexistence: [],
      reactions: {},
    },
    {
      outcome: 0,
      openerCharacterId: 1402,
      firstSkills: ["14022"],
      firstSwitchTarget: null,
      characterSkills: {
        "1402": { normal: 2, elemental: 1, burst: 0, firstBurstRound: null },
      },
      statusActiveRounds: { "111041": 1 },
      statusPairCoexistence: [],
      reactions: { superconduct: 2 },
    },
  ]

  it("computes exact denominators, zero-trigger statuses, co-occurrence, and low-frequency route counts", () => {
    const sum = aggregateV3MechanismTelemetry(samples, {
      knownCharacters: [1405, 1104, 1402],
      knownStatuses: [111041, 114053, 999999],
      lowFrequencyThreshold: 3,
    })
    expect(sum.games).toBe(4)
    expect(sum.wins).toBe(2)
    expect(sum.winRate).toBeCloseTo(0.5)

    const c1405 = sum.characters.find((c) => c.characterId === "1405")!
    expect(c1405.castGames).toBe(2)
    expect(c1405.neverCastGames).toBe(2)
    expect(c1405.burstCastRate).toBeCloseTo(0.5)
    expect(c1405.meanFirstBurstRound).toBeCloseTo(3)
    expect(c1405.skillCallsPerGame.normal).toBeCloseTo(1)
    expect(c1405.skillCallsPerGame.elemental).toBeCloseTo(1)

    expect(sum.zeroTriggerStatuses).toEqual(["999999"])
    expect(sum.topStatusPairs).toEqual([{ pair: "111041+114053", coexistenceRate: 0.25, gamesCoexisting: 1 }])
    expect(sum.reactions).toEqual([{ reaction: "superconduct", triggersPerGame: 1.5, gameCoverageRate: 0.75, gamesTriggered: 3 }])
    expect(sum.meanPostSwitchTwoActionDamage).toBeCloseTo(6)
    expect(sum.postSwitchMeasuredGames).toBe(2)

    expect(sum.routes[0]).toEqual({
      routeSignature: routeSignatureOf(samples[0]!),
      games: 3,
      winRate: 2 / 3,
    })
    // Low-frequency route reports counts only (winRate = null)
    expect(sum.routes[1]).toEqual({
      routeSignature: "open=1402|sw=none|seq=14022",
      games: 1,
      winRate: null,
    })
  })

  it("formatV3MechanismSummaryLine is compact, single-line, and strips forbidden tokens", () => {
    const sum = aggregateV3MechanismTelemetry([
      {
        ...samples[0]!,
        reactions: { "heldout/rating": 2 },
      },
    ], { knownStatuses: [999999] })
    const line = formatV3MechanismSummaryLine(sum, { maxChars: 160 })
    expect(line).not.toContain("\n")
    expect(line.length).toBeLessThanOrEqual(160)
    expect(line).toContain("zero=999999")
    expect(line).not.toMatch(/heldout|rating|H_\d|V_\d/i)
  })

  it("extracts opener, switch, skills, burst round, statuses, coexistence, and own reactions from state log entries", () => {
    const char1405 = {
      id: 1,
      definition: {
        id: 1405,
        skills: [
          { id: 14051, skillType: "normal" },
          { id: 14052, skillType: "elemental" },
          { id: 14053, skillType: "burst" },
        ],
      },
    }
    const char1104 = {
      id: 2,
      definition: {
        id: 1104,
        skills: [
          { id: 11042, skillType: "elemental" },
        ],
      },
    }
    const makeEntry = (
      roundNumber: number,
      activeCharacterId: number,
      statusIds: number[],
      summonIds: number[],
      mutations?: GameStateLogEntry["mutations"],
    ): GameStateLogEntry => ({
      canResume: true,
      state: {
        roundNumber,
        players: [
          {
            activeCharacterId,
            characters: [char1405, char1104],
            combatStatuses: statusIds.map((id) => ({ definition: { id } })),
            summons: summonIds.map((id) => ({ definition: { id } })),
          },
          {
            activeCharacterId: 9,
            characters: [],
            combatStatuses: [],
            summons: [],
          },
        ],
      } as unknown as GameStateLogEntry["state"],
      ...(mutations ? { mutations } : {}),
    })

    const entries: GameStateLogEntry[] = [
      makeEntry(1, 1, [], [], [
        { type: "pushRoundSkillLog", caller: char1405, skillId: 14052 } as unknown as NonNullable<GameStateLogEntry["mutations"]>[number],
      ]),
      makeEntry(2, 1, [114053], [], [
        { type: "pushRoundSkillLog", caller: char1405, skillId: 14053 } as unknown as NonNullable<GameStateLogEntry["mutations"]>[number],
      ]),
      makeEntry(2, 2, [114053, 111041], [111111], [
        { type: "pushRoundSkillLog", caller: char1104, skillId: 11042 } as unknown as NonNullable<GameStateLogEntry["mutations"]>[number],
        { type: "pushPhaseReactionLog", reactionEvent: { viaWho: 0, type: Reaction.Superconduct } } as unknown as NonNullable<GameStateLogEntry["mutations"]>[number],
        { type: "pushPhaseReactionLog", reactionEvent: { viaWho: 1, type: Reaction.Overloaded } } as unknown as NonNullable<GameStateLogEntry["mutations"]>[number],
      ]),
      makeEntry(3, 2, [111041], [], []),
    ]

    const sample = extractV3GameMechanismSampleFromStateLog(entries, 0, 1)
    expect(sample.outcome).toBe(1)
    expect(sample.openerCharacterId).toBe(1405)
    expect(sample.firstSwitchTarget).toBe(1104)
    expect(sample.firstSkills).toEqual(["14052", "14053", "11042"])
    expect(sample.characterSkills["1405"]).toEqual({ normal: 0, elemental: 1, burst: 1, firstBurstRound: 2 })
    expect(sample.characterSkills["1104"]).toEqual({ normal: 0, elemental: 1, burst: 0, firstBurstRound: null })
    expect(sample.statusActiveRounds).toEqual({ "114053": 1, "111041": 2, "111111": 1 })
    expect(sample.statusPairCoexistence).toEqual(["111041+111111", "111041+114053", "111111+114053"])
    expect(sample.reactions).toEqual({ Superconduct: 1 })
  })

  it("summarizeV3RunDirsMechanismTelemetry returns null for empty or missing dirs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "v3-mech-empty-"))
    try {
      expect(await summarizeV3RunDirsMechanismTelemetry([dir])).toBeNull()
      expect(await summarizeV3RunDirsMechanismTelemetry([join(dir, "missing")])).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
