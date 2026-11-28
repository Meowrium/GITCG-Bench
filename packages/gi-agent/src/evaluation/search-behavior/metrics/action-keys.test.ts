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

import { describe, expect, it } from "vitest"
import {
  canonicalScoredActions,
  compareActionKeys,
  deriveTieSet,
  scoresTie,
  sortActionKeys,
  tieTolerance,
  topScoredAction,
} from "./action-keys.js"

describe("compareActionKeys", () => {
  it("按 UTF-8 字节序，而不是 UTF-16 码元序", () => {
    // U+FF5E（全角波浪）在 UTF-16 码元序里小于 U+1F600（emoji），
    // 但 UTF-8 字节序相反：emoji 的首字节 0xF0 大于 0xEF。
    expect(compareActionKeys("\u{1F600}", "\u{FF5E}")).toBeGreaterThan(0)
  })

  it("纯 ASCII 键与字典序一致", () => {
    const keys = ["b", "a10", "a2", "a"]
    expect(sortActionKeys(keys)).toEqual(["a", "a10", "a2", "b"])
  })

  it("前缀短的排在前", () => {
    expect(compareActionKeys("abc", "abcd")).toBeLessThan(0)
  })
})

describe("冻结容差", () => {
  it("按 max(1, |a|, |b|) 缩放", () => {
    expect(tieTolerance(0.5, 0.5)).toBeCloseTo(1e-9, 12)
    expect(tieTolerance(1000, 999)).toBeCloseTo(1e-6, 12)
  })

  it("1e-12 的差在容差内判并列，1e-6 的差不判", () => {
    expect(scoresTie(0.5, 0.5 + 1e-12)).toBe(true)
    expect(scoresTie(0.5, 0.5 + 1e-6)).toBe(false)
  })

  it("非有限分数显式报错，不静默丢弃", () => {
    expect(() => canonicalScoredActions({ a: Number.NaN })).toThrow(/non-finite/)
  })
})

describe("deriveTieSet / topScoredAction", () => {
  it("并列集合按 actionKey 字节序返回，首项稳定", () => {
    const scored = canonicalScoredActions({ c: 1, a: 1, b: 0.5 })
    expect(deriveTieSet(scored)).toEqual(["a", "c"])
    expect(topScoredAction(scored)?.actionKey).toBe("a")
  })

  it("插入顺序不影响并列集合", () => {
    const first = canonicalScoredActions({ c: 1, a: 1 })
    const second = canonicalScoredActions({ a: 1, c: 1 })
    expect(deriveTieSet(first)).toEqual(deriveTieSet(second))
  })

  it("空输入返回空并列集合（不是默认第一名）", () => {
    expect(deriveTieSet([])).toEqual([])
    expect(topScoredAction([])).toBeNull()
  })
})
