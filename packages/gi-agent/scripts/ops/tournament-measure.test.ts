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

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import type { ResolvedPortfolio } from "../../src/runtime/plan-oneshot/portfolio.js"
import {
  MEASURE_DEFAULTS,
  assertMeasureTraceIdentity,
  byModelRowsOf,
  enumerateBalancedMeasureCells,
  enumerateMeasureCells,
  measureBatchConfigOf,
  measureCellDir,
  measurePortfolioIdentityOf,
  rowsOfSummary,
  type MeasureCell,
} from "./tournament-measure.js"

const MODELS = ["m0", "m1", "m2", "m3", "m4"]
const D = 8
const ROUNDS = 3

describe("enumerateMeasureCells", () => {
  const cells = enumerateMeasureCells(MODELS, D, ROUNDS)

  it("families have the expected cardinality", () => {
    expect(cells.filter((c) => c.family === "symmetric")).toHaveLength((ROUNDS + 1) * 5 * 4 * D * D)
    expect(cells.filter((c) => c.family === "sameModel")).toHaveLength((ROUNDS + 1) * 5 * D * (D - 1))
    expect(cells.filter((c) => c.family === "anchor")).toHaveLength(ROUNDS * 5 * D * D)
    expect(cells).toHaveLength(7_200)
  })

  it("seeds are unique across all cells", () => {
    const seeds = new Set(cells.map((c) => c.seedBase))
    expect(seeds.size).toBe(cells.length)
  })

  it("symmetric covers ordered model pairs and every deck pair including mirror", () => {
    const r0 = cells.filter((c) => c.family === "symmetric" && c.round === 0)
    expect(r0).toHaveLength(20 * 64)
    expect(r0.some((c) => c.planDeck === c.oppDeck)).toBe(true)
    expect(r0.some((c) => c.planModel === c.oppModel)).toBe(false)
    expect(r0.filter((c) => c.planDeck === c.oppDeck)).toHaveLength(20 * 8)
  })

  it("sameModel excludes di=dj and anchor starts at r1", () => {
    expect(cells.filter((c) => c.family === "sameModel").every((c) => c.planModel === c.oppModel && c.planDeck !== c.oppDeck)).toBe(true)
    expect(cells.filter((c) => c.family === "anchor").every((c) => c.round >= 1 && c.oppRound === 0)).toBe(true)
  })
})

describe("enumerateBalancedMeasureCells", () => {
  const cells = enumerateBalancedMeasureCells(MODELS, D, 4)

  it("covers the preregistered unordered matrices without direction duplicates", () => {
    expect(cells.filter((c) => c.family === "sameGeneration")).toHaveLength(3_900)
    expect(cells.filter((c) => c.family === "sameModelGeneration")).toHaveLength(400)
    expect(cells.filter((c) => c.family === "crossModelEndpoint")).toHaveLength(160)
    expect(cells).toHaveLength(4_460)
    expect(cells.reduce((sum, c) => sum + c.games, 0)).toBe(62_440)
    const pairs = cells.filter((c) => c.family === "sameGeneration" && c.round === 0)
      .map((c) => `${c.planModel}/d${c.planDeck}|${c.oppModel}/d${c.oppDeck}`)
    expect(new Set(pairs).size).toBe(780)
  })

  it("allocates seven unique raw seeds per cell and no cross-cell reuse", () => {
    const seeds = cells.flatMap((c) => c.seeds ?? [])
    expect(seeds).toHaveLength(4_460 * 7)
    expect(new Set(seeds).size).toBe(seeds.length)
    expect(cells.every((c) => c.seeds?.length === 7 && c.games === 14)).toBe(true)
  })

  it("small smoke has 20 cells / 280 games", () => {
    const smoke = enumerateBalancedMeasureCells(["A", "B"], 2, 1)
    expect(smoke).toHaveLength(20)
    expect(smoke.reduce((sum, c) => sum + c.games, 0)).toBe(280)
  })
})

describe("measureBatchConfigOf", () => {
  const cells = enumerateMeasureCells(["A", "B"], 2, 1)
  const decks = [{ deckCode: "DECK0" }, { deckCode: "DECK1" }]

  /** 为 cell 涉及的两侧写不可变快照（P6 起 measure 禁止回退 portfolio.json）。 */
  async function writeSnapshots(outRoot: string, cell: MeasureCell): Promise<void> {
    const sides: Array<[string, number, number]> = [
      [cell.planModel, cell.planDeck, cell.round],
      [cell.oppModel, cell.oppDeck, cell.oppRound],
    ]
    for (const [model, deck, round] of sides) {
      const path = join(outRoot, "portfolios", model, "v4.0", String(deck), `portfolio.r${round}.json`)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, "{}\n")
    }
  }

  it("maps a symmetric cell to both generation-specific immutable snapshots", async () => {
    const outRoot = await mkdtemp(join(tmpdir(), "measure-manifest-"))
    try {
      const cell = cells.find(
        (c) => c.family === "symmetric" && c.round === 1 && c.planModel === "A" && c.planDeck === 0 && c.oppModel === "B" && c.oppDeck === 1,
      )!
      await writeSnapshots(outRoot, cell)
      const cfg = measureBatchConfigOf(outRoot, "v4.0", "v4.0.0", decks, cell)
      expect(cfg.portfolio.replaceAll("\\", "/")).toContain("portfolios/A/v4.0/0/portfolio.r1.json")
      expect(cfg.opponent.portfolio.replaceAll("\\", "/")).toContain("portfolios/B/v4.0/1/portfolio.r1.json")
      expect(cfg.opponentDeckCode).toBe("DECK1")
      expect(cfg.games).toBe(MEASURE_DEFAULTS.games.symmetric)
      expect(cfg.alternateFirstPlayer).toBe(true)
      expect(cfg.gameVersion).toBe("v4.0.0")
      expect(cfg.outDir.replaceAll("\\", "/")).toContain("/measure/r1/symmetric/A__d0__vs__B__d1")
      expect(measureCellDir(outRoot, cell).replaceAll("\\", "/")).toBe(cfg.outDir.replaceAll("\\", "/"))
    } finally {
      await rm(outRoot, { recursive: true, force: true })
    }
  })

  it("anchor uses the r0 immutable snapshot on the opponent side", async () => {
    const outRoot = await mkdtemp(join(tmpdir(), "measure-anchor-"))
    try {
      const cell = cells.find((c) => c.family === "anchor" && c.round === 1 && c.planDeck === 1 && c.oppDeck === 0)!
      await writeSnapshots(outRoot, cell)
      const cfg = measureBatchConfigOf(outRoot, "v4.0", "v4.0.0", decks, cell)
      expect(cfg.portfolio.replaceAll("\\", "/")).toContain("portfolios/A/v4.0/1/portfolio.r1.json")
      expect(cfg.opponent.portfolio.replaceAll("\\", "/")).toContain("portfolios/A/v4.0/0/portfolio.r0.json")
    } finally {
      await rm(outRoot, { recursive: true, force: true })
    }
  })

  it("balanced 配置使用显式 seeds 与同 seed 换侧", async () => {
    const outRoot = await mkdtemp(join(tmpdir(), "measure-balanced-"))
    try {
      const cell = enumerateBalancedMeasureCells(["A", "B"], 2, 1)[0]!
      await writeSnapshots(outRoot, cell)
      const cfg = measureBatchConfigOf(outRoot, "v4.0", "v4.0.0", decks, cell)
      expect(cfg.seatPairs).toBe(true)
      expect(cfg.alternateFirstPlayer).toBe(true)
      expect(cfg.seeds).toEqual(cell.seeds!)
      expect(cfg.games).toBe(2 * cfg.seeds!.length)
    } finally {
      await rm(outRoot, { recursive: true, force: true })
    }
  })

  it("缺不可变快照时 fail-fast，绝不回退动态 portfolio.json", async () => {
    const outRoot = await mkdtemp(join(tmpdir(), "measure-missing-"))
    try {
      const cell = cells.find(
        (c) => c.family === "symmetric" && c.round === 1 && c.planModel === "A" && c.planDeck === 0 && c.oppModel === "B" && c.oppDeck === 1,
      )!
      // 只写动态指针（旧行为会回退到它）与 opp 侧快照，own r1 快照缺失 → 必须抛错
      const dynamic = join(outRoot, "portfolios", "A", "v4.0", "0", "portfolio.json")
      await mkdir(dirname(dynamic), { recursive: true })
      await writeFile(dynamic, "{}\n")
      const opp = join(outRoot, "portfolios", "B", "v4.0", "1", "portfolio.r1.json")
      await mkdir(dirname(opp), { recursive: true })
      await writeFile(opp, "{}\n")
      expect(() => measureBatchConfigOf(outRoot, "v4.0", "v4.0.0", decks, cell)).toThrow(/缺少不可变 portfolio 快照.*portfolio\.r1\.json/)
    } finally {
      await rm(outRoot, { recursive: true, force: true })
    }
  })
})

describe("rowsOfSummary / byModelRowsOf", () => {
  const cell: MeasureCell = {
    family: "symmetric",
    round: 2,
    oppRound: 2,
    planModel: "A",
    planDeck: 0,
    oppModel: "B",
    oppDeck: 1,
    games: 2,
    seedBase: 1,
    key: "k",
  }

  it("maps winner relative to the plan side", () => {
    const rows = rowsOfSummary(cell, {
      perGame: [
        { seed: 1, planSide: 0, winner: 0 },
        { seed: 2, planSide: 1, winner: 0 },
        { seed: 3, planSide: 0, winner: null },
      ],
    })
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      p1: "A/d0@r2", p2: "B/d1@r2", winner: "p1", period: 2,
      seed: 1, seedCluster: "seed:1", matchup: "0-vs-1", planSide: 0,
    })
    expect(rows[1]).toMatchObject({ winner: "p2" })
    expect(rows[2]).toMatchObject({ winner: "draw" })
  })

  it("by-model view drops same-model self play and maps to model@r", () => {
    const sameModel: MeasureCell = { ...cell, planModel: "A", oppModel: "A", planDeck: 0, oppDeck: 1 }
    const rows = [
      ...rowsOfSummary(cell, { perGame: [{ seed: 1, planSide: 0, winner: 0 }] }),
      ...rowsOfSummary(sameModel, { perGame: [{ seed: 2, planSide: 0, winner: 0 }] }),
    ]
    const byModel = byModelRowsOf(rows)
    expect(byModel).toHaveLength(1)
    expect(byModel[0]).toMatchObject({ p1: "A@r2", p2: "B@r2", seed: 1, seedCluster: "seed:1", planSide: 0 })
  })

  it("同模型跨代保留两个代际身份，不被误删为自对局", () => {
    const crossGen: MeasureCell = { ...cell, family: "sameModelGeneration", planModel: "A", oppModel: "A", oppDeck: 0, round: 1, oppRound: 0 }
    const rows = rowsOfSummary(crossGen, { perGame: [{ seed: 9, planSide: 1, winner: 1 }] })
    const byModel = byModelRowsOf(rows)
    expect(byModel).toHaveLength(1)
    expect(byModel[0]).toMatchObject({ p1: "A@r1", p2: "A@r0", winner: "p1", planSide: 1 })
  })
})

describe("测量导出身份校验", () => {
  const expected = measurePortfolioIdentityOf({
    generalId: "g1",
    portfolioId: "pf1",
    singles: [{ planId: "s1" }, { planId: "s2" }],
  } as unknown as ResolvedPortfolio)

  it("接受该代 portfolio 的 general 或任一 single，并拒绝错代身份", () => {
    expect(() => assertMeasureTraceIdentity({ planId: "g1", portfolioId: "pf1" }, expected, "game-0")).not.toThrow()
    expect(() => assertMeasureTraceIdentity({ planId: "s2", portfolioId: "pf1" }, expected, "game-0")).not.toThrow()
    expect(() => assertMeasureTraceIdentity({ planId: "g1", portfolioId: "old" }, expected, "game-0")).toThrow("portfolioId")
    expect(() => assertMeasureTraceIdentity({ planId: "old", portfolioId: "pf1" }, expected, "game-0")).toThrow("planId")
    expect(() => assertMeasureTraceIdentity({ planId: "g1" }, expected, "game-0")).toThrow("portfolioId=<missing>")
  })
})
