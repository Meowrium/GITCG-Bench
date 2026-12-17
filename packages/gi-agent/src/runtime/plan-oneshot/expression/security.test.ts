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
 * 安全与边界静态扫描（设计文档 §9.3）：
 * - 封闭表达式组件的**源文件**不得出现任意代码执行、动态函数复活、随机数、时钟、
 *   文件系统与网络调用；
 * - 求值器不得接收原始 `GameState`（不得 import 引擎状态类型）。
 *
 * 扫描对象 = 本目录的**非测试** `.ts` 源文件（测试自身允许读文件系统，因为这段扫描需要
 * 读源码；被扫描的源文件一个字都不允许）。
 */

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const HERE = dirname(fileURLToPath(import.meta.url))

const SOURCE_FILES = ["types.ts", "validate.ts", "evaluate.ts", "adapters.ts", "v2-context.ts", "index.ts"] as const

function sourceOf(file: string): string {
  return readFileSync(join(HERE, file), "utf8")
}

/**
 * 去掉注释后的源码（注释里引用"禁止出现 Math.random"一类说明不应触发扫描）。
 *
 * 先删块注释（含文件头的 URL），再删整行 `//` 注释与行尾空白后的 `//` 注释；
 * 字符串里的 `http://…` 不被误删（`//` 前不是空白）。
 */
function codeOf(file: string): string {
  return sourceOf(file)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1")
}

/**
 * 去掉注释**与字符串字面量**后的结构性代码。
 *
 * 用途：某些扫描项（原始 `GameState` / `exposeState`）允许出现在**错误消息文本**里——
 * 例如 "call exposeState(side, state) first" 正是在提示调用方走脱敏通道。只在字符串里
 * 出现不算依赖；真正要拦的是类型引用与函数调用。
 */
function structureOf(file: string): string {
  return stripStringLiterals(codeOf(file))
}

/** 逐字符剥掉字符串字面量（单/双/反引号，支持反斜杠转义），保留其余结构 */
function stripStringLiterals(source: string): string {
  const out: string[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (char !== '"' && char !== "'" && char !== "`") {
      out.push(char ?? "")
      index += 1
      continue
    }
    const quote = char
    index += 1
    while (index < source.length) {
      const current = source[index]
      if (current === "\\") {
        index += 2
        continue
      }
      index += 1
      if (current === quote) break
    }
    out.push('""')
  }
  return out.join("")
}

describe("plan expression component: 安全静态扫描", () => {
  it("不出现任意代码执行 / 动态函数 / 随机数 / 时钟", () => {
    const forbidden: readonly (readonly [string, RegExp])[] = [
      ["eval", /(?<![A-Za-z0-9_$.])eval\s*\(/],
      ["new Function", /new\s+Function\s*\(/],
      ["reviveFunction", /reviveFunction/],
      ["Math.random", /Math\s*\.\s*random/],
      ["Date.now", /Date\s*\.\s*now/],
      ["new Date", /new\s+Date\s*\(/],
      ["setTimeout/setInterval", /set(?:Timeout|Interval)\s*\(/],
      ["process.env", /process\s*\.\s*env/],
    ]
    for (const file of SOURCE_FILES) {
      const source = codeOf(file)
      for (const [label, pattern] of forbidden) {
        expect({ file, label, hit: pattern.test(source) }).toEqual({ file, label, hit: false })
      }
    }
  })

  it("不进行文件系统 / 网络 / 子进程访问", () => {
    const forbidden: readonly RegExp[] = [
      /from\s+"node:fs/, /from\s+"fs"/, /from\s+"node:fs\/promises"/,
      /from\s+"node:http/, /from\s+"node:https/, /from\s+"node:net"/, /from\s+"node:tls"/,
      /from\s+"node:dgram"/, /from\s+"node:child_process"/, /from\s+"node:worker_threads"/,
      /(?<![A-Za-z0-9_$])fetch\s*\(/,
      /XMLHttpRequest/,
    ]
    for (const file of SOURCE_FILES) {
      const source = codeOf(file)
      for (const pattern of forbidden) {
        expect({ file, hit: pattern.test(source) }).toEqual({ file, hit: false })
      }
    }
  })

  it("求值器不 import 任何原始引擎状态 / 事务类型", () => {
    const forbidden: readonly RegExp[] = [
      /from\s+"@gi-tcg\/core\/src/,
      /GameState/,
      /StateMutator/,
      /exposeState/,
    ]
    // 读取层（adapters）只接收投影后的 PlanFieldContext，故同样不得出现原始状态类型。
    // 扫描"结构性代码"（去注释 + 去字符串字面量）：`exposeState` 出现在错误消息里是
    // **提示调用方走脱敏通道**，不是依赖。
    for (const file of SOURCE_FILES) {
      const source = structureOf(file)
      for (const pattern of forbidden) {
        expect({ file, hit: pattern.test(source) }).toEqual({ file, hit: false })
      }
    }
  })

  it("只依赖本目录 / plan-oneshot 现有模块与少量确定性工具（不反向依赖上游）", () => {
    // 白名单外的裸模块名一律拒收（依赖方向：core → data → agent，agent 不得被上游反向依赖）
    const bareAllow = new Map<string, readonly string[]>([
      ["validate.ts", ["node:crypto"]], // sha256 内容寻址（确定性哈希，不是 I/O 通道）
      ["evaluate.ts", []],
      ["adapters.ts", ["@gi-tcg/core"]], // 只有 GiTcgError（统一错误风格）
    ])
    for (const file of ["validate.ts", "evaluate.ts", "adapters.ts"] as const) {
      const source = codeOf(file)
      const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1] ?? "")
      const allowedBare = bareAllow.get(file) ?? []
      for (const specifier of imports) {
        const allowed = specifier.startsWith(".") || allowedBare.includes(specifier)
        expect({ file, specifier, allowed }).toEqual({ file, specifier, allowed: true })
      }
    }
    // adapters 的 @gi-tcg/core 只允许 GiTcgError 一个符号（不许悄悄引入引擎状态/工具）
    const adapters = codeOf("adapters.ts")
    expect(adapters).toContain('import { GiTcgError } from "@gi-tcg/core"')
    expect([...adapters.matchAll(/import\s*\{([^}]*)\}\s*from\s*"@gi-tcg\/core"/g)].map((m) => m[1]?.trim())).toEqual(["GiTcgError"])
  })

  it("V2 快照构造不触碰状态机（不调用 stepIntent / resolveScriptSteps / noteActionConsumed）", () => {
    const source = codeOf("v2-context.ts")
    for (const forbidden of ["stepIntent", "resolveScriptSteps", "noteActionConsumed", "resetIntentSlot"]) {
      expect({ forbidden, hit: source.includes(forbidden) }).toEqual({ forbidden, hit: false })
    }
    // 只 import 状态机的**类型**（`import type`），不 import 任何转移函数
    expect(source.includes('import type { IntentSlotState } from "../intent-machine.js"')).toBe(true)
  })

  it("求值器全程同步：没有 Promise / async", () => {
    const source = sourceOf("evaluate.ts")
    expect(/\basync\b/.test(source)).toBe(false)
    expect(/\bawait\b/.test(source)).toBe(false)
    expect(/Promise/.test(source)).toBe(false)
  })
})
