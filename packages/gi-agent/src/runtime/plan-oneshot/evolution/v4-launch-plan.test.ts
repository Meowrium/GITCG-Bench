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
 * `evolution/v4-launch-plan` 窄测（**全离线**：纯函数 + 纯 argv 构造，零 IO、零 spawn）。
 *
 * 钉住"配置 → 实际命令/对局参数"的四条判据：
 * 1. 没声明 V4 静态能力 ⇒ **不给任何旗标**（旧臂逐字节不变）；
 * 2. 声明了且命令已接线（author / reflect / rewrite 三段都已支持 `--evolution-v4`）⇒ 追加旗标，
 *    且 argv 里同时带 `--evolution-v3`（三个 CLI 的共同前置条件）；
 * 3. 命令**未接线**时（回退保护分支，用 `v4FlagsOfSupport` 直接覆盖）⇒ 返回错误，调用方在
 *    **spawn 之前**抛出，不在"提示词仍是旧口径"时跑付费调用；
 * 4. 求解器走对局配置而不是提示词旗标：`turnSolverOfRunConfig` 必须原样带出开关与预算。
 */

import { describe, expect, it } from "vitest"
import {
  runConfigWantsTurnSolver,
  turnSolverOfRunConfig,
  V4_EXPRESSIBILITY_FLAG,
  V4_LAUNCH_COMMANDS,
  V4_LAUNCH_FLAG_SUPPORT,
  v4ExpressibilityFlagsOf,
  v4FlagsOfSupport,
  v4LaunchPreflightErrors,
} from "./v4-launch-plan.js"
import {
  parseV4RunConfig,
  V4_RUN_CONFIG_SCHEMA,
  type V4RunConfigV1,
} from "./v4-behavior-id.js"
import { resolveTurnSolverOptions, TURN_SOLVER_DISABLED, TURN_SOLVER_VERSION } from "./turn-solver-config.js"
import {
  v3AuthorCliArgs,
  v3FastReviseCliArgs,
  v3SlowReviseCliArgs,
  type V3AuthorCommandInput,
  type V3ReviseCommandInput,
} from "./v3-actors.js"
import type { V3ActorModel } from "./v3-actors.js"

function configOf(raw: Record<string, unknown>): V4RunConfigV1 {
  const parsed = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, ...raw })
  if (parsed.config === null) throw new Error(parsed.errors.join("; "))
  return parsed.config
}

const FEATURES = configOf({ planFeatures: ["onDefeatChooseActive", "handPolicy"] })
const SOLVER_ENABLED = resolveTurnSolverOptions({ enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 })
const SOLVER_ONLY = configOf({ planFeatures: [], turnSolver: SOLVER_ENABLED })

const MODEL: V3ActorModel = { role: "author", model: "m", maxTokens: 1024 }

const AUTHOR_INPUT: Omit<V3AuthorCommandInput, "identity"> = {
  deckCode: "DECK",
  gameVersion: "v4.0.0",
  model: MODEL,
  outPath: "/tmp/out/draft.json",
}

const REVISE_INPUT: Omit<V3ReviseCommandInput, "identity"> = {
  parentManifestPath: "/run/portfolio.r0.json",
  outDir: "/run/r1",
  tag: "r1",
  round: 1,
  runDirs: ["/run/evidence"],
  seedPoolsPath: "/ws/pools.json",
  metricSetPath: "/ws/metrics.json",
  metricIds: ["m1"],
  model: MODEL,
}

describe("v4-launch-plan：旗标能力表", () => {
  it("三段命令都已接线 --evolution-v4（阶段三完成）", () => {
    expect(V4_LAUNCH_COMMANDS).toEqual(["author", "reflect", "rewrite"])
    for (const command of V4_LAUNCH_COMMANDS) expect(V4_LAUNCH_FLAG_SUPPORT[command]).toBe(true)
  })

  it("没声明 V4 能力 ⇒ 三段命令都不给旗标、不报错（旧臂逐字节不变）", () => {
    for (const identity of [null, undefined]) {
      for (const command of V4_LAUNCH_COMMANDS) {
        expect(v4ExpressibilityFlagsOf(command, identity)).toEqual({ args: [], errors: [] })
      }
      expect(v4LaunchPreflightErrors(identity)).toEqual([])
    }
    // 只开求解器、没有静态能力 ⇒ 也不给提示词旗标（求解器走对局配置）
    for (const command of V4_LAUNCH_COMMANDS) {
      expect(v4ExpressibilityFlagsOf(command, SOLVER_ONLY)).toEqual({ args: [], errors: [] })
    }
    expect(v4LaunchPreflightErrors(SOLVER_ONLY)).toEqual([])
  })

  it("声明了能力且命令已接线 ⇒ 三段命令都只追加旗标、无错误", () => {
    for (const command of V4_LAUNCH_COMMANDS) {
      expect(v4ExpressibilityFlagsOf(command, FEATURES)).toEqual({ args: [V4_EXPRESSIBILITY_FLAG], errors: [] })
    }
  })

  it("预检通过：合法 V4 配置不再拦在任何命令上", () => {
    expect(v4LaunchPreflightErrors(FEATURES)).toEqual([])
  })

  it("回退保护分支：命令未接线时明确报错（不静默降级）", () => {
    for (const command of V4_LAUNCH_COMMANDS) {
      const result = v4FlagsOfSupport({ command, features: FEATURES.planFeatures, supported: false })
      expect(result.args).toEqual([])
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0]).toContain(command)
      expect(result.errors[0]).toContain(V4_EXPRESSIBILITY_FLAG)
      expect(result.errors[0]).toContain("付费调用")
      // 同一份能力在"已接线"时就是纯追加旗标：两分支只差 supported
      expect(v4FlagsOfSupport({ command, features: FEATURES.planFeatures, supported: true }))
        .toEqual({ args: [V4_EXPRESSIBILITY_FLAG], errors: [] })
    }
  })

  it("空能力在未接线分支上也不报错（能力表回退不会误伤旧臂）", () => {
    for (const command of V4_LAUNCH_COMMANDS) {
      expect(v4FlagsOfSupport({ command, features: [], supported: false })).toEqual({ args: [], errors: [] })
    }
  })
})

describe("v4-launch-plan：求解器走对局配置", () => {
  it("缺省/空配置 ⇒ 关闭态（显式值，不是 undefined）", () => {
    expect(turnSolverOfRunConfig(null)).toEqual(TURN_SOLVER_DISABLED)
    expect(turnSolverOfRunConfig(undefined)).toEqual(TURN_SOLVER_DISABLED)
    expect(runConfigWantsTurnSolver(null)).toBe(false)
  })

  it("开启态原样带出开关与预算（对局侧才能按同一份参数执行）", () => {
    const options = turnSolverOfRunConfig(SOLVER_ONLY)
    expect(options.enabled).toBe(true)
    expect(options.maxDepth).toBe(2)
    expect(options.maxNodes).toBe(16)
    expect(options.maxBranches).toBe(3)
    expect(runConfigWantsTurnSolver(SOLVER_ONLY)).toBe(true)
  })

  it("只声明静态能力、求解器关闭 ⇒ 对局侧拿到关闭态", () => {
    expect(runConfigWantsTurnSolver(FEATURES)).toBe(false)
  })
})

describe("argv 构造：真实启动参数对齐配置", () => {
  it("author：无配置 ⇒ 无 V4 旗标；声明能力 ⇒ 追加 --evolution-v4", () => {
    const plain = v3AuthorCliArgs({ ...AUTHOR_INPUT })
    expect(plain).not.toContain(V4_EXPRESSIBILITY_FLAG)
    const v4 = v3AuthorCliArgs({ ...AUTHOR_INPUT, identity: FEATURES })
    expect(v4).toContain(V4_EXPRESSIBILITY_FLAG)
    // 旗标是纯追加：其余参数逐项不变
    expect(v4.filter((arg) => arg !== V4_EXPRESSIBILITY_FLAG)).toEqual(plain)
  })

  it("reflect：声明能力 ⇒ 追加旗标，且与 --evolution-v3 同现（CLI 的起动闸）", () => {
    const plain = v3FastReviseCliArgs({ ...REVISE_INPUT })
    expect(plain).not.toContain(V4_EXPRESSIBILITY_FLAG)
    const v4 = v3FastReviseCliArgs({ ...REVISE_INPUT, identity: FEATURES })
    expect(v4).toContain(V4_EXPRESSIBILITY_FLAG)
    expect(v4).toContain("--evolution-v3")
    expect(v4.filter((arg) => arg !== V4_EXPRESSIBILITY_FLAG)).toEqual(plain)
  })

  it("rewrite：声明能力 ⇒ 追加旗标，且与 --evolution-v3 同现（CLI 的起动闸）", () => {
    const plain = v3SlowReviseCliArgs({ ...REVISE_INPUT })
    expect(plain).not.toContain(V4_EXPRESSIBILITY_FLAG)
    const v4 = v3SlowReviseCliArgs({ ...REVISE_INPUT, identity: FEATURES })
    expect(v4).toContain(V4_EXPRESSIBILITY_FLAG)
    expect(v4).toContain("--evolution-v3")
    expect(v4.filter((arg) => arg !== V4_EXPRESSIBILITY_FLAG)).toEqual(plain)
  })

  it("只开求解器 ⇒ 三段 argv 都不给 --evolution-v4（求解器不进提示词旗标）", () => {
    expect(v3AuthorCliArgs({ ...AUTHOR_INPUT, identity: SOLVER_ONLY })).not.toContain(V4_EXPRESSIBILITY_FLAG)
    expect(v3FastReviseCliArgs({ ...REVISE_INPUT, identity: SOLVER_ONLY })).not.toContain(V4_EXPRESSIBILITY_FLAG)
    expect(v3SlowReviseCliArgs({ ...REVISE_INPUT, identity: SOLVER_ONLY })).not.toContain(V4_EXPRESSIBILITY_FLAG)
  })
})
