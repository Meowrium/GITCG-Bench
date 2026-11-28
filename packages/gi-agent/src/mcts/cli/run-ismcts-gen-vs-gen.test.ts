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
 * gen-vs-gen 的种子域契约：两副牌 / 骰流分别走 shuffle / dice，两侧 ISMCTS
 * 都走 `search` 域并按物理侧做固定 XOR；`policy` 域不参与搜索。
 *
 * 同 raw seed 必须给出同一份清单与同两侧搜索种子，这是本入口可复现的前提。
 */

import { describe, expect, it } from "vitest"
import {
  GEN_VS_GEN_SEARCH_SEED_SCHEME,
  GEN_VS_GEN_SIDE_SEARCH_XOR,
  genVsGenSeedPlan,
} from "./gen-vs-gen-seeds.js"

describe("genVsGenSeedPlan", () => {
  it("同 raw seed ⇒ 同清单与同两侧搜索种子", () => {
    const a = genVsGenSeedPlan(20261104)
    const b = genVsGenSeedPlan(20261104)
    expect(a).toEqual(b)
    expect(a.derivation.seeds).toEqual(b.derivation.seeds)
    expect(a.sideSearchSeeds[0]).toBe(b.sideSearchSeeds[0])
    expect(a.sideSearchSeeds[1]).toBe(b.sideSearchSeeds[1])
  })

  it("两侧搜索种子来自 search 域 + 固定 side XOR（不走 policy 域）", () => {
    for (const rawSeed of [1, 2, 99, 20261104, 123456]) {
      const plan = genVsGenSeedPlan(rawSeed)
      const base = plan.derivation.seeds.search
      expect(plan.sideSearchSeeds[0]).toBe((base ^ GEN_VS_GEN_SIDE_SEARCH_XOR[0]) >>> 0)
      expect(plan.sideSearchSeeds[1]).toBe((base ^ GEN_VS_GEN_SIDE_SEARCH_XOR[1]) >>> 0)
      // 两侧不同：否则 new/old 两条搜索流会完全重合
      expect(plan.sideSearchSeeds[0]).not.toBe(plan.sideSearchSeeds[1])
      // 清单里仍保留 policy 域供策略玩家使用，但搜索种子不等于 policy 值
      expect(plan.derivation.seeds.policy).toHaveLength(2)
      expect(plan.derivation.seeds.search).toBe(base)
    }
  })

  it("同 raw seed 跨调用重复构造 100 次结果一致", () => {
    const first = genVsGenSeedPlan(4242)
    for (let i = 0; i < 100; i++) {
      const again = genVsGenSeedPlan(4242)
      expect(again.derivation).toEqual(first.derivation)
      expect(again.sideSearchSeeds[0]).toBe(first.sideSearchSeeds[0])
      expect(again.sideSearchSeeds[1]).toBe(first.sideSearchSeeds[1])
    }
  })

  it("相邻 raw seed 的两侧搜索种子不复用", () => {
    const seen = new Set<number>()
    for (let rawSeed = 1; rawSeed <= 100; rawSeed++) {
      const plan = genVsGenSeedPlan(rawSeed)
      for (const seed of [plan.sideSearchSeeds[0], plan.sideSearchSeeds[1]]) {
        expect(seen.has(seed)).toBe(false)
        seen.add(seed)
      }
    }
    expect(seen.size).toBe(200)
  })

  it("产物可核对的 scheme 与 deriveVersion 存在", () => {
    expect(GEN_VS_GEN_SEARCH_SEED_SCHEME).toBe("search-axis-xor-side-0x1111/0x2222")
    const plan = genVsGenSeedPlan(7)
    expect(plan.derivation.deriveVersion).toBeGreaterThanOrEqual(1)
    expect(plan.rawSeed).toBe(7)
  })
})
