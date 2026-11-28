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
  binomialTail,
  probSingleElementAtLeast,
  probElementOrOmniAtLeast,
  probHoldAtLeastOne,
  usefulProbAfterReroll,
  probUsefulAfterReroll,
  probSameColorCostAtLeast,
  probSameColorCostAfterReroll,
  sameColorCostRows,
  formatDicePriorMarkdown,
} from "./dice-prior.js"

describe("dice-prior: 二项尾概率", () => {
  it("已知值：8 骰指定元素/元素+万能的尾概率", () => {
    // Binomial(8, 1/8)
    expect(probSingleElementAtLeast(8, 1)).toBeCloseTo(0.6564, 3)
    expect(probSingleElementAtLeast(8, 2)).toBeCloseTo(0.2637, 3)
    expect(probSingleElementAtLeast(8, 3)).toBeCloseTo(0.0673, 3)
    // Binomial(8, 1/4)
    expect(probElementOrOmniAtLeast(8, 2)).toBeCloseTo(0.6329, 3)
    expect(probElementOrOmniAtLeast(8, 3)).toBeCloseTo(0.3215, 3)
    expect(probElementOrOmniAtLeast(8, 4)).toBeCloseTo(0.1138, 3)
  })

  it("边界：k<=0 为 1，k>n 为 0，n=0 时 k>=1 为 0", () => {
    expect(binomialTail(8, 0.25, 0)).toBe(1)
    expect(binomialTail(0, 0.25, 0)).toBe(1)
    expect(binomialTail(8, 0.25, 9)).toBe(0)
    expect(binomialTail(0, 0.25, 1)).toBe(0)
  })

  it("单调性：k 增则概率不增，n 增则概率不减", () => {
    for (let k = 1; k < 8; k++) {
      expect(probElementOrOmniAtLeast(8, k + 1)).toBeLessThanOrEqual(probElementOrOmniAtLeast(8, k))
    }
    for (let n = 1; n < 8; n++) {
      expect(probElementOrOmniAtLeast(n + 1, 3)).toBeGreaterThanOrEqual(probElementOrOmniAtLeast(n, 3))
    }
  })
})

describe("dice-prior: reroll 一次后", () => {
  it("单骰可用概率 q = p(2-p)", () => {
    expect(usefulProbAfterReroll(2)).toBeCloseTo(0.4375, 6) // 元素+万能
    expect(usefulProbAfterReroll(3)).toBeCloseTo(0.609375, 6) // 2 元素队
    expect(usefulProbAfterReroll(4)).toBeCloseTo(0.75, 6) // 3 元素队
  })

  it("reroll 后概率严格高于裸 roll", () => {
    for (let k = 1; k <= 6; k++) {
      expect(probUsefulAfterReroll(8, k, 2)).toBeGreaterThan(probElementOrOmniAtLeast(8, k))
    }
  })
})

describe("dice-prior: 超几何估牌（probHoldAtLeastOne）", () => {
  it("已知值：30 张未见牌、携带 2 张、手牌 5 → 1 − C(28,5)/C(30,5)", () => {
    // P = 1 − (25·24)/(30·29) = 1 − 600/870 ≈ 0.3103
    expect(probHoldAtLeastOne(30, 5, 2)).toBeCloseTo(0.310, 3)
    // 手牌 3：1 − (27·26)/(30·29) = 168/870 ≈ 0.1931
    expect(probHoldAtLeastOne(30, 3, 2)).toBeCloseTo(0.193, 3)
    // 手牌 1：k/U
    expect(probHoldAtLeastOne(30, 1, 1)).toBeCloseTo(1 / 30, 6)
    expect(probHoldAtLeastOne(30, 1, 2)).toBeCloseTo(2 / 30, 6)
  })

  it("边界：k<=0 或 h<=0 为 0；U−k < h 为 1（鸽笼）；k>U 钳制", () => {
    expect(probHoldAtLeastOne(30, 5, 0)).toBe(0)
    expect(probHoldAtLeastOne(30, 0, 2)).toBe(0)
    expect(probHoldAtLeastOne(0, 5, 2)).toBe(0)
    expect(probHoldAtLeastOne(10, 5, 8)).toBe(1) // 未见 10 张里藏 8 张，手牌 5 必含
    expect(probHoldAtLeastOne(30, 5, 35)).toBe(1) // k>U 按 U 钳制
  })

  it("单调性：携带数 k 增则概率不减，手牌 h 增则概率不减", () => {
    for (let k = 1; k < 4; k++) {
      expect(probHoldAtLeastOne(30, 5, k + 1)).toBeGreaterThanOrEqual(probHoldAtLeastOne(30, 5, k))
    }
    for (let h = 1; h < 8; h++) {
      expect(probHoldAtLeastOne(30, h + 1, 2)).toBeGreaterThanOrEqual(probHoldAtLeastOne(30, h, 2))
    }
  })
})

describe("dice-prior: 同色费用（costSame / Aligned）", () => {
  it("已知精确值：n=8 直接掷出（对账 output/dice-samecolor-probe/REPORT.md ①）", () => {
    // 精确有理数：14390776/16777216 = 1798847/2097152
    expect(probSameColorCostAtLeast(8, 3)).toBeCloseTo(1798847 / 2097152, 12)
    expect(probSameColorCostAtLeast(8, 3)).toBeCloseTo(0.857757, 4)
    expect(probSameColorCostAtLeast(8, 4)).toBeCloseTo(0.470131, 4)
    // 精确有理数：7887496/16777216 = 985937/2097152
    expect(probSameColorCostAtLeast(8, 4)).toBeCloseTo(985937 / 2097152, 12)
    // k=1 恒真；k=2 鸽笼：8 骰落 7 元素（m=0）必有同元素 ≥2，m≥1 时任一在场元素 c+m ≥2
    expect(probSameColorCostAtLeast(8, 1)).toBe(1)
    expect(probSameColorCostAtLeast(8, 2)).toBe(1)
  })

  it("已知精确值：n=8 一次全额重掷后（保留最大众数元素组 + 全部万能）", () => {
    // 精确有理数：33818437643/34359738368
    expect(probSameColorCostAfterReroll(8, 3)).toBeCloseTo(33818437643 / 34359738368, 12)
    expect(probSameColorCostAfterReroll(8, 3)).toBeCloseTo(0.984246, 4)
    expect(probSameColorCostAfterReroll(8, 4)).toBeCloseTo(0.853429, 4)
    // 精确有理数：117294415247/137438953472
    expect(probSameColorCostAfterReroll(8, 4)).toBeCloseTo(117294415247 / 137438953472, 12)
    expect(probSameColorCostAfterReroll(8, 1)).toBe(1)
    expect(probSameColorCostAfterReroll(8, 2)).toBe(1)
  })

  it("回归钉：同色口径 ≠ probElementOrOmniAtLeast（指定元素口径），禁止混用", () => {
    // 指定元素+omni：单骰可用面 2/8 ⇒ 0.3214569；同色是 7 元素并 ⇒ 0.857757（2.67 倍）
    expect(probElementOrOmniAtLeast(8, 3)).toBeCloseTo(0.3214569, 6)
    expect(probSameColorCostAtLeast(8, 3)).not.toBeCloseTo(probElementOrOmniAtLeast(8, 3), 2)
    expect(probSameColorCostAtLeast(8, 3) / probElementOrOmniAtLeast(8, 3)).toBeCloseTo(2.6683, 3)
    for (const k of [1, 2, 3, 4]) {
      expect(probSameColorCostAtLeast(8, k)).toBeGreaterThan(probElementOrOmniAtLeast(8, k))
    }
  })

  it("边界：k<=0 为 1；k>n 为 0（c_e+m ≤ n 恒成立）；n 全 0 向量退化", () => {
    for (const n of [0, 1, 8]) {
      expect(probSameColorCostAtLeast(n, 0)).toBe(1)
      expect(probSameColorCostAfterReroll(n, 0)).toBe(1)
      expect(probSameColorCostAtLeast(n, -1)).toBe(1)
      expect(probSameColorCostAfterReroll(n, -1)).toBe(1)
      expect(probSameColorCostAtLeast(n, n + 1)).toBe(0)
      expect(probSameColorCostAfterReroll(n, n + 1)).toBe(0)
    }
    expect(probSameColorCostAtLeast(0, 1)).toBe(0)
    expect(probSameColorCostAfterReroll(0, 1)).toBe(0)
    expect(probSameColorCostAtLeast(1, 1)).toBe(1)
  })

  it("单调性：k 增不增；afterReroll ≥ direct（保留策略不破坏已满足局面）", () => {
    for (let n = 1; n <= 8; n++) {
      for (let k = 1; k < n; k++) {
        expect(probSameColorCostAtLeast(n, k + 1)).toBeLessThanOrEqual(probSameColorCostAtLeast(n, k))
        expect(probSameColorCostAfterReroll(n, k + 1)).toBeLessThanOrEqual(probSameColorCostAfterReroll(n, k))
      }
      for (let k = 1; k <= n; k++) {
        const d = probSameColorCostAtLeast(n, k)
        const a = probSameColorCostAfterReroll(n, k)
        expect(d).toBeGreaterThanOrEqual(0)
        expect(d).toBeLessThanOrEqual(1)
        expect(a).toBeGreaterThanOrEqual(d)
        expect(a).toBeLessThanOrEqual(1)
      }
    }
  })

  it("sameColorCostRows：形状与逐格数值一致（缺省 n=8, k ≤ 4）", () => {
    const rows = sameColorCostRows()
    expect(rows.map((r) => r.k)).toEqual([1, 2, 3, 4])
    for (const r of rows) {
      expect(r.direct).toBe(probSameColorCostAtLeast(8, r.k))
      expect(r.afterReroll).toBe(probSameColorCostAfterReroll(8, r.k))
    }
    expect(rows[2]).toEqual({ k: 3, direct: probSameColorCostAtLeast(8, 3), afterReroll: probSameColorCostAfterReroll(8, 3) })
    expect(sameColorCostRows(8, 2).map((r) => r.k)).toEqual([1, 2])
    expect(sameColorCostRows(6, 3).map((r) => r.k)).toEqual([1, 2, 3])
    expect(sameColorCostRows(6).at(-1)!.direct).toBe(probSameColorCostAtLeast(6, 4))
  })
})

describe("dice-prior: dice_prior 模块内容", () => {
  it("markdown 含三张表且体量在模块上限（4000 字符）内；正文为英文（2026-09-13 i18n）", () => {
    const md = formatDicePriorMarkdown()
    expect(md).toContain("Opening 8 dice")
    expect(md).toContain("After one reroll")
    expect(md).toContain("with n dice left")
    expect(md.length).toBeLessThan(4000) // cli/modules.ts MAX_MODULE_CHARS
    // 进 prompt 的模块正文不得含中文（口径：i18n-final-sweep-20260913.txt）
    expect(md).not.toMatch(/[\u4e00-\u9fff]/)
  })
})
