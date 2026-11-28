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

/** B7-b 对手混合策略：校验 / 内容寻址 id / 可复现抽样 / 动态 replay 归因 / 元博弈评估原语。 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MIXED_GUARDS,
  MIXED_NASH_TOLERANCE,
  bestResponseTo,
  canonicalArmsOf,
  deriveMixedDraw,
  expectedAgainstPure,
  expectedMixedValue,
  expectedPayoffRow,
  exploitabilityOf,
  isBestResponseTo,
  isNashPair,
  mixedStrategyIdOf,
  validateMixedStrategy,
  verifyMixedAssignment,
  type MixedStrategyV1,
  type PayoffMatrix,
} from "./mixed-strategy.js"

const STRATEGY: MixedStrategyV1 = {
  version: 1,
  label: "opponent-population-r1",
  arms: [
    { planId: "aaaaaaaaaaaa", weight: 0.5 },
    { planId: "bbbbbbbbbbbb", weight: 0.3 },
    { planId: "cccccccccccc", weight: 0.2 },
  ],
}

/** 石头剪子布式零和矩阵（0.5 记分制：胜 1 / 平 0.5 / 负 0），均匀混合是唯一 Nash */
const RPS: PayoffMatrix = [
  [0.5, 0, 1],
  [1, 0.5, 0],
  [0, 1, 0.5],
]
const UNIFORM = [1 / 3, 1 / 3, 1 / 3]

describe("校验", () => {
  it("合法混合同过", () => {
    expect(validateMixedStrategy(STRATEGY)).toEqual({ ok: true, issues: [] })
  })

  it("权总和不为 1 / 权重 ≤0 / 空臂 / 重复 planId / 版本错 ⇒ 拒绝", () => {
    const bad = (patch: Partial<MixedStrategyV1>): string[] =>
      validateMixedStrategy({ ...STRATEGY, ...patch }).issues.map((issue) => issue.message)

    expect(bad({ arms: [
      { planId: "a", weight: 0.5 },
      { planId: "b", weight: 0.4 },
    ] }).join("\n")).toContain("权重总和必须为 1")

    expect(bad({ arms: [{ planId: "a", weight: 0 }, { planId: "b", weight: 1 }] }).join("\n")).toContain("权重须落在 (0, 1]")

    expect(bad({ arms: [] }).join("\n")).toContain("至少需要一个臂")

    expect(bad({ arms: [{ planId: "a", weight: 0.5 }, { planId: "a", weight: 0.5 }] }).join("\n"))
      .toContain("不得重复出现")

    expect(bad({ version: 2 as never }).join("\n")).toContain("版本必须为")
    expect(bad({ label: "" }).join("\n")).toContain("非空 label")
  })
})

describe("内容寻址 id", () => {
  it("与书写顺序无关（规范臂序）", () => {
    const shuffled: MixedStrategyV1 = { ...STRATEGY, arms: [...STRATEGY.arms].reverse() }
    expect(mixedStrategyIdOf(shuffled)).toBe(mixedStrategyIdOf(STRATEGY))
    expect(canonicalArmsOf(shuffled).map((arm) => arm.planId))
      .toEqual(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"])
  })

  it("改权重或 label ⇒ id 变（混合内容是行为内容）", () => {
    const reweighted: MixedStrategyV1 = {
      ...STRATEGY,
      arms: [
        { planId: "aaaaaaaaaaaa", weight: 0.5 },
        { planId: "bbbbbbbbbbbb", weight: 0.2 },
        { planId: "cccccccccccc", weight: 0.3 },
      ],
    }
    expect(mixedStrategyIdOf(reweighted)).not.toBe(mixedStrategyIdOf(STRATEGY))
    expect(mixedStrategyIdOf({ ...STRATEGY, label: "other" })).not.toBe(mixedStrategyIdOf(STRATEGY))
  })
})

describe("可复现抽样（域分离；不碰引擎随机流）", () => {
  const base = { strategy: STRATEGY, seedBase: 1000, rawSeed: 7 }

  it("同输入逐字节相同（可重放）", () => {
    const first = deriveMixedDraw({ ...base, gameIndex: 0 })
    const second = deriveMixedDraw({ ...base, gameIndex: 0 })
    expect(first).toEqual(second)
    expect(first.u).toBeGreaterThanOrEqual(0)
    expect(first.u).toBeLessThan(1)
  })

  it("换 gameIndex / rawSeed ⇒ 独立抽样（不全同）", () => {
    const picks = new Set(
      Array.from({ length: 64 }, (_, index) => deriveMixedDraw({ ...base, gameIndex: index }).planId),
    )
    expect(picks.size).toBeGreaterThan(1)
    expect(deriveMixedDraw({ ...base, gameIndex: 0 }).u)
      .not.toBe(deriveMixedDraw({ ...base, gameIndex: 1 }).u)
  })

  it("纯函数且不引入引擎随机：源码无 Math.random / 不 import core 运行时", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "mixed-strategy.ts"), "utf-8")
    // 只断言**模块依赖**：注释与护栏文案会提到这些词（用来说明禁止项），
    // 所以检查 import 行而不是全文（全文检查会与文档措辞冲突，属假阳性）。
    const importLines = source.split("\n").filter((line) => /^import /.test(line))
    expect(importLines).toEqual([
      'import { createHash } from "node:crypto"',
      'import { stableStringify } from "./validate.js"',
    ])
    // 没有真正的随机源调用（护栏文案里提到该名字不算）
    expect(source).not.toContain("Math.random(")
    // 域分离标签存在（与环境随机流区分的唯一依据）
    expect(source).toContain("gi-agent/mixed-strategy/v1")
  })

  it("极端权重也能抽到（weight=1 的单臂恒命中）", () => {
    const single: MixedStrategyV1 = { version: 1, label: "single", arms: [{ planId: "zzzzzzzzzzzz", weight: 1 }] }
    for (let index = 0; index < 8; index += 1) {
      expect(deriveMixedDraw({ strategy: single, seedBase: 1, rawSeed: 1, gameIndex: index }).planId)
        .toBe("zzzzzzzzzzzz")
    }
  })
})

describe("动态 replay 归因", () => {
  const base = { strategy: STRATEGY, seedBase: 1000, rawSeed: 7, gameIndex: 3 }

  it("记录臂与派生一致 ⇒ match: true", () => {
    const expected = deriveMixedDraw(base).planId
    const reading = verifyMixedAssignment({ ...base, recordedPlanId: expected })
    expect(reading.match).toBe(true)
    expect(reading.expectedPlanId).toBe(expected)
  })

  it("记录臂与派生不一致 ⇒ match: false（配置漂移信号，不是「随机了一下」）", () => {
    const expected = deriveMixedDraw(base).planId
    const wrong = STRATEGY.arms.find((arm) => arm.planId !== expected)!.planId
    const reading = verifyMixedAssignment({ ...base, recordedPlanId: wrong })
    expect(reading.match).toBe(false)
    expect(reading.recordedPlanId).toBe(wrong)
  })
})

describe("元博弈评估原语（只评估，不求解）", () => {
  it("expectedPayoffRow = 行 · 混合", () => {
    expect(expectedPayoffRow(RPS, 0, UNIFORM)).toBeCloseTo((0.5 + 0 + 1) / 3, 12)
    expect(expectedMixedValue(RPS, UNIFORM, UNIFORM)).toBeCloseTo(0.5, 12)
    expect(expectedAgainstPure(RPS, UNIFORM, 1)).toBeCloseTo((0 + 0.5 + 1) / 3, 12)
  })

  it("bestResponseTo：均匀对手下三方并列，取最小下标并全部列出", () => {
    const response = bestResponseTo(RPS, UNIFORM)
    expect(response.ties).toEqual([0, 1, 2])
    expect(response.index).toBe(0)
    expect(response.value).toBeCloseTo(0.5, 12)
  })

  it("isNashPair：均匀对均匀 = Nash；纯策略对纯策略不是", () => {
    expect(isNashPair(RPS, UNIFORM, UNIFORM)).toBe(true)
    expect(isNashPair(RPS, [1, 0, 0], [1, 0, 0])).toBe(false)
    expect(isBestResponseTo(RPS, UNIFORM, UNIFORM)).toBe(true)
  })

  it("exploitabilityOf：Nash 点 = 0；纯策略对纯策略 > 0", () => {
    expect(Math.abs(exploitabilityOf(RPS, UNIFORM, UNIFORM))).toBeLessThanOrEqual(MIXED_NASH_TOLERANCE)
    expect(exploitabilityOf(RPS, [1, 0, 0], [1, 0, 0])).toBeGreaterThan(0)
  })

  it("矩阵/混合形状不合法 ⇒ 抛错（不静默按 0 处理）", () => {
    expect(() => expectedPayoffRow(RPS, 0, [0.5, 0.5])).toThrow()
    expect(() => expectedPayoffRow([[0.5, 1], [0]], 0, [1])).toThrow()
    expect(() => bestResponseTo([], [1])).toThrow()
    expect(() => expectedMixedValue(RPS, [0.5, 0.5, 0.5], UNIFORM)).toThrow()
  })
})

describe("护栏", () => {
  it("点名：两条随机源不混用 / 种群层不进 planId / 静态 replay 不展开 / 只评估不求解", () => {
    const guards = MIXED_GUARDS.join("\n")
    for (const needle of ["两条随机源不混用", "不进任何单计划的 planId", "静态 replay 不展开", "只评估不求解", "NN/ISMCTS"]) {
      expect(guards).toContain(needle)
    }
  })
})
