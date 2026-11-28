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

/**
 * 逐局视角判据（唯一来源）单测：`trace.side` 优先、缺失 / 非法回落文件侧。
 * `alternateFirstPlayer` 下 `trace.side` 与请求侧逐局不同，判据错 ⇒ self/opponent 全场反转。
 */

import { describe, expect, it } from "vitest"
import { perspectiveSideOf, playerSideOf } from "./perspective.js"

describe("playerSideOf（纯判据）", () => {
  it("0 / 1 合法 ⇒ 原值", () => {
    expect(playerSideOf(0)).toBe(0)
    expect(playerSideOf(1)).toBe(1)
  })

  it("缺失 / 非法 ⇒ null（不落键，消费侧回落请求侧）", () => {
    for (const bad of [undefined, null, 2, -1, "0", "1", true, {}, [], Number.NaN]) {
      expect(playerSideOf(bad)).toBeNull()
    }
  })
})

describe("perspectiveSideOf（逐局视角 = trace.side ?? 文件侧）", () => {
  it("trace.side 合法时恒优先于文件侧（双向都试）", () => {
    expect(perspectiveSideOf(0, 0)).toBe(0)
    expect(perspectiveSideOf(1, 1)).toBe(1)
    // 交替局：请求侧 0 但该局执舵侧 1（旧口径错配点）
    expect(perspectiveSideOf(1, 0)).toBe(1)
    expect(perspectiveSideOf(0, 1)).toBe(0)
  })

  it("trace.side 缺失 / 非法 ⇒ 回落文件侧（旧产物、手工语料逐字节不变）", () => {
    expect(perspectiveSideOf(undefined, 0)).toBe(0)
    expect(perspectiveSideOf(undefined, 1)).toBe(1)
    expect(perspectiveSideOf(null, 0)).toBe(0)
    expect(perspectiveSideOf("1", 0)).toBe(0)
    expect(perspectiveSideOf(2, 1)).toBe(1)
  })
})
