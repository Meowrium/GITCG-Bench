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
 * opening-candidate-plan 单测（纯函数、零 IO）：
 *
 * 1. 候选只改首发 `characterDefId`，其余 chooseActive 条目（fallback/条件序列）逐字段保留；
 * 2. `reason` 与 `plan:opening-probe` 的候选构造逐字相同（同内容 ⇒ 同 planId ⇒ T1 测的候选
 *    与 T2 held-out 跑的计划是同一个对象）；
 * 3. 物化计划的 `planId` = 内容重算值；`planId` 不进内容寻址；
 * 4. `opening` / `chooseActive` 缺失或空数组 ⇒ null。
 */

import { describe, expect, it } from "vitest"
import { chooseActiveCandidatePlanOf, chooseActiveEntriesOf } from "./opening-candidate-plan.js"
import { computePlanId } from "./validate.js"

function planOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "game-plan-v1",
    planId: "base00000000",
    context: { deckCode: "FZDhyUAN", gameVersion: "v4.8.0" },
    opening: {
      chooseActive: [
        { characterDefId: 1104, reason: "base first active" },
        { characterDefId: 1507, when: { round: 3 }, reason: "fallback" },
      ],
    },
    rules: [{ id: "r1", then: { action_case: "useSkill", skill_def_id: 11042 } }],
    ...over,
  }
}

describe("chooseActiveEntriesOf / 物化", () => {
  it("只改首发 characterDefId，fallback 条目与 reason 保留", () => {
    const base = planOf()
    const entries = chooseActiveEntriesOf(base, 2203) as Record<string, unknown>[]
    expect(entries).toHaveLength(2)
    expect(entries[0]?.characterDefId).toBe(2203)
    expect(entries[0]?.reason).toContain("first active = 2203")
    expect(entries[1]).toEqual({ characterDefId: 1507, when: { round: 3 }, reason: "fallback" })
    // 基线不得被就地修改（纯函数）
    expect((base.opening as Record<string, unknown>).chooseActive).toEqual([
      { characterDefId: 1104, reason: "base first active" },
      { characterDefId: 1507, when: { round: 3 }, reason: "fallback" },
    ])
  })

  it("物化计划 planId = 内容重算；其余节点逐字段保留", () => {
    const base = planOf()
    const materialized = chooseActiveCandidatePlanOf(base, 2203)
    expect(materialized).not.toBeNull()
    if (materialized === null) return
    expect(materialized.plan.planId).toBe(materialized.planId)
    expect(computePlanId(materialized.plan as never)).toBe(materialized.planId)
    expect(materialized.plan.rules).toEqual(base.rules)
    expect(materialized.plan.context).toEqual(base.context)
    // planId 不进内容寻址：只改 planId 字段不改变重算值
    expect(computePlanId({ ...materialized.plan, planId: "other0000000" } as never)).toBe(materialized.planId)
    // 不同候选 → 不同 planId
    const other = chooseActiveCandidatePlanOf(base, 1507)
    expect(other?.planId).not.toBe(materialized.planId)
  })

  it("opening / chooseActive 缺失或空数组 ⇒ null", () => {
    expect(chooseActiveEntriesOf({}, 2203)).toBeNull()
    expect(chooseActiveEntriesOf({ opening: {} }, 2203)).toBeNull()
    expect(chooseActiveEntriesOf({ opening: { chooseActive: [] } }, 2203)).toBeNull()
    expect(chooseActiveCandidatePlanOf({} as Record<string, unknown>, 2203)).toBeNull()
  })
})
