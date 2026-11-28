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
 * 受控恢复 B3 收尾提示的纯函数测试：
 * - 剩余 >2 不触发；剩余 ≤2 且正式门通过 → 明确的 bare-final 提示；
 * - 最后一轮（remaining=0）→ 更强的 LAST turn 提示；
 * - 工作树未通过正式门 → null（继续给真实错误，不诱导提交无效 final）。
 */
import { describe, expect, it } from "vitest"
import { closingNudgeText, CLOSING_NUDGE_LAST_TURN, CLOSING_NUDGE_NEXT_TURN } from "./closing-nudge.js"

describe("closingNudgeText（受控恢复 B3）", () => {
  it("剩余 >2：不触发", () => {
    expect(closingNudgeText({ remaining: 3, formalGatePassed: true })).toBeNull()
    expect(closingNudgeText({ remaining: 10, formalGatePassed: true })).toBeNull()
  })

  it("剩余 ≤2 且正式门通过：要求下一次提交 bare final", () => {
    expect(closingNudgeText({ remaining: 2, formalGatePassed: true })).toBe(CLOSING_NUDGE_NEXT_TURN)
    expect(closingNudgeText({ remaining: 1, formalGatePassed: true })).toBe(CLOSING_NUDGE_NEXT_TURN)
    expect(CLOSING_NUDGE_NEXT_TURN).toContain("bare final")
  })

  it("最后一轮（remaining=0）：更强的收尾提示", () => {
    expect(closingNudgeText({ remaining: 0, formalGatePassed: true })).toBe(CLOSING_NUDGE_LAST_TURN)
    expect(CLOSING_NUDGE_LAST_TURN).toContain("LAST turn")
    expect(CLOSING_NUDGE_LAST_TURN).toContain("action\":\"final")
  })

  it("工作树未通过正式门：不诱导（返回 null）", () => {
    expect(closingNudgeText({ remaining: 2, formalGatePassed: false })).toBeNull()
    expect(closingNudgeText({ remaining: 0, formalGatePassed: false })).toBeNull()
  })
})
