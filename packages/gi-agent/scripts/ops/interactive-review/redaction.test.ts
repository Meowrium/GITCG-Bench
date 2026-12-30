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
 * 脱敏单测（P0-3 的隐私验收：私有信息按玩家视角脱敏）。
 */

import { describe, expect, it } from "vitest"
import {
  detectPrivateLeaks,
  playersOf,
  redactForEvidence,
  redactStateForSide,
  stateSummaryOf,
} from "./redaction.js"
import { stateFor } from "./fixtures/builders.js"

describe("detectPrivateLeaks", () => {
  it("引擎口径（对手骰全 UNSPECIFIED、手牌 defId=0）检不出泄漏", () => {
    expect(detectPrivateLeaks(stateFor(0), 0)).toEqual([])
    expect(detectPrivateLeaks(stateFor(1), 1)).toEqual([])
  })

  it("上游把对手骰面/手牌构成泄漏进来时点名两处", () => {
    const leaks = detectPrivateLeaks(stateFor(0, { leakOpponent: true }), 0)
    expect(leaks.length).toBe(2)
    expect(leaks[0]).toContain("players[1].dice")
    expect(leaks[1]).toContain("players[1].handCard")
  })
})

describe("redactStateForSide", () => {
  it("本人面原样保留，对手面归零但数量不变", () => {
    const raw = stateFor(0, { leakOpponent: true })
    const view = redactStateForSide(raw, 0) as Record<string, any>
    const [self, opp] = playersOf(view) as Record<string, any>[]
    expect(self.dice).toEqual([8, 6, 6, 7, 3, 4, 5, 1])
    expect(self.handCard.map((c: any) => c.definitionId)).toEqual([321001, 322008])
    expect(opp.dice).toEqual([0, 0, 0, 0, 0])
    expect(opp.handCard.length).toBe(5)
    expect(opp.handCard.every((c: any) => c.definitionId === 0)).toBe(true)
    // 对手角色公开信息（hp/energy）不许抹掉
    expect(opp.character[0].health).toBe(8)
    // 抹完再查必须干净
    expect(detectPrivateLeaks(view, 0)).toEqual([])
  })

  it("从 side 1 视角时，被抹的是 players[0]", () => {
    const view = redactStateForSide(stateFor(1, { leakOpponent: true }), 1) as Record<string, any>
    const [opp, self] = playersOf(view) as Record<string, any>[]
    expect(opp.dice.every((d: number) => d === 0)).toBe(true)
    expect(self.dice).toEqual([8, 8, 2])
  })
})

describe("redactForEvidence", () => {
  it("报告写清口径与泄漏检出数，摘要落双方数量", () => {
    const { stateView, stateSummary, report } = redactForEvidence(stateFor(0, { leakOpponent: true }), 0, "api/mcp/0/state")
    expect(stateView).not.toBeNull()
    expect(report.viewSide).toBe(0)
    expect(report.opponentPrivate).toBe("counts-only")
    expect(report.leaksDetected.length).toBe(2)
    expect(report.note).toContain("归零")
    expect(stateSummary?.selfDiceTotal).toBe(8)
    expect(stateSummary?.selfHandCount).toBe(2)
    expect(stateSummary?.oppDiceCount).toBe(5)
    expect(stateSummary?.oppHandCount).toBe(5)
    expect(stateSummary?.selfCharacters?.[0].defId).toBe(2201)
    expect(stateSummary?.oppCharacters?.[0].defId).toBe(1605)
  })

  it("没有 state 时留 null 与说明，不编造", () => {
    const { stateView, stateSummary, report } = redactForEvidence(null, 0)
    expect(stateView).toBeNull()
    expect(stateSummary).toBeNull()
    expect(report.opponentPrivate).toBe("absent")
    expect(report.note).toContain("没有取得 state")
  })

  it("骰面短名按引擎枚举解码（8 = omni）", () => {
    const summary = stateSummaryOf(redactStateForSide(stateFor(0), 0), 0)
    expect(summary?.selfDice).toEqual(["omni", "geo", "geo", "dendro", "pyro", "electro", "anemo", "cryo"])
  })
})
