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

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import {
  EVIDENCE_SCHEMA_VERSION,
  buildEvidenceGroups,
  selectEvidenceGroups,
  evidenceBatchCoordinateOf,
  evidenceGroupDirName,
  mergeXViewSummaries,
  normalizeEvidenceRuleKey,
  resolveEvidenceManifestPath,
  selectGroupBatches,
  type XBatchSummary,
} from "./tournament-evidence.js"

const portfolio = {
  generalId: "general-id",
  general: { planId: "general-id" },
  singles: [{ label: "deck-a", planId: "single-id" }],
} as unknown as ResolvedPortfolio

function summary(planId: string, seedBase: number, total: number, fallback: number, selectCard: number): XBatchSummary {
  return {
    planId,
    gameVersion: "v6.3.0",
    games: 1,
    seedBase,
    alternateFirstPlayer: true,
    wins: 1,
    losses: 0,
    draws: 0,
    winRate: 1,
    avgRounds: 8,
    avgCoverage: 0.5,
    fallbackRate: fallback / (total - selectCard),
    selectCardDecisions: selectCard,
    perMethod: { action: { total, ruleMatched: total - fallback, fallback } },
    perRuleHits: { "global:10": 1, "phase:p:20": 2, "opening:0": 3, "intent:i:global:4": 4 },
    perRuleThenMiss: { "global:10": 6 },
    perRuleThenMissAvailability: { "global:10": 2 },
    perRuleThenMissPreviewFiltered: { "global:10": 1 },
    perRuleThenMissDisabled: { "global:10": 1 },
    perRuleThenMissBudget: { "global:10": 2 },
    perGame: [{
      gameDir: `game-${seedBase}`,
      seed: seedBase,
      planSide: 0,
      winner: 0,
      rounds: 8,
      coverage: 0.5,
      ruleMatched: total - fallback,
      fallback,
      total,
      selectCard,
    }],
    __xSide: "plan_trace.json",
  }
}

function merge(parts: XBatchSummary[]): Record<string, unknown> {
  const renameMap = new Map<string, string>()
  const sources = parts.map((summary, i) => {
    const relDir = `battles/b${i}`
    for (const game of summary.perGame) {
      renameMap.set(JSON.stringify([relDir, game.gameDir]), game.gameDir)
    }
    return { relDir, opponentDeckIndex: 1, opponentModel: `model-${i}`, opponentRound: 0, summary }
  })
  return mergeXViewSummaries(sources, portfolio, "v6.3.0", renameMap)
}

describe("reflect-improvement P0: tournament evidence", () => {
  const groups = [0, 1, 2, 3].flatMap(opponentDeckIndex => [2, 3].map(opponentRound => ({
    opponentDeckIndex, opponentRound, id: `${opponentDeckIndex}r${opponentRound}`,
  })))
  it("rotates the latest representative per deck and fills with earlier generations", () => {
    const pick = (generation: number, maxGroups?: number, holdIndex = 0) => selectEvidenceGroups(groups, { mode: "deck_dedup_rotate", holdIndex, generation, maxGroups }).map(g => g.id)
    expect(pick(4, 3)).toEqual(["0r3", "1r3", "2r3"])
    expect(pick(5, 3)).toEqual(["1r3", "2r3", "3r3"])
    expect(pick(4, 3, 3)).toEqual(["3r3", "0r3", "1r3"])
    expect(pick(4, 6)).toEqual(["0r3", "1r3", "2r3", "3r3", "0r2", "1r2"])
    expect(pick(4, 0)).toEqual(groups.map(g => g.id))
    expect(pick(4)).toEqual(groups.map(g => g.id))
    expect(selectEvidenceGroups([], { mode: "deck_dedup_rotate", holdIndex: 1, generation: 5, maxGroups: 4 })).toEqual([])
    expect(selectEvidenceGroups(groups, { holdIndex: 1, generation: 5, maxGroups: 3 }).map(g => g.id)).toEqual(["0r3", "1r2", "1r3"])
    const mixed = [groups[0]!, groups[6]!, groups[1]!, { ...groups[6]!, opponentRound: 1, id: "3r1" }]
    expect(selectEvidenceGroups(mixed, { mode: "deck_dedup_rotate", holdIndex: 0, generation: 4, maxGroups: 4 }).map(g => g.id)).toEqual(["0r3", "3r2", "0r2", "3r1"])
  })

  const deckCode = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
  const planId = "aa0000000001"
  async function writeFixturePortfolio(dir: string) {
    await writeFile(join(dir, "general.json"), JSON.stringify({
      version: "GamePlanV1", planId, parentPlanId: null, createdAt: "2026-01-01T00:00:00Z", author: "manual",
      context: { deckCode, gameVersion: "v4.0.0", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [],
      rules: [{ priority: 1, when: [{ field: "dice.total", op: ">=", value: 0 }], then: { action_case: "declareEnd" }, reason: "fixture" }],
      fallback: { policy: "conservative" },
    }))
    const manifestPath = join(dir, "portfolio.json")
    await writeFile(manifestPath, JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "general.json", singles: [] }))
    return manifestPath
  }

  it.each([
    { pair: "X@r1__vs__X@r2", cell: "0-vs-1", file: "summary.json" },
    { pair: "X@r2__vs__X@r1", cell: "1-vs-0", file: "summary.side1.json" },
  ])("skips same-model future-generation chain $pair before parsing its summary, but admits the cutoff generation", async ({ pair, cell, file }) => {
    const dir = await mkdtemp(join(tmpdir(), "reflect-future-pair-"))
    try {
      const manifestPath = await writeFixturePortfolio(dir)
      const future = join(dir, "battles", pair, "v4.0", cell)
      await mkdir(future, { recursive: true })
      await writeFile(join(future, file), "malformed future summary (must not be opened)")
      const present = join(dir, "battles", "X@r1__vs__Y@r1", "v4.0", "0-vs-1")
      await mkdir(join(present, "game-12"), { recursive: true })
      await writeFile(join(present, "game-12", "plan_trace.json"), JSON.stringify({ side: 0, entries: [] }))
      await writeFile(join(present, "summary.json"), JSON.stringify({ ...summary(planId, 12, 1, 0, 0), gameVersion: "v4.0.0" }))
      const opts = { outRoot: dir, envLabel: "v4.0", gameVersion: "v4.0.0" as const, deckCodes: [deckCode, deckCode], model: "X", holdIndex: 0, round: 2, manifestPath }
      const result = await buildEvidenceGroups({ ...opts, excludeFutureOpponents: true, expectedSeeds: [12] })
      expect(result.totalGames).toBe(1)
      expect(result.groups.map(g => [g.opponentDeckIndex, g.opponentRound])).toEqual([[1, 1]])
      await expect(buildEvidenceGroups({ ...opts, excludeFutureOpponents: true, expectedSeeds: [13] })).rejects.toThrow(/game seed 12/)
      // A directory from the correct generation is still not authorized just
      // because it names our model. An unregistered source must remain unread.
      const stray = join(dir,"battles","X@r1__vs__unregistered@r1","v4.0","0-vs-1")
      await mkdir(stray,{recursive:true})
      await writeFile(join(stray,"summary.json"),"malformed unscheduled source")
      const authorized = await buildEvidenceGroups({...opts,excludeFutureOpponents:true,allowedBatchDirs:new Set([present]),expectedSeeds:[12]})
      expect(authorized.totalGames).toBe(1)
      // Legacy still opens the same malformed batch(es).
      await expect(buildEvidenceGroups(opts)).rejects.toBeInstanceOf(SyntaxError)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("materializes a reverse archive without losing its summary-only game; cache tracks source trace availability", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reflect-missing-trace-"))
    try {
      const manifestPath = await writeFixturePortfolio(dir)
      const cell = join(dir, "battles", "Y@r0__vs__X@r1", "v4.0", "1-vs-0")
      await mkdir(cell, { recursive: true })
      const s = summary(planId, 12, 2, 0, 0)
      const rows = [1, 0].map((seat, i) => ({ ...s.perGame[0], gameDir: `game-000${i+1}`, planSide: seat, winner: 1 }))
      await writeFile(join(cell, "summary.side1.json"), JSON.stringify({ ...s, games: 2, wins: 1, losses: 1, perGame: rows, gameVersion: "v4.0.0" }))
      const trace = async (i: number) => {
        const game = join(cell, rows[i]!.gameDir)
        await mkdir(game)
        await writeFile(join(game, "plan_trace.side1.json"), JSON.stringify({ side: rows[i]!.planSide, deckCodes: ["other", "self"], entries: [] }))
      }
      await trace(0)
      const opts = { outRoot: dir, envLabel: "v4.0", gameVersion: "v4.0.0" as const, deckCodes: [deckCode, deckCode], model: "X", holdIndex: 0, round: 2, manifestPath, reflectStats: true }
      const group = (await buildEvidenceGroups(opts)).groups[0]!
      expect(group.gameCount).toBe(2)
      const merged = JSON.parse(await readFile(join(group.dir, "summary.json"), "utf8"))
      expect(merged.perGame.map((r: { planSide: number; winner: number }) => [r.planSide, r.winner])).toEqual([[1, 1], [0, 1]])
      const readTrace = async (game: string) => JSON.parse(await readFile(join(group.dir, game, "plan_trace.json"), "utf8"))
      expect(await readTrace("game-12")).toMatchObject({ side: 1, deckCodes: ["other", "self"] })
      await expect(readTrace("game-12-2")).rejects.toMatchObject({ code: "ENOENT" })
      expect((await buildEvidenceGroups(opts)).groups[0]!.skipped).toBe(true)
      await trace(1)
      expect((await buildEvidenceGroups(opts)).groups[0]!.skipped).toBe(false)
      expect(await readTrace("game-12-2")).toMatchObject({ side: 0, deckCodes: ["self", "other"] })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("mergeXViewSummaries", () => {
  it("合并全部计数、来源与键形态，并按 planId 归一所有逐规则映射", () => {
    const general = summary("general-id", 10, 10, 3, 2)
    general.perRuleHits["general:global:99"] = 7
    const single = summary("single-id", 20, 20, 5, 4)
    single.__xSide = "plan_trace.side1.json"
    const unknown = summary("unknown-id", 30, 0, 0, 0)
    const merged = merge([general, single, unknown]) as {
      schemaVersion: number
      fallbackRate: number
      selectCardDecisions: number
      perMethod: Record<string, { total: number }>
      perRuleHits: Record<string, number>
      perRuleThenMissAvailability: Record<string, number>
      perRuleThenMissPreviewFiltered: Record<string, number>
      perRuleThenMissDisabled: Record<string, number>
      perRuleThenMissBudget: Record<string, number>
      keyStyles: { prefixedGames: number; legacyGames: number }
      opponentRound: number
      opponentModels: string[]
      perGame: Array<{ source: { relDir: string; planId: string; traceName: string; opponentModel: string; opponentRound: number } }>
    }
    expect(merged.schemaVersion).toBe(EVIDENCE_SCHEMA_VERSION)
    expect(merged.opponentRound).toBe(0)
    expect(merged.opponentModels).toEqual(["model-0", "model-1", "model-2"])
    expect(merged.fallbackRate).toBeCloseTo(8 / 24)
    expect(merged.selectCardDecisions).toBe(6)
    expect(merged.perMethod.action.total).toBe(30)
    expect(merged.perRuleHits).toMatchObject({
      "general:global:10": 1,
      "general:phase:p:20": 2,
      "general:opening:0": 3,
      "general:intent:i:global:4": 4,
      "general:global:99": 7,
      "single:deck-a:global:10": 1,
      "single:deck-a:intent:i:global:4": 4,
      "legacy:global:10": 1,
      "legacy:intent:i:global:4": 4,
    })
    for (const [field, value] of [["perRuleThenMissAvailability", 2], ["perRuleThenMissPreviewFiltered", 1], ["perRuleThenMissDisabled", 1], ["perRuleThenMissBudget", 2]] as const) {
      expect(merged[field]).toMatchObject({ "general:global:10": value, "single:deck-a:global:10": value, "legacy:global:10": value })
    }
    expect(merged.keyStyles).toEqual({ prefixedGames: 0, legacyGames: 3 })
    expect(merged.keyStyles.prefixedGames + merged.keyStyles.legacyGames).toBe(3)
    expect(merged.perGame.map((g) => g.source)).toEqual([
      { relDir: "battles/b0", planId: "general-id", traceName: "plan_trace.json", opponentModel: "model-0", opponentRound: 0 },
      { relDir: "battles/b1", planId: "single-id", traceName: "plan_trace.side1.json", opponentModel: "model-1", opponentRound: 0 },
      { relDir: "battles/b2", planId: "unknown-id", traceName: "plan_trace.json", opponentModel: "model-2", opponentRound: 0 },
    ])
  })

  it("任一来源缺关键子集时保持 missing；真实空映射完整保留", () => {
    const present = summary("general-id", 10, 1, 0, 0)
    present.perRuleThenMissAvailability = {}
    present.perRuleThenMissPreviewFiltered = {}
    const complete = merge([present])
    expect(complete.perRuleThenMissAvailability).toEqual({})
    expect(complete.perRuleThenMissPreviewFiltered).toEqual({})

    const legacy = summary("single-id", 20, 1, 0, 0)
    delete (legacy as unknown as Record<string, unknown>).perRuleThenMissAvailability
    const incomplete = merge([present, legacy])
    expect("perRuleThenMissAvailability" in incomplete).toBe(false)
    expect(incomplete.perRuleThenMissPreviewFiltered).toBeDefined()
  })

  it("已层化键不变，无法解析或无法归属的旧键才进入 legacy", () => {
    expect(normalizeEvidenceRuleKey("single:x:phase:p:1", { kind: "general" })).toBe("single:x:phase:p:1")
    expect(normalizeEvidenceRuleKey("intent:i:script:0", { kind: "single", label: "x" })).toBe("single:x:intent:i:script:0")
    expect(normalizeEvidenceRuleKey("not-a-rule", { kind: "general" })).toBe("legacy:not-a-rule")
    expect(normalizeEvidenceRuleKey("global:1", null)).toBe("legacy:global:1")
  })

  it("相同 seedBase/gameDir 的跨批来源仍分别映射，不发生 renameMap 覆盖", () => {
    const parts = [summary("general-id", 10, 1, 0, 0), summary("general-id", 10, 1, 0, 0)]
    const renameMap = new Map<string, string>()
    const sources = parts.map((item, i) => {
      const relDir = `battles/collision-${i}`
      const original = item.perGame[0]!.gameDir
      renameMap.set(JSON.stringify([relDir, original]), `game-10-${i + 1}`)
      return { relDir, opponentDeckIndex: 1, opponentModel: "m", opponentRound: 0, summary: item }
    })
    const merged = mergeXViewSummaries(sources, portfolio, "v6.3.0", renameMap) as {
      perGame: Array<{ gameDir: string; source: { relDir: string } }>
    }
    expect(merged.perGame.map((g) => g.gameDir)).toEqual(["game-10-1", "game-10-2"])
    expect(merged.perGame.map((g) => g.source.relDir)).toEqual(["battles/collision-0", "battles/collision-1"])
  })

  it("不同 opponentRound 禁止合并到同一统计池", () => {
    const parts = [summary("general-id", 10, 1, 0, 0), summary("general-id", 20, 1, 0, 0)]
    const renameMap = new Map<string, string>()
    const sources = parts.map((item, i) => {
      const relDir = `battles/r${i}`
      renameMap.set(JSON.stringify([relDir, item.perGame[0]!.gameDir]), item.perGame[0]!.gameDir)
      return { relDir, opponentDeckIndex: 1, opponentModel: "m", opponentRound: i, summary: item }
    })
    expect(() => mergeXViewSummaries(sources, portfolio, "v6.3.0", renameMap)).toThrow("禁止混合对手组")
  })
})

describe("代际坐标、cap 与 manifest 解析", () => {
  it("双向收集都显式给出 opponentModel/opponentRound", () => {
    expect(evidenceBatchCoordinateOf({
      planPlayerId: "X@r0",
      oppPlayerId: "Y@r1",
      di: 2,
      dj: 3,
      model: "X",
      ownRound: 0,
      holdIndex: 2,
    })).toEqual({ xSide: "plan_trace.json", opponentDeckIndex: 3, opponentModel: "Y", opponentRound: 1 })
    expect(evidenceBatchCoordinateOf({
      planPlayerId: "Y@r1",
      oppPlayerId: "X@r0",
      di: 3,
      dj: 2,
      model: "X",
      ownRound: 0,
      holdIndex: 2,
    })).toEqual({ xSide: "plan_trace.side1.json", opponentDeckIndex: 3, opponentModel: "Y", opponentRound: 1 })
    expect(evidenceGroupDirName(3, 1)).toBe("vs-3-r1")
  })

  it("不等批大小按实际局数填充，单批超 cap 时仅保留最小一批", () => {
    const sources = [
      { relDir: "a", games: 8 },
      { relDir: "b", games: 4 },
      { relDir: "c", games: 2 },
      { relDir: "d", games: 4 },
    ]
    const picked = selectGroupBatches(sources, 6, (s) => s.games, 0)
    expect(picked.map((s) => s.relDir)).toEqual(["b", "c"])
    expect(picked.reduce((sum, s) => sum + s.games, 0)).toBe(6)
    expect(selectGroupBatches([sources[0]!], 3, (s) => s.games, 0).map((s) => s.relDir)).toEqual(["a"])
    expect(selectGroupBatches(sources, 20, (s) => s.games, 0)).toHaveLength(4)
  })

  it("当前指针优先解析同代不可变 manifest，缺快照时回退", async () => {
    const dir = await mkdtemp(join(tmpdir(), "evidence-manifest-"))
    const current = join(dir, "portfolio.json")
    const immutable = join(dir, "portfolio.r1.json")
    try {
      await writeFile(current, "{}\n")
      await writeFile(immutable, "{}\n")
      expect(await resolveEvidenceManifestPath(current, 2)).toBe(immutable)
      await rm(immutable)
      expect(await resolveEvidenceManifestPath(current, 2)).toBe(current)
      expect(await resolveEvidenceManifestPath(immutable, 2)).toBe(immutable)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
