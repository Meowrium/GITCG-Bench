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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `evolution/turn-solver-config` 窄测（**全离线**：纯函数、零 IO）。
 *
 * 钉住四条纪律：
 * 1. 未知键 / 未知版本 / 越界预算一律 fail closed（不忽略、不截断、不就近取整）；
 * 2. 硬上限是强制的：超过 `TURN_SOLVER_LIMITS.max` 直接拒；
 * 3. 关闭态身份只由 `enabled + version` 决定（惰性预算不进指纹）；
 * 4. `resolveTurnSolverOptions` 与 `parseTurnSolverOptions` 判定同源。
 */

import { describe, expect, it } from "vitest"
import {
  parseTurnSolverOptions,
  resolveTurnSolverOptions,
  turnSolverBudgetsOf,
  turnSolverCanonicalOf,
  turnSolverFingerprintOf,
  TURN_SOLVER_CONFIG_SCHEMA,
  TURN_SOLVER_DISABLED,
  TURN_SOLVER_LIMITS,
  TURN_SOLVER_VERSION,
  type TurnSolverOptions,
} from "./turn-solver-config.js"

const VALID_ENABLED = {
  enabled: true,
  version: TURN_SOLVER_VERSION,
  maxDepth: 2,
  maxNodes: 16,
  maxBranches: 3,
} as const

function parsedOf(raw: unknown): { options: TurnSolverOptions | null; errors: string[] } {
  return parseTurnSolverOptions(raw)
}

describe("turn-solver-config：缺省与解析", () => {
  it("整体缺失 ⇒ 冻结的关闭态缺省（enabled=false，预算取硬上限）", () => {
    expect(resolveTurnSolverOptions()).toBe(TURN_SOLVER_DISABLED)
    expect(resolveTurnSolverOptions(undefined)).toBe(TURN_SOLVER_DISABLED)
    expect(resolveTurnSolverOptions(null)).toBe(TURN_SOLVER_DISABLED)
    expect(TURN_SOLVER_DISABLED.enabled).toBe(false)
    expect(TURN_SOLVER_DISABLED.version).toBe(TURN_SOLVER_VERSION)
    expect(TURN_SOLVER_DISABLED.maxDepth).toBe(TURN_SOLVER_LIMITS.maxDepth.max)
    expect(TURN_SOLVER_DISABLED.maxNodes).toBe(TURN_SOLVER_LIMITS.maxNodes.max)
    expect(TURN_SOLVER_DISABLED.maxBranches).toBeLessThanOrEqual(TURN_SOLVER_LIMITS.maxBranches.max)
  })

  it("合法开启配置原样解出（不补默认、不改写）", () => {
    const parsed = parsedOf(VALID_ENABLED)
    expect(parsed.errors).toEqual([])
    expect(parsed.options).toEqual(VALID_ENABLED)
    expect(resolveTurnSolverOptions(VALID_ENABLED)).toEqual(VALID_ENABLED)
  })

  it("schema 常量是断点字符串", () => {
    expect(TURN_SOLVER_CONFIG_SCHEMA).toBe("turn-solver-config/1")
  })
})

describe("turn-solver-config：未知值 fail closed", () => {
  it("未知键拒绝（不静默忽略）", () => {
    const parsed = parsedOf({ ...VALID_ENABLED, maxMs: 5 })
    expect(parsed.options).toBeNull()
    expect(parsed.errors.join("\n")).toContain("turnSolver.maxMs 是未知键")
  })

  it("非对象输入拒绝（不做字符串/数组兼容）", () => {
    for (const raw of ["enabled", 1, true, []]) {
      const parsed = parsedOf(raw)
      expect(parsed.options).toBeNull()
      expect(parsed.errors.join("\n")).toContain("必须是 JSON 对象")
    }
  })

  it("拒绝退役和未知算法版本、字符串、非整数及缺省版本", () => {
    const retiredVersion = 1
    for (const version of [retiredVersion, TURN_SOLVER_VERSION + 1, String(TURN_SOLVER_VERSION), 1.5, undefined, null]) {
      const parsed = parsedOf({ ...VALID_ENABLED, version })
      expect(parsed.options).toBeNull()
      expect(parsed.errors.join("\n")).toContain("turnSolver.version 必须是")
    }
  })

  it("enabled 必须是显式布尔值（缺省不等于关闭，也不等于开启）", () => {
    const missing = parsedOf({ version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 })
    expect(missing.options).toBeNull()
    expect(missing.errors.join("\n")).toContain("turnSolver.enabled 必须是布尔值")
    const stringly = parsedOf({ ...VALID_ENABLED, enabled: "true" })
    expect(stringly.options).toBeNull()
  })

  it("预算必须是整数", () => {
    for (const key of ["maxDepth", "maxNodes", "maxBranches"] as const) {
      const parsed = parsedOf({ ...VALID_ENABLED, [key]: 2.5 })
      expect(parsed.options).toBeNull()
      expect(parsed.errors.join("\n")).toContain(`turnSolver.${key} 必须是整数`)
    }
  })
})

describe("turn-solver-config：强制上限（拒绝，不截断）", () => {
  const cases: { key: "maxDepth" | "maxNodes" | "maxBranches"; value: number }[] = [
    { key: "maxDepth", value: TURN_SOLVER_LIMITS.maxDepth.max + 1 },
    { key: "maxDepth", value: TURN_SOLVER_LIMITS.maxDepth.min - 1 },
    { key: "maxNodes", value: TURN_SOLVER_LIMITS.maxNodes.max + 1 },
    { key: "maxNodes", value: TURN_SOLVER_LIMITS.maxNodes.min - 1 },
    { key: "maxBranches", value: TURN_SOLVER_LIMITS.maxBranches.max + 1 },
    { key: "maxBranches", value: TURN_SOLVER_LIMITS.maxBranches.min - 1 },
  ]
  for (const { key, value } of cases) {
    it(`${key}=${value} 越界 ⇒ 拒（提示硬上限，不静默截断）`, () => {
      const parsed = parsedOf({ ...VALID_ENABLED, [key]: value })
      expect(parsed.options).toBeNull()
      const text = parsed.errors.join("\n")
      expect(text).toContain(`turnSolver.${key} 必须落在`)
      expect(text).toContain("不做静默截断")
    })
  }

  it("恰好落在边界上 ⇒ 接受（闭区间）", () => {
    const parsed = parsedOf({
      enabled: true,
      version: TURN_SOLVER_VERSION,
      maxDepth: TURN_SOLVER_LIMITS.maxDepth.max,
      maxNodes: TURN_SOLVER_LIMITS.maxNodes.max,
      maxBranches: TURN_SOLVER_LIMITS.maxBranches.max,
    })
    expect(parsed.errors).toEqual([])
    expect(parsed.options).not.toBeNull()
  })

  it("提案硬边界就写在 limits 里（3 步 / 64 节点）", () => {
    expect(TURN_SOLVER_LIMITS.maxDepth.max).toBe(3)
    expect(TURN_SOLVER_LIMITS.maxNodes.max).toBe(64)
  })
})

describe("turn-solver-config：规范形态与指纹", () => {
  it("关闭态只保留 enabled+version：惰性预算不改变指纹", () => {
    const a: TurnSolverOptions = { ...TURN_SOLVER_DISABLED }
    const b: TurnSolverOptions = { ...TURN_SOLVER_DISABLED, maxDepth: 1, maxNodes: 2, maxBranches: 1 }
    expect(turnSolverCanonicalOf(a)).toEqual({ enabled: false, version: TURN_SOLVER_VERSION })
    expect(turnSolverCanonicalOf(b)).toEqual({ enabled: false, version: TURN_SOLVER_VERSION })
    expect(turnSolverFingerprintOf(a)).toBe(turnSolverFingerprintOf(b))
  })

  it("开启态：任一预算变化 ⇒ 指纹变化（同树不同算力不得同身份）", () => {
    const base = resolveTurnSolverOptions(VALID_ENABLED)
    const fingerprints = new Set([turnSolverFingerprintOf(base)])
    for (const patch of [{ maxDepth: 3 }, { maxNodes: 32 }, { maxBranches: 4 }]) {
      fingerprints.add(turnSolverFingerprintOf(resolveTurnSolverOptions({ ...VALID_ENABLED, ...patch })))
    }
    expect(fingerprints.size).toBe(4)
    expect(turnSolverFingerprintOf(base)).toMatch(/^[0-9a-f]{16}$/)
  })

  it("开启与关闭的指纹不同", () => {
    expect(turnSolverFingerprintOf(resolveTurnSolverOptions(VALID_ENABLED)))
      .not.toBe(turnSolverFingerprintOf(TURN_SOLVER_DISABLED))
  })

  it("规范形态键序稳定（同内容不同书写顺序 ⇒ 同指纹）", () => {
    const a = resolveTurnSolverOptions({ enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 })
    const b = resolveTurnSolverOptions({ maxBranches: 3, maxNodes: 16, maxDepth: 2, version: TURN_SOLVER_VERSION, enabled: true })
    expect(turnSolverCanonicalOf(a)).toEqual(turnSolverCanonicalOf(b))
    expect(turnSolverFingerprintOf(a)).toBe(turnSolverFingerprintOf(b))
  })
})

describe("turn-solver-config：Stage2 取值口", () => {
  it("关闭 ⇒ null（无法一边关闭一边读预算）", () => {
    expect(turnSolverBudgetsOf(TURN_SOLVER_DISABLED)).toBeNull()
  })

  it("开启 ⇒ 同一份已校验配置", () => {
    const options = resolveTurnSolverOptions(VALID_ENABLED)
    expect(turnSolverBudgetsOf(options)).toBe(options)
  })

  it("非法配置抛错（不回落关闭态）", () => {
    expect(() => resolveTurnSolverOptions({ enabled: true, version: TURN_SOLVER_VERSION + 1, maxDepth: 1, maxNodes: 2, maxBranches: 1 }))
      .toThrow(/非法的求解器配置/)
  })
})
