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

/** B7-a 精确模型与预算：骰面多项分布 / 超几何抽牌 / 引擎座位事实 / 拒收路径。 */

import { describe, expect, it } from "vitest"
import {
  CHANCE_DICE_FACES,
  CHANCE_ENUM_BUDGET,
  CHANCE_MODEL_GUARDS,
  CHANCE_MODEL_REGISTRY,
  diceRollOutcomes,
  drawOutcomes,
  evaluateChanceModel,
  isRegisteredChanceModel,
  roundFirstMoverOutcomes,
} from "./chance-models.js"

function sumOf(outcome: ReturnType<typeof diceRollOutcomes>): number {
  if (outcome.kind !== "outcomes") throw new Error("期望 outcomes，得到 " + outcome.reason)
  return outcome.outcomes.reduce((acc, entry) => acc + entry.probability, 0)
}

describe("diceRoll：多项分布精确枚举", () => {
  it("n=0 ⇒ 单个结果 p=1", () => {
    const outcome = diceRollOutcomes({ diceCount: 0 })
    expect(outcome.kind).toBe("outcomes")
    if (outcome.kind !== "outcomes") return
    expect(outcome.outcomes).toHaveLength(1)
    expect(outcome.outcomes[0]!.probability).toBe(1)
  })

  it("n=1 ⇒ 8 种骰面各 1/8，和 = 1", () => {
    const outcome = diceRollOutcomes({ diceCount: 1 })
    if (outcome.kind !== "outcomes") throw new Error("期望 outcomes")
    expect(outcome.outcomes).toHaveLength(CHANCE_DICE_FACES.length)
    for (const entry of outcome.outcomes) expect(entry.probability).toBeCloseTo(1 / 8, 12)
    expect(sumOf(outcome)).toBeCloseTo(1, 12)
  })

  it("n=2 ⇒ 弱组合 C(9,7)=36 个结果，和 = 1（精确，不抽样）", () => {
    const outcome = diceRollOutcomes({ diceCount: 2 })
    if (outcome.kind !== "outcomes") throw new Error("期望 outcomes")
    expect(outcome.outcomes).toHaveLength(36)
    expect(sumOf(outcome)).toBeCloseTo(1, 12)
    // 同面双骰概率 = 1/64；异面 = 2/64
    const double = outcome.outcomes.find((entry) => entry.key === "2,0,0,0,0,0,0,0")!
    expect(double.probability).toBeCloseTo(1 / 64, 12)
    const mixed = outcome.outcomes.find((entry) => entry.key === "1,1,0,0,0,0,0,0")!
    expect(mixed.probability).toBeCloseTo(2 / 64, 12)
  })

  it("超预算 ⇒ budget-exceeded（不抽样降级）", () => {
    const outcome = diceRollOutcomes({ diceCount: 12 })
    expect(outcome.kind).toBe("rejected")
    if (outcome.kind !== "rejected") return
    expect(outcome.reason).toBe("budget-exceeded")
    expect(outcome.detail).toContain(String(CHANCE_ENUM_BUDGET))
  })

  it("非法 diceCount ⇒ invalid-input", () => {
    expect(diceRollOutcomes({ diceCount: -1 }).kind).toBe("rejected")
    expect(diceRollOutcomes({ diceCount: 1.5 }).kind).toBe("rejected")
  })
})

describe("draw：超几何精确枚举", () => {
  it("P(0 张命中) = C(27,5)/C(30,5)，和 = 1", () => {
    const outcome = drawOutcomes({ deckSize: 30, targetCopies: 3, drawCount: 5 })
    if (outcome.kind !== "outcomes") throw new Error("期望 outcomes")
    expect(sumOf(outcome)).toBeCloseTo(1, 12)
    const zero = outcome.outcomes.find((entry) => entry.key === "0")!
    // C(27,5)/C(30,5) = 80730/142506
    expect(zero.probability).toBeCloseTo(80730 / 142506, 12)
  })

  it("剩余副本未知/不自洽 ⇒ 拒收（未知牌表不得默认均匀）", () => {
    const overDraw = drawOutcomes({ deckSize: 5, targetCopies: 1, drawCount: 6 })
    expect(overDraw.kind).toBe("rejected")
    if (overDraw.kind === "rejected") expect(overDraw.reason).toBe("unavailable-input")

    const badCopies = drawOutcomes({ deckSize: 3, targetCopies: 4, drawCount: 1 })
    expect(badCopies.kind).toBe("rejected")
    if (badCopies.kind === "rejected") expect(badCopies.reason).toBe("invalid-input")

    const empty = drawOutcomes({ deckSize: 0, targetCopies: 0, drawCount: 0 })
    expect(empty.kind).toBe("rejected")
    if (empty.kind === "rejected") expect(empty.reason).toBe("unavailable-input")
  })
})

describe("roundFirstMover：引擎事实（不是 50/50）", () => {
  it("firstMover=0/1 ⇒ 单结果 p=1（不是 0.5）", () => {
    for (const firstMover of [0, 1] as const) {
      const outcome = roundFirstMoverOutcomes({ firstMover })
      if (outcome.kind !== "outcomes") throw new Error("期望 outcomes")
      expect(outcome.outcomes).toEqual([{ key: String(firstMover), probability: 1 }])
    }
  })

  it("缺事实 ⇒ unavailable-input（不猜 1/2）", () => {
    const outcome = roundFirstMoverOutcomes({ firstMover: undefined })
    expect(outcome.kind).toBe("rejected")
    if (outcome.kind === "rejected") expect(outcome.reason).toBe("unavailable-input")
  })
})

describe("注册表与统一入口", () => {
  it("三个模型均注册 v1", () => {
    expect(Object.keys(CHANCE_MODEL_REGISTRY).sort()).toEqual(["diceRoll", "draw", "roundFirstMover"])
    expect(isRegisteredChanceModel({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 })).toBe(true)
    expect(isRegisteredChanceModel({ kind: "diceRoll", model: "uniform-dice-types/1", version: 2 })).toBe(false)
    expect(isRegisteredChanceModel({ kind: "draw", model: "made-up/1", version: 1 })).toBe(false)
  })

  it("未注册模型 ⇒ unknown-model（不给均匀兜底）", () => {
    const outcome = evaluateChanceModel({ kind: "draw", model: "made-up/1", version: 1 }, { deck: { deckSize: 10, targetCopies: 1, drawCount: 1 } })
    expect(outcome.kind).toBe("rejected")
    if (outcome.kind === "rejected") expect(outcome.reason).toBe("unknown-model")
  })

  it("输入缺失 ⇒ unavailable-input", () => {
    const noDice = evaluateChanceModel({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1 }, {})
    if (noDice.kind === "rejected") expect(noDice.reason).toBe("unavailable-input")
    const noDeck = evaluateChanceModel({ kind: "draw", model: "hypergeometric-draw/1", version: 1 }, {})
    if (noDeck.kind === "rejected") expect(noDeck.reason).toBe("unavailable-input")
    const noSeat = evaluateChanceModel({ kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 }, {})
    if (noSeat.kind === "rejected") expect(noSeat.reason).toBe("unavailable-input")
  })

  it("护栏点名：零抽样 / 预算拒收 / 未注册拒收 / 座位不是 50-50", () => {
    const guards = CHANCE_MODEL_GUARDS.join("\n")
    for (const needle of ["零抽样", "budget-exceeded", "unknown-model", "不是 50/50", "unavailable-input"]) {
      expect(guards).toContain(needle)
    }
  })
})
