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

import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadVersionCardPool } from "../src/catalog"
import { createMatchEvaluator, wilsonInterval } from "../src/eval-match"
import { runDeckBuildSuite, runDeckBuildTask } from "../src/harness"
import {
  createDryRunLlmClient,
  createMockLlmClient,
  extractJsonFromText,
} from "../src/llm-client"
import { buildInitialMessages, buildRepairMessages } from "../src/prompt"
import {
  DeckBuildError,
  type BuildTask,
  type OptimizeTask,
  type TaskSuiteFile,
  type VersionCardPool,
} from "../src/types"
import { decodeDeckSafe } from "../src/validator"

// 来自仓库 deck-analysis/data/deck-list.json 的真实 v6.3.0 卡组
const SEED_WATER_YAE_CODE = "A0BQ9CEPA1Bw9ZUPCWCw+MIPDIBg/cYQDCGQCskQDaEQC9EQDbEgDt0QD+EQD/IQD/AA"
const OPP_SHENXIAO_CODE = "AABQ7xUOAPBw9JcPCUBw9b0PDFCg9soQDTFgA9YQDbGQC9kQDcGwDN8QDeHwEOARDgAA"

function deckToJsonString(characters: number[], cardIds: number[], rationale = "test"): string {
  const counts = new Map<number, number>()
  for (const id of cardIds) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const cards = [...counts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, count]) => ({ id, count }))
  return JSON.stringify({ characters, cards, rationale })
}

function findOneLegalReplacement(
  pool: VersionCardPool,
  characters: number[],
  existingCards: number[],
): number {
  const charSet = new Set(characters)
  const tagCounts = new Map<string, number>()
  for (const id of characters) {
    for (const tag of pool.characters.get(id)?.tags ?? []) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
    }
  }
  const existingCounts = new Map<number, number>()
  for (const id of existingCards) {
    existingCounts.set(id, (existingCounts.get(id) ?? 0) + 1)
  }

  for (const card of [...pool.cards.values()].sort((a, b) => a.id - b.id)) {
    if (card.relatedCharacterId !== null && !charSet.has(card.relatedCharacterId)) continue
    if (card.relatedCharacterTag !== null && (tagCounts.get(card.relatedCharacterTag) ?? 0) < 2) continue
    const cap =
      card.tags.includes("GCG_TAG_LEGEND") || card.tags.includes("GCG_TAG_CARD_BLESSING") ? 1 : 2
    if ((existingCounts.get(card.id) ?? 0) < cap && (existingCounts.get(card.id) ?? 0) === 0) {
      return card.id
    }
  }
  throw new Error("No legal replacement card found in test pool")
}

describe("extractJsonFromText", () => {
  it("parses raw JSON, fenced blocks, and reasoning model prose", () => {
    expect(extractJsonFromText('{"characters":[1,2,3],"cards":[]}')).toEqual({
      characters: [1, 2, 3],
      cards: [],
    })

    const fenced = "Here is the deck:\n```json\n{\"characters\":[1,2,3],\"cards\":[]}\n```\nEnjoy!"
    expect(extractJsonFromText(fenced)).toEqual({ characters: [1, 2, 3], cards: [] })

    const reasoned = [
      "<think>Considering {hydro} and {electro} options.</think>",
      "Note: braces inside prose {ignored} should not break extraction.",
      '{"characters":[1,2,3],"cards":[],"rationale":"uses {a} and }b{"}',
    ].join("\n")
    expect(extractJsonFromText(reasoned)).toEqual({
      characters: [1, 2, 3],
      cards: [],
      rationale: "uses {a} and }b{",
    })
  })

  it("throws DeckBuildError on empty or unparseable output", () => {
    expect(() => extractJsonFromText("   ")).toThrow(DeckBuildError)
    expect(() => extractJsonFromText("no json here at all")).toThrow(DeckBuildError)
  })
})

describe("wilsonInterval", () => {
  it("handles boundary cases cleanly", () => {
    expect(wilsonInterval(0, 0)).toEqual([0, 0])
    const [lo0, hi0] = wilsonInterval(0, 10)
    expect(lo0).toBe(0)
    expect(hi0).toBeGreaterThan(0)
    const [lo1, hi1] = wilsonInterval(10, 10)
    expect(lo1).toBeLessThan(1)
    expect(hi1).toBe(1)
    const [loHalf, hiHalf] = wilsonInterval(5, 10)
    expect(loHalf + hiHalf).toBeCloseTo(1, 6)
  })
})

describe("prompt builders", () => {
  it("builds concise initial and repair prompts grounded in the catalog", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const seedDeck = decodeDeckSafe(SEED_WATER_YAE_CODE)
    const task: OptimizeTask = {
      id: "opt-prompt",
      kind: "optimize",
      version: "v6.3.0",
      title: "Optimize Water Yae",
      brief: "Improve matchup stability.",
      seedDeckCode: SEED_WATER_YAE_CODE,
      seedDeckName: "水八",
      lockCharacters: true,
      maxCardChanges: 6,
    }
    const messages = buildInitialMessages(
      task,
      pool,
      [{ name: "神宵", code: OPP_SHENXIAO_CODE }],
      { catalogDetail: "minimal", seedDeck },
    )
    expect(messages).toHaveLength(2)
    expect(messages[0]!.role).toBe("system")
    expect(messages[1]!.content).toContain("lockCharacters: true")
    expect(messages[1]!.content).toContain("maxCardChanges: at most 6")
    expect(messages[1]!.content).toContain("神宵")

    const repaired = buildRepairMessages(messages, '{"characters":[1]}', undefined, [
      { code: "CHAR_COUNT", severity: "error", message: "Expected 3 characters, got 1" },
    ])
    expect(repaired).toHaveLength(4)
    expect(repaired[2]!.role).toBe("assistant")
    expect(repaired[3]!.content).toContain("CHAR_COUNT")
    expect(repaired[3]!.content).toContain("Expected 3 characters, got 1")
  })

  it("expands opponent decklists only when showOpponentDecklists is true", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const oppDeck = decodeDeckSafe(OPP_SHENXIAO_CODE)
    const task: BuildTask = {
      id: "build-opp-display",
      kind: "build",
      version: "v6.3.0",
      title: "Opponent display test",
      brief: "Check opponent decklist toggle.",
    }
    const opponents = [
      { name: "神宵", code: OPP_SHENXIAO_CODE, metaNote: "meta" },
      { name: "损坏示例", code: "NOT_A_VALID_DECK_CODE" },
    ]

    const defaultMsgs = buildInitialMessages(task, pool, opponents, { catalogDetail: "minimal" })
    const falseMsgs = buildInitialMessages(task, pool, opponents, {
      catalogDetail: "minimal",
      showOpponentDecklists: false,
    })
    const defaultUser = defaultMsgs[1]!.content
    const falseUser = falseMsgs[1]!.content
    expect(defaultUser).toContain(`- 神宵 (${OPP_SHENXIAO_CODE}) | meta`)
    expect(defaultUser).not.toContain("Characters (3):")
    expect(defaultUser).not.toContain("Action Cards (30 total,")
    expect(falseUser).toBe(defaultUser)

    const expandedMsgs = buildInitialMessages(task, pool, opponents, {
      catalogDetail: "minimal",
      showOpponentDecklists: true,
    })
    const expandedUser = expandedMsgs[1]!.content
    expect(expandedUser).toContain(`- 神宵 (${OPP_SHENXIAO_CODE}) | meta`)
    expect(expandedUser).toContain("  Characters (3):")
    expect(expandedUser).toContain("  Action Cards (30 total,")
    for (const charId of oppDeck.characters) {
      const charName = pool.characters.get(charId)?.name
      expect(expandedUser).toContain(`    - ${charId} | ${charName}`)
    }
    const cardCounts = new Map<number, number>()
    for (const cardId of oppDeck.cards) {
      cardCounts.set(cardId, (cardCounts.get(cardId) ?? 0) + 1)
    }
    for (const [cardId, count] of cardCounts) {
      const cardName = pool.cards.get(cardId)?.name
      expect(expandedUser).toContain(`    - ${cardId} x${count} | ${cardName}`)
    }
    expect(expandedUser).toContain("- 损坏示例 (NOT_A_VALID_DECK_CODE)\n  (unable to decode opponent deck code)")
  })
})

describe("harness", () => {
  it("passes on first try with dry-run client on constrained build task", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const task: BuildTask = {
      id: "build-dry-run",
      kind: "build",
      version: "v6.3.0",
      title: "Hydro + Electro build",
      brief: "Build a legal hydro/electro deck.",
      requiredElements: ["hydro", "electro"],
      bannedCharacters: [1101],
    }
    const client = createDryRunLlmClient(task, pool)
    const result = await runDeckBuildTask(task, { client, maxRepairs: 2 })

    expect(result.firstPassLegal).toBe(true)
    expect(result.finalLegal).toBe(true)
    expect(result.constraintsSatisfied).toBe(true)
    expect(result.repairCount).toBe(0)
    expect(result.attempts).toHaveLength(1)
    expect(result.finalDeckCode).toBeTruthy()
  })

  it("repairs an illegal first attempt and succeeds on the second attempt", async () => {
    const seedDeck = decodeDeckSafe(SEED_WATER_YAE_CODE)
    const legalReply = deckToJsonString(seedDeck.characters, seedDeck.cards, "fixed")
    const illegalReply = deckToJsonString(seedDeck.characters, seedDeck.cards.slice(0, 20), "too few")

    let seenRepairPrompt = ""
    const client = createMockLlmClient((messages, callIndex) => {
      if (callIndex === 0) return illegalReply
      seenRepairPrompt = messages[messages.length - 1]!.content
      return legalReply
    }, "mock-repair")

    const task: BuildTask = {
      id: "build-repair",
      kind: "build",
      version: "v6.3.0",
      title: "Repair test",
      brief: "Produce a legal deck.",
    }
    const result = await runDeckBuildTask(task, { client, maxRepairs: 2 })

    expect(result.firstPassLegal).toBe(false)
    expect(result.finalLegal).toBe(true)
    expect(result.constraintsSatisfied).toBe(true)
    expect(result.repairCount).toBe(1)
    expect(result.attempts).toHaveLength(2)
    expect(seenRepairPrompt).toContain("CARD_COUNT")
  })

  it("stops cleanly when maxRepairs is exhausted", async () => {
    const client = createMockLlmClient(() => "not valid json", "mock-broken")
    const task: BuildTask = {
      id: "build-exhaust",
      kind: "build",
      version: "v6.3.0",
      title: "Exhaust test",
      brief: "Always fails.",
    }
    const result = await runDeckBuildTask(task, { client, maxRepairs: 2 })

    expect(result.firstPassLegal).toBe(false)
    expect(result.finalLegal).toBe(false)
    expect(result.constraintsSatisfied).toBe(false)
    expect(result.repairCount).toBe(2)
    expect(result.attempts).toHaveLength(3)
    expect(result.finalDeck).toBeNull()
    expect(result.finalDeckCode).toBeNull()
  })

  it("tracks optimize diff, no-op count, and mock Tier 2 match eval with compareSeed", async () => {
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const seedDeck = decodeDeckSafe(SEED_WATER_YAE_CODE)
    const replacementId = findOneLegalReplacement(pool, seedDeck.characters, seedDeck.cards)
    const modifiedCards = [...seedDeck.cards]
    modifiedCards[modifiedCards.length - 1] = replacementId

    const noopTask: OptimizeTask = {
      id: "opt-noop",
      kind: "optimize",
      version: "v6.3.0",
      title: "No-op optimize",
      brief: "Return same deck.",
      seedDeckCode: SEED_WATER_YAE_CODE,
      lockCharacters: true,
      maxCardChanges: 6,
      targetOpponents: [{ name: "神宵", code: OPP_SHENXIAO_CODE }],
    }

    const changedTask: OptimizeTask = {
      id: "opt-changed",
      kind: "optimize",
      version: "v6.3.0",
      title: "Changed optimize",
      brief: "Swap 1 card copy.",
      seedDeckCode: SEED_WATER_YAE_CODE,
      lockCharacters: true,
      maxCardChanges: 6,
      targetOpponents: [{ name: "神宵", code: OPP_SHENXIAO_CODE }],
    }

    const suite: TaskSuiteFile = {
      schemaVersion: "0.1",
      name: "test-suite",
      tasks: [noopTask, changedTask],
    }

    const outDir = await mkdtemp(join(tmpdir(), "deck-build-test-"))
    try {
      const report = await runDeckBuildSuite(suite, {
        clientFactory: (task) =>
          createMockLlmClient(
            () =>
              task.id === "opt-noop"
                ? deckToJsonString(seedDeck.characters, seedDeck.cards, "unchanged")
                : deckToJsonString(seedDeck.characters, modifiedCards, "swapped 1 card"),
            "mock-suite",
          ),
        evalMatches: true,
        evalBot: "mock",
        gamesPerOpponent: 4,
        compareSeed: true,
        seedBase: 42,
        outDir,
      })

      expect(report.summary.totalTasks).toBe(2)
      expect(report.summary.finalLegalRate).toBe(1)
      expect(report.summary.constraintPassRate).toBe(1)
      expect(report.summary.optimizeNoOpCount).toBe(1)

      const noopRes = report.results.find((r) => r.taskId === "opt-noop")!
      const changedRes = report.results.find((r) => r.taskId === "opt-changed")!
      expect(noopRes.staticEval?.diffFromSeed?.isNoOp).toBe(true)
      expect(changedRes.staticEval?.diffFromSeed?.isNoOp).toBe(false)
      expect(changedRes.staticEval?.diffFromSeed?.cardCopiesChanged).toBe(1)

      expect(changedRes.matchEval?.evaluator).toBe("mock")
      expect(changedRes.matchEval?.gamesPlayed).toBe(4)
      expect(changedRes.matchEval?.seedComparison).toBeDefined()
      expect(changedRes.matchEval!.seedComparison!.delta).toBeCloseTo(
        changedRes.matchEval!.seedComparison!.candidateWinRate -
          changedRes.matchEval!.seedComparison!.seedWinRate,
        9,
      )

      const written = JSON.parse(await readFile(join(outDir, "report.json"), "utf8"))
      expect(written.suiteName).toBe("test-suite")
      expect(written.results).toHaveLength(2)
      expect(written.config.showOpponentDecklists).toBe(false)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it("threads showOpponentDecklists through runDeckBuildSuite to prompt and report config", async () => {
    const oppDeck = decodeDeckSafe(OPP_SHENXIAO_CODE)
    const pool = await loadVersionCardPool("v6.3.0", "CHS")
    const task: BuildTask = {
      id: "build-opp-suite",
      kind: "build",
      version: "v6.3.0",
      title: "Suite opponent decklist thread",
      brief: "Verify option threading.",
      targetOpponents: [{ name: "神宵", code: OPP_SHENXIAO_CODE }],
    }
    const suite: TaskSuiteFile = {
      schemaVersion: "0.1",
      name: "opp-suite",
      tasks: [task],
    }

    let seenUserPrompt = ""
    const report = await runDeckBuildSuite(suite, {
      client: createMockLlmClient((messages) => {
        seenUserPrompt = messages[1]!.content
        return deckToJsonString(oppDeck.characters, oppDeck.cards, "echo")
      }, "mock-opp"),
      showOpponentDecklists: true,
    })

    expect(report.config.showOpponentDecklists).toBe(true)
    expect(seenUserPrompt).toContain(`- 神宵 (${OPP_SHENXIAO_CODE})`)
    expect(seenUserPrompt).toContain("  Characters (3):")
    expect(seenUserPrompt).toContain("  Action Cards (30 total,")
    for (const charId of oppDeck.characters) {
      const charName = pool.characters.get(charId)?.name
      expect(seenUserPrompt).toContain(`    - ${charId} | ${charName}`)
    }
  })

  it("produces deterministic results from mock match evaluator", async () => {
    const evaluator = createMatchEvaluator("mock")
    const seedDeck = decodeDeckSafe(SEED_WATER_YAE_CODE)
    const req = {
      version: "v6.3.0" as const,
      candidateDeck: seedDeck,
      candidateCode: SEED_WATER_YAE_CODE,
      opponents: [{ name: "神宵", code: OPP_SHENXIAO_CODE }],
      gamesPerOpponent: 6,
      concurrency: 1,
      seedBase: 12345,
    }
    const r1 = await evaluator.evaluate(req)
    const r2 = await evaluator.evaluate(req)
    expect(r1).toEqual(r2)
  })
})
