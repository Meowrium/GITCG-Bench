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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * G4 读数口径测试（纯函数，零 IO）：
 * - DiceType 是类别不是点数：分格只用可用骰数 / 万能骰数两个计数轴，共 15 格；
 * - 不可分类骰面（`unspecified` / `?n`）⇒ 返回 null 并计入剔除，不猜；
 * - 起手骰唯一取数口径 = 首个 `rerollDice` 决策点的 `decisionView.dice`（决策前快照）；
 * - seen/unseen 在 plan × matchup × planSide × 格 内比较；每格每侧不足 8 局报 n/a（null）。
 */

import { describe, expect, it } from "vitest"
import {
  DICE_STRATUM_CELL_LABELS,
  diceIdentityOf,
  diceStratumOf,
  computeDiceStratumShift,
  openingDiceOfTrace,
  parseDiceStratumInput,
  type DiceStratumGameRow,
} from "./dice-stratum.js"

/** 构造 8 骰：`useful` 枚 pyro（含 `omni` 枚 omni），其余 cryo */
function diceOf(useful: number, omni: number): string[] {
  const out: string[] = []
  for (let i = 0; i < omni; i++) out.push("omni")
  for (let i = omni; i < useful; i++) out.push("pyro")
  while (out.length < 8) out.push("cryo")
  return out
}

function rowOf(partial: Partial<DiceStratumGameRow> & { gameId: string; score: number; initialDice: readonly string[] }): DiceStratumGameRow {
  return {
    seed: Number(partial.gameId.replace(/\D/g, "")) || 1,
    planId: "p1",
    matchup: "m1",
    planSide: 0,
    elementSet: ["pyro"],
    ...partial,
  } as DiceStratumGameRow
}

describe("diceStratumOf", () => {
  it("15 格常量齐全且唯一", () => {
    expect(DICE_STRATUM_CELL_LABELS).toHaveLength(15)
    expect(new Set(DICE_STRATUM_CELL_LABELS).size).toBe(15)
    expect(DICE_STRATUM_CELL_LABELS[0]).toBe("u0-1/o0")
    expect(DICE_STRATUM_CELL_LABELS[14]).toBe("u8/o2+")
  })

  it("可用骰数 = 元素集 ∪ omni；万能骰数单列；不把枚举值当和值", () => {
    const stratum = diceStratumOf(diceOf(5, 1), ["pyro"])
    expect(stratum).not.toBeNull()
    expect(stratum!.usefulCount).toBe(5)
    expect(stratum!.omniCount).toBe(1)
    expect(stratum!.offElementCount).toBe(3)
    expect(stratum!.diceCount).toBe(8)
    expect(stratum!.cell).toBe("u4-5/o1")
  })

  it("档位边界：0-1 / 2-3 / 4-5 / 6-7 / 8，万能 0 / 1 / 2+", () => {
    expect(diceStratumOf(diceOf(1, 0), ["pyro"])!.cell).toBe("u0-1/o0")
    expect(diceStratumOf(diceOf(2, 0), ["pyro"])!.cell).toBe("u2-3/o0")
    expect(diceStratumOf(diceOf(3, 0), ["pyro"])!.cell).toBe("u2-3/o0")
    expect(diceStratumOf(diceOf(4, 0), ["pyro"])!.cell).toBe("u4-5/o0")
    expect(diceStratumOf(diceOf(6, 0), ["pyro"])!.cell).toBe("u6-7/o0")
    expect(diceStratumOf(diceOf(8, 0), ["pyro"])!.cell).toBe("u8/o0")
    expect(diceStratumOf(diceOf(2, 2), ["pyro"])!.cell).toBe("u2-3/o2+")
  })

  it("不可分类骰面 ⇒ null（不猜元素）", () => {
    expect(diceStratumOf(["unspecified", "pyro"], ["pyro"])).toBeNull()
    expect(diceStratumOf(["pyro", "?3"], ["pyro"])).toBeNull()
    expect(diceStratumOf([], ["pyro"])).toBeNull()
  })

  it("多元素牌表：元素集内的面都算可用", () => {
    const stratum = diceStratumOf(["pyro", "hydro", "cryo", "omni", "geo", "anemo", "dendro", "electro"], ["pyro", "hydro"])
    expect(stratum!.usefulCount).toBe(3)
    expect(stratum!.cell).toBe("u2-3/o1")
  })
})

describe("diceIdentityOf", () => {
  it("与骰序无关；不可分类返回 null", () => {
    expect(diceIdentityOf(["pyro", "omni", "cryo"])).toBe(diceIdentityOf(["cryo", "pyro", "omni"]))
    expect(diceIdentityOf(["pyro", "unspecified"])).toBeNull()
  })
})

describe("openingDiceOfTrace", () => {
  it("取首个 rerollDice 决策点的决策前骰面", () => {
    const dice = openingDiceOfTrace([
      { method: "chooseActive" },
      { method: "switchHands", decisionView: { dice: ["hydro"] } },
      { method: "rerollDice", decisionView: { dice: ["pyro", "omni", "cryo"] } },
      { method: "rerollDice", decisionView: { dice: ["geo"] } },
    ])
    expect(dice).toEqual(["pyro", "omni", "cryo"])
  })

  it("取不到 / 含脱敏值 / 无 decisionView ⇒ null（不推断）", () => {
    expect(openingDiceOfTrace([{ method: "chooseActive" }])).toBeNull()
    expect(openingDiceOfTrace([{ method: "rerollDice" }])).toBeNull()
    expect(openingDiceOfTrace([{ method: "rerollDice", decisionView: { dice: ["unspecified", "pyro"] } }])).toBeNull()
    expect(openingDiceOfTrace([{ method: "rerollDice", decisionView: { dice: [] } }])).toBeNull()
  })
})

describe("computeDiceStratumShift", () => {
  // 同一格（u4-5/o1）内的两个精确组合：A 与 B
  const compositionA = diceOf(5, 1)
  const compositionB = diceOf(4, 1)

  function ratingGames(count: number, dice: readonly string[], score: number, prefix: string): DiceStratumGameRow[] {
    return Array.from({ length: count }, (_, index) =>
      rowOf({ gameId: prefix + String(index), score, initialDice: dice }),
    )
  }

  it("同格内 seen vs unseen：adjusted 差 = 加权差，coverage = 1，其余 14 格列入 missingCells", () => {
    const report = computeDiceStratumShift({
      planId: "p1",
      ratingGames: [
        ...ratingGames(10, compositionA, 1, "a"),
        ...ratingGames(10, compositionB, 0, "b"),
      ],
      evidenceGames: [rowOf({ gameId: "e0", score: 0.5, initialDice: compositionA })],
    })
    expect(report.adjusted.status).toBe("ok")
    expect(report.adjusted.delta).toBeCloseTo(1, 12)
    expect(report.adjusted.coverage).toBeCloseTo(1, 12)
    expect(report.adjusted.unitsUsed).toBe(1)
    expect(report.input.cellsObserved).toBe(1)
    expect(report.input.missingCells).toHaveLength(14)
    expect(report.raw.delta).toBeCloseTo(1, 12)
    const unit = report.units[0]!
    expect(unit.cell).toBe("u4-5/o1")
    expect(unit.seen.games).toBe(10)
    expect(unit.unseen.games).toBe(10)
    expect(unit.weight).toBe(20)
  })

  it("两个单元反号 ⇒ 按层内局数加权合并为 0（不是简单平均两半的 raw）", () => {
    const report = computeDiceStratumShift({
      planId: "p1",
      ratingGames: [
        ...ratingGames(10, compositionA, 1, "a").map((row) => ({ ...row, matchup: "m1", gameId: "m1-" + row.gameId })),
        ...ratingGames(10, compositionB, 0, "b").map((row) => ({ ...row, matchup: "m1", gameId: "m1-" + row.gameId })),
        ...ratingGames(10, compositionA, 0, "a").map((row) => ({ ...row, matchup: "m2", gameId: "m2-" + row.gameId })),
        ...ratingGames(10, compositionB, 1, "b").map((row) => ({ ...row, matchup: "m2", gameId: "m2-" + row.gameId })),
      ],
      evidenceGames: [
        rowOf({ gameId: "e1", score: 0, initialDice: compositionA, matchup: "m1" }),
        rowOf({ gameId: "e2", score: 0, initialDice: compositionA, matchup: "m2" }),
      ],
    })
    expect(report.raw.delta).toBeCloseTo(0, 12)
    expect(report.adjusted.delta).toBeCloseTo(0, 12)
    expect(report.adjusted.unitsUsed).toBe(2)
    const m1 = report.units.find((unit) => unit.matchup === "m1")!
    const m2 = report.units.find((unit) => unit.matchup === "m2")!
    expect(m1.difference).toBeCloseTo(1, 12)
    expect(m2.difference).toBeCloseTo(-1, 12)
  })

  it("每格每侧不足 8 局 ⇒ 该格 n/a（null），adjusted 报 n/a 且 coverage 为 null", () => {
    const report = computeDiceStratumShift({
      planId: "p1",
      ratingGames: [
        ...ratingGames(4, compositionA, 1, "a"),
        ...ratingGames(10, compositionB, 0, "b"),
      ],
      evidenceGames: [rowOf({ gameId: "e0", score: 0, initialDice: compositionA })],
    })
    expect(report.units[0]!.status).toBe("n/a")
    expect(report.units[0]!.difference).toBeNull()
    expect(report.units[0]!.reason).toBe("insufficient-games-in-an-arm")
    expect(report.adjusted.delta).toBeNull()
    expect(report.adjusted.status).toBe("n/a")
    expect(report.adjusted.reason).toBe("insufficient-games-in-an-arm")
    expect(report.adjusted.coverage).toBeNull()
  })

  it("没有任何 seen ⇒ adjusted 报 n/a（no-unit-with-both-arms），不把差写成 0", () => {
    const report = computeDiceStratumShift({
      planId: "p1",
      ratingGames: [...ratingGames(10, compositionA, 1, "a")],
      evidenceGames: [],
    })
    expect(report.adjusted.delta).toBeNull()
    expect(report.adjusted.reason).toBe("no-unit-with-both-arms")
    expect(report.units[0]!.seen.games).toBe(0)
  })

  it("不可分类骰面计入 skippedUnclassified，不进入任何格", () => {
    const report = computeDiceStratumShift({
      planId: "p1",
      ratingGames: [
        ...ratingGames(2, compositionA, 1, "a"),
        rowOf({ gameId: "bad1", score: 1, initialDice: ["unspecified", "pyro"] }),
        rowOf({ gameId: "bad2", score: 1, initialDice: ["?7", "pyro"] }),
      ],
      evidenceGames: [],
    })
    expect(report.input.skippedUnclassified).toBe(2)
    expect(report.input.cellsObserved).toBe(1)
  })
})

describe("parseDiceStratumInput", () => {
  const game = {
    gameId: "g1",
    seed: 3,
    planId: "p1",
    matchup: "m1",
    planSide: 0,
    score: 1,
    initialDice: ["pyro", "omni"],
    elementSet: ["pyro"],
  }

  it("接受合法输入", () => {
    const parsed = parseDiceStratumInput({
      schema: "plan-dice-stratum/1",
      planId: "p1",
      ratingGames: [game],
      evidenceGames: [{ ...game, gameId: "e1" }],
    })
    expect(parsed.errors).toEqual([])
    expect(parsed.input?.ratingGames).toHaveLength(1)
  })

  it("拒绝错误 schema / 非法 score / ratingGames 内重复 gameId / 缺数组", () => {
    expect(parseDiceStratumInput({ schema: "x", ratingGames: [game], evidenceGames: [] }).input).toBeNull()
    const badScore = parseDiceStratumInput({
      schema: "plan-dice-stratum/1",
      ratingGames: [{ ...game, score: 2 }],
      evidenceGames: [],
    })
    expect(badScore.errors.some((message) => message.includes("score"))).toBe(true)
    const duplicate = parseDiceStratumInput({
      schema: "plan-dice-stratum/1",
      ratingGames: [game, { ...game }],
      evidenceGames: [],
    })
    expect(duplicate.errors.some((message) => message.includes("重复"))).toBe(true)
    const missing = parseDiceStratumInput({ schema: "plan-dice-stratum/1", ratingGames: [game] })
    expect(missing.errors.some((message) => message.includes("evidenceGames"))).toBe(true)
  })
})
